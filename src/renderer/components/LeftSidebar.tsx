import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Bell,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  CornerDownRight,
  ExternalLink,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  HelpCircle,
  History,
  Layers,
  Loader2,
  Minus,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  X
} from 'lucide-react'
import type { UnifiedMode } from '@shared/events'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import { DEFAULT_SHORTCUT_SETTINGS, formatShortcutDisplay } from '@shared/shortcuts'
import type { Project, ProjectGroup, Session, SessionGroup } from '@shared/types'
import { canShowDetachedWindowAction } from '@shared/windowParams'
import { useChatStore } from '../stores/chatStore'
import { useContextMenuStore, type ContextMenuItem } from '../stores/contextMenuStore'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import {
  formatSessionTagTooltip,
  mergeSessionTagSuggestions,
  RECOMMENDED_SESSION_TAGS
} from '@shared/sessionTags'
import { isSideChatSession } from '../utils/chatSelectionHelpers'
import { copyToClipboard } from '../utils/clipboard'
import {
  canAcceptDrop,
  collectSidebarTags,
  computeActiveSidebarPath,
  computeMoveGroupByOffset,
  computeOrderedVisibleTreeSessionIds,
  computeProjectGroupReorderIds,
  computeProjectReorderItems,
  computeRevealSessionPlan,
  computeSessionGroupReorderIds,
  computeSessionReorderItems,
  computeSidebarFilterVisibility,
  computeSnoozeUntil,
  DEFAULT_COLLAPSED_TAG_LIMIT,
  formatCollapsedStatusSummaryTooltip,
  formatSidebarSessionTooltip,
  formatSnoozeRemaining,
  getSessionGroupArchiveEligibility,
  isSessionSnoozed,
  makeFilterCollapseKey,
  matchesSidebarSessionFilter,
  parseSessionTagsInput,
  partitionSelectedByVisibility,
  PROJECT_GROUP_COLOR_PRESETS,
  readCollapsedProjectIds,
  readSidebarBoardCollapsed,
  readSidebarSnoozedCollapsed,
  resolveBatchMoveTargetGroups,
  resolveEffectiveSessionStatus,
  resolveSessionMultiSelectClick,
  resolveSessionRowStatusMeta,
  resolveSessionStatusVisual,
  resolveSidebarTagStripMode,
  resolveVisibleTagStrip,
  selectCrossProjectBoardSessions,
  selectSnoozedSessions,
  SESSION_SNOOZE_PRESETS,
  sortProjectGroupsByOrder,
  sortProjectsByOrder,
  sortSessionGroupsByOrder,
  sortSessionsByOrder,
  summarizeBatchSelectionState,
  summarizeBoardStatusCounts,
  toggleFilterCollapseOverride,
  togglePinnedGroupId,
  toggleSelectAllVisibleSessions,
  writeCollapsedProjectIds,
  writeSidebarBoardCollapsed,
  writeSidebarSnoozedCollapsed,
  type BatchEntrySource,
  type BoardStatusCounts,
  type DragPayload,
  type DropIndicator,
  type DropPosition,
  type SessionSnoozePreset
} from '../utils/leftSidebarHelpers'

type InlineEditTarget =
  | { kind: 'project-group'; id: string }
  | { kind: 'project'; id: string }
  | { kind: 'session-group'; id: string }
  | { kind: 'session'; id: string; source: 'tree' | 'board' }
  | { kind: 'session-tags'; id: string; source: 'tree' | 'board' }

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function computePointerVerticalPosition(e: React.DragEvent<HTMLElement>): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  const midY = rect.top + rect.height / 2
  return e.clientY < midY ? 'before' : 'after'
}

function getInlineEditNavKey(target: InlineEditTarget): string {
  if (target.kind === 'project-group') return `pg:${target.id}`
  if (target.kind === 'project') return `proj:${target.id}`
  if (target.kind === 'session-group') return `sg:${target.id}`
  return `sess:${target.source}:${target.id}`
}

