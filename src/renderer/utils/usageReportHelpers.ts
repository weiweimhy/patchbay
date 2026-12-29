import type { EngineId, RateLimitInfo, RateLimitWindow } from '@shared/events'
import { pad2 } from '@shared/runtimeGuards'
import type {
  Project,
  UsageProjectBreakdown,
  UsageTimeGranularity,
  UsageTotals,
  UsageTrendBucket
} from '@shared/types'

export type UsageDatePreset = 'all' | 'today' | '7d' | '30d' | 'month' | 'custom'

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

export interface TrendLinePoint {
  bucket: UsageTrendBucket
  shortLabel: string
  x: number
  xPct: number
  totalY: number
  cachedY: number
  isZero: boolean
}

export interface TrendLineXTick {
  bucketKey: string
  label: string
  xPct: number
}

export interface TrendLineHitZone {
  bucketKey: string
  leftPct: number
  widthPct: number
}

export interface TrendLineChartModel {
  width: number
  height: number
  padTop: number
  padBottom: number
  padLeft: number
  padRight: number
  baselineY: number
  midY: number
  maxTokens: number
  midTokens: number
  points: TrendLinePoint[]
  totalLinePath: string
  totalAreaPath: string
  cachedLinePath: string
  cachedAreaPath: string
  xTicks: TrendLineXTick[]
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
  if (preset === 'month') {
    const start = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime()
    return { fromTs: start, toTs: endOfToday }
  }

  return {
    fromTs: parseLocalDateInput(customFromDate, false),
    toTs: parseLocalDateInput(customToDate, true)
  }
}

/**
 * Returns true when the active date selection represents a single calendar day
 * (enabling automatic 24-hour intraday curve mode, matching Cockpit Tools).
 */
export function isSingleDayDateSelection(
  preset: UsageDatePreset,
  customFromDate: string,
  customToDate: string
): boolean {
  if (preset === 'today') return true
  if (preset === 'custom') {
    const from = customFromDate.trim()
    const to = customToDate.trim()
    return /^\d{4}-\d{2}-\d{2}$/.test(from) && from === to
  }
  return false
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

function trimTrailingDecimalZeros(formatted: string): string {
  return formatted.includes('.') ? formatted.replace(/\.?0+$/, '') : formatted
}

export function formatTokenCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return '0'
  if (value >= 999_950_000) {
    const b = value / 1_000_000_000
    const digits = b >= 100 ? 0 : b >= 10 ? 1 : 2
    return `${trimTrailingDecimalZeros(b.toFixed(digits))}B`
  }
  if (value >= 999_950) {
    const m = value / 1_000_000
    const digits = m >= 100 ? 0 : m >= 10 ? 1 : 2
    return `${trimTrailingDecimalZeros(m.toFixed(digits))}M`
  }
  if (value >= 1_000) {
    return `${trimTrailingDecimalZeros((value / 1_000).toFixed(1))}k`
  }
  return String(Math.round(value))
}

