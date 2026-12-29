import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { terminateProcessTree, terminateProcessTreeSync } from '../utils/processTree'
import {
  OutputRingBuffer,
  type OutputRingBufferOptions,
  type OutputRingBufferStats
} from '../utils/OutputRingBuffer'
import {
  resolveTrustedExecutable,
  resolveTrustedExecutableAsync,
  type ResolvedExecutable
} from '../utils/resolveExecutable'
import type { SharedIdleRuntimePool } from './IdleRuntimeReaper'

export const DEFAULT_MAX_STDOUT_LINE_BYTES = 32 * 1024 * 1024 // 32 MiB
export const DEFAULT_MAX_STDERR_LINE_BYTES = 64 * 1024 // 64 KiB
const DEFAULT_EXIT_DRAIN_TIMEOUT_MS = 200

interface BoundedLineReaderHandle {
  flush(): void
  close(): void
}

function attachBoundedLineReader(
  stream: Readable,
  maxLineBytes: number,
  onLine: (line: string) => void,
  onOverflow: (droppedBytes: number) => void,
  onStreamEnded: () => void
): BoundedLineReaderHandle {
  let chunks: Buffer[] = []
  let bufferedBytes = 0
  let dropping = false
  let droppedBytes = 0
  let notifiedCurrentOverflow = false
  let closed = false
  let ended = false

  const emitLineFromBuffers = (tailSegment?: Buffer): void => {
    let combined: Buffer
    if (chunks.length === 0) {
      combined = tailSegment ?? Buffer.alloc(0)
    } else if (tailSegment && tailSegment.length > 0) {
      combined = Buffer.concat([...chunks, tailSegment], bufferedBytes + tailSegment.length)
    } else if (chunks.length === 1) {
      combined = chunks[0]!
    } else {
      combined = Buffer.concat(chunks, bufferedBytes)
    }
    chunks = []
    bufferedBytes = 0
    const len = combined.length > 0 && combined[combined.length - 1] === 0x0d
      ? combined.length - 1
      : combined.length
    if (len === 0) return
    onLine(combined.subarray(0, len).toString('utf8'))
  }

  const triggerOverflow = (bytes: number): void => {
    chunks = []
    bufferedBytes = 0
    droppedBytes = bytes
    if (!notifiedCurrentOverflow) {
      notifiedCurrentOverflow = true
      onOverflow(bytes)
    }
  }

  const handleData = (raw: Buffer | string): void => {
    if (closed) return
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
    let offset = 0
    while (offset < buf.length) {
      const nlIdx = buf.indexOf(0x0a, offset)
      if (nlIdx === -1) {
        const rem = buf.subarray(offset)
        if (dropping) {
          droppedBytes += rem.length
        } else if (bufferedBytes + rem.length > maxLineBytes) {
          dropping = true
          triggerOverflow(bufferedBytes + rem.length)
        } else if (rem.length > 0) {
          // Copy small slices out of large slabs so retained partial lines stay bounded
          chunks.push(Buffer.from(rem))
          bufferedBytes += rem.length
        }
        break
      }

      const seg = buf.subarray(offset, nlIdx)
      offset = nlIdx + 1
      if (dropping) {
        droppedBytes += seg.length
        dropping = false
        droppedBytes = 0
        notifiedCurrentOverflow = false
        continue
      }
      if (bufferedBytes + seg.length > maxLineBytes) {
        triggerOverflow(bufferedBytes + seg.length)
        droppedBytes = 0
        notifiedCurrentOverflow = false
        continue
      }
      emitLineFromBuffers(seg)
    }
  }

  const flush = (): void => {
    if (closed) return
    if (dropping) {
      dropping = false
      droppedBytes = 0
      notifiedCurrentOverflow = false
      chunks = []
      bufferedBytes = 0
      return
    }
    if (bufferedBytes > 0) {
      emitLineFromBuffers()
    }
  }

  const handleEnd = (): void => {
    if (ended) return
    ended = true
    flush()
    onStreamEnded()
  }

  stream.on('data', handleData)
  stream.on('end', handleEnd)
  stream.on('close', handleEnd)

  return {
    flush,
    close: () => {
      if (closed) return
      closed = true
      chunks = []
      bufferedBytes = 0
      dropping = false
      droppedBytes = 0
      notifiedCurrentOverflow = false
      stream.removeListener('data', handleData)
      stream.removeListener('end', handleEnd)
      stream.removeListener('close', handleEnd)
    }
  }
}

