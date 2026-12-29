import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type {
  EngineId,
  ModelOption,
  ReasoningSummaryLevel,
  UnifiedMode
} from '@shared/events'
import { decodeTruthyIdSig } from '@shared/runtimeGuards'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type {
  ChatMessage,
  ChatMessageFeedback,
  ChatSessionReference,
  PatchbaySettings,
  PinnedSkillBinding,
  Project,
  Session,
  SessionUsageSummary,
  StagedAttachment,
  SwitchSessionEngineResult
} from '@shared/types'
import type { StreamingTurnState } from '../../stores/chatStore'
import { useChatStore } from '../../stores/chatStore'
import { useComposerQuoteStore } from '../../utils/composerQuoteStore'
import { confirmAction } from '../../stores/dialogStore'
import { useLayoutStore } from '../../stores/layoutStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkbenchStore } from '../../stores/workbenchStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useSessionComposer } from '../../hooks/useSessionComposer'
import type { AnnotationOp } from '../../utils/imageAnnotation/annotationTypes'
import type { AnnotatedAttachmentOrigin } from '../../utils/composerHelpers'
import { transport } from '../../transport/ElectronIpcTransport'
import { getActiveTransport, subscribeTransportChange } from '../../transport/transportRegistry'
import {
  evictSessionAttachmentPreviews,
  getCachedSessionAttachmentPreview,
  loadSessionAttachmentPreview,
  primeSessionAttachmentPreview
} from '../../utils/attachmentPreviewCache'
import { OPTIMISTIC_USER_PREFIX } from '../../utils/chatStoreFactory'
import {
  COMPACTING_STEER_QUEUE_TOAST,
  isCompactingSteerError
} from '../../utils/chatPaneHelpers'
import {
  composePromptWithQuotes,
  computeSelectionToolbarPosition,
  createChatQuoteItem,
  normalizeSelectedChatText,
  type ChatQuoteItem,
  type ChatQuoteRole,
  type ToolbarPosition
} from '../../utils/chatSelectionHelpers'
import {
  copyToClipboard,
  extractTableClipboardFromDomSelection
} from '../../utils/clipboard'
import {
  applyCollaborationModeToPrompt,
  applyPinnedSkillToPrompt,
  formatPinnedSkillCommand,
  resolveCollaborationMode,
  SINGLE_AGENT_MODE
} from '../../utils/collaborationModes'
import {
  cloneReusedAttachments,
  computeNextTurnModelSwitchState,
  countMessagesClearedByEditResend,
  DEFAULT_SWITCH_CONTINUATION_PROMPT,
  type EditResendOptimisticFallback,
  executeCompactAndSend,
  formatMidTurnModelSwitchToast,
  resolveEditResendTargetMessageId,
  type PendingNextTurnModelState
} from '../../utils/composerHelpers'
import { resolveModelServiceTiers } from '../../utils/composerPickerHelpers'
import {
  buildContextSlimmingAnalysisPrompt,
  computeSessionContextBreakdown,
  resolveEffectiveAutoCompactPolicy
} from '../../utils/contextBreakdownHelpers'
import {
  createFollowUpDrainController,
  MAX_QUEUED_PROMPTS_PER_SESSION,
  useFollowUpQueueStore,
  type FollowUpDrainControllerDeps,
  type FollowUpSlashOutcome,
  type QueuedPromptItem
} from '../../utils/followUpQueueStore'
import { collectKnownModelsForEngine } from '../../utils/homeStageHelpers'
import { selectNextActionableSession } from '../../utils/leftSidebarHelpers'
import {
  MAX_STASH_ITEMS_PER_SESSION,
  usePromptStashStore,
  type PromptStashItem
} from '../../utils/promptStashStore'
import {
  buildMainSessionLiveStatusQuote,
  parseBtwCommand,
  useSideChatStore
} from '../../utils/sideChatStore'
import {
  resolveSessionWorktreeBadge,
  shouldShowWorktreeEntriesForProject
} from '../../utils/worktreeHelpers'
import type { ChatExportOptions } from './ChatHeaderBar'

const EMPTY_QUEUED_ITEMS: QueuedPromptItem[] = []
const EMPTY_STASHED_ITEMS: PromptStashItem[] = []

export interface SelectionToolbarState {
  text: string
  messageId: string | null
  role: ChatQuoteRole
  codeLang: string | null
  position: ToolbarPosition
}

export interface EditResendSessionState {
  messageId: string
  previewText: string
  snapshotDraft: string
  snapshotAttachments: StagedAttachment[]
  snapshotPreviewUrls: Record<string, string>
  snapshotReferencedSessions: ChatSessionReference[]
  optimisticFallback?: EditResendOptimisticFallback
}

export interface ChatCapabilitiesSlice {
  isRemote?: boolean
  canUseAutoMode: boolean
  canUseTurboMode: boolean
}

