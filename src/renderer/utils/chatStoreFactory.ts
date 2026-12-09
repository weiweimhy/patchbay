import { create } from 'zustand'
import type {
  EngineId,
  EventEnvelope,
  ModelOption,
  RateLimitInfo,
  ReasoningSummaryLevel,
  UnifiedMode,
  UnifiedUsage
} from '@shared/events'
import type { IPatchbayTransport } from '@shared/transport'
import type {
  ChatMessage,
  ChatMessageFeedback,
  ChatQuestionItem,
  ChatStepItem,
  ChatToolCallItem,
  PendingApproval,
  SessionRecoverableError,
  SessionRuntimeState,
  SessionUsageSummary,
  StagedAttachment,
  SteerTurnInput,
  SteerTurnResult
} from '@shared/types'
import { clampRendererToolText, TOOL_OUTPUT_HARD_CAP_CHARS } from './outputTrim'
import {
  appendStreamTokenDelta,
  applyReportedUsageToLiveSpeed,
  createLiveTokenSpeedSample,
  finalizeTurnSpeedRecord,
  recordApprovalSpeedEvent,
  recordToolCallSpeedEvent,
  type CompletedTurnSpeedRecord,
  type LiveTokenSpeedSample
} from './tokenSpeedHelpers'

function resolveEnvelopeTimestamp(ts: unknown): number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : Date.now()
}

const MAX_STREAMING_WARNINGS = 100
const MAX_TOOL_ARGS_CHARS = 4096
const OPTIMISTIC_USER_PREFIX = 'optimistic-user-'
const OPTIMISTIC_MATCH_CLOCK_SKEW_MS = 5000

function mergeUnpersistedOptimisticMessages(
  existing: ChatMessage[],
  incoming: ChatMessage[]
): ChatMessage[] {
  if (existing.length === 0) return incoming

  let trailingStart = existing.length
  while (
    trailingStart > 0 &&
    existing[trailingStart - 1]!.id.startsWith(OPTIMISTIC_USER_PREFIX)
  ) {
    trailingStart--
  }
  if (trailingStart === existing.length) return incoming

  const trailingOptimistic = existing.slice(trailingStart)
  const prevPersistedIds = new Set<string>()
  for (let i = 0; i < trailingStart; i++) {
    const id = existing[i]!.id
    if (!id.startsWith(OPTIMISTIC_USER_PREFIX)) {
      prevPersistedIds.add(id)
    }
  }

  const candidateNewUsers = incoming.filter(
    (m) => m.role === 'user' && !prevPersistedIds.has(m.id)
  )
  const consumedIndices = new Set<number>()
  const unpersisted: ChatMessage[] = []

  for (const opt of trailingOptimistic) {
    let matchedIdx = -1
    for (let i = 0; i < candidateNewUsers.length; i++) {
      if (consumedIndices.has(i)) continue
      const candidate = candidateNewUsers[i]!
      if (candidate.content !== opt.content) continue
      if (
        prevPersistedIds.size === 0 &&
        candidate.createdAt < opt.createdAt - OPTIMISTIC_MATCH_CLOCK_SKEW_MS
      ) {
        continue
      }
      matchedIdx = i
      break
    }
    if (matchedIdx >= 0) {
      consumedIndices.add(matchedIdx)
    } else {
      unpersisted.push(opt)
    }
  }

  return unpersisted.length > 0 ? [...incoming, ...unpersisted] : incoming
}

export interface StreamingTurnState {
  turnId: string
  text: string
  thinking: string
  steps: ChatStepItem[]
  stepsExplanation?: string
  focus?: string
  questions: ChatQuestionItem[]
  questionRequestId?: string
  toolCalls: ChatToolCallItem[]
  warnings: string[]
}

export interface TurnStallInfo {
  stalledSince: number
  lastActivityLabel: string | null
}

export interface ChatState {
  messagesBySession: Record<string, ChatMessage[]>
  streamingBySession: Record<string, StreamingTurnState | undefined>
  usageSummaryBySession: Record<string, SessionUsageSummary | undefined>
  liveUsageBySession: Record<string, UnifiedUsage | undefined>
  modelsBySession: Record<string, ModelOption[]>
  modelsByEngine: Partial<Record<EngineId, ModelOption[]>>
  modelsLoadingByEngine: Partial<Record<EngineId, boolean>>
  rateLimitBySession: Record<string, RateLimitInfo | undefined>
  approvalsBySession: Record<string, PendingApproval[]>
  lastSeqBySession: Record<string, number>
  sendingBySession: Record<string, boolean>
  turnStartedAtBySession: Record<string, number | undefined>
  liveSpeedBySession: Record<string, LiveTokenSpeedSample | undefined>
  lastTurnSpeedBySession: Record<string, CompletedTurnSpeedRecord | undefined>
  resumingBySession: Record<string, boolean>
  compactingBySession: Record<string, boolean>
  compactedContextStaleBySession: Record<string, boolean>
  compactErrorBySession: Record<string, string | null>
  errorBySession: Record<string, string | null>
  recoverableErrorBySession: Record<string, SessionRecoverableError | null>
  stalledBySession: Record<string, TurnStallInfo | null>
  supportsSteerBySession: Record<string, boolean>
  serviceTierBySession: Record<string, string | null | undefined>
  reasoningSummaryBySession: Record<string, ReasoningSummaryLevel | null | undefined>

