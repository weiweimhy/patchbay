import React, { useEffect } from 'react'
import type { FileDiffView, FileTreeEntry } from '@shared/types'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { makeDiffViewKey, useWorkbenchStore, type WorkbenchTab } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import { CodeMirrorDiffView } from './CodeMirrorDiffView'
import { TerminalPanel } from './TerminalPanel'
import { VcsPanel } from './VcsPanel'

export const RightWorkbench: React.FC = () => {
  const { projects, sessions, selectedProjectId, activeSessionId } = useWorkspaceStore()
  const { openMenu, launchExternalIde } = useContextMenuStore()
  const {
    byProject,
    ensureProject,
    setActiveTab,
    closeTab,
    loadDirectory,
    toggleDirectory,
    openFilePreview,
    openDiffTab,
    refreshDiffTab,
    updateDiffView,
    loadFileHistoryAndBlame
  } = useWorkbenchStore()

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null
  // Only bind a session to this project's Diff when that session ACTUALLY belongs to selectedProject!
  const projectScopedSessionId =
    sessions.find((s) => s.id === activeSessionId && s.projectId === selectedProjectId)?.id ?? null

  useEffect(() => {
    if (!selectedProjectId) return
    ensureProject(selectedProjectId)
    void loadDirectory(selectedProjectId, '')
  }, [selectedProjectId, ensureProject, loadDirectory])

  if (!selectedProject) {
    return (
      <section className="panel" style={{ alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <div style={{ color: 'var(--text-2)', textAlign: 'center' }}>
          在左侧添加或选择一个项目，即可独立使用文件树、内联 Diff、Git/SVN 与持久化终端。
        </div>
      </section>
    )
  }

  const projectState = byProject[selectedProject.id]
  const tabs = projectState?.tabs ?? []
  const activeTabId = projectState?.activeTabId ?? 'builtin:files'
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]

  const openFileIdeContextMenu = (
    e: React.MouseEvent,
    relPath: string,
    opts?: { line?: number; isDirectory?: boolean; extraItems?: Parameters<typeof openMenu>[0]['items'] }
  ) => {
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
          hint: isDirectory ? '目录' : `L${line}`,
          onSelect: () => {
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
    if (tab.kind === 'diff' && !tab.commitDiff) {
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

  const renderTreeEntries = (relDir: string, depth: number): React.ReactNode => {
    const entries: FileTreeEntry[] = projectState?.treeByDir[relDir] ?? []
    return entries.map((entry) => {
      const expanded = Boolean(projectState?.expandedDirs[entry.relPath])
      return (
        <div key={entry.relPath}>
          <div
            className="tree-row"
            style={{ paddingLeft: 10 + depth * 14 }}
            onContextMenu={(e) => {
              openFileIdeContextMenu(e, entry.relPath, {
                line: 1,
                isDirectory: entry.isDirectory,
                extraItems: entry.isDirectory
                  ? undefined
                  : [
                      {
                        id: 'preview-file',
                        label: '打开只读预览',
                        onSelect: () => {
                          void openFilePreview(selectedProject.id, entry.relPath)
                        }
                      },
                      {
                        id: 'diff-file',
                        label: '打开内联 Diff',
                        onSelect: () => {
                          void openDiffTab(selectedProject.id, entry.relPath, {
                            sessionId: projectScopedSessionId,
                            source: projectScopedSessionId ? 'session' : 'vcs'
                          })
                        }
                      },
                      {
                        id: 'blame-file',
                        label: '查看单文件历史 / Blame',
                        onSelect: () => {
                          void loadFileHistoryAndBlame(selectedProject.id, entry.relPath)
                        }
                      }
                    ]
              })
            }}
            onClick={() => {
              if (entry.isDirectory) {
                void toggleDirectory(selectedProject.id, entry.relPath)
              } else {
                void openFilePreview(selectedProject.id, entry.relPath)
              }
            }}
          >
            <span style={{ width: 14, textAlign: 'center', color: 'var(--text-2)' }}>
              {entry.isDirectory ? (expanded ? '▾' : '▸') : '·'}
            </span>
            <span className="ellipsis" style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>
              {entry.name}
            </span>
            {!entry.isDirectory && (
              <>
                <button
                  className="ghost"
                  style={{ fontSize: 11 }}
                  title="打开内联 Diff"
                  onClick={(e) => {
                    e.stopPropagation()
                    void openDiffTab(selectedProject.id, entry.relPath, {
                      sessionId: projectScopedSessionId,
                      source: projectScopedSessionId ? 'session' : 'vcs'
                    })
                  }}
                >
                  Diff
                </button>
                <button
                  className="ghost"
                  style={{ fontSize: 11 }}
                  title="单文件历史 & Blame"
                  onClick={(e) => {
                    e.stopPropagation()
                    void loadFileHistoryAndBlame(selectedProject.id, entry.relPath)
                  }}
                >
                  Blame
                </button>
              </>
            )}
          </div>
          {entry.isDirectory && expanded && renderTreeEntries(entry.relPath, depth + 1)}
        </div>
      )
    })
  }

  const renderActiveContent = () => {
    if (!activeTab) return null

    if (activeTab.kind === 'files') {
      return (
        <div className="scroll-area" style={{ padding: 6 }}>
          <div
            className="section-title"
            style={{ padding: '4px 6px' }}
            onContextMenu={(e) => {
              e.preventDefault()
              openMenu({
                x: e.clientX,
                y: e.clientY,
                title: selectedProject.rootPath,
                items: [
                  {
                    id: 'open-root-ide',
                    label: formatExternalIdeMenuLabel(null),
                    onSelect: () => {
                      void launchExternalIde({ projectId: selectedProject.id })
                    }
                  }
                ]
              })
            }}
          >
            <span className="ellipsis" title={selectedProject.rootPath}>
              {selectedProject.name} — 文件树
            </span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                title="在外部 IDE 打开项目根目录"
                onClick={() => void launchExternalIde({ projectId: selectedProject.id })}
              >
                ↗ IDE
              </button>
              <button onClick={() => void loadDirectory(selectedProject.id, '')}>刷新</button>
            </div>
          </div>
          {renderTreeEntries('', 0)}
        </div>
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
      if (!file) return <div style={{ padding: 12 }}>加载中...</div>
      if (file.isBinary) {
        return <div style={{ padding: 16, color: 'var(--text-2)' }}>二进制文件，不支持文本预览。</div>
      }
      const lines = file.content.split(/\r\n|\n/)
      return (
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
          <div
            onContextMenu={(e) =>
              openFileIdeContextMenu(e, file.relPath, { line: activeTab.startLine ?? 1 })
            }
            style={{
              padding: '6px 10px',
              borderBottom: '1px solid var(--border)',
              background: 'var(--bg-0)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8
            }}
          >
            <span className="ellipsis" style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>
              {file.relPath} ({file.lineCount} 行 · {file.lineEnding})
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                title={`在外部 IDE 打开 ${file.relPath}:${activeTab.startLine ?? 1}`}
                onClick={() =>
                  void launchExternalIde({
                    projectId: selectedProject.id,
                    relPath: file.relPath,
                    line: activeTab.startLine ?? 1,
                    column: 1
                  })
                }
              >
                ↗ IDE
              </button>
              <button
                onClick={() =>
                  void openDiffTab(selectedProject.id, file.relPath, {
                    sessionId: projectScopedSessionId,
                    source: projectScopedSessionId ? 'session' : 'vcs'
                  })
                }
              >
                内联 Diff
              </button>
              <button onClick={() => void loadFileHistoryAndBlame(selectedProject.id, file.relPath)}>
                历史 / Blame
              </button>
            </div>
          </div>
          <div className="scroll-area" style={{ background: 'var(--bg-0)', padding: '8px 0' }}>
            {lines.map((line, i) => {
              const lineNo = i + 1
              const highlighted =
                activeTab.startLine !== undefined &&
                lineNo >= activeTab.startLine &&
                lineNo <= (activeTab.endLine ?? activeTab.startLine)
              return (
                <div
                  key={lineNo}
                  className={`code-line ${highlighted ? 'highlight' : ''}`}
                  onContextMenu={(e) =>
                    openFileIdeContextMenu(e, file.relPath, { line: lineNo })
                  }
                >
                  <span
                    className="code-lineno"
                    title={`右键在外部 IDE 定位到第 ${lineNo} 行`}
                    onContextMenu={(e) =>
                      openFileIdeContextMenu(e, file.relPath, { line: lineNo })
                    }
                  >
                    {lineNo}
                  </span>
                  <span style={{ whiteSpace: 'pre' }}>{line}</span>
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    if (activeTab.kind === 'diff' && activeTab.relPath) {
      // Case A: Commit historical file diff (read-only)
      if (activeTab.commitDiff) {
        const syntheticView: FileDiffView = {
          relPath: activeTab.relPath,
          baselineSource: 'vcs',
          baselineState: 'snapshot',
          baselineContent: activeTab.commitDiff.oldContent,
          diskContent: activeTab.commitDiff.newContent,
          baselineExists: activeTab.commitDiff.status !== 'added',
          diskExists: activeTab.commitDiff.status !== 'deleted',
          isBinary: false,
          canMutate: false,
          diskSha256: '',
          lineEnding: 'LF',
          hunks: [],
          externalConflict: false,
          canUndo: false,
          diskMtimeMs: null
        }
        return (
          <CodeMirrorDiffView
            relPath={activeTab.relPath}
            view={syntheticView}
            readOnlyCommitDiff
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
        return <div style={{ padding: 14, color: 'var(--text-2)' }}>正在加载 Diff...</div>
      }

      const relPath = activeTab.relPath
      const guardOpts = {
        expectedProjectId: selectedProject.id,
        expectedDiskSha256: view.diskSha256
      }
      return (
        <CodeMirrorDiffView
          relPath={relPath}
          view={view}
          sessionId={tabSessionId}
          onChangeBaselineSource={(nextSource) => {
            void refreshDiffTab(selectedProject.id, relPath, {
              sessionId: tabSessionId,
              source: nextSource
            })
          }}
          onAcceptHunk={async (hunkIndex) => {
            if (!tabSessionId) return
            const res = await transport.acceptDiffHunk(tabSessionId, relPath, hunkIndex, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view
            )
          }}
          onRevertHunk={async (hunkIndex) => {
            if (!tabSessionId) return
            const res = await transport.revertDiffHunk(tabSessionId, relPath, hunkIndex, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view
            )
          }}
          onAcceptAll={async () => {
            if (!tabSessionId) return
            const res = await transport.acceptAllDiff(tabSessionId, relPath, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view
            )
          }}
          onRevertAll={async () => {
            if (!tabSessionId) return
            const res = await transport.revertAllDiff(tabSessionId, relPath, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view
            )
          }}
          onUndo={async () => {
            if (!tabSessionId) return
            const res = await transport.undoDiffAction(tabSessionId, relPath, guardOpts)
            updateDiffView(
              selectedProject.id,
              makeDiffViewKey(relPath, 'session', tabSessionId),
              res.view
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
        />
      )
    }

    return null
  }

  return (
    <section className="panel">
      {/* Multi-Tab Bar (bound to selectedProjectId, completely independent of sessions) */}
      <div className="tab-bar">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`tab-btn ${tab.id === activeTabId ? 'active' : ''}`}
            title={tab.relPath ? `${tab.relPath}（右键可在外部 IDE 打开）` : tab.title}
            onClick={() => setActiveTab(selectedProject.id, tab.id)}
            onContextMenu={(e) => handleTabContextMenu(e, tab)}
          >
            <span>{tab.title}</span>
            {!tab.id.startsWith('builtin:') && (
              <button
                className="ghost"
                style={{ padding: '0 2px', fontSize: 11 }}
                onClick={(e) => {
                  e.stopPropagation()
                  closeTab(selectedProject.id, tab.id)
                }}
              >
                ×
              </button>
            )}
          </div>
        ))}
      </div>

      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {renderActiveContent()}
      </div>
    </section>
  )
}
