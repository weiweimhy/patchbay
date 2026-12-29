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
  ChatSessionReference,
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
import { findActivePendingQuestions } from './agentQuestionHelpers'
import {
  deriveSessionBackgroundTasks,
  type SessionBackgroundTask,
  type ToolTimingRecord
} from './backgroundTaskHelpers'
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

const CLOCK_SKEW_TRACK_THRESHOLD_MS = 500

function computeHostClockOffsetMs(envelopeTs: unknown, localNow: number, prevOffset: number): number {
  if (typeof envelopeTs !== 'number' || !Number.isFinite(envelopeTs) || envelopeTs <= 0) {
    return prevOffset
  }
  const sampleOffset = envelopeTs - localNow
  if (Math.abs(sampleOffset) < CLOCK_SKEW_TRACK_THRESHOLD_MS) {
    return 0
  }
  return prevOffset === 0 ? sampleOffset : Math.round(prevOffset * 0.7 + sampleOffset * 0.3)
}

function computeSessionPendingQuestion(
  messages: ChatMessage[] | undefined,
  stream: StreamingTurnState | undefined,
  isSending: boolean
): boolean {
  if (stream?.questionRequestId && (stream.questions?.length ?? 0) > 0) {
    return true
  }
  if (!messages || messages.length === 0) return false
  return Boolean(
    findActivePendingQuestions(messages, {
      isSending,
      hasStreaming: Boolean(stream)
    })
  )
}

function updatePendingQuestionMap(
  prev: Record<string, boolean>,
  sessionId: string,
  nextValue: boolean
): Record<string, boolean> {
  const prevValue = Boolean(prev[sessionId])
  if (prevValue === nextValue) return prev
  if (!nextValue) {
    if (!(sessionId in prev)) return prev
    const next = { ...prev }
    delete next[sessionId]
    return next
  }
  return { ...prev, [sessionId]: true }
}

const PENDING_QUESTION_AFFECTING_EVENTS = new Set<EventEnvelope['event']['type']>([
  'questions.updated',
  'turn.started',
  'turn.steered',
  'turn.completed',
  'error'
])

const BACKGROUND_TASK_AFFECTING_EVENTS = new Set<EventEnvelope['event']['type']>([
  'tool.call',
  'turn.started',
  'turn.steered',
  'turn.completed',
  'error'
])

function updateBackgroundTasksMap(
  prev: Record<string, SessionBackgroundTask[]>,
  sessionId: string,
  nextTasks: SessionBackgroundTask[]
): Record<string, SessionBackgroundTask[]> {
  if (nextTasks.length === 0) {
    if (!(sessionId in prev)) return prev
    const next = { ...prev }
    delete next[sessionId]
    return next
  }
  return { ...prev, [sessionId]: nextTasks }
}

