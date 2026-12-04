import { spawn, spawnSync, type SpawnOptions } from 'node:child_process'

interface TaskkillProcess {
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number | null) => void): unknown
  kill(): boolean
}

export interface ProcessTreeKillOptions {
  platform?: NodeJS.Platform
  timeoutMs?: number
  spawnFn?: (command: string, args: string[], options: SpawnOptions) => TaskkillProcess
  spawnSyncFn?: (command: string, args: string[], options: SpawnOptions & { timeout: number }) =>
    { status: number | null; error?: Error }
}

function safely(action?: () => void): void {
  try {
    action?.()
  } catch {
    // Cleanup can race with natural process exit.
  }
}

function needsTaskkill(pid: number | null | undefined, platform: NodeJS.Platform, fallback?: () => void): pid is number {
  if (pid && Number.isSafeInteger(pid) && pid > 0) {
    if (platform === 'win32') return true
    safely(() => process.kill(-pid, 'SIGTERM'))
  }
  safely(fallback)
  return false
}

export async function terminateProcessTree(
  pid: number | undefined | null,
  fallbackKill?: () => void,
  options: ProcessTreeKillOptions = {}
): Promise<void> {
  if (!needsTaskkill(pid, options.platform ?? process.platform, fallbackKill)) return
  await new Promise<void>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (success: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!success) safely(fallbackKill)
      resolve()
    }
    try {
      const killer = (options.spawnFn ?? spawn)('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      timer = setTimeout(() => {
        finish(false)
        safely(() => killer.kill())
      }, options.timeoutMs ?? 4000)
      killer.on('error', () => finish(false))
      killer.on('exit', (code) => finish(code === 0))
    } catch {
      finish(false)
    }
  })
}

export function terminateProcessTreeSync(
  pid: number | undefined | null,
  fallbackKill?: () => void,
  options: ProcessTreeKillOptions = {}
): void {
  if (!needsTaskkill(pid, options.platform ?? process.platform, fallbackKill)) return
  try {
    const result = (options.spawnSyncFn ?? spawnSync)('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: options.timeoutMs ?? 2500
    })
    if (!result.error && result.status === 0) return
  } catch {
    // Fall through to the caller's direct process handle.
  }
  safely(fallbackKill)
}
