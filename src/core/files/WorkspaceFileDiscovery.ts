import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mapWithConcurrency, pathExists } from '../utils/asyncFs'
import { resolveTrustedExecutableAsync } from '../utils/resolveExecutable'
import { buildGitCommandArgs, GIT_NON_INTERACTIVE_ENV } from '../vcs/GitProvider'
import { runBoundedVcsCommand } from '../vcs/runVcsCommand'

export const WORKSPACE_SEARCH_IGNORED_DIRS_LOWER = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.turbo',
  '.nuxt',
  '.svelte-kit',
  '.parcel-cache',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'target',
  'bin',
  'obj',
  '.vs',
  '.idea',
  '.gradle'
])

const MAX_IGNORE_FILE_BYTES = 64 * 1024
const GIT_LS_FILES_TIMEOUT_MS = 4_000
const GIT_LS_FILES_MAX_BUFFER_BYTES = 32 * 1024 * 1024
const SVN_PROPLIST_TIMEOUT_MS = 1_500
const SVN_PROPLIST_MAX_BUFFER_BYTES = 256 * 1024
const DEFAULT_SCAN_DIR_CONCURRENCY = 32
const DEFAULT_SCAN_MAX_VISITED = 150_000
const DEFAULT_SCAN_MAX_DURATION_MS = 5_000
export const DEFAULT_MAX_LINK_CANDIDATES = 20

export interface ParsedIgnoreDirs {
  /** Directory names ignored only at depth 0 of the root declaring the rule. */
  rootOnly: Set<string>
  /** Directory names ignored at any depth beneath the root. */
  anyDepth: Set<string>
}

export interface WorkspaceSuffixLookupOptions {
  getSvnExecutable?: () => string
  maxCandidates?: number
  maxVisited?: number
  maxDurationMs?: number
  dirConcurrency?: number
  /** Disable Git native listing (mainly for deterministic unit testing of the BFS walker). */
  disableGit?: boolean
}

export interface WorkspaceSuffixLookupResult {
  candidates: string[]
  complete: boolean
}

function isSameNormalizedPath(a: string, b: string): boolean {
  const na = path.resolve(a)
  const nb = path.resolve(b)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function getSafeHomeDir(): string | null {
  try {
    const raw = os.homedir()
    return raw ? path.resolve(raw) : null
  } catch {
    return null
  }
}

async function hasEnclosingVcsMarker(rootPath: string, marker: '.git' | '.svn'): Promise<boolean> {
  const resolvedRoot = path.resolve(rootPath)
  const homeDir = getSafeHomeDir()
  let cur = resolvedRoot
  for (let i = 0; i <= 64; i++) {
    const parent = path.dirname(cur)
    const isFsRoot = parent === cur
    const isHomeRoot = homeDir !== null && isSameNormalizedPath(cur, homeDir)
    if (cur !== resolvedRoot && (isFsRoot || isHomeRoot)) {
      break
    }
    if (await pathExists(path.join(cur, marker))) {
      return true
    }
    if (isFsRoot) break
    cur = parent
  }
  return false
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Extracts unambiguous directory names from `.gitignore` / `svn:ignore` / `svn:global-ignores`
 * content without engine-specific hardcoding. Glob patterns and negated directories (`!dir`)
 * are conservatively skipped so valid files are never hidden.
 */
export function parseSimpleIgnoreDirNames(
  content: string,
  mode: 'gitignore' | 'svn-ignore' | 'svn-global-ignores'
): ParsedIgnoreDirs {
  const rootOnly = new Set<string>()
  const anyDepth = new Set<string>()
  const negated = new Set<string>()

  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (mode === 'gitignore' && trimmed.startsWith('#')) continue

    if (mode === 'gitignore' && trimmed.startsWith('!')) {
      const negBody = trimmed.slice(1).replace(/^\/+/, '').replace(/\/+$/, '')
      const firstSeg = negBody.split('/')[0]?.trim().toLowerCase()
      if (firstSeg) negated.add(firstSeg)
      continue
    }

    // Skip glob/wildcard patterns to avoid over-pruning unknown directories
    if (/[*?[\]]/.test(trimmed)) continue

    const anchoredToRoot = trimmed.startsWith('/')
    const cleaned = trimmed
      .replace(/^(?:\.\/|\/)+/, '')
      .replace(/\/+$/, '')
      .trim()
    if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('/') || cleaned.includes('\\')) {
      continue
    }
    const lower = cleaned.toLowerCase()
    if (mode === 'svn-ignore' || anchoredToRoot) {
      rootOnly.add(lower)
    } else {
      anyDepth.add(lower)
    }
  }

  for (const name of negated) {
    rootOnly.delete(name)
    anyDepth.delete(name)
  }

  return { rootOnly, anyDepth }
}

