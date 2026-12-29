import { create } from 'zustand'
import type { EngineId, ReasoningSummaryLevel, UnifiedMode } from '@shared/events'
import type { TransportMode } from '@shared/gateway'
import type { IPatchbayTransport } from '@shared/transport'
import type {
  AppUpdateCheckOptions,
  AppUpdateCheckResult,
  AppUpdateDownloadState,
  AppUpdateInstallOptions,
  AppUpdateInstallResult,
  CreateWorktreeInput,
  EnvironmentProbeResult,
  InterruptedSessionRecoveryItem,
  PatchbaySettings,
  PinnedSkillBinding,
  Project,
  ProjectGroup,
  PruneWorktreesResult,
  RelocateProjectOptions,
  RelocateProjectResult,
  RemoveWorktreeInput,
  RemoveWorktreeResult,
  Session,
  SessionBatchAction,
  SessionGroup,
  SessionWorktreeBindingInput,
  WorktreeInfo
} from '@shared/types'
import { pruneSelectedSessionIds } from './leftSidebarHelpers'
import { shouldShowOnboarding } from './onboardingHelpers'
import { normalizeWorktreePathForCompare, type WorktreeDialogRequest } from './worktreeHelpers'

function mergeLightweightWorktreeList(
  prev: readonly WorktreeInfo[] | undefined,
  next: WorktreeInfo[],
  includeStatus: boolean
): WorktreeInfo[] {
  if (includeStatus || !prev || prev.length === 0) return next
  const prevByPath = new Map<string, WorktreeInfo>()
  for (const wt of prev) {
    const key = normalizeWorktreePathForCompare(wt.path)
    if (key) prevByPath.set(key, wt)
  }
  return next.map((item) => {
    const prevItem = prevByPath.get(normalizeWorktreePathForCompare(item.path))
    if (!prevItem) return item
    const hasRichStatus =
      prevItem.dirtyCount > 0 ||
      prevItem.ahead !== null ||
      prevItem.behind !== null ||
      prevItem.mergeStatus !== 'unknown'
    if (!hasRichStatus) return item
    const sameIdentity =
      prevItem.head === item.head &&
      prevItem.branch === item.branch &&
      prevItem.detached === item.detached &&
      prevItem.bare === item.bare &&
      prevItem.isMain === item.isMain &&
      prevItem.locked === item.locked &&
      prevItem.lockReason === item.lockReason &&
      prevItem.prunable === item.prunable &&
      prevItem.prunableReason === item.prunableReason &&
      prevItem.missing === item.missing
    if (!sameIdentity) return item
    return {
      ...item,
      dirtyCount: prevItem.dirtyCount,
      ahead: prevItem.ahead,
      behind: prevItem.behind,
      baseRef: item.baseRef ?? prevItem.baseRef,
      mergeStatus: prevItem.mergeStatus
    }
  })
}

function areWorktreeListsEqual(
  a: readonly WorktreeInfo[] | undefined,
  b: readonly WorktreeInfo[]
): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.path !== y.path ||
      x.head !== y.head ||
      x.branch !== y.branch ||
      x.detached !== y.detached ||
      x.bare !== y.bare ||
      x.isMain !== y.isMain ||
      x.locked !== y.locked ||
      x.lockReason !== y.lockReason ||
      x.prunable !== y.prunable ||
      x.prunableReason !== y.prunableReason ||
      x.missing !== y.missing ||
      x.dirtyCount !== y.dirtyCount ||
      x.ahead !== y.ahead ||
      x.behind !== y.behind ||
      x.baseRef !== y.baseRef ||
      x.mergeStatus !== y.mergeStatus
    ) {
      return false
    }
  }
  return true
}

function collectSessionWorktreeSignaturesByProject(
  sessions: readonly Session[]
): Map<string, string> {
  const pathsByProject = new Map<string, Set<string>>()
  for (const s of sessions) {
    const key = normalizeWorktreePathForCompare(s.worktreePath)
    if (!key) continue
    let set = pathsByProject.get(s.projectId)
    if (!set) {
      set = new Set<string>()
      pathsByProject.set(s.projectId, set)
    }
    set.add(key)
  }
  const sigs = new Map<string, string>()
  for (const [projectId, set] of pathsByProject) {
    sigs.set(projectId, [...set].sort().join('\0'))
  }
  return sigs
}

export type { WorktreeDialogRequest }

export type SettingsTabId =
  | 'general'
  | 'shortcuts'
  | 'prompts'
  | 'agent'
  | 'workbench'
  | 'context'
  | 'usage'
  | 'cache'
  | 'remote'

export interface WorkspaceBootstrapOptions {
  suppressOnboarding?: boolean
  initialProjectId?: string | null
  initialSessionId?: string | null
}

