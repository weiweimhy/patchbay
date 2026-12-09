import type { PatchbaySettings } from '@shared/types'

export type PowerSaveBlockerMode = 'prevent-app-suspension' | 'prevent-display-sleep'

export interface PowerSaveBlockerLike {
  start(type: PowerSaveBlockerMode): number
  stop(id: number): void
  isStarted?(id: number): boolean
}

export interface PowerAwakeGuardDeps {
  blocker: PowerSaveBlockerLike
  getSettings: () => PatchbaySettings
  isGatewayRunning: () => boolean
  onStateChanged?: (active: boolean) => void
}

/**
 * Main-process-only host keep-awake guard bound to BOTH:
 * 1) `settings.remoteGateway.keepAwakeWhileRunning === true`
 * 2) Actual running state of `LocalGatewayServer` (`isGatewayRunning() === true`)
 *
 * Uses `prevent-app-suspension` so the system stays reachable for remote devices
 * while still allowing the display to turn off. Strictly isolated under `src/main/`
 * (Invariant #10: zero Electron imports in `src/core/`).
 */
export class PowerAwakeGuard {
  private blockerId: number | null = null
  private disposed = false

  constructor(private readonly deps: PowerAwakeGuardDeps) {}

  getBlockerId(): number | null {
    return this.blockerId
  }

  isActive(): boolean {
    if (this.blockerId === null) return false
    if (typeof this.deps.blocker.isStarted === 'function') {
      try {
        return this.deps.blocker.isStarted(this.blockerId)
      } catch {
        return false
      }
    }
    return true
  }

  sync(): boolean {
    const shouldBeActive =
      !this.disposed &&
      this.deps.isGatewayRunning() &&
      this.deps.getSettings().remoteGateway?.keepAwakeWhileRunning === true

    if (shouldBeActive) {
      if (this.isActive()) {
        return true
      }
      // Clean up any stale blocker ID if OS/Electron already stopped it externally
      this.blockerId = null
      try {
        const id = this.deps.blocker.start('prevent-app-suspension')
        this.blockerId = id
        this.deps.onStateChanged?.(true)
        return true
      } catch {
        this.blockerId = null
        return false
      }
    }

    if (this.blockerId !== null) {
      this.stopActiveBlocker()
      this.deps.onStateChanged?.(false)
    }
    return false
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.blockerId !== null) {
      this.stopActiveBlocker()
      this.deps.onStateChanged?.(false)
    }
  }

  private stopActiveBlocker(): void {
    const id = this.blockerId
    this.blockerId = null
    if (id === null) return
    try {
      const stillStarted =
        typeof this.deps.blocker.isStarted === 'function'
          ? this.deps.blocker.isStarted(id)
          : true
      if (stillStarted) {
        this.deps.blocker.stop(id)
      }
    } catch {
      // Never throw during lifecycle teardown
    }
  }
}
