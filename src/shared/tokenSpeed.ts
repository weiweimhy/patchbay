import type { UnifiedUsage } from './events'
import type { ChatMessageSpeedMetrics, TokenSpeedBasis } from './types'

export type { TokenSpeedBasis }

/**
 * Maximum pause between consecutive streamed chunks still counted as active token generation.
 * Longer pauses typically indicate tool calls, approval waits, hidden reasoning, or network stalls.
 */
export const ACTIVE_STREAM_GAP_MAX_MS = 2500

/**
 * Rolling window used to compute responsive live token throughput while actively streaming.
 */
export const LIVE_SPEED_ROLLING_WINDOW_MS = 4000

/**
 * Per-second bucket width used to build live and recent-turn speed bar charts.
 */
export const SPEED_BUCKET_MS = 1000
export const MAX_LIVE_SPEED_BUCKETS = 180

const MAX_RECENT_CHUNKS = 240
export const MIN_ROLLING_SPAN_MS = 500
export const MIN_ROLLING_TOKENS = 3
export const MIN_ACTIVE_SPEED_MS = 600
export const MIN_RELIABLE_MEASURED_COVERAGE = 0.35
export const MIN_MODEL_ELAPSED_SPEED_MS = 400
export const MIN_FINALIZE_DURATION_MS = 200
export const BURST_BUCKET_CAP_MULTIPLIER = 1.4

export interface StreamingTokenChunk {
  at: number
  tokens: number
  /** Duration since previous in-segment chunk; 0 for segment-opening bursts. */
  deltaMs: number
  /** True only when this chunk arrived strictly after the current segment's anchor timestamp. */
  measured: boolean
}

export interface SpeedTimeBucket {
  bucketStart: number
  tokens: number
  measuredTokens: number
  measuredMs: number
}

export interface CompletedTurnSpeedPoint {
  offsetSec: number
  tokensPerSec: number
}

export interface LiveTokenSpeedSample {
  turnStartedAt: number
  /** Optional turn identifier used to filter out stale/cross-turn usage updates. */
  turnId?: string
  firstTokenAt: number | null
  lastTokenAt: number | null
  /** Anchor timestamp of the current continuous streaming segment. */
  segmentStartAt: number | null
  /** True if a tool call or approval wait intervened since the last token delta. */
  segmentBrokenByWait: boolean
  estimatedTokens: number
  /** Sum of tokens from in-segment deltas strictly after their segment anchor. */
  measuredTokens: number
  /** Sum of valid in-segment inter-delta durations (ms). */
  activeOutputMs: number
  /** Number of valid in-segment intervals recorded. */
  measuredIntervalCount: number
  recentChunks: StreamingTokenChunk[]
  speedBuckets: SpeedTimeBucket[]
  reportedOutputTokens: number | null
  /** Active tool calls keyed by callId -> startedAt. */
  activeToolCalls: Record<string, number>
  /** Pending approval requests keyed by requestId -> startedAt. */
  activeApprovals: Record<string, number>
  /** Start of the currently open merged non-model wait window, if any. */
  blockedWindowStartAt: number | null
  /** Accumulated non-model wait duration from closed blocked windows (ms). */
  blockedWaitMs: number
  /**
   * Active streaming duration (ms) observed while a tool/approval wait window remained open
   * (e.g. concurrent tool execution or missed tool-end events). Subtracted from blocked wait
   * so active generation time is never double-counted as blocked wait.
   */
  overlapStreamDuringWaitMs: number
}

export interface CompletedTurnSpeedRecord {
  outputTokens: number
  estimated: boolean
  durationMs: number
  activeOutputMs: number | null
  modelElapsedMs?: number | null
  blockedWaitMs?: number | null
  basis?: TokenSpeedBasis
  ttftMs: number | null
  tokensPerSec: number
  completedAt: number
  speedSeries?: CompletedTurnSpeedPoint[]
}

/**
 * Fast O(n) heuristic token estimator for live streaming deltas before provider usage arrives.
 * - CJK / Kana / Hangul / fullwidth punctuation: ~0.65 tokens/char (~1.54 chars/token)
 * - ASCII / Latin / code / whitespace: ~0.25 tokens/char (~4 chars/token)
 */
export function estimateStreamedTokenCount(text: string): number {
  if (!text) return 0
  let total = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const isCjkOrFullwidth =
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    total += isCjkOrFullwidth ? 0.65 : 0.25
  }
  return total
}

