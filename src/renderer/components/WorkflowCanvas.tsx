import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  FileText,
  GitFork,
  Hand,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldAlert,
  Square,
  X,
  Zap
} from 'lucide-react'
import type {
  UnifiedMode,
  WorkflowRunState,
  WorkflowRunStatus,
  WorkflowStepStatus
} from '@shared/events'
import { useWorkflowStore } from '../stores/workflowStore'
import { formatHandoffBytes } from '../utils/composerHelpers'
import {
  groupWorkflowStepsIntoLanes,
  summarizeWorkflowRun
} from '../utils/workflowEventReducer'

export interface WorkflowCanvasProps {
  sessionId: string
  isChatSending: boolean
  pendingApprovalCount?: number
  draftPrompt?: string
  onClose?: () => void
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—'
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m${secs}s`
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function renderModeBadgeContent(mode: UnifiedMode): React.ReactNode {
  if (mode === 'read-only') {
    return (
      <>
        <Shield size={10} />
        <span>只读</span>
      </>
    )
  }
  if (mode === 'approve-edits') {
    return (
      <>
        <Hand size={10} />
        <span>审批</span>
      </>
    )
  }
  return (
    <>
      <Zap size={10} />
      <span>自动</span>
    </>
  )
}

function runStatusLabel(status: WorkflowRunStatus): string {
  switch (status) {
    case 'running':
      return '执行中'
    case 'completed':
      return '已完成'
    case 'failed':
      return '执行失败'
    case 'aborted':
      return '已中止'
    default:
      return '空闲'
  }
}

function stepStatusLabel(status: WorkflowStepStatus): string {
  switch (status) {
    case 'pending':
      return '等待中'
    case 'running':
      return '执行中'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'aborted':
      return '已中止'
    case 'skipped':
      return '已跳过'
  }
}

function resolveStepRetryActionLabel(status: WorkflowStepStatus): string {
  return status === 'failed' || status === 'aborted' ? '重试此步' : '从此步续跑'
}

export const WorkflowCanvas: React.FC<WorkflowCanvasProps> = ({
  sessionId,
  isChatSending,
  pendingApprovalCount = 0,
  draftPrompt,
  onClose
}) => {
  const {
    templates,
    templatesLoaded,
    templatesLoading,
    runsBySession,
    activeRunIdBySession,
    handoffsBySession,
    startingBySession,
    retryingStepKeyBySession,
    abortingRunIdBySession,
    actionErrorBySession,
    loadTemplates,
    loadSessionWorkflows,
    startWorkflow,
    retryWorkflowStep,
    abortWorkflow,
    selectRun,
    openHandoffDrawer,
    clearSessionError
  } = useWorkflowStore()

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('')
  const [taskPrompt, setTaskPrompt] = useState<string>('')
  const [launcherCollapsed, setLauncherCollapsed] = useState<boolean>(false)
  const composingRef = useRef(false)

  useEffect(() => {
    if (!templatesLoaded) {
      void loadTemplates(false)
    }
  }, [templatesLoaded, loadTemplates])

  useEffect(() => {
    void loadSessionWorkflows(sessionId)
    setLauncherCollapsed(false)
  }, [sessionId, loadSessionWorkflows])

  useEffect(() => {
    if (templates.length > 0 && !templates.some((t) => t.id === selectedTemplateId)) {
      setSelectedTemplateId(templates[0].id)
    }
  }, [templates, selectedTemplateId])

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) ?? templates[0] ?? null,
    [templates, selectedTemplateId]
  )

  const runs = runsBySession[sessionId] ?? []
  const handoffs = handoffsBySession[sessionId] ?? []
  const isStarting = Boolean(startingBySession[sessionId])
  const retryingStepKey = retryingStepKeyBySession[sessionId] ?? null
  const abortingRunId = abortingRunIdBySession[sessionId] ?? null
  const actionError = actionErrorBySession[sessionId] ?? null

  const activeRunId = activeRunIdBySession[sessionId] ?? runs[0]?.runId ?? null
  const activeRun: WorkflowRunState | null = useMemo(
    () => runs.find((r) => r.runId === activeRunId) ?? runs[0] ?? null,
    [runs, activeRunId]
  )

  const hasRunningWorkflow = runs.some((r) => r.status === 'running')
  const isBusy = isStarting || hasRunningWorkflow || isChatSending
  const showWaitingApproval = pendingApprovalCount > 0 && hasRunningWorkflow

  const startDisabledReason = isStarting
    ? '正在启动编排…'
    : hasRunningWorkflow
      ? '当前会话已有编排运行中，请等待完成或先中止'
      : isChatSending
        ? '主对话正在生成中，请等待完成或先停止后再运行编排'
        : !selectedTemplate
          ? '暂无可用的编排模板'
          : !taskPrompt.trim()
            ? '请先输入本次编排的任务需求'
            : null

  const runSummary = useMemo(
    () => (activeRun ? summarizeWorkflowRun(activeRun) : null),
    [activeRun]
  )

  const previewLanes = useMemo(
    () => (selectedTemplate ? groupWorkflowStepsIntoLanes(selectedTemplate.steps) : []),
    [selectedTemplate]
  )

  const runLanes = useMemo(
    () => (activeRun ? groupWorkflowStepsIntoLanes(activeRun.steps) : []),
    [activeRun]
  )

  const handleStart = async () => {
    const prompt = taskPrompt.trim()
    if (!selectedTemplate || !prompt || isBusy) return
    const started = await startWorkflow({
      sessionId,
      templateId: selectedTemplate.id,
      taskPrompt: prompt
    })
    if (started) {
      setTaskPrompt('')
      setLauncherCollapsed(true)
    }
  }

  return (
    <div className="wf-panel">
      {/* Header */}
      <div className="wf-header">
        <div className="wf-header-left">
          <GitFork size={14} className="wf-header-icon" />
          <strong className="wf-header-title">跨 Agent 编排画布</strong>
          <span className="badge">{templates.length} 套模板</span>
          {hasRunningWorkflow && (
            <span className="badge wf-status-running">
              <Loader2 size={10} className="spin" />
              <span>编排运行中</span>
            </span>
          )}
          {showWaitingApproval && (
            <span
              className="badge wf-status-approval"
              title="上方审批横幅存在待处理授权请求，请先在横幅中允许或拒绝"
            >
              <ShieldAlert size={10} />
              <span>等待审批 ({pendingApprovalCount})</span>
            </span>
          )}
        </div>
        <div className="wf-header-actions">
          {activeRun && (
            <button
              type="button"
              className="ghost wf-compact-btn"
              title={launcherCollapsed ? '展开新建编排表单' : '折叠启动表单以扩大画布视野'}
              onClick={() => setLauncherCollapsed((v) => !v)}
            >
              {launcherCollapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
              <span>{launcherCollapsed ? '新建编排' : '折叠表单'}</span>
            </button>
          )}
          <button
            type="button"
            className="ghost wf-compact-btn"
            disabled={templatesLoading}
            title="重新扫描 %APPDATA%\\patchbay\\workflows\\*.json 自定义模板"
            onClick={() => void loadTemplates(true)}
          >
            <RefreshCw size={12} className={templatesLoading ? 'spin' : undefined} />
            <span>{templatesLoading ? '刷新中…' : '刷新模板'}</span>
          </button>
          {onClose && (
            <button
              type="button"
              className="ghost wf-compact-btn"
              title="收起编排画布"
              onClick={onClose}
            >
              <ChevronUp size={12} />
              <span>收起</span>
            </button>
          )}
        </div>
      </div>

      {/* Template Picker & Launch Form (collapsible when an activeRun is present) */}
      {(!launcherCollapsed || !activeRun) && (
        <div className="wf-launcher">
          <div className="wf-template-row">
            <label className="wf-field-label" htmlFor={`wf-tpl-select-${sessionId}`}>
              编排模板：
            </label>
            <select
              id={`wf-tpl-select-${sessionId}`}
              className="wf-template-select"
              value={selectedTemplate?.id ?? ''}
              onChange={(e) => setSelectedTemplateId(e.target.value)}
            >
              {templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  [{tpl.builtin ? '内置' : '自定义'}] {tpl.name} ({tpl.steps.length} 步)
                </option>
              ))}
            </select>
          </div>

          {selectedTemplate && (
            <div className="wf-template-meta">
              {selectedTemplate.description && (
                <div className="wf-template-desc">{selectedTemplate.description}</div>
              )}
              <div className="wf-preview-flow">
                {previewLanes.map((lane, laneIdx) => (
                  <React.Fragment key={laneIdx}>
                    {laneIdx > 0 && (
                      <span className="wf-flow-arrow" aria-hidden="true">
                        <ArrowRight size={12} />
                      </span>
                    )}
                    <div className={lane.length > 1 ? 'wf-preview-parallel' : 'wf-preview-serial'}>
                      {lane.map((step) => (
                        <span key={step.id} className="wf-preview-chip" title={step.id}>
                          <span className={`badge ${step.engine}`}>{step.engine.toUpperCase()}</span>
                          <span>{step.name}</span>
                          <span
                            className={`badge wf-mode-badge ${
                              step.mode === 'read-only'
                                ? 'wf-mode-readonly'
                                : step.mode === 'auto'
                                  ? 'wf-mode-auto'
                                  : ''
                            }`}
                          >
                            {renderModeBadgeContent(step.mode)}
                          </span>
                          {step.executor === 'codex-exec' && <span className="badge">exec</span>}
                        </span>
                      ))}
                    </div>
                  </React.Fragment>
                ))}
              </div>
            </div>
          )}

          <div className="wf-prompt-box">
            <textarea
              rows={2}
              className="wf-task-textarea"
              placeholder="输入本次跨 Agent 编排的任务需求（将注入模板的 {{task}}）… Ctrl+Enter 启动"
              value={taskPrompt}
              onChange={(e) => setTaskPrompt(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
              }}
              onKeyDown={(e) => {
                if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return
                }
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault()
                  void handleStart()
                }
              }}
            />
            <div className="wf-prompt-footer">
              <div className="wf-prompt-hints">
                {draftPrompt && draftPrompt.trim() && (
                  <button
                    type="button"
                    className="ghost wf-compact-btn"
                    onClick={() => setTaskPrompt(draftPrompt.trim())}
                  >
                    <CornerDownLeft size={11} />
                    <span>填入主输入框内容</span>
                  </button>
                )}
                {isChatSending ? (
                  <span className="wf-busy-hint">
                    <AlertTriangle size={11} />
                    <span>主对话正在生成中，完成后方可运行编排</span>
                  </span>
                ) : (
                  <span>交接产物隔离落盘至私有 sessions/handoff/</span>
                )}
              </div>
              <button
                type="button"
                className="primary wf-run-btn"
                disabled={Boolean(startDisabledReason)}
                title={startDisabledReason ?? '启动跨 Agent 编排 (Ctrl+Enter)'}
                onClick={() => void handleStart()}
              >
                {isStarting || hasRunningWorkflow ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Play size={12} fill="currentColor" />
                )}
                <span>
                  {isStarting ? '启动中…' : hasRunningWorkflow ? '编排运行中' : '运行编排'}
                </span>
              </button>
            </div>
          </div>

          {actionError && (
            <div className="wf-error-banner" role="alert">
              <span className="wf-inline-flex">
                <AlertTriangle size={13} />
                <span>{actionError}</span>
              </span>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="关闭编排错误提示"
                onClick={() => clearSessionError(sessionId)}
              >
                <X size={12} />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Action error remains visible even when launcher is collapsed */}
      {launcherCollapsed && activeRun && actionError && (
        <div className="wf-collapsed-error-wrap">
          <div className="wf-error-banner" role="alert">
            <span className="wf-inline-flex">
              <AlertTriangle size={13} />
              <span>{actionError}</span>
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              aria-label="关闭编排错误提示"
              onClick={() => clearSessionError(sessionId)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Active / Historical Run Canvas */}
      {activeRun && runSummary && (
        <div className="wf-canvas-body">
          <div className="wf-run-toolbar">
            <div className="wf-run-toolbar-left">
              {runs.length > 1 ? (
                <select
                  className="wf-run-select"
                  value={activeRun.runId}
                  onChange={(e) => selectRun(sessionId, e.target.value)}
                >
                  {runs.map((r) => (
                    <option key={r.runId} value={r.runId}>
                      {r.templateName} ·{' '}
                      {new Date(r.startedAt).toLocaleTimeString('zh-CN', { hour12: false })} [
                      {runStatusLabel(r.status)}]
                    </option>
                  ))}
                </select>
              ) : (
                <strong>{activeRun.templateName}</strong>
              )}
              <span className={`badge wf-status-${activeRun.status}`}>
                {runStatusLabel(activeRun.status)}
              </span>
              <span className="badge">
                {runSummary.completedSteps}/{runSummary.totalSteps} 步
              </span>
              <span className="badge">耗时 {formatDuration(runSummary.totalDurationMs)}</span>
              {runSummary.totalTokens > 0 && (
                <span className="badge" title={`总 Token: ${runSummary.totalTokens}`}>
                  ↑{formatTokenCount(runSummary.totalInputTokens)} ↓
                  {formatTokenCount(runSummary.totalOutputTokens)}
                </span>
              )}
            </div>

            {activeRun.status === 'running' && (
              <button
                type="button"
                className="danger wf-abort-btn"
                disabled={abortingRunId === activeRun.runId}
                onClick={() => void abortWorkflow(sessionId, activeRun.runId)}
              >
                {abortingRunId === activeRun.runId ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Square size={11} fill="currentColor" />
                )}
                <span>{abortingRunId === activeRun.runId ? '中止中…' : '中止编排'}</span>
              </button>
            )}
          </div>

          <div className="wf-task-summary" title={activeRun.taskPrompt}>
            <span className="wf-task-summary-label">任务：</span>
            <span>{activeRun.taskPrompt}</span>
          </div>

          {activeRun.error && (
            <div className="wf-error-banner" role="alert">
              <span className="wf-inline-flex">
                <AlertTriangle size={13} />
                <span>{activeRun.error}</span>
              </span>
            </div>
          )}

          {/* Pipeline Step Lanes */}
          <div className="wf-lanes">
            {runLanes.map((lane, laneIdx) => {
              const isParallel = lane.length > 1
              return (
                <React.Fragment key={laneIdx}>
                  {laneIdx > 0 && (
                    <div className="wf-lane-connector" aria-hidden="true">
                      <ArrowDown size={13} />
                    </div>
                  )}
                  <div className={isParallel ? 'wf-parallel-lane' : 'wf-serial-lane'}>
                    {isParallel && (
                      <div className="wf-parallel-label">
                        <GitFork size={11} />
                        <span>并行执行组：{lane[0].parallelGroup}</span>
                      </div>
                    )}
                    <div className={isParallel ? 'wf-parallel-grid' : ''}>
                      {lane.map((step) => {
                        const blockedUpstream = activeRun.steps
                          .slice(0, activeRun.steps.indexOf(step))
                          .find((s) => !s.continueOnError && s.status !== 'completed')
                        const stepKey = `${activeRun.runId}:${step.stepId}`
                        const isRetryingThis = retryingStepKey === stepKey
                        const isAnyRetrying = Boolean(retryingStepKey)
                        const isStepWaitingApproval =
                          step.status === 'running' && pendingApprovalCount > 0
                        const canRetry =
                          activeRun.status !== 'running' &&
                          !hasRunningWorkflow &&
                          !isChatSending &&
                          step.status !== 'running'
                        const retryActionLabel = resolveStepRetryActionLabel(step.status)

                        return (
                          <div
                            key={step.stepId}
                            className={`wf-step-card wf-step-${step.status}`}
                          >
                            <div className="wf-step-top">
                              <div className="wf-step-badges">
                                <span className={`badge wf-status-${step.status}`}>
                                  {step.status === 'running' && (
                                    <Loader2 size={10} className="spin" />
                                  )}
                                  <span>{stepStatusLabel(step.status)}</span>
                                </span>
                                {isStepWaitingApproval && (
                                  <span className="badge wf-status-approval">
                                    <ShieldAlert size={10} />
                                    <span>等待审批</span>
                                  </span>
                                )}
                                <strong>{step.name}</strong>
                                <span className={`badge ${step.engine}`}>
                                  {step.engine.toUpperCase()}
                                </span>
                                {step.executor === 'codex-exec' && (
                                  <span className="badge">codex exec</span>
                                )}
                                <span
                                  className={`badge wf-mode-badge ${
                                    step.mode === 'read-only'
                                      ? 'wf-mode-readonly'
                                      : step.mode === 'auto'
                                        ? 'wf-mode-auto'
                                        : ''
                                  }`}
                                >
                                  {renderModeBadgeContent(step.mode)}
                                </span>
                              </div>
                              <div className="wf-step-metrics">
                                <span>{formatDuration(step.durationMs)}</span>
                                {step.usage && (
                                  <span>
                                    ↑{formatTokenCount(step.usage.inputTokens)} ↓
                                    {formatTokenCount(step.usage.outputTokens)}
                                  </span>
                                )}
                              </div>
                            </div>

                            {step.warnings.length > 0 && (
                              <div className="wf-step-warnings">
                                {step.warnings.map((w, idx) => (
                                  <div key={idx} className="wf-inline-flex">
                                    <AlertTriangle size={11} />
                                    <span>{w}</span>
                                  </div>
                                ))}
                              </div>
                            )}

                            {step.error && (
                              <div className="wf-step-error">错误：{step.error}</div>
                            )}

                            {step.outputPreview && (
                              <div className="wf-step-preview">{step.outputPreview}</div>
                            )}

                            <div className="wf-step-actions">
                              {step.outputFileName && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void openHandoffDrawer(sessionId, step.outputFileName!)
                                  }
                                >
                                  <FileText size={12} />
                                  <span>查看交接 ({step.outputFileName})</span>
                                </button>
                              )}
                              {canRetry && (
                                <button
                                  type="button"
                                  className="ghost"
                                  disabled={Boolean(blockedUpstream) || isAnyRetrying}
                                  title={
                                    blockedUpstream
                                      ? `请先处理上游步骤 ${blockedUpstream.name}`
                                      : step.status === 'failed' || step.status === 'aborted'
                                        ? '保留上游已完成输出，重新执行当前步骤'
                                        : '保留上游已完成输出，从此步骤重新向后续跑'
                                  }
                                  onClick={() =>
                                    void retryWorkflowStep(
                                      sessionId,
                                      activeRun.runId,
                                      step.stepId
                                    )
                                  }
                                >
                                  {isRetryingThis ? (
                                    <Loader2 size={12} className="spin" />
                                  ) : step.status === 'failed' || step.status === 'aborted' ? (
                                    <RotateCcw size={12} />
                                  ) : (
                                    <Play size={11} />
                                  )}
                                  <span>{isRetryingThis ? '执行中…' : retryActionLabel}</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </React.Fragment>
              )
            })}
          </div>
        </div>
      )}

      {/* Session Handoff Files Strip */}
      {handoffs.length > 0 && (
        <div className="wf-handoffs-bar">
          <span className="wf-handoffs-label">交接文档 ({handoffs.length})：</span>
          <div className="wf-handoffs-list">
            {handoffs.map((h) => (
              <button
                key={h.fileName}
                type="button"
                className="wf-handoff-pill"
                title={`${h.filePath} (${formatHandoffBytes(h.size)})`}
                onClick={() => void openHandoffDrawer(sessionId, h.fileName)}
              >
                <FileText size={11} />
                <span>{h.fileName}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
