import type React from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { Project, ProjectGroup, Session, SessionGroup } from '@shared/types'
import {
  canAcceptDrop,
  computeMoveGroupByOffset,
  computeProjectGroupReorderIds,
  computeProjectReorderItems,
  computeSessionGroupReorderIds,
  computeSessionReorderItems,
  sortSessionGroupsByOrder,
  type DragPayload,
  type DropIndicator,
  type DropPosition
} from '../../utils/leftSidebarHelpers'

import type { useSidebarTreeState } from './useSidebarTreeState'

export function computePointerVerticalPosition(e: React.DragEvent<HTMLElement>): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  const midY = rect.top + rect.height / 2
  return e.clientY < midY ? 'before' : 'after'
}

export interface UseSidebarDragDropParams {
  projectGroups: ProjectGroup[]
  projects: Project[]
  sessionGroups: SessionGroup[]
  sessions: Session[]
  tree: Pick<
    ReturnType<typeof useSidebarTreeState>,
    'sortedProjectGroups' | 'projectById' | 'pinnedProjectGroupIdSet' | 'pinnedSessionGroupIdSet'
  >
  reorderProjectGroups: (orderedIds: string[]) => Promise<void>
  reorderProjects: (
    items: Array<{ id: string; groupId: string | null; sortOrder: number }>
  ) => Promise<void>
  reorderSessionGroups: (projectId: string, orderedIds: string[]) => Promise<void>
  reorderSessions: (
    items: Array<{ id: string; groupId: string | null; sortOrder: number }>
  ) => Promise<void>
  clearLocalError: () => void
  reportActionError: (prefix: string, err: unknown) => void
}

