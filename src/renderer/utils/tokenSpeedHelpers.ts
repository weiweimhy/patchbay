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
const MIN_ROLLING_SPAN_MS = 400
const MIN_ROLLING_TOKENS = 3
const MIN_ACTIVE_SPEED_MS = 300
const MIN_FINALIZE_DURATION_MS = 200
const TOOL_IDLE_GRACE_MS = 1200
const SPEED_BAR_SCALE_FLOOR = 20
const TOOL_PAUSE_TRAILING_SLOTS = 3

export interface StreamingTokenChunk {
  at: number
  tokens: number
}

export interface SpeedTimeBucket {
  bucketStart: number
  tokens: number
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

export interface LiveTokenSpeedSample {
  turnStartedAt: number
  firstTokenAt: number | null
  lastTokenAt: number | null
  estimatedTokens: number
  activeOutputMs: number
  recentChunks: StreamingTokenChunk[]
  speedBuckets: SpeedTimeBucket[]
  reportedOutputTokens: number | null
}

export interface CompletedTurnSpeedRecord {
  outputTokens: number
  estimated: boolean
  durationMs: number
  activeOutputMs: number | null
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
    estimatedTokens: 0,
    activeOutputMs: 0,
    recentChunks: [],
    speedBuckets: [],
    reportedOutputTokens: null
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
  const activeDeltaMs = gap > 0 && gap <= ACTIVE_STREAM_GAP_MAX_MS ? gap : 0
  const cutoff = now - LIVE_SPEED_ROLLING_WINDOW_MS

  const nextRecent: StreamingTokenChunk[] = []
  for (let i = 0; i < base.recentChunks.length; i++) {
    const chunk = base.recentChunks[i]!
    if (chunk.at >= cutoff) {
      nextRecent.push(chunk)
    }
  }
  nextRecent.push({ at: now, tokens: deltaTokens })
  if (nextRecent.length > MAX_RECENT_CHUNKS) {
    nextRecent.splice(0, nextRecent.length - MAX_RECENT_CHUNKS)
  }

  const bucketStart = Math.floor(now / SPEED_BUCKET_MS) * SPEED_BUCKET_MS
  const prevBuckets = base.speedBuckets
  const lastBucket = prevBuckets.length > 0 ? prevBuckets[prevBuckets.length - 1]! : undefined
  let nextBuckets: SpeedTimeBucket[]
  if (lastBucket && lastBucket.bucketStart === bucketStart) {
    nextBuckets = prevBuckets.slice(0, -1)
    nextBuckets.push({ bucketStart, tokens: lastBucket.tokens + deltaTokens })
  } else if (lastBucket && bucketStart < lastBucket.bucketStart) {
    const idx = prevBuckets.findIndex((b) => b.bucketStart === bucketStart)
    if (idx >= 0) {
      nextBuckets = prevBuckets.slice()
      nextBuckets[idx] = { bucketStart, tokens: nextBuckets[idx]!.tokens + deltaTokens }
    } else {
      nextBuckets = [...prevBuckets, { bucketStart, tokens: deltaTokens }]
      nextBuckets.sort((a, b) => a.bucketStart - b.bucketStart)
    }
  } else {
    nextBuckets = [...prevBuckets, { bucketStart, tokens: deltaTokens }]
  }
  if (nextBuckets.length > MAX_LIVE_SPEED_BUCKETS) {
    nextBuckets = nextBuckets.slice(nextBuckets.length - MAX_LIVE_SPEED_BUCKETS)
  }

