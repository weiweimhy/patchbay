import React, { useCallback, useEffect, useState } from 'react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type {
  EngineSwitchPreview,
  Session,
  SwitchSessionEngineResult
} from '@shared/types'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { transport } from '../transport/ElectronIpcTransport'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'

interface SwitchEngineModalProps {
  open: boolean
  session: Session
  onClose: () => void
  onSwitched: (
    result: SwitchSessionEngineResult,
    opts: { initialPrompt: string; autoSend: boolean }
  ) => void | Promise<void>
  onMarkdownLinkClick: (e: React.MouseEvent<HTMLDivElement>) => void
  onMarkdownContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void
}

function engineDisplayName(engine: EngineId): string {
  return engine === 'agy' ? 'Antigravity (AGY ACP)' : 'Codex (App-Server)'
}

function engineShortLabel(engine: EngineId): string {
  return engine === 'agy' ? 'AGY' : 'Codex'
}

export const SwitchEngineModal: React.FC<SwitchEngineModalProps> = ({
  open,
  session,
  onClose,
  onSwitched,
  onMarkdownLinkClick,
  onMarkdownContextMenu
}) => {
  const targetEngine: EngineId = session.engine === 'agy' ? 'codex' : 'agy'
  const caps = useRemoteCapabilities()

  const [preview, setPreview] = useState<EngineSwitchPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [title, setTitle] = useState('')
  const [mode, setMode] = useState<UnifiedMode>(session.mode)
  const [model, setModel] = useState('')
  const [handoffMarkdown, setHandoffMarkdown] = useState('')
  const [initialPrompt, setInitialPrompt] = useState('')
  const [autoSend, setAutoSend] = useState(false)
  const [activeTab, setActiveTab] = useState<'edit' | 'preview'>('edit')

  const loadPreview = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await transport.prepareEngineSwitchHandoff(session.id, targetEngine)
      setPreview(res)
      setTitle(res.suggestedTitle)
      setHandoffMarkdown(res.handoffMarkdown)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [session.id, targetEngine])

  useEffect(() => {
    if (!open) return
    setMode(!caps.canUseAutoMode && session.mode === 'auto' ? 'approve-edits' : session.mode)
    setModel('')
    setInitialPrompt('')
    setAutoSend(false)
    setActiveTab('edit')
    void loadPreview()
  }, [open, session.mode, caps.canUseAutoMode, loadPreview])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, onClose])

  if (!open) return null

  const handleConfirm = async () => {
    if (!handoffMarkdown.trim()) {
      setError('交接包正文不能为空')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = await transport.switchSessionEngine({
        sourceSessionId: session.id,
        targetEngine,
        title: title.trim() || preview?.suggestedTitle,
        model: model.trim() || null,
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
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div className="modal-card switch-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>切换引擎继续</strong>
            <span className={`badge ${session.engine}`}>{engineShortLabel(session.engine)}</span>
            <span style={{ color: 'var(--text-2)' }}>→</span>
            <span className={`badge ${targetEngine}`}>{engineShortLabel(targetEngine)}</span>
          </div>
          <button disabled={submitting} onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          {/* Mandatory KV Cache Non-Interoperability Confirmation Notice */}
          <div className="switch-warning-box">
            <strong>⚠ 二次确认：不同引擎之间 KV Cache 不互通</strong>
            <div style={{ marginTop: 4, lineHeight: 1.55 }}>
              当前会话已锁定为 <code>{engineDisplayName(session.engine)}</code>，无法直接改写引擎或热迁移底层上下文。
              确认后 Patchbay 将在 <code>{engineDisplayName(targetEngine)}</code> 下新建一条关联续接会话：
              原会话历史、Diff Baseline 与 Token 账单完全独立保留；下方交接包将隔离落盘至新会话私有{' '}
              <code>handoff/</code> 目录，并在新会话首轮发送指令时自动注入。
            </div>
          </div>

          {error && (
            <div className="wf-error-banner">
              <span>{error}</span>
              <button className="ghost" onClick={() => setError(null)}>
                ×
              </button>
            </div>
          )}

          {/* Context Snapshot Meta */}
          <div className="switch-meta-strip">
            <span className="badge">
              未决 Diff：{preview ? `${preview.pendingDiffFiles.length} 个文件` : '加载中...'}
            </span>
            <span className="badge" title={preview?.vcsSummary}>
              VCS：{preview?.vcsSummary ?? '读取中...'}
            </span>
            {preview?.defaultFileName && (
              <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                {preview.defaultFileName}
              </span>
            )}
          </div>

          {/* Target Session Config */}
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 8 }}>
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
                value={!caps.canUseAutoMode && mode === 'auto' ? 'approve-edits' : mode}
                onChange={(e) => setMode(e.target.value as UnifiedMode)}
                disabled={loading || submitting}
              >
                <option value="read-only">🔒 只读</option>
                <option value="approve-edits">✋ 审批</option>
                <option value="auto" disabled={!caps.canUseAutoMode}>
                  {caps.canUseAutoMode ? '⚡ 自动' : '⚡ 自动（远端策略禁用）'}
                </option>
              </select>
            </label>
            <label className="switch-field">
              <span>目标模型（可选）</span>
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="留空用 CLI 默认"
                disabled={loading || submitting}
              />
            </label>
          </div>

          {/* Handoff Package Editor / Preview */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>交接包内容（可微调）</span>
                <button
                  className={activeTab === 'edit' ? 'primary' : ''}
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  onClick={() => setActiveTab('edit')}
                >
                  编辑 Markdown
                </button>
                <button
                  className={activeTab === 'preview' ? 'primary' : ''}
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  onClick={() => setActiveTab('preview')}
                >
                  预览
                </button>
              </div>
              <button
                disabled={loading || submitting}
                onClick={() => void loadPreview()}
                style={{ fontSize: 11 }}
              >
                {loading ? '生成中...' : '重新生成摘要'}
              </button>
            </div>

            {activeTab === 'edit' ? (
              <textarea
                rows={11}
                value={handoffMarkdown}
                onChange={(e) => setHandoffMarkdown(e.target.value)}
                disabled={loading || submitting}
                placeholder={loading ? '正在汇总近期对话、未决 Diff 与 VCS 摘要...' : '输入交接上下文...'}
                style={{
                  width: '100%',
                  fontFamily: 'var(--mono)',
                  fontSize: 12,
                  lineHeight: 1.5,
                  resize: 'vertical'
                }}
              />
            ) : (
              <div
                className="md-body switch-md-preview"
                onClick={onMarkdownLinkClick}
                onContextMenu={onMarkdownContextMenu}
                dangerouslySetInnerHTML={{
                  __html: renderSafeMarkdownHtml(handoffMarkdown || '_交接包为空_')
                }}
              />
            )}
          </div>

          {/* Optional Initial Continuation Prompt */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label className="switch-field">
              <span>首轮续接指令（可选）</span>
              <textarea
                rows={2}
                value={initialPrompt}
                onChange={(e) => setInitialPrompt(e.target.value)}
                disabled={loading || submitting}
                placeholder="例如：请基于交接上下文继续补齐单测并检查边界条件（留空则进入新会话后手动输入）"
                style={{ width: '100%', resize: 'vertical' }}
              />
            </label>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                color: 'var(--text-1)'
              }}
            >
              <input
                type="checkbox"
                checked={autoSend}
                onChange={(e) => setAutoSend(e.target.checked)}
                disabled={loading || submitting}
              />
              创建新会话后立即自动发送首轮续接指令（自动附带本交接包上下文）
            </label>
          </div>
        </div>

        <div
          style={{
            padding: '10px 16px',
            borderTop: '1px solid var(--border)',
            background: 'var(--bg-0)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8
          }}
        >
          <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
            原会话将保持只读独立，可随时通过顶栏溯源链接双向跳转。
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button
              className="primary"
              disabled={loading || submitting || !handoffMarkdown.trim()}
              onClick={() => void handleConfirm()}
            >
              {submitting
                ? '正在创建续接会话...'
                : `确认切换并创建 ${engineShortLabel(targetEngine)} 续接会话`}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
