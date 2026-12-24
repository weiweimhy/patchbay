import type { EngineId, ReasoningSummaryLevel, UnifiedEvent, UnifiedMode } from '@shared/events'
import type { StagedAttachment } from '@shared/types'

export interface AgentStartSessionParams {
  sessionId: string
  cwd: string
  mode: UnifiedMode
  model?: string | null
  thoughtLevel?: string | null
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  externalSessionId?: string | null
}

export interface AgentPromptParams {
  sessionId: string
  cwd: string
  text: string
  mode: UnifiedMode
  model?: string | null
  thoughtLevel?: string | null
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  attachments?: StagedAttachment[]
  externalSessionId?: string | null
  /** When true, the adapter must never auto-approve permission requests (even in turbo mode). */
  forceApproval?: boolean
}

export interface AgentAdapterCallbacks {
  onEvent(sessionId: string, event: UnifiedEvent): void
  onExternalSessionId?(sessionId: string, externalSessionId: string): void
  /**
   * Optional protocol-level file mutation path report (e.g. Codex `turn/diff/updated`,
   * `item/fileChange/patchUpdated`, or approved file-edit permission targets).
   * Consumed internally by TurnBaselineTracker without emitting synthetic chat tool bubbles.
   */
  onTurnDiffPaths?(sessionId: string, paths: string[]): void
}

export interface AgentSteerParams {
  sessionId: string
  text: string
  attachments?: StagedAttachment[]
}

export interface AgentSteerResult {
  accepted: boolean
  turnId?: string
  reason?: 'no-active-turn' | 'not-steerable' | 'unsupported' | 'error'
  errorMessage?: string
}

export interface AgentForkSessionParams {
  sourceSessionId: string
  targetSessionId: string
  cwd: string
  mode: UnifiedMode
  model?: string | null
  thoughtLevel?: string | null
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  sourceExternalSessionId: string
  isLatestMessage: boolean
  lastTurnId?: string | null
}

export interface AgentForkSessionResult {
  externalSessionId: string
}

export interface IAgentAdapter {
  readonly engine: EngineId
  /** True when the underlying CLI/protocol natively supports non-destructive mid-turn steering. */
  readonly supportsSteer?: boolean
  ensureSession(params: AgentStartSessionParams, callbacks: AgentAdapterCallbacks): Promise<string>
  sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void>
  steerTurn?(params: AgentSteerParams): Promise<AgentSteerResult>
  forkExternalSession?(
    params: AgentForkSessionParams,
    callbacks: AgentAdapterCallbacks
  ): Promise<AgentForkSessionResult | null>
  setMode(sessionId: string, mode: UnifiedMode): Promise<void>
  respondApproval(sessionId: string, requestId: string, decision: 'allow' | 'deny'): Promise<void>
  respondUserInput?(
    sessionId: string,
    requestId: string,
    answers: Record<string, string[]>
  ): Promise<void>
  abortTurn(sessionId: string): Promise<void>
  compactSession(
    sessionId: string,
    checkpointMarkdown: string,
    callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }>
  closeSession(sessionId: string): Promise<void>
  disposeAll(): Promise<void>
}
