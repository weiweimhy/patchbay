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
const MAX_ATTACHMENT_READ_BYTES = 20 * 1024 * 1024 // 20MB

const RASTER_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff'
}

function resolveSafeRasterImageMime(absPath: string, hint?: string): string | null {
  const ext = path.extname(absPath).toLowerCase()
  const fromExt = RASTER_IMAGE_MIME_BY_EXT[ext]
  if (fromExt) return fromExt
  const normalized = (hint ?? '').trim().toLowerCase()
  if (normalized.startsWith('image/') && !normalized.includes('svg')) {
    return normalized
  }
  return null
}

export function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
}

export function hasUtf8Bom(input: Buffer | string): boolean {
  return typeof input === 'string'
    ? input.startsWith('\uFEFF')
    : input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf
}

export function stripUtf8Bom(text: string): string {
  return hasUtf8Bom(text) ? text.slice(1) : text
}

export function trashBaseName(relPath: string): string {
  const { name, ext } = path.parse(relPath)
  return (name.slice(0, 48) + ext.slice(0, 16)).replace(/[\\/:*?"<>|]/g, '_')
}

export function escapesRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || path.isAbsolute(rel)
}

function stripLocalNamespace(input: string): string {
  return input.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, '')
}

function findNearestExistingPath(targetPath: string): string {
  let cur = targetPath
  while (!fs.existsSync(cur)) {
    // A dangling link is not a safe ancestor for a subsequent write.
    if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Unresolved project symlink/junction')
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return cur
}

export function resolveSafeProjectPath(rootPath: string, relPath: string): string {
  const input = stripLocalNamespace(relPath).replace(/\\/g, '/')
  if (input.includes('\0') || input.startsWith('//') || /^[a-z]:(?!\/)/i.test(input) ||
      (process.platform !== 'win32' && /^[a-z]:/i.test(input))) {
    throw new Error('Invalid project path')
  }
  const resolvedRoot = path.resolve(stripLocalNamespace(rootPath))
  const target = path.resolve(resolvedRoot, input)
  const lexicalRel = path.relative(resolvedRoot, target)
  if (escapesRoot(lexicalRel)) {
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
      if (escapesRoot(realRel)) {
        throw new Error(`Path escapes project root via symlink/junction: ${relPath}`)
      }
    }
  }

  return target
}

// Keep filesystem resolution and project-relative keys in agreement, including
// for absolute input. Never strip leading slashes before the containment check.
export function resolveProjectFile(rootPath: string, input: string): { absPath: string; relPath: string } {
  const absPath = resolveSafeProjectPath(rootPath, input)
  return { absPath, relPath: normalizeRelPath(path.relative(stripLocalNamespace(rootPath), absPath)) }
}

export function detectLineEnding(text: string): 'CRLF' | 'LF' {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length
  return crlf > lf ? 'CRLF' : 'LF'
}

export function isLikelyBinary(buf: Buffer | null, truncated = false): boolean {
  if (!buf) return false
  if (buf.includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf, { stream: truncated })
    return false
  } catch {
    return true
  }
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
  const denied = { isWorkspaceFile: false }
  const controls = /[\u0000-\u001f\u007f]/
  if (!trimmed || controls.test(rawHref) || /%(?:25)*(?:0[\da-f]|1[\da-f]|7f)/i.test(rawHref)) return denied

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

  // Decode before classifying the path; reject excessive nesting instead of
  // accepting a partly decoded path. Literal percent signs remain valid.
  for (let depth = 0; /%[0-9a-f]{2}/i.test(pathPart); depth++) {
    if (depth >= 8) return denied
    try {
      pathPart = decodeURIComponent(pathPart.replace(/%(?![0-9a-f]{2})/gi, '%25'))
    } catch {
      return denied
    }
  }
  if (controls.test(pathPart)) return denied
  if (/^file:/i.test(pathPart)) {
    if (!/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(pathPart)) return denied
    pathPart = pathPart.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^\/(?=[a-z]:\/)/i, '')
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(pathPart) && !/^[a-z]:[\\/]/i.test(pathPart)) {
    return denied
  }

  // Handle trailing :10 or :10-20 (avoid stripping Windows drive colon C:\)
  const colonLineMatch = pathPart.match(/^(.+?):(\d+)(?:-(\d+))?$/)
  if (colonLineMatch && startLine === undefined) {
    pathPart = colonLineMatch[1]
    startLine = Number.parseInt(colonLineMatch[2], 10)
    endLine = colonLineMatch[3] ? Number.parseInt(colonLineMatch[3], 10) : startLine
  }

  // Normalize Windows backslashes & resolve against project root
  try {
    const { relPath } = resolveProjectFile(projectRoot, pathPart)
    return relPath ? { isWorkspaceFile: true, relPath, startLine, endLine } : denied
  } catch {
    return denied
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

    const binary = isLikelyBinary(buf, truncated)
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

    const content = stripUtf8Bom(buf.toString('utf8'))
    const lineEnding = detectLineEnding(content)
    const lineCount = content.length === 0 ? 0 : content.split(/\r\n|\n/).length
    return {
      relPath: normalizeRelPath(relPath),
      absPath,
      content,
      encoding: hasUtf8Bom(buf) ? 'utf-8-bom' : 'utf-8',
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
    const safeName = `${Date.now()}-${id.slice(0, 8)}-${base || 'paste'}${ext}`
    const absPath = path.join(tmpDir, safeName)
    const cleaned = input.base64Data.replace(/^data:[^;]+;base64,/, '')
    const buf = Buffer.from(cleaned, 'base64')
    fs.writeFileSync(absPath, buf, { flag: 'wx' })

    return {
      id,
      fileName: input.fileName || safeName,
      absPath,
      mimeType: input.mimeType || 'image/png',
      size: buf.length
    }
  }

  readSessionAttachment(input: {
    sessionId: string
    absPath: string
    mimeType?: string
  }): { dataUrl: string; mimeType: string; size: number } | null {
    if (!input.sessionId || !input.absPath || !path.isAbsolute(input.absPath)) {
      return null
    }
    const tmpDir = this.paths.sessionTmpDir(input.sessionId)
    let safePath: string
    try {
      safePath = resolveSafeProjectPath(tmpDir, input.absPath)
    } catch {
      return null
    }
    if (!fs.existsSync(safePath)) return null
    let stat: fs.Stats
    try {
      stat = fs.statSync(safePath)
    } catch {
      return null
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ATTACHMENT_READ_BYTES) {
      return null
    }
    const mimeType = resolveSafeRasterImageMime(safePath, input.mimeType)
    if (!mimeType) return null
    const buf = fs.readFileSync(safePath)
    return {
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
      mimeType,
      size: buf.length
    }
  }
}
