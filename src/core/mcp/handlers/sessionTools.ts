import type { EngineId } from '@shared/events'
import { normalizeNullableUnifiedMode } from '@shared/sessionDefaults'
import type { Session } from '@shared/types'
import { querySessionMessagesForMcp } from '../../services/SessionReferenceService'
import {
  assertCanSteerTargetMode,
  clampPrivilegeMode,
  clampTargetSessionMode,
  extractPromptText,
  formatSessionGroupSummary,
  formatSessionSummary,
  isSideChatSession,
  parseCreateSessionWorktreeArg,
  resolveTierAliasModel,
  sanitizeTags
} from '../hostMcpHelpers'
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_PROMPT_CHARS,
  MAX_SEARCH_LIMIT,
  MAX_TITLE_CHARS
} from '../hostMcpTypes'
import type { HostMcpHandlerContext } from './mcpHandlerContext'

export async function handleCreateSession(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '创建或启动新会话')

  const targetProjectId =
    typeof args.projectId === 'string' && args.projectId.trim()
      ? args.projectId.trim()
      : callingSession.projectId
  const targetProject = ctx.core.getProject(targetProjectId)
  if (!targetProject) {
    throw new Error(`Project not found: ${targetProjectId}`)
  }

  let groupId: string | null | undefined = undefined
  if (args.groupId !== undefined && args.groupId !== null && args.groupId !== '') {
    if (typeof args.groupId !== 'string' || !args.groupId.trim()) {
      throw new Error('Invalid groupId: expected a string or null.')
    }
    const requestedGroupId = args.groupId.trim()
    const ws = ctx.core.getWorkspace()
    const targetGroup = ws.sessionGroups.find(
      (g) => g.id === requestedGroupId && g.projectId === targetProject.id
    )
    if (!targetGroup) {
      throw new Error(`Session group not found in project: ${requestedGroupId}`)
    }
    if (targetGroup.archivedAt !== null) {
      throw new Error(
        `Session group is archived and cannot accept new sessions: ${requestedGroupId}`
      )
    }
    groupId = requestedGroupId
  }

  let engine: EngineId | undefined = undefined
  if (args.engine !== undefined && args.engine !== null && args.engine !== '') {
    if (args.engine !== 'agy' && args.engine !== 'codex' && args.engine !== 'workbuddy') {
      throw new Error(
        `Unsupported engine: ${String(args.engine)} (expected "agy", "codex", or "workbuddy")`
      )
    }
    engine = args.engine
  }

  const title =
    typeof args.title === 'string'
      ? args.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_TITLE_CHARS) || undefined
      : undefined

  const promptText = extractPromptText(args.prompt)
  if (promptText && promptText.length > MAX_PROMPT_CHARS) {
    throw new Error(`Prompt exceeds maximum length (${MAX_PROMPT_CHARS} characters).`)
  }

  const tags = sanitizeTags(args.tags)
  const worktree = parseCreateSessionWorktreeArg(args.worktree)

  if (worktree && targetProject.vcsType !== 'git') {
    throw new Error(
      `当前项目「${targetProject.name}」的 VCS 类型为「${targetProject.vcsType}」，仅 Git 仓库支持 Worktree（WORKTREE_UNSUPPORTED_VCS）。`
    )
  }

  const security = ctx.core.getTurnSecurityContext(callingSessionId)
  if (worktree && security.isRemoteTriggered && security.allowRemoteWorktree !== true) {
    throw new Error(
      '主机远端策略未开启「允许远端托管 Worktree」，禁止通过宿主 MCP 创建或绑定 Worktree。'
    )
  }

  const parsedMode = normalizeNullableUnifiedMode(args.mode) ?? undefined
  if (args.mode !== undefined && args.mode !== null && args.mode !== '' && !parsedMode) {
    throw new Error(`Unsupported mode: ${String(args.mode)}`)
  }

  const resolvedDefaultMode =
    ctx.core.resolveProjectDefaultMode?.(targetProject.id) ??
    targetProject.defaultMode ??
    'approve-edits'
  const clamped = clampPrivilegeMode({
    callingMode: callingSession.mode,
    security,
    requestedMode: parsedMode,
    fallbackMode: resolvedDefaultMode
  })

  const effectiveEngineForModel: EngineId =
    engine ?? targetProject.defaultEngine ?? callingSession.engine
  const resolvedModel =
    typeof args.model === 'string' && args.model.trim()
      ? resolveTierAliasModel(
          args.model,
          effectiveEngineForModel,
          ctx.core.getCachedEngineModels(effectiveEngineForModel)
        )
      : undefined

  ctx.enforceDispatchRateLimit(callingSessionId)

  let created = await ctx.core.createSession({
    projectId: targetProject.id,
    ...(groupId !== undefined ? { groupId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
    ...(clamped.mode !== undefined ? { mode: clamped.mode } : {}),
    ...(worktree !== undefined ? { worktree } : {})
  })

  if (tags && tags.length > 0) {
    created = ctx.core.updateSession(created.id, { tags })
  }

  let orchestrationWarning: string | undefined
  try {
    ctx.core.recordOrchestrationDispatch?.(created.id, {
      dispatchedBySessionId: callingSessionId,
      dispatchKind: 'mcp-create',
      dispatchedAt: ctx.now()
    })
  } catch (err) {
    orchestrationWarning = `编排溯源元数据写入失败（会话已创建）：${err instanceof Error ? err.message : String(err)}`
  }

  ctx.core.notifySessionWorkspaceMeta(created)

  let promptSubmitted = false
  let promptError: string | undefined
  if (promptText) {
    try {
      await ctx.core.startPromptAsync(
        {
          sessionId: created.id,
          text: promptText,
          mode: created.mode,
          model: created.model
        },
        ctx.buildPromptSecurityOpts(security)
      )
      promptSubmitted = true
      created = ctx.core.getSession(created.id) ?? created
    } catch (err) {
      promptError = err instanceof Error ? err.message : String(err)
    }
  }

  const warnings = [clamped.warning, orchestrationWarning].filter((w): w is string => Boolean(w))
  return {
    ok: true,
    session: formatSessionSummary(created, targetProject.name),
    promptSubmitted,
    ...(promptError ? { promptError } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join('；') } : {})
  }
}

