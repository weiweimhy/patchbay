import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import { asRecord } from '@shared/runtimeGuards'
import { normalizeModelId } from '@shared/sessionDefaults'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type {
  Project,
  ProjectGroup,
  Session,
  SessionGroup,
  SessionWorktreeBindingInput
} from '@shared/types'
import {
  type HostMcpTurnSecurityContext,
  MAX_GROUP_NAME_CHARS,
  MAX_TAG_CHARS,
  MAX_TAGS
} from './hostMcpTypes'

const MODE_RANK: Record<UnifiedMode, number> = {
  'read-only': 0,
  'approve-edits': 1,
  auto: 2,
  turbo: 3
}

export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

export function safeTokenEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

export function isSideChatSession(session: Pick<Session, 'tags'>): boolean {
  return Array.isArray(session.tags) && session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
}

export function extractPromptText(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (Array.isArray(raw)) {
    const parts: string[] = []
    for (const item of raw) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim())
        continue
      }
      const rec = asRecord(item)
      if (typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text.trim())
      }
    }
    const joined = parts.join('\n').trim()
    return joined.length > 0 ? joined : null
  }
  return null
}

export function sanitizeTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim().slice(0, MAX_TAG_CHARS)
    if (!trimmed || trimmed === SIDE_CHAT_INTERNAL_TAG || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= MAX_TAGS) break
  }
  return result
}

export function validateBoundedName(
  raw: unknown,
  label: string,
  maxChars = MAX_GROUP_NAME_CHARS
): string {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected a non-empty string.`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(`Invalid ${label}: cannot be empty.`)
  }
  if (trimmed.length > maxChars || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: contains control characters or exceeds ${maxChars} chars.`)
  }
  return trimmed
}

export function validateHexColor(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Invalid color: expected a #RRGGBB hex string.')
  }
  const trimmed = raw.trim()
  if (!/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    throw new Error(`Invalid color "${trimmed}": expected #RRGGBB hex format (e.g. "#4f8cff").`)
  }
  return trimmed.toLowerCase()
}

export function parseNonNegativeInt(raw: unknown, label: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 1_000_000) {
    throw new Error(`Invalid ${label}: expected a non-negative integer.`)
  }
  return raw
}

export function validateRegisterableProjectPath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Invalid rootPath: expected an absolute directory path string.')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Invalid rootPath: cannot be empty.')
  }
  if (trimmed.length > 1024 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Invalid rootPath: contains control characters or exceeds 1024 chars.')
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    throw new Error('Invalid rootPath: UNC network and device paths are not allowed.')
  }
  if (/^[a-z]:(?![\\/])/i.test(trimmed) || !path.isAbsolute(trimmed)) {
    throw new Error('Invalid rootPath: must be an absolute local directory path.')
  }
  const resolved = path.resolve(trimmed)
  if (path.dirname(resolved) === resolved) {
    throw new Error(`Invalid rootPath: refusing to register filesystem root (${resolved}).`)
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new Error(`Project directory does not exist: ${resolved}`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`Project rootPath is not a directory: ${resolved}`)
  }
  return resolved
}

export function isAgyTierAlias(rawModel: string | null | undefined): boolean {
  const normalized = normalizeModelId(rawModel)
  if (!normalized) return false
  const lower = normalized.toLowerCase()
  return lower === 'flash' || lower === 'flash_lite' || lower === 'pro'
}

export function resolveTierAliasModel(
  rawModel: string | null | undefined,
  engine: EngineId,
  cachedModels: readonly ModelOption[]
): string | undefined {
  const normalized = normalizeModelId(rawModel)
  if (!normalized) return undefined
  if (engine !== 'agy') return normalized

  const lower = normalized.toLowerCase()
  if (lower !== 'flash' && lower !== 'flash_lite' && lower !== 'pro') {
    return normalized
  }

  if (cachedModels.length === 0) {
    // Do not forward unverified tier aliases to `agy acp session/set_model`; fall back to defaults.
    return undefined
  }

  const matchBy = (pred: (m: ModelOption) => boolean): string | undefined =>
    cachedModels.find(pred)?.id

  if (lower === 'flash_lite') {
    return (
      matchBy((m) => /flash[-_\s]?lite|\blite\b/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /hydrogen/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /helium|flash/i.test(`${m.id} ${m.label}`))
    )
  }
  if (lower === 'flash') {
    return (
      matchBy((m) => /helium.*\bhigh\b/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /helium/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /hydrogen.*\bhigh\b|flash(?!.*lite)/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /hydrogen|flash/i.test(`${m.id} ${m.label}`))
    )
  }
  // 'pro'
  return (
    matchBy((m) => /neon.*\bhigh\b|\bpro\b/i.test(`${m.id} ${m.label}`)) ??
    matchBy((m) => /neon|\bpro\b/i.test(`${m.id} ${m.label}`))
  )
}

