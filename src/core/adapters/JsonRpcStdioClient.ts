import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { terminateProcessTree, terminateProcessTreeSync } from '../utils/processTree'
import readline from 'node:readline'
import {
  OutputRingBuffer,
  type OutputRingBufferOptions,
  type OutputRingBufferStats
} from '../utils/OutputRingBuffer'
import { resolveTrustedExecutable } from '../utils/resolveExecutable'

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
}

export interface StdioAdapterOptions {
  heartbeatTimeoutMs?: number
  heartbeatCheckIntervalMs?: number
  clientOptions?: JsonRpcStdioClientOptions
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
  private intentionalClose = false
  private lastActivityAt = Date.now()
  private heartbeat?: NodeJS.Timeout
  private killing: Promise<void> | null = null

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

  start(): void {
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
      : resolveTrustedExecutable(this.command)
    const child = (this.options.spawnFn ?? spawn)(spec.command, [...spec.argsPrefix, ...this.args], spawnOptions)
    this.child = child
    this.closed = false
    this.intentionalClose = false
    this.killing = null
    this.lastActivityAt = Date.now()
    child.stdin.on('error', () => { /* EPIPE on process exit */ })

    const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    stdoutRl.on('line', (line) => {
      if (this.closed) return
      this.lastActivityAt = Date.now()
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: JsonRpcMessage
      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage
      } catch {
        this.pushStderr(`[non-json stdout] ${trimmed}`)
        return
      }

      if (msg.method && msg.id !== undefined) {
        this.handlers.onServerRequest(msg.id, msg.method, msg.params)
        return
      }
      if (msg.method && msg.id === undefined) {
        this.handlers.onNotification(msg.method, msg.params)
        return
      }
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        if (entry.timer) clearTimeout(entry.timer)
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
      }
    })

    const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity })
    stderrRl.on('line', (line) => {
      if (this.closed) return
      this.lastActivityAt = Date.now()
      if (!line.trim()) return
      this.pushStderr(line)
    })

    child.on('error', (err) => {
      if (!child.pid) {
        stdoutRl.close()
        stderrRl.close()
        this.child = null
        this.closed = true
      }
      this.rejectAllPending(new Error(`Failed to spawn ${this.command}: ${err.message}`))
    })

    child.on('exit', (code, signal) => {
      this.stopHeartbeat()
      stdoutRl.close()
      stderrRl.close()
      this.closed = true
      this.child = null
      const tail = this.stderrRing.tail(3)
      this.rejectAllPending(
        new Error(
          `${this.command} exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
            tail.length ? `: ${tail.join(' | ')}` : ''
          }`
        )
      )
      this.handlers.onExit?.(code, signal, { intentional: this.intentionalClose })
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
    return this.child !== null && !this.closed && this.child.exitCode === null
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 120_000): Promise<T> {
    if (!this.child || this.closed) {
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
      this.child!.stdin.write(`${payload}\n`, 'utf8')
    })
  }

  notify(method: string, params?: unknown): void {
    if (!this.child || this.closed) return
    this.lastActivityAt = Date.now()
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params })
    this.child.stdin.write(`${payload}\n`, 'utf8')
  }

  respond(id: string | number, result: unknown): void {
    if (!this.child || this.closed) return
    this.lastActivityAt = Date.now()
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result })
    this.child.stdin.write(`${payload}\n`, 'utf8')
  }

  respondError(id: string | number, code: number, message: string): void {
    if (!this.child || this.closed) return
    this.lastActivityAt = Date.now()
    const payload = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })
    this.child.stdin.write(`${payload}\n`, 'utf8')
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
