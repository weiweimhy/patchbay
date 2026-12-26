import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../../styles/12-orchestration-runbooks.css'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  ExternalLink,
  FileDiff,
  GitBranch,
  Network,
  RefreshCw,
  ShieldAlert,
  Square,
  X
} from 'lucide-react'
import type {
  OrchestrationDiffItem,
  OrchestrationTreeSnapshot,
  OrchestrationTreeSummary
} from '@shared/types'
import { useLayoutStore } from '../../stores/layoutStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkbenchStore } from '../../stores/workbenchStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { ModalShell } from '../ModalShell'
import {
  buildOrderedTopologyRows,
  formatCompactTokens,
  formatContextPercent,
  formatDispatchKindLabel,
  formatOrchestrationStatusMeta,
  formatRelativeAge,
  resolveInitialSelectedTreeRoot
} from '../../utils/orchestrationViewHelpers'

type TopologyTab = 'tree' | 'diffs' | 'approvals'

export const OrchestrationTopologyModal: React.FC = () => {
  const {
    open,
    focusSessionId,
    closeOrchestrationModal,
    selectSession,
    selectProject
  } = useWorkspaceStore(
    useShallow((s) => ({
      open: s.orchestrationModalOpen,
      focusSessionId: s.orchestrationFocusSessionId,
      closeOrchestrationModal: s.closeOrchestrationModal,
      selectSession: s.selectSession,
      selectProject: s.selectProject
    }))
  )
  const ensureRightVisible = useLayoutStore((s) => s.ensureRightVisible)
  const { openDiffTab, setSelectedWorktree } = useWorkbenchStore(
    useShallow((s) => ({
      openDiffTab: s.openDiffTab,
      setSelectedWorktree: s.setSelectedWorktree
    }))
  )

  const [trees, setTrees] = useState<OrchestrationTreeSummary[]>([])
  const [selectedRootId, setSelectedRootId] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<OrchestrationTreeSnapshot | null>(null)
  const [activeTab, setActiveTab] = useState<TopologyTab>('tree')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmAbortId, setConfirmAbortId] = useState<string | null>(null)
  const [abortingId, setAbortingId] = useState<string | null>(null)
  const dataSeqRef = useRef(0)
  const foregroundSeqRef = useRef(0)
  const foregroundInFlightRef = useRef(false)
  const silentInFlightRef = useRef(false)
  const selectedRootIdRef = useRef<string | null>(null)
  selectedRootIdRef.current = selectedRootId

  const loadSnapshot = useCallback(async (targetSessionId: string, opts?: { silent?: boolean }) => {
    const isSilent = opts?.silent === true
    if (isSilent && (foregroundInFlightRef.current || silentInFlightRef.current)) return
    const dataSeq = ++dataSeqRef.current
    const fgSeq = isSilent ? foregroundSeqRef.current : ++foregroundSeqRef.current
    if (isSilent) {
      silentInFlightRef.current = true
    } else {
      foregroundInFlightRef.current = true
      setLoading(true)
      setError(null)
    }
    try {
      const next = await transport.getOrchestrationTree(targetSessionId)
      if (dataSeq !== dataSeqRef.current) return
      setSnapshot(next)
      if (next) {
        selectedRootIdRef.current = next.summary.rootSessionId
        setSelectedRootId(next.summary.rootSessionId)
      }
    } catch (err) {
      if (dataSeq !== dataSeqRef.current) return
      if (!isSilent) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (isSilent) {
        silentInFlightRef.current = false
      } else if (fgSeq === foregroundSeqRef.current) {
        foregroundInFlightRef.current = false
        setLoading(false)
      }
    }
  }, [])

  const refreshAll = useCallback(
    async (opts?: { preferFocus?: boolean; silent?: boolean }) => {
      const isSilent = opts?.silent === true
      if (isSilent && (foregroundInFlightRef.current || silentInFlightRef.current)) return
      const dataSeq = ++dataSeqRef.current
      const fgSeq = isSilent ? foregroundSeqRef.current : ++foregroundSeqRef.current
      if (isSilent) {
        silentInFlightRef.current = true
      } else {
        foregroundInFlightRef.current = true
        setLoading(true)
        setError(null)
      }
      try {
        const [listed, focusTree] = await Promise.all([
          transport.listActiveOrchestrationTrees({ includeArchived, limit: 30 }),
          focusSessionId ? transport.getOrchestrationTree(focusSessionId) : Promise.resolve(null)
        ])
        if (dataSeq !== dataSeqRef.current) return
        setTrees(listed)
        const currentSelected = opts?.preferFocus ? null : selectedRootIdRef.current
        const preferredRoot =
          currentSelected && listed.some((t) => t.rootSessionId === currentSelected)
            ? currentSelected
            : resolveInitialSelectedTreeRoot(listed, focusSessionId, focusTree)
        selectedRootIdRef.current = preferredRoot
        setSelectedRootId(preferredRoot)
        if (focusTree && focusTree.summary.rootSessionId === preferredRoot) {
          setSnapshot(focusTree)
        } else if (preferredRoot) {
          const fetched = await transport.getOrchestrationTree(preferredRoot)
          if (dataSeq !== dataSeqRef.current) return
          setSnapshot(fetched)
        } else {
          setSnapshot(null)
        }
      } catch (err) {
        if (dataSeq !== dataSeqRef.current) return
        if (!isSilent) {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (isSilent) {
          silentInFlightRef.current = false
        } else if (fgSeq === foregroundSeqRef.current) {
          foregroundInFlightRef.current = false
          setLoading(false)
        }
      }
    },
    [focusSessionId, includeArchived]
  )

  useEffect(() => {
    if (!open) return
    setConfirmAbortId(null)
    void refreshAll({ preferFocus: true })
  }, [open, includeArchived, focusSessionId, refreshAll])

  const hasAnyActiveTree = useMemo(
    () => Boolean(snapshot?.summary.hasActiveWork) || trees.some((t) => t.hasActiveWork),
    [snapshot, trees]
  )

  useEffect(() => {
    if (!open || !hasAnyActiveTree) return
    const timer = window.setInterval(() => {
      void refreshAll({ silent: true })
    }, 3_000)
    return () => window.clearInterval(timer)
  }, [open, hasAnyActiveTree, refreshAll])

  const orderedRows = useMemo(() => buildOrderedTopologyRows(snapshot), [snapshot])

  const handleJumpSession = useCallback(
    async (sessionId: string) => {
      closeOrchestrationModal()
      await selectSession(sessionId)
    },
    [closeOrchestrationModal, selectSession]
  )

  const handleOpenAggregatedDiff = useCallback(
    async (item: OrchestrationDiffItem) => {
      try {
        closeOrchestrationModal()
        selectProject(item.projectId)
        setSelectedWorktree(item.projectId, item.worktreePath ?? null)
        await selectSession(item.sessionId)
        ensureRightVisible()
        await openDiffTab(item.projectId, item.relPath, {
          sessionId: item.sessionId,
          source: 'session',
          worktreePath: item.worktreePath ?? null
        })
      } catch (err) {
        pushToast({
          id: 'orch-open-diff-err',
          tone: 'error',
          message: `打开 Diff 失败：${err instanceof Error ? err.message : String(err)}`,
          durationMs: 3200
        })
      }
    },
    [
      closeOrchestrationModal,
      ensureRightVisible,
      openDiffTab,
      selectProject,
      selectSession,
      setSelectedWorktree
    ]
  )

  const handleConfirmAbortSubtree = useCallback(
    async (rootId: string) => {
      setAbortingId(rootId)
      try {
        const res = await transport.abortOrchestrationSubtree(rootId)
        setConfirmAbortId(null)
        const msg =
          res.abortedSessionIds.length > 0
            ? `已中止 ${res.abortedSessionIds.length} 个运行中会话`
            : '该子树当前没有正在运行的会话'
        pushToast({
          id: 'orch-abort-result',
          tone: res.failed.length > 0 ? 'warn' : 'success',
          message:
            res.failed.length > 0 ? `${msg}（${res.failed.length} 个失败）` : msg,
          durationMs: 3000
        })
        await refreshAll()
      } catch (err) {
        pushToast({
          id: 'orch-abort-err',
          tone: 'error',
          message: `级联止损失败：${err instanceof Error ? err.message : String(err)}`,
          durationMs: 3400
        })
      } finally {
        setAbortingId(null)
      }
    },
    [refreshAll]
  )

  return (
    <ModalShell
      open={open}
      onClose={closeOrchestrationModal}
      ariaLabel="多会话编排拓扑与聚合审阅台"
      cardClassName="orch-modal-card"
    >
      <div className="orch-modal-header">
        <div className="orch-modal-title-group">
          <Network size={17} />
          <div>
            <h2 className="orch-modal-title">多会话编排拓扑与聚合审阅台</h2>
            <div className="orch-modal-subtitle">
              统一观测 MCP 派单、分叉、引擎切换与 Runbook 树状谱系、Worktree 变更和待审批队列
            </div>
          </div>
        </div>
        <div className="orch-modal-header-actions">
          <label className="orch-chip" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            <span>含已归档</span>
          </label>
          <button
            type="button"
            className="orch-action-btn"
            disabled={loading}
            onClick={() => void refreshAll()}
          >
            <RefreshCw size={13} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭编排拓扑弹窗"
            onClick={closeOrchestrationModal}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="orch-modal-body">
        <aside className="orch-sidebar" aria-label="活跃编排树列表">
          <div className="orch-sidebar-head">
            <span>编排树 ({trees.length})</span>
            <span>近 24 小时</span>
          </div>
          <div className="orch-sidebar-list">
            {trees.length === 0 && !loading && (
              <div className="orch-empty-state">
                <span>暂无多会话编排树</span>
                <span style={{ fontSize: 11.5 }}>
                  通过宿主 MCP 派单、会话分叉、引擎切换或 Runbook 后将自动呈现
                </span>
              </div>
            )}
            {trees.map((tree) => {
              const isSelected = tree.rootSessionId === selectedRootId
              return (
                <button
                  key={tree.rootSessionId}
                  type="button"
                  className={`orch-tree-item ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => {
                    setConfirmAbortId(null)
                    setSelectedRootId(tree.rootSessionId)
                    void loadSnapshot(tree.rootSessionId)
                  }}
                >
                  <div className="orch-tree-item-top">
                    <span className="orch-tree-item-title" title={tree.rootTitle}>
                      {tree.rootTitle}
                    </span>
                    <span className="orch-chip">{tree.totalNodes} 节点</span>
                  </div>
                  <div className="orch-tree-item-meta">
                    <span>{tree.rootProjectName}</span>
                    {tree.waitingApprovalCount > 0 && (
                      <span style={{ color: 'var(--tone-warn-text)' }}>
                        {tree.waitingApprovalCount} 待审批
                      </span>
                    )}
                    {tree.runningCount > 0 && (
                      <span style={{ color: 'var(--accent)' }}>{tree.runningCount} 运行中</span>
                    )}
                    {tree.totalChangedFiles > 0 && <span>{tree.totalChangedFiles} 变更</span>}
                    <span>{formatCompactTokens(tree.totalTokens)} tok</span>
                  </div>
                </button>
              )
            })}
          </div>
        </aside>

        <section className="orch-main">
          {error && <div className="orch-banner is-warn">加载失败：{error}</div>}

          {!snapshot ? (
            <div className="orch-empty-state">
              <Network size={28} />
              <span>{loading ? '正在聚合编排拓扑…' : '请选择左侧编排树或在活跃会话中打开'}</span>
            </div>
          ) : (
            <>
              <div className="orch-kpi-bar">
                <div className="orch-kpi-pills">
                  <span className="orch-kpi-pill">
                    节点 {snapshot.summary.totalNodes}
                  </span>
                  {snapshot.summary.runningCount > 0 && (
                    <span className="orch-kpi-pill is-running">
                      运行中 {snapshot.summary.runningCount}
                    </span>
                  )}
                  {snapshot.summary.waitingApprovalCount > 0 && (
                    <span className="orch-kpi-pill is-warn">
                      待审批 {snapshot.summary.totalPendingApprovals}
                    </span>
                  )}
                  <span className="orch-kpi-pill">
                    待审文件 {snapshot.summary.totalChangedFiles}
                  </span>
                  {snapshot.summary.totalConflictFiles > 0 && (
                    <span className="orch-kpi-pill is-danger">
                      冲突 {snapshot.summary.totalConflictFiles}
                    </span>
                  )}
                  <span className="orch-kpi-pill">
                    总 Token {formatCompactTokens(snapshot.summary.totalTokens)}
                  </span>
                  <span className="orch-kpi-pill">
                    更新 {formatRelativeAge(snapshot.summary.updatedAt)}
                  </span>
                </div>

                {snapshot.summary.hasActiveWork && (
                  <div className="orch-node-actions">
                    {confirmAbortId === snapshot.summary.rootSessionId ? (
                      <>
                        <button
                          type="button"
                          className="orch-action-btn is-danger"
                          disabled={abortingId !== null}
                          onClick={() =>
                            void handleConfirmAbortSubtree(snapshot.summary.rootSessionId)
                          }
                        >
                          <Square size={12} />
                          <span>确认中止整棵树</span>
                        </button>
                        <button
                          type="button"
                          className="orch-action-btn"
                          disabled={abortingId !== null}
                          onClick={() => setConfirmAbortId(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="orch-action-btn is-danger"
                        disabled={abortingId !== null}
                        onClick={() => setConfirmAbortId(snapshot.summary.rootSessionId)}
                      >
                        <Square size={12} />
                        <span>一键止损</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              {(snapshot.summary.truncated || snapshot.summary.cycleDetected) && (
                <div className="orch-banner is-warn" style={{ margin: '10px 16px 0' }}>
                  {snapshot.summary.truncated && '拓扑节点超过展示上限（最多 64 节点 / 12 层），已自动截断展示（顶部统计与一键止损仍覆盖整棵子树）。'}
                  {snapshot.summary.cycleDetected && ' 检测到循环引用元数据，已通过防环保护安全收敛。'}
                </div>
              )}

              <div className="orch-tab-bar" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'tree'}
                  className={`orch-tab-btn ${activeTab === 'tree' ? 'is-active' : ''}`}
                  onClick={() => setActiveTab('tree')}
                >
                  <Network size={13} />
                  <span>拓扑树 ({orderedRows.length})</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'diffs'}
                  className={`orch-tab-btn ${activeTab === 'diffs' ? 'is-active' : ''}`}
                  onClick={() => setActiveTab('diffs')}
                >
                  <FileDiff size={13} />
                  <span>聚合待审变更 ({snapshot.aggregatedDiffs.length})</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'approvals'}
                  className={`orch-tab-btn ${activeTab === 'approvals' ? 'is-active' : ''}`}
                  onClick={() => setActiveTab('approvals')}
                >
                  <ShieldAlert size={13} />
                  <span>待审批队列 ({snapshot.aggregatedApprovals.length})</span>
                </button>
              </div>

              <div className="orch-content-scroll">
                {activeTab === 'tree' &&
                  orderedRows.map(({ node, indentDepth, hasActiveSubtree }) => {
                    const statusMeta = formatOrchestrationStatusMeta(node)
                    const isFocus = node.sessionId === snapshot.focusSessionId
                    return (
                      <div
                        key={node.sessionId}
                        className={`orch-node-card ${isFocus ? 'is-focus' : ''}`}
                        style={{ marginLeft: `${Math.min(indentDepth, 6) * 20}px` }}
                      >
                        <div className="orch-node-row-top">
                          <div className="orch-node-title-wrap">
                            <span
                              className={`orch-status-dot tone-${statusMeta.tone}`}
                              title={statusMeta.label}
                            />
                            <span className="orch-node-title" title={node.title}>
                              {node.title}
                            </span>
                            <span className="orch-chip">
                              {formatDispatchKindLabel(node.dispatchKind)}
                            </span>
                            <span className="orch-chip">{node.engine.toUpperCase()}</span>
                            <span className="orch-chip">{node.projectName}</span>
                          </div>
                          <div className="orch-node-actions">
                            {hasActiveSubtree &&
                              node.sessionId !== snapshot.summary.rootSessionId &&
                              (confirmAbortId === node.sessionId ? (
                                <>
                                  <button
                                    type="button"
                                    className="orch-action-btn is-danger"
                                    disabled={abortingId !== null}
                                    onClick={() => void handleConfirmAbortSubtree(node.sessionId)}
                                  >
                                    确认中止子树
                                  </button>
                                  <button
                                    type="button"
                                    className="orch-action-btn"
                                    disabled={abortingId !== null}
                                    onClick={() => setConfirmAbortId(null)}
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="orch-action-btn is-danger"
                                  disabled={abortingId !== null}
                                  onClick={() => setConfirmAbortId(node.sessionId)}
                                >
                                  <Square size={11} />
                                  <span>止损子树</span>
                                </button>
                              ))}
                            <button
                              type="button"
                              className="orch-action-btn"
                              onClick={() => void handleJumpSession(node.sessionId)}
                            >
                              <ExternalLink size={12} />
                              <span>跳转会话</span>
                            </button>
                          </div>
                        </div>

                        <div className="orch-node-badges">
                          <span className="orch-chip">{statusMeta.label}</span>
                          {node.worktreeBranch && (
                            <span className="orch-chip">
                              <GitBranch size={11} />
                              <span>{node.worktreeBranch}</span>
                              {node.worktreeMergeStatus ? ` · ${node.worktreeMergeStatus}` : ''}
                            </span>
                          )}
                          <span className="orch-chip">
                            Token {formatCompactTokens(node.totalTokens)}
                          </span>
                          <span className="orch-chip">
                            Context {formatContextPercent(node.contextRatio)}
                          </span>
                          {node.changedFilesCount > 0 && (
                            <span className="orch-chip">
                              {node.changedFilesCount} 文件 (+{node.addedLineCount}/-
                              {node.removedLineCount})
                            </span>
                          )}
                          {node.conflictFilesCount > 0 && (
                            <span className="orch-chip is-conflict">
                              <AlertTriangle size={11} />
                              <span>{node.conflictFilesCount} 冲突</span>
                            </span>
                          )}
                          {node.pendingApprovalsCount > 0 && (
                            <span className="orch-chip is-approval">
                              <ShieldAlert size={11} />
                              <span>{node.pendingApprovalsCount} 待审批</span>
                            </span>
                          )}
                        </div>
                      </div>
                    )
                  })}

                {activeTab === 'diffs' &&
                  (snapshot.aggregatedDiffs.length === 0 ? (
                    <div className="orch-empty-state">
                      <FileDiff size={24} />
                      <span>当前编排树暂无待审文件变更</span>
                    </div>
                  ) : (
                    snapshot.aggregatedDiffs.map((item) => (
                      <div
                        key={`${item.sessionId}:${item.relPath}`}
                        className="orch-diff-row"
                      >
                        <div className="orch-diff-info">
                          <span className="orch-diff-path" title={item.relPath}>
                            {item.relPath}
                          </span>
                          <div className="orch-node-badges">
                            <span className="orch-chip">{item.projectName}</span>
                            <span className="orch-chip">{item.sessionTitle}</span>
                            {item.worktreeBranch && (
                              <span className="orch-chip">
                                <GitBranch size={11} />
                                {item.worktreeBranch}
                              </span>
                            )}
                            <span className="orch-chip">
                              +{item.addedLineCount} / -{item.removedLineCount} ({item.hunkCount}{' '}
                              hunk)
                            </span>
                            {item.externalConflict && (
                              <span className="orch-chip is-conflict">外部冲突</span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="orch-action-btn is-primary"
                          onClick={() => void handleOpenAggregatedDiff(item)}
                        >
                          <FileDiff size={12} />
                          <span>内联审阅</span>
                        </button>
                      </div>
                    ))
                  ))}

                {activeTab === 'approvals' &&
                  (snapshot.aggregatedApprovals.length === 0 ? (
                    <div className="orch-empty-state">
                      <ShieldAlert size={24} />
                      <span>当前编排树暂无待审批请求</span>
                    </div>
                  ) : (
                    snapshot.aggregatedApprovals.map((apr) => (
                      <div
                        key={`${apr.sessionId}:${apr.requestId}`}
                        className="orch-approval-row"
                      >
                        <div className="orch-approval-info">
                          <span className="orch-node-title">{apr.summary}</span>
                          <div className="orch-node-badges">
                            <span className="orch-chip">{apr.projectName}</span>
                            <span className="orch-chip">{apr.sessionTitle}</span>
                            <span className="orch-chip">{apr.kind}</span>
                            <span>{formatRelativeAge(apr.createdAt)}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="orch-action-btn is-primary"
                          onClick={() => void handleJumpSession(apr.sessionId)}
                        >
                          <span>跳转处理</span>
                        </button>
                      </div>
                    ))
                  ))}
              </div>
            </>
          )}
        </section>
      </div>
    </ModalShell>
  )
}