export function useSidebarDragDrop(params: UseSidebarDragDropParams) {
  const {
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    tree,
    reorderProjectGroups,
    reorderProjects,
    reorderSessionGroups,
    reorderSessions,
    clearLocalError,
    reportActionError
  } = params
  const { sortedProjectGroups, projectById, pinnedProjectGroupIdSet, pinnedSessionGroupIdSet } =
    tree

  const [dragPayload, setDragPayloadState] = useState<DragPayload | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null)

  const dragPayloadRef = useRef<DragPayload | null>(null)
  const latestRef = useRef({
    projectGroups,
    sortedProjectGroups,
    projects,
    sessionGroups,
    sessions,
    pinnedProjectGroupIdSet,
    pinnedSessionGroupIdSet
  })
  latestRef.current = {
    projectGroups,
    sortedProjectGroups,
    projects,
    sessionGroups,
    sessions,
    pinnedProjectGroupIdSet,
    pinnedSessionGroupIdSet
  }

  const setDragPayload = useCallback((next: DragPayload | null) => {
    dragPayloadRef.current = next
    setDragPayloadState(next)
  }, [])

  const clearDragState = useCallback(() => {
    dragPayloadRef.current = null
    setDragPayloadState(null)
    setDropIndicator(null)
  }, [])

  const updateDropIndicator = useCallback((next: DropIndicator | null) => {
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
  }, [])

  const clearDropIfLeaving = useCallback(
    (
      e: React.DragEvent<HTMLElement>,
      targetKind: DropIndicator['targetKind'],
      targetId: string
    ) => {
      const related = e.relatedTarget as Node | null
      if (related && e.currentTarget.contains(related)) return
      setDropIndicator((prev) =>
        prev && prev.targetKind === targetKind && prev.targetId === targetId ? null : prev
      )
    },
    []
  )

  const dropClassFor = useCallback(
    (targetKind: DropIndicator['targetKind'], targetId: string): string => {
      if (
        !dropIndicator ||
        dropIndicator.targetKind !== targetKind ||
        dropIndicator.targetId !== targetId
      ) {
        return ''
      }
      return `drop-${dropIndicator.position}`
    },
    [dropIndicator]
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

  const moveProjectToGroup = useCallback(
    async (projectId: string, targetGroupId: string | null) => {
      const items = computeProjectReorderItems(latestRef.current.projects, projectId, targetGroupId)
      if (!items) return
      try {
        clearLocalError()
        await reorderProjects(items)
      } catch (err) {
        reportActionError('移动项目分组失败', err)
      }
    },
    [clearLocalError, reorderProjects, reportActionError]
  )

  const handleDropProject = useCallback(
    async (
      targetGroupId: string | null,
      anchorProjectId?: string,
      position: 'before' | 'after' = 'before'
    ) => {
      const current = dragPayloadRef.current
      if (!current || current.kind !== 'project') return
      const draggedId = current.id
      clearDragState()
      const items = computeProjectReorderItems(
        latestRef.current.projects,
        draggedId,
        targetGroupId,
        anchorProjectId,
        position
      )
      if (!items) return
      try {
        clearLocalError()
        await reorderProjects(items)
      } catch (err) {
        reportActionError('项目排序失败', err)
      }
    },
    [clearDragState, clearLocalError, reorderProjects, reportActionError]
  )

  const handleDropProjectGroup = useCallback(
    async (anchorGroupId: string, position: 'before' | 'after' = 'before') => {
      const current = dragPayloadRef.current
      if (!current || current.kind !== 'project-group') return
      const draggedId = current.id
      clearDragState()
      const orderedIds = computeProjectGroupReorderIds(
        latestRef.current.projectGroups,
        draggedId,
        anchorGroupId,
        position,
        latestRef.current.pinnedProjectGroupIdSet
      )
      if (!orderedIds) return
      try {
        clearLocalError()
        await reorderProjectGroups(orderedIds)
      } catch (err) {
        reportActionError('项目分组排序失败', err)
      }
    },
    [clearDragState, clearLocalError, reorderProjectGroups, reportActionError]
  )

  const handleMoveProjectGroupByOffset = useCallback(
    async (groupId: string, delta: -1 | 1) => {
      const orderedIds = computeMoveGroupByOffset(
        latestRef.current.sortedProjectGroups,
        groupId,
        delta,
        latestRef.current.pinnedProjectGroupIdSet
      )
      if (!orderedIds) return
      try {
        clearLocalError()
        await reorderProjectGroups(orderedIds)
      } catch (err) {
        reportActionError('移动项目分组顺序失败', err)
      }
    },
    [clearLocalError, reorderProjectGroups, reportActionError]
  )

  const handleDropSessionGroup = useCallback(
    async (
      projectId: string,
      anchorGroupId: string,
      position: 'before' | 'after' = 'before'
    ) => {
      const current = dragPayloadRef.current
      if (!current || current.kind !== 'session-group' || current.projectId !== projectId) {
        return
      }
      const draggedId = current.id
      clearDragState()
      const orderedIds = computeSessionGroupReorderIds(
        latestRef.current.sessionGroups,
        projectId,
        draggedId,
        anchorGroupId,
        position,
        latestRef.current.pinnedSessionGroupIdSet
      )
      if (!orderedIds) return
      try {
        clearLocalError()
        await reorderSessionGroups(projectId, orderedIds)
      } catch (err) {
        reportActionError('对话分组排序失败', err)
      }
    },
    [clearDragState, clearLocalError, reorderSessionGroups, reportActionError]
  )

  const handleMoveSessionGroupByOffset = useCallback(
    async (projectId: string, groupId: string, delta: -1 | 1) => {
      const scoped = sortSessionGroupsByOrder(
        latestRef.current.sessionGroups.filter((g) => g.projectId === projectId),
        latestRef.current.pinnedSessionGroupIdSet
      )
      const activeGroups = scoped.filter((g) => g.archivedAt === null)
      const archivedGroups = scoped.filter((g) => g.archivedAt !== null)
      const movedActiveIds = computeMoveGroupByOffset(
        activeGroups,
        groupId,
        delta,
        latestRef.current.pinnedSessionGroupIdSet
      )
      if (!movedActiveIds) return
      const orderedIds = [...movedActiveIds, ...archivedGroups.map((g) => g.id)]
      try {
        clearLocalError()
        await reorderSessionGroups(projectId, orderedIds)
      } catch (err) {
        reportActionError('移动对话分组顺序失败', err)
      }
    },
    [clearLocalError, reorderSessionGroups, reportActionError]
  )

  const handleDropSession = useCallback(
    async (
      projectId: string,
      targetGroupId: string | null,
      anchorSessionId?: string,
      position: 'before' | 'after' = 'before'
    ) => {
      const current = dragPayloadRef.current
      if (!current || current.kind !== 'session' || current.projectId !== projectId) return
      const draggedId = current.id
      clearDragState()
      const items = computeSessionReorderItems(
        latestRef.current.sessions,
        projectId,
        targetGroupId,
        draggedId,
        anchorSessionId,
        position
      )
      if (!items) return
      try {
        clearLocalError()
        await reorderSessions(items)
      } catch (err) {
        reportActionError('会话排序失败', err)
      }
    },
    [clearDragState, clearLocalError, reorderSessions, reportActionError]
  )

  // Stable row-level drag callbacks for React.memo(SessionRow)
  const handleSessionDragStart = useCallback(
    (session: Session, e: React.DragEvent<HTMLElement>) => {
      e.stopPropagation()
      e.dataTransfer.effectAllowed = 'move'
      setDragPayload({ kind: 'session', id: session.id, projectId: session.projectId })
    },
    [setDragPayload]
  )

  const handleSessionDragOver = useCallback(
    (session: Session, e: React.DragEvent<HTMLElement>) => {
      const current = dragPayloadRef.current
      // Reject project / group payloads explicitly without bubbling to parent project/group drop zones
      if (current && current.kind !== 'session') {
        e.stopPropagation()
        return
      }
      if (
        session.archivedAt !== null ||
        !canAcceptDrop(current, {
          targetKind: 'session',
          targetId: session.id,
          projectId: session.projectId
        })
      ) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      const pos: DropPosition = computePointerVerticalPosition(e)
      updateDropIndicator({ targetKind: 'session', targetId: session.id, position: pos })
    },
    [updateDropIndicator]
  )

  const handleSessionDragLeave = useCallback(
    (session: Session, e: React.DragEvent<HTMLElement>) => {
      clearDropIfLeaving(e, 'session', session.id)
    },
    [clearDropIfLeaving]
  )

  const handleSessionDrop = useCallback(
    (session: Session, e: React.DragEvent<HTMLElement>) => {
      const current = dragPayloadRef.current
      if (current && current.kind !== 'session') {
        e.stopPropagation()
        return
      }
      if (
        session.archivedAt !== null ||
        !canAcceptDrop(current, {
          targetKind: 'session',
          targetId: session.id,
          projectId: session.projectId
        })
      ) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      const pos = computePointerVerticalPosition(e)
      void handleDropSession(session.projectId, session.groupId, session.id, pos)
    },
    [handleDropSession]
  )

  return {
    dragPayload,
    dropIndicator,
    draggedProjectRecord,
    draggedSessionRecord,
    setDragPayload,
    clearDragState,
    updateDropIndicator,
    clearDropIfLeaving,
    dropClassFor,
    moveProjectToGroup,
    handleDropProject,
    handleDropProjectGroup,
    handleMoveProjectGroupByOffset,
    handleDropSessionGroup,
    handleMoveSessionGroupByOffset,
    handleDropSession,
    handleSessionDragStart,
    handleSessionDragOver,
    handleSessionDragLeave,
    handleSessionDrop
  }
}
