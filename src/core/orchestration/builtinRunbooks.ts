import type { UnifiedMode } from '@shared/events'
import type {
  RunbookCheckPresetId,
  RunbookGuardrails,
  RunbookStepDefinition,
  RunbookTemplate,
  RunbookWorktreeStrategy,
  SaveRunbookInput
} from '@shared/types'

export const MAX_RUNBOOK_STEPS = 10
export const MAX_CONCURRENT_RUNBOOKS = 16
export const MAX_RUNBOOK_NAME_CHARS = 100
export const MAX_RUNBOOK_DESC_CHARS = 400
export const MAX_RUNBOOK_PROMPT_CHARS = 40_000
export const DEFAULT_RUNBOOK_MAX_DURATION_MS = 30 * 60 * 1000 // 30 minutes
export const MIN_RUNBOOK_DURATION_MS = 30 * 1000 // 30 seconds
export const MAX_RUNBOOK_DURATION_MS = 8 * 60 * 60 * 1000 // 8 hours
export const MAX_RUNBOOK_HISTORY = 200

export interface RunbookCheckPresetSpec {
  id: RunbookCheckPresetId
  label: string
  command: string | null
  args: readonly string[]
  timeoutMs: number
}

export const RUNBOOK_CHECK_PRESETS: Record<RunbookCheckPresetId, RunbookCheckPresetSpec> = {
  none: {
    id: 'none',
    label: '无自动检查',
    command: null,
    args: [],
    timeoutMs: 0
  },
  typecheck: {
    id: 'typecheck',
    label: '类型检查 (npm run typecheck)',
    command: 'npm',
    args: ['run', 'typecheck'],
    timeoutMs: 120_000
  },
  lint: {
    id: 'lint',
    label: '代码检查 (npm run lint)',
    command: 'npm',
    args: ['run', 'lint'],
    timeoutMs: 120_000
  },
  'test-run': {
    id: 'test-run',
    label: '单元测试 (npm run test:run)',
    command: 'npm',
    args: ['run', 'test:run'],
    timeoutMs: 240_000
  },
  'gateway-contract': {
    id: 'gateway-contract',
    label: '网关契约校验 (npm run check:gateway-contract)',
    command: 'npm',
    args: ['run', 'check:gateway-contract'],
    timeoutMs: 60_000
  }
}

const VALID_STRATEGIES = new Set<RunbookWorktreeStrategy>([
  'create-isolated',
  'main-read-only',
  'existing-worktree'
])

const VALID_CHECK_PRESETS = new Set<RunbookCheckPresetId>(
  Object.keys(RUNBOOK_CHECK_PRESETS) as RunbookCheckPresetId[]
)

const WINDOWS_RESERVED_BASENAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
])

