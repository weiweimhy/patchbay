import React, { useCallback, useEffect, useMemo, useState } from 'react'
import type { EngineId, RateLimitWindow } from '@shared/events'
import type {
  EngineQuotaSnapshot,
  UsageAnalyticsQuery,
  UsageExportFormat,
  UsageReportResult,
  UsageTimeGranularity,
  UsageTrendBucket
} from '@shared/types'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  buildTokenBreakdownSegments,
  formatDurationMs,
  formatPercent,
  formatResetTime,
  formatTimestampShort,
  formatTokenCompact,
  formatTokenExact,
  formatWindowDurationMins,
  getPaginationInfo,
  resolveDateRange,
  type UsageDatePreset
} from '../utils/usageReportHelpers'

type ReportTab = 'projects' | 'models' | 'sessions' | 'records'

const DATE_PRESETS: Array<{ id: UsageDatePreset; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'today', label: '今日' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'custom', label: '自定义' }
]

const renderQuotaWindowBar = (label: string, win: RateLimitWindow) => {
  const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)))
  const barClass = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : ''
  return (
    <div className="usage-quota-window" key={label}>
      <div className="usage-quota-window-head">
        <span>
          {label}（{formatWindowDurationMins(win.windowDurationMins)}）
        </span>
        <strong>{pct}%</strong>
      </div>
      <div className="usage-quota-track">
        <div className={`usage-quota-fill ${barClass}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="usage-quota-reset">重置时间：{formatResetTime(win.resetsAt)}</div>
    </div>
  )
}

export interface UsageAnalyticsContentProps {
  active: boolean
  embedded?: boolean
  onClose?: () => void
}

export const UsageAnalyticsContent: React.FC<UsageAnalyticsContentProps> = ({
  active,
  embedded = false,
  onClose
}) => {
  const { projects, sessions } = useWorkspaceStore()
  const caps = useRemoteCapabilities()

  const [datePreset, setDatePreset] = useState<UsageDatePreset>('all')
  const [customFromDate, setCustomFromDate] = useState('')
  const [customToDate, setCustomToDate] = useState('')
  const [projectId, setProjectId] = useState<string>('')
  const [engine, setEngine] = useState<EngineId | ''>('')
  const [model, setModel] = useState<string>('')
  const [sessionId, setSessionId] = useState<string>('')
  const [granularity, setGranularity] = useState<UsageTimeGranularity>('day')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [activeTab, setActiveTab] = useState<ReportTab>('projects')
  const [hoveredBucket, setHoveredBucket] = useState<UsageTrendBucket | null>(null)

  const [report, setReport] = useState<UsageReportResult | null>(null)
  const [knownModels, setKnownModels] = useState<string[]>([])
  const [quotas, setQuotas] = useState<EngineQuotaSnapshot[]>([])
  const [loading, setLoading] = useState(false)
  const [exporting, setExporting] = useState<UsageExportFormat | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects]
  )
  const sessionTitleById = useMemo(
    () => new Map(sessions.map((s) => [s.id, s.title])),
    [sessions]
  )

  const activeQuery = useMemo<UsageAnalyticsQuery>(() => {
    const { fromTs, toTs } = resolveDateRange(datePreset, customFromDate, customToDate)
    return {
      fromTs,
      toTs,
      projectId: projectId || null,
      sessionId: sessionId || null,
      engine: engine || null,
      model: model.trim() || null,
      granularity,
      page,
      pageSize
    }
  }, [datePreset, customFromDate, customToDate, projectId, sessionId, engine, model, granularity, page, pageSize])

  const loadData = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [nextReport, nextQuotas] = await Promise.all([
        transport.getUsageReport(activeQuery),
        transport.getEngineQuotas()
      ])
      setReport(nextReport)
      setKnownModels((prev) => {
        const merged = new Set(prev)
        for (const row of nextReport.byEngineModel) {
          if (row.model) merged.add(row.model)
        }
        return [...merged].sort()
      })
      setQuotas(nextQuotas)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeQuery])

  useEffect(() => {
    if (!active) return
    void loadData()
  }, [active, loadData])

  const availableModels = useMemo(() => {
    const set = new Set<string>(knownModels)
    for (const row of report?.byEngineModel ?? []) {
      if (row.model) set.add(row.model)
    }
    if (model.trim()) set.add(model.trim())
    return [...set].sort()
  }, [knownModels, report?.byEngineModel, model])

  if (!active) return null

  const totals = report?.totals ?? {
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
  const tokenSegments = buildTokenBreakdownSegments(totals)
  const trend = report?.trend ?? []
  const maxTrendTokens = Math.max(1, ...trend.map((b) => b.totalTokens))
  const pagination = getPaginationInfo(page, pageSize, report?.totalRecordCount ?? 0)

  const handleExport = async (format: UsageExportFormat) => {
    setExporting(format)
    setError(null)
    setNotice(null)
    try {
      const saveToDisk = caps.canSaveExportToHostDisk
      const res = await transport.exportUsageReport(activeQuery, format, saveToDisk)
      if (!saveToDisk) {
        await navigator.clipboard.writeText(res.content)
        setNotice(`已复制 ${res.rowCount} 条 ${format.toUpperCase()} 账单记录到剪贴板（远端模式禁写主机磁盘）`)
      } else if (res.savedPath) {
        setNotice(`已导出 ${res.rowCount} 条记录到 ${res.savedPath}`)
      } else {
        setNotice(`已取消保存（当前筛选共 ${res.rowCount} 条可导出记录）`)
      }
    } catch (err) {
      setError(`导出失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setExporting(null)
    }
  }

  const resetFilters = () => {
    setDatePreset('all')
    setCustomFromDate('')
    setCustomToDate('')
    setProjectId('')
    setEngine('')
    setModel('')
    setSessionId('')
    setPage(1)
  }

  const selectedSessionLabel =
    sessionId &&
    (sessionTitleById.get(sessionId) ??
      report?.bySession.find((s) => s.sessionId === sessionId)?.sessionTitle ??
      sessionId.slice(0, 8))

  const headerActions = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <button type="button" disabled={loading} onClick={() => void loadData()}>
        {loading ? '刷新中...' : '刷新'}
      </button>
      <button
        type="button"
        disabled={exporting !== null}
        title={
          caps.canSaveExportToHostDisk
            ? '按当前筛选导出 UTF-8 BOM CSV（兼容 Excel 中文）'
            : '远端模式下复制 CSV 到剪贴板（不写主机磁盘）'
        }
        onClick={() => void handleExport('csv')}
      >
        {exporting === 'csv'
          ? '导出中...'
          : caps.canSaveExportToHostDisk
            ? '导出 CSV'
            : '复制 CSV'}
      </button>
      <button
        type="button"
        disabled={exporting !== null}
        title={
          caps.canSaveExportToHostDisk
            ? '按当前筛选导出完整 JSON 账单'
            : '远端模式下复制 JSON 到剪贴板（不写主机磁盘）'
        }
        onClick={() => void handleExport('json')}
      >
        {exporting === 'json'
          ? '导出中...'
          : caps.canSaveExportToHostDisk
            ? '导出 JSON'
            : '复制 JSON'}
      </button>
      {!embedded && onClose && (
        <button type="button" onClick={onClose}>
          关闭
        </button>
      )}
    </div>
  )

  return (
    <>
      {embedded ? (
        <div className="settings-section-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h3 className="settings-section-title">全局用量与配额账本</h3>
              <span className="badge" title="SQLite usage_records 永久保留，不受 TTL 清理影响">
                永久账本
              </span>
            </div>
            <p className="settings-section-desc">
              跨项目、跨引擎的累计 Token 消耗、缓存命中率与订阅配额窗口统计；单会话实时上下文占用位于输入框工具栏。
            </p>
          </div>
          {headerActions}
        </div>
      ) : (
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>多维 Token 账本与配额观测</strong>
            <span className="badge" title="SQLite usage_records 永久保留，不受 TTL 清理影响">
              永久账本
            </span>
          </div>
          {headerActions}
        </div>
      )}

      <div className={embedded ? 'usage-embedded-body' : 'modal-body usage-modal-body'}>
          {/* Filter Toolbar */}
          <div className="usage-filter-bar">
            <div className="usage-filter-group">
              {DATE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  className={datePreset === preset.id ? 'primary' : ''}
                  onClick={() => {
                    setDatePreset(preset.id)
                    setPage(1)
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
                  value={customFromDate}
                  onChange={(e) => {
                    setCustomFromDate(e.target.value)
                    setPage(1)
                  }}
                />
                <span style={{ color: 'var(--text-2)', fontSize: 12 }}>至</span>
                <input
                  type="date"
                  value={customToDate}
                  onChange={(e) => {
                    setCustomToDate(e.target.value)
                    setPage(1)
                  }}
                />
              </div>
            )}

            <select
              value={projectId}
              onChange={(e) => {
                setProjectId(e.target.value)
                setSessionId('')
                setPage(1)
              }}
            >
              <option value="">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>

            <select
              value={engine}
              onChange={(e) => {
                setEngine((e.target.value as EngineId | '') || '')
                setPage(1)
              }}
            >
              <option value="">全部引擎</option>
              <option value="agy">AGY</option>
              <option value="codex">Codex</option>
            </select>

            <select
              value={model}
              onChange={(e) => {
                setModel(e.target.value)
                setPage(1)
              }}
            >
              <option value="">全部模型</option>
              {availableModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>

            <div className="usage-filter-group" style={{ marginLeft: 'auto' }}>
              <button
                className={granularity === 'day' ? 'primary' : ''}
                onClick={() => setGranularity('day')}
              >
                按日
              </button>
              <button
                className={granularity === 'week' ? 'primary' : ''}
                onClick={() => setGranularity('week')}
              >
                按周
              </button>
              <button className="ghost" onClick={resetFilters}>
                重置
              </button>
            </div>
          </div>

          {selectedSessionLabel && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <span className="badge" style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#93c5fd' }}>
                当前下钻会话：{selectedSessionLabel}
                <button
                  className="ghost"
                  style={{ padding: '0 4px', marginLeft: 4 }}
                  onClick={() => {
                    setSessionId('')
                    setPage(1)
                  }}
                >
                  ×
                </button>
              </span>
            </div>
          )}

          {notice && (
            <div className="usage-banner success">
              <span>{notice}</span>
            </div>
          )}
          {error && (
            <div className="usage-banner error">
              <span>{error}</span>
            </div>
          )}

          {/* Engine Quotas & Tier Strip */}
          <div className="usage-quota-grid">
            {quotas.map((snap) => {
              const rl = snap.rateLimit
              return (
                <div key={snap.engine} className="usage-quota-card">
                  <div className="usage-quota-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className={`badge ${snap.engine}`}>
                        {snap.engine === 'agy' ? 'AGY' : 'CODEX'}
                      </span>
                      <strong>{snap.engine === 'agy' ? 'Antigravity 配额 / Tier' : 'Codex RateLimits'}</strong>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {rl?.tier && <span className="badge">{rl.tier}</span>}
                      {rl?.planType && <span className="badge">{rl.planType}</span>}
                      {rl?.limitId && <span className="badge">{rl.limitId}</span>}
                    </div>
                  </div>
                  {rl ? (
                    <div className="usage-quota-body">
                      {rl.primary && renderQuotaWindowBar('主窗口', rl.primary)}
                      {rl.secondary && renderQuotaWindowBar('次窗口', rl.secondary)}
                      {!rl.primary && !rl.secondary && (
                        <div className="usage-quota-empty">
                          已缓存档位元数据：{rl.tier ?? rl.planType ?? '已识别'}
                        </div>
                      )}
                      <div className="usage-quota-meta">
                        最近更新：{formatTimestampShort(snap.updatedAt)}
                      </div>
                    </div>
                  ) : (
                    <div className="usage-quota-empty">
                      {snap.engine === 'agy'
                        ? '尚未收到 AGY Tier 元数据（发起一次 AGY 对话后自动缓存）'
                        : '尚未收到 Codex 配额推送（发起一次 Codex 对话后自动缓存）'}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {/* KPI Summary Cards */}
          <div className="usage-kpi-grid">
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">总消耗 Tokens</div>
              <div className="usage-kpi-value" title={formatTokenExact(totals.totalTokens)}>
                {formatTokenCompact(totals.totalTokens)}
              </div>
              <div className="usage-kpi-sub">{totals.turnCount} 次回合</div>
            </div>
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Prompt Cache 命中率</div>
              <div className="usage-kpi-value" style={{ color: 'var(--green)' }}>
                {formatPercent(totals.cacheHitRate, 1)}
              </div>
              <div className="usage-kpi-sub">
                命中读取 {formatTokenCompact(totals.cachedReadTokens)}
              </div>
            </div>
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">输入 / 输出 Tokens</div>
              <div className="usage-kpi-value">
                ↑{formatTokenCompact(totals.inputTokens)} / ↓{formatTokenCompact(totals.outputTokens)}
              </div>
              <div className="usage-kpi-sub">
                精确输入 {formatTokenExact(totals.inputTokens)}
              </div>
            </div>
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">推理 / 缓存写入</div>
              <div className="usage-kpi-value">
                {formatTokenCompact(totals.reasoningTokens)} / {formatTokenCompact(totals.cachedWriteTokens)}
              </div>
              <div className="usage-kpi-sub">
                平均耗时 {formatDurationMs(totals.avgDurationMs)}
              </div>
            </div>
          </div>

          {/* 6-Item Token Breakdown */}
          <div className="usage-section-card">
            <div className="section-title">
              <span>6 项 Token 精细拆分</span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>
                Total = {formatTokenExact(totals.totalTokens)}
              </span>
            </div>
            <div className="usage-six-grid">
              <div className="usage-six-item">
                <span>Input</span>
                <strong>{formatTokenExact(totals.inputTokens)}</strong>
              </div>
              <div className="usage-six-item">
                <span>Output</span>
                <strong>{formatTokenExact(totals.outputTokens)}</strong>
              </div>
              <div className="usage-six-item">
                <span>Cache Read</span>
                <strong style={{ color: '#4ade80' }}>{formatTokenExact(totals.cachedReadTokens)}</strong>
              </div>
              <div className="usage-six-item">
                <span>Cache Write</span>
                <strong style={{ color: '#22d3ee' }}>{formatTokenExact(totals.cachedWriteTokens)}</strong>
              </div>
              <div className="usage-six-item">
                <span>Reasoning</span>
                <strong style={{ color: '#c084fc' }}>{formatTokenExact(totals.reasoningTokens)}</strong>
              </div>
              <div className="usage-six-item">
                <span>Total</span>
                <strong>{formatTokenExact(totals.totalTokens)}</strong>
              </div>
            </div>
            <div className="usage-stacked-bar" aria-label="Token 组成比例条">
              {tokenSegments.map(
                (seg) =>
                  seg.ratio > 0 && (
                    <div
                      key={seg.key}
                      style={{
                        width: `${Math.max(1, seg.ratio * 100)}%`,
                        background: seg.color
                      }}
                      title={`${seg.label}: ${formatTokenExact(seg.tokens)} (${formatPercent(seg.ratio, 1)})`}
                    />
                  )
              )}
            </div>
            <div className="usage-legend">
              {tokenSegments.map((seg) => (
                <span key={seg.key} className="usage-legend-item">
                  <i style={{ background: seg.color }} />
                  {seg.label}：{formatTokenCompact(seg.tokens)} ({formatPercent(seg.ratio, 1)})
                </span>
              ))}
            </div>
          </div>

          {/* Trend SVG Chart */}
          <div className="usage-section-card">
            <div className="section-title" style={{ gap: 8, minHeight: 20 }}>
              <span style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                {granularity === 'week' ? '按周消耗趋势' : '按日消耗趋势'}
              </span>
              <span
                style={{
                  fontSize: 11,
                  color: 'var(--text-1)',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  textAlign: 'right'
                }}
                title={
                  hoveredBucket
                    ? `${hoveredBucket.bucketKey} · ${hoveredBucket.turnCount} 轮 · 总计 ${formatTokenExact(hoveredBucket.totalTokens)} · 缓存命中 ${formatPercent(hoveredBucket.cacheHitRate, 1)}`
                    : `共 ${trend.length} 个时间桶（悬停柱状查看明细）`
                }
              >
                {hoveredBucket
                  ? `${hoveredBucket.bucketKey} · ${hoveredBucket.turnCount} 轮 · 总计 ${formatTokenExact(hoveredBucket.totalTokens)} · 缓存命中 ${formatPercent(hoveredBucket.cacheHitRate, 1)}`
                  : `共 ${trend.length} 个时间桶（悬停柱状查看明细）`}
              </span>
            </div>
            {trend.length === 0 ? (
              <div className="usage-empty-hint">当前筛选条件下暂无消耗趋势数据</div>
            ) : (
              <div className="usage-chart-wrap">
                <svg
                  className="usage-trend-svg"
                  viewBox={`0 0 ${Math.max(560, trend.length * 56)} 150`}
                  preserveAspectRatio="none"
                >
                  <line x1="0" y1="120" x2={Math.max(560, trend.length * 56)} y2="120" stroke="#2a3140" />
                  {trend.map((bucket, idx) => {
                    const width = Math.max(560, trend.length * 56)
                    const slotW = width / trend.length
                    const barW = Math.min(34, Math.max(12, slotW * 0.56))
                    const x = idx * slotW + (slotW - barW) / 2
                    const totalH = Math.max(4, Math.round((bucket.totalTokens / maxTrendTokens) * 102))
                    const cachedH =
                      bucket.totalTokens > 0
                        ? Math.min(
                            totalH,
                            Math.round((bucket.cachedReadTokens / bucket.totalTokens) * totalH)
                          )
                        : 0
                    const y = 120 - totalH
                    return (
                      <g
                        key={bucket.bucketKey}
                        onMouseEnter={() => setHoveredBucket(bucket)}
                        onMouseLeave={() => setHoveredBucket(null)}
                        style={{ cursor: 'pointer' }}
                      >
                        <rect
                          x={x}
                          y={y}
                          width={barW}
                          height={totalH}
                          rx={3}
                          fill="#3b82f6"
                          opacity={hoveredBucket?.bucketKey === bucket.bucketKey ? 1 : 0.82}
                        >
                          <title>
                            {`${bucket.bucketKey}\n回合: ${bucket.turnCount}\n总计: ${formatTokenExact(bucket.totalTokens)}\n缓存读取: ${formatTokenExact(bucket.cachedReadTokens)} (${formatPercent(bucket.cacheHitRate, 1)})`}
                          </title>
                        </rect>
                        {cachedH > 0 && (
                          <rect
                            x={x}
                            y={120 - cachedH}
                            width={barW}
                            height={cachedH}
                            rx={2}
                            fill="#22c55e"
                          />
                        )}
                        <text
                          x={x + barW / 2}
                          y={138}
                          textAnchor="middle"
                          fill="#94a3b8"
                          fontSize="10"
                        >
                          {bucket.bucketKey.length > 7
                            ? bucket.bucketKey.slice(5)
                            : bucket.bucketKey}
                        </text>
                      </g>
                    )
                  })}
                </svg>
              </div>
            )}
          </div>

          {/* Multi-Dimensional Breakdown Tabs */}
          <div className="usage-section-card">
            <div className="usage-tabs">
              <button
                className={activeTab === 'projects' ? 'primary' : ''}
                onClick={() => setActiveTab('projects')}
              >
                按项目 ({report?.byProject.length ?? 0})
              </button>
              <button
                className={activeTab === 'models' ? 'primary' : ''}
                onClick={() => setActiveTab('models')}
              >
                按引擎 / 模型 ({report?.byEngineModel.length ?? 0})
              </button>
              <button
                className={activeTab === 'sessions' ? 'primary' : ''}
                onClick={() => setActiveTab('sessions')}
              >
                按会话 ({report?.bySession.length ?? 0})
              </button>
              <button
                className={activeTab === 'records' ? 'primary' : ''}
                onClick={() => setActiveTab('records')}
              >
                单轮明细 ({report?.totalRecordCount ?? 0})
              </button>
            </div>

            <div className="usage-table-wrap">
              {activeTab === 'projects' && (
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>项目</th>
                      <th>回合</th>
                      <th>输入</th>
                      <th>输出</th>
                      <th>缓存读取</th>
                      <th>推理</th>
                      <th>总计</th>
                      <th>缓存命中率</th>
                      <th>平均耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(report?.byProject ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={9} className="usage-empty-cell">
                          暂无数据
                        </td>
                      </tr>
                    ) : (
                      (report?.byProject ?? []).map((row) => (
                        <tr
                          key={row.projectId}
                          className="usage-clickable-row"
                          title="点击筛选该项目"
                          onClick={() => {
                            setProjectId(row.projectId)
                            setSessionId('')
                            setPage(1)
                          }}
                        >
                          <td>{row.projectName}</td>
                          <td>{row.turnCount}</td>
                          <td>{formatTokenExact(row.inputTokens)}</td>
                          <td>{formatTokenExact(row.outputTokens)}</td>
                          <td>{formatTokenExact(row.cachedReadTokens)}</td>
                          <td>{formatTokenExact(row.reasoningTokens)}</td>
                          <td>
                            <strong>{formatTokenExact(row.totalTokens)}</strong>
                          </td>
                          <td>{formatPercent(row.cacheHitRate, 1)}</td>
                          <td>{formatDurationMs(row.avgDurationMs)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}

              {activeTab === 'models' && (
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>引擎</th>
                      <th>模型</th>
                      <th>回合</th>
                      <th>输入</th>
                      <th>输出</th>
                      <th>缓存读取</th>
                      <th>推理</th>
                      <th>总计</th>
                      <th>缓存命中率</th>
                      <th>平均耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(report?.byEngineModel ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={10} className="usage-empty-cell">
                          暂无数据
                        </td>
                      </tr>
                    ) : (
                      (report?.byEngineModel ?? []).map((row) => (
                        <tr
                          key={`${row.engine}:${row.model}`}
                          className="usage-clickable-row"
                          title="点击筛选该引擎与模型"
                          onClick={() => {
                            setEngine(row.engine)
                            setModel(row.model)
                            setPage(1)
                          }}
                        >
                          <td>
                            <span className={`badge ${row.engine}`}>
                              {row.engine === 'agy' ? 'AGY' : 'CDX'}
                            </span>
                          </td>
                          <td className="usage-mono">{row.model}</td>
                          <td>{row.turnCount}</td>
                          <td>{formatTokenExact(row.inputTokens)}</td>
                          <td>{formatTokenExact(row.outputTokens)}</td>
                          <td>{formatTokenExact(row.cachedReadTokens)}</td>
                          <td>{formatTokenExact(row.reasoningTokens)}</td>
                          <td>
                            <strong>{formatTokenExact(row.totalTokens)}</strong>
                          </td>
                          <td>{formatPercent(row.cacheHitRate, 1)}</td>
                          <td>{formatDurationMs(row.avgDurationMs)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}

              {activeTab === 'sessions' && (
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>会话</th>
                      <th>项目</th>
                      <th>引擎 / 模型</th>
                      <th>回合</th>
                      <th>总计</th>
                      <th>缓存命中率</th>
                      <th>最近活跃</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(report?.bySession ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={7} className="usage-empty-cell">
                          暂无数据
                        </td>
                      </tr>
                    ) : (
                      (report?.bySession ?? []).map((row) => (
                        <tr
                          key={row.sessionId}
                          className="usage-clickable-row"
                          title="点击下钻该会话单轮明细"
                          onClick={() => {
                            setSessionId(row.sessionId)
                            setActiveTab('records')
                            setPage(1)
                          }}
                        >
                          <td>{row.sessionTitle}</td>
                          <td>{projectNameById.get(row.projectId) ?? row.projectId.slice(0, 8)}</td>
                          <td>
                            <span className={`badge ${row.engine}`} style={{ marginRight: 5 }}>
                              {row.engine === 'agy' ? 'AGY' : 'CDX'}
                            </span>
                            <span className="usage-mono">{row.model ?? 'default'}</span>
                          </td>
                          <td>{row.turnCount}</td>
                          <td>
                            <strong>{formatTokenExact(row.totalTokens)}</strong>
                          </td>
                          <td>{formatPercent(row.cacheHitRate, 1)}</td>
                          <td className="usage-mono">{formatTimestampShort(row.lastUsedAt)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}

              {activeTab === 'records' && (
                <>
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>项目 / 会话</th>
                        <th>引擎 / 模型</th>
                        <th>输入</th>
                        <th>输出</th>
                        <th>缓存读/写</th>
                        <th>推理</th>
                        <th>总计</th>
                        <th>耗时</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(report?.records ?? []).length === 0 ? (
                        <tr>
                          <td colSpan={9} className="usage-empty-cell">
                            暂无单轮明细记录
                          </td>
                        </tr>
                      ) : (
                        (report?.records ?? []).map((rec) => (
                          <tr key={rec.id}>
                            <td className="usage-mono">{formatTimestampShort(rec.createdAt)}</td>
                            <td>
                              <div>{projectNameById.get(rec.projectId) ?? rec.projectId.slice(0, 8)}</div>
                              <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                                {sessionTitleById.get(rec.sessionId) ?? rec.sessionId.slice(0, 8)}
                              </div>
                            </td>
                            <td>
                              <span className={`badge ${rec.engine}`} style={{ marginRight: 5 }}>
                                {rec.engine === 'agy' ? 'AGY' : 'CDX'}
                              </span>
                              <span className="usage-mono">{rec.model ?? 'default'}</span>
                            </td>
                            <td>{formatTokenExact(rec.inputTokens)}</td>
                            <td>{formatTokenExact(rec.outputTokens)}</td>
                            <td>
                              {formatTokenExact(rec.cachedReadTokens)} /{' '}
                              {formatTokenExact(rec.cachedWriteTokens)}
                            </td>
                            <td>{formatTokenExact(rec.reasoningTokens)}</td>
                            <td>
                              <strong>{formatTokenExact(rec.totalTokens)}</strong>
                            </td>
                            <td>{formatDurationMs(rec.durationMs)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>

                  <div className="usage-pagination">
                    <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                      显示 {pagination.rangeStart}–{pagination.rangeEnd} / 共 {pagination.totalRecords} 条
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <select
                        value={pageSize}
                        onChange={(e) => {
                          setPageSize(Number(e.target.value))
                          setPage(1)
                        }}
                      >
                        <option value={20}>20 条/页</option>
                        <option value={50}>50 条/页</option>
                        <option value={100}>100 条/页</option>
                      </select>
                      <button
                        disabled={!pagination.hasPrev}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                      >
                        上一页
                      </button>
                      <span style={{ fontSize: 12 }}>
                        第 {pagination.page} / {pagination.totalPages} 页
                      </span>
                      <button
                        disabled={!pagination.hasNext}
                        onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                      >
                        下一页
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
    </>
  )
}

export const UsageReportModal: React.FC = () => {
  const { usageReportOpen, setUsageReportOpen } = useWorkspaceStore()

  useEffect(() => {
    if (!usageReportOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setUsageReportOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [usageReportOpen, setUsageReportOpen])

  if (!usageReportOpen) return null

  return (
    <div className="modal-backdrop" onClick={() => setUsageReportOpen(false)}>
      <div
        className="modal-card usage-modal-card"
        role="dialog"
        aria-label="多维 Token 账本与配额观测报表"
        onClick={(e) => e.stopPropagation()}
      >
        <UsageAnalyticsContent active={usageReportOpen} onClose={() => setUsageReportOpen(false)} />
      </div>
    </div>
  )
}
