import {
  DEFAULT_DESKTOP_GUARD,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  DEFAULT_REMOTE_GATEWAY,
  sanitizeDesktopGuardSettings
} from '@core/config/SettingsStore'
import type { DesktopGuardSettings, PatchbaySettings } from '@shared/types'

export interface PreventableCloseEvent {
  preventDefault(): void
}

export interface ActiveTaskSummary {
  runningCount: number
  waitingApprovalCount: number
  totalActiveCount: number
}

export type ClosePromptAction = 'tray' | 'quit' | 'cancel'

export interface ClosePromptResult {
  action: ClosePromptAction
  remember: boolean
}

export interface TrayMenuItemSpec {
  id?: string
  label?: string
  type?: 'normal' | 'separator' | 'checkbox'
  enabled?: boolean
  checked?: boolean
  click?: () => void
}

export interface TrayLike {
  setToolTip(toolTip: string): void
  setContextMenu(menu: unknown): void
  on(event: 'click' | 'double-click', listener: () => void): void
  removeListener?(event: 'click' | 'double-click', listener: () => void): void
  isDestroyed?(): boolean
  destroy(): void
}

export interface TrayAndCloseGuardDeps {
  hasActiveTasks: () => boolean
  getActiveTaskSummary?: () => ActiveTaskSummary
  getSettings: () => PatchbaySettings
  updateSettings: (patch: Partial<PatchbaySettings>) => PatchbaySettings | Promise<PatchbaySettings>
  showClosePrompt: (summary: ActiveTaskSummary) => Promise<ClosePromptResult>
  /**
   * Optional async primary-renderer preflight before destroying the window / quitting the app
   * (e.g. unsaved Quick Edit draft protection). Returning `'cancel'` aborts quit.
   */
  confirmRendererClose?: () => Promise<'allow' | 'cancel'>
  hideMainWindow: () => void
  showMainWindow: () => void
  quitApp: () => void
  isMainWindowHidden?: () => boolean
  createTray?: () => TrayLike | null
  buildContextMenu?: (template: TrayMenuItemSpec[]) => unknown
  onSettingsUpdated?: (settings: PatchbaySettings) => void
  isGatewayRunning?: () => boolean
  getGatewayActiveConnections?: () => number
  isKeepAwakeActive?: () => boolean
}

export function formatTrayStatusSummary(summary: ActiveTaskSummary): string {
  const running = Math.max(0, summary.runningCount)
  const waiting = Math.max(0, summary.waitingApprovalCount)
  return `运行中 ${running} · 待审批 ${waiting}`
}

/**
 * Coordinates main-window close protection when Agent turns/approvals are active,
 * manages the system tray lifecycle & status menu, and triggers safe quit through ShutdownCoordinator.
 * Designed with pure dependency injection so full lifecycle tests run without real Electron GUI.
 */
export class TrayAndCloseGuard {
  private tray: TrayLike | null = null
  private isQuitting = false
  private promptInFlight = false
  private hiddenToTray = false
  private lastMenuTemplate: TrayMenuItemSpec[] = []
  private readonly onTrayActivate = (): void => {
    this.restoreMainWindow()
  }

  constructor(private readonly deps: TrayAndCloseGuardDeps) {}

  getIsQuitting(): boolean {
    return this.isQuitting
  }

  hasTray(): boolean {
    return this.tray !== null && !this.tray.isDestroyed?.()
  }

  getLastMenuTemplate(): TrayMenuItemSpec[] {
    return this.lastMenuTemplate
  }

  getDesktopSettings(): DesktopGuardSettings {
    return sanitizeDesktopGuardSettings(this.deps.getSettings().desktop ?? DEFAULT_DESKTOP_GUARD)
  }

  getActiveSummary(): ActiveTaskSummary {
    if (this.deps.getActiveTaskSummary) {
      return this.deps.getActiveTaskSummary()
    }
    const active = this.deps.hasActiveTasks()
    return {
      runningCount: active ? 1 : 0,
      waitingApprovalCount: 0,
      totalActiveCount: active ? 1 : 0
    }
  }

  syncWithSettings(): void {
    if (this.isQuitting) {
      this.destroyTray()
      return
    }
    const desktop = this.getDesktopSettings()
    if (desktop.trayEnabled) {
      this.ensureTray(false)
      this.refreshTrayMenu()
      return
    }
    // Never leave the main window orphaned in hidden state if tray is disabled
    if (this.hiddenToTray || this.deps.isMainWindowHidden?.()) {
      this.restoreMainWindow()
    }
    this.destroyTray()
  }

  ensureTray(force = false): boolean {
    if (this.isQuitting) return false
    if (this.tray && !this.tray.isDestroyed?.()) {
      return true
    }
    const desktop = this.getDesktopSettings()
    if (!force && !desktop.trayEnabled) {
      return false
    }
    if (!this.deps.createTray) {
      return false
    }
    const created = this.deps.createTray()
    if (!created) return false
    this.tray = created
    this.tray.on('click', this.onTrayActivate)
    this.tray.on('double-click', this.onTrayActivate)
    this.refreshTrayMenu()
    return true
  }

