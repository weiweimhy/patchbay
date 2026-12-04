import React, { useEffect } from 'react'
import type { FileDiffView, FileTreeEntry } from '@shared/types'
import { makeDiffViewKey, useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { CodeMirrorDiffView } from './CodeMirrorDiffView'
import { TerminalPanel } from './TerminalPanel'
import { VcsPanel } from './VcsPanel'

export const RightWorkbench: React.FC = () => {
  const { projects, sessions, selectedProjectId, activeSessionId } = useWorkspaceStore()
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

  const renderTreeEntries = (relDir: string, depth: number): React.ReactNode => {
    const entries: FileTreeEntry[] = projectState?.treeByDir[relDir] ?? []
    return entries.map((entry) => {
      const expanded = Boolean(projectState?.expandedDirs[entry.relPath])
      return (
        <div key={entry.relPath}>
          <div
            className="tree-row"
            style={{ paddingLeft: 10 + depth * 14 }}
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
          <div className="section-title" style={{ padding: '4px 6px' }}>
            <span className="ellipsis" title={selectedProject.rootPath}>
              {selectedProject.name} — 文件树
            </span>
            <button onClick={() => void loadDirectory(selectedProject.id, '')}>刷新</button>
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
                <div key={lineNo} className={`code-line ${highlighted ? 'highlight' : ''}`}>
                  <span className="code-lineno">{lineNo}</span>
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
            onClick={() => setActiveTab(selectedProject.id, tab.id)}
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
