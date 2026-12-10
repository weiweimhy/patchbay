import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_DIAGNOSTIC_LOG_MAX_FILES = 3
export const DEFAULT_EVENT_LOOP_LAG_THRESHOLD_MS = 500
export const DEFAULT_EVENT_LOOP_SAMPLE_INTERVAL_MS = 2000

export type DiagnosticLogLevel = 'INFO' | 'WARN' | 'ERROR'

export interface DiagnosticLoggerOptions {
  logsDir: string
  fileName?: string
  maxBytes?: number
  maxFiles?: number
  eventLoopLagThresholdMs?: number
  eventLoopSampleIntervalMs?: number
  getSnapshot?: () => Record<string, unknown>
}

export class DiagnosticLogger {
  public readonly logPath: string
  private readonly maxBytes: number
  private readonly maxFiles: number
  private readonly lagThresholdMs: number
  private readonly sampleIntervalMs: number
  private readonly getSnapshot?: () => Record<string, unknown>
  private lagTimer: NodeJS.Timeout | null = null
  private lastTickMs = 0
  private disposed = false

  constructor(options: DiagnosticLoggerOptions) {
    this.logPath = path.join(options.logsDir, options.fileName ?? 'main.log')
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES)
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_DIAGNOSTIC_LOG_MAX_FILES))
    this.lagThresholdMs = Math.max(50, options.eventLoopLagThresholdMs ?? DEFAULT_EVENT_LOOP_LAG_THRESHOLD_MS)
    this.sampleIntervalMs = Math.max(
      100,
      options.eventLoopSampleIntervalMs ?? DEFAULT_EVENT_LOOP_SAMPLE_INTERVAL_MS
    )
    this.getSnapshot = options.getSnapshot
    try {
      fs.mkdirSync(options.logsDir, { recursive: true })
    } catch {
      // Best-effort directory creation; write() also guards against IO failures.
    }
  }

  log(level: DiagnosticLogLevel, category: string, details?: Record<string, unknown>): void {
    if (this.disposed) return
    const payload = details ? this.safeSerialize(details) : ''
    const line = `${new Date().toISOString()} [${level}] [${category}]${payload ? ` ${payload}` : ''}\n`
    try {
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'))
      fs.appendFileSync(this.logPath, line, { encoding: 'utf8' })
    } catch {
      // Never throw from diagnostics logging.
    }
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

  logWithSnapshot(level: DiagnosticLogLevel, category: string, details?: Record<string, unknown>): void {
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
    this.lastTickMs = Date.now()
    this.lagTimer = setInterval(() => {
      const now = Date.now()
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