export function handleUpdateSession(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): unknown {
  ctx.requireMutableCaller(callingSessionId, '修改会话元数据')

  const targetId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : callingSessionId
  const existing = ctx.core.getSession(targetId)
  if (!existing || isSideChatSession(existing)) {
    throw new Error(`Session not found: ${targetId}`)
  }

  const patch: Partial<Pick<Session, 'title' | 'groupId' | 'pinned' | 'tags' | 'archivedAt'>> = {}
  if (args.title !== undefined) {
    if (typeof args.title !== 'string') {
      throw new Error('Invalid title: expected a string.')
    }
    const cleanedTitle = args.title
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, MAX_TITLE_CHARS)
    if (cleanedTitle) {
      patch.title = cleanedTitle
    }
  }
  if (args.pinned !== undefined) {
    if (typeof args.pinned !== 'boolean') {
      throw new Error('Invalid pinned parameter: expected a boolean.')
    }
    patch.pinned = args.pinned
  }
  if (args.archived !== undefined) {
    if (typeof args.archived !== 'boolean') {
      throw new Error('Invalid archived parameter: expected a boolean.')
    }
    if (args.archived && ctx.core.hasActiveTurn(existing.id)) {
      throw new Error(`目标会话「${existing.title}」正在运行中，请先等待完成或停止后再归档。`)
    }
    patch.archivedAt = args.archived ? ctx.now() : null
  }
  if (args.tags !== undefined) {
    patch.tags = sanitizeTags(args.tags) ?? []
  }
  if (args.groupId !== undefined) {
    if (args.groupId === null || args.groupId === '') {
      patch.groupId = null
    } else if (typeof args.groupId === 'string' && args.groupId.trim()) {
      const nextGroupId = args.groupId.trim()
      const ws = ctx.core.getWorkspace()
      const targetGroup = ws.sessionGroups.find(
        (g) => g.id === nextGroupId && g.projectId === existing.projectId
      )
      if (!targetGroup) {
        throw new Error(`Session group not found in project: ${nextGroupId}`)
      }
      if (targetGroup.archivedAt !== null) {
        throw new Error(`Session group is archived and cannot accept sessions: ${nextGroupId}`)
      }
      patch.groupId = nextGroupId
    } else {
      throw new Error('Invalid groupId: expected a string or null.')
    }
  }

  const updated =
    Object.keys(patch).length > 0 ? ctx.core.updateSession(existing.id, patch) : existing
  if (Object.keys(patch).length > 0) {
    ctx.core.notifySessionWorkspaceMeta(updated)
  }
  const project = ctx.core.getProject(updated.projectId)
  return {
    ok: true,
    session: formatSessionSummary(updated, project?.name)
  }
}