/**
 * Extracts `svn:ignore` and `svn:global-ignores` property payloads from `svn proplist --xml -v`.
 */
export function parseSvnIgnoreProplistXml(xml: string): ParsedIgnoreDirs {
  const rootOnly = new Set<string>()
  const anyDepth = new Set<string>()
  const propRe = /<property\b[^>]*\bname=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/property>/g
  let m: RegExpExecArray | null
  while ((m = propRe.exec(xml)) !== null) {
    const name = m[2]
    if (name !== 'svn:ignore' && name !== 'svn:global-ignores') continue
    const body = decodeXmlEntities(m[3] ?? '')
    const parsed = parseSimpleIgnoreDirNames(
      body,
      name === 'svn:ignore' ? 'svn-ignore' : 'svn-global-ignores'
    )
    for (const d of parsed.rootOnly) rootOnly.add(d)
    for (const d of parsed.anyDepth) anyDepth.add(d)
  }
  return { rootOnly, anyDepth }
}

async function loadRootIgnoreDirs(
  resolvedRoot: string,
  getSvnExecutable?: () => string
): Promise<ParsedIgnoreDirs> {
  const rootOnly = new Set<string>()
  const anyDepth = new Set<string>()

  // 1. Read root `.gitignore` if present (generic, works in Git/SVN/plain folders)
  try {
    const gitignorePath = path.join(resolvedRoot, '.gitignore')
    const st = await fs.promises.stat(gitignorePath)
    if (st.isFile() && st.size > 0 && st.size <= MAX_IGNORE_FILE_BYTES) {
      const content = await fs.promises.readFile(gitignorePath, 'utf8')
      const parsed = parseSimpleIgnoreDirNames(content, 'gitignore')
      for (const d of parsed.rootOnly) rootOnly.add(d)
      for (const d of parsed.anyDepth) anyDepth.add(d)
    }
  } catch {
    // Missing or unreadable .gitignore is fine
  }

  // 2. If inside an SVN working copy, read local root `svn:ignore` / `svn:global-ignores` metadata
  if (await hasEnclosingVcsMarker(resolvedRoot, '.svn')) {
    try {
      const svnExe = getSvnExecutable?.() || 'svn'
      const spec = await resolveTrustedExecutableAsync(svnExe)
      const res = await runBoundedVcsCommand({
        command: spec.command,
        args: [...spec.argsPrefix, 'proplist', '--xml', '-v', '--depth', 'empty', '.'],
        cwd: resolvedRoot,
        timeoutMs: SVN_PROPLIST_TIMEOUT_MS,
        maxBufferBytes: SVN_PROPLIST_MAX_BUFFER_BYTES
      })
      if (res.exitCode === 0 && res.stdout.length > 0) {
        const parsed = parseSvnIgnoreProplistXml(res.stdout.toString('utf8'))
        for (const d of parsed.rootOnly) rootOnly.add(d)
        for (const d of parsed.anyDepth) anyDepth.add(d)
      }
    } catch {
      // Fail open when svn CLI is unavailable
    }
  }

  return { rootOnly, anyDepth }
}

