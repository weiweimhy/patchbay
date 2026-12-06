import { create } from 'zustand'
import type { EngineId, UnifiedMode } from '@shared/events'
import type {
  EnvironmentProbeResult,
  PatchbaySettings,
  Project,
  ProjectGroup,
  Session,
  SessionBatchAction,
  SessionGroup
} from '@shared/types'
import { getTransportMode, transport } from '../transport/ElectronIpcTransport'
import { shouldShowOnboarding } from '../utils/onboardingHelpers'

export type SettingsTabId = 'general' | 'context' | 'usage' | 'cache' | 'remote'

interface WorkspaceState {
  projectGroups: ProjectGroup[]
  projects: Project[]
  sessionGroups: SessionGroup[]
  sessions: Session[]
  selectedProjectId: string | null
  activeSessionId: string | null
  searchQuery: string
  activeTagFilter: string | null
  showArchived: boolean
  batchMode: boolean
  selectedSessionIds: string[]
  settings: PatchbaySettings | null
  probe: EnvironmentProbeResult | null
  settingsOpen: boolean
  settingsTab: SettingsTabId
  onboardingOpen: boolean
  usageReportOpen: boolean
  loading: boolean
  error: string | null

  bootstrap(): Promise<void>
  reset(): void
  refreshWorkspace(): Promise<void>
  refreshProbe(): Promise<void>
  updateSettings(patch: Partial<PatchbaySettings>): Promise<void>
  setSettingsOpen(open: boolean): void
  setSettingsTab(tab: SettingsTabId): void
  openSettingsTab(tab: SettingsTabId): void
  setOnboardingOpen(open: boolean): void
  setUsageReportOpen(open: boolean): void

  selectProject(projectId: string | null): void
  selectSession(sessionId: string | null): Promise<void>
  setSearchQuery(query: string): void
  setActiveTagFilter(tag: string | null): void
  setShowArchived(show: boolean): void
  setBatchMode(enabled: boolean): void
  toggleSessionSelection(sessionId: string): void
  clearSessionSelection(): void

  createProjectGroup(name: string, color?: string): Promise<void>
  updateProjectGroup(
    id: string,
    patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>>
  ): Promise<void>
  deleteProjectGroup(id: string): Promise<void>

  addProject(rootPath: string, groupId?: string | null): Promise<Project>
  addProjectViaDialog(groupId?: string | null): Promise<Project | null>
  updateProject(
    id: string,
    patch: Partial<Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine'>>
  ): Promise<void>
  deleteProject(id: string): Promise<void>
  reorderProjects(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): Promise<void>

  createSessionGroup(projectId: string, name: string): Promise<void>
  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed'>>
  ): Promise<void>
  deleteSessionGroup(id: string): Promise<void>

  createSession(input: {
    projectId: string
    groupId?: string | null
    title?: string
    engine: EngineId
    model?: string | null
    mode?: UnifiedMode
  }): Promise<Session>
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
    >
  ): Promise<void>
  reorderSessions(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): Promise<void>
  runBatchAction(action: Omit<SessionBatchAction, 'sessionIds'>): Promise<void>
  deleteSession(id: string): Promise<void>
}

