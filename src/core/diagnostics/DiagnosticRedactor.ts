import os from 'node:os'
import path from 'node:path'

export const DIAGNOSTIC_REDACTOR_VERSION = 'p11-v1'

const MAX_OBJECT_DEPTH = 12

/**
 * Error thrown when the post-sanitize leak audit detects an un-erasable credential pattern
 * before writing a diagnostic archive to disk.
 */
export class DiagnosticLeakAuditError extends Error {
  public readonly entryName: string
  public readonly matchedRule: string

  constructor(entryName: string, matchedRule: string) {
    super(
      `Diagnostic export aborted: high-confidence sensitive pattern (${matchedRule}) remained in "${entryName}" after redaction`
    )
    this.name = 'DiagnosticLeakAuditError'
    this.entryName = entryName
    this.matchedRule = matchedRule
  }
}

const BLACKLISTED_BASENAME_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\.env(?:\..+)?$/i, '.env file'],
  [/\.(?:pem|key|p12|pfx)$/i, 'private key or certificate file'],
  [/(?:secret|credential|token)/i, 'secret/credential/token file'],
  [/^oauth_creds\.json$/i, 'oauth_creds.json'],
  [/^auth\.json$/i, 'auth.json'],
  [/^cookies(?:\..+)?$/i, 'cookies file'],
  [/^messages\.json$/i, 'session chat transcript (messages.json)'],
  [/^patchbay\.db(?:-wal|-shm|-journal)?$/i, 'main SQLite database (patchbay.db)'],
  [/^search-index\.db(?:-wal|-shm|-journal)?$/i, 'search index database (search-index.db)'],
  [/^approval-audit(?:\.\d+)?\.jsonl$/i, 'approval-audit.jsonl'],
  [/^paired_devices(?:$|\..+)/i, 'paired_devices']
]

const BLACKLISTED_DIR_SEGMENTS = new Set(['certs', 'backups', 'sessions', '.ssh', 'paired_devices'])

