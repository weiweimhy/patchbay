import type {
  RunbookCheckPresetId,
  RunbookRunRecord,
  RunbookRunStatus,
  RunbookStepRunStatus,
  RunbookTemplate,
  RunbookWorktreeStrategy,
  SaveRunbookInput
} from '@shared/types'

export function formatRunbookStrategyLabel(strategy: RunbookWorktreeStrategy): string {
  switch (strategy) {
    case 'create-isolated':
      return '新建隔离 Worktree'
    case 'main-read-only':
      return '主仓全程只读'
    case 'existing-worktree':
      return '已有 Worktree'
  }
}

export function formatRunbookCheckPresetLabel(preset?: RunbookCheckPresetId): string {
  switch (preset) {
    case 'typecheck':
      return 'Typecheck'
    case 'lint':
      return 'ESLint'
    case 'test-run':
      return '单元测试'
    case 'gateway-contract':
      return '网关契约'
    default:
      return '无自动检查'
  }
}

export function formatRunbookStatusMeta(status: RunbookRunStatus): {
  label: string
  tone: 'running' | 'success' | 'warn' | 'danger' | 'idle'
} {
  switch (status) {
    case 'running':
      return { label: '执行中', tone: 'running' }
    case 'completed':
      return { label: '已完成', tone: 'success' }
    case 'budget-exceeded':
      return { label: '预算熔断', tone: 'warn' }
    case 'gate-failed':
      return { label: '门禁失败', tone: 'danger' }
    case 'failed':
      return { label: '执行失败', tone: 'danger' }
    case 'cancelled':
      return { label: '已中止', tone: 'idle' }
    case 'interrupted':
      return { label: '已中断', tone: 'warn' }
  }
}

export function formatRunbookStepStatusLabel(status: RunbookStepRunStatus): string {
  switch (status) {
    case 'pending':
      return '等待中'
    case 'running':
      return '运行中'
    case 'completed':
      return '完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
    case 'skipped':
      return '已跳过'
  }
}

export function formatRunDuration(startedAt: number, completedAt: number | null, now = Date.now()): string {
  const end = completedAt ?? now
  const sec = Math.max(0, Math.floor((end - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const mins = Math.floor(sec / 60)
  const remSec = sec % 60
  return `${mins}m ${remSec}s`
}

export function buildCloneRunbookDraft(source: RunbookTemplate): SaveRunbookInput {
  return {
    name: `${source.name}（副本）`,
    description: source.description,
    worktreeStrategy: source.worktreeStrategy,
    steps: source.steps.map((s) => ({
      ...s,
      postCheckPreset: s.postCheckPreset ?? 'none',
      stopOnCheckFailure: s.stopOnCheckFailure !== false
    })),
    guardrails: {
      maxDurationMs: source.guardrails.maxDurationMs,
      maxTotalTokens: source.guardrails.maxTotalTokens
    }
  }
}

export function buildEditRunbookDraft(source: RunbookTemplate): SaveRunbookInput {
  return {
    id: source.id,
    name: source.name,
    description: source.description,
    worktreeStrategy: source.worktreeStrategy,
    steps: source.steps.map((s) => ({
      ...s,
      postCheckPreset: s.postCheckPreset ?? 'none',
      stopOnCheckFailure: s.stopOnCheckFailure !== false
    })),
    guardrails: {
      maxDurationMs: source.guardrails.maxDurationMs,
      maxTotalTokens: source.guardrails.maxTotalTokens
    }
  }
}

export function allocateNextRunbookStepId(steps: readonly { id: string }[]): string {
  const existing = new Set(steps.map((s) => s.id))
  let nextNum = steps.length + 1
  for (const s of steps) {
    const match = /^step-(\d+)$/.exec(s.id)
    if (match) {
      const parsed = Number.parseInt(match[1]!, 10)
      if (Number.isFinite(parsed) && parsed >= nextNum) {
        nextNum = parsed + 1
      }
    }
  }
  while (existing.has(`step-${nextNum}`)) {
    nextNum += 1
  }
  return `step-${nextNum}`
}

export function createBlankRunbookDraft(): SaveRunbookInput {
  return {
    name: '自定义工程巡检',
    description: '在隔离环境执行多步骤自动化检查与加固。',
    worktreeStrategy: 'main-read-only',
    steps: [
      {
        id: 'step-1',
        title: '只读分析与方案整理',
        engine: 'codex',
        model: null,
        mode: 'read-only',
        promptTemplate: '请针对项目「{{projectName}}」分析：{{userGoal}}',
        postCheckPreset: 'none',
        stopOnCheckFailure: true
      }
    ],
    guardrails: {
      maxDurationMs: 30 * 60 * 1000,
      maxTotalTokens: 1_000_000
    }
  }
}

export function countActiveRunbookRuns(runs: readonly RunbookRunRecord[]): number {
  return runs.filter((r) => r.status === 'running').length
}
