import React from 'react'
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  HelpCircle,
  Loader2,
  Pin,
  Plus,
  X
} from 'lucide-react'
import type { Project, Session, SessionGroup, WorktreeInfo } from '@shared/types'
import type { RemoteCapabilityFlags } from '../../utils/remoteHostHelpers'
import {
  countLinkedWorktrees,
  resolveSessionWorktreeBadge,
  shouldShowWorktreeEntriesForProject
} from '../../utils/worktreeHelpers'
import {
  canAcceptDrop,
  formatCollapsedStatusSummaryTooltip,
  sortSessionGroupsByOrder,
  sortSessionsByOrder,
  summarizeBoardStatusCounts,
  type BoardStatusCounts
} from '../../utils/leftSidebarHelpers'
import {
  InlineRenameInput,
  type SidebarNavRowHandlers,
  type useSidebarInlineEdit
} from './InlineRenameInput'
import { EMPTY_SIDEBAR_TAGS, SessionRow } from './SessionRow'
import { computePointerVerticalPosition, type useSidebarDragDrop } from './useSidebarDragDrop'
import type { useSidebarTreeState } from './useSidebarTreeState'

export const CollapsedStatusBadges: React.FC<{ counts: BoardStatusCounts }> = ({ counts }) => {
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

export type SidebarTreeController = ReturnType<typeof useSidebarTreeState>
export type SidebarInlineEditController = ReturnType<typeof useSidebarInlineEdit>
export type SidebarDragDropController = ReturnType<typeof useSidebarDragDrop>

export interface ProjectNodeProps {
  project: Project
  worktreesByProject: Record<string, WorktreeInfo[]>
  selectedProjectId: string | null
  activeSessionId: string | null
  batchMode: boolean
  selectedSessionIdSet: Set<string>
  caps: RemoteCapabilityFlags
  tree: SidebarTreeController
  inline: SidebarInlineEditController
  dnd: SidebarDragDropController
  selectProject: (projectId: string | null) => void
  newSessionGroupForProject: string | null
  setNewSessionGroupForProject: (projectId: string | null) => void
  newSessionGroupName: string
  setNewSessionGroupName: (name: string) => void
  submittingForm: boolean
  openNewSessionGroupForm: (projectId: string) => void
  handleSubmitNewSessionGroup: (projectId: string) => Promise<void>
  handleQuickCreateSession: (project: Project, groupId?: string | null) => Promise<void>
  openProjectContextMenu: (project: Project, x: number, y: number) => void
  onOpenRelocateProject: (project: Project) => void
  onOpenWorktreeManager: (project: Project) => void
  openSessionGroupContextMenu: (sg: SessionGroup, x: number, y: number) => void
  openSessionContextMenu: (session: Session, source: 'tree' | 'board', x: number, y: number) => void
  handleNavRowKeyDown: (
    e: React.KeyboardEvent<HTMLDivElement>,
    handlers: SidebarNavRowHandlers
  ) => void
  handleSessionInteraction: (
    session: Session,
    source: 'tree' | 'board',
    options: { ctrlOrMeta: boolean; shift: boolean; fromCheckbox?: boolean }
  ) => void
  handleActivateSession: (session: Session, source: 'tree' | 'board') => void
  handleShiftArrowSession: (session: Session, source: 'tree' | 'board', delta: 1 | -1) => void
  handleStartRenameSession: (session: Session, source: 'tree' | 'board') => void
  handleTogglePinSession: (session: Session) => void
  handleConfirmDeleteProject: (project: Project) => Promise<void>
  handleConfirmDeleteSessionGroup: (sg: SessionGroup) => Promise<void>
  handleToggleArchiveSessionGroup: (sg: SessionGroup) => Promise<void>
  handleDeleteSession: (session: Session) => void
  handleDeleteKeySession: (session: Session) => void
}

export const ProjectNode: React.FC<ProjectNodeProps> = ({
  project,
  worktreesByProject,
  selectedProjectId,
  activeSessionId,
  batchMode,
  selectedSessionIdSet,
  caps,
  tree,
  inline,
  dnd,
  selectProject,
  newSessionGroupForProject,
  setNewSessionGroupForProject,
  newSessionGroupName,
  setNewSessionGroupName,
  submittingForm,
  openNewSessionGroupForm,
  handleSubmitNewSessionGroup,
  handleQuickCreateSession,
  openProjectContextMenu,
  onOpenRelocateProject,
  onOpenWorktreeManager,
  openSessionGroupContextMenu,
  openSessionContextMenu,
  handleNavRowKeyDown,
  handleSessionInteraction,
  handleActivateSession,
  handleShiftArrowSession,
  handleStartRenameSession,
  handleTogglePinSession,
  handleConfirmDeleteProject,
  handleConfirmDeleteSessionGroup,
  handleToggleArchiveSessionGroup,
  handleDeleteSession,
  handleDeleteKeySession
}) => {
  const {
    highlightedSessionId,
    filterVisibility,
    activeSidebarPath,
    visibleSessionGroups,
    filteredSessions,
    pinnedSessionGroupIdSet,
    allTags,
    isProjectExpanded,
    toggleProjectCollapsed,
    toggleSessionGroupCollapse
  } = tree
  const {
    inlineEdit,
    inlineEditValue,
    inlineEditInputRef,
    skipNextBlurCommitRef,
    setInlineEditValue,
    startInlineEdit,
    commitInlineEdit,
    cancelInlineEdit
  } = inline
  const {
    dragPayload,
    draggedSessionRecord,
    setDragPayload,
    clearDragState,
    updateDropIndicator,
    clearDropIfLeaving,
    dropClassFor,
    handleDropProject,
    handleDropSessionGroup,
    handleDropSession,
    handleSessionDragStart,
    handleSessionDragOver,
    handleSessionDragLeave,
    handleSessionDrop
  } = dnd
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
  const isGitProject = shouldShowWorktreeEntriesForProject(project)
  const projectWorktrees = isGitProject ? worktreesByProject[project.id] : undefined
  const linkedWorktreeCount = isGitProject ? countLinkedWorktrees(projectWorktrees) : 0

  const renderSession = (s: Session) => {
    const isRenaming =
      inlineEdit?.kind === 'session' &&
      inlineEdit.id === s.id &&
      inlineEdit.source === 'tree'
    const isEditingTags =
      inlineEdit?.kind === 'session-tags' &&
      inlineEdit.id === s.id &&
      inlineEdit.source === 'tree'
    const wtBadge = isGitProject ? resolveSessionWorktreeBadge(s, projectWorktrees) : null

    return (
      <SessionRow
        key={s.id}
        session={s}
        worktreeBadgeLabel={wtBadge?.label ?? null}
        worktreeBadgeMissing={wtBadge?.missing ?? false}
        worktreeBadgeTooltip={wtBadge?.tooltip}
        isActive={s.id === activeSessionId}
        isChecked={selectedSessionIdSet.has(s.id)}
        isHighlighted={highlightedSessionId === s.id}
        batchMode={batchMode}
        canDeleteResources={caps.canDeleteResources}
        deleteResourcesReason={caps.deleteResourcesReason}
        isRenaming={isRenaming}
        isEditingTags={isEditingTags}
        inlineEditValue={isRenaming || isEditingTags ? inlineEditValue : ''}
        allTags={isEditingTags ? allTags : EMPTY_SIDEBAR_TAGS}
        dropClass={dropClassFor('session', s.id)}
        inlineEditInputRef={inlineEditInputRef}
        skipNextBlurCommitRef={skipNextBlurCommitRef}
        onInlineEditValueChange={setInlineEditValue}
        onCommitInlineEdit={commitInlineEdit}
        onCancelInlineEdit={cancelInlineEdit}
        onSessionDragStart={handleSessionDragStart}
        onSessionDragEnd={clearDragState}
        onSessionDragOver={handleSessionDragOver}
        onSessionDragLeave={handleSessionDragLeave}
        onSessionDrop={handleSessionDrop}
        onSessionContextMenu={openSessionContextMenu}
        onNavRowKeyDown={handleNavRowKeyDown}
        onSessionInteraction={handleSessionInteraction}
        onActivateSession={handleActivateSession}
        onShiftArrowSession={handleShiftArrowSession}
        onStartRenameSession={handleStartRenameSession}
        onTogglePinSession={handleTogglePinSession}
        onDeleteSession={handleDeleteSession}
        onDeleteKeySession={handleDeleteKeySession}
      />
    )
  }

  return (
    <div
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
            onDelete: caps.canDeleteResources
              ? () => void handleConfirmDeleteProject(project)
              : undefined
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
          <InlineRenameInput
            ariaLabel="重命名项目"
            value={inlineEditValue}
            inputRef={inlineEditInputRef}
            skipNextBlurCommitRef={skipNextBlurCommitRef}
            onChange={setInlineEditValue}
            onCommit={commitInlineEdit}
            onCancel={cancelInlineEdit}
          />
        ) : (
          <span className="ellipsis" title={project.rootPath}>
            {project.name}
          </span>
        )}
        {!isRenamingProject && project.rootPathMissing && (
          <button
            type="button"
            tabIndex={-1}
            className="badge"
            disabled={!caps.canManageHostProjects}
            title={
              caps.canManageHostProjects
                ? `目录不存在：${project.rootPath}\n点击重新定位项目路径`
                : `目录不存在：${project.rootPath}`
            }
            aria-label={`重新定位「${project.name}」失效路径`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              padding: '0 5px',
              height: 17,
              fontSize: 10,
              flexShrink: 0,
              color: 'var(--red)',
              borderColor: 'color-mix(in srgb, var(--red) 45%, transparent)',
              background: 'color-mix(in srgb, var(--red) 12%, transparent)',
              cursor: caps.canManageHostProjects ? 'pointer' : 'default'
            }}
            onClick={(e) => {
              e.stopPropagation()
              if (caps.canManageHostProjects) {
                onOpenRelocateProject(project)
              }
            }}
          >
            <AlertTriangle size={10} />
            <span>路径失效</span>
          </button>
        )}
        {!isRenamingProject && !projectExpanded && (
          <CollapsedStatusBadges counts={projStatusCounts} />
        )}
        {!isRenamingProject && !projectExpanded && projSessions.length > 0 && (
          <span
            className="badge sidebar-count-badge"
            title={`项目内 ${projSessions.length} 个会话`}
          >
            {projSessions.length}
          </span>
        )}
        {!isRenamingProject && isGitProject && linkedWorktreeCount > 0 && (
          <button
            type="button"
            tabIndex={-1}
            className="badge sidebar-wt-badge"
            title={`管理 Git Worktree（当前 ${linkedWorktreeCount} 个独立工作树）`}
            aria-label={`管理「${project.name}」的 Git Worktree（${linkedWorktreeCount} 个）`}
            onClick={(e) => {
              e.stopPropagation()
              onOpenWorktreeManager(project)
            }}
          >
            <GitBranch size={10} aria-hidden="true" />
            <span>WT {linkedWorktreeCount}</span>
          </button>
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
            const isExpanded =
              filterVisibility.effectiveSessionGroupExpanded.get(sg.id) ?? !sg.collapsed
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
                    <InlineRenameInput
                      ariaLabel="重命名对话分组"
                      value={inlineEditValue}
                      inputRef={inlineEditInputRef}
                      skipNextBlurCommitRef={skipNextBlurCommitRef}
                      onChange={setInlineEditValue}
                      onCommit={commitInlineEdit}
                      onCancel={cancelInlineEdit}
                    />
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
                  {!isRenamingSg && !isExpanded && (
                    <CollapsedStatusBadges counts={groupStatusCounts} />
                  )}
                  {!isRenamingSg && (
                    <span className="badge sidebar-count-badge">{groupSessions.length}</span>
                  )}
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
                    {groupSessions.map(renderSession)}
                  </div>
                )}
              </div>
            )
          })}

          {/* Ungrouped sessions flat under project */}
          {ungroupedSessions.map(renderSession)}

          {showUngroupSessionHint && (
            <div className="sidebar-drop-hint-strip">拖放到此处移回项目未分组</div>
          )}
        </div>
      )}
    </div>
  )
}