export function parseCreateSessionWorktreeArg(
  raw: unknown
): SessionWorktreeBindingInput | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid worktree parameter: expected an object.')
  }
  const rec = raw as Record<string, unknown>
  if (rec.mode === 'create') {
    const allowed = new Set(['mode', 'branch', 'baseRef'])
    for (const key of Object.keys(rec)) {
      if (!allowed.has(key)) {
        throw new Error(`Unsupported worktree property for mode "create": ${key}`)
      }
    }
    let branch: string | undefined
    if (rec.branch !== undefined && rec.branch !== null) {
      if (typeof rec.branch !== 'string') {
        throw new Error('Invalid worktree.branch: expected a string.')
      }
      const trimmed = rec.branch.trim()
      if (trimmed.length > 200 || /[\x00-\x1f\x7f]/.test(trimmed)) {
        throw new Error(
          'Invalid worktree.branch: contains illegal characters or exceeds length limit.'
        )
      }
      if (trimmed) branch = trimmed
    }
    let baseRef: string | undefined
    if (rec.baseRef !== undefined && rec.baseRef !== null) {
      if (typeof rec.baseRef !== 'string') {
        throw new Error('Invalid worktree.baseRef: expected a string.')
      }
      const trimmed = rec.baseRef.trim()
      if (trimmed.length > 200 || /[\x00-\x1f\x7f]/.test(trimmed)) {
        throw new Error(
          'Invalid worktree.baseRef: contains illegal characters or exceeds length limit.'
        )
      }
      if (trimmed) baseRef = trimmed
    }
    return {
      mode: 'create',
      ...(branch !== undefined ? { branch } : {}),
      ...(baseRef !== undefined ? { baseRef } : {}),
      enforceLimit: true
    }
  }
  if (rec.mode === 'existing') {
    const allowed = new Set(['mode', 'worktreePath'])
    for (const key of Object.keys(rec)) {
      if (!allowed.has(key)) {
        throw new Error(`Unsupported worktree property for mode "existing": ${key}`)
      }
    }
    if (typeof rec.worktreePath !== 'string' || !rec.worktreePath.trim()) {
      throw new Error('Invalid worktree.worktreePath: expected a non-empty string.')
    }
    const worktreePath = rec.worktreePath.trim()
    if (worktreePath.length > 1024 || /[\x00-\x1f\x7f]/.test(worktreePath)) {
      throw new Error(
        'Invalid worktree.worktreePath: contains illegal characters or exceeds length limit.'
      )
    }
    return { mode: 'existing', worktreePath }
  }
  throw new Error('Invalid worktree.mode: expected "create" or "existing".')
}

export function clampPrivilegeMode(params: {
  callingMode: UnifiedMode
  security: HostMcpTurnSecurityContext
  requestedMode: UnifiedMode | undefined
  fallbackMode: UnifiedMode
}): { mode: UnifiedMode | undefined; warning?: string } {
  const { callingMode, security, fallbackMode } = params
  let mode = params.requestedMode
  const effectiveCandidate = mode ?? fallbackMode
  let warning: string | undefined

  if (security.forceApproval) {
    if (effectiveCandidate === 'auto' || effectiveCandidate === 'turbo') {
      mode = 'approve-edits'
      warning = '远端受控策略已将权限钳制为 approve-edits。'
    }
  } else if (
    callingMode === 'approve-edits' &&
    (effectiveCandidate === 'auto' || effectiveCandidate === 'turbo')
  ) {
    mode = 'approve-edits'
    warning = '为防止权限提升，审批模式会话不可设置或触发 auto/turbo 权限，已降级为 approve-edits。'
  } else if (effectiveCandidate === 'turbo' && callingMode !== 'turbo') {
    mode = 'approve-edits'
    warning = '为防止权限提升，非完全权限会话不可设置或触发 turbo 权限，已降级为 approve-edits。'
  } else if (
    effectiveCandidate === 'turbo' &&
    security.isRemoteTriggered &&
    security.allowRemoteTurbo !== true
  ) {
    mode = 'auto'
    warning = '主机未授权远端完全权限（turbo），权限已钳制为 auto。'
  }

  return { mode, ...(warning ? { warning } : {}) }
}

