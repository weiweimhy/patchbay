import { hasBillableUsage, type UnifiedUsage, type UsageCompleteness } from '@shared/events'
import { asRecordOrNull, toNum } from '@shared/runtimeGuards'
import type { ThreadTokenUsageUpdatedNotification } from './generated/v2/ThreadTokenUsageUpdatedNotification'

export interface CodexTokenVector {
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  totalTokens: number
}

const ZERO_VECTOR: CodexTokenVector = {
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0
}

const MAX_SETTLED_TURN_IDS = 128

function toSafeNonNegInt(raw: unknown): number {
  const n = toNum(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor(Math.min(n, Number.MAX_SAFE_INTEGER))
}

function parseTokenVector(raw: unknown): CodexTokenVector | null {
  const rec = asRecordOrNull(raw)
  if (!rec) return null
  const inputTokens = toSafeNonNegInt(rec.inputTokens)
  const outputTokens = toSafeNonNegInt(rec.outputTokens)
  const cachedReadTokens = toSafeNonNegInt(rec.cachedInputTokens)
  const cachedWriteTokens = toSafeNonNegInt(rec.cacheWriteInputTokens)
  const reasoningTokens = toSafeNonNegInt(rec.reasoningOutputTokens)
  const rawTotal = toSafeNonNegInt(rec.totalTokens)
  const hasAnyKey =
    'inputTokens' in rec ||
    'outputTokens' in rec ||
    'cachedInputTokens' in rec ||
    'cacheWriteInputTokens' in rec ||
    'reasoningOutputTokens' in rec ||
    'totalTokens' in rec
  if (!hasAnyKey) return null
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens: rawTotal
  }
}

/**
 * Detects Codex v0.174.0 `context-window-exceeded` synthetic overwrite where `totalTokens`
 * is replaced by a scalar context window size while every component column is zeroed out.
 */
function isSyntheticContextWindowOverwrite(v: CodexTokenVector): boolean {
  return (
    v.totalTokens > 0 &&
    v.inputTokens === 0 &&
    v.outputTokens === 0 &&
    v.cachedReadTokens === 0 &&
    v.cachedWriteTokens === 0 &&
    v.reasoningTokens === 0
  )
}

function hasPositiveComponents(v: CodexTokenVector): boolean {
  return (
    v.inputTokens > 0 ||
    v.outputTokens > 0 ||
    v.cachedReadTokens > 0 ||
    v.cachedWriteTokens > 0 ||
    v.reasoningTokens > 0
  )
}

function vectorsEqual(a: CodexTokenVector, b: CodexTokenVector): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cachedReadTokens === b.cachedReadTokens &&
    a.cachedWriteTokens === b.cachedWriteTokens &&
    a.reasoningTokens === b.reasoningTokens &&
    a.totalTokens === b.totalTokens
  )
}

function isMonotonicNonDecreasing(next: CodexTokenVector, prev: CodexTokenVector): boolean {
  return (
    next.inputTokens >= prev.inputTokens &&
    next.outputTokens >= prev.outputTokens &&
    next.cachedReadTokens >= prev.cachedReadTokens &&
    next.cachedWriteTokens >= prev.cachedWriteTokens &&
    next.reasoningTokens >= prev.reasoningTokens &&
    next.totalTokens >= prev.totalTokens
  )
}

function subtractVector(next: CodexTokenVector, prev: CodexTokenVector): CodexTokenVector {
  const inputTokens = Math.max(0, next.inputTokens - prev.inputTokens)
  const outputTokens = Math.max(0, next.outputTokens - prev.outputTokens)
  const cachedReadTokens = Math.max(0, next.cachedReadTokens - prev.cachedReadTokens)
  const cachedWriteTokens = Math.max(0, next.cachedWriteTokens - prev.cachedWriteTokens)
  const reasoningTokens = Math.max(0, next.reasoningTokens - prev.reasoningTokens)
  const rawTotalDelta = Math.max(0, next.totalTokens - prev.totalTokens)
  const totalTokens = rawTotalDelta > 0 ? Math.max(rawTotalDelta, inputTokens + outputTokens) : inputTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens
  }
}

function addVector(a: CodexTokenVector, b: CodexTokenVector): CodexTokenVector {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedReadTokens: a.cachedReadTokens + b.cachedReadTokens,
    cachedWriteTokens: a.cachedWriteTokens + b.cachedWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    totalTokens: a.totalTokens + b.totalTokens
  }
}

function downgradeCompleteness(
  current: UsageCompleteness,
  next: UsageCompleteness
): UsageCompleteness {
  if (current === 'partial' || next === 'partial') return 'partial'
  if (current === 'lower-bound' || next === 'lower-bound') return 'lower-bound'
  return 'exact'
}