export const BUILTIN_RUNBOOK_TEMPLATES: readonly RunbookTemplate[] = [
  {
    id: 'builtin-worktree-audit',
    name: '隔离 Worktree 深度审计与加固',
    description:
      '先由 Codex 在只读模式执行静态缺陷与边界审计，再由 AGY 在同一隔离 Worktree 分支定向加固并补齐回归测试。',
    builtin: true,
    worktreeStrategy: 'create-isolated',
    steps: [
      {
        id: 'audit',
        title: '只读边界与竞态审计',
        engine: 'codex',
        model: null,
        mode: 'read-only',
        promptTemplate: [
          '请对项目「{{projectName}}」（分支 `{{branch}}`）执行深度只读审计。',
          '本次目标：{{userGoal}}',
          '请聚焦高风险并发竞态、路径穿越/权限边界、错误处理与回归盲区，输出按严重度排序的确定性修复清单（含具体文件路径与行号）。'
        ].join('\n\n'),
        postCheckPreset: 'none',
        stopOnCheckFailure: true
      },
      {
        id: 'harden',
        title: '隔离分支定向加固与补测',
        engine: 'agy',
        model: null,
        mode: 'approve-edits',
        promptTemplate: [
          '请基于上一步审计结论，在当前隔离 Worktree（分支 `{{branch}}`）内定向修复确认无疑的问题并补齐自动化测试。',
          '上一步摘要：\n{{previousSummary}}',
          '交接文档路径：`{{handoffPath}}`',
          '完成后请输出修改文件清单与实测验证命令结果。'
        ].join('\n\n'),
        postCheckPreset: 'typecheck',
        stopOnCheckFailure: true
      }
    ],
    guardrails: {
      maxDurationMs: 45 * 60 * 1000,
      maxTotalTokens: 1_500_000,
      forbidRemoteGitWrite: true
    },
    createdAt: 1766707200000,
    updatedAt: 1766707200000
  },
  {
    id: 'builtin-dual-engine-review',
    name: '双引擎变更交叉审阅',
    description:
      '全程只读：Codex 审查协议、状态机与安全边界，AGY 汇总架构回归与测试覆盖，输出可直接采纳的审阅结论。',
    builtin: true,
    worktreeStrategy: 'main-read-only',
    steps: [
      {
        id: 'codex-review',
        title: 'Codex 协议与安全审阅',
        engine: 'codex',
        model: null,
        mode: 'read-only',
        promptTemplate: [
          '请对项目「{{projectName}}」当前工作区或目标范围进行严格只读代码审查。',
          '审阅焦点：{{userGoal}}',
          '重点核查契约一致性、并发状态机、权限边界与异常恢复，仅输出有源码证据支撑的发现。'
        ].join('\n\n'),
        postCheckPreset: 'none',
        stopOnCheckFailure: true
      },
      {
        id: 'agy-synthesis',
        title: 'AGY 架构复核与行动清单',
        engine: 'agy',
        model: null,
        mode: 'read-only',
        promptTemplate: [
          '请复核上一步的审查发现，排除误报并补充遗漏的 UI/测试/架构风险，给出优先级行动清单。',
          '上一步摘要：\n{{previousSummary}}',
          '交接文档路径：`{{handoffPath}}`'
        ].join('\n\n'),
        postCheckPreset: 'none',
        stopOnCheckFailure: true
      }
    ],
    guardrails: {
      maxDurationMs: 25 * 60 * 1000,
      maxTotalTokens: 800_000,
      forbidRemoteGitWrite: true
    },
    createdAt: 1766707200000,
    updatedAt: 1766707200000
  },
  {
    id: 'builtin-repo-health-patrol',
    name: '构建与测试健康巡检',
    description:
      '在主仓全程只读模式下盘点仓库体积红线、测试健康度与潜在回归风险（严格不执行项目脚本）。',
    builtin: true,
    worktreeStrategy: 'main-read-only',
    steps: [
      {
        id: 'health-check',
        title: '仓库健康度与红线巡检',
        engine: 'agy',
        model: null,
        mode: 'read-only',
        promptTemplate: [
          '请对项目「{{projectName}}」执行只读健康巡检。',
          '重点关注：{{userGoal}}',
          '请核查超大文件体积趋势、测试覆盖缺口、废弃依赖或文档与源码漂移，输出简明体检报告。'
        ].join('\n\n'),
        postCheckPreset: 'none',
        stopOnCheckFailure: false
      }
    ],
    guardrails: {
      maxDurationMs: 20 * 60 * 1000,
      maxTotalTokens: 600_000,
      forbidRemoteGitWrite: true
    },
    createdAt: 1766707200000,
    updatedAt: 1766707200000
  }
]

export function isBuiltinRunbookId(id: string): boolean {
  return BUILTIN_RUNBOOK_TEMPLATES.some((t) => t.id === id)
}

