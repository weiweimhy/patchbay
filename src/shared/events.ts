import type { PinnedSkillBinding, StagedAttachment } from './types'

export type EngineId = 'agy' | 'codex'

export type UnifiedMode = 'read-only' | 'approve-edits' | 'auto' | 'turbo'

export type UnifiedErrorCode =
  | 'process-exited'
  | 'heartbeat-timeout'
  | 'rate-limit'
  | 'rate-limit-5h'
  | 'session-not-found'
  | 'spend-limit'
  | 'context-window'
  | 'model-not-found'
  | 'safety-policy'
  | 'sandbox-error'
  | 'unauthorized'
  | 'server-overloaded'
  | 'unknown'

export type AgentStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'

export interface AgentStepItem {
  title: string
  status: AgentStepStatus
}

export interface AgentQuestionItem {
  id?: string
  header?: string
  question: string
  options: string[]
  isMultiSelect?: boolean
  isSecret?: boolean
}

export interface ModelServiceTierOption {
  id: string
  name: string
  description?: string
}

export type ReasoningSummaryLevel = 'auto' | 'concise' | 'detailed' | 'none'

export interface ModelOption {
  id: string
  label: string
  description?: string
  isDefault?: boolean
  thoughtLevels?: string[]
  defaultThoughtLevel?: string
  serviceTiers?: ModelServiceTierOption[]
  defaultServiceTier?: string
}

export interface EngineCommandOption {
  name: string
  description?: string
}

export interface RateLimitWindow {
  usedPercent: number
  windowDurationMins: number
  resetsAt: number
}

export interface RateLimitCreditsInfo {
  hasCredits: boolean
  unlimited: boolean
  balance?: string | null
}

export interface RateLimitSpendLimitInfo {
  limit: string
  used: string
  remainingPercent: number
  resetsAt: number
}

export interface RateLimitGroupInfo {
  id: string
  name: string
  description?: string
  primary?: RateLimitWindow
  secondary?: RateLimitWindow
  credits?: RateLimitCreditsInfo
  individualLimit?: RateLimitSpendLimitInfo
  spendControlReached?: boolean | null
}

export interface RateLimitInfo {
  limitId?: string
  limitName?: string
  planType?: string
  tier?: string
  primary?: RateLimitWindow
  secondary?: RateLimitWindow
  groups?: RateLimitGroupInfo[]
  credits?: RateLimitCreditsInfo
  individualLimit?: RateLimitSpendLimitInfo
  spendControlReached?: boolean | null
  ordinaryUsageAllowed?: boolean | null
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

export type ToolMutationScope =
  | { kind: 'none' }
  | { kind: 'paths'; paths: string[] }
  | { kind: 'broad' }

export interface ToolAutoReviewInfo {
  decision: 'auto-approved' | 'escalated' | 'denied'
  reason?: string
}

export interface ApprovalDiffPreview {
  path?: string
  diff: string
}

export type UnifiedEvent =
  | {
      type: 'session.meta'
      title?: string
      tags?: string[]
      models?: ModelOption[]
      activeModel?: string
      rateLimit?: RateLimitInfo
      commands?: EngineCommandOption[]
      messagesRewound?: boolean
      snoozedUntil?: number | null
      pinnedSkill?: PinnedSkillBinding | null
    }
  | { type: 'turn.started'; turnId: string }
  | {
      type: 'turn.steered'
      messageId: string
      text: string
      attachments?: StagedAttachment[]
      turnId?: string
      frozenAssistantMessageId?: string
      createdAt: number
    }
  | { type: 'text.delta'; text: string }
  | { type: 'thinking.delta'; text: string }
  | { type: 'steps.updated'; steps: AgentStepItem[]; explanation?: string }
  | { type: 'focus.updated'; focus: string }
  | { type: 'questions.updated'; questions: AgentQuestionItem[]; requestId?: string }
  | {
      type: 'tool.call'
      callId: string
      name: string
      argsPreview: string
      status: 'running' | 'done' | 'error'
      outputPreview?: string
      mutation?: ToolMutationScope
      mayMutateFiles?: boolean
      autoReview?: ToolAutoReviewInfo
    }
  | {
      type: 'approval.request'
      requestId: string
      kind: 'file' | 'command' | 'other'
      summary: string
      rawPayload: unknown
      escalationReason?: string
      diffPreviews?: ApprovalDiffPreview[]
    }
  | {
      type: 'approval.resolved'
      requestId: string
      decision: 'allow' | 'deny'
      resolvedBy: 'local' | 'remote' | 'rule' | 'server'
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
      activeToolCount?: number
    }
  | {
      type: 'checkpoint.created'
      checkpointId: string
      filePath: string
      summaryMarkdown: string
      triggerReason: string
      createdAt: number
    }
  | { type: 'turn.completed'; turnId: string; usage?: UnifiedUsage; stopReason: string; model?: string }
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
