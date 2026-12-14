import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { QuickApprovalRuleDraft } from '@shared/approvalRules'
import type {
  ChatMessage,
  PendingApproval,
  Project,
  Session
} from '@shared/types'
import { useChatStore, type ChatState, type StreamingTurnState } from '../../stores/chatStore'
import { confirmAction } from '../../stores/dialogStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import {
  findActivePendingQuestions,
  type ParsedAgentQuestion
} from '../../utils/agentQuestionHelpers'
import {
  findLatestUserMessage,
  pruneRecordByAllowedKeys,
  resolveCanResumeSession,
  resolveTrailingRetryContext,
  type TrailingRetryContext
} from '../../utils/chatPaneHelpers'
import { OPTIMISTIC_USER_PREFIX } from '../../utils/chatStoreFactory'
import type {
  createFollowUpDrainController,
  QueuePauseState
} from '../../utils/followUpQueueStore'

type RecoverableErrorState = ChatState['recoverableErrorBySession'][string]
type StalledSessionState = ChatState['stalledBySession'][string]

export interface UseChatApprovalFlowParams {
  activeSessionId: string | null
  activeSessionIdRef: MutableRefObject<string | null>
  activeSession: Session | null
  activeProject: Project | null
  messages: ChatMessage[]
  streaming: StreamingTurnState | undefined
  streamingParsedQuestions: ParsedAgentQuestion[]
  approvals: PendingApproval[]
  isSending: boolean
  isResuming: boolean
  isCompacting: boolean
  sessionError: string | null
  recoverableError: RecoverableErrorState | null
  activeStall: StalledSessionState | null
  activeQueuedItemsCount: number
  activeQueuePaused: QueuePauseState | null
  isRemote: boolean
  canModifyHostSettings: boolean
  isNearBottomRef: MutableRefObject<boolean>
  drainControllerRef: MutableRefObject<ReturnType<typeof createFollowUpDrainController> | null>
  showChatNotice: (tone: 'success' | 'error', message: string, autoHideMs?: number) => void
  pushHistory: (prompt: string, target?: string) => void
}

export function resolveRecoverableErrorKindLabel(
  recoverableError: RecoverableErrorState | null | undefined
): string {
  return recoverableError?.code === 'process-exited'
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
}

