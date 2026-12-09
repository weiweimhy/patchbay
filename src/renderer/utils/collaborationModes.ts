import type { EngineCommandOption, EngineId, UnifiedMode } from '@shared/events'
import type { PinnedSkillBinding } from '@shared/types'

export type CollaborationModeIcon =
  | 'single'
  | 'swarm'
  | 'plan'
  | 'goal'
  | 'boost'
  | 'teamwork'
  | 'review'

export interface CollaborationModeOption {
  id: string
  command: string | null
  label: string
  title: string
  description: string
  badge?: string
  icon: CollaborationModeIcon
}

export const SINGLE_AGENT_MODE: CollaborationModeOption = {
  id: 'single',
  command: null,
  label: '单 Agent',
  title: '单 Agent（默认）',
  description: '常规单会话对话与代码修改，不附带额外协作指令',
  icon: 'single'
}

const AGY_NATIVE_MODES: readonly CollaborationModeOption[] = [
  {
    id: 'swarm',
    command: '/swarm',
    label: '蜂群',
    title: '蜂群模式',
    description: '多 Worker 共享留言板与独立工作区并行协同开发',
    badge: '/swarm',
    icon: 'swarm'
  },
  {
    id: 'plan',
    command: '/plan',
    label: '规划',
    title: '规划模式',
    description: '先制定分步实现计划并对齐边界，再动手修改',
    badge: '/plan',
    icon: 'plan'
  },
  {
    id: 'goal',
    command: '/goal',
    label: '长跑',
    title: '持续推进',
    description: '围绕明确目标持续执行并验证，直至彻底达成',
    badge: '/goal',
    icon: 'goal'
  },
  {
    id: 'boost',
    command: '/boost',
    label: '深度',
    title: '深度推理',
    description: '启用多视角规划与严格验证处理复杂工程任务',
    badge: '/boost',
    icon: 'boost'
  },
  {
    id: 'teamwork',
    command: '/teamwork',
    label: '团队',
    title: '多 Agent 协作',
    description: '启动自主 Agent 团队并行协同完成大型项目任务',
    badge: '/teamwork',
    icon: 'teamwork'
  }
]

const CODEX_NATIVE_MODES: readonly CollaborationModeOption[] = [
  {
    id: 'plan',
    command: '/plan',
    label: '规划',
    title: '规划模式',
    description: '先梳理分析并制定实施计划，再开始改动代码',
    badge: '/plan',
    icon: 'plan'
  },
  {
    id: 'review',
    command: '/review',
    label: '审查',
    title: '代码审查',
    description: '独立审查当前分支或未提交改动，定位正确性与安全风险',
    badge: '/review',
    icon: 'review'
  }
]

/**
 * Returns engine-native collaboration / execution modes available in the composer selector.
 * Always starts with `SINGLE_AGENT_MODE`, followed by native modes supported by `engine`.
 */
export function getCollaborationModesForEngine(
  engine: EngineId,
  availableCommands?: readonly EngineCommandOption[] | null
): CollaborationModeOption[] {
  const baseModes = engine === 'agy' ? AGY_NATIVE_MODES : CODEX_NATIVE_MODES
  const liveByName = new Map<string, EngineCommandOption>()
  for (const cmd of availableCommands ?? []) {
    const normalized = cmd.name.trim().replace(/^\/+/, '').toLowerCase()
    if (normalized) liveByName.set(normalized, cmd)
  }

  return [
    SINGLE_AGENT_MODE,
    ...baseModes.map((mode) => {
      const live = liveByName.get(mode.id)
      if (!live?.description?.trim()) return mode
      return { ...mode }
    })
  ]
}

/**
 * Resolves a stored mode id against an engine's supported options, safely falling back to `single`
 * whenever switching engines (e.g. from AGY `/swarm` to Codex).
 */
export function resolveCollaborationMode(
  engine: EngineId,
  modeId: string | null | undefined,
  availableCommands?: readonly EngineCommandOption[] | null
): CollaborationModeOption {
  const options = getCollaborationModesForEngine(engine, availableCommands)
  if (!modeId || modeId === SINGLE_AGENT_MODE.id) return SINGLE_AGENT_MODE
  return options.find((item) => item.id === modeId) ?? SINGLE_AGENT_MODE
}

/**
 * Applies the selected collaboration mode command prefix to the user's prompt text on send.
 * - Preserves text unchanged for `single` mode.
 * - Avoids duplicating the command if the user already typed it (e.g. `/swarm ...`).
 * - Respects any explicit different slash command typed at the start of the prompt.
 */
export function applyCollaborationModeToPrompt(
  text: string,
  mode: CollaborationModeOption | null | undefined
): string {
  if (!mode || !mode.command) return text
  const trimmed = text.trim()
  if (!trimmed) return mode.command

  const cmdLower = mode.command.toLowerCase()
  const lower = trimmed.toLowerCase()
  if (lower === cmdLower || lower.startsWith(`${cmdLower} `) || lower.startsWith(`${cmdLower}\n`) || lower.startsWith(`${cmdLower}\t`)) {
    return trimmed
  }
  if (/^\/[a-zA-Z0-9:_-]+(?:\s|$)/.test(trimmed)) {
    return trimmed
  }
  return `${mode.command} ${trimmed}`
}

const WORKBENCH_ONLY_SLASH_COMMANDS = new Set([
  '/compact',
  '/switch',
  '/export',
  '/readonly',
  '/approve',
  '/auto',
  '/turbo',
  '/usage',
  '/new',
  '/diff',
  '/model',
  '/clear',
  '/settings'
])

