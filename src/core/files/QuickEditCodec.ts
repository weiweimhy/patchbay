import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { FileEditBlockReason, FileEditability, FileEolKind } from '@shared/types'
import { safeLstat } from '../utils/asyncFs'

/** Maximum file size (both input and encoded output) eligible for Quick Edit: 1 MiB. */
export const MAX_QUICK_EDIT_BYTES = 1024 * 1024 // 1,048,576 bytes

/** Raw 3-byte UTF-8 Byte Order Mark. */
export const UTF8_BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf])

export type DetectedFileEncoding = 'utf-8' | 'utf-8-bom' | 'gb18030' | 'binary'
export type QuickEditEncoding = 'utf-8' | 'utf-8-bom'
export type QuickEditWritableEolKind = 'LF' | 'CRLF' | 'none'

export interface DecodedTextBuffer {
  isBinary: boolean
  encoding: DetectedFileEncoding
  content: string
}

export interface QuickEditBufferAnalysis {
  isBinary: boolean
  encoding: DetectedFileEncoding
  hasBom: boolean
  /** Decoded text with leading single UTF-8 BOM stripped, preserving original line endings. */
  content: string
  /** LF-normalized editor text (only present for non-binary, non-truncated buffers). */
  editorContent?: string
  /** Exact raw line ending classification (omitted when binary or truncated). */
  eolKind?: FileEolKind
  /** Lowercase 64-char SHA-256 hex digest of complete raw disk bytes (omitted when binary or truncated). */
  sha256?: string
  /** Content-level editability gate (binary / truncated / too-large / unsupported-encoding / mixed-eol). */
  contentEditability: FileEditability
}

export interface QuickEditEncodeOptions {
  hasBom: boolean
  eolKind: FileEolKind
  maxBytes?: number
}

export type QuickEditContentValidationError =
  | { ok: false; code: 'INVALID_INPUT'; message: string }
  | { ok: false; code: 'NOT_EDITABLE'; reason: 'mixed-eol'; message: string }
  | {
      ok: false
      code: 'TOO_LARGE'
      reason: 'too-large'
      message: string
      byteLength: number
      maxBytes: number
    }

export type QuickEditEncodeResult =
  | {
      ok: true
      buffer: Buffer
      sha256: string
      byteLength: number
      eolKind: FileEolKind
      encoding: QuickEditEncoding
    }
  | QuickEditContentValidationError

const BINARY_CONTROL_SAMPLE_BYTES = 8192

const QUICK_EDIT_SENSITIVE_DIRS = new Set([
  '.git',
  '.svn',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.azure'
])

const QUICK_EDIT_SENSITIVE_EXACT_FILES = new Set([
  'auth.json',
  'oauth_creds.json',
  'cookies.txt',
  'cookies.sqlite',
  'credentials.json',
  'application_default_credentials.json',
  'token.json',
  'tokens.json',
  'secret.json',
  'secrets.json',
  'keychain.json',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_ecdsa.pub',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials'
])

const QUICK_EDIT_SENSITIVE_BASENAME_PATTERNS: RegExp[] = [
  /^auth[._-].+\.json$/i,
  /^oauth[._-].+\.json$/i,
  /\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx|crt|cer|der)$/i
]

function stripLocalNamespace(input: string): string {
  return input.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, '')
}

function normalizeRelPathInternal(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
}

function escapesRootInternal(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || path.isAbsolute(rel)
}

function normalizeSegmentForQuickEditSensitive(seg: string): string {
  // Windows NTFS strips trailing dots and spaces when resolving names (e.g. `.git.` -> `.git`, `.env ` -> `.env`).
  return seg.replace(/[.\s]+$/g, '').toLowerCase()
}

export function hasUtf8Bom(input: Buffer | string): boolean {
  return typeof input === 'string'
    ? input.startsWith('\uFEFF')
    : input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf
}

export function stripUtf8Bom(text: string): string {
  return hasUtf8Bom(text) ? text.slice(1) : text
}

export function computeSha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function hasExcessiveBinaryControlBytes(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, BINARY_CONTROL_SAMPLE_BYTES)
  if (sampleLen === 0) return false
  let suspicious = 0
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!
    if (b === 0) return true
    const isAllowedControl =
      b === 0x09 || // \t
      b === 0x0a || // \n
      b === 0x0b || // \v
      b === 0x0c || // \f
      b === 0x0d || // \r
      b === 0x1b    // ESC
    if ((b < 0x20 && !isAllowedControl) || b === 0x7f) {
      suspicious += 1
    }
  }
  if (suspicious === 0) return false
  return suspicious / sampleLen > 0.05 || (sampleLen <= 64 && suspicious >= 2)
}

