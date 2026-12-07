import type {
  EventEnvelope,
  WorkflowRunState,
  WorkflowStepRunState
} from '@shared/events'

export interface WorkflowEventSlice {
  runsBySession: Record<string, WorkflowRunState[]>
  activeRunIdBySession: Record<string, string | null>
  lastSeqBySession: Record<string, number>
}

export interface WorkflowEnvelopeApplyResult {
  applied: boolean
  workflowUpdated: boolean
  shouldRefreshHandoffs: boolean
  shouldRefreshWorkspace: boolean
  nextState: WorkflowEventSlice
}

export interface WorkflowRunSummary {
  totalSteps: number
  completedSteps: number
  runningSteps: number
  failedSteps: number
  abortedSteps: number
  skippedSteps: number
  pendingSteps: number
  totalDurationMs: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCachedReadTokens: number
  totalTokens: number
}

function cloneWorkflowStep(step: WorkflowStepRunState): WorkflowStepRunState {
  return {
    ...step,
    warnings: [...step.warnings],
    usage: step.usage ? { ...step.usage } : undefined
  }
}

export function cloneWorkflowRun(run: WorkflowRunState): WorkflowRunState {
  return {
    ...run,
    steps: run.steps.map(cloneWorkflowStep)
  }
}

/**
 * Idempotently inserts or updates a WorkflowRunState in a session's run list,
 * keeping the most recently started runs first.
 */
export function upsertWorkflowRun(
  existing: WorkflowRunState[] | undefined,
  incoming: WorkflowRunState
): WorkflowRunState[] {
  const list = existing ? [...existing] : []
  const cloned = cloneWorkflowRun(incoming)
  const idx = list.findIndex((r) => r.runId === cloned.runId)
  if (idx >= 0) {
    list[idx] = cloned
  } else {
    list.push(cloned)
  }
  list.sort((a, b) => b.startedAt - a.startedAt || b.runId.localeCompare(a.runId))
  return list
}

/**
 * Pure reducer for consuming EventEnvelope streams in the Renderer.
 * Enforces monotonic per-session seq deduplication and tracks workflow run updates.
 */
export function applyWorkflowEnvelope(
  state: WorkflowEventSlice,
  envelope: EventEnvelope
): WorkflowEnvelopeApplyResult {
  const { sessionId, seq, event } = envelope
  const prevSeq = state.lastSeqBySession[sessionId] ?? 0
  if (seq <= prevSeq) {
    return {
      applied: false,
      workflowUpdated: false,
      shouldRefreshHandoffs: false,
      shouldRefreshWorkspace: false,
      nextState: state
    }
  }

  const nextLastSeq = { ...state.lastSeqBySession, [sessionId]: seq }

  if (event.type !== 'workflow.updated') {
    return {
      applied: true,
      workflowUpdated: false,
      shouldRefreshHandoffs: false,
      shouldRefreshWorkspace: false,
      nextState: {
        ...state,
        lastSeqBySession: nextLastSeq
      }
    }
  }

  const prevRuns = state.runsBySession[sessionId] ?? []
  const existed = prevRuns.some((r) => r.runId === event.run.runId)
  const nextRuns = upsertWorkflowRun(prevRuns, event.run)

  const currentSelected = state.activeRunIdBySession[sessionId] ?? null
  const nextSelected =
    !currentSelected || !existed || event.status === 'running'
      ? event.run.runId
      : currentSelected

  const isTerminalRun =
    event.status === 'completed' || event.status === 'failed' || event.status === 'aborted'
  const isStepCompleted = event.stepStatus === 'completed'

  return {
    applied: true,
    workflowUpdated: true,
    shouldRefreshHandoffs: isStepCompleted || isTerminalRun,
    shouldRefreshWorkspace: isTerminalRun || (!existed && event.status === 'running'),
    nextState: {
      runsBySession: {
        ...state.runsBySession,
        [sessionId]: nextRuns
      },
      activeRunIdBySession: {
        ...state.activeRunIdBySession,
        [sessionId]: nextSelected
      },
      lastSeqBySession: nextLastSeq
    }
  }
}

/**
 * Groups consecutive steps sharing the same non-empty parallelGroup into parallel lanes
 * for visual pipeline rendering.
 */
export function groupWorkflowStepsIntoLanes<T extends { parallelGroup?: string | null }>(
  steps: T[]
): T[][] {
  const lanes: T[][] = []
  for (const step of steps) {
    const group = step.parallelGroup?.trim() || null
    const prev = lanes[lanes.length - 1]
    const prevGroup = prev?.[0]?.parallelGroup?.trim() || null
    if (group && prev && prevGroup === group) {
      prev.push(step)
    } else {
      lanes.push([step])
    }
  }
  return lanes
}

export function summarizeWorkflowRun(run: WorkflowRunState): WorkflowRunSummary {
  let completedSteps = 0
  let runningSteps = 0
  let failedSteps = 0
  let abortedSteps = 0
  let skippedSteps = 0
  let pendingSteps = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCachedReadTokens = 0
  let totalTokens = 0

  for (const step of run.steps) {
    switch (step.status) {
      case 'completed':
        completedSteps++
        break
      case 'running':
        runningSteps++
        break
      case 'failed':
        failedSteps++
        break
      case 'aborted':
        abortedSteps++
        break
      case 'skipped':
        skippedSteps++
        break
      case 'pending':
        pendingSteps++
        break
    }
    if (step.usage) {
      totalInputTokens += step.usage.inputTokens
      totalOutputTokens += step.usage.outputTokens
      totalCachedReadTokens += step.usage.cachedReadTokens
      totalTokens += step.usage.totalTokens
    }
  }

  const totalDurationMs =
    run.completedAt !== null
      ? Math.max(0, run.completedAt - run.startedAt)
      : run.steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0)

  return {
    totalSteps: run.steps.length,
    completedSteps,
    runningSteps,
    failedSteps,
    abortedSteps,
    skippedSteps,
    pendingSteps,
    totalDurationMs,
    totalInputTokens,
    totalOutputTokens,
    totalCachedReadTokens,
    totalTokens
  }
}

export interface RetryResetImpact {
  needsConfirm: boolean
  targetCompleted: boolean
  downstreamResetCount: number
}

/**
 * Evaluates whether retrying/continuing from a step will overwrite completed work
 * on the target step itself or reset non-pending downstream steps.
 */
export function computeRetryResetImpact(
  steps: readonly WorkflowStepRunState[],
  targetStepId: string
): RetryResetImpact {
  const idx = steps.findIndex((s) => s.stepId === targetStepId)
  if (idx < 0) {
    return { needsConfirm: false, targetCompleted: false, downstreamResetCount: 0 }
  }
  const target = steps[idx]
  const targetCompleted = target.status === 'completed'
  const downstreamResetCount = steps
    .slice(idx + 1)
    .filter((s) => s.status !== 'pending').length
  return {
    needsConfirm: targetCompleted || downstreamResetCount > 0,
    targetCompleted,
    downstreamResetCount
  }
}

export function truncateWorkflowTaskSummary(taskPrompt: string, maxChars = 24): string {
  const singleLine = taskPrompt.replace(/\s+/g, ' ').trim()
  if (!singleLine) return ''
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`
}
