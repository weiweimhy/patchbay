import { ENGINE_IDS, type EngineId, type ModelOption, type UnifiedEvent, type UnifiedMode } from '@shared/events'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type {
  EngineQuotaQueryOptions,
  EngineQuotaSnapshot,
  FileDiffSummary,
  ForkSessionInput,
  ForkSessionResult,
  HandoffFileContent,
  HandoffFileMeta,
  OrchestrationTreeSnapshot,
  PatchbaySettings,
  Project,
  ProjectGroup,
  RelocateProjectOptions,
  RelocateProjectResult,
  Session,
  SessionGroup,
  SessionLineage,
  SessionMessageSearchQuery,
  SessionMessageSearchResult,
  SessionOrchestrationMeta,
  SessionRuntimeInfo,
  SessionUsageSummary,
  SessionWorktreeBindingInput,
  SteerTurnInput,
  SteerTurnResult,
  WorktreeInfo
} from '@shared/types'
import { cloneRateLimitInfo } from '../services/AgyQuotaService'
import type { PatchbayHostMcpCore } from './hostMcpTypes'

export interface HostMcpCoreBridgeSource {
  getWorkspace(): ReturnType<PatchbayHostMcpCore['getWorkspace']>
  getSessionRuntime(sessionId: string): SessionRuntimeInfo
  listEngineModels(engine: EngineId, options?: { refresh?: boolean }): Promise<ModelOption[]>
  getEngineQuotas(options?: EngineQuotaQueryOptions): Promise<EngineQuotaSnapshot[]>
  getSessionUsageSummary(sessionId: string): SessionUsageSummary
  getActiveTurnPolicyContext: NonNullable<PatchbayHostMcpCore['getActiveTurnPolicyContext']>
  listWorktrees(projectId: string, options?: { includeStatus?: boolean }): Promise<WorktreeInfo[]> | WorktreeInfo[]
  createProject(input: {
    name?: string
    rootPath: string
    groupId?: string | null
    defaultEngine?: EngineId
    defaultModel?: string | null
    defaultMode?: UnifiedMode | null
  }): Project
  createProjectGroup(input: { name: string; color?: string }): ProjectGroup
  updateProjectGroup(
    id: string,
    patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>>
  ): ProjectGroup
  reorderProjectGroups(orderedIds: string[]): void
  updateProject(
    id: string,
    patch: Partial<
      Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
    >
  ): Project
  relocateProject(
    id: string,
    nextRootPath: string,
    options?: RelocateProjectOptions
  ): Promise<RelocateProjectResult>
  reorderProjects(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void
  createSessionGroup(input: { projectId: string; name: string }): SessionGroup
  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): SessionGroup
  reorderSessionGroups(projectId: string, orderedIds: string[]): void
  createSession(input: {
    projectId: string
    groupId?: string | null
    title?: string
    engine?: EngineId
    model?: string | null
    mode?: Project['defaultMode'] & string
    worktree?: SessionWorktreeBindingInput | null
  }): Session | Promise<Session>
  updateSession: PatchbayHostMcpCore['updateSession']
  startPromptAsync: PatchbayHostMcpCore['startPromptAsync']
  steerSession(input: SteerTurnInput): Promise<SteerTurnResult>
  forkSessionFromMessage(input: ForkSessionInput): Promise<ForkSessionResult>
  listSessionHandoffs(sessionId: string): HandoffFileMeta[]
  readSessionHandoff(sessionId: string, fileName: string): HandoffFileContent
  getSessionLineage(sessionId: string): SessionLineage
  getOrchestrationTree?(sessionId: string): Promise<OrchestrationTreeSnapshot | null>
}

export interface HostMcpBridgeDeps {
  core: HostMcpCoreBridgeSource
  repo: {
    getSession(id: string): Session | null
    getProject(id: string): Project | null
  }
  messageStore: {
    readMessages(sessionId: string): Array<{ role: string; content: string }>
    readMessagesAsync: NonNullable<PatchbayHostMcpCore['readSessionMessages']>
  }
  sessionSearch: {
    searchAsync(input: SessionMessageSearchQuery): Promise<SessionMessageSearchResult>
  }
  modelsByEngine: Map<EngineId, ModelOption[]>
  engineQuotas: Map<EngineId, EngineQuotaSnapshot>
  getTurnExecution: () => {
    hasActiveTurn(sessionId: string): boolean
    getTurnSecurityContext(sessionId: string): {
      isRemoteTriggered: boolean
      forceApproval: boolean
      allowRemoteTurbo?: boolean
      remoteDeviceId?: string
    }
  }
  settings: { get(): PatchbaySettings }
  dataRoot?: string
  getSessionDiffCoordinator: () => {
    listSessionDiffsAsync(sessionId: string): Promise<FileDiffSummary[]>
  }
  handoffs: {
    readBoundedAsync(
      sessionId: string,
      fileName: string,
      maxBytes: number
    ): Promise<HandoffFileContent & { bytesTruncated: boolean }>
  }
  getOrchestration?: () => {
    recordDispatch(sessionId: string, meta: SessionOrchestrationMeta): void
    getOrchestrationTree?(
      sessionId: string,
      filterOpts?: { includeDiffs?: boolean }
    ): Promise<OrchestrationTreeSnapshot | null>
  }
  assertNotClosing(): void
  emitSessionEvent(sessionId: string, event: UnifiedEvent): void
}

