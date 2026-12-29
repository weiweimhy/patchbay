import { useSessionComposer } from '../hooks/useSessionComposer'
import { handleMarkdownLink } from '../hooks/markdownLink'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Copy,
  FileDiff,
  ImagePlus,
  Loader2,
  Paperclip,
  RotateCcw,
  ShieldAlert,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  X
} from 'lucide-react'
import type { UnifiedMode } from '@shared/events'
import type { RemoteEffectivePolicy } from '@shared/gateway'
import type {
  ChatMessage,
  ChatMessageFeedback,
  PendingApproval,
  SessionUsageSummary
} from '@shared/types'
import { AgentQuestionDock, AgentQuestionSummary } from '../components/AgentQuestionDock'
import { AgentStepsCard } from '../components/AgentStepsCard'
import {
  extractMessageQuestions,
  findActivePendingQuestions,
  normalizeQuestionItems,
  stripQuestionDumpFromContent
} from '../utils/agentQuestionHelpers'
import { ModalShell } from '../components/ModalShell'
import { useChatStore } from '../stores/chatStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  getCachedSessionAttachmentPreview,
  loadSessionAttachmentPreview
} from '../utils/attachmentPreviewCache'
import { formatRelativeMessageTime, resolveTrailingRetryContext } from '../utils/chatPaneHelpers'
import { resolveStreamingPhaseLabel } from '../utils/chatProcessSummary'
import { useThrottledStreamingText } from '../components/chat/useChatStreamingRender'
import { copyImageToClipboard, copyToClipboard } from '../utils/clipboard'
import { shouldHideAttachmentChipName } from '../utils/composerHelpers'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import {
  formatContextWindow,
  formatTokenCompact,
  formatTokenExact
} from '../utils/usageReportHelpers'
import {
  MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES,
  MOBILE_CHAT_LOAD_MORE_STEP,
  extractApprovalHighlightPreview,
  formatByteSize,
  getAllowedMobileModes,
  requiresTwoStepMobileApproval,
  sliceVisibleChatMessages
} from './weakNetworkHelpers'

interface MobileChatTabProps {
  policy?: RemoteEffectivePolicy | null
  readOnlyDegraded?: boolean
  onBackToBoard?: () => void
  onOpenChanges?: () => void
  onOpenFile?: (projectId: string, relPath: string) => void
  onComposerFocusChange?: (focused: boolean) => void
}

const MODE_LABEL: Record<UnifiedMode, string> = {
  'read-only': '只读',
  'approve-edits': '审批',
  auto: '自动',
  turbo: '完全权限'
}

