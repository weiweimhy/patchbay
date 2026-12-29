import fs from 'node:fs'
import type { EngineId, UnifiedMode } from '@shared/events'
import { normalizeNullableUnifiedMode } from '@shared/sessionDefaults'
import type { Project, ProjectGroup, SessionGroup } from '@shared/types'
import { isPathInsideOrEqual, normalizeWorktreePathKey } from '../../vcs/GitWorktreeService'
import {
  clampPrivilegeMode,
  formatProjectGroupSummary,
  formatProjectSummary,
  formatSessionGroupSummary,
  isAgyTierAlias,
  parseNonNegativeInt,
  resolveTierAliasModel,
  validateBoundedName,
  validateHexColor,
  validateRegisterableProjectPath
} from '../hostMcpHelpers'
import { MAX_BATCH_PROJECT_ASSIGNMENTS, MAX_PROJECT_NAME_CHARS } from '../hostMcpTypes'
import type { HostMcpHandlerContext } from './mcpHandlerContext'

export function handleListProjects(ctx: HostMcpHandlerContext, callingSessionId: string): unknown {
  const callingSession = ctx.core.getSession(callingSessionId)
  const currentProjectId = callingSession?.projectId ?? null
  const ws = ctx.core.getWorkspace()
  const projectGroups = [...(ws.projectGroups ?? [])]
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
    .map(formatProjectGroupSummary)
  const projects = [...ws.projects]
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
    .map((p) => formatProjectSummary(p, currentProjectId))
  return {
    ok: true,
    currentProjectId,
    projectGroups,
    projects
  }
}

function assertNotInsideDataRoot(
  ctx: HostMcpHandlerContext,
  resolvedRootPath: string,
  errorMessage: string
): void {
  const dataRoot = ctx.core.getDataRoot?.()
  if (!dataRoot) return
  let realTarget = resolvedRootPath
  try {
    realTarget = fs.realpathSync(resolvedRootPath)
  } catch {
    // keep resolvedRootPath
  }
  let realDataRoot = dataRoot
  try {
    realDataRoot = fs.realpathSync(dataRoot)
  } catch {
    // keep dataRoot
  }
  if (
    isPathInsideOrEqual(dataRoot, resolvedRootPath) ||
    isPathInsideOrEqual(realDataRoot, realTarget)
  ) {
    throw new Error(errorMessage)
  }
}

