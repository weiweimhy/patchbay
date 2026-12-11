import React from 'react'
import { ChevronDown, ChevronRight, Pin, X } from 'lucide-react'
import type { Project, ProjectGroup } from '@shared/types'
import {
  canAcceptDrop,
  sortProjectsByOrder,
  summarizeBoardStatusCounts
} from '../../utils/leftSidebarHelpers'
import { InlineRenameInput } from './InlineRenameInput'
import { CollapsedStatusBadges, ProjectNode, type ProjectNodeProps } from './ProjectNode'
import { computePointerVerticalPosition } from './useSidebarDragDrop'

export interface ProjectGroupSectionProps extends Omit<ProjectNodeProps, 'project'> {
  projectGroup: ProjectGroup
  projects: Project[]
  openProjectGroupContextMenu: (pg: ProjectGroup, x: number, y: number) => void
  handleConfirmDeleteProjectGroup: (pg: ProjectGroup) => Promise<void>
}

export const ProjectGroupSection: React.FC<ProjectGroupSectionProps> = ({
  projectGroup: pg,
  projects,
  openProjectGroupContextMenu,
  handleConfirmDeleteProjectGroup,
  ...projectNodeProps
}) => {
  const { batchMode, caps, tree, inline, dnd, handleNavRowKeyDown } = projectNodeProps
  const {
    pinnedProjectGroupIdSet,
    filterVisibility,
    activeSidebarPath,
    filteredSessions,
    toggleProjectGroupCollapse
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
    setDragPayload,
    clearDragState,
    updateDropIndicator,
    clearDropIfLeaving,
    dropClassFor,
    handleDropProject,
    handleDropProjectGroup
  } = dnd

  if (filterVisibility.filterActive && !filterVisibility.visibleProjectGroupIds.has(pg.id)) {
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
  const isExpanded = filterVisibility.effectiveProjectGroupExpanded.get(pg.id) ?? !pg.collapsed
  const isRenamingPg = inlineEdit?.kind === 'project-group' && inlineEdit.id === pg.id
  const canDragPg = !isRenamingPg && !batchMode
  const pgDropCls = dropClassFor('project-group', pg.id)
  const isActiveProjectGroupBranch = activeSidebarPath.activeProjectGroupIds.has(pg.id)

  return (
    <div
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
            onRename: () => startInlineEdit({ kind: 'project-group', id: pg.id }, pg.name),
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
        <span className="sidebar-group-color-dot" style={{ background: pg.color }} />
        {isRenamingPg ? (
          <InlineRenameInput
            ariaLabel="重命名项目分组"
            value={inlineEditValue}
            inputRef={inlineEditInputRef}
            skipNextBlurCommitRef={skipNextBlurCommitRef}
            onChange={setInlineEditValue}
            onCommit={commitInlineEdit}
            onCancel={cancelInlineEdit}
          />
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
        {!isRenamingPg && !isExpanded && <CollapsedStatusBadges counts={pgStatusCounts} />}
        {!isRenamingPg && <span className="badge sidebar-count-badge">{visibleMemberCount}</span>}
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
          {members.map((project) => (
            <ProjectNode key={project.id} project={project} {...projectNodeProps} />
          ))}
        </div>
      )}
    </div>
  )
}
