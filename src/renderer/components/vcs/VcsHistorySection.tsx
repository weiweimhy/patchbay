import React, { useCallback, useRef } from 'react'
import { AlertTriangle, Copy, FileDiff, History, Loader2, RefreshCw, Search, X } from 'lucide-react'
import type { VcsBlameLine, VcsCommit, VcsFileDiff } from '@shared/types'
import { useFixedVirtualList, useVariableVirtualList } from '../../hooks/useVirtualList'
import { useContextMenuStore } from '../../stores/contextMenuStore'
import { pushToast } from '../../stores/toastStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { copyToClipboard } from '../../utils/clipboard'
import { formatExternalIdeMenuLabel } from '../../utils/externalIdeHelpers'
import {
  getBlameCommitAccentColor,
  getVcsStatusBadge,
  isUncommittedBlameRev
} from '../../utils/vcsUiHelpers'
import { resolveWorkbenchAbsolutePath } from '../../utils/workbenchHelpers'
import { buildFilePathContextMenuItems } from '../workbench/workbenchFileMenu'

const VCS_BLAME_ROW_HEIGHT = 22
const VCS_LOG_ROW_GAP = 6

export interface VcsCommitLogSectionProps {
  projectId: string
  projectRootPath: string
  worktreePath?: string | null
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

export const VcsCommitLogSection: React.FC<VcsCommitLogSectionProps> = ({
  projectId,
  projectRootPath,
  worktreePath,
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
  const getItemKey = useCallback(
    (index: number) => logItems[index]?.rev ?? String(index),
    [logItems]
  )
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
                                            column: 1,
                                            ...(worktreePath ? { worktreePath } : {})
                                          })
                                        }
                                      },
                                      ...buildFilePathContextMenuItems({
                                        relPath: d.relPath,
                                        absPath: resolveWorkbenchAbsolutePath(
                                          projectRootPath,
                                          d.relPath
                                        ),
                                        dividerBefore: true,
                                        canRevealInFolder:
                                          typeof transport.openLocalPath === 'function',
                                        idPrefix: 'commit-diff-'
                                      })
                                    ]
                                  })
                                }}
                              >
                                <span
                                  className={`vcs-status-pill ${d.status}`}
                                  title={badge.label}
                                >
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
  projectRootPath: string
  worktreePath?: string | null
  relPath: string
  blame: VcsBlameLine[]
  canOpenExternalIde: boolean
  onJumpToCommit: (blameRev: string) => void
  onOpenWorkingDiff: (relPath: string) => void
}

const VirtualizedBlameView: React.FC<VirtualizedBlameViewProps> = ({
  projectId,
  projectRootPath,
  worktreePath,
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
                          column: 1,
                          ...(worktreePath ? { worktreePath } : {})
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
                                  message: ok
                                    ? `已复制提交哈希：${b.rev}`
                                    : '复制提交哈希失败',
                                  tone: ok ? 'success' : 'error',
                                  durationMs: 2000
                                })
                              })
                            }
                          }
                        ]),
                    ...buildFilePathContextMenuItems({
                      relPath,
                      absPath: resolveWorkbenchAbsolutePath(projectRootPath, relPath),
                      dividerBefore: true,
                      canRevealInFolder: typeof transport.openLocalPath === 'function',
                      idPrefix: 'blame-'
                    })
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

export interface VcsFileHistoryData {
  relPath: string
  commits: VcsCommit[]
  blame: VcsBlameLine[]
}

export interface VcsHistorySectionProps {
  projectId: string
  projectRootPath: string
  worktreePath?: string | null
  fileHistory: VcsFileHistoryData | null
  fileHistoryLoading: boolean
  fileHistoryError: string | null
  fileHistoryTargetPath: string | null
  openingHistoryCommitRev: string | null
  canOpenExternalIde: boolean
  onRetryLoadHistory: (relPath: string) => void
  onOpenHistoryCommit: (commit: VcsCommit) => void
  onJumpToCommit: (blameRev: string) => void
  onOpenWorkingDiff: (relPath: string) => void
}

export const VcsHistorySection: React.FC<VcsHistorySectionProps> = ({
  projectId,
  projectRootPath,
  worktreePath,
  fileHistory,
  fileHistoryLoading,
  fileHistoryError,
  fileHistoryTargetPath,
  openingHistoryCommitRev,
  canOpenExternalIde,
  onRetryLoadHistory,
  onOpenHistoryCommit,
  onJumpToCommit,
  onOpenWorkingDiff
}) => {
  return (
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
          <span>加载文件历史 / Blame 失败：{fileHistoryError}</span>
          {fileHistoryTargetPath && (
            <button
              type="button"
              className="ghost"
              onClick={() => onRetryLoadHistory(fileHistoryTargetPath)}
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
                      onClick={() => onOpenHistoryCommit(c)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          onOpenHistoryCommit(c)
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
              projectRootPath={projectRootPath}
              worktreePath={worktreePath}
              relPath={fileHistory.relPath}
              blame={fileHistory.blame}
              canOpenExternalIde={canOpenExternalIde}
              onJumpToCommit={onJumpToCommit}
              onOpenWorkingDiff={onOpenWorkingDiff}
            />
          </div>
        </>
      )}
    </div>
  )
}
