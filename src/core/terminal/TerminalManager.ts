import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { TerminalEvent } from '@shared/events'
import type { TerminalShellPreset, TerminalTabInfo } from '@shared/types'
import { terminateProcessTree, terminateProcessTreeSync } from '../utils/processTree'
import * as pty from '@lydell/node-pty'

/**
 * Maps an ASAR-embedded module path (`.../app.asar/...`) to its `app.asar.unpacked`
 * counterpart so native addons and ConPTY worker scripts resolve cleanly in packaged builds.
 */
export function resolveUnpackedAsarPath(modulePath: string): string {
  return modulePath.replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2')
}

let cachedDefaultPtySpawn: typeof pty.spawn | null = null

function getDefaultPtySpawn(): typeof pty.spawn {
  if (cachedDefaultPtySpawn) return cachedDefaultPtySpawn
  try {
    const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
    const resolved = req.resolve('@lydell/node-pty')
    const unpacked = resolveUnpackedAsarPath(resolved)
    if (unpacked !== resolved && fs.existsSync(unpacked)) {
      const unpackedPty = req(unpacked) as typeof pty
      if (typeof unpackedPty.spawn === 'function') {
        cachedDefaultPtySpawn = unpackedPty.spawn
        return cachedDefaultPtySpawn
      }
    }
  } catch {
    // Fall back to static import in development and unit-test environments
  }
  cachedDefaultPtySpawn = pty.spawn
  return cachedDefaultPtySpawn
}

export const DEFAULT_MAX_TERMINALS_PER_PROJECT = 8
export const DEFAULT_MAX_TERMINALS_TOTAL = 24

export interface TerminalManagerOptions {
  spawnPty?: typeof pty.spawn
  killProcessTree?: typeof terminateProcessTree
  killProcessTreeSync?: typeof terminateProcessTreeSync
  maxPerProject?: number
  maxTotal?: number
}

interface TerminalInstance {
  info: TerminalTabInfo
  proc: pty.IPty
  dataDisposable?: pty.IDisposable
  exitDisposable?: pty.IDisposable
}

const POWERSHELL_UTF8_INIT =
  '$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)'

export interface ShellResolveDeps {
  existsSync?: (targetPath: string) => boolean
  env?: NodeJS.ProcessEnv
}

function findFirstExisting(
  candidates: readonly string[],
  existsSync: (targetPath: string) => boolean
): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function resolveWindowsExecutableFromPath(
  exeNames: readonly string[],
  env: NodeJS.ProcessEnv,
  existsSync: (targetPath: string) => boolean
): string | null {
  const rawPath = env.PATH || env.Path || ''
  const dirs = rawPath
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  for (const dir of dirs) {
    for (const exe of exeNames) {
      const full = path.win32.join(dir, exe)
      if (existsSync(full)) return full
    }
  }
  return null
}

