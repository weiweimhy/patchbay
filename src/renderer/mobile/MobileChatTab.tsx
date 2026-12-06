import { useSessionComposer } from '../hooks/useSessionComposer'
import { handleMarkdownLink } from '../hooks/markdownLink'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ChevronLeft,
  FileDiff,
  ImagePlus,
  ShieldAlert,
  Terminal,
  X
} from 'lucide-react'
import type { UnifiedMode } from '@shared/events'
import type { RemoteEffectivePolicy } from '@shared/gateway'
import type { ChatMessage, PendingApproval } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import {
  MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES,
  MOBILE_CHAT_LOAD_MORE_STEP,
  extractApprovalHighlightPreview,
  getAllowedMobileModes,
  requiresTwoStepMobileApproval,
  sliceVisibleChatMessages
} from './weakNetworkHelpers'

interface MobileChatTabProps {
  policy?: RemoteEffectivePolicy | null
  readOnlyDegraded?: boolean
  onBackToBoard?: () => void
  onOpenChanges?: () => void
  onComposerFocusChange?: (focused: boolean) => void
}

const MODE_LABEL: Record<UnifiedMode, string> = {
  'read-only': '只读',
  'approve-edits': '审批',
  auto: '自动'
}

const APPROVAL_KIND_LABEL: Record<string, string> = {
  command: '高危命令执行',
  file: '文件写入改动',
  other: '操作审批'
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

const MobileMessageCard: React.FC<{ msg: ChatMessage }> = React.memo(({ msg }) => {
  const html = useMemo(() => renderSafeMarkdownHtml(msg.content || ''), [msg.content])

  if (msg.role === 'checkpoint') {
    return (
      <div className="mobile-msg-card checkpoint">
        <div className="mobile-msg-meta">
          <span className="badge">Checkpoint</span>
          <span>{msg.checkpoint?.triggerReason ?? '上下文压缩快照'}</span>
        </div>
        <details className="mobile-collapsible">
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
                  <span className="ellipsis mobile-tool-args">{tool.argsPreview}</span>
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
})

MobileMessageCard.displayName = 'MobileMessageCard'

export const MobileChatTab: React.FC<MobileChatTabProps> = ({
  policy = null,
  readOnlyDegraded = false,
  onBackToBoard,
  onOpenChanges,
  onComposerFocusChange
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
  const [armedApprovalId, setArmedApprovalId] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const {
    draft,
    setDraft,
    attachments,
    setAttachments,
    previewUrls,
    stageImageFiles,
    removeAttachment,
    handlePaste
  } = useSessionComposer(activeSessionId, setLocalError)
  const [linkLocation, setLinkLocation] = useState<string | null>(null)
  const [visibleMessageCount, setVisibleMessageCount] = useState(
    MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES
  )
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)

  const streamRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const isNearBottomRef = useRef(true)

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
    setArmedApprovalId(null)
    setVisibleMessageCount(MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES)
    isNearBottomRef.current = true
    setShowScrollToBottom(false)
    void loadSession(activeSessionId).catch((err) => {
      setLocalError(err instanceof Error ? err.message : String(err))
    })
  }, [activeSessionId, loadSession])

  // Auto-disarm two-step approval confirmation after 6 seconds to prevent stale accidental taps
  useEffect(() => {
    if (!armedApprovalId) return
    const timer = window.setTimeout(() => {
      setArmedApprovalId((cur) => (cur === armedApprovalId ? null : cur))
    }, 6000)
    return () => window.clearTimeout(timer)
  }, [armedApprovalId])

  // Ensure parent tabbar restores if component unmounts while textarea is focused
  useEffect(() => {
    return () => {
      onComposerFocusChange?.(false)
    }
  }, [onComposerFocusChange])

  const messages = activeSessionId ? (messagesBySession[activeSessionId] ?? []) : []
  const streaming = activeSessionId ? streamingBySession[activeSessionId] : undefined
  const approvals: PendingApproval[] = activeSessionId
    ? (approvalsBySession[activeSessionId] ?? [])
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

  const paginatedMessages = useMemo(
    () => sliceVisibleChatMessages(messages, visibleMessageCount),
    [messages, visibleMessageCount]
  )

  const streamingHtml = useMemo(
    () => (streaming?.text ? renderSafeMarkdownHtml(streaming.text) : ''),
    [streaming?.text]
  )

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    isNearBottomRef.current = true
    setShowScrollToBottom(false)
    bottomRef.current?.scrollIntoView({ behavior, block: 'end' })
  }, [])

  const handleStreamScroll = useCallback(() => {
    const el = streamRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom <= 80
    isNearBottomRef.current = nearBottom
    setShowScrollToBottom(!nearBottom && el.scrollHeight > el.clientHeight + 120)
  }, [])

  useEffect(() => {
    if (!isNearBottomRef.current) return
    bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
  }, [
    messages.length,
    streaming?.text?.length,
    streaming?.thinking?.length,
    streaming?.toolCalls?.length
  ])

  if (!activeSession) {
    return (
      <div className="mobile-tab-page">
        <div className="mobile-empty-card">
          <div style={{ marginBottom: 10 }}>尚未选择会话。</div>
          <button
            type="button"
            className="primary mobile-touch-btn"
            onClick={() => onBackToBoard?.()}
          >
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
    if (decision === 'deny') {
      if (armedApprovalId === approval.requestId) {
        setArmedApprovalId(null)
      }
    } else if (requiresTwoStepMobileApproval(approval.kind)) {
      if (armedApprovalId !== approval.requestId) {
        setArmedApprovalId(approval.requestId)
        return
      }
      setArmedApprovalId(null)
    }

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
      scrollToBottom('smooth')
    }
  }

  const handlePickGalleryImages = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : []
    e.target.value = ''
    if (files.length === 0) return
    const imageFiles = files.filter((f) => f.type.startsWith('image/'))
    if (imageFiles.length === 0) {
      setLocalError('仅支持选择图片格式附件。')
      return
    }
    stageImageFiles(imageFiles, activeSession.id)
  }

  const handleContainerClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    if (!target) return

    const collapseBtn = target.closest<HTMLButtonElement>('[data-toggle-code-collapse="1"]')
    if (collapseBtn) {
      const block = collapseBtn.closest('.md-code-block')
      if (block) {
        const collapsed = block.classList.toggle('is-collapsed')
        collapseBtn.setAttribute('aria-expanded', String(!collapsed))
        const count = collapseBtn.getAttribute('data-line-count') ?? ''
        collapseBtn.textContent = collapsed
          ? `展开全部代码（共 ${count} 行）`
          : '收起长代码块'
      }
      return
    }

    const copyBtn = target.closest<HTMLButtonElement>('[data-copy-code="1"]')
    if (copyBtn) {
      const codeEl = copyBtn.closest('.md-code-block')?.querySelector('pre code')
      const text = codeEl?.textContent ?? ''
      if (text && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(() => {
          copyBtn.textContent = '已复制'
          window.setTimeout(() => {
            copyBtn.textContent = '复制'
          }, 1500)
        })
      }
      return
    }

    if (!target.closest('.md-body a')) return
    void handleMarkdownLink(event, activeProject?.id, (rel, range) => {
      setLinkLocation(
        `${activeProject?.name} / ${rel}${range.startLine ? ':' + range.startLine : ''}`
      )
    }).catch((err) => setLocalError(String(err)))
  }

  const streamingTools = streaming?.toolCalls ?? []
  const latestStreamingTool =
    streamingTools.length > 0 ? streamingTools[streamingTools.length - 1] : null

  return (
    <div className="mobile-chat-layout" onClick={handleContainerClick}>
      {linkLocation && (
        <div role="status" className="mobile-link-status">
          <span className="ellipsis">{linkLocation}</span>
          <button
            type="button"
            className="mobile-inline-close"
            aria-label="关闭链接提示"
            onClick={() => setLinkLocation(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Compact Session Header */}
      <div className="mobile-chat-header">
        <div className="mobile-chat-header-top">
          <button
            type="button"
            className="ghost mobile-header-btn"
            onClick={() => onBackToBoard?.()}
          >
            <ChevronLeft size={15} />
            <span>看板</span>
          </button>
          <span className="project-badge" title={activeProject?.name ?? '项目'}>
            [{activeProject?.name ?? '项目'}]
          </span>
          <span className={`badge ${activeSession.engine}`}>
            {activeSession.engine === 'agy' ? 'AGY' : 'CDX'}
          </span>
          <span className="ellipsis mobile-chat-title">{activeSession.title}</span>
          <button
            type="button"
            className="ghost mobile-header-btn"
            onClick={() => onOpenChanges?.()}
          >
            <FileDiff size={14} />
            <span>改动</span>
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
              Ctx {formatCompactTokens(contextUsed ?? 0)}/{formatCompactTokens(contextWindow ?? 0)}{' '}
              ({contextPct}%)
            </span>
          )}
        </div>
      </div>

      {/* Scrollable Message Stream Wrapper (separated from pinned approval dock) */}
      <div className="mobile-chat-stream-wrap">
        <div ref={streamRef} className="mobile-chat-stream" onScroll={handleStreamScroll}>
          {recoverableError && (
            <div className="mobile-error-banner">
              <div>
                <strong>会话进程中断：</strong>
                {recoverableError.message}
              </div>
              <button
                type="button"
                className="primary mobile-touch-btn"
                style={{ marginTop: 8 }}
                disabled={isResuming || readOnlyDegraded}
                onClick={() => void resumeSession(activeSession.id)}
              >
                {isResuming ? '恢复中…' : '一键 Resume 恢复会话'}
              </button>
            </div>
          )}

          {(localError || (sessionError && !recoverableError)) && (
            <div className="mobile-error-banner mobile-dismissible-banner">
              <span>{localError ?? sessionError}</span>
              {localError && (
                <button
                  type="button"
                  className="mobile-inline-close"
                  aria-label="关闭错误提示"
                  onClick={() => setLocalError(null)}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          )}

          {paginatedMessages.hasEarlier && (
            <button
              type="button"
              className="mobile-load-earlier-btn"
              onClick={() =>
                setVisibleMessageCount((cur) => cur + MOBILE_CHAT_LOAD_MORE_STEP)
              }
            >
              加载更早消息（还有 {paginatedMessages.hiddenCount} 条）
            </button>
          )}

          {messages.length === 0 && !streaming && (
            <div className="mobile-empty-card">暂无对话消息，在下方输入快捷追问开始交互。</div>
          )}

          {paginatedMessages.visible.map((msg) => (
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
              {streamingTools.length > 0 && (
                <details className="mobile-collapsible">
                  <summary>
                    实时工具调用（{streamingTools.length} 项
                    {latestStreamingTool ? ` · ${latestStreamingTool.name}` : ''}）
                  </summary>
                  <div className="mobile-tool-list">
                    {streamingTools.map((tool) => (
                      <div key={tool.callId} className="mobile-tool-row">
                        <span className="badge">{tool.status}</span>
                        <code>{tool.name}</code>
                        {tool.argsPreview && (
                          <span className="ellipsis mobile-tool-args">{tool.argsPreview}</span>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {streamingHtml ? (
                <div className="md-body" dangerouslySetInnerHTML={{ __html: streamingHtml }} />
              ) : (
                <div className="mobile-muted-hint">等待 Agent 输出…</div>
              )}
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        {showScrollToBottom && (
          <button
            type="button"
            className="mobile-scroll-bottom-btn"
            onClick={() => scrollToBottom('smooth')}
          >
            <ArrowDown size={14} />
            <span>回到底部</span>
          </button>
        )}
      </div>

      {/* Fixed Docked Pending Approval Overlay (separated from scroll stream + two-step guard) */}
      {approvals.length > 0 && (
        <section className="mobile-approval-dock" aria-label="待审批浮层">
          <div className="mobile-approval-dock-bar">
            <span className="mobile-approval-dock-title">
              <ShieldAlert size={14} />
              待审批请求（{approvals.length}）
            </span>
            <span className="mobile-muted-hint">写入与命令放行需二次点击确认</span>
          </div>
          <div className="mobile-approval-dock-list">
            {approvals.map((approval) => {
              const busy = approvalBusyId === approval.requestId
              const isArmed = armedApprovalId === approval.requestId
              const needsTwoStep = requiresTwoStepMobileApproval(approval.kind)
              const isReadOnlyLocked = activeSession.mode === 'read-only'
              const highlight = extractApprovalHighlightPreview(
                approval.kind,
                approval.summary,
                approval.rawPayload
              )
              return (
                <div
                  key={approval.requestId}
                  className={`mobile-approval-card kind-${approval.kind}`}
                >
                  <div className="mobile-approval-head">
                    <span className={`mobile-approval-pill kind-${approval.kind}`}>
                      {approval.kind === 'command' && <Terminal size={12} />}
                      {APPROVAL_KIND_LABEL[approval.kind] ?? `待审批 · ${approval.kind}`}
                    </span>
                    <span className="mobile-muted-hint">
                      {new Date(approval.createdAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <div className="mobile-approval-summary">{approval.summary}</div>
                  {highlight && (
                    <div className="mobile-approval-preview">
                      <span className="mobile-approval-preview-label">{highlight.label}</span>
                      <code className="mobile-approval-preview-code">{highlight.value}</code>
                    </div>
                  )}
                  {approval.rawPayload != null && (
                    <details className="mobile-collapsible">
                      <summary>查看完整原始负载</summary>
                      <pre className="mobile-pre">{formatPayloadPreview(approval.rawPayload)}</pre>
                    </details>
                  )}
                  {isReadOnlyLocked && (
                    <div className="mobile-muted-hint">
                      当前处于只读模式锁，禁止放行写入/命令操作。
                    </div>
                  )}
                  {isArmed && !isReadOnlyLocked && (
                    <div className="mobile-approval-arm-hint">
                      已进入二次确认：请核对上方命令/路径后再次点击「确认放行？」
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
                      className={isArmed ? 'mobile-approval-armed' : 'primary'}
                      disabled={busy || readOnlyDegraded || isReadOnlyLocked}
                      onClick={() => void handleApproval(approval, 'allow')}
                    >
                      {busy
                        ? '处理中…'
                        : isArmed && needsTwoStep
                          ? '确认放行？'
                          : '放行审批'}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* Vertical Quick Follow-Up Composer (attachments strip + gallery picker + 16px textarea) */}
      <form className="mobile-composer" onSubmit={(e) => void handleSend(e)}>
        {attachments.length > 0 && (
          <div className="mobile-composer-attachments" aria-label="已选图片附件">
            {attachments.map((a) => (
              <button
                type="button"
                key={a.id}
                className="mobile-attachment-chip"
                title={`点击移除 ${a.fileName}`}
                onClick={() => removeAttachment(a.id)}
              >
                {previewUrls[a.id] && (
                  <img src={previewUrls[a.id]} alt="" className="mobile-attachment-thumb" />
                )}
                <span className="ellipsis mobile-attachment-name">{a.fileName}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}

        <div className="mobile-composer-row">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={handlePickGalleryImages}
          />
          <button
            type="button"
            className="ghost mobile-gallery-btn"
            aria-label="从相册选择图片"
            title="从相册选择图片"
            disabled={readOnlyDegraded || isSending}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus size={19} />
          </button>
          <textarea
            rows={2}
            onPaste={handlePaste}
            value={draft}
            disabled={readOnlyDegraded}
            onFocus={() => onComposerFocusChange?.(true)}
            onBlur={() => onComposerFocusChange?.(false)}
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
        </div>
      </form>
    </div>
  )
}