export function createLiveTokenSpeedSample(
  turnStartedAt: number,
  turnId?: string
): LiveTokenSpeedSample {
  return {
    turnStartedAt,
    ...(turnId ? { turnId } : {}),
    firstTokenAt: null,
    lastTokenAt: null,
    segmentStartAt: null,
    segmentBrokenByWait: false,
    estimatedTokens: 0,
    measuredTokens: 0,
    activeOutputMs: 0,
    measuredIntervalCount: 0,
    recentChunks: [],
    speedBuckets: [],
    reportedOutputTokens: null,
    activeToolCalls: {},
    activeApprovals: {},
    blockedWindowStartAt: null,
    blockedWaitMs: 0,
    overlapStreamDuringWaitMs: 0
  }
}

function hasAnyOpenWait(
  activeToolCalls: Record<string, number>,
  activeApprovals: Record<string, number>
): boolean {
  for (const _ in activeToolCalls) return true
  for (const _ in activeApprovals) return true
  return false
}

/**
 * Computes total merged non-model wait duration (tool execution + approval pending) up to `now`,
 * excluding any active streaming intervals that overlapped with an open wait window.
 */
export function computeBlockedWaitMs(
  live: LiveTokenSpeedSample | undefined,
  now: number
): number {
  if (!live) return 0
  const openMs =
    live.blockedWindowStartAt != null ? Math.max(0, now - live.blockedWindowStartAt) : 0
  const rawBlocked = live.blockedWaitMs + openMs
  const overlap = live.overlapStreamDuringWaitMs ?? 0
  return Math.max(0, rawBlocked - Math.min(rawBlocked, overlap))
}

/**
 * Computes elapsed wall time attributable to the model (total turn duration minus merged tool/approval waits).
 * Always bounded below by `activeOutputMs` so overlapping tool updates never drive model time negative.
 */
export function computeModelElapsedMs(
  live: LiveTokenSpeedSample | undefined,
  startedAt: number | undefined,
  now: number
): {
  totalElapsedMs: number | null
  blockedWaitMs: number
  modelElapsedMs: number | null
} {
  const effectiveStartedAt = startedAt ?? live?.turnStartedAt
  const blockedWaitMs = computeBlockedWaitMs(live, now)
  if (effectiveStartedAt == null) {
    return { totalElapsedMs: null, blockedWaitMs, modelElapsedMs: null }
  }
  const totalElapsedMs = Math.max(0, now - effectiveStartedAt)
  const clampedBlocked = Math.min(totalElapsedMs, blockedWaitMs)
  const rawModelMs = Math.max(0, totalElapsedMs - clampedBlocked)
  const modelElapsedMs = live ? Math.max(live.activeOutputMs, rawModelMs) : rawModelMs
  return {
    totalElapsedMs,
    blockedWaitMs: clampedBlocked,
    modelElapsedMs
  }
}

/**
 * Tracks tool call lifecycle intervals so tool execution time is excluded from model throughput.
 */
export function recordToolCallSpeedEvent(
  prev: LiveTokenSpeedSample | undefined,
  callId: string,
  status: 'running' | 'done' | 'error',
  now: number,
  turnStartedAt?: number
): LiveTokenSpeedSample | undefined {
  if (!callId) return prev
  const base =
    prev ?? (turnStartedAt != null ? createLiveTokenSpeedSample(turnStartedAt) : undefined)
  if (!base) return prev

  const hadOpenWait = hasAnyOpenWait(base.activeToolCalls, base.activeApprovals)

  if (status === 'running') {
    if (callId in base.activeToolCalls) {
      // Progress update for an already running tool — do not reset wait start or break active segment again.
      return base
    }
    const nextTools = { ...base.activeToolCalls, [callId]: now }
    const nextWindowStart = hadOpenWait
      ? base.blockedWindowStartAt
      : Math.max(base.turnStartedAt, now)
    return {
      ...base,
      activeToolCalls: nextTools,
      blockedWindowStartAt: nextWindowStart,
      segmentBrokenByWait: true
    }
  }

  if (!(callId in base.activeToolCalls)) {
    return base
  }
  const nextTools = { ...base.activeToolCalls }
  delete nextTools[callId]
  const stillHasOpenWait = hasAnyOpenWait(nextTools, base.activeApprovals)
  const addedWait =
    !stillHasOpenWait && base.blockedWindowStartAt != null
      ? Math.max(0, now - base.blockedWindowStartAt)
      : 0
  return {
    ...base,
    activeToolCalls: nextTools,
    blockedWindowStartAt: stillHasOpenWait ? base.blockedWindowStartAt : null,
    blockedWaitMs: base.blockedWaitMs + addedWait,
    segmentBrokenByWait: true
  }
}

