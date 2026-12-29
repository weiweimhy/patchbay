import type { ChatMessage } from '@shared/types'
import {
  ACTIVE_STREAM_GAP_MAX_MS,
  appendStreamTokenDelta,
  applyReportedUsageToLiveSpeed,
  BURST_BUCKET_CAP_MULTIPLIER,
  computeBlockedWaitMs,
  computeModelElapsedMs,
  createLiveTokenSpeedSample,
  estimateStreamedTokenCount,
  extractReportedOutputTokens,
  finalizeTurnSpeedRecord,
  hasReliableStreamingSample,
  LIVE_SPEED_ROLLING_WINDOW_MS,
  MAX_LIVE_SPEED_BUCKETS,
  MIN_ACTIVE_SPEED_MS,
  MIN_FINALIZE_DURATION_MS,
  MIN_MODEL_ELAPSED_SPEED_MS,
  MIN_RELIABLE_MEASURED_COVERAGE,
  MIN_ROLLING_SPAN_MS,
  MIN_ROLLING_TOKENS,
  recordApprovalSpeedEvent,
  recordToolCallSpeedEvent,
  resolveBucketDisplayRate,
  SPEED_BUCKET_MS,
  toPersistedMessageSpeedMetrics,
  type CompletedTurnSpeedPoint,
  type CompletedTurnSpeedRecord,
  type LiveTokenSpeedSample,
  type SpeedTimeBucket,
  type StreamingTokenChunk,
  type TokenSpeedBasis
} from '@shared/tokenSpeed'

export {
  ACTIVE_STREAM_GAP_MAX_MS,
  appendStreamTokenDelta,
  applyReportedUsageToLiveSpeed,
  BURST_BUCKET_CAP_MULTIPLIER,
  computeBlockedWaitMs,
  computeModelElapsedMs,
  createLiveTokenSpeedSample,
  estimateStreamedTokenCount,
  extractReportedOutputTokens,
  finalizeTurnSpeedRecord,
  hasReliableStreamingSample,
  LIVE_SPEED_ROLLING_WINDOW_MS,
  MAX_LIVE_SPEED_BUCKETS,
  MIN_ACTIVE_SPEED_MS,
  MIN_FINALIZE_DURATION_MS,
  MIN_MODEL_ELAPSED_SPEED_MS,
  MIN_RELIABLE_MEASURED_COVERAGE,
  MIN_ROLLING_SPAN_MS,
  MIN_ROLLING_TOKENS,
  recordApprovalSpeedEvent,
  recordToolCallSpeedEvent,
  resolveBucketDisplayRate,
  SPEED_BUCKET_MS,
  toPersistedMessageSpeedMetrics,
  type CompletedTurnSpeedPoint,
  type CompletedTurnSpeedRecord,
  type LiveTokenSpeedSample,
  type SpeedTimeBucket,
  type StreamingTokenChunk,
  type TokenSpeedBasis
}

export const INLINE_SPEED_BAR_COUNT = 20
export const POPOVER_LIVE_BAR_COUNT = 30
export const POPOVER_TURN_BAR_COUNT = 24

const TOOL_IDLE_GRACE_MS = 1200
const SPEED_BAR_SCALE_FLOOR = 20
const TOOL_PAUSE_TRAILING_SLOTS = 3
const MIN_CURRENT_BUCKET_ELAPSED_SEC = 0.25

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