export interface WorkspaceState {
  projectGroups: ProjectGroup[]
  projects: Project[]
  sessionGroups: SessionGroup[]
  sessions: Session[]
  worktreesByProject: Record<string, WorktreeInfo[]>
  worktreeLoadingByProject: Record<string, boolean>
  worktreeErrorByProject: Record<string, string | null>
  worktreeManagerProjectId: string | null
  worktreeDialogRequest: WorktreeDialogRequest | null
  interruptedSessions: InterruptedSessionRecoveryItem[]
  dismissedInterruptedIds: string[]
  selectedProjectId: string | null
  activeSessionId: string | null
  searchQuery: string
  activeTagFilter: string | null
  showArchived: boolean
  batchMode: boolean
  selectedSessionIds: string[]
  settings: PatchbaySettings | null
  probe: EnvironmentProbeResult | null
  appUpdate: AppUpdateCheckResult | null
  checkingAppUpdate: boolean
  appUpdateDownload: AppUpdateDownloadState | null
  updateModalOpen: boolean
  settingsOpen: boolean
  settingsTab: SettingsTabId
  settingsFocusProjectId: string | null
  settingsFocusSectionId: string | null
  onboardingOpen: boolean
  usageReportOpen: boolean
  cliHistoryImportOpen: boolean
  orchestrationModalOpen: boolean
  orchestrationFocusSessionId: string | null
  runbookModalOpen: boolean
  loading: boolean
  error: string | null

  bootstrap(options?: WorkspaceBootstrapOptions): Promise<void>
  reset(): void
  refreshWorkspace(): Promise<void>
  dismissInterruptedSessions(sessionIds?: string[]): void
  refreshProbe(): Promise<void>
  refreshAppUpdateStatus(): Promise<AppUpdateCheckResult | null>
  checkAppUpdates(options?: AppUpdateCheckOptions): Promise<AppUpdateCheckResult | null>
  refreshAppUpdateDownloadState(): Promise<AppUpdateDownloadState | null>
  applyAppUpdateDownloadState(state: AppUpdateDownloadState): void
  downloadAppUpdate(): Promise<AppUpdateDownloadState | null>
  cancelAppUpdateDownload(): Promise<AppUpdateDownloadState | null>
  installDownloadedAppUpdate(options?: AppUpdateInstallOptions): Promise<AppUpdateInstallResult>
  setUpdateModalOpen(open: boolean): void
  updateSettings(patch: Partial<PatchbaySettings>): Promise<void>
  setSettingsOpen(open: boolean): void
  setSettingsTab(tab: SettingsTabId): void
  openSettingsTab(tab: SettingsTabId): void
  openSettingsSection(tab: SettingsTabId, sectionId: string): void
  clearSettingsFocusSectionId(): void
  openProjectDefaultsSettings(projectId: string): void
  clearSettingsFocusProjectId(): void
  setOnboardingOpen(open: boolean): void
  setUsageReportOpen(open: boolean): void
  setCliHistoryImportOpen(open: boolean): void
  openOrchestrationModal(focusSessionId?: string | null): void
  closeOrchestrationModal(): void
  setRunbookModalOpen(open: boolean): void
  openWorktreeManager(projectId: string): void
  closeWorktreeManager(): void
  openWorktreeDialog(request: WorktreeDialogRequest): void
  closeWorktreeDialog(): void

  refreshProjectWorktrees(
    projectId: string,
    options?: { includeStatus?: boolean; silent?: boolean }
  ): Promise<WorktreeInfo[]>
  createProjectWorktree(projectId: string, input?: CreateWorktreeInput): Promise<WorktreeInfo>
  removeProjectWorktree(
    projectId: string,
    input: RemoveWorktreeInput
  ): Promise<RemoveWorktreeResult>
  pruneProjectWorktrees(projectId: string): Promise<PruneWorktreesResult>

  selectProject(projectId: string | null): void
  selectSession(sessionId: string | null): Promise<void>
  setSearchQuery(query: string): void
  setActiveTagFilter(tag: string | null): void
  setShowArchived(show: boolean): void
  setBatchMode(enabled: boolean): void
  setBatchSelection(sessionIds: string[], enabled: boolean): void
  toggleSessionSelection(sessionId: string): void
  setSelectedSessionIds(sessionIds: string[]): void
  clearSessionSelection(): void

  createProjectGroup(name: string, color?: string): Promise<void>
  updateProjectGroup(
    id: string,
    patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>>
  ): Promise<void>
  deleteProjectGroup(id: string): Promise<void>
  reorderProjectGroups(orderedIds: string[]): Promise<void>

  addProject(rootPath: string, groupId?: string | null): Promise<Project>
  addProjectViaDialog(groupId?: string | null): Promise<Project | null>
  updateProject(
    id: string,
    patch: Partial<
      Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
    >
  ): Promise<void>
  relocateProject(
    id: string,
    nextRootPath: string,
    options?: RelocateProjectOptions
  ): Promise<RelocateProjectResult>
  handleProjectRelocatedEvent(projectId: string, nextRootPath: string): Promise<void>
  deleteProject(id: string): Promise<void>
  reorderProjects(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): Promise<void>

  createSessionGroup(projectId: string, name: string): Promise<void>
  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): Promise<void>
  deleteSessionGroup(id: string): Promise<void>
  reorderSessionGroups(projectId: string, orderedIds: string[]): Promise<void>

  createSession(input: {
    projectId: string
    groupId?: string | null
    title?: string
    engine?: EngineId
    model?: string | null
    mode?: UnifiedMode
    worktree?: SessionWorktreeBindingInput | null
  }): Promise<Session>
  switchEmptySessionEngine(sessionId: string, targetEngine: EngineId): Promise<Session>
  updateSession(
    id: string,
    patch: Partial<
      Pick<
        Session,
        | 'title'
        | 'groupId'
        | 'model'
        | 'mode'
        | 'pinned'
        | 'neverExpire'
        | 'unread'
        | 'tags'
        | 'sortOrder'
        | 'archivedAt'
      >
    > & {
      thoughtLevel?: string | null
      serviceTier?: string | null
      reasoningSummary?: ReasoningSummaryLevel | null
      snoozedUntil?: number | null
      pinnedSkill?: PinnedSkillBinding | null
    }
  ): Promise<void>
  reorderSessions(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): Promise<void>
  runBatchAction(
    action: Omit<SessionBatchAction, 'sessionIds'>,
    overrideSessionIds?: string[]
  ): Promise<void>
  runBatchTags(
    action: 'add-tag' | 'remove-tag',
    tags: string[],
    overrideSessionIds?: string[]
  ): Promise<void>
  deleteSession(id: string): Promise<void>
}

