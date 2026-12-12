import type { UnifiedUsage } from '@shared/events'
import type { ChatMessage } from '@shared/types'

/**
 * Maximum pause between consecutive streamed chunks still counted as active token generation.
 * Longer pauses typically indicate tool calls, approval waits, or remote command execution.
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
export const MAX_LIVE_SPEED_BUCKETS = 60
export const INLINE_SPEED_BAR_COUNT = 20
export const POPOVER_LIVE_BAR_COUNT = 30
export const POPOVER_TURN_BAR_COUNT = 24

const MAX_RECENT_CHUNKS = 240
const MIN_ROLLING_SPAN_MS = 500
const MIN_ROLLING_TOKENS = 3
const MIN_ACTIVE_SPEED_MS = 600
const MIN_RELIABLE_MEASURED_COVERAGE = 0.35
const MIN_MODEL_ELAPSED_SPEED_MS = 400
const MIN_FINALIZE_DURATION_MS = 200
const TOOL_IDLE_GRACE_MS = 1200
const SPEED_BAR_SCALE_FLOOR = 20
const TOOL_PAUSE_TRAILING_SLOTS = 3
const BURST_BUCKET_CAP_MULTIPLIER = 1.4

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

export interface SpeedBarPoint {
  key: string
  tokensPerSec: number
  normalizedHeight: number
  label: string
  isActive?: boolean
  isPause?: boolean
  isPadding?: boolean
  estimated?: boolean
  outputTokens?: number
  durationMs?: number
}

export interface SpeedChartSeries {
  kind: 'live' | 'last-turn' | 'turns' | 'empty'
  points: SpeedBarPoint[]
  maxTokensPerSec: number
  peakTokensPerSec: number | null
  avgTokensPerSec: number | null
  windowLabel: string
  hasLiveSeries: boolean
  hasTurnSeries: boolean
}

export type TokenSpeedBasis = 'streaming' | 'model-elapsed' | 'total-duration'

export interface LiveTokenSpeedSample {
  turnStartedAt: number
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

export interface ComposerTokenSpeedSnapshot {
  mode: 'live' | 'waiting-first-token' | 'tool-paused' | 'completed' | 'empty'
  tokensPerSec: number | null
  estimated: boolean
  outputTokens: number | null
  ttftMs: number | null
  elapsedMs: number | null
  activeOutputMs: number | null
  modelElapsedMs: number | null
  blockedWaitMs: number | null
  basis: TokenSpeedBasis | null
  sessionAvgTokensPerSec: number | null
  completedTurnCount: number
  lastTurnTokensPerSec: number | null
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

export function createLiveTokenSpeedSample(turnStartedAt: number): LiveTokenSpeedSample {
  return {
    turnStartedAt,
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
    blockedWaitMs: 0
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
 * Computes total merged non-model wait duration (tool execution + approval pending) up to `now`.
 */
export function computeBlockedWaitMs(
  live: LiveTokenSpeedSample | undefined,
  now: number
): number {
  if (!live) return 0
  const openMs =
    live.blockedWindowStartAt != null ? Math.max(0, now - live.blockedWindowStartAt) : 0
  return live.blockedWaitMs + openMs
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
  const base = prev ?? (turnStartedAt != null ? createLiveTokenSpeedSample(turnStartedAt) : undefined)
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
  const base = prev ?? (turnStartedAt != null ? createLiveTokenSpeedSample(turnStartedAt) : undefined)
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
    speedBuckets: nextBuckets
  }
}

export function applyReportedUsageToLiveSpeed(
  prev: LiveTokenSpeedSample | undefined,
  usage: UnifiedUsage | undefined,
  turnStartedAt?: number
): LiveTokenSpeedSample | undefined {
  if (!usage || usage.contextOnly) return prev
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
      ...createLiveTokenSpeedSample(turnStartedAt),
      reportedOutputTokens: reported
    }
  }
  return {
    ...prev,
    reportedOutputTokens: Math.max(prev.reportedOutputTokens ?? 0, reported)
  }
}

