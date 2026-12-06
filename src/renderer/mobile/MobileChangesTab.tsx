import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RemoteEffectivePolicy } from '@shared/gateway'
import type {
  DiffBaselineSource,
  FileDiffSummary,
  FileDiffView,
  VcsCommit,
  VcsFileStatus
} from '@shared/types'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  COMMIT_LOG_PAGE_SIZE,
  LARGE_DIFF_THRESHOLD_BYTES,
  evaluateCommitDiffDegradation,
  evaluateDiffDegradation,
  formatByteSize,
  mergeCommitLogPage,
  type CommitDiffPreviewItem
} from './weakNetworkHelpers'

interface MobileChangesTabProps {
  policy: RemoteEffectivePolicy | null
  dataSaverMode: boolean
  readOnlyDegraded: boolean
}

type ChangesSubTab = 'diff' | 'log'

export const MobileChangesTab: React.FC<MobileChangesTabProps> = ({
  policy,
  dataSaverMode,
  readOnlyDegraded
}) => {
  const { projects, sessions, selectedProjectId, activeSessionId, selectProject } =
    useWorkspaceStore()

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

  // Paginated Commit Log state (limit = 20 per page)
  const [commits, setCommits] = useState<VcsCommit[]>([])
  const [logOffset, setLogOffset] = useState(0)
  const [logHasMore, setLogHasMore] = useState(true)
  const [logStatus, setLogStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle')
  const logLoading = logStatus === 'loading'
  const logReqCounter = useRef(0)
  const [logError, setLogError] = useState<string | null>(null)

  // On-demand commit diff preview
  const [expandedCommitRev, setExpandedCommitRev] = useState<string | null>(null)
  const [commitDiffsByRev, setCommitDiffsByRev] = useState<Record<string, CommitDiffPreviewItem[]>>(
    {}
  )
  const [commitDiffLoadingRev, setCommitDiffLoadingRev] = useState<string | null>(null)

  const diffReqCounter = useRef(0)
  const metaReqCounter = useRef(0)
  const commitDiffReqCounter = useRef(0)

  useEffect(() => {
    setDiffScope(scopedSessionId ? 'session' : 'vcs')
  }, [scopedSessionId])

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
    setSelectedRelPath(null)
    setSelectedDiffView(null)
    setDiffError(null)
    setExpandedLargeDiff(false)
    setHunkPage(1)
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
        if (reset) {
          const merged = mergeCommitLogPage([], incoming, 0, COMMIT_LOG_PAGE_SIZE)
          setCommits(merged.items)
          setLogOffset(merged.nextOffset)
          setLogHasMore(merged.hasMore)
        } else {
          setCommits((prev) => {
            const merged = mergeCommitLogPage(prev, incoming, offsetToFetch, COMMIT_LOG_PAGE_SIZE)
            setLogOffset(merged.nextOffset)
            setLogHasMore(merged.hasMore)
            return merged.items
          })
        }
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
    setCommits([])
    setLogOffset(0)
    setLogHasMore(true)
    logReqCounter.current++
    commitDiffReqCounter.current++
    setLogError(null)
    setLogStatus('idle')
    setExpandedCommitRev(null)
    setCommitDiffLoadingRev(null)
    setCommitDiffsByRev({})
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
      setSelectedRelPath(null)
      setSelectedDiffView(null)
      setDiffError(null)
      return
    }
    const reqId = ++diffReqCounter.current
    setSelectedRelPath(relPath)
    setSelectedDiffView(null)
    setDiffError(null)
    setExpandedLargeDiff(false)
    setHunkPage(1)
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

  const handleToggleCommit = async (rev: string) => {
    if (!projectId) return
    if (expandedCommitRev === rev) {
      setExpandedCommitRev(null)
      return
    }
    setExpandedCommitRev(rev)
    const cacheKey = `${projectId}:${rev}`
    if (commitDiffsByRev[cacheKey]) return
    const reqId = ++commitDiffReqCounter.current
    setCommitDiffLoadingRev(rev)
    try {
      const rawDiffs = await transport.getVcsCommitDiff(projectId, rev)
      if (commitDiffReqCounter.current !== reqId) return
      const evaluated = evaluateCommitDiffDegradation(rawDiffs, { dataSaverMode })
      setCommitDiffsByRev((prev) => ({ ...prev, [cacheKey]: evaluated }))
    } catch (err) {
      if (commitDiffReqCounter.current !== reqId) return
      setLogError(err instanceof Error ? err.message : String(err))
    } finally {
      if (commitDiffReqCounter.current === reqId) {
        setCommitDiffLoadingRev((cur) => (cur === rev ? null : cur))
      }
    }
  }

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
      hunkPage
    })
  }, [selectedDiffView, expandedLargeDiff, dataSaverMode, hunkPage])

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
              disabled={listLoading || readOnlyDegraded}
              onClick={() => void loadDiffMetadata()}
            >
              {listLoading ? '加载中…' : '刷新'}
            </button>
          </div>

          {listError && <div className="mobile-error-banner">{listError}</div>}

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
                        <div className="mobile-diff-drawer">
                          {diffLoading && (
                            <div className="mobile-muted-hint">正在按需拉取单文件 Diff…</div>
                          )}
                          {diffError && <div className="mobile-error-banner">{diffError}</div>}
                          {diffDegradation && (
                            <div className="mobile-diff-preview-box">
                              <div className="mobile-diff-meta-strip">
                                <span className="badge">
                                  体积 {formatByteSize(diffDegradation.maxFileBytes)}
                                </span>
                                <span className="badge">{selectedDiffView?.contentOmitted ? 'Hunk 待加载' : `${diffDegradation.totalHunks} Hunk`}</span>
                                <span className="mobile-diff-stat-add">
                                  {!selectedDiffView?.contentOmitted && `+${diffDegradation.totalAddedLines}`}
                                </span>
                                <span className="mobile-diff-stat-del">
                                  {!selectedDiffView?.contentOmitted && `-${diffDegradation.totalRemovedLines}`}
                                </span>
                                {item.externalConflict && (
                                  <span className="mobile-approval-pill">外部改写冲突</span>
                                )}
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
                                    onClick={() => selectedDiffView?.contentOmitted && selectedRelPath ? void handleSelectFile(selectedRelPath, true) : setExpandedLargeDiff(true)}
                                  >
                                    展开完整内容（每批展示 6 个 Hunk）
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
                                  <pre className="mobile-diff-code">
                                    {hunk.lines.map((line, idx) => (
                                      <div
                                        key={idx}
                                        className={`mobile-diff-line ${line.kind}`}
                                      >
                                        <span className="mobile-diff-sign">
                                          {line.kind === 'add' ? '+' : '-'}
                                        </span>
                                        <span>{line.text}</span>
                                      </div>
                                    ))}
                                  </pre>
                                  {hunk.truncatedLines > 0 && (
                                    <div className="mobile-muted-hint">
                                      该 Hunk 剩余 {hunk.truncatedLines} 行已省略（弱网保护）
                                    </div>
                                  )}
                                </div>
                              ))}

                              {!diffDegradation.defaultCollapsed || expandedLargeDiff ? (
                                diffDegradation.hasMoreHunks ? (
                                  <button
                                    type="button"
                                    onClick={() => setHunkPage((p) => p + 1)}
                                  >
                                    加载更多 Hunk（剩余 {diffDegradation.remainingHunkCount} 个）
                                  </button>
                                ) : null
                              ) : null}
                            </div>
                          )}
                        </div>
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
                      <div className="mobile-diff-drawer">
                        {diffLoading && (
                          <div className="mobile-muted-hint">正在按需拉取单文件 Diff…</div>
                        )}
                        {diffError && <div className="mobile-error-banner">{diffError}</div>}
                        {diffDegradation && (
                          <div className="mobile-diff-preview-box">
                            <div className="mobile-diff-meta-strip">
                              <span className="badge">
                                体积 {formatByteSize(diffDegradation.maxFileBytes)}
                              </span>
                              <span className="badge">{selectedDiffView?.contentOmitted ? 'Hunk 待加载' : `${diffDegradation.totalHunks} Hunk`}</span>
                              <span className="mobile-diff-stat-add">
                                {!selectedDiffView?.contentOmitted && `+${diffDegradation.totalAddedLines}`}
                              </span>
                              <span className="mobile-diff-stat-del">
                                {!selectedDiffView?.contentOmitted && `-${diffDegradation.totalRemovedLines}`}
                              </span>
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
                                  onClick={() => selectedDiffView?.contentOmitted && selectedRelPath ? void handleSelectFile(selectedRelPath, true) : setExpandedLargeDiff(true)}
                                >
                                  展开完整内容（每批展示 6 个 Hunk）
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
                                <pre className="mobile-diff-code">
                                  {hunk.lines.map((line, idx) => (
                                    <div
                                      key={idx}
                                      className={`mobile-diff-line ${line.kind}`}
                                    >
                                      <span className="mobile-diff-sign">
                                        {line.kind === 'add' ? '+' : '-'}
                                      </span>
                                      <span>{line.text}</span>
                                    </div>
                                  ))}
                                </pre>
                              </div>
                            ))}
                            {(!diffDegradation.defaultCollapsed || expandedLargeDiff) &&
                              diffDegradation.hasMoreHunks && (
                                <button
                                  type="button"
                                  onClick={() => setHunkPage((p) => p + 1)}
                                >
                                  加载更多 Hunk（剩余 {diffDegradation.remainingHunkCount} 个）
                                </button>
                              )}
                          </div>
                        )}
                      </div>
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
            <button
              type="button"
              disabled={logLoading || readOnlyDegraded}
              onClick={() => void loadCommitLogPage(true)}
            >
              {logLoading ? '加载中…' : logStatus === 'error' ? '重试' : '刷新'}
            </button>
          </div>

          {logError && <div className="mobile-error-banner">{logError}</div>}

          {commits.length === 0 && !logLoading ? (
            <div className="mobile-empty-card">暂无提交历史或该项目未启用 Git / SVN。</div>
          ) : (
            <div className="mobile-card-list">
              {commits.map((commit) => {
                const isExpanded = expandedCommitRev === commit.rev
                const previewItems = projectId ? commitDiffsByRev[`${projectId}:${commit.rev}`] : undefined
                return (
                  <div key={commit.rev} className="mobile-file-group">
                    <button
                      type="button"
                      className={`mobile-commit-card ${isExpanded ? 'active' : ''}`}
                      onClick={() => void handleToggleCommit(commit.rev)}
                    >
                      <div className="mobile-session-top">
                        <code className="badge">{commit.shortRev}</code>
                        <span style={{ fontSize: 11.5, color: 'var(--text-1)' }}>
                          {commit.author}
                        </span>
                        <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-2)' }}>
                          {commit.date.slice(0, 10)}
                        </span>
                      </div>
                      <div className="mobile-session-title">{commit.message}</div>
                    </button>

                    {isExpanded && (
                      <div className="mobile-diff-drawer">
                        {commitDiffLoadingRev === commit.rev ? (
                          <div className="mobile-muted-hint">正在按需加载该提交变更…</div>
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
                                <pre className="mobile-pre">{diff.previewText}</pre>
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
                {logHasMore ? (
                  <button
                    type="button"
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