/**
 * Tracks pending approval wait intervals so user approval time is excluded from model throughput.
 */
export function recordApprovalSpeedEvent(
  prev: LiveTokenSpeedSample | undefined,
  requestId: string,
  state: 'pending' | 'resolved',
  now: number,
  turnStartedAt?: number
): LiveTokenSpeedSample | undefined {
  if (!requestId) return prev
  const base =
    prev ?? (turnStartedAt != null ? createLiveTokenSpeedSample(turnStartedAt) : undefined)
  if (!base) return prev

  const hadOpenWait = hasAnyOpenWait(base.activeToolCalls, base.activeApprovals)

  if (state === 'pending') {
    if (requestId in base.activeApprovals) {
      return base
    }
    const nextApprovals = { ...base.activeApprovals, [requestId]: now }
    const nextWindowStart = hadOpenWait
      ? base.blockedWindowStartAt
      : Math.max(base.turnStartedAt, now)
    return {
      ...base,
      activeApprovals: nextApprovals,
      blockedWindowStartAt: nextWindowStart,
      segmentBrokenByWait: true
    }
  }

  if (!(requestId in base.activeApprovals)) {
    return base
  }
  const nextApprovals = { ...base.activeApprovals }
  delete nextApprovals[requestId]
  const stillHasOpenWait = hasAnyOpenWait(base.activeToolCalls, nextApprovals)
  const addedWait =
    !stillHasOpenWait && base.blockedWindowStartAt != null
      ? Math.max(0, now - base.blockedWindowStartAt)
      : 0
  return {
    ...base,
    activeApprovals: nextApprovals,
    blockedWindowStartAt: stillHasOpenWait ? base.blockedWindowStartAt : null,
    blockedWaitMs: base.blockedWaitMs + addedWait,
    segmentBrokenByWait: true
  }
}

