import { useSessionComposer } from '../hooks/useSessionComposer'
import { handleMarkdownLink } from '../hooks/markdownLink'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { UnifiedMode } from '@shared/events'
import type { RemoteEffectivePolicy } from '@shared/gateway'
import type { ChatMessage, PendingApproval } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import { getAllowedMobileModes } from './weakNetworkHelpers'

interface MobileChatTabProps {
  policy: RemoteEffectivePolicy | null
  readOnlyDegraded: boolean
  onBackToBoard: () => void
  onOpenChanges: () => void
}

const MODE_LABEL: Record<UnifiedMode, string> = {
  'read-only': '只读',
  'approve-edits': '审批',
  auto: '自动'
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function formatPayloadPreview(payload: unknown): string {
  if (payload == null) return ''
  try {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    return raw.length > 1500 ? `${raw.slice(0, 1500)}\n…（移动端已截断）` : raw
  } catch {
    return String(payload)
  }
}

const MobileMessageCard: React.FC<{ msg: ChatMessage }> = ({ msg }) => {
  const html = useMemo(() => renderSafeMarkdownHtml(msg.content || ''), [msg.content])

  if (msg.role === 'checkpoint') {
    return (
      <div className="mobile-msg-card checkpoint">
        <div className="mobile-msg-meta">
          <span className="badge">Checkpoint</span>
          <span>{msg.checkpoint?.triggerReason ?? '上下文压缩快照'}</span>
        </div>
        <details>
          <summary>查看压缩摘要</summary>
          <div className="md-body" dangerouslySetInnerHTML={{ __html: html }} />
        </details>
      </div>
    )
  }

  return (
    <div className={`mobile-msg-card ${msg.role}`}>
      <div className="mobile-msg-meta">
        <strong>
          {msg.role === 'user' ? '我' : msg.role === 'assistant' ? 'Agent' : '系统'}
        </strong>
        <span>{new Date(msg.createdAt).toLocaleTimeString()}</span>
      </div>
      {msg.thinking && (
        <details className="mobile-collapsible">
          <summary>思考过程（{msg.thinking.length} 字）</summary>
          <pre className="mobile-pre">{msg.thinking}</pre>
        </details>
      )}
      {msg.toolCalls && msg.toolCalls.length > 0 && (
        <details className="mobile-collapsible">
          <summary>工具调用（{msg.toolCalls.length} 项）</summary>
          <div className="mobile-tool-list">
            {msg.toolCalls.map((tool) => (
              <div key={tool.callId} className="mobile-tool-row">
                <span className="badge">{tool.status}</span>
                <code>{tool.name}</code>
                {tool.argsPreview && (
                  <span className="ellipsis" style={{ color: 'var(--text-2)', fontSize: 11 }}>
                    {tool.argsPreview}
                  </span>
                )}
              </div>
            ))}
          </div>
        </details>
      )}
      {msg.content && <div className="md-body" dangerouslySetInnerHTML={{ __html: html }} />}
      {msg.warnings && msg.warnings.length > 0 && (
        <div className="mobile-warn-list">
          {msg.warnings.map((w, idx) => (
            <div key={idx} className="mobile-warn-item">
              ⚠ {w}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const MobileChatTab: React.FC<MobileChatTabProps> = ({
  policy,
  readOnlyDegraded,
  onBackToBoard,
  onOpenChanges
}) => {
  const { projects, sessions, activeSessionId } = useWorkspaceStore()
  const {
    messagesBySession,
    streamingBySession,
    usageSummaryBySession,
    liveUsageBySession,
    approvalsBySession,
    sendingBySession,
    resumingBySession,
    errorBySession,
    recoverableErrorBySession,
    loadSession,
    sendPrompt,
    setMode,
    respondApproval,
    abortTurn,
    resumeSession
  } = useChatStore()

  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const { draft, setDraft, attachments, setAttachments, handlePaste } = useSessionComposer(activeSessionId, setLocalError)
  const [linkLocation, setLinkLocation] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )
  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeSession?.projectId) ?? null,
    [projects, activeSession]
  )
  const allowedModes = useMemo(() => getAllowedMobileModes(policy), [policy])

  useEffect(() => {
    if (!activeSessionId) return
    setLocalError(null)
    setLinkLocation(null)
    void loadSession(activeSessionId).catch((err) => {
      setLocalError(err instanceof Error ? err.message : String(err))
    })
  }, [activeSessionId, loadSession])

  const messages = activeSessionId ? messagesBySession[activeSessionId] ?? [] : []
  const streaming = activeSessionId ? streamingBySession[activeSessionId] : undefined
  const approvals: PendingApproval[] = activeSessionId
    ? approvalsBySession[activeSessionId] ?? []
    : []
  const isSending = activeSessionId
    ? Boolean(sendingBySession[activeSessionId] || activeSession?.status === 'running')
    : false
  const isResuming = activeSessionId ? Boolean(resumingBySession[activeSessionId]) : false
  const sessionError = activeSessionId ? errorBySession[activeSessionId] : null
  const recoverableError = activeSessionId ? recoverableErrorBySession[activeSessionId] : null
  const usageSummary = activeSessionId ? usageSummaryBySession[activeSessionId] : undefined
  const liveUsage = activeSessionId ? liveUsageBySession[activeSessionId] : undefined

  const contextUsed = liveUsage?.contextUsed ?? usageSummary?.latestContextUsed ?? null
  const contextWindow = liveUsage?.contextWindow ?? usageSummary?.latestContextWindow ?? null
  const contextPct =
    contextUsed != null && contextWindow && contextWindow > 0
      ? Math.min(100, Math.round((contextUsed / contextWindow) * 100))
      : null

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages.length, streaming?.text.length, approvals.length])

  if (!activeSession) {
    return (
      <div className="mobile-tab-page">
        <div className="mobile-empty-card">
          <div style={{ marginBottom: 10 }}>尚未选择会话。</div>
          <button type="button" className="primary" onClick={onBackToBoard}>
            返回看板选择会话
          </button>
        </div>
      </div>
    )
  }

  const handleModeChange = async (nextMode: UnifiedMode) => {
    setLocalError(null)
    if (!allowedModes.includes(nextMode)) {
      setLocalError('主机远端策略已禁止切换至自动执行模式（auto）。')
      return
    }
    try {
      await setMode(activeSession.id, nextMode)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleApproval = async (approval: PendingApproval, decision: 'allow' | 'deny') => {
    setApprovalBusyId(approval.requestId)
    setLocalError(null)
    try {
      await respondApproval(activeSession.id, approval.requestId, decision)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    } finally {
      setApprovalBusyId(null)
    }
  }

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const submittedRaw = draft
    const text = submittedRaw.trim()
    if (!text || isSending || readOnlyDegraded) return
    setLocalError(null)
    const effectiveMode = allowedModes.includes(activeSession.mode)
      ? activeSession.mode
      : 'approve-edits'
    const currentAttachments = [...attachments]
    const submittedIds = new Set(currentAttachments.map((a) => a.id))
    const ok = await sendPrompt({
      sessionId: activeSession.id,
      text,
      attachments: currentAttachments.length ? currentAttachments : undefined,
      mode: effectiveMode
    })
    if (ok) {
      setDraft((prev) => (prev === submittedRaw ? '' : prev))
      setAttachments((prev) => prev.filter((a) => !submittedIds.has(a.id)))
    }
  }

  const streamingHtml = streaming?.text ? renderSafeMarkdownHtml(streaming.text) : ''

  return (
    <div className="mobile-chat-layout" onClick={event => {
      if (!(event.target as Element).closest('.md-body a')) return
      void handleMarkdownLink(event, activeProject?.id, (rel, range) => {
        setLinkLocation(`${activeProject?.name} / ${rel}${range.startLine ? ':' + range.startLine : ''}`)
      }).catch(err => setLocalError(String(err)))
    }}>
      {linkLocation && <div role="status">{linkLocation}</div>}
      {/* Compact Session Header */}
      <div className="mobile-chat-header">
        <div className="mobile-chat-header-top">
          <button type="button" className="ghost" onClick={onBackToBoard}>
            ← 看板
          </button>
          <span className="project-badge">[{activeProject?.name ?? '项目'}]</span>
          <span className={`badge ${activeSession.engine}`}>
            {activeSession.engine === 'agy' ? 'AGY' : 'CDX'}
          </span>
          <span className="ellipsis mobile-chat-title">{activeSession.title}</span>
          <button type="button" className="ghost" onClick={onOpenChanges}>
            改动
          </button>
        </div>

        <div className="mobile-chat-header-sub">
          <div className="mobile-mode-segmented" role="group" aria-label="权限模式">
            {(['read-only', 'approve-edits', 'auto'] as UnifiedMode[]).map((m) => {
              const disallowed = !allowedModes.includes(m)
              const active = activeSession.mode === m
              return (
                <button
                  key={m}
                  type="button"
                  className={active ? 'active' : ''}
                  disabled={disallowed || readOnlyDegraded}
                  title={disallowed ? '主机策略禁用远端 auto 模式' : MODE_LABEL[m]}
                  onClick={() => void handleModeChange(m)}
                >
                  {m === 'read-only' ? '🔒 ' : m === 'approve-edits' ? '✋ ' : '⚡ '}
                  {MODE_LABEL[m]}
                </button>
              )
            })}
          </div>
          {contextPct !== null && (
            <span className="badge" title={`Context: ${contextUsed} / ${contextWindow}`}>
              Ctx {formatCompactTokens(contextUsed ?? 0)}/{formatCompactTokens(contextWindow ?? 0)} ({contextPct}%)
            </span>
          )}
        </div>
      </div>

      {/* Scrollable Stream + Approvals */}
      <div className="mobile-chat-stream">
        {/* Pending Approvals pinned prominently inside stream */}
        {approvals.map((approval) => {
          const busy = approvalBusyId === approval.requestId
          const isReadOnlyLocked = activeSession.mode === 'read-only'
          return (
            <div key={approval.requestId} className="mobile-approval-card">
              <div className="mobile-approval-head">
                <span className="mobile-approval-pill">待审批 · {approval.kind}</span>
                <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                  {new Date(approval.createdAt).toLocaleTimeString()}
                </span>
              </div>
              <div className="mobile-approval-summary">{approval.summary}</div>
              {approval.rawPayload != null && (
                <details className="mobile-collapsible">
                  <summary>查看请求详情</summary>
                  <pre className="mobile-pre">{formatPayloadPreview(approval.rawPayload)}</pre>
                </details>
              )}
              {isReadOnlyLocked && (
                <div className="mobile-muted-hint">
                  当前处于只读模式锁，禁止放行写入/命令操作。
                </div>
              )}
              <div className="mobile-approval-actions">
                <button
                  type="button"
                  className="danger"
                  disabled={busy || readOnlyDegraded}
                  onClick={() => void handleApproval(approval, 'deny')}
                >
                  {busy ? '处理中…' : '拒绝'}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={busy || readOnlyDegraded || isReadOnlyLocked}
                  onClick={() => void handleApproval(approval, 'allow')}
                >
                  {busy ? '处理中…' : '放行审批'}
                </button>
              </div>
            </div>
          )
        })}

        {recoverableError && (
          <div className="mobile-error-banner">
            <div>
              <strong>会话进程中断：</strong>
              {recoverableError.message}
            </div>
            <button
              type="button"
              className="primary"
              style={{ marginTop: 8 }}
              disabled={isResuming || readOnlyDegraded}
              onClick={() => void resumeSession(activeSession.id)}
            >
              {isResuming ? '恢复中…' : '一键 Resume 恢复会话'}
            </button>
          </div>
        )}

        {(localError || (sessionError && !recoverableError)) && (
          <div className="mobile-error-banner">{localError ?? sessionError}</div>
        )}

        {messages.length === 0 && !streaming && (
          <div className="mobile-empty-card">暂无对话消息，在下方输入快捷追问开始交互。</div>
        )}

        {messages.map((msg) => (
          <MobileMessageCard key={msg.id} msg={msg} />
        ))}

        {streaming && (
          <div className="mobile-msg-card assistant streaming">
            <div className="mobile-msg-meta">
              <strong>Agent（生成中…）</strong>
            </div>
            {streaming.thinking && (
              <details className="mobile-collapsible">
                <summary>实时思考（{streaming.thinking.length} 字）</summary>
                <pre className="mobile-pre">{streaming.thinking}</pre>
              </details>
            )}
            {streaming.toolCalls.length > 0 && (
              <div className="mobile-tool-list">
                {streaming.toolCalls.map((tool) => (
                  <div key={tool.callId} className="mobile-tool-row">
                    <span className="badge">{tool.status}</span>
                    <code>{tool.name}</code>
                  </div>
                ))}
              </div>
            )}
            {streamingHtml ? (
              <div className="md-body" dangerouslySetInnerHTML={{ __html: streamingHtml }} />
            ) : (
              <div style={{ color: 'var(--text-2)' }}>等待 Agent 输出…</div>
            )}
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Quick Follow-Up Composer */}
      <form className="mobile-composer" onSubmit={(e) => void handleSend(e)}>
        {attachments.map(a => <button type="button" key={a.id} onClick={() => setAttachments(prev => prev.filter(f => f.id !== a.id))}>{a.fileName} ×</button>)}
        <textarea
          rows={2}
          onPaste={handlePaste}
          value={draft}
          disabled={readOnlyDegraded}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              void handleSend()
            }
          }}
          placeholder={
            readOnlyDegraded
              ? '当前处于弱网/离线只读降级态，恢复连接后可继续追问…'
              : '输入快捷追问或审阅意见…'
          }
        />
        {isSending ? (
          <button
            type="button"
            className="danger mobile-send-btn"
            disabled={readOnlyDegraded}
            onClick={() => void abortTurn(activeSession.id)}
          >
            停止
          </button>
        ) : (
          <button
            type="submit"
            className="primary mobile-send-btn"
            disabled={!draft.trim() || readOnlyDegraded}
          >
            发送
          </button>
        )}
      </form>
    </div>
  )
}
