import type { DetachedWindowRole, DetachedWindowTab } from '@shared/types'

export type ManagedWindowKind = 'primary' | 'secondary'
export type ManagedWindowRole = 'primary' | DetachedWindowRole

export interface ManagedWebContentsLike {
  readonly mainFrame: unknown
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
}

export interface ManagedWindowLike {
  readonly id: number
  readonly webContents: ManagedWebContentsLike
  isDestroyed(): boolean
  isVisible?(): boolean
  isMinimized?(): boolean
  isFocused?(): boolean
  show?(): void
  restore?(): void
  focus?(): void
  close?(): void
  destroy?(): void
  on(event: 'closed', listener: () => void): unknown
}

export interface RegisteredWindowEntry<TWindow extends ManagedWindowLike = ManagedWindowLike> {
  readonly id: number
  readonly kind: ManagedWindowKind
  readonly role: ManagedWindowRole
  readonly window: TWindow
  readonly projectId: string | null
  readonly sessionId: string | null
  activeSessionId: string | null
  readonly tab: DetachedWindowTab | null
  readonly relPath: string | null
  readonly createdAt: number
  disposeGuard?: () => void
}

export interface SecondaryWindowMeta {
  role: DetachedWindowRole
  projectId: string
  sessionId?: string | null
  tab?: DetachedWindowTab | null
  relPath?: string | null
  disposeGuard?: () => void
}

export interface SecondaryWindowMatchQuery {
  role: DetachedWindowRole
  projectId: string
  sessionId?: string | null
  tab?: DetachedWindowTab | null
  relPath?: string | null
}

function isWindowAlive(win: ManagedWindowLike | null | undefined): boolean {
  if (!win) return false
  try {
    return !win.isDestroyed() && !win.webContents.isDestroyed()
  } catch {
    return false
  }
}

/**
 * Multi-window registry managing a single primary window and arbitrary secondary windows
 * (role: 'project' | 'workbench') sharing one PatchbayCore and SQLite connection.
 * Designed with minimal structural interfaces for full deterministic unit testing without Electron GUI.
 */
export class WindowRegistry<TWindow extends ManagedWindowLike = ManagedWindowLike> {
  private readonly entries = new Map<number, RegisteredWindowEntry<TWindow>>()
  private primaryId: number | null = null

  registerPrimary(window: TWindow, disposeGuard?: () => void): RegisteredWindowEntry<TWindow> {
    if (this.primaryId !== null && this.primaryId !== window.id) {
      this.unregister(this.primaryId)
    }
    const entry: RegisteredWindowEntry<TWindow> = {
      id: window.id,
      kind: 'primary',
      role: 'primary',
      window,
      projectId: null,
      sessionId: null,
      activeSessionId: null,
      tab: null,
      relPath: null,
      createdAt: Date.now(),
      disposeGuard
    }
    this.entries.set(window.id, entry)
    this.primaryId = window.id
    window.on('closed', () => {
      this.unregister(window.id)
    })
    return entry
  }

  registerSecondary(window: TWindow, meta: SecondaryWindowMeta): RegisteredWindowEntry<TWindow> {
    const entry: RegisteredWindowEntry<TWindow> = {
      id: window.id,
      kind: 'secondary',
      role: meta.role,
      window,
      projectId: meta.projectId,
      sessionId: meta.sessionId ?? null,
      activeSessionId: meta.role === 'workbench' ? null : (meta.sessionId ?? null),
      tab: meta.tab ?? null,
      relPath: meta.relPath ?? null,
      createdAt: Date.now(),
      disposeGuard: meta.disposeGuard
    }
    this.entries.set(window.id, entry)
    window.on('closed', () => {
      this.unregister(window.id)
    })
    return entry
  }

  unregister(windowId: number): boolean {
    const entry = this.entries.get(windowId)
    if (!entry) return false
    this.entries.delete(windowId)
    if (this.primaryId === windowId) {
      this.primaryId = null
    }
    const dispose = entry.disposeGuard
    entry.disposeGuard = undefined
    if (dispose) {
      try {
        dispose()
      } catch {
        // Ignore cleanup errors during window teardown
      }
    }
    return true
  }

  getPrimaryWindow(): TWindow | null {
    if (this.primaryId === null) return null
    const entry = this.entries.get(this.primaryId)
    if (!entry) {
      this.primaryId = null
      return null
    }
    if (!isWindowAlive(entry.window)) {
      this.unregister(entry.id)
      return null
    }
    return entry.window
  }

  isPrimaryWindow(windowOrId: TWindow | number): boolean {
    const id = typeof windowOrId === 'number' ? windowOrId : windowOrId.id
    return this.primaryId !== null && this.primaryId === id
  }

