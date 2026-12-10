import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Archive,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileJson,
  FolderOpen,
  History,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react'
import type { EngineId } from '@shared/events'
import type {
  CliHistoryCandidate,
  CliHistoryCleanupStats,
  CliHistoryImportResult,
  CliHistoryScanInput,
  CliHistoryScanResult
} from '@shared/types'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { ModalShell } from './ModalShell'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDateTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '未知时间'
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return String(ts)
  }
}

function sumStrippedNoise(stats: CliHistoryCleanupStats): number {
  return (
    stats.strippedSystemReminders +
    stats.strippedEnvironmentContexts +
    stats.strippedCompactionBlocks +
    stats.strippedToolSchemaBlocks
  )
}

function formatCleanupTooltip(stats: CliHistoryCleanupStats): string {
  const parts: string[] = []
  if (stats.strippedSystemReminders > 0) {
    parts.push(`<system-reminder> ×${stats.strippedSystemReminders}`)
  }
  if (stats.strippedEnvironmentContexts > 0) {
    parts.push(`<environment_context> ×${stats.strippedEnvironmentContexts}`)
  }
  if (stats.strippedCompactionBlocks > 0) {
    parts.push(`compaction 脏块 ×${stats.strippedCompactionBlocks}`)
  }
  if (stats.strippedToolSchemaBlocks > 0) {
    parts.push(`工具 Schema 转储 ×${stats.strippedToolSchemaBlocks}`)
  }
  if (stats.droppedNoiseRecords > 0) {
    parts.push(`控制/空记录 ×${stats.droppedNoiseRecords}`)
  }
  return parts.length > 0 ? `已剥离内部噪声：${parts.join('、')}` : '无内部脏标记噪声'
}

function formatSkipReasonLabel(reason: CliHistoryScanResult['skipped'][number]['reason']): string {
  switch (reason) {
    case 'credential-blacklist':
      return '凭据黑名单跳过'
    case 'too-large':
      return '超 20MB 上限跳过'
    case 'unreadable':
      return '不可读跳过'
    case 'empty-or-unsupported':
      return '无有效对话跳过'
  }
}

function formatSourceFormatLabel(format: CliHistoryCandidate['sourceFormat']): string {
  switch (format) {
    case 'codex-session':
      return 'Codex 会话'
    case 'agy-transcript':
      return 'AGY 记录'
    case 'generic-jsonl':
      return 'JSONL'
  }
}

