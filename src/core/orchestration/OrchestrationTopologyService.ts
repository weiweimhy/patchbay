import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type {
  AbortOrchestrationSubtreeResult,
  FileDiffSummary,
  InFlightUsageItem,
  ListOrchestrationTreesOptions,
  OrchestrationApprovalItem,
  OrchestrationDiffItem,
  OrchestrationDispatchKind,
  OrchestrationTopologyNode,
  OrchestrationTreeSnapshot,
  OrchestrationTreeSummary,
  Project,
  Session,
  SessionOrchestrationMeta,
  SessionRuntimeState,
  SessionUsageSummary,
  WorktreeInfo
} from '@shared/types'
import type { SessionMetaFile } from '../services/SessionMessageStore'
import { normalizeWorktreePathKey } from '../vcs/GitWorktreeService'

export const ORCHESTRATION_MAX_DEPTH = 12
export const ORCHESTRATION_MAX_NODES = 64
export const ORCHESTRATION_MAX_DIFFS_PER_NODE = 60
export const ORCHESTRATION_MAX_TOTAL_DIFFS = 300
export const DEFAULT_ORCHESTRATION_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000

export interface OrchestrationTopologyServiceDeps {
  repo: {
    listProjects(): Project[]
    listSessions(): Session[]
    getSession(id: string): Session | null
    getProject(id: string): Project | null
    getSessionUsageSummary(sessionId: string): SessionUsageSummary
  }
  messageStore: {
    readMeta(sessionId: string): SessionMetaFile | null
    writeMeta(
      session: Session,
      opts?: {
        dispatchedBySessionId?: string | null
        dispatchKind?: OrchestrationDispatchKind | null
        orchestrationRootId?: string | null
        runbookRunId?: string | null
        runbookStepId?: string | null
        dispatchedAt?: number | null
      }
    ): void
  }
  getSessionRuntime(sessionId: string): SessionRuntimeState
  listActiveTurnUsageSnapshots(): InFlightUsageItem[]
  listSessionDiffs(sessionId: string): FileDiffSummary[] | Promise<FileDiffSummary[]>
  listWorktrees(
    projectId: string,
    options?: { includeStatus?: boolean }
  ): Promise<WorktreeInfo[]>
  hasActiveTurn(sessionId: string): boolean
  abortTurn(sessionId: string): Promise<void>
  onSubtreeAborted?: (visitedSessionIds: readonly string[]) => void
  now?: () => number
}

export interface OrchestrationTopologyFilterOptions {
  excludeDiffRelPath?: (relPath: string) => boolean
  /** Set false when caller does not need per-node file diffs (e.g. MCP `includeDiffs: false`). */
  includeDiffs?: boolean
}

interface SessionGraph {
  sessionsById: Map<string, Session>
  projectsById: Map<string, Project>
  metaById: Map<string, SessionMetaFile | null>
  parentById: Map<string, string | null>
  childrenById: Map<string, string[]>
}

function isSideChat(session: Pick<Session, 'tags'>): boolean {
  return Array.isArray(session.tags) && session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
}

function compareChildOrder(
  aId: string,
  bId: string,
  sessionsById: Map<string, Session>,
  metaById: Map<string, SessionMetaFile | null>
): number {
  const aMeta = metaById.get(aId)
  const bMeta = metaById.get(bId)
  const aSession = sessionsById.get(aId)
  const bSession = sessionsById.get(bId)
  const aTs = aMeta?.dispatchedAt ?? aSession?.createdAt ?? 0
  const bTs = bMeta?.dispatchedAt ?? bSession?.createdAt ?? 0
  if (aTs !== bTs) return aTs - bTs
  return aId.localeCompare(bId)
}

function inferDispatchKind(
  session: Session,
  meta: SessionMetaFile | null,
  parentSession: Session | null
): OrchestrationDispatchKind | null {
  if (meta?.dispatchKind) return meta.dispatchKind
  if (meta?.runbookRunId) return 'runbook'
  if (parentSession) {
    if (parentSession.engine !== session.engine && session.handoffPath) {
      return 'switch-engine'
    }
    return 'manual-fork'
  }
  return null
}

/**
 * Pure Node.js read/control aggregation service for multi-session orchestration
 * topology, cross-session diff review, pending approvals, token rollups, and
 * safe cascading subtree stop (zero SQLite schema migrations, zero Electron deps).
 */
