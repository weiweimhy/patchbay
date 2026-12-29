import type { EventEnvelope, TerminalEvent } from '@shared/events'
import type { VcsKind } from '@shared/types'
import { classifySessionDiffRefreshTrigger } from './chatPaneHelpers'

export const VCS_VISIBLE_POLL_BASE_MS = 4_000
export const VCS_VISIBLE_POLL_MAX_MS = 30_000
export const VCS_POLL_DURATION_MULTIPLIER = 6
export const VCS_POLL_FRESH_SKIP_MS = 2_500

export const WT_SELECTED_POLL_BASE_MS = 6_000
export const WT_ALL_PROJECTS_SWEEP_MS = 15_000
export const WT_VISIBLE_POLL_MAX_MS = 30_000
export const WT_SWEEP_CONCURRENCY = 2

export const FOCUS_COALESCE_MS = 1_500
export const SESSION_IMMEDIATE_COALESCE_MS = 150
export const SESSION_TOOL_VCS_DEBOUNCE_MS = 500
export const SESSION_TOOL_WT_DEBOUNCE_MS = 1_000
export const SESSION_META_WT_DEBOUNCE_MS = 300

export const TERMINAL_DATA_DEBOUNCE_MS = 900
export const TERMINAL_DATA_MAX_WAIT_MS = 4_000
export const TERMINAL_EXIT_COALESCE_MS = 150

export interface VcsLiveSyncProjectInfo {
  id: string
  vcsType: VcsKind
  rootPathMissing?: boolean
}

export interface VcsLiveSyncSessionInfo {
  id: string
  projectId: string
}

export interface VcsLiveSyncDeps {
  getSelectedProjectId: () => string | null
  getProjects: () => readonly VcsLiveSyncProjectInfo[]
  getSessions: () => readonly VcsLiveSyncSessionInfo[]
  isConnectionReady: () => boolean
  isDocumentVisible: () => boolean
  refreshVcsStatus: (projectId: string) => Promise<void>
  refreshProjectWorktrees: (
    projectId: string,
    options?: { includeStatus?: boolean; silent?: boolean }
  ) => Promise<unknown>
  now?: () => number
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
}

export interface VcsLiveSyncController {
  start(): void
  dispose(): void
  notifyScopeChanged(): void
  notifyFocusOrVisible(): void
  notifyVisibilityHidden(): void
  notifySessionEvent(envelope: EventEnvelope): void
  notifyTerminalEvent(event: TerminalEvent): void
}

export function computeAdaptivePollDelay(
  baseMs: number,
  lastDurationMs: number,
  maxMs: number,
  multiplier = VCS_POLL_DURATION_MULTIPLIER
): number {
  const scaled = Math.max(baseMs, Math.round(Math.max(0, lastDurationMs) * multiplier))
  return Math.min(maxMs, scaled)
}