export async function handleSendSessionPrompt(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '向其他会话发送消息')

  const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
  if (!targetId) {
    throw new Error('Missing required parameter: sessionId')
  }
  if (targetId === callingSession.id) {
    throw new Error('禁止向当前调用会话自身发送 Prompt（请直接回复或使用其他目标会话）。')
  }
  const targetSession = ctx.core.getSession(targetId)
  if (!targetSession || isSideChatSession(targetSession)) {
    throw new Error(`Session not found: ${targetId}`)
  }
  if (targetSession.archivedAt !== null) {
    throw new Error(`目标会话已归档，请先恢复后再发送消息: ${targetId}`)
  }

  const promptText = extractPromptText(args.prompt)
  if (!promptText) {
    throw new Error('Missing required parameter: prompt (must be non-empty).')
  }
  if (promptText.length > MAX_PROMPT_CHARS) {
    throw new Error(`Prompt exceeds maximum length (${MAX_PROMPT_CHARS} characters).`)
  }

  const steer = args.steer === true
  if (args.steer !== undefined && typeof args.steer !== 'boolean') {
    throw new Error('Invalid steer parameter: expected a boolean.')
  }

  const security = ctx.core.getTurnSecurityContext(callingSessionId)
  const targetProject = ctx.core.getProject(targetSession.projectId)

  if (ctx.core.hasActiveTurn(targetSession.id)) {
    if (!steer) {
      throw new Error(
        `目标会话「${targetSession.title}」正在运行中；请通过 get_session 等待完成，或传 steer: true 进行运行中补充。`
      )
    }
    if (!ctx.core.steerSession) {
      throw new Error('Steer is not available on this host.')
    }
    const activeTurnPolicy = ctx.core.getActiveTurnPolicyContext?.(targetSession.id)
    assertCanSteerTargetMode(callingSession.mode, targetSession.mode, security, activeTurnPolicy)
    ctx.enforceDispatchRateLimit(callingSessionId)
    const steerResult = await ctx.core.steerSession({
      sessionId: targetSession.id,
      text: promptText
    })
    if (!steerResult.accepted) {
      throw new Error(
        `Steer 失败（${steerResult.reason ?? 'rejected'}）：${steerResult.errorMessage ?? '目标会话暂不支持运行中补充。'}`
      )
    }
    return {
      ok: true,
      action: 'steered',
      session: formatSessionSummary(targetSession, targetProject?.name),
      steerResult
    }
  }

  const parsedMode = normalizeNullableUnifiedMode(args.mode) ?? undefined
  if (args.mode !== undefined && args.mode !== null && args.mode !== '' && !parsedMode) {
    throw new Error(`Unsupported mode: ${String(args.mode)}`)
  }
  const clamped = clampTargetSessionMode({
    callingMode: callingSession.mode,
    targetMode: targetSession.mode,
    security,
    requestedMode: parsedMode
  })
  const effectiveMode = clamped.mode
  const resolvedModel =
    typeof args.model === 'string' && args.model.trim()
      ? resolveTierAliasModel(
          args.model,
          targetSession.engine,
          ctx.core.getCachedEngineModels(targetSession.engine)
        )
      : targetSession.model

  ctx.enforceDispatchRateLimit(callingSessionId)
  await ctx.core.startPromptAsync(
    {
      sessionId: targetSession.id,
      text: promptText,
      mode: effectiveMode,
      model: resolvedModel ?? targetSession.model
    },
    ctx.buildPromptSecurityOpts(security)
  )
  const refreshed = ctx.core.getSession(targetSession.id) ?? targetSession
  return {
    ok: true,
    action: 'started',
    session: formatSessionSummary(refreshed, targetProject?.name),
    promptSubmitted: true,
    ...(clamped.warning ? { warning: clamped.warning } : {})
  }
}