  loadSession(sessionId: string): Promise<void>
  loadEngineModels(engine: EngineId, options?: { refresh?: boolean }): Promise<ModelOption[]>
  setSessionCodexPrefs(
    sessionId: string,
    patch: { serviceTier?: string | null; reasoningSummary?: ReasoningSummaryLevel | null }
  ): void
  reset(): void
  applySnapshotSync(payload: {
    sessionId: string
    latestSeq: number
    reason?: 'epoch-mismatch' | 'window-evicted' | 'seq-ahead'
    hostEpochId?: string
    workspace?: import('@shared/transport').WorkspaceSnapshot | null
    messages: ChatMessage[] | null
    runtime: SessionRuntimeState | null
  }): void
  handleEnvelope(envelope: EventEnvelope): void
  sendPrompt(input: {
    sessionId: string
    text: string
    mode?: UnifiedMode
    model?: string | null
    thoughtLevel?: string | null
    serviceTier?: string | null
    reasoningSummary?: ReasoningSummaryLevel | null
    attachments?: StagedAttachment[]
    rewindFromMessageId?: string
    retryMessageId?: string
  }): Promise<boolean>
  steerTurn(input: SteerTurnInput): Promise<SteerTurnResult>
  setMode(sessionId: string, mode: UnifiedMode): Promise<void>
  respondApproval(sessionId: string, requestId: string, decision: 'allow' | 'deny'): Promise<void>
  respondUserInput(
    sessionId: string,
    requestId: string,
    answers: Record<string, string[]>
  ): Promise<boolean>
  abortTurn(sessionId: string): Promise<void>
  forceStopSession(sessionId: string): Promise<void>
  dismissStall(sessionId: string): Promise<void>
  resumeSession(sessionId: string): Promise<boolean>
  triggerCompact(sessionId: string): Promise<boolean>
  setMessageFeedback(
    sessionId: string,
    messageId: string,
    feedback: ChatMessageFeedback | null
  ): Promise<boolean>
}

export interface ChatStoreDeps {
  transport: Pick<
    IPatchbayTransport,
    | 'getSessionMessages'
    | 'getSessionRuntime'
    | 'getSessionUsageSummary'
    | 'sendPrompt'
    | 'setSessionMode'
    | 'respondApproval'
    | 'abortTurn'
    | 'resumeSession'
    | 'triggerCompact'
  > &
    Partial<
      Pick<
        IPatchbayTransport,
        | 'resetTurnWatchdog'
        | 'listEngineModels'
        | 'setMessageFeedback'
        | 'steerSession'
        | 'respondUserInput'
        | 'forceStopSession'
      >
    >
  refreshWorkspace: () => Promise<void>
}