const APPROVAL_KIND_LABEL: Record<string, string> = {
  command: '高危命令执行',
  file: '文件写入改动',
  other: '操作审批'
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

const MobileForkArrowIcon: React.FC<{ size?: number }> = ({ size = 14 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.85"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M14 20V5" />
    <path d="M10 9l4-4 4 4" />
    <path d="M14 15c0-2.5-2-4-5-4H5" />
    <path d="M8 8l-3 3 3 3" />
  </svg>
)

interface MobileLightboxImage {
  fileName: string
  src: string
  size?: number
}

interface MobileMessageCardProps {
  msg: ChatMessage
  expandedCodeBlocks?: Record<number, boolean>
  relativeNow?: number
  readOnlyDegraded?: boolean
  isForking?: boolean
  forkDisabled?: boolean
  isActiveQuestionMessage?: boolean
  onExpandQuestionDock?: () => void
  onForkFromMessage?: (messageId: string) => void
  onSetFeedback?: (messageId: string, feedback: ChatMessageFeedback | null) => void
  onOpenImageLightbox?: (image: MobileLightboxImage) => void
}

const MobileMessageCard: React.FC<MobileMessageCardProps> = React.memo(
  ({
    msg,
    expandedCodeBlocks,
    relativeNow,
    readOnlyDegraded = false,
    isForking = false,
    forkDisabled = false,
    isActiveQuestionMessage = false,
    onExpandQuestionDock,
    onForkFromMessage,
    onSetFeedback,
    onOpenImageLightbox
  }) => {
    const parsedQuestions = useMemo(
      () =>
        msg.role === 'assistant'
          ? extractMessageQuestions({
              questions: msg.questions,
              toolCalls: msg.toolCalls,
              content: msg.content
            })
          : [],
      [msg.role, msg.questions, msg.toolCalls, msg.content]
    )
    const displayContent = useMemo(
      () =>
        parsedQuestions.length > 0
          ? stripQuestionDumpFromContent(msg.content || '', parsedQuestions)
          : msg.content || '',
      [msg.content, parsedQuestions]
    )
    const html = useMemo(
      () =>
        displayContent
          ? renderSafeMarkdownHtml(
              displayContent,
              msg.role === 'user'
                ? { highlightPromptTokens: true, disableSetextHeadings: true, expandedCodeBlocks }
                : expandedCodeBlocks
                  ? { expandedCodeBlocks }
                  : undefined
            )
          : '',
      [displayContent, msg.role, expandedCodeBlocks]
    )
    const keyedWarnings = useMemo(() => {
      if (!msg.warnings || msg.warnings.length === 0) return []
      const seen = new Map<string, number>()
      return msg.warnings.map((text) => {
        const count = (seen.get(text) ?? 0) + 1
        seen.set(text, count)
        return { key: `${msg.id}:warn:${text}:${count}`, text }
      })
    }, [msg.id, msg.warnings])
    const [copied, setCopied] = useState(false)
    const copyTimerRef = useRef<number | null>(null)
    const [attPreviews, setAttPreviews] = useState<Record<string, string | null | undefined>>(
      () => {
        const initial: Record<string, string | null | undefined> = {}
        for (const att of msg.attachments ?? []) {
          initial[att.id] = getCachedSessionAttachmentPreview(msg.sessionId, att.absPath)
        }
        return initial
      }
    )

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
      }
    }, [])

    const handleCopyMessage = useCallback(() => {
      void copyToClipboard(msg.content).then((ok) => {
        if (!ok) return
        setCopied(true)
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false)
          copyTimerRef.current = null
        }, 1600)
      })
    }, [msg.content])

  useEffect(() => {
    const list = msg.attachments ?? []
    if (list.length === 0) return
    let cancelled = false
    const pending = list.filter(
      (att) => getCachedSessionAttachmentPreview(msg.sessionId, att.absPath) === undefined
    )
    if (pending.length === 0) return
    const reader = transport.readSessionAttachment?.bind(transport)
    for (const att of pending) {
      void loadSessionAttachmentPreview(msg.sessionId, att, reader).then((dataUrl) => {
        if (cancelled) return
        setAttPreviews((prev) =>
          prev[att.id] === dataUrl ? prev : { ...prev, [att.id]: dataUrl }
        )
      })
    }
    return () => {
      cancelled = true
    }
  }, [msg.sessionId, msg.attachments])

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
    <div className={`mobile-msg-card ${msg.role}`} data-mobile-msg-id={msg.id}>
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
                <span className="badge">{tool.status === 'running' ? 'done' : tool.status}</span>
                <code>{tool.name}</code>
                {tool.argsPreview && (
                  <span className="ellipsis mobile-tool-args">{tool.argsPreview}</span>
                )}
              </div>
            ))}
          </div>
        </details>
      )}
      {msg.steps && msg.steps.length > 0 && (
        <AgentStepsCard steps={msg.steps} explanation={msg.stepsExplanation} compact />
      )}
      {msg.attachments && msg.attachments.length > 0 && (
        <div className="mobile-msg-attachments" aria-label="已发送附件">
          {msg.attachments.map((att) => {
            const src = attPreviews[att.id]
            if (typeof src === 'string' && src) {
              return (
                <button
                  key={att.id}
                  type="button"
                  className="mobile-msg-attachment-thumb-btn"
                  title={`点击查看大图：${att.fileName}`}
                  onClick={() =>
                    onOpenImageLightbox?.({
                      fileName: att.fileName,
                      src,
                      size: att.size
                    })
                  }
                >
                  <img
                    src={src}
                    alt={att.fileName}
                    className="mobile-msg-attachment-img"
                    loading="lazy"
                  />
                  <span className="mobile-msg-attachment-meta">
                    <span className="ellipsis mobile-msg-attachment-caption">{att.fileName}</span>
                    {att.size > 0 && (
                      <span className="ellipsis mobile-msg-attachment-sub">
                        {formatByteSize(att.size)}
                      </span>
                    )}
                  </span>
                </button>
              )
            }
            return (
              <span key={att.id} className="mobile-msg-attachment-tag" title={att.fileName}>
                <Paperclip size={12} aria-hidden="true" />
                <span className="ellipsis mobile-msg-attachment-name">{att.fileName}</span>
                {att.size > 0 && (
                  <span className="mobile-msg-attachment-size">
                    {formatByteSize(att.size)}
                  </span>
                )}
              </span>
            )
          })}
        </div>
      )}
      {displayContent && (
        <div
          className="md-body"
          onClick={(e) => {
            const imgEl = (e.target as HTMLElement).closest('img') as HTMLImageElement | null
            if (imgEl && !imgEl.closest('a')) {
              const src = imgEl.currentSrc || imgEl.getAttribute('src') || ''
              if (src) {
                e.preventDefault()
                e.stopPropagation()
                onOpenImageLightbox?.({
                  fileName: imgEl.alt?.trim() || '图片预览',
                  src
                })
              }
            }
          }}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
      {parsedQuestions.length > 0 && (
        <AgentQuestionSummary
          questions={parsedQuestions}
          isActivePending={isActiveQuestionMessage}
          onExpandPendingDock={onExpandQuestionDock}
        />
      )}
      {keyedWarnings.length > 0 && (
        <div className="mobile-warn-list">
          {keyedWarnings.map((item) => (
            <div key={item.key} className="mobile-warn-item">
              ⚠ {item.text}
            </div>
          ))}
        </div>
      )}
      {msg.role === 'assistant' && (
        <div className="mobile-msg-footer" aria-label="回复操作">
          <button
            type="button"
            className={`mobile-msg-footer-btn${copied ? ' is-copied' : ''}`}
            title={copied ? '已复制 Markdown' : '复制回复 Markdown'}
            aria-label={copied ? '已复制回复' : '复制回复'}
            onClick={handleCopyMessage}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
          {onForkFromMessage && (
            <button
              type="button"
              className="mobile-msg-footer-btn"
              title="从此处分叉新对话"
              aria-label="从此处分叉新对话"
              disabled={readOnlyDegraded || forkDisabled || isForking}
              onClick={() => onForkFromMessage(msg.id)}
            >
              {isForking ? (
                <Loader2 size={14} className="spin" />
              ) : (
                <MobileForkArrowIcon size={14} />
              )}
            </button>
          )}
          {onSetFeedback && (
            <>
              <button
                type="button"
                className={`mobile-msg-footer-btn${msg.feedback === 'up' ? ' is-active-up' : ''}`}
                title={msg.feedback === 'up' ? '取消点赞' : '有帮助'}
                aria-label={msg.feedback === 'up' ? '取消点赞' : '点赞回复'}
                aria-pressed={msg.feedback === 'up'}
                disabled={readOnlyDegraded}
                onClick={() => onSetFeedback(msg.id, msg.feedback === 'up' ? null : 'up')}
              >
                <ThumbsUp size={14} />
              </button>
              <button
                type="button"
                className={`mobile-msg-footer-btn${msg.feedback === 'down' ? ' is-active-down' : ''}`}
                title={msg.feedback === 'down' ? '取消点踩' : '需改进'}
                aria-label={msg.feedback === 'down' ? '取消点踩' : '点踩回复'}
                aria-pressed={msg.feedback === 'down'}
                disabled={readOnlyDegraded}
                onClick={() => onSetFeedback(msg.id, msg.feedback === 'down' ? null : 'down')}
              >
                <ThumbsDown size={14} />
              </button>
            </>
          )}
          <span
            className="mobile-msg-footer-time"
            title={new Date(msg.createdAt).toLocaleString('zh-CN', { hour12: false })}
          >
            {formatRelativeMessageTime(msg.createdAt, relativeNow)}
          </span>
        </div>
      )}
    </div>
  )
})