  /**
   * Called when launched with `--start-hidden`. Guarantees the user is never stranded
   * with both a hidden window and no tray icon: falls back to showing the main window if tray fails.
   */
  markStartedHiddenToTray(): boolean {
    const desktop = this.getDesktopSettings()
    if (!desktop.trayEnabled || !this.ensureTray(true)) {
      this.hiddenToTray = false
      this.deps.showMainWindow()
      return false
    }
    this.hiddenToTray = true
    this.refreshTrayMenu()
    return true
  }

  refreshTrayMenu(): void {
    if (!this.tray || this.tray.isDestroyed?.()) return
    const summary = this.getActiveSummary()
    const settings = this.deps.getSettings()
    const desktop = this.getDesktopSettings()
    const statusText = formatTrayStatusSummary(summary)
    const dnd = desktop.notifications.dnd
    const gatewayRunning = this.deps.isGatewayRunning?.() === true
    const gatewayActiveConns = Math.max(0, this.deps.getGatewayActiveConnections?.() ?? 0)
    const gatewayLabel = gatewayRunning
      ? gatewayActiveConns > 0
        ? `远程网关：监听中（${gatewayActiveConns} 台在线）`
        : '远程网关：监听中（暂无在线设备）'
      : '远程网关：未启动'
    const keepAwakeConfigured = settings.remoteGateway?.keepAwakeWhileRunning === true
    const keepAwakeActive =
      this.deps.isKeepAwakeActive?.() ??
      Boolean(keepAwakeConfigured && gatewayRunning)
    const keepAwakeLabel = keepAwakeActive
      ? '远程防休眠守护（已生效）'
      : keepAwakeConfigured
        ? '远程防休眠守护（待网关启动）'
        : '远程防休眠守护（网关运行时）'

    const gatewayTooltipSuffix = gatewayRunning
      ? gatewayActiveConns > 0
        ? ` · 网关在线(${gatewayActiveConns})`
        : ' · 网关监听中'
      : ''
    this.tray.setToolTip(
      summary.totalActiveCount > 0
        ? `Patchbay — ${statusText}${gatewayTooltipSuffix}${keepAwakeActive ? ' · 防休眠中' : ''}`
        : keepAwakeActive
          ? `Patchbay — 空闲${gatewayTooltipSuffix} · 远程防休眠中`
          : `Patchbay — 空闲${gatewayTooltipSuffix}`
    )

    const template: TrayMenuItemSpec[] = [
      {
        id: 'status',
        label: `状态：${statusText}`,
        enabled: false
      },
      {
        id: 'gateway-status',
        label: gatewayLabel,
        enabled: false
      },
      { type: 'separator' },
      {
        id: 'show',
        label: '显示主窗口',
        click: () => this.restoreMainWindow()
      },
      {
        id: 'dnd',
        label: '免打扰（静默桌面通知）',
        type: 'checkbox',
        checked: dnd,
        click: () => {
          void this.toggleDnd()
        }
      },
      {
        id: 'keep-awake',
        label: keepAwakeLabel,
        type: 'checkbox',
        checked: keepAwakeConfigured,
        click: () => {
          void this.toggleKeepAwake()
        }
      },
      { type: 'separator' },
      {
        id: 'quit',
        label: '安全退出 Patchbay',
        click: () => {
          void this.requestQuitFromTray()
        }
      }
    ]

    this.lastMenuTemplate = template
    if (this.deps.buildContextMenu) {
      this.tray.setContextMenu(this.deps.buildContextMenu(template))
    }
  }

  async toggleDnd(): Promise<PatchbaySettings> {
    const desktop = this.getDesktopSettings()
    const nextDesktop: DesktopGuardSettings = {
      ...desktop,
      notifications: {
        ...DEFAULT_DESKTOP_NOTIFICATIONS,
        ...desktop.notifications,
        dnd: !desktop.notifications.dnd
      }
    }
    const updated = await this.deps.updateSettings({ desktop: nextDesktop })
    this.deps.onSettingsUpdated?.(updated)
    this.refreshTrayMenu()
    return updated
  }

  async toggleKeepAwake(): Promise<PatchbaySettings> {
    const current = this.deps.getSettings().remoteGateway ?? DEFAULT_REMOTE_GATEWAY
    const nextGateway = {
      ...DEFAULT_REMOTE_GATEWAY,
      ...current,
      keepAwakeWhileRunning: !(current.keepAwakeWhileRunning === true)
    }
    const updated = await this.deps.updateSettings({ remoteGateway: nextGateway })
    this.deps.onSettingsUpdated?.(updated)
    this.refreshTrayMenu()
    return updated
  }

  restoreMainWindow(): void {
    this.hiddenToTray = false
    this.deps.showMainWindow()
  }