export interface UseChatMessageActionsParams {
  activeSessionId: string | null
  activeSessionIdRef: MutableRefObject<string | null>
  activeSession: Session | null
  activeProject: Project | null
  projects: Project[]
  sessions: Session[]
  settings: PatchbaySettings | null
  messages: ChatMessage[]
  streaming: StreamingTurnState | undefined
  usageSummary: SessionUsageSummary | undefined
  isContextCompactedStale: boolean
  runningSessionSig: string
  isSending: boolean
  isCompacting: boolean
  caps: ChatCapabilitiesSlice
  scrollRef: RefObject<HTMLDivElement | null>
  chatMainRef: RefObject<HTMLDivElement | null>
  isNearBottomRef: MutableRefObject<boolean>
  showChatNotice: (tone: 'success' | 'error', message: string, autoHideMs?: number) => void
  bumpFocusSignal: () => void
  setSwitchModalOpen: (open: boolean) => void
  setExportOpen: (open: boolean) => void
}

export function useChatMessageActions(params: UseChatMessageActionsParams) {
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const reuseSeqRef = useRef(0)

  const {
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
  } = params

  const {
    selectSession,
    createSession,
    switchEmptySessionEngine,
    refreshWorkspace,
    updateSession,
    openSettingsTab,
    openWorktreeDialog,
    openWorktreeManager,
    activeProjectWorktrees
  } = useWorkspaceStore(
    useShallow((s) => ({
      selectSession: s.selectSession,
      createSession: s.createSession,
      switchEmptySessionEngine: s.switchEmptySessionEngine,
      refreshWorkspace: s.refreshWorkspace,
      updateSession: s.updateSession,
      openSettingsTab: s.openSettingsTab,
      openWorktreeDialog: s.openWorktreeDialog,
      openWorktreeManager: s.openWorktreeManager,
      activeProjectWorktrees: activeProject ? s.worktreesByProject[activeProject.id] : undefined
    }))
  )

  const activeSessionWorktreeBadge = useMemo(
    () =>
      activeSession ? resolveSessionWorktreeBadge(activeSession, activeProjectWorktrees) : null,
    [activeSession, activeProjectWorktrees]
  )

  const handleCopyActiveWorktreePath = useCallback(() => {
    const wtPath = activeSession?.worktreePath?.trim()
    if (!wtPath) return
    void copyToClipboard(wtPath).then((ok) => {
      showChatNotice(
        ok ? 'success' : 'error',
        ok ? `已复制 Worktree 路径：${wtPath}` : '复制 Worktree 路径失败：剪贴板不可用',
        2400
      )
    })
  }, [activeSession?.worktreePath, showChatNotice])

  const handleOpenActiveWorktreeManager = useCallback(() => {
    if (!activeProject || !shouldShowWorktreeEntriesForProject(activeProject)) return
    openWorktreeManager(activeProject.id)
  }, [activeProject, openWorktreeManager])

  const {
    modelsBySession,
    modelsByEngine,
    modelsLoadingByEngine,
    activeSessionSupportsSteerRaw,
    activeServiceTier,
    activeReasoningSummary,
    clearSessionEngineCache,
    setSessionCodexPrefs,
    loadSession,
    loadEngineModels,
    sendPrompt,
    steerTurn,
    setMode,
    abortTurn,
    triggerCompact,
    setMessageFeedback
  } = useChatStore(
    useShallow((s) => ({
      modelsBySession: s.modelsBySession,
      modelsByEngine: s.modelsByEngine,
      modelsLoadingByEngine: s.modelsLoadingByEngine,
      activeSessionSupportsSteerRaw: activeSessionId
        ? s.supportsSteerBySession[activeSessionId]
        : undefined,
      activeServiceTier: activeSessionId ? s.serviceTierBySession[activeSessionId] ?? null : null,
      activeReasoningSummary: activeSessionId
        ? s.reasoningSummaryBySession[activeSessionId] ?? null
        : null,
      clearSessionEngineCache: s.clearSessionEngineCache,
      setSessionCodexPrefs: s.setSessionCodexPrefs,
      loadSession: s.loadSession,
      loadEngineModels: s.loadEngineModels,
      sendPrompt: s.sendPrompt,
      steerTurn: s.steerTurn,
      setMode: s.setMode,
      abortTurn: s.abortTurn,
      triggerCompact: s.triggerCompact,
      setMessageFeedback: s.setMessageFeedback
    }))
  )

  const ensureRightVisible = useLayoutStore((s) => s.ensureRightVisible)
  const setWorkbenchActiveTab = useWorkbenchStore((s) => s.setActiveTab)
  const openSideChatWithQuote = useSideChatStore((s) => s.openWithQuote)

  // Selection toolbar & per-session quotes (shared store so RightWorkbench can attach quotes directly)
  const activeQuotesFromStore = useComposerQuoteStore((s) =>
    activeSessionId ? s.bySession[activeSessionId] : undefined
  )
  const activeQuoteFocusNonce = useComposerQuoteStore((s) =>
    activeSessionId ? s.focusNonceBySession[activeSessionId] ?? 0 : 0
  )
  const lastQuoteFocusNonceRef = useRef<{ sessionId: string | null; nonce: number }>({
    sessionId: activeSessionId,
    nonce: activeQuoteFocusNonce
  })
  useEffect(() => {
    const prev = lastQuoteFocusNonceRef.current
    if (prev.sessionId !== activeSessionId) {
      lastQuoteFocusNonceRef.current = { sessionId: activeSessionId, nonce: activeQuoteFocusNonce }
      return
    }
    if (activeQuoteFocusNonce > prev.nonce) {
      lastQuoteFocusNonceRef.current = { sessionId: activeSessionId, nonce: activeQuoteFocusNonce }
      bumpFocusSignal()
    }
  }, [activeSessionId, activeQuoteFocusNonce, bumpFocusSignal])

  // Per-session @referenced conversations (bound to real sessionIds)
  const [referencedSessionsBySession, setReferencedSessionsBySession] = useState<
    Record<string, ChatSessionReference[]>
  >({})
  const referencedSessionsBySessionRef = useRef<Record<string, ChatSessionReference[]>>({})
  referencedSessionsBySessionRef.current = referencedSessionsBySession

  const isPointerSelectingRef = useRef(false)
  const selectionCopyTimerRef = useRef<number | null>(null)
  const [selectionCopied, setSelectionCopied] = useState(false)
  const [selectionToolbar, setSelectionToolbar] = useState<SelectionToolbarState | null>(null)

  useEffect(() => {
    return () => {
      if (selectionCopyTimerRef.current !== null) {
        window.clearTimeout(selectionCopyTimerRef.current)
        selectionCopyTimerRef.current = null
      }
    }
  }, [])

  const activeQuotes = useMemo(() => activeQuotesFromStore ?? [], [activeQuotesFromStore])

  const activeReferencedSessions = useMemo(
    () => (activeSessionId ? referencedSessionsBySession[activeSessionId] ?? [] : []),
    [activeSessionId, referencedSessionsBySession]
  )

  const handleAddReferencedSession = useCallback(
    (ref: ChatSessionReference): boolean => {
      if (!activeSessionId || ref.sessionId === activeSessionId) return false
      const current = referencedSessionsBySessionRef.current[activeSessionId] ?? []
      if (current.some((item) => item.sessionId === ref.sessionId)) {
        bumpFocusSignal()
        return true
      }
      if (current.length >= 6) {
        pushToast({
          id: 'session-ref-limit',
          tone: 'warn',
          message: '单条消息最多同时引用 6 个历史对话',
          durationMs: 2400
        })
        bumpFocusSignal()
        return false
      }
      const nextList = [...current, ref]
      referencedSessionsBySessionRef.current = {
        ...referencedSessionsBySessionRef.current,
        [activeSessionId]: nextList
      }
      setReferencedSessionsBySession((prev) => {
        const cur = prev[activeSessionId] ?? []
        if (cur.some((item) => item.sessionId === ref.sessionId) || cur.length >= 6) return prev
        return { ...prev, [activeSessionId]: [...cur, ref] }
      })
      bumpFocusSignal()
      return true
    },
    [activeSessionId, bumpFocusSignal]
  )

  const handleRemoveReferencedSession = useCallback(
    (targetSessionId: string) => {
      if (!activeSessionId) return
      setReferencedSessionsBySession((prev) => {
        const cur = prev[activeSessionId]
        if (!cur) return prev
        const next = cur.filter((item) => item.sessionId !== targetSessionId)
        if (next.length === cur.length) return prev
        return { ...prev, [activeSessionId]: next }
      })
    },
    [activeSessionId]
  )

  const handleOpenReferencedSession = useCallback(
    (targetSessionId: string) => {
      const target = useWorkspaceStore.getState().sessions.find((s) => s.id === targetSessionId)
      if (!target) {
        pushToast({
          id: `session-ref-missing-${targetSessionId}`,
          tone: 'warn',
          message: '被引用的历史对话已被删除或不可访问',
          durationMs: 2600
        })
        return
      }
      void selectSession(targetSessionId)
    },
    [selectSession]
  )

  const handleAddQuoteToMainChat = useCallback(
    (quote: ChatQuoteItem) => {
      if (!activeSessionId) return
      useComposerQuoteStore.getState().addQuote(activeSessionId, quote)
      bumpFocusSignal()
    },
    [activeSessionId, bumpFocusSignal]
  )

  const handleRemoveMainQuote = useCallback(
    (quoteId: string) => {
      if (!activeSessionId) return
      useComposerQuoteStore.getState().removeQuote(activeSessionId, quoteId)
    },
    [activeSessionId]
  )

  const handleClearMainQuotes = useCallback(() => {
    if (!activeSessionId) return
    useComposerQuoteStore.getState().clearQuotes(activeSessionId)
  }, [activeSessionId])

  const captureChatSelection = useCallback((): SelectionToolbarState | null => {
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
  }, [scrollRef, chatMainRef])

  const syncSelectionToolbar = useCallback(() => {
    if (isPointerSelectingRef.current) return
    const captured = captureChatSelection()
    setSelectionCopied(false)
    setSelectionToolbar(captured)
  }, [captureChatSelection])

  const clearSelectionToolbar = useCallback(() => {
    setSelectionToolbar((prev) => (prev ? null : prev))
  }, [])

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

  const handleChatCopy = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (typeof window === 'undefined' || !scrollRef.current) return
      const payload = extractTableClipboardFromDomSelection(window.getSelection(), scrollRef.current)
      if (!payload) return
      e.preventDefault()
      e.clipboardData.setData('text/plain', payload.plainText)
      e.clipboardData.setData('text/html', payload.html)
    },
    [scrollRef]
  )

  const handleMessagesMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 0) {
      isPointerSelectingRef.current = true
      setSelectionToolbar(null)
    }
  }, [])

  const handleMessagesMouseUp = useCallback(() => {
    isPointerSelectingRef.current = false
    window.requestAnimationFrame(() => {
      syncSelectionToolbar()
    })
  }, [syncSelectionToolbar])

  const handleMessagesKeyUp = useCallback(() => {
    syncSelectionToolbar()
  }, [syncSelectionToolbar])

  // Composer draft, history, attachments
  const handleComposerError = useCallback(
    (msg: string) => {
      showChatNotice('error', msg)
    },
    [showChatNotice]
  )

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
    annotatedOriginById,
    stagingCount,
    stagingCountBySession,
    protectSubmittingAttachments,
    releaseSubmittingAttachments,
    restoreAttachments,
    replaceAttachments,
    replaceStagedAttachment,
    restoreOriginalAttachment,
    setAttachmentPreview,
    stageImageFiles,
    removeAttachment,
    handlePaste,
    history,
    pushHistory
  } = useSessionComposer(activeSessionId, handleComposerError, seededPromptHistory)

  const handleReplaceAttachment = useCallback(
    (
      oldAttachmentId: string,
      nextAttachment: StagedAttachment,
      nextPreviewUrl: string,
      ops: readonly AnnotationOp[]
    ) => {
      if (!activeSessionId) return
      replaceStagedAttachment(oldAttachmentId, nextAttachment, nextPreviewUrl, ops, activeSessionId)
    },
    [activeSessionId, replaceStagedAttachment]
  )

  const handleRestoreOriginalAttachment = useCallback(
    (annotatedAttachmentId: string) => {
      if (!activeSessionId) return
      restoreOriginalAttachment(annotatedAttachmentId, activeSessionId)
      pushToast({
        id: 'composer-attachment-restored',
        tone: 'info',
        message: '已还原为原图',
        durationMs: 1800
      })
    },
    [activeSessionId, restoreOriginalAttachment]
  )

  const attachmentAnnotation = useMemo(
    () => ({
      origins: annotatedOriginById as Record<string, AnnotatedAttachmentOrigin>,
      onReplace: handleReplaceAttachment,
      onRestore: handleRestoreOriginalAttachment
    }),
    [annotatedOriginById, handleReplaceAttachment, handleRestoreOriginalAttachment]
  )

  const promptTextRef = useRef(promptText)
  promptTextRef.current = promptText
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const previewUrlsRef = useRef(previewUrls)
  previewUrlsRef.current = previewUrls

  // Edit-and-resend state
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

  // Follow-up queue, prompt stash & drain controller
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
        const queuedRefs = item.referencedSessions?.length ? item.referencedSessions : undefined
        const textToSend =
          item.text.trim() ||
          (queuedRefs && !item.attachments?.length
            ? '请结合引用的历史对话上下文协助处理'
            : item.attachments?.length
              ? '请查看附带的图片'
              : '')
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
          attachments: item.attachments && item.attachments.length > 0 ? item.attachments : undefined,
          referencedSessionIds: queuedRefs ? queuedRefs.map((ref) => ref.sessionId) : undefined,
          referencedSessions: queuedRefs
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

    const initialState = useChatStore.getState()
    controller.syncRunningSessions(initialState.sendingBySession)
    controller.syncCompactingSessions(initialState.compactingBySession)

    const unsubChatMaps = useChatStore.subscribe((next, prev) => {
      if (next.sendingBySession !== prev.sendingBySession) {
        controller.syncRunningSessions(next.sendingBySession)
        setPendingNextTurnModelBySession((cur) => {
          const keys = Object.keys(cur)
          if (keys.length === 0) return cur
          let changed = false
          const trimmed: Record<string, PendingNextTurnModelState> = {}
          for (const sid of keys) {
            if (next.sendingBySession[sid]) {
              trimmed[sid] = cur[sid]!
            } else {
              changed = true
            }
          }
          return changed ? trimmed : cur
        })
      }
      if (next.compactingBySession !== prev.compactingBySession) {
        controller.syncCompactingSessions(next.compactingBySession)
      }
    })

    return () => {
      unsubChatMaps()
      unsubEvents()
      unsubTransportChange()
      unsubSnapshot?.()
    }
  }, [activeSessionIdRef])

  useEffect(() => {
    setInterruptingQueueItemId(null)
    setSteeringQueueItemId(null)
    setSteeringInFlight(false)
  }, [activeSessionId])

  // Collaboration mode & mid-turn model switch state
  const [collaborationModeBySession, setCollaborationModeBySession] = useState<
    Record<string, string>
  >({})
  const [pendingNextTurnModelBySession, setPendingNextTurnModelBySession] = useState<
    Record<string, PendingNextTurnModelState>
  >({})

  const activeModelPendingNextTurn = Boolean(
    activeSessionId && isSending && pendingNextTurnModelBySession[activeSessionId]
  )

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

  const targetEngineModelsByEngine = useMemo<Record<EngineId, ModelOption[]>>(
    () => ({
      agy: collectKnownModelsForEngine('agy', sessions, modelsBySession, modelsByEngine),
      codex: collectKnownModelsForEngine('codex', sessions, modelsBySession, modelsByEngine),
      workbuddy: collectKnownModelsForEngine('workbuddy', sessions, modelsBySession, modelsByEngine)
    }),
    [sessions, modelsBySession, modelsByEngine]
  )

  const targetEngineModels = useMemo<ModelOption[]>(() => {
    if (!activeSession) return []
    const defaultTarget: EngineId = activeSession.engine === 'agy' ? 'codex' : 'agy'
    return targetEngineModelsByEngine[defaultTarget]
  }, [activeSession, targetEngineModelsByEngine])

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

  const handleAnalyzeContextInSideChat = useCallback(() => {
    if (!activeSession) return
    const effectiveAutoCompact = resolveEffectiveAutoCompactPolicy(
      settings?.autoCompact,
      activeSession.engine,
      activeSession.model
    )
    const liveUsage = useChatStore.getState().liveUsageBySession[activeSession.id]
    const contextUsed = liveUsage?.contextUsed ?? usageSummary?.latestContextUsed ?? null
    const contextWindow = liveUsage?.contextWindow ?? usageSummary?.latestContextWindow ?? null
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
    isContextCompactedStale,
    usageSummary,
    messages.length
  ])

  const nextActionableCandidate = useMemo(
    () =>
      selectNextActionableSession(sessions, activeSession?.id ?? null, {
        sendingBySession: decodeTruthyIdSig(runningSessionSig)
      }),
    [sessions, activeSession?.id, runningSessionSig]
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
      referencedSessionsOverride?: ChatSessionReference[]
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
      (targetSession ? useComposerQuoteStore.getState().bySession[targetSession.id] ?? [] : [])
    const sessionRefs =
      opts?.referencedSessionsOverride ??
      (targetSession ? referencedSessionsBySessionRef.current[targetSession.id] ?? [] : [])
    const targetIsSending = targetSession
      ? Boolean(useChatStore.getState().sendingBySession[targetSession.id])
      : isSending
    const targetStagingCount = targetSession
      ? stagingCountBySession[targetSession.id] ?? 0
      : stagingCount
    if (
      !targetSession ||
      (!opts?.allowDuringCompactAndSend && compactAndSendingRef.current) ||
      (!rawDraft.trim() &&
        targetAttachments.length === 0 &&
        sessionQuotes.length === 0 &&
        sessionRefs.length === 0) ||
      targetIsSending ||
      targetStagingCount > 0
    ) {
      return false
    }
    const sessionId = targetSession.id
    const submittedRaw = rawDraft
    const submittedQuotes = [...sessionQuotes]
    const submittedRefs = [...sessionRefs]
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
        : submittedRaw.trim() ||
          (submittedRefs.length > 0 && targetAttachments.length === 0
            ? '请结合引用的历史对话上下文协助处理'
            : '请查看附带的图片')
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
      useComposerQuoteStore.getState().clearQuotes(sessionId)
    }
    if (submittedRefs.length > 0) {
      setReferencedSessionsBySession((prev) => {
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
      referencedSessionIds:
        submittedRefs.length > 0 ? submittedRefs.map((ref) => ref.sessionId) : undefined,
      referencedSessions: submittedRefs.length > 0 ? submittedRefs : undefined,
      rewindFromMessageId
    })
    if (!ok) {
      setPromptText((prev) => (prev === '' ? submittedRaw : prev), sessionId)
      if (submittedQuotes.length > 0) {
        const existing = useComposerQuoteStore.getState().bySession[sessionId] ?? []
        useComposerQuoteStore.getState().setQuotes(sessionId, [...submittedQuotes, ...existing])
      }
      if (submittedRefs.length > 0) {
        setReferencedSessionsBySession((prev) => {
          const existing = prev[sessionId] ?? []
          const seen = new Set(existing.map((r) => r.sessionId))
          const merged = [...submittedRefs.filter((r) => !seen.has(r.sessionId)), ...existing]
          return { ...prev, [sessionId]: merged.slice(0, 6) }
        })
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
      sessionOverride?: Session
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
        ...(opts?.quotesOverride ?? useComposerQuoteStore.getState().bySession[sessionId] ?? [])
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
        useComposerQuoteStore.getState().clearQuotes(sessionId)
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
    [activeSession, activeSessionIdRef, pushHistory, setPromptText]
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
    const currentQuotes = useComposerQuoteStore.getState().bySession[sessionId] ?? []
    const currentRefs = referencedSessionsBySessionRef.current[sessionId] ?? []
    if (
      !promptTextRef.current.trim() &&
      attachmentsRef.current.length === 0 &&
      currentQuotes.length === 0 &&
      currentRefs.length === 0
    ) {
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
    const capturedRefs = [...currentRefs]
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
            referencedSessionsOverride: capturedRefs,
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
    const submittedQuotes = [...(useComposerQuoteStore.getState().bySession[sessionId] ?? [])]
    const submittedRefs = [...(referencedSessionsBySessionRef.current[sessionId] ?? [])]
    const currentAttachments = [...attachments]
    if (
      !rawTrimmed &&
      currentAttachments.length === 0 &&
      submittedQuotes.length === 0 &&
      submittedRefs.length === 0
    ) {
      return
    }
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
      : submittedRefs.length > 0 && currentAttachments.length === 0
        ? '请结合引用的历史对话上下文协助处理'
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
        useComposerQuoteStore.getState().clearQuotes(sessionId)
      }
      if (submittedRefs.length > 0) {
        setReferencedSessionsBySession((prev) => {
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

    if (isCompacting || submittedRefs.length > 0) {
      const { item } = useFollowUpQueueStore.getState().enqueue(sessionId, {
        text,
        attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
        referencedSessions: submittedRefs.length > 0 ? submittedRefs : undefined
      })
      if (item) {
        clearComposerDraft()
      }
      pushToast({
        id: isCompacting
          ? `turn-steer-compacting-${sessionId}`
          : `turn-steer-session-refs-queued-${sessionId}`,
        tone: 'info',
        message: isCompacting
          ? COMPACTING_STEER_QUEUE_TOAST
          : '包含引用对话的追问已加入待发队列，当前轮完成后将完整注入上下文发送',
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
            const existing = useComposerQuoteStore.getState().bySession[sessionId] ?? []
            useComposerQuoteStore.getState().setQuotes(sessionId, [...submittedQuotes, ...existing])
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
    isNearBottomRef,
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
      const existingItem = (useFollowUpQueueStore.getState().itemsBySession[sessionId] ?? []).find(
        (item) => item.id === itemId
      )
      if (!existingItem) return
      const existingRefs = existingItem.referencedSessions?.length
        ? existingItem.referencedSessions
        : undefined
      if (existingRefs) {
        const latestChatState = useChatStore.getState()
        if (
          latestChatState.sendingBySession[sessionId] ||
          latestChatState.compactingBySession[sessionId]
        ) {
          pushToast({
            id: `queue-steer-session-refs-${sessionId}`,
            tone: 'info',
            message: '该排队消息包含引用对话上下文，暂不支持运行中补充，将在当前轮完成后自动发送',
            durationMs: 3000
          })
          return
        }
      }
      const removed = useFollowUpQueueStore.getState().removeItem(sessionId, itemId)
      if (!removed) return
      const removedRefs = removed.referencedSessions?.length ? removed.referencedSessions : undefined
      const fallbackText =
        removed.text ||
        (removedRefs && !removed.attachments?.length
          ? '请结合引用的历史对话上下文协助处理'
          : '请查看附带的图片')
      if (removedRefs) {
        setSteeringQueueItemId(itemId)
        try {
          drainControllerRef.current?.markSessionRunning(sessionId)
          const ok = await sendPrompt({
            sessionId,
            text: fallbackText,
            mode: activeSession.mode,
            model: removed.model ?? activeSession.model,
            ...(removed.thoughtLevel ? { thoughtLevel: removed.thoughtLevel } : {}),
            attachments: removed.attachments,
            referencedSessionIds: removedRefs.map((ref) => ref.sessionId),
            referencedSessions: removedRefs
          })
          if (!ok) {
            useFollowUpQueueStore.getState().prependItem(sessionId, removed)
          }
        } finally {
          setSteeringQueueItemId((cur) => (cur === itemId ? null : cur))
        }
        return
      }
      setSteeringQueueItemId(itemId)
      try {
        const res = await steerTurn({
          sessionId,
          text: fallbackText,
          attachments: removed.attachments
        })
        if (res.accepted) {
          isNearBottomRef.current = true
          pushHistory(fallbackText, sessionId)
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
            text: fallbackText,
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
      isNearBottomRef,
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
    const submittedQuotes = [...(useComposerQuoteStore.getState().bySession[sessionId] ?? [])]
    const submittedRefs = [...(referencedSessionsBySessionRef.current[sessionId] ?? [])]
    const currentAttachments = [...attachments]
    if (
      !rawTrimmed &&
      currentAttachments.length === 0 &&
      submittedQuotes.length === 0 &&
      submittedRefs.length === 0
    ) {
      return
    }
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
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
      referencedSessions: submittedRefs.length > 0 ? submittedRefs : undefined
    })
    if (!item) return

    setPromptText((prev) => (prev === submittedRaw ? '' : prev), sessionId)
    if (submittedQuotes.length > 0) {
      useComposerQuoteStore.getState().clearQuotes(sessionId)
    }
    if (submittedRefs.length > 0) {
      setReferencedSessionsBySession((prev) => {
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
      bumpFocusSignal()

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
    [activeSession, bumpFocusSignal, setPromptText, replaceAttachments]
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

  // Session mode, model, Codex prefs, engine switch, compact, export, slash commands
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
      isSending: Boolean(useChatStore.getState().sendingBySession[sessionId]),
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
      if (!mountedRef.current) return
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
      if (!mountedRef.current) return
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
      clearSessionEngineCache(activeSession.id)
      void loadEngineModels(targetEngine)
      bumpFocusSignal()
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

  const exportingRef = useRef(false)

  const handleExport = useCallback(
    async (saveToDisk: boolean, exportOpts: ChatExportOptions) => {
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
    },
    [activeSession, activeSessionIdRef, messages.length, showChatNotice]
  )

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
    if (!mountedRef.current) return
    await selectSession(result.newSession.id)
    if (!mountedRef.current) return
    setSwitchModalOpen(false)
    if (opts.autoSend) {
      const promptToRun = opts.initialPrompt || DEFAULT_SWITCH_CONTINUATION_PROMPT
      const ok = await sendPrompt({
        sessionId: result.newSession.id,
        text: promptToRun,
        mode: result.newSession.mode,
        model: result.newSession.model
      })
      if (!mountedRef.current) return
      if (!ok) {
        setPromptText(promptToRun, result.newSession.id)
      }
    } else if (opts.initialPrompt) {
      setPromptText(opts.initialPrompt, result.newSession.id)
    }
  }

  // Prompt draft replacement, edit-resend, fork & feedback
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
      bumpFocusSignal()
    },
    [activeSessionId, bumpFocusSignal, replaceAttachments, setPromptText]
  )

  const handleSelectStarterPrompt = useCallback(
    (prompt: string) => {
      void applyPromptWithDraftConfirm(prompt)
    },
    [applyPromptWithDraftConfirm]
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
    if (existing.snapshotReferencedSessions.length > 0) {
      setReferencedSessionsBySession((prev) => ({
        ...prev,
        [activeSessionId]: existing.snapshotReferencedSessions
      }))
    } else {
      setReferencedSessionsBySession((prev) => {
        if (!prev[activeSessionId]?.length) return prev
        const next = { ...prev }
        delete next[activeSessionId]
        return next
      })
    }
    bumpFocusSignal()
  }, [activeSessionId, bumpFocusSignal, replaceAttachments, setPromptText])

  const handleReusePrompt = useCallback(
    (msg: ChatMessage) => {
      const targetSessionId = activeSessionId
      if (!targetSessionId || msg.role !== 'user') return
      const reuseSeq = ++reuseSeqRef.current
      const isReuseStale = () =>
        !mountedRef.current ||
        reuseSeqRef.current !== reuseSeq ||
        activeSessionIdRef.current !== targetSessionId
      void (async () => {
        const currentText = promptTextRef.current.trim()
        const currentAtts = attachmentsRef.current
        const currentRefs = referencedSessionsBySessionRef.current[targetSessionId] ?? []
        const nextText = msg.content
        const nextAttPaths = (msg.attachments ?? []).map((a) => a.absPath)
        const currentAttPaths = currentAtts.map((a) => a.absPath)
        const attachmentsDiffer =
          currentAttPaths.length !== nextAttPaths.length ||
          currentAttPaths.some((p, i) => p !== nextAttPaths[i])
        const nextRefIds = (msg.referencedSessions ?? [])
          .filter((r) => r.sessionId !== targetSessionId)
          .map((r) => r.sessionId)
        const currentRefIds = currentRefs.map((r) => r.sessionId)
        const refsDiffer =
          currentRefIds.length !== nextRefIds.length ||
          currentRefIds.some((id, i) => id !== nextRefIds[i])
        const hasDraftToProtect =
          (currentText.length > 0 || currentAtts.length > 0 || currentRefs.length > 0) &&
          (currentText !== nextText.trim() || attachmentsDiffer || refsDiffer)
        if (hasDraftToProtect) {
          const confirmed = await confirmAction({
            title: '替换当前草稿？',
            message: '输入框中已有未发送的内容或附件，是否替换为选中的历史消息进行编辑重发？',
            confirmLabel: '替换并编辑重发',
            cancelLabel: '保留当前草稿',
            tone: 'primary'
          })
          if (!confirmed || isReuseStale()) return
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
        const snapshotReferencedSessions = existingEdit
          ? existingEdit.snapshotReferencedSessions
          : [...currentRefs]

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
        const shouldAbortActiveTurn = Boolean(
          useChatStore.getState().sendingBySession[targetSessionId]
        )

        setPromptText(nextText, targetSessionId)
        replaceAttachments(targetSessionId, keptAttachments, initialPreviews)
        if (msg.referencedSessions && msg.referencedSessions.length > 0) {
          setReferencedSessionsBySession((prev) => ({
            ...prev,
            [targetSessionId]: msg.referencedSessions!.filter((r) => r.sessionId !== targetSessionId)
          }))
        } else {
          setReferencedSessionsBySession((prev) => {
            if (!prev[targetSessionId]?.length) return prev
            const next = { ...prev }
            delete next[targetSessionId]
            return next
          })
        }
        setEditResendBySession((prev) => ({
          ...prev,
          [targetSessionId]: {
            messageId: msg.id,
            previewText: nextText.trim().slice(0, 80),
            snapshotDraft,
            snapshotAttachments,
            snapshotPreviewUrls,
            snapshotReferencedSessions,
            optimisticFallback
          }
        }))
        bumpFocusSignal()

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
              if (!mountedRef.current || reuseSeqRef.current !== reuseSeq) return
              if (typeof dataUrl === 'string' && dataUrl) {
                setAttachmentPreview(att.id, dataUrl)
              } else if (dataUrl === null) {
                if (activeSessionIdRef.current !== targetSessionId) return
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
            if (mountedRef.current && msg.id.startsWith(OPTIMISTIC_USER_PREFIX)) {
              await loadSession(targetSessionId).catch(() => undefined)
            }
          } catch (err) {
            const errMsg = `中止当前回合失败：${err instanceof Error ? err.message : String(err)}`
            if (!mountedRef.current || activeSessionIdRef.current !== targetSessionId) {
              pushToast({ tone: 'error', message: errMsg })
            } else {
              showChatNotice('error', errMsg)
            }
          }
        }
      })()
    },
    [
      abortTurn,
      activeSessionId,
      activeSessionIdRef,
      bumpFocusSignal,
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
          if (mountedRef.current) {
            setForkingMessageId(null)
          }
        }
      })()
    },
    [activeSessionId, activeSessionIdRef, refreshWorkspace, selectSession]
  )

  const handleForkToWorktreeFromMessage = useCallback(
    (messageId: string) => {
      if (!activeSessionId || !activeProject || activeProject.vcsType !== 'git') return
      if (caps.isRemote) {
        pushToast({
          tone: 'warn',
          message: '远程连接模式下禁止在主机新建 Worktree，请在主机端操作'
        })
        return
      }
      if (activeProject.rootPathMissing) {
        pushToast({
          tone: 'warn',
          message: '项目路径不存在，请先重新定位项目路径'
        })
        return
      }
      openWorktreeDialog({
        mode: 'fork-session',
        projectId: activeProject.id,
        sourceSessionId: activeSessionId,
        upToMessageId: messageId
      })
    },
    [activeProject, activeSessionId, caps.isRemote, openWorktreeDialog]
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

  const cleanupRemovedSessions = useCallback((removedIds: string[]) => {
    if (removedIds.length === 0) return
    for (const removedId of removedIds) {
      evictSessionAttachmentPreviews(removedId)
      drainControllerRef.current?.resetSessionTracking(removedId)
    }
    const omitRemoved = <T>(prev: Record<string, T>): Record<string, T> => {
      let changed = false
      const next: Record<string, T> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (removedIds.includes(k)) {
          changed = true
        } else {
          next[k] = v
        }
      }
      return changed ? next : prev
    }
    useComposerQuoteStore.getState().omitSessions(removedIds)
    setReferencedSessionsBySession((prev) => {
      const removedSet = new Set(removedIds)
      let changed = false
      const next: Record<string, ChatSessionReference[]> = {}
      for (const [k, list] of Object.entries(prev)) {
        if (removedSet.has(k)) {
          changed = true
          continue
        }
        const filtered = list.filter((ref) => !removedSet.has(ref.sessionId))
        if (filtered.length !== list.length) {
          changed = true
          if (filtered.length > 0) next[k] = filtered
        } else {
          next[k] = list
        }
      }
      return changed ? next : prev
    })
    setEditResendBySession(omitRemoved)
    setCollaborationModeBySession(omitRemoved)
    setPendingNextTurnModelBySession(omitRemoved)
  }, [])

  return {
    // Composer & drafts
    promptText,
    setPromptText,
    attachments,
    previewUrls,
    annotatedOrigins: annotatedOriginById,
    handleReplaceAttachment,
    handleRestoreOriginalAttachment,
    attachmentAnnotation,
    stagingCount,
    stageImageFiles,
    removeAttachment,
    handlePaste,
    history,
    pushHistory,
    pushHistoryRef,
    drainControllerRef,
    cleanupRemovedSessions,
    // Selection & quotes
    activeQuotes,
    activeReferencedSessions,
    handleAddReferencedSession,
    handleRemoveReferencedSession,
    handleOpenReferencedSession,
    selectionToolbar,
    selectionCopied,
    isPointerSelectingRef,
    captureChatSelection,
    syncSelectionToolbar,
    clearSelectionToolbar,
    dismissSelectionToolbar,
    handleAddQuoteToMainChat,
    handleRemoveMainQuote,
    handleClearMainQuotes,
    handleToolbarAddToChat,
    handleToolbarAskInSideChat,
    handleToolbarCopySelection,
    handleChatCopy,
    handleMessagesMouseDown,
    handleMessagesMouseUp,
    handleMessagesKeyUp,
    // Edit-resend, fork, feedback
    activeEditResend,
    activeEditResendStats,
    handleCancelEditResend,
    handleReusePrompt,
    forkingMessageId,
    handleForkFromMessage,
    handleForkToWorktreeFromMessage,
    handleSetMessageFeedback,
    // Queue, stash, steer, send
    activeQueuedItems,
    activeQueuePaused,
    activeStashedItems,
    activeSessionSupportsSteer,
    steeringInFlight,
    steeringQueueItemId,
    interruptingQueueItemId,
    compactAndSendingSessionId,
    nextActionableLabel,
    handleSend,
    handleSendAndMoveOn,
    handleBtwSubmit,
    handleCompactAndSend,
    handleSteerCurrentTurn,
    handleSteerQueueItem,
    handleEnqueueFollowUp,
    handleUpdateQueueItem,
    handleUpdateQueueItemOptions,
    handleStashDraft,
    handlePopStashItem,
    handleRemoveStashItem,
    handleRemoveQueueItem,
    handleMoveQueueItem,
    handleClearQueue,
    handleResumeQueue,
    handleInterruptAndSendQueueItem,
    // Session controls & models
    availableModels,
    activeEngineModelsLoading,
    targetEngineModels,
    targetEngineModelsByEngine,
    activeModelPendingNextTurn,
    activeServiceTier,
    activeReasoningSummary,
    activeCollaborationMode,
    canSwitchEngineDirectly,
    hasConversation,
    handleEnsureActiveEngineModels,
    handleRefreshActiveEngineModels,
    handleCollaborationModeChange,
    handlePinnedSkillChange,
    handleAnalyzeContextInSideChat,
    handleModeChange,
    handleModelChange,
    handleServiceTierChange,
    handleReasoningSummaryChange,
    handleSwitchEmptyEngine,
    handleTriggerCompact,
    handleExport,
    handleSlashCommand,
    handleEngineSwitched,
    handleCopyActiveProjectPath,
    handleOpenActiveProjectVcs,
    handleSelectStarterPrompt,
    activeSessionWorktreeBadge,
    handleCopyActiveWorktreePath,
    handleOpenActiveWorktreeManager
  }
}