export function sortCandidatePaths(candidates: readonly string[]): string[] {
  return [...candidates].sort((a, b) => {
    const depthA = a.split('/').length
    const depthB = b.split('/').length
    return depthA - depthB || a.length - b.length || a.localeCompare(b)
  })
}

async function tryFindGitSuffixCandidates(
  resolvedRoot: string,
  needle: string,
  maxCandidates: number
): Promise<{ used: boolean; candidates: string[]; complete: boolean }> {
  if (!(await hasEnclosingVcsMarker(resolvedRoot, '.git'))) {
    return { used: false, candidates: [], complete: false }
  }

  try {
    const spec = await resolveTrustedExecutableAsync('git')
    const res = await runBoundedVcsCommand({
      command: spec.command,
      args: buildGitCommandArgs(
        ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        spec.argsPrefix
      ),
      cwd: resolvedRoot,
      env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
      timeoutMs: GIT_LS_FILES_TIMEOUT_MS,
      maxBufferBytes: GIT_LS_FILES_MAX_BUFFER_BYTES
    })
    if (res.exitCode !== 0 || res.timedOut || res.enoent) {
      return { used: false, candidates: [], complete: false }
    }

    const suffix = `/${needle}`
    const seen = new Set<string>()
    const matches: string[] = []
    let complete = true
    const raw = res.stdout.toString('utf8')

    let start = 0
    while (start < raw.length) {
      const nulIdx = raw.indexOf('\0', start)
      const end = nulIdx >= 0 ? nulIdx : raw.length
      const rel = raw.slice(start, end).replace(/\\/g, '/')
      start = end + 1
      if (!rel) continue
      const lowerRel = rel.toLowerCase()
      if (lowerRel === needle || lowerRel.endsWith(suffix)) {
        if (!seen.has(lowerRel)) {
          seen.add(lowerRel)
          if (matches.length < maxCandidates) {
            matches.push(rel)
          } else {
            complete = false
            break
          }
        }
      }
    }

    return { used: true, candidates: sortCandidatePaths(matches), complete }
  } catch {
    return { used: false, candidates: [], complete: false }
  }
}

