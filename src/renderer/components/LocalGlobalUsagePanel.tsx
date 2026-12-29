import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, RefreshCw } from 'lucide-react'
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
  isSingleDayDateSelection,
  resolveBucketDrillDateRange,
  resolveDateRange,
  sortUsageRows,
  validateCustomDateRange,
  type SortDirection,
  type UsageDatePreset
} from '../utils/usageReportHelpers'
import {
  getShareColor,
  UsageCompositionRing,
  UsageShareBar,
  type UsageShareSegment
} from './UsageCompositionRing'
import { UsageTrendLineChart, type UsageTrendMetric } from './UsageTrendLineChart'

const ALL_LOCAL_SOURCES: Array<{ id: LocalUsageSourceId; label: string }> = [
  { id: 'agy-cli', label: 'Antigravity CLI' },
  { id: 'agy-desktop', label: 'Antigravity Desktop' },
  { id: 'codex-cli', label: 'Codex CLI' }
]

const DATE_PRESETS: Array<{ id: UsageDatePreset; label: string }> = [
  { id: 'today', label: '今日 (24h)' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'month', label: '本月' },
  { id: 'all', label: '全部' },
  { id: 'custom', label: '自定义' }
]

type LocalBreakdownTab = 'projects' | 'models' | 'sources'

interface SortState {
  key: string
  dir: SortDirection
}

export interface LocalGlobalUsagePanelProps {
  active: boolean
  tokenUnitMode: 'compact' | 'exact'
  firstFilterBtnRef?: React.RefObject<HTMLButtonElement | null>
}

