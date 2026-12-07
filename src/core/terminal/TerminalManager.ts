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

export interface TerminalManagerOptions {
  spawnPty?: typeof pty.spawn
  killProcessTree?: typeof terminateProcessTree
  killProcessTreeSync?: typeof terminateProcessTreeSync
}

interface TerminalInstance {
  info: TerminalTabInfo
  proc: pty.IPty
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

  create(
    projectId: string,
    cwd: string,
    title?: string,
    shellPreset: TerminalShellPreset = 'auto'
  ): TerminalTabInfo {
    const terminalId = crypto.randomUUID()
    const { shell, args } = resolveDefaultShell(process.platform, shellPreset)
    const existingCount = this.listByProject(projectId).length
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

    proc.onData((data) => {
      this.emit({ terminalId, projectId, type: 'data', data })
    })

    proc.onExit(({ exitCode }) => {
      this.closing.delete(inst)
      inst.info.alive = false
      this.emit({ terminalId, projectId, type: 'exit', exitCode })
      this.instances.delete(terminalId)
    })

    return { ...info }
  }

  write(terminalId: string, data: string): void {
    const inst = this.instances.get(terminalId)
    if (!inst || !inst.info.alive) return
    inst.proc.write(data)
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const inst = this.instances.get(terminalId)
    if (!inst || !inst.info.alive) return
    const safeCols = Math.max(10, Math.min(500, Math.floor(cols)))
    const safeRows = Math.max(4, Math.min(200, Math.floor(rows)))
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
    this.closing.add(inst)
    // ConPTY publishes the real shell PID after the first data-pipe connection.
    const kill = (this.options.killProcessTree ?? terminateProcessTree)(inst.proc.pid, () => inst.proc.kill())
    this.pendingKills.add(kill)
    const done = (): void => {
      this.pendingKills.delete(kill)
      this.closing.delete(inst)
    }
    void kill.then(done, done)
  }

  disposeAll(): void {
    const ids = [...this.instances.keys()]
    for (const id of ids) {
      this.close(id)
    }
  }

  async disposeAllAsync(): Promise<void> {
    this.disposeAll()
    await Promise.allSettled([...this.pendingKills])
  }

  disposeAllSync(): void {
    const remaining = [...this.instances.values(), ...this.closing]
    this.instances.clear()
    this.closing.clear()
    const kill = this.options.killProcessTreeSync ?? terminateProcessTreeSync
    for (const inst of remaining) {
      inst.info.alive = false
      kill(inst.proc.pid, () => inst.proc.kill())
    }
  }

  private emit(event: TerminalEvent): void {
    for (const listener of this.listeners) {
      listener(event)
    }
  }
}
