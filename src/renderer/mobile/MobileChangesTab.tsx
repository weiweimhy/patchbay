import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { WrapText } from 'lucide-react'
import type { RemoteEffectivePolicy } from '@shared/gateway'
import type {
  DiffBaselineSource,
  FileDiffSummary,
  FileDiffView,
  VcsFileDiff,
  VcsFileStatus
} from '@shared/types'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  COMMIT_LOG_PAGE_SIZE,
  COMMIT_PATCH_EXPAND_STEP_CHARS,
  DATA_SAVER_COMMIT_PATCH_MAX_CHARS,
  LARGE_COMMIT_PATCH_MAX_CHARS,
  LARGE_DIFF_THRESHOLD_BYTES,
  classifyCommitPatchLine,
  createInitialCommitLogState,
  evaluateCommitDiffDegradation,
  evaluateDiffDegradation,
  formatByteSize,
  reduceCommitLogPage,
  type CommitLogPaginationState,
  type DiffDegradationResult
} from './weakNetworkHelpers'

interface MobileChangesTabProps {
  policy?: RemoteEffectivePolicy | null
  dataSaverMode?: boolean
  readOnlyDegraded?: boolean
}

type ChangesSubTab = 'diff' | 'log'

interface MobileDiffPreviewProps {
  selectedDiffView: FileDiffView | null
  diffDegradation: DiffDegradationResult | null
  diffLoading: boolean
  diffError: string | null
  externalConflict?: boolean
  expandedLargeDiff: boolean
  wrapLines: boolean
  onToggleWrap: () => void
  onExpandFull: () => void
  onLoadMoreHunks: () => void
  onExpandHunkLines: (hunkId: string) => void
  onRetryFile: () => void
}

const MobileDiffPreview: React.FC<MobileDiffPreviewProps> = ({
  selectedDiffView,
  diffDegradation,
  diffLoading,
  diffError,
  externalConflict,
  expandedLargeDiff,
  wrapLines,
  onToggleWrap,
  onExpandFull,
  onLoadMoreHunks,
  onExpandHunkLines,
  onRetryFile
}) => {
  return (
    <div className="mobile-diff-drawer">
      {diffLoading && (
        <div className="mobile-muted-hint">
          {selectedDiffView ? '正在加载完整内容…' : '正在按需拉取单文件 Diff…'}
        </div>
      )}
      {diffError && (
        <div className="mobile-error-banner mobile-dismissible-banner">
          <span>{diffError}</span>
          <button type="button" className="mobile-inline-retry" onClick={onRetryFile}>
            重试
          </button>
        </div>
      )}
      {diffDegradation && (
        <div className="mobile-diff-preview-box">
          <div className="mobile-diff-meta-strip">
            <span className="badge">体积 {formatByteSize(diffDegradation.maxFileBytes)}</span>
            <span className="badge">
              {selectedDiffView?.contentOmitted
                ? 'Hunk 待加载'
                : `${diffDegradation.totalHunks} Hunk`}
            </span>
            {!selectedDiffView?.contentOmitted && (
              <>
                <span className="mobile-diff-stat-add">+{diffDegradation.totalAddedLines}</span>
                <span className="mobile-diff-stat-del">-{diffDegradation.totalRemovedLines}</span>
              </>
            )}
            {externalConflict && <span className="mobile-approval-pill">外部改写冲突</span>}
            <button
              type="button"
              className={`ghost mobile-diff-wrap-toggle ${wrapLines ? 'active' : ''}`}
              aria-pressed={wrapLines}
              onClick={onToggleWrap}
            >
              <WrapText size={13} />
              <span>{wrapLines ? '自动折行' : '横向滚动'}</span>
            </button>
          </div>

          {diffDegradation.notice && (
            <div className="mobile-warn-banner">{diffDegradation.notice}</div>
          )}

          {diffDegradation.defaultCollapsed &&
            !expandedLargeDiff &&
            !diffDegradation.isBinary &&
            (selectedDiffView?.contentOmitted || diffDegradation.totalHunks > 0) && (
              <button
                type="button"
                className="mobile-touch-btn"
                disabled={diffLoading}
                onClick={onExpandFull}
              >
                {diffLoading ? '正在展开完整内容…' : '展开完整内容（每批展示 6 个 Hunk）'}
              </button>
            )}

          {diffDegradation.visibleHunks.map((hunk) => (
            <div key={hunk.id} className="mobile-hunk-block">
              <div className="mobile-hunk-head">
                <code>{hunk.header}</code>
                <span>
                  +{hunk.addedCount} / -{hunk.removedCount}
                </span>
              </div>
              <pre className={`mobile-diff-code ${wrapLines ? 'is-wrapped' : ''}`}>
                <div className="mobile-diff-code-inner">
                  {hunk.lines.map((line) => (
                    <div
                      key={`${hunk.id}:${line.kind}:${line.oldLine ?? ''}:${line.newLine ?? ''}`}
                      className={`mobile-diff-line ${line.kind}`}
                    >
                      <span className="mobile-diff-lineno" aria-hidden="true">
                        {line.oldLine ?? ''}
                      </span>
                      <span className="mobile-diff-lineno" aria-hidden="true">
                        {line.newLine ?? ''}
                      </span>
                      <span className="mobile-diff-sign">
                        {line.kind === 'add' ? '+' : '-'}
                      </span>
                      <span className="mobile-diff-text">{line.text}</span>
                    </div>
                  ))}
                </div>
              </pre>
              {hunk.truncatedLines > 0 && (
                <div className="mobile-hunk-truncated-bar">
                  <span className="mobile-muted-hint">
                    该 Hunk 剩余 {hunk.truncatedLines} 行已省略（弱网保护）
                  </span>
                  <button
                    type="button"
                    className="ghost mobile-hunk-expand-btn"
                    onClick={() => onExpandHunkLines(hunk.id)}
                  >
                    展开剩余 {hunk.truncatedLines} 行
                  </button>
                </div>
              )}
            </div>
          ))}

          {(!diffDegradation.defaultCollapsed || expandedLargeDiff) &&
            diffDegradation.hasMoreHunks && (
              <button type="button" className="mobile-touch-btn" onClick={onLoadMoreHunks}>
                加载更多 Hunk（剩余 {diffDegradation.remainingHunkCount} 个）
              </button>
            )}
        </div>
      )}
    </div>
  )
}

