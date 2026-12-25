import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  ExternalFileContentResult,
  FileContentResult,
  FileEditability,
  FileImagePreview,
  FileSearchMatch,
  FileTreeEntry,
  StagedAttachment
} from '@shared/types'
import type { PatchbayPaths } from '../paths'
import { isCredentialBlacklistedPath } from '../security/credentialPaths'
import { mapWithConcurrency, pathExists, safeLstat, safeStat } from '../utils/asyncFs'
import {
  analyzeQuickEditBuffer,
  decodeTextBuffer,
  hasSensitiveAbsoluteDirSegment,
  hasUtf8Bom,
  inspectQuickEditFsEntryAsync,
  isFileWritableForQuickEditAsync,
  isLikelyBinary,
  isQuickEditSensitiveRelPath,
  stripUtf8Bom,
  type DecodedTextBuffer,
  type DetectedFileEncoding
} from './QuickEditCodec'
import {
  buildBinaryHexPreviewAsync,
  buildRichPreviewPayloadAsync,
  getRichPreviewCategory,
  tryDecodeUtf16BomText
} from './RichFilePreviewService'
import {
  findWorkspaceSuffixCandidates,
  WORKSPACE_SEARCH_IGNORED_DIRS_LOWER,
  type WorkspaceSuffixLookupOptions
} from './WorkspaceFileDiscovery'

export {
  decodeTextBuffer,
  hasUtf8Bom,
  isLikelyBinary,
  stripUtf8Bom,
  type DecodedTextBuffer,
  type DetectedFileEncoding
}

const FILE_TREE_SEARCH_MAX_VISITED = 6000

export interface FileTreeServiceOptions {
  getSvnExecutable?: () => string
  suffixLookup?: Omit<WorkspaceSuffixLookupOptions, 'getSvnExecutable'>
}

export interface ProjectFileAccessOptions {
  /** Block sensitive VCS/credential paths (lexical + realpath) for remote file browsing/preview/download. */
  blockSensitivePaths?: boolean
  /** Whether to allow enclosing VCS root fallback outside projectRoot (defaults to true for local, false for remote). */
  allowEnclosingVcsRoot?: boolean
}

/**
 * Lexical check for whether a project-relative path refers to a sensitive VCS/credential target
 * (for filtering historical commit diffs or deleted file entries on remote access).
 */
export function isLexicallySensitiveRemoteRelPath(relPath: string): boolean {
  const normalizedRel = normalizeRelPath(relPath)
  if (!normalizedRel || escapesRoot(normalizedRel)) {
    return true
  }
  if (isQuickEditSensitiveRelPath(normalizedRel)) {
    return true
  }
  const baseLower = path.posix.basename(normalizedRel).replace(/[.\s]+$/g, '').toLowerCase()
  const isExemptEnvTemplate = /^\.env\.(?:example|sample|template)$/i.test(baseLower)
  if (!isExemptEnvTemplate && isCredentialBlacklistedPath(normalizedRel)) {
    return true
  }
  return false
}

/**
 * Checks whether a project-relative target is sensitive for remote diff/VCS operations.
 * Blocks VCS metadata dirs, credential dirs/files, NTFS ADS, trailing dot/space evasions,
 * and symlinks/junctions (including dangling symlinks) escaping the root or targeting sensitive files.
 * Permits genuinely deleted (ENOENT) non-sensitive files as long as the nearest existing ancestor
 * directory resolves inside `projectRoot` without traversing a sensitive directory.
 */
export async function isSensitiveProjectPathForRemoteVcsAsync(
  projectRoot: string,
  relPath: string,
  absPath: string
): Promise<boolean> {
  if (isLexicallySensitiveRemoteRelPath(relPath)) {
    return true
  }
  const baseLower = path.basename(absPath).replace(/[.\s]+$/g, '').toLowerCase()
  const isExemptEnvTemplate = /^\.env\.(?:example|sample|template)$/i.test(baseLower)
  if (!isExemptEnvTemplate && isCredentialBlacklistedPath(absPath)) {
    return true
  }

  const resolvedRoot = path.resolve(stripLocalNamespace(projectRoot))
  let realRoot: string
  try {
    realRoot = await fs.promises.realpath(resolvedRoot)
  } catch {
    return true
  }

  let lstatEntry: fs.Stats | null = null
  try {
    lstatEntry = await fs.promises.lstat(absPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return true
    }
  }

  if (lstatEntry) {
    try {
      const realTarget = await fs.promises.realpath(absPath)
      const realRel = normalizeRelPath(path.relative(realRoot, realTarget))
      if (!realRel || escapesRoot(realRel)) {
        return true
      }
      if (isQuickEditSensitiveRelPath(realRel) || hasSensitiveAbsoluteDirSegment(realTarget)) {
        return true
      }
      const realBaseLower = path.basename(realTarget).replace(/[.\s]+$/g, '').toLowerCase()
      const isRealExemptEnvTemplate = /^\.env\.(?:example|sample|template)$/i.test(realBaseLower)
      if (!isRealExemptEnvTemplate && isCredentialBlacklistedPath(realTarget)) {
        return true
      }
      return false
    } catch {
      // Dangling symlink or unresolvable existing entry -> fail closed
      return true
    }
  }

  // Missing/deleted file: walk up to nearest existing ancestor directory and validate realpath containment
  let cur = path.dirname(path.resolve(stripLocalNamespace(absPath)))
  while (true) {
    try {
      const realAncestor = await fs.promises.realpath(cur)
      const relAncestor = normalizeRelPath(path.relative(realRoot, realAncestor))
      if (escapesRoot(relAncestor)) {
        return true
      }
      if (hasSensitiveAbsoluteDirSegment(realAncestor)) {
        return true
      }
      if (relAncestor && isQuickEditSensitiveRelPath(relAncestor)) {
        return true
      }
      return false
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return true
      }
      const parent = path.dirname(cur)
      if (parent === cur) {
        return true
      }
      cur = parent
    }
  }
}

/**
 * Checks whether a project-relative target is sensitive for remote file browsing/preview/download.
 * Blocks VCS metadata dirs, credential dirs/files, NTFS ADS, trailing dot/space evasions,
 * and symlinks/junctions escaping the root or targeting sensitive files.
 * Explicitly exempts `.env.example`, `.env.sample`, and `.env.template` outside sensitive directories.
 */
export async function isSensitiveProjectTargetAsync(
  projectRoot: string,
  relPath: string,
  absPath: string
): Promise<boolean> {
  const normalizedRel = normalizeRelPath(relPath)
  if (!normalizedRel || escapesRoot(normalizedRel)) {
    return true
  }
  if (isQuickEditSensitiveRelPath(normalizedRel)) {
    return true
  }

  const resolvedRoot = path.resolve(stripLocalNamespace(projectRoot))
  try {
    const [realRoot, realTarget] = await Promise.all([
      fs.promises.realpath(resolvedRoot),
      fs.promises.realpath(absPath)
    ])
    const realRel = normalizeRelPath(path.relative(realRoot, realTarget))
    if (!realRel || escapesRoot(realRel)) {
      return true
    }
    if (isQuickEditSensitiveRelPath(realRel) || hasSensitiveAbsoluteDirSegment(realTarget)) {
      return true
    }
    const baseLower = path.basename(realTarget).replace(/[.\s]+$/g, '').toLowerCase()
    const isExemptEnvTemplate = /^\.env\.(?:example|sample|template)$/i.test(baseLower)
    if (!isExemptEnvTemplate && isCredentialBlacklistedPath(realTarget)) {
      return true
    }
  } catch {
    // Conservatively treat unresolvable / dangling symlinks as sensitive for remote access
    return true
  }

  return false
}

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024 // 2MB
export const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024 // 10MB
/**
 * Bounded ceiling for SVG inline preview Base64 payloads: because SVG responses also carry
 * source text (`<= 2MB`), capping SVG image preview at 6MB (~8MB Base64) keeps the combined
 * JSON payload comfortably under the 16MB remote WebSocket `maxPayload` limit.
 */
export const MAX_SVG_IMAGE_PREVIEW_BYTES = 6 * 1024 * 1024 // 6MB
const MAX_ATTACHMENT_READ_BYTES = 20 * 1024 * 1024 // 20MB

const PREVIEWABLE_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml'
}

export function getPreviewableImageMimeType(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase()
  return PREVIEWABLE_IMAGE_MIME_BY_EXT[ext] ?? null
}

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

const SAFE_RASTER_IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/i

