import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { UsageTrendBucket } from '@shared/types'
import { buildMonotoneSvgPath, computeNiceAxisMax } from '../utils/usageMonotoneMath'
import {
  formatPercent,
  formatTokenCompact,
  formatTokenExact
} from '../utils/usageReportHelpers'

export type UsageTrendMetric =
  | 'totalTokens'
  | 'inputTokens'
  | 'cachedReadTokens'
  | 'outputTokens'
  | 'reasoningTokens'
  | 'turnCount'

const METRIC_META: Record<
  UsageTrendMetric,
  { label: string; color: string; isCount?: boolean }
> = {
  totalTokens: { label: '总 Tokens', color: 'var(--accent)' },
  inputTokens: { label: '输入 Tokens', color: 'var(--accent)' },
  cachedReadTokens: { label: '缓存读取', color: 'var(--green)' },
  outputTokens: { label: '输出 Tokens', color: 'var(--amber)' },
  reasoningTokens: { label: '推理思考', color: 'var(--purple)' },
  turnCount: { label: '请求步数', color: 'var(--cyan)', isCount: true }
}

const METRIC_OPTIONS: UsageTrendMetric[] = [
  'totalTokens',
  'inputTokens',
  'cachedReadTokens',
  'outputTokens',
  'reasoningTokens',
  'turnCount'
]

export function extractTrendMetricValue(
  bucket: UsageTrendBucket,
  metric: UsageTrendMetric
): number {
  switch (metric) {
    case 'inputTokens':
      return Math.max(0, bucket.inputTokens)
    case 'cachedReadTokens':
      return Math.max(0, bucket.cachedReadTokens)
    case 'outputTokens':
      return Math.max(0, bucket.outputTokens)
    case 'reasoningTokens':
      return Math.max(0, bucket.reasoningTokens)
    case 'turnCount':
      return Math.max(0, bucket.turnCount)
    case 'totalTokens':
    default:
      return Math.max(0, bucket.totalTokens)
  }
}

function formatShortAxisBucketLabel(bucketKey: string, spansMultipleYears: boolean): string {
  const hourMatch = /^\d{4}-\d{2}-\d{2}\s+(\d{2}:\d{2})$/.exec(bucketKey)
  if (hourMatch) return hourMatch[1]!
  if (spansMultipleYears && /^\d{4}-/.test(bucketKey)) return bucketKey.slice(2)
  return bucketKey.length > 7 ? bucketKey.slice(5) : bucketKey
}

export interface UsageTrendLineChartProps {
  trend: ReadonlyArray<UsageTrendBucket>
  hoveredBucket: UsageTrendBucket | null
  formatTokens: (value: number | null | undefined) => string
  onHoverBucket: (bucket: UsageTrendBucket | null) => void
  onDrillBucket: (bucket: UsageTrendBucket) => void
  metric?: UsageTrendMetric
  onMetricChange?: (metric: UsageTrendMetric) => void
  showCumulative?: boolean
  isHourly?: boolean
  allowDrill?: boolean
  showMetricSelector?: boolean
}

const CHART_HEIGHT = 186
const DEFAULT_PLOT_WIDTH = 680
const PAD_TOP = 24
const PAD_BOTTOM = 12
const PAD_LEFT = 14
const PAD_RIGHT = 14

