import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  ExternalLink,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Layers,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Tag,
  Trash2,
  X
} from 'lucide-react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type { Project, ProjectGroup, Session, SessionGroup } from '@shared/types'
import { useContextMenuStore, type ContextMenuItem } from '../stores/contextMenuStore'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import {
  canAcceptDrop,
  computeProjectReorderItems,
  computeSessionReorderItems,
  computeSidebarFilterVisibility,
  parseSessionTagsInput,
  PROJECT_GROUP_COLOR_PRESETS,
  resolveBatchMoveTargetGroups,
  resolveSessionStatusVisual,
  resolveVisibleTagStrip,
  sortProjectGroupsByOrder,
  sortProjectsByOrder,
  sortSessionGroupsByOrder,
  sortSessionsByOrder,
  summarizeBoardStatusCounts,
  type DragPayload,
  type DropIndicator,
  type DropPosition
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
    error: workspaceError,
    refreshWorkspace,
    selectProject,
    selectSession,
    setSearchQuery,
    setActiveTagFilter,
    setShowArchived,
    setBatchMode,
    toggleSessionSelection,
    createProjectGroup,
    updateProjectGroup,
    deleteProjectGroup,
    addProjectViaDialog,
    addProject,
    updateProject,
    deleteProject,
    reorderProjects,
    createSessionGroup,
    updateSessionGroup,
    deleteSessionGroup,
    createSession,
    updateSession,
    reorderSessions,
    runBatchAction,
    deleteSession
  } = useWorkspaceStore()
  const caps = useRemoteCapabilities()
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)

  const sidebarRef = useRef<HTMLElement | null>(null)
  const skipNextBlurCommitRef = useRef(false)

  const [newProjectGroupName, setNewProjectGroupName] = useState('')
  const [showGroupInput, setShowGroupInput] = useState(false)
  const [manualPathInput, setManualPathInput] = useState('')
  const [showManualPath, setShowManualPath] = useState(false)
  const [newSessionForProject, setNewSessionForProject] = useState<string | null>(null)
  const [newSessionGroupId, setNewSessionGroupId] = useState<string>('')
  const [newSessionEngine, setNewSessionEngine] = useState<EngineId>(
    settings?.defaultEngine ?? 'agy'
  )
  const [newSessionModel, setNewSessionModel] = useState('')
  const [newSessionMode, setNewSessionMode] = useState<UnifiedMode>(
    settings?.defaultMode ?? 'approve-edits'
  )
  const [newSessionGroupForProject, setNewSessionGroupForProject] = useState<string | null>(null)
  const [newSessionGroupName, setNewSessionGroupName] = useState('')
  const [batchTagInput, setBatchTagInput] = useState('')
  const [batchTargetGroupId, setBatchTargetGroupId] = useState<string>('')
  const [dragPayload, setDragPayload] = useState<DragPayload | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null)
  const [boardCollapsed, setBoardCollapsed] = useState(false)
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [inlineEdit, setInlineEdit] = useState<InlineEditTarget | null>(null)
  const [inlineEditValue, setInlineEditValue] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)
  const [dismissedWorkspaceError, setDismissedWorkspaceError] = useState<string | null>(null)
  const [submittingForm, setSubmittingForm] = useState(false)

  useEffect(() => {
    if (!workspaceError) {
      setDismissedWorkspaceError(null)
    }
  }, [workspaceError])

  const visibleWorkspaceError =
    workspaceError && workspaceError !== dismissedWorkspaceError ? workspaceError : null
  const bannerError = localError ?? visibleWorkspaceError

  const reportActionError = (prefix: string, err: unknown) => {
    const msg = `${prefix}：${getErrorMessage(err)}`
    setLocalError(msg)
    pushToast({ tone: 'error', message: msg })
  }

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  )

  const sortedProjectGroups = useMemo(
    () => sortProjectGroupsByOrder(projectGroups),
    [projectGroups]
  )

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const s of sessions) {
      for (const t of s.tags) set.add(t)
    }
    return [...set].sort()
  }, [sessions])

  const tagStrip = useMemo(
    () => resolveVisibleTagStrip(allTags, activeTagFilter, tagsExpanded),
    [allTags, activeTagFilter, tagsExpanded]
  )

  const selectedSessions = useMemo(
    () => sessions.filter((s) => selectedSessionIds.includes(s.id)),
    [sessions, selectedSessionIds]
  )

  const batchMoveTargets = useMemo(
    () => resolveBatchMoveTargetGroups(selectedSessions, sessionGroups),
    [selectedSessions, sessionGroups]
  )

  const effectiveBatchTargetGroupId = batchMoveTargets.groups.some(
    (g) => g.id === batchTargetGroupId
  )
    ? batchTargetGroupId
    : ''

  // Flat cross-project active / pinned board (Pain point #3: ALWAYS shows [Project Badge] + Engine + Status)
  const crossProjectBoard = useMemo(() => {
    return sessions
      .filter(
        (s) =>
          !s.archivedAt &&
          (s.pinned ||
            s.status === 'running' ||
            s.status === 'waiting-approval' ||
            s.status === 'error' ||
            s.unread)
      )
      .sort((a, b) => {
        const priority = (s: Session): number => {
          if (s.status === 'waiting-approval') return 0
          if (s.status === 'running') return 1
          if (s.status === 'error') return 2
          if (s.unread) return 3
          if (s.pinned) return 4
          return 5
        }
        return priority(a) - priority(b) || b.lastActiveAt - a.lastActiveAt
      })
  }, [sessions])

  const boardCounts = useMemo(
    () => summarizeBoardStatusCounts(crossProjectBoard),
    [crossProjectBoard]
  )

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return sessions.filter((s) => {
      if (!showArchived && s.archivedAt) return false
      if (activeTagFilter && !s.tags.includes(activeTagFilter)) return false
      if (q) {
        const proj = projectById.get(s.projectId)
        const hay = `${s.title} ${s.tags.join(' ')} ${proj?.name ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [sessions, showArchived, activeTagFilter, searchQuery, projectById])

  const filterVisibility = useMemo(
    () =>
      computeSidebarFilterVisibility({
        projectGroups: sortedProjectGroups,
        projects,
        sessionGroups,
        filteredSessions,
        searchQuery,
        activeTagFilter
      }),
    [sortedProjectGroups, projects, sessionGroups, filteredSessions, searchQuery, activeTagFilter]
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
    setInlineEdit(target)
    setInlineEditValue(initialValue)
  }

  const cancelInlineEdit = () => {
    skipNextBlurCommitRef.current = true
    setInlineEdit(null)
    setInlineEditValue('')
  }

  const commitInlineEdit = async () => {
    const target = inlineEdit
    if (!target) return
    const raw = inlineEditValue
    setInlineEdit(null)
    setInlineEditValue('')

    try {
      setLocalError(null)
      if (target.kind === 'project-group') {
        const nextName = raw.trim()
        const existing = projectGroups.find((g) => g.id === target.id)
        if (!nextName || !existing || nextName === existing.name) return
        await updateProjectGroup(target.id, { name: nextName })
        return
      }
      if (target.kind === 'project') {
        const nextName = raw.trim()
        const existing = projects.find((p) => p.id === target.id)
        if (!nextName || !existing || nextName === existing.name) return
        await updateProject(target.id, { name: nextName })
        return
      }
      if (target.kind === 'session-group') {
        const nextName = raw.trim()
        const existing = sessionGroups.find((g) => g.id === target.id)
        if (!nextName || !existing || nextName === existing.name) return
        await updateSessionGroup(target.id, { name: nextName })
        return
      }
      if (target.kind === 'session') {
        const nextTitle = raw.trim()
        const existing = sessions.find((s) => s.id === target.id)
        if (!nextTitle || !existing || nextTitle === existing.title) return
        await updateSession(target.id, { title: nextTitle })
        return
      }
      if (target.kind === 'session-tags') {
        const tags = parseSessionTagsInput(raw)
        await updateSession(target.id, { tags })
        pushToast({ tone: 'success', message: '已更新会话标签' })
      }
    } catch (err) {
      reportActionError('保存修改失败', err)
    }
  }

  const handleConfirmDeleteSession = async (session: Session) => {
    if (!caps.canDeleteResources) return
    const confirmed = await confirmAction({
      title: '删除会话',
      message: `确认删除会话「${session.title}」？`,
      details: [
        '将移除该会话记录及关联临时基线缓存（不可恢复）',
        'SQLite 中的 Token 账本记录（usage_records）会永久保留'
      ],
      confirmLabel: '确认删除',
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      setLocalError(null)
      await deleteSession(session.id)
      pushToast({ tone: 'info', message: `已删除会话「${session.title}」` })
    } catch (err) {
      reportActionError('删除会话失败', err)
    }
  }

  const handleConfirmBatchDelete = async () => {
    if (!caps.canDeleteResources || selectedSessionIds.length === 0) return
    const count = selectedSessionIds.length
    const confirmed = await confirmAction({
      title: '批量删除会话',
      message: `确认批量删除已选 ${count} 个会话？`,
      details: [
        '此操作不可撤销，选中会话及其临时基线缓存将被删除',
        'SQLite 中的 Token 账本记录会永久保留'
      ],
      confirmLabel: `删除 ${count} 个会话`,
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      setLocalError(null)
      await runBatchAction({ action: 'delete' })
      pushToast({ tone: 'info', message: `已批量删除 ${count} 个会话` })
    } catch (err) {
      reportActionError('批量删除失败', err)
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

  const openNewSessionForm = (project: Project, presetGroupId = '') => {
    setNewSessionForProject(project.id)
    setNewSessionGroupId(presetGroupId)
    setNewSessionEngine(project.defaultEngine)
    setNewSessionModel('')
    if (!caps.canUseAutoMode && newSessionMode === 'auto') {
      setNewSessionMode('approve-edits')
    }
  }

  const handleSubmitNewSession = async (project: Project) => {
    if (submittingForm) return
    setSubmittingForm(true)
    try {
      setLocalError(null)
      await createSession({
        projectId: project.id,
        groupId: newSessionGroupId || null,
        engine: newSessionEngine,
        model: newSessionModel.trim() || null,
        mode:
          !caps.canUseAutoMode && newSessionMode === 'auto' ? 'approve-edits' : newSessionMode
      })
      setNewSessionModel('')
      setNewSessionGroupId('')
      setNewSessionForProject(null)
    } catch (err) {
      reportActionError('创建会话失败', err)
    } finally {
      setSubmittingForm(false)
    }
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
    const items: ContextMenuItem[] = [
      {
        id: 'pg-rename',
        label: '重命名分组',
        icon: <Pencil size={13} />,
        hint: 'F2',
        onSelect: () => startInlineEdit({ kind: 'project-group', id: pg.id }, pg.name)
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
        label: pg.collapsed ? '展开分组' : '折叠分组',
        icon: pg.collapsed ? <ChevronDown size={13} /> : <ChevronRight size={13} />,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateProjectGroup(pg.id, { collapsed: !pg.collapsed })
          } catch (err) {
            reportActionError('切换分组折叠态失败', err)
          }
        }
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

    const items: ContextMenuItem[] = [
      {
        id: 'proj-new-session',
        label: '新建会话',
        icon: <Plus size={13} />,
        onSelect: () => openNewSessionForm(project)
      },
      {
        id: 'proj-new-session-group',
        label: '新建对话分组（单层）',
        icon: <FolderPlus size={13} />,
        onSelect: () => {
          setNewSessionGroupForProject(project.id)
          setNewSessionGroupName('')
        }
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
        id: 'proj-open-ide',
        label: '在外部 IDE 打开',
        icon: <ExternalLink size={13} />,
        dividerBefore: true,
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
    const items: ContextMenuItem[] = [
      {
        id: 'sg-rename',
        label: '重命名分组',
        icon: <Pencil size={13} />,
        hint: 'F2',
        onSelect: () => startInlineEdit({ kind: 'session-group', id: sg.id }, sg.name)
      },
      {
        id: 'sg-toggle-collapse',
        label: sg.collapsed ? '展开分组' : '折叠分组',
        icon: sg.collapsed ? <ChevronDown size={13} /> : <ChevronRight size={13} />,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateSessionGroup(sg.id, { collapsed: !sg.collapsed })
          } catch (err) {
            reportActionError('切换对话分组折叠态失败', err)
          }
        }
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

  const openSessionContextMenu = (
    session: Session,
    source: 'tree' | 'board',
    x: number,
    y: number
  ) => {
    const sameProjectGroups = sortSessionGroupsByOrder(
      sessionGroups.filter((g) => g.projectId === session.projectId)
    )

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
        id: 'sess-archive',
        label: session.archivedAt ? '恢复归档' : '归档会话',
        icon: session.archivedAt ? <ArchiveRestore size={13} /> : <Archive size={13} />,
        dividerBefore: true,
        onSelect: async () => {
          try {
            setLocalError(null)
            await updateSession(session.id, {
              archivedAt: session.archivedAt ? null : Date.now()
            })
            pushToast({
              tone: 'info',
              message: session.archivedAt ? '已恢复归档会话' : '已归档会话'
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

  const moveRowFocus = (currentEl: HTMLElement, delta: 1 | -1) => {
    const root = sidebarRef.current
    if (!root) return
    const rows = Array.from(
      root.querySelectorAll<HTMLElement>('[data-sidebar-nav-row="1"]')
    )
    const idx = rows.indexOf(currentEl)
    if (idx < 0) return
    const nextIdx = idx + delta
    if (nextIdx >= 0 && nextIdx < rows.length) {
      rows[nextIdx].focus()
      rows[nextIdx].scrollIntoView?.({ block: 'nearest' })
    }
  }

  const handleNavRowKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
    handlers: {
      onActivate: () => void
      onRename?: () => void
      onContextMenuAt?: (x: number, y: number) => void
    }
  ) => {
    if (e.nativeEvent.isComposing) return
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveRowFocus(e.currentTarget, 1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveRowFocus(e.currentTarget, -1)
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      handlers.onActivate()
      return
    }
    if (e.key === 'F2' && handlers.onRename) {
      e.preventDefault()
      handlers.onRename()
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
            aria-label={`编辑会话 ${session.title} 的标签`}
            placeholder="输入标签，逗号或空格分隔…"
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
        {allTags.length > 0 && (
          <div className="sidebar-inline-tag-suggestions">
            {allTags.slice(0, 12).map((tag) => {
              const active = parsedTags.includes(tag)
              return (
                <button
                  key={tag}
                  type="button"
                  className={`tag-pill ${active ? 'active' : ''}`}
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
        )}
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

  const renderSessionRow = (s: Session) => {
    const isActive = s.id === activeSessionId
    const isChecked = selectedSessionIds.includes(s.id)
    const statusVisual = resolveSessionStatusVisual(s)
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

    return (
      <React.Fragment key={s.id}>
        <div
          className={`tree-row sidebar-session-row ${isActive ? 'active' : ''} ${
            s.archivedAt ? 'is-archived' : ''
          } ${dropCls}`}
          tabIndex={isRenaming ? -1 : 0}
          data-sidebar-nav-row={isRenaming ? undefined : '1'}
          draggable={canDrag}
          onDragStart={(e) => {
            if (!canDrag) return
            e.stopPropagation()
            e.dataTransfer.effectAllowed = 'move'
            setDragPayload({ kind: 'session', id: s.id, projectId: s.projectId })
          }}
          onDragEnd={clearDragState}
          onDragOver={(e) => {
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
          onDrop={(e) => {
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
                if (batchMode) toggleSessionSelection(s.id)
                else void selectSession(s.id)
              },
              onRename: () => startInlineEdit({ kind: 'session', id: s.id, source: 'tree' }, s.title),
              onContextMenuAt: (x, y) => openSessionContextMenu(s, 'tree', x, y)
            })
          }
          onClick={() => {
            if (isRenaming) return
            if (batchMode) {
              toggleSessionSelection(s.id)
            } else {
              void selectSession(s.id)
            }
          }}
        >
          {batchMode && (
            <input
              type="checkbox"
              checked={isChecked}
              onChange={() => toggleSessionSelection(s.id)}
              onClick={(e) => e.stopPropagation()}
            />
          )}
          <span className={`status-dot ${statusVisual.dotClass}`} title={statusVisual.label} />
          <span className={`pill-engine ${s.engine}`}>{s.engine === 'agy' ? 'AGY' : 'CDX'}</span>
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
            <span className="ellipsis" title={s.title}>
              {s.title}
            </span>
          )}
          {!isRenaming &&
            s.tags.slice(0, 1).map((t) => (
              <span key={t} className="badge sidebar-inline-tag-badge">
                #{t}
              </span>
            ))}
          {!isRenaming && s.pinned && (
            <span className="row-pin-indicator" title="已固定到看板">
              <Pin size={11} fill="currentColor" />
            </span>
          )}
          {!isRenaming && (
            <div className="row-actions">
              <button
                type="button"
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
    const projSessionGroups = sortSessionGroupsByOrder(
      sessionGroups.filter((g) => g.projectId === project.id)
    )
    const projSessions = sortSessionsByOrder(
      filteredSessions.filter((s) => s.projectId === project.id)
    )
    const ungroupedSessions = projSessions.filter((s) => !s.groupId)
    const projectDropCls = dropClassFor('project', project.id)

    return (
      <div
        key={project.id}
        className={`sidebar-project-block ${projectDropCls === 'drop-into' ? 'drop-into' : ''}`}
        draggable={!isRenamingProject}
        onDragStart={(e) => {
          if (isRenamingProject) return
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
          } else if (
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
        onDrop={(e) => {
          if (
            dragPayload?.kind === 'project' &&
            canAcceptDrop(dragPayload, { targetKind: 'project', targetId: project.id })
          ) {
            e.preventDefault()
            e.stopPropagation()
            const pos = computePointerVerticalPosition(e)
            void handleDropProject(project.groupId, project.id, pos)
          } else if (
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
          tabIndex={isRenamingProject ? -1 : 0}
          data-sidebar-nav-row={isRenamingProject ? undefined : '1'}
          onClick={() => {
            if (!isRenamingProject) selectProject(project.id)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openProjectContextMenu(project, e.clientX, e.clientY)
          }}
          onKeyDown={(e) =>
            handleNavRowKeyDown(e, {
              onActivate: () => selectProject(project.id),
              onRename: caps.canManageHostProjects
                ? () => startInlineEdit({ kind: 'project', id: project.id }, project.name)
                : undefined,
              onContextMenuAt: (x, y) => openProjectContextMenu(project, x, y)
            })
          }
        >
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
          {!isRenamingProject && project.vcsType !== 'none' && (
            <span className={`pill-vcs ${project.vcsType}`}>{project.vcsType.toUpperCase()}</span>
          )}
          {!isRenamingProject && (
            <div className="row-actions">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="新建对话分组（单层）"
                aria-label="新建对话分组"
                onClick={(e) => {
                  e.stopPropagation()
                  setNewSessionGroupForProject(
                    newSessionGroupForProject === project.id ? null : project.id
                  )
                }}
              >
                <FolderPlus size={13} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="在此项目下新建会话"
                aria-label="在此项目下新建会话"
                onClick={(e) => {
                  e.stopPropagation()
                  if (newSessionForProject === project.id) {
                    setNewSessionForProject(null)
                  } else {
                    openNewSessionForm(project)
                  }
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

        {newSessionForProject === project.id && (
          <div
            className="sidebar-inline-card"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setNewSessionForProject(null)
              } else if (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'BUTTON') {
                e.preventDefault()
                void handleSubmitNewSession(project)
              }
            }}
          >
            <div className="sidebar-inline-card-row">
              <select
                aria-label="选择会话引擎"
                value={newSessionEngine}
                onChange={(e) => setNewSessionEngine(e.target.value as EngineId)}
              >
                <option value="agy">Antigravity (agy)</option>
                <option value="codex">Codex (app-server)</option>
              </select>
              <select
                aria-label="选择会话权限模式"
                value={
                  !caps.canUseAutoMode && newSessionMode === 'auto'
                    ? 'approve-edits'
                    : newSessionMode
                }
                onChange={(e) => setNewSessionMode(e.target.value as UnifiedMode)}
              >
                <option value="read-only">只读模式</option>
                <option value="approve-edits">审批模式</option>
                <option value="auto" disabled={!caps.canUseAutoMode}>
                  {caps.canUseAutoMode ? '自动模式' : '自动（远端禁用）'}
                </option>
              </select>
            </div>
            {projSessionGroups.length > 0 && (
              <select
                aria-label="选择目标对话分组"
                value={newSessionGroupId}
                onChange={(e) => setNewSessionGroupId(e.target.value)}
              >
                <option value="">目标分组：未分组</option>
                {projSessionGroups.map((sg) => (
                  <option key={sg.id} value={sg.id}>
                    目标分组：{sg.name}
                  </option>
                ))}
              </select>
            )}
            <input
              placeholder="模型 ID（留空使用 CLI 默认）"
              value={newSessionModel}
              autoFocus
              onChange={(e) => setNewSessionModel(e.target.value)}
            />
            <div className="sidebar-inline-card-actions">
              <button type="button" onClick={() => setNewSessionForProject(null)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={submittingForm}
                onClick={() => void handleSubmitNewSession(project)}
              >
                创建会话
              </button>
            </div>
          </div>
        )}

        {/* Single-layer Session Groups inside this Project */}
        {projSessionGroups.map((sg) => {
          if (filterVisibility.filterActive && !filterVisibility.visibleSessionGroupIds.has(sg.id)) {
            return null
          }
          const groupSessions = projSessions.filter((s) => s.groupId === sg.id)
          const isExpanded = filterVisibility.effectiveSessionGroupExpanded.get(sg.id) ?? !sg.collapsed
          const isRenamingSg = inlineEdit?.kind === 'session-group' && inlineEdit.id === sg.id
          const sgDropCls = dropClassFor('session-group', sg.id)

          return (
            <div
              key={sg.id}
              className={`sidebar-session-group-wrap ${sgDropCls}`}
              onDragOver={(e) => {
                if (
                  !canAcceptDrop(dragPayload, {
                    targetKind: 'session-group',
                    targetId: sg.id,
                    projectId: project.id
                  })
                ) {
                  return
                }
                e.preventDefault()
                e.stopPropagation()
                updateDropIndicator({
                  targetKind: 'session-group',
                  targetId: sg.id,
                  position: 'into'
                })
              }}
              onDrop={(e) => {
                if (
                  !canAcceptDrop(dragPayload, {
                    targetKind: 'session-group',
                    targetId: sg.id,
                    projectId: project.id
                  })
                ) {
                  return
                }
                e.preventDefault()
                e.stopPropagation()
                void handleDropSession(project.id, sg.id)
              }}
            >
              <div
                className="tree-row sidebar-group-row"
                tabIndex={isRenamingSg ? -1 : 0}
                data-sidebar-nav-row={isRenamingSg ? undefined : '1'}
                onClick={() => {
                  if (isRenamingSg) return
                  void updateSessionGroup(sg.id, { collapsed: !sg.collapsed }).catch((err) =>
                    reportActionError('切换对话分组折叠态失败', err)
                  )
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  openSessionGroupContextMenu(sg, e.clientX, e.clientY)
                }}
                onKeyDown={(e) =>
                  handleNavRowKeyDown(e, {
                    onActivate: () =>
                      void updateSessionGroup(sg.id, { collapsed: !sg.collapsed }).catch((err) =>
                        reportActionError('切换对话分组折叠态失败', err)
                      ),
                    onRename: () => startInlineEdit({ kind: 'session-group', id: sg.id }, sg.name),
                    onContextMenuAt: (x, y) => openSessionGroupContextMenu(sg, x, y)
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
                {!isRenamingSg && <span className="badge sidebar-count-badge">{groupSessions.length}</span>}
                {!isRenamingSg && (
                  <div className="row-actions">
                    <button
                      type="button"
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
              {isExpanded && groupSessions.map(renderSessionRow)}
            </div>
          )
        })}

        {/* Ungrouped sessions flat under project */}
        {ungroupedSessions.map(renderSessionRow)}
      </div>
    )
  }

  const ungroupedProjects = sortProjectsByOrder(projects.filter((p) => !p.groupId))
  const ungroupedDropCls = dropClassFor('ungrouped-projects', 'ungrouped')

  return (
    <aside ref={sidebarRef} className="panel left-sidebar">
      {/* Sleek Search & Governance Top Strip (no duplication with TitleBar) */}
      <div className="sidebar-search-bar">
        <div className="sidebar-search-input-wrap">
          <Search size={13} className="sidebar-search-icon" />
          <input
            data-sidebar-search="1"
            className="sidebar-search-input"
            placeholder="搜索会话… (Ctrl+K)"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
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

        <button
          type="button"
          className={`icon-btn ${batchMode ? 'is-active' : ''}`}
          title="批量整理会话"
          aria-label="批量整理会话"
          aria-pressed={batchMode}
          onClick={() => setBatchMode(!batchMode)}
        >
          <CheckSquare size={14} />
        </button>
        <button
          type="button"
          className={`icon-btn ${showArchived ? 'is-active' : ''}`}
          title={showArchived ? '隐藏已归档会话' : '显示已归档会话'}
          aria-label={showArchived ? '隐藏已归档会话' : '显示已归档会话'}
          aria-pressed={showArchived}
          onClick={() => setShowArchived(!showArchived)}
        >
          <Archive size={14} />
        </button>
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

      {/* Tag Filter Pills & Batch Panel */}
      {(allTags.length > 0 || batchMode) && (
        <div className="sidebar-tag-strip">
          {allTags.length > 0 && (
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
                  onClick={() => setActiveTagFilter(activeTagFilter === tag ? null : tag)}
                >
                  #{tag}
                </button>
              ))}
              {tagStrip.hiddenCount > 0 && (
                <button
                  type="button"
                  className="tag-pill sidebar-tag-more"
                  onClick={() => setTagsExpanded(true)}
                >
                  +{tagStrip.hiddenCount}
                </button>
              )}
              {tagsExpanded && allTags.length > 5 && (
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

          {batchMode && (
            <div className="sidebar-batch-panel">
              <div className="sidebar-batch-header">
                <span>已选 {selectedSessionIds.length} 个会话</span>
                <button
                  type="button"
                  className="ghost sidebar-batch-done"
                  onClick={() => setBatchMode(false)}
                >
                  完成
                </button>
              </div>
              <div className="sidebar-batch-actions">
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0}
                  onClick={() =>
                    void runBatchAction({ action: 'pin' }).catch((err) =>
                      reportActionError('批量置顶失败', err)
                    )
                  }
                >
                  批量 Pin
                </button>
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0}
                  onClick={() =>
                    void runBatchAction({ action: 'archive' }).catch((err) =>
                      reportActionError('批量归档失败', err)
                    )
                  }
                >
                  批量归档
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={selectedSessionIds.length === 0 || !caps.canDeleteResources}
                  title={
                    caps.canDeleteResources ? undefined : caps.deleteResourcesReason ?? undefined
                  }
                  onClick={() => void handleConfirmBatchDelete()}
                >
                  批量删除
                </button>
              </div>
              <div className="sidebar-batch-row">
                <input
                  placeholder="批量打标签"
                  value={batchTagInput}
                  onChange={(e) => setBatchTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (
                      e.key === 'Enter' &&
                      selectedSessionIds.length > 0 &&
                      batchTagInput.trim()
                    ) {
                      e.preventDefault()
                      void runBatchAction({ action: 'add-tag', tag: batchTagInput.trim() })
                        .then(() => setBatchTagInput(''))
                        .catch((err) => reportActionError('批量打标签失败', err))
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0 || !batchTagInput.trim()}
                  onClick={async () => {
                    try {
                      setLocalError(null)
                      await runBatchAction({ action: 'add-tag', tag: batchTagInput.trim() })
                      setBatchTagInput('')
                    } catch (err) {
                      reportActionError('批量打标签失败', err)
                    }
                  }}
                >
                  打标
                </button>
              </div>
              <div className="sidebar-batch-row">
                <select
                  aria-label="选择批量移动的目标对话分组"
                  value={effectiveBatchTargetGroupId}
                  onChange={(e) => setBatchTargetGroupId(e.target.value)}
                >
                  <option value="">移至：未分组</option>
                  {batchMoveTargets.groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      移至分组：{g.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0}
                  onClick={async () => {
                    try {
                      setLocalError(null)
                      await runBatchAction({
                        action: 'move-group',
                        groupId: effectiveBatchTargetGroupId || null
                      })
                    } catch (err) {
                      reportActionError('批量移动分组失败', err)
                    }
                  }}
                >
                  移动
                </button>
              </div>
              {batchMoveTargets.hint && (
                <div className="sidebar-batch-hint">{batchMoveTargets.hint}</div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Cross-Project Flat Active / Pinned Board (Pain point #3) */}
      <div className={`sidebar-board ${boardCollapsed ? 'is-collapsed' : ''}`}>
        <button
          type="button"
          className="sidebar-board-header"
          aria-expanded={!boardCollapsed}
          onClick={() => setBoardCollapsed((prev) => !prev)}
        >
          <span className="sidebar-board-title">
            {boardCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            <Pin size={11} />
            活跃 / PIN 看板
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
            <span className="badge sidebar-count-badge">{crossProjectBoard.length}</span>
          </span>
        </button>

        {!boardCollapsed &&
          (crossProjectBoard.length === 0 ? (
            <div className="sidebar-board-empty">暂无运行中 / 待审批 / Pin 会话</div>
          ) : (
            crossProjectBoard.map((s) => {
              const proj = projectById.get(s.projectId)
              const statusVisual = resolveSessionStatusVisual(s)
              const isRenamingBoard =
                inlineEdit?.kind === 'session' &&
                inlineEdit.id === s.id &&
                inlineEdit.source === 'board'
              const isEditingBoardTags =
                inlineEdit?.kind === 'session-tags' &&
                inlineEdit.id === s.id &&
                inlineEdit.source === 'board'
              return (
                <React.Fragment key={s.id}>
                  <div
                    className={`board-item ${s.id === activeSessionId ? 'active' : ''}`}
                    tabIndex={isRenamingBoard ? -1 : 0}
                    data-sidebar-nav-row={isRenamingBoard ? undefined : '1'}
                    onClick={() => {
                      if (!isRenamingBoard) void selectSession(s.id)
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      openSessionContextMenu(s, 'board', e.clientX, e.clientY)
                    }}
                    onKeyDown={(e) =>
                      handleNavRowKeyDown(e, {
                        onActivate: () => void selectSession(s.id),
                        onRename: () =>
                          startInlineEdit({ kind: 'session', id: s.id, source: 'board' }, s.title),
                        onContextMenuAt: (x, y) => openSessionContextMenu(s, 'board', x, y)
                      })
                    }
                  >
                    <span
                      className={`status-dot ${statusVisual.dotClass}`}
                      title={statusVisual.label}
                    />
                    <span className="board-proj-pill" title={proj?.rootPath}>
                      [{proj?.name ?? '项目'}]
                    </span>
                    <span className={`pill-engine ${s.engine}`}>
                      {s.engine === 'agy' ? 'AGY' : 'CDX'}
                    </span>
                    {isRenamingBoard ? (
                      renderInlineRenameInput('重命名看板会话')
                    ) : (
                      <span className="ellipsis" title={s.title}>
                        {s.title}
                      </span>
                    )}
                    {!isRenamingBoard && s.pinned && (
                      <div className="row-actions">
                        <button
                          type="button"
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
            })
          ))}
      </div>

      {/* Fixed Custom Order Project Tree (Single-Layer Project Groups) */}
      <div className="scroll-area sidebar-tree-scroll">
        <div className="section-title sidebar-tree-header">
          <span className="sidebar-tree-label">
            <Layers size={11} />
            工作区项目
          </span>
          <span className="badge sidebar-count-badge">{projects.length}</span>
        </div>

        {loading && projects.length === 0 ? (
          <div className="sidebar-empty-card">
            <RefreshCw size={16} className="spin" />
            <div className="sidebar-empty-title">正在加载工作区…</div>
          </div>
        ) : projects.length === 0 ? (
          <div className="sidebar-empty-card">
            <FolderPlus size={20} className="sidebar-empty-icon" />
            <div className="sidebar-empty-title">尚未添加工作区项目</div>
            <div className="sidebar-empty-desc">
              添加本地 Git / SVN 或任意工作目录后，即可按项目编排多 Agent 会话与内联 Diff 审阅。
            </div>
            <div className="sidebar-empty-actions">
              <button
                type="button"
                className="primary"
                disabled={!caps.canManageHostProjects}
                title={caps.canManageHostProjects ? undefined : caps.hostProjectsReason ?? undefined}
                onClick={() =>
                  void addProjectViaDialog().catch((err) => reportActionError('选择项目目录失败', err))
                }
              >
                <Plus size={13} />
                添加首个项目
              </button>
              <button
                type="button"
                disabled={!caps.canManageHostProjects}
                title={caps.canManageHostProjects ? undefined : caps.hostProjectsReason ?? undefined}
                onClick={() => {
                  setShowManualPath(true)
                  setShowGroupInput(false)
                }}
              >
                手动输入路径
              </button>
            </div>
          </div>
        ) : filterVisibility.filterActive && !filterVisibility.hasAnyMatch ? (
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
              const visibleMemberCount = filterVisibility.filterActive
                ? members.filter((p) => filterVisibility.visibleProjectIds.has(p.id)).length
                : members.length
              const isExpanded =
                filterVisibility.effectiveProjectGroupExpanded.get(pg.id) ?? !pg.collapsed
              const isRenamingPg = inlineEdit?.kind === 'project-group' && inlineEdit.id === pg.id
              const pgDropCls = dropClassFor('project-group', pg.id)

              return (
                <div
                  key={pg.id}
                  className={`sidebar-project-group-block ${pgDropCls}`}
                  onDragOver={(e) => {
                    if (
                      !canAcceptDrop(dragPayload, {
                        targetKind: 'project-group',
                        targetId: pg.id
                      })
                    ) {
                      return
                    }
                    e.preventDefault()
                    e.stopPropagation()
                    updateDropIndicator({
                      targetKind: 'project-group',
                      targetId: pg.id,
                      position: 'into'
                    })
                  }}
                  onDrop={(e) => {
                    if (
                      !canAcceptDrop(dragPayload, {
                        targetKind: 'project-group',
                        targetId: pg.id
                      })
                    ) {
                      return
                    }
                    e.preventDefault()
                    e.stopPropagation()
                    void handleDropProject(pg.id)
                  }}
                >
                  <div
                    className="tree-row sidebar-project-group-row"
                    tabIndex={isRenamingPg ? -1 : 0}
                    data-sidebar-nav-row={isRenamingPg ? undefined : '1'}
                    onClick={() => {
                      if (isRenamingPg) return
                      void updateProjectGroup(pg.id, { collapsed: !pg.collapsed }).catch((err) =>
                        reportActionError('切换项目分组折叠态失败', err)
                      )
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      openProjectGroupContextMenu(pg, e.clientX, e.clientY)
                    }}
                    onKeyDown={(e) =>
                      handleNavRowKeyDown(e, {
                        onActivate: () =>
                          void updateProjectGroup(pg.id, { collapsed: !pg.collapsed }).catch(
                            (err) => reportActionError('切换项目分组折叠态失败', err)
                          ),
                        onRename: () =>
                          startInlineEdit({ kind: 'project-group', id: pg.id }, pg.name),
                        onContextMenuAt: (x, y) => openProjectGroupContextMenu(pg, x, y)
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
                    {!isRenamingPg && (
                      <span className="badge sidebar-count-badge">{visibleMemberCount}</span>
                    )}
                    {!isRenamingPg && (
                      <div className="row-actions">
                        <button
                          type="button"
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
                  {isExpanded && (
                    <div className="sidebar-project-group-children">
                      {members.map(renderProjectNode)}
                    </div>
                  )}
                </div>
              )
            })}

            {/* Ungrouped projects drop zone */}
            <div
              className={`sidebar-ungrouped-zone ${ungroupedDropCls}`}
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
            </div>
          </>
        )}
      </div>

      {/* Footer actions */}
      <div className="sidebar-footer">
        {showGroupInput && (
          <div className="sidebar-footer-form">
            <input
              placeholder="新建项目分组名（单层）"
              value={newProjectGroupName}
              autoFocus
              onChange={(e) => setNewProjectGroupName(e.target.value)}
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
        <div className="sidebar-footer-buttons">
          <button
            type="button"
            className="primary sidebar-add-project-btn"
            disabled={!caps.canManageHostProjects}
            title={caps.canManageHostProjects ? undefined : caps.hostProjectsReason ?? undefined}
            onClick={() =>
              void addProjectViaDialog().catch((err) => reportActionError('选择项目目录失败', err))
            }
          >
            <Plus size={13} />
            添加项目
          </button>
          <button
            type="button"
            title="新建项目分组（单层）"
            aria-label="新建项目分组"
            onClick={() => {
              setShowGroupInput(!showGroupInput)
              setShowManualPath(false)
            }}
          >
            <FolderPlus size={13} />
          </button>
          <button
            type="button"
            disabled={!caps.canManageHostProjects}
            title={
              caps.canManageHostProjects
                ? '手输目录路径添加项目'
                : caps.hostProjectsReason ?? '远程模式下禁止新增主机项目'
            }
            onClick={() => {
              setShowManualPath(!showManualPath)
              setShowGroupInput(false)
            }}
          >
            路径
          </button>
        </div>
      </div>
    </aside>
  )
}
