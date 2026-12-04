export type EngineId = 'agy' | 'codex'

export type UnifiedMode = 'read-only' | 'approve-edits' | 'auto'

export interface ModelOption {
  id: string
  label: string
  description?: string
  thoughtLevels?: string[]
  defaultThoughtLevel?: string
}

export interface RateLimitWindow {
  usedPercent: number
  windowDurationMins: number
  resetsAt: number
}

export interface RateLimitInfo {
  limitId?: string
  planType?: string
  tier?: string
  primary?: RateLimitWindow
  secondary?: RateLimitWindow
}

export interface UnifiedUsage {
  engine: EngineId
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  contextUsed?: number
  contextWindow?: number
}

export type UnifiedEvent =
  | { type: 'session.meta'; title?: string; models?: ModelOption[]; rateLimit?: RateLimitInfo }
  | { type: 'turn.started'; turnId: string }
  | { type: 'text.delta'; text: string }
  | { type: 'thinking.delta'; text: string }
  | {
      type: 'tool.call'
      callId: string
      name: string
      argsPreview: string
      status: 'running' | 'done' | 'error'
      outputPreview?: string
    }
  | {
      type: 'approval.request'
      requestId: string
      kind: 'file' | 'command' | 'other'
      summary: string
      rawPayload: unknown
    }
  | { type: 'usage.updated'; usage: UnifiedUsage }
  | { type: 'warning'; message: string }
  | {
      type: 'checkpoint.created'
      checkpointId: string
      filePath: string
      summaryMarkdown: string
      triggerReason: string
      createdAt: number
    }
  | { type: 'turn.completed'; turnId: string; usage?: UnifiedUsage; stopReason: string }
  | { type: 'error'; message: string; fatal: boolean }

export interface EventEnvelope {
  sessionId: string
  seq: number
  timestamp: number
  event: UnifiedEvent
}

export interface TerminalEvent {
  terminalId: string
  projectId: string
  type: 'data' | 'exit'
  data?: string
  exitCode?: number
}