export function handleCreateProject(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): unknown {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '注册新项目')
  const security = ctx.core.getTurnSecurityContext(callingSessionId)
  if (security.isRemoteTriggered) {
    throw new Error('远端受控策略禁止通过宿主 MCP 注册新项目（仅允许桌面本地注册）。')
  }
  if (!ctx.core.createProject) {
    throw new Error('Project creation is not available on this host.')
  }

  const resolvedRootPath = validateRegisterableProjectPath(args.rootPath)
  assertNotInsideDataRoot(ctx, resolvedRootPath, '禁止将 Patchbay 内部数据目录注册为业务项目。')

  const ws = ctx.core.getWorkspace()
  const validGroupIds = new Set((ws.projectGroups ?? []).map((g) => g.id))

  let name: string | undefined
  if (args.name !== undefined) {
    name = validateBoundedName(args.name, 'name', MAX_PROJECT_NAME_CHARS)
  }

  let groupId: string | null | undefined
  if (args.groupId !== undefined) {
    if (args.groupId === null || args.groupId === '') {
      groupId = null
    } else if (typeof args.groupId === 'string' && args.groupId.trim()) {
      const gid = args.groupId.trim()
      if (!validGroupIds.has(gid)) {
        throw new Error(`ProjectGroup not found: ${gid}`)
      }
      groupId = gid
    } else {
      throw new Error('Invalid groupId: expected a string or null.')
    }
  }

  let defaultEngine: EngineId | undefined
  if (
    args.defaultEngine !== undefined &&
    args.defaultEngine !== null &&
    args.defaultEngine !== ''
  ) {
    if (args.defaultEngine !== 'agy' && args.defaultEngine !== 'codex' && args.defaultEngine !== 'workbuddy') {
      throw new Error(
        `Unsupported defaultEngine: ${String(args.defaultEngine)} (expected "agy", "codex", or "workbuddy")`
      )
    }
    defaultEngine = args.defaultEngine
  }

  let defaultModel: string | null | undefined
  if (args.defaultModel !== undefined) {
    if (args.defaultModel === null || args.defaultModel === '') {
      defaultModel = null
    } else if (typeof args.defaultModel === 'string' && args.defaultModel.trim()) {
      const trimmedModel = args.defaultModel.trim()
      const engineForModel = defaultEngine ?? ctx.core.getGlobalDefaultEngine?.() ?? 'agy'
      const resolved = resolveTierAliasModel(
        trimmedModel,
        engineForModel,
        ctx.core.getCachedEngineModels(engineForModel)
      )
      if (!resolved && engineForModel === 'agy' && isAgyTierAlias(trimmedModel)) {
        throw new Error(
          `模型别名「${trimmedModel}」当前无法解析为已缓存的 agy 模型 ID，请先调用 get_engine_status(refreshModels: true) 或传入完整模型 ID。`
        )
      }
      defaultModel = resolved ?? trimmedModel
    } else {
      throw new Error('Invalid defaultModel: expected a string or null.')
    }
  }

  let defaultMode: UnifiedMode | null | undefined
  let warning: string | undefined
  if (args.defaultMode !== undefined && args.defaultMode !== null && args.defaultMode !== '') {
    const parsedMode = normalizeNullableUnifiedMode(args.defaultMode)
    if (!parsedMode) {
      throw new Error(`Unsupported defaultMode: ${String(args.defaultMode)}`)
    }
    const clamped = clampPrivilegeMode({
      callingMode: callingSession.mode,
      security,
      requestedMode: parsedMode,
      fallbackMode: parsedMode
    })
    defaultMode = clamped.mode ?? parsedMode
    warning = clamped.warning
  } else {
    const inheritedGlobalMode = ctx.core.getGlobalDefaultMode?.() ?? 'approve-edits'
    const globalCheck = clampPrivilegeMode({
      callingMode: callingSession.mode,
      security,
      requestedMode: inheritedGlobalMode,
      fallbackMode: inheritedGlobalMode
    })
    if (globalCheck.warning && globalCheck.mode) {
      defaultMode = globalCheck.mode
      warning = `当前全局默认权限（${inheritedGlobalMode}）高于调用会话权限（${callingSession.mode}），新项目 defaultMode 已自动钳制为 ${globalCheck.mode}。`
    } else if (args.defaultMode === null || args.defaultMode === '') {
      defaultMode = null
    }
  }

  const targetKey = normalizeWorktreePathKey(resolvedRootPath)
  const existing = ws.projects.find((p) => normalizeWorktreePathKey(p.rootPath) === targetKey)
  if (existing) {
    return {
      ok: true,
      created: false,
      project: formatProjectSummary(existing, callingSession.projectId),
      note: '该目录已注册为现有项目，已直接返回现有项目（未修改其既有配置；如需修改请调用 update_project）。'
    }
  }

  ctx.enforceProjectCreateRateLimit(callingSessionId)

  const created = ctx.core.createProject({
    rootPath: resolvedRootPath,
    ...(name !== undefined ? { name } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
    ...(defaultEngine !== undefined ? { defaultEngine } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultMode !== undefined ? { defaultMode } : {})
  })
  ctx.core.notifySessionWorkspaceMeta(callingSession)

  return {
    ok: true,
    created: true,
    project: formatProjectSummary(created, callingSession.projectId),
    ...(warning ? { warning } : {})
  }
}