export function extractReportedOutputTokens(usage?: UnifiedUsage | null): number {
  if (!usage || usage.contextOnly) return 0
  if (usage.outputTokens > 0) return usage.outputTokens
  if (usage.reasoningTokens > 0) return usage.reasoningTokens
  return 0
}

function hasReliableStreamingSample(live: LiveTokenSpeedSample | undefined): boolean {
  if (!live) return false
  if (live.activeOutputMs < MIN_ACTIVE_SPEED_MS || live.measuredTokens < MIN_ROLLING_TOKENS) {
    return false
  }
  const coverage = live.estimatedTokens > 0 ? live.measuredTokens / live.estimatedTokens : 0
  return coverage >= MIN_RELIABLE_MEASURED_COVERAGE
}

function resolveBucketDisplayRate(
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

  // If this 1s bucket is dominated by unmeasured segment-opening burst tokens,
  // cap its display height relative to the turn baseline so a single buffered dump
  // doesn't produce a fake 500+ tok/s spike and flatten the rest of the chart.
  const isBurstDominated = bucket.measuredTokens < bucket.tokens * 0.5
  if (isBurstDominated && opts.baselineRate != null && opts.baselineRate > 0) {
    const measuredRate = (bucket.measuredTokens * scale) / divisor
    const cap = Math.max(opts.baselineRate * BURST_BUCKET_CAP_MULTIPLIER, measuredRate)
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

  // If provider reported many non-streamed tokens (e.g. hidden reasoning tokens not emitted via thinking.delta),
  // using only the brief visible text burst would overstate speed — fall back to net model duration.
  const hasLargeHiddenOutput =
    reported > 0 &&
    live != null &&
    reported > Math.max(live.estimatedTokens * 2.5, 50) &&
    modelElapsedMs != null &&
    activeOutputMs != null &&
    modelElapsedMs > activeOutputMs * 1.5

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
    if (firstStart === lastStart) {
      speedSeries = [{ offsetSec: 0, tokensPerSec }]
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
          offsetSec: Math.round((t - firstStart) / SPEED_BUCKET_MS),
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

export function deriveHistoricalTurnSpeed(messages: ChatMessage[]): {
  latest: CompletedTurnSpeedRecord | null
  sessionAvgTokensPerSec: number | null
  measuredTurns: number
  turns: CompletedTurnSpeedRecord[]
} {
  let latest: CompletedTurnSpeedRecord | null = null
  let totalOutputTokens = 0
  let totalDurationMs = 0
  let measuredTurns = 0
  const turns: CompletedTurnSpeedRecord[] = []

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role !== 'assistant') continue
    if (typeof msg.durationMs !== 'number' || msg.durationMs < 100) continue

    const reported = extractReportedOutputTokens(msg.usage)
    let outputTokens = reported
    let estimated = false
    if (outputTokens <= 0) {
      const combined = `${msg.content || ''}${msg.thinking || ''}`
      const est = Math.round(estimateStreamedTokenCount(combined))
      if (est > 0) {
        outputTokens = est
        estimated = true
      }
    }
    if (outputTokens <= 0) continue

    const effectiveMs = Math.max(MIN_FINALIZE_DURATION_MS, msg.durationMs)
    const tokensPerSec = outputTokens / (effectiveMs / 1000)
    if (!Number.isFinite(tokensPerSec) || tokensPerSec <= 0) continue

    measuredTurns++
    totalOutputTokens += outputTokens
    totalDurationMs += effectiveMs
    const record: CompletedTurnSpeedRecord = {
      outputTokens,
      estimated,
      durationMs: msg.durationMs,
      activeOutputMs: null,
      ttftMs: null,
      tokensPerSec,
      completedAt: msg.createdAt
    }
    turns.push(record)
    latest = record
  }

  const sessionAvgTokensPerSec =
    measuredTurns >= 2 && totalDurationMs > 0 ? totalOutputTokens / (totalDurationMs / 1000) : null

  return {
    latest,
    sessionAvgTokensPerSec,
    measuredTurns,
    turns
  }
}

export function computeComposerTokenSpeed(params: {
  isSending: boolean
  turnStartedAt?: number
  live?: LiveTokenSpeedSample
  hasRunningToolCall?: boolean
  lastCompleted?: CompletedTurnSpeedRecord | null
  messages: ChatMessage[]
  now: number
}): ComposerTokenSpeedSnapshot {
  const { isSending, turnStartedAt, live, hasRunningToolCall, lastCompleted, messages, now } = params
  const historical = deriveHistoricalTurnSpeed(messages)

  const latestCompleted =
    lastCompleted && (!historical.latest || lastCompleted.completedAt >= historical.latest.completedAt - 2000)
      ? lastCompleted
      : historical.latest

  if (isSending) {
    const startedAt = turnStartedAt ?? live?.turnStartedAt
    const effectiveNow =
      live?.lastTokenAt != null && live.lastTokenAt > now ? live.lastTokenAt : now
    const {
      totalElapsedMs: elapsedMs,
      blockedWaitMs,
      modelElapsedMs
    } = computeModelElapsedMs(live, startedAt, effectiveNow)

    if (!live || live.firstTokenAt == null) {
      return {
        mode: 'waiting-first-token',
        tokensPerSec: null,
        estimated: true,
        outputTokens: live?.reportedOutputTokens ?? null,
        ttftMs: null,
        elapsedMs,
        activeOutputMs: null,
        modelElapsedMs,
        blockedWaitMs: blockedWaitMs > 0 ? blockedWaitMs : null,
        basis: null,
        sessionAvgTokensPerSec: historical.sessionAvgTokensPerSec,
        completedTurnCount: historical.measuredTurns,
        lastTurnTokensPerSec: latestCompleted?.tokensPerSec ?? null
      }
    }

    const idleSinceLastToken =
      live.lastTokenAt != null ? Math.max(0, effectiveNow - live.lastTokenAt) : 0
    const hasOpenWait =
      Boolean(hasRunningToolCall) ||
      live.blockedWindowStartAt != null
    const isToolPaused =
      Boolean(hasOpenWait && idleSinceLastToken >= TOOL_IDLE_GRACE_MS) ||
      idleSinceLastToken > ACTIVE_STREAM_GAP_MAX_MS

    const cutoff = effectiveNow - LIVE_SPEED_ROLLING_WINDOW_MS
    let recentMeasuredTokens = 0
    let recentMeasuredMs = 0

    for (let i = 0; i < live.recentChunks.length; i++) {
      const chunk = live.recentChunks[i]!
      if (chunk.at < cutoff) continue
      if (chunk.measured) {
        recentMeasuredTokens += chunk.tokens
        recentMeasuredMs += chunk.deltaMs
      }
    }

    const reliableStreaming = hasReliableStreamingSample(live)
    let tokensPerSec: number | null = null
    let basis: TokenSpeedBasis | null = null

    if (
      !isToolPaused &&
      recentMeasuredMs >= MIN_ROLLING_SPAN_MS &&
      recentMeasuredTokens >= MIN_ROLLING_TOKENS
    ) {
      tokensPerSec = recentMeasuredTokens / (recentMeasuredMs / 1000)
      basis = 'streaming'
    } else if (reliableStreaming) {
      tokensPerSec = live.measuredTokens / (live.activeOutputMs / 1000)
      basis = 'streaming'
    } else if (
      modelElapsedMs != null &&
      modelElapsedMs >= MIN_MODEL_ELAPSED_SPEED_MS &&
      live.estimatedTokens >= 2
    ) {
      // Fallback for single-chunk / buffered burst outputs where inter-delta timing is unavailable:
      // divide estimated tokens by net model elapsed time (total minus tool & approval waits).
      tokensPerSec = live.estimatedTokens / (modelElapsedMs / 1000)
      basis = blockedWaitMs > 0 ? 'model-elapsed' : 'total-duration'
    }

    const useReportedCount =
      live.reportedOutputTokens != null && live.reportedOutputTokens > live.estimatedTokens
    const outputTokens = useReportedCount
      ? live.reportedOutputTokens
      : Math.max(1, Math.round(live.estimatedTokens))
    const ttftMs =
      startedAt != null && live.firstTokenAt >= startedAt ? live.firstTokenAt - startedAt : null

    return {
      mode: isToolPaused ? 'tool-paused' : 'live',
      tokensPerSec: tokensPerSec != null && Number.isFinite(tokensPerSec) ? tokensPerSec : null,
      estimated: true,
      outputTokens,
      ttftMs,
      elapsedMs,
      activeOutputMs: live.activeOutputMs > 0 ? live.activeOutputMs : null,
      modelElapsedMs: modelElapsedMs != null && modelElapsedMs > 0 ? modelElapsedMs : null,
      blockedWaitMs: blockedWaitMs > 0 ? blockedWaitMs : null,
      basis,
      sessionAvgTokensPerSec: historical.sessionAvgTokensPerSec,
      completedTurnCount: historical.measuredTurns,
      lastTurnTokensPerSec: latestCompleted?.tokensPerSec ?? null
    }
  }

  if (latestCompleted) {
    return {
      mode: 'completed',
      tokensPerSec: latestCompleted.tokensPerSec,
      estimated: latestCompleted.estimated,
      outputTokens: latestCompleted.outputTokens,
      ttftMs: latestCompleted.ttftMs,
      elapsedMs: latestCompleted.durationMs,
      activeOutputMs: latestCompleted.activeOutputMs,
      modelElapsedMs: latestCompleted.modelElapsedMs ?? null,
      blockedWaitMs: latestCompleted.blockedWaitMs ?? null,
      basis: latestCompleted.basis ?? 'total-duration',
      sessionAvgTokensPerSec: historical.sessionAvgTokensPerSec,
      completedTurnCount: Math.max(historical.measuredTurns, 1),
      lastTurnTokensPerSec: latestCompleted.tokensPerSec
    }
  }

  return {
    mode: 'empty',
    tokensPerSec: null,
    estimated: false,
    outputTokens: null,
    ttftMs: null,
    elapsedMs: null,
    activeOutputMs: null,
    modelElapsedMs: null,
    blockedWaitMs: null,
    basis: null,
    sessionAvgTokensPerSec: null,
    completedTurnCount: 0,
    lastTurnTokensPerSec: null
  }
}

export function formatTokenSpeedNumber(
  tokensPerSec: number | null | undefined,
  estimated = false
): string {
  if (typeof tokensPerSec !== 'number' || !Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
    return '—'
  }
  const prefix = estimated ? '~' : ''
  if (tokensPerSec >= 100) {
    return `${prefix}${Math.round(tokensPerSec)}`
  }
  return `${prefix}${tokensPerSec.toFixed(1)}`
}

export function formatTokenSpeed(tokensPerSec: number | null | undefined, estimated = false): string {
  const num = formatTokenSpeedNumber(tokensPerSec, estimated)
  return `${num} tok/s`
}

export function formatCompactQuotaWindowLabel(windowDurationMins: number): string {
  if (!Number.isFinite(windowDurationMins) || windowDurationMins <= 0) return '窗口'
  if (windowDurationMins >= 6 * 24 * 60 && windowDurationMins <= 8 * 24 * 60) {
    return '周'
  }
  if (windowDurationMins >= 24 * 60 && windowDurationMins % (24 * 60) === 0) {
    return `${windowDurationMins / (24 * 60)}d`
  }
  if (windowDurationMins >= 60 && windowDurationMins % 60 === 0) {
    return `${windowDurationMins / 60}h`
  }
  if (windowDurationMins >= 60) {
    return `${Math.round(windowDurationMins / 60)}h`
  }
  return `${Math.round(windowDurationMins)}m`
}

export function formatSpeedDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return secs > 0 ? `${mins}m${secs}s` : `${mins}m`
}