export function resolveDefaultShell(
  platform: NodeJS.Platform = process.platform,
  preset: TerminalShellPreset = 'auto',
  deps?: ShellResolveDeps
): { shell: string; args: string[] } {
  const existsSync = deps?.existsSync ?? fs.existsSync
  const env = deps?.env ?? process.env

  if (platform === 'win32') {
    const winPowerShell = {
      shell: 'powershell.exe',
      args: ['-NoLogo', '-NoExit', '-Command', POWERSHELL_UTF8_INIT]
    }

    if (preset === 'cmd') {
      return {
        shell: env.ComSpec || 'cmd.exe',
        args: ['/K', 'chcp 65001 >nul']
      }
    }

    if (preset === 'pwsh') {
      const programFiles = env.ProgramFiles || 'C:\\Program Files'
      const pwshPath =
        resolveWindowsExecutableFromPath(['pwsh.exe'], env, existsSync) ??
        findFirstExisting(
          [
            path.win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
            path.win32.join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe')
          ],
          existsSync
        )
      if (pwshPath) {
        return {
          shell: pwshPath,
          args: ['-NoLogo', '-NoExit', '-Command', POWERSHELL_UTF8_INIT]
        }
      }
      return winPowerShell
    }

    if (preset === 'git-bash') {
      const programFiles = env.ProgramFiles || 'C:\\Program Files'
      const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
      const localAppData = env.LOCALAPPDATA || ''
      const bashPath = findFirstExisting(
        [
          path.win32.join(programFiles, 'Git', 'bin', 'bash.exe'),
          path.win32.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
          path.win32.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
          ...(localAppData ? [path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe')] : [])
        ],
        existsSync
      )
      if (bashPath) {
        return {
          shell: bashPath,
          args: ['--login', '-i']
        }
      }
      return winPowerShell
    }

    return winPowerShell
  }

  if (preset === 'pwsh') {
    return { shell: 'pwsh', args: ['-NoLogo'] }
  }
  return { shell: env.SHELL || '/bin/bash', args: [] }
}

export function buildTerminalEnv(baseEnv: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  if (platform === 'win32') {
    // Windows environment keys are case-insensitive even when the copy is not.
    const keys = new Set(Object.keys(env).map((key) => key.toUpperCase()))
    if (!keys.has('PYTHONUTF8')) env.PYTHONUTF8 = '1'
    if (!keys.has('LANG')) env.LANG = 'C.UTF-8'
  }
  return env
}

export class TerminalManager {
  private readonly instances = new Map<string, TerminalInstance>()
  private readonly listeners = new Set<(event: TerminalEvent) => void>()

  private readonly pendingKills = new Set<Promise<void>>()
  private readonly closing = new Set<TerminalInstance>()
  private readonly closingCleanupTimers = new Set<ReturnType<typeof setTimeout>>()
  private disposed = false

  constructor(private readonly options: TerminalManagerOptions = {}) {}

  subscribe(listener: (event: TerminalEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  listByProject(projectId: string): TerminalTabInfo[] {
    return [...this.instances.values()]
      .filter((inst) => inst.info.projectId === projectId)
      .map((inst) => ({ ...inst.info }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  listAll(): TerminalTabInfo[] {
    return [...this.instances.values()]
      .map((inst) => ({ ...inst.info }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  create(
    projectId: string,
    cwd: string,
    title?: string,
    shellPreset: TerminalShellPreset = 'auto'
  ): TerminalTabInfo {
    if (this.disposed) {
      throw new Error('终端管理器已关闭，无法创建新终端。')
    }
    const maxPerProject = Math.max(
      1,
      Math.floor(this.options.maxPerProject ?? DEFAULT_MAX_TERMINALS_PER_PROJECT)
    )
    const maxTotal = Math.max(
      1,
      Math.floor(this.options.maxTotal ?? DEFAULT_MAX_TERMINALS_TOTAL)
    )
    const existingCount = this.listByProject(projectId).length
    if (existingCount >= maxPerProject) {
      throw new Error(`当前项目终端数量已达上限（最多 ${maxPerProject} 个）。`)
    }
    if (this.instances.size >= maxTotal) {
      throw new Error(`并发终端数量已达上限（最多 ${maxTotal} 个）。`)
    }

    const terminalId = crypto.randomUUID()
    const { shell, args } = resolveDefaultShell(process.platform, shellPreset)
    const tabTitle = title?.trim() || `终端 ${existingCount + 1}`

    const proc = (this.options.spawnPty ?? getDefaultPtySpawn())(shell, args, {
      name: 'xterm-256color',
      cols: 100,
      rows: 26,
      cwd,
      env: buildTerminalEnv()
    })

    const info: TerminalTabInfo = {
      terminalId,
      projectId,
      title: tabTitle,
      cwd,
      shell,
      alive: true,
      createdAt: Date.now()
    }

    const inst: TerminalInstance = { info, proc }
    this.instances.set(terminalId, inst)

    inst.dataDisposable = proc.onData((data) => {
      if (!inst.info.alive) return
      this.emit({ terminalId, projectId, type: 'data', data })
    })

    inst.exitDisposable = proc.onExit(({ exitCode }) => {
      this.closing.delete(inst)
      inst.info.alive = false
      if (this.instances.get(terminalId) === inst) {
        this.instances.delete(terminalId)
      }
      this.disposeInstanceListeners(inst)
      this.emit({ terminalId, projectId, type: 'exit', exitCode })
    })

    return { ...info }
  }

  write(terminalId: string, data: string): void {
    const inst = this.instances.get(terminalId)
    if (!inst || !inst.info.alive) return
    try {
      inst.proc.write(data)
    } catch {
      // ConPTY may close concurrently before onExit fires
    }
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const inst = this.instances.get(terminalId)
    if (!inst || !inst.info.alive) return
    const safeCols = Number.isFinite(cols) ? Math.max(10, Math.min(500, Math.floor(cols))) : 100
    const safeRows = Number.isFinite(rows) ? Math.max(4, Math.min(200, Math.floor(rows))) : 26
    try {
      inst.proc.resize(safeCols, safeRows)
    } catch {
      // ignore transient resize errors
    }
  }

  close(terminalId: string): void {
    const inst = this.instances.get(terminalId)
    if (!inst) return
    inst.info.alive = false
    this.instances.delete(terminalId)
    // Silence trailing data chunks immediately; exitDisposable stays armed until onExit fires
    this.disposeDataListener(inst)
    this.closing.add(inst)
    // ConPTY publishes the real shell PID after the first data-pipe connection.
    const kill = (this.options.killProcessTree ?? terminateProcessTree)(inst.proc.pid, () => {
      try {
        inst.proc.kill()
      } catch {
        // ignore kill fallback errors
      }
    })
    this.pendingKills.add(kill)
    const done = (): void => {
      try {
        inst.proc.kill()
      } catch {
        // ignore pty dispose errors if process already exited
      }
      this.pendingKills.delete(kill)
      this.closing.delete(inst)
    }
    void kill.then(done, done)
  }

  disposeAll(): void {
    this.disposed = true
    const ids = [...this.instances.keys()]
    for (const id of ids) {
      this.close(id)
    }
  }

  async disposeAllAsync(): Promise<void> {
    this.disposeAll()
    const trackedClosing = [...this.closing]
    await Promise.allSettled([...this.pendingKills])
    if (trackedClosing.length > 0 && !this.disposed) {
      return
    }
    if (trackedClosing.length > 0) {
      // Allow ConPTY/node-pty to emit delayed onExit events before sweeping orphaned listeners.
      const timer = setTimeout(() => {
        this.closingCleanupTimers.delete(timer)
        for (const inst of trackedClosing) {
          this.disposeInstanceListeners(inst)
          this.closing.delete(inst)
        }
      }, 10_000)
      timer.unref()
      this.closingCleanupTimers.add(timer)
    }
  }

  disposeAllSync(): void {
    this.disposed = true
    for (const timer of this.closingCleanupTimers) {
      clearTimeout(timer)
    }
    this.closingCleanupTimers.clear()
    const remaining = [...this.instances.values(), ...this.closing]
    this.instances.clear()
    this.closing.clear()
    const kill = this.options.killProcessTreeSync ?? terminateProcessTreeSync
    for (const inst of remaining) {
      inst.info.alive = false
      this.disposeInstanceListeners(inst)
      kill(inst.proc.pid, () => {
        try {
          inst.proc.kill()
        } catch {
          // ignore kill fallback errors
        }
      })
    }
  }

  private disposeDataListener(inst: TerminalInstance): void {
    try {
      inst.dataDisposable?.dispose()
    } catch {
      // ignore disposable cleanup error
    }
    inst.dataDisposable = undefined
  }

  private disposeInstanceListeners(inst: TerminalInstance): void {
    this.disposeDataListener(inst)
    try {
      inst.exitDisposable?.dispose()
    } catch {
      // ignore disposable cleanup error
    }
    inst.exitDisposable = undefined
  }

  private emit(event: TerminalEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber exceptions so remaining listeners and lifecycle cleanup never break
      }
    }
  }
}