export interface JsonRpcMessage {
  jsonrpc?: '2.0'
  id?: string | number
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

export class JsonRpcError extends Error {
  public readonly code: number
  public readonly data?: unknown

  constructor(message: string, code: number, data?: unknown) {
    super(message)
    this.name = 'JsonRpcError'
    this.code = code
    this.data = data
  }
}

export interface JsonRpcStdioChildProcess {
  readonly pid?: number
  readonly exitCode: number | null
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
}

export interface JsonRpcStdioClientOptions {
  spawnFn?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => JsonRpcStdioChildProcess
  killProcessTree?: typeof terminateProcessTree
  killProcessTreeSync?: typeof terminateProcessTreeSync
  env?: NodeJS.ProcessEnv
  maxStdoutLineBytes?: number
  maxStderrLineBytes?: number
  exitDrainTimeoutMs?: number
  /** Optional predicate to drop known non-JSON stdout banner lines before they enter stderrRing. */
  shouldIgnoreNonJsonStdout?: (line: string) => boolean
}

export interface StdioAdapterOptions {
  heartbeatTimeoutMs?: number
  heartbeatCheckIntervalMs?: number
  clientOptions?: JsonRpcStdioClientOptions
  /** Idle timeout in ms before an inactive session subprocess is gracefully closed (default 10 min; <= 0 disables). */
  idleSessionTtlMs?: number
  /** Maximum number of idle session subprocesses kept warm in LRU order (default 3; < 0 disables). */
  maxIdleSessions?: number
  /** Sweep interval in ms for checking idle TTL expirations (default 60s). */
  idleSweepIntervalMs?: number
  /** Optional clock override for deterministic idle reaper tests. */
  idleClock?: () => number
  /** Optional cross-engine pool enforcing a shared global idle CLI subprocess cap. */
  sharedIdlePool?: SharedIdleRuntimePool
}

export interface JsonRpcStdioHandlers {
  onNotification(method: string, params: unknown): void
  onServerRequest(id: string | number, method: string, params: unknown): void
  onStderr?(line: string): void
  onExit?(code: number | null, signal: NodeJS.Signals | null, info?: { intentional: boolean }): void
}

interface PendingRpcCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: NodeJS.Timeout
}