export function handleManageProjectGroups(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): unknown {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '管理项目分组')
  const action = typeof args.action === 'string' ? args.action.trim() : ''

  if (action === 'create') {
    if (!ctx.core.createProjectGroup) {
      throw new Error('Project group creation is not available on this host.')
    }
    const name = validateBoundedName(args.name, 'name')
    const color =
      args.color !== undefined && args.color !== null ? validateHexColor(args.color) : undefined
    if (args.collapsed !== undefined && typeof args.collapsed !== 'boolean') {
      throw new Error('Invalid collapsed parameter: expected a boolean.')
    }
    let created = ctx.core.createProjectGroup({ name, ...(color ? { color } : {}) })
    if (args.collapsed === true && ctx.core.updateProjectGroup) {
      created = ctx.core.updateProjectGroup(created.id, { collapsed: true })
    }
    ctx.core.notifySessionWorkspaceMeta(callingSession)
    return {
      ok: true,
      action: 'create',
      group: formatProjectGroupSummary(created)
    }
  }

  if (action === 'update') {
    if (!ctx.core.updateProjectGroup) {
      throw new Error('Project group update is not available on this host.')
    }
    const groupId = typeof args.groupId === 'string' ? args.groupId.trim() : ''
    if (!groupId) throw new Error('Missing required parameter: groupId')
    const ws = ctx.core.getWorkspace()
    const existing = (ws.projectGroups ?? []).find((g) => g.id === groupId)
    if (!existing) throw new Error(`ProjectGroup not found: ${groupId}`)

    const patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>> = {}
    if (args.name !== undefined) patch.name = validateBoundedName(args.name, 'name')
    if (args.color !== undefined) patch.color = validateHexColor(args.color)
    if (args.collapsed !== undefined) {
      if (typeof args.collapsed !== 'boolean') {
        throw new Error('Invalid collapsed parameter: expected a boolean.')
      }
      patch.collapsed = args.collapsed
    }
    if (args.sortOrder !== undefined) {
      patch.sortOrder = parseNonNegativeInt(args.sortOrder, 'sortOrder')
    }

    const updated =
      Object.keys(patch).length > 0 ? ctx.core.updateProjectGroup(groupId, patch) : existing
    if (Object.keys(patch).length > 0) {
      ctx.core.notifySessionWorkspaceMeta(callingSession)
    }
    return {
      ok: true,
      action: 'update',
      group: formatProjectGroupSummary(updated)
    }
  }

  if (action === 'reorder') {
    if (!ctx.core.reorderProjectGroups) {
      throw new Error('Project group reordering is not available on this host.')
    }
    if (!Array.isArray(args.orderedIds) || args.orderedIds.length === 0) {
      throw new Error('Missing required parameter: orderedIds (must be a non-empty array).')
    }
    const ws = ctx.core.getWorkspace()
    const existingGroups = ws.projectGroups ?? []
    const existingIds = new Set(existingGroups.map((g) => g.id))
    const requested: string[] = []
    const seen = new Set<string>()
    for (const rawId of args.orderedIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        throw new Error('Invalid orderedIds element: expected non-empty string.')
      }
      const id = rawId.trim()
      if (seen.has(id)) throw new Error(`Duplicate groupId in orderedIds: ${id}`)
      if (!existingIds.has(id)) throw new Error(`ProjectGroup not found: ${id}`)
      seen.add(id)
      requested.push(id)
    }
    const remaining = existingGroups
      .filter((g) => !seen.has(g.id))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map((g) => g.id)
    const fullOrder = [...requested, ...remaining]
    ctx.core.reorderProjectGroups(fullOrder)
    ctx.core.notifySessionWorkspaceMeta(callingSession)
    const updatedGroups = [...(ctx.core.getWorkspace().projectGroups ?? [])]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map(formatProjectGroupSummary)
    return {
      ok: true,
      action: 'reorder',
      projectGroups: updatedGroups
    }
  }

  throw new Error(`Unsupported action: "${action}" (expected "create", "update", or "reorder").`)
}

