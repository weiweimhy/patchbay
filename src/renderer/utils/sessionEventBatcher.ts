import type { EventEnvelope } from '@shared/events'

interface BrowserAnimationGlobals {
  requestAnimationFrame?: (cb: () => void) => number
  cancelAnimationFrame?: (id: number) => void
  document?: { hidden?: boolean }
}

function getBrowserAnimationGlobals(): BrowserAnimationGlobals {
  return globalThis as unknown as BrowserAnimationGlobals
}

export const DEFAULT_BACKGROUND_FLUSH_MS = 250
export const DEFAULT_ACTIVE_FALLBACK_MS = 16
/**
 * Maximum host-timestamp span (ms) over which consecutive text/thinking deltas are coalesced
 * into a single envelope. Foreground 60fps frames (~16ms) still coalesce into 1 envelope, while
 * 250ms background batches or hidden-tab throttling keep accurate timestamps for TTFT & speed charts.
 */
export const MAX_DELTA_COALESCE_SPAN_MS = 80

export interface SessionEventBatcherOptions {
  /** Returns true if the session is currently visible in the UI (main chat or open side drawer). */
  isSessionVisible: (sessionId: string) => boolean
  /** Dispatches a coalesced batch of envelopes into the store in a single update. */
  onFlush: (envelopes: EventEnvelope[]) => void
  /** Delay for coalescing background (non-visible) session delta events. Defaults to 250ms. */
  backgroundFlushMs?: number
  /** Fallback timer delay when requestAnimationFrame is unavailable. Defaults to 16ms. */
  activeFallbackMs?: number
}

function isBatchableEvent(envelope: EventEnvelope): boolean {
  const t = envelope.event.type
  return (
    t === 'text.delta' ||
    t === 'thinking.delta' ||
    t === 'tool.call' ||
    t === 'usage.updated' ||
    t === 'focus.updated' ||
    t === 'steps.updated'
  )
}

function pushCoalescedDelta(bucket: EventEnvelope[], incoming: EventEnvelope): void {
  const prev = bucket[bucket.length - 1]
  if (prev && prev.sessionId === incoming.sessionId) {
    if (
      prev.event.type === incoming.event.type &&
      (prev.event.type === 'text.delta' || prev.event.type === 'thinking.delta') &&
      (incoming.event.type === 'text.delta' || incoming.event.type === 'thinking.delta')
    ) {
      const spanMs =
        typeof incoming.timestamp === 'number' &&
        typeof prev.timestamp === 'number' &&
        Number.isFinite(incoming.timestamp) &&
        Number.isFinite(prev.timestamp)
          ? Math.abs(incoming.timestamp - prev.timestamp)
          : 0
      if (spanMs <= MAX_DELTA_COALESCE_SPAN_MS) {
        bucket[bucket.length - 1] = {
          ...incoming,
          event: {
            type: incoming.event.type,
            text: prev.event.text + incoming.event.text
          }
        }
        return
      }
    }
    if (
      prev.event.type === incoming.event.type &&
      (prev.event.type === 'usage.updated' ||
        prev.event.type === 'focus.updated' ||
        prev.event.type === 'steps.updated')
    ) {
      bucket[bucket.length - 1] = incoming
      return
    }
    if (
      prev.event.type === 'tool.call' &&
      incoming.event.type === 'tool.call' &&
      prev.event.callId === incoming.event.callId &&
      prev.event.status === 'running'
    ) {
      bucket[bucket.length - 1] = incoming
      return
    }
  }
  bucket.push(incoming)
}

/**
 * Coalesces high-frequency streaming text/thinking deltas before committing to Zustand/React:
 * - Visible sessions flush at most once per animation frame (rAF) so 60fps UI stays responsive.
 * - Background (non-visible) sessions coalesce over a wider window (250ms) so multi-session
 *   concurrency never starves the foreground renderer thread.
 * - Non-delta control/state events flush any pending deltas for that session immediately in-order.
 */
export class SessionEventBatcher {
  private readonly pendingActive = new Map<string, EventEnvelope[]>()
  private readonly pendingBackground = new Map<string, EventEnvelope[]>()
  private activeRafId: number | null = null
  private activeTimer: ReturnType<typeof setTimeout> | null = null
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  private readonly backgroundFlushMs: number
  private readonly activeFallbackMs: number

  constructor(private readonly options: SessionEventBatcherOptions) {
    this.backgroundFlushMs = Math.max(16, options.backgroundFlushMs ?? DEFAULT_BACKGROUND_FLUSH_MS)
    this.activeFallbackMs = Math.max(4, options.activeFallbackMs ?? DEFAULT_ACTIVE_FALLBACK_MS)
  }

