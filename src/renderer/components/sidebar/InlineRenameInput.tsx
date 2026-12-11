import React, { useCallback, useRef, useState } from 'react'
import type { Project, ProjectGroup, Session, SessionGroup } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import { parseSessionTagsInput } from '../../utils/leftSidebarHelpers'

export type InlineEditTarget =
  | { kind: 'project-group'; id: string }
  | { kind: 'project'; id: string }
  | { kind: 'session-group'; id: string }
  | { kind: 'session'; id: string; source: 'tree' | 'board' }
  | { kind: 'session-tags'; id: string; source: 'tree' | 'board' }

export function getInlineEditNavKey(target: InlineEditTarget): string {
  if (target.kind === 'project-group') return `pg:${target.id}`
  if (target.kind === 'project') return `proj:${target.id}`
  if (target.kind === 'session-group') return `sg:${target.id}`
  return `sess:${target.source}:${target.id}`
}

export interface SidebarNavRowHandlers {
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

export function useSidebarKeyboardNav(sidebarRef: React.RefObject<HTMLElement | null>) {
  const focusNavRowByKey = useCallback(
    (navKey: string) => {
      requestAnimationFrame(() => {
        const root = sidebarRef.current
        if (!root) return
        const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-nav-key]'))
        const match = rows.find((el) => el.dataset.navKey === navKey)
        match?.focus()
      })
    },
    [sidebarRef]
  )

  const getAllNavRows = useCallback((): HTMLElement[] => {
    const root = sidebarRef.current
    if (!root) return []
    return Array.from(root.querySelectorAll<HTMLElement>('[data-sidebar-nav-row="1"]'))
  }, [sidebarRef])

  const moveRowFocus = useCallback(
    (currentEl: HTMLElement, delta: 1 | -1) => {
      const rows = getAllNavRows()
      const idx = rows.indexOf(currentEl)
      if (idx < 0) return
      const nextIdx = idx + delta
      if (nextIdx >= 0 && nextIdx < rows.length) {
        rows[nextIdx].focus()
        rows[nextIdx].scrollIntoView?.({ block: 'nearest' })
      }
    },
    [getAllNavRows]
  )

  const focusBoundaryRow = useCallback(
    (edge: 'first' | 'last') => {
      const rows = getAllNavRows()
      if (rows.length === 0) return
      const target = edge === 'first' ? rows[0] : rows[rows.length - 1]
      target.focus()
      target.scrollIntoView?.({ block: 'nearest' })
    },
    [getAllNavRows]
  )

  const focusFirstTreeResultRow = useCallback(() => {
    const root = sidebarRef.current
    if (!root) return
    const firstTreeRow =
      root.querySelector<HTMLElement>('.sidebar-tree-scroll [data-sidebar-nav-row="1"]') ??
      root.querySelector<HTMLElement>('[data-sidebar-nav-row="1"]')
    if (firstTreeRow) {
      firstTreeRow.focus()
      firstTreeRow.scrollIntoView?.({ block: 'nearest' })
    }
  }, [sidebarRef])

  const handleNavRowKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>, handlers: SidebarNavRowHandlers) => {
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
      if (
        (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) &&
        handlers.onContextMenuAt
      ) {
        e.preventDefault()
        const rect = e.currentTarget.getBoundingClientRect()
        handlers.onContextMenuAt(rect.left + Math.min(rect.width - 12, 120), rect.bottom)
      }
    },
    [focusBoundaryRow, focusNavRowByKey, moveRowFocus]
  )

  return {
    focusNavRowByKey,
    focusFirstTreeResultRow,
    handleNavRowKeyDown
  }
}

export interface UseSidebarInlineEditParams {
  projectGroups: ProjectGroup[]
  projects: Project[]
  sessionGroups: SessionGroup[]
  sessions: Session[]
  updateProjectGroup: (id: string, patch: { name?: string }) => Promise<void>
  updateProject: (id: string, patch: { name?: string }) => Promise<void>
  updateSessionGroup: (id: string, patch: { name?: string }) => Promise<void>
  updateSession: (id: string, patch: { title?: string; tags?: string[] }) => Promise<void>
  focusNavRowByKey: (navKey: string) => void
  clearLocalError: () => void
  reportActionError: (prefix: string, err: unknown) => void
}