export function handleUpdateProject(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): unknown {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '修改项目配置或分组归属')
  const security = ctx.core.getTurnSecurityContext(callingSessionId)
  const ws = ctx.core.getWorkspace()
  const validGroupIds = new Set((ws.projectGroups ?? []).map((g) => g.id))

  if (args.assignments !== undefined) {
    if (!ctx.core.reorderProjects) {
      throw new Error('Batch project assignment is not available on this host.')
    }
    if (
      args.projectId !== undefined ||
      args.name !== undefined ||
      args.groupId !== undefined ||
      args.sortOrder !== undefined ||
      args.defaultEngine !== undefined ||
      args.defaultModel !== undefined ||
      args.defaultMode !== undefined
    ) {
      throw new Error(
        'Cannot combine batch "assignments" with single-project update fields in the same call.'
      )
    }
    if (!Array.isArray(args.assignments) || args.assignments.length === 0) {
      throw new Error('Invalid assignments: expected a non-empty array.')
    }
    if (args.assignments.length > MAX_BATCH_PROJECT_ASSIGNMENTS) {
      throw new Error(`Batch assignments exceed maximum size (${MAX_BATCH_PROJECT_ASSIGNMENTS}).`)
    }

    const seenProjects = new Set<string>()
    const seenExplicitOrdersByBucket = new Map<string, Set<number>>()
    const requestedEntries: Array<{
      id: string
      groupId: string | null
      explicitSortOrder?: number
      inputIndex: number
    }> = []

    for (let i = 0; i < args.assignments.length; i++) {
      const rawEntry = args.assignments[i]
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw new Error('Invalid assignment item: expected an object.')
      }
      const entry = rawEntry as Record<string, unknown>
      const pid = typeof entry.projectId === 'string' ? entry.projectId.trim() : ''
      if (!pid) throw new Error('Assignment item missing valid projectId.')
      if (seenProjects.has(pid)) throw new Error(`Duplicate projectId in assignments: ${pid}`)
      if (!ctx.core.getProject(pid)) throw new Error(`Project not found: ${pid}`)
      seenProjects.add(pid)

      let groupId: string | null
      if (entry.groupId === null || entry.groupId === '') {
        groupId = null
      } else if (typeof entry.groupId === 'string' && entry.groupId.trim()) {
        const gid = entry.groupId.trim()
        if (!validGroupIds.has(gid)) {
          throw new Error(`ProjectGroup not found: ${gid}`)
        }
        groupId = gid
      } else {
        throw new Error(`Invalid groupId for project ${pid}: expected string or null.`)
      }

      const bucketKey = groupId ?? '__ungrouped__'
      let explicitSortOrder: number | undefined
      if (entry.sortOrder !== undefined) {
        explicitSortOrder = parseNonNegativeInt(entry.sortOrder, 'sortOrder')
        let bucketOrders = seenExplicitOrdersByBucket.get(bucketKey)
        if (!bucketOrders) {
          bucketOrders = new Set<number>()
          seenExplicitOrdersByBucket.set(bucketKey, bucketOrders)
        }
        if (bucketOrders.has(explicitSortOrder)) {
          throw new Error(
            `Duplicate sortOrder (${explicitSortOrder}) within target group "${groupId ?? 'ungrouped'}".`
          )
        }
        bucketOrders.add(explicitSortOrder)
      }

      requestedEntries.push({
        id: pid,
        groupId,
        ...(explicitSortOrder !== undefined ? { explicitSortOrder } : {}),
        inputIndex: i
      })
    }

    // Compute contiguous, collision-free sortOrder across all members of every touched group
    const touchedGroups = new Set<string | null>()
    for (const req of requestedEntries) {
      touchedGroups.add(req.groupId)
      const prev = ctx.core.getProject(req.id)
      if (prev && prev.groupId !== req.groupId) {
        touchedGroups.add(prev.groupId)
      }
    }

    const reorderItems: Array<{ id: string; groupId: string | null; sortOrder: number }> = []
    for (const groupId of touchedGroups) {
      const assignedHere = requestedEntries.filter((e) => e.groupId === groupId)
      const untouchedHere = ws.projects
        .filter((p) => p.groupId === groupId && !seenProjects.has(p.id))
        .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)

      const explicitAssigned = assignedHere
        .filter((e) => e.explicitSortOrder !== undefined)
        .sort((a, b) => a.explicitSortOrder! - b.explicitSortOrder! || a.inputIndex - b.inputIndex)
      const implicitAssigned = assignedHere
        .filter((e) => e.explicitSortOrder === undefined)
        .sort((a, b) => a.inputIndex - b.inputIndex)

      const baseQueue: string[] = [
        ...implicitAssigned.map((e) => e.id),
        ...untouchedHere.map((p) => p.id)
      ]
      const finalIds: string[] = [...baseQueue]
      for (const item of explicitAssigned) {
        const insertIdx = Math.min(item.explicitSortOrder!, finalIds.length)
        finalIds.splice(insertIdx, 0, item.id)
      }

      finalIds.forEach((id, idx) => {
        reorderItems.push({ id, groupId, sortOrder: idx })
      })
    }

    ctx.core.reorderProjects(reorderItems)
    ctx.core.notifySessionWorkspaceMeta(callingSession)

    const updatedProjects = requestedEntries
      .map((item) => ctx.core.getProject(item.id))
      .filter((p): p is Project => p !== null)
      .map((p) => formatProjectSummary(p, callingSession.projectId))

    return {
      ok: true,
      updatedCount: updatedProjects.length,
      projects: updatedProjects
    }
  }

  if (security.isRemoteTriggered) {
    throw new Error(
      '远端受控策略禁止通过宿主 MCP 修改单项目配置（仅允许桌面本地修改或使用 assignments 批量整理分组）。'
    )
  }

  if (!ctx.core.updateProject) {
    throw new Error('Project update is not available on this host.')
  }
  const projectId =
    typeof args.projectId === 'string' && args.projectId.trim()
      ? args.projectId.trim()
      : callingSession.projectId
  const existing = ctx.core.getProject(projectId)
  if (!existing) throw new Error(`Project not found: ${projectId}`)

  const patch: Partial<
    Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
  > = {}
  let warning: string | undefined

  if (args.name !== undefined) {
    patch.name = validateBoundedName(args.name, 'name', MAX_PROJECT_NAME_CHARS)
  }
  if (args.groupId !== undefined) {
    if (args.groupId === null || args.groupId === '') {
      patch.groupId = null
    } else if (typeof args.groupId === 'string' && args.groupId.trim()) {
      const gid = args.groupId.trim()
      if (!validGroupIds.has(gid)) throw new Error(`ProjectGroup not found: ${gid}`)
      patch.groupId = gid
    } else {
      throw new Error('Invalid groupId: expected a string or null.')
    }
  }
  if (args.sortOrder !== undefined) {
    patch.sortOrder = parseNonNegativeInt(args.sortOrder, 'sortOrder')
  }
  if (args.defaultEngine !== undefined) {
    if (args.defaultEngine !== 'agy' && args.defaultEngine !== 'codex' && args.defaultEngine !== 'workbuddy') {
      throw new Error(
        `Unsupported defaultEngine: ${String(args.defaultEngine)} (expected "agy", "codex", or "workbuddy")`
      )
    }
    patch.defaultEngine = args.defaultEngine
  }
  if (args.defaultModel !== undefined) {
    if (args.defaultModel === null || args.defaultModel === '') {
      patch.defaultModel = null
    } else if (typeof args.defaultModel === 'string' && args.defaultModel.trim()) {
      const trimmedModel = args.defaultModel.trim()
      const engineForModel = patch.defaultEngine ?? existing.defaultEngine
      const resolved = resolveTierAliasModel(
        trimmedModel,
        engineForModel,
        ctx.core.getCachedEngineModels(engineForModel)
      )
      if (!resolved && engineForModel === 'agy' && isAgyTierAlias(trimmedModel)) {
        throw new Error(
          `模型别名「${trimmedModel}」当前无法解析为已缓存的 agy 模型 ID，请先调用 get_engine_status(refreshModels: true) 或传入完整模型 ID。`
        )
      }
      patch.defaultModel = resolved ?? trimmedModel
    } else {
      throw new Error('Invalid defaultModel: expected a string or null.')
    }
  }
  if (args.defaultMode !== undefined) {
    if (args.defaultMode === null || args.defaultMode === '') {
      const inheritedGlobalMode = ctx.core.getGlobalDefaultMode?.() ?? 'approve-edits'
      const globalCheck = clampPrivilegeMode({
        callingMode: callingSession.mode,
        security,
        requestedMode: inheritedGlobalMode,
        fallbackMode: inheritedGlobalMode
      })
      if (globalCheck.warning) {
        throw new Error(
          `当前全局默认权限（${inheritedGlobalMode}）高于调用会话权限（${callingSession.mode}），禁止清空项目 defaultMode 以免间接提权。`
        )
      }
      patch.defaultMode = null
    } else {
      const parsedMode = normalizeNullableUnifiedMode(args.defaultMode)
      if (!parsedMode) {
        throw new Error(`Unsupported defaultMode: ${String(args.defaultMode)}`)
      }
      const clamped = clampPrivilegeMode({
        callingMode: callingSession.mode,
        security,
        requestedMode: parsedMode,
        fallbackMode: parsedMode
      })
      patch.defaultMode = clamped.mode ?? parsedMode
      warning = clamped.warning
    }
  }

  const updated =
    Object.keys(patch).length > 0 ? ctx.core.updateProject(existing.id, patch) : existing
  if (Object.keys(patch).length > 0) {
    ctx.core.notifySessionWorkspaceMeta(callingSession)
  }

  return {
    ok: true,
    project: formatProjectSummary(updated, callingSession.projectId),
    ...(warning ? { warning } : {})
  }
}

