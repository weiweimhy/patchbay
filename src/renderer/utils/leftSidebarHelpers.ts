import type { Project, ProjectGroup, Session, SessionGroup } from '@shared/types'

export interface ProjectGroupColorPreset {
  id: string
  label: string
  value: string
}

export const PROJECT_GROUP_COLOR_PRESETS: readonly ProjectGroupColorPreset[] = [
  { id: 'blue', label: '群青蓝', value: '#4f8cff' },
  { id: 'emerald', label: '翡翠绿', value: '#34d399' },
  { id: 'amber', label: '琥珀金', value: '#fbbf24' },
  { id: 'violet', label: '星云紫', value: '#a78bfa' },
  { id: 'coral', label: '珊瑚红', value: '#f87171' },
  { id: 'cyan', label: '冰川青', value: '#22d3ee' },
  { id: 'pink', label: '蔷薇粉', value: '#f472b6' },
  { id: 'slate', label: '钛灰', value: '#94a3b8' }
] as const

export interface SessionStatusVisual {
  dotClass: Session['status']
  label: string
}

/**
 * Derive visual status dot & tooltip label for a session.
 * Fixes the gap where `unread === true && status === 'idle'` previously rendered a dull gray idle dot.
 */
export function resolveSessionStatusVisual(
  session: Pick<Session, 'status' | 'unread'>
): SessionStatusVisual {
  if (session.status === 'waiting-approval') {
    return { dotClass: 'waiting-approval', label: '等待审批' }
  }
  if (session.status === 'running') {
    return { dotClass: 'running', label: '运行中' }
  }
  if (session.status === 'error') {
    return { dotClass: 'error', label: '运行出错' }
  }
  if (session.status === 'completed-unread') {
    return { dotClass: 'completed-unread', label: '已完成未读' }
  }
  if (session.unread) {
    return { dotClass: 'completed-unread', label: '有未读消息' }
  }
  return { dotClass: 'idle', label: '空闲' }
}

export interface BoardStatusCounts {
  total: number
  waitingApproval: number
  running: number
  error: number
  unread: number
}

export function summarizeBoardStatusCounts(
  board: ReadonlyArray<Pick<Session, 'status' | 'unread'>>
): BoardStatusCounts {
  let waitingApproval = 0
  let running = 0
  let error = 0
  let unread = 0
  for (const s of board) {
    if (s.status === 'waiting-approval') waitingApproval++
    else if (s.status === 'running') running++
    else if (s.status === 'error') error++
    else if (s.status === 'completed-unread' || s.unread) unread++
  }
  return {
    total: board.length,
    waitingApproval,
    running,
    error,
    unread
  }
}

export function sortProjectGroupsByOrder<T extends Pick<ProjectGroup, 'sortOrder' | 'createdAt'>>(
  projectGroups: ReadonlyArray<T>
): T[] {
  return [...projectGroups].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt
  )
}

export function sortProjectsByOrder<T extends Pick<Project, 'sortOrder' | 'createdAt'>>(
  projects: ReadonlyArray<T>
): T[] {
  return [...projects].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
}

export function sortSessionGroupsByOrder<T extends Pick<SessionGroup, 'sortOrder' | 'createdAt'>>(
  sessionGroups: ReadonlyArray<T>
): T[] {
  return [...sessionGroups].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt
  )
}

export function sortSessionsByOrder<T extends Pick<Session, 'sortOrder' | 'createdAt'>>(
  sessions: ReadonlyArray<T>
): T[] {
  return [...sessions].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
}

export interface BatchMoveTargetGroupsResult {
  isSingleProject: boolean
  projectId: string | null
  projectCount: number
  groups: SessionGroup[]
  hint: string | null
}

/**
 * Resolve valid target single-layer session groups for batch move-group operations.
 * - Cross-project selection (> 1 project) is restricted to "ungrouped" only to prevent cross-project group corruption.
 * - Single-project selection strictly lists that project's session groups sorted by sortOrder.
 */
export function resolveBatchMoveTargetGroups(
  selectedSessions: ReadonlyArray<Pick<Session, 'id' | 'projectId'>>,
  sessionGroups: ReadonlyArray<SessionGroup>
): BatchMoveTargetGroupsResult {
  if (selectedSessions.length === 0) {
    return {
      isSingleProject: false,
      projectId: null,
      projectCount: 0,
      groups: [],
      hint: null
    }
  }

  const projectIds = new Set<string>()
  for (const s of selectedSessions) {
    projectIds.add(s.projectId)
  }

  if (projectIds.size === 1) {
    const projectId = [...projectIds][0]
    const groups = sortSessionGroupsByOrder(
      sessionGroups.filter((g) => g.projectId === projectId)
    )
    return {
      isSingleProject: true,
      projectId,
      projectCount: 1,
      groups,
      hint: null
    }
  }

  return {
    isSingleProject: false,
    projectId: null,
    projectCount: projectIds.size,
    groups: [],
    hint: `已跨 ${projectIds.size} 个项目选择会话，仅支持移回「未分组」`
  }
}