export function appendStreamTokenDelta(
  prev: LiveTokenSpeedSample | undefined,
  text: string,
  now: number,
  turnStartedAt?: number
): LiveTokenSpeedSample {
  const base = prev ?? createLiveTokenSpeedSample(turnStartedAt ?? now)
  const deltaTokens = estimateStreamedTokenCount(text)
  if (deltaTokens <= 0) return base

  const firstTokenAt = base.firstTokenAt ?? now
  const gap = base.lastTokenAt != null ? Math.max(0, now - base.lastTokenAt) : 0
  const startsNewSegment =
    base.lastTokenAt == null ||
    base.segmentStartAt == null ||
    base.segmentBrokenByWait ||
    gap > ACTIVE_STREAM_GAP_MAX_MS

  const nextSegmentStartAt = startsNewSegment ? now : base.segmentStartAt!
  const isMeasured = !startsNewSegment && now > nextSegmentStartAt
  const activeDeltaMs = !startsNewSegment && gap > 0 && gap <= ACTIVE_STREAM_GAP_MAX_MS ? gap : 0
  const measuredDeltaTokens = isMeasured ? deltaTokens : 0
  const measuredIntervalDelta = isMeasured && activeDeltaMs > 0 ? 1 : 0
  const overlapDeltaMs =
    activeDeltaMs > 0 && base.blockedWindowStartAt != null && now > base.blockedWindowStartAt
      ? Math.min(activeDeltaMs, now - base.blockedWindowStartAt)
      : 0
  const cutoff = now - LIVE_SPEED_ROLLING_WINDOW_MS

  const nextRecent: StreamingTokenChunk[] = []
  for (let i = 0; i < base.recentChunks.length; i++) {
    const chunk = base.recentChunks[i]!
    if (chunk.at >= cutoff) {
      nextRecent.push(chunk)
    }
  }
  nextRecent.push({
    at: now,
    tokens: deltaTokens,
    deltaMs: activeDeltaMs,
    measured: isMeasured
  })
  if (nextRecent.length > MAX_RECENT_CHUNKS) {
    nextRecent.splice(0, nextRecent.length - MAX_RECENT_CHUNKS)
  }

  const bucketStart = Math.floor(now / SPEED_BUCKET_MS) * SPEED_BUCKET_MS
  const prevBuckets = base.speedBuckets
  const lastBucket = prevBuckets.length > 0 ? prevBuckets[prevBuckets.length - 1]! : undefined
  let nextBuckets: SpeedTimeBucket[]
  if (lastBucket && lastBucket.bucketStart === bucketStart) {
    nextBuckets = prevBuckets.slice(0, -1)
    nextBuckets.push({
      bucketStart,
      tokens: lastBucket.tokens + deltaTokens,
      measuredTokens: lastBucket.measuredTokens + measuredDeltaTokens,
      measuredMs: lastBucket.measuredMs + activeDeltaMs
    })
  } else if (lastBucket && bucketStart < lastBucket.bucketStart) {
    const idx = prevBuckets.findIndex((b) => b.bucketStart === bucketStart)
    if (idx >= 0) {
      nextBuckets = prevBuckets.slice()
      const existing = nextBuckets[idx]!
      nextBuckets[idx] = {
        bucketStart,
        tokens: existing.tokens + deltaTokens,
        measuredTokens: existing.measuredTokens + measuredDeltaTokens,
        measuredMs: existing.measuredMs + activeDeltaMs
      }
    } else {
      nextBuckets = [
        ...prevBuckets,
        {
          bucketStart,
          tokens: deltaTokens,
          measuredTokens: measuredDeltaTokens,
          measuredMs: activeDeltaMs
        }
      ]
      nextBuckets.sort((a, b) => a.bucketStart - b.bucketStart)
    }
  } else {
    nextBuckets = [
      ...prevBuckets,
      {
        bucketStart,
        tokens: deltaTokens,
        measuredTokens: measuredDeltaTokens,
        measuredMs: activeDeltaMs
      }
    ]
  }
  if (nextBuckets.length > MAX_LIVE_SPEED_BUCKETS) {
    nextBuckets = nextBuckets.slice(nextBuckets.length - MAX_LIVE_SPEED_BUCKETS)
  }

  return {
    ...base,
    firstTokenAt,
    lastTokenAt: now,
    segmentStartAt: nextSegmentStartAt,
    segmentBrokenByWait: false,
    estimatedTokens: base.estimatedTokens + deltaTokens,
    measuredTokens: base.measuredTokens + measuredDeltaTokens,
    activeOutputMs: base.activeOutputMs + activeDeltaMs,
    measuredIntervalCount: base.measuredIntervalCount + measuredIntervalDelta,
    recentChunks: nextRecent,
    speedBuckets: nextBuckets,
    overlapStreamDuringWaitMs: (base.overlapStreamDuringWaitMs ?? 0) + overlapDeltaMs
  }
}

export function applyReportedUsageToLiveSpeed(
  prev: LiveTokenSpeedSample | undefined,
  usage: UnifiedUsage | undefined,
  turnStartedAt?: number,
  activeTurnId?: string
): LiveTokenSpeedSample | undefined {
  if (!usage || usage.contextOnly || usage.scope === 'compact') return prev
  const expectedTurnId = activeTurnId || prev?.turnId
  if (usage.turnId && expectedTurnId && usage.turnId !== expectedTurnId) {
    return prev
  }
  const reported =
    usage.outputTokens > 0
      ? usage.outputTokens
      : usage.reasoningTokens > 0
        ? usage.reasoningTokens
        : 0
  if (reported <= 0) return prev
  if (!prev) {
    if (turnStartedAt == null) return prev
    return {
      ...createLiveTokenSpeedSample(turnStartedAt, expectedTurnId),
      reportedOutputTokens: reported
    }
  }
  return {
    ...prev,
    reportedOutputTokens: Math.max(prev.reportedOutputTokens ?? 0, reported)
  }
}

export function extractReportedOutputTokens(usage?: UnifiedUsage | null): number {
  if (!usage || usage.contextOnly || usage.scope === 'compact') return 0
  if (usage.outputTokens > 0) return usage.outputTokens
  if (usage.reasoningTokens > 0) return usage.reasoningTokens
  return 0
}

