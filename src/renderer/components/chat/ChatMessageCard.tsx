import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  AlertTriangle,
  ArrowLeftRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  CornerUpLeft,
  FileText,
  GitBranchPlus,
  Loader2,
  MessageSquare,
  Minimize2,
  RotateCcw,
  ThumbsDown,
  ThumbsUp
} from 'lucide-react'
import type { EngineId } from '@shared/events'
import type { ChatMessage, ChatMessageFeedback } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import { copyToClipboard } from '../../utils/clipboard'
import {
  analyzeFailedOrRateLimitedTurn,
  extractFileBaseName,
  filterWarningsDedupedWithRootCause,
  formatRelativeMessageTime,
  hasMessageProcessDetails,
  resolveMessageProcessVisibility,
  shouldCollapseUserBubble,
  type InheritedFoldPreference,
  type SearchAutoExpandPatch
} from '../../utils/chatPaneHelpers'
import { formatElapsedDuration } from '../../utils/chatProcessSummary'
import { renderSafeMarkdownHtml, type RenderSafeMarkdownOptions } from '../../utils/safeMarkdown'
import {
  extractMessageQuestions,
  stripQuestionDumpFromContent
} from '../../utils/agentQuestionHelpers'
import { AgentQuestionSummary } from '../AgentQuestionDock'
import { AgentStepsCard } from '../AgentStepsCard'
import {
  MessageAttachmentsGallery,
  type MessageLightboxItem
} from './MessageAttachmentsGallery'
import { ThinkingFold } from './ThinkingFold'
import { type OpenWorkspacePathHandler } from './ToolCallItemView'
import { ToolCallsFold } from './ToolCallsFold'

export const TurnElapsedBadge: React.FC<{
  startedAt: number | undefined
  sessionKey: string | null
}> = memo(({ startedAt, sessionKey }) => {
  const fallbackAnchorRef = useRef<{ key: string | null; at: number }>({
    key: sessionKey,
    at: startedAt ?? Date.now()
  })

  if (startedAt !== undefined) {
    fallbackAnchorRef.current = { key: sessionKey, at: startedAt }
  } else if (fallbackAnchorRef.current.key !== sessionKey) {
    fallbackAnchorRef.current = { key: sessionKey, at: Date.now() }
  }

  const effectiveStart = startedAt ?? fallbackAnchorRef.current.at
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - effectiveStart) / 1000))
  )

  useEffect(() => {
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - effectiveStart) / 1000)))
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [effectiveStart])

  return <span className="turn-elapsed-badge">{formatElapsedDuration(elapsedSec)}</span>
})

const relativeClockListeners = new Set<() => void>()
let relativeClockTimer: number | null = null

function subscribeRelativeClock(listener: () => void): () => void {
  relativeClockListeners.add(listener)
  if (relativeClockTimer === null) {
    relativeClockTimer = window.setInterval(() => {
      for (const fn of relativeClockListeners) {
        fn()
      }
    }, 30_000)
  }
  return () => {
    relativeClockListeners.delete(listener)
    if (relativeClockListeners.size === 0 && relativeClockTimer !== null) {
      window.clearInterval(relativeClockTimer)
      relativeClockTimer = null
    }
  }
}

export const RelativeTimeLabel: React.FC<{ createdAt: number; className?: string }> = memo(
  ({ createdAt, className = 'msg-footer-time' }) => {
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
      return subscribeRelativeClock(() => setNow(Date.now()))
    }, [])

    const label = formatRelativeMessageTime(createdAt, now)
    if (!label) return null
    const fullTime = new Date(createdAt).toLocaleString('zh-CN', { hour12: false })
    return (
      <span className={className} title={fullTime}>
        {label}
      </span>
    )
  }
)