MobileMessageCard.displayName = 'MobileMessageCard'

const EMPTY_MOBILE_MESSAGES: ChatMessage[] = []
const EMPTY_MOBILE_APPROVALS: PendingApproval[] = []

const MobileContextUsageBadge: React.FC<{
  sessionId: string
  usageSummary?: SessionUsageSummary
}> = React.memo(({ sessionId, usageSummary }) => {
  const liveUsage = useChatStore((s) => s.liveUsageBySession[sessionId])
  const contextUsed = liveUsage?.contextUsed ?? usageSummary?.latestContextUsed ?? null
  const contextWindow = liveUsage?.contextWindow ?? usageSummary?.latestContextWindow ?? null
  const contextPct =
    contextUsed != null && contextWindow && contextWindow > 0
      ? Math.min(100, Math.round((contextUsed / contextWindow) * 100))
      : null
  if (contextPct === null) return null
  return (
    <span
      className="badge"
      title={`上下文：${formatTokenExact(contextUsed)} / ${formatTokenExact(contextWindow)} tokens`}
    >
      Ctx {formatTokenCompact(contextUsed ?? 0)}/{formatContextWindow(contextWindow ?? 0)}{' '}
      ({contextPct}%)
    </span>
  )
})
MobileContextUsageBadge.displayName = 'MobileContextUsageBadge'

