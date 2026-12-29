import React, { useEffect, useId, useMemo, useState } from 'react'
import { X } from 'lucide-react'
import {
  buildSpeedChartSeries,
  computeComposerTokenSpeed,
  formatSpeedDuration,
  formatTokenSpeed,
  formatTokenSpeedNumber,
  POPOVER_LIVE_BAR_COUNT,
  POPOVER_TURN_BAR_COUNT,
  type SpeedBarPoint,
  type SpeedChartSeries
} from '../utils/tokenSpeedHelpers'
import { useChatStore } from '../stores/chatStore'
import { formatTokenExact } from '../utils/usageReportHelpers'
import type { ComposerTokenSpeedSource } from './PromptComposer'

export type SpeedTone = 'live' | 'waiting' | 'completed' | 'empty'

interface SpeedMiniSparkBarsProps {
  series: SpeedChartSeries
  tone: SpeedTone
  isWaitingFirstToken?: boolean
}

/**
 * Compact inline bar sparkline rendered right inside the composer telemetry pill.
 * Always keeps a fixed silhouette so streaming updates never cause layout jitter.
 */
export const SpeedMiniSparkBars: React.FC<SpeedMiniSparkBarsProps> = React.memo(
  ({ series, tone, isWaitingFirstToken = false }) => {
    const gradientId = useId()
    const count = series.points.length
    const barWidth = 2.4
    const gap = 1.8
    const viewWidth = Math.max(20, count * barWidth + Math.max(0, count - 1) * gap)
    const viewHeight = 14
    const baselineHeight = 1.5
    const railY = viewHeight - 0.5

    return (
      <svg
        className={`composer-speed-sparkbars tone-${tone}${
          isWaitingFirstToken ? ' is-waiting-first' : ''
        }`}
        width={Math.round(viewWidth)}
        height={viewHeight}
        viewBox={`0 0 ${viewWidth} ${viewHeight}`}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.45" />
          </linearGradient>
        </defs>
        <line
          className="composer-speed-sparkrail"
          x1={0}
          y1={railY}
          x2={viewWidth}
          y2={railY}
          stroke="currentColor"
          strokeWidth={0.8}
          opacity={0.16}
        />
        {series.points.map((pt, idx) => {
          const x = idx * (barWidth + gap)
          const hasValue = pt.tokensPerSec > 0 && pt.normalizedHeight > 0
          const height = hasValue
            ? Math.max(3, Math.round(pt.normalizedHeight * (viewHeight - 1.5) * 10) / 10)
            : baselineHeight
          const y = viewHeight - height - 0.4
          const recency = count > 1 ? idx / (count - 1) : 1
          const opacity = hasValue
            ? pt.isActive
              ? 1
              : 0.52 + recency * 0.44
            : pt.isPause
              ? 0.24
              : 0.14

          return (
            <rect
              key={pt.key}
              className={`composer-speed-sparkbar${hasValue ? ' has-value' : ' is-baseline'}${
                pt.isActive ? ' is-active' : ''
              }${pt.isPause ? ' is-pause' : ''}`}
              x={x}
              y={y}
              width={barWidth}
              height={height}
              rx={hasValue ? 1 : 0.75}
              fill={hasValue ? `url(#${gradientId})` : 'currentColor'}
              opacity={opacity}
            />
          )
        })}
      </svg>
    )
  }
)
SpeedMiniSparkBars.displayName = 'SpeedMiniSparkBars'

interface ComposerSpeedPopoverProps {
  sessionId?: string
  isSending: boolean
  source?: ComposerTokenSpeedSource | null
  totalOutputTokens: number
  onClose: () => void
}

