import type { EngineId, ModelOption } from '@shared/events'
import type { EngineQuotaSnapshot, FileDiffSummary, HandoffFileMeta } from '@shared/types'
import { normalizeWorktreePathKey } from '../../vcs/GitWorktreeService'
import { formatSessionSummary, isSideChatSession } from '../hostMcpHelpers'
import { MAX_HANDOFF_CONTENT_CHARS } from '../hostMcpTypes'
import type { HostMcpHandlerContext } from './mcpHandlerContext'

export async function handleListWorktrees(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const callingSession = ctx.requireCallingSession(callingSessionId)
  const targetProjectId =
    typeof args.projectId === 'string' && args.projectId.trim()
      ? args.projectId.trim()
      : callingSession.projectId
  const targetProject = ctx.core.getProject(targetProjectId)
  if (!targetProject) {
    throw new Error(`Project not found: ${targetProjectId}`)
  }
  if (args.includeStatus !== undefined && typeof args.includeStatus !== 'boolean') {
    throw new Error('Invalid includeStatus parameter: expected a boolean.')
  }
  if (!ctx.core.listWorktrees) {
    throw new Error('Worktree listing is not available on this host.')
  }
  const includeStatus = args.includeStatus !== false
  const worktrees = await ctx.core.listWorktrees(targetProject.id, { includeStatus })
  const ws = ctx.core.getWorkspace()
  const mainWorktree = worktrees.find((w) => w.isMain && !w.bare)
  const mainKey = normalizeWorktreePathKey(mainWorktree?.path ?? targetProject.rootPath)
  const boundByKey = new Map<string, string[]>()
  for (const s of ws.sessions) {
    if (s.projectId !== targetProject.id || isSideChatSession(s)) continue
    const key = s.worktreePath?.trim() ? normalizeWorktreePathKey(s.worktreePath) : mainKey
    if (!key) continue
    const list = boundByKey.get(key)
    if (list) list.push(s.id)
    else boundByKey.set(key, [s.id])
  }

  return {
    ok: true,
    projectId: targetProject.id,
    projectName: targetProject.name,
    vcsType: targetProject.vcsType,
    total: worktrees.length,
    linkedCount: worktrees.filter((w) => !w.isMain && !w.bare).length,
    worktrees: worktrees.map((w) => ({
      path: w.path,
      head: w.head,
      branch: w.branch,
      detached: w.detached,
      bare: w.bare,
      isMain: w.isMain,
      locked: w.locked,
      lockReason: w.lockReason,
      prunable: w.prunable,
      prunableReason: w.prunableReason,
      missing: w.missing,
      dirtyCount: w.dirtyCount,
      ahead: w.ahead,
      behind: w.behind,
      baseRef: w.baseRef,
      mergeStatus: w.mergeStatus,
      boundSessionIds: boundByKey.get(normalizeWorktreePathKey(w.path)) ?? []
    }))
  }
}

export async function handleGetSessionReview(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  ctx.requireCallingSession(callingSessionId)
  const targetId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : callingSessionId
  const session = ctx.core.getSession(targetId)
  if (!session || isSideChatSession(session)) {
    throw new Error(`Session not found: ${targetId}`)
  }
  const project = ctx.core.getProject(session.projectId)

  const includeDiffs = args.includeDiffs !== false
  const includeHandoffs = args.includeHandoffs !== false
  const includeLineage = args.includeLineage !== false
  const handoffFileName =
    typeof args.handoffFileName === 'string' && args.handoffFileName.trim()
      ? args.handoffFileName.trim()
      : undefined

  let diffs: FileDiffSummary[] | undefined
  let diffTotals:
    | {
        totalFiles: number
        pendingFiles: number
        totalAddedLines: number
        totalRemovedLines: number
        conflictCount: number
      }
    | undefined
  if (includeDiffs && ctx.core.listSessionDiffs) {
    diffs = await ctx.core.listSessionDiffs(session.id)
    diffTotals = {
      totalFiles: diffs.length,
      pendingFiles: diffs.filter((d) => d.status !== 'accepted' && d.status !== 'reverted').length,
      totalAddedLines: diffs.reduce((acc, d) => acc + d.addedLineCount, 0),
      totalRemovedLines: diffs.reduce((acc, d) => acc + d.removedLineCount, 0),
      conflictCount: diffs.filter((d) => d.externalConflict).length
    }
  }

  let handoffs: HandoffFileMeta[] | undefined
  if (includeHandoffs && ctx.core.listSessionHandoffs) {
    handoffs = ctx.core.listSessionHandoffs(session.id)
  }

  let handoffDocument:
    | { fileName: string; sizeBytes: number; truncated: boolean; content: string }
    | undefined
  if (handoffFileName) {
    if (!ctx.core.readSessionHandoff) {
      throw new Error('Reading session handoffs is not available on this host.')
    }
    const doc = await ctx.core.readSessionHandoff(
      session.id,
      handoffFileName,
      MAX_HANDOFF_CONTENT_CHARS * 4 + 64
    )
    const truncated = doc.bytesTruncated === true || doc.content.length > MAX_HANDOFF_CONTENT_CHARS
    let boundedContent = doc.content
    if (boundedContent.length > MAX_HANDOFF_CONTENT_CHARS) {
      let cut = MAX_HANDOFF_CONTENT_CHARS
      const lastCode = boundedContent.charCodeAt(cut - 1)
      const nextCode = boundedContent.charCodeAt(cut)
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        cut -= 1
      }
      boundedContent = boundedContent.slice(0, cut)
    }
    handoffDocument = {
      fileName: doc.fileName,
      sizeBytes: doc.size,
      truncated,
      content: boundedContent
    }
  }

  let lineage:
    | {
        parent: ReturnType<typeof formatSessionSummary> | null
        children: Array<ReturnType<typeof formatSessionSummary>>
        handoffFileName: string | null
      }
    | undefined
  if (includeLineage && ctx.core.getSessionLineage) {
    const rawLineage = ctx.core.getSessionLineage(session.id)
    const parent =
      rawLineage.parent && !isSideChatSession(rawLineage.parent)
        ? formatSessionSummary(
            rawLineage.parent,
            ctx.core.getProject(rawLineage.parent.projectId)?.name
          )
        : null
    const children = rawLineage.children
      .filter((c) => !isSideChatSession(c))
      .map((c) => formatSessionSummary(c, ctx.core.getProject(c.projectId)?.name))
    lineage = {
      parent,
      children,
      handoffFileName: rawLineage.handoffFileName
    }
  }

  let orchestration:
    | {
        rootSessionId: string
        dispatchedBySessionId: string | null
        dispatchKind: string | null
        totalNodes: number
        runningCount: number
        waitingApprovalCount: number
        totalPendingApprovals: number
        totalChangedFiles: number
        totalConflictFiles: number
        totalTokens: number
      }
    | undefined
  if (includeLineage && ctx.core.getOrchestrationTree) {
    try {
      const tree = await ctx.core.getOrchestrationTree(session.id, { includeDiffs })
      if (tree) {
        const selfNode = tree.nodes.find((n) => n.sessionId === session.id)
        orchestration = {
          rootSessionId: tree.summary.rootSessionId,
          dispatchedBySessionId: selfNode?.parentSessionId ?? null,
          dispatchKind: selfNode?.dispatchKind ?? null,
          totalNodes: tree.summary.totalNodes,
          runningCount: tree.summary.runningCount,
          waitingApprovalCount: tree.summary.waitingApprovalCount,
          totalPendingApprovals: tree.summary.totalPendingApprovals,
          totalChangedFiles: tree.summary.totalChangedFiles,
          totalConflictFiles: tree.summary.totalConflictFiles,
          totalTokens: tree.summary.totalTokens
        }
      }
    } catch {
      // Non-fatal: keep get_session_review resilient if topology aggregation fails
    }
  }

  return {
    ok: true,
    session: formatSessionSummary(session, project?.name),
    ...(diffs !== undefined ? { diffTotals, diffs } : {}),
    ...(handoffs !== undefined ? { handoffs } : {}),
    ...(handoffDocument !== undefined ? { handoffDocument } : {}),
    ...(lineage !== undefined ? { lineage } : {}),
    ...(orchestration !== undefined ? { orchestration } : {})
  }
}

