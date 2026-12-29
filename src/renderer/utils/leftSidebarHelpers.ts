import type { Project, ProjectGroup, Session, SessionGroup } from '@shared/types'
import { isSideChatSession, SIDE_CHAT_SESSION_TAG } from './chatSelectionHelpers'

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
  if (session.status === 'waiting-input') {
    return { dotClass: 'waiting-input', label: '等待确认' }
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

export interface SessionRowStatusMeta {
  dotClass: Session['status']
  rowClass: string
  badgeText: string | null
  badgeClass: string
  label: string
  isRunning: boolean
  isUnread: boolean
}

/**
 * Overlay optimistic live sending state onto a persisted session record
 * without masking higher-priority waiting-approval prompts.
 */
export function resolveEffectiveSessionStatus(
  session: Pick<Session, 'id' | 'status' | 'unread'>,
  sendingBySession?: Readonly<Record<string, boolean>>,
  pendingQuestionBySession?: Readonly<Record<string, boolean>>
): Pick<Session, 'status' | 'unread'> {
  if (session.status === 'waiting-approval') {
    return { status: session.status, unread: session.unread }
  }
  if (pendingQuestionBySession?.[session.id] && session.status !== 'error') {
    return { status: 'waiting-input', unread: session.unread }
  }
  if (session.status !== 'waiting-input' && sendingBySession?.[session.id]) {
    return { status: 'running', unread: false }
  }
  return { status: session.status, unread: session.unread }
}

/**
 * Derive rich row highlight class and compact inline status badge for sidebar/board rows.
 */
export function resolveSessionRowStatusMeta(
  session: Pick<Session, 'status' | 'unread'>
): SessionRowStatusMeta {
  const visual = resolveSessionStatusVisual(session)
  switch (visual.dotClass) {
    case 'waiting-approval':
      return {
        dotClass: 'waiting-approval',
        rowClass: 'is-waiting-approval',
        badgeText: '等审批',
        badgeClass: 'is-waiting-approval',
        label: visual.label,
        isRunning: false,
        isUnread: false
      }
    case 'waiting-input':
      return {
        dotClass: 'waiting-input',
        rowClass: 'is-waiting-input',
        badgeText: '待确认',
        badgeClass: 'is-waiting-input',
        label: visual.label,
        isRunning: false,
        isUnread: Boolean(session.unread)
      }
    case 'running':
      return {
        dotClass: 'running',
        rowClass: 'is-running',
        badgeText: '运行中',
        badgeClass: 'is-running',
        label: visual.label,
        isRunning: true,
        isUnread: false
      }
    case 'completed-unread':
      return {
        dotClass: 'completed-unread',
        rowClass: 'is-completed-unread',
        badgeText: null,
        badgeClass: '',
        label: visual.label,
        isRunning: false,
        isUnread: true
      }
    case 'error':
      return {
        dotClass: 'error',
        rowClass: 'is-error',
        badgeText: '出错',
        badgeClass: 'is-error',
        label: visual.label,
        isRunning: false,
        isUnread: false
      }
    default:
      return {
        dotClass: 'idle',
        rowClass: '',
        badgeText: null,
        badgeClass: '',
        label: visual.label,
        isRunning: false,
        isUnread: false
      }
  }
}

export function formatCollapsedStatusSummaryTooltip(counts: BoardStatusCounts): string {
  const parts: string[] = []
  if (counts.waitingApproval > 0) parts.push(`${counts.waitingApproval} 个待审批`)
  if (counts.waitingInput > 0) parts.push(`${counts.waitingInput} 个待确认`)
  if (counts.running > 0) parts.push(`${counts.running} 个运行中`)
  if (counts.unread > 0) parts.push(`${counts.unread} 个已完成未读`)
  if (counts.error > 0) parts.push(`${counts.error} 个运行报错`)
  return parts.join(' · ')
}

export interface BoardStatusCounts {
  total: number
  waitingApproval: number
  waitingInput: number
  running: number
  error: number
  unread: number
}

export function summarizeBoardStatusCounts(
  board: ReadonlyArray<Pick<Session, 'status' | 'unread'>>
): BoardStatusCounts {
  let waitingApproval = 0
  let waitingInput = 0
  let running = 0
  let error = 0
  let unread = 0
  for (const s of board) {
    if (s.status === 'waiting-approval') waitingApproval++
    else if (s.status === 'waiting-input') waitingInput++
    else if (s.status === 'running') running++
    else if (s.status === 'error') error++
    else if (s.status === 'completed-unread' || s.unread) unread++
  }
  return {
    total: board.length,
    waitingApproval,
    waitingInput,
    running,
    error,
    unread
  }
}

function toPinnedGroupIdSet(
  pinnedGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
): ReadonlySet<string> | null {
  if (!pinnedGroupIds) return null
  if (Array.isArray(pinnedGroupIds)) {
    return pinnedGroupIds.length > 0 ? new Set(pinnedGroupIds) : null
  }
  const set = pinnedGroupIds as ReadonlySet<string>
  return set.size > 0 ? set : null
}

export function togglePinnedGroupId(
  currentIds: ReadonlyArray<string> | undefined,
  groupId: string
): string[] {
  const cleanId = groupId.trim()
  if (!cleanId) return [...(currentIds ?? [])]
  const seen = new Set<string>()
  const next: string[] = []
  let existed = false
  for (const raw of currentIds ?? []) {
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    if (id === cleanId) {
      existed = true
      continue
    }
    next.push(id)
  }
  if (!existed) {
    next.push(cleanId)
  }
  return next
}

export function sortProjectGroupsByOrder<
  T extends Pick<ProjectGroup, 'sortOrder' | 'createdAt'> & { id?: string }
>(
  projectGroups: ReadonlyArray<T>,
  pinnedGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
): T[] {
  const pinnedSet = toPinnedGroupIdSet(pinnedGroupIds)
  return [...projectGroups].sort((a, b) => {
    if (pinnedSet && a.id && b.id) {
      const aPinned = pinnedSet.has(a.id) ? 0 : 1
      const bPinned = pinnedSet.has(b.id) ? 0 : 1
      if (aPinned !== bPinned) return aPinned - bPinned
    }
    return a.sortOrder - b.sortOrder || a.createdAt - b.createdAt
  })
}

export function sortProjectsByOrder<T extends Pick<Project, 'sortOrder' | 'createdAt'>>(
  projects: ReadonlyArray<T>
): T[] {
  return [...projects].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
}

export interface SessionGroupArchiveEligibility {
  unarchivedCount: number
  archivedCount: number
  canArchive: boolean
}

export function getSessionGroupArchiveEligibility(
  groupId: string,
  sessions: ReadonlyArray<Pick<Session, 'groupId' | 'archivedAt'>>
): SessionGroupArchiveEligibility {
  let unarchivedCount = 0
  let archivedCount = 0
  for (const s of sessions) {
    if (s.groupId !== groupId) continue
    if (s.archivedAt === null) unarchivedCount += 1
    else archivedCount += 1
  }
  return {
    unarchivedCount,
    archivedCount,
    canArchive: unarchivedCount === 0
  }
}

export function sortSessionGroupsByOrder<
  T extends Pick<SessionGroup, 'sortOrder' | 'createdAt'> & {
    id?: string
    archivedAt?: number | null
  }
>(
  sessionGroups: ReadonlyArray<T>,
  pinnedGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
): T[] {
  const pinnedSet = toPinnedGroupIdSet(pinnedGroupIds)
  return [...sessionGroups].sort((a, b) => {
    const aArchived = a.archivedAt != null ? 1 : 0
    const bArchived = b.archivedAt != null ? 1 : 0
    if (aArchived !== bArchived) return aArchived - bArchived
    if (pinnedSet && a.id && b.id) {
      const aPinned = pinnedSet.has(a.id) ? 0 : 1
      const bPinned = pinnedSet.has(b.id) ? 0 : 1
      if (aPinned !== bPinned) return aPinned - bPinned
    }
    return a.sortOrder - b.sortOrder || a.createdAt - b.createdAt
  })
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
  selectedSessions: ReadonlyArray<
    Pick<Session, 'id' | 'projectId'> & { archivedAt?: number | null }
  >,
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
  let hasUnarchived = false
  for (const s of selectedSessions) {
    projectIds.add(s.projectId)
    if (s.archivedAt == null) {
      hasUnarchived = true
    }
  }

  if (projectIds.size === 1) {
    const projectId = [...projectIds][0]
    const groups = sortSessionGroupsByOrder(
      sessionGroups.filter(
        (g) => g.projectId === projectId && (!hasUnarchived || g.archivedAt === null)
      )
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
  filterCollapsedOverrideIds?: ReadonlySet<string>
}

export type FilterCollapseNodeKind = 'pg' | 'proj' | 'sg'

export function makeFilterCollapseKey(kind: FilterCollapseNodeKind, id: string): string {
  return `${kind}:${id}`
}

export function toggleFilterCollapseOverride(
  prev: ReadonlySet<string>,
  kind: FilterCollapseNodeKind,
  id: string
): Set<string> {
  const key = makeFilterCollapseKey(kind, id)
  const next = new Set(prev)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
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
 * Persisted `collapsed` flags are never mutated; matching groups auto-expand (unless temporarily collapsed via local overrides) and 0-hit groups hide.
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

  const overrides = input.filterCollapsedOverrideIds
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
      const isLocallyCollapsed = Boolean(overrides?.has(makeFilterCollapseKey('sg', sg.id)))
      effectiveSessionGroupExpanded.set(sg.id, !isLocallyCollapsed)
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
      const isLocallyCollapsed = Boolean(overrides?.has(makeFilterCollapseKey('pg', pg.id)))
      effectiveProjectGroupExpanded.set(pg.id, !isLocallyCollapsed)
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
  | { kind: 'project-group'; id: string }
  | { kind: 'session-group'; id: string; projectId: string }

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
  if (payload.kind === 'project-group') {
    // Strictly sibling-only reorder; nesting project groups is forbidden.
    return target.targetKind === 'project-group' && target.targetId !== payload.id
  }
  if (payload.kind === 'session-group') {
    // Strictly same-project sibling-only reorder; nesting or cross-project move is forbidden.
    return (
      target.targetKind === 'session-group' &&
      Boolean(target.projectId) &&
      target.projectId === payload.projectId &&
      target.targetId !== payload.id
    )
  }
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

export function computeProjectGroupReorderIds(
  projectGroups: ReadonlyArray<Pick<ProjectGroup, 'id' | 'sortOrder' | 'createdAt'>>,
  draggedId: string,
  anchorGroupId: string,
  position: 'before' | 'after' = 'before',
  pinnedGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
): string[] | null {
  if (draggedId === anchorGroupId) return null
  const ordered = sortProjectGroupsByOrder(projectGroups, pinnedGroupIds)
  const dragged = ordered.find((g) => g.id === draggedId)
  if (!dragged) return null
  const remaining = ordered.filter((g) => g.id !== draggedId)
  const anchorIdx = remaining.findIndex((g) => g.id === anchorGroupId)
  if (anchorIdx < 0) return null
  const insertIdx = position === 'after' ? anchorIdx + 1 : anchorIdx
  remaining.splice(insertIdx, 0, dragged)
  return remaining.map((g) => g.id)
}

export function computeSessionGroupReorderIds(
  sessionGroups: ReadonlyArray<
    Pick<SessionGroup, 'id' | 'projectId' | 'sortOrder' | 'createdAt'> & {
      archivedAt?: number | null
    }
  >,
  projectId: string,
  draggedId: string,
  anchorGroupId: string,
  position: 'before' | 'after' = 'before',
  pinnedGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
): string[] | null {
  if (draggedId === anchorGroupId) return null
  const scoped = sortSessionGroupsByOrder(
    sessionGroups.filter((g) => g.projectId === projectId),
    pinnedGroupIds
  )
  const activeGroups = scoped.filter((g) => g.archivedAt == null)
  const archivedGroups = scoped.filter((g) => g.archivedAt != null)
  const dragged = activeGroups.find((g) => g.id === draggedId)
  if (!dragged) return null
  const remaining = activeGroups.filter((g) => g.id !== draggedId)
  const anchorIdx = remaining.findIndex((g) => g.id === anchorGroupId)
  if (anchorIdx < 0) return null
  const insertIdx = position === 'after' ? anchorIdx + 1 : anchorIdx
  remaining.splice(insertIdx, 0, dragged)
  return [...remaining, ...archivedGroups].map((g) => g.id)
}

export function computeMoveGroupByOffset<
  T extends { id: string; sortOrder: number; createdAt: number }
>(
  groups: ReadonlyArray<T>,
  groupId: string,
  delta: -1 | 1,
  pinnedGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
): string[] | null {
  const pinnedSet = toPinnedGroupIdSet(pinnedGroupIds)
  if (!pinnedSet) {
    const ordered = [...groups].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt
    )
    const idx = ordered.findIndex((g) => g.id === groupId)
    if (idx < 0) return null
    const nextIdx = idx + delta
    if (nextIdx < 0 || nextIdx >= ordered.length) return null
    const [moved] = ordered.splice(idx, 1)
    ordered.splice(nextIdx, 0, moved)
    return ordered.map((g) => g.id)
  }

  const ordered = sortProjectGroupsByOrder(groups, pinnedSet)
  const targetPinned = pinnedSet.has(groupId)
  const section = ordered.filter((g) => pinnedSet.has(g.id) === targetPinned)
  const idx = section.findIndex((g) => g.id === groupId)
  if (idx < 0) return null
  const nextIdx = idx + delta
  if (nextIdx < 0 || nextIdx >= section.length) return null
  const [moved] = section.splice(idx, 1)
  section.splice(nextIdx, 0, moved)
  const other = ordered.filter((g) => pinnedSet.has(g.id) !== targetPinned)
  const combined = targetPinned ? [...section, ...other] : [...other, ...section]
  return combined.map((g) => g.id)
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

export type SidebarTagStripDisplayMode = 'hidden' | 'active-chip' | 'full'

/**
 * Determines how the left sidebar's tag filter strip should be presented:
 * - Collapsed by default (`hidden`) so it doesn't permanently consume vertical space.
 * - `full` when the user explicitly toggles the tag filter button open.
 * - `active-chip` when collapsed while a tag filter is active, keeping the active filter visible and clearable.
 */
export function resolveSidebarTagStripMode(params: {
  allTagCount: number
  activeTagFilter: string | null
  tagFilterOpen: boolean
}): SidebarTagStripDisplayMode {
  const { allTagCount, activeTagFilter, tagFilterOpen } = params
  if (allTagCount <= 0 && !activeTagFilter) {
    return 'hidden'
  }
  if (tagFilterOpen) {
    return 'full'
  }
  if (activeTagFilter) {
    return 'active-chip'
  }
  return 'hidden'
}

/**
 * Builds the hover tooltip for a sidebar session row, surfacing visible tags on hover
 * without cluttering the narrow session row with inline tag pills.
 */
export function formatSidebarSessionTooltip(
  session: Pick<Session, 'title' | 'tags'>,
  engineSuffix?: string
): string {
  const base = engineSuffix ? `${session.title} (${engineSuffix})` : session.title
  const visibleTags = session.tags.filter((t) => t && t !== SIDE_CHAT_SESSION_TAG)
  if (visibleTags.length === 0) return base
  return `${base} · ${visibleTags.map((t) => `#${t}`).join(' ')}`
}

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

export function pruneSelectedSessionIds(
  selectedIds: ReadonlyArray<string>,
  validSessionIds: ReadonlySet<string>
): string[] {
  const seen = new Set<string>()
  const next: string[] = []
  for (const id of selectedIds) {
    if (!validSessionIds.has(id) || seen.has(id)) continue
    seen.add(id)
    next.push(id)
  }
  return next
}

export function partitionSelectedByVisibility(
  selectedIds: ReadonlyArray<string>,
  visibleIds: ReadonlySet<string>
): { visibleSelectedIds: string[]; hiddenSelectedIds: string[] } {
  const visibleSelectedIds: string[] = []
  const hiddenSelectedIds: string[] = []
  const seen = new Set<string>()
  for (const id of selectedIds) {
    if (seen.has(id)) continue
    seen.add(id)
    if (visibleIds.has(id)) visibleSelectedIds.push(id)
    else hiddenSelectedIds.push(id)
  }
  return { visibleSelectedIds, hiddenSelectedIds }
}

export function toggleSelectAllVisibleSessions(
  currentSelectedIds: ReadonlyArray<string>,
  visibleIds: ReadonlyArray<string>
): string[] {
  if (visibleIds.length === 0) return [...currentSelectedIds]
  const currentSet = new Set(currentSelectedIds)
  const allVisibleSelected = visibleIds.every((id) => currentSet.has(id))
  if (allVisibleSelected) {
    const visibleSet = new Set(visibleIds)
    return currentSelectedIds.filter((id) => !visibleSet.has(id))
  }
  const next = [...currentSelectedIds]
  for (const id of visibleIds) {
    if (!currentSet.has(id)) {
      currentSet.add(id)
      next.push(id)
    }
  }
  return next
}

export type SessionSnoozePreset = '1h' | '4h' | 'tomorrow-9am'

export const SESSION_SNOOZE_PRESETS: ReadonlyArray<{
  id: SessionSnoozePreset
  label: string
}> = [
  { id: '1h', label: '1 小时后' },
  { id: '4h', label: '4 小时后' },
  { id: 'tomorrow-9am', label: '明天 09:00' }
] as const

export function computeSnoozeUntil(preset: SessionSnoozePreset, now = Date.now()): number {
  const base = Number.isFinite(now) ? Math.floor(now) : Date.now()
  if (preset === '1h') return base + 60 * 60 * 1000
  if (preset === '4h') return base + 4 * 60 * 60 * 1000
  const d = new Date(base)
  d.setDate(d.getDate() + 1)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

export function isSessionSnoozed(
  session: Pick<Session, 'snoozedUntil' | 'archivedAt'>,
  now = Date.now()
): boolean {
  return (
    session.archivedAt === null &&
    typeof session.snoozedUntil === 'number' &&
    Number.isFinite(session.snoozedUntil) &&
    session.snoozedUntil > now
  )
}

export function selectSnoozedSessions(
  sessions: ReadonlyArray<Session>,
  now = Date.now()
): Session[] {
  return sessions
    .filter((s) => !isSideChatSession(s) && isSessionSnoozed(s, now))
    .sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0) || a.id.localeCompare(b.id))
}

export function formatSnoozeRemaining(snoozedUntil: number, now = Date.now()): string {
  const diffMs = snoozedUntil - now
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '即将唤醒'
  const totalMinutes = Math.ceil(diffMs / 60_000)
  if (totalMinutes < 60) {
    return `${Math.max(1, totalMinutes)}分钟后`
  }
  const target = new Date(snoozedUntil)
  const current = new Date(now)
  const tomorrow = new Date(current)
  tomorrow.setDate(current.getDate() + 1)
  const hh = String(target.getHours()).padStart(2, '0')
  const mm = String(target.getMinutes()).padStart(2, '0')
  if (
    target.getFullYear() === tomorrow.getFullYear() &&
    target.getMonth() === tomorrow.getMonth() &&
    target.getDate() === tomorrow.getDate() &&
    diffMs >= 6 * 60 * 60 * 1000
  ) {
    return `明天 ${hh}:${mm}`
  }
  if (totalMinutes < 24 * 60) {
    const hours = Math.floor(totalMinutes / 60)
    const mins = totalMinutes % 60
    return mins > 0 ? `${hours}h${mins}m后` : `${hours}小时后`
  }
  const month = String(target.getMonth() + 1).padStart(2, '0')
  const day = String(target.getDate()).padStart(2, '0')
  return `${month}-${day} ${hh}:${mm}`
}

export type ActionableSessionReason =
  | 'waiting-approval'
  | 'waiting-input'
  | 'completed-unread'
  | 'error'

export interface NextActionableSessionCandidate {
  session: Session
  reason: ActionableSessionReason
  label: string
}

/**
 * Deterministic Send & Move On candidate selection across projects:
 * 1) waiting-approval  2) waiting-input  3) completed-unread  4) error
 * Excludes current session, archived sessions, internal side-chats, and snoozed sessions.
 */
export function selectNextActionableSession(
  sessions: ReadonlyArray<Session>,
  currentSessionId: string | null,
  opts?: {
    now?: number
    sendingBySession?: Readonly<Record<string, boolean>>
    pendingQuestionBySession?: Readonly<Record<string, boolean>>
  }
): NextActionableSessionCandidate | null {
  const now = opts?.now ?? Date.now()
  const candidates: Array<{
    session: Session
    reason: ActionableSessionReason
    label: string
    priority: number
  }> = []

  for (const s of sessions) {
    if (s.id === currentSessionId) continue
    if (s.archivedAt !== null) continue
    if (isSideChatSession(s)) continue
    if (isSessionSnoozed(s, now)) continue
    const eff = resolveEffectiveSessionStatus(
      s,
      opts?.sendingBySession,
      opts?.pendingQuestionBySession
    )
    if (eff.status === 'waiting-approval') {
      candidates.push({ session: s, reason: 'waiting-approval', label: '待审批', priority: 0 })
    } else if (eff.status === 'waiting-input') {
      candidates.push({ session: s, reason: 'waiting-input', label: '待确认', priority: 1 })
    } else if (
      eff.status === 'completed-unread' ||
      (eff.unread && eff.status !== 'running' && eff.status !== 'error')
    ) {
      candidates.push({
        session: s,
        reason: 'completed-unread',
        label: '已完成未读',
        priority: 2
      })
    } else if (eff.status === 'error') {
      candidates.push({ session: s, reason: 'error', label: '报错待处理', priority: 3 })
    }
  }

  if (candidates.length === 0) return null
  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      b.session.lastActiveAt - a.session.lastActiveAt ||
      a.session.id.localeCompare(b.session.id)
  )
  const best = candidates[0]!
  return {
    session: best.session,
    reason: best.reason,
    label: best.label
  }
}

export function selectCrossProjectBoardSessions(
  sessions: ReadonlyArray<Session>,
  now = Date.now()
): Session[] {
  return sessions
    .filter(
      (s) =>
        !s.archivedAt &&
        !isSideChatSession(s) &&
        !isSessionSnoozed(s, now) &&
        (s.pinned ||
          s.status === 'running' ||
          s.status === 'waiting-approval' ||
          s.status === 'waiting-input' ||
          s.status === 'error' ||
          s.status === 'completed-unread' ||
          s.unread)
    )
    .sort((a, b) => {
      const priority = (s: Session): number => {
        if (s.status === 'waiting-approval') return 0
        if (s.status === 'waiting-input') return 1
        if (s.status === 'running') return 2
        if (s.status === 'error') return 3
        if (s.status === 'completed-unread' || s.unread) return 4
        if (s.pinned) return 5
        return 6
      }
      return priority(a) - priority(b) || b.lastActiveAt - a.lastActiveAt
    })
}

export function matchesSidebarSessionFilter(
  session: Pick<Session, 'title' | 'tags' | 'engine' | 'model' | 'archivedAt'>,
  opts: {
    showArchived: boolean
    activeTagFilter: string | null
    searchQuery: string
    projectName?: string | null
  }
): boolean {
  if (isSideChatSession(session)) return false
  if (!opts.showArchived && session.archivedAt) return false
  if (opts.activeTagFilter && !session.tags.includes(opts.activeTagFilter)) return false
  const q = opts.searchQuery.trim().toLowerCase()
  if (!q) return true
  const engineAlias =
    session.engine === 'codex'
      ? 'codex cdx'
      : session.engine === 'workbuddy'
        ? 'workbuddy codebuddy wb cbc'
        : 'agy antigravity'
  const hay = `${session.title} ${session.tags.join(' ')} ${opts.projectName ?? ''} ${engineAlias} ${
    session.model ?? ''
  }`.toLowerCase()
  return hay.includes(q)
}

export function collectSidebarTags(
  sessions: ReadonlyArray<Pick<Session, 'tags' | 'archivedAt'>>,
  showArchived: boolean
): string[] {
  const set = new Set<string>()
  for (const s of sessions) {
    if (isSideChatSession(s)) continue
    if (!showArchived && s.archivedAt) continue
    for (const t of s.tags) {
      if (t !== SIDE_CHAT_SESSION_TAG) set.add(t)
    }
  }
  return [...set].sort()
}

export interface SidebarStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const SIDEBAR_BOARD_COLLAPSED_KEY = 'patchbay.sidebar.boardCollapsed.v1'
export const SIDEBAR_COLLAPSED_PROJECTS_KEY = 'patchbay.sidebar.collapsedProjects.v1'
export const SIDEBAR_SNOOZED_COLLAPSED_KEY = 'patchbay.sidebar.snoozedCollapsed.v1'

function getDefaultSidebarStorage(): SidebarStorageLike | null {
  const candidate = (globalThis as { localStorage?: unknown }).localStorage
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as SidebarStorageLike).getItem === 'function' &&
    typeof (candidate as SidebarStorageLike).setItem === 'function'
  ) {
    return candidate as SidebarStorageLike
  }
  return null
}