export class OrchestrationTopologyService {
  private readonly nowFn: () => number

  constructor(private readonly deps: OrchestrationTopologyServiceDeps) {
    this.nowFn = deps.now ?? (() => Date.now())
  }

  /**
   * Records zero-migration orchestration dispatch metadata in private
   * `sessions/<id>/meta.json`, resolving the stable orchestration root with
   * cycle and depth guards.
   */
  recordDispatch(targetSessionId: string, meta: SessionOrchestrationMeta): void {
    const targetSession = this.deps.repo.getSession(targetSessionId)
    if (!targetSession || isSideChat(targetSession)) return

    const rawDispatchedBy =
      typeof meta.dispatchedBySessionId === 'string' && meta.dispatchedBySessionId.trim()
        ? meta.dispatchedBySessionId.trim()
        : null
    const dispatchedBySessionId =
      rawDispatchedBy && rawDispatchedBy !== targetSession.id ? rawDispatchedBy : null

    let orchestrationRootId =
      typeof meta.orchestrationRootId === 'string' && meta.orchestrationRootId.trim()
        ? meta.orchestrationRootId.trim()
        : null

    if (!orchestrationRootId && dispatchedBySessionId) {
      orchestrationRootId = this.resolveRootForDispatch(targetSession.id, dispatchedBySessionId)
    }

    this.deps.messageStore.writeMeta(targetSession, {
      ...(dispatchedBySessionId !== null ? { dispatchedBySessionId } : {}),
      ...(meta.dispatchKind !== undefined ? { dispatchKind: meta.dispatchKind } : {}),
      ...(orchestrationRootId !== null ? { orchestrationRootId } : {}),
      ...(meta.runbookRunId !== undefined ? { runbookRunId: meta.runbookRunId } : {}),
      ...(meta.runbookStepId !== undefined ? { runbookStepId: meta.runbookStepId } : {}),
      dispatchedAt: meta.dispatchedAt ?? this.nowFn()
    })
  }

  private resolveRootForDispatch(targetSessionId: string, parentSessionId: string): string {
    const visited = new Set<string>([targetSessionId])
    let cursor: string = parentSessionId
    let depth = 0
    while (depth < ORCHESTRATION_MAX_DEPTH) {
      if (visited.has(cursor)) {
        return cursor
      }
      visited.add(cursor)
      const curSession = this.deps.repo.getSession(cursor)
      if (!curSession || isSideChat(curSession)) break
      const curMeta = this.deps.messageStore.readMeta(cursor)
      const nextParent = this.pickLiveParentId(curSession, curMeta)
      if (!nextParent || visited.has(nextParent)) {
        return cursor
      }
      cursor = nextParent
      depth += 1
    }
    return cursor
  }

  private pickLiveParentId(
    session: Session,
    meta: SessionMetaFile | null,
    sessionsById?: Map<string, Session>
  ): string | null {
    const hasSession = (id: string): boolean => {
      if (id === session.id) return false
      if (sessionsById) return sessionsById.has(id)
      const s = this.deps.repo.getSession(id)
      return Boolean(s && !isSideChat(s))
    }

    const candidates = [
      meta?.dispatchedBySessionId,
      session.parentSessionId,
      meta?.orchestrationRootId
    ]
    for (const raw of candidates) {
      if (typeof raw !== 'string') continue
      const candidate = raw.trim()
      if (!candidate || candidate === session.id) continue
      if (hasSession(candidate)) return candidate
    }
    return null
  }

  private buildGraph(): SessionGraph {
    const projects = this.deps.repo.listProjects()
    const sessions = this.deps.repo.listSessions().filter((s) => !isSideChat(s))
    const projectsById = new Map<string, Project>(projects.map((p) => [p.id, p]))
    const sessionsById = new Map<string, Session>(sessions.map((s) => [s.id, s]))
    const metaById = new Map<string, SessionMetaFile | null>()
    const parentById = new Map<string, string | null>()
    const childrenById = new Map<string, string[]>()

    for (const s of sessions) {
      metaById.set(s.id, this.deps.messageStore.readMeta(s.id))
      childrenById.set(s.id, [])
    }

    for (const s of sessions) {
      const parentId = this.pickLiveParentId(s, metaById.get(s.id) ?? null, sessionsById)
      parentById.set(s.id, parentId)
      if (parentId) {
        const list = childrenById.get(parentId)
        if (list) list.push(s.id)
      }
    }

    for (const [, children] of childrenById) {
      children.sort((a, b) => compareChildOrder(a, b, sessionsById, metaById))
    }

    return { sessionsById, projectsById, metaById, parentById, childrenById }
  }

