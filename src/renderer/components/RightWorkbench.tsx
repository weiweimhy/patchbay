import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  FolderSearch,
  FolderTree,
  GitBranch,
  History,
  List,
  Loader2,
  MessageSquareText,
  Plug,
  RefreshCw,
  Search,
  Send,
  Table2,
  Terminal,
  WrapText,
  X
} from 'lucide-react'
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, lineNumbers } from '@codemirror/view'
import {
  DEFAULT_SHORTCUT_SETTINGS,
  formatShortcutDisplay,
  resolveTabIndexTarget,
  sanitizeShortcutSettings,
  stepCyclicIndex
} from '@shared/shortcuts'
import type {
  DetachedWindowTab,
  DiffReviewDispatchMode,
  FileContentResult,
  FileDiffSummary,
  FileSearchMatch,
  FileTreeEntry,
  VcsFileStatus
} from '@shared/types'
import { canShowDetachedWindowAction } from '@shared/windowParams'
import { useFixedVirtualList } from '../hooks/useVirtualList'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { confirmAction } from '../stores/dialogStore'
import { useLayoutStore } from '../stores/layoutStore'
import { usePluginDockStore } from '../stores/pluginDockStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import {
  makeCommitDiffViewKey,
  makeDiffViewKey,
  useWorkbenchStore,
  type VcsSubTabKind,
  type WorkbenchTab
} from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import {
  editorColorThemeFor,
  findTextMatchesInDoc,
  getCurrentDomTheme,
  getFirstVisibleLineNumber,
  languageExtensionFor,
  normalizeDocNewlines,
  obsidianEditorTheme,
  observeDomTheme,
  parseLineJumpInput,
  readOnlySearchHighlightField,
  setReadOnlySearchHighlightsEffect,
  stepMatchIndex
} from '../utils/codeMirrorShared'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import {
  classifySessionDiffRefreshTrigger,
  LIVE_DIFF_REFRESH_DEBOUNCE_MS
} from '../utils/chatPaneHelpers'
import { resolveEffectiveRightCollapsed } from '../utils/layoutClamp'
import { handleMarkdownLink, isLikelyExternalLocalHref } from '../hooks/markdownLink'
import { copyToClipboard } from '../utils/clipboard'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { hasBlockingModalOpen } from '../utils/modalOverlay'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import {
  buildFileTreeDisplayRows,
  buildVcsStatusMaps,
  computeMinimalTextChange,
  CSV_PREVIEW_MAX_ROWS,
  disambiguateTabLabels,
  getFileExtensionTone,
  isCsvPreviewFile,
  isMarkdownPreviewFile,
  loadMarkdownPreviewViewMode,
  parseCsvPreview,
  resolveEffectiveDiffBinding,
  saveMarkdownPreviewViewMode,
  type CsvPreviewViewMode,
  type MarkdownPreviewViewMode
} from '../utils/workbenchHelpers'
import {
  buildExpandAllChangesConfirmCopy,
  countTestFiles,
  filterOutTestFiles,
  paginateChangeItems,
  stepChangeListLimit,
  VCS_CHANGE_LIST_PAGE_SIZE
} from '../utils/vcsUiHelpers'
import {
  diffReviewCommentsStore,
  formatDiffReviewCommentsMarkdown,
  useDiffReviewCommentsStore
} from '../utils/diffReviewCommentsStore'
import { resolveWorkbenchSubTabAction } from '../utils/workbenchShortcuts'
import { CodeMirrorFindBar, type CodeMirrorFindMode } from './CodeMirrorFindBar'
import { GlobalPluginDock } from './GlobalPluginDock'
import { LazyViewFallback } from './LazyViewFallback'
import { VcsPanel } from './VcsPanel'
import { WorkbenchActivityView } from './WorkbenchActivityView'
import { WorkbenchHubView } from './WorkbenchHubView'

const CodeMirrorDiffView = lazy(() =>
  import('./CodeMirrorDiffView').then((m) => ({
    default: m.CodeMirrorDiffView
  }))
)
const TerminalPanel = lazy(() =>
  import('./TerminalPanel').then((m) => ({
    default: m.TerminalPanel
  }))
)
import { useVisibleBackgroundTasks } from '../hooks/useSessionActivity'
import { isBackgroundTaskActive } from '../utils/backgroundTaskHelpers'
import {
  useSubagentPanelStore,
  type ActivitySelectionTarget
} from '../utils/subagentPanelStore'

const ACTIVITY_BUILTIN_TAB: WorkbenchTab = {
  id: 'builtin:activity',
  kind: 'activity',
  title: '监控'
}
const EMPTY_SUBAGENTS: readonly import('@shared/types').SubagentWorkItem[] = []

const FILE_TREE_ROW_HEIGHT = 28
const DEEP_SEARCH_LIMIT = 40

type OpenFileMenuFn = (
  e: React.MouseEvent,
  relPath: string,
  opts?: {
    line?: number
    isDirectory?: boolean
    extraItems?: Parameters<ReturnType<typeof useContextMenuStore.getState>['openMenu']>[0]['items']
  }
) => void

interface PreviewHighlightConfig {
  startLine?: number
  endLine?: number
  pulsing: boolean
}

const setPreviewHighlightEffect = StateEffect.define<PreviewHighlightConfig>()

const previewHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes)
    for (const effect of tr.effects) {
      if (effect.is(setPreviewHighlightEffect)) {
        const { startLine, endLine, pulsing } = effect.value
        if (!startLine || startLine < 1 || tr.state.doc.lines === 0) {
          next = Decoration.none
        } else {
          const fromLine = Math.min(Math.max(1, startLine), tr.state.doc.lines)
          const toLine = Math.min(Math.max(fromLine, endLine ?? fromLine), tr.state.doc.lines)
          const ranges = []
          const cls = pulsing
            ? 'cm-preview-highlight cm-preview-pulse'
            : 'cm-preview-highlight'
          for (let ln = fromLine; ln <= toLine; ln++) {
            const lineObj = tr.state.doc.line(ln)
            ranges.push(Decoration.line({ class: cls }).range(lineObj.from))
          }
          next = Decoration.set(ranges)
        }
      }
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field)
})

interface VirtualizedFileTreeProps {
  projectId: string
  projectName: string
  projectRootPath: string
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

const VirtualizedFileTree: React.FC<VirtualizedFileTreeProps> = ({
  projectId,
  projectName,
  projectRootPath,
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
      void transport
        .searchProjectFiles(projectId, trimmed, DEEP_SEARCH_LIMIT)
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
  }, [projectId, searchQuery, effectiveChangedOnly])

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

interface ReadOnlyCodePreviewProps {
  projectId: string
  file: FileContentResult
  tab: WorkbenchTab
  lineWrap: boolean
  onToggleLineWrap: () => void
  onRefresh: () => Promise<void>
  initialScrollTop: number
  initialScrollLeft: number
  onScrollChange: (scrollTop: number, scrollLeft: number) => void
  onConsumeJump: (nonce: number) => void
  onOpenFileMenu: OpenFileMenuFn
  onOpenInIde: (line: number) => void
  onOpenLinkedFile: (relPath: string, range?: { startLine?: number; endLine?: number }) => void
  onOpenExternalLinkedFile?: (rawHref: string) => Promise<void>
  onOpenLocalPath?: (absPath: string, opts?: { revealInFolder?: boolean }) => void
  onRevealInTree: () => void
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  onOpenDiff: () => void
  onOpenBlame: () => void
}

function getPreviewBrowserStorage(): Storage | null {
  return typeof window !== 'undefined' ? window.localStorage : null
}

const ReadOnlyCodePreview: React.FC<ReadOnlyCodePreviewProps> = ({
  projectId,
  file,
  tab,
  lineWrap,
  onToggleLineWrap,
  onRefresh,
  initialScrollTop,
  initialScrollLeft,
  onScrollChange,
  onConsumeJump,
  onOpenFileMenu,
  onOpenInIde,
  onOpenLinkedFile,
  onOpenExternalLinkedFile,
  onOpenLocalPath,
  onRevealInTree,
  canOpenExternalIde,
  externalIdeReason,
  onOpenDiff,
  onOpenBlame
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const mdBodyRef = useRef<HTMLDivElement | null>(null)
  const editorViewRef = useRef<EditorView | null>(null)
  const languageCompartmentRef = useRef<Compartment>(new Compartment())
  const wrapCompartmentRef = useRef<Compartment>(new Compartment())
  const mountedRelPathRef = useRef<string>(file.relPath)
  const initialContentRef = useRef({
    relPath: file.relPath,
    content: file.content,
    lineWrap,
    hasPendingJump:
      tab.startLine !== undefined &&
      tab.startLine > 0 &&
      tab.jumpNonce !== undefined &&
      tab.jumpNonce !== tab.jumpConsumedNonce
  })
  initialContentRef.current = {
    relPath: file.relPath,
    content: file.content,
    lineWrap,
    hasPendingJump:
      tab.startLine !== undefined &&
      tab.startLine > 0 &&
      tab.jumpNonce !== undefined &&
      tab.jumpNonce !== tab.jumpConsumedNonce
  }

  const onScrollChangeRef = useRef(onScrollChange)
  onScrollChangeRef.current = onScrollChange
  const onOpenFileMenuRef = useRef(onOpenFileMenu)
  onOpenFileMenuRef.current = onOpenFileMenu
  const onConsumeJumpRef = useRef(onConsumeJump)
  onConsumeJumpRef.current = onConsumeJump
  const jumpConsumedNonceRef = useRef<number | undefined>(tab.jumpConsumedNonce)
  if (tab.jumpConsumedNonce !== undefined) {
    jumpConsumedNonceRef.current = tab.jumpConsumedNonce
  }
  const latestScrollRef = useRef({ scrollTop: initialScrollTop, scrollLeft: initialScrollLeft })
  const pulseTimerRef = useRef<number | null>(null)

  const [refreshing, setRefreshing] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findMode, setFindMode] = useState<CodeMirrorFindMode>('find')
  const [findQuery, setFindQuery] = useState('')
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findActiveIndex, setFindActiveIndex] = useState(-1)
  const findActiveIndexRef = useRef(-1)
  findActiveIndexRef.current = findActiveIndex

  const isCsvFile = useMemo(() => isCsvPreviewFile(file.relPath), [file.relPath])
  const isMarkdownFile = useMemo(() => isMarkdownPreviewFile(file.relPath), [file.relPath])
  const [csvViewMode, setCsvViewMode] = useState<CsvPreviewViewMode>('table')
  const [csvPage, setCsvPage] = useState(1)
  const [markdownViewMode, setMarkdownViewMode] = useState<MarkdownPreviewViewMode>(() =>
    loadMarkdownPreviewViewMode(getPreviewBrowserStorage())
  )
  const [expandedMdCodeBlocks, setExpandedMdCodeBlocks] = useState<Record<number, boolean>>({})

  useEffect(() => {
    setCsvPage(1)
    setExpandedMdCodeBlocks({})
    if (isMarkdownFile) {
      setMarkdownViewMode(loadMarkdownPreviewViewMode(getPreviewBrowserStorage()))
    }
  }, [file.relPath, file.content, isMarkdownFile])

  const isShowingCsvTable = isCsvFile && csvViewMode === 'table'
  const isShowingMarkdownPreview = isMarkdownFile && markdownViewMode === 'rendered'
  const isSourceView = !isShowingCsvTable && !isShowingMarkdownPreview

  const handleSelectMarkdownViewMode = useCallback((nextMode: MarkdownPreviewViewMode) => {
    setMarkdownViewMode(nextMode)
    saveMarkdownPreviewViewMode(getPreviewBrowserStorage(), nextMode)
  }, [])

  const csvData = useMemo(
    () =>
      isShowingCsvTable
        ? parseCsvPreview(file.content, { maxRows: CSV_PREVIEW_MAX_ROWS, page: csvPage })
        : null,
    [isShowingCsvTable, file.content, csvPage]
  )

  const renderedMarkdownHtml = useMemo(
    () =>
      isShowingMarkdownPreview
        ? renderSafeMarkdownHtml(file.content, { expandedCodeBlocks: expandedMdCodeBlocks })
        : '',
    [isShowingMarkdownPreview, file.content, expandedMdCodeBlocks]
  )

  const applyPreviewJumpAndPulse = useCallback(
    (editorView: EditorView, opts?: { requestMeasure?: boolean }): (() => void) | void => {
      const isFreshJump =
        tab.startLine !== undefined &&
        tab.startLine > 0 &&
        tab.jumpNonce !== undefined &&
        tab.jumpNonce !== jumpConsumedNonceRef.current

      editorView.dispatch({
        effects: setPreviewHighlightEffect.of({
          startLine: tab.startLine,
          endLine: tab.endLine,
          pulsing: isFreshJump
        })
      })

      if (!isFreshJump || !tab.startLine || tab.jumpNonce === undefined) {
        if (opts?.requestMeasure) {
          const measureRaf = window.requestAnimationFrame(() => {
            if (editorViewRef.current === editorView) {
              editorView.requestMeasure()
            }
          })
          return () => window.cancelAnimationFrame(measureRaf)
        }
        return
      }

      const nonce = tab.jumpNonce
      const targetStartLine = tab.startLine
      const targetEndLine = tab.endLine
      const clampedLine = Math.min(Math.max(1, targetStartLine), Math.max(1, editorView.state.doc.lines))
      const lineObj = editorView.state.doc.line(clampedLine)
      const rafId = window.requestAnimationFrame(() => {
        if (editorViewRef.current !== editorView) return
        if (opts?.requestMeasure) {
          editorView.requestMeasure()
        }
        editorView.dispatch({
          effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' })
        })
        jumpConsumedNonceRef.current = nonce
        onConsumeJumpRef.current(nonce)
      })

      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current)
      }
      pulseTimerRef.current = window.setTimeout(() => {
        pulseTimerRef.current = null
        if (editorViewRef.current === editorView) {
          editorView.dispatch({
            effects: setPreviewHighlightEffect.of({
              startLine: targetStartLine,
              endLine: targetEndLine,
              pulsing: false
            })
          })
        }
      }, 1200)

