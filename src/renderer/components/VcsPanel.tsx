import React, { useEffect, useState } from 'react'
import type { VcsFileDiff } from '@shared/types'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'

interface VcsPanelProps {
  projectId: string
}

export const VcsPanel: React.FC<VcsPanelProps> = ({ projectId }) => {
  const { activeSessionId, sessions } = useWorkspaceStore()
  const { openMenu, launchExternalIde } = useContextMenuStore()
  const projectScopedSessionId =
    sessions.find((s) => s.id === activeSessionId && s.projectId === projectId)?.id ?? null
  const {
    byProject,
    refreshVcs,
    openDiffTab,
    openCommitFileDiffTab,
    loadFileHistoryAndBlame,
    setLastDiscardBackups
  } = useWorkbenchStore()

  const state = byProject[projectId]
  const [subTab, setSubTab] = useState<'status' | 'log' | 'history'>('status')
  const [selectedFiles, setSelectedFiles] = useState<string[]>([])
  const [commitMessage, setCommitMessage] = useState('')
  const [selectedCommitRev, setSelectedCommitRev] = useState<string | null>(null)
  const [commitDiffs, setCommitDiffs] = useState<VcsFileDiff[]>([])
  const [discardTargets, setDiscardTargets] = useState<string[] | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void refreshVcs(projectId)
  }, [projectId, refreshVcs])

  useEffect(() => {
    if (state?.vcsFileHistory) {
      setSubTab('history')
    }
  }, [state?.vcsFileHistory])

  const vcsKind = state?.vcsKind ?? 'none'
  const statusItems = state?.vcsStatus ?? []
  const logItems = state?.vcsLog ?? []
  const vcsError = state?.vcsError ?? null
  const fileHistory = state?.vcsFileHistory ?? null
  const lastDiscardBackups = state?.lastDiscardBackups ?? []

  const toggleSelect = (relPath: string) => {
    setSelectedFiles((prev) =>
      prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]
    )
  }

  const handleCommit = async () => {
    if (!commitMessage.trim() || selectedFiles.length === 0 || busy) return
    setBusy(true)
    setError(null)
    try {
      const rev = await transport.vcsCommit(projectId, selectedFiles, commitMessage.trim())
      setCommitMessage('')
      setSelectedFiles([])
      setFeedback(`提交成功：${rev}`)
      await refreshVcs(projectId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleConfirmDiscard = async () => {
    if (!discardTargets || discardTargets.length === 0) return
    const targets = [...discardTargets]
    setDiscardTargets(null)
    setBusy(true)
    setError(null)
    try {
      const backups = await transport.vcsRevertFiles(projectId, targets, projectScopedSessionId)
      setLastDiscardBackups(projectId, backups)
      setSelectedFiles((prev) => prev.filter((p) => !targets.includes(p)))
      setFeedback(`已安全回撤 ${backups.length} 个文件（原内容已备份至私有 trash/，可一键 Undo）`)
      await refreshVcs(projectId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleUndoDiscard = async () => {
    if (lastDiscardBackups.length === 0) return
    setBusy(true)
    setError(null)
    try {
      for (const b of lastDiscardBackups) {
        if (b.trashPath) {
          await transport.vcsRestoreTrash(projectId, b.relPath, b.trashPath)
        }
      }
      setLastDiscardBackups(projectId, [])
      setFeedback('已从私有 trash/ 还原最近回撤的文件')
      await refreshVcs(projectId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleInspectCommit = async (rev: string) => {
    setSelectedCommitRev(rev)
    const diffs = await transport.getVcsCommitDiff(projectId, rev)
    setCommitDiffs(diffs)
  }

  if (vcsKind === 'none') {
    return (
      <div style={{ padding: 16, color: 'var(--text-1)' }}>
        当前项目未检测到 <code>.git</code> 或 <code>.svn</code> 仓库。
        <div style={{ marginTop: 8 }}>
          <button onClick={() => void refreshVcs(projectId)}>重新检测</button>
        </div>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* VCS Header */}
      <div
        style={{
          padding: '6px 10px',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          background: 'var(--bg-0)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className={`badge ${vcsKind}`}>{vcsKind.toUpperCase()}</span>
          <div className="mode-lock">
            <button
              className={subTab === 'status' ? 'active' : ''}
              onClick={() => setSubTab('status')}
            >
              改动 ({statusItems.length})
            </button>
            <button className={subTab === 'log' ? 'active' : ''} onClick={() => setSubTab('log')}>
              Commit Log
            </button>
            <button
              className={subTab === 'history' ? 'active' : ''}
              onClick={() => setSubTab('history')}
            >
              单文件历史 / Blame
            </button>
          </div>
        </div>
        <button onClick={() => void refreshVcs(projectId)}>刷新</button>
      </div>

      {feedback && (
        <div
          style={{
            padding: '6px 10px',
            background: 'rgba(34, 197, 94, 0.14)',
            color: '#86efac',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8
          }}
        >
          <span>{feedback}</span>
          {lastDiscardBackups.some((b) => b.trashPath) && (
            <button onClick={() => void handleUndoDiscard()}>↶ Undo 还原</button>
          )}
        </div>
      )}

      {(error || vcsError) && (
        <div
          style={{
            padding: '6px 10px',
            background: 'rgba(239, 68, 68, 0.15)',
            color: '#fca5a5',
            fontSize: 12
          }}
        >
          {error || `VCS 查询失败：${vcsError}`}
        </div>
      )}

      {/* Subtab 1: Status & Commit & Safe Discard */}
      {subTab === 'status' && (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <div className="scroll-area" style={{ padding: 8 }}>
            {vcsError ? (
              <div style={{ padding: 12, color: '#fca5a5' }}>
                无法获取仓库状态，请检查 Git / SVN 配置或路径（{vcsError}）。
              </div>
            ) : statusItems.length === 0 ? (
              <div style={{ padding: 12, color: 'var(--text-2)' }}>工作区干净，暂无未提交改动。</div>
            ) : (
              statusItems.map((item) => {
                const checked = selectedFiles.includes(item.relPath)
                return (
                  <div
                    key={item.relPath}
                    className="tree-row"
                    style={{ gap: 8 }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      openMenu({
                        x: e.clientX,
                        y: e.clientY,
                        title: item.relPath,
                        items: [
                          {
                            id: 'vcs-open-ide',
                            label: formatExternalIdeMenuLabel(item.relPath, 1),
                            hint: 'L1',
                            onSelect: () => {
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
                            onSelect: () => {
                              void openDiffTab(projectId, item.relPath, {
                                sessionId: projectScopedSessionId,
                                source: 'vcs'
                              })
                            }
                          },
                          {
                            id: 'vcs-blame',
                            label: '查看单文件历史 / Blame',
                            onSelect: () => {
                              void loadFileHistoryAndBlame(projectId, item.relPath)
                            }
                          }
                        ]
                      })
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSelect(item.relPath)}
                    />
                    <span className="badge" style={{ width: 72, justifyContent: 'center' }}>
                      {item.status}
                    </span>
                    <span
                      className="ellipsis"
                      style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                      title={item.relPath}
                      onClick={() =>
                        void openDiffTab(projectId, item.relPath, {
                          sessionId: projectScopedSessionId,
                          source: 'vcs'
                        })
                      }
                    >
                      {item.relPath}
                    </span>
                    <button
                      className="ghost"
                      title="打开内联 Diff"
                      onClick={() =>
                        void openDiffTab(projectId, item.relPath, {
                          sessionId: projectScopedSessionId,
                          source: 'vcs'
                        })
                      }
                    >
                      Diff
                    </button>
                    <button
                      className="ghost"
                      title="查看单文件历史与 Blame"
                      onClick={() => void loadFileHistoryAndBlame(projectId, item.relPath)}
                    >
                      历史
                    </button>
                    <button
                      className="danger"
                      style={{ padding: '2px 6px', fontSize: 11 }}
                      onClick={() => setDiscardTargets([item.relPath])}
                    >
                      Discard
                    </button>
                  </div>
                )
              })
            )}
          </div>

          <div
            style={{
              padding: 10,
              borderTop: '1px solid var(--border)',
              background: 'var(--bg-0)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8
            }}
          >
            <textarea
              rows={2}
              placeholder="输入 Commit Message..."
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  onClick={() =>
                    setSelectedFiles(
                      selectedFiles.length === statusItems.length
                        ? []
                        : statusItems.map((i) => i.relPath)
                    )
                  }
                >
                  {selectedFiles.length === statusItems.length ? '取消全选' : '全选改动'}
                </button>
                <button
                  className="danger"
                  disabled={selectedFiles.length === 0 || busy}
                  onClick={() => setDiscardTargets([...selectedFiles])}
                >
                  安全 Discard 所选 ({selectedFiles.length})
                </button>
              </div>
              <button
                className="primary"
                disabled={selectedFiles.length === 0 || !commitMessage.trim() || busy}
                onClick={() => void handleCommit()}
              >
                提交 ({selectedFiles.length})
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Subtab 2: Commit Log & Single Commit File Diffs */}
      {subTab === 'log' && (
        <div className="scroll-area" style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {logItems.map((c) => (
            <div
              key={c.rev}
              style={{
                padding: 8,
                borderRadius: 6,
                border: '1px solid var(--border)',
                background: selectedCommitRev === c.rev ? 'var(--accent-soft)' : 'var(--bg-2)'
              }}
            >
              <div
                style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                onClick={() => void handleInspectCommit(c.rev)}
              >
                <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                  {c.shortRev}
                </span>
                <strong className="ellipsis">{c.message}</strong>
                <span style={{ fontSize: 11, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>
                  {c.author} · {c.date.slice(0, 10)}
                </span>
              </div>
              {selectedCommitRev === c.rev && (
                <div style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
                  {commitDiffs.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text-2)' }}>无文件改动记录</div>
                  ) : (
                    commitDiffs.map((d) => (
                      <div
                        key={d.relPath}
                        className="tree-row"
                        onClick={() => openCommitFileDiffTab(projectId, c.rev, d)}
                      >
                        <span className="badge">{d.status}</span>
                        <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }} className="ellipsis">
                          {d.relPath}
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--accent)' }}>打开内联 Diff →</span>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Subtab 3: Single File History & Blame */}
      {subTab === 'history' && (
        <div className="scroll-area" style={{ padding: 10 }}>
          {!fileHistory ? (
            <div style={{ color: 'var(--text-2)' }}>
              在文件树或改动列表中点击任意文件的「历史 / Blame」即可查看该文件的提交时间线与逐行追溯。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <div className="section-title">
                  <span>文件历史：{fileHistory.relPath}</span>
                  <span>{fileHistory.commits.length} 条</span>
                </div>
                {fileHistory.commits.map((c) => (
                  <div key={c.rev} className="tree-row">
                    <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                      {c.shortRev}
                    </span>
                    <span className="ellipsis">{c.message}</span>
                    <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                      {c.author} · {c.date.slice(0, 10)}
                    </span>
                  </div>
                ))}
              </div>

              <div>
                <div className="section-title">
                  <span>Blame 逐行追溯</span>
                  <span>{fileHistory.blame.length} 行</span>
                </div>
                <div
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 6,
                    background: 'var(--bg-0)',
                    overflowX: 'auto'
                  }}
                >
                  {fileHistory.blame.map((b) => (
                    <div
                      key={b.lineNumber}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        openMenu({
                          x: e.clientX,
                          y: e.clientY,
                          title: `${fileHistory.relPath}:${b.lineNumber}`,
                          items: [
                            {
                              id: 'blame-open-ide',
                              label: formatExternalIdeMenuLabel(fileHistory.relPath, b.lineNumber),
                              hint: `L${b.lineNumber}`,
                              onSelect: () => {
                                void launchExternalIde({
                                  projectId,
                                  relPath: fileHistory.relPath,
                                  line: b.lineNumber,
                                  column: 1
                                })
                              }
                            }
                          ]
                        })
                      }}
                      title={`右键在外部 IDE 定位到 ${fileHistory.relPath}:${b.lineNumber}`}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '44px 72px 100px 84px 1fr',
                        gap: 8,
                        padding: '1px 8px',
                        fontFamily: 'var(--mono)',
                        fontSize: 11.5,
                        borderBottom: '1px solid rgba(255,255,255,0.03)'
                      }}
                    >
                      <span style={{ color: 'var(--text-2)', textAlign: 'right' }}>{b.lineNumber}</span>
                      <span style={{ color: '#93c5fd' }}>{b.rev}</span>
                      <span className="ellipsis" style={{ color: 'var(--text-1)' }}>
                        {b.author}
                      </span>
                      <span style={{ color: 'var(--text-2)' }}>{b.date}</span>
                      <span style={{ whiteSpace: 'pre' }}>{b.content}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Mandatory Secondary Confirmation Dialog for Safe Discard (Invariant #8) */}
      {discardTargets && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ maxWidth: 480 }}>
            <div className="panel-header">
              <strong>高危操作二次确认 — 安全 Discard</strong>
            </div>
            <div className="modal-body">
              <p style={{ margin: 0, lineHeight: 1.6 }}>
                确定要丢弃以下 <strong>{discardTargets.length}</strong> 个文件的本地修改吗？
                执行前系统会自动将当前磁盘版本备份至 Patchbay 私有 <code>trash/</code> 目录，随后支持点击 Undo 恢复。
              </p>
              <div
                style={{
                  maxHeight: 160,
                  overflowY: 'auto',
                  background: 'var(--bg-0)',
                  padding: 8,
                  borderRadius: 6,
                  fontFamily: 'var(--mono)',
                  fontSize: 12
                }}
              >
                {discardTargets.map((p) => (
                  <div key={p}>{p}</div>
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button onClick={() => setDiscardTargets(null)}>取消</button>
                <button className="danger" onClick={() => void handleConfirmDiscard()}>
                  确认备份并 Discard
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