export function createVcsLiveSyncController(deps: VcsLiveSyncDeps): VcsLiveSyncController {
  const now = deps.now ?? (() => Date.now())
  const setTimer = deps.setTimeoutFn ?? setTimeout
  const clearTimer = deps.clearTimeoutFn ?? clearTimeout

  let disposed = false
  let started = false
  let lastFocusRefreshAt = 0

  const vcsInFlightByProject = new Set<string>()
  const vcsPendingByProject = new Set<string>()
  const vcsLastFinishedAtByProject = new Map<string, number>()
  const vcsLastDurationMsByProject = new Map<string, number>()
  const vcsDebounceTimerByProject = new Map<string, ReturnType<typeof setTimeout>>()

  const wtInFlightByProject = new Set<string>()
  const wtPendingByProject = new Set<string>()
  const wtLastFinishedAtByProject = new Map<string, number>()
  const wtLastDurationMsByProject = new Map<string, number>()
  const wtDebounceTimerByProject = new Map<string, ReturnType<typeof setTimeout>>()

  const terminalDataTimerByProject = new Map<string, ReturnType<typeof setTimeout>>()
  const terminalMaxWaitTimerByProject = new Map<string, ReturnType<typeof setTimeout>>()

  let vcsPollTimer: ReturnType<typeof setTimeout> | null = null
  let wtSelectedPollTimer: ReturnType<typeof setTimeout> | null = null
  let wtSweepPollTimer: ReturnType<typeof setTimeout> | null = null

  const findProject = (projectId: string | null): VcsLiveSyncProjectInfo | null => {
    if (!projectId) return null
    return deps.getProjects().find((p) => p.id === projectId) ?? null
  }

  const getEligibleGitProjects = (): VcsLiveSyncProjectInfo[] => {
    const selectedId = deps.getSelectedProjectId()
    const eligible = deps
      .getProjects()
      .filter((p) => p.vcsType === 'git' && !p.rootPathMissing)
    if (!selectedId) return eligible
    eligible.sort((a, b) => (a.id === selectedId ? -1 : b.id === selectedId ? 1 : 0))
    return eligible
  }

  const runVcsRefresh = (projectId: string): Promise<void> => {
    if (disposed || !deps.isConnectionReady()) return Promise.resolve()
    const project = findProject(projectId)
    if (!project || project.vcsType === 'none' || project.rootPathMissing) {
      return Promise.resolve()
    }
    if (vcsInFlightByProject.has(projectId)) {
      vcsPendingByProject.add(projectId)
      return Promise.resolve()
    }
    vcsInFlightByProject.add(projectId)
    const startedAt = now()
    return deps
      .refreshVcsStatus(projectId)
      .catch(() => undefined)
      .finally(() => {
        vcsInFlightByProject.delete(projectId)
        const finishedAt = now()
        vcsLastFinishedAtByProject.set(projectId, finishedAt)
        vcsLastDurationMsByProject.set(projectId, Math.max(0, finishedAt - startedAt))
        if (!disposed && vcsPendingByProject.delete(projectId)) {
          void runVcsRefresh(projectId)
        }
      })
  }

  const runWorktreeRefresh = (projectId: string): Promise<void> => {
    if (disposed || !deps.isConnectionReady()) return Promise.resolve()
    const project = findProject(projectId)
    if (!project || project.vcsType !== 'git' || project.rootPathMissing) {
      return Promise.resolve()
    }
    if (wtInFlightByProject.has(projectId)) {
      wtPendingByProject.add(projectId)
      return Promise.resolve()
    }
    wtInFlightByProject.add(projectId)
    const startedAt = now()
    return deps
      .refreshProjectWorktrees(projectId, { includeStatus: false, silent: true })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        wtInFlightByProject.delete(projectId)
        const finishedAt = now()
        wtLastFinishedAtByProject.set(projectId, finishedAt)
        wtLastDurationMsByProject.set(projectId, Math.max(0, finishedAt - startedAt))
        if (!disposed && wtPendingByProject.delete(projectId)) {
          void runWorktreeRefresh(projectId)
        }
      })
  }

  const sweepGitWorktrees = async (projects: readonly VcsLiveSyncProjectInfo[]): Promise<void> => {
    if (disposed || projects.length === 0 || !deps.isConnectionReady()) return
    const limit = Math.min(WT_SWEEP_CONCURRENCY, projects.length)
    let cursor = 0
    const runWorker = async (): Promise<void> => {
      while (!disposed && deps.isConnectionReady()) {
        const idx = cursor++
        if (idx >= projects.length) return
        const target = projects[idx]
        if (target) {
          await runWorktreeRefresh(target.id)
        }
      }
    }
    await Promise.all(Array.from({ length: limit }, () => runWorker()))
  }

  const scheduleVcsDebounce = (projectId: string, delayMs: number): void => {
    if (disposed) return
    const existing = vcsDebounceTimerByProject.get(projectId)
    if (existing !== undefined) {
      clearTimer(existing)
    }
    const timer = setTimer(() => {
      vcsDebounceTimerByProject.delete(projectId)
      void runVcsRefresh(projectId)
    }, delayMs)
    vcsDebounceTimerByProject.set(projectId, timer)
  }

  const scheduleWorktreeDebounce = (projectId: string, delayMs: number): void => {
    if (disposed) return
    const existing = wtDebounceTimerByProject.get(projectId)
    if (existing !== undefined) {
      clearTimer(existing)
    }
    const timer = setTimer(() => {
      wtDebounceTimerByProject.delete(projectId)
      void runWorktreeRefresh(projectId)
    }, delayMs)
    wtDebounceTimerByProject.set(projectId, timer)
  }

  const clearTerminalTimers = (projectId: string): void => {
    const dataTimer = terminalDataTimerByProject.get(projectId)
    if (dataTimer !== undefined) {
      clearTimer(dataTimer)
      terminalDataTimerByProject.delete(projectId)
    }
    const maxTimer = terminalMaxWaitTimerByProject.get(projectId)
    if (maxTimer !== undefined) {
      clearTimer(maxTimer)
      terminalMaxWaitTimerByProject.delete(projectId)
    }
  }

  const clearPollingTimers = (): void => {
    if (vcsPollTimer !== null) {
      clearTimer(vcsPollTimer)
      vcsPollTimer = null
    }
    if (wtSelectedPollTimer !== null) {
      clearTimer(wtSelectedPollTimer)
      wtSelectedPollTimer = null
    }
    if (wtSweepPollTimer !== null) {
      clearTimer(wtSweepPollTimer)
      wtSweepPollTimer = null
    }
  }

  const scheduleNextVcsPoll = (): void => {
    if (disposed || !started || !deps.isDocumentVisible() || !deps.isConnectionReady()) return
    if (vcsPollTimer !== null) {
      clearTimer(vcsPollTimer)
      vcsPollTimer = null
    }
    const selectedId = deps.getSelectedProjectId()
    const lastDuration = selectedId ? (vcsLastDurationMsByProject.get(selectedId) ?? 0) : 0
    const delay = computeAdaptivePollDelay(
      VCS_VISIBLE_POLL_BASE_MS,
      lastDuration,
      VCS_VISIBLE_POLL_MAX_MS
    )
    vcsPollTimer = setTimer(() => {
      vcsPollTimer = null
      if (disposed || !started || !deps.isDocumentVisible() || !deps.isConnectionReady()) return
      const currentId = deps.getSelectedProjectId()
      const project = findProject(currentId)
      if (!project || project.vcsType === 'none' || project.rootPathMissing) {
        scheduleNextVcsPoll()
        return
      }
      const lastFinished = vcsLastFinishedAtByProject.get(project.id) ?? 0
      if (now() - lastFinished < VCS_POLL_FRESH_SKIP_MS) {
        scheduleNextVcsPoll()
        return
      }
      void runVcsRefresh(project.id).finally(() => {
        scheduleNextVcsPoll()
      })
    }, delay)
  }

  const scheduleNextSelectedWtPoll = (): void => {
    if (disposed || !started || !deps.isDocumentVisible() || !deps.isConnectionReady()) return
    if (wtSelectedPollTimer !== null) {
      clearTimer(wtSelectedPollTimer)
      wtSelectedPollTimer = null
    }
    const selectedId = deps.getSelectedProjectId()
    const lastDuration = selectedId ? (wtLastDurationMsByProject.get(selectedId) ?? 0) : 0
    const delay = computeAdaptivePollDelay(
      WT_SELECTED_POLL_BASE_MS,
      lastDuration,
      WT_VISIBLE_POLL_MAX_MS
    )
    wtSelectedPollTimer = setTimer(() => {
      wtSelectedPollTimer = null
      if (disposed || !started || !deps.isDocumentVisible() || !deps.isConnectionReady()) return
      const currentId = deps.getSelectedProjectId()
      const project = findProject(currentId)
      if (!project || project.vcsType !== 'git' || project.rootPathMissing) {
        scheduleNextSelectedWtPoll()
        return
      }
      const lastFinished = wtLastFinishedAtByProject.get(project.id) ?? 0
      if (now() - lastFinished < VCS_POLL_FRESH_SKIP_MS) {
        scheduleNextSelectedWtPoll()
        return
      }
      void runWorktreeRefresh(project.id).finally(() => {
        scheduleNextSelectedWtPoll()
      })
    }, delay)
  }

  const scheduleNextWtSweepPoll = (): void => {
    if (disposed || !started || !deps.isDocumentVisible() || !deps.isConnectionReady()) return
    if (wtSweepPollTimer !== null) {
      clearTimer(wtSweepPollTimer)
      wtSweepPollTimer = null
    }
    let maxDuration = 0
    for (const d of wtLastDurationMsByProject.values()) {
      if (d > maxDuration) maxDuration = d
    }
    const delay = computeAdaptivePollDelay(
      WT_ALL_PROJECTS_SWEEP_MS,
      maxDuration,
      WT_VISIBLE_POLL_MAX_MS
    )
    wtSweepPollTimer = setTimer(() => {
      wtSweepPollTimer = null
      if (disposed || !started || !deps.isDocumentVisible() || !deps.isConnectionReady()) return
      const selectedId = deps.getSelectedProjectId()
      const others = getEligibleGitProjects().filter((p) => p.id !== selectedId)
      if (others.length === 0) {
        scheduleNextWtSweepPoll()
        return
      }
      void sweepGitWorktrees(others).finally(() => {
        scheduleNextWtSweepPoll()
      })
    }, delay)
  }

  const ensurePollingActive = (): void => {
    if (disposed || !started) return
    if (!deps.isDocumentVisible() || !deps.isConnectionReady()) {
      clearPollingTimers()
      return
    }
    if (vcsPollTimer === null) scheduleNextVcsPoll()
    if (wtSelectedPollTimer === null) scheduleNextSelectedWtPoll()
    if (wtSweepPollTimer === null) scheduleNextWtSweepPoll()
  }

  const triggerTerminalRefresh = (projectId: string): void => {
    clearTerminalTimers(projectId)
    const project = findProject(projectId)
    if (!project || project.vcsType === 'none' || project.rootPathMissing) return
    if (projectId === deps.getSelectedProjectId()) {
      void runVcsRefresh(projectId)
    }
    if (project.vcsType === 'git') {
      void runWorktreeRefresh(projectId)
    }
  }

  return {
    start() {
      if (disposed || started) return
      started = true
      ensurePollingActive()
    },

    dispose() {
      if (disposed) return
      disposed = true
      started = false
      clearPollingTimers()
      for (const timer of vcsDebounceTimerByProject.values()) clearTimer(timer)
      vcsDebounceTimerByProject.clear()
      for (const timer of wtDebounceTimerByProject.values()) clearTimer(timer)
      wtDebounceTimerByProject.clear()
      for (const timer of terminalDataTimerByProject.values()) clearTimer(timer)
      terminalDataTimerByProject.clear()
      for (const timer of terminalMaxWaitTimerByProject.values()) clearTimer(timer)
      terminalMaxWaitTimerByProject.clear()
      vcsPendingByProject.clear()
      wtPendingByProject.clear()
    },

    notifyScopeChanged() {
      if (disposed) return
      if (!deps.isConnectionReady()) {
        clearPollingTimers()
        return
      }
      const selectedId = deps.getSelectedProjectId()
      const project = findProject(selectedId)
      if (project && !project.rootPathMissing) {
        if (project.vcsType !== 'none') {
          void runVcsRefresh(project.id)
        }
        if (project.vcsType === 'git') {
          void runWorktreeRefresh(project.id)
        }
      }
      ensurePollingActive()
    },

    notifyFocusOrVisible() {
      if (disposed) return
      if (!deps.isDocumentVisible() || !deps.isConnectionReady()) {
        clearPollingTimers()
        return
      }
      ensurePollingActive()
      const currentNow = now()
      if (currentNow - lastFocusRefreshAt < FOCUS_COALESCE_MS) {
        return
      }
      lastFocusRefreshAt = currentNow

      const selectedId = deps.getSelectedProjectId()
      const selectedProject = findProject(selectedId)
      if (selectedProject && selectedProject.vcsType !== 'none' && !selectedProject.rootPathMissing) {
        void runVcsRefresh(selectedProject.id)
      }
      void sweepGitWorktrees(getEligibleGitProjects())
    },

    notifyVisibilityHidden() {
      clearPollingTimers()
    },

    notifySessionEvent(envelope) {
      if (disposed || !deps.isConnectionReady()) return
      const session = deps.getSessions().find((s) => s.id === envelope.sessionId)
      const projectId =
        session?.projectId ??
        (envelope.event.type === 'session.meta' ? deps.getSelectedProjectId() : null)
      const project = findProject(projectId)
      if (!project || project.vcsType === 'none' || project.rootPathMissing) return

      if (envelope.event.type === 'session.meta') {
        if (project.vcsType === 'git') {
          scheduleWorktreeDebounce(project.id, SESSION_META_WT_DEBOUNCE_MS)
        }
        return
      }

      const trigger = classifySessionDiffRefreshTrigger(envelope.event)
      if (!trigger) return

      const isSelected = project.id === deps.getSelectedProjectId()
      if (trigger === 'immediate') {
        if (isSelected) {
          scheduleVcsDebounce(project.id, SESSION_IMMEDIATE_COALESCE_MS)
        }
        if (project.vcsType === 'git') {
          scheduleWorktreeDebounce(project.id, SESSION_IMMEDIATE_COALESCE_MS)
        }
        return
      }

      if (isSelected) {
        scheduleVcsDebounce(project.id, SESSION_TOOL_VCS_DEBOUNCE_MS)
      }
      if (project.vcsType === 'git') {
        scheduleWorktreeDebounce(project.id, SESSION_TOOL_WT_DEBOUNCE_MS)
      }
    },

    notifyTerminalEvent(event) {
      if (disposed || !deps.isConnectionReady()) return
      const project = findProject(event.projectId)
      if (!project || project.vcsType === 'none' || project.rootPathMissing) return

      if (event.type === 'exit') {
        clearTerminalTimers(project.id)
        if (project.id === deps.getSelectedProjectId()) {
          scheduleVcsDebounce(project.id, TERMINAL_EXIT_COALESCE_MS)
        }
        if (project.vcsType === 'git') {
          scheduleWorktreeDebounce(project.id, TERMINAL_EXIT_COALESCE_MS)
        }
        return
      }

      // Trailing debounce + max-wait for interactive shell output so `git commit` / `git worktree`
      // refreshes within ~1s after output settles without spamming during long streaming builds.
      const prevDataTimer = terminalDataTimerByProject.get(project.id)
      if (prevDataTimer !== undefined) {
        clearTimer(prevDataTimer)
      }
      const nextDataTimer = setTimer(() => {
        triggerTerminalRefresh(project.id)
      }, TERMINAL_DATA_DEBOUNCE_MS)
      terminalDataTimerByProject.set(project.id, nextDataTimer)

      if (!terminalMaxWaitTimerByProject.has(project.id)) {
        const maxTimer = setTimer(() => {
          triggerTerminalRefresh(project.id)
        }, TERMINAL_DATA_MAX_WAIT_MS)
        terminalMaxWaitTimerByProject.set(project.id, maxTimer)
      }
    }
  }
}