export function createChatStore(deps: ChatStoreDeps) {
  const { transport, refreshWorkspace } = deps
  const epochs = new Map<string, string>()
  const snapshotVersions = new Map<string, number>()
  const approvalVersions = new Map<string, number>()
  const loadSeqBySession = new Map<string, number>()
  const engineModelRequests = new Map<EngineId, Promise<ModelOption[]>>()
  const localSendErrorBySession = new Set<string>()
  let generation = 0
  return create<ChatState>((set, get) => ({
    messagesBySession: {},
    streamingBySession: {},
    usageSummaryBySession: {},
    liveUsageBySession: {},
    modelsBySession: {},
    modelsByEngine: {},
    modelsLoadingByEngine: {},
    rateLimitBySession: {},
    approvalsBySession: {},
    lastSeqBySession: {},
    sendingBySession: {},
    turnStartedAtBySession: {},
    liveSpeedBySession: {},
    lastTurnSpeedBySession: {},
    resumingBySession: {},
    compactingBySession: {},
    compactedContextStaleBySession: {},
    compactErrorBySession: {},
    errorBySession: {},
    recoverableErrorBySession: {},
    stalledBySession: {},
    supportsSteerBySession: {},
    serviceTierBySession: {},
    reasoningSummaryBySession: {},

    setSessionCodexPrefs(sessionId, patch) {
      set((state) => ({
        ...(patch.serviceTier !== undefined
          ? {
              serviceTierBySession: {
                ...state.serviceTierBySession,
                [sessionId]: patch.serviceTier
              }
            }
          : {}),
        ...(patch.reasoningSummary !== undefined
          ? {
              reasoningSummaryBySession: {
                ...state.reasoningSummaryBySession,
                [sessionId]: patch.reasoningSummary
              }
            }
          : {})
      }))
    },

    reset() {
      generation++
      epochs.clear()
      snapshotVersions.clear()
      approvalVersions.clear()
      loadSeqBySession.clear()
      engineModelRequests.clear()
      localSendErrorBySession.clear()
      set({
        messagesBySession: {},
        streamingBySession: {},
        usageSummaryBySession: {},
        liveUsageBySession: {},
        modelsBySession: {},
        modelsByEngine: {},
        modelsLoadingByEngine: {},
        rateLimitBySession: {},
        approvalsBySession: {},
        lastSeqBySession: {},
        sendingBySession: {},
        turnStartedAtBySession: {},
        liveSpeedBySession: {},
        lastTurnSpeedBySession: {},
        resumingBySession: {},
        compactingBySession: {},
        compactedContextStaleBySession: {},
        compactErrorBySession: {},
        errorBySession: {},
        recoverableErrorBySession: {},
        stalledBySession: {},
        supportsSteerBySession: {},
        serviceTierBySession: {},
        reasoningSummaryBySession: {}
      })
    },

    async loadEngineModels(engine, options) {
      if (!transport.listEngineModels) {
        return get().modelsByEngine[engine] ?? []
      }
      const forceRefresh = options?.refresh === true
      const cached = get().modelsByEngine[engine]
      if (!forceRefresh && cached && cached.length > 0) {
        return cached
      }
      const inFlight = engineModelRequests.get(engine)
      if (inFlight && !forceRefresh) {
        return inFlight
      }
      const requestGen = generation
      set((state) => ({
        modelsLoadingByEngine: { ...state.modelsLoadingByEngine, [engine]: true }
      }))
      const promise = transport
        .listEngineModels(engine, { refresh: forceRefresh })
        .then((models) => {
          if (requestGen !== generation) return models
          set((state) => ({
            modelsByEngine:
              models.length > 0
                ? { ...state.modelsByEngine, [engine]: models }
                : state.modelsByEngine,
            modelsLoadingByEngine: { ...state.modelsLoadingByEngine, [engine]: false }
          }))
          return models
        })
        .catch(() => {
          if (requestGen === generation) {
            set((state) => ({
              modelsLoadingByEngine: { ...state.modelsLoadingByEngine, [engine]: false }
            }))
          }
          return get().modelsByEngine[engine] ?? []
        })
        .finally(() => {
          if (engineModelRequests.get(engine) === promise) {
            engineModelRequests.delete(engine)
          }
        })
      engineModelRequests.set(engine, promise)
      return promise
    },

    async loadSession(sessionId) {
      const request = generation
      const seq = (loadSeqBySession.get(sessionId) ?? 0) + 1
      loadSeqBySession.set(sessionId, seq)
      const version = snapshotVersions.get(sessionId)
      const approvalVer = approvalVersions.get(sessionId) ?? 0
      const [messages, runtime, usageSummary] = await Promise.all([
        transport.getSessionMessages(sessionId),
        transport.getSessionRuntime(sessionId),
        transport.getSessionUsageSummary(sessionId)
      ])
      const recoverableError = runtime.recoverableError ?? null
      if (
        request !== generation ||
        seq !== loadSeqBySession.get(sessionId) ||
        version !== snapshotVersions.get(sessionId)
      ) {
        return
      }
      set((state) => {
        const approvalsStale = (approvalVersions.get(sessionId) ?? 0) !== approvalVer
        const nextMessages = state.sendingBySession[sessionId]
          ? mergeUnpersistedOptimisticMessages(state.messagesBySession[sessionId] ?? [], messages)
          : messages
        const nextErrorBySession = recoverableError
          ? {
              ...state.errorBySession,
              [sessionId]: state.errorBySession[sessionId] ?? recoverableError.message
            }
          : !localSendErrorBySession.has(sessionId) && state.errorBySession[sessionId] != null
            ? { ...state.errorBySession, [sessionId]: null }
            : state.errorBySession
        return {
          messagesBySession: { ...state.messagesBySession, [sessionId]: nextMessages },
          modelsBySession: { ...state.modelsBySession, [sessionId]: runtime.models },
          rateLimitBySession: { ...state.rateLimitBySession, [sessionId]: runtime.rateLimit },
          approvalsBySession: approvalsStale
            ? state.approvalsBySession
            : { ...state.approvalsBySession, [sessionId]: runtime.pendingApprovals },
          usageSummaryBySession: { ...state.usageSummaryBySession, [sessionId]: usageSummary },
          recoverableErrorBySession: {
            ...state.recoverableErrorBySession,
            [sessionId]: recoverableError
          },
          stalledBySession: {
            ...state.stalledBySession,
            [sessionId]:
              runtime.stalledSince != null
                ? {
                    stalledSince: runtime.stalledSince,
                    lastActivityLabel: runtime.lastActivityLabel ?? null
                  }
                : null
          },
          ...(runtime.supportsSteer !== undefined
            ? {
                supportsSteerBySession: {
                  ...state.supportsSteerBySession,
                  [sessionId]: runtime.supportsSteer
                }
              }
            : {}),
          ...(runtime.serviceTier !== undefined
            ? {
                serviceTierBySession: {
                  ...state.serviceTierBySession,
                  [sessionId]: runtime.serviceTier
                }
              }
            : {}),
          ...(runtime.reasoningSummary !== undefined
            ? {
                reasoningSummaryBySession: {
                  ...state.reasoningSummaryBySession,
                  [sessionId]: runtime.reasoningSummary
                }
              }
            : {}),
          errorBySession: nextErrorBySession
        }
      })
    },

    applySnapshotSync({ sessionId, latestSeq, messages, runtime, workspace, hostEpochId, reason }) {
      if (!messages || !runtime || workspace === null) return
      if (reason !== 'seq-ahead' && hostEpochId && epochs.get(sessionId) === hostEpochId && latestSeq < (get().lastSeqBySession[sessionId] ?? 0)) return
      snapshotVersions.set(sessionId, (snapshotVersions.get(sessionId) ?? 0) + 1)
      loadSeqBySession.set(sessionId, (loadSeqBySession.get(sessionId) ?? 0) + 1)
      if (hostEpochId) epochs.set(sessionId, hostEpochId)
      const status = workspace?.sessions.find(s => s.id === sessionId)?.status
      set((state) => {
        const recoverableError = runtime ? (runtime.recoverableError ?? null) : state.recoverableErrorBySession[sessionId] ?? null
        const nextErrorBySession =
          recoverableError === null &&
          !localSendErrorBySession.has(sessionId) &&
          state.errorBySession[sessionId] != null
            ? { ...state.errorBySession, [sessionId]: null }
            : state.errorBySession
        return {
          sendingBySession: { ...state.sendingBySession, [sessionId]: status === 'running' || status === 'waiting-approval' },
          turnStartedAtBySession: {
            ...state.turnStartedAtBySession,
            [sessionId]:
              status === 'running' || status === 'waiting-approval'
                ? state.turnStartedAtBySession[sessionId] ?? Date.now()
                : undefined
          },
          lastSeqBySession: { ...state.lastSeqBySession, [sessionId]: latestSeq },
          messagesBySession: messages
            ? { ...state.messagesBySession, [sessionId]: messages }
            : state.messagesBySession,
          modelsBySession: runtime
            ? { ...state.modelsBySession, [sessionId]: runtime.models }
            : state.modelsBySession,
          rateLimitBySession: runtime
            ? { ...state.rateLimitBySession, [sessionId]: runtime.rateLimit }
            : state.rateLimitBySession,
          approvalsBySession: runtime
            ? { ...state.approvalsBySession, [sessionId]: runtime.pendingApprovals }
            : state.approvalsBySession,
          recoverableErrorBySession: {
            ...state.recoverableErrorBySession,
            [sessionId]: recoverableError
          },
          stalledBySession: {
            ...state.stalledBySession,
            [sessionId]:
              (status === 'running' || status === 'waiting-approval') && runtime.stalledSince != null
                ? {
                    stalledSince: runtime.stalledSince,
                    lastActivityLabel: runtime.lastActivityLabel ?? null
                  }
                : null
          },
          ...(runtime.supportsSteer !== undefined
            ? {
                supportsSteerBySession: {
                  ...state.supportsSteerBySession,
                  [sessionId]: runtime.supportsSteer
                }
              }
            : {}),
          ...(runtime.serviceTier !== undefined
            ? {
                serviceTierBySession: {
                  ...state.serviceTierBySession,
                  [sessionId]: runtime.serviceTier
                }
              }
            : {}),
          ...(runtime.reasoningSummary !== undefined
            ? {
                reasoningSummaryBySession: {
                  ...state.reasoningSummaryBySession,
                  [sessionId]: runtime.reasoningSummary
                }
              }
            : {}),
          errorBySession: nextErrorBySession,
          streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
          liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined }
        }
      })
    },

    handleEnvelope(envelope) {
      const { sessionId, seq, event } = envelope
      const prevSeq = get().lastSeqBySession[sessionId] ?? 0
      if (seq <= prevSeq) return

      set((state) => {
        const nextLastSeq = { ...state.lastSeqBySession, [sessionId]: seq }
        const clearStallIfNeeded =
          state.stalledBySession[sessionId] != null
            ? { stalledBySession: { ...state.stalledBySession, [sessionId]: null } }
            : {}
        const currentStream: StreamingTurnState = state.streamingBySession[sessionId] ?? {
          turnId: '',
          text: '',
          thinking: '',
          steps: [],
          questions: [],
          toolCalls: [],
          warnings: []
        }

        switch (event.type) {
          case 'session.meta': {
            const nextModels = event.models
              ? { ...state.modelsBySession, [sessionId]: event.models }
              : state.modelsBySession
            const nextRate = event.rateLimit
              ? { ...state.rateLimitBySession, [sessionId]: event.rateLimit }
              : state.rateLimitBySession
            if (
              event.title ||
              event.tags ||
              event.snoozedUntil !== undefined ||
              event.pinnedSkill !== undefined
            ) {
              void refreshWorkspace()
            }
            if (event.messagesRewound) {
              void get().loadSession(sessionId)
              return {
                lastSeqBySession: nextLastSeq,
                modelsBySession: nextModels,
                rateLimitBySession: nextRate,
                liveUsageBySession: { ...state.liveUsageBySession, [sessionId]: undefined },
                approvalsBySession: { ...state.approvalsBySession, [sessionId]: [] }
              }
            }
            return {
              lastSeqBySession: nextLastSeq,
              modelsBySession: nextModels,
              rateLimitBySession: nextRate
            }
          }
          case 'turn.started': {
            localSendErrorBySession.delete(sessionId)
            void refreshWorkspace()
            const eventTs = resolveEnvelopeTimestamp(envelope.timestamp)
            const prevStartedAt = state.turnStartedAtBySession[sessionId]
            const startedAt =
              prevStartedAt != null && Math.abs(eventTs - prevStartedAt) <= OPTIMISTIC_MATCH_CLOCK_SKEW_MS
                ? Math.min(prevStartedAt, eventTs)
                : eventTs
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              sendingBySession: { ...state.sendingBySession, [sessionId]: true },
              turnStartedAtBySession: {
                ...state.turnStartedAtBySession,
                [sessionId]: startedAt
              },
              liveSpeedBySession: {
                ...state.liveSpeedBySession,
                [sessionId]: createLiveTokenSpeedSample(startedAt)
              },
              errorBySession: { ...state.errorBySession, [sessionId]: null },
              recoverableErrorBySession: { ...state.recoverableErrorBySession, [sessionId]: null },
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: {
                  turnId: event.turnId,
                  text: '',
                  thinking: '',
                  steps: [],
                  stepsExplanation: undefined,
                  focus: undefined,
                  questions: [],
                  toolCalls: [],
                  warnings: []
                }
              }
            }
          }
          case 'turn.steered': {
            const existing = state.messagesBySession[sessionId] ?? []
            if (existing.some((m) => m.id === event.messageId)) {
              return { lastSeqBySession: nextLastSeq, ...clearStallIfNeeded }
            }
            const steeredMsg: ChatMessage = {
              id: event.messageId,
              sessionId,
              role: 'user',
              content: event.text,
              attachments: event.attachments,
              steered: true,
              createdAt: event.createdAt
            }
            const settledTools = currentStream.toolCalls.filter((t) => t.status !== 'running')
            const runningTools = currentStream.toolCalls.filter((t) => t.status === 'running')
            const hasPartialAssistant =
              currentStream.text.length > 0 ||
              currentStream.thinking.length > 0 ||
              currentStream.steps.length > 0 ||
              currentStream.questions.length > 0 ||
              settledTools.length > 0 ||
              currentStream.warnings.length > 0

            const nextMessages = [...existing]
            if (hasPartialAssistant) {
              const frozenId =
                event.frozenAssistantMessageId ?? `steered-partial-${event.messageId}`
              if (!nextMessages.some((m) => m.id === frozenId)) {
                nextMessages.push({
                  id: frozenId,
                  sessionId,
                  role: 'assistant',
                  content: currentStream.text,
                  ...(currentStream.thinking ? { thinking: currentStream.thinking } : {}),
                  ...(currentStream.steps.length > 0 ? { steps: currentStream.steps } : {}),
                  ...(currentStream.steps.length > 0 && currentStream.stepsExplanation
                    ? { stepsExplanation: currentStream.stepsExplanation }
                    : {}),
                  ...(currentStream.questions.length > 0
                    ? { questions: currentStream.questions }
                    : {}),
                  ...(settledTools.length > 0 ? { toolCalls: settledTools } : {}),
                  ...(currentStream.warnings.length > 0 ? { warnings: currentStream.warnings } : {}),
                  createdAt: Math.max(1, event.createdAt - 1)
                })
              }
            }
            nextMessages.push(steeredMsg)

            const nextStreamState: StreamingTurnState | undefined = hasPartialAssistant
              ? {
                  turnId: event.turnId ?? currentStream.turnId,
                  text: '',
                  thinking: '',
                  steps: [],
                  stepsExplanation: undefined,
                  focus: currentStream.focus,
                  questions: [],
                  questionRequestId: undefined,
                  toolCalls: runningTools,
                  warnings: []
                }
              : state.streamingBySession[sessionId]

            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              messagesBySession: {
                ...state.messagesBySession,
                [sessionId]: nextMessages
              },
              ...(hasPartialAssistant
                ? {
                    streamingBySession: {
                      ...state.streamingBySession,
                      [sessionId]: nextStreamState
                    }
                  }
                : {})
            }
          }
          case 'text.delta': {
            const eventTs = resolveEnvelopeTimestamp(envelope.timestamp)
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: { ...currentStream, text: currentStream.text + event.text }
              },
              liveSpeedBySession: {
                ...state.liveSpeedBySession,
                [sessionId]: appendStreamTokenDelta(
                  state.liveSpeedBySession[sessionId],
                  event.text,
                  eventTs,
                  state.turnStartedAtBySession[sessionId]
                )
              }
            }
          }
          case 'thinking.delta': {
            const eventTs = resolveEnvelopeTimestamp(envelope.timestamp)
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: { ...currentStream, thinking: currentStream.thinking + event.text }
              },
              liveSpeedBySession: {
                ...state.liveSpeedBySession,
                [sessionId]: appendStreamTokenDelta(
                  state.liveSpeedBySession[sessionId],
                  event.text,
                  eventTs,
                  state.turnStartedAtBySession[sessionId]
                )
              }
            }
          }
          case 'steps.updated':
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: {
                  ...currentStream,
                  steps: event.steps,
                  stepsExplanation: event.explanation
                }
              }
            }
          case 'focus.updated':
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: {
                  ...currentStream,
                  focus: event.focus
                }
              }
            }
          case 'questions.updated':
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: {
                  ...currentStream,
                  questions: event.questions,
                  questionRequestId: event.questions.length > 0 ? event.requestId : undefined
                }
              }
            }
          case 'tool.call': {
            const eventTs = resolveEnvelopeTimestamp(envelope.timestamp)
            const nextTools = [...currentStream.toolCalls]
            const idx = nextTools.findIndex((t) => t.callId === event.callId)
            const prevAutoReview = idx >= 0 ? nextTools[idx]?.autoReview : undefined
            const effectiveAutoReview = event.autoReview ?? prevAutoReview
            const item: ChatToolCallItem = {
              callId: event.callId,
              name: event.name,
              argsPreview: clampRendererToolText(event.argsPreview, MAX_TOOL_ARGS_CHARS) ?? '',
              status: event.status,
              outputPreview: clampRendererToolText(event.outputPreview, TOOL_OUTPUT_HARD_CAP_CHARS),
              ...(effectiveAutoReview ? { autoReview: effectiveAutoReview } : {})
            }
            if (idx >= 0) nextTools[idx] = item
            else nextTools.push(item)
            const updatedLiveSpeed = recordToolCallSpeedEvent(
              state.liveSpeedBySession[sessionId],
              event.callId,
              event.status,
              eventTs,
              state.turnStartedAtBySession[sessionId]
            )
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: { ...currentStream, toolCalls: nextTools }
              },
              liveSpeedBySession:
                updatedLiveSpeed !== state.liveSpeedBySession[sessionId]
                  ? { ...state.liveSpeedBySession, [sessionId]: updatedLiveSpeed }
                  : state.liveSpeedBySession
            }
          }
          case 'warning': {
            const nextWarnings = [...currentStream.warnings, event.message]
            if (nextWarnings.length > MAX_STREAMING_WARNINGS) {
              nextWarnings.splice(0, nextWarnings.length - MAX_STREAMING_WARNINGS)
            }
            return {
              lastSeqBySession: nextLastSeq,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: {
                  ...currentStream,
                  warnings: nextWarnings
                }
              }
            }
          }
          case 'turn.stalled': {
            return {
              lastSeqBySession: nextLastSeq,
              stalledBySession: {
                ...state.stalledBySession,
                [sessionId]: {
                  stalledSince: event.stalledSince,
                  lastActivityLabel: event.lastActivityLabel ?? null
                }
              }
            }
          }
          case 'approval.request': {
            const eventTs = resolveEnvelopeTimestamp(envelope.timestamp)
            approvalVersions.set(sessionId, (approvalVersions.get(sessionId) ?? 0) + 1)
            const existing = state.approvalsBySession[sessionId] ?? []
            const nextApproval: PendingApproval = {
              sessionId,
              requestId: event.requestId,
              kind: event.kind,
              summary: event.summary,
              rawPayload: event.rawPayload,
              ...(event.escalationReason ? { escalationReason: event.escalationReason } : {}),
              ...(event.diffPreviews && event.diffPreviews.length > 0
                ? { diffPreviews: event.diffPreviews }
                : {}),
              createdAt: eventTs
            }
            const updatedLiveSpeed = recordApprovalSpeedEvent(
              state.liveSpeedBySession[sessionId],
              event.requestId,
              'pending',
              eventTs,
              state.turnStartedAtBySession[sessionId]
            )
            void refreshWorkspace()
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              approvalsBySession: {
                ...state.approvalsBySession,
                [sessionId]: existing.some((a) => a.requestId === event.requestId)
                  ? existing
                  : [...existing, nextApproval]
              },
              liveSpeedBySession:
                updatedLiveSpeed !== state.liveSpeedBySession[sessionId]
                  ? { ...state.liveSpeedBySession, [sessionId]: updatedLiveSpeed }
                  : state.liveSpeedBySession
            }
          }
          case 'approval.resolved': {
            const eventTs = resolveEnvelopeTimestamp(envelope.timestamp)
            approvalVersions.set(sessionId, (approvalVersions.get(sessionId) ?? 0) + 1)
            const existing = state.approvalsBySession[sessionId] ?? []
            const filtered = existing.filter((a) => a.requestId !== event.requestId)
            const updatedLiveSpeed = recordApprovalSpeedEvent(
              state.liveSpeedBySession[sessionId],
              event.requestId,
              'resolved',
              eventTs,
              state.turnStartedAtBySession[sessionId]
            )
            void refreshWorkspace()
            return {
              lastSeqBySession: nextLastSeq,
              approvalsBySession: {
                ...state.approvalsBySession,
                [sessionId]: filtered
              },
              liveSpeedBySession:
                updatedLiveSpeed !== state.liveSpeedBySession[sessionId]
                  ? { ...state.liveSpeedBySession, [sessionId]: updatedLiveSpeed }
                  : state.liveSpeedBySession
            }
          }
          case 'usage.updated': {
            const updatedLiveSpeed = applyReportedUsageToLiveSpeed(
              state.liveSpeedBySession[sessionId],
              event.usage,
              state.turnStartedAtBySession[sessionId]
            )
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              liveUsageBySession: { ...state.liveUsageBySession, [sessionId]: event.usage },
              liveSpeedBySession:
                updatedLiveSpeed !== state.liveSpeedBySession[sessionId]
                  ? { ...state.liveSpeedBySession, [sessionId]: updatedLiveSpeed }
                  : state.liveSpeedBySession,
              compactedContextStaleBySession: {
                ...state.compactedContextStaleBySession,
                [sessionId]: false
              }
            }
          }
          case 'checkpoint.created': {
            void get().loadSession(sessionId)
            return {
              lastSeqBySession: nextLastSeq,
              liveUsageBySession: { ...state.liveUsageBySession, [sessionId]: undefined },
              compactedContextStaleBySession: {
                ...state.compactedContextStaleBySession,
                [sessionId]: true
              }
            }
          }
          case 'turn.completed': {
            void get().loadSession(sessionId)
            void refreshWorkspace()
            const completedAt = resolveEnvelopeTimestamp(envelope.timestamp)
            const completedSpeed = finalizeTurnSpeedRecord({
              live: state.liveSpeedBySession[sessionId],
              usage: event.usage,
              turnStartedAt: state.turnStartedAtBySession[sessionId],
              completedAt
            })
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              sendingBySession: { ...state.sendingBySession, [sessionId]: false },
              turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
              streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
              liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
              lastTurnSpeedBySession: completedSpeed
                ? { ...state.lastTurnSpeedBySession, [sessionId]: completedSpeed }
                : state.lastTurnSpeedBySession,
              compactedContextStaleBySession: {
                ...state.compactedContextStaleBySession,
                [sessionId]: false
              },
              liveUsageBySession: event.usage
                ? { ...state.liveUsageBySession, [sessionId]: event.usage }
                : state.liveUsageBySession
            }
          }
          case 'error': {
            localSendErrorBySession.delete(sessionId)
            const isRecoverableCrash = Boolean(
              event.fatal ||
                event.recoverable ||
                event.code === 'process-exited' ||
                event.code === 'heartbeat-timeout'
            )
            void refreshWorkspace()
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              sendingBySession: { ...state.sendingBySession, [sessionId]: false },
              turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
              liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
              streamingBySession: isRecoverableCrash
                ? { ...state.streamingBySession, [sessionId]: undefined }
                : state.streamingBySession,
              approvalsBySession: isRecoverableCrash
                ? { ...state.approvalsBySession, [sessionId]: [] }
                : state.approvalsBySession,
              errorBySession: { ...state.errorBySession, [sessionId]: event.message },
              recoverableErrorBySession: isRecoverableCrash
                ? {
                    ...state.recoverableErrorBySession,
                    [sessionId]: {
                      message: event.message,
                      code: event.code ?? 'unknown',
                      recoverable: event.recoverable ?? true,
                      occurredAt: envelope.timestamp
                    }
                  }
                : state.recoverableErrorBySession
            }
          }
          default:
            return { lastSeqBySession: nextLastSeq }
        }
      })
    },

    async sendPrompt(input) {
      localSendErrorBySession.delete(input.sessionId)
      const rewindFromMessageId = input.rewindFromMessageId?.trim() || undefined
      const retryMessageId = !rewindFromMessageId ? input.retryMessageId?.trim() || undefined : undefined
      const previousMessages = get().messagesBySession[input.sessionId] ?? []
      const previousLiveUsage = get().liveUsageBySession[input.sessionId]
      const optimisticId = `${OPTIMISTIC_USER_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const optimisticMsg: ChatMessage = {
        id: optimisticId,
        sessionId: input.sessionId,
        role: 'user',
        content: input.text,
        attachments: input.attachments,
        createdAt: Date.now()
      }
      const sentAt = Date.now()
      set((state) => {
        const currentMessages = state.messagesBySession[input.sessionId] ?? []
        let baseMessages = currentMessages
        if (rewindFromMessageId) {
          const rewindIdx = currentMessages.findIndex((m) => m.id === rewindFromMessageId)
          if (rewindIdx >= 0) {
            baseMessages = currentMessages.slice(0, rewindIdx)
          }
        } else if (retryMessageId) {
          const lastMsg = currentMessages[currentMessages.length - 1]
          const prevMsg = currentMessages[currentMessages.length - 2]
          if (lastMsg && lastMsg.id === retryMessageId && lastMsg.role === 'user') {
            baseMessages = currentMessages.slice(0, -1)
          } else if (
            prevMsg &&
            prevMsg.id === retryMessageId &&
            prevMsg.role === 'user' &&
            lastMsg &&
            lastMsg.role === 'assistant'
          ) {
            baseMessages = currentMessages.slice(0, -2)
          }
        }
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [input.sessionId]: [...baseMessages, optimisticMsg]
          },
          sendingBySession: { ...state.sendingBySession, [input.sessionId]: true },
          turnStartedAtBySession: { ...state.turnStartedAtBySession, [input.sessionId]: sentAt },
          liveSpeedBySession: {
            ...state.liveSpeedBySession,
            [input.sessionId]: createLiveTokenSpeedSample(sentAt)
          },
          ...(rewindFromMessageId
            ? {
                liveUsageBySession: { ...state.liveUsageBySession, [input.sessionId]: undefined },
                approvalsBySession: { ...state.approvalsBySession, [input.sessionId]: [] },
                streamingBySession: { ...state.streamingBySession, [input.sessionId]: undefined }
              }
            : {}),
          errorBySession: { ...state.errorBySession, [input.sessionId]: null },
          recoverableErrorBySession: { ...state.recoverableErrorBySession, [input.sessionId]: null },
          stalledBySession: { ...state.stalledBySession, [input.sessionId]: null }
        }
      })
      const request = generation
      try {
        await transport.sendPrompt(
          rewindFromMessageId
            ? { ...input, rewindFromMessageId, retryMessageId: undefined }
            : retryMessageId
              ? { ...input, retryMessageId }
              : input
        )
      } catch (err) {
        if (generation !== request) return false
        localSendErrorBySession.add(input.sessionId)
        set((state) => ({
          messagesBySession: {
            ...state.messagesBySession,
            [input.sessionId]:
              rewindFromMessageId || retryMessageId
                ? previousMessages
                : (state.messagesBySession[input.sessionId] ?? []).filter(
                    (m) => m.id !== optimisticId
                  )
          },
          ...(rewindFromMessageId
            ? {
                liveUsageBySession: {
                  ...state.liveUsageBySession,
                  [input.sessionId]: previousLiveUsage
                }
              }
            : {}),
          sendingBySession: { ...state.sendingBySession, [input.sessionId]: false },
          turnStartedAtBySession: { ...state.turnStartedAtBySession, [input.sessionId]: undefined },
          liveSpeedBySession: { ...state.liveSpeedBySession, [input.sessionId]: undefined },
          errorBySession: {
            ...state.errorBySession,
            [input.sessionId]: err instanceof Error ? err.message : String(err)
          }
        }))
        return false
      }
      if (generation === request) await Promise.allSettled([get().loadSession(input.sessionId), refreshWorkspace()])
      return true
    },

    async steerTurn(input) {
      if (!transport.steerSession) {
        return {
          accepted: false,
          reason: 'unsupported',
          errorMessage: '当前客户端传输通道暂不支持运行中补充。'
        }
      }
      try {
        return await transport.steerSession(input)
      } catch (err) {
        return {
          accepted: false,
          reason: 'error',
          errorMessage: err instanceof Error ? err.message : String(err)
        }
      }
    },

    async setMode(sessionId, mode) {
      await transport.setSessionMode(sessionId, mode)
      await refreshWorkspace()
    },

    async respondApproval(sessionId, requestId, decision) {
      await transport.respondApproval({ sessionId, requestId, decision })
      approvalVersions.set(sessionId, (approvalVersions.get(sessionId) ?? 0) + 1)
      set((state) => ({
        approvalsBySession: {
          ...state.approvalsBySession,
          [sessionId]: (state.approvalsBySession[sessionId] ?? []).filter(
            (a) => a.requestId !== requestId
          )
        }
      }))
      await refreshWorkspace()
    },

    async respondUserInput(sessionId, requestId, answers) {
      if (!transport.respondUserInput) return false
      try {
        await transport.respondUserInput({ sessionId, requestId, answers })
        set((state) => {
          const cur = state.streamingBySession[sessionId]
          if (!cur || cur.questionRequestId !== requestId) return state
          return {
            streamingBySession: {
              ...state.streamingBySession,
              [sessionId]: {
                ...cur,
                questions: [],
                questionRequestId: undefined
              }
            }
          }
        })
        return true
      } catch {
        return false
      }
    },

    async abortTurn(sessionId) {
      await transport.abortTurn(sessionId)
      set((state) => ({
        sendingBySession: { ...state.sendingBySession, [sessionId]: false },
        turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
        streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
        liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
        stalledBySession: { ...state.stalledBySession, [sessionId]: null }
      }))
      await refreshWorkspace()
    },

    async forceStopSession(sessionId) {
      if (typeof transport.forceStopSession === 'function') {
        await transport.forceStopSession(sessionId)
      } else {
        await transport.abortTurn(sessionId)
      }
      set((state) => ({
        sendingBySession: { ...state.sendingBySession, [sessionId]: false },
        compactingBySession: { ...state.compactingBySession, [sessionId]: false },
        turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
        streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
        liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
        stalledBySession: { ...state.stalledBySession, [sessionId]: null },
        approvalsBySession: { ...state.approvalsBySession, [sessionId]: [] },
        recoverableErrorBySession: { ...state.recoverableErrorBySession, [sessionId]: null }
      }))
      await refreshWorkspace()
    },

    async dismissStall(sessionId) {
      set((state) => ({
        stalledBySession: { ...state.stalledBySession, [sessionId]: null }
      }))
      try {
        await transport.resetTurnWatchdog?.(sessionId)
      } catch {
        // Non-fatal: local stall banner is already dismissed
      }
    },

    async resumeSession(sessionId) {
      if (get().resumingBySession[sessionId]) return false
      localSendErrorBySession.delete(sessionId)
      set((state) => ({
        resumingBySession: { ...state.resumingBySession, [sessionId]: true }
      }))
      try {
        const runtime = await transport.resumeSession(sessionId)
        set((state) => ({
          resumingBySession: { ...state.resumingBySession, [sessionId]: false },
          sendingBySession: { ...state.sendingBySession, [sessionId]: false },
          turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
          streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
          liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
          stalledBySession: { ...state.stalledBySession, [sessionId]: null },
          modelsBySession: { ...state.modelsBySession, [sessionId]: runtime.models },
          rateLimitBySession: { ...state.rateLimitBySession, [sessionId]: runtime.rateLimit },
          approvalsBySession: { ...state.approvalsBySession, [sessionId]: runtime.pendingApprovals },
          errorBySession: { ...state.errorBySession, [sessionId]: null },
          recoverableErrorBySession: {
            ...state.recoverableErrorBySession,
            [sessionId]: runtime.recoverableError ?? null
          }
        }))
        await refreshWorkspace()
        return true
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        set((state) => ({
          resumingBySession: { ...state.resumingBySession, [sessionId]: false },
          errorBySession: { ...state.errorBySession, [sessionId]: message },
          recoverableErrorBySession: {
            ...state.recoverableErrorBySession,
            [sessionId]: {
              message,
              code: state.recoverableErrorBySession[sessionId]?.code ?? 'unknown',
              recoverable: true,
              occurredAt: Date.now()
            }
          }
        }))
        await refreshWorkspace()
        return false
      }
    },

    async triggerCompact(sessionId) {
      if (get().compactingBySession[sessionId]) return false
      const request = generation
      set((state) => ({
        compactingBySession: { ...state.compactingBySession, [sessionId]: true },
        compactErrorBySession: { ...state.compactErrorBySession, [sessionId]: null }
      }))
      try {
        await transport.triggerCompact(sessionId)
        if (generation !== request) return false
        set((state) => ({
          liveUsageBySession: { ...state.liveUsageBySession, [sessionId]: undefined },
          compactedContextStaleBySession: {
            ...state.compactedContextStaleBySession,
            [sessionId]: true
          }
        }))
        await get()
          .loadSession(sessionId)
          .catch(() => undefined)
        return true
      } catch (err) {
        if (generation === request) {
          const message = err instanceof Error ? err.message : String(err)
          set((state) => ({
            compactErrorBySession: { ...state.compactErrorBySession, [sessionId]: message }
          }))
        }
        return false
      } finally {
        if (generation === request) {
          set((state) => ({
            compactingBySession: { ...state.compactingBySession, [sessionId]: false }
          }))
        }
      }
    },

    async setMessageFeedback(sessionId, messageId, feedback) {
      const prevMessages = get().messagesBySession[sessionId]
      const targetIdx = prevMessages ? prevMessages.findIndex((m) => m.id === messageId) : -1
      const prevFeedback = targetIdx >= 0 ? (prevMessages![targetIdx]!.feedback ?? null) : null
      const request = generation

      if (prevMessages && targetIdx >= 0) {
        const nextMessages = prevMessages.map((m, idx) => {
          if (idx !== targetIdx) return m
          const copy: ChatMessage = { ...m }
          if (feedback === null) {
            delete copy.feedback
          } else {
            copy.feedback = feedback
          }
          return copy
        })
        set((state) => ({
          messagesBySession: { ...state.messagesBySession, [sessionId]: nextMessages }
        }))
      }

      if (!transport.setMessageFeedback) {
        return true
      }

      try {
        const updated = await transport.setMessageFeedback(sessionId, messageId, feedback)
        if (generation !== request) return false
        set((state) => {
          const current = state.messagesBySession[sessionId]
          if (!current) return state
          return {
            messagesBySession: {
              ...state.messagesBySession,
              [sessionId]: current.map((m) => (m.id === updated.id ? updated : m))
            }
          }
        })
        return true
      } catch {
        if (generation === request) {
          set((state) => {
            const current = state.messagesBySession[sessionId]
            if (!current) return state
            return {
              messagesBySession: {
                ...state.messagesBySession,
                [sessionId]: current.map((m) => {
                  if (m.id !== messageId) return m
                  const restored: ChatMessage = { ...m }
                  if (prevFeedback === null) {
                    delete restored.feedback
                  } else {
                    restored.feedback = prevFeedback
                  }
                  return restored
                })
              }
            }
          })
        }
        return false
      }
    }
  }))
}
