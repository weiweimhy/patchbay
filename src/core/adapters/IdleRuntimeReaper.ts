export const DEFAULT_IDLE_SESSION_TTL_MS = 10 * 60 * 1000
export const DEFAULT_MAX_IDLE_SESSIONS = 3
export const DEFAULT_MAX_GLOBAL_IDLE_SESSIONS = 3
export const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60 * 1000
export const DEFAULT_MAX_SESSION_TOMBSTONES = 512

/**
 * Bounds long-lived per-session tombstone/sequence Maps (e.g. closedGenerations, promptSeq)
 * by evicting the oldest inactive keys once size exceeds `maxEntries`, while never evicting
 * currently live/protected sessions.
 */
export function pruneInactiveMapEntries<T>(
  map: Map<string, T>,
  isProtected: (key: string) => boolean,
  maxEntries = DEFAULT_MAX_SESSION_TOMBSTONES
): number {
  if (map.size <= maxEntries) return 0
  let removed = 0
  for (const key of map.keys()) {
    if (map.size <= maxEntries) break
    if (isProtected(key)) continue
    map.delete(key)
    removed += 1
  }
  return removed
}

export interface SharedIdleRuntimePoolOptions {
  /** Maximum total idle CLI subprocesses kept warm across all registered adapters (LRU). < 0 or Infinity disables. */
  maxGlobalIdleSessions?: number
}

/**
 * Coordinates a shared global idle subprocess cap across multiple engine adapters
 * (e.g. Agy + Codex + WorkBuddy) so per-engine caps do not multiply resident CLI memory.
 */
export class SharedIdleRuntimePool {
  private readonly maxGlobalIdleSessions: number
  private readonly reapers = new Set<IdleRuntimeReaper>()
  private sweeping = false

  constructor(options: SharedIdleRuntimePoolOptions = {}) {
    const maxIdle = options.maxGlobalIdleSessions ?? DEFAULT_MAX_GLOBAL_IDLE_SESSIONS
    this.maxGlobalIdleSessions =
      Number.isFinite(maxIdle) && maxIdle >= 0 ? Math.floor(maxIdle) : Infinity
  }

  register(reaper: IdleRuntimeReaper): void {
    this.reapers.add(reaper)
  }

  unregister(reaper: IdleRuntimeReaper): void {
    this.reapers.delete(reaper)
  }

  /**
   * Sweeps unprotected idle sessions across all registered reapers in global LRU order
   * whenever the combined idle count exceeds maxGlobalIdleSessions.
   */
  sweepGlobal(preserve?: { reaper: IdleRuntimeReaper; sessionId: string }): Array<{
    reaper: IdleRuntimeReaper
    sessionId: string
  }> {
    if (this.sweeping || !Number.isFinite(this.maxGlobalIdleSessions)) return []
    this.sweeping = true
    try {
      const candidates: Array<{
        reaper: IdleRuntimeReaper
        sessionId: string
        lastActive: number
      }> = []
      for (const reaper of this.reapers) {
        for (const c of reaper.collectIdleCandidates()) {
          candidates.push({ reaper, sessionId: c.sessionId, lastActive: c.lastActive })
        }
      }
      const overflow = candidates.length - this.maxGlobalIdleSessions
      if (overflow <= 0) return []
      candidates.sort((a, b) => a.lastActive - b.lastActive)
      const evicted: Array<{ reaper: IdleRuntimeReaper; sessionId: string }> = []
      let evictedCount = 0
      for (const target of candidates) {
        if (evictedCount >= overflow) break
        if (preserve && target.reaper === preserve.reaper && target.sessionId === preserve.sessionId) {
          continue
        }
        if (target.reaper.evictSession(target.sessionId)) {
          evicted.push({ reaper: target.reaper, sessionId: target.sessionId })
          evictedCount += 1
        }
      }
      return evicted
    } finally {
      this.sweeping = false
    }
  }

