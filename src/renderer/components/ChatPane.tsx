import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getEngineBadgeText, getEngineDisplayName } from '../utils/engineLabels'
import '../styles/03-chat-markdown.css'
import '../styles/04-composer-core.css'
import '../styles/05-composer-extensions.css'
import '../styles/09-home-approvals-workflow.css'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronRight,
  Clock,
  ExternalLink,
  FileDiff,
  FileText,
  KeyRound,
  Loader2,
  RotateCcw,
  Square,
  X
} from 'lucide-react'
import { encodeTruthyIdSig } from '@shared/runtimeGuards'
import { canShowDetachedWindowAction } from '@shared/windowParams'
import type { ChatMessage, PendingApproval, SessionLineage } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { useHandoffStore } from '../stores/handoffStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge } from '../transport/ElectronIpcTransport'
import { splitRelPathForDisplay } from '../utils/chatPaneHelpers'
import { resolveStreamingPhaseLabel } from '../utils/chatProcessSummary'
import { isSideChatSession } from '../utils/chatSelectionHelpers'
import { resolveMarkdownFileLinkMeta } from '../utils/safeMarkdown'
import { useSideChatStore } from '../utils/sideChatStore'
import { AgentQuestionDock } from './AgentQuestionDock'
import { AgentStepsCard } from './AgentStepsCard'
import { ChatSelectionToolbar } from './ChatSelectionToolbar'
import { LazyViewFallback } from './LazyViewFallback'
import { PromptComposer } from './PromptComposer'
import { TurnMinimapRail } from './TurnMinimapRail'

import type { HomeStageProps } from './HomeStage'
const LazyHomeStage = lazy(() => import('./HomeStage').then((m) => ({ default: m.HomeStage })))
const HomeStage: React.FC<HomeStageProps> = (props) => (
  <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载首页工作区…" />}><LazyHomeStage {...props} /></Suspense>
)
const HandoffDrawer = lazy(() => import('./HandoffDrawer').then((m) => ({ default: m.HandoffDrawer })))
const SideChatDrawer = lazy(() => import('./SideChatDrawer').then((m) => ({ default: m.SideChatDrawer })))
const SwitchEngineModal = lazy(() => import('./SwitchEngineModal').then((m) => ({ default: m.SwitchEngineModal })))
import { type ApprovalRowCardProps } from './chat/ApprovalRowCard'
import { ChatApprovalBanner } from './chat/ChatApprovalBanner'
import { ChatEmptyState } from './chat/ChatEmptyState'
import { ChatHeaderBar } from './chat/ChatHeaderBar'
import { ChatImageLightbox } from './chat/ChatImageLightbox'
import { TurnElapsedBadge } from './chat/ChatMessageCard'
import { ChatMessageList } from './chat/ChatMessageList'
import { ChatSearchBar } from './chat/ChatSearchBar'
import { ChatSubagentPanel, useChatSubagentActivity } from './chat/ChatSubagentPanel'
import { type MessageLightboxItem } from './chat/MessageAttachmentsGallery'
import { ThinkingFold } from './chat/ThinkingFold'
import { type OpenWorkspacePathHandler } from './chat/ToolCallItemView'
import { ToolCallsFold } from './chat/ToolCallsFold'
import { useChatApprovalFlow } from './chat/useChatApprovalFlow'
import { useChatMessageActions } from './chat/useChatMessageActions'
import { useChatScrollAndVirtualizer } from './chat/useChatScrollAndVirtualizer'
import { useChatShortcuts } from './chat/useChatShortcuts'
import { useChatStreamingRender } from './chat/useChatStreamingRender'
import {
  getWorktreeActionDisabledReason,
  shouldShowWorktreeEntriesForProject
} from '../utils/worktreeHelpers'

export type { MessageLightboxItem }
export type { ApprovalRowCardProps }
export type { OpenWorkspacePathHandler }

interface ChatNoticeState {
  tone: 'success' | 'error'
  message: string
}

const EMPTY_CHAT_MESSAGES: ChatMessage[] = []
const EMPTY_PENDING_APPROVALS: PendingApproval[] = []

