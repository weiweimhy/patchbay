import { sanitizeDesktopGuardSettings } from '@core/config/SettingsStore'
import type { DesktopGuardSettings } from '@shared/types'

export const START_HIDDEN_FLAG = '--start-hidden'

export interface LoginItemSettingsPayload {
  openAtLogin: boolean
  args?: string[]
}

export interface LoginItemServiceDeps {
  isPackaged: boolean
  platform: NodeJS.Platform
  setLoginItemSettings: (settings: LoginItemSettingsPayload) => void
  onError?: (err: unknown) => void
}

export interface LoginItemSyncResult {
  applied: boolean
  reason: 'applied' | 'unchanged' | 'dev-mode' | 'unsupported-platform' | 'error'
  openAtLogin: boolean
  args: string[]
}

export function hasStartHiddenFlag(argv: readonly string[]): boolean {
  return argv.some((arg) => arg.trim() === START_HIDDEN_FLAG)
}

export function shouldStartHiddenToTray(
  argv: readonly string[],
  rawDesktop?: Partial<DesktopGuardSettings> | null
): boolean {
  if (!hasStartHiddenFlag(argv)) return false
  const desktop = sanitizeDesktopGuardSettings(rawDesktop)
  return desktop.trayEnabled === true
}

/**
 * Manages OS login-item registration (`app.setLoginItemSettings`) with strict dev-mode isolation:
 * - Never writes registry/login-item entries when running unpackaged (`npm run dev`).
 * - Deduplicates identical updates so unrelated settings saves avoid redundant OS calls.
 */
export class LoginItemService {
  private lastAppliedKey: string | null = null

  constructor(private readonly deps: LoginItemServiceDeps) {}

  sync(rawDesktop?: Partial<DesktopGuardSettings> | null): LoginItemSyncResult {
    const desktop = sanitizeDesktopGuardSettings(rawDesktop)
    const openAtLogin = desktop.launchAtLogin === true
    const args =
      openAtLogin && desktop.trayEnabled && desktop.startHiddenToTray ? [START_HIDDEN_FLAG] : []

    if (!this.deps.isPackaged) {
      return { applied: false, reason: 'dev-mode', openAtLogin, args }
    }
    if (this.deps.platform !== 'win32' && this.deps.platform !== 'darwin') {
      return { applied: false, reason: 'unsupported-platform', openAtLogin, args }
    }

    const nextKey = `${openAtLogin ? '1' : '0'}:${args.join('|')}`
    if (this.lastAppliedKey === nextKey) {
      return { applied: false, reason: 'unchanged', openAtLogin, args }
    }

    try {
      this.deps.setLoginItemSettings({ openAtLogin, args })
      this.lastAppliedKey = nextKey
      return { applied: true, reason: 'applied', openAtLogin, args }
    } catch (err) {
      this.deps.onError?.(err)
      return { applied: false, reason: 'error', openAtLogin, args }
    }
  }
}