export const LocalGlobalUsagePanel: React.FC<LocalGlobalUsagePanelProps> = ({
  active,
  tokenUnitMode,
  firstFilterBtnRef
}) => {
  const hostMode = useRemoteHostStore((s) => s.mode)
  const isRemote = hostMode === 'remote-ws'

  const [datePreset, setDatePreset] = useState<UsageDatePreset>('7d')
  const [customFromDate, setCustomFromDate] = useState('')
  const [customToDate, setCustomToDate] = useState('')
  const [preDrillState, setPreDrillState] = useState<{
    preset: UsageDatePreset
    from: string
    to: string
  } | null>(null)
  const [granularity, setGranularity] = useState<Exclude<UsageTimeGranularity, 'hour'>>('day')
  const [selectedSources, setSelectedSources] = useState<LocalUsageSourceId[]>([
    'agy-cli',
    'agy-desktop',
    'codex-cli'
  ])
  const [projectKey, setProjectKey] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [trendMetric, setTrendMetric] = useState<UsageTrendMetric>('totalTokens')
  const [activeTab, setActiveTab] = useState<LocalBreakdownTab>('projects')
  const [sortByTab, setSortByTab] = useState<Record<'projects' | 'models', SortState>>({
    projects: { key: 'totalTokens', dir: 'desc' },
    models: { key: 'totalTokens', dir: 'desc' }
  })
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

  const isSingleDay = useMemo(
    () => isSingleDayDateSelection(datePreset, customFromDate, customToDate),
    [datePreset, customFromDate, customToDate]
  )
  const effectiveGranularity: UsageTimeGranularity = isSingleDay ? 'hour' : granularity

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
          granularity: effectiveGranularity,
          tzOffsetMinutes: new Date().getTimezoneOffset(),
          projectKey: projectKey || null,
          model: modelFilter || null,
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
    [
      isRemote,
      dateRangeError,
      datePreset,
      customFromDate,
      customToDate,
      selectedSources,
      effectiveGranularity,
      projectKey,
      modelFilter
    ]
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

  const toggleSort = (tab: 'projects' | 'models', key: string) => {
    setSortByTab((prev) => {
      const cur = prev[tab]
      const nextDir: SortDirection = cur.key === key && cur.dir === 'desc' ? 'asc' : 'desc'
      return { ...prev, [tab]: { key, dir: nextDir } }
    })
  }

  const renderSortTh = (tab: 'projects' | 'models', key: string, label: string) => {
    const cur = sortByTab[tab]
    const isActive = cur.key === key
    return (
      <th aria-sort={isActive ? (cur.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
        <button
          type="button"
          className={`ghost usage-sort-btn ${isActive ? 'active' : ''}`}
          onClick={() => toggleSort(tab, key)}
        >
          <span>{label}</span>
          <span className="usage-sort-arrow" aria-hidden="true">
            {isActive ? (cur.dir === 'asc' ? '▲' : '▼') : '⇅'}
          </span>
        </button>
      </th>
    )
  }

  const sortedProjects = useMemo(() => {
    const rows = result?.byProject ?? []
    const sort = sortByTab.projects
    return sortUsageRows(
      rows,
      (row) => {
        switch (sort.key) {
          case 'projectName':
            return row.projectName
          case 'sessionCount':
            return row.sessionCount
          case 'turnCount':
            return row.turnCount
          case 'inputTokens':
            return row.inputTokens
          case 'cachedReadTokens':
            return row.cachedReadTokens
          case 'outputTokens':
            return row.outputTokens
          case 'reasoningTokens':
            return row.reasoningTokens
          case 'cacheHitRate':
            return row.cacheHitRate
          case 'lastActiveAt':
            return row.lastActiveAt
          default:
            return row.totalTokens
        }
      },
      sort.dir
    )
  }, [result?.byProject, sortByTab.projects])

  const sortedModels = useMemo(() => {
    const rows = result?.byModel ?? []
    const sort = sortByTab.models
    return sortUsageRows(
      rows,
      (row) => {
        switch (sort.key) {
          case 'engine':
            return row.engine
          case 'model':
            return row.displayName ?? row.model
          case 'sessionCount':
            return row.sessionCount ?? 0
          case 'turnCount':
            return row.turnCount
          case 'inputTokens':
            return row.inputTokens
          case 'cachedReadTokens':
            return row.cachedReadTokens
          case 'outputTokens':
            return row.outputTokens
          case 'reasoningTokens':
            return row.reasoningTokens
          case 'cacheHitRate':
            return row.cacheHitRate
          default:
            return row.totalTokens
        }
      },
      sort.dir
    )
  }, [result?.byModel, sortByTab.models])

  const projectShareSegments = useMemo<UsageShareSegment[]>(() => {
    const rows = result?.byProject ?? []
    if (rows.length === 0) return []
    const top = rows.slice(0, 5).filter((r) => r.totalTokens > 0)
    const rest = rows.slice(5).reduce((sum, r) => sum + r.totalTokens, 0)
    const segments: UsageShareSegment[] = top.map((r, idx) => ({
      id: r.projectKey,
      label: r.projectName,
      value: r.totalTokens,
      color: getShareColor(idx)
    }))
    if (rest > 0) {
      segments.push({
        id: '__other__',
        label: `其余 ${rows.length - 5} 个项目`,
        value: rest,
        color: getShareColor(5)
      })
    }
    return segments
  }, [result?.byProject])

  const modelShareSegments = useMemo<UsageShareSegment[]>(() => {
    const rows = result?.byModel ?? []
    if (rows.length === 0) return []
    const top = rows.slice(0, 5).filter((r) => r.totalTokens > 0)
    const rest = rows.slice(5).reduce((sum, r) => sum + r.totalTokens, 0)
    const segments: UsageShareSegment[] = top.map((r, idx) => ({
      id: r.model,
      label: r.displayName ?? r.model,
      value: r.totalTokens,
      color: getShareColor(idx)
    }))
    if (rest > 0) {
      segments.push({
        id: '__other__',
        label: `其余 ${rows.length - 5} 个模型`,
        value: rest,
        color: getShareColor(5)
      })
    }
    return segments
  }, [result?.byModel])

  const peakBucket = useMemo(() => {
    if (!result?.trend || result.trend.length === 0) return null
    let best: UsageTrendBucket | null = null
    for (const b of result.trend) {
      if (b.totalTokens > 0 && (!best || b.totalTokens > best.totalTokens)) {
        best = b
      }
    }
    return best
  }, [result?.trend])

  const hasActiveFilters = Boolean(projectKey || modelFilter || preDrillState)

  const resetFilters = () => {
    setProjectKey('')
    setModelFilter('')
    setPreDrillState(null)
    setDatePreset('7d')
    setCustomFromDate('')
    setCustomToDate('')
    setError(null)
  }

  const handleDrillBucket = (bucket: UsageTrendBucket) => {
    const range = resolveBucketDrillDateRange(bucket, effectiveGranularity)
    if (!range) return
    setPreDrillState({ preset: datePreset, from: customFromDate, to: customToDate })
    setDatePreset('custom')
    setCustomFromDate(range.fromDate)
    setCustomToDate(range.toDate)
    setHoveredBucket(null)
  }

  const handleExitDrill = () => {
    if (preDrillState) {
      setDatePreset(preDrillState.preset)
      setCustomFromDate(preDrillState.from)
      setCustomToDate(preDrillState.to)
      setPreDrillState(null)
    } else {
      setDatePreset('7d')
    }
    setHoveredBucket(null)
  }

  if (isRemote) {
    return (
      <div className="usage-section-card">
        <div className="section-title">
          <span>本机全局用量（对齐 Cockpit Tools · 只读）</span>
        </div>
        <div className="usage-empty-hint" style={{ padding: '18px 12px' }}>
          <span>
            当前为远程连接模式。为保护主机隐私与目录安全，外部 CLI / Desktop 全局日志扫描仅限本机桌面端使用，不对远端开放。
          </span>
        </div>
      </div>
    )
  }

  const totals = result?.totals ?? {
    turnCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    avgDurationMs: null
  }

  const selectedProjectLabel =
    projectKey &&
    (result?.availableProjects.find((p) => p.projectKey === projectKey)?.projectName ??
      result?.byProject.find((p) => p.projectKey === projectKey)?.projectName ??
      projectKey)

  const selectedModelLabel =
    modelFilter &&
    (result?.availableModels.find((m) => m.model === modelFilter)?.displayName ??
      result?.byModel.find((m) => m.model === modelFilter)?.displayName ??
      modelFilter)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Filter & Source Control Strip */}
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
            <strong style={{ color: 'var(--text-1)' }}>Cockpit Tools 同源口径（只读）：</strong>
            直接解析 Antigravity <code className="usage-mono">conversations/*.db</code>（Protobuf）与{' '}
            <code className="usage-mono">conversation_summaries.db</code>，以及 Codex{' '}
            <code className="usage-mono">sessions / archived_sessions</code>；跨分叉按{' '}
            <code className="usage-mono">message_id</code> 与快照签名精确去重。
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11, color: 'var(--text-2)', fontFamily: 'var(--mono)' }}>
              {loading
                ? '扫描中...'
                : result
                  ? `${formatDurationMs(result.durationMs)} · ${formatTimestampShort(result.scannedAt)}`
                  : ''}
            </span>
            <button
              type="button"
              disabled={loading}
              onClick={() => void runScan(true)}
              title="清空增量缓存并重新扫描全部所选本机日志目录"
            >
              <RefreshCw size={12} className={loading ? 'spin' : undefined} />
              {loading ? '扫描中...' : '强制重扫'}
            </button>
          </div>
        </div>

        <div className="usage-filter-bar" style={{ marginTop: 10, marginBottom: 0 }}>
          <div className="usage-filter-group">
            {DATE_PRESETS.map((preset, idx) => (
              <button
                key={preset.id}
                ref={idx === 0 ? firstFilterBtnRef : undefined}
                type="button"
                className={datePreset === preset.id ? 'primary' : ''}
                onClick={() => {
                  setPreDrillState(null)
                  setDatePreset(preset.id)
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>

          {datePreset === 'custom' && (
            <div className="usage-filter-group">
              <input
                type="date"
                aria-label="开始日期"
                value={customFromDate}
                onChange={(e) => {
                  setPreDrillState(null)
                  setCustomFromDate(e.target.value)
                }}
              />
              <span style={{ color: 'var(--text-2)', fontSize: 12 }}>至</span>
              <input
                type="date"
                aria-label="结束日期"
                value={customToDate}
                onChange={(e) => {
                  setPreDrillState(null)
                  setCustomToDate(e.target.value)
                }}
              />
            </div>
          )}

          <select
            aria-label="按本机项目筛选"
            value={projectKey}
            onChange={(e) => setProjectKey(e.target.value)}
          >
            <option value="">全部项目 ({result?.availableProjects.length ?? 0})</option>
            {(result?.availableProjects ?? []).map((p) => (
              <option key={p.projectKey} value={p.projectKey}>
                {p.projectName} ({p.sessionCount})
              </option>
            ))}
          </select>

          <select
            aria-label="按本机模型筛选"
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
          >
            <option value="">全部模型 ({result?.availableModels.length ?? 0})</option>
            {(result?.availableModels ?? []).map((m) => (
              <option key={`${m.engine}:${m.model}`} value={m.model}>
                [{m.engine === 'agy' ? 'AGY' : 'CDX'}] {m.displayName}
              </option>
            ))}
          </select>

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
            {!isSingleDay && (
              <>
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
              </>
            )}
            {hasActiveFilters && (
              <button type="button" className="ghost" onClick={resetFilters}>
                重置
              </button>
            )}
          </div>
        </div>

        {(selectedProjectLabel || selectedModelLabel || preDrillState) && (
          <div className="usage-drill-row" style={{ marginTop: 8 }}>
            {preDrillState && (
              <button
                type="button"
                className="ghost usage-back-pill"
                onClick={handleExitDrill}
              >
                <ArrowLeft size={12} />
                返回多日曲线
              </button>
            )}
            {selectedProjectLabel && (
              <span className="badge usage-session-drill-badge">
                项目：{selectedProjectLabel}
                <button
                  type="button"
                  className="ghost usage-inline-dismiss"
                  aria-label="清除项目筛选"
                  onClick={() => setProjectKey('')}
                >
                  ×
                </button>
              </span>
            )}
            {selectedModelLabel && (
              <span className="badge usage-session-drill-badge">
                模型：{selectedModelLabel}
                <button
                  type="button"
                  className="ghost usage-inline-dismiss"
                  aria-label="清除模型筛选"
                  onClick={() => setModelFilter('')}
                >
                  ×
                </button>
              </span>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="usage-banner error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {/* KPI Summary */}
      <div className="usage-kpi-grid">
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">总消耗 Tokens</div>
          <div className="usage-kpi-value" title={formatTokenExact(totals.totalTokens)}>
            {formatDisplayTokens(totals.totalTokens)}
          </div>
          <div className="usage-kpi-sub">
            {result?.totalSessions ?? 0} 个会话 · {totals.turnCount.toLocaleString('en-US')} 步
            {result && result.deduplicatedEvents > 0
              ? ` · 已去重 ${result.deduplicatedEvents}`
              : ''}
          </div>
        </div>
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">Prompt Cache 命中率</div>
          <div className="usage-kpi-value" style={{ color: 'var(--green)' }}>
            {formatPercent(totals.cacheHitRate, 1)}
          </div>
          <div className="usage-kpi-sub" title={formatTokenExact(totals.cachedReadTokens)}>
            读取 {formatDisplayTokens(totals.cachedReadTokens)}
            {totals.cachedWriteTokens > 0
              ? ` · 写入 ${formatDisplayTokens(totals.cachedWriteTokens)}`
              : ''}
          </div>
        </div>
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">
            {isSingleDay ? '当日峰值小时' : '活跃天数 / 日均 Tokens'}
          </div>
          <div
            className="usage-kpi-value"
            title={
              isSingleDay
                ? peakBucket
                  ? `${peakBucket.bucketKey} · ${formatTokenExact(peakBucket.totalTokens)}`
                  : undefined
                : formatTokenExact(result?.avgTokensPerActiveDay ?? 0)
            }
          >
            {isSingleDay
              ? peakBucket
                ? formatDisplayTokens(peakBucket.totalTokens)
                : '0'
              : formatDisplayTokens(result?.avgTokensPerActiveDay ?? 0)}
          </div>
          <div className="usage-kpi-sub">
            {isSingleDay
              ? peakBucket
                ? `峰值时段 ${peakBucket.bucketKey.slice(-5)} (${peakBucket.turnCount} 步)`
                : '当前日期暂无消耗'
              : `活跃 ${result?.activeDays ?? 0} 天 · 跨 ${result?.byProject.length ?? 0} 个项目`}
          </div>
        </div>
        <div className="usage-kpi-card">
          <div className="usage-kpi-label">输入 / 输出 / 推理</div>
          <div
            className="usage-kpi-value"
            title={`输入 ${formatTokenExact(totals.inputTokens)} / 输出 ${formatTokenExact(totals.outputTokens)} / 推理 ${formatTokenExact(totals.reasoningTokens)}`}
          >
            ↑{formatDisplayTokens(totals.inputTokens)} / ↓
            {formatDisplayTokens(totals.outputTokens)}
          </div>
          <div className="usage-kpi-sub">
            推理思考 {formatDisplayTokens(totals.reasoningTokens)}
          </div>
        </div>
      </div>

      {/* Cockpit Tools Split Overview: Smooth Curve + Token Composition Ring */}
      <div className="usage-overview-split">
        <div className="usage-section-card usage-overview-trend-card">
          <div className="usage-trend-header">
            <div className="usage-trend-title-row">
              <span style={{ fontWeight: 600 }}>
                {isSingleDay
                  ? `每日使用曲线（24 小时分时 · ${datePreset === 'today' ? '今日' : customFromDate}）`
                  : granularity === 'week'
                    ? '多周使用曲线'
                    : '多日使用曲线'}
              </span>
              <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                {isSingleDay
                  ? '按小时展示当日消耗节奏与累计曲线'
                  : '点击任意日期节点下钻查看该日 24 小时分时曲线'}
              </span>
            </div>
          </div>

          {!result || result.trend.length === 0 ? (
            <div className="usage-empty-hint">
              <span>{loading ? '正在扫描本机日志...' : '当前筛选范围下暂无消耗曲线数据'}</span>
            </div>
          ) : (
            <UsageTrendLineChart
              trend={result.trend}
              hoveredBucket={hoveredBucket}
              formatTokens={formatDisplayTokens}
              onHoverBucket={setHoveredBucket}
              onDrillBucket={handleDrillBucket}
              metric={trendMetric}
              onMetricChange={setTrendMetric}
              showCumulative
              showMetricSelector
              isHourly={isSingleDay}
              allowDrill={!isSingleDay}
            />
          )}
        </div>

        <UsageCompositionRing
          totals={totals}
          activeMetric={trendMetric}
          onSelectMetric={setTrendMetric}
          formatTokens={formatDisplayTokens}
        />
      </div>

      {/* Multi-Dimensional Breakdown Tabs (By Project / By Model / By Source) */}
      <div className="usage-section-card">
        <div className="usage-tabs">
          <button
            type="button"
            className={activeTab === 'projects' ? 'primary' : ''}
            onClick={() => setActiveTab('projects')}
          >
            按项目统计 ({result?.byProject.length ?? 0})
          </button>
          <button
            type="button"
            className={activeTab === 'models' ? 'primary' : ''}
            onClick={() => setActiveTab('models')}
          >
            按模型统计 ({result?.byModel.length ?? 0})
          </button>
          <button
            type="button"
            className={activeTab === 'sources' ? 'primary' : ''}
            onClick={() => setActiveTab('sources')}
          >
            按本机来源 ({result?.sources.length ?? 0})
          </button>
        </div>

        {activeTab === 'projects' && (
          <>
            <UsageShareBar
              title="各项目 Token 消耗占比（点击项目筛选）"
              segments={projectShareSegments}
              formatTokens={formatDisplayTokens}
              onSelectSegment={(key) => setProjectKey((prev) => (prev === key ? '' : key))}
            />
            {sortedProjects.length === 0 ? (
              <div className="usage-empty-hint">当前筛选范围下暂无项目消耗记录</div>
            ) : (
              <div className="usage-table-wrap">
                <table className="usage-table">
                  <thead>
                    <tr>
                      {renderSortTh('projects', 'projectName', '项目')}
                      <th>占比</th>
                      {renderSortTh('projects', 'sessionCount', '会话数')}
                      {renderSortTh('projects', 'turnCount', '步数')}
                      {renderSortTh('projects', 'inputTokens', '输入（含缓存）')}
                      {renderSortTh('projects', 'cachedReadTokens', '缓存读取')}
                      {renderSortTh('projects', 'outputTokens', '输出')}
                      {renderSortTh('projects', 'reasoningTokens', '推理')}
                      {renderSortTh('projects', 'cacheHitRate', '命中率')}
                      {renderSortTh('projects', 'totalTokens', '总计 Tokens')}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedProjects.map((row) => (
                      <tr
                        key={row.projectKey}
                        className="usage-clickable-row"
                        title={
                          row.projectPath
                            ? `${row.projectPath}（点击筛选该项目）`
                            : '点击筛选该项目'
                        }
                        onClick={() =>
                          setProjectKey((prev) => (prev === row.projectKey ? '' : row.projectKey))
                        }
                      >
                        <td>
                          <div style={{ fontWeight: 500 }}>{row.projectName}</div>
                          {row.projectPath && (
                            <div
                              style={{
                                fontSize: 10.5,
                                color: 'var(--text-2)',
                                fontFamily: 'var(--mono)',
                                maxWidth: 260,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              {row.projectPath}
                            </div>
                          )}
                        </td>
                        <td>
                          <div className="usage-share-cell">
                            <span className="usage-share-mini-track">
                              <span
                                className="usage-share-mini-fill"
                                style={{ width: `${Math.min(100, row.sharePercent)}%` }}
                              />
                            </span>
                            <span className="usage-mono" style={{ fontSize: 11 }}>
                              {row.sharePercent.toFixed(1)}%
                            </span>
                          </div>
                        </td>
                        <td>{row.sessionCount}</td>
                        <td>{row.turnCount.toLocaleString('en-US')}</td>
                        <td title={formatTokenExact(row.inputTokens)}>
                          {formatDisplayTokens(row.inputTokens)}
                        </td>
                        <td title={formatTokenExact(row.cachedReadTokens)}>
                          {formatDisplayTokens(row.cachedReadTokens)}
                        </td>
                        <td title={formatTokenExact(row.outputTokens)}>
                          {formatDisplayTokens(row.outputTokens)}
                        </td>
                        <td title={formatTokenExact(row.reasoningTokens)}>
                          {formatDisplayTokens(row.reasoningTokens)}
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
          </>
        )}

        {activeTab === 'models' && (
          <>
            <UsageShareBar
              title="各模型 Token 消耗占比（点击模型筛选）"
              segments={modelShareSegments}
              formatTokens={formatDisplayTokens}
              onSelectSegment={(m) => setModelFilter((prev) => (prev === m ? '' : m))}
            />
            {sortedModels.length === 0 ? (
              <div className="usage-empty-hint">当前筛选范围下暂无模型消耗记录</div>
            ) : (
              <div className="usage-table-wrap">
                <table className="usage-table">
                  <thead>
                    <tr>
                      {renderSortTh('models', 'engine', '引擎')}
                      {renderSortTh('models', 'model', '模型')}
                      <th>占比</th>
                      {renderSortTh('models', 'sessionCount', '会话数')}
                      {renderSortTh('models', 'turnCount', '步数')}
                      {renderSortTh('models', 'inputTokens', '输入（含缓存）')}
                      {renderSortTh('models', 'cachedReadTokens', '缓存读取')}
                      {renderSortTh('models', 'outputTokens', '输出')}
                      {renderSortTh('models', 'reasoningTokens', '推理')}
                      {renderSortTh('models', 'cacheHitRate', '命中率')}
                      {renderSortTh('models', 'totalTokens', '总计 Tokens')}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedModels.map((row) => (
                      <tr
                        key={`${row.engine}:${row.model}`}
                        className="usage-clickable-row"
                        title={`原始 ID：${row.model}（点击筛选该模型）`}
                        onClick={() =>
                          setModelFilter((prev) => (prev === row.model ? '' : row.model))
                        }
                      >
                        <td>
                          <span className={`badge ${row.engine}`}>
                            {row.engine === 'agy' ? 'AGY' : 'CODEX'}
                          </span>
                        </td>
                        <td>
                          <div style={{ fontWeight: 500 }}>{row.displayName ?? row.model}</div>
                          {row.displayName && row.displayName !== row.model && (
                            <div
                              style={{
                                fontSize: 10.5,
                                color: 'var(--text-2)',
                                fontFamily: 'var(--mono)'
                              }}
                            >
                              {row.model}
                            </div>
                          )}
                        </td>
                        <td>
                          <div className="usage-share-cell">
                            <span className="usage-share-mini-track">
                              <span
                                className="usage-share-mini-fill"
                                style={{ width: `${Math.min(100, row.sharePercent ?? 0)}%` }}
                              />
                            </span>
                            <span className="usage-mono" style={{ fontSize: 11 }}>
                              {(row.sharePercent ?? 0).toFixed(1)}%
                            </span>
                          </div>
                        </td>
                        <td>{row.sessionCount ?? '—'}</td>
                        <td>{row.turnCount.toLocaleString('en-US')}</td>
                        <td title={formatTokenExact(row.inputTokens)}>
                          {formatDisplayTokens(row.inputTokens)}
                        </td>
                        <td title={formatTokenExact(row.cachedReadTokens)}>
                          {formatDisplayTokens(row.cachedReadTokens)}
                        </td>
                        <td title={formatTokenExact(row.outputTokens)}>
                          {formatDisplayTokens(row.outputTokens)}
                        </td>
                        <td title={formatTokenExact(row.reasoningTokens)}>
                          {formatDisplayTokens(row.reasoningTokens)}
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
          </>
        )}

        {activeTab === 'sources' && (
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>来源</th>
                  <th>状态</th>
                  <th>会话数</th>
                  <th>步数</th>
                  <th>已去重</th>
                  <th>输入（含缓存）</th>
                  <th>缓存读取</th>
                  <th>输出</th>
                  <th>推理</th>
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
                    <td>{src.eventCount.toLocaleString('en-US')}</td>
                    <td>{src.deduplicatedCount}</td>
                    <td title={formatTokenExact(src.totals.inputTokens)}>
                      {formatDisplayTokens(src.totals.inputTokens)}
                    </td>
                    <td title={formatTokenExact(src.totals.cachedReadTokens)}>
                      {formatDisplayTokens(src.totals.cachedReadTokens)}
                    </td>
                    <td title={formatTokenExact(src.totals.outputTokens)}>
                      {formatDisplayTokens(src.totals.outputTokens)}
                    </td>
                    <td title={formatTokenExact(src.totals.reasoningTokens)}>
                      {formatDisplayTokens(src.totals.reasoningTokens)}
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
        )}
      </div>
    </div>
  )
}