      return () => {
        window.cancelAnimationFrame(rafId)
      }
    },
    [tab.startLine, tab.endLine, tab.jumpNonce]
  )
  const applyPreviewJumpAndPulseRef = useRef(applyPreviewJumpAndPulse)
  applyPreviewJumpAndPulseRef.current = applyPreviewJumpAndPulse

  useEffect(() => {
    if (!isSourceView) {
      setFindOpen(false)
      const editorView = editorViewRef.current
      if (editorView) {
        editorView.dispatch({
          effects: setReadOnlySearchHighlightsEffect.of({ matches: [], activeIndex: -1 })
        })
      }
      return
    }
    const editorView = editorViewRef.current
    if (!editorView) return
    return applyPreviewJumpAndPulseRef.current(editorView, { requestMeasure: true })
  }, [isSourceView])

  // Switch back to source view automatically when an explicit fresh line jump arrives (without overwriting saved Markdown pref)
  useEffect(() => {
    const isFreshJump =
      tab.startLine !== undefined &&
      tab.startLine > 0 &&
      tab.jumpNonce !== undefined &&
      tab.jumpNonce !== jumpConsumedNonceRef.current
    if (!isFreshJump) return
    if (isMarkdownFile && markdownViewMode === 'rendered') {
      setMarkdownViewMode('source')
    } else if (isCsvFile && csvViewMode === 'table') {
      setCsvViewMode('source')
    }
  }, [tab.startLine, tab.jumpNonce, isMarkdownFile, isCsvFile, markdownViewMode, csvViewMode])

  const handlePreviewMarkdownClick = useCallback(
    async (e: React.MouseEvent<HTMLDivElement>) => {
      const targetEl = e.target as HTMLElement
      const collapseBtn = targetEl.closest(
        'button[data-toggle-code-collapse="1"]'
      ) as HTMLButtonElement | null
      if (collapseBtn) {
        e.preventDefault()
        e.stopPropagation()
        const idx = Number.parseInt(collapseBtn.dataset.codeIndex ?? '', 10)
        if (Number.isInteger(idx) && idx >= 0) {
          setExpandedMdCodeBlocks((prev) => ({ ...prev, [idx]: !prev[idx] }))
        }
        return
      }
      const copyBtn = targetEl.closest('button[data-copy-code="1"]') as HTMLButtonElement | null
      if (copyBtn) {
        e.preventDefault()
        e.stopPropagation()
        const codeEl = copyBtn.closest('.md-code-block')?.querySelector('pre code')
        const text = codeEl?.textContent ?? ''
        if (text) {
          const ok = await copyToClipboard(text)
          pushToast({
            message: ok ? '已复制代码块' : '复制代码块失败',
            tone: ok ? 'success' : 'error',
            durationMs: 1800
          })
        }
        return
      }
      try {
        await handleMarkdownLink(
          e,
          projectId,
          (relPath, range) => {
            onOpenLinkedFile(relPath, range)
          },
          {
            baseFileRelPath: file.relPath,
            ...(onOpenExternalLinkedFile ? { openExternalFile: onOpenExternalLinkedFile } : {})
          }
        )
      } catch (err) {
        pushToast({
          message: `无法打开文档链接：${err instanceof Error ? err.message : String(err)}`,
          tone: 'warn',
          durationMs: 2800
        })
      }
    },
    [projectId, file.relPath, onOpenLinkedFile, onOpenExternalLinkedFile]
  )

  const normalizedText = useMemo(() => normalizeDocNewlines(file.content), [file.content])
  const totalDocLines = useMemo(() => {
    if (!normalizedText) return 1
    let count = 1
    for (let i = 0; i < normalizedText.length; i++) {
      if (normalizedText.charCodeAt(i) === 10) count++
    }
    return count
  }, [normalizedText])

  const findMatches = useMemo(() => {
    if (!findOpen) return []
    if (parseLineJumpInput(findQuery, totalDocLines, findMode === 'goto') !== null) return []
    return findTextMatchesInDoc(normalizedText, findQuery, {
      caseSensitive: findCaseSensitive
    })
  }, [findOpen, findQuery, findMode, findCaseSensitive, normalizedText, totalDocLines])

  // Mount read-only syntax-highlighted CM6 EditorView once per preview tab
  useEffect(() => {
    const container = hostRef.current
    if (!container) return

    const initial = initialContentRef.current
    const langCompartment = new Compartment()
    const wrapCompartment = new Compartment()
    const themeCompartment = new Compartment()
    languageCompartmentRef.current = langCompartment
    wrapCompartmentRef.current = wrapCompartment
    mountedRelPathRef.current = initial.relPath

    const state = EditorState.create({
      doc: normalizeDocNewlines(initial.content),
      extensions: [
        lineNumbers(),
        themeCompartment.of(editorColorThemeFor(getCurrentDomTheme())),
        obsidianEditorTheme,
        langCompartment.of(languageExtensionFor(initial.relPath)),
        wrapCompartment.of(initial.lineWrap ? EditorView.lineWrapping : []),
        previewHighlightField,
        readOnlySearchHighlightField,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false)
      ]
    })

    const editorView = new EditorView({ state, parent: container })
    editorViewRef.current = editorView
    const scrollDom = editorView.scrollDOM

    const restoreScroll = () => {
      if (latestScrollRef.current.scrollTop > 0) {
        scrollDom.scrollTop = latestScrollRef.current.scrollTop
      }
      if (latestScrollRef.current.scrollLeft > 0) {
        scrollDom.scrollLeft = latestScrollRef.current.scrollLeft
      }
    }

    // Skip mount scroll restoration when an unconsumed jump-to-line target is pending
    let restoreRaf: number | null = null
    if (!initial.hasPendingJump) {
      restoreScroll()
      restoreRaf = window.requestAnimationFrame(restoreScroll)
    }

    let scrollRaf: number | null = null
    const handleScroll = () => {
      if (!scrollDom.isConnected) return
      latestScrollRef.current = {
        scrollTop: scrollDom.scrollTop,
        scrollLeft: scrollDom.scrollLeft
      }
      if (scrollRaf !== null) return
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = null
        onScrollChangeRef.current(
          latestScrollRef.current.scrollTop,
          latestScrollRef.current.scrollLeft
        )
      })
    }
    scrollDom.addEventListener('scroll', handleScroll, { passive: true })

    const unobserveTheme = observeDomTheme((nextTheme) => {
      editorView.dispatch({
        effects: themeCompartment.reconfigure(editorColorThemeFor(nextTheme))
      })
    })

    return () => {
      unobserveTheme()
      if (restoreRaf !== null) {
        window.cancelAnimationFrame(restoreRaf)
      }
      if (scrollRaf !== null) {
        window.cancelAnimationFrame(scrollRaf)
        scrollRaf = null
      }
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current)
        pulseTimerRef.current = null
      }
      // Flush cached scroll ref rather than reading scrollTop from a detached DOM node
      onScrollChangeRef.current(
        latestScrollRef.current.scrollTop,
        latestScrollRef.current.scrollLeft
      )
      scrollDom.removeEventListener('scroll', handleScroll)
      editorView.destroy()
      if (editorViewRef.current === editorView) {
        editorViewRef.current = null
      }
    }
  }, [tab.id])

  // Dynamically reconfigure lineWrapping without remounting EditorView
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return
    editorView.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(lineWrap ? EditorView.lineWrapping : [])
    })
  }, [lineWrap])

  // Incremental content/language update without destroying EditorView
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return

    const prevText = editorView.state.doc.toString()
    const nextText = normalizeDocNewlines(file.content)
    const change = computeMinimalTextChange(prevText, nextText)
    const pathChanged = mountedRelPathRef.current !== file.relPath
    if (!change && !pathChanged) return

    const effects = []
    if (pathChanged) {
      mountedRelPathRef.current = file.relPath
      effects.push(languageCompartmentRef.current.reconfigure(languageExtensionFor(file.relPath)))
    }
    editorView.dispatch({
      changes: change ?? undefined,
      effects: effects.length > 0 ? effects : undefined
    })
  }, [file.relPath, file.content])

  const isSourceViewRef = useRef(isSourceView)
  isSourceViewRef.current = isSourceView

  // Apply line highlight & one-shot jump with 1.2s pulse; consume jumpNonce INSIDE rAF after scrolling
  // and exclude tab.jumpConsumedNonce from deps so same-frame cleanup never cancels rAF or pulse.
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView || !isSourceViewRef.current) return
    return applyPreviewJumpAndPulseRef.current(editorView)
  }, [tab.id, tab.startLine, tab.endLine, tab.jumpNonce])

  // Sync read-only search highlight decorations in CM6
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return
    if (!findOpen || !isSourceView || findMatches.length === 0) {
      findActiveIndexRef.current = -1
      setFindActiveIndex(-1)
      editorView.dispatch({
        effects: setReadOnlySearchHighlightsEffect.of({ matches: [], activeIndex: -1 })
      })
      return
    }
    const prevIdx = findActiveIndexRef.current
    const nextIdx = prevIdx >= 0 && prevIdx < findMatches.length ? prevIdx : 0
    findActiveIndexRef.current = nextIdx
    setFindActiveIndex(nextIdx)
    editorView.dispatch({
      effects: setReadOnlySearchHighlightsEffect.of({
        matches: findMatches,
        activeIndex: nextIdx
      })
    })
  }, [findOpen, isSourceView, findMatches])

  const openFindBar = useCallback((mode: CodeMirrorFindMode) => {
    setFindMode(mode)
    if (mode === 'goto') {
      setFindQuery((prev) => (prev.trim().startsWith(':') ? prev : ':'))
    }
    setFindOpen(true)
    setFindFocusNonce((n) => n + 1)
  }, [])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
    const editorView = editorViewRef.current
    if (editorView) {
      editorView.dispatch({
        effects: setReadOnlySearchHighlightsEffect.of({ matches: [], activeIndex: -1 })
      })
      editorView.focus()
    }
  }, [])

  const handleStepFindMatch = useCallback(
    (direction: 'prev' | 'next') => {
      const editorView = editorViewRef.current
      if (!editorView) return
      const nextIdx = stepMatchIndex(findActiveIndex, findMatches.length, direction)
      if (nextIdx < 0) return
      const target = findMatches[nextIdx]
      setFindActiveIndex(nextIdx)
      editorView.dispatch({
        effects: [
          setReadOnlySearchHighlightsEffect.of({ matches: findMatches, activeIndex: nextIdx }),
          EditorView.scrollIntoView(target.from, { y: 'center' })
        ]
      })
    },
    [findActiveIndex, findMatches]
  )

  const handleJumpToLine = useCallback((lineNumber: number) => {
    const editorView = editorViewRef.current
    if (!editorView || editorView.state.doc.lines === 0) return
    const clampedLine = Math.min(Math.max(1, lineNumber), editorView.state.doc.lines)
    const lineObj = editorView.state.doc.line(clampedLine)
    editorView.dispatch({
      effects: [
        setPreviewHighlightEffect.of({
          startLine: clampedLine,
          endLine: clampedLine,
          pulsing: true
        }),
        EditorView.scrollIntoView(lineObj.from, { y: 'center' })
      ]
    })
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current)
    }
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null
      if (editorViewRef.current === editorView) {
        editorView.dispatch({
          effects: setPreviewHighlightEffect.of({
            startLine: clampedLine,
            endLine: clampedLine,
            pulsing: false
          })
        })
      }
    }, 1200)
  }, [])

  // Keyboard shortcuts inside preview pane: Ctrl+F (find) & Ctrl+G (goto line)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      const lower = e.key.toLowerCase()
      if (lower !== 'f' && lower !== 'g') return
      if (hasBlockingModalOpen({ ownEscapeLayerCount: findOpen ? 1 : 0 })) {
        return
      }
      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      if (!targetEl || !rootRef.current?.contains(targetEl)) return
      if (!isSourceView) return
      e.preventDefault()
      e.stopPropagation()
      openFindBar(lower === 'g' ? 'goto' : 'find')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [findOpen, openFindBar, isSourceView])

  const isExternalFile = Boolean(tab.isExternal || file.isExternal)
  const displayPath = isExternalFile ? file.absPath || file.relPath : file.relPath

  const handleCopyRelPath = () => {
    void navigator.clipboard
      .writeText(displayPath)
      .then(() => {
        pushToast({
          message: isExternalFile ? `已复制文件路径：${displayPath}` : `已复制相对路径：${displayPath}`,
          tone: 'success',
          durationMs: 2000
        })
      })
      .catch(() => {
        pushToast({
          message: isExternalFile ? '复制文件路径失败' : '复制相对路径失败',
          tone: 'error',
          durationMs: 2400
        })
      })
  }

  const handleManualRefresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void onRefresh()
      .catch((err) => {
        pushToast({
          message: `刷新文件失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 2800
        })
      })
      .finally(() => setRefreshing(false))
  }

  const resolveIdeTargetLine = (): number =>
    tab.startLine ?? getFirstVisibleLineNumber(editorViewRef.current)

  return (
    <div ref={rootRef} className="preview-pane-root" data-diff-view="1" tabIndex={-1}>
      <div
        className="workbench-subbar"
        onContextMenu={(e) => {
          if (isExternalFile) return
          onOpenFileMenu(e, file.relPath, { line: resolveIdeTargetLine() })
        }}
      >
        <span className="ellipsis" style={{ fontFamily: 'var(--mono)', fontSize: 12 }} title={displayPath}>
          {isExternalFile && (
            <span className="badge" style={{ marginRight: 6, verticalAlign: 'middle' }}>
              工作区外
            </span>
          )}
          {displayPath}{' '}
          <span style={{ color: 'var(--text-2)' }}>
            ({file.lineCount} 行 · {file.lineEnding}
            {file.encoding && file.encoding !== 'utf-8' ? ` · ${file.encoding.toUpperCase()}` : ''})
          </span>
        </span>
        <div className="workbench-subbar-actions">
          {isCsvFile && (
            <div className="preview-view-switch" role="tablist" aria-label="CSV 视图模式">
              <button
                type="button"
                role="tab"
                aria-selected={csvViewMode === 'table'}
                className={`preview-view-switch-btn${csvViewMode === 'table' ? ' is-active' : ''}`}
                title="只读 CSV 表格视图（按 500 行分页截断保护）"
                onClick={() => setCsvViewMode('table')}
              >
                <Table2 size={12} />
                <span>表格</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={csvViewMode === 'source'}
                className={`preview-view-switch-btn${csvViewMode === 'source' ? ' is-active' : ''}`}
                title="查看原始 CSV 文本"
                onClick={() => setCsvViewMode('source')}
              >
                <Code2 size={12} />
                <span>源码</span>
              </button>
            </div>
          )}
          {isMarkdownFile && (
            <div className="preview-view-switch" role="tablist" aria-label="Markdown 视图模式">
              <button
                type="button"
                role="tab"
                aria-selected={markdownViewMode === 'rendered'}
                className={`preview-view-switch-btn${
                  markdownViewMode === 'rendered' ? ' is-active' : ''
                }`}
                title="渲染预览（自动记住偏好）"
                onClick={() => handleSelectMarkdownViewMode('rendered')}
              >
                <Eye size={12} />
                <span>预览</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={markdownViewMode === 'source'}
                className={`preview-view-switch-btn${
                  markdownViewMode === 'source' ? ' is-active' : ''
                }`}
                title="源码视图（自动记住偏好）"
                onClick={() => handleSelectMarkdownViewMode('source')}
              >
                <Code2 size={12} />
                <span>源码</span>
              </button>
            </div>
          )}
          {isSourceView && (
            <>
              <button
                type="button"
                className={`icon-btn icon-btn-sm ${findOpen ? 'is-active' : ''}`}
                title="文件内只读查找 (Ctrl+F) / 跳行 (Ctrl+G)"
                aria-label="文件内查找"
                aria-pressed={findOpen}
                onClick={() => (findOpen ? closeFindBar() : openFindBar('find'))}
              >
                <Search size={13} />
              </button>
              <button
                type="button"
                className={`icon-btn icon-btn-sm ${lineWrap ? 'is-active' : ''}`}
                title={lineWrap ? '关闭自动换行' : '开启自动换行'}
                aria-label="切换自动换行"
                aria-pressed={lineWrap}
                onClick={onToggleLineWrap}
              >
                <WrapText size={13} />
              </button>
            </>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="刷新文件内容"
            aria-label="刷新文件内容"
            disabled={refreshing}
            onClick={handleManualRefresh}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
          </button>
          {!isExternalFile && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在文件树中定位此文件"
              aria-label="在文件树中定位此文件"
              onClick={onRevealInTree}
            >
              <FolderSearch size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={isExternalFile ? '复制完整路径' : '复制相对路径'}
            aria-label={isExternalFile ? '复制完整路径' : '复制相对路径'}
            onClick={handleCopyRelPath}
          >
            <Copy size={13} />
          </button>
          {isExternalFile ? (
            onOpenLocalPath && file.absPath ? (
              <>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title="在系统文件夹中显示"
                  aria-label="在系统文件夹中显示"
                  onClick={() => onOpenLocalPath(file.absPath, { revealInFolder: true })}
                >
                  <FolderOpen size={13} />
                </button>
                <button
                  type="button"
                  className="ghost"
                  title={`使用系统默认应用打开 ${file.absPath}`}
                  onClick={() => onOpenLocalPath(file.absPath)}
                >
                  <ExternalLink size={12} />
                  打开
                </button>
              </>
            ) : null
          ) : (
            <>
              <button
                type="button"
                className="ghost"
                disabled={!canOpenExternalIde}
                title={
                  canOpenExternalIde
                    ? `在外部 IDE 打开 ${file.relPath}`
                    : externalIdeReason ?? '远端策略已禁用外部 IDE'
                }
                onClick={() => onOpenInIde(resolveIdeTargetLine())}
              >
                <ExternalLink size={12} />
                IDE
              </button>
              <button type="button" onClick={onOpenDiff}>
                <FileDiff size={12} />
                内联 Diff
              </button>
              <button type="button" onClick={onOpenBlame}>
                <History size={12} />
                历史
              </button>
            </>
          )}
        </div>
      </div>

      {isSourceView && (
        <CodeMirrorFindBar
          open={findOpen}
          focusNonce={findFocusNonce}
          mode={findMode}
          query={findQuery}
          caseSensitive={findCaseSensitive}
          matches={findMatches}
          activeIndex={findActiveIndex}
          totalLines={totalDocLines}
          onQueryChange={setFindQuery}
          onToggleCaseSensitive={() => setFindCaseSensitive((v) => !v)}
          onStepMatch={handleStepFindMatch}
          onJumpToLine={handleJumpToLine}
          onClose={closeFindBar}
        />
      )}

      {file.truncated && (
        <div className="preview-truncated-banner">
          <span className="preview-truncated-text">
            <AlertTriangle size={13} />
            文件体积超出预览上限，已截断至前部内容（当前显示 {file.lineCount} 行）。
          </span>
          <button
            type="button"
            className="ghost"
            disabled={!canOpenExternalIde}
            title={
              canOpenExternalIde
                ? `在外部 IDE 打开完整文件 ${file.relPath}`
                : externalIdeReason ?? '远端策略已禁用外部 IDE'
            }
            onClick={() => onOpenInIde(resolveIdeTargetLine())}
          >
            <ExternalLink size={12} />
            在外部 IDE 查看完整文件
          </button>
        </div>
      )}

      {isShowingCsvTable && csvData && (
        <div className="preview-csv-root">
          {csvData.truncated && (
            <div className="preview-csv-pagination-bar" role="status">
              <span className="preview-csv-pagination-info">
                <AlertTriangle size={12} aria-hidden="true" />
                <span>
                  共 {csvData.totalDataRows.toLocaleString()} 行数据，按每页 {csvData.pageSize} 行截断渲染（当前第{' '}
                  {((csvData.page - 1) * csvData.pageSize + 1).toLocaleString()}–
                  {((csvData.page - 1) * csvData.pageSize + csvData.rows.length).toLocaleString()} 行）
                </span>
              </span>
              {csvData.totalPages > 1 && (
                <div className="preview-csv-pager" role="navigation" aria-label="CSV 分页">
                  <button
                    type="button"
                    className="ghost"
                    disabled={csvData.page <= 1}
                    aria-label="上一页"
                    onClick={() => setCsvPage((p) => Math.max(1, p - 1))}
                  >
                    <ChevronLeft size={12} />
                    <span>上一页</span>
                  </button>
                  <span className="preview-csv-page-readout">
                    {csvData.page} / {csvData.totalPages}
                  </span>
                  <button
                    type="button"
                    className="ghost"
                    disabled={csvData.page >= csvData.totalPages}
                    aria-label="下一页"
                    onClick={() => setCsvPage((p) => Math.min(csvData.totalPages, p + 1))}
                  >
                    <span>下一页</span>
                    <ChevronRight size={12} />
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="preview-csv-scroll scroll-area">
            {csvData.columnCount === 0 ? (
              <div className="preview-csv-empty">当前 CSV 文件为空</div>
            ) : (
              <table className="preview-csv-table">
                <thead>
                  <tr>
                    <th className="preview-csv-rownum" scope="col">
                      #
                    </th>
                    {Array.from({ length: csvData.columnCount }, (_, colIdx) => (
                      <th key={`h-${colIdx}`} scope="col" title={csvData.headers[colIdx] ?? ''}>
                        {csvData.headers[colIdx] || `Col ${colIdx + 1}`}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {csvData.rows.length === 0 ? (
                    <tr>
                      <td className="preview-csv-empty-row" colSpan={csvData.columnCount + 1}>
                        仅包含表头，无数据行
                      </td>
                    </tr>
                  ) : (
                    csvData.rows.map((row, rIdx) => {
                      const rowNumber = (csvData.page - 1) * csvData.pageSize + rIdx + 1
                      return (
                        <tr key={`r-${rowNumber}`}>
                          <td className="preview-csv-rownum">{rowNumber}</td>
                          {Array.from({ length: csvData.columnCount }, (_, colIdx) => {
                            const cell = row[colIdx] ?? ''
                            return (
                              <td key={`c-${rowNumber}-${colIdx}`} title={cell || undefined}>
                                {cell}
                              </td>
                            )
                          })}
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {isShowingMarkdownPreview && (
        <div
          className="preview-markdown-scroll scroll-area"
          onClick={(e) => void handlePreviewMarkdownClick(e)}
        >
          <div
            ref={mdBodyRef}
            className="md-body preview-markdown-body"
            dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
          />
        </div>
      )}

      <div
        ref={hostRef}
        className="preview-cm-host"
        style={{ display: isSourceView ? undefined : 'none' }}
        onContextMenu={(e) => {
          const editorView = editorViewRef.current
          let lineNo = resolveIdeTargetLine()
          if (editorView) {
            const pos = editorView.posAtCoords({ x: e.clientX, y: e.clientY })
            if (pos !== null) {
              lineNo = editorView.state.doc.lineAt(pos).number
            }
          }
          onOpenFileMenuRef.current(e, file.relPath, { line: lineNo })
        }}
      />
    </div>
  )
}

export interface RightWorkbenchProps {
  isDetachedWindow?: boolean
}

export const RightWorkbench: React.FC<RightWorkbenchProps> = ({ isDetachedWindow = false }) => {
  const {
    projects,
    sessions,
    selectedProjectId,
    activeSessionId,
    settings,
    updateSettings,
    selectSession
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      settings: s.settings,
      updateSettings: s.updateSettings,
      selectSession: s.selectSession
    }))
  )
  const { enabledPluginCount, pluginDockCollapsed, setPluginDockCollapsed } = usePluginDockStore(
    useShallow((s) => ({
      enabledPluginCount: s.plugins.filter((p) => p.enabled).length,
      pluginDockCollapsed: s.dockSettings.collapsed,
      setPluginDockCollapsed: s.setCollapsed
    }))
  )
  const {
    rightCollapsed,
    zeroProjectRightExpanded,
    remotePluginDockExpanded,
    setRemotePluginDockExpanded
  } = useLayoutStore(
    useShallow((s) => ({
      rightCollapsed: s.rightCollapsed,
      zeroProjectRightExpanded: s.zeroProjectRightExpanded,
      remotePluginDockExpanded: s.remotePluginDockExpanded,
      setRemotePluginDockExpanded: s.setRemotePluginDockExpanded
    }))
  )
  const isWorkbenchVisible =
    isDetachedWindow ||
    !resolveEffectiveRightCollapsed(projects.length > 0, rightCollapsed, zeroProjectRightExpanded)
  const shortcuts = useMemo(
    () =>
      settings?.shortcuts ? sanitizeShortcutSettings(settings.shortcuts) : DEFAULT_SHORTCUT_SETTINGS,
    [settings?.shortcuts]
  )
  const { openMenu, launchExternalIde } = useContextMenuStore(
    useShallow((s) => ({
      openMenu: s.openMenu,
      launchExternalIde: s.launchExternalIde
    }))
  )
  const caps = useRemoteCapabilities()
  const isLocalElectron = hasLocalIpcBridge()
  const {
    selectedProjectState,
    sessionDiffsBySession,
    editorLineWrap,
    diffCollapseUnchanged,
    toggleEditorLineWrap: toggleStoreEditorLineWrap,
    toggleDiffCollapseUnchanged: toggleStoreDiffCollapseUnchanged,
    refreshSessionDiffs: refreshStoreSessionDiffs,
    ensureProject,
    setActiveTab,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    closeAllClosableTabs,
    setTabScroll,
    markTabJumpConsumed,
    loadDirectory,
    refreshDirectoryTree,
    toggleDirectory,
    collapseDirectory,
    collapseAllDirectories,
    revealFileInTree,
    clearRevealRequest,
    openFilePreview,
    openExternalFilePreview,
    refreshFilePreview,
    rehydratePreviewTab,
    openDiffTab,
    refreshDiffTab,
    rehydrateDiffTab,
    updateDiffView,
    refreshVcs,
    refreshVcsStatusSilently,
    setVcsSubTab,
    loadFileHistoryAndBlame,
    setActiveTerminal
  } = useWorkbenchStore(
    useShallow((s) => ({
      selectedProjectState: selectedProjectId ? s.byProject[selectedProjectId] : undefined,
      sessionDiffsBySession: s.sessionDiffsBySession,
      editorLineWrap: s.editorLineWrap,
      diffCollapseUnchanged: s.diffCollapseUnchanged,
      toggleEditorLineWrap: s.toggleEditorLineWrap,
      toggleDiffCollapseUnchanged: s.toggleDiffCollapseUnchanged,
      refreshSessionDiffs: s.refreshSessionDiffs,
      ensureProject: s.ensureProject,
      setActiveTab: s.setActiveTab,
      closeTab: s.closeTab,
      closeOtherTabs: s.closeOtherTabs,
      closeTabsToRight: s.closeTabsToRight,
      closeAllClosableTabs: s.closeAllClosableTabs,
      setTabScroll: s.setTabScroll,
      markTabJumpConsumed: s.markTabJumpConsumed,
      loadDirectory: s.loadDirectory,
      refreshDirectoryTree: s.refreshDirectoryTree,
      toggleDirectory: s.toggleDirectory,
      collapseDirectory: s.collapseDirectory,
      collapseAllDirectories: s.collapseAllDirectories,
      revealFileInTree: s.revealFileInTree,
      clearRevealRequest: s.clearRevealRequest,
      openFilePreview: s.openFilePreview,
      openExternalFilePreview: s.openExternalFilePreview,
      refreshFilePreview: s.refreshFilePreview,
      rehydratePreviewTab: s.rehydratePreviewTab,
      openDiffTab: s.openDiffTab,
      refreshDiffTab: s.refreshDiffTab,
      rehydrateDiffTab: s.rehydrateDiffTab,
      updateDiffView: s.updateDiffView,
      refreshVcs: s.refreshVcs,
      refreshVcsStatusSilently: s.refreshVcsStatusSilently,
      setVcsSubTab: s.setVcsSubTab,
      loadFileHistoryAndBlame: s.loadFileHistoryAndBlame,
      setActiveTerminal: s.setActiveTerminal
    }))
  )

  const [rehydrateError, setRehydrateError] = useState<string | null>(null)
  const [rehydrateNonce, setRehydrateNonce] = useState(0)
  const [mountedTerminalProjectIds, setMountedTerminalProjectIds] = useState<string[]>([])
  const [terminalActivateNonceByProject, setTerminalActivateNonceByProject] = useState<
    Record<string, number>
  >({})
  const [allTabsMenuOpen, setAllTabsMenuOpen] = useState(false)
  const [hideHubTestFiles, setHideHubTestFiles] = useState(false)
  const [dispatchingReviewComments, setDispatchingReviewComments] = useState(false)
  const commentsByProject = useDiffReviewCommentsStore((s) => s.byProject)

  const tabScrollRef = useRef<HTMLDivElement | null>(null)
  const activeTabElRef = useRef<HTMLDivElement | null>(null)
  const allTabsWrapRef = useRef<HTMLDivElement | null>(null)
  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const vcsInitLoadedRef = useRef<Set<string>>(new Set())
  const notifiedDowngradeTabsRef = useRef<Set<string>>(new Set())
  const dispatchingCommentsRef = useRef(false)
  const mountedRef = useRef(true)
  const lastRehydrateTargetRef = useRef('')
  const failedRehydrateAttemptRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const toggleEditorLineWrap = useCallback(() => {
    toggleStoreEditorLineWrap()
    if (caps.canModifyHostSettings && settings?.workbench) {
      const next = !editorLineWrap
      void updateSettings({
        workbench: {
          ...settings.workbench,
          diffLineWrap: next
        }
      }).catch(() => {})
    }
  }, [
    toggleStoreEditorLineWrap,
    caps.canModifyHostSettings,
    settings?.workbench,
    editorLineWrap,
    updateSettings
  ])

  const toggleDiffCollapseUnchanged = useCallback(() => {
    toggleStoreDiffCollapseUnchanged()
    if (caps.canModifyHostSettings && settings?.workbench) {
      const next = !diffCollapseUnchanged
      void updateSettings({
        workbench: {
          ...settings.workbench,
          diffCollapseUnchanged: next
        }
      }).catch(() => {})
    }
  }, [
    toggleStoreDiffCollapseUnchanged,
    caps.canModifyHostSettings,
    settings?.workbench,
    diffCollapseUnchanged,
    updateSettings
  ])

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null
  // Only bind a session to this project's Diff when that session ACTUALLY belongs to selectedProject!
  const projectScopedSessionId =
    sessions.find((s) => s.id === activeSessionId && s.projectId === selectedProjectId)?.id ?? null

  const selectedProjectSessionIdsKey = selectedProject
    ? sessions
        .filter((s) => s.projectId === selectedProject.id)
        .map((s) => s.id)
        .sort()
        .join('\u0000')
    : ''
  const validProjectSessionIds = useMemo(
    () => new Set(selectedProjectSessionIdsKey ? selectedProjectSessionIdsKey.split('\u0000') : []),
    [selectedProjectSessionIdsKey]
  )

  const projectState = selectedProject ? selectedProjectState : undefined
  const tabs = useMemo(() => projectState?.tabs ?? [], [projectState?.tabs])
  const activeTabId = projectState?.activeTabId ?? 'builtin:hub'
  const rawActiveTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]

  const scopedSubagents = useSubagentPanelStore((s) =>
    !isDetachedWindow && projectScopedSessionId
      ? s.bySession[projectScopedSessionId]?.snapshot?.subagents ?? EMPTY_SUBAGENTS
      : EMPTY_SUBAGENTS
  )
  const scopedBackgroundTasks = useVisibleBackgroundTasks(
    !isDetachedWindow ? projectScopedSessionId : null
  )
  const scopedActiveActivityCount = useMemo(() => {
    const activeSubs = scopedSubagents.filter(
      (item) => item.status === 'running' || item.status === 'starting'
    ).length
    const activeTasks = scopedBackgroundTasks.filter((t) =>
      isBackgroundTaskActive(t.status)
    ).length
    return activeSubs + activeTasks
  }, [scopedSubagents, scopedBackgroundTasks])
  const scopedTotalActivityCount = scopedSubagents.length + scopedBackgroundTasks.length

  const disambigLabels = useMemo(() => disambiguateTabLabels(tabs), [tabs])
  const builtinTabs = useMemo(
    () =>
      tabs.filter(
        (t) =>
          t.id.startsWith('builtin:') &&
          t.kind !== 'hub' &&
          (!isDetachedWindow || t.kind !== 'plugins')
      ),
    [tabs, isDetachedWindow]
  )
  const showActivityTab =
    !isDetachedWindow && (activeTabId === 'builtin:activity' || scopedTotalActivityCount > 0)
  const visibleBuiltinTabs = useMemo(
    () => (showActivityTab ? [...builtinTabs, ACTIVITY_BUILTIN_TAB] : builtinTabs),
    [builtinTabs, showActivityTab]
  )
  const activeTab =
    isDetachedWindow && rawActiveTab?.kind === 'plugins'
      ? tabs.find((t) => t.id === 'builtin:hub') ?? builtinTabs[0] ?? rawActiveTab
      : isDetachedWindow && activeTabId === 'builtin:activity'
        ? tabs.find((t) => t.id === 'builtin:hub') ?? builtinTabs[0] ?? rawActiveTab
        : !isDetachedWindow && activeTabId === 'builtin:activity'
          ? ACTIVITY_BUILTIN_TAB
          : rawActiveTab
  const closableTabs = useMemo(() => tabs.filter((t) => !t.id.startsWith('builtin:')), [tabs])
  const isHubActive = activeTab?.kind === 'hub'
  const isPluginsActive = !isDetachedWindow && activeTab?.kind === 'plugins'
  const isRemotePluginRestricted = !caps.canUseLocalPluginWebview
  const zeroProjectPluginsActive =
    !selectedProject &&
    !isDetachedWindow &&
    (isRemotePluginRestricted ? remotePluginDockExpanded : !pluginDockCollapsed)
  const isPluginsViewVisible = isDetachedWindow
    ? false
    : selectedProject
      ? isPluginsActive
      : zeroProjectPluginsActive
  const isDiffSectionActive =
    activeTab?.kind === 'diff-hub' || activeTab?.kind === 'diff' || activeTab?.kind === 'preview'
  const activeSectionId = isDiffSectionActive ? 'builtin:diff' : activeTab?.id ?? 'builtin:hub'

  const projectSessions = useMemo(
    () => (selectedProject ? sessions.filter((s) => s.projectId === selectedProject.id) : []),
    [sessions, selectedProject]
  )
  const scopedSession = useMemo(
    () =>
      projectScopedSessionId
        ? sessions.find((s) => s.id === projectScopedSessionId) ?? null
        : null,
    [sessions, projectScopedSessionId]
  )

  const sessionDiffs = useMemo<FileDiffSummary[]>(
    () => (projectScopedSessionId ? sessionDiffsBySession[projectScopedSessionId] ?? [] : []),
    [projectScopedSessionId, sessionDiffsBySession]
  )
  const projectReviewComments = useMemo(
    () => (selectedProject ? commentsByProject[selectedProject.id] ?? [] : []),
    [selectedProject, commentsByProject]
  )
  const hubTestFileCount = useMemo(() => countTestFiles(sessionDiffs), [sessionDiffs])
  const visibleHubSessionDiffs = useMemo(
    () => filterOutTestFiles(sessionDiffs, hideHubTestFiles),
    [sessionDiffs, hideHubTestFiles]
  )

  const handleDispatchReviewComments = useCallback(
    async (mode: DiffReviewDispatchMode, markdown: string, commentIds: string[]): Promise<boolean> => {
      if (!selectedProject || commentIds.length === 0 || !markdown.trim() || dispatchingCommentsRef.current) {
        return false
      }
      dispatchingCommentsRef.current = true
      setDispatchingReviewComments(true)
      try {
        if (isDetachedWindow) {
          if (typeof transport.dispatchDiffReviewAction !== 'function') {
            pushToast({
              message: '当前运行环境不支持跨窗回发批注，批注草稿已保留',
              tone: 'warn',
              durationMs: 3200
            })
            return false
          }
          const res = await transport.dispatchDiffReviewAction({
            projectId: selectedProject.id,
            sessionId: projectScopedSessionId,
            mode,
            markdown,
            commentIds
          })
          if (!res.delivered) {
            pushToast({
              message: res.message ?? '未能将批注送达主窗口目标会话，批注草稿已保留',
              tone: 'warn',
              durationMs: 3600
            })
            return false
          }
          // Only remove locally on `send` (core.startPromptAsync already succeeded);
          // for `insert`, primary window removes comments after actually appending into composer draft.
          if (mode === 'send') {
            diffReviewCommentsStore.getState().removeCommentsByIds(selectedProject.id, commentIds)
          }
          pushToast({
            message:
              mode === 'send'
                ? `已将 ${commentIds.length} 条审阅批注发送至主窗口活跃会话`
                : `已向主窗口投递 ${commentIds.length} 条审阅批注，写入输入框后自动清理草稿`,
            tone: 'success',
            durationMs: 2800
          })
          return true
        }

        if (!projectScopedSessionId) {
          pushToast({
            message: '当前项目暂无活跃会话，请先选中或新建会话后再回发批注（批注草稿已保留）',
            tone: 'warn',
            durationMs: 3400
          })
          return false
        }

        const outcome = await diffReviewCommentsStore.getState().dispatchComposerAction({
          projectId: selectedProject.id,
          sessionId: projectScopedSessionId,
          mode,
          markdown,
          commentIds
        })
        if (!outcome.ok && outcome.reason === 'unhandled') {
          pushToast({
            message: outcome.message ?? '主对话面板未就绪，批注草稿已保留',
            tone: 'warn',
            durationMs: 3400
          })
        }
        return outcome.ok
      } catch (err) {
        pushToast({
          message: `回发批注失败（批注已保留）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3600
        })
        return false
      } finally {
        dispatchingCommentsRef.current = false
        if (mountedRef.current) {
          setDispatchingReviewComments(false)
        }
      }
    },
    [selectedProject, isDetachedWindow, projectScopedSessionId]
  )

  const handleDispatchAllProjectReviewComments = useCallback(
    async (mode: DiffReviewDispatchMode) => {
      if (projectReviewComments.length === 0 || dispatchingCommentsRef.current) return
      const markdown = formatDiffReviewCommentsMarkdown(projectReviewComments)
      const ids = projectReviewComments.map((c) => c.id)
      await handleDispatchReviewComments(mode, markdown, ids)
    },
    [projectReviewComments, handleDispatchReviewComments]
  )

  const safeOpenFilePreview = useCallback(
    (projectId: string, relPath: string, range?: { startLine?: number; endLine?: number }) => {
      void openFilePreview(projectId, relPath, range).catch((err) => {
        pushToast({
          message: `打开文件预览失败（${relPath}）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      })
    },
    [openFilePreview]
  )

  const handleOpenLocalPath = useCallback(
    (absPath: string, opts?: { revealInFolder?: boolean }) => {
      if (typeof transport.openLocalPath !== 'function') {
        pushToast({
          message: '当前环境不支持直接打开宿主机本地文件',
          tone: 'warn',
          durationMs: 3000
        })
        return
      }
      void transport
        .openLocalPath(absPath, opts)
        .then((res) => {
          if (res.mode === 'reveal') {
            pushToast({
              message: `已在文件夹中定位：${res.absPath}`,
              tone: 'info',
              durationMs: 2400
            })
          }
        })
        .catch((err) => {
          pushToast({
            message: `打开本地文件失败：${err instanceof Error ? err.message : String(err)}`,
            tone: 'error',
            durationMs: 3400
          })
        })
    },
    []
  )

  const safeOpenExternalFilePreview = useCallback(
    async (projectId: string, rawHref: string) => {
      if (typeof transport.readExternalFile !== 'function') {
        throw new Error('当前环境不支持打开工作区外本地文件')
      }
      const content = await openExternalFilePreview(projectId, rawHref, {
        openTabWhenBinary: false
      })
      if (content.isBinary && typeof transport.openLocalPath === 'function') {
        const res = await transport.openLocalPath(content.absPath)
        pushToast({
          message:
            res.mode === 'reveal'
              ? `已在文件夹中定位：${res.absPath}`
              : `已使用系统默认应用打开：${res.absPath}`,
          tone: 'info',
          durationMs: 2600
        })
      }
    },
    [openExternalFilePreview]
  )

  const safeOpenDiffTab = useCallback(
    (
      projectId: string,
      relPath: string,
      opts: { sessionId?: string | null; source: 'session' | 'vcs' },
      entryHunk?: 'first' | 'last'
    ) =>
      openDiffTab(projectId, relPath, opts, entryHunk).catch((err) => {
        pushToast({
          message: `打开 Diff 失败（${relPath}）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      }),
    [openDiffTab]
  )

  // Fetch current session changed-files overview strictly when projectScopedSessionId !== null
  const refreshSessionDiffs = useCallback(
    (sessionId: string | null, opts?: { force?: boolean }) => {
      if (!sessionId) return
      void refreshStoreSessionDiffs(sessionId, opts)
    },
    [refreshStoreSessionDiffs]
  )

  useEffect(() => {
    refreshSessionDiffs(projectScopedSessionId)
  }, [projectScopedSessionId, refreshSessionDiffs])

  // Auto-refresh session changed-files overview (and active session Diff tab) on mutating tool completions and turn end
  useEffect(() => {
    if (!projectScopedSessionId || !selectedProjectId) return
    let cancelled = false
    let liveTimer: ReturnType<typeof setTimeout> | null = null
    const triggerRefresh = () => {
      if (cancelled) return
      void refreshStoreSessionDiffs(projectScopedSessionId, { force: true })
        .then(() => {
          if (cancelled) return
          const projState = useWorkbenchStore.getState().byProject[selectedProjectId]
          const curTab = projState?.tabs.find((t) => t.id === projState.activeTabId)
          if (
            curTab &&
            curTab.kind === 'diff' &&
            !curTab.commitRev &&
            curTab.relPath &&
            (curTab.baselineSource ?? 'session') === 'session' &&
            (curTab.baselineSessionId ?? projectScopedSessionId) === projectScopedSessionId
          ) {
            void refreshDiffTab(selectedProjectId, curTab.relPath, {
              sessionId: projectScopedSessionId,
              source: 'session'
            }).catch(() => {})
          }
        })
        .catch(() => {})
    }
    const unsubscribe = transport.subscribeSessionEvents((envelope) => {
      if (cancelled || envelope.sessionId !== projectScopedSessionId) return
      const trigger = classifySessionDiffRefreshTrigger(envelope.event)
      if (!trigger) return
      if (trigger === 'immediate') {
        if (liveTimer !== null) {
          clearTimeout(liveTimer)
          liveTimer = null
        }
        triggerRefresh()
        return
      }
      if (liveTimer !== null) {
        clearTimeout(liveTimer)
      }
      liveTimer = setTimeout(() => {
        liveTimer = null
        triggerRefresh()
      }, LIVE_DIFF_REFRESH_DEBOUNCE_MS)
    })
    return () => {
      cancelled = true
      if (liveTimer !== null) clearTimeout(liveTimer)
      unsubscribe()
    }
  }, [projectScopedSessionId, selectedProjectId, refreshStoreSessionDiffs, refreshDiffTab])

  // Close "All Tabs" dropdown on Escape or outside click
  useEffect(() => {
    if (!allTabsMenuOpen) return
    const popEscape = pushModalEscape(() => setAllTabsMenuOpen(false))
    const onPointerDown = (e: MouseEvent) => {
      if (!allTabsWrapRef.current?.contains(e.target as Node)) {
        setAllTabsMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      popEscape()
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [allTabsMenuOpen])

  // Close "All Tabs" menu when switching projects or leaving the Diff section
  useEffect(() => {
    setAllTabsMenuOpen(false)
  }, [selectedProjectId, isDiffSectionActive])

  // Universal configurable sub-tab shortcuts for Diff/Preview & VCS (Terminal handles its own when visible)
  useEffect(() => {
    if (!selectedProject || !isWorkbenchVisible) return
    if (activeTab?.kind === 'terminal') return
    const surface = isDiffSectionActive ? 'diff' : activeTab?.kind === 'vcs' ? 'vcs' : null
    if (!surface) return

    const vcsOrder: readonly VcsSubTabKind[] = ['status', 'log', 'history']
    const onKeyDown = (e: KeyboardEvent) => {
      const hasBlockingModal = hasBlockingModalOpen()
      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const targetInTerminal = Boolean(targetEl?.closest('.xterm, .terminal-panel'))
      const targetInEditable =
        !targetInTerminal &&
        Boolean(
          targetEl &&
            (targetEl.isContentEditable ||
              targetEl.closest('input, textarea, select, [contenteditable="true"]'))
        )
      const targetInWorkbenchOrBody =
        !targetEl ||
        targetEl === document.body ||
        targetEl === document.documentElement ||
        Boolean(targetEl.closest('.right-workbench, .pane-slot-right, .detached-workbench-shell'))

      const action = resolveWorkbenchSubTabAction({
        shortcuts,
        event: {
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          repeat: e.repeat,
          defaultPrevented: e.defaultPrevented
        },
        surface,
        hasBlockingModal,
        targetInEditable,
        targetInTerminal,
        targetInWorkbenchOrBody
      })
      if (!action) return

      if (surface === 'diff') {
        if (action.type === 'tab-close') {
          if (!activeTab || activeTab.id.startsWith('builtin:')) return
          e.preventDefault()
          e.stopPropagation()
          closeTab(selectedProject.id, activeTab.id)
          return
        }
        if (closableTabs.length === 0) return
        if (action.type === 'tab-next' || action.type === 'tab-prev') {
          e.preventDefault()
          e.stopPropagation()
          const curIdx = closableTabs.findIndex((t) => t.id === activeTabId)
          const nextIdx = stepCyclicIndex(
            curIdx,
            closableTabs.length,
            action.type === 'tab-next' ? 'next' : 'prev'
          )
          const nextTab = closableTabs[nextIdx]
          if (nextTab) setActiveTab(selectedProject.id, nextTab.id)
          return
        }
        if (action.type === 'tab-index') {
          const targetTab = resolveTabIndexTarget(closableTabs, action.target)
          if (!targetTab) return
          e.preventDefault()
          e.stopPropagation()
          setActiveTab(selectedProject.id, targetTab.id)
        }
        return
      }

      // VCS sub-tabs (status / log / history)
      if (action.type === 'tab-next' || action.type === 'tab-prev') {
        e.preventDefault()
        e.stopPropagation()
        const curSub = projectState?.vcsSubTab ?? 'status'
        const curIdx = vcsOrder.indexOf(curSub)
        const nextIdx = stepCyclicIndex(
          curIdx,
          vcsOrder.length,
          action.type === 'tab-next' ? 'next' : 'prev'
        )
        const nextSub = vcsOrder[nextIdx]
        if (nextSub) setVcsSubTab(selectedProject.id, nextSub)
        return
      }
      if (action.type === 'tab-index') {
        const targetSub = resolveTabIndexTarget(vcsOrder, action.target)
        if (!targetSub) return
        e.preventDefault()
        e.stopPropagation()
        setVcsSubTab(selectedProject.id, targetSub)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    selectedProject,
    isWorkbenchVisible,
    activeTab,
    activeTabId,
    isDiffSectionActive,
    closableTabs,
    projectState?.vcsSubTab,
    shortcuts,
    setActiveTab,
    closeTab,
    setVcsSubTab
  ])

  // Keep visited project TerminalPanels mounted across tab/project switches; dispose only on project removal
  useEffect(() => {
    if (!selectedProjectId || activeTab?.kind !== 'terminal') return
    setMountedTerminalProjectIds((prev) =>
      prev.includes(selectedProjectId) ? prev : [...prev, selectedProjectId]
    )
  }, [selectedProjectId, activeTab?.kind])

  useEffect(() => {
    const validIds = new Set(projects.map((p) => p.id))
    setMountedTerminalProjectIds((prev) => {
      const next = prev.filter((id) => validIds.has(id))
      return next.length === prev.length ? prev : next
    })
    setTerminalActivateNonceByProject((prev) => {
      let changed = false
      const next: Record<string, number> = {}
      for (const [id, nonce] of Object.entries(prev)) {
        if (validIds.has(id)) {
          next[id] = nonce
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [projects])

  const handleSelectPrimaryTab = useCallback(
    (projectId: string, tab: WorkbenchTab) => {
      setActiveTab(projectId, tab.id)
      if (tab.kind === 'terminal') {
        setTerminalActivateNonceByProject((prev) => ({
          ...prev,
          [projectId]: (prev[projectId] ?? 0) + 1
        }))
      }
    },
    [setActiveTab]
  )

  const effectiveMountedTerminalProjectIds = useMemo(() => {
    if (
      selectedProject &&
      activeTab?.kind === 'terminal' &&
      !mountedTerminalProjectIds.includes(selectedProject.id)
    ) {
      return [...mountedTerminalProjectIds, selectedProject.id]
    }
    return mountedTerminalProjectIds
  }, [mountedTerminalProjectIds, selectedProject, activeTab?.kind])

  useEffect(() => {
    if (!selectedProjectId) return
    const ensured = ensureProject(selectedProjectId)
    const hasRestoredExpandedDirs = Object.values(ensured.expandedDirs).some(Boolean)
    if (hasRestoredExpandedDirs) {
      void refreshDirectoryTree(selectedProjectId).catch(() => {
        // Errors surfaced inside VirtualizedFileTree via dirErrors
      })
    } else {
      void loadDirectory(selectedProjectId, '').catch(() => {
        // Error surfaced inside VirtualizedFileTree via dirErrors['']
      })
    }
  }, [selectedProjectId, ensureProject, loadDirectory, refreshDirectoryTree])

  // Lazily warm VCS status once per VCS project so file tree dots and branch badge appear immediately
  useEffect(() => {
    if (!selectedProject || selectedProject.vcsType === 'none') return
    if (vcsInitLoadedRef.current.has(selectedProject.id)) return
    vcsInitLoadedRef.current.add(selectedProject.id)
    void refreshVcs(selectedProject.id)
  }, [selectedProject, refreshVcs])

  // Refresh VCS status & branch silently when the window regains focus (e.g. after switching branches externally)
  useEffect(() => {
    if (!selectedProject || selectedProject.vcsType === 'none') return
    let lastRefreshAt = 0
    const handleFocus = () => {
      const now = Date.now()
      if (now - lastRefreshAt < 2000) return
      lastRefreshAt = now
      void refreshVcsStatusSilently(selectedProject.id)
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [selectedProject, refreshVcsStatusSilently])

  // Auto-scroll active closable tab into view when activeTabId changes
  useEffect(() => {
    const el = activeTabElRef.current
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    }
  }, [activeTabId, selectedProjectId])

  // Compute targeted readiness booleans so unrelated map mutations never re-trigger or storm rehydration
  const activePreviewReady = Boolean(
    activeTab?.kind === 'preview' &&
      activeTab.relPath &&
      projectState?.fileContentByPath[activeTab.relPath]
  )
  const selectedProjectIdForTab = selectedProject?.id ?? null
  const activeTabIdForRehydrate = activeTab?.id ?? null
  const activeTabKind = activeTab?.kind
  const activeTabRelPath = activeTab?.relPath
  const activeTabCommitRev = activeTab?.commitRev
  const activeTabBaselineSource = activeTab?.baselineSource
  const activeTabBaselineSessionId = activeTab?.baselineSessionId

  const activeDiffTarget = useMemo(() => {
    if (!selectedProjectIdForTab || !activeTabIdForRehydrate || activeTabKind !== 'diff' || !activeTabRelPath) {
      return null
    }
    if (activeTabCommitRev) {
      return {
        key: makeCommitDiffViewKey(activeTabCommitRev, activeTabRelPath),
        downgradedToVcs: false
      }
    }
    const binding = resolveEffectiveDiffBinding({
      baselineSource: activeTabBaselineSource,
      baselineSessionId: activeTabBaselineSessionId,
      validSessionIds: validProjectSessionIds,
      fallbackSessionId: projectScopedSessionId
    })
    return {
      key: makeDiffViewKey(activeTabRelPath, binding.effectiveSource, binding.effectiveSessionId),
      downgradedToVcs: binding.downgradedToVcs
    }
  }, [
    selectedProjectIdForTab,
    activeTabIdForRehydrate,
    activeTabKind,
    activeTabRelPath,
    activeTabCommitRev,
    activeTabBaselineSource,
    activeTabBaselineSessionId,
    validProjectSessionIds,
    projectScopedSessionId
  ])
  const activeDiffReady = Boolean(
    activeDiffTarget &&
      projectState?.diffViewByKey[activeDiffTarget.key] &&
      !activeDiffTarget.downgradedToVcs
  )
  const rehydrateTargetKey =
    selectedProjectIdForTab && activeTabIdForRehydrate
      ? `${selectedProjectIdForTab}|${activeTabIdForRehydrate}|${activeTabRelPath ?? ''}|${activeTabCommitRev ?? ''}|${activeTabBaselineSource ?? ''}|${activeTabBaselineSessionId ?? ''}|${activeDiffTarget?.key ?? ''}|${activeDiffTarget?.downgradedToVcs ? '1' : '0'}`
      : ''
  const rehydrateAttemptKey = `${rehydrateTargetKey}|${rehydrateNonce}`

  // Lazy rehydration when switching back to an LRU-evicted or restored Diff / Preview tab
  useEffect(() => {
    if (lastRehydrateTargetRef.current !== rehydrateTargetKey) {
      lastRehydrateTargetRef.current = rehydrateTargetKey
      failedRehydrateAttemptRef.current = null
      setRehydrateError(null)
    }
    if (!selectedProjectIdForTab || !activeTabIdForRehydrate) return

    if (activeTabKind === 'preview' && activeTabRelPath) {
      if (activePreviewReady) {
        failedRehydrateAttemptRef.current = null
        setRehydrateError(null)
        return
      }
      if (failedRehydrateAttemptRef.current === rehydrateAttemptKey) return
      let cancelled = false
      void rehydratePreviewTab(selectedProjectIdForTab, activeTabIdForRehydrate).catch((err) => {
        if (!cancelled) {
          failedRehydrateAttemptRef.current = rehydrateAttemptKey
          setRehydrateError(err instanceof Error ? err.message : String(err))
        }
      })
      return () => {
        cancelled = true
      }
    }

    if (activeTabKind === 'diff' && activeTabRelPath && activeDiffTarget) {
      if (activeDiffTarget.downgradedToVcs) {
        const noticeKey = `${selectedProjectIdForTab}:${activeTabIdForRehydrate}:${activeTabBaselineSessionId ?? 'none'}`
        if (!notifiedDowngradeTabsRef.current.has(noticeKey)) {
          notifiedDowngradeTabsRef.current.add(noticeKey)
          pushToast({
            message: '原归属会话已删除，已自动降级为 VCS HEAD/BASE 对比',
            tone: 'info',
            durationMs: 3200
          })
        }
      }

      if (activeDiffReady) {
        failedRehydrateAttemptRef.current = null
        setRehydrateError(null)
        return
      }
      if (failedRehydrateAttemptRef.current === rehydrateAttemptKey) return
      let cancelled = false
      void rehydrateDiffTab(selectedProjectIdForTab, activeTabIdForRehydrate, projectScopedSessionId, {
        validSessionIds: validProjectSessionIds
      }).catch((err) => {
        if (!cancelled) {
          failedRehydrateAttemptRef.current = rehydrateAttemptKey
          setRehydrateError(err instanceof Error ? err.message : String(err))
        }
      })
      return () => {
        cancelled = true
      }
    }
  }, [
    selectedProjectIdForTab,
    activeTabIdForRehydrate,
    activeTabKind,
    activeTabRelPath,
    activeTabBaselineSessionId,
    activePreviewReady,
    activeDiffReady,
    activeDiffTarget,
    rehydrateTargetKey,
    rehydrateAttemptKey,
    projectScopedSessionId,
    validProjectSessionIds,
    rehydratePreviewTab,
    rehydrateDiffTab
  ])

  const handleRetryRehydrate = useCallback(() => {
    failedRehydrateAttemptRef.current = null
    setRehydrateError(null)
    setRehydrateNonce((n) => n + 1)
  }, [])

  const handleConsumeJump = useCallback(
    (nonce: number) => {
      if (!selectedProject || !activeTab) return
      markTabJumpConsumed(selectedProject.id, activeTab.id, nonce)
    },
    [selectedProject, activeTab, markTabJumpConsumed]
  )

  const handleRevealConsumed = useCallback(() => {
    if (!selectedProject) return
    clearRevealRequest(selectedProject.id)
  }, [selectedProject, clearRevealRequest])

  const handleRevealNotFound = useCallback((relPath: string) => {
    const normalized = relPath.replace(/\\/g, '/')
    const isParentVcsFile = normalized === '..' || normalized.startsWith('../')
    pushToast({
      message: isParentVcsFile
        ? `文件位于当前项目根目录之外（上级仓库目录）：${relPath}`
        : `文件树中未找到：${relPath}（可能已被删除或被目录过滤忽略）`,
      tone: 'warn',
      durationMs: 3000
    })
  }, [])

  const handleRevealFile = useCallback(
    (relPath: string) => {
      if (!selectedProject) return
      void revealFileInTree(selectedProject.id, relPath).then((found) => {
        if (!found) {
          handleRevealNotFound(relPath)
        }
      })
    },
    [selectedProject, revealFileInTree, handleRevealNotFound]
  )

  const pluginDockKeepAliveSlot = !isDetachedWindow ? (
    <div
      key="plugins-keepalive-slot"
      className="plugins-keepalive-slot"
      style={{ display: isPluginsViewVisible ? 'flex' : 'none' }}
      aria-hidden={!isPluginsViewVisible}
    >
      <GlobalPluginDock embedded visible={isWorkbenchVisible && isPluginsViewVisible} />
    </div>
  ) : null

  if (!selectedProject) {
    return (
      <section className="panel right-workbench">
        {zeroProjectPluginsActive && (
          <div key="workbench-focus-bar" className="tab-bar tab-bar--workbench-focus">
            <button
              type="button"
              className="icon-btn icon-btn-sm workbench-back-hub-btn"
              title="收起全局插件视图"
              aria-label="收起全局插件视图"
              onClick={() => {
                if (isRemotePluginRestricted) {
                  setRemotePluginDockExpanded(false)
                } else {
                  void setPluginDockCollapsed(true)
                }
              }}
            >
              <ArrowLeft size={13} />
            </button>
            <div className="tab-bar-pinned">
              <span className="tab-btn active" role="presentation">
                <Plug size={13} />
                <span>插件</span>
              </span>
            </div>
          </div>
        )}
        <div
          key="workbench-body"
          className={`right-workbench-body ${zeroProjectPluginsActive ? '' : 'right-workbench-empty'}`}
        >
          {!zeroProjectPluginsActive && (
            <div className="workbench-empty-watermark">
              选择或添加项目后显示文件树、Diff、Git/SVN 与终端
            </div>
          )}
          {pluginDockKeepAliveSlot}
        </div>
      </section>
    )
  }

  const copyRelativePath = (relPath: string) => {
    void navigator.clipboard
      .writeText(relPath)
      .then(() => {
        pushToast({ message: `已复制相对路径：${relPath}`, tone: 'success', durationMs: 2000 })
      })
      .catch(() => {
        pushToast({ message: '复制相对路径失败', tone: 'error', durationMs: 2400 })
      })
  }

  const openFileIdeContextMenu: OpenFileMenuFn = (e, relPath, opts) => {
    e.preventDefault()
    e.stopPropagation()
    const line = opts?.line ?? 1
    const isDirectory = Boolean(opts?.isDirectory)
    openMenu({
      x: e.clientX,
      y: e.clientY,
      title: isDirectory ? relPath : `${relPath}:${line}`,
      items: [
        {
          id: 'open-external-ide',
          label: formatExternalIdeMenuLabel(relPath, isDirectory ? null : line, isDirectory),
          hint: caps.canOpenExternalIde ? (isDirectory ? '目录' : `L${line}`) : '远端策略禁用',
          disabled: !caps.canOpenExternalIde,
          onSelect: () => {
            if (!caps.canOpenExternalIde) return
            void launchExternalIde({
              projectId: selectedProject.id,
              relPath,
              line: isDirectory ? undefined : line,
              column: isDirectory ? undefined : 1
            })
          }
        },
        ...(opts?.extraItems ?? []),
        {
          id: 'copy-rel-path',
          label: '复制相对路径',
          dividerBefore: true,
          onSelect: () => copyRelativePath(relPath)
        }
      ]
    })
  }

  const resolveTabDiffCacheKey = (tab: WorkbenchTab): string | null => {
    if (tab.kind !== 'diff' || !tab.relPath) return null
    if (tab.commitRev) {
      return makeCommitDiffViewKey(tab.commitRev, tab.relPath)
    }
    const binding = resolveEffectiveDiffBinding({
      baselineSource: tab.baselineSource,
      baselineSessionId: tab.baselineSessionId,
      validSessionIds: validProjectSessionIds,
      fallbackSessionId: projectScopedSessionId
    })
    return makeDiffViewKey(tab.relPath, binding.effectiveSource, binding.effectiveSessionId)
  }

  const handleTabContextMenu = (e: React.MouseEvent, tab: WorkbenchTab) => {
    e.preventDefault()
    e.stopPropagation()

    const tabIndex = tabs.findIndex((t) => t.id === tab.id)
    const hasOtherClosable = closableTabs.some((t) => t.id !== tab.id)
    const hasRightClosable =
      tabIndex >= 0 && tabs.slice(tabIndex + 1).some((t) => !t.id.startsWith('builtin:'))
    const hasAnyClosable = closableTabs.length > 0

    if (tab.id.startsWith('builtin:')) {
      openMenu({
        x: e.clientX,
        y: e.clientY,
        title: tab.title,
        items: [
          {
            id: 'close-all-closable',
            label: '关闭全部 Diff / 预览标签页',
            disabled: !hasAnyClosable,
            onSelect: () => closeAllClosableTabs(selectedProject.id)
          }
        ]
      })
      return
    }

    const batchCloseItems = [
      {
        id: 'close-tab',
        label: '关闭标签页',
        hint: shortcuts.tabClose ? formatShortcutDisplay(shortcuts.tabClose) : undefined,
        dividerBefore: Boolean(tab.relPath),
        onSelect: () => closeTab(selectedProject.id, tab.id)
      },
      {
        id: 'close-other-tabs',
        label: '关闭其他标签页',
        disabled: !hasOtherClosable,
        onSelect: () => closeOtherTabs(selectedProject.id, tab.id)
      },
      {
        id: 'close-right-tabs',
        label: '关闭右侧标签页',
        disabled: !hasRightClosable,
        onSelect: () => closeTabsToRight(selectedProject.id, tab.id)
      },
      {
        id: 'close-all-closable',
        label: '关闭全部标签页',
        disabled: !hasAnyClosable,
        onSelect: () => closeAllClosableTabs(selectedProject.id)
      }
    ]

    if (!tab.relPath) {
      openMenu({
        x: e.clientX,
        y: e.clientY,
        title: tab.title,
        items: batchCloseItems
      })
      return
    }

    const relPath = tab.relPath
    let targetLine = tab.startLine ?? 1
    if (tab.kind === 'diff') {
      const key = resolveTabDiffCacheKey(tab)
      const view = key ? projectState?.diffViewByKey[key] : undefined
      if (view?.hunks[0]?.newStart) {
        targetLine = view.hunks[0].newStart
      }
    }

    openFileIdeContextMenu(e, relPath, {
      line: targetLine,
      extraItems: [
        ...(tab.kind === 'diff'
          ? [
              {
                id: 'open-preview',
                label: '打开只读预览',
                onSelect: () => {
                  void openFilePreview(selectedProject.id, relPath, { startLine: targetLine })
                }
              }
            ]
          : [
              {
                id: 'open-diff',
                label: '打开内联 Diff',
                onSelect: () => {
                  void openDiffTab(selectedProject.id, relPath, {
                    sessionId: projectScopedSessionId,
                    source: projectScopedSessionId ? 'session' : 'vcs'
                  })
                }
              }
            ]),
        {
          id: 'reveal-in-tree',
          label: '在文件树中定位',
          onSelect: () => handleRevealFile(relPath)
        },
        ...batchCloseItems
      ]
    })
  }

  const handlePrimaryTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (visibleBuiltinTabs.length === 0) return
    const key = e.key
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
    e.preventDefault()
    const currentIdx = Math.max(
      0,
      visibleBuiltinTabs.findIndex((t) => t.id === activeSectionId)
    )
    let nextIdx = currentIdx
    if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % visibleBuiltinTabs.length
    else if (key === 'ArrowLeft')
      nextIdx = (currentIdx - 1 + visibleBuiltinTabs.length) % visibleBuiltinTabs.length
    else if (key === 'Home') nextIdx = 0
    else if (key === 'End') nextIdx = visibleBuiltinTabs.length - 1
    const nextTab = visibleBuiltinTabs[nextIdx]
    if (!nextTab) return
    setActiveTab(selectedProject.id, nextTab.id)
    window.requestAnimationFrame(() => {
      tabButtonRefs.current[nextTab.id]?.focus()
    })
  }

  const handleDocTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (closableTabs.length === 0) return
    const key = e.key
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
    e.preventDefault()
    const currentIdx = Math.max(
      0,
      closableTabs.findIndex((t) => t.id === activeTabId)
    )
    let nextIdx = currentIdx
    if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % closableTabs.length
    else if (key === 'ArrowLeft') nextIdx = (currentIdx - 1 + closableTabs.length) % closableTabs.length
    else if (key === 'Home') nextIdx = 0
    else if (key === 'End') nextIdx = closableTabs.length - 1
    const nextTab = closableTabs[nextIdx]
    if (!nextTab) return
    setActiveTab(selectedProject.id, nextTab.id)
    window.requestAnimationFrame(() => {
      tabButtonRefs.current[nextTab.id]?.focus()
    })
  }

  const activeFileRelPath =
    activeTab && (activeTab.kind === 'preview' || activeTab.kind === 'diff')
      ? activeTab.relPath ?? null
      : null

  const renderDiffRehydrateSkeleton = (relPath: string, errorMessage: string | null) => (
    <div className="diff-view-root">
      <div className="diff-toolbar diff-toolbar--skeleton">
        <div className="diff-toolbar-row diff-toolbar-row--primary">
          <div className="diff-toolbar-left">
            <span className="diff-toolbar-path" title={relPath}>
              {relPath}
            </span>
            <span className="diff-skeleton-pill" />
            <span className="diff-skeleton-pill" />
          </div>
          <div className="diff-toolbar-right">
            <span className="diff-skeleton-btn" />
            <span className="diff-skeleton-btn" />
          </div>
        </div>
      </div>
      <div className="workbench-rehydrate-state">
        {errorMessage ? (
          <div className="workbench-rehydrate-card workbench-rehydrate-card--error">
            <AlertTriangle size={18} />
            <span>恢复 Diff 视图失败：{errorMessage}</span>
            <button type="button" className="primary" onClick={handleRetryRehydrate}>
              <RefreshCw size={12} />
              重试
            </button>
          </div>
        ) : (
          <div className="workbench-rehydrate-card">
            <Loader2 size={16} className="spin" />
            <span>正在按需恢复 Diff 视图（滚动位与 Undo 状态已保留）...</span>
          </div>
        )}
      </div>
    </div>
  )

  const handleOpenDetachedWindow = () => {
    if (!selectedProject) return
    const targetTab: DetachedWindowTab =
      activeTab?.kind === 'diff' || activeTab?.kind === 'diff-hub'
        ? 'diff'
        : activeTab?.kind === 'preview'
          ? 'preview'
          : activeTab?.kind === 'vcs'
            ? 'vcs'
            : activeTab?.kind === 'terminal'
              ? 'terminal'
              : 'files'
    void transport
      .openDetachedWindow({
        role: 'workbench',
        projectId: selectedProject.id,
        sessionId: projectScopedSessionId,
        tab: targetTab,
        relPath:
          activeTab?.kind === 'diff' || activeTab?.kind === 'preview'
            ? activeTab.relPath ?? null
            : null
      })
      .catch((err) => {
        pushToast({
          message: `弹出独立审阅窗失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3200
        })
      })
  }

  const handleOpenReviewFromHub = () => {
    if (!selectedProject) return
    if (closableTabs.length > 0) {
      const target =
        projectState?.lastActiveDocTabId &&
        closableTabs.some((t) => t.id === projectState.lastActiveDocTabId)
          ? projectState.lastActiveDocTabId
          : closableTabs[closableTabs.length - 1].id
      setActiveTab(selectedProject.id, target)
      return
    }
    if (sessionDiffs.length > 0) {
      void safeOpenDiffTab(selectedProject.id, sessionDiffs[0].relPath, {
        sessionId: projectScopedSessionId,
        source: 'session'
      })
      return
    }
    const firstVcs = projectState?.vcsStatus?.[0]
    if (firstVcs) {
      void safeOpenDiffTab(selectedProject.id, firstVcs.relPath, {
        sessionId: null,
        source: 'vcs'
      })
      return
    }
    setActiveTab(selectedProject.id, 'builtin:diff')
  }

  const handleOpenActivityFromHub = (target?: ActivitySelectionTarget) => {
    if (!selectedProject) return
    if (projectScopedSessionId && target) {
      useSubagentPanelStore.getState().selectActivityTarget(projectScopedSessionId, target)
    }
    setActiveTab(selectedProject.id, 'builtin:activity')
  }

  const handleActivityOpenWorkspacePath = (
    rawPath: string,
    opts?: { startLine?: number; endLine?: number }
  ) => {
    if (!selectedProject) return
    void transport
      .resolveWorkspaceLink(selectedProject.id, rawPath)
      .then((resolved) => {
        if (!resolved?.relPath) {
          if (isLikelyExternalLocalHref(rawPath) && typeof transport.readExternalFile === 'function') {
            return safeOpenExternalFilePreview(selectedProject.id, rawPath)
          }
          pushToast({
            message: `未能定位工作区文件：${rawPath}`,
            tone: 'warn',
            durationMs: 2600
          })
          return
        }
        void safeOpenFilePreview(selectedProject.id, resolved.relPath, opts)
      })
      .catch((err) => {
        pushToast({
          message: `打开文件预览失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 2800
        })
      })
  }

  const handleActivityMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const targetEl = e.target as HTMLElement | null
    const collapseBtn = targetEl?.closest(
      'button[data-toggle-code-collapse="1"]'
    ) as HTMLButtonElement | null
    if (collapseBtn) {
      e.preventDefault()
      e.stopPropagation()
      const block = collapseBtn.closest('.md-code-block')
      if (block) {
        const nextCollapsed = block.classList.toggle('is-collapsed')
        const lineCount = collapseBtn.dataset.lineCount || ''
        const suffix = lineCount ? `（共 ${lineCount} 行）` : ''
        collapseBtn.textContent = nextCollapsed
          ? `展开全部代码${suffix}`
          : `收起代码${suffix}`
        collapseBtn.setAttribute('aria-expanded', String(!nextCollapsed))
      }
      return
    }
    const copyBtn = targetEl?.closest('button[data-copy-code="1"]') as HTMLButtonElement | null
    if (copyBtn) {
      e.preventDefault()
      e.stopPropagation()
      const codeText = copyBtn.closest('.md-code-block')?.querySelector('pre code')?.textContent ?? ''
      if (codeText) {
        void copyToClipboard(codeText).then((ok) => {
          if (ok) {
            const orig = copyBtn.textContent
            copyBtn.textContent = '已复制 ✓'
            copyBtn.classList.add('copied')
            window.setTimeout(() => {
              copyBtn.textContent = orig || '复制'
              copyBtn.classList.remove('copied')
            }, 1500)
          } else {
            pushToast({
              message: '复制代码失败：剪贴板不可用',
              tone: 'error',
              durationMs: 2200
            })
          }
        })
      }
      return
    }
    if (!selectedProject) return
    void handleMarkdownLink(
      e,
      selectedProject.id,
      (relPath, range) => {
        void safeOpenFilePreview(selectedProject.id, relPath, range)
      },
      {
        openExternalFile: (rawHref) => safeOpenExternalFilePreview(selectedProject.id, rawHref)
      }
    ).catch((err) => {
      pushToast({
        message: `无法打开链接：${err instanceof Error ? err.message : String(err)}`,
        tone: 'warn',
        durationMs: 2600
      })
    })
  }

  const renderActiveContent = () => {
    if (!activeTab) return null

    if (activeTab.kind === 'hub') {
      return (
        <WorkbenchHubView
          key={selectedProject.id}
          project={selectedProject}
          scopedSession={scopedSession}
          projectSessions={projectSessions}
          sessionDiffs={sessionDiffs}
          vcsKind={projectState?.vcsKind ?? selectedProject.vcsType}
          vcsBranch={projectState?.vcsBranch ?? null}
          vcsStatus={projectState?.vcsStatus ?? []}
          pendingReviewCommentCount={projectReviewComments.length}
          terminals={projectState?.terminals ?? []}
          terminalTitleOverrides={projectState?.terminalTitleOverrides ?? {}}
          terminalExitCodes={projectState?.terminalExitCodes ?? {}}
          enabledPluginCount={enabledPluginCount}
          showDetachedPopout={showDetachedPopout}
          isDetachedWindow={isDetachedWindow}
          onOpenReview={handleOpenReviewFromHub}
          onOpenFiles={() => setActiveTab(selectedProject.id, 'builtin:files')}
          onOpenVcs={() => setActiveTab(selectedProject.id, 'builtin:vcs')}
          onOpenTerminal={(terminalId) => {
            if (terminalId) {
              setActiveTerminal(selectedProject.id, terminalId)
            }
            setActiveTab(selectedProject.id, 'builtin:terminal')
          }}
          onOpenPlugins={() => setActiveTab(selectedProject.id, 'builtin:plugins')}
          onOpenActivity={handleOpenActivityFromHub}
          onOpenFilePreview={(relPath) => void safeOpenFilePreview(selectedProject.id, relPath)}
          onOpenFileDiff={(relPath) =>
            void safeOpenDiffTab(selectedProject.id, relPath, {
              sessionId: projectScopedSessionId,
              source: projectScopedSessionId ? 'session' : 'vcs'
            })
          }
          onSelectSession={(sessionId) => void selectSession(sessionId)}
          onOpenDetachedPopout={handleOpenDetachedWindow}
          onRefreshWorkspace={() => {
            void refreshDirectoryTree(selectedProject.id)
            if (selectedProject.vcsType !== 'none') {
              void refreshVcs(selectedProject.id)
            }
            if (projectScopedSessionId) {
              refreshSessionDiffs(projectScopedSessionId, { force: true })
            }
          }}
        />
      )
    }

    if (activeTab.kind === 'activity') {
      return (
        <WorkbenchActivityView
          key={`${selectedProject.id}:${projectScopedSessionId ?? 'none'}`}
          scopedSession={scopedSession}
          onOpenWorkspacePath={handleActivityOpenWorkspacePath}
          onMarkdownLinkClick={handleActivityMarkdownClick}
          onBackToHub={() => setActiveTab(selectedProject.id, 'builtin:hub')}
        />
      )
    }

    if (activeTab.kind === 'plugins') {
      // Rendered in persistent keep-alive slot below so active plugin <webview> never reloads
      return null
    }

    if (activeTab.kind === 'files') {
      return (
        <VirtualizedFileTree
          key={selectedProject.id}
          projectId={selectedProject.id}
          projectName={selectedProject.name}
          projectRootPath={selectedProject.rootPath}
          treeByDir={projectState?.treeByDir ?? {}}
          expandedDirs={projectState?.expandedDirs ?? {}}
          loadingDirs={projectState?.loadingDirs ?? {}}
          dirErrors={projectState?.dirErrors ?? {}}
          vcsStatus={projectState?.vcsStatus ?? []}
          hasScopedSession={projectScopedSessionId !== null}
          sessionDiffs={sessionDiffs}
          activeFileRelPath={activeFileRelPath}
          revealRequest={projectState?.revealRequest ?? null}
          onRevealConsumed={handleRevealConsumed}
          onRevealNotFound={handleRevealNotFound}
          onOpenRootMenu={(e) => {
            e.preventDefault()
            openMenu({
              x: e.clientX,
              y: e.clientY,
              title: selectedProject.rootPath,
              items: [
                {
                  id: 'open-root-ide',
                  label: formatExternalIdeMenuLabel(null),
                  hint: caps.canOpenExternalIde ? undefined : '远端策略禁用',
                  disabled: !caps.canOpenExternalIde,
                  onSelect: () => {
                    if (!caps.canOpenExternalIde) return
                    void launchExternalIde({ projectId: selectedProject.id })
                  }
                }
              ]
            })
          }}
          onOpenFileMenu={openFileIdeContextMenu}
          onOpenRootInIde={() => {
            if (!caps.canOpenExternalIde) return
            void launchExternalIde({ projectId: selectedProject.id })
          }}
          canOpenExternalIde={caps.canOpenExternalIde}
          externalIdeReason={caps.externalIdeReason}
          onRefreshTree={async () => {
            await refreshDirectoryTree(selectedProject.id)
            if (selectedProject.vcsType !== 'none') {
              void refreshVcs(selectedProject.id)
            }
            if (projectScopedSessionId) {
              refreshSessionDiffs(projectScopedSessionId)
            }
          }}
          onRefreshDir={(relDir) => void loadDirectory(selectedProject.id, relDir).catch(() => {})}
          onCollapseDir={(relDir) => collapseDirectory(selectedProject.id, relDir)}
          onCollapseAll={() => collapseAllDirectories(selectedProject.id)}
          onToggleDir={(relPath) => void toggleDirectory(selectedProject.id, relPath)}
          onRetryDir={(relPath) => void loadDirectory(selectedProject.id, relPath).catch(() => {})}
          onOpenPreview={(relPath) => safeOpenFilePreview(selectedProject.id, relPath)}
          onOpenDiff={(relPath) =>
            void safeOpenDiffTab(selectedProject.id, relPath, {
              sessionId: projectScopedSessionId,
              source: projectScopedSessionId ? 'session' : 'vcs'
            })
          }
          onOpenBlame={(relPath) =>
            void loadFileHistoryAndBlame(selectedProject.id, relPath).catch((err) => {
              pushToast({
                message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
                tone: 'error',
                durationMs: 3400
              })
            })
          }
          onRevealFile={handleRevealFile}
          pendingReviewCommentCount={projectReviewComments.length}
          dispatchingReviewComments={dispatchingReviewComments}
          onDispatchAllReviewComments={handleDispatchAllProjectReviewComments}
        />
      )
    }

    if (activeTab.kind === 'vcs') {
      return <VcsPanel key={selectedProject.id} projectId={selectedProject.id} />
    }

    if (activeTab.kind === 'terminal') {
      // Rendered in persistent hidden/visible keep-alive slots below to preserve xterm scrollback & TUI state
      return null
    }

    if (activeTab.kind === 'diff-hub') {
      return (
        <div className="diff-empty-state">
          <div className="workbench-empty-icon">
            <FileDiff size={22} />
          </div>
          <div className="diff-empty-title">暂无已打开的 Diff 或文件预览</div>
          <p className="diff-empty-desc">
            从文件树、VCS 改动列表或对话中的文件链接点击任意文件，即可在此以多标签页审阅 Diff 与只读代码。
          </p>
          <div className="diff-empty-actions">
            <button
              type="button"
              className="primary"
              onClick={() => setActiveTab(selectedProject.id, 'builtin:files')}
            >
              <FolderTree size={13} />
              打开文件树
            </button>
            {selectedProject.vcsType !== 'none' && (
              <button
                type="button"
                className="ghost"
                onClick={() => setActiveTab(selectedProject.id, 'builtin:vcs')}
              >
                <GitBranch size={13} />
                查看 VCS 改动
              </button>
            )}
          </div>
          {projectScopedSessionId !== null && sessionDiffs.length > 0 && (
            <div className="diff-empty-session-card">
              <div className="diff-empty-session-header">
                <span>
                  当前会话变更文件 ({visibleHubSessionDiffs.length}
                  {hideHubTestFiles && hubTestFileCount > 0 ? `/${sessionDiffs.length}` : ''})
                </span>
                <div className="file-tree-changed-header-actions">
                  <label
                    className={`diff-hide-tests-chip ${hideHubTestFiles ? 'is-active' : ''}`}
                    title={
                      hubTestFileCount > 0
                        ? `勾选隐藏测试文件（共 ${hubTestFileCount} 个测试文件，匹配 *.test.* / *.spec.* / tests/ / __tests__/ 等）`
                        : '勾选隐藏测试文件（当前列表暂无测试文件，勾选后新出现的测试文件也会自动隐藏）'
                    }
                  >
                    <input
                      type="checkbox"
                      className="diff-hide-tests-checkbox"
                      checked={hideHubTestFiles}
                      onChange={(e) => setHideHubTestFiles(e.target.checked)}
                    />
                    <span>隐藏测试文件 ({hubTestFileCount})</span>
                  </label>
                  {projectReviewComments.length > 0 && (
                    <button
                      type="button"
                      className="diff-review-capsule diff-review-capsule--compact"
                      disabled={dispatchingReviewComments}
                      onClick={() => void handleDispatchAllProjectReviewComments('send')}
                    >
                      <MessageSquareText size={11} />
                      <span>待发批注 ({projectReviewComments.length})</span>
                    </button>
                  )}
                </div>
              </div>
              <div className="diff-empty-session-list">
                {visibleHubSessionDiffs.length === 0 ? (
                  <div className="diff-file-switcher-empty">
                    当前 {sessionDiffs.length} 个变更均为测试文件（已隐藏）
                  </div>
                ) : (
                  visibleHubSessionDiffs.slice(0, 8).map((item) => {
                  const fileName = item.relPath.split('/').pop() ?? item.relPath
                  const extTone = getFileExtensionTone(fileName)
                  return (
                    <button
                      key={`empty-session-diff:${item.relPath}`}
                      type="button"
                      className="diff-empty-session-row"
                      title={`打开 ${item.relPath} 的内联 Diff`}
                      onClick={() =>
                        void safeOpenDiffTab(selectedProject.id, item.relPath, {
                          sessionId: projectScopedSessionId,
                          source: 'session'
                        })
                      }
                    >
                      <FileCode2 size={13} className={`file-icon-tone file-icon-tone--${extTone}`} />
                      <span className="ellipsis diff-empty-session-path">{item.relPath}</span>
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
                    </button>
                  )
                })
                )}
              </div>
            </div>
          )}
        </div>
      )
    }

    if (activeTab.kind === 'preview' && activeTab.relPath) {
      const file = projectState?.fileContentByPath[activeTab.relPath]
      if (!file) {
        return (
          <div className="workbench-rehydrate-state">
            {rehydrateError ? (
              <div className="workbench-rehydrate-card workbench-rehydrate-card--error">
                <AlertTriangle size={18} />
                <span>恢复预览失败：{rehydrateError}</span>
                <button type="button" className="primary" onClick={handleRetryRehydrate}>
                  <RefreshCw size={12} />
                  重试
                </button>
              </div>
            ) : (
              <div className="workbench-rehydrate-card">
                <Loader2 size={16} className="spin" />
                <span>正在加载文件内容...</span>
              </div>
            )}
          </div>
        )
      }
      if (file.isBinary) {
        const canOpenNative = Boolean(file.absPath && typeof transport.openLocalPath === 'function')
        return (
          <div className="workbench-rehydrate-state">
            <div className="workbench-rehydrate-card">
              <span>二进制文件（{file.isExternal ? file.absPath : file.relPath}），不支持文本预览。</span>
              {canOpenNative && (
                <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                  <button
                    type="button"
                    className="primary"
                    onClick={() => handleOpenLocalPath(file.absPath)}
                  >
                    <ExternalLink size={12} />
                    用系统默认应用打开
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => handleOpenLocalPath(file.absPath, { revealInFolder: true })}
                  >
                    <FolderOpen size={12} />
                    在文件夹中显示
                  </button>
                </div>
              )}
            </div>
          </div>
        )
      }
      const scrollSnap = projectState?.tabScrollById[activeTab.id]
      return (
        <ReadOnlyCodePreview
          key={`${selectedProject.id}:${activeTab.id}`}
          projectId={selectedProject.id}
          file={file}
          tab={activeTab}
          lineWrap={editorLineWrap}
          onToggleLineWrap={toggleEditorLineWrap}
          onRefresh={() =>
            refreshFilePreview(selectedProject.id, file.relPath, {
              isExternal: Boolean(activeTab.isExternal || file.isExternal)
            })
          }
          initialScrollTop={scrollSnap?.scrollTop ?? 0}
          initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
          onScrollChange={(top, left) => setTabScroll(selectedProject.id, activeTab.id, top, left)}
          onConsumeJump={handleConsumeJump}
          onOpenFileMenu={openFileIdeContextMenu}
          onOpenInIde={(line) => {
            if (!caps.canOpenExternalIde) return
            void launchExternalIde({
              projectId: selectedProject.id,
              relPath: file.relPath,
              line,
              column: 1
            })
          }}
          onOpenLinkedFile={(relPath, range) =>
            safeOpenFilePreview(selectedProject.id, relPath, range)
          }
          onOpenExternalLinkedFile={(rawHref) =>
            safeOpenExternalFilePreview(selectedProject.id, rawHref)
          }
          onOpenLocalPath={
            typeof transport.openLocalPath === 'function' ? handleOpenLocalPath : undefined
          }
          onRevealInTree={() => handleRevealFile(file.relPath)}
          canOpenExternalIde={caps.canOpenExternalIde}
          externalIdeReason={caps.externalIdeReason}
          onOpenDiff={() =>
            void safeOpenDiffTab(selectedProject.id, file.relPath, {
              sessionId: projectScopedSessionId,
              source: projectScopedSessionId ? 'session' : 'vcs'
            })
          }
          onOpenBlame={() =>
            void loadFileHistoryAndBlame(selectedProject.id, file.relPath).catch((err) => {
              pushToast({
                message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
                tone: 'error',
                durationMs: 3400
              })
            })
          }
        />
      )
    }

    if (activeTab.kind === 'diff' && activeTab.relPath) {
      const scrollSnap = projectState?.tabScrollById[activeTab.id]

      // Case A: Commit historical file diff (read-only, governed by unified 5-slot Diff LRU)
      if (activeTab.commitRev) {
        const key = makeCommitDiffViewKey(activeTab.commitRev, activeTab.relPath)
        const view = projectState?.diffViewByKey[key]
        if (!view) {
          return renderDiffRehydrateSkeleton(activeTab.relPath, rehydrateError)
        }
        return (
          <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载 Diff 视图…" />}>
            <CodeMirrorDiffView
              key={`${selectedProject.id}:${activeTab.id}`}
              projectId={selectedProject.id}
              relPath={activeTab.relPath}
              view={view}
              readOnlyCommitDiff
              isDetachedWindow={isDetachedWindow}
              onOpenCommentFile={(nextRelPath) =>
                safeOpenDiffTab(selectedProject.id, nextRelPath, {
                  sessionId: projectScopedSessionId,
                  source: projectScopedSessionId ? 'session' : 'vcs'
                })
              }
              onDispatchReviewComments={handleDispatchReviewComments}
              lineWrap={editorLineWrap}
              onToggleLineWrap={toggleEditorLineWrap}
              collapseUnchanged={diffCollapseUnchanged}
              onToggleCollapseUnchanged={toggleDiffCollapseUnchanged}
              initialScrollTop={scrollSnap?.scrollTop ?? 0}
              initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
              onScrollChange={(top, left) =>
                setTabScroll(selectedProject.id, activeTab.id, top, left)
              }
              onOpenInExternalIde={(line) =>
                void launchExternalIde({
                  projectId: selectedProject.id,
                  relPath: activeTab.relPath!,
                  line: line ?? 1,
                  column: 1
                })
              }
              onRevealInTree={() => handleRevealFile(activeTab.relPath!)}
              onHeaderContextMenu={(e, line) =>
                openFileIdeContextMenu(e, activeTab.relPath!, { line: line ?? 1 })
              }
              allowExternalIde={caps.canOpenExternalIde}
              externalIdeDisabledReason={caps.externalIdeReason}
            />
          </Suspense>
        )
      }

      // Case B: Working tree / Session Baseline live Diff (canonical binding shared with rehydrateDiffTab)
      const binding = resolveEffectiveDiffBinding({
        baselineSource: activeTab.baselineSource,
        baselineSessionId: activeTab.baselineSessionId,
        validSessionIds: validProjectSessionIds,
        fallbackSessionId: projectScopedSessionId
      })
      const effectiveSessionId = binding.effectiveSessionId
      const source = binding.effectiveSource
      const switchableSessionId = effectiveSessionId ?? projectScopedSessionId
      const tabSessionTitle =
        sessions.find(
          (s) => s.id === (effectiveSessionId ?? switchableSessionId) && s.projectId === selectedProject.id
        )?.title ?? null
      const key = makeDiffViewKey(activeTab.relPath, source, effectiveSessionId)
      const view = projectState?.diffViewByKey[key]
      if (!view) {
        return renderDiffRehydrateSkeleton(activeTab.relPath, rehydrateError)
      }

      const relPath = activeTab.relPath
      const guardOpts = {
        expectedProjectId: selectedProject.id,
        expectedBaselineSha256: view.baselineSha256,
        expectedDiskSha256: view.diskSha256
      }
      return (
        <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载 Diff 视图…" />}>
          <CodeMirrorDiffView
            key={`${selectedProject.id}:${activeTab.id}`}
          projectId={selectedProject.id}
          relPath={relPath}
          view={view}
          isDetachedWindow={isDetachedWindow}
          sessionId={switchableSessionId}
          sessionTitle={tabSessionTitle}
          onOpenCommentFile={(nextRelPath) =>
            safeOpenDiffTab(selectedProject.id, nextRelPath, {
              sessionId: switchableSessionId,
              source: switchableSessionId ? 'session' : 'vcs'
            })
          }
          onDispatchReviewComments={handleDispatchReviewComments}
          entryHunk={activeTab.jumpNonce !== activeTab.jumpConsumedNonce ? activeTab.entryHunk : undefined}
          onEntryHunkConsumed={() => {
            if (activeTab.jumpNonce !== undefined) handleConsumeJump(activeTab.jumpNonce)
          }}
          sessionChangedFiles={projectScopedSessionId ? sessionDiffs : undefined}
          onSelectChangedFile={
            projectScopedSessionId
              ? (nextRelPath, entryHunk) =>
                  safeOpenDiffTab(
                    selectedProject.id,
                    nextRelPath,
                    {
                      sessionId: projectScopedSessionId,
                      source: 'session'
                    },
                    entryHunk
                  )
              : undefined
          }
          lineWrap={editorLineWrap}
          onToggleLineWrap={toggleEditorLineWrap}
          collapseUnchanged={diffCollapseUnchanged}
          onToggleCollapseUnchanged={toggleDiffCollapseUnchanged}
          initialScrollTop={scrollSnap?.scrollTop ?? 0}
          initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
          onScrollChange={(top, left) =>
            setTabScroll(selectedProject.id, activeTab.id, top, left)
          }
          onChangeBaselineSource={(nextSource) =>
            refreshDiffTab(selectedProject.id, relPath, {
              sessionId: nextSource === 'session' ? switchableSessionId : null,
              source: nextSource
            })
          }
          onAcceptHunk={
            source === 'session'
              ? async (hunkIndex) => {
                  if (!effectiveSessionId) return
                  const res = await transport.acceptDiffHunk(effectiveSessionId, relPath, hunkIndex, {
                    ...guardOpts,
                    expectedHunkId: view.hunks[hunkIndex]?.id
                  })
                  updateDiffView(
                    selectedProject.id,
                    makeDiffViewKey(relPath, 'session', effectiveSessionId),
                    res.view,
                    activeTab.id
                  )
                  refreshSessionDiffs(projectScopedSessionId, { force: true })
                  if (selectedProject.vcsType !== 'none') {
                    void refreshVcsStatusSilently(selectedProject.id)
                  }
                }
              : undefined
          }
          onRevertHunk={async (hunkIndex) => {
            if (source === 'vcs') {
              const res = await transport.revertVcsDiffHunk(selectedProject.id, relPath, hunkIndex, {
                expectedBaselineSha256: view.baselineSha256,
                expectedDiskSha256: view.diskSha256,
                expectedHunkId: view.hunks[hunkIndex]?.id
              })
              updateDiffView(
                selectedProject.id,
                makeDiffViewKey(relPath, 'vcs', effectiveSessionId),
                res.view,
                activeTab.id
              )
              refreshSessionDiffs(projectScopedSessionId, { force: true })
              if (selectedProject.vcsType !== 'none') {
                void refreshVcsStatusSilently(selectedProject.id)
              }
              return
            }
            if (!effectiveSessionId) return
            const res = await transport.revertDiffHunk(effectiveSessionId, relPath, hunkIndex, {
              ...guardOpts,
              expectedHunkId: view.hunks[hunkIndex]?.id
            })
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', effectiveSessionId),
              res.view,
              activeTab.id
            )
            refreshSessionDiffs(projectScopedSessionId, { force: true })
            if (selectedProject.vcsType !== 'none') {
              void refreshVcsStatusSilently(selectedProject.id)
            }
          }}
          onAcceptAll={
            source === 'session'
              ? async () => {
                  if (!effectiveSessionId) return
                  const res = await transport.acceptAllDiff(effectiveSessionId, relPath, guardOpts)
                  updateDiffView(
                    selectedProject.id,
                    makeDiffViewKey(relPath, 'session', effectiveSessionId),
                    res.view,
                    activeTab.id
                  )
                  refreshSessionDiffs(projectScopedSessionId, { force: true })
                  if (selectedProject.vcsType !== 'none') {
                    void refreshVcsStatusSilently(selectedProject.id)
                  }
                }
              : undefined
          }
          onRevertAll={async () => {
            if (source === 'vcs') {
              const res = await transport.revertAllVcsDiff(selectedProject.id, relPath, {
                expectedBaselineSha256: view.baselineSha256,
                expectedDiskSha256: view.diskSha256
              })
              updateDiffView(
                selectedProject.id,
                makeDiffViewKey(relPath, 'vcs', effectiveSessionId),
                res.view,
                activeTab.id
              )
              refreshSessionDiffs(projectScopedSessionId, { force: true })
              if (selectedProject.vcsType !== 'none') {
                void refreshVcsStatusSilently(selectedProject.id)
              }
              return
            }
            if (!effectiveSessionId) return
            const res = await transport.revertAllDiff(effectiveSessionId, relPath, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', effectiveSessionId),
              res.view,
              activeTab.id
            )
            refreshSessionDiffs(projectScopedSessionId, { force: true })
            if (selectedProject.vcsType !== 'none') {
              void refreshVcsStatusSilently(selectedProject.id)
            }
          }}
          onUndo={async () => {
            if (source === 'vcs') {
              const res = await transport.undoVcsDiffAction(selectedProject.id, relPath, {
                expectedBaselineSha256: view.baselineSha256,
                expectedDiskSha256: view.diskSha256,
                expectedUndoId: view.latestUndoId ?? undefined
              })
              updateDiffView(
                selectedProject.id,
                makeDiffViewKey(relPath, 'vcs', effectiveSessionId),
                res.view,
                activeTab.id
              )
              refreshSessionDiffs(projectScopedSessionId, { force: true })
              if (selectedProject.vcsType !== 'none') {
                void refreshVcsStatusSilently(selectedProject.id)
              }
              return
            }
            if (!effectiveSessionId) return
            const res = await transport.undoDiffAction(effectiveSessionId, relPath, {
              ...guardOpts,
              expectedUndoId: view.latestUndoId ?? undefined
            })
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', effectiveSessionId),
              res.view,
              activeTab.id
            )
            refreshSessionDiffs(projectScopedSessionId, { force: true })
            if (selectedProject.vcsType !== 'none') {
              void refreshVcsStatusSilently(selectedProject.id)
            }
          }}
          onRefresh={async () => {
            await refreshDiffTab(selectedProject.id, relPath, {
              sessionId: effectiveSessionId,
              source
            })
            refreshSessionDiffs(projectScopedSessionId, { force: true })
          }}
          onOpenInExternalIde={(line) =>
            void launchExternalIde({
              projectId: selectedProject.id,
              relPath,
              line: line ?? 1,
              column: 1
            })
          }
          onRevealInTree={() => handleRevealFile(relPath)}
          onHeaderContextMenu={(e, line) =>
            openFileIdeContextMenu(e, relPath, { line: line ?? 1 })
          }
          allowRevert={caps.canDiscardOrRevert}
          revertDisabledReason={caps.discardReason}
          allowExternalIde={caps.canOpenExternalIde}
          externalIdeDisabledReason={caps.externalIdeReason}
        />
        </Suspense>
      )
    }

    return null
  }

  const hasAnyDiffConflict = closableTabs.some((tab) => {
    if (tab.kind !== 'diff') return false
    const cacheKey = resolveTabDiffCacheKey(tab)
    const loadedView = cacheKey ? projectState?.diffViewByKey[cacheKey] : undefined
    const meta = projectState?.diffMetaByTabId[tab.id]
    return Boolean(loadedView?.externalConflict ?? meta?.externalConflict)
  })

  const renderPrimaryTabItem = (tab: WorkbenchTab) => {
    const isActive = tab.id === activeSectionId
    const icon =
      tab.kind === 'files' ? (
        <FolderTree size={13} />
      ) : tab.kind === 'vcs' ? (
        <GitBranch size={13} />
      ) : tab.kind === 'diff-hub' ? (
        <FileDiff size={13} style={closableTabs.length > 0 || isActive ? { color: 'var(--amber)' } : undefined} />
      ) : tab.kind === 'plugins' ? (
        <Plug size={13} />
      ) : tab.kind === 'activity' ? (
        <Activity
          size={13}
          style={scopedActiveActivityCount > 0 ? { color: 'var(--accent)' } : undefined}
        />
      ) : (
        <Terminal size={13} />
      )

    let sectionBadge: React.ReactNode = null
    if (tab.kind === 'diff-hub') {
      if (hasAnyDiffConflict) {
        sectionBadge = (
          <span className="tab-diff-badge tab-diff-badge--conflict" title="存在外部磁盘冲突">
            !
          </span>
        )
      } else if (closableTabs.length > 0) {
        sectionBadge = (
          <span
            className={`tab-section-count ${isActive ? 'active' : ''}`}
            title={`已打开 ${closableTabs.length} 个 Diff / 文件预览标签页`}
          >
            {closableTabs.length > 99 ? '99+' : closableTabs.length}
          </span>
        )
      }
    } else if (tab.kind === 'plugins' && enabledPluginCount > 0) {
      sectionBadge = (
        <span
          className={`tab-section-count ${isActive ? 'active' : ''}`}
          title={`已启用 ${enabledPluginCount} 个插件`}
        >
          {enabledPluginCount > 99 ? '99+' : enabledPluginCount}
        </span>
      )
    } else if (tab.kind === 'activity' && scopedTotalActivityCount > 0) {
      sectionBadge = (
        <span
          className={`tab-section-count ${isActive ? 'active' : ''} ${
            scopedActiveActivityCount > 0 ? 'is-running' : ''
          }`}
          title={
            scopedActiveActivityCount > 0
              ? `${scopedActiveActivityCount} 个运行中 / 共 ${scopedTotalActivityCount} 项监控对象`
              : `共 ${scopedTotalActivityCount} 项子 Agent / 后台任务`
          }
        >
          {scopedActiveActivityCount > 0
            ? scopedActiveActivityCount
            : scopedTotalActivityCount > 99
              ? '99+'
              : scopedTotalActivityCount}
        </span>
      )
    }

    const primaryShortcutBinding =
      tab.kind === 'files'
        ? shortcuts.focusFiles
        : tab.kind === 'vcs'
          ? shortcuts.focusVcs
          : tab.kind === 'diff-hub'
            ? shortcuts.focusDiff
            : tab.kind === 'terminal'
              ? shortcuts.focusTerminal
              : tab.kind === 'plugins'
                ? shortcuts.togglePluginDock
                : null
    const primaryShortcutHint = primaryShortcutBinding
      ? ` (${formatShortcutDisplay(primaryShortcutBinding)})`
      : ''

    return (
      <div
        key={tab.id}
        role="tab"
        aria-selected={isActive}
        className={`tab-btn tab-btn--builtin ${isActive ? 'active' : ''}`}
        onContextMenu={(e) => handleTabContextMenu(e, tab)}
      >
        <button
          ref={(el) => {
            tabButtonRefs.current[tab.id] = el
          }}
          type="button"
          className="tab-btn-main"
          tabIndex={isActive ? 0 : -1}
          title={
            tab.kind === 'diff-hub'
              ? closableTabs.length > 0
                ? `Diff 与文件预览${primaryShortcutHint}（已打开 ${closableTabs.length} 个标签 · 右键批量关闭）`
                : `Diff 与文件预览${primaryShortcutHint}`
              : `${tab.title}${primaryShortcutHint}（右键批量关闭已打开标签）`
          }
          onClick={() => handleSelectPrimaryTab(selectedProject.id, tab)}
        >
          {icon}
          <span className="tab-btn-title">{tab.title}</span>
          {sectionBadge}
        </button>
      </div>
    )
  }

  const renderDocTabItem = (tab: WorkbenchTab) => {
    const isActive = tab.id === activeTabId
    const disambig = disambigLabels[tab.id]?.disambiguator
    const icon =
      tab.kind === 'diff' ? (
        <FileDiff size={12} style={{ color: 'var(--amber)', flexShrink: 0 }} />
      ) : (
        <FileCode2 size={12} style={{ color: 'var(--tone-info-text)', flexShrink: 0 }} />
      )

    let diffBadge: React.ReactNode = null
    if (tab.kind === 'diff') {
      const cacheKey = resolveTabDiffCacheKey(tab)
      const loadedView = cacheKey ? projectState?.diffViewByKey[cacheKey] : undefined
      const meta = projectState?.diffMetaByTabId[tab.id]
      const conflict = loadedView?.externalConflict ?? meta?.externalConflict ?? false
      const hunks =
        loadedView !== undefined
          ? loadedView.totalHunkCount ?? loadedView.hunks.length
          : meta?.hunkCount ?? 0
      if (conflict) {
        diffBadge = (
          <span className="tab-diff-badge tab-diff-badge--conflict" title="检测到外部磁盘冲突">
            !
          </span>
        )
      } else if (hunks > 0) {
        diffBadge = (
          <span className="tab-diff-badge" title={`${hunks} 处改动块`}>
            {hunks > 99 ? '99+' : hunks}
          </span>
        )
      }
    }

    return (
      <div
        key={tab.id}
        ref={isActive ? activeTabElRef : undefined}
        role="tab"
        aria-selected={isActive}
        className={`doc-tab ${isActive ? 'active' : ''}`}
        onContextMenu={(e) => handleTabContextMenu(e, tab)}
        onMouseDown={(e) => {
          if (e.button === 1) {
            e.preventDefault()
          }
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault()
            closeTab(selectedProject.id, tab.id)
          }
        }}
      >
        <button
          ref={(el) => {
            tabButtonRefs.current[tab.id] = el
          }}
          type="button"
          className="doc-tab-main"
          tabIndex={isActive ? 0 : -1}
          title={
            tab.relPath
              ? `${tab.relPath}（中键关闭${shortcuts.tabClose ? ` · ${formatShortcutDisplay(shortcuts.tabClose)} 关闭当前` : ''}${shortcuts.tabNext ? ` · ${formatShortcutDisplay(shortcuts.tabNext)} 切换标签` : ''} · 右键更多操作）`
              : tab.title
          }
          onClick={() => setActiveTab(selectedProject.id, tab.id)}
        >
          {icon}
          <span className="doc-tab-title">{tab.title}</span>
          {disambig && (
            <span className="tab-btn-disambig" title={tab.relPath}>
              {disambig}
            </span>
          )}
          {diffBadge}
        </button>
        <button
          type="button"
          className="icon-btn icon-btn-sm doc-tab-close"
          title={`关闭标签页${shortcuts.tabClose ? ` (${formatShortcutDisplay(shortcuts.tabClose)})` : ''}`}
          aria-label={`关闭 ${tab.title}`}
          onClick={() => closeTab(selectedProject.id, tab.id)}
        >
          <X size={11} />
        </button>
      </div>
    )
  }

  const showDetachedPopout = canShowDetachedWindowAction({
    isLocalElectron,
    isRemote: caps.isRemote,
    isDetachedWorkbench: isDetachedWindow,
    hasProject: Boolean(selectedProject)
  })

  return (
    <section className={`panel right-workbench ${isHubActive ? 'is-hub-active' : ''}`}>
      {/* Row 1: Compact Focus Navigation (shown when drilled into a tool view; hidden on Hub overview) */}
      {!isHubActive && (
        <div
          key="workbench-focus-bar"
          className="tab-bar tab-bar--workbench-focus"
          role="tablist"
          aria-label="右侧工作台一级标签栏"
          onKeyDown={handlePrimaryTabListKeyDown}
        >
          <button
            type="button"
            className="icon-btn icon-btn-sm workbench-back-hub-btn"
            title="返回工作台总览 (Hub)"
            aria-label="返回工作台总览"
            onClick={() => setActiveTab(selectedProject.id, 'builtin:hub')}
          >
            <ArrowLeft size={13} />
          </button>

          <div className="tab-bar-pinned">
            {visibleBuiltinTabs.map((tab) => renderPrimaryTabItem(tab))}
          </div>

          {showDetachedPopout && (
            <div className="tab-bar-overflow">
              <button
                type="button"
                className="icon-btn icon-btn-sm tab-bar-popout-btn"
                title="在独立窗口弹出审阅（双屏并行审阅 Diff / VCS / 终端，关闭辅窗不影响后台任务）"
                aria-label="在独立窗口弹出审阅"
                onClick={handleOpenDetachedWindow}
              >
                <ExternalLink size={12} />
              </button>
            </div>
          )}
        </div>
      )}

      <div key="workbench-body" className="right-workbench-body">
        {isDiffSectionActive ? (
          <div className="diff-workspace-pane">
            {/* Row 2: Secondary Multi-Tab Strip for Diff & File Preview tabs (mirroring TerminalPanel) */}
            {closableTabs.length > 0 && (
              <div className="doc-tab-bar">
                <div
                  ref={tabScrollRef}
                  className="tab-bar-scroll doc-tab-bar-scroll"
                  role="tablist"
                  aria-label="Diff 与文件预览标签栏"
                  onKeyDown={handleDocTabListKeyDown}
                  onWheel={(e) => {
                    const el = tabScrollRef.current
                    if (!el || el.scrollWidth <= el.clientWidth) return
                    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                      el.scrollLeft += e.deltaY
                      e.preventDefault()
                    }
                  }}
                >
                  {closableTabs.map((tab) => renderDocTabItem(tab))}
                </div>

                <div ref={allTabsWrapRef} className="doc-tab-bar-actions">
                  <button
                    type="button"
                    className={`icon-btn icon-btn-sm tab-bar-overflow-btn ${allTabsMenuOpen ? 'is-active' : ''}`}
                    aria-haspopup="menu"
                    aria-expanded={allTabsMenuOpen}
                    aria-label={`全部已打开标签页（共 ${closableTabs.length} 个）`}
                    title={`全部已打开标签页（共 ${closableTabs.length} 个）`}
                    onClick={() => setAllTabsMenuOpen((v) => !v)}
                  >
                    <List size={12} />
                    <span className="tab-bar-overflow-count">{closableTabs.length}</span>
                  </button>

                  {allTabsMenuOpen && (
                    <div
                      className="tab-bar-all-menu"
                      role="menu"
                      aria-label="全部已打开的 Diff 与文件预览标签页"
                    >
                      <div className="tab-bar-all-menu-header">
                        <span>已打开标签 ({closableTabs.length})</span>
                        <button
                          type="button"
                          className="ghost"
                          style={{ fontSize: 11, padding: '1px 6px' }}
                          onClick={() => {
                            closeAllClosableTabs(selectedProject.id)
                            setAllTabsMenuOpen(false)
                          }}
                        >
                          关闭全部
                        </button>
                      </div>
                      <div className="tab-bar-all-menu-list">
                        {closableTabs.map((tab) => {
                          const isActive = tab.id === activeTabId
                          const disambig = disambigLabels[tab.id]?.disambiguator
                          return (
                            <div
                              key={`all-tab:${tab.id}`}
                              className={`tab-bar-all-menu-item ${isActive ? 'active' : ''}`}
                            >
                              <button
                                type="button"
                                role="menuitem"
                                className="tab-bar-all-menu-select"
                                title={tab.relPath ?? tab.title}
                                onClick={() => {
                                  setActiveTab(selectedProject.id, tab.id)
                                  setAllTabsMenuOpen(false)
                                }}
                              >
                                {tab.kind === 'diff' ? (
                                  <FileDiff size={12} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                                ) : (
                                  <FileCode2
                                    size={12}
                                    style={{ color: 'var(--tone-info-text)', flexShrink: 0 }}
                                  />
                                )}
                                <span className="ellipsis">{tab.title}</span>
                                {disambig && <span className="tab-btn-disambig">{disambig}</span>}
                              </button>
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                title="关闭标签页"
                                aria-label={`关闭 ${tab.title}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  closeTab(selectedProject.id, tab.id)
                                }}
                              >
                                <X size={11} />
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
            <div className="diff-workspace-stage">{renderActiveContent()}</div>
          </div>
        ) : (
          renderActiveContent()
        )}
        {effectiveMountedTerminalProjectIds.map((pid) => {
          const isTerminalVisible = selectedProject.id === pid && activeTab?.kind === 'terminal'
          return (
            <div
              key={`terminal-keepalive:${pid}`}
              className="terminal-keepalive-slot"
              style={{ display: isTerminalVisible ? 'flex' : 'none' }}
              aria-hidden={!isTerminalVisible}
            >
              <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载终端…" />}>
                <TerminalPanel
                  projectId={pid}
                  visible={isWorkbenchVisible && isTerminalVisible}
                  activateNonce={terminalActivateNonceByProject[pid] ?? 0}
                />
              </Suspense>
            </div>
          )
        })}
        {/* Persistent embedded GlobalPluginDock slot — keeps active <webview> mounted across project/tab switches */}
        {pluginDockKeepAliveSlot}
      </div>
    </section>
  )
}