interface TurnAccumState {
  acc: CodexTokenVector
  completeness: UsageCompleteness
  contextUsed?: number
  contextWindow?: number
}

/**
 * Epoch-aware, turn-attributed Codex `thread/tokenUsage/updated` accumulator.
 *
 * Why this exists:
 * - Codex `tokenUsage.last` reports only the single latest LLM request (dropping N-1 prior tool-loop
 *   calls if overwritten per notification).
 * - Codex `tokenUsage.total` reports cumulative thread totals, which:
 *   1) do NOT reset across turns in the same thread,
 *   2) replay historical totals on `thread/resume` / `thread/fork`,
 *   3) repeat identical vectors on quota/metadata refreshes,
 *   4) get overwritten with a scalar `{ totalTokens: windowSize, inputTokens: 0, ... }` on
 *      `context-window-exceeded` in codex v0.174.0, and
 *   5) advance during standalone `thread/compact/start`.
 *
 * This tracker computes exact per-turn cumulative billing via monotonic `total` deltas anchored to
 * a trusted thread baseline, while keeping `contextUsed` strictly bound to `last.totalTokens`.
 */
export class CodexThreadUsageTracker {
  private baseline: CodexTokenVector | null
  private epoch = 0
  private turnInFlight = false
  private activeTurnId: string | null = null
  private compacting = false
  private compactAcc: TurnAccumState | null = null
  private latestContextUsed?: number
  private latestContextWindow?: number
  private readonly turnAccumByTurnId = new Map<string, TurnAccumState>()
  private readonly settledTurnIds = new Set<string>()
  private readonly settledOrder: string[] = []

  constructor(
    private readonly threadId: string,
    isResumed: boolean
  ) {
    // Only a freshly created thread starts from a trusted zero baseline.
    // Resumed/forked threads MUST wait for a replay or first-packet anchor so prior history
    // is never absorbed into the first new turn.
    this.baseline = isResumed ? null : { ...ZERO_VECTOR }
  }

  getEpoch(): number {
    return this.epoch
  }

  onTurnStarting(): void {
    this.turnInFlight = true
  }

  onTurnStarted(turnId: string): void {
    const clean = turnId.trim()
    this.turnInFlight = true
    if (!clean) return
    this.activeTurnId = clean
    if (!this.turnAccumByTurnId.has(clean)) {
      this.turnAccumByTurnId.set(clean, {
        acc: { ...ZERO_VECTOR },
        completeness: 'exact',
        contextUsed: this.latestContextUsed,
        contextWindow: this.latestContextWindow
      })
    }
  }

  onTurnEndedWithoutCompletion(): void {
    if (this.activeTurnId) {
      this.markSettled(this.activeTurnId)
      this.turnAccumByTurnId.delete(this.activeTurnId)
    }
    this.activeTurnId = null
    this.turnInFlight = false
  }

  onCompactStarted(): void {
    this.compacting = true
    this.compactAcc = {
      acc: { ...ZERO_VECTOR },
      completeness: 'exact',
      contextUsed: this.latestContextUsed,
      contextWindow: this.latestContextWindow
    }
  }

  onCompactFinished(): UnifiedUsage | undefined {
    this.compacting = false
    const state = this.compactAcc
    this.compactAcc = null
    if (!state || !hasPositiveComponents(state.acc)) return undefined
    return this.buildBillableUsage(state, undefined, 'compact')
  }