  listEntries(): RegisteredWindowEntry<TWindow>[] {
    const alive: RegisteredWindowEntry<TWindow>[] = []
    for (const entry of [...this.entries.values()]) {
      if (isWindowAlive(entry.window)) {
        alive.push(entry)
      } else {
        this.unregister(entry.id)
      }
    }
    return alive
  }

  listAliveWindows(): TWindow[] {
    return this.listEntries().map((entry) => entry.window)
  }

  listSecondaryEntries(): RegisteredWindowEntry<TWindow>[] {
    return this.listEntries().filter((entry) => entry.kind === 'secondary')
  }

  getSecondaryCount(): number {
    return this.listSecondaryEntries().length
  }

  findByWebContents(webContents: unknown): TWindow | null {
    for (const entry of this.listEntries()) {
      if (entry.window.webContents === webContents) {
        return entry.window
      }
    }
    return null
  }

  findSecondaryMatch(query: SecondaryWindowMatchQuery): RegisteredWindowEntry<TWindow> | null {
    const wantSession = query.sessionId ?? null
    const wantTab = query.tab ?? null
    const wantRelPath = query.relPath ?? null
    for (const entry of this.listSecondaryEntries()) {
      if (
        entry.role === query.role &&
        entry.projectId === query.projectId &&
        entry.sessionId === wantSession &&
        entry.tab === wantTab &&
        entry.relPath === wantRelPath
      ) {
        return entry
      }
    }
    return null
  }

  broadcast(channel: string, ...args: unknown[]): number {
    let delivered = 0
    for (const win of this.listAliveWindows()) {
      try {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(channel, ...args)
          delivered += 1
        }
      } catch {
        // Skip closing/disposed windows without disrupting broadcast to remaining windows
      }
    }
    return delivered
  }

  sendToPrimary(channel: string, ...args: unknown[]): boolean {
    const primary = this.getPrimaryWindow()
    if (!primary || primary.isDestroyed() || primary.webContents.isDestroyed()) return false
    try {
      primary.webContents.send(channel, ...args)
      return true
    } catch {
      return false
    }
  }

  setWindowActiveSession(windowOrId: TWindow | number, sessionId: string | null): boolean {
    const id = typeof windowOrId === 'number' ? windowOrId : windowOrId.id
    const entry = this.entries.get(id)
    if (!entry || entry.role === 'workbench') return false
    entry.activeSessionId = sessionId && sessionId.trim() ? sessionId.trim() : null
    return true
  }

  getPrimaryActiveSessionId(): string | null {
    if (this.primaryId === null) return null
    const entry = this.entries.get(this.primaryId)
    if (!entry || !isWindowAlive(entry.window)) return null
    return entry.activeSessionId
  }

  isAnyWindowFocused(): boolean {
    return this.listAliveWindows().some((win) => {
      try {
        const visible = win.isVisible ? win.isVisible() : true
        const minimized = win.isMinimized ? win.isMinimized() : false
        const focused = win.isFocused ? win.isFocused() : false
        return visible && !minimized && focused
      } catch {
        return false
      }
    })
  }

  isSessionFocused(sessionId: string): boolean {
    if (!sessionId) return false
    return this.listEntries().some((entry) => {
      if (entry.role === 'workbench') return false
      if (entry.activeSessionId !== sessionId) return false
      try {
        const visible = entry.window.isVisible ? entry.window.isVisible() : true
        const minimized = entry.window.isMinimized ? entry.window.isMinimized() : false
        const focused = entry.window.isFocused ? entry.window.isFocused() : false
        return visible && !minimized && focused
      } catch {
        return false
      }
    })
  }

  destroyAllSecondaryWindows(): number {
    const secondaries = [...this.entries.values()].filter((e) => e.kind === 'secondary')
    let destroyed = 0
    for (const entry of secondaries) {
      this.unregister(entry.id)
      try {
        if (!entry.window.isDestroyed()) {
          if (typeof entry.window.destroy === 'function') {
            entry.window.destroy()
          } else if (typeof entry.window.close === 'function') {
            entry.window.close()
          }
          destroyed += 1
        }
      } catch {
        // Ignore teardown errors on already closing secondary windows
      }
    }
    return destroyed
  }

  disposeAllGuards(): void {
    for (const entry of this.entries.values()) {
      const dispose = entry.disposeGuard
      entry.disposeGuard = undefined
      if (dispose) {
        try {
          dispose()
        } catch {
          // Ignore cleanup errors during forced shutdown
        }
      }
    }
  }
}
