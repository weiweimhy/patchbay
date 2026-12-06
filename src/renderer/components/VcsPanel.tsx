import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Copy,
  FileDiff,
  History,
  Loader2,
  RefreshCw,
  Search,
  Undo2,
  X
} from 'lucide-react'
import type {
  VcsBlameLine,
  VcsCommit,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind
} from '@shared/types'
import { useFixedVirtualList, useVariableVirtualList } from '../hooks/useVirtualList'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import {
  buildDiscardConfirmCopy,
  buildVcsStatusRows,
  filterVcsCommits,
  findMatchingCommitForBlame,
  formatVcsDisplayPath,
  getBlameCommitAccentColor,
  getCommitSubmitDisabledReason,
  getDiscardBlockReason,
  getVcsStatusBadge,
  hasRestorableDiscardBackups,
  partitionDiscardTargets,
  type VcsStatusDisplayRow
} from '../utils/vcsUiHelpers'

interface VcsPanelProps {
  projectId: string
}

const VCS_STATUS_ROW_HEIGHT = 30
const VCS_BLAME_ROW_HEIGHT = 22
const VCS_LOG_ROW_GAP = 6

interface VirtualizedStatusListProps {
  projectId: string
  rows: VcsStatusDisplayRow[]
  selectedFiles: string[]
  onToggleSelect: (relPath: string) => void
  onOpenDiff: (relPath: string) => void
  onOpenBlame: (relPath: string) => void
  onDiscard: (item: VcsFileStatus) => void
  canDiscard: boolean
  discardReason: string | null
  canOpenExternalIde: boolean
  busy: boolean
}

const VirtualizedStatusList: React.FC<VirtualizedStatusListProps> = ({
  projectId,
  rows,
  selectedFiles,
  onToggleSelect,
  onOpenDiff,
  onOpenBlame,
  onDiscard,
  canDiscard,
  discardReason,
  canOpenExternalIde,
  busy
}) => {
  const { openMenu, launchExternalIde } = useContextMenuStore()
  const { scrollRef, range, onScroll } = useFixedVirtualList({
    itemCount: rows.length,
    itemHeight: VCS_STATUS_ROW_HEIGHT,
    overscan: 10
  })

  const visibleRows = rows.slice(range.startIndex, range.endIndex)
  const selectedSet = useMemo(() => new Set(selectedFiles), [selectedFiles])

  return (
    <div ref={scrollRef} className="scroll-area vcs-list-scroll" onScroll={onScroll}>
      {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
      {visibleRows.map((row) => {
        if (row.kind === 'header') {
          return (
            <div
              key={row.key}
              className={`vcs-group-header vcs-group-header--${row.group} virtual-fixed-row`}
              style={{ height: VCS_STATUS_ROW_HEIGHT }}
            >
              <span className="vcs-group-label ellipsis">{row.label}</span>
              <span className="vcs-group-count">{row.count}</span>
            </div>
          )
        }

        const item = row.item
        const checked = selectedSet.has(item.relPath)
        const badge = getVcsStatusBadge(item.status)
        const displayPath = formatVcsDisplayPath(item)
        const blockReason = getDiscardBlockReason(item)
        const inlineDiscardDisabled = !canDiscard || Boolean(blockReason) || busy
        const inlineDiscardTitle = !canDiscard
          ? discardReason ?? '远端策略已禁用 Discard'
          : blockReason ??
            (item.status === 'untracked'
              ? '安全移入私有 trash/（可 Undo 恢复）'
              : '安全 Discard 并还原此文件（先备份至私有 trash/）')

        return (
          <div
            key={row.key}
            className={`tree-row vcs-status-row virtual-fixed-row ${checked ? 'is-selected' : ''}`}
            style={{ height: VCS_STATUS_ROW_HEIGHT }}
            title={`${displayPath} · ${badge.label}（点击打开内联 Diff）`}
            onClick={() => onOpenDiff(item.relPath)}
            onContextMenu={(e) => {
              e.preventDefault()
              openMenu({
                x: e.clientX,
                y: e.clientY,
                title: displayPath,
                items: [
                  {
                    id: 'vcs-open-ide',
                    label: formatExternalIdeMenuLabel(item.relPath, 1),
                    hint: canOpenExternalIde ? 'L1' : '远端策略禁用',
                    disabled: !canOpenExternalIde,
                    onSelect: () => {
                      if (!canOpenExternalIde) return
                      void launchExternalIde({
                        projectId,
                        relPath: item.relPath,
                        line: 1,
                        column: 1
                      })
                    }
                  },
                  {
                    id: 'vcs-open-diff',
                    label: '打开内联 Diff',
                    onSelect: () => onOpenDiff(item.relPath)
                  },
                  {
                    id: 'vcs-blame',
                    label: '查看单文件历史 / Blame',
                    onSelect: () => onOpenBlame(item.relPath)
                  },
                  {
                    id: 'vcs-discard',
                    label: '安全 Discard',
                    danger: true,
                    dividerBefore: true,
                    disabled: inlineDiscardDisabled,
                    disabledReason: blockReason ?? discardReason ?? undefined,
                    onSelect: () => {
                      if (inlineDiscardDisabled) return
                      onDiscard(item)
                    }
                  }
                ]
              })
            }}
          >
            <input
              type="checkbox"
              checked={checked}
              aria-label={`勾选 ${item.relPath}`}
              onClick={(e) => e.stopPropagation()}
              onChange={() => onToggleSelect(item.relPath)}
            />
            <span className={`vcs-status-pill ${item.status}`} title={badge.label}>
              {badge.code}
            </span>
            <span className="ellipsis vcs-status-path" title={displayPath}>
              {displayPath}
            </span>
            <div className="row-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="ghost vcs-row-action-btn"
                title="打开内联 Diff"
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenDiff(item.relPath)
                }}
              >
                Diff
              </button>
              <button
                type="button"
                className="ghost vcs-row-action-btn"
                title="查看单文件历史与 Blame"
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenBlame(item.relPath)
                }}
              >
                历史
              </button>
              <button
                type="button"
                className="danger vcs-row-action-btn"
                disabled={inlineDiscardDisabled}
                title={inlineDiscardTitle}
                onClick={(e) => {
                  e.stopPropagation()
                  if (inlineDiscardDisabled) return
                  onDiscard(item)
                }}
              >
                Discard
              </button>
            </div>
          </div>
        )
      })}
      {range.paddingBottom > 0 && (
        <div style={{ height: range.paddingBottom }} aria-hidden="true" />
      )}
    </div>
  )
}

