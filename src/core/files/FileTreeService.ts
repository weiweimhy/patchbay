import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  FileContentResult,
  FileSearchMatch,
  FileTreeEntry,
  StagedAttachment
} from '@shared/types'
import type { PatchbayPaths } from '../paths'

const SEARCH_IGNORED_DIRS = new Set([
  '.git',
  '.svn',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.turbo',
  'coverage',
  '__pycache__',
  '.venv',
  'target',
  'bin',
  'obj'
])

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024 // 2MB

export function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
}

function findNearestExistingPath(targetPath: string): string {
  let cur = targetPath
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return cur
}

export function resolveSafeProjectPath(rootPath: string, relPath: string): string {
  const resolvedRoot = path.resolve(rootPath)
  const target = path.resolve(resolvedRoot, relPath)
  const lexicalRel = path.relative(resolvedRoot, target)
  if (lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    throw new Error(`Path escapes project root: ${relPath}`)
  }

  // Realpath check blocks Windows junctions and symlinks pointing outside project root
  if (fs.existsSync(resolvedRoot)) {
    const realRoot = fs.realpathSync(resolvedRoot)
    const existingAnchor = findNearestExistingPath(target)
    if (fs.existsSync(existingAnchor)) {
      const realAnchor = fs.realpathSync(existingAnchor)
      const tail = path.relative(existingAnchor, target)
      const realTarget = tail ? path.resolve(realAnchor, tail) : realAnchor
      const realRel = path.relative(realRoot, realTarget)
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`Path escapes project root via symlink/junction: ${relPath}`)
      }
    }
  }

  return target
}

export function detectLineEnding(text: string): 'CRLF' | 'LF' {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length
  return crlf > lf ? 'CRLF' : 'LF'
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8000)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export interface ResolvedWorkspaceLink {
  isWorkspaceFile: boolean
  relPath?: string
  startLine?: number
  endLine?: number
  externalUrl?: string
}

export function parseWorkspaceLink(projectRoot: string, rawHref: string): ResolvedWorkspaceLink {
  const trimmed = rawHref.trim()
  if (!trimmed) return { isWorkspaceFile: false }

  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) {
    return { isWorkspaceFile: false, externalUrl: trimmed }
  }

  // Extract #L10-L20 or #L10 or :10-20 or :10 anchor
  let pathPart = trimmed
  let startLine: number | undefined
  let endLine: number | undefined

  const hashIdx = pathPart.indexOf('#')
  if (hashIdx >= 0) {
    const hash = pathPart.slice(hashIdx + 1)
    pathPart = pathPart.slice(0, hashIdx)
    const m = hash.match(/^L?(\d+)(?:-L?(\d+))?$/i)
    if (m) {
      startLine = Number.parseInt(m[1], 10)
      endLine = m[2] ? Number.parseInt(m[2], 10) : startLine
    }
  }

  // Decode percent-encoded UTF-8 (Chinese characters, spaces, etc.)
  try {
    pathPart = decodeURIComponent(pathPart)
  } catch {
    // Keep raw if malformed percent sequence
  }

  // Strip file:/// prefix carefully (Windows: file:///D:/foo/bar or file:///D:/foo%20bar)
  if (/^file:\/\//i.test(pathPart)) {
    pathPart = pathPart.replace(/^file:\/\//i, '')
    if (/^\/[a-zA-Z]:[\\/]/.test(pathPart)) {
      pathPart = pathPart.slice(1)
    }
  }

  // Handle trailing :10 or :10-20 (avoid stripping Windows drive colon C:\)
  const colonLineMatch = pathPart.match(/^(.+?):(\d+)(?:-(\d+))?$/)
  if (colonLineMatch && startLine === undefined) {
    pathPart = colonLineMatch[1]
    startLine = Number.parseInt(colonLineMatch[2], 10)
    endLine = colonLineMatch[3] ? Number.parseInt(colonLineMatch[3], 10) : startLine
  }

  // Normalize Windows backslashes & resolve against project root
  const normalizedInput = pathPart.replace(/\\/g, '/')
  const resolvedRoot = path.resolve(projectRoot)
  const candidateAbs = path.isAbsolute(pathPart) || /^[a-zA-Z]:\//.test(normalizedInput)
    ? path.resolve(pathPart)
    : path.resolve(resolvedRoot, normalizedInput)

  const rel = path.relative(resolvedRoot, candidateAbs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { isWorkspaceFile: false }
  }

  return {
    isWorkspaceFile: true,
    relPath: normalizeRelPath(rel),
    startLine,
    endLine
  }
}

export class FileTreeService {
  constructor(private readonly paths: PatchbayPaths) {}