  private resolveRootFromGraph(
    graph: SessionGraph,
    startSessionId: string
  ): { rootSessionId: string; cycleDetected: boolean } {
    const visited = new Set<string>()
    const pathOrder: string[] = []
    let cur: string | null = startSessionId
    let steps = 0

    while (cur && steps <= ORCHESTRATION_MAX_NODES) {
      if (visited.has(cur)) {
        // Cycle in parent pointers (e.g. hand-edited meta.json): pick deterministic cycle root
        const cycleStartIdx = pathOrder.indexOf(cur)
        const cycleIds = cycleStartIdx >= 0 ? pathOrder.slice(cycleStartIdx) : pathOrder
        const deterministicRoot = [...cycleIds].sort((a, b) => {
          const sa = graph.sessionsById.get(a)
          const sb = graph.sessionsById.get(b)
          const diff = (sa?.createdAt ?? 0) - (sb?.createdAt ?? 0)
          return diff !== 0 ? diff : a.localeCompare(b)
        })[0]
        return { rootSessionId: deterministicRoot ?? cur, cycleDetected: true }
      }
      visited.add(cur)
      pathOrder.push(cur)
      const parent: string | null = graph.parentById.get(cur) ?? null
      if (!parent) {
        return { rootSessionId: cur, cycleDetected: false }
      }
      cur = parent
      steps += 1
    }
    return { rootSessionId: pathOrder[pathOrder.length - 1] ?? startSessionId, cycleDetected: true }
  }

  /**
   * Complete cycle-safe control traversal without display depth/node truncation.
   * Used for cascading subtree aborts and accurate active-work accounting even on
   * deep (>12) or wide (>64) orchestration trees.
   */
  private collectFullSubtreeIds(
    graph: SessionGraph,
    rootSessionId: string
  ): {
    sessionIds: string[]
    depthById: Map<string, number>
    cycleDetected: boolean
  } {
    const visited = new Set<string>([rootSessionId])
    const sessionIds: string[] = []
    const depthById = new Map<string, number>([[rootSessionId, 0]])
    let cycleDetected = false
    const queue: Array<{ sessionId: string; depth: number }> = [
      { sessionId: rootSessionId, depth: 0 }
    ]
    while (queue.length > 0) {
      const current = queue.shift()!
      sessionIds.push(current.sessionId)
      const children = graph.childrenById.get(current.sessionId) ?? []
      for (const childId of children) {
        if (visited.has(childId)) {
          cycleDetected = true
          continue
        }
        visited.add(childId)
        depthById.set(childId, current.depth + 1)
        queue.push({ sessionId: childId, depth: current.depth + 1 })
      }
    }
    return { sessionIds, depthById, cycleDetected }
  }

  private collectSubtreeOrder(
    graph: SessionGraph,
    rootSessionId: string,
    focusSessionId?: string
  ): {
    ordered: Array<{ sessionId: string; depth: number }>
    truncated: boolean
    cycleDetected: boolean
    fullSessionIds: string[]
  } {
    const full = this.collectFullSubtreeIds(graph, rootSessionId)
    const visited = new Set<string>([rootSessionId])
    const ordered: Array<{ sessionId: string; depth: number }> = []
    let truncated = false
    let cycleDetected = full.cycleDetected

    const queue: Array<{ sessionId: string; depth: number }> = [
      { sessionId: rootSessionId, depth: 0 }
    ]

    while (queue.length > 0) {
      const current = queue.shift()!
      ordered.push(current)

      const children = graph.childrenById.get(current.sessionId) ?? []
      for (const childId of children) {
        if (visited.has(childId)) {
          cycleDetected = true
          continue
        }
        if (current.depth + 1 > ORCHESTRATION_MAX_DEPTH) {
          truncated = true
          continue
        }
        if (ordered.length + queue.length >= ORCHESTRATION_MAX_NODES) {
          truncated = true
          continue
        }
        visited.add(childId)
        queue.push({ sessionId: childId, depth: current.depth + 1 })
      }
    }

    // Preserve focusSessionId in truncated display snapshots so the active session is never hidden.
    if (
      truncated &&
      focusSessionId &&
      !visited.has(focusSessionId) &&
      full.depthById.has(focusSessionId)
    ) {
      const focusDepth = full.depthById.get(focusSessionId) ?? 1
      if (ordered.length >= ORCHESTRATION_MAX_NODES && ordered.length > 1) {
        ordered.pop()
      }
      ordered.push({ sessionId: focusSessionId, depth: focusDepth })
    }

    return { ordered, truncated, cycleDetected, fullSessionIds: full.sessionIds }
  }

