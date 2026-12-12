import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type {
  LocalGlobalUsageQuery,
  LocalGlobalUsageResult,
  LocalUsageSourceId,
  UsageTimeGranularity,
  UsageTrendBucket
} from '@shared/types'
import { useRemoteHostStore } from '../stores/remoteHostStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  formatDurationMs,
  formatPercent,
  formatTimestampShort,
  formatTokenCompact,
  formatTokenExact,
  resolveBucketDrillDateRange,
  resolveDateRange,
  validateCustomDateRange,
  type UsageDatePreset
} from '../utils/usageReportHelpers'
import { UsageTrendLineChart } from './UsageTrendLineChart'

const ALL_LOCAL_SOURCES: Array<{ id: LocalUsageSourceId; label: string }> = [
  { id: 'agy-cli', label: 'Antigravity CLI' },
  { id: 'agy-desktop', label: 'Antigravity Desktop' },
  { id: 'codex-cli', label: 'Codex CLI' }
]

const DATE_PRESETS: Array<{ id: UsageDatePreset; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'today', label: '今日' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'custom', label: '自定义' }
]

export interface LocalGlobalUsagePanelProps {
  active: boolean
  tokenUnitMode: 'compact' | 'exact'
}

export const LocalGlobalUsagePanel: React.FC<LocalGlobalUsagePanelProps> = ({
  active,
  tokenUnitMode
}) => {
  const hostMode = useRemoteHostStore((s) => s.mode)
  const isRemote = hostMode === 'remote-ws'

  const [datePreset, setDatePreset] = useState<UsageDatePreset>('today')
  const [customFromDate, setCustomFromDate] = useState('')
  const [customToDate, setCustomToDate] = useState('')
  const [granularity, setGranularity] = useState<UsageTimeGranularity>('day')
  const [selectedSources, setSelectedSources] = useState<LocalUsageSourceId[]>([
    'agy-cli',
    'agy-desktop',
    'codex-cli'
  ])
  const [hoveredBucket, setHoveredBucket] = useState<UsageTrendBucket | null>(null)
  const [result, setResult] = useState<LocalGlobalUsageResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
    }
  }, [])

  const dateRangeError = useMemo(
    () => validateCustomDateRange(datePreset, customFromDate, customToDate),
    [datePreset, customFromDate, customToDate]
  )

  const formatDisplayTokens = useCallback(
    (value: number | null | undefined) =>
      tokenUnitMode === 'exact' ? formatTokenExact(value) : formatTokenCompact(value),
    [tokenUnitMode]
  )

  const runScan = useCallback(
    async (forceRescan = false) => {
      if (isRemote || !transport.scanLocalGlobalUsage) return
      if (dateRangeError) {
        setError(dateRangeError)
        return
      }
      const seq = ++reqSeqRef.current
      setLoading(true)
      setError(null)
      try {
        const { fromTs, toTs } = resolveDateRange(datePreset, customFromDate, customToDate)
        const query: LocalGlobalUsageQuery = {
          fromTs,
          toTs,
          sources: selectedSources,
          granularity,
          tzOffsetMinutes: new Date().getTimezoneOffset(),
          forceRescan
        }
        const data = await transport.scanLocalGlobalUsage(query)
        if (!mountedRef.current || seq !== reqSeqRef.current) return
        setResult(data)
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return
        setError(`扫描本机日志失败：${err instanceof Error ? err.message : String(err)}`)
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [isRemote, dateRangeError, datePreset, customFromDate, customToDate, selectedSources, granularity]
  )

  useEffect(() => {
    if (!active || isRemote) return
    void runScan(false)
  }, [active, isRemote, runScan])

  const toggleSource = (id: LocalUsageSourceId) => {
    setSelectedSources((prev) => {
      if (prev.includes(id)) {
        if (prev.length === 1) return prev
        return prev.filter((item) => item !== id)
      }
      return [...prev, id]
    })
  }

  if (isRemote) {
    return (
      <div className="usage-section-card">
        <div className="section-title">
          <span>本机全局来源（只读）</span>
        </div>
        <div className="usage-empty-hint" style={{ padding: '18px 12px' }}>
          <span>
            当前为远程连接模式。为保护主机隐私与目录安全，外部 CLI / Desktop 全局日志扫描仅限本机桌面端使用，不对远端开放。
          </span>
        </div>
      </div>
    )
  }

  const totals = result?.totals

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="usage-section-card" style={{ padding: '10px 12px' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.5 }}>
            <strong style={{ color: 'var(--text-1)' }}>独立只读视图：</strong>
            直接扫描本机白名单日志目录（仅读取 Token 计数字段，不读取凭证或正文；
            <strong style={{ color: 'var(--text-1)' }}>不写入也不与 Patchbay 永久账本相加</strong>
            ）。跨会话 fork 重复事件按指纹自动去重。
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void runScan(true)}
            title="清空内存增量缓存并重新扫描全部所选本机日志目录"
          >
            <RefreshCw size={12} className={loading ? 'spin' : undefined} />
            {loading ? '扫描中...' : '强制重扫'}
          </button>
        </div>

        <div className="usage-filter-bar" style={{ marginTop: 10, marginBottom: 0 }}>
          <div className="usage-filter-group">
            {DATE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={datePreset === preset.id ? 'primary' : ''}
                onClick={() => setDatePreset(preset.id)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          {datePreset === 'custom' && (
            <div className="usage-filter-group">
              <input
                type="date"
                value={customFromDate}
                onChange={(e) => setCustomFromDate(e.target.value)}
              />
              <span style={{ color: 'var(--text-2)', fontSize: 12 }}>至</span>
              <input
                type="date"
                value={customToDate}
                onChange={(e) => setCustomToDate(e.target.value)}
              />
            </div>
          )}

          <div className="usage-filter-group">
            {ALL_LOCAL_SOURCES.map((src) => {
              const checked = selectedSources.includes(src.id)
              return (
                <button
                  key={src.id}
                  type="button"
                  className={checked ? 'primary' : 'ghost'}
                  onClick={() => toggleSource(src.id)}
                >
                  {checked ? '✓ ' : ''}
                  {src.label}
                </button>
              )
            })}
          </div>

          <div className="usage-filter-group" style={{ marginLeft: 'auto' }}>
            <button
              type="button"
              className={granularity === 'day' ? 'primary' : ''}
              onClick={() => setGranularity('day')}
            >
              按日
            </button>
            <button
              type="button"
              className={granularity === 'week' ? 'primary' : ''}
              onClick={() => setGranularity('week')}
            >
              按周
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="usage-banner error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {/* KPI Summary */}
      <div className="usage-kpi-grid">
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">本机所选来源总 Tokens</div>
          <div className="usage-kpi-value" title={formatTokenExact(totals?.totalTokens ?? 0)}>
            {formatDisplayTokens(totals?.totalTokens ?? 0)}
          </div>
          <div className="usage-kpi-sub">
            {totals?.turnCount ?? 0} 条计费步骤
            {result && result.deduplicatedEvents > 0
              ? ` · 已去重 ${result.deduplicatedEvents}`
              : ''}
          </div>
        </div>
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">综合缓存命中率</div>
          <div className="usage-kpi-value" style={{ color: 'var(--green)' }}>
            {formatPercent(totals?.cacheHitRate ?? 0, 1)}
          </div>
          <div className="usage-kpi-sub" title={formatTokenExact(totals?.cachedReadTokens ?? 0)}>
            缓存读取 {formatDisplayTokens(totals?.cachedReadTokens ?? 0)}
          </div>
        </div>
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">输入 / 输出 Tokens</div>
          <div
            className="usage-kpi-value"
            title={`输入 ${formatTokenExact(totals?.inputTokens ?? 0)} / 输出 ${formatTokenExact(totals?.outputTokens ?? 0)}`}
          >
            ↑{formatDisplayTokens(totals?.inputTokens ?? 0)} / ↓
            {formatDisplayTokens(totals?.outputTokens ?? 0)}
          </div>
          <div className="usage-kpi-sub">
            推理 {formatDisplayTokens(totals?.reasoningTokens ?? 0)}
          </div>
        </div>
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">扫描状态</div>
          <div className="usage-kpi-value" style={{ fontSize: 15 }}>
            {loading ? '扫描中...' : result ? formatDurationMs(result.durationMs) : '—'}
          </div>
          <div className="usage-kpi-sub">
            {result ? `更新于 ${formatTimestampShort(result.scannedAt)}` : '待扫描'}
          </div>
        </div>
      </div>

      {/* Per-source breakdown */}
      <div className="usage-section-card">
        <div className="section-title">
          <span>按本机来源拆分</span>
          <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
            覆盖全部本机实例日志，含非 Patchbay 发起的外部会话
          </span>
        </div>
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>来源</th>
                <th>状态</th>
                <th>会话数</th>
                <th>步骤数</th>
                <th>输入（含缓存）</th>
                <th>缓存读取</th>
                <th>输出</th>
                <th>命中率</th>
                <th>总计 Tokens</th>
              </tr>
            </thead>
            <tbody>
              {(result?.sources ?? []).map((src) => (
                <tr key={src.sourceId}>
                  <td title={src.rootPath}>
                    <span className={`badge ${src.engine}`} style={{ marginRight: 6 }}>
                      {src.engine === 'agy' ? 'AGY' : 'CODEX'}
                    </span>
                    {src.label}
                  </td>
                  <td>
                    {src.available ? (
                      <span style={{ color: 'var(--green)', fontSize: 11 }}>已接入</span>
                    ) : (
                      <span style={{ color: 'var(--text-2)', fontSize: 11 }}>未找到目录</span>
                    )}
                  </td>
                  <td>{src.sessionCount}</td>
                  <td title={src.deduplicatedCount > 0 ? `已去重 ${src.deduplicatedCount} 条` : undefined}>
                    {src.eventCount}
                  </td>
                  <td title={formatTokenExact(src.totals.inputTokens)}>
                    {formatDisplayTokens(src.totals.inputTokens)}
                  </td>
                  <td title={formatTokenExact(src.totals.cachedReadTokens)}>
                    {formatDisplayTokens(src.totals.cachedReadTokens)}
                  </td>
                  <td title={formatTokenExact(src.totals.outputTokens)}>
                    {formatDisplayTokens(src.totals.outputTokens)}
                  </td>
                  <td>{formatPercent(src.totals.cacheHitRate, 1)}</td>
                  <td title={formatTokenExact(src.totals.totalTokens)}>
                    <strong>{formatDisplayTokens(src.totals.totalTokens)}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Trend */}
      {result && result.trend.length > 0 && (
        <div className="usage-section-card">
          <div className="section-title">
            <span>{granularity === 'week' ? '本机全局按周趋势' : '本机全局按日趋势'}</span>
            <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
              {hoveredBucket
                ? `${hoveredBucket.bucketKey} · ${hoveredBucket.turnCount} 步 · 总计 ${formatDisplayTokens(hoveredBucket.totalTokens)} · 缓存读取 ${formatDisplayTokens(hoveredBucket.cachedReadTokens)}`
                : `共 ${result.trend.length} 个时间桶`}
            </span>
          </div>
          <UsageTrendLineChart
            trend={result.trend}
            hoveredBucket={hoveredBucket}
            formatTokens={formatDisplayTokens}
            onHoverBucket={setHoveredBucket}
            onDrillBucket={(bucket) => {
              const range = resolveBucketDrillDateRange(bucket, granularity)
              if (!range) return
              setDatePreset('custom')
              setCustomFromDate(range.fromDate)
              setCustomToDate(range.toDate)
            }}
          />
        </div>
      )}

      {/* By Model */}
      <div className="usage-section-card">
        <div className="section-title">
          <span>按引擎与模型汇总（本机全局）</span>
          <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
            共 {result?.byModel.length ?? 0} 个模型
          </span>
        </div>
        {!result || result.byModel.length === 0 ? (
          <div className="usage-empty-hint">当前筛选范围下暂无本机全局消耗记录</div>
        ) : (
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>引擎</th>
                  <th>模型</th>
                  <th>步骤数</th>
                  <th>输入（含缓存）</th>
                  <th>缓存读取</th>
                  <th>输出</th>
                  <th>命中率</th>
                  <th>总计 Tokens</th>
                </tr>
              </thead>
              <tbody>
                {result.byModel.map((row) => (
                  <tr key={`${row.engine}:${row.model}`}>
                    <td>
                      <span className={`badge ${row.engine}`}>
                        {row.engine === 'agy' ? 'AGY' : 'CODEX'}
                      </span>
                    </td>
                    <td style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{row.model}</td>
                    <td>{row.turnCount}</td>
                    <td title={formatTokenExact(row.inputTokens)}>
                      {formatDisplayTokens(row.inputTokens)}
                    </td>
                    <td title={formatTokenExact(row.cachedReadTokens)}>
                      {formatDisplayTokens(row.cachedReadTokens)}
                    </td>
                    <td title={formatTokenExact(row.outputTokens)}>
                      {formatDisplayTokens(row.outputTokens)}
                    </td>
                    <td>{formatPercent(row.cacheHitRate, 1)}</td>
                    <td title={formatTokenExact(row.totalTokens)}>
                      <strong>{formatDisplayTokens(row.totalTokens)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
