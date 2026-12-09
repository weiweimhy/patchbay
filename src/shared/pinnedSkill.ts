import type { EngineId, UnifiedMode } from './events'
import type { PinnedSkillBinding } from './types'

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
