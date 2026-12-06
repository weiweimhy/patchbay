import { create } from 'zustand'
import type { EventEnvelope, ModelOption, RateLimitInfo, UnifiedMode, UnifiedUsage } from '@shared/events'
import type { IPatchbayTransport } from '@shared/transport'
import type {
  ChatMessage,
  ChatToolCallItem,
  PendingApproval,
  SessionRecoverableError,
  SessionRuntimeState,
  SessionUsageSummary,
  StagedAttachment
} from '@shared/types'
import { clampRendererToolText, TOOL_OUTPUT_HARD_CAP_CHARS } from './outputTrim'

const MAX_STREAMING_WARNINGS = 100
const MAX_TOOL_ARGS_CHARS = 4096

export interface StreamingTurnState {
  turnId: string
  text: string
  thinking: string
  toolCalls: ChatToolCallItem[]
  warnings: string[]
}

export interface ChatState {
  messagesBySession: Record<string, ChatMessage[]>
  streamingBySession: Record<string, StreamingTurnState | undefined>
  usageSummaryBySession: Record<string, SessionUsageSummary | undefined>
  liveUsageBySession: Record<string, UnifiedUsage | undefined>
  modelsBySession: Record<string, ModelOption[]>
  rateLimitBySession: Record<string, RateLimitInfo | undefined>
  approvalsBySession: Record<string, PendingApproval[]>
  lastSeqBySession: Record<string, number>
  sendingBySession: Record<string, boolean>
  turnStartedAtBySession: Record<string, number | undefined>
  resumingBySession: Record<string, boolean>
  errorBySession: Record<string, string | null>
  recoverableErrorBySession: Record<string, SessionRecoverableError | null>

  loadSession(sessionId: string): Promise<void>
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
    attachments?: StagedAttachment[]
  }): Promise<boolean>
  setMode(sessionId: string, mode: UnifiedMode): Promise<void>
  respondApproval(sessionId: string, requestId: string, decision: 'allow' | 'deny'): Promise<void>
  abortTurn(sessionId: string): Promise<void>
  resumeSession(sessionId: string): Promise<boolean>
  triggerCompact(sessionId: string): Promise<void>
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
  >
  refreshWorkspace: () => Promise<void>
}

