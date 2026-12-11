import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type {
  EnvironmentProbeResult,
  PatchbaySettings,
  Project,
  ProjectGroup,
  Session,
  SessionBatchAction,
  SessionGroup
} from '@shared/types'
import type { WorkspaceSnapshot } from '@shared/transport'
import {
  canAcceptDrop,
  collectSidebarTags,
  computeMoveGroupByOffset,
  computeOrderedVisibleTreeSessionIds,
  computeProjectGroupReorderIds,
  computeSessionGroupReorderIds,
  computeSidebarFilterVisibility,
  makeFilterCollapseKey,
  matchesSidebarSessionFilter,
  parseSessionTagsInput,
  partitionSelectedByVisibility,
  pruneSelectedSessionIds,
  readCollapsedProjectIds,
  readSidebarBoardCollapsed,
  resolveSessionMultiSelectClick,
  selectCrossProjectBoardSessions,
  summarizeBatchSelectionState,
  toggleFilterCollapseOverride,
  toggleSelectAllVisibleSessions,
  writeCollapsedProjectIds,
  writeSidebarBoardCollapsed,
  type SidebarStorageLike
} from '@renderer/utils/leftSidebarHelpers'
import { createWorkspaceStore, type WorkspaceStoreDeps } from '@renderer/utils/workspaceStoreFactory'
import { readRendererStyles } from './helpers/readRendererStyles'

function makeProjectGroup(overrides: Partial<ProjectGroup> & { id: string }): ProjectGroup {
  return {
    name: overrides.id,
    color: '#4f8cff',
    sortOrder: 0,
    collapsed: false,
    createdAt: 100,
    ...overrides
  }
}

function makeProject(overrides: Partial<Project> & { id: string }): Project {
  return {
    groupId: null,
    name: overrides.id,
    rootPath: `D:\\work\\${overrides.id}`,
    vcsType: 'git',
    sortOrder: 0,
    defaultEngine: 'agy',
    defaultModel: null,
    defaultMode: null,
    createdAt: 100,
    ...overrides
  }
}

function makeSessionGroup(
  overrides: Partial<SessionGroup> & { id: string; projectId: string }
): SessionGroup {
  return {
    name: overrides.id,
    sortOrder: 0,
    collapsed: false,
    archivedAt: null,
    createdAt: 100,
    ...overrides
  }
}

