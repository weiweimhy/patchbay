import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GIT_NON_INTERACTIVE_ENV,
  GIT_READ_ONLY_ENV,
  isGitMutatingArgs
} from '@core/vcs/GitProvider'
import type { EventEnvelope, TerminalEvent } from '@shared/events'
import type { Project, Session, VcsFileStatus, WorktreeInfo } from '@shared/types'
import {
  computeAdaptivePollDelay,
  createVcsLiveSyncController,
  FOCUS_COALESCE_MS,
  SESSION_IMMEDIATE_COALESCE_MS,
  SESSION_META_WT_DEBOUNCE_MS,
  SESSION_TOOL_VCS_DEBOUNCE_MS,
  SESSION_TOOL_WT_DEBOUNCE_MS,
  TERMINAL_DATA_DEBOUNCE_MS,
  TERMINAL_DATA_MAX_WAIT_MS,
  TERMINAL_EXIT_COALESCE_MS,
  VCS_VISIBLE_POLL_BASE_MS,
  VCS_VISIBLE_POLL_MAX_MS,
  WT_ALL_PROJECTS_SWEEP_MS,
  WT_SELECTED_POLL_BASE_MS
} from '@renderer/utils/vcsLiveSync'
import { createWorkspaceStore } from '@renderer/utils/workspaceStoreFactory'

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-git',
    groupId: null,
    name: 'DemoRepo',
    rootPath: 'D:\\repo',
    vcsType: 'git',
    sortOrder: 0,
    defaultEngine: 'agy',
    defaultModel: null,
    defaultMode: null,
    createdAt: 1,
    ...overrides
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    projectId: 'proj-git',
    groupId: null,
    sortOrder: 0,
    title: 'Session 1',
    engine: 'agy',
    externalSessionId: null,
    model: 'gemini-pro',
    mode: 'auto',
    status: 'idle',
    unread: false,
    pinned: false,
    neverExpire: false,
    tags: [],
    createdAt: 1,
    lastActiveAt: 1,
    archivedAt: null,
    parentSessionId: null,
    handoffPath: null,
    ...overrides
  }
}

function makeWorktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path: 'D:\\repo',
    head: 'abc1234',
    branch: 'main',
    detached: false,
    bare: false,
    isMain: true,
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    missing: false,
    dirtyCount: 0,
    ahead: null,
    behind: null,
    baseRef: null,
    mergeStatus: 'unknown',
    ...overrides
  }
}

function makeEnvelope(sessionId: string, event: EventEnvelope['event']): EventEnvelope {
  return {
    seq: 1,
    sessionId,
    timestamp: Date.now(),
    event
  }
}

describe('GitProvider read-only lock-free env & mutation classification', () => {
  it('sets GIT_OPTIONAL_LOCKS=0 only on GIT_READ_ONLY_ENV and preserves GIT_NON_INTERACTIVE_ENV', () => {
    expect(GIT_NON_INTERACTIVE_ENV).toEqual({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never'
    })
    expect(GIT_READ_ONLY_ENV).toEqual({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_OPTIONAL_LOCKS: '0'
    })
  })

  it('distinguishes read-only and mutating git argument vectors accurately', () => {
    expect(isGitMutatingArgs(['status', '--porcelain=v1', '-uall', '-z', '--', '.'])).toBe(false)
    expect(isGitMutatingArgs(['symbolic-ref', '--quiet', '--short', 'HEAD'])).toBe(false)
    expect(isGitMutatingArgs(['rev-parse', '--show-prefix'])).toBe(false)
    expect(isGitMutatingArgs(['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', 'a.ts'])).toBe(
      false
    )
    expect(isGitMutatingArgs(['log', '-n', '20'])).toBe(false)
    expect(isGitMutatingArgs(['--literal-pathspecs', 'blame', '--line-porcelain', '--', 'a.ts'])).toBe(
      false
    )

    expect(isGitMutatingArgs(['--literal-pathspecs', 'add', '-A', '--', 'a.ts'])).toBe(true)
    expect(isGitMutatingArgs(['commit', '-m', 'msg'])).toBe(true)
    expect(isGitMutatingArgs(['--literal-pathspecs', 'rm', '-f', '--cached', '--', 'a.ts'])).toBe(
      true
    )
    expect(isGitMutatingArgs(['--literal-pathspecs', 'restore', '--staged', '--', 'a.ts'])).toBe(
      true
    )
    expect(isGitMutatingArgs(['hash-object', '-w', '--no-filters', '--', 'tmp'])).toBe(true)
  })
})

