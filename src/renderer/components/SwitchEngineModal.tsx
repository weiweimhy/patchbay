import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/09-home-approvals-workflow.css'
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Eye,
  FileDiff,
  FileText,
  GitBranch,
  Loader2,
  Pencil,
  RefreshCw,
  Sparkles,
  X
} from 'lucide-react'
import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import type {
  EngineSwitchPreview,
  Session,
  SwitchSessionEngineResult
} from '@shared/types'
import { pushToast } from '../stores/toastStore'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  DEFAULT_SWITCH_CONTINUATION_PROMPT,
  resolveSwitchModelModeAfterInput,
  type SwitchModelMode
} from '../utils/composerHelpers'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import { ModalShell } from './ModalShell'

const CUSTOM_MODEL_SENTINEL = '__custom__'

export interface SwitchEngineModalProps {
  open: boolean
  session: Session
  targetEngineModels?: ModelOption[]
  targetEngineModelsByEngine?: Partial<Record<EngineId, ModelOption[]>>
  onClose: () => void
  onSwitched: (
    result: SwitchSessionEngineResult,
    opts: { initialPrompt: string; autoSend: boolean }
  ) => void | Promise<void>
  onMarkdownLinkClick: (e: React.MouseEvent<HTMLDivElement>) => void
  onMarkdownContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void
}

function engineDisplayName(engine: EngineId): string {
  switch (engine) {
    case 'agy':
      return 'Antigravity (AGY ACP)'
    case 'codex':
      return 'Codex (App-Server)'
    case 'workbuddy':
      return 'WorkBuddy (CodeBuddy ACP)'
  }
}

function engineShortLabel(engine: EngineId): string {
  switch (engine) {
    case 'agy':
      return 'AGY'
    case 'codex':
      return 'Codex'
    case 'workbuddy':
      return 'WorkBuddy'
  }
}

