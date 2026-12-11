import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { EngineId, RateLimitInfo } from '@shared/events'
import type {
  PatchbaySettings,
  Project,
  Session,
  SessionLineage
} from '@shared/types'
import { useChatStore } from '../../stores/chatStore'
import { useHandoffStore } from '../../stores/handoffStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkbenchStore } from '../../stores/workbenchStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import {
  classifySessionDiffRefreshTrigger,
  LIVE_DIFF_REFRESH_DEBOUNCE_MS,
  shouldCaptureChatSearchShortcut,
  summarizePendingSessionDiffs
} from '../../utils/chatPaneHelpers'
import { applyPinnedSkillToPrompt } from '../../utils/collaborationModes'
import {
  appendReviewMarkdownToDraft,
  diffReviewCommentsStore,
  formatDiffReviewCommentsMarkdown,
  useDiffReviewCommentsStore
} from '../../utils/diffReviewCommentsStore'
import {
  useFollowUpQueueStore,
  type createFollowUpDrainController
} from '../../utils/followUpQueueStore'
import { pushModalEscape } from '../../utils/modalEscapeStack'
import { hasBlockingModalOpen } from '../../utils/modalOverlay'
import { usePromptStashStore } from '../../utils/promptStashStore'
import { useSideChatStore } from '../../utils/sideChatStore'
import { useSubagentPanelStore } from '../../utils/subagentPanelStore'

export interface UseChatShortcutsParams {
  activeSessionId: string | null
  activeSessionIdRef: MutableRefObject<string | null>
  activeSession: Session | null
  activeProject: Project | null
  selectedProjectId: string | null
  sessions: Session[]
  settings: PatchbaySettings | null
  workspaceLoading: boolean
  isSending: boolean
  usageSummaryTurnCount: number | undefined
  recoverableErrorOccurredAt: number | undefined
  scrollRef: RefObject<HTMLDivElement | null>
  isPointerSelectingRef: MutableRefObject<boolean>
  syncSelectionToolbar: () => void
  clearSelectionToolbar: () => void
  searchOpen: boolean
  openSearch: () => void
  closeSearch: () => void
  setPromptText: (next: string | ((prev: string) => string), target?: string) => void
  pushHistoryRef: MutableRefObject<(prompt: string, target?: string) => void>
  drainControllerRef: MutableRefObject<ReturnType<typeof createFollowUpDrainController> | null>
  cleanupRemovedSessions: (removedIds: string[]) => void
  clearChatNotice: () => void
  bumpFocusSignal: () => void
  setSessionHydratedForId: Dispatch<SetStateAction<string | null>>
  onResetShellPopovers: () => void
}

export function useChatShortcuts(params: UseChatShortcutsParams) {
  const {
    activeSessionId,
    activeSessionIdRef,
    activeSession,
    activeProject,
    selectedProjectId,
    sessions,
    settings,
    workspaceLoading,
    isSending,
    usageSummaryTurnCount,
    recoverableErrorOccurredAt,
    scrollRef,
    isPointerSelectingRef,
    syncSelectionToolbar,
    clearSelectionToolbar,
    searchOpen,
    openSearch,
    closeSearch,
    setPromptText,
    pushHistoryRef,
    drainControllerRef,
    cleanupRemovedSessions,
    clearChatNotice,
    bumpFocusSignal,
    setSessionHydratedForId,
    onResetShellPopovers
  } = params

  const selectProject = useWorkspaceStore((s) => s.selectProject)
  const { activeSessionRateLimit, loadSession, sendPrompt } = useChatStore(
    useShallow((s) => ({
      activeSessionRateLimit: activeSessionId ? s.rateLimitBySession[activeSessionId] : undefined,
      loadSession: s.loadSession,
      sendPrompt: s.sendPrompt
    }))
  )
  const { openDiffTab, refreshSessionDiffs, activeSessionDiffs } = useWorkbenchStore(
    useShallow((s) => ({
      openDiffTab: s.openDiffTab,
      refreshSessionDiffs: s.refreshSessionDiffs,
      activeSessionDiffs: activeSessionId ? s.sessionDiffsBySession[activeSessionId] : undefined
    }))
  )
  const loadSessionHandoffs = useHandoffStore((s) => s.loadSessionHandoffs)
  const closeHandoffDrawer = useHandoffStore((s) => s.closeHandoffDrawer)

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

  // Global document/window listeners for text-selection floating toolbar
  useEffect(() => {
    const onSelectionChange = () => {
      if (isPointerSelectingRef.current) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        clearSelectionToolbar()
        return
      }
      const scrollEl = scrollRef.current
      if (
        !scrollEl ||
        sel.rangeCount === 0 ||
        !scrollEl.contains(sel.getRangeAt(0).commonAncestorContainer)
      ) {
        clearSelectionToolbar()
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
      clearSelectionToolbar()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        clearSelectionToolbar()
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
  }, [clearSelectionToolbar, isPointerSelectingRef, scrollRef, syncSelectionToolbar])

  // Session hydration & reset on activeSessionId change (race-safe cancellation)
  useEffect(() => {
    clearChatNotice()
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
      onResetShellPopovers()
    }
    return () => {
      cancelled = true
    }
  }, [
    activeSessionId,
    loadSession,
    loadSessionHandoffs,
    closeHandoffDrawer,
    clearChatNotice,
    setSessionHydratedForId,
    onResetShellPopovers
  ])

  // Synchronously prune persisted queues, stashes, side-chat bindings & caches when sessions are deleted
  const prevValidSessionIdsRef = useRef<Set<string>>(new Set())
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
    if (removedIds.length > 0) {
      cleanupRemovedSessions(removedIds)
    }
  }, [settings, workspaceLoading, sessions, cleanupRemovedSessions])

  // Session lineage fetch
  const [lineage, setLineage] = useState<SessionLineage | null>(null)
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

  // Pending session diff review strip state & live event refresh
  const [sessionChangesExpanded, setSessionChangesExpanded] = useState(false)
  const [openingReviewPath, setOpeningReviewPath] = useState<string | null>(null)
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

  // Diff review comments bridge (RightWorkbench / Detached Window -> Main Composer)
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
      bumpFocusSignal()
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
    if (
      chatState.sendingBySession[targetSession.id] ||
      chatState.compactingBySession[targetSession.id]
    ) {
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
  }, [
    activeSessionIdRef,
    bumpFocusSignal,
    drainControllerRef,
    pendingDiffReviewAction,
    pushHistoryRef,
    sendPrompt,
    setPromptText
  ])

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

  // Engine quota / rate limit tracking
  const [engineRateLimitByEngine, setEngineRateLimitByEngine] = useState<
    Partial<Record<EngineId, { rateLimit: RateLimitInfo | null; updatedAt: number }>>
  >({})
  const sessionRateLimitUpdatedAtRef = useRef<
    Record<string, { value: RateLimitInfo | undefined; at: number }>
  >({})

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
        const next: Partial<
          Record<EngineId, { rateLimit: RateLimitInfo | null; updatedAt: number }>
        > = {}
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
  }, [
    quotaSessionId,
    quotaSessionEngine,
    usageSummaryTurnCount,
    isSending,
    recoverableErrorOccurredAt
  ])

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

  return {
    lineage,
    pendingDiffsSummary,
    sessionChangesExpanded,
    setSessionChangesExpanded,
    openingReviewPath,
    handleOpenReviewFile,
    handlePopoutReviewWindow,
    activeProjectReviewComments,
    handleInsertProjectDiffReviewComments,
    handleSendProjectDiffReviewComments,
    activeRateLimit
  }
}
