import React, { useEffect, useMemo, useState } from 'react'
import type {
  UnifiedMode,
  WorkflowRunState,
  WorkflowRunStatus,
  WorkflowStepStatus
} from '@shared/events'
import { useWorkflowStore } from '../stores/workflowStore'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import {
  groupWorkflowStepsIntoLanes,
  summarizeWorkflowRun
} from '../utils/workflowEventReducer'

interface WorkflowCanvasProps {
  sessionId: string
  isChatSending: boolean
  draftPrompt?: string
  onMarkdownLinkClick: (e: React.MouseEvent<HTMLDivElement>) => void
  onMarkdownContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void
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

function formatBytes(size: number): string {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}

function modeLabel(mode: UnifiedMode): string {
  if (mode === 'read-only') return '🔒 只读'
  if (mode === 'approve-edits') return '✋ 审批'
  return '⚡ 自动'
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

export const WorkflowCanvas: React.FC<WorkflowCanvasProps> = ({
  sessionId,
  isChatSending,
  draftPrompt,
  onMarkdownLinkClick,
  onMarkdownContextMenu,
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
    actionErrorBySession,
    drawerHandoff,
    drawerLoading,
    drawerError,
    loadTemplates,
    loadSessionWorkflows,
    startWorkflow,
    retryWorkflowStep,
    abortWorkflow,
    selectRun,
    openHandoffDrawer,
    closeHandoffDrawer,
    clearSessionError
  } = useWorkflowStore()

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('')
  const [taskPrompt, setTaskPrompt] = useState<string>('')
  const [copiedNotice, setCopiedNotice] = useState<boolean>(false)

  useEffect(() => {
    if (!templatesLoaded) {
      void loadTemplates(false)
    }
  }, [templatesLoaded, loadTemplates])

  useEffect(() => {
    void loadSessionWorkflows(sessionId)
  }, [sessionId, loadSessionWorkflows])

  useEffect(() => {
    if (templates.length > 0 && !templates.some((t) => t.id === selectedTemplateId)) {
      setSelectedTemplateId(templates[0].id)
    }
  }, [templates, selectedTemplateId])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (drawerHandoff || drawerLoading || drawerError)) {
        closeHandoffDrawer()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [drawerHandoff, drawerLoading, drawerError, closeHandoffDrawer])

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) ?? templates[0] ?? null,
    [templates, selectedTemplateId]
  )

  const runs = runsBySession[sessionId] ?? []
  const handoffs = handoffsBySession[sessionId] ?? []
  const isStarting = Boolean(startingBySession[sessionId])
  const actionError = actionErrorBySession[sessionId] ?? null

  const activeRunId = activeRunIdBySession[sessionId] ?? runs[0]?.runId ?? null
  const activeRun: WorkflowRunState | null = useMemo(
    () => runs.find((r) => r.runId === activeRunId) ?? runs[0] ?? null,
    [runs, activeRunId]
  )

  const hasRunningWorkflow = runs.some((r) => r.status === 'running')
  const isBusy = isStarting || hasRunningWorkflow || isChatSending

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
    }
  }

  const handleCopyHandoff = async () => {
    if (!drawerHandoff) return
    try {
      await navigator.clipboard.writeText(drawerHandoff.content)
      setCopiedNotice(true)
      setTimeout(() => setCopiedNotice(false), 2000)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }

  const drawerOpen = Boolean(drawerHandoff || drawerLoading || drawerError)

  return (
    <div className="wf-panel">
      {/* Header */}
      <div className="wf-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <strong style={{ fontSize: 13 }}>跨 Agent 编排画布</strong>
          <span className="badge">{templates.length} 套模板</span>
          {hasRunningWorkflow && <span className="badge wf-status-running">编排运行中</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            className="ghost"
            disabled={templatesLoading}
            title="重新扫描 %APPDATA%\\patchbay\\workflows\\*.json 自定义模板"
            onClick={() => void loadTemplates(true)}
          >
            {templatesLoading ? '刷新中...' : '↻ 刷新模板'}
          </button>
          {onClose && (
            <button className="ghost" title="收起编排画布" onClick={onClose}>
              收起 ▲
            </button>
          )}
        </div>
      </div>

      {/* Template Picker & Launch Form */}
      <div className="wf-launcher">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <label style={{ fontSize: 12, color: 'var(--text-1)' }}>编排模板：</label>
          <select
            value={selectedTemplate?.id ?? ''}
            onChange={(e) => setSelectedTemplateId(e.target.value)}
            style={{ flex: 1, minWidth: 220 }}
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
              <div style={{ fontSize: 12, color: 'var(--text-1)', marginBottom: 6 }}>
                {selectedTemplate.description}
              </div>
            )}
            <div className="wf-preview-flow">
              {previewLanes.map((lane, laneIdx) => (
                <React.Fragment key={laneIdx}>
                  {laneIdx > 0 && <span className="wf-flow-arrow">→</span>}
                  <div className={lane.length > 1 ? 'wf-preview-parallel' : 'wf-preview-serial'}>
                    {lane.map((step) => (
                      <span key={step.id} className="wf-preview-chip" title={step.id}>
                        <span className={`badge ${step.engine}`}>{step.engine.toUpperCase()}</span>
                        <span>{step.name}</span>
                        <span
                          className={`badge ${step.mode === 'read-only' ? 'wf-mode-readonly' : ''}`}
                        >
                          {modeLabel(step.mode)}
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

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <textarea
            rows={2}
            placeholder="输入本次跨 Agent 编排的任务需求（将注入模板的 {{task}}）... Ctrl+Enter 启动"
            value={taskPrompt}
            onChange={(e) => setTaskPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault()
                void handleStart()
              }
            }}
            style={{ width: '100%', resize: 'vertical' }}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--text-2)' }}>
              {draftPrompt && draftPrompt.trim() && (
                <button
                  className="ghost"
                  style={{ fontSize: 11 }}
                  onClick={() => setTaskPrompt(draftPrompt.trim())}
                >
                  ↙ 填入主输入框内容
                </button>
              )}
              <span>交接产物隔离落盘至私有 sessions/handoff/</span>
            </div>
            <button
              className="primary"
              disabled={!selectedTemplate || !taskPrompt.trim() || isBusy}
              onClick={() => void handleStart()}
            >
              {isStarting ? '启动中...' : hasRunningWorkflow ? '编排运行中' : '▶ 运行编排'}
            </button>
          </div>
        </div>

        {actionError && (
          <div className="wf-error-banner">
            <span>{actionError}</span>
            <button className="ghost" onClick={() => clearSessionError(sessionId)}>
              ×
            </button>
          </div>
        )}
      </div>

      {/* Active / Historical Run Canvas */}
      {activeRun && runSummary && (
        <div className="wf-canvas-body">
          <div className="wf-run-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
              {runs.length > 1 ? (
                <select
                  value={activeRun.runId}
                  onChange={(e) => selectRun(sessionId, e.target.value)}
                  style={{ maxWidth: 260 }}
                >
                  {runs.map((r) => (
                    <option key={r.runId} value={r.runId}>
                      {r.templateName} · {new Date(r.startedAt).toLocaleTimeString('zh-CN', { hour12: false })} [{runStatusLabel(r.status)}]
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
                className="danger"
                onClick={() => void abortWorkflow(sessionId, activeRun.runId)}
              >
                ■ 中止编排
              </button>
            )}
          </div>

          <div
            style={{
              fontSize: 12,
              color: 'var(--text-1)',
              padding: '4px 8px',
              background: 'var(--bg-0)',
              borderRadius: 5,
              border: '1px solid var(--border)'
            }}
            title={activeRun.taskPrompt}
          >
            <span style={{ color: 'var(--text-2)' }}>任务：</span>
            {activeRun.taskPrompt}
          </div>

          {activeRun.error && (
            <div className="wf-error-banner">
              <span>{activeRun.error}</span>
            </div>
          )}

          {/* Pipeline Step Lanes */}
          <div className="wf-lanes">
            {runLanes.map((lane, laneIdx) => {
              const isParallel = lane.length > 1
              return (
                <React.Fragment key={laneIdx}>
                  {laneIdx > 0 && <div className="wf-lane-connector">↓</div>}
                  <div className={isParallel ? 'wf-parallel-lane' : 'wf-serial-lane'}>
                    {isParallel && (
                      <div className="wf-parallel-label">
                        ∥ 并行执行组：{lane[0].parallelGroup}
                      </div>
                    )}
                    <div className={isParallel ? 'wf-parallel-grid' : ''}>
                      {lane.map((step) => {
                        const blockedUpstream = activeRun.steps.slice(0, activeRun.steps.indexOf(step))
                          .find(s => !s.continueOnError && s.status !== 'completed')
                        const canRetry =
                          activeRun.status !== 'running' &&
                          !hasRunningWorkflow &&
                          !isChatSending &&
                          step.status !== 'running'

                        return (
                          <div
                            key={step.stepId}
                            className={`wf-step-card wf-step-${step.status}`}
                          >
                            <div className="wf-step-top">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span className={`badge wf-status-${step.status}`}>
                                  {stepStatusLabel(step.status)}
                                </span>
                                <strong>{step.name}</strong>
                                <span className={`badge ${step.engine}`}>
                                  {step.engine.toUpperCase()}
                                </span>
                                {step.executor === 'codex-exec' && (
                                  <span className="badge">codex exec</span>
                                )}
                                <span
                                  className={`badge ${step.mode === 'read-only' ? 'wf-mode-readonly' : ''}`}
                                >
                                  {modeLabel(step.mode)}
                                </span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--text-2)' }}>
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
                                  <div key={idx}>⚠ {w}</div>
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
                                  onClick={() =>
                                    void openHandoffDrawer(sessionId, step.outputFileName!)
                                  }
                                >
                                  📄 查看交接 ({step.outputFileName})
                                </button>
                              )}
                              {canRetry && (
                                <button
                                  className="ghost"
                                  disabled={Boolean(blockedUpstream)}
                                  title={blockedUpstream ? `请先重试上游步骤 ${blockedUpstream.name}` : "保留上游已完成输出，从此步骤重新执行"}
                                  onClick={() =>
                                    void retryWorkflowStep(
                                      sessionId,
                                      activeRun.runId,
                                      step.stepId
                                    )
                                  }
                                >
                                  ↻ 重试此步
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
          <span style={{ fontSize: 11, color: 'var(--text-2)', flexShrink: 0 }}>
            交接文档 ({handoffs.length})：
          </span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {handoffs.map((h) => (
              <button
                key={h.fileName}
                className="wf-handoff-pill"
                title={`${h.filePath} (${formatBytes(h.size)})`}
                onClick={() => void openHandoffDrawer(sessionId, h.fileName)}
              >
                📄 {h.fileName}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Handoff Markdown Preview Drawer */}
      {drawerOpen && (
        <div className="wf-drawer-backdrop" onClick={() => closeHandoffDrawer()}>
          <aside className="wf-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="panel-header">
              <div style={{ minWidth: 0 }}>
                <strong className="ellipsis" style={{ display: 'block' }}>
                  📄 {drawerHandoff?.fileName ?? '交接文档预览'}
                </strong>
                {drawerHandoff && (
                  <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                    {formatBytes(drawerHandoff.size)} · 更新于{' '}
                    {new Date(drawerHandoff.updatedAt).toLocaleString('zh-CN', { hour12: false })}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                {drawerHandoff && (
                  <button onClick={() => void handleCopyHandoff()}>
                    {copiedNotice ? '✓ 已复制' : '复制原文'}
                  </button>
                )}
                <button onClick={() => closeHandoffDrawer()}>关闭</button>
              </div>
            </div>

            {drawerHandoff && (
              <div
                style={{
                  padding: '5px 12px',
                  fontSize: 11,
                  color: 'var(--text-2)',
                  background: 'var(--bg-0)',
                  borderBottom: '1px solid var(--border)',
                  fontFamily: 'var(--mono)',
                  wordBreak: 'break-all'
                }}
              >
                {drawerHandoff.filePath}
              </div>
            )}

            <div
              className="scroll-area"
              style={{ padding: 14 }}
              onClick={onMarkdownLinkClick}
              onContextMenu={onMarkdownContextMenu}
            >
              {drawerLoading && <div style={{ color: 'var(--text-2)' }}>正在读取交接文档...</div>}
              {drawerError && <div className="wf-error-banner">{drawerError}</div>}
              {drawerHandoff && !drawerLoading && (
                <div
                  className="md-body"
                  dangerouslySetInnerHTML={{
                    __html: renderSafeMarkdownHtml(drawerHandoff.content)
                  }}
                />
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}