export function sanitizeCustomRunbookId(raw: string): string {
  const cleaned = raw.trim()
  const baseBeforeFirstDot = cleaned.split('.')[0]?.toLowerCase() ?? ''
  if (
    !cleaned ||
    cleaned.length > 80 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.') ||
    WINDOWS_RESERVED_BASENAMES.has(cleaned.toLowerCase()) ||
    WINDOWS_RESERVED_BASENAMES.has(baseBeforeFirstDot)
  ) {
    throw new Error(`非法的 Runbook ID：「${raw}」（仅允许字母、数字、点、短横线与下划线）。`)
  }
  if (cleaned.toLowerCase().startsWith('builtin-')) {
    throw new Error('自定义 Runbook ID 不可使用保留前缀 "builtin-"。')
  }
  return cleaned
}

export function clampRunbookStepMode(
  requested: UnifiedMode,
  strategy: RunbookWorktreeStrategy
): UnifiedMode {
  if (strategy === 'main-read-only') return 'read-only'
  // Unattended / multi-step Runbooks never run in unsandboxed turbo mode
  if (requested === 'turbo') return 'approve-edits'
  return requested
}

/**
 * `main-read-only` promises strict read-only inspection on the main repository without
 * executing arbitrary project `package.json` scripts or lifecycle hooks on host privileges.
 */
export function clampRunbookPostCheckPreset(
  requested: RunbookCheckPresetId | undefined | null,
  strategy: RunbookWorktreeStrategy
): RunbookCheckPresetId {
  if (strategy === 'main-read-only') return 'none'
  return requested && VALID_CHECK_PRESETS.has(requested) ? requested : 'none'
}

export function normalizeRunbookGuardrails(
  raw?: Partial<Omit<RunbookGuardrails, 'forbidRemoteGitWrite'>> | null
): RunbookGuardrails {
  const rawDuration = raw?.maxDurationMs
  const maxDurationMs =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration)
      ? Math.max(MIN_RUNBOOK_DURATION_MS, Math.min(MAX_RUNBOOK_DURATION_MS, Math.floor(rawDuration)))
      : DEFAULT_RUNBOOK_MAX_DURATION_MS

  let maxTotalTokens: number | null = null
  if (raw?.maxTotalTokens !== undefined && raw?.maxTotalTokens !== null) {
    if (
      typeof raw.maxTotalTokens !== 'number' ||
      !Number.isFinite(raw.maxTotalTokens) ||
      raw.maxTotalTokens < 1_000
    ) {
      throw new Error('maxTotalTokens 必须为 >= 1000 的整数或 null。')
    }
    maxTotalTokens = Math.floor(raw.maxTotalTokens)
  }

  return {
    maxDurationMs,
    maxTotalTokens,
    forbidRemoteGitWrite: true
  }
}