  enqueue(envelope: EventEnvelope): void {
    if (this.disposed) return

    if (!isBatchableEvent(envelope)) {
      const prior = this.takePendingForSession(envelope.sessionId)
      if (prior.length > 0) {
        prior.push(envelope)
        this.options.onFlush(prior)
      } else {
        this.options.onFlush([envelope])
      }
      return
    }

    const visible = this.options.isSessionVisible(envelope.sessionId)
    if (visible) {
      // If this session had buffered background deltas, promote them first to preserve seq order.
      const bg = this.pendingBackground.get(envelope.sessionId)
      let bucket = this.pendingActive.get(envelope.sessionId)
      if (!bucket) {
        bucket = bg ? [...bg] : []
        this.pendingActive.set(envelope.sessionId, bucket)
      } else if (bg && bg.length > 0) {
        for (const item of bg) pushCoalescedDelta(bucket, item)
      }
      if (bg) this.pendingBackground.delete(envelope.sessionId)

      pushCoalescedDelta(bucket, envelope)
      this.scheduleActiveFlush()
    } else {
      let bucket = this.pendingBackground.get(envelope.sessionId)
      if (!bucket) {
        bucket = []
        this.pendingBackground.set(envelope.sessionId, bucket)
      }
      pushCoalescedDelta(bucket, envelope)
      this.scheduleBackgroundFlush()
    }
  }

  /** Immediately flushes any buffered deltas for a specific session (e.g. when switching to it). */
  flushSession(sessionId: string): void {
    if (this.disposed || !sessionId) return
    const batch = this.takePendingForSession(sessionId)
    if (batch.length > 0) {
      this.options.onFlush(batch)
    }
  }

  flushActive(): void {
    this.clearActiveSchedule()
    if (this.disposed || this.pendingActive.size === 0) return
    const batch: EventEnvelope[] = []
    for (const bucket of this.pendingActive.values()) {
      for (const env of bucket) batch.push(env)
    }
    this.pendingActive.clear()
    if (batch.length > 0) {
      this.options.onFlush(batch)
    }
  }

  flushBackground(): void {
    this.clearBackgroundSchedule()
    if (this.disposed || this.pendingBackground.size === 0) return
    const batch: EventEnvelope[] = []
    for (const bucket of this.pendingBackground.values()) {
      for (const env of bucket) batch.push(env)
    }
    this.pendingBackground.clear()
    if (batch.length > 0) {
      this.options.onFlush(batch)
    }
  }

  flushAll(): void {
    this.clearActiveSchedule()
    this.clearBackgroundSchedule()
    if (this.disposed) return
    const batch: EventEnvelope[] = []
    for (const bucket of this.pendingActive.values()) {
      for (const env of bucket) batch.push(env)
    }
    this.pendingActive.clear()
    for (const bucket of this.pendingBackground.values()) {
      for (const env of bucket) batch.push(env)
    }
    this.pendingBackground.clear()
    if (batch.length > 0) {
      this.options.onFlush(batch)
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearActiveSchedule()
    this.clearBackgroundSchedule()
    this.pendingActive.clear()
    this.pendingBackground.clear()
  }

  private takePendingForSession(sessionId: string): EventEnvelope[] {
    const out: EventEnvelope[] = []
    const active = this.pendingActive.get(sessionId)
    if (active) {
      this.pendingActive.delete(sessionId)
      for (const item of active) out.push(item)
    }
    const bg = this.pendingBackground.get(sessionId)
    if (bg) {
      this.pendingBackground.delete(sessionId)
      for (const item of bg) pushCoalescedDelta(out, item)
    }
    if (this.pendingActive.size === 0) this.clearActiveSchedule()
    if (this.pendingBackground.size === 0) this.clearBackgroundSchedule()
    return out
  }

  private scheduleActiveFlush(): void {
    if (this.disposed || this.activeRafId !== null || this.activeTimer !== null) return
    const globals = getBrowserAnimationGlobals()
    if (
      typeof globals.requestAnimationFrame === 'function' &&
      !globals.document?.hidden
    ) {
      this.activeRafId = globals.requestAnimationFrame(() => {
        this.activeRafId = null
        this.flushActive()
      })
      return
    }
    this.activeTimer = setTimeout(() => {
      this.activeTimer = null
      this.flushActive()
    }, this.activeFallbackMs)
  }

  private scheduleBackgroundFlush(): void {
    if (this.disposed || this.backgroundTimer !== null) return
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = null
      this.flushBackground()
    }, this.backgroundFlushMs)
  }

  private clearActiveSchedule(): void {
    if (this.activeRafId !== null) {
      const globals = getBrowserAnimationGlobals()
      if (typeof globals.cancelAnimationFrame === 'function') {
        globals.cancelAnimationFrame(this.activeRafId)
      }
      this.activeRafId = null
    }
    if (this.activeTimer !== null) {
      clearTimeout(this.activeTimer)
      this.activeTimer = null
    }
  }

  private clearBackgroundSchedule(): void {
    if (this.backgroundTimer !== null) {
      clearTimeout(this.backgroundTimer)
      this.backgroundTimer = null
    }
  }
}