export function hasReliableStreamingSample(live: LiveTokenSpeedSample | undefined): boolean {
  if (!live) return false
  if (live.activeOutputMs < MIN_ACTIVE_SPEED_MS || live.measuredTokens < MIN_ROLLING_TOKENS) {
    return false
  }
  const coverage = live.estimatedTokens > 0 ? live.measuredTokens / live.estimatedTokens : 0
  return coverage >= MIN_RELIABLE_MEASURED_COVERAGE
}

export function resolveBucketDisplayRate(
  bucket: SpeedTimeBucket | undefined,
  opts: {
    isCurrentBucket?: boolean
    elapsedInBucketSec?: number
    scale?: number
    baselineRate?: number | null
  }
): number {
  if (!bucket || bucket.tokens <= 0) return 0
  const scale = opts.scale ?? 1
  const divisor =
    opts.isCurrentBucket && opts.elapsedInBucketSec != null ? opts.elapsedInBucketSec : 1
  const rawRate = (bucket.tokens * scale) / divisor

  // Cap unmeasured segment-opening burst buckets or very-early partial current buckets
  // relative to the turn baseline so a single buffered dump doesn't spike and flatten the chart.
  const isBurstDominated = bucket.measuredTokens < bucket.tokens * 0.5
  const isEarlyCurrentBucket =
    Boolean(opts.isCurrentBucket) &&
    opts.elapsedInBucketSec != null &&
    opts.elapsedInBucketSec < 0.5
  if ((isBurstDominated || isEarlyCurrentBucket) && opts.baselineRate != null && opts.baselineRate > 0) {
    const measuredRate = (bucket.measuredTokens * scale) / divisor
    const cap = Math.max(opts.baselineRate * BURST_BUCKET_CAP_MULTIPLIER, isEarlyCurrentBucket ? 0 : measuredRate)
    return Math.min(rawRate, cap)
  }
  return rawRate
}

