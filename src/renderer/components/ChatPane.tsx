import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Code2,
  Copy,
  CornerUpLeft,
  Download,
  ExternalLink,
  FileDiff,
  FileSearch,
  FileText,
  GitBranch,
  Loader2,
  MessagesSquare,
  Minimize2,
  Paperclip,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  Wrench,
  X,
  XCircle
} from 'lucide-react'
import {
  deriveQuickApprovalRuleDraft,
  isDangerousApproval,
  type QuickApprovalRuleDraft
} from '@shared/approvalRules'
import type {
  EngineId,
  ModelOption,
  RateLimitInfo,
  ReasoningSummaryLevel,
  UnifiedMode
} from '@shared/events'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import { canShowDetachedWindowAction } from '@shared/windowParams'
import type {
  ChatMessage,
  ChatMessageFeedback,
  ChatToolCallItem,
  PendingApproval,
  PinnedSkillBinding,
  SessionLineage,
  StagedAttachment,
  SwitchSessionEngineResult
} from '@shared/types'
import {
  collectSessionHandoffCandidates,
  handleMarkdownLink,
  isLikelyExternalLocalHref,
  matchSessionHandoffHref
} from '../hooks/markdownLink'
import { useSessionComposer } from '../hooks/useSessionComposer'
import { useVariableVirtualList } from '../hooks/useVirtualList'
import { useChatStore } from '../stores/chatStore'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { confirmAction } from '../stores/dialogStore'
import { useLayoutStore } from '../stores/layoutStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useHandoffStore } from '../stores/handoffStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import { getActiveTransport, subscribeTransportChange } from '../transport/transportRegistry'
import {
  extractDraggableChatTarget,
  normalizeDraggedFileHrefToReference,
  PATCHBAY_CHAT_FILE_MIME,
  PATCHBAY_CHAT_TEXT_MIME,
  serializeChatDraggedFilePayload,
  serializeChatDraggedTextPayload
} from '../utils/chatDragHelpers'
import { appendFileReferencesToDraft } from '../utils/composerHelpers'
import { OPTIMISTIC_USER_PREFIX } from '../utils/chatStoreFactory'
import {
  copyImageToClipboard,
  copyToClipboard,
  extractTableClipboardFromDomSelection
} from '../utils/clipboard'
import {
  evictSessionAttachmentPreviews,
  getCachedSessionAttachmentPreview,
  loadSessionAttachmentPreview,
  primeSessionAttachmentPreview
} from '../utils/attachmentPreviewCache'
import { collectKnownModelsForEngine } from '../utils/homeStageHelpers'
import { resolveModelServiceTiers } from '../utils/composerPickerHelpers'
import { selectNextActionableSession } from '../utils/leftSidebarHelpers'
import {
  analyzeFailedOrRateLimitedTurn,
  CHAT_MESSAGES_BASE_PADDING_BOTTOM,
  COMPACTING_STEER_QUEUE_TOAST,
  computeChatBottomSpacerHeight,
  computeVirtualListPaddingBottom,
  extractFileBaseName,
  extractToolCallFileTarget,
  findLastErrorToolCallId,
  findLatestTurnStartIndex,
  findLatestUserMessage,
  formatApprovalPayloadPreview,
  formatRelativeMessageTime,
  formatSettledToolErrorsSummary,
  hasMessageProcessDetails,
  isCompactingSteerError,
  MAX_SCROLL_ANCHOR_SESSIONS,
  pruneRecordByAllowedKeys,
  resolveApprovalRiskMeta,
  resolveCanResumeSession,
  resolveInheritedFoldOnSettle,
  resolveMessageProcessVisibility,
  resolveSearchAutoExpandPatch,
  resolveTrailingRetryContext,
  searchChatMessages,
  SessionScrollAnchorCache,
  shouldCaptureChatSearchShortcut,
  shouldShowScrollToBottom,
  splitRelPathForDisplay,
  stepChatSearchIndex,
  LIVE_DIFF_REFRESH_DEBOUNCE_MS,
  classifySessionDiffRefreshTrigger,
  summarizePendingSessionDiffs,
  updateExpandedCodeBlockMap,
  updateMessageFoldStateMap,
  type InheritedFoldPreference,
  type PendingFoldInheritance,
  type SearchAutoExpandPatch,
  type TrailingRetryContext
} from '../utils/chatPaneHelpers'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import {
  extractThinkingPreview,
  formatCompactCharCount,
  formatElapsedDuration,
  resolveStreamingPhaseLabel,
  summarizeToolBatch,
  summarizeToolCall
} from '../utils/chatProcessSummary'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { hasBlockingModalOpen } from '../utils/modalOverlay'
import { resolveJumpTargetMessage, useGlobalSearchStore } from '../utils/globalSearchStore'
import {
  formatCollapsibleOutput,
  TOOL_ARGS_COLLAPSE_CHARS,
  TOOL_ARGS_COLLAPSE_LINES,
  TOOL_OUTPUT_COLLAPSE_CHARS,
  TOOL_OUTPUT_COLLAPSE_LINES
} from '../utils/outputTrim'
import {
  renderSafeMarkdownHtml,
  resolveMarkdownFileLinkMeta,
  type RenderSafeMarkdownOptions
} from '../utils/safeMarkdown'
import {
  cloneReusedAttachments,
  computeNextTurnModelSwitchState,
  countMessagesClearedByEditResend,
  DEFAULT_SWITCH_CONTINUATION_PROMPT,
  type EditResendOptimisticFallback,
  executeCompactAndSend,
  formatHandoffBytes,
  formatMidTurnModelSwitchToast,
  resolveEditResendTargetMessageId,
  type PendingNextTurnModelState
} from '../utils/composerHelpers'
import {
  createFollowUpDrainController,
  MAX_QUEUED_PROMPTS_PER_SESSION,
  useFollowUpQueueStore,
  type FollowUpDrainControllerDeps,
  type FollowUpSlashOutcome,
  type QueuedPromptItem
} from '../utils/followUpQueueStore'
import {
  MAX_STASH_ITEMS_PER_SESSION,
  usePromptStashStore,
  type PromptStashItem
} from '../utils/promptStashStore'
import {
  applyCollaborationModeToPrompt,
  applyPinnedSkillToPrompt,
  formatPinnedSkillCommand,
  resolveCollaborationMode,
  SINGLE_AGENT_MODE
} from '../utils/collaborationModes'
import {
  buildContextSlimmingAnalysisPrompt,
  computeSessionContextBreakdown,
  resolveEffectiveAutoCompactPolicy
} from '../utils/contextBreakdownHelpers'
import {
  formatSessionTagTooltip,
  RECOMMENDED_SESSION_TAGS
} from '@shared/sessionTags'
import {
  composePromptWithQuotes,
  computeSelectionToolbarPosition,
  createChatQuoteItem,
  isSideChatSession,
  normalizeSelectedChatText,
  stripInternalSessionTags,
  upsertQuoteList,
  type ChatQuoteItem,
  type ChatQuoteRole,
  type ToolbarPosition
} from '../utils/chatSelectionHelpers'
import {
  buildMainSessionLiveStatusQuote,
  parseBtwCommand,
  useSideChatStore
} from '../utils/sideChatStore'
import {
  appendReviewMarkdownToDraft,
  diffReviewCommentsStore,
  formatDiffReviewCommentsMarkdown,
  useDiffReviewCommentsStore
} from '../utils/diffReviewCommentsStore'
import {
  buildTurnOutline,
  extractTurnReplyPreview,
  resolveActiveTurnMessageId,
  type TurnOutlineItem
} from '../utils/turnOutline'
import { AgentQuestionDock, AgentQuestionSummary } from './AgentQuestionDock'
import { AgentStepsCard } from './AgentStepsCard'
import {
  extractMessageQuestions,
  findActivePendingQuestions,
  normalizeQuestionItems,
  stripQuestionDumpFromContent
} from '../utils/agentQuestionHelpers'
import { ChatSelectionToolbar } from './ChatSelectionToolbar'
import { HandoffDrawer } from './HandoffDrawer'
import { HomeStage } from './HomeStage'
import { ModalShell } from './ModalShell'
import { PromptComposer } from './PromptComposer'
import { SideChatDrawer } from './SideChatDrawer'
import { SessionActivityPopover } from './SessionActivityPopover'
import { SwitchEngineModal } from './SwitchEngineModal'
import { TurnMinimapRail } from './TurnMinimapRail'
import { useVisibleBackgroundTasks } from '../hooks/useSessionActivity'
import { isBackgroundTaskActive } from '../utils/backgroundTaskHelpers'
import {
  collectSubagentToolCalls,
  isSubagentSpawnToolCall,
  isSubagentToolCall,
  useSubagentPanelStore
} from '../utils/subagentPanelStore'

const CHAT_MESSAGE_GAP = 18
const STREAMING_RENDER_THROTTLE_MS = 80
const SEARCH_PULSE_DURATION_MS = 1500

/**
 * Leading + trailing ~80ms throttle for high-frequency streaming text so Markdown
 * re-parsing stays smooth while immediately flushing on reset/empty.
 */
function useThrottledStreamingText(text: string, intervalMs = STREAMING_RENDER_THROTTLE_MS): string {
  const [throttled, setThrottled] = useState(text)
  const lastEmitAtRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const latestRef = useRef(text)
  latestRef.current = text

  useEffect(() => {
    // Immediate sync when stream clears or restarts with a shorter turn
    if (!text || text.length < throttled.length) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastEmitAtRef.current = Date.now()
      setThrottled(text)
      return
    }

    const now = Date.now()
    const elapsed = now - lastEmitAtRef.current
    if (elapsed >= intervalMs) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastEmitAtRef.current = now
      setThrottled(text)
      return
    }

    if (timerRef.current === null) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        lastEmitAtRef.current = Date.now()
        setThrottled(latestRef.current)
      }, Math.max(16, intervalMs - elapsed))
    }
  }, [text, intervalMs, throttled.length])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  return text ? throttled : ''
}

type OpenWorkspacePathHandler = (
  rawPath: string,
  range?: { startLine?: number; endLine?: number }
) => void

interface ChatNoticeState {
  tone: 'success' | 'error'
  message: string
}

