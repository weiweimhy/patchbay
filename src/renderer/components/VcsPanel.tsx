import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Copy,
  FileDiff,
  GitBranch,
  History,
  Loader2,
  Lock,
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
import { copyToClipboard } from '../utils/clipboard'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import {
  buildDiscardConfirmCopy,
  buildExpandAllChangesConfirmCopy,
  buildPaginatedVcsStatusRows,
  countTestFiles,
  filterVcsCommits,
  findExactCommitDiffForPath,
  findMatchingCommitForBlame,
  findUntrackedSelectedForSvn,
  formatVcsDisplayPath,
  getBlameCommitAccentColor,
  getCommitSubmitDisabledReason,
  getDiscardBlockReason,
  getHiddenSelectedVcsPaths,
  getVcsStatusBadge,
  hasRestorableDiscardBackups,
  isTestFilePath,
  isUncommittedBlameRev,
  partitionDiscardTargets,
  removeHiddenSelectedVcsPaths,
  runUndoDiscardBackups,
  stepChangeListLimit,
  toggleSelectVcsPaths,
  VCS_CHANGE_LIST_PAGE_SIZE,
  type VcsStatusDisplayRow,
  type VcsStatusGroupKey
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
  onToggleGroupSelect: (groupPaths: string[]) => void
  onOpenDiff: (relPath: string) => void
  onOpenBlame: (relPath: string) => void
  onDiscard: (item: VcsFileStatus) => void
  canDiscard: boolean
  discardReason: string | null
  canOpenExternalIde: boolean
  busy: boolean
  totalFilteredCount: number
  visibleItemCount: number
  remainingItemCount: number
  hasMoreItems: boolean
  onShowMoreItems: () => void
  onExpandAllItems: () => void
}