export function isSidebarFilterActive(
  searchQuery: string,
  activeTagFilter: string | null
): boolean {
  return Boolean(searchQuery.trim() || activeTagFilter)
}

export interface SidebarFilterVisibilityInput {
  projectGroups: ReadonlyArray<Pick<ProjectGroup, 'id' | 'collapsed'>>
  projects: ReadonlyArray<Pick<Project, 'id' | 'groupId' | 'name'>>
  sessionGroups: ReadonlyArray<Pick<SessionGroup, 'id' | 'projectId' | 'collapsed'>>
  filteredSessions: ReadonlyArray<Pick<Session, 'id' | 'projectId' | 'groupId'>>
  searchQuery: string
  activeTagFilter: string | null
}

export interface SidebarFilterVisibility {
  filterActive: boolean
  visibleProjectGroupIds: Set<string>
  visibleProjectIds: Set<string>
  visibleSessionGroupIds: Set<string>
  effectiveProjectGroupExpanded: Map<string, boolean>
  effectiveSessionGroupExpanded: Map<string, boolean>
  hasAnyMatch: boolean
}

/**
 * Compute temporary expand/hide visibility when search or tag filters are active.
 * Persisted `collapsed` flags are never mutated; matching groups auto-expand and 0-hit groups hide.
 */
export function computeSidebarFilterVisibility(
  input: SidebarFilterVisibilityInput
): SidebarFilterVisibility {
  const filterActive = isSidebarFilterActive(input.searchQuery, input.activeTagFilter)
  const visibleProjectGroupIds = new Set<string>()
  const visibleProjectIds = new Set<string>()
  const visibleSessionGroupIds = new Set<string>()
  const effectiveProjectGroupExpanded = new Map<string, boolean>()
  const effectiveSessionGroupExpanded = new Map<string, boolean>()

  if (!filterActive) {
    for (const pg of input.projectGroups) {
      visibleProjectGroupIds.add(pg.id)
      effectiveProjectGroupExpanded.set(pg.id, !pg.collapsed)
    }
    for (const p of input.projects) {
      visibleProjectIds.add(p.id)
    }
    for (const sg of input.sessionGroups) {
      visibleSessionGroupIds.add(sg.id)
      effectiveSessionGroupExpanded.set(sg.id, !sg.collapsed)
    }
    return {
      filterActive: false,
      visibleProjectGroupIds,
      visibleProjectIds,
      visibleSessionGroupIds,
      effectiveProjectGroupExpanded,
      effectiveSessionGroupExpanded,
      hasAnyMatch: true
    }
  }

  const q = input.searchQuery.trim().toLowerCase()
  const matchedProjectsBySession = new Set<string>()
  const matchedSessionGroupIds = new Set<string>()

  for (const s of input.filteredSessions) {
    matchedProjectsBySession.add(s.projectId)
    if (s.groupId) {
      matchedSessionGroupIds.add(s.groupId)
    }
  }

  for (const sg of input.sessionGroups) {
    const hasHit = matchedSessionGroupIds.has(sg.id)
    if (hasHit) {
      visibleSessionGroupIds.add(sg.id)
      effectiveSessionGroupExpanded.set(sg.id, true)
    } else {
      effectiveSessionGroupExpanded.set(sg.id, false)
    }
  }

  for (const p of input.projects) {
    const projectNameHit = !input.activeTagFilter && q.length > 0 && p.name.toLowerCase().includes(q)
    if (matchedProjectsBySession.has(p.id) || projectNameHit) {
      visibleProjectIds.add(p.id)
    }
  }

  for (const pg of input.projectGroups) {
    const hasVisibleMember = input.projects.some(
      (p) => p.groupId === pg.id && visibleProjectIds.has(p.id)
    )
    if (hasVisibleMember) {
      visibleProjectGroupIds.add(pg.id)
      effectiveProjectGroupExpanded.set(pg.id, true)
    } else {
      effectiveProjectGroupExpanded.set(pg.id, false)
    }
  }

  return {
    filterActive: true,
    visibleProjectGroupIds,
    visibleProjectIds,
    visibleSessionGroupIds,
    effectiveProjectGroupExpanded,
    effectiveSessionGroupExpanded,
    hasAnyMatch: visibleProjectIds.size > 0 || input.filteredSessions.length > 0
  }
}

export type DragPayload =
  | { kind: 'project'; id: string }
  | { kind: 'session'; id: string; projectId: string }

export type DropTargetKind =
  | 'project-group'
  | 'project'
  | 'session-group'
  | 'session'
  | 'ungrouped-projects'