const SAFE_STAGED_IMAGE_EXTS = new Set(Object.keys(RASTER_IMAGE_MIME_BY_EXT))

const EXT_BY_SAFE_IMAGE_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/avif': '.avif',
  'image/tiff': '.tiff'
}

function resolveSafeStagedImageExt(fileName: string, mimeType: string): string {
  const cleanedFileName = (fileName || '').replace(/[\x00-\x1f\x7f]/g, '').trim()
  const rawExt = path.extname(cleanedFileName).toLowerCase()
  if (SAFE_STAGED_IMAGE_EXTS.has(rawExt)) {
    return rawExt
  }
  const normalizedMime = (mimeType || '').trim().toLowerCase()
  if (
    SAFE_RASTER_IMAGE_MIME_RE.test(normalizedMime) &&
    !normalizedMime.includes('svg') &&
    EXT_BY_SAFE_IMAGE_MIME[normalizedMime]
  ) {
    return EXT_BY_SAFE_IMAGE_MIME[normalizedMime]
  }
  return '.bin'
}

function resolveSafeRasterImageMime(absPath: string, hint?: string): string | null {
  const ext = path.extname(absPath).toLowerCase()
  const fromExt = RASTER_IMAGE_MIME_BY_EXT[ext]
  if (fromExt) return fromExt
  const normalized = (hint ?? '').trim().toLowerCase()
  if (SAFE_RASTER_IMAGE_MIME_RE.test(normalized) && !normalized.includes('svg')) {
    return normalized
  }
  return null
}

export function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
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

function normalizeAndValidateLexicalProjectInput(relPath: string): string {
  const input = stripLocalNamespace(relPath).replace(/\\/g, '/')
  if (
    input.includes('\0') ||
    input.startsWith('//') ||
    /^[a-z]:(?!\/)/i.test(input) ||
    (process.platform !== 'win32' && /^[a-z]:/i.test(input)) ||
    input.replace(/^[a-z]:/i, '').includes(':')
  ) {
    throw new Error('Invalid project path')
  }
  return input
}

export function resolveSafeProjectPath(rootPath: string, relPath: string): string {
  const input = normalizeAndValidateLexicalProjectInput(relPath)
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

const SENSITIVE_ENCLOSING_VCS_FILES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.npmrc',
  '.pypirc',
  '.netrc',
  'auth.json',
  'oauth_creds.json',
  'cookies.txt'
])

function isSameNormalizedPath(a: string, b: string): boolean {
  const na = path.resolve(a)
  const nb = path.resolve(b)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function normalizeSegmentForSensitiveCheck(seg: string): string {
  // Windows NTFS strips trailing dots and spaces when resolving file/dir names
  // (e.g. `.git.` -> `.git`, `.env ` -> `.env`), so strip them before checking.
  return seg.replace(/[.\s]+$/g, '').toLowerCase()
}

function hasSensitiveVcsSegments(rel: string): boolean {
  if (!rel || escapesRoot(rel)) return true
  const segments = rel.split('/').filter(Boolean)
  if (segments.length === 0) return true
  for (const seg of segments) {
    // Reject Windows NTFS alternate data streams (e.g. `.env::$DATA`, `config:stream`)
    if (seg.includes(':')) {
      return true
    }
    const normalized = normalizeSegmentForSensitiveCheck(seg)
    if (normalized === '.git' || normalized === '.svn') {
      return true
    }
  }
  const baseNormalized = normalizeSegmentForSensitiveCheck(segments[segments.length - 1]!)
  if (
    /^\.env(?:\..+)?$/i.test(baseNormalized) &&
    !/^\.env\.(?:example|sample|template)$/i.test(baseNormalized)
  ) {
    return true
  }
  if (
    SENSITIVE_ENCLOSING_VCS_FILES.has(baseNormalized) ||
    /\.(?:pem|key|p12|pfx)$/i.test(baseNormalized)
  ) {
    return true
  }
  return false
}

/**
 * Blocks VCS metadata directories (`.git`, `.svn`) and common secret/credential files
 * when resolving paths outside `projectRoot` via enclosing VCS root fallback.
 * Inspects both lexical path and realpath (to block in-repo symlinks targeting `.git`/`.env`).
 */
export function isSensitiveEnclosingVcsPath(vcsRoot: string, absPath: string): boolean {
  const resolvedVcsRoot = path.resolve(stripLocalNamespace(vcsRoot))
  const resolvedAbs = path.resolve(stripLocalNamespace(absPath))
  const lexicalRel = normalizeRelPath(path.relative(resolvedVcsRoot, resolvedAbs))
  if (hasSensitiveVcsSegments(lexicalRel)) {
    return true
  }

  if (fs.existsSync(resolvedVcsRoot)) {
    try {
      const realVcsRoot = fs.realpathSync(resolvedVcsRoot)
      const existingAnchor = findNearestExistingPath(resolvedAbs)
      if (fs.existsSync(existingAnchor)) {
        const realAnchor = fs.realpathSync(existingAnchor)
        const tail = path.relative(existingAnchor, resolvedAbs)
        const realTarget = tail ? path.resolve(realAnchor, tail) : realAnchor
        const realRel = normalizeRelPath(path.relative(realVcsRoot, realTarget))
        if (hasSensitiveVcsSegments(realRel)) {
          return true
        }
      }
    } catch {
      // Treat unresolvable/dangling symlinks conservatively as sensitive/blocked
      return true
    }
  }

  return false
}

/**
 * When a Patchbay project points to a subdirectory inside a Git/SVN repository
 * (e.g. Unity `Y:\pm-devs\Assets` under `Y:\pm-devs\.svn`, or a monorepo package
 * under `<repo>/.git`), returns the nearest enclosing VCS repository root.
 * Returns `null` if `projectRoot` itself is already the VCS root, no VCS root exists,
 * or the candidate root is the user home directory / filesystem root.
 */
export function findEnclosingVcsRoot(projectRoot: string): string | null {
  const resolvedRoot = path.resolve(stripLocalNamespace(projectRoot))
  let homeDir: string | null = null
  try {
    const rawHome = os.homedir()
    homeDir = rawHome ? path.resolve(stripLocalNamespace(rawHome)) : null
  } catch {
    homeDir = null
  }
  let cur = resolvedRoot
  for (let i = 0; i <= 64; i++) {
    const parent = path.dirname(cur)
    const isFsRoot = parent === cur
    const isHomeRoot = homeDir !== null && isSameNormalizedPath(cur, homeDir)
    if (cur !== resolvedRoot && (isFsRoot || isHomeRoot)) {
      break
    }
    if (fs.existsSync(path.join(cur, '.git')) || fs.existsSync(path.join(cur, '.svn'))) {
      return cur === resolvedRoot ? null : cur
    }
    if (isFsRoot) break
    cur = parent
  }
  return null
}

/**
 * Resolves a read-only project file path strictly within `rootPath` first,
 * falling back to the nearest enclosing Git/SVN repository root ONLY when
 * `rootPath` is a subdirectory of that repository. Paths that lexically lie
 * inside `rootPath` but escape via symlink/junction, or target VCS metadata /
 * secret files outside `rootPath`, are always rejected.
 */
export function resolveSafeReadableProjectPath(
  rootPath: string,
  relPath: string
): { absPath: string; relPath: string; scope: 'project' | 'vcs-root' } {
  try {
    const resolved = resolveProjectFile(rootPath, relPath)
    return { ...resolved, scope: 'project' }
  } catch (projectErr) {
    const input = stripLocalNamespace(relPath).replace(/\\/g, '/')
    if (
      !input ||
      input.includes('\0') ||
      input.startsWith('//') ||
      /^[a-z]:(?!\/)/i.test(input) ||
      (process.platform !== 'win32' && /^[a-z]:/i.test(input))
    ) {
      throw projectErr
    }
    const resolvedRoot = path.resolve(stripLocalNamespace(rootPath))
    const target = path.resolve(resolvedRoot, input)
    // Never downgrade a symlink/junction escape inside projectRoot to vcsRoot
    if (!escapesRoot(path.relative(resolvedRoot, target))) {
      throw projectErr
    }
    const vcsRoot = findEnclosingVcsRoot(resolvedRoot)
    if (!vcsRoot) {
      throw projectErr
    }
    const safeAbs = resolveSafeProjectPath(vcsRoot, target)
    if (isSensitiveEnclosingVcsPath(vcsRoot, safeAbs)) {
      throw projectErr
    }
    const normalizedRel = normalizeRelPath(path.relative(resolvedRoot, safeAbs))
    return { absPath: safeAbs, relPath: normalizedRel, scope: 'vcs-root' }
  }
}

export function detectLineEnding(text: string): 'CRLF' | 'LF' {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length
  return crlf > lf ? 'CRLF' : 'LF'
}

export interface ExactDiskPathCaseResult {
  /** True when every segment relative to rootPath exists on disk with identical letter casing. */
  exactMatch: boolean
  /** True when the target does not exist on disk (even case-insensitively). */
  missing: boolean
  /** True when an entry exists on disk with the same case-insensitive name but different letter casing. */
  caseMismatch: boolean
  /** Actual disk relative path (with true directory entry casing) when present on disk. */
  actualRelPath: string | null
}

/**
 * Walks parent directory entries from `rootPath` down to `relPath` and checks exact filename casing.
 * Prevents destructive unlink/revert operations on case-insensitive filesystems (Windows) from
 * accidentally deleting or clobbering a file whose name only changed in letter case.
 */
export function inspectExactDiskPathCase(rootPath: string, relPath: string): ExactDiskPathCaseResult {
  const { relPath: normalized } = resolveProjectFile(rootPath, relPath)
  const resolvedRoot = path.resolve(stripLocalNamespace(rootPath))
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) {
    return { exactMatch: false, missing: true, caseMismatch: false, actualRelPath: null }
  }

  let curDir = resolvedRoot
  const actualSegments: string[] = []
  let hasCaseMismatch = false

  for (const seg of segments) {
    let entries: string[]
    try {
      entries = fs.readdirSync(curDir)
    } catch {
      return { exactMatch: false, missing: true, caseMismatch: false, actualRelPath: null }
    }
    if (entries.includes(seg)) {
      actualSegments.push(seg)
      curDir = path.join(curDir, seg)
      continue
    }
    const lowerSeg = seg.toLowerCase()
    const ciMatch = entries.find((entry) => entry.toLowerCase() === lowerSeg)
    if (ciMatch) {
      hasCaseMismatch = true
      actualSegments.push(ciMatch)
      curDir = path.join(curDir, ciMatch)
      continue
    }
    return { exactMatch: false, missing: true, caseMismatch: false, actualRelPath: null }
  }

  const actualRelPath = actualSegments.join('/')
  if (hasCaseMismatch) {
    return { exactMatch: false, missing: false, caseMismatch: true, actualRelPath }
  }
  return { exactMatch: true, missing: false, caseMismatch: false, actualRelPath }
}

