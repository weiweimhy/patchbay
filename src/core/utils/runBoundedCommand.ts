import {
  spawn,
  type SpawnOptions,
  type SpawnOptionsWithStdioTuple
} from 'node:child_process'
import type { Readable } from 'node:stream'
import { terminateProcessTree } from './processTree'
import { resolveTrustedExecutableAsync } from './resolveExecutable'

export const DEFAULT_BOUNDED_CMD_TIMEOUT_MS = 10_000
export const DEFAULT_BOUNDED_STDOUT_BYTES = 2 * 1024 * 1024 // 2 MiB
export const DEFAULT_BOUNDED_STDERR_BYTES = 256 * 1024 // 256 KiB

export interface BoundedCommandChild {
  readonly pid?: number
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
}

export interface BoundedCommandOptions {
  timeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  spawnFn?: (
    command: string,
    args: string[],
    options: SpawnOptions
  ) => BoundedCommandChild
  killProcessTree?: typeof terminateProcessTree
}

export interface BoundedCommandResult {
  stdout: string
  stderr: string
  exitCode: number
  timedOut?: boolean
  aborted?: boolean
  overflowed?: 'stdout' | 'stderr'
}

/**
 * Spawns a short-lived CLI probe/discovery command with hard stdout/stderr byte caps
 * and cross-platform process-tree termination on timeout or output overflow.
 */
export async function runBoundedCommand(
  command: string,
  args: string[],
  options: BoundedCommandOptions = {}
): Promise<BoundedCommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_BOUNDED_CMD_TIMEOUT_MS
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_BOUNDED_STDOUT_BYTES
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_BOUNDED_STDERR_BYTES
  const killTree = options.killProcessTree ?? terminateProcessTree

  if (options.signal?.aborted) {
    return { stdout: '', stderr: 'Command aborted', exitCode: 1, aborted: true }
  }

  let spec: { command: string; argsPrefix: string[] }
  if (options.spawnFn) {
    spec = { command, argsPrefix: [] }
  } else {
    try {
      spec = await resolveTrustedExecutableAsync(command, { signal: options.signal })
    } catch (err: unknown) {
      return {
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1,
        ...(options.signal?.aborted ? { aborted: true } : {})
      }
    }
  }

  if (options.signal?.aborted) {
    return { stdout: '', stderr: 'Command aborted', exitCode: 1, aborted: true }
  }

  return new Promise<BoundedCommandResult>((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let overflowed: 'stdout' | 'stderr' | undefined
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    let child: BoundedCommandChild
    try {
      const spawnOptions: SpawnOptionsWithStdioTuple<'ignore', 'pipe', 'pipe'> = {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        windowsHide: true,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      }
      child = options.spawnFn
        ? options.spawnFn(spec.command, [...spec.argsPrefix, ...args], spawnOptions)
        : spawn(spec.command, [...spec.argsPrefix, ...args], spawnOptions)
    } catch (err: unknown) {
      resolve({
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1
      })
      return
    }

    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined

    const finish = (exitCode: number, fallbackStderr?: string): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      if (onAbort && options.signal) {
        options.signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const rawStderr = Buffer.concat(stderrChunks).toString('utf8')
      const stderr = rawStderr.trim() ? rawStderr : (fallbackStderr ?? '')
      resolve({
        stdout,
        stderr,
        exitCode,
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
        ...(overflowed ? { overflowed } : {})
      })
    }

    const abortForOverflow = (stream: 'stdout' | 'stderr', limit: number): void => {
      if (settled || overflowed) return
      overflowed = stream
      try {
        child.stdout?.destroy()
        child.stderr?.destroy()
      } catch {
        // Ignore stream destroy errors during overflow abort
      }
      const msg = `${command} ${stream} exceeded ${limit} bytes limit`
      void killTree(child.pid, () => child.kill('SIGKILL')).finally(() => {
        finish(1, msg)
      })
    }

    child.stdout?.on('data', (raw: Buffer | string) => {
      if (settled || overflowed) return
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
      if (stdoutBytes + chunk.length > maxStdoutBytes) {
        abortForOverflow('stdout', maxStdoutBytes)
        return
      }
      stdoutBytes += chunk.length
      stdoutChunks.push(chunk)
    })

    child.stderr?.on('data', (raw: Buffer | string) => {
      if (settled || overflowed) return
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
      if (stderrBytes + chunk.length > maxStderrBytes) {
        abortForOverflow('stderr', maxStderrBytes)
        return
      }
      stderrBytes += chunk.length
      stderrChunks.push(chunk)
    })

    child.on('error', (err) => {
      finish(1, err.message || 'Command failed')
    })

    child.on('close', (code) => {
      if (overflowed) return
      if (timedOut) {
        finish(1, `Command timed out after ${timeoutMs}ms`)
        return
      }
      const exitCode = typeof code === 'number' ? code : 1
      finish(exitCode, exitCode !== 0 ? 'Command failed' : undefined)
    })

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        timedOut = true
        void killTree(child.pid, () => child.kill('SIGKILL')).finally(() => {
          finish(1, `Command timed out after ${timeoutMs}ms`)
        })
      }, timeoutMs)
      timer.unref?.()
    }

    if (options.signal) {
      onAbort = () => {
        if (settled) return
        aborted = true
        void killTree(child.pid, () => child.kill('SIGKILL')).finally(() => {
          finish(1, 'Command aborted')
        })
      }
      if (options.signal.aborted) {
        onAbort()
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
  })
}