export interface WorkspaceStoreDeps {
  transport: Pick<
    IPatchbayTransport,
    | 'getWorkspace'
    | 'getSettings'
    | 'probeEnvironment'
    | 'updateSettings'
    | 'pickDirectory'
    | 'createProjectGroup'
    | 'updateProjectGroup'
    | 'deleteProjectGroup'
    | 'reorderProjectGroups'
    | 'createProject'
    | 'updateProject'
    | 'deleteProject'
    | 'reorderProjects'
    | 'createSessionGroup'
    | 'updateSessionGroup'
    | 'deleteSessionGroup'
    | 'reorderSessionGroups'
    | 'createSession'
    | 'updateSession'
    | 'reorderSessions'
    | 'batchSessions'
    | 'deleteSession'
  > &
    Partial<
      Pick<
        IPatchbayTransport,
        | 'switchEmptySessionEngine'
        | 'relocateProject'
        | 'listWorktrees'
        | 'createWorktree'
        | 'removeWorktree'
        | 'pruneWorktrees'
        | 'getAppUpdateStatus'
        | 'checkAppUpdates'
        | 'getAppUpdateDownloadState'
        | 'downloadAppUpdate'
        | 'cancelAppUpdateDownload'
        | 'installDownloadedAppUpdate'
      >
    >
  getTransportMode: () => TransportMode
  onProjectRelocated?: (projectId: string, projectSessionIds: string[]) => void
  onProjectRelocatedRefreshed?: (projectId: string) => void
  onProjectDeleted?: (projectId: string, projectSessionIds: string[]) => void
  onWorktreeRemoved?: (projectId: string, removedWorktreePath: string) => void
  onWorktreesRefreshed?: (projectId: string, worktrees: WorktreeInfo[]) => void
}

