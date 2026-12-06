import type { EngineId } from '@shared/events'
import type { UsageTotals, UsageTrendBucket } from '@shared/types'

export type UsageDatePreset = 'all' | 'today' | '7d' | '30d' | 'custom'

export interface TokenSegmentItem {
  key: 'uncachedInput' | 'cachedRead' | 'cachedWrite' | 'output' | 'reasoning'
  label: string
  tokens: number
  ratio: number
  color: string
}

export interface StackedBarSegmentItem extends TokenSegmentItem {
  flexGrow: number
}

export interface TrendBarMetric {
  bucket: UsageTrendBucket
  shortLabel: string
  totalHeightPct: number
  cachedHeightPct: number
  isZero: boolean
}

export interface TrendChartModel {
  maxTokens: number
  midTokens: number
  bars: TrendBarMetric[]
}

export interface EngineModelPair {
  engine: EngineId
  model: string
}

export interface PaginationInfo {
  page: number
  pageSize: number
  totalRecords: number
  totalPages: number
  rangeStart: number
  rangeEnd: number
  hasPrev: boolean
  hasNext: boolean
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function parseLocalDateInput(dateStr: string, endOfDay: boolean): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2]) - 1
  const day = Number(m[3])
  const d = endOfDay
    ? new Date(year, month, day, 23, 59, 59, 999)
    : new Date(year, month, day, 0, 0, 0, 0)
  return Number.isFinite(d.getTime()) ? d.getTime() : null
}

export function resolveDateRange(
  preset: UsageDatePreset,
  customFromDate: string,
  customToDate: string,
  now = Date.now()
): { fromTs: number | null; toTs: number | null } {
  if (preset === 'all') {
    return { fromTs: null, toTs: null }
  }
  const d = new Date(now)
  const startOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()
  const endOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime()

  if (preset === 'today') {
    return { fromTs: startOfToday, toTs: endOfToday }
  }
  if (preset === '7d') {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 6, 0, 0, 0, 0).getTime()
    return { fromTs: start, toTs: endOfToday }
  }
  if (preset === '30d') {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 29, 0, 0, 0, 0).getTime()
    return { fromTs: start, toTs: endOfToday }
  }

  return {
    fromTs: parseLocalDateInput(customFromDate, false),
    toTs: parseLocalDateInput(customToDate, true)
  }
}

export function validateCustomDateRange(
  preset: UsageDatePreset,
  customFromDate: string,
  customToDate: string
): string | null {
  if (preset !== 'custom') return null
  const fromTs = parseLocalDateInput(customFromDate, false)
  const toTs = parseLocalDateInput(customToDate, true)
  if (fromTs !== null && toTs !== null && fromTs > toTs) {
    return '开始日期不能晚于结束日期，请调整自定义日期范围。'
  }
  return null
}

export function formatTokenCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

export function formatTokenExact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0'
  return Math.round(value).toLocaleString('en-US')
}