  onTokenUsageUpdated(notif: ThreadTokenUsageUpdatedNotification): UnifiedUsage | undefined {
    if (notif?.threadId && notif.threadId !== this.threadId) {
      return undefined
    }
    const tokenUsage = notif?.tokenUsage
    if (!tokenUsage) return undefined

    const lastVec = parseTokenVector(tokenUsage.last)
    const totalVec = parseTokenVector(tokenUsage.total)
    const rawWindow = tokenUsage.modelContextWindow
    if (typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0) {
      this.latestContextWindow = Math.floor(rawWindow)
    }

    // Context window occupancy MUST come from `last.totalTokens` (single request footprint),
    // NEVER from cumulative `total.totalTokens`. Allow explicit 0 to clear stale occupancy.
    let hasContextUpdate = false
    if (lastVec && 'totalTokens' in (asRecordOrNull(tokenUsage.last) ?? {})) {
      this.latestContextUsed = lastVec.totalTokens
      hasContextUpdate = true
    } else if (totalVec && isSyntheticContextWindowOverwrite(totalVec)) {
      this.latestContextUsed = totalVec.totalTokens
      hasContextUpdate = true
    }

    const notifTurnId = typeof notif.turnId === 'string' && notif.turnId.trim() ? notif.turnId.trim() : ''

    // 1) Synthetic context-window-exceeded overwrite: start a new epoch, preserve prior confirmed usage,
    //    never bill the scalar jump.
    if (totalVec && isSyntheticContextWindowOverwrite(totalVec)) {
      this.epoch += 1
      this.baseline = null
      const targetTurn = this.resolveActiveState(notifTurnId)
      if (targetTurn) {
        targetTurn.completeness = downgradeCompleteness(targetTurn.completeness, 'partial')
        targetTurn.contextUsed = this.latestContextUsed
        targetTurn.contextWindow = this.latestContextWindow
      }
      return this.buildContextOnlyUsage(notifTurnId || this.activeTurnId || undefined)
    }

    // 2) Settled / historical replay notification: advance baseline if appropriate, never bill.
    if (notifTurnId && this.settledTurnIds.has(notifTurnId)) {
      if (totalVec && (this.baseline === null || isMonotonicNonDecreasing(totalVec, this.baseline))) {
        this.baseline = { ...totalVec }
      }
      return hasContextUpdate ? this.buildContextOnlyUsage() : undefined
    }

    // 3) Idle thread (no user turn in flight and not compacting):
    //    This covers `thread/resume` / `thread/fork` replays (even when carrying a historical turnId)
    //    and late post-completion notifications. Establish/advance baseline anchor ONLY; never bill.
    if (!this.turnInFlight && !this.compacting) {
      if (notifTurnId) {
        this.markSettled(notifTurnId)
      }
      if (totalVec && (this.baseline === null || isMonotonicNonDecreasing(totalVec, this.baseline))) {
        this.baseline = { ...totalVec }
      }
      return hasContextUpdate || this.latestContextWindow !== undefined
        ? this.buildContextOnlyUsage()
        : undefined
    }

    const isStandaloneCompact = this.compacting && !this.turnInFlight
    const targetTurnId = isStandaloneCompact ? undefined : notifTurnId || this.activeTurnId || undefined
    if (!isStandaloneCompact && !targetTurnId) {
      if (totalVec && (this.baseline === null || isMonotonicNonDecreasing(totalVec, this.baseline))) {
        this.baseline = { ...totalVec }
      }
      return hasContextUpdate ? this.buildContextOnlyUsage() : undefined
    }

    const state = isStandaloneCompact
      ? (this.compactAcc ??= {
          acc: { ...ZERO_VECTOR },
          completeness: 'exact'
        })
      : this.getOrCreateTurnState(targetTurnId!)

    state.contextUsed = this.latestContextUsed
    state.contextWindow = this.latestContextWindow

    // 4) Malformed packet missing `total`: cannot safely distinguish retries from new calls.
    if (!totalVec) {
      state.completeness = downgradeCompleteness(state.completeness, 'partial')
      return hasPositiveComponents(state.acc)
        ? this.buildBillableUsage(state, targetTurnId, isStandaloneCompact ? 'compact' : 'turn')
        : hasContextUpdate
          ? this.buildContextOnlyUsage(targetTurnId)
          : undefined
    }

    // 5) Baseline already established: compute monotonic delta or detect genuine reset.
    if (this.baseline !== null) {
      if (vectorsEqual(totalVec, this.baseline)) {
        // Duplicate notification (e.g. rate-limit / metadata refresh): no-op for billing.
        return hasContextUpdate ? this.buildContextOnlyUsage(targetTurnId) : undefined
      }

      if (isMonotonicNonDecreasing(totalVec, this.baseline)) {
        const delta = subtractVector(totalVec, this.baseline)
        this.baseline = { ...totalVec }
        if (hasPositiveComponents(delta)) {
          state.acc = addVector(state.acc, delta)
          return this.buildBillableUsage(state, targetTurnId, isStandaloneCompact ? 'compact' : 'turn')
        }
        return hasContextUpdate ? this.buildContextOnlyUsage(targetTurnId) : undefined
      }

      // Genuine reset / regression: open new epoch, keep already-confirmed usage in `state.acc`,
      // and only bill `lastVec` if it proves `totalVec` equals the first fresh request of the new epoch.
      this.epoch += 1
      this.baseline = { ...totalVec }
      state.completeness = downgradeCompleteness(state.completeness, 'partial')
      if (lastVec && hasPositiveComponents(lastVec) && vectorsEqual(lastVec, totalVec)) {
        state.acc = addVector(state.acc, lastVec)
        return this.buildBillableUsage(state, targetTurnId, isStandaloneCompact ? 'compact' : 'turn')
      }
      return hasPositiveComponents(state.acc)
        ? this.buildBillableUsage(state, targetTurnId, isStandaloneCompact ? 'compact' : 'turn')
        : hasContextUpdate
          ? this.buildContextOnlyUsage(targetTurnId)
          : undefined
    }

    // 6) No baseline yet (cold resume without replay, or post-reset epoch):
    //    Anchor `baseline = totalVec` so prior thread history is NEVER absorbed into this turn.
    //    Only count the first request if `lastVec === totalVec` (proving zero unanchored prior total).
    this.baseline = { ...totalVec }
    if (lastVec && hasPositiveComponents(lastVec) && vectorsEqual(lastVec, totalVec)) {
      state.acc = addVector(state.acc, lastVec)
      return this.buildBillableUsage(state, targetTurnId, isStandaloneCompact ? 'compact' : 'turn')
    }

    state.completeness = downgradeCompleteness(state.completeness, 'lower-bound')
    return hasPositiveComponents(state.acc)
      ? this.buildBillableUsage(state, targetTurnId, isStandaloneCompact ? 'compact' : 'turn')
      : hasContextUpdate || this.latestContextWindow !== undefined
        ? this.buildContextOnlyUsage(targetTurnId)
        : undefined
  }