export async function handleRelocateProject(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '修改项目路径')
  const security = ctx.core.getTurnSecurityContext(callingSessionId)
  if (security.isRemoteTriggered) {
    throw new Error('远端受控策略禁止通过宿主 MCP 修改项目路径（仅允许桌面本地修改）。')
  }
  if (!ctx.core.relocateProject) {
    throw new Error('Project relocation is not available on this host.')
  }

  const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : ''
  if (!projectId) {
    throw new Error('Missing required parameter: projectId')
  }
  const existing = ctx.core.getProject(projectId)
  if (!existing) {
    throw new Error(`Project not found: ${projectId}`)
  }
  if (existing.id === callingSession.projectId) {
    throw new Error(
      '不能在当前项目自身的运行中会话内修改该项目路径（迁移会关闭该项目的适配器会话并吊销当前 MCP 端点）。请在其他项目的会话中调用 relocate_project，或等本轮结束后在 Patchbay 界面修改。'
    )
  }

  const resolvedRootPath = validateRegisterableProjectPath(args.rootPath)
  assertNotInsideDataRoot(ctx, resolvedRootPath, '禁止将项目路径修改到 Patchbay 内部数据目录。')

  if (args.closeTerminals !== undefined && typeof args.closeTerminals !== 'boolean') {
    throw new Error('Invalid closeTerminals parameter: expected a boolean.')
  }
  if (args.syncProjectName !== undefined && typeof args.syncProjectName !== 'boolean') {
    throw new Error('Invalid syncProjectName parameter: expected a boolean.')
  }
  if (
    args.resetExternalSessions !== undefined &&
    typeof args.resetExternalSessions !== 'boolean'
  ) {
    throw new Error('Invalid resetExternalSessions parameter: expected a boolean.')
  }

  const result = await ctx.core.relocateProject(existing.id, resolvedRootPath, {
    ...(args.closeTerminals !== undefined ? { closeTerminals: args.closeTerminals } : {}),
    ...(args.syncProjectName !== undefined ? { syncProjectName: args.syncProjectName } : {}),
    ...(args.resetExternalSessions !== undefined
      ? { resetExternalSessions: args.resetExternalSessions }
      : {})
  })
  ctx.core.notifySessionWorkspaceMeta(callingSession)

  const pathChanged = result.previousRootPath !== result.project.rootPath
  return {
    ok: true,
    pathChanged,
    project: formatProjectSummary(result.project, callingSession.projectId),
    previousRootPath: result.previousRootPath,
    previousVcsType: result.previousVcsType,
    closedTerminalCount: result.closedTerminalIds.length,
    closedTerminalIds: result.closedTerminalIds,
    closedAdapterSessions: result.closedAdapterSessions
  }
}