function roundSpeedScaleCeiling(rawMax: number): number {
  const floor = Math.max(SPEED_BAR_SCALE_FLOOR, rawMax)
  if (floor <= 100) return Math.ceil(floor / 10) * 10
  if (floor <= 250) return Math.ceil(floor / 20) * 20
  return Math.ceil(floor / 50) * 50
}

function normalizePoints(rawPoints: Array<Omit<SpeedBarPoint, 'normalizedHeight'>>): {
  points: SpeedBarPoint[]
  maxTokensPerSec: number
  peakTokensPerSec: number | null
  activeAvg: number | null
} {
  let peak = 0
  let sum = 0
  let count = 0
  for (let i = 0; i < rawPoints.length; i++) {
    const val = rawPoints[i]!.tokensPerSec
    if (val > 0 && Number.isFinite(val)) {
      if (val > peak) peak = val
      sum += val
      count++
    }
  }
  const peakTokensPerSec = peak > 0 ? peak : null
  const maxTokensPerSec = roundSpeedScaleCeiling(peak > 0 ? peak * 1.12 : SPEED_BAR_SCALE_FLOOR)
  const points: SpeedBarPoint[] = rawPoints.map((pt) => ({
    ...pt,
    normalizedHeight:
      pt.tokensPerSec > 0 && Number.isFinite(pt.tokensPerSec)
        ? Math.max(0.12, Math.min(1, pt.tokensPerSec / maxTokensPerSec))
        : 0
  }))
  return {
    points,
    maxTokensPerSec,
    peakTokensPerSec,
    activeAvg: count > 0 ? sum / count : null
  }
}