export function validateAndNormalizeRunbookInput(
  input: SaveRunbookInput,
  now: number,
  existingCreatedAt?: number
): RunbookTemplate {
  if (!input || typeof input !== 'object') {
    throw new Error('Runbook 定义无效。')
  }
  const name =
    typeof input.name === 'string'
      ? input.name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_RUNBOOK_NAME_CHARS)
      : ''
  if (!name) {
    throw new Error('Runbook 名称不能为空。')
  }

  const description =
    typeof input.description === 'string'
      ? input.description.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_RUNBOOK_DESC_CHARS)
      : ''

  if (!VALID_STRATEGIES.has(input.worktreeStrategy)) {
    throw new Error(`不支持的 Worktree 策略：${String(input.worktreeStrategy)}`)
  }

  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Error('Runbook 至少需要 1 个执行步骤。')
  }
  if (input.steps.length > MAX_RUNBOOK_STEPS) {
    throw new Error(`Runbook 最多支持 ${MAX_RUNBOOK_STEPS} 个步骤。`)
  }

  const seenStepIds = new Set<string>()
  const normalizedSteps: RunbookStepDefinition[] = input.steps.map((step, index) => {
    if (!step || typeof step !== 'object') {
      throw new Error(`第 ${index + 1} 个步骤定义无效。`)
    }
    const rawStepId =
      typeof step.id === 'string' && step.id.trim() ? step.id.trim() : `step-${index + 1}`
    const safeStepId =
      rawStepId
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/\.{2,}/g, '-')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 48) || `step-${index + 1}`
    if (seenStepIds.has(safeStepId)) {
      throw new Error(`存在重复的步骤 ID：${safeStepId}`)
    }
    seenStepIds.add(safeStepId)

    const title =
      typeof step.title === 'string'
        ? step.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_RUNBOOK_NAME_CHARS)
        : ''
    if (!title) {
      throw new Error(`步骤 ${safeStepId} 标题不能为空。`)
    }

    if (step.engine !== 'agy' && step.engine !== 'codex') {
      throw new Error(`步骤 ${safeStepId} 引擎无效：${String(step.engine)}`)
    }

    const validModes = new Set<UnifiedMode>(['read-only', 'approve-edits', 'auto', 'turbo'])
    if (!validModes.has(step.mode)) {
      throw new Error(`步骤 ${safeStepId} 权限模式无效：${String(step.mode)}`)
    }

    const promptTemplate =
      typeof step.promptTemplate === 'string' ? step.promptTemplate.trim() : ''
    if (!promptTemplate) {
      throw new Error(`步骤 ${safeStepId} 指令模板不能为空。`)
    }
    if (promptTemplate.length > MAX_RUNBOOK_PROMPT_CHARS) {
      throw new Error(
        `步骤 ${safeStepId} 指令模板超过上限（${MAX_RUNBOOK_PROMPT_CHARS} 字符）。`
      )
    }

    const rawPostCheckPreset: RunbookCheckPresetId = step.postCheckPreset ?? 'none'
    if (!VALID_CHECK_PRESETS.has(rawPostCheckPreset)) {
      throw new Error(`步骤 ${safeStepId} 检查预设无效：${String(rawPostCheckPreset)}`)
    }
    const postCheckPreset = clampRunbookPostCheckPreset(rawPostCheckPreset, input.worktreeStrategy)

    const model =
      typeof step.model === 'string' && step.model.trim() ? step.model.trim().slice(0, 128) : null

    return {
      id: safeStepId,
      title,
      engine: step.engine,
      model,
      mode: clampRunbookStepMode(step.mode, input.worktreeStrategy),
      promptTemplate,
      postCheckPreset,
      stopOnCheckFailure: step.stopOnCheckFailure !== false
    }
  })

  const id = input.id?.trim()
    ? sanitizeCustomRunbookId(input.id)
    : `rb-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`

  return {
    id,
    name,
    description,
    builtin: false,
    worktreeStrategy: input.worktreeStrategy,
    steps: normalizedSteps,
    guardrails: normalizeRunbookGuardrails(input.guardrails),
    createdAt: existingCreatedAt ?? now,
    updatedAt: now
  }
}

export function renderRunbookStepPrompt(params: {
  template: string
  projectName: string
  branch: string | null
  userGoal: string | null
  previousSummary: string | null
  handoffPath: string | null
  effectiveMode: UnifiedMode
  worktreeStrategy: RunbookWorktreeStrategy
}): string {
  const vars: Record<string, string> = {
    projectName: params.projectName,
    branch: params.branch ?? 'HEAD',
    userGoal: params.userGoal?.trim() || '按默认模板目标推进',
    previousSummary: params.previousSummary?.trim() || '（无前置步骤摘要）',
    handoffPath: params.handoffPath?.trim() || '（无前置交接文件）'
  }

  const body = params.template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key]! : ''
  })

  const guardrailHeader = [
    '[Patchbay Runbook Guardrails]',
    `- 执行模式：\`${params.effectiveMode}\`（Worktree 策略：\`${params.worktreeStrategy}\`）`,
    '- 硬安全红线：严禁执行 `git push` 或任何远程 Git 写操作；严禁读取或打印 `.env` / 密钥凭证；严禁往业务仓库写入临时缓存。',
    params.worktreeStrategy === 'main-read-only'
      ? '- 本次为只读巡检，严禁修改任何工作区文件。'
      : '- 仅在当前隔离工作区内执行必要修改并保留清晰验证输出。'
  ].join('\n')

  return `${guardrailHeader}\n\n${body}`
}