export function finalizeTurnSpeedRecord(params: {
  live?: LiveTokenSpeedSample
  usage?: UnifiedUsage
  turnStartedAt?: number
  completedAt: number
}): CompletedTurnSpeedRecord | null {
  const { live, usage, completedAt } = params
  const startedAt = params.turnStartedAt ?? live?.turnStartedAt

  const reportedFromUsage = extractReportedOutputTokens(usage)
  const reported = Math.max(reportedFromUsage, live?.reportedOutputTokens ?? 0)
  const estimatedRounded = live ? Math.round(live.estimatedTokens) : 0

  let outputTokens = 0
  let estimated = false
  if (reported > 0) {
    outputTokens = reported
    estimated = false
  } else if (estimatedRounded >= 1) {
    outputTokens = estimatedRounded
    estimated = true
  } else {
    return null
  }

  const {
    totalElapsedMs: totalDurationMs,
    blockedWaitMs,
    modelElapsedMs
  } = computeModelElapsedMs(live, startedAt, completedAt)
  const reliableStreaming = hasReliableStreamingSample(live)

  // Estimate full active generation duration (compensating for segment-opening chunks whose
  // tokens were excluded from `measuredTokens`) so 2-chunk bursts don't double-count speed.
  let activeOutputMs: number | null = null
  if (reliableStreaming && live && live.measuredTokens > 0) {
    const extrapolatedActiveMs = live.activeOutputMs * (live.estimatedTokens / live.measuredTokens)
    activeOutputMs =
      modelElapsedMs != null && modelElapsedMs > 0
        ? Math.min(modelElapsedMs, extrapolatedActiveMs)
        : extrapolatedActiveMs
  }

  // If provider reported substantially more tokens than streamed visible/thinking text
  // (e.g. hidden reasoning or non-streamed tool-call arguments) while net model elapsed time
  // also noticeably exceeded active streamed duration, fall back to net model elapsed time
  // so non-streamed tokens are not divided by only the short visible text burst.
  const hasLargeHiddenOutput =
    reported > 0 &&
    live != null &&
    reported > Math.max(live.estimatedTokens * 1.6, 40) &&
    modelElapsedMs != null &&
    activeOutputMs != null &&
    modelElapsedMs > activeOutputMs * 1.4

  let rawDenominatorMs: number | null = null
  let basis: TokenSpeedBasis = 'total-duration'
  if (!hasLargeHiddenOutput && activeOutputMs != null && activeOutputMs > 0) {
    rawDenominatorMs = activeOutputMs
    basis = 'streaming'
  } else if (modelElapsedMs != null && modelElapsedMs > 0) {
    rawDenominatorMs = modelElapsedMs
    basis = blockedWaitMs > 0 ? 'model-elapsed' : 'total-duration'
  } else if (totalDurationMs != null && totalDurationMs > 0) {
    rawDenominatorMs = totalDurationMs
    basis = 'total-duration'
  }

  if (rawDenominatorMs == null || rawDenominatorMs <= 0) {
    return null
  }

  const effectiveMs = Math.max(MIN_FINALIZE_DURATION_MS, rawDenominatorMs)
  const tokensPerSec = outputTokens / (effectiveMs / 1000)
  if (!Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
    return null
  }

  const ttftMs =
    live?.firstTokenAt != null && startedAt != null && live.firstTokenAt >= startedAt
      ? live.firstTokenAt - startedAt
      : null

  let speedSeries: CompletedTurnSpeedPoint[] | undefined
  if (live && live.speedBuckets.length > 0) {
    const firstStart = live.speedBuckets[0]!.bucketStart
    const lastStart = live.speedBuckets[live.speedBuckets.length - 1]!.bucketStart
    const originStart =
      live.firstTokenAt != null
        ? Math.min(firstStart, Math.floor(live.firstTokenAt / SPEED_BUCKET_MS) * SPEED_BUCKET_MS)
        : firstStart
    if (firstStart === lastStart) {
      speedSeries = [{ offsetSec: Math.round((firstStart - originStart) / SPEED_BUCKET_MS), tokensPerSec }]
    } else {
      const scale =
        !estimated && !hasLargeHiddenOutput && live.estimatedTokens >= 1
          ? Math.max(0.4, Math.min(2.5, outputTokens / live.estimatedTokens))
          : 1
      const bucketMap = new Map<number, SpeedTimeBucket>()
      for (let i = 0; i < live.speedBuckets.length; i++) {
        const b = live.speedBuckets[i]!
        const existing = bucketMap.get(b.bucketStart)
        if (existing) {
          existing.tokens += b.tokens
          existing.measuredTokens += b.measuredTokens
          existing.measuredMs += b.measuredMs
        } else {
          bucketMap.set(b.bucketStart, { ...b })
        }
      }
      const windowStart = Math.max(
        firstStart,
        lastStart - (MAX_LIVE_SPEED_BUCKETS - 1) * SPEED_BUCKET_MS
      )
      const dense: CompletedTurnSpeedPoint[] = []
      for (let t = windowStart; t <= lastStart; t += SPEED_BUCKET_MS) {
        const bucket = bucketMap.get(t)
        dense.push({
          offsetSec: Math.round((t - originStart) / SPEED_BUCKET_MS),
          tokensPerSec: resolveBucketDisplayRate(bucket, {
            scale,
            baselineRate: tokensPerSec
          })
        })
      }
      speedSeries = dense
    }
  }

  return {
    outputTokens,
    estimated,
    durationMs: totalDurationMs ?? effectiveMs,
    activeOutputMs: basis === 'streaming' ? activeOutputMs : null,
    modelElapsedMs: modelElapsedMs != null && modelElapsedMs > 0 ? modelElapsedMs : null,
    blockedWaitMs: blockedWaitMs > 0 ? blockedWaitMs : null,
    basis,
    ttftMs,
    tokensPerSec,
    completedAt,
    speedSeries
  }
}

/**
 * Converts a finalized turn speed record into compact persisted message metadata.
 */
export function toPersistedMessageSpeedMetrics(
  record: CompletedTurnSpeedRecord | null | undefined
): ChatMessageSpeedMetrics | undefined {
  if (!record || !Number.isFinite(record.tokensPerSec) || record.tokensPerSec <= 0) {
    return undefined
  }
  return {
    tokensPerSec: Math.round(record.tokensPerSec * 100) / 100,
    outputTokens: Math.max(1, Math.round(record.outputTokens)),
    estimated: record.estimated,
    basis: record.basis ?? 'total-duration',
    ...(record.ttftMs != null ? { ttftMs: Math.round(record.ttftMs) } : {}),
    ...(record.activeOutputMs != null ? { activeOutputMs: Math.round(record.activeOutputMs) } : {}),
    ...(record.modelElapsedMs != null ? { modelElapsedMs: Math.round(record.modelElapsedMs) } : {}),
    ...(record.blockedWaitMs != null && record.blockedWaitMs > 0
      ? { blockedWaitMs: Math.round(record.blockedWaitMs) }
      : {})
  }
}
