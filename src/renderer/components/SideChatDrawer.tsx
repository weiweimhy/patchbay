import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import '../styles/03-chat-markdown.css'
import '../styles/04-composer-core.css'
import '../styles/05-composer-extensions.css'
import '../styles/09-home-approvals-workflow.css'
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpRight,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  CornerDownRight,
  FileDiff,
  Loader2,
  Lock,
  MessagesSquare,
  RotateCcw,
  Shield,
  Sparkles,
  Square,
  Wrench,
  X,
  XCircle
} from 'lucide-react'
import type { UnifiedMode } from '@shared/events'
import type { ChatMessage, PendingApproval, Project, Session } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  analyzeFailedOrRateLimitedTurn,
  classifySessionDiffRefreshTrigger,
  filterWarningsDedupedWithRootCause,
  LIVE_DIFF_REFRESH_DEBOUNCE_MS,
  SIDE_USER_BUBBLE_COLLAPSED_MAX_HEIGHT,
  shouldCollapseUserBubble,
  summarizePendingSessionDiffs
} from '../utils/chatPaneHelpers'
import {
  extractMessageQuestions,
  findActivePendingQuestions,
  stripQuestionDumpFromContent
} from '../utils/agentQuestionHelpers'
import {
  classifyComposerDragTransfer,
  insertTextAtDraftSelection,
  normalizeDraggedFileHrefToReference,
  parseChatDraggedFilePayload,
  parseChatDraggedTextPayload,
  PATCHBAY_CHAT_FILE_MIME,
  PATCHBAY_CHAT_TEXT_MIME,
  shouldResolveDraggedFileInWorkspace
} from '../utils/chatDragHelpers'
import { appendFileReferencesToDraft } from '../utils/composerHelpers'
import { copyToClipboard } from '../utils/clipboard'
import {
  buildQuotePreview,
  composePromptWithQuotes,
  createChatQuoteItem,
  deriveSideChatTitle,
  formatQuoteRoleLabel,
  isSideChatSession,
  QUICK_SIDE_CHAT_PROMPTS,
  SIDE_CHAT_SESSION_TAG,
  stripInternalSessionTags,
  type ChatQuoteItem
} from '../utils/chatSelectionHelpers'
import { resolveStreamingPhaseLabel } from '../utils/chatProcessSummary'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import {
  buildSideChatSummaryQuote,
  SIDE_CHAT_DEFAULT_WIDTH,
  SIDE_CHAT_MAX_WIDTH,
  SIDE_CHAT_MIN_WIDTH,
  useSideChatStore
} from '../utils/sideChatStore'
import { AgentQuestionDock, AgentQuestionSummary } from './AgentQuestionDock'
import { AgentStepsCard } from './AgentStepsCard'

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_APPROVALS: PendingApproval[] = []
const SIDE_STREAMING_THROTTLE_MS = 80

function useThrottledSideStreamingText(text: string, intervalMs = SIDE_STREAMING_THROTTLE_MS): string {
  const [rendered, setRendered] = useState(text)
  const lastUpdatedAtRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const latestTextRef = useRef(text)
  latestTextRef.current = text

  useEffect(() => {
    // Immediate sync when stream clears or resets to a shorter turn
    if (!text || text.length < rendered.length) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastUpdatedAtRef.current = text ? Date.now() : 0
      setRendered(text)
      return
    }

    const now = Date.now()
    const elapsed = now - lastUpdatedAtRef.current
    if (lastUpdatedAtRef.current === 0 || elapsed >= intervalMs) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastUpdatedAtRef.current = now
      setRendered(text)
      return
    }

    if (timerRef.current === null) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        lastUpdatedAtRef.current = Date.now()
        setRendered(latestTextRef.current)
      }, Math.max(0, intervalMs - elapsed))
    }
  }, [text, intervalMs, rendered.length])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  return text ? rendered : ''
}

interface SideChatMessageRowProps {
  msg: ChatMessage
  engine: Session['engine']
  mode: UnifiedMode
  thinkOpen: boolean
  toolsOpen: boolean
  isCopied: boolean
  isTrailingErrorTurn?: boolean
  externalErrorMessage?: string | null
  externalErrorCode?: string | null
  isActiveQuestionMessage?: boolean
  retryDisabled?: boolean
  onToggleThinking: (msgId: string) => void
  onToggleTools: (msgId: string) => void
  onCopy: (msg: ChatMessage) => void
  onQuoteToMain: (msg: ChatMessage) => void
  onExpandQuestionDock?: () => void
  onRetry?: (opts?: { forceMode?: UnifiedMode }) => void
}