export const MobileChangesTab: React.FC<MobileChangesTabProps> = ({
  policy = null,
  dataSaverMode = false,
  readOnlyDegraded = false
}) => {
  const { projects, sessions, selectedProjectId, activeSessionId, selectProject } =
    useWorkspaceStore(
      useShallow((s) => ({
        projects: s.projects,
        sessions: s.sessions,
        selectedProjectId: s.selectedProjectId,
        activeSessionId: s.activeSessionId,
        selectProject: s.selectProject
      }))
    )

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )

  const projectId = selectedProjectId ?? activeSession?.projectId ?? projects[0]?.id ?? null
  const activeProject = useMemo(
    () => projects.find((p) => p.id === projectId) ?? null,
    [projects, projectId]
  )
  const scopedSessionId =
    activeSession && activeSession.projectId === projectId ? activeSession.id : null

  const [subTab, setSubTab] = useState<ChangesSubTab>('diff')
  const [diffScope, setDiffScope] = useState<DiffBaselineSource>(
    scopedSessionId ? 'session' : 'vcs'
  )

  // Lightweight metadata lists (loaded first, never prefetching full file contents)
  const [sessionDiffs, setSessionDiffs] = useState<FileDiffSummary[]>([])
  const [vcsStatus, setVcsStatus] = useState<VcsFileStatus[]>([])
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)

  // On-demand single-file diff state
  const [selectedRelPath, setSelectedRelPath] = useState<string | null>(null)
  const [selectedDiffView, setSelectedDiffView] = useState<FileDiffView | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [expandedLargeDiff, setExpandedLargeDiff] = useState(false)
  const [hunkPage, setHunkPage] = useState(1)
  const [expandedHunkIds, setExpandedHunkIds] = useState<string[]>([])
  const [wrapLines, setWrapLines] = useState(false)

  // Paginated Commit Log state (atomic pagination tuple, limit = 20 per page)
  const [commitLogState, setCommitLogState] = useState<CommitLogPaginationState>(
    createInitialCommitLogState
  )
  const { items: commits, offset: logOffset, hasMore: logHasMore } = commitLogState
  const [logStatus, setLogStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle')
  const logLoading = logStatus === 'loading'
  const logReqCounter = useRef(0)
  const [logError, setLogError] = useState<string | null>(null)

  // On-demand commit diff preview: cache raw VcsFileDiff[] for dynamic dataSaverMode & expand-more
  const [expandedCommitRev, setExpandedCommitRev] = useState<string | null>(null)
  const [commitRawDiffsByRev, setCommitRawDiffsByRev] = useState<Record<string, VcsFileDiff[]>>({})
  const [commitPatchLimitByKey, setCommitPatchLimitByKey] = useState<Record<string, number>>({})
  const [commitDiffErrorByRev, setCommitDiffErrorByRev] = useState<Record<string, string>>({})
  const [commitDiffLoadingRev, setCommitDiffLoadingRev] = useState<string | null>(null)

  const diffReqCounter = useRef(0)
  const lastDiffRequestFullRef = useRef(false)
  const metaReqCounter = useRef(0)
  const commitDiffReqCounter = useRef(0)

  useEffect(() => {
    setDiffScope(scopedSessionId ? 'session' : 'vcs')
  }, [scopedSessionId])

  // Immediately clear stale file lists when switching project or scoped session
  useEffect(() => {
    setSessionDiffs([])
    setVcsStatus([])
    setListError(null)
  }, [projectId, scopedSessionId])

  const loadDiffMetadata = useCallback(async () => {
    const reqId = ++metaReqCounter.current
    if (!projectId) {
      setSessionDiffs([])
      setVcsStatus([])
      setListLoading(false)
      return
    }
    setListLoading(true)
    setListError(null)
    try {
      if (diffScope === 'session' && scopedSessionId) {
        const items = await transport.listSessionDiffs(scopedSessionId)
        if (metaReqCounter.current !== reqId) return
        setSessionDiffs(items)
      } else {
        const items = await transport.getVcsStatus(projectId)
        if (metaReqCounter.current !== reqId) return
        setVcsStatus(items)
      }
    } catch (err) {
      if (metaReqCounter.current !== reqId) return
      setListError(err instanceof Error ? err.message : String(err))
    } finally {
      if (metaReqCounter.current === reqId) {
        setListLoading(false)
      }
    }
  }, [projectId, diffScope, scopedSessionId])

  useEffect(() => {
    diffReqCounter.current++
    lastDiffRequestFullRef.current = false
    setDiffLoading(false)
    setSelectedRelPath(null)
    setSelectedDiffView(null)
    setDiffError(null)
    setExpandedLargeDiff(false)
    setHunkPage(1)
    setExpandedHunkIds([])
    if (subTab === 'diff') {
      void loadDiffMetadata()
    }
  }, [subTab, loadDiffMetadata])

  const loadCommitLogPage = useCallback(
    async (reset: boolean) => {
      if (!projectId) return
      if (logLoading) return
      const offsetToFetch = reset ? 0 : logOffset
      const request = ++logReqCounter.current
      setLogStatus('loading')
      setLogError(null)
      try {
        const incoming = await transport.getVcsLog(projectId, {
          limit: COMMIT_LOG_PAGE_SIZE,
          offset: offsetToFetch
        })
        if (request !== logReqCounter.current) return
        setCommitLogState((prev) => reduceCommitLogPage(prev, incoming, reset, COMMIT_LOG_PAGE_SIZE))
        setLogStatus('loaded')
      } catch (err) {
        if (request !== logReqCounter.current) return
        setLogStatus('error')
        setLogError(err instanceof Error ? err.message : String(err))
      }
    },
    [projectId, logLoading, logOffset]
  )

  useEffect(() => {
    setCommitLogState(createInitialCommitLogState())
    logReqCounter.current++
    commitDiffReqCounter.current++
    setLogError(null)
    setLogStatus('idle')
    setExpandedCommitRev(null)
    setCommitDiffLoadingRev(null)
    setCommitRawDiffsByRev({})
    setCommitPatchLimitByKey({})
    setCommitDiffErrorByRev({})
  }, [projectId])

  useEffect(() => {
    if (subTab === 'log' && projectId && logStatus === 'idle') {
      void loadCommitLogPage(true)
    }
  }, [subTab, projectId, logStatus, loadCommitLogPage])

  const handleSelectFile = async (relPath: string, full = false) => {
    if (!projectId) return
    if (!full && selectedRelPath === relPath) {
      diffReqCounter.current++
      lastDiffRequestFullRef.current = false
      setDiffLoading(false)
      setSelectedRelPath(null)
      setSelectedDiffView(null)
      setDiffError(null)
      setExpandedHunkIds([])
      return
    }
    const reqId = ++diffReqCounter.current
    lastDiffRequestFullRef.current = full
    const isExpandingSameFile = full && selectedRelPath === relPath
    setSelectedRelPath(relPath)
    // Preserve previous summary view while expanding a large file to eliminate flicker
    if (!isExpandingSameFile) {
      setSelectedDiffView(null)
      setExpandedLargeDiff(false)
      setHunkPage(1)
      setExpandedHunkIds([])
    }
    setDiffError(null)
    setDiffLoading(true)
    try {
      const view = await transport.getFileDiff(projectId, relPath, {
        sessionId: diffScope === 'session' ? scopedSessionId : null,
        maxFullBytes: full ? undefined : LARGE_DIFF_THRESHOLD_BYTES,
        source: diffScope
      })
      if (diffReqCounter.current === reqId) {
        setSelectedDiffView(view)
        setExpandedLargeDiff(full)
      }
    } catch (err) {
      if (diffReqCounter.current === reqId) {
        setDiffError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (diffReqCounter.current === reqId) {
        setDiffLoading(false)
      }
    }
  }

  const handleExpandHunkLines = useCallback((hunkId: string) => {
    setExpandedHunkIds((prev) => (prev.includes(hunkId) ? prev : [...prev, hunkId]))
  }, [])

  const handleToggleCommit = async (rev: string, forceRetry = false) => {
    if (!projectId) return
    if (!forceRetry && expandedCommitRev === rev) {
      commitDiffReqCounter.current++
      setCommitDiffLoadingRev(null)
      setExpandedCommitRev(null)
      return
    }
    setExpandedCommitRev(rev)
    const cacheKey = `${projectId}:${rev}`
    if (!forceRetry && commitRawDiffsByRev[cacheKey]) return
    const reqId = ++commitDiffReqCounter.current
    setCommitDiffLoadingRev(rev)
    setCommitDiffErrorByRev((prev) => {
      if (!(cacheKey in prev)) return prev
      const next = { ...prev }
      delete next[cacheKey]
      return next
    })
    try {
      const rawDiffs = await transport.getVcsCommitDiff(projectId, rev)
      if (commitDiffReqCounter.current !== reqId) return
      setCommitRawDiffsByRev((prev) => ({ ...prev, [cacheKey]: rawDiffs }))
    } catch (err) {
      if (commitDiffReqCounter.current !== reqId) return
      setCommitDiffErrorByRev((prev) => ({
        ...prev,
        [cacheKey]: err instanceof Error ? err.message : String(err)
      }))
    } finally {
      if (commitDiffReqCounter.current === reqId) {
        setCommitDiffLoadingRev((cur) => (cur === rev ? null : cur))
      }
    }
  }

  const handleExpandCommitPatch = useCallback(
    (cacheKey: string, relPath: string, currentShownChars: number) => {
      const fileKey = `${cacheKey}:${relPath}`
      const baseLimit = dataSaverMode
        ? DATA_SAVER_COMMIT_PATCH_MAX_CHARS
        : LARGE_COMMIT_PATCH_MAX_CHARS
      setCommitPatchLimitByKey((prev) => {
        const currentCap = Math.max(baseLimit, currentShownChars, prev[fileKey] ?? 0)
        return {
          ...prev,
          [fileKey]: currentCap + COMMIT_PATCH_EXPAND_STEP_CHARS
        }
      })
    },
    [dataSaverMode]
  )

  const expandedCommitPreviewItems = useMemo(() => {
    if (!projectId || !expandedCommitRev) return null
    const cacheKey = `${projectId}:${expandedCommitRev}`
    const rawDiffs = commitRawDiffsByRev[cacheKey]
    if (!rawDiffs) return null
    const prefix = `${cacheKey}:`
    const expandedCharsByPath: Record<string, number> = {}
    for (const [k, limit] of Object.entries(commitPatchLimitByKey)) {
      if (k.startsWith(prefix)) {
        expandedCharsByPath[k.slice(prefix.length)] = limit
      }
    }
    return evaluateCommitDiffDegradation(rawDiffs, {
      dataSaverMode,
      expandedCharsByPath
    })
  }, [projectId, expandedCommitRev, commitRawDiffsByRev, dataSaverMode, commitPatchLimitByKey])

  const handleLogScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (!logHasMore || logStatus !== 'loaded' || readOnlyDegraded) return
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      void loadCommitLogPage(false)
    }
  }

  const diffDegradation = useMemo(() => {
    if (!selectedDiffView) return null
    return evaluateDiffDegradation(selectedDiffView, {
      expanded: expandedLargeDiff,
      dataSaverMode,
      hunkPage,
      expandedHunkIds
    })
  }, [selectedDiffView, expandedLargeDiff, dataSaverMode, hunkPage, expandedHunkIds])

  if (!projectId || !activeProject) {
    return (
      <div className="mobile-tab-page">
        <div className="mobile-empty-card">主机当前暂无已接入项目。</div>
      </div>
    )
  }

  return (
    <div className="mobile-tab-page" onScroll={subTab === 'log' ? handleLogScroll : undefined}>
      {/* Project Selector + Sub-Tab Switch */}
      <div className="mobile-section-bar">
        <select
          aria-label="选择项目"
          style={{ flex: 1, minWidth: 0 }}
          value={projectId}
          onChange={(e) => selectProject(e.target.value)}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} [{p.vcsType.toUpperCase()}]
            </option>
          ))}
        </select>
        <div className="mobile-segmented">
          <button
            type="button"
            className={subTab === 'diff' ? 'active' : ''}
            onClick={() => setSubTab('diff')}
          >
            改动概览
          </button>
          <button
            type="button"
            className={subTab === 'log' ? 'active' : ''}
            onClick={() => setSubTab('log')}
          >
            提交历史
          </button>
        </div>
      </div>

      {/* Policy Read-Only Notice */}
      {policy && !policy.allowRemoteDiscard && (
        <div className="mobile-info-banner">
          远端安全策略已禁用 Discard / 回滚操作；移动端默认按需只读审阅，隐藏终端与桌面插件栏。
        </div>
      )}

      {subTab === 'diff' ? (
        <div className="mobile-section">
          <div className="mobile-section-bar">
            <div className="mobile-segmented">
              <button
                type="button"
                className={diffScope === 'session' ? 'active' : ''}
                disabled={!scopedSessionId}
                onClick={() => setDiffScope('session')}
              >
                会话基线 ({sessionDiffs.length})
              </button>
              <button
                type="button"
                className={diffScope === 'vcs' ? 'active' : ''}
                onClick={() => setDiffScope('vcs')}
              >
                工作区 VCS
              </button>
            </div>
            <button
              type="button"
              className="mobile-touch-btn"
              disabled={listLoading || readOnlyDegraded}
              onClick={() => void loadDiffMetadata()}
            >
              {listLoading ? '加载中…' : '刷新'}
            </button>
          </div>

          {listError && (
            <div className="mobile-error-banner mobile-dismissible-banner">
              <span>{listError}</span>
              <button
                type="button"
                className="mobile-inline-retry"
                disabled={listLoading || readOnlyDegraded}
                onClick={() => void loadDiffMetadata()}
              >
                重试
              </button>
            </div>
          )}

          {diffScope === 'session' && scopedSessionId ? (
            sessionDiffs.length === 0 ? (
              <div className="mobile-empty-card">
                当前会话暂无已记录的代码改动摘要。可切换至「工作区 VCS」查看仓库变动。
              </div>
            ) : (
              <div className="mobile-card-list">
                {sessionDiffs.map((item) => {
                  const isSelected = selectedRelPath === item.relPath
                  return (
                    <div key={item.relPath} className="mobile-file-group">
                      <button
                        type="button"
                        className={`mobile-file-row ${isSelected ? 'active' : ''}`}
                        onClick={() => void handleSelectFile(item.relPath)}
                      >
                        <span className="badge">{item.status}</span>
                        <span className="ellipsis mobile-file-path" title={item.relPath}>
                          {item.relPath}
                        </span>
                        <span className="mobile-diff-stat-add">+{item.addedLineCount}</span>
                        <span className="mobile-diff-stat-del">-{item.removedLineCount}</span>
                        <span className="badge">{item.hunkCount} Hunk</span>
                      </button>
                      {isSelected && (
                        <MobileDiffPreview
                          selectedDiffView={selectedDiffView}
                          diffDegradation={diffDegradation}
                          diffLoading={diffLoading}
                          diffError={diffError}
                          externalConflict={item.externalConflict}
                          expandedLargeDiff={expandedLargeDiff}
                          wrapLines={wrapLines}
                          onToggleWrap={() => setWrapLines((v) => !v)}
                          onExpandFull={() =>
                            selectedDiffView?.contentOmitted && selectedRelPath
                              ? void handleSelectFile(selectedRelPath, true)
                              : setExpandedLargeDiff(true)
                          }
                          onLoadMoreHunks={() => setHunkPage((p) => p + 1)}
                          onExpandHunkLines={handleExpandHunkLines}
                          onRetryFile={() =>
                            void handleSelectFile(
                              item.relPath,
                              lastDiffRequestFullRef.current || expandedLargeDiff
                            )
                          }
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            )
          ) : vcsStatus.length === 0 ? (
            <div className="mobile-empty-card">工作区干净，暂无未提交改动。</div>
          ) : (
            <div className="mobile-card-list">
              {vcsStatus.map((item) => {
                const isSelected = selectedRelPath === item.relPath
                return (
                  <div key={item.relPath} className="mobile-file-group">
                    <button
                      type="button"
                      className={`mobile-file-row ${isSelected ? 'active' : ''}`}
                      onClick={() => void handleSelectFile(item.relPath)}
                    >
                      <span className="badge">{item.status}</span>
                      <span className="ellipsis mobile-file-path" title={item.relPath}>
                        {item.relPath}
                      </span>
                      <span className="badge">按需 Diff</span>
                    </button>
                    {isSelected && (
                      <MobileDiffPreview
                        selectedDiffView={selectedDiffView}
                        diffDegradation={diffDegradation}
                        diffLoading={diffLoading}
                        diffError={diffError}
                        expandedLargeDiff={expandedLargeDiff}
                        wrapLines={wrapLines}
                        onToggleWrap={() => setWrapLines((v) => !v)}
                        onExpandFull={() =>
                          selectedDiffView?.contentOmitted && selectedRelPath
                            ? void handleSelectFile(selectedRelPath, true)
                            : setExpandedLargeDiff(true)
                        }
                        onLoadMoreHunks={() => setHunkPage((p) => p + 1)}
                        onExpandHunkLines={handleExpandHunkLines}
                        onRetryFile={() =>
                          void handleSelectFile(
                            item.relPath,
                            lastDiffRequestFullRef.current || expandedLargeDiff
                          )
                        }
                      />
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="mobile-section">
          <div className="mobile-section-heading">
            <span>Commit Log（每页 {COMMIT_LOG_PAGE_SIZE} 条分页加载）</span>
            <div className="mobile-section-heading-actions">
              <button
                type="button"
                className={`ghost mobile-diff-wrap-toggle ${wrapLines ? 'active' : ''}`}
                aria-pressed={wrapLines}
                onClick={() => setWrapLines((v) => !v)}
              >
                <WrapText size={13} />
                <span>{wrapLines ? '自动折行' : '横向滚动'}</span>
              </button>
              <button
                type="button"
                className="mobile-touch-btn"
                disabled={logLoading || readOnlyDegraded}
                onClick={() => void loadCommitLogPage(true)}
              >
                {logLoading ? '加载中…' : logStatus === 'error' ? '重试' : '刷新'}
              </button>
            </div>
          </div>

          {logError && (
            <div className="mobile-error-banner mobile-dismissible-banner">
              <span>{logError}</span>
              <button
                type="button"
                className="mobile-inline-retry"
                disabled={logLoading || readOnlyDegraded}
                onClick={() => void loadCommitLogPage(commits.length === 0)}
              >
                重试
              </button>
            </div>
          )}

          {commits.length === 0 && !logLoading ? (
            <div className="mobile-empty-card">
              {logStatus === 'error'
                ? '提交历史加载失败，请点击「重试」重新拉取。'
                : '暂无提交历史或该项目未启用 Git / SVN。'}
            </div>
          ) : (
            <div className="mobile-card-list">
              {commits.map((commit) => {
                const isExpanded = expandedCommitRev === commit.rev
                const cacheKey = `${projectId}:${commit.rev}`
                const previewItems = isExpanded ? expandedCommitPreviewItems : null
                const commitError = commitDiffErrorByRev[cacheKey]
                return (
                  <div key={commit.rev} className="mobile-file-group">
                    <button
                      type="button"
                      className={`mobile-commit-card ${isExpanded ? 'active' : ''}`}
                      onClick={() => void handleToggleCommit(commit.rev)}
                    >
                      <div className="mobile-session-top">
                        <code className="badge">{commit.shortRev}</code>
                        <span className="mobile-commit-author">{commit.author}</span>
                        <span className="mobile-commit-date">{commit.date.slice(0, 10)}</span>
                      </div>
                      <div className="mobile-session-title">{commit.message}</div>
                    </button>

                    {isExpanded && (
                      <div className="mobile-diff-drawer">
                        {commitDiffLoadingRev === commit.rev ? (
                          <div className="mobile-muted-hint">正在按需加载该提交变更…</div>
                        ) : commitError ? (
                          <div className="mobile-error-banner mobile-dismissible-banner">
                            <span>加载该提交变更失败：{commitError}</span>
                            <button
                              type="button"
                              className="mobile-inline-retry"
                              onClick={() => void handleToggleCommit(commit.rev, true)}
                            >
                              重试
                            </button>
                          </div>
                        ) : !previewItems || previewItems.length === 0 ? (
                          <div className="mobile-muted-hint">该提交无文本变更明细。</div>
                        ) : (
                          previewItems.map((diff) => (
                            <div key={diff.relPath} className="mobile-hunk-block">
                              <div className="mobile-hunk-head">
                                <span className="ellipsis">
                                  [{diff.status}] {diff.relPath}
                                </span>
                                <span>
                                  {formatByteSize(diff.bytes)} · +{diff.addedLines}/-
                                  {diff.removedLines}
                                </span>
                              </div>
                              {diff.notice && (
                                <div className="mobile-warn-banner">{diff.notice}</div>
                              )}
                              {diff.previewText && (
                                <pre className={`mobile-diff-code ${wrapLines ? 'is-wrapped' : ''}`}>
                                  <div className="mobile-diff-code-inner">
                                    {diff.previewText.split(/\r\n|\n/).map((line, lineIdx) => {
                                      const kind = classifyCommitPatchLine(line)
                                      return (
                                        <div
                                          key={`${commit.rev}:${diff.relPath}:${kind}:L${lineIdx + 1}`}
                                          className={`mobile-diff-line ${kind}`}
                                        >
                                          <span className="mobile-diff-text">{line}</span>
                                        </div>
                                      )
                                    })}
                                  </div>
                                </pre>
                              )}
                              {diff.remainingChars > 0 && (
                                <div className="mobile-hunk-truncated-bar">
                                  <span className="mobile-muted-hint">
                                    剩余约 {formatByteSize(diff.remainingChars)} 补丁内容未展开
                                  </span>
                                  <button
                                    type="button"
                                    className="ghost mobile-hunk-expand-btn"
                                    onClick={() =>
                                      handleExpandCommitPatch(
                                        cacheKey,
                                        diff.relPath,
                                        diff.previewText.length
                                      )
                                    }
                                  >
                                    展开更多
                                  </button>
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                )
              })}

              <div className="mobile-log-footer">
                {logStatus === 'error' ? (
                  <button
                    type="button"
                    className="mobile-touch-btn"
                    disabled={logLoading || readOnlyDegraded}
                    onClick={() => void loadCommitLogPage(commits.length === 0)}
                  >
                    重试
                  </button>
                ) : logHasMore ? (
                  <button
                    type="button"
                    className="mobile-touch-btn"
                    disabled={logLoading || readOnlyDegraded}
                    onClick={() => void loadCommitLogPage(false)}
                  >
                    {logLoading
                      ? '加载中…'
                      : `加载更多（已载入 ${commits.length} 条 · 每次 ${COMMIT_LOG_PAGE_SIZE} 条）`}
                  </button>
                ) : (
                  <span className="mobile-muted-hint">已加载全部 {commits.length} 条提交记录</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