export const ForkArrowIcon: React.FC<{ size?: number }> = ({ size = 14 }) => (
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

function renderMarkdownHtml(md: string, opts?: RenderSafeMarkdownOptions): string {
  return renderSafeMarkdownHtml(md, opts)
}

export interface ChatMessageCardProps {
  msg: ChatMessage
  engine: EngineId
  foldPreference?: InheritedFoldPreference
  globalProcessCollapsed?: boolean
  defaultExpandThinking?: boolean
  defaultExpandTools?: boolean
  searchForceExpand?: SearchAutoExpandPatch | null
  isTrailingErrorTurn?: boolean
  externalErrorMessage?: string | null
  externalErrorCode?: string | null
  onToggleFold?: (
    messageId: string,
    field: 'thinkingOpen' | 'toolsOpen' | 'stepsOpen' | 'showSucceededTools',
    baseline?: {
      thinkingOpen: boolean
      toolsOpen: boolean
      stepsOpen: boolean
      showSucceededTools: boolean
    }
  ) => void
  onToggleTurnProcessFold?: (messageId: string, collapse: boolean) => void
  expandedCodeBlocks?: Record<number, boolean>
  isSearchMatch?: boolean
  isSearchActive?: boolean
  isSearchPulsing?: boolean
  activeSearchQuery?: string | null
  isForking?: boolean
  forkDisabled?: boolean
  isEditResendTarget?: boolean
  isPendingTruncate?: boolean
  isActiveQuestionMessage?: boolean
  onExpandQuestionDock?: () => void
  onReusePrompt?: (msg: ChatMessage) => void
  onRetryTurn?: () => void
  retryDisabled?: boolean
  isRetrying?: boolean
  onForkFromMessage?: (messageId: string) => void
  onForkToWorktreeFromMessage?: (messageId: string) => void
  forkToWorktreeDisabled?: boolean
  forkToWorktreeDisabledReason?: string | null
  onSetFeedback?: (messageId: string, feedback: ChatMessageFeedback | null) => void
  onOpenWorkspacePath?: OpenWorkspacePathHandler
  onInspectSubagent?: (callId: string) => void
  onInspectBackgroundTask?: (callId: string) => void
  visibleBackgroundTaskCallIds?: ReadonlySet<string>
  focusedToolCall?: { callId: string; nonce: number } | null
  onOpenAttachmentLightbox?: (items: MessageLightboxItem[], index: number) => void
  onOpenReferencedSession?: (sessionId: string) => void
}

export const ChatMessageCard: React.FC<ChatMessageCardProps> = memo(
  ({
    msg,
    engine,
    foldPreference,
    globalProcessCollapsed = false,
    defaultExpandThinking = false,
    defaultExpandTools = false,
    searchForceExpand = null,
    isTrailingErrorTurn = false,
    externalErrorMessage = null,
    externalErrorCode = null,
    onToggleFold,
    onToggleTurnProcessFold,
    expandedCodeBlocks,
    isSearchMatch = false,
    isSearchActive = false,
    isSearchPulsing = false,
    activeSearchQuery = null,
    isForking = false,
    forkDisabled = false,
    isEditResendTarget = false,
    isPendingTruncate = false,
    isActiveQuestionMessage = false,
    onExpandQuestionDock,
    onReusePrompt,
    onRetryTurn,
    retryDisabled = false,
    isRetrying = false,
    onForkFromMessage,
    onForkToWorktreeFromMessage,
    forkToWorktreeDisabled = false,
    forkToWorktreeDisabledReason = null,
    onSetFeedback,
    onOpenWorkspacePath,
    onInspectSubagent,
    onInspectBackgroundTask,
    visibleBackgroundTaskCallIds,
    focusedToolCall,
    onOpenAttachmentLightbox,
    onOpenReferencedSession
  }) => {
    const [copied, setCopied] = useState(false)
    const [checkpointOpen, setCheckpointOpen] = useState(
      () => msg.role === 'checkpoint' && Boolean(isSearchActive && activeSearchQuery)
    )
    const [userBubbleExpanded, setUserBubbleExpanded] = useState(
      () => msg.role === 'user' && Boolean(isSearchActive && activeSearchQuery)
    )
    const [isUserBubbleCollapsible, setIsUserBubbleCollapsible] = useState(false)
    const userContentInnerRef = useRef<HTMLDivElement | null>(null)
    const copyTimerRef = useRef<number | null>(null)

    useEffect(() => {
      if (msg.role === 'checkpoint' && isSearchActive && activeSearchQuery) {
        setCheckpointOpen(true)
      }
      if (msg.role === 'user' && isSearchActive && activeSearchQuery) {
        setUserBubbleExpanded(true)
      }
    }, [msg.role, isSearchActive, activeSearchQuery])

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
      }
    }, [])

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

    const displayContent = useMemo(() => {
      if (msg.role === 'checkpoint' && msg.checkpoint) {
        return msg.checkpoint.summaryMarkdown
      }
      if (parsedQuestions.length > 0) {
        return stripQuestionDumpFromContent(msg.content, parsedQuestions)
      }
      return msg.content
    }, [msg.role, msg.checkpoint, msg.content, parsedQuestions])

    const renderedHtml = useMemo(
      () =>
        displayContent
          ? renderMarkdownHtml(displayContent, {
              ...(expandedCodeBlocks ? { expandedCodeBlocks } : {}),
              ...(msg.role === 'user'
                ? { highlightPromptTokens: true, disableSetextHeadings: true }
                : {})
            })
          : '',
      [displayContent, expandedCodeBlocks, msg.role]
    )

    useLayoutEffect(() => {
      if (msg.role !== 'user') {
        setIsUserBubbleCollapsible(false)
        return
      }
      const innerEl = userContentInnerRef.current
      if (!innerEl) {
        setIsUserBubbleCollapsible(false)
        return
      }
      const measure = () => {
        const next = shouldCollapseUserBubble(innerEl.scrollHeight)
        setIsUserBubbleCollapsible((prev) => (prev === next ? prev : next))
      }
      measure()
      if (typeof ResizeObserver === 'undefined') return
      const ro = new ResizeObserver(() => measure())
      ro.observe(innerEl)
      return () => ro.disconnect()
    }, [msg.role, renderedHtml])

    const handleCollapsedUserBubbleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (!isUserBubbleCollapsible || userBubbleExpanded) return
        const target = e.target as HTMLElement | null
        if (target?.closest('a, button, input, textarea, .msg-attachments-grid')) return
        const selection = window.getSelection?.()
        if (selection && selection.toString().trim().length > 0) return
        setUserBubbleExpanded(true)
      },
      [isUserBubbleCollapsible, userBubbleExpanded]
    )

    const failedAnalysis = useMemo(
      () =>
        analyzeFailedOrRateLimitedTurn(msg, {
          isTrailingErrorTurn,
          externalErrorMessage,
          externalErrorCode
        }),
      [msg, isTrailingErrorTurn, externalErrorMessage, externalErrorCode]
    )

    const keyedWarnings = useMemo(() => {
      const visibleWarnings = filterWarningsDedupedWithRootCause(
        msg.warnings,
        failedAnalysis.isFailedOrRateLimited ? failedAnalysis.rootCauseSummary : null
      )
      if (visibleWarnings.length === 0) return []
      const seen = new Map<string, number>()
      return visibleWarnings.map((text) => {
        const count = (seen.get(text) ?? 0) + 1
        seen.set(text, count)
        return { key: `${msg.id}:warn:${text}:${count}`, text }
      })
    }, [msg.id, msg.warnings, failedAnalysis.isFailedOrRateLimited, failedAnalysis.rootCauseSummary])

    const searchRowClass = `${isSearchMatch ? ' is-search-match' : ''}${
      isSearchActive ? ' is-search-active' : ''
    }${isSearchPulsing ? ' is-search-pulse' : ''}${
      isEditResendTarget ? ' is-edit-target' : ''
    }${isPendingTruncate ? ' is-pending-truncate' : ''}`

    const handleCopy = async () => {
      const ok = await copyToClipboard(msg.content)
      if (!ok) {
        pushToast({
          tone: 'error',
          message: '复制消息失败：剪贴板不可用'
        })
        return
      }
      setCopied(true)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 1600)
    }

    const hasProcessDetails = hasMessageProcessDetails(msg)
    const processVisibility = useMemo(
      () =>
        resolveMessageProcessVisibility({
          msg,
          foldPreference,
          globalProcessCollapsed,
          defaultExpandThinking,
          defaultExpandTools,
          failedAnalysis,
          searchForceExpand
        }),
      [
        msg,
        foldPreference,
        globalProcessCollapsed,
        defaultExpandThinking,
        defaultExpandTools,
        failedAnalysis,
        searchForceExpand
      ]
    )

    const currentFoldBaseline = useMemo(
      () => ({
        thinkingOpen: processVisibility.thinkingOpen,
        toolsOpen: processVisibility.toolsOpen,
        stepsOpen: processVisibility.stepsOpen,
        showSucceededTools: !processVisibility.collapseSucceededTools
      }),
      [
        processVisibility.thinkingOpen,
        processVisibility.toolsOpen,
        processVisibility.stepsOpen,
        processVisibility.collapseSucceededTools
      ]
    )

    const handleToggleThinking = useCallback(() => {
      onToggleFold?.(msg.id, 'thinkingOpen', currentFoldBaseline)
    }, [msg.id, onToggleFold, currentFoldBaseline])

    const handleToggleTools = useCallback(() => {
      onToggleFold?.(msg.id, 'toolsOpen', currentFoldBaseline)
    }, [msg.id, onToggleFold, currentFoldBaseline])

    const handleToggleSteps = useCallback(() => {
      onToggleFold?.(msg.id, 'stepsOpen', currentFoldBaseline)
    }, [msg.id, onToggleFold, currentFoldBaseline])

    const handleToggleSucceededTools = useCallback(() => {
      onToggleFold?.(msg.id, 'showSucceededTools', currentFoldBaseline)
    }, [msg.id, onToggleFold, currentFoldBaseline])

    const timeLabel = new Date(msg.createdAt).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit'
    })

    if (msg.role === 'checkpoint' && msg.checkpoint) {
      const checkpointFileName = extractFileBaseName(msg.checkpoint.filePath)
      return (
        <div className={`msg-row checkpoint${searchRowClass}`}>
          <div className="msg-card checkpoint">
            <div className="msg-meta">
              <span className="checkpoint-meta-title">
                <Minimize2 size={12} />
                <strong>Checkpoint {msg.checkpoint.checkpointId}</strong>
              </span>
              <span>{msg.checkpoint.triggerReason}</span>
            </div>
            <div className={`fold-box checkpoint-fold${checkpointOpen ? ' is-open' : ''}`}>
              <button
                type="button"
                className="fold-trigger"
                aria-expanded={checkpointOpen}
                title={msg.checkpoint.filePath}
                onClick={() => setCheckpointOpen((v) => !v)}
              >
                <ChevronRight size={12} className={`fold-chevron${checkpointOpen ? ' open' : ''}`} />
                <FileText size={12} style={{ color: 'var(--purple)', flexShrink: 0 }} />
                <span className="fold-title">查看已落盘 Checkpoint 摘要</span>
                <span className="fold-preview ellipsis">{checkpointFileName}</span>
              </button>
              {checkpointOpen && (
                <div
                  className="md-body checkpoint-fold-body"
                  data-code-scope-id={msg.id}
                  dangerouslySetInnerHTML={{ __html: renderedHtml }}
                />
              )}
            </div>
          </div>
        </div>
      )
    }

    if (msg.role === 'user') {
      const isCollapsed = isUserBubbleCollapsible && !userBubbleExpanded
      const isExpanded = isUserBubbleCollapsible && userBubbleExpanded
      return (
        <div className={`msg-row user${msg.steered ? ' is-steered' : ''}${searchRowClass}`}>
          <div
            className={`msg-bubble-user${isUserBubbleCollapsible ? ' is-collapsible' : ''}${
              isCollapsed ? ' is-collapsed' : ''
            }${isExpanded ? ' is-expanded' : ''}`}
            onClick={isCollapsed ? handleCollapsedUserBubbleClick : undefined}
          >
            {msg.referencedSessions && msg.referencedSessions.length > 0 && (
              <div className="msg-user-session-refs" aria-label="引用的历史对话">
                {msg.referencedSessions.map((ref) => {
                  const engLabel =
                    ref.engine === 'agy' ? 'AGY' : ref.engine === 'codex' ? 'Codex' : 'WorkBuddy'
                  const tip = ref.projectName
                    ? `点击跳转至引用对话：${ref.title}（${ref.projectName} · ${engLabel}）`
                    : `点击跳转至引用对话：${ref.title}（${engLabel}）`
                  return (
                    <button
                      key={ref.sessionId}
                      type="button"
                      className="msg-user-session-ref-chip"
                      title={tip}
                      onClick={(e) => {
                        e.stopPropagation()
                        onOpenReferencedSession?.(ref.sessionId)
                      }}
                    >
                      <MessageSquare size={11} />
                      <span className="ellipsis">{ref.title}</span>
                      <span className={`msg-user-session-ref-engine is-${ref.engine}`}>
                        {engLabel}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
            {msg.attachments && msg.attachments.length > 0 && (
              <MessageAttachmentsGallery
                sessionId={msg.sessionId}
                attachments={msg.attachments}
                onOpenLightbox={onOpenAttachmentLightbox}
              />
            )}
            <div
              className={`msg-user-content${isUserBubbleCollapsible ? ' is-collapsible' : ''}${
                isCollapsed ? ' is-collapsed' : ''
              }${isExpanded ? ' is-expanded' : ''}`}
            >
              <div
                ref={userContentInnerRef}
                className="md-body"
                data-code-scope-id={msg.id}
                dangerouslySetInnerHTML={{ __html: renderedHtml }}
              />
            </div>
          </div>
          <div className="msg-user-footer">
            <div className={`msg-user-actions${copied ? ' is-visible' : ''}`}>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title={copied ? '已复制' : '复制内容'}
                aria-label={copied ? '已复制' : '复制内容'}
                onClick={() => void handleCopy()}
              >
                {copied ? <Check size={12} style={{ color: 'var(--green)' }} /> : <Copy size={12} />}
              </button>
              {onReusePrompt && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title="填回输入框编辑重发"
                  aria-label="填回输入框编辑重发"
                  onClick={() => onReusePrompt(msg)}
                >
                  <CornerUpLeft size={12} />
                </button>
              )}
            </div>
            {isUserBubbleCollapsible && (
              <button
                type="button"
                className={`msg-user-expand-btn${userBubbleExpanded ? ' is-expanded' : ''}`}
                aria-expanded={userBubbleExpanded}
                title={userBubbleExpanded ? '收起消息内容' : '展开全部消息内容'}
                onClick={() => setUserBubbleExpanded((v) => !v)}
              >
                {userBubbleExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                <span>{userBubbleExpanded ? '收起' : '展开'}</span>
              </button>
            )}
            {msg.steered && (
              <span
                className="msg-steered-badge"
                title="此指令在回合运行中无损注入，已于下一步推理生效"
              >
                运行中补充
              </span>
            )}
            <span className="msg-user-time">{timeLabel}</span>
          </div>
        </div>
      )
    }

    if (msg.role === 'system') {
      return (
        <div className={`msg-row system${searchRowClass}`}>
          <div className="msg-card system">
            <div className="msg-header">
              <div className="msg-header-left">
                <span className="msg-avatar system">
                  <ArrowLeftRight size={11} />
                </span>
                <strong style={{ color: 'var(--tone-info-text)' }}>跨引擎交接上下文</strong>
                <span>· {timeLabel}</span>
              </div>
            </div>
            <div
              className="md-body"
              data-code-scope-id={msg.id}
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          </div>
        </div>
      )
    }

    return (
      <div className={`msg-row assistant${searchRowClass}`}>
        <div className="msg-article-assistant">
          <div className="msg-header">
            <div className="msg-header-left">
              <span className={`msg-avatar ${engine}`}>
                <Bot size={12} />
              </span>
              <strong style={{ color: 'var(--text-0)', fontSize: 12 }}>
                {engine === 'agy'
                  ? 'Antigravity'
                  : engine === 'codex'
                    ? 'Codex'
                    : 'WorkBuddy'}
              </strong>
              <span>{timeLabel}</span>
              {typeof msg.durationMs === 'number' && msg.durationMs > 0 && (
                <span className="msg-duration-meta">
                  · {formatElapsedDuration(Math.max(1, Math.round(msg.durationMs / 1000)))}
                </span>
              )}
            </div>
            <div className="msg-actions">
              {hasProcessDetails && onToggleTurnProcessFold && (
                <button
                  type="button"
                  className={`ghost msg-process-toggle-btn${processVisibility.isTurnProcessCollapsed ? '' : ' is-expanded'}`}
                  aria-expanded={!processVisibility.isTurnProcessCollapsed}
                  title={
                    processVisibility.isTurnProcessCollapsed
                      ? '展开本轮思考、工具调用与步骤细节'
                      : '折叠本轮思考、工具调用与步骤细节'
                  }
                  onClick={() =>
                    onToggleTurnProcessFold(msg.id, !processVisibility.isTurnProcessCollapsed)
                  }
                >
                  {processVisibility.isTurnProcessCollapsed ? (
                    <ChevronsUpDown size={11} />
                  ) : (
                    <ChevronsDownUp size={11} />
                  )}
                  <span>{processVisibility.isTurnProcessCollapsed ? '展开过程' : '收起过程'}</span>
                </button>
              )}
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="复制 Markdown"
                onClick={() => void handleCopy()}
              >
                {copied ? <Check size={12} style={{ color: 'var(--green)' }} /> : <Copy size={12} />}
              </button>
            </div>
          </div>

          {failedAnalysis.isFailedOrRateLimited && failedAnalysis.rootCauseSummary && (
            <div
              className={`msg-root-cause-banner${failedAnalysis.kind === 'rate-limit' ? ' is-rate-limit' : ''}`}
              role="alert"
            >
              <AlertTriangle size={13} style={{ flexShrink: 0 }} />
              <span className="msg-root-cause-badge">
                {failedAnalysis.kind === 'rate-limit' ? '触达限额' : '回合异常'}
              </span>
              <span className="msg-root-cause-text">{failedAnalysis.rootCauseSummary}</span>
            </div>
          )}

          {keyedWarnings.length > 0 && (
            <div className="msg-warnings-box">
              {keyedWarnings.map((item) => (
                <div key={item.key} className="msg-warning-item">
                  <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                  <span>{item.text}</span>
                </div>
              ))}
            </div>
          )}

          {msg.thinking && (
            <ThinkingFold
              thinking={msg.thinking}
              open={onToggleFold ? processVisibility.thinkingOpen : undefined}
              onToggle={onToggleFold ? handleToggleThinking : undefined}
              defaultOpen={processVisibility.thinkingOpen}
            />
          )}

          {msg.toolCalls && msg.toolCalls.length > 0 && (
            <ToolCallsFold
              toolCalls={msg.toolCalls}
              open={onToggleFold ? processVisibility.toolsOpen : undefined}
              onToggle={onToggleFold ? handleToggleTools : undefined}
              defaultOpen={processVisibility.toolsOpen}
              collapseSucceededTools={processVisibility.collapseSucceededTools}
              onToggleSucceededTools={onToggleFold ? handleToggleSucceededTools : undefined}
              searchHighlightQuery={isSearchActive ? activeSearchQuery : null}
              onOpenWorkspacePath={onOpenWorkspacePath}
              onInspectSubagent={onInspectSubagent}
              onInspectBackgroundTask={onInspectBackgroundTask}
              visibleBackgroundTaskCallIds={visibleBackgroundTaskCallIds}
              focusedToolCall={focusedToolCall}
            />
          )}

          {msg.steps && msg.steps.length > 0 && (
            <AgentStepsCard
              steps={msg.steps}
              explanation={msg.stepsExplanation}
              collapsed={!processVisibility.stepsOpen}
              onToggle={onToggleFold ? handleToggleSteps : undefined}
            />
          )}

          {(renderedHtml.length > 0 || parsedQuestions.length === 0) && (
            <div
              className="md-body"
              data-code-scope-id={msg.id}
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          )}

          {parsedQuestions.length > 0 && (
            <AgentQuestionSummary
              questions={parsedQuestions}
              isActivePending={isActiveQuestionMessage}
              onExpandPendingDock={onExpandQuestionDock}
            />
          )}

          <div className="msg-assistant-footer" aria-label="回复操作">
            <button
              type="button"
              className={`msg-footer-icon-btn${copied ? ' is-copied' : ''}`}
              title={copied ? '已复制 Markdown' : '复制回复 Markdown'}
              aria-label={copied ? '已复制回复' : '复制回复'}
              onClick={() => void handleCopy()}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
            {onRetryTurn && (
              <button
                type="button"
                className="msg-footer-icon-btn"
                title="重试本轮消息"
                aria-label="重试本轮消息"
                disabled={retryDisabled || isRetrying}
                onClick={onRetryTurn}
              >
                {isRetrying ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />}
              </button>
            )}
            {onForkFromMessage && (
              <button
                type="button"
                className="msg-footer-icon-btn"
                title="从此处分叉新对话"
                aria-label="从此处分叉新对话"
                disabled={forkDisabled || isForking}
                onClick={() => onForkFromMessage(msg.id)}
              >
                {isForking ? <Loader2 size={14} className="spin" /> : <ForkArrowIcon size={14} />}
              </button>
            )}
            {onForkToWorktreeFromMessage && (
              <button
                type="button"
                className="msg-footer-icon-btn"
                title={forkToWorktreeDisabledReason ?? 'Fork 到新 Worktree…'}
                aria-label="Fork 到新 Worktree"
                disabled={forkDisabled || isForking || forkToWorktreeDisabled}
                onClick={() => onForkToWorktreeFromMessage(msg.id)}
              >
                <GitBranchPlus size={14} />
              </button>
            )}
            {onSetFeedback && (
              <>
                <button
                  type="button"
                  className={`msg-footer-icon-btn${msg.feedback === 'up' ? ' is-active-up' : ''}`}
                  title={msg.feedback === 'up' ? '取消点赞' : '有帮助'}
                  aria-label={msg.feedback === 'up' ? '取消点赞' : '点赞回复'}
                  aria-pressed={msg.feedback === 'up'}
                  onClick={() => onSetFeedback(msg.id, msg.feedback === 'up' ? null : 'up')}
                >
                  <ThumbsUp size={14} />
                </button>
                <button
                  type="button"
                  className={`msg-footer-icon-btn${msg.feedback === 'down' ? ' is-active-down' : ''}`}
                  title={msg.feedback === 'down' ? '取消点踩' : '需改进'}
                  aria-label={msg.feedback === 'down' ? '取消点踩' : '点踩回复'}
                  aria-pressed={msg.feedback === 'down'}
                  onClick={() => onSetFeedback(msg.id, msg.feedback === 'down' ? null : 'down')}
                >
                  <ThumbsDown size={14} />
                </button>
              </>
            )}
            <RelativeTimeLabel createdAt={msg.createdAt} />
          </div>
        </div>
      </div>
    )
  }
)