export const PINNED_SKILL_READ_ONLY_GUARD =
  '[当前会话处于只读模式锁：请严格仅做只读分析与建议，禁止修改文件或执行写操作]'

/**
 * Strips leading `/` or `$` and trims whitespace from a skill name.
 */
export function normalizePinnedSkillName(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.trim().replace(/^[/|$]+/, '')
}

/**
 * Formats the engine-native trigger prefix for an always-on skill:
 * - Antigravity (`agy`): `/<skillName>`
 * - Codex (`codex`): `$<skillName>`
 */
export function formatPinnedSkillCommand(engine: EngineId, skillName: string): string {
  const bare = normalizePinnedSkillName(skillName)
  if (!bare) return ''
  return engine === 'codex' ? `$${bare}` : `/${bare}`
}

export function buildPinnedSkillBinding(input: {
  name: string
  label?: string
  description?: string
  source?: 'project' | 'user' | 'builtin'
  pinnedAt?: number
}): PinnedSkillBinding | null {
  const name = normalizePinnedSkillName(input.name)
  if (!name || name.length > 128 || /[\s\r\n]/.test(name)) return null
  const label = input.label?.trim().slice(0, 128)
  const description = input.description?.trim().slice(0, 500)
  return {
    name,
    ...(label && label !== name ? { label } : {}),
    ...(description ? { description } : {}),
    ...(input.source ? { source: input.source } : {}),
    pinnedAt: input.pinnedAt ?? Date.now()
  }
}

function promptAlreadyMentionsSkill(trimmed: string, bareName: string): boolean {
  const escaped = bareName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|\\s)[/$]${escaped}(?:$|\\s|[.,:;!?\\])）])`, 'i')
  return re.test(trimmed)
}

function isLeadingWorkbenchCommand(trimmed: string): boolean {
  const firstToken = trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? ''
  return WORKBENCH_ONLY_SLASH_COMMANDS.has(firstToken)
}

/**
 * Applies a session's persistent Always-on Skill (`pinnedSkill`) to an outgoing prompt:
 * - Adapts prefix syntax to the active engine (`/` for `agy`, `$` for `codex`).
 * - Preserves any explicit leading slash command (e.g. one-shot `/plan` or `/swarm`).
 * - Never duplicates the skill token if already present in the prompt.
 * - Strictly enforces read-only lock precedence by attaching an explicit non-overridable
 *   read-only guard whenever `permissionMode === 'read-only'` (while actual sandbox/approval
 *   enforcement stays locked at adapter & `RemotePolicyGuard` layers).
 */
export function applyPinnedSkillToPrompt(
  text: string,
  opts: {
    engine: EngineId
    pinnedSkill: PinnedSkillBinding | null | undefined
    permissionMode: UnifiedMode
  }
): string {
  const bareName = normalizePinnedSkillName(opts.pinnedSkill?.name)
  if (!bareName) return text

  const trimmed = text.trim()
  if (trimmed && isLeadingWorkbenchCommand(trimmed)) {
    return trimmed
  }

  const skillToken = formatPinnedSkillCommand(opts.engine, bareName)
  const readOnlyGuard = opts.permissionMode === 'read-only' ? PINNED_SKILL_READ_ONLY_GUARD : null

  if (!trimmed) {
    return readOnlyGuard ? `${skillToken} ${readOnlyGuard}` : skillToken
  }

  const alreadyHasSkill = promptAlreadyMentionsSkill(trimmed, bareName)
  const alreadyHasGuard = readOnlyGuard ? trimmed.includes(PINNED_SKILL_READ_ONLY_GUARD) : true

  if (alreadyHasSkill) {
    if (readOnlyGuard && !alreadyHasGuard) {
      return `${readOnlyGuard}\n${trimmed}`
    }
    return trimmed
  }

  const leadingSlashMatch = trimmed.match(/^(\/[a-zA-Z0-9:_-]+)(?:\s+([\s\S]*))?$/)
  if (leadingSlashMatch) {
    const leadingCmd = leadingSlashMatch[1]!
    const rest = (leadingSlashMatch[2] ?? '').trim()
    if (opts.engine === 'codex') {
      const injected = [leadingCmd, skillToken, readOnlyGuard].filter(Boolean).join(' ')
      return rest ? `${injected}\n${rest}` : injected
    }
    // AGY keeps the primary slash command at position 0 and appends a structured Always-on Skill header
    const header = readOnlyGuard
      ? `[常驻技能：${skillToken} · 仅只读分析与建议，禁止修改文件或执行写操作]`
      : `[常驻技能：${skillToken}]`
    return rest ? `${leadingCmd} ${header}\n${rest}` : `${leadingCmd} ${header}`
  }

  if (readOnlyGuard) {
    return `${skillToken} ${readOnlyGuard}\n${trimmed}`
  }
  return `${skillToken} ${trimmed}`
}

/**
 * Unified prompt composition helper combining:
 * 1. One-shot engine collaboration mode (which resets after send)
 * 2. Persistent Always-on Skill mode (which stays active across turns)
 * 3. Session permission lock precedence (`read-only` / `approve-edits` / `auto` / `turbo`)
 */
export function composePromptWithModes(
  text: string,
  opts: {
    engine: EngineId
    collaborationMode: CollaborationModeOption | null | undefined
    pinnedSkill: PinnedSkillBinding | null | undefined
    permissionMode: UnifiedMode
  }
): string {
  const withCollab = applyCollaborationModeToPrompt(text, opts.collaborationMode)
  return applyPinnedSkillToPrompt(withCollab, {
    engine: opts.engine,
    pinnedSkill: opts.pinnedSkill,
    permissionMode: opts.permissionMode
  })
}