export function clampTargetSessionMode(params: {
  callingMode: UnifiedMode
  targetMode: UnifiedMode
  security: HostMcpTurnSecurityContext
  requestedMode: UnifiedMode | undefined
}): { mode: UnifiedMode; warning?: string } {
  const callerClamped = clampPrivilegeMode({
    callingMode: params.callingMode,
    security: params.security,
    requestedMode: params.requestedMode,
    fallbackMode: params.targetMode
  })
  const candidate = callerClamped.mode ?? params.targetMode
  if (MODE_RANK[candidate] > MODE_RANK[params.targetMode]) {
    return {
      mode: params.targetMode,
      warning: `为保护目标会话既有权限约束，禁止通过宿主 MCP 提高目标会话权限，已保留为 ${params.targetMode}。`
    }
  }
  return {
    mode: candidate,
    ...(callerClamped.warning ? { warning: callerClamped.warning } : {})
  }
}

export function assertCanSteerTargetMode(
  callingMode: UnifiedMode,
  targetMode: UnifiedMode,
  security: HostMcpTurnSecurityContext,
  activeTurnContext?: {
    active: boolean
    turnMode?: UnifiedMode
    sessionMode?: UnifiedMode
    forceApproval: boolean
  }
): void {
  const candidates: UnifiedMode[] = [targetMode]
  if (activeTurnContext?.turnMode) candidates.push(activeTurnContext.turnMode)
  if (activeTurnContext?.sessionMode) candidates.push(activeTurnContext.sessionMode)

  let highWatermark: UnifiedMode = targetMode
  for (const mode of candidates) {
    if (MODE_RANK[mode] > MODE_RANK[highWatermark]) {
      highWatermark = mode
    }
  }

  if (
    highWatermark === 'turbo' &&
    security.isRemoteTriggered &&
    security.allowRemoteTurbo !== true
  ) {
    throw new Error('主机未授权远端完全权限（turbo），禁止向 turbo 运行中会话注入 steer 指令。')
  }

  if (security.forceApproval) {
    const isStrictlyReadOnly =
      candidates.every((m) => m === 'read-only') &&
      (activeTurnContext?.turnMode === undefined || activeTurnContext.turnMode === 'read-only')
    if (!isStrictlyReadOnly && activeTurnContext?.forceApproval !== true) {
      throw new Error(
        '远端强制审批策略禁止向未锁定强制审批的非只读运行中会话注入 steer 指令。'
      )
    }
  }

  if (MODE_RANK[highWatermark] > MODE_RANK[callingMode]) {
    throw new Error(
      `为防止权限提升，当前 ${callingMode} 会话禁止向更高实际回合权限（${highWatermark}）的运行中会话注入 steer 指令。`
    )
  }
}

export function formatSessionSummary(session: Session, projectName?: string) {
  return {
    id: session.id,
    projectId: session.projectId,
    ...(projectName !== undefined ? { projectName } : {}),
    groupId: session.groupId,
    title: session.title,
    engine: session.engine,
    model: session.model,
    mode: session.mode,
    status: session.status,
    pinned: session.pinned,
    tags: session.tags.filter((t) => t !== SIDE_CHAT_INTERNAL_TAG),
    archived: session.archivedAt !== null,
    archivedAt: session.archivedAt,
    ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
    ...(session.worktreeBranch ? { worktreeBranch: session.worktreeBranch } : {}),
    ...(session.worktreeBaseRef ? { worktreeBaseRef: session.worktreeBaseRef } : {}),
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt
  }
}

export function formatProjectSummary(project: Project, currentProjectId: string | null) {
  return {
    id: project.id,
    name: project.name,
    rootPath: project.rootPath,
    vcsType: project.vcsType,
    groupId: project.groupId,
    sortOrder: project.sortOrder,
    defaultEngine: project.defaultEngine,
    defaultModel: project.defaultModel,
    defaultMode: project.defaultMode,
    ...(project.rootPathMissing ? { rootPathMissing: true } : {}),
    isCurrentProject: project.id === currentProjectId
  }
}

export function formatProjectGroupSummary(group: ProjectGroup) {
  return {
    id: group.id,
    name: group.name,
    color: group.color,
    sortOrder: group.sortOrder,
    collapsed: group.collapsed,
    createdAt: group.createdAt
  }
}

export function formatSessionGroupSummary(group: SessionGroup) {
  return {
    id: group.id,
    projectId: group.projectId,
    name: group.name,
    sortOrder: group.sortOrder,
    collapsed: group.collapsed,
    archived: group.archivedAt !== null,
    archivedAt: group.archivedAt,
    createdAt: group.createdAt
  }
}