export function createHostMcpCoreBridge(deps: HostMcpBridgeDeps): PatchbayHostMcpCore {
  const {
    core,
    repo,
    messageStore,
    sessionSearch,
    modelsByEngine,
    engineQuotas,
    getTurnExecution,
    settings,
    dataRoot,
    getSessionDiffCoordinator,
    handoffs,
    getOrchestration,
    assertNotClosing,
    emitSessionEvent
  } = deps

  return {
    getWorkspace: () => core.getWorkspace(),
    getSession: (id) => repo.getSession(id),
    getProject: (id) => repo.getProject(id),
    getSessionRuntime: (sessionId) => core.getSessionRuntime(sessionId),
    hasActiveTurn: (sessionId) => getTurnExecution().hasActiveTurn(sessionId),
    getSessionMessageStats: (sessionId) => {
      const messages = messageStore.readMessages(sessionId)
      const last = messages[messages.length - 1]
      return {
        messageCount: messages.length,
        lastRole: last?.role ?? null,
        lastPreview: last?.content ? last.content.slice(0, 300) : null
      }
    },
    readSessionMessages: (sessionId) => messageStore.readMessagesAsync(sessionId),
    searchSessionMessages: (input) => {
      assertNotClosing()
      return sessionSearch.searchAsync(input)
    },
    getCachedEngineModels: (engine) => modelsByEngine.get(engine) ?? [],
    listEngineModels: (engine, opts) => core.listEngineModels(engine, opts),
    getCachedEngineQuotas: () =>
      ([...ENGINE_IDS]).map((engine) => {
        const snap = engineQuotas.get(engine)
        if (!snap) {
          return { engine, rateLimit: null, updatedAt: null, sourceSessionId: null }
        }
        return {
          engine: snap.engine,
          updatedAt: snap.updatedAt,
          sourceSessionId: snap.sourceSessionId,
          rateLimit: snap.rateLimit ? cloneRateLimitInfo(snap.rateLimit) : null
        }
      }),
    refreshEngineQuotas: (engines) =>
      core.getEngineQuotas({ forceRefresh: true, ...(engines ? { engines } : {}) }),
    getSessionUsageSummary: (sessionId) => core.getSessionUsageSummary(sessionId),
    getTurnSecurityContext: (sessionId) => ({
      ...getTurnExecution().getTurnSecurityContext(sessionId),
      allowRemoteWorktree: settings.get().remoteGateway?.allowRemoteWorktree === true
    }),
    getActiveTurnPolicyContext: (sessionId) => core.getActiveTurnPolicyContext(sessionId),
    getGlobalDefaultEngine: () => settings.get().defaultEngine ?? 'agy',
    getGlobalDefaultMode: () => settings.get().defaultMode ?? 'approve-edits',
    ...(dataRoot ? { getDataRoot: () => dataRoot } : {}),
    resolveProjectDefaultMode: (projectId) => {
      const project = repo.getProject(projectId)
      if (!project) return settings.get().defaultMode ?? 'approve-edits'
      return resolveProjectSessionDefaults(project, settings.get()).mode
    },
    listWorktrees: (projectId, opts) => core.listWorktrees(projectId, opts),
    createProject: (input) => core.createProject(input),
    createProjectGroup: (input) => core.createProjectGroup(input),
    updateProjectGroup: (id, patch) => core.updateProjectGroup(id, patch),
    reorderProjectGroups: (orderedIds) => core.reorderProjectGroups(orderedIds),
    updateProject: (id, patch) => core.updateProject(id, patch),
    relocateProject: (id, nextRootPath, options) => core.relocateProject(id, nextRootPath, options),
    reorderProjects: (items) => core.reorderProjects(items),
    createSessionGroup: (input) => core.createSessionGroup(input),
    updateSessionGroup: (id, patch) => core.updateSessionGroup(id, patch),
    reorderSessionGroups: (projectId, orderedIds) => core.reorderSessionGroups(projectId, orderedIds),
    createSession: (input) => core.createSession(input),
    updateSession: (id, patch) => core.updateSession(id, patch),
    startPromptAsync: (input, opts) => core.startPromptAsync(input, opts),
    steerSession: (input) => core.steerSession(input),
    forkSessionFromMessage: (input) => core.forkSessionFromMessage(input),
    listSessionDiffs: (sessionId) => getSessionDiffCoordinator().listSessionDiffsAsync(sessionId),
    listSessionHandoffs: (sessionId) => core.listSessionHandoffs(sessionId),
    readSessionHandoff: (sessionId, fileName, maxBytes) => {
      if (!repo.getSession(sessionId)) {
        throw new Error(`Session not found: ${sessionId}`)
      }
      if (typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0) {
        return handoffs.readBoundedAsync(sessionId, fileName, maxBytes)
      }
      return core.readSessionHandoff(sessionId, fileName)
    },
    getSessionLineage: (sessionId) => core.getSessionLineage(sessionId),
    recordOrchestrationDispatch: (sessionId, meta) => {
      getOrchestration?.().recordDispatch(sessionId, meta)
    },
    ...(core.getOrchestrationTree
      ? {
          getOrchestrationTree: (sessionId: string, opts?: { includeDiffs?: boolean }) => {
            const orch = getOrchestration?.()
            if (orch?.getOrchestrationTree) {
              return orch.getOrchestrationTree(sessionId, opts)
            }
            return core.getOrchestrationTree!(sessionId)
          }
        }
      : {}),
    notifySessionWorkspaceMeta: (session) => {
      emitSessionEvent(session.id, {
        type: 'session.meta',
        title: session.title,
        tags: session.tags
      })
    }
  }
}
