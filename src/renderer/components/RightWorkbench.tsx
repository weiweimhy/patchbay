import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  ExternalLink,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  FolderSearch,
  FolderTree,
  GitBranch,
  History,
  Loader2,
  RefreshCw,
  Search,
  Terminal,
  X
} from 'lucide-react'
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, lineNumbers } from '@codemirror/view'
import { oneDark } from '@codemirror/theme-one-dark'
import type { FileContentResult, FileSearchMatch, FileTreeEntry, VcsFileStatus } from '@shared/types'
import { useFixedVirtualList } from '../hooks/useVirtualList'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import {
  makeCommitDiffViewKey,
  makeDiffViewKey,
  resolveDiffTabCacheKey,
  useWorkbenchStore,
  type WorkbenchTab
} from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  languageExtensionFor,
  normalizeDocNewlines,
  obsidianEditorTheme
} from '../utils/codeMirrorShared'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import {
  buildFileTreeDisplayRows,
  buildVcsStatusMaps,
  computeMinimalTextChange,
  getFileExtensionTone
} from '../utils/workbenchHelpers'
import { CodeMirrorDiffView } from './CodeMirrorDiffView'
import { TerminalPanel } from './TerminalPanel'
import { VcsPanel } from './VcsPanel'

const FILE_TREE_ROW_HEIGHT = 28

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
  activeFileRelPath: string | null
  revealRequest: { relPath: string; nonce: number } | null
  onRevealConsumed: () => void
  onOpenRootMenu: (e: React.MouseEvent) => void
  onOpenFileMenu: OpenFileMenuFn
  onOpenRootInIde: () => void
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  onRefreshTree: () => Promise<void>
  onCollapseAll: () => void
  onToggleDir: (relPath: string) => void
  onRetryDir: (relPath: string) => void
  onOpenPreview: (relPath: string) => void
  onOpenDiff: (relPath: string) => void
  onOpenBlame: (relPath: string) => void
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
  activeFileRelPath,
  revealRequest,
  onRevealConsumed,
  onOpenRootMenu,
  onOpenFileMenu,
  onOpenRootInIde,
  canOpenExternalIde,
  externalIdeReason,
  onRefreshTree,
  onCollapseAll,
  onToggleDir,
  onRetryDir,
  onOpenPreview,
  onOpenDiff,
  onOpenBlame
}) => {
  const [searchQuery, setSearchQuery] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [deepMatches, setDeepMatches] = useState<FileSearchMatch[]>([])
  const [deepSearching, setDeepSearching] = useState(false)
  const [revealedPath, setRevealedPath] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const revealTimerRef = useRef<number | null>(null)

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
    if (!trimmed) {
      setDeepMatches([])
      setDeepSearching(false)
      return
    }
    let cancelled = false
    setDeepSearching(true)
    const timer = window.setTimeout(() => {
      void transport
        .searchProjectFiles(projectId, trimmed, 40)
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
  }, [projectId, searchQuery])

  const extraDeepMatches = useMemo(() => {
    if (!searchQuery.trim()) return []
    return deepMatches.filter((m) => !loadedVisiblePaths.has(m.relPath))
  }, [deepMatches, loadedVisiblePaths, searchQuery])

  const { scrollRef, range, onScroll, scrollToIndex } = useFixedVirtualList({
    itemCount: displayRows.length,
    itemHeight: FILE_TREE_ROW_HEIGHT,
    overscan: 10
  })

  // Handle "Reveal in File Tree" jump & pulse highlight
  useEffect(() => {
    if (!revealRequest) return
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
    }
    onRevealConsumed()
  }, [revealRequest, displayRows, searchQuery, scrollToIndex, onRevealConsumed])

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
    void onRefreshTree().finally(() => {
      setRefreshing(false)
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
          <span style={{ color: 'var(--text-2)', fontWeight: 400 }}>({displayRows.length})</span>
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

      {/* Compact File Tree Filter Search Box */}
      <div className="file-tree-search-bar">
        <Search size={12} className="file-tree-search-icon" />
        <input
          ref={searchInputRef}
          type="text"
          className="file-tree-search-input"
          placeholder="过滤文件名或路径..."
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
      </div>

      {rootError && (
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
        {rootLoading ? (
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
                    onOpenFileMenu(e, entry.relPath, {
                      line: 1,
                      isDirectory: entry.isDirectory,
                      extraItems: entry.isDirectory
                        ? undefined
                        : [
                            {
                              id: 'preview-file',
                              label: '打开只读预览',
                              onSelect: () => onOpenPreview(entry.relPath)
                            },
                            {
                              id: 'diff-file',
                              label: '打开内联 Diff',
                              onSelect: () => onOpenDiff(entry.relPath)
                            },
                            {
                              id: 'blame-file',
                              label: '查看单文件历史 / Blame',
                              onSelect: () => onOpenBlame(entry.relPath)
                            }
                          ]
                    })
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
                  未展开子目录匹配 ({extraDeepMatches.length})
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
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

interface ReadOnlyCodePreviewProps {
  file: FileContentResult
  tab: WorkbenchTab
  initialScrollTop: number
  initialScrollLeft: number
  onScrollChange: (scrollTop: number, scrollLeft: number) => void
  onConsumeJump: (nonce: number) => void
  onOpenFileMenu: OpenFileMenuFn
  onOpenInIde: (line: number) => void
  onRevealInTree: () => void
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  onOpenDiff: () => void
  onOpenBlame: () => void
}

const ReadOnlyCodePreview: React.FC<ReadOnlyCodePreviewProps> = ({
  file,
  tab,
  initialScrollTop,
  initialScrollLeft,
  onScrollChange,
  onConsumeJump,
  onOpenFileMenu,
  onOpenInIde,
  onRevealInTree,
  canOpenExternalIde,
  externalIdeReason,
  onOpenDiff,
  onOpenBlame
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorViewRef = useRef<EditorView | null>(null)
  const languageCompartmentRef = useRef<Compartment>(new Compartment())
  const mountedRelPathRef = useRef<string>(file.relPath)
  const initialContentRef = useRef({ relPath: file.relPath, content: file.content })
  initialContentRef.current = { relPath: file.relPath, content: file.content }

  const onScrollChangeRef = useRef(onScrollChange)
  onScrollChangeRef.current = onScrollChange
  const onOpenFileMenuRef = useRef(onOpenFileMenu)
  onOpenFileMenuRef.current = onOpenFileMenu
  const latestScrollRef = useRef({ scrollTop: initialScrollTop, scrollLeft: initialScrollLeft })
  const pulseTimerRef = useRef<number | null>(null)

  // Mount read-only syntax-highlighted CM6 EditorView once per preview tab
  useEffect(() => {
    const container = hostRef.current
    if (!container) return

    const initial = initialContentRef.current
    const langCompartment = new Compartment()
    languageCompartmentRef.current = langCompartment
    mountedRelPathRef.current = initial.relPath

    const state = EditorState.create({
      doc: normalizeDocNewlines(initial.content),
      extensions: [
        lineNumbers(),
        oneDark,
        obsidianEditorTheme,
        langCompartment.of(languageExtensionFor(initial.relPath)),
        previewHighlightField,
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
    restoreScroll()
    const restoreRaf = window.requestAnimationFrame(restoreScroll)

    let scrollRaf: number | null = null
    const handleScroll = () => {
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

    return () => {
      window.cancelAnimationFrame(restoreRaf)
      if (scrollRaf !== null) {
        window.cancelAnimationFrame(scrollRaf)
        scrollRaf = null
      }
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current)
        pulseTimerRef.current = null
      }
      latestScrollRef.current = {
        scrollTop: scrollDom.scrollTop,
        scrollLeft: scrollDom.scrollLeft
      }
      onScrollChangeRef.current(scrollDom.scrollTop, scrollDom.scrollLeft)
      scrollDom.removeEventListener('scroll', handleScroll)
      editorView.destroy()
      if (editorViewRef.current === editorView) {
        editorViewRef.current = null
      }
    }
  }, [tab.id])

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

  // Apply line highlight & one-shot jump with 1.2s pulse without overwriting user scroll on tab return
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return

    const isFreshJump =
      tab.startLine !== undefined &&
      tab.startLine > 0 &&
      tab.jumpNonce !== undefined &&
      tab.jumpNonce !== tab.jumpConsumedNonce

    editorView.dispatch({
      effects: setPreviewHighlightEffect.of({
        startLine: tab.startLine,
        endLine: tab.endLine,
        pulsing: isFreshJump
      })
    })

    if (!isFreshJump || !tab.startLine || tab.jumpNonce === undefined) {
      return
    }

    const clampedLine = Math.min(Math.max(1, tab.startLine), Math.max(1, editorView.state.doc.lines))
    const lineObj = editorView.state.doc.line(clampedLine)
    const rafId = window.requestAnimationFrame(() => {
      if (editorViewRef.current !== editorView) return
      editorView.dispatch({
        effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' })
      })
    })
    onConsumeJump(tab.jumpNonce)

    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current)
    }
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null
      if (editorViewRef.current === editorView) {
        editorView.dispatch({
          effects: setPreviewHighlightEffect.of({
            startLine: tab.startLine,
            endLine: tab.endLine,
            pulsing: false
          })
        })
      }
    }, 1200)

    return () => {
      window.cancelAnimationFrame(rafId)
    }
  }, [tab.id, tab.startLine, tab.endLine, tab.jumpNonce, tab.jumpConsumedNonce, onConsumeJump])

  const handleCopyRelPath = () => {
    void navigator.clipboard
      .writeText(file.relPath)
      .then(() => {
        pushToast({ message: `已复制相对路径：${file.relPath}`, tone: 'success', durationMs: 2000 })
      })
      .catch(() => {
        pushToast({ message: '复制相对路径失败', tone: 'error', durationMs: 2400 })
      })
  }

  return (
    <div className="preview-pane-root">
      <div
        className="workbench-subbar"
        onContextMenu={(e) => onOpenFileMenu(e, file.relPath, { line: tab.startLine ?? 1 })}
      >
        <span className="ellipsis" style={{ fontFamily: 'var(--mono)', fontSize: 12 }} title={file.relPath}>
          {file.relPath}{' '}
          <span style={{ color: 'var(--text-2)' }}>
            ({file.lineCount} 行 · {file.lineEnding})
          </span>
        </span>
        <div className="workbench-subbar-actions">
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="在文件树中定位此文件"
            aria-label="在文件树中定位此文件"
            onClick={onRevealInTree}
          >
            <FolderSearch size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="复制相对路径"
            aria-label="复制相对路径"
            onClick={handleCopyRelPath}
          >
            <Copy size={13} />
          </button>
          <button
            type="button"
            className="ghost"
            disabled={!canOpenExternalIde}
            title={
              canOpenExternalIde
                ? `在外部 IDE 打开 ${file.relPath}:${tab.startLine ?? 1}`
                : externalIdeReason ?? '远端策略已禁用外部 IDE'
            }
            onClick={() => onOpenInIde(tab.startLine ?? 1)}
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
        </div>
      </div>

      {file.truncated && (
        <div className="preview-truncated-banner">
          <span className="preview-truncated-text">
            <AlertTriangle size={13} />
            文件体积超出预览上限，当前仅展示前部内容（共 {file.lineCount} 行）。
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
            onClick={() => onOpenInIde(tab.startLine ?? 1)}
          >
            <ExternalLink size={12} />
            在外部 IDE 查看完整文件
          </button>
        </div>
      )}

      <div
        ref={hostRef}
        className="preview-cm-host"
        onContextMenu={(e) => {
          const editorView = editorViewRef.current
          let lineNo = tab.startLine ?? 1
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

export const RightWorkbench: React.FC = () => {
  const { projects, sessions, selectedProjectId, activeSessionId } = useWorkspaceStore()
  const { openMenu, launchExternalIde } = useContextMenuStore()
  const caps = useRemoteCapabilities()
  const {
    byProject,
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
    collapseAllDirectories,
    revealFileInTree,
    clearRevealRequest,
    openFilePreview,
    rehydratePreviewTab,
    openDiffTab,
    refreshDiffTab,
    rehydrateDiffTab,
    updateDiffView,
    refreshVcs,
    loadFileHistoryAndBlame
  } = useWorkbenchStore()

  const [rehydrateError, setRehydrateError] = useState<string | null>(null)
  const [rehydrateNonce, setRehydrateNonce] = useState(0)
  const [mountedTerminalProjectIds, setMountedTerminalProjectIds] = useState<string[]>([])
  const tabBarRef = useRef<HTMLDivElement | null>(null)
  const activeTabElRef = useRef<HTMLDivElement | null>(null)
  const vcsInitLoadedRef = useRef<Set<string>>(new Set())

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null
  // Only bind a session to this project's Diff when that session ACTUALLY belongs to selectedProject!
  const projectScopedSessionId =
    sessions.find((s) => s.id === activeSessionId && s.projectId === selectedProjectId)?.id ?? null

  const projectState = selectedProject ? byProject[selectedProject.id] : undefined
  const tabs = projectState?.tabs ?? []
  const activeTabId = projectState?.activeTabId ?? 'builtin:files'
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]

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
  }, [projects])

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
    ensureProject(selectedProjectId)
    void loadDirectory(selectedProjectId, '').catch(() => {
      // Error surfaced inside VirtualizedFileTree via dirErrors['']
    })
  }, [selectedProjectId, ensureProject, loadDirectory])

  // Lazily warm VCS status once per VCS project so file tree dots appear immediately
  useEffect(() => {
    if (!selectedProject || selectedProject.vcsType === 'none') return
    if (vcsInitLoadedRef.current.has(selectedProject.id)) return
    vcsInitLoadedRef.current.add(selectedProject.id)
    void refreshVcs(selectedProject.id)
  }, [selectedProject, refreshVcs])

  // Auto-scroll active tab into view when activeTabId changes
  useEffect(() => {
    const el = activeTabElRef.current
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    }
  }, [activeTabId, selectedProjectId])

  // Lazy rehydration when switching back to an LRU-evicted Diff or Preview tab
  useEffect(() => {
    if (!selectedProject || !activeTab) return
    setRehydrateError(null)

    if (activeTab.kind === 'preview' && activeTab.relPath) {
      if (!projectState?.fileContentByPath[activeTab.relPath]) {
        let cancelled = false
        void rehydratePreviewTab(selectedProject.id, activeTab.id).catch((err) => {
          if (!cancelled) {
            setRehydrateError(err instanceof Error ? err.message : String(err))
          }
        })
        return () => {
          cancelled = true
        }
      }
      return
    }

    if (activeTab.kind === 'diff' && activeTab.relPath) {
      const key = activeTab.commitRev
        ? makeCommitDiffViewKey(activeTab.commitRev, activeTab.relPath)
        : (() => {
            const tabSessionId =
              activeTab.baselineSessionId &&
              sessions.some(
                (s) => s.id === activeTab.baselineSessionId && s.projectId === selectedProject.id
              )
                ? activeTab.baselineSessionId
                : projectScopedSessionId
            const source = activeTab.baselineSource ?? (tabSessionId ? 'session' : 'vcs')
            return makeDiffViewKey(activeTab.relPath, source, tabSessionId)
          })()
      if (!projectState?.diffViewByKey[key]) {
        let cancelled = false
        void rehydrateDiffTab(selectedProject.id, activeTab.id, projectScopedSessionId).catch(
          (err) => {
            if (!cancelled) {
              setRehydrateError(err instanceof Error ? err.message : String(err))
            }
          }
        )
        return () => {
          cancelled = true
        }
      }
    }
  }, [
    selectedProject,
    activeTab,
    projectState?.fileContentByPath,
    projectState?.diffViewByKey,
    projectScopedSessionId,
    sessions,
    rehydratePreviewTab,
    rehydrateDiffTab,
    rehydrateNonce
  ])

  const handleRetryRehydrate = useCallback(() => {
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

  if (!selectedProject) {
    return (
      <section className="panel right-workbench right-workbench-empty">
        <div className="workbench-empty-card">
          <div className="workbench-empty-icon">
            <FolderTree size={24} />
          </div>
          <h4 className="workbench-empty-title">右侧独立工作台</h4>
          <p className="workbench-empty-desc">
            在左侧添加或选择一个项目，即可无需活跃会话独立使用文件树、只读语法预览、全文内联 Diff、Git/SVN 视图与持久化终端。
          </p>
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

  const handleTabContextMenu = (e: React.MouseEvent, tab: WorkbenchTab) => {
    e.preventDefault()
    e.stopPropagation()

    const tabIndex = tabs.findIndex((t) => t.id === tab.id)
    const closableTabs = tabs.filter((t) => !t.id.startsWith('builtin:'))
    const hasOtherClosable = closableTabs.some((t) => t.id !== tab.id)
    const hasRightClosable =
      tabIndex >= 0 && tabs.slice(tabIndex + 1).some((t) => !t.id.startsWith('builtin:'))
    const hasAnyClosable = closableTabs.length > 0

    const batchCloseItems = [
      ...(!tab.id.startsWith('builtin:')
        ? [
            {
              id: 'close-tab',
              label: '关闭标签页',
              dividerBefore: Boolean(tab.relPath),
              onSelect: () => closeTab(selectedProject.id, tab.id)
            }
          ]
        : []),
      {
        id: 'close-other-tabs',
        label: '关闭其他标签页',
        disabled: !hasOtherClosable,
        dividerBefore: tab.id.startsWith('builtin:') ? false : undefined,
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
        label: '关闭全部非内置标签页',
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
      const key = tab.commitRev
        ? makeCommitDiffViewKey(tab.commitRev, relPath)
        : (() => {
            const tabSessionId =
              tab.baselineSessionId &&
              sessions.some(
                (s) => s.id === tab.baselineSessionId && s.projectId === selectedProject.id
              )
                ? tab.baselineSessionId
                : projectScopedSessionId
            const source = tab.baselineSource ?? (tabSessionId ? 'session' : 'vcs')
            return makeDiffViewKey(relPath, source, tabSessionId)
          })()
      const view = projectState?.diffViewByKey[key]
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
          onSelect: () => void revealFileInTree(selectedProject.id, relPath)
        },
        ...batchCloseItems
      ]
    })
  }

  const activeFileRelPath =
    activeTab && (activeTab.kind === 'preview' || activeTab.kind === 'diff')
      ? activeTab.relPath ?? null
      : null

  const renderDiffRehydrateSkeleton = (relPath: string, errorMessage: string | null) => (
    <div className="diff-view-root">
      <div className="diff-toolbar diff-toolbar--skeleton">
        <div className="diff-toolbar-left">
          <span className="ellipsis diff-toolbar-path" title={relPath}>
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

  const renderActiveContent = () => {
    if (!activeTab) return null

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
          activeFileRelPath={activeFileRelPath}
          revealRequest={projectState?.revealRequest ?? null}
          onRevealConsumed={handleRevealConsumed}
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
          }}
          onCollapseAll={() => collapseAllDirectories(selectedProject.id)}
          onToggleDir={(relPath) => void toggleDirectory(selectedProject.id, relPath)}
          onRetryDir={(relPath) => void loadDirectory(selectedProject.id, relPath).catch(() => {})}
          onOpenPreview={(relPath) => void openFilePreview(selectedProject.id, relPath)}
          onOpenDiff={(relPath) =>
            void openDiffTab(selectedProject.id, relPath, {
              sessionId: projectScopedSessionId,
              source: projectScopedSessionId ? 'session' : 'vcs'
            })
          }
          onOpenBlame={(relPath) => void loadFileHistoryAndBlame(selectedProject.id, relPath)}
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
        return (
          <div className="workbench-rehydrate-state">
            <div className="workbench-rehydrate-card">
              <span>二进制文件（{file.relPath}），不支持文本预览。</span>
            </div>
          </div>
        )
      }
      const scrollSnap = projectState?.tabScrollById[activeTab.id]
      return (
        <ReadOnlyCodePreview
          key={activeTab.id}
          file={file}
          tab={activeTab}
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
          onRevealInTree={() => void revealFileInTree(selectedProject.id, file.relPath)}
          canOpenExternalIde={caps.canOpenExternalIde}
          externalIdeReason={caps.externalIdeReason}
          onOpenDiff={() =>
            void openDiffTab(selectedProject.id, file.relPath, {
              sessionId: projectScopedSessionId,
              source: projectScopedSessionId ? 'session' : 'vcs'
            })
          }
          onOpenBlame={() => void loadFileHistoryAndBlame(selectedProject.id, file.relPath)}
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
          <CodeMirrorDiffView
            key={activeTab.id}
            relPath={activeTab.relPath}
            view={view}
            readOnlyCommitDiff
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
            onRevealInTree={() => void revealFileInTree(selectedProject.id, activeTab.relPath!)}
            onHeaderContextMenu={(e, line) =>
              openFileIdeContextMenu(e, activeTab.relPath!, { line: line ?? 1 })
            }
            allowExternalIde={caps.canOpenExternalIde}
            externalIdeDisabledReason={caps.externalIdeReason}
          />
        )
      }

      // Case B: Working tree / Session Baseline live Diff (strictly bound to tab's owned session)
      const tabSessionId =
        activeTab.baselineSessionId &&
        sessions.some(
          (s) => s.id === activeTab.baselineSessionId && s.projectId === selectedProject.id
        )
          ? activeTab.baselineSessionId
          : projectScopedSessionId
      const tabSessionTitle =
        sessions.find((s) => s.id === tabSessionId && s.projectId === selectedProject.id)?.title ??
        null
      const source = activeTab.baselineSource ?? (tabSessionId ? 'session' : 'vcs')
      const key = makeDiffViewKey(activeTab.relPath, source, tabSessionId)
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
        <CodeMirrorDiffView
          key={activeTab.id}
          relPath={relPath}
          view={view}
          sessionId={tabSessionId}
          sessionTitle={tabSessionTitle}
          initialScrollTop={scrollSnap?.scrollTop ?? 0}
          initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
          onScrollChange={(top, left) =>
            setTabScroll(selectedProject.id, activeTab.id, top, left)
          }
          onChangeBaselineSource={(nextSource) =>
            refreshDiffTab(selectedProject.id, relPath, {
              sessionId: tabSessionId,
              source: nextSource
            })
          }
          onAcceptHunk={async (hunkIndex) => {
            if (!tabSessionId) return
            const res = await transport.acceptDiffHunk(tabSessionId, relPath, hunkIndex, {
              ...guardOpts,
              expectedHunkId: view.hunks[hunkIndex]?.id
            })
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view,
              activeTab.id
            )
          }}
          onRevertHunk={async (hunkIndex) => {
            if (!tabSessionId) return
            const res = await transport.revertDiffHunk(tabSessionId, relPath, hunkIndex, {
              ...guardOpts,
              expectedHunkId: view.hunks[hunkIndex]?.id
            })
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view,
              activeTab.id
            )
          }}
          onAcceptAll={async () => {
            if (!tabSessionId) return
            const res = await transport.acceptAllDiff(tabSessionId, relPath, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view,
              activeTab.id
            )
          }}
          onRevertAll={async () => {
            if (!tabSessionId) return
            const res = await transport.revertAllDiff(tabSessionId, relPath, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view,
              activeTab.id
            )
          }}
          onUndo={async () => {
            if (!tabSessionId) return
            const res = await transport.undoDiffAction(tabSessionId, relPath, {
              ...guardOpts,
              expectedUndoId: view.latestUndoId ?? undefined
            })
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view,
              activeTab.id
            )
          }}
          onRefresh={() =>
            refreshDiffTab(selectedProject.id, relPath, {
              sessionId: tabSessionId,
              source
            })
          }
          onOpenInExternalIde={(line) =>
            void launchExternalIde({
              projectId: selectedProject.id,
              relPath,
              line: line ?? 1,
              column: 1
            })
          }
          onRevealInTree={() => void revealFileInTree(selectedProject.id, relPath)}
          onHeaderContextMenu={(e, line) =>
            openFileIdeContextMenu(e, relPath, { line: line ?? 1 })
          }
          allowRevert={caps.canDiscardOrRevert}
          revertDisabledReason={caps.discardReason}
          allowExternalIde={caps.canOpenExternalIde}
          externalIdeDisabledReason={caps.externalIdeReason}
        />
      )
    }

    return null
  }

  return (
    <section className="panel right-workbench">
      {/* Multi-Tab Bar (bound to selectedProjectId, completely independent of sessions) */}
      <div
        ref={tabBarRef}
        className="tab-bar"
        role="tablist"
        aria-label="右侧工作台标签栏"
        onWheel={(e) => {
          const el = tabBarRef.current
          if (!el || el.scrollWidth <= el.clientWidth) return
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            el.scrollLeft += e.deltaY
            e.preventDefault()
          }
        }}
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId
          const isBuiltin = tab.id.startsWith('builtin:')
          const icon =
            tab.kind === 'files' ? (
              <FolderTree size={13} />
            ) : tab.kind === 'vcs' ? (
              <GitBranch size={13} />
            ) : tab.kind === 'terminal' ? (
              <Terminal size={13} />
            ) : tab.kind === 'diff' ? (
              <FileDiff size={13} style={{ color: 'var(--amber)' }} />
            ) : (
              <FileCode2 size={13} style={{ color: 'var(--tone-info-text)' }} />
            )

          let diffBadge: React.ReactNode = null
          if (tab.kind === 'diff') {
            const cacheKey = resolveDiffTabCacheKey(tab, projectScopedSessionId)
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
              className={`tab-btn ${isActive ? 'active' : ''}`}
              onContextMenu={(e) => handleTabContextMenu(e, tab)}
              onMouseDown={(e) => {
                if (e.button === 1 && !isBuiltin) {
                  e.preventDefault()
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1 && !isBuiltin) {
                  e.preventDefault()
                  closeTab(selectedProject.id, tab.id)
                }
              }}
            >
              <button
                type="button"
                className="tab-btn-main"
                title={
                  tab.relPath
                    ? `${tab.relPath}（中键关闭 · 右键更多操作）`
                    : `${tab.title}（右键批量关闭标签）`
                }
                onClick={() => setActiveTab(selectedProject.id, tab.id)}
              >
                {icon}
                <span className="tab-btn-title">{tab.title}</span>
                {diffBadge}
              </button>
              {!isBuiltin && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm tab-btn-close"
                  title="关闭标签页"
                  aria-label={`关闭 ${tab.title}`}
                  onClick={() => closeTab(selectedProject.id, tab.id)}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          )
        })}
      </div>

      <div className="right-workbench-body">
        {renderActiveContent()}
        {effectiveMountedTerminalProjectIds.map((pid) => {
          const isTerminalVisible = selectedProject.id === pid && activeTab?.kind === 'terminal'
          return (
            <div
              key={`terminal-keepalive:${pid}`}
              className="terminal-keepalive-slot"
              style={{ display: isTerminalVisible ? 'flex' : 'none' }}
              aria-hidden={!isTerminalVisible}
            >
              <TerminalPanel projectId={pid} visible={isTerminalVisible} />
            </div>
          )
        })}
      </div>
    </section>
  )
}
