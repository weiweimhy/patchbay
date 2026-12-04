import type { EngineId, UnifiedEvent, UnifiedMode } from '@shared/events'
import type { StagedAttachment } from '@shared/types'

export interface AgentStartSessionParams {
  sessionId: string
  cwd: string
  mode: UnifiedMode
  model?: string | null
  externalSessionId?: string | null
}

export interface AgentPromptParams {
  sessionId: string
  cwd: string
  text: string
  mode: UnifiedMode
  model?: string | null
  thoughtLevel?: string | null
  attachments?: StagedAttachment[]
  externalSessionId?: string | null
}

export interface AgentAdapterCallbacks {
  onEvent(sessionId: string, event: UnifiedEvent): void
  onExternalSessionId?(sessionId: string, externalSessionId: string): void
}

export interface IAgentAdapter {
  readonly engine: EngineId
  ensureSession(params: AgentStartSessionParams, callbacks: AgentAdapterCallbacks): Promise<string>
  sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void>
  setMode(sessionId: string, mode: UnifiedMode): Promise<void>
  respondApproval(sessionId: string, requestId: string, decision: 'allow' | 'deny'): Promise<void>
  abortTurn(sessionId: string): Promise<void>
  compactSession(
    sessionId: string,
    checkpointMarkdown: string,
    callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }>
  closeSession(sessionId: string): Promise<void>
  disposeAll(): Promise<void>
}