export async function handleForkSession(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const callingSession = ctx.requireMutableCaller(callingSessionId, '分叉会话')
  if (!ctx.core.forkSessionFromMessage) {
    throw new Error('Session forking is not available on this host.')
  }

  const sourceId =
    typeof args.sourceSessionId === 'string' && args.sourceSessionId.trim()
      ? args.sourceSessionId.trim()
      : callingSession.id
  const sourceSession = ctx.core.getSession(sourceId)
  if (!sourceSession || isSideChatSession(sourceSession)) {
    throw new Error(`Session not found: ${sourceId}`)
  }
  const targetProject = ctx.core.getProject(sourceSession.projectId)
  if (!targetProject) {
    throw new Error(`Project not found: ${sourceSession.projectId}`)
  }

  // Fail fast on rate limits before reading/parsing full session message history from disk
  ctx.assertDispatchRateLimit(callingSessionId)

  let targetEngine: EngineId | undefined
  if (args.targetEngine !== undefined && args.targetEngine !== null && args.targetEngine !== '') {
    if (args.targetEngine !== 'agy' && args.targetEngine !== 'codex' && args.targetEngine !== 'workbuddy') {
      throw new Error(
        `Unsupported targetEngine: ${String(args.targetEngine)} (expected "agy", "codex", or "workbuddy")`
      )
    }
    targetEngine = args.targetEngine
  }

  const title =
    typeof args.title === 'string'
      ? args.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_TITLE_CHARS) || undefined
      : undefined
  const promptText = extractPromptText(args.prompt)
  if (promptText && promptText.length > MAX_PROMPT_CHARS) {
    throw new Error(`Prompt exceeds maximum length (${MAX_PROMPT_CHARS} characters).`)
  }

  const worktree = parseCreateSessionWorktreeArg(args.worktree)
  if (worktree && targetProject.vcsType !== 'git') {
    throw new Error(
      `当前项目「${targetProject.name}」的 VCS 类型为「${targetProject.vcsType}」，仅 Git 仓库支持 Worktree（WORKTREE_UNSUPPORTED_VCS）。`
    )
  }

  const security = ctx.core.getTurnSecurityContext(callingSessionId)
  const effectiveUsesWorktree = Boolean(worktree || sourceSession.worktreePath?.trim())
  if (
    effectiveUsesWorktree &&
    security.isRemoteTriggered &&
    security.allowRemoteWorktree !== true
  ) {
    throw new Error(
      '主机远端策略未开启「允许远端托管 Worktree」，禁止通过宿主 MCP 创建、绑定或继承 Worktree。'
    )
  }

  const parsedMode = normalizeNullableUnifiedMode(args.mode) ?? undefined
  if (args.mode !== undefined && args.mode !== null && args.mode !== '' && !parsedMode) {
    throw new Error(`Unsupported mode: ${String(args.mode)}`)
  }
  const clamped = clampPrivilegeMode({
    callingMode: callingSession.mode,
    security,
    requestedMode: parsedMode,
    fallbackMode: sourceSession.mode
  })
  const effectiveMode = clamped.mode ?? sourceSession.mode

  let upToMessageId =
    typeof args.upToMessageId === 'string' && args.upToMessageId.trim()
      ? args.upToMessageId.trim()
      : undefined
  if (!upToMessageId) {
    const messages = ctx.core.readSessionMessages
      ? await ctx.core.readSessionMessages(sourceSession.id)
      : []
    const last = messages[messages.length - 1]
    if (!last) {
      throw new Error(
        `源会话「${sourceSession.title}」尚无对话消息可分叉，请先产生消息或使用 create_session。`
      )
    }
    upToMessageId = last.id
  }

  ctx.enforceDispatchRateLimit(callingSessionId)

  const result = await ctx.core.forkSessionFromMessage({
    sourceSessionId: sourceSession.id,
    upToMessageId,
    ...(title !== undefined ? { title } : {}),
    ...(targetEngine !== undefined ? { targetEngine } : {}),
    mode: effectiveMode,
    ...(worktree !== undefined ? { worktree } : {})
  })

  let forked = result.newSession
  let orchestrationWarning: string | undefined
  try {
    ctx.core.recordOrchestrationDispatch?.(forked.id, {
      dispatchedBySessionId: callingSessionId,
      dispatchKind: 'mcp-fork',
      dispatchedAt: ctx.now()
    })
  } catch (err) {
    orchestrationWarning = `编排溯源元数据写入失败（分叉会话已创建）：${err instanceof Error ? err.message : String(err)}`
  }
  ctx.core.notifySessionWorkspaceMeta(forked)

  let promptSubmitted = false
  let promptError: string | undefined
  if (promptText) {
    try {
      await ctx.core.startPromptAsync(
        {
          sessionId: forked.id,
          text: promptText,
          mode: forked.mode,
          model: forked.model
        },
        ctx.buildPromptSecurityOpts(security)
      )
      promptSubmitted = true
      forked = ctx.core.getSession(forked.id) ?? forked
    } catch (err) {
      promptError = err instanceof Error ? err.message : String(err)
    }
  }

  const warnings = [clamped.warning, orchestrationWarning].filter((w): w is string => Boolean(w))
  return {
    ok: true,
    session: formatSessionSummary(forked, targetProject.name),
    sourceSessionId: result.sourceSessionId,
    upToMessageId: result.upToMessageId,
    copiedMessageCount: result.copiedMessageCount,
    forkMode: result.forkMode ?? 'handoff',
    handoff: result.handoff,
    promptSubmitted,
    ...(promptError ? { promptError } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join('；') } : {})
  }
}

