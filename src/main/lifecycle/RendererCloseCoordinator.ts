import type {
  AppCloseGuardRequest,
  AppCloseGuardResponse
} from '@shared/ipc'

export type RendererCloseDecision = 'allow' | 'cancel'

export interface RendererCloseCoordinatorDeps {
  /** Sends a close-guard request to the live primary window. Returns false if unavailable. */
  sendCloseRequest: (request: AppCloseGuardRequest) => boolean
  /** Reveals and focuses the primary window when the renderer reports dirty drafts requiring a prompt. */
  revealPrimaryWindow: () => void
  /** Initial ACK timeout in ms before falling back to 'allow' if renderer is unresponsive/unloaded. */
  ackTimeoutMs?: number
}

interface PendingCloseGuard {
  requestId: string
  promise: Promise<RendererCloseDecision>
  resolve: (decision: RendererCloseDecision) => void
  ackTimer: ReturnType<typeof setTimeout> | null
  acknowledged: boolean
}

/**
 * Coordinates main-process close/quit confirmation with the primary Renderer window
 * so unsaved Quick Edit drafts can be saved or discarded asynchronously before window teardown.
 *
 * Uses a two-phase ACK handshake:
 * 1. Main sends `requestId` and starts a short `ackTimeoutMs` guard (default 2000ms).
 * 2. Renderer replies `'allow'` immediately when clean, OR replies `'reveal'` (ACK) when dirty
 *    so Main reveals/focuses the window and clears the short ACK timeout while the user decides.
 * 3. If the renderer is dead/unloaded or never ACKs within `ackTimeoutMs`, falls back to `'allow'`
 *    so application exit can never deadlock.
 */
export class RendererCloseCoordinator {
  private readonly ackTimeoutMs: number
  private seq = 0
  private pending: PendingCloseGuard | null = null
  private disposed = false

  constructor(private readonly deps: RendererCloseCoordinatorDeps) {
    this.ackTimeoutMs = Math.max(50, deps.ackTimeoutMs ?? 2000)
  }

  hasPendingRequest(): boolean {
    return this.pending !== null
  }

  confirmClose(): Promise<RendererCloseDecision> {
    if (this.disposed) {
      return Promise.resolve('allow')
    }
    if (this.pending) {
      return this.pending.promise
    }

    const requestId = `close-guard-${++this.seq}-${Date.now()}`
    let resolveFn!: (decision: RendererCloseDecision) => void
    const promise = new Promise<RendererCloseDecision>((resolve) => {
      resolveFn = resolve
    })

    const entry: PendingCloseGuard = {
      requestId,
      promise,
      resolve: resolveFn,
      ackTimer: null,
      acknowledged: false
    }
    this.pending = entry

    let sent = false
    try {
      sent = this.deps.sendCloseRequest({ requestId })
    } catch {
      sent = false
    }
    if (!sent) {
      this.settlePending('allow')
      return promise
    }

    entry.ackTimer = setTimeout(() => {
      if (this.pending === entry && !entry.acknowledged) {
        this.settlePending('allow')
      }
    }, this.ackTimeoutMs)
    entry.ackTimer.unref?.()

    return promise
  }

  handleRendererResponse(response: AppCloseGuardResponse | null | undefined): boolean {
    if (!response || typeof response.requestId !== 'string') return false
    const current = this.pending
    if (!current || current.requestId !== response.requestId) return false

    if (response.action === 'reveal') {
      current.acknowledged = true
      if (current.ackTimer !== null) {
        clearTimeout(current.ackTimer)
        current.ackTimer = null
      }
      try {
        this.deps.revealPrimaryWindow()
      } catch {
        // Ignore window reveal error; renderer may still complete or window-lost will settle
      }
      return true
    }

    if (response.action === 'allow' || response.action === 'cancel') {
      this.settlePending(response.action)
      return true
    }

    return false
  }

  handlePrimaryWindowLost(): void {
    this.settlePending('allow')
  }

  dispose(): void {
    this.disposed = true
    this.settlePending('allow')
  }

  private settlePending(decision: RendererCloseDecision): void {
    const current = this.pending
    if (!current) return
    this.pending = null
    if (current.ackTimer !== null) {
      clearTimeout(current.ackTimer)
      current.ackTimer = null
    }
    current.resolve(decision)
  }
}