export function readSidebarBoardCollapsed(storage?: SidebarStorageLike | null): boolean {
  const store = storage === undefined ? getDefaultSidebarStorage() : storage
  if (!store) return false
  try {
    return store.getItem(SIDEBAR_BOARD_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeSidebarBoardCollapsed(
  collapsed: boolean,
  storage?: SidebarStorageLike | null
): void {
  const store = storage === undefined ? getDefaultSidebarStorage() : storage
  if (!store) return
  try {
    store.setItem(SIDEBAR_BOARD_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // Ignore storage quota / private-mode write failures
  }
}

export function readSidebarSnoozedCollapsed(storage?: SidebarStorageLike | null): boolean {
  const store = storage === undefined ? getDefaultSidebarStorage() : storage
  if (!store) return true
  try {
    const raw = store.getItem(SIDEBAR_SNOOZED_COLLAPSED_KEY)
    if (raw === null) return true
    return raw !== '0'
  } catch {
    return true
  }
}

export function writeSidebarSnoozedCollapsed(
  collapsed: boolean,
  storage?: SidebarStorageLike | null
): void {
  const store = storage === undefined ? getDefaultSidebarStorage() : storage
  if (!store) return
  try {
    store.setItem(SIDEBAR_SNOOZED_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // Ignore storage quota / private-mode write failures
  }
}

export function readCollapsedProjectIds(storage?: SidebarStorageLike | null): Set<string> {
  const store = storage === undefined ? getDefaultSidebarStorage() : storage
  if (!store) return new Set()
  try {
    const raw = store.getItem(SIDEBAR_COLLAPSED_PROJECTS_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))
  } catch {
    return new Set()
  }
}

export function writeCollapsedProjectIds(
  ids: ReadonlySet<string>,
  storage?: SidebarStorageLike | null
): void {
  const store = storage === undefined ? getDefaultSidebarStorage() : storage
  if (!store) return
  try {
    store.setItem(SIDEBAR_COLLAPSED_PROJECTS_KEY, JSON.stringify([...ids]))
  } catch {
    // Ignore storage quota / private-mode write failures
  }
}

export interface ActiveSidebarPath {
  activeProjectGroupIds: Set<string>
  activeProjectId: string | null
  activeSessionGroupId: string | null
  activeSessionId: string | null
}

/**
 * Resolve the active ancestor path in the sidebar tree for subtle indent-guide highlighting.
 * - `activeProjectId` & `activeSessionGroupId` trace the active session's parent chain.
 * - `activeProjectGroupIds` covers both the active session's project group and the selected project's group.
 */
export function computeActiveSidebarPath(input: {
  activeSessionId: string | null
  selectedProjectId: string | null
  sessions: ReadonlyArray<Pick<Session, 'id' | 'projectId' | 'groupId'>>
  projects: ReadonlyArray<Pick<Project, 'id' | 'groupId'>>
}): ActiveSidebarPath {
  const activeProjectGroupIds = new Set<string>()
  const projectGroupByProjectId = new Map<string, string | null>()
  for (const p of input.projects) {
    projectGroupByProjectId.set(p.id, p.groupId)
  }

  let activeProjectId: string | null = null
  let activeSessionGroupId: string | null = null
  let resolvedActiveSessionId: string | null = null

  if (input.activeSessionId) {
    const activeSession = input.sessions.find((s) => s.id === input.activeSessionId)
    if (activeSession) {
      resolvedActiveSessionId = activeSession.id
      activeProjectId = activeSession.projectId
      activeSessionGroupId = activeSession.groupId
      const pgId = projectGroupByProjectId.get(activeSession.projectId) ?? null
      if (pgId) activeProjectGroupIds.add(pgId)
    }
  }

  if (input.selectedProjectId) {
    const selectedPgId = projectGroupByProjectId.get(input.selectedProjectId) ?? null
    if (selectedPgId) activeProjectGroupIds.add(selectedPgId)
  }

  return {
    activeProjectGroupIds,
    activeProjectId,
    activeSessionGroupId,
    activeSessionId: resolvedActiveSessionId
  }
}

export interface RevealSessionPlan {
  projectGroupIdToExpand: string | null
  projectIdToExpand: string | null
  sessionGroupIdToExpand: string | null
  filterOverrideKeysToClear: string[]
  shouldClearFilter: boolean
  shouldEnableShowArchived: boolean
}

/**
 * Compute all expand / filter-reset actions required to reveal a session in the workspace tree
 * (used when activating a session from the top cross-project active/PIN board).
 */
export function computeRevealSessionPlan(input: {
  session: Pick<Session, 'id' | 'projectId' | 'groupId' | 'archivedAt'>
  projects: ReadonlyArray<Pick<Project, 'id' | 'groupId'>>
  projectGroups: ReadonlyArray<Pick<ProjectGroup, 'id' | 'collapsed'>>
  sessionGroups: ReadonlyArray<
    Pick<SessionGroup, 'id' | 'collapsed'> & { archivedAt?: number | null }
  >
  collapsedProjectIds: ReadonlySet<string>
  filterActive: boolean
  filterCollapsedOverrideIds: ReadonlySet<string>
  isSessionInFilteredTree: boolean
  showArchived: boolean
}): RevealSessionPlan {
  const { session } = input
  const project = input.projects.find((p) => p.id === session.projectId) ?? null
  const pgId = project?.groupId ?? null
  const sgId = session.groupId
  const sessionGroup = sgId ? input.sessionGroups.find((g) => g.id === sgId) ?? null : null

  const shouldEnableShowArchived =
    (session.archivedAt !== null || sessionGroup?.archivedAt != null) && !input.showArchived
  const shouldClearFilter = input.filterActive && !input.isSessionInFilteredTree
  const filterOverrideKeysToClear: string[] = []

  if (input.filterActive && !shouldClearFilter) {
    if (pgId) {
      const pgKey = makeFilterCollapseKey('pg', pgId)
      if (input.filterCollapsedOverrideIds.has(pgKey)) {
        filterOverrideKeysToClear.push(pgKey)
      }
    }
    const projKey = makeFilterCollapseKey('proj', session.projectId)
    if (input.filterCollapsedOverrideIds.has(projKey)) {
      filterOverrideKeysToClear.push(projKey)
    }
    if (sgId) {
      const sgKey = makeFilterCollapseKey('sg', sgId)
      if (input.filterCollapsedOverrideIds.has(sgKey)) {
        filterOverrideKeysToClear.push(sgKey)
      }
    }
    return {
      projectGroupIdToExpand: null,
      projectIdToExpand: null,
      sessionGroupIdToExpand: null,
      filterOverrideKeysToClear,
      shouldClearFilter,
      shouldEnableShowArchived
    }
  }

  const projectGroup = pgId ? input.projectGroups.find((g) => g.id === pgId) ?? null : null

  return {
    projectGroupIdToExpand: projectGroup?.collapsed ? projectGroup.id : null,
    projectIdToExpand: input.collapsedProjectIds.has(session.projectId) ? session.projectId : null,
    sessionGroupIdToExpand: sessionGroup?.collapsed ? sessionGroup.id : null,
    filterOverrideKeysToClear,
    shouldClearFilter,
    shouldEnableShowArchived
  }
}

export type BatchEntrySource = 'manual' | 'modifier' | null

export interface SessionMultiSelectClickInput {
  clickedSessionId: string
  orderedVisibleIds: ReadonlyArray<string>
  selectedSessionIds: ReadonlyArray<string>
  anchorSessionId: string | null
  activeSessionId: string | null
  batchMode: boolean
  batchEntrySource: BatchEntrySource
  ctrlOrMeta: boolean
  shift: boolean
  fromCheckbox?: boolean
}

export interface SessionMultiSelectClickResult {
  kind: 'open-session' | 'update-selection'
  nextSelectedIds: string[]
  nextBatchMode: boolean
  nextBatchEntrySource: BatchEntrySource
  nextAnchorSessionId: string | null
  shouldClearBrowserSelection?: boolean
}

/**
 * Compute the exact top-to-bottom visual order of rendered session IDs in the workspace tree
 * (skipping collapsed project groups, collapsed projects, collapsed session groups, and filtered-out items).
 */
export function computeOrderedVisibleTreeSessionIds(input: {
  projectGroups: ReadonlyArray<ProjectGroup>
  projects: ReadonlyArray<Project>
  sessionGroups: ReadonlyArray<SessionGroup>
  filteredSessions: ReadonlyArray<Session>
  collapsedProjectIds: ReadonlySet<string>
  filterVisibility: SidebarFilterVisibility
  filterCollapsedOverrideIds: ReadonlySet<string>
  pinnedProjectGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
  pinnedSessionGroupIds?: ReadonlySet<string> | ReadonlyArray<string> | null
}): string[] {
  const result: string[] = []
  const sortedProjectGroups = sortProjectGroupsByOrder(
    input.projectGroups,
    input.pinnedProjectGroupIds
  )

  const appendProjectSessions = (project: Project) => {
    if (
      input.filterVisibility.filterActive &&
      !input.filterVisibility.visibleProjectIds.has(project.id)
    ) {
      return
    }
    const projectExpanded = input.filterVisibility.filterActive
      ? !input.filterCollapsedOverrideIds.has(makeFilterCollapseKey('proj', project.id))
      : !input.collapsedProjectIds.has(project.id)
    if (!projectExpanded) return

    const projSessionGroups = sortSessionGroupsByOrder(
      input.sessionGroups.filter((g) => g.projectId === project.id),
      input.pinnedSessionGroupIds
    )
    const visibleProjSessionGroups = input.filterVisibility.filterActive
      ? projSessionGroups.filter((sg) => input.filterVisibility.visibleSessionGroupIds.has(sg.id))
      : projSessionGroups
    const projSessions = sortSessionsByOrder(
      input.filteredSessions.filter((s) => s.projectId === project.id)
    )

    for (const sg of visibleProjSessionGroups) {
      const sgExpanded =
        input.filterVisibility.effectiveSessionGroupExpanded.get(sg.id) ?? !sg.collapsed
      if (!sgExpanded) continue
      for (const s of projSessions) {
        if (s.groupId === sg.id) result.push(s.id)
      }
    }

    for (const s of projSessions) {
      if (!s.groupId) result.push(s.id)
    }
  }

  for (const pg of sortedProjectGroups) {
    if (
      input.filterVisibility.filterActive &&
      !input.filterVisibility.visibleProjectGroupIds.has(pg.id)
    ) {
      continue
    }
    const pgExpanded =
      input.filterVisibility.effectiveProjectGroupExpanded.get(pg.id) ?? !pg.collapsed
    if (!pgExpanded) continue
    const members = sortProjectsByOrder(input.projects.filter((p) => p.groupId === pg.id))
    for (const project of members) {
      appendProjectSessions(project)
    }
  }

  const ungroupedProjects = sortProjectsByOrder(input.projects.filter((p) => !p.groupId))
  for (const project of ungroupedProjects) {
    appendProjectSessions(project)
  }

  return result
}

function unionSessionIds(
  baseIds: ReadonlyArray<string>,
  extraIds: ReadonlyArray<string>
): string[] {
  const seen = new Set(baseIds)
  const next = [...baseIds]
  for (const id of extraIds) {
    if (!seen.has(id)) {
      seen.add(id)
      next.push(id)
    }
  }
  return next
}

/**
 * Resolve standard desktop multi-select interactions (Shift+Click range, Ctrl/Cmd+Click toggle,
 * Ctrl/Cmd+Shift+Click additive range, checkbox toggle, and plain-click exit/toggle) for sidebar sessions.
 */
export function resolveSessionMultiSelectClick(
  input: SessionMultiSelectClickInput
): SessionMultiSelectClickResult {
  const {
    clickedSessionId,
    orderedVisibleIds,
    selectedSessionIds,
    anchorSessionId,
    activeSessionId,
    batchMode,
    batchEntrySource,
    ctrlOrMeta,
    shift,
    fromCheckbox = false
  } = input

  const isManualBatch = batchMode && batchEntrySource !== 'modifier'

  if (shift) {
    const resolvedAnchor =
      anchorSessionId && orderedVisibleIds.includes(anchorSessionId)
        ? anchorSessionId
        : activeSessionId && orderedVisibleIds.includes(activeSessionId)
          ? activeSessionId
          : null

    const anchorIdx = resolvedAnchor ? orderedVisibleIds.indexOf(resolvedAnchor) : -1
    const clickedIdx = orderedVisibleIds.indexOf(clickedSessionId)

    let rangeIds: string[]
    let nextAnchor: string
    if (anchorIdx >= 0 && clickedIdx >= 0) {
      const start = Math.min(anchorIdx, clickedIdx)
      const end = Math.max(anchorIdx, clickedIdx)
      rangeIds = orderedVisibleIds.slice(start, end + 1)
      nextAnchor = resolvedAnchor!
    } else {
      rangeIds = [clickedSessionId]
      nextAnchor = clickedSessionId
    }

    const nextSelectedIds =
      ctrlOrMeta || fromCheckbox
        ? unionSessionIds(selectedSessionIds, rangeIds)
        : rangeIds

    return {
      kind: 'update-selection',
      nextSelectedIds,
      nextBatchMode: true,
      nextBatchEntrySource: isManualBatch ? 'manual' : 'modifier',
      nextAnchorSessionId: nextAnchor,
      shouldClearBrowserSelection: true
    }
  }

  if (ctrlOrMeta || fromCheckbox) {
    const exists = selectedSessionIds.includes(clickedSessionId)
    const nextSelectedIds = exists
      ? selectedSessionIds.filter((id) => id !== clickedSessionId)
      : [...selectedSessionIds, clickedSessionId]

    if (isManualBatch) {
      return {
        kind: 'update-selection',
        nextSelectedIds,
        nextBatchMode: true,
        nextBatchEntrySource: 'manual',
        nextAnchorSessionId: clickedSessionId
      }
    }

    const stayActive = nextSelectedIds.length > 0
    return {
      kind: 'update-selection',
      nextSelectedIds,
      nextBatchMode: stayActive,
      nextBatchEntrySource: stayActive ? 'modifier' : null,
      nextAnchorSessionId: clickedSessionId
    }
  }

  if (isManualBatch) {
    const exists = selectedSessionIds.includes(clickedSessionId)
    const nextSelectedIds = exists
      ? selectedSessionIds.filter((id) => id !== clickedSessionId)
      : [...selectedSessionIds, clickedSessionId]
    return {
      kind: 'update-selection',
      nextSelectedIds,
      nextBatchMode: true,
      nextBatchEntrySource: 'manual',
      nextAnchorSessionId: clickedSessionId
    }
  }

  return {
    kind: 'open-session',
    nextSelectedIds: [],
    nextBatchMode: false,
    nextBatchEntrySource: null,
    nextAnchorSessionId: clickedSessionId
  }
}

export type BatchSelectionToggleState = 'none' | 'all' | 'mixed'

export interface BatchSelectionSummary {
  total: number
  pinnedCount: number
  archivedCount: number
  pinState: BatchSelectionToggleState
  archiveState: BatchSelectionToggleState
  commonTags: string[]
  partialTags: string[]
  commonGroupId: string | null | 'mixed' | 'empty'
}

/**
 * Summarize aggregate pin, archive, tag, and group states across currently visible selected sessions
 * so the compact batch dock can present context-aware primary actions without redundant buttons.
 */
export function summarizeBatchSelectionState(
  selectedSessions: readonly Pick<Session, 'pinned' | 'archivedAt' | 'tags' | 'groupId'>[]
): BatchSelectionSummary {
  const total = selectedSessions.length
  if (total === 0) {
    return {
      total: 0,
      pinnedCount: 0,
      archivedCount: 0,
      pinState: 'none',
      archiveState: 'none',
      commonTags: [],
      partialTags: [],
      commonGroupId: 'empty'
    }
  }

  let pinnedCount = 0
  let archivedCount = 0
  const tagCounts = new Map<string, number>()
  const firstGroupId = selectedSessions[0].groupId ?? null
  let sameGroup = true

  for (const session of selectedSessions) {
    if (session.pinned) pinnedCount += 1
    if (session.archivedAt !== null) archivedCount += 1
    if ((session.groupId ?? null) !== firstGroupId) {
      sameGroup = false
    }
    const uniqueSessionTags = new Set(session.tags ?? [])
    for (const tag of uniqueSessionTags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
    }
  }

  const commonTags: string[] = []
  const partialTags: string[] = []
  for (const [tag, count] of tagCounts.entries()) {
    if (count === total) {
      commonTags.push(tag)
    } else if (count > 0) {
      partialTags.push(tag)
    }
  }

  return {
    total,
    pinnedCount,
    archivedCount,
    pinState: pinnedCount === 0 ? 'none' : pinnedCount === total ? 'all' : 'mixed',
    archiveState: archivedCount === 0 ? 'none' : archivedCount === total ? 'all' : 'mixed',
    commonTags,
    partialTags,
    commonGroupId: sameGroup ? firstGroupId : 'mixed'
  }
}
