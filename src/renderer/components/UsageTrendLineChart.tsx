import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { UsageTrendBucket } from '@shared/types'
import {
  buildTrendLineChartModel,
  computeTrendLineHitZones,
  formatPercent,
  formatTokenCompact,
  formatTokenExact
} from '../utils/usageReportHelpers'

export interface UsageTrendLineChartProps {
  trend: ReadonlyArray<UsageTrendBucket>
  hoveredBucket: UsageTrendBucket | null
  formatTokens: (value: number | null | undefined) => string
  onHoverBucket: (bucket: UsageTrendBucket | null) => void
  onDrillBucket: (bucket: UsageTrendBucket) => void
}

const CHART_HEIGHT = 148
const DEFAULT_PLOT_WIDTH = 680

export const UsageTrendLineChart: React.FC<UsageTrendLineChartProps> = ({
  trend,
  hoveredBucket,
  formatTokens,
  onHoverBucket,
  onDrillBucket
}) => {
  const gradPrefix = useId().replace(/:/g, '')
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const [plotWidth, setPlotWidth] = useState(DEFAULT_PLOT_WIDTH)

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const syncWidth = () => {
      const next = Math.round(el.clientWidth)
      if (next >= 120) {
        setPlotWidth(next)
      }
    }
    syncWidth()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncWidth)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const model = useMemo(
    () => buildTrendLineChartModel(trend, { width: plotWidth, height: CHART_HEIGHT }),
    [trend, plotWidth]
  )
  const hitZones = useMemo(() => computeTrendLineHitZones(model.points), [model.points])

  const totalGradId = `${gradPrefix}-total`
  const cachedGradId = `${gradPrefix}-cached`

  return (
    <div className="usage-chart-wrap">
      <div className="usage-line-chart" role="img" aria-label="Token 消耗趋势折线图">
        <div className="usage-bar-yaxis usage-line-yaxis" aria-hidden="true">
          <span>{formatTokenCompact(model.maxTokens)}</span>
          <span>{formatTokenCompact(model.midTokens)}</span>
          <span>0</span>
        </div>
        <div className="usage-line-plot">
          <div className="usage-line-canvas" ref={canvasRef}>
            <svg
              className="usage-line-svg"
              viewBox={`0 0 ${model.width} ${model.height}`}
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={totalGradId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.26" />
                  <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
                </linearGradient>
                <linearGradient id={cachedGradId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--green)" stopOpacity="0.2" />
                  <stop offset="100%" stopColor="var(--green)" stopOpacity="0.02" />
                </linearGradient>
              </defs>
              <line
                x1={model.padLeft}
                y1={model.padTop}
                x2={model.width - model.padRight}
                y2={model.padTop}
                className="usage-line-grid top"
              />
              <line
                x1={model.padLeft}
                y1={model.midY}
                x2={model.width - model.padRight}
                y2={model.midY}
                className="usage-line-grid mid"
              />
              <line
                x1={model.padLeft}
                y1={model.baselineY}
                x2={model.width - model.padRight}
                y2={model.baselineY}
                className="usage-line-grid base"
              />
              {model.totalAreaPath && (
                <path d={model.totalAreaPath} fill={`url(#${totalGradId})`} />
              )}
              {model.cachedAreaPath && (
                <path d={model.cachedAreaPath} fill={`url(#${cachedGradId})`} />
              )}
              {model.points.length >= 2 && (
                <>
                  <path
                    d={model.totalLinePath}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={2}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                  <path
                    d={model.cachedLinePath}
                    fill="none"
                    stroke="var(--green)"
                    strokeWidth={1.75}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                </>
              )}
            </svg>
            <div className="usage-line-overlay">
              {model.points.map((pt) => {
                const isActive = hoveredBucket?.bucketKey === pt.bucket.bucketKey
                const totalTopPct = (pt.totalY / model.height) * 100
                const cachedTopPct = (pt.cachedY / model.height) * 100
                return (
                  <React.Fragment key={pt.bucket.bucketKey}>
                    {isActive && (
                      <span
                        className="usage-line-guide"
                        style={{ left: `${pt.xPct}%` }}
                        aria-hidden="true"
                      />
                    )}
                    <span
                      className={`usage-line-dot total ${isActive ? 'active' : ''}`}
                      style={{ left: `${pt.xPct}%`, top: `${totalTopPct}%` }}
                      aria-hidden="true"
                    />
                    {pt.bucket.cachedReadTokens > 0 && (
                      <span
                        className={`usage-line-dot cached ${isActive ? 'active' : ''}`}
                        style={{ left: `${pt.xPct}%`, top: `${cachedTopPct}%` }}
                        aria-hidden="true"
                      />
                    )}
                  </React.Fragment>
                )
              })}
              <div className="usage-line-hits">
                {model.points.map((pt, idx) => {
                  const isActive = hoveredBucket?.bucketKey === pt.bucket.bucketKey
                  const zone = hitZones[idx]
                  return (
                    <div
                      key={pt.bucket.bucketKey}
                      className={`usage-line-hit ${isActive ? 'active' : ''}`}
                      style={
                        zone
                          ? { left: `${zone.leftPct}%`, width: `${zone.widthPct}%` }
                          : undefined
                      }
                      role="button"
                      tabIndex={0}
                      aria-label={`${pt.bucket.bucketKey} 总计 ${formatTokens(pt.bucket.totalTokens)} Tokens，点击下钻筛选`}
                      onClick={() => onDrillBucket(pt.bucket)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          onDrillBucket(pt.bucket)
                        }
                      }}
                      onMouseEnter={() => onHoverBucket(pt.bucket)}
                      onMouseLeave={() => onHoverBucket(null)}
                      onFocus={() => onHoverBucket(pt.bucket)}
                      onBlur={() => onHoverBucket(null)}
                      title={`${pt.bucket.bucketKey}（点击下钻筛选）\n回合: ${pt.bucket.turnCount}\n总计: ${formatTokens(pt.bucket.totalTokens)} (${formatTokenExact(pt.bucket.totalTokens)})\n缓存读取: ${formatTokens(pt.bucket.cachedReadTokens)} (${formatPercent(pt.bucket.cacheHitRate, 1)})`}
                    />
                  )
                })}
              </div>
            </div>
          </div>
          <div className="usage-line-xaxis" aria-hidden="true">
            {model.xTicks.map((tick) => (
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
