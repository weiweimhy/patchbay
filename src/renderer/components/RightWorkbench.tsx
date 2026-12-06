import React, { useEffect, useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  History,
  RefreshCw,
  Terminal,
  X
} from 'lucide-react'
import type { FileContentResult, FileTreeEntry } from '@shared/types'
import { useFixedVirtualList } from '../hooks/useVirtualList'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import {
  makeCommitDiffViewKey,
  makeDiffViewKey,
  useWorkbenchStore,
  type WorkbenchTab
} from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import { flattenFileTree } from '../utils/virtualList'
import { CodeMirrorDiffView } from './CodeMirrorDiffView'
import { TerminalPanel } from './TerminalPanel'
import { VcsPanel } from './VcsPanel'

const FILE_TREE_ROW_HEIGHT = 28
const PREVIEW_LINE_HEIGHT = 18

type OpenFileMenuFn = (
  e: React.MouseEvent,
  relPath: string,
  opts?: {
    line?: number
    isDirectory?: boolean
    extraItems?: Parameters<ReturnType<typeof useContextMenuStore.getState>['openMenu']>[0]['items']
  }
) => void

interface VirtualizedFileTreeProps {
  projectId: string
  projectName: string
  projectRootPath: string
  projectScopedSessionId: string | null
  treeByDir: Record<string, FileTreeEntry[]>
  expandedDirs: Record<string, boolean>
  onOpenRootMenu: (e: React.MouseEvent) => void
  onOpenFileMenu: OpenFileMenuFn
  onOpenRootInIde: () => void
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  onRefreshRoot: () => void
  onToggleDir: (relPath: string) => void
  onOpenPreview: (relPath: string) => void
  onOpenDiff: (relPath: string) => void
  onOpenBlame: (relPath: string) => void
}

const VirtualizedFileTree: React.FC<VirtualizedFileTreeProps> = ({
  projectName,
  projectRootPath,
  treeByDir,
  expandedDirs,
  onOpenRootMenu,
  onOpenFileMenu,
  onOpenRootInIde,
  canOpenExternalIde,
  externalIdeReason,
  onRefreshRoot,
  onToggleDir,
  onOpenPreview,
  onOpenDiff,
  onOpenBlame
}) => {
  const flatRows = useMemo(
    () => flattenFileTree(treeByDir, expandedDirs, ''),
    [treeByDir, expandedDirs]
  )

  const { scrollRef, range, onScroll } = useFixedVirtualList({
    itemCount: flatRows.length,
    itemHeight: FILE_TREE_ROW_HEIGHT,
    overscan: 10
  })

  const visibleRows = flatRows.slice(range.startIndex, range.endIndex)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div
        className="workbench-subbar"
        onContextMenu={onOpenRootMenu}
      >
        <span className="ellipsis" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-1)' }} title={projectRootPath}>
          {projectName} <span style={{ color: 'var(--text-2)', fontWeight: 400 }}>({flatRows.length})</span>
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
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
          <button type="button" className="icon-btn icon-btn-sm" title="刷新文件树" onClick={onRefreshRoot}>
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="scroll-area"
        style={{ padding: '4px 6px' }}
        onScroll={onScroll}
      >
        {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
        {visibleRows.map(({ entry, depth, expanded }) => (
          <div
            key={entry.relPath}
            className="tree-row virtual-fixed-row"
            style={{
              height: FILE_TREE_ROW_HEIGHT,
              paddingLeft: 8 + depth * 14
            }}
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
            <span style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--text-2)', flexShrink: 0 }}>
              {entry.isDirectory ? (
                expanded ? (
                  <ChevronDown size={13} />
                ) : (
                  <ChevronRight size={13} />
                )
              ) : (
                <FileCode2 size={13} style={{ opacity: 0.72 }} />
              )}
            </span>
            {entry.isDirectory && (
              <span style={{ display: 'inline-flex', color: expanded ? '#93c5fd' : 'var(--text-2)', flexShrink: 0 }}>
                {expanded ? <FolderOpen size={13} /> : <Folder size={13} />}
              </span>
            )}
            <span className="ellipsis" style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>
              {entry.name}
            </span>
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
        ))}
        {range.paddingBottom > 0 && (
          <div style={{ height: range.paddingBottom }} aria-hidden="true" />
        )}
      </div>
    </div>
  )
}

interface VirtualizedFilePreviewProps {
  file: FileContentResult
  tab: WorkbenchTab
  initialScrollTop: number
  onScrollChange: (scrollTop: number, scrollLeft: number) => void
  onOpenFileMenu: OpenFileMenuFn
  onOpenInIde: (line: number) => void
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  onOpenDiff: () => void
  onOpenBlame: () => void
}