  async getOrchestrationTree(
    sessionId: string,
    filterOpts?: OrchestrationTopologyFilterOptions
  ): Promise<OrchestrationTreeSnapshot | null> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return null
    const graph = this.buildGraph()
    const focusId = sessionId.trim()
    if (!graph.sessionsById.has(focusId)) return null

    const rootInfo = this.resolveRootFromGraph(graph, focusId)
    return this.buildTreeSnapshotFromRoot(
      graph,
      rootInfo.rootSessionId,
      focusId,
      rootInfo.cycleDetected,
      undefined,
      undefined,
      filterOpts
    )
  }

  async listActiveOrchestrationTrees(
    options?: ListOrchestrationTreesOptions,
    filterOpts?: OrchestrationTopologyFilterOptions
  ): Promise<OrchestrationTreeSummary[]> {
    const graph = this.buildGraph()
    const includeArchived = options?.includeArchived === true
    const includeSingleRunbook = options?.includeSingleRunbook !== false
    const filterProjectId =
      typeof options?.projectId === 'string' && options.projectId.trim()
        ? options.projectId.trim()
        : null
    const recentWindowMs =
      typeof options?.recentWindowMs === 'number' &&
      Number.isFinite(options.recentWindowMs) &&
      options.recentWindowMs >= 0
        ? options.recentWindowMs
        : DEFAULT_ORCHESTRATION_RECENT_WINDOW_MS
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(50, Math.floor(options.limit)))
        : 20

    const rootCandidates = new Map<string, boolean>()
    for (const sid of graph.sessionsById.keys()) {
      const resolved = this.resolveRootFromGraph(graph, sid)
      const prevCycle = rootCandidates.get(resolved.rootSessionId) ?? false
      rootCandidates.set(resolved.rootSessionId, prevCycle || resolved.cycleDetected)
    }

    const now = this.nowFn()
    const cutoff = now - recentWindowMs
    const runtimeCache = new Map<string, SessionRuntimeState>()
    const readRuntimeCached = (sid: string): SessionRuntimeState => {
      const cached = runtimeCache.get(sid)
      if (cached) return cached
      const rt = this.deps.getSessionRuntime(sid)
      runtimeCache.set(sid, rt)
      return rt
    }

    interface TreeCandidate {
      rootId: string
      sessionIds: string[]
      cycleDetected: boolean
      waitingApprovalCount: number
      hasActiveWork: boolean
      errorCount: number
      updatedAt: number
    }

    const candidates: TreeCandidate[] = []

    for (const [rootId, rootCycle] of rootCandidates) {
      const full = this.collectFullSubtreeIds(graph, rootId)
      const rootMeta = graph.metaById.get(rootId) ?? null
      const hasRunbookTag =
        Boolean(rootMeta?.runbookRunId) ||
        full.sessionIds.some((sid) => Boolean(graph.metaById.get(sid)?.runbookRunId))

      if (full.sessionIds.length < 2 && !(includeSingleRunbook && hasRunbookTag)) {
        continue
      }

      if (filterProjectId) {
        const matchesProject = full.sessionIds.some(
          (sid) => graph.sessionsById.get(sid)?.projectId === filterProjectId
        )
        if (!matchesProject) continue
      }

      // Lightweight in-memory scoring BEFORE expensive per-node listSessionDiffs / listWorktrees I/O,
      // enabling pre-sorting and enforcing `limit` prior to heavy async aggregation.
      let waitingApprovalCount = 0
      let runningCount = 0
      let errorCount = 0
      let allArchived = true
      let updatedAt = 0
      for (const sid of full.sessionIds) {
        const sess = graph.sessionsById.get(sid)
        if (!sess) continue
        if (sess.archivedAt === null) allArchived = false
        if (sess.lastActiveAt > updatedAt) updatedAt = sess.lastActiveAt
        const rt = readRuntimeCached(sess.id)
        if (rt.pendingApprovals.length > 0 || sess.status === 'waiting-approval') {
          waitingApprovalCount += 1
        } else if (rt.hasActiveTurn === true || sess.status === 'running') {
          runningCount += 1
        } else if (sess.status === 'error') {
          errorCount += 1
        }
      }
      const hasActiveWork = runningCount > 0 || waitingApprovalCount > 0
      if (!includeArchived && allArchived && !hasActiveWork) {
        continue
      }
      if (!hasActiveWork && updatedAt < cutoff) {
        continue
      }

      candidates.push({
        rootId,
        sessionIds: full.sessionIds,
        cycleDetected: rootCycle || full.cycleDetected,
        waitingApprovalCount,
        hasActiveWork,
        errorCount,
        updatedAt
      })
    }

    candidates.sort((a, b) => {
      const aApproval = a.waitingApprovalCount > 0 ? 1 : 0
      const bApproval = b.waitingApprovalCount > 0 ? 1 : 0
      if (aApproval !== bApproval) return bApproval - aApproval
      const aActive = a.hasActiveWork ? 1 : 0
      const bActive = b.hasActiveWork ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      const aError = a.errorCount > 0 ? 1 : 0
      const bError = b.errorCount > 0 ? 1 : 0
      if (aError !== bError) return bError - aError
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
      return a.rootId.localeCompare(b.rootId)
    })

    const topCandidates = candidates.slice(0, limit)
    if (topCandidates.length === 0) return []

    // Synchronously snapshot in-flight + settled usage together for ALL top candidates BEFORE any
    // async worktree/diff awaits so a turn settling during tree #1 cannot double-count in tree #2.
    const inFlightBySession = this.indexInFlightUsage()
    const settledUsageCache = new Map<string, SessionUsageSummary>()
    for (const candidate of topCandidates) {
      for (const sid of candidate.sessionIds) {
        if (!settledUsageCache.has(sid)) {
          settledUsageCache.set(sid, this.deps.repo.getSessionUsageSummary(sid))
        }
      }
    }
    const worktreesByProject = new Map<string, Map<string, WorktreeInfo>>()
    const summaries: OrchestrationTreeSummary[] = []

    for (const candidate of topCandidates) {
      const snapshot = await this.buildTreeSnapshotFromRoot(
        graph,
        candidate.rootId,
        candidate.rootId,
        candidate.cycleDetected,
        inFlightBySession,
        worktreesByProject,
        filterOpts,
        runtimeCache,
        settledUsageCache
      )
      if (!snapshot) continue
      summaries.push(snapshot.summary)
    }

    return summaries
  }

  async abortOrchestrationSubtree(
    rootSessionId: string
  ): Promise<AbortOrchestrationSubtreeResult> {
    if (typeof rootSessionId !== 'string' || !rootSessionId.trim()) {
      throw new Error('Missing required parameter: rootSessionId')
    }
    const trimmedRootId = rootSessionId.trim()
    const graph = this.buildGraph()
    if (!graph.sessionsById.has(trimmedRootId)) {
      throw new Error(`Session not found: ${trimmedRootId}`)
    }

    // Control traversal MUST NOT inherit display depth/node truncation caps.
    const { sessionIds: visitedSessionIds } = this.collectFullSubtreeIds(graph, trimmedRootId)
    // Notify active Runbook orchestrator before aborting turns so aborted steps
    // never silently advance to the next Runbook step and running checks stop too.
    try {
      this.deps.onSubtreeAborted?.(visitedSessionIds)
    } catch {
      // Non-fatal: still proceed with aborting active turns in this subtree
    }
    const abortedSessionIds: string[] = []
    const skippedSessionIds: string[] = []
    const failed: Array<{ sessionId: string; error: string }> = []

    for (const sid of visitedSessionIds) {
      if (!this.deps.hasActiveTurn(sid)) {
        skippedSessionIds.push(sid)
        continue
      }
      try {
        await this.deps.abortTurn(sid)
        abortedSessionIds.push(sid)
      } catch (err) {
        failed.push({
          sessionId: sid,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }

    return {
      rootSessionId: trimmedRootId,
      visitedSessionIds,
      abortedSessionIds,
      skippedSessionIds,
      failed
    }
  }

  private indexInFlightUsage(): Map<string, InFlightUsageItem> {
    const map = new Map<string, InFlightUsageItem>()
    try {
      for (const item of this.deps.listActiveTurnUsageSnapshots()) {
        map.set(item.sessionId, item)
      }
    } catch {
      // Ignore in-flight usage errors during topology build
    }
    return map
  }

  private async loadWorktreeMapForProject(
    project: Project | undefined,
    cache: Map<string, Map<string, WorktreeInfo>>
  ): Promise<Map<string, WorktreeInfo>> {
    if (!project || project.vcsType !== 'git') return new Map()
    const cached = cache.get(project.id)
    if (cached) return cached
    const byKey = new Map<string, WorktreeInfo>()
    try {
      const list = await this.deps.listWorktrees(project.id, { includeStatus: true })
      for (const wt of list) {
        const key = normalizeWorktreePathKey(wt.path)
        if (key) byKey.set(key, wt)
      }
    } catch {
      // Non-fatal: worktree status unavailable for this project
    }
    cache.set(project.id, byKey)
    return byKey
  }

  private async buildTreeSnapshotFromRoot(
    graph: SessionGraph,
    rootSessionId: string,
    focusSessionId: string,
    rootCycleDetected: boolean,
    sharedInFlight?: Map<string, InFlightUsageItem>,
    sharedWorktreeCache?: Map<string, Map<string, WorktreeInfo>>,
    filterOpts?: OrchestrationTopologyFilterOptions,
    sharedRuntimeCache?: Map<string, SessionRuntimeState>,
    sharedSettledUsageCache?: Map<string, SessionUsageSummary>
  ): Promise<OrchestrationTreeSnapshot | null> {
    const rootSession = graph.sessionsById.get(rootSessionId)
    if (!rootSession) return null

    const { ordered, truncated, cycleDetected, fullSessionIds } = this.collectSubtreeOrder(
      graph,
      rootSessionId,
      focusSessionId
    )
    const includedSet = new Set(ordered.map((item) => item.sessionId))
    const includeDiffs = filterOpts?.includeDiffs !== false

    // Synchronously capture BOTH in-flight usage AND settled SQLite ledger usage together
    // BEFORE awaiting worktrees/diffs so a turn completing mid-snapshot is never double-counted.
    const inFlightBySession = sharedInFlight ?? this.indexInFlightUsage()
    const runtimeById = sharedRuntimeCache ?? new Map<string, SessionRuntimeState>()
    const settledUsageById = sharedSettledUsageCache ?? new Map<string, SessionUsageSummary>()
    for (const sid of fullSessionIds) {
      if (!runtimeById.has(sid)) {
        runtimeById.set(sid, this.deps.getSessionRuntime(sid))
      }
      if (!settledUsageById.has(sid)) {
        settledUsageById.set(sid, this.deps.repo.getSessionUsageSummary(sid))
      }
    }

    const worktreeCache = sharedWorktreeCache ?? new Map<string, Map<string, WorktreeInfo>>()

    // Warm worktree cache once per unique Git project in this tree
    const uniqueProjectIds = new Set<string>()
    for (const item of ordered) {
      const s = graph.sessionsById.get(item.sessionId)
      if (s && s.worktreePath?.trim()) {
        uniqueProjectIds.add(s.projectId)
      }
    }
    await Promise.all(
      [...uniqueProjectIds].map((pid) =>
        this.loadWorktreeMapForProject(graph.projectsById.get(pid), worktreeCache)
      )
    )

    const nodeResults = await Promise.all(
      ordered.map(async ({ sessionId, depth }) => {
        const session = graph.sessionsById.get(sessionId)!
        const project = graph.projectsById.get(session.projectId)
        const projectName = project?.name ?? session.projectId
        const meta = graph.metaById.get(sessionId) ?? null
        const rawParentId = depth === 0 ? null : graph.parentById.get(sessionId) ?? null
        const parentId = rawParentId && includedSet.has(rawParentId) ? rawParentId : null
        const parentSession = parentId ? graph.sessionsById.get(parentId) ?? null : null
        const childSessionIds = (graph.childrenById.get(sessionId) ?? []).filter((cid) =>
          includedSet.has(cid)
        )

        const runtime = runtimeById.get(sessionId) ?? this.deps.getSessionRuntime(sessionId)
        const usageSummary =
          settledUsageById.get(sessionId) ?? this.deps.repo.getSessionUsageSummary(sessionId)
        const inFlight = inFlightBySession.get(sessionId)
        const settledTokens = usageSummary.totalTokens
        const inFlightTokens = inFlight?.usage?.totalTokens ?? 0
        const contextUsed = inFlight?.contextUsed ?? usageSummary.latestContextUsed ?? null
        const contextWindow = inFlight?.contextWindow ?? usageSummary.latestContextWindow ?? null
        const contextRatio =
          contextUsed !== null && contextWindow !== null && contextWindow > 0
            ? Math.min(1, Math.max(0, contextUsed / contextWindow))
            : null

        const wtPath = session.worktreePath?.trim() || null
        let worktreeBranch: string | null = session.worktreeBranch?.trim() || null
        let worktreeMergeStatus: WorktreeInfo['mergeStatus'] | null = null
        if (wtPath) {
          const wtMap = worktreeCache.get(session.projectId)
          const matchedWt = wtMap?.get(normalizeWorktreePathKey(wtPath))
          if (matchedWt) {
            worktreeBranch = matchedWt.branch ?? worktreeBranch
            worktreeMergeStatus = matchedWt.mergeStatus ?? null
          }
        }

        let diffs: FileDiffSummary[] = []
        if (includeDiffs) {
          try {
            diffs = await this.deps.listSessionDiffs(sessionId)
          } catch {
            diffs = []
          }
        }

        const pendingDiffs = diffs.filter(
          (d) =>
            d.status !== 'accepted' &&
            d.status !== 'reverted' &&
            !(filterOpts?.excludeDiffRelPath && filterOpts.excludeDiffRelPath(d.relPath))
        )
        const conflictFilesCount = pendingDiffs.filter((d) => d.externalConflict).length
        const addedLineCount = pendingDiffs.reduce((acc, d) => acc + d.addedLineCount, 0)
        const removedLineCount = pendingDiffs.reduce((acc, d) => acc + d.removedLineCount, 0)

        const nodeDiffItems: OrchestrationDiffItem[] = pendingDiffs
          .slice(0, ORCHESTRATION_MAX_DIFFS_PER_NODE)
          .map((diff) => ({
            sessionId,
            sessionTitle: session.title,
            projectId: session.projectId,
            projectName,
            worktreePath: wtPath,
            worktreeBranch,
            relPath: diff.relPath,
            status: diff.status,
            externalConflict: diff.externalConflict,
            hunkCount: diff.hunkCount,
            addedLineCount: diff.addedLineCount,
            removedLineCount: diff.removedLineCount,
            updatedAt: diff.updatedAt
          }))

        const nodeApprovalItems: OrchestrationApprovalItem[] = runtime.pendingApprovals.map(
          (approval) => ({
            sessionId,
            sessionTitle: session.title,
            projectId: session.projectId,
            projectName,
            requestId: approval.requestId,
            kind: approval.kind,
            summary: approval.summary,
            createdAt: approval.createdAt
          })
        )

        const node: OrchestrationTopologyNode = {
          sessionId,
          parentSessionId: parentId,
          dispatchKind:
            depth === 0
              ? (meta?.dispatchKind ?? null)
              : inferDispatchKind(session, meta, parentSession),
          depth,
          childSessionIds,
          projectId: session.projectId,
          projectName,
          title: session.title,
          engine: session.engine,
          model: session.model,
          mode: session.mode,
          status: session.status,
          archived: session.archivedAt !== null,
          pinned: session.pinned,
          createdAt: session.createdAt,
          lastActiveAt: session.lastActiveAt,
          dispatchedAt: meta?.dispatchedAt ?? null,
          runbookRunId: meta?.runbookRunId ?? null,
          runbookStepId: meta?.runbookStepId ?? null,
          worktreePath: wtPath,
          worktreeBranch,
          worktreeMergeStatus,
          hasActiveTurn: runtime.hasActiveTurn === true,
          stalledSince: runtime.stalledSince ?? null,
          lastActivityLabel: runtime.lastActivityLabel ?? null,
          activeToolCount: runtime.activeToolCount ?? 0,
          pendingApprovalsCount: runtime.pendingApprovals.length,
          changedFilesCount: pendingDiffs.length,
          conflictFilesCount,
          addedLineCount,
          removedLineCount,
          settledTokens,
          inFlightTokens,
          totalTokens: settledTokens + inFlightTokens,
          contextUsed,
          contextWindow,
          contextRatio
        }

        return { node, nodeDiffItems, nodeApprovalItems }
      })
    )

    const nodes: OrchestrationTopologyNode[] = []
    const aggregatedDiffs: OrchestrationDiffItem[] = []
    const aggregatedApprovals: OrchestrationApprovalItem[] = []

    for (const item of nodeResults) {
      nodes.push(item.node)
      for (const diffItem of item.nodeDiffItems) {
        if (aggregatedDiffs.length >= ORCHESTRATION_MAX_TOTAL_DIFFS) break
        aggregatedDiffs.push(diffItem)
      }
      for (const approvalItem of item.nodeApprovalItems) {
        aggregatedApprovals.push(approvalItem)
      }
    }

    aggregatedDiffs.sort((a, b) => {
      if (a.externalConflict !== b.externalConflict) return a.externalConflict ? -1 : 1
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
      return a.relPath.localeCompare(b.relPath)
    })
    aggregatedApprovals.sort((a, b) => a.createdAt - b.createdAt)

    let runningCount = 0
    let waitingApprovalCount = 0
    let errorCount = 0
    let idleCount = 0
    let totalChangedFiles = 0
    let totalConflictFiles = 0
    let totalPendingApprovals = 0
    let totalTokens = 0
    let updatedAt = rootSession.lastActiveAt
    let runbookRunId: string | null = null

    for (const node of nodes) {
      if (node.pendingApprovalsCount > 0 || node.status === 'waiting-approval') {
        waitingApprovalCount += 1
      } else if (node.hasActiveTurn || node.status === 'running') {
        runningCount += 1
      } else if (node.status === 'error') {
        errorCount += 1
      } else {
        idleCount += 1
      }
      totalChangedFiles += node.changedFilesCount
      totalConflictFiles += node.conflictFilesCount
      totalPendingApprovals += node.pendingApprovalsCount
      totalTokens += node.totalTokens
      if (node.lastActiveAt > updatedAt) updatedAt = node.lastActiveAt
      if (!runbookRunId && node.runbookRunId) runbookRunId = node.runbookRunId
    }

    // Fold any display-truncated descendants into summary active/error/token counts so
    // deep (>12) or wide (>64) trees never hide active work or disable one-click stop.
    if (truncated) {
      for (const sid of fullSessionIds) {
        if (includedSet.has(sid)) continue
        const hiddenSession = graph.sessionsById.get(sid)
        if (!hiddenSession) continue
        const hiddenRt = runtimeById.get(sid)
        const hiddenApprovals = hiddenRt?.pendingApprovals.length ?? 0
        if (hiddenApprovals > 0 || hiddenSession.status === 'waiting-approval') {
          waitingApprovalCount += 1
        } else if (hiddenRt?.hasActiveTurn === true || hiddenSession.status === 'running') {
          runningCount += 1
        } else if (hiddenSession.status === 'error') {
          errorCount += 1
        } else {
          idleCount += 1
        }
        totalPendingApprovals += hiddenApprovals
        const hiddenSettled = settledUsageById.get(sid)?.totalTokens ?? 0
        const hiddenInFlight = inFlightBySession.get(sid)?.usage?.totalTokens ?? 0
        totalTokens += hiddenSettled + hiddenInFlight
        if (hiddenSession.lastActiveAt > updatedAt) updatedAt = hiddenSession.lastActiveAt
        const hiddenMeta = graph.metaById.get(sid)
        if (!runbookRunId && hiddenMeta?.runbookRunId) runbookRunId = hiddenMeta.runbookRunId
      }
    }

    const rootProject = graph.projectsById.get(rootSession.projectId)
    const summary: OrchestrationTreeSummary = {
      rootSessionId: rootSession.id,
      rootTitle: rootSession.title,
      rootProjectId: rootSession.projectId,
      rootProjectName: rootProject?.name ?? rootSession.projectId,
      rootEngine: rootSession.engine,
      runbookRunId,
      totalNodes: fullSessionIds.length,
      runningCount,
      waitingApprovalCount,
      errorCount,
      idleCount,
      totalChangedFiles,
      totalConflictFiles,
      totalPendingApprovals,
      totalTokens,
      hasActiveWork: runningCount > 0 || waitingApprovalCount > 0,
      updatedAt,
      truncated,
      cycleDetected: rootCycleDetected || cycleDetected
    }

    return {
      summary,
      focusSessionId,
      nodes,
      aggregatedDiffs,
      aggregatedApprovals
    }
  }
}
