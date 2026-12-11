import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Project, ProjectGroup, Session, SessionGroup } from '@shared/types'
import {
  canAcceptDrop,
  computeActiveSidebarPath,
  computeProjectReorderItems,
  computeRevealSessionPlan,
  computeSessionGroupReorderIds,
  computeSessionReorderItems,
  computeSidebarFilterVisibility,
  formatCollapsedStatusSummaryTooltip,
  formatSidebarSessionTooltip,
  getSessionGroupArchiveEligibility,
  makeFilterCollapseKey,
  parseSessionTagsInput,
  resolveBatchMoveTargetGroups,
  resolveEffectiveSessionStatus,
  resolveSessionRowStatusMeta,
  resolveSessionStatusVisual,
  resolveSidebarTagStripMode,
  resolveVisibleTagStrip,
  sortProjectGroupsByOrder,
  sortSessionGroupsByOrder,
  summarizeBoardStatusCounts
} from '@renderer/utils/leftSidebarHelpers'
import { SIDE_CHAT_SESSION_TAG } from '@renderer/utils/chatSelectionHelpers'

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

function collectRendererSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectRendererSourceFiles(full))
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('P5.3 LeftSidebar helpers & static guardrails', () => {
  describe('resolveBatchMoveTargetGroups (cross-project safety)', () => {
    const sessionGroups: SessionGroup[] = [
      makeSessionGroup({ id: 'sg-a2', projectId: 'proj-a', name: 'A-后端', sortOrder: 2 }),
      makeSessionGroup({ id: 'sg-a1', projectId: 'proj-a', name: 'A-前端', sortOrder: 1 }),
      makeSessionGroup({ id: 'sg-b1', projectId: 'proj-b', name: 'B-核心', sortOrder: 0 })
    ]

    it('returns empty groups and no hint when nothing is selected', () => {
      expect(resolveBatchMoveTargetGroups([], sessionGroups)).toEqual({
        isSingleProject: false,
        projectId: null,
        projectCount: 0,
        groups: [],
        hint: null
      })
    })

    it('lists strictly the common project session groups sorted by sortOrder for single-project selections', () => {
      const res = resolveBatchMoveTargetGroups(
        [
          { id: 's1', projectId: 'proj-a' },
          { id: 's2', projectId: 'proj-a' }
        ],
        sessionGroups
      )
      expect(res.isSingleProject).toBe(true)
      expect(res.projectId).toBe('proj-a')
      expect(res.projectCount).toBe(1)
      expect(res.hint).toBeNull()
      expect(res.groups.map((g) => g.id)).toEqual(['sg-a1', 'sg-a2'])
    })

    it('restricts cross-project selections to ungrouped only and provides an explicit hint', () => {
      const res = resolveBatchMoveTargetGroups(
        [
          { id: 's1', projectId: 'proj-a' },
          { id: 's3', projectId: 'proj-b' }
        ],
        sessionGroups
      )
      expect(res.isSingleProject).toBe(false)
      expect(res.projectId).toBeNull()
      expect(res.projectCount).toBe(2)
      expect(res.groups).toEqual([])
      expect(res.hint).toContain('未分组')
      expect(res.hint).toContain('2')
    })
  })

  describe('computeSidebarFilterVisibility (auto-expand & hide empty groups)', () => {
    const projectGroups = [
      makeProjectGroup({ id: 'pg-1', collapsed: true, sortOrder: 0 }),
      makeProjectGroup({ id: 'pg-2', collapsed: false, sortOrder: 1 })
    ]
    const projects = [
      makeProject({ id: 'p-1', groupId: 'pg-1', name: 'Patchbay' }),
      makeProject({ id: 'p-2', groupId: 'pg-2', name: 'Billing' }),
      makeProject({ id: 'p-3', groupId: null, name: 'Standalone' })
    ]
    const sessionGroups = [
      makeSessionGroup({ id: 'sg-1', projectId: 'p-1', collapsed: true }),
      makeSessionGroup({ id: 'sg-2', projectId: 'p-1', collapsed: false }),
      makeSessionGroup({ id: 'sg-3', projectId: 'p-2', collapsed: false })
    ]

    it('respects persisted collapsed states and shows all groups when no filter is active', () => {
      const vis = computeSidebarFilterVisibility({
        projectGroups,
        projects,
        sessionGroups,
        filteredSessions: [],
        searchQuery: '   ',
        activeTagFilter: null
      })
      expect(vis.filterActive).toBe(false)
      expect(vis.hasAnyMatch).toBe(true)
      expect(vis.visibleProjectGroupIds).toEqual(new Set(['pg-1', 'pg-2']))
      expect(vis.visibleSessionGroupIds).toEqual(new Set(['sg-1', 'sg-2', 'sg-3']))
      expect(vis.effectiveProjectGroupExpanded.get('pg-1')).toBe(false)
      expect(vis.effectiveProjectGroupExpanded.get('pg-2')).toBe(true)
      expect(vis.effectiveSessionGroupExpanded.get('sg-1')).toBe(false)
    })

    it('auto-expands matching collapsed groups and hides 0-hit groups when filtering', () => {
      const vis = computeSidebarFilterVisibility({
        projectGroups,
        projects,
        sessionGroups,
        filteredSessions: [{ id: 's-hit', projectId: 'p-1', groupId: 'sg-1' }],
        searchQuery: 'refactor',
        activeTagFilter: null
      })
      expect(vis.filterActive).toBe(true)
      expect(vis.hasAnyMatch).toBe(true)
      expect(vis.visibleProjectGroupIds).toEqual(new Set(['pg-1']))
      expect(vis.effectiveProjectGroupExpanded.get('pg-1')).toBe(true)
      expect(vis.visibleProjectIds).toEqual(new Set(['p-1']))
      expect(vis.visibleSessionGroupIds).toEqual(new Set(['sg-1']))
      expect(vis.effectiveSessionGroupExpanded.get('sg-1')).toBe(true)
      expect(vis.visibleSessionGroupIds.has('sg-2')).toBe(false)
      expect(vis.visibleProjectGroupIds.has('pg-2')).toBe(false)
    })

    it('reports hasAnyMatch=false when active tag or query matches nothing', () => {
      const vis = computeSidebarFilterVisibility({
        projectGroups,
        projects,
        sessionGroups,
        filteredSessions: [],
        searchQuery: '',
        activeTagFilter: 'non-existent-tag'
      })
      expect(vis.filterActive).toBe(true)
      expect(vis.hasAnyMatch).toBe(false)
      expect(vis.visibleProjectIds.size).toBe(0)
      expect(vis.visibleProjectGroupIds.size).toBe(0)
    })

    it('matches projects by name during text search (without tag filter) and expands parent group', () => {
      const vis = computeSidebarFilterVisibility({
        projectGroups,
        projects,
        sessionGroups,
        filteredSessions: [],
        searchQuery: 'patch',
        activeTagFilter: null
      })
      expect(vis.hasAnyMatch).toBe(true)
      expect(vis.visibleProjectIds).toEqual(new Set(['p-1']))
      expect(vis.visibleProjectGroupIds).toEqual(new Set(['pg-1']))
      expect(vis.effectiveProjectGroupExpanded.get('pg-1')).toBe(true)
    })
  })

  describe('resolveSessionStatusVisual & summarizeBoardStatusCounts', () => {
    it('promotes idle + unread sessions to the unread indicator instead of gray idle', () => {
      expect(resolveSessionStatusVisual({ status: 'idle', unread: true })).toEqual({
        dotClass: 'completed-unread',
        label: '有未读消息'
      })
      expect(resolveSessionStatusVisual({ status: 'idle', unread: false })).toEqual({
        dotClass: 'idle',
        label: '空闲'
      })
    })

    it('preserves high-priority status visuals and counts board alerts accurately', () => {
      expect(resolveSessionStatusVisual({ status: 'waiting-approval', unread: true }).dotClass).toBe(
        'waiting-approval'
      )
      expect(resolveSessionStatusVisual({ status: 'running', unread: false }).dotClass).toBe(
        'running'
      )
      expect(resolveSessionStatusVisual({ status: 'error', unread: false }).dotClass).toBe('error')

      const counts = summarizeBoardStatusCounts([
        { status: 'waiting-approval', unread: false },
        { status: 'waiting-approval', unread: true },
        { status: 'waiting-input', unread: false },
        { status: 'error', unread: false },
        { status: 'running', unread: false },
        { status: 'idle', unread: true },
        { status: 'idle', unread: false }
      ])
      expect(counts).toEqual({
        total: 7,
        waitingApproval: 2,
        waitingInput: 1,
        running: 1,
        error: 1,
        unread: 1
      })
    })

    it('derives prominent row classes, badges, live sending overlay, and collapsed summary tooltips', () => {
      expect(
        resolveEffectiveSessionStatus({ id: 's-1', status: 'idle', unread: true }, { 's-1': true })
      ).toEqual({ status: 'running', unread: false })
      // waiting-approval takes precedence over optimistic sending state
      expect(
        resolveEffectiveSessionStatus(
          { id: 's-2', status: 'waiting-approval', unread: false },
          { 's-2': true }
        )
      ).toEqual({ status: 'waiting-approval', unread: false })

      expect(resolveSessionRowStatusMeta({ status: 'waiting-input', unread: false })).toMatchObject({
        dotClass: 'waiting-input',
        rowClass: 'is-waiting-input',
        badgeText: '待确认',
        badgeClass: 'is-waiting-input',
        label: '等待确认',
        isRunning: false,
        isUnread: false
      })
      expect(
        resolveEffectiveSessionStatus(
          { id: 's-q', status: 'idle', unread: false },
          {},
          { 's-q': true }
        )
      ).toEqual({ status: 'waiting-input', unread: false })
      expect(
        resolveEffectiveSessionStatus(
          { id: 's-q2', status: 'waiting-approval', unread: false },
          { 's-q2': true },
          { 's-q2': true }
        )
      ).toEqual({ status: 'waiting-approval', unread: false })
      expect(
        resolveEffectiveSessionStatus(
          { id: 's-q3', status: 'waiting-input', unread: false },
          { 's-q3': true }
        )
      ).toEqual({ status: 'waiting-input', unread: false })
      expect(resolveSessionRowStatusMeta({ status: 'running', unread: false })).toMatchObject({
        dotClass: 'running',
        rowClass: 'is-running',
        badgeText: '运行中',
        isRunning: true,
        isUnread: false
      })
      expect(resolveSessionRowStatusMeta({ status: 'completed-unread', unread: true })).toMatchObject({
        dotClass: 'completed-unread',
        rowClass: 'is-completed-unread',
        badgeText: null,
        isRunning: false,
        isUnread: true
      })
      expect(resolveSessionRowStatusMeta({ status: 'idle', unread: true })).toMatchObject({
        dotClass: 'completed-unread',
        rowClass: 'is-completed-unread',
        badgeText: null,
        isUnread: true
      })
      expect(resolveSessionRowStatusMeta({ status: 'idle', unread: false })).toMatchObject({
        dotClass: 'idle',
        rowClass: '',
        badgeText: null,
        isRunning: false,
        isUnread: false
      })

      expect(
        formatCollapsedStatusSummaryTooltip({
          total: 6,
          waitingApproval: 1,
          waitingInput: 1,
          running: 2,
          unread: 1,
          error: 1
        })
      ).toBe('1 个待审批 · 1 个待确认 · 2 个运行中 · 1 个已完成未读 · 1 个运行报错')
    })
  })

  describe('Drag & Drop validation and deterministic sortOrder calculation', () => {
    it('validates drag payload kinds and same-project session boundaries strictly', () => {
      const projPayload = { kind: 'project' as const, id: 'p-1' }
      expect(canAcceptDrop(projPayload, { targetKind: 'project-group', targetId: 'pg-1' })).toBe(true)
      expect(canAcceptDrop(projPayload, { targetKind: 'ungrouped-projects', targetId: 'ungrouped' })).toBe(true)
      expect(canAcceptDrop(projPayload, { targetKind: 'project', targetId: 'p-2' })).toBe(true)
      expect(canAcceptDrop(projPayload, { targetKind: 'project', targetId: 'p-1' })).toBe(false)
      expect(canAcceptDrop(projPayload, { targetKind: 'session-group', targetId: 'sg-1', projectId: 'p-1' })).toBe(false)
      expect(canAcceptDrop(projPayload, { targetKind: 'session', targetId: 's-1', projectId: 'p-1' })).toBe(false)

      const sessPayload = { kind: 'session' as const, id: 's-1', projectId: 'p-1' }
      expect(canAcceptDrop(sessPayload, { targetKind: 'project', targetId: 'p-1', projectId: 'p-1' })).toBe(true)
      expect(canAcceptDrop(sessPayload, { targetKind: 'session-group', targetId: 'sg-1', projectId: 'p-1' })).toBe(true)
      expect(canAcceptDrop(sessPayload, { targetKind: 'session', targetId: 's-2', projectId: 'p-1' })).toBe(true)
      expect(canAcceptDrop(sessPayload, { targetKind: 'session', targetId: 's-1', projectId: 'p-1' })).toBe(false)
      expect(canAcceptDrop(sessPayload, { targetKind: 'session', targetId: 's-3', projectId: 'p-2' })).toBe(false)
      expect(canAcceptDrop(sessPayload, { targetKind: 'project-group', targetId: 'pg-1' })).toBe(false)
      expect(canAcceptDrop(null, { targetKind: 'project-group', targetId: 'pg-1' })).toBe(false)
    })

    it('sorts projectGroups explicitly by sortOrder with createdAt tie-breaker', () => {
      const sorted = sortProjectGroupsByOrder([
        makeProjectGroup({ id: 'pg-c', sortOrder: 2, createdAt: 10 }),
        makeProjectGroup({ id: 'pg-b', sortOrder: 0, createdAt: 20 }),
        makeProjectGroup({ id: 'pg-a', sortOrder: 0, createdAt: 10 }),
        makeProjectGroup({ id: 'pg-d', sortOrder: 1, createdAt: 5 })
      ])
      expect(sorted.map((g) => g.id)).toEqual(['pg-a', 'pg-b', 'pg-d', 'pg-c'])
    })

    it('reorders projects with before/after placement and cross-group move', () => {
      const projects = [
        makeProject({ id: 'p-1', groupId: null, sortOrder: 0 }),
        makeProject({ id: 'p-2', groupId: null, sortOrder: 1 }),
        makeProject({ id: 'p-3', groupId: 'pg-1', sortOrder: 0 })
      ]

      expect(computeProjectReorderItems(projects, 'p-1', null, 'p-2', 'after')).toEqual([
        { id: 'p-2', groupId: null, sortOrder: 0 },
        { id: 'p-1', groupId: null, sortOrder: 1 }
      ])

      expect(computeProjectReorderItems(projects, 'p-2', 'pg-1', 'p-3', 'before')).toEqual([
        { id: 'p-2', groupId: 'pg-1', sortOrder: 0 },
        { id: 'p-3', groupId: 'pg-1', sortOrder: 1 }
      ])

      expect(computeProjectReorderItems(projects, 'p-1', null, 'p-1', 'before')).toBeNull()
    })

    it('excludes archived sessions when computing session sortOrder', () => {
      const sessions = [
        makeSession({ id: 's-arch', projectId: 'p-1', groupId: null, sortOrder: 0, archivedAt: 999 }),
        makeSession({ id: 's-1', projectId: 'p-1', groupId: null, sortOrder: 1, archivedAt: null }),
        makeSession({ id: 's-2', projectId: 'p-1', groupId: null, sortOrder: 2, archivedAt: null }),
        makeSession({ id: 's-3', projectId: 'p-1', groupId: null, sortOrder: 3, archivedAt: null })
      ]

      const items = computeSessionReorderItems(sessions, 'p-1', null, 's-3', 's-1', 'before')
      expect(items).toEqual([
        { id: 's-3', groupId: null, sortOrder: 0 },
        { id: 's-1', groupId: null, sortOrder: 1 },
        { id: 's-2', groupId: null, sortOrder: 2 }
      ])

      // Archived or cross-project dragged sessions are rejected
      expect(computeSessionReorderItems(sessions, 'p-1', null, 's-arch', 's-1', 'before')).toBeNull()
      expect(computeSessionReorderItems(sessions, 'p-2', null, 's-1')).toBeNull()
    })
  })

  describe('Tag parsing & collapsible tag strip', () => {
    it('parses mixed comma/whitespace tag inputs and strips # prefixes without duplicates', () => {
      expect(parseSessionTagsInput(' #bug, perf， #bug  ui/ux ')).toEqual(['bug', 'perf', 'ui/ux'])
    })

    it('keeps activeTagFilter visible even when tag strip is collapsed', () => {
      const tags = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
      const collapsed = resolveVisibleTagStrip(tags, 'g', false, 5)
      expect(collapsed.visibleTags).toEqual(['a', 'b', 'c', 'd', 'g'])
      expect(collapsed.hiddenCount).toBe(2)

      const expanded = resolveVisibleTagStrip(tags, 'g', true, 5)
      expect(expanded.visibleTags).toEqual(tags)
      expect(expanded.hiddenCount).toBe(0)
    })

    it('keeps sidebar tag strip hidden by default, expands on toggle, and shows active chip when collapsed with filter', () => {
      expect(
        resolveSidebarTagStripMode({ allTagCount: 4, activeTagFilter: null, tagFilterOpen: false })
      ).toBe('hidden')
      expect(
        resolveSidebarTagStripMode({ allTagCount: 4, activeTagFilter: null, tagFilterOpen: true })
      ).toBe('full')
      expect(
        resolveSidebarTagStripMode({ allTagCount: 4, activeTagFilter: 'bug', tagFilterOpen: false })
      ).toBe('active-chip')
      expect(
        resolveSidebarTagStripMode({ allTagCount: 4, activeTagFilter: 'bug', tagFilterOpen: true })
      ).toBe('full')
      expect(
        resolveSidebarTagStripMode({ allTagCount: 0, activeTagFilter: null, tagFilterOpen: true })
      ).toBe('hidden')
      expect(
        resolveSidebarTagStripMode({ allTagCount: 0, activeTagFilter: 'orphan', tagFilterOpen: false })
      ).toBe('active-chip')
    })

    it('surfaces visible tags in session row hover tooltip while filtering internal tags', () => {
      expect(formatSidebarSessionTooltip({ title: '修复 Diff 错位', tags: [] })).toBe(
        '修复 Diff 错位'
      )
      expect(
        formatSidebarSessionTooltip({
          title: '修复 Diff 错位',
          tags: ['bug', SIDE_CHAT_SESSION_TAG, 'ui']
        })
      ).toBe('修复 Diff 错位 · #bug #ui')
      expect(
        formatSidebarSessionTooltip({ title: '重构侧边栏', tags: ['refactor'] }, 'AGY')
      ).toBe('重构侧边栏 (AGY) · #refactor')
      expect(
        formatSidebarSessionTooltip({ title: '临时侧聊', tags: [SIDE_CHAT_SESSION_TAG] }, 'CDX')
      ).toBe('临时侧聊 (CDX)')
    })
  })

  describe('computeActiveSidebarPath (tree guide active branch tracing)', () => {
    const projects = [
      makeProject({ id: 'p-1', groupId: 'pg-1' }),
      makeProject({ id: 'p-2', groupId: 'pg-2' }),
      makeProject({ id: 'p-3', groupId: null })
    ]
    const sessions = [
      makeSession({ id: 's-grouped', projectId: 'p-1', groupId: 'sg-1' }),
      makeSession({ id: 's-ungrouped', projectId: 'p-3', groupId: null })
    ]

    it('traces project group, project, and session group for an active grouped session', () => {
      const pathRes = computeActiveSidebarPath({
        activeSessionId: 's-grouped',
        selectedProjectId: 'p-1',
        sessions,
        projects
      })
      expect(pathRes.activeSessionId).toBe('s-grouped')
      expect(pathRes.activeSessionGroupId).toBe('sg-1')
      expect(pathRes.activeProjectId).toBe('p-1')
      expect([...pathRes.activeProjectGroupIds]).toEqual(['pg-1'])
    })

    it('traces only project branch for an ungrouped active session', () => {
      const pathRes = computeActiveSidebarPath({
        activeSessionId: 's-ungrouped',
        selectedProjectId: 'p-3',
        sessions,
        projects
      })
      expect(pathRes.activeSessionId).toBe('s-ungrouped')
      expect(pathRes.activeSessionGroupId).toBeNull()
      expect(pathRes.activeProjectId).toBe('p-3')
      expect(pathRes.activeProjectGroupIds.size).toBe(0)
    })

    it('keeps project child branch quiet when only a project is selected with no active session', () => {
      const pathRes = computeActiveSidebarPath({
        activeSessionId: null,
        selectedProjectId: 'p-2',
        sessions,
        projects
      })
      expect(pathRes.activeSessionId).toBeNull()
      expect(pathRes.activeProjectId).toBeNull()
      expect(pathRes.activeSessionGroupId).toBeNull()
      expect([...pathRes.activeProjectGroupIds]).toEqual(['pg-2'])
    })

    it('includes both active session project group and separately selected project group', () => {
      const pathRes = computeActiveSidebarPath({
        activeSessionId: 's-grouped',
        selectedProjectId: 'p-2',
        sessions,
        projects
      })
      expect(pathRes.activeProjectId).toBe('p-1')
      expect(pathRes.activeSessionGroupId).toBe('sg-1')
      expect(pathRes.activeProjectGroupIds).toEqual(new Set(['pg-1', 'pg-2']))
    })
  })

  describe('computeRevealSessionPlan (board click auto-expand & reveal)', () => {
    const projectGroups = [
      makeProjectGroup({ id: 'pg-collapsed', collapsed: true }),
      makeProjectGroup({ id: 'pg-open', collapsed: false })
    ]
    const projects = [
      makeProject({ id: 'p-collapsed', groupId: 'pg-collapsed' }),
      makeProject({ id: 'p-open', groupId: 'pg-open' })
    ]
    const sessionGroups = [
      makeSessionGroup({ id: 'sg-collapsed', projectId: 'p-collapsed', collapsed: true }),
      makeSessionGroup({ id: 'sg-open', projectId: 'p-open', collapsed: false })
    ]

    it('plans expanding all collapsed ancestors (project group, project, session group)', () => {
      const session = makeSession({
        id: 's-hidden',
        projectId: 'p-collapsed',
        groupId: 'sg-collapsed'
      })
      const plan = computeRevealSessionPlan({
        session,
        projects,
        projectGroups,
        sessionGroups,
        collapsedProjectIds: new Set(['p-collapsed']),
        filterActive: false,
        filterCollapsedOverrideIds: new Set(),
        isSessionInFilteredTree: true,
        showArchived: false
      })
      expect(plan).toEqual({
        projectGroupIdToExpand: 'pg-collapsed',
        projectIdToExpand: 'p-collapsed',
        sessionGroupIdToExpand: 'sg-collapsed',
        filterOverrideKeysToClear: [],
        shouldClearFilter: false,
        shouldEnableShowArchived: false
      })
    })

    it('clears filter collapse overrides when filter is active and session matches filter', () => {
      const session = makeSession({
        id: 's-match',
        projectId: 'p-collapsed',
        groupId: 'sg-collapsed'
      })
      const overrides = new Set([
        makeFilterCollapseKey('pg', 'pg-collapsed'),
        makeFilterCollapseKey('proj', 'p-collapsed'),
        makeFilterCollapseKey('sg', 'sg-collapsed')
      ])
      const plan = computeRevealSessionPlan({
        session,
        projects,
        projectGroups,
        sessionGroups,
        collapsedProjectIds: new Set(['p-collapsed']),
        filterActive: true,
        filterCollapsedOverrideIds: overrides,
        isSessionInFilteredTree: true,
        showArchived: false
      })
      expect(plan.shouldClearFilter).toBe(false)
      expect(plan.projectGroupIdToExpand).toBeNull()
      expect(plan.projectIdToExpand).toBeNull()
      expect(plan.sessionGroupIdToExpand).toBeNull()
      expect(plan.filterOverrideKeysToClear).toEqual([
        'pg:pg-collapsed',
        'proj:p-collapsed',
        'sg:sg-collapsed'
      ])
    })

    it('resets active filter, expands collapsed persisted ancestors, and enables archived view if needed', () => {
      const session = makeSession({
        id: 's-archived',
        projectId: 'p-collapsed',
        groupId: 'sg-collapsed',
        archivedAt: 999
      })
      const plan = computeRevealSessionPlan({
        session,
        projects,
        projectGroups,
        sessionGroups,
        collapsedProjectIds: new Set(['p-collapsed']),
        filterActive: true,
        filterCollapsedOverrideIds: new Set(),
        isSessionInFilteredTree: false,
        showArchived: false
      })
      expect(plan).toEqual({
        projectGroupIdToExpand: 'pg-collapsed',
        projectIdToExpand: 'p-collapsed',
        sessionGroupIdToExpand: 'sg-collapsed',
        filterOverrideKeysToClear: [],
        shouldClearFilter: true,
        shouldEnableShowArchived: true
      })
    })
  })

  describe('Repository-wide static guardrails for renderer dialogs & LeftSidebar wiring', () => {
    it('forbids native window.confirm, window.alert, and window.prompt across all src/renderer/ files', () => {
      const rendererDir = path.resolve(__dirname, '../src/renderer')
      const files = collectRendererSourceFiles(rendererDir)
      expect(files.length).toBeGreaterThan(10)

      const nativeDialogRe = /\bwindow\.(confirm|alert|prompt)\s*\(/
      const offenders: string[] = []
      for (const file of files) {
        const src = fs.readFileSync(file, 'utf8')
        if (nativeDialogRe.test(src)) {
          offenders.push(path.relative(rendererDir, file))
        }
      }
      expect(offenders).toEqual([])
    })

    it('wires LeftSidebar to confirmAction, ContextMenuHost, deleteProject, and drag-end cleanup', () => {
      const componentsDir = path.resolve(__dirname, '../src/renderer/components')
      const sidebarDir = path.join(componentsDir, 'sidebar')
      const sidebarFiles = [
        path.join(componentsDir, 'LeftSidebar.tsx'),
        ...fs
          .readdirSync(sidebarDir)
          .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
          .sort()
          .map((name) => path.join(sidebarDir, name))
      ]
      const sidebarSrc = sidebarFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
      expect(sidebarSrc).toContain('confirmAction')
      expect(sidebarSrc).toContain('useContextMenuStore')
      expect(sidebarSrc).toContain('deleteProject')
      expect(sidebarSrc).toContain('resolveBatchMoveTargetGroups')
      expect(sidebarSrc).toContain('computeSidebarFilterVisibility')
      expect(sidebarSrc).toContain('resolveSessionStatusVisual')
      expect(sidebarSrc).toContain('onDragEnd')
      expect(sidebarSrc).toContain('openProjectGroupContextMenu')
      expect(sidebarSrc).toContain('openProjectContextMenu')
      expect(sidebarSrc).toContain('openSessionGroupContextMenu')
      expect(sidebarSrc).toContain('openSessionContextMenu')
      expect(sidebarSrc).toContain("id: 'sess-copy-id'")
      expect(sidebarSrc).toContain("id: 'sess-copy-external-id'")
      expect(sidebarSrc).toContain('copyToClipboard(session.id)')
      expect(sidebarSrc).toContain('confirmBeforeDeleteSession')
      expect(sidebarSrc).toContain("label: '不再提示'")
      expect(sidebarSrc).toContain('resolveSessionRowStatusMeta')
      expect(sidebarSrc).toContain('sidebar-status-tag')
      expect(sidebarSrc).toContain('sidebar-collapsed-status-group')
      expect(sidebarSrc).toContain('computeActiveSidebarPath')
      expect(sidebarSrc).toContain('computeRevealSessionPlan')
      expect(sidebarSrc).toContain('revealSessionInTree')
      expect(sidebarSrc).toContain('sidebar-project-children')
      expect(sidebarSrc).toContain('sidebar-session-group-children')
      expect(sidebarSrc).toContain('is-active-branch')
      expect(sidebarSrc).toContain('is-reveal-flash')

      const statusBarSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/StatusBar.tsx'),
        'utf8'
      )
      expect(statusBarSrc).not.toContain('statusbar-running-btn')
      expect(statusBarSrc).toContain('statusbar-unread-btn')
    })
  })

  describe('session group archive helpers', () => {
    it('evaluates session group archive eligibility accurately', () => {
      const sessions = [
        makeSession({ id: 's1', projectId: 'p1', groupId: 'sg1', archivedAt: 1000 }),
        makeSession({ id: 's2', projectId: 'p1', groupId: 'sg1', archivedAt: null }),
        makeSession({ id: 's3', projectId: 'p1', groupId: 'sg2', archivedAt: 2000 })
      ]

      expect(getSessionGroupArchiveEligibility('sg1', sessions)).toEqual({
        unarchivedCount: 1,
        archivedCount: 1,
        canArchive: false
      })
      expect(getSessionGroupArchiveEligibility('sg2', sessions)).toEqual({
        unarchivedCount: 0,
        archivedCount: 1,
        canArchive: true
      })
      expect(getSessionGroupArchiveEligibility('sg-empty', sessions)).toEqual({
        unarchivedCount: 0,
        archivedCount: 0,
        canArchive: true
      })
    })

    it('sorts active session groups ahead of archived groups and excludes archived groups from drag reorder', () => {
      const groups = [
        makeSessionGroup({ id: 'sg-arch', projectId: 'p1', sortOrder: 0, archivedAt: 5000 }),
        makeSessionGroup({ id: 'sg-b', projectId: 'p1', sortOrder: 2, archivedAt: null }),
        makeSessionGroup({ id: 'sg-a', projectId: 'p1', sortOrder: 1, archivedAt: null })
      ]

      expect(sortSessionGroupsByOrder(groups, ['sg-arch']).map((g) => g.id)).toEqual([
        'sg-a',
        'sg-b',
        'sg-arch'
      ])

      expect(computeSessionGroupReorderIds(groups, 'p1', 'sg-arch', 'sg-a', 'before')).toBeNull()
      expect(computeSessionGroupReorderIds(groups, 'p1', 'sg-a', 'sg-arch', 'before')).toBeNull()
      expect(computeSessionGroupReorderIds(groups, 'p1', 'sg-b', 'sg-a', 'before')).toEqual([
        'sg-b',
        'sg-a',
        'sg-arch'
      ])
    })

    it('excludes archived session groups as batch move targets when active sessions are selected', () => {
      const groups = [
        makeSessionGroup({ id: 'sg-active', projectId: 'p1', sortOrder: 0, archivedAt: null }),
        makeSessionGroup({ id: 'sg-archived', projectId: 'p1', sortOrder: 1, archivedAt: 1000 })
      ]
      const activeSelected = [makeSession({ id: 's1', projectId: 'p1', archivedAt: null })]
      const archivedOnlySelected = [makeSession({ id: 's2', projectId: 'p1', archivedAt: 2000 })]

      expect(resolveBatchMoveTargetGroups(activeSelected, groups).groups.map((g) => g.id)).toEqual([
        'sg-active'
      ])
      expect(
        resolveBatchMoveTargetGroups(archivedOnlySelected, groups).groups.map((g) => g.id)
      ).toEqual(['sg-active', 'sg-archived'])
    })

    it('requests showArchived when revealing a session in an archived session group', () => {
      const plan = computeRevealSessionPlan({
        session: makeSession({ id: 's1', projectId: 'p1', groupId: 'sg-arch', archivedAt: 1000 }),
        projects: [makeProject({ id: 'p1' })],
        projectGroups: [],
        sessionGroups: [
          makeSessionGroup({ id: 'sg-arch', projectId: 'p1', collapsed: true, archivedAt: 2000 })
        ],
        collapsedProjectIds: new Set(),
        filterActive: false,
        filterCollapsedOverrideIds: new Set(),
        isSessionInFilteredTree: false,
        showArchived: false
      })
      expect(plan.shouldEnableShowArchived).toBe(true)
      expect(plan.sessionGroupIdToExpand).toBe('sg-arch')
    })
  })
})
