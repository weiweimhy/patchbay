import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../../styles/12-orchestration-runbooks.css'
import { useShallow } from 'zustand/react/shallow'
import {
  BookOpenCheck,
  Copy,
  GitBranch,
  History,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X
} from 'lucide-react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type {
  RunbookCheckPresetId,
  RunbookRunRecord,
  RunbookTemplate,
  RunbookWorktreeStrategy,
  SaveRunbookInput,
  WorktreeInfo
} from '@shared/types'
import { useRemoteCapabilities } from '../../stores/remoteHostStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { formatCompactTokens, formatRelativeAge } from '../../utils/orchestrationViewHelpers'
import {
  allocateNextRunbookStepId,
  buildCloneRunbookDraft,
  buildEditRunbookDraft,
  countActiveRunbookRuns,
  createBlankRunbookDraft,
  formatRunbookCheckPresetLabel,
  formatRunbookStatusMeta,
  formatRunbookStepStatusLabel,
  formatRunbookStrategyLabel,
  formatRunDuration
} from '../../utils/runbookViewHelpers'
import { ModalShell } from '../ModalShell'

type RunbookTab = 'templates' | 'runs'

export const RunbookCenterModal: React.FC = () => {
  const {
    open,
    projects,
    selectedProjectId,
    setRunbookModalOpen,
    openOrchestrationModal,
    selectSession
  } = useWorkspaceStore(
    useShallow((s) => ({
      open: s.runbookModalOpen,
      projects: s.projects,
      selectedProjectId: s.selectedProjectId,
      setRunbookModalOpen: s.setRunbookModalOpen,
      openOrchestrationModal: s.openOrchestrationModal,
      selectSession: s.selectSession
    }))
  )
  const caps = useRemoteCapabilities()
  const canLaunchHostRunbook = caps.canModifyHostSettings

  const [activeTab, setActiveTab] = useState<RunbookTab>('templates')
  const [templates, setTemplates] = useState<RunbookTemplate[]>([])
  const [runs, setRuns] = useState<RunbookRunRecord[]>([])
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [targetProjectId, setTargetProjectId] = useState<string>(selectedProjectId ?? '')
  const [strategyOverride, setStrategyOverride] = useState<RunbookWorktreeStrategy>('create-isolated')
  const [linkedWorktrees, setLinkedWorktrees] = useState<WorktreeInfo[]>([])
  const [selectedWorktreePath, setSelectedWorktreePath] = useState<string>('')
  const [userGoal, setUserGoal] = useState('')
  const [editingDraft, setEditingDraft] = useState<SaveRunbookInput | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dataSeqRef = useRef(0)
  const foregroundSeqRef = useRef(0)
  const foregroundInFlightRef = useRef(false)
  const silentInFlightRef = useRef(false)

  const handleClose = useCallback(() => {
    setEditingDraft(null)
    setRunbookModalOpen(false)
  }, [setRunbookModalOpen])

  const refreshData = useCallback(async (opts?: { silent?: boolean }) => {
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
      const [tpls, runList] = await Promise.all([
        transport.listRunbooks(),
        transport.listRunbookRuns(null)
      ])
      if (dataSeq !== dataSeqRef.current) return
      setTemplates(tpls)
      setRuns(runList)
      setSelectedTemplateId((prev) =>
        prev && tpls.some((t) => t.id === prev) ? prev : (tpls[0]?.id ?? null)
      )
      setSelectedRunId((prev) =>
        prev && runList.some((r) => r.id === prev) ? prev : (runList[0]?.id ?? null)
      )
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

  useEffect(() => {
    if (!open) return
    setTargetProjectId((prev) =>
      prev && projects.some((p) => p.id === prev)
        ? prev
        : (selectedProjectId ?? projects[0]?.id ?? '')
    )
    void refreshData()
  }, [open, projects, selectedProjectId, refreshData])

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) ?? null,
    [templates, selectedTemplateId]
  )

  const selectedTemplateIdKey = selectedTemplate?.id ?? null
  const selectedTemplateStrategy = selectedTemplate?.worktreeStrategy ?? null
  useEffect(() => {
    if (selectedTemplateIdKey && selectedTemplateStrategy) {
      setStrategyOverride(selectedTemplateStrategy)
    }
  }, [selectedTemplateIdKey, selectedTemplateStrategy])

  const selectedRun = useMemo(
    () => runs.find((r) => r.id === selectedRunId) ?? null,
    [runs, selectedRunId]
  )

  const activeRunCount = useMemo(() => countActiveRunbookRuns(runs), [runs])

  useEffect(() => {
    if (!open || activeRunCount === 0) return
    const timer = window.setInterval(() => {
      void refreshData({ silent: true })
    }, 2_500)
    return () => window.clearInterval(timer)
  }, [open, activeRunCount, refreshData])

  const targetProject = useMemo(
    () => projects.find((p) => p.id === targetProjectId) ?? null,
    [projects, targetProjectId]
  )

  useEffect(() => {
    if (!open || !canLaunchHostRunbook || !targetProject || targetProject.vcsType !== 'git') {
      setLinkedWorktrees([])
      setSelectedWorktreePath('')
      return
    }
    let cancelled = false
    void transport
      .listWorktrees(targetProject.id, { includeStatus: false })
      .then((list) => {
        if (cancelled) return
        const isolated = list.filter((w) => !w.isMain && !w.bare && !w.missing)
        setLinkedWorktrees(isolated)
        setSelectedWorktreePath((prev) =>
          prev && isolated.some((w) => w.path === prev) ? prev : (isolated[0]?.path ?? '')
        )
      })
      .catch(() => {
        if (cancelled) return
        setLinkedWorktrees([])
        setSelectedWorktreePath('')
      })
    return () => {
      cancelled = true
    }
  }, [open, canLaunchHostRunbook, targetProject])

  const handleStartRunbook = useCallback(async () => {
    if (!selectedTemplate || !targetProjectId) return
    if (strategyOverride === 'existing-worktree' && !selectedWorktreePath) return
    setBusyAction(true)
    try {
      const started = await transport.startRunbookRun({
        templateId: selectedTemplate.id,
        projectId: targetProjectId,
        userGoal: userGoal.trim() || null,
        worktreeStrategy: strategyOverride,
        ...(strategyOverride === 'existing-worktree' ? { worktreePath: selectedWorktreePath } : {})
      })
      pushToast({
        id: 'runbook-started',
        tone: 'success',
        message: `已启动 Runbook「${started.templateName}」`,
        durationMs: 2800
      })
      setActiveTab('runs')
      setSelectedRunId(started.id)
      await refreshData()
    } catch (err) {
      pushToast({
        id: 'runbook-start-err',
        tone: 'error',
        message: `启动 Runbook 失败：${err instanceof Error ? err.message : String(err)}`,
        durationMs: 3600
      })
    } finally {
      setBusyAction(false)
    }
  }, [
    selectedTemplate,
    targetProjectId,
    userGoal,
    strategyOverride,
    selectedWorktreePath,
    refreshData
  ])

  const handleCancelRun = useCallback(
    async (runId: string) => {
      setBusyAction(true)
      try {
        await transport.cancelRunbookRun(runId)
        pushToast({
          id: 'runbook-cancelled',
          tone: 'warn',
          message: '已中止 Runbook 执行并保留现场',
          durationMs: 2800
        })
        await refreshData()
      } catch (err) {
        pushToast({
          id: 'runbook-cancel-err',
          tone: 'error',
          message: `中止失败：${err instanceof Error ? err.message : String(err)}`,
          durationMs: 3200
        })
      } finally {
        setBusyAction(false)
      }
    },
    [refreshData]
  )

  const handleSaveDraft = useCallback(async () => {
    if (!editingDraft) return
    setBusyAction(true)
    try {
      const saved = await transport.saveRunbook(editingDraft)
      setEditingDraft(null)
      setSelectedTemplateId(saved.id)
      pushToast({
        id: 'runbook-saved',
        tone: 'success',
        message: `已保存 Runbook 模板「${saved.name}」`,
        durationMs: 2400
      })
      await refreshData()
    } catch (err) {
      pushToast({
        id: 'runbook-save-err',
        tone: 'error',
        message: `保存模板失败：${err instanceof Error ? err.message : String(err)}`,
        durationMs: 3600
      })
    } finally {
      setBusyAction(false)
    }
  }, [editingDraft, refreshData])

  const handleDeleteTemplate = useCallback(
    async (tpl: RunbookTemplate) => {
      if (tpl.builtin) return
      setBusyAction(true)
      try {
        await transport.deleteRunbook(tpl.id)
        pushToast({
          id: 'runbook-deleted',
          tone: 'info',
          message: `已删除模板「${tpl.name}」`,
          durationMs: 2200
        })
        await refreshData()
      } catch (err) {
        pushToast({
          id: 'runbook-del-err',
          tone: 'error',
          message: `删除失败：${err instanceof Error ? err.message : String(err)}`,
          durationMs: 3200
        })
      } finally {
        setBusyAction(false)
      }
    },
    [refreshData]
  )

  const handleOpenRunInTopology = useCallback(
    (run: RunbookRunRecord) => {
      if (!run.orchestrationRootId) return
      handleClose()
      openOrchestrationModal(run.orchestrationRootId)
    },
    [handleClose, openOrchestrationModal]
  )

  const handleOpenStepSession = useCallback(
    async (sessionId: string) => {
      handleClose()
      await selectSession(sessionId)
    },
    [handleClose, selectSession]
  )

  return (
    <ModalShell
      open={open}
      onClose={handleClose}
      ariaLabel="本地 Runbook 编排工作台"
      cardClassName="orch-modal-card"
    >
      <div className="orch-modal-header">
        <div className="orch-modal-title-group">
          <BookOpenCheck size={17} />
          <div>
            <h2 className="orch-modal-title">本地结构化 Runbook 编排工作台</h2>
            <div className="orch-modal-subtitle">
              隔离 Worktree 执行 · 跨步自动交接 · 确定性门禁与时长/Token 双重熔断
            </div>
          </div>
        </div>
        <div className="orch-modal-header-actions">
          {canLaunchHostRunbook && (
            <button
              type="button"
              className="orch-action-btn"
              onClick={() => {
                setActiveTab('templates')
                setEditingDraft(createBlankRunbookDraft())
              }}
            >
              <Plus size={13} />
              <span>新建模板</span>
            </button>
          )}
          <button
            type="button"
            className="orch-action-btn"
            disabled={loading}
            onClick={() => void refreshData()}
          >
            <RefreshCw size={13} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭 Runbook 工作台"
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="orch-tab-bar" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'templates'}
          className={`orch-tab-btn ${activeTab === 'templates' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('templates')}
        >
          <BookOpenCheck size={13} />
          <span>模板库 ({templates.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'runs'}
          className={`orch-tab-btn ${activeTab === 'runs' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('runs')}
        >
          <History size={13} />
          <span>
            运行记录 ({runs.length}
            {activeRunCount > 0 ? ` · ${activeRunCount} 进行中` : ''})
          </span>
        </button>
      </div>

      {error && (
        <div className="orch-banner is-warn" style={{ margin: '10px 16px 0' }}>
          {error}
        </div>
      )}

      {activeTab === 'templates' ? (
        <div className="orch-modal-body">
          <aside className="orch-sidebar" aria-label="Runbook 模板列表">
            <div className="orch-sidebar-list">
              {templates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className={`orch-tree-item ${
                    !editingDraft && tpl.id === selectedTemplateId ? 'is-selected' : ''
                  }`}
                  onClick={() => {
                    setEditingDraft(null)
                    setSelectedTemplateId(tpl.id)
                  }}
                >
                  <div className="orch-tree-item-top">
                    <span className="orch-tree-item-title">{tpl.name}</span>
                    <span className="orch-chip">{tpl.builtin ? '内置' : '自定义'}</span>
                  </div>
                  <div className="orch-tree-item-meta">
                    <span>{tpl.steps.length} 步</span>
                    <span>{formatRunbookStrategyLabel(tpl.worktreeStrategy)}</span>
                  </div>
                </button>
              ))}
            </div>
          </aside>

          <section className="orch-main">
            <div className="orch-content-scroll">
              {editingDraft ? (
                <div className="orch-form-grid">
                  <div className="orch-node-row-top">
                    <span className="orch-node-title">
                      {editingDraft.id ? '编辑自定义 Runbook' : '新建自定义 Runbook'}
                    </span>
                    <div className="orch-node-actions">
                      <button
                        type="button"
                        className="orch-action-btn"
                        onClick={() => setEditingDraft(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="orch-action-btn is-primary"
                        disabled={busyAction}
                        onClick={() => void handleSaveDraft()}
                      >
                        保存模板
                      </button>
                    </div>
                  </div>

                  <label className="orch-field">
                    <span>模板名称</span>
                    <input
                      className="orch-input"
                      value={editingDraft.name}
                      onChange={(e) =>
                        setEditingDraft({ ...editingDraft, name: e.target.value })
                      }
                    />
                  </label>

                  <label className="orch-field">
                    <span>说明</span>
                    <input
                      className="orch-input"
                      value={editingDraft.description ?? ''}
                      onChange={(e) =>
                        setEditingDraft({ ...editingDraft, description: e.target.value })
                      }
                    />
                  </label>

                  <label className="orch-field">
                    <span>默认 Worktree 策略</span>
                    <select
                      className="orch-select"
                      value={editingDraft.worktreeStrategy}
                      onChange={(e) => {
                        const nextStrategy = e.target.value as RunbookWorktreeStrategy
                        setEditingDraft({
                          ...editingDraft,
                          worktreeStrategy: nextStrategy,
                          steps:
                            nextStrategy === 'main-read-only'
                              ? editingDraft.steps.map((s) => ({
                                  ...s,
                                  mode: 'read-only',
                                  postCheckPreset: 'none'
                                }))
                              : editingDraft.steps
                        })
                      }}
                    >
                      <option value="create-isolated">新建隔离 Worktree（推荐）</option>
                      <option value="existing-worktree">复用已有隔离 Worktree</option>
                      <option value="main-read-only">主仓全程只读（强制 read-only，禁脚本门禁）</option>
                    </select>
                  </label>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <label className="orch-field">
                      <span>时长熔断上限（分钟，1–480）</span>
                      <input
                        type="number"
                        min={1}
                        max={480}
                        className="orch-input"
                        value={Math.max(
                          1,
                          Math.round((editingDraft.guardrails?.maxDurationMs ?? 30 * 60_000) / 60_000)
                        )}
                        onChange={(e) => {
                          const mins = Math.max(1, Math.min(480, Number(e.target.value) || 30))
                          setEditingDraft({
                            ...editingDraft,
                            guardrails: {
                              ...editingDraft.guardrails,
                              maxDurationMs: mins * 60_000
                            }
                          })
                        }}
                      />
                    </label>
                    <label className="orch-field">
                      <span>Token 预算上限（留空表示不限）</span>
                      <input
                        type="number"
                        min={1000}
                        step={50000}
                        className="orch-input"
                        placeholder="例如 1000000"
                        value={editingDraft.guardrails?.maxTotalTokens ?? ''}
                        onChange={(e) => {
                          const raw = e.target.value.trim()
                          const parsed = raw ? Number(raw) : null
                          setEditingDraft({
                            ...editingDraft,
                            guardrails: {
                              ...editingDraft.guardrails,
                              maxTotalTokens:
                                parsed !== null && Number.isFinite(parsed) ? Math.floor(parsed) : null
                            }
                          })
                        }}
                      />
                    </label>
                  </div>

                  <div className="orch-node-row-top">
                    <span className="orch-node-title">步骤编排 ({editingDraft.steps.length})</span>
                    <button
                      type="button"
                      className="orch-action-btn"
                      disabled={editingDraft.steps.length >= 10}
                      onClick={() => {
                        const nextId = allocateNextRunbookStepId(editingDraft.steps)
                        setEditingDraft({
                          ...editingDraft,
                          steps: [
                            ...editingDraft.steps,
                            {
                              id: nextId,
                              title: `步骤 ${editingDraft.steps.length + 1}`,
                              engine: 'agy',
                              model: null,
                              mode:
                                editingDraft.worktreeStrategy === 'main-read-only'
                                  ? 'read-only'
                                  : 'approve-edits',
                              promptTemplate:
                                '基于上一步摘要继续推进：\n{{previousSummary}}\n交接文档：{{handoffPath}}',
                              postCheckPreset: 'none',
                              stopOnCheckFailure: true
                            }
                          ]
                        })
                      }}
                    >
                      <Plus size={12} />
                      <span>添加步骤</span>
                    </button>
                  </div>

                  {editingDraft.steps.map((step, idx) => (
                    <div key={step.id} className="orch-step-card">
                      <div className="orch-step-head">
                        <span>
                          步骤 {idx + 1} · {step.id}
                        </span>
                        {editingDraft.steps.length > 1 && (
                          <button
                            type="button"
                            className="orch-action-btn is-danger"
                            onClick={() =>
                              setEditingDraft({
                                ...editingDraft,
                                steps: editingDraft.steps.filter((s) => s.id !== step.id)
                              })
                            }
                          >
                            删除
                          </button>
                        )}
                      </div>
                      <input
                        className="orch-input"
                        placeholder="步骤标题"
                        value={step.title}
                        onChange={(e) =>
                          setEditingDraft({
                            ...editingDraft,
                            steps: editingDraft.steps.map((s) =>
                              s.id === step.id ? { ...s, title: e.target.value } : s
                            )
                          })
                        }
                      />
                      <div style={{ display: 'flex', gap: 8 }}>
                        <select
                          className="orch-select"
                          value={step.engine}
                          onChange={(e) =>
                            setEditingDraft({
                              ...editingDraft,
                              steps: editingDraft.steps.map((s) =>
                                s.id === step.id
                                  ? { ...s, engine: e.target.value as EngineId }
                                  : s
                              )
                            })
                          }
                        >
                          <option value="agy">AGY</option>
                          <option value="codex">CODEX</option>
                          <option value="workbuddy">WORKBUDDY</option>
                        </select>
                        <select
                          className="orch-select"
                          disabled={editingDraft.worktreeStrategy === 'main-read-only'}
                          value={
                            editingDraft.worktreeStrategy === 'main-read-only'
                              ? 'read-only'
                              : step.mode
                          }
                          onChange={(e) =>
                            setEditingDraft({
                              ...editingDraft,
                              steps: editingDraft.steps.map((s) =>
                                s.id === step.id
                                  ? { ...s, mode: e.target.value as UnifiedMode }
                                  : s
                              )
                            })
                          }
                        >
                          <option value="read-only">只读 (read-only)</option>
                          <option value="approve-edits">审批编辑 (approve-edits)</option>
                          <option value="auto">自动 (auto)</option>
                        </select>
                        <select
                          className="orch-select"
                          disabled={editingDraft.worktreeStrategy === 'main-read-only'}
                          value={
                            editingDraft.worktreeStrategy === 'main-read-only'
                              ? 'none'
                              : (step.postCheckPreset ?? 'none')
                          }
                          onChange={(e) =>
                            setEditingDraft({
                              ...editingDraft,
                              steps: editingDraft.steps.map((s) =>
                                s.id === step.id
                                  ? {
                                      ...s,
                                      postCheckPreset: e.target.value as RunbookCheckPresetId
                                    }
                                  : s
                              )
                            })
                          }
                        >
                          <option value="none">无自动检查</option>
                          <option value="typecheck">npm run typecheck</option>
                          <option value="lint">npm run lint</option>
                          <option value="test-run">npm run test:run</option>
                          <option value="gateway-contract">gateway-contract</option>
                        </select>
                      </div>
                      <textarea
                        className="orch-textarea"
                        value={step.promptTemplate}
                        onChange={(e) =>
                          setEditingDraft({
                            ...editingDraft,
                            steps: editingDraft.steps.map((s) =>
                              s.id === step.id ? { ...s, promptTemplate: e.target.value } : s
                            )
                          })
                        }
                      />
                    </div>
                  ))}
                </div>
              ) : !selectedTemplate ? (
                <div className="orch-empty-state">请选择左侧 Runbook 模板</div>
              ) : (
                <div className="orch-form-grid">
                  <div className="orch-node-row-top">
                    <div>
                      <div className="orch-node-title">{selectedTemplate.name}</div>
                      <div className="orch-modal-subtitle">{selectedTemplate.description}</div>
                    </div>
                    {canLaunchHostRunbook && (
                      <div className="orch-node-actions">
                        {!selectedTemplate.builtin && (
                          <button
                            type="button"
                            className="orch-action-btn"
                            onClick={() => setEditingDraft(buildEditRunbookDraft(selectedTemplate))}
                          >
                            <Pencil size={12} />
                            <span>编辑</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="orch-action-btn"
                          onClick={() => setEditingDraft(buildCloneRunbookDraft(selectedTemplate))}
                        >
                          <Copy size={12} />
                          <span>克隆定制</span>
                        </button>
                        {!selectedTemplate.builtin && (
                          <button
                            type="button"
                            className="orch-action-btn is-danger"
                            disabled={busyAction}
                            onClick={() => void handleDeleteTemplate(selectedTemplate)}
                          >
                            <Trash2 size={12} />
                            <span>删除</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="orch-node-badges">
                    <span className="orch-chip">
                      时长上限 {Math.round(selectedTemplate.guardrails.maxDurationMs / 60_000)} 分钟
                    </span>
                    <span className="orch-chip">
                      Token 上限{' '}
                      {selectedTemplate.guardrails.maxTotalTokens
                        ? formatCompactTokens(selectedTemplate.guardrails.maxTotalTokens)
                        : '不限'}
                    </span>
                    <span className="orch-chip">禁止远程 Git 写入（硬护栏）</span>
                  </div>

                  {selectedTemplate.steps.map((step, idx) => (
                    <div key={step.id} className="orch-step-card">
                      <div className="orch-step-head">
                        <span>
                          Step {idx + 1}: {step.title}
                        </span>
                        <div className="orch-node-badges">
                          <span className="orch-chip">{step.engine.toUpperCase()}</span>
                          <span className="orch-chip">{step.mode}</span>
                          {step.postCheckPreset && step.postCheckPreset !== 'none' && (
                            <span className="orch-chip">
                              门禁: {formatRunbookCheckPresetLabel(step.postCheckPreset)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div
                        style={{
                          fontSize: 12,
                          color: 'var(--text-2)',
                          whiteSpace: 'pre-wrap'
                        }}
                      >
                        {step.promptTemplate}
                      </div>
                    </div>
                  ))}

                  {canLaunchHostRunbook ? (
                    <div className="orch-step-card">
                      <div className="orch-step-head">
                        <span>启动配置</span>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                        <label className="orch-field">
                          <span>目标项目</span>
                          <select
                            className="orch-select"
                            value={targetProjectId}
                            onChange={(e) => setTargetProjectId(e.target.value)}
                          >
                            {projects.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} ({p.vcsType.toUpperCase()})
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="orch-field">
                          <span>执行隔离策略</span>
                          <select
                            className="orch-select"
                            value={strategyOverride}
                            onChange={(e) =>
                              setStrategyOverride(e.target.value as RunbookWorktreeStrategy)
                            }
                          >
                            <option value="create-isolated">新建隔离 Worktree</option>
                            <option value="existing-worktree">复用已有隔离 Worktree</option>
                            <option value="main-read-only">主仓全程只读（不执行项目脚本）</option>
                          </select>
                        </label>
                      </div>
                      {strategyOverride === 'existing-worktree' && (
                        <label className="orch-field">
                          <span>目标隔离 Worktree（不含主仓）</span>
                          {linkedWorktrees.length > 0 ? (
                            <select
                              className="orch-select"
                              value={selectedWorktreePath}
                              onChange={(e) => setSelectedWorktreePath(e.target.value)}
                            >
                              {linkedWorktrees.map((wt) => (
                                <option key={wt.path} value={wt.path}>
                                  {(wt.branch ?? 'detached')} — {wt.path}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <div className="orch-banner is-warn">
                              当前项目暂无可复用的隔离 Worktree，请先创建或改选「新建隔离 Worktree」。
                            </div>
                          )}
                        </label>
                      )}
                      <label className="orch-field">
                        <span>本次任务目标（注入模板变量 {'{{userGoal}}'}，可选）</span>
                        <textarea
                          className="orch-textarea"
                          placeholder="例如：审计网关权限边界并补齐回归单测"
                          value={userGoal}
                          onChange={(e) => setUserGoal(e.target.value)}
                        />
                      </label>
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="orch-action-btn is-primary"
                          disabled={
                            busyAction ||
                            !targetProjectId ||
                            (strategyOverride === 'existing-worktree' && !selectedWorktreePath)
                          }
                          onClick={() => void handleStartRunbook()}
                        >
                          <Play size={13} />
                          <span>启动 Runbook</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="orch-banner">
                      当前为远端受控客户端：可只读查看模板与运行状态、或紧急中止进行中的 Runbook；新建/启动 Runbook 仅限桌面主机本地执行。
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      ) : (
        <div className="orch-modal-body">
          <aside className="orch-sidebar" aria-label="Runbook 运行记录">
            <div className="orch-sidebar-list">
              {runs.length === 0 && !loading && (
                <div className="orch-empty-state">暂无 Runbook 运行记录</div>
              )}
              {runs.map((run) => {
                const statusMeta = formatRunbookStatusMeta(run.status)
                return (
                  <button
                    key={run.id}
                    type="button"
                    className={`orch-tree-item ${run.id === selectedRunId ? 'is-selected' : ''}`}
                    onClick={() => setSelectedRunId(run.id)}
                  >
                    <div className="orch-tree-item-top">
                      <span className="orch-tree-item-title">{run.templateName}</span>
                      <span className="orch-chip">{statusMeta.label}</span>
                    </div>
                    <div className="orch-tree-item-meta">
                      <span>{run.projectName}</span>
                      <span>{formatCompactTokens(run.totalTokensUsed)} tok</span>
                      <span>{formatRelativeAge(run.startedAt)}</span>
                    </div>
                  </button>
                )
              })}
            </div>
          </aside>

          <section className="orch-main">
            <div className="orch-content-scroll">
              {!selectedRun ? (
                <div className="orch-empty-state">请选择左侧运行记录查看步骤详情</div>
              ) : (
                <div className="orch-form-grid">
                  <div className="orch-node-row-top">
                    <div>
                      <div className="orch-node-title">{selectedRun.templateName}</div>
                      <div className="orch-node-badges" style={{ marginTop: 4 }}>
                        <span className="orch-chip">
                          {formatRunbookStatusMeta(selectedRun.status).label}
                        </span>
                        <span className="orch-chip">{selectedRun.projectName}</span>
                        <span className="orch-chip">
                          耗时 {formatRunDuration(selectedRun.startedAt, selectedRun.completedAt)}
                        </span>
                        <span className="orch-chip">
                          Token {formatCompactTokens(selectedRun.totalTokensUsed)}
                          {selectedRun.maxTotalTokens
                            ? ` / ${formatCompactTokens(selectedRun.maxTotalTokens)}`
                            : ''}
                        </span>
                        {selectedRun.worktreeBranch && (
                          <span className="orch-chip">
                            <GitBranch size={11} />
                            {selectedRun.worktreeBranch}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="orch-node-actions">
                      {selectedRun.orchestrationRootId && (
                        <button
                          type="button"
                          className="orch-action-btn"
                          onClick={() => handleOpenRunInTopology(selectedRun)}
                        >
                          <Network size={12} />
                          <span>在拓扑台查看</span>
                        </button>
                      )}
                      {selectedRun.status === 'running' && (
                        <button
                          type="button"
                          className="orch-action-btn is-danger"
                          disabled={busyAction}
                          onClick={() => void handleCancelRun(selectedRun.id)}
                        >
                          <Square size={12} />
                          <span>紧急中止</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {selectedRun.stopReason && (
                    <div className="orch-banner is-warn">停止原因：{selectedRun.stopReason}</div>
                  )}

                  {selectedRun.steps.map((step, idx) => (
                    <div key={step.stepId} className="orch-step-card">
                      <div className="orch-step-head">
                        <span>
                          Step {idx + 1}: {step.title}
                        </span>
                        <div className="orch-node-badges">
                          <span className="orch-chip">{formatRunbookStepStatusLabel(step.status)}</span>
                          <span className="orch-chip">{step.engine.toUpperCase()}</span>
                          <span className="orch-chip">{step.effectiveMode}</span>
                          <span className="orch-chip">
                            {formatCompactTokens(step.tokensUsed)} tok
                          </span>
                          {step.sessionId && (
                            <button
                              type="button"
                              className="orch-action-btn"
                              onClick={() => void handleOpenStepSession(step.sessionId!)}
                            >
                              查看会话
                            </button>
                          )}
                        </div>
                      </div>
                      {step.checkResult && (
                        <div className="orch-node-badges">
                          <span
                            className={`orch-chip ${step.checkResult.ok ? '' : 'is-conflict'}`}
                          >
                            门禁 {step.checkResult.preset}：
                            {step.checkResult.ok ? 'PASS' : `FAIL (${step.checkResult.exitCode})`}
                          </span>
                        </div>
                      )}
                      {step.error && (
                        <div style={{ fontSize: 12, color: 'var(--tone-danger-text)' }}>{step.error}</div>
                      )}
                      {step.summaryPreview && (
                        <div
                          style={{
                            fontSize: 12,
                            color: 'var(--text-2)',
                            whiteSpace: 'pre-wrap'
                          }}
                        >
                          {step.summaryPreview}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      )}
    </ModalShell>
  )
}
