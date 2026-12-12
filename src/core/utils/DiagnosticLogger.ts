import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_DIAGNOSTIC_LOG_MAX_FILES = 3
export const DEFAULT_EVENT_LOOP_LAG_THRESHOLD_MS = 500
export const DEFAULT_EVENT_LOOP_SAMPLE_INTERVAL_MS = 2000
export const DEFAULT_DIAGNOSTIC_THROTTLE_WINDOW_MS = 30_000

const MAX_THROTTLE_BUCKETS = 256
const MAX_STRING_LEN = 240
const MAX_SANITIZE_DEPTH = 4

const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential|private_?key|bearer|salt|session_?key|auth_?header)/i

const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[redacted-private-key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, 'Bearer [redacted]'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}\b/gi, 'Basic [redacted]'],
  [/\bpb_dev_[A-Za-z0-9._-]+\b/gi, '[redacted]'],
  [/\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, '[redacted]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{12,}\b/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]'],
  [
    /([?&;,\s])(token|access_token|refresh_token|api_key|apikey|secret|password|passwd|authorization|cookie)=([^&\s;,'"]+)/gi,
    '$1$2=[redacted]'
  ],
  [
    /\b(token|access_token|refresh_token|api_key|apikey|secret|password|passwd|authorization|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1=[redacted]'
  ]
]

export type DiagnosticLogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

export interface DiagnosticLoggerOptions {
  logsDir: string
  fileName?: string
  maxBytes?: number
  maxFiles?: number
  eventLoopLagThresholdMs?: number
  eventLoopSampleIntervalMs?: number
  defaultThrottleWindowMs?: number
  now?: () => number
  getSnapshot?: () => Record<string, unknown>
}

export interface ThrottledLogOptions {
  throttleKey?: string
  windowMs?: number
}

interface ThrottleBucket {
  lastEmittedAt: number
  suppressedCount: number
}

export function sanitizeDiagnosticString(input: string, maxLength = MAX_STRING_LEN): string {
  let sanitized = input
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement)
  }
  sanitized = sanitized.replace(/[\r\n\t]+/g, ' ').trim()
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, maxLength)}…`
  }
  return sanitized
}

function sanitizeDiagnosticValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'string') return sanitizeDiagnosticString(value)
  if (value instanceof Error) {
    return formatDiagnosticError(value)
  }
  if (depth >= MAX_SANITIZE_DEPTH) return '[truncated]'
  if (Array.isArray(value)) {
    return value.slice(0, 16).map((item) => sanitizeDiagnosticValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 32) {
        out.__truncatedKeys = true
        break
      }
      count += 1
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[redacted]'
      } else {
        out[key] = sanitizeDiagnosticValue(val, depth + 1)
      }
    }
    return out
  }
  return sanitizeDiagnosticString(String(value))
}

export function sanitizeDiagnosticDetails(details: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeDiagnosticValue(details, 0)
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? (sanitized as Record<string, unknown>)
    : {}
}

export function formatDiagnosticError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code
    return {
      errorName: sanitizeDiagnosticString(err.name || 'Error', 64),
      ...(typeof code === 'string' && code.trim()
        ? { errorCode: sanitizeDiagnosticString(code, 64) }
        : {}),
      errorMessage: sanitizeDiagnosticString(err.message || '')
    }
  }
  return {
    errorMessage: sanitizeDiagnosticString(String(err))
  }
}

export class DiagnosticLogger {
  public readonly logPath: string
  private readonly maxBytes: number
  private readonly maxFiles: number
  private readonly lagThresholdMs: number
  private readonly sampleIntervalMs: number
  private readonly defaultThrottleWindowMs: number
  private readonly nowFn: () => number
  private readonly getSnapshot?: () => Record<string, unknown>
  private readonly throttleBuckets = new Map<string, ThrottleBucket>()
  private lagTimer: NodeJS.Timeout | null = null
  private lastTickMs = 0
  private disposed = false

  constructor(options: DiagnosticLoggerOptions) {
    this.logPath = path.join(options.logsDir, options.fileName ?? 'main.log')
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES)
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_DIAGNOSTIC_LOG_MAX_FILES))
    this.lagThresholdMs = Math.max(
      50,
      options.eventLoopLagThresholdMs ?? DEFAULT_EVENT_LOOP_LAG_THRESHOLD_MS
    )
    this.sampleIntervalMs = Math.max(
      100,
      options.eventLoopSampleIntervalMs ?? DEFAULT_EVENT_LOOP_SAMPLE_INTERVAL_MS
    )
    this.defaultThrottleWindowMs = Math.max(
      100,
      options.defaultThrottleWindowMs ?? DEFAULT_DIAGNOSTIC_THROTTLE_WINDOW_MS
    )
    this.nowFn = options.now ?? (() => Date.now())
    this.getSnapshot = options.getSnapshot
    try {
      fs.mkdirSync(options.logsDir, { recursive: true })
    } catch {
      // Best-effort directory creation; write() also guards against IO failures.
    }
  }

  log(level: DiagnosticLogLevel, category: string, details?: Record<string, unknown>): void {
    if (this.disposed) return
    const safeDetails = details ? sanitizeDiagnosticDetails(details) : undefined
    const payload = safeDetails ? this.safeSerialize(safeDetails) : ''
    const ts = new Date(this.nowFn()).toISOString()
    const line = `${ts} [${level}] [${category}]${payload ? ` ${payload}` : ''}\n`
    try {
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'))
      fs.appendFileSync(this.logPath, line, { encoding: 'utf8' })
    } catch {
      // Never throw from diagnostics logging.
    }
  }

  debug(category: string, details?: Record<string, unknown>): void {
    this.log('DEBUG', category, details)
  }

  info(category: string, details?: Record<string, unknown>): void {
    this.log('INFO', category, details)
  }

  warn(category: string, details?: Record<string, unknown>): void {
    this.log('WARN', category, details)
  }

  error(category: string, details?: Record<string, unknown>): void {
    this.log('ERROR', category, details)
  }

  /**
   * Emits a rate-limited DEBUG diagnostic entry for unexpected side-write failures or
   * isolated callback errors so recurring faults cannot flood disk logs.
   * Returns `true` if written, `false` if suppressed within the throttle window or disposed.
   */
  debugThrottled(
    category: string,
    details?: Record<string, unknown>,
    options?: string | ThrottledLogOptions
  ): boolean {
    if (this.disposed) return false
    const throttleKey =
      typeof options === 'string' ? options : (options?.throttleKey ?? category)
    const windowMs =
      typeof options === 'object' && options?.windowMs !== undefined
        ? Math.max(100, options.windowMs)
        : this.defaultThrottleWindowMs

    const now = this.nowFn()
    const existing = this.throttleBuckets.get(throttleKey)
    if (existing && now - existing.lastEmittedAt < windowMs) {
      existing.suppressedCount += 1
      return false
    }

    const suppressedCount = existing?.suppressedCount ?? 0
    if (!existing && this.throttleBuckets.size >= MAX_THROTTLE_BUCKETS) {
      const oldestKey = this.throttleBuckets.keys().next().value
      if (oldestKey !== undefined) {
        this.throttleBuckets.delete(oldestKey)
      }
    }
    this.throttleBuckets.set(throttleKey, { lastEmittedAt: now, suppressedCount: 0 })

    const mergedDetails: Record<string, unknown> = {
      ...(details ?? {}),
      ...(suppressedCount > 0 ? { suppressedCount } : {})
    }
    this.log('DEBUG', category, mergedDetails)
    return true
  }

  logWithSnapshot(
    level: DiagnosticLogLevel,
    category: string,
    details?: Record<string, unknown>
  ): void {
    const mem = process.memoryUsage()
    const snapshot: Record<string, unknown> = {
      ...(details ?? {}),
      rssMB: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMB: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10
    }
    if (this.getSnapshot) {
      try {
        Object.assign(snapshot, this.getSnapshot())
      } catch {
        // ignore snapshot errors
      }
    }
    this.log(level, category, snapshot)
  }

  startEventLoopMonitor(): void {
    if (this.disposed || this.lagTimer !== null) return
    this.lastTickMs = this.nowFn()
    this.lagTimer = setInterval(() => {
      const now = this.nowFn()
      const lagMs = now - this.lastTickMs - this.sampleIntervalMs
      this.lastTickMs = now
      if (lagMs >= this.lagThresholdMs) {
        this.logWithSnapshot('WARN', 'main.event-loop-lag', { lagMs })
      }
    }, this.sampleIntervalMs)
    if (typeof this.lagTimer.unref === 'function') {
      this.lagTimer.unref()
    }
  }

  stopEventLoopMonitor(): void {
    if (this.lagTimer !== null) {
      clearInterval(this.lagTimer)
      this.lagTimer = null
    }
  }

  dispose(): void {
    this.stopEventLoopMonitor()
    this.throttleBuckets.clear()
    this.disposed = true
  }

  private rotateIfNeeded(incomingBytes: number): void {
    let currentSize = 0
    try {
      currentSize = fs.statSync(this.logPath).size
    } catch {
      return
    }
    if (currentSize + incomingBytes <= this.maxBytes) return

    for (let idx = this.maxFiles; idx >= 1; idx -= 1) {
      const src = idx === 1 ? this.logPath : `${this.logPath}.${idx - 1}`
      const dst = `${this.logPath}.${idx}`
      if (idx === this.maxFiles) {
        try {
          fs.unlinkSync(dst)
        } catch {
          // ignore missing oldest archive
        }
      }
      if (fs.existsSync(src)) {
        try {
          fs.renameSync(src, dst)
        } catch {
          // ignore rotation failure
        }
      }
    }
  }

  private safeSerialize(details: Record<string, unknown>): string {
    try {
      return JSON.stringify(details)
    } catch {
      return '{"serializationError":true}'
    }
  }
}