const VirtualizedFilePreview: React.FC<VirtualizedFilePreviewProps> = ({
  file,
  tab,
  initialScrollTop,
  onScrollChange,
  onOpenFileMenu,
  onOpenInIde,
  canOpenExternalIde,
  externalIdeReason,
  onOpenDiff,
  onOpenBlame
}) => {
  const lines = useMemo(() => file.content.split(/\r\n|\n/), [file.content])
  const { scrollRef, range, onScroll, scrollToIndex } = useFixedVirtualList({
    itemCount: lines.length,
    itemHeight: PREVIEW_LINE_HEIGHT,
    overscan: 16
  })

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (tab.startLine !== undefined && tab.startLine > 0) {
      scrollToIndex(tab.startLine - 1, 'center')
      return
    }
    if (initialScrollTop > 0) {
      el.scrollTop = initialScrollTop
    }
  }, [tab.id, tab.startLine, initialScrollTop, scrollRef, scrollToIndex])

  const visibleLines = lines.slice(range.startIndex, range.endIndex)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div
        className="workbench-subbar"
        onContextMenu={(e) => onOpenFileMenu(e, file.relPath, { line: tab.startLine ?? 1 })}
      >
        <span className="ellipsis" style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>
          {file.relPath}{' '}
          <span style={{ color: 'var(--text-2)' }}>
            ({file.lineCount} 行 · {file.lineEnding})
          </span>
        </span>
        <div style={{ display: 'flex', gap: 5 }}>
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
      <div
        ref={scrollRef}
        className="scroll-area"
        style={{ background: 'var(--bg-0)', padding: '8px 0', overflowX: 'auto' }}
        onScroll={() => {
          onScroll()
          const el = scrollRef.current
          if (el) {
            onScrollChange(el.scrollTop, el.scrollLeft)
          }
        }}
      >
        {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
        {visibleLines.map((line, offset) => {
          const lineNo = range.startIndex + offset + 1
          const highlighted =
            tab.startLine !== undefined &&
            lineNo >= tab.startLine &&
            lineNo <= (tab.endLine ?? tab.startLine)
          return (
            <div
              key={lineNo}
              className={`code-line ${highlighted ? 'highlight' : ''}`}
              style={{ height: PREVIEW_LINE_HEIGHT, lineHeight: `${PREVIEW_LINE_HEIGHT}px` }}
              onContextMenu={(e) => onOpenFileMenu(e, file.relPath, { line: lineNo })}
            >
              <span
                className="code-lineno"
                title={`右键在外部 IDE 定位到第 ${lineNo} 行`}
                onContextMenu={(e) => onOpenFileMenu(e, file.relPath, { line: lineNo })}
              >
                {lineNo}
              </span>
              <span style={{ whiteSpace: 'pre' }}>{line}</span>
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

export const RightWorkbench: React.FC = () => {
  const { projects, sessions, selectedProjectId, activeSessionId } = useWorkspaceStore()
  const { openMenu, launchExternalIde } = useContextMenuStore()
  const caps = useRemoteCapabilities()
  const {
    byProject,
    ensureProject,
    setActiveTab,
    closeTab,
    setTabScroll,
    loadDirectory,
    toggleDirectory,
    openFilePreview,
    rehydratePreviewTab,
    openDiffTab,
    refreshDiffTab,
    rehydrateDiffTab,
    updateDiffView,
    loadFileHistoryAndBlame
  } = useWorkbenchStore()

  const [rehydrateError, setRehydrateError] = useState<string | null>(null)

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null
  // Only bind a session to this project's Diff when that session ACTUALLY belongs to selectedProject!
  const projectScopedSessionId =
    sessions.find((s) => s.id === activeSessionId && s.projectId === selectedProjectId)?.id ?? null

  const projectState = selectedProject ? byProject[selectedProject.id] : undefined
  const tabs = projectState?.tabs ?? []
  const activeTabId = projectState?.activeTabId ?? 'builtin:files'
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]

  useEffect(() => {
    if (!selectedProjectId) return
    ensureProject(selectedProjectId)
    void loadDirectory(selectedProjectId, '')
  }, [selectedProjectId, ensureProject, loadDirectory])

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
    rehydrateDiffTab
  ])

  if (!selectedProject) {
    return (
      <section className="panel" style={{ alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <div style={{ color: 'var(--text-2)', textAlign: 'center' }}>
          在左侧添加或选择一个项目，即可独立使用文件树、内联 Diff、Git/SVN 与持久化终端。
        </div>
      </section>
    )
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
          onSelect: () => {
            void navigator.clipboard.writeText(relPath)
          }
        }
      ]
    })
  }

  const handleTabContextMenu = (e: React.MouseEvent, tab: WorkbenchTab) => {
    if (!tab.relPath) return
    e.preventDefault()
    e.stopPropagation()
    const relPath = tab.relPath
    let targetLine = tab.startLine ?? 1
    if (tab.kind === 'diff' && !tab.commitRev) {
      const tabSessionId =
        tab.baselineSessionId &&
        sessions.some(
          (s) => s.id === tab.baselineSessionId && s.projectId === selectedProject.id
        )
          ? tab.baselineSessionId
          : projectScopedSessionId
      const source = tab.baselineSource ?? (tabSessionId ? 'session' : 'vcs')
      const view = projectState?.diffViewByKey[makeDiffViewKey(relPath, source, tabSessionId)]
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
        ...(!tab.id.startsWith('builtin:')
          ? [
              {
                id: 'close-tab',
                label: '关闭标签页',
                onSelect: () => closeTab(selectedProject.id, tab.id)
              }
            ]
          : [])
      ]
    })
  }

  const renderActiveContent = () => {
    if (!activeTab) return null

    if (activeTab.kind === 'files') {
      return (
        <VirtualizedFileTree
          key={selectedProject.id}
          projectId={selectedProject.id}
          projectName={selectedProject.name}
          projectRootPath={selectedProject.rootPath}
          projectScopedSessionId={projectScopedSessionId}
          treeByDir={projectState?.treeByDir ?? {}}
          expandedDirs={projectState?.expandedDirs ?? {}}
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
          onRefreshRoot={() => void loadDirectory(selectedProject.id, '')}
          onToggleDir={(relPath) => void toggleDirectory(selectedProject.id, relPath)}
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
      return <TerminalPanel key={selectedProject.id} projectId={selectedProject.id} />
    }

    if (activeTab.kind === 'preview' && activeTab.relPath) {
      const file = projectState?.fileContentByPath[activeTab.relPath]
      if (!file) {
        return (
          <div style={{ padding: 12, color: rehydrateError ? '#fca5a5' : 'var(--text-2)' }}>
            {rehydrateError ? `恢复预览失败：${rehydrateError}` : '正在加载文件内容...'}
          </div>
        )
      }
      if (file.isBinary) {
        return <div style={{ padding: 16, color: 'var(--text-2)' }}>二进制文件，不支持文本预览。</div>
      }
      const scrollSnap = projectState?.tabScrollById[activeTab.id]
      return (
        <VirtualizedFilePreview
          key={activeTab.id}
          file={file}
          tab={activeTab}
          initialScrollTop={scrollSnap?.scrollTop ?? 0}
          onScrollChange={(top, left) => setTabScroll(selectedProject.id, activeTab.id, top, left)}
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
          return (
            <div style={{ padding: 14, color: rehydrateError ? '#fca5a5' : 'var(--text-2)' }}>
              {rehydrateError
                ? `恢复提交 Diff 失败：${rehydrateError}`
                : '正在按需恢复历史提交 Diff...'}
            </div>
          )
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
      const source = activeTab.baselineSource ?? (tabSessionId ? 'session' : 'vcs')
      const key = makeDiffViewKey(activeTab.relPath, source, tabSessionId)
      const view = projectState?.diffViewByKey[key]
      if (!view) {
        return (
          <div style={{ padding: 14, color: rehydrateError ? '#fca5a5' : 'var(--text-2)' }}>
            {rehydrateError
              ? `恢复 Diff 视图失败：${rehydrateError}`
              : '正在从基线按需恢复 Diff 视图（滚动位与 Undo 状态已保留）...'}
          </div>
        )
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
          initialScrollTop={scrollSnap?.scrollTop ?? 0}
          initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
          onScrollChange={(top, left) =>
            setTabScroll(selectedProject.id, activeTab.id, top, left)
          }
          onChangeBaselineSource={(nextSource) => {
            void refreshDiffTab(selectedProject.id, relPath, {
              sessionId: tabSessionId,
              source: nextSource
            })
          }}
          onAcceptHunk={async (hunkIndex) => {
            if (!tabSessionId) return
            const res = await transport.acceptDiffHunk(tabSessionId, relPath, hunkIndex, { ...guardOpts, expectedHunkId: view.hunks[hunkIndex]?.id })
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view,
              activeTab.id
            )
          }}
          onRevertHunk={async (hunkIndex) => {
            if (!tabSessionId) return
            const res = await transport.revertDiffHunk(tabSessionId, relPath, hunkIndex, { ...guardOpts, expectedHunkId: view.hunks[hunkIndex]?.id })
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
    <section className="panel">
      {/* Multi-Tab Bar (bound to selectedProjectId, completely independent of sessions) */}
      <div className="tab-bar">
        {tabs.map((tab) => {
          const icon =
            tab.kind === 'files' ? (
              <FolderTree size={13} />
            ) : tab.kind === 'vcs' ? (
              <GitBranch size={13} />
            ) : tab.kind === 'terminal' ? (
              <Terminal size={13} />
            ) : tab.kind === 'diff' ? (
              <FileDiff size={13} style={{ color: '#fcd34d' }} />
            ) : (
              <FileCode2 size={13} style={{ color: '#93c5fd' }} />
            )
          return (
            <div
              key={tab.id}
              className={`tab-btn ${tab.id === activeTabId ? 'active' : ''}`}
              title={tab.relPath ? `${tab.relPath}（右键可在外部 IDE 打开）` : tab.title}
              onClick={() => setActiveTab(selectedProject.id, tab.id)}
              onContextMenu={(e) => handleTabContextMenu(e, tab)}
            >
              {icon}
              <span>{tab.title}</span>
              {!tab.id.startsWith('builtin:') && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  style={{ width: 18, height: 18, marginLeft: 2 }}
                  title="关闭标签页"
                  onClick={(e) => {
                    e.stopPropagation()
                    closeTab(selectedProject.id, tab.id)
                  }}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          )
        })}
      </div>

      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {renderActiveContent()}
      </div>
    </section>
  )
}
