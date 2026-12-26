import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import type {
  ChatMessage,
  EngineQuotaSnapshot,
  FileDiffSummary,
  ForkSessionInput,
  ForkSessionResult,
  HandoffFileContent,
  HandoffFileMeta,
  OrchestrationTreeSnapshot,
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

export const PATCHBAY_HOST_MCP_SERVER_NAME = 'patchbay'
export const PATCHBAY_HOST_MCP_TOKEN_ENV_VAR = 'PATCHBAY_HOST_MCP_TOKEN'

export const PATCHBAY_HOST_MCP_READ_ONLY_TOOLS = new Set<string>([
  'list_sessions',
  'get_session',
  'get_session_messages',
  'search_sessions',
  'list_projects',
  'list_worktrees',
  'get_session_review',
  'get_engine_status'
])

export const PATCHBAY_HOST_MCP_MUTATING_TOOLS = new Set<string>([
  'create_session',
  'update_session',
  'send_session_prompt',
  'fork_session',
  'create_project',
  'manage_project_groups',
  'update_project',
  'relocate_project',
  'manage_session_groups'
])

export const PATCHBAY_HOST_MCP_ALL_TOOLS = new Set<string>([
  ...PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  ...PATCHBAY_HOST_MCP_MUTATING_TOOLS
])

export const MAX_TITLE_CHARS = 200
export const MAX_GROUP_NAME_CHARS = 80
export const MAX_PROJECT_NAME_CHARS = 120
export const MAX_PROMPT_CHARS = 200_000
export const MAX_TAGS = 10
export const MAX_TAG_CHARS = 40
export const MAX_HANDOFF_CONTENT_CHARS = 32_000
export const MAX_SEARCH_LIMIT = 50
export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_BATCH_PROJECT_ASSIGNMENTS = 200
export const CREATE_RATE_WINDOW_MS = 60_000
export const CREATE_RATE_LIMIT = 10
export const HOST_DISPATCH_RATE_LIMIT = 30
export const PROJECT_CREATE_RATE_LIMIT = 10
export const HOST_PROJECT_CREATE_RATE_LIMIT = 20

export const PATCHBAY_HOST_SYSTEM_INSTRUCTION = [
  '[Patchbay Host Bridge]',
  'You are running inside Patchbay (a local multi-agent desktop workbench), NOT Antigravity Desktop.',
  '- Do NOT call `http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/*` (unavailable in CLI/ACP host mode and returns 404).',
  '- Do NOT directly edit `patchbay.db` with external SQLite scripts; ALWAYS use the mounted `patchbay` MCP server tools so changes stay consistent and refresh the UI live:',
  '  - `list_projects`: list all Patchbay projects and single-layer project groups (`projectGroups` + `groupId`/`sortOrder`).',
  '  - `create_project`: register an existing local directory as a Patchbay project (idempotent by path; local desktop only, never creates folders or deletes projects).',
  '  - `manage_project_groups`: create, update (name/color/collapsed/sortOrder), or reorder single-layer project groups (no delete).',
  '  - `update_project`: update project metadata, default engine/model/mode, or single/batch project group assignments.',
  '  - `relocate_project`: change an existing Patchbay project\'s local rootPath to another existing directory (re-detects VCS, closes idle sessions/terminals, refreshes UI live; local desktop only, cannot relocate a project with active sessions including the current session\'s own project).',
  '  - `list_sessions`: list visible top-level Patchbay sessions and single-layer `sessionGroups` for the current project or across all projects.',
  '  - `manage_session_groups`: create, update (name/collapsed/archived/sortOrder), or reorder single-layer session groups (no delete).',
  '  - `get_session`: inspect a session\'s metadata and live run state (defaults to the current session).',
  '  - `get_session_messages`: read paginated or keyword-filtered dialogue messages from a specific session.',
  '  - `search_sessions`: full-text FTS5 search across sessions and projects to locate historical discussions before reading details with `get_session_messages`.',
  '  - `create_session`: create a new independent top-level Patchbay session (defaults to the current project and target project defaults; supports optional `worktree`) and optionally submit an initial `prompt` asynchronously.',
  '  - `update_session`: update a session\'s title, pinned state, tags, groupId, or archived state.',
  '  - `send_session_prompt`: send a follow-up prompt to another idle session, or steer an active turn when `steer: true`.',
  '  - `fork_session`: fork an existing session (optionally at a specific message, onto another engine, or into an isolated Git worktree) and optionally submit an initial prompt.',
  '  - `list_worktrees`: list Git worktrees and their bound sessions for a Git project (read-only; worktree deletion is only available in the Patchbay desktop UI).',
  '  - `get_session_review`: inspect a session\'s file diff summary, handoff documents (and optionally read one), and parent/child lineage.',
  '  - `get_engine_status`: inspect available engine models, quota snapshots, and session token usage.',
  '- Keep using in-turn subagent tools (`invoke_subagent`) for subagents inside the current turn; use `patchbay` `create_session` / `fork_session` when the user wants a separate top-level session.',
  '- When citing an existing workspace file in Markdown, prefer an explicit Markdown link using its exact workspace-relative path with forward slashes, the filename as label, and `#L10-L20` when referencing lines (e.g. `[foo.ts](src/utils/foo.ts#L10)`). If the exact path is unknown, use plain text or inline code without inventing a path.'
].join('\n')

export interface HostMcpEndpoint {
  serverName: typeof PATCHBAY_HOST_MCP_SERVER_NAME
  url: string
  token: string
  headers: Array<{ name: string; value: string }>
  systemInstruction: string
}

export interface HostMcpTurnSecurityContext {
  isRemoteTriggered: boolean
  forceApproval: boolean
  allowRemoteTurbo?: boolean
  allowRemoteWorktree?: boolean
  remoteDeviceId?: string
}

export interface PatchbayHostMcpCore {
  getWorkspace(): {
    projectGroups?: ProjectGroup[]
    projects: Project[]
    sessions: Session[]
    sessionGroups: SessionGroup[]
  }
  getSession(id: string): Session | null
  getProject(id: string): Project | null
  getSessionRuntime(sessionId: string): SessionRuntimeInfo
  hasActiveTurn(sessionId: string): boolean
  getSessionMessageStats(sessionId: string): {
    messageCount: number
    lastRole: string | null
    lastPreview: string | null
  }
  readSessionMessages?(sessionId: string): Promise<ChatMessage[]> | ChatMessage[]
  searchSessionMessages?(
    input: SessionMessageSearchQuery
  ): Promise<SessionMessageSearchResult> | SessionMessageSearchResult
  getCachedEngineModels(engine: EngineId): ModelOption[]
  listEngineModels?(engine: EngineId, options?: { refresh?: boolean }): Promise<ModelOption[]>
  getCachedEngineQuotas?(): EngineQuotaSnapshot[]
  refreshEngineQuotas?(engines?: EngineId[]): Promise<EngineQuotaSnapshot[]>
  getSessionUsageSummary?(sessionId: string): SessionUsageSummary
  getTurnSecurityContext(sessionId: string): HostMcpTurnSecurityContext
  getActiveTurnPolicyContext?(sessionId: string): {
    active: boolean
    turnMode?: UnifiedMode
    sessionMode?: UnifiedMode
    forceApproval: boolean
  }
  getGlobalDefaultEngine?(): EngineId
  getGlobalDefaultMode?(): UnifiedMode
  getDataRoot?(): string
  resolveProjectDefaultMode?(projectId: string): UnifiedMode
  listWorktrees?(
    projectId: string,
    options?: { includeStatus?: boolean }
  ): Promise<WorktreeInfo[]> | WorktreeInfo[]
  createProject?(input: {
    name?: string
    rootPath: string
    groupId?: string | null
    defaultEngine?: EngineId
    defaultModel?: string | null
    defaultMode?: UnifiedMode | null
  }): Project
  createProjectGroup?(input: { name: string; color?: string }): ProjectGroup
  updateProjectGroup?(
    id: string,
    patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>>
  ): ProjectGroup
  reorderProjectGroups?(orderedIds: string[]): void
  updateProject?(
    id: string,
    patch: Partial<
      Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
    >
  ): Project
  relocateProject?(
    id: string,
    nextRootPath: string,
    options?: RelocateProjectOptions
  ): Promise<RelocateProjectResult>
  reorderProjects?(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void
  createSessionGroup?(input: { projectId: string; name: string }): SessionGroup
  updateSessionGroup?(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): SessionGroup
  reorderSessionGroups?(projectId: string, orderedIds: string[]): void
  createSession(input: {
    projectId: string
    groupId?: string | null
    title?: string
    engine?: EngineId
    model?: string | null
    mode?: UnifiedMode
    worktree?: SessionWorktreeBindingInput | null
  }): Session | Promise<Session>
  updateSession(
    id: string,
    patch: Partial<Pick<Session, 'title' | 'groupId' | 'pinned' | 'tags' | 'archivedAt'>>
  ): Session
  startPromptAsync(
    input: {
      sessionId: string
      text: string
      mode?: UnifiedMode
      model?: string | null
    },
    opts?: {
      isRemoteTriggered?: boolean
      forceApproval?: boolean
      allowRemoteTurbo?: boolean
      remoteDeviceId?: string
    }
  ): Promise<void>
  steerSession?(input: SteerTurnInput): Promise<SteerTurnResult>
  forkSessionFromMessage?(input: ForkSessionInput): Promise<ForkSessionResult>
  listSessionDiffs?(sessionId: string): FileDiffSummary[] | Promise<FileDiffSummary[]>
  listSessionHandoffs?(sessionId: string): HandoffFileMeta[]
  readSessionHandoff?(
    sessionId: string,
    fileName: string,
    maxBytes?: number
  ):
    | (HandoffFileContent & { bytesTruncated?: boolean })
    | Promise<HandoffFileContent & { bytesTruncated?: boolean }>
  getSessionLineage?(sessionId: string): SessionLineage
  recordOrchestrationDispatch?(sessionId: string, meta: SessionOrchestrationMeta): void
  getOrchestrationTree?(
    sessionId: string,
    opts?: { includeDiffs?: boolean }
  ): Promise<OrchestrationTreeSnapshot | null>
  notifySessionWorkspaceMeta(session: Session): void
}