export const ChatPane: React.FC = () => {
  const {
    projects,
    sessions,
    activeSessionId,
    selectedProjectId,
    settings,
    workspaceLoading,
    selectSession,
    updateSession,
    openSettingsTab,
    openSettingsSection
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      selectedProjectId: s.selectedProjectId,
      settings: s.settings,
      workspaceLoading: s.loading,
      selectSession: s.selectSession,
      updateSession: s.updateSession,
      openSettingsTab: s.openSettingsTab,
      openSettingsSection: s.openSettingsSection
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
    activeApprovalsFromStore,
    runningSessionSig,
    isSending,
    turnStartedAt,
    lastCompletedSpeed,
    isResuming,
    isCompacting,
    isContextCompactedStale,
    sessionError,
    recoverableError,
    activeStall
  } = useChatStore(
    useShallow((s) => ({
      activeMessagesFromStore: activeSessionId ? s.messagesBySession[activeSessionId] : undefined,
      streaming: activeSessionId ? s.streamingBySession[activeSessionId] : undefined,
      usageSummary: activeSessionId ? s.usageSummaryBySession[activeSessionId] : undefined,
      activeApprovalsFromStore: activeSessionId ? s.approvalsBySession[activeSessionId] : undefined,
      runningSessionSig: encodeTruthyIdSig(s.sendingBySession),
      isSending: activeSessionId ? Boolean(s.sendingBySession[activeSessionId]) : false,
      turnStartedAt: activeSessionId ? s.turnStartedAtBySession[activeSessionId] : undefined,
      lastCompletedSpeed: activeSessionId ? s.lastTurnSpeedBySession[activeSessionId] ?? null : null,
      isResuming: activeSessionId ? Boolean(s.resumingBySession[activeSessionId]) : false,
      isCompacting: activeSessionId ? Boolean(s.compactingBySession[activeSessionId]) : false,
      isContextCompactedStale: activeSessionId
        ? Boolean(s.compactedContextStaleBySession[activeSessionId])
        : false,
      sessionError: activeSessionId ? s.errorBySession[activeSessionId] ?? null : null,
      recoverableError: activeSessionId ? s.recoverableErrorBySession[activeSessionId] ?? null : null,
      activeStall: activeSessionId ? s.stalledBySession[activeSessionId] ?? null : null
    }))
  )

  const { openFilePreview, activeProjectVcsDirtyCount, activeProjectVcsBranch } = useWorkbenchStore(
    useShallow((s) => ({
      openFilePreview: s.openFilePreview,
      activeProjectVcsDirtyCount: activeProjectId
        ? s.byProject[activeProjectId]?.vcsStatus?.length ?? 0
        : 0,
      activeProjectVcsBranch: activeProjectId
        ? s.byProject[activeProjectId]?.vcsBranch ?? null
        : null
    }))
  )

  const caps = useRemoteCapabilities()
  const { remoteProfiles, activeRemoteProfileId, remoteConnectionState, openRemoteConnectView } =
    useRemoteHostStore(
      useShallow((s) => ({
        remoteProfiles: s.profiles,
        activeRemoteProfileId: s.activeProfileId,
        remoteConnectionState: s.connectionState,
        openRemoteConnectView: s.openConnectView
      }))
    )
  const isLocalElectron = hasLocalIpcBridge()
  const openHandoffDrawer = useHandoffStore((s) => s.openHandoffDrawer)
  const isHandoffDrawerOpen = useHandoffStore((s) =>
    Boolean(s.drawerHandoff || s.drawerTarget || s.drawerLoading || s.drawerError)
  )

  const sideChatThread = useSideChatStore((s) =>
    activeSessionId ? s.byMainSession[activeSessionId] : undefined
  )
  const toggleSideChatOpen = useSideChatStore((s) => s.toggleOpen)
  const sideChatOpen = Boolean(sideChatThread?.open)
  const boundSideSessionId = sideChatThread?.sideSessionId ?? null
  const boundSideBaseCount = sideChatThread?.baseMessageCount ?? 0
  const sideChatIsSending = useChatStore((s) =>
    boundSideSessionId ? Boolean(s.sendingBySession[boundSideSessionId]) : false
  )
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

  // Shared cross-domain shell refs & lightweight UI popover/notice/lightbox state
  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const chatMainRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const activityToggleBtnRef = useRef<HTMLButtonElement | null>(null)
  const lineageRef = useRef<SessionLineage | null>(null)

  const [tagsOpen, setTagsOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [switchModalOpen, setSwitchModalOpen] = useState(false)
  const [hasOpenedSideChat, setHasOpenedSideChat] = useState(sideChatOpen)
  const [hasOpenedHandoff, setHasOpenedHandoff] = useState(isHandoffDrawerOpen)
  useEffect(() => {
    if (sideChatOpen) setHasOpenedSideChat(true)
    if (isHandoffDrawerOpen) setHasOpenedHandoff(true)
  }, [sideChatOpen, isHandoffDrawerOpen])
  const [focusSignal, setFocusSignal] = useState(0)
  const [sessionHydratedForId, setSessionHydratedForId] = useState<string | null>(null)
  const [chatNotice, setChatNotice] = useState<ChatNoticeState | null>(null)
  const noticeTimerRef = useRef<number | null>(null)

  const bumpFocusSignal = useCallback(() => setFocusSignal((n) => n + 1), [])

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

  const handleCloseHeaderPopovers = useCallback(() => {
    setTagsOpen(false)
    setExportOpen(false)
  }, [])

  const handleResetShellPopovers = useCallback(() => {
    setSwitchModalOpen(false)
    setTagsOpen(false)
    setExportOpen(false)
  }, [])

  const handleCloseTags = useCallback(() => setTagsOpen(false), [])
  const handleCloseExport = useCallback(() => setExportOpen(false), [])

  const messages = activeMessagesFromStore ?? EMPTY_CHAT_MESSAGES
  const approvals = activeApprovalsFromStore ?? EMPTY_PENDING_APPROVALS
  const defaultExpandThinking = settings?.chatBehavior?.defaultExpandThinking === true
  const defaultExpandTools = settings?.chatBehavior?.defaultExpandTools === true

  // Domain Hook 1: Message actions, composer drafts, selection quotes, queue/stash/steer, session controls
  const msgActions = useChatMessageActions({
    activeSessionId,
    activeSessionIdRef,
    activeSession,
    activeProject,
    projects,
    sessions,
    settings,
    messages,
    streaming,
    usageSummary,
    isContextCompactedStale,
    runningSessionSig,
    isSending,
    isCompacting,
    caps,
    scrollRef,
    chatMainRef,
    isNearBottomRef,
    showChatNotice,
    bumpFocusSignal,
    setSwitchModalOpen,
    setExportOpen
  })

  // Domain Hook 2: Streaming render throttle, safe Markdown, fold inheritance & link/drag/context-menu interception
  const streamingRender = useChatStreamingRender({
    activeSessionId,
    activeSession,
    activeProject,
    messages,
    streaming,
    lineageRef,
    defaultExpandThinking,
    defaultExpandTools,
    canOpenExternalIde: caps.canOpenExternalIde,
    showChatNotice,
    setPromptText: msgActions.setPromptText,
    bumpFocusSignal,
    captureChatSelection: msgActions.captureChatSelection,
    onAddQuoteToMainChat: msgActions.handleAddQuoteToMainChat,
    onDismissSelectionToolbar: msgActions.dismissSelectionToolbar,
    onClearSelectionToolbar: msgActions.clearSelectionToolbar
  })

  // Domain Hook 3: Approvals, whitelist rules, interactive Question Dock & Watchdog/error/retry recovery
  const approvalFlow = useChatApprovalFlow({
    activeSessionId,
    activeSessionIdRef,
    activeSession,
    activeProject,
    messages,
    streaming,
    streamingParsedQuestions: streamingRender.streamingParsedQuestions,
    approvals,
    isSending,
    isResuming,
    isCompacting,
    sessionError,
    recoverableError,
    activeStall,
    activeQueuedItemsCount: msgActions.activeQueuedItems.length,
    activeQueuePaused: msgActions.activeQueuePaused,
    isRemote: caps.isRemote,
    canModifyHostSettings: caps.canModifyHostSettings,
    isNearBottomRef,
    drainControllerRef: msgActions.drainControllerRef,
    showChatNotice,
    pushHistory: msgActions.pushHistory
  })

  // Domain Hook 4: Virtualizer, bottom spacer, sticky scroll, two-stage bottom chase, outline, search & jumps
  const scrollCtl = useChatScrollAndVirtualizer({
    activeSessionId,
    activeSessionIdRef,
    messages,
    streaming,
    isSending,
    throttledStreamingTextLength: streamingRender.throttledStreamingText.length,
    throttledStreamingThinkingLength: streamingRender.throttledStreamingThinking.length,
    streamingToolSignature: streamingRender.streamingToolSignature,
    streamingStepsSignature: streamingRender.streamingStepsSignature,
    streamTurnKey: streamingRender.streamTurnKey,
    showWatchdogBanner: approvalFlow.showWatchdogBanner,
    visibleErrorText: approvalFlow.visibleErrorText,
    showUnansweredRetryCard: approvalFlow.showUnansweredRetryCard,
    sessionHydratedForId,
    scrollRef,
    isNearBottomRef,
    setFoldStateByMsgId: streamingRender.setFoldStateByMsgId,
    setStreamFoldState: streamingRender.setStreamFoldState,
    onClearSelectionToolbar: msgActions.clearSelectionToolbar,
    onCloseHeaderPopovers: handleCloseHeaderPopovers
  })

  // Domain Hook 5: Session shortcuts, Esc modal stack, session hydration, lineage, diff review strip & quotas
  const shortcuts = useChatShortcuts({
    activeSessionId,
    activeSessionIdRef,
    activeSession,
    activeProject,
    selectedProjectId,
    sessions,
    settings,
    workspaceLoading,
    isSending,
    usageSummaryTurnCount: usageSummary?.turnCount,
    recoverableErrorOccurredAt: recoverableError?.occurredAt,
    scrollRef,
    isPointerSelectingRef: msgActions.isPointerSelectingRef,
    syncSelectionToolbar: msgActions.syncSelectionToolbar,
    clearSelectionToolbar: msgActions.clearSelectionToolbar,
    searchOpen: scrollCtl.searchOpen,
    openSearch: scrollCtl.openSearch,
    closeSearch: scrollCtl.closeSearch,
    setPromptText: msgActions.setPromptText,
    pushHistoryRef: msgActions.pushHistoryRef,
    drainControllerRef: msgActions.drainControllerRef,
    cleanupRemovedSessions: msgActions.cleanupRemovedSessions,
    clearChatNotice,
    bumpFocusSignal,
    setSessionHydratedForId,
    onResetShellPopovers: handleResetShellPopovers
  })
  lineageRef.current = shortcuts.lineage

  const subagentActivity = useChatSubagentActivity({
    activeSessionId,
    activeProjectId,
    messages,
    streamingToolCalls: streaming?.toolCalls,
    isSending,
    sideChatOpen
  })

  const handleToggleSideChat = useCallback(() => {
    if (!activeSessionId) return
    if (!sideChatOpen && subagentActivity.subagentPanelOpen) {
      subagentActivity.closeSubagentPanel(activeSessionId)
    }
    toggleSideChatOpen(activeSessionId)
  }, [activeSessionId, sideChatOpen, subagentActivity, toggleSideChatOpen])

  const handleToggleTags = useCallback(() => {
    setTagsOpen((v) => !v)
    setExportOpen(false)
    scrollCtl.closeSearch()
  }, [scrollCtl])

  const composerTokenSpeedSource = useMemo(
    () => ({
      turnStartedAt,
      hasRunningToolCall: streamingRender.hasRunningToolCall,
      lastCompletedSpeed,
      messages
    }),
    [turnStartedAt, streamingRender.hasRunningToolCall, lastCompletedSpeed, messages]
  )

  const composerHostContext = useMemo(() => {
    if (!caps.isRemote) {
      return { label: '本机', isRemote: false, tone: 'local' as const }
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

  const latestRetryTargetRef = useRef(approvalFlow.latestAssistantRetryTarget)
  latestRetryTargetRef.current = approvalFlow.latestAssistantRetryTarget
  const { handleRetryLastUserMessage } = approvalFlow
  const handleRetryLatestTurn = useCallback(() => {
    void handleRetryLastUserMessage({
      target: latestRetryTargetRef.current
    })
  }, [handleRetryLastUserMessage])
  const isRetryBlocked =
    isSending ||
    Boolean(streaming) ||
    isResuming ||
    isCompacting ||
    approvalFlow.restartingStalled

  if (!activeSession) {
    return (
      <HomeStage
        activeProject={activeProject}
        onRestoreDraft={(text, sessionId) => msgActions.setPromptText(text, sessionId)}
      />
    )
  }

  const { streamingKeyedWarnings, streamingRenderedHtml } = streamingRender
  const { respondingApprovalIds, handleForceStopSession } = approvalFlow
  const { hasConversation, activeModelPendingNextTurn, handleChatCopy } = msgActions
  const { activeRateLimit } = shortcuts
  const handleOpenSessionFilePreview = activeProject
    ? (relPath: string, range?: { startLine?: number; endLine?: number }) => {
        void openFilePreview(activeProject.id, relPath, {
          ...range,
          worktreePath: activeSession.worktreePath ?? null
        }).catch((err) => showChatNotice('error', err instanceof Error ? err.message : String(err)))
      }
    : undefined

  return (
    <section className="panel chat-pane">
      {/* Sleek Single-Row Session Header + Popover Root */}
      <ChatHeaderBar
        session={activeSession}
        messageCount={messages.length}
        isStreamingOrSending={isSending || Boolean(streaming)}
        canSaveExportToHostDisk={caps.canSaveExportToHostDisk}
        saveExportToHostDiskReason={caps.saveExportToHostDiskReason}
        tagsOpen={tagsOpen}
        exportOpen={exportOpen}
        searchOpen={scrollCtl.searchOpen}
        worktreeBadge={msgActions.activeSessionWorktreeBadge}
        worktreePath={activeSession.worktreePath ?? null}
        onCopyWorktreePath={msgActions.handleCopyActiveWorktreePath}
        onOpenWorktreeManager={
          shouldShowWorktreeEntriesForProject(activeProject)
            ? msgActions.handleOpenActiveWorktreeManager
            : undefined
        }
        onToggleTags={handleToggleTags}
        onCloseTags={handleCloseTags}
        onCloseExport={handleCloseExport}
        onToggleSearch={scrollCtl.handleToggleSearch}
        onUpdateSession={updateSession}
        onShowNotice={showChatNotice}
        onExport={msgActions.handleExport}
        activityToggleBtnRef={activityToggleBtnRef}
        subagentPanelOpen={subagentActivity.subagentPanelOpen}
        activityActiveCount={subagentActivity.activityActiveCount}
        activityTotalCount={subagentActivity.activityTotalCount}
        activityHasLiveWork={subagentActivity.activityHasLiveWork}
        onToggleSubagentPanel={subagentActivity.handleToggleSubagentPanel}
        sideChatOpen={sideChatOpen}
        sideChatIsSending={sideChatIsSending}
        sideChatMsgCount={sideChatMsgCount}
        onToggleSideChat={handleToggleSideChat}
        hasAnyProcessDetails={streamingRender.hasAnyProcessDetails}
        globalProcessCollapsed={streamingRender.globalProcessCollapsed}
        onToggleGlobalProcessFold={streamingRender.handleToggleGlobalProcessFold}
        searchBar={
          scrollCtl.searchOpen ? (
            <ChatSearchBar
              inputRef={scrollCtl.searchInputRef}
              query={scrollCtl.searchQuery}
              matchCount={scrollCtl.searchMatches.length}
              activeIndex={scrollCtl.activeSearchIndex}
              activeOccurrenceIndex={scrollCtl.activeOccurrenceIndex}
              activeMessageMatchCount={scrollCtl.activeMessageMatchCount}
              includeTools={scrollCtl.searchIncludeTools}
              includeThinking={scrollCtl.searchIncludeThinking}
              onQueryChange={scrollCtl.setSearchQuery}
              onClear={scrollCtl.handleClearSearch}
              onToggleIncludeTools={scrollCtl.handleToggleSearchTools}
              onToggleIncludeThinking={scrollCtl.handleToggleSearchThinking}
              onStepMatch={scrollCtl.stepSearchMatch}
              onClose={scrollCtl.closeSearch}
            />
          ) : null
        }
      />

      {/* Main Chat Column + Docked Side Chat Drawer */}
      <div className="chat-pane-layout">
        <div className="chat-pane-main" ref={chatMainRef}>
          {/* Session Lineage Bar (Parent <-> Child Bidirectional Jump + Handoff Preview) */}
          {shortcuts.lineage && (() => {
            const lineage = shortcuts.lineage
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
                      {getEngineBadgeText(lineage.parent.engine)}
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
                          {getEngineBadgeText(child.engine)}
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
          <ChatApprovalBanner
            approvals={approvals}
            sessionId={activeSession.id}
            projectId={activeProject?.id ?? activeSession.projectId}
            projectRootPath={activeProject?.rootPath ?? null}
            expandedApprovalIds={approvalFlow.expandedApprovalIds}
            respondingApprovalIds={respondingApprovalIds}
            whitelistingApprovalIds={approvalFlow.whitelistingApprovalIds}
            canQuickWhitelist={
              !caps.isRemote &&
              caps.canModifyHostSettings &&
              activeSession.mode !== 'read-only'
            }
            denyingAllApprovals={approvalFlow.denyingAllApprovals}
            onDenyAll={approvalFlow.handleDenyAllApprovals}
            onTogglePayload={approvalFlow.handleToggleApprovalPayload}
            onRespond={approvalFlow.handleRespondApproval}
            onQuickWhitelist={approvalFlow.handleQuickWhitelistApproval}
          />

          {/* Virtualized Conversation Stream */}
          <div className="chat-scroll-wrap">
            <div
              className={`scroll-area chat-messages${scrollCtl.turnOutlineItems.length > 0 ? ' has-turn-rail' : ''}`}
              ref={scrollRef}
              onWheel={scrollCtl.handleMessagesWheel}
              onTouchStart={scrollCtl.handleMessagesTouchStart}
              onScroll={scrollCtl.handleMessagesScroll}
              onMouseDown={msgActions.handleMessagesMouseDown}
              onMouseUp={msgActions.handleMessagesMouseUp}
              onKeyUp={msgActions.handleMessagesKeyUp}
              onClick={streamingRender.handleMarkdownClick}
              onDragStart={streamingRender.handleChatDragStart}
              onCopy={handleChatCopy}
              onContextMenu={(e) => void streamingRender.handleMarkdownContextMenu(e)}
            >
              {messages.length === 0 && !scrollCtl.hasLiveTail ? (
                <ChatEmptyState
                  engine={activeSession.engine}
                  projectName={activeProject?.name ?? null}
                  onSelectStarterPrompt={msgActions.handleSelectStarterPrompt}
                />
              ) : (
                <div className="chat-column">
                  {messages.length > 0 && (
                    <div
                      className="chat-virtual-list"
                      style={{
                        paddingTop: scrollCtl.messageRange.paddingTop,
                        paddingBottom: scrollCtl.virtualPaddingBottom
                      }}
                    >
                      <ChatMessageList
                        visibleMessages={scrollCtl.visibleMessages}
                        startIndex={scrollCtl.messageRange.startIndex}
                        engine={activeSession.engine}
                        measureMessageEl={scrollCtl.measureMessageEl}
                        activeEditResendTargetIndex={msgActions.activeEditResendStats?.targetIndex ?? null}
                        isRetryBlocked={isRetryBlocked}
                        retryTargetMessageId={
                          approvalFlow.latestAssistantRetryTarget?.assistantMessage?.id ?? null
                        }
                        onRetryTurn={handleRetryLatestTurn}
                        retryDisabled={approvalFlow.retryingLastPrompt || isResuming || isSending}
                        retryingLastPrompt={approvalFlow.retryingLastPrompt}
                        lastAssistantMessageId={streamingRender.lastAssistantMessageId}
                        visibleErrorText={approvalFlow.visibleErrorText}
                        visibleErrorCode={recoverableError?.code ?? null}
                        foldStateByMsgId={streamingRender.foldStateByMsgId}
                        globalProcessCollapsed={streamingRender.globalProcessCollapsed}
                        defaultExpandThinking={defaultExpandThinking}
                        defaultExpandTools={defaultExpandTools}
                        activeSearchExpand={scrollCtl.activeSearchExpand}
                        searchMatchIdSet={scrollCtl.searchMatchIdSet}
                        activeSearchMatchMessageId={scrollCtl.activeSearchMatch?.messageId ?? null}
                        searchPulseMessageId={scrollCtl.searchPulse?.messageId ?? null}
                        activeSearchQuery={scrollCtl.searchOpen ? scrollCtl.searchQuery : null}
                        forkingMessageId={msgActions.forkingMessageId}
                        activePendingQuestionMessageId={
                          approvalFlow.activePendingQuestions?.messageId ?? null
                        }
                        visibleBackgroundTaskCallIds={subagentActivity.visibleBackgroundTaskCallIds}
                        focusedToolCall={scrollCtl.focusedToolCall}
                        expandedCodeBlocksByMsg={streamingRender.expandedCodeBlocksByMsg}
                        onToggleFold={streamingRender.handleToggleMessageFold}
                        onToggleTurnProcessFold={streamingRender.handleToggleTurnProcessFold}
                        onExpandQuestionDock={approvalFlow.handleExpandQuestionDock}
                        onReusePrompt={msgActions.handleReusePrompt}
                        onForkFromMessage={msgActions.handleForkFromMessage}
                        onForkToWorktreeFromMessage={
                          shouldShowWorktreeEntriesForProject(activeProject)
                            ? msgActions.handleForkToWorktreeFromMessage
                            : undefined
                        }
                        forkToWorktreeDisabled={Boolean(
                          activeProject
                            ? getWorktreeActionDisabledReason(activeProject, caps.isRemote)
                            : true
                        )}
                        forkToWorktreeDisabledReason={
                          activeProject
                            ? getWorktreeActionDisabledReason(activeProject, caps.isRemote)
                            : null
                        }
                        onSetFeedback={msgActions.handleSetMessageFeedback}
                        onOpenWorkspacePath={streamingRender.handleOpenToolWorkspacePath}
                        onInspectSubagent={subagentActivity.handleInspectSubagent}
                        onInspectBackgroundTask={subagentActivity.handleInspectBackgroundTask}
                        onOpenAttachmentLightbox={streamingRender.handleOpenAttachmentLightbox}
                        onOpenReferencedSession={msgActions.handleOpenReferencedSession}
                      />
                    </div>
                  )}

                  {scrollCtl.hasLiveTail && (
                    <div className="chat-live-tail" ref={scrollCtl.liveTailRef}>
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
                                  {getEngineDisplayName(activeSession.engine)}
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

                            {streamingKeyedWarnings.length > 0 && (
                              <div className="msg-warnings-box">
                                {streamingKeyedWarnings.map((item) => (
                                  <div key={item.key} className="msg-warning-item">
                                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                                    <span>{item.text}</span>
                                  </div>
                                ))}
                              </div>
                            )}

                            {streaming.thinking && (
                              <ThinkingFold
                                thinking={streaming.thinking}
                                isActivelyThinking={streamingRender.isActivelyThinking}
                                open={streamingRender.streamThinkingOpen}
                                onToggle={streamingRender.toggleStreamThinking}
                              />
                            )}

                            {streaming.toolCalls.length > 0 && (
                              <ToolCallsFold
                                toolCalls={streaming.toolCalls}
                                isStreaming
                                open={streamingRender.streamToolsOpen}
                                onToggle={streamingRender.toggleStreamTools}
                                onOpenWorkspacePath={streamingRender.handleOpenToolWorkspacePath}
                                onInspectSubagent={subagentActivity.handleInspectSubagent}
                                onInspectBackgroundTask={
                                  subagentActivity.handleInspectBackgroundTask
                                }
                                visibleBackgroundTaskCallIds={
                                  subagentActivity.visibleBackgroundTaskCallIds
                                }
                                focusedToolCall={scrollCtl.focusedToolCall}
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
                                data-code-scope-id={streamingRender.streamCodeScopeId ?? undefined}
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
                                  {getEngineDisplayName(activeSession.engine)}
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
                      {approvalFlow.showWatchdogBanner && activeStall && (() => {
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
                                disabled={approvalFlow.restartingStalled}
                                title="继续等待并重置看门狗静默计时"
                                onClick={() => void approvalFlow.handleDismissWatchdogStall()}
                              >
                                继续等待
                              </button>
                              <button
                                type="button"
                                className="danger chat-watchdog-btn"
                                disabled={approvalFlow.restartingStalled}
                                title="发送协议取消中断当前卡死回合（追问队列将自动暂停）"
                                onClick={() => void approvalFlow.handleAbortTurn()}
                              >
                                <Square size={11} fill="currentColor" />
                                <span>强制中止</span>
                              </button>
                              <button
                                type="button"
                                className="danger chat-watchdog-btn"
                                disabled={approvalFlow.restartingStalled}
                                title="软取消失效时直接强杀底层 CLI 进程树并清理运行锁（二次确认）"
                                onClick={() => void approvalFlow.handleForceStopSession()}
                              >
                                <span>强杀进程</span>
                              </button>
                              <button
                                type="button"
                                className="ghost chat-watchdog-btn"
                                disabled={approvalFlow.restartingStalled || isResuming}
                                title="中止当前回合并重启底层 CLI 按原会话 ID 一键恢复 (Resume)"
                                onClick={() => void approvalFlow.handleAbortAndResumeFromWatchdog()}
                              >
                                {approvalFlow.restartingStalledMode === 'resume' || isResuming ? (
                                  <Loader2 size={12} className="spin" />
                                ) : (
                                  <RotateCcw size={12} />
                                )}
                                <span>
                                  {approvalFlow.restartingStalledMode === 'resume' || isResuming
                                    ? '恢复中…'
                                    : '中止并恢复'}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="primary chat-watchdog-btn"
                                disabled={
                                  approvalFlow.restartingStalled ||
                                  isResuming ||
                                  approvalFlow.retryingLastPrompt
                                }
                                title="中止当前回合、重启底层 CLI 并一键重发当前消息"
                                onClick={() => void approvalFlow.handleAbortAndRetryFromWatchdog()}
                              >
                                {approvalFlow.restartingStalledMode === 'retry' ? (
                                  <Loader2 size={12} className="spin" />
                                ) : (
                                  <RotateCcw size={12} />
                                )}
                                <span>
                                  {approvalFlow.restartingStalledMode === 'retry'
                                    ? '重试中…'
                                    : '中止并重试'}
                                </span>
                              </button>
                            </div>
                          </div>
                        )
                      })()}

                      {/* Recoverable Crash / Error Card */}
                      {approvalFlow.visibleErrorText && (
                        <div className="chat-error-card" role="alert">
                          <div className="chat-error-main">
                            <div className="chat-error-header">
                              <span className="badge chat-error-kind-badge">
                                <AlertTriangle size={11} />
                                {approvalFlow.errorKindLabel}
                              </span>
                              {approvalFlow.canResumeSession && (
                                <span className="chat-error-subhint">可保留历史上下文一键续接</span>
                              )}
                            </div>
                            <div className="chat-error-message">{approvalFlow.visibleErrorText}</div>
                          </div>

                          <div className="chat-error-actions">
                            {recoverableError?.code === 'unauthorized' && !caps.isRemote && (
                              <button
                                type="button"
                                className="primary chat-watchdog-btn"
                                title="打开引擎官方登录与热重载面板重新授权"
                                onClick={() =>
                                  openSettingsSection('workbench', 'section-engine-auth')
                                }
                              >
                                <KeyRound size={12} />
                                <span>前往引擎登录</span>
                              </button>
                            )}
                            {approvalFlow.canResumeSession && approvalFlow.errorRetryTarget ? (
                              <>
                                <button
                                  type="button"
                                  className="ghost chat-watchdog-btn"
                                  disabled={
                                    isResuming || isSending || approvalFlow.retryingLastPrompt
                                  }
                                  title="仅重启底层 CLI 进程并按原会话 ID 续接"
                                  onClick={() => void approvalFlow.handleResumeSession()}
                                >
                                  {isResuming && !approvalFlow.retryingLastPrompt ? (
                                    <Loader2 size={12} className="spin" />
                                  ) : (
                                    <RotateCcw size={12} />
                                  )}
                                  <span>
                                    {isResuming && !approvalFlow.retryingLastPrompt
                                      ? '恢复中…'
                                      : '仅恢复'}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="primary chat-watchdog-btn"
                                  disabled={
                                    isResuming || isSending || approvalFlow.retryingLastPrompt
                                  }
                                  title="重启底层 CLI 并一键重发上一条消息"
                                  onClick={() =>
                                    void approvalFlow.handleRetryLastUserMessage({
                                      resumeFirst: true,
                                      target: approvalFlow.errorRetryTarget
                                    })
                                  }
                                >
                                  {approvalFlow.retryingLastPrompt ? (
                                    <Loader2 size={12} className="spin" />
                                  ) : (
                                    <RotateCcw size={12} />
                                  )}
                                  <span>
                                    {approvalFlow.retryingLastPrompt ? '重试中…' : '恢复并重试'}
                                  </span>
                                </button>
                              </>
                            ) : approvalFlow.canResumeSession ? (
                              <button
                                type="button"
                                className="primary chat-watchdog-btn"
                                disabled={isResuming || isSending}
                                title="重启底层 CLI 进程并按原 externalSessionId 续接当前会话"
                                onClick={() => void approvalFlow.handleResumeSession()}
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
                                {approvalFlow.errorRetryTarget && (
                                  <button
                                    type="button"
                                    className="primary chat-watchdog-btn"
                                    disabled={isSending || approvalFlow.retryingLastPrompt}
                                    title="一键重发上一条消息"
                                    onClick={() =>
                                      void approvalFlow.handleRetryLastUserMessage({
                                        target: approvalFlow.errorRetryTarget
                                      })
                                    }
                                  >
                                    {approvalFlow.retryingLastPrompt ? (
                                      <Loader2 size={12} className="spin" />
                                    ) : (
                                      <RotateCcw size={12} />
                                    )}
                                    <span>{approvalFlow.retryingLastPrompt ? '重试中…' : '重试'}</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm chat-error-dismiss"
                                  title="关闭错误提示"
                                  aria-label="关闭错误提示"
                                  onClick={() =>
                                    approvalFlow.setDismissedErrorKey(approvalFlow.currentErrorKey)
                                  }
                                >
                                  <X size={13} />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Inline Antigravity-style Unanswered / Failed Turn Retry Card */}
                      {approvalFlow.showUnansweredRetryCard && approvalFlow.trailingRetryContext && (
                        <div className="chat-unanswered-card" role="status">
                          <div className="chat-unanswered-main">
                            <span className="chat-unanswered-title">
                              <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                              <strong>
                                {approvalFlow.trailingRetryContext.reason === 'inline-error'
                                  ? '本回合因网络或服务异常中断'
                                  : approvalFlow.trailingRetryContext.reason === 'aborted'
                                    ? '上一轮回复已中止'
                                    : approvalFlow.trailingRetryContext.reason === 'empty-assistant'
                                      ? '上一轮回复未生成正文'
                                      : '上一条消息尚未收到回复'}
                              </strong>
                            </span>
                            <span className="chat-unanswered-desc">
                              {approvalFlow.trailingRetryContext.reason === 'inline-error'
                                ? approvalFlow.trailingRetryContext.replaceTrailingInPlace
                                  ? '底层返回异常重试提示，可直接一键重试并保留会话上下文。'
                                  : '检测到回复末尾出现异常重试提示，可直接一键重试（将保留上方已生成的输出记录）。'
                                : approvalFlow.trailingRetryContext.reason === 'aborted'
                                  ? approvalFlow.trailingRetryContext.replaceTrailingInPlace
                                    ? '本回合已被中止，可直接一键重试或编辑后重发。'
                                    : '已保留上方部分输出，可直接一键重试或编辑后重发。'
                                  : approvalFlow.trailingRetryContext.reason === 'empty-assistant'
                                    ? '底层引擎未返回有效正文，可直接一键重试并保留上下文。'
                                    : '可能因回合中止、网络或代理中断导致，可直接一键重发并保留上下文。'}
                            </span>
                          </div>
                          <div className="chat-watchdog-actions">
                            <button
                              type="button"
                              className="ghost chat-watchdog-btn"
                              disabled={approvalFlow.retryingLastPrompt || isResuming}
                              title="将上一条消息与附件回填到输入框修改后重发"
                              onClick={() =>
                                msgActions.handleReusePrompt(
                                  approvalFlow.trailingRetryContext!.userMessage
                                )
                              }
                            >
                              编辑重发
                            </button>
                            {activeSession.externalSessionId && (
                              <button
                                type="button"
                                className="ghost chat-watchdog-btn"
                                disabled={approvalFlow.retryingLastPrompt || isResuming}
                                title="先重启底层 CLI 连接，再重发上一条消息（适合网络/代理刚恢复时）"
                                onClick={() =>
                                  void approvalFlow.handleRetryLastUserMessage({
                                    resumeFirst: true,
                                    target: approvalFlow.trailingRetryContext
                                  })
                                }
                              >
                                {approvalFlow.retryingLastPrompt && isResuming ? (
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
                              disabled={approvalFlow.retryingLastPrompt || isResuming}
                              title={
                                approvalFlow.trailingRetryContext.replaceTrailingInPlace
                                  ? '原位一键重发上一条消息'
                                  : '重新发送上一条消息（保留上方已有记录）'
                              }
                              onClick={() =>
                                void approvalFlow.handleRetryLastUserMessage({
                                  target: approvalFlow.trailingRetryContext
                                })
                              }
                            >
                              {approvalFlow.retryingLastPrompt ? (
                                <Loader2 size={12} className="spin" />
                              ) : (
                                <RotateCcw size={12} />
                              )}
                              <span>{approvalFlow.retryingLastPrompt ? '重试中…' : '重试'}</span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm chat-unanswered-dismiss"
                              title="暂时隐藏此提示"
                              aria-label="暂时隐藏此提示"
                              onClick={() =>
                                approvalFlow.setDismissedUnansweredKey(
                                  approvalFlow.currentUnansweredKey
                                )
                              }
                            >
                              <X size={13} />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {scrollCtl.bottomSpacerHeight > 0 && (
                    <div
                      className="chat-bottom-spacer"
                      style={{ height: scrollCtl.bottomSpacerHeight }}
                      aria-hidden="true"
                    />
                  )}
                </div>
              )}
            </div>

            {scrollCtl.turnOutlineItems.length > 0 && (
              <TurnMinimapRail
                items={scrollCtl.turnOutlineItems}
                activeMessageId={scrollCtl.activeOutlineMessageId}
                isStreamingLastTurn={Boolean(streaming || isSending)}
                streamingReplyPreview={streamingRender.streamingReplyPreview}
                onSelect={scrollCtl.handleSelectOutlineTurn}
              />
            )}

            {(scrollCtl.showScrollTop || scrollCtl.showScrollBottom) && (
              <div className="chat-scroll-actions">
                {scrollCtl.showScrollTop && (
                  <button
                    type="button"
                    className="scroll-to-top-btn"
                    title="滚动到对话顶部"
                    aria-label="滚动到对话顶部"
                    onClick={scrollCtl.scrollToTop}
                  >
                    <ArrowUp size={15} />
                  </button>
                )}
                {scrollCtl.showScrollBottom && (
                  <button
                    type="button"
                    className="scroll-to-bottom-btn"
                    title="滚动到最新消息"
                    aria-label="滚动到最新消息"
                    onClick={scrollCtl.scrollToBottom}
                  >
                    <ArrowDown size={15} />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Session Pending Changes Review Strip (Antigravity-style summary bar + one-click Review) */}
          {activeProject &&
            shortcuts.pendingDiffsSummary.fileCount > 0 &&
            shortcuts.pendingDiffsSummary.firstRelPath && (
              <div className="session-changes-dock" aria-label="当前会话待审阅变更">
                <div
                  className={`session-changes-strip${shortcuts.sessionChangesExpanded ? ' is-expanded' : ''}`}
                >
                  {shortcuts.sessionChangesExpanded && (
                    <div className="session-changes-list" role="list">
                      {shortcuts.pendingDiffsSummary.files.map((item) => {
                        const { baseName, dirPath } = splitRelPathForDisplay(item.relPath)
                        const fileMeta = resolveMarkdownFileLinkMeta(item.relPath)
                        const statusBadge =
                          item.status === 'added' ? 'A' : item.status === 'deleted' ? 'D' : 'M'
                        const isOpening = shortcuts.openingReviewPath === item.relPath
                        return (
                          <button
                            key={item.relPath}
                            type="button"
                            role="listitem"
                            className="session-changes-file-row"
                            disabled={isOpening}
                            title={`点击审阅 ${item.relPath}${item.externalConflict ? '（检测到外部修改冲突）' : ''}`}
                            onClick={() => void shortcuts.handleOpenReviewFile(item.relPath)}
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
                      aria-expanded={shortcuts.sessionChangesExpanded}
                      title={
                        shortcuts.sessionChangesExpanded
                          ? '收起当前会话变更文件列表'
                          : '展开查看当前会话待审阅变更文件'
                      }
                      onClick={() => shortcuts.setSessionChangesExpanded((v) => !v)}
                    >
                      <span className="session-changes-count">
                        {shortcuts.pendingDiffsSummary.fileCount} 个文件变更
                      </span>
                      {(shortcuts.pendingDiffsSummary.totalAdded > 0 ||
                        shortcuts.pendingDiffsSummary.totalRemoved > 0) && (
                        <span className="session-changes-totals">
                          <span className="session-changes-stat-add">
                            +{shortcuts.pendingDiffsSummary.totalAdded}
                          </span>
                          <span className="session-changes-stat-del">
                            -{shortcuts.pendingDiffsSummary.totalRemoved}
                          </span>
                        </span>
                      )}
                      {shortcuts.pendingDiffsSummary.conflictCount > 0 && (
                        <span
                          className="session-changes-conflict-pill"
                          title={`有 ${shortcuts.pendingDiffsSummary.conflictCount} 个文件检测到外部修改冲突`}
                        >
                          {shortcuts.pendingDiffsSummary.conflictCount} 冲突
                        </span>
                      )}
                      {shortcuts.pendingDiffsSummary.hasSkippedStats && (
                        <span
                          className="session-changes-stat-muted"
                          title="包含大文件，行统计已略过"
                        >
                          含大文件
                        </span>
                      )}
                      <ChevronRight
                        size={13}
                        className={`session-changes-chevron${shortcuts.sessionChangesExpanded ? ' is-open' : ''}`}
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
                          onClick={shortcuts.handlePopoutReviewWindow}
                        >
                          <ExternalLink size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="session-changes-review-btn"
                        disabled={shortcuts.openingReviewPath !== null}
                        title="在右侧工作台打开全文内联 Diff 审阅（支持上下文件切换与逐块接受/回撤）"
                        onClick={() => {
                          if (shortcuts.pendingDiffsSummary.firstRelPath) {
                            void shortcuts.handleOpenReviewFile(
                              shortcuts.pendingDiffsSummary.firstRelPath
                            )
                          }
                        }}
                      >
                        {shortcuts.openingReviewPath !== null ? (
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

          {/* Interactive Ask-Question Dock anchored directly above Composer */}
          {approvalFlow.activeStreamingQuestionRequest ? (
            <AgentQuestionDock
              messageId={`req:${approvalFlow.activeStreamingQuestionRequest.requestId}`}
              questions={approvalFlow.activeStreamingQuestionRequest.questions}
              disabled={false}
              collapsed={approvalFlow.questionDockCollapsed}
              onCollapsedChange={approvalFlow.setQuestionDockCollapsed}
              onSubmitAnswers={approvalFlow.handleSubmitQuestionAnswers}
              onSubmitStructuredAnswers={approvalFlow.handleSubmitStreamingQuestionAnswers}
            />
          ) : (
            approvalFlow.activePendingQuestions && (
              <AgentQuestionDock
                messageId={approvalFlow.activePendingQuestions.messageId}
                questions={approvalFlow.activePendingQuestions.questions}
                disabled={isSending}
                collapsed={approvalFlow.questionDockCollapsed}
                onCollapsedChange={approvalFlow.setQuestionDockCollapsed}
                onSubmitAnswers={approvalFlow.handleSubmitQuestionAnswers}
                onFocusComposer={approvalFlow.handleFocusComposerFromQuestion}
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
            onCopyProjectPath={activeProject ? msgActions.handleCopyActiveProjectPath : undefined}
            onOpenVcsPanel={
              activeProject && activeProject.vcsType !== 'none'
                ? msgActions.handleOpenActiveProjectVcs
                : undefined
            }
            value={msgActions.promptText}
            onChange={msgActions.setPromptText}
            attachments={msgActions.attachments}
            previewUrls={msgActions.previewUrls}
            stagingCount={msgActions.stagingCount}
            onStageFiles={(files) => msgActions.stageImageFiles(files, activeSession.id)}
            onRemoveAttachment={(id) => msgActions.removeAttachment(id, activeSession.id)}
            attachmentAnnotation={msgActions.attachmentAnnotation}
            onPaste={msgActions.handlePaste}
            quotes={msgActions.activeQuotes}
            onRemoveQuote={msgActions.handleRemoveMainQuote}
            onClearQuotes={msgActions.handleClearMainQuotes}
            referencedSessions={msgActions.activeReferencedSessions}
            onAddReferencedSession={msgActions.handleAddReferencedSession}
            onRemoveReferencedSession={msgActions.handleRemoveReferencedSession}
            onOpenReferencedSession={msgActions.handleOpenReferencedSession}
            diffReviewCommentCount={shortcuts.activeProjectReviewComments.length}
            onInsertDiffReviewComments={shortcuts.handleInsertProjectDiffReviewComments}
            onSendDiffReviewComments={shortcuts.handleSendProjectDiffReviewComments}
            history={msgActions.history}
            models={msgActions.availableModels}
            modelsLoading={msgActions.activeEngineModelsLoading}
            onEnsureModelsLoaded={msgActions.handleEnsureActiveEngineModels}
            onRefreshModels={msgActions.handleRefreshActiveEngineModels}
            sessionContext={{
              contextCompactedStale: isContextCompactedStale,
              usageSummary,
              autoCompact: settings?.autoCompact ?? null
            }}
            isSending={isSending}
            isCompacting={isCompacting}
            canExport={messages.length > 0}
            collaborationModeId={msgActions.activeCollaborationMode.id}
            onCollaborationModeChange={msgActions.handleCollaborationModeChange}
            pinnedSkill={activeSession.pinnedSkill ?? null}
            onPinnedSkillChange={msgActions.handlePinnedSkillChange}
            canUseAutoMode={caps.canUseAutoMode}
            autoModeReason={caps.autoModeReason}
            canUseTurboMode={caps.canUseTurboMode}
            turboModeReason={caps.turboModeReason}
            onSend={msgActions.handleSend}
            onBtwSubmit={() => { msgActions.handleBtwSubmit() }}
            onSendAndMoveOn={msgActions.handleSendAndMoveOn}
            onCompactAndSend={msgActions.handleCompactAndSend}
            isCompactAndSending={msgActions.compactAndSendingSessionId === activeSession.id}
            nextActionableLabel={msgActions.nextActionableLabel}
            onAbort={approvalFlow.handleAbortTurn}
            onForceStop={handleForceStopSession}
            supportsSteer={msgActions.activeSessionSupportsSteer}
            steeringInFlight={msgActions.steeringInFlight}
            steeringQueueItemId={msgActions.steeringQueueItemId}
            onSteer={
              msgActions.activeSessionSupportsSteer ? msgActions.handleSteerCurrentTurn : undefined
            }
            onSteerQueueItem={
              msgActions.activeSessionSupportsSteer ? msgActions.handleSteerQueueItem : undefined
            }
            onEnqueue={msgActions.handleEnqueueFollowUp}
            queuedItems={msgActions.activeQueuedItems}
            queuePaused={msgActions.activeQueuePaused}
            interruptingQueueItemId={msgActions.interruptingQueueItemId}
            onUpdateQueueItem={msgActions.handleUpdateQueueItem}
            onUpdateQueueItemOptions={msgActions.handleUpdateQueueItemOptions}
            onRemoveQueueItem={msgActions.handleRemoveQueueItem}
            onMoveQueueItem={msgActions.handleMoveQueueItem}
            onClearQueue={msgActions.handleClearQueue}
            onResumeQueue={msgActions.handleResumeQueue}
            onInterruptAndSendQueueItem={msgActions.handleInterruptAndSendQueueItem}
            stashedItems={msgActions.activeStashedItems}
            onStashDraft={msgActions.handleStashDraft}
            onPopStashItem={msgActions.handlePopStashItem}
            onRemoveStashItem={msgActions.handleRemoveStashItem}
            onModeChange={msgActions.handleModeChange}
            onModelChange={msgActions.handleModelChange}
            modelPendingNextTurn={activeModelPendingNextTurn}
            serviceTier={msgActions.activeServiceTier}
            reasoningSummary={msgActions.activeReasoningSummary}
            onServiceTierChange={
              activeSession.engine === 'codex' ? msgActions.handleServiceTierChange : undefined
            }
            onReasoningSummaryChange={
              activeSession.engine === 'codex'
                ? msgActions.handleReasoningSummaryChange
                : undefined
            }
            canSwitchEngineDirectly={msgActions.canSwitchEngineDirectly}
            onSwitchEmptyEngine={msgActions.handleSwitchEmptyEngine}
            onCompactContext={msgActions.handleTriggerCompact}
            onOpenSwitchEngine={() => setSwitchModalOpen(true)}
            onOpenContextSettings={() => openSettingsTab('context')}
            onOpenGlobalUsage={() => openSettingsTab('usage')}
            onAnalyzeContextInSideChat={msgActions.handleAnalyzeContextInSideChat}
            onOpenFilePreview={handleOpenSessionFilePreview}
            onSlashCommand={msgActions.handleSlashCommand}
            focusSignal={focusSignal}
            editResendState={
              msgActions.activeEditResend && msgActions.activeEditResendStats
                ? {
                    messageId: msgActions.activeEditResend.messageId,
                    followingCount: msgActions.activeEditResendStats.followingCount,
                    totalClearedCount: msgActions.activeEditResendStats.totalClearedCount,
                    previewText: msgActions.activeEditResend.previewText
                  }
                : null
            }
            onCancelEditResend={msgActions.handleCancelEditResend}
          />

          {/* Floating Chat Text-Selection Action Toolbar (Codex-style) */}
          {msgActions.selectionToolbar && (
            <ChatSelectionToolbar
              position={msgActions.selectionToolbar.position}
              copied={msgActions.selectionCopied}
              onAddToChat={msgActions.handleToolbarAddToChat}
              onAskInSideChat={msgActions.handleToolbarAskInSideChat}
              onCopy={msgActions.handleToolbarCopySelection}
            />
          )}
        </div>

        {/* Docked / Responsive Side Chat Drawer */}
        {hasOpenedSideChat && (
          <Suspense fallback={null}>
        <SideChatDrawer
          key={activeSession.id}
          mainSession={activeSession}
          mainProject={activeProject}
          mainMessages={messages}
          onAddQuoteToMainChat={msgActions.handleAddQuoteToMainChat}
          onOpenFileQuote={handleOpenSessionFilePreview}
          onMarkdownLinkClick={streamingRender.handleMarkdownClick}
          onMarkdownDragStart={streamingRender.handleChatDragStart}
          onMarkdownContextMenu={(e) => void streamingRender.handleMarkdownContextMenu(e)}
        />
          </Suspense>
        )}

        {/* Compact Toggleable Activity List Popover */}
        <ChatSubagentPanel
          session={activeSession}
          projectId={activeProject?.id ?? null}
          anchorButtonRef={activityToggleBtnRef}
          spawnCallCount={subagentActivity.subagentSpawnCallCount}
        />
      </div>

      {hasOpenedHandoff && (
        <Suspense fallback={null}>
          <HandoffDrawer
            onMarkdownLinkClick={streamingRender.handleHandoffMarkdownClick}
            onMarkdownContextMenu={(e) => void streamingRender.handleMarkdownContextMenu(e, { closeHandoffOnWorkspace: true })}
          />
        </Suspense>
      )}
      {switchModalOpen && (
        <Suspense fallback={null}>
          <SwitchEngineModal open={switchModalOpen} session={activeSession} targetEngineModelsByEngine={msgActions.targetEngineModelsByEngine} onClose={() => setSwitchModalOpen(false)} onSwitched={msgActions.handleEngineSwitched} onMarkdownLinkClick={streamingRender.handleMarkdownClick} onMarkdownContextMenu={(e) => void streamingRender.handleMarkdownContextMenu(e)} />
        </Suspense>
      )}

      {/* Sent Message Image Attachment Lightbox Preview */}
      <ChatImageLightbox
        lightbox={streamingRender.msgLightbox}
        onClose={streamingRender.handleCloseMsgLightbox}
        onStep={streamingRender.stepMsgLightbox}
      />
    </section>
  )
}