function splitNormalizedSegments(rawPath: string): string[] {
  return rawPath
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/**
 * Checks whether a source file path or ZIP entry name violates the hard credential/PII blacklist.
 * When `baseDir` is provided and `targetPath` lies inside it, directory segment checks only
 * inspect segments beneath `baseDir` (so unrelated OS temp/user folder names cannot false-positive).
 */
export function isBlacklistedDiagnosticPath(
  targetPath: string,
  baseDir?: string
): { blacklisted: boolean; reason: string | null } {
  const normalizedTarget = targetPath.trim()
  if (!normalizedTarget) {
    return { blacklisted: true, reason: 'empty path' }
  }

  let inspectPath = normalizedTarget
  if (baseDir && baseDir.trim()) {
    const resolvedBase = path.resolve(baseDir)
    const resolvedTarget = path.resolve(normalizedTarget)
    const rel = path.relative(resolvedBase, resolvedTarget)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      inspectPath = rel
    }
  }

  const segments = splitNormalizedSegments(inspectPath)
  const baseName = segments[segments.length - 1] ?? ''
  for (const [pattern, label] of BLACKLISTED_BASENAME_RULES) {
    if (pattern.test(baseName)) {
      return { blacklisted: true, reason: label }
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const segLower = segments[i]!.toLowerCase()
    if (BLACKLISTED_DIR_SEGMENTS.has(segLower)) {
      return { blacklisted: true, reason: `restricted directory "${segments[i]}"` }
    }
    if (i < segments.length - 1) {
      if (/^\.env(?:\..+)?$/i.test(segments[i]!)) {
        return { blacklisted: true, reason: '.env path segment' }
      }
      if (/paired_devices/i.test(segments[i]!)) {
        return { blacklisted: true, reason: 'paired_devices segment' }
      }
    }
  }

  return { blacklisted: false, reason: null }
}

export function assertNotBlacklistedSourcePath(targetPath: string, baseDir?: string): void {
  const check = isBlacklistedDiagnosticPath(targetPath, baseDir)
  if (check.blacklisted) {
    throw new Error(
      `Diagnostic collection refused blacklisted source path (${check.reason}): ${path.basename(targetPath)}`
    )
  }
}

export function assertNotBlacklistedEntryName(entryName: string): void {
  const check = isBlacklistedDiagnosticPath(entryName)
  if (check.blacklisted) {
    throw new Error(
      `Diagnostic export refused blacklisted ZIP entry (${check.reason}): ${entryName}`
    )
  }
}

const SENSITIVE_OBJECT_KEY_RE =
  /(?:^|[_-])(?:token|access[_-]?token|refresh[_-]?token|auth[_-]?token|pairing[_-]?token|session[_-]?token|device[_-]?token|token[_-]?salt|token[_-]?hash|secret|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|password|user[_-]?password|passwd|api[_-]?key|apikey|x[_-]api[_-]?key|authorization|cookie|set[_-]?cookie|credential|private[_-]?key|privatekey|bearer|salt|session[_-]?key|auth[_-]?header)(?:$|[_-])/i

const SENSITIVE_CAMEL_OBJECT_KEY_RE =
  /(?<=[a-z0-9])(?:Token|Secret|Password|Passwd|ApiKey|PrivateKey|Credential|Cookie|AuthHeader|SessionKey|TokenSalt|TokenHash)(?:$|(?=[A-Z_]))/

function isSensitiveObjectKey(key: string): boolean {
  return SENSITIVE_OBJECT_KEY_RE.test(key) || SENSITIVE_CAMEL_OBJECT_KEY_RE.test(key)
}

const PEM_PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi

const PEM_PRIVATE_KEY_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/gi

const PEM_ORPHAN_BODY_LINE_RE = /^[ \t]*[A-Za-z0-9+/=]+[ \t]*$/
const PEM_ORPHAN_HEADER_LINE_RE =
  /^[ \t]*(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^\r\n]*$/i
const PEM_ORPHAN_BLANK_LINE_RE = /^[ \t]*$/

function isOrphanPemBodyOrHeaderLine(line: string): boolean {
  return PEM_ORPHAN_BODY_LINE_RE.test(line) || PEM_ORPHAN_HEADER_LINE_RE.test(line)
}

/**
 * Linear-time O(N) fallback scrubber for truncated/orphan PEM private key tail blocks
 * (e.g. when a 256 KB log tail cut splits a multi-line PEM block after `-----BEGIN`).
 * Erases the `-----END ... PRIVATE KEY...-----` marker along with immediately preceding
 * contiguous Base64 / PEM / PGP armor lines up to a non-PEM log header boundary.
 */
function scrubOrphanPemTailBlocks(input: string): { text: string; count: number } {
  PEM_PRIVATE_KEY_END_RE.lastIndex = 0
  if (!PEM_PRIVATE_KEY_END_RE.test(input)) {
    PEM_PRIVATE_KEY_END_RE.lastIndex = 0
    return { text: input, count: 0 }
  }
  PEM_PRIVATE_KEY_END_RE.lastIndex = 0

  const lineBreak = input.includes('\r\n') ? '\r\n' : '\n'
  const lines = input.split(/\r?\n/)
  const dropLine = new Uint8Array(lines.length)
  let count = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    PEM_PRIVATE_KEY_END_RE.lastIndex = 0
    const firstMatch = PEM_PRIVATE_KEY_END_RE.exec(line)
    if (!firstMatch) continue
    PEM_PRIVATE_KEY_END_RE.lastIndex = 0

    // Scrub inline escaped/same-line Base64 payload immediately preceding each END marker
    let updatedLine = ''
    let cursor = 0
    let m: RegExpExecArray | null
    while ((m = PEM_PRIVATE_KEY_END_RE.exec(line)) !== null) {
      let start = m.index
      // Walk backward on the same line over contiguous Base64/PEM chars and literal \r / \n escapes
      while (start > cursor) {
        const ch = line[start - 1]!
        if (
          start - 2 >= cursor &&
          line[start - 2] === '\\' &&
          (ch === 'n' || ch === 'r')
        ) {
          start -= 2
          while (start > cursor && line[start - 1] === '\\') {
            start -= 1
          }
          continue
        }
        if (/[A-Za-z0-9+/=]/.test(ch)) {
          start -= 1
          continue
        }
        break
      }
      updatedLine += line.slice(cursor, start) + '[redacted-private-key]'
      cursor = m.index + m[0].length
      count += 1
    }
    updatedLine += line.slice(cursor)
    lines[i] = updatedLine

    // If the END marker started at the beginning of the line (after optional whitespace/Base64),
    // also erase immediately preceding multi-line Base64 / PEM / PGP armor lines.
    const prefixBeforeEnd = line.slice(0, firstMatch.index)
    if (/^[ \t]*[A-Za-z0-9+/=]*[ \t]*$/.test(prefixBeforeEnd)) {
      let j = i - 1
      while (j >= 0) {
        const prev = lines[j]!
        if (isOrphanPemBodyOrHeaderLine(prev)) {
          dropLine[j] = 1
          j -= 1
          continue
        }
        if (PEM_ORPHAN_BLANK_LINE_RE.test(prev)) {
          // Consume blank lines only if preceded by PEM/PGP armor headers/body (e.g. PGP blank separator)
          let k = j - 1
          while (k >= 0 && PEM_ORPHAN_BLANK_LINE_RE.test(lines[k]!)) {
            k -= 1
          }
          if (k >= 0 && isOrphanPemBodyOrHeaderLine(lines[k]!)) {
            dropLine[j] = 1
            j -= 1
            continue
          }
        }
        break
      }
    }
  }

  PEM_PRIVATE_KEY_END_RE.lastIndex = 0
  const keptLines: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!dropLine[i]) {
      keptLines.push(lines[i]!)
    }
  }
  return { text: keptLines.join(lineBreak), count }
}