export function formatContextWindow(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return '0'
  const rounded = Math.round(value)
  // Recognize standard binary power-of-2 context windows (e.g., 1,048,576 -> 1M, 524,288 -> 512k, 131,072 -> 128k)
  if (rounded >= 1_048_576 && rounded % 1_048_576 === 0) {
    return `${rounded / 1_048_576}M`
  }
  if (rounded >= 16_384 && rounded < 1_048_576 && rounded % 1024 === 0 && rounded % 1000 !== 0) {
    return `${rounded / 1024}k`
  }
  return formatTokenCompact(rounded)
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
  const safeInput = Math.max(0, totals.inputTokens)
  const safeCachedRead = Math.max(0, totals.cachedReadTokens)
  const safeCachedWrite = Math.max(0, totals.cachedWriteTokens)
  const safeOutput = Math.max(0, totals.outputTokens)
  const safeReasoning = Math.max(0, totals.reasoningTokens)

  // Both `agy` (normalized) and OpenAI/Codex use inclusive totals:
  // `inputTokens` includes cached read/write input, and `outputTokens` includes `reasoningTokens`.
  const uncachedInput = Math.max(0, safeInput - safeCachedRead - safeCachedWrite)
  const visibleOutput = Math.max(0, safeOutput - safeReasoning)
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
      tokens: safeCachedRead,
      color: 'var(--green)'
    },
    {
      key: 'cachedWrite',
      label: '缓存写入 (Cache Write)',
      tokens: safeCachedWrite,
      color: 'var(--cyan)'
    },
    {
      key: 'output',
      label: '可见输出 (Visible Output)',
      tokens: visibleOutput,
      color: 'var(--amber)'
    },
    {
      key: 'reasoning',
      label: '推理思考 (Reasoning)',
      tokens: safeReasoning,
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

  const years = new Set<string>()
  for (const b of trend) {
    const ym = /^(\d{4})-/.exec(b.bucketKey)
    if (ym) years.add(ym[1])
  }
  const spansMultipleYears = years.size > 1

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
    let shortLabel: string
    const hourMatch = /^\d{4}-\d{2}-\d{2}\s+(\d{2}:\d{2})$/.exec(bucket.bucketKey)
    if (hourMatch) {
      shortLabel = hourMatch[1]!
    } else if (spansMultipleYears && /^\d{4}-/.test(bucket.bucketKey)) {
      shortLabel = bucket.bucketKey.slice(2)
    } else {
      shortLabel = bucket.bucketKey.length > 7 ? bucket.bucketKey.slice(5) : bucket.bucketKey
    }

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

export function buildTrendLineChartModel(
  trend: ReadonlyArray<UsageTrendBucket>,
  dims?: {
    width?: number
    height?: number
    padTop?: number
    padBottom?: number
    padLeft?: number
    padRight?: number
    maxXTicks?: number
  }
): TrendLineChartModel {
  const width = dims?.width ?? 680
  const height = dims?.height ?? 148
  const padTop = dims?.padTop ?? 12
  const padBottom = dims?.padBottom ?? 10
  const padLeft = dims?.padLeft ?? 14
  const padRight = dims?.padRight ?? 14
  const maxXTicks = Math.max(2, dims?.maxXTicks ?? 7)
  const plotW = Math.max(1, width - padLeft - padRight)
  const plotH = Math.max(1, height - padTop - padBottom)
  const baselineY = padTop + plotH
  const midY = Math.round((padTop + plotH / 2) * 10) / 10

  if (trend.length === 0) {
    return {
      width,
      height,
      padTop,
      padBottom,
      padLeft,
      padRight,
      baselineY,
      midY,
      maxTokens: 0,
      midTokens: 0,
      points: [],
      totalLinePath: '',
      totalAreaPath: '',
      cachedLinePath: '',
      cachedAreaPath: '',
      xTicks: []
    }
  }

  const barModel = buildTrendChartModel(trend)
  const maxTokens = barModel.maxTokens
  const midTokens = barModel.midTokens
  const scaleMax = Math.max(1, maxTokens)
  const count = barModel.bars.length

  const points: TrendLinePoint[] = barModel.bars.map((bar, idx) => {
    const safeTotal = Math.max(0, bar.bucket.totalTokens)
    const safeCached = Math.max(0, Math.min(safeTotal, bar.bucket.cachedReadTokens))
    const xRatio = count === 1 ? 0.5 : idx / (count - 1)
    const x = Math.round((padLeft + xRatio * plotW) * 10) / 10
    const xPct = Math.round((x / width) * 1000) / 10
    const totalY = Math.round((padTop + (1 - safeTotal / scaleMax) * plotH) * 10) / 10
    const cachedY = Math.round((padTop + (1 - safeCached / scaleMax) * plotH) * 10) / 10
    return {
      bucket: bar.bucket,
      shortLabel: bar.shortLabel,
      x,
      xPct,
      totalY,
      cachedY,
      isZero: bar.isZero
    }
  })

  const buildLine = (coords: Array<{ x: number; y: number }>): string =>
    coords.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x},${pt.y}`).join(' ')

  const buildArea = (coords: Array<{ x: number; y: number }>): string => {
    if (coords.length < 2) return ''
    const first = coords[0]
    const last = coords[coords.length - 1]
    return `${buildLine(coords)} L${last.x},${baselineY} L${first.x},${baselineY} Z`
  }

  const totalCoords = points.map((p) => ({ x: p.x, y: p.totalY }))
  const cachedCoords = points.map((p) => ({ x: p.x, y: p.cachedY }))
  const totalLinePath = buildLine(totalCoords)
  const totalAreaPath = buildArea(totalCoords)
  const cachedLinePath = buildLine(cachedCoords)
  const cachedAreaPath = buildArea(cachedCoords)

  const xTicks: TrendLineXTick[] = []
  if (count <= maxXTicks) {
    for (const pt of points) {
      xTicks.push({ bucketKey: pt.bucket.bucketKey, label: pt.shortLabel, xPct: pt.xPct })
    }
  } else {
    const step = (count - 1) / (maxXTicks - 1)
    const seen = new Set<number>()
    for (let i = 0; i < maxXTicks; i++) {
      const idx = Math.min(count - 1, Math.round(i * step))
      if (seen.has(idx)) continue
      seen.add(idx)
      const pt = points[idx]
      xTicks.push({ bucketKey: pt.bucket.bucketKey, label: pt.shortLabel, xPct: pt.xPct })
    }
  }

  return {
    width,
    height,
    padTop,
    padBottom,
    padLeft,
    padRight,
    baselineY,
    midY,
    maxTokens,
    midTokens,
    points,
    totalLinePath,
    totalAreaPath,
    cachedLinePath,
    cachedAreaPath,
    xTicks
  }
}

export function computeTrendLineHitZones(
  points: ReadonlyArray<Pick<TrendLinePoint, 'bucket' | 'xPct'>>
): TrendLineHitZone[] {
  const count = points.length
  if (count === 0) return []
  if (count === 1) {
    return [{ bucketKey: points[0]!.bucket.bucketKey, leftPct: 0, widthPct: 100 }]
  }
  return points.map((pt, idx) => {
    const leftPct = idx === 0 ? 0 : (points[idx - 1]!.xPct + pt.xPct) / 2
    const rightPct = idx === count - 1 ? 100 : (pt.xPct + points[idx + 1]!.xPct) / 2
    const clampedLeft = Math.max(0, Math.min(100, Math.round(leftPct * 100) / 100))
    const clampedRight = Math.max(clampedLeft, Math.min(100, Math.round(rightPct * 100) / 100))
    return {
      bucketKey: pt.bucket.bucketKey,
      leftPct: clampedLeft,
      widthPct: Math.round((clampedRight - clampedLeft) * 100) / 100
    }
  })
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

export type QuotaAlertTone = 'ok' | 'warn' | 'danger'

export const QUOTA_LOW_WATERMARK_USED_PCT = 80
export const QUOTA_WARN_USED_PCT = 65

export function formatRawQuotaUsedPercent(usedPercent: number): number {
  const safe = Number.isFinite(usedPercent) ? usedPercent : 0
  return Math.max(0, Math.round(safe))
}

export function formatQuotaWindowPercentages(usedPercent: number): {
  usedPct: number
  remainingPct: number
} {
  const usedPct = Math.min(100, formatRawQuotaUsedPercent(usedPercent))
  return {
    usedPct,
    remainingPct: 100 - usedPct
  }
}

/**
 * Evaluates visual severity for a quota window.
 * Unified P8.2 threshold: `usedPercent >= 80` (remaining `<= 20%`) or `spendControlReached === true` -> `'danger'`.
 */
export function evaluateQuotaWindowTone(
  usedPercent: number,
  spendControlReached?: boolean | null
): QuotaAlertTone {
  if (spendControlReached === true) return 'danger'
  const { usedPct } = formatQuotaWindowPercentages(usedPercent)
  if (usedPct >= QUOTA_LOW_WATERMARK_USED_PCT) return 'danger'
  if (usedPct >= QUOTA_WARN_USED_PCT) return 'warn'
  return 'ok'
}

function isWindowLowWatermark(win: RateLimitWindow | undefined): boolean {
  if (!win) return false
  return formatQuotaWindowPercentages(win.usedPercent).usedPct >= QUOTA_LOW_WATERMARK_USED_PCT
}

/**
 * Returns true when an engine's quota snapshot hits the unified low-watermark warning threshold
 * (`usedPercent >= 80` / remaining `<= 20%`), `spendControlReached === true`, or `ordinaryUsageAllowed === false`.
 */
export function isQuotaLowWatermark(rateLimit: RateLimitInfo | null | undefined): boolean {
  if (!rateLimit) return false
  if (rateLimit.spendControlReached === true || rateLimit.ordinaryUsageAllowed === false) {
    return true
  }
  if (isWindowLowWatermark(rateLimit.primary) || isWindowLowWatermark(rateLimit.secondary)) {
    return true
  }
  if (
    rateLimit.individualLimit &&
    Number.isFinite(rateLimit.individualLimit.remainingPercent) &&
    rateLimit.individualLimit.remainingPercent <= 100 - QUOTA_LOW_WATERMARK_USED_PCT
  ) {
    return true
  }
  if (rateLimit.groups) {
    for (const group of rateLimit.groups) {
      if (group.spendControlReached === true) return true
      if (isWindowLowWatermark(group.primary) || isWindowLowWatermark(group.secondary)) return true
      if (
        group.individualLimit &&
        Number.isFinite(group.individualLimit.remainingPercent) &&
        group.individualLimit.remainingPercent <= 100 - QUOTA_LOW_WATERMARK_USED_PCT
      ) {
        return true
      }
    }
  }
  return false
}

/**
 * Formats a concise Chinese reset countdown from a Unix second/millisecond timestamp.
 */
export function formatResetCountdown(
  resetsAt: number | null | undefined,
  now = Date.now()
): string | null {
  if (!resetsAt || !Number.isFinite(resetsAt) || resetsAt <= 0) return null
  const targetMs = resetsAt < 10_000_000_000 ? resetsAt * 1000 : resetsAt
  const diffMs = targetMs - now
  if (diffMs <= 0) return '即将重置'
  const totalMins = Math.ceil(diffMs / 60_000)
  if (totalMins < 60) return `${totalMins} 分钟后`
  const days = Math.floor(totalMins / 1440)
  const hours = Math.floor((totalMins % 1440) / 60)
  const mins = totalMins % 60
  if (days > 0) {
    return hours > 0 ? `${days} 天 ${hours} 小时后` : `${days} 天后`
  }
  return mins > 0 ? `${hours} 小时 ${mins} 分钟后` : `${hours} 小时后`
}

function formatCompactWindowShort(mins: number): string {
  if (!Number.isFinite(mins) || mins <= 0) return '配额'
  if (mins >= 10_080 && mins % 10_080 === 0) return mins === 10_080 ? '周' : `${mins / 10_080}周`
  if (mins >= 1_440 && mins % 1_440 === 0) return `${mins / 1_440}d`
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`
  return `${Math.round(mins)}m`
}