export class JsonRpcStdioClient {
  private child: JsonRpcStdioChildProcess | null = null
  private nextId = 1
  private readonly pending = new Map<string | number, PendingRpcCall>()
  private readonly stderrRing: OutputRingBuffer
  private closed = false
  private processExited = false
  private intentionalClose = false
  private lastActivityAt = Date.now()
  private heartbeat?: NodeJS.Timeout
  private killing: Promise<void> | null = null
  private closeReaders: (() => void) | null = null
  private flushPendingExit: (() => void) | null = null

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly cwd: string,
    private readonly handlers: JsonRpcStdioHandlers,
    stderrOptions?: OutputRingBufferOptions,
    private readonly options: JsonRpcStdioClientOptions = {}
  ) {
    this.stderrRing = new OutputRingBuffer(stderrOptions)
  }

  needsAsyncSpecResolution(): boolean {
    return !this.options.spawnFn
  }

  async resolveSpecAsync(): Promise<ResolvedExecutable | undefined> {
    if (this.options.spawnFn) return undefined
    return resolveTrustedExecutableAsync(this.command)
  }

  async startAsync(): Promise<void> {
    if (this.child) return
    const spec = await this.resolveSpecAsync()
    if (this.child) return
    this.start(spec)
  }

  start(preResolvedSpec?: ResolvedExecutable): void {
    if (this.child) return
    const spawnOptions: SpawnOptionsWithoutStdio = {
      cwd: this.cwd,
      stdio: 'pipe' as const,
      detached: process.platform !== 'win32',
      windowsHide: true,
      shell: false,
      ...(this.options.env ? { env: { ...process.env, ...this.options.env } } : {})
    }
    const spec = this.options.spawnFn
      ? { command: this.command, argsPrefix: [] }
      : (preResolvedSpec ?? resolveTrustedExecutable(this.command))
    const child = (this.options.spawnFn ?? spawn)(spec.command, [...spec.argsPrefix, ...this.args], spawnOptions)
    this.child = child
    this.closed = false
    this.processExited = false
    this.intentionalClose = false
    this.killing = null
    this.lastActivityAt = Date.now()
    child.stdin.on('error', () => { /* EPIPE on process exit */ })

    const maxStdoutLineBytes = this.options.maxStdoutLineBytes ?? DEFAULT_MAX_STDOUT_LINE_BYTES
    const maxStderrLineBytes = this.options.maxStderrLineBytes ?? DEFAULT_MAX_STDERR_LINE_BYTES
    const exitDrainTimeoutMs = this.options.exitDrainTimeoutMs ?? DEFAULT_EXIT_DRAIN_TIMEOUT_MS

    let stdoutEnded = Boolean(child.stdout.readableEnded || child.stdout.destroyed)
    let stderrEnded = Boolean(child.stderr.readableEnded || child.stderr.destroyed)
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null; intentional: boolean } | null = null
    let exitFinalized = false
    let drainTimer: NodeJS.Timeout | undefined

    const finalizeExit = (): void => {
      if (exitFinalized) return
      exitFinalized = true
      if (drainTimer) {
        clearTimeout(drainTimer)
        drainTimer = undefined
      }
      this.flushPendingExit = null
      this.stopHeartbeat()
      const wasIntentional = exitInfo?.intentional ?? this.intentionalClose
      if (!wasIntentional) {
        stdoutReader.flush()
        stderrReader.flush()
      }
      stdoutReader.close()
      stderrReader.close()
      this.closeReaders = null
      this.closed = true
      this.processExited = true
      this.child = null
      const code = exitInfo?.code ?? null
      const signal = exitInfo?.signal ?? null
      const tail = this.stderrRing.tail(3)
      this.rejectAllPending(
        new Error(
          `${this.command} exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
            tail.length ? `: ${tail.join(' | ')}` : ''
          }`
        )
      )
      this.handlers.onExit?.(code, signal, { intentional: wasIntentional })
    }

    const maybeFinalizeAfterStreamEnd = (): void => {
      if (exitInfo && stdoutEnded && stderrEnded) {
        finalizeExit()
      }
    }

    const stdoutReader = attachBoundedLineReader(
      child.stdout,
      maxStdoutLineBytes,
      (line) => {
        if (this.closed) return
        this.lastActivityAt = Date.now()
        const trimmed = line.trim()
        if (!trimmed) return
        let rawParsed: unknown
        try {
          rawParsed = JSON.parse(trimmed)
        } catch {
          if (!this.options.shouldIgnoreNonJsonStdout?.(trimmed)) {
            this.pushStderr(`[non-json stdout] ${trimmed}`)
          }
          return
        }
        if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
          this.pushStderr(`[non-object json stdout] ${trimmed}`)
          return
        }
        const msg = rawParsed as JsonRpcMessage

        if (msg.method && msg.id !== undefined) {
          try {
            this.handlers.onServerRequest(msg.id, msg.method, msg.params)
          } catch (err) {
            this.pushStderr(
              `[onServerRequest error] ${msg.method}: ${err instanceof Error ? err.message : String(err)}`
            )
            this.respondError(
              msg.id,
              -32603,
              err instanceof Error ? err.message : 'Internal server request handler error'
            )
          }
          return
        }
        if (msg.method && msg.id === undefined) {
          try {
            this.handlers.onNotification(msg.method, msg.params)
          } catch (err) {
            this.pushStderr(
              `[onNotification error] ${msg.method}: ${err instanceof Error ? err.message : String(err)}`
            )
          }
          return
        }
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id)
          if (!entry) return
          this.pending.delete(msg.id)
          if (entry.timer) clearTimeout(entry.timer)
          try {
            if (msg.error) {
              const errCode = typeof msg.error.code === 'number' ? msg.error.code : -1
              entry.reject(
                new JsonRpcError(
                  msg.error.message || `JSON-RPC error (${errCode})`,
                  errCode,
                  msg.error.data
                )
              )
            } else {
              entry.resolve(msg.result)
            }
          } catch (err) {
            this.pushStderr(
              `[rpc settlement error] ${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
      },
      () => {
        if (this.closed) return
        this.lastActivityAt = Date.now()
        this.pushStderr(`[stdout line dropped: exceeded ${maxStdoutLineBytes} bytes limit]`)
      },
      () => {
        stdoutEnded = true
        maybeFinalizeAfterStreamEnd()
      }
    )

    const stderrReader = attachBoundedLineReader(
      child.stderr,
      maxStderrLineBytes,
      (line) => {
        if (this.closed) return
        this.lastActivityAt = Date.now()
        if (!line.trim()) return
        this.pushStderr(line)
      },
      () => {
        if (this.closed) return
        this.lastActivityAt = Date.now()
        this.pushStderr(`[stderr line dropped: exceeded ${maxStderrLineBytes} bytes limit]`)
      },
      () => {
        stderrEnded = true
        maybeFinalizeAfterStreamEnd()
      }
    )

    this.closeReaders = () => {
      stdoutReader.close()
      stderrReader.close()
    }

    child.on('error', (err) => {
      this.stopHeartbeat()
      if (!child.pid) {
        if (drainTimer) {
          clearTimeout(drainTimer)
          drainTimer = undefined
        }
        stdoutReader.close()
        stderrReader.close()
        this.closeReaders = null
        this.flushPendingExit = null
        this.child = null
        this.closed = true
        this.processExited = true
      }
      this.rejectAllPending(new Error(`Failed to spawn ${this.command}: ${err.message}`))
    })

    child.on('exit', (code, signal) => {
      this.processExited = true
      this.stopHeartbeat()
      exitInfo = { code, signal, intentional: this.intentionalClose }
      if (this.intentionalClose || (stdoutEnded && stderrEnded) || exitDrainTimeoutMs <= 0) {
        finalizeExit()
        return
      }
      this.flushPendingExit = finalizeExit
      drainTimer = setTimeout(() => {
        finalizeExit()
      }, exitDrainTimeoutMs)
      drainTimer.unref?.()
    })
  }

  getLastActivityAt(): number {
    return this.lastActivityAt
  }

  getPid(): number | undefined {
    return this.child?.pid
  }

  describeExit(code: number | null, signal: NodeJS.Signals | null): string {
    const tail = this.getRecentStderr().slice(-2).map((line) => line.slice(0, 200))
    return `${this.command} 进程退出 (code=${code}, signal=${signal})${tail.length ? '：' + tail.join(' | ') : ''}`
  }

  // Only armed during a turn when an explicit positive heartbeatTimeoutMs is configured.
  // Interactive turns rely on PatchbayCore's non-blocking TurnWatchdog (stall banner +
  // Continue / Abort / Resume) instead of silently force-killing long thinking or tool runs.
  // Sending the approval reply starts a fresh activity window.
  watchTurn(options: StdioAdapterOptions, awaitingApproval: () => boolean, onTimeout: (message: string) => void): void {
    this.stopHeartbeat()
    const timeout = options.heartbeatTimeoutMs ?? 0
    if (timeout <= 0) return
    const interval = options.heartbeatCheckIntervalMs ?? Math.min(5000, Math.max(20, Math.floor(timeout / 4)))
    this.heartbeat = setInterval(() => {
      if (!awaitingApproval() && Date.now() - this.getLastActivityAt() >= timeout) {
        this.stopHeartbeat()
        onTimeout(`${this.command} 心跳超时（${timeout}ms），可点击「恢复会话」重启并续接`)
      }
    }, interval)
    this.heartbeat.unref()
  }

  stopHeartbeat(): void {
    clearInterval(this.heartbeat)
    this.heartbeat = undefined
  }

  isRunning(): boolean {
    return this.child !== null && !this.closed && !this.processExited && this.child.exitCode === null
  }

  private canWriteStdin(): boolean {
    const stdin = this.child?.stdin
    return Boolean(
      stdin &&
      !this.closed &&
      !this.processExited &&
      stdin.writable &&
      !stdin.destroyed &&
      !stdin.writableEnded
    )
  }

  private writeStdinLine(payload: string): { ok: boolean; error?: Error } {
    if (!this.canWriteStdin()) {
      return { ok: false, error: new Error(`${this.command} process stdin is not writable`) }
    }
    try {
      this.child!.stdin.write(`${payload}\n`, 'utf8')
      return { ok: true }
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err : new Error(String(err))
      }
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 120_000): Promise<T> {
    if (!this.canWriteStdin()) {
      return Promise.reject(new Error(`${this.command} process is not running`))
    }
    this.lastActivityAt = Date.now()
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new Error(`JSON-RPC timeout calling ${method} after ${timeoutMs}ms`))
            }, timeoutMs)
          : undefined
      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer
      })
      const writeRes = this.writeStdinLine(payload)
      if (!writeRes.ok) {
        if (timer) clearTimeout(timer)
        this.pending.delete(id)
        reject(writeRes.error ?? new Error(`Failed to write JSON-RPC request ${method}`))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (!this.canWriteStdin()) return
    this.lastActivityAt = Date.now()
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params })
    this.writeStdinLine(payload)
  }

  respond(id: string | number, result: unknown): void {
    if (!this.canWriteStdin()) return
    this.lastActivityAt = Date.now()
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result })
    this.writeStdinLine(payload)
  }

  respondError(id: string | number, code: number, message: string): void {
    if (!this.canWriteStdin()) return
    this.lastActivityAt = Date.now()
    const payload = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })
    this.writeStdinLine(payload)
  }

  getRecentStderr(): string[] {
    return this.stderrRing.toArray()
  }

  getStderrStats(): OutputRingBufferStats {
    return this.stderrRing.getStats()
  }

  private beginClose(reason = new Error(`${this.command} closed`)): JsonRpcStdioChildProcess | null {
    this.intentionalClose = true
    this.closed = true
    this.stopHeartbeat()
    if (this.flushPendingExit) {
      this.flushPendingExit()
    } else {
      this.closeReaders?.()
      this.closeReaders = null
    }
    this.rejectAllPending(reason)
    return this.child?.exitCode === null ? this.child : null
  }

  kill(reason?: Error): Promise<void> {
    const child = this.beginClose(reason)
    if (!this.killing && child) {
      this.killing = (this.options.killProcessTree ?? terminateProcessTree)(child.pid, () => child.kill('SIGKILL'))
    }
    return this.killing ?? Promise.resolve()
  }

  killSync(): void {
    const child = this.beginClose()
    if (child) (this.options.killProcessTreeSync ?? terminateProcessTreeSync)(child.pid, () => child.kill('SIGKILL'))
  }

  private pushStderr(line: string): void {
    const entry = this.stderrRing.push(line)
    this.handlers.onStderr?.(entry)
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(error)
      this.pending.delete(id)
    }
  }
}