  hideToTray(forceTray = false): void {
    this.ensureTray(forceTray)
    this.refreshTrayMenu()
    this.hiddenToTray = true
    this.deps.hideMainWindow()
  }

  /**
   * Intercepts BrowserWindow 'close' event before window destruction.
   * Returns a Promise when an asynchronous user confirmation prompt is triggered (useful for testing).
   */
  handleWindowClose(event: PreventableCloseEvent): Promise<void> | void {
    if (this.isQuitting) {
      return
    }

    const desktop = this.getDesktopSettings()

    if (desktop.closeBehavior === 'tray' && desktop.trayEnabled) {
      event.preventDefault()
      this.hideToTray(false)
      return
    }

    if (desktop.closeBehavior === 'quit') {
      if (!this.deps.confirmRendererClose) {
        this.isQuitting = true
        this.destroyTray()
        return
      }
      event.preventDefault()
      return this.runGuardedQuit()
    }

    // closeBehavior === 'ask'
    const summary = this.getActiveSummary()
    const hasActive = summary.totalActiveCount > 0 || this.deps.hasActiveTasks()
    if (!hasActive) {
      if (!this.deps.confirmRendererClose) {
        this.isQuitting = true
        this.destroyTray()
        return
      }
      event.preventDefault()
      return this.runGuardedQuit()
    }

    event.preventDefault()
    if (this.promptInFlight) {
      return
    }

    this.promptInFlight = true
    return this.resolveClosePrompt(summary, desktop).finally(() => {
      this.promptInFlight = false
    })
  }

  /**
   * Intercepts app 'before-quit' when quit was triggered externally (e.g. OS shortcut / menu)
   * before passing through `handleWindowClose` or `requestQuitFromTray`.
   * Returns `true` when quit is approved and may proceed to ShutdownCoordinator;
   * returns `false` when intercepted for async renderer draft confirmation.
   */
  handleBeforeQuit(event: PreventableCloseEvent): boolean {
    if (this.isQuitting || !this.deps.confirmRendererClose) {
      this.markQuitting()
      return true
    }
    event.preventDefault()
    void this.runGuardedQuit()
    return false
  }

  /**
   * Triggered by the tray context menu "安全退出 Patchbay".
   * Runs renderer unsaved-draft preflight when configured; falls back to sync quit otherwise.
   */
  requestQuitFromTray(): Promise<void> | void {
    if (this.isQuitting) return
    if (!this.deps.confirmRendererClose) {
      this.requestSafeQuit()
      return
    }
    return this.runGuardedQuit()
  }

  private runGuardedQuit(): Promise<void> | undefined {
    if (this.isQuitting || this.promptInFlight) {
      return undefined
    }
    this.promptInFlight = true
    return this.confirmAndQuit().finally(() => {
      this.promptInFlight = false
    })
  }

  private async confirmAndQuit(): Promise<void> {
    const decision = await this.invokeRendererCloseGuard()
    if (decision !== 'allow') {
      return
    }
    this.requestSafeQuit()
  }

  private async invokeRendererCloseGuard(): Promise<'allow' | 'cancel'> {
    if (!this.deps.confirmRendererClose) return 'allow'
    try {
      return await this.deps.confirmRendererClose()
    } catch {
      return 'allow'
    }
  }

  private async resolveClosePrompt(
    summary: ActiveTaskSummary,
    desktop: DesktopGuardSettings
  ): Promise<void> {
    let result: ClosePromptResult
    try {
      result = await this.deps.showClosePrompt(summary)
    } catch {
      return
    }

    if (result.action === 'cancel') {
      return
    }

    if (result.action === 'tray') {
      if (result.remember) {
        const updated = await this.deps.updateSettings({
          desktop: {
            ...desktop,
            closeBehavior: 'tray',
            trayEnabled: true
          }
        })
        this.deps.onSettingsUpdated?.(updated)
      }
      this.hideToTray(true)
      return
    }

    if (result.action === 'quit') {
      const decision = await this.invokeRendererCloseGuard()
      if (decision !== 'allow') {
        return
      }
      if (result.remember) {
        const updated = await this.deps.updateSettings({
          desktop: {
            ...desktop,
            closeBehavior: 'quit'
          }
        })
        this.deps.onSettingsUpdated?.(updated)
      }
      this.requestSafeQuit()
    }
  }

  requestSafeQuit(): void {
    this.isQuitting = true
    this.hiddenToTray = false
    this.destroyTray()
    this.deps.quitApp()
  }

  markQuitting(): void {
    this.isQuitting = true
    this.hiddenToTray = false
    this.destroyTray()
  }

  destroyTray(): void {
    if (!this.tray) return
    const instance = this.tray
    this.tray = null
    this.lastMenuTemplate = []
    try {
      instance.removeListener?.('click', this.onTrayActivate)
      instance.removeListener?.('double-click', this.onTrayActivate)
      if (!instance.isDestroyed?.()) {
        instance.destroy()
      }
    } catch {
      // Never throw during shutdown
    }
  }

  dispose(): void {
    this.markQuitting()
  }
}