/**
 * Formats concise per-group quota summary lines for tooltips and cards.
 */
export function buildQuotaGroupSummaryLines(
  rateLimit: RateLimitInfo | null | undefined,
  now = Date.now()
): string[] {
  if (!rateLimit?.groups || rateLimit.groups.length === 0) return []
  const lines: string[] = []
  for (const group of rateLimit.groups) {
    const winParts: string[] = []
    for (const win of [group.primary, group.secondary]) {
      if (!win) continue
      const { remainingPct } = formatQuotaWindowPercentages(win.usedPercent)
      const label = formatCompactWindowShort(win.windowDurationMins)
      const countdown = formatResetCountdown(win.resetsAt, now)
      winParts.push(`${label} 剩余 ${remainingPct}%${countdown ? `（${countdown}）` : ''}`)
    }
    if (group.spendControlReached === true) {
      winParts.push('已达消费限额')
    } else if (group.individualLimit) {
      winParts.push(`个人限额剩余 ${Math.round(group.individualLimit.remainingPercent)}%`)
    }
    if (winParts.length > 0) {
      lines.push(`${group.name}：${winParts.join(' / ')}`)
    }
  }
  return lines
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

export function clampPageToTotal(page: number, pageSize: number, totalRecords: number): number {
  const safeSize = Math.max(1, Math.floor(pageSize))
  const safeTotal = Math.max(0, Math.floor(totalRecords))
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeSize))
  return Math.min(totalPages, Math.max(1, Math.floor(page)))
}