export interface ComposerTokenSpeedSnapshot {
  mode: 'live' | 'waiting-first-token' | 'tool-paused' | 'paused' | 'completed' | 'empty'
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

function resolveTurnEffectiveMs(rec: CompletedTurnSpeedRecord): number {
  if (rec.tokensPerSec > 0 && rec.outputTokens > 0) {
    return (rec.outputTokens / rec.tokensPerSec) * 1000
  }
  return Math.max(MIN_FINALIZE_DURATION_MS, rec.activeOutputMs ?? rec.modelElapsedMs ?? rec.durationMs)
}

function computeWeightedSessionAvg(turns: readonly CompletedTurnSpeedRecord[]): number | null {
  if (turns.length < 2) return null
  let totalOutputTokens = 0
  let totalEffectiveMs = 0
  for (let i = 0; i < turns.length; i++) {
    const rec = turns[i]!
    if (!Number.isFinite(rec.tokensPerSec) || rec.tokensPerSec <= 0 || rec.outputTokens <= 0) {
      continue
    }
    totalOutputTokens += rec.outputTokens
    totalEffectiveMs += resolveTurnEffectiveMs(rec)
  }
  return totalEffectiveMs > 0 ? totalOutputTokens / (totalEffectiveMs / 1000) : null
}

function mergeCompletedTurnIntoHistorical(
  historical: {
    latest: CompletedTurnSpeedRecord | null
    turns: CompletedTurnSpeedRecord[]
  },
  lastCompleted: CompletedTurnSpeedRecord | null | undefined
): {
  turns: CompletedTurnSpeedRecord[]
  latest: CompletedTurnSpeedRecord | null
  lastCompletedIsLatest: boolean
  sessionAvgTokensPerSec: number | null
} {
  const mergedTurns = historical.turns.slice()
  let lastCompletedIsLatest = false
  if (lastCompleted) {
    const lastHist = mergedTurns.length > 0 ? mergedTurns[mergedTurns.length - 1]! : null
    if (!lastHist) {
      mergedTurns.push(lastCompleted)
      lastCompletedIsLatest = true
    } else if (lastCompleted.completedAt >= lastHist.completedAt - 2000) {
      mergedTurns[mergedTurns.length - 1] = lastCompleted
      lastCompletedIsLatest = true
    } else if (lastCompleted.completedAt > lastHist.completedAt) {
      mergedTurns.push(lastCompleted)
      lastCompletedIsLatest = true
    }
  }
  const latest = mergedTurns.length > 0 ? mergedTurns[mergedTurns.length - 1]! : null
  const sessionAvgTokensPerSec = computeWeightedSessionAvg(mergedTurns)
  return {
    turns: mergedTurns,
    latest,
    lastCompletedIsLatest,
    sessionAvgTokensPerSec
  }
}

export function deriveHistoricalTurnSpeed(messages: ChatMessage[]): {
  latest: CompletedTurnSpeedRecord | null
  sessionAvgTokensPerSec: number | null
  measuredTurns: number
  turns: CompletedTurnSpeedRecord[]
} {
  let latest: CompletedTurnSpeedRecord | null = null
  const turns: CompletedTurnSpeedRecord[] = []

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role !== 'assistant') continue

    // Prefer persisted accurate speed metrics computed on turn completion (excluding tool/approval waits)
    const persisted = msg.speedMetrics
    if (
      persisted &&
      Number.isFinite(persisted.tokensPerSec) &&
      persisted.tokensPerSec > 0 &&
      Number.isFinite(persisted.outputTokens) &&
      persisted.outputTokens > 0
    ) {
      const fallbackDuration =
        typeof msg.durationMs === 'number' && msg.durationMs > 0
          ? msg.durationMs
          : Math.round((persisted.outputTokens / persisted.tokensPerSec) * 1000)
      const record: CompletedTurnSpeedRecord = {
        outputTokens: persisted.outputTokens,
        estimated: persisted.estimated,
        durationMs: fallbackDuration,
        activeOutputMs: persisted.activeOutputMs ?? null,
        modelElapsedMs: persisted.modelElapsedMs ?? null,
        blockedWaitMs: persisted.blockedWaitMs ?? null,
        basis: persisted.basis,
        ttftMs: persisted.ttftMs ?? null,
        tokensPerSec: persisted.tokensPerSec,
        completedAt: msg.createdAt
      }
      turns.push(record)
      latest = record
      continue
    }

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