export type DropPosition = 'before' | 'into' | 'after'

export interface DropIndicator {
  targetKind: DropTargetKind
  targetId: string
  position: DropPosition
}

export interface DropTargetDescriptor {
  targetKind: DropTargetKind
  targetId: string
  projectId?: string
}

export function canAcceptDrop(
  payload: DragPayload | null,
  target: DropTargetDescriptor
): boolean {
  if (!payload) return false
  if (payload.kind === 'project') {
    if (target.targetKind === 'project-group' || target.targetKind === 'ungrouped-projects') {
      return true
    }
    if (target.targetKind === 'project') {
      return target.targetId !== payload.id
    }
    return false
  }

  // payload.kind === 'session'
  if (!target.projectId || target.projectId !== payload.projectId) {
    return false
  }
  if (target.targetKind === 'project' || target.targetKind === 'session-group') {
    return true
  }
  if (target.targetKind === 'session') {
    return target.targetId !== payload.id
  }
  return false
}

export function computeProjectReorderItems(
  projects: ReadonlyArray<Pick<Project, 'id' | 'groupId' | 'sortOrder' | 'createdAt'>>,
  draggedId: string,
  targetGroupId: string | null,
  anchorProjectId?: string,
  position: 'before' | 'after' = 'before'
): Array<{ id: string; groupId: string | null; sortOrder: number }> | null {
  if (anchorProjectId && draggedId === anchorProjectId) return null
  const dragged = projects.find((p) => p.id === draggedId)
  if (!dragged) return null

  const siblings = sortProjectsByOrder(
    projects.filter((p) => p.groupId === targetGroupId && p.id !== draggedId)
  )

  let insertIdx = siblings.length
  if (anchorProjectId) {
    const idx = siblings.findIndex((p) => p.id === anchorProjectId)
    if (idx >= 0) {
      insertIdx = position === 'after' ? idx + 1 : idx
    }
  }

  siblings.splice(insertIdx, 0, { ...dragged, groupId: targetGroupId })
  return siblings.map((p, idx) => ({
    id: p.id,
    groupId: targetGroupId,
    sortOrder: idx
  }))
}

/**
 * Compute new `sortOrder` assignments for active (non-archived) sessions within a project & group.
 * Archived sessions are strictly excluded so hidden archived rows never skew active ordering.
 */
export function computeSessionReorderItems(
  sessions: ReadonlyArray<
    Pick<Session, 'id' | 'projectId' | 'groupId' | 'sortOrder' | 'createdAt' | 'archivedAt'>
  >,
  projectId: string,
  targetGroupId: string | null,
  draggedId: string,
  anchorSessionId?: string,
  position: 'before' | 'after' = 'before'
): Array<{ id: string; groupId: string | null; sortOrder: number }> | null {
  if (anchorSessionId && draggedId === anchorSessionId) return null
  const dragged = sessions.find((s) => s.id === draggedId)
  if (!dragged || dragged.projectId !== projectId || dragged.archivedAt !== null) {
    return null
  }

  const siblings = sortSessionsByOrder(
    sessions.filter(
      (s) =>
        s.projectId === projectId &&
        s.groupId === targetGroupId &&
        s.id !== draggedId &&
        s.archivedAt === null
    )
  )

  let insertIdx = siblings.length
  if (anchorSessionId) {
    const idx = siblings.findIndex((s) => s.id === anchorSessionId)
    if (idx >= 0) {
      insertIdx = position === 'after' ? idx + 1 : idx
    }
  }

  siblings.splice(insertIdx, 0, { ...dragged, groupId: targetGroupId })
  return siblings.map((s, idx) => ({
    id: s.id,
    groupId: targetGroupId,
    sortOrder: idx
  }))
}

export function parseSessionTagsInput(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(/[\s,，]+/)) {
    const cleaned = part.trim().replace(/^#+/, '')
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
  }
  return result
}

export const DEFAULT_COLLAPSED_TAG_LIMIT = 5

export function resolveVisibleTagStrip(
  allTags: ReadonlyArray<string>,
  activeTagFilter: string | null,
  expanded: boolean,
  maxCollapsed = DEFAULT_COLLAPSED_TAG_LIMIT
): { visibleTags: string[]; hiddenCount: number } {
  if (expanded || allTags.length <= maxCollapsed) {
    return { visibleTags: [...allTags], hiddenCount: 0 }
  }

  const slice = allTags.slice(0, maxCollapsed)
  if (activeTagFilter && allTags.includes(activeTagFilter) && !slice.includes(activeTagFilter)) {
    slice[slice.length - 1] = activeTagFilter
  }

  return {
    visibleTags: slice,
    hiddenCount: Math.max(0, allTags.length - slice.length)
  }
}
