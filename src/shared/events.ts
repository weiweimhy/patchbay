export type EngineId = 'agy' | 'codex'

export type UnifiedMode = 'read-only' | 'approve-edits' | 'auto' | 'turbo'

export type UnifiedErrorCode = 'process-exited' | 'heartbeat-timeout' | 'unknown'

export type AgentStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'

export interface AgentStepItem {
  title: string
  status: AgentStepStatus
}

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

export type WorkflowStepExecutor = 'adapter' | 'codex-exec'
export type WorkflowRunStatus = 'idle' | 'running' | 'completed' | 'failed' | 'aborted'
export type WorkflowStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'skipped'

export interface WorkflowStepRunState {
  continueOnError?: boolean
  stepId: string
  name: string
  engine: EngineId
  executor: WorkflowStepExecutor
  mode: UnifiedMode
  parallelGroup: string | null
  status: WorkflowStepStatus
  startedAt: number | null
  completedAt: number | null
  durationMs: number | null
  outputFileName: string | null
  outputPreview?: string
  usage?: UnifiedUsage
  warnings: string[]
  error?: string | null
}

export interface WorkflowRunState {
  forceApproval?: boolean
  runId: string
  sessionId: string
  projectId: string
  templateId: string
  templateName: string
  taskPrompt: string
  status: WorkflowRunStatus
  startedAt: number
  completedAt: number | null
  steps: WorkflowStepRunState[]
  maxTotalTokens?: number | null
  maxStepsExecuted?: number | null
  totalTokensUsed?: number
  stepsExecuted?: number
  budgetExceededReason?: string | null
  error?: string | null
}

export type WorkflowUpdatedEvent = {
  type: 'workflow.updated'
  runId: string
  status: WorkflowRunStatus
  stepId?: string
  stepStatus?: WorkflowStepStatus
  run: WorkflowRunState
}

export type UnifiedEvent =
  | { type: 'session.meta'; title?: string; models?: ModelOption[]; rateLimit?: RateLimitInfo }
  | { type: 'turn.started'; turnId: string }
  | { type: 'text.delta'; text: string }
  | { type: 'thinking.delta'; text: string }
  | { type: 'steps.updated'; steps: AgentStepItem[]; explanation?: string }
  | { type: 'focus.updated'; focus: string }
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
  | {
      type: 'approval.resolved'
      requestId: string
      decision: 'allow' | 'deny'
      resolvedBy: 'local' | 'remote' | 'rule'
      deviceId?: string
      ruleId?: string
      ruleScope?: 'session' | 'project'
      ruleLabel?: string
      auditReason?: string
      resolvedAt: number
    }
  | { type: 'usage.updated'; usage: UnifiedUsage }
  | { type: 'warning'; message: string }
  | {
      type: 'turn.stalled'
      stalledSince: number
      silentMs: number
      lastActivityLabel?: string
    }
  | {
      type: 'checkpoint.created'
      checkpointId: string
      filePath: string
      summaryMarkdown: string
      triggerReason: string
      createdAt: number
    }
  | WorkflowUpdatedEvent
  | { type: 'turn.completed'; turnId: string; usage?: UnifiedUsage; stopReason: string }
  | {
      type: 'error'
      message: string
      fatal: boolean
      recoverable?: boolean
      code?: UnifiedErrorCode
    }

export interface EventEnvelope {
  sessionId: string
  seq: number
  timestamp: number
  event: UnifiedEvent
}

export interface EventReplayResult {
  events: EventEnvelope[]
  oldestSeq: number | null
  latestSeq: number
  truncated: boolean
}

export interface TerminalEvent {
  terminalId: string
  projectId: string
  type: 'data' | 'exit'
  data?: string
  exitCode?: number
}