export interface ResolvedWorkspaceLink {
  isWorkspaceFile: boolean
  relPath?: string
  startLine?: number
  endLine?: number
  externalUrl?: string
  candidates?: string[]
  incomplete?: boolean
}

type ExtractedLinkTarget =
  | { kind: 'denied' }
  | { kind: 'external'; externalUrl: string }
  | {
      kind: 'path'
      pathPart: string
      startLine?: number
      endLine?: number
      isAbsoluteInput: boolean
      isExplicitRelative: boolean
    }

function extractNormalizedLinkTarget(rawHref: string): ExtractedLinkTarget {
  const trimmed = rawHref.trim()
  const controls = /[\u0000-\u001f\u007f]/
  if (!trimmed || controls.test(rawHref) || /%(?:25)*(?:0[\da-f]|1[\da-f]|7f)/i.test(rawHref)) {
    return { kind: 'denied' }
  }

  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) {
    return { kind: 'external', externalUrl: trimmed }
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
    if (depth >= 8) return { kind: 'denied' }
    try {
      pathPart = decodeURIComponent(pathPart.replace(/%(?![0-9a-f]{2})/gi, '%25'))
    } catch {
      return { kind: 'denied' }
    }
  }
  if (controls.test(pathPart)) return { kind: 'denied' }
  let isAbsoluteInput = /^(?:file:|\/|[a-z]:[\\/])/i.test(trimmed)
  if (/^file:/i.test(pathPart)) {
    if (!/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(pathPart)) return { kind: 'denied' }
    pathPart = pathPart.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^\/(?=[a-z]:[\\/])/i, '')
    isAbsoluteInput = true
  } else if (
    /^[a-z][a-z0-9+.-]*:/i.test(pathPart) &&
    !/^[a-z]:[\\/]/i.test(pathPart) &&
    !/^[a-z0-9_.-]+\.[a-z0-9_-]{1,12}:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/i.test(pathPart)
  ) {
    return { kind: 'denied' }
  }

  // Handle trailing :10, :10:4, or :10-20 (avoid stripping Windows drive colon C:\)
  const colonLineMatch = pathPart.match(/^(.+?):(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/)
  if (colonLineMatch && startLine === undefined) {
    pathPart = colonLineMatch[1]
    startLine = Number.parseInt(colonLineMatch[2], 10)
    endLine = colonLineMatch[3] ? Number.parseInt(colonLineMatch[3], 10) : startLine
  }

  if (/^(?:\/|[a-z]:[\\/])/i.test(pathPart)) {
    isAbsoluteInput = true
  }
  const isExplicitRelative = !isAbsoluteInput && /^(?:\.\.?[\\/])/.test(pathPart)

  return { kind: 'path', pathPart, startLine, endLine, isAbsoluteInput, isExplicitRelative }
}

export interface ParsedExternalLocalFileTarget {
  absPath: string
  normalizedPath: string
  startLine?: number
  endLine?: number
}

/**
 * Parses a local absolute path, `file:///` URI, or `~/...` path (with optional `#L10-L20` / `:10-20`
 * line anchor) for host-only local desktop file preview/open.
 * Strictly rejects UNC network paths, control chars, NUL bytes, non-file URI schemes, and Windows NTFS ADS.
 */
export function parseExternalLocalFileHref(
  rawHref: string,
  homeDir?: string | null
): ParsedExternalLocalFileTarget | null {
  const extracted = extractNormalizedLinkTarget(rawHref)
  if (extracted.kind !== 'path') return null

  let candidate = stripLocalNamespace(extracted.pathPart).trim()
  if (!candidate || candidate.includes('\0')) return null

  const normalizedSlashes = candidate.replace(/\\/g, '/')
  // Reject UNC / network share prefixes (//server/share, \\server\share)
  if (normalizedSlashes.startsWith('//')) return null

  // Expand ~/... or ~\... to user home directory
  if (normalizedSlashes === '~' || normalizedSlashes.startsWith('~/')) {
    const resolvedHome = (homeDir ?? (() => {
      try {
        return os.homedir()
      } catch {
        return ''
      }
    })())?.trim()
    if (!resolvedHome) return null
    const tail = normalizedSlashes.slice(1).replace(/^\/+/, '')
    candidate = tail ? path.join(resolvedHome, tail) : resolvedHome
  } else {
    const isWinDrive = /^[a-z]:\//i.test(normalizedSlashes)
    const isPosixAbs = normalizedSlashes.startsWith('/')
    if (!isWinDrive && !isPosixAbs) return null
    if (process.platform !== 'win32' && isWinDrive) return null
    candidate = normalizedSlashes
  }

  // Reject bare drive-relative forms (e.g. C:foo) and Windows NTFS Alternate Data Streams (e.g. file.txt::$DATA)
  const checkAfterDrive = candidate.replace(/^[a-z]:/i, '')
  if (checkAfterDrive.includes(':')) return null
  if (/^[a-z]:(?![\\/])/i.test(candidate)) return null

  const absPath = path.resolve(candidate)
  const normalizedPath = absPath.replace(/\\/g, '/')
  return {
    absPath,
    normalizedPath,
    startLine: extracted.startLine,
    endLine: extracted.endLine
  }
}

/**
 * Parses a literal OS absolute path (or `~/...`) without Markdown href preprocessing
 * (no `#` fragment stripping, no `%XX` URI decoding, no trailing `:line` stripping).
 * Still strictly rejects UNC paths, control chars, NUL bytes, drive-relative paths,
 * and Windows NTFS Alternate Data Streams.
 */