export const MobileChatTab: React.FC<MobileChatTabProps> = ({
  policy = null,
  readOnlyDegraded = false,
  onBackToBoard,
  onOpenChanges,
  onOpenFile,
  onComposerFocusChange
}) => {
  const { projects, sessions, activeSessionId, refreshWorkspace, selectSession } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      refreshWorkspace: s.refreshWorkspace,
      selectSession: s.selectSession
    }))
  )
  const {
    activeMessagesFromStore,
    streaming,
    usageSummary,
    activeApprovalsFromStore,
    isSendingInStore,
    isResuming,
    sessionError,
    sessionLoadError,
    recoverableError,
    loadSession,
    sendPrompt,
    setMode,
    respondApproval,
    respondUserInput,
    abortTurn,
    forceStopSession,
    resumeSession,
    setMessageFeedback
  } = useChatStore(
    useShallow((s) => ({
      activeMessagesFromStore: activeSessionId ? s.messagesBySession[activeSessionId] : undefined,
      streaming: activeSessionId ? s.streamingBySession[activeSessionId] : undefined,
      usageSummary: activeSessionId ? s.usageSummaryBySession[activeSessionId] : undefined,
      activeApprovalsFromStore: activeSessionId ? s.approvalsBySession[activeSessionId] : undefined,
      isSendingInStore: activeSessionId ? Boolean(s.sendingBySession[activeSessionId]) : false,
      isResuming: activeSessionId ? Boolean(s.resumingBySession[activeSessionId]) : false,
      sessionError: activeSessionId ? s.errorBySession[activeSessionId] ?? null : null,
      sessionLoadError: activeSessionId ? s.sessionLoadErrorBySession[activeSessionId] ?? null : null,
      recoverableError: activeSessionId ? s.recoverableErrorBySession[activeSessionId] ?? null : null,
      loadSession: s.loadSession,
      sendPrompt: s.sendPrompt,
      setMode: s.setMode,
      respondApproval: s.respondApproval,
      respondUserInput: s.respondUserInput,
      abortTurn: s.abortTurn,
      forceStopSession: s.forceStopSession,
      resumeSession: s.resumeSession,
      setMessageFeedback: s.setMessageFeedback
    }))
  )

  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null)
  const [relativeNow, setRelativeNow] = useState<number>(() => Date.now())

  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null)
  const [armedApprovalId, setArmedApprovalId] = useState<string | null>(null)
  const [approvalDockCollapsed, setApprovalDockCollapsed] = useState(false)
  const [aborting, setAborting] = useState(false)
  const [forceStopping, setForceStopping] = useState(false)
  const [armedForceStop, setArmedForceStop] = useState(false)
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
  const [mobileLightbox, setMobileLightbox] = useState<MobileLightboxImage | null>(null)
  const [mobileLightboxCopied, setMobileLightboxCopied] = useState(false)
  const mobileLightboxCopyTimerRef = useRef<number | null>(null)
  const [visibleMessageCount, setVisibleMessageCount] = useState(
    MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES
  )
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)

  useEffect(() => {
    setMobileLightbox(null)
    setMobileLightboxCopied(false)
  }, [activeSessionId])

  useEffect(() => {
    return () => {
      if (mobileLightboxCopyTimerRef.current !== null) {
        window.clearTimeout(mobileLightboxCopyTimerRef.current)
        mobileLightboxCopyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const timer = window.setInterval(() => setRelativeNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const handleForkFromMessage = useCallback(
    (messageId: string) => {
      if (!activeSessionId || forkingMessageId || forkInFlightRef.current || readOnlyDegraded) return
      const sourceSessionId = activeSessionId
      forkInFlightRef.current = true
      setForkingMessageId(messageId)
      setLocalError(null)
      void (async () => {
        try {
          const result = await transport.forkSessionFromMessage({
            sourceSessionId,
            upToMessageId: messageId
          })
          await refreshWorkspace()
          if (mountedRef.current && activeSessionIdRef.current === sourceSessionId) {
            await selectSession(result.newSession.id)
          }
        } catch (err) {
          if (mountedRef.current && activeSessionIdRef.current === sourceSessionId) {
            setLocalError(`分叉会话失败：${err instanceof Error ? err.message : String(err)}`)
          }
        } finally {
          forkInFlightRef.current = false
          if (mountedRef.current) {
            setForkingMessageId(null)
          }
        }
      })()
    },
    [activeSessionId, forkingMessageId, readOnlyDegraded, refreshWorkspace, selectSession]
  )

  const handleSetFeedback = useCallback(
    (messageId: string, feedback: ChatMessageFeedback | null) => {
      if (!activeSessionId || readOnlyDegraded) return
      void setMessageFeedback(activeSessionId, messageId, feedback).then((ok) => {
        if (!ok) {
          setLocalError('保存回复评价失败，请稍后重试')
        }
      })
    },
    [activeSessionId, readOnlyDegraded, setMessageFeedback]
  )

  const streamRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const blurTimerRef = useRef<number | null>(null)
  const copyTimersRef = useRef<Set<number>>(new Set())
  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const mountedRef = useRef(true)
  const sendInFlightRef = useRef(false)
  const approvalInFlightRef = useRef<string | null>(null)
  const abortInFlightRef = useRef(false)
  const forceStopInFlightRef = useRef(false)
  const forkInFlightRef = useRef(false)
  const [expandedCodeBlocksByMsg, setExpandedCodeBlocksByMsg] = useState<
    Record<string, Record<number, boolean>>
  >({})
  const prevApprovalCountRef = useRef(0)
  const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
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
    setApprovalBusyId(null)
    approvalInFlightRef.current = null
    setApprovalDockCollapsed(false)
    setAborting(false)
    setForceStopping(false)
    setArmedForceStop(false)
    setExpandedCodeBlocksByMsg({})
    abortInFlightRef.current = false
    forceStopInFlightRef.current = false
    prevApprovalCountRef.current = 0
    pendingPrependAnchorRef.current = null
    setVisibleMessageCount(MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES)
    isNearBottomRef.current = true
    setShowScrollToBottom(false)
    const targetId = activeSessionId
    void loadSession(targetId).catch((err) => {
      if (mountedRef.current && activeSessionIdRef.current === targetId) {
        setLocalError(err instanceof Error ? err.message : String(err))
      }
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

  useEffect(() => {
    if (!armedForceStop) return
    const timer = window.setTimeout(() => {
      setArmedForceStop(false)
    }, 6000)
    return () => window.clearTimeout(timer)
  }, [armedForceStop])

  // Ensure parent tabbar restores and pending blur timer cancels if component unmounts
  useEffect(() => {
    mountedRef.current = true
    const copyTimers = copyTimersRef.current
    return () => {
      mountedRef.current = false
      if (blurTimerRef.current !== null) {
        window.clearTimeout(blurTimerRef.current)
        blurTimerRef.current = null
      }
      for (const timer of copyTimers) {
        window.clearTimeout(timer)
      }
      copyTimers.clear()
      onComposerFocusChange?.(false)
    }
  }, [onComposerFocusChange])

  const messages = activeMessagesFromStore ?? EMPTY_MOBILE_MESSAGES
  const approvals: PendingApproval[] = activeApprovalsFromStore ?? EMPTY_MOBILE_APPROVALS
  const isSending = activeSessionId
    ? Boolean(isSendingInStore || activeSession?.status === 'running')
    : false
  const streamingParsedQuestions = useMemo(
    () => (streaming?.questions?.length ? normalizeQuestionItems(streaming.questions) : []),
    [streaming?.questions]
  )
  const activeStreamingQuestionRequest = useMemo(
    () =>
      streaming?.questionRequestId && streamingParsedQuestions.length > 0
        ? {
            requestId: streaming.questionRequestId,
            questions: streamingParsedQuestions
          }
        : null,
    [streaming?.questionRequestId, streamingParsedQuestions]
  )
  const canStopTurn = activeSessionId
    ? Boolean(
        isSending ||
          activeSession?.status === 'waiting-approval' ||
          activeSession?.status === 'waiting-input' ||
          approvals.length > 0 ||
          activeStreamingQuestionRequest
      )
    : false

  const paginatedMessages = useMemo(
    () => sliceVisibleChatMessages(messages, visibleMessageCount),
    [messages, visibleMessageCount]
  )

  const throttledStreamingText = useThrottledStreamingText(streaming?.text ?? '')
  const streamingExpandedCodeBlocks = expandedCodeBlocksByMsg.__streaming__
  const streamingHtml = useMemo(() => {
    if (!throttledStreamingText) return ''
    if (!streaming?.questions?.length) {
      return renderSafeMarkdownHtml(throttledStreamingText, {
        streaming: true,
        expandedCodeBlocks: streamingExpandedCodeBlocks
      })
    }
    const qList = normalizeQuestionItems(streaming.questions)
    const cleaned = stripQuestionDumpFromContent(throttledStreamingText, qList, {
      streaming: true
    })
    return cleaned
      ? renderSafeMarkdownHtml(cleaned, {
          streaming: true,
          expandedCodeBlocks: streamingExpandedCodeBlocks
        })
      : ''
  }, [throttledStreamingText, streaming?.questions, streamingExpandedCodeBlocks])

  const activePendingQuestions = useMemo(
    () =>
      findActivePendingQuestions(messages, {
        isSending,
        hasStreaming: Boolean(streaming)
      }),
    [messages, isSending, streaming]
  )
  const trailingRetryContext = useMemo(
    () => resolveTrailingRetryContext(messages),
    [messages]
  )
  const [retryingTurn, setRetryingTurn] = useState(false)
  const showMobileRetryCard = Boolean(
    activeSession &&
      trailingRetryContext &&
      !isSending &&
      !streaming &&
      !isResuming &&
      !recoverableError &&
      approvals.length === 0
  )

  const handleRetryTrailingTurn = async (): Promise<void> => {
    if (!activeSession || !trailingRetryContext || isSending || isResuming || retryingTurn || readOnlyDegraded) {
      return
    }
    const targetSessionId = activeSession.id
    setRetryingTurn(true)
    setLocalError(null)
    try {
      const effectiveMode = allowedModes.includes(activeSession.mode)
        ? activeSession.mode
        : 'approve-edits'
      const targetMsg = trailingRetryContext.userMessage
      const ok = await sendPrompt({
        sessionId: targetSessionId,
        text: targetMsg.content,
        mode: effectiveMode,
        attachments: targetMsg.attachments?.length ? targetMsg.attachments : undefined,
        retryMessageId: trailingRetryContext.replaceTrailingInPlace ? targetMsg.id : undefined
      })
      if (ok && activeSessionIdRef.current === targetSessionId) {
        scrollToBottom('smooth')
      }
    } finally {
      setRetryingTurn(false)
    }
  }
  const activeQuestionDockKey =
    activeStreamingQuestionRequest?.requestId ?? activePendingQuestions?.messageId ?? null
  const [questionDockCollapsed, setQuestionDockCollapsed] = useState(false)
  useEffect(() => {
    setQuestionDockCollapsed(false)
  }, [activeSessionId, activeQuestionDockKey])

  const handleSubmitStreamingQuestionAnswers = async (
    answersByQuestionId: Record<string, string[]>
  ): Promise<boolean> => {
    if (!activeSession || !activeStreamingQuestionRequest || readOnlyDegraded) return false
    const targetSessionId = activeSession.id
    setLocalError(null)
    const ok = await respondUserInput(
      targetSessionId,
      activeStreamingQuestionRequest.requestId,
      answersByQuestionId
    )
    if (!ok && mountedRef.current && activeSessionIdRef.current === targetSessionId) {
      setLocalError('提交问题回答失败，请重试。')
    }
    return ok
  }

  const handleSubmitQuestionAnswers = async (answerPromptText: string): Promise<boolean> => {
    const trimmed = answerPromptText.trim()
    if (!activeSession || !trimmed || isSending || readOnlyDegraded) return false
    const targetSessionId = activeSession.id
    setLocalError(null)
    const effectiveMode = allowedModes.includes(activeSession.mode)
      ? activeSession.mode
      : 'approve-edits'
    const ok = await sendPrompt({
      sessionId: targetSessionId,
      text: trimmed,
      mode: effectiveMode
    })
    if (ok && activeSessionIdRef.current === targetSessionId) {
      scrollToBottom('smooth')
    }
    return ok
  }

  // Auto-expand approval dock when new pending approvals arrive
  useEffect(() => {
    if (approvals.length > prevApprovalCountRef.current) {
      setApprovalDockCollapsed(false)
    }
    prevApprovalCountRef.current = approvals.length
  }, [approvals.length])

  useEffect(() => {
    if (!canStopTurn) {
      setAborting(false)
      setForceStopping(false)
      setArmedForceStop(false)
      abortInFlightRef.current = false
      forceStopInFlightRef.current = false
    }
  }, [canStopTurn])

  // Auto-grow mobile composer textarea smoothly up to 128px
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(128, Math.max(44, el.scrollHeight))}px`
  }, [draft, activeSessionId])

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

  // Compensate scrollTop delta after prepending earlier messages so reading position never jumps
  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current
    const el = streamRef.current
    if (!anchor || !el) return
    pendingPrependAnchorRef.current = null
    const heightDelta = Math.max(0, el.scrollHeight - anchor.scrollHeight)
    el.scrollTop = anchor.scrollTop + heightDelta
    handleStreamScroll()
  }, [paginatedMessages.visible.length, handleStreamScroll])

  useEffect(() => {
    if (!isNearBottomRef.current || pendingPrependAnchorRef.current) return
    const rafId = window.requestAnimationFrame(() => {
      if (!mountedRef.current || !isNearBottomRef.current || pendingPrependAnchorRef.current) return
      bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [
    messages.length,
    streaming?.text?.length,
    streaming?.thinking?.length,
    streaming?.toolCalls?.length,
    streaming?.steps?.length,
    streaming?.focus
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
    if (readOnlyDegraded || approvalInFlightRef.current === approval.requestId) return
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

    const targetSessionId = activeSession.id
    approvalInFlightRef.current = approval.requestId
    setApprovalBusyId(approval.requestId)
    setLocalError(null)
    try {
      await respondApproval(targetSessionId, approval.requestId, decision)
    } catch (err) {
      if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
        setLocalError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (approvalInFlightRef.current === approval.requestId) {
        approvalInFlightRef.current = null
      }
      if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
        setApprovalBusyId((cur) => (cur === approval.requestId ? null : cur))
      }
    }
  }

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (sendInFlightRef.current) return
    const targetSessionId = activeSession.id
    const submittedRaw = draft
    const currentAttachments = [...attachments]
    const text = submittedRaw.trim() || (currentAttachments.length > 0 ? '请查看附带的图片' : '')
    if (!text || canStopTurn || readOnlyDegraded) return
    sendInFlightRef.current = true
    setLocalError(null)
    const effectiveMode = allowedModes.includes(activeSession.mode)
      ? activeSession.mode
      : 'approve-edits'
    const submittedIds = new Set(currentAttachments.map((a) => a.id))
    try {
      const ok = await sendPrompt({
        sessionId: targetSessionId,
        text,
        attachments: currentAttachments.length ? currentAttachments : undefined,
        mode: effectiveMode
      })
      if (ok) {
        setDraft((prev) => (prev === submittedRaw ? '' : prev), targetSessionId)
        setAttachments((prev) => prev.filter((a) => !submittedIds.has(a.id)), targetSessionId)
        if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
          scrollToBottom('smooth')
        }
      }
    } catch (err) {
      if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
        setLocalError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      sendInFlightRef.current = false
    }
  }

  const handleAbortTurn = async () => {
    if (aborting || abortInFlightRef.current || readOnlyDegraded) return
    const targetSessionId = activeSession.id
    abortInFlightRef.current = true
    setAborting(true)
    setLocalError(null)
    try {
      await abortTurn(targetSessionId)
    } catch (err) {
      if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
        setLocalError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      abortInFlightRef.current = false
      if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
        setAborting(false)
      }
    }
  }

  const handleForceStop = async () => {
    if (forceStopping || forceStopInFlightRef.current || readOnlyDegraded) return
    if (!armedForceStop) {
      setArmedForceStop(true)
      return
    }
    const targetSessionId = activeSession.id
    forceStopInFlightRef.current = true
    setArmedForceStop(false)
    setForceStopping(true)
    setLocalError(null)
    try {
      await forceStopSession(targetSessionId)
    } catch (err) {
      if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
        setLocalError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      forceStopInFlightRef.current = false
      if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
        setForceStopping(false)
      }
    }
  }

  const handleLoadEarlier = () => {
    const el = streamRef.current
    if (el) {
      pendingPrependAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop
      }
    }
    isNearBottomRef.current = false
    setVisibleMessageCount((cur) => cur + MOBILE_CHAT_LOAD_MORE_STEP)
  }

  const handleComposerFocus = () => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current)
      blurTimerRef.current = null
    }
    onComposerFocusChange?.(true)
  }

  const handleComposerBlur = () => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current)
    }
    blurTimerRef.current = window.setTimeout(() => {
      blurTimerRef.current = null
      onComposerFocusChange?.(false)
    }, 160)
  }

  const preventComposerBlur = (
    e: React.PointerEvent<HTMLButtonElement> | React.MouseEvent<HTMLButtonElement>
  ) => {
    e.preventDefault()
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
      const msgCard = collapseBtn.closest<HTMLElement>('[data-mobile-msg-id]')
      const msgKey = msgCard?.getAttribute('data-mobile-msg-id')
      const idxRaw = collapseBtn.getAttribute('data-code-index')
      const codeIndex = idxRaw !== null ? Number.parseInt(idxRaw, 10) : Number.NaN
      const block = collapseBtn.closest('.md-code-block')
      if (msgKey && Number.isFinite(codeIndex) && codeIndex >= 0 && block) {
        const nextExpanded = block.classList.contains('is-collapsed')
        setExpandedCodeBlocksByMsg((prev) => ({
          ...prev,
          [msgKey]: {
            ...(prev[msgKey] ?? {}),
            [codeIndex]: nextExpanded
          }
        }))
        return
      }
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
      if (text) {
        void copyToClipboard(text).then((copied) => {
          if (!mountedRef.current) return
          if (copied) {
            copyBtn.textContent = '已复制'
            const timer = window.setTimeout(() => {
              copyTimersRef.current.delete(timer)
              if (mountedRef.current) copyBtn.textContent = '复制'
            }, 1500)
            copyTimersRef.current.add(timer)
          } else {
            copyBtn.textContent = '复制失败'
            setLocalError(
              '当前环境无法自动写入剪贴板（HTTP 非安全上下文或权限受限），请长按代码块手动复制。'
            )
            const timer = window.setTimeout(() => {
              copyTimersRef.current.delete(timer)
              if (mountedRef.current) copyBtn.textContent = '复制'
            }, 1800)
            copyTimersRef.current.add(timer)
          }
        })
      }
      return
    }

    if (!target.closest('.md-body a')) return
    void handleMarkdownLink(event, activeProject?.id, (rel, range) => {
      if (onOpenFile && activeProject?.id) {
        onOpenFile(activeProject.id, rel)
        return
      }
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
          <span className="ellipsis mobile-link-status-text">{linkLocation}</span>
          <div className="mobile-link-status-actions">
            {onOpenChanges && (
              <button
                type="button"
                className="ghost mobile-link-action-btn"
                onClick={() => {
                  setLinkLocation(null)
                  onOpenChanges()
                }}
              >
                去改动页查看
              </button>
            )}
            <button
              type="button"
              className="mobile-inline-close"
              aria-label="关闭链接提示"
              onClick={() => setLinkLocation(null)}
            >
              <X size={14} />
            </button>
          </div>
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
            {activeSession.engine === 'agy'
              ? 'AGY'
              : activeSession.engine === 'codex'
                ? 'CDX'
                : 'WB'}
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
            {(
              allowedModes.includes('turbo') || activeSession.mode === 'turbo'
                ? (['read-only', 'approve-edits', 'auto', 'turbo'] as UnifiedMode[])
                : (['read-only', 'approve-edits', 'auto'] as UnifiedMode[])
            ).map((m) => {
              const disallowed = !allowedModes.includes(m)
              const active = activeSession.mode === m
              return (
                <button
                  key={m}
                  type="button"
                  className={active ? 'active' : ''}
                  disabled={disallowed || readOnlyDegraded}
                  title={
                    disallowed
                      ? m === 'turbo'
                        ? '主机未开启「允许远端完全权限（turbo）」'
                        : '主机策略禁用远端 auto 模式'
                      : MODE_LABEL[m]
                  }
                  onClick={() => void handleModeChange(m)}
                >
                  {m === 'read-only'
                    ? '🔒 '
                    : m === 'approve-edits'
                      ? '✋ '
                      : m === 'auto'
                        ? '⚡ '
                        : '🚀 '}
                  {MODE_LABEL[m]}
                </button>
              )
            })}
          </div>
          <MobileContextUsageBadge sessionId={activeSession.id} usageSummary={usageSummary} />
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
                onClick={() => {
                  const targetSessionId = activeSession.id
                  void resumeSession(targetSessionId).catch((err) => {
                    if (mountedRef.current && activeSessionIdRef.current === targetSessionId) {
                      setLocalError(err instanceof Error ? err.message : String(err))
                    }
                  })
                }}
              >
                {isResuming ? '恢复中…' : '一键 Resume 恢复会话'}
              </button>
            </div>
          )}

          {(localError || (sessionError && !recoverableError)) && (
            <div className="mobile-error-banner mobile-dismissible-banner">
              <span>{localError ?? sessionError}</span>
              {sessionLoadError && !localError && (
                <button
                  type="button"
                  className="ghost mobile-link-action-btn"
                  onClick={() => {
                    void loadSession(activeSession.id).catch((err) => {
                      if (mountedRef.current && activeSessionIdRef.current === activeSession.id) {
                        setLocalError(err instanceof Error ? err.message : String(err))
                      }
                    })
                  }}
                >
                  重新同步
                </button>
              )}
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
              onClick={handleLoadEarlier}
            >
              加载更早消息（还有 {paginatedMessages.hiddenCount} 条）
            </button>
          )}

          {messages.length === 0 && !streaming && (
            <div className="mobile-empty-card">暂无对话消息，在下方输入快捷追问开始交互。</div>
          )}

          {paginatedMessages.visible.map((msg) => (
            <MobileMessageCard
              key={msg.id}
              msg={msg}
              expandedCodeBlocks={expandedCodeBlocksByMsg[msg.id]}
              relativeNow={relativeNow}
              readOnlyDegraded={readOnlyDegraded}
              isForking={forkingMessageId === msg.id}
              forkDisabled={forkingMessageId !== null}
              isActiveQuestionMessage={activePendingQuestions?.messageId === msg.id}
              onExpandQuestionDock={() => setQuestionDockCollapsed(false)}
              onForkFromMessage={handleForkFromMessage}
              onSetFeedback={handleSetFeedback}
              onOpenImageLightbox={(img) => {
                setMobileLightboxCopied(false)
                setMobileLightbox(img)
              }}
            />
          ))}

          {streaming && (
            <div className="mobile-msg-card assistant streaming" data-mobile-msg-id="__streaming__">
              <div className="mobile-msg-meta">
                <strong>Agent（{resolveStreamingPhaseLabel(streaming)}）</strong>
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
              {Array.isArray(streaming.steps) && streaming.steps.length > 0 && (
                <AgentStepsCard
                  steps={streaming.steps}
                  explanation={streaming.stepsExplanation}
                  isStreaming
                  compact
                />
              )}
              {streamingHtml ? (
                <div className="md-body" dangerouslySetInnerHTML={{ __html: streamingHtml }} />
              ) : (
                <div className="mobile-muted-hint">等待 Agent 输出…</div>
              )}
            </div>
          )}

          {showMobileRetryCard && trailingRetryContext && (
            <div className="mobile-error-banner" role="status">
              <div>
                <strong>
                  {trailingRetryContext.reason === 'inline-error'
                    ? '本回合因网络或服务异常中断'
                    : trailingRetryContext.reason === 'aborted'
                      ? '上一轮回复已中止'
                      : trailingRetryContext.reason === 'empty-assistant'
                        ? '上一轮回复未生成正文'
                        : '上一条消息尚未收到回复'}
                </strong>
              </div>
              <button
                type="button"
                className="primary mobile-touch-btn"
                style={{ marginTop: 8, display: 'inline-flex', alignItems: 'center', gap: 6 }}
                disabled={retryingTurn || readOnlyDegraded}
                onClick={() => void handleRetryTrailingTurn()}
              >
                {retryingTurn ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <RotateCcw size={14} />
                )}
                <span>{retryingTurn ? '重试中…' : '重试'}</span>
              </button>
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

      {/* Fixed Docked Pending Approval Overlay (separated from scroll stream + two-step guard + collapsible) */}
      {approvals.length > 0 && (
        <section
          className={`mobile-approval-dock ${approvalDockCollapsed ? 'is-collapsed' : ''}`}
          aria-label="待审批浮层"
        >
          <div className="mobile-approval-dock-bar">
            <span className="mobile-approval-dock-title">
              <ShieldAlert size={14} />
              待审批请求（{approvals.length}）
            </span>
            <div className="mobile-approval-dock-bar-right">
              {!approvalDockCollapsed && (
                <span className="mobile-muted-hint mobile-approval-dock-tip">
                  写入与命令放行需二次点击确认
                </span>
              )}
              <button
                type="button"
                className="ghost mobile-approval-collapse-btn"
                aria-expanded={!approvalDockCollapsed}
                onClick={() => setApprovalDockCollapsed((v) => !v)}
              >
                {approvalDockCollapsed ? (
                  <>
                    <ChevronUp size={15} />
                    <span>展开</span>
                  </>
                ) : (
                  <>
                    <ChevronDown size={15} />
                    <span>收起</span>
                  </>
                )}
              </button>
            </div>
          </div>
          {!approvalDockCollapsed && (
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
          )}
        </section>
      )}

      {/* Interactive Ask-Question Dock above mobile composer */}
      {activeStreamingQuestionRequest ? (
        <AgentQuestionDock
          messageId={`req:${activeStreamingQuestionRequest.requestId}`}
          questions={activeStreamingQuestionRequest.questions}
          disabled={readOnlyDegraded}
          collapsed={questionDockCollapsed}
          onCollapsedChange={setQuestionDockCollapsed}
          compact
          onSubmitAnswers={handleSubmitQuestionAnswers}
          onSubmitStructuredAnswers={handleSubmitStreamingQuestionAnswers}
        />
      ) : (
        activePendingQuestions && (
          <AgentQuestionDock
            messageId={activePendingQuestions.messageId}
            questions={activePendingQuestions.questions}
            disabled={isSending || readOnlyDegraded}
            collapsed={questionDockCollapsed}
            onCollapsedChange={setQuestionDockCollapsed}
            compact
            onSubmitAnswers={handleSubmitQuestionAnswers}
            onFocusComposer={() => {
              window.requestAnimationFrame(() => textareaRef.current?.focus())
            }}
          />
        )
      )}

      {/* Vertical Quick Follow-Up Composer (attachments strip + gallery picker + 16px textarea) */}
      <form className="mobile-composer" onSubmit={(e) => void handleSend(e)}>
        {attachments.length > 0 && (
          <div className="mobile-composer-attachments" aria-label="已选图片附件">
            {attachments.map((a) => {
              const thumb = previewUrls[a.id]
              const hideName = shouldHideAttachmentChipName(a.fileName, Boolean(thumb))
              return (
                <button
                  type="button"
                  key={a.id}
                  className={`mobile-attachment-chip${hideName ? ' is-thumb-only' : ''}`}
                  title={a.fileName ? `点击移除 ${a.fileName}` : '点击移除粘贴的图片'}
                  aria-label={a.fileName ? `移除 ${a.fileName}` : '移除粘贴的图片'}
                  onClick={() => removeAttachment(a.id)}
                >
                  {thumb && <img src={thumb} alt="" className="mobile-attachment-thumb" />}
                  {!hideName && <span className="ellipsis mobile-attachment-name">{a.fileName}</span>}
                  <span className="mobile-attachment-remove" aria-hidden="true">×</span>
                </button>
              )
            })}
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
            disabled={readOnlyDegraded || canStopTurn}
            onPointerDown={preventComposerBlur}
            onMouseDown={preventComposerBlur}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus size={19} />
          </button>
          <textarea
            ref={textareaRef}
            rows={1}
            onPaste={handlePaste}
            value={draft}
            disabled={readOnlyDegraded}
            onFocus={handleComposerFocus}
            onBlur={handleComposerBlur}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || composingRef.current) return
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
          {canStopTurn ? (
            <div className="mobile-stop-actions">
              <button
                type="button"
                className="danger mobile-send-btn"
                disabled={readOnlyDegraded || aborting || forceStopping}
                onPointerDown={preventComposerBlur}
                onMouseDown={preventComposerBlur}
                onClick={() => void handleAbortTurn()}
              >
                {aborting ? '停止中…' : '停止'}
              </button>
              <button
                type="button"
                className={`mobile-force-stop-btn${armedForceStop ? ' is-armed' : ''}`}
                disabled={readOnlyDegraded || forceStopping}
                title="软取消失效时强杀主机底层 CLI 进程树并清理运行锁（二次点击确认）"
                onPointerDown={preventComposerBlur}
                onMouseDown={preventComposerBlur}
                onClick={() => void handleForceStop()}
              >
                {forceStopping ? '强杀中…' : armedForceStop ? '确认强杀？' : '强停'}
              </button>
            </div>
          ) : (
            <button
              type="submit"
              className="primary mobile-send-btn"
              disabled={(!draft.trim() && attachments.length === 0) || readOnlyDegraded}
              onPointerDown={preventComposerBlur}
              onMouseDown={preventComposerBlur}
            >
              发送
            </button>
          )}
        </div>
      </form>

      <ModalShell
        open={Boolean(mobileLightbox)}
        onClose={() => setMobileLightbox(null)}
        ariaLabel={mobileLightbox ? `预览图片：${mobileLightbox.fileName}` : '预览图片'}
        cardClassName="composer-lightbox-card"
      >
        {mobileLightbox && (
          <>
            <div className="panel-header composer-lightbox-header">
              <div className="composer-lightbox-title-group">
                <strong className="ellipsis">{mobileLightbox.fileName}</strong>
                {mobileLightbox.size && mobileLightbox.size > 0 ? (
                  <span className="badge">{formatByteSize(mobileLightbox.size)}</span>
                ) : null}
              </div>
              <div className="composer-lightbox-actions">
                <button
                  type="button"
                  className="ghost composer-lightbox-copy-btn"
                  title="复制图片到剪贴板"
                  onClick={() => {
                    void copyImageToClipboard(mobileLightbox.src).then((ok) => {
                      if (!ok) return
                      setMobileLightboxCopied(true)
                      if (mobileLightboxCopyTimerRef.current !== null) {
                        window.clearTimeout(mobileLightboxCopyTimerRef.current)
                      }
                      mobileLightboxCopyTimerRef.current = window.setTimeout(() => {
                        setMobileLightboxCopied(false)
                        mobileLightboxCopyTimerRef.current = null
                      }, 1600)
                    })
                  }}
                >
                  {mobileLightboxCopied ? (
                    <>
                      <Check size={12} style={{ color: 'var(--green)' }} />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy size={12} />
                      <span>复制图片</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭"
                  aria-label="关闭图片预览"
                  onClick={() => setMobileLightbox(null)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="composer-lightbox-body">
              <img
                src={mobileLightbox.src}
                alt={mobileLightbox.fileName}
                className="composer-lightbox-img"
              />
            </div>
          </>
        )}
      </ModalShell>
    </div>
  )
}
