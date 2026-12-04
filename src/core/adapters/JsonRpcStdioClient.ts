import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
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

export interface JsonRpcStdioHandlers {
  onNotification(method: string, params: unknown): void
  onServerRequest(id: string | number, method: string, params: unknown): void
  onStderr?(line: string): void
  onExit?(code: number | null, signal: NodeJS.Signals | null): void
}

interface PendingRpcCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: NodeJS.Timeout
}

export class JsonRpcStdioClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private readonly pending = new Map<string | number, PendingRpcCall>()
  private readonly stderrRing: OutputRingBuffer
  private closed = false

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly cwd: string,
    private readonly handlers: JsonRpcStdioHandlers,
    stderrOptions?: OutputRingBufferOptions
  ) {
    this.stderrRing = new OutputRingBuffer(stderrOptions)
  }

  start(): void {
    if (this.child) return
    const spec = resolveTrustedExecutable(this.command)
    const child = spawn(spec.command, [...spec.argsPrefix, ...this.args], {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false
    })
    this.child = child
    this.closed = false

    const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    stdoutRl.on('line', (line) => {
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
          entry.reject(new Error(msg.error.message || `JSON-RPC error (${msg.error.code ?? -1})`))
        } else {
          entry.resolve(msg.result)
        }
      }
    })

    const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity })
    stderrRl.on('line', (line) => {
      if (!line.trim()) return
      this.pushStderr(line)
    })

    child.on('error', (err) => {
      this.rejectAllPending(new Error(`Failed to spawn ${this.command}: ${err.message}`))
    })

    child.on('exit', (code, signal) => {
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
      this.handlers.onExit?.(code, signal)
    })
  }

  isRunning(): boolean {
    return this.child !== null && !this.closed && this.child.exitCode === null
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 120_000): Promise<T> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`${this.command} process is not running`))
    }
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
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params })
    this.child.stdin.write(`${payload}\n`, 'utf8')
  }

  respond(id: string | number, result: unknown): void {
    if (!this.child || this.closed) return
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result })
    this.child.stdin.write(`${payload}\n`, 'utf8')
  }

  respondError(id: string | number, code: number, message: string): void {
    if (!this.child || this.closed) return
    const payload = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })
    this.child.stdin.write(`${payload}\n`, 'utf8')
  }

  getRecentStderr(): string[] {
    return this.stderrRing.toArray()
  }

  getStderrStats(): OutputRingBufferStats {
    return this.stderrRing.getStats()
  }

  async kill(): Promise<void> {
    const child = this.child
    this.closed = true
    this.child = null
    this.rejectAllPending(new Error(`${this.command} closed`))
    if (!child || child.exitCode !== null) return

    const pid = child.pid
    try {
      child.stdin.end()
    } catch {
      // ignore
    }

    if (process.platform === 'win32' && pid) {
      await new Promise<void>((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
        killer.on('exit', (code) => {
          if (code !== 0 && child.exitCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
          resolve()
        })
        killer.on('error', () => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          resolve()
        })
      })
    } else {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }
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