  onTurnCompleted(turnId: string): UnifiedUsage | undefined {
    const clean = turnId.trim()
    if (clean) {
      this.markSettled(clean)
    }
    const state = clean ? this.turnAccumByTurnId.get(clean) : undefined
    if (clean) {
      this.turnAccumByTurnId.delete(clean)
    }
    if (this.activeTurnId === clean || !this.activeTurnId) {
      this.activeTurnId = null
      this.turnInFlight = false
    }
    if (!state) {
      return this.latestContextUsed !== undefined || this.latestContextWindow !== undefined
        ? this.buildContextOnlyUsage(clean || undefined)
        : undefined
    }
    const usage = this.buildBillableUsage(state, clean || undefined, 'turn')
    return hasBillableUsage(usage) ? usage : this.buildContextOnlyUsage(clean || undefined)
  }

  private resolveActiveState(notifTurnId: string): TurnAccumState | null {
    if (this.compacting && !this.activeTurnId) return this.compactAcc
    const id = notifTurnId || this.activeTurnId
    if (!id) return null
    return this.turnAccumByTurnId.get(id) ?? null
  }

  private getOrCreateTurnState(turnId: string): TurnAccumState {
    let state = this.turnAccumByTurnId.get(turnId)
    if (!state) {
      state = {
        acc: { ...ZERO_VECTOR },
        completeness: 'exact',
        contextUsed: this.latestContextUsed,
        contextWindow: this.latestContextWindow
      }
      this.turnAccumByTurnId.set(turnId, state)
    }
    return state
  }

  private markSettled(turnId: string): void {
    if (this.settledTurnIds.has(turnId)) return
    this.settledTurnIds.add(turnId)
    this.settledOrder.push(turnId)
    while (this.settledOrder.length > MAX_SETTLED_TURN_IDS) {
      const oldest = this.settledOrder.shift()
      if (oldest) this.settledTurnIds.delete(oldest)
    }
  }

  private buildBillableUsage(
    state: TurnAccumState,
    turnId: string | undefined,
    scope: 'turn' | 'compact'
  ): UnifiedUsage {
    const totalTokens =
      state.acc.totalTokens > 0
        ? Math.max(state.acc.totalTokens, state.acc.inputTokens + state.acc.outputTokens)
        : state.acc.inputTokens + state.acc.outputTokens
    return {
      engine: 'codex',
      inputTokens: state.acc.inputTokens,
      outputTokens: state.acc.outputTokens,
      cachedReadTokens: state.acc.cachedReadTokens,
      cachedWriteTokens: state.acc.cachedWriteTokens,
      reasoningTokens: state.acc.reasoningTokens,
      totalTokens,
      contextUsed: state.contextUsed ?? this.latestContextUsed,
      contextWindow: state.contextWindow ?? this.latestContextWindow,
      ...(turnId ? { turnId } : {}),
      completeness: state.completeness,
      scope
    }
  }

  private buildContextOnlyUsage(turnId?: string): UnifiedUsage | undefined {
    if (this.latestContextUsed === undefined && this.latestContextWindow === undefined) {
      return undefined
    }
    return {
      engine: 'codex',
      contextOnly: true,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      contextUsed: this.latestContextUsed,
      contextWindow: this.latestContextWindow,
      ...(turnId ? { turnId } : {})
    }
  }
}
