import type React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { PatchbaySettings, Project, ProjectGroup, Session, SessionGroup } from '@shared/types'
import { isSideChatSession } from '../../utils/chatSelectionHelpers'
import {
  collectSidebarTags,
  computeActiveSidebarPath,
  computeOrderedVisibleTreeSessionIds,
  computeRevealSessionPlan,
  computeSidebarFilterVisibility,
  DEFAULT_COLLAPSED_TAG_LIMIT,
  makeFilterCollapseKey,
  matchesSidebarSessionFilter,
  readCollapsedProjectIds,
  readSidebarBoardCollapsed,
  readSidebarSnoozedCollapsed,
  resolveEffectiveSessionStatus,
  resolveSidebarTagStripMode,
  resolveVisibleTagStrip,
  selectCrossProjectBoardSessions,
  selectSnoozedSessions,
  sortProjectGroupsByOrder,
  sortProjectsByOrder,
  summarizeBoardStatusCounts,
  toggleFilterCollapseOverride,
  writeCollapsedProjectIds,
  writeSidebarBoardCollapsed,
  writeSidebarSnoozedCollapsed
} from '../../utils/leftSidebarHelpers'

export interface UseSidebarTreeStateParams {
  sidebarRef: React.RefObject<HTMLElement | null>
  projectGroups: ProjectGroup[]
  projects: Project[]
  sessionGroups: SessionGroup[]
  sessions: Session[]
  selectedProjectId: string | null
  activeSessionId: string | null
  searchQuery: string
  activeTagFilter: string | null
  showArchived: boolean
  settings: PatchbaySettings | null
  sendingBySession: Record<string, boolean>
  pendingQuestionBySession: Record<string, boolean>
  tagFilterOpen: boolean
  tagsExpanded: boolean
  refreshWorkspace: () => Promise<void>
  setShowArchived: (show: boolean) => void
  setSearchQuery: (q: string) => void
  setActiveTagFilter: (tag: string | null) => void
  updateProjectGroup: (id: string, patch: { collapsed?: boolean }) => Promise<void>
  updateSessionGroup: (id: string, patch: { collapsed?: boolean }) => Promise<void>
  reportActionError: (prefix: string, err: unknown) => void
}