/**
 * Decodes a file buffer with strict binary detection and GB18030 fallback:
 * 1. Any NUL byte or excessive control bytes immediately classifies as binary.
 * 2. Strict UTF-8 is tried first, detecting a single leading 3-byte BOM before decoding
 *    and stripping only that single BOM (`ignoreBOM: true`) for lossless round-trip fidelity.
 * 3. When strict UTF-8 fails, fall back to native `TextDecoder('gb18030', { fatal: true })`.
 */
export function decodeTextBuffer(buf: Buffer | null, truncated = false): DecodedTextBuffer {
  if (!buf || buf.length === 0) {
    return { isBinary: false, encoding: 'utf-8', content: '' }
  }
  if (buf.includes(0) || hasExcessiveBinaryControlBytes(buf)) {
    return { isBinary: true, encoding: 'binary', content: '' }
  }
  try {
    const bom = hasUtf8Bom(buf)
    const payload = bom ? buf.subarray(3) : buf
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload, {
      stream: truncated
    })
    return {
      isBinary: false,
      encoding: bom ? 'utf-8-bom' : 'utf-8',
      content: decoded
    }
  } catch {
    // Not valid UTF-8; attempt GB18030 fallback
  }

  try {
    const decoded = new TextDecoder('gb18030', { fatal: true }).decode(buf, { stream: truncated })
    return {
      isBinary: false,
      encoding: 'gb18030',
      content: decoded
    }
  } catch {
    return { isBinary: true, encoding: 'binary', content: '' }
  }
}

export function isLikelyBinary(buf: Buffer | null, truncated = false): boolean {
  return decodeTextBuffer(buf, truncated).isBinary
}

/**
 * Classifies the exact line ending style of raw decoded text in a single O(n) pass.
 * Distinguishes pure `LF`, pure `CRLF`, pure `CR`, `mixed` (any combination), and `none` (no newlines).
 */
export function detectExactEolKind(text: string): FileEolKind {
  let hasCrlf = false
  let hasLf = false
  let hasCr = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x0d) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
        hasCrlf = true
        i += 1
      } else {
        hasCr = true
      }
    } else if (code === 0x0a) {
      hasLf = true
    }
  }

  const kinds = (hasCrlf ? 1 : 0) + (hasLf ? 1 : 0) + (hasCr ? 1 : 0)
  if (kinds === 0) return 'none'
  if (kinds > 1) return 'mixed'
  if (hasCrlf) return 'CRLF'
  if (hasLf) return 'LF'
  return 'CR'
}

export function isEditableEncoding(encoding: string): encoding is QuickEditEncoding {
  return encoding === 'utf-8' || encoding === 'utf-8-bom'
}

export function isEditableEolKind(eolKind: FileEolKind): eolKind is QuickEditWritableEolKind {
  return eolKind === 'LF' || eolKind === 'CRLF' || eolKind === 'none'
}

/**
 * Converts clean `CRLF`/`LF`/`none` content into CM6's internal LF-normalized form.
 */
export function normalizeContentToLf(text: string): string {
  return text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text
}

/**
 * Validates editor content before encoding back to disk:
 * rejects NUL (`\0`), unnormalized CR (`\r`), and unpaired UTF-16 surrogates.
 */
export function validateQuickEditEditorContent(
  content: string
): { ok: true } | { ok: false; code: 'INVALID_INPUT'; message: string } {
  if (typeof content !== 'string') {
    return { ok: false, code: 'INVALID_INPUT', message: '写入正文必须是字符串' }
  }
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i)
    if (code === 0x0000) {
      return { ok: false, code: 'INVALID_INPUT', message: '正文包含非法 NUL 字节，已拒绝写入' }
    }
    if (code === 0x000d) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: '正文包含未规范化的回车符 (CR)，请使用 LF 换行格式'
      }
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < content.length) {
        const next = content.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1
          continue
        }
      }
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: '正文包含孤立的 UTF-16 高代理字符，无法安全编码为 UTF-8'
      }
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: '正文包含孤立的 UTF-16 低代理字符，无法安全编码为 UTF-8'
      }
    }
  }
  return { ok: true }
}

/**
 * Encodes LF-normalized editor content back into exact UTF-8 / UTF-8 BOM + LF / CRLF disk bytes.
 * - Strictly preserves a single leading BOM when `hasBom` is true (never duplicates BOM).
 * - Restores `\r\n` when `eolKind === 'CRLF'`; keeps `\n` for `'LF'` and `'none'` (new newlines default to LF).
 * - Never appends or strips trailing newlines.
 * - Enforces the post-encoding byte limit (`MAX_QUICK_EDIT_BYTES` by default).
 */