export const LeftSidebar: React.FC = () => {
  const {
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    selectedProjectId,
    activeSessionId,
    searchQuery,
    activeTagFilter,
    showArchived,
    batchMode,
    selectedSessionIds,
    settings,
    loading,
    workspaceError,
    refreshWorkspace,
    selectProject,
    selectSession,
    setSearchQuery,
    setActiveTagFilter,
    setShowArchived,
    setBatchMode,
    setBatchSelection,
    setCliHistoryImportOpen,
    openProjectDefaultsSettings,
    setSelectedSessionIds,
    clearSessionSelection,
    createProjectGroup,
    updateProjectGroup,
    deleteProjectGroup,
    reorderProjectGroups,
    addProjectViaDialog,
    addProject,
    updateProject,
    deleteProject,
    reorderProjects,
    createSessionGroup,
    updateSessionGroup,
    deleteSessionGroup,
    reorderSessionGroups,
    createSession,
    updateSession,
    reorderSessions,
    runBatchAction,
    runBatchTags,
    deleteSession,
    updateSettings
  } = useWorkspaceStore(
    useShallow((s) => ({
      projectGroups: s.projectGroups,
      projects: s.projects,
      sessionGroups: s.sessionGroups,
      sessions: s.sessions,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      searchQuery: s.searchQuery,
      activeTagFilter: s.activeTagFilter,
      showArchived: s.showArchived,
      batchMode: s.batchMode,
      selectedSessionIds: s.selectedSessionIds,
      settings: s.settings,
      loading: s.loading,
      workspaceError: s.error,
      refreshWorkspace: s.refreshWorkspace,
      selectProject: s.selectProject,
      selectSession: s.selectSession,
      setSearchQuery: s.setSearchQuery,
      setActiveTagFilter: s.setActiveTagFilter,
      setShowArchived: s.setShowArchived,
      setBatchMode: s.setBatchMode,
      setBatchSelection: s.setBatchSelection,
      setCliHistoryImportOpen: s.setCliHistoryImportOpen,
      openProjectDefaultsSettings: s.openProjectDefaultsSettings,
      setSelectedSessionIds: s.setSelectedSessionIds,
      clearSessionSelection: s.clearSessionSelection,
      createProjectGroup: s.createProjectGroup,
      updateProjectGroup: s.updateProjectGroup,
      deleteProjectGroup: s.deleteProjectGroup,
      reorderProjectGroups: s.reorderProjectGroups,
      addProjectViaDialog: s.addProjectViaDialog,
      addProject: s.addProject,
      updateProject: s.updateProject,
      deleteProject: s.deleteProject,
      reorderProjects: s.reorderProjects,
      createSessionGroup: s.createSessionGroup,
      updateSessionGroup: s.updateSessionGroup,
      deleteSessionGroup: s.deleteSessionGroup,
      reorderSessionGroups: s.reorderSessionGroups,
      createSession: s.createSession,
      updateSession: s.updateSession,
      reorderSessions: s.reorderSessions,
      runBatchAction: s.runBatchAction,
      runBatchTags: s.runBatchTags,
      deleteSession: s.deleteSession,
      updateSettings: s.updateSettings
    }))
  )
  const caps = useRemoteCapabilities()
  const sendingBySession = useChatStore((s) => s.sendingBySession)
  const pendingQuestionBySession = useChatStore((s) => s.pendingQuestionBySession)
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)

  const sidebarRef = useRef<HTMLElement | null>(null)
  const inlineEditInputRef = useRef<HTMLInputElement | null>(null)
  const skipNextBlurCommitRef = useRef(false)
  const committingInlineEditRef = useRef(false)

  const [newProjectGroupName, setNewProjectGroupName] = useState('')
  const [showGroupInput, setShowGroupInput] = useState(false)
  const [manualPathInput, setManualPathInput] = useState('')
  const [showManualPath, setShowManualPath] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement | null>(null)
  const creatingSessionRef = useRef(false)
  const [newSessionGroupForProject, setNewSessionGroupForProject] = useState<string | null>(null)
  const [newSessionGroupName, setNewSessionGroupName] = useState('')
  const [batchTagInput, setBatchTagInput] = useState('')
  const [activeBatchDrawer, setActiveBatchDrawer] = useState<'tags' | 'move' | null>(null)
  const [batchSplitMenu, setBatchSplitMenu] = useState<'pin' | 'archive' | null>(null)
  const batchDockRef = useRef<HTMLDivElement | null>(null)
  const batchTagInputRef = useRef<HTMLInputElement | null>(null)
  const [batchEntrySource, setBatchEntrySource] = useState<BatchEntrySource>(null)
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null)
  const [dragPayload, setDragPayload] = useState<DragPayload | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null)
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
  const [tagFilterOpen, setTagFilterOpen] = useState(false)
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [inlineEdit, setInlineEdit] = useState<InlineEditTarget | null>(null)
  const [inlineEditValue, setInlineEditValue] = useState('')
  const [pendingReveal, setPendingReveal] = useState<{
    sessionId: string
    focusRow: boolean
    requestedAt: number
  } | null>(null)
  const [highlightedSessionId, setHighlightedSessionId] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [dismissedWorkspaceError, setDismissedWorkspaceError] = useState<string | null>(null)
  const [submittingForm, setSubmittingForm] = useState(false)

  useEffect(() => {
    if (!workspaceError) {
      setDismissedWorkspaceError(null)
    }
  }, [workspaceError])

  useEffect(() => {
    if (sessions.length === 0 && batchMode) {
      setBatchEntrySource(null)
      setBatchMode(false)
    }
  }, [sessions.length, batchMode, setBatchMode])

  useEffect(() => {
    if (!batchMode) {
      if (batchEntrySource !== null) setBatchEntrySource(null)
      if (activeBatchDrawer !== null) setActiveBatchDrawer(null)
      if (batchSplitMenu !== null) setBatchSplitMenu(null)
    }
  }, [batchMode, batchEntrySource, activeBatchDrawer, batchSplitMenu])

  useEffect(() => {
    if (!batchSplitMenu) return
    const onPointerDown = (e: MouseEvent) => {
      if (batchDockRef.current?.contains(e.target as Node)) return
      setBatchSplitMenu(null)
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [batchSplitMenu])

  useEffect(() => {
    if (activeBatchDrawer === 'tags') {
      requestAnimationFrame(() => batchTagInputRef.current?.focus())
    }
  }, [activeBatchDrawer])

  useEffect(() => {
    if (batchMode && batchEntrySource === 'modifier' && selectedSessionIds.length === 0) {
      setBatchEntrySource(null)
      setBatchMode(false)
    }
  }, [batchMode, batchEntrySource, selectedSessionIds.length, setBatchMode])

  useEffect(() => {
    if (!batchMode) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      if (
        inlineEdit ||
        showGroupInput ||
        showManualPath ||
        newSessionGroupForProject ||
        addMenuOpen
      ) {
        return
      }
      if (useContextMenuStore.getState().menu) return
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return
      const activeEl = document.activeElement as HTMLElement | null
      const tag = activeEl?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl?.isContentEditable) {
        return
      }
      e.preventDefault()
      if (batchSplitMenu) {
        setBatchSplitMenu(null)
        return
      }
      if (activeBatchDrawer) {
        setActiveBatchDrawer(null)
        return
      }
      setBatchEntrySource(null)
      setBatchMode(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    batchMode,
    batchSplitMenu,
    activeBatchDrawer,
    inlineEdit,
    showGroupInput,
    showManualPath,
    newSessionGroupForProject,
    addMenuOpen,
    setBatchMode
  ])

  useEffect(() => {
    if (!addMenuOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (addMenuRef.current?.contains(e.target as Node)) return
      setAddMenuOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[aria-modal="true"], .modal-backdrop')) return
        e.stopPropagation()
        setAddMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [addMenuOpen])

  const visibleWorkspaceError =
    workspaceError && workspaceError !== dismissedWorkspaceError ? workspaceError : null
  const bannerError = localError ?? visibleWorkspaceError

  const reportActionError = (prefix: string, err: unknown) => {
    const msg = `${prefix}：${getErrorMessage(err)}`
    setLocalError(msg)
    pushToast({ tone: 'error', message: msg })
  }

  const focusNavRowByKey = (navKey: string) => {
    requestAnimationFrame(() => {
      const root = sidebarRef.current
      if (!root) return
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-nav-key]'))
      const match = rows.find((el) => el.dataset.navKey === navKey)
      match?.focus()
    })
  }

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  )

  const pinnedProjectGroupIds = useMemo(
    () => settings?.pinnedProjectGroupIds ?? [],
    [settings?.pinnedProjectGroupIds]
  )
  const pinnedSessionGroupIds = useMemo(
    () => settings?.pinnedSessionGroupIds ?? [],
    [settings?.pinnedSessionGroupIds]
  )
  const pinnedProjectGroupIdSet = useMemo(
    () => new Set(pinnedProjectGroupIds),
    [pinnedProjectGroupIds]
  )
  const pinnedSessionGroupIdSet = useMemo(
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

  const filteredSessions = useMemo(() => {
    return effectiveSessions.filter(
      (s) =>
        !snoozedSessionIdSet.has(s.id) &&
        matchesSidebarSessionFilter(s, {
          showArchived,
          activeTagFilter,
          searchQuery,
          projectName: projectById.get(s.projectId)?.name ?? ''
        })
    )
  }, [effectiveSessions, snoozedSessionIdSet, showArchived, activeTagFilter, searchQuery, projectById])

  const visibleSnoozedSessions = useMemo(() => {
    return snoozedSessions.filter((s) =>
      matchesSidebarSessionFilter(s, {
        showArchived: false,
        activeTagFilter,
        searchQuery,
        projectName: projectById.get(s.projectId)?.name ?? ''
      })
    )
  }, [snoozedSessions, activeTagFilter, searchQuery, projectById])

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
    showArchived
  ])

  useEffect(() => {
    if (!highlightedSessionId) return
    const timer = window.setTimeout(() => {
      setHighlightedSessionId(null)
    }, 900)
    return () => window.clearTimeout(timer)
  }, [highlightedSessionId])

  const revealSessionInTree = (session: Session, options?: { focusRow?: boolean }) => {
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
  }

  const { visibleSelectedIds, hiddenSelectedIds } = useMemo(
    () => partitionSelectedByVisibility(selectedSessionIds, visibleFilteredSessionIdSet),
    [selectedSessionIds, visibleFilteredSessionIdSet]
  )

  const visibleSelectedSet = useMemo(
    () => new Set(visibleSelectedIds),
    [visibleSelectedIds]
  )

  const selectedVisibleSessions = useMemo(
    () => filteredSessions.filter((s) => visibleSelectedSet.has(s.id)),
    [filteredSessions, visibleSelectedSet]
  )

  const allVisibleSelected =
    visibleFilteredSessionIds.length > 0 &&
    visibleSelectedIds.length === visibleFilteredSessionIds.length

  const batchMoveTargets = useMemo(
    () => resolveBatchMoveTargetGroups(selectedVisibleSessions, sessionGroups),
    [selectedVisibleSessions, sessionGroups]
  )

  const batchSelectionSummary = useMemo(
    () => summarizeBatchSelectionState(selectedVisibleSessions),
    [selectedVisibleSessions]
  )

  const batchCommonTagSet = useMemo(
    () => new Set(batchSelectionSummary.commonTags),
    [batchSelectionSummary.commonTags]
  )

  const batchPartialTagSet = useMemo(
    () => new Set(batchSelectionSummary.partialTags),
    [batchSelectionSummary.partialTags]
  )

  const batchParsedTags = useMemo(
    () => parseSessionTagsInput(batchTagInput),
    [batchTagInput]
  )

  const draggedProjectRecord = useMemo(
    () => (dragPayload?.kind === 'project' ? projectById.get(dragPayload.id) ?? null : null),
    [dragPayload, projectById]
  )

  const draggedSessionRecord = useMemo(
    () =>
      dragPayload?.kind === 'session'
        ? sessions.find((s) => s.id === dragPayload.id) ?? null
        : null,
    [dragPayload, sessions]
  )

  const clearDragState = () => {
    setDragPayload(null)
    setDropIndicator(null)
  }

  const updateDropIndicator = (next: DropIndicator | null) => {
    setDropIndicator((prev) => {
      if (
        prev?.targetKind === next?.targetKind &&
        prev?.targetId === next?.targetId &&
        prev?.position === next?.position
      ) {
        return prev
      }
      return next
    })
  }

  const clearDropIfLeaving = (
    e: React.DragEvent<HTMLElement>,
    targetKind: DropIndicator['targetKind'],
    targetId: string
  ) => {
    const related = e.relatedTarget as Node | null
    if (related && e.currentTarget.contains(related)) return
    setDropIndicator((prev) =>
      prev && prev.targetKind === targetKind && prev.targetId === targetId ? null : prev
    )
  }

  const toggleBoardCollapsed = () => {
    setBoardCollapsed((prev) => {
      const next = !prev
      writeSidebarBoardCollapsed(next)
      return next
    })
  }

  const toggleSnoozedCollapsed = () => {
    setSnoozedCollapsed((prev) => {
      const next = !prev
      writeSidebarSnoozedCollapsed(next)
      return next
    })
  }

  const handleTogglePinProjectGroup = async (pg: ProjectGroup) => {
    const wasPinned = pinnedProjectGroupIdSet.has(pg.id)
    const nextIds = togglePinnedGroupId(pinnedProjectGroupIds, pg.id)
    try {
      setLocalError(null)
      await updateSettings({ pinnedProjectGroupIds: nextIds })
      pushToast({
        tone: 'info',
        message: wasPinned ? `已取消置顶项目分组「${pg.name}」` : `已置顶项目分组「${pg.name}」`,
        durationMs: 2200
      })
    } catch (err) {
      reportActionError('切换项目分组置顶失败', err)
    }
  }

  const handleTogglePinSessionGroup = async (sg: SessionGroup) => {
    const wasPinned = pinnedSessionGroupIdSet.has(sg.id)
    const nextIds = togglePinnedGroupId(pinnedSessionGroupIds, sg.id)
    try {
      setLocalError(null)
      await updateSettings({ pinnedSessionGroupIds: nextIds })
      pushToast({
        tone: 'info',
        message: wasPinned ? `已取消置顶对话分组「${sg.name}」` : `已置顶对话分组「${sg.name}」`,
        durationMs: 2200
      })
    } catch (err) {
      reportActionError('切换对话分组置顶失败', err)
    }
  }

  const handleSnoozeSession = async (session: Session, preset: SessionSnoozePreset) => {
    const now = Date.now()
    const until = computeSnoozeUntil(preset, now)
    const presetLabel =
      SESSION_SNOOZE_PRESETS.find((item) => item.id === preset)?.label ??
      formatSnoozeRemaining(until, now)
    try {
      setLocalError(null)
      setSnoozeNow(now)
      await updateSession(session.id, { snoozedUntil: until })
      pushToast({
        tone: 'info',
        message: `已暂缓「${session.title}」（${presetLabel}自动唤醒）`,
        durationMs: 2600
      })
    } catch (err) {
      reportActionError('暂缓会话失败', err)
    }
  }

  const handleWakeSession = async (session: Session) => {
    try {
      setLocalError(null)
      setSnoozeNow(Date.now())
      await updateSession(session.id, { snoozedUntil: null })
      pushToast({
        tone: 'info',
        message: `已唤醒会话「${session.title}」`,
        durationMs: 2200
      })
    } catch (err) {
      reportActionError('唤醒会话失败', err)
    }
  }

  const isProjectExpanded = (projectId: string): boolean => {
    if (filterVisibility.filterActive) {
      return !filterCollapsedOverrideIds.has(makeFilterCollapseKey('proj', projectId))
    }
    return !collapsedProjectIds.has(projectId)
  }

  const ensureProjectExpanded = (projectId: string) => {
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
  }

  const toggleProjectCollapsed = (projectId: string) => {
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
  }

  const toggleProjectGroupCollapse = (pg: ProjectGroup) => {
    if (filterVisibility.filterActive) {
      setFilterCollapsedOverrideIds((prev) => toggleFilterCollapseOverride(prev, 'pg', pg.id))
      return
    }
    void updateProjectGroup(pg.id, { collapsed: !pg.collapsed }).catch((err) =>
      reportActionError('切换项目分组折叠态失败', err)
    )
  }

  const toggleSessionGroupCollapse = (sg: SessionGroup) => {
    if (filterVisibility.filterActive) {
      setFilterCollapsedOverrideIds((prev) => toggleFilterCollapseOverride(prev, 'sg', sg.id))
      return
    }
    void updateSessionGroup(sg.id, { collapsed: !sg.collapsed }).catch((err) =>
      reportActionError('切换对话分组折叠态失败', err)
    )
  }

  const moveProjectToGroup = async (projectId: string, targetGroupId: string | null) => {
    const items = computeProjectReorderItems(projects, projectId, targetGroupId)
    if (!items) return
    try {
      setLocalError(null)
      await reorderProjects(items)
    } catch (err) {
      reportActionError('移动项目分组失败', err)
    }
  }

  const handleDropProject = async (
    targetGroupId: string | null,
    anchorProjectId?: string,
    position: 'before' | 'after' = 'before'
  ) => {
    if (!dragPayload || dragPayload.kind !== 'project') return
    const draggedId = dragPayload.id
    clearDragState()
    const items = computeProjectReorderItems(
      projects,
      draggedId,
      targetGroupId,
      anchorProjectId,
      position
    )
    if (!items) return
    try {
      setLocalError(null)
      await reorderProjects(items)
    } catch (err) {
      reportActionError('项目排序失败', err)
    }
  }

  const handleDropProjectGroup = async (
    anchorGroupId: string,
    position: 'before' | 'after' = 'before'
  ) => {
    if (!dragPayload || dragPayload.kind !== 'project-group') return
    const draggedId = dragPayload.id
    clearDragState()
    const orderedIds = computeProjectGroupReorderIds(
      projectGroups,
      draggedId,
      anchorGroupId,
      position,
      pinnedProjectGroupIdSet
    )
    if (!orderedIds) return
    try {
      setLocalError(null)
      await reorderProjectGroups(orderedIds)
    } catch (err) {
      reportActionError('项目分组排序失败', err)
    }
  }

  const handleMoveProjectGroupByOffset = async (groupId: string, delta: -1 | 1) => {
    const orderedIds = computeMoveGroupByOffset(
      sortedProjectGroups,
      groupId,
      delta,
      pinnedProjectGroupIdSet
    )
    if (!orderedIds) return
    try {
      setLocalError(null)
      await reorderProjectGroups(orderedIds)
    } catch (err) {
      reportActionError('移动项目分组顺序失败', err)
    }
  }

  const handleDropSessionGroup = async (
    projectId: string,
    anchorGroupId: string,
    position: 'before' | 'after' = 'before'
  ) => {
    if (
      !dragPayload ||
      dragPayload.kind !== 'session-group' ||
      dragPayload.projectId !== projectId
    ) {
      return
    }
    const draggedId = dragPayload.id
    clearDragState()
    const orderedIds = computeSessionGroupReorderIds(
      sessionGroups,
      projectId,
      draggedId,
      anchorGroupId,
      position,
      pinnedSessionGroupIdSet
    )
    if (!orderedIds) return
    try {
      setLocalError(null)
      await reorderSessionGroups(projectId, orderedIds)
    } catch (err) {
      reportActionError('对话分组排序失败', err)
    }
  }

  const handleMoveSessionGroupByOffset = async (
    projectId: string,
    groupId: string,
    delta: -1 | 1
  ) => {
    const scoped = sortSessionGroupsByOrder(
      sessionGroups.filter((g) => g.projectId === projectId),
      pinnedSessionGroupIdSet
    )
    const activeGroups = scoped.filter((g) => g.archivedAt === null)
    const archivedGroups = scoped.filter((g) => g.archivedAt !== null)
    const movedActiveIds = computeMoveGroupByOffset(
      activeGroups,
      groupId,
      delta,
      pinnedSessionGroupIdSet
    )
    if (!movedActiveIds) return
    const orderedIds = [...movedActiveIds, ...archivedGroups.map((g) => g.id)]
    try {
      setLocalError(null)
      await reorderSessionGroups(projectId, orderedIds)
    } catch (err) {
      reportActionError('移动对话分组顺序失败', err)
    }
  }

  const handleToggleArchiveSessionGroup = async (sg: SessionGroup) => {
    const isCurrentlyArchived = sg.archivedAt !== null
    if (!isCurrentlyArchived) {
      const eligibility = getSessionGroupArchiveEligibility(sg.id, sessions)
      if (!eligibility.canArchive) {
        pushToast({
          tone: 'error',
          message: `无法归档分组「${sg.name}」：组内仍有 ${eligibility.unarchivedCount} 个未归档会话，请先全部归档`
        })
        return
      }
    }
    try {
      setLocalError(null)
      await updateSessionGroup(sg.id, { archivedAt: isCurrentlyArchived ? null : Date.now() })
      pushToast({
        tone: 'info',
        message: isCurrentlyArchived
          ? `已恢复归档分组「${sg.name}」`
          : `已归档分组「${sg.name}」`
      })
    } catch (err) {
      reportActionError(isCurrentlyArchived ? '恢复归档分组失败' : '归档分组失败', err)
    }
  }

  const handleDropSession = async (
    projectId: string,
    targetGroupId: string | null,
    anchorSessionId?: string,
    position: 'before' | 'after' = 'before'
  ) => {
    if (!dragPayload || dragPayload.kind !== 'session' || dragPayload.projectId !== projectId) return
    const draggedId = dragPayload.id
    clearDragState()
    const items = computeSessionReorderItems(
      sessions,
      projectId,
      targetGroupId,
      draggedId,
      anchorSessionId,
      position
    )
    if (!items) return
    try {
      setLocalError(null)
      await reorderSessions(items)
    } catch (err) {
      reportActionError('会话排序失败', err)
    }
  }

  const startInlineEdit = (target: InlineEditTarget, initialValue: string) => {
    skipNextBlurCommitRef.current = false
    committingInlineEditRef.current = false
    setInlineEdit(target)
    setInlineEditValue(initialValue)
  }

  const cancelInlineEdit = () => {
    const prevTarget = inlineEdit
    skipNextBlurCommitRef.current = true
    committingInlineEditRef.current = false
    setInlineEdit(null)
    setInlineEditValue('')
    if (prevTarget) {
      focusNavRowByKey(getInlineEditNavKey(prevTarget))
    }
  }

  const commitInlineEdit = async () => {
    const target = inlineEdit
    if (!target || committingInlineEditRef.current) return
    const raw = inlineEditValue
    const navKey = getInlineEditNavKey(target)

    const closeAndRestoreFocus = () => {
      skipNextBlurCommitRef.current = true
      setInlineEdit(null)
      setInlineEditValue('')
      focusNavRowByKey(navKey)
    }

    if (target.kind === 'project-group') {
      const nextName = raw.trim()
      const existing = projectGroups.find((g) => g.id === target.id)
      if (!nextName || !existing || nextName === existing.name) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        setLocalError(null)
        await updateProjectGroup(target.id, { name: nextName })
        closeAndRestoreFocus()
      } catch (err) {
        reportActionError('保存修改失败', err)
        requestAnimationFrame(() => inlineEditInputRef.current?.focus())
      } finally {
        committingInlineEditRef.current = false
      }
      return
    }

    if (target.kind === 'project') {
      const nextName = raw.trim()
      const existing = projects.find((p) => p.id === target.id)
      if (!nextName || !existing || nextName === existing.name) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        setLocalError(null)
        await updateProject(target.id, { name: nextName })
        closeAndRestoreFocus()
      } catch (err) {
        reportActionError('保存修改失败', err)
        requestAnimationFrame(() => inlineEditInputRef.current?.focus())
      } finally {
        committingInlineEditRef.current = false
      }
      return
    }

    if (target.kind === 'session-group') {
      const nextName = raw.trim()
      const existing = sessionGroups.find((g) => g.id === target.id)
      if (!nextName || !existing || nextName === existing.name) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        setLocalError(null)
        await updateSessionGroup(target.id, { name: nextName })
        closeAndRestoreFocus()
      } catch (err) {
        reportActionError('保存修改失败', err)
        requestAnimationFrame(() => inlineEditInputRef.current?.focus())
      } finally {
        committingInlineEditRef.current = false
      }
      return
    }

    if (target.kind === 'session') {
      const nextTitle = raw.trim()
      const existing = sessions.find((s) => s.id === target.id)
      if (!nextTitle || !existing || nextTitle === existing.title) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        setLocalError(null)
        await updateSession(target.id, { title: nextTitle })
        closeAndRestoreFocus()
      } catch (err) {
        reportActionError('保存修改失败', err)
        requestAnimationFrame(() => inlineEditInputRef.current?.focus())
      } finally {
        committingInlineEditRef.current = false
      }
      return
    }

    if (target.kind === 'session-tags') {
      const tags = parseSessionTagsInput(raw)
      committingInlineEditRef.current = true
      try {
        setLocalError(null)
        await updateSession(target.id, { tags })
        pushToast({ tone: 'success', message: '已更新会话标签' })
        closeAndRestoreFocus()
      } catch (err) {
        reportActionError('保存修改失败', err)
        requestAnimationFrame(() => inlineEditInputRef.current?.focus())
      } finally {
        committingInlineEditRef.current = false
      }
    }
  }

  const handleConfirmDeleteSession = async (session: Session) => {
    if (!caps.canDeleteResources) return
    const shouldConfirm = settings?.confirmBeforeDeleteSession !== false
    let skipFutureConfirm = false
    if (shouldConfirm) {
      const confirmed = await confirmAction({
        title: '删除会话',
        message: `确认删除会话「${session.title}」？`,
        details: [
          '将移除该会话记录及关联临时基线缓存（不可恢复）',
          'SQLite 中的 Token 账本记录（usage_records）会永久保留'
        ],
        confirmLabel: '确认删除',
        tone: 'danger',
        checkbox: {
          label: '不再提示',
          defaultChecked: false,
          onConfirmed: (checked) => {
            skipFutureConfirm = checked
          }
        }
      })
      if (!confirmed) return
    }
    try {
      setLocalError(null)
      await deleteSession(session.id)
      let disabledConfirm = false
      if (skipFutureConfirm) {
        try {
          await updateSettings({ confirmBeforeDeleteSession: false })
          disabledConfirm = true
        } catch (err) {
          reportActionError('保存“不再提示”偏好失败', err)
        }
      }
      pushToast({
        tone: 'info',
        message: disabledConfirm
          ? `已删除会话「${session.title}」，后续删除单个会话将不再提示`
          : `已删除会话「${session.title}」`,
        action: disabledConfirm
          ? {
              label: '恢复提示',
              onClick: () => {
                void updateSettings({ confirmBeforeDeleteSession: true })
                  .then(() => {
                    pushToast({ tone: 'success', message: '已恢复删除会话确认提示' })
                  })
                  .catch((err) => {
                    reportActionError('恢复删除确认提示失败', err)
                  })
              }
            }
          : undefined
      })
    } catch (err) {
      reportActionError('删除会话失败', err)
    }
  }

  const handleConfirmBatchDelete = async () => {
    if (!caps.canDeleteResources || visibleSelectedIds.length === 0) return
    const targetIds = [...visibleSelectedIds]
    const count = targetIds.length
    const confirmed = await confirmAction({
      title: '批量删除会话',
      message: `确认批量删除当前可见的 ${count} 个已选会话？`,
      details: [
        '此操作不可撤销，选中会话及其临时基线缓存将被删除',
        ...(hiddenSelectedIds.length > 0
          ? [`另有 ${hiddenSelectedIds.length} 个被当前筛选隐藏的已选会话不会受影响`]
          : []),
        'SQLite 中的 Token 账本记录会永久保留'
      ],
      confirmLabel: `删除 ${count} 个会话`,
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      setLocalError(null)
      await runBatchAction({ action: 'delete' }, targetIds)
      pushToast({ tone: 'info', message: `已批量删除 ${count} 个会话` })
    } catch (err) {
      reportActionError('批量删除失败', err)
    }
  }

  const handleBatchTagsSubmit = async (action: 'add-tag' | 'remove-tag') => {
    if (visibleSelectedIds.length === 0 || batchParsedTags.length === 0) return
    try {
      setLocalError(null)
      await runBatchTags(action, batchParsedTags, visibleSelectedIds)
      setBatchTagInput('')
      pushToast({
        tone: 'success',
        message:
          action === 'add-tag'
            ? `已为 ${visibleSelectedIds.length} 个会话添加 ${batchParsedTags.length} 个标签`
            : `已从 ${visibleSelectedIds.length} 个会话移除 ${batchParsedTags.length} 个标签`
      })
    } catch (err) {
      reportActionError(action === 'add-tag' ? '批量打标签失败' : '批量移除标签失败', err)
    }
  }

  const handleBatchToggleAction = async (
    action: 'pin' | 'unpin' | 'archive' | 'unarchive'
  ) => {
    if (visibleSelectedIds.length === 0) return
    setBatchSplitMenu(null)
    const count = visibleSelectedIds.length
    const errorTitles: Record<typeof action, string> = {
      pin: '批量置顶失败',
      unpin: '批量取消置顶失败',
      archive: '批量归档失败',
      unarchive: '批量恢复归档失败'
    }
    const restoredArchivedGroupCount =
      action === 'unarchive'
        ? new Set(
            selectedVisibleSessions
              .filter((s) => s.archivedAt !== null && s.groupId !== null)
              .map((s) => s.groupId!)
              .filter((gid) => sessionGroups.some((g) => g.id === gid && g.archivedAt !== null))
          ).size
        : 0
    const successMessages: Record<typeof action, string> = {
      pin: `已置顶 ${count} 个会话`,
      unpin: `已取消置顶 ${count} 个会话`,
      archive: `已归档 ${count} 个会话`,
      unarchive:
        restoredArchivedGroupCount > 0
          ? `已恢复归档 ${count} 个会话，并自动恢复 ${restoredArchivedGroupCount} 个所属分组`
          : `已恢复归档 ${count} 个会话`
    }
    try {
      setLocalError(null)
      await runBatchAction({ action }, visibleSelectedIds)
      pushToast({ tone: 'success', message: successMessages[action] })
    } catch (err) {
      reportActionError(errorTitles[action], err)
    }
  }

  const handleBatchMoveToGroup = async (groupId: string | null, groupLabel: string) => {
    if (visibleSelectedIds.length === 0) return
    const count = visibleSelectedIds.length
    try {
      setLocalError(null)
      await runBatchAction({ action: 'move-group', groupId }, visibleSelectedIds)
      setActiveBatchDrawer(null)
      pushToast({
        tone: 'success',
        message: `已将 ${count} 个会话移至「${groupLabel}」`
      })
    } catch (err) {
      reportActionError('批量移动分组失败', err)
    }
  }

  const handleConfirmDeleteProjectGroup = async (pg: ProjectGroup) => {
    if (!caps.canDeleteResources) return
    const memberCount = projects.filter((p) => p.groupId === pg.id).length
    const confirmed = await confirmAction({
      title: '删除项目分组',
      message: `确认删除项目分组「${pg.name}」？`,
      details: [
        memberCount > 0
          ? `组内 ${memberCount} 个项目将自动退回「未分组」`
          : '该分组当前暂无项目成员',
        '仅解除单层分组关系，不会移除项目或删除本地磁盘目录'
      ],
      confirmLabel: '删除分组',
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      setLocalError(null)
      await deleteProjectGroup(pg.id)
      pushToast({ tone: 'info', message: `已删除项目分组「${pg.name}」` })
    } catch (err) {
      reportActionError('删除项目分组失败', err)
    }
  }

  const handleConfirmDeleteSessionGroup = async (sg: SessionGroup) => {
    if (!caps.canDeleteResources) return
    const memberCount = sessions.filter((s) => s.groupId === sg.id).length
    const confirmed = await confirmAction({
      title: '删除对话分组',
      message: `确认删除对话分组「${sg.name}」？`,
      details: [
        memberCount > 0
          ? `组内 ${memberCount} 个会话将自动退回项目下「未分组」`
          : '该分组当前暂无会话',
        '仅解除单层分组关系，不会删除任何会话数据'
      ],
      confirmLabel: '删除分组',
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      setLocalError(null)
      await deleteSessionGroup(sg.id)
      pushToast({ tone: 'info', message: `已删除对话分组「${sg.name}」` })
    } catch (err) {
      reportActionError('删除对话分组失败', err)
    }
  }

  const handleConfirmDeleteProject = async (project: Project) => {
    if (!caps.canDeleteResources) return
    const projSessionCount = sessions.filter((s) => s.projectId === project.id).length
    const confirmed = await confirmAction({
      title: '从工作台移除项目',
      message: `确认从工作台移除项目「${project.name}」？`,
      details: [
        `路径：${project.rootPath}`,
        projSessionCount > 0
          ? `将同时移除工作台内关联的 ${projSessionCount} 个会话记录与临时缓存`
          : '该项目下暂无会话记录',
        '仅从 Patchbay 移除索引，绝不会删除本地磁盘目录与源代码文件',
        '历史 Token 账本记录仍会永久保留'
      ],
      confirmLabel: '移除项目',
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      setLocalError(null)
      await deleteProject(project.id)
      pushToast({ tone: 'info', message: `已从工作台移除项目「${project.name}」` })
    } catch (err) {
      reportActionError('移除项目失败', err)
    }
  }

  const handleQuickCreateSession = async (project: Project, groupId: string | null = null) => {
    if (creatingSessionRef.current) return
    creatingSessionRef.current = true
    ensureProjectExpanded(project.id)
    setNewSessionGroupForProject(null)
    try {
      setLocalError(null)
      if (groupId) {
        const targetGroup = sessionGroups.find((g) => g.id === groupId)
        if (targetGroup?.collapsed) {
          await updateSessionGroup(groupId, { collapsed: false })
        }
      }
      const defaults = resolveProjectSessionDefaults(project, settings, {
        canUseAutoMode: caps.canUseAutoMode,
        canUseTurboMode: caps.canUseTurboMode
      })
      await createSession({
        projectId: project.id,
        groupId,
        engine: defaults.engine,
        model: defaults.model,
        mode: defaults.mode
      })
    } catch (err) {
      reportActionError('创建会话失败', err)
    } finally {
      creatingSessionRef.current = false
    }
  }

  const openNewSessionGroupForm = (projectId: string) => {
    ensureProjectExpanded(projectId)
    setNewSessionGroupForProject(projectId)
    setNewSessionGroupName('')
  }

  const handleSubmitNewProjectGroup = async () => {
    const trimmed = newProjectGroupName.trim()
    if (!trimmed || submittingForm) return
    setSubmittingForm(true)
    try {
      setLocalError(null)
      await createProjectGroup(trimmed)
      setNewProjectGroupName('')
      setShowGroupInput(false)
    } catch (err) {
      reportActionError('新建项目分组失败', err)
    } finally {
      setSubmittingForm(false)
    }
  }

  const handleSubmitManualPath = async () => {
    const trimmed = manualPathInput.trim()
    if (!trimmed || submittingForm) return
    setSubmittingForm(true)
    try {
      setLocalError(null)
      await addProject(trimmed)
      setManualPathInput('')
      setShowManualPath(false)
    } catch (err) {
      reportActionError('添加项目失败', err)
    } finally {
      setSubmittingForm(false)
    }
  }

  const handleSubmitNewSessionGroup = async (projectId: string) => {
    const trimmed = newSessionGroupName.trim()
    if (!trimmed || submittingForm) return
    setSubmittingForm(true)
    try {
      setLocalError(null)
      await createSessionGroup(projectId, trimmed)
      setNewSessionGroupName('')
      setNewSessionGroupForProject(null)
    } catch (err) {
      reportActionError('新建对话分组失败', err)
    } finally {
      setSubmittingForm(false)
    }
  }

  const openProjectGroupContextMenu = (pg: ProjectGroup, x: number, y: number) => {
    const isPinned = pinnedProjectGroupIdSet.has(pg.id)
    const sectionGroups = sortedProjectGroups.filter(
      (g) => pinnedProjectGroupIdSet.has(g.id) === isPinned
    )
    const pgIndex = sectionGroups.findIndex((g) => g.id === pg.id)
    const isExpanded = filterVisibility.effectiveProjectGroupExpanded.get(pg.id) ?? !pg.collapsed
    const items: ContextMenuItem[] = [
      {
        id: 'pg-rename',
        label: '重命名分组',
        icon: <Pencil size={13} />,
        hint: 'F2',
        onSelect: () => startInlineEdit({ kind: 'project-group', id: pg.id }, pg.name)
      },
      {
        id: 'pg-pin',
        label: isPinned ? '取消置顶' : '置顶分组',
        icon: isPinned ? <PinOff size={13} /> : <Pin size={13} />,
        disabled: !caps.canModifyHostSettings,
        disabledReason: caps.hostSettingsReason ?? undefined,
        onSelect: () => void handleTogglePinProjectGroup(pg)
      },
      {
        id: 'pg-color',
        label: '更改颜色',
        icon: <Palette size={13} />,
        children: PROJECT_GROUP_COLOR_PRESETS.map((preset) => ({
          id: `pg-color-${preset.id}`,
          label: preset.label,
          checked: pg.color.toLowerCase() === preset.value.toLowerCase(),
          icon: (
            <span
              className="sidebar-color-swatch"
              style={{ background: preset.value }}
              aria-hidden="true"
            />
          ),
          onSelect: async () => {
            try {
              setLocalError(null)
              await updateProjectGroup(pg.id, { color: preset.value })
            } catch (err) {
              reportActionError('更新分组颜色失败', err)
            }
          }
        }))
      },
      {
        id: 'pg-toggle-collapse',
        label: isExpanded ? '折叠分组' : '展开分组',
        icon: isExpanded ? <ChevronRight size={13} /> : <ChevronDown size={13} />,
        onSelect: () => toggleProjectGroupCollapse(pg)
      },
      {
        id: 'pg-move-up',
        label: '上移分组',
        icon: <ArrowUp size={13} />,
        dividerBefore: true,
        disabled: pgIndex <= 0,
        onSelect: () => void handleMoveProjectGroupByOffset(pg.id, -1)
      },
      {
        id: 'pg-move-down',
        label: '下移分组',
        icon: <ArrowDown size={13} />,
        disabled: pgIndex < 0 || pgIndex >= sectionGroups.length - 1,
        onSelect: () => void handleMoveProjectGroupByOffset(pg.id, 1)
      },
      {
        id: 'pg-delete',
        label: '删除分组',
        icon: <Trash2 size={13} />,
        dividerBefore: true,
        danger: true,
        disabled: !caps.canDeleteResources,
        disabledReason: caps.deleteResourcesReason ?? undefined,
        onSelect: () => handleConfirmDeleteProjectGroup(pg)
      }
    ]
    openMenu({ x, y, title: `项目分组 · ${pg.name}`, items })
  }

  const openProjectContextMenu = (project: Project, x: number, y: number) => {
    const projectExpanded = isProjectExpanded(project.id)
    const moveChildren: ContextMenuItem[] = [
      {
        id: 'proj-move-ungrouped',
        label: '未分组',
        checked: project.groupId === null,
        onSelect: () => moveProjectToGroup(project.id, null)
      },
      ...sortedProjectGroups.map((pg, idx) => ({
        id: `proj-move-${pg.id}`,
        label: pg.name,
        checked: project.groupId === pg.id,
        dividerBefore: idx === 0,
        icon: (
          <span
            className="sidebar-color-swatch"
            style={{ background: pg.color }}
            aria-hidden="true"
          />
        ),
        onSelect: () => moveProjectToGroup(project.id, pg.id)
      }))
    ]

    const engineChildren: ContextMenuItem[] = [
      {
        id: 'proj-engine-agy',
        label: 'Antigravity (agy)',
        checked: project.defaultEngine === 'agy',
        disabled: !caps.canManageHostProjects,
        disabledReason: caps.hostProjectsReason ?? undefined,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateProject(project.id, { defaultEngine: 'agy' })
            pushToast({ tone: 'success', message: `已将「${project.name}」默认引擎设为 AGY` })
          } catch (err) {
            reportActionError('更新默认引擎失败', err)
          }
        }
      },
      {
        id: 'proj-engine-codex',
        label: 'Codex (app-server)',
        checked: project.defaultEngine === 'codex',
        disabled: !caps.canManageHostProjects,
        disabledReason: caps.hostProjectsReason ?? undefined,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateProject(project.id, { defaultEngine: 'codex' })
            pushToast({ tone: 'success', message: `已将「${project.name}」默认引擎设为 Codex` })
          } catch (err) {
            reportActionError('更新默认引擎失败', err)
          }
        }
      }
    ]

    const globalModeLabel =
      settings?.defaultMode === 'read-only'
        ? '只读'
        : settings?.defaultMode === 'auto'
          ? '自动'
          : settings?.defaultMode === 'turbo'
            ? '完全权限'
            : '审批'

    const modeHintLabel =
      project.defaultMode === 'read-only'
        ? '只读'
        : project.defaultMode === 'approve-edits'
          ? '审批'
          : project.defaultMode === 'auto'
            ? '自动'
            : project.defaultMode === 'turbo'
              ? '完全权限'
              : `继承 (${globalModeLabel})`

    const modeChildren: ContextMenuItem[] = (
      [
        { value: null, label: `继承全局（当前：${globalModeLabel}）`, toast: '继承全局默认模式' },
        { value: 'read-only', label: '只读模式', toast: '只读模式' },
        { value: 'approve-edits', label: '审批模式', toast: '审批模式' },
        { value: 'auto', label: '自动模式', toast: '自动模式' },
        { value: 'turbo', label: '完全权限（无沙箱 · 免审批）', toast: '完全权限' }
      ] as Array<{ value: UnifiedMode | null; label: string; toast: string }>
    ).map((item) => ({
      id: `proj-mode-${item.value ?? 'inherit'}`,
      label: item.label,
      checked: (project.defaultMode ?? null) === item.value,
      disabled: !caps.canManageHostProjects,
      disabledReason: caps.hostProjectsReason ?? undefined,
      onSelect: async () => {
        try {
          setLocalError(null)
          await updateProject(project.id, { defaultMode: item.value })
          pushToast({ tone: 'success', message: `已将「${project.name}」默认模式设为 ${item.toast}` })
        } catch (err) {
          reportActionError('更新默认模式失败', err)
        }
      }
    }))

    const items: ContextMenuItem[] = [
      {
        id: 'proj-new-session',
        label: '新建会话',
        icon: <Plus size={13} />,
        onSelect: () => void handleQuickCreateSession(project, null)
      },
      {
        id: 'proj-new-session-group',
        label: '新建对话分组（单层）',
        icon: <FolderPlus size={13} />,
        onSelect: () => openNewSessionGroupForm(project.id)
      },
      {
        id: 'proj-toggle-collapse',
        label: projectExpanded ? '折叠项目会话' : '展开项目会话',
        icon: projectExpanded ? <ChevronRight size={13} /> : <ChevronDown size={13} />,
        onSelect: () => toggleProjectCollapsed(project.id)
      },
      {
        id: 'proj-move-group',
        label: '移至项目分组',
        icon: <FolderInput size={13} />,
        dividerBefore: true,
        children: moveChildren
      },
      {
        id: 'proj-rename',
        label: '重命名项目',
        icon: <Pencil size={13} />,
        hint: 'F2',
        disabled: !caps.canManageHostProjects,
        disabledReason: caps.hostProjectsReason ?? undefined,
        onSelect: () => startInlineEdit({ kind: 'project', id: project.id }, project.name)
      },
      {
        id: 'proj-default-engine',
        label: '更改默认引擎',
        icon: <Sparkles size={13} />,
        hint: project.defaultEngine === 'agy' ? 'AGY' : 'CDX',
        disabled: !caps.canManageHostProjects,
        disabledReason: caps.hostProjectsReason ?? undefined,
        children: engineChildren
      },
      {
        id: 'proj-default-mode',
        label: '更改默认模式',
        icon: <ShieldCheck size={13} />,
        hint: modeHintLabel,
        disabled: !caps.canManageHostProjects,
        disabledReason: caps.hostProjectsReason ?? undefined,
        children: modeChildren
      },
      {
        id: 'proj-default-settings',
        label: '项目默认设置（模型 / 模式）…',
        icon: <SlidersHorizontal size={13} />,
        hint: project.defaultModel ? project.defaultModel : '默认模型',
        disabled: !caps.canManageHostProjects,
        disabledReason: caps.hostProjectsReason ?? undefined,
        onSelect: () => openProjectDefaultsSettings(project.id)
      },
      ...(canShowDetachedWindowAction({
        isLocalElectron: hasLocalIpcBridge(),
        isRemote: caps.isRemote
      })
        ? [
            {
              id: 'proj-open-new-window',
              label: '在新窗口打开项目',
              icon: <ExternalLink size={13} />,
              dividerBefore: true,
              onSelect: async () => {
                try {
                  const scopedSessionId =
                    activeSessionId &&
                    sessions.some((s) => s.id === activeSessionId && s.projectId === project.id)
                      ? activeSessionId
                      : null
                  await transport.openDetachedWindow({
                    role: 'project',
                    projectId: project.id,
                    sessionId: scopedSessionId
                  })
                } catch (err) {
                  reportActionError('在新窗口打开项目失败', err)
                }
              }
            }
          ]
        : []),
      {
        id: 'proj-open-ide',
        label: '在外部 IDE 打开',
        icon: <ExternalLink size={13} />,
        dividerBefore: !canShowDetachedWindowAction({
          isLocalElectron: hasLocalIpcBridge(),
          isRemote: caps.isRemote
        }),
        disabled: !caps.canOpenExternalIde,
        disabledReason: caps.externalIdeReason ?? undefined,
        onSelect: async () => {
          await launchExternalIde({ projectId: project.id })
        }
      },
      {
        id: 'proj-delete',
        label: '从工作台移除项目',
        icon: <Trash2 size={13} />,
        dividerBefore: true,
        danger: true,
        disabled: !caps.canDeleteResources,
        disabledReason: caps.deleteResourcesReason ?? undefined,
        onSelect: () => handleConfirmDeleteProject(project)
      }
    ]

    openMenu({ x, y, title: `项目 · ${project.name}`, items })
  }

  const openSessionGroupContextMenu = (sg: SessionGroup, x: number, y: number) => {
    const parentProject = projectById.get(sg.projectId)
    const isArchived = sg.archivedAt !== null
    const isPinned = pinnedSessionGroupIdSet.has(sg.id)
    const archiveEligibility = getSessionGroupArchiveEligibility(sg.id, sessions)
    const sameProjectActiveGroups = sortSessionGroupsByOrder(
      sessionGroups.filter((g) => g.projectId === sg.projectId && g.archivedAt === null),
      pinnedSessionGroupIdSet
    )
    const sectionGroups = sameProjectActiveGroups.filter(
      (g) => pinnedSessionGroupIdSet.has(g.id) === isPinned
    )
    const sgIndex = isArchived ? -1 : sectionGroups.findIndex((g) => g.id === sg.id)
    const isExpanded = filterVisibility.effectiveSessionGroupExpanded.get(sg.id) ?? !sg.collapsed
    const items: ContextMenuItem[] = [
      ...(parentProject
        ? [
            {
              id: 'sg-new-session',
              label: '在此组新建会话',
              icon: <Plus size={13} />,
              disabled: isArchived,
              disabledReason: isArchived ? '已归档分组不可新建会话，请先恢复归档' : undefined,
              onSelect: () => void handleQuickCreateSession(parentProject, sg.id)
            }
          ]
        : []),
      {
        id: 'sg-rename',
        label: '重命名分组',
        icon: <Pencil size={13} />,
        hint: 'F2',
        onSelect: () => startInlineEdit({ kind: 'session-group', id: sg.id }, sg.name)
      },
      {
        id: 'sg-pin',
        label: isPinned ? '取消置顶' : '置顶分组',
        icon: isPinned ? <PinOff size={13} /> : <Pin size={13} />,
        disabled: isArchived || !caps.canModifyHostSettings,
        disabledReason: isArchived
          ? '已归档分组不可置顶，请先恢复归档'
          : caps.hostSettingsReason ?? undefined,
        onSelect: () => void handleTogglePinSessionGroup(sg)
      },
      {
        id: 'sg-toggle-collapse',
        label: isExpanded ? '折叠分组' : '展开分组',
        icon: isExpanded ? <ChevronRight size={13} /> : <ChevronDown size={13} />,
        onSelect: () => toggleSessionGroupCollapse(sg)
      },
      {
        id: 'sg-move-up',
        label: '上移分组',
        icon: <ArrowUp size={13} />,
        dividerBefore: true,
        disabled: isArchived || sgIndex <= 0,
        disabledReason: isArchived ? '已归档分组不可调整排序' : undefined,
        onSelect: () => void handleMoveSessionGroupByOffset(sg.projectId, sg.id, -1)
      },
      {
        id: 'sg-move-down',
        label: '下移分组',
        icon: <ArrowDown size={13} />,
        disabled: isArchived || sgIndex < 0 || sgIndex >= sectionGroups.length - 1,
        disabledReason: isArchived ? '已归档分组不可调整排序' : undefined,
        onSelect: () => void handleMoveSessionGroupByOffset(sg.projectId, sg.id, 1)
      },
      {
        id: 'sg-archive',
        label: isArchived ? '恢复归档分组' : '归档分组',
        icon: isArchived ? <ArchiveRestore size={13} /> : <Archive size={13} />,
        dividerBefore: true,
        disabled: !isArchived && !archiveEligibility.canArchive,
        disabledReason:
          !isArchived && !archiveEligibility.canArchive
            ? `组内仍有 ${archiveEligibility.unarchivedCount} 个未归档会话，需先全部归档`
            : undefined,
        onSelect: () => void handleToggleArchiveSessionGroup(sg)
      },
      {
        id: 'sg-delete',
        label: '删除分组',
        icon: <Trash2 size={13} />,
        dividerBefore: true,
        danger: true,
        disabled: !caps.canDeleteResources,
        disabledReason: caps.deleteResourcesReason ?? undefined,
        onSelect: () => handleConfirmDeleteSessionGroup(sg)
      }
    ]
    openMenu({ x, y, title: `对话分组 · ${sg.name}`, items })
  }

  const exitBatchMode = () => {
    setBatchEntrySource(null)
    setBatchMode(false)
  }

  const handleSessionInteraction = (
    session: Session,
    source: 'tree' | 'board',
    options: {
      ctrlOrMeta: boolean
      shift: boolean
      fromCheckbox?: boolean
    }
  ) => {
    const orderedVisibleIds =
      source === 'board' ? boardOrderedSessionIds : orderedVisibleTreeSessionIds
    const result = resolveSessionMultiSelectClick({
      clickedSessionId: session.id,
      orderedVisibleIds,
      selectedSessionIds,
      anchorSessionId: selectionAnchorId,
      activeSessionId,
      batchMode,
      batchEntrySource,
      ctrlOrMeta: options.ctrlOrMeta,
      shift: options.shift,
      fromCheckbox: options.fromCheckbox
    })

    if (result.shouldClearBrowserSelection) {
      window.getSelection?.()?.removeAllRanges()
    }

    setSelectionAnchorId(result.nextAnchorSessionId)

    if (result.kind === 'update-selection') {
      setBatchEntrySource(result.nextBatchEntrySource)
      setBatchSelection(result.nextSelectedIds, result.nextBatchMode)
      return
    }

    if (batchMode || selectedSessionIds.length > 0) {
      setBatchEntrySource(null)
      setBatchSelection([], false)
    }
    if (source === 'board') {
      revealSessionInTree(session, { focusRow: false })
    }
    void selectSession(session.id).catch((err) => reportActionError('切换会话失败', err))
  }

  const handleShiftArrowSession = (
    session: Session,
    source: 'tree' | 'board',
    delta: 1 | -1
  ) => {
    const orderedVisibleIds =
      source === 'board' ? boardOrderedSessionIds : orderedVisibleTreeSessionIds
    const idx = orderedVisibleIds.indexOf(session.id)
    const nextIdx = idx + delta
    if (idx < 0 || nextIdx < 0 || nextIdx >= orderedVisibleIds.length) return
    const nextId = orderedVisibleIds[nextIdx]
    const anchor =
      selectionAnchorId && orderedVisibleIds.includes(selectionAnchorId)
        ? selectionAnchorId
        : session.id
    const result = resolveSessionMultiSelectClick({
      clickedSessionId: nextId,
      orderedVisibleIds,
      selectedSessionIds,
      anchorSessionId: anchor,
      activeSessionId,
      batchMode,
      batchEntrySource,
      ctrlOrMeta: false,
      shift: true
    })
    setSelectionAnchorId(result.nextAnchorSessionId)
    setBatchEntrySource(result.nextBatchEntrySource)
    setBatchSelection(result.nextSelectedIds, result.nextBatchMode)
    focusNavRowByKey(`sess:${source}:${nextId}`)
  }

  const openBatchSessionContextMenu = (x: number, y: number) => {
    const count = visibleSelectedIds.length
    if (count === 0) return

    const hasUnpinned = selectedVisibleSessions.some((s) => !s.pinned)
    const hasPinned = selectedVisibleSessions.some((s) => s.pinned)
    const hasUnarchived = selectedVisibleSessions.some((s) => s.archivedAt === null)
    const hasArchived = selectedVisibleSessions.some((s) => s.archivedAt !== null)

    const moveChildren: ContextMenuItem[] = [
      {
        id: 'batch-move-ungrouped',
        label: '未分组',
        onSelect: async () => {
          try {
            setLocalError(null)
            await runBatchAction({ action: 'move-group', groupId: null }, visibleSelectedIds)
          } catch (err) {
            reportActionError('批量移动分组失败', err)
          }
        }
      },
      ...batchMoveTargets.groups.map((sg, idx) => ({
        id: `batch-move-${sg.id}`,
        label: sg.name,
        dividerBefore: idx === 0,
        onSelect: async () => {
          try {
            setLocalError(null)
            await runBatchAction({ action: 'move-group', groupId: sg.id }, visibleSelectedIds)
          } catch (err) {
            reportActionError('批量移动分组失败', err)
          }
        }
      }))
    ]

    const items: ContextMenuItem[] = [
      ...(hasUnpinned
        ? [
            {
              id: 'batch-ctx-pin',
              label: `批量置顶到看板 (${count})`,
              icon: <Pin size={13} />,
              onSelect: () =>
                void runBatchAction({ action: 'pin' }, visibleSelectedIds).catch((err) =>
                  reportActionError('批量置顶失败', err)
                )
            } satisfies ContextMenuItem
          ]
        : []),
      ...(hasPinned
        ? [
            {
              id: 'batch-ctx-unpin',
              label: `批量取消置顶 (${count})`,
              icon: <PinOff size={13} />,
              onSelect: () =>
                void runBatchAction({ action: 'unpin' }, visibleSelectedIds).catch((err) =>
                  reportActionError('批量取消置顶失败', err)
                )
            } satisfies ContextMenuItem
          ]
        : []),
      {
        id: 'batch-ctx-move-group',
        label: '批量移至对话分组',
        icon: <FolderInput size={13} />,
        disabled: Boolean(batchMoveTargets.hint),
        disabledReason: batchMoveTargets.hint ?? undefined,
        children: moveChildren
      },
      ...(hasUnarchived
        ? [
            {
              id: 'batch-ctx-archive',
              label: `批量归档 (${count})`,
              icon: <Archive size={13} />,
              dividerBefore: true,
              onSelect: () =>
                void runBatchAction({ action: 'archive' }, visibleSelectedIds).catch((err) =>
                  reportActionError('批量归档失败', err)
                )
            } satisfies ContextMenuItem
          ]
        : []),
      ...(hasArchived
        ? [
            {
              id: 'batch-ctx-unarchive',
              label: `批量恢复归档 (${count})`,
              icon: <ArchiveRestore size={13} />,
              dividerBefore: !hasUnarchived,
              onSelect: () =>
                void runBatchAction({ action: 'unarchive' }, visibleSelectedIds).catch((err) =>
                  reportActionError('批量恢复归档失败', err)
                )
            } satisfies ContextMenuItem
          ]
        : []),
      {
        id: 'batch-ctx-select-all',
        label: allVisibleSelected ? '取消全选可见' : '全选可见会话',
        icon: <CheckSquare size={13} />,
        dividerBefore: true,
        disabled: visibleFilteredSessionIds.length === 0,
        onSelect: () =>
          setSelectedSessionIds(
            toggleSelectAllVisibleSessions(selectedSessionIds, visibleFilteredSessionIds)
          )
      },
      {
        id: 'batch-ctx-exit',
        label: '退出多选',
        icon: <X size={13} />,
        hint: 'Esc',
        onSelect: () => exitBatchMode()
      },
      {
        id: 'batch-ctx-delete',
        label: `批量删除 ${count} 个会话`,
        icon: <Trash2 size={13} />,
        dividerBefore: true,
        danger: true,
        disabled: !caps.canDeleteResources,
        disabledReason: caps.deleteResourcesReason ?? undefined,
        onSelect: () => void handleConfirmBatchDelete()
      }
    ]

    openMenu({ x, y, title: `已选 ${count} 个会话`, items })
  }

  const openSessionContextMenu = (
    session: Session,
    source: 'tree' | 'board',
    x: number,
    y: number
  ) => {
    if (batchMode && visibleSelectedSet.has(session.id) && visibleSelectedIds.length >= 2) {
      openBatchSessionContextMenu(x, y)
      return
    }
    const sameProjectGroups = sortSessionGroupsByOrder(
      sessionGroups.filter(
        (g) =>
          g.projectId === session.projectId &&
          (session.archivedAt !== null || g.archivedAt === null)
      ),
      pinnedSessionGroupIdSet
    )
    const sessionIsSnoozed = isSessionSnoozed(session, snoozeNow)
    const snoozePresetChildren: ContextMenuItem[] = SESSION_SNOOZE_PRESETS.map((preset) => ({
      id: `sess-snooze-${preset.id}`,
      label: preset.label,
      icon: <Clock size={13} />,
      onSelect: () => void handleSnoozeSession(session, preset.id)
    }))

    const moveChildren: ContextMenuItem[] = [
      {
        id: 'sess-move-ungrouped',
        label: '未分组',
        checked: session.groupId === null,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateSession(session.id, { groupId: null })
          } catch (err) {
            reportActionError('移动会话失败', err)
          }
        }
      },
      ...sameProjectGroups.map((sg, idx) => ({
        id: `sess-move-${sg.id}`,
        label: sg.name,
        hint: sg.archivedAt !== null ? '已归档' : undefined,
        checked: session.groupId === sg.id,
        dividerBefore: idx === 0,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateSession(session.id, { groupId: sg.id })
          } catch (err) {
            reportActionError('移动会话失败', err)
          }
        }
      }))
    ]

    const items: ContextMenuItem[] = [
      {
        id: 'sess-rename',
        label: '重命名会话',
        icon: <Pencil size={13} />,
        hint: 'F2',
        onSelect: () => startInlineEdit({ kind: 'session', id: session.id, source }, session.title)
      },
      {
        id: 'sess-pin',
        label: session.pinned ? '取消置顶' : '置顶到看板',
        icon: session.pinned ? <PinOff size={13} /> : <Pin size={13} />,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateSession(session.id, { pinned: !session.pinned })
          } catch (err) {
            reportActionError('切换置顶失败', err)
          }
        }
      },
      ...(sessionIsSnoozed
        ? [
            {
              id: 'sess-snooze-wake',
              label: '立即唤醒（取消暂缓）',
              icon: <Bell size={13} />,
              hint: session.snoozedUntil ? formatSnoozeRemaining(session.snoozedUntil, snoozeNow) : undefined,
              onSelect: () => void handleWakeSession(session)
            } satisfies ContextMenuItem,
            {
              id: 'sess-snooze-reschedule',
              label: '调整暂缓时间',
              icon: <Clock size={13} />,
              children: snoozePresetChildren
            } satisfies ContextMenuItem
          ]
        : [
            {
              id: 'sess-snooze',
              label: '稍后提醒（Snooze）',
              icon: <Clock size={13} />,
              disabled: session.archivedAt !== null,
              disabledReason: session.archivedAt !== null ? '已归档会话无需暂缓' : undefined,
              children: snoozePresetChildren
            } satisfies ContextMenuItem
          ]),
      {
        id: 'sess-tags',
        label: '编辑标签',
        icon: <Tag size={13} />,
        hint: session.tags.length > 0 ? `${session.tags.length} 个` : undefined,
        onSelect: () =>
          startInlineEdit({ kind: 'session-tags', id: session.id, source }, session.tags.join(', '))
      },
      {
        id: 'sess-move-group',
        label: '移至对话分组',
        icon: <FolderInput size={13} />,
        children: moveChildren
      },
      {
        id: 'sess-never-expire',
        label: '免自动清理',
        icon: <ShieldCheck size={13} />,
        checked: session.neverExpire,
        hint: session.neverExpire ? '已豁免' : undefined,
        disabled: !caps.canManageHostProjects,
        disabledReason: caps.hostProjectsReason ?? undefined,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateSession(session.id, { neverExpire: !session.neverExpire })
          } catch (err) {
            reportActionError('更新清理豁免失败', err)
          }
        }
      },
      {
        id: 'sess-copy-id',
        label: '复制会话 ID',
        icon: <Copy size={13} />,
        hint: session.id.slice(0, 8),
        dividerBefore: true,
        onSelect: async () => {
          const ok = await copyToClipboard(session.id)
          pushToast({
            message: ok ? `已复制会话 ID：${session.id}` : '复制会话 ID 失败',
            tone: ok ? 'success' : 'error',
            durationMs: 2200
          })
        }
      },
      ...(session.externalSessionId
        ? [
            {
              id: 'sess-copy-external-id',
              label: '复制底层会话 ID',
              icon: <Copy size={13} />,
              hint: session.externalSessionId.slice(0, 8),
              onSelect: async () => {
                const extId = session.externalSessionId
                if (!extId) return
                const ok = await copyToClipboard(extId)
                pushToast({
                  message: ok ? `已复制底层会话 ID：${extId}` : '复制底层会话 ID 失败',
                  tone: ok ? 'success' : 'error',
                  durationMs: 2200
                })
              }
            } satisfies ContextMenuItem
          ]
        : []),
      {
        id: 'sess-archive',
        label: session.archivedAt ? '恢复归档' : '归档会话',
        icon: session.archivedAt ? <ArchiveRestore size={13} /> : <Archive size={13} />,
        dividerBefore: true,
        onSelect: async () => {
          const isRestoring = session.archivedAt !== null
          const archivedParentGroup =
            isRestoring && session.groupId
              ? sessionGroups.find((g) => g.id === session.groupId && g.archivedAt !== null) ?? null
              : null
          try {
            setLocalError(null)
            await updateSession(session.id, {
              archivedAt: isRestoring ? null : Date.now()
            })
            pushToast({
              tone: 'info',
              message: archivedParentGroup
                ? `已恢复归档会话，并自动恢复所属分组「${archivedParentGroup.name}」`
                : isRestoring
                  ? '已恢复归档会话'
                  : '已归档会话'
            })
          } catch (err) {
            reportActionError('更新归档状态失败', err)
          }
        }
      },
      {
        id: 'sess-delete',
        label: '删除会话',
        icon: <Trash2 size={13} />,
        dividerBefore: true,
        danger: true,
        disabled: !caps.canDeleteResources,
        disabledReason: caps.deleteResourcesReason ?? undefined,
        onSelect: () => handleConfirmDeleteSession(session)
      }
    ]

    openMenu({ x, y, title: session.title, items })
  }

  const getAllNavRows = (): HTMLElement[] => {
    const root = sidebarRef.current
    if (!root) return []
    return Array.from(root.querySelectorAll<HTMLElement>('[data-sidebar-nav-row="1"]'))
  }

  const moveRowFocus = (currentEl: HTMLElement, delta: 1 | -1) => {
    const rows = getAllNavRows()
    const idx = rows.indexOf(currentEl)
    if (idx < 0) return
    const nextIdx = idx + delta
    if (nextIdx >= 0 && nextIdx < rows.length) {
      rows[nextIdx].focus()
      rows[nextIdx].scrollIntoView?.({ block: 'nearest' })
    }
  }

  const focusBoundaryRow = (edge: 'first' | 'last') => {
    const rows = getAllNavRows()
    if (rows.length === 0) return
    const target = edge === 'first' ? rows[0] : rows[rows.length - 1]
    target.focus()
    target.scrollIntoView?.({ block: 'nearest' })
  }

  const focusFirstTreeResultRow = () => {
    const root = sidebarRef.current
    if (!root) return
    const firstTreeRow =
      root.querySelector<HTMLElement>('.sidebar-tree-scroll [data-sidebar-nav-row="1"]') ??
      root.querySelector<HTMLElement>('[data-sidebar-nav-row="1"]')
    if (firstTreeRow) {
      firstTreeRow.focus()
      firstTreeRow.scrollIntoView?.({ block: 'nearest' })
    }
  }

  const handleNavRowKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
    handlers: {
      onActivate: () => void
      onToggleSelect?: () => void
      onShiftMove?: (delta: 1 | -1) => void
      onRename?: () => void
      onContextMenuAt?: (x: number, y: number) => void
      isExpanded?: boolean
      onExpand?: () => void
      onCollapse?: () => void
      parentNavKey?: string | null
      onDelete?: () => void
    }
  ) => {
    if (e.nativeEvent.isComposing) return
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (e.shiftKey && handlers.onShiftMove) {
        handlers.onShiftMove(1)
      } else {
        moveRowFocus(e.currentTarget, 1)
      }
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (e.shiftKey && handlers.onShiftMove) {
        handlers.onShiftMove(-1)
      } else {
        moveRowFocus(e.currentTarget, -1)
      }
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      focusBoundaryRow('first')
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      focusBoundaryRow('last')
      return
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      if (handlers.isExpanded && handlers.onCollapse) {
        handlers.onCollapse()
      } else if (handlers.parentNavKey) {
        focusNavRowByKey(handlers.parentNavKey)
      }
      return
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      if (handlers.isExpanded === false && handlers.onExpand) {
        handlers.onExpand()
      } else if (handlers.isExpanded === true) {
        moveRowFocus(e.currentTarget, 1)
      }
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      if ((e.ctrlKey || e.metaKey) && handlers.onToggleSelect) {
        handlers.onToggleSelect()
      } else {
        handlers.onActivate()
      }
      return
    }
    if (e.key === 'F2' && handlers.onRename) {
      e.preventDefault()
      handlers.onRename()
      return
    }
    if (e.key === 'Delete' && handlers.onDelete) {
      e.preventDefault()
      handlers.onDelete()
      return
    }
    if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && handlers.onContextMenuAt) {
      e.preventDefault()
      const rect = e.currentTarget.getBoundingClientRect()
      handlers.onContextMenuAt(rect.left + Math.min(rect.width - 12, 120), rect.bottom)
    }
  }

  const renderInlineRenameInput = (ariaLabel: string) => (
    <input
      ref={inlineEditInputRef}
      className="sidebar-inline-rename-input"
      aria-label={ariaLabel}
      value={inlineEditValue}
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setInlineEditValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          e.preventDefault()
          e.stopPropagation()
          skipNextBlurCommitRef.current = true
          void commitInlineEdit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          cancelInlineEdit()
        }
      }}
      onBlur={() => {
        if (skipNextBlurCommitRef.current) {
          skipNextBlurCommitRef.current = false
          return
        }
        void commitInlineEdit()
      }}
    />
  )

  const renderInlineTagEditor = (session: Session) => {
    const parsedTags = parseSessionTagsInput(inlineEditValue)
    const tagSuggestions = mergeSessionTagSuggestions(allTags, 6)
    return (
      <div
        className="sidebar-inline-tag-editor"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            cancelInlineEdit()
          }
        }}
      >
        <div className="sidebar-inline-tag-row">
          <input
            ref={inlineEditInputRef}
            aria-label={`编辑会话 ${session.title} 的标签`}
            placeholder="点选推荐标签或输入自定义标签…"
            value={inlineEditValue}
            autoFocus
            onChange={(e) => setInlineEditValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                void commitInlineEdit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                cancelInlineEdit()
              }
            }}
          />
          <button
            type="button"
            className="primary"
            onClick={() => void commitInlineEdit()}
          >
            保存
          </button>
          <button type="button" className="ghost" onClick={cancelInlineEdit}>
            取消
          </button>
        </div>
        <div className="sidebar-inline-tag-suggestions" aria-label="推荐与已有标签">
          {tagSuggestions.map(({ tag }) => {
            const active = parsedTags.includes(tag)
            return (
              <button
                key={tag}
                type="button"
                className={`tag-pill ${active ? 'active' : ''}`}
                title={formatSessionTagTooltip(tag)}
                onClick={() => {
                  const next = active
                    ? parsedTags.filter((t) => t !== tag)
                    : [...parsedTags, tag]
                  setInlineEditValue(next.join(', '))
                }}
              >
                #{tag}
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  const dropClassFor = (
    targetKind: DropIndicator['targetKind'],
    targetId: string
  ): string => {
    if (!dropIndicator || dropIndicator.targetKind !== targetKind || dropIndicator.targetId !== targetId) {
      return ''
    }
    return `drop-${dropIndicator.position}`
  }

  const renderStatusIndicator = (dotClass: Session['status'], label: string) => (
    <span className={`status-indicator is-${dotClass}`} title={label} aria-label={label}>
      {dotClass === 'running' ? (
        <Loader2 size={13} strokeWidth={2.4} className="spin status-running-spinner" aria-hidden="true" />
      ) : dotClass === 'waiting-input' ? (
        <HelpCircle size={13} strokeWidth={2.3} className="status-waiting-input-icon" aria-hidden="true" />
      ) : (
        <span className={`status-dot ${dotClass}`} aria-hidden="true" />
      )}
    </span>
  )

  const renderCollapsedStatusBadges = (counts: BoardStatusCounts) => {
    const hasAlert =
      counts.waitingApproval > 0 ||
      counts.waitingInput > 0 ||
      counts.running > 0 ||
      counts.unread > 0 ||
      counts.error > 0
    if (!hasAlert) return null
    const summaryTip = formatCollapsedStatusSummaryTooltip(counts)
    return (
      <span className="sidebar-collapsed-status-group" title={summaryTip} aria-label={summaryTip}>
        {counts.waitingApproval > 0 && (
          <span className="sidebar-mini-status-pill is-warn">
            <span className="sidebar-mini-dot" aria-hidden="true" />
            {counts.waitingApproval}
          </span>
        )}
        {counts.waitingInput > 0 && (
          <span className="sidebar-mini-status-pill is-waiting-input">
            <HelpCircle size={9} strokeWidth={2.5} aria-hidden="true" />
            {counts.waitingInput}
          </span>
        )}
        {counts.running > 0 && (
          <span className="sidebar-mini-status-pill is-running">
            <Loader2 size={9} strokeWidth={2.5} className="spin" aria-hidden="true" />
            {counts.running}
          </span>
        )}
        {counts.unread > 0 && (
          <span className="sidebar-mini-status-pill is-unread">
            <span className="sidebar-mini-dot" aria-hidden="true" />
            {counts.unread}
          </span>
        )}
        {counts.error > 0 && (
          <span className="sidebar-mini-status-pill is-danger">
            <span className="sidebar-mini-dot" aria-hidden="true" />
            {counts.error}
          </span>
        )}
      </span>
    )
  }

  const renderSessionRow = (s: Session) => {
    const isActive = s.id === activeSessionId
    const isChecked = selectedSessionIds.includes(s.id)
    const statusVisual = resolveSessionStatusVisual(s)
    const statusMeta = resolveSessionRowStatusMeta(s)
    const isRenaming =
      inlineEdit?.kind === 'session' &&
      inlineEdit.id === s.id &&
      inlineEdit.source === 'tree'
    const isEditingTags =
      inlineEdit?.kind === 'session-tags' &&
      inlineEdit.id === s.id &&
      inlineEdit.source === 'tree'
    const dropCls = dropClassFor('session', s.id)
    const canDrag = !batchMode && !isRenaming && s.archivedAt === null
    const parentNavKey = s.groupId ? `sg:${s.groupId}` : `proj:${s.projectId}`

    return (
      <React.Fragment key={s.id}>
        <div
          className={`tree-row sidebar-session-row ${isActive ? 'active' : ''} ${
            isChecked ? 'is-batch-selected' : ''
          } ${statusMeta.rowClass} ${
            s.archivedAt ? 'is-archived' : ''
          } ${highlightedSessionId === s.id ? 'is-reveal-flash' : ''} ${dropCls}`}
          aria-selected={batchMode ? isChecked : undefined}
          tabIndex={isRenaming ? -1 : 0}
          data-sidebar-nav-row={isRenaming ? undefined : '1'}
          data-nav-key={`sess:tree:${s.id}`}
          draggable={canDrag}
          onDragStart={(e) => {
            if (!canDrag) return
            e.stopPropagation()
            e.dataTransfer.effectAllowed = 'move'
            setDragPayload({ kind: 'session', id: s.id, projectId: s.projectId })
          }}
          onDragEnd={clearDragState}
          onDragOver={(e) => {
            // Reject project / group payloads explicitly without bubbling to parent project/group drop zones
            if (
              dragPayload &&
              dragPayload.kind !== 'session'
            ) {
              e.stopPropagation()
              return
            }
            if (
              s.archivedAt !== null ||
              !canAcceptDrop(dragPayload, {
                targetKind: 'session',
                targetId: s.id,
                projectId: s.projectId
              })
            ) {
              return
            }
            e.preventDefault()
            e.stopPropagation()
            const pos: DropPosition = computePointerVerticalPosition(e)
            updateDropIndicator({ targetKind: 'session', targetId: s.id, position: pos })
          }}
          onDragLeave={(e) => clearDropIfLeaving(e, 'session', s.id)}
          onDrop={(e) => {
            if (dragPayload && dragPayload.kind !== 'session') {
              e.stopPropagation()
              return
            }
            if (
              s.archivedAt !== null ||
              !canAcceptDrop(dragPayload, {
                targetKind: 'session',
                targetId: s.id,
                projectId: s.projectId
              })
            ) {
              return
            }
            e.preventDefault()
            e.stopPropagation()
            const pos = computePointerVerticalPosition(e)
            void handleDropSession(s.projectId, s.groupId, s.id, pos)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openSessionContextMenu(s, 'tree', e.clientX, e.clientY)
          }}
          onKeyDown={(e) =>
            handleNavRowKeyDown(e, {
              onActivate: () => {
                if (batchMode) {
                  handleSessionInteraction(s, 'tree', {
                    ctrlOrMeta: true,
                    shift: false
                  })
                } else {
                  setSelectionAnchorId(s.id)
                  void selectSession(s.id).catch((err) =>
                    reportActionError('切换会话失败', err)
                  )
                }
              },
              onToggleSelect: () =>
                handleSessionInteraction(s, 'tree', { ctrlOrMeta: true, shift: false }),
              onShiftMove: (delta) => handleShiftArrowSession(s, 'tree', delta),
              onRename: () => startInlineEdit({ kind: 'session', id: s.id, source: 'tree' }, s.title),
              onContextMenuAt: (x, y) => openSessionContextMenu(s, 'tree', x, y),
              parentNavKey,
              onDelete: caps.canDeleteResources
                ? () => {
                    if (batchMode && visibleSelectedSet.has(s.id) && visibleSelectedIds.length > 0) {
                      void handleConfirmBatchDelete()
                    } else {
                      void handleConfirmDeleteSession(s)
                    }
                  }
                : undefined
            })
          }
          onClick={(e) => {
            if (isRenaming) return
            handleSessionInteraction(s, 'tree', {
              ctrlOrMeta: e.ctrlKey || e.metaKey,
              shift: e.shiftKey
            })
          }}
        >
          {batchMode && (
            <input
              type="checkbox"
              className="sidebar-session-checkbox"
              tabIndex={-1}
              checked={isChecked}
              onChange={() => {}}
              onClick={(e) => {
                e.stopPropagation()
                handleSessionInteraction(s, 'tree', {
                  ctrlOrMeta: e.ctrlKey || e.metaKey,
                  shift: e.shiftKey,
                  fromCheckbox: true
                })
              }}
            />
          )}
          {renderStatusIndicator(statusVisual.dotClass, statusVisual.label)}
          {s.parentSessionId && (
            <span
              className="sidebar-handoff-indicator"
              title="由其他引擎会话切引擎续接而来"
            >
              <CornerDownRight size={11} />
            </span>
          )}
          {isRenaming ? (
            renderInlineRenameInput('重命名会话')
          ) : (
            <span
              className="ellipsis sidebar-session-title"
              title={formatSidebarSessionTooltip(s)}
            >
              {s.title}
            </span>
          )}
          {!isRenaming && statusMeta.badgeText && (
            <span
              className={`sidebar-status-tag ${statusMeta.badgeClass}`}
              title={statusMeta.label}
            >
              {statusMeta.badgeText}
            </span>
          )}
          {!isRenaming && !statusMeta.badgeText && (
            <span
              className={`pill-engine ${s.engine}`}
              title={s.engine === 'agy' ? 'Antigravity (AGY)' : 'Codex (CDX)'}
            >
              {s.engine === 'agy' ? 'AGY' : 'CDX'}
            </span>
          )}
          {!isRenaming && s.pinned && (
            <span className="row-pin-indicator" title="已固定到看板">
              <Pin size={11} fill="currentColor" />
            </span>
          )}
          {!isRenaming && (
            <div className="row-actions">
              <button
                type="button"
                tabIndex={-1}
                className={`icon-btn icon-btn-sm ${s.pinned ? 'is-pinned-action' : ''}`}
                title={s.pinned ? '取消 Pin' : 'Pin 到跨项目看板（免 TTL 自动清理）'}
                aria-label={s.pinned ? '取消 Pin' : 'Pin 到跨项目看板'}
                onClick={(e) => {
                  e.stopPropagation()
                  void updateSession(s.id, { pinned: !s.pinned }).catch((err) =>
                    reportActionError('切换置顶失败', err)
                  )
                }}
              >
                <Pin size={12} fill={s.pinned ? 'currentColor' : 'none'} />
              </button>
              <button
                type="button"
                tabIndex={-1}
                className="icon-btn icon-btn-sm"
                title={
                  caps.canDeleteResources
                    ? '删除会话'
                    : caps.deleteResourcesReason ?? '远端策略禁止删除'
                }
                aria-label="删除会话"
                disabled={!caps.canDeleteResources}
                onClick={(e) => {
                  e.stopPropagation()
                  void handleConfirmDeleteSession(s)
                }}
              >
                <Trash2 size={12} />
              </button>
            </div>
          )}
        </div>
        {isEditingTags && renderInlineTagEditor(s)}
      </React.Fragment>
    )
  }

  const renderProjectNode = (project: Project) => {
    if (filterVisibility.filterActive && !filterVisibility.visibleProjectIds.has(project.id)) {
      return null
    }
    const isSelected = project.id === selectedProjectId
    const isRenamingProject = inlineEdit?.kind === 'project' && inlineEdit.id === project.id
    const isProjectFormOpen = newSessionGroupForProject === project.id
    const canDragProject = !isRenamingProject && !batchMode && !isProjectFormOpen
    const projectExpanded = isProjectExpanded(project.id)
    const projSessionGroups = sortSessionGroupsByOrder(
      visibleSessionGroups.filter((g) => g.projectId === project.id),
      pinnedSessionGroupIdSet
    )
    const visibleProjSessionGroups = filterVisibility.filterActive
      ? projSessionGroups.filter((sg) => filterVisibility.visibleSessionGroupIds.has(sg.id))
      : projSessionGroups
    const projSessions = sortSessionsByOrder(
      filteredSessions.filter((s) => s.projectId === project.id)
    )
    const projStatusCounts = summarizeBoardStatusCounts(projSessions)
    const ungroupedSessions = projSessions.filter((s) => !s.groupId)
    const projectDropCls = dropClassFor('project', project.id)
    const showUngroupSessionHint =
      draggedSessionRecord !== null &&
      draggedSessionRecord.projectId === project.id &&
      draggedSessionRecord.groupId !== null
    const hasVisibleProjectChildren =
      visibleProjSessionGroups.length > 0 || ungroupedSessions.length > 0 || showUngroupSessionHint
    const isActiveProjectBranch = activeSidebarPath.activeProjectId === project.id

    return (
      <div
        key={project.id}
        className={`sidebar-project-block ${projectDropCls === 'drop-into' ? 'drop-into' : ''}`}
        onDragOver={(e) => {
          if (
            dragPayload?.kind === 'session' &&
            canAcceptDrop(dragPayload, {
              targetKind: 'project',
              targetId: project.id,
              projectId: project.id
            })
          ) {
            e.preventDefault()
            e.stopPropagation()
            updateDropIndicator({ targetKind: 'project', targetId: project.id, position: 'into' })
          }
        }}
        onDragLeave={(e) => clearDropIfLeaving(e, 'project', project.id)}
        onDrop={(e) => {
          if (
            dragPayload?.kind === 'session' &&
            canAcceptDrop(dragPayload, {
              targetKind: 'project',
              targetId: project.id,
              projectId: project.id
            })
          ) {
            e.preventDefault()
            e.stopPropagation()
            void handleDropSession(project.id, null)
          }
        }}
      >
        <div
          className={`tree-row sidebar-project-row ${isSelected ? 'active' : ''} ${
            projectDropCls === 'drop-before' || projectDropCls === 'drop-after' ? projectDropCls : ''
          }`}
          aria-expanded={projectExpanded}
          tabIndex={isRenamingProject ? -1 : 0}
          data-sidebar-nav-row={isRenamingProject ? undefined : '1'}
          data-nav-key={`proj:${project.id}`}
          draggable={canDragProject}
          onDragStart={(e) => {
            if (!canDragProject) return
            e.stopPropagation()
            e.dataTransfer.effectAllowed = 'move'
            setDragPayload({ kind: 'project', id: project.id })
          }}
          onDragEnd={clearDragState}
          onDragOver={(e) => {
            if (
              dragPayload?.kind === 'project' &&
              canAcceptDrop(dragPayload, { targetKind: 'project', targetId: project.id })
            ) {
              e.preventDefault()
              e.stopPropagation()
              const pos = computePointerVerticalPosition(e)
              updateDropIndicator({ targetKind: 'project', targetId: project.id, position: pos })
            }
          }}
          onDragLeave={(e) => {
            if (dragPayload?.kind === 'project') {
              clearDropIfLeaving(e, 'project', project.id)
            }
          }}
          onDrop={(e) => {
            if (
              dragPayload?.kind === 'project' &&
              canAcceptDrop(dragPayload, { targetKind: 'project', targetId: project.id })
            ) {
              e.preventDefault()
              e.stopPropagation()
              const pos = computePointerVerticalPosition(e)
              void handleDropProject(project.groupId, project.id, pos)
            }
          }}
          onClick={() => {
            if (isRenamingProject) return
            selectProject(project.id)
            toggleProjectCollapsed(project.id)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openProjectContextMenu(project, e.clientX, e.clientY)
          }}
          onKeyDown={(e) =>
            handleNavRowKeyDown(e, {
              onActivate: () => {
                selectProject(project.id)
                toggleProjectCollapsed(project.id)
              },
              onRename: caps.canManageHostProjects
                ? () => startInlineEdit({ kind: 'project', id: project.id }, project.name)
                : undefined,
              onContextMenuAt: (x, y) => openProjectContextMenu(project, x, y),
              isExpanded: projectExpanded,
              onExpand: () => toggleProjectCollapsed(project.id),
              onCollapse: () => toggleProjectCollapsed(project.id),
              parentNavKey: project.groupId ? `pg:${project.groupId}` : null,
              onDelete: caps.canDeleteResources ? () => void handleConfirmDeleteProject(project) : undefined
            })
          }
        >
          <button
            type="button"
            tabIndex={-1}
            className="icon-btn icon-btn-sm sidebar-project-toggle-btn"
            aria-label={projectExpanded ? '折叠项目会话' : '展开项目会话'}
            aria-expanded={projectExpanded}
            title={projectExpanded ? '折叠项目会话' : '展开项目会话'}
            onClick={(e) => {
              e.stopPropagation()
              toggleProjectCollapsed(project.id)
            }}
          >
            {projectExpanded ? (
              <ChevronDown size={12} className="sidebar-chevron" />
            ) : (
              <ChevronRight size={12} className="sidebar-chevron" />
            )}
          </button>
          {isSelected ? (
            <FolderOpen size={14} className="sidebar-folder-icon is-open" />
          ) : (
            <Folder size={14} className="sidebar-folder-icon" />
          )}
          {isRenamingProject ? (
            renderInlineRenameInput('重命名项目')
          ) : (
            <span className="ellipsis" title={project.rootPath}>
              {project.name}
            </span>
          )}
          {!isRenamingProject && !projectExpanded && renderCollapsedStatusBadges(projStatusCounts)}
          {!isRenamingProject && !projectExpanded && projSessions.length > 0 && (
            <span className="badge sidebar-count-badge" title={`项目内 ${projSessions.length} 个会话`}>
              {projSessions.length}
            </span>
          )}
          {!isRenamingProject && project.vcsType !== 'none' && (
            <span className={`pill-vcs ${project.vcsType}`}>{project.vcsType.toUpperCase()}</span>
          )}
          {!isRenamingProject && (
            <div className="row-actions">
              <button
                type="button"
                tabIndex={-1}
                className="icon-btn icon-btn-sm"
                title="新建对话分组（单层）"
                aria-label="新建对话分组"
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation()
                  if (newSessionGroupForProject === project.id) {
                    setNewSessionGroupForProject(null)
                    setNewSessionGroupName('')
                  } else {
                    openNewSessionGroupForm(project.id)
                  }
                }}
              >
                <FolderPlus size={13} />
              </button>
              <button
                type="button"
                tabIndex={-1}
                className="icon-btn icon-btn-sm"
                title="在此项目下新建会话（一键开始，使用项目默认模型与模式）"
                aria-label="在此项目下新建会话"
                onClick={(e) => {
                  e.stopPropagation()
                  void handleQuickCreateSession(project, null)
                }}
              >
                <Plus size={14} />
              </button>
            </div>
          )}
        </div>

        {newSessionGroupForProject === project.id && (
          <div className="sidebar-inline-row-form">
            <input
              placeholder="对话分组名（单层）"
              value={newSessionGroupName}
              autoFocus
              onChange={(e) => setNewSessionGroupName(e.target.value)}
              onBlur={(e) => {
                if (!e.currentTarget.value.trim()) {
                  setNewSessionGroupForProject(null)
                  setNewSessionGroupName('')
                }
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && newSessionGroupName.trim()) {
                  e.preventDefault()
                  void handleSubmitNewSessionGroup(project.id)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setNewSessionGroupForProject(null)
                }
              }}
            />
            <button
              type="button"
              className="primary"
              disabled={submittingForm || !newSessionGroupName.trim()}
              onClick={() => void handleSubmitNewSessionGroup(project.id)}
            >
              建组
            </button>
          </div>
        )}

        {projectExpanded && hasVisibleProjectChildren && (
          <div
            className={`sidebar-project-children ${isActiveProjectBranch ? 'is-active-branch' : ''}`}
          >
            {/* Single-layer Session Groups inside this Project */}
            {visibleProjSessionGroups.map((sg) => {
              const groupSessions = projSessions.filter((s) => s.groupId === sg.id)
              const groupStatusCounts = summarizeBoardStatusCounts(groupSessions)
              const isExpanded = filterVisibility.effectiveSessionGroupExpanded.get(sg.id) ?? !sg.collapsed
              const isRenamingSg = inlineEdit?.kind === 'session-group' && inlineEdit.id === sg.id
              const isArchivedSg = sg.archivedAt !== null
              const canDragSg = !isRenamingSg && !batchMode && !isArchivedSg
              const sgDropCls = dropClassFor('session-group', sg.id)
              const isActiveSessionGroupBranch = activeSidebarPath.activeSessionGroupId === sg.id

              return (
                <div
                  key={sg.id}
                  className={`sidebar-session-group-wrap ${
                    isActiveSessionGroupBranch ? 'is-active-branch' : ''
                  } ${sgDropCls === 'drop-into' ? 'drop-into' : ''}`}
                  onDragOver={(e) => {
                    if (
                      !isArchivedSg &&
                      dragPayload?.kind === 'session' &&
                      canAcceptDrop(dragPayload, {
                        targetKind: 'session-group',
                        targetId: sg.id,
                        projectId: project.id
                      })
                    ) {
                      e.preventDefault()
                      e.stopPropagation()
                      updateDropIndicator({
                        targetKind: 'session-group',
                        targetId: sg.id,
                        position: 'into'
                      })
                    }
                  }}
                  onDragLeave={(e) => clearDropIfLeaving(e, 'session-group', sg.id)}
                  onDrop={(e) => {
                    if (
                      !isArchivedSg &&
                      dragPayload?.kind === 'session' &&
                      canAcceptDrop(dragPayload, {
                        targetKind: 'session-group',
                        targetId: sg.id,
                        projectId: project.id
                      })
                    ) {
                      e.preventDefault()
                      e.stopPropagation()
                      void handleDropSession(project.id, sg.id)
                    }
                  }}
                >
                  <div
                    className={`tree-row sidebar-group-row ${isArchivedSg ? 'is-archived' : ''} ${
                      sgDropCls === 'drop-before' || sgDropCls === 'drop-after' ? sgDropCls : ''
                    }`}
                    tabIndex={isRenamingSg ? -1 : 0}
                    data-sidebar-nav-row={isRenamingSg ? undefined : '1'}
                    data-nav-key={`sg:${sg.id}`}
                    draggable={canDragSg}
                    onDragStart={(e) => {
                      if (!canDragSg) return
                      e.stopPropagation()
                      e.dataTransfer.effectAllowed = 'move'
                      setDragPayload({ kind: 'session-group', id: sg.id, projectId: project.id })
                    }}
                    onDragEnd={clearDragState}
                    onDragOver={(e) => {
                      if (
                        !isArchivedSg &&
                        dragPayload?.kind === 'session-group' &&
                        canAcceptDrop(dragPayload, {
                          targetKind: 'session-group',
                          targetId: sg.id,
                          projectId: project.id
                        })
                      ) {
                        e.preventDefault()
                        e.stopPropagation()
                        const pos = computePointerVerticalPosition(e)
                        updateDropIndicator({
                          targetKind: 'session-group',
                          targetId: sg.id,
                          position: pos
                        })
                      }
                    }}
                    onDragLeave={(e) => {
                      if (dragPayload?.kind === 'session-group') {
                        clearDropIfLeaving(e, 'session-group', sg.id)
                      }
                    }}
                    onDrop={(e) => {
                      if (
                        !isArchivedSg &&
                        dragPayload?.kind === 'session-group' &&
                        canAcceptDrop(dragPayload, {
                          targetKind: 'session-group',
                          targetId: sg.id,
                          projectId: project.id
                        })
                      ) {
                        e.preventDefault()
                        e.stopPropagation()
                        const pos = computePointerVerticalPosition(e)
                        void handleDropSessionGroup(project.id, sg.id, pos)
                      }
                    }}
                    onClick={() => {
                      if (isRenamingSg) return
                      toggleSessionGroupCollapse(sg)
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      openSessionGroupContextMenu(sg, e.clientX, e.clientY)
                    }}
                    onKeyDown={(e) =>
                      handleNavRowKeyDown(e, {
                        onActivate: () => toggleSessionGroupCollapse(sg),
                        onRename: () => startInlineEdit({ kind: 'session-group', id: sg.id }, sg.name),
                        onContextMenuAt: (x, y) => openSessionGroupContextMenu(sg, x, y),
                        isExpanded,
                        onExpand: () => toggleSessionGroupCollapse(sg),
                        onCollapse: () => toggleSessionGroupCollapse(sg),
                        parentNavKey: `proj:${project.id}`,
                        onDelete: caps.canDeleteResources
                          ? () => void handleConfirmDeleteSessionGroup(sg)
                          : undefined
                      })
                    }
                  >
                    {isExpanded ? (
                      <ChevronDown size={13} className="sidebar-chevron" />
                    ) : (
                      <ChevronRight size={13} className="sidebar-chevron" />
                    )}
                    {isRenamingSg ? (
                      renderInlineRenameInput('重命名对话分组')
                    ) : (
                      <span className="ellipsis sidebar-group-name">{sg.name}</span>
                    )}
                    {!isRenamingSg && isArchivedSg && (
                      <span
                        className="sidebar-group-archived-indicator"
                        title="已归档分组"
                        aria-label="已归档分组"
                      >
                        <Archive size={11} />
                      </span>
                    )}
                    {!isRenamingSg && !isArchivedSg && pinnedSessionGroupIdSet.has(sg.id) && (
                      <span
                        className="row-pin-indicator sidebar-group-pin-indicator"
                        title="已置顶对话分组"
                      >
                        <Pin size={10} fill="currentColor" />
                      </span>
                    )}
                    {!isRenamingSg && !isExpanded && renderCollapsedStatusBadges(groupStatusCounts)}
                    {!isRenamingSg && <span className="badge sidebar-count-badge">{groupSessions.length}</span>}
                    {!isRenamingSg && (
                      <div className="row-actions">
                        {isArchivedSg ? (
                          <button
                            type="button"
                            tabIndex={-1}
                            className="icon-btn icon-btn-sm"
                            aria-label="恢复归档分组"
                            title="恢复归档分组"
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleToggleArchiveSessionGroup(sg)
                            }}
                          >
                            <ArchiveRestore size={12} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            tabIndex={-1}
                            className="icon-btn icon-btn-sm"
                            aria-label="在此组新建会话"
                            title="在此组新建会话（一键开始，使用项目默认模型与模式）"
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleQuickCreateSession(project, sg.id)
                            }}
                          >
                            <Plus size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          tabIndex={-1}
                          className="icon-btn icon-btn-sm"
                          disabled={!caps.canDeleteResources}
                          aria-label="删除对话分组"
                          title={
                            caps.canDeleteResources
                              ? '删除分组（组内会话退回未分组，不删数据）'
                              : caps.deleteResourcesReason ?? '远端策略禁止删除'
                          }
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleConfirmDeleteSessionGroup(sg)
                          }}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                  {isExpanded && groupSessions.length > 0 && (
                    <div
                      className={`sidebar-session-group-children ${
                        isActiveSessionGroupBranch ? 'is-active-branch' : ''
                      }`}
                    >
                      {groupSessions.map(renderSessionRow)}
                    </div>
                  )}
                </div>
              )
            })}

            {/* Ungrouped sessions flat under project */}
            {ungroupedSessions.map(renderSessionRow)}

            {showUngroupSessionHint && (
              <div className="sidebar-drop-hint-strip">拖放到此处移回项目未分组</div>
            )}
          </div>
        )}
      </div>
    )
  }

  const ungroupedProjects = sortProjectsByOrder(projects.filter((p) => !p.groupId))
  const ungroupedDropCls = dropClassFor('ungrouped-projects', 'ungrouped')
  const showUngroupProjectHint =
    draggedProjectRecord !== null && draggedProjectRecord.groupId !== null

  return (
    <aside
      ref={sidebarRef}
      className="panel left-sidebar"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (
          (e.ctrlKey || e.metaKey) &&
          !e.altKey &&
          !e.shiftKey &&
          e.key.toLowerCase() === 'a'
        ) {
          const target = e.target as HTMLElement | null
          const tag = target?.tagName
          if (
            tag === 'INPUT' ||
            tag === 'TEXTAREA' ||
            tag === 'SELECT' ||
            target?.isContentEditable
          ) {
            return
          }
          const targetIds =
            orderedVisibleTreeSessionIds.length > 0
              ? orderedVisibleTreeSessionIds
              : visibleFilteredSessionIds
          if (targetIds.length === 0) return
          e.preventDefault()
          setBatchEntrySource(batchMode && batchEntrySource !== 'modifier' ? 'manual' : 'modifier')
          setBatchSelection(targetIds, true)
        }
      }}
    >
      {/* Sleek Search & Governance Top Strip (no duplication with TitleBar) */}
      <div className="sidebar-search-bar">
        <div className="sidebar-search-input-wrap">
          <Search size={13} className="sidebar-search-icon" />
          <input
            data-sidebar-search="1"
            className="sidebar-search-input"
            placeholder={
              settings?.shortcuts?.focusSidebarSearch === ''
                ? '搜索会话/引擎/模型…'
                : `搜索会话/引擎/模型… (${formatShortcutDisplay(
                    settings?.shortcuts?.focusSidebarSearch ??
                      DEFAULT_SHORTCUT_SETTINGS.focusSidebarSearch
                  )})`
            }
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                focusFirstTreeResultRow()
                return
              }
              if (e.key === 'Escape') {
                if (searchQuery) {
                  e.preventDefault()
                  setSearchQuery('')
                } else {
                  e.currentTarget.blur()
                }
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="icon-btn sidebar-search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => setSearchQuery('')}
            >
              <X size={12} />
            </button>
          )}
        </div>

        {(allTags.length > 0 || Boolean(activeTagFilter)) && (
          <button
            type="button"
            className={`icon-btn ${tagFilterOpen || Boolean(activeTagFilter) ? 'is-active' : ''}`}
            title={
              activeTagFilter
                ? `标签筛选中：#${activeTagFilter}（点击${tagFilterOpen ? '收起' : '展开'}标签栏）`
                : tagFilterOpen
                  ? '收起标签筛选'
                  : '按标签筛选会话'
            }
            aria-label="按标签筛选会话"
            aria-pressed={tagFilterOpen || Boolean(activeTagFilter)}
            onClick={() => setTagFilterOpen((v) => !v)}
          >
            <Tag size={14} />
          </button>
        )}

        {sessions.length > 0 && (
          <>
            <button
              type="button"
              className={`icon-btn ${batchMode ? 'is-active' : ''}`}
              title="批量整理会话（也可直接 Ctrl / Shift + 左键多选）"
              aria-label="批量整理会话"
              aria-pressed={batchMode}
              onClick={() => {
                if (batchMode) {
                  exitBatchMode()
                } else {
                  setBatchEntrySource('manual')
                  setBatchMode(true)
                }
              }}
            >
              <CheckSquare size={14} />
            </button>
            <button
              type="button"
              className={`icon-btn ${showArchived ? 'is-active' : ''}`}
              title={showArchived ? '隐藏已归档会话与分组' : '显示已归档会话与分组'}
              aria-label={showArchived ? '隐藏已归档会话与分组' : '显示已归档会话与分组'}
              aria-pressed={showArchived}
              onClick={() => setShowArchived(!showArchived)}
            >
              <Archive size={14} />
            </button>
          </>
        )}
        {projects.length > 0 && (
          <button
            type="button"
            className="icon-btn"
            title={
              caps.canModifyHostSettings
                ? '导入本机 CLI 历史会话（agy / codex）'
                : caps.hostSettingsReason ?? '远端只读模式不支持导入本机 CLI 历史'
            }
            aria-label="导入 CLI 历史"
            disabled={!caps.canModifyHostSettings}
            onClick={() => setCliHistoryImportOpen(true)}
          >
            <History size={14} />
          </button>
        )}
      </div>

      {/* Dismissible Workspace / Action Error Banner */}
      {bannerError && (
        <div className="sidebar-error-banner" role="alert">
          <AlertCircle size={13} className="sidebar-error-icon" />
          <span className="sidebar-error-text" title={bannerError}>
            {bannerError}
          </span>
          {visibleWorkspaceError && !localError && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="重新加载工作区"
              aria-label="重新加载工作区"
              onClick={() => {
                setDismissedWorkspaceError(null)
                void refreshWorkspace().catch((err) => reportActionError('刷新工作区失败', err))
              }}
            >
              <RefreshCw size={11} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="关闭提示"
            aria-label="关闭错误提示"
            onClick={() => {
              if (localError) {
                setLocalError(null)
              } else if (workspaceError) {
                setDismissedWorkspaceError(workspaceError)
              }
            }}
          >
            <X size={11} />
          </button>
        </div>
      )}

      {/* On-demand Tag Filter Pills */}
      {tagStripMode !== 'hidden' && (
        <div className="sidebar-tag-strip">
          {tagStripMode === 'full' && (
            <div className={`sidebar-tag-pills ${tagsExpanded ? 'is-expanded' : ''}`}>
              <button
                type="button"
                className={`tag-pill ${!activeTagFilter ? 'active' : ''}`}
                onClick={() => setActiveTagFilter(null)}
              >
                全部
              </button>
              {tagStrip.visibleTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={`tag-pill ${activeTagFilter === tag ? 'active' : ''}`}
                  title={formatSessionTagTooltip(tag)}
                  onClick={() => setActiveTagFilter(activeTagFilter === tag ? null : tag)}
                >
                  #{tag}
                </button>
              ))}
              {activeTagFilter && !allTags.includes(activeTagFilter) && (
                <button
                  type="button"
                  className="tag-pill active"
                  title="当前标签不在可见会话中，点击清除"
                  onClick={() => setActiveTagFilter(null)}
                >
                  #{activeTagFilter} ×
                </button>
              )}
              {tagStrip.hiddenCount > 0 && (
                <button
                  type="button"
                  className="tag-pill sidebar-tag-more"
                  onClick={() => setTagsExpanded(true)}
                >
                  +{tagStrip.hiddenCount}
                </button>
              )}
              {tagsExpanded && allTags.length > DEFAULT_COLLAPSED_TAG_LIMIT && (
                <button
                  type="button"
                  className="tag-pill sidebar-tag-more"
                  onClick={() => setTagsExpanded(false)}
                >
                  收起
                </button>
              )}
            </div>
          )}

          {tagStripMode === 'active-chip' && activeTagFilter && (
            <div className="sidebar-active-tag-bar">
              <button
                type="button"
                className="tag-pill active"
                title={`${formatSessionTagTooltip(activeTagFilter)}（点击展开全部标签）`}
                onClick={() => setTagFilterOpen(true)}
              >
                #{activeTagFilter}
              </button>
              <button
                type="button"
                className="tag-pill sidebar-tag-more"
                title="清除标签筛选"
                aria-label="清除标签筛选"
                onClick={() => setActiveTagFilter(null)}
              >
                清除
              </button>
            </div>
          )}
        </div>
      )}

      {/* Workspace Projects Header (hover-reveal add project actions) */}
      <div className={`section-title sidebar-tree-header ${addMenuOpen ? 'is-menu-open' : ''}`}>
        <span className="sidebar-tree-label">
          <Layers size={11} />
          工作区项目
        </span>
        <span className="sidebar-tree-header-right">
          <span className="sidebar-tree-header-badges">
            {filterVisibility.filterActive && (
              <span
                className="badge sidebar-filter-ratio-badge"
                title={`当前筛选命中 ${filteredSessions.length} / ${totalScopedSessionsCount} 个会话`}
              >
                {filteredSessions.length}/{totalScopedSessionsCount}
              </span>
            )}
            <span className="badge sidebar-count-badge">{projects.length}</span>
          </span>
          <span className="sidebar-tree-header-actions">
            <div className="sidebar-split-add" ref={addMenuRef}>
              <button
                type="button"
                className="sidebar-add-project-btn"
                disabled={!caps.canManageHostProjects}
                title={caps.canManageHostProjects ? '选择本地文件夹添加项目' : caps.hostProjectsReason ?? undefined}
                onClick={() => {
                  setAddMenuOpen(false)
                  void addProjectViaDialog().catch((err) => reportActionError('选择项目目录失败', err))
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setAddMenuOpen((v) => !v)
                }}
              >
                <Plus size={12} />
                添加项目
              </button>
              <button
                type="button"
                className={`sidebar-add-caret-btn ${addMenuOpen ? 'is-open' : ''}`}
                aria-label="更多添加项目选项"
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                title="手动输入路径或更多操作"
                onClick={() => setAddMenuOpen((v) => !v)}
              >
                <ChevronDown size={11} />
              </button>

              {addMenuOpen && (
                <div className="sidebar-add-popover" role="menu" aria-label="添加项目菜单">
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!caps.canManageHostProjects}
                    onClick={() => {
                      setAddMenuOpen(false)
                      void addProjectViaDialog().catch((err) =>
                        reportActionError('选择项目目录失败', err)
                      )
                    }}
                  >
                    <FolderOpen size={13} />
                    <span>打开本地文件夹…</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!caps.canManageHostProjects}
                    onClick={() => {
                      setAddMenuOpen(false)
                      setShowManualPath(true)
                      setShowGroupInput(false)
                    }}
                  >
                    <CornerDownRight size={13} />
                    <span>手动输入路径…</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAddMenuOpen(false)
                      setShowGroupInput(true)
                      setShowManualPath(false)
                    }}
                  >
                    <FolderPlus size={13} />
                    <span>新建项目分组</span>
                  </button>
                  {caps.canModifyHostSettings && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAddMenuOpen(false)
                        setCliHistoryImportOpen(true)
                      }}
                    >
                      <History size={13} />
                      <span>导入本机 CLI 历史…</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {projects.length >= 2 && (
              <button
                type="button"
                className="icon-btn icon-btn-sm sidebar-header-group-btn"
                title="新建项目分组（单层）"
                aria-label="新建项目分组"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setAddMenuOpen(false)
                  setShowGroupInput(!showGroupInput)
                  setShowManualPath(false)
                }}
              >
                <FolderPlus size={12} />
              </button>
            )}
          </span>
        </span>
      </div>

      {(showGroupInput || showManualPath) && (
        <div className="sidebar-inline-form-wrap">
          {showGroupInput && (
            <div className="sidebar-footer-form">
              <input
                placeholder="新建项目分组名（单层）"
                value={newProjectGroupName}
                autoFocus
                onChange={(e) => setNewProjectGroupName(e.target.value)}
                onBlur={(e) => {
                  if (!e.currentTarget.value.trim()) {
                    setShowGroupInput(false)
                    setNewProjectGroupName('')
                  }
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter' && newProjectGroupName.trim()) {
                    e.preventDefault()
                    void handleSubmitNewProjectGroup()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setShowGroupInput(false)
                  }
                }}
              />
              <button
                type="button"
                className="primary"
                disabled={submittingForm || !newProjectGroupName.trim()}
                onClick={() => void handleSubmitNewProjectGroup()}
              >
                添加
              </button>
            </div>
          )}
          {showManualPath && (
            <div className="sidebar-footer-form">
              <input
                placeholder="输入本地目录路径..."
                value={manualPathInput}
                autoFocus
                onChange={(e) => setManualPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter' && manualPathInput.trim()) {
                    e.preventDefault()
                    void handleSubmitManualPath()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setShowManualPath(false)
                  }
                }}
              />
              <button
                type="button"
                className="primary"
                disabled={submittingForm || !manualPathInput.trim()}
                onClick={() => void handleSubmitManualPath()}
              >
                确定
              </button>
            </div>
          )}
        </div>
      )}

      {/* Fixed Custom Order Project Tree (Single-Layer Project Groups) */}
      <div
        className="scroll-area sidebar-tree-scroll"
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget) return
          e.preventDefault()
          openMenu({
            x: e.clientX,
            y: e.clientY,
            title: '工作区操作',
            items: [
              {
                id: 'sidebar-blank-add-project',
                label: '打开项目目录…',
                disabled: !caps.canManageHostProjects,
                onSelect: () =>
                  void addProjectViaDialog().catch((err) =>
                    reportActionError('选择项目目录失败', err)
                  )
              },
              {
                id: 'sidebar-blank-manual-path',
                label: '手动输入路径…',
                disabled: !caps.canManageHostProjects,
                onSelect: () => {
                  setShowManualPath(true)
                  setShowGroupInput(false)
                }
              },
              {
                id: 'sidebar-blank-new-group',
                label: '新建项目分组',
                dividerBefore: true,
                onSelect: () => {
                  setShowGroupInput(true)
                  setShowManualPath(false)
                }
              }
            ]
          })
        }}
      >

        {loading && projects.length === 0 ? (
          <div className="sidebar-empty-card">
            <RefreshCw size={16} className="spin" />
            <div className="sidebar-empty-title">正在加载工作区…</div>
          </div>
        ) : projects.length === 0 && !loading && bannerError ? (
          <div className="sidebar-empty-card sidebar-error-empty-card" role="alert">
            <AlertCircle size={20} className="sidebar-error-empty-icon" />
            <div className="sidebar-empty-title">加载工作区失败</div>
            <div className="sidebar-empty-desc">{bannerError}</div>
            <div className="sidebar-empty-actions">
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setLocalError(null)
                  setDismissedWorkspaceError(null)
                  void refreshWorkspace().catch((err) => reportActionError('重试加载工作区失败', err))
                }}
              >
                <RefreshCw size={13} />
                重试加载
              </button>
            </div>
          </div>
        ) : projects.length === 0 ? (
          <div className="sidebar-empty-whisper">暂无工作区项目</div>
        ) : filterVisibility.filterActive &&
          !filterVisibility.hasAnyMatch &&
          visibleSnoozedSessions.length === 0 ? (
          <div className="sidebar-empty-card">
            <Search size={18} className="sidebar-empty-icon" />
            <div className="sidebar-empty-title">没有匹配的会话或项目</div>
            <div className="sidebar-empty-desc">
              {searchQuery.trim() ? `关键词「${searchQuery.trim()}」` : ''}
              {searchQuery.trim() && activeTagFilter ? ' · ' : ''}
              {activeTagFilter ? `标签 #${activeTagFilter}` : ''}
              未命中任何结果。
            </div>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setSearchQuery('')
                setActiveTagFilter(null)
              }}
            >
              <RotateCcw size={12} />
              重置筛选
            </button>
          </div>
        ) : (
          <>
            {sortedProjectGroups.map((pg) => {
              if (
                filterVisibility.filterActive &&
                !filterVisibility.visibleProjectGroupIds.has(pg.id)
              ) {
                return null
              }
              const members = sortProjectsByOrder(projects.filter((p) => p.groupId === pg.id))
              const memberProjectIds = new Set(members.map((p) => p.id))
              const pgStatusCounts = summarizeBoardStatusCounts(
                filteredSessions.filter((s) => memberProjectIds.has(s.projectId))
              )
              const visibleMemberCount = filterVisibility.filterActive
                ? members.filter((p) => filterVisibility.visibleProjectIds.has(p.id)).length
                : members.length
              const isExpanded =
                filterVisibility.effectiveProjectGroupExpanded.get(pg.id) ?? !pg.collapsed
              const isRenamingPg = inlineEdit?.kind === 'project-group' && inlineEdit.id === pg.id
              const canDragPg = !isRenamingPg && !batchMode
              const pgDropCls = dropClassFor('project-group', pg.id)
              const isActiveProjectGroupBranch = activeSidebarPath.activeProjectGroupIds.has(pg.id)

              return (
                <div
                  key={pg.id}
                  className={`sidebar-project-group-block ${
                    isActiveProjectGroupBranch ? 'is-active-branch' : ''
                  } ${pgDropCls === 'drop-into' ? 'drop-into' : ''}`}
                  onDragOver={(e) => {
                    if (
                      dragPayload?.kind === 'project' &&
                      canAcceptDrop(dragPayload, {
                        targetKind: 'project-group',
                        targetId: pg.id
                      })
                    ) {
                      e.preventDefault()
                      e.stopPropagation()
                      updateDropIndicator({
                        targetKind: 'project-group',
                        targetId: pg.id,
                        position: 'into'
                      })
                    }
                  }}
                  onDragLeave={(e) => clearDropIfLeaving(e, 'project-group', pg.id)}
                  onDrop={(e) => {
                    if (
                      dragPayload?.kind === 'project' &&
                      canAcceptDrop(dragPayload, {
                        targetKind: 'project-group',
                        targetId: pg.id
                      })
                    ) {
                      e.preventDefault()
                      e.stopPropagation()
                      void handleDropProject(pg.id)
                    }
                  }}
                >
                  <div
                    className={`tree-row sidebar-project-group-row ${
                      pgDropCls === 'drop-before' || pgDropCls === 'drop-after' ? pgDropCls : ''
                    }`}
                    tabIndex={isRenamingPg ? -1 : 0}
                    data-sidebar-nav-row={isRenamingPg ? undefined : '1'}
                    data-nav-key={`pg:${pg.id}`}
                    draggable={canDragPg}
                    onDragStart={(e) => {
                      if (!canDragPg) return
                      e.stopPropagation()
                      e.dataTransfer.effectAllowed = 'move'
                      setDragPayload({ kind: 'project-group', id: pg.id })
                    }}
                    onDragEnd={clearDragState}
                    onDragOver={(e) => {
                      if (
                        dragPayload?.kind === 'project-group' &&
                        canAcceptDrop(dragPayload, {
                          targetKind: 'project-group',
                          targetId: pg.id
                        })
                      ) {
                        e.preventDefault()
                        e.stopPropagation()
                        const pos = computePointerVerticalPosition(e)
                        updateDropIndicator({
                          targetKind: 'project-group',
                          targetId: pg.id,
                          position: pos
                        })
                      }
                    }}
                    onDragLeave={(e) => {
                      if (dragPayload?.kind === 'project-group') {
                        clearDropIfLeaving(e, 'project-group', pg.id)
                      }
                    }}
                    onDrop={(e) => {
                      if (
                        dragPayload?.kind === 'project-group' &&
                        canAcceptDrop(dragPayload, {
                          targetKind: 'project-group',
                          targetId: pg.id
                        })
                      ) {
                        e.preventDefault()
                        e.stopPropagation()
                        const pos = computePointerVerticalPosition(e)
                        void handleDropProjectGroup(pg.id, pos)
                      }
                    }}
                    onClick={() => {
                      if (isRenamingPg) return
                      toggleProjectGroupCollapse(pg)
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      openProjectGroupContextMenu(pg, e.clientX, e.clientY)
                    }}
                    onKeyDown={(e) =>
                      handleNavRowKeyDown(e, {
                        onActivate: () => toggleProjectGroupCollapse(pg),
                        onRename: () =>
                          startInlineEdit({ kind: 'project-group', id: pg.id }, pg.name),
                        onContextMenuAt: (x, y) => openProjectGroupContextMenu(pg, x, y),
                        isExpanded,
                        onExpand: () => toggleProjectGroupCollapse(pg),
                        onCollapse: () => toggleProjectGroupCollapse(pg),
                        onDelete: caps.canDeleteResources
                          ? () => void handleConfirmDeleteProjectGroup(pg)
                          : undefined
                      })
                    }
                  >
                    {isExpanded ? (
                      <ChevronDown size={13} className="sidebar-chevron" />
                    ) : (
                      <ChevronRight size={13} className="sidebar-chevron" />
                    )}
                    <span
                      className="sidebar-group-color-dot"
                      style={{ background: pg.color }}
                    />
                    {isRenamingPg ? (
                      renderInlineRenameInput('重命名项目分组')
                    ) : (
                      <span className="ellipsis sidebar-project-group-name">{pg.name}</span>
                    )}
                    {!isRenamingPg && pinnedProjectGroupIdSet.has(pg.id) && (
                      <span
                        className="row-pin-indicator sidebar-group-pin-indicator"
                        title="已置顶项目分组"
                      >
                        <Pin size={10} fill="currentColor" />
                      </span>
                    )}
                    {!isRenamingPg && !isExpanded && renderCollapsedStatusBadges(pgStatusCounts)}
                    {!isRenamingPg && (
                      <span className="badge sidebar-count-badge">{visibleMemberCount}</span>
                    )}
                    {!isRenamingPg && (
                      <div className="row-actions">
                        <button
                          type="button"
                          tabIndex={-1}
                          className="icon-btn icon-btn-sm"
                          disabled={!caps.canDeleteResources}
                          aria-label="删除项目分组"
                          title={
                            caps.canDeleteResources
                              ? '删除项目分组（成员回退未分组，不删项目）'
                              : caps.deleteResourcesReason ?? '远端策略禁止删除'
                          }
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleConfirmDeleteProjectGroup(pg)
                          }}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                  {isExpanded && visibleMemberCount > 0 && (
                    <div
                      className={`sidebar-project-group-children ${
                        isActiveProjectGroupBranch ? 'is-active-branch' : ''
                      }`}
                    >
                      {members.map(renderProjectNode)}
                    </div>
                  )}
                </div>
              )
            })}

            {/* Ungrouped projects drop zone */}
            <div
              className={`sidebar-ungrouped-zone ${ungroupedDropCls} ${
                showUngroupProjectHint ? 'is-drag-target-hint' : ''
              }`}
              onDragOver={(e) => {
                if (
                  !canAcceptDrop(dragPayload, {
                    targetKind: 'ungrouped-projects',
                    targetId: 'ungrouped'
                  })
                ) {
                  return
                }
                e.preventDefault()
                e.stopPropagation()
                updateDropIndicator({
                  targetKind: 'ungrouped-projects',
                  targetId: 'ungrouped',
                  position: 'into'
                })
              }}
              onDragLeave={(e) => clearDropIfLeaving(e, 'ungrouped-projects', 'ungrouped')}
              onDrop={(e) => {
                if (
                  !canAcceptDrop(dragPayload, {
                    targetKind: 'ungrouped-projects',
                    targetId: 'ungrouped'
                  })
                ) {
                  return
                }
                e.preventDefault()
                e.stopPropagation()
                void handleDropProject(null)
              }}
            >
              {ungroupedProjects.map(renderProjectNode)}
              {showUngroupProjectHint && (
                <div className="sidebar-drop-hint-strip">拖放到此处移回「未分组」</div>
              )}
            </div>

            {/* Bottom Collapsible Snoozed Sessions Section */}
            {visibleSnoozedSessions.length > 0 && (
              <div
                className={`sidebar-snoozed-section ${
                  snoozedCollapsed && !filterVisibility.filterActive ? 'is-collapsed' : ''
                }`}
                data-testid="sidebar-snoozed-section"
              >
                <button
                  type="button"
                  className="sidebar-snoozed-header"
                  aria-expanded={!snoozedCollapsed || filterVisibility.filterActive}
                  onClick={toggleSnoozedCollapsed}
                >
                  <span className="sidebar-snoozed-title">
                    {snoozedCollapsed && !filterVisibility.filterActive ? (
                      <ChevronRight size={12} />
                    ) : (
                      <ChevronDown size={12} />
                    )}
                    <Clock size={11} />
                    <span className="ellipsis">已暂缓</span>
                  </span>
                  <span className="badge sidebar-count-badge">{visibleSnoozedSessions.length}</span>
                </button>
                {(!snoozedCollapsed || filterVisibility.filterActive) && (
                  <div className="sidebar-snoozed-list">
                    {visibleSnoozedSessions.map((s) => {
                      const proj = projectById.get(s.projectId)
                      const statusVisual = resolveSessionStatusVisual(s)
                      const remainingLabel = s.snoozedUntil
                        ? formatSnoozeRemaining(s.snoozedUntil, snoozeNow)
                        : '暂缓中'
                      return (
                        <div
                          key={s.id}
                          className={`board-item sidebar-snoozed-item ${
                            s.id === activeSessionId ? 'active' : ''
                          }`}
                          tabIndex={0}
                          data-sidebar-nav-row="1"
                          data-nav-key={`sess:snoozed:${s.id}`}
                          onClick={() => {
                            void selectSession(s.id).catch((err) =>
                              reportActionError('切换会话失败', err)
                            )
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            openSessionContextMenu(s, 'tree', e.clientX, e.clientY)
                          }}
                          onKeyDown={(e) =>
                            handleNavRowKeyDown(e, {
                              onActivate: () => {
                                void selectSession(s.id).catch((err) =>
                                  reportActionError('切换会话失败', err)
                                )
                              },
                              onContextMenuAt: (x, y) => openSessionContextMenu(s, 'tree', x, y)
                            })
                          }
                        >
                          {renderStatusIndicator(statusVisual.dotClass, statusVisual.label)}
                          <span className="board-proj-pill" title={proj?.rootPath}>
                            {proj?.name ?? '项目'}
                          </span>
                          <span
                            className="ellipsis board-session-title"
                            title={`${s.title} · 暂缓至 ${remainingLabel}`}
                          >
                            {s.title}
                          </span>
                          <span
                            className="sidebar-snoozed-remaining"
                            title={`将于 ${remainingLabel}自动唤醒（新事件亦会立即唤醒）`}
                          >
                            {remainingLabel}
                          </span>
                          <div className="row-actions">
                            <button
                              type="button"
                              tabIndex={-1}
                              className="icon-btn icon-btn-sm"
                              title="立即唤醒（取消暂缓）"
                              aria-label="立即唤醒会话"
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleWakeSession(s)
                              }}
                            >
                              <Bell size={12} />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Auto-popped Bottom Multi-Select Action Menu (compact toolbar + on-demand drawer) */}
      {batchMode && (
        <div
          ref={batchDockRef}
          className="sidebar-batch-dock"
          role="region"
          aria-label="多选会话批量操作菜单"
        >
          <div className="sidebar-batch-panel">
            <div className="sidebar-batch-header">
              <div className="sidebar-batch-status">
                <span className="sidebar-batch-count" aria-live="polite">
                  <strong className="sidebar-batch-badge">{visibleSelectedIds.length}</strong>
                  <span>已选</span>
                </span>
                {hiddenSelectedIds.length > 0 && (
                  <button
                    type="button"
                    className="sidebar-batch-hidden-pill"
                    title={`另有 ${hiddenSelectedIds.length} 个已选项被当前筛选隐藏（操作仅作用于可见项）；点击剔除隐藏项`}
                    onClick={() => setSelectedSessionIds(visibleSelectedIds)}
                  >
                    +{hiddenSelectedIds.length} 隐藏
                  </button>
                )}
              </div>
              <div className="sidebar-batch-header-actions">
                <button
                  type="button"
                  className="ghost sidebar-batch-done"
                  disabled={visibleFilteredSessionIds.length === 0}
                  title={allVisibleSelected ? '取消全选可见会话' : '全选可见会话'}
                  onClick={() =>
                    setSelectedSessionIds(
                      toggleSelectAllVisibleSessions(selectedSessionIds, visibleFilteredSessionIds)
                    )
                  }
                >
                  {allVisibleSelected ? '取消全选' : '全选'}
                </button>
                {selectedSessionIds.length > 0 && (
                  <button
                    type="button"
                    className="ghost sidebar-batch-done"
                    onClick={() => {
                      if (batchEntrySource === 'modifier') {
                        exitBatchMode()
                      } else {
                        clearSessionSelection()
                      }
                    }}
                  >
                    清空
                  </button>
                )}
                <span className="sidebar-batch-vsep" aria-hidden="true" />
                <button
                  type="button"
                  className="ghost sidebar-batch-close"
                  title="完成并退出多选 (Esc)"
                  aria-label="完成并退出多选"
                  onClick={() => exitBatchMode()}
                >
                  <X size={13} strokeWidth={1.9} />
                </button>
              </div>
            </div>

            <div className="sidebar-batch-toolbar" role="toolbar" aria-label="批量会话快捷操作">
              {/* Context-aware Pin / Unpin (with split popover on mixed selection) */}
              <div className="sidebar-batch-split-wrap">
                <div className="sidebar-batch-split">
                  <button
                    type="button"
                    className={`sidebar-batch-tool ${batchSelectionSummary.pinState === 'all' ? 'is-state-on' : ''}`}
                    disabled={visibleSelectedIds.length === 0}
                    title={
                      batchSelectionSummary.pinState === 'all'
                        ? '批量取消置顶'
                        : batchSelectionSummary.pinState === 'mixed'
                          ? `批量置顶（当前 ${batchSelectionSummary.pinnedCount}/${batchSelectionSummary.total} 已置顶）`
                          : '批量置顶'
                    }
                    onClick={() =>
                      void handleBatchToggleAction(
                        batchSelectionSummary.pinState === 'all' ? 'unpin' : 'pin'
                      )
                    }
                  >
                    {batchSelectionSummary.pinState === 'all' ? (
                      <PinOff size={13} strokeWidth={1.8} />
                    ) : (
                      <Pin size={13} strokeWidth={1.8} />
                    )}
                    <span className="sidebar-batch-tool-label">
                      {batchSelectionSummary.pinState === 'all' ? '取置' : '置顶'}
                    </span>
                  </button>
                  {batchSelectionSummary.pinState === 'mixed' && (
                    <button
                      type="button"
                      className={`sidebar-batch-split-caret ${batchSplitMenu === 'pin' ? 'is-open' : ''}`}
                      disabled={visibleSelectedIds.length === 0}
                      aria-label="更多置顶操作"
                      aria-expanded={batchSplitMenu === 'pin'}
                      title="更多置顶操作"
                      onClick={() =>
                        setBatchSplitMenu((prev) => (prev === 'pin' ? null : 'pin'))
                      }
                    >
                      <ChevronDown size={11} strokeWidth={2} />
                    </button>
                  )}
                </div>
                {batchSplitMenu === 'pin' && batchSelectionSummary.pinState === 'mixed' && (
                  <div className="sidebar-batch-popover" role="menu" aria-label="批量置顶选项">
                    <button
                      type="button"
                      role="menuitem"
                      className="sidebar-batch-popover-item"
                      onClick={() => void handleBatchToggleAction('pin')}
                    >
                      <Pin size={12.5} strokeWidth={1.8} />
                      <span>全部置顶</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="sidebar-batch-popover-item"
                      onClick={() => void handleBatchToggleAction('unpin')}
                    >
                      <PinOff size={12.5} strokeWidth={1.8} />
                      <span>全部取消置顶</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Context-aware Archive / Restore (with split popover on mixed selection) */}
              <div className="sidebar-batch-split-wrap">
                <div className="sidebar-batch-split">
                  <button
                    type="button"
                    className={`sidebar-batch-tool ${batchSelectionSummary.archiveState === 'all' ? 'is-state-on' : ''}`}
                    disabled={visibleSelectedIds.length === 0}
                    title={
                      batchSelectionSummary.archiveState === 'all'
                        ? '批量恢复归档'
                        : batchSelectionSummary.archiveState === 'mixed'
                          ? `批量归档（当前 ${batchSelectionSummary.archivedCount}/${batchSelectionSummary.total} 已归档）`
                          : '批量归档'
                    }
                    onClick={() =>
                      void handleBatchToggleAction(
                        batchSelectionSummary.archiveState === 'all' ? 'unarchive' : 'archive'
                      )
                    }
                  >
                    {batchSelectionSummary.archiveState === 'all' ? (
                      <ArchiveRestore size={13} strokeWidth={1.8} />
                    ) : (
                      <Archive size={13} strokeWidth={1.8} />
                    )}
                    <span className="sidebar-batch-tool-label">
                      {batchSelectionSummary.archiveState === 'all' ? '恢复' : '归档'}
                    </span>
                  </button>
                  {batchSelectionSummary.archiveState === 'mixed' && (
                    <button
                      type="button"
                      className={`sidebar-batch-split-caret ${batchSplitMenu === 'archive' ? 'is-open' : ''}`}
                      disabled={visibleSelectedIds.length === 0}
                      aria-label="更多归档操作"
                      aria-expanded={batchSplitMenu === 'archive'}
                      title="更多归档操作"
                      onClick={() =>
                        setBatchSplitMenu((prev) => (prev === 'archive' ? null : 'archive'))
                      }
                    >
                      <ChevronDown size={11} strokeWidth={2} />
                    </button>
                  )}
                </div>
                {batchSplitMenu === 'archive' && batchSelectionSummary.archiveState === 'mixed' && (
                  <div className="sidebar-batch-popover" role="menu" aria-label="批量归档选项">
                    <button
                      type="button"
                      role="menuitem"
                      className="sidebar-batch-popover-item"
                      onClick={() => void handleBatchToggleAction('archive')}
                    >
                      <Archive size={12.5} strokeWidth={1.8} />
                      <span>全部归档</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="sidebar-batch-popover-item"
                      onClick={() => void handleBatchToggleAction('unarchive')}
                    >
                      <ArchiveRestore size={12.5} strokeWidth={1.8} />
                      <span>全部恢复归档</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Drawer toggle: Tags */}
              <button
                type="button"
                className={`sidebar-batch-tool ${activeBatchDrawer === 'tags' ? 'is-active' : ''}`}
                disabled={visibleSelectedIds.length === 0}
                aria-expanded={activeBatchDrawer === 'tags'}
                title="批量打标 / 移除标签"
                onClick={() => {
                  setBatchSplitMenu(null)
                  setActiveBatchDrawer((prev) => (prev === 'tags' ? null : 'tags'))
                }}
              >
                <Tag size={13} strokeWidth={1.8} />
                <span className="sidebar-batch-tool-label">标签</span>
                {batchParsedTags.length > 0 && (
                  <span className="sidebar-batch-tool-dot" aria-hidden="true" />
                )}
              </button>

              {/* Drawer toggle: Move Group */}
              <button
                type="button"
                className={`sidebar-batch-tool ${activeBatchDrawer === 'move' ? 'is-active' : ''}`}
                disabled={visibleSelectedIds.length === 0}
                aria-expanded={activeBatchDrawer === 'move'}
                title="批量移动到对话分组"
                onClick={() => {
                  setBatchSplitMenu(null)
                  setActiveBatchDrawer((prev) => (prev === 'move' ? null : 'move'))
                }}
              >
                <FolderInput size={13} strokeWidth={1.8} />
                <span className="sidebar-batch-tool-label">分组</span>
              </button>

              {/* Physically isolated destructive action */}
              <div className="sidebar-batch-danger-slot">
                <span className="sidebar-batch-vsep" aria-hidden="true" />
                <button
                  type="button"
                  className="sidebar-batch-tool is-danger"
                  disabled={visibleSelectedIds.length === 0 || !caps.canDeleteResources}
                  aria-label="批量删除选中会话"
                  title={
                    caps.canDeleteResources
                      ? `批量删除 ${visibleSelectedIds.length} 个会话`
                      : caps.deleteResourcesReason ?? '当前模式不支持删除'
                  }
                  onClick={() => {
                    setBatchSplitMenu(null)
                    void handleConfirmBatchDelete()
                  }}
                >
                  <Trash2 size={13.5} strokeWidth={1.8} />
                </button>
              </div>
            </div>

            {/* On-demand Drawer A: Batch Tagging */}
            {activeBatchDrawer === 'tags' && (
              <div className="sidebar-batch-drawer" role="region" aria-label="批量标签操作">
                <div className="sidebar-batch-tag-composer">
                  <input
                    ref={batchTagInputRef}
                    placeholder="输入标签（逗号/空格分隔），回车打标…"
                    value={batchTagInput}
                    onChange={(e) => setBatchTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (
                        e.key === 'Enter' &&
                        visibleSelectedIds.length > 0 &&
                        batchParsedTags.length > 0
                      ) {
                        e.preventDefault()
                        void handleBatchTagsSubmit('add-tag')
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        if (batchTagInput) {
                          setBatchTagInput('')
                        } else {
                          setActiveBatchDrawer(null)
                        }
                      }
                    }}
                  />
                  <div className="sidebar-batch-tag-submit-group">
                    <button
                      type="button"
                      className="sidebar-batch-tag-submit is-add"
                      title="为已选会话添加标签 (Enter)"
                      aria-label="添加标签"
                      disabled={visibleSelectedIds.length === 0 || batchParsedTags.length === 0}
                      onClick={() => void handleBatchTagsSubmit('add-tag')}
                    >
                      <Plus size={12.5} strokeWidth={2.2} />
                      <span>打标</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-batch-tag-submit is-remove"
                      title="从已选会话移除标签"
                      aria-label="移除标签"
                      disabled={visibleSelectedIds.length === 0 || batchParsedTags.length === 0}
                      onClick={() => void handleBatchTagsSubmit('remove-tag')}
                    >
                      <Minus size={12.5} strokeWidth={2.2} />
                      <span>移除</span>
                    </button>
                  </div>
                </div>
                <div className="sidebar-batch-tag-chips" aria-label="推荐预设标签">
                  {RECOMMENDED_SESSION_TAGS.map((preset) => {
                    const active = batchParsedTags.includes(preset.id)
                    const isCommon = batchCommonTagSet.has(preset.id)
                    const isPartial = !isCommon && batchPartialTagSet.has(preset.id)
                    const baseTooltip = formatSessionTagTooltip(preset.id)
                    const stateSuffix = isCommon
                      ? '（已选会话均包含）'
                      : isPartial
                        ? '（部分已选会话包含）'
                        : ''
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`sidebar-batch-chip ${active ? 'is-selected' : ''} ${isCommon ? 'is-common' : isPartial ? 'is-partial' : ''}`}
                        title={`${baseTooltip}${stateSuffix}`}
                        onClick={() => {
                          const next = active
                            ? batchParsedTags.filter((t) => t !== preset.id)
                            : [...batchParsedTags, preset.id]
                          setBatchTagInput(next.join(', '))
                        }}
                      >
                        {(isCommon || isPartial) && (
                          <span className="sidebar-batch-chip-dot" aria-hidden="true" />
                        )}
                        <span>#{preset.id}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* On-demand Drawer B: One-Click Move Group */}
            {activeBatchDrawer === 'move' && (
              <div className="sidebar-batch-drawer" role="region" aria-label="批量移动对话分组">
                <div className="sidebar-batch-drawer-title">
                  <span>移动 {visibleSelectedIds.length} 个会话至</span>
                </div>
                {batchMoveTargets.hint ? (
                  <div className="sidebar-batch-hint">{batchMoveTargets.hint}</div>
                ) : (
                  <div className="sidebar-batch-group-list" role="listbox" aria-label="目标对话分组">
                    <button
                      type="button"
                      role="option"
                      aria-selected={batchSelectionSummary.commonGroupId === null}
                      className={`sidebar-batch-group-item ${batchSelectionSummary.commonGroupId === null ? 'is-current' : ''}`}
                      disabled={
                        visibleSelectedIds.length === 0 ||
                        batchSelectionSummary.commonGroupId === null
                      }
                      onClick={() => void handleBatchMoveToGroup(null, '未分组')}
                    >
                      <Folder size={12.5} strokeWidth={1.75} className="sidebar-batch-group-icon" />
                      <span className="ellipsis">未分组</span>
                      {batchSelectionSummary.commonGroupId === null && (
                        <span className="sidebar-batch-group-current">
                          <Check size={11.5} strokeWidth={2.2} />
                          当前
                        </span>
                      )}
                    </button>
                    {batchMoveTargets.groups.map((g) => {
                      const isCurrent = batchSelectionSummary.commonGroupId === g.id
                      return (
                        <button
                          key={g.id}
                          type="button"
                          role="option"
                          aria-selected={isCurrent}
                          className={`sidebar-batch-group-item ${isCurrent ? 'is-current' : ''}`}
                          disabled={visibleSelectedIds.length === 0 || isCurrent}
                          onClick={() => void handleBatchMoveToGroup(g.id, g.name)}
                        >
                          <FolderOpen
                            size={12.5}
                            strokeWidth={1.75}
                            className="sidebar-batch-group-icon"
                          />
                          <span className="ellipsis">{g.name}</span>
                          {isCurrent && (
                            <span className="sidebar-batch-group-current">
                              <Check size={11.5} strokeWidth={2.2} />
                              当前
                            </span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Bottom-Docked Cross-Project Active / Pinned Board (placed below batch dock & above footer to prevent top layout shift) */}
      {(crossProjectBoard.length > 0 || (projects.length > 0 && sessions.length > 0)) && (() => {
        const isBoardEmpty = crossProjectBoard.length === 0
        const isBoardCompact = boardCollapsed || isBoardEmpty
        return (
          <div
            className={`sidebar-board ${isBoardCompact ? 'is-collapsed' : ''} ${
              isBoardEmpty ? 'is-empty' : ''
            }`}
          >
            <button
              type="button"
              className="sidebar-board-header"
              aria-expanded={!isBoardCompact}
              disabled={isBoardEmpty}
              title={
                isBoardEmpty
                  ? '暂无运行中 / 待审批 / Pin 会话'
                  : boardCollapsed
                    ? '展开活跃 / PIN 看板'
                    : '折叠活跃 / PIN 看板'
              }
              onClick={toggleBoardCollapsed}
            >
              <span className="sidebar-board-title">
                {isBoardCompact ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                <Pin size={11} />
                <span className="ellipsis">活跃 / PIN 看板</span>
              </span>
              <span className="sidebar-board-badges">
                {boardCounts.waitingApproval > 0 && (
                  <span className="sidebar-alert-pill is-warn" title="等待审批的会话数">
                    {boardCounts.waitingApproval} 审批
                  </span>
                )}
                {boardCounts.error > 0 && (
                  <span className="sidebar-alert-pill is-danger" title="运行报错的会话数">
                    {boardCounts.error} 报错
                  </span>
                )}
                {boardCollapsed && boardCounts.running > 0 && (
                  <span className="sidebar-alert-pill is-running" title="运行中的会话数">
                    <Loader2 size={10} strokeWidth={2.5} className="spin" aria-hidden="true" />
                    {boardCounts.running} 运行
                  </span>
                )}
                {boardCollapsed && boardCounts.unread > 0 && (
                  <span className="sidebar-alert-pill is-unread" title="已完成未读的会话数">
                    <span className="sidebar-alert-pill-dot" aria-hidden="true" />
                    {boardCounts.unread} 未读
                  </span>
                )}
                <span className="badge sidebar-count-badge">{crossProjectBoard.length}</span>
              </span>
            </button>

            {!isBoardCompact &&
              crossProjectBoard.map((s) => {
                const proj = projectById.get(s.projectId)
                const statusVisual = resolveSessionStatusVisual(s)
                const statusMeta = resolveSessionRowStatusMeta(s)
                const isRenamingBoard =
                  inlineEdit?.kind === 'session' &&
                  inlineEdit.id === s.id &&
                  inlineEdit.source === 'board'
                const isEditingBoardTags =
                  inlineEdit?.kind === 'session-tags' &&
                  inlineEdit.id === s.id &&
                  inlineEdit.source === 'board'
                const isBoardChecked = selectedSessionIds.includes(s.id)
                return (
                  <React.Fragment key={s.id}>
                    <div
                      className={`board-item ${s.id === activeSessionId ? 'active' : ''} ${
                        isBoardChecked ? 'is-batch-selected' : ''
                      } ${statusMeta.rowClass}`}
                      aria-selected={batchMode ? isBoardChecked : undefined}
                      tabIndex={isRenamingBoard ? -1 : 0}
                      data-sidebar-nav-row={isRenamingBoard ? undefined : '1'}
                      data-nav-key={`sess:board:${s.id}`}
                      onClick={(e) => {
                        if (isRenamingBoard) return
                        handleSessionInteraction(s, 'board', {
                          ctrlOrMeta: e.ctrlKey || e.metaKey,
                          shift: e.shiftKey
                        })
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        openSessionContextMenu(s, 'board', e.clientX, e.clientY)
                      }}
                      onKeyDown={(e) =>
                        handleNavRowKeyDown(e, {
                          onActivate: () => {
                            if (batchMode) {
                              handleSessionInteraction(s, 'board', {
                                ctrlOrMeta: true,
                                shift: false
                              })
                            } else {
                              setSelectionAnchorId(s.id)
                              revealSessionInTree(s, { focusRow: true })
                              void selectSession(s.id).catch((err) =>
                                reportActionError('切换会话失败', err)
                              )
                            }
                          },
                          onToggleSelect: () =>
                            handleSessionInteraction(s, 'board', {
                              ctrlOrMeta: true,
                              shift: false
                            }),
                          onShiftMove: (delta) => handleShiftArrowSession(s, 'board', delta),
                          onRename: () =>
                            startInlineEdit(
                              { kind: 'session', id: s.id, source: 'board' },
                              s.title
                            ),
                          onContextMenuAt: (x, y) => openSessionContextMenu(s, 'board', x, y),
                          onDelete: caps.canDeleteResources
                            ? () => {
                                if (
                                  batchMode &&
                                  visibleSelectedSet.has(s.id) &&
                                  visibleSelectedIds.length > 0
                                ) {
                                  void handleConfirmBatchDelete()
                                } else {
                                  void handleConfirmDeleteSession(s)
                                }
                              }
                            : undefined
                        })
                      }
                    >
                      {batchMode && (
                        <input
                          type="checkbox"
                          className="sidebar-session-checkbox"
                          tabIndex={-1}
                          checked={isBoardChecked}
                          onChange={() => {}}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleSessionInteraction(s, 'board', {
                              ctrlOrMeta: e.ctrlKey || e.metaKey,
                              shift: e.shiftKey,
                              fromCheckbox: true
                            })
                          }}
                        />
                      )}
                      {renderStatusIndicator(statusVisual.dotClass, statusVisual.label)}
                      <span className="board-proj-pill" title={proj?.rootPath}>
                        {proj?.name ?? '项目'}
                      </span>
                      {isRenamingBoard ? (
                        renderInlineRenameInput('重命名看板会话')
                      ) : (
                        <span
                          className="ellipsis board-session-title"
                          title={formatSidebarSessionTooltip(
                            s,
                            s.engine === 'agy' ? 'AGY' : 'CDX'
                          )}
                        >
                          {s.title}
                        </span>
                      )}
                      {!isRenamingBoard && statusMeta.badgeText && (
                        <span
                          className={`sidebar-status-tag ${statusMeta.badgeClass}`}
                          title={statusMeta.label}
                        >
                          {statusMeta.badgeText}
                        </span>
                      )}
                      {!isRenamingBoard && s.pinned && (
                        <span className="row-pin-indicator" title="已固定到看板">
                          <Pin size={11} fill="currentColor" />
                        </span>
                      )}
                      {!isRenamingBoard && s.pinned && (
                        <div className="row-actions">
                          <button
                            type="button"
                            tabIndex={-1}
                            className="icon-btn icon-btn-sm is-pinned-action"
                            title="取消置顶（移出看板）"
                            aria-label="取消置顶"
                            onClick={(e) => {
                              e.stopPropagation()
                              void updateSession(s.id, { pinned: false }).catch((err) =>
                                reportActionError('取消置顶失败', err)
                              )
                            }}
                          >
                            <PinOff size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                    {isEditingBoardTags && renderInlineTagEditor(s)}
                  </React.Fragment>
                )
              })}
          </div>
        )
      })()}

    </aside>
  )
}
