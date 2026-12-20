import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/02-left-sidebar.css'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertCircle,
  ChevronDown,
  CornerDownRight,
  FolderOpen,
  FolderPlus,
  History,
  Layers,
  Plus,
  RefreshCw,
  RotateCcw,
  Search
} from 'lucide-react'
import { decodeTruthyIdSig, encodeTruthyIdSig } from '@shared/runtimeGuards'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type { Project, Session } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { canAcceptDrop } from '../utils/leftSidebarHelpers'
import { RelocateProjectModal } from './RelocateProjectModal'
import { useSidebarInlineEdit, useSidebarKeyboardNav } from './sidebar/InlineRenameInput'
import { ProjectGroupSection } from './sidebar/ProjectGroupSection'
import { ProjectNode } from './sidebar/ProjectNode'
import { SidebarBoardSection, SidebarSnoozedSection } from './sidebar/SidebarBoardSection'
import {
  SidebarBatchDock,
  SidebarFilterBar,
  SidebarInlineAddForms
} from './sidebar/SidebarFilterBar'
import { useSidebarBatchActions } from './sidebar/useSidebarBatchActions'
import { useSidebarContextMenu } from './sidebar/useSidebarContextMenu'
import { useSidebarDragDrop } from './sidebar/useSidebarDragDrop'
import { useSidebarTreeState } from './sidebar/useSidebarTreeState'

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const LeftSidebar: React.FC = () => {
  const {
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    worktreesByProject,
    selectedProjectId,
    activeSessionId,
    searchQuery,
    activeTagFilter,
    showArchived,
    batchMode,
    selectedSessionIds,
    settings,
    loading,
    workspaceError
  } = useWorkspaceStore(
    useShallow((s) => ({
      projectGroups: s.projectGroups,
      projects: s.projects,
      sessionGroups: s.sessionGroups,
      sessions: s.sessions,
      worktreesByProject: s.worktreesByProject,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      searchQuery: s.searchQuery,
      activeTagFilter: s.activeTagFilter,
      showArchived: s.showArchived,
      batchMode: s.batchMode,
      selectedSessionIds: s.selectedSessionIds,
      settings: s.settings,
      loading: s.loading,
      workspaceError: s.error
    }))
  )
  const actions = useMemo(() => useWorkspaceStore.getState(), [])

  const caps = useRemoteCapabilities()
  const runningSessionSig = useChatStore((s) => encodeTruthyIdSig(s.sendingBySession))
  const pendingQuestionSig = useChatStore((s) =>
    Object.keys(s.pendingQuestionBySession)
      .filter((k) => Boolean(s.pendingQuestionBySession[k]))
      .join('\0')
  )
  const sendingBySession = useMemo(() => decodeTruthyIdSig(runningSessionSig), [runningSessionSig])
  const pendingQuestionBySession = useMemo(
    () => decodeTruthyIdSig(pendingQuestionSig),
    [pendingQuestionSig]
  )

  const sidebarRef = useRef<HTMLElement | null>(null)
  const addMenuRef = useRef<HTMLDivElement | null>(null)
  const creatingSessionRef = useRef(false)

  const [newProjectGroupName, setNewProjectGroupName] = useState('')
  const [showGroupInput, setShowGroupInput] = useState(false)
  const [manualPathInput, setManualPathInput] = useState('')
  const [showManualPath, setShowManualPath] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [newSessionGroupForProject, setNewSessionGroupForProject] = useState<string | null>(null)
  const [newSessionGroupName, setNewSessionGroupName] = useState('')
  const [tagFilterOpen, setTagFilterOpen] = useState(false)
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [dismissedWorkspaceError, setDismissedWorkspaceError] = useState<string | null>(null)
  const [submittingForm, setSubmittingForm] = useState(false)
  const [relocateProjectId, setRelocateProjectId] = useState<string | null>(null)

  const relocateTargetProject = useMemo(
    () => (relocateProjectId ? projects.find((p) => p.id === relocateProjectId) ?? null : null),
    [projects, relocateProjectId]
  )

  const openRelocateProjectModal = useCallback((project: Project) => {
    setRelocateProjectId(project.id)
  }, [])
  const openWorktreeManagerForProject = useCallback(
    (project: Project) => actions.openWorktreeManager(project.id),
    [actions]
  )

  useEffect(() => {
    if (!workspaceError) {
      setDismissedWorkspaceError(null)
    }
  }, [workspaceError])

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

  const clearLocalError = useCallback(() => setLocalError(null), [])

  const reportActionError = useCallback((prefix: string, err: unknown) => {
    const msg = `${prefix}：${getErrorMessage(err)}`
    setLocalError(msg)
    pushToast({ tone: 'error', message: msg })
  }, [])

  const { focusNavRowByKey, focusFirstTreeResultRow, handleNavRowKeyDown } =
    useSidebarKeyboardNav(sidebarRef)

  const tree = useSidebarTreeState({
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
    refreshWorkspace: actions.refreshWorkspace,
    setShowArchived: actions.setShowArchived,
    setSearchQuery: actions.setSearchQuery,
    setActiveTagFilter: actions.setActiveTagFilter,
    updateProjectGroup: actions.updateProjectGroup,
    updateSessionGroup: actions.updateSessionGroup,
    reportActionError
  })
  const { ensureProjectExpanded } = tree

  const selectedSessionIdSet = useMemo(() => new Set(selectedSessionIds), [selectedSessionIds])

  const handleQuickCreateSession = useCallback(
    async (project: Project, groupId: string | null = null) => {
      if (creatingSessionRef.current) return
      creatingSessionRef.current = true
      ensureProjectExpanded(project.id)
      setNewSessionGroupForProject(null)
      try {
        setLocalError(null)
        if (groupId) {
          const targetGroup = sessionGroups.find((g) => g.id === groupId)
          if (targetGroup?.collapsed) {
            await actions.updateSessionGroup(groupId, { collapsed: false })
          }
        }
        const defaults = resolveProjectSessionDefaults(project, settings, {
          canUseAutoMode: caps.canUseAutoMode,
          canUseTurboMode: caps.canUseTurboMode
        })
        await actions.createSession({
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
    },
    [
      actions,
      caps.canUseAutoMode,
      caps.canUseTurboMode,
      ensureProjectExpanded,
      reportActionError,
      sessionGroups,
      settings
    ]
  )

  const openNewSessionGroupForm = useCallback(
    (projectId: string) => {
      ensureProjectExpanded(projectId)
      setNewSessionGroupForProject(projectId)
      setNewSessionGroupName('')
    },
    [ensureProjectExpanded]
  )

  const handleSubmitNewProjectGroup = async () => {
    const trimmed = newProjectGroupName.trim()
    if (!trimmed || submittingForm) return
    setSubmittingForm(true)
    try {
      setLocalError(null)
      await actions.createProjectGroup(trimmed)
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
      await actions.addProject(trimmed)
      setManualPathInput('')
      setShowManualPath(false)
    } catch (err) {
      reportActionError('添加项目失败', err)
    } finally {
      setSubmittingForm(false)
    }
  }

  const handleSubmitNewSessionGroup = useCallback(
    async (projectId: string) => {
      const trimmed = newSessionGroupName.trim()
      if (!trimmed || submittingForm) return
      setSubmittingForm(true)
      try {
        setLocalError(null)
        await actions.createSessionGroup(projectId, trimmed)
        setNewSessionGroupName('')
        setNewSessionGroupForProject(null)
      } catch (err) {
        reportActionError('新建对话分组失败', err)
      } finally {
        setSubmittingForm(false)
      }
    },
    [actions, newSessionGroupName, reportActionError, submittingForm]
  )

  const inline = useSidebarInlineEdit({
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    updateProjectGroup: actions.updateProjectGroup,
    updateProject: actions.updateProject,
    updateSessionGroup: actions.updateSessionGroup,
    updateSession: actions.updateSession,
    focusNavRowByKey,
    clearLocalError,
    reportActionError
  })
  const { startInlineEdit } = inline

  const dnd = useSidebarDragDrop({
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    tree,
    reorderProjectGroups: actions.reorderProjectGroups,
    reorderProjects: actions.reorderProjects,
    reorderSessionGroups: actions.reorderSessionGroups,
    reorderSessions: actions.reorderSessions,
    clearLocalError,
    reportActionError
  })

  const batch = useSidebarBatchActions({
    sessionsCount: sessions.length,
    sessionGroups,
    tree,
    activeSessionId,
    batchMode,
    selectedSessionIds,
    caps,
    hasBlockingInlineUi: Boolean(
      inline.inlineEdit ||
        showGroupInput ||
        showManualPath ||
        newSessionGroupForProject ||
        addMenuOpen ||
        relocateTargetProject
    ),
    setBatchMode: actions.setBatchMode,
    setBatchSelection: actions.setBatchSelection,
    runBatchAction: actions.runBatchAction,
    runBatchTags: actions.runBatchTags,
    selectSession: actions.selectSession,
    focusNavRowByKey,
    clearLocalError,
    reportActionError
  })
  const { handleSessionInteraction, setSelectionAnchorId, handleConfirmBatchDelete } = batch

  const openManualPathForm = useCallback(() => {
    setShowManualPath(true)
    setShowGroupInput(false)
  }, [])

  const openNewProjectGroupForm = useCallback(() => {
    setShowGroupInput(true)
    setShowManualPath(false)
  }, [])

  const menus = useSidebarContextMenu({
    projects,
    sessionGroups,
    sessions,
    worktreesByProject,
    activeSessionId,
    settings,
    caps,
    batchMode,
    selectedSessionIds,
    tree,
    dnd,
    batch,
    handleQuickCreateSession,
    openNewSessionGroupForm,
    openProjectDefaultsSettings: actions.openProjectDefaultsSettings,
    openRelocateProjectModal,
    openWorktreeManager: actions.openWorktreeManager,
    openWorktreeDialog: actions.openWorktreeDialog,
    startInlineEdit,
    setSelectedSessionIds: actions.setSelectedSessionIds,
    runBatchAction: actions.runBatchAction,
    updateProjectGroup: actions.updateProjectGroup,
    deleteProjectGroup: actions.deleteProjectGroup,
    updateProject: actions.updateProject,
    deleteProject: actions.deleteProject,
    updateSessionGroup: actions.updateSessionGroup,
    deleteSessionGroup: actions.deleteSessionGroup,
    updateSession: actions.updateSession,
    deleteSession: actions.deleteSession,
    updateSettings: actions.updateSettings,
    addProjectViaDialog: actions.addProjectViaDialog,
    openManualPathForm,
    openNewProjectGroupForm,
    clearLocalError,
    reportActionError
  })
  const { handleConfirmDeleteSession, handleWakeSession } = menus

  // Stable callbacks for React.memo(SessionRow / BoardSessionRow / SnoozedSessionRow)
  const rowActionRef = useRef({
    batchMode,
    visibleSelectedSet: batch.visibleSelectedSet,
    visibleSelectedIds: batch.visibleSelectedIds,
    revealSessionInTree: tree.revealSessionInTree
  })
  rowActionRef.current = {
    batchMode,
    visibleSelectedSet: batch.visibleSelectedSet,
    visibleSelectedIds: batch.visibleSelectedIds,
    revealSessionInTree: tree.revealSessionInTree
  }

  const handleActivateSession = useCallback(
    (s: Session, source: 'tree' | 'board') => {
      if (rowActionRef.current.batchMode) {
        handleSessionInteraction(s, source, { ctrlOrMeta: true, shift: false })
        return
      }
      setSelectionAnchorId(s.id)
      if (source === 'board') {
        rowActionRef.current.revealSessionInTree(s, { focusRow: true })
      }
      void actions.selectSession(s.id).catch((err) => reportActionError('切换会话失败', err))
    },
    [actions, handleSessionInteraction, reportActionError, setSelectionAnchorId]
  )

  const handleStartRenameSession = useCallback(
    (s: Session, source: 'tree' | 'board') => {
      startInlineEdit({ kind: 'session', id: s.id, source }, s.title)
    },
    [startInlineEdit]
  )

  const handleTogglePinSession = useCallback(
    (s: Session) => {
      void actions
        .updateSession(s.id, { pinned: !s.pinned })
        .catch((err) => reportActionError('切换置顶失败', err))
    },
    [actions, reportActionError]
  )

  const handleUnpinBoardSession = useCallback(
    (s: Session) => {
      void actions
        .updateSession(s.id, { pinned: false })
        .catch((err) => reportActionError('取消置顶失败', err))
    },
    [actions, reportActionError]
  )

  const handleDeleteSession = useCallback(
    (s: Session) => {
      void handleConfirmDeleteSession(s)
    },
    [handleConfirmDeleteSession]
  )

  const handleDeleteKeySession = useCallback(
    (s: Session) => {
      const cur = rowActionRef.current
      if (cur.batchMode && cur.visibleSelectedSet.has(s.id) && cur.visibleSelectedIds.length > 0) {
        void handleConfirmBatchDelete()
      } else {
        void handleConfirmDeleteSession(s)
      }
    },
    [handleConfirmBatchDelete, handleConfirmDeleteSession]
  )

  const handleSelectSnoozedSession = useCallback(
    (sessionId: string) => {
      void actions.selectSession(sessionId).catch((err) => reportActionError('切换会话失败', err))
    },
    [actions, reportActionError]
  )

  const handleWakeSnoozedSession = useCallback(
    (s: Session) => {
      void handleWakeSession(s)
    },
    [handleWakeSession]
  )

  const projectNodeSharedProps = {
    worktreesByProject,
    selectedProjectId,
    activeSessionId,
    batchMode,
    selectedSessionIdSet,
    caps,
    tree,
    inline,
    dnd,
    selectProject: actions.selectProject,
    newSessionGroupForProject,
    setNewSessionGroupForProject,
    newSessionGroupName,
    setNewSessionGroupName,
    submittingForm,
    openNewSessionGroupForm,
    handleSubmitNewSessionGroup,
    handleQuickCreateSession,
    openProjectContextMenu: menus.openProjectContextMenu,
    onOpenRelocateProject: openRelocateProjectModal,
    onOpenWorktreeManager: openWorktreeManagerForProject,
    openSessionGroupContextMenu: menus.openSessionGroupContextMenu,
    openSessionContextMenu: menus.openSessionContextMenu,
    handleNavRowKeyDown,
    handleSessionInteraction,
    handleActivateSession,
    handleShiftArrowSession: batch.handleShiftArrowSession,
    handleStartRenameSession,
    handleTogglePinSession,
    handleConfirmDeleteProject: menus.handleConfirmDeleteProject,
    handleConfirmDeleteSessionGroup: menus.handleConfirmDeleteSessionGroup,
    handleToggleArchiveSessionGroup: menus.handleToggleArchiveSessionGroup,
    handleDeleteSession,
    handleDeleteKeySession
  }

  const ungroupedDropCls = dnd.dropClassFor('ungrouped-projects', 'ungrouped')
  const showUngroupProjectHint =
    dnd.draggedProjectRecord !== null && dnd.draggedProjectRecord.groupId !== null

  return (
    <aside
      ref={sidebarRef}
      className="panel left-sidebar"
      onKeyDown={batch.handleSidebarSelectAllKeyDown}
    >
      <SidebarFilterBar
        settings={settings}
        searchQuery={searchQuery}
        setSearchQuery={actions.setSearchQuery}
        allTags={tree.allTags}
        activeTagFilter={activeTagFilter}
        setActiveTagFilter={actions.setActiveTagFilter}
        tagFilterOpen={tagFilterOpen}
        setTagFilterOpen={setTagFilterOpen}
        tagsExpanded={tagsExpanded}
        setTagsExpanded={setTagsExpanded}
        tagStrip={tree.tagStrip}
        tagStripMode={tree.tagStripMode}
        sessionsCount={sessions.length}
        projectsCount={projects.length}
        batchMode={batchMode}
        onToggleBatchMode={batch.toggleManualBatchMode}
        showArchived={showArchived}
        setShowArchived={actions.setShowArchived}
        caps={caps}
        onOpenCliHistoryImport={() => actions.setCliHistoryImportOpen(true)}
        focusFirstTreeResultRow={focusFirstTreeResultRow}
        bannerError={bannerError}
        visibleWorkspaceError={visibleWorkspaceError}
        localError={localError}
        onRetryWorkspace={() => {
          setDismissedWorkspaceError(null)
          void actions.refreshWorkspace().catch((err) => reportActionError('刷新工作区失败', err))
        }}
        onDismissError={() => {
          if (localError) {
            setLocalError(null)
          } else if (workspaceError) {
            setDismissedWorkspaceError(workspaceError)
          }
        }}
      />

      {/* Workspace Projects Header (hover-reveal add project actions) */}
      <div className={`section-title sidebar-tree-header ${addMenuOpen ? 'is-menu-open' : ''}`}>
        <span className="sidebar-tree-label">
          <Layers size={11} />
          工作区项目
        </span>
        <span className="sidebar-tree-header-right">
          <span className="sidebar-tree-header-badges">
            {tree.filterVisibility.filterActive && (
              <span
                className="badge sidebar-filter-ratio-badge"
                title={`当前筛选命中 ${tree.filteredSessions.length} / ${tree.totalScopedSessionsCount} 个会话`}
              >
                {tree.filteredSessions.length}/{tree.totalScopedSessionsCount}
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
                title={
                  caps.canManageHostProjects
                    ? '选择本地文件夹添加项目'
                    : caps.hostProjectsReason ?? undefined
                }
                onClick={() => {
                  setAddMenuOpen(false)
                  void actions
                    .addProjectViaDialog()
                    .catch((err) => reportActionError('选择项目目录失败', err))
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
                      void actions
                        .addProjectViaDialog()
                        .catch((err) => reportActionError('选择项目目录失败', err))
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
                      openManualPathForm()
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
                      openNewProjectGroupForm()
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
                        actions.setCliHistoryImportOpen(true)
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

      <SidebarInlineAddForms
        showGroupInput={showGroupInput}
        setShowGroupInput={setShowGroupInput}
        newProjectGroupName={newProjectGroupName}
        setNewProjectGroupName={setNewProjectGroupName}
        onSubmitNewProjectGroup={handleSubmitNewProjectGroup}
        showManualPath={showManualPath}
        setShowManualPath={setShowManualPath}
        manualPathInput={manualPathInput}
        setManualPathInput={setManualPathInput}
        onSubmitManualPath={handleSubmitManualPath}
        submittingForm={submittingForm}
      />

      {/* Fixed Custom Order Project Tree (Single-Layer Project Groups) */}
      <div
        className="scroll-area sidebar-tree-scroll"
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget) return
          e.preventDefault()
          menus.openSidebarBlankContextMenu(e.clientX, e.clientY)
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
                  void actions
                    .refreshWorkspace()
                    .catch((err) => reportActionError('重试加载工作区失败', err))
                }}
              >
                <RefreshCw size={13} />
                重试加载
              </button>
            </div>
          </div>
        ) : projects.length === 0 ? (
          <div className="sidebar-empty-whisper">暂无工作区项目</div>
        ) : tree.filterVisibility.filterActive &&
          !tree.filterVisibility.hasAnyMatch &&
          tree.visibleSnoozedSessions.length === 0 ? (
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
                actions.setSearchQuery('')
                actions.setActiveTagFilter(null)
              }}
            >
              <RotateCcw size={12} />
              重置筛选
            </button>
          </div>
        ) : (
          <>
            {tree.sortedProjectGroups.map((pg) => (
              <ProjectGroupSection
                key={pg.id}
                projectGroup={pg}
                projects={projects}
                openProjectGroupContextMenu={menus.openProjectGroupContextMenu}
                handleConfirmDeleteProjectGroup={menus.handleConfirmDeleteProjectGroup}
                {...projectNodeSharedProps}
              />
            ))}

            {/* Ungrouped projects drop zone */}
            <div
              className={`sidebar-ungrouped-zone ${ungroupedDropCls} ${
                showUngroupProjectHint ? 'is-drag-target-hint' : ''
              }`}
              onDragOver={(e) => {
                if (
                  !canAcceptDrop(dnd.dragPayload, {
                    targetKind: 'ungrouped-projects',
                    targetId: 'ungrouped'
                  })
                ) {
                  return
                }
                e.preventDefault()
                e.stopPropagation()
                dnd.updateDropIndicator({
                  targetKind: 'ungrouped-projects',
                  targetId: 'ungrouped',
                  position: 'into'
                })
              }}
              onDragLeave={(e) => dnd.clearDropIfLeaving(e, 'ungrouped-projects', 'ungrouped')}
              onDrop={(e) => {
                if (
                  !canAcceptDrop(dnd.dragPayload, {
                    targetKind: 'ungrouped-projects',
                    targetId: 'ungrouped'
                  })
                ) {
                  return
                }
                e.preventDefault()
                e.stopPropagation()
                void dnd.handleDropProject(null)
              }}
            >
              {tree.ungroupedProjects.map((project) => (
                <ProjectNode key={project.id} project={project} {...projectNodeSharedProps} />
              ))}
              {showUngroupProjectHint && (
                <div className="sidebar-drop-hint-strip">拖放到此处移回「未分组」</div>
              )}
            </div>

            <SidebarSnoozedSection
              tree={tree}
              activeSessionId={activeSessionId}
              onSelectSession={handleSelectSnoozedSession}
              onSessionContextMenu={menus.openSessionContextMenu}
              onNavRowKeyDown={handleNavRowKeyDown}
              onWakeSession={handleWakeSnoozedSession}
            />
          </>
        )}
      </div>

      {/* Auto-popped Bottom Multi-Select Action Menu (compact toolbar + on-demand drawer) */}
      {batchMode && (
        <SidebarBatchDock
          batch={batch}
          selectedSessionIds={selectedSessionIds}
          visibleFilteredSessionIds={tree.visibleFilteredSessionIds}
          caps={caps}
          setSelectedSessionIds={actions.setSelectedSessionIds}
          clearSessionSelection={actions.clearSessionSelection}
        />
      )}

      {/* Bottom-Docked Cross-Project Active / Pinned Board */}
      <SidebarBoardSection
        tree={tree}
        inline={inline}
        projectsCount={projects.length}
        sessionsCount={sessions.length}
        activeSessionId={activeSessionId}
        selectedSessionIdSet={selectedSessionIdSet}
        batchMode={batchMode}
        canDeleteResources={caps.canDeleteResources}
        onSessionContextMenu={menus.openSessionContextMenu}
        onNavRowKeyDown={handleNavRowKeyDown}
        onSessionInteraction={handleSessionInteraction}
        onActivateSession={handleActivateSession}
        onShiftArrowSession={batch.handleShiftArrowSession}
        onStartRenameSession={handleStartRenameSession}
        onUnpinSession={handleUnpinBoardSession}
        onDeleteKeySession={handleDeleteKeySession}
      />

      <RelocateProjectModal
        open={Boolean(relocateTargetProject)}
        project={relocateTargetProject}
        sessions={sessions}
        onClose={() => setRelocateProjectId(null)}
      />
    </aside>
  )
}