  return {
    ...base,
    firstTokenAt,
    lastTokenAt: now,
    estimatedTokens: base.estimatedTokens + deltaTokens,
    activeOutputMs: base.activeOutputMs + activeDeltaMs,
    recentChunks: nextRecent,
    speedBuckets: nextBuckets
  }
}

export function applyReportedUsageToLiveSpeed(
  prev: LiveTokenSpeedSample | undefined,
  usage: UnifiedUsage | undefined,
  turnStartedAt?: number
): LiveTokenSpeedSample | undefined {
  if (!usage) return prev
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
  if (!usage) return 0
  if (usage.outputTokens > 0) return usage.outputTokens
  if (usage.reasoningTokens > 0) return usage.reasoningTokens
  return 0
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

  const totalDurationMs =
    startedAt != null && completedAt > startedAt ? completedAt - startedAt : null
  const activeMsRaw = live && live.activeOutputMs >= MIN_ACTIVE_SPEED_MS ? live.activeOutputMs : null
  const postFirstTokenMs =
    live?.firstTokenAt != null && completedAt > live.firstTokenAt
      ? completedAt - live.firstTokenAt
      : null

  // If provider reported many non-streamed tokens (e.g. hidden reasoning tokens not emitted via thinking.delta),
  // using only the brief visible text burst would overstate speed — fall back to total turn duration.
  const hasLargeHiddenOutput =
    reported > 0 &&
    live != null &&
    reported > Math.max(live.estimatedTokens * 2.5, 50) &&
    totalDurationMs != null &&
    activeMsRaw != null &&
    totalDurationMs > activeMsRaw * 1.5

  const rawDenominatorMs = hasLargeHiddenOutput
    ? totalDurationMs
    : activeMsRaw ?? postFirstTokenMs ?? totalDurationMs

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
      const bucketMap = new Map<number, number>()
      for (let i = 0; i < live.speedBuckets.length; i++) {
        const b = live.speedBuckets[i]!
        bucketMap.set(b.bucketStart, (bucketMap.get(b.bucketStart) ?? 0) + b.tokens)
      }
      const windowStart = Math.max(
        firstStart,
        lastStart - (MAX_LIVE_SPEED_BUCKETS - 1) * SPEED_BUCKET_MS
      )
      const dense: CompletedTurnSpeedPoint[] = []
      for (let t = windowStart; t <= lastStart; t += SPEED_BUCKET_MS) {
        const rawTokens = bucketMap.get(t) ?? 0
        dense.push({
          offsetSec: Math.round((t - firstStart) / SPEED_BUCKET_MS),
          tokensPerSec: rawTokens > 0 ? rawTokens * scale : 0
        })
      }
      speedSeries = dense
    }
  }

  return {
    outputTokens,
    estimated,
    durationMs: totalDurationMs ?? effectiveMs,
    activeOutputMs: hasLargeHiddenOutput ? null : activeMsRaw,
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
    const elapsedMs = startedAt != null ? Math.max(0, now - startedAt) : null

    if (!live || live.firstTokenAt == null) {
      return {
        mode: 'waiting-first-token',
        tokensPerSec: null,
        estimated: true,
        outputTokens: live?.reportedOutputTokens ?? null,
        ttftMs: null,
        elapsedMs,
        activeOutputMs: null,
        sessionAvgTokensPerSec: historical.sessionAvgTokensPerSec,
        completedTurnCount: historical.measuredTurns,
        lastTurnTokensPerSec: latestCompleted?.tokensPerSec ?? null
      }
    }

    const idleSinceLastToken = live.lastTokenAt != null ? Math.max(0, now - live.lastTokenAt) : 0
    const isToolPaused =
      Boolean(hasRunningToolCall && idleSinceLastToken >= TOOL_IDLE_GRACE_MS) ||
      idleSinceLastToken > ACTIVE_STREAM_GAP_MAX_MS

    const cutoff = now - LIVE_SPEED_ROLLING_WINDOW_MS
    let recentTokens = 0
    let firstRecentAt: number | null = null
    let lastRecentAt: number | null = null
    let recentCount = 0

    for (let i = 0; i < live.recentChunks.length; i++) {
      const chunk = live.recentChunks[i]!
      if (chunk.at < cutoff) continue
      if (firstRecentAt == null) firstRecentAt = chunk.at
      lastRecentAt = chunk.at
      recentTokens += chunk.tokens
      recentCount++
    }

    let tokensPerSec: number | null = null
    const recentSpanMs =
      firstRecentAt != null && lastRecentAt != null ? Math.max(0, lastRecentAt - firstRecentAt) : 0

    if (
      !isToolPaused &&
      recentCount >= 2 &&
      recentSpanMs >= MIN_ROLLING_SPAN_MS &&
      recentTokens >= MIN_ROLLING_TOKENS
    ) {
      tokensPerSec = recentTokens / (recentSpanMs / 1000)
    } else if (live.activeOutputMs >= MIN_ACTIVE_SPEED_MS && live.estimatedTokens >= 2) {
      tokensPerSec = live.estimatedTokens / (live.activeOutputMs / 1000)
    } else if (live.firstTokenAt != null && !isToolPaused) {
      const sinceFirstMs = Math.max(0, now - live.firstTokenAt)
      if (sinceFirstMs >= MIN_ROLLING_SPAN_MS && live.estimatedTokens >= 2) {
        tokensPerSec = live.estimatedTokens / (sinceFirstMs / 1000)
      }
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

    const bucketMap = new Map<number, number>()
    for (let i = 0; i < live.speedBuckets.length; i++) {
      const b = live.speedBuckets[i]!
      bucketMap.set(b.bucketStart, (bucketMap.get(b.bucketStart) ?? 0) + b.tokens)
    }

    const elapsedInNowBucketSec = Math.max(
      0.5,
      Math.min(1, (now - nowBucket) / SPEED_BUCKET_MS)
    )
    const raw: Array<Omit<SpeedBarPoint, 'normalizedHeight'>> = []
    for (let i = 0; i < safeSlots; i++) {
      const offsetFromRight = safeSlots - 1 - i
      const bucketStart = endBucket - offsetFromRight * SPEED_BUCKET_MS
      const rawTokens = bucketMap.get(bucketStart) ?? 0
      const isCurrentBucket = bucketStart === nowBucket && snapshot.mode === 'live'
      const rate =
        rawTokens > 0
          ? isCurrentBucket
            ? rawTokens / elapsedInNowBucketSec
            : rawTokens
          : 0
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