export function encodeQuickEditContent(
  content: string,
  options: QuickEditEncodeOptions
): QuickEditEncodeResult {
  if (!isEditableEolKind(options.eolKind)) {
    return {
      ok: false,
      code: 'NOT_EDITABLE',
      reason: 'mixed-eol',
      message: '文件包含混合行尾或孤立 CR 行尾，不允许快速编辑写回'
    }
  }

  const validation = validateQuickEditEditorContent(content)
  if (!validation.ok) {
    return validation
  }

  const restored = options.eolKind === 'CRLF' ? content.replace(/\n/g, '\r\n') : content
  const bodyBuf = Buffer.from(restored, 'utf8')
  const buffer = options.hasBom
    ? Buffer.concat([UTF8_BOM_BYTES, bodyBuf], UTF8_BOM_BYTES.length + bodyBuf.length)
    : bodyBuf

  const maxBytes = options.maxBytes ?? MAX_QUICK_EDIT_BYTES
  if (buffer.length > maxBytes) {
    return {
      ok: false,
      code: 'TOO_LARGE',
      reason: 'too-large',
      message: `编码后文件大小 (${buffer.length} 字节) 超出快速编辑上限 (${maxBytes} 字节)`,
      byteLength: buffer.length,
      maxBytes
    }
  }

  return {
    ok: true,
    buffer,
    sha256: computeSha256Hex(buffer),
    byteLength: buffer.length,
    eolKind: detectExactEolKind(restored),
    encoding: options.hasBom ? 'utf-8-bom' : 'utf-8'
  }
}

/**
 * Analyzes raw file bytes for preview + Quick Edit eligibility.
 * Computes `sha256` and `eolKind` ONLY when the buffer is non-binary and not truncated.
 */
export function analyzeQuickEditBuffer(
  rawBytes: Buffer,
  options?: { truncated?: boolean; fileSize?: number; maxEditBytes?: number }
): QuickEditBufferAnalysis {
  const truncated = Boolean(options?.truncated)
  const actualSize = options?.fileSize ?? rawBytes.length
  const maxEditBytes = options?.maxEditBytes ?? MAX_QUICK_EDIT_BYTES
  const decoded = decodeTextBuffer(rawBytes, truncated)

  if (decoded.isBinary) {
    return {
      isBinary: true,
      encoding: 'binary',
      hasBom: false,
      content: '',
      contentEditability: { allowed: false, reason: 'binary' }
    }
  }

  const hasBom = decoded.encoding === 'utf-8-bom'
  if (truncated) {
    return {
      isBinary: false,
      encoding: decoded.encoding,
      hasBom,
      content: decoded.content,
      contentEditability: { allowed: false, reason: 'truncated' }
    }
  }

  const sha256 = computeSha256Hex(rawBytes)
  const eolKind = detectExactEolKind(decoded.content)
  const editorContent = normalizeContentToLf(decoded.content)

  let contentEditability: FileEditability = { allowed: true }
  if (actualSize > maxEditBytes || rawBytes.length > maxEditBytes) {
    contentEditability = { allowed: false, reason: 'too-large' }
  } else if (!isEditableEncoding(decoded.encoding)) {
    contentEditability = { allowed: false, reason: 'unsupported-encoding' }
  } else if (!isEditableEolKind(eolKind)) {
    contentEditability = { allowed: false, reason: 'mixed-eol' }
  }

  return {
    isBinary: false,
    encoding: decoded.encoding,
    hasBom,
    content: decoded.content,
    editorContent,
    eolKind,
    sha256,
    contentEditability
  }
}

/**
 * Checks whether a project-relative path targets sensitive VCS metadata, credential directories,
 * secret files, or NTFS alternate data streams.
 * Explicitly exempts `.env.example`, `.env.sample`, and `.env.template` unless placed inside a sensitive directory.
 */
