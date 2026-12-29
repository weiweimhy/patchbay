import React from 'react'
import type { UsageTotals } from '@shared/types'
import {
  buildTokenBreakdownSegments,
  formatPercent,
  formatTokenCompact,
  formatTokenExact
} from '../utils/usageReportHelpers'
import type { UsageTrendMetric } from './UsageTrendLineChart'

export interface UsageShareSegment {
  id: string
  label: string
  value: number
  color: string
  subtitle?: string
}

const SHARE_PALETTE = [
  'var(--accent)',
  'var(--green)',
  'var(--purple)',
  'var(--amber)',
  'var(--cyan)',
  'var(--text-2)'
]

export function getShareColor(index: number): string {
  return SHARE_PALETTE[index % SHARE_PALETTE.length]!
}

export interface UsageShareBarProps {
  title: string
  segments: ReadonlyArray<UsageShareSegment>
  formatTokens: (value: number | null | undefined) => string
  onSelectSegment?: (id: string) => void
}

export const UsageShareBar: React.FC<UsageShareBarProps> = ({
  title,
  segments,
  formatTokens,
  onSelectSegment
}) => {
  const total = segments.reduce((sum, seg) => sum + Math.max(0, seg.value), 0)
  if (total <= 0 || segments.length === 0) return null

  return (
    <div className="usage-share-block">
      <div className="usage-share-head">
        <span>{title}</span>
        <span className="usage-share-total">{formatTokens(total)}</span>
      </div>
      <div className="usage-stacked-bar" role="img" aria-label={title}>
        {segments.map((seg) => {
          const ratio = seg.value / total
          return (
            <div
              key={seg.id}
              className="usage-stacked-seg"
              style={{ flexGrow: seg.value, background: seg.color }}
              title={`${seg.label}: ${formatTokenExact(seg.value)} (${formatPercent(ratio, 1)})`}
            />
          )
        })}
      </div>
      <div className="usage-share-legend">
        {segments.map((seg) => {
          const ratio = seg.value / total
          const clickable = Boolean(onSelectSegment && seg.id !== '__other__')
          return (
            <button
              key={seg.id}
              type="button"
              className={`usage-share-pill${clickable ? ' is-clickable' : ''}`}
              disabled={!clickable}
              title={
                clickable
                  ? `${seg.label} · ${formatTokenExact(seg.value)}（点击筛选）`
                  : `${seg.label} · ${formatTokenExact(seg.value)}`
              }
              onClick={() => clickable && onSelectSegment?.(seg.id)}
            >
              <i style={{ background: seg.color }} aria-hidden="true" />
              <span className="usage-share-pill-name">{seg.label}</span>
              <strong>{formatTokens(seg.value)}</strong>
              <span className="usage-share-pill-pct">{formatPercent(ratio, 1)}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export interface UsageCompositionRingProps {
  totals: UsageTotals
  activeMetric: UsageTrendMetric
  onSelectMetric?: (metric: UsageTrendMetric) => void
  formatTokens: (value: number | null | undefined) => string
}

const SEGMENT_TO_METRIC: Record<string, UsageTrendMetric> = {
  uncachedInput: 'inputTokens',
  cachedRead: 'cachedReadTokens',
  cachedWrite: 'cachedReadTokens',
  output: 'outputTokens',
  reasoning: 'reasoningTokens'
}

export const UsageCompositionRing: React.FC<UsageCompositionRingProps> = ({
  totals,
  activeMetric,
  onSelectMetric,
  formatTokens
}) => {
  const segments = buildTokenBreakdownSegments(totals)
  const total = Math.max(0, totals.totalTokens)
  const sum = segments.reduce((acc, s) => acc + s.tokens, 0)

  let cursor = 0
  const stops: string[] = []
  if (sum > 0) {
    for (const seg of segments) {
      if (seg.tokens <= 0) continue
      const start = cursor
      const end = cursor + (seg.tokens / sum) * 100
      cursor = end
      stops.push(`${seg.color} ${start.toFixed(2)}% ${end.toFixed(2)}%`)
    }
  }

  return (
    <div className="usage-composition-card" role="group" aria-label="Token 构成占比">
      <div className="usage-composition-head">
        <span className="usage-composition-title">Token 构成</span>
        <span className="usage-composition-exact" title={`精确总计 ${formatTokenExact(total)}`}>
          {formatTokenExact(total)}
        </span>
      </div>

      <div className="usage-composition-body">
        <button
          type="button"
          className={`usage-composition-ring${activeMetric === 'totalTokens' ? ' is-active' : ''}`}
          style={
            stops.length > 0
              ? { backgroundImage: `conic-gradient(${stops.join(', ')})` }
              : undefined
          }
          title={`总计 ${formatTokenExact(total)} Tokens（点击查看总计曲线）`}
          aria-pressed={activeMetric === 'totalTokens'}
          onClick={() => onSelectMetric?.('totalTokens')}
        >
          <span className="usage-composition-ring-inner">
            <strong>{formatTokenCompact(total)}</strong>
            <small>Total</small>
          </span>
        </button>

        <div className="usage-composition-legend">
          {segments.map((seg) => {
            const mappedMetric = SEGMENT_TO_METRIC[seg.key] ?? 'totalTokens'
            const isSelected = activeMetric === mappedMetric && activeMetric !== 'totalTokens'
            return (
              <button
                key={seg.key}
                type="button"
                className={`usage-composition-row${isSelected ? ' is-active' : ''}`}
                aria-pressed={isSelected}
                title={`${seg.label}: ${formatTokenExact(seg.tokens)} (${formatPercent(seg.ratio, 1)})`}
                onClick={() => {
                  if (!onSelectMetric) return
                  onSelectMetric(activeMetric === mappedMetric ? 'totalTokens' : mappedMetric)
                }}
              >
                <i style={{ background: seg.color }} aria-hidden="true" />
                <span className="usage-composition-label">{seg.label.split(' (')[0]}</span>
                <strong>{formatTokens(seg.tokens)}</strong>
                <span className="usage-composition-pct">{formatPercent(seg.ratio, 1)}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="usage-composition-footer">
        <div>
          <span>缓存命中率</span>
          <strong style={{ color: 'var(--green)' }}>{formatPercent(totals.cacheHitRate, 1)}</strong>
        </div>
        <div>
          <span>总输入</span>
          <strong title={formatTokenExact(totals.inputTokens)}>
            {formatTokens(totals.inputTokens)}
          </strong>
        </div>
        <div>
          <span>总输出</span>
          <strong title={formatTokenExact(totals.outputTokens)}>
            {formatTokens(totals.outputTokens)}
          </strong>
        </div>
      </div>
    </div>
  )
}