export function handleListSessions(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): unknown {
  const callingSession = ctx.requireCallingSession(callingSessionId)
  const ws = ctx.core.getWorkspace()
  const projectMap = new Map(ws.projects.map((p) => [p.id, p]))
  const allProjects = args.allProjects === true
  const filterProjectId =
    typeof args.projectId === 'string' && args.projectId.trim()
      ? args.projectId.trim()
      : allProjects
        ? null
        : callingSession.projectId
  const includeArchived = args.includeArchived === true
  const requiredTags = sanitizeTags(args.tags) ?? []
  const rawLimit =
    typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20
  const limit = Math.max(1, Math.min(100, rawLimit))

  const filtered = ws.sessions
    .filter((s) => !isSideChatSession(s))
    .filter((s) => (filterProjectId ? s.projectId === filterProjectId : true))
    .filter((s) => (includeArchived ? true : s.archivedAt === null))
    .filter((s) => requiredTags.every((tag) => s.tags.includes(tag)))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)

  const sessionGroups = ws.sessionGroups
    .filter((g) => (filterProjectId ? g.projectId === filterProjectId : true))
    .filter((g) => (includeArchived ? true : g.archivedAt === null))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
    .map(formatSessionGroupSummary)

  return {
    ok: true,
    currentSessionId: callingSession.id,
    currentProjectId: callingSession.projectId,
    total: filtered.length,
    sessionGroups,
    sessions: filtered
      .slice(0, limit)
      .map((s) => formatSessionSummary(s, projectMap.get(s.projectId)?.name))
  }
}