export function createChatStore(deps: ChatStoreDeps) {
  const { transport, refreshWorkspace } = deps
  const epochs = new Map<string, string>()
  const snapshotVersions = new Map<string, number>()
  const approvalVersions = new Map<string, number>()
  let generation = 0
  return create<ChatState>((set, get) => ({
    messagesBySession: {},
    streamingBySession: {},
    usageSummaryBySession: {},
    liveUsageBySession: {},
    modelsBySession: {},
    rateLimitBySession: {},
    approvalsBySession: {},
    lastSeqBySession: {},
    sendingBySession: {},
    turnStartedAtBySession: {},
    resumingBySession: {},
    errorBySession: {},
    recoverableErrorBySession: {},

    reset() {
      generation++
      epochs.clear()
      snapshotVersions.clear()
      approvalVersions.clear()
      set({
        messagesBySession: {},
        streamingBySession: {},
        usageSummaryBySession: {},
        liveUsageBySession: {},
        modelsBySession: {},
        rateLimitBySession: {},
        approvalsBySession: {},
        lastSeqBySession: {},
        sendingBySession: {},
        turnStartedAtBySession: {},
        resumingBySession: {},
        errorBySession: {},
        recoverableErrorBySession: {}
      })
    },

    async loadSession(sessionId) {
      const request = generation
      const version = snapshotVersions.get(sessionId)
      const approvalVer = approvalVersions.get(sessionId) ?? 0
      const [messages, runtime, usageSummary] = await Promise.all([
        transport.getSessionMessages(sessionId),
        transport.getSessionRuntime(sessionId),
        transport.getSessionUsageSummary(sessionId)
      ])
      const recoverableError = runtime.recoverableError ?? null
      if (request !== generation || version !== snapshotVersions.get(sessionId)) return
      set((state) => {
        const approvalsStale = (approvalVersions.get(sessionId) ?? 0) !== approvalVer
        return {
          messagesBySession: { ...state.messagesBySession, [sessionId]: messages },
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
          errorBySession: recoverableError
            ? {
                ...state.errorBySession,
                [sessionId]: state.errorBySession[sessionId] ?? recoverableError.message
              }
            : state.errorBySession
        }
      })
    },

    applySnapshotSync({ sessionId, latestSeq, messages, runtime, workspace, hostEpochId, reason }) {
      if (!messages || !runtime || workspace === null) return
      if (reason !== 'seq-ahead' && hostEpochId && epochs.get(sessionId) === hostEpochId && latestSeq < (get().lastSeqBySession[sessionId] ?? 0)) return
      snapshotVersions.set(sessionId, (snapshotVersions.get(sessionId) ?? 0) + 1)
      if (hostEpochId) epochs.set(sessionId, hostEpochId)
      const status = workspace?.sessions.find(s => s.id === sessionId)?.status
      set((state) => {
        const recoverableError = runtime ? (runtime.recoverableError ?? null) : state.recoverableErrorBySession[sessionId] ?? null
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
          streamingBySession: { ...state.streamingBySession, [sessionId]: undefined }
        }
      })
    },

    handleEnvelope(envelope) {
      const { sessionId, seq, event } = envelope
      const prevSeq = get().lastSeqBySession[sessionId] ?? 0
      if (seq <= prevSeq) return

      set((state) => {
        const nextLastSeq = { ...state.lastSeqBySession, [sessionId]: seq }
        const currentStream: StreamingTurnState = state.streamingBySession[sessionId] ?? {
          turnId: '',
          text: '',
          thinking: '',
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
            if (event.title) {
              void refreshWorkspace()
            }
            return {
              lastSeqBySession: nextLastSeq,
              modelsBySession: nextModels,
              rateLimitBySession: nextRate
            }
          }
          case 'turn.started':
            return {
              lastSeqBySession: nextLastSeq,
              sendingBySession: { ...state.sendingBySession, [sessionId]: true },
              turnStartedAtBySession: {
                ...state.turnStartedAtBySession,
                [sessionId]: state.turnStartedAtBySession[sessionId] ?? Date.now()
              },
              errorBySession: { ...state.errorBySession, [sessionId]: null },
              recoverableErrorBySession: { ...state.recoverableErrorBySession, [sessionId]: null },
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: {
                  turnId: event.turnId,
                  text: '',
                  thinking: '',
                  toolCalls: [],
                  warnings: []
                }
              }
            }
          case 'text.delta':
            return {
              lastSeqBySession: nextLastSeq,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: { ...currentStream, text: currentStream.text + event.text }
              }
            }
          case 'thinking.delta':
            return {
              lastSeqBySession: nextLastSeq,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: { ...currentStream, thinking: currentStream.thinking + event.text }
              }
            }
          case 'tool.call': {
            const nextTools = [...currentStream.toolCalls]
            const idx = nextTools.findIndex((t) => t.callId === event.callId)
            const item: ChatToolCallItem = {
              callId: event.callId,
              name: event.name,
              argsPreview: clampRendererToolText(event.argsPreview, MAX_TOOL_ARGS_CHARS) ?? '',
              status: event.status,
              outputPreview: clampRendererToolText(event.outputPreview, TOOL_OUTPUT_HARD_CAP_CHARS)
            }
            if (idx >= 0) nextTools[idx] = item
            else nextTools.push(item)
            return {
              lastSeqBySession: nextLastSeq,
              streamingBySession: {
                ...state.streamingBySession,
                [sessionId]: { ...currentStream, toolCalls: nextTools }
              }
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
          case 'approval.request': {
            approvalVersions.set(sessionId, (approvalVersions.get(sessionId) ?? 0) + 1)
            const existing = state.approvalsBySession[sessionId] ?? []
            const nextApproval: PendingApproval = {
              sessionId,
              requestId: event.requestId,
              kind: event.kind,
              summary: event.summary,
              rawPayload: event.rawPayload,
              createdAt: envelope.timestamp
            }
            void refreshWorkspace()
            return {
              lastSeqBySession: nextLastSeq,
              approvalsBySession: {
                ...state.approvalsBySession,
                [sessionId]: existing.some((a) => a.requestId === event.requestId)
                  ? existing
                  : [...existing, nextApproval]
              }
            }
          }
          case 'approval.resolved': {
            approvalVersions.set(sessionId, (approvalVersions.get(sessionId) ?? 0) + 1)
            const existing = state.approvalsBySession[sessionId] ?? []
            const filtered = existing.filter((a) => a.requestId !== event.requestId)
            void refreshWorkspace()
            return {
              lastSeqBySession: nextLastSeq,
              approvalsBySession: {
                ...state.approvalsBySession,
                [sessionId]: filtered
              }
            }
          }
          case 'usage.updated':
            return {
              lastSeqBySession: nextLastSeq,
              liveUsageBySession: { ...state.liveUsageBySession, [sessionId]: event.usage }
            }
          case 'checkpoint.created': {
            void get().loadSession(sessionId)
            return { lastSeqBySession: nextLastSeq }
          }
          case 'turn.completed': {
            void get().loadSession(sessionId)
            void refreshWorkspace()
            return {
              lastSeqBySession: nextLastSeq,
              sendingBySession: { ...state.sendingBySession, [sessionId]: false },
              turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
              streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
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
            void refreshWorkspace()
            return {
              lastSeqBySession: nextLastSeq,
              sendingBySession: { ...state.sendingBySession, [sessionId]: false },
              turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined },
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
      const optimisticId = `optimistic-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const optimisticMsg: ChatMessage = {
        id: optimisticId,
        sessionId: input.sessionId,
        role: 'user',
        content: input.text,
        attachments: input.attachments,
        createdAt: Date.now()
      }
      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [input.sessionId]: [...(state.messagesBySession[input.sessionId] ?? []), optimisticMsg]
        },
        sendingBySession: { ...state.sendingBySession, [input.sessionId]: true },
        turnStartedAtBySession: { ...state.turnStartedAtBySession, [input.sessionId]: Date.now() },
        errorBySession: { ...state.errorBySession, [input.sessionId]: null },
        recoverableErrorBySession: { ...state.recoverableErrorBySession, [input.sessionId]: null }
      }))
      const request = generation
      try {
        await transport.sendPrompt(input)
      } catch (err) {
        if (generation !== request) return false
        set((state) => ({
          messagesBySession: {
            ...state.messagesBySession,
            [input.sessionId]: (state.messagesBySession[input.sessionId] ?? []).filter(
              (m) => m.id !== optimisticId
            )
          },
          sendingBySession: { ...state.sendingBySession, [input.sessionId]: false },
          turnStartedAtBySession: { ...state.turnStartedAtBySession, [input.sessionId]: undefined },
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

    async abortTurn(sessionId) {
      await transport.abortTurn(sessionId)
      set((state) => ({
        sendingBySession: { ...state.sendingBySession, [sessionId]: false },
        turnStartedAtBySession: { ...state.turnStartedAtBySession, [sessionId]: undefined }
      }))
      await refreshWorkspace()
    },

    async resumeSession(sessionId) {
      if (get().resumingBySession[sessionId]) return false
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
      await transport.triggerCompact(sessionId)
      await get().loadSession(sessionId)
    }
  }))
}