describe('createVcsLiveSyncController', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T10:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('computes adaptive poll delay with floor and ceiling', () => {
    expect(computeAdaptivePollDelay(4_000, 50, 30_000)).toBe(4_000)
    expect(computeAdaptivePollDelay(4_000, 2_000, 30_000)).toBe(12_000)
    expect(computeAdaptivePollDelay(4_000, 10_000, 30_000)).toBe(30_000)
  })

  it('refreshes selected project VCS and worktrees on scope change, skipping none/missing/non-git worktrees', async () => {
    let selectedProjectId: string | null = 'p-git'
    const projects = [
      { id: 'p-git', vcsType: 'git' as const },
      { id: 'p-svn', vcsType: 'svn' as const },
      { id: 'p-none', vcsType: 'none' as const },
      { id: 'p-miss', vcsType: 'git' as const, rootPathMissing: true }
    ]
    const refreshVcsStatus = vi.fn().mockResolvedValue(undefined)
    const refreshProjectWorktrees = vi.fn().mockResolvedValue([])

    const ctrl = createVcsLiveSyncController({
      getSelectedProjectId: () => selectedProjectId,
      getProjects: () => projects,
      getSessions: () => [],
      isConnectionReady: () => true,
      isDocumentVisible: () => true,
      refreshVcsStatus,
      refreshProjectWorktrees
    })

    ctrl.notifyScopeChanged()
    await Promise.resolve()
    expect(refreshVcsStatus).toHaveBeenCalledWith('p-git')
    expect(refreshProjectWorktrees).toHaveBeenCalledWith('p-git', {
      includeStatus: false,
      silent: true
    })

    refreshVcsStatus.mockClear()
    refreshProjectWorktrees.mockClear()
    selectedProjectId = 'p-svn'
    ctrl.notifyScopeChanged()
    await Promise.resolve()
    expect(refreshVcsStatus).toHaveBeenCalledWith('p-svn')
    expect(refreshProjectWorktrees).not.toHaveBeenCalled()

    refreshVcsStatus.mockClear()
    selectedProjectId = 'p-none'
    ctrl.notifyScopeChanged()
    await Promise.resolve()
    expect(refreshVcsStatus).not.toHaveBeenCalled()

    selectedProjectId = 'p-miss'
    ctrl.notifyScopeChanged()
    await Promise.resolve()
    expect(refreshVcsStatus).not.toHaveBeenCalled()
    expect(refreshProjectWorktrees).not.toHaveBeenCalled()

    ctrl.dispose()
  })

  it('refreshes selected VCS and sweeps all sidebar Git projects on focus/visible with coalescing', async () => {
    const projects = [
      { id: 'p-other', vcsType: 'git' as const },
      { id: 'p-selected', vcsType: 'git' as const },
      { id: 'p-svn', vcsType: 'svn' as const }
    ]
    const refreshVcsStatus = vi.fn().mockResolvedValue(undefined)
    const refreshProjectWorktrees = vi.fn().mockResolvedValue([])

    const ctrl = createVcsLiveSyncController({
      getSelectedProjectId: () => 'p-selected',
      getProjects: () => projects,
      getSessions: () => [],
      isConnectionReady: () => true,
      isDocumentVisible: () => true,
      refreshVcsStatus,
      refreshProjectWorktrees
    })

    ctrl.notifyFocusOrVisible()
    // Second immediate call (e.g. visibilitychange + focus together) is coalesced
    ctrl.notifyFocusOrVisible()
    await vi.advanceTimersByTimeAsync(10)

    expect(refreshVcsStatus).toHaveBeenCalledTimes(1)
    expect(refreshVcsStatus).toHaveBeenCalledWith('p-selected')
    expect(refreshProjectWorktrees).toHaveBeenCalledTimes(2)
    expect(refreshProjectWorktrees.mock.calls[0]?.[0]).toBe('p-selected')
    expect(refreshProjectWorktrees.mock.calls[1]?.[0]).toBe('p-other')

    // After FOCUS_COALESCE_MS, focus triggers again
    await vi.advanceTimersByTimeAsync(FOCUS_COALESCE_MS + 100)
    ctrl.notifyFocusOrVisible()
    await vi.advanceTimersByTimeAsync(10)
    expect(refreshVcsStatus).toHaveBeenCalledTimes(2)

    ctrl.dispose()
  })

  it('triggers VCS and worktree refreshes on agent tool.call, turn.completed, and session.meta events', async () => {
    const projects = [
      { id: 'p-selected', vcsType: 'git' as const },
      { id: 'p-bg', vcsType: 'git' as const }
    ]
    const sessions = [
      { id: 's-selected', projectId: 'p-selected' },
      { id: 's-bg', projectId: 'p-bg' }
    ]
    const refreshVcsStatus = vi.fn().mockResolvedValue(undefined)
    const refreshProjectWorktrees = vi.fn().mockResolvedValue([])

    const ctrl = createVcsLiveSyncController({
      getSelectedProjectId: () => 'p-selected',
      getProjects: () => projects,
      getSessions: () => sessions,
      isConnectionReady: () => true,
      isDocumentVisible: () => true,
      refreshVcsStatus,
      refreshProjectWorktrees
    })

    // Non-mutating tool call should be ignored
    ctrl.notifySessionEvent(
      makeEnvelope('s-selected', {
        type: 'tool.call',
        callId: 'c0',
        name: 'read_file',
        argsPreview: '{}',
        status: 'done',
        mayMutateFiles: false
      })
    )
    await vi.advanceTimersByTimeAsync(SESSION_TOOL_WT_DEBOUNCE_MS + 50)
    expect(refreshVcsStatus).not.toHaveBeenCalled()
    expect(refreshProjectWorktrees).not.toHaveBeenCalled()

    // Mutating tool call on selected session refreshes VCS at 500ms and worktrees at 1000ms
    ctrl.notifySessionEvent(
      makeEnvelope('s-selected', {
        type: 'tool.call',
        callId: 'c1',
        name: 'run_command',
        argsPreview: '{"cmd":"git commit"}',
        status: 'done',
        mayMutateFiles: true
      })
    )
    await vi.advanceTimersByTimeAsync(SESSION_TOOL_VCS_DEBOUNCE_MS)
    expect(refreshVcsStatus).toHaveBeenCalledTimes(1)
    expect(refreshProjectWorktrees).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(SESSION_TOOL_WT_DEBOUNCE_MS - SESSION_TOOL_VCS_DEBOUNCE_MS)
    expect(refreshProjectWorktrees).toHaveBeenCalledTimes(1)
    expect(refreshProjectWorktrees).toHaveBeenCalledWith('p-selected', {
      includeStatus: false,
      silent: true
    })

    // Background session turn.completed refreshes that background project's worktrees (WT badge!)
    // without needlessly refreshing selected project's VCS status
    refreshVcsStatus.mockClear()
    refreshProjectWorktrees.mockClear()
    ctrl.notifySessionEvent(
      makeEnvelope('s-bg', {
        type: 'turn.completed',
        turnId: 'turn-1',
        stopReason: 'end_turn'
      })
    )
    await vi.advanceTimersByTimeAsync(SESSION_IMMEDIATE_COALESCE_MS)
    expect(refreshVcsStatus).not.toHaveBeenCalled()
    expect(refreshProjectWorktrees).toHaveBeenCalledWith('p-bg', {
      includeStatus: false,
      silent: true
    })

    // session.meta triggers debounced worktree refresh
    refreshProjectWorktrees.mockClear()
    ctrl.notifySessionEvent(
      makeEnvelope('s-selected', {
        type: 'session.meta',
        title: 'Updated'
      })
    )
    await vi.advanceTimersByTimeAsync(SESSION_META_WT_DEBOUNCE_MS)
    expect(refreshProjectWorktrees).toHaveBeenCalledWith('p-selected', {
      includeStatus: false,
      silent: true
    })

    ctrl.dispose()
  })

  it('refreshes VCS and worktrees after terminal output settles, on max-wait during long streams, and immediately on exit', async () => {
    const projects = [{ id: 'p-git', vcsType: 'git' as const }]
    const refreshVcsStatus = vi.fn().mockResolvedValue(undefined)
    const refreshProjectWorktrees = vi.fn().mockResolvedValue([])

    const ctrl = createVcsLiveSyncController({
      getSelectedProjectId: () => 'p-git',
      getProjects: () => projects,
      getSessions: () => [],
      isConnectionReady: () => true,
      isDocumentVisible: () => true,
      refreshVcsStatus,
      refreshProjectWorktrees
    })

    const dataEvt: TerminalEvent = {
      terminalId: 't1',
      projectId: 'p-git',
      type: 'data',
      data: 'committed 110 files\r\n'
    }
    ctrl.notifyTerminalEvent(dataEvt)
    await vi.advanceTimersByTimeAsync(TERMINAL_DATA_DEBOUNCE_MS - 100)
    expect(refreshVcsStatus).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(100)
    expect(refreshVcsStatus).toHaveBeenCalledTimes(1)
    expect(refreshProjectWorktrees).toHaveBeenCalledTimes(1)

    // Continuous streaming output every 400ms still refreshes at max-wait
    refreshVcsStatus.mockClear()
    refreshProjectWorktrees.mockClear()
    for (let elapsed = 0; elapsed < TERMINAL_DATA_MAX_WAIT_MS; elapsed += 400) {
      ctrl.notifyTerminalEvent(dataEvt)
      await vi.advanceTimersByTimeAsync(400)
    }
    expect(refreshVcsStatus).toHaveBeenCalledTimes(1)
    expect(refreshProjectWorktrees).toHaveBeenCalledTimes(1)

    // Exit triggers immediate coalesced refresh
    refreshVcsStatus.mockClear()
    refreshProjectWorktrees.mockClear()
    ctrl.notifyTerminalEvent({
      terminalId: 't1',
      projectId: 'p-git',
      type: 'exit',
      exitCode: 0
    })
    await vi.advanceTimersByTimeAsync(TERMINAL_EXIT_COALESCE_MS)
    expect(refreshVcsStatus).toHaveBeenCalledTimes(1)
    expect(refreshProjectWorktrees).toHaveBeenCalledTimes(1)

    ctrl.dispose()
  })

  it('polls while visible, pauses while hidden, and coalesces overlapping in-flight refreshes into one trailing run', async () => {
    let visible = true
    const projects = [
      { id: 'p-sel', vcsType: 'git' as const },
      { id: 'p-side', vcsType: 'git' as const }
    ]

    let resolveFirstVcs!: () => void
    const refreshVcsStatus = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstVcs = resolve
          })
      )
      .mockResolvedValue(undefined)
    const refreshProjectWorktrees = vi.fn().mockResolvedValue([])

    const ctrl = createVcsLiveSyncController({
      getSelectedProjectId: () => 'p-sel',
      getProjects: () => projects,
      getSessions: () => [],
      isConnectionReady: () => true,
      isDocumentVisible: () => visible,
      refreshVcsStatus,
      refreshProjectWorktrees
    })

    // Single-flight + trailing-pending check
    ctrl.notifyScopeChanged()
    ctrl.notifyScopeChanged()
    ctrl.notifyScopeChanged()
    expect(refreshVcsStatus).toHaveBeenCalledTimes(1)
    resolveFirstVcs()
    await Promise.resolve()
    await Promise.resolve()
    // Exactly one trailing follow-up, not two!
    expect(refreshVcsStatus).toHaveBeenCalledTimes(2)

    refreshVcsStatus.mockClear()
    refreshProjectWorktrees.mockClear()

    // Start visible polling
    ctrl.start()
    await vi.advanceTimersByTimeAsync(VCS_VISIBLE_POLL_BASE_MS)
    expect(refreshVcsStatus).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(WT_SELECTED_POLL_BASE_MS - VCS_VISIBLE_POLL_BASE_MS)
    expect(refreshProjectWorktrees).toHaveBeenCalledWith('p-sel', {
      includeStatus: false,
      silent: true
    })

    await vi.advanceTimersByTimeAsync(WT_ALL_PROJECTS_SWEEP_MS - WT_SELECTED_POLL_BASE_MS)
    expect(refreshProjectWorktrees).toHaveBeenCalledWith('p-side', {
      includeStatus: false,
      silent: true
    })

    // Hide document -> timers must pause completely
    visible = false
    ctrl.notifyVisibilityHidden()
    refreshVcsStatus.mockClear()
    refreshProjectWorktrees.mockClear()
    await vi.advanceTimersByTimeAsync(VCS_VISIBLE_POLL_MAX_MS * 2)
    expect(refreshVcsStatus).not.toHaveBeenCalled()
    expect(refreshProjectWorktrees).not.toHaveBeenCalled()

    ctrl.dispose()
  })
})