  listDirectory(projectRoot: string, relDir = ''): FileTreeEntry[] {
    const absDir = relDir ? resolveSafeProjectPath(projectRoot, relDir) : path.resolve(projectRoot)
    if (!fs.existsSync(absDir)) return []
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
    const result: FileTreeEntry[] = []

    for (const entry of entries) {
      const fullPath = path.join(absDir, entry.name)
      const relPath = normalizeRelPath(path.relative(path.resolve(projectRoot), fullPath))
      let size = 0
      let mtimeMs = 0
      try {
        const st = fs.statSync(fullPath)
        size = st.size
        mtimeMs = st.mtimeMs
      } catch {
        // skip unreadable stat
      }
      result.push({
        name: entry.name,
        relPath,
        isDirectory: entry.isDirectory(),
        size,
        mtimeMs
      })
    }

    result.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
    })
    return result
  }

  readFile(projectRoot: string, relPath: string): FileContentResult {
    const absPath = resolveSafeProjectPath(projectRoot, relPath)
    const st = fs.statSync(absPath)
    const truncated = st.size > MAX_PREVIEW_BYTES
    const fd = fs.openSync(absPath, 'r')
    let buf: Buffer
    try {
      const readLen = Math.min(st.size, MAX_PREVIEW_BYTES)
      buf = Buffer.alloc(readLen)
      if (readLen > 0) {
        fs.readSync(fd, buf, 0, readLen, 0)
      }
    } finally {
      fs.closeSync(fd)
    }

    const binary = isLikelyBinary(buf)
    if (binary) {
      return {
        relPath: normalizeRelPath(relPath),
        absPath,
        content: '',
        encoding: 'binary',
        lineEnding: 'LF',
        isBinary: true,
        truncated,
        lineCount: 0,
        mtimeMs: st.mtimeMs
      }
    }

    const content = buf.toString('utf8')
    const lineEnding = detectLineEnding(content)
    const lineCount = content.length === 0 ? 0 : content.split(/\r\n|\n/).length
    return {
      relPath: normalizeRelPath(relPath),
      absPath,
      content,
      encoding: 'utf-8',
      lineEnding,
      isBinary: false,
      truncated,
      lineCount,
      mtimeMs: st.mtimeMs
    }
  }

  searchFiles(projectRoot: string, query: string, limit = 40): FileSearchMatch[] {
    const resolvedRoot = path.resolve(projectRoot)
    if (!fs.existsSync(resolvedRoot)) return []
    const needle = query.trim().toLowerCase()
    const matches: Array<FileSearchMatch & { score: number }> = []
    const stack: string[] = [resolvedRoot]
    let visited = 0
    const maxVisited = 6000

    while (stack.length > 0 && visited < maxVisited) {
      const dir = stack.pop()!
      let dirents: fs.Dirent[]
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const d of dirents) {
        visited++
        if (d.isDirectory()) {
          if (!SEARCH_IGNORED_DIRS.has(d.name)) {
            stack.push(path.join(dir, d.name))
          }
          continue
        }
        const fullPath = path.join(dir, d.name)
        const relPath = normalizeRelPath(path.relative(resolvedRoot, fullPath))
        const lowerRel = relPath.toLowerCase()
        const lowerName = d.name.toLowerCase()
        if (!needle) {
          matches.push({ relPath, name: d.name, score: 1 })
        } else if (lowerName === needle) {
          matches.push({ relPath, name: d.name, score: 100 })
        } else if (lowerName.startsWith(needle)) {
          matches.push({ relPath, name: d.name, score: 80 })
        } else if (lowerName.includes(needle)) {
          matches.push({ relPath, name: d.name, score: 60 })
        } else if (lowerRel.includes(needle)) {
          matches.push({ relPath, name: d.name, score: 40 })
        }
      }
    }

    matches.sort((a, b) => b.score - a.score || a.relPath.length - b.relPath.length)
    return matches.slice(0, limit).map(({ relPath, name }) => ({ relPath, name }))
  }

  resolveLink(projectRoot: string, rawHref: string): ResolvedWorkspaceLink {
    return parseWorkspaceLink(projectRoot, rawHref)
  }

  stageImageAttachment(input: {
    sessionId: string
    fileName: string
    mimeType: string
    base64Data: string
  }): StagedAttachment {
    this.paths.ensureSessionDirs(input.sessionId)
    const tmpDir = this.paths.sessionTmpDir(input.sessionId)
    const id = crypto.randomUUID()
    const ext = path.extname(input.fileName) || (input.mimeType.includes('png') ? '.png' : '.bin')
    const base = path
      .basename(input.fileName, ext)
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 60)
    const safeName = `${Date.now()}-${base || 'paste'}${ext}`
    const absPath = path.join(tmpDir, safeName)
    const cleaned = input.base64Data.replace(/^data:[^;]+;base64,/, '')
    const buf = Buffer.from(cleaned, 'base64')
    fs.writeFileSync(absPath, buf)

    return {
      id,
      fileName: input.fileName || safeName,
      absPath,
      mimeType: input.mimeType || 'image/png',
      size: buf.length
    }
  }
}
