import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_DESKTOP_GUARD, sanitizeDesktopGuardSettings } from '@core/config/SettingsStore'
import {
  LoginItemService,
  START_HIDDEN_FLAG,
  hasStartHiddenFlag,
  shouldStartHiddenToTray
} from '../src/main/lifecycle/LoginItemService'
import { TrayAndCloseGuard, type TrayLike, type TrayMenuItemSpec } from '../src/main/lifecycle/TrayAndCloseGuard'
import type { PatchbaySettings } from '@shared/types'

function createFakeTray(): TrayLike & { lastTooltip: string; destroyed: boolean } {
  return {
    lastTooltip: '',
    destroyed: false,
    setToolTip(text: string) {
      this.lastTooltip = text
    },
    setContextMenu() {},
    on() {},
    isDestroyed() {
      return this.destroyed
    },
    destroy() {
      this.destroyed = true
    }
  }
}

describe('LoginItemService & --start-hidden startup guard (R1.3)', () => {
  it('sanitizes desktop launchAtLogin/startHiddenToTray and clamps startHiddenToTray when trayEnabled is false', () => {
    expect(sanitizeDesktopGuardSettings(undefined)).toMatchObject({
      trayEnabled: true,
      launchAtLogin: false,
      startHiddenToTray: false
    })

    expect(
      sanitizeDesktopGuardSettings({
        trayEnabled: true,
        launchAtLogin: true,
        startHiddenToTray: true
      })
    ).toMatchObject({
      trayEnabled: true,
      launchAtLogin: true,
      startHiddenToTray: true
    })

    expect(
      sanitizeDesktopGuardSettings({
        trayEnabled: false,
        launchAtLogin: true,
        startHiddenToTray: true
      })
    ).toMatchObject({
      trayEnabled: false,
      launchAtLogin: true,
      startHiddenToTray: false
    })
  })

  it('never writes OS login items in dev mode (isPackaged=false)', () => {
    const setLoginItemSettings = vi.fn()
    const svc = new LoginItemService({
      isPackaged: false,
      platform: 'win32',
      setLoginItemSettings
    })

    const res = svc.sync({
      ...DEFAULT_DESKTOP_GUARD,
      launchAtLogin: true,
      startHiddenToTray: true
    })
    expect(res).toMatchObject({
      applied: false,
      reason: 'dev-mode',
      openAtLogin: true,
      args: [START_HIDDEN_FLAG]
    })
    expect(setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('applies and deduplicates OS login-item writes in packaged Windows builds', () => {
    const setLoginItemSettings = vi.fn()
    const svc = new LoginItemService({
      isPackaged: true,
      platform: 'win32',
      setLoginItemSettings
    })

    const first = svc.sync({
      ...DEFAULT_DESKTOP_GUARD,
      trayEnabled: true,
      launchAtLogin: true,
      startHiddenToTray: true
    })
    expect(first).toEqual({
      applied: true,
      reason: 'applied',
      openAtLogin: true,
      args: [START_HIDDEN_FLAG]
    })
    expect(setLoginItemSettings).toHaveBeenCalledTimes(1)
    expect(setLoginItemSettings).toHaveBeenLastCalledWith({
      openAtLogin: true,
      args: [START_HIDDEN_FLAG]
    })

    // Identical settings should not trigger duplicate OS calls
    const duplicate = svc.sync({
      ...DEFAULT_DESKTOP_GUARD,
      trayEnabled: true,
      launchAtLogin: true,
      startHiddenToTray: true
    })
    expect(duplicate.reason).toBe('unchanged')
    expect(setLoginItemSettings).toHaveBeenCalledTimes(1)

    // Turning off tray strips --start-hidden while keeping openAtLogin
    const noHidden = svc.sync({
      ...DEFAULT_DESKTOP_GUARD,
      trayEnabled: false,
      launchAtLogin: true,
      startHiddenToTray: true
    })
    expect(noHidden).toEqual({
      applied: true,
      reason: 'applied',
      openAtLogin: true,
      args: []
    })
    expect(setLoginItemSettings).toHaveBeenCalledTimes(2)
    expect(setLoginItemSettings).toHaveBeenLastCalledWith({
      openAtLogin: true,
      args: []
    })
  })

  it('recognizes --start-hidden only when trayEnabled is true', () => {
    expect(hasStartHiddenFlag(['Patchbay.exe', '--start-hidden'])).toBe(true)
    expect(hasStartHiddenFlag(['Patchbay.exe'])).toBe(false)
    expect(
      shouldStartHiddenToTray(['Patchbay.exe', '--start-hidden'], { trayEnabled: true })
    ).toBe(true)
    expect(
      shouldStartHiddenToTray(['Patchbay.exe', '--start-hidden'], { trayEnabled: false })
    ).toBe(false)
  })

  it('falls back to showing the main window if tray creation fails during --start-hidden', () => {
    const showMainWindow = vi.fn()
    const settings = {
      desktop: { ...DEFAULT_DESKTOP_GUARD, trayEnabled: true, launchAtLogin: true, startHiddenToTray: true },
      remoteGateway: { enabled: true, keepAwakeWhileRunning: false }
    } as unknown as PatchbaySettings

    const brokenGuard = new TrayAndCloseGuard({
      hasActiveTasks: () => false,
      getSettings: () => settings,
      updateSettings: () => settings,
      showClosePrompt: async () => ({ action: 'quit', remember: false }),
      hideMainWindow: vi.fn(),
      showMainWindow,
      quitApp: vi.fn(),
      createTray: () => null
    })

    expect(brokenGuard.markStartedHiddenToTray()).toBe(false)
    expect(showMainWindow).toHaveBeenCalledTimes(1)
  })

  it('displays sanitized gateway status and active connections in tray menu and tooltip', () => {
    const fakeTray = createFakeTray()
    let lastMenu: TrayMenuItemSpec[] = []
    const settings = {
      desktop: { ...DEFAULT_DESKTOP_GUARD, trayEnabled: true },
      remoteGateway: { enabled: true, keepAwakeWhileRunning: false }
    } as unknown as PatchbaySettings

    const guard = new TrayAndCloseGuard({
      hasActiveTasks: () => false,
      getSettings: () => settings,
      updateSettings: () => settings,
      showClosePrompt: async () => ({ action: 'quit', remember: false }),
      hideMainWindow: vi.fn(),
      showMainWindow: vi.fn(),
      quitApp: vi.fn(),
      createTray: () => fakeTray,
      buildContextMenu: (template) => {
        lastMenu = template
        return template
      },
      isGatewayRunning: () => true,
      getGatewayActiveConnections: () => 2
    })

    expect(guard.markStartedHiddenToTray()).toBe(true)
    expect(fakeTray.lastTooltip).toContain('网关在线(2)')
    const gwItem = lastMenu.find((item) => item.id === 'gateway-status')
    expect(gwItem?.label).toBe('远程网关：监听中（2 台在线）')
  })
})