    const record: CompletedTurnSpeedRecord = {
      outputTokens,
      estimated,
      durationMs: msg.durationMs,
      activeOutputMs: null,
      modelElapsedMs: null,
      blockedWaitMs: null,
      basis: 'total-duration',
      ttftMs: null,
      tokensPerSec,
      completedAt: msg.createdAt
    }
    turns.push(record)
    latest = record
  }

  return {
    latest,
    sessionAvgTokensPerSec: computeWeightedSessionAvg(turns),
    measuredTurns: turns.length,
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
  const merged = mergeCompletedTurnIntoHistorical(historical, lastCompleted)
  const latestCompleted = merged.latest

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
        sessionAvgTokensPerSec: merged.sessionAvgTokensPerSec,
        completedTurnCount: merged.turns.length,
        lastTurnTokensPerSec: latestCompleted?.tokensPerSec ?? null
      }
    }

    const idleSinceLastToken =
      live.lastTokenAt != null ? Math.max(0, effectiveNow - live.lastTokenAt) : 0
    const hasOpenWait = Boolean(hasRunningToolCall) || live.blockedWindowStartAt != null
    const isToolPaused = Boolean(hasOpenWait && idleSinceLastToken >= TOOL_IDLE_GRACE_MS)
    const isStreamPaused = !isToolPaused && idleSinceLastToken > ACTIVE_STREAM_GAP_MAX_MS
    const isPaused = isToolPaused || isStreamPaused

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
      !isPaused &&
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
      mode: isToolPaused ? 'tool-paused' : isStreamPaused ? 'paused' : 'live',
      tokensPerSec: tokensPerSec != null && Number.isFinite(tokensPerSec) ? tokensPerSec : null,
      estimated: true,
      outputTokens,
      ttftMs,
      elapsedMs,
      activeOutputMs: live.activeOutputMs > 0 ? live.activeOutputMs : null,
      modelElapsedMs: modelElapsedMs != null && modelElapsedMs > 0 ? modelElapsedMs : null,
      blockedWaitMs: blockedWaitMs > 0 ? blockedWaitMs : null,
      basis,
      sessionAvgTokensPerSec: merged.sessionAvgTokensPerSec,
      completedTurnCount: merged.turns.length,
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
      sessionAvgTokensPerSec: merged.sessionAvgTokensPerSec,
      completedTurnCount: merged.turns.length,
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

function normalizePoints(
  rawPoints: Array<Omit<SpeedBarPoint, 'normalizedHeight'>>,
  referenceCeilingValues?: Array<number | null | undefined>
): {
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
  let scaleDriver = peak
  if (referenceCeilingValues) {
    for (let i = 0; i < referenceCeilingValues.length; i++) {
      const refVal = referenceCeilingValues[i]
      if (typeof refVal === 'number' && Number.isFinite(refVal) && refVal > scaleDriver) {
        scaleDriver = refVal
      }
    }
  }
  const peakTokensPerSec = peak > 0 ? peak : null
  const maxTokensPerSec = roundSpeedScaleCeiling(
    scaleDriver > 0 ? scaleDriver * 1.12 : SPEED_BAR_SCALE_FLOOR
  )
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
  const merged = mergeCompletedTurnIntoHistorical(historical, lastCompleted)
  const mergedTurns = merged.turns

  const completedSeries = merged.lastCompletedIsLatest ? lastCompleted?.speedSeries ?? [] : []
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
    const effectiveNow =
      live?.lastTokenAt != null && live.lastTokenAt > now ? live.lastTokenAt : now
    const nowBucket = Math.floor(effectiveNow / SPEED_BUCKET_MS) * SPEED_BUCKET_MS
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
    const isPausedView = snapshot.mode === 'tool-paused' || snapshot.mode === 'paused'
    const endBucket = isPausedView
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
      MIN_CURRENT_BUCKET_ELAPSED_SEC,
      Math.min(1, (effectiveNow - nowBucket) / SPEED_BUCKET_MS)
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
    const targetAvg = lastCompleted?.tokensPerSec ?? null
    const norm = normalizePoints(raw, [targetAvg])
    const firstOffset = completedSeries[0]!.offsetSec
    const lastOffset = completedSeries[completedSeries.length - 1]!.offsetSec
    const spanSec = completedSeries.length > 1 ? lastOffset - firstOffset + 1 : 1
    return {
      kind: 'last-turn',
      points: norm.points,
      maxTokensPerSec: norm.maxTokensPerSec,
      peakTokensPerSec: norm.peakTokensPerSec,
      avgTokensPerSec: targetAvg ?? norm.activeAvg,
      windowLabel: firstOffset > 0 ? `近 ${spanSec}s` : `本轮 ${spanSec}s`,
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
        durationMs: rec.activeOutputMs ?? rec.modelElapsedMs ?? rec.durationMs
      })
    }
    const targetAvg = merged.sessionAvgTokensPerSec ?? snapshot.sessionAvgTokensPerSec
    const norm = normalizePoints(raw, [targetAvg])
    return {
      kind: 'turns',
      points: norm.points,
      maxTokensPerSec: norm.maxTokensPerSec,
      peakTokensPerSec: norm.peakTokensPerSec,
      avgTokensPerSec: targetAvg ?? norm.activeAvg,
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