export const SwitchEngineModal: React.FC<SwitchEngineModalProps> = ({
  open,
  session,
  targetEngineModels = [],
  targetEngineModelsByEngine,
  onClose,
  onSwitched,
  onMarkdownLinkClick,
  onMarkdownContextMenu
}) => {
  const candidateTargets = useMemo<EngineId[]>(
    () => (['agy', 'codex', 'workbuddy'] as const).filter((e) => e !== session.engine),
    [session.engine]
  )
  const [targetEngine, setTargetEngine] = useState<EngineId>(candidateTargets[0] ?? 'codex')
  useEffect(() => {
    if (!candidateTargets.includes(targetEngine)) {
      setTargetEngine(candidateTargets[0] ?? 'codex')
    }
  }, [candidateTargets, targetEngine])
  const caps = useRemoteCapabilities()

  const [preview, setPreview] = useState<EngineSwitchPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [title, setTitle] = useState('')
  const [mode, setMode] = useState<UnifiedMode>(session.mode)
  const [modelMode, setModelMode] = useState<SwitchModelMode>('default')
  const [model, setModel] = useState('')
  const [handoffMarkdown, setHandoffMarkdown] = useState('')
  const [initialPrompt, setInitialPrompt] = useState('')
  const [autoSend, setAutoSend] = useState(false)
  const [activeTab, setActiveTab] = useState<'edit' | 'preview'>('edit')
  const [diffFilesOpen, setDiffFilesOpen] = useState(false)

  const previewReqIdRef = useRef(0)
  const prevOpenSessionRef = useRef<{
    open: boolean
    sessionId: string | null
    targetEngine: EngineId | null
  }>({
    open: false,
    sessionId: null,
    targetEngine: null
  })
  const closingConfirmRef = useRef(false)
  const regeneratingRef = useRef(false)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)
  const openRef = useRef(open)
  const sessionIdRef = useRef(session.id)
  const promptComposingRef = useRef(false)
  const sessionModeRef = useRef(session.mode)
  const canUseAutoModeRef = useRef(caps.canUseAutoMode)
  const canUseTurboModeRef = useRef(caps.canUseTurboMode)
  openRef.current = open
  sessionIdRef.current = session.id
  sessionModeRef.current = session.mode
  canUseAutoModeRef.current = caps.canUseAutoMode
  canUseTurboModeRef.current = caps.canUseTurboMode

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const activeTargetModels = useMemo(
    () => targetEngineModelsByEngine?.[targetEngine] ?? targetEngineModels,
    [targetEngineModelsByEngine, targetEngine, targetEngineModels]
  )

  const dedupedModels = useMemo(() => {
    const seen = new Set<string>()
    const list: ModelOption[] = []
    for (const m of activeTargetModels) {
      if (m.id && !seen.has(m.id)) {
        seen.add(m.id)
        list.push(m)
      }
    }
    return list
  }, [activeTargetModels])

  const isHandoffDirty = Boolean(preview && handoffMarkdown !== preview.handoffMarkdown)

  const loadPreview = useCallback(async () => {
    const reqId = ++previewReqIdRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await transport.prepareEngineSwitchHandoff(session.id, targetEngine)
      if (reqId !== previewReqIdRef.current) return
      setPreview(res)
      setTitle(res.suggestedTitle)
      setHandoffMarkdown(res.handoffMarkdown)
      setDiffFilesOpen(false)
    } catch (err) {
      if (reqId !== previewReqIdRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (reqId === previewReqIdRef.current) {
        setLoading(false)
      }
    }
  }, [session.id, targetEngine])

  useEffect(() => {
    if (!open) {
      previewReqIdRef.current += 1
      prevOpenSessionRef.current = { open: false, sessionId: null, targetEngine: null }
      return
    }
    const prev = prevOpenSessionRef.current
    if (prev.open && prev.sessionId === session.id && prev.targetEngine === targetEngine) {
      return
    }
    prevOpenSessionRef.current = { open: true, sessionId: session.id, targetEngine }
    const initialMode: UnifiedMode =
      !canUseAutoModeRef.current &&
      (sessionModeRef.current === 'auto' || sessionModeRef.current === 'turbo')
        ? 'approve-edits'
        : !canUseTurboModeRef.current && sessionModeRef.current === 'turbo'
          ? 'auto'
          : sessionModeRef.current
    setPreview(null)
    setError(null)
    setTitle('')
    setHandoffMarkdown('')
    setMode(initialMode)
    setModelMode('default')
    setModel('')
    setInitialPrompt('')
    setAutoSend(false)
    setActiveTab('edit')
    setDiffFilesOpen(false)
    void loadPreview()
  }, [open, session.id, targetEngine, loadPreview])

  useEffect(() => {
    if (!open) return
    if (!caps.canUseAutoMode && (mode === 'auto' || mode === 'turbo')) {
      setMode('approve-edits')
    } else if (!caps.canUseTurboMode && mode === 'turbo') {
      setMode('auto')
    }
  }, [open, caps.canUseAutoMode, caps.canUseTurboMode, mode])

  const handleRequestClose = useCallback(async () => {
    if (submitting || closingConfirmRef.current) return
    if (isHandoffDirty) {
      closingConfirmRef.current = true
      try {
        const confirmed = await confirmAction({
          title: '放弃交接包修改？',
          message: '你已手动修改过交接包内容，关闭后修改将丢失，确认关闭吗？',
          confirmLabel: '放弃并关闭',
          cancelLabel: '继续编辑',
          tone: 'danger'
        })
        if (!confirmed) return
      } finally {
        closingConfirmRef.current = false
      }
    }
    onClose()
  }, [submitting, isHandoffDirty, onClose])

  const renderedPreviewHtml = useMemo(
    () =>
      activeTab === 'preview'
        ? renderSafeMarkdownHtml(handoffMarkdown || '_交接包为空_')
        : '',
    [activeTab, handoffMarkdown]
  )

  const handleRegenerate = async () => {
    if (loading || submitting || regeneratingRef.current || submittingRef.current) return
    const capturedSessionId = session.id
    regeneratingRef.current = true
    try {
      if (isHandoffDirty) {
        const confirmed = await confirmAction({
          title: '重新生成交接摘要',
          message: '你已手动修改过交接包内容，重新生成将覆盖当前编辑，是否继续？',
          confirmLabel: '覆盖并重新生成',
          cancelLabel: '保留当前编辑',
          tone: 'danger'
        })
        if (
          !confirmed ||
          !mountedRef.current ||
          !openRef.current ||
          sessionIdRef.current !== capturedSessionId
        ) {
          return
        }
      }
      await loadPreview()
    } finally {
      regeneratingRef.current = false
    }
  }

  const handleConfirm = async () => {
    if (loading || submitting || submittingRef.current) return
    if (!handoffMarkdown.trim()) {
      setError('交接包正文不能为空')
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const effectiveModel = modelMode === 'default' ? null : model.trim() || null
      const result = await transport.switchSessionEngine({
        sourceSessionId: session.id,
        targetEngine,
        title: title.trim() || preview?.suggestedTitle,
        model: effectiveModel,
        mode,
        handoffMarkdown,
        initialPrompt: initialPrompt.trim() || undefined,
        autoSend: false
      })
      await onSwitched(result, {
        initialPrompt: initialPrompt.trim(),
        autoSend
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (mountedRef.current && openRef.current) {
        setError(message)
      } else {
        pushToast({
          tone: 'error',
          message: `切换引擎后续处理失败：${message}`
        })
      }
    } finally {
      submittingRef.current = false
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  const pendingFiles = preview?.pendingDiffFiles ?? []
  const selectModelValue =
    modelMode === 'default'
      ? ''
      : modelMode === 'custom'
        ? CUSTOM_MODEL_SENTINEL
        : dedupedModels.some((m) => m.id === model)
          ? model
          : CUSTOM_MODEL_SENTINEL

  return (
    <ModalShell
      open={open}
      onClose={() => void handleRequestClose()}
      busy={submitting}
      ariaLabel="切换引擎继续"
      cardClassName="switch-modal-card"
    >
      <div className="panel-header switch-modal-header">
        <div className="switch-modal-title-row">
          <strong>切换引擎继续</strong>
          <span className={`badge ${session.engine}`}>{engineShortLabel(session.engine)}</span>
          <ArrowRight size={13} className="switch-modal-arrow" />
          <select
            aria-label="选择目标切换引擎"
            value={targetEngine}
            disabled={submitting || loading}
            style={{ fontSize: 12, padding: '2px 6px', height: 24 }}
            onChange={(e) => {
              setTargetEngine(e.target.value as EngineId)
              setModelMode('default')
              setModel('')
            }}
          >
            {candidateTargets.map((eng) => (
              <option key={eng} value={eng}>
                {engineShortLabel(eng)}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className="icon-btn"
          disabled={submitting}
          title="关闭 (Esc)"
          aria-label="关闭切换引擎弹窗"
          onClick={() => void handleRequestClose()}
        >
          <X size={14} />
        </button>
      </div>

      <div className="modal-body">
        {/* Mandatory KV Cache Non-Interoperability Confirmation Notice */}
        <div className="switch-warning-box">
          <div className="switch-warning-title">
            <AlertTriangle size={14} />
            <strong>二次确认：不同引擎之间 KV Cache 不互通</strong>
          </div>
          <div className="switch-warning-desc">
            当前会话已锁定为 <code>{engineDisplayName(session.engine)}</code>，无法直接改写引擎或热迁移底层上下文。
            确认后 Patchbay 将在 <code>{engineDisplayName(targetEngine)}</code> 下新建一条关联续接会话：
            原会话历史、Diff Baseline 与 Token 账单完全独立保留；下方交接包将隔离落盘至新会话私有{' '}
            <code>handoff/</code> 目录，并在新会话首轮发送指令时自动注入。
          </div>
        </div>

        {error && (
          <div className="wf-error-banner" role="alert">
            <span className="wf-inline-flex">
              <AlertTriangle size={13} />
              <span>{error}</span>
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              aria-label="关闭错误提示"
              onClick={() => setError(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {/* Context Snapshot Meta */}
        <div className="switch-meta-block">
          <div className="switch-meta-strip">
            {pendingFiles.length > 0 ? (
              <button
                type="button"
                className={`switch-diff-toggle${diffFilesOpen ? ' is-open' : ''}`}
                aria-expanded={diffFilesOpen}
                title={`未决 Diff 文件：\n${pendingFiles.join('\n')}`}
                onClick={() => setDiffFilesOpen((v) => !v)}
              >
                <FileDiff size={12} />
                <span>未决 Diff：{pendingFiles.length} 个文件</span>
                {diffFilesOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              </button>
            ) : (
              <span className="badge switch-meta-badge">
                <FileDiff size={11} />
                <span>未决 Diff：{preview ? '0 个文件' : '加载中…'}</span>
              </span>
            )}
            <span className="badge switch-meta-badge" title={preview?.vcsSummary}>
              <GitBranch size={11} />
              <span className="ellipsis">VCS：{preview?.vcsSummary ?? '读取中…'}</span>
            </span>
            {preview?.defaultFileName && (
              <span className="badge switch-meta-badge switch-meta-mono">
                <FileText size={11} />
                <span>{preview.defaultFileName}</span>
              </span>
            )}
          </div>

          {diffFilesOpen && pendingFiles.length > 0 && (
            <div className="switch-diff-files-panel">
              {pendingFiles.map((file) => (
                <div key={file} className="switch-diff-file-item" title={file}>
                  <FileText size={11} />
                  <span className="ellipsis">{file}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Target Session Config (responsive 3-column grid) */}
        <div className="switch-config-grid">
          <label className="switch-field">
            <span>新会话标题</span>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="续接会话标题"
              disabled={loading || submitting}
            />
          </label>
          <label className="switch-field">
            <span>权限模式</span>
            <select
              value={
                !caps.canUseAutoMode && (mode === 'auto' || mode === 'turbo')
                  ? 'approve-edits'
                  : !caps.canUseTurboMode && mode === 'turbo'
                    ? 'auto'
                    : mode
              }
              onChange={(e) => setMode(e.target.value as UnifiedMode)}
              disabled={loading || submitting}
            >
              <option value="read-only">只读模式（仅分析不写盘）</option>
              <option value="approve-edits">审批模式（改前弹窗确认）</option>
              <option value="auto" disabled={!caps.canUseAutoMode}>
                {caps.canUseAutoMode ? '自动模式（工作区内自动执行）' : '自动模式（远端策略禁用）'}
              </option>
              <option value="turbo" disabled={!caps.canUseTurboMode}>
                {caps.canUseTurboMode
                  ? '完全权限（无沙箱跳过全部审批）'
                  : '完全权限（远端访问禁用）'}
              </option>
            </select>
          </label>
          <div className="switch-field">
            <label htmlFor={`switch-model-select-${session.id}`}>目标模型（可选）</label>
            <div className="switch-model-combo">
              <select
                id={`switch-model-select-${session.id}`}
                value={selectModelValue}
                disabled={loading || submitting}
                onChange={(e) => {
                  const val = e.target.value
                  if (val === '') {
                    setModelMode('default')
                    setModel('')
                  } else if (val === CUSTOM_MODEL_SENTINEL) {
                    setModelMode('custom')
                  } else {
                    setModelMode('preset')
                    setModel(val)
                  }
                }}
              >
                <option value="">跟随 {engineShortLabel(targetEngine)} CLI 默认</option>
                {dedupedModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                  </option>
                ))}
                <option value={CUSTOM_MODEL_SENTINEL}>自定义模型 ID…</option>
              </select>
              {(modelMode === 'custom' || dedupedModels.length === 0) && (
                <input
                  value={model}
                  onChange={(e) => {
                    const nextVal = e.target.value
                    setModel(nextVal)
                    setModelMode((cur) => resolveSwitchModelModeAfterInput(cur, nextVal))
                  }}
                  placeholder={`输入 ${engineShortLabel(targetEngine)} 模型 ID（留空用默认）`}
                  disabled={loading || submitting}
                />
              )}
            </div>
          </div>
        </div>

        {/* Handoff Package Editor / Preview */}
        <div className="switch-section">
          <div className="switch-section-header">
            <div className="switch-section-tabs">
              <span className="switch-section-title">交接包内容（可微调）</span>
              {isHandoffDirty && <span className="badge switch-dirty-badge">已手动修改</span>}
              <button
                type="button"
                className={`switch-tab-btn${activeTab === 'edit' ? ' primary' : ''}`}
                onClick={() => setActiveTab('edit')}
              >
                <Pencil size={11} />
                <span>编辑 Markdown</span>
              </button>
              <button
                type="button"
                className={`switch-tab-btn${activeTab === 'preview' ? ' primary' : ''}`}
                onClick={() => setActiveTab('preview')}
              >
                <Eye size={11} />
                <span>预览</span>
              </button>
            </div>
            <button
              type="button"
              className="switch-tab-btn"
              disabled={loading || submitting}
              onClick={() => void handleRegenerate()}
            >
              <RefreshCw size={11} className={loading ? 'spin' : undefined} />
              <span>{loading ? '生成中…' : '重新生成摘要'}</span>
            </button>
          </div>

          {activeTab === 'edit' ? (
            <textarea
              rows={7}
              className="switch-handoff-textarea"
              value={handoffMarkdown}
              onChange={(e) => setHandoffMarkdown(e.target.value)}
              disabled={loading || submitting}
              placeholder={loading ? '正在汇总近期对话、未决 Diff 与 VCS 摘要…' : '输入交接上下文…'}
            />
          ) : (
            <div
              className="md-body switch-md-preview"
              onClick={onMarkdownLinkClick}
              onContextMenu={onMarkdownContextMenu}
              dangerouslySetInnerHTML={{
                __html: renderedPreviewHtml
              }}
            />
          )}
        </div>

        {/* Optional Initial Continuation Prompt */}
        <div className="switch-section">
          <label className="switch-field">
            <span>首轮续接指令（可选）</span>
            <textarea
              rows={2}
              className="switch-prompt-textarea"
              value={initialPrompt}
              onChange={(e) => setInitialPrompt(e.target.value)}
              onCompositionStart={() => {
                promptComposingRef.current = true
              }}
              onCompositionEnd={() => {
                promptComposingRef.current = false
              }}
              onKeyDown={(e) => {
                if (promptComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return
                }
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault()
                  if (!loading && !submitting && handoffMarkdown.trim()) {
                    void handleConfirm()
                  }
                }
              }}
              disabled={loading || submitting}
              placeholder="例如：请基于交接上下文继续补齐单测并检查边界条件（留空则进入新会话后手动输入，Ctrl+Enter 确认切换）"
            />
          </label>
          <label className="switch-checkbox-row">
            <input
              type="checkbox"
              checked={autoSend}
              onChange={(e) => setAutoSend(e.target.checked)}
              disabled={loading || submitting}
            />
            <span>创建新会话后立即自动发送首轮续接指令（自动附带本交接包上下文）</span>
          </label>
          {autoSend && !initialPrompt.trim() && (
            <div className="switch-default-prompt-preview">
              <div className="switch-default-prompt-label">
                <Sparkles size={11} />
                <span>未填写自定义指令时将自动发送默认续接文案：</span>
              </div>
              <div className="switch-default-prompt-text">{DEFAULT_SWITCH_CONTINUATION_PROMPT}</div>
            </div>
          )}
        </div>
      </div>

      <div className="switch-modal-footer">
        <span className="switch-footer-hint">
          原会话将保持只读独立，可随时通过顶栏溯源链接双向跳转。
        </span>
        <div className="switch-footer-actions">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleRequestClose()}
          >
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={loading || submitting || !handoffMarkdown.trim()}
            onClick={() => void handleConfirm()}
          >
            {submitting && <Loader2 size={12} className="spin" />}
            <span>
              {submitting
                ? '正在创建续接会话…'
                : `确认切换并创建 ${engineShortLabel(targetEngine)} 续接会话`}
            </span>
          </button>
        </div>
      </div>
    </ModalShell>
  )
}