const VirtualizedStatusList: React.FC<VirtualizedStatusListProps> = ({
  projectId,
  rows,
  selectedFiles,
  onToggleSelect,
  onToggleGroupSelect,
  onOpenDiff,
  onOpenBlame,
  onDiscard,
  canDiscard,
  discardReason,
  canOpenExternalIde,
  busy,
  totalFilteredCount,
  visibleItemCount,
  remainingItemCount,
  hasMoreItems,
  onShowMoreItems,
  onExpandAllItems
}) => {
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)
  const { scrollRef, range, onScroll } = useFixedVirtualList({
    itemCount: rows.length,
    itemHeight: VCS_STATUS_ROW_HEIGHT,
    overscan: 10
  })

  const visibleRows = rows.slice(range.startIndex, range.endIndex)
  const selectedSet = useMemo(() => new Set(selectedFiles), [selectedFiles])

  const groupPathsMap = useMemo(() => {
    const map: Record<VcsStatusGroupKey, string[]> = {
      staged: [],
      unstaged: [],
      untracked: []
    }
    for (const row of rows) {
      if (row.kind === 'item' && row.group !== 'all') {
        map[row.group].push(row.item.relPath)
      }
    }
    return map
  }, [rows])

  return (
    <div ref={scrollRef} className="scroll-area vcs-list-scroll" onScroll={onScroll}>
      {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
      {visibleRows.map((row) => {
        if (row.kind === 'header') {
          const groupPaths = groupPathsMap[row.group]
          const allGroupSelected =
            groupPaths.length > 0 && groupPaths.every((p) => selectedSet.has(p))
          return (
            <div
              key={row.key}
              className={`vcs-group-header vcs-group-header--${row.group} virtual-fixed-row`}
              style={{ height: VCS_STATUS_ROW_HEIGHT }}
            >
              <span className="vcs-group-label ellipsis">{row.label}</span>
              <div className="vcs-group-header-right">
                <button
                  type="button"
                  className="ghost vcs-group-select-btn"
                  disabled={busy || groupPaths.length === 0}
                  title={allGroupSelected ? `取消勾选「${row.label}」全部文件` : `勾选「${row.label}」全部文件`}
                  onClick={() => onToggleGroupSelect(groupPaths)}
                >
                  {allGroupSelected ? '取消本组' : '全选本组'}
                </button>
                <span className="vcs-group-count">{row.count}</span>
              </div>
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
            role="button"
            tabIndex={0}
            className={`tree-row vcs-status-row virtual-fixed-row ${checked ? 'is-selected' : ''}`}
            style={{ height: VCS_STATUS_ROW_HEIGHT }}
            title={`${displayPath} · ${badge.label}${blockReason ? ` · ${blockReason}` : ''}（点击或按 Enter 打开内联 Diff）`}
            onClick={() => onOpenDiff(item.relPath)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onOpenDiff(item.relPath)
              }
            }}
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
                    id: 'vcs-copy-path',
                    label: '复制相对路径',
                    onSelect: () => {
                      void copyToClipboard(item.relPath).then((ok) => {
                        pushToast({
                          message: ok ? `已复制路径：${item.relPath}` : '复制路径失败',
                          tone: ok ? 'success' : 'error',
                          durationMs: 2000
                        })
                      })
                    }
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
            {blockReason && (
              <span
                className="vcs-protected-icon"
                title={blockReason}
                aria-label="受保护项，自动跳过批量 Discard"
              >
                <Lock size={11} />
              </span>
            )}
            <div className="row-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="ghost vcs-row-action-btn"
                tabIndex={-1}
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
                tabIndex={-1}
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
                tabIndex={-1}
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
      {hasMoreItems && (
        <div className="vcs-pagination-bar" role="region" aria-label="变更文件分页控制">
          <span className="vcs-pagination-meta">
            已显示 {visibleItemCount} / {totalFilteredCount} 项
          </span>
          <div className="vcs-pagination-actions">
            <button type="button" onClick={onShowMoreItems}>
              显示更多（剩余 {remainingItemCount} 项）
            </button>
            <button type="button" className="ghost" onClick={onExpandAllItems}>
              展开全部
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

interface VirtualizedCommitLogProps {
  projectId: string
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
  canOpenExternalIde: boolean
  onLoadMore: () => void
  onInspectCommit: (rev: string) => void
  onRetryInspectCommit: (rev: string) => void
  onOpenCommitFileDiff: (rev: string, diff: VcsFileDiff) => void
}

const VirtualizedCommitLog: React.FC<VirtualizedCommitLogProps> = ({
  projectId,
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
  canOpenExternalIde,
  onLoadMore,
  onInspectCommit,
  onRetryInspectCommit,
  onOpenCommitFileDiff
}) => {
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const getItemKey = useCallback((index: number) => logItems[index]?.rev ?? String(index), [logItems])
  const estimateSize = useCallback(
    (index: number) => {
      const item = logItems[index]
      if (!item) return 48
      if (item.rev === selectedCommitRev) {
        if (loadingCommitRev === item.rev || commitDiffError) return 122
        return 92 + Math.max(1, commitDiffs.length) * 28
      }
      return 48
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

  const copyRevText = (rev: string) => {
    void copyToClipboard(rev).then((ok) => {
      pushToast({
        message: ok ? `已复制提交哈希：${rev}` : '复制提交哈希失败',
        tone: ok ? 'success' : 'error',
        durationMs: 2000
      })
    })
  }

  const copyCommitMessage = (message: string) => {
    void copyToClipboard(message).then((ok) => {
      pushToast({
        message: ok ? '已复制提交说明' : '复制提交说明失败',
        tone: ok ? 'success' : 'error',
        durationMs: 2000
      })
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
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    className="vcs-commit-card-header"
                    onClick={() => onInspectCommit(c.rev)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onInspectCommit(c.rev)
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      openMenu({
                        x: e.clientX,
                        y: e.clientY,
                        title: `${c.shortRev} · ${c.author}`,
                        items: [
                          {
                            id: 'commit-toggle',
                            label: isExpanded ? '收起文件改动' : '展开查看文件改动',
                            onSelect: () => onInspectCommit(c.rev)
                          },
                          {
                            id: 'commit-copy-rev',
                            label: `复制完整 Rev (${c.shortRev})`,
                            onSelect: () => copyRevText(c.rev)
                          },
                          {
                            id: 'commit-copy-msg',
                            label: '复制完整提交说明',
                            onSelect: () => copyCommitMessage(c.message || '(无提交说明)')
                          }
                        ]
                      })
                    }}
                    title={`${c.shortRev} · ${c.author} · ${c.date}\n${firstLine}（点击或右键操作）`}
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
                          onClick={(e) => {
                            e.stopPropagation()
                            copyRevText(c.rev)
                          }}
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
                                role="button"
                                tabIndex={0}
                                className="tree-row vcs-commit-diff-row"
                                title={`点击打开 ${d.relPath} 在 ${c.shortRev} 的只读内联 Diff`}
                                onClick={() => onOpenCommitFileDiff(c.rev, d)}
                                onKeyDown={(e) => {
                                  if (e.target !== e.currentTarget) return
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    onOpenCommitFileDiff(c.rev, d)
                                  }
                                }}
                                onContextMenu={(e) => {
                                  e.preventDefault()
                                  openMenu({
                                    x: e.clientX,
                                    y: e.clientY,
                                    title: `${c.shortRev} · ${d.relPath}`,
                                    items: [
                                      {
                                        id: 'commit-diff-open',
                                        label: '打开只读内联 Diff',
                                        onSelect: () => onOpenCommitFileDiff(c.rev, d)
                                      },
                                      {
                                        id: 'commit-diff-ide',
                                        label: formatExternalIdeMenuLabel(d.relPath, 1),
                                        hint: canOpenExternalIde ? 'L1' : '远端策略禁用',
                                        disabled: !canOpenExternalIde,
                                        onSelect: () => {
                                          if (!canOpenExternalIde) return
                                          void launchExternalIde({
                                            projectId,
                                            relPath: d.relPath,
                                            line: 1,
                                            column: 1
                                          })
                                        }
                                      },
                                      {
                                        id: 'commit-diff-copy-path',
                                        label: '复制相对路径',
                                        dividerBefore: true,
                                        onSelect: () => {
                                          void copyToClipboard(d.relPath).then((ok) => {
                                            pushToast({
                                              message: ok ? `已复制路径：${d.relPath}` : '复制路径失败',
                                              tone: ok ? 'success' : 'error',
                                              durationMs: 2000
                                            })
                                          })
                                        }
                                      }
                                    ]
                                  })
                                }}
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
  onOpenWorkingDiff: (relPath: string) => void
}

const VirtualizedBlameView: React.FC<VirtualizedBlameViewProps> = ({
  projectId,
  relPath,
  blame,
  canOpenExternalIde,
  onJumpToCommit,
  onOpenWorkingDiff
}) => {
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)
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
          const uncommitted = isUncommittedBlameRev(b.rev)
          const accentColor = uncommitted ? 'var(--amber)' : getBlameCommitAccentColor(b.rev)
          const metaTooltip = uncommitted
            ? `L${b.lineNumber} · 本地未提交修改（点击打开工作区内联 Diff）`
            : `L${b.lineNumber} · ${b.rev} · ${b.author} · ${b.date}`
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
                  title: uncommitted
                    ? `${relPath}:${b.lineNumber} · 本地未提交`
                    : `${relPath}:${b.lineNumber} · ${b.author} (${b.date})`,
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
                    ...(uncommitted
                      ? [
                          {
                            id: 'blame-open-working-diff',
                            label: '打开工作区内联 Diff（本地未提交）',
                            onSelect: () => onOpenWorkingDiff(relPath)
                          }
                        ]
                      : [
                          {
                            id: 'blame-jump-commit',
                            label: `在 Commit Log 中查看 ${b.rev}`,
                            onSelect: () => onJumpToCommit(b.rev)
                          },
                          {
                            id: 'blame-copy-rev',
                            label: `复制提交哈希 ${b.rev}`,
                            onSelect: () => {
                              void copyToClipboard(b.rev).then((ok) => {
                                pushToast({
                                  message: ok ? `已复制提交哈希：${b.rev}` : '复制提交哈希失败',
                                  tone: ok ? 'success' : 'error',
                                  durationMs: 2000
                                })
                              })
                            }
                          }
                        ])
                  ]
                })
              }}
              title={`${metaTooltip} · 右键更多操作`}
            >
              <div className="vcs-blame-meta-sticky" title={metaTooltip}>
                <span
                  className="vcs-blame-commit-bar"
                  style={{ backgroundColor: accentColor }}
                  aria-hidden="true"
                />
                <span className="vcs-blame-lineno">{b.lineNumber}</span>
                <button
                  type="button"
                  className={`vcs-blame-rev-btn ${uncommitted ? 'is-uncommitted' : ''}`}
                  title={
                    uncommitted
                      ? '本地未提交修改（点击直接打开工作区内联 Diff）'
                      : `${b.rev} · ${b.author} · ${b.date}（点击跳转到 Commit Log）`
                  }
                  onClick={() =>
                    uncommitted ? onOpenWorkingDiff(relPath) : onJumpToCommit(b.rev)
                  }
                >
                  {uncommitted ? '未提交' : b.rev}
                </button>
                <span className="ellipsis vcs-blame-author" title={b.author}>
                  {uncommitted ? '本地修改' : b.author}
                </span>
                <span className="vcs-blame-date">{uncommitted ? 'Working' : b.date}</span>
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

const EMPTY_STRING_LIST: string[] = []
const EMPTY_COMMIT_DIFF_CACHE: Record<string, VcsFileDiff[]> = {}
const EMPTY_VCS_STATUS: VcsFileStatus[] = []
const EMPTY_VCS_LOG: VcsCommit[] = []
const EMPTY_DISCARD_BACKUPS: never[] = []
const VCS_AUTO_REFRESH_TTL_MS = 15_000
const lastVcsAutoRefreshAtByProject = new Map<string, number>()

export const VcsPanel: React.FC<VcsPanelProps> = ({ projectId }) => {
  const projectScopedSessionId = useWorkspaceStore(
    (s) => s.sessions.find((item) => item.id === s.activeSessionId && item.projectId === projectId)?.id ?? null
  )
  const caps = useRemoteCapabilities()
  const {
    vcsBranch,
    subTab,
    selectedFiles,
    statusFilter,
    logSearch,
    commitMessage,
    selectedCommitRev,
    undoBarDismissed,
    commitDiffCache,
    vcsKind,
    statusItems,
    logItems,
    vcsLogHasMore,
    vcsError,
    fileHistory,
    fileHistoryLoading,
    fileHistoryError,
    fileHistoryTargetPath,
    lastDiscardBackups,
    refreshVcs,
    loadMoreVcsLog,
    openDiffTab,
    openCommitFileDiffTab,
    loadFileHistoryAndBlame,
    setVcsSubTab,
    setVcsSelectedFiles,
    setVcsCommitMessage,
    setVcsStatusFilter,
    setVcsLogSearch,
    setVcsSelectedCommitRev,
    setVcsUndoBarDismissed,
    cacheVcsCommitDiff,
    touchVcsCommitDiffCache,
    setLastDiscardBackups
  } = useWorkbenchStore(
    useShallow((s) => {
      const state = s.byProject[projectId]
      return {
        vcsBranch: state?.vcsBranch ?? null,
        subTab: state?.vcsSubTab ?? ('status' as const),
        selectedFiles: state?.vcsSelectedFiles ?? EMPTY_STRING_LIST,
        statusFilter: state?.vcsStatusFilter ?? '',
        logSearch: state?.vcsLogSearch ?? '',
        commitMessage: state?.vcsCommitMessage ?? '',
        selectedCommitRev: state?.vcsSelectedCommitRev ?? null,
        undoBarDismissed: state?.vcsUndoBarDismissed ?? false,
        commitDiffCache: state?.vcsCommitDiffCache ?? EMPTY_COMMIT_DIFF_CACHE,
        vcsKind: (state?.vcsKind ?? 'none') as VcsKind,
        statusItems: state?.vcsStatus ?? EMPTY_VCS_STATUS,
        logItems: state?.vcsLog ?? EMPTY_VCS_LOG,
        vcsLogHasMore: state?.vcsLogHasMore ?? false,
        vcsError: state?.vcsError ?? null,
        fileHistory: state?.vcsFileHistory ?? null,
        fileHistoryLoading: state?.vcsFileHistoryLoading ?? false,
        fileHistoryError: state?.vcsFileHistoryError ?? null,
        fileHistoryTargetPath: state?.vcsFileHistoryTargetPath ?? null,
        lastDiscardBackups: state?.lastDiscardBackups ?? EMPTY_DISCARD_BACKUPS,
        refreshVcs: s.refreshVcs,
        loadMoreVcsLog: s.loadMoreVcsLog,
        openDiffTab: s.openDiffTab,
        openCommitFileDiffTab: s.openCommitFileDiffTab,
        loadFileHistoryAndBlame: s.loadFileHistoryAndBlame,
        setVcsSubTab: s.setVcsSubTab,
        setVcsSelectedFiles: s.setVcsSelectedFiles,
        setVcsCommitMessage: s.setVcsCommitMessage,
        setVcsStatusFilter: s.setVcsStatusFilter,
        setVcsLogSearch: s.setVcsLogSearch,
        setVcsSelectedCommitRev: s.setVcsSelectedCommitRev,
        setVcsUndoBarDismissed: s.setVcsUndoBarDismissed,
        cacheVcsCommitDiff: s.cacheVcsCommitDiff,
        touchVcsCommitDiffCache: s.touchVcsCommitDiffCache,
        setLastDiscardBackups: s.setLastDiscardBackups
      }
    })
  )

  const [loadingCommitRev, setLoadingCommitRev] = useState<string | null>(null)
  const [commitDiffError, setCommitDiffError] = useState<string | null>(null)
  const [openingHistoryCommitRev, setOpeningHistoryCommitRev] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingMoreLog, setLoadingMoreLog] = useState(false)
  const [hideTestFiles, setHideTestFiles] = useState(false)
  const [statusVisibleLimit, setStatusVisibleLimit] = useState(VCS_CHANGE_LIST_PAGE_SIZE)
  const commitInspectSeqRef = useRef(0)
  const statusFilterInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    setStatusVisibleLimit(VCS_CHANGE_LIST_PAGE_SIZE)
  }, [projectId, statusFilter, hideTestFiles])

  const setSubTab = useCallback(
    (next: 'status' | 'log' | 'history') => setVcsSubTab(projectId, next),
    [projectId, setVcsSubTab]
  )
  const setSelectedFiles = useCallback(
    (next: string[] | ((prev: string[]) => string[])) => setVcsSelectedFiles(projectId, next),
    [projectId, setVcsSelectedFiles]
  )
  const setStatusFilter = useCallback(
    (next: string) => setVcsStatusFilter(projectId, next),
    [projectId, setVcsStatusFilter]
  )
  const setLogSearch = useCallback(
    (next: string) => setVcsLogSearch(projectId, next),
    [projectId, setVcsLogSearch]
  )
  const setCommitMessage = useCallback(
    (next: string) => setVcsCommitMessage(projectId, next),
    [projectId, setVcsCommitMessage]
  )
  const setSelectedCommitRev = useCallback(
    (next: string | null) => setVcsSelectedCommitRev(projectId, next),
    [projectId, setVcsSelectedCommitRev]
  )
  const setUndoBarDismissed = useCallback(
    (next: boolean) => setVcsUndoBarDismissed(projectId, next),
    [projectId, setVcsUndoBarDismissed]
  )

  const mountedRef = useRef(true)
  const writeActionInFlightRef = useRef(false)
  const commitComposingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runRefreshVcs = useCallback(async () => {
    setRefreshing(true)
    try {
      await refreshVcs(projectId)
      lastVcsAutoRefreshAtByProject.set(projectId, Date.now())
    } finally {
      if (mountedRef.current) {
        setRefreshing(false)
      }
    }
  }, [projectId, refreshVcs])

  useEffect(() => {
    const lastRefreshedAt = lastVcsAutoRefreshAtByProject.get(projectId) ?? 0
    const hasLoadedVcsState = Boolean(useWorkbenchStore.getState().byProject[projectId]?.vcsKind)
    if (hasLoadedVcsState && Date.now() - lastRefreshedAt < VCS_AUTO_REFRESH_TTL_MS) {
      return
    }
    void runRefreshVcs()
  }, [projectId, runRefreshVcs])

  const testStatusCount = useMemo(() => countTestFiles(statusItems), [statusItems])
  const paginatedStatus = useMemo(
    () =>
      buildPaginatedVcsStatusRows(
        statusItems,
        vcsKind,
        {
          query: statusFilter,
          predicate: hideTestFiles ? (item) => !isTestFilePath(item.relPath) : undefined
        },
        statusVisibleLimit
      ),
    [statusItems, vcsKind, statusFilter, hideTestFiles, statusVisibleLimit]
  )
  const displayStatusRows = paginatedStatus.rows
  const visibleStatusItems = paginatedStatus.visibleItems
  const visibleStatusPaths = useMemo(
    () => visibleStatusItems.map((item) => item.relPath),
    [visibleStatusItems]
  )

  const handleShowMoreStatus = useCallback(() => {
    setStatusVisibleLimit((prev) => stepChangeListLimit(prev, paginatedStatus.totalFilteredCount))
  }, [paginatedStatus.totalFilteredCount])

  const handleExpandAllStatus = useCallback(() => {
    if (!paginatedStatus.hasMore) return
    const copy = buildExpandAllChangesConfirmCopy(
      paginatedStatus.remainingCount,
      paginatedStatus.totalFilteredCount
    )
    void confirmAction({
      ...copy,
      tone: 'primary'
    }).then((confirmed) => {
      if (confirmed) {
        setStatusVisibleLimit(paginatedStatus.totalFilteredCount)
      }
    })
  }, [paginatedStatus.hasMore, paginatedStatus.remainingCount, paginatedStatus.totalFilteredCount])
  const hiddenSelectedPaths = useMemo(
    () => getHiddenSelectedVcsPaths(selectedFiles, visibleStatusPaths),
    [selectedFiles, visibleStatusPaths]
  )

  const selectedItems = useMemo(() => {
    const selectedSet = new Set(selectedFiles)
    return statusItems.filter((item) => selectedSet.has(item.relPath))
  }, [selectedFiles, statusItems])

  const svnUntrackedSelected = useMemo(
    () => findUntrackedSelectedForSvn(selectedFiles, statusItems, vcsKind),
    [selectedFiles, statusItems, vcsKind]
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
        message: commitMessage,
        vcsKind,
        selectedItems
      }),
    [
      caps.canCommitVcs,
      caps.commitVcsReason,
      busy,
      statusItems.length,
      selectedFiles.length,
      commitMessage,
      vcsKind,
      selectedItems
    ]
  )

  const batchDiscardDisabled =
    selectedPartition.discardable.length === 0 || busy || !caps.canDiscardOrRevert

  const batchDiscardTitle = useMemo(() => {
    if (!caps.canDiscardOrRevert) {
      return caps.discardReason ?? '远端策略已禁用 Discard'
    }
    if (selectedFiles.length === 0) {
      return '请先勾选需要安全 Discard 的文件'
    }
    if (selectedPartition.discardable.length === 0 && selectedPartition.blocked.length > 0) {
      const first = selectedPartition.blocked[0]
      return `所选全部为受保护项（如 ${first.item.relPath}）：${first.reason}`
    }
    if (selectedPartition.blocked.length > 0) {
      return `安全 Discard ${selectedPartition.discardable.length} 个可回撤文件（将自动跳过 ${selectedPartition.blocked.length} 个受保护项，先备份至私有 trash/）`
    }
    return `安全 Discard 所选 ${selectedPartition.discardable.length} 个文件（先备份至私有 trash/）`
  }, [caps.canDiscardOrRevert, caps.discardReason, selectedFiles.length, selectedPartition])

  const toggleSelect = (relPath: string) => {
    setSelectedFiles((prev) =>
      prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]
    )
  }

  const handleToggleGroupSelect = (groupPaths: string[]) => {
    setSelectedFiles((prev) => toggleSelectVcsPaths(prev, groupPaths))
  }

  const handleOpenFileHistory = useCallback(
    (relPath: string) => {
      void loadFileHistoryAndBlame(projectId, relPath).catch((err) => {
        pushToast({
          message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      })
    },
    [projectId, loadFileHistoryAndBlame]
  )

  const handleOpenWorkingDiff = useCallback(
    (relPath: string) => {
      void openDiffTab(projectId, relPath, {
        sessionId: projectScopedSessionId,
        source: 'vcs'
      }).catch((err) => {
        pushToast({
          message: `打开 Diff 失败（${relPath}）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      })
    },
    [openDiffTab, projectId, projectScopedSessionId]
  )

  const handleCommit = async () => {
    if (commitDisabledReason || !caps.canCommitVcs || writeActionInFlightRef.current) return
    const trimmedMessage = commitMessage.trim()
    const filesToCommit = [...selectedFiles]
    writeActionInFlightRef.current = true
    try {
      if (vcsKind === 'svn') {
        const confirmed = await confirmAction({
          title: '确认 SVN 提交至远程仓库',
          message: `即将把所选 ${filesToCommit.length} 个文件直接提交至 SVN 远程仓库（此操作不可撤销，请确认文件与提交说明无误）。`,
          details: [`提交说明：${trimmedMessage}`, ...filesToCommit],
          confirmLabel: '确认提交至仓库',
          cancelLabel: '取消',
          tone: 'primary'
        })
        if (!confirmed || !mountedRef.current) return
      }

      setBusy(true)
      setError(null)
      const rev = await transport.vcsCommit(projectId, filesToCommit, trimmedMessage)
      if (!mountedRef.current) return
      setCommitMessage('')
      setSelectedFiles([])
      setFeedback(vcsKind === 'svn' ? `SVN 提交至仓库成功：${rev}` : `提交成功：${rev}`)
      await runRefreshVcs()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      writeActionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const requestSafeDiscard = async (
    targets: VcsFileStatus[],
    skippedBlocked?: ReadonlyArray<{ item: VcsFileStatus; reason: string }>
  ) => {
    if (!caps.canDiscardOrRevert || targets.length === 0 || busy || writeActionInFlightRef.current) return
    const blocked = targets
      .map((item) => ({ item, reason: getDiscardBlockReason(item) }))
      .filter((entry): entry is { item: VcsFileStatus; reason: string } => Boolean(entry.reason))
    if (blocked.length > 0) {
      setError(`${blocked[0].item.relPath}：${blocked[0].reason}`)
      return
    }

    writeActionInFlightRef.current = true
    try {
      const copy = buildDiscardConfirmCopy(targets, vcsKind, skippedBlocked)
      const confirmed = await confirmAction({
        title: copy.title,
        message: copy.message,
        details: copy.details,
        confirmLabel: copy.confirmLabel,
        cancelLabel: '取消',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return

      const relPaths = targets.map((t) => t.relPath)
      setBusy(true)
      setError(null)
      try {
        const backups = await transport.vcsRevertFiles(projectId, relPaths, projectScopedSessionId)
        setLastDiscardBackups(projectId, backups)
        if (!mountedRef.current) return
        if (backups.some((b) => b.rollbackError)) {
          setFeedback('部分文件未能自动还原，请点击下方持久 Undo 条恢复')
          throw new Error(backups.find((b) => b.rollbackError)?.rollbackError)
        }
        setSelectedFiles((prev) => prev.filter((p) => !relPaths.includes(p)))
        const skipSuffix =
          skippedBlocked && skippedBlocked.length > 0
            ? `，已跳过 ${skippedBlocked.length} 个受保护项`
            : ''
        setFeedback(`已安全回撤 ${backups.length} 个文件（原内容已备份至私有 trash/${skipSuffix}）`)
        await runRefreshVcs()
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err))
        }
        await runRefreshVcs()
      }
    } finally {
      writeActionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleUndoDiscard = async () => {
    if (
      !caps.canDiscardOrRevert ||
      !hasRestorableDiscardBackups(lastDiscardBackups) ||
      busy ||
      writeActionInFlightRef.current
    ) {
      return
    }
    writeActionInFlightRef.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await runUndoDiscardBackups(
        lastDiscardBackups,
        (relPath, trashPath) => transport.vcsRestoreTrash(projectId, relPath, trashPath),
        (nextRemaining) => setLastDiscardBackups(projectId, nextRemaining)
      )
      if (mountedRef.current) {
        if (result.restoredCount > 0) {
          setFeedback(`已从私有 trash/ 还原 ${result.restoredCount} 个最近回撤的文件`)
        }
        if (result.errors.length > 0) {
          setError(result.errors.join('；'))
        }
      }
      await runRefreshVcs()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
      await runRefreshVcs()
    } finally {
      writeActionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const loadCommitDiffs = useCallback(
    async (rev: string, opts?: { force?: boolean }) => {
      const cached = useWorkbenchStore.getState().byProject[projectId]?.vcsCommitDiffCache[rev]
      setSelectedCommitRev(rev)
      setCommitDiffError(null)
      if (!opts?.force && cached) {
        touchVcsCommitDiffCache(projectId, rev)
        setLoadingCommitRev(null)
        return
      }
      const seq = ++commitInspectSeqRef.current
      setLoadingCommitRev(rev)
      try {
        const diffs = await transport.getVcsCommitDiff(projectId, rev)
        if (commitInspectSeqRef.current !== seq) return
        cacheVcsCommitDiff(projectId, rev, diffs)
      } catch (err) {
        if (commitInspectSeqRef.current !== seq) return
        setCommitDiffError(err instanceof Error ? err.message : String(err))
      } finally {
        if (commitInspectSeqRef.current === seq) {
          setLoadingCommitRev(null)
        }
      }
    },
    [projectId, setSelectedCommitRev, cacheVcsCommitDiff, touchVcsCommitDiffCache]
  )

  // If returning to Log subtab with a persisted selectedCommitRev whose cache entry was evicted, reload lazily
  useEffect(() => {
    if (subTab !== 'log' || !selectedCommitRev) return
    if (commitDiffCache[selectedCommitRev] || loadingCommitRev === selectedCommitRev || commitDiffError) {
      return
    }
    void loadCommitDiffs(selectedCommitRev)
  }, [subTab, selectedCommitRev, commitDiffCache, loadingCommitRev, commitDiffError, loadCommitDiffs])

  const handleInspectCommit = (rev: string) => {
    if (selectedCommitRev === rev) {
      commitInspectSeqRef.current++
      setSelectedCommitRev(null)
      setLoadingCommitRev(null)
      setCommitDiffError(null)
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
      const cached = useWorkbenchStore.getState().byProject[projectId]?.vcsCommitDiffCache[commit.rev]
      const diffs = cached ?? (await transport.getVcsCommitDiff(projectId, commit.rev))
      if (!cached) {
        cacheVcsCommitDiff(projectId, commit.rev, diffs)
      } else {
        touchVcsCommitDiffCache(projectId, commit.rev)
      }
      const matched = findExactCommitDiffForPath(diffs, fileHistory.relPath)

      if (!matched) {
        pushToast({
          message: `在提交 ${commit.shortRev} 中未找到精确路径 ${fileHistory.relPath} 的文件内容差异`,
          tone: 'warn',
          durationMs: 3000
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

  const activeCommitDiffs = selectedCommitRev ? commitDiffCache[selectedCommitRev] ?? [] : []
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

  const selectedSet = new Set(selectedFiles)
  const isFilteringStatus = statusFilter.trim().length > 0 || hideTestFiles
  const allVisibleSelected =
    visibleStatusPaths.length > 0 && visibleStatusPaths.every((p) => selectedSet.has(p))

  return (
    <div className="vcs-panel-root">
      {/* VCS Header (responsive wrapping for 300px RIGHT_MIN_WIDTH) */}
      <div className="vcs-header">
        <div className="vcs-header-tabs">
          <span className={`badge ${vcsKind}`}>{vcsKind.toUpperCase()}</span>
          {vcsBranch && (
            <span className="vcs-branch-badge" title={`当前分支：${vcsBranch}`}>
              <GitBranch size={11} strokeWidth={2} />
              <span className="ellipsis">{vcsBranch}</span>
            </span>
          )}
          <div className="mode-lock vcs-mode-tabs" role="tablist" aria-label="VCS 子视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'status'}
              className={subTab === 'status' ? 'active' : ''}
              onClick={() => setSubTab('status')}
            >
              改动 ({statusItems.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'log'}
              className={subTab === 'log' ? 'active' : ''}
              onClick={() => setSubTab('log')}
            >
              Log ({logItems.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'history'}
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
              disabled={busy || !caps.canDiscardOrRevert}
              title={
                caps.canDiscardOrRevert
                  ? '从私有 trash/ 还原最近回撤的文件'
                  : caps.discardReason ?? '主机远端安全策略已禁用回撤与还原操作'
              }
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
          <div className="vcs-banner-actions">
            {vcsError && (
              <button
                type="button"
                className="ghost vcs-retry-btn"
                disabled={refreshing}
                onClick={() => void runRefreshVcs()}
              >
                <RefreshCw size={11} className={refreshing ? 'spin' : undefined} />
                重试
              </button>
            )}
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
        </div>
      )}

      {/* Subtab 1: Status & Commit & Safe Discard */}
      {subTab === 'status' && (
        <div className="vcs-subtab-body">
          {!vcsError && (statusItems.length > 0 || statusFilter.length > 0 || hideTestFiles) && (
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
              <label
                className={`diff-hide-tests-chip ${hideTestFiles ? 'is-active' : ''}`}
                title={
                  testStatusCount > 0
                    ? `勾选隐藏测试文件（共 ${testStatusCount} 个测试文件，匹配 *.test.* / *.spec.* / tests/ / __tests__/ 等）`
                    : '勾选隐藏测试文件（当前改动暂无测试文件，勾选后新出现的测试文件也会自动隐藏）'
                }
              >
                <input
                  type="checkbox"
                  className="diff-hide-tests-checkbox"
                  checked={hideTestFiles}
                  onChange={(e) => setHideTestFiles(e.target.checked)}
                />
                <span>隐藏测试文件 ({testStatusCount})</span>
              </label>
            </div>
          )}

          {hiddenSelectedPaths.length > 0 && (
            <div className="vcs-hidden-selected-banner" role="status">
              <span className="ellipsis">
                另有 {hiddenSelectedPaths.length} 个已勾选文件被当前过滤隐藏
              </span>
              <button
                type="button"
                className="ghost vcs-hidden-clear-btn"
                onClick={() =>
                  setSelectedFiles((prev) => removeHiddenSelectedVcsPaths(prev, visibleStatusPaths))
                }
              >
                清除隐藏已选
              </button>
            </div>
          )}

          {vcsError ? (
            <div className="vcs-empty-hint vcs-empty-hint--error">
              <span>无法获取仓库状态，请检查 Git / SVN 配置或路径（{vcsError}）。</span>
              <button type="button" disabled={refreshing} onClick={() => void runRefreshVcs()}>
                <RefreshCw size={12} className={refreshing ? 'spin' : undefined} />
                重试加载
              </button>
            </div>
          ) : statusItems.length === 0 ? (
            <div className="vcs-empty-hint">
              <span>工作区干净，暂无未提交改动。</span>
            </div>
          ) : displayStatusRows.length === 0 ? (
            <div className="vcs-empty-hint">
              <span>
                {statusFilter.trim()
                  ? `未找到匹配「${statusFilter.trim()}」的改动文件`
                  : hideTestFiles
                    ? `当前 ${statusItems.length} 个改动均为测试文件（已隐藏）`
                    : '暂无匹配改动文件'}
              </span>
              <div className="vcs-empty-actions">
                {statusFilter.trim() && (
                  <button type="button" className="ghost" onClick={() => setStatusFilter('')}>
                    清空过滤
                  </button>
                )}
                {hideTestFiles && (
                  <button type="button" className="ghost" onClick={() => setHideTestFiles(false)}>
                    显示测试文件
                  </button>
                )}
              </div>
            </div>
          ) : (
            <VirtualizedStatusList
              projectId={projectId}
              rows={displayStatusRows}
              selectedFiles={selectedFiles}
              onToggleSelect={toggleSelect}
              onToggleGroupSelect={handleToggleGroupSelect}
              onOpenDiff={handleOpenWorkingDiff}
              onOpenBlame={handleOpenFileHistory}
              onDiscard={(item) => void requestSafeDiscard([item])}
              canDiscard={caps.canDiscardOrRevert}
              discardReason={caps.discardReason}
              canOpenExternalIde={caps.canOpenExternalIde}
              busy={busy}
              totalFilteredCount={paginatedStatus.totalFilteredCount}
              visibleItemCount={paginatedStatus.visibleCount}
              remainingItemCount={paginatedStatus.remainingCount}
              hasMoreItems={paginatedStatus.hasMore}
              onShowMoreItems={handleShowMoreStatus}
              onExpandAllItems={handleExpandAllStatus}
            />
          )}

          <div className="vcs-commit-box">
            {svnUntrackedSelected.length > 0 && (
              <div className="vcs-svn-untracked-warn" role="status">
                <AlertTriangle size={12} />
                <span className="ellipsis">
                  已选含 {svnUntrackedSelected.length} 个未跟踪文件（未纳入 SVN 版本控制，无法直接提交）
                </span>
              </div>
            )}
            <textarea
              rows={2}
              className="vcs-commit-textarea"
              disabled={statusItems.length === 0 || busy || !caps.canCommitVcs}
              placeholder={
                vcsKind === 'svn'
                  ? '输入 SVN 提交说明（将直接提交至远程仓库，Ctrl+Enter 触发确认提交）...'
                  : '输入 Commit Message（Ctrl+Enter 快捷提交）...'
              }
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              onCompositionStart={() => {
                commitComposingRef.current = true
              }}
              onCompositionEnd={() => {
                commitComposingRef.current = false
              }}
              onKeyDown={(e) => {
                if (commitComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return
                }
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
                  disabled={visibleStatusPaths.length === 0 || busy}
                  onClick={() =>
                    setSelectedFiles((prev) => toggleSelectVcsPaths(prev, visibleStatusPaths))
                  }
                >
                  {isFilteringStatus || paginatedStatus.hasMore
                    ? allVisibleSelected
                      ? '取消可见全选'
                      : `全选可见 (${visibleStatusPaths.length})`
                    : allVisibleSelected
                      ? '取消全选'
                      : '全选改动'}
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={batchDiscardDisabled}
                  title={batchDiscardTitle}
                  onClick={() => {
                    if (batchDiscardDisabled) return
                    void requestSafeDiscard(
                      selectedPartition.discardable,
                      selectedPartition.blocked
                    )
                  }}
                >
                  安全 Discard ({selectedPartition.discardable.length})
                </button>
              </div>
              <button
                type="button"
                className="primary vcs-commit-submit-btn"
                disabled={Boolean(commitDisabledReason)}
                title={
                  commitDisabledReason ??
                  (vcsKind === 'svn'
                    ? `将所选 ${selectedFiles.length} 个文件直接提交至 SVN 仓库（将弹出二次确认，Ctrl+Enter）`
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
          projectId={projectId}
          logItems={filteredLogItems}
          totalLoadedCount={logItems.length}
          searchQuery={logSearch}
          onSearchChange={setLogSearch}
          selectedCommitRev={selectedCommitRev}
          loadingCommitRev={loadingCommitRev}
          commitDiffError={commitDiffError}
          commitDiffs={activeCommitDiffs}
          hasMore={vcsLogHasMore}
          loadingMore={loadingMoreLog}
          canOpenExternalIde={caps.canOpenExternalIde}
          onLoadMore={() => void handleLoadMoreLog()}
          onInspectCommit={handleInspectCommit}
          onRetryInspectCommit={(rev) => void loadCommitDiffs(rev, { force: true })}
          onOpenCommitFileDiff={(rev, diff) => openCommitFileDiffTab(projectId, rev, diff)}
        />
      )}

      {/* Subtab 3: Single File History & Virtualized Blame */}
      {subTab === 'history' && (
        <div className="vcs-history-pane">
          {fileHistoryLoading ? (
            <div className="vcs-empty-hint" role="status">
              <Loader2 size={18} className="spin" />
              <span>
                正在加载文件历史与 Blame
                {fileHistoryTargetPath ? `（${fileHistoryTargetPath}）` : ''}...
              </span>
            </div>
          ) : fileHistoryError ? (
            <div className="vcs-empty-hint vcs-empty-hint--error" role="alert">
              <AlertTriangle size={18} />
              <span>
                加载文件历史 / Blame 失败：{fileHistoryError}
              </span>
              {fileHistoryTargetPath && (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => handleOpenFileHistory(fileHistoryTargetPath)}
                >
                  <RefreshCw size={12} />
                  重试
                </button>
              )}
            </div>
          ) : !fileHistory ? (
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
                          role="button"
                          tabIndex={0}
                          className="tree-row vcs-history-commit-row"
                          title={`点击打开 ${fileHistory.relPath} 在提交 ${c.shortRev} 的只读内联 Diff`}
                          onClick={() => void handleOpenFileHistoryCommit(c)}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              void handleOpenFileHistoryCommit(c)
                            }
                          }}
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
                  <span className="ellipsis">Blame 逐行追溯（点击 Rev 跳至 Commit Log）</span>
                  <span className="vcs-section-count">{fileHistory.blame.length} 行</span>
                </div>
                <VirtualizedBlameView
                  key={fileHistory.relPath}
                  projectId={projectId}
                  relPath={fileHistory.relPath}
                  blame={fileHistory.blame}
                  canOpenExternalIde={caps.canOpenExternalIde}
                  onJumpToCommit={handleJumpFromBlameToCommit}
                  onOpenWorkingDiff={handleOpenWorkingDiff}
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