async function scanWorkspaceSuffixCandidatesBfs(
  resolvedRoot: string,
  needle: string,
  options: WorkspaceSuffixLookupOptions
): Promise<WorkspaceSuffixLookupResult> {
  const slashIdx = needle.lastIndexOf('/')
  const targetBase = slashIdx >= 0 ? needle.slice(slashIdx + 1) : needle
  if (!targetBase) {
    return { candidates: [], complete: true }
  }

  const maxCandidates = Math.max(1, options.maxCandidates ?? DEFAULT_MAX_LINK_CANDIDATES)
  const maxVisited = Math.max(1, options.maxVisited ?? DEFAULT_SCAN_MAX_VISITED)
  const maxDurationMs = Math.max(50, options.maxDurationMs ?? DEFAULT_SCAN_MAX_DURATION_MS)
  const dirConcurrency = Math.max(1, options.dirConcurrency ?? DEFAULT_SCAN_DIR_CONCURRENCY)
  const extraIgnores = await loadRootIgnoreDirs(resolvedRoot, options.getSvnExecutable)

  const suffix = `/${needle}`
  const matches: string[] = []
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
    { dir: resolvedRoot, relPrefix: '', depth: 0 }
  ]
  let queueHead = 0
  let visited = 0
  let complete = true
  const startedAt = Date.now()

  while (queueHead < queue.length) {
    if (visited >= maxVisited || Date.now() - startedAt >= maxDurationMs) {
      complete = false
      break
    }

    const batchEnd = Math.min(queue.length, queueHead + dirConcurrency)
    const batch = queue.slice(queueHead, batchEnd)
    queueHead = batchEnd

    const batchResults = await mapWithConcurrency(batch, dirConcurrency, async (item) => {
      try {
        const dirents = await fs.promises.readdir(item.dir, { withFileTypes: true })
        return { item, dirents, readFailed: false }
      } catch {
        return { item, dirents: null, readFailed: true }
      }
    })

    for (const { item, dirents, readFailed } of batchResults) {
      if (readFailed || !dirents) {
        complete = false
        continue
      }
      if (visited >= maxVisited) {
        complete = false
        break
      }
      for (const d of dirents) {
        if (visited >= maxVisited) {
          complete = false
          break
        }
        visited++
        if (d.isSymbolicLink()) continue

        const lowerName = d.name.toLowerCase()
        if (d.isDirectory()) {
          if (
            WORKSPACE_SEARCH_IGNORED_DIRS_LOWER.has(lowerName) ||
            extraIgnores.anyDepth.has(lowerName) ||
            (item.depth === 0 && extraIgnores.rootOnly.has(lowerName))
          ) {
            continue
          }
          const relPrefix = item.relPrefix ? `${item.relPrefix}/${d.name}` : d.name
          queue.push({
            dir: path.join(item.dir, d.name),
            relPrefix,
            depth: item.depth + 1
          })
          continue
        }

        if (lowerName !== targetBase) continue
        const relPath = item.relPrefix ? `${item.relPrefix}/${d.name}` : d.name
        const lowerRel = relPath.toLowerCase()
        if (lowerRel === needle || lowerRel.endsWith(suffix)) {
          if (matches.length < maxCandidates) {
            matches.push(relPath)
          } else {
            complete = false
          }
        }
      }
    }

    if (matches.length >= maxCandidates && !complete) {
      break
    }
  }

  return {
    candidates: sortCandidatePaths(matches),
    complete
  }
}

const inFlightLookups = new Map<string, Promise<WorkspaceSuffixLookupResult>>()

/**
 * Finds exact path/basename suffix matches inside `rootPath` using VCS-native file listing
 * (Git `ls-files`) when available, falling back to a single generic bounded BFS walker that
 * respects standard `.gitignore` / `svn:ignore` rules without any framework hardcoding.
 * Deduplicates concurrent identical lookups without retaining long-lived in-memory caches.
 */
export async function findWorkspaceSuffixCandidates(
  rootPath: string,
  rawNeedle: string,
  options: WorkspaceSuffixLookupOptions = {}
): Promise<WorkspaceSuffixLookupResult> {
  const resolvedRoot = path.resolve(rootPath)
  if (!(await pathExists(resolvedRoot))) {
    return { candidates: [], complete: true }
  }
  const needle = rawNeedle.trim().toLowerCase().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!needle) {
    return { candidates: [], complete: true }
  }

  const rootKey = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot
  const dedupeKey = `${rootKey}\0${needle}\0${options.maxCandidates ?? ''}\0${options.maxVisited ?? ''}\0${options.disableGit ? '1' : '0'}`
  const existing = inFlightLookups.get(dedupeKey)
  if (existing) {
    return existing
  }

  const maxCandidates = Math.max(1, options.maxCandidates ?? DEFAULT_MAX_LINK_CANDIDATES)
  const promise = (async (): Promise<WorkspaceSuffixLookupResult> => {
    if (!options.disableGit) {
      const gitResult = await tryFindGitSuffixCandidates(resolvedRoot, needle, maxCandidates)
      if (gitResult.used) {
        return { candidates: gitResult.candidates, complete: gitResult.complete }
      }
    }
    return scanWorkspaceSuffixCandidatesBfs(resolvedRoot, needle, options)
  })()

  inFlightLookups.set(dedupeKey, promise)
  try {
    return await promise
  } finally {
    if (inFlightLookups.get(dedupeKey) === promise) {
      inFlightLookups.delete(dedupeKey)
    }
  }
}