export async function handleGetEngineStatus(
  ctx: HostMcpHandlerContext,
  callingSessionId: string,
  args: Record<string, unknown>
): Promise<unknown> {
  ctx.requireCallingSession(callingSessionId)

  let targetEngines: EngineId[] = ['agy', 'codex', 'workbuddy']
  if (args.engine !== undefined && args.engine !== null && args.engine !== '') {
    if (args.engine !== 'agy' && args.engine !== 'codex' && args.engine !== 'workbuddy') {
      throw new Error(
        `Unsupported engine: ${String(args.engine)} (expected "agy", "codex", or "workbuddy")`
      )
    }
    targetEngines = [args.engine]
  }
  const refreshModels = args.refreshModels === true
  const refreshQuotas = args.refreshQuotas === true

  const targetSessionId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : callingSessionId
  const targetSession = ctx.core.getSession(targetSessionId)
  if (!targetSession || isSideChatSession(targetSession)) {
    throw new Error(`Session not found: ${targetSessionId}`)
  }

  const modelsByEngine = new Map<EngineId, ModelOption[]>()
  for (const eng of targetEngines) {
    if (refreshModels && ctx.core.listEngineModels) {
      modelsByEngine.set(eng, await ctx.core.listEngineModels(eng, { refresh: true }))
    } else {
      modelsByEngine.set(eng, ctx.core.getCachedEngineModels(eng))
    }
  }

  let quotaSnapshots: EngineQuotaSnapshot[] = []
  if (refreshQuotas && ctx.core.refreshEngineQuotas) {
    quotaSnapshots = await ctx.core.refreshEngineQuotas(targetEngines)
  } else if (ctx.core.getCachedEngineQuotas) {
    quotaSnapshots = ctx.core.getCachedEngineQuotas()
  }
  const quotaByEngine = new Map(quotaSnapshots.map((q) => [q.engine, q]))

  const engines = targetEngines.map((eng) => {
    const models = (modelsByEngine.get(eng) ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      ...(m.isDefault ? { isDefault: true } : {}),
      ...(m.thoughtLevels?.length ? { thoughtLevels: m.thoughtLevels } : {}),
      ...(m.defaultThoughtLevel ? { defaultThoughtLevel: m.defaultThoughtLevel } : {}),
      ...(m.serviceTiers?.length ? { serviceTiers: m.serviceTiers } : {})
    }))
    const quota = quotaByEngine.get(eng)
    return {
      engine: eng,
      modelCount: models.length,
      models,
      quota: quota
        ? {
            updatedAt: quota.updatedAt,
            rateLimit: quota.rateLimit
          }
        : {
            updatedAt: null,
            rateLimit: null
          }
    }
  })

  const sessionUsage = ctx.core.getSessionUsageSummary
    ? ctx.core.getSessionUsageSummary(targetSession.id)
    : null

  return {
    ok: true,
    engines,
    sessionId: targetSession.id,
    sessionUsage
  }
}
