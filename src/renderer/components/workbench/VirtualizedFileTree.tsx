import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ExternalLink,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Search,
  Send,
  X
} from 'lucide-react'
import type {
  DiffReviewDispatchMode,
  FileDiffSummary,
  FileSearchMatch,
  FileTreeEntry,
  VcsFileStatus
} from '@shared/types'
import { useFixedVirtualList } from '../../hooks/useVirtualList'
import { confirmAction } from '../../stores/dialogStore'
import { pushToast } from '../../stores/toastStore'
import { transport } from '../../transport/ElectronIpcTransport'
import {
  buildFileTreeDisplayRows,
  buildVcsStatusMaps,
  getFileExtensionTone
} from '../../utils/workbenchHelpers'
import {
  buildExpandAllChangesConfirmCopy,
  countTestFiles,
  filterOutTestFiles,
  paginateChangeItems,
  stepChangeListLimit,
  VCS_CHANGE_LIST_PAGE_SIZE
} from '../../utils/vcsUiHelpers'
import type { OpenFileMenuFn } from './types'

export const FILE_TREE_ROW_HEIGHT = 28
export const DEEP_SEARCH_LIMIT = 40

export interface VirtualizedFileTreeProps {
  projectId: string
  projectName: string
  projectRootPath: string
  worktreePath?: string | null
  treeByDir: Record<string, FileTreeEntry[]>
  expandedDirs: Record<string, boolean>
  loadingDirs: Record<string, boolean>
  dirErrors: Record<string, string>
  vcsStatus: VcsFileStatus[]
  hasScopedSession: boolean
  sessionDiffs: readonly FileDiffSummary[]
  activeFileRelPath: string | null
  revealRequest: { relPath: string; nonce: number } | null
  onRevealConsumed: () => void
  onRevealNotFound: (relPath: string) => void
  onOpenRootMenu: (e: React.MouseEvent) => void
  onOpenFileMenu: OpenFileMenuFn
  onOpenRootInIde: () => void
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  onRefreshTree: () => Promise<void>
  onRefreshDir: (relDir: string) => void
  onCollapseDir: (relDir: string) => void
  onCollapseAll: () => void
  onToggleDir: (relPath: string) => void
  onRetryDir: (relPath: string) => void
  onOpenPreview: (relPath: string) => void
  onOpenDiff: (relPath: string) => void
  onOpenBlame: (relPath: string) => void
  onRevealFile: (relPath: string) => void
  pendingReviewCommentCount?: number
  dispatchingReviewComments?: boolean
  onDispatchAllReviewComments?: (mode: DiffReviewDispatchMode) => void | Promise<void>
}

