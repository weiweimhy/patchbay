import type { EngineCommandOption, EngineId, UnifiedMode } from '@shared/events'
import type { PinnedSkillBinding } from '@shared/types'
import {
  applyPinnedSkillToPrompt,
  buildPinnedSkillBinding,
  formatPinnedSkillCommand,
  normalizePinnedSkillName,
  PINNED_SKILL_READ_ONLY_GUARD
} from '@shared/pinnedSkill'

export {
  applyPinnedSkillToPrompt,
  buildPinnedSkillBinding,
  formatPinnedSkillCommand,
  normalizePinnedSkillName,
  PINNED_SKILL_READ_ONLY_GUARD
}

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
  const baseModes =
    engine === 'agy'
      ? AGY_NATIVE_MODES
      : engine === 'codex'
        ? CODEX_NATIVE_MODES
        : [
            {
              id: 'plan',
              command: '/plan',
              label: '规划',
              title: '先规划再执行',
              description: '只读分析代码并输出实施计划，确认后再改动文件',
              badge: '/plan',
              icon: 'plan' as const
            }
          ]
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