export function useSidebarTreeState(params: UseSidebarTreeStateParams) {
  const {
    sidebarRef,
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    selectedProjectId,
    activeSessionId,
    searchQuery,
    activeTagFilter,
    showArchived,
    settings,
    sendingBySession,
    pendingQuestionBySession,
    tagFilterOpen,
    tagsExpanded,
    refreshWorkspace,
    setShowArchived,
    setSearchQuery,
    setActiveTagFilter,
    updateProjectGroup,
    updateSessionGroup,
    reportActionError
  } = params

  const [boardCollapsed, setBoardCollapsed] = useState<boolean>(() => readSidebarBoardCollapsed())
  const [snoozedCollapsed, setSnoozedCollapsed] = useState<boolean>(() =>
    readSidebarSnoozedCollapsed()
  )
  const [snoozeNow, setSnoozeNow] = useState<number>(() => Date.now())
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Set<string>>(() =>
    readCollapsedProjectIds()
  )
  const [filterCollapsedOverrideIds, setFilterCollapsedOverrideIds] = useState<Set<string>>(
    () => new Set()
  )
  const [pendingReveal, setPendingReveal] = useState<{
    sessionId: string
    focusRow: boolean
    requestedAt: number
  } | null>(null)
  const [highlightedSessionId, setHighlightedSessionId] = useState<string | null>(null)

  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])

  const pinnedProjectGroupIds = useMemo<string[]>(
    () => settings?.pinnedProjectGroupIds ?? [],
    [settings?.pinnedProjectGroupIds]
  )
  const pinnedSessionGroupIds = useMemo<string[]>(
    () => settings?.pinnedSessionGroupIds ?? [],
    [settings?.pinnedSessionGroupIds]
  )
  const pinnedProjectGroupIdSet = useMemo<Set<string>>(
    () => new Set(pinnedProjectGroupIds),
    [pinnedProjectGroupIds]
  )
  const pinnedSessionGroupIdSet = useMemo<Set<string>>(
    () => new Set(pinnedSessionGroupIds),
    [pinnedSessionGroupIds]
  )

  const sortedProjectGroups = useMemo(
    () => sortProjectGroupsByOrder(projectGroups, pinnedProjectGroupIdSet),
    [projectGroups, pinnedProjectGroupIdSet]
  )

  const allTags = useMemo(
    () => collectSidebarTags(sessions, showArchived),
    [sessions, showArchived]
  )

  const tagStrip = useMemo(
    () => resolveVisibleTagStrip(allTags, activeTagFilter, tagsExpanded, DEFAULT_COLLAPSED_TAG_LIMIT),
    [allTags, activeTagFilter, tagsExpanded]
  )

  const tagStripMode = resolveSidebarTagStripMode({
    allTagCount: allTags.length,
    activeTagFilter,
    tagFilterOpen
  })

  const effectiveSessions = useMemo(
    () =>
      sessions
        .filter((s) => !isSideChatSession(s))
        .map((s) => {
          const eff = resolveEffectiveSessionStatus(
            s,
            sendingBySession,
            pendingQuestionBySession
          )
          if (eff.status === s.status && eff.unread === s.unread) return s
          return { ...s, status: eff.status, unread: eff.unread }
        }),
    [sessions, sendingBySession, pendingQuestionBySession]
  )

  useEffect(() => {
    const now = Date.now()
    let earliest: number | null = null
    for (const s of effectiveSessions) {
      if (
        s.archivedAt === null &&
        typeof s.snoozedUntil === 'number' &&
        Number.isFinite(s.snoozedUntil) &&
        s.snoozedUntil > now
      ) {
        if (earliest === null || s.snoozedUntil < earliest) {
          earliest = s.snoozedUntil
        }
      }
    }
    if (earliest === null) return
    const delayMs = Math.max(50, Math.min(30_000, earliest - now + 40))
    const timer = window.setTimeout(() => {
      const currentNow = Date.now()
      setSnoozeNow(currentNow)
      if (earliest !== null && currentNow >= earliest) {
        void refreshWorkspace().catch(() => {})
      }
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [effectiveSessions, snoozeNow, refreshWorkspace])

  const snoozedSessions = useMemo(
    () => selectSnoozedSessions(effectiveSessions, snoozeNow),
    [effectiveSessions, snoozeNow]
  )

  const snoozedSessionIdSet = useMemo(
    () => new Set(snoozedSessions.map((s) => s.id)),
    [snoozedSessions]
  )

  // Flat cross-project active / pinned board (Pain point #3: ALWAYS shows [Project Badge] + Engine + Status; snoozed sessions stay hidden)
  const crossProjectBoard = useMemo(
    () => selectCrossProjectBoardSessions(effectiveSessions, snoozeNow),
    [effectiveSessions, snoozeNow]
  )

  const boardCounts = useMemo(
    () => summarizeBoardStatusCounts(crossProjectBoard),
    [crossProjectBoard]
  )

  const totalScopedSessionsCount = useMemo(
    () =>
      (showArchived ? effectiveSessions : effectiveSessions.filter((s) => !s.archivedAt)).filter(
        (s) => !snoozedSessionIdSet.has(s.id)
      ).length,
    [effectiveSessions, showArchived, snoozedSessionIdSet]
  )

  const filteredSessions = useMemo(
    () =>
      effectiveSessions.filter(
        (s) =>
          !snoozedSessionIdSet.has(s.id) &&
          matchesSidebarSessionFilter(s, {
            showArchived,
            activeTagFilter,
            searchQuery,
            projectName: projectById.get(s.projectId)?.name ?? ''
          })
      ),
    [effectiveSessions, snoozedSessionIdSet, showArchived, activeTagFilter, searchQuery, projectById]
  )

  const visibleSnoozedSessions = useMemo(
    () =>
      snoozedSessions.filter((s) =>
        matchesSidebarSessionFilter(s, {
          showArchived: false,
          activeTagFilter,
          searchQuery,
          projectName: projectById.get(s.projectId)?.name ?? ''
        })
      ),
    [snoozedSessions, activeTagFilter, searchQuery, projectById]
  )

  const visibleSessionGroups = useMemo(
    () => (showArchived ? sessionGroups : sessionGroups.filter((g) => g.archivedAt === null)),
    [sessionGroups, showArchived]
  )

  const filterVisibility = useMemo(
    () =>
      computeSidebarFilterVisibility({
        projectGroups: sortedProjectGroups,
        projects,
        sessionGroups: visibleSessionGroups,
        filteredSessions,
        searchQuery,
        activeTagFilter,
        filterCollapsedOverrideIds
      }),
    [
      sortedProjectGroups,
      projects,
      visibleSessionGroups,
      filteredSessions,
      searchQuery,
      activeTagFilter,
      filterCollapsedOverrideIds
    ]
  )

  useEffect(() => {
    if (!filterVisibility.filterActive && filterCollapsedOverrideIds.size > 0) {
      setFilterCollapsedOverrideIds(new Set())
    }
  }, [filterVisibility.filterActive, filterCollapsedOverrideIds.size])

  const visibleFilteredSessionIds = useMemo(
    () => filteredSessions.map((s) => s.id),
    [filteredSessions]
  )

  const visibleFilteredSessionIdSet = useMemo(
    () => new Set(visibleFilteredSessionIds),
    [visibleFilteredSessionIds]
  )

  const orderedVisibleTreeSessionIds = useMemo(
    () =>
      computeOrderedVisibleTreeSessionIds({
        projectGroups: sortedProjectGroups,
        projects,
        sessionGroups: visibleSessionGroups,
        filteredSessions,
        collapsedProjectIds,
        filterVisibility,
        filterCollapsedOverrideIds,
        pinnedProjectGroupIds: pinnedProjectGroupIdSet,
        pinnedSessionGroupIds: pinnedSessionGroupIdSet
      }),
    [
      sortedProjectGroups,
      projects,
      visibleSessionGroups,
      filteredSessions,
      collapsedProjectIds,
      filterVisibility,
      filterCollapsedOverrideIds,
      pinnedProjectGroupIdSet,
      pinnedSessionGroupIdSet
    ]
  )

  const boardOrderedSessionIds = useMemo(
    () => crossProjectBoard.map((s) => s.id),
    [crossProjectBoard]
  )

  const activeSidebarPath = useMemo(
    () =>
      computeActiveSidebarPath({
        activeSessionId,
        selectedProjectId,
        sessions: effectiveSessions,
        projects
      }),
    [activeSessionId, selectedProjectId, effectiveSessions, projects]
  )

  const ungroupedProjects = useMemo(
    () => sortProjectsByOrder(projects.filter((p) => !p.groupId)),
    [projects]
  )

  useEffect(() => {
    if (!pendingReveal) return
    const elapsed = Date.now() - pendingReveal.requestedAt
    if (elapsed > 2500) {
      setPendingReveal(null)
      return
    }
    let cancelled = false
    const rafId = requestAnimationFrame(() => {
      if (cancelled) return
      const root = sidebarRef.current
      if (!root) return
      const targetKey = `sess:tree:${pendingReveal.sessionId}`
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-nav-key]'))
      const match = rows.find((el) => el.dataset.navKey === targetKey)
      if (!match) return
      match.scrollIntoView({ block: 'center', behavior: 'smooth' })
      if (pendingReveal.focusRow) {
        match.focus({ preventScroll: true })
      }
      setHighlightedSessionId(pendingReveal.sessionId)
      setPendingReveal(null)
    })
    const expireTimer = window.setTimeout(() => {
      setPendingReveal((prev) =>
        prev && prev.requestedAt === pendingReveal.requestedAt ? null : prev
      )
    }, Math.max(0, 2500 - elapsed))
    return () => {
      cancelled = true
      cancelAnimationFrame(rafId)
      window.clearTimeout(expireTimer)
    }
  }, [
    pendingReveal,
    collapsedProjectIds,
    projectGroups,
    sessionGroups,
    filterCollapsedOverrideIds,
    filteredSessions,
    showArchived,
    sidebarRef
  ])

  useEffect(() => {
    if (!highlightedSessionId) return
    const timer = window.setTimeout(() => {
      setHighlightedSessionId(null)
    }, 900)
    return () => window.clearTimeout(timer)
  }, [highlightedSessionId])

  const revealSessionInTree = useCallback(
    (session: Session, options?: { focusRow?: boolean }) => {
      const plan = computeRevealSessionPlan({
        session,
        projects,
        projectGroups,
        sessionGroups,
        collapsedProjectIds,
        filterActive: filterVisibility.filterActive,
        filterCollapsedOverrideIds,
        isSessionInFilteredTree: visibleFilteredSessionIdSet.has(session.id),
        showArchived
      })

      if (plan.shouldEnableShowArchived) {
        setShowArchived(true)
      }
      if (plan.shouldClearFilter) {
        setSearchQuery('')
        setActiveTagFilter(null)
      }
      if (plan.filterOverrideKeysToClear.length > 0) {
        setFilterCollapsedOverrideIds((prev) => {
          const next = new Set(prev)
          for (const key of plan.filterOverrideKeysToClear) {
            next.delete(key)
          }
          return next
        })
      }
      if (plan.projectGroupIdToExpand) {
        void updateProjectGroup(plan.projectGroupIdToExpand, { collapsed: false }).catch((err) =>
          reportActionError('展开项目分组失败', err)
        )
      }
      if (plan.projectIdToExpand) {
        setCollapsedProjectIds((prev) => {
          if (!prev.has(plan.projectIdToExpand!)) return prev
          const next = new Set(prev)
          next.delete(plan.projectIdToExpand!)
          writeCollapsedProjectIds(next)
          return next
        })
      }
      if (plan.sessionGroupIdToExpand) {
        void updateSessionGroup(plan.sessionGroupIdToExpand, { collapsed: false }).catch((err) =>
          reportActionError('展开对话分组失败', err)
        )
      }

      setHighlightedSessionId(null)
      setPendingReveal({
        sessionId: session.id,
        focusRow: Boolean(options?.focusRow),
        requestedAt: Date.now()
      })
    },
    [
      collapsedProjectIds,
      filterCollapsedOverrideIds,
      filterVisibility.filterActive,
      projectGroups,
      projects,
      reportActionError,
      sessionGroups,
      setActiveTagFilter,
      setSearchQuery,
      setShowArchived,
      showArchived,
      updateProjectGroup,
      updateSessionGroup,
      visibleFilteredSessionIdSet
    ]
  )

  const toggleBoardCollapsed = useCallback(() => {
    setBoardCollapsed((prev) => {
      const next = !prev
      writeSidebarBoardCollapsed(next)
      return next
    })
  }, [])

  const toggleSnoozedCollapsed = useCallback(() => {
    setSnoozedCollapsed((prev) => {
      const next = !prev
      writeSidebarSnoozedCollapsed(next)
      return next
    })
  }, [])

  const isProjectExpanded = useCallback(
    (projectId: string): boolean => {
      if (filterVisibility.filterActive) {
        return !filterCollapsedOverrideIds.has(makeFilterCollapseKey('proj', projectId))
      }
      return !collapsedProjectIds.has(projectId)
    },
    [collapsedProjectIds, filterCollapsedOverrideIds, filterVisibility.filterActive]
  )

  const ensureProjectExpanded = useCallback(
    (projectId: string) => {
      if (filterVisibility.filterActive) {
        const key = makeFilterCollapseKey('proj', projectId)
        if (filterCollapsedOverrideIds.has(key)) {
          setFilterCollapsedOverrideIds((prev) => {
            const next = new Set(prev)
            next.delete(key)
            return next
          })
        }
        return
      }
      if (collapsedProjectIds.has(projectId)) {
        setCollapsedProjectIds((prev) => {
          const next = new Set(prev)
          next.delete(projectId)
          writeCollapsedProjectIds(next)
          return next
        })
      }
    },
    [collapsedProjectIds, filterCollapsedOverrideIds, filterVisibility.filterActive]
  )

  const toggleProjectCollapsed = useCallback(
    (projectId: string) => {
      if (filterVisibility.filterActive) {
        setFilterCollapsedOverrideIds((prev) => toggleFilterCollapseOverride(prev, 'proj', projectId))
        return
      }
      setCollapsedProjectIds((prev) => {
        const next = new Set(prev)
        if (next.has(projectId)) next.delete(projectId)
        else next.add(projectId)
        writeCollapsedProjectIds(next)
        return next
      })
    },
    [filterVisibility.filterActive]
  )

  const toggleProjectGroupCollapse = useCallback(
    (pg: ProjectGroup) => {
      if (filterVisibility.filterActive) {
        setFilterCollapsedOverrideIds((prev) => toggleFilterCollapseOverride(prev, 'pg', pg.id))
        return
      }
      void updateProjectGroup(pg.id, { collapsed: !pg.collapsed }).catch((err) =>
        reportActionError('切换项目分组折叠态失败', err)
      )
    },
    [filterVisibility.filterActive, reportActionError, updateProjectGroup]
  )

  const toggleSessionGroupCollapse = useCallback(
    (sg: SessionGroup) => {
      if (filterVisibility.filterActive) {
        setFilterCollapsedOverrideIds((prev) => toggleFilterCollapseOverride(prev, 'sg', sg.id))
        return
      }
      void updateSessionGroup(sg.id, { collapsed: !sg.collapsed }).catch((err) =>
        reportActionError('切换对话分组折叠态失败', err)
      )
    },
    [filterVisibility.filterActive, reportActionError, updateSessionGroup]
  )

  return {
    projectById,
    pinnedProjectGroupIds,
    pinnedSessionGroupIds,
    pinnedProjectGroupIdSet,
    pinnedSessionGroupIdSet,
    sortedProjectGroups,
    allTags,
    tagStrip,
    tagStripMode,
    effectiveSessions,
    snoozedSessions,
    snoozeNow,
    setSnoozeNow,
    crossProjectBoard,
    boardCounts,
    totalScopedSessionsCount,
    filteredSessions,
    visibleSnoozedSessions,
    visibleSessionGroups,
    filterVisibility,
    visibleFilteredSessionIds,
    visibleFilteredSessionIdSet,
    orderedVisibleTreeSessionIds,
    boardOrderedSessionIds,
    activeSidebarPath,
    ungroupedProjects,
    boardCollapsed,
    snoozedCollapsed,
    highlightedSessionId,
    toggleBoardCollapsed,
    toggleSnoozedCollapsed,
    isProjectExpanded,
    ensureProjectExpanded,
    toggleProjectCollapsed,
    toggleProjectGroupCollapse,
    toggleSessionGroupCollapse,
    revealSessionInTree
  }
}