const MAX_STREAMING_WARNINGS = 100
const MAX_TOOL_ARGS_CHARS = 4096
export const OPTIMISTIC_USER_PREFIX = 'optimistic-user-'
const OPTIMISTIC_MATCH_CLOCK_SKEW_MS = 5000
export const DEFAULT_MAX_CACHED_MESSAGE_SESSIONS = 40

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
  activeToolCount?: number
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
  pendingQuestionBySession: Record<string, boolean>
  backgroundTasksBySession: Record<string, SessionBackgroundTask[]>
  lastSeqBySession: Record<string, number>
  sendingBySession: Record<string, boolean>
  turnStartedAtBySession: Record<string, number | undefined>
  liveSpeedBySession: Record<string, LiveTokenSpeedSample | undefined>
  lastTurnSpeedBySession: Record<string, CompletedTurnSpeedRecord | undefined>
  /** Estimated (hostTime - localClock) offset in ms for remote clients with skewed clocks (0 when aligned). */
  hostClockOffsetMs: number
  resumingBySession: Record<string, boolean>
  compactingBySession: Record<string, boolean>
  compactedContextStaleBySession: Record<string, boolean>
  compactErrorBySession: Record<string, string | null>
  errorBySession: Record<string, string | null>
  sessionLoadErrorBySession: Record<string, string | null>
  recoverableErrorBySession: Record<string, SessionRecoverableError | null>
  stalledBySession: Record<string, TurnStallInfo | null>
  supportsSteerBySession: Record<string, boolean>
  serviceTierBySession: Record<string, string | null | undefined>
  reasoningSummaryBySession: Record<string, ReasoningSummaryLevel | null | undefined>

  loadSession(sessionId: string): Promise<void>
  loadEngineModels(engine: EngineId, options?: { refresh?: boolean }): Promise<ModelOption[]>
  clearSessionEngineCache(sessionId: string): void
  setSessionCodexPrefs(
    sessionId: string,
    patch: { serviceTier?: string | null; reasoningSummary?: ReasoningSummaryLevel | null }
  ): void
  evictSessions(sessionIds: Iterable<string>): void
  pruneSessions(validSessionIds: ReadonlySet<string>): void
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
  handleEnvelopes(envelopes: readonly EventEnvelope[]): void
  sendPrompt(input: {
    sessionId: string
    text: string
    mode?: UnifiedMode
    model?: string | null
    thoughtLevel?: string | null
    serviceTier?: string | null
    reasoningSummary?: ReasoningSummaryLevel | null
    attachments?: StagedAttachment[]
    referencedSessionIds?: string[]
    /** Optional UI snapshot for immediate optimistic rendering (not sent over transport). */
    referencedSessions?: ChatSessionReference[]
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
  maxCachedMessageSessions?: number
  /**
   * Optional predicate controlling whether background control events (turn.completed / error / checkpoint.created)
   * should immediately pull persisted messages via loadSession(sessionId). Defaults to true when omitted.
   */
  shouldSyncSession?: (sessionId: string) => boolean
}

export function createChatStore(deps: ChatStoreDeps) {
  const { transport, refreshWorkspace } = deps
  const shouldSyncSession = (sessionId: string): boolean =>
    deps.shouldSyncSession ? deps.shouldSyncSession(sessionId) : true
  const maxCachedMessageSessions = Math.max(
    1,
    deps.maxCachedMessageSessions ?? DEFAULT_MAX_CACHED_MESSAGE_SESSIONS
  )
  const epochs = new Map<string, string>()
  const snapshotVersions = new Map<string, number>()
  const approvalVersions = new Map<string, number>()
  const messageVersions = new Map<string, number>()
  const loadSeqBySession = new Map<string, number>()
  const abortVersions = new Map<string, number>()
  const sendSeqBySession = new Map<string, number>()
  const messageCacheOrder = new Set<string>()
  const engineModelRequests = new Map<EngineId, Promise<ModelOption[]>>()
  const localSendErrorBySession = new Set<string>()
  const toolTimingBySession = new Map<string, Record<string, ToolTimingRecord>>()

  const MAX_TOOL_TIMING_ENTRIES_PER_SESSION = 200
  const recordToolTiming = (
    sessionId: string,
    callId: string,
    status: ChatToolCallItem['status'],
    eventTs: number
  ): void => {
    let map = toolTimingBySession.get(sessionId)
    if (!map) {
      map = {}
      toolTimingBySession.set(sessionId, map)
    }
    const existing = map[callId]
    if (!existing) {
      map[callId] = {
        startedAt: eventTs,
        updatedAt: eventTs,
        ...(status === 'done' || status === 'error' ? { completedAt: eventTs } : {})
      }
    } else {
      map[callId] = {
        startedAt: existing.startedAt,
        updatedAt: Math.max(existing.updatedAt, eventTs),
        completedAt:
          status === 'done' || status === 'error'
            ? existing.completedAt ?? eventTs
            : undefined
      }
    }
    const keys = Object.keys(map)
    if (keys.length > MAX_TOOL_TIMING_ENTRIES_PER_SESSION) {
      let overflow = keys.length - MAX_TOOL_TIMING_ENTRIES_PER_SESSION
      // First evict oldest completed tool records so active running tasks keep accurate start times
      for (const key of keys) {
        if (overflow <= 0) break
        if (key === callId) continue
        if (map[key]?.completedAt !== undefined) {
          delete map[key]
          overflow -= 1
        }
      }
      if (overflow > 0) {
        for (const key of Object.keys(map)) {
          if (overflow <= 0) break
          if (key === callId) continue
          delete map[key]
          overflow -= 1
        }
      }
    }
  }

  const recomputeSessionBackgroundTasks = (
    sessionId: string,
    messages: ChatMessage[] | undefined,
    stream: StreamingTurnState | undefined,
    isSessionRunning: boolean
  ): SessionBackgroundTask[] =>
    deriveSessionBackgroundTasks({
      messages,
      streamingToolCalls: stream?.toolCalls,
      toolTimingByCallId: toolTimingBySession.get(sessionId),
      isSessionRunning
    })
  let generation = 0

  const bumpApprovalVersion = (sessionId: string) => {
    approvalVersions.set(sessionId, (approvalVersions.get(sessionId) ?? 0) + 1)
  }

  const bumpMessageVersion = (sessionId: string) => {
    messageVersions.set(sessionId, (messageVersions.get(sessionId) ?? 0) + 1)
  }

  const bumpAbortVersion = (sessionId: string) => {
    abortVersions.set(sessionId, (abortVersions.get(sessionId) ?? 0) + 1)
  }

  const removeSessionKeys = <T,>(
    record: Record<string, T>,
    toRemove: ReadonlySet<string>
  ): Record<string, T> => {
    let changed = false
    const next: Record<string, T> = {}
    for (const [key, val] of Object.entries(record)) {
      if (toRemove.has(key)) {
        changed = true
      } else {
        next[key] = val
      }
    }
    return changed ? next : record
  }

  const clearModuleSessionTracking = (toRemove: ReadonlySet<string>): void => {
    for (const id of toRemove) {
      epochs.delete(id)
      snapshotVersions.delete(id)
      approvalVersions.delete(id)
      messageVersions.delete(id)
      loadSeqBySession.delete(id)
      abortVersions.delete(id)
      sendSeqBySession.delete(id)
      messageCacheOrder.delete(id)
      localSendErrorBySession.delete(id)
      toolTimingBySession.delete(id)
    }
  }

  const stripSessionsFromMapFields = (
    source: {
      messagesBySession: ChatState['messagesBySession']
      streamingBySession: ChatState['streamingBySession']
      usageSummaryBySession: ChatState['usageSummaryBySession']
      liveUsageBySession: ChatState['liveUsageBySession']
      modelsBySession: ChatState['modelsBySession']
      rateLimitBySession: ChatState['rateLimitBySession']
      approvalsBySession: ChatState['approvalsBySession']
      pendingQuestionBySession: ChatState['pendingQuestionBySession']
      backgroundTasksBySession: ChatState['backgroundTasksBySession']
      lastSeqBySession: ChatState['lastSeqBySession']
      sendingBySession: ChatState['sendingBySession']
      turnStartedAtBySession: ChatState['turnStartedAtBySession']
      liveSpeedBySession: ChatState['liveSpeedBySession']
      lastTurnSpeedBySession: ChatState['lastTurnSpeedBySession']
      resumingBySession: ChatState['resumingBySession']
      compactingBySession: ChatState['compactingBySession']
      compactedContextStaleBySession: ChatState['compactedContextStaleBySession']
      compactErrorBySession: ChatState['compactErrorBySession']
      errorBySession: ChatState['errorBySession']
      sessionLoadErrorBySession: ChatState['sessionLoadErrorBySession']
      recoverableErrorBySession: ChatState['recoverableErrorBySession']
      stalledBySession: ChatState['stalledBySession']
      supportsSteerBySession: ChatState['supportsSteerBySession']
      serviceTierBySession: ChatState['serviceTierBySession']
      reasoningSummaryBySession: ChatState['reasoningSummaryBySession']
    },
    toRemove: ReadonlySet<string>
  ) => ({
    messagesBySession: removeSessionKeys(source.messagesBySession, toRemove),
    streamingBySession: removeSessionKeys(source.streamingBySession, toRemove),
    usageSummaryBySession: removeSessionKeys(source.usageSummaryBySession, toRemove),
    liveUsageBySession: removeSessionKeys(source.liveUsageBySession, toRemove),
    modelsBySession: removeSessionKeys(source.modelsBySession, toRemove),
    rateLimitBySession: removeSessionKeys(source.rateLimitBySession, toRemove),
    approvalsBySession: removeSessionKeys(source.approvalsBySession, toRemove),
    pendingQuestionBySession: removeSessionKeys(source.pendingQuestionBySession, toRemove),
    backgroundTasksBySession: removeSessionKeys(source.backgroundTasksBySession, toRemove),
    lastSeqBySession: removeSessionKeys(source.lastSeqBySession, toRemove),
    sendingBySession: removeSessionKeys(source.sendingBySession, toRemove),
    turnStartedAtBySession: removeSessionKeys(source.turnStartedAtBySession, toRemove),
    liveSpeedBySession: removeSessionKeys(source.liveSpeedBySession, toRemove),
    lastTurnSpeedBySession: removeSessionKeys(source.lastTurnSpeedBySession, toRemove),
    resumingBySession: removeSessionKeys(source.resumingBySession, toRemove),
    compactingBySession: removeSessionKeys(source.compactingBySession, toRemove),
    compactedContextStaleBySession: removeSessionKeys(
      source.compactedContextStaleBySession,
      toRemove
    ),
    compactErrorBySession: removeSessionKeys(source.compactErrorBySession, toRemove),
    errorBySession: removeSessionKeys(source.errorBySession, toRemove),
    sessionLoadErrorBySession: removeSessionKeys(source.sessionLoadErrorBySession, toRemove),
    recoverableErrorBySession: removeSessionKeys(source.recoverableErrorBySession, toRemove),
    stalledBySession: removeSessionKeys(source.stalledBySession, toRemove),
    supportsSteerBySession: removeSessionKeys(source.supportsSteerBySession, toRemove),
    serviceTierBySession: removeSessionKeys(source.serviceTierBySession, toRemove),
    reasoningSummaryBySession: removeSessionKeys(source.reasoningSummaryBySession, toRemove)
  })

  const touchMessageLruAndCollectEvictions = (
    sessionId: string,
    state: Pick<
      ChatState,
      | 'sendingBySession'
      | 'streamingBySession'
      | 'compactingBySession'
      | 'resumingBySession'
      | 'approvalsBySession'
      | 'pendingQuestionBySession'
    >
  ): Set<string> | null => {
    messageCacheOrder.delete(sessionId)
    messageCacheOrder.add(sessionId)
    if (messageCacheOrder.size <= maxCachedMessageSessions) {
      return null
    }
    const evicted = new Set<string>()
    for (const candidateId of [...messageCacheOrder]) {
      if (messageCacheOrder.size <= maxCachedMessageSessions) break
      if (candidateId === sessionId) continue
      const isBusy = Boolean(
        state.sendingBySession[candidateId] ||
          state.streamingBySession[candidateId] ||
          state.compactingBySession[candidateId] ||
          state.resumingBySession[candidateId] ||
          state.pendingQuestionBySession[candidateId] ||
          (state.approvalsBySession[candidateId]?.length ?? 0) > 0
      )
      if (isBusy) continue
      messageCacheOrder.delete(candidateId)
      evicted.add(candidateId)
    }
    if (evicted.size === 0) return null
    clearModuleSessionTracking(evicted)
    return evicted
  }

  const withMessageLruEviction = (
    baseState: ChatState,
    sessionId: string,
    nextMessagesMap: Record<string, ChatMessage[]>,
    patch: Partial<ChatState>
  ): Partial<ChatState> => {
    const mergedState = { ...baseState, ...patch, messagesBySession: nextMessagesMap }
    const evicted = touchMessageLruAndCollectEvictions(sessionId, mergedState)
    if (!evicted) {
      return { ...patch, messagesBySession: nextMessagesMap }
    }
    return {
      ...patch,
      ...stripSessionsFromMapFields(mergedState, evicted)
    }
  }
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
    pendingQuestionBySession: {},
    backgroundTasksBySession: {},
    lastSeqBySession: {},
    sendingBySession: {},
    turnStartedAtBySession: {},
    liveSpeedBySession: {},
    lastTurnSpeedBySession: {},
    hostClockOffsetMs: 0,
    resumingBySession: {},
    compactingBySession: {},
    compactedContextStaleBySession: {},
    compactErrorBySession: {},
    errorBySession: {},
    sessionLoadErrorBySession: {},
    recoverableErrorBySession: {},
    stalledBySession: {},
    supportsSteerBySession: {},
    serviceTierBySession: {},
    reasoningSummaryBySession: {},

    clearSessionEngineCache(sessionId) {
      if (!sessionId) return
      const target = new Set([sessionId])
      set((state) => ({
        modelsBySession: removeSessionKeys(state.modelsBySession, target),
        rateLimitBySession: removeSessionKeys(state.rateLimitBySession, target),
        supportsSteerBySession: removeSessionKeys(state.supportsSteerBySession, target),
        serviceTierBySession: removeSessionKeys(state.serviceTierBySession, target),
        reasoningSummaryBySession: removeSessionKeys(state.reasoningSummaryBySession, target)
      }))
    },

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

    evictSessions(sessionIds) {
      const toRemove = new Set<string>()
      for (const id of sessionIds) {
        if (id) toRemove.add(id)
      }
      if (toRemove.size === 0) return
      clearModuleSessionTracking(toRemove)
      set((state) => stripSessionsFromMapFields(state, toRemove))
    },

    pruneSessions(validSessionIds) {
      const state = get()
      const candidates = new Set<string>()
      const collect = (rec: Record<string, unknown>) => {
        for (const key of Object.keys(rec)) {
          if (!validSessionIds.has(key)) candidates.add(key)
        }
      }
      collect(state.messagesBySession)
      collect(state.streamingBySession)
      collect(state.usageSummaryBySession)
      collect(state.liveUsageBySession)
      collect(state.modelsBySession)
      collect(state.rateLimitBySession)
      collect(state.approvalsBySession)
      collect(state.pendingQuestionBySession)
      collect(state.backgroundTasksBySession)
      collect(state.lastSeqBySession)
      collect(state.sendingBySession)
      collect(state.turnStartedAtBySession)
      collect(state.liveSpeedBySession)
      collect(state.lastTurnSpeedBySession)
      collect(state.resumingBySession)
      collect(state.compactingBySession)
      collect(state.compactedContextStaleBySession)
      collect(state.compactErrorBySession)
      collect(state.errorBySession)
      collect(state.sessionLoadErrorBySession)
      collect(state.recoverableErrorBySession)
      collect(state.stalledBySession)
      collect(state.supportsSteerBySession)
      collect(state.serviceTierBySession)
      collect(state.reasoningSummaryBySession)
      for (const key of epochs.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of snapshotVersions.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of approvalVersions.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of messageVersions.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of loadSeqBySession.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of abortVersions.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of sendSeqBySession.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of messageCacheOrder) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of localSendErrorBySession) if (!validSessionIds.has(key)) candidates.add(key)
      for (const key of toolTimingBySession.keys()) if (!validSessionIds.has(key)) candidates.add(key)
      if (candidates.size > 0) {
        get().evictSessions(candidates)
      }
    },

    reset() {
      generation++
      epochs.clear()
      snapshotVersions.clear()
      approvalVersions.clear()
      messageVersions.clear()
      loadSeqBySession.clear()
      abortVersions.clear()
      sendSeqBySession.clear()
      messageCacheOrder.clear()
      engineModelRequests.clear()
      localSendErrorBySession.clear()
      toolTimingBySession.clear()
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
        pendingQuestionBySession: {},
        backgroundTasksBySession: {},
        lastSeqBySession: {},
        sendingBySession: {},
        turnStartedAtBySession: {},
        liveSpeedBySession: {},
        lastTurnSpeedBySession: {},
        hostClockOffsetMs: 0,
        resumingBySession: {},
        compactingBySession: {},
        compactedContextStaleBySession: {},
        compactErrorBySession: {},
        errorBySession: {},
        sessionLoadErrorBySession: {},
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
      const msgVer = messageVersions.get(sessionId) ?? 0
      const abortVer = abortVersions.get(sessionId) ?? 0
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
        const messagesStale = (messageVersions.get(sessionId) ?? 0) !== msgVer
        const abortedDuringLoad = (abortVersions.get(sessionId) ?? 0) !== abortVer
        const effectiveHasActiveTurn = !abortedDuringLoad && runtime.hasActiveTurn === true
        const nextSendingForSession =
          effectiveHasActiveTurn ? true : Boolean(state.sendingBySession[sessionId])
        const nextMessages = nextSendingForSession
          ? mergeUnpersistedOptimisticMessages(state.messagesBySession[sessionId] ?? [], messages)
          : messages
        const activeMessages = messagesStale ? state.messagesBySession[sessionId] : nextMessages
        const nextErrorBySession = recoverableError
          ? {
              ...state.errorBySession,
              [sessionId]: state.errorBySession[sessionId] ?? recoverableError.message
            }
          : !localSendErrorBySession.has(sessionId) && state.errorBySession[sessionId] != null
            ? { ...state.errorBySession, [sessionId]: null }
            : state.errorBySession
        const nextSessionLoadErrorBySession =
          state.sessionLoadErrorBySession[sessionId] != null
            ? { ...state.sessionLoadErrorBySession, [sessionId]: null }
            : state.sessionLoadErrorBySession
        const nextPendingQuestionBySession = updatePendingQuestionMap(
          state.pendingQuestionBySession,
          sessionId,
          computeSessionPendingQuestion(
            activeMessages,
            state.streamingBySession[sessionId],
            nextSendingForSession
          )
        )
        const nextBackgroundTasksBySession = updateBackgroundTasksMap(
          state.backgroundTasksBySession,
          sessionId,
          recomputeSessionBackgroundTasks(
            sessionId,
            activeMessages,
            state.streamingBySession[sessionId],
            nextSendingForSession
          )
        )
        const resolvedActiveTurnStart =
          typeof runtime.activeTurnStartedAt === 'number' &&
          Number.isFinite(runtime.activeTurnStartedAt) &&
          runtime.activeTurnStartedAt > 0
            ? runtime.activeTurnStartedAt
            : state.turnStartedAtBySession[sessionId] ?? Date.now()
        const patch: Partial<ChatState> = {
          ...(effectiveHasActiveTurn && !state.sendingBySession[sessionId]
            ? {
                sendingBySession: { ...state.sendingBySession, [sessionId]: true },
                turnStartedAtBySession: {
                  ...state.turnStartedAtBySession,
                  [sessionId]: resolvedActiveTurnStart
                }
              }
            : effectiveHasActiveTurn &&
                typeof runtime.activeTurnStartedAt === 'number' &&
                runtime.activeTurnStartedAt > 0 &&
                state.turnStartedAtBySession[sessionId] !== runtime.activeTurnStartedAt
              ? {
                  turnStartedAtBySession: {
                    ...state.turnStartedAtBySession,
                    [sessionId]: runtime.activeTurnStartedAt
                  }
                }
              : {}),
          pendingQuestionBySession: nextPendingQuestionBySession,
          backgroundTasksBySession: nextBackgroundTasksBySession,
          modelsBySession: { ...state.modelsBySession, [sessionId]: runtime.models },
          rateLimitBySession: { ...state.rateLimitBySession, [sessionId]: runtime.rateLimit },
          approvalsBySession: approvalsStale
            ? state.approvalsBySession
            : { ...state.approvalsBySession, [sessionId]: runtime.pendingApprovals },
          usageSummaryBySession: { ...state.usageSummaryBySession, [sessionId]: usageSummary },
          sessionLoadErrorBySession: nextSessionLoadErrorBySession,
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
                    lastActivityLabel: runtime.lastActivityLabel ?? null,
                    activeToolCount: runtime.activeToolCount ?? 0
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
          ...(runtime?.reasoningSummary !== undefined
            ? {
                reasoningSummaryBySession: {
                  ...state.reasoningSummaryBySession,
                  [sessionId]: runtime.reasoningSummary
                }
              }
            : {}),
          ...(typeof runtime?.latestSeq === 'number' &&
          Number.isFinite(runtime.latestSeq) &&
          runtime.latestSeq > (state.lastSeqBySession[sessionId] ?? 0)
            ? {
                lastSeqBySession: {
                  ...state.lastSeqBySession,
                  [sessionId]: runtime.latestSeq
                }
              }
            : {}),
          errorBySession: nextErrorBySession
        }
        return messagesStale
          ? { ...patch, messagesBySession: state.messagesBySession }
          : withMessageLruEviction(
              state,
              sessionId,
              { ...state.messagesBySession, [sessionId]: nextMessages },
              patch
            )
      })
    },

    applySnapshotSync({ sessionId, latestSeq, messages, runtime, workspace, hostEpochId, reason }) {
      if (!messages || !runtime || !workspace) return
      if (reason !== 'seq-ahead' && hostEpochId && epochs.get(sessionId) === hostEpochId && latestSeq < (get().lastSeqBySession[sessionId] ?? 0)) return
      snapshotVersions.set(sessionId, (snapshotVersions.get(sessionId) ?? 0) + 1)
      loadSeqBySession.set(sessionId, (loadSeqBySession.get(sessionId) ?? 0) + 1)
      bumpApprovalVersion(sessionId)
      bumpMessageVersion(sessionId)
      if (hostEpochId) epochs.set(sessionId, hostEpochId)
      const status = workspace.sessions.find((s) => s.id === sessionId)?.status
      set((state) => {
        const recoverableError = runtime ? (runtime.recoverableError ?? null) : state.recoverableErrorBySession[sessionId] ?? null
        const nextErrorBySession =
          recoverableError === null &&
          !localSendErrorBySession.has(sessionId) &&
          state.errorBySession[sessionId] != null
            ? { ...state.errorBySession, [sessionId]: null }
            : state.errorBySession
        const isLiveStreamingTurn =
          status === 'running' ||
          status === 'waiting-approval' ||
          (status === 'waiting-input' && Boolean(state.streamingBySession[sessionId]?.questionRequestId))
        const preservedWaitingInputStream =
          status === 'waiting-input' && state.streamingBySession[sessionId]?.questionRequestId
            ? state.streamingBySession[sessionId]
            : undefined
        const nextPendingQuestionBySession = updatePendingQuestionMap(
          state.pendingQuestionBySession,
          sessionId,
          computeSessionPendingQuestion(messages, preservedWaitingInputStream, isLiveStreamingTurn)
        )
        const nextBackgroundTasksBySession = updateBackgroundTasksMap(
          state.backgroundTasksBySession,
          sessionId,
          recomputeSessionBackgroundTasks(
            sessionId,
            messages,
            preservedWaitingInputStream,
            isLiveStreamingTurn
          )
        )
        const resolvedSyncTurnStart =
          isLiveStreamingTurn
            ? (typeof runtime.activeTurnStartedAt === 'number' &&
              Number.isFinite(runtime.activeTurnStartedAt) &&
              runtime.activeTurnStartedAt > 0
                ? runtime.activeTurnStartedAt
                : state.turnStartedAtBySession[sessionId] ?? Date.now())
            : undefined
        const existingLiveSpeed = state.liveSpeedBySession[sessionId]
        const canPreserveLiveSpeed =
          isLiveStreamingTurn &&
          existingLiveSpeed != null &&
          (resolvedSyncTurnStart == null ||
            Math.abs(existingLiveSpeed.turnStartedAt - resolvedSyncTurnStart) <= 10_000)
        return withMessageLruEviction(
          state,
          sessionId,
          { ...state.messagesBySession, [sessionId]: messages },
          {
            sendingBySession: { ...state.sendingBySession, [sessionId]: isLiveStreamingTurn },
            pendingQuestionBySession: nextPendingQuestionBySession,
            backgroundTasksBySession: nextBackgroundTasksBySession,
            compactingBySession: { ...state.compactingBySession, [sessionId]: false },
            turnStartedAtBySession: {
              ...state.turnStartedAtBySession,
              [sessionId]: resolvedSyncTurnStart
            },
            lastSeqBySession: { ...state.lastSeqBySession, [sessionId]: latestSeq },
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
                      lastActivityLabel: runtime.lastActivityLabel ?? null,
                      activeToolCount: runtime.activeToolCount ?? 0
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
            sessionLoadErrorBySession: { ...state.sessionLoadErrorBySession, [sessionId]: null },
            streamingBySession: { ...state.streamingBySession, [sessionId]: preservedWaitingInputStream },
            liveSpeedBySession: canPreserveLiveSpeed
              ? state.liveSpeedBySession
              : { ...state.liveSpeedBySession, [sessionId]: undefined }
          }
        )
      })
    },

    handleEnvelope(envelope) {
      get().handleEnvelopes([envelope])
    },

    handleEnvelopes(envelopes) {
      if (!envelopes || envelopes.length === 0) return

      let unsyncedPendingQuestionSessions: Set<string> | null = null
      let unsyncedBackgroundTasksBySession: Map<string, SessionBackgroundTask[]> | null = null

      const dropCachedMessagesPatch = (
        state: ChatState,
        sessionId: string
      ): Partial<ChatState> => {
        messageCacheOrder.delete(sessionId)
        if (!(sessionId in state.messagesBySession)) return {}
        const nextMessages = { ...state.messagesBySession }
        delete nextMessages[sessionId]
        return { messagesBySession: nextMessages }
      }

      const computeEnvelopePatch = (
        state: ChatState,
        envelope: EventEnvelope
      ): Partial<ChatState> => {
        const { sessionId, seq, event } = envelope
        const nextLastSeq = { ...state.lastSeqBySession, [sessionId]: seq }
        const clearStallIfNeeded =
          state.stalledBySession[sessionId] != null
            ? { stalledBySession: { ...state.stalledBySession, [sessionId]: null } }
            : {}
        const hasActiveStream = Boolean(
          state.sendingBySession[sessionId] || state.streamingBySession[sessionId]
        )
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
              void refreshWorkspace().catch(() => undefined)
            }
            if (event.messagesRewound) {
              bumpApprovalVersion(sessionId)
              bumpMessageVersion(sessionId)
              const willSync = shouldSyncSession(sessionId)
              if (willSync) {
                void get().loadSession(sessionId).catch(() => undefined)
              }
              return {
                lastSeqBySession: nextLastSeq,
                ...(willSync ? {} : dropCachedMessagesPatch(state, sessionId)),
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
            void refreshWorkspace().catch(() => undefined)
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
                [sessionId]: createLiveTokenSpeedSample(startedAt, event.turnId)
              },
              errorBySession: { ...state.errorBySession, [sessionId]: null },
              sessionLoadErrorBySession: { ...state.sessionLoadErrorBySession, [sessionId]: null },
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
            bumpMessageVersion(sessionId)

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

            return withMessageLruEviction(
              state,
              sessionId,
              {
                ...state.messagesBySession,
                [sessionId]: nextMessages
              },
              {
                lastSeqBySession: nextLastSeq,
                ...clearStallIfNeeded,
                ...(hasPartialAssistant
                  ? {
                      streamingBySession: {
                        ...state.streamingBySession,
                        [sessionId]: nextStreamState
                      }
                    }
                  : {})
              }
            )
          }
          case 'text.delta': {
            if (!hasActiveStream) return { lastSeqBySession: nextLastSeq }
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
            if (!hasActiveStream) return { lastSeqBySession: nextLastSeq }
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
            if (!hasActiveStream) return { lastSeqBySession: nextLastSeq }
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
            if (!hasActiveStream) return { lastSeqBySession: nextLastSeq }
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
          case 'questions.updated': {
            if (!hasActiveStream) return { lastSeqBySession: nextLastSeq }
            const shouldRefreshWorkspace =
              Boolean(event.requestId) ||
              (event.questions.length === 0 && Boolean(currentStream.questionRequestId))
            if (shouldRefreshWorkspace) {
              void refreshWorkspace().catch(() => undefined)
            }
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
          }
          case 'tool.call': {
            if (!hasActiveStream) return { lastSeqBySession: nextLastSeq }
            const eventTs = resolveEnvelopeTimestamp(envelope.timestamp)
            recordToolTiming(sessionId, event.callId, event.status, eventTs)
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
            if (!hasActiveStream) return { lastSeqBySession: nextLastSeq }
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
                  lastActivityLabel: event.lastActivityLabel ?? null,
                  activeToolCount: event.activeToolCount ?? 0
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
            void refreshWorkspace().catch(() => undefined)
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
            void refreshWorkspace().catch(() => undefined)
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
              state.turnStartedAtBySession[sessionId],
              state.streamingBySession[sessionId]?.turnId
            )
            const prevLive = state.liveUsageBySession[sessionId]
            const nextLiveUsage: UnifiedUsage = event.usage.contextOnly && prevLive && !prevLive.contextOnly
              ? {
                  ...prevLive,
                  contextUsed:
                    event.usage.contextUsed !== undefined
                      ? event.usage.contextUsed
                      : prevLive.contextUsed,
                  contextWindow:
                    event.usage.contextWindow !== undefined
                      ? event.usage.contextWindow
                      : prevLive.contextWindow
                }
              : {
                  ...event.usage,
                  contextUsed:
                    event.usage.contextUsed !== undefined
                      ? event.usage.contextUsed
                      : prevLive?.contextUsed,
                  contextWindow:
                    event.usage.contextWindow !== undefined
                      ? event.usage.contextWindow
                      : prevLive?.contextWindow
                }
            return {
              lastSeqBySession: nextLastSeq,
              ...clearStallIfNeeded,
              liveUsageBySession: { ...state.liveUsageBySession, [sessionId]: nextLiveUsage },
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
            const willSync = shouldSyncSession(sessionId)
            if (willSync) {
              const syncRequest = generation
              const snapshotVer = snapshotVersions.get(sessionId)
              const loadPromise = get().loadSession(sessionId)
              const expectedLoadSeq = loadSeqBySession.get(sessionId)
              void loadPromise.catch((err) => {
                if (
                  syncRequest !== generation ||
                  loadSeqBySession.get(sessionId) !== expectedLoadSeq ||
                  snapshotVersions.get(sessionId) !== snapshotVer
                ) {
                  return
                }
                const reason = err instanceof Error ? err.message : String(err)
                set((cur) => ({
                  sessionLoadErrorBySession: {
                    ...cur.sessionLoadErrorBySession,
                    [sessionId]: `同步压缩检查点失败：${reason}`
                  },
                  errorBySession: {
                    ...cur.errorBySession,
                    [sessionId]: `同步压缩检查点失败：${reason}`
                  }
                }))
              })
            }
            return {
              lastSeqBySession: nextLastSeq,
              ...(willSync ? {} : dropCachedMessagesPatch(state, sessionId)),
              liveUsageBySession: { ...state.liveUsageBySession, [sessionId]: undefined },
              compactedContextStaleBySession: {
                ...state.compactedContextStaleBySession,
                [sessionId]: true
              }
            }
          }
          case 'turn.completed': {
            const completedStreamSnapshot = state.streamingBySession[sessionId]
            const completedAt = resolveEnvelopeTimestamp(envelope.timestamp)
            const completedSpeed = finalizeTurnSpeedRecord({
              live: state.liveSpeedBySession[sessionId],
              usage: event.usage,
              turnStartedAt: state.turnStartedAtBySession[sessionId],
              completedAt
            })
            const willSync = shouldSyncSession(sessionId)
            if (willSync) {
              const syncRequest = generation
              const snapshotVer = snapshotVersions.get(sessionId)
              const loadPromise = get().loadSession(sessionId)
              const expectedLoadSeq = loadSeqBySession.get(sessionId)
              void loadPromise.catch((err) => {
                if (
                  syncRequest !== generation ||
                  loadSeqBySession.get(sessionId) !== expectedLoadSeq ||
                  snapshotVersions.get(sessionId) !== snapshotVer
                ) {
                  return
                }
                const reason = err instanceof Error ? err.message : String(err)
                const syncErrorMessage = `回合已完成，但同步持久化消息失败（可重新加载会话重试）：${reason}`
                set((cur) => {
                  // Do not overwrite if a newer turn has already started
                  if (cur.sendingBySession[sessionId] || cur.streamingBySession[sessionId]) {
                    return {
                      sessionLoadErrorBySession: {
                        ...cur.sessionLoadErrorBySession,
                        [sessionId]: syncErrorMessage
                      }
                    }
                  }
                  const hasSnapshotContent = Boolean(
                    completedStreamSnapshot &&
                      (completedStreamSnapshot.text.trim() ||
                        completedStreamSnapshot.thinking.trim() ||
                        completedStreamSnapshot.steps.length > 0 ||
                        completedStreamSnapshot.toolCalls.length > 0 ||
                        completedStreamSnapshot.questions.length > 0)
                  )
                  const fallbackId = `unsynced-turn-${event.turnId || completedAt}`
                  const existingMessages = cur.messagesBySession[sessionId] ?? []
                  const nextMessages =
                    hasSnapshotContent &&
                    completedStreamSnapshot &&
                    !existingMessages.some((m) => m.id === fallbackId)
                      ? [
                          ...existingMessages,
                          {
                            id: fallbackId,
                            sessionId,
                            role: 'assistant' as const,
                            content: completedStreamSnapshot.text,
                            thinking: completedStreamSnapshot.thinking || undefined,
                            steps:
                              completedStreamSnapshot.steps.length > 0
                                ? completedStreamSnapshot.steps
                                : undefined,
                            stepsExplanation:
                              completedStreamSnapshot.steps.length > 0
                                ? completedStreamSnapshot.stepsExplanation
                                : undefined,
                            questions:
                              completedStreamSnapshot.questions.length > 0
                                ? completedStreamSnapshot.questions
                                : undefined,
                            toolCalls:
                              completedStreamSnapshot.toolCalls.length > 0
                                ? completedStreamSnapshot.toolCalls
                                : undefined,
                            warnings: [
                              ...completedStreamSnapshot.warnings,
                              '本条回复暂未完成历史同步，已保留流式快照；点击「重新同步」或刷新会话后将拉取持久化记录。'
                            ],
                            usage: event.usage,
                            createdAt: completedAt
                          }
                        ]
                      : existingMessages
                  return {
                    messagesBySession:
                      nextMessages !== existingMessages
                        ? { ...cur.messagesBySession, [sessionId]: nextMessages }
                        : cur.messagesBySession,
                    sessionLoadErrorBySession: {
                      ...cur.sessionLoadErrorBySession,
                      [sessionId]: syncErrorMessage
                    },
                    errorBySession: {
                      ...cur.errorBySession,
                      [sessionId]: syncErrorMessage
                    }
                  }
                })
              })
            } else {
              const stopLower = event.stopReason.toLowerCase()
              const isFailedOrCancelled =
                stopLower === 'failed' ||
                stopLower === 'error' ||
                stopLower === 'cancelled' ||
                stopLower === 'canceled' ||
                stopLower === 'interrupted'
              if (!isFailedOrCancelled && (completedStreamSnapshot?.questions?.length ?? 0) > 0) {
                if (!unsyncedPendingQuestionSessions) unsyncedPendingQuestionSessions = new Set()
                unsyncedPendingQuestionSessions.add(sessionId)
              }
              const derivedTasks = recomputeSessionBackgroundTasks(
                sessionId,
                state.messagesBySession[sessionId],
                completedStreamSnapshot,
                false
              )
              if (derivedTasks.length > 0) {
                if (!unsyncedBackgroundTasksBySession) {
                  unsyncedBackgroundTasksBySession = new Map()
                }
                unsyncedBackgroundTasksBySession.set(sessionId, derivedTasks)
              }
            }
            void refreshWorkspace().catch(() => undefined)
            return {
              lastSeqBySession: nextLastSeq,
              ...(willSync ? {} : dropCachedMessagesPatch(state, sessionId)),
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
            const isRecoverableCrash = Boolean(
              event.fatal ||
                event.recoverable ||
                event.code === 'process-exited' ||
                event.code === 'heartbeat-timeout'
            )
            if (isRecoverableCrash) {
              localSendErrorBySession.delete(sessionId)
              bumpApprovalVersion(sessionId)
            } else {
              // Preserve non-fatal turn error banner while converging persisted messages via loadSession
              localSendErrorBySession.add(sessionId)
            }
            const willSync = shouldSyncSession(sessionId)
            if (willSync) {
              const syncRequest = generation
              const snapshotVer = snapshotVersions.get(sessionId)
              const interruptedStreamSnapshot = state.streamingBySession[sessionId]
              const interruptedAt = resolveEnvelopeTimestamp(envelope.timestamp)
              const loadPromise = get().loadSession(sessionId)
              const expectedLoadSeq = loadSeqBySession.get(sessionId)
              void loadPromise.catch((err) => {
                if (
                  syncRequest !== generation ||
                  loadSeqBySession.get(sessionId) !== expectedLoadSeq ||
                  snapshotVersions.get(sessionId) !== snapshotVer
                ) {
                  return
                }
                const reason = err instanceof Error ? err.message : String(err)
                const syncErrorMessage = `同步历史消息失败：${reason}`
                set((cur) => {
                  if (cur.sendingBySession[sessionId] || cur.streamingBySession[sessionId]) {
                    return {
                      sessionLoadErrorBySession: {
                        ...cur.sessionLoadErrorBySession,
                        [sessionId]: syncErrorMessage
                      }
                    }
                  }
                  const hasSnapshotContent = Boolean(
                    interruptedStreamSnapshot &&
                      (interruptedStreamSnapshot.text.trim() ||
                        interruptedStreamSnapshot.thinking.trim() ||
                        interruptedStreamSnapshot.steps.length > 0 ||
                        interruptedStreamSnapshot.toolCalls.length > 0 ||
                        interruptedStreamSnapshot.questions.length > 0)
                  )
                  const fallbackId = `unsynced-err-${envelope.seq || interruptedAt}`
                  const existingMessages = cur.messagesBySession[sessionId] ?? []
                  const nextMessages =
                    hasSnapshotContent &&
                    interruptedStreamSnapshot &&
                    !existingMessages.some((m) => m.id === fallbackId)
                      ? [
                          ...existingMessages,
                          {
                            id: fallbackId,
                            sessionId,
                            role: 'assistant' as const,
                            content: interruptedStreamSnapshot.text,
                            thinking: interruptedStreamSnapshot.thinking || undefined,
                            steps:
                              interruptedStreamSnapshot.steps.length > 0
                                ? interruptedStreamSnapshot.steps
                                : undefined,
                            stepsExplanation:
                              interruptedStreamSnapshot.steps.length > 0
                                ? interruptedStreamSnapshot.stepsExplanation
                                : undefined,
                            questions:
                              interruptedStreamSnapshot.questions.length > 0
                                ? interruptedStreamSnapshot.questions
                                : undefined,
                            toolCalls:
                              interruptedStreamSnapshot.toolCalls.length > 0
                                ? interruptedStreamSnapshot.toolCalls
                                : undefined,
                            warnings: [
                              ...interruptedStreamSnapshot.warnings,
                              '本回合中断且暂未完成历史同步，已保留流式部分内容；点击「重新同步」或刷新会话后将拉取持久化记录。'
                            ],
                            createdAt: interruptedAt
                          }
                        ]
                      : existingMessages
                  return {
                    messagesBySession:
                      nextMessages !== existingMessages
                        ? { ...cur.messagesBySession, [sessionId]: nextMessages }
                        : cur.messagesBySession,
                    sessionLoadErrorBySession: {
                      ...cur.sessionLoadErrorBySession,
                      [sessionId]: syncErrorMessage
                    }
                  }
                })
              })
            } else {
              const derivedTasks = recomputeSessionBackgroundTasks(
                sessionId,
                state.messagesBySession[sessionId],
                state.streamingBySession[sessionId],
                false
              )
              if (derivedTasks.length > 0) {
                if (!unsyncedBackgroundTasksBySession) {
                  unsyncedBackgroundTasksBySession = new Map()
                }
                unsyncedBackgroundTasksBySession.set(sessionId, derivedTasks)
              }
            }
            void refreshWorkspace().catch(() => undefined)
            return {
              lastSeqBySession: nextLastSeq,
              ...(willSync ? {} : dropCachedMessagesPatch(state, sessionId)),
              ...clearStallIfNeeded,
              sendingBySession: { ...state.sendingBySession, [sessionId]: false },
              turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
              liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
              streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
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
      }

      set((initialState) => {
        let state = initialState
        let changed = false
        let pendingQuestionDirtySessions: Set<string> | null = null
        let backgroundTaskDirtySessions: Set<string> | null = null
        let latestEnvelopeTs: number | undefined
        for (const envelope of envelopes) {
          const prevSeq = state.lastSeqBySession[envelope.sessionId] ?? 0
          if (envelope.seq <= prevSeq) continue
          if (
            typeof envelope.timestamp === 'number' &&
            Number.isFinite(envelope.timestamp) &&
            envelope.timestamp > 0
          ) {
            latestEnvelopeTs = envelope.timestamp
          }
          const patch = computeEnvelopePatch(state, envelope)
          state = { ...state, ...patch }
          changed = true
          if (PENDING_QUESTION_AFFECTING_EVENTS.has(envelope.event.type)) {
            if (!pendingQuestionDirtySessions) pendingQuestionDirtySessions = new Set()
            pendingQuestionDirtySessions.add(envelope.sessionId)
          }
          if (BACKGROUND_TASK_AFFECTING_EVENTS.has(envelope.event.type)) {
            if (!backgroundTaskDirtySessions) backgroundTaskDirtySessions = new Set()
            backgroundTaskDirtySessions.add(envelope.sessionId)
          }
        }
        if (latestEnvelopeTs !== undefined) {
          const nextClockOffset = computeHostClockOffsetMs(
            latestEnvelopeTs,
            Date.now(),
            state.hostClockOffsetMs
          )
          if (nextClockOffset !== state.hostClockOffsetMs) {
            state = { ...state, hostClockOffsetMs: nextClockOffset }
          }
        }
        if (pendingQuestionDirtySessions) {
          let nextPending = state.pendingQuestionBySession
          for (const sid of pendingQuestionDirtySessions) {
            nextPending = updatePendingQuestionMap(
              nextPending,
              sid,
              Boolean(unsyncedPendingQuestionSessions?.has(sid)) ||
                computeSessionPendingQuestion(
                  state.messagesBySession[sid],
                  state.streamingBySession[sid],
                  Boolean(state.sendingBySession[sid])
                )
            )
          }
          if (nextPending !== state.pendingQuestionBySession) {
            state = { ...state, pendingQuestionBySession: nextPending }
          }
        }
        if (backgroundTaskDirtySessions) {
          let nextBackground = state.backgroundTasksBySession
          for (const sid of backgroundTaskDirtySessions) {
            const retained = unsyncedBackgroundTasksBySession?.get(sid)
            nextBackground = updateBackgroundTasksMap(
              nextBackground,
              sid,
              retained ??
                recomputeSessionBackgroundTasks(
                  sid,
                  state.messagesBySession[sid],
                  state.streamingBySession[sid],
                  Boolean(state.sendingBySession[sid])
                )
            )
          }
          if (nextBackground !== state.backgroundTasksBySession) {
            state = { ...state, backgroundTasksBySession: nextBackground }
          }
        }
        return changed ? state : initialState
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
        ...(input.referencedSessions && input.referencedSessions.length > 0
          ? { referencedSessions: input.referencedSessions }
          : {}),
        createdAt: Date.now()
      }
      const sentAt = Date.now()
      if (rewindFromMessageId || retryMessageId) {
        bumpMessageVersion(input.sessionId)
      }
      if (rewindFromMessageId) {
        bumpApprovalVersion(input.sessionId)
      }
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
        const nextMessagesForSession = [...baseMessages, optimisticMsg]
        const nextStreamForSession = rewindFromMessageId
          ? undefined
          : state.streamingBySession[input.sessionId]
        const nextPendingQuestionBySession = updatePendingQuestionMap(
          state.pendingQuestionBySession,
          input.sessionId,
          computeSessionPendingQuestion(nextMessagesForSession, nextStreamForSession, true)
        )
        const nextBackgroundTasksBySession = updateBackgroundTasksMap(
          state.backgroundTasksBySession,
          input.sessionId,
          recomputeSessionBackgroundTasks(
            input.sessionId,
            nextMessagesForSession,
            nextStreamForSession,
            true
          )
        )
        return withMessageLruEviction(
          state,
          input.sessionId,
          {
            ...state.messagesBySession,
            [input.sessionId]: nextMessagesForSession
          },
          {
            pendingQuestionBySession: nextPendingQuestionBySession,
            backgroundTasksBySession: nextBackgroundTasksBySession,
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
        )
      })
      const request = generation
      const loadSeqBeforeSend = loadSeqBySession.get(input.sessionId) ?? 0
      const abortVerAtSend = abortVersions.get(input.sessionId) ?? 0
      const mySendSeq = (sendSeqBySession.get(input.sessionId) ?? 0) + 1
      sendSeqBySession.set(input.sessionId, mySendSeq)
      try {
        const { referencedSessions: _optimisticRefs, ...transportInput } = input
        await transport.sendPrompt(
          rewindFromMessageId
            ? { ...transportInput, rewindFromMessageId, retryMessageId: undefined }
            : retryMessageId
              ? { ...transportInput, retryMessageId }
              : transportInput
        )
      } catch (err) {
        if (generation !== request || sendSeqBySession.get(input.sessionId) !== mySendSeq) {
          return false
        }
        const didLoadSessionDuringSend =
          (loadSeqBySession.get(input.sessionId) ?? 0) > loadSeqBeforeSend
        const hasBackendRecoverableError =
          didLoadSessionDuringSend && Boolean(get().recoverableErrorBySession[input.sessionId])
        if (!hasBackendRecoverableError) {
          localSendErrorBySession.add(input.sessionId)
        }
        set((state) => {
          const restoredMessages = didLoadSessionDuringSend
            ? (state.messagesBySession[input.sessionId] ?? [])
            : rewindFromMessageId || retryMessageId
              ? previousMessages
              : (state.messagesBySession[input.sessionId] ?? []).filter(
                  (m) => m.id !== optimisticId
                )
          const currentStream = state.streamingBySession[input.sessionId]
          const existingBackendError = didLoadSessionDuringSend
            ? (state.errorBySession[input.sessionId] ??
              state.recoverableErrorBySession[input.sessionId]?.message ??
              null)
            : null
          return {
            messagesBySession: {
              ...state.messagesBySession,
              [input.sessionId]: restoredMessages
            },
            pendingQuestionBySession: updatePendingQuestionMap(
              state.pendingQuestionBySession,
              input.sessionId,
              computeSessionPendingQuestion(restoredMessages, currentStream, false)
            ),
            backgroundTasksBySession: updateBackgroundTasksMap(
              state.backgroundTasksBySession,
              input.sessionId,
              recomputeSessionBackgroundTasks(
                input.sessionId,
                restoredMessages,
                currentStream,
                false
              )
            ),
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
              [input.sessionId]:
                existingBackendError || (err instanceof Error ? err.message : String(err))
            }
          }
        })
        return false
      }
      if (generation === request && sendSeqBySession.get(input.sessionId) === mySendSeq) {
        if ((abortVersions.get(input.sessionId) ?? 0) !== abortVerAtSend) {
          // User requested abort while sendPrompt was still in transit; if the backend received
          // abortTurn before executePrompt registered activeTurns, abort the newly-started turn now.
          const rt = await transport.getSessionRuntime(input.sessionId).catch(() => null)
          if (generation !== request || sendSeqBySession.get(input.sessionId) !== mySendSeq) {
            return true
          }
          if (rt?.hasActiveTurn === true) {
            bumpAbortVersion(input.sessionId)
            await transport.abortTurn(input.sessionId).catch(() => undefined)
            if (generation !== request || sendSeqBySession.get(input.sessionId) !== mySendSeq) {
              return true
            }
            bumpApprovalVersion(input.sessionId)
            set((state) => ({
              sendingBySession: { ...state.sendingBySession, [input.sessionId]: false },
              turnStartedAtBySession: {
                ...state.turnStartedAtBySession,
                [input.sessionId]: undefined
              },
              streamingBySession: { ...state.streamingBySession, [input.sessionId]: undefined },
              liveSpeedBySession: { ...state.liveSpeedBySession, [input.sessionId]: undefined },
              stalledBySession: { ...state.stalledBySession, [input.sessionId]: null },
              approvalsBySession: { ...state.approvalsBySession, [input.sessionId]: [] },
              pendingQuestionBySession: updatePendingQuestionMap(
                state.pendingQuestionBySession,
                input.sessionId,
                computeSessionPendingQuestion(state.messagesBySession[input.sessionId], undefined, false)
              ),
              backgroundTasksBySession: updateBackgroundTasksMap(
                state.backgroundTasksBySession,
                input.sessionId,
                recomputeSessionBackgroundTasks(
                  input.sessionId,
                  state.messagesBySession[input.sessionId],
                  undefined,
                  false
                )
              )
            }))
          }
        }
        if (shouldSyncSession(input.sessionId)) {
          await Promise.allSettled([get().loadSession(input.sessionId), refreshWorkspace()])
        } else {
          await Promise.allSettled([refreshWorkspace()])
        }
      }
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
      const request = generation
      await transport.setSessionMode(sessionId, mode)
      if (request !== generation) return
      await refreshWorkspace()
    },

    async respondApproval(sessionId, requestId, decision) {
      const request = generation
      await transport.respondApproval({ sessionId, requestId, decision })
      if (request !== generation) return
      bumpApprovalVersion(sessionId)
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
      const request = generation
      try {
        await transport.respondUserInput({ sessionId, requestId, answers })
        if (request !== generation) return false
        set((state) => {
          const cur = state.streamingBySession[sessionId]
          if (!cur || cur.questionRequestId !== requestId) return state
          const nextStream: StreamingTurnState = {
            ...cur,
            questions: [],
            questionRequestId: undefined
          }
          const nextPendingQuestionBySession = updatePendingQuestionMap(
            state.pendingQuestionBySession,
            sessionId,
            computeSessionPendingQuestion(
              state.messagesBySession[sessionId],
              nextStream,
              Boolean(state.sendingBySession[sessionId])
            )
          )
          return {
            streamingBySession: {
              ...state.streamingBySession,
              [sessionId]: nextStream
            },
            pendingQuestionBySession: nextPendingQuestionBySession
          }
        })
        void refreshWorkspace().catch(() => undefined)
        return true
      } catch {
        return false
      }
    },

    async abortTurn(sessionId) {
      const request = generation
      bumpAbortVersion(sessionId)
      await transport.abortTurn(sessionId)
      if (request !== generation) return
      bumpAbortVersion(sessionId)
      bumpApprovalVersion(sessionId)
      set((state) => ({
        sendingBySession: { ...state.sendingBySession, [sessionId]: false },
        turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
        streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
        liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
        stalledBySession: { ...state.stalledBySession, [sessionId]: null },
        approvalsBySession: { ...state.approvalsBySession, [sessionId]: [] },
        pendingQuestionBySession: updatePendingQuestionMap(
          state.pendingQuestionBySession,
          sessionId,
          computeSessionPendingQuestion(state.messagesBySession[sessionId], undefined, false)
        ),
        backgroundTasksBySession: updateBackgroundTasksMap(
          state.backgroundTasksBySession,
          sessionId,
          recomputeSessionBackgroundTasks(
            sessionId,
            state.messagesBySession[sessionId],
            undefined,
            false
          )
        )
      }))
      await refreshWorkspace()
    },

    async forceStopSession(sessionId) {
      const request = generation
      bumpAbortVersion(sessionId)
      if (typeof transport.forceStopSession === 'function') {
        await transport.forceStopSession(sessionId)
      } else {
        await transport.abortTurn(sessionId)
      }
      if (request !== generation) return
      bumpAbortVersion(sessionId)
      bumpApprovalVersion(sessionId)
      set((state) => ({
        sendingBySession: { ...state.sendingBySession, [sessionId]: false },
        compactingBySession: { ...state.compactingBySession, [sessionId]: false },
        turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
        streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
        liveSpeedBySession: { ...state.liveSpeedBySession, [sessionId]: undefined },
        stalledBySession: { ...state.stalledBySession, [sessionId]: null },
        approvalsBySession: { ...state.approvalsBySession, [sessionId]: [] },
        recoverableErrorBySession: { ...state.recoverableErrorBySession, [sessionId]: null },
        pendingQuestionBySession: updatePendingQuestionMap(
          state.pendingQuestionBySession,
          sessionId,
          computeSessionPendingQuestion(state.messagesBySession[sessionId], undefined, false)
        ),
        backgroundTasksBySession: updateBackgroundTasksMap(
          state.backgroundTasksBySession,
          sessionId,
          recomputeSessionBackgroundTasks(
            sessionId,
            state.messagesBySession[sessionId],
            undefined,
            false
          )
        )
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
      const request = generation
      localSendErrorBySession.delete(sessionId)
      set((state) => ({
        resumingBySession: { ...state.resumingBySession, [sessionId]: true }
      }))
      try {
        const runtime = await transport.resumeSession(sessionId)
        if (request !== generation) return false
        bumpApprovalVersion(sessionId)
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
        if (request !== generation) return false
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