describe('workspaceStoreFactory & workbenchStore silent refresh stability', () => {
  it('silent worktree refresh skips loading flicker, preserves rich modal status, and avoids state churn when unchanged', async () => {
    const mainWt = makeWorktree({
      path: 'D:\\repo',
      isMain: true,
      dirtyCount: 3,
      ahead: 2,
      behind: 0,
      mergeStatus: 'unmerged'
    })
    const linkedWt = makeWorktree({
      path: 'D:\\repo.worktrees\\feat-a',
      branch: 'wt/feat-a',
      isMain: false,
      dirtyCount: 0,
      ahead: 1,
      behind: 0,
      mergeStatus: 'unmerged'
    })
    const lightweightList = [
      makeWorktree({ path: 'D:\\repo', isMain: true }),
      makeWorktree({ path: 'D:\\repo.worktrees\\feat-a', branch: 'wt/feat-a', isMain: false })
    ]

    let resolveForeground!: (v: WorktreeInfo[]) => void
    const listWorktrees = vi
      .fn()
      // 1st call: foreground includeStatus: true
      .mockResolvedValueOnce([mainWt, linkedWt])
      // 2nd call: silent lightweight poll -> same entries without status
      .mockResolvedValueOnce(lightweightList)
      // 3rd call: foreground in-flight
      .mockImplementationOnce(
        () =>
          new Promise<WorktreeInfo[]>((resolve) => {
            resolveForeground = resolve
          })
      )

    const onWorktreesRefreshed = vi.fn()
    const store = createWorkspaceStore({
      transport: {
        getWorkspace: vi.fn().mockResolvedValue({
          projectGroups: [],
          projects: [makeProject()],
          sessionGroups: [],
          sessions: [],
          interruptedSessions: []
        }),
        getSettings: vi.fn().mockResolvedValue({} as never),
        probeEnvironment: vi.fn().mockResolvedValue({} as never),
        listWorktrees
      } as never,
      getTransportMode: () => 'local-ipc',
      onWorktreesRefreshed
    })

    store.setState({ projects: [makeProject()] })

    // 1. Foreground refresh loads rich status
    await store.getState().refreshProjectWorktrees('proj-git', { includeStatus: true })
    const afterRich = store.getState().worktreesByProject['proj-git']
    expect(afterRich?.[0]?.dirtyCount).toBe(3)
    expect(afterRich?.[1]?.mergeStatus).toBe('unmerged')
    expect(onWorktreesRefreshed).toHaveBeenCalledTimes(1)

    // 2. Silent lightweight refresh preserves rich status & skips state update (same ref!)
    const loadingDuringSilent: boolean[] = []
    const unsub = store.subscribe((s) => {
      loadingDuringSilent.push(Boolean(s.worktreeLoadingByProject['proj-git']))
    })
    await store.getState().refreshProjectWorktrees('proj-git', {
      includeStatus: false,
      silent: true
    })
    unsub()
    expect(loadingDuringSilent).toEqual([])
    expect(store.getState().worktreesByProject['proj-git']).toBe(afterRich)
    expect(onWorktreesRefreshed).toHaveBeenCalledTimes(1)

    // 3. Silent poll while foreground load is in flight is skipped and never cancels foreground
    const fgPromise = store.getState().refreshProjectWorktrees('proj-git', { includeStatus: true })
    expect(store.getState().worktreeLoadingByProject['proj-git']).toBe(true)
    await store.getState().refreshProjectWorktrees('proj-git', {
      includeStatus: false,
      silent: true
    })
    expect(listWorktrees).toHaveBeenCalledTimes(3)
    resolveForeground([mainWt])
    await fgPromise
    expect(store.getState().worktreeLoadingByProject['proj-git']).toBe(false)
    expect(store.getState().worktreesByProject['proj-git']).toHaveLength(1)
  })

  it('refreshWorkspace automatically triggers silent worktree refresh when session worktree bindings change', async () => {
    const project = makeProject()
    const listWorktrees = vi.fn().mockResolvedValue([
      makeWorktree({ path: 'D:\\repo', isMain: true }),
      makeWorktree({ path: 'D:\\repo.worktrees\\wt-mcp', branch: 'wt/mcp', isMain: false })
    ])
    const getWorkspace = vi.fn().mockResolvedValue({
      projectGroups: [],
      projects: [project],
      sessionGroups: [],
      sessions: [
        makeSession({
          id: 'sess-mcp',
          worktreePath: 'D:\\repo.worktrees\\wt-mcp',
          worktreeBranch: 'wt/mcp'
        })
      ],
      interruptedSessions: []
    })

    const store = createWorkspaceStore({
      transport: {
        getWorkspace,
        listWorktrees
      } as never,
      getTransportMode: () => 'local-ipc'
    })
    store.setState({ projects: [project], sessions: [] })

    await store.getState().refreshWorkspace()
    await Promise.resolve()
    expect(listWorktrees).toHaveBeenCalledWith('proj-git', { includeStatus: false })
  })

  it('refreshVcsStatusSilently preserves byProject slice reference when branch and status are unchanged', async () => {
    const storeModule = '@renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)
    const statusA: VcsFileStatus[] = [{ relPath: 'src/a.ts', status: 'modified', staged: false }]
    const statusB: VcsFileStatus[] = [{ relPath: 'src/a.ts', status: 'modified', staged: false }]
    const statusC: VcsFileStatus[] = []

    const getVcsStatus = vi
      .fn()
      .mockResolvedValueOnce(statusA)
      .mockResolvedValueOnce(statusB)
      .mockResolvedValueOnce(statusC)
    const getVcsBranch = vi
      .fn()
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('feat/live')

    const store = createWorkbenchStore({
      listDirectory: vi.fn(async () => []),
      readProjectFile: vi.fn(),
      getFileDiff: vi.fn(),
      getVcsKind: vi.fn(async () => 'git' as const),
      getVcsStatus,
      getVcsBranch,
      getVcsLog: vi.fn(async () => []),
      getVcsCommitDiff: vi.fn(async () => []),
      getVcsBlame: vi.fn(async () => []),
      listTerminals: vi.fn(async () => []),
      createTerminal: vi.fn(),
      closeTerminal: vi.fn(async () => {})
    })
    await store.getState().refreshVcsStatusSilently('p1')
    const snap1 = store.getState().byProject['p1']
    expect(snap1?.vcsBranch).toBe('main')
    expect(snap1?.vcsStatus).toHaveLength(1)

    // Identical payload -> exact same slice reference (zero re-renders)
    await store.getState().refreshVcsStatusSilently('p1')
    const snap2 = store.getState().byProject['p1']
    expect(snap2).toBe(snap1)

    // Changed branch & empty status -> new slice updated immediately
    await store.getState().refreshVcsStatusSilently('p1')
    const snap3 = store.getState().byProject['p1']
    expect(snap3).not.toBe(snap1)
    expect(snap3?.vcsBranch).toBe('feat/live')
    expect(snap3?.vcsStatus).toEqual([])
  })
})
