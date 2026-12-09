import React, { memo } from 'react'
import { CheckCircle2, ChevronRight, Circle, ListChecks, MinusCircle, XCircle } from 'lucide-react'
import type { ChatStepItem, ChatStepStatus } from '@shared/types'

export interface AgentStepsCardProps {
  steps: ChatStepItem[]
  explanation?: string
  isStreaming?: boolean
  compact?: boolean
  collapsed?: boolean
  onToggle?: () => void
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
  ({ steps, explanation, isStreaming = false, compact = false, collapsed = false, onToggle }) => {
    if (!steps || steps.length === 0) return null

    if (collapsed && !isStreaming) {
      const doneCount = steps.filter((s) => s.status === 'done').length
      const failedCount = steps.filter((s) => s.status === 'failed').length
      const firstFailed = steps.find((s) => s.status === 'failed')
      return (
        <div className="fold-box agent-steps-fold" role="region" aria-label="执行步骤（已折叠）">
          <button
            type="button"
            className="fold-trigger agent-steps-fold-trigger"
            aria-expanded={false}
            onClick={onToggle}
          >
            <ChevronRight size={12} className="fold-chevron" />
            <ListChecks size={12} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
            <span className="fold-title">执行步骤</span>
            {firstFailed ? (
              <span className="fold-preview ellipsis">{firstFailed.title}</span>
            ) : explanation && explanation.trim() ? (
              <span className="fold-preview ellipsis">{explanation.trim()}</span>
            ) : null}
            {failedCount > 0 && <span className="fold-error-pill">{failedCount} 失败</span>}
            <span className="fold-meta">
              {doneCount}/{steps.length} 完成
            </span>
          </button>
        </div>
      )
    }

    return (
      <div
        className={`agent-steps-card${isStreaming ? ' is-streaming' : ''}${compact ? ' is-compact' : ''}`}
        role="region"
        aria-label="执行步骤"
      >
        {!isStreaming && onToggle && (
          <button
            type="button"
            className="agent-steps-collapse-btn"
            aria-expanded={true}
            title="收起执行步骤"
            onClick={onToggle}
          >
            <ChevronRight size={12} className="fold-chevron open" />
            <span>执行步骤（{steps.length} 项）</span>
          </button>
        )}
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
