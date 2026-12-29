import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/11-plugins-usage-remote.css'
import { useShallow } from 'zustand/react/shallow'
import { BarChart3, RefreshCw, RotateCcw, TrendingUp, X } from 'lucide-react'
import type { EngineId, RateLimitWindow } from '@shared/events'
import type {
  EngineQuotaSnapshot,
  UsageAnalyticsQuery,
  UsageExportFormat,
  UsageReportResult,
  UsageTimeGranularity,
  UsageTrendBucket
} from '@shared/types'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import { getEngineShortLabel, getEngineUpperBadgeText } from '../utils/engineLabels'
import {
  buildStackedBarSegments,
  buildTokenBreakdownSegments,
  buildTrendChartModel,
  clampPageToTotal,
  evaluateQuotaWindowTone,
  formatContextUsageCell,
  formatDurationMs,
  formatPercent,
  formatQuotaWindowPercentages,
  formatRawQuotaUsedPercent,
  formatResetCountdown,
  formatResetTime,
  formatTimestampShort,
  formatTokenCompact,
  formatTokenExact,
  formatWindowDurationMins,
  getPaginationInfo,
  isQuotaLowWatermark,
  isSingleDayDateSelection,
  resolveBucketDrillDateRange,
  resolveDateRange,
  resolveModelsForEngine,
  resolveProjectFilterOptions,
  shouldClearModelOnEngineChange,
  sortUsageRows,
  triggerBrowserBlobDownload,
  validateCustomDateRange,
  type EngineModelPair,
  type SortDirection,
  type UsageDatePreset
} from '../utils/usageReportHelpers'
import { LocalGlobalUsagePanel } from './LocalGlobalUsagePanel'
import { ModalShell } from './ModalShell'
import { UsageCompositionRing } from './UsageCompositionRing'
import { UsageTrendLineChart, type UsageTrendMetric } from './UsageTrendLineChart'

type ReportTab = 'projects' | 'models' | 'sessions' | 'records'
type UsageViewScope = 'ledger' | 'local-global'

const INITIAL_ENGINE_QUOTAS: EngineQuotaSnapshot[] = [
  { engine: 'agy', rateLimit: null, updatedAt: null, sourceSessionId: null },
  { engine: 'codex', rateLimit: null, updatedAt: null, sourceSessionId: null }
]

const createEmptyQuotaSnapshot = (engine: EngineId): EngineQuotaSnapshot => ({
  engine,
  rateLimit: null,
  updatedAt: null,
  sourceSessionId: null
})

const EMPTY_USAGE_TOTALS: UsageReportResult['totals'] = {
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

interface TableSortState {
  key: string
  dir: SortDirection
}

const DATE_PRESETS: Array<{ id: UsageDatePreset; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'today', label: '今日 (24h)' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'month', label: '本月' },
  { id: 'custom', label: '自定义' }
]

const renderQuotaWindowBar = (
  label: string,
  win: RateLimitWindow,
  spendControlReached?: boolean | null,
  keyOverride?: string
) => {
  const { usedPct, remainingPct } = formatQuotaWindowPercentages(win.usedPercent)
  const rawUsedPct = formatRawQuotaUsedPercent(win.usedPercent)
  const tone = evaluateQuotaWindowTone(win.usedPercent, spendControlReached)
  const barClass = tone === 'danger' ? 'danger' : tone === 'warn' ? 'warn' : ''
  const countdown = formatResetCountdown(win.resetsAt)
  return (
    <div className="usage-quota-window" key={keyOverride ?? label}>
      <div className="usage-quota-window-head">
        <span>
          {label}（{formatWindowDurationMins(win.windowDurationMins)}）
        </span>
        <strong
          className={`usage-quota-pct${tone === 'danger' ? ' is-danger' : ''}`}
          title={rawUsedPct > 100 ? `原生上报已用 ${rawUsedPct}%（进度条上限 100%）` : undefined}
        >
          已用 {rawUsedPct}% · 剩余 {remainingPct}%
        </strong>
      </div>
      <div className="usage-quota-track">
        <div className={`usage-quota-fill ${barClass}`} style={{ width: `${usedPct}%` }} />
      </div>
      <div className="usage-quota-reset">
        重置时间：{formatResetTime(win.resetsAt)}
        {countdown ? `（${countdown}）` : ''}
      </div>
    </div>
  )
}

export interface UsageAnalyticsContentProps {
  active: boolean
  embedded?: boolean
  onClose?: () => void
  firstFilterBtnRef?: React.RefObject<HTMLButtonElement | null>
}