export function isQuickEditSensitiveRelPath(relPath: string): boolean {
  const normalized = normalizeRelPathInternal(relPath)
  if (!normalized || escapesRootInternal(normalized)) return true
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return true

  const cleanedSegments: string[] = []
  for (const seg of segments) {
    // Reject Windows NTFS alternate data streams (e.g. `.env::$DATA`, `notes.txt:stream`)
    if (seg.includes(':')) return true
    const cleaned = normalizeSegmentForQuickEditSensitive(seg)
    if (!cleaned || QUICK_EDIT_SENSITIVE_DIRS.has(cleaned)) {
      return true
    }
    cleanedSegments.push(cleaned)
  }

  for (let i = 1; i < cleanedSegments.length; i++) {
    if (cleanedSegments[i] === 'hosts.yml' && cleanedSegments[i - 1] === 'gh') {
      return true
    }
  }

  const base = cleanedSegments[cleanedSegments.length - 1]!
  if (/^\.env(?:\..+)?$/i.test(base)) {
    return !/^\.env\.(?:example|sample|template)$/i.test(base)
  }
  if (QUICK_EDIT_SENSITIVE_EXACT_FILES.has(base)) {
    return true
  }
  for (const re of QUICK_EDIT_SENSITIVE_BASENAME_PATTERNS) {
    if (re.test(base)) return true
  }
  return false
}

/**
 * Checks whether any ancestor directory in an absolute path is a known credential directory
 * (e.g. `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.azure`, `.git`, `.svn`).
 */
export function hasSensitiveAbsoluteDirSegment(absPath: string): boolean {
  const normalized = stripLocalNamespace(absPath).replace(/\\/g, '/')
  const rawSegments = normalized.split('/').filter(Boolean)
  for (let i = 0; i < rawSegments.length - 1; i++) {
    const raw = rawSegments[i]!
    if (i === 0 && /^[a-z]:$/i.test(raw)) continue
    const cleaned = normalizeSegmentForQuickEditSensitive(raw.replace(/:.*$/, ''))
    if (QUICK_EDIT_SENSITIVE_DIRS.has(cleaned)) {
      return true
    }
  }
  return false
}

export type QuickEditFsEntryInspection =
  | { ok: true; lstat: fs.Stats }
  | { ok: false; reason: FileEditBlockReason }

/**
 * Inspects path-level and filesystem-entry-level Quick Edit eligibility for a file within `projectRoot`:
 * 1. Sensitive path check on lexical relative path
 * 2. Segment-by-segment `lstat` walk from `projectRoot` downwards (rejects any symlink or Windows junction)
 * 3. Regular-file check (`isFile()`) and hardlink check (`nlink > 1`)
 * 4. Realpath containment & sensitive path check
 */
export async function inspectQuickEditFsEntryAsync(
  projectRoot: string,
  relPath: string,
  absPath: string
): Promise<QuickEditFsEntryInspection> {
  const normalizedRel = normalizeRelPathInternal(relPath)
  if (!normalizedRel || escapesRootInternal(normalizedRel)) {
    return { ok: false, reason: 'outside-project' }
  }
  if (isQuickEditSensitiveRelPath(normalizedRel)) {
    return { ok: false, reason: 'sensitive' }
  }

  const resolvedRoot = path.resolve(stripLocalNamespace(projectRoot))
  const segments = normalizedRel.split('/').filter(Boolean)
  if (segments.length === 0) {
    return { ok: false, reason: 'not-regular-file' }
  }

  let cur = resolvedRoot
  let targetLstat: fs.Stats | null = null
  for (const seg of segments) {
    cur = path.join(cur, seg)
    const lst = await safeLstat(cur)
    if (!lst) {
      return { ok: false, reason: 'not-regular-file' }
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, reason: 'symlink' }
    }
    targetLstat = lst
  }

  if (!targetLstat || !targetLstat.isFile()) {
    return { ok: false, reason: 'not-regular-file' }
  }
  if (targetLstat.nlink > 1) {
    return { ok: false, reason: 'hardlink' }
  }

  try {
    const [realRoot, realTarget] = await Promise.all([
      fs.promises.realpath(resolvedRoot),
      fs.promises.realpath(absPath)
    ])
    const realRel = normalizeRelPathInternal(path.relative(realRoot, realTarget))
    if (!realRel || escapesRootInternal(realRel)) {
      return { ok: false, reason: 'outside-project' }
    }
    if (isQuickEditSensitiveRelPath(realRel) || hasSensitiveAbsoluteDirSegment(realTarget)) {
      return { ok: false, reason: 'sensitive' }
    }
  } catch {
    return { ok: false, reason: 'symlink' }
  }

  return { ok: true, lstat: targetLstat }
}

/**
 * Checks whether a regular file is writable by the current process without mutating permissions.
 */
export async function isFileWritableForQuickEditAsync(
  absPath: string,
  st: fs.Stats
): Promise<boolean> {
  if ((st.mode & 0o222) === 0) {
    return false
  }
  try {
    await fs.promises.access(absPath, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}