const TurnElapsedBadge: React.FC<{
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

const RelativeTimeLabel: React.FC<{ createdAt: number; className?: string }> = memo(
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

const STARTER_PROMPTS = [
  {
    icon: FileSearch,
    title: '梳理项目架构',
    desc: '快速了解目录结构、核心入口与关键数据流',
    prompt: '请帮我梳理当前项目的目录结构、核心模块职责和主要入口文件，用简明列表说明。'
  },
  {
    icon: GitBranch,
    title: '审查未提交改动',
    desc: '检查工作区 diff 的潜在 bug、边界风险与改进点',
    prompt: '请检查当前工作区的未提交改动，按风险级别指出潜在问题、边界遗漏和改进建议。'
  },
  {
    icon: Code2,
    title: '定位并修复问题',
    desc: '结合日志或报错追踪根因并给出最小修改方案',
    prompt: '帮我定位一个问题：'
  },
  {
    icon: Sparkles,
    title: '补充关键单元测试',
    desc: '针对核心边界逻辑补齐高价值自动化测试',
    prompt: '请查看当前项目核心模块并识别最值得补齐的边界单元测试场景。'
  }
] as const

function renderMarkdownHtml(md: string, opts?: RenderSafeMarkdownOptions): string {
  return renderSafeMarkdownHtml(md, opts)
}

function estimateMessageCardHeight(msg: ChatMessage): number {
  if (msg.role === 'checkpoint') return 88
  const contentLines = Math.max(1, Math.ceil(msg.content.length / 78))
  const explicitLines = msg.content.split('\n').length
  const effectiveLines = Math.min(40, Math.max(contentLines, explicitLines))
  const toolExtra = msg.toolCalls && msg.toolCalls.length > 0 ? 42 : 0
  const stepsExtra = msg.steps && msg.steps.length > 0 ? 28 + msg.steps.length * 30 : 0
  const thinkingExtra = msg.thinking ? 36 : 0
  const warnExtra = msg.warnings && msg.warnings.length > 0 ? 34 : 0
  const attachmentExtra = msg.attachments && msg.attachments.length > 0 ? 54 : 0
  return Math.max(
    64,
    48 + effectiveLines * 22 + toolExtra + stepsExtra + thinkingExtra + warnExtra + attachmentExtra
  )
}

interface ApprovalRowCardProps {
  req: PendingApproval
  sessionId: string
  projectId?: string | null
  projectRootPath?: string | null
  isPayloadOpen: boolean
  pendingDecision: 'allow' | 'deny' | null
  whitelistingScope?: 'session' | 'project' | null
  canQuickWhitelist?: boolean
  disableActions?: boolean
  onTogglePayload: (requestId: string) => void
  onRespond: (sessionId: string, requestId: string, decision: 'allow' | 'deny') => void | Promise<void>
  onQuickWhitelist?: (
    req: PendingApproval,
    scope: 'session' | 'project',
    draft: QuickApprovalRuleDraft
  ) => void | Promise<void>
}

const ApprovalRowCard: React.FC<ApprovalRowCardProps> = memo(
  ({
    req,
    sessionId,
    projectId = null,
    projectRootPath = null,
    isPayloadOpen,
    pendingDecision,
    whitelistingScope = null,
    canQuickWhitelist = false,
    disableActions = false,
    onTogglePayload,
    onRespond,
    onQuickWhitelist
  }) => {
    const risk = useMemo(() => resolveApprovalRiskMeta(req.kind), [req.kind])
    const hardGuard = useMemo(
      () => isDangerousApproval(req.kind, req.summary, req.rawPayload),
      [req.kind, req.summary, req.rawPayload]
    )
    const quickDraft = useMemo(
      () =>
        risk.level === 'high' || hardGuard.blockedByHardGuard
          ? null
          : deriveQuickApprovalRuleDraft(req.kind, req.summary, req.rawPayload, projectRootPath),
      [risk.level, hardGuard.blockedByHardGuard, req.kind, req.summary, req.rawPayload, projectRootPath]
    )
    const payloadPreview = useMemo(
      () => formatApprovalPayloadPreview(req.rawPayload),
      [req.rawPayload]
    )
    const [diffOpen, setDiffOpen] = useState(false)
    const diffPreviews = req.diffPreviews ?? []
    const isSubmitting = pendingDecision !== null || whitelistingScope !== null || disableActions
    const showQuickWhitelist = Boolean(
      canQuickWhitelist && risk.level !== 'high' && quickDraft && onQuickWhitelist
    )

    return (
      <div className={`approval-row risk-${risk.level}`}>
        <div className="approval-row-top">
          <div className="approval-row-main">
            <div className="approval-row-header">
              <span className={`approval-kind-title risk-${risk.level}`}>
                {req.kind === 'command' ? <Terminal size={12} /> : <ShieldAlert size={12} />}
                <strong>待审批 · {risk.kindLabel}</strong>
              </span>
              <span className={`approval-risk-badge risk-${risk.level}`}>{risk.riskBadge}</span>
              {hardGuard.blockedByHardGuard && (
                <span
                  className="approval-hard-guard-badge"
                  title={hardGuard.reason ?? '高危硬拦截：禁止自动放行或加入白名单'}
                >
                  高危硬拦截 · 不可加白
                </span>
              )}
              <span className="approval-risk-hint ellipsis">{risk.hint}</span>
            </div>
            <div className="approval-summary-text">{req.summary}</div>
            {req.escalationReason && (
              <div className="approval-escalation-reason" role="note">
                <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                <span className="approval-escalation-label">升级审批原因：</span>
                <span className="approval-escalation-text">{req.escalationReason}</span>
              </div>
            )}
            <div className="approval-toggle-row">
              {diffPreviews.length > 0 && (
                <button
                  type="button"
                  className="ghost approval-diff-toggle"
                  aria-expanded={diffOpen}
                  onClick={() => setDiffOpen((v) => !v)}
                >
                  <ChevronRight
                    size={11}
                    className={`fold-chevron${diffOpen ? ' open' : ''}`}
                  />
                  <FileDiff size={11} />
                  <span>
                    {diffOpen
                      ? '收起变更预览'
                      : `查看变更预览（${diffPreviews.length} 处改动）`}
                  </span>
                </button>
              )}
              {payloadPreview.hasPayload && (
                <button
                  type="button"
                  className="ghost approval-payload-toggle"
                  aria-expanded={isPayloadOpen}
                  onClick={() => onTogglePayload(req.requestId)}
                >
                  <ChevronRight
                    size={11}
                    className={`fold-chevron${isPayloadOpen ? ' open' : ''}`}
                  />
                  <span>{isPayloadOpen ? '收起原始负载' : '查看完整参数 / 原始负载'}</span>
                </button>
              )}
            </div>
          </div>
          <div className="approval-row-actions">
            <button
              type="button"
              className="danger"
              disabled={isSubmitting}
              onClick={() => void onRespond(sessionId, req.requestId, 'deny')}
            >
              {pendingDecision === 'deny' && <Loader2 size={12} className="spin" />}
              {pendingDecision === 'deny' ? '处理中…' : '拒绝'}
            </button>
            <button
              type="button"
              className="primary"
              disabled={isSubmitting}
              onClick={() => void onRespond(sessionId, req.requestId, 'allow')}
            >
              {pendingDecision === 'allow' && <Loader2 size={12} className="spin" />}
              {pendingDecision === 'allow' ? '处理中…' : '允许'}
            </button>
          </div>
        </div>

        {showQuickWhitelist && quickDraft && (
          <div className="approval-whitelist-actions">
            <span className="approval-whitelist-hint ellipsis" title={quickDraft.pattern}>
              快捷白名单（{quickDraft.matchType === 'exact' ? '精确' : '前缀'}：
              <code>{quickDraft.pattern}</code>）
            </span>
            <div className="approval-whitelist-btns">
              <button
                type="button"
                className="ghost approval-whitelist-btn"
                disabled={isSubmitting}
                title={`本会话自动放行同类请求（${quickDraft.label}），随会话关闭自动释放`}
                onClick={() => void onQuickWhitelist?.(req, 'session', quickDraft)}
              >
                {whitelistingScope === 'session' && <Loader2 size={11} className="spin" />}
                <span>本会话允许此类</span>
              </button>
              {projectId && (
                <button
                  type="button"
                  className="ghost approval-whitelist-btn"
                  disabled={isSubmitting}
                  title={`本项目持久自动放行同类请求（${quickDraft.label}），可在设置中心随时移除`}
                  onClick={() => void onQuickWhitelist?.(req, 'project', quickDraft)}
                >
                  {whitelistingScope === 'project' && <Loader2 size={11} className="spin" />}
                  <span>本项目允许此类</span>
                </button>
              )}
            </div>
          </div>
        )}

        {diffOpen && diffPreviews.length > 0 && (
          <div className="approval-diff-box">
            {diffPreviews.map((preview, idx) => (
              <div key={`${preview.path ?? 'hunk'}-${idx}`} className="approval-diff-item">
                {preview.path && (
                  <div className="approval-diff-path ellipsis" title={preview.path}>
                    <FileDiff size={11} style={{ flexShrink: 0 }} />
                    <span>{preview.path}</span>
                  </div>
                )}
                <pre className="approval-diff-pre">
                  {preview.diff.split('\n').map((line, lineIdx) => {
                    const cls = line.startsWith('@@')
                      ? 'approval-diff-line is-hunk'
                      : line.startsWith('+') && !line.startsWith('+++')
                        ? 'approval-diff-line is-add'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'approval-diff-line is-del'
                          : 'approval-diff-line'
                    return (
                      <span key={lineIdx} className={cls}>
                        {line}
                        {'\n'}
                      </span>
                    )
                  })}
                </pre>
              </div>
            ))}
          </div>
        )}

        {isPayloadOpen && payloadPreview.hasPayload && (
          <div className="approval-payload-box">
            {payloadPreview.highlights.length > 0 && (
              <div className="approval-payload-highlights">
                {payloadPreview.highlights.map((h, idx) => (
                  <div key={`${h.label}-${idx}`} className="approval-payload-kv">
                    <span className="approval-payload-k">{h.label}</span>
                    <code className="approval-payload-v">{h.value}</code>
                  </div>
                ))}
              </div>
            )}
            {payloadPreview.rawJson && (
              <pre className="approval-payload-pre">{payloadPreview.rawJson}</pre>
            )}
          </div>
        )}
      </div>
    )
  }
)

const ToolCallItemView: React.FC<{
  tc: ChatToolCallItem
  defaultExpanded?: boolean
  focusExpandNonce?: number
  searchHighlightQuery?: string | null
  onOpenWorkspacePath?: OpenWorkspacePathHandler
  onInspectSubagent?: (callId: string) => void
  onInspectBackgroundTask?: (callId: string) => void
  isInspectableBackgroundTask?: boolean
}> = memo(({ tc, defaultExpanded = false, focusExpandNonce, searchHighlightQuery, onOpenWorkspacePath, onInspectSubagent, onInspectBackgroundTask, isInspectableBackgroundTask = false }) => {
  const normalizedSearchQuery = (searchHighlightQuery ?? '').trim().toLowerCase()
  const searchMatchedArgs = Boolean(
    normalizedSearchQuery && (tc.argsPreview ?? '').toLowerCase().includes(normalizedSearchQuery)
  )
  const searchMatchedOutput = Boolean(
    normalizedSearchQuery && (tc.outputPreview ?? '').toLowerCase().includes(normalizedSearchQuery)
  )
  const searchMatchedReason = Boolean(
    normalizedSearchQuery &&
      (tc.autoReview?.reason ?? '').toLowerCase().includes(normalizedSearchQuery)
  )
  const searchMatchedAnyPayload = searchMatchedArgs || searchMatchedOutput || searchMatchedReason

  const [expanded, setExpanded] = useState(defaultExpanded || searchMatchedAnyPayload)
  const [argsExpanded, setArgsExpanded] = useState(searchMatchedArgs)
  const [outputExpanded, setOutputExpanded] = useState(searchMatchedOutput)
  const [copiedField, setCopiedField] = useState<'args' | 'output' | null>(null)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!searchMatchedAnyPayload) return
    setExpanded(true)
    if (searchMatchedArgs) setArgsExpanded(true)
    if (searchMatchedOutput) setOutputExpanded(true)
  }, [searchMatchedAnyPayload, searchMatchedArgs, searchMatchedOutput, normalizedSearchQuery])

  useEffect(() => {
    if (!focusExpandNonce) return
    setExpanded(true)
    const raf = window.requestAnimationFrame(() => {
      rowRef.current?.scrollIntoView?.({ block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [focusExpandNonce])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const summary = useMemo(() => summarizeToolCall(tc), [tc])
  const fileTarget = useMemo(() => extractToolCallFileTarget(tc), [tc])

  const argsView = useMemo(
    () =>
      expanded && tc.argsPreview
        ? formatCollapsibleOutput(tc.argsPreview, {
            maxChars: TOOL_ARGS_COLLAPSE_CHARS,
            maxLines: TOOL_ARGS_COLLAPSE_LINES
          })
        : null,
    [expanded, tc.argsPreview]
  )

  const outputView = useMemo(
    () =>
      expanded && tc.outputPreview
        ? formatCollapsibleOutput(tc.outputPreview, {
            maxChars: TOOL_OUTPUT_COLLAPSE_CHARS,
            maxLines: TOOL_OUTPUT_COLLAPSE_LINES
          })
        : null,
    [expanded, tc.outputPreview]
  )

  const handleCopyToolText = async (field: 'args' | 'output', text: string) => {
    const ok = await copyToClipboard(text)
    if (!ok) {
      pushToast({
        tone: 'error',
        message: `复制工具${field === 'args' ? '参数' : '输出'}失败：剪贴板不可用`
      })
      return
    }
    setCopiedField(field)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedField(null)
      copyTimerRef.current = null
    }, 1500)
  }

  const statusIcon =
    tc.status === 'running' ? (
      <Loader2 size={12} className="spin" style={{ color: 'var(--accent)', flexShrink: 0 }} />
    ) : tc.status === 'error' ? (
      <XCircle size={12} style={{ color: 'var(--red)', flexShrink: 0 }} />
    ) : (
      <CheckCircle2 size={12} style={{ color: 'var(--green)', flexShrink: 0 }} />
    )

  const canExpand = summary.hasPayload || Boolean(tc.autoReview?.reason)

  return (
    <div
      ref={rowRef}
      data-call-id={tc.callId}
      className={`tool-call-row${tc.status === 'error' ? ' is-error' : ''}${
        expanded ? ' is-expanded' : ''
      }`}
    >
      <div className="tool-call-row-head">
        <button
          type="button"
          className="tool-call-summary-btn"
          disabled={!canExpand}
          aria-expanded={canExpand ? expanded : undefined}
          onClick={() => {
            if (canExpand) setExpanded((v) => !v)
          }}
        >
          <ChevronRight
            size={11}
            className={`fold-chevron${expanded ? ' open' : ''}${
              canExpand ? '' : ' muted-hidden'
            }`}
          />
          {statusIcon}
          <strong className="tool-call-title">{summary.title}</strong>
          {summary.detail && <span className="tool-call-detail ellipsis">{summary.detail}</span>}
          <span className="tool-call-meta">
            {tc.autoReview?.decision === 'auto-approved' && (
              <span
                className="tool-call-autoreview-badge is-approved"
                title={
                  tc.autoReview.reason
                    ? `自动放行：${tc.autoReview.reason}`
                    : '已由自动审阅放行'
                }
              >
                自动放行
              </span>
            )}
            {tc.autoReview?.decision === 'escalated' && (
              <span
                className="tool-call-autoreview-badge is-escalated"
                title={
                  tc.autoReview.reason
                    ? `已升级人工审批：${tc.autoReview.reason}`
                    : '已升级人工审批'
                }
              >
                转人工审批
              </span>
            )}
            {tc.autoReview?.decision === 'denied' && (
              <span
                className="tool-call-autoreview-badge is-denied"
                title={
                  tc.autoReview.reason
                    ? `自动拦截：${tc.autoReview.reason}`
                    : '已被自动审阅拦截'
                }
              >
                自动拦截
              </span>
            )}
            {tc.status === 'error' && <span className="tool-call-err-tag">失败</span>}
            {summary.outputLineCount > 0 && (
              <span className="tool-call-lines">{summary.outputLineCount} 行</span>
            )}
          </span>
        </button>

        {isSubagentToolCall(tc) && onInspectSubagent && (
          <button
            type="button"
            className="tool-call-open-file-btn tool-call-inspect-subagent-btn"
            title="在右侧工作台查看子 Agent 实时详情"
            aria-label="在右侧工作台查看子 Agent 实时详情"
            onClick={() => onInspectSubagent(tc.callId)}
          >
            <Bot size={11} />
            <span>查看进度</span>
          </button>
        )}

        {!isSubagentToolCall(tc) && isInspectableBackgroundTask && onInspectBackgroundTask && (
          <button
            type="button"
            className="tool-call-open-file-btn tool-call-inspect-subagent-btn"
            title="在右侧工作台查看后台任务详情"
            aria-label="在右侧工作台查看后台任务详情"
            onClick={() => onInspectBackgroundTask(tc.callId)}
          >
            <Activity size={11} />
            <span>查看任务</span>
          </button>
        )}

        {fileTarget && onOpenWorkspacePath && (
          <button
            type="button"
            className="tool-call-open-file-btn"
            draggable
            data-drag-file-path={fileTarget.rawPath}
            data-drag-file-label={extractFileBaseName(fileTarget.rawPath)}
            title={`在右侧工作台打开预览（可拖拽至输入框）：${fileTarget.rawPath}`}
            aria-label={`打开文件 ${extractFileBaseName(fileTarget.rawPath)}`}
            onClick={() =>
              onOpenWorkspacePath(fileTarget.rawPath, {
                startLine: fileTarget.startLine,
                endLine: fileTarget.endLine
              })
            }
          >
            <ExternalLink size={11} />
            <span>预览</span>
          </button>
        )}
      </div>

      {expanded && (argsView || outputView || tc.autoReview?.reason) && (
        <div className="tool-call-body">
          {tc.autoReview?.reason && (
            <div className="tool-call-autoreview-reason">
              <span className="tool-call-section-label">自动审阅说明：</span>
              <span>{tc.autoReview.reason}</span>
            </div>
          )}
          {argsView && (
            <div className="tool-call-section">
              <div className="tool-call-section-head">
                <div className="tool-call-section-label">参数</div>
                <button
                  type="button"
                  className="ghost tool-call-copy-btn"
                  title="复制完整参数"
                  aria-label="复制工具参数"
                  onClick={() => void handleCopyToolText('args', argsView.fullText)}
                >
                  {copiedField === 'args' ? (
                    <>
                      <Check size={11} style={{ color: 'var(--green)' }} />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy size={11} />
                      <span>复制</span>
                    </>
                  )}
                </button>
              </div>
              <pre
                className={`tool-call-output tool-call-args-block${
                  argsExpanded ? ' is-expanded' : ''
                }`}
              >
                {argsExpanded || !argsView.isTruncated ? argsView.fullText : `${argsView.preview}…`}
              </pre>
              {argsView.isTruncated && (
                <button
                  type="button"
                  className="ghost tool-call-toggle"
                  onClick={() => setArgsExpanded((v) => !v)}
                >
                  {argsExpanded ? '收起参数' : `展开完整参数 (+${argsView.omittedChars} 字符)`}
                </button>
              )}
            </div>
          )}

          {outputView && (
            <div className="tool-call-section">
              <div className="tool-call-section-head">
                <div className="tool-call-section-label">输出</div>
                <button
                  type="button"
                  className="ghost tool-call-copy-btn"
                  title="复制完整输出"
                  aria-label="复制工具输出"
                  onClick={() => void handleCopyToolText('output', outputView.fullText)}
                >
                  {copiedField === 'output' ? (
                    <>
                      <Check size={11} style={{ color: 'var(--green)' }} />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy size={11} />
                      <span>复制</span>
                    </>
                  )}
                </button>
              </div>
              <pre className={`tool-call-output${outputExpanded ? ' is-expanded' : ''}`}>
                {outputExpanded || !outputView.isTruncated
                  ? outputView.fullText
                  : `${outputView.preview}\n...`}
              </pre>
              {outputView.isTruncated && (
                <button
                  type="button"
                  className="ghost tool-call-toggle"
                  onClick={() => setOutputExpanded((v) => !v)}
                >
                  {outputExpanded
                    ? '收起输出'
                    : `展开完整输出 (${outputView.originalLines} 行 / ${outputView.originalChars} 字符)`}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
})

interface ThinkingFoldProps {
  thinking: string
  isActivelyThinking?: boolean
  defaultOpen?: boolean
  open?: boolean
  onToggle?: () => void
}

const ThinkingFold: React.FC<ThinkingFoldProps> = memo(
  ({ thinking, isActivelyThinking = false, defaultOpen = false, open, onToggle }) => {
    const [localOpen, setLocalOpen] = useState(defaultOpen)
    useEffect(() => {
      if (defaultOpen) setLocalOpen(true)
    }, [defaultOpen])
    const isControlled = open !== undefined && onToggle !== undefined
    const isOpen = isControlled ? open : localOpen
    const handleToggle = isControlled ? onToggle : () => setLocalOpen((v) => !v)

    const preview = useMemo(() => extractThinkingPreview(thinking), [thinking])
    const label = isActivelyThinking ? '正在思考…' : '思考过程'

    return (
      <div className={`fold-box thinking-fold${isActivelyThinking ? ' is-active' : ''}${isOpen ? ' is-open' : ''}`}>
        <button
          type="button"
          className="fold-trigger"
          aria-expanded={isOpen}
          onClick={handleToggle}
        >
          <ChevronRight size={12} className={`fold-chevron${isOpen ? ' open' : ''}`} />
          <Brain
            size={13}
            style={{ color: isActivelyThinking ? 'var(--tone-purple-text)' : 'var(--purple)', flexShrink: 0 }}
          />
          <span className="fold-title">{label}</span>
          {!isOpen && preview && <span className="fold-preview ellipsis">{preview}</span>}
          <span className="fold-meta">{formatCompactCharCount(thinking.length)}</span>
        </button>
        {isOpen && <pre className="thinking-pre">{thinking}</pre>}
      </div>
    )
  }
)

interface ToolCallsFoldProps {
  toolCalls: ChatToolCallItem[]
  isStreaming?: boolean
  defaultOpen?: boolean
  open?: boolean
  onToggle?: () => void
  collapseSucceededTools?: boolean
  onToggleSucceededTools?: () => void
  searchHighlightQuery?: string | null
  onOpenWorkspacePath?: OpenWorkspacePathHandler
  onInspectSubagent?: (callId: string) => void
  onInspectBackgroundTask?: (callId: string) => void
  visibleBackgroundTaskCallIds?: ReadonlySet<string>
  focusedToolCall?: { callId: string; nonce: number } | null
}

const ToolCallsFold: React.FC<ToolCallsFoldProps> = memo(
  ({
    toolCalls,
    isStreaming = false,
    defaultOpen = false,
    open,
    onToggle,
    collapseSucceededTools = false,
    onToggleSucceededTools,
    searchHighlightQuery,
    onOpenWorkspacePath,
    onInspectSubagent,
    onInspectBackgroundTask,
    visibleBackgroundTaskCallIds,
    focusedToolCall
  }) => {
    const [localOpen, setLocalOpen] = useState(defaultOpen)
    const [localSucceededExpanded, setLocalSucceededExpanded] = useState(false)
    const [focusErrorTarget, setFocusErrorTarget] = useState<{
      callId: string
      nonce: number
    } | null>(null)
    useEffect(() => {
      if (defaultOpen) setLocalOpen(true)
    }, [defaultOpen])
    const isControlled = open !== undefined && onToggle !== undefined
    const isOpen = isControlled ? open : localOpen
    const handleToggle = isControlled ? onToggle : () => setLocalOpen((v) => !v)

    const batch = useMemo(() => summarizeToolBatch(toolCalls), [toolCalls])
    const settledErrorSummary = useMemo(
      () => (!isStreaming && batch.errorTools.length > 0 ? formatSettledToolErrorsSummary(batch.errorTools) : ''),
      [isStreaming, batch.errorTools]
    )
    const succeededTools = useMemo(
      () => toolCalls.filter((tc) => tc.status === 'done'),
      [toolCalls]
    )
    const nonSucceededTools = useMemo(
      () => toolCalls.filter((tc) => tc.status !== 'done'),
      [toolCalls]
    )
    const shouldFoldSucceeded =
      !isStreaming &&
      collapseSucceededTools &&
      succeededTools.length > 0 &&
      nonSucceededTools.length > 0 &&
      (onToggleSucceededTools ? true : !localSucceededExpanded)
    const handleExpandSucceeded = () => {
      if (onToggleSucceededTools) {
        onToggleSucceededTools()
      } else {
        setLocalSucceededExpanded((v) => !v)
      }
    }
    const isRunning = isStreaming && batch.runningCount > 0
    const title = isRunning ? '工具执行中' : '工具调用'
    const metaLabel = isRunning ? `${batch.doneCount}/${batch.total}` : `${batch.total} 步`

    const handleInspectErrorTool = (targetCallId?: string) => {
      const errId = targetCallId ?? findLastErrorToolCallId(toolCalls)
      if (errId) {
        setFocusErrorTarget({ callId: errId, nonce: Date.now() })
      }
      if (!isOpen) {
        handleToggle()
      }
    }

    return (
      <div className={`fold-box tool-fold${isRunning ? ' is-active' : ''}${isOpen ? ' is-open' : ''}`}>
        <button
          type="button"
          className="fold-trigger"
          aria-expanded={isOpen}
          onClick={handleToggle}
        >
          <ChevronRight size={12} className={`fold-chevron${isOpen ? ' open' : ''}`} />
          <Wrench
            size={12}
            style={{ color: isRunning ? 'var(--accent)' : 'var(--text-2)', flexShrink: 0 }}
          />
          <span className="fold-title">{title}</span>
          {!isOpen && batch.activeLabel && (
            <span className="fold-preview ellipsis">{batch.activeLabel}</span>
          )}
          {batch.errorCount > 0 && (
            <span className="fold-error-pill">{batch.errorCount} 失败</span>
          )}
          <span className="fold-meta">{metaLabel}</span>
        </button>

        {!isOpen && isStreaming && batch.errorTools.length > 0 && (
          <div className="fold-inline-errors">
            {batch.errorTools.slice(-2).map((tc) => {
              const s = summarizeToolCall(tc)
              return (
                <button
                  key={tc.callId}
                  type="button"
                  className="fold-inline-error-row"
                  onClick={() => handleInspectErrorTool(tc.callId)}
                >
                  <XCircle size={11} style={{ color: 'var(--red)', flexShrink: 0 }} />
                  <span className="ellipsis">
                    {s.detail ? `${s.title} · ${s.detail}` : s.title}
                  </span>
                  <span className="fold-inline-error-hint">点击查看</span>
                </button>
              )
            })}
          </div>
        )}

        {!isOpen && !isStreaming && settledErrorSummary && (
          <div className="fold-inline-errors is-settled">
            <button
              type="button"
              className="fold-inline-error-row"
              onClick={() => handleInspectErrorTool()}
            >
              <XCircle size={11} style={{ color: 'var(--red)', flexShrink: 0 }} />
              <span className="ellipsis">失败：{settledErrorSummary}</span>
              <span className="fold-inline-error-hint">点击展开</span>
            </button>
          </div>
        )}

        {isOpen && (
          <div className="tool-call-list">
            {shouldFoldSucceeded ? (
              <>
                {nonSucceededTools.map((tc) => (
                  <ToolCallItemView
                    key={tc.callId}
                    tc={tc}
                    focusExpandNonce={
                      focusedToolCall?.callId === tc.callId
                        ? focusedToolCall.nonce
                        : focusErrorTarget?.callId === tc.callId
                          ? focusErrorTarget.nonce
                          : undefined
                    }
                    searchHighlightQuery={searchHighlightQuery}
                    onOpenWorkspacePath={onOpenWorkspacePath}
                    onInspectSubagent={onInspectSubagent}
                    onInspectBackgroundTask={onInspectBackgroundTask}
                    isInspectableBackgroundTask={Boolean(
                      visibleBackgroundTaskCallIds?.has(tc.callId)
                    )}
                  />
                ))}
                <button
                  type="button"
                  className="tool-succeeded-fold-bar"
                  aria-expanded={false}
                  onClick={handleExpandSucceeded}
                >
                  <ChevronRight size={11} />
                  <span>已自动折叠 {succeededTools.length} 项先前成功步骤（点击展开）</span>
                </button>
              </>
            ) : (
              toolCalls.map((tc) => (
                <ToolCallItemView
                  key={tc.callId}
                  tc={tc}
                  focusExpandNonce={
                    focusedToolCall?.callId === tc.callId
                      ? focusedToolCall.nonce
                      : focusErrorTarget?.callId === tc.callId
                        ? focusErrorTarget.nonce
                        : undefined
                  }
                  searchHighlightQuery={searchHighlightQuery}
                  onOpenWorkspacePath={onOpenWorkspacePath}
                  onInspectSubagent={onInspectSubagent}
                  onInspectBackgroundTask={onInspectBackgroundTask}
                  isInspectableBackgroundTask={Boolean(
                    visibleBackgroundTaskCallIds?.has(tc.callId)
                  )}
                />
              ))
            )}
          </div>
        )}
      </div>
    )
  }
)

export interface MessageLightboxItem {
  att: StagedAttachment
  src: string
}

const MessageAttachmentsGallery: React.FC<{
  sessionId: string
  attachments: StagedAttachment[]
  onOpenLightbox?: (items: MessageLightboxItem[], index: number) => void
}> = memo(({ sessionId, attachments, onOpenLightbox }) => {
  const [previews, setPreviews] = useState<Record<string, string | null | undefined>>(() => {
    const initial: Record<string, string | null | undefined> = {}
    for (const att of attachments) {
      initial[att.id] = getCachedSessionAttachmentPreview(sessionId, att.absPath)
    }
    return initial
  })
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const nextInitial: Record<string, string | null | undefined> = {}
    const pending: StagedAttachment[] = []
    for (const att of attachments) {
      const cached = getCachedSessionAttachmentPreview(sessionId, att.absPath)
      nextInitial[att.id] = cached
      if (cached === undefined) {
        pending.push(att)
      }
    }
    setPreviews(nextInitial)
    if (pending.length === 0) return

    const reader = transport.readSessionAttachment?.bind(transport)
    for (const att of pending) {
      void loadSessionAttachmentPreview(sessionId, att, reader).then((dataUrl) => {
        if (cancelled) return
        setPreviews((prev) =>
          prev[att.id] === dataUrl ? prev : { ...prev, [att.id]: dataUrl }
        )
      })
    }
    return () => {
      cancelled = true
    }
  }, [sessionId, attachments])

  const previewableItems = useMemo<MessageLightboxItem[]>(
    () =>
      attachments
        .map((att) => {
          const src = previews[att.id]
          return typeof src === 'string' && src ? { att, src } : null
        })
        .filter((item): item is MessageLightboxItem => item !== null),
    [attachments, previews]
  )

  const handleCopyImage = useCallback(async (att: StagedAttachment, src: string) => {
    const ok = await copyImageToClipboard(src)
    if (!ok) {
      pushToast({
        tone: 'error',
        message: '复制图片失败：剪贴板不可用'
      })
      return
    }
    setCopiedId(att.id)
    pushToast({
      id: `msg-img-copy-${att.id}`,
      tone: 'success',
      message: `已复制图片：${att.fileName}`,
      durationMs: 1800
    })
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId(null)
      copyTimerRef.current = null
    }, 1600)
  }, [])

  const openAtAttachment = useCallback(
    (attId: string) => {
      if (!onOpenLightbox || previewableItems.length === 0) return
      const idx = previewableItems.findIndex((item) => item.att.id === attId)
      if (idx >= 0) {
        onOpenLightbox(previewableItems, idx)
      }
    },
    [onOpenLightbox, previewableItems]
  )

  return (
    <div className="msg-attachments-grid">
      {attachments.map((att) => {
        const src = previews[att.id]
        const isCopied = copiedId === att.id
        if (typeof src === 'string' && src) {
          return (
            <div
              key={att.id}
              className="msg-attachment-card"
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                useContextMenuStore.getState().openMenu({
                  x: e.clientX,
                  y: e.clientY,
                  items: [
                    {
                      id: 'copy-image',
                      label: '复制图片',
                      onSelect: () => {
                        void handleCopyImage(att, src)
                      }
                    },
                    {
                      id: 'open-lightbox',
                      label: '查看大图',
                      onSelect: () => openAtAttachment(att.id)
                    },
                    {
                      id: 'copy-name',
                      label: '复制文件名',
                      onSelect: () => {
                        void copyToClipboard(att.fileName).then((ok) => {
                          if (ok) {
                            pushToast({
                              id: 'msg-img-name-copied',
                              tone: 'success',
                              message: '已复制文件名',
                              durationMs: 1500
                            })
                          }
                        })
                      }
                    }
                  ]
                })
              }}
            >
              <button
                type="button"
                className="msg-attachment-thumb-btn"
                title={`点击查看大图：${att.fileName}${att.size > 0 ? `（${formatHandoffBytes(att.size)}）` : ''}`}
                onClick={() => openAtAttachment(att.id)}
              >
                <img src={src} alt={att.fileName} className="msg-attachment-img" loading="lazy" />
                <span className="msg-attachment-meta">
                  <span className="msg-attachment-caption ellipsis">{att.fileName}</span>
                  <span className="msg-attachment-sub ellipsis">
                    {att.size > 0 ? formatHandoffBytes(att.size) : '点击查看大图'}
                  </span>
                </span>
              </button>
              <button
                type="button"
                className={`msg-attachment-copy-btn${isCopied ? ' is-copied' : ''}`}
                title={isCopied ? '已复制图片' : '复制图片到剪贴板'}
                aria-label={`复制图片 ${att.fileName}`}
                onClick={(e) => {
                  e.stopPropagation()
                  void handleCopyImage(att, src)
                }}
              >
                {isCopied ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          )
        }
        if (src === undefined) {
          return (
            <div key={att.id} className="msg-attachment-skeleton" title={att.fileName}>
              <Loader2 size={14} className="spin" />
              <span className="ellipsis">{att.fileName}</span>
            </div>
          )
        }
        return (
          <span
            key={att.id}
            className="badge msg-attachment-missing"
            title={`${att.fileName}（临时图片文件已清理或不存在）`}
          >
            <Paperclip size={11} />
            <span className="ellipsis">{att.fileName}</span>
          </span>
        )
      })}
    </div>
  )
})

const ForkArrowIcon: React.FC<{ size?: number }> = ({ size = 14 }) => (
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

interface ChatMessageCardProps {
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
  onSetFeedback?: (messageId: string, feedback: ChatMessageFeedback | null) => void
  onOpenWorkspacePath?: OpenWorkspacePathHandler
  onInspectSubagent?: (callId: string) => void
  onInspectBackgroundTask?: (callId: string) => void
  visibleBackgroundTaskCallIds?: ReadonlySet<string>
  focusedToolCall?: { callId: string; nonce: number } | null
  onOpenAttachmentLightbox?: (items: MessageLightboxItem[], index: number) => void
}

const ChatMessageCard: React.FC<ChatMessageCardProps> = memo(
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
    onSetFeedback,
    onOpenWorkspacePath,
    onInspectSubagent,
    onInspectBackgroundTask,
    visibleBackgroundTaskCallIds,
    focusedToolCall,
    onOpenAttachmentLightbox
  }) => {
    const [copied, setCopied] = useState(false)
    const [checkpointOpen, setCheckpointOpen] = useState(
      () => msg.role === 'checkpoint' && Boolean(isSearchActive && activeSearchQuery)
    )
    const copyTimerRef = useRef<number | null>(null)

    useEffect(() => {
      if (msg.role === 'checkpoint' && isSearchActive && activeSearchQuery) {
        setCheckpointOpen(true)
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
              ...(msg.role === 'user' ? { highlightPromptTokens: true } : {})
            })
          : '',
      [displayContent, expandedCodeBlocks, msg.role]
    )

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

    const failedAnalysis = useMemo(
      () =>
        analyzeFailedOrRateLimitedTurn(msg, {
          isTrailingErrorTurn,
          externalErrorMessage,
          externalErrorCode
        }),
      [msg, isTrailingErrorTurn, externalErrorMessage, externalErrorCode]
    )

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
      return (
        <div className={`msg-row user${msg.steered ? ' is-steered' : ''}${searchRowClass}`}>
          <div className="msg-bubble-user">
            {msg.attachments && msg.attachments.length > 0 && (
              <MessageAttachmentsGallery
                sessionId={msg.sessionId}
                attachments={msg.attachments}
                onOpenLightbox={onOpenAttachmentLightbox}
              />
            )}
            <div
              className="md-body"
              data-code-scope-id={msg.id}
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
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
                {engine === 'agy' ? 'Antigravity' : 'Codex'}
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

          {msg.warnings && msg.warnings.length > 0 && (
            <div className="msg-warnings-box">
              {msg.warnings.map((w, idx) => (
                <div key={idx} className="msg-warning-item">
                  <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                  <span>{w}</span>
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

const EMPTY_CHAT_MESSAGES: ChatMessage[] = []
const EMPTY_PENDING_APPROVALS: PendingApproval[] = []
const EMPTY_QUEUED_ITEMS: QueuedPromptItem[] = []
const EMPTY_STASHED_ITEMS: PromptStashItem[] = []

export const ChatPane: React.FC = () => {
  const {
    projects,
    sessions,
    activeSessionId,
    selectedProjectId,
    settings,
    workspaceLoading,
    selectProject,
    selectSession,
    createSession,
    switchEmptySessionEngine,
    refreshWorkspace,
    updateSession,
    openSettingsTab
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      selectedProjectId: s.selectedProjectId,
      settings: s.settings,
      workspaceLoading: s.loading,
      selectProject: s.selectProject,
      selectSession: s.selectSession,
      createSession: s.createSession,
      switchEmptySessionEngine: s.switchEmptySessionEngine,
      refreshWorkspace: s.refreshWorkspace,
      updateSession: s.updateSession,
      openSettingsTab: s.openSettingsTab
    }))
  )

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )
  const activeProject = useMemo(
    () =>
      projects.find((p) => p.id === (activeSession?.projectId ?? selectedProjectId)) ?? null,
    [projects, activeSession, selectedProjectId]
  )
  const activeProjectId = activeProject?.id ?? null

  const {
    activeMessagesFromStore,
    streaming,
    usageSummary,
    liveUsage,
    modelsBySession,
    modelsByEngine,
    modelsLoadingByEngine,
    activeSessionRateLimit,
    activeApprovalsFromStore,
    sendingBySession,
    turnStartedAt,
    lastCompletedSpeed,
    isResuming,
    compactingBySession,
    isContextCompactedStale,
    sessionError,
    recoverableError,
    activeStall,
    activeSessionSupportsSteerRaw,
    activeServiceTier,
    activeReasoningSummary,
    setSessionCodexPrefs,
    loadSession,
    loadEngineModels,
    sendPrompt,
    steerTurn,
    setMode,
    respondApproval,
    respondUserInput,
    abortTurn,
    forceStopSession,
    dismissStall,
    resumeSession,
    triggerCompact,
    setMessageFeedback
  } = useChatStore(
    useShallow((s) => ({
      activeMessagesFromStore: activeSessionId ? s.messagesBySession[activeSessionId] : undefined,
      streaming: activeSessionId ? s.streamingBySession[activeSessionId] : undefined,
      usageSummary: activeSessionId ? s.usageSummaryBySession[activeSessionId] : undefined,
      liveUsage: activeSessionId ? s.liveUsageBySession[activeSessionId] : undefined,
      modelsBySession: s.modelsBySession,
      modelsByEngine: s.modelsByEngine,
      modelsLoadingByEngine: s.modelsLoadingByEngine,
      activeSessionRateLimit: activeSessionId ? s.rateLimitBySession[activeSessionId] : undefined,
      activeApprovalsFromStore: activeSessionId ? s.approvalsBySession[activeSessionId] : undefined,
      sendingBySession: s.sendingBySession,
      turnStartedAt: activeSessionId ? s.turnStartedAtBySession[activeSessionId] : undefined,
      lastCompletedSpeed: activeSessionId ? s.lastTurnSpeedBySession[activeSessionId] ?? null : null,
      isResuming: activeSessionId ? Boolean(s.resumingBySession[activeSessionId]) : false,
      compactingBySession: s.compactingBySession,
      isContextCompactedStale: activeSessionId
        ? Boolean(s.compactedContextStaleBySession[activeSessionId])
        : false,
      sessionError: activeSessionId ? s.errorBySession[activeSessionId] ?? null : null,
      recoverableError: activeSessionId ? s.recoverableErrorBySession[activeSessionId] ?? null : null,
      activeStall: activeSessionId ? s.stalledBySession[activeSessionId] ?? null : null,
      activeSessionSupportsSteerRaw: activeSessionId
        ? s.supportsSteerBySession[activeSessionId]
        : undefined,
      activeServiceTier: activeSessionId ? s.serviceTierBySession[activeSessionId] ?? null : null,
      activeReasoningSummary: activeSessionId
        ? s.reasoningSummaryBySession[activeSessionId] ?? null
        : null,
      setSessionCodexPrefs: s.setSessionCodexPrefs,
      loadSession: s.loadSession,
      loadEngineModels: s.loadEngineModels,
      sendPrompt: s.sendPrompt,
      steerTurn: s.steerTurn,
      setMode: s.setMode,
      respondApproval: s.respondApproval,
      respondUserInput: s.respondUserInput,
      abortTurn: s.abortTurn,
      forceStopSession: s.forceStopSession,
      dismissStall: s.dismissStall,
      resumeSession: s.resumeSession,
      triggerCompact: s.triggerCompact,
      setMessageFeedback: s.setMessageFeedback
    }))
  )

  const {
    openFilePreview,
    openExternalFilePreview,
    openDiffTab,
    setWorkbenchActiveTab,
    refreshSessionDiffs,
    activeProjectVcsDirtyCount,
    activeProjectVcsBranch,
    activeSessionDiffs
  } = useWorkbenchStore(
    useShallow((s) => ({
      openFilePreview: s.openFilePreview,
      openExternalFilePreview: s.openExternalFilePreview,
      openDiffTab: s.openDiffTab,
      setWorkbenchActiveTab: s.setActiveTab,
      refreshSessionDiffs: s.refreshSessionDiffs,
      activeProjectVcsDirtyCount: activeProjectId
        ? s.byProject[activeProjectId]?.vcsStatus?.length ?? 0
        : 0,
      activeProjectVcsBranch: activeProjectId
        ? s.byProject[activeProjectId]?.vcsBranch ?? null
        : null,
      activeSessionDiffs: activeSessionId ? s.sessionDiffsBySession[activeSessionId] : undefined
    }))
  )
  const ensureRightVisible = useLayoutStore((s) => s.ensureRightVisible)
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)
  const caps = useRemoteCapabilities()
  const remoteProfiles = useRemoteHostStore((s) => s.profiles)
  const activeRemoteProfileId = useRemoteHostStore((s) => s.activeProfileId)
  const remoteConnectionState = useRemoteHostStore((s) => s.connectionState)
  const openRemoteConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()
  const loadSessionHandoffs = useHandoffStore((s) => s.loadSessionHandoffs)
  const openHandoffDrawer = useHandoffStore((s) => s.openHandoffDrawer)
  const closeHandoffDrawer = useHandoffStore((s) => s.closeHandoffDrawer)

  const [tagsOpen, setTagsOpen] = useState(false)
  const [tagDraft, setTagDraft] = useState('')
  const [tagSubmitting, setTagSubmitting] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [sessionChangesExpanded, setSessionChangesExpanded] = useState(false)
  const [openingReviewPath, setOpeningReviewPath] = useState<string | null>(null)
  const [activeOutlineMessageId, setActiveOutlineMessageId] = useState<string | null>(null)
  const [exportOpts, setExportOpts] = useState({
    includeThinking: false,
    includeToolCalls: true,
    includeUsageHeader: true
  })
  const [chatNotice, setChatNotice] = useState<ChatNoticeState | null>(null)
  const noticeTimerRef = useRef<number | null>(null)
  const headerPopoverRootRef = useRef<HTMLDivElement | null>(null)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [msgLightbox, setMsgLightbox] = useState<{
    items: MessageLightboxItem[]
    index: number
  } | null>(null)
  const [msgLightboxCopied, setMsgLightboxCopied] = useState(false)
  const msgLightboxCopyTimerRef = useRef<number | null>(null)

  const handleOpenAttachmentLightbox = useCallback(
    (items: MessageLightboxItem[], index: number) => {
      if (items.length === 0) return
      setMsgLightboxCopied(false)
      setMsgLightbox({
        items,
        index: Math.max(0, Math.min(index, items.length - 1))
      })
    },
    []
  )

  const stepMsgLightbox = useCallback((delta: -1 | 1) => {
    setMsgLightbox((cur) => {
      if (!cur || cur.items.length <= 1) return cur
      const nextIndex = (cur.index + delta + cur.items.length) % cur.items.length
      return { ...cur, index: nextIndex }
    })
    setMsgLightboxCopied(false)
  }, [])

  const handleCopyMsgLightboxImage = useCallback(async () => {
    const active = msgLightbox ? msgLightbox.items[msgLightbox.index] : null
    if (!active?.src) return
    const ok = await copyImageToClipboard(active.src)
    if (!ok) {
      pushToast({
        tone: 'error',
        message: '复制图片失败：剪贴板不可用'
      })
      return
    }
    setMsgLightboxCopied(true)
    pushToast({
      id: 'chat-lightbox-copied',
      tone: 'success',
      message: `已复制图片：${active.att.fileName}`,
      durationMs: 1800
    })
    if (msgLightboxCopyTimerRef.current !== null) {
      window.clearTimeout(msgLightboxCopyTimerRef.current)
    }
    msgLightboxCopyTimerRef.current = window.setTimeout(() => {
      setMsgLightboxCopied(false)
      msgLightboxCopyTimerRef.current = null
    }, 1600)
  }, [msgLightbox])

  useEffect(() => {
    setMsgLightbox(null)
    setMsgLightboxCopied(false)
  }, [activeSessionId])

  useEffect(() => {
    return () => {
      if (msgLightboxCopyTimerRef.current !== null) {
        window.clearTimeout(msgLightboxCopyTimerRef.current)
        msgLightboxCopyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!msgLightbox || msgLightbox.items.length <= 1) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        stepMsgLightbox(-1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        stepMsgLightbox(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [msgLightbox, stepMsgLightbox])
  const titleComposingRef = useRef(false)
  const tagComposingRef = useRef(false)
  const [focusSignal, setFocusSignal] = useState(0)
  const [quotesBySession, setQuotesBySession] = useState<Record<string, ChatQuoteItem[]>>({})
  const quotesBySessionRef = useRef<Record<string, ChatQuoteItem[]>>({})
  quotesBySessionRef.current = quotesBySession
  const chatMainRef = useRef<HTMLDivElement | null>(null)
  const isPointerSelectingRef = useRef(false)
  const selectionCopyTimerRef = useRef<number | null>(null)
  const [selectionCopied, setSelectionCopied] = useState(false)
  const [selectionToolbar, setSelectionToolbar] = useState<{
    text: string
    messageId: string | null
    role: ChatQuoteRole
    codeLang: string | null
    position: ToolbarPosition
  } | null>(null)

  const sideChatThread = useSideChatStore((s) =>
    activeSessionId ? s.byMainSession[activeSessionId] : undefined
  )
  const openSideChatWithQuote = useSideChatStore((s) => s.openWithQuote)
  const toggleSideChatOpen = useSideChatStore((s) => s.toggleOpen)

  const sideChatOpen = Boolean(sideChatThread?.open)
  const subagentPanelState = useSubagentPanelStore((s) =>
    activeSessionId ? s.bySession[activeSessionId] : undefined
  )
  const subagentPanelOpen = Boolean(subagentPanelState?.open)
  const closeSubagentPanel = useSubagentPanelStore((s) => s.closePanel)
  const toggleSubagentPanel = useSubagentPanelStore((s) => s.togglePanel)
  const selectSubagentByCallId = useSubagentPanelStore((s) => s.selectSubagentByCallId)
  const selectActivityTarget = useSubagentPanelStore((s) => s.selectActivityTarget)
  const pendingToolJump = useSubagentPanelStore((s) => s.pendingToolJump)
  const clearToolCallJump = useSubagentPanelStore((s) => s.clearToolCallJump)
  const activityToggleBtnRef = useRef<HTMLButtonElement | null>(null)
  const [focusedToolCall, setFocusedToolCall] = useState<{ callId: string; nonce: number } | null>(
    null
  )
  const toolJumpRafRef = useRef<number | null>(null)
  const boundSideSessionId = sideChatThread?.sideSessionId ?? null
  const boundSideBaseCount = sideChatThread?.baseMessageCount ?? 0
  const sideChatIsSending = boundSideSessionId ? Boolean(sendingBySession[boundSideSessionId]) : false
  const boundSideMessageLength = useChatStore((s) =>
    boundSideSessionId ? s.messagesBySession[boundSideSessionId]?.length ?? 0 : 0
  )
  const sideChatMsgCount = boundSideSessionId
    ? Math.max(0, boundSideMessageLength - boundSideBaseCount)
    : 0

  const hiddenSideChatSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const s of sessions) {
      if (isSideChatSession(s)) ids.add(s.id)
    }
    return ids
  }, [sessions])

  useEffect(() => {
    return () => {
      if (selectionCopyTimerRef.current !== null) {
        window.clearTimeout(selectionCopyTimerRef.current)
        selectionCopyTimerRef.current = null
      }
    }
  }, [])

  const activeQuotes = useMemo(
    () => (activeSessionId ? quotesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, quotesBySession]
  )

  const handleAddQuoteToMainChat = useCallback(
    (quote: ChatQuoteItem) => {
      if (!activeSessionId) return
      setQuotesBySession((prev) => ({
        ...prev,
        [activeSessionId]: upsertQuoteList(prev[activeSessionId] ?? [], quote)
      }))
      setFocusSignal((v) => v + 1)
    },
    [activeSessionId]
  )

  const handleRemoveMainQuote = useCallback(
    (quoteId: string) => {
      if (!activeSessionId) return
      setQuotesBySession((prev) => {
        const cur = prev[activeSessionId]
        if (!cur) return prev
        const next = cur.filter((q) => q.id !== quoteId)
        if (next.length === cur.length) return prev
        return { ...prev, [activeSessionId]: next }
      })
    },
    [activeSessionId]
  )

  const handleClearMainQuotes = useCallback(() => {
    if (!activeSessionId) return
    setQuotesBySession((prev) => {
      if (!prev[activeSessionId]?.length) return prev
      const next = { ...prev }
      delete next[activeSessionId]
      return next
    })
  }, [activeSessionId])

  const captureChatSelection = useCallback(() => {
    if (typeof window === 'undefined') return null
    const scrollEl = scrollRef.current
    const containerEl = chatMainRef.current
    if (!scrollEl || !containerEl) return null
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null

    const range = sel.getRangeAt(0)
    if (
      !scrollEl.contains(range.startContainer) ||
      !scrollEl.contains(range.endContainer)
    ) {
      return null
    }

    const toElement = (node: Node): HTMLElement | null =>
      node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement

    const startEl = toElement(range.startContainer)
    const endEl = toElement(range.endContainer)
    const commonEl = toElement(range.commonAncestorContainer)

    if (
      startEl?.closest('input, textarea, button, .chat-selection-toolbar') ||
      endEl?.closest('input, textarea, button, .chat-selection-toolbar')
    ) {
      return null
    }

    const rowEl =
      startEl?.closest('.msg-row') ??
      endEl?.closest('.msg-row') ??
      commonEl?.closest('.msg-row')
    if (!rowEl) return null

    const tableSelection = extractTableClipboardFromDomSelection(sel, scrollEl)
    const normalized = tableSelection
      ? tableSelection.plainText
      : normalizeSelectedChatText(sel.toString())
    if (!normalized) return null

    const msgWrap =
      startEl?.closest('[data-msg-id]') ??
      endEl?.closest('[data-msg-id]') ??
      commonEl?.closest('[data-msg-id]')
    const messageId = msgWrap?.getAttribute('data-msg-id') ?? null

    let role: ChatQuoteRole = 'assistant'
    if (rowEl.classList.contains('user')) role = 'user'
    else if (rowEl.classList.contains('system')) role = 'system'
    else if (rowEl.classList.contains('checkpoint')) role = 'checkpoint'

    let codeLang: string | null = null
    const startCode = startEl?.closest('pre code')
    const endCode = endEl?.closest('pre code')
    if (startCode && startCode === endCode) {
      const langMatch = startCode.className.match(/language-([\w.+-]+)/)
      codeLang = langMatch?.[1] ?? 'code'
    }

    let anchorRect = range.getBoundingClientRect()
    if (anchorRect.width === 0 && anchorRect.height === 0) {
      const rects = range.getClientRects()
      for (let i = 0; i < rects.length; i++) {
        const candidate = rects[i]!
        if (candidate.width > 0 || candidate.height > 0) {
          anchorRect = candidate
          break
        }
      }
    }
    if (anchorRect.width === 0 && anchorRect.height === 0) return null

    const containerRect = containerEl.getBoundingClientRect()
    const position = computeSelectionToolbarPosition(
      {
        top: anchorRect.top,
        left: anchorRect.left,
        width: anchorRect.width,
        height: anchorRect.height,
        bottom: anchorRect.bottom,
        right: anchorRect.right
      },
      {
        top: containerRect.top,
        left: containerRect.left,
        width: containerRect.width,
        height: containerRect.height
      },
      { width: 296, height: 36 },
      { gap: 10, padding: 10, topSafeInset: 10 }
    )

    return {
      text: normalized,
      messageId,
      role,
      codeLang,
      position
    }
  }, [])

  const syncSelectionToolbar = useCallback(() => {
    if (isPointerSelectingRef.current) return
    const captured = captureChatSelection()
    setSelectionCopied(false)
    setSelectionToolbar(captured)
  }, [captureChatSelection])

  const dismissSelectionToolbar = useCallback((clearDomSelection = false) => {
    setSelectionToolbar(null)
    setSelectionCopied(false)
    if (clearDomSelection && typeof window !== 'undefined') {
      try {
        window.getSelection()?.removeAllRanges()
      } catch {
        // Ignore selection clear failures
      }
    }
  }, [])

  useEffect(() => {
    dismissSelectionToolbar(false)
  }, [activeSessionId, dismissSelectionToolbar])

  useEffect(() => {
    const onSelectionChange = () => {
      if (isPointerSelectingRef.current) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        setSelectionToolbar((prev) => (prev ? null : prev))
        return
      }
      const scrollEl = scrollRef.current
      if (
        !scrollEl ||
        sel.rangeCount === 0 ||
        !scrollEl.contains(sel.getRangeAt(0).commonAncestorContainer)
      ) {
        setSelectionToolbar((prev) => (prev ? null : prev))
      }
    }
    const onWindowMouseUp = () => {
      if (!isPointerSelectingRef.current) return
      isPointerSelectingRef.current = false
      window.requestAnimationFrame(() => {
        syncSelectionToolbar()
      })
    }
    const onResize = () => {
      setSelectionToolbar(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectionToolbar(null)
      }
    }
    document.addEventListener('selectionchange', onSelectionChange)
    window.addEventListener('mouseup', onWindowMouseUp)
    window.addEventListener('resize', onResize)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [syncSelectionToolbar])

  const handleToolbarAddToChat = useCallback(() => {
    if (!selectionToolbar || !activeSessionId) return
    const quote = createChatQuoteItem({
      text: selectionToolbar.text,
      messageId: selectionToolbar.messageId,
      role: selectionToolbar.role,
      codeLang: selectionToolbar.codeLang
    })
    if (!quote) return
    handleAddQuoteToMainChat(quote)
    dismissSelectionToolbar(true)
  }, [selectionToolbar, activeSessionId, handleAddQuoteToMainChat, dismissSelectionToolbar])

  const handleToolbarAskInSideChat = useCallback(() => {
    if (!selectionToolbar || !activeSessionId) return
    const quote = createChatQuoteItem({
      text: selectionToolbar.text,
      messageId: selectionToolbar.messageId,
      role: selectionToolbar.role,
      codeLang: selectionToolbar.codeLang
    })
    if (!quote) return
    openSideChatWithQuote(activeSessionId, quote)
    dismissSelectionToolbar(true)
  }, [selectionToolbar, activeSessionId, openSideChatWithQuote, dismissSelectionToolbar])

  const handleToolbarCopySelection = useCallback(() => {
    if (!selectionToolbar) return
    const text = selectionToolbar.text
    void copyToClipboard(text).then((ok) => {
      if (!ok) {
        pushToast({ tone: 'error', message: '复制失败：剪贴板不可用' })
        return
      }
      setSelectionCopied(true)
      if (selectionCopyTimerRef.current !== null) {
        window.clearTimeout(selectionCopyTimerRef.current)
      }
      selectionCopyTimerRef.current = window.setTimeout(() => {
        selectionCopyTimerRef.current = null
        dismissSelectionToolbar(false)
      }, 600)
    })
  }, [selectionToolbar, dismissSelectionToolbar])

  const handleChatCopy = useCallback((e: React.ClipboardEvent<HTMLDivElement>) => {
    if (typeof window === 'undefined' || !scrollRef.current) return
    const payload = extractTableClipboardFromDomSelection(window.getSelection(), scrollRef.current)
    if (!payload) return
    e.preventDefault()
    e.clipboardData.setData('text/plain', payload.plainText)
    e.clipboardData.setData('text/html', payload.html)
  }, [])

  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [respondingApprovalIds, setRespondingApprovalIds] = useState<Record<string, 'allow' | 'deny'>>({})
  const respondingApprovalIdsRef = useRef<Record<string, 'allow' | 'deny'>>({})
  respondingApprovalIdsRef.current = respondingApprovalIds
  const [whitelistingApprovalIds, setWhitelistingApprovalIds] = useState<
    Record<string, 'session' | 'project'>
  >({})
  const whitelistingApprovalIdsRef = useRef<Record<string, 'session' | 'project'>>({})
  whitelistingApprovalIdsRef.current = whitelistingApprovalIds
  const [denyingAllApprovalsBySession, setDenyingAllApprovalsBySession] = useState<
    Record<string, boolean>
  >({})
  const denyingAllApprovalsRef = useRef<Record<string, boolean>>({})
  const [expandedApprovalIds, setExpandedApprovalIds] = useState<Record<string, boolean>>({})
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)
  const [dismissedUnansweredKey, setDismissedUnansweredKey] = useState<string | null>(null)
  const [restartingStalledModeBySession, setRestartingStalledModeBySession] = useState<
    Record<string, 'resume' | 'retry'>
  >({})
  const restartingStalledModeRef = useRef<Record<string, 'resume' | 'retry'>>({})
  const [retryingLastPromptBySession, setRetryingLastPromptBySession] = useState<
    Record<string, boolean>
  >({})
  const retryingLastPromptRef = useRef<Record<string, boolean>>({})
  const denyingAllApprovals = activeSessionId
    ? Boolean(denyingAllApprovalsBySession[activeSessionId])
    : false
  const restartingStalledMode = activeSessionId
    ? restartingStalledModeBySession[activeSessionId] ?? null
    : null
  const retryingLastPrompt = activeSessionId
    ? Boolean(retryingLastPromptBySession[activeSessionId])
    : false
  const restartingStalled = restartingStalledMode !== null

  const clearChatNotice = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
    setChatNotice(null)
  }, [])

  const showChatNotice = useCallback(
    (tone: 'success' | 'error', message: string, autoHideMs = 0) => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = null
      }
      setChatNotice({ tone, message })
      if (autoHideMs > 0) {
        noticeTimerRef.current = window.setTimeout(() => {
          setChatNotice(null)
          noticeTimerRef.current = null
        }, autoHideMs)
      }
    },
    []
  )

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!tagsOpen && !exportOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (headerPopoverRootRef.current && headerPopoverRootRef.current.contains(e.target as Node)) {
        return
      }
      setTagsOpen(false)
      setExportOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
    }
  }, [tagsOpen, exportOpen])

  useEffect(() => {
    if (!tagsOpen && !exportOpen) return
    return pushModalEscape(() => {
      setTagsOpen(false)
      setExportOpen(false)
    })
  }, [tagsOpen, exportOpen])

  const handleComposerError = useCallback(
    (msg: string) => {
      showChatNotice('error', msg)
    },
    [showChatNotice]
  )

  const messages = activeMessagesFromStore ?? EMPTY_CHAT_MESSAGES
  const turnOutlineItems = useMemo(() => buildTurnOutline(messages), [messages])
  const seededPromptHistory = useMemo(
    () => messages.filter((m) => m.role === 'user').map((m) => m.content),
    [messages]
  )

  const {
    draft: promptText,
    setDraft: setPromptText,
    attachments,
    setAttachments,
    previewUrls,
    stagingCount,
    stagingCountBySession,
    protectSubmittingAttachments,
    releaseSubmittingAttachments,
    restoreAttachments,
    replaceAttachments,
    setAttachmentPreview,
    stageImageFiles,
    removeAttachment,
    handlePaste,
    history,
    pushHistory
  } = useSessionComposer(activeSessionId, handleComposerError, seededPromptHistory)

  interface EditResendSessionState {
    messageId: string
    previewText: string
    snapshotDraft: string
    snapshotAttachments: StagedAttachment[]
    snapshotPreviewUrls: Record<string, string>
    optimisticFallback?: EditResendOptimisticFallback
  }

  const [editResendBySession, setEditResendBySession] = useState<
    Record<string, EditResendSessionState | undefined>
  >({})
  const editResendBySessionRef = useRef(editResendBySession)
  editResendBySessionRef.current = editResendBySession
  const activeEditResend = activeSessionId ? editResendBySession[activeSessionId] ?? null : null
  const activeEditResendResolvedMessageId = useMemo(
    () =>
      activeEditResend
        ? resolveEditResendTargetMessageId(
            messages,
            activeEditResend.messageId,
            OPTIMISTIC_USER_PREFIX,
            activeEditResend.optimisticFallback
          )
        : null,
    [messages, activeEditResend]
  )
  const activeEditResendStats = useMemo(
    () =>
      activeEditResendResolvedMessageId
        ? countMessagesClearedByEditResend(messages, activeEditResendResolvedMessageId)
        : null,
    [messages, activeEditResendResolvedMessageId]
  )

  const reviewCommentsByProject = useDiffReviewCommentsStore((s) => s.byProject)
  const pendingDiffReviewAction = useDiffReviewCommentsStore((s) => s.pendingComposerAction)
  const activeProjectReviewComments = useMemo(
    () => (activeProject ? reviewCommentsByProject[activeProject.id] ?? [] : []),
    [activeProject, reviewCommentsByProject]
  )

  useEffect(() => {
    if (!pendingDiffReviewAction) return
    const action = pendingDiffReviewAction
    diffReviewCommentsStore.getState().consumeComposerAction(action.nonce)
    const ws = useWorkspaceStore.getState()
    const targetId = action.sessionId ?? activeSessionIdRef.current
    const targetSession = targetId
      ? ws.sessions.find((s) => s.id === targetId && s.projectId === action.projectId) ?? null
      : null
    if (!targetSession) {
      const msg = '当前项目暂无活跃会话，批注草稿已保留'
      pushToast({
        message: msg,
        tone: 'warn',
        durationMs: 3200
      })
      diffReviewCommentsStore
        .getState()
        .resolveComposerAction(action.nonce, { ok: false, reason: 'no-session', message: msg })
      return
    }

    if (action.mode === 'insert') {
      setPromptText(
        (prev) => appendReviewMarkdownToDraft(prev, action.markdown),
        targetSession.id
      )
      setFocusSignal((n) => n + 1)
      diffReviewCommentsStore
        .getState()
        .removeCommentsByIds(action.projectId, action.commentIds)
      pushToast({
        message: `已将 ${action.commentIds.length} 条 Diff 审阅批注汇总插入输入框`,
        tone: 'success',
        durationMs: 2600
      })
      diffReviewCommentsStore.getState().resolveComposerAction(action.nonce, { ok: true })
      return
    }

    const chatState = useChatStore.getState()
    if (chatState.sendingBySession[targetSession.id] || chatState.compactingBySession[targetSession.id]) {
      const msg = '当前会话正忙，批注草稿已保留，可等待完成后重试或先插入输入框'
      pushToast({
        message: msg,
        tone: 'warn',
        durationMs: 3400
      })
      diffReviewCommentsStore
        .getState()
        .resolveComposerAction(action.nonce, { ok: false, reason: 'busy', message: msg })
      return
    }

    void (async () => {
      try {
        const outboundText = applyPinnedSkillToPrompt(action.markdown, {
          engine: targetSession.engine,
          pinnedSkill: targetSession.pinnedSkill,
          permissionMode: targetSession.mode
        })
        pushHistoryRef.current(outboundText, targetSession.id)
        drainControllerRef.current?.markSessionRunning(targetSession.id)
        const ok = await sendPrompt({
          sessionId: targetSession.id,
          text: outboundText,
          mode: targetSession.mode,
          model: targetSession.model
        })
        if (ok) {
          diffReviewCommentsStore
            .getState()
            .removeCommentsByIds(action.projectId, action.commentIds)
          pushToast({
            message: `已将 ${action.commentIds.length} 条 Diff 审阅批注发送给当前会话`,
            tone: 'success',
            durationMs: 2600
          })
          diffReviewCommentsStore.getState().resolveComposerAction(action.nonce, { ok: true })
        } else {
          const msg = '发送审阅批注失败，批注草稿已保留'
          pushToast({
            message: msg,
            tone: 'error',
            durationMs: 3400
          })
          diffReviewCommentsStore
            .getState()
            .resolveComposerAction(action.nonce, { ok: false, reason: 'send-failed', message: msg })
        }
      } catch (err) {
        const msg = `发送审阅批注失败，批注草稿已保留：${err instanceof Error ? err.message : String(err)}`
        pushToast({
          message: msg,
          tone: 'error',
          durationMs: 3400
        })
        diffReviewCommentsStore
          .getState()
          .resolveComposerAction(action.nonce, { ok: false, reason: 'send-failed', message: msg })
      }
    })()
  }, [pendingDiffReviewAction, sendPrompt, setPromptText])

  const handleInsertProjectDiffReviewComments = useCallback(() => {
    if (!activeProject || !activeSession || activeProjectReviewComments.length === 0) return
    const markdown = formatDiffReviewCommentsMarkdown(activeProjectReviewComments)
    const commentIds = activeProjectReviewComments.map((c) => c.id)
    diffReviewCommentsStore.getState().enqueueComposerAction({
      projectId: activeProject.id,
      sessionId: activeSession.id,
      mode: 'insert',
      markdown,
      commentIds
    })
  }, [activeProject, activeSession, activeProjectReviewComments])

  const handleSendProjectDiffReviewComments = useCallback(() => {
    if (!activeProject || !activeSession || activeProjectReviewComments.length === 0) return
    const markdown = formatDiffReviewCommentsMarkdown(activeProjectReviewComments)
    const commentIds = activeProjectReviewComments.map((c) => c.id)
    diffReviewCommentsStore.getState().enqueueComposerAction({
      projectId: activeProject.id,
      sessionId: activeSession.id,
      mode: 'send',
      markdown,
      commentIds
    })
  }, [activeProject, activeSession, activeProjectReviewComments])

  useEffect(() => {
    if (!activeSessionId || !activeEditResend) return
    if (!activeEditResendResolvedMessageId || !activeEditResendStats) {
      setEditResendBySession((prev) => {
        if (!prev[activeSessionId]) return prev
        const next = { ...prev }
        delete next[activeSessionId]
        return next
      })
      return
    }
    if (activeEditResendResolvedMessageId !== activeEditResend.messageId) {
      setEditResendBySession((prev) => {
        const current = prev[activeSessionId]
        if (!current || current.messageId !== activeEditResend.messageId) return prev
        return {
          ...prev,
          [activeSessionId]: {
            ...current,
            messageId: activeEditResendResolvedMessageId,
            optimisticFallback: undefined
          }
        }
      })
    }
  }, [activeSessionId, activeEditResend, activeEditResendResolvedMessageId, activeEditResendStats])

  // Per-session Follow-up Queue & Prompt Stash state (P7.2 + P9.3)
  const activeQueuedItemsFromStore = useFollowUpQueueStore((s) =>
    activeSessionId ? s.itemsBySession[activeSessionId] : undefined
  )
  const activeQueuePaused = useFollowUpQueueStore((s) =>
    activeSessionId ? s.pausedBySession[activeSessionId] ?? null : null
  )
  const activeStashedItemsFromStore = usePromptStashStore((s) =>
    activeSessionId ? s.itemsBySession[activeSessionId] : undefined
  )
  const activeQueuedItems = activeQueuedItemsFromStore ?? EMPTY_QUEUED_ITEMS
  const activeStashedItems = activeStashedItemsFromStore ?? EMPTY_STASHED_ITEMS
  const [interruptingQueueItemId, setInterruptingQueueItemId] = useState<string | null>(null)
  const [steeringInFlight, setSteeringInFlight] = useState(false)
  const [steeringQueueItemId, setSteeringQueueItemId] = useState<string | null>(null)
  const [compactAndSendingSessionId, setCompactAndSendingSessionId] = useState<string | null>(null)
  const compactAndSendingRef = useRef(false)
  const activeSessionSupportsSteer = activeSession
    ? (activeSessionSupportsSteerRaw ?? activeSession.engine === 'codex')
    : false
  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const capsRef = useRef(caps)
  capsRef.current = caps
  const handleSlashCommandRef = useRef<(commandId: string) => void>(() => {})
  const pushHistoryRef = useRef(pushHistory)
  pushHistoryRef.current = pushHistory
  const drainControllerRef = useRef<ReturnType<typeof createFollowUpDrainController> | null>(null)

  if (!drainControllerRef.current) {
    const controllerDeps: FollowUpDrainControllerDeps = {
      store: useFollowUpQueueStore,
      isSessionSending: (sid) => Boolean(useChatStore.getState().sendingBySession[sid]),
      getPendingApprovalCount: (sid) => useChatStore.getState().approvalsBySession[sid]?.length ?? 0,
      hasBlockingError: (sid) => {
        const cs = useChatStore.getState()
        const sess = useWorkspaceStore.getState().sessions.find((s) => s.id === sid)
        return Boolean(
          cs.recoverableErrorBySession[sid] ||
            cs.errorBySession[sid] ||
            cs.compactErrorBySession[sid] ||
            sess?.status === 'error'
        )
      },
      isCompacting: (sid) => Boolean(useChatStore.getState().compactingBySession[sid]),
      hasSession: (sid) => useWorkspaceStore.getState().sessions.some((s) => s.id === sid),
      executeSlashCommand: async (sid, commandId): Promise<FollowUpSlashOutcome> => {
        const session = useWorkspaceStore.getState().sessions.find((s) => s.id === sid)
        if (!session) return 'failed'
        if (commandId === 'compact') {
          const ok = await useChatStore.getState().triggerCompact(sid)
          if (!ok) return 'failed'
          if (sid === activeSessionIdRef.current) {
            pushToast({
              id: `followup-compact-ok-${sid}`,
              tone: 'success',
              message: '已执行队列中的 /compact 压缩上下文',
              durationMs: 2400
            })
          }
          return 'continue'
        }
        if (
          commandId === 'readonly' ||
          commandId === 'approve' ||
          commandId === 'auto' ||
          commandId === 'turbo'
        ) {
          if (commandId === 'auto' && !capsRef.current.canUseAutoMode) return 'failed'
          if (commandId === 'turbo' && !capsRef.current.canUseTurboMode) return 'failed'
          const modeMap: Record<'readonly' | 'approve' | 'auto' | 'turbo', UnifiedMode> = {
            readonly: 'read-only',
            approve: 'approve-edits',
            auto: 'auto',
            turbo: 'turbo'
          }
          try {
            await useChatStore.getState().setMode(sid, modeMap[commandId])
            return 'continue'
          } catch {
            return 'failed'
          }
        }
        if (sid === activeSessionIdRef.current) {
          handleSlashCommandRef.current(commandId)
        }
        return 'stop'
      },
      sendQueuedPrompt: async (sid, item: QueuedPromptItem) => {
        const session = useWorkspaceStore.getState().sessions.find((s) => s.id === sid)
        if (!session) return false
        const textToSend = item.text.trim() || (item.attachments?.length ? '请查看附带的图片' : '')
        if (!textToSend) return false
        if (sid === activeSessionIdRef.current) {
          isNearBottomRef.current = true
        }
        pushHistoryRef.current(textToSend, sid)
        return useChatStore.getState().sendPrompt({
          sessionId: sid,
          text: textToSend,
          mode: session.mode,
          model: item.model ?? session.model,
          ...(item.thoughtLevel ? { thoughtLevel: item.thoughtLevel } : {}),
          attachments: item.attachments && item.attachments.length > 0 ? item.attachments : undefined
        })
      },
      abortTurn: (sid) => useChatStore.getState().abortTurn(sid),
      onDrained: (sid, item, mode) => {
        if (sid === activeSessionIdRef.current) {
          isNearBottomRef.current = true
        }
        if (mode === 'auto') {
          const cmdToken = item.isSlashCommand ? item.text.trim().split(/\s+/)[0] : null
          pushToast({
            id: `followup-drained-${sid}`,
            tone: 'info',
            message: cmdToken
              ? `已自动执行队列命令：${cmdToken}`
              : '已自动发送队列中的下一条追问',
            durationMs: 2200
          })
        }
      },
      onPaused: (sid, reason) => {
        if (sid === activeSessionIdRef.current) {
          pushToast({
            id: `followup-paused-${sid}`,
            tone: 'warn',
            message: reason,
            durationMs: 3600
          })
        }
      }
    }
    drainControllerRef.current = createFollowUpDrainController(controllerDeps)
  }

  // Subscribe to session envelopes, snapshot syncs, and transport switches so follow-up queue
  // tracking stays aligned across host restarts and remote host switches.
  useEffect(() => {
    const controller = drainControllerRef.current
    if (!controller) return
    const unsubEvents = transport.subscribeSessionEvents((env) => {
      controller.handleSessionEnvelope(env)
      if (
        env.sessionId === activeSessionIdRef.current &&
        env.event.type === 'approval.resolved' &&
        (env.event.resolvedBy === 'rule' || env.event.resolvedBy === 'server') &&
        env.event.auditReason
      ) {
        pushToast({
          id: `approval-${env.event.resolvedBy}-${env.event.requestId}`,
          tone: 'info',
          message: env.event.auditReason,
          durationMs: 2800
        })
      }
    })

    let unsubSnapshot: (() => void) | null = null
    const bindSnapshotSync = (candidate: unknown) => {
      unsubSnapshot?.()
      unsubSnapshot = null
      const maybeWs = candidate as {
        subscribeSnapshotSync?: (
          listener: (payload: { sessionId: string }) => void
        ) => () => void
      } | null
      if (typeof maybeWs?.subscribeSnapshotSync === 'function') {
        unsubSnapshot = maybeWs.subscribeSnapshotSync((payload) => {
          if (payload?.sessionId) {
            controller.resetSessionTracking(payload.sessionId)
          }
        })
      }
    }

    try {
      bindSnapshotSync(getActiveTransport())
    } catch {
      // Active transport not ready yet; subscribeTransportChange will bind once initialized
    }

    const unsubTransportChange = subscribeTransportChange(({ transport: nextTransport }) => {
      controller.resetAll()
      bindSnapshotSync(nextTransport)
    })

    return () => {
      unsubEvents()
      unsubTransportChange()
      unsubSnapshot?.()
    }
  }, [])

  // Keep drain controller synced with already-running & compacting sessions (auto-drain post-compact queues)
  useEffect(() => {
    drainControllerRef.current?.syncRunningSessions(sendingBySession)
  }, [sendingBySession])

  useEffect(() => {
    drainControllerRef.current?.syncCompactingSessions(compactingBySession)
  }, [compactingBySession])

  const prevValidSessionIdsRef = useRef<Set<string>>(new Set())

  // Synchronously prune persisted follow-up queues, prompt stashes, side-chat bindings,
  // chatStore caches & attachment previews when sessions are deleted.
  useEffect(() => {
    if (!settings || workspaceLoading) return
    const validIds = new Set(sessions.map((s) => s.id))
    const removedIds: string[] = []
    for (const prevId of prevValidSessionIdsRef.current) {
      if (!validIds.has(prevId)) {
        removedIds.push(prevId)
      }
    }
    prevValidSessionIdsRef.current = validIds

    useFollowUpQueueStore.getState().pruneSessions(validIds)
    usePromptStashStore.getState().pruneSessions(validIds)
    useSideChatStore.getState().pruneMissingSessions(validIds)
    useSubagentPanelStore.getState().pruneMissingSessions(validIds)
    useChatStore.getState().pruneSessions(validIds)
    for (const removedId of removedIds) {
      evictSessionAttachmentPreviews(removedId)
      drainControllerRef.current?.resetSessionTracking(removedId)
    }
  }, [settings, workspaceLoading, sessions])

  const [collaborationModeBySession, setCollaborationModeBySession] = useState<Record<string, string>>({})
  const [switchModalOpen, setSwitchModalOpen] = useState(false)
  const [lineage, setLineage] = useState<SessionLineage | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const scrollAnchorBySessionRef = useRef(new SessionScrollAnchorCache(MAX_SCROLL_ANCHOR_SESSIONS))
  const programmaticScrollRef = useRef(false)
  const programmaticResetRafRef = useRef<number | null>(null)
  const jumpBottomLockUntilRef = useRef(0)
  const twoStageBottomActiveRef = useRef(false)
  const twoStageBottomRafRef = useRef<number | null>(null)
  const restoreScrollRafRef = useRef<number | null>(null)
  const pendingRestoreSessionRef = useRef<string | null>(null)
  const lastScrollTopRef = useRef(0)
  const [sessionHydratedForId, setSessionHydratedForId] = useState<string | null>(null)

  // In-session lightweight Ctrl+F search state
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIncludeTools, setSearchIncludeTools] = useState(true)
  const [searchIncludeThinking, setSearchIncludeThinking] = useState(true)
  const [activeSearchIndex, setActiveSearchIndex] = useState(-1)
  const [searchPulse, setSearchPulse] = useState<{ messageId: string; nonce: number } | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchComposingRef = useRef(false)
  const searchPulseTimerRef = useRef<number | null>(null)

  useEffect(() => {
    clearChatNotice()
    setDismissedErrorKey(null)
    setExpandedApprovalIds({})
    setSearchOpen(false)
    setSearchQuery('')
    setActiveSearchIndex(-1)
    setSearchPulse(null)
    setActiveOutlineMessageId(null)
    setInterruptingQueueItemId(null)
    setSteeringQueueItemId(null)
    setSteeringInFlight(false)
    setDismissedUnansweredKey(null)
    let cancelled = false
    setSessionHydratedForId(null)
    if (activeSessionId) {
      const targetSid = activeSessionId
      void loadSession(targetSid).finally(() => {
        if (!cancelled) {
          setSessionHydratedForId(targetSid)
        }
      })
      void loadSessionHandoffs(targetSid)
      closeHandoffDrawer()
      setSwitchModalOpen(false)
      setTagsOpen(false)
      setExportOpen(false)
      setEditingTitle(false)
    }
    return () => {
      cancelled = true
    }
  }, [activeSessionId, loadSession, loadSessionHandoffs, closeHandoffDrawer, clearChatNotice])

  const lineageSignature = useMemo(() => {
    if (!activeSessionId) return ''
    const parentId = activeSession?.parentSessionId ?? ''
    const handoffPath = activeSession?.handoffPath ?? ''
    const childrenKey = sessions
      .filter((s) => s.parentSessionId === activeSessionId)
      .map((s) => `${s.id}:${s.title}:${s.engine}`)
      .join('|')
    return `${activeSessionId}::${parentId}::${handoffPath}::${childrenKey}`
  }, [activeSessionId, activeSession?.parentSessionId, activeSession?.handoffPath, sessions])

  useEffect(() => {
    if (!activeSessionId) {
      setLineage(null)
      return
    }
    let cancelled = false
    void transport
      .getSessionLineage(activeSessionId)
      .then((res) => {
        if (!cancelled) setLineage(res)
      })
      .catch(() => {
        if (!cancelled) setLineage(null)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, lineageSignature])

  const isSending = activeSessionId ? Boolean(sendingBySession[activeSessionId]) : false

  const subagentToolCalls = useMemo(
    () => collectSubagentToolCalls(messages, streaming?.toolCalls),
    [messages, streaming?.toolCalls]
  )
  const subagentSpawnCallCount = useMemo(
    () => subagentToolCalls.filter((tc) => isSubagentSpawnToolCall(tc)).length,
    [subagentToolCalls]
  )
  const subagentSnapshotItems = useMemo(
    () => subagentPanelState?.snapshot?.subagents ?? [],
    [subagentPanelState?.snapshot?.subagents]
  )
  const subagentRunningCount = useMemo(
    () =>
      subagentSnapshotItems.filter((item) => item.status === 'running' || item.status === 'starting')
        .length,
    [subagentSnapshotItems]
  )
  const subagentTotalCount = Math.max(subagentSnapshotItems.length, subagentSpawnCallCount)
  const subagentHasLiveWork =
    subagentRunningCount > 0 ||
    (isSending && subagentToolCalls.some((tc) => tc.status === 'running'))

  const visibleBackgroundTasks = useVisibleBackgroundTasks(activeSessionId)
  const visibleBackgroundTaskCallIds = useMemo(() => {
    const ids = new Set<string>()
    for (const task of visibleBackgroundTasks) {
      ids.add(task.callId)
      for (const ev of task.events) {
        ids.add(ev.callId)
      }
    }
    return ids
  }, [visibleBackgroundTasks])
  const activeBackgroundTaskCount = useMemo(
    () => visibleBackgroundTasks.filter((t) => isBackgroundTaskActive(t.status)).length,
    [visibleBackgroundTasks]
  )
  const runningProjectTerminalCount = useWorkbenchStore((s) => {
    const pid = activeProject?.id
    if (!pid) return 0
    const proj = s.byProject[pid]
    if (!proj) return 0
    let count = 0
    for (const term of proj.terminals) {
      const code = proj.terminalExitCodes[term.terminalId]
      if (term.alive && (code === null || code === undefined)) count++
    }
    return count
  })

  const activityActiveCount =
    subagentRunningCount + activeBackgroundTaskCount + runningProjectTerminalCount
  const activityTotalCount =
    subagentTotalCount + visibleBackgroundTasks.length + runningProjectTerminalCount
  const activityHasLiveWork =
    subagentHasLiveWork || activeBackgroundTaskCount > 0 || runningProjectTerminalCount > 0

  // Keep SideChatDrawer and SessionActivityPopover mutually exclusive so main chat stays clean
  useEffect(() => {
    if (activeSessionId && sideChatOpen && subagentPanelOpen) {
      closeSubagentPanel(activeSessionId)
    }
  }, [activeSessionId, sideChatOpen, subagentPanelOpen, closeSubagentPanel])

  // Close unpinned activity popover when switching away from a session so returning later does not pop unexpectedly
  const prevActivitySessionRef = useRef<string | null>(activeSessionId)
  useEffect(() => {
    const prevId = prevActivitySessionRef.current
    prevActivitySessionRef.current = activeSessionId
    if (prevId && prevId !== activeSessionId && !useSubagentPanelStore.getState().popoverPinned) {
      closeSubagentPanel(prevId)
    }
  }, [activeSessionId, closeSubagentPanel])

  const handleInspectSubagent = useCallback(
    (callId: string) => {
      if (!activeSessionId) return
      selectSubagentByCallId(activeSessionId, callId)
      if (activeProject?.id) {
        useWorkbenchStore.getState().openActivityTab(activeProject.id)
      }
    },
    [activeSessionId, activeProject?.id, selectSubagentByCallId]
  )

  const handleInspectBackgroundTask = useCallback(
    (callId: string) => {
      if (!activeSessionId) return
      const match = visibleBackgroundTasks.find(
        (t) => t.callId === callId || t.events.some((ev) => ev.callId === callId)
      )
      if (match) {
        selectActivityTarget(activeSessionId, { kind: 'task', id: match.id })
      }
      if (activeProject?.id) {
        useWorkbenchStore.getState().openActivityTab(activeProject.id)
      }
    },
    [activeSessionId, activeProject?.id, visibleBackgroundTasks, selectActivityTarget]
  )

  const handleToggleSubagentPanel = useCallback(() => {
    if (!activeSessionId) return
    const nextOpen = toggleSubagentPanel(activeSessionId, subagentSpawnCallCount)
    if (nextOpen) {
      useSideChatStore.getState().setOpen(activeSessionId, false)
    }
  }, [activeSessionId, toggleSubagentPanel, subagentSpawnCallCount])

  const handleToggleSideChat = useCallback(() => {
    if (!activeSessionId) return
    if (!sideChatOpen && subagentPanelOpen) {
      closeSubagentPanel(activeSessionId)
    }
    toggleSideChatOpen(activeSessionId)
  }, [activeSessionId, sideChatOpen, subagentPanelOpen, closeSubagentPanel, toggleSideChatOpen])
  const [pendingNextTurnModelBySession, setPendingNextTurnModelBySession] = useState<
    Record<string, PendingNextTurnModelState>
  >({})

  useEffect(() => {
    setPendingNextTurnModelBySession((prev) => {
      const keys = Object.keys(prev)
      if (keys.length === 0) return prev
      let changed = false
      const next: Record<string, PendingNextTurnModelState> = {}
      for (const sid of keys) {
        if (sendingBySession[sid]) {
          next[sid] = prev[sid]!
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [sendingBySession])

  const activeModelPendingNextTurn = Boolean(
    activeSessionId && isSending && pendingNextTurnModelBySession[activeSessionId]
  )
  const hasRunningToolCall = Boolean(streaming?.toolCalls.some((t) => t.status === 'running'))
  const defaultExpandThinking = settings?.chatBehavior?.defaultExpandThinking === true
  const defaultExpandTools = settings?.chatBehavior?.defaultExpandTools === true

  const streamTurnKey = streaming ? `${activeSessionId ?? ''}:${streaming.turnId || 'active'}` : null
  const [streamFoldState, setStreamFoldState] = useState<{
    turnKey: string | null
    thinkingOpen: boolean
    toolsOpen: boolean
  }>({ turnKey: null, thinkingOpen: false, toolsOpen: false })
  const pendingFoldInheritBySessionRef = useRef<Record<string, PendingFoldInheritance>>({})
  const [globalProcessCollapsed, setGlobalProcessCollapsed] = useState(false)
  const [foldStateByMsgId, setFoldStateByMsgId] = useState<
    Record<string, InheritedFoldPreference>
  >({})
  const handleToggleGlobalProcessFold = useCallback(() => {
    setGlobalProcessCollapsed((prev) => !prev)
    setFoldStateByMsgId({})
  }, [])
  const handleToggleTurnProcessFold = useCallback((messageId: string, collapse: boolean) => {
    setFoldStateByMsgId((prev) =>
      updateMessageFoldStateMap(prev, messageId, {
        thinkingOpen: !collapse,
        toolsOpen: !collapse,
        stepsOpen: !collapse,
        showSucceededTools: !collapse
      })
    )
  }, [])
  const handleToggleMessageFold = useCallback(
    (
      messageId: string,
      field: 'thinkingOpen' | 'toolsOpen' | 'stepsOpen' | 'showSucceededTools',
      baseline?: {
        thinkingOpen: boolean
        toolsOpen: boolean
        stepsOpen: boolean
        showSucceededTools: boolean
      }
    ) => {
      setFoldStateByMsgId((prev) => {
        const existing = prev[messageId]
        const baseThinking =
          baseline?.thinkingOpen ??
          existing?.thinkingOpen ??
          (globalProcessCollapsed ? false : defaultExpandThinking)
        const baseTools =
          baseline?.toolsOpen ??
          existing?.toolsOpen ??
          (globalProcessCollapsed ? false : defaultExpandTools)
        const baseSteps = baseline?.stepsOpen ?? existing?.stepsOpen ?? !globalProcessCollapsed
        const baseShowSucceeded =
          baseline?.showSucceededTools ?? existing?.showSucceededTools ?? false
        const current =
          field === 'thinkingOpen'
            ? baseThinking
            : field === 'toolsOpen'
              ? baseTools
              : field === 'stepsOpen'
                ? baseSteps
                : baseShowSucceeded
        return updateMessageFoldStateMap(prev, messageId, {
          thinkingOpen: baseThinking,
          toolsOpen: baseTools,
          stepsOpen: baseSteps,
          showSucceededTools: baseShowSucceeded,
          [field]: !current
        })
      })
    },
    [defaultExpandThinking, defaultExpandTools, globalProcessCollapsed]
  )
  const [expandedCodeBlocksByMsg, setExpandedCodeBlocksByMsg] = useState<
    Record<string, Record<number, boolean>>
  >({})
  const pendingStreamCodeScopeRef = useRef<
    Record<string, { scopeId: string; prevLastAssistantId: string | null }>
  >({})
  const streamCodeScopeId = streamTurnKey ? `stream:${streamTurnKey}` : null

  const streamThinkingOpen =
    streamFoldState.turnKey === streamTurnKey ? streamFoldState.thinkingOpen : defaultExpandThinking
  const streamToolsOpen =
    streamFoldState.turnKey === streamTurnKey ? streamFoldState.toolsOpen : defaultExpandTools
  const isActivelyThinking = Boolean(
    streaming &&
      streaming.thinking &&
      !streaming.text &&
      !streaming.toolCalls.some((tc) => tc.status === 'running')
  )

  const latestAssistantMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'assistant') return messages[i].id
    }
    return null
  }, [messages])

  useEffect(() => {
    if (!activeSessionId || !streaming || !streamTurnKey) return
    const existing = pendingFoldInheritBySessionRef.current[activeSessionId]
    const prevLastAssistantId =
      existing && existing.turnKey === streamTurnKey
        ? existing.prevLastAssistantId
        : latestAssistantMessageId
    pendingFoldInheritBySessionRef.current[activeSessionId] = {
      sessionId: activeSessionId,
      turnKey: streamTurnKey,
      prevLastAssistantId,
      thinkingOpen: streamThinkingOpen,
      toolsOpen: streamToolsOpen
    }
    if (streamCodeScopeId) {
      const existingCode = pendingStreamCodeScopeRef.current[activeSessionId]
      pendingStreamCodeScopeRef.current[activeSessionId] = {
        scopeId: streamCodeScopeId,
        prevLastAssistantId:
          existingCode && existingCode.scopeId === streamCodeScopeId
            ? existingCode.prevLastAssistantId
            : latestAssistantMessageId
      }
    }
  }, [
    activeSessionId,
    streaming,
    streamTurnKey,
    streamCodeScopeId,
    streamThinkingOpen,
    streamToolsOpen,
    latestAssistantMessageId
  ])

  useEffect(() => {
    if (!activeSessionId || streaming) return
    const pending = pendingFoldInheritBySessionRef.current[activeSessionId]
    const resolved = resolveInheritedFoldOnSettle(pending, messages, activeSessionId)
    if (resolved) {
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, resolved.preference)
      )
      delete pendingFoldInheritBySessionRef.current[activeSessionId]
    }
    const pendingCode = pendingStreamCodeScopeRef.current[activeSessionId]
    if (pendingCode) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg?.role === 'assistant') {
          if (msg.id !== pendingCode.prevLastAssistantId) {
            setExpandedCodeBlocksByMsg((prev) => {
              const streamPrefs = prev[pendingCode.scopeId]
              if (!streamPrefs) return prev
              const next = { ...prev, [msg.id]: { ...streamPrefs } }
              delete next[pendingCode.scopeId]
              return next
            })
            delete pendingStreamCodeScopeRef.current[activeSessionId]
          }
          break
        }
      }
    }
  }, [activeSessionId, streaming, messages])

  const toggleStreamThinking = useCallback(() => {
    setStreamFoldState((prev) => ({
      turnKey: streamTurnKey,
      thinkingOpen:
        prev.turnKey === streamTurnKey ? !prev.thinkingOpen : !defaultExpandThinking,
      toolsOpen: prev.turnKey === streamTurnKey ? prev.toolsOpen : defaultExpandTools
    }))
  }, [streamTurnKey, defaultExpandThinking, defaultExpandTools])

  const toggleStreamTools = useCallback(() => {
    setStreamFoldState((prev) => ({
      turnKey: streamTurnKey,
      thinkingOpen: prev.turnKey === streamTurnKey ? prev.thinkingOpen : defaultExpandThinking,
      toolsOpen: prev.turnKey === streamTurnKey ? !prev.toolsOpen : !defaultExpandTools
    }))
  }, [streamTurnKey, defaultExpandThinking, defaultExpandTools])

  const throttledStreamingText = useThrottledStreamingText(streaming?.text ?? '')
  const throttledStreamingThinking = useThrottledStreamingText(streaming?.thinking ?? '')
  const streamingReplyPreview = useMemo(() => {
    if (!streaming) return ''
    if (throttledStreamingText) {
      const preview = extractTurnReplyPreview(throttledStreamingText)
      if (preview) return preview
    }
    return resolveStreamingPhaseLabel(streaming)
  }, [streaming, throttledStreamingText])
  const streamExpandedCodeBlocks = streamCodeScopeId
    ? expandedCodeBlocksByMsg[streamCodeScopeId]
    : undefined
  const streamingParsedQuestions = useMemo(
    () => (streaming?.questions?.length ? normalizeQuestionItems(streaming.questions) : []),
    [streaming?.questions]
  )
  const streamingDisplayText = useMemo(() => {
    if (!throttledStreamingText) return ''
    if (streamingParsedQuestions.length > 0) {
      return stripQuestionDumpFromContent(throttledStreamingText, streamingParsedQuestions, {
        streaming: true
      })
    }
    return throttledStreamingText
  }, [throttledStreamingText, streamingParsedQuestions])
  const streamingRenderedHtml = useMemo(
    () =>
      streaming?.text && streamingDisplayText
        ? renderMarkdownHtml(streamingDisplayText, {
            streaming: true,
            expandedCodeBlocks: streamExpandedCodeBlocks
          })
        : '',
    [streaming?.text, streamingDisplayText, streamExpandedCodeBlocks]
  )
  const streamingToolSignature = useMemo(() => {
    if (!streaming || streaming.toolCalls.length === 0) return 0
    return streaming.toolCalls.reduce(
      (acc, tc) =>
        acc +
        tc.argsPreview.length +
        (tc.outputPreview?.length ?? 0) +
        (tc.status === 'done' ? 1 : tc.status === 'error' ? 2 : 0),
      0
    )
  }, [streaming])
  const streamingStepsSignature = useMemo(() => {
    if (!streaming || streaming.steps.length === 0) return ''
    return streaming.steps.map((s) => `${s.status}:${s.title}`).join('|')
  }, [streaming])

  const availableModels = useMemo(() => {
    if (!activeSessionId) return []
    const direct = modelsBySession[activeSessionId]
    if (!activeSession) return direct ?? []
    const engineWide = collectKnownModelsForEngine(
      activeSession.engine,
      sessions,
      modelsBySession,
      modelsByEngine
    )
    if (!direct || direct.length === 0) return engineWide
    const seen = new Set(direct.map((m) => m.id))
    const merged = [...direct]
    for (const m of engineWide) {
      if (m.id && !seen.has(m.id)) {
        seen.add(m.id)
        merged.push(m)
      }
    }
    return merged
  }, [activeSessionId, activeSession, sessions, modelsBySession, modelsByEngine])
  const activeEngineModelsLoading = activeSession
    ? Boolean(modelsLoadingByEngine[activeSession.engine])
    : false
  const handleEnsureActiveEngineModels = useCallback(() => {
    if (!activeSession) return
    void loadEngineModels(activeSession.engine)
  }, [activeSession, loadEngineModels])
  const handleRefreshActiveEngineModels = useCallback(() => {
    if (!activeSession) return
    void loadEngineModels(activeSession.engine, { refresh: true })
  }, [activeSession, loadEngineModels])
  const targetEngineModels = useMemo<ModelOption[]>(() => {
    if (!activeSession) return []
    const targetEngine: EngineId = activeSession.engine === 'agy' ? 'codex' : 'agy'
    return collectKnownModelsForEngine(targetEngine, sessions, modelsBySession, modelsByEngine)
  }, [activeSession, sessions, modelsBySession, modelsByEngine])
  const approvals = activeApprovalsFromStore ?? EMPTY_PENDING_APPROVALS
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
  const activePendingQuestions = useMemo(
    () =>
      findActivePendingQuestions(messages, {
        isSending,
        hasStreaming: Boolean(streaming)
      }),
    [messages, isSending, streaming]
  )
  const activeQuestionDockKey =
    activeStreamingQuestionRequest?.requestId ?? activePendingQuestions?.messageId ?? null
  const [questionDockCollapsed, setQuestionDockCollapsed] = useState(false)
  useEffect(() => {
    setQuestionDockCollapsed(false)
  }, [activeSessionId, activeQuestionDockKey])

  const handleExpandQuestionDock = useCallback(() => {
    setQuestionDockCollapsed(false)
  }, [])

  const handleFocusComposerFromQuestion = useCallback(() => {
    window.requestAnimationFrame(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(
        '.chat-pane .composer-textarea'
      )
      textarea?.focus()
    })
  }, [])

  const handleSubmitStreamingQuestionAnswers = useCallback(
    async (answersByQuestionId: Record<string, string[]>): Promise<boolean> => {
      if (!activeSession || !activeStreamingQuestionRequest) return false
      const ok = await respondUserInput(
        activeSession.id,
        activeStreamingQuestionRequest.requestId,
        answersByQuestionId
      )
      if (!ok) {
        showChatNotice('error', '提交问题回答失败，请重试。')
      }
      return ok
    },
    [activeSession, activeStreamingQuestionRequest, respondUserInput, showChatNotice]
  )

  const handleSubmitQuestionAnswers = useCallback(
    async (answerPromptText: string): Promise<boolean> => {
      if (!activeSession || isSending) return false
      const trimmed = answerPromptText.trim()
      if (!trimmed) return false
      const sessionId = activeSession.id
      isNearBottomRef.current = true
      pushHistory(trimmed, sessionId)
      drainControllerRef.current?.markSessionRunning(sessionId)
      const ok = await sendPrompt({
        sessionId,
        text: trimmed,
        mode: activeSession.mode,
        model: activeSession.model
      })
      return ok
    },
    [activeSession, isSending, pushHistory, sendPrompt]
  )
  const isCompacting = activeSessionId ? Boolean(compactingBySession[activeSessionId]) : false
  const showWatchdogBanner = Boolean(activeStall && isSending && approvals.length === 0)
  const canResumeSession = resolveCanResumeSession(activeSession?.status, recoverableError)
  const displayErrorText =
    sessionError ??
    recoverableError?.message ??
    (activeSession?.status === 'error'
      ? '底层 CLI 会话已处于错误/中断状态，可点击「恢复会话」重启进程并续接上下文。'
      : null)
  const currentErrorKey =
    activeSessionId && displayErrorText ? `${activeSessionId}:${displayErrorText}` : null
  const visibleErrorText =
    !canResumeSession && currentErrorKey && dismissedErrorKey === currentErrorKey
      ? null
      : displayErrorText
  const trailingRetryContext = useMemo(
    () => resolveTrailingRetryContext(messages),
    [messages]
  )
  const latestAssistantRetryTarget = useMemo<TrailingRetryContext | null>(() => {
    if (trailingRetryContext?.assistantMessage) return trailingRetryContext
    if (messages.length < 2) return null
    const last = messages[messages.length - 1]
    const prev = messages[messages.length - 2]
    if (
      last?.role === 'assistant' &&
      prev?.role === 'user' &&
      (prev.content.trim().length > 0 || Boolean(prev.attachments && prev.attachments.length > 0))
    ) {
      return {
        userMessage: prev,
        assistantMessage: last,
        reason: 'inline-error',
        errorSummary: null,
        replaceTrailingInPlace: false
      }
    }
    return null
  }, [trailingRetryContext, messages])
  const errorRetryTarget = trailingRetryContext ?? (visibleErrorText ? latestAssistantRetryTarget : null)
  const currentUnansweredKey =
    activeSessionId && trailingRetryContext
      ? `${activeSessionId}:${trailingRetryContext.userMessage.id}:${trailingRetryContext.assistantMessage?.id ?? 'unanswered'}`
      : null
  const showUnansweredRetryCard = Boolean(
    activeSession &&
      !isSending &&
      !streaming &&
      !visibleErrorText &&
      !isResuming &&
      !isCompacting &&
      !restartingStalled &&
      approvals.length === 0 &&
      trailingRetryContext &&
      (!currentUnansweredKey || dismissedUnansweredKey !== currentUnansweredKey)
  )

  useEffect(() => {
    setExpandedApprovalIds((prev) =>
      pruneRecordByAllowedKeys(
        prev,
        approvals.map((a) => a.requestId)
      )
    )
  }, [approvals])

  useEffect(() => {
    if (isSending || !displayErrorText) {
      setDismissedErrorKey(null)
    }
  }, [isSending, displayErrorText])

  useEffect(() => {
    if (isSending || !currentUnansweredKey) {
      setDismissedUnansweredKey(null)
    }
  }, [isSending, currentUnansweredKey])

  // Pause follow-up queue if active session has hydrated approvals or errors (non-envelope paths)
  useEffect(() => {
    if (!activeSessionId || activeQueuedItems.length === 0 || activeQueuePaused) return
    if (approvals.length > 0) {
      drainControllerRef.current?.pauseIfBlocked(
        activeSessionId,
        '当前轮出现待审批操作，待发队列已自动暂停'
      )
    } else if (recoverableError || sessionError) {
      drainControllerRef.current?.pauseIfBlocked(
        activeSessionId,
        '上一轮执行报错，待发队列已自动暂停'
      )
    } else if (trailingRetryContext?.reason === 'inline-error') {
      drainControllerRef.current?.pauseIfBlocked(
        activeSessionId,
        '上一轮返回异常重试提示，待发队列已自动暂停'
      )
    }
  }, [
    activeSessionId,
    activeQueuedItems.length,
    activeQueuePaused,
    approvals.length,
    recoverableError,
    sessionError,
    trailingRetryContext?.reason
  ])

  const errorKindLabel =
    recoverableError?.code === 'process-exited'
      ? 'CLI 进程异常退出'
      : recoverableError?.code === 'heartbeat-timeout'
        ? 'CLI 响应心跳超时'
        : recoverableError?.code === 'rate-limit'
          ? '触发速率或额度限制'
          : recoverableError?.code === 'rate-limit-5h'
            ? '触达 5 小时滚动限额'
            : recoverableError?.code === 'session-not-found'
              ? '底层会话已失效'
              : recoverableError?.code === 'spend-limit'
            ? '已达消费限额'
            : recoverableError?.code === 'context-window'
              ? '上下文窗口已满'
              : recoverableError?.code === 'model-not-found'
                ? '模型不可用或已退役'
                : recoverableError?.code === 'safety-policy'
                  ? '触发安全策略拦截'
                  : recoverableError?.code === 'sandbox-error'
                    ? '沙箱执行异常'
                    : recoverableError?.code === 'unauthorized'
                      ? '登录认证失效'
                      : recoverableError?.code === 'server-overloaded'
                        ? '服务端繁忙'
                        : recoverableError && recoverableError.recoverable === false
                          ? '不可恢复错误'
                          : '会话错误'
  const activeCollaborationMode = useMemo(
    () =>
      activeSession
        ? resolveCollaborationMode(
            activeSession.engine,
            collaborationModeBySession[activeSession.id]
          )
        : SINGLE_AGENT_MODE,
    [activeSession, collaborationModeBySession]
  )
  const handleCollaborationModeChange = useCallback(
    (modeId: string) => {
      if (!activeSession) return
      const resolved = resolveCollaborationMode(activeSession.engine, modeId)
      setCollaborationModeBySession((prev) => ({
        ...prev,
        [activeSession.id]: resolved.id
      }))
    },
    [activeSession]
  )

  const handlePinnedSkillChange = useCallback(
    async (skill: PinnedSkillBinding | null) => {
      if (!activeSession) return
      try {
        await updateSession(activeSession.id, { pinnedSkill: skill })
        if (skill) {
          const cmd = formatPinnedSkillCommand(activeSession.engine, skill.name)
          pushToast({
            id: `pinned-skill-${activeSession.id}`,
            tone: 'success',
            message:
              activeSession.mode === 'read-only'
                ? `已固定常驻技能 ${cmd}（当前受只读模式约束）`
                : `已固定常驻技能 ${cmd}（跨轮生效，不受发送复位）`,
            durationMs: 2600
          })
        } else {
          pushToast({
            id: `pinned-skill-${activeSession.id}`,
            tone: 'info',
            message: '已解除当前会话常驻技能',
            durationMs: 2000
          })
        }
      } catch (err) {
        pushToast({
          tone: 'error',
          message: `更新常驻技能失败：${err instanceof Error ? err.message : String(err)}`,
          durationMs: 3200
        })
      }
    },
    [activeSession, updateSession]
  )

  const getMessageKey = useCallback((index: number) => messages[index]?.id ?? String(index), [messages])
  const estimateMessageHeight = useCallback(
    (index: number) => {
      const m = messages[index]
      return m ? estimateMessageCardHeight(m) : 88
    },
    [messages]
  )

  const {
    range: messageRange,
    viewportHeight: chatViewportHeight,
    onScroll: onVirtualScroll,
    syncScrollNow: syncVirtualScrollNow,
    scrollToIndex: scrollToMessageIndex,
    measureElement: measureMessageEl,
    resetMeasurements: resetMessageMeasurements
  } = useVariableVirtualList({
    itemCount: messages.length,
    getItemKey: getMessageKey,
    estimateSize: estimateMessageHeight,
    overscan: 6,
    gap: CHAT_MESSAGE_GAP,
    scrollContainerRef: scrollRef,
    containerMountKey: Boolean(activeSessionId)
  })

  const visibleMessages = useMemo(
    () => messages.slice(messageRange.startIndex, messageRange.endIndex),
    [messages, messageRange.startIndex, messageRange.endIndex]
  )

  const virtualPaddingBottom = computeVirtualListPaddingBottom(
    messageRange,
    messages.length,
    visibleMessages.length,
    CHAT_MESSAGE_GAP
  )

  const liveTailRef = useRef<HTMLDivElement | null>(null)
  const prevMeasuredSessionIdRef = useRef<string | null>(activeSessionId)
  const [latestTurnHeight, setLatestTurnHeight] = useState(0)

  const hasLiveTail = Boolean(
    streaming || isSending || showWatchdogBanner || visibleErrorText || showUnansweredRetryCard
  )
  const hasChatContent = messages.length > 0 || hasLiveTail
  const latestTurnStartIndex = useMemo(() => findLatestTurnStartIndex(messages), [messages])
  const latestTurnStartMsgId =
    latestTurnStartIndex >= 0 ? (messages[latestTurnStartIndex]?.id ?? null) : null
  const lastMessageId = messages.length > 0 ? (messages[messages.length - 1]?.id ?? null) : null

  useLayoutEffect(() => {
    const sessionChanged = prevMeasuredSessionIdRef.current !== activeSessionId
    prevMeasuredSessionIdRef.current = activeSessionId

    const container = scrollRef.current
    if (!container || !hasChatContent) {
      setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
      return
    }

    const measureLatestTurn = (resetIfUnmeasurable: boolean) => {
      const liveTailEl = hasLiveTail ? liveTailRef.current : null
      if (!latestTurnStartMsgId) {
        if (liveTailEl) {
          const h = Math.ceil(liveTailEl.getBoundingClientRect().height)
          if (h > 0) {
            setLatestTurnHeight((prev) => (prev === h ? prev : h))
            return
          }
        }
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      // If the virtualized list tail is not mounted (user scrolled far up), preserve the last
      // measured turn height unless switching sessions so reading position never shifts.
      if (messageRange.endIndex < messages.length) {
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      const startEl = container.querySelector<HTMLElement>(
        `[data-msg-id="${CSS.escape(latestTurnStartMsgId)}"]`
      )
      if (!startEl) {
        if (latestTurnStartIndex >= 0 && latestTurnStartIndex < messageRange.startIndex) {
          const fallbackTall = Math.max(chatViewportHeight, container.clientHeight)
          if (fallbackTall > 0) {
            setLatestTurnHeight((prev) => (prev === fallbackTall ? prev : fallbackTall))
            return
          }
        }
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      const endEl =
        liveTailEl ??
        (lastMessageId
          ? container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(lastMessageId)}"]`)
          : startEl)
      if (!endEl) {
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      const measured = Math.ceil(
        endEl.getBoundingClientRect().bottom - startEl.getBoundingClientRect().top
      )
      if (measured > 0) {
        setLatestTurnHeight((prev) => (prev === measured ? prev : measured))
      } else if (resetIfUnmeasurable) {
        setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
      }
    }

    measureLatestTurn(sessionChanged)

    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      measureLatestTurn(false)
    })
    const observed = new Set<HTMLElement>()
    const observeIfPresent = (el: HTMLElement | null) => {
      if (el && !observed.has(el)) {
        observed.add(el)
        ro.observe(el)
      }
    }

    if (latestTurnStartMsgId) {
      observeIfPresent(
        container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(latestTurnStartMsgId)}"]`)
      )
    }
    if (lastMessageId && lastMessageId !== latestTurnStartMsgId) {
      observeIfPresent(
        container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(lastMessageId)}"]`)
      )
    }
    if (hasLiveTail) {
      observeIfPresent(liveTailRef.current)
    }

    return () => {
      ro.disconnect()
    }
  }, [
    activeSessionId,
    hasChatContent,
    hasLiveTail,
    latestTurnStartIndex,
    latestTurnStartMsgId,
    lastMessageId,
    messages.length,
    messageRange.startIndex,
    messageRange.endIndex,
    chatViewportHeight
  ])

  const bottomSpacerHeight = useMemo(
    () =>
      computeChatBottomSpacerHeight({
        viewportHeight: chatViewportHeight,
        latestTurnHeight,
        hasContent: hasChatContent,
        basePaddingBottom: CHAT_MESSAGES_BASE_PADDING_BOTTOM
      }),
    [chatViewportHeight, latestTurnHeight, hasChatContent]
  )

  const cancelScrollAnimations = useCallback(() => {
    if (programmaticResetRafRef.current !== null) {
      window.cancelAnimationFrame(programmaticResetRafRef.current)
      programmaticResetRafRef.current = null
    }
    if (twoStageBottomRafRef.current !== null) {
      window.cancelAnimationFrame(twoStageBottomRafRef.current)
      twoStageBottomRafRef.current = null
    }
    if (restoreScrollRafRef.current !== null) {
      window.cancelAnimationFrame(restoreScrollRafRef.current)
      restoreScrollRafRef.current = null
    }
    programmaticScrollRef.current = false
    twoStageBottomActiveRef.current = false
  }, [])

  useEffect(() => {
    return () => {
      cancelScrollAnimations()
      if (searchPulseTimerRef.current !== null) {
        window.clearTimeout(searchPulseTimerRef.current)
        searchPulseTimerRef.current = null
      }
    }
  }, [cancelScrollAnimations])

  const captureScrollAnchor = useCallback((sessionId: string | null) => {
    if (!sessionId) return
    const el = scrollRef.current
    if (!el) return
    const atBottom = isNearBottomRef.current
    let topMessageId: string | null = null
    let topOffsetPx = 0
    if (!atBottom) {
      const containerRect = el.getBoundingClientRect()
      const nodes = el.querySelectorAll<HTMLElement>('[data-msg-id]')
      for (const node of nodes) {
        const rect = node.getBoundingClientRect()
        if (rect.bottom > containerRect.top + 1) {
          topMessageId = node.dataset.msgId ?? null
          topOffsetPx = Math.max(0, Math.round(containerRect.top - rect.top))
          break
        }
      }
    }
    scrollAnchorBySessionRef.current.set(sessionId, {
      atBottom,
      topMessageId,
      topOffsetPx,
      scrollTop: el.scrollTop
    })
  }, [])

  const pinToBottomNow = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    programmaticScrollRef.current = true
    el.scrollTop = el.scrollHeight
    lastScrollTopRef.current = el.scrollTop
    syncVirtualScrollNow()
    setShowScrollBottom(false)
    if (activeSessionId) {
      scrollAnchorBySessionRef.current.set(activeSessionId, {
        atBottom: true,
        topMessageId: null,
        topOffsetPx: 0,
        scrollTop: el.scrollTop
      })
    }
    if (programmaticResetRafRef.current !== null) {
      window.cancelAnimationFrame(programmaticResetRafRef.current)
    }
    programmaticResetRafRef.current = window.requestAnimationFrame(() => {
      programmaticResetRafRef.current = null
      programmaticScrollRef.current = false
    })
  }, [activeSessionId, syncVirtualScrollNow])

  useEffect(() => {
    cancelScrollAnimations()
    resetMessageMeasurements()
    lastScrollTopRef.current = 0
    const pendingGlobalJump = useGlobalSearchStore.getState().pendingJump
    const savedAnchor = activeSessionId
      ? scrollAnchorBySessionRef.current.get(activeSessionId)
      : undefined
    if (activeSessionId && pendingGlobalJump && pendingGlobalJump.sessionId === activeSessionId) {
      isNearBottomRef.current = false
      pendingRestoreSessionRef.current = null
      jumpBottomLockUntilRef.current = Date.now() + 900
    } else if (activeSessionId && savedAnchor && !savedAnchor.atBottom) {
      isNearBottomRef.current = false
      pendingRestoreSessionRef.current = activeSessionId
      jumpBottomLockUntilRef.current = 0
    } else {
      isNearBottomRef.current = true
      pendingRestoreSessionRef.current = null
      jumpBottomLockUntilRef.current = 0
      setShowScrollBottom(false)
    }
  }, [activeSessionId, cancelScrollAnimations, resetMessageMeasurements])

  // Restore saved non-bottom reading position once the session's messages are available
  useEffect(() => {
    if (!activeSessionId || pendingRestoreSessionRef.current !== activeSessionId) return
    if (messages.length === 0) return
    const savedAnchor = scrollAnchorBySessionRef.current.get(activeSessionId)
    pendingRestoreSessionRef.current = null
    if (!savedAnchor || savedAnchor.atBottom) {
      isNearBottomRef.current = true
      pinToBottomNow()
      return
    }

    const el = scrollRef.current
    if (!el) return
    const targetIdx = savedAnchor.topMessageId
      ? messages.findIndex((m) => m.id === savedAnchor.topMessageId)
      : -1

    programmaticScrollRef.current = true
    const restoreSessionId = activeSessionId
    if (targetIdx >= 0) {
      scrollToMessageIndex(targetIdx, 'start', () => {
        if (activeSessionIdRef.current !== restoreSessionId) {
          programmaticScrollRef.current = false
          return
        }
        const container = scrollRef.current
        if (!container) {
          programmaticScrollRef.current = false
          return
        }
        if (savedAnchor.topOffsetPx > 0) {
          const anchorNode = savedAnchor.topMessageId
            ? container.querySelector<HTMLElement>(
                `[data-msg-id="${CSS.escape(savedAnchor.topMessageId)}"]`
              )
            : null
          const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
          if (anchorNode) {
            const cRect = container.getBoundingClientRect()
            const nRect = anchorNode.getBoundingClientRect()
            const exactTop = container.scrollTop + (nRect.top - cRect.top) + savedAnchor.topOffsetPx
            container.scrollTop = Math.min(maxScrollTop, Math.max(0, exactTop))
          } else {
            container.scrollTop = Math.min(
              maxScrollTop,
              Math.max(0, container.scrollTop + savedAnchor.topOffsetPx)
            )
          }
          syncVirtualScrollNow()
        }
        lastScrollTopRef.current = container.scrollTop
        setShowScrollBottom(
          shouldShowScrollToBottom({
            scrollHeight: container.scrollHeight,
            scrollTop: container.scrollTop,
            clientHeight: container.clientHeight
          })
        )
        restoreScrollRafRef.current = window.requestAnimationFrame(() => {
          restoreScrollRafRef.current = null
          programmaticScrollRef.current = false
        })
      })
    } else {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight)
      el.scrollTop = Math.min(savedAnchor.scrollTop, maxTop)
      lastScrollTopRef.current = el.scrollTop
      syncVirtualScrollNow()
      setShowScrollBottom(
        shouldShowScrollToBottom({
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight
        })
      )
      programmaticResetRafRef.current = window.requestAnimationFrame(() => {
        programmaticResetRafRef.current = null
        programmaticScrollRef.current = false
      })
    }
  }, [activeSessionId, messages, pinToBottomNow, scrollToMessageIndex, syncVirtualScrollNow])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (activeSessionId && pendingRestoreSessionRef.current === activeSessionId) {
      return
    }
    const pendingGlobalJumpNow = useGlobalSearchStore.getState().pendingJump
    if (activeSessionId && pendingGlobalJumpNow && pendingGlobalJumpNow.sessionId === activeSessionId) {
      return
    }
    if (isNearBottomRef.current) {
      pinToBottomNow()
    } else {
      setShowScrollBottom(
        shouldShowScrollToBottom({
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight
        })
      )
    }
  }, [
    activeSessionId,
    messages.length,
    messageRange.totalHeight,
    bottomSpacerHeight,
    isSending,
    throttledStreamingText.length,
    throttledStreamingThinking.length,
    streaming?.toolCalls.length,
    streamingToolSignature,
    streamingStepsSignature,
    streaming?.warnings.length,
    showWatchdogBanner,
    visibleErrorText,
    showUnansweredRetryCard,
    pinToBottomNow
  ])

  const cancelTwoStageBottom = useCallback(() => {
    if (twoStageBottomRafRef.current !== null) {
      window.cancelAnimationFrame(twoStageBottomRafRef.current)
      twoStageBottomRafRef.current = null
    }
    twoStageBottomActiveRef.current = false
    programmaticScrollRef.current = false
  }, [])

  // Two-stage bottom chase: stage 1 jumps near the tail to mount & measure real heights,
  // stage 2 converges cleanly to the true bottom without smooth-scroll self-interruption.
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    cancelScrollAnimations()
    jumpBottomLockUntilRef.current = 0
    pendingRestoreSessionRef.current = null
    isNearBottomRef.current = true
    twoStageBottomActiveRef.current = true
    programmaticScrollRef.current = true
    setShowScrollBottom(false)
    if (turnOutlineItems.length > 0) {
      const lastTurnId = turnOutlineItems[turnOutlineItems.length - 1]!.messageId
      setActiveOutlineMessageId((prev) => (prev === lastTurnId ? prev : lastTurnId))
    }

    // Stage 1: jump near tail so virtualizer mounts bottom messages & triggers ResizeObserver
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distance > el.clientHeight * 1.2) {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
    } else {
      el.scrollTop = el.scrollHeight
    }
    lastScrollTopRef.current = el.scrollTop
    syncVirtualScrollNow()

    // Stage 2: converge over up to 4 frames as newly mounted items finish height measurement
    let remainingFrames = 4
    let prevScrollHeight = el.scrollHeight
    const converge = () => {
      twoStageBottomRafRef.current = null
      const container = scrollRef.current
      if (!container || !twoStageBottomActiveRef.current) return
      container.scrollTop = container.scrollHeight
      lastScrollTopRef.current = container.scrollTop
      syncVirtualScrollNow()
      const settled = Math.abs(container.scrollHeight - prevScrollHeight) <= 1
      prevScrollHeight = container.scrollHeight
      remainingFrames -= 1
      if (remainingFrames > 0 && !settled) {
        twoStageBottomRafRef.current = window.requestAnimationFrame(converge)
      } else {
        twoStageBottomActiveRef.current = false
        programmaticScrollRef.current = false
        setShowScrollBottom(false)
        if (activeSessionId) {
          scrollAnchorBySessionRef.current.set(activeSessionId, {
            atBottom: true,
            topMessageId: null,
            topOffsetPx: 0,
            scrollTop: container.scrollTop
          })
        }
      }
    }
    twoStageBottomRafRef.current = window.requestAnimationFrame(converge)
  }, [activeSessionId, cancelScrollAnimations, syncVirtualScrollNow, turnOutlineItems])

  // Lightweight in-session search (Ctrl+F)
  const searchMatches = useMemo(
    () =>
      searchOpen
        ? searchChatMessages(messages, searchQuery, {
            includeThinking: searchIncludeThinking,
            includeToolCalls: searchIncludeTools
          })
        : [],
    [searchOpen, messages, searchQuery, searchIncludeThinking, searchIncludeTools]
  )
  const searchMatchIdSet = useMemo(
    () => new Set(searchMatches.map((m) => m.messageId)),
    [searchMatches]
  )
  const activeSearchMatch =
    activeSearchIndex >= 0 && activeSearchIndex < searchMatches.length
      ? searchMatches[activeSearchIndex] ?? null
      : null
  const activeSearchExpand = useMemo(
    () => resolveSearchAutoExpandPatch(activeSearchMatch),
    [activeSearchMatch]
  )
  const hasAnyProcessDetails = useMemo(
    () => messages.some((m) => m.role === 'assistant' && hasMessageProcessDetails(m)),
    [messages]
  )
  const lastAssistantMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'assistant') return messages[i]!.id
    }
    return null
  }, [messages])

  const triggerSearchPulse = useCallback((messageId: string) => {
    setSearchPulse({ messageId, nonce: Date.now() })
    if (searchPulseTimerRef.current !== null) {
      window.clearTimeout(searchPulseTimerRef.current)
    }
    searchPulseTimerRef.current = window.setTimeout(() => {
      setSearchPulse(null)
      searchPulseTimerRef.current = null
    }, SEARCH_PULSE_DURATION_MS)
  }, [])

  const activeOutlineRafRef = useRef<number | null>(null)

  const messageIndexById = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m) map.set(m.id, i)
    }
    return map
  }, [messages])

  const syncActiveOutlineTurnNow = useCallback(() => {
    if (turnOutlineItems.length === 0) {
      setActiveOutlineMessageId(null)
      return
    }
    const el = scrollRef.current
    if (!el || isNearBottomRef.current) {
      const bottomId = resolveActiveTurnMessageId(
        turnOutlineItems,
        Math.max(0, messages.length - 1),
        true
      )
      setActiveOutlineMessageId((prev) => (prev === bottomId ? prev : bottomId))
      return
    }
    const containerRect = el.getBoundingClientRect()
    const probeY = containerRect.top + Math.min(96, Math.max(24, containerRect.height * 0.18))
    const nodes = el.querySelectorAll<HTMLElement>('[data-msg-id]')
    let visibleMsgId: string | null = null
    for (const node of nodes) {
      const rect = node.getBoundingClientRect()
      if (rect.bottom > probeY) {
        visibleMsgId = node.dataset.msgId ?? null
        break
      }
    }
    const visibleIdx =
      visibleMsgId !== null
        ? (messageIndexById.get(visibleMsgId) ?? messageRange.startIndex)
        : messageRange.startIndex
    const nextId = resolveActiveTurnMessageId(turnOutlineItems, visibleIdx, false)
    setActiveOutlineMessageId((prev) => (prev === nextId ? prev : nextId))
  }, [turnOutlineItems, messages.length, messageIndexById, messageRange.startIndex])

  const scheduleSyncActiveOutlineTurn = useCallback(() => {
    if (activeOutlineRafRef.current !== null) return
    activeOutlineRafRef.current = window.requestAnimationFrame(() => {
      activeOutlineRafRef.current = null
      syncActiveOutlineTurnNow()
    })
  }, [syncActiveOutlineTurnNow])

  useEffect(() => {
    syncActiveOutlineTurnNow()
  }, [syncActiveOutlineTurnNow])

  useEffect(() => {
    return () => {
      if (activeOutlineRafRef.current !== null) {
        window.cancelAnimationFrame(activeOutlineRafRef.current)
        activeOutlineRafRef.current = null
      }
    }
  }, [])

  const jumpToMessageIndex = useCallback(
    (
      messageIndex: number,
      messageId: string,
      align: 'start' | 'center' = 'center',
      preferSmooth = false
    ) => {
      if (messageIndex < 0 || messageIndex >= messages.length) return
      cancelTwoStageBottom()
      pendingRestoreSessionRef.current = null
      isNearBottomRef.current = false
      programmaticScrollRef.current = true
      jumpBottomLockUntilRef.current = Date.now() + 900

      const container = scrollRef.current
      const hadNodeBeforeJump = Boolean(
        container?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`)
      )
      let usedSmooth = false
      if (preferSmooth && container) {
        const existingNode = container.querySelector<HTMLElement>(
          `[data-msg-id="${CSS.escape(messageId)}"]`
        )
        if (existingNode && typeof container.scrollTo === 'function') {
          const cRect = container.getBoundingClientRect()
          const nRect = existingNode.getBoundingClientRect()
          const itemTop = container.scrollTop + (nRect.top - cRect.top)
          const desiredTop =
            align === 'center'
              ? Math.max(0, itemTop - container.clientHeight / 2 + nRect.height / 2)
              : Math.max(0, itemTop - 16)
          if (Math.abs(desiredTop - container.scrollTop) <= Math.max(800, container.clientHeight * 2.5)) {
            container.scrollTo({ top: desiredTop, behavior: 'smooth' })
            usedSmooth = true
          }
        }
      }

      const scheduleReleaseAfterSettle = () => {
        if (programmaticResetRafRef.current !== null) {
          window.cancelAnimationFrame(programmaticResetRafRef.current)
        }
        programmaticResetRafRef.current = window.requestAnimationFrame(() => {
          programmaticResetRafRef.current = null
          programmaticScrollRef.current = false
          const el = scrollRef.current
          if (el) {
            lastScrollTopRef.current = el.scrollTop
            setShowScrollBottom(
              shouldShowScrollToBottom({
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
                clientHeight: el.clientHeight
              })
            )
            captureScrollAnchor(activeSessionId)
            scheduleSyncActiveOutlineTurn()
          }
        })
      }

      if (!usedSmooth) {
        scrollToMessageIndex(messageIndex, align, () => {
          if (!hadNodeBeforeJump) {
            triggerSearchPulse(messageId)
          }
          scheduleReleaseAfterSettle()
        })
      } else {
        scheduleReleaseAfterSettle()
      }
      triggerSearchPulse(messageId)
    },
    [
      activeSessionId,
      cancelTwoStageBottom,
      captureScrollAnchor,
      messages.length,
      scheduleSyncActiveOutlineTurn,
      scrollToMessageIndex,
      triggerSearchPulse
    ]
  )

  const navigateToSearchMatch = useCallback(
    (targetIdx: number) => {
      if (targetIdx < 0 || targetIdx >= searchMatches.length) {
        setActiveSearchIndex(-1)
        return
      }
      const match = searchMatches[targetIdx]!
      setActiveSearchIndex(targetIdx)
      const autoExpand = resolveSearchAutoExpandPatch(match)
      if (autoExpand) {
        setFoldStateByMsgId((prev) =>
          updateMessageFoldStateMap(prev, autoExpand.messageId, {
            ...(autoExpand.thinkingOpen ? { thinkingOpen: true } : {}),
            ...(autoExpand.toolsOpen ? { toolsOpen: true, showSucceededTools: true } : {}),
            ...(autoExpand.stepsOpen ? { stepsOpen: true } : {})
          })
        )
      }
      jumpToMessageIndex(match.messageIndex, match.messageId, 'center', false)
    },
    [jumpToMessageIndex, searchMatches]
  )

  const pendingGlobalSearchJump = useGlobalSearchStore((s) => s.pendingJump)
  const consumeGlobalSearchJump = useGlobalSearchStore((s) => s.consumeJump)
  const globalSearchJumpRafRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (globalSearchJumpRafRef.current !== null) {
        window.cancelAnimationFrame(globalSearchJumpRafRef.current)
        globalSearchJumpRafRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!activeSessionId || !pendingGlobalSearchJump) return
    if (pendingGlobalSearchJump.sessionId !== activeSessionId) return

    // Lock auto-bottom pinning immediately (also covers same-session jumps where activeSessionId didn't change)
    isNearBottomRef.current = false
    pendingRestoreSessionRef.current = null
    jumpBottomLockUntilRef.current = Math.max(jumpBottomLockUntilRef.current, Date.now() + 900)

    const isHydrated = sessionHydratedForId === activeSessionId
    if (!isHydrated) {
      // Wait for loadSession(activeSessionId) to finish hydrating fresh messages before
      // consuming the jump nonce so stale cached history never misaligns the jump target.
      return
    }
    if (messages.length === 0) {
      consumeGlobalSearchJump(pendingGlobalSearchJump.nonce)
      return
    }

    const resolved = resolveJumpTargetMessage(messages, pendingGlobalSearchJump)
    if (!resolved) {
      consumeGlobalSearchJump(pendingGlobalSearchJump.nonce)
      return
    }

    let expandedFold = false
    if (pendingGlobalSearchJump.matchedField === 'thinking') {
      expandedFold = true
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, { thinkingOpen: true })
      )
    } else if (pendingGlobalSearchJump.matchedField === 'toolCalls') {
      expandedFold = true
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, {
          toolsOpen: true,
          showSucceededTools: true
        })
      )
    } else if (pendingGlobalSearchJump.matchedField === 'steps') {
      expandedFold = true
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, { stepsOpen: true })
      )
    }

    const targetNonce = pendingGlobalSearchJump.nonce
    if (globalSearchJumpRafRef.current !== null) {
      window.cancelAnimationFrame(globalSearchJumpRafRef.current)
      globalSearchJumpRafRef.current = null
    }

    const runJump = () => {
      globalSearchJumpRafRef.current = null
      jumpToMessageIndex(resolved.messageIndex, resolved.messageId, 'center', false)
      consumeGlobalSearchJump(targetNonce)
    }

    if (expandedFold) {
      // Wait an extra frame so expanded thinking/tool/step blocks commit before centering
      globalSearchJumpRafRef.current = window.requestAnimationFrame(() => {
        globalSearchJumpRafRef.current = window.requestAnimationFrame(runJump)
      })
    } else {
      globalSearchJumpRafRef.current = window.requestAnimationFrame(runJump)
    }

    return () => {
      if (globalSearchJumpRafRef.current !== null) {
        window.cancelAnimationFrame(globalSearchJumpRafRef.current)
        globalSearchJumpRafRef.current = null
      }
    }
  }, [
    activeSessionId,
    messages,
    sessionHydratedForId,
    pendingGlobalSearchJump,
    consumeGlobalSearchJump,
    jumpToMessageIndex
  ])

  // Cross-pane jump from RightWorkbench Activity View to a specific tool call (streaming or history)
  useEffect(() => {
    if (!pendingToolJump) return
    const { sessionId: targetSessionId, callId, nonce } = pendingToolJump
    if (activeSessionId !== targetSessionId) {
      void selectSession(targetSessionId)
      return
    }

    let cancelled = false
    const cancelScheduledRaf = () => {
      if (toolJumpRafRef.current !== null) {
        window.cancelAnimationFrame(toolJumpRafRef.current)
        toolJumpRafRef.current = null
      }
    }

    const chatSnapshot = useChatStore.getState()
    const currentStreaming = chatSnapshot.streamingBySession[targetSessionId]
    const currentMessages = chatSnapshot.messagesBySession[targetSessionId] ?? []

    isNearBottomRef.current = false
    pendingRestoreSessionRef.current = null
    jumpBottomLockUntilRef.current = Math.max(jumpBottomLockUntilRef.current, Date.now() + 900)

    const inStreaming = Boolean(currentStreaming?.toolCalls.some((tc) => tc.callId === callId))
    if (inStreaming) {
      setStreamFoldState((prev) => ({
        turnKey: streamTurnKey,
        thinkingOpen: prev.turnKey === streamTurnKey ? prev.thinkingOpen : false,
        toolsOpen: true
      }))
      setFocusedToolCall({ callId, nonce })
      cancelScheduledRaf()
      toolJumpRafRef.current = window.requestAnimationFrame(() => {
        if (cancelled) return
        toolJumpRafRef.current = window.requestAnimationFrame(() => {
          toolJumpRafRef.current = null
          if (cancelled) return
          const row = scrollRef.current?.querySelector<HTMLElement>(
            `[data-call-id="${CSS.escape(callId)}"]`
          )
          row?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          clearToolCallJump(nonce)
        })
      })
      return () => {
        cancelled = true
        cancelScheduledRaf()
      }
    }

    if (sessionHydratedForId !== activeSessionId) {
      return
    }

    const msgIndex = currentMessages.findIndex((m) =>
      m.toolCalls?.some((tc) => tc.callId === callId)
    )
    if (msgIndex < 0) {
      clearToolCallJump(nonce)
      return
    }
    const targetMsg = currentMessages[msgIndex]!
    setFoldStateByMsgId((prev) =>
      updateMessageFoldStateMap(prev, targetMsg.id, {
        toolsOpen: true,
        showSucceededTools: true
      })
    )
    setFocusedToolCall({ callId, nonce })
    cancelScheduledRaf()
    toolJumpRafRef.current = window.requestAnimationFrame(() => {
      if (cancelled) return
      toolJumpRafRef.current = window.requestAnimationFrame(() => {
        if (cancelled) return
        jumpToMessageIndex(msgIndex, targetMsg.id, 'center', false)
        toolJumpRafRef.current = window.requestAnimationFrame(() => {
          toolJumpRafRef.current = null
          if (cancelled) return
          const row = scrollRef.current?.querySelector<HTMLElement>(
            `[data-call-id="${CSS.escape(callId)}"]`
          )
          row?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          clearToolCallJump(nonce)
        })
      })
    })
    return () => {
      cancelled = true
      cancelScheduledRaf()
    }
  }, [
    pendingToolJump,
    activeSessionId,
    selectSession,
    streamTurnKey,
    sessionHydratedForId,
    jumpToMessageIndex,
    clearToolCallJump
  ])

  const handleSelectOutlineTurn = useCallback(
    (item: TurnOutlineItem) => {
      setActiveOutlineMessageId(item.messageId)
      jumpToMessageIndex(item.messageIndex, item.messageId, 'start', true)
    },
    [jumpToMessageIndex]
  )

  const stepSearchMatch = useCallback(
    (direction: 1 | -1) => {
      if (searchMatches.length === 0) return
      const nextIdx = stepChatSearchIndex(activeSearchIndex, searchMatches.length, direction)
      navigateToSearchMatch(nextIdx)
    },
    [activeSearchIndex, navigateToSearchMatch, searchMatches.length]
  )

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setActiveSearchIndex(-1)
    setSearchPulse(null)
  }, [])

  const openSearch = useCallback(() => {
    setTagsOpen(false)
    setExportOpen(false)
    setSearchOpen(true)
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [])

  // Auto-jump to first match when search query or scope toggles change
  useEffect(() => {
    if (!searchOpen) return
    if (searchMatches.length === 0) {
      setActiveSearchIndex(-1)
      return
    }
    navigateToSearchMatch(0)
    // Only auto-jump when query/scope/session changes, not on every background message append
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchOpen, searchQuery, searchIncludeTools, searchIncludeThinking])

  // Register Esc with modalEscapeStack when in-session search bar is open
  useEffect(() => {
    if (!searchOpen) return
    return pushModalEscape(() => closeSearch())
  }, [searchOpen, closeSearch])

  // Domain-guarded Ctrl/Cmd+F shortcut for in-session search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      if (e.key.toLowerCase() !== 'f') return
      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const hasBlockingModal = hasBlockingModalOpen({
        ownEscapeLayerCount: searchOpen ? 1 : 0
      })
      const allowed = shouldCaptureChatSearchShortcut({
        hasActiveSession: Boolean(activeSessionId),
        hasBlockingModal,
        targetInCodeMirror: Boolean(targetEl?.closest('.cm-editor, [data-diff-view]')),
        targetInTerminal: Boolean(targetEl?.closest('.xterm, .terminal-panel')),
        targetInModal: Boolean(targetEl?.closest('[aria-modal="true"], .modal-backdrop'))
      })
      if (!allowed) return
      e.preventDefault()
      e.stopPropagation()
      openSearch()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [activeSessionId, openSearch, searchOpen])

  const contextUsed = liveUsage?.contextUsed ?? usageSummary?.latestContextUsed ?? null
  const contextWindow = liveUsage?.contextWindow ?? usageSummary?.latestContextWindow ?? null

  const handleAnalyzeContextInSideChat = useCallback(() => {
    if (!activeSession) return
    const effectiveAutoCompact = resolveEffectiveAutoCompactPolicy(
      settings?.autoCompact,
      activeSession.engine,
      activeSession.model
    )
    const breakdown = computeSessionContextBreakdown({
      contextUsed,
      contextWindow,
      isContextStale: isContextCompactedStale,
      usageSummary,
      effectiveAutoCompact
    })
    const { prompt, quote } = buildContextSlimmingAnalysisPrompt({
      sessionTitle: activeSession.title,
      engine: activeSession.engine,
      model: activeSession.model,
      messageCount: messages.length,
      breakdown
    })
    useSideChatStore.getState().openWithReadOnlyAnalysis(activeSession.id, {
      prompt,
      quote
    })
  }, [
    activeSession,
    settings?.autoCompact,
    contextUsed,
    contextWindow,
    isContextCompactedStale,
    usageSummary,
    messages.length
  ])

  const pendingDiffsSummary = useMemo(
    () => summarizePendingSessionDiffs(activeSessionDiffs),
    [activeSessionDiffs]
  )

  useEffect(() => {
    setSessionChangesExpanded(false)
    setOpeningReviewPath(null)
    if (!activeSessionId) return
    void refreshSessionDiffs(activeSessionId)
  }, [activeSessionId, refreshSessionDiffs])

  useEffect(() => {
    if (!activeSessionId) return
    let liveTimer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = transport.subscribeSessionEvents((envelope) => {
      if (envelope.sessionId !== activeSessionId) return
      const trigger = classifySessionDiffRefreshTrigger(envelope.event)
      if (!trigger) return
      if (trigger === 'immediate') {
        if (liveTimer !== null) {
          clearTimeout(liveTimer)
          liveTimer = null
        }
        void refreshSessionDiffs(activeSessionId, { force: true })
        return
      }
      if (liveTimer !== null) {
        clearTimeout(liveTimer)
      }
      liveTimer = setTimeout(() => {
        liveTimer = null
        void refreshSessionDiffs(activeSessionId, { force: true })
      }, LIVE_DIFF_REFRESH_DEBOUNCE_MS)
    })
    return () => {
      if (liveTimer !== null) clearTimeout(liveTimer)
      unsubscribe()
    }
  }, [activeSessionId, refreshSessionDiffs])

  useEffect(() => {
    if (sessionChangesExpanded && pendingDiffsSummary.fileCount === 0) {
      setSessionChangesExpanded(false)
    }
  }, [sessionChangesExpanded, pendingDiffsSummary.fileCount])

  useEffect(() => {
    if (!sessionChangesExpanded) return
    return pushModalEscape(() => setSessionChangesExpanded(false))
  }, [sessionChangesExpanded])

  const handleOpenReviewFile = useCallback(
    async (relPath: string) => {
      if (!activeProject || !activeSession) return
      setOpeningReviewPath(relPath)
      try {
        if (selectedProjectId !== activeProject.id) {
          selectProject(activeProject.id)
        }
        await openDiffTab(activeProject.id, relPath, {
          sessionId: activeSession.id,
          source: 'session'
        })
      } catch (err) {
        pushToast({
          message: `打开变更审阅失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3200
        })
      } finally {
        setOpeningReviewPath((prev) => (prev === relPath ? null : prev))
      }
    },
    [activeProject, activeSession, selectedProjectId, selectProject, openDiffTab]
  )

  const handlePopoutReviewWindow = useCallback(() => {
    if (!activeProject || !activeSession || !pendingDiffsSummary.firstRelPath) return
    void transport
      .openDetachedWindow({
        role: 'workbench',
        projectId: activeProject.id,
        sessionId: activeSession.id,
        tab: 'diff',
        relPath: pendingDiffsSummary.firstRelPath
      })
      .catch((err) => {
        pushToast({
          message: `弹出独立审阅窗失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3200
        })
      })
  }, [activeProject, activeSession, pendingDiffsSummary.firstRelPath])

  const openExternalFileTarget = useCallback(
    async (rawHref: string, range?: { startLine?: number; endLine?: number }) => {
      if (typeof transport.readExternalFile !== 'function') {
        throw new Error('远端会话不支持打开宿主机工作区外文件')
      }
      if (!activeProject) {
        if (typeof transport.openLocalPath === 'function') {
          const res = await transport.openLocalPath(rawHref)
          pushToast({
            tone: 'info',
            message:
              res.mode === 'reveal'
                ? `已在文件夹中定位：${res.absPath}`
                : `已使用系统默认应用打开：${res.absPath}`,
            durationMs: 2600
          })
          return
        }
        throw new Error('请先选择项目或使用桌面端打开本地文件')
      }
      try {
        const content = await openExternalFilePreview(activeProject.id, rawHref, {
          startLine: range?.startLine,
          endLine: range?.endLine,
          openTabWhenBinary: false
        })
        if (content.isBinary && typeof transport.openLocalPath === 'function') {
          const res = await transport.openLocalPath(content.absPath)
          pushToast({
            tone: 'info',
            message:
              res.mode === 'reveal'
                ? `已在文件夹中定位：${res.absPath}`
                : `已使用系统默认应用打开：${res.absPath}`,
            durationMs: 2600
          })
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (/文件夹而非文件/.test(message) && typeof transport.openLocalPath === 'function') {
          const res = await transport.openLocalPath(rawHref, { revealInFolder: true })
          pushToast({
            tone: 'info',
            message: `已在文件夹中定位：${res.absPath}`,
            durationMs: 2600
          })
          return
        }
        throw err
      }
    },
    [activeProject, openExternalFilePreview]
  )

  const handleInsertFileRefToComposer = useCallback(
    (rawHref: string, label?: string) => {
      const normalized = normalizeDraggedFileHrefToReference(rawHref, {
        projectRootPath: activeProject?.rootPath ?? null,
        label
      })
      if (!normalized) return
      setPromptText((prev) => appendFileReferencesToDraft(prev, [normalized.referenceText]))
      setFocusSignal((n) => n + 1)
      pushToast({
        id: 'composer-file-path-ref',
        tone: 'info',
        message: `已添加到输入框：${normalized.displayName}`,
        durationMs: 2400
      })
    },
    [activeProject?.rootPath, setPromptText]
  )

  const handleOpenToolWorkspacePath = useCallback<OpenWorkspacePathHandler>(
    async (rawPath, range) => {
      if (!activeProject) {
        if (isLikelyExternalLocalHref(rawPath)) {
          try {
            await openExternalFileTarget(rawPath, range)
          } catch (err) {
            showChatNotice('error', err instanceof Error ? err.message : String(err))
          }
          return
        }
        showChatNotice('error', '请先选择文件所属项目')
        return
      }
      try {
        const resolved = await transport.resolveWorkspaceLink(activeProject.id, rawPath)
        if (!resolved.isWorkspaceFile || !resolved.relPath) {
          if (isLikelyExternalLocalHref(rawPath)) {
            await openExternalFileTarget(rawPath, range)
            return
          }
          showChatNotice('error', `无法定位工作区文件：${rawPath}`)
          return
        }
        await openFilePreview(activeProject.id, resolved.relPath, {
          startLine: range?.startLine ?? resolved.startLine,
          endLine: range?.endLine ?? resolved.endLine
        })
      } catch (err) {
        showChatNotice('error', err instanceof Error ? err.message : String(err))
      }
    },
    [activeProject, openExternalFileTarget, openFilePreview, showChatNotice]
  )

  const handleToggleApprovalPayload = useCallback((requestId: string) => {
    setExpandedApprovalIds((prev) => ({
      ...prev,
      [requestId]: !prev[requestId]
    }))
  }, [])

  const handleRespondApproval = useCallback(
    async (sessionId: string, requestId: string, decision: 'allow' | 'deny') => {
      if (respondingApprovalIdsRef.current[requestId]) return
      setRespondingApprovalIds((prev) => ({ ...prev, [requestId]: decision }))
      try {
        await respondApproval(sessionId, requestId, decision)
      } catch (err) {
        showChatNotice(
          'error',
          `审批提交失败：${err instanceof Error ? err.message : String(err)}`
        )
      } finally {
        setRespondingApprovalIds((prev) => {
          if (!(requestId in prev)) return prev
          const next = { ...prev }
          delete next[requestId]
          return next
        })
      }
    },
    [respondApproval, showChatNotice]
  )

  const handleQuickWhitelistApproval = useCallback(
    async (
      req: PendingApproval,
      scope: 'session' | 'project',
      draft: QuickApprovalRuleDraft
    ) => {
      if (!activeSession || caps.isRemote || !caps.canModifyHostSettings) return
      if (
        respondingApprovalIdsRef.current[req.requestId] ||
        whitelistingApprovalIdsRef.current[req.requestId]
      ) {
        return
      }
      const sessionId = activeSession.id
      const projectId = activeProject?.id ?? activeSession.projectId
      setWhitelistingApprovalIds((prev) => ({ ...prev, [req.requestId]: scope }))
      try {
        const created = await transport.addApprovalRule({
          scope,
          sessionId: scope === 'session' ? sessionId : undefined,
          projectId,
          kind: draft.kind,
          pattern: draft.pattern,
          matchType: draft.matchType,
          label: draft.label
        })
        if (scope === 'project') {
          try {
            const refreshedSettings = await transport.getSettings()
            useWorkspaceStore.setState({ settings: refreshedSettings })
          } catch {
            // Non-fatal: desktop settings.changed event also syncs settings
          }
        }
        await respondApproval(sessionId, req.requestId, 'allow')
        pushToast({
          id: `approval-whitelist-added-${created.id}`,
          tone: 'success',
          message: `已加入${scope === 'session' ? '本会话' : '本项目'}审批白名单并放行：${created.pattern}`,
          durationMs: 3200
        })
      } catch (err) {
        showChatNotice(
          'error',
          `添加审批白名单失败：${err instanceof Error ? err.message : String(err)}`
        )
      } finally {
        setWhitelistingApprovalIds((prev) => {
          if (!(req.requestId in prev)) return prev
          const next = { ...prev }
          delete next[req.requestId]
          return next
        })
      }
    },
    [activeSession, activeProject, caps.isRemote, caps.canModifyHostSettings, respondApproval, showChatNotice]
  )

  const handleDenyAllApprovals = useCallback(async () => {
    if (!activeSession || approvals.length === 0) return
    const sessionId = activeSession.id
    if (denyingAllApprovalsRef.current[sessionId]) return
    const pendingTargets = approvals.filter((req) => !respondingApprovalIdsRef.current[req.requestId])
    if (pendingTargets.length === 0) return
    denyingAllApprovalsRef.current[sessionId] = true
    setDenyingAllApprovalsBySession((prev) => ({ ...prev, [sessionId]: true }))
    setRespondingApprovalIds((prev) => {
      const next = { ...prev }
      for (const req of pendingTargets) {
        next[req.requestId] = 'deny'
      }
      return next
    })
    try {
      const results = await Promise.allSettled(
        pendingTargets.map((req) => respondApproval(sessionId, req.requestId, 'deny'))
      )
      const failedCount = results.filter((r) => r.status === 'rejected').length
      if (failedCount > 0) {
        const msg = `批量拒绝完成，但有 ${failedCount} 项提交失败，请重试`
        if (activeSessionIdRef.current === sessionId) {
          showChatNotice('error', msg)
        } else {
          pushToast({ tone: 'error', message: msg })
        }
      }
    } finally {
      delete denyingAllApprovalsRef.current[sessionId]
      setRespondingApprovalIds((prev) => {
        const next = { ...prev }
        for (const req of pendingTargets) {
          delete next[req.requestId]
        }
        return next
      })
      setDenyingAllApprovalsBySession((prev) => {
        if (!(sessionId in prev)) return prev
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
  }, [activeSession, approvals, respondApproval, showChatNotice])

  const getActiveSessionHandoffCandidates = () => {
    if (!activeSessionId) return []
    return collectSessionHandoffCandidates({
      handoffs: useHandoffStore.getState().handoffsBySession[activeSessionId],
      sessionHandoffPath: activeSession?.handoffPath,
      lineageHandoffFileName: lineage?.handoffFileName
    })
  }

  // Unified Markdown click handler: code block copy/collapse + workspace link interceptor (Invariant #7)
  const handleMarkdownClickInternal = async (
    e: React.MouseEvent<HTMLDivElement>,
    opts?: { closeHandoffOnWorkspace?: boolean }
  ) => {
    const targetEl = e.target as HTMLElement

    const collapseBtn = targetEl.closest(
      'button[data-toggle-code-collapse="1"]'
    ) as HTMLButtonElement | null
    if (collapseBtn) {
      e.preventDefault()
      e.stopPropagation()
      const block = collapseBtn.closest('.md-code-block')
      if (block) {
        const nextCollapsed = block.classList.toggle('is-collapsed')
        const lineCount = collapseBtn.dataset.lineCount || ''
        const suffix = lineCount ? `（共 ${lineCount} 行）` : ''
        collapseBtn.textContent = nextCollapsed
          ? `展开全部代码${suffix}`
          : `收起代码${suffix}`
        collapseBtn.setAttribute('aria-expanded', String(!nextCollapsed))
        const scopeEl = collapseBtn.closest<HTMLElement>('[data-code-scope-id]')
        const scopeId = scopeEl?.dataset.codeScopeId
        const rawIdx = collapseBtn.dataset.codeIndex
        const blockIndex = rawIdx !== undefined ? Number.parseInt(rawIdx, 10) : Number.NaN
        if (scopeId && Number.isFinite(blockIndex)) {
          setExpandedCodeBlocksByMsg((prev) =>
            updateExpandedCodeBlockMap(prev, scopeId, blockIndex, !nextCollapsed)
          )
        }
      }
      return
    }

    const copyBtn = targetEl.closest('button[data-copy-code="1"]') as HTMLButtonElement | null
    if (copyBtn) {
      e.preventDefault()
      e.stopPropagation()
      const block = copyBtn.closest('.md-code-block')
      const codeText = block?.querySelector('pre code')?.textContent ?? ''
      if (codeText) {
        const ok = await copyToClipboard(codeText)
        if (ok) {
          const orig = copyBtn.textContent
          copyBtn.textContent = '已复制 ✓'
          copyBtn.classList.add('copied')
          window.setTimeout(() => {
            copyBtn.textContent = orig || '复制'
            copyBtn.classList.remove('copied')
          }, 1500)
        } else {
          showChatNotice('error', '复制代码失败：剪贴板不可用')
        }
      }
      return
    }

    const imgEl = targetEl.closest('img') as HTMLImageElement | null
    if (imgEl && !imgEl.closest('a')) {
      const src = imgEl.currentSrc || imgEl.getAttribute('src') || ''
      if (src) {
        e.preventDefault()
        e.stopPropagation()
        const fileName =
          imgEl.alt?.trim() ||
          (() => {
            try {
              const clean = src.split('?')[0].split('#')[0]
              const seg = clean.split('/').pop()
              return seg ? decodeURIComponent(seg) : '图片预览'
            } catch {
              return '图片预览'
            }
          })()
        handleOpenAttachmentLightbox(
          [
            {
              att: {
                id: `md-img-${src}`,
                fileName,
                absPath: '',
                mimeType: '',
                size: 0
              },
              src
            }
          ],
          0
        )
        return
      }
    }

    try {
      const handoffCandidates = getActiveSessionHandoffCandidates()
      const handledKind = await handleMarkdownLink(
        e,
        activeProject?.id,
        (rel, range) => openFilePreview(activeProject!.id, rel, range),
        {
          openExternalFile: (rawHref) => openExternalFileTarget(rawHref),
          ...(activeSessionId
            ? {
                resolveSessionHandoff: (rawHref: string) =>
                  matchSessionHandoffHref(rawHref, handoffCandidates)?.fileName ?? null,
                openSessionHandoff: (fileName: string) =>
                  openHandoffDrawer(activeSessionId, fileName)
              }
            : {})
        }
      )
      if (
        (handledKind === 'workspace' || handledKind === 'external-file') &&
        opts?.closeHandoffOnWorkspace
      ) {
        closeHandoffDrawer()
      }
    } catch (err) {
      showChatNotice('error', err instanceof Error ? err.message : String(err))
    }
  }

  const handleChatDragStart = (e: React.DragEvent<HTMLDivElement>) => {
    const dt = e.dataTransfer
    if (!dt) return
    const targetEl = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null

    // Check if the user is dragging a multi-span text selection (not just a single file link click-drag)
    const selectedChat = captureChatSelection()
    const draggableTarget = extractDraggableChatTarget(targetEl)
    const isMultiSpanSelection = (() => {
      if (!selectedChat) return false
      if (!draggableTarget) return true
      const anchorEl = targetEl?.closest('a[href], [data-drag-file-path]') ?? null
      const sel = window.getSelection()
      if (!anchorEl || !sel || sel.rangeCount === 0 || sel.isCollapsed) return false
      const range = sel.getRangeAt(0)
      const intersectsAnchor =
        typeof range.intersectsNode === 'function' ? range.intersectsNode(anchorEl) : false
      if (!intersectsAnchor) return false
      const fullyInsideAnchor =
        anchorEl.contains(range.startContainer) && anchorEl.contains(range.endContainer)
      return !fullyInsideAnchor
    })()

    if (!isMultiSpanSelection && draggableTarget) {
      if (draggableTarget.kind === 'file') {
        const normalized = normalizeDraggedFileHrefToReference(draggableTarget.href, {
          projectRootPath: activeProject?.rootPath ?? null,
          label: draggableTarget.label
        })
        dt.effectAllowed = 'copy'
        dt.setData(
          PATCHBAY_CHAT_FILE_MIME,
          serializeChatDraggedFilePayload({
            href: draggableTarget.href,
            label: draggableTarget.label,
            projectId: activeProject?.id ?? null
          })
        )
        dt.setData('text/plain', normalized?.referenceText ?? draggableTarget.href)
        setSelectionToolbar(null)
        return
      }
      if (draggableTarget.kind === 'url') {
        dt.effectAllowed = 'copy'
        dt.setData(
          PATCHBAY_CHAT_TEXT_MIME,
          serializeChatDraggedTextPayload({ text: draggableTarget.href })
        )
        dt.setData('text/plain', draggableTarget.href)
        setSelectionToolbar(null)
        return
      }
    }

    if (selectedChat) {
      dt.effectAllowed = 'copy'
      dt.setData(
        PATCHBAY_CHAT_TEXT_MIME,
        serializeChatDraggedTextPayload({
          text: selectedChat.text,
          messageId: selectedChat.messageId,
          role: selectedChat.role,
          codeLang: selectedChat.codeLang
        })
      )
      dt.setData('text/plain', selectedChat.text)
      setSelectionToolbar(null)
    }
  }

  const handleMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    void handleMarkdownClickInternal(e)
  }

  const handleHandoffMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    void handleMarkdownClickInternal(e, { closeHandoffOnWorkspace: true })
  }

  const handleMarkdownContextMenu = async (
    e: React.MouseEvent<HTMLDivElement>,
    opts?: { closeHandoffOnWorkspace?: boolean }
  ) => {
    const selectedChat = !opts?.closeHandoffOnWorkspace ? captureChatSelection() : null
    const buildSelectionMenuItems = () => {
      if (!selectedChat || !activeSessionId) return []
      const buildQuote = () =>
        createChatQuoteItem({
          text: selectedChat.text,
          messageId: selectedChat.messageId,
          role: selectedChat.role,
          codeLang: selectedChat.codeLang
        })
      return [
        {
          id: 'chat-sel-add-to-chat',
          label: '添加到对话',
          onSelect: () => {
            const quote = buildQuote()
            if (!quote) return
            handleAddQuoteToMainChat(quote)
            dismissSelectionToolbar(true)
          }
        },
        {
          id: 'chat-sel-ask-side-chat',
          label: '在侧边聊天提问',
          onSelect: () => {
            const quote = buildQuote()
            if (!quote) return
            openSideChatWithQuote(activeSessionId, quote)
            dismissSelectionToolbar(true)
          }
        },
        {
          id: 'chat-sel-copy',
          label: '复制选中内容',
          onSelect: () => {
            void copyToClipboard(selectedChat.text).then((ok) => {
              if (!ok) showChatNotice('error', '复制选中内容失败：剪贴板不可用')
            })
            dismissSelectionToolbar(false)
          }
        }
      ]
    }

    const target = (e.target as HTMLElement).closest('a')
    if (!target) {
      const selItems = buildSelectionMenuItems()
      if (selItems.length === 0) return
      e.preventDefault()
      setSelectionToolbar(null)
      openMenu({
        x: e.clientX,
        y: e.clientY,
        title: '选中文本',
        items: selItems
      })
      return
    }
    const href = target.getAttribute('href')
    if (!href) return
    if (href.trim().startsWith('#')) return

    const clientX = e.clientX
    const clientY = e.clientY
    const selectionTailItems = buildSelectionMenuItems().map((item, idx) =>
      idx === 0 ? { ...item, dividerBefore: true } : item
    )

    if (activeSessionId) {
      const matchedHandoff = matchSessionHandoffHref(href, getActiveSessionHandoffCandidates())
      if (matchedHandoff) {
        e.preventDefault()
        setSelectionToolbar(null)
        openMenu({
          x: clientX,
          y: clientY,
          title: matchedHandoff.fileName,
          items: [
            {
              id: 'md-open-handoff-drawer',
              label: '查看交接包文档',
              onSelect: () => {
                void openHandoffDrawer(activeSessionId, matchedHandoff.fileName)
              }
            },
            {
              id: 'md-copy-handoff-name',
              label: '复制交接文件名',
              onSelect: () => {
                void copyToClipboard(matchedHandoff.fileName).then((ok) => {
                  if (!ok) showChatNotice('error', '复制交接文件名失败：剪贴板不可用')
                })
              }
            },
            ...(matchedHandoff.filePath
              ? [
                  {
                    id: 'md-copy-handoff-path',
                    label: '复制交接文件完整路径',
                    onSelect: () => {
                      void copyToClipboard(matchedHandoff.filePath!).then((ok) => {
                        if (!ok) showChatNotice('error', '复制交接文件路径失败：剪贴板不可用')
                      })
                    }
                  }
                ]
              : []),
            ...selectionTailItems
          ]
        })
        return
      }
    }

    if (!activeProject) return
    e.preventDefault()
    setSelectionToolbar(null)

    try {
      const resolved = await transport.resolveWorkspaceLink(activeProject.id, href)
      if (!resolved.isWorkspaceFile || !resolved.relPath) {
        if (resolved.externalUrl && /^(?:https?:\/\/|mailto:)/i.test(resolved.externalUrl)) {
          const extUrl = resolved.externalUrl
          openMenu({
            x: clientX,
            y: clientY,
            title: extUrl,
            items: [
              {
                id: 'md-open-ext-url',
                label: /^mailto:/i.test(extUrl) ? '打开邮件客户端' : '在外部浏览器打开链接',
                onSelect: () => {
                  window.open(extUrl, '_blank', 'noopener,noreferrer')
                }
              },
              {
                id: 'md-copy-ext-url',
                label: '复制链接地址',
                onSelect: () => {
                  void copyToClipboard(extUrl).then((ok) => {
                    if (!ok) showChatNotice('error', '复制链接失败：剪贴板不可用')
                  })
                }
              },
              ...selectionTailItems
            ]
          })
          return
        }

        if (isLikelyExternalLocalHref(href)) {
          const linkLabel =
            target.querySelector('.md-file-label')?.textContent?.trim() ||
            target.textContent?.trim() ||
            undefined
          const normalizedRef = normalizeDraggedFileHrefToReference(href, {
            projectRootPath: activeProject.rootPath,
            label: linkLabel
          })
          const copyablePath = href.replace(/^file:\/\/(?:localhost)?\/(?=[a-zA-Z]:\/)/i, '')
          const canOpenLocal = typeof transport.openLocalPath === 'function'
          openMenu({
            x: clientX,
            y: clientY,
            title: normalizedRef?.displayName ?? href,
            items: [
              {
                id: 'md-open-external-file-preview',
                label: '在右侧工作台打开预览',
                onSelect: () => {
                  void openExternalFileTarget(href)
                    .then(() => {
                      if (opts?.closeHandoffOnWorkspace) closeHandoffDrawer()
                    })
                    .catch((err) => {
                      showChatNotice('error', err instanceof Error ? err.message : String(err))
                    })
                }
              },
              {
                id: 'md-add-external-file-to-composer',
                label: '添加到聊天输入框',
                onSelect: () => {
                  handleInsertFileRefToComposer(href, linkLabel)
                }
              },
              ...(canOpenLocal
                ? [
                    {
                      id: 'md-open-external-file-os',
                      label: '用系统默认应用打开',
                      dividerBefore: true,
                      onSelect: () => {
                        void transport.openLocalPath?.(href).catch((err) => {
                          showChatNotice('error', err instanceof Error ? err.message : String(err))
                        })
                      }
                    },
                    {
                      id: 'md-reveal-external-file-os',
                      label: '在文件夹中显示',
                      onSelect: () => {
                        void transport
                          .openLocalPath?.(href, { revealInFolder: true })
                          .catch((err) => {
                            showChatNotice(
                              'error',
                              err instanceof Error ? err.message : String(err)
                            )
                          })
                      }
                    }
                  ]
                : []),
              {
                id: 'md-copy-external-file-path',
                label: '复制文件路径',
                dividerBefore: !canOpenLocal,
                onSelect: () => {
                  void copyToClipboard(copyablePath).then((ok) => {
                    if (!ok) showChatNotice('error', '复制路径失败：剪贴板不可用')
                  })
                }
              },
              ...selectionTailItems
            ]
          })
        }
        return
      }

      const relPath = resolved.relPath
      const line = resolved.startLine ?? 1
      const projectScopedSessionId =
        activeSession && activeSession.projectId === activeProject.id ? activeSession.id : null

      openMenu({
        x: clientX,
        y: clientY,
        title: `${relPath}:${line}`,
        items: [
          {
            id: 'md-open-external-ide',
            label: formatExternalIdeMenuLabel(relPath, line),
            hint: caps.canOpenExternalIde ? `L${line}` : '远端策略禁用',
            disabled: !caps.canOpenExternalIde,
            onSelect: () => {
              if (!caps.canOpenExternalIde) return
              void launchExternalIde({
                projectId: activeProject.id,
                relPath,
                line,
                column: 1
              })
            }
          },
          {
            id: 'md-open-preview',
            label: '在右侧工作台打开预览',
            onSelect: () => {
              void openFilePreview(activeProject.id, relPath, {
                startLine: resolved.startLine,
                endLine: resolved.endLine
              })
                .then(() => {
                  if (opts?.closeHandoffOnWorkspace) closeHandoffDrawer()
                })
                .catch((err) => {
                  showChatNotice('error', err instanceof Error ? err.message : String(err))
                })
            }
          },
          {
            id: 'md-open-diff',
            label: '打开内联 Diff',
            onSelect: () => {
              void openDiffTab(activeProject.id, relPath, {
                sessionId: projectScopedSessionId,
                source: projectScopedSessionId ? 'session' : 'vcs'
              })
                .then(() => {
                  if (opts?.closeHandoffOnWorkspace) closeHandoffDrawer()
                })
                .catch((err) => {
                  showChatNotice('error', err instanceof Error ? err.message : String(err))
                })
            }
          },
          {
            id: 'md-add-workspace-file-to-composer',
            label: '添加到聊天输入框',
            onSelect: () => {
              handleInsertFileRefToComposer(relPath)
            }
          },
          {
            id: 'md-copy-path',
            label: '复制相对路径',
            dividerBefore: true,
            onSelect: () => {
              void copyToClipboard(relPath).then((ok) => {
                if (!ok) showChatNotice('error', '复制路径失败：剪贴板不可用')
              })
            }
          },
          ...selectionTailItems
        ]
      })
    } catch (err) {
      showChatNotice(
        'error',
        `解析链接右键菜单失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  const nextActionableCandidate = useMemo(
    () =>
      selectNextActionableSession(sessions, activeSession?.id ?? null, {
        sendingBySession
      }),
    [sessions, activeSession?.id, sendingBySession]
  )

  const nextActionableLabel = useMemo(() => {
    if (!nextActionableCandidate) return null
    const targetProject = projects.find((p) => p.id === nextActionableCandidate.session.projectId)
    const prefix = targetProject ? `${targetProject.name} / ` : ''
    return `下一项（${nextActionableCandidate.label}）：${prefix}${nextActionableCandidate.session.title}`
  }, [nextActionableCandidate, projects])

  const executeSend = async (
    moveOnAfterSend: boolean,
    opts?: {
      sessionOverride?: typeof activeSession
      rawTextOverride?: string
      attachmentsOverride?: StagedAttachment[]
      previewUrlsOverride?: Record<string, string>
      quotesOverride?: ChatQuoteItem[]
      collaborationModeOverride?: ReturnType<typeof resolveCollaborationMode>
      allowDuringCompactAndSend?: boolean
    }
  ): Promise<boolean> => {
    const targetSession = opts?.sessionOverride ?? activeSession
    const rawDraft = opts?.rawTextOverride ?? promptText
    const targetAttachments = opts?.attachmentsOverride ?? attachments
    const targetPreviewUrls = opts?.previewUrlsOverride ?? previewUrls
    const sessionQuotes =
      opts?.quotesOverride ??
      (targetSession ? quotesBySessionRef.current[targetSession.id] ?? [] : [])
    const targetIsSending = targetSession
      ? Boolean(useChatStore.getState().sendingBySession[targetSession.id])
      : isSending
    const targetStagingCount = targetSession
      ? stagingCountBySession[targetSession.id] ?? 0
      : stagingCount
    if (
      !targetSession ||
      (!opts?.allowDuringCompactAndSend && compactAndSendingRef.current) ||
      (!rawDraft.trim() && targetAttachments.length === 0 && sessionQuotes.length === 0) ||
      targetIsSending ||
      targetStagingCount > 0
    ) {
      return false
    }
    const sessionId = targetSession.id
    const submittedRaw = rawDraft
    const submittedQuotes = [...sessionQuotes]
    const prevCollabMode =
      opts?.collaborationModeOverride ??
      resolveCollaborationMode(targetSession.engine, collaborationModeBySession[sessionId])
    const prevEditResend = editResendBySessionRef.current[sessionId] ?? null
    let targetMessages = useChatStore.getState().messagesBySession[sessionId] ?? []
    let resolvedRewindId = prevEditResend
      ? resolveEditResendTargetMessageId(
          targetMessages,
          prevEditResend.messageId,
          OPTIMISTIC_USER_PREFIX,
          prevEditResend.optimisticFallback
        )
      : null
    if (resolvedRewindId && resolvedRewindId.startsWith(OPTIMISTIC_USER_PREFIX)) {
      await loadSession(sessionId).catch(() => undefined)
      targetMessages = useChatStore.getState().messagesBySession[sessionId] ?? []
      resolvedRewindId = prevEditResend
        ? resolveEditResendTargetMessageId(
            targetMessages,
            prevEditResend.messageId,
            OPTIMISTIC_USER_PREFIX,
            prevEditResend.optimisticFallback
          )
        : null
    }
    const rewindFromMessageId =
      resolvedRewindId && countMessagesClearedByEditResend(targetMessages, resolvedRewindId) !== null
        ? resolvedRewindId
        : undefined
    const baseText =
      submittedQuotes.length > 0
        ? composePromptWithQuotes(submittedQuotes, submittedRaw)
        : submittedRaw.trim() || '请查看附带的图片'
    const collabApplied = applyCollaborationModeToPrompt(baseText, prevCollabMode)
    const text = applyPinnedSkillToPrompt(collabApplied, {
      engine: targetSession.engine,
      pinnedSkill: targetSession.pinnedSkill,
      permissionMode: targetSession.mode
    })
    const currentAttachments = [...targetAttachments]
    const submittedIds = new Set(currentAttachments.map((a) => a.id))
    const previewSnapshot: Record<string, string> = {}
    for (const att of currentAttachments) {
      const url = targetPreviewUrls[att.id]
      if (url) {
        previewSnapshot[att.id] = url
        primeSessionAttachmentPreview(sessionId, att.absPath, url)
      }
    }
    if (activeSessionIdRef.current === sessionId) {
      isNearBottomRef.current = true
    }
    pushHistory(text, sessionId)
    if (submittedIds.size > 0) {
      protectSubmittingAttachments(submittedIds)
    }
    setPromptText((prev) => (prev === submittedRaw ? '' : prev), sessionId)
    if (submittedQuotes.length > 0) {
      setQuotesBySession((prev) => {
        if (!prev[sessionId]?.length) return prev
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
    setAttachments((prev) => prev.filter((a) => !submittedIds.has(a.id)), sessionId)
    if (prevEditResend) {
      setEditResendBySession((prev) => {
        if (!prev[sessionId]) return prev
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
    if (prevCollabMode.id !== SINGLE_AGENT_MODE.id) {
      setCollaborationModeBySession((prev) => ({ ...prev, [sessionId]: SINGLE_AGENT_MODE.id }))
    }
    drainControllerRef.current?.markSessionRunning(sessionId)
    const ok = await sendPrompt({
      sessionId,
      text,
      mode: targetSession.mode,
      model: targetSession.model,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
      rewindFromMessageId
    })
    if (!ok) {
      setPromptText((prev) => (prev === '' ? submittedRaw : prev), sessionId)
      if (submittedQuotes.length > 0) {
        setQuotesBySession((prev) => ({
          ...prev,
          [sessionId]: [...submittedQuotes, ...(prev[sessionId] ?? [])]
        }))
      }
      if (prevEditResend) {
        setEditResendBySession((prev) => ({ ...prev, [sessionId]: prevEditResend }))
      }
      if (prevCollabMode.id !== SINGLE_AGENT_MODE.id) {
        setCollaborationModeBySession((prev) => ({ ...prev, [sessionId]: prevCollabMode.id }))
      }
      if (currentAttachments.length > 0) {
        restoreAttachments(sessionId, currentAttachments, previewSnapshot)
      }
      return false
    }
    if (submittedIds.size > 0) {
      releaseSubmittingAttachments(submittedIds)
    }
    if (moveOnAfterSend && activeSessionIdRef.current === sessionId) {
      const latestSessions = useWorkspaceStore.getState().sessions
      const latestSending = useChatStore.getState().sendingBySession
      const nextTarget = selectNextActionableSession(latestSessions, sessionId, {
        sendingBySession: latestSending
      })
      if (nextTarget) {
        await selectSession(nextTarget.session.id)
        pushToast({
          id: 'send-and-move-on',
          tone: 'info',
          message: `已发送并切至${nextTarget.label}会话：${nextTarget.session.title}`,
          durationMs: 2600
        })
      } else {
        pushToast({
          id: 'send-and-move-on-empty',
          tone: 'info',
          message: '消息已发送，暂无其他待审批或待处理会话',
          durationMs: 2400
        })
      }
    }
    return true
  }

  const handleBtwSubmit = useCallback(
    (opts?: {
      sessionOverride?: NonNullable<typeof activeSession>
      rawTextOverride?: string
      quotesOverride?: ChatQuoteItem[]
    }): boolean => {
      const targetSession = opts?.sessionOverride ?? activeSession
      if (!targetSession) return false
      const sessionId = targetSession.id
      if (editResendBySessionRef.current[sessionId]) return false
      const submittedRaw = opts?.rawTextOverride ?? promptTextRef.current
      const parsed = parseBtwCommand(submittedRaw)
      if (!parsed) return false

      const submittedQuotes = [
        ...(opts?.quotesOverride ?? quotesBySessionRef.current[sessionId] ?? [])
      ]
      const chatState = useChatStore.getState()
      const targetIsSending = Boolean(chatState.sendingBySession[sessionId])
      const targetIsCompacting = Boolean(chatState.compactingBySession[sessionId])
      const targetStreaming = chatState.streamingBySession[sessionId]
      const mergedQuotes = [...submittedQuotes]
      if (parsed.question && (targetIsSending || targetIsCompacting || targetStreaming)) {
        const liveStatusQuote = buildMainSessionLiveStatusQuote(targetStreaming, {
          isSending: targetIsSending,
          isCompacting: targetIsCompacting
        })
        if (liveStatusQuote) {
          mergedQuotes.push(liveStatusQuote)
        }
      }

      pushHistory(submittedRaw.trim(), sessionId)
      setPromptText((prev) => (prev === submittedRaw ? '' : prev), sessionId)
      if (submittedQuotes.length > 0) {
        setQuotesBySession((prev) => {
          if (!prev[sessionId]?.length) return prev
          const next = { ...prev }
          delete next[sessionId]
          return next
        })
      }
      if (attachmentsRef.current.length > 0 && activeSessionIdRef.current === sessionId) {
        pushToast({
          id: `btw-attachments-kept-${sessionId}`,
          tone: 'info',
          message: '侧聊暂不支持图片附件，已保留在主输入框',
          durationMs: 2600
        })
      }

      useSideChatStore.getState().openWithBtw(sessionId, {
        question: parsed.question,
        quotes: mergedQuotes
      })
      return true
    },
    [activeSession, pushHistory, setPromptText]
  )

  const handleSend = () => {
    if (handleBtwSubmit()) return
    void executeSend(false)
  }
  const handleSendAndMoveOn = () => {
    if (handleBtwSubmit()) return
    void executeSend(true)
  }

  const handleCompactAndSend = async () => {
    if (
      !activeSession ||
      isSending ||
      isCompacting ||
      stagingCount > 0 ||
      compactAndSendingRef.current
    ) {
      return
    }
    const sessionId = activeSession.id
    if (editResendBySessionRef.current[sessionId]) return
    const currentQuotes = quotesBySessionRef.current[sessionId] ?? []
    if (!promptTextRef.current.trim() && attachmentsRef.current.length === 0 && currentQuotes.length === 0) {
      return
    }

    const capturedRaw = promptTextRef.current
    const capturedAttachments = [...attachmentsRef.current]
    const capturedPreviewUrls: Record<string, string> = {}
    for (const att of capturedAttachments) {
      const url = previewUrlsRef.current[att.id]
      if (url) capturedPreviewUrls[att.id] = url
    }
    const capturedQuotes = [...currentQuotes]
    const capturedCollabMode = activeCollaborationMode

    compactAndSendingRef.current = true
    setCompactAndSendingSessionId(sessionId)
    try {
      await executeCompactAndSend({
        sessionId,
        triggerCompact,
        sendAfterCompact: async () => {
          const latestSession = useWorkspaceStore
            .getState()
            .sessions.find((s) => s.id === sessionId)
          if (!latestSession) {
            return false
          }
          return executeSend(false, {
            sessionOverride: latestSession,
            rawTextOverride: capturedRaw,
            attachmentsOverride: capturedAttachments,
            previewUrlsOverride: capturedPreviewUrls,
            quotesOverride: capturedQuotes,
            collaborationModeOverride: capturedCollabMode,
            allowDuringCompactAndSend: true
          })
        },
        onCompactFailed: (sid) => {
          const errMsg = useChatStore.getState().compactErrorBySession[sid]
          const detail = errMsg
            ? `上下文压缩失败（${errMsg}），已中止发送并保留当前草稿与附件`
            : '上下文压缩失败，已中止发送并保留当前草稿与附件'
          if (activeSessionIdRef.current === sid) {
            showChatNotice('error', detail)
          }
          pushToast({
            id: `compact-and-send-fail-${sid}`,
            tone: 'error',
            message: detail,
            durationMs: 4200
          })
        }
      })
    } finally {
      compactAndSendingRef.current = false
      setCompactAndSendingSessionId((cur) => (cur === sessionId ? null : cur))
    }
  }

  const handleSteerCurrentTurn = useCallback(async () => {
    if (!activeSession || (!isSending && !isCompacting) || stagingCount > 0 || steeringInFlight) {
      return
    }
    const sessionId = activeSession.id
    if (editResendBySessionRef.current[sessionId]) {
      pushToast({
        id: `edit-resend-busy-${sessionId}`,
        tone: 'info',
        message: '当前处于编辑重发模式，请先停止或等待当前回合完成后再重发',
        durationMs: 2600
      })
      return
    }
    const submittedRaw = promptText
    const rawTrimmed = submittedRaw.trim()
    const submittedQuotes = [...(quotesBySessionRef.current[sessionId] ?? [])]
    const currentAttachments = [...attachments]
    if (!rawTrimmed && currentAttachments.length === 0 && submittedQuotes.length === 0) return
    if (parseBtwCommand(submittedRaw)) {
      handleBtwSubmit({
        sessionOverride: activeSession,
        rawTextOverride: submittedRaw,
        quotesOverride: submittedQuotes
      })
      return
    }

    const composedRaw =
      submittedQuotes.length > 0
        ? composePromptWithQuotes(submittedQuotes, submittedRaw)
        : rawTrimmed
    const text = composedRaw
      ? applyPinnedSkillToPrompt(
          applyCollaborationModeToPrompt(composedRaw, activeCollaborationMode),
          {
            engine: activeSession.engine,
            pinnedSkill: activeSession.pinnedSkill,
            permissionMode: activeSession.mode
          }
        )
      : '请查看附带的图片'
    const submittedIds = new Set(currentAttachments.map((a) => a.id))
    const previewSnapshot: Record<string, string> = {}
    for (const att of currentAttachments) {
      const url = previewUrls[att.id]
      if (url) {
        previewSnapshot[att.id] = url
        primeSessionAttachmentPreview(sessionId, att.absPath, url)
      }
    }
    const prevCollabMode = activeCollaborationMode

    const clearComposerDraft = () => {
      setPromptText((prev) => (prev === submittedRaw ? '' : prev), sessionId)
      if (submittedQuotes.length > 0) {
        setQuotesBySession((prev) => {
          if (!prev[sessionId]?.length) return prev
          const next = { ...prev }
          delete next[sessionId]
          return next
        })
      }
      if (activeCollaborationMode.id !== SINGLE_AGENT_MODE.id) {
        setCollaborationModeBySession((prev) => ({ ...prev, [sessionId]: SINGLE_AGENT_MODE.id }))
      }
      if (currentAttachments.length > 0) {
        setAttachments((prev) => prev.filter((a) => !submittedIds.has(a.id)), sessionId)
      }
    }

    if (isCompacting) {
      const { item } = useFollowUpQueueStore.getState().enqueue(sessionId, {
        text,
        attachments: currentAttachments.length > 0 ? currentAttachments : undefined
      })
      if (item) {
        clearComposerDraft()
      }
      pushToast({
        id: `turn-steer-compacting-${sessionId}`,
        tone: 'info',
        message: COMPACTING_STEER_QUEUE_TOAST,
        durationMs: 3000
      })
      return
    }

    setSteeringInFlight(true)
    if (submittedIds.size > 0) protectSubmittingAttachments(submittedIds)
    try {
      const res = await steerTurn({
        sessionId,
        text,
        attachments: currentAttachments.length > 0 ? currentAttachments : undefined
      })
      if (res.accepted) {
        isNearBottomRef.current = true
        pushHistory(text, sessionId)
        clearComposerDraft()
        if (submittedIds.size > 0) releaseSubmittingAttachments(submittedIds)
        pushToast({
          id: `turn-steer-${sessionId}`,
          tone: 'success',
          message: '已补充到当前回合，将在下一步推理生效',
          durationMs: 2400
        })
        return
      }
      if (res.reason === 'no-active-turn') {
        // Guard against race where turn.completed already drained a queued item or compaction started.
        const latestChatState = useChatStore.getState()
        if (
          latestChatState.sendingBySession[sessionId] ||
          latestChatState.compactingBySession[sessionId]
        ) {
          useFollowUpQueueStore.getState().prependItem(sessionId, {
            id: crypto.randomUUID(),
            text,
            createdAt: Date.now(),
            attachments: currentAttachments.length > 0 ? currentAttachments : undefined
          })
          clearComposerDraft()
          if (submittedIds.size > 0) releaseSubmittingAttachments(submittedIds)
          pushToast({
            id: `turn-steer-queued-${sessionId}`,
            tone: 'info',
            message: '上一回合已结束且下一任务已开始，指令已插队至待发队列首位',
            durationMs: 2800
          })
          return
        }
        // Turn settled right as the user pressed Steer: seamlessly start a fresh turn instead of failing.
        clearComposerDraft()
        drainControllerRef.current?.markSessionRunning(sessionId)
        const ok = await sendPrompt({
          sessionId,
          text,
          mode: activeSession.mode,
          model: activeSession.model,
          attachments: currentAttachments.length > 0 ? currentAttachments : undefined
        })
        if (ok) {
          pushHistory(text, sessionId)
          if (submittedIds.size > 0) releaseSubmittingAttachments(submittedIds)
        } else {
          setPromptText((prev) => (prev === '' ? submittedRaw : prev), sessionId)
          if (submittedQuotes.length > 0) {
            setQuotesBySession((prev) => ({
              ...prev,
              [sessionId]: [...submittedQuotes, ...(prev[sessionId] ?? [])]
            }))
          }
          if (prevCollabMode.id !== SINGLE_AGENT_MODE.id) {
            setCollaborationModeBySession((prev) => ({ ...prev, [sessionId]: prevCollabMode.id }))
          }
          if (currentAttachments.length > 0) {
            restoreAttachments(sessionId, currentAttachments, previewSnapshot)
          } else if (submittedIds.size > 0) {
            releaseSubmittingAttachments(submittedIds)
          }
        }
        return
      }
      if (res.reason === 'not-steerable') {
        const { item } = useFollowUpQueueStore.getState().enqueue(sessionId, {
          text,
          attachments: currentAttachments.length > 0 ? currentAttachments : undefined
        })
        if (item) {
          clearComposerDraft()
        }
        if (submittedIds.size > 0) releaseSubmittingAttachments(submittedIds)
        const compactingFallback = isCompactingSteerError(res.errorMessage)
        pushToast({
          id: compactingFallback
            ? `turn-steer-compacting-${sessionId}`
            : `turn-steer-fallback-${sessionId}`,
          tone: 'info',
          message: compactingFallback
            ? COMPACTING_STEER_QUEUE_TOAST
            : '当前阶段暂不可运行中补充，已自动加入待发队列',
          durationMs: 2800
        })
        return
      }
      if (submittedIds.size > 0) releaseSubmittingAttachments(submittedIds)
      pushToast({
        id: `turn-steer-err-${sessionId}`,
        tone: 'warn',
        message: res.errorMessage || '补充当前回合失败，请稍后重试或加入待发队列',
        durationMs: 3000
      })
    } finally {
      setSteeringInFlight(false)
    }
  }, [
    activeSession,
    activeCollaborationMode,
    isSending,
    isCompacting,
    stagingCount,
    steeringInFlight,
    promptText,
    attachments,
    previewUrls,
    steerTurn,
    sendPrompt,
    pushHistory,
    handleBtwSubmit,
    protectSubmittingAttachments,
    releaseSubmittingAttachments,
    restoreAttachments,
    setPromptText,
    setAttachments
  ])

  const handleSteerQueueItem = useCallback(
    async (itemId: string) => {
      if (!activeSession || steeringQueueItemId !== null || interruptingQueueItemId !== null) return
      const sessionId = activeSession.id
      if (isCompacting) {
        pushToast({
          id: `queue-steer-compacting-${sessionId}`,
          tone: 'info',
          message: COMPACTING_STEER_QUEUE_TOAST,
          durationMs: 2800
        })
        return
      }
      const removed = useFollowUpQueueStore.getState().removeItem(sessionId, itemId)
      if (!removed) return
      setSteeringQueueItemId(itemId)
      try {
        const res = await steerTurn({
          sessionId,
          text: removed.text || '请查看附带的图片',
          attachments: removed.attachments
        })
        if (res.accepted) {
          isNearBottomRef.current = true
          pushHistory(removed.text || '请查看附带的图片', sessionId)
          pushToast({
            id: `queue-steer-${sessionId}`,
            tone: 'success',
            message: '已将排队指令补充到当前回合，下一步推理生效',
            durationMs: 2400
          })
          return
        }
        if (res.reason === 'no-active-turn') {
          const latestChatState = useChatStore.getState()
          if (
            latestChatState.sendingBySession[sessionId] ||
            latestChatState.compactingBySession[sessionId]
          ) {
            useFollowUpQueueStore.getState().prependItem(sessionId, removed)
            pushToast({
              id: `queue-steer-busy-${sessionId}`,
              tone: 'info',
              message: '上一回合已结束且新任务已启动，已保留该指令在队列首位',
              durationMs: 2600
            })
            return
          }
          drainControllerRef.current?.markSessionRunning(sessionId)
          const ok = await sendPrompt({
            sessionId,
            text: removed.text || '请查看附带的图片',
            mode: activeSession.mode,
            model: removed.model ?? activeSession.model,
            ...(removed.thoughtLevel ? { thoughtLevel: removed.thoughtLevel } : {}),
            attachments: removed.attachments
          })
          if (!ok) {
            useFollowUpQueueStore.getState().prependItem(sessionId, removed)
          }
          return
        }
        useFollowUpQueueStore.getState().prependItem(sessionId, removed)
        pushToast({
          id: `queue-steer-err-${sessionId}`,
          tone: 'warn',
          message:
            res.reason === 'not-steerable'
              ? '当前阶段暂不可运行中补充，已保留在待发队列首位'
              : res.errorMessage || '补充失败，已保留在待发队列首位',
          durationMs: 2800
        })
      } finally {
        setSteeringQueueItemId((cur) => (cur === itemId ? null : cur))
      }
    },
    [
      activeSession,
      isCompacting,
      steeringQueueItemId,
      interruptingQueueItemId,
      steerTurn,
      sendPrompt,
      pushHistory
    ]
  )

  const handleEnqueueFollowUp = useCallback(() => {
    if (!activeSession || (!isSending && !isCompacting) || stagingCount > 0) {
      return
    }
    const sessionId = activeSession.id
    if (editResendBySessionRef.current[sessionId]) {
      pushToast({
        id: `edit-resend-busy-${sessionId}`,
        tone: 'info',
        message: '当前处于编辑重发模式，请先停止或等待当前回合完成后再重发',
        durationMs: 2600
      })
      return
    }
    const submittedRaw = promptText
    const rawTrimmed = submittedRaw.trim()
    const submittedQuotes = [...(quotesBySessionRef.current[sessionId] ?? [])]
    const currentAttachments = [...attachments]
    if (!rawTrimmed && currentAttachments.length === 0 && submittedQuotes.length === 0) return
    if (parseBtwCommand(submittedRaw)) {
      handleBtwSubmit({
        sessionOverride: activeSession,
        rawTextOverride: submittedRaw,
        quotesOverride: submittedQuotes
      })
      return
    }
    const composedRaw =
      submittedQuotes.length > 0
        ? composePromptWithQuotes(submittedQuotes, submittedRaw)
        : rawTrimmed
    const text = composedRaw
      ? applyPinnedSkillToPrompt(
          applyCollaborationModeToPrompt(composedRaw, activeCollaborationMode),
          {
            engine: activeSession.engine,
            pinnedSkill: activeSession.pinnedSkill,
            permissionMode: activeSession.mode
          }
        )
      : ''

    const { item, trimmedCount } = useFollowUpQueueStore.getState().enqueue(sessionId, {
      text,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined
    })
    if (!item) return

    setPromptText((prev) => (prev === submittedRaw ? '' : prev), sessionId)
    if (submittedQuotes.length > 0) {
      setQuotesBySession((prev) => {
        if (!prev[sessionId]?.length) return prev
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
    if (activeCollaborationMode.id !== SINGLE_AGENT_MODE.id) {
      setCollaborationModeBySession((prev) => ({ ...prev, [sessionId]: SINGLE_AGENT_MODE.id }))
    }
    if (currentAttachments.length > 0) {
      const queuedIds = new Set(currentAttachments.map((a) => a.id))
      setAttachments((prev) => prev.filter((a) => !queuedIds.has(a.id)), sessionId)
    }
    pushToast({
      id: isCompacting ? `turn-steer-compacting-${sessionId}` : `followup-enqueue-${sessionId}`,
      tone: trimmedCount > 0 ? 'warn' : 'info',
      message:
        trimmedCount > 0
          ? `已加入待发队列（超出 ${MAX_QUEUED_PROMPTS_PER_SESSION} 条上限，已裁剪最早 ${trimmedCount} 条）`
          : isCompacting
            ? COMPACTING_STEER_QUEUE_TOAST
            : '已加入待发队列，当前轮正常完成后将自动发送',
      durationMs: 2600
    })
  }, [
    activeSession,
    activeCollaborationMode,
    isSending,
    isCompacting,
    stagingCount,
    promptText,
    attachments,
    handleBtwSubmit,
    setPromptText,
    setAttachments
  ])

  const handleAbortTurn = useCallback(async () => {
    if (!activeSession) return
    const sessionId = activeSession.id
    drainControllerRef.current?.markManualAbort(sessionId)
    try {
      await abortTurn(sessionId)
    } catch (err) {
      const msg = `中止当前回合失败：${err instanceof Error ? err.message : String(err)}`
      if (activeSessionIdRef.current === sessionId) {
        showChatNotice('error', msg)
      } else {
        pushToast({ tone: 'error', message: msg })
      }
    }
  }, [activeSession, abortTurn, showChatNotice])

  const handleForceStopSession = useCallback(async () => {
    if (!activeSession) return
    const sessionId = activeSession.id
    const confirmed = await confirmAction({
      title: '强制终止底层进程（Force Stop）',
      message: '确定立即强杀当前会话的底层 CLI 进程树并释放运行锁吗？',
      details: [
        '此操作将直接终止底层子进程（用于软取消「停止」无响应或进程卡死时的兜底恢复）。',
        '残留的待审批项将被拒绝，追问队列将自动暂停；已落盘的聊天记录与 Diff 基线不会丢失。'
      ],
      confirmLabel: '确认强杀进程',
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      drainControllerRef.current?.markManualAbort(sessionId)
      await forceStopSession(sessionId)
      pushToast({
        id: `force-stop-${sessionId}`,
        tone: 'warn',
        message: '已强杀底层 CLI 进程树并清理运行锁，可继续发送或 Resume 重建会话',
        durationMs: 3600
      })
    } catch (err) {
      showChatNotice(
        'error',
        `强杀会话进程失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }, [activeSession, forceStopSession, showChatNotice])

  const handleDismissWatchdogStall = useCallback(async () => {
    if (!activeSession) return
    await dismissStall(activeSession.id)
    pushToast({
      id: `watchdog-reset-${activeSession.id}`,
      tone: 'info',
      message: '已重置看门狗静默计时，继续等待响应',
      durationMs: 2400
    })
  }, [activeSession, dismissStall])

  const handleAbortAndResumeFromWatchdog = useCallback(async () => {
    if (!activeSession) return
    const sessionId = activeSession.id
    if (restartingStalledModeRef.current[sessionId]) return
    restartingStalledModeRef.current[sessionId] = 'resume'
    setRestartingStalledModeBySession((prev) => ({ ...prev, [sessionId]: 'resume' }))
    try {
      drainControllerRef.current?.markManualAbort(sessionId)
      await abortTurn(sessionId)
      const ok = await resumeSession(sessionId)
      if (ok && activeSessionIdRef.current === sessionId) {
        showChatNotice('success', '已中止卡死回合并重启底层 CLI 恢复会话，可点击重试或继续发送指令。', 4500)
      }
    } catch (err) {
      const msg = `中止并恢复会话失败：${err instanceof Error ? err.message : String(err)}`
      if (activeSessionIdRef.current === sessionId) {
        showChatNotice('error', msg)
      } else {
        pushToast({ tone: 'error', message: msg })
      }
    } finally {
      delete restartingStalledModeRef.current[sessionId]
      setRestartingStalledModeBySession((prev) => {
        if (!(sessionId in prev)) return prev
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
  }, [activeSession, abortTurn, resumeSession, showChatNotice])

  const handleAbortAndRetryFromWatchdog = useCallback(async () => {
    if (!activeSession) return
    const sessionId = activeSession.id
    if (restartingStalledModeRef.current[sessionId] || retryingLastPromptRef.current[sessionId]) {
      return
    }
    const fallbackUserMsg = findLatestUserMessage(messages)
    restartingStalledModeRef.current[sessionId] = 'retry'
    setRestartingStalledModeBySession((prev) => ({ ...prev, [sessionId]: 'retry' }))
    try {
      drainControllerRef.current?.markManualAbort(sessionId)
      await abortTurn(sessionId)
      const resumed = await resumeSession(sessionId)
      if (!resumed) return
      await loadSession(sessionId)
      const latestSession = useWorkspaceStore.getState().sessions.find((s) => s.id === sessionId)
      if (!latestSession) return
      const latestMessages = useChatStore.getState().messagesBySession[sessionId] ?? []
      const trailingRetry = resolveTrailingRetryContext(latestMessages)
      const retryTarget = trailingRetry?.userMessage ?? fallbackUserMsg
      if (!retryTarget) {
        if (activeSessionIdRef.current === sessionId) {
          showChatNotice('success', '已中止卡死回合并重启底层 CLI 恢复会话，可继续发送指令。', 4500)
        }
        return
      }
      if (activeSessionIdRef.current === sessionId) {
        isNearBottomRef.current = true
      }
      drainControllerRef.current?.markSessionRunning(sessionId)
      const ok = await sendPrompt({
        sessionId,
        text: retryTarget.content,
        mode: latestSession.mode,
        model: latestSession.model,
        attachments: retryTarget.attachments?.length ? retryTarget.attachments : undefined,
        retryMessageId: trailingRetry?.replaceTrailingInPlace ? trailingRetry.userMessage.id : undefined
      })
      if (ok && activeSessionIdRef.current === sessionId) {
        showChatNotice('success', '已重启底层 CLI 并重新发送上一条消息。', 3200)
      }
    } catch (err) {
      const msg = `中止并重试失败：${err instanceof Error ? err.message : String(err)}`
      if (activeSessionIdRef.current === sessionId) {
        showChatNotice('error', msg)
      } else {
        pushToast({ tone: 'error', message: msg })
      }
    } finally {
      delete restartingStalledModeRef.current[sessionId]
      setRestartingStalledModeBySession((prev) => {
        if (!(sessionId in prev)) return prev
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
  }, [
    activeSession,
    messages,
    abortTurn,
    resumeSession,
    loadSession,
    sendPrompt,
    showChatNotice
  ])

  const handleRetryLastUserMessage = useCallback(
    async (opts?: { resumeFirst?: boolean; target?: TrailingRetryContext | null }) => {
      const targetContext = opts?.target ?? errorRetryTarget ?? trailingRetryContext
      if (
        !activeSession ||
        isSending ||
        isResuming ||
        isCompacting ||
        !targetContext
      ) {
        return
      }
      const sessionId = activeSession.id
      if (restartingStalledModeRef.current[sessionId] || retryingLastPromptRef.current[sessionId]) {
        return
      }
      retryingLastPromptRef.current[sessionId] = true
      setRetryingLastPromptBySession((prev) => ({ ...prev, [sessionId]: true }))
      try {
        if (opts?.resumeFirst) {
          const resumed = await resumeSession(sessionId)
          if (!resumed) return
        }
        let targetMsg = targetContext.userMessage
        let replaceInPlace = targetContext.replaceTrailingInPlace
        if (targetMsg.id.startsWith(OPTIMISTIC_USER_PREFIX)) {
          await loadSession(sessionId)
          const refreshed = resolveTrailingRetryContext(
            useChatStore.getState().messagesBySession[sessionId] ?? []
          )
          if (refreshed) {
            targetMsg = refreshed.userMessage
            replaceInPlace = refreshed.replaceTrailingInPlace
          }
        }
        const latestSession = useWorkspaceStore.getState().sessions.find((s) => s.id === sessionId)
        if (!latestSession) return
        if (activeSessionIdRef.current === sessionId) {
          isNearBottomRef.current = true
        }
        drainControllerRef.current?.markSessionRunning(sessionId)
        await sendPrompt({
          sessionId,
          text: targetMsg.content,
          mode: latestSession.mode,
          model: latestSession.model,
          attachments: targetMsg.attachments?.length ? targetMsg.attachments : undefined,
          retryMessageId: replaceInPlace ? targetMsg.id : undefined
        })
      } catch (err) {
        const msg = `重试发送失败：${err instanceof Error ? err.message : String(err)}`
        if (activeSessionIdRef.current === sessionId) {
          showChatNotice('error', msg)
        } else {
          pushToast({ tone: 'error', message: msg })
        }
      } finally {
        delete retryingLastPromptRef.current[sessionId]
        setRetryingLastPromptBySession((prev) => {
          if (!(sessionId in prev)) return prev
          const next = { ...prev }
          delete next[sessionId]
          return next
        })
      }
    },
    [
      activeSession,
      isSending,
      isResuming,
      isCompacting,
      errorRetryTarget,
      trailingRetryContext,
      resumeSession,
      loadSession,
      sendPrompt,
      showChatNotice
    ]
  )

  const handleUpdateQueueItem = useCallback(
    (itemId: string, nextText: string) => {
      if (!activeSession) return
      useFollowUpQueueStore.getState().updateItem(activeSession.id, itemId, nextText)
    },
    [activeSession]
  )

  const handleUpdateQueueItemOptions = useCallback(
    (itemId: string, patch: { model?: string | null; thoughtLevel?: string | null }) => {
      if (!activeSession) return
      useFollowUpQueueStore.getState().updateItemOptions(activeSession.id, itemId, patch)
    },
    [activeSession]
  )

  const handleStashDraft = useCallback(() => {
    if (!activeSession || stagingCount > 0) return
    const sessionId = activeSession.id
    const rawText = promptTextRef.current
    const currentAttachments = [...attachmentsRef.current]
    if (!rawText.trim() && currentAttachments.length === 0) return

    const previewSnapshot: Record<string, string> = {}
    for (const att of currentAttachments) {
      const url = previewUrlsRef.current[att.id]
      if (url) previewSnapshot[att.id] = url
    }

    const res = usePromptStashStore.getState().stash(sessionId, {
      text: rawText,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
      previewUrls: previewSnapshot
    })

    if (!res.ok) {
      if (res.reason === 'full') {
        pushToast({
          id: `prompt-stash-full-${sessionId}`,
          tone: 'warn',
          message: `当前会话暂存箱已满（上限 ${MAX_STASH_ITEMS_PER_SESSION} 条），请先恢复或删除旧暂存；当前草稿已保留`,
          durationMs: 3200
        })
      }
      return
    }

    setPromptText((prev) => (prev === rawText ? '' : prev), sessionId)
    if (currentAttachments.length > 0) {
      replaceAttachments(sessionId, [])
    }
    pushToast({
      id: `prompt-stash-saved-${sessionId}`,
      tone: 'info',
      message: '已暂存草稿到暂存箱（可随时一键恢复）',
      durationMs: 2000
    })
  }, [activeSession, stagingCount, setPromptText, replaceAttachments])

  const handlePopStashItem = useCallback(
    (itemId: string) => {
      if (!activeSession) return
      const sessionId = activeSession.id
      const popped = usePromptStashStore.getState().pop(sessionId, itemId)
      if (!popped) return

      const currentText = promptTextRef.current
      const currentAtts = [...attachmentsRef.current]
      let swappedCurrent = false
      if (currentText.trim() || currentAtts.length > 0) {
        const currentPreviews: Record<string, string> = {}
        for (const att of currentAtts) {
          const url = previewUrlsRef.current[att.id]
          if (url) currentPreviews[att.id] = url
        }
        const swapRes = usePromptStashStore.getState().stash(sessionId, {
          text: currentText,
          attachments: currentAtts.length > 0 ? currentAtts : undefined,
          previewUrls: currentPreviews
        })
        swappedCurrent = swapRes.ok
      }

      setPromptText(popped.text, sessionId)
      replaceAttachments(sessionId, popped.attachments ?? [], popped.previewUrls ?? {})
      setFocusSignal((v) => v + 1)

      if ((popped.lostImageCount ?? 0) > 0 && !(popped.attachments?.length)) {
        const names =
          popped.lostImageNames && popped.lostImageNames.length > 0
            ? `（${popped.lostImageNames.slice(0, 3).join('、')}）`
            : ''
        pushToast({
          id: `prompt-stash-lost-img-${sessionId}`,
          tone: 'warn',
          message: `已恢复暂存草稿；原附带的 ${popped.lostImageCount} 张图片在刷新后已失活${names}，请按需重新附加`,
          durationMs: 4200
        })
      } else if (swappedCurrent) {
        pushToast({
          id: `prompt-stash-swapped-${sessionId}`,
          tone: 'info',
          message: '已恢复暂存草稿，原输入框草稿已自动暂存',
          durationMs: 2200
        })
      }
    },
    [activeSession, setPromptText, replaceAttachments]
  )

  const handleRemoveStashItem = useCallback(
    (itemId: string) => {
      if (!activeSession) return
      usePromptStashStore.getState().remove(activeSession.id, itemId)
    },
    [activeSession]
  )

  const handleRemoveQueueItem = useCallback(
    (itemId: string) => {
      if (!activeSession) return
      useFollowUpQueueStore.getState().removeItem(activeSession.id, itemId)
    },
    [activeSession]
  )

  const handleMoveQueueItem = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (!activeSession) return
      useFollowUpQueueStore.getState().moveItem(activeSession.id, fromIndex, toIndex)
    },
    [activeSession]
  )

  const handleClearQueue = useCallback(() => {
    if (!activeSession) return
    useFollowUpQueueStore.getState().clearSession(activeSession.id)
  }, [activeSession])

  const handleResumeQueue = useCallback(async () => {
    if (!activeSession) return
    const sessionId = activeSession.id
    const outcome = await drainControllerRef.current?.resumeAndMaybeDrain(sessionId)
    if (outcome === 'blocked') {
      pushToast({
        id: `followup-resume-blocked-${sessionId}`,
        tone: 'warn',
        message: '已解除暂停；请先处理待审批或恢复会话异常后再发送',
        durationMs: 3000
      })
    } else if (outcome === 'resumed-waiting') {
      pushToast({
        id: `followup-resume-${sessionId}`,
        tone: 'info',
        message: '已恢复自动发送，当前轮正常完成后将自动出队',
        durationMs: 2400
      })
    }
  }, [activeSession])

  const handleInterruptAndSendQueueItem = useCallback(
    async (itemId: string) => {
      if (!activeSession || interruptingQueueItemId !== null) return
      const sessionId = activeSession.id
      setInterruptingQueueItemId(itemId)
      try {
        await drainControllerRef.current?.interruptAndSendItem(sessionId, itemId)
      } finally {
        setInterruptingQueueItemId((cur) => (cur === itemId ? null : cur))
      }
    },
    [activeSession, interruptingQueueItemId]
  )

  const handleModeChange = async (mode: UnifiedMode) => {
    if (!activeSession) return
    try {
      await setMode(activeSession.id, mode)
    } catch (err) {
      showChatNotice(
        'error',
        `切换权限模式失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  const handleModelChange = async (model: string | null) => {
    if (!activeSession) return
    const sessionId = activeSession.id
    const switchDecision = computeNextTurnModelSwitchState({
      isSending: Boolean(sendingBySession[sessionId]),
      currentModel: activeSession.model,
      nextModel: model,
      existingPending: pendingNextTurnModelBySession[sessionId] ?? null
    })
    if (!switchDecision.changed) return
    try {
      let nextServiceTierPatch: { serviceTier?: string | null } = {}
      if (activeSession.engine === 'codex' && activeServiceTier) {
        const { tiers } = resolveModelServiceTiers(model, availableModels)
        if (!tiers.some((t) => t.id === activeServiceTier)) {
          nextServiceTierPatch = { serviceTier: null }
          setSessionCodexPrefs(sessionId, { serviceTier: null })
        }
      }
      await updateSession(sessionId, { model, ...nextServiceTierPatch })
      const stillSending = Boolean(useChatStore.getState().sendingBySession[sessionId])
      if (stillSending && switchDecision.pending) {
        setPendingNextTurnModelBySession((prev) => ({
          ...prev,
          [sessionId]: switchDecision.pending!
        }))
        if (switchDecision.shouldNotifyNextTurn) {
          const targetLabel =
            model === null
              ? `默认模型 (${activeSession.engine.toUpperCase()})`
              : availableModels.find((m) => m.id === model)?.label ?? model
          pushToast({
            id: `model-next-turn-${sessionId}`,
            tone: 'info',
            message: formatMidTurnModelSwitchToast(targetLabel),
            durationMs: 3000
          })
        }
      } else {
        setPendingNextTurnModelBySession((prev) => {
          if (!(sessionId in prev)) return prev
          const next = { ...prev }
          delete next[sessionId]
          return next
        })
      }
    } catch (err) {
      showChatNotice(
        'error',
        `切换模型失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  const handleServiceTierChange = async (serviceTier: string | null) => {
    if (!activeSession || activeSession.engine !== 'codex') return
    const prev = activeServiceTier
    setSessionCodexPrefs(activeSession.id, { serviceTier })
    try {
      await updateSession(activeSession.id, { serviceTier })
    } catch (err) {
      setSessionCodexPrefs(activeSession.id, { serviceTier: prev })
      showChatNotice(
        'error',
        `切换速度档位失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  const handleReasoningSummaryChange = async (reasoningSummary: ReasoningSummaryLevel | null) => {
    if (!activeSession || activeSession.engine !== 'codex') return
    const prev = activeReasoningSummary
    setSessionCodexPrefs(activeSession.id, { reasoningSummary })
    try {
      await updateSession(activeSession.id, { reasoningSummary })
    } catch (err) {
      setSessionCodexPrefs(activeSession.id, { reasoningSummary: prev })
      showChatNotice(
        'error',
        `切换思考摘要档位失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  const canSwitchEngineDirectly = Boolean(
    activeSession &&
      messages.length === 0 &&
      !activeSession.externalSessionId &&
      !isSending &&
      !isCompacting
  )

  const handleSwitchEmptyEngine = async (targetEngine: EngineId) => {
    if (!activeSession || activeSession.engine === targetEngine) return
    if (!canSwitchEngineDirectly) {
      setSwitchModalOpen(true)
      return
    }
    try {
      await switchEmptySessionEngine(activeSession.id, targetEngine)
      setFocusSignal((n) => n + 1)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('引擎已锁定')) {
        setSwitchModalOpen(true)
        return
      }
      showChatNotice('error', `切换引擎失败：${msg}`)
    }
  }

  const handleTriggerCompact = useCallback(async () => {
    if (!activeSession || isSending || isCompacting) return
    const sessionId = activeSession.id
    const ok = await triggerCompact(sessionId)
    if (ok) {
      showChatNotice('success', '已创建 Checkpoint，下轮对话后更新最新窗口占用', 5000)
    } else {
      const errMsg = useChatStore.getState().compactErrorBySession[sessionId]
      if (errMsg) {
        showChatNotice('error', `上下文压缩失败：${errMsg}`)
        pushToast({
          id: `compact-error-${sessionId}`,
          tone: 'error',
          message: `上下文压缩失败：${errMsg}`,
          durationMs: 4200
        })
      }
    }
  }, [activeSession, isSending, isCompacting, triggerCompact, showChatNotice])

  const handleResumeSession = async () => {
    if (!activeSession || isResuming || isSending) return
    const ok = await resumeSession(activeSession.id)
    if (ok) {
      showChatNotice('success', '已重启底层 CLI 并恢复会话连接，可继续发送指令。', 4000)
    }
  }

  const exportingRef = useRef(false)

  const handleExport = async (saveToDisk: boolean) => {
    if (!activeSession || exportingRef.current) return
    const sessionId = activeSession.id
    if (messages.length === 0) {
      showChatNotice('error', '当前会话暂无可导出的已落盘消息', 3000)
      return
    }
    exportingRef.current = true
    const notifyForSession = (tone: 'success' | 'error', message: string, autoHideMs = 0) => {
      if (activeSessionIdRef.current === sessionId) {
        showChatNotice(tone, message, autoHideMs)
      } else {
        pushToast({ tone, message, durationMs: autoHideMs > 0 ? autoHideMs : 3600 })
      }
    }
    try {
      const res = await transport.exportSessionMarkdown(sessionId, exportOpts, saveToDisk)
      if (!saveToDisk) {
        const copied = await copyToClipboard(res.markdown)
        if (!copied) {
          notifyForSession('error', '导出复制失败：剪贴板不可用')
          return
        }
        notifyForSession('success', `已复制干净 GFM Markdown 到剪贴板 (${res.fileName})`, 4000)
      } else if (res.savedPath) {
        notifyForSession('success', `已导出至 ${res.savedPath}`, 4000)
      }
    } catch (err) {
      notifyForSession(
        'error',
        `导出 Markdown 失败：${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      exportingRef.current = false
    }
  }

  const handleSlashCommand = (commandId: string) => {
    if (!activeSession) return
    switch (commandId) {
      case 'compact':
        if (!isSending && !isCompacting) void handleTriggerCompact()
        break
      case 'switch':
        if (!isSending && !isCompacting) setSwitchModalOpen(true)
        break
      case 'export':
        if (messages.length === 0) {
          showChatNotice('error', '当前会话暂无可导出的已落盘消息', 3000)
        } else {
          setExportOpen(true)
        }
        break
      case 'readonly':
        void handleModeChange('read-only')
        break
      case 'approve':
        void handleModeChange('approve-edits')
        break
      case 'auto':
        if (caps.canUseAutoMode) void handleModeChange('auto')
        break
      case 'turbo':
        if (caps.canUseTurboMode) void handleModeChange('turbo')
        break
      case 'usage':
        openSettingsTab('usage')
        break
      case 'settings':
        openSettingsTab('general')
        break
      case 'new':
        if (activeProject) {
          const defaults = resolveProjectSessionDefaults(activeProject, settings, {
            canUseAutoMode: caps.canUseAutoMode,
            canUseTurboMode: caps.canUseTurboMode
          })
          void createSession({
            projectId: activeProject.id,
            groupId: null,
            engine: defaults.engine,
            model: defaults.model,
            mode: defaults.mode
          })
        }
        break
      case 'diff':
        if (activeProject && activeProject.vcsType !== 'none') {
          handleOpenActiveProjectVcs()
        }
        break
    }
  }
  handleSlashCommandRef.current = handleSlashCommand

  const handleEngineSwitched = async (
    result: SwitchSessionEngineResult,
    opts: { initialPrompt: string; autoSend: boolean }
  ) => {
    await refreshWorkspace()
    await selectSession(result.newSession.id)
    setSwitchModalOpen(false)
    if (opts.autoSend) {
      const promptToRun = opts.initialPrompt || DEFAULT_SWITCH_CONTINUATION_PROMPT
      const ok = await sendPrompt({
        sessionId: result.newSession.id,
        text: promptToRun,
        mode: result.newSession.mode,
        model: result.newSession.model
      })
      if (!ok) {
        setPromptText(promptToRun, result.newSession.id)
      }
    } else if (opts.initialPrompt) {
      setPromptText(opts.initialPrompt, result.newSession.id)
    }
  }

  const promptTextRef = useRef(promptText)
  promptTextRef.current = promptText
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const previewUrlsRef = useRef(previewUrls)
  previewUrlsRef.current = previewUrls

  const applyPromptWithDraftConfirm = useCallback(
    async (nextText: string) => {
      const current = promptTextRef.current.trim()
      const currentAtts = attachmentsRef.current
      if ((current && current !== nextText.trim()) || currentAtts.length > 0) {
        const confirmed = await confirmAction({
          title: '替换当前草稿？',
          message: '输入框中已有未发送的内容或附件，是否替换为选中的提示词？',
          confirmLabel: '替换草稿',
          cancelLabel: '保留当前草稿',
          tone: 'primary'
        })
        if (!confirmed) return
      }
      if (activeSessionId) {
        replaceAttachments(activeSessionId, [])
        setEditResendBySession((prev) => {
          if (!prev[activeSessionId]) return prev
          const next = { ...prev }
          delete next[activeSessionId]
          return next
        })
      }
      setPromptText(nextText)
      setFocusSignal((n) => n + 1)
    },
    [activeSessionId, replaceAttachments, setPromptText]
  )

  const handleCancelEditResend = useCallback(() => {
    if (!activeSessionId) return
    const existing = editResendBySessionRef.current[activeSessionId]
    if (!existing) return
    setEditResendBySession((prev) => {
      if (!prev[activeSessionId]) return prev
      const next = { ...prev }
      delete next[activeSessionId]
      return next
    })
    setPromptText(existing.snapshotDraft, activeSessionId)
    replaceAttachments(
      activeSessionId,
      existing.snapshotAttachments,
      existing.snapshotPreviewUrls
    )
    setFocusSignal((n) => n + 1)
  }, [activeSessionId, replaceAttachments, setPromptText])

  const handleReusePrompt = useCallback(
    (msg: ChatMessage) => {
      const targetSessionId = activeSessionId
      if (!targetSessionId || msg.role !== 'user') return
      void (async () => {
        const currentText = promptTextRef.current.trim()
        const currentAtts = attachmentsRef.current
        const nextText = msg.content
        const nextAttPaths = (msg.attachments ?? []).map((a) => a.absPath)
        const currentAttPaths = currentAtts.map((a) => a.absPath)
        const attachmentsDiffer =
          currentAttPaths.length !== nextAttPaths.length ||
          currentAttPaths.some((p, i) => p !== nextAttPaths[i])
        const hasDraftToProtect =
          (currentText.length > 0 || currentAtts.length > 0) &&
          (currentText !== nextText.trim() || attachmentsDiffer)
        if (hasDraftToProtect) {
          const confirmed = await confirmAction({
            title: '替换当前草稿？',
            message: '输入框中已有未发送的内容或附件，是否替换为选中的历史消息进行编辑重发？',
            confirmLabel: '替换并编辑重发',
            cancelLabel: '保留当前草稿',
            tone: 'primary'
          })
          if (!confirmed) return
        }

        const existingEdit = editResendBySessionRef.current[targetSessionId]
        const snapshotDraft = existingEdit ? existingEdit.snapshotDraft : promptTextRef.current
        const snapshotAttachments = existingEdit
          ? existingEdit.snapshotAttachments
          : [...attachmentsRef.current]
        const snapshotPreviewUrls = existingEdit
          ? existingEdit.snapshotPreviewUrls
          : (() => {
              const map: Record<string, string> = {}
              for (const att of attachmentsRef.current) {
                const url = previewUrlsRef.current[att.id]
                if (url) map[att.id] = url
              }
              return map
            })()

        const reusedAttachments = cloneReusedAttachments(msg.attachments)
        const initialPreviews: Record<string, string> = {}
        const keptAttachments: StagedAttachment[] = []
        const pendingImageLoads: StagedAttachment[] = []
        let missingImageCount = 0

        for (const att of reusedAttachments) {
          if (att.mimeType.startsWith('image/')) {
            const cached = getCachedSessionAttachmentPreview(targetSessionId, att.absPath)
            if (typeof cached === 'string' && cached) {
              initialPreviews[att.id] = cached
              keptAttachments.push(att)
            } else if (cached === null) {
              missingImageCount++
            } else {
              keptAttachments.push(att)
              pendingImageLoads.push(att)
            }
          } else {
            keptAttachments.push(att)
          }
        }

        const sessionMessages = useChatStore.getState().messagesBySession[targetSessionId] ?? []
        let optimisticFallback: EditResendOptimisticFallback | undefined
        if (msg.id.startsWith(OPTIMISTIC_USER_PREFIX)) {
          const userMessages = sessionMessages.filter((item) => item.role === 'user')
          const ordinal = userMessages.findIndex((item) => item.id === msg.id)
          optimisticFallback = {
            content: msg.content,
            userMessageOrdinal: ordinal >= 0 ? ordinal : Math.max(0, userMessages.length - 1)
          }
        }
        const shouldAbortActiveTurn = Boolean(useChatStore.getState().sendingBySession[targetSessionId])

        setPromptText(nextText, targetSessionId)
        replaceAttachments(targetSessionId, keptAttachments, initialPreviews)
        setEditResendBySession((prev) => ({
          ...prev,
          [targetSessionId]: {
            messageId: msg.id,
            previewText: nextText.trim().slice(0, 80),
            snapshotDraft,
            snapshotAttachments,
            snapshotPreviewUrls,
            optimisticFallback
          }
        }))
        setFocusSignal((n) => n + 1)

        if (missingImageCount > 0) {
          pushToast({
            id: `reuse-missing-attachments-${targetSessionId}`,
            tone: 'warn',
            message: `有 ${missingImageCount} 个历史图片附件的临时文件已清理，未能带回输入框`,
            durationMs: 3200
          })
        }

        const reader = transport.readSessionAttachment?.bind(transport)
        if (reader && pendingImageLoads.length > 0) {
          for (const att of pendingImageLoads) {
            void loadSessionAttachmentPreview(targetSessionId, att, reader).then((dataUrl) => {
              if (typeof dataUrl === 'string' && dataUrl) {
                setAttachmentPreview(att.id, dataUrl)
              } else if (dataUrl === null) {
                const stillInComposer = attachmentsRef.current.some((item) => item.id === att.id)
                if (stillInComposer) {
                  removeAttachment(att.id, targetSessionId)
                  pushToast({
                    id: `reuse-missing-attachment-${att.id}`,
                    tone: 'warn',
                    message: `历史图片「${att.fileName}」临时文件已清理，已自动跳过`,
                    durationMs: 3000
                  })
                }
              }
            })
          }
        }

        if (shouldAbortActiveTurn) {
          drainControllerRef.current?.markManualAbort(targetSessionId)
          try {
            await abortTurn(targetSessionId)
            if (msg.id.startsWith(OPTIMISTIC_USER_PREFIX)) {
              await loadSession(targetSessionId).catch(() => undefined)
            }
          } catch (err) {
            const errMsg = `中止当前回合失败：${err instanceof Error ? err.message : String(err)}`
            if (activeSessionIdRef.current === targetSessionId) {
              showChatNotice('error', errMsg)
            } else {
              pushToast({ tone: 'error', message: errMsg })
            }
          }
        }
      })()
    },
    [
      abortTurn,
      activeSessionId,
      loadSession,
      removeAttachment,
      replaceAttachments,
      setAttachmentPreview,
      setPromptText,
      showChatNotice
    ]
  )

  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null)
  const forkingRef = useRef(false)

  const handleForkFromMessage = useCallback(
    (messageId: string) => {
      if (!activeSessionId || forkingRef.current) return
      const sourceSessionId = activeSessionId
      forkingRef.current = true
      setForkingMessageId(messageId)
      void (async () => {
        try {
          const result = await transport.forkSessionFromMessage({
            sourceSessionId,
            upToMessageId: messageId
          })
          await refreshWorkspace()
          const stillOnSource = activeSessionIdRef.current === sourceSessionId
          if (stillOnSource) {
            await selectSession(result.newSession.id)
          }
          pushToast({
            tone: 'success',
            message: stillOnSource
              ? result.forkMode === 'native'
                ? `已通过原生分叉创建新会话「${result.newSession.title}」`
                : `已从该回复分叉出新会话「${result.newSession.title}」`
              : `已分叉创建新会话「${result.newSession.title}」（保留当前会话视图）`
          })
        } catch (err) {
          pushToast({
            tone: 'error',
            message: `分叉会话失败：${err instanceof Error ? err.message : String(err)}`
          })
        } finally {
          forkingRef.current = false
          setForkingMessageId(null)
        }
      })()
    },
    [activeSessionId, refreshWorkspace, selectSession]
  )

  const handleSetMessageFeedback = useCallback(
    (messageId: string, feedback: ChatMessageFeedback | null) => {
      if (!activeSessionId) return
      void setMessageFeedback(activeSessionId, messageId, feedback).then((ok) => {
        if (!ok) {
          pushToast({
            tone: 'error',
            message: '保存回复评价失败，请稍后重试'
          })
        }
      })
    },
    [activeSessionId, setMessageFeedback]
  )

  const hasConversation = Boolean(
    activeSession &&
      (messages.length > 0 ||
        isSending ||
        Boolean(streaming) ||
        Boolean(activeSession.externalSessionId) ||
        (usageSummary?.turnCount ?? 0) > 0)
  )

  const [engineRateLimitByEngine, setEngineRateLimitByEngine] = useState<
    Partial<Record<EngineId, { rateLimit: RateLimitInfo | null; updatedAt: number }>>
  >({})
  const sessionRateLimitUpdatedAtRef = useRef<Record<string, { value: RateLimitInfo | undefined; at: number }>>({})

  if (activeSession) {
    const prevEntry = sessionRateLimitUpdatedAtRef.current[activeSession.id]
    if (!prevEntry || prevEntry.value !== activeSessionRateLimit) {
      sessionRateLimitUpdatedAtRef.current[activeSession.id] = {
        value: activeSessionRateLimit,
        at: activeSessionRateLimit ? Date.now() : 0
      }
    }
  }

  const quotaSessionId = activeSession?.id ?? null
  const quotaSessionEngine = activeSession?.engine ?? null

  useEffect(() => {
    if (!quotaSessionId || !quotaSessionEngine) return
    let cancelled = false
    void transport
      .getEngineQuotas()
      .then((snapshots) => {
        if (cancelled) return
        const next: Partial<Record<EngineId, { rateLimit: RateLimitInfo | null; updatedAt: number }>> = {}
        for (const snap of snapshots) {
          next[snap.engine] = {
            rateLimit: snap.rateLimit ?? null,
            updatedAt: snap.updatedAt ?? Date.now()
          }
        }
        setEngineRateLimitByEngine(next)
      })
      .catch(() => {
        // Non-fatal: quota display falls back gracefully when unavailable
      })
    return () => {
      cancelled = true
    }
  }, [quotaSessionId, quotaSessionEngine, usageSummary?.turnCount, isSending, recoverableError?.occurredAt])

  const activeRateLimit = useMemo(() => {
    if (!activeSession) return null
    const sessionRl = activeSessionRateLimit
    const sessionAt = sessionRateLimitUpdatedAtRef.current[activeSession.id]?.at ?? 0
    const engineEntry = engineRateLimitByEngine[activeSession.engine]
    if (sessionRl && engineEntry?.rateLimit) {
      return engineEntry.updatedAt > sessionAt ? engineEntry.rateLimit : sessionRl
    }
    return sessionRl ?? engineEntry?.rateLimit ?? null
  }, [activeSession, activeSessionRateLimit, engineRateLimitByEngine])

  const composerTokenSpeedSource = useMemo(
    () => ({
      turnStartedAt,
      hasRunningToolCall,
      lastCompletedSpeed,
      messages
    }),
    [turnStartedAt, hasRunningToolCall, lastCompletedSpeed, messages]
  )

  const composerHostContext = useMemo(() => {
    if (!caps.isRemote) {
      return {
        label: '本机',
        isRemote: false,
        tone: 'local' as const
      }
    }
    const profile = remoteProfiles.find((p) => p.id === activeRemoteProfileId)
    const status = remoteConnectionState?.status
    const tone: 'connected' | 'warn' | 'error' =
      status === 'connected'
        ? 'connected'
        : status === 'connecting' || status === 'reconnecting'
          ? 'warn'
          : 'error'
    return {
      label: profile?.alias || remoteConnectionState?.deviceName || '远程主机',
      isRemote: true,
      tone
    }
  }, [caps.isRemote, remoteProfiles, activeRemoteProfileId, remoteConnectionState])

  const handleCopyActiveProjectPath = useCallback(async () => {
    if (!activeProject?.rootPath) return
    const targetPath = activeProject.rootPath
    const ok = await copyToClipboard(targetPath)
    pushToast({
      id: 'composer-copy-project-path',
      tone: ok ? 'success' : 'error',
      message: ok ? `已复制项目路径：${targetPath}` : '复制项目路径失败，请检查剪贴板权限',
      durationMs: ok ? 2200 : 3000
    })
  }, [activeProject])

  const handleOpenActiveProjectVcs = useCallback(() => {
    if (!activeProject) return
    ensureRightVisible()
    setWorkbenchActiveTab(activeProject.id, 'builtin:vcs')
  }, [activeProject, ensureRightVisible, setWorkbenchActiveTab])

  // Empty state: No active session selected — unified progressive HomeStage (Hero + Quick Launcher)
  if (!activeSession) {
    return (
      <HomeStage
        activeProject={activeProject}
        onRestoreDraft={(text, sessionId) => setPromptText(text, sessionId)}
      />
    )
  }

  const commitTitleRename = async () => {
    const trimmed = titleDraft.trim()
    setEditingTitle(false)
    if (trimmed && trimmed !== activeSession.title) {
      try {
        await updateSession(activeSession.id, { title: trimmed })
      } catch (err) {
        showChatNotice(
          'error',
          `重命名会话失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  const handleAddTag = async () => {
    if (tagSubmitting) return
    const normalized = tagDraft.trim().replace(/^#+/, '').trim()
    if (!normalized) return
    if (activeSession.tags.includes(normalized)) {
      setTagDraft('')
      return
    }
    setTagSubmitting(true)
    try {
      await updateSession(activeSession.id, {
        tags: [...activeSession.tags, normalized]
      })
      setTagDraft('')
    } catch (err) {
      showChatNotice(
        'error',
        `添加标签失败：${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      setTagSubmitting(false)
    }
  }

  const handleRemoveTag = async (tagToRemove: string) => {
    try {
      await updateSession(activeSession.id, {
        tags: activeSession.tags.filter((t) => t !== tagToRemove)
      })
    } catch (err) {
      showChatNotice(
        'error',
        `移除标签失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  const handleTogglePresetTag = async (tag: string) => {
    if (tagSubmitting) return
    setTagSubmitting(true)
    try {
      const exists = activeSession.tags.includes(tag)
      const nextTags = exists
        ? activeSession.tags.filter((t) => t !== tag)
        : [...activeSession.tags, tag]
      await updateSession(activeSession.id, { tags: nextTags })
    } catch (err) {
      showChatNotice(
        'error',
        `更新标签失败：${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      setTagSubmitting(false)
    }
  }

  return (
    <section className="panel chat-pane">
      {/* Sleek Single-Row Session Header + Popover Root */}
      <div className="chat-header-group" ref={headerPopoverRootRef}>
        <div className="chat-header">
          <div className="chat-header-left">
            {editingTitle ? (
              <input
                className="chat-title-input"
                value={titleDraft}
                autoFocus
                onChange={(e) => setTitleDraft(e.target.value)}
                onCompositionStart={() => {
                  titleComposingRef.current = true
                }}
                onCompositionEnd={() => {
                  titleComposingRef.current = false
                }}
                onBlur={() => void commitTitleRename()}
                onKeyDown={(e) => {
                  if (titleComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void commitTitleRename()
                  }
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setEditingTitle(false)
                  }
                }}
              />
            ) : (
              <strong
                className="chat-title-text ellipsis"
                title={`${activeSession.title}（双击重命名）`}
                onDoubleClick={() => {
                  setTitleDraft(activeSession.title)
                  setEditingTitle(true)
                }}
              >
                {activeSession.title}
              </strong>
            )}

            {stripInternalSessionTags(activeSession.tags).length > 0 && (
              <button
                type="button"
                className="chat-header-tags"
                title="点击管理会话标签"
                aria-label="管理会话标签"
                onClick={() => {
                  setTagsOpen((v) => !v)
                  setExportOpen(false)
                  setSearchOpen(false)
                }}
              >
                {stripInternalSessionTags(activeSession.tags).slice(0, 2).map((tag) => (
                  <span
                    key={tag}
                    className="badge chat-header-tag-pill"
                    title={formatSessionTagTooltip(tag)}
                  >
                    #{tag}
                  </span>
                ))}
                {stripInternalSessionTags(activeSession.tags).length > 2 && (
                  <span className="badge chat-header-tag-pill">
                    +{stripInternalSessionTags(activeSession.tags).length - 2}
                  </span>
                )}
              </button>
            )}
          </div>

          <div className="chat-header-right">
            {(activityTotalCount > 0 || activityHasLiveWork || subagentPanelOpen) && (
              <button
                ref={activityToggleBtnRef}
                type="button"
                className={`icon-btn chat-activity-pill-btn${subagentPanelOpen ? ' is-active' : ''}${
                  activityHasLiveWork ? ' is-running' : ''
                }`}
                title={
                  subagentPanelOpen
                    ? '收起子 Agent 与后台任务列表'
                    : activityActiveCount > 0
                      ? `查看子 Agent 与后台任务（${activityActiveCount} 个运行中 / 共 ${activityTotalCount} 项）`
                      : `查看子 Agent 与后台任务（共 ${activityTotalCount} 项）`
                }
                aria-label="切换子 Agent 与后台任务列表"
                aria-expanded={subagentPanelOpen}
                onClick={handleToggleSubagentPanel}
              >
                <Activity size={13} />
                <span
                  className={`chat-side-toggle-badge${activityHasLiveWork ? ' is-running' : ''}`}
                >
                  {activityActiveCount > 0
                    ? activityActiveCount
                    : activityHasLiveWork
                      ? '…'
                      : activityTotalCount}
                </span>
              </button>
            )}

            <button
              type="button"
              className={`icon-btn chat-side-toggle-btn${sideChatOpen ? ' is-active' : ''}${
                sideChatIsSending ? ' is-running' : ''
              }`}
              title={
                sideChatOpen
                  ? '收起侧边聊天面板'
                  : sideChatMsgCount > 0
                    ? `打开侧边聊天（已有 ${sideChatMsgCount} 条支线消息）`
                    : '打开侧边聊天（独立支线追问，不污染主会话）'
              }
              aria-label="切换侧边聊天面板"
              aria-expanded={sideChatOpen}
              onClick={handleToggleSideChat}
            >
              <MessagesSquare size={14} />
              {(sideChatMsgCount > 0 || sideChatIsSending) && (
                <span className={`chat-side-toggle-badge${sideChatIsSending ? ' is-running' : ''}`}>
                  {sideChatIsSending ? '…' : sideChatMsgCount}
                </span>
              )}
            </button>

            {hasAnyProcessDetails && (
              <button
                type="button"
                className={`icon-btn chat-process-fold-btn${globalProcessCollapsed ? ' is-active' : ''}`}
                title={
                  globalProcessCollapsed
                    ? '已收起已完成轮次的过程细节（点击恢复默认展开状态）'
                    : '一键折叠已完成轮次的工具调用、思考与步骤细节（仍支持 Ctrl+F 搜索）'
                }
                aria-label="折叠过程细节"
                aria-pressed={globalProcessCollapsed}
                onClick={handleToggleGlobalProcessFold}
              >
                {globalProcessCollapsed ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
              </button>
            )}

            {(messages.length > 0 || searchOpen) && (
              <button
                type="button"
                className={`icon-btn ${searchOpen ? 'is-active' : ''}`}
                title="搜索当前会话消息 (Ctrl+F)"
                aria-label="搜索当前会话消息"
                aria-expanded={searchOpen}
                onClick={() => {
                  if (searchOpen) {
                    closeSearch()
                  } else {
                    openSearch()
                  }
                }}
              >
                <Search size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Lightweight In-Session Search Bar (Ctrl+F) */}
        {searchOpen && (
          <div className="chat-search-bar" role="search" aria-label="会话内消息搜索">
            <div className="chat-search-input-wrap">
              <Search size={13} className="chat-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="chat-search-input"
                placeholder="搜索会话消息（Enter 下一条 / Shift+Enter 上一条）..."
                value={searchQuery}
                aria-label="搜索当前会话消息内容"
                onChange={(e) => setSearchQuery(e.target.value)}
                onCompositionStart={() => {
                  searchComposingRef.current = true
                }}
                onCompositionEnd={() => {
                  searchComposingRef.current = false
                }}
                onKeyDown={(e) => {
                  if (searchComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    stepSearchMatch(e.shiftKey ? -1 : 1)
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title="清空搜索词"
                  aria-label="清空搜索词"
                  onClick={() => {
                    setSearchQuery('')
                    setActiveSearchIndex(-1)
                    setSearchPulse(null)
                    searchInputRef.current?.focus()
                  }}
                >
                  <X size={11} />
                </button>
              )}
            </div>

            <span className="chat-search-count" aria-live="polite">
              {searchQuery.trim()
                ? searchMatches.length > 0 && activeSearchIndex >= 0
                  ? `第 ${activeSearchIndex + 1}/${searchMatches.length} 条`
                  : '无匹配'
                : '输入关键词'}
            </span>

            <div className="chat-search-toggles">
              <button
                type="button"
                className={`ghost chat-search-scope-btn${searchIncludeTools ? ' is-active' : ''}`}
                aria-pressed={searchIncludeTools}
                title="同时匹配工具调用名称"
                onClick={() => setSearchIncludeTools((v) => !v)}
              >
                工具
              </button>
              <button
                type="button"
                className={`ghost chat-search-scope-btn${searchIncludeThinking ? ' is-active' : ''}`}
                aria-pressed={searchIncludeThinking}
                title="同时匹配思考过程文本"
                onClick={() => setSearchIncludeThinking((v) => !v)}
              >
                思考
              </button>
            </div>

            <div className="chat-search-nav">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="上一条匹配 (Shift+Enter)"
                aria-label="上一条匹配"
                disabled={searchMatches.length === 0}
                onClick={() => stepSearchMatch(-1)}
              >
                <ChevronUp size={13} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="下一条匹配 (Enter)"
                aria-label="下一条匹配"
                disabled={searchMatches.length === 0}
                onClick={() => stepSearchMatch(1)}
              >
                <ChevronDown size={13} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="关闭搜索 (Esc)"
                aria-label="关闭会话搜索"
                onClick={closeSearch}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        {/* On-demand Tags Bar */}
        {tagsOpen && (
          <div className="chat-sub-popover">
            <span style={{ color: 'var(--text-2)' }}>会话标签：</span>
            {stripInternalSessionTags(activeSession.tags).map((tag) => (
              <span key={tag} className="badge" title={formatSessionTagTooltip(tag)}>
                #{tag}
                <button
                  type="button"
                  className="ghost"
                  style={{ padding: '0 2px', fontSize: 10 }}
                  onClick={() => void handleRemoveTag(tag)}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
            {RECOMMENDED_SESSION_TAGS.filter((p) => !activeSession.tags.includes(p.id)).map(
              (preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="tag-pill"
                  disabled={tagSubmitting}
                  title={formatSessionTagTooltip(preset.id)}
                  onClick={() => void handleTogglePresetTag(preset.id)}
                >
                  +{preset.id}
                </button>
              )
            )}
            <input
              placeholder="自定义标签回车添加..."
              value={tagDraft}
              disabled={tagSubmitting}
              autoFocus
              onChange={(e) => setTagDraft(e.target.value)}
              onCompositionStart={() => {
                tagComposingRef.current = true
              }}
              onCompositionEnd={() => {
                tagComposingRef.current = false
              }}
              onKeyDown={(e) => {
                if (tagComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return
                }
                if (e.key === 'Enter' && tagDraft.trim()) {
                  e.preventDefault()
                  void handleAddTag()
                }
              }}
              style={{ width: 140, height: 26, padding: '2px 8px', fontSize: 11.5 }}
            />
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              style={{ marginLeft: 'auto' }}
              aria-label="关闭标签栏"
              onClick={() => setTagsOpen(false)}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* On-demand Markdown Export Options Popover */}
        {exportOpen && (
          <div className="chat-sub-popover">
            <span style={{ color: 'var(--text-2)', fontWeight: 600 }}>导出 GFM Markdown：</span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input
                type="checkbox"
                checked={exportOpts.includeUsageHeader}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeUsageHeader: e.target.checked }))
                }
              />
              Token 头
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input
                type="checkbox"
                checked={exportOpts.includeToolCalls}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeToolCalls: e.target.checked }))
                }
              />
              工具块
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input
                type="checkbox"
                checked={exportOpts.includeThinking}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeThinking: e.target.checked }))
                }
              />
              思考过程
            </label>
            {(isSending || Boolean(streaming)) && (
              <span className="chat-export-stream-hint" role="status">
                <AlertTriangle size={11} style={{ flexShrink: 0 }} />
                <span>流式输出中，本次仅含已落盘消息</span>
              </span>
            )}
            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                disabled={messages.length === 0}
                onClick={() => void handleExport(false)}
              >
                <Copy size={12} />
                复制
              </button>
              <button
                type="button"
                className="primary"
                disabled={messages.length === 0 || !caps.canSaveExportToHostDisk}
                title={
                  messages.length === 0
                    ? '暂无可导出的已落盘消息'
                    : caps.canSaveExportToHostDisk
                      ? '保存到本地磁盘'
                      : caps.saveExportToHostDiskReason ?? undefined
                }
                onClick={() => void handleExport(true)}
              >
                <Download size={12} />
                保存 .md
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="关闭导出选项"
                onClick={() => setExportOpen(false)}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Main Chat Column + Docked Side Chat Drawer */}
      <div className="chat-pane-layout">
        <div className="chat-pane-main" ref={chatMainRef}>
          {/* Session Lineage Bar (Parent <-> Child Bidirectional Jump + Handoff Preview) */}
          {lineage && (() => {
            const visibleChildren = lineage.children.filter(
              (child) => !hiddenSideChatSessionIds.has(child.id)
            )
            if (!lineage.parent && visibleChildren.length === 0 && !lineage.handoffFileName) {
              return null
            }
            const isForkHandoff = Boolean(lineage.handoffFileName?.startsWith('fork-'))
            return (
              <div className="lineage-bar">
                {lineage.parent && (
                  <button
                    type="button"
                    className="lineage-chip"
                    title={`跳回源会话：${lineage.parent.title}`}
                    onClick={() => void selectSession(lineage.parent!.id)}
                  >
                    <ChevronRight size={12} />
                    <span>{isForkHandoff ? '分叉自' : '续接自'}</span>
                    <span className={`badge ${lineage.parent.engine}`}>
                      {lineage.parent.engine === 'agy' ? 'AGY' : 'CDX'}
                    </span>
                    <span className="ellipsis" style={{ maxWidth: 160 }}>
                      {lineage.parent.title}
                    </span>
                  </button>
                )}

                {lineage.handoffFileName && (
                  <button
                    type="button"
                    className="lineage-chip"
                    title={`${isForkHandoff ? '查看分支上下文' : '查看跨引擎交接包'}：${lineage.handoffFileName}`}
                    onClick={() => void openHandoffDrawer(activeSession.id, lineage.handoffFileName!)}
                  >
                    <FileText size={12} />
                    <span>{isForkHandoff ? '查看分支上下文' : '查看交接包'}</span>
                  </button>
                )}

                {lineage.handoffFileName && !messages.some((m) => m.role === 'user') && (
                  <span
                    className="badge"
                    style={{ background: 'var(--tone-info-bg)', color: 'var(--tone-info-text)' }}
                  >
                    首轮发送自动注入交接上下文
                  </span>
                )}

                {visibleChildren.length > 0 && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 11, color: 'var(--text-2)' }}>子会话：</span>
                    {visibleChildren.map((child) => (
                      <button
                        key={child.id}
                        type="button"
                        className="lineage-chip"
                        title={`跳转到子会话：${child.title}`}
                        onClick={() => void selectSession(child.id)}
                      >
                        <span className={`badge ${child.engine}`}>
                          {child.engine === 'agy' ? 'AGY' : 'CDX'}
                        </span>
                        <span className="ellipsis" style={{ maxWidth: 150 }}>
                          {child.title}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          })()}

      {chatNotice && (
        <div
          className={`chat-notice-banner tone-${chatNotice.tone}`}
          role={chatNotice.tone === 'error' ? 'alert' : 'status'}
        >
          {chatNotice.tone === 'error' ? (
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
          ) : (
            <CheckCircle2 size={13} style={{ flexShrink: 0 }} />
          )}
          <span className="chat-notice-text">{chatNotice.message}</span>
          <button
            type="button"
            className="icon-btn icon-btn-sm chat-notice-close"
            title="关闭提示"
            aria-label="关闭提示"
            onClick={clearChatNotice}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Pending Approvals Banner */}
      {approvals.length > 0 && (
        <div className="approval-banner">
          {approvals.length > 1 && (
            <div className="approval-queue-header" role="status">
              <span className="approval-queue-count">
                <ShieldAlert size={13} style={{ flexShrink: 0 }} />
                <strong>共 {approvals.length} 项待审批</strong>
                <span className="approval-queue-hint">请逐项核对放行，或一键安全拒绝全部</span>
              </span>
              <button
                type="button"
                className="danger approval-deny-all-btn"
                disabled={denyingAllApprovals}
                onClick={() => void handleDenyAllApprovals()}
              >
                {denyingAllApprovals && <Loader2 size={12} className="spin" />}
                <span>{denyingAllApprovals ? '拒绝中…' : '全部拒绝'}</span>
              </button>
            </div>
          )}
          {approvals.map((req) => (
            <ApprovalRowCard
              key={req.requestId}
              req={req}
              sessionId={activeSession.id}
              projectId={activeProject?.id ?? activeSession.projectId}
              projectRootPath={activeProject?.rootPath ?? null}
              isPayloadOpen={Boolean(expandedApprovalIds[req.requestId])}
              pendingDecision={respondingApprovalIds[req.requestId] ?? null}
              whitelistingScope={whitelistingApprovalIds[req.requestId] ?? null}
              canQuickWhitelist={
                !caps.isRemote &&
                caps.canModifyHostSettings &&
                activeSession.mode !== 'read-only'
              }
              disableActions={denyingAllApprovals}
              onTogglePayload={handleToggleApprovalPayload}
              onRespond={handleRespondApproval}
              onQuickWhitelist={handleQuickWhitelistApproval}
            />
          ))}
        </div>
      )}

      {/* Virtualized Conversation Stream */}
      <div className="chat-scroll-wrap">
        <div
          className={`scroll-area chat-messages${turnOutlineItems.length > 0 ? ' has-turn-rail' : ''}`}
          ref={scrollRef}
          onWheel={(e) => {
            jumpBottomLockUntilRef.current = 0
            if (e.deltaY < 0) {
              cancelTwoStageBottom()
              isNearBottomRef.current = false
            }
          }}
          onTouchStart={() => {
            jumpBottomLockUntilRef.current = 0
            if (twoStageBottomActiveRef.current) {
              cancelTwoStageBottom()
            }
          }}
          onScroll={() => {
            if (selectionToolbar) {
              setSelectionToolbar(null)
            }
            const el = scrollRef.current
            if (el) {
              const prevTop = lastScrollTopRef.current
              const curTop = el.scrollTop
              const nearBottom = el.scrollHeight - curTop - el.clientHeight <= 80

              if (programmaticScrollRef.current || twoStageBottomActiveRef.current) {
                // Only yield bottom lock if user explicitly dragged scrollbar upward during bottom chase
                if (twoStageBottomActiveRef.current && curTop < prevTop - 24 && !nearBottom) {
                  cancelTwoStageBottom()
                  isNearBottomRef.current = false
                }
              } else {
                const scrolledUp = curTop < prevTop - 1
                const scrolledDown = curTop > prevTop + 1
                const jumpLocked = Date.now() < jumpBottomLockUntilRef.current
                if (nearBottom) {
                  if (!jumpLocked && (scrolledDown || isNearBottomRef.current)) {
                    isNearBottomRef.current = true
                  }
                } else if (scrolledUp) {
                  isNearBottomRef.current = false
                }
                setShowScrollBottom(
                  shouldShowScrollToBottom({
                    scrollHeight: el.scrollHeight,
                    scrollTop: curTop,
                    clientHeight: el.clientHeight
                  })
                )
                captureScrollAnchor(activeSessionId)
                scheduleSyncActiveOutlineTurn()
              }
              lastScrollTopRef.current = curTop
            }
            onVirtualScroll()
          }}
          onMouseDown={(e) => {
            if (e.button === 0) {
              isPointerSelectingRef.current = true
              setSelectionToolbar(null)
            }
          }}
          onMouseUp={() => {
            isPointerSelectingRef.current = false
            window.requestAnimationFrame(() => {
              syncSelectionToolbar()
            })
          }}
          onKeyUp={() => {
            syncSelectionToolbar()
          }}
          onClick={handleMarkdownClick}
          onDragStart={handleChatDragStart}
          onCopy={handleChatCopy}
          onContextMenu={(e) => void handleMarkdownContextMenu(e)}
        >
          {messages.length === 0 && !hasLiveTail ? (
            <div className="chat-empty-scroll">
              <div className="chat-empty-state" style={{ paddingTop: 40 }}>
                <div className="chat-empty-hero">
                  <div className="chat-empty-icon">
                    <Bot size={22} strokeWidth={1.8} />
                  </div>
                  <h2>{activeSession.engine === 'agy' ? 'Antigravity 已就绪' : 'Codex 已就绪'}</h2>
                  <p>
                    {activeProject ? `当前工作区：${activeProject.name}` : '准备就绪'} · 输入 <code>@</code>{' '}
                    可模糊引用文件，输入 <code>/</code> 可调用快捷命令。
                  </p>
                </div>
                <div className="starter-grid">
                  {STARTER_PROMPTS.map((item) => {
                    const Icon = item.icon
                    return (
                      <button
                        key={item.title}
                        type="button"
                        className="starter-card"
                        onClick={() => {
                          void applyPromptWithDraftConfirm(item.prompt)
                        }}
                      >
                        <span className="starter-card-title">
                          <Icon size={13} style={{ color: 'var(--tone-info-text)' }} />
                          {item.title}
                        </span>
                        <span className="starter-card-desc">{item.desc}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          ) : (
            <div className="chat-column">
              {messages.length > 0 && (
                <div
                  className="chat-virtual-list"
                  style={{
                    paddingTop: messageRange.paddingTop,
                    paddingBottom: virtualPaddingBottom
                  }}
                >
                  {visibleMessages.map((msg, localIdx) => {
                    const absoluteIdx = messageRange.startIndex + localIdx
                    const isEditResendTarget =
                      activeEditResendStats !== null &&
                      absoluteIdx === activeEditResendStats.targetIndex
                    const isPendingTruncate =
                      activeEditResendStats !== null &&
                      absoluteIdx > activeEditResendStats.targetIndex
                    const canRetryThisAssistant =
                      !isSending &&
                      !streaming &&
                      !isResuming &&
                      !isCompacting &&
                      !restartingStalled &&
                      latestAssistantRetryTarget?.assistantMessage?.id === msg.id
                    return (
                    <div key={msg.id} data-msg-id={msg.id} ref={measureMessageEl(msg.id)}>
                      <ChatMessageCard
                        msg={msg}
                        engine={activeSession.engine}
                        foldPreference={foldStateByMsgId[msg.id]}
                        globalProcessCollapsed={globalProcessCollapsed}
                        defaultExpandThinking={defaultExpandThinking}
                        defaultExpandTools={defaultExpandTools}
                        searchForceExpand={
                          activeSearchExpand?.messageId === msg.id ? activeSearchExpand : null
                        }
                        isTrailingErrorTurn={
                          msg.id === lastAssistantMessageId && Boolean(visibleErrorText)
                        }
                        externalErrorMessage={
                          msg.id === lastAssistantMessageId ? visibleErrorText : null
                        }
                        externalErrorCode={
                          msg.id === lastAssistantMessageId ? recoverableError?.code ?? null : null
                        }
                        onToggleFold={handleToggleMessageFold}
                        onToggleTurnProcessFold={handleToggleTurnProcessFold}
                        expandedCodeBlocks={expandedCodeBlocksByMsg[msg.id]}
                        isSearchMatch={searchMatchIdSet.has(msg.id)}
                        isSearchActive={activeSearchMatch?.messageId === msg.id}
                        isSearchPulsing={searchPulse?.messageId === msg.id}
                        activeSearchQuery={searchOpen ? searchQuery : null}
                        isForking={forkingMessageId === msg.id}
                        forkDisabled={forkingMessageId !== null}
                        isEditResendTarget={isEditResendTarget}
                        isPendingTruncate={isPendingTruncate}
                        isActiveQuestionMessage={activePendingQuestions?.messageId === msg.id}
                        onExpandQuestionDock={handleExpandQuestionDock}
                        onReusePrompt={handleReusePrompt}
                        onRetryTurn={
                          canRetryThisAssistant
                            ? () => void handleRetryLastUserMessage({ target: latestAssistantRetryTarget })
                            : undefined
                        }
                        retryDisabled={retryingLastPrompt || isResuming || isSending}
                        isRetrying={retryingLastPrompt && canRetryThisAssistant}
                        onForkFromMessage={handleForkFromMessage}
                        onSetFeedback={handleSetMessageFeedback}
                        onOpenWorkspacePath={handleOpenToolWorkspacePath}
                        onInspectSubagent={handleInspectSubagent}
                        onInspectBackgroundTask={handleInspectBackgroundTask}
                        visibleBackgroundTaskCallIds={visibleBackgroundTaskCallIds}
                        focusedToolCall={focusedToolCall}
                        onOpenAttachmentLightbox={handleOpenAttachmentLightbox}
                      />
                    </div>
                    )
                  })}
                </div>
              )}

              {hasLiveTail && (
                <div className="chat-live-tail" ref={liveTailRef}>
                  {/* Live Streaming Turn */}
                  {streaming && (
                    <div className="msg-row assistant">
                      <div className="msg-article-assistant streaming">
                        <div className="msg-header">
                          <div className="msg-header-left">
                            <span className={`msg-avatar ${activeSession.engine}`}>
                              <Loader2 size={12} className="spin" />
                            </span>
                            <strong style={{ color: 'var(--text-0)', fontSize: 12 }}>
                              {activeSession.engine === 'agy' ? 'Antigravity' : 'Codex'}
                            </strong>
                            <span style={{ color: 'var(--tone-info-text)' }}>
                              {resolveStreamingPhaseLabel(streaming)}
                            </span>
                            <TurnElapsedBadge
                              startedAt={turnStartedAt}
                              sessionKey={activeSessionId}
                            />
                          </div>
                        </div>

                        {streaming.warnings.length > 0 && (
                          <div className="msg-warnings-box">
                            {streaming.warnings.map((w, i) => (
                              <div key={i} className="msg-warning-item">
                                <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                                <span>{w}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        {streaming.thinking && (
                          <ThinkingFold
                            thinking={streaming.thinking}
                            isActivelyThinking={isActivelyThinking}
                            open={streamThinkingOpen}
                            onToggle={toggleStreamThinking}
                          />
                        )}

                        {streaming.toolCalls.length > 0 && (
                          <ToolCallsFold
                            toolCalls={streaming.toolCalls}
                            isStreaming
                            open={streamToolsOpen}
                            onToggle={toggleStreamTools}
                            onOpenWorkspacePath={handleOpenToolWorkspacePath}
                            onInspectSubagent={handleInspectSubagent}
                            onInspectBackgroundTask={handleInspectBackgroundTask}
                            visibleBackgroundTaskCallIds={visibleBackgroundTaskCallIds}
                            focusedToolCall={focusedToolCall}
                          />
                        )}

                        {streaming.steps.length > 0 && (
                          <AgentStepsCard
                            steps={streaming.steps}
                            explanation={streaming.stepsExplanation}
                            isStreaming
                          />
                        )}

                        {streamingRenderedHtml.length > 0 && (
                          <div
                            className="md-body"
                            data-code-scope-id={streamCodeScopeId ?? undefined}
                            dangerouslySetInnerHTML={{
                              __html: streamingRenderedHtml
                            }}
                          />
                        )}
                      </div>
                    </div>
                  )}

                  {/* Pending Turn Indicator before first turn.started event */}
                  {!streaming && isSending && (
                    <div className="msg-row assistant">
                      <div className="msg-article-assistant streaming">
                        <div className="msg-header">
                          <div className="msg-header-left">
                            <span className={`msg-avatar ${activeSession.engine}`}>
                              <Loader2 size={12} className="spin" />
                            </span>
                            <strong style={{ color: 'var(--text-0)', fontSize: 12 }}>
                              {activeSession.engine === 'agy' ? 'Antigravity' : 'Codex'}
                            </strong>
                            <span style={{ color: 'var(--tone-info-text)' }}>正在启动…</span>
                            <TurnElapsedBadge
                              startedAt={turnStartedAt}
                              sessionKey={activeSessionId}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Inline Antigravity-style Watchdog Stall Card (P7.3) */}
                  {showWatchdogBanner && activeStall && (() => {
                    const runningToolCount = Math.max(
                      activeStall.activeToolCount ?? 0,
                      streaming?.toolCalls.filter((t) => t.status === 'running').length ?? 0
                    )
                    const isToolRunningStall = runningToolCount > 0
                    return (
                    <div className="chat-watchdog-banner" role="status">
                      <div className="chat-watchdog-main">
                        <span className="chat-watchdog-title">
                          <Clock size={13} style={{ flexShrink: 0 }} />
                          <strong>{isToolRunningStall ? '后台工具执行耗时较长' : '疑似响应假死'}</strong>
                          <TurnElapsedBadge
                            startedAt={activeStall.stalledSince}
                            sessionKey={activeSessionId ? `stall:${activeSessionId}` : null}
                          />
                        </span>
                        <span className="chat-watchdog-desc">
                          {isToolRunningStall
                            ? activeStall.lastActivityLabel
                              ? `当前「${activeStall.lastActivityLabel}」长时间无新输出（非阻塞提示，编译/打包等长命令可能仍在后台执行）`
                              : `当前有 ${runningToolCount} 个工具长时间无新输出（非阻塞提示，编译/打包等长命令可能仍在后台执行）`
                            : activeStall.lastActivityLabel
                              ? `最后活动「${activeStall.lastActivityLabel}」后长时间无新流式心跳（非阻塞提示，底层可能仍在重试或等待响应）`
                              : '长时间未收到新的流式输出、思考或工具心跳（非阻塞提示，底层可能仍在重试或等待响应）'}
                        </span>
                      </div>
                      <div className="chat-watchdog-actions">
                        <button
                          type="button"
                          className="ghost chat-watchdog-btn"
                          disabled={restartingStalled}
                          title="继续等待并重置看门狗静默计时"
                          onClick={() => void handleDismissWatchdogStall()}
                        >
                          继续等待
                        </button>
                        <button
                          type="button"
                          className="danger chat-watchdog-btn"
                          disabled={restartingStalled}
                          title="发送协议取消中断当前卡死回合（追问队列将自动暂停）"
                          onClick={() => void handleAbortTurn()}
                        >
                          <Square size={11} fill="currentColor" />
                          <span>强制中止</span>
                        </button>
                        <button
                          type="button"
                          className="danger chat-watchdog-btn"
                          disabled={restartingStalled}
                          title="软取消失效时直接强杀底层 CLI 进程树并清理运行锁（二次确认）"
                          onClick={() => void handleForceStopSession()}
                        >
                          <span>强杀进程</span>
                        </button>
                        <button
                          type="button"
                          className="ghost chat-watchdog-btn"
                          disabled={restartingStalled || isResuming}
                          title="中止当前回合并重启底层 CLI 按原会话 ID 一键恢复 (Resume)"
                          onClick={() => void handleAbortAndResumeFromWatchdog()}
                        >
                          {restartingStalledMode === 'resume' || isResuming ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <RotateCcw size={12} />
                          )}
                          <span>
                            {restartingStalledMode === 'resume' || isResuming
                              ? '恢复中…'
                              : '中止并恢复'}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="primary chat-watchdog-btn"
                          disabled={restartingStalled || isResuming || retryingLastPrompt}
                          title="中止当前回合、重启底层 CLI 并一键重发当前消息"
                          onClick={() => void handleAbortAndRetryFromWatchdog()}
                        >
                          {restartingStalledMode === 'retry' ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <RotateCcw size={12} />
                          )}
                          <span>
                            {restartingStalledMode === 'retry' ? '重试中…' : '中止并重试'}
                          </span>
                        </button>
                      </div>
                    </div>
                    )
                  })()}

                  {/* Recoverable Crash / Error Card */}
                  {visibleErrorText && (
                    <div className="chat-error-card" role="alert">
                      <div className="chat-error-main">
                        <div className="chat-error-header">
                          <span className="badge chat-error-kind-badge">
                            <AlertTriangle size={11} />
                            {errorKindLabel}
                          </span>
                          {canResumeSession && (
                            <span className="chat-error-subhint">
                              可保留历史上下文一键续接
                            </span>
                          )}
                        </div>
                        <div className="chat-error-message">{visibleErrorText}</div>
                      </div>

                      <div className="chat-error-actions">
                        {canResumeSession && errorRetryTarget ? (
                          <>
                            <button
                              type="button"
                              className="ghost chat-watchdog-btn"
                              disabled={isResuming || isSending || retryingLastPrompt}
                              title="仅重启底层 CLI 进程并按原会话 ID 续接"
                              onClick={() => void handleResumeSession()}
                            >
                              {isResuming && !retryingLastPrompt ? (
                                <Loader2 size={12} className="spin" />
                              ) : (
                                <RotateCcw size={12} />
                              )}
                              <span>{isResuming && !retryingLastPrompt ? '恢复中…' : '仅恢复'}</span>
                            </button>
                            <button
                              type="button"
                              className="primary chat-watchdog-btn"
                              disabled={isResuming || isSending || retryingLastPrompt}
                              title="重启底层 CLI 并一键重发上一条消息"
                              onClick={() =>
                                void handleRetryLastUserMessage({
                                  resumeFirst: true,
                                  target: errorRetryTarget
                                })
                              }
                            >
                              {retryingLastPrompt ? (
                                <Loader2 size={12} className="spin" />
                              ) : (
                                <RotateCcw size={12} />
                              )}
                              <span>{retryingLastPrompt ? '重试中…' : '恢复并重试'}</span>
                            </button>
                          </>
                        ) : canResumeSession ? (
                          <button
                            type="button"
                            className="primary chat-watchdog-btn"
                            disabled={isResuming || isSending}
                            title="重启底层 CLI 进程并按原 externalSessionId 续接当前会话"
                            onClick={() => void handleResumeSession()}
                          >
                            {isResuming ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <RotateCcw size={12} />
                            )}
                            <span>{isResuming ? '恢复中…' : '恢复会话 (Resume)'}</span>
                          </button>
                        ) : (
                          <>
                            {errorRetryTarget && (
                              <button
                                type="button"
                                className="primary chat-watchdog-btn"
                                disabled={isSending || retryingLastPrompt}
                                title="一键重发上一条消息"
                                onClick={() =>
                                  void handleRetryLastUserMessage({ target: errorRetryTarget })
                                }
                              >
                                {retryingLastPrompt ? (
                                  <Loader2 size={12} className="spin" />
                                ) : (
                                  <RotateCcw size={12} />
                                )}
                                <span>{retryingLastPrompt ? '重试中…' : '重试'}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm chat-error-dismiss"
                              title="关闭错误提示"
                              aria-label="关闭错误提示"
                              onClick={() => setDismissedErrorKey(currentErrorKey)}
                            >
                              <X size={13} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Inline Antigravity-style Unanswered / Failed Turn Retry Card */}
                  {showUnansweredRetryCard && trailingRetryContext && (
                    <div className="chat-unanswered-card" role="status">
                      <div className="chat-unanswered-main">
                        <span className="chat-unanswered-title">
                          <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                          <strong>
                            {trailingRetryContext.reason === 'inline-error'
                              ? '本回合因网络或服务异常中断'
                              : trailingRetryContext.reason === 'aborted'
                                ? '上一轮回复已中止'
                                : trailingRetryContext.reason === 'empty-assistant'
                                  ? '上一轮回复未生成正文'
                                  : '上一条消息尚未收到回复'}
                          </strong>
                        </span>
                        <span className="chat-unanswered-desc">
                          {trailingRetryContext.reason === 'inline-error'
                            ? trailingRetryContext.replaceTrailingInPlace
                              ? '底层返回异常重试提示，可直接一键重试并保留会话上下文。'
                              : '检测到回复末尾出现异常重试提示，可直接一键重试（将保留上方已生成的输出记录）。'
                            : trailingRetryContext.reason === 'aborted'
                              ? trailingRetryContext.replaceTrailingInPlace
                                ? '本回合已被中止，可直接一键重试或编辑后重发。'
                                : '已保留上方部分输出，可直接一键重试或编辑后重发。'
                              : trailingRetryContext.reason === 'empty-assistant'
                                ? '底层引擎未返回有效正文，可直接一键重试并保留上下文。'
                                : '可能因回合中止、网络或代理中断导致，可直接一键重发并保留上下文。'}
                        </span>
                      </div>
                      <div className="chat-watchdog-actions">
                        <button
                          type="button"
                          className="ghost chat-watchdog-btn"
                          disabled={retryingLastPrompt || isResuming}
                          title="将上一条消息与附件回填到输入框修改后重发"
                          onClick={() => handleReusePrompt(trailingRetryContext.userMessage)}
                        >
                          编辑重发
                        </button>
                        {activeSession.externalSessionId && (
                          <button
                            type="button"
                            className="ghost chat-watchdog-btn"
                            disabled={retryingLastPrompt || isResuming}
                            title="先重启底层 CLI 连接，再重发上一条消息（适合网络/代理刚恢复时）"
                            onClick={() =>
                              void handleRetryLastUserMessage({
                                resumeFirst: true,
                                target: trailingRetryContext
                              })
                            }
                          >
                            {retryingLastPrompt && isResuming ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <RotateCcw size={12} />
                            )}
                            <span>重启并重试</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="primary chat-watchdog-btn"
                          disabled={retryingLastPrompt || isResuming}
                          title={
                            trailingRetryContext.replaceTrailingInPlace
                              ? '原位一键重发上一条消息'
                              : '重新发送上一条消息（保留上方已有记录）'
                          }
                          onClick={() =>
                            void handleRetryLastUserMessage({ target: trailingRetryContext })
                          }
                        >
                          {retryingLastPrompt ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <RotateCcw size={12} />
                          )}
                          <span>{retryingLastPrompt ? '重试中…' : '重试'}</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm chat-unanswered-dismiss"
                          title="暂时隐藏此提示"
                          aria-label="暂时隐藏此提示"
                          onClick={() => setDismissedUnansweredKey(currentUnansweredKey)}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {bottomSpacerHeight > 0 && (
                <div
                  className="chat-bottom-spacer"
                  style={{ height: bottomSpacerHeight }}
                  aria-hidden="true"
                />
              )}
            </div>
          )}
        </div>

        {turnOutlineItems.length > 0 && (
          <TurnMinimapRail
            items={turnOutlineItems}
            activeMessageId={activeOutlineMessageId}
            isStreamingLastTurn={Boolean(streaming || isSending)}
            streamingReplyPreview={streamingReplyPreview}
            onSelect={handleSelectOutlineTurn}
          />
        )}

        {showScrollBottom && (
          <button
            type="button"
            className="scroll-to-bottom-btn"
            title="滚动到最新消息"
            onClick={scrollToBottom}
          >
            <ArrowDown size={15} />
          </button>
        )}
      </div>

      {/* Session Pending Changes Review Strip (Antigravity-style summary bar + one-click Review) */}
      {activeProject && pendingDiffsSummary.fileCount > 0 && pendingDiffsSummary.firstRelPath && (
        <div className="session-changes-dock" aria-label="当前会话待审阅变更">
          <div className={`session-changes-strip${sessionChangesExpanded ? ' is-expanded' : ''}`}>
            {sessionChangesExpanded && (
              <div className="session-changes-list" role="list">
                {pendingDiffsSummary.files.map((item) => {
                  const { baseName, dirPath } = splitRelPathForDisplay(item.relPath)
                  const fileMeta = resolveMarkdownFileLinkMeta(item.relPath)
                  const statusBadge =
                    item.status === 'added' ? 'A' : item.status === 'deleted' ? 'D' : 'M'
                  const isOpening = openingReviewPath === item.relPath
                  return (
                    <button
                      key={item.relPath}
                      type="button"
                      role="listitem"
                      className="session-changes-file-row"
                      disabled={isOpening}
                      title={`点击审阅 ${item.relPath}${item.externalConflict ? '（检测到外部修改冲突）' : ''}`}
                      onClick={() => void handleOpenReviewFile(item.relPath)}
                    >
                      <span className={`session-changes-status is-${item.status}`}>
                        {statusBadge}
                      </span>
                      {fileMeta && (
                        <span
                          className={`session-changes-file-icon md-file-kind-${fileMeta.kind}`}
                          aria-hidden="true"
                          dangerouslySetInnerHTML={{ __html: fileMeta.iconHtml }}
                        />
                      )}
                      <span className="session-changes-file-name">{baseName}</span>
                      {dirPath && (
                        <span className="session-changes-file-dir ellipsis">{dirPath}</span>
                      )}
                      {item.externalConflict && (
                        <span
                          className="session-changes-conflict-pill"
                          title="磁盘存在外部手改，审阅回撤前请核对"
                        >
                          冲突
                        </span>
                      )}
                      <span className="session-changes-file-stats">
                        {item.statsSkipped ? (
                          <span className="session-changes-stat-muted">大文件</span>
                        ) : !item.hasBaseline ? (
                          <span
                            className="session-changes-stat-muted"
                            title="并发修改或缺少会话基线，仅只读审阅"
                          >
                            只读
                          </span>
                        ) : (
                          <>
                            {item.addedLineCount > 0 && (
                              <span className="session-changes-stat-add">
                                +{item.addedLineCount}
                              </span>
                            )}
                            {item.removedLineCount > 0 && (
                              <span className="session-changes-stat-del">
                                -{item.removedLineCount}
                              </span>
                            )}
                            {item.addedLineCount === 0 && item.removedLineCount === 0 && (
                              <span className="session-changes-stat-muted">0</span>
                            )}
                          </>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}

            <div className="session-changes-bar">
              <button
                type="button"
                className="session-changes-summary-btn"
                aria-expanded={sessionChangesExpanded}
                title={
                  sessionChangesExpanded
                    ? '收起当前会话变更文件列表'
                    : '展开查看当前会话待审阅变更文件'
                }
                onClick={() => setSessionChangesExpanded((v) => !v)}
              >
                <span className="session-changes-count">
                  {pendingDiffsSummary.fileCount} 个文件变更
                </span>
                {(pendingDiffsSummary.totalAdded > 0 || pendingDiffsSummary.totalRemoved > 0) && (
                  <span className="session-changes-totals">
                    <span className="session-changes-stat-add">
                      +{pendingDiffsSummary.totalAdded}
                    </span>
                    <span className="session-changes-stat-del">
                      -{pendingDiffsSummary.totalRemoved}
                    </span>
                  </span>
                )}
                {pendingDiffsSummary.conflictCount > 0 && (
                  <span
                    className="session-changes-conflict-pill"
                    title={`有 ${pendingDiffsSummary.conflictCount} 个文件检测到外部修改冲突`}
                  >
                    {pendingDiffsSummary.conflictCount} 冲突
                  </span>
                )}
                {pendingDiffsSummary.hasSkippedStats && (
                  <span
                    className="session-changes-stat-muted"
                    title="包含大文件，行统计已略过"
                  >
                    含大文件
                  </span>
                )}
                <ChevronRight
                  size={13}
                  className={`session-changes-chevron${sessionChangesExpanded ? ' is-open' : ''}`}
                />
              </button>

              <div className="session-changes-actions">
                {canShowDetachedWindowAction({
                  isLocalElectron,
                  isRemote: caps.isRemote,
                  isDetachedWorkbench: false,
                  hasProject: Boolean(activeProject)
                }) && (
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm session-changes-popout-btn"
                    title="在独立审阅窗打开当前会话变更（双屏并行审阅）"
                    aria-label="在独立审阅窗打开变更"
                    onClick={handlePopoutReviewWindow}
                  >
                    <ExternalLink size={12} />
                  </button>
                )}
                <button
                  type="button"
                  className="session-changes-review-btn"
                  disabled={openingReviewPath !== null}
                  title="在右侧工作台打开全文内联 Diff 审阅（支持上下文件切换与逐块接受/回撤）"
                  onClick={() => {
                    if (pendingDiffsSummary.firstRelPath) {
                      void handleOpenReviewFile(pendingDiffsSummary.firstRelPath)
                    }
                  }}
                >
                  {openingReviewPath !== null ? (
                    <Loader2 size={13} className="spin" />
                  ) : (
                    <FileDiff size={13} />
                  )}
                  <span>Review</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Interactive Ask-Question Dock anchored directly above Composer (Antigravity / Codex requestUserInput) */}
      {activeStreamingQuestionRequest ? (
        <AgentQuestionDock
          messageId={`req:${activeStreamingQuestionRequest.requestId}`}
          questions={activeStreamingQuestionRequest.questions}
          disabled={false}
          collapsed={questionDockCollapsed}
          onCollapsedChange={setQuestionDockCollapsed}
          onSubmitAnswers={handleSubmitQuestionAnswers}
          onSubmitStructuredAnswers={handleSubmitStreamingQuestionAnswers}
        />
      ) : (
        activePendingQuestions && (
          <AgentQuestionDock
            messageId={activePendingQuestions.messageId}
            questions={activePendingQuestions.questions}
            disabled={isSending}
            collapsed={questionDockCollapsed}
            onCollapsedChange={setQuestionDockCollapsed}
            onSubmitAnswers={handleSubmitQuestionAnswers}
            onFocusComposer={handleFocusComposerFromQuestion}
          />
        )
      )}

      {/* Cursor / Codex / Antigravity Grade Floating Composer */}
      <PromptComposer
        session={activeSession}
        projectId={activeProject?.id ?? null}
        project={activeProject}
        vcsBranch={activeProjectVcsBranch}
        vcsDirtyCount={activeProjectVcsDirtyCount}
        hostContext={composerHostContext}
        hasConversation={hasConversation}
        tokenSpeedSource={composerTokenSpeedSource}
        rateLimit={activeRateLimit}
        onOpenRemoteHost={isLocalElectron ? openRemoteConnectView : undefined}
        onCopyProjectPath={activeProject ? handleCopyActiveProjectPath : undefined}
        onOpenVcsPanel={
          activeProject && activeProject.vcsType !== 'none'
            ? handleOpenActiveProjectVcs
            : undefined
        }
        value={promptText}
        onChange={setPromptText}
        attachments={attachments}
        previewUrls={previewUrls}
        stagingCount={stagingCount}
        onStageFiles={(files) => stageImageFiles(files, activeSession.id)}
        onRemoveAttachment={(id) => removeAttachment(id, activeSession.id)}
        onPaste={handlePaste}
        quotes={activeQuotes}
        onRemoveQuote={handleRemoveMainQuote}
        onClearQuotes={handleClearMainQuotes}
        diffReviewCommentCount={activeProjectReviewComments.length}
        onInsertDiffReviewComments={handleInsertProjectDiffReviewComments}
        onSendDiffReviewComments={handleSendProjectDiffReviewComments}
        history={history}
        models={availableModels}
        modelsLoading={activeEngineModelsLoading}
        onEnsureModelsLoaded={handleEnsureActiveEngineModels}
        onRefreshModels={handleRefreshActiveEngineModels}
        sessionContext={{
          contextUsed,
          contextWindow,
          contextCompactedStale: isContextCompactedStale,
          usageSummary,
          autoCompact: settings?.autoCompact ?? null
        }}
        isSending={isSending}
        isCompacting={isCompacting}
        canExport={messages.length > 0}
        collaborationModeId={activeCollaborationMode.id}
        onCollaborationModeChange={handleCollaborationModeChange}
        pinnedSkill={activeSession.pinnedSkill ?? null}
        onPinnedSkillChange={handlePinnedSkillChange}
        canUseAutoMode={caps.canUseAutoMode}
        autoModeReason={caps.autoModeReason}
        canUseTurboMode={caps.canUseTurboMode}
        turboModeReason={caps.turboModeReason}
        onSend={handleSend}
        onBtwSubmit={() => {
          handleBtwSubmit()
        }}
        onSendAndMoveOn={handleSendAndMoveOn}
        onCompactAndSend={handleCompactAndSend}
        isCompactAndSending={compactAndSendingSessionId === activeSession.id}
        nextActionableLabel={nextActionableLabel}
        onAbort={handleAbortTurn}
        onForceStop={handleForceStopSession}
        supportsSteer={activeSessionSupportsSteer}
        steeringInFlight={steeringInFlight}
        steeringQueueItemId={steeringQueueItemId}
        onSteer={activeSessionSupportsSteer ? handleSteerCurrentTurn : undefined}
        onSteerQueueItem={activeSessionSupportsSteer ? handleSteerQueueItem : undefined}
        onEnqueue={handleEnqueueFollowUp}
        queuedItems={activeQueuedItems}
        queuePaused={activeQueuePaused}
        interruptingQueueItemId={interruptingQueueItemId}
        onUpdateQueueItem={handleUpdateQueueItem}
        onUpdateQueueItemOptions={handleUpdateQueueItemOptions}
        onRemoveQueueItem={handleRemoveQueueItem}
        onMoveQueueItem={handleMoveQueueItem}
        onClearQueue={handleClearQueue}
        onResumeQueue={handleResumeQueue}
        onInterruptAndSendQueueItem={handleInterruptAndSendQueueItem}
        stashedItems={activeStashedItems}
        onStashDraft={handleStashDraft}
        onPopStashItem={handlePopStashItem}
        onRemoveStashItem={handleRemoveStashItem}
        onModeChange={handleModeChange}
        onModelChange={handleModelChange}
        modelPendingNextTurn={activeModelPendingNextTurn}
        serviceTier={activeServiceTier}
        reasoningSummary={activeReasoningSummary}
        onServiceTierChange={activeSession.engine === 'codex' ? handleServiceTierChange : undefined}
        onReasoningSummaryChange={
          activeSession.engine === 'codex' ? handleReasoningSummaryChange : undefined
        }
        canSwitchEngineDirectly={canSwitchEngineDirectly}
        onSwitchEmptyEngine={handleSwitchEmptyEngine}
        onCompactContext={handleTriggerCompact}
        onOpenSwitchEngine={() => setSwitchModalOpen(true)}
        onOpenContextSettings={() => openSettingsTab('context')}
        onOpenGlobalUsage={() => openSettingsTab('usage')}
        onAnalyzeContextInSideChat={handleAnalyzeContextInSideChat}
        onOpenFilePreview={
          activeProject
            ? (relPath) =>
                void openFilePreview(activeProject.id, relPath).catch((err) => {
                  showChatNotice('error', err instanceof Error ? err.message : String(err))
                })
            : undefined
        }
        onSlashCommand={handleSlashCommand}
        focusSignal={focusSignal}
        editResendState={
          activeEditResend && activeEditResendStats
            ? {
                messageId: activeEditResend.messageId,
                followingCount: activeEditResendStats.followingCount,
                totalClearedCount: activeEditResendStats.totalClearedCount,
                previewText: activeEditResend.previewText
              }
            : null
        }
        onCancelEditResend={handleCancelEditResend}
      />

          {/* Floating Chat Text-Selection Action Toolbar (Codex-style) */}
          {selectionToolbar && (
            <ChatSelectionToolbar
              position={selectionToolbar.position}
              copied={selectionCopied}
              onAddToChat={handleToolbarAddToChat}
              onAskInSideChat={handleToolbarAskInSideChat}
              onCopy={handleToolbarCopySelection}
            />
          )}
        </div>

        {/* Docked / Responsive Side Chat Drawer */}
        <SideChatDrawer
          key={activeSession.id}
          mainSession={activeSession}
          mainProject={activeProject}
          mainMessages={messages}
          onAddQuoteToMainChat={handleAddQuoteToMainChat}
          onMarkdownLinkClick={handleMarkdownClick}
          onMarkdownDragStart={handleChatDragStart}
          onMarkdownContextMenu={handleMarkdownContextMenu}
        />

        {/* Compact Toggleable Activity List Popover (Subagents + Background Tasks; clicking opens detail in RightWorkbench) */}
        <SessionActivityPopover
          session={activeSession}
          projectId={activeProject?.id ?? null}
          anchorButtonRef={activityToggleBtnRef}
          spawnCallCount={subagentSpawnCallCount}
        />
      </div>

      {/* Single Unified Handoff Preview Drawer (Session Lineage & Engine Switch) */}
      <HandoffDrawer
        onMarkdownLinkClick={handleHandoffMarkdownClick}
        onMarkdownContextMenu={(e) =>
          void handleMarkdownContextMenu(e, { closeHandoffOnWorkspace: true })
        }
      />

      {/* Bidirectional Engine Switch Modal (P2.2) */}
      <SwitchEngineModal
        open={switchModalOpen}
        session={activeSession}
        targetEngineModels={targetEngineModels}
        onClose={() => setSwitchModalOpen(false)}
        onSwitched={handleEngineSwitched}
        onMarkdownLinkClick={handleMarkdownClick}
        onMarkdownContextMenu={handleMarkdownContextMenu}
      />

      {/* Sent Message Image Attachment Lightbox Preview */}
      {(() => {
        const activeItem = msgLightbox ? msgLightbox.items[msgLightbox.index] ?? null : null
        return (
          <ModalShell
            open={Boolean(activeItem)}
            onClose={() => setMsgLightbox(null)}
            ariaLabel={
              activeItem ? `预览会话图片：${activeItem.att.fileName}` : '预览会话图片'
            }
            cardClassName="composer-lightbox-card"
          >
            {activeItem && msgLightbox && (
              <>
                <div className="panel-header composer-lightbox-header">
                  <div className="composer-lightbox-title-group">
                    <strong className="ellipsis">{activeItem.att.fileName}</strong>
                    {activeItem.att.size > 0 && (
                      <span className="badge">{formatHandoffBytes(activeItem.att.size)}</span>
                    )}
                    {msgLightbox.items.length > 1 && (
                      <span className="badge">
                        {msgLightbox.index + 1} / {msgLightbox.items.length}
                      </span>
                    )}
                  </div>
                  <div className="composer-lightbox-actions">
                    {msgLightbox.items.length > 1 && (
                      <>
                        <button
                          type="button"
                          className="icon-btn"
                          title="上一张 (←)"
                          aria-label="上一张会话图片"
                          onClick={() => stepMsgLightbox(-1)}
                        >
                          <ChevronLeft size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="下一张 (→)"
                          aria-label="下一张会话图片"
                          onClick={() => stepMsgLightbox(1)}
                        >
                          <ChevronRight size={14} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="ghost composer-lightbox-copy-btn"
                      title="复制图片到剪贴板"
                      onClick={() => void handleCopyMsgLightboxImage()}
                    >
                      {msgLightboxCopied ? (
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
                      title="关闭 (Esc)"
                      aria-label="关闭图片预览"
                      onClick={() => setMsgLightbox(null)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
                <div className="composer-lightbox-body">
                  <img
                    src={activeItem.src}
                    alt={activeItem.att.fileName}
                    className="composer-lightbox-img"
                  />
                </div>
              </>
            )}
          </ModalShell>
        )
      })()}
    </section>
  )
}
