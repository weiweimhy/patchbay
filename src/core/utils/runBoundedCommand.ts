import {
  spawn,
  type SpawnOptions,
  type SpawnOptionsWithStdioTuple
} from 'node:child_process'
import crypto from 'node:crypto'
import type { Readable } from 'node:stream'
import {
  sweepWindowsOrphanDescendants,
  terminateProcessTree,
  terminateProcessTreeSync
} from './processTree'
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
  once?(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
}

export interface BoundedCommandHandle {
  readonly pid?: number
  forceKillSync(): void
}

export interface BoundedCommandOptions {
  timeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  onSpawn?: (handle: BoundedCommandHandle) => void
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
    let terminating = false
    let childExited = false
    let childClosed = false
    let timedOut = false
    let aborted = false
    let overflowed: 'stdout' | 'stderr' | undefined
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    const spawnedAtMs = Date.now()
    const winTreeToken =
      process.platform === 'win32' && !options.spawnFn && !options.killProcessTree
        ? crypto.randomBytes(16).toString('hex')
        : null
    const closeWaiters: Array<() => void> = []

    const markClosed = (): void => {
      if (childClosed) return
      childClosed = true
      while (closeWaiters.length > 0) {
        closeWaiters.pop()!()
      }
    }

    const waitForChildClose = (maxWaitMs: number): Promise<void> => {
      if (childClosed) return Promise.resolve()
      return new Promise<void>((res) => {
        const done = (): void => {
          clearTimeout(waitTimer)
          const idx = closeWaiters.indexOf(done)
          if (idx >= 0) closeWaiters.splice(idx, 1)
          res()
        }
        const waitTimer = setTimeout(done, maxWaitMs)
        waitTimer.unref?.()
        closeWaiters.push(done)
      })
    }

    let child: BoundedCommandChild
    try {
      let childEnv: NodeJS.ProcessEnv | undefined = options.env
      if (winTreeToken) {
        const baseEnv: NodeJS.ProcessEnv = {}
        for (const [k, v] of Object.entries(options.env ?? process.env)) {
          if (k.toUpperCase() !== 'PATCHBAY_CMD_TREE_ID') {
            baseEnv[k] = v
          }
        }
        baseEnv.PATCHBAY_CMD_TREE_ID = winTreeToken
        childEnv = baseEnv
      }
      const spawnOptions: SpawnOptionsWithStdioTuple<'ignore', 'pipe', 'pipe'> = {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(childEnv ? { env: childEnv } : {}),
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

    if (!options.spawnFn && typeof child.once === 'function') {
      child.once('exit', () => {
        childExited = true
      })
    }

    if (options.onSpawn) {
      try {
        options.onSpawn({
          pid: child.pid,
          forceKillSync: () => {
            if (settled || childClosed || childExited) return
            terminateProcessTreeSync(child.pid, () => child.kill('SIGKILL'), {
              timeoutMs: 1_500
            })
          }
        })
      } catch {
        // Ignore observer callback errors
      }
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
      if (overflowed || timedOut || aborted) {
        try {
          child.stdout?.destroy()
          child.stderr?.destroy()
        } catch {
          // Ignore stream destroy errors during teardown
        }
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

    const terminateAndFinish = (fallbackStderr: string): void => {
      if (settled || terminating) return
      terminating = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      if (onAbort && options.signal) {
        options.signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
      const runCleanup = async (): Promise<void> => {
        // Mocked spawnFn tests often use synthetic EventEmitter children that never emit 'close'.
        if (options.spawnFn) {
          await killTree(child.pid, () => child.kill('SIGKILL'))
          return
        }
        if (process.platform === 'win32' && !options.killProcessTree) {
          // Only invoke taskkill while the direct child process has not yet exited,
          // ensuring we never target a recycled PID after direct-child teardown.
          if (!childExited) {
            await terminateProcessTree(child.pid, () => child.kill('SIGKILL'), {
              timeoutMs: 2_000
            })
          }
          // Wait briefly for OS kernel teardown & pipe EOF ('close') on the happy kill path (~1-5ms).
          if (!childClosed) {
            await waitForChildClose(80)
          }
          // If 'close' still hasn't fired, an intermediate parent likely spawned a grandchild
          // between taskkill's snapshot and TerminateProcess (or exited before taskkill ran).
          // Sweep ONLY processes positively verified via the exact 128-bit PEB env marker so
          // Windows PID reuse can never kill unrelated processes.
          if (!childClosed && winTreeToken) {
            await sweepWindowsOrphanDescendants([], spawnedAtMs, {
              envMarker: `PATCHBAY_CMD_TREE_ID=${winTreeToken}`,
              timeoutMs: 8_000
            })
            await waitForChildClose(800)
          }
          return
        }
        await killTree(child.pid, () => child.kill('SIGKILL'))
        if (!childClosed) {
          await waitForChildClose(250)
        }
        if (!childClosed && process.platform !== 'win32' && child.pid && child.pid > 0) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            // Process group already exited
          }
          await waitForChildClose(1_000)
        }
      }
      void runCleanup().finally(() => {
        finish(1, fallbackStderr)
      })
    }

    const abortForOverflow = (stream: 'stdout' | 'stderr', limit: number): void => {
      if (settled || terminating || overflowed) return
      overflowed = stream
      // Keep stdout/stderr pipe handles open until process-tree teardown completes so
      // `child.on('close')` still accurately reflects pipe-inheriting escaped grandchildren;
      // data listeners already discard all further chunks while `overflowed` is set, and
      // `finish()` destroys the streams once cleanup finishes.
      const msg = `${command} ${stream} exceeded ${limit} bytes limit`
      terminateAndFinish(msg)
    }

    child.stdout?.on('data', (raw: Buffer | string) => {
      if (settled || terminating || overflowed) return
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
      if (stdoutBytes + chunk.length > maxStdoutBytes) {
        abortForOverflow('stdout', maxStdoutBytes)
        return
      }
      stdoutBytes += chunk.length
      stdoutChunks.push(chunk)
    })

    child.stderr?.on('data', (raw: Buffer | string) => {
      if (settled || terminating || overflowed) return
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
      if (stderrBytes + chunk.length > maxStderrBytes) {
        abortForOverflow('stderr', maxStderrBytes)
        return
      }
      stderrBytes += chunk.length
      stderrChunks.push(chunk)
    })

    child.on('error', (err) => {
      childExited = true
      markClosed()
      if (terminating || overflowed || timedOut || aborted) return
      finish(1, err.message || 'Command failed')
    })

    child.on('close', (code) => {
      childExited = true
      markClosed()
      if (terminating || overflowed || timedOut || aborted) return
      const exitCode = typeof code === 'number' ? code : 1
      finish(exitCode, exitCode !== 0 ? 'Command failed' : undefined)
    })

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled || terminating) return
        timedOut = true
        terminateAndFinish(`Command timed out after ${timeoutMs}ms`)
      }, timeoutMs)
      timer.unref?.()
    }

    if (options.signal) {
      onAbort = () => {
        if (settled || terminating) return
        aborted = true
        terminateAndFinish('Command aborted')
      }
      if (options.signal.aborted) {
        onAbort()
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
  })
}