export const UsageAnalyticsContent: React.FC<UsageAnalyticsContentProps> = ({
  active,
  embedded = false,
  onClose,
  firstFilterBtnRef
}) => {
  const { projects, sessions } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions
    }))
  )
  const caps = useRemoteCapabilities()
  const hostSessionKey = useRemoteHostStore((s) => `${s.mode}:${s.activeProfileId ?? 'local'}`)

  const [viewScope, setViewScope] = useState<UsageViewScope>(() =>
    caps.isRemote ? 'ledger' : 'local-global'
  )
  const [datePreset, setDatePreset] = useState<UsageDatePreset>('all')
  const [customFromDate, setCustomFromDate] = useState('')
  const [customToDate, setCustomToDate] = useState('')
  const [projectId, setProjectId] = useState<string>('')
  const [engine, setEngine] = useState<EngineId | ''>('')
  const [model, setModel] = useState<string>('')
  const [sessionId, setSessionId] = useState<string>('')
  const [granularity, setGranularity] = useState<Exclude<UsageTimeGranularity, 'hour'>>('day')
  const [trendChartMode, setTrendChartMode] = useState<'line' | 'bar'>('line')
  const [trendMetric, setTrendMetric] = useState<UsageTrendMetric>('totalTokens')
  const [tokenUnitMode, setTokenUnitMode] = useState<'compact' | 'exact'>('compact')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [activeTab, setActiveTab] = useState<ReportTab>('projects')
  const [hoveredBucket, setHoveredBucket] = useState<UsageTrendBucket | null>(null)
  const [tableSortByTab, setTableSortByTab] = useState<Record<ReportTab, TableSortState>>({
    projects: { key: 'totalTokens', dir: 'desc' },
    models: { key: 'totalTokens', dir: 'desc' },
    sessions: { key: 'totalTokens', dir: 'desc' },
    records: { key: 'createdAt', dir: 'desc' }
  })

  const [report, setReport] = useState<UsageReportResult | null>(null)
  const [knownEngineModels, setKnownEngineModels] = useState<EngineModelPair[]>([])
  const [quotas, setQuotas] = useState<EngineQuotaSnapshot[]>(() => INITIAL_ENGINE_QUOTAS)
  const [reportLoading, setReportLoading] = useState(false)
  const [quotaLoadingByEngine, setQuotaLoadingByEngine] = useState<Record<EngineId, boolean>>({
    agy: false,
    codex: false,
    workbuddy: false
  })
  const [reloadingQuotaEngine, setReloadingQuotaEngine] = useState<EngineId | null>(null)
  const [exporting, setExporting] = useState<UsageExportFormat | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const requestSeqRef = useRef(0)
  const quotaSeqByEngineRef = useRef<Record<EngineId, number>>({ agy: 0, codex: 0, workbuddy: 0 })
  const quotasLoadedRef = useRef(false)
  const mountedRef = useRef(true)
  const exportInFlightRef = useRef(false)
  const hostSessionKeyRef = useRef(hostSessionKey)
  hostSessionKeyRef.current = hostSessionKey

  const isAnyQuotaLoading =
    quotaLoadingByEngine.agy || quotaLoadingByEngine.codex || quotaLoadingByEngine.workbuddy
  const loading = reportLoading || isAnyQuotaLoading

  useEffect(() => {
    const quotaSeqByEngine = quotaSeqByEngineRef.current
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
      quotaSeqByEngine.agy += 1
      quotaSeqByEngine.codex += 1
      quotaSeqByEngine.workbuddy += 1
    }
  }, [])

  // Reset filters, known engine/model list, and cached report/quotas when switching remote host
  useEffect(() => {
    requestSeqRef.current += 1
    quotaSeqByEngineRef.current.agy += 1
    quotaSeqByEngineRef.current.codex += 1
    quotaSeqByEngineRef.current.workbuddy += 1
    quotasLoadedRef.current = false
    setViewScope(caps.isRemote ? 'ledger' : 'local-global')
    setDatePreset('all')
    setCustomFromDate('')
    setCustomToDate('')
    setProjectId('')
    setEngine('')
    setModel('')
    setSessionId('')
    setPage(1)
    setReport(null)
    setKnownEngineModels([])
    setQuotas(INITIAL_ENGINE_QUOTAS)
    setReportLoading(false)
    setQuotaLoadingByEngine({ agy: false, codex: false, workbuddy: false })
    setNotice(null)
    setError(null)
  }, [hostSessionKey, caps.isRemote])

  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects]
  )
  const sessionTitleById = useMemo(
    () => new Map(sessions.map((s) => [s.id, s.title])),
    [sessions]
  )

  const dateRangeError = useMemo(
    () => validateCustomDateRange(datePreset, customFromDate, customToDate),
    [datePreset, customFromDate, customToDate]
  )

  const isSingleDay = useMemo(
    () => isSingleDayDateSelection(datePreset, customFromDate, customToDate),
    [datePreset, customFromDate, customToDate]
  )
  const effectiveGranularity: UsageTimeGranularity = isSingleDay ? 'hour' : granularity

  const activeQuery = useMemo<UsageAnalyticsQuery>(() => {
    const { fromTs, toTs } = resolveDateRange(datePreset, customFromDate, customToDate)
    return {
      fromTs,
      toTs,
      projectId: projectId || null,
      sessionId: sessionId || null,
      engine: engine || null,
      model: model.trim() || null,
      granularity: effectiveGranularity,
      tzOffsetMinutes: new Date().getTimezoneOffset(),
      page,
      pageSize
    }
  }, [datePreset, customFromDate, customToDate, projectId, sessionId, engine, model, effectiveGranularity, page, pageSize])

  const loadQuotas = useCallback(
    async (forceRefresh = false, targetEngines?: EngineId[]) => {
      const hostKey = hostSessionKeyRef.current
      const enginesToFetch: EngineId[] =
        targetEngines && targetEngines.length > 0 ? targetEngines : ['codex', 'agy']

      // Remote mode: host enforces TTL cache and strips getEngineQuotas args, so issue a single call
      if (caps.isRemote) {
        const seqs: Record<EngineId, number> = {
          agy: ++quotaSeqByEngineRef.current.agy,
          codex: ++quotaSeqByEngineRef.current.codex,
          workbuddy: ++quotaSeqByEngineRef.current.workbuddy
        }
        setQuotaLoadingByEngine({ agy: true, codex: true, workbuddy: false })
        try {
          const nextQuotas = await transport.getEngineQuotas()
          if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
          quotasLoadedRef.current = true
          setQuotas((prev) =>
            (['agy', 'codex'] as const).map((eng) => {
              if (seqs[eng] !== quotaSeqByEngineRef.current[eng]) {
                return prev.find((q) => q.engine === eng) ?? createEmptyQuotaSnapshot(eng)
              }
              return (
                nextQuotas.find((q) => q.engine === eng) ??
                prev.find((q) => q.engine === eng) ??
                createEmptyQuotaSnapshot(eng)
              )
            })
          )
        } catch {
          // Quota probe failure is non-blocking; never break SQLite usage ledger rendering
        } finally {
          if (mountedRef.current && hostKey === hostSessionKeyRef.current) {
            setQuotaLoadingByEngine((prev) => ({
              agy: seqs.agy === quotaSeqByEngineRef.current.agy ? false : prev.agy,
              codex: seqs.codex === quotaSeqByEngineRef.current.codex ? false : prev.codex,
              workbuddy: seqs.workbuddy === quotaSeqByEngineRef.current.workbuddy ? false : prev.workbuddy
            }))
          }
        }
        return
      }

      // Local mode: probe each engine independently so fast Codex (~1.5s) renders immediately
      // without being blocked by slower AGY CLI (~6-10s) or canceled by ledger filter changes.
      const tasks = enginesToFetch.map(async (targetEngine) => {
        const seq = ++quotaSeqByEngineRef.current[targetEngine]
        setQuotaLoadingByEngine((prev) => ({ ...prev, [targetEngine]: true }))
        try {
          const snapshots = await transport.getEngineQuotas({
            forceRefresh,
            engines: [targetEngine]
          })
          if (
            !mountedRef.current ||
            seq !== quotaSeqByEngineRef.current[targetEngine] ||
            hostKey !== hostSessionKeyRef.current
          ) {
            return
          }
          const matched = snapshots.find((s) => s.engine === targetEngine)
          if (matched) {
            quotasLoadedRef.current = true
            setQuotas((prev) =>
              (['agy', 'codex'] as const).map((eng) =>
                eng === targetEngine
                  ? matched
                  : prev.find((q) => q.engine === eng) ??
                    snapshots.find((s) => s.engine === eng) ??
                    createEmptyQuotaSnapshot(eng)
              )
            )
          }
        } catch {
          // Quota probe failure is non-blocking; never break the sibling engine or SQLite ledger
        } finally {
          if (
            mountedRef.current &&
            seq === quotaSeqByEngineRef.current[targetEngine] &&
            hostKey === hostSessionKeyRef.current
          ) {
            setQuotaLoadingByEngine((prev) => ({ ...prev, [targetEngine]: false }))
          }
        }
      })

      await Promise.allSettled([...tasks])
    },
    [caps.isRemote]
  )

  const loadReport = useCallback(async () => {
    if (dateRangeError) {
      requestSeqRef.current += 1
      setReportLoading(false)
      setError(dateRangeError)
      return
    }
    const reqSeq = ++requestSeqRef.current
    const hostKey = hostSessionKeyRef.current
    setReportLoading(true)
    setError(null)
    try {
      const nextReport = await transport.getUsageReport(activeQuery)
      if (!mountedRef.current || reqSeq !== requestSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      const clampedPage = clampPageToTotal(page, pageSize, nextReport.totalRecordCount)
      if (nextReport.totalRecordCount > 0 && page > clampedPage) {
        setPage(clampedPage)
        return
      }
      setReport(nextReport)
      setKnownEngineModels((prev) => {
        const merged = new Map<string, EngineModelPair>()
        for (const item of prev) {
          merged.set(`${item.engine}:${item.model}`, item)
        }
        for (const row of nextReport.byEngineModel) {
          if (row.model) {
            merged.set(`${row.engine}:${row.model}`, { engine: row.engine, model: row.model })
          }
        }
        return [...merged.values()]
      })
    } catch (err) {
      if (!mountedRef.current || reqSeq !== requestSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqSeq === requestSeqRef.current && hostKey === hostSessionKeyRef.current) {
        setReportLoading(false)
      }
    }
  }, [activeQuery, dateRangeError, page, pageSize])

  const loadData = useCallback(
    async (forceQuotaRefresh = false) => {
      await Promise.allSettled([
        loadReport(),
        forceQuotaRefresh || !quotasLoadedRef.current
          ? loadQuotas(forceQuotaRefresh)
          : Promise.resolve()
      ])
    },
    [loadReport, loadQuotas]
  )

  useEffect(() => {
    if (!active) {
      requestSeqRef.current += 1
      setReportLoading(false)
      return
    }
    void loadReport()
  }, [active, hostSessionKey, loadReport])

  useEffect(() => {
    if (!active) {
      quotaSeqByEngineRef.current.agy += 1
      quotaSeqByEngineRef.current.codex += 1
      quotasLoadedRef.current = false
      setQuotaLoadingByEngine({ agy: false, codex: false, workbuddy: false })
      return
    }
    // Always fetch fresh quotas on opening the Usage view in local mode so Codex / AGY windows
    // never stall on the 3-minute background TTL cache; remote hosts still enforce TTL via guard.
    void loadQuotas(!caps.isRemote)
  }, [active, hostSessionKey, caps.isRemote, loadQuotas])

  const mergedEngineModels = useMemo<EngineModelPair[]>(() => {
    const merged = new Map<string, EngineModelPair>()
    for (const item of knownEngineModels) {
      merged.set(`${item.engine}:${item.model}`, item)
    }
    for (const row of report?.byEngineModel ?? []) {
      if (row.model) {
        merged.set(`${row.engine}:${row.model}`, { engine: row.engine, model: row.model })
      }
    }
    return [...merged.values()]
  }, [knownEngineModels, report?.byEngineModel])

  const availableModels = useMemo(
    () => resolveModelsForEngine(mergedEngineModels, engine, model),
    [mergedEngineModels, engine, model]
  )

  const projectFilterMeta = useMemo(
    () => resolveProjectFilterOptions(projects, report?.byProject ?? [], projectId),
    [projects, report?.byProject, projectId]
  )

  const toggleTabSort = (tab: ReportTab, key: string) => {
    setTableSortByTab((prev) => {
      const cur = prev[tab]
      const nextDir: SortDirection = cur.key === key && cur.dir === 'desc' ? 'asc' : 'desc'
      return { ...prev, [tab]: { key, dir: nextDir } }
    })
  }

  const renderSortHeader = (tab: ReportTab, key: string, label: string) => {
    const cur = tableSortByTab[tab]
    const activeSort = cur.key === key
    return (
      <th aria-sort={activeSort ? (cur.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
        <button
          type="button"
          className={`ghost usage-sort-btn ${activeSort ? 'active' : ''}`}
          onClick={() => toggleTabSort(tab, key)}
        >
          <span>{label}</span>
          <span className="usage-sort-arrow" aria-hidden="true">
            {activeSort ? (cur.dir === 'asc' ? '▲' : '▼') : '⇅'}
          </span>
        </button>
      </th>
    )
  }

  const sortedByProject = useMemo(() => {
    const rows = report?.byProject ?? []
    const sort = tableSortByTab.projects
    return sortUsageRows(
      rows,
      (row) => {
        switch (sort.key) {
          case 'projectName':
            return row.projectName
          case 'turnCount':
            return row.turnCount
          case 'inputTokens':
            return row.inputTokens
          case 'outputTokens':
            return row.outputTokens
          case 'cachedReadTokens':
            return row.cachedReadTokens
          case 'reasoningTokens':
            return row.reasoningTokens
          case 'cacheHitRate':
            return row.cacheHitRate
          case 'avgDurationMs':
            return row.avgDurationMs
          default:
            return row.totalTokens
        }
      },
      sort.dir
    )
  }, [report?.byProject, tableSortByTab.projects])

  const sortedByEngineModel = useMemo(() => {
    const rows = report?.byEngineModel ?? []
    const sort = tableSortByTab.models
    return sortUsageRows(
      rows,
      (row) => {
        switch (sort.key) {
          case 'engine':
            return row.engine
          case 'model':
            return row.model
          case 'turnCount':
            return row.turnCount
          case 'inputTokens':
            return row.inputTokens
          case 'outputTokens':
            return row.outputTokens
          case 'cachedReadTokens':
            return row.cachedReadTokens
          case 'reasoningTokens':
            return row.reasoningTokens
          case 'cacheHitRate':
            return row.cacheHitRate
          case 'avgDurationMs':
            return row.avgDurationMs
          default:
            return row.totalTokens
        }
      },
      sort.dir
    )
  }, [report?.byEngineModel, tableSortByTab.models])

  const sortedBySession = useMemo(() => {
    const rows = report?.bySession ?? []
    const sort = tableSortByTab.sessions
    return sortUsageRows(
      rows,
      (row) => {
        switch (sort.key) {
          case 'sessionTitle':
            return row.sessionTitle
          case 'projectName':
            return projectNameById.get(row.projectId) ?? row.projectId
          case 'model':
            return `${row.engine}:${row.model ?? 'default'}`
          case 'turnCount':
            return row.turnCount
          case 'cacheHitRate':
            return row.cacheHitRate
          case 'lastUsedAt':
            return row.lastUsedAt
          default:
            return row.totalTokens
        }
      },
      sort.dir
    )
  }, [report?.bySession, tableSortByTab.sessions, projectNameById])

  const sortedRecords = useMemo(() => {
    const rows = report?.records ?? []
    const sort = tableSortByTab.records
    return sortUsageRows(
      rows,
      (rec) => {
        switch (sort.key) {
          case 'project':
            return projectNameById.get(rec.projectId) ?? rec.projectId
          case 'model':
            return `${rec.engine}:${rec.model ?? 'default'}`
          case 'inputTokens':
            return rec.inputTokens
          case 'outputTokens':
            return rec.outputTokens
          case 'cachedReadTokens':
            return rec.cachedReadTokens
          case 'reasoningTokens':
            return rec.reasoningTokens
          case 'contextUsed':
            return rec.contextUsed
          case 'totalTokens':
            return rec.totalTokens
          case 'durationMs':
            return rec.durationMs
          default:
            return rec.createdAt
        }
      },
      sort.dir
    )
  }, [report?.records, tableSortByTab.records, projectNameById])

  const hasActiveFilters =
    datePreset !== 'all' ||
    Boolean(customFromDate) ||
    Boolean(customToDate) ||
    Boolean(projectId) ||
    Boolean(engine) ||
    Boolean(model) ||
    Boolean(sessionId)

  const totals = report?.totals ?? EMPTY_USAGE_TOTALS
  const tokenSegments = useMemo(() => buildTokenBreakdownSegments(totals), [totals])
  const stackedSegments = useMemo(() => buildStackedBarSegments(tokenSegments), [tokenSegments])
  const trend = useMemo(() => report?.trend ?? [], [report?.trend])
  const trendChart = useMemo(() => buildTrendChartModel(trend), [trend])
  const pagination = getPaginationInfo(page, pageSize, report?.totalRecordCount ?? 0)

  const formatDisplayTokens = useCallback(
    (value: number | null | undefined): string =>
      tokenUnitMode === 'compact' ? formatTokenCompact(value) : formatTokenExact(value),
    [tokenUnitMode]
  )

  const handleReloadQuotaEngine = useCallback(
    async (targetEngine: EngineId) => {
      if (caps.isRemote || reloadingQuotaEngine !== null) return
      const hostKey = hostSessionKeyRef.current
      setReloadingQuotaEngine(targetEngine)
      try {
        const res = await transport.reloadEngineRuntime({
          engines: [targetEngine],
          refreshAuth: true,
          refreshQuotas: false,
          refreshModels: false
        })
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        await loadQuotas(true, [targetEngine])
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        pushToast({
          id: `usage-reload-${targetEngine}`,
          tone: 'success',
          message: res.summary,
          durationMs: 3200
        })
      } catch (err) {
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        pushToast({
          id: `usage-reload-err-${targetEngine}`,
          tone: 'error',
          message: `热重载 ${targetEngine.toUpperCase()} 失败：${err instanceof Error ? err.message : String(err)}`,
          durationMs: 3600
        })
      } finally {
        if (mountedRef.current && hostKey === hostSessionKeyRef.current) {
          setReloadingQuotaEngine(null)
        }
      }
    },
    [caps.isRemote, reloadingQuotaEngine, loadQuotas]
  )

  if (!active) return null

  const handleExport = async (format: UsageExportFormat) => {
    if (exporting !== null || exportInFlightRef.current) return
    if (dateRangeError) {
      setError(dateRangeError)
      return
    }
    exportInFlightRef.current = true
    setExporting(format)
    setError(null)
    setNotice(null)
    try {
      const saveToDisk = caps.canSaveExportToHostDisk
      const res = await transport.exportUsageReport(activeQuery, format, saveToDisk)
      if (!mountedRef.current) return
      if (!saveToDisk) {
        const mimeType =
          format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8'
        const downloaded = triggerBrowserBlobDownload(res.fileName, res.content, mimeType)
        if (downloaded) {
          setNotice(
            `已下载 ${res.rowCount} 条 ${format.toUpperCase()} 账单文件（${res.fileName}，远端模式禁写主机磁盘）`
          )
        } else {
          const copied = await copyToClipboard(res.content)
          if (!mountedRef.current) return
          if (copied) {
            setNotice(
              `已复制 ${res.rowCount} 条 ${format.toUpperCase()} 账单记录到剪贴板（浏览器下载不可用时的降级方案）`
            )
          } else {
            setError('远端导出失败：当前环境不支持浏览器 Blob 下载且剪贴板写入受限。')
          }
        }
      } else if (res.savedPath) {
        setNotice(`已导出 ${res.rowCount} 条记录到 ${res.savedPath}`)
      } else {
        setNotice(`已取消保存（当前筛选共 ${res.rowCount} 条可导出记录）`)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(`导出失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      exportInFlightRef.current = false
      if (mountedRef.current) {
        setExporting(null)
      }
    }
  }

  const handleDrillTrendBucket = (bucket: UsageTrendBucket) => {
    const range = resolveBucketDrillDateRange(bucket, effectiveGranularity)
    if (!range) return
    setDatePreset('custom')
    setCustomFromDate(range.fromDate)
    setCustomToDate(range.toDate)
    setPage(1)
  }

  const resetFilters = () => {
    setDatePreset('all')
    setCustomFromDate('')
    setCustomToDate('')
    setProjectId('')
    setEngine('')
    setModel('')
    setSessionId('')
    setError(null)
    setPage(1)
  }

  const handleEngineChange = (nextEngine: EngineId | '') => {
    setEngine(nextEngine)
    if (shouldClearModelOnEngineChange(mergedEngineModels, nextEngine, model)) {
      setModel('')
    }
    setPage(1)
  }

  const selectedSessionLabel =
    sessionId &&
    (sessionTitleById.get(sessionId) ??
      report?.bySession.find((s) => s.sessionId === sessionId)?.sessionTitle ??
      sessionId.slice(0, 8))

  const headerActions = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <button type="button" disabled={loading} onClick={() => void loadData(true)}>
        <RefreshCw size={12} className={loading ? 'spin' : undefined} />
        {loading ? '刷新中...' : '刷新'}
      </button>
      <button
        type="button"
        disabled={exporting !== null || Boolean(dateRangeError)}
        title={
          caps.canSaveExportToHostDisk
            ? '按当前筛选导出 UTF-8 BOM CSV（兼容 Excel 中文）'
            : '远端模式下通过浏览器下载 CSV 文件（失败时降级复制剪贴板，不写主机磁盘）'
        }
        onClick={() => void handleExport('csv')}
      >
        {exporting === 'csv'
          ? '导出中...'
          : caps.canSaveExportToHostDisk
            ? '导出 CSV'
            : '下载 CSV'}
      </button>
      <button
        type="button"
        disabled={exporting !== null || Boolean(dateRangeError)}
        title={
          caps.canSaveExportToHostDisk
            ? '按当前筛选导出完整 JSON 账单'
            : '远端模式下通过浏览器下载 JSON 文件（失败时降级复制剪贴板，不写主机磁盘）'
        }
        onClick={() => void handleExport('json')}
      >
        {exporting === 'json'
          ? '导出中...'
          : caps.canSaveExportToHostDisk
            ? '导出 JSON'
            : '下载 JSON'}
      </button>
      {!embedded && onClose && (
        <button
          type="button"
          className="icon-btn"
          title="关闭报表 (Esc)"
          aria-label="关闭多维 Token 账本与配额报表"
          onClick={onClose}
        >
          <X size={15} />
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
              <span
                className="badge"
                title="仅统计 Patchbay 内已结算回合（SQLite usage_records 永久保留，不受 TTL 清理影响）"
              >
                Patchbay 已结算账本
              </span>
            </div>
            <p className="settings-section-desc">
              跨项目、跨引擎的 Patchbay 已结算累计 Token 消耗、缓存命中率与订阅配额窗口统计；单会话实时上下文占用位于输入框工具栏。
            </p>
          </div>
          {headerActions}
        </div>
      ) : (
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <BarChart3 size={15} style={{ color: 'var(--accent)' }} />
            <strong>多维 Token 账本与配额观测</strong>
            <span
              className="badge"
              title="仅统计 Patchbay 内已结算回合（SQLite usage_records 永久保留，不受 TTL 清理影响）"
            >
              Patchbay 已结算账本
            </span>
          </div>
          {headerActions}
        </div>
      )}

      <div className={embedded ? 'usage-embedded-body' : 'modal-body usage-modal-body'}>
          <div
            className="usage-filter-bar"
            style={{ justifyContent: 'space-between', marginBottom: 8 }}
          >
            <div className="usage-filter-group" role="tablist" aria-label="统计视图来源切换">
              <button
                type="button"
                role="tab"
                aria-selected={viewScope === 'local-global'}
                className={viewScope === 'local-global' ? 'primary' : ''}
                title="对齐 Cockpit Tools 口径：只读解析 Antigravity SQLite/Protobuf 与 Codex 全量日志（含子 Agent、Swarm 与外部会话）"
                onClick={() => setViewScope('local-global')}
              >
                本机全局用量（对齐 Cockpit Tools）
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewScope === 'ledger'}
                className={viewScope === 'ledger' ? 'primary' : ''}
                onClick={() => setViewScope('ledger')}
              >
                Patchbay 已结算账本
              </button>
            </div>
            {viewScope === 'local-global' && (
              <div className="usage-filter-group">
                <button
                  type="button"
                  className="ghost usage-unit-toggle"
                  onClick={() =>
                    setTokenUnitMode((prev) => (prev === 'compact' ? 'exact' : 'compact'))
                  }
                >
                  {tokenUnitMode === 'compact' ? '单位：自动 (k/M/B)' : '单位：精确数值'}
                </button>
              </div>
            )}
          </div>

          {viewScope === 'local-global' ? (
            <LocalGlobalUsagePanel
              active={active}
              tokenUnitMode={tokenUnitMode}
              firstFilterBtnRef={firstFilterBtnRef}
            />
          ) : (
            <>
          {/* Filter Toolbar */}
          <div className="usage-filter-bar">
            <div className="usage-filter-group">
              {DATE_PRESETS.map((preset, idx) => (
                <button
                  key={preset.id}
                  ref={idx === 0 ? firstFilterBtnRef : undefined}
                  type="button"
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
              aria-label="按项目筛选"
              value={projectId}
              onChange={(e) => {
                setProjectId(e.target.value)
                setSessionId('')
                setPage(1)
              }}
            >
              <option value="">全部项目</option>
              {projectFilterMeta.options.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>

            <select
              aria-label="按引擎筛选"
              value={engine}
              onChange={(e) => handleEngineChange((e.target.value as EngineId | '') || '')}
            >
              <option value="">全部引擎</option>
              <option value="agy">AGY</option>
              <option value="codex">Codex</option>
              <option value="workbuddy">WorkBuddy</option>
            </select>

            <select
              aria-label="按模型筛选"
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
              <button
                type="button"
                className="ghost usage-unit-toggle"
                title={
                  tokenUnitMode === 'compact'
                    ? '当前自动换算为 k / M / B 可读单位（点击切换完整精确数值）'
                    : '当前显示完整精确数值（点击切换 k / M / B 自动换算单位）'
                }
                onClick={() =>
                  setTokenUnitMode((prev) => (prev === 'compact' ? 'exact' : 'compact'))
                }
              >
                {tokenUnitMode === 'compact' ? '单位：自动 (k/M/B)' : '单位：精确数值'}
              </button>
              <button type="button" className="ghost" onClick={resetFilters}>
                重置
              </button>
            </div>
          </div>

          {(projectFilterMeta.selectedDeletedLabel || selectedSessionLabel) && (
            <div className="usage-drill-row">
              {projectFilterMeta.selectedDeletedLabel && (
                <span className="badge usage-session-drill-badge">
                  已选历史项目：{projectFilterMeta.selectedDeletedLabel}
                  <button
                    type="button"
                    className="ghost usage-inline-dismiss"
                    aria-label="清除已删除项目筛选"
                    onClick={() => {
                      setProjectId('')
                      setSessionId('')
                      setPage(1)
                    }}
                  >
                    ×
                  </button>
                </span>
              )}
              {selectedSessionLabel && (
                <span className="badge usage-session-drill-badge">
                  当前下钻会话：{selectedSessionLabel}
                  <button
                    type="button"
                    className="ghost usage-inline-dismiss"
                    aria-label="清除下钻会话筛选"
                    onClick={() => {
                      setSessionId('')
                      setPage(1)
                    }}
                  >
                    ×
                  </button>
                </span>
              )}
            </div>
          )}

          {notice && (
            <div className="usage-banner success" role="status">
              <span>{notice}</span>
              <button
                type="button"
                className="ghost usage-banner-close"
                aria-label="关闭通知"
                onClick={() => setNotice(null)}
              >
                ×
              </button>
            </div>
          )}
          {(dateRangeError || error) && (
            <div className="usage-banner error" role="alert">
              <span>{dateRangeError ?? error}</span>
              {!dateRangeError && (
                <button
                  type="button"
                  className="ghost usage-banner-close"
                  aria-label="关闭错误提示"
                  onClick={() => setError(null)}
                >
                  ×
                </button>
              )}
            </div>
          )}

          {/* Engine Quotas & Tier Strip */}
          <div className="usage-quota-grid">
            {quotas.map((snap) => {
              const rl = snap.rateLimit
              const cardRefreshing = quotaLoadingByEngine[snap.engine]
              const lowWatermark = isQuotaLowWatermark(rl)
              const spendReached =
                rl?.spendControlReached === true ||
                Boolean(rl?.groups?.some((g) => g.spendControlReached === true))
              const ordinaryBlocked = rl?.ordinaryUsageAllowed === false
              const multiGroups = rl?.groups && rl.groups.length > 1 ? rl.groups : null
              return (
                <div
                  key={snap.engine}
                  className={`usage-quota-card${lowWatermark ? ' is-low-quota' : ''}`}
                >
                  <div className="usage-quota-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className={`badge ${snap.engine}`}>
                        {getEngineUpperBadgeText(snap.engine)}
                      </span>
                      <strong>
                        {snap.engine === 'agy'
                          ? 'Antigravity 配额 / Tier'
                          : snap.engine === 'codex'
                            ? 'Codex RateLimits'
                            : 'WorkBuddy 配额'}
                      </strong>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {spendReached && <span className="badge danger">已达消费限额</span>}
                      {ordinaryBlocked && <span className="badge danger">常规额度受限</span>}
                      {lowWatermark && !spendReached && !ordinaryBlocked && (
                        <span className="badge danger">低水位预警 ≤20%</span>
                      )}
                      {rl?.tier && <span className="badge">{rl.tier}</span>}
                      {rl?.planType && <span className="badge">{rl.planType}</span>}
                      {rl?.limitName && rl.limitName !== rl.limitId ? (
                        <span className="badge">{rl.limitName}</span>
                      ) : (
                        rl?.limitId && <span className="badge">{rl.limitId}</span>
                      )}
                      {!caps.isRemote && (
                        <button
                          type="button"
                          className="icon-btn usage-quota-refresh-btn"
                          disabled={cardRefreshing || reloadingQuotaEngine !== null}
                          title={`释放 ${getEngineShortLabel(snap.engine)} 空闲引擎进程并刷新账号与配额（外部切号后使用，不中断运行中会话）`}
                          aria-label={`热重载 ${getEngineShortLabel(snap.engine)} 空闲引擎并刷新配额`}
                          onClick={() => void handleReloadQuotaEngine(snap.engine)}
                        >
                          <RotateCcw
                            size={12}
                            className={reloadingQuotaEngine === snap.engine ? 'spin' : undefined}
                          />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn usage-quota-refresh-btn"
                        disabled={cardRefreshing}
                        title={
                          cardRefreshing
                            ? `正在刷新 ${getEngineShortLabel(snap.engine)} 配额...`
                            : `刷新 ${getEngineShortLabel(snap.engine)} 配额`
                        }
                        aria-label={`刷新 ${getEngineShortLabel(snap.engine)} 配额`}
                        onClick={() => void loadQuotas(true, [snap.engine])}
                      >
                        <RefreshCw size={12} className={cardRefreshing ? 'spin' : undefined} />
                      </button>
                    </div>
                  </div>
                  {rl ? (
                    <div className="usage-quota-body">
                      {multiGroups ? (
                        <div className="usage-quota-groups">
                          {multiGroups.map((group) => (
                            <div key={group.id} className="usage-quota-group-item">
                              <div className="usage-quota-group-head" title={group.description}>
                                <span className="usage-quota-group-name">{group.name}</span>
                                {group.spendControlReached === true && (
                                  <span className="badge danger">消费限额</span>
                                )}
                              </div>
                              {group.primary &&
                                renderQuotaWindowBar(
                                  '主窗口',
                                  group.primary,
                                  group.spendControlReached ?? rl.spendControlReached,
                                  `${group.id}-primary`
                                )}
                              {group.secondary &&
                                renderQuotaWindowBar(
                                  '次窗口',
                                  group.secondary,
                                  group.spendControlReached ?? rl.spendControlReached,
                                  `${group.id}-secondary`
                                )}
                              {group.individualLimit && (
                                <div className="usage-quota-extra-row">
                                  个人限额：已用 {group.individualLimit.used} /{' '}
                                  {group.individualLimit.limit} · 剩余{' '}
                                  {Math.round(group.individualLimit.remainingPercent)}%
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <>
                          {rl.primary &&
                            renderQuotaWindowBar('主窗口', rl.primary, rl.spendControlReached)}
                          {rl.secondary &&
                            renderQuotaWindowBar('次窗口', rl.secondary, rl.spendControlReached)}
                        </>
                      )}
                      {rl.credits && (
                        <div className="usage-quota-extra-row">
                          Credits：
                          {rl.credits.unlimited
                            ? '无限'
                            : rl.credits.hasCredits
                              ? rl.credits.balance
                                ? `余额 ${rl.credits.balance}`
                                : '可用'
                              : '无可用积分'}
                        </div>
                      )}
                      {rl.individualLimit && !multiGroups && (
                        <div className="usage-quota-extra-row">
                          个人消费限额：已用 {rl.individualLimit.used} / {rl.individualLimit.limit}{' '}
                          · 剩余 {Math.round(rl.individualLimit.remainingPercent)}%
                          {rl.individualLimit.resetsAt > 0
                            ? `（重置 ${formatResetTime(rl.individualLimit.resetsAt)}）`
                            : ''}
                        </div>
                      )}
                      {!rl.primary && !rl.secondary && !multiGroups && (
                        <div className="usage-quota-empty">
                          已缓存档位元数据：{rl.tier ?? rl.planType ?? '已识别'}
                        </div>
                      )}
                      <div className="usage-quota-meta">
                        最近更新：{formatTimestampShort(snap.updatedAt)}
                        {cardRefreshing ? ' · 正在刷新…' : ''}
                      </div>
                    </div>
                  ) : (
                    <div className="usage-quota-empty">
                      {cardRefreshing
                        ? snap.engine === 'agy'
                          ? '正在读取 AGY 配额…'
                          : '正在读取 Codex 配额…'
                        : snap.engine === 'agy'
                          ? '暂未获取到 AGY 配额（点击「刷新」重试，或确认本机已登录 agy CLI）'
                          : '暂未获取到 Codex 配额（点击「刷新」重试，或确认本机已登录 codex CLI）'}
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
                {formatDisplayTokens(totals.totalTokens)}
              </div>
              <div className="usage-kpi-sub">{totals.turnCount} 次回合</div>
            </div>
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Prompt Cache 命中率</div>
              <div className="usage-kpi-value" style={{ color: 'var(--green)' }}>
                {formatPercent(totals.cacheHitRate, 1)}
              </div>
              <div className="usage-kpi-sub" title={formatTokenExact(totals.cachedReadTokens)}>
                命中读取 {formatDisplayTokens(totals.cachedReadTokens)}
              </div>
            </div>
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">输入 / 输出 Tokens</div>
              <div
                className="usage-kpi-value"
                title={`输入 ${formatTokenExact(totals.inputTokens)} / 输出 ${formatTokenExact(totals.outputTokens)}`}
              >
                ↑{formatDisplayTokens(totals.inputTokens)} / ↓{formatDisplayTokens(totals.outputTokens)}
              </div>
              <div className="usage-kpi-sub" title={`精确输入 ${formatTokenExact(totals.inputTokens)}`}>
                输入占比{' '}
                {formatPercent(
                  totals.totalTokens > 0 ? totals.inputTokens / totals.totalTokens : 0,
                  1
                )}
              </div>
            </div>
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">推理 / 缓存写入</div>
              <div
                className="usage-kpi-value"
                title={`推理 ${formatTokenExact(totals.reasoningTokens)} / 缓存写入 ${formatTokenExact(totals.cachedWriteTokens)}`}
              >
                {formatDisplayTokens(totals.reasoningTokens)} /{' '}
                {formatDisplayTokens(totals.cachedWriteTokens)}
              </div>
              <div className="usage-kpi-sub">
                平均耗时 {formatDurationMs(totals.avgDurationMs)}
              </div>
            </div>
          </div>

          {report?.inFlightTurns && report.inFlightTurns.length > 0 && (
            <div
              className="usage-section-card"
              style={{
                borderColor: 'color-mix(in srgb, var(--accent) 40%, var(--border))',
                padding: '10px 12px'
              }}
            >
              <div className="section-title" style={{ marginBottom: 6 }}>
                <span>进行中回合（未结算 · {report.inFlightTurns.length}）</span>
                <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                  仅展示实时观测，结算后自动计入上方永久账本（不重复累加）
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {report.inFlightTurns.map((item) => (
                  <div
                    key={item.operationId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      fontSize: 12,
                      color: 'var(--text-1)'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <span className={`badge ${item.engine}`}>
                        {item.engine === 'agy'
                          ? 'AGY'
                          : item.engine === 'codex'
                            ? 'CODEX'
                            : 'WB'}
                      </span>
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                        title={`${item.projectName} · ${item.sessionTitle}`}
                      >
                        [{item.projectName}] {item.sessionTitle}
                      </span>
                      {item.model && (
                        <span className="badge" style={{ fontSize: 10 }}>
                          {item.model}
                        </span>
                      )}
                    </div>
                    <span style={{ fontFamily: 'var(--mono)', fontSize: 11, flexShrink: 0 }}>
                      {item.usage && item.usage.totalTokens > 0
                        ? `已确认 ${formatDisplayTokens(item.usage.totalTokens)} tok`
                        : item.contextUsed !== null
                          ? `上下文 ${formatContextUsageCell(item.contextUsed, item.contextWindow)}（待结算）`
                          : '运行中（待回合结算）'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 6-Item Token Breakdown */}
          <div className="usage-section-card">
            <div className="section-title">
              <span>6 项 Token 精细拆分</span>
              <span
                style={{ fontFamily: 'var(--mono)', fontSize: 11 }}
                title={`精确总计 ${formatTokenExact(totals.totalTokens)} Tokens`}
              >
                Total = {formatDisplayTokens(totals.totalTokens)}
              </span>
            </div>
            <div className="usage-six-grid">
              <div
                className="usage-six-item"
                title={`总输入 Token（含缓存读取与缓存写入）：${formatTokenExact(totals.inputTokens)}`}
              >
                <span>Input</span>
                <strong>{formatDisplayTokens(totals.inputTokens)}</strong>
              </div>
              <div
                className="usage-six-item"
                title={`总输出 Token（含推理思考 Token）：${formatTokenExact(totals.outputTokens)}`}
              >
                <span>Output</span>
                <strong>{formatDisplayTokens(totals.outputTokens)}</strong>
              </div>
              <div
                className="usage-six-item"
                title={`缓存读取：${formatTokenExact(totals.cachedReadTokens)} Tokens`}
              >
                <span>Cache Read</span>
                <strong style={{ color: 'var(--green)' }}>
                  {formatDisplayTokens(totals.cachedReadTokens)}
                </strong>
              </div>
              <div
                className="usage-six-item"
                title={`缓存写入：${formatTokenExact(totals.cachedWriteTokens)} Tokens`}
              >
                <span>Cache Write</span>
                <strong style={{ color: 'var(--cyan)' }}>
                  {formatDisplayTokens(totals.cachedWriteTokens)}
                </strong>
              </div>
              <div
                className="usage-six-item"
                title={`推理思考：${formatTokenExact(totals.reasoningTokens)} Tokens`}
              >
                <span>Reasoning</span>
                <strong style={{ color: 'var(--purple)' }}>
                  {formatDisplayTokens(totals.reasoningTokens)}
                </strong>
              </div>
              <div
                className="usage-six-item"
                title={`总消耗：${formatTokenExact(totals.totalTokens)} Tokens`}
              >
                <span>Total</span>
                <strong>{formatDisplayTokens(totals.totalTokens)}</strong>
              </div>
            </div>
            {stackedSegments.length === 0 ? (
              <div className="usage-stacked-empty">当前筛选条件下暂无 Token 消耗占比数据</div>
            ) : (
              <div className="usage-stacked-bar" aria-label="Token 组成比例条">
                {stackedSegments.map((seg) => (
                  <div
                    key={seg.key}
                    className="usage-stacked-seg"
                    style={{
                      flexGrow: seg.flexGrow,
                      background: seg.color
                    }}
                    title={`${seg.label}: ${formatTokenExact(seg.tokens)} (${formatPercent(seg.ratio, 1)})`}
                  />
                ))}
              </div>
            )}
            <div className="usage-legend">
              {tokenSegments.map((seg) => (
                <span key={seg.key} className="usage-legend-item">
                  <i style={{ background: seg.color }} />
                  {seg.label}：{formatTokenCompact(seg.tokens)} ({formatPercent(seg.ratio, 1)})
                </span>
              ))}
            </div>
            <div className="usage-breakdown-note">
              口径说明：Total 汇总输入、输出与推理 Tokens，其中 Cache Read 为输入中的缓存命中子集；占比条将输入拆分为「未命中输入 + 缓存读取」以避免重复计入。
            </div>
          </div>

          {/* Trend Chart & Token Composition Split */}
          <div className="usage-overview-split">
          <div className="usage-section-card usage-overview-trend-card">
            <div className="usage-trend-header">
              <div className="usage-trend-title-row">
                <span style={{ flexShrink: 0, whiteSpace: 'nowrap', fontWeight: 600 }}>
                  {isSingleDay
                    ? '每日使用曲线（24h 分时）'
                    : granularity === 'week'
                      ? '按周消耗趋势'
                      : '多日消耗趋势'}
                </span>
                <div className="usage-chart-mode-toggle" role="group" aria-label="趋势图表类型">
                  <button
                    type="button"
                    className={`ghost ${trendChartMode === 'line' ? 'active' : ''}`}
                    onClick={() => setTrendChartMode('line')}
                  >
                    <TrendingUp size={12} />
                    曲线图
                  </button>
                  <button
                    type="button"
                    className={`ghost ${trendChartMode === 'bar' ? 'active' : ''}`}
                    onClick={() => setTrendChartMode('bar')}
                  >
                    <BarChart3 size={12} />
                    柱状图
                  </button>
                </div>
              </div>
              <span
                className="usage-trend-detail"
                title={
                  hoveredBucket
                    ? `${hoveredBucket.bucketKey} · ${hoveredBucket.turnCount} 轮 · 总计 ${formatTokenExact(hoveredBucket.totalTokens)} · 缓存读取 ${formatTokenExact(hoveredBucket.cachedReadTokens)} (${formatPercent(hoveredBucket.cacheHitRate, 1)})`
                    : `共 ${trend.length} 个时间桶（悬停查看明细${isSingleDay ? '' : '，点击数据点下钻当日 24h 曲线'}）`
                }
              >
                {hoveredBucket
                  ? `${hoveredBucket.bucketKey} · ${hoveredBucket.turnCount} 轮 · 总计 ${formatDisplayTokens(hoveredBucket.totalTokens)} · 缓存读取 ${formatDisplayTokens(hoveredBucket.cachedReadTokens)} (${formatPercent(hoveredBucket.cacheHitRate, 1)})`
                  : `共 ${trend.length} 个时间桶（悬停或聚焦查看明细${isSingleDay ? '' : `，点击${trendChartMode === 'line' ? '数据点' : '柱子'}按${granularity === 'week' ? '周' : '日'}下钻`}）`}
              </span>
            </div>
            {trendChart.bars.length === 0 ? (
              <div className="usage-empty-hint">
                <span>当前筛选条件下暂无消耗趋势数据</span>
                {hasActiveFilters && (
                  <button type="button" className="ghost" onClick={resetFilters}>
                    一键重置筛选
                  </button>
                )}
              </div>
            ) : trendChartMode === 'line' ? (
              <UsageTrendLineChart
                trend={trend}
                hoveredBucket={hoveredBucket}
                formatTokens={formatDisplayTokens}
                onHoverBucket={setHoveredBucket}
                onDrillBucket={handleDrillTrendBucket}
                metric={trendMetric}
                onMetricChange={setTrendMetric}
                showCumulative
                showMetricSelector
                isHourly={isSingleDay}
                allowDrill={!isSingleDay}
              />
            ) : (
              <div className="usage-chart-wrap">
                <div className="usage-bar-chart" role="img" aria-label="Token 消耗趋势柱状图">
                  <div className="usage-bar-yaxis" aria-hidden="true">
                    <span>{formatTokenCompact(trendChart.maxTokens)}</span>
                    <span>{formatTokenCompact(trendChart.midTokens)}</span>
                    <span>0</span>
                  </div>
                  <div className="usage-bar-plot">
                    <div className="usage-bar-gridlines" aria-hidden="true">
                      <span className="usage-bar-gridline top" />
                      <span className="usage-bar-gridline mid" />
                      <span className="usage-bar-gridline base" />
                    </div>
                    <div className="usage-bar-columns">
                      {trendChart.bars.map((bar) => {
                        const isActive = hoveredBucket?.bucketKey === bar.bucket.bucketKey
                        return (
                          <div
                            key={bar.bucket.bucketKey}
                            className={`usage-bar-col ${isActive ? 'active' : ''}`}
                            role="button"
                            tabIndex={0}
                            aria-label={`${bar.bucket.bucketKey} 总计 ${formatTokenExact(bar.bucket.totalTokens)} Tokens，点击下钻筛选`}
                            onClick={() => handleDrillTrendBucket(bar.bucket)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                handleDrillTrendBucket(bar.bucket)
                              }
                            }}
                            onMouseEnter={() => setHoveredBucket(bar.bucket)}
                            onMouseLeave={() => setHoveredBucket(null)}
                            onFocus={() => setHoveredBucket(bar.bucket)}
                            onBlur={() => setHoveredBucket(null)}
                            title={`${bar.bucket.bucketKey}（点击下钻筛选）\n回合: ${bar.bucket.turnCount}\n总计: ${formatTokenExact(bar.bucket.totalTokens)}\n缓存读取: ${formatTokenExact(bar.bucket.cachedReadTokens)} (${formatPercent(bar.bucket.cacheHitRate, 1)})`}
                          >
                            <div className="usage-bar-track">
                              {!bar.isZero && (
                                <div
                                  className="usage-bar-total"
                                  style={{ height: `${bar.totalHeightPct}%` }}
                                >
                                  {bar.cachedHeightPct > 0 && (
                                    <div
                                      className="usage-bar-cached"
                                      style={{ height: `${bar.cachedHeightPct}%` }}
                                    />
                                  )}
                                </div>
                              )}
                            </div>
                            <span className="usage-bar-label">{bar.shortLabel}</span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
          <UsageCompositionRing
            totals={totals}
            activeMetric={trendMetric}
            onSelectMetric={setTrendMetric}
            formatTokens={formatDisplayTokens}
          />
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
                      {renderSortHeader('projects', 'projectName', '项目')}
                      {renderSortHeader('projects', 'turnCount', '回合')}
                      {renderSortHeader('projects', 'inputTokens', '输入')}
                      {renderSortHeader('projects', 'outputTokens', '输出')}
                      {renderSortHeader('projects', 'cachedReadTokens', '缓存读取')}
                      {renderSortHeader('projects', 'reasoningTokens', '推理')}
                      {renderSortHeader('projects', 'totalTokens', '总计')}
                      {renderSortHeader('projects', 'cacheHitRate', '缓存命中率')}
                      {renderSortHeader('projects', 'avgDurationMs', '平均耗时')}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedByProject.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="usage-empty-cell">
                          <div className="usage-empty-inline">
                            <span>暂无数据</span>
                            {hasActiveFilters && (
                              <button type="button" className="ghost" onClick={resetFilters}>
                                一键重置筛选
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : (
                      sortedByProject.map((row) => (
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
                          <td title={formatTokenExact(row.inputTokens)}>
                            {formatDisplayTokens(row.inputTokens)}
                          </td>
                          <td title={formatTokenExact(row.outputTokens)}>
                            {formatDisplayTokens(row.outputTokens)}
                          </td>
                          <td title={formatTokenExact(row.cachedReadTokens)}>
                            {formatDisplayTokens(row.cachedReadTokens)}
                          </td>
                          <td title={formatTokenExact(row.reasoningTokens)}>
                            {formatDisplayTokens(row.reasoningTokens)}
                          </td>
                          <td title={formatTokenExact(row.totalTokens)}>
                            <strong>{formatDisplayTokens(row.totalTokens)}</strong>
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
                      {renderSortHeader('models', 'engine', '引擎')}
                      {renderSortHeader('models', 'model', '模型')}
                      {renderSortHeader('models', 'turnCount', '回合')}
                      {renderSortHeader('models', 'inputTokens', '输入')}
                      {renderSortHeader('models', 'outputTokens', '输出')}
                      {renderSortHeader('models', 'cachedReadTokens', '缓存读取')}
                      {renderSortHeader('models', 'reasoningTokens', '推理')}
                      {renderSortHeader('models', 'totalTokens', '总计')}
                      {renderSortHeader('models', 'cacheHitRate', '缓存命中率')}
                      {renderSortHeader('models', 'avgDurationMs', '平均耗时')}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedByEngineModel.length === 0 ? (
                      <tr>
                        <td colSpan={10} className="usage-empty-cell">
                          <div className="usage-empty-inline">
                            <span>暂无数据</span>
                            {hasActiveFilters && (
                              <button type="button" className="ghost" onClick={resetFilters}>
                                一键重置筛选
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : (
                      sortedByEngineModel.map((row) => (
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
                              {row.engine === 'agy'
                                ? 'AGY'
                                : row.engine === 'codex'
                                  ? 'CDX'
                                  : 'WB'}
                            </span>
                          </td>
                          <td className="usage-mono">{row.model}</td>
                          <td>{row.turnCount}</td>
                          <td title={formatTokenExact(row.inputTokens)}>
                            {formatDisplayTokens(row.inputTokens)}
                          </td>
                          <td title={formatTokenExact(row.outputTokens)}>
                            {formatDisplayTokens(row.outputTokens)}
                          </td>
                          <td title={formatTokenExact(row.cachedReadTokens)}>
                            {formatDisplayTokens(row.cachedReadTokens)}
                          </td>
                          <td title={formatTokenExact(row.reasoningTokens)}>
                            {formatDisplayTokens(row.reasoningTokens)}
                          </td>
                          <td title={formatTokenExact(row.totalTokens)}>
                            <strong>{formatDisplayTokens(row.totalTokens)}</strong>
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
                      {renderSortHeader('sessions', 'sessionTitle', '会话')}
                      {renderSortHeader('sessions', 'projectName', '项目')}
                      {renderSortHeader('sessions', 'model', '引擎 / 模型')}
                      {renderSortHeader('sessions', 'turnCount', '回合')}
                      {renderSortHeader('sessions', 'totalTokens', '总计')}
                      {renderSortHeader('sessions', 'cacheHitRate', '缓存命中率')}
                      {renderSortHeader('sessions', 'lastUsedAt', '最近活跃')}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedBySession.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="usage-empty-cell">
                          <div className="usage-empty-inline">
                            <span>暂无数据</span>
                            {hasActiveFilters && (
                              <button type="button" className="ghost" onClick={resetFilters}>
                                一键重置筛选
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : (
                      sortedBySession.map((row) => (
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
                              {row.engine === 'agy'
                                ? 'AGY'
                                : row.engine === 'codex'
                                  ? 'CDX'
                                  : 'WB'}
                            </span>
                            <span className="usage-mono">{row.model ?? 'default'}</span>
                          </td>
                          <td>{row.turnCount}</td>
                          <td title={formatTokenExact(row.totalTokens)}>
                            <strong>{formatDisplayTokens(row.totalTokens)}</strong>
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
                        {renderSortHeader('records', 'createdAt', '时间')}
                        {renderSortHeader('records', 'project', '项目 / 会话')}
                        {renderSortHeader('records', 'model', '引擎 / 模型')}
                        {renderSortHeader('records', 'inputTokens', '输入')}
                        {renderSortHeader('records', 'outputTokens', '输出')}
                        {renderSortHeader('records', 'cachedReadTokens', '缓存读/写')}
                        {renderSortHeader('records', 'reasoningTokens', '推理')}
                        {renderSortHeader('records', 'contextUsed', '上下文占用')}
                        {renderSortHeader('records', 'totalTokens', '总计')}
                        {renderSortHeader('records', 'durationMs', '耗时')}
                      </tr>
                    </thead>
                    <tbody>
                      {sortedRecords.length === 0 ? (
                        <tr>
                          <td colSpan={10} className="usage-empty-cell">
                            <div className="usage-empty-inline">
                              <span>暂无单轮明细记录</span>
                              {hasActiveFilters && (
                                <button type="button" className="ghost" onClick={resetFilters}>
                                  一键重置筛选
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ) : (
                        sortedRecords.map((rec) => (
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
                                {rec.engine === 'agy'
                                  ? 'AGY'
                                  : rec.engine === 'codex'
                                    ? 'CDX'
                                    : 'WB'}
                              </span>
                              <span className="usage-mono">{rec.model ?? 'default'}</span>
                            </td>
                            <td title={formatTokenExact(rec.inputTokens)}>
                              {formatDisplayTokens(rec.inputTokens)}
                            </td>
                            <td title={formatTokenExact(rec.outputTokens)}>
                              {formatDisplayTokens(rec.outputTokens)}
                            </td>
                            <td
                              title={`缓存读取 ${formatTokenExact(rec.cachedReadTokens)} / 缓存写入 ${formatTokenExact(rec.cachedWriteTokens)}`}
                            >
                              {formatDisplayTokens(rec.cachedReadTokens)} /{' '}
                              {formatDisplayTokens(rec.cachedWriteTokens)}
                            </td>
                            <td title={formatTokenExact(rec.reasoningTokens)}>
                              {formatDisplayTokens(rec.reasoningTokens)}
                            </td>
                            <td
                              className="usage-mono"
                              title={
                                rec.contextUsed !== null && rec.contextWindow !== null
                                  ? `${formatTokenExact(rec.contextUsed)} / ${formatTokenExact(rec.contextWindow)}`
                                  : undefined
                              }
                            >
                              {formatContextUsageCell(rec.contextUsed, rec.contextWindow)}
                            </td>
                            <td title={formatTokenExact(rec.totalTokens)}>
                              <strong>{formatDisplayTokens(rec.totalTokens)}</strong>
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
            </>
          )}
        </div>
    </>
  )
}

const UsageReportModalContent: React.FC = () => {
  const setUsageReportOpen = useWorkspaceStore((s) => s.setUsageReportOpen)
  const firstFilterBtnRef = useRef<HTMLButtonElement | null>(null)

  return (
    <ModalShell
      open
      onClose={() => setUsageReportOpen(false)}
      ariaLabel="多维 Token 账本与配额观测报表"
      cardClassName="usage-modal-card"
      initialFocusRef={firstFilterBtnRef}
    >
      <UsageAnalyticsContent
        active
        onClose={() => setUsageReportOpen(false)}
        firstFilterBtnRef={firstFilterBtnRef}
      />
    </ModalShell>
  )
}

export const UsageReportModal: React.FC = () => {
  const usageReportOpen = useWorkspaceStore((s) => s.usageReportOpen)
  if (!usageReportOpen) return null
  return <UsageReportModalContent />
}