export interface ProjectSelectOption {
  id: string
  label: string
  deleted: boolean
}

export function resolveProjectFilterOptions(
  projects: ReadonlyArray<Pick<Project, 'id' | 'name'>>,
  reportByProject: ReadonlyArray<Pick<UsageProjectBreakdown, 'projectId' | 'projectName'>>,
  selectedProjectId: string
): { options: ProjectSelectOption[]; selectedDeletedLabel: string | null } {
  const options: ProjectSelectOption[] = projects.map((p) => ({
    id: p.id,
    label: p.name,
    deleted: false
  }))
  const trimmedId = selectedProjectId.trim()
  if (!trimmedId || projects.some((p) => p.id === trimmedId)) {
    return { options, selectedDeletedLabel: null }
  }
  const historical = reportByProject.find((p) => p.projectId === trimmedId)
  const baseName = historical?.projectName?.trim() || trimmedId.slice(0, 8)
  const label = `${baseName}（已删除）`
  options.unshift({ id: trimmedId, label, deleted: true })
  return { options, selectedDeletedLabel: label }
}

function formatLocalDate(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function resolveBucketDrillDateRange(
  bucket: Pick<UsageTrendBucket, 'bucketKey' | 'bucketStartTs'>,
  granularity: UsageTimeGranularity
): { fromDate: string; toDate: string } | null {
  if (granularity === 'hour') {
    return null
  }
  if (granularity === 'day') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(bucket.bucketKey.trim())) {
      const dateStr = bucket.bucketKey.trim()
      return { fromDate: dateStr, toDate: dateStr }
    }
    if (Number.isFinite(bucket.bucketStartTs) && bucket.bucketStartTs > 0) {
      const dateStr = formatLocalDate(bucket.bucketStartTs)
      return { fromDate: dateStr, toDate: dateStr }
    }
    return null
  }
  if (!Number.isFinite(bucket.bucketStartTs) || bucket.bucketStartTs <= 0) {
    return null
  }
  const start = new Date(bucket.bucketStartTs)
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6)
  return {
    fromDate: formatLocalDate(start.getTime()),
    toDate: formatLocalDate(end.getTime())
  }
}