export function useSidebarInlineEdit(params: UseSidebarInlineEditParams) {
  const {
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    updateProjectGroup,
    updateProject,
    updateSessionGroup,
    updateSession,
    focusNavRowByKey,
    clearLocalError,
    reportActionError
  } = params

  const [inlineEdit, setInlineEdit] = useState<InlineEditTarget | null>(null)
  const [inlineEditValue, setInlineEditValueState] = useState('')
  const inlineEditInputRef = useRef<HTMLInputElement | null>(null)
  const skipNextBlurCommitRef = useRef(false)
  const committingInlineEditRef = useRef(false)

  const latestRef = useRef({
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    inlineEdit,
    inlineEditValue
  })
  latestRef.current = {
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    inlineEdit,
    inlineEditValue
  }

  const setInlineEditValue = useCallback((value: string) => {
    latestRef.current.inlineEditValue = value
    setInlineEditValueState(value)
  }, [])

  const startInlineEdit = useCallback((target: InlineEditTarget, initialValue: string) => {
    skipNextBlurCommitRef.current = false
    committingInlineEditRef.current = false
    latestRef.current.inlineEdit = target
    latestRef.current.inlineEditValue = initialValue
    setInlineEdit(target)
    setInlineEditValueState(initialValue)
  }, [])

  const cancelInlineEdit = useCallback(() => {
    const prevTarget = latestRef.current.inlineEdit
    skipNextBlurCommitRef.current = true
    committingInlineEditRef.current = false
    latestRef.current.inlineEdit = null
    latestRef.current.inlineEditValue = ''
    setInlineEdit(null)
    setInlineEditValueState('')
    if (prevTarget) {
      focusNavRowByKey(getInlineEditNavKey(prevTarget))
    }
  }, [focusNavRowByKey])

  const commitInlineEdit = useCallback(async () => {
    const target = latestRef.current.inlineEdit
    if (!target || committingInlineEditRef.current) return
    const raw = latestRef.current.inlineEditValue
    const navKey = getInlineEditNavKey(target)

    const closeAndRestoreFocus = () => {
      skipNextBlurCommitRef.current = true
      latestRef.current.inlineEdit = null
      latestRef.current.inlineEditValue = ''
      setInlineEdit(null)
      setInlineEditValueState('')
      focusNavRowByKey(navKey)
    }

    if (target.kind === 'project-group') {
      const nextName = raw.trim()
      const existing = latestRef.current.projectGroups.find((g) => g.id === target.id)
      if (!nextName || !existing || nextName === existing.name) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        clearLocalError()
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
      const existing = latestRef.current.projects.find((p) => p.id === target.id)
      if (!nextName || !existing || nextName === existing.name) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        clearLocalError()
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
      const existing = latestRef.current.sessionGroups.find((g) => g.id === target.id)
      if (!nextName || !existing || nextName === existing.name) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        clearLocalError()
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
      const existing = latestRef.current.sessions.find((s) => s.id === target.id)
      if (!nextTitle || !existing || nextTitle === existing.title) {
        closeAndRestoreFocus()
        return
      }
      committingInlineEditRef.current = true
      try {
        clearLocalError()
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
        clearLocalError()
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
  }, [
    clearLocalError,
    focusNavRowByKey,
    reportActionError,
    updateProject,
    updateProjectGroup,
    updateSession,
    updateSessionGroup
  ])

  return {
    inlineEdit,
    inlineEditValue,
    setInlineEditValue,
    inlineEditInputRef,
    skipNextBlurCommitRef,
    startInlineEdit,
    cancelInlineEdit,
    commitInlineEdit
  }
}

export interface InlineRenameInputProps {
  ariaLabel: string
  value: string
  inputRef: React.RefObject<HTMLInputElement | null>
  skipNextBlurCommitRef: React.MutableRefObject<boolean>
  onChange: (value: string) => void
  onCommit: () => Promise<void>
  onCancel: () => void
}

export const InlineRenameInput: React.FC<InlineRenameInputProps> = ({
  ariaLabel,
  value,
  inputRef,
  skipNextBlurCommitRef,
  onChange,
  onCommit,
  onCancel
}) => (
  <input
    ref={inputRef}
    className="sidebar-inline-rename-input"
    aria-label={ariaLabel}
    value={value}
    autoFocus
    onFocus={(e) => e.currentTarget.select()}
    onChange={(e) => onChange(e.target.value)}
    onClick={(e) => e.stopPropagation()}
    onDoubleClick={(e) => e.stopPropagation()}
    onKeyDown={(e) => {
      if (e.nativeEvent.isComposing) return
      if (e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        skipNextBlurCommitRef.current = true
        void onCommit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }
    }}
    onBlur={() => {
      if (skipNextBlurCommitRef.current) {
        skipNextBlurCommitRef.current = false
        return
      }
      void onCommit()
    }}
  />
)