interface RedactRule {
  name: string
  pattern: RegExp
  replacement: string
}

const UNIFIED_REDACT_RULES: readonly RedactRule[] = [
  {
    name: 'pem-private-key',
    pattern: PEM_PRIVATE_KEY_BLOCK_RE,
    replacement: '[redacted-private-key]'
  },
  {
    name: 'bearer-auth',
    pattern: /\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{6,}/gi,
    replacement: 'Bearer [redacted]'
  },
  {
    name: 'basic-auth',
    pattern: /\bBasic\s+(?!\[redacted\])[A-Za-z0-9+/=]{8,}/gi,
    replacement: 'Basic [redacted]'
  },
  {
    name: 'patchbay-device-token',
    pattern: /pb_dev_[A-Za-z0-9._-]{4,}/gi,
    replacement: '[redacted-token]'
  },
  {
    name: 'api-key-prefix',
    pattern: /\b(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
    replacement: '[redacted-key]'
  },
  {
    name: 'github-token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{12,}\b/g,
    replacement: '[redacted-token]'
  },
  {
    name: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replacement: '[redacted-key]'
  },
  {
    name: 'slack-token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[redacted-token]'
  },
  {
    name: 'aws-access-key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[redacted-key]'
  },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[redacted-jwt]'
  },
  {
    name: 'url-embedded-credentials',
    pattern: /\b([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi,
    replacement: '$1[redacted]@'
  },
  {
    name: 'cookie-header',
    pattern: /\b((?:set-)?cookie\s*:\s*)(?!\[redacted\])[^\r\n]+/gi,
    replacement: '$1[redacted]'
  },
  {
    name: 'kv-quoted',
    pattern:
      /(["']?(?:api[_-]?key|apikey|x[_-]api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|pairing[_-]?token|session[_-]?token|device[_-]?token|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|private[_-]?key|privatekey|token[_-]?salt|token[_-]?hash|user[_-]?password|secret|password|passwd|authorization|set[_-]?cookie|cookie|credential|token|salt)["']?\s*[:=]\s*)(["'])(?!\[redacted[^\]]*\])(?:\\.|(?!\2)[^\\\r\n])+\2/gi,
    replacement: '$1$2[redacted]$2'
  },
  {
    name: 'kv-escaped-quoted',
    pattern:
      /(\\"(?:[A-Za-z0-9]{1,20}[_-]?)?(?:api[_-]?key|apikey|x[_-]api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|pairing[_-]?token|session[_-]?token|device[_-]?token|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|private[_-]?key|privatekey|token[_-]?salt|token[_-]?hash|user[_-]?password|secret|password|passwd|authorization|set[_-]?cookie|cookie|credential|token|salt)\\"\s*[:=]\s*\\")(?!\[redacted[^\]]*\])(?:\\\\|\\[^\\"\r\n]|[^\\"\r\n])+\\"/gi,
    replacement: '$1[redacted]\\"'
  },
  {
    name: 'kv-unquoted',
    pattern:
      /\b(api[_-]?key|apikey|x[_-]api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|pairing[_-]?token|session[_-]?token|device[_-]?token|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|private[_-]?key|privatekey|token[_-]?salt|token[_-]?hash|user[_-]?password|secret|password|passwd|authorization|cookie|credential|token|salt)\s*[:=]\s*(?!\[redacted[^\]]*\])(?!(?:true|false|null)\b)(?!["'{[])[^\s,;'"`}\]]+/gi,
    replacement: '$1=[redacted]'
  },
  {
    name: 'windows-user-path-nested',
    pattern: /([A-Za-z]:\\+Users\\+)(?!<user>(?=\\|$))[^\\/\r\n"'<>|:]+(?=\\)/gi,
    replacement: '$1<user>'
  },
  {
    name: 'windows-user-path-leaf',
    pattern: /([A-Za-z]:\\+Users\\+)(?!<user>(?:\b|$))[^\\/\s"'<>|:,;}\]]+/gi,
    replacement: '$1<user>'
  },
  {
    name: 'windows-user-path-posix-nested',
    pattern: /([A-Za-z]:\/Users\/)(?!<user>(?:\/|$))[^\\/\r\n"'<>|:]+(?=\/)/gi,
    replacement: '$1<user>'
  },
  {
    name: 'windows-user-path-posix-leaf',
    pattern: /([A-Za-z]:\/Users\/)(?!<user>(?:\b|$))[^\\/\s"'<>|:,;}\]]+/gi,
    replacement: '$1<user>'
  },
  {
    name: 'posix-user-path-nested',
    pattern: /(\/(?:Users|home)\/)(?!<user>(?:\/|$))[^/\r\n"'<>|:]+(?=\/)/g,
    replacement: '$1<user>'
  },
  {
    name: 'posix-user-path-leaf',
    pattern: /(\/(?:Users|home)\/)(?!<user>(?:\b|$))[^/\s"'<>|:,;}\]]+/g,
    replacement: '$1<user>'
  }
]

const GENERIC_USERNAMES = new Set([
  'user',
  'root',
  'admin',
  'administrator',
  'test',
  'guest',
  'system',
  'home',
  'app',
  'dev',
  'src',
  'tmp',
  'log',
  'logs',
  'patchbay'
])

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function resolveDefaultUsername(): string | null {
  try {
    const info = os.userInfo()
    return typeof info.username === 'string' && info.username.trim() ? info.username.trim() : null
  } catch {
    return null
  }
}

function resolveDefaultHomeDir(): string | null {
  try {
    const dir = os.homedir()
    return typeof dir === 'string' && dir.trim() ? dir.trim() : null
  } catch {
    return null
  }
}

export interface DiagnosticRedactorOptions {
  /** Preserve line breaks (default `true`). When `false`, collapses CR/LF/TAB to spaces. */
  preserveNewlines?: boolean
  /** Optional override for current OS username path scrubbing (`null` disables). */
  currentUsername?: string | null
  /** Optional override for OS home directory scrubbing (`null` disables). */
  homeDir?: string | null
}

function applyPatternWithCount(
  input: string,
  pattern: RegExp,
  replacement: string
): { text: string; count: number } {
  let count = 0
  pattern.lastIndex = 0
  const hasGroupRef = replacement.includes('$')
  const text = input.replace(pattern, (match: string, ...rest: unknown[]) => {
    const groups = rest.slice(0, Math.max(0, rest.length - 2))
    const replaced = hasGroupRef
      ? replacement.replace(/\$(\d+)/g, (_m, idxStr: string) => {
          const g = groups[Number(idxStr) - 1]
          return typeof g === 'string' ? g : ''
        })
      : replacement
    if (replaced !== match) {
      count += 1
    }
    return replaced
  })
  pattern.lastIndex = 0
  return { text, count }
}

/**
 * Unified high-strength redactor for all diagnostic outputs (Doctor report, summaries, logs,
 * runtime telemetry). Strips control characters, credentials, tokens, private keys, and OS user
 * home directory paths, returning both sanitized text and the exact redaction count.
 */
export function redactDiagnosticTextWithStats(
  raw: string,
  options?: DiagnosticRedactorOptions
): { text: string; redactions: number } {
  const preserveNewlines = options?.preserveNewlines !== false
  let out = preserveNewlines
    ? raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    : raw.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  let redactions = 0

  const homeDir = options?.homeDir === undefined ? resolveDefaultHomeDir() : options.homeDir
  const applyHomeDirRedaction = (): void => {
    if (!homeDir || homeDir.length < 4) return
    const variants = new Set<string>([
      homeDir,
      homeDir.replace(/\\/g, '\\\\'),
      homeDir.replace(/\\/g, '/')
    ])
    const flags = process.platform === 'win32' ? 'gi' : 'g'
    for (const variant of variants) {
      if (!variant || variant === '/' || /^[A-Za-z]:\\?$/.test(variant)) continue
      const re = new RegExp(escapeRegExp(variant), flags)
      const res = applyPatternWithCount(out, re, '<user-home>')
      out = res.text
      redactions += res.count
    }
  }

  let homeDirApplied = false
  for (const rule of UNIFIED_REDACT_RULES) {
    // Run exact homeDir replacement before generic user-path rules so Windows usernames
    // with spaces (e.g. "C:\Users\John Doe" without trailing slash) are redacted cleanly.
    if (!homeDirApplied && rule.name === 'windows-user-path-nested') {
      applyHomeDirRedaction()
      homeDirApplied = true
    }
    const res = applyPatternWithCount(out, rule.pattern, rule.replacement)
    out = res.text
    redactions += res.count
    if (rule.name === 'pem-private-key') {
      const orphanRes = scrubOrphanPemTailBlocks(out)
      out = orphanRes.text
      redactions += orphanRes.count
    }
  }
  if (!homeDirApplied) {
    applyHomeDirRedaction()
  }

  const username =
    options?.currentUsername === undefined ? resolveDefaultUsername() : options.currentUsername
  if (username && username.length >= 3 && !GENERIC_USERNAMES.has(username.toLowerCase())) {
    const escaped = escapeRegExp(username)
    const flags = process.platform === 'win32' ? 'gi' : 'g'
    const pathSegmentRe = new RegExp(`([\\\\/]+)${escaped}(?=[\\\\/]|$)`, flags)
    const res = applyPatternWithCount(out, pathSegmentRe, '$1<user>')
    out = res.text
    redactions += res.count
  }

  return { text: out, redactions }
}

export function redactDiagnosticText(raw: string, options?: DiagnosticRedactorOptions): string {
  return redactDiagnosticTextWithStats(raw, options).text
}

/**
 * Recursively redacts an arbitrary JSON-compatible structure:
 * - Object keys matching sensitive credential patterns have their non-empty values replaced with `[redacted]`
 * - All string values are passed through `redactDiagnosticTextWithStats`
 */
export function redactDiagnosticValue(
  value: unknown,
  options?: DiagnosticRedactorOptions
): { value: unknown; redactions: number } {
  let redactions = 0
  const seen = new WeakSet<object>()

  const walk = (node: unknown, depth: number): unknown => {
    if (node === null || node === undefined) return node
    if (typeof node === 'boolean') return node
    if (typeof node === 'number') return Number.isFinite(node) ? node : null
    if (typeof node === 'string') {
      const res = redactDiagnosticTextWithStats(node, options)
      redactions += res.redactions
      return res.text
    }
    if (depth >= MAX_OBJECT_DEPTH) return '[truncated]'
    if (typeof node !== 'object') {
      const res = redactDiagnosticTextWithStats(String(node), options)
      redactions += res.redactions
      return res.text
    }
    if (seen.has(node)) return '[circular]'
    seen.add(node)

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1))
    }

    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (isSensitiveObjectKey(key)) {
        if (val === null || val === undefined || val === '') {
          out[key] = val
        } else {
          out[key] = '[redacted]'
          redactions += 1
        }
      } else {
        out[key] = walk(val, depth + 1)
      }
    }
    return out
  }

  return { value: walk(value, 0), redactions }
}

export interface PostAuditRule {
  name: string
  pattern: RegExp
  eraseReplacement?: string
  /** If true, matching after complete PEM blocks are stripped immediately aborts export (fail-closed). */
  failClosed?: boolean
}

const POST_AUDIT_LEAK_RULES: readonly PostAuditRule[] = [
  {
    name: 'pem-private-key',
    pattern: PEM_PRIVATE_KEY_BLOCK_RE,
    eraseReplacement: '[redacted-private-key]'
  },
  {
    name: 'pem-private-key-end',
    pattern: PEM_PRIVATE_KEY_END_RE,
    failClosed: true
  },
  {
    name: 'patchbay-device-token',
    pattern: /pb_dev_[A-Za-z0-9._-]{6,}/gi,
    eraseReplacement: '[redacted-token]'
  },
  {
    name: 'api-key-prefix',
    pattern: /(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g,
    eraseReplacement: '[redacted-key]'
  },
  {
    name: 'github-token',
    pattern: /(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}/g,
    eraseReplacement: '[redacted-token]'
  },
  {
    name: 'google-api-key',
    pattern: /AIza[0-9A-Za-z_-]{20,}/g,
    eraseReplacement: '[redacted-key]'
  },
  {
    name: 'slack-token',
    pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
    eraseReplacement: '[redacted-token]'
  },
  {
    name: 'aws-access-key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    eraseReplacement: '[redacted-key]'
  },
  {
    name: 'jwt',
    pattern: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    eraseReplacement: '[redacted-jwt]'
  },
  {
    name: 'bearer-auth',
    pattern: /\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{8,}/gi,
    eraseReplacement: 'Bearer [redacted]'
  },
  {
    name: 'basic-auth',
    pattern: /\bBasic\s+(?!\[redacted\])[A-Za-z0-9+/=]{8,}/gi,
    eraseReplacement: 'Basic [redacted]'
  },
  {
    name: 'url-embedded-credentials',
    pattern: /\b([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi,
    eraseReplacement: '$1[redacted]@'
  }
]

export interface PostSanitizeAuditOptions extends DiagnosticRedactorOptions {
  /** Optional extra audit rules (primarily for testing abort behavior when secondary erase cannot clear a match). */
  extraAuditRules?: readonly PostAuditRule[]
}

function findFirstPostAuditMatch(
  content: string,
  rules: readonly PostAuditRule[]
): PostAuditRule | null {
  for (const rule of rules) {
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(content)) {
      rule.pattern.lastIndex = 0
      return rule
    }
  }
  return null
}

/**
 * Guardrail #4 — Post-Sanitize Leak Audit Gate.
 * Scans a prepared diagnostic UTF-8 payload for high-confidence credential leaks before packing.
 * - If a residual leak is detected, applies a second-pass erase and records `postAuditRedactions`.
 * - Re-scans after erasure; if any high-confidence pattern still matches, throws
 *   `DiagnosticLeakAuditError` to abort export completely rather than writing a tainted ZIP.
 */
export function runPostSanitizeAuditGate(
  entryName: string,
  rawContent: string,
  options?: PostSanitizeAuditOptions
): { content: string; postAuditRedactions: number } {
  assertNotBlacklistedEntryName(entryName)

  const allRules: readonly PostAuditRule[] = options?.extraAuditRules?.length
    ? [...POST_AUDIT_LEAK_RULES, ...options.extraAuditRules]
    : POST_AUDIT_LEAK_RULES

  if (!findFirstPostAuditMatch(rawContent, allRules)) {
    return { content: rawContent, postAuditRedactions: 0 }
  }

  // Fail-closed check for orphan PEM private key END markers (without a matching BEGIN)
  // before running second-pass redaction, because arbitrary private key body lines above
  // an orphan END marker may already have penetrated Layer 3.
  const withoutCompletePem = applyPatternWithCount(
    rawContent,
    PEM_PRIVATE_KEY_BLOCK_RE,
    '[redacted-private-key]'
  ).text
  for (const rule of allRules) {
    if (!rule.failClosed) continue
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(withoutCompletePem)) {
      rule.pattern.lastIndex = 0
      throw new DiagnosticLeakAuditError(entryName, rule.name)
    }
  }

  let content = rawContent
  let postAuditRedactions = 0

  // Second-pass full redaction first
  const secondPass = redactDiagnosticTextWithStats(content, options)
  content = secondPass.text
  postAuditRedactions += secondPass.redactions

  // Targeted erasure for any remaining built-in rule with an erase replacement
  for (const rule of allRules) {
    if (!rule.eraseReplacement) continue
    const res = applyPatternWithCount(content, rule.pattern, rule.eraseReplacement)
    content = res.text
    postAuditRedactions += res.count
  }

  const residual = findFirstPostAuditMatch(content, allRules)
  if (residual) {
    throw new DiagnosticLeakAuditError(entryName, residual.name)
  }

  return { content, postAuditRedactions }
}