const SideChatMessageRow: React.FC<SideChatMessageRowProps> = React.memo(
  ({
    msg,
    engine,
    mode,
    thinkOpen,
    toolsOpen,
    isCopied,
    isTrailingErrorTurn,
    externalErrorMessage,
    externalErrorCode,
    isActiveQuestionMessage = false,
    retryDisabled = false,
    onToggleThinking,
    onToggleTools,
    onCopy,
    onQuoteToMain,
    onExpandQuestionDock,
    onRetry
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
    const displayContent = useMemo(() => {
      if (msg.role === 'assistant' && parsedQuestions.length > 0) {
        return stripQuestionDumpFromContent(msg.content, parsedQuestions)
      }
      return msg.content
    }, [msg.role, msg.content, parsedQuestions])
    const html = useMemo(
      () =>
        displayContent
          ? renderSafeMarkdownHtml(
              displayContent,
              msg.role === 'user'
                ? { highlightPromptTokens: true, disableSetextHeadings: true }
                : undefined
            )
          : '',
      [displayContent, msg.role]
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
    const userInnerRef = useRef<HTMLDivElement | null>(null)
    const [userExpanded, setUserExpanded] = useState(false)
    const [userCollapsible, setUserCollapsible] = useState(false)

    useLayoutEffect(() => {
      if (msg.role !== 'user') {
        setUserCollapsible(false)
        return
      }
      const el = userInnerRef.current
      if (!el) {
        setUserCollapsible(false)
        return
      }
      const measure = () => {
        const next = shouldCollapseUserBubble(el.scrollHeight, SIDE_USER_BUBBLE_COLLAPSED_MAX_HEIGHT)
        setUserCollapsible((prev) => (prev === next ? prev : next))
      }
      measure()
      if (typeof ResizeObserver === 'undefined') return
      const ro = new ResizeObserver(() => measure())
      ro.observe(el)
      return () => ro.disconnect()
    }, [msg.role, html])

    const handleCollapsedClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (!userCollapsible || userExpanded) return
        const target = e.target as HTMLElement | null
        if (target?.closest('a, button, input, textarea')) return
        const selection = window.getSelection?.()
        if (selection && selection.toString().trim().length > 0) return
        setUserExpanded(true)
      },
      [userCollapsible, userExpanded]
    )

    if (msg.role === 'user') {
      const isCollapsed = userCollapsible && !userExpanded
      const isExpanded = userCollapsible && userExpanded
      return (
        <div className="side-msg-row user">
          <div
            className={`side-msg-bubble-user${userCollapsible ? ' is-collapsible' : ''}${
              isCollapsed ? ' is-collapsed' : ''
            }${isExpanded ? ' is-expanded' : ''}`}
            onClick={isCollapsed ? handleCollapsedClick : undefined}
          >
            <div
              className={`side-msg-user-content${userCollapsible ? ' is-collapsible' : ''}${
                isCollapsed ? ' is-collapsed' : ''
              }${isExpanded ? ' is-expanded' : ''}`}
            >
              <div
                ref={userInnerRef}
                className="md-body"
                dangerouslySetInnerHTML={{ __html: html }}
              />
            </div>
          </div>
          {userCollapsible && (
            <button
              type="button"
              className={`msg-user-expand-btn side-msg-user-expand-btn${userExpanded ? ' is-expanded' : ''}`}
              aria-expanded={userExpanded}
              title={userExpanded ? '收起消息内容' : '展开全部消息内容'}
              onClick={() => setUserExpanded((v) => !v)}
            >
              {userExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              <span>{userExpanded ? '收起' : '展开'}</span>
            </button>
          )}
        </div>
      )
    }

    const hasTextContent = displayContent.trim().length > 0
    const isEmptyAssistantReply = !hasTextContent && parsedQuestions.length === 0
    const hasReadOnlyBlockWarning = Boolean(
      msg.warnings?.some((w) => w.includes('只读模式锁'))
    )
    const hasExplainedAnomaly = failedAnalysis.isFailedOrRateLimited || keyedWarnings.length > 0

    return (
      <div className="side-msg-row assistant">
        <div className="side-msg-assistant-head">
          <span className={`msg-avatar ${engine}`}>
            <Bot size={11} />
          </span>
          <strong>{engine === 'agy' ? 'Antigravity' : 'Codex'}</strong>
        </div>

        {failedAnalysis.isFailedOrRateLimited && failedAnalysis.rootCauseSummary && (
          <div
            className={`msg-root-cause-banner side-root-cause-banner${
              failedAnalysis.kind === 'rate-limit' ? ' is-rate-limit' : ''
            }`}
            role="alert"
          >
            <AlertTriangle size={12} style={{ flexShrink: 0 }} />
            <span className="msg-root-cause-badge">
              {failedAnalysis.kind === 'rate-limit' ? '触达限额' : '回合异常'}
            </span>
            <span className="msg-root-cause-text">{failedAnalysis.rootCauseSummary}</span>
          </div>
        )}

        {keyedWarnings.length > 0 && (
          <div className="msg-warnings-box side-warnings-box">
            {keyedWarnings.map((item) => (
              <div key={item.key} className="msg-warning-item">
                <AlertTriangle size={11} style={{ flexShrink: 0 }} />
                <span>{item.text}</span>
              </div>
            ))}
          </div>
        )}

        {msg.thinking && (
          <div className={`side-fold${thinkOpen ? ' is-open' : ''}`}>
            <button
              type="button"
              className="side-fold-trigger"
              onClick={() => onToggleThinking(msg.id)}
            >
              <ChevronRight size={11} className={`fold-chevron${thinkOpen ? ' open' : ''}`} />
              <Brain size={11} />
              <span>思考过程</span>
            </button>
            {thinkOpen && <pre className="side-fold-pre">{msg.thinking}</pre>}
          </div>
        )}

        {msg.toolCalls && msg.toolCalls.length > 0 && (
          <div className={`side-fold${toolsOpen ? ' is-open' : ''}`}>
            <button
              type="button"
              className="side-fold-trigger"
              onClick={() => onToggleTools(msg.id)}
            >
              <ChevronRight size={11} className={`fold-chevron${toolsOpen ? ' open' : ''}`} />
              <Wrench size={11} />
              <span>{msg.toolCalls.length} 次工具调用</span>
            </button>
            {toolsOpen && (
              <div className="side-fold-tools">
                {msg.toolCalls.map((tc) => {
                  const preview = tc.outputPreview?.trim()
                  return (
                    <div key={tc.callId} className="side-tool-item">
                      <div className="side-tool-row" title={tc.name}>
                        <span
                          className={`side-tool-status is-${tc.status === 'running' ? 'done' : tc.status}`}
                        />
                        <span className="ellipsis">{tc.name}</span>
                      </div>
                      {preview && (
                        <div
                          className={`side-tool-preview${tc.status === 'error' ? ' is-error' : ''}`}
                          title={preview}
                        >
                          {preview.replace(/\s+/g, ' ').slice(0, 180)}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {msg.steps && msg.steps.length > 0 && (
          <AgentStepsCard steps={msg.steps} explanation={msg.stepsExplanation} />
        )}

        {hasTextContent && (
          <div className="md-body side-md-body" dangerouslySetInnerHTML={{ __html: html }} />
        )}

        {parsedQuestions.length > 0 && (
          <AgentQuestionSummary
            questions={parsedQuestions}
            isActivePending={isActiveQuestionMessage}
            onExpandPendingDock={onExpandQuestionDock}
          />
        )}

        {isEmptyAssistantReply && (
          <div className="side-empty-reply-card" role="status">
            <div className="side-empty-reply-text">
              <AlertTriangle size={12} style={{ flexShrink: 0 }} />
              <span>
                {hasExplainedAnomaly
                  ? '本轮未输出回答正文即结束，可重试或调整模式后继续追问。'
                  : '模型完成处理后未输出回答正文即提前结束，可点击重试或继续追问。'}
              </span>
            </div>
            {onRetry && (
              <div className="side-empty-reply-actions">
                <button
                  type="button"
                  className="side-empty-reply-btn"
                  disabled={retryDisabled}
                  onClick={() => onRetry()}
                >
                  <RotateCcw size={11} />
                  <span>重试</span>
                </button>
                {mode === 'read-only' && hasReadOnlyBlockWarning && (
                  <button
                    type="button"
                    className="side-empty-reply-btn is-primary"
                    disabled={retryDisabled}
                    onClick={() => onRetry({ forceMode: 'approve-edits' })}
                  >
                    <Shield size={11} />
                    <span>切至审批重试</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {(hasTextContent || (onRetry && !isEmptyAssistantReply)) && (
          <div className="side-msg-footer">
            {hasTextContent && (
              <>
                <button
                  type="button"
                  className={`side-msg-action-btn${isCopied ? ' is-copied' : ''}`}
                  title={isCopied ? '已复制' : '复制回复'}
                  onClick={() => onCopy(msg)}
                >
                  {isCopied ? <Check size={12} /> : <Copy size={12} />}
                  <span>{isCopied ? '已复制' : '复制'}</span>
                </button>
                <button
                  type="button"
                  className="side-msg-action-btn"
                  title="将此回复引用回主对话输入框"
                  onClick={() => onQuoteToMain(msg)}
                >
                  <CornerDownRight size={12} />
                  <span>引用回主对话</span>
                </button>
              </>
            )}
            {onRetry && !isEmptyAssistantReply && (
              <button
                type="button"
                className="side-msg-action-btn"
                title="重试本轮侧边提问"
                disabled={retryDisabled}
                onClick={() => onRetry()}
              >
                <RotateCcw size={12} />
                <span>重试</span>
              </button>
            )}
          </div>
        )}
      </div>
    )
  }
)
SideChatMessageRow.displayName = 'SideChatMessageRow'

export interface SideChatDrawerProps {
  mainSession: Session
  mainProject: Project | null
  mainMessages: ChatMessage[]
  onAddQuoteToMainChat: (quote: ChatQuoteItem) => void
  onMarkdownLinkClick: (e: React.MouseEvent<HTMLDivElement>) => void
  onMarkdownDragStart?: (e: React.DragEvent<HTMLDivElement>) => void
  onMarkdownContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void
}

export const SideChatDrawer: React.FC<SideChatDrawerProps> = ({
  mainSession,
  mainProject,
  mainMessages,
  onAddQuoteToMainChat,
  onMarkdownLinkClick,
  onMarkdownDragStart,
  onMarkdownContextMenu
}) => {
  const thread = useSideChatStore((s) => s.byMainSession[mainSession.id])
  const drawerWidth = useSideChatStore((s) => s.drawerWidth)
  const setOpen = useSideChatStore((s) => s.setOpen)
  const setDraft = useSideChatStore((s) => s.setDraft)
  const removeQuote = useSideChatStore((s) => s.removeQuote)
  const clearQuotes = useSideChatStore((s) => s.clearQuotes)
  const setMode = useSideChatStore((s) => s.setMode)
  const bindSideSession = useSideChatStore((s) => s.bindSideSession)
  const resetThread = useSideChatStore((s) => s.resetThread)
  const consumePendingAutoPrompt = useSideChatStore((s) => s.consumePendingAutoPrompt)
  const setDrawerWidth = useSideChatStore((s) => s.setDrawerWidth)

  const sessions = useWorkspaceStore((s) => s.sessions)
  const selectedProjectId = useWorkspaceStore((s) => s.selectedProjectId)
  const selectProject = useWorkspaceStore((s) => s.selectProject)
  const refreshWorkspace = useWorkspaceStore((s) => s.refreshWorkspace)
  const selectSession = useWorkspaceStore((s) => s.selectSession)
  const refreshSessionDiffs = useWorkbenchStore((s) => s.refreshSessionDiffs)
  const openDiffTab = useWorkbenchStore((s) => s.openDiffTab)

  const loadSession = useChatStore((s) => s.loadSession)
  const sendPrompt = useChatStore((s) => s.sendPrompt)
  const abortTurn = useChatStore((s) => s.abortTurn)
  const respondApproval = useChatStore((s) => s.respondApproval)
  const respondUserInput = useChatStore((s) => s.respondUserInput)
  const setSessionMode = useChatStore((s) => s.setMode)

  const isOpen = Boolean(thread?.open)
  const sideSessionId = thread?.sideSessionId ?? null
  const activeSideId = isOpen ? sideSessionId : null
  const baseMessageCount = thread?.baseMessageCount ?? 0
  const quotes = useMemo(() => thread?.quotes ?? [], [thread?.quotes])
  const draft = thread?.draft ?? ''
  const mode: UnifiedMode = thread?.mode ?? 'read-only'
  const focusSignal = thread?.focusSignal ?? 0

  const rawSideMessagesFromStore = useChatStore((s) =>
    activeSideId ? s.messagesBySession[activeSideId] : undefined
  )
  const streaming = useChatStore((s) =>
    activeSideId ? s.streamingBySession[activeSideId] : undefined
  )
  const isSending = useChatStore((s) =>
    activeSideId ? Boolean(s.sendingBySession[activeSideId]) : false
  )
  const approvalsFromStore = useChatStore((s) =>
    activeSideId ? s.approvalsBySession[activeSideId] : undefined
  )
  const errorText = useChatStore((s) =>
    activeSideId ? s.errorBySession[activeSideId] ?? null : null
  )
  const recoverableError = useChatStore((s) =>
    activeSideId ? s.recoverableErrorBySession[activeSideId] ?? null : null
  )
  const sideSessionDiffs = useWorkbenchStore((s) =>
    activeSideId ? s.sessionDiffsBySession[activeSideId] : undefined
  )

  const sideSession = useMemo(
    () => (sideSessionId ? sessions.find((s) => s.id === sideSessionId) ?? null : null),
    [sessions, sideSessionId]
  )

  const rawSideMessages = rawSideMessagesFromStore ?? EMPTY_MESSAGES
  const sideMessages = useMemo(
    () => (baseMessageCount > 0 ? rawSideMessages.slice(baseMessageCount) : rawSideMessages),
    [rawSideMessages, baseMessageCount]
  )
  const threadSummaryQuote = useMemo(
    () => buildSideChatSummaryQuote(sideMessages),
    [sideMessages]
  )
  const pendingAutoPrompt = thread?.pendingAutoPrompt ?? null
  const approvals = approvalsFromStore ?? EMPTY_APPROVALS

  const [creatingSession, setCreatingSession] = useState(false)
  const [openingSideReview, setOpeningSideReview] = useState(false)

  const sidePendingDiffs = useMemo(
    () => summarizePendingSessionDiffs(sideSessionDiffs),
    [sideSessionDiffs]
  )

  useEffect(() => {
    if (!isOpen || !sideSessionId) return
    void refreshSessionDiffs(sideSessionId)
  }, [isOpen, sideSessionId, refreshSessionDiffs])

  useEffect(() => {
    if (!isOpen || !sideSessionId) return
    let liveTimer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = transport.subscribeSessionEvents((envelope) => {
      if (envelope.sessionId !== sideSessionId) return
      const trigger = classifySessionDiffRefreshTrigger(envelope.event)
      if (!trigger) return
      if (trigger === 'immediate') {
        if (liveTimer !== null) {
          clearTimeout(liveTimer)
          liveTimer = null
        }
        void refreshSessionDiffs(sideSessionId, { force: true })
        return
      }
      if (liveTimer !== null) clearTimeout(liveTimer)
      liveTimer = setTimeout(() => {
        liveTimer = null
        void refreshSessionDiffs(sideSessionId, { force: true })
      }, LIVE_DIFF_REFRESH_DEBOUNCE_MS)
    })
    return () => {
      if (liveTimer !== null) clearTimeout(liveTimer)
      unsubscribe()
    }
  }, [isOpen, sideSessionId, refreshSessionDiffs])

  const handleOpenSideReview = useCallback(async () => {
    if (!mainProject || !sideSessionId || !sidePendingDiffs.firstRelPath) return
    const startEpoch = threadEpochRef.current
    setOpeningSideReview(true)
    try {
      if (selectedProjectId !== mainProject.id) {
        selectProject(mainProject.id)
      }
      await openDiffTab(mainProject.id, sidePendingDiffs.firstRelPath, {
        sessionId: sideSessionId,
        source: 'session'
      })
    } catch (err) {
      if (mountedRef.current && threadEpochRef.current === startEpoch) {
        pushToast({
          message: `打开侧边会话变更审阅失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3200
        })
      }
    } finally {
      if (mountedRef.current) {
        setOpeningSideReview(false)
      }
    }
  }, [mainProject, sideSessionId, sidePendingDiffs.firstRelPath, selectedProjectId, selectProject, openDiffTab])
  const [promoting, setPromoting] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [expandedThinkingIds, setExpandedThinkingIds] = useState<Record<string, boolean>>({})
  const [expandedToolsIds, setExpandedToolsIds] = useState<Record<string, boolean>>({})
  const [composerDragOver, setComposerDragOver] = useState(false)
  const [questionDockCollapsed, setQuestionDockCollapsed] = useState(false)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const isInternalTextareaDragRef = useRef(false)
  const latestDraftRef = useRef(draft)
  latestDraftRef.current = draft
  const messagesEndRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const dragRef = useRef<{ startX: number; startWidth: number; lastWidth: number } | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const sendingLockRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const threadEpochRef = useRef(0)
  const activeMainSessionIdRef = useRef(mainSession.id)
  activeMainSessionIdRef.current = mainSession.id

  // Reset per-session transient UI state when switching main sessions without remounting
  useEffect(() => {
    threadEpochRef.current += 1
    sendingLockRef.current = false
    dragRef.current = null
    setCreatingSession(false)
    setOpeningSideReview(false)
    setPromoting(false)
    setResizing(false)
    setCopiedMsgId(null)
    setLocalError(null)
    setExpandedThinkingIds({})
    setExpandedToolsIds({})
    setQuestionDockCollapsed(false)
  }, [mainSession.id])

  // Cancel any active left-edge drag when drawer closes
  useEffect(() => {
    if (!isOpen && resizing) {
      dragRef.current = null
      setResizing(false)
    }
  }, [isOpen, resizing])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  // Load persisted messages when reopening a bound side-chat session
  useEffect(() => {
    if (!isOpen || !sideSessionId) return
    void loadSession(sideSessionId).catch(() => undefined)
  }, [isOpen, sideSessionId, loadSession])

  // Escape closes the side chat drawer cleanly through the shared escape stack
  useEffect(() => {
    if (!isOpen) return
    return pushModalEscape(() => setOpen(mainSession.id, false))
  }, [isOpen, mainSession.id, setOpen])

  // Auto-focus side chat input when opened or a new quote is sent into it
  useEffect(() => {
    if (!isOpen) return
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [isOpen, focusSignal])

  // Auto-resize side chat textarea smoothly
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextH = Math.min(160, Math.max(38, el.scrollHeight))
    el.style.height = `${nextH}px`
  }, [draft, isOpen])

  // Scroll to bottom when new messages or streaming text arrive
  useEffect(() => {
    if (!isOpen) return
    messagesEndRef.current?.scrollIntoView({ block: 'end' })
  }, [isOpen, sideMessages.length, streaming?.text.length, streaming?.thinking.length, approvals.length])

  // Left-edge drag resize
  useEffect(() => {
    if (!resizing) return
    const onMove = (e: MouseEvent) => {
      const drag = dragRef.current
      if (!drag) return
      const next = Math.min(
        SIDE_CHAT_MAX_WIDTH,
        Math.max(SIDE_CHAT_MIN_WIDTH, Math.round(drag.startWidth + (drag.startX - e.clientX)))
      )
      drag.lastWidth = next
      setDrawerWidth(next, false)
    }
    const finish = (clientX?: number) => {
      const drag = dragRef.current
      if (drag) {
        const finalW =
          typeof clientX === 'number'
            ? Math.min(
                SIDE_CHAT_MAX_WIDTH,
                Math.max(SIDE_CHAT_MIN_WIDTH, Math.round(drag.startWidth + (drag.startX - clientX)))
              )
            : drag.lastWidth
        setDrawerWidth(finalW, true)
      }
      dragRef.current = null
      setResizing(false)
    }
    const onUp = (e: MouseEvent) => finish(e.clientX)
    const onBlur = () => finish()

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onBlur)
      dragRef.current = null
    }
  }, [resizing, setDrawerWidth])

  const resolveForkAnchorMessageId = useCallback((): string | null => {
    const preferred = thread?.sourceMessageId ?? null
    if (preferred && mainMessages.some((m) => m.id === preferred)) {
      return preferred
    }
    for (let i = mainMessages.length - 1; i >= 0; i--) {
      const m = mainMessages[i]!
      if (m.role === 'assistant' || m.role === 'user') {
        return m.id
      }
    }
    return mainMessages.length > 0 ? mainMessages[mainMessages.length - 1]!.id : null
  }, [thread?.sourceMessageId, mainMessages])

  const handleToggleMode = useCallback(async () => {
    const nextMode: UnifiedMode = mode === 'read-only' ? 'approve-edits' : 'read-only'
    setMode(mainSession.id, nextMode)
    if (sideSessionId) {
      try {
        await setSessionMode(sideSessionId, nextMode)
      } catch (err) {
        pushToast({
          tone: 'error',
          message: `切换侧边聊天模式失败：${err instanceof Error ? err.message : String(err)}`
        })
      }
    }
  }, [mode, mainSession.id, setMode, sideSessionId, setSessionMode])

  const sendSideMessage = useCallback(
    async (overrideText?: string, opts?: { forceMode?: UnifiedMode }) => {
      if (isSending || creatingSession || sendingLockRef.current) return
      const targetMainSessionId = mainSession.id
      const startEpoch = threadEpochRef.current
      const isStale = () =>
        threadEpochRef.current !== startEpoch ||
        activeMainSessionIdRef.current !== targetMainSessionId

      const effectiveMode: UnifiedMode = opts?.forceMode ?? mode
      const rawUserText = overrideText !== undefined ? overrideText : draft
      const latestQuotes = useSideChatStore.getState().byMainSession[targetMainSessionId]?.quotes ?? quotes
      const currentQuotes = [...latestQuotes]
      const composedPrompt = composePromptWithQuotes(currentQuotes, rawUserText)
      if (!composedPrompt.trim()) return

      sendingLockRef.current = true
      if (opts?.forceMode && opts.forceMode !== mode) {
        setMode(targetMainSessionId, opts.forceMode)
      }

      setLocalError(null)
      const prevDraft = draft
      if (overrideText === undefined) {
        setDraft(targetMainSessionId, '')
      }
      if (currentQuotes.length > 0) {
        clearQuotes(targetMainSessionId)
      }

      let targetSideSessionId = sideSessionId
      try {
        if (!targetSideSessionId) {
          setCreatingSession(true)
          const forkAnchorId = resolveForkAnchorMessageId()
          const suggestedTitle = deriveSideChatTitle(
            mainSession.title,
            currentQuotes[0]?.text,
            rawUserText
          )

          let createdSession: Session
          let copiedPrefixCount = 0

          if (forkAnchorId) {
            const forked = await transport.forkSessionFromMessage({
              sourceSessionId: targetMainSessionId,
              upToMessageId: forkAnchorId,
              title: suggestedTitle,
              mode: effectiveMode
            })
            createdSession = forked.newSession
            copiedPrefixCount = forked.copiedMessageCount
          } else {
            createdSession = await transport.createSession({
              projectId: mainSession.projectId,
              title: suggestedTitle,
              engine: mainSession.engine,
              model: mainSession.model,
              mode: effectiveMode
            })
            copiedPrefixCount = 0
          }

          if (isStale()) {
            void transport
              .deleteSession(createdSession.id)
              .then(() => refreshWorkspace())
              .catch(() => undefined)
            return
          }

          await transport.updateSession(createdSession.id, {
            tags: [SIDE_CHAT_SESSION_TAG]
          })

          if (isStale()) {
            void transport
              .deleteSession(createdSession.id)
              .then(() => refreshWorkspace())
              .catch(() => undefined)
            return
          }

          bindSideSession(targetMainSessionId, createdSession.id, copiedPrefixCount, effectiveMode)
          targetSideSessionId = createdSession.id
          await refreshWorkspace()
          if (isStale()) return
          await loadSession(createdSession.id)
          if (isStale()) return
          setCreatingSession(false)
        } else if (opts?.forceMode && sideSession && sideSession.mode !== opts.forceMode) {
          await setSessionMode(targetSideSessionId, opts.forceMode)
          if (isStale()) return
        }

        const ok = await sendPrompt({
          sessionId: targetSideSessionId,
          text: composedPrompt,
          mode: effectiveMode,
          model: sideSession?.model ?? mainSession.model
        })

        if (!ok && !isStale()) {
          if (overrideText === undefined) {
            setDraft(targetMainSessionId, prevDraft)
          }
          for (const q of currentQuotes) {
            useSideChatStore.getState().addQuote(targetMainSessionId, q)
          }
        }
      } catch (err) {
        if (!isStale()) {
          setCreatingSession(false)
          const msg = err instanceof Error ? err.message : String(err)
          setLocalError(msg)
          if (overrideText === undefined) {
            setDraft(targetMainSessionId, prevDraft)
          }
          for (const q of currentQuotes) {
            useSideChatStore.getState().addQuote(targetMainSessionId, q)
          }
        }
      } finally {
        sendingLockRef.current = false
        if (!isStale()) {
          setCreatingSession(false)
        }
      }
    },
    [
      isSending,
      creatingSession,
      draft,
      quotes,
      mainSession,
      sideSessionId,
      sideSession,
      mode,
      setMode,
      setSessionMode,
      setDraft,
      clearQuotes,
      resolveForkAnchorMessageId,
      bindSideSession,
      refreshWorkspace,
      loadSession,
      sendPrompt
    ]
  )

  const handleRetryLastSideTurn = useCallback(
    async (userMsg: ChatMessage, opts?: { forceMode?: UnifiedMode }) => {
      if (!sideSessionId || isSending || creatingSession || sendingLockRef.current) return
      const targetMainSessionId = mainSession.id
      const startEpoch = threadEpochRef.current
      const isStale = () =>
        threadEpochRef.current !== startEpoch ||
        activeMainSessionIdRef.current !== targetMainSessionId

      const effectiveMode: UnifiedMode = opts?.forceMode ?? mode
      sendingLockRef.current = true
      setLocalError(null)
      try {
        if (opts?.forceMode && opts.forceMode !== mode) {
          setMode(targetMainSessionId, opts.forceMode)
        }
        if (opts?.forceMode && sideSession && sideSession.mode !== opts.forceMode) {
          await setSessionMode(sideSessionId, opts.forceMode)
          if (isStale()) return
        }
        await sendPrompt({
          sessionId: sideSessionId,
          text: userMsg.content,
          mode: effectiveMode,
          model: sideSession?.model ?? mainSession.model,
          retryMessageId: userMsg.id
        })
      } catch (err) {
        if (!isStale()) {
          setLocalError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        sendingLockRef.current = false
      }
    },
    [
      sideSessionId,
      isSending,
      creatingSession,
      mainSession.id,
      mainSession.model,
      mode,
      sideSession,
      setMode,
      setSessionMode,
      sendPrompt
    ]
  )

  const activeSidePendingQuestion = useMemo(() => {
    if (streaming?.questionRequestId && streaming.questions.length > 0) {
      const parsed = extractMessageQuestions({ questions: streaming.questions, content: '' })
      if (parsed.length > 0) {
        return {
          kind: 'structured' as const,
          requestId: streaming.questionRequestId,
          messageId: streaming.turnId || 'side-streaming-question',
          questions: parsed
        }
      }
    }
    const pending = findActivePendingQuestions(sideMessages, {
      isSending,
      hasStreaming: Boolean(streaming)
    })
    if (!pending) return null
    return {
      kind: 'text' as const,
      messageId: pending.messageId,
      questions: pending.questions
    }
  }, [streaming, sideMessages, isSending])

  useEffect(() => {
    setQuestionDockCollapsed(false)
  }, [activeSidePendingQuestion?.messageId])

  const handleExpandQuestionDock = useCallback(() => {
    setQuestionDockCollapsed(false)
  }, [])

  const handleSubmitSideQuestionAnswers = useCallback(
    async (promptText: string) => {
      await sendSideMessage(promptText)
      return true
    },
    [sendSideMessage]
  )

  const handleSubmitSideStructuredQuestionAnswers = useCallback(
    async (answersByQuestionId: Record<string, string[]>) => {
      if (!sideSessionId || activeSidePendingQuestion?.kind !== 'structured') return false
      return respondUserInput(sideSessionId, activeSidePendingQuestion.requestId, answersByQuestionId)
    },
    [sideSessionId, activeSidePendingQuestion, respondUserInput]
  )

  // Auto-dispatch read-only context slimming analysis prompt once the drawer opens
  useEffect(() => {
    if (!isOpen || !pendingAutoPrompt) return
    const pending = consumePendingAutoPrompt(mainSession.id)
    if (!pending) return
    if (isSending || creatingSession) {
      setDraft(mainSession.id, pending.text)
      pushToast({
        id: 'side-chat-analysis-queued-draft',
        tone: 'info',
        message: '侧聊正在生成中，已将分析提示词放入侧聊草稿框，完成后可直接发送',
        durationMs: 2800
      })
      return
    }
    void sendSideMessage(pending.text, { forceMode: pending.mode })
  }, [
    isOpen,
    pendingAutoPrompt,
    isSending,
    creatingSession,
    mainSession.id,
    consumePendingAutoPrompt,
    setDraft,
    sendSideMessage
  ])

  const handleResetSideChat = useCallback(async () => {
    const targetMainSessionId = mainSession.id
    threadEpochRef.current += 1
    sendingLockRef.current = false
    setCreatingSession(false)
    setLocalError(null)
    const oldSessionId = sideSessionId
    const oldSession = sideSession
    if (oldSessionId && isSending) {
      try {
        await abortTurn(oldSessionId)
      } catch {
        // Proceed with reset even if abort already settled
      }
    }
    resetThread(targetMainSessionId, { keepOpen: true })
    if (oldSessionId && (!oldSession || isSideChatSession(oldSession))) {
      void transport
        .deleteSession(oldSessionId)
        .then(() => refreshWorkspace())
        .catch(() => {
          // Best-effort cleanup of ephemeral side-chat session
        })
    }
  }, [sideSessionId, sideSession, isSending, abortTurn, resetThread, mainSession.id, refreshWorkspace])

  const handlePromoteToMain = useCallback(async () => {
    if (!sideSessionId || promoting) return
    const startEpoch = threadEpochRef.current
    setPromoting(true)
    try {
      const cleanTags = stripInternalSessionTags(sideSession?.tags ?? [])
      await transport.updateSession(sideSessionId, { tags: cleanTags })
      if (!mountedRef.current || threadEpochRef.current !== startEpoch) return
      resetThread(mainSession.id, { keepOpen: false })
      await refreshWorkspace()
      if (!mountedRef.current || threadEpochRef.current !== startEpoch) return
      await selectSession(sideSessionId)
      if (!mountedRef.current) return
      pushToast({
        tone: 'success',
        message: '已将侧边聊天转为主会话'
      })
    } catch (err) {
      if (mountedRef.current && threadEpochRef.current === startEpoch) {
        pushToast({
          tone: 'error',
          message: `转为主会话失败：${err instanceof Error ? err.message : String(err)}`
        })
      }
    } finally {
      if (mountedRef.current) {
        setPromoting(false)
      }
    }
  }, [
    sideSessionId,
    sideSession?.tags,
    promoting,
    resetThread,
    mainSession.id,
    refreshWorkspace,
    selectSession
  ])

  const handleCopyMessage = useCallback(async (msg: ChatMessage) => {
    const ok = await copyToClipboard(msg.content)
    if (!ok) {
      pushToast({ tone: 'error', message: '复制失败：剪贴板不可用' })
      return
    }
    setCopiedMsgId(msg.id)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMsgId(null)
      copyTimerRef.current = null
    }, 1500)
  }, [])

  const handleQuoteReplyToMain = useCallback(
    (msg: ChatMessage) => {
      const quote = createChatQuoteItem({
        text: msg.content,
        messageId: msg.id,
        role: msg.role
      })
      if (!quote) return
      onAddQuoteToMainChat(quote)
      pushToast({
        id: 'side-chat-quote-to-main',
        tone: 'success',
        message: '已引用到主对话输入框',
        durationMs: 1800
      })
    },
    [onAddQuoteToMainChat]
  )

  const handleToggleThinking = useCallback((msgId: string) => {
    setExpandedThinkingIds((prev) => ({ ...prev, [msgId]: !prev[msgId] }))
  }, [])

  const handleToggleTools = useCallback((msgId: string) => {
    setExpandedToolsIds((prev) => ({ ...prev, [msgId]: !prev[msgId] }))
  }, [])

  const throttledStreamingText = useThrottledSideStreamingText(streaming?.text ?? '')
  const streamingMarkdownHtml = useMemo(
    () =>
      throttledStreamingText
        ? renderSafeMarkdownHtml(throttledStreamingText, { streaming: true })
        : '',
    [throttledStreamingText]
  )

  const handleQuoteThreadSummaryToMain = useCallback(() => {
    if (!threadSummaryQuote) return
    onAddQuoteToMainChat(threadSummaryQuote)
    pushToast({
      id: 'side-chat-summary-quote-to-main',
      tone: 'success',
      message: '已汇总本段侧聊并回引至主对话输入框',
      durationMs: 2200
    })
  }, [threadSummaryQuote, onAddQuoteToMainChat])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }
    if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      void sendSideMessage()
    }
  }

  if (!isOpen) return null

  const canSend =
    !isSending &&
    !creatingSession &&
    (Boolean(draft.trim()) || quotes.length > 0)

  const visibleError = localError || errorText

  return (
    <aside
      className={`side-chat-drawer${resizing ? ' is-resizing' : ''}`}
      aria-label="侧边聊天面板"
      style={{ width: `${drawerWidth}px` }}
    >
      {/* Left drag resizer */}
      <div
        className="side-chat-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整侧边聊天面板宽度（双击复位）"
        title="拖拽调整宽度（双击复位默认宽度）"
        onMouseDown={(e) => {
          e.preventDefault()
          dragRef.current = {
            startX: e.clientX,
            startWidth: drawerWidth,
            lastWidth: drawerWidth
          }
          setResizing(true)
        }}
        onDoubleClick={() => setDrawerWidth(SIDE_CHAT_DEFAULT_WIDTH, true)}
      />

      {/* Drawer Header */}
      <div className="side-chat-header">
        <div className="side-chat-header-left">
          <span className="side-chat-title-icon" aria-hidden="true">
            <MessagesSquare size={14} />
          </span>
          <strong className="side-chat-title">侧边聊天</strong>
          <span className={`badge ${mainSession.engine}`}>
            {mainSession.engine === 'agy' ? 'AGY' : 'CDX'}
          </span>
          <button
            type="button"
            className={`side-chat-mode-pill mode-${mode}`}
            title={
              mode === 'read-only'
                ? '当前为只读模式（安全问答，点击切换为审批修改模式）'
                : '当前为审批模式（允许提议修改并在审批后执行，点击切回只读）'
            }
            onClick={() => void handleToggleMode()}
          >
            {mode === 'read-only' ? <Lock size={10} /> : <Shield size={10} />}
            <span>{mode === 'read-only' ? '只读' : '审批'}</span>
          </button>
        </div>

        <div className="side-chat-header-actions">
          {threadSummaryQuote && (
            <button
              type="button"
              className="side-chat-header-quote-btn"
              title="汇总本段侧聊回引主会话（以引用卡片附加至主输入框，不覆盖已有草稿）"
              aria-label="汇总本段侧聊回引主会话"
              disabled={isSending || creatingSession}
              onClick={handleQuoteThreadSummaryToMain}
            >
              <CornerDownRight size={12} />
              <span>回引摘要</span>
            </button>
          )}
          {sideSessionId && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="转为主会话（在左侧栏保留并在主对话区继续）"
              aria-label="转为主会话"
              disabled={promoting || isSending}
              onClick={() => void handlePromoteToMain()}
            >
              {promoting ? <Loader2 size={13} className="spin" /> : <ArrowUpRight size={13} />}
            </button>
          )}
          {(sideSessionId || quotes.length > 0 || draft.trim()) && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="开启新的侧边提问"
              aria-label="开启新的侧边提问"
              onClick={() => void handleResetSideChat()}
            >
              <RotateCcw size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="收起侧边聊天 (Esc)"
            aria-label="收起侧边聊天"
            onClick={() => setOpen(mainSession.id, false)}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Context Lineage Hint */}
      <div className="side-chat-context-bar">
        <Sparkles size={11} style={{ color: 'var(--tone-info-text)', flexShrink: 0 }} />
        <span className="ellipsis">
          独立支线 · 继承「{mainSession.title}」上下文
          {mainProject ? ` · ${mainProject.name}` : ''}
        </span>
      </div>

      {/* Side Chat Stream */}
      <div
        className="scroll-area side-chat-messages"
        onClick={onMarkdownLinkClick}
        onDragStart={onMarkdownDragStart}
        onContextMenu={onMarkdownContextMenu}
      >
        {sideMessages.length === 0 && !streaming && !isSending && !creatingSession ? (
          <div className="side-chat-empty">
            <div className="side-chat-empty-icon">
              <MessagesSquare size={18} />
            </div>
            <div className="side-chat-empty-title">在侧边独立追问</div>
            <p className="side-chat-empty-desc">
              围绕选中内容展开深入追问，不会污染主会话的上下文窗口，随时可将结论引用回主对话或转为主会话。
            </p>
            {quotes.length > 0 && (
              <div className="side-chat-quick-prompts">
                {QUICK_SIDE_CHAT_PROMPTS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="side-chat-quick-chip"
                    disabled={isSending || creatingSession}
                    onClick={() => void sendSideMessage(item.prompt)}
                  >
                    <span>{item.label}</span>
                    <ArrowUp size={11} />
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="side-chat-thread">
            {sideMessages.map((msg, idx) => {
              const isTrailingAssistant =
                msg.role === 'assistant' && idx === sideMessages.length - 1
              const prevMsg = idx > 0 ? sideMessages[idx - 1] : null
              const retryTargetUserMsg =
                isTrailingAssistant && prevMsg?.role === 'user' ? prevMsg : null
              return (
                <SideChatMessageRow
                  key={msg.id}
                  msg={msg}
                  engine={mainSession.engine}
                  mode={mode}
                  thinkOpen={Boolean(expandedThinkingIds[msg.id])}
                  toolsOpen={Boolean(expandedToolsIds[msg.id])}
                  isCopied={copiedMsgId === msg.id}
                  isTrailingErrorTurn={isTrailingAssistant && Boolean(visibleError)}
                  externalErrorMessage={isTrailingAssistant ? visibleError : null}
                  externalErrorCode={isTrailingAssistant ? (recoverableError?.code ?? null) : null}
                  isActiveQuestionMessage={
                    activeSidePendingQuestion?.kind === 'text' &&
                    activeSidePendingQuestion.messageId === msg.id
                  }
                  retryDisabled={isSending || creatingSession}
                  onToggleThinking={handleToggleThinking}
                  onToggleTools={handleToggleTools}
                  onCopy={(target) => void handleCopyMessage(target)}
                  onQuoteToMain={handleQuoteReplyToMain}
                  onExpandQuestionDock={handleExpandQuestionDock}
                  onRetry={
                    retryTargetUserMsg
                      ? (opts) => void handleRetryLastSideTurn(retryTargetUserMsg, opts)
                      : undefined
                  }
                />
              )
            })}

            {/* Live Streaming Turn inside Side Chat */}
            {(streaming || isSending || creatingSession) && (
              <div className="side-msg-row assistant is-streaming">
                <div className="side-msg-assistant-head">
                  <span className={`msg-avatar ${mainSession.engine}`}>
                    <Loader2 size={11} className="spin" />
                  </span>
                  <strong>{mainSession.engine === 'agy' ? 'Antigravity' : 'Codex'}</strong>
                  <span className="side-streaming-phase">
                    {creatingSession
                      ? '正在准备侧边上下文…'
                      : streaming
                        ? resolveStreamingPhaseLabel(streaming)
                        : '正在启动…'}
                  </span>
                </div>
                {streaming?.warnings && streaming.warnings.length > 0 && (
                  <div className="msg-warnings-box side-warnings-box">
                    {streaming.warnings.map((w, wIdx) => (
                      <div key={`side-stream-warn-${wIdx}-${w.slice(0, 24)}`} className="msg-warning-item">
                        <AlertTriangle size={11} style={{ flexShrink: 0 }} />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}
                {streaming?.steps && streaming.steps.length > 0 && (
                  <AgentStepsCard
                    steps={streaming.steps}
                    explanation={streaming.stepsExplanation}
                    isStreaming
                  />
                )}
                {streamingMarkdownHtml && (
                  <div
                    className="md-body side-md-body"
                    dangerouslySetInnerHTML={{ __html: streamingMarkdownHtml }}
                  />
                )}
              </div>
            )}

            {/* Inline Approvals inside Side Chat */}
            {approvals.length > 0 && sideSessionId && (
              <div className="side-approvals">
                {approvals.map((req) => (
                  <div key={req.requestId} className="side-approval-card" role="alert">
                    <div className="side-approval-head">
                      <AlertTriangle size={12} />
                      <span>
                        {req.kind === 'command'
                          ? '命令执行待审批'
                          : req.kind === 'file'
                            ? '文件修改待审批'
                            : '操作待审批'}
                      </span>
                    </div>
                    {req.summary && (
                      <div className="side-approval-desc">{req.summary}</div>
                    )}
                    <div className="side-approval-actions">
                      <button
                        type="button"
                        className="primary"
                        onClick={() => void respondApproval(sideSessionId, req.requestId, 'allow')}
                      >
                        <CheckCircle2 size={12} />
                        <span>允许</span>
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => void respondApproval(sideSessionId, req.requestId, 'deny')}
                      >
                        <XCircle size={12} />
                        <span>拒绝</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Side Chat Error Banner */}
            {visibleError && (
              <div className="side-error-card" role="alert">
                <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{visibleError}</span>
                {localError && (
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    aria-label="关闭错误提示"
                    onClick={() => setLocalError(null)}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Side Chat Interactive Question Dock */}
      {activeSidePendingQuestion && (
        <div className="side-question-dock-wrap">
          <AgentQuestionDock
            messageId={activeSidePendingQuestion.messageId}
            questions={activeSidePendingQuestion.questions}
            compact
            collapsed={questionDockCollapsed}
            onCollapsedChange={setQuestionDockCollapsed}
            disabled={
              activeSidePendingQuestion.kind === 'text' ? isSending || creatingSession : false
            }
            onSubmitAnswers={handleSubmitSideQuestionAnswers}
            onSubmitStructuredAnswers={
              activeSidePendingQuestion.kind === 'structured'
                ? handleSubmitSideStructuredQuestionAnswers
                : undefined
            }
            onFocusComposer={() => textareaRef.current?.focus()}
          />
        </div>
      )}

      {/* Side Chat Pending Changes Review Strip */}
      {mainProject && sideSessionId && sidePendingDiffs.fileCount > 0 && sidePendingDiffs.firstRelPath && (
        <div className="session-changes-dock" aria-label="侧边会话待审阅变更">
          <div className="session-changes-strip">
            <div className="session-changes-bar">
              <div className="session-changes-summary-btn" style={{ cursor: 'default' }}>
                <span className="session-changes-count">
                  {sidePendingDiffs.fileCount} 个文件变更
                </span>
                {(sidePendingDiffs.totalAdded > 0 || sidePendingDiffs.totalRemoved > 0) && (
                  <span className="session-changes-totals">
                    <span className="session-changes-stat-add">+{sidePendingDiffs.totalAdded}</span>
                    <span className="session-changes-stat-del">-{sidePendingDiffs.totalRemoved}</span>
                  </span>
                )}
              </div>
              <div className="session-changes-actions">
                <button
                  type="button"
                  className="session-changes-review-btn"
                  disabled={openingSideReview}
                  title="在右侧工作台打开侧边会话变更 Diff 审阅"
                  onClick={() => void handleOpenSideReview()}
                >
                  {openingSideReview ? <Loader2 size={13} className="spin" /> : <FileDiff size={13} />}
                  <span>Review</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Side Chat Composer */}
      <div
        className={`side-chat-composer${composerDragOver ? ' is-dragging' : ''}`}
        onDragOver={(e) => {
          if (isInternalTextareaDragRef.current) return
          const mode = classifyComposerDragTransfer(e.dataTransfer.types, e.dataTransfer.items, {
            allowPlainText: true
          })
          if (mode === 'chat-file' || mode === 'chat-text') {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
            if (!composerDragOver) setComposerDragOver(true)
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setComposerDragOver(false)
          }
        }}
        onDrop={(e) => {
          if (isInternalTextareaDragRef.current) {
            isInternalTextareaDragRef.current = false
            setComposerDragOver(false)
            return
          }
          setComposerDragOver(false)
          const dt = e.dataTransfer
          const chatFileRaw = dt.getData(PATCHBAY_CHAT_FILE_MIME)
          if (chatFileRaw) {
            const parsed = parseChatDraggedFilePayload(chatFileRaw)
            if (parsed) {
              e.preventDefault()
              void (async () => {
                let targetHref = parsed.href
                if (mainProject?.id && shouldResolveDraggedFileInWorkspace(parsed.href)) {
                  try {
                    const resolved = await transport.resolveWorkspaceLink(mainProject.id, parsed.href)
                    if (resolved.isWorkspaceFile && resolved.relPath) {
                      targetHref = resolved.relPath
                    }
                  } catch {
                    // fallback to raw href
                  }
                }
                const normalized = normalizeDraggedFileHrefToReference(targetHref, {
                  projectRootPath: mainProject?.rootPath ?? null,
                  label: parsed.label
                })
                if (!normalized) return
                const nextDraft = appendFileReferencesToDraft(latestDraftRef.current, [
                  normalized.referenceText
                ])
                setDraft(mainSession.id, nextDraft)
                window.requestAnimationFrame(() => {
                  const area = textareaRef.current
                  if (!area) return
                  area.focus()
                  area.setSelectionRange(nextDraft.length, nextDraft.length)
                })
              })()
              return
            }
          }
          const chatTextRaw = dt.getData(PATCHBAY_CHAT_TEXT_MIME)
          const textPayload = chatTextRaw ? parseChatDraggedTextPayload(chatTextRaw)?.text : null
          const incomingText = textPayload || dt.getData('text/plain')
          if (incomingText && incomingText.trim()) {
            e.preventDefault()
            const area = textareaRef.current
            const { nextDraft, nextCursor } = insertTextAtDraftSelection(
              latestDraftRef.current,
              incomingText,
              {
                start: area ? area.selectionStart : latestDraftRef.current.length,
                end: area ? area.selectionEnd : latestDraftRef.current.length
              }
            )
            setDraft(mainSession.id, nextDraft)
            window.requestAnimationFrame(() => {
              const el = textareaRef.current
              if (!el) return
              el.focus()
              el.setSelectionRange(nextCursor, nextCursor)
            })
          }
        }}
      >
        {quotes.length > 0 && (
          <div className="composer-quotes-bar is-compact" aria-label="侧边聊天引用内容">
            <div className="composer-quotes-header">
              <span className="composer-quotes-label">
                <CornerDownRight size={11} />
                <span>已引用 {quotes.length} 段</span>
              </span>
              {quotes.length > 1 && (
                <button
                  type="button"
                  className="composer-quotes-clear"
                  onClick={() => clearQuotes(mainSession.id)}
                >
                  清空
                </button>
              )}
            </div>
            <div className="composer-quotes-list">
              {quotes.map((q) => (
                <div key={q.id} className="composer-quote-card" title={q.text}>
                  <span className="composer-quote-badge">{formatQuoteRoleLabel(q)}</span>
                  <span className="composer-quote-preview">{buildQuotePreview(q.text, 120)}</span>
                  <button
                    type="button"
                    className="composer-quote-remove"
                    title="移除引用"
                    aria-label="移除引用"
                    onClick={() => removeQuote(mainSession.id, q.id)}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="side-chat-input-box">
          <textarea
            ref={textareaRef}
            rows={1}
            className="side-chat-textarea"
            placeholder={
              quotes.length > 0
                ? '针对引用内容提问…（Enter 发送，Shift+Enter 换行）'
                : '在侧边继续追问…（Enter 发送，Shift+Enter 换行）'
            }
            value={draft}
            disabled={creatingSession}
            onChange={(e) => setDraft(mainSession.id, e.target.value)}
            onDragStart={() => {
              isInternalTextareaDragRef.current = true
            }}
            onDragEnd={() => {
              isInternalTextareaDragRef.current = false
            }}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            onKeyDown={handleKeyDown}
          />
          {isSending && sideSessionId ? (
            <button
              type="button"
              className="side-chat-send-btn is-stop"
              title="停止生成"
              aria-label="停止侧边聊天生成"
              onClick={() => void abortTurn(sideSessionId)}
            >
              <Square size={12} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              className="side-chat-send-btn"
              disabled={!canSend}
              title="发送侧边提问 (Enter)"
              aria-label="发送侧边提问"
              onClick={() => void sendSideMessage()}
            >
              {creatingSession ? <Loader2 size={13} className="spin" /> : <ArrowUp size={14} />}
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}