export function createWorkspaceStore(deps: WorkspaceStoreDeps) {
  let generation = 0
  let workspaceSyncSeq = 0
  let selectSessionSeq = 0
  let projectMutationSeq = 0
  let sessionCreateSeq = 0
  let probeSeq = 0
  let appUpdateSeq = 0
  let settingsSeq = 0
  const inFlightRelocateProjects = new Set<string>()
  const recentLocalRelocateByProject = new Map<string, { nextRootPath: string; ts: number }>()
  const worktreeFetchSeqByProject = new Map<string, number>()

  return create<WorkspaceState>((set, get) => ({
    projectGroups: [],
    projects: [],
    sessionGroups: [],
    sessions: [],
    worktreesByProject: {},
    worktreeLoadingByProject: {},
    worktreeErrorByProject: {},
    worktreeManagerProjectId: null,
    worktreeDialogRequest: null,
    interruptedSessions: [],
    dismissedInterruptedIds: [],
    selectedProjectId: null,
    activeSessionId: null,
    searchQuery: '',
    activeTagFilter: null,
    showArchived: false,
    batchMode: false,
    selectedSessionIds: [],
    settings: null,
    probe: null,
    appUpdate: null,
    checkingAppUpdate: false,
    appUpdateDownload: null,
    updateModalOpen: false,
    settingsOpen: false,
    settingsTab: 'general',
    settingsFocusProjectId: null,
    settingsFocusSectionId: null,
    onboardingOpen: false,
    usageReportOpen: false,
    cliHistoryImportOpen: false,
    orchestrationModalOpen: false,
    orchestrationFocusSessionId: null,
    runbookModalOpen: false,
    loading: false,
    error: null,

    reset() {
      generation++
      workspaceSyncSeq++
      inFlightRelocateProjects.clear()
      recentLocalRelocateByProject.clear()
      worktreeFetchSeqByProject.clear()
      set({
        projectGroups: [],
        projects: [],
        sessionGroups: [],
        sessions: [],
        worktreesByProject: {},
        worktreeLoadingByProject: {},
        worktreeErrorByProject: {},
        worktreeManagerProjectId: null,
        worktreeDialogRequest: null,
        interruptedSessions: [],
        dismissedInterruptedIds: [],
        selectedProjectId: null,
        activeSessionId: null,
        searchQuery: '',
        activeTagFilter: null,
        showArchived: false,
        batchMode: false,
        selectedSessionIds: [],
        settings: null,
        probe: null,
        appUpdate: null,
        checkingAppUpdate: false,
        appUpdateDownload: null,
        updateModalOpen: false,
        settingsOpen: false,
        settingsTab: 'general',
        settingsFocusProjectId: null,
        settingsFocusSectionId: null,
        onboardingOpen: false,
        usageReportOpen: false,
        cliHistoryImportOpen: false,
        orchestrationModalOpen: false,
        orchestrationFocusSessionId: null,
        runbookModalOpen: false,
        loading: false,
        error: null
      })
    },

    async bootstrap(options) {
      const request = ++generation
      const syncSeq = ++workspaceSyncSeq
      set({ loading: true, error: null })
      try {
        const [ws, settings, probe] = await Promise.all([
          deps.transport.getWorkspace(),
          deps.transport.getSettings(),
          deps.transport.probeEnvironment()
        ])
        if (request !== generation) return
        const firstProjectId = ws.projects[0]?.id ?? null
        const isLocalMode = deps.getTransportMode() === 'local-ipc'
        const openOnboarding =
          !options?.suppressOnboarding &&
          isLocalMode &&
          shouldShowOnboarding(settings, ws.projects.length, probe)
        let effectiveSettings = settings
        if (isLocalMode && ws.projects.length > 0 && !settings.onboardingCompleted) {
          try {
            effectiveSettings = await deps.transport.updateSettings({ onboardingCompleted: true })
          } catch {
            effectiveSettings = { ...settings, onboardingCompleted: true }
          }
        }
        if (request !== generation) return
        const validSessionIds = new Set(ws.sessions.map((s) => s.id))
        const requestedSession =
          options?.initialSessionId
            ? ws.sessions.find(
                (s) => s.id === options.initialSessionId && ws.projects.some((p) => p.id === s.projectId)
              ) ?? null
            : null
        const requestedProjectId =
          options?.initialProjectId && ws.projects.some((p) => p.id === options.initialProjectId)
            ? options.initialProjectId
            : null
        const selectedProjectId =
          requestedSession?.projectId ??
          requestedProjectId ??
          (ws.projects.some((p) => p.id === get().selectedProjectId)
            ? get().selectedProjectId
            : firstProjectId)
        const activeSessionId =
          requestedSession?.id ??
          (ws.sessions.some(
            (s) => s.id === get().activeSessionId && ws.projects.some((p) => p.id === s.projectId)
          )
            ? get().activeSessionId
            : null)

        if (syncSeq === workspaceSyncSeq) {
          set({
            projectGroups: ws.projectGroups,
            projects: ws.projects,
            sessionGroups: ws.sessionGroups,
            sessions: ws.sessions,
            interruptedSessions: (ws.interruptedSessions ?? []).filter((item) =>
              validSessionIds.has(item.sessionId)
            ),
            selectedProjectId,
            activeSessionId,
            selectedSessionIds: pruneSelectedSessionIds(get().selectedSessionIds, validSessionIds),
            settings: effectiveSettings,
            probe,
            onboardingOpen: openOnboarding,
            loading: false,
            error: null
          })
        } else {
          set({
            settings: effectiveSettings,
            probe,
            onboardingOpen: openOnboarding,
            loading: false,
            error: null
          })
        }
      } catch (err) {
        if (request !== generation) return
        set({
          loading: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    },

    async refreshWorkspace() {
      const request = generation
      const syncSeq = ++workspaceSyncSeq
      const prevSessions = get().sessions
      const ws = await deps.transport.getWorkspace()
      if (request !== generation || syncSeq !== workspaceSyncSeq) return
      const prevWtSigs = collectSessionWorktreeSignaturesByProject(prevSessions)
      const nextWtSigs = collectSessionWorktreeSignaturesByProject(ws.sessions)
      const currentProjectId = get().selectedProjectId
      const stillHasProject = ws.projects.some((p) => p.id === currentProjectId)
      const currentSessionId = get().activeSessionId
      const stillHasSession = ws.sessions.some((s) => s.id === currentSessionId)
      const validSessionIds = new Set(ws.sessions.map((s) => s.id))
      set({
        projectGroups: ws.projectGroups,
        projects: ws.projects,
        sessionGroups: ws.sessionGroups,
        sessions: ws.sessions,
        interruptedSessions: (ws.interruptedSessions ?? []).filter((item) =>
          validSessionIds.has(item.sessionId)
        ),
        selectedProjectId: stillHasProject ? currentProjectId : ws.projects[0]?.id ?? null,
        activeSessionId: stillHasSession ? currentSessionId : null,
        selectedSessionIds: pruneSelectedSessionIds(get().selectedSessionIds, validSessionIds),
        error: null
      })
      for (const p of ws.projects) {
        if (p.vcsType !== 'git' || p.rootPathMissing) continue
        if ((prevWtSigs.get(p.id) ?? '') !== (nextWtSigs.get(p.id) ?? '')) {
          void get()
            .refreshProjectWorktrees(p.id, { includeStatus: false, silent: true })
            .catch(() => undefined)
        }
      }
    },

    dismissInterruptedSessions(sessionIds) {
      set((state) => {
        const targets =
          sessionIds && sessionIds.length > 0
            ? sessionIds
            : state.interruptedSessions.map((item) => item.sessionId)
        if (targets.length === 0) return state
        const merged = new Set([...state.dismissedInterruptedIds, ...targets])
        return { dismissedInterruptedIds: [...merged] }
      })
    },

    async refreshProbe() {
      const request = generation
      const seq = ++probeSeq
      const probe = await deps.transport.probeEnvironment()
      if (request !== generation || seq !== probeSeq) return
      set({ probe })
    },

    async refreshAppUpdateStatus() {
      if (typeof deps.transport.getAppUpdateStatus !== 'function') return null
      const request = generation
      const seq = ++appUpdateSeq
      try {
        const appUpdate = await deps.transport.getAppUpdateStatus()
        if (request !== generation || seq !== appUpdateSeq) return null
        set({ appUpdate })
        return appUpdate
      } catch {
        return null
      }
    },

    async checkAppUpdates(options) {
      if (typeof deps.transport.checkAppUpdates !== 'function') return null
      const request = generation
      const seq = ++appUpdateSeq
      set({ checkingAppUpdate: true })
      try {
        const appUpdate = await deps.transport.checkAppUpdates(options)
        if (request !== generation || seq !== appUpdateSeq) return null
        set({ appUpdate, checkingAppUpdate: false })
        return appUpdate
      } catch (err) {
        if (request === generation && seq === appUpdateSeq) {
          set({ checkingAppUpdate: false })
        }
        throw err
      }
    },

    async refreshAppUpdateDownloadState() {
      if (
        deps.getTransportMode() !== 'local-ipc' ||
        typeof deps.transport.getAppUpdateDownloadState !== 'function'
      ) {
        return null
      }
      const request = generation
      try {
        const state = await deps.transport.getAppUpdateDownloadState()
        if (request !== generation) return null
        get().applyAppUpdateDownloadState(state)
        return state
      } catch {
        return null
      }
    },

    applyAppUpdateDownloadState(state) {
      set((prev) => {
        const current = prev.appUpdateDownload
        if (
          current &&
          typeof current.revision === 'number' &&
          typeof state.revision === 'number' &&
          state.revision < current.revision
        ) {
          return prev
        }
        return { appUpdateDownload: state }
      })
    },

    async downloadAppUpdate() {
      if (
        deps.getTransportMode() !== 'local-ipc' ||
        typeof deps.transport.downloadAppUpdate !== 'function'
      ) {
        return null
      }
      const request = generation
      const state = await deps.transport.downloadAppUpdate()
      if (request !== generation) return null
      get().applyAppUpdateDownloadState(state)
      return state
    },

    async cancelAppUpdateDownload() {
      if (
        deps.getTransportMode() !== 'local-ipc' ||
        typeof deps.transport.cancelAppUpdateDownload !== 'function'
      ) {
        return null
      }
      const request = generation
      const state = await deps.transport.cancelAppUpdateDownload()
      if (request !== generation) return null
      get().applyAppUpdateDownloadState(state)
      return state
    },

    async installDownloadedAppUpdate(options) {
      if (
        deps.getTransportMode() !== 'local-ipc' ||
        typeof deps.transport.installDownloadedAppUpdate !== 'function'
      ) {
        return { started: false, error: '当前运行环境不支持应用内一键安装' }
      }
      return deps.transport.installDownloadedAppUpdate(options)
    },

    setUpdateModalOpen(open) {
      set({ updateModalOpen: open })
    },

    async updateSettings(patch) {
      const request = generation
      const seq = ++settingsSeq
      const settings = await deps.transport.updateSettings(patch)
      if (request !== generation || seq !== settingsSeq) return
      set({ settings })
      if (patch.updates !== undefined) {
        void get().refreshAppUpdateStatus()
      }
    },

    setSettingsOpen(open) {
      set(
        open
          ? { settingsOpen: true }
          : { settingsOpen: false, settingsFocusProjectId: null, settingsFocusSectionId: null }
      )
    },

    setSettingsTab(tab) {
      set({ settingsTab: tab })
    },

    openSettingsTab(tab) {
      set({ settingsTab: tab, settingsOpen: true })
    },

    openSettingsSection(tab, sectionId) {
      set({ settingsTab: tab, settingsOpen: true, settingsFocusSectionId: sectionId })
    },

    clearSettingsFocusSectionId() {
      set({ settingsFocusSectionId: null })
    },

    openProjectDefaultsSettings(projectId) {
      set({
        settingsTab: 'agent',
        settingsOpen: true,
        settingsFocusProjectId: projectId
      })
    },

    clearSettingsFocusProjectId() {
      set({ settingsFocusProjectId: null })
    },

    setOnboardingOpen(open) {
      set({ onboardingOpen: open })
    },

    setUsageReportOpen(open) {
      set({ usageReportOpen: open })
    },

    setCliHistoryImportOpen(open) {
      set({ cliHistoryImportOpen: open })
    },

    openOrchestrationModal(focusSessionId = null) {
      set({
        orchestrationModalOpen: true,
        orchestrationFocusSessionId: focusSessionId ?? get().activeSessionId
      })
    },

    closeOrchestrationModal() {
      set({ orchestrationModalOpen: false })
    },

    setRunbookModalOpen(open) {
      set({ runbookModalOpen: open })
    },

    openWorktreeManager(projectId) {
      set({ worktreeManagerProjectId: projectId })
    },

    closeWorktreeManager() {
      set({ worktreeManagerProjectId: null })
    },

    openWorktreeDialog(request) {
      set({ worktreeDialogRequest: request })
    },

    closeWorktreeDialog() {
      set({ worktreeDialogRequest: null })
    },

    async refreshProjectWorktrees(projectId, options) {
      const request = generation
      const silent = options?.silent === true
      const includeStatus = options?.includeStatus !== false
      const project = get().projects.find((p) => p.id === projectId)
      if (!project || project.vcsType !== 'git' || typeof deps.transport.listWorktrees !== 'function') {
        const prevList = get().worktreesByProject[projectId]
        if (silent && prevList && prevList.length === 0) {
          return prevList
        }
        set((state) => ({
          worktreesByProject: { ...state.worktreesByProject, [projectId]: [] },
          worktreeLoadingByProject: { ...state.worktreeLoadingByProject, [projectId]: false },
          worktreeErrorByProject: { ...state.worktreeErrorByProject, [projectId]: null }
        }))
        return []
      }
      if (silent && get().worktreeLoadingByProject[projectId]) {
        return get().worktreesByProject[projectId] ?? []
      }
      const seq = (worktreeFetchSeqByProject.get(projectId) ?? 0) + 1
      worktreeFetchSeqByProject.set(projectId, seq)
      if (!silent) {
        set((state) => ({
          worktreeLoadingByProject: { ...state.worktreeLoadingByProject, [projectId]: true },
          worktreeErrorByProject: { ...state.worktreeErrorByProject, [projectId]: null }
        }))
      }
      try {
        const transportOptions =
          options?.includeStatus !== undefined ? { includeStatus: options.includeStatus } : undefined
        const list = await deps.transport.listWorktrees(projectId, transportOptions)
        if (request !== generation || worktreeFetchSeqByProject.get(projectId) !== seq) {
          return list
        }
        const prevList = get().worktreesByProject[projectId]
        const merged = mergeLightweightWorktreeList(prevList, list, includeStatus)
        const unchanged = areWorktreeListsEqual(prevList, merged)
        if (silent && unchanged) {
          return prevList ?? merged
        }
        set((state) => ({
          worktreesByProject: unchanged
            ? state.worktreesByProject
            : { ...state.worktreesByProject, [projectId]: merged },
          ...(silent
            ? {}
            : {
                worktreeLoadingByProject: {
                  ...state.worktreeLoadingByProject,
                  [projectId]: false
                },
                worktreeErrorByProject: { ...state.worktreeErrorByProject, [projectId]: null }
              })
        }))
        if (!unchanged || prevList === undefined) {
          deps.onWorktreesRefreshed?.(projectId, merged)
        }
        return merged
      } catch (err) {
        if (request !== generation || worktreeFetchSeqByProject.get(projectId) !== seq) {
          throw err
        }
        if (!silent) {
          const message = err instanceof Error ? err.message : String(err)
          set((state) => ({
            worktreeLoadingByProject: { ...state.worktreeLoadingByProject, [projectId]: false },
            worktreeErrorByProject: { ...state.worktreeErrorByProject, [projectId]: message }
          }))
        }
        throw err
      }
    },

    async createProjectWorktree(projectId, input) {
      if (typeof deps.transport.createWorktree !== 'function') {
        throw new Error('当前传输层不支持创建 Git Worktree')
      }
      const created = await deps.transport.createWorktree(projectId, input)
      await get()
        .refreshProjectWorktrees(projectId, { includeStatus: true })
        .catch(() => undefined)
      return created
    },

    async removeProjectWorktree(projectId, input) {
      if (typeof deps.transport.removeWorktree !== 'function') {
        throw new Error('当前传输层不支持清理 Git Worktree')
      }
      const result = await deps.transport.removeWorktree(projectId, input)
      deps.onWorktreeRemoved?.(projectId, input.worktreePath)
      await Promise.all([
        get().refreshWorkspace(),
        get()
          .refreshProjectWorktrees(projectId, { includeStatus: true })
          .catch(() => undefined)
      ])
      return result
    },

    async pruneProjectWorktrees(projectId) {
      if (typeof deps.transport.pruneWorktrees !== 'function') {
        throw new Error('当前传输层不支持清理失效 Worktree 记录')
      }
      const result = await deps.transport.pruneWorktrees(projectId)
      for (const prunedPath of result.prunedPaths) {
        deps.onWorktreeRemoved?.(projectId, prunedPath)
      }
      await get()
        .refreshProjectWorktrees(projectId, { includeStatus: true })
        .catch(() => undefined)
      return result
    },

    selectProject(projectId) {
      // Selecting a project NEVER forces creating or opening a session (Invariant #2)
      set({ selectedProjectId: projectId })
    },

    async selectSession(sessionId) {
      const request = generation
      const seq = ++selectSessionSeq
      if (!sessionId) {
        set({ activeSessionId: null })
        return
      }
      const target = get().sessions.find((s) => s.id === sessionId)
      if (!target) return
      const needsUnreadClear = target.unread || target.status === 'completed-unread'
      set((state) => ({
        activeSessionId: sessionId,
        selectedProjectId: target.projectId,
        sessions: needsUnreadClear
          ? state.sessions.map((s) =>
              s.id === sessionId
                ? {
                    ...s,
                    unread: false,
                    status: s.status === 'completed-unread' ? 'idle' : s.status
                  }
                : s
            )
          : state.sessions
      }))
      if (needsUnreadClear) {
        try {
          await deps.transport.updateSession(sessionId, { unread: false })
          if (request !== generation || seq !== selectSessionSeq) return
          await get().refreshWorkspace()
        } catch (err) {
          if (request !== generation || seq !== selectSessionSeq) return
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      }
    },

    setSearchQuery(query) {
      set({ searchQuery: query })
    },

    setActiveTagFilter(tag) {
      set({ activeTagFilter: tag })
    },

    setShowArchived(show) {
      set({ showArchived: show })
    },

    setBatchMode(enabled) {
      const validIds = new Set(get().sessions.map((s) => s.id))
      set({
        batchMode: enabled,
        selectedSessionIds: enabled
          ? pruneSelectedSessionIds(get().selectedSessionIds, validIds)
          : []
      })
    },

    setBatchSelection(sessionIds, enabled) {
      const validIds = new Set(get().sessions.map((s) => s.id))
      set({
        batchMode: enabled,
        selectedSessionIds: enabled ? pruneSelectedSessionIds(sessionIds, validIds) : []
      })
    },

    toggleSessionSelection(sessionId) {
      const cur = get().selectedSessionIds
      const next = cur.includes(sessionId)
        ? cur.filter((id) => id !== sessionId)
        : [...cur, sessionId]
      const validIds = new Set(get().sessions.map((s) => s.id))
      set({ selectedSessionIds: pruneSelectedSessionIds(next, validIds) })
    },

    setSelectedSessionIds(sessionIds) {
      const validIds = new Set(get().sessions.map((s) => s.id))
      set({ selectedSessionIds: pruneSelectedSessionIds(sessionIds, validIds) })
    },

    clearSessionSelection() {
      set({ selectedSessionIds: [] })
    },

    async createProjectGroup(name, color) {
      await deps.transport.createProjectGroup({ name, color })
      await get().refreshWorkspace()
    },

    async updateProjectGroup(id, patch) {
      await deps.transport.updateProjectGroup(id, patch)
      await get().refreshWorkspace()
    },

    async deleteProjectGroup(id) {
      await deps.transport.deleteProjectGroup(id)
      await get().refreshWorkspace()
    },

    async reorderProjectGroups(orderedIds) {
      if (orderedIds.length === 0) return
      const prev = get().projectGroups
      const orderMap = new Map(orderedIds.map((id, idx) => [id, idx]))
      const fallbackStart = orderedIds.length
      let fallbackOffset = 0
      const optimistic = prev.map((g) => {
        const nextOrder = orderMap.get(g.id)
        if (nextOrder !== undefined) return { ...g, sortOrder: nextOrder }
        return { ...g, sortOrder: fallbackStart + fallbackOffset++ }
      })
      set({ projectGroups: optimistic })
      try {
        await deps.transport.reorderProjectGroups(orderedIds)
        await get().refreshWorkspace()
      } catch (err) {
        set({ projectGroups: prev })
        throw err
      }
    },

    async addProject(rootPath, groupId) {
      const request = generation
      const seq = ++projectMutationSeq
      const project = await deps.transport.createProject({ rootPath, groupId })
      await get().refreshWorkspace()
      if (request === generation && seq === projectMutationSeq) {
        set({ selectedProjectId: project.id })
      }
      return project
    },

    async addProjectViaDialog(groupId) {
      const chosen = await deps.transport.pickDirectory()
      if (!chosen) return null
      return get().addProject(chosen, groupId)
    },

    async updateProject(id, patch) {
      await deps.transport.updateProject(id, patch)
      await get().refreshWorkspace()
    },

    async relocateProject(id, nextRootPath, options) {
      if (typeof deps.transport.relocateProject !== 'function') {
        throw new Error('当前传输层不支持修改项目路径')
      }
      const projectSessionIds = get()
        .sessions.filter((s) => s.projectId === id)
        .map((s) => s.id)
      inFlightRelocateProjects.add(id)
      let result: RelocateProjectResult
      try {
        result = await deps.transport.relocateProject(id, nextRootPath, options)
        recentLocalRelocateByProject.set(id, {
          nextRootPath: result.project.rootPath,
          ts: Date.now()
        })
      } finally {
        inFlightRelocateProjects.delete(id)
      }
      deps.onProjectRelocated?.(id, projectSessionIds)
      await get().refreshWorkspace()
      try {
        const latestSettings = await deps.transport.getSettings()
        set({ settings: latestSettings })
      } catch {
        // Ignore transient settings refresh failure after relocate
      }
      if (get().selectedProjectId === id) {
        deps.onProjectRelocatedRefreshed?.(id)
      }
      return result
    },

    async handleProjectRelocatedEvent(projectId, nextRootPath) {
      if (inFlightRelocateProjects.has(projectId)) {
        return
      }
      const recent = recentLocalRelocateByProject.get(projectId)
      if (recent && recent.nextRootPath === nextRootPath && Date.now() - recent.ts < 2000) {
        recentLocalRelocateByProject.delete(projectId)
        return
      }
      const projectSessionIds = get()
        .sessions.filter((s) => s.projectId === projectId)
        .map((s) => s.id)
      deps.onProjectRelocated?.(projectId, projectSessionIds)
      try {
        await get().refreshWorkspace()
        if (get().selectedProjectId === projectId) {
          deps.onProjectRelocatedRefreshed?.(projectId)
        }
      } catch {
        // Ignore transient refresh failures on broadcast
      }
    },

    async deleteProject(id) {
      const removedSessionIdsList = get()
        .sessions.filter((s) => s.projectId === id)
        .map((s) => s.id)
      await deps.transport.deleteProject(id)
      worktreeFetchSeqByProject.delete(id)
      set((state) => {
        const removedSessionIds = new Set([
          ...removedSessionIdsList,
          ...state.sessions.filter((s) => s.projectId === id).map((s) => s.id)
        ])
        const nextWorktrees = { ...state.worktreesByProject }
        const nextWtLoading = { ...state.worktreeLoadingByProject }
        const nextWtError = { ...state.worktreeErrorByProject }
        delete nextWorktrees[id]
        delete nextWtLoading[id]
        delete nextWtError[id]
        return {
          selectedSessionIds: state.selectedSessionIds.filter((sid) => !removedSessionIds.has(sid)),
          worktreesByProject: nextWorktrees,
          worktreeLoadingByProject: nextWtLoading,
          worktreeErrorByProject: nextWtError,
          worktreeManagerProjectId:
            state.worktreeManagerProjectId === id ? null : state.worktreeManagerProjectId,
          worktreeDialogRequest:
            state.worktreeDialogRequest?.projectId === id ? null : state.worktreeDialogRequest
        }
      })
      deps.onProjectDeleted?.(id, removedSessionIdsList)
      await get().refreshWorkspace()
    },

    async reorderProjects(items) {
      if (items.length === 0) return
      const prev = get().projects
      const patchMap = new Map(items.map((item) => [item.id, item]))
      const optimistic = prev.map((p) => {
        const patch = patchMap.get(p.id)
        return patch ? { ...p, groupId: patch.groupId, sortOrder: patch.sortOrder } : p
      })
      set({ projects: optimistic })
      try {
        await deps.transport.reorderProjects(items)
        await get().refreshWorkspace()
      } catch (err) {
        set({ projects: prev })
        throw err
      }
    },

    async createSessionGroup(projectId, name) {
      await deps.transport.createSessionGroup({ projectId, name })
      await get().refreshWorkspace()
    },

    async updateSessionGroup(id, patch) {
      await deps.transport.updateSessionGroup(id, patch)
      await get().refreshWorkspace()
    },

    async deleteSessionGroup(id) {
      await deps.transport.deleteSessionGroup(id)
      await get().refreshWorkspace()
    },

    async reorderSessionGroups(projectId, orderedIds) {
      if (orderedIds.length === 0) return
      const prev = get().sessionGroups
      const orderMap = new Map(orderedIds.map((id, idx) => [id, idx]))
      const fallbackStart = orderedIds.length
      let fallbackOffset = 0
      const optimistic = prev.map((g) => {
        if (g.projectId !== projectId) return g
        const nextOrder = orderMap.get(g.id)
        if (nextOrder !== undefined) return { ...g, sortOrder: nextOrder }
        return { ...g, sortOrder: fallbackStart + fallbackOffset++ }
      })
      set({ sessionGroups: optimistic })
      try {
        await deps.transport.reorderSessionGroups(projectId, orderedIds)
        await get().refreshWorkspace()
      } catch (err) {
        set({ sessionGroups: prev })
        throw err
      }
    },

    async createSession(input) {
      const request = generation
      const seq = ++sessionCreateSeq
      const startSelectSeq = selectSessionSeq
      const session = await deps.transport.createSession(input)
      await get().refreshWorkspace()
      if (input.worktree?.mode === 'create' || session.worktreePath) {
        void get()
          .refreshProjectWorktrees(session.projectId, { includeStatus: false })
          .catch(() => undefined)
      }
      if (
        request === generation &&
        seq === sessionCreateSeq &&
        selectSessionSeq === startSelectSeq
      ) {
        set({ selectedProjectId: session.projectId, activeSessionId: session.id })
      }
      return session
    },

    async switchEmptySessionEngine(sessionId, targetEngine) {
      if (!deps.transport.switchEmptySessionEngine) {
        throw new Error('当前传输层不支持空会话切换引擎')
      }
      const updated = await deps.transport.switchEmptySessionEngine(sessionId, targetEngine)
      await get().refreshWorkspace()
      return updated
    },

    async updateSession(id, patch) {
      await deps.transport.updateSession(id, patch)
      await get().refreshWorkspace()
    },

    async reorderSessions(items) {
      if (items.length === 0) return
      const prev = get().sessions
      const patchMap = new Map(items.map((item) => [item.id, item]))
      const optimistic = prev.map((s) => {
        const patch = patchMap.get(s.id)
        return patch ? { ...s, groupId: patch.groupId, sortOrder: patch.sortOrder } : s
      })
      set({ sessions: optimistic })
      try {
        await deps.transport.reorderSessions(items)
        await get().refreshWorkspace()
      } catch (err) {
        set({ sessions: prev })
        throw err
      }
    },

    async runBatchAction(action, overrideSessionIds) {
      const validIds = new Set(get().sessions.map((s) => s.id))
      const rawIds = overrideSessionIds ?? get().selectedSessionIds
      const ids = pruneSelectedSessionIds(rawIds, validIds)
      if (ids.length === 0) return
      await deps.transport.batchSessions({ ...action, sessionIds: ids })
      const executed = new Set(ids)
      set((state) => ({
        selectedSessionIds: state.selectedSessionIds.filter((id) => !executed.has(id))
      }))
      await get().refreshWorkspace()
    },

    async runBatchTags(action, tags, overrideSessionIds) {
      const cleanTags = [...new Set(tags.map((t) => t.trim()).filter(Boolean))]
      if (cleanTags.length === 0) return
      const validIds = new Set(get().sessions.map((s) => s.id))
      const rawIds = overrideSessionIds ?? get().selectedSessionIds
      const ids = pruneSelectedSessionIds(rawIds, validIds)
      if (ids.length === 0) return
      for (const tag of cleanTags) {
        await deps.transport.batchSessions({ action, tag, sessionIds: ids })
      }
      const executed = new Set(ids)
      set((state) => ({
        selectedSessionIds: state.selectedSessionIds.filter((id) => !executed.has(id))
      }))
      await get().refreshWorkspace()
    },

    async deleteSession(id) {
      await deps.transport.deleteSession(id)
      set((state) => ({
        selectedSessionIds: state.selectedSessionIds.filter((sid) => sid !== id)
      }))
      await get().refreshWorkspace()
    }
  }))
}