export const VirtualizedFileTree: React.FC<VirtualizedFileTreeProps> = ({
  projectId,
  projectName,
  projectRootPath,
  worktreePath,
  treeByDir,
  expandedDirs,
  loadingDirs,
  dirErrors,
  vcsStatus,
  hasScopedSession,
  sessionDiffs,
  activeFileRelPath,
  revealRequest,
  onRevealConsumed,
  onRevealNotFound,
  onOpenRootMenu,
  onOpenFileMenu,
  onOpenRootInIde,
  canOpenExternalIde,
  externalIdeReason,
  onRefreshTree,
  onRefreshDir,
  onCollapseDir,
  onCollapseAll,
  onToggleDir,
  onRetryDir,
  onOpenPreview,
  onOpenDiff,
  onOpenBlame,
  onRevealFile,
  pendingReviewCommentCount = 0,
  dispatchingReviewComments = false,
  onDispatchAllReviewComments
}) => {
  const [searchQuery, setSearchQuery] = useState('')
  const [changedFilesOnly, setChangedFilesOnly] = useState(false)
  const [hideTestFiles, setHideTestFiles] = useState(false)
  const [changedVisibleLimit, setChangedVisibleLimit] = useState(VCS_CHANGE_LIST_PAGE_SIZE)
  const [refreshing, setRefreshing] = useState(false)
  const [deepMatches, setDeepMatches] = useState<FileSearchMatch[]>([])
  const [deepSearching, setDeepSearching] = useState(false)
  const [revealedPath, setRevealedPath] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const revealTimerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Reset changed-files-only filter immediately when there is no active session for this project
  useEffect(() => {
    if (!hasScopedSession && changedFilesOnly) {
      setChangedFilesOnly(false)
    }
  }, [hasScopedSession, changedFilesOnly])

  const effectiveChangedOnly = hasScopedSession && changedFilesOnly
  const sessionDiffTestCount = useMemo(() => countTestFiles(sessionDiffs), [sessionDiffs])

  const filteredSessionDiffs = useMemo(() => {
    if (!effectiveChangedOnly) return []
    const base = filterOutTestFiles(sessionDiffs, hideTestFiles)
    const q = searchQuery.trim().toLowerCase()
    if (!q) return base
    return base.filter((item) => item.relPath.toLowerCase().includes(q))
  }, [effectiveChangedOnly, sessionDiffs, hideTestFiles, searchQuery])

  useEffect(() => {
    setChangedVisibleLimit(VCS_CHANGE_LIST_PAGE_SIZE)
  }, [projectId, searchQuery, effectiveChangedOnly, hideTestFiles])

  const paginatedSessionDiffs = useMemo(
    () => paginateChangeItems(filteredSessionDiffs, changedVisibleLimit),
    [filteredSessionDiffs, changedVisibleLimit]
  )

  const handleExpandAllSessionDiffs = useCallback(() => {
    if (!paginatedSessionDiffs.hasMore) return
    const copy = buildExpandAllChangesConfirmCopy(
      paginatedSessionDiffs.remainingCount,
      paginatedSessionDiffs.totalCount
    )
    void confirmAction({
      ...copy,
      tone: 'primary'
    }).then((confirmed) => {
      if (confirmed) {
        setChangedVisibleLimit(paginatedSessionDiffs.totalCount)
      }
    })
  }, [paginatedSessionDiffs.hasMore, paginatedSessionDiffs.remainingCount, paginatedSessionDiffs.totalCount])

  const displayRows = useMemo(
    () =>
      buildFileTreeDisplayRows({
        treeByDir,
        expandedDirs,
        loadingDirs,
        dirErrors,
        searchQuery
      }),
    [treeByDir, expandedDirs, loadingDirs, dirErrors, searchQuery]
  )

  const { fileStatusByPath, dirStatusByPath } = useMemo(
    () => buildVcsStatusMaps(vcsStatus),
    [vcsStatus]
  )

  const loadedVisiblePaths = useMemo(() => {
    const set = new Set<string>()
    for (const row of displayRows) {
      if (row.kind === 'entry' && !row.entry.isDirectory) {
        set.add(row.entry.relPath)
      }
    }
    return set
  }, [displayRows])

  // Debounced workspace-wide file search to surface matches in unloaded subdirectories
  useEffect(() => {
    const trimmed = searchQuery.trim()
    if (!trimmed || effectiveChangedOnly) {
      setDeepMatches([])
      setDeepSearching(false)
      return
    }
    let cancelled = false
    setDeepSearching(true)
    const timer = window.setTimeout(() => {
      void (worktreePath
        ? transport.searchProjectFiles(projectId, trimmed, DEEP_SEARCH_LIMIT, { worktreePath })
        : transport.searchProjectFiles(projectId, trimmed, DEEP_SEARCH_LIMIT)
      )
        .then((matches) => {
          if (!cancelled) {
            setDeepMatches(matches)
          }
        })
        .catch(() => {
          if (!cancelled) {
            setDeepMatches([])
          }
        })
        .finally(() => {
          if (!cancelled) {
            setDeepSearching(false)
          }
        })
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, worktreePath, searchQuery, effectiveChangedOnly])

  const extraDeepMatches = useMemo(() => {
    if (!searchQuery.trim() || effectiveChangedOnly) return []
    return deepMatches.filter((m) => !loadedVisiblePaths.has(m.relPath))
  }, [deepMatches, loadedVisiblePaths, searchQuery, effectiveChangedOnly])

  const deepMatchesTruncated = deepMatches.length >= DEEP_SEARCH_LIMIT

  const { scrollRef, range, onScroll, scrollToIndex } = useFixedVirtualList({
    itemCount: displayRows.length,
    itemHeight: FILE_TREE_ROW_HEIGHT,
    overscan: 10
  })

  // Handle "Reveal in File Tree" jump & pulse highlight
  useEffect(() => {
    if (!revealRequest) return
    if (changedFilesOnly) {
      setChangedFilesOnly(false)
      return
    }
    if (searchQuery.trim()) {
      setSearchQuery('')
      return
    }
    const targetIdx = displayRows.findIndex(
      (row) => row.kind === 'entry' && row.entry.relPath === revealRequest.relPath
    )
    if (targetIdx >= 0) {
      scrollToIndex(targetIdx, 'center')
      setRevealedPath(revealRequest.relPath)
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current)
      }
      revealTimerRef.current = window.setTimeout(() => {
        revealTimerRef.current = null
        setRevealedPath(null)
      }, 1400)
    } else {
      onRevealNotFound(revealRequest.relPath)
    }
    onRevealConsumed()
  }, [
    revealRequest,
    displayRows,
    searchQuery,
    changedFilesOnly,
    scrollToIndex,
    onRevealConsumed,
    onRevealNotFound
  ])

  useEffect(() => {
    return () => {
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current)
      }
    }
  }, [])

  const visibleRows = displayRows.slice(range.startIndex, range.endIndex)
  const hasExpandedDirs = Object.values(expandedDirs).some(Boolean)
  const rootError = dirErrors['']
  const rootLoading = Boolean(loadingDirs['']) && !treeByDir['']

  const handleRefresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void onRefreshTree()
      .catch((err) => {
        pushToast({
          message: `刷新文件树失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3200
        })
      })
      .finally(() => {
        if (mountedRef.current) {
          setRefreshing(false)
        }
      })
  }

  const openFileRowContextMenu = (
    e: React.MouseEvent,
    relPath: string,
    opts?: { includeReveal?: boolean }
  ) => {
    onOpenFileMenu(e, relPath, {
      line: 1,
      isDirectory: false,
      extraItems: [
        {
          id: 'preview-file',
          label: '打开只读预览',
          onSelect: () => onOpenPreview(relPath)
        },
        {
          id: 'diff-file',
          label: '打开内联 Diff',
          onSelect: () => onOpenDiff(relPath)
        },
        {
          id: 'blame-file',
          label: '查看单文件历史 / Blame',
          onSelect: () => onOpenBlame(relPath)
        },
        ...(opts?.includeReveal
          ? [
              {
                id: 'reveal-in-tree',
                label: '在文件树中定位',
                onSelect: () => onRevealFile(relPath)
              }
            ]
          : [])
      ]
    })
  }

  return (
    <div className="file-tree-pane">
      <div className="workbench-subbar" onContextMenu={onOpenRootMenu}>
        <span
          className="ellipsis"
          style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-1)' }}
          title={projectRootPath}
        >
          {projectName}{' '}
          <span style={{ color: 'var(--text-2)', fontWeight: 400 }}>
            ({effectiveChangedOnly ? filteredSessionDiffs.length : displayRows.length})
          </span>
        </span>
        <div className="workbench-subbar-actions">
          <button
            type="button"
            className="ghost"
            disabled={!canOpenExternalIde}
            title={
              canOpenExternalIde
                ? '在外部 IDE 打开项目根目录'
                : externalIdeReason ?? '远端策略已禁用外部 IDE'
            }
            onClick={onOpenRootInIde}
          >
            <ExternalLink size={12} />
            IDE
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            disabled={!hasExpandedDirs}
            title="全部折叠已展开目录"
            aria-label="全部折叠已展开目录"
            onClick={onCollapseAll}
          >
            <ChevronsDownUp size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="刷新文件树（并行刷新所有已展开目录）"
            aria-label="刷新文件树"
            disabled={refreshing}
            onClick={handleRefresh}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
          </button>
        </div>
      </div>

      {/* Compact File Tree Filter Search Box + Session Changed-Only Toggle */}
      <div className="file-tree-search-bar">
        <Search size={12} className="file-tree-search-icon" />
        <input
          ref={searchInputRef}
          type="text"
          className="file-tree-search-input"
          placeholder={effectiveChangedOnly ? '过滤当前会话变更文件...' : '过滤文件名或路径...'}
          aria-label="过滤文件树"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (searchQuery) {
                setSearchQuery('')
              } else {
                searchInputRef.current?.blur()
              }
            }
          }}
        />
        {searchQuery && (
          <button
            type="button"
            className="icon-btn icon-btn-sm file-tree-search-clear"
            title="清空过滤"
            aria-label="清空过滤"
            onClick={() => setSearchQuery('')}
          >
            <X size={11} />
          </button>
        )}
        {hasScopedSession && (
          <button
            type="button"
            className={`ghost file-tree-changed-toggle ${effectiveChangedOnly ? 'is-active' : ''}`}
            aria-pressed={effectiveChangedOnly}
            title="仅查看当前会话变更文件总览"
            onClick={() => setChangedFilesOnly((v) => !v)}
          >
            <FileDiff size={11} />
            <span>变更</span>
            <span className="file-tree-changed-count">{sessionDiffs.length}</span>
          </button>
        )}
      </div>

      {rootError && !effectiveChangedOnly && (
        <div className="file-tree-error-banner">
          <span className="ellipsis">加载根目录失败：{rootError}</span>
          <button type="button" onClick={handleRefresh}>
            重试
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        className="scroll-area file-tree-scroll"
        onScroll={onScroll}
      >
        {effectiveChangedOnly ? (
          filteredSessionDiffs.length === 0 ? (
            <div className="file-tree-empty-hint">
              <span>
                {searchQuery.trim()
                  ? `未找到匹配「${searchQuery.trim()}」的会话变更文件`
                  : hideTestFiles && sessionDiffs.length > 0
                    ? `当前 ${sessionDiffs.length} 个变更文件均为测试文件（已隐藏）`
                    : '当前会话暂无已记录的变更文件'}
              </span>
              {hideTestFiles && sessionDiffs.length > 0 ? (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => setHideTestFiles(false)}
                >
                  显示测试文件
                </button>
              ) : (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    setSearchQuery('')
                    setChangedFilesOnly(false)
                  }}
                >
                  返回完整文件树
                </button>
              )}
            </div>
          ) : (
            <div className="file-tree-changed-list">
              <div className="file-tree-deep-header file-tree-changed-header">
                <span>
                  当前会话变更文件总览 ({filteredSessionDiffs.length}
                  {hideTestFiles && sessionDiffTestCount > 0 ? `/${sessionDiffs.length}` : ''})
                </span>
                <div className="file-tree-changed-header-actions">
                  <label
                    className={`diff-hide-tests-chip ${hideTestFiles ? 'is-active' : ''}`}
                    title={
                      sessionDiffTestCount > 0
                        ? `勾选隐藏测试文件（共 ${sessionDiffTestCount} 个测试文件，匹配 *.test.* / *.spec.* / tests/ / __tests__/ 等）`
                        : '勾选隐藏测试文件（当前列表暂无测试文件，勾选后新出现的测试文件也会自动隐藏）'
                    }
                  >
                    <input
                      type="checkbox"
                      className="diff-hide-tests-checkbox"
                      checked={hideTestFiles}
                      onChange={(e) => setHideTestFiles(e.target.checked)}
                    />
                    <span>隐藏测试文件 ({sessionDiffTestCount})</span>
                  </label>
                  {pendingReviewCommentCount > 0 && onDispatchAllReviewComments && (
                    <button
                      type="button"
                      className="diff-review-capsule diff-review-capsule--compact"
                      disabled={dispatchingReviewComments}
                      title={`一键发送当前项目的 ${pendingReviewCommentCount} 条待发 Diff 审阅批注给当前会话`}
                      onClick={() => void onDispatchAllReviewComments('send')}
                    >
                      <MessageSquareText size={11} />
                      <span>待发批注 ({pendingReviewCommentCount})</span>
                      <Send size={10} />
                    </button>
                  )}
                </div>
              </div>
              {paginatedSessionDiffs.visibleItems.map((item) => {
                const fileName = item.relPath.split('/').pop() ?? item.relPath
                const extTone = getFileExtensionTone(fileName)
                const isActiveFile = activeFileRelPath === item.relPath
                return (
                  <div
                    key={`session-diff:${item.relPath}`}
                    className={`tree-row ${isActiveFile ? 'active' : ''}`}
                    style={{ height: FILE_TREE_ROW_HEIGHT, paddingLeft: 10 }}
                    title={`${item.relPath}（点击打开内联 Diff）`}
                    onContextMenu={(e) =>
                      openFileRowContextMenu(e, item.relPath, { includeReveal: true })
                    }
                    onClick={() => onOpenDiff(item.relPath)}
                  >
                    <FileCode2 size={13} className={`file-icon-tone file-icon-tone--${extTone}`} />
                    <span className="ellipsis file-tree-name">{item.relPath}</span>
                    <span className="file-tree-changed-stats">
                      {item.statsSkipped ? (
                        <span className="badge">大文件</span>
                      ) : !item.hasBaseline ? (
                        <span
                          className="badge"
                          title="并发修改或缺少会话基线，仅只读审阅"
                        >
                          只读
                        </span>
                      ) : (
                        <>
                          {item.addedLineCount > 0 && (
                            <span className="diff-stat-add">+{item.addedLineCount}</span>
                          )}
                          {item.removedLineCount > 0 && (
                            <span className="diff-stat-del">-{item.removedLineCount}</span>
                          )}
                        </>
                      )}
                    </span>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="ghost"
                        style={{ fontSize: 11, padding: '2px 5px' }}
                        title="打开只读预览"
                        onClick={(e) => {
                          e.stopPropagation()
                          onOpenPreview(item.relPath)
                        }}
                      >
                        预览
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        style={{ fontSize: 11, padding: '2px 5px' }}
                        title="在文件树中定位"
                        onClick={(e) => {
                          e.stopPropagation()
                          onRevealFile(item.relPath)
                        }}
                      >
                        定位
                      </button>
                    </div>
                  </div>
                )
              })}
              {paginatedSessionDiffs.hasMore && (
                <div className="vcs-pagination-bar" role="region" aria-label="会话变更分页控制">
                  <span className="vcs-pagination-meta">
                    已显示 {paginatedSessionDiffs.visibleCount} / {paginatedSessionDiffs.totalCount} 项
                  </span>
                  <div className="vcs-pagination-actions">
                    <button
                      type="button"
                      onClick={() =>
                        setChangedVisibleLimit((prev) =>
                          stepChangeListLimit(prev, paginatedSessionDiffs.totalCount)
                        )
                      }
                    >
                      显示更多（剩余 {paginatedSessionDiffs.remainingCount} 项）
                    </button>
                    <button type="button" className="ghost" onClick={handleExpandAllSessionDiffs}>
                      展开全部
                    </button>
                  </div>
                </div>
              )}
            </div>
          )
        ) : rootLoading ? (
          <div className="file-tree-empty-hint">
            <Loader2 size={14} className="spin" />
            <span>正在加载目录...</span>
          </div>
        ) : displayRows.length === 0 && extraDeepMatches.length === 0 ? (
          <div className="file-tree-empty-hint">
            {searchQuery.trim() ? (
              deepSearching ? (
                <>
                  <Loader2 size={14} className="spin" />
                  <span>正在搜索工作区文件...</span>
                </>
              ) : (
                <>
                  <span>未找到匹配「{searchQuery.trim()}」的文件</span>
                  <button type="button" className="ghost" onClick={() => setSearchQuery('')}>
                    清空搜索
                  </button>
                </>
              )
            ) : (
              <span>当前目录为空</span>
            )}
          </div>
        ) : (
          <>
            {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
            {visibleRows.map((row) => {
              if (row.kind === 'loading') {
                return (
                  <div
                    key={row.key}
                    className="file-tree-meta-row virtual-fixed-row"
                    style={{ height: FILE_TREE_ROW_HEIGHT, paddingLeft: 10 + row.depth * 14 }}
                  >
                    <Loader2 size={12} className="spin" />
                    <span>正在加载...</span>
                  </div>
                )
              }
              if (row.kind === 'empty') {
                return (
                  <div
                    key={row.key}
                    className="file-tree-meta-row virtual-fixed-row"
                    style={{ height: FILE_TREE_ROW_HEIGHT, paddingLeft: 10 + row.depth * 14 }}
                  >
                    <span>(空)</span>
                  </div>
                )
              }
              if (row.kind === 'error') {
                return (
                  <div
                    key={row.key}
                    className="file-tree-meta-row file-tree-meta-row--error virtual-fixed-row"
                    style={{ height: FILE_TREE_ROW_HEIGHT, paddingLeft: 10 + row.depth * 14 }}
                    title={row.message}
                  >
                    <AlertTriangle size={12} />
                    <span className="ellipsis">加载失败：{row.message}</span>
                    <button
                      type="button"
                      className="ghost"
                      style={{ fontSize: 11, padding: '1px 6px', flexShrink: 0 }}
                      onClick={() => onRetryDir(row.parentDir)}
                    >
                      重试
                    </button>
                  </div>
                )
              }

              const { entry, depth, expanded, loading } = row
              const isActiveFile = !entry.isDirectory && activeFileRelPath === entry.relPath
              const isRevealed = revealedPath === entry.relPath
              const vcsTone = entry.isDirectory
                ? dirStatusByPath[entry.relPath]
                : fileStatusByPath[entry.relPath]
              const extTone = entry.isDirectory ? 'default' : getFileExtensionTone(entry.name)

              return (
                <div
                  key={row.key}
                  className={`tree-row virtual-fixed-row ${isActiveFile ? 'active' : ''} ${
                    isRevealed ? 'file-tree-row--revealed' : ''
                  }`}
                  style={{
                    height: FILE_TREE_ROW_HEIGHT,
                    paddingLeft: 8 + depth * 14
                  }}
                  title={entry.relPath}
                  onContextMenu={(e) => {
                    if (entry.isDirectory) {
                      onOpenFileMenu(e, entry.relPath, {
                        line: 1,
                        isDirectory: true,
                        extraItems: [
                          {
                            id: 'refresh-dir',
                            label: '刷新此目录',
                            onSelect: () => onRefreshDir(entry.relPath)
                          },
                          {
                            id: 'collapse-dir',
                            label: '折叠此目录',
                            disabled: !expanded,
                            onSelect: () => onCollapseDir(entry.relPath)
                          }
                        ]
                      })
                    } else {
                      openFileRowContextMenu(e, entry.relPath)
                    }
                  }}
                  onClick={() => {
                    if (entry.isDirectory) {
                      onToggleDir(entry.relPath)
                    } else {
                      onOpenPreview(entry.relPath)
                    }
                  }}
                >
                  <span className="file-tree-chevron">
                    {entry.isDirectory ? (
                      loading ? (
                        <Loader2 size={12} className="spin" />
                      ) : expanded ? (
                        <ChevronDown size={13} />
                      ) : (
                        <ChevronRight size={13} />
                      )
                    ) : (
                      <FileCode2 size={13} className={`file-icon-tone file-icon-tone--${extTone}`} />
                    )}
                  </span>
                  {entry.isDirectory && (
                    <span className={`file-tree-folder-icon ${expanded ? 'expanded' : ''}`}>
                      {expanded ? <FolderOpen size={13} /> : <Folder size={13} />}
                    </span>
                  )}
                  <span className="ellipsis file-tree-name">{entry.name}</span>
                  {vcsTone && (
                    <span
                      className={`vcs-tree-dot vcs-tree-dot--${vcsTone} ${
                        entry.isDirectory ? 'vcs-tree-dot--dir' : ''
                      }`}
                      title={`VCS 状态：${vcsTone}`}
                      aria-label={`VCS 状态 ${vcsTone}`}
                    />
                  )}
                  {!entry.isDirectory && (
                    <div className="row-actions">
                      <button
                        type="button"
                        className="ghost"
                        style={{ fontSize: 11, padding: '2px 5px' }}
                        title="打开内联 Diff"
                        onClick={(e) => {
                          e.stopPropagation()
                          onOpenDiff(entry.relPath)
                        }}
                      >
                        Diff
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        style={{ fontSize: 11, padding: '2px 5px' }}
                        title="单文件历史 & Blame"
                        onClick={(e) => {
                          e.stopPropagation()
                          onOpenBlame(entry.relPath)
                        }}
                      >
                        Blame
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
            {range.paddingBottom > 0 && (
              <div style={{ height: range.paddingBottom }} aria-hidden="true" />
            )}

            {/* Deep workspace matches from unopened directories */}
            {extraDeepMatches.length > 0 && (
              <div className="file-tree-deep-section">
                <div className="file-tree-deep-header">
                  未展开子目录匹配 ({extraDeepMatches.length}
                  {deepMatchesTruncated ? '+' : ''})
                </div>
                {extraDeepMatches.map((match) => {
                  const extTone = getFileExtensionTone(match.name)
                  const vcsTone = fileStatusByPath[match.relPath]
                  return (
                    <div
                      key={`deep:${match.relPath}`}
                      className={`tree-row ${activeFileRelPath === match.relPath ? 'active' : ''}`}
                      style={{ height: FILE_TREE_ROW_HEIGHT, paddingLeft: 10 }}
                      title={match.relPath}
                      onContextMenu={(e) =>
                        openFileRowContextMenu(e, match.relPath, { includeReveal: true })
                      }
                      onClick={() => onOpenPreview(match.relPath)}
                    >
                      <FileCode2 size={13} className={`file-icon-tone file-icon-tone--${extTone}`} />
                      <span className="ellipsis file-tree-name">{match.relPath}</span>
                      {vcsTone && (
                        <span
                          className={`vcs-tree-dot vcs-tree-dot--${vcsTone}`}
                          title={`VCS 状态：${vcsTone}`}
                        />
                      )}
                      <div className="row-actions">
                        <button
                          type="button"
                          className="ghost"
                          style={{ fontSize: 11, padding: '2px 5px' }}
                          title="打开内联 Diff"
                          onClick={(e) => {
                            e.stopPropagation()
                            onOpenDiff(match.relPath)
                          }}
                        >
                          Diff
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          style={{ fontSize: 11, padding: '2px 5px' }}
                          title="单文件历史 & Blame"
                          onClick={(e) => {
                            e.stopPropagation()
                            onOpenBlame(match.relPath)
                          }}
                        >
                          Blame
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          style={{ fontSize: 11, padding: '2px 5px' }}
                          title="在文件树中定位"
                          onClick={(e) => {
                            e.stopPropagation()
                            onRevealFile(match.relPath)
                          }}
                        >
                          定位
                        </button>
                      </div>
                    </div>
                  )
                })}
                {deepMatchesTruncated && (
                  <div className="file-tree-deep-truncated-hint">
                    已达单次搜索上限（{DEEP_SEARCH_LIMIT} 条），请输入更精确关键词缩小范围。
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