function downsampleTurnSeries(
  series: CompletedTurnSpeedPoint[],
  targetCount: number
): Array<{ tokensPerSec: number; label: string; isPause: boolean }> {
  if (series.length <= targetCount) {
    return series.map((pt) => ({
      tokensPerSec: pt.tokensPerSec,
      label: `+${pt.offsetSec}s`,
      isPause: pt.tokensPerSec <= 0
    }))
  }
  const out: Array<{ tokensPerSec: number; label: string; isPause: boolean }> = []
  for (let i = 0; i < targetCount; i++) {
    const startIdx = Math.floor((i * series.length) / targetCount)
    const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) * series.length) / targetCount))
    let sum = 0
    let cnt = 0
    for (let j = startIdx; j < endIdx && j < series.length; j++) {
      sum += series[j]!.tokensPerSec
      cnt++
    }
    const avg = cnt > 0 ? sum / cnt : 0
    const firstSec = series[startIdx]!.offsetSec
    const lastSec = series[Math.min(endIdx - 1, series.length - 1)]!.offsetSec
    out.push({
      tokensPerSec: avg,
      label: firstSec === lastSec ? `+${firstSec}s` : `+${firstSec}–${lastSec}s`,
      isPause: avg <= 0
    })
  }
  return out
}

export function buildSpeedChartSeries(params: {
  snapshot: ComposerTokenSpeedSnapshot
  isSending: boolean
  live?: LiveTokenSpeedSample
  lastCompleted?: CompletedTurnSpeedRecord | null
  messages: ChatMessage[]
  now: number
  slotCount?: number
  preferredView?: 'auto' | 'live' | 'turns'
  padTurnsToSlotCount?: boolean
}): SpeedChartSeries {
  const {
    snapshot,
    isSending,
    live,
    lastCompleted,
    messages,
    now,
    slotCount = INLINE_SPEED_BAR_COUNT,
    preferredView = 'auto',
    padTurnsToSlotCount = true
  } = params

  const safeSlots = Math.max(4, Math.floor(slotCount))
  const historical = deriveHistoricalTurnSpeed(messages)

  const mergedTurns = historical.turns.slice()
  if (lastCompleted) {
    const lastHist = mergedTurns.length > 0 ? mergedTurns[mergedTurns.length - 1]! : null
    if (!lastHist) {
      mergedTurns.push(lastCompleted)
    } else if (lastCompleted.completedAt >= lastHist.completedAt - 2000) {
      mergedTurns[mergedTurns.length - 1] = lastCompleted
    } else if (lastCompleted.completedAt > lastHist.completedAt) {
      mergedTurns.push(lastCompleted)
    }
  }

  const lastCompletedIsLatest =
    lastCompleted != null &&
    (!historical.latest || lastCompleted.completedAt >= historical.latest.completedAt - 2000)
  const completedSeries = lastCompletedIsLatest ? lastCompleted?.speedSeries ?? [] : []
  const completedNonZeroCount = completedSeries.reduce(
    (acc, pt) => (pt.tokensPerSec > 0 ? acc + 1 : acc),
    0
  )

  const hasLiveSeries = isSending || completedSeries.length > 0
  const hasTurnSeries = mergedTurns.length > 0

  let resolvedKind: SpeedChartSeries['kind']
  if (preferredView === 'turns' && hasTurnSeries) {
    resolvedKind = 'turns'
  } else if (preferredView === 'live') {
    if (isSending) resolvedKind = 'live'
    else if (completedSeries.length > 0) resolvedKind = 'last-turn'
    else resolvedKind = 'empty'
  } else {
    if (isSending) resolvedKind = 'live'
    else if (completedNonZeroCount >= 2) resolvedKind = 'last-turn'
    else if (mergedTurns.length >= 2) resolvedKind = 'turns'
    else if (completedSeries.length >= 1) resolvedKind = 'last-turn'
    else if (mergedTurns.length === 1) resolvedKind = 'turns'
    else resolvedKind = 'empty'
  }

  if (resolvedKind === 'live') {
    const nowBucket = Math.floor(now / SPEED_BUCKET_MS) * SPEED_BUCKET_MS
    if (!live || live.firstTokenAt == null || live.speedBuckets.length === 0) {
      const emptyRaw: Array<Omit<SpeedBarPoint, 'normalizedHeight'>> = []
      for (let i = 0; i < safeSlots; i++) {
        const agoSec = safeSlots - 1 - i
        emptyRaw.push({
          key: `wait-${i}`,
          tokensPerSec: 0,
          label: agoSec === 0 ? '现在' : `-${agoSec}s`,
          isActive: i === safeSlots - 1,
          isPadding: true
        })
      }
      const norm = normalizePoints(emptyRaw)
      return {
        kind: 'live',
        points: norm.points,
        maxTokensPerSec: norm.maxTokensPerSec,
        peakTokensPerSec: null,
        avgTokensPerSec: null,
        windowLabel: `近 ${safeSlots}s`,
        hasLiveSeries,
        hasTurnSeries
      }
    }

    const firstTokenBucket = Math.floor(live.firstTokenAt / SPEED_BUCKET_MS) * SPEED_BUCKET_MS
    const lastTokenBucket =
      live.lastTokenAt != null
        ? Math.floor(live.lastTokenAt / SPEED_BUCKET_MS) * SPEED_BUCKET_MS
        : nowBucket
    const endBucket =
      snapshot.mode === 'tool-paused'
        ? Math.min(nowBucket, lastTokenBucket + TOOL_PAUSE_TRAILING_SLOTS * SPEED_BUCKET_MS)
        : nowBucket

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

    const elapsedInNowBucketSec = Math.max(
      0.5,
      Math.min(1, (now - nowBucket) / SPEED_BUCKET_MS)
    )
    const raw: Array<Omit<SpeedBarPoint, 'normalizedHeight'>> = []
    for (let i = 0; i < safeSlots; i++) {
      const offsetFromRight = safeSlots - 1 - i
      const bucketStart = endBucket - offsetFromRight * SPEED_BUCKET_MS
      const bucket = bucketMap.get(bucketStart)
      const isCurrentBucket = bucketStart === nowBucket && snapshot.mode === 'live'
      const rate = resolveBucketDisplayRate(bucket, {
        isCurrentBucket,
        elapsedInBucketSec: elapsedInNowBucketSec,
        baselineRate: snapshot.tokensPerSec
      })
      const isBeforeStart = bucketStart < firstTokenBucket
      raw.push({
        key: `live-${bucketStart}`,
        tokensPerSec: rate,
        label: offsetFromRight === 0 ? '现在' : `-${offsetFromRight}s`,
        isActive: isCurrentBucket,
        isPause: !isBeforeStart && rate <= 0,
        isPadding: isBeforeStart,
        estimated: true
      })
    }

    const norm = normalizePoints(raw)
    return {
      kind: 'live',
      points: norm.points,
      maxTokensPerSec: norm.maxTokensPerSec,
      peakTokensPerSec: norm.peakTokensPerSec,
      avgTokensPerSec: norm.activeAvg,
      windowLabel: `近 ${safeSlots}s`,
      hasLiveSeries,
      hasTurnSeries
    }
  }

  if (resolvedKind === 'last-turn' && completedSeries.length > 0) {
    const sampled = downsampleTurnSeries(completedSeries, safeSlots)
    const padCount = Math.max(0, safeSlots - sampled.length)
    const raw: Array<Omit<SpeedBarPoint, 'normalizedHeight'>> = []
    for (let i = 0; i < padCount; i++) {
      raw.push({
        key: `pad-${i}`,
        tokensPerSec: 0,
        label: '',
        isPadding: true
      })
    }
    for (let i = 0; i < sampled.length; i++) {
      const item = sampled[i]!
      raw.push({
        key: `last-${i}`,
        tokensPerSec: item.tokensPerSec,
        label: item.label,
        isPause: item.isPause,
        isActive: i === sampled.length - 1,
        estimated: lastCompleted?.estimated
      })
    }
    const norm = normalizePoints(raw)
    const spanSec =
      completedSeries.length > 1
        ? completedSeries[completedSeries.length - 1]!.offsetSec - completedSeries[0]!.offsetSec + 1
        : 1
    return {
      kind: 'last-turn',
      points: norm.points,
      maxTokensPerSec: norm.maxTokensPerSec,
      peakTokensPerSec: norm.peakTokensPerSec,
      avgTokensPerSec: lastCompleted?.tokensPerSec ?? norm.activeAvg,
      windowLabel: `本轮 ${spanSec}s`,
      hasLiveSeries,
      hasTurnSeries
    }
  }

  if (resolvedKind === 'turns' && mergedTurns.length > 0) {
    const startIdx = Math.max(0, mergedTurns.length - safeSlots)
    const slice = mergedTurns.slice(startIdx)
    const padCount = padTurnsToSlotCount ? Math.max(0, safeSlots - slice.length) : 0
    const raw: Array<Omit<SpeedBarPoint, 'normalizedHeight'>> = []
    for (let i = 0; i < padCount; i++) {
      raw.push({
        key: `tpad-${i}`,
        tokensPerSec: 0,
        label: '',
        isPadding: true
      })
    }
    for (let i = 0; i < slice.length; i++) {
      const rec = slice[i]!
      const turnNumber = startIdx + i + 1
      raw.push({
        key: `turn-${turnNumber}-${rec.completedAt}`,
        tokensPerSec: rec.tokensPerSec,
        label: `#${turnNumber}`,
        isActive: i === slice.length - 1,
        estimated: rec.estimated,
        outputTokens: rec.outputTokens,
        durationMs: rec.activeOutputMs ?? rec.durationMs
      })
    }
    const norm = normalizePoints(raw)
    return {
      kind: 'turns',
      points: norm.points,
      maxTokensPerSec: norm.maxTokensPerSec,
      peakTokensPerSec: norm.peakTokensPerSec,
      avgTokensPerSec: snapshot.sessionAvgTokensPerSec ?? norm.activeAvg,
      windowLabel:
        slice.length === mergedTurns.length
          ? `共 ${mergedTurns.length} 轮`
          : `近 ${slice.length} 轮`,
      hasLiveSeries,
      hasTurnSeries
    }
  }

  const emptyRaw: Array<Omit<SpeedBarPoint, 'normalizedHeight'>> = []
  for (let i = 0; i < safeSlots; i++) {
    emptyRaw.push({
      key: `empty-${i}`,
      tokensPerSec: 0,
      label: '',
      isPadding: true
    })
  }
  const norm = normalizePoints(emptyRaw)
  return {
    kind: 'empty',
    points: norm.points,
    maxTokensPerSec: norm.maxTokensPerSec,
    peakTokensPerSec: null,
    avgTokensPerSec: null,
    windowLabel: '暂无采样',
    hasLiveSeries,
    hasTurnSeries
  }
}