let generation = 0
export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  projectGroups: [],
  projects: [],
  sessionGroups: [],
  sessions: [],
  selectedProjectId: null,
  activeSessionId: null,
  searchQuery: '',
  activeTagFilter: null,
  showArchived: false,
  batchMode: false,
  selectedSessionIds: [],
  settings: null,
  probe: null,
  settingsOpen: false,
  settingsTab: 'general',
  onboardingOpen: false,
  usageReportOpen: false,
  loading: false,
  error: null,

  reset() {
    generation++
    set({
      projectGroups: [],
      projects: [],
      sessionGroups: [],
      sessions: [],
      selectedProjectId: null,
      activeSessionId: null,
      searchQuery: '',
      activeTagFilter: null,
      showArchived: false,
      batchMode: false,
      selectedSessionIds: [],
      settings: null,
      probe: null,
      settingsOpen: false,
      settingsTab: 'general',
      onboardingOpen: false,
      usageReportOpen: false,
      loading: false,
      error: null
    })
  },

  async bootstrap() {
    const request = ++generation
    set({ loading: true, error: null })
    try {
      const [ws, settings, probe] = await Promise.all([
        transport.getWorkspace(),
        transport.getSettings(),
        transport.probeEnvironment()
      ])
      if (request !== generation) return
      const firstProjectId = ws.projects[0]?.id ?? null
      const isLocalMode = getTransportMode() === 'local-ipc'
      const openOnboarding = isLocalMode && shouldShowOnboarding(settings, ws.projects.length)
      let effectiveSettings = settings
      if (isLocalMode && ws.projects.length > 0 && !settings.onboardingCompleted) {
        try {
          effectiveSettings = await transport.updateSettings({ onboardingCompleted: true })
        } catch {
          effectiveSettings = { ...settings, onboardingCompleted: true }
        }
      }
      if (request !== generation) return
      const selectedProjectId = ws.projects.some(p => p.id === get().selectedProjectId) ? get().selectedProjectId : firstProjectId
      set({
        projectGroups: ws.projectGroups,
        projects: ws.projects,
        sessionGroups: ws.sessionGroups,
        sessions: ws.sessions,
        selectedProjectId,
        activeSessionId: ws.sessions.some(s => s.id === get().activeSessionId && ws.projects.some(p => p.id === s.projectId)) ? get().activeSessionId : null,
        settings: effectiveSettings,
        probe,
        onboardingOpen: openOnboarding,
        loading: false
      })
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
    const ws = await transport.getWorkspace()
    if (request !== generation) return
    const currentProjectId = get().selectedProjectId
    const stillHasProject = ws.projects.some((p) => p.id === currentProjectId)
    const currentSessionId = get().activeSessionId
    const stillHasSession = ws.sessions.some((s) => s.id === currentSessionId)
    set({
      projectGroups: ws.projectGroups,
      projects: ws.projects,
      sessionGroups: ws.sessionGroups,
      sessions: ws.sessions,
      selectedProjectId: stillHasProject ? currentProjectId : ws.projects[0]?.id ?? null,
      activeSessionId: stillHasSession ? currentSessionId : null
    })
  },

  async refreshProbe() {
    const probe = await transport.probeEnvironment()
    set({ probe })
  },

  async updateSettings(patch) {
    const settings = await transport.updateSettings(patch)
    set({ settings })
  },

  setSettingsOpen(open) {
    set({ settingsOpen: open })
  },

  setSettingsTab(tab) {
    set({ settingsTab: tab })
  },

  openSettingsTab(tab) {
    set({ settingsTab: tab, settingsOpen: true })
  },

  setOnboardingOpen(open) {
    set({ onboardingOpen: open })
  },

  setUsageReportOpen(open) {
    set({ usageReportOpen: open })
  },

  selectProject(projectId) {
    // Selecting a project NEVER forces creating or opening a session (Invariant #2)
    set({ selectedProjectId: projectId })
  },

  async selectSession(sessionId) {
    if (!sessionId) {
      set({ activeSessionId: null })
      return
    }
    const target = get().sessions.find((s) => s.id === sessionId)
    if (!target) return
    set({
      activeSessionId: sessionId,
      selectedProjectId: target.projectId
    })
    if (target.unread || target.status === 'completed-unread') {
      await transport.updateSession(sessionId, { unread: false })
      await get().refreshWorkspace()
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
    set({ batchMode: enabled, selectedSessionIds: enabled ? get().selectedSessionIds : [] })
  },

  toggleSessionSelection(sessionId) {
    const cur = get().selectedSessionIds
    const next = cur.includes(sessionId) ? cur.filter((id) => id !== sessionId) : [...cur, sessionId]
    set({ selectedSessionIds: next })
  },

  clearSessionSelection() {
    set({ selectedSessionIds: [] })
  },

  async createProjectGroup(name, color) {
    await transport.createProjectGroup({ name, color })
    await get().refreshWorkspace()
  },

  async updateProjectGroup(id, patch) {
    await transport.updateProjectGroup(id, patch)
    await get().refreshWorkspace()
  },

  async deleteProjectGroup(id) {
    await transport.deleteProjectGroup(id)
    await get().refreshWorkspace()
  },

  async addProject(rootPath, groupId) {
    const project = await transport.createProject({ rootPath, groupId })
    await get().refreshWorkspace()
    set({ selectedProjectId: project.id })
    return project
  },

  async addProjectViaDialog(groupId) {
    const chosen = await transport.pickDirectory()
    if (!chosen) return null
    return get().addProject(chosen, groupId)
  },

  async updateProject(id, patch) {
    await transport.updateProject(id, patch)
    await get().refreshWorkspace()
  },

  async deleteProject(id) {
    await transport.deleteProject(id)
    await get().refreshWorkspace()
  },

  async reorderProjects(items) {
    await transport.reorderProjects(items)
    await get().refreshWorkspace()
  },

  async createSessionGroup(projectId, name) {
    await transport.createSessionGroup({ projectId, name })
    await get().refreshWorkspace()
  },

  async updateSessionGroup(id, patch) {
    await transport.updateSessionGroup(id, patch)
    await get().refreshWorkspace()
  },

  async deleteSessionGroup(id) {
    await transport.deleteSessionGroup(id)
    await get().refreshWorkspace()
  },

  async createSession(input) {
    const session = await transport.createSession(input)
    await get().refreshWorkspace()
    set({ selectedProjectId: session.projectId, activeSessionId: session.id })
    return session
  },

  async updateSession(id, patch) {
    await transport.updateSession(id, patch)
    await get().refreshWorkspace()
  },

  async reorderSessions(items) {
    await transport.reorderSessions(items)
    await get().refreshWorkspace()
  },

  async runBatchAction(action) {
    const ids = get().selectedSessionIds
    if (ids.length === 0) return
    await transport.batchSessions({ ...action, sessionIds: ids })
    set({ selectedSessionIds: [] })
    await get().refreshWorkspace()
  },

  async deleteSession(id) {
    await transport.deleteSession(id)
    await get().refreshWorkspace()
  }
}))