interface VirtualizedCommitLogProps {
  logItems: VcsCommit[]
  totalLoadedCount: number
  searchQuery: string
  onSearchChange: (q: string) => void
  selectedCommitRev: string | null
  loadingCommitRev: string | null
  commitDiffError: string | null
  commitDiffs: VcsFileDiff[]
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  onInspectCommit: (rev: string) => void
  onRetryInspectCommit: (rev: string) => void
  onOpenCommitFileDiff: (rev: string, diff: VcsFileDiff) => void
}

const VirtualizedCommitLog: React.FC<VirtualizedCommitLogProps> = ({
  logItems,
  totalLoadedCount,
  searchQuery,
  onSearchChange,
  selectedCommitRev,
  loadingCommitRev,
  commitDiffError,
  commitDiffs,
  hasMore,
  loadingMore,
  onLoadMore,
  onInspectCommit,
  onRetryInspectCommit,
  onOpenCommitFileDiff
}) => {
  const searchRef = useRef<HTMLInputElement | null>(null)
  const getItemKey = useCallback((index: number) => logItems[index]?.rev ?? String(index), [logItems])
  const estimateSize = useCallback(
    (index: number) => {
      const item = logItems[index]
      if (!item) return 46
      if (item.rev === selectedCommitRev) {
        if (loadingCommitRev === item.rev || commitDiffError) return 118
        return 88 + Math.max(1, commitDiffs.length) * 28
      }
      return 46
    },
    [logItems, selectedCommitRev, loadingCommitRev, commitDiffError, commitDiffs.length]
  )

  const { scrollRef, range, onScroll, measureElement } = useVariableVirtualList({
    itemCount: logItems.length,
    getItemKey,
    estimateSize,
    overscan: 8,
    gap: VCS_LOG_ROW_GAP
  })

  const visibleLogs = logItems.slice(range.startIndex, range.endIndex)

  const handleCopyRev = (e: React.MouseEvent, rev: string) => {
    e.stopPropagation()
    void navigator.clipboard
      .writeText(rev)
      .then(() => {
        pushToast({ message: `已复制提交哈希：${rev}`, tone: 'success', durationMs: 2000 })
      })
      .catch(() => {
        pushToast({ message: '复制提交哈希失败', tone: 'error', durationMs: 2400 })
      })
  }

  return (
    <div className="vcs-subtab-body">
      <div className="vcs-filter-bar">
        <Search size={12} className="vcs-filter-icon" />
        <input
          ref={searchRef}
          type="text"
          className="vcs-filter-input"
          placeholder="搜索提交信息、作者或 Rev..."
          aria-label="搜索 Commit Log"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (searchQuery) {
                onSearchChange('')
              } else {
                searchRef.current?.blur()
              }
            }
          }}
        />
        {searchQuery && (
          <button
            type="button"
            className="icon-btn icon-btn-sm vcs-filter-clear"
            title="清空搜索"
            aria-label="清空 Commit Log 搜索"
            onClick={() => onSearchChange('')}
          >
            <X size={11} />
          </button>
        )}
      </div>

      {logItems.length === 0 ? (
        <div className="vcs-empty-hint">
          {searchQuery.trim() ? (
            <>
              <span>
                在已加载的 {totalLoadedCount} 条提交中未匹配到「{searchQuery.trim()}」
              </span>
              <div className="vcs-empty-actions">
                <button type="button" className="ghost" onClick={() => onSearchChange('')}>
                  清空筛选
                </button>
                {hasMore && (
                  <button type="button" disabled={loadingMore} onClick={onLoadMore}>
                    {loadingMore ? '加载中...' : '加载更多提交'}
                  </button>
                )}
              </div>
            </>
          ) : (
            <span>暂无提交记录。</span>
          )}
        </div>
      ) : (
        <div ref={scrollRef} className="scroll-area vcs-list-scroll" onScroll={onScroll}>
          {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
          <div className="vcs-log-column" style={{ gap: VCS_LOG_ROW_GAP }}>
            {visibleLogs.map((c) => {
              const isExpanded = selectedCommitRev === c.rev
              const isLoading = isExpanded && loadingCommitRev === c.rev
              const firstLine = c.message.split(/\r?\n/)[0] || '(无提交说明)'
              return (
                <div
                  key={c.rev}
                  ref={measureElement(c.rev)}
                  className={`vcs-commit-card ${isExpanded ? 'is-expanded' : ''}`}
                >
                  <div
                    className="vcs-commit-card-header"
                    onClick={() => onInspectCommit(c.rev)}
                    title="点击展开或收起提交文件改动"
                  >
                    <span className="badge vcs-rev-badge">{c.shortRev}</span>
                    <strong className="ellipsis vcs-commit-summary">{firstLine}</strong>
                    <span className="vcs-commit-meta">
                      {c.author} · {c.date.slice(0, 10)}
                    </span>
                  </div>

                  {isExpanded && (
                    <div className="vcs-commit-card-detail">
                      <div className="vcs-commit-full-msg-row">
                        <pre className="vcs-commit-full-msg">{c.message || '(无提交说明)'}</pre>
                        <button
                          type="button"
                          className="ghost vcs-copy-rev-btn"
                          title={`复制完整 Rev：${c.rev}`}
                          onClick={(e) => handleCopyRev(e, c.rev)}
                        >
                          <Copy size={11} />
                          复制 Rev
                        </button>
                      </div>

                      {isLoading ? (
                        <div className="vcs-commit-state-row">
                          <Loader2 size={12} className="spin" />
                          <span>正在加载此提交的文件改动...</span>
                        </div>
                      ) : commitDiffError ? (
                        <div className="vcs-commit-state-row vcs-commit-state-row--error">
                          <AlertTriangle size={12} />
                          <span className="ellipsis">加载改动失败：{commitDiffError}</span>
                          <button
                            type="button"
                            className="ghost"
                            onClick={() => onRetryInspectCommit(c.rev)}
                          >
                            重试
                          </button>
                        </div>
                      ) : commitDiffs.length === 0 ? (
                        <div className="vcs-commit-state-row">无文件改动记录</div>
                      ) : (
                        <div className="vcs-commit-diff-list">
                          {commitDiffs.map((d) => {
                            const badge = getVcsStatusBadge(d.status)
                            return (
                              <div
                                key={d.relPath}
                                className="tree-row vcs-commit-diff-row"
                                title={`点击打开 ${d.relPath} 在 ${c.shortRev} 的只读内联 Diff`}
                                onClick={() => onOpenCommitFileDiff(c.rev, d)}
                              >
                                <span className={`vcs-status-pill ${d.status}`} title={badge.label}>
                                  {badge.code}
                                </span>
                                <span className="ellipsis vcs-status-path">{d.relPath}</span>
                                <span className="vcs-commit-open-link">内联 Diff →</span>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
          {range.paddingBottom > 0 && (
            <div style={{ height: range.paddingBottom }} aria-hidden="true" />
          )}

          {hasMore && (
            <div className="vcs-load-more-row">
              <button type="button" disabled={loadingMore} onClick={onLoadMore}>
                {loadingMore ? (
                  <>
                    <Loader2 size={12} className="spin" />
                    正在加载更多提交...
                  </>
                ) : (
                  `加载更多提交（已加载 ${totalLoadedCount} 条）`
                )}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

interface VirtualizedBlameViewProps {
  projectId: string
  relPath: string
  blame: VcsBlameLine[]
  canOpenExternalIde: boolean
  onJumpToCommit: (blameRev: string) => void
}

const VirtualizedBlameView: React.FC<VirtualizedBlameViewProps> = ({
  projectId,
  relPath,
  blame,
  canOpenExternalIde,
  onJumpToCommit
}) => {
  const { openMenu, launchExternalIde } = useContextMenuStore()
  const { scrollRef, range, onScroll } = useFixedVirtualList({
    itemCount: blame.length,
    itemHeight: VCS_BLAME_ROW_HEIGHT,
    overscan: 16
  })

  const visibleBlame = blame.slice(range.startIndex, range.endIndex)

  return (
    <div ref={scrollRef} className="scroll-area vcs-blame-scroll" onScroll={onScroll}>
      <div className="vcs-blame-inner">
        {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
        {visibleBlame.map((b) => {
          const accentColor = getBlameCommitAccentColor(b.rev)
          return (
            <div
              key={b.lineNumber}
              className="vcs-blame-row"
              style={{ height: VCS_BLAME_ROW_HEIGHT, lineHeight: `${VCS_BLAME_ROW_HEIGHT}px` }}
              onContextMenu={(e) => {
                e.preventDefault()
                openMenu({
                  x: e.clientX,
                  y: e.clientY,
                  title: `${relPath}:${b.lineNumber}`,
                  items: [
                    {
                      id: 'blame-open-ide',
                      label: formatExternalIdeMenuLabel(relPath, b.lineNumber),
                      hint: canOpenExternalIde ? `L${b.lineNumber}` : '远端策略禁用',
                      disabled: !canOpenExternalIde,
                      onSelect: () => {
                        if (!canOpenExternalIde) return
                        void launchExternalIde({
                          projectId,
                          relPath,
                          line: b.lineNumber,
                          column: 1
                        })
                      }
                    },
                    {
                      id: 'blame-jump-commit',
                      label: `在 Commit Log 中查看 ${b.rev}`,
                      onSelect: () => onJumpToCommit(b.rev)
                    }
                  ]
                })
              }}
              title={`右键在外部 IDE 定位到 ${relPath}:${b.lineNumber}`}
            >
              <div className="vcs-blame-meta-sticky">
                <span
                  className="vcs-blame-commit-bar"
                  style={{ backgroundColor: accentColor }}
                  aria-hidden="true"
                />
                <span className="vcs-blame-lineno">{b.lineNumber}</span>
                <button
                  type="button"
                  className="vcs-blame-rev-btn"
                  title={`跳转到 Commit Log 查看提交 ${b.rev}`}
                  onClick={() => onJumpToCommit(b.rev)}
                >
                  {b.rev}
                </button>
                <span className="ellipsis vcs-blame-author" title={b.author}>
                  {b.author}
                </span>
                <span className="vcs-blame-date">{b.date}</span>
              </div>
              <span className="vcs-blame-code">{b.content}</span>
            </div>
          )
        })}
        {range.paddingBottom > 0 && (
          <div style={{ height: range.paddingBottom }} aria-hidden="true" />
        )}
      </div>
    </div>
  )
}

export const VcsPanel: React.FC<VcsPanelProps> = ({ projectId }) => {
  const { activeSessionId, sessions } = useWorkspaceStore()
  const caps = useRemoteCapabilities()
  const projectScopedSessionId =
    sessions.find((s) => s.id === activeSessionId && s.projectId === projectId)?.id ?? null
  const {
    byProject,
    refreshVcs,
    loadMoreVcsLog,
    openDiffTab,
    openCommitFileDiffTab,
    loadFileHistoryAndBlame,
    setLastDiscardBackups
  } = useWorkbenchStore()

  const state = byProject[projectId]
  const [subTab, setSubTab] = useState<'status' | 'log' | 'history'>('status')
  const [selectedFiles, setSelectedFiles] = useState<string[]>([])
  const [statusFilter, setStatusFilter] = useState('')
  const [logSearch, setLogSearch] = useState('')
  const [commitMessage, setCommitMessage] = useState('')
  const [selectedCommitRev, setSelectedCommitRev] = useState<string | null>(null)
  const [loadingCommitRev, setLoadingCommitRev] = useState<string | null>(null)
  const [commitDiffError, setCommitDiffError] = useState<string | null>(null)
  const [commitDiffs, setCommitDiffs] = useState<VcsFileDiff[]>([])
  const [openingHistoryCommitRev, setOpeningHistoryCommitRev] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingMoreLog, setLoadingMoreLog] = useState(false)
  const [undoBarDismissed, setUndoBarDismissed] = useState(false)
  const commitInspectSeqRef = useRef(0)
  const statusFilterInputRef = useRef<HTMLInputElement | null>(null)

  const runRefreshVcs = useCallback(async () => {
    setRefreshing(true)
    try {
      await refreshVcs(projectId)
    } finally {
      setRefreshing(false)
    }
  }, [projectId, refreshVcs])

  useEffect(() => {
    void runRefreshVcs()
  }, [runRefreshVcs])

  useEffect(() => {
    if (state?.vcsFileHistory) {
      setSubTab('history')
    }
  }, [state?.vcsFileHistory])

  const vcsKind: VcsKind = state?.vcsKind ?? 'none'
  const statusItems = state?.vcsStatus ?? []
  const logItems = state?.vcsLog ?? []
  const vcsLogHasMore = state?.vcsLogHasMore ?? false
  const vcsError = state?.vcsError ?? null
  const fileHistory = state?.vcsFileHistory ?? null
  const lastDiscardBackups = state?.lastDiscardBackups ?? []

  // Keep selectedFiles aligned with live statusItems
  useEffect(() => {
    const valid = new Set(statusItems.map((i) => i.relPath))
    setSelectedFiles((prev) => {
      const next = prev.filter((p) => valid.has(p))
      return next.length === prev.length ? prev : next
    })
  }, [statusItems])

  // Re-surface persistent Undo bar whenever a fresh restorable backup list arrives
  useEffect(() => {
    if (hasRestorableDiscardBackups(lastDiscardBackups)) {
      setUndoBarDismissed(false)
    }
  }, [lastDiscardBackups])

  const displayStatusRows = useMemo(
    () => buildVcsStatusRows(statusItems, vcsKind, statusFilter),
    [statusItems, vcsKind, statusFilter]
  )

  const filteredLogItems = useMemo(
    () => filterVcsCommits(logItems, logSearch),
    [logItems, logSearch]
  )

  const selectedPartition = useMemo(
    () => partitionDiscardTargets(selectedFiles, statusItems),
    [selectedFiles, statusItems]
  )

  const commitDisabledReason = useMemo(
    () =>
      getCommitSubmitDisabledReason({
        canCommitVcs: caps.canCommitVcs,
        commitVcsReason: caps.commitVcsReason,
        busy,
        hasStatusItems: statusItems.length > 0,
        selectedCount: selectedFiles.length,
        message: commitMessage
      }),
    [caps.canCommitVcs, caps.commitVcsReason, busy, statusItems.length, selectedFiles.length, commitMessage]
  )

  const batchDiscardBlockedReason = useMemo(() => {
    if (!caps.canDiscardOrRevert) {
      return caps.discardReason ?? '远端策略已禁用 Discard'
    }
    if (selectedPartition.blocked.length > 0) {
      const first = selectedPartition.blocked[0]
      return `所选包含受保护项（${first.item.relPath}）：${first.reason}`
    }
    return null
  }, [caps.canDiscardOrRevert, caps.discardReason, selectedPartition.blocked])

  const toggleSelect = (relPath: string) => {
    setSelectedFiles((prev) =>
      prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]
    )
  }

  const handleCommit = async () => {
    if (commitDisabledReason || !caps.canCommitVcs) return
    setBusy(true)
    setError(null)
    try {
      const rev = await transport.vcsCommit(projectId, selectedFiles, commitMessage.trim())
      setCommitMessage('')
      setSelectedFiles([])
      setFeedback(
        vcsKind === 'svn' ? `SVN 提交至仓库成功：${rev}` : `提交成功：${rev}`
      )
      await runRefreshVcs()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const requestSafeDiscard = async (targets: VcsFileStatus[]) => {
    if (!caps.canDiscardOrRevert || targets.length === 0 || busy) return
    const blocked = targets
      .map((item) => ({ item, reason: getDiscardBlockReason(item) }))
      .filter((entry): entry is { item: VcsFileStatus; reason: string } => Boolean(entry.reason))
    if (blocked.length > 0) {
      setError(`${blocked[0].item.relPath}：${blocked[0].reason}`)
      return
    }

    const copy = buildDiscardConfirmCopy(targets, vcsKind)
    const confirmed = await confirmAction({
      title: copy.title,
      message: copy.message,
      details: copy.details,
      confirmLabel: copy.confirmLabel,
      cancelLabel: '取消',
      tone: 'danger'
    })
    if (!confirmed) return

    const relPaths = targets.map((t) => t.relPath)
    setBusy(true)
    setError(null)
    try {
      const backups = await transport.vcsRevertFiles(projectId, relPaths, projectScopedSessionId)
      setLastDiscardBackups(projectId, backups)
      setUndoBarDismissed(false)
      if (backups.some((b) => b.rollbackError)) {
        setFeedback('部分文件未能自动还原，请点击下方持久 Undo 条恢复')
        throw new Error(backups.find((b) => b.rollbackError)?.rollbackError)
      }
      setSelectedFiles((prev) => prev.filter((p) => !relPaths.includes(p)))
      setFeedback(`已安全回撤 ${backups.length} 个文件（原内容已备份至私有 trash/）`)
      await runRefreshVcs()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      await runRefreshVcs()
    } finally {
      setBusy(false)
    }
  }

  const handleUndoDiscard = async () => {
    if (!hasRestorableDiscardBackups(lastDiscardBackups) || busy) return
    setBusy(true)
    setError(null)
    try {
      const remaining = [...lastDiscardBackups]
      for (const b of lastDiscardBackups) {
        if (!b.trashPath) throw new Error(`缺少备份，无法恢复：${b.relPath}`)
        await transport.vcsRestoreTrash(projectId, b.relPath, b.trashPath)
        remaining.shift()
        setLastDiscardBackups(projectId, [...remaining])
      }
      setFeedback('已从私有 trash/ 还原最近回撤的文件')
      await runRefreshVcs()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      await runRefreshVcs()
    } finally {
      setBusy(false)
    }
  }

  const loadCommitDiffs = useCallback(
    async (rev: string) => {
      const seq = ++commitInspectSeqRef.current
      setSelectedCommitRev(rev)
      setLoadingCommitRev(rev)
      setCommitDiffError(null)
      setCommitDiffs([])
      try {
        const diffs = await transport.getVcsCommitDiff(projectId, rev)
        if (commitInspectSeqRef.current !== seq) return
        setCommitDiffs(diffs)
      } catch (err) {
        if (commitInspectSeqRef.current !== seq) return
        setCommitDiffError(err instanceof Error ? err.message : String(err))
      } finally {
        if (commitInspectSeqRef.current === seq) {
          setLoadingCommitRev(null)
        }
      }
    },
    [projectId]
  )

  const handleInspectCommit = (rev: string) => {
    if (selectedCommitRev === rev) {
      commitInspectSeqRef.current++
      setSelectedCommitRev(null)
      setLoadingCommitRev(null)
      setCommitDiffError(null)
      setCommitDiffs([])
      return
    }
    void loadCommitDiffs(rev)
  }

  const handleLoadMoreLog = async () => {
    if (loadingMoreLog) return
    setLoadingMoreLog(true)
    try {
      const added = await loadMoreVcsLog(projectId, 100)
      if (added === 0) {
        pushToast({ message: '已到达最早提交记录', tone: 'info', durationMs: 2200 })
      }
    } catch (err) {
      pushToast({
        message: `加载更多提交失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    } finally {
      setLoadingMoreLog(false)
    }
  }

  const handleOpenFileHistoryCommit = async (commit: VcsCommit) => {
    if (!fileHistory || openingHistoryCommitRev) return
    setOpeningHistoryCommitRev(commit.rev)
    try {
      const diffs = await transport.getVcsCommitDiff(projectId, commit.rev)
      const targetNorm = fileHistory.relPath.replace(/\\/g, '/')
      const targetName = targetNorm.split('/').pop() ?? targetNorm
      const matched =
        diffs.find((d) => d.relPath.replace(/\\/g, '/') === targetNorm) ??
        diffs.find((d) => d.relPath.replace(/\\/g, '/').endsWith(`/${targetName}`)) ??
        (diffs.length === 1 ? diffs[0] : undefined)

      if (!matched) {
        pushToast({
          message: `在提交 ${commit.shortRev} 中未找到 ${fileHistory.relPath} 的文件内容差异`,
          tone: 'warn',
          durationMs: 2800
        })
        return
      }
      openCommitFileDiffTab(projectId, commit.rev, matched)
    } catch (err) {
      pushToast({
        message: `打开历史提交 Diff 失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    } finally {
      setOpeningHistoryCommitRev(null)
    }
  }

  const handleJumpFromBlameToCommit = (blameRev: string) => {
    const matched = findMatchingCommitForBlame(logItems, blameRev)
    setSubTab('log')
    if (matched) {
      setLogSearch(matched.shortRev)
      void loadCommitDiffs(matched.rev)
    } else {
      setLogSearch(blameRev)
      pushToast({
        message: `当前已加载的 Commit Log 中暂未包含 ${blameRev}，可点击「加载更多提交」继续检索`,
        tone: 'info',
        durationMs: 3200
      })
    }
  }

  const restorableBackupCount = lastDiscardBackups.filter((b) => Boolean(b.trashPath)).length
  const showPersistentUndoBar =
    hasRestorableDiscardBackups(lastDiscardBackups) && !undoBarDismissed

  if (vcsKind === 'none') {
    return (
      <div className="vcs-empty-repo">
        <span>
          当前项目未检测到 <code>.git</code> 或 <code>.svn</code> 仓库。
        </span>
        <div>
          <button type="button" disabled={refreshing} onClick={() => void runRefreshVcs()}>
            <RefreshCw size={12} className={refreshing ? 'spin' : undefined} />
            重新检测
          </button>
        </div>
      </div>
    )
  }

  const allSelected = statusItems.length > 0 && selectedFiles.length === statusItems.length

  return (
    <div className="vcs-panel-root">
      {/* VCS Header (responsive wrapping for 300px RIGHT_MIN_WIDTH) */}
      <div className="vcs-header">
        <div className="vcs-header-tabs">
          <span className={`badge ${vcsKind}`}>{vcsKind.toUpperCase()}</span>
          <div className="mode-lock vcs-mode-tabs">
            <button
              type="button"
              className={subTab === 'status' ? 'active' : ''}
              onClick={() => setSubTab('status')}
            >
              改动 ({statusItems.length})
            </button>
            <button
              type="button"
              className={subTab === 'log' ? 'active' : ''}
              onClick={() => setSubTab('log')}
            >
              Log ({logItems.length})
            </button>
            <button
              type="button"
              className={subTab === 'history' ? 'active' : ''}
              onClick={() => setSubTab('history')}
            >
              历史/Blame
            </button>
          </div>
        </div>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          title="刷新 VCS 状态与日志"
          aria-label="刷新 VCS 状态与日志"
          disabled={refreshing}
          onClick={() => void runRefreshVcs()}
        >
          <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
        </button>
      </div>

      {caps.isRemote && !caps.canDiscardOrRevert && (
        <div className="remote-policy-notice">
          <span>
            远端只读保护：主机安全策略已禁用 Discard 回撤与 VCS 提交（仍可查看完整状态、内联 Diff、Commit Log 与 Blame）。
          </span>
        </div>
      )}

      {/* Persistent Undo Bar decoupled from transient feedback */}
      {showPersistentUndoBar && (
        <div className="vcs-undo-banner" role="status">
          <span className="ellipsis">
            已备份 {restorableBackupCount} 个最近 Discard 文件至私有 <code>trash/</code>，可随时一键还原
          </span>
          <div className="vcs-banner-actions">
            <button
              type="button"
              className="primary vcs-undo-btn"
              disabled={busy}
              onClick={() => void handleUndoDiscard()}
            >
              <Undo2 size={12} />
              Undo 还原
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="关闭此 Undo 提示条"
              aria-label="关闭 Undo 提示条"
              onClick={() => setUndoBarDismissed(true)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div className="vcs-feedback-banner" role="status">
          <span className="ellipsis">{feedback}</span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="关闭提示"
            aria-label="关闭成功提示"
            onClick={() => setFeedback(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {(error || vcsError) && (
        <div className="vcs-error-banner" role="alert">
          <span className="ellipsis">{error || `VCS 查询失败：${vcsError}`}</span>
          {error && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="关闭错误提示"
              aria-label="关闭错误提示"
              onClick={() => setError(null)}
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* Subtab 1: Status & Commit & Safe Discard */}
      {subTab === 'status' && (
        <div className="vcs-subtab-body">
          {!vcsError && (statusItems.length > 0 || statusFilter.length > 0) && (
            <div className="vcs-filter-bar">
              <Search size={12} className="vcs-filter-icon" />
              <input
                ref={statusFilterInputRef}
                type="text"
                className="vcs-filter-input"
                placeholder="过滤改动文件路径..."
                aria-label="过滤 VCS 改动文件"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    if (statusFilter) {
                      setStatusFilter('')
                    } else {
                      statusFilterInputRef.current?.blur()
                    }
                  }
                }}
              />
              {statusFilter && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm vcs-filter-clear"
                  title="清空过滤"
                  aria-label="清空改动过滤"
                  onClick={() => setStatusFilter('')}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          )}

          {vcsError ? (
            <div className="vcs-empty-hint vcs-empty-hint--error">
              <span>无法获取仓库状态，请检查 Git / SVN 配置或路径（{vcsError}）。</span>
            </div>
          ) : statusItems.length === 0 ? (
            <div className="vcs-empty-hint">
              <span>工作区干净，暂无未提交改动。</span>
            </div>
          ) : displayStatusRows.length === 0 ? (
            <div className="vcs-empty-hint">
              <span>未找到匹配「{statusFilter.trim()}」的改动文件</span>
              <button type="button" className="ghost" onClick={() => setStatusFilter('')}>
                清空过滤
              </button>
            </div>
          ) : (
            <VirtualizedStatusList
              projectId={projectId}
              rows={displayStatusRows}
              selectedFiles={selectedFiles}
              onToggleSelect={toggleSelect}
              onOpenDiff={(relPath) =>
                void openDiffTab(projectId, relPath, {
                  sessionId: projectScopedSessionId,
                  source: 'vcs'
                })
              }
              onOpenBlame={(relPath) => void loadFileHistoryAndBlame(projectId, relPath)}
              onDiscard={(item) => void requestSafeDiscard([item])}
              canDiscard={caps.canDiscardOrRevert}
              discardReason={caps.discardReason}
              canOpenExternalIde={caps.canOpenExternalIde}
              busy={busy}
            />
          )}

          <div className="vcs-commit-box">
            <textarea
              rows={2}
              className="vcs-commit-textarea"
              disabled={statusItems.length === 0 || busy || !caps.canCommitVcs}
              placeholder={
                vcsKind === 'svn'
                  ? '输入 SVN 提交说明（将直接提交至远程仓库，Ctrl+Enter 提交）...'
                  : '输入 Commit Message（Ctrl+Enter 快捷提交）...'
              }
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault()
                  void handleCommit()
                }
              }}
            />
            <div className="vcs-commit-actions">
              <div className="vcs-commit-actions-left">
                <button
                  type="button"
                  disabled={statusItems.length === 0 || busy}
                  onClick={() =>
                    setSelectedFiles(allSelected ? [] : statusItems.map((i) => i.relPath))
                  }
                >
                  {allSelected ? '取消全选' : '全选改动'}
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={
                    selectedFiles.length === 0 ||
                    busy ||
                    !caps.canDiscardOrRevert ||
                    selectedPartition.blocked.length > 0
                  }
                  title={
                    batchDiscardBlockedReason ??
                    (selectedFiles.length === 0
                      ? '请先勾选需要安全 Discard 的文件'
                      : `安全 Discard 所选 ${selectedFiles.length} 个文件（先备份至私有 trash/）`)
                  }
                  onClick={() => {
                    if (!caps.canDiscardOrRevert || selectedPartition.blocked.length > 0) return
                    void requestSafeDiscard(selectedPartition.discardable)
                  }}
                >
                  安全 Discard ({selectedFiles.length})
                </button>
              </div>
              <button
                type="button"
                className="primary vcs-commit-submit-btn"
                disabled={Boolean(commitDisabledReason)}
                title={
                  commitDisabledReason ??
                  (vcsKind === 'svn'
                    ? `将所选 ${selectedFiles.length} 个文件直接提交至 SVN 仓库 (Ctrl+Enter)`
                    : `提交所选 ${selectedFiles.length} 个文件 (Ctrl+Enter)`)
                }
                onClick={() => void handleCommit()}
              >
                {vcsKind === 'svn'
                  ? `SVN 提交至仓库 (${selectedFiles.length})`
                  : `提交 (${selectedFiles.length})`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Subtab 2: Virtualized Commit Log & Single Commit File Diffs */}
      {subTab === 'log' && (
        <VirtualizedCommitLog
          logItems={filteredLogItems}
          totalLoadedCount={logItems.length}
          searchQuery={logSearch}
          onSearchChange={setLogSearch}
          selectedCommitRev={selectedCommitRev}
          loadingCommitRev={loadingCommitRev}
          commitDiffError={commitDiffError}
          commitDiffs={commitDiffs}
          hasMore={vcsLogHasMore}
          loadingMore={loadingMoreLog}
          onLoadMore={() => void handleLoadMoreLog()}
          onInspectCommit={handleInspectCommit}
          onRetryInspectCommit={(rev) => void loadCommitDiffs(rev)}
          onOpenCommitFileDiff={(rev, diff) => openCommitFileDiffTab(projectId, rev, diff)}
        />
      )}

      {/* Subtab 3: Single File History & Virtualized Blame */}
      {subTab === 'history' && (
        <div className="vcs-history-pane">
          {!fileHistory ? (
            <div className="vcs-empty-hint">
              <History size={18} />
              <span>
                在文件树或改动列表中点击任意文件的「历史 / Blame」即可查看该文件的提交时间线与逐行追溯。
              </span>
            </div>
          ) : (
            <>
              <div className="vcs-history-commits-section">
                <div className="section-title vcs-section-bar">
                  <span className="ellipsis" title={fileHistory.relPath}>
                    文件历史：{fileHistory.relPath}
                  </span>
                  <span className="vcs-section-count">{fileHistory.commits.length} 条</span>
                </div>
                <div className="vcs-history-commits-list">
                  {fileHistory.commits.length === 0 ? (
                    <div className="vcs-commit-state-row">暂无该文件的提交记录</div>
                  ) : (
                    fileHistory.commits.map((c) => {
                      const isOpening = openingHistoryCommitRev === c.rev
                      return (
                        <div
                          key={c.rev}
                          className="tree-row vcs-history-commit-row"
                          title={`点击打开 ${fileHistory.relPath} 在提交 ${c.shortRev} 的只读内联 Diff`}
                          onClick={() => void handleOpenFileHistoryCommit(c)}
                        >
                          <span className="badge vcs-rev-badge">{c.shortRev}</span>
                          <span className="ellipsis vcs-history-commit-msg">{c.message}</span>
                          <span className="vcs-commit-meta">
                            {isOpening ? (
                              <Loader2 size={11} className="spin" />
                            ) : (
                              <>
                                {c.author} · {c.date.slice(0, 10)}
                              </>
                            )}
                          </span>
                          <span className="vcs-history-open-icon" aria-hidden="true">
                            <FileDiff size={12} />
                          </span>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>

              <div className="vcs-blame-section">
                <div className="section-title vcs-section-bar">
                  <span>Blame 逐行追溯（点击 Rev 跳至 Commit Log）</span>
                  <span className="vcs-section-count">{fileHistory.blame.length} 行</span>
                </div>
                <VirtualizedBlameView
                  key={fileHistory.relPath}
                  projectId={projectId}
                  relPath={fileHistory.relPath}
                  blame={fileHistory.blame}
                  canOpenExternalIde={caps.canOpenExternalIde}
                  onJumpToCommit={handleJumpFromBlameToCommit}
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
