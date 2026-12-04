import { create } from 'zustand'
import type { EventEnvelope, ModelOption, RateLimitInfo, UnifiedMode, UnifiedUsage } from '@shared/events'
import type {
  ChatMessage,
  ChatToolCallItem,
  PendingApproval,
  SessionUsageSummary,
  StagedAttachment
} from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
import { clampRendererToolText, TOOL_OUTPUT_HARD_CAP_CHARS } from '../utils/outputTrim'
import { useWorkspaceStore } from './workspaceStore'

const MAX_STREAMING_WARNINGS = 100
const MAX_TOOL_ARGS_CHARS = 4096

export interface StreamingTurnState {
  turnId: string
  text: string
  thinking: string
  toolCalls: ChatToolCallItem[]
  warnings: string[]
}

interface ChatState {
  messagesBySession: Record<string, ChatMessage[]>
  streamingBySession: Record<string, StreamingTurnState | undefined>
  usageSummaryBySession: Record<string, SessionUsageSummary | undefined>
  liveUsageBySession: Record<string, UnifiedUsage | undefined>
  modelsBySession: Record<string, ModelOption[]>
  rateLimitBySession: Record<string, RateLimitInfo | undefined>
  approvalsBySession: Record<string, PendingApproval[]>
  lastSeqBySession: Record<string, number>
  sendingBySession: Record<string, boolean>
  errorBySession: Record<string, string | null>

  loadSession(sessionId: string): Promise<void>
  handleEnvelope(envelope: EventEnvelope): void
  sendPrompt(input: {
    sessionId: string
    text: string
    mode?: UnifiedMode
    model?: string | null
    thoughtLevel?: string | null
    attachments?: StagedAttachment[]
  }): Promise<void>
  setMode(sessionId: string, mode: UnifiedMode): Promise<void>
  respondApproval(sessionId: string, requestId: string, decision: 'allow' | 'deny'): Promise<void>
  abortTurn(sessionId: string): Promise<void>
  triggerCompact(sessionId: string): Promise<void>
}

export const useChatStore = create<ChatState>((set, get) => ({
  messagesBySession: {},
  streamingBySession: {},
  usageSummaryBySession: {},
  liveUsageBySession: {},
  modelsBySession: {},
  rateLimitBySession: {},
  approvalsBySession: {},
  lastSeqBySession: {},
  sendingBySession: {},
  errorBySession: {},

  async loadSession(sessionId) {
    const [messages, runtime, usageSummary] = await Promise.all([
      transport.getSessionMessages(sessionId),
      transport.getSessionRuntime(sessionId),
      transport.getSessionUsageSummary(sessionId)
    ])
    set((state) => ({
      messagesBySession: { ...state.messagesBySession, [sessionId]: messages },
      modelsBySession: { ...state.modelsBySession, [sessionId]: runtime.models },
      rateLimitBySession: { ...state.rateLimitBySession, [sessionId]: runtime.rateLimit },
      approvalsBySession: { ...state.approvalsBySession, [sessionId]: runtime.pendingApprovals },
      usageSummaryBySession: { ...state.usageSummaryBySession, [sessionId]: usageSummary }
    }))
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
            void useWorkspaceStore.getState().refreshWorkspace()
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
            errorBySession: { ...state.errorBySession, [sessionId]: null },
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
          const existing = state.approvalsBySession[sessionId] ?? []
          const nextApproval: PendingApproval = {
            sessionId,
            requestId: event.requestId,
            kind: event.kind,
            summary: event.summary,
            rawPayload: event.rawPayload,
            createdAt: envelope.timestamp
          }
          void useWorkspaceStore.getState().refreshWorkspace()
          return {
            lastSeqBySession: nextLastSeq,
            approvalsBySession: {
              ...state.approvalsBySession,
              [sessionId]: [...existing, nextApproval]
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
          void useWorkspaceStore.getState().refreshWorkspace()
          return {
            lastSeqBySession: nextLastSeq,
            sendingBySession: { ...state.sendingBySession, [sessionId]: false },
            streamingBySession: { ...state.streamingBySession, [sessionId]: undefined },
            liveUsageBySession: event.usage
              ? { ...state.liveUsageBySession, [sessionId]: event.usage }
              : state.liveUsageBySession
          }
        }
        case 'error': {
          void useWorkspaceStore.getState().refreshWorkspace()
          return {
            lastSeqBySession: nextLastSeq,
            sendingBySession: { ...state.sendingBySession, [sessionId]: false },
            errorBySession: { ...state.errorBySession, [sessionId]: event.message }
          }
        }
        default:
          return { lastSeqBySession: nextLastSeq }
      }
    })
  },

  async sendPrompt(input) {
    set((state) => ({
      sendingBySession: { ...state.sendingBySession, [input.sessionId]: true },
      errorBySession: { ...state.errorBySession, [input.sessionId]: null }
    }))
    try {
      await transport.sendPrompt(input)
      await get().loadSession(input.sessionId)
      await useWorkspaceStore.getState().refreshWorkspace()
    } catch (err) {
      set((state) => ({
        sendingBySession: { ...state.sendingBySession, [input.sessionId]: false },
        errorBySession: {
          ...state.errorBySession,
          [input.sessionId]: err instanceof Error ? err.message : String(err)
        }
      }))
    }
  },

  async setMode(sessionId, mode) {
    await transport.setSessionMode(sessionId, mode)
    await useWorkspaceStore.getState().refreshWorkspace()
  },

  async respondApproval(sessionId, requestId, decision) {
    await transport.respondApproval({ sessionId, requestId, decision })
    set((state) => ({
      approvalsBySession: {
        ...state.approvalsBySession,
        [sessionId]: (state.approvalsBySession[sessionId] ?? []).filter(
          (a) => a.requestId !== requestId
        )
      }
    }))
    await useWorkspaceStore.getState().refreshWorkspace()
  },

  async abortTurn(sessionId) {
    await transport.abortTurn(sessionId)
    set((state) => ({
      sendingBySession: { ...state.sendingBySession, [sessionId]: false }
    }))
    await useWorkspaceStore.getState().refreshWorkspace()
  },

  async triggerCompact(sessionId) {
    await transport.triggerCompact(sessionId)
    await get().loadSession(sessionId)
  }
}))