export function formatContextUsageCell(
  contextUsed: number | null | undefined,
  contextWindow: number | null | undefined
): string {
  const hasUsed = typeof contextUsed === 'number' && Number.isFinite(contextUsed) && contextUsed >= 0
  const hasWindow =
    typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
  if (!hasUsed && !hasWindow) return '—'
  if (hasUsed && hasWindow) {
    const pct = Math.min(100, Math.round((contextUsed / contextWindow) * 100))
    return `${formatTokenCompact(contextUsed)} / ${formatContextWindow(contextWindow)} (${pct}%)`
  }
  if (hasUsed) return formatTokenCompact(contextUsed)
  return `— / ${formatContextWindow(contextWindow)}`
}

interface DownloadAnchorLike {
  href: string
  download: string
  style: Record<string, string>
  click: () => void
}

interface DownloadDocumentLike {
  body?: {
    appendChild: (node: DownloadAnchorLike) => void
    removeChild: (node: DownloadAnchorLike) => void
  } | null
  createElement?: (tag: string) => DownloadAnchorLike
}

export function triggerBrowserBlobDownload(
  fileName: string,
  content: string,
  mimeType: string
): boolean {
  const doc = (globalThis as { document?: DownloadDocumentLike }).document
  if (
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    !doc ||
    typeof doc.createElement !== 'function' ||
    !doc.body
  ) {
    return false
  }
  let objectUrl: string | null = null
  try {
    const blob = new Blob([content], { type: mimeType })
    objectUrl = URL.createObjectURL(blob)
    const link = doc.createElement('a')
    link.href = objectUrl
    link.download = fileName
    link.style.display = 'none'
    doc.body.appendChild(link)
    link.click()
    doc.body.removeChild(link)
    return true
  } catch {
    return false
  } finally {
    if (objectUrl && typeof URL.revokeObjectURL === 'function') {
      const urlToRevoke = objectUrl
      setTimeout(() => {
        try {
          URL.revokeObjectURL(urlToRevoke)
        } catch {
          // ignore
        }
      }, 1000)
    }
  }
}

export type SortDirection = 'asc' | 'desc'

export function sortUsageRows<T>(
  rows: ReadonlyArray<T>,
  getValue: (row: T) => string | number | null | undefined,
  direction: SortDirection
): T[] {
  const factor = direction === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const va = getValue(a)
    const vb = getValue(b)
    const aNull = va === null || va === undefined || va === ''
    const bNull = vb === null || vb === undefined || vb === ''
    if (aNull && bNull) return 0
    if (aNull) return 1
    if (bNull) return -1
    if (typeof va === 'number' && typeof vb === 'number') {
      return (va - vb) * factor
    }
    return String(va).localeCompare(String(vb), 'zh-CN', { numeric: true }) * factor
  })
}
