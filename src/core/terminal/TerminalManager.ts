import crypto from 'node:crypto'
import type { TerminalEvent } from '@shared/events'
import type { TerminalTabInfo } from '@shared/types'
import { terminateProcessTree, terminateProcessTreeSync } from '../utils/processTree'
import * as pty from '@lydell/node-pty'

export interface TerminalManagerOptions {
  spawnPty?: typeof pty.spawn
  killProcessTree?: typeof terminateProcessTree
  killProcessTreeSync?: typeof terminateProcessTreeSync
}

interface TerminalInstance {
  pid: number
  info: TerminalTabInfo
  proc: pty.IPty
}

function resolveDefaultShell(): { shell: string; args: string[] } {
  if (process.platform === 'win32') {
    return { shell: 'powershell.exe', args: ['-NoLogo'] }
  }
  return { shell: process.env.SHELL || '/bin/bash', args: [] }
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

  create(projectId: string, cwd: string, title?: string): TerminalTabInfo {
    const terminalId = crypto.randomUUID()
    const { shell, args } = resolveDefaultShell()
    const existingCount = this.listByProject(projectId).length
    const tabTitle = title?.trim() || `终端 ${existingCount + 1}`

    const proc = (this.options.spawnPty ?? pty.spawn)(shell, args, {
      name: 'xterm-256color',
      cols: 100,
      rows: 26,
      cwd,
      env: { ...process.env } as Record<string, string>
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

    const inst: TerminalInstance = { info, proc, pid: proc.pid }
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
    const kill = (this.options.killProcessTree ?? terminateProcessTree)(inst.pid, () => inst.proc.kill())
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
      kill(inst.pid, () => inst.proc.kill())
    }
  }

  private emit(event: TerminalEvent): void {
    for (const listener of this.listeners) {
      listener(event)
    }
  }
}
