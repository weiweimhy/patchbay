import { spawn } from 'node:child_process'
import { terminateProcessTree } from '../utils/processTree'

const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024

export interface BoundedVcsCommandOptions {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs: number
  maxBufferBytes?: number
  spawnFn?: typeof spawn
  killProcessTree?: typeof terminateProcessTree
}

export interface BoundedVcsCommandResult {
  stdout: Buffer
  stderr: string
  exitCode: number
  timedOut?: boolean
  enoent?: boolean
}

export async function runBoundedVcsCommand(
  options: BoundedVcsCommandOptions
): Promise<BoundedVcsCommandResult> {
  const maxBuffer = Math.max(1024, options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES)
  const spawnFn = options.spawnFn ?? spawn
  const killTree = options.killProcessTree ?? terminateProcessTree

  return await new Promise<BoundedVcsCommandResult>((resolve) => {
    let settled = false
    let timedOut = false
    let overflowed = false
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timer: NodeJS.Timeout | undefined

    const finish = (result: BoundedVcsCommandResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawnFn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      finish({
        stdout: Buffer.alloc(0),
        stderr: e?.message ?? 'spawn failed',
        exitCode: 1,
        enoent: e?.code === 'ENOENT'
      })
      return
    }

    const abortChild = (reason: 'timeout' | 'overflow'): void => {
      if (reason === 'timeout') timedOut = true
      else overflowed = true
      void killTree(child.pid, () => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore race if child already exited
        }
      }).finally(() => {
        finish({
          stdout: Buffer.concat(stdoutChunks),
          stderr:
            reason === 'timeout'
              ? `Command timed out after ${options.timeoutMs}ms`
              : `Command output exceeded maxBuffer (${maxBuffer} bytes)`,
          exitCode: reason === 'timeout' ? 124 : 1,
          timedOut: reason === 'timeout'
        })
      })
    }

    timer = setTimeout(() => {
      if (!settled) abortChild('timeout')
    }, Math.max(50, options.timeoutMs))
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled || overflowed || timedOut) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutBytes += buf.length
      if (stdoutBytes > maxBuffer) {
        abortChild('overflow')
        return
      }
      stdoutChunks.push(buf)
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (settled || overflowed || timedOut) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stderrBytes += buf.length
      if (stderrBytes > maxBuffer) {
        abortChild('overflow')
        return
      }
      stderrChunks.push(buf)
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        stdout: Buffer.concat(stdoutChunks),
        stderr: err.message || 'process error',
        exitCode: 1,
        enoent: err.code === 'ENOENT'
      })
    })

    child.on('close', (code) => {
      if (timedOut || overflowed) return
      finish({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: typeof code === 'number' ? code : 1
      })
    })
  })
}