export function useChatApprovalFlow(params: UseChatApprovalFlowParams) {
  const {
    activeSessionId,
    activeSessionIdRef,
    activeSession,
    activeProject,
    messages,
    streaming,
    streamingParsedQuestions,
    approvals,
    isSending,
    isResuming,
    isCompacting,
    sessionError,
    recoverableError,
    activeStall,
    activeQueuedItemsCount,
    activeQueuePaused,
    isRemote,
    canModifyHostSettings,
    isNearBottomRef,
    drainControllerRef,
    showChatNotice,
    pushHistory
  } = params

  const {
    respondApproval,
    respondUserInput,
    abortTurn,
    forceStopSession,
    dismissStall,
    resumeSession,
    loadSession,
    sendPrompt
  } = useChatStore(
    useShallow((s) => ({
      respondApproval: s.respondApproval,
      respondUserInput: s.respondUserInput,
      abortTurn: s.abortTurn,
      forceStopSession: s.forceStopSession,
      dismissStall: s.dismissStall,
      resumeSession: s.resumeSession,
      loadSession: s.loadSession,
      sendPrompt: s.sendPrompt
    }))
  )

  // Per-request approval decision / whitelist / deny-all state
  const [respondingApprovalIds, setRespondingApprovalIds] = useState<
    Record<string, 'allow' | 'deny'>
  >({})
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

  // Watchdog / error / unanswered retry state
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

  useEffect(() => {
    setDismissedErrorKey(null)
    setDismissedUnansweredKey(null)
    setExpandedApprovalIds({})
  }, [activeSessionId])

  useEffect(() => {
    setExpandedApprovalIds((prev) =>
      pruneRecordByAllowedKeys(
        prev,
        approvals.map((a) => a.requestId)
      )
    )
  }, [approvals])

  // Interactive Ask-Question Dock state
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

  const hasStreaming = Boolean(streaming)
  const activePendingQuestions = useMemo(
    () =>
      findActivePendingQuestions(messages, {
        isSending,
        hasStreaming
      }),
    [messages, isSending, hasStreaming]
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
    [activeSession, drainControllerRef, isNearBottomRef, isSending, pushHistory, sendPrompt]
  )

  // Error & unanswered retry derivations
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

  const trailingRetryContext = useMemo(() => resolveTrailingRetryContext(messages), [messages])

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

  const errorRetryTarget =
    trailingRetryContext ?? (visibleErrorText ? latestAssistantRetryTarget : null)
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
      trailingRetryContext.reason !== 'aborted' &&
      (!currentUnansweredKey || dismissedUnansweredKey !== currentUnansweredKey)
  )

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
    if (!activeSessionId || activeQueuedItemsCount === 0 || activeQueuePaused) return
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
    activeQueuedItemsCount,
    activeQueuePaused,
    approvals.length,
    drainControllerRef,
    recoverableError,
    sessionError,
    trailingRetryContext?.reason
  ])

  const errorKindLabel = resolveRecoverableErrorKindLabel(recoverableError)

  // Approval actions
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
      if (!activeSession || isRemote || !canModifyHostSettings) return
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
    [activeSession, activeProject, isRemote, canModifyHostSettings, respondApproval, showChatNotice]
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
  }, [activeSession, activeSessionIdRef, approvals, respondApproval, showChatNotice])

  // Turn abort, force stop, watchdog recovery & retry actions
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
  }, [activeSession, activeSessionIdRef, abortTurn, drainControllerRef, showChatNotice])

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
  }, [activeSession, drainControllerRef, forceStopSession, showChatNotice])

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
        showChatNotice(
          'success',
          '已中止卡死回合并重启底层 CLI 恢复会话，可点击重试或继续发送指令。',
          4500
        )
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
  }, [
    activeSession,
    activeSessionIdRef,
    abortTurn,
    drainControllerRef,
    resumeSession,
    showChatNotice
  ])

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
      const retryRefs = retryTarget.referencedSessions?.length
        ? retryTarget.referencedSessions
        : undefined
      drainControllerRef.current?.markSessionRunning(sessionId)
      const ok = await sendPrompt({
        sessionId,
        text: retryTarget.content,
        mode: latestSession.mode,
        model: latestSession.model,
        attachments: retryTarget.attachments?.length ? retryTarget.attachments : undefined,
        referencedSessionIds: retryRefs ? retryRefs.map((ref) => ref.sessionId) : undefined,
        referencedSessions: retryRefs,
        retryMessageId: trailingRetry?.replaceTrailingInPlace
          ? trailingRetry.userMessage.id
          : undefined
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
    activeSessionIdRef,
    messages,
    abortTurn,
    drainControllerRef,
    isNearBottomRef,
    resumeSession,
    loadSession,
    sendPrompt,
    showChatNotice
  ])

  const handleRetryLastUserMessage = useCallback(
    async (opts?: { resumeFirst?: boolean; target?: TrailingRetryContext | null }) => {
      const targetContext = opts?.target ?? errorRetryTarget ?? trailingRetryContext
      if (!activeSession || isSending || isResuming || isCompacting || !targetContext) {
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
        const retryRefs = targetMsg.referencedSessions?.length
          ? targetMsg.referencedSessions
          : undefined
        drainControllerRef.current?.markSessionRunning(sessionId)
        await sendPrompt({
          sessionId,
          text: targetMsg.content,
          mode: latestSession.mode,
          model: latestSession.model,
          attachments: targetMsg.attachments?.length ? targetMsg.attachments : undefined,
          referencedSessionIds: retryRefs ? retryRefs.map((ref) => ref.sessionId) : undefined,
          referencedSessions: retryRefs,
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
      activeSessionIdRef,
      drainControllerRef,
      isNearBottomRef,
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

  const handleResumeSession = useCallback(async () => {
    if (!activeSession || isResuming || isSending) return
    const ok = await resumeSession(activeSession.id)
    if (ok) {
      showChatNotice('success', '已重启底层 CLI 并恢复会话连接，可继续发送指令。', 4000)
    }
  }, [activeSession, isResuming, isSending, resumeSession, showChatNotice])

  return {
    // Approvals
    expandedApprovalIds,
    respondingApprovalIds,
    whitelistingApprovalIds,
    denyingAllApprovals,
    handleToggleApprovalPayload,
    handleRespondApproval,
    handleQuickWhitelistApproval,
    handleDenyAllApprovals,
    // Question Dock
    activeStreamingQuestionRequest,
    activePendingQuestions,
    questionDockCollapsed,
    setQuestionDockCollapsed,
    handleExpandQuestionDock,
    handleFocusComposerFromQuestion,
    handleSubmitStreamingQuestionAnswers,
    handleSubmitQuestionAnswers,
    // Watchdog, error & retry recovery
    showWatchdogBanner,
    canResumeSession,
    visibleErrorText,
    currentErrorKey,
    setDismissedErrorKey,
    errorKindLabel,
    trailingRetryContext,
    latestAssistantRetryTarget,
    errorRetryTarget,
    currentUnansweredKey,
    setDismissedUnansweredKey,
    showUnansweredRetryCard,
    restartingStalledMode,
    restartingStalled,
    retryingLastPrompt,
    handleAbortTurn,
    handleForceStopSession,
    handleDismissWatchdogStall,
    handleAbortAndResumeFromWatchdog,
    handleAbortAndRetryFromWatchdog,
    handleRetryLastUserMessage,
    handleResumeSession
  }
}
