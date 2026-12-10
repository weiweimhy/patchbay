export const DEFAULT_IDLE_SESSION_TTL_MS = 10 * 60 * 1000
export const DEFAULT_MAX_IDLE_SESSIONS = 3
export const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60 * 1000

export interface IdleRuntimeReaperOptions {
  /** Idle timeout in ms before an inactive session subprocess is evicted. <= 0 or Infinity disables TTL eviction. */
  idleTtlMs?: number
  /** Maximum number of idle session subprocesses kept warm (LRU). < 0 or Infinity disables LRU cap. */
  maxIdleSessions?: number
  /** Background sweep interval in ms for TTL expiration. */
  sweepIntervalMs?: number
  /** Clock provider for deterministic testing. */
  now?: () => number
  /** Lists all session IDs that currently hold a live runtime. */
  listSessionIds: () => Iterable<string>
  /** Returns true when a session must NOT be evicted (active turn, pending approval/question, starting). */
  isProtected: (sessionId: string) => boolean
  /** Eviction callback (typically adapter.closeSession). */
  onEvict: (sessionId: string) => void
}

/**
 * Bounded LRU + TTL reaper for per-session CLI subprocesses (agy acp / codex app-server).
 * Keeps active/pending sessions untouched while preventing dozens of idle subprocesses from accumulating.
 */
export class IdleRuntimeReaper {
  private readonly lastActiveAt = new Map<string, number>()
  private readonly idleTtlMs: number
  private readonly maxIdleSessions: number
  private readonly sweepIntervalMs: number
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(private readonly options: IdleRuntimeReaperOptions) {
    const ttl = options.idleTtlMs ?? DEFAULT_IDLE_SESSION_TTL_MS
    this.idleTtlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : Infinity

    const maxIdle = options.maxIdleSessions ?? DEFAULT_MAX_IDLE_SESSIONS
    this.maxIdleSessions = Number.isFinite(maxIdle) && maxIdle >= 0 ? Math.floor(maxIdle) : Infinity

    const interval = options.sweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS
    this.sweepIntervalMs =
      Number.isFinite(interval) && interval > 0 ? Math.max(50, Math.floor(interval)) : DEFAULT_IDLE_SWEEP_INTERVAL_MS

    this.now = options.now ?? (() => Date.now())
  }

  touch(sessionId: string): void {
    if (this.stopped) return
    this.lastActiveAt.set(sessionId, this.now())
    this.ensureTimer()
  }

  delete(sessionId: string): void {
    this.lastActiveAt.delete(sessionId)
    if (this.lastActiveAt.size === 0) {
      this.clearTimer()
    }
  }

  /**
   * Sweeps both TTL-expired idle sessions and LRU overflow beyond maxIdleSessions.
   * Returns evicted session IDs in eviction order.
   */
  sweep(): string[] {
    if (this.stopped) return []
    const currentNow = this.now()
    const liveIds = new Set<string>(this.options.listSessionIds())

    // Prune stale timestamps for sessions that already exited.
    for (const sid of this.lastActiveAt.keys()) {
      if (!liveIds.has(sid)) {
        this.lastActiveAt.delete(sid)
      }
    }

    if (liveIds.size === 0) {
      this.clearTimer()
      return []
    }

    const idleCandidates: Array<{ sessionId: string; lastActive: number }> = []
    for (const sessionId of liveIds) {
      if (this.options.isProtected(sessionId)) continue
      let ts = this.lastActiveAt.get(sessionId)
      if (ts === undefined) {
        ts = currentNow
        this.lastActiveAt.set(sessionId, ts)
      }
      idleCandidates.push({ sessionId, lastActive: ts })
    }

    if (idleCandidates.length === 0) return []

    // Oldest idle first for deterministic TTL + LRU eviction.
    idleCandidates.sort((a, b) => a.lastActive - b.lastActive)

    const toEvict = new Set<string>()

    if (Number.isFinite(this.idleTtlMs)) {
      for (const candidate of idleCandidates) {
        if (currentNow - candidate.lastActive >= this.idleTtlMs) {
          toEvict.add(candidate.sessionId)
        }
      }
    }

    if (Number.isFinite(this.maxIdleSessions)) {
      const remaining = idleCandidates.filter((c) => !toEvict.has(c.sessionId))
      const overflow = remaining.length - this.maxIdleSessions
      for (let i = 0; i < overflow; i += 1) {
        toEvict.add(remaining[i].sessionId)
      }
    }

    const evicted: string[] = []
    for (const sessionId of toEvict) {
      if (this.stopped) break
      if (this.options.isProtected(sessionId)) continue
      this.lastActiveAt.delete(sessionId)
      evicted.push(sessionId)
      this.options.onEvict(sessionId)
    }

    return evicted
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
    this.lastActiveAt.clear()
  }

  private ensureTimer(): void {
    if (this.stopped || this.timer !== null || !Number.isFinite(this.idleTtlMs)) return
    this.timer = setInterval(() => {
      this.sweep()
    }, this.sweepIntervalMs)
    if (typeof this.timer.unref === 'function') {
      this.timer.unref()
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
