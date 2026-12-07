import React, { memo } from 'react'
import { CheckCircle2, Circle, MinusCircle, XCircle } from 'lucide-react'
import type { ChatStepItem, ChatStepStatus } from '@shared/types'

export interface AgentStepsCardProps {
  steps: ChatStepItem[]
  explanation?: string
  isStreaming?: boolean
  compact?: boolean
}

const STEP_STATUS_LABELS: Record<ChatStepStatus, string> = {
  done: '已完成',
  in_progress: '进行中',
  pending: '待执行',
  skipped: '已跳过',
  failed: '失败'
}

const StepStatusIcon: React.FC<{ status: ChatStepStatus; isStreaming: boolean }> = ({
  status,
  isStreaming
}) => {
  switch (status) {
    case 'done':
      return <CheckCircle2 size={15} strokeWidth={1.65} aria-hidden="true" />
    case 'in_progress':
      return (
        <span
          className={`agent-step-dots${isStreaming ? ' is-animated' : ''}`}
          aria-hidden="true"
        >
          <span className="agent-step-dot" />
          <span className="agent-step-dot" />
          <span className="agent-step-dot" />
          <span className="agent-step-dot" />
        </span>
      )
    case 'failed':
      return <XCircle size={15} strokeWidth={1.7} aria-hidden="true" />
    case 'skipped':
      return <MinusCircle size={15} strokeWidth={1.65} aria-hidden="true" />
    case 'pending':
    default:
      return <Circle size={14} strokeWidth={1.5} aria-hidden="true" />
  }
}

export const AgentStepsCard: React.FC<AgentStepsCardProps> = memo(
  ({ steps, explanation, isStreaming = false, compact = false }) => {
    if (!steps || steps.length === 0) return null

    return (
      <div
        className={`agent-steps-card${isStreaming ? ' is-streaming' : ''}${compact ? ' is-compact' : ''}`}
        role="region"
        aria-label="执行步骤"
      >
        {explanation && explanation.trim().length > 0 && (
          <div className="agent-steps-explanation">{explanation.trim()}</div>
        )}
        <ol className="agent-steps-list">
          {steps.map((step, idx) => (
            <li
              key={`${idx}-${step.title}`}
              className={`agent-step-row status-${step.status}`}
              aria-label={`${STEP_STATUS_LABELS[step.status]}：${step.title}`}
            >
              <span className={`agent-step-icon status-${step.status}`}>
                <StepStatusIcon status={step.status} isStreaming={isStreaming} />
              </span>
              <span className="agent-step-title">{step.title}</span>
            </li>
          ))}
        </ol>
      </div>
    )
  }
)