  clear(): void {
    this.reapers.clear()
  }
}

export interface IdleRuntimeReaperOptions {
  /** Idle timeout in ms before an inactive session subprocess is evicted. <= 0 or Infinity disables TTL eviction. */
  idleTtlMs?: number
  /** Maximum number of idle session subprocesses kept warm (LRU). < 0 or Infinity disables LRU cap. */
  maxIdleSessions?: number
  /** Background sweep interval in ms for TTL expiration. */
  sweepIntervalMs?: number
  /** Clock provider for deterministic testing. */
  now?: () => number
  /** Optional cross-adapter pool enforcing a shared global idle subprocess cap. */
  sharedPool?: SharedIdleRuntimePool
  /** Lists all session IDs that currently hold a live runtime. */
  listSessionIds: () => Iterable<string>
  /** Returns true when a session must NOT be evicted (active turn, pending approval/question, starting). */
  isProtected: (sessionId: string) => boolean
  /** Eviction callback (typically adapter.closeSession). */
  onEvict: (sessionId: string) => void
}

/**
 * Bounded LRU + TTL reaper for per-session CLI subprocesses (agy acp / codex app-server / workbuddy acp).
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
    this.options.sharedPool?.register(this)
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
   * Collects currently live, unprotected idle sessions with their last-active timestamps.
   * Used both by local sweep and by SharedIdleRuntimePool for cross-adapter LRU eviction.
   */
  collectIdleCandidates(): Array<{ sessionId: string; lastActive: number }> {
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
    return idleCandidates
  }

  /**
   * Evicts a single unprotected session immediately (used by local and shared-pool sweeps).
   */
  evictSession(sessionId: string): boolean {
    if (this.stopped || this.options.isProtected(sessionId)) return false
    this.lastActiveAt.delete(sessionId)
    this.options.onEvict(sessionId)
    return true
  }

  /**
   * Sweeps both TTL-expired idle sessions and LRU overflow beyond maxIdleSessions,
   * then enforces the shared cross-adapter pool cap if attached.
   * When `preserveSessionId` is provided, that session is counted toward capacity
   * (so older idle sessions are evicted immediately) without evicting the preserved session itself.
   * Returns locally evicted session IDs in eviction order.
   */
  sweep(preserveSessionId?: string): string[] {
    if (this.stopped) return []
    const currentNow = this.now()
    const idleCandidates = this.collectIdleCandidates()
    const evicted: string[] = []

    if (idleCandidates.length > 0) {
      // Oldest idle first for deterministic TTL + LRU eviction.
      idleCandidates.sort((a, b) => a.lastActive - b.lastActive)

      const toEvict = new Set<string>()

      if (Number.isFinite(this.idleTtlMs)) {
        for (const candidate of idleCandidates) {
          if (preserveSessionId && candidate.sessionId === preserveSessionId) continue
          if (currentNow - candidate.lastActive >= this.idleTtlMs) {
            toEvict.add(candidate.sessionId)
          }
        }
      }

      if (Number.isFinite(this.maxIdleSessions)) {
        const remaining = idleCandidates.filter((c) => !toEvict.has(c.sessionId))
        const overflow = remaining.length - this.maxIdleSessions
        let added = 0
        for (const candidate of remaining) {
          if (added >= overflow) break
          if (preserveSessionId && candidate.sessionId === preserveSessionId) continue
          toEvict.add(candidate.sessionId)
          added += 1
        }
      }

      for (const sessionId of toEvict) {
        if (this.stopped) break
        if (this.evictSession(sessionId)) {
          evicted.push(sessionId)
        }
      }
    }

    if (!this.stopped) {
      this.options.sharedPool?.sweepGlobal(
        preserveSessionId ? { reaper: this, sessionId: preserveSessionId } : undefined
      )
    }

    return evicted
  }

  stop(): void {
    this.stopped = true
    this.options.sharedPool?.unregister(this)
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