export function parseLiteralLocalFilePath(
  rawPath: string,
  homeDir?: string | null
): ParsedExternalLocalFileTarget | null {
  const trimmed = rawPath.trim()
  const controls = /[\u0000-\u001f\u007f]/
  if (!trimmed || controls.test(rawPath)) return null

  let candidate = stripLocalNamespace(trimmed).trim()
  if (!candidate || controls.test(candidate)) return null

  const normalizedSlashes = candidate.replace(/\\/g, '/')
  // Reject UNC / network share prefixes (//server/share, \\server\share)
  if (normalizedSlashes.startsWith('//')) return null

  if (normalizedSlashes === '~' || normalizedSlashes.startsWith('~/')) {
    const resolvedHome = (homeDir ?? (() => {
      try {
        return os.homedir()
      } catch {
        return ''
      }
    })())?.trim()
    if (!resolvedHome) return null
    const tail = normalizedSlashes.slice(1).replace(/^\/+/, '')
    candidate = tail ? path.join(resolvedHome, tail) : resolvedHome
  } else {
    const isWinDrive = /^[a-z]:\//i.test(normalizedSlashes)
    const isPosixAbs = normalizedSlashes.startsWith('/')
    if (!isWinDrive && !isPosixAbs) return null
    if (process.platform !== 'win32' && isWinDrive) return null
    candidate = normalizedSlashes
  }

  // Reject bare drive-relative forms (e.g. C:foo) and Windows NTFS Alternate Data Streams
  if (/^[a-z]:(?![\\/])/i.test(candidate)) return null
  if (process.platform === 'win32' || /^[a-z]:[\\/]/i.test(candidate)) {
    const checkAfterDrive = candidate.replace(/^[a-z]:/i, '')
    if (checkAfterDrive.includes(':')) return null
  }

  const absPath = path.resolve(candidate)
  const normalizedPath = absPath.replace(/\\/g, '/')
  return {
    absPath,
    normalizedPath
  }
}

export function parseWorkspaceLink(projectRoot: string, rawHref: string): ResolvedWorkspaceLink {
  const denied = { isWorkspaceFile: false }
  const extracted = extractNormalizedLinkTarget(rawHref)
  if (extracted.kind === 'denied') return denied
  if (extracted.kind === 'external') {
    return { isWorkspaceFile: false, externalUrl: extracted.externalUrl }
  }

  // Normalize Windows backslashes & resolve against project root
  try {
    const { relPath } = resolveProjectFile(projectRoot, extracted.pathPart)
    return relPath
      ? {
          isWorkspaceFile: true,
          relPath,
          startLine: extracted.startLine,
          endLine: extracted.endLine
        }
      : denied
  } catch {
    return denied
  }
}

function computeFuzzySubsequenceScore(haystack: string, needle: string): number {
  if (!needle || needle.length > haystack.length) return 0
  let hIdx = 0
  let consecutive = 0
  let boundaryHits = 0
  let firstMatch = -1
  let lastMatch = -1

  for (let nIdx = 0; nIdx < needle.length; nIdx++) {
    const ch = needle[nIdx]!
    const found = haystack.indexOf(ch, hIdx)
    if (found < 0) return 0
    if (firstMatch < 0) firstMatch = found
    if (found === hIdx) {
      consecutive += 1
    }
    if (
      found === 0 ||
      haystack[found - 1] === '/' ||
      haystack[found - 1] === '-' ||
      haystack[found - 1] === '_' ||
      haystack[found - 1] === '.'
    ) {
      boundaryHits += 1
    }
    lastMatch = found
    hIdx = found + 1
  }

  const span = Math.max(1, lastMatch - firstMatch + 1)
  const tightness = Math.min(18, Math.round((needle.length / span) * 18))
  return 20 + tightness + Math.min(12, boundaryHits * 3) + Math.min(10, consecutive * 2)
}

export function scoreFileSearchCandidate(
  name: string,
  relPath: string,
  needle: string,
  isDirectory: boolean,
  depth: number
): number {
  const dirPenalty = isDirectory ? -4 : 0
  if (!needle) {
    // Prefer shallower root/top-level entries when query is empty
    return Math.max(1, 20 - depth * 3 + (isDirectory ? -1 : 0))
  }
  const lowerName = name.toLowerCase()
  const lowerRel = relPath.toLowerCase()

  if (lowerName === needle || lowerRel === needle) return 120 + dirPenalty
  if (lowerName.startsWith(needle)) return 96 + dirPenalty
  if (lowerName.includes(needle)) return 76 + dirPenalty
  if (lowerRel.startsWith(needle)) return 68 + dirPenalty
  if (lowerRel.includes(needle)) return 56 + dirPenalty

  // CamelCase / segment acronym match on basename first, then full relPath
  const nameFuzzy = computeFuzzySubsequenceScore(lowerName, needle)
  if (nameFuzzy > 0) return nameFuzzy + 8 + dirPenalty
  const relFuzzy = computeFuzzySubsequenceScore(lowerRel, needle)
  if (relFuzzy > 0) return Math.max(1, relFuzzy + dirPenalty)
  return 0
}