function makeSession(
  overrides: Partial<Session> & { id: string; projectId: string }
): Session {
  return {
    groupId: null,
    title: overrides.id,
    engine: 'agy',
    externalSessionId: null,
    model: null,
    mode: 'approve-edits',
    status: 'idle',
    unread: false,
    pinned: false,
    neverExpire: false,
    sortOrder: 0,
    tags: [],
    lastActiveAt: 100,
    archivedAt: null,
    createdAt: 100,
    parentSessionId: null,
    handoffPath: null,
    ...overrides
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMockTransport(initialSnapshot: WorkspaceSnapshot) {
  let snapshot = initialSnapshot
  const batchCalls: SessionBatchAction[] = []
  const baseSettings: PatchbaySettings = {
    svnPath: null,
    defaultEngine: 'agy',
    defaultMode: 'approve-edits',
    autoCompact: { enabled: true, maxTokens: 512000, contextRatio: 0.7, overrides: {} },
    ttl: {
      tmpAndTrashDays: 7,
      acceptedBaselinesDays: 7,
      pendingBaselinesDays: 14,
      checkpointsAndHandoffDays: 60,
      maxDiskBytes: 2 * 1024 * 1024 * 1024
    },
    pluginDock: { collapsed: true, width: 320, activePluginId: null, autoHibernateMinutes: 15 },
    externalIde: { preset: 'vscode', executablePath: null, argsTemplate: [] },
    onboardingCompleted: true
  }
  const baseProbe: EnvironmentProbeResult = {
    checkedAt: Date.now(),
    agy: { name: 'agy', available: true, version: '1.0', executablePath: null, message: 'ok' },
    codex: { name: 'codex', available: true, version: '1.0', executablePath: null, message: 'ok' },
    git: { name: 'git', available: true, version: '2.0', executablePath: null, message: 'ok' },
    svn: { name: 'svn', available: false, version: null, executablePath: null, message: 'none' }
  }
  const transport: WorkspaceStoreDeps['transport'] = {
    getWorkspace: vi.fn(async () => snapshot),
    getSettings: vi.fn(async (): Promise<PatchbaySettings> => baseSettings),
    probeEnvironment: vi.fn(async (): Promise<EnvironmentProbeResult> => baseProbe),
    updateSettings: vi.fn(
      async (patch): Promise<PatchbaySettings> => ({
        ...baseSettings,
        ...patch
      })
    ),
    pickDirectory: vi.fn(async () => null),
    createProjectGroup: vi.fn(async () => makeProjectGroup({ id: 'pg-new' })),
    updateProjectGroup: vi.fn(async (id) => makeProjectGroup({ id })),
    deleteProjectGroup: vi.fn(async () => undefined),
    reorderProjectGroups: vi.fn(async () => undefined),
    createProject: vi.fn(async () => makeProject({ id: 'p-new' })),
    updateProject: vi.fn(async (id) => makeProject({ id })),
    deleteProject: vi.fn(async () => undefined),
    reorderProjects: vi.fn(async () => undefined),
    createSessionGroup: vi.fn(async () => makeSessionGroup({ id: 'sg-new', projectId: 'p-1' })),
    updateSessionGroup: vi.fn(async (id) => makeSessionGroup({ id, projectId: 'p-1' })),
    deleteSessionGroup: vi.fn(async () => undefined),
    reorderSessionGroups: vi.fn(async () => undefined),
    createSession: vi.fn(async () => makeSession({ id: 's-new', projectId: 'p-1' })),
    updateSession: vi.fn(async (id) => makeSession({ id, projectId: 'p-1' })),
    reorderSessions: vi.fn(async () => undefined),
    batchSessions: vi.fn(async (action) => {
      batchCalls.push(action)
    }),
    deleteSession: vi.fn(async () => undefined)
  }
  return {
    transport,
    batchCalls,
    setSnapshot(next: WorkspaceSnapshot) {
      snapshot = next
    }
  }
}

describe('P6.2 LeftSidebar drag, filter, batch governance & concurrency hardening', () => {
  describe('workspaceSyncSeq out-of-order protection & error recovery', () => {
    it('discards stale refreshWorkspace responses and clears error on fresh recovery', async () => {
      const snapStale: WorkspaceSnapshot = {
        projectGroups: [],
        projects: [makeProject({ id: 'p-old', name: 'Old' })],
        sessionGroups: [],
        sessions: [makeSession({ id: 's-old', projectId: 'p-old' })]
      }
      const snapFresh: WorkspaceSnapshot = {
        projectGroups: [],
        projects: [makeProject({ id: 'p-fresh', name: 'Fresh' })],
        sessionGroups: [],
        sessions: [makeSession({ id: 's-fresh', projectId: 'p-fresh' })]
      }

      const d1 = createDeferred<WorkspaceSnapshot>()
      const d2 = createDeferred<WorkspaceSnapshot>()
      let callIdx = 0
      const mock = createMockTransport(snapFresh)
      mock.transport.getWorkspace = vi.fn(() => {
        callIdx++
        return callIdx === 1 ? d1.promise : d2.promise
      })

      const store = createWorkspaceStore({
        transport: mock.transport,
        getTransportMode: () => 'local-ipc'
      })
      store.setState({ error: 'Network hiccup' })

      const p1 = store.getState().refreshWorkspace()
      const p2 = store.getState().refreshWorkspace()

      // Newer response arrives first
      d2.resolve(snapFresh)
      await p2
      expect(store.getState().projects.map((p) => p.id)).toEqual(['p-fresh'])
      expect(store.getState().error).toBeNull()

      // Older response arrives later and must be ignored
      d1.resolve(snapStale)
      await p1
      expect(store.getState().projects.map((p) => p.id)).toEqual(['p-fresh'])
      expect(store.getState().sessions.map((s) => s.id)).toEqual(['s-fresh'])
    })

    it('keeps selectSession tolerant when clearing unread fails without blocking active session switch', async () => {
      const s1 = makeSession({ id: 's-1', projectId: 'p-1', status: 'completed-unread', unread: true })
      const mock = createMockTransport({
        projectGroups: [],
        projects: [makeProject({ id: 'p-1' })],
        sessionGroups: [],
        sessions: [s1]
      })
      mock.transport.updateSession = vi.fn(async () => {
        throw new Error('RPC timeout')
      })

      const store = createWorkspaceStore({
        transport: mock.transport,
        getTransportMode: () => 'local-ipc'
      })
      await store.getState().refreshWorkspace()

      await expect(store.getState().selectSession('s-1')).resolves.toBeUndefined()
      expect(store.getState().activeSessionId).toBe('s-1')
      expect(store.getState().selectedProjectId).toBe('p-1')
      expect(store.getState().error).toContain('RPC timeout')
    })
  })

  describe('Ghost selectedSessionIds pruning & visible-only batch actions', () => {
    it('prunes ghost IDs on refreshWorkspace, deleteSession, and deleteProject', async () => {
      const p1 = makeProject({ id: 'p-1' })
      const p2 = makeProject({ id: 'p-2' })
      const s1 = makeSession({ id: 's-1', projectId: 'p-1' })
      const s2 = makeSession({ id: 's-2', projectId: 'p-1' })
      const s3 = makeSession({ id: 's-3', projectId: 'p-2' })

      const mock = createMockTransport({
        projectGroups: [],
        projects: [p1, p2],
        sessionGroups: [],
        sessions: [s1, s2, s3]
      })
      const store = createWorkspaceStore({
        transport: mock.transport,
        getTransportMode: () => 'local-ipc'
      })
      await store.getState().refreshWorkspace()

      store.setState({ selectedSessionIds: ['s-1', 's-2', 's-3', 'ghost-id'] })
      await store.getState().refreshWorkspace()
      expect(store.getState().selectedSessionIds).toEqual(['s-1', 's-2', 's-3'])

      mock.setSnapshot({ projectGroups: [], projects: [p1, p2], sessionGroups: [], sessions: [s2, s3] })
      await store.getState().deleteSession('s-1')
      expect(store.getState().selectedSessionIds).toEqual(['s-2', 's-3'])

      mock.setSnapshot({ projectGroups: [], projects: [p1], sessionGroups: [], sessions: [s2] })
      await store.getState().deleteProject('p-2')
      expect(store.getState().selectedSessionIds).toEqual(['s-2'])
    })

    it('partitions selected sessions by visibility, supports toggleSelectAllVisibleSessions, and runs multi-tag & unpin/unarchive/remove-tag strictly on target IDs', async () => {
      const s1 = makeSession({ id: 's-1', projectId: 'p-1', pinned: true })
      const s2 = makeSession({ id: 's-2', projectId: 'p-1', archivedAt: 123 })
      const sHidden = makeSession({ id: 's-hidden', projectId: 'p-1' })

      const mock = createMockTransport({
        projectGroups: [],
        projects: [makeProject({ id: 'p-1' })],
        sessionGroups: [],
        sessions: [s1, s2, sHidden]
      })
      const store = createWorkspaceStore({
        transport: mock.transport,
        getTransportMode: () => 'local-ipc'
      })
      await store.getState().refreshWorkspace()

      store.getState().setSelectedSessionIds(['s-1', 's-hidden', 'ghost'])
      expect(store.getState().selectedSessionIds).toEqual(['s-1', 's-hidden'])

      const part = partitionSelectedByVisibility(
        store.getState().selectedSessionIds,
        new Set(['s-1', 's-2'])
      )
      expect(part).toEqual({ visibleSelectedIds: ['s-1'], hiddenSelectedIds: ['s-hidden'] })

      // Select all visible merges s-2 while preserving hidden selection until user prunes
      const afterAll = toggleSelectAllVisibleSessions(store.getState().selectedSessionIds, ['s-1', 's-2'])
      expect(afterAll).toEqual(['s-1', 's-hidden', 's-2'])
      const afterToggleOff = toggleSelectAllVisibleSessions(afterAll, ['s-1', 's-2'])
      expect(afterToggleOff).toEqual(['s-hidden'])

      // Run unpin & unarchive scoped strictly to visible IDs
      store.getState().setSelectedSessionIds(['s-1', 's-2', 's-hidden'])
      await store.getState().runBatchAction({ action: 'unpin' }, ['s-1', 's-2'])
      expect(mock.batchCalls.at(-1)).toEqual({ action: 'unpin', sessionIds: ['s-1', 's-2'] })
      // Hidden item was untouched and not silently cleared
      expect(store.getState().selectedSessionIds).toEqual(['s-hidden'])

      store.getState().setSelectedSessionIds(['s-2'])
      await store.getState().runBatchAction({ action: 'unarchive' }, ['s-2'])
      expect(mock.batchCalls.at(-1)).toEqual({ action: 'unarchive', sessionIds: ['s-2'] })

      // Multi-tag add-tag & remove-tag strip '#' and execute every tag before clearing selection
      const parsed = parseSessionTagsInput(' #bug, perf， #bug ')
      expect(parsed).toEqual(['bug', 'perf'])
      store.getState().setSelectedSessionIds(['s-1', 's-2'])
      await store.getState().runBatchTags('add-tag', parsed, ['s-1', 's-2'])
      expect(mock.batchCalls.slice(-2)).toEqual([
        { action: 'add-tag', tag: 'bug', sessionIds: ['s-1', 's-2'] },
        { action: 'add-tag', tag: 'perf', sessionIds: ['s-1', 's-2'] }
      ])

      store.getState().setSelectedSessionIds(['s-1'])
      await store.getState().runBatchTags('remove-tag', ['bug'], ['s-1'])
      expect(mock.batchCalls.at(-1)).toEqual({
        action: 'remove-tag',
        tag: 'bug',
        sessionIds: ['s-1']
      })

      expect(pruneSelectedSessionIds(['a', 'a', 'b', 'c'], new Set(['a', 'c']))).toEqual(['a', 'c'])
    })
  })

  describe('Sibling-only group reorder (no nesting) & optimistic rollback', () => {
    it('forbids nesting project-groups and session-groups while allowing same-level sibling drops', () => {
      const pgPayload = { kind: 'project-group' as const, id: 'pg-1' }
      expect(canAcceptDrop(pgPayload, { targetKind: 'project-group', targetId: 'pg-2' })).toBe(true)
      expect(canAcceptDrop(pgPayload, { targetKind: 'project-group', targetId: 'pg-1' })).toBe(false)
      expect(canAcceptDrop(pgPayload, { targetKind: 'project', targetId: 'p-1' })).toBe(false)
      expect(canAcceptDrop(pgPayload, { targetKind: 'ungrouped-projects', targetId: 'ungrouped' })).toBe(false)
      expect(canAcceptDrop(pgPayload, { targetKind: 'session-group', targetId: 'sg-1', projectId: 'p-1' })).toBe(false)

      const sgPayload = { kind: 'session-group' as const, id: 'sg-1', projectId: 'p-1' }
      expect(canAcceptDrop(sgPayload, { targetKind: 'session-group', targetId: 'sg-2', projectId: 'p-1' })).toBe(true)
      expect(canAcceptDrop(sgPayload, { targetKind: 'session-group', targetId: 'sg-1', projectId: 'p-1' })).toBe(false)
      expect(canAcceptDrop(sgPayload, { targetKind: 'session-group', targetId: 'sg-3', projectId: 'p-2' })).toBe(false)
      expect(canAcceptDrop(sgPayload, { targetKind: 'project-group', targetId: 'pg-1' })).toBe(false)
      expect(canAcceptDrop(sgPayload, { targetKind: 'project', targetId: 'p-1', projectId: 'p-1' })).toBe(false)
      expect(canAcceptDrop(sgPayload, { targetKind: 'session', targetId: 's-1', projectId: 'p-1' })).toBe(false)
    })

    it('computes deterministic group reorder IDs for drag and move-up/move-down', () => {
      const pgs = [
        makeProjectGroup({ id: 'pg-1', sortOrder: 0 }),
        makeProjectGroup({ id: 'pg-2', sortOrder: 1 }),
        makeProjectGroup({ id: 'pg-3', sortOrder: 2 })
      ]
      expect(computeProjectGroupReorderIds(pgs, 'pg-3', 'pg-1', 'before')).toEqual(['pg-3', 'pg-1', 'pg-2'])
      expect(computeProjectGroupReorderIds(pgs, 'pg-1', 'pg-2', 'after')).toEqual(['pg-2', 'pg-1', 'pg-3'])
      expect(computeMoveGroupByOffset(pgs, 'pg-1', -1)).toBeNull()
      expect(computeMoveGroupByOffset(pgs, 'pg-3', 1)).toBeNull()
      expect(computeMoveGroupByOffset(pgs, 'pg-2', -1)).toEqual(['pg-2', 'pg-1', 'pg-3'])

      const sgs = [
        makeSessionGroup({ id: 'sg-a', projectId: 'p-1', sortOrder: 0 }),
        makeSessionGroup({ id: 'sg-b', projectId: 'p-1', sortOrder: 1 }),
        makeSessionGroup({ id: 'sg-other', projectId: 'p-2', sortOrder: 0 })
      ]
      expect(computeSessionGroupReorderIds(sgs, 'p-1', 'sg-b', 'sg-a', 'before')).toEqual(['sg-b', 'sg-a'])
      expect(computeSessionGroupReorderIds(sgs, 'p-1', 'sg-other', 'sg-a', 'before')).toBeNull()
    })

    it('optimistically updates and rolls back on failure for reorderProjectGroups, reorderSessionGroups, reorderProjects, and reorderSessions', async () => {
      const pg1 = makeProjectGroup({ id: 'pg-1', sortOrder: 0 })
      const pg2 = makeProjectGroup({ id: 'pg-2', sortOrder: 1 })
      const p1 = makeProject({ id: 'p-1', groupId: null, sortOrder: 0 })
      const p2 = makeProject({ id: 'p-2', groupId: null, sortOrder: 1 })
      const sg1 = makeSessionGroup({ id: 'sg-1', projectId: 'p-1', sortOrder: 0 })
      const sg2 = makeSessionGroup({ id: 'sg-2', projectId: 'p-1', sortOrder: 1 })
      const s1 = makeSession({ id: 's-1', projectId: 'p-1', groupId: null, sortOrder: 0 })
      const s2 = makeSession({ id: 's-2', projectId: 'p-1', groupId: null, sortOrder: 1 })

      const mock = createMockTransport({
        projectGroups: [pg1, pg2],
        projects: [p1, p2],
        sessionGroups: [sg1, sg2],
        sessions: [s1, s2]
      })

      const pgFail = createDeferred<void>()
      mock.transport.reorderProjectGroups = vi.fn(() => pgFail.promise)
      mock.transport.reorderSessionGroups = vi.fn(async () => {
        throw new Error('sg reorder failed')
      })
      mock.transport.reorderProjects = vi.fn(async () => {
        throw new Error('proj reorder failed')
      })
      mock.transport.reorderSessions = vi.fn(async () => {
        throw new Error('sess reorder failed')
      })

      const store = createWorkspaceStore({
        transport: mock.transport,
        getTransportMode: () => 'local-ipc'
      })
      await store.getState().refreshWorkspace()

      const pgPromise = store.getState().reorderProjectGroups(['pg-2', 'pg-1'])
      // Optimistic order applied immediately
      expect(store.getState().projectGroups.find((g) => g.id === 'pg-2')?.sortOrder).toBe(0)
      expect(store.getState().projectGroups.find((g) => g.id === 'pg-1')?.sortOrder).toBe(1)

      pgFail.reject(new Error('pg reorder failed'))
      await expect(pgPromise).rejects.toThrow('pg reorder failed')
      // Rolled back on error
      expect(store.getState().projectGroups.find((g) => g.id === 'pg-1')?.sortOrder).toBe(0)
      expect(store.getState().projectGroups.find((g) => g.id === 'pg-2')?.sortOrder).toBe(1)

      await expect(store.getState().reorderSessionGroups('p-1', ['sg-2', 'sg-1'])).rejects.toThrow(
        'sg reorder failed'
      )
      expect(store.getState().sessionGroups.find((g) => g.id === 'sg-1')?.sortOrder).toBe(0)

      await expect(
        store.getState().reorderProjects([
          { id: 'p-2', groupId: 'pg-1', sortOrder: 0 },
          { id: 'p-1', groupId: null, sortOrder: 1 }
        ])
      ).rejects.toThrow('proj reorder failed')
      expect(store.getState().projects.find((p) => p.id === 'p-2')?.groupId).toBeNull()

      await expect(
        store.getState().reorderSessions([
          { id: 's-2', groupId: 'sg-1', sortOrder: 0 },
          { id: 's-1', groupId: null, sortOrder: 1 }
        ])
      ).rejects.toThrow('sess reorder failed')
      expect(store.getState().sessions.find((s) => s.id === 's-2')?.groupId).toBeNull()
    })
  })

  describe('Filter-mode local collapse override, board selection, search scope & localStorage helpers', () => {
    it('supports local-only temporary collapse in filter mode without mutating persisted collapsed flags', () => {
      const projectGroups = [makeProjectGroup({ id: 'pg-1', collapsed: true })]
      const projects = [makeProject({ id: 'p-1', groupId: 'pg-1', name: 'Alpha' })]
      const sessionGroups = [makeSessionGroup({ id: 'sg-1', projectId: 'p-1', collapsed: true })]

      let overrides = new Set<string>()
      const before = computeSidebarFilterVisibility({
        projectGroups,
        projects,
        sessionGroups,
        filteredSessions: [{ id: 's-1', projectId: 'p-1', groupId: 'sg-1' }],
        searchQuery: 'fix',
        activeTagFilter: null,
        filterCollapsedOverrideIds: overrides
      })
      expect(before.effectiveProjectGroupExpanded.get('pg-1')).toBe(true)
      expect(before.effectiveSessionGroupExpanded.get('sg-1')).toBe(true)

      overrides = toggleFilterCollapseOverride(overrides, 'pg', 'pg-1')
      overrides = toggleFilterCollapseOverride(overrides, 'sg', 'sg-1')
      expect(overrides.has(makeFilterCollapseKey('pg', 'pg-1'))).toBe(true)

      const after = computeSidebarFilterVisibility({
        projectGroups,
        projects,
        sessionGroups,
        filteredSessions: [{ id: 's-1', projectId: 'p-1', groupId: 'sg-1' }],
        searchQuery: 'fix',
        activeTagFilter: null,
        filterCollapsedOverrideIds: overrides
      })
      expect(after.effectiveProjectGroupExpanded.get('pg-1')).toBe(false)
      expect(after.effectiveSessionGroupExpanded.get('sg-1')).toBe(false)
      // Persisted models remain untouched
      expect(projectGroups[0].collapsed).toBe(true)
      expect(sessionGroups[0].collapsed).toBe(true)
    })

    it('includes completed-unread fallback on board, matches engine/model in search, and filters tags by showArchived', () => {
      const sessions: Session[] = [
        makeSession({
          id: 's-completed-unread',
          projectId: 'p-1',
          status: 'completed-unread',
          unread: false,
          engine: 'codex',
          model: 'gpt-5.4',
          tags: ['active-tag']
        }),
        makeSession({
          id: 's-archived',
          projectId: 'p-1',
          archivedAt: 999,
          tags: ['archived-only'],
          pinned: true
        })
      ]

      const board = selectCrossProjectBoardSessions(sessions)
      expect(board.map((s) => s.id)).toEqual(['s-completed-unread'])

      expect(
        matchesSidebarSessionFilter(sessions[0], {
          showArchived: false,
          activeTagFilter: null,
          searchQuery: 'gpt-5.4',
          projectName: 'Core'
        })
      ).toBe(true)
      expect(
        matchesSidebarSessionFilter(sessions[0], {
          showArchived: false,
          activeTagFilter: null,
          searchQuery: 'cdx',
          projectName: 'Core'
        })
      ).toBe(true)

      expect(collectSidebarTags(sessions, false)).toEqual(['active-tag'])
      expect(collectSidebarTags(sessions, true)).toEqual(['active-tag', 'archived-only'])
    })

    it('persists boardCollapsed and collapsedProjectIds cleanly via storage adapter', () => {
      const bag = new Map<string, string>()
      const storage: SidebarStorageLike = {
        getItem: (k) => bag.get(k) ?? null,
        setItem: (k, v) => {
          bag.set(k, v)
        }
      }

      expect(readSidebarBoardCollapsed(storage)).toBe(false)
      writeSidebarBoardCollapsed(true, storage)
      expect(readSidebarBoardCollapsed(storage)).toBe(true)

      expect([...readCollapsedProjectIds(storage)]).toEqual([])
      writeCollapsedProjectIds(new Set(['p-1', 'p-2']), storage)
      expect([...readCollapsedProjectIds(storage)]).toEqual(['p-1', 'p-2'])
    })
  })

  describe('Static wiring & CSS guardrails for P6.2', () => {
    it('verifies LeftSidebar.tsx wires row-level project drag, onDragLeave, Remote neverExpire gate, batch actions, group reorder, and error empty state', () => {
      const componentsDir = path.resolve(__dirname, '../src/renderer/components')
      const sidebarDir = path.join(componentsDir, 'sidebar')
      const src = [
        path.join(componentsDir, 'LeftSidebar.tsx'),
        ...fs
          .readdirSync(sidebarDir)
          .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
          .sort()
          .map((name) => path.join(sidebarDir, name))
      ]
        .map((file) => fs.readFileSync(file, 'utf8'))
        .join('\n')
      expect(src).toContain('onDragLeave')
      expect(src).toContain('draggable={canDragProject}')
      expect(src).toContain('filterCollapsedOverrideIds')
      expect(src).toContain('DEFAULT_COLLAPSED_TAG_LIMIT')
      expect(src).toContain('reorderProjectGroups')
      expect(src).toContain('reorderSessionGroups')
      expect(src).toContain("action: 'unpin'")
      expect(src).toContain("action: 'unarchive'")
      expect(src).toContain("'remove-tag'")
      expect(src).toContain('toggleSelectAllVisibleSessions')
      expect(src).toContain('sidebar-error-empty-card')
      expect(src).toContain('handleQuickCreateSession')
      expect(src).toContain('resolveProjectSessionDefaults')
      expect(src).not.toContain('sidebar-inline-card')

      // Remote neverExpire gate
      const neverExpireIdx = src.indexOf("id: 'sess-never-expire'")
      expect(neverExpireIdx).toBeGreaterThan(0)
      const neverExpireSlice = src.slice(neverExpireIdx, neverExpireIdx + 420)
      expect(neverExpireSlice).toContain('disabled: !caps.canManageHostProjects')
      expect(neverExpireSlice).toContain('disabledReason: caps.hostProjectsReason')

      // Project row click & keyboard activation select the project and toggle collapse like groups
      const projectRowIdx = src.indexOf('sidebar-project-row')
      expect(projectRowIdx).toBeGreaterThan(0)
      const projectRowSlice = src.slice(projectRowIdx, projectRowIdx + 2400)
      expect(projectRowSlice).toContain('aria-expanded={projectExpanded}')
      expect(projectRowSlice).toMatch(
        /onClick=\{\(\) => \{\s*if \(isRenamingProject\) return\s*selectProject\(project\.id\)\s*toggleProjectCollapsed\(project\.id\)\s*\}\}/
      )
      expect(projectRowSlice).toMatch(
        /onActivate:\s*\(\) => \{\s*selectProject\(project\.id\)\s*toggleProjectCollapsed\(project\.id\)\s*\}/
      )

      // Active / Pinned board rows omit engine pill to preserve horizontal room for session titles
      const boardRowIdx = src.indexOf('className={`board-item')
      expect(boardRowIdx).toBeGreaterThan(0)
      const boardRowEndIdx = src.indexOf('</React.Fragment>', boardRowIdx)
      expect(boardRowEndIdx).toBeGreaterThan(boardRowIdx)
      const boardRowSlice = src.slice(boardRowIdx, boardRowEndIdx)
      expect(boardRowSlice).toContain('board-proj-pill')
      expect(boardRowSlice).not.toContain('pill-engine')
    })

    it('narrows :focus-within rules in styles.css and adds sticky board header + status stripes', () => {
      const css = readRendererStyles()
      expect(css).not.toMatch(/^\.tree-row:focus-within \.row-actions/m)
      expect(css).not.toContain('.left-sidebar .tree-row:focus-within .row-actions')
      expect(css).not.toContain('.left-sidebar .board-item:focus-within .row-actions')
      expect(css).toContain('.tree-row .row-actions:focus-within')
      expect(css).toContain('.left-sidebar .tree-row .row-actions:focus-within')
      expect(css).toContain('.left-sidebar .board-item .row-actions:focus-within')
      expect(css).toContain('.board-item.is-waiting-approval')
      expect(css).toContain('.board-item.is-error')
      expect(css).toContain('.sidebar-drop-hint-strip')
      expect(css).toMatch(/\.sidebar-board\s*\{[\s\S]*border-top:\s*1px solid var\(--border-subtle\);/)
      expect(css).toMatch(/\.sidebar-board-header\s*\{[\s\S]*position:\s*sticky;/)
      expect(css).toContain('.sidebar-batch-dock')
      expect(css).toContain('.left-sidebar .sidebar-session-row.is-batch-selected')
    })

    it('docks active/PIN board at bottom below tree and batch dock, with hover-reveal add project in workspace header', () => {
      const componentsDir = path.resolve(__dirname, '../src/renderer/components')
      const sidebarDir = path.join(componentsDir, 'sidebar')
      const tsx = fs.readFileSync(path.join(componentsDir, 'LeftSidebar.tsx'), 'utf8')
      const filterBarTsx = fs.readFileSync(path.join(sidebarDir, 'SidebarFilterBar.tsx'), 'utf8')
      const boardTsx = fs.readFileSync(path.join(sidebarDir, 'SidebarBoardSection.tsx'), 'utf8')
      const allSidebarSrc = [
        tsx,
        ...fs
          .readdirSync(sidebarDir)
          .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
          .sort()
          .map((name) => fs.readFileSync(path.join(sidebarDir, name), 'utf8'))
      ].join('\n')
      const css = readRendererStyles()
      const headerIdx = tsx.indexOf('sidebar-tree-header')
      const splitAddIdx = tsx.indexOf('className="sidebar-split-add"')
      const treeIdx = tsx.indexOf('className="scroll-area sidebar-tree-scroll"')
      const batchIdx = tsx.indexOf('<SidebarBatchDock')
      const boardIdx = tsx.indexOf('<SidebarBoardSection')
      expect(headerIdx).toBeGreaterThan(-1)
      expect(splitAddIdx).toBeGreaterThan(headerIdx)
      expect(treeIdx).toBeGreaterThan(splitAddIdx)
      expect(batchIdx).toBeGreaterThan(treeIdx)
      expect(boardIdx).toBeGreaterThan(batchIdx)
      expect(filterBarTsx).toContain('className="sidebar-batch-dock"')
      expect(boardTsx).toContain('className="sidebar-board-header"')
      expect(allSidebarSrc).not.toContain('className="sidebar-footer"')
      expect(boardTsx).toContain('const isBoardCompact = boardCollapsed || isBoardEmpty')
      expect(css).toMatch(/\.sidebar-tree-header-actions\s*\{[\s\S]*opacity:\s*0;/)
      expect(css).toMatch(/\.sidebar-tree-header:hover\s+\.sidebar-tree-header-actions/)
    })
  })

  describe('Direct Shift/Ctrl multi-select & auto-popped batch menu', () => {
    it('computes exact top-to-bottom visual tree order and skips collapsed groups/projects', () => {
      const pg1 = makeProjectGroup({ id: 'pg-1', sortOrder: 0, collapsed: false })
      const pg2 = makeProjectGroup({ id: 'pg-2', sortOrder: 1, collapsed: true })
      const p1 = makeProject({ id: 'p-1', groupId: 'pg-1', sortOrder: 0 })
      const p2 = makeProject({ id: 'p-2', groupId: 'pg-2', sortOrder: 0 })
      const p3 = makeProject({ id: 'p-3', groupId: null, sortOrder: 0 })
      const p4 = makeProject({ id: 'p-4', groupId: null, sortOrder: 1 })
      const sg1 = makeSessionGroup({ id: 'sg-1', projectId: 'p-1', sortOrder: 0, collapsed: false })
      const sg2 = makeSessionGroup({ id: 'sg-2', projectId: 'p-1', sortOrder: 1, collapsed: true })

      const sessions = [
        makeSession({ id: 's-p3-ungrouped', projectId: 'p-3', sortOrder: 0 }),
        makeSession({ id: 's-p1-ungrouped', projectId: 'p-1', groupId: null, sortOrder: 0 }),
        makeSession({ id: 's-p1-sg1-b', projectId: 'p-1', groupId: 'sg-1', sortOrder: 1 }),
        makeSession({ id: 's-p1-sg1-a', projectId: 'p-1', groupId: 'sg-1', sortOrder: 0 }),
        makeSession({ id: 's-p1-sg2-hidden', projectId: 'p-1', groupId: 'sg-2', sortOrder: 0 }),
        makeSession({ id: 's-p2-pg-collapsed', projectId: 'p-2', sortOrder: 0 }),
        makeSession({ id: 's-p4-proj-collapsed', projectId: 'p-4', sortOrder: 0 })
      ]

      const filterVisibility = computeSidebarFilterVisibility({
        projectGroups: [pg1, pg2],
        projects: [p1, p2, p3, p4],
        sessionGroups: [sg1, sg2],
        filteredSessions: sessions,
        searchQuery: '',
        activeTagFilter: null,
        filterCollapsedOverrideIds: new Set()
      })

      const ordered = computeOrderedVisibleTreeSessionIds({
        projectGroups: [pg1, pg2],
        projects: [p1, p2, p3, p4],
        sessionGroups: [sg1, sg2],
        filteredSessions: sessions,
        collapsedProjectIds: new Set(['p-4']),
        filterVisibility,
        filterCollapsedOverrideIds: new Set()
      })

      expect(ordered).toEqual([
        's-p1-sg1-a',
        's-p1-sg1-b',
        's-p1-ungrouped',
        's-p3-ungrouped'
      ])
    })

    it('handles Ctrl+Click toggle, Shift+Click range (down/up/shrink), Ctrl+Shift+Click additive range, and plain-click exit vs manual batch mode', () => {
      const ordered = ['s-1', 's-2', 's-3', 's-4', 's-5', 's-6']

      // 1. Ctrl+Click from normal mode enters modifier multi-select with ONLY clicked session (never silently includes activeSessionId)
      const r1 = resolveSessionMultiSelectClick({
        clickedSessionId: 's-4',
        orderedVisibleIds: ordered,
        selectedSessionIds: [],
        anchorSessionId: null,
        activeSessionId: 's-1',
        batchMode: false,
        batchEntrySource: null,
        ctrlOrMeta: true,
        shift: false
      })
      expect(r1).toEqual({
        kind: 'update-selection',
        nextSelectedIds: ['s-4'],
        nextBatchMode: true,
        nextBatchEntrySource: 'modifier',
        nextAnchorSessionId: 's-4'
      })

      // 2. Ctrl+Click a second session adds it and moves anchor
      const r2 = resolveSessionMultiSelectClick({
        clickedSessionId: 's-6',
        orderedVisibleIds: ordered,
        selectedSessionIds: r1.nextSelectedIds,
        anchorSessionId: r1.nextAnchorSessionId,
        activeSessionId: 's-1',
        batchMode: r1.nextBatchMode,
        batchEntrySource: r1.nextBatchEntrySource,
        ctrlOrMeta: true,
        shift: false
      })
      expect(r2.nextSelectedIds).toEqual(['s-4', 's-6'])
      expect(r2.nextAnchorSessionId).toBe('s-6')
      expect(r2.nextBatchMode).toBe(true)

      // 3. Ctrl+Click unchecking the last remaining session auto-exits modifier multi-select
      const rUncheckLast = resolveSessionMultiSelectClick({
        clickedSessionId: 's-4',
        orderedVisibleIds: ordered,
        selectedSessionIds: ['s-4'],
        anchorSessionId: 's-4',
        activeSessionId: 's-1',
        batchMode: true,
        batchEntrySource: 'modifier',
        ctrlOrMeta: true,
        shift: false
      })
      expect(rUncheckLast.nextSelectedIds).toEqual([])
      expect(rUncheckLast.nextBatchMode).toBe(false)
      expect(rUncheckLast.nextBatchEntrySource).toBeNull()

      // 4. Shift+Click from normal mode uses activeSessionId as anchor and selects range inclusively
      const rShiftDown = resolveSessionMultiSelectClick({
        clickedSessionId: 's-5',
        orderedVisibleIds: ordered,
        selectedSessionIds: [],
        anchorSessionId: null,
        activeSessionId: 's-2',
        batchMode: false,
        batchEntrySource: null,
        ctrlOrMeta: false,
        shift: true
      })
      expect(rShiftDown).toEqual({
        kind: 'update-selection',
        nextSelectedIds: ['s-2', 's-3', 's-4', 's-5'],
        nextBatchMode: true,
        nextBatchEntrySource: 'modifier',
        nextAnchorSessionId: 's-2',
        shouldClearBrowserSelection: true
      })

      // 5. Subsequent Shift+Click upward or shrinking keeps anchor fixed at s-2
      const rShiftShrink = resolveSessionMultiSelectClick({
        clickedSessionId: 's-3',
        orderedVisibleIds: ordered,
        selectedSessionIds: rShiftDown.nextSelectedIds,
        anchorSessionId: rShiftDown.nextAnchorSessionId,
        activeSessionId: 's-2',
        batchMode: true,
        batchEntrySource: 'modifier',
        ctrlOrMeta: false,
        shift: true
      })
      expect(rShiftShrink.nextSelectedIds).toEqual(['s-2', 's-3'])
      expect(rShiftShrink.nextAnchorSessionId).toBe('s-2')

      const rShiftUp = resolveSessionMultiSelectClick({
        clickedSessionId: 's-1',
        orderedVisibleIds: ordered,
        selectedSessionIds: rShiftShrink.nextSelectedIds,
        anchorSessionId: rShiftShrink.nextAnchorSessionId,
        activeSessionId: 's-2',
        batchMode: true,
        batchEntrySource: 'modifier',
        ctrlOrMeta: false,
        shift: true
      })
      expect(rShiftUp.nextSelectedIds).toEqual(['s-1', 's-2'])
      expect(rShiftUp.nextAnchorSessionId).toBe('s-2')

      // 6. Ctrl+Shift+Click performs additive range union
      const rAdditive = resolveSessionMultiSelectClick({
        clickedSessionId: 's-6',
        orderedVisibleIds: ordered,
        selectedSessionIds: ['s-1', 's-4'],
        anchorSessionId: 's-4',
        activeSessionId: 's-1',
        batchMode: true,
        batchEntrySource: 'modifier',
        ctrlOrMeta: true,
        shift: true
      })
      expect(rAdditive.nextSelectedIds).toEqual(['s-1', 's-4', 's-5', 's-6'])
      expect(rAdditive.nextAnchorSessionId).toBe('s-4')

      // 7. Plain click exits modifier-entered multi-select and opens the clicked session
      const rPlainExit = resolveSessionMultiSelectClick({
        clickedSessionId: 's-3',
        orderedVisibleIds: ordered,
        selectedSessionIds: ['s-1', 's-2'],
        anchorSessionId: 's-2',
        activeSessionId: 's-1',
        batchMode: true,
        batchEntrySource: 'modifier',
        ctrlOrMeta: false,
        shift: false
      })
      expect(rPlainExit).toEqual({
        kind: 'open-session',
        nextSelectedIds: [],
        nextBatchMode: false,
        nextBatchEntrySource: null,
        nextAnchorSessionId: 's-3'
      })

      // 8. Plain click in manual batch mode toggles selection and keeps manual mode open
      const rManualToggle = resolveSessionMultiSelectClick({
        clickedSessionId: 's-3',
        orderedVisibleIds: ordered,
        selectedSessionIds: ['s-3'],
        anchorSessionId: 's-3',
        activeSessionId: 's-1',
        batchMode: true,
        batchEntrySource: 'manual',
        ctrlOrMeta: false,
        shift: false
      })
      expect(rManualToggle).toEqual({
        kind: 'update-selection',
        nextSelectedIds: [],
        nextBatchMode: true,
        nextBatchEntrySource: 'manual',
        nextAnchorSessionId: 's-3'
      })
    })

    it('atomically enables/disables batchMode and prunes selection via setBatchSelection', async () => {
      const s1 = makeSession({ id: 's-1', projectId: 'p-1' })
      const s2 = makeSession({ id: 's-2', projectId: 'p-1' })
      const mock = createMockTransport({
        projectGroups: [],
        projects: [makeProject({ id: 'p-1' })],
        sessionGroups: [],
        sessions: [s1, s2]
      })
      const store = createWorkspaceStore({
        transport: mock.transport,
        getTransportMode: () => 'local-ipc'
      })
      await store.getState().refreshWorkspace()

      store.getState().setBatchSelection(['s-1', 's-2', 'ghost'], true)
      expect(store.getState().batchMode).toBe(true)
      expect(store.getState().selectedSessionIds).toEqual(['s-1', 's-2'])

      store.getState().setBatchSelection([], false)
      expect(store.getState().batchMode).toBe(false)
      expect(store.getState().selectedSessionIds).toEqual([])
    })

    it('wires direct Shift/Ctrl selection, batch context menu, and bottom pop-up dock in LeftSidebar.tsx', () => {
      const componentsDir = path.resolve(__dirname, '../src/renderer/components')
      const sidebarDir = path.join(componentsDir, 'sidebar')
      const src = [
        path.join(componentsDir, 'LeftSidebar.tsx'),
        ...fs
          .readdirSync(sidebarDir)
          .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
          .sort()
          .map((name) => path.join(sidebarDir, name))
      ]
        .map((file) => fs.readFileSync(file, 'utf8'))
        .join('\n')
      expect(src).toContain('computeOrderedVisibleTreeSessionIds')
      expect(src).toContain('resolveSessionMultiSelectClick')
      expect(src).toContain('handleSessionInteraction')
      expect(src).toContain('handleShiftArrowSession')
      expect(src).toContain('openBatchSessionContextMenu')
      expect(src).toContain('sidebar-batch-dock')
      expect(src).toContain('sidebar-batch-toolbar')
      expect(src).toContain('sidebar-batch-drawer')
      expect(src).toContain('is-batch-selected')
    })

    it('summarizes pin, archive, tag, and group states for context-aware compact batch actions', () => {
      expect(summarizeBatchSelectionState([])).toEqual({
        total: 0,
        pinnedCount: 0,
        archivedCount: 0,
        pinState: 'none',
        archiveState: 'none',
        commonTags: [],
        partialTags: [],
        commonGroupId: 'empty'
      })

      const s1 = makeSession({
        id: 's-1',
        projectId: 'p-1',
        pinned: true,
        archivedAt: null,
        tags: ['feat', 'review'],
        groupId: 'sg-1'
      })
      const s2 = makeSession({
        id: 's-2',
        projectId: 'p-1',
        pinned: true,
        archivedAt: null,
        tags: ['feat', 'bug'],
        groupId: 'sg-1'
      })
      expect(summarizeBatchSelectionState([s1, s2])).toEqual({
        total: 2,
        pinnedCount: 2,
        archivedCount: 0,
        pinState: 'all',
        archiveState: 'none',
        commonTags: ['feat'],
        partialTags: ['review', 'bug'],
        commonGroupId: 'sg-1'
      })

      const s3 = makeSession({
        id: 's-3',
        projectId: 'p-1',
        pinned: false,
        archivedAt: 1700000000000,
        tags: ['feat'],
        groupId: null
      })
      expect(summarizeBatchSelectionState([s1, s3])).toEqual({
        total: 2,
        pinnedCount: 1,
        archivedCount: 1,
        pinState: 'mixed',
        archiveState: 'mixed',
        commonTags: ['feat'],
        partialTags: ['review'],
        commonGroupId: 'mixed'
      })
    })
  })
})