export const ComposerSpeedPopover: React.FC<ComposerSpeedPopoverProps> = React.memo(
  ({ sessionId, isSending, source, totalOutputTokens, onClose }) => {
    const storeLiveSpeed = useChatStore((s) =>
      isSending && sessionId ? s.liveSpeedBySession[sessionId] : undefined
    )
    const hostClockOffsetMs = useChatStore((s) => (isSending ? s.hostClockOffsetMs : 0))
    const resolvedLiveSpeed = source?.liveSpeed ?? storeLiveSpeed
    const [nowTick, setNowTick] = useState(() => Date.now())
    const [viewPref, setViewPref] = useState<'auto' | 'live' | 'turns'>('auto')
    const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

    useEffect(() => {
      if (!isSending) return
      setNowTick(Date.now())
      const timer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        setNowTick(Date.now())
      }, 250)
      return () => window.clearInterval(timer)
    }, [isSending])

    const effectiveNow = (isSending ? nowTick : Date.now()) + hostClockOffsetMs

    const snapshot = useMemo(
      () =>
        computeComposerTokenSpeed({
          isSending,
          turnStartedAt: source?.turnStartedAt,
          live: resolvedLiveSpeed,
          hasRunningToolCall: source?.hasRunningToolCall,
          lastCompleted: source?.lastCompletedSpeed,
          messages: source?.messages ?? [],
          now: effectiveNow
        }),
      [
        isSending,
        source?.turnStartedAt,
        resolvedLiveSpeed,
        source?.hasRunningToolCall,
        source?.lastCompletedSpeed,
        source?.messages,
        effectiveNow
      ]
    )

    const series = useMemo(
      () =>
        buildSpeedChartSeries({
          snapshot,
          isSending,
          live: resolvedLiveSpeed,
          lastCompleted: source?.lastCompletedSpeed,
          messages: source?.messages ?? [],
          now: effectiveNow,
          slotCount: viewPref === 'turns' ? POPOVER_TURN_BAR_COUNT : POPOVER_LIVE_BAR_COUNT,
          preferredView: viewPref,
          padTurnsToSlotCount: false
        }),
      [
        snapshot,
        isSending,
        resolvedLiveSpeed,
        source?.lastCompletedSpeed,
        source?.messages,
        effectiveNow,
        viewPref
      ]
    )

    // Reset hover index if point count shrinks below hoveredIdx
    useEffect(() => {
      if (hoveredIdx != null && hoveredIdx >= series.points.length) {
        setHoveredIdx(null)
      }
    }, [hoveredIdx, series.points.length])

    const tone: SpeedTone =
      snapshot.mode === 'live'
        ? 'live'
        : snapshot.mode === 'waiting-first-token' ||
            snapshot.mode === 'tool-paused' ||
            snapshot.mode === 'paused'
          ? 'waiting'
          : snapshot.mode === 'completed'
            ? 'completed'
            : 'empty'

    const statusBadgeText =
      series.kind === 'turns'
        ? `各轮走势 · ${series.windowLabel}`
        : snapshot.mode === 'live'
          ? `实时采样 · ${series.windowLabel}`
          : snapshot.mode === 'tool-paused'
            ? '工具暂停'
            : snapshot.mode === 'paused'
              ? '思考/等待'
              : snapshot.mode === 'waiting-first-token'
                ? '等待首字'
                : series.kind === 'last-turn'
                  ? `本轮走势 · ${series.windowLabel}`
                  : '等待采样'

    const canSwitchViews = series.hasLiveSeries && series.hasTurnSeries
    const activeTab: 'live' | 'turns' = series.kind === 'turns' ? 'turns' : 'live'

    const hoveredPoint: SpeedBarPoint | null =
      hoveredIdx != null ? series.points[hoveredIdx] ?? null : null

    const avgLinePct =
      series.avgTokensPerSec != null && series.maxTokensPerSec > 0
        ? Math.min(96, Math.max(4, (series.avgTokensPerSec / series.maxTokensPerSec) * 100))
        : null

    const axisLabels = useMemo(() => {
      const pts = series.points
      if (pts.length === 0) return { start: '', mid: '', end: '' }
      const firstLabeled = pts.find((p) => p.label)
      const lastLabeled = [...pts].reverse().find((p) => p.label)
      const midPt = pts[Math.floor(pts.length / 2)]
      return {
        start: firstLabeled?.label ?? '',
        mid: midPt?.label && midPt.label !== firstLabeled?.label && midPt.label !== lastLabeled?.label
          ? midPt.label
          : '',
        end: lastLabeled?.label && lastLabeled.label !== firstLabeled?.label ? lastLabeled.label : ''
      }
    }, [series.points])

    const currentValueLabel =
      snapshot.mode === 'waiting-first-token'
        ? '—'
        : formatTokenSpeedNumber(snapshot.tokensPerSec, snapshot.estimated)

    const peakValueLabel =
      series.peakTokensPerSec != null
        ? formatTokenSpeedNumber(series.peakTokensPerSec, false)
        : '—'

    const thirdMetric = useMemo(() => {
      if (snapshot.sessionAvgTokensPerSec != null && snapshot.completedTurnCount >= 2) {
        return {
          label: `会话均速 (${snapshot.completedTurnCount}轮)`,
          value: `${formatTokenSpeedNumber(snapshot.sessionAvgTokensPerSec, false)}`,
          unit: 'tok/s'
        }
      }
      if (snapshot.ttftMs != null) {
        return {
          label: '首字延迟',
          value: formatSpeedDuration(snapshot.ttftMs),
          unit: ''
        }
      }
      if (series.avgTokensPerSec != null) {
        return {
          label: '窗口均速',
          value: formatTokenSpeedNumber(series.avgTokensPerSec, false),
          unit: 'tok/s'
        }
      }
      return {
        label: '首字延迟',
        value: '—',
        unit: ''
      }
    }, [
      snapshot.sessionAvgTokensPerSec,
      snapshot.completedTurnCount,
      snapshot.ttftMs,
      series.avgTokensPerSec
    ])

    const defaultFooterSummary = useMemo(() => {
      const parts: string[] = []
      if (snapshot.outputTokens != null && snapshot.outputTokens > 0) {
        parts.push(
          `本轮 ${snapshot.estimated ? '约 ' : ''}${formatTokenExact(snapshot.outputTokens)} tok`
        )
      } else if (totalOutputTokens > 0) {
        parts.push(`会话累计 ${formatTokenExact(totalOutputTokens)} tok`)
      }
      if (snapshot.ttftMs != null) {
        parts.push(`TTFT ${formatSpeedDuration(snapshot.ttftMs)}`)
      }
      if (
        snapshot.blockedWaitMs != null &&
        snapshot.blockedWaitMs >= 500 &&
        snapshot.modelElapsedMs != null &&
        snapshot.elapsedMs != null
      ) {
        parts.push(
          `模型 ${formatSpeedDuration(snapshot.modelElapsedMs)} · 工具/等待 ${formatSpeedDuration(
            snapshot.blockedWaitMs
          )} / 总计 ${formatSpeedDuration(snapshot.elapsedMs)}`
        )
      } else if (
        snapshot.activeOutputMs != null &&
        snapshot.elapsedMs != null &&
        snapshot.elapsedMs > snapshot.activeOutputMs + 500
      ) {
        parts.push(
          `生成 ${formatSpeedDuration(snapshot.activeOutputMs)} / 总计 ${formatSpeedDuration(
            snapshot.elapsedMs
          )}`
        )
      } else if (snapshot.elapsedMs != null && snapshot.mode !== 'waiting-first-token') {
        parts.push(`耗时 ${formatSpeedDuration(snapshot.elapsedMs)}`)
      }
      if (parts.length === 0) {
        return '发送消息后将按秒采样实时输出速度，并记录每轮平均速度走势'
      }
      return parts.join(' · ')
    }, [snapshot, totalOutputTokens])

    const hoveredFooterSummary = useMemo(() => {
      if (!hoveredPoint) return null
      if (hoveredPoint.isPadding && hoveredPoint.tokensPerSec <= 0) {
        return hoveredPoint.label ? `${hoveredPoint.label} · 尚未开始输出` : '空白时间槽'
      }
      if (hoveredPoint.tokensPerSec <= 0) {
        return `${hoveredPoint.label || '该时段'} · 0 tok/s（暂停 / 等待中）`
      }
      const parts = [
        hoveredPoint.label || '采样点',
        formatTokenSpeed(hoveredPoint.tokensPerSec, Boolean(hoveredPoint.estimated))
      ]
      if (hoveredPoint.outputTokens != null && hoveredPoint.outputTokens > 0) {
        parts.push(`${formatTokenExact(hoveredPoint.outputTokens)} tok`)
      }
      if (hoveredPoint.durationMs != null && hoveredPoint.durationMs > 0) {
        parts.push(formatSpeedDuration(hoveredPoint.durationMs))
      }
      return parts.join(' · ')
    }, [hoveredPoint])

    return (
      <div
        className={`composer-speed-popover tone-${tone}`}
        role="dialog"
        aria-label="Token 输出速度走势"
      >
        <div className="speed-pop-header">
          <div className="speed-pop-title-group">
            <strong>输出速度走势</strong>
            <span className={`speed-pop-badge tone-${tone}`}>{statusBadgeText}</span>
          </div>
          <div className="speed-pop-header-actions">
            {canSwitchViews && (
              <div className="speed-pop-tabs" role="tablist" aria-label="速度走势维度">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'live'}
                  className={`speed-pop-tab${activeTab === 'live' ? ' is-active' : ''}`}
                  onClick={() => {
                    setHoveredIdx(null)
                    setViewPref('live')
                  }}
                >
                  秒级
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'turns'}
                  className={`speed-pop-tab${activeTab === 'turns' ? ' is-active' : ''}`}
                  onClick={() => {
                    setHoveredIdx(null)
                    setViewPref('turns')
                  }}
                >
                  各轮
                </button>
              </div>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="关闭"
              onClick={onClose}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        <div className="speed-pop-kpis">
          <div className="speed-pop-kpi">
            <span className="speed-pop-kpi-label">
              {isSending ? '当前速度' : '最近一轮'}
            </span>
            <span className={`speed-pop-kpi-val tone-${tone}`}>
              {currentValueLabel}
              <span className="speed-pop-kpi-unit">tok/s</span>
            </span>
          </div>
          <div className="speed-pop-kpi">
            <span className="speed-pop-kpi-label">区间峰值</span>
            <span className="speed-pop-kpi-val">
              {peakValueLabel}
              <span className="speed-pop-kpi-unit">tok/s</span>
            </span>
          </div>
          <div className="speed-pop-kpi">
            <span className="speed-pop-kpi-label">{thirdMetric.label}</span>
            <span className="speed-pop-kpi-val">
              {thirdMetric.value}
              {thirdMetric.unit && (
                <span className="speed-pop-kpi-unit">{thirdMetric.unit}</span>
              )}
            </span>
          </div>
        </div>

        <div className="speed-pop-chart-box">
          <div className="speed-pop-chart-main">
            <div className="speed-pop-y-axis" aria-hidden="true">
              <span>{Math.round(series.maxTokensPerSec)}</span>
              <span>{Math.round(series.maxTokensPerSec / 2)}</span>
              <span>0</span>
            </div>

            <div
              className="speed-pop-plot"
              onMouseLeave={() => setHoveredIdx(null)}
            >
              <div className="speed-pop-gridline is-top" aria-hidden="true" />
              <div className="speed-pop-gridline is-mid" aria-hidden="true" />
              <div className="speed-pop-gridline is-bottom" aria-hidden="true" />

              {avgLinePct != null && series.peakTokensPerSec != null && (
                <div
                  className="speed-pop-avg-line"
                  style={{ bottom: `${avgLinePct}%` }}
                  title={`均值参考线：${formatTokenSpeed(series.avgTokensPerSec, false)}`}
                >
                  <span className="speed-pop-avg-tag">
                    均 {formatTokenSpeedNumber(series.avgTokensPerSec, false)}
                  </span>
                </div>
              )}

              <div
                className={`speed-pop-bars${series.kind === 'turns' ? ' is-turns' : ''}`}
                role="list"
                aria-label="速度柱状图"
              >
                {series.points.map((pt, idx) => {
                  const hasValue = pt.tokensPerSec > 0 && pt.normalizedHeight > 0
                  const pct = hasValue ? Math.max(6, Math.round(pt.normalizedHeight * 100)) : 0
                  const isHovered = hoveredIdx === idx
                  return (
                    <button
                      key={pt.key}
                      type="button"
                      className={`speed-pop-bar-slot${isHovered ? ' is-hovered' : ''}${
                        hasValue ? ' has-value' : ' is-empty'
                      }${pt.isActive ? ' is-active' : ''}${pt.isPause ? ' is-pause' : ''}`}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onFocus={() => setHoveredIdx(idx)}
                      onBlur={() => setHoveredIdx((cur) => (cur === idx ? null : cur))}
                      aria-label={
                        hasValue
                          ? `${pt.label || '时段'} ${formatTokenSpeed(pt.tokensPerSec, Boolean(pt.estimated))}`
                          : `${pt.label || '时段'} 0 tok/s`
                      }
                    >
                      <span
                        className="speed-pop-bar-fill"
                        style={hasValue ? { height: `${pct}%` } : undefined}
                      />
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          <div className="speed-pop-x-axis" aria-hidden="true">
            <span>{axisLabels.start}</span>
            <span>{axisLabels.mid}</span>
            <span>{axisLabels.end}</span>
          </div>
        </div>

        <div className={`speed-pop-footer${hoveredFooterSummary ? ' is-inspecting' : ''}`}>
          {hoveredFooterSummary ?? defaultFooterSummary}
        </div>
      </div>
    )
  }
)
ComposerSpeedPopover.displayName = 'ComposerSpeedPopover'