export const UsageTrendLineChart: React.FC<UsageTrendLineChartProps> = ({
  trend,
  hoveredBucket,
  formatTokens,
  onHoverBucket,
  onDrillBucket,
  metric: controlledMetric,
  onMetricChange,
  showCumulative = true,
  isHourly = false,
  allowDrill = true,
  showMetricSelector = false
}) => {
  const gradPrefix = useId().replace(/:/g, '')
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const [plotWidth, setPlotWidth] = useState(DEFAULT_PLOT_WIDTH)
  const [localMetric, setLocalMetric] = useState<UsageTrendMetric>('totalTokens')
  const [focusIdx, setFocusIdx] = useState<number | null>(null)

  const metric = controlledMetric ?? localMetric
  const meta = METRIC_META[metric]
  const handleMetricSelect = (next: UsageTrendMetric) => {
    setLocalMetric(next)
    onMetricChange?.(next)
  }

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const syncWidth = () => {
      const next = Math.round(el.clientWidth)
      if (next >= 120) setPlotWidth(next)
    }
    syncWidth()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncWidth)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const formatMetricVal = (val: number) =>
    meta.isCount ? val.toLocaleString('en-US') : formatTokens(val)
  const formatMetricCompact = (val: number) =>
    meta.isCount ? val.toLocaleString('en-US') : formatTokenCompact(val)

  const chart = useMemo(() => {
    const width = plotWidth
    const height = CHART_HEIGHT
    const plotW = Math.max(1, width - PAD_LEFT - PAD_RIGHT)
    const plotH = Math.max(1, height - PAD_TOP - PAD_BOTTOM)
    const baselineY = PAD_TOP + plotH
    const midY = Math.round((PAD_TOP + plotH / 2) * 10) / 10

    if (trend.length === 0) {
      return {
        width,
        height,
        baselineY,
        midY,
        axisMax: 0,
        axisMid: 0,
        cumulativeTotal: 0,
        points: [] as Array<{
          index: number
          bucket: UsageTrendBucket
          shortLabel: string
          value: number
          cachedVal: number
          cumulative: number
          x: number
          xPct: number
          y: number
          cachedY: number
          cumY: number
        }>,
        peak: null as null | {
          index: number
          value: number
          x: number
          y: number
        },
        linePath: '',
        areaPath: '',
        cachedLinePath: '',
        cumulativeLinePath: '',
        xTicks: [] as Array<{ bucketKey: string; label: string; xPct: number }>
      }
    }

    const years = new Set<string>()
    for (const b of trend) {
      const ym = /^(\d{4})-/.exec(b.bucketKey)
      if (ym) years.add(ym[1]!)
    }
    const spansMultipleYears = years.size > 1

    const values = trend.map((b) => extractTrendMetricValue(b, metric))
    const rawMax = values.reduce((a, b) => Math.max(a, b), 0)
    const axisMax = rawMax > 0 ? computeNiceAxisMax(rawMax) : 0
    const axisMid = axisMax > 0 ? Math.round(axisMax / 2) : 0
    const scaleMax = Math.max(1, axisMax)

    let runningCumulative = 0
    const cumulativeValues = values.map((v) => {
      runningCumulative += v
      return runningCumulative
    })
    const cumulativeTotal = runningCumulative
    const cumScaleMax = Math.max(1, cumulativeTotal)
    const count = trend.length

    let peak: { index: number; value: number; x: number; y: number } | null = null
    const points = trend.map((bucket, idx) => {
      const val = values[idx]!
      const cachedVal = Math.max(0, Math.min(val, bucket.cachedReadTokens))
      const cumVal = cumulativeValues[idx]!
      const xRatio = count === 1 ? 0.5 : idx / (count - 1)
      const x = Math.round((PAD_LEFT + xRatio * plotW) * 10) / 10
      const xPct = Math.round((x / width) * 1000) / 10
      const y = Math.round((PAD_TOP + (1 - val / scaleMax) * plotH) * 10) / 10
      const cachedY = Math.round((PAD_TOP + (1 - cachedVal / scaleMax) * plotH) * 10) / 10
      const cumY = Math.round((PAD_TOP + (1 - cumVal / cumScaleMax) * plotH) * 10) / 10

      if (val > 0 && (!peak || val > peak.value)) {
        peak = { index: idx, value: val, x, y }
      }

      return {
        index: idx,
        bucket,
        shortLabel: formatShortAxisBucketLabel(bucket.bucketKey, spansMultipleYears),
        value: val,
        cachedVal,
        cumulative: cumVal,
        x,
        xPct,
        y,
        cachedY,
        cumY
      }
    })

    const mainCoords = points.map((p) => ({ x: p.x, y: p.y }))
    const linePath = points.length >= 2 ? buildMonotoneSvgPath(mainCoords, PAD_TOP, baselineY) : ''
    const areaPath =
      linePath && points.length >= 2
        ? `${linePath} L ${points[points.length - 1]!.x.toFixed(2)} ${baselineY.toFixed(2)} L ${points[0]!.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
        : ''

    const cachedCoords = points.map((p) => ({ x: p.x, y: p.cachedY }))
    const cachedLinePath =
      metric === 'totalTokens' && points.length >= 2
        ? buildMonotoneSvgPath(cachedCoords, PAD_TOP, baselineY)
        : ''

    const cumCoords = points.map((p) => ({ x: p.x, y: p.cumY }))
    const cumulativeLinePath =
      showCumulative && points.length >= 2 && cumulativeTotal > 0
        ? buildMonotoneSvgPath(cumCoords, PAD_TOP, baselineY)
        : ''

    const maxTicks = isHourly ? 7 : Math.max(4, Math.min(8, Math.floor(plotW / 84) + 1))
    const xTicks: Array<{ bucketKey: string; label: string; xPct: number }> = []
    if (count <= maxTicks) {
      for (const pt of points) {
        xTicks.push({ bucketKey: pt.bucket.bucketKey, label: pt.shortLabel, xPct: pt.xPct })
      }
    } else {
      const step = (count - 1) / (maxTicks - 1)
      const seen = new Set<number>()
      for (let i = 0; i < maxTicks; i += 1) {
        const idx = Math.min(count - 1, Math.round(i * step))
        if (seen.has(idx)) continue
        seen.add(idx)
        const pt = points[idx]!
        xTicks.push({ bucketKey: pt.bucket.bucketKey, label: pt.shortLabel, xPct: pt.xPct })
      }
    }

    return {
      width,
      height,
      baselineY,
      midY,
      axisMax,
      axisMid,
      cumulativeTotal,
      points,
      peak,
      linePath,
      areaPath,
      cachedLinePath,
      cumulativeLinePath,
      xTicks
    }
  }, [trend, plotWidth, metric, showCumulative, isHourly])

  const hitZones = useMemo(() => {
    const pts = chart.points
    const count = pts.length
    if (count === 0) return []
    if (count === 1) return [{ bucketKey: pts[0]!.bucket.bucketKey, leftPct: 0, widthPct: 100 }]
    return pts.map((pt, idx) => {
      const leftPct = idx === 0 ? 0 : (pts[idx - 1]!.xPct + pt.xPct) / 2
      const rightPct = idx === count - 1 ? 100 : (pt.xPct + pts[idx + 1]!.xPct) / 2
      const clampedLeft = Math.max(0, Math.min(100, Math.round(leftPct * 100) / 100))
      const clampedRight = Math.max(clampedLeft, Math.min(100, Math.round(rightPct * 100) / 100))
      return {
        bucketKey: pt.bucket.bucketKey,
        leftPct: clampedLeft,
        widthPct: Math.round((clampedRight - clampedLeft) * 100) / 100
      }
    })
  }, [chart.points])

  const activePoint = useMemo(() => {
    if (hoveredBucket) {
      const found = chart.points.find((p) => p.bucket.bucketKey === hoveredBucket.bucketKey)
      if (found) return found
    }
    if (focusIdx !== null && chart.points[focusIdx]) {
      return chart.points[focusIdx]!
    }
    return null
  }, [hoveredBucket, focusIdx, chart.points])

  const handleKeyDown = (e: React.KeyboardEvent, idx: number) => {
    const last = chart.points.length - 1
    if (last < 0) return
    if (e.key === 'Enter' || e.key === ' ') {
      if (allowDrill && !isHourly) {
        e.preventDefault()
        onDrillBucket(chart.points[idx]!.bucket)
      }
      return
    }
    let nextIdx: number | null = null
    if (e.key === 'ArrowLeft') nextIdx = Math.max(0, idx - 1)
    else if (e.key === 'ArrowRight') nextIdx = Math.min(last, idx + 1)
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = last
    else if (e.key === 'Escape') {
      setFocusIdx(null)
      onHoverBucket(null)
      return
    }
    if (nextIdx !== null) {
      e.preventDefault()
      setFocusIdx(nextIdx)
      onHoverBucket(chart.points[nextIdx]!.bucket)
    }
  }

  const areaGradId = `${gradPrefix}-area`
  const tooltipAlignRight = activePoint !== null && activePoint.xPct > 56

  return (
    <div className="usage-chart-wrap">
      {showMetricSelector && (
        <div className="usage-metric-strip">
          <div className="usage-metric-pills" role="group" aria-label="曲线指标切换">
            {METRIC_OPTIONS.map((id) => (
              <button
                key={id}
                type="button"
                className={`ghost usage-metric-pill${metric === id ? ' active' : ''}`}
                onClick={() => handleMetricSelect(id)}
              >
                {METRIC_META[id].label}
              </button>
            ))}
          </div>
          {showCumulative && chart.cumulativeTotal > 0 && (
            <div className="usage-trend-legend" style={{ marginLeft: 'auto' }}>
              <span className="usage-legend-item">
                <i style={{ background: meta.color }} />
                {isHourly ? '每小时用量' : '时段用量'}
              </span>
              {metric === 'totalTokens' && (
                <span className="usage-legend-item">
                  <i style={{ background: 'var(--green)' }} />
                  缓存读取
                </span>
              )}
              <span className="usage-legend-item">
                <i className="is-dashed" style={{ background: 'var(--text-1)' }} />
                累计 ({formatMetricCompact(chart.cumulativeTotal)})
              </span>
            </div>
          )}
        </div>
      )}

      <div
        className="usage-line-chart"
        role="img"
        aria-label={isHourly ? '每日 24 小时 Token 消耗曲线' : '多日 Token 消耗趋势曲线'}
      >
        <div className="usage-bar-yaxis usage-line-yaxis usage-line-yaxis-tall" aria-hidden="true">
          <span>{formatMetricCompact(chart.axisMax)}</span>
          <span>{formatMetricCompact(chart.axisMid)}</span>
          <span>0</span>
        </div>
        <div className="usage-line-plot">
          <div className="usage-line-canvas usage-line-canvas-tall" ref={canvasRef}>
            <svg
              className="usage-line-svg"
              viewBox={`0 0 ${chart.width} ${chart.height}`}
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={meta.color} stopOpacity="0.24" />
                  <stop offset="100%" stopColor={meta.color} stopOpacity="0.01" />
                </linearGradient>
              </defs>
              <line
                x1={PAD_LEFT}
                y1={PAD_TOP}
                x2={chart.width - PAD_RIGHT}
                y2={PAD_TOP}
                className="usage-line-grid top"
              />
              <line
                x1={PAD_LEFT}
                y1={chart.midY}
                x2={chart.width - PAD_RIGHT}
                y2={chart.midY}
                className="usage-line-grid mid"
              />
              <line
                x1={PAD_LEFT}
                y1={chart.baselineY}
                x2={chart.width - PAD_RIGHT}
                y2={chart.baselineY}
                className="usage-line-grid base"
              />

              {chart.areaPath && <path d={chart.areaPath} fill={`url(#${areaGradId})`} />}

              {chart.cumulativeLinePath && (
                <path
                  d={chart.cumulativeLinePath}
                  fill="none"
                  stroke="var(--text-2)"
                  strokeOpacity={0.55}
                  strokeWidth={1.5}
                  strokeDasharray="4 4"
                  strokeLinecap="round"
                />
              )}

              {chart.cachedLinePath && (
                <path
                  d={chart.cachedLinePath}
                  fill="none"
                  stroke="var(--green)"
                  strokeWidth={1.6}
                  strokeOpacity={0.85}
                  strokeLinecap="round"
                />
              )}

              {chart.linePath && (
                <path
                  d={chart.linePath}
                  fill="none"
                  stroke={meta.color}
                  strokeWidth={2.2}
                  strokeLinecap="round"
                />
              )}

              {chart.peak && (
                <g className="usage-line-peak">
                  <circle cx={chart.peak.x} cy={chart.peak.y} r={4} fill={meta.color} />
                  <text
                    x={Math.max(
                      PAD_LEFT + 28,
                      Math.min(chart.width - PAD_RIGHT - 28, chart.peak.x)
                    )}
                    y={Math.max(12, chart.peak.y - 9)}
                    textAnchor="middle"
                  >
                    {formatMetricCompact(chart.peak.value)}
                  </text>
                </g>
              )}
            </svg>

            <div className="usage-line-overlay">
              {chart.points.map((pt) => {
                const isActive = activePoint?.bucket.bucketKey === pt.bucket.bucketKey
                const yTopPct = (pt.y / chart.height) * 100
                const cachedTopPct = (pt.cachedY / chart.height) * 100
                const showRestDot = chart.points.length <= 32 && pt.value > 0
                return (
                  <React.Fragment key={pt.bucket.bucketKey}>
                    {isActive && (
                      <span
                        className="usage-line-guide"
                        style={{ left: `${pt.xPct}%` }}
                        aria-hidden="true"
                      />
                    )}
                    {(showRestDot || isActive || chart.points.length === 1) && (
                      <span
                        className={`usage-line-dot total ${isActive ? 'active' : ''}`}
                        style={{
                          left: `${pt.xPct}%`,
                          top: `${yTopPct}%`,
                          background: meta.color
                        }}
                        aria-hidden="true"
                      />
                    )}
                    {metric === 'totalTokens' &&
                      pt.bucket.cachedReadTokens > 0 &&
                      (showRestDot || isActive) && (
                        <span
                          className={`usage-line-dot cached ${isActive ? 'active' : ''}`}
                          style={{ left: `${pt.xPct}%`, top: `${cachedTopPct}%` }}
                          aria-hidden="true"
                        />
                      )}
                  </React.Fragment>
                )
              })}

              {activePoint && (
                <div
                  className="usage-chart-tooltip"
                  style={
                    tooltipAlignRight
                      ? { right: `calc(${(100 - activePoint.xPct).toFixed(2)}% + 12px)` }
                      : { left: `calc(${activePoint.xPct.toFixed(2)}% + 12px)` }
                  }
                >
                  <div className="usage-chart-tooltip-head">
                    <strong>{activePoint.bucket.bucketKey}</strong>
                    {allowDrill && !isHourly && <span>点击查看当日 24h</span>}
                  </div>
                  <div className="usage-chart-tooltip-row is-primary">
                    <span>{meta.label}</span>
                    <b>{formatMetricVal(activePoint.value)}</b>
                  </div>
                  {showCumulative && chart.cumulativeTotal > 0 && (
                    <div className="usage-chart-tooltip-row">
                      <span>区间累计</span>
                      <b>{formatMetricVal(activePoint.cumulative)}</b>
                    </div>
                  )}
                  <div className="usage-chart-tooltip-divider" />
                  <div className="usage-chart-tooltip-row">
                    <span>输入 / 缓存读取</span>
                    <b>
                      {formatTokens(activePoint.bucket.inputTokens)} /{' '}
                      {formatTokens(activePoint.bucket.cachedReadTokens)}
                    </b>
                  </div>
                  <div className="usage-chart-tooltip-row">
                    <span>输出 / 推理</span>
                    <b>
                      {formatTokens(activePoint.bucket.outputTokens)} /{' '}
                      {formatTokens(activePoint.bucket.reasoningTokens)}
                    </b>
                  </div>
                  <div className="usage-chart-tooltip-row">
                    <span>缓存命中 / 步数</span>
                    <b>
                      {formatPercent(activePoint.bucket.cacheHitRate, 1)} ·{' '}
                      {activePoint.bucket.turnCount} 步
                    </b>
                  </div>
                </div>
              )}

              <div className="usage-line-hits">
                {chart.points.map((pt, idx) => {
                  const isActive = activePoint?.bucket.bucketKey === pt.bucket.bucketKey
                  const zone = hitZones[idx]
                  const canDrill = allowDrill && !isHourly
                  return (
                    <div
                      key={pt.bucket.bucketKey}
                      className={`usage-line-hit ${isActive ? 'active' : ''}`}
                      style={
                        zone
                          ? {
                              left: `${zone.leftPct}%`,
                              width: `${zone.widthPct}%`,
                              cursor: canDrill ? 'pointer' : 'crosshair'
                            }
                          : undefined
                      }
                      role={canDrill ? 'button' : 'presentation'}
                      tabIndex={0}
                      aria-label={`${pt.bucket.bucketKey} ${meta.label} ${formatMetricVal(pt.value)}${canDrill ? '，点击下钻当日 24h 曲线' : ''}`}
                      onClick={() => canDrill && onDrillBucket(pt.bucket)}
                      onKeyDown={(e) => handleKeyDown(e, idx)}
                      onMouseEnter={() => onHoverBucket(pt.bucket)}
                      onMouseLeave={() => onHoverBucket(null)}
                      onFocus={() => {
                        setFocusIdx(idx)
                        onHoverBucket(pt.bucket)
                      }}
                      onBlur={() => {
                        setFocusIdx(null)
                        onHoverBucket(null)
                      }}
                      title={`${pt.bucket.bucketKey}${canDrill ? '（点击查看当日 24h 曲线）' : ''}\n${meta.label}: ${formatMetricVal(pt.value)} (${formatTokenExact(pt.bucket.totalTokens)} total)\n缓存读取: ${formatTokens(pt.bucket.cachedReadTokens)} (${formatPercent(pt.bucket.cacheHitRate, 1)})`}
                    />
                  )
                })}
              </div>
            </div>
          </div>

          <div className="usage-line-xaxis" aria-hidden="true">
            {chart.xTicks.map((tick) => (
              <span
                key={tick.bucketKey}
                className="usage-line-xlabel"
                style={{ left: `${tick.xPct}%` }}
              >
                {tick.label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