export function handleManageSessionGroups(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): unknown {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '管理会话分组')
  const action = typeof args.action === 'string' ? args.action.trim() : ''

  if (action === 'create') {
    if (!ctx.core.createSessionGroup) {
      throw new Error('Session group creation is not available on this host.')
    }
    const targetProjectId =
      typeof args.projectId === 'string' && args.projectId.trim()
        ? args.projectId.trim()
        : callingSession.projectId
    if (!ctx.core.getProject(targetProjectId)) {
      throw new Error(`Project not found: ${targetProjectId}`)
    }
    const name = validateBoundedName(args.name, 'name')
    if (args.collapsed !== undefined && typeof args.collapsed !== 'boolean') {
      throw new Error('Invalid collapsed parameter: expected a boolean.')
    }
    let created = ctx.core.createSessionGroup({ projectId: targetProjectId, name })
    if (args.collapsed === true && ctx.core.updateSessionGroup) {
      created = ctx.core.updateSessionGroup(created.id, { collapsed: true })
    }
    ctx.core.notifySessionWorkspaceMeta(callingSession)
    return {
      ok: true,
      action: 'create',
      group: formatSessionGroupSummary(created)
    }
  }

  if (action === 'update') {
    if (!ctx.core.updateSessionGroup) {
      throw new Error('Session group update is not available on this host.')
    }
    const groupId = typeof args.groupId === 'string' ? args.groupId.trim() : ''
    if (!groupId) throw new Error('Missing required parameter: groupId')
    const ws = ctx.core.getWorkspace()
    const existing = ws.sessionGroups.find((g) => g.id === groupId)
    if (!existing) throw new Error(`SessionGroup not found: ${groupId}`)

    const patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>> = {}
    if (args.name !== undefined) patch.name = validateBoundedName(args.name, 'name')
    if (args.collapsed !== undefined) {
      if (typeof args.collapsed !== 'boolean') {
        throw new Error('Invalid collapsed parameter: expected a boolean.')
      }
      patch.collapsed = args.collapsed
    }
    if (args.archived !== undefined) {
      if (typeof args.archived !== 'boolean') {
        throw new Error('Invalid archived parameter: expected a boolean.')
      }
      patch.archivedAt = args.archived ? ctx.now() : null
    }
    if (args.sortOrder !== undefined) {
      patch.sortOrder = parseNonNegativeInt(args.sortOrder, 'sortOrder')
    }

    const updated =
      Object.keys(patch).length > 0 ? ctx.core.updateSessionGroup(groupId, patch) : existing
    if (Object.keys(patch).length > 0) {
      ctx.core.notifySessionWorkspaceMeta(callingSession)
    }
    return {
      ok: true,
      action: 'update',
      group: formatSessionGroupSummary(updated)
    }
  }

  if (action === 'reorder') {
    if (!ctx.core.reorderSessionGroups) {
      throw new Error('Session group reordering is not available on this host.')
    }
    const targetProjectId =
      typeof args.projectId === 'string' && args.projectId.trim()
        ? args.projectId.trim()
        : callingSession.projectId
    if (!ctx.core.getProject(targetProjectId)) {
      throw new Error(`Project not found: ${targetProjectId}`)
    }
    if (!Array.isArray(args.orderedIds) || args.orderedIds.length === 0) {
      throw new Error('Missing required parameter: orderedIds (must be a non-empty array).')
    }
    const ws = ctx.core.getWorkspace()
    const projectGroups = ws.sessionGroups.filter((g) => g.projectId === targetProjectId)
    const validIds = new Set(projectGroups.map((g) => g.id))
    const requested: string[] = []
    const seen = new Set<string>()
    for (const rawId of args.orderedIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        throw new Error('Invalid orderedIds element: expected non-empty string.')
      }
      const id = rawId.trim()
      if (seen.has(id)) throw new Error(`Duplicate groupId in orderedIds: ${id}`)
      if (!validIds.has(id)) {
        throw new Error(`SessionGroup not found in project: ${id}`)
      }
      seen.add(id)
      requested.push(id)
    }
    const remaining = projectGroups
      .filter((g) => !seen.has(g.id))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map((g) => g.id)
    const fullOrder = [...requested, ...remaining]
    ctx.core.reorderSessionGroups(targetProjectId, fullOrder)
    ctx.core.notifySessionWorkspaceMeta(callingSession)
    const updatedGroups = ctx.core
      .getWorkspace()
      .sessionGroups.filter((g) => g.projectId === targetProjectId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map(formatSessionGroupSummary)
    return {
      ok: true,
      action: 'reorder',
      projectId: targetProjectId,
      sessionGroups: updatedGroups
    }
  }

  throw new Error(`Unsupported action: "${action}" (expected "create", "update", or "reorder").`)
}