const CliHistoryImportModalContent: React.FC = () => {
  const {
    cliHistoryImportOpen,
    setCliHistoryImportOpen,
    projects,
    selectedProjectId,
    refreshWorkspace,
    selectSession,
    setShowArchived
  } = useWorkspaceStore(
    useShallow((s) => ({
      cliHistoryImportOpen: s.cliHistoryImportOpen,
      setCliHistoryImportOpen: s.setCliHistoryImportOpen,
      projects: s.projects,
      selectedProjectId: s.selectedProjectId,
      refreshWorkspace: s.refreshWorkspace,
      selectSession: s.selectSession,
      setShowArchived: s.setShowArchived
    }))
  )
  const caps = useRemoteCapabilities()
  const isRemoteRestricted = !caps.canModifyHostSettings

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const scanSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const pickInFlightRef = useRef(false)
  const importInFlightRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scanSeqRef.current += 1
    }
  }, [])

  const [scanning, setScanning] = useState(false)
  const [importing, setImporting] = useState(false)
  const [scanResult, setScanResult] = useState<CliHistoryScanResult | null>(null)
  const [customSourceLabel, setCustomSourceLabel] = useState<string | null>(null)
  const [lastScanInput, setLastScanInput] = useState<CliHistoryScanInput | undefined>(undefined)
  const [scanError, setScanError] = useState<string | null>(null)
  const [importResult, setImportResult] = useState<CliHistoryImportResult | null>(null)

  const [engineFilter, setEngineFilter] = useState<'all' | EngineId>('all')
  const [query, setQuery] = useState('')
  const [archiveOnImport, setArchiveOnImport] = useState(true)
  const [selectedHashes, setSelectedHashes] = useState<Set<string>>(() => new Set())
  const [projectOverrides, setProjectOverrides] = useState<Record<string, string>>({})
  const [skippedExpanded, setSkippedExpanded] = useState(false)

  const fallbackProjectId = useMemo(() => {
    if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) {
      return selectedProjectId
    }
    return projects[0]?.id ?? ''
  }, [projects, selectedProjectId])

  const resolveProjectIdForCandidate = useCallback(
    (c: CliHistoryCandidate): string => {
      const override = projectOverrides[c.importSourceHash]
      if (override && projects.some((p) => p.id === override)) return override
      if (c.matchedProjectId && projects.some((p) => p.id === c.matchedProjectId)) {
        return c.matchedProjectId
      }
      return fallbackProjectId
    },
    [fallbackProjectId, projectOverrides, projects]
  )

  const runScan = useCallback(
    async (input?: CliHistoryScanInput, sourceLabel?: string | null) => {
      if (isRemoteRestricted) return
      const seq = ++scanSeqRef.current
      setScanning(true)
      setScanError(null)
      setImportResult(null)
      setLastScanInput(input)
      setCustomSourceLabel(sourceLabel ?? null)
      try {
        const res = await transport.scanCliHistory(input)
        if (!mountedRef.current || seq !== scanSeqRef.current) return
        setScanResult(res)
        // Auto-select unimported candidates that matched a project (or all unimported when custom scan)
        const initialSelected = new Set<string>()
        for (const cand of res.candidates) {
          if (cand.alreadyImported) continue
          if (sourceLabel || cand.matchedProjectId) {
            initialSelected.add(cand.importSourceHash)
          }
        }
        setSelectedHashes(initialSelected)
      } catch (err) {
        if (!mountedRef.current || seq !== scanSeqRef.current) return
        setScanError(err instanceof Error ? err.message : String(err))
      } finally {
        if (mountedRef.current && seq === scanSeqRef.current) {
          setScanning(false)
        }
      }
    },
    [isRemoteRestricted]
  )

  useEffect(() => {
    if (!cliHistoryImportOpen) {
      scanSeqRef.current += 1
      setScanning(false)
      setScanResult(null)
      setScanError(null)
      setImportResult(null)
      setQuery('')
      setEngineFilter('all')
      setSelectedHashes(new Set())
      setProjectOverrides({})
      setCustomSourceLabel(null)
      setLastScanInput(undefined)
      setSkippedExpanded(false)
      return
    }
    setScanError(null)
    setImportResult(null)
    setSkippedExpanded(false)
    if (!isRemoteRestricted) {
      void runScan(undefined, null)
    }
  }, [cliHistoryImportOpen, isRemoteRestricted, runScan])

  const visibleCandidates = useMemo(() => {
    const list = scanResult?.candidates ?? []
    const q = query.trim().toLowerCase()
    return list.filter((item) => {
      if (engineFilter !== 'all' && item.engine !== engineFilter) return false
      if (!q) return true
      return (
        item.title.toLowerCase().includes(q) ||
        item.previewText.toLowerCase().includes(q) ||
        item.fileName.toLowerCase().includes(q) ||
        (item.cwd ?? '').toLowerCase().includes(q) ||
        (item.model ?? '').toLowerCase().includes(q)
      )
    })
  }, [engineFilter, query, scanResult])

  const visibleImportable = useMemo(
    () => visibleCandidates.filter((c) => !c.alreadyImported),
    [visibleCandidates]
  )

  const selectedCandidates = useMemo(
    () =>
      visibleImportable.filter((c) => selectedHashes.has(c.importSourceHash)),
    [visibleImportable, selectedHashes]
  )

  const allVisibleImportableSelected =
    visibleImportable.length > 0 &&
    visibleImportable.every((c) => selectedHashes.has(c.importSourceHash))

  const skippedSummary = useMemo(() => {
    const counts = {
      credentialBlacklist: 0,
      tooLarge: 0,
      other: 0
    }
    for (const s of scanResult?.skipped ?? []) {
      if (s.reason === 'credential-blacklist') counts.credentialBlacklist += 1
      else if (s.reason === 'too-large') counts.tooLarge += 1
      else counts.other += 1
    }
    return counts
  }, [scanResult])

  const totalResultStripped = useMemo(() => {
    if (!importResult) return 0
    return importResult.results.reduce(
      (sum, item) => sum + (item.cleanupStats ? sumStrippedNoise(item.cleanupStats) : 0),
      0
    )
  }, [importResult])

  const handlePickCustomDir = async () => {
    if (isRemoteRestricted || scanning || importing || pickInFlightRef.current) return
    pickInFlightRef.current = true
    try {
      const picked = await transport.pickDirectory()
      if (!picked || !mountedRef.current) return
      await runScan({ customDir: picked }, picked)
    } catch (err) {
      if (mountedRef.current) {
        setScanError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      pickInFlightRef.current = false
    }
  }

  const handlePickCustomFile = async () => {
    if (isRemoteRestricted || scanning || importing || pickInFlightRef.current) return
    pickInFlightRef.current = true
    try {
      const picked = await transport.pickCliHistoryFile()
      if (!picked || !mountedRef.current) return
      await runScan({ customFile: picked }, picked)
    } catch (err) {
      if (mountedRef.current) {
        setScanError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      pickInFlightRef.current = false
    }
  }

  const toggleSelectCandidate = (hash: string) => {
    setSelectedHashes((prev) => {
      const next = new Set(prev)
      if (next.has(hash)) next.delete(hash)
      else next.add(hash)
      return next
    })
  }

  const toggleSelectAllVisible = () => {
    setSelectedHashes((prev) => {
      const next = new Set(prev)
      if (allVisibleImportableSelected) {
        for (const item of visibleImportable) next.delete(item.importSourceHash)
      } else {
        for (const item of visibleImportable) next.add(item.importSourceHash)
      }
      return next
    })
  }

  const handleImportSelected = async () => {
    if (isRemoteRestricted || importing || importInFlightRef.current || selectedCandidates.length === 0) return
    const missingProject = selectedCandidates.find((c) => !resolveProjectIdForCandidate(c))
    if (missingProject) {
      setScanError('请先为全部待导入会话选择目标 Patchbay 项目（如尚未添加项目请先在左侧新建）。')
      return
    }

    importInFlightRef.current = true
    setImporting(true)
    setScanError(null)
    try {
      const res = await transport.importCliHistory({
        archiveByDefault: archiveOnImport,
        items: selectedCandidates.map((c) => ({
          sourcePath: c.sourcePath,
          importSourceHash: c.importSourceHash,
          projectId: resolveProjectIdForCandidate(c),
          title: c.title,
          engine: c.engine,
          archiveOnImport
        }))
      })
      if (!mountedRef.current) return
      setImportResult(res)

      if (res.importedCount > 0) {
        await refreshWorkspace()
        pushToast({
          tone: 'success',
          message: `已干净导入 ${res.importedCount} 个只读历史会话${
            res.duplicateSkippedCount > 0 ? `（去重跳过 ${res.duplicateSkippedCount} 个）` : ''
          }`
        })
      } else if (res.duplicateSkippedCount > 0) {
        pushToast({
          tone: 'info',
          message: `选中会话已全部存在，去重跳过 ${res.duplicateSkippedCount} 个`
        })
      }

      // Refresh scan status so imported badges & session jump links update immediately
      const refreshSeq = ++scanSeqRef.current
      const refreshed = await transport.scanCliHistory(lastScanInput)
      if (!mountedRef.current || refreshSeq !== scanSeqRef.current) return
      setScanResult(refreshed)
      setSelectedHashes(new Set())
    } catch (err) {
      if (mountedRef.current) {
        setScanError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      importInFlightRef.current = false
      if (mountedRef.current) {
        setImporting(false)
      }
    }
  }

  const handleOpenImportedSession = async (sessionId: string) => {
    try {
      setCliHistoryImportOpen(false)
      await refreshWorkspace()
      const target = useWorkspaceStore.getState().sessions.find((s) => s.id === sessionId)
      if (target?.archivedAt != null) {
        setShowArchived(true)
      }
      await selectSession(sessionId)
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `打开已导入会话失败：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }

  const canSubmitImport =
    !isRemoteRestricted &&
    !scanning &&
    !importing &&
    selectedCandidates.length > 0 &&
    projects.length > 0

  return (
    <ModalShell
      open={cliHistoryImportOpen}
      onClose={() => {
        if (!importing) setCliHistoryImportOpen(false)
      }}
      busy={importing}
      ariaLabel="导入本机 CLI 历史会话"
      cardClassName="cli-import-modal-card"
      initialFocusRef={searchInputRef}
    >
      <div className="panel-header">
        <div className="cli-import-header-title">
          <History size={15} style={{ color: 'var(--accent)' }} />
          <strong>导入本机 CLI 历史会话</strong>
          <span className="badge">只读扫描 · 自动去噪</span>
        </div>
        <button
          type="button"
          className="icon-btn"
          title="关闭向导 (Esc)"
          aria-label="关闭导入 CLI 历史向导"
          disabled={importing}
          onClick={() => setCliHistoryImportOpen(false)}
        >
          <X size={15} />
        </button>
      </div>

      <div className="cli-import-body">
        <div className="cli-import-guard-strip">
          <ShieldCheck size={14} style={{ color: 'var(--green)', flexShrink: 0 }} />
          <span>
            全程严格只读扫描，不修改源 CLI 目录或业务仓库；自动跳过凭据黑名单（
            <code>.env*</code> / <code>auth.json</code> / <code>oauth_creds.json</code> /
            私钥等），并剥离 <code>&lt;system-reminder&gt;</code>、
            <code>&lt;environment_context&gt;</code> 与 compaction 内部脏块。
          </span>
        </div>

        {isRemoteRestricted ? (
          <div className="settings-inline-notice warn">
            <AlertTriangle size={14} />
            <span>
              当前处于远程连接模式：本机 CLI 历史扫描与导入仅允许在主机桌面端直接操作，已禁止远端调用。
            </span>
          </div>
        ) : (
          <>
            {/* Source & Filter Controls */}
            <div className="cli-import-toolbar">
              <div className="cli-import-source-actions">
                <button
                  type="button"
                  disabled={scanning || importing}
                  onClick={() => void runScan(undefined, null)}
                >
                  <RefreshCw size={12} className={scanning ? 'spin' : undefined} />
                  {scanning && !customSourceLabel ? '扫描本机中...' : '扫描本机默认目录'}
                </button>
                <button
                  type="button"
                  disabled={scanning || importing}
                  onClick={() => void handlePickCustomDir()}
                >
                  <FolderOpen size={12} />
                  手动选目录
                </button>
                <button
                  type="button"
                  disabled={scanning || importing}
                  onClick={() => void handlePickCustomFile()}
                >
                  <FileJson size={12} />
                  选择 .jsonl 文件
                </button>
              </div>

              <div className="cli-import-filter-row">
                <div className="cli-import-engine-tabs" role="tablist" aria-label="按引擎筛选">
                  {(
                    [
                      { id: 'all', label: '全部' },
                      { id: 'codex', label: 'Codex' },
                      { id: 'agy', label: 'Antigravity' }
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={engineFilter === tab.id}
                      className={`cli-import-filter-pill ${engineFilter === tab.id ? 'active' : ''}`}
                      onClick={() => setEngineFilter(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <div className="cli-import-search-wrap">
                  <Search size={12} className="cli-import-search-icon" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="cli-import-search-input"
                    placeholder="按标题、路径、模型或文件名筛选…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {query && (
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label="清空筛选"
                      onClick={() => setQuery('')}
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Scan Summary & Skipped Disclosure */}
            {scanResult && (
              <div className="cli-import-summary-bar">
                <div className="cli-import-summary-pills">
                  <span className="badge">
                    发现 {scanResult.candidates.length} 个会话
                  </span>
                  <span className="badge">
                    已导入 {scanResult.candidates.filter((c) => c.alreadyImported).length} 个
                  </span>
                  {customSourceLabel ? (
                    <span className="cli-import-root-tag ellipsis" title={customSourceLabel}>
                      自定义路径：{customSourceLabel}
                    </span>
                  ) : (
                    <span className="cli-import-root-tag">
                      已探测 {scanResult.scannedRoots.length} 个本机默认目录
                    </span>
                  )}
                </div>

                {scanResult.skipped.length > 0 && (
                  <button
                    type="button"
                    className="ghost cli-import-skipped-toggle"
                    onClick={() => setSkippedExpanded((v) => !v)}
                  >
                    {skippedExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span>
                      已跳过 {scanResult.skipped.length} 项
                      {skippedSummary.credentialBlacklist > 0
                        ? `（含凭据黑名单 ${skippedSummary.credentialBlacklist}）`
                        : ''}
                    </span>
                  </button>
                )}
              </div>
            )}

            {skippedExpanded && scanResult && scanResult.skipped.length > 0 && (
              <div className="cli-import-skipped-list">
                {scanResult.skipped.slice(0, 30).map((s, idx) => (
                  <div key={`${s.path}-${idx}`} className="cli-import-skipped-row">
                    <span className="badge">{formatSkipReasonLabel(s.reason)}</span>
                    <code className="ellipsis" title={s.path}>
                      {s.path}
                    </code>
                  </div>
                ))}
                {scanResult.skipped.length > 30 && (
                  <div className="cli-import-skipped-more">
                    其余 {scanResult.skipped.length - 30} 项已折叠省略
                  </div>
                )}
              </div>
            )}

            {scanError && (
              <div className="settings-inline-notice error" role="alert">
                <AlertTriangle size={14} />
                <span>{scanError}</span>
              </div>
            )}

            {importResult && (
              <div
                className={`settings-inline-notice ${
                  importResult.errorCount > 0 && importResult.importedCount === 0 ? 'error' : 'ok'
                }`}
                role="status"
              >
                {importResult.errorCount > 0 && importResult.importedCount === 0 ? (
                  <AlertTriangle size={14} />
                ) : (
                  <CheckCircle2 size={14} />
                )}
                <span>
                  导入完成：新增 <strong>{importResult.importedCount}</strong> 个只读参考会话
                  {importResult.duplicateSkippedCount > 0
                    ? `，去重跳过 ${importResult.duplicateSkippedCount} 个`
                    : ''}
                  {importResult.errorCount > 0 ? `，失败 ${importResult.errorCount} 个` : ''}
                  ；本次共剥离内部脏块 <strong>{totalResultStripped}</strong> 处。
                </span>
              </div>
            )}

            {projects.length === 0 && (
              <div className="settings-inline-notice warn">
                <AlertTriangle size={14} />
                <span>
                  当前工作台尚无 Patchbay 项目。请先在左侧项目栏添加至少一个项目后再执行导入。
                </span>
              </div>
            )}

            {/* Candidate List */}
            <div className="cli-import-list" role="list" aria-label="可导入的 CLI 历史会话列表">
              {scanning && !scanResult ? (
                <div className="cli-import-empty">正在只读扫描本机 CLI 历史目录…</div>
              ) : scanError && !scanResult ? (
                <div className="cli-import-empty">
                  扫描失败，请查看上方错误信息后重试。
                </div>
              ) : visibleCandidates.length === 0 ? (
                <div className="cli-import-empty">
                  {scanResult && scanResult.candidates.length > 0
                    ? '当前筛选条件下暂无匹配会话，请调整关键词或切换引擎标签。'
                    : '未在默认目录发现可导入的 CLI 历史会话；可点击「手动选目录」或「选择 .jsonl 文件」指定路径。'}
                </div>
              ) : (
                visibleCandidates.map((cand) => {
                  const checked = !cand.alreadyImported && selectedHashes.has(cand.importSourceHash)
                  const targetProjectId = resolveProjectIdForCandidate(cand)
                  const strippedTotal = sumStrippedNoise(cand.cleanupStats)

                  return (
                    <div
                      key={cand.importSourceHash}
                      role="listitem"
                      className={`cli-import-row ${checked ? 'is-selected' : ''} ${
                        cand.alreadyImported ? 'is-imported' : ''
                      }`}
                    >
                      <label className="cli-import-check-cell">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={cand.alreadyImported || importing}
                          aria-label={`选择导入会话 ${cand.title}`}
                          onChange={() => toggleSelectCandidate(cand.importSourceHash)}
                        />
                      </label>

                      <div className="cli-import-row-main">
                        <div className="cli-import-row-head">
                          <span className={`cli-import-engine-badge engine-${cand.engine}`}>
                            {cand.engine === 'agy' ? <Sparkles size={11} /> : <Bot size={11} />}
                            {cand.engine === 'agy' ? 'AGY' : 'CODEX'}
                          </span>
                          <span className="badge">{formatSourceFormatLabel(cand.sourceFormat)}</span>
                          <strong className="cli-import-row-title ellipsis" title={cand.title}>
                            {cand.title}
                          </strong>
                          {cand.alreadyImported && (
                            <span className="badge cli-import-done-badge">已导入</span>
                          )}
                          {cand.alreadyImported && cand.importedSessionId && (
                            <button
                              type="button"
                              className="ghost cli-import-jump-btn"
                              onClick={() => void handleOpenImportedSession(cand.importedSessionId!)}
                            >
                              <ExternalLink size={11} />
                              查看会话
                            </button>
                          )}
                        </div>

                        {cand.previewText && (
                          <div className="cli-import-row-preview ellipsis" title={cand.previewText}>
                            {cand.previewText}
                          </div>
                        )}

                        <div className="cli-import-row-meta">
                          <span>
                            {cand.messageCount} 条消息（{cand.userMessageCount} 问 /{' '}
                            {cand.assistantMessageCount} 答）
                          </span>
                          <span>·</span>
                          <span>{formatDateTime(cand.updatedAt)}</span>
                          <span>·</span>
                          <span>{formatBytes(cand.fileSizeBytes)}</span>
                          {cand.model && (
                            <>
                              <span>·</span>
                              <span className="cli-import-mono">{cand.model}</span>
                            </>
                          )}
                          {strippedTotal > 0 && (
                            <span
                              className="badge cli-import-clean-badge"
                              title={formatCleanupTooltip(cand.cleanupStats)}
                            >
                              净化 {strippedTotal} 处噪声
                            </span>
                          )}
                        </div>

                        <div className="cli-import-row-target">
                          <span
                            className="cli-import-cwd ellipsis"
                            title={cand.cwd ?? cand.sourcePath}
                          >
                            {cand.cwd ? `目录：${cand.cwd}` : `文件：${cand.fileName}`}
                          </span>
                          <label className="cli-import-project-select-wrap">
                            <span>目标项目</span>
                            <select
                              aria-label={`选择会话 ${cand.title} 的目标项目`}
                              disabled={cand.alreadyImported || importing || projects.length === 0}
                              value={targetProjectId}
                              onChange={(e) =>
                                setProjectOverrides((prev) => ({
                                  ...prev,
                                  [cand.importSourceHash]: e.target.value
                                }))
                              }
                            >
                              {projects.length === 0 && <option value="">（无可用项目）</option>}
                              {projects.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                  {cand.matchedProjectId === p.id ? '（自动匹配）' : ''}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </>
        )}
      </div>

      {/* Footer */}
      <div className="cli-import-footer">
        <div className="cli-import-footer-left">
          {!isRemoteRestricted && (
            <>
              <button
                type="button"
                className="ghost"
                disabled={visibleImportable.length === 0 || importing}
                onClick={toggleSelectAllVisible}
              >
                {allVisibleImportableSelected ? '取消全选' : `全选未导入 (${visibleImportable.length})`}
              </button>
              <label className="settings-checkbox-label cli-import-archive-opt">
                <input
                  type="checkbox"
                  checked={archiveOnImport}
                  disabled={importing}
                  onChange={(e) => setArchiveOnImport(e.target.checked)}
                />
                <Archive size={12} />
                <span>导入后默认归档（只读参考）</span>
              </label>
            </>
          )}
        </div>

        <div className="cli-import-footer-right">
          <button
            type="button"
            disabled={importing}
            onClick={() => setCliHistoryImportOpen(false)}
          >
            关闭
          </button>
          {!isRemoteRestricted && (
            <button
              type="button"
              className="primary"
              disabled={!canSubmitImport}
              onClick={() => void handleImportSelected()}
            >
              {importing ? '导入中...' : `批量导入已选 (${selectedCandidates.length})`}
            </button>
          )}
        </div>
      </div>
    </ModalShell>
  )
}

export const CliHistoryImportModal: React.FC = () => {
  const cliHistoryImportOpen = useWorkspaceStore((s) => s.cliHistoryImportOpen)
  if (!cliHistoryImportOpen) return null
  return <CliHistoryImportModalContent />
}