export function formatPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '0.0%'
  const clamped = Math.max(0, Math.min(1, ratio))
  return `${(clamped * 100).toFixed(digits)}%`
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(sec >= 10 ? 1 : 2)} s`
  const mins = Math.floor(sec / 60)
  const remSec = Math.round(sec % 60)
  return `${mins}m ${remSec}s`
}

export function formatWindowDurationMins(mins: number | null | undefined): string {
  if (!mins || !Number.isFinite(mins) || mins <= 0) return '窗口'
  if (mins % 1440 === 0) return `${mins / 1440} 天窗口`
  if (mins % 60 === 0) return `${mins / 60} 小时窗口`
  return `${mins} 分钟窗口`
}

export function formatTimestampShort(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '—'
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * Handles both Unix seconds (e.g. Codex resetsAt = 1796889440) and Unix milliseconds.
 */
export function formatResetTime(resetsAt: number | null | undefined): string {
  if (!resetsAt || !Number.isFinite(resetsAt) || resetsAt <= 0) return '—'
  const ms = resetsAt < 10_000_000_000 ? resetsAt * 1000 : resetsAt
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function buildTokenBreakdownSegments(totals: UsageTotals): TokenSegmentItem[] {
  const uncachedInput = Math.max(0, totals.inputTokens - totals.cachedReadTokens)
  const rawItems: Array<Omit<TokenSegmentItem, 'ratio'>> = [
    {
      key: 'uncachedInput',
      label: '未命中输入 (Uncached Input)',
      tokens: uncachedInput,
      color: 'var(--accent)'
    },
    {
      key: 'cachedRead',
      label: '缓存读取 (Cache Read)',
      tokens: Math.max(0, totals.cachedReadTokens),
      color: 'var(--green)'
    },
    {
      key: 'cachedWrite',
      label: '缓存写入 (Cache Write)',
      tokens: Math.max(0, totals.cachedWriteTokens),
      color: 'var(--cyan)'
    },
    {
      key: 'output',
      label: '输出 (Output)',
      tokens: Math.max(0, totals.outputTokens),
      color: 'var(--amber)'
    },
    {
      key: 'reasoning',
      label: '推理思考 (Reasoning)',
      tokens: Math.max(0, totals.reasoningTokens),
      color: 'var(--purple)'
    }
  ]

  const sum = rawItems.reduce((acc, item) => acc + item.tokens, 0)
  return rawItems.map((item) => ({
    ...item,
    ratio: sum > 0 ? item.tokens / sum : 0
  }))
}

/**
 * Returns positive-token segments with exact token counts as `flexGrow` weights.
 * Paired with `flex-basis: 0; min-width: 3px; gap: 1px` in CSS, segments never
 * overflow 100% container width even when multiple tiny segments coexist.
 */
export function buildStackedBarSegments(
  segments: ReadonlyArray<TokenSegmentItem>
): StackedBarSegmentItem[] {
  return segments
    .filter((seg) => Number.isFinite(seg.tokens) && seg.tokens > 0)
    .map((seg) => ({
      ...seg,
      flexGrow: seg.tokens
    }))
}

export function buildTrendChartModel(trend: ReadonlyArray<UsageTrendBucket>): TrendChartModel {
  if (trend.length === 0) {
    return { maxTokens: 0, midTokens: 0, bars: [] }
  }
  const maxTokens = Math.max(0, ...trend.map((b) => Math.max(0, b.totalTokens)))
  const scaleMax = Math.max(1, maxTokens)
  const midTokens = Math.round(maxTokens / 2)

  const bars: TrendBarMetric[] = trend.map((bucket) => {
    const safeTotal = Math.max(0, bucket.totalTokens)
    const safeCached = Math.max(0, bucket.cachedReadTokens)
    const isZero = safeTotal <= 0
    const rawTotalPct = (safeTotal / scaleMax) * 100
    const totalHeightPct = isZero
      ? 0
      : Math.round(Math.max(4, Math.min(100, rawTotalPct)) * 10) / 10
    const cachedRatio = safeTotal > 0 ? Math.max(0, Math.min(1, safeCached / safeTotal)) : 0
    const cachedHeightPct = Math.round(cachedRatio * 1000) / 10
    const shortLabel =
      bucket.bucketKey.length > 7 ? bucket.bucketKey.slice(5) : bucket.bucketKey

    return {
      bucket,
      shortLabel,
      totalHeightPct,
      cachedHeightPct,
      isZero
    }
  })

  return { maxTokens, midTokens, bars }
}

export function resolveModelsForEngine(
  knownPairs: ReadonlyArray<EngineModelPair>,
  selectedEngine: EngineId | '',
  currentModel: string
): string[] {
  const set = new Set<string>()
  for (const item of knownPairs) {
    if (!item.model) continue
    if (!selectedEngine || item.engine === selectedEngine) {
      set.add(item.model)
    }
  }
  const trimmed = currentModel.trim()
  if (trimmed) {
    set.add(trimmed)
  }
  return [...set].sort()
}

export function shouldClearModelOnEngineChange(
  knownPairs: ReadonlyArray<EngineModelPair>,
  nextEngine: EngineId | '',
  currentModel: string
): boolean {
  const trimmed = currentModel.trim()
  if (!trimmed || !nextEngine) return false
  const belongsToNext = knownPairs.some(
    (item) => item.engine === nextEngine && item.model === trimmed
  )
  return !belongsToNext
}

export function formatQuotaWindowPercentages(usedPercent: number): {
  usedPct: number
  remainingPct: number
} {
  const safe = Number.isFinite(usedPercent) ? usedPercent : 0
  const usedPct = Math.max(0, Math.min(100, Math.round(safe)))
  return {
    usedPct,
    remainingPct: 100 - usedPct
  }
}

export function getPaginationInfo(
  page: number,
  pageSize: number,
  totalRecords: number
): PaginationInfo {
  const safeSize = Math.max(1, Math.floor(pageSize))
  const safeTotal = Math.max(0, Math.floor(totalRecords))
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeSize))
  const safePage = Math.min(totalPages, Math.max(1, Math.floor(page)))
  const rangeStart = safeTotal === 0 ? 0 : (safePage - 1) * safeSize + 1
  const rangeEnd = safeTotal === 0 ? 0 : Math.min(safeTotal, safePage * safeSize)
  return {
    page: safePage,
    pageSize: safeSize,
    totalRecords: safeTotal,
    totalPages,
    rangeStart,
    rangeEnd,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages
  }
}