async function findNearestExistingPathAsync(targetPath: string): Promise<string> {
  let cur = targetPath
  while (!(await pathExists(cur))) {
    // A dangling link is not a safe ancestor for a subsequent write.
    if ((await safeLstat(cur))?.isSymbolicLink()) {
      throw new Error('Unresolved project symlink/junction')
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return cur
}

export async function resolveSafeProjectPathAsync(rootPath: string, relPath: string): Promise<string> {
  const input = normalizeAndValidateLexicalProjectInput(relPath)
  const resolvedRoot = path.resolve(stripLocalNamespace(rootPath))
  const target = path.resolve(resolvedRoot, input)
  const lexicalRel = path.relative(resolvedRoot, target)
  if (escapesRoot(lexicalRel)) {
    throw new Error(`Path escapes project root: ${relPath}`)
  }

  // Realpath check blocks Windows junctions and symlinks pointing outside project root
  if (await pathExists(resolvedRoot)) {
    const realRoot = await fs.promises.realpath(resolvedRoot)
    const existingAnchor = await findNearestExistingPathAsync(target)
    if (await pathExists(existingAnchor)) {
      const realAnchor = await fs.promises.realpath(existingAnchor)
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

export async function resolveProjectFileAsync(
  rootPath: string,
  input: string
): Promise<{ absPath: string; relPath: string }> {
  const absPath = await resolveSafeProjectPathAsync(rootPath, input)
  return { absPath, relPath: normalizeRelPath(path.relative(stripLocalNamespace(rootPath), absPath)) }
}

async function isSensitiveEnclosingVcsPathAsync(vcsRoot: string, absPath: string): Promise<boolean> {
  const resolvedVcsRoot = path.resolve(stripLocalNamespace(vcsRoot))
  const resolvedAbs = path.resolve(stripLocalNamespace(absPath))
  const lexicalRel = normalizeRelPath(path.relative(resolvedVcsRoot, resolvedAbs))
  if (hasSensitiveVcsSegments(lexicalRel)) {
    return true
  }

  if (await pathExists(resolvedVcsRoot)) {
    try {
      const realVcsRoot = await fs.promises.realpath(resolvedVcsRoot)
      const existingAnchor = await findNearestExistingPathAsync(resolvedAbs)
      if (await pathExists(existingAnchor)) {
        const realAnchor = await fs.promises.realpath(existingAnchor)
        const tail = path.relative(existingAnchor, resolvedAbs)
        const realTarget = tail ? path.resolve(realAnchor, tail) : realAnchor
        const realRel = normalizeRelPath(path.relative(realVcsRoot, realTarget))
        if (hasSensitiveVcsSegments(realRel)) {
          return true
        }
      }
    } catch {
      return true
    }
  }

  return false
}

async function findEnclosingVcsRootAsync(projectRoot: string): Promise<string | null> {
  const resolvedRoot = path.resolve(stripLocalNamespace(projectRoot))
  let homeDir: string | null = null
  try {
    const rawHome = os.homedir()
    homeDir = rawHome ? path.resolve(stripLocalNamespace(rawHome)) : null
  } catch {
    homeDir = null
  }
  let cur = resolvedRoot
  for (let i = 0; i <= 64; i++) {
    const parent = path.dirname(cur)
    const isFsRoot = parent === cur
    const isHomeRoot = homeDir !== null && isSameNormalizedPath(cur, homeDir)
    if (cur !== resolvedRoot && (isFsRoot || isHomeRoot)) {
      break
    }
    if ((await pathExists(path.join(cur, '.git'))) || (await pathExists(path.join(cur, '.svn')))) {
      return cur === resolvedRoot ? null : cur
    }
    if (isFsRoot) break
    cur = parent
  }
  return null
}

export async function resolveSafeReadableProjectPathAsync(
  rootPath: string,
  relPath: string
): Promise<{ absPath: string; relPath: string; scope: 'project' | 'vcs-root' }> {
  try {
    const resolved = await resolveProjectFileAsync(rootPath, relPath)
    return { ...resolved, scope: 'project' }
  } catch (projectErr) {
    const input = stripLocalNamespace(relPath).replace(/\\/g, '/')
    if (
      !input ||
      input.includes('\0') ||
      input.startsWith('//') ||
      /^[a-z]:(?!\/)/i.test(input) ||
      (process.platform !== 'win32' && /^[a-z]:/i.test(input))
    ) {
      throw projectErr
    }
    const resolvedRoot = path.resolve(stripLocalNamespace(rootPath))
    const target = path.resolve(resolvedRoot, input)
    if (!escapesRoot(path.relative(resolvedRoot, target))) {
      throw projectErr
    }
    const vcsRoot = await findEnclosingVcsRootAsync(resolvedRoot)
    if (!vcsRoot) {
      throw projectErr
    }
    const safeAbs = await resolveSafeProjectPathAsync(vcsRoot, target)
    if (await isSensitiveEnclosingVcsPathAsync(vcsRoot, safeAbs)) {
      throw projectErr
    }
    const normalizedRel = normalizeRelPath(path.relative(resolvedRoot, safeAbs))
    return { absPath: safeAbs, relPath: normalizedRel, scope: 'vcs-root' }
  }
}

async function parseWorkspaceLinkAsync(
  projectRoot: string,
  rawHref: string
): Promise<ResolvedWorkspaceLink> {
  const denied = { isWorkspaceFile: false }
  const extracted = extractNormalizedLinkTarget(rawHref)
  if (extracted.kind === 'denied') return denied
  if (extracted.kind === 'external') {
    return { isWorkspaceFile: false, externalUrl: extracted.externalUrl }
  }
  try {
    const { relPath } = await resolveProjectFileAsync(projectRoot, extracted.pathPart)
    return relPath
      ? {
          isWorkspaceFile: true,
          relPath,
          startLine: extracted.startLine,
          endLine: extracted.endLine
        }
      : denied
  } catch {
    return denied
  }
}

const FILE_TREE_STAT_CONCURRENCY = 32
const FILE_TREE_SEARCH_DIR_CONCURRENCY = 16

type PreviewEditabilityContext =
  | { kind: 'external' }
  | { kind: 'project'; projectRoot: string; scope: 'project' | 'vcs-root' }

async function readBoundedPreviewSnapshotAsync(
  absPath: string,
  hintSize?: number
): Promise<{ buf: Buffer; truncated: boolean; stat: fs.Stats }> {
  const fh = await fs.promises.open(absPath, 'r')
  try {
    const stat = await fh.stat()
    const maxRead = MAX_PREVIEW_BYTES + 1
    const chunks: Buffer[] = []
    let total = 0
    const initialHint = hintSize && hintSize > 0 ? hintSize : stat.size
    const chunkSize = Math.max(
      4096,
      Math.min(initialHint > 0 ? initialHint + 1 : 64 * 1024, 256 * 1024)
    )
    while (total < maxRead) {
      const remaining = maxRead - total
      const allocLen = Math.min(chunkSize, remaining)
      const chunk = Buffer.allocUnsafe(allocLen)
      const { bytesRead } = await fh.read(chunk, 0, allocLen, total)
      if (bytesRead <= 0) break
      total += bytesRead
      chunks.push(bytesRead === allocLen ? chunk : chunk.subarray(0, bytesRead))
    }
    const truncated = total > MAX_PREVIEW_BYTES
    const raw =
      chunks.length === 0
        ? Buffer.alloc(0)
        : chunks.length === 1
          ? chunks[0]!
          : Buffer.concat(chunks, total)
    const buf = truncated ? raw.subarray(0, MAX_PREVIEW_BYTES) : raw
    return { buf, truncated, stat }
  } finally {
    await fh.close()
  }
}

async function readBoundedImageBufferAsync(
  absPath: string,
  maxBytes: number,
  hintSize?: number
): Promise<{ buf: Buffer; actualBytes: number; tooLarge: boolean }> {
  const fh = await fs.promises.open(absPath, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    const initialChunk =
      hintSize && hintSize > 0
        ? Math.min(hintSize, maxBytes, 256 * 1024)
        : 64 * 1024
    const chunkSize = Math.max(4096, initialChunk)
    while (total <= maxBytes) {
      const remaining = maxBytes + 1 - total
      const allocLen = Math.min(chunkSize, remaining)
      const chunk = Buffer.allocUnsafe(allocLen)
      const { bytesRead } = await fh.read(chunk, 0, allocLen, total)
      if (bytesRead <= 0) break
      total += bytesRead
      if (total > maxBytes) {
        return { buf: Buffer.alloc(0), actualBytes: total, tooLarge: true }
      }
      chunks.push(bytesRead === allocLen ? chunk : chunk.subarray(0, bytesRead))
    }
    const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
    return { buf, actualBytes: total, tooLarge: false }
  } finally {
    await fh.close()
  }
}

async function buildPreviewContentPayloadAsync(
  absPath: string,
  relPath: string,
  st: fs.Stats,
  editCtx: PreviewEditabilityContext
): Promise<FileContentResult> {
  const imageMimeType = getPreviewableImageMimeType(absPath)
  const isSvgImage = imageMimeType === 'image/svg+xml'
  const isRasterImage = Boolean(imageMimeType && !isSvgImage)

  let preContentEditability: FileEditability | null = null
  let inspectedLstat: fs.Stats | null = null
  if (editCtx.kind === 'external') {
    preContentEditability = { allowed: false, reason: 'external' }
  } else if (editCtx.scope !== 'project') {
    preContentEditability = { allowed: false, reason: 'outside-project' }
  } else {
    const fsCheck = await inspectQuickEditFsEntryAsync(editCtx.projectRoot, relPath, absPath)
    if (!fsCheck.ok) {
      preContentEditability = { allowed: false, reason: fsCheck.reason }
    } else {
      inspectedLstat = fsCheck.lstat
    }
  }

  if (isRasterImage && imageMimeType) {
    const rasterEditability: FileEditability = preContentEditability ?? {
      allowed: false,
      reason: 'binary'
    }
    if (st.size > MAX_IMAGE_PREVIEW_BYTES) {
      return {
        relPath,
        absPath,
        content: '',
        encoding: 'binary',
        lineEnding: 'LF',
        isBinary: true,
        truncated: false,
        lineCount: 0,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        editability: rasterEditability,
        imagePreview: {
          dataUrl: null,
          mimeType: imageMimeType,
          bytes: st.size,
          tooLarge: true,
          maxBytes: MAX_IMAGE_PREVIEW_BYTES,
          isSvg: false
        }
      }
    }
    if (st.size === 0) {
      return {
        relPath,
        absPath,
        content: '',
        encoding: 'binary',
        lineEnding: 'LF',
        isBinary: true,
        truncated: false,
        lineCount: 0,
        mtimeMs: st.mtimeMs,
        fileSize: 0,
        editability: rasterEditability,
        imagePreview: {
          dataUrl: null,
          mimeType: imageMimeType,
          bytes: 0,
          tooLarge: false,
          maxBytes: MAX_IMAGE_PREVIEW_BYTES,
          isSvg: false
        }
      }
    }
    const readRes = await readBoundedImageBufferAsync(absPath, MAX_IMAGE_PREVIEW_BYTES, st.size)
    if (readRes.tooLarge) {
      return {
        relPath,
        absPath,
        content: '',
        encoding: 'binary',
        lineEnding: 'LF',
        isBinary: true,
        truncated: false,
        lineCount: 0,
        mtimeMs: st.mtimeMs,
        fileSize: Math.max(st.size, readRes.actualBytes),
        editability: rasterEditability,
        imagePreview: {
          dataUrl: null,
          mimeType: imageMimeType,
          bytes: Math.max(st.size, readRes.actualBytes),
          tooLarge: true,
          maxBytes: MAX_IMAGE_PREVIEW_BYTES,
          isSvg: false
        }
      }
    }
    const imagePreview: FileImagePreview = {
      dataUrl:
        readRes.actualBytes > 0
          ? `data:${imageMimeType};base64,${readRes.buf.toString('base64')}`
          : null,
      mimeType: imageMimeType,
      bytes: readRes.actualBytes,
      tooLarge: false,
      maxBytes: MAX_IMAGE_PREVIEW_BYTES,
      isSvg: false
    }
    return {
      relPath,
      absPath,
      content: '',
      encoding: 'binary',
      lineEnding: 'LF',
      isBinary: true,
      truncated: false,
      lineCount: 0,
      mtimeMs: st.mtimeMs,
      fileSize: readRes.actualBytes,
      editability: rasterEditability,
      imagePreview
    }
  }

  // Dedicated rich binary previews (PDF / audio / video / ZIP / OOXML) before generic text sniffing
  if (getRichPreviewCategory(absPath)) {
    const richPreview = await buildRichPreviewPayloadAsync(absPath, st.size)
    if (richPreview) {
      return {
        relPath,
        absPath,
        content: '',
        encoding: 'binary',
        lineEnding: 'LF',
        isBinary: true,
        truncated: false,
        lineCount: 0,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        editability: preContentEditability ?? { allowed: false, reason: 'binary' },
        richPreview
      }
    }
  }

  const snapshot = await readBoundedPreviewSnapshotAsync(absPath, st.size)
  const effectiveStat = snapshot.stat
  const truncated = snapshot.truncated
  const buf = snapshot.buf

  // Check explicit UTF-16 LE/BE BOM before binary classification (read-only preview; keeps QuickEdit UTF-8 only)
  const utf16Decoded = tryDecodeUtf16BomText(buf, truncated)
  if (utf16Decoded) {
    const lineEnding = detectLineEnding(utf16Decoded.content)
    const lineCount =
      utf16Decoded.content.length === 0 ? 0 : utf16Decoded.content.split(/\r\n|\n/).length
    return {
      relPath,
      absPath,
      content: utf16Decoded.content,
      encoding: utf16Decoded.encoding,
      lineEnding,
      isBinary: false,
      truncated,
      lineCount,
      mtimeMs: effectiveStat.mtimeMs,
      fileSize: effectiveStat.size,
      editability: preContentEditability ?? { allowed: false, reason: 'unsupported-encoding' }
    }
  }

  const analyzed = analyzeQuickEditBuffer(buf, {
    truncated,
    fileSize: effectiveStat.size
  })
  if (analyzed.isBinary) {
    const hexPreview = await buildBinaryHexPreviewAsync(absPath, effectiveStat.size, buf)
    return {
      relPath,
      absPath,
      content: '',
      encoding: 'binary',
      lineEnding: 'LF',
      isBinary: true,
      truncated,
      lineCount: 0,
      mtimeMs: effectiveStat.mtimeMs,
      fileSize: effectiveStat.size,
      editability: preContentEditability ?? { allowed: false, reason: 'binary' },
      richPreview: hexPreview
    }
  }

  let svgImagePreview: FileImagePreview | undefined
  if (isSvgImage) {
    if (effectiveStat.size > MAX_SVG_IMAGE_PREVIEW_BYTES) {
      svgImagePreview = {
        dataUrl: null,
        mimeType: 'image/svg+xml',
        bytes: effectiveStat.size,
        tooLarge: true,
        maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
        isSvg: true
      }
    } else if (effectiveStat.size === 0) {
      svgImagePreview = {
        dataUrl: null,
        mimeType: 'image/svg+xml',
        bytes: 0,
        tooLarge: false,
        maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
        isSvg: true
      }
    } else if (!truncated) {
      svgImagePreview = {
        dataUrl: `data:image/svg+xml;base64,${buf.toString('base64')}`,
        mimeType: 'image/svg+xml',
        bytes: buf.length,
        tooLarge: false,
        maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
        isSvg: true
      }
    } else {
      const readRes = await readBoundedImageBufferAsync(
        absPath,
        MAX_SVG_IMAGE_PREVIEW_BYTES,
        effectiveStat.size
      )
      svgImagePreview = readRes.tooLarge
        ? {
            dataUrl: null,
            mimeType: 'image/svg+xml',
            bytes: Math.max(effectiveStat.size, readRes.actualBytes),
            tooLarge: true,
            maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
            isSvg: true
          }
        : {
            dataUrl:
              readRes.actualBytes > 0
                ? `data:image/svg+xml;base64,${readRes.buf.toString('base64')}`
                : null,
            mimeType: 'image/svg+xml',
            bytes: readRes.actualBytes,
            tooLarge: false,
            maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
            isSvg: true
          }
    }
  }

  let editability: FileEditability
  if (preContentEditability) {
    editability = preContentEditability
  } else if (!analyzed.contentEditability.allowed) {
    editability = analyzed.contentEditability
  } else {
    const writable = await isFileWritableForQuickEditAsync(absPath, inspectedLstat ?? effectiveStat)
    editability = writable ? { allowed: true } : { allowed: false, reason: 'read-only' }
  }

  const content = analyzed.content
  const lineEnding = detectLineEnding(content)
  const lineCount = content.length === 0 ? 0 : content.split(/\r\n|\n/).length
  return {
    relPath,
    absPath,
    content,
    encoding: analyzed.encoding,
    lineEnding,
    isBinary: false,
    truncated,
    lineCount,
    mtimeMs: effectiveStat.mtimeMs,
    fileSize: effectiveStat.size,
    ...(analyzed.sha256 !== undefined ? { sha256: analyzed.sha256 } : {}),
    ...(analyzed.eolKind !== undefined ? { eolKind: analyzed.eolKind } : {}),
    editability,
    ...(svgImagePreview ? { imagePreview: svgImagePreview } : {})
  }
}

export class FileTreeService {
  constructor(
    private readonly paths: PatchbayPaths,
    private readonly options: FileTreeServiceOptions = {}
  ) {}

  private async resolveValidatedSuffixCandidates(
    rootPath: string,
    needle: string,
    extraCheck?: (absPath: string) => Promise<boolean>
  ): Promise<{ candidates: Array<{ relPath: string; absPath: string }>; complete: boolean }> {
    const lookup = await findWorkspaceSuffixCandidates(rootPath, needle, {
      ...(this.options.suffixLookup ?? {}),
      getSvnExecutable: this.options.getSvnExecutable
    })

    const valid: Array<{ relPath: string; absPath: string }> = []
    for (const relPath of lookup.candidates) {
      try {
        const absPath = await resolveSafeProjectPathAsync(rootPath, relPath)
        if (extraCheck && !(await extraCheck(absPath))) continue
        if ((await safeStat(absPath))?.isFile()) {
          valid.push({ relPath, absPath })
        }
      } catch {
        // Ignore symlink/containment failures and inspect remaining candidates
      }
    }

    return { candidates: valid, complete: lookup.complete }
  }

  async listDirectory(
    projectRoot: string,
    relDir = '',
    accessOptions?: ProjectFileAccessOptions
  ): Promise<FileTreeEntry[]> {
    const blockSensitive = accessOptions?.blockSensitivePaths === true
    const absDir = relDir
      ? await resolveSafeProjectPathAsync(projectRoot, relDir)
      : path.resolve(projectRoot)
    const resolvedRoot = path.resolve(projectRoot)
    if (blockSensitive && relDir) {
      const normalizedRelDir = normalizeRelPath(path.relative(resolvedRoot, absDir))
      if (
        normalizedRelDir &&
        (await isSensitiveProjectTargetAsync(projectRoot, normalizedRelDir, absDir))
      ) {
        throw new Error('安全策略已拦截敏感目录访问')
      }
    }
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(absDir, { withFileTypes: true })
    } catch {
      return []
    }

    const mapped = await mapWithConcurrency(
      entries,
      FILE_TREE_STAT_CONCURRENCY,
      async (entry): Promise<FileTreeEntry | null> => {
        const fullPath = path.join(absDir, entry.name)
        const relPath = normalizeRelPath(path.relative(resolvedRoot, fullPath))
        if (blockSensitive && (await isSensitiveProjectTargetAsync(projectRoot, relPath, fullPath))) {
          return null
        }
        let size = 0
        let mtimeMs = 0
        const st = await safeStat(fullPath)
        if (st) {
          size = st.size
          mtimeMs = st.mtimeMs
        }
        return {
          name: entry.name,
          relPath,
          isDirectory: entry.isDirectory(),
          size,
          mtimeMs
        }
      }
    )

    const result = mapped.filter((item): item is FileTreeEntry => item !== null)
    result.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
    })
    return result
  }

  async readFile(
    projectRoot: string,
    relPath: string,
    accessOptions?: ProjectFileAccessOptions
  ): Promise<FileContentResult> {
    const blockSensitive = accessOptions?.blockSensitivePaths === true
    const allowEnclosingVcsRoot = accessOptions?.allowEnclosingVcsRoot !== false
    const { absPath, relPath: safeRelPath, scope } = allowEnclosingVcsRoot
      ? await resolveSafeReadableProjectPathAsync(projectRoot, relPath)
      : { ...(await resolveProjectFileAsync(projectRoot, relPath)), scope: 'project' as const }
    if (blockSensitive && (await isSensitiveProjectTargetAsync(projectRoot, safeRelPath, absPath))) {
      throw new Error('安全策略已拦截敏感文件读取')
    }
    const st = await fs.promises.stat(absPath)
    return buildPreviewContentPayloadAsync(absPath, safeRelPath, st, {
      kind: 'project',
      projectRoot,
      scope
    })
  }

  async readExternalFile(rawHref: string): Promise<ExternalFileContentResult> {
    const parsed = parseExternalLocalFileHref(rawHref)
    if (!parsed) {
      throw new Error(`无效的本地文件路径：${rawHref}`)
    }
    const { absPath, normalizedPath, startLine, endLine } = parsed
    if (isCredentialBlacklistedPath(absPath)) {
      throw new Error(`安全策略已拦截敏感凭证文件读取：${absPath}`)
    }
    let st: fs.Stats
    try {
      st = await fs.promises.stat(absPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`文件不存在：${absPath}`)
      }
      throw err
    }
    if (st.isDirectory()) {
      throw new Error(`目标是文件夹而非文件：${absPath}`)
    }
    if (!st.isFile()) {
      throw new Error(`目标不是可读取的普通文件：${absPath}`)
    }
    let realPath: string
    try {
      realPath = await fs.promises.realpath(absPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`文件不存在：${absPath}`)
      }
      throw new Error(`解析外部文件路径失败：${err instanceof Error ? err.message : String(err)}`)
    }
    if (isCredentialBlacklistedPath(realPath)) {
      throw new Error(`安全策略已拦截敏感凭证文件读取：${absPath}`)
    }

    const base = await buildPreviewContentPayloadAsync(absPath, normalizedPath, st, {
      kind: 'external'
    })
    return {
      ...base,
      isExternal: true,
      startLine,
      endLine
    }
  }

  async searchFiles(
    projectRoot: string,
    query: string,
    limit = 40,
    options?: { includeDirectories?: boolean; blockSensitivePaths?: boolean }
  ): Promise<FileSearchMatch[]> {
    const resolvedRoot = path.resolve(projectRoot)
    if (!(await pathExists(resolvedRoot))) return []
    const needle = query.trim().toLowerCase().replace(/\\/g, '/')
    const includeDirectories = options?.includeDirectories === true
    const blockSensitive = options?.blockSensitivePaths === true
    const matches: Array<FileSearchMatch & { score: number; depth: number; absPath: string }> = []
    let currentLevel: Array<{ dir: string; relPrefix: string; depth: number }> = [
      { dir: resolvedRoot, relPrefix: '', depth: 0 }
    ]
    let visited = 0
    const maxVisited = FILE_TREE_SEARCH_MAX_VISITED

    while (currentLevel.length > 0 && visited < maxVisited) {
      const batch = currentLevel.slice(0, FILE_TREE_SEARCH_DIR_CONCURRENCY)
      const remaining = currentLevel.slice(FILE_TREE_SEARCH_DIR_CONCURRENCY)
      const nextLevel: Array<{ dir: string; relPrefix: string; depth: number }> = []

      const batchResults = await mapWithConcurrency(
        batch,
        FILE_TREE_SEARCH_DIR_CONCURRENCY,
        async (item) => {
          try {
            const dirents = await fs.promises.readdir(item.dir, { withFileTypes: true })
            return { item, dirents }
          } catch {
            return { item, dirents: null }
          }
        }
      )

      for (const { item, dirents } of batchResults) {
        if (!dirents) continue
        if (visited >= maxVisited) break
        for (const d of dirents) {
          if (visited >= maxVisited) break
          visited++
          const relPath = item.relPrefix ? `${item.relPrefix}/${d.name}` : d.name
          const fullPath = path.join(item.dir, d.name)
          if (blockSensitive && isQuickEditSensitiveRelPath(relPath)) continue
          const isSym = d.isSymbolicLink()
          if (d.isDirectory()) {
            if (WORKSPACE_SEARCH_IGNORED_DIRS_LOWER.has(d.name.toLowerCase())) continue
            nextLevel.push({ dir: fullPath, relPrefix: relPath, depth: item.depth + 1 })
            if (includeDirectories) {
              const score = scoreFileSearchCandidate(d.name, relPath, needle, true, item.depth)
              if (score > 0) {
                matches.push({ relPath, name: d.name, isDirectory: true, score, depth: item.depth, absPath: fullPath })
              }
            }
            continue
          }
          if (blockSensitive && isSym) {
            if (await isSensitiveProjectTargetAsync(projectRoot, relPath, fullPath)) continue
            const targetStat = await safeStat(fullPath)
            if (targetStat?.isDirectory()) continue
          }
          const score = scoreFileSearchCandidate(d.name, relPath, needle, false, item.depth)
          if (score > 0) {
            matches.push({ relPath, name: d.name, score, depth: item.depth, absPath: fullPath })
          }
        }
      }

      currentLevel = remaining.length > 0 ? [...remaining, ...nextLevel] : nextLevel
    }

    matches.sort(
      (a, b) =>
        b.score - a.score ||
        a.depth - b.depth ||
        a.relPath.length - b.relPath.length ||
        a.relPath.localeCompare(b.relPath)
    )
    if (!blockSensitive) {
      return matches
        .slice(0, limit)
        .map(({ relPath, name, isDirectory }) =>
          isDirectory ? { relPath, name, isDirectory: true } : { relPath, name }
        )
    }
    const safeMatches: FileSearchMatch[] = []
    for (const item of matches) {
      if (safeMatches.length >= limit) break
      if (await isSensitiveProjectTargetAsync(projectRoot, item.relPath, item.absPath)) continue
      safeMatches.push(
        item.isDirectory
          ? { relPath: item.relPath, name: item.name, isDirectory: true }
          : { relPath: item.relPath, name: item.name }
      )
    }
    return safeMatches
  }

  async resolveLink(
    projectRoot: string,
    rawHref: string,
    previousRootPaths?: readonly string[],
    accessOptions?: ProjectFileAccessOptions
  ): Promise<ResolvedWorkspaceLink> {
    const blockSensitive = accessOptions?.blockSensitivePaths === true
    const allowEnclosingVcsRoot = accessOptions?.allowEnclosingVcsRoot !== false
    const extracted = extractNormalizedLinkTarget(rawHref)
    if (extracted.kind === 'denied') {
      return { isWorkspaceFile: false }
    }
    if (extracted.kind === 'external') {
      return { isWorkspaceFile: false, externalUrl: extracted.externalUrl }
    }

    const resolvedProjectRoot = path.resolve(stripLocalNamespace(projectRoot))
    const parsed = await parseWorkspaceLinkAsync(projectRoot, rawHref)
    let anyIncomplete = false

    const isAllowedTarget = async (rel: string, abs: string): Promise<boolean> => {
      if (!blockSensitive) return true
      return !(await isSensitiveProjectTargetAsync(projectRoot, rel, abs))
    }

    // Step 1: Strict match inside projectRoot (exact file, then bare/partial suffix discovery)
    if (parsed.isWorkspaceFile && parsed.relPath) {
      try {
        const exactAbs = await resolveSafeProjectPathAsync(projectRoot, parsed.relPath)
        if ((await safeStat(exactAbs))?.isFile()) {
          if (!(await isAllowedTarget(parsed.relPath, exactAbs))) {
            return { isWorkspaceFile: false }
          }
          return parsed
        }
      } catch {
        return { isWorkspaceFile: false }
      }

      if (!extracted.isAbsoluteInput && !extracted.isExplicitRelative) {
        const needle = parsed.relPath.toLowerCase().replace(/\\/g, '/')
        const lookup = await this.resolveValidatedSuffixCandidates(
          projectRoot,
          needle,
          blockSensitive
            ? async (absPath) => {
                const rel = normalizeRelPath(path.relative(resolvedProjectRoot, absPath))
                return isAllowedTarget(rel, absPath)
              }
            : undefined
        )
        if (!lookup.complete) anyIncomplete = true
        if (lookup.candidates.length === 1 && lookup.complete) {
          return {
            ...parsed,
            relPath: lookup.candidates[0]!.relPath
          }
        }
        if (lookup.candidates.length > 0) {
          return {
            isWorkspaceFile: false,
            candidates: lookup.candidates.map((c) => c.relPath),
            ...(lookup.complete ? {} : { incomplete: true }),
            startLine: parsed.startLine,
            endLine: parsed.endLine
          }
        }
      }
    }

    // Step 1.5: Remap legacy absolute/file:/// links recorded under a previous project rootPath
    // Note: Step 1 already returned if the file existed under current projectRoot; reaching here
    // means the exact path was absent (including when an old subdirectory was hoisted into a parent root).
    if (
      extracted.isAbsoluteInput &&
      previousRootPaths &&
      previousRootPaths.length > 0
    ) {
      const normalizedInput = stripLocalNamespace(extracted.pathPart).replace(/\\/g, '/')
      const validAbsoluteInput =
        normalizedInput.length > 0 &&
        !normalizedInput.includes('\0') &&
        !normalizedInput.startsWith('//') &&
        !/^[a-z]:(?!\/)/i.test(normalizedInput) &&
        (process.platform === 'win32' || !/^[a-z]:/i.test(normalizedInput))

      if (validAbsoluteInput) {
        const targetAbs = path.resolve(normalizedInput)
        for (const prevRootRaw of previousRootPaths) {
          const trimmedPrev = typeof prevRootRaw === 'string' ? prevRootRaw.trim() : ''
          if (!trimmedPrev || trimmedPrev.includes('\0')) continue
          const resolvedPrevRoot = path.resolve(stripLocalNamespace(trimmedPrev))
          const relFromPrev = path.relative(resolvedPrevRoot, targetAbs)
          if (!relFromPrev || escapesRoot(relFromPrev)) continue
          const normalizedRel = normalizeRelPath(relFromPrev)
          if (!normalizedRel) continue
          try {
            const remappedAbs = await resolveSafeProjectPathAsync(projectRoot, normalizedRel)
            if (
              (await safeStat(remappedAbs))?.isFile() &&
              (await isAllowedTarget(normalizedRel, remappedAbs))
            ) {
              return {
                isWorkspaceFile: true,
                relPath: normalizedRel,
                startLine: extracted.startLine,
                endLine: extracted.endLine
              }
            }
          } catch {
            // Reject symlinks/junctions escaping the current projectRoot and continue checking
          }
        }
      }
    }

    if (!allowEnclosingVcsRoot) {
      return anyIncomplete ? { isWorkspaceFile: false, incomplete: true } : { isWorkspaceFile: false }
    }

    // Step 2: Enclosing VCS repository root fallback (e.g. Unity `Y:\repo\Assets` under `Y:\repo\.svn`
    // or monorepo package under `<repo>/.git`), strictly requiring an existing file inside vcsRoot.
    const vcsRoot = await findEnclosingVcsRootAsync(resolvedProjectRoot)
    if (vcsRoot) {
      const normalizedInput = stripLocalNamespace(extracted.pathPart).replace(/\\/g, '/')
      const validInput =
        normalizedInput.length > 0 &&
        !normalizedInput.includes('\0') &&
        !normalizedInput.startsWith('//') &&
        !/^[a-z]:(?!\/)/i.test(normalizedInput) &&
        (process.platform === 'win32' || !/^[a-z]:/i.test(normalizedInput))

      if (validInput) {
        const targetFromProject = path.resolve(resolvedProjectRoot, normalizedInput)
        const lexicallyInsideProject = !escapesRoot(
          path.relative(resolvedProjectRoot, targetFromProject)
        )

        // Never bypass a symlink/junction escape that originated inside projectRoot
        if (lexicallyInsideProject && !parsed.isWorkspaceFile) {
          return { isWorkspaceFile: false }
        }

        // 2a. Explicit absolute / file:/// / `../` path resolved from projectRoot into vcsRoot
        if (!lexicallyInsideProject) {
          try {
            const safeAbs = await resolveSafeProjectPathAsync(vcsRoot, targetFromProject)
            if (
              !(await isSensitiveEnclosingVcsPathAsync(vcsRoot, safeAbs)) &&
              (await safeStat(safeAbs))?.isFile()
            ) {
              const relFromProject = normalizeRelPath(
                path.relative(resolvedProjectRoot, safeAbs)
              )
              if (relFromProject) {
                return {
                  isWorkspaceFile: true,
                  relPath: relFromProject,
                  startLine: extracted.startLine,
                  endLine: extracted.endLine
                }
              }
            }
          } catch {
            // Outside vcsRoot or blocked symlink/junction
          }
        }

        // 2b. Non-absolute path written relative to vcsRoot (e.g. `.agents/skills/pm-svn/SKILL.md`
        // or bare partial path `pm-svn/SKILL.md`)
        if (!extracted.isAbsoluteInput) {
          try {
            const exactVcsAbs = await resolveSafeProjectPathAsync(vcsRoot, normalizedInput)
            if (
              !(await isSensitiveEnclosingVcsPathAsync(vcsRoot, exactVcsAbs)) &&
              (await safeStat(exactVcsAbs))?.isFile()
            ) {
              const relFromProject = normalizeRelPath(
                path.relative(resolvedProjectRoot, exactVcsAbs)
              )
              if (relFromProject) {
                return {
                  isWorkspaceFile: true,
                  relPath: relFromProject,
                  startLine: extracted.startLine,
                  endLine: extracted.endLine
                }
              }
            }
          } catch {
            // Ignore paths escaping vcsRoot
          }

          if (!extracted.isExplicitRelative && parsed.isWorkspaceFile && parsed.relPath) {
            const needle = parsed.relPath.toLowerCase().replace(/\\/g, '/')
            const lookup = await this.resolveValidatedSuffixCandidates(
              vcsRoot,
              needle,
              async (absPath) => !(await isSensitiveEnclosingVcsPathAsync(vcsRoot, absPath))
            )
            if (!lookup.complete) anyIncomplete = true
            const mappedCandidates = lookup.candidates
              .map((c) => normalizeRelPath(path.relative(resolvedProjectRoot, c.absPath)))
              .filter(Boolean)
            if (mappedCandidates.length === 1 && lookup.complete) {
              return {
                isWorkspaceFile: true,
                relPath: mappedCandidates[0]!,
                startLine: extracted.startLine,
                endLine: extracted.endLine
              }
            }
            if (mappedCandidates.length > 0) {
              return {
                isWorkspaceFile: false,
                candidates: mappedCandidates,
                ...(lookup.complete ? {} : { incomplete: true }),
                startLine: extracted.startLine,
                endLine: extracted.endLine
              }
            }
          }
        }
      }
    }

    return anyIncomplete ? { isWorkspaceFile: false, incomplete: true } : { isWorkspaceFile: false }
  }

  async stageImageAttachment(input: {
    sessionId: string
    fileName: string
    mimeType: string
    base64Data: string
  }): Promise<StagedAttachment> {
    const tmpDir = this.paths.sessionTmpDir(input.sessionId)
    await fs.promises.mkdir(tmpDir, { recursive: true })
    const id = crypto.randomUUID()
    const safeFileNameInput = (typeof input.fileName === 'string' ? input.fileName : '')
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
    const rawExt = path.extname(safeFileNameInput)
    const ext = resolveSafeStagedImageExt(safeFileNameInput, input.mimeType)
    const base = path
      .basename(safeFileNameInput, rawExt)
      .replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, '_')
      .replace(/^\.+|\.+$/g, '')
      .trim()
      .slice(0, 60)
    const safeName = `${Date.now()}-${id.slice(0, 8)}-${base || 'paste'}${ext}`
    const absPath = path.join(tmpDir, safeName)
    const cleaned = input.base64Data.replace(/^data:[^;]+;base64,/, '')
    const buf = Buffer.from(cleaned, 'base64')
    await fs.promises.writeFile(absPath, buf, { flag: 'wx' })
    const safeMime = resolveSafeRasterImageMime(absPath, input.mimeType) ?? 'application/octet-stream'

    return {
      id,
      fileName: safeFileNameInput || safeName,
      absPath,
      mimeType: safeMime,
      size: buf.length
    }
  }

  async readSessionAttachment(input: {
    sessionId: string
    absPath: string
    mimeType?: string
  }): Promise<{ dataUrl: string; mimeType: string; size: number } | null> {
    if (!input.sessionId || !input.absPath || !path.isAbsolute(input.absPath)) {
      return null
    }
    const tmpDir = this.paths.sessionTmpDir(input.sessionId)
    let safePath: string
    try {
      safePath = await resolveSafeProjectPathAsync(tmpDir, input.absPath)
    } catch {
      return null
    }
    const stat = await safeStat(safePath)
    if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > MAX_ATTACHMENT_READ_BYTES) {
      return null
    }
    const mimeType = resolveSafeRasterImageMime(safePath, input.mimeType)
    if (!mimeType) return null
    const buf = await fs.promises.readFile(safePath)
    return {
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
      mimeType,
      size: buf.length
    }
  }
}