export function handleGetSession(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): unknown {
  const targetId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : callingSessionId
  const session = ctx.core.getSession(targetId)
  if (!session || isSideChatSession(session)) {
    throw new Error(`Session not found: ${targetId}`)
  }
  const project = ctx.core.getProject(session.projectId)
  const runtime = ctx.core.getSessionRuntime(session.id)
  const stats = ctx.core.getSessionMessageStats(session.id)
  return {
    ok: true,
    session: formatSessionSummary(session, project?.name),
    runtime: {
      status: session.status,
      hasActiveTurn: ctx.core.hasActiveTurn(session.id),
      pendingApprovalCount: runtime.pendingApprovals.length,
      recoverableError: runtime.recoverableError?.message ?? null
    },
    messages: stats
  }
}

export async function handleGetSessionMessages(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const targetId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : callingSessionId
  const session = ctx.core.getSession(targetId)
  if (!session || isSideChatSession(session)) {
    throw new Error(`Session not found: ${targetId}`)
  }
  const project = ctx.core.getProject(session.projectId)
  const rawMessages = ctx.core.readSessionMessages
    ? await ctx.core.readSessionMessages(session.id)
    : []
  const result = querySessionMessagesForMcp(rawMessages, {
    offset: typeof args.offset === 'number' ? args.offset : undefined,
    limit: typeof args.limit === 'number' ? args.limit : undefined,
    query: typeof args.query === 'string' ? args.query : undefined,
    includeToolSummaries: args.includeToolSummaries === true,
    maxCharsPerMessage:
      typeof args.maxCharsPerMessage === 'number' ? args.maxCharsPerMessage : undefined
  })
  return {
    ok: true,
    session: formatSessionSummary(session, project?.name),
    hasActiveTurn: ctx.core.hasActiveTurn(session.id),
    ...result
  }
}

export async function handleSearchSessions(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  ctx.requireCallingSession(callingSessionId)
  if (!ctx.core.searchSessionMessages) {
    throw new Error('Cross-session full-text search is not available on this host.')
  }

  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) {
    throw new Error('Missing required parameter: query (must be non-empty).')
  }
  if (query.length > 500) {
    throw new Error('Search query exceeds maximum length (500 characters).')
  }

  let projectId: string | null = null
  if (args.projectId !== undefined && args.projectId !== null && args.projectId !== '') {
    if (typeof args.projectId !== 'string' || !args.projectId.trim()) {
      throw new Error('Invalid projectId parameter.')
    }
    const trimmedId = args.projectId.trim()
    if (!ctx.core.getProject(trimmedId)) {
      throw new Error(`Project not found: ${trimmedId}`)
    }
    projectId = trimmedId
  }

  let engine: EngineId | null = null
  if (args.engine !== undefined && args.engine !== null && args.engine !== '') {
    if (args.engine !== 'agy' && args.engine !== 'codex' && args.engine !== 'workbuddy') {
      throw new Error(
        `Unsupported engine: ${String(args.engine)} (expected "agy", "codex", or "workbuddy")`
      )
    }
    engine = args.engine
  }

  const includeArchived = args.includeArchived === true
  const rawLimit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.floor(args.limit)
      : DEFAULT_SEARCH_LIMIT
  const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, rawLimit))

  const res = await ctx.core.searchSessionMessages({
    query,
    projectId,
    engine,
    includeArchived,
    includeSideChats: false,
    limit
  })

  return {
    ok: true,
    query: res.query,
    searchEngine: res.searchEngine ?? 'memory-fallback',
    totalMatches: res.totalMatches,
    truncated: res.truncated,
    scannedSessions: res.scannedSessions,
    hits: res.hits.map((h) => ({
      sessionId: h.sessionId,
      projectId: h.projectId,
      projectName: h.projectName,
      sessionTitle: h.sessionTitle,
      engine: h.engine,
      archived: h.archived,
      messageIndex: h.messageIndex,
      messageId: h.messageId,
      role: h.role,
      timestamp: h.timestamp,
      snippet: h.snippet,
      matchedField: h.matchedField
    }))
  }
}
