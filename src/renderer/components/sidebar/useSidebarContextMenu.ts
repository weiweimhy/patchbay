import React, { useCallback, useRef } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Bell,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSync,
  GitBranch,
  GitBranchPlus,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  X
} from 'lucide-react'
import type { UnifiedMode } from '@shared/events'
import type {
  PatchbaySettings,
  Project,
  ProjectGroup,
  Session,
  SessionBatchAction,
  SessionGroup,
  WorktreeInfo
} from '@shared/types'
import { canShowDetachedWindowAction } from '@shared/windowParams'
import { useContextMenuStore, type ContextMenuItem } from '../../stores/contextMenuStore'
import { confirmAction } from '../../stores/dialogStore'
import { pushToast } from '../../stores/toastStore'
import { quickEditLifecycle } from '../../stores/quickEditLifecycle'
import { hasLocalIpcBridge, transport } from '../../transport/ElectronIpcTransport'
import { copyToClipboard } from '../../utils/clipboard'
import type { RemoteCapabilityFlags } from '../../utils/remoteHostHelpers'
import {
  computeSnoozeUntil,
  formatSnoozeRemaining,
  getSessionGroupArchiveEligibility,
  isSessionSnoozed,
  PROJECT_GROUP_COLOR_PRESETS,
  SESSION_SNOOZE_PRESETS,
  sortSessionGroupsByOrder,
  togglePinnedGroupId,
  toggleSelectAllVisibleSessions,
  type SessionSnoozePreset
} from '../../utils/leftSidebarHelpers'
import {
  countLinkedWorktrees,
  getWorktreeActionDisabledReason,
  shouldShowWorktreeEntriesForProject,
  type WorktreeDialogRequest
} from '../../utils/worktreeHelpers'
import type { InlineEditTarget } from './InlineRenameInput'
import {
  OPEN_IN_EXPLORER_LABEL,
  openLocalDirectoryInExplorer
} from '../workbench/workbenchFileMenu'
import type { useSidebarBatchActions } from './useSidebarBatchActions'
import type { useSidebarDragDrop } from './useSidebarDragDrop'
import type { useSidebarTreeState } from './useSidebarTreeState'

function menuIcon(Icon: React.ComponentType<{ size?: number }>, size = 13): React.ReactNode {
  return React.createElement(Icon, { size })
}

function colorSwatch(color: string): React.ReactNode {
  return React.createElement('span', {
    className: 'sidebar-color-swatch',
    style: { background: color },
    'aria-hidden': 'true'
  })
}

export interface UseSidebarContextMenuParams {
  projects: Project[]
  sessionGroups: SessionGroup[]
  sessions: Session[]
  worktreesByProject: Record<string, WorktreeInfo[]>
  activeSessionId: string | null
  settings: PatchbaySettings | null
  caps: RemoteCapabilityFlags
  batchMode: boolean
  selectedSessionIds: string[]
  tree: Pick<
    ReturnType<typeof useSidebarTreeState>,
    | 'sortedProjectGroups'
    | 'projectById'
    | 'pinnedProjectGroupIds'
    | 'pinnedSessionGroupIds'
    | 'pinnedProjectGroupIdSet'
    | 'pinnedSessionGroupIdSet'
    | 'filterVisibility'
    | 'snoozeNow'
    | 'setSnoozeNow'
    | 'visibleFilteredSessionIds'
    | 'isProjectExpanded'
    | 'toggleProjectCollapsed'
    | 'toggleProjectGroupCollapse'
    | 'toggleSessionGroupCollapse'
  >
  dnd: Pick<
    ReturnType<typeof useSidebarDragDrop>,
    | 'moveProjectToGroup'
    | 'handleMoveProjectGroupByOffset'
    | 'handleMoveSessionGroupByOffset'
  >
  batch: Pick<
    ReturnType<typeof useSidebarBatchActions>,
    | 'visibleSelectedIds'
    | 'visibleSelectedSet'
    | 'selectedVisibleSessions'
    | 'allVisibleSelected'
    | 'batchMoveTargets'
    | 'exitBatchMode'
    | 'handleConfirmBatchDelete'
  >
  handleQuickCreateSession: (project: Project, groupId?: string | null) => Promise<void>
  openNewSessionGroupForm: (projectId: string) => void
  openProjectDefaultsSettings: (projectId: string) => void
  openRelocateProjectModal: (project: Project) => void
  openWorktreeManager: (projectId: string) => void
  openWorktreeDialog: (request: WorktreeDialogRequest) => void
  startInlineEdit: (target: InlineEditTarget, initialValue: string) => void
  setSelectedSessionIds: (ids: string[]) => void
  runBatchAction: (
    action: Omit<SessionBatchAction, 'sessionIds'>,
    targetIds?: string[]
  ) => Promise<void>
  updateProjectGroup: (
    id: string,
    patch: { name?: string; color?: string; collapsed?: boolean }
  ) => Promise<void>
  deleteProjectGroup: (id: string) => Promise<void>
  updateProject: (
    id: string,
    patch: {
      name?: string
      defaultEngine?: 'agy' | 'codex' | 'workbuddy'
      defaultMode?: UnifiedMode | null
    }
  ) => Promise<void>
  deleteProject: (id: string) => Promise<void>
  updateSessionGroup: (
    id: string,
    patch: { name?: string; collapsed?: boolean; archivedAt?: number | null }
  ) => Promise<void>
  deleteSessionGroup: (id: string) => Promise<void>
  updateSession: (
    id: string,
    patch: {
      groupId?: string | null
      pinned?: boolean
      neverExpire?: boolean
      archivedAt?: number | null
      snoozedUntil?: number | null
    }
  ) => Promise<void>
  deleteSession: (id: string) => Promise<void>
  updateSettings: (patch: Partial<PatchbaySettings>) => Promise<void>
  addProjectViaDialog: () => Promise<unknown>
  openManualPathForm: () => void
  openNewProjectGroupForm: () => void
  clearLocalError: () => void
  reportActionError: (prefix: string, err: unknown) => void
}

export function useSidebarContextMenu(params: UseSidebarContextMenuParams) {
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)

  const latestRef = useRef({
    ...params,
    ...params.tree,
    ...params.dnd,
    ...params.batch
  })
  latestRef.current = {
    ...params,
    ...params.tree,
    ...params.dnd,
    ...params.batch
  }

  const handleTogglePinProjectGroup = useCallback(async (pg: ProjectGroup) => {
    const cur = latestRef.current
    const wasPinned = cur.pinnedProjectGroupIdSet.has(pg.id)
    const nextIds = togglePinnedGroupId(cur.pinnedProjectGroupIds, pg.id)
    try {
      cur.clearLocalError()
      await cur.updateSettings({ pinnedProjectGroupIds: nextIds })
      pushToast({
        tone: 'info',
        message: wasPinned ? `已取消置顶项目分组「${pg.name}」` : `已置顶项目分组「${pg.name}」`,
        durationMs: 2200
      })
    } catch (err) {
      cur.reportActionError('切换项目分组置顶失败', err)
    }
  }, [])

  const handleTogglePinSessionGroup = useCallback(async (sg: SessionGroup) => {
    const cur = latestRef.current
    const wasPinned = cur.pinnedSessionGroupIdSet.has(sg.id)
    const nextIds = togglePinnedGroupId(cur.pinnedSessionGroupIds, sg.id)
    try {
      cur.clearLocalError()
      await cur.updateSettings({ pinnedSessionGroupIds: nextIds })
      pushToast({
        tone: 'info',
        message: wasPinned ? `已取消置顶对话分组「${sg.name}」` : `已置顶对话分组「${sg.name}」`,
        durationMs: 2200
      })
    } catch (err) {
      cur.reportActionError('切换对话分组置顶失败', err)
    }
  }, [])

  const handleSnoozeSession = useCallback(
    async (session: Session, preset: SessionSnoozePreset) => {
      const cur = latestRef.current
      const now = Date.now()
      const until = computeSnoozeUntil(preset, now)
      const presetLabel =
        SESSION_SNOOZE_PRESETS.find((item) => item.id === preset)?.label ??
        formatSnoozeRemaining(until, now)
      try {
        cur.clearLocalError()
        cur.setSnoozeNow(now)
        await cur.updateSession(session.id, { snoozedUntil: until })
        pushToast({
          tone: 'info',
          message: `已暂缓「${session.title}」（${presetLabel}自动唤醒）`,
          durationMs: 2600
        })
      } catch (err) {
        cur.reportActionError('暂缓会话失败', err)
      }
    },
    []
  )

  const handleWakeSession = useCallback(async (session: Session) => {
    const cur = latestRef.current
    try {
      cur.clearLocalError()
      cur.setSnoozeNow(Date.now())
      await cur.updateSession(session.id, { snoozedUntil: null })
      pushToast({
        tone: 'info',
        message: `已唤醒会话「${session.title}」`,
        durationMs: 2200
      })
    } catch (err) {
      cur.reportActionError('唤醒会话失败', err)
    }
  }, [])

  const handleToggleArchiveSessionGroup = useCallback(async (sg: SessionGroup) => {
    const cur = latestRef.current
    const isCurrentlyArchived = sg.archivedAt !== null
    if (!isCurrentlyArchived) {
      const eligibility = getSessionGroupArchiveEligibility(sg.id, cur.sessions)
      if (!eligibility.canArchive) {
        pushToast({
          tone: 'error',
          message: `无法归档分组「${sg.name}」：组内仍有 ${eligibility.unarchivedCount} 个未归档会话，请先全部归档`
        })
        return
      }
    }
    try {
      cur.clearLocalError()
      await cur.updateSessionGroup(sg.id, { archivedAt: isCurrentlyArchived ? null : Date.now() })
      pushToast({
        tone: 'info',
        message: isCurrentlyArchived
          ? `已恢复归档分组「${sg.name}」`
          : `已归档分组「${sg.name}」`
      })
    } catch (err) {
      cur.reportActionError(isCurrentlyArchived ? '恢复归档分组失败' : '归档分组失败', err)
    }
  }, [])

  const handleConfirmDeleteSession = useCallback(async (session: Session) => {
    const cur = latestRef.current
    if (!cur.caps.canDeleteResources) return
    const shouldConfirm = cur.settings?.confirmBeforeDeleteSession !== false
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
      cur.clearLocalError()
      await cur.deleteSession(session.id)
      let disabledConfirm = false
      if (skipFutureConfirm) {
        try {
          await cur.updateSettings({ confirmBeforeDeleteSession: false })
          disabledConfirm = true
        } catch (err) {
          cur.reportActionError('保存“不再提示”偏好失败', err)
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
                void latestRef.current
                  .updateSettings({ confirmBeforeDeleteSession: true })
                  .then(() => {
                    pushToast({ tone: 'success', message: '已恢复删除会话确认提示' })
                  })
                  .catch((err) => {
                    latestRef.current.reportActionError('恢复删除确认提示失败', err)
                  })
              }
            }
          : undefined
      })
    } catch (err) {
      cur.reportActionError('删除会话失败', err)
    }
  }, [])

  const handleConfirmDeleteProjectGroup = useCallback(async (pg: ProjectGroup) => {
    const cur = latestRef.current
    if (!cur.caps.canDeleteResources) return
    const memberCount = cur.projects.filter((p) => p.groupId === pg.id).length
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
      cur.clearLocalError()
      await cur.deleteProjectGroup(pg.id)
      pushToast({ tone: 'info', message: `已删除项目分组「${pg.name}」` })
    } catch (err) {
      cur.reportActionError('删除项目分组失败', err)
    }
  }, [])

  const handleConfirmDeleteSessionGroup = useCallback(async (sg: SessionGroup) => {
    const cur = latestRef.current
    if (!cur.caps.canDeleteResources) return
    const memberCount = cur.sessions.filter((s) => s.groupId === sg.id).length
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
      cur.clearLocalError()
      await cur.deleteSessionGroup(sg.id)
      pushToast({ tone: 'info', message: `已删除对话分组「${sg.name}」` })
    } catch (err) {
      cur.reportActionError('删除对话分组失败', err)
    }
  }, [])

  const handleConfirmDeleteProject = useCallback(async (project: Project) => {
    const cur = latestRef.current
    if (!cur.caps.canDeleteResources) return
    const projSessionCount = cur.sessions.filter((s) => s.projectId === project.id).length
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
    const draftGuard = await quickEditLifecycle.requestDeleteProjectGuard(
      project.id,
      project.name
    )
    if (!draftGuard.proceed) return
    try {
      cur.clearLocalError()
      await cur.deleteProject(project.id)
      pushToast({ tone: 'info', message: `已从工作台移除项目「${project.name}」` })
    } catch (err) {
      cur.reportActionError('移除项目失败', err)
    }
  }, [])

  const openProjectGroupContextMenu = useCallback(
    (pg: ProjectGroup, x: number, y: number) => {
      const cur = latestRef.current
      const isPinned = cur.pinnedProjectGroupIdSet.has(pg.id)
      const sectionGroups = cur.sortedProjectGroups.filter(
        (g) => cur.pinnedProjectGroupIdSet.has(g.id) === isPinned
      )
      const pgIndex = sectionGroups.findIndex((g) => g.id === pg.id)
      const isExpanded =
        cur.filterVisibility.effectiveProjectGroupExpanded.get(pg.id) ?? !pg.collapsed
      const items: ContextMenuItem[] = [
        {
          id: 'pg-rename',
          label: '重命名分组',
          icon: menuIcon(Pencil),
          hint: 'F2',
          onSelect: () => cur.startInlineEdit({ kind: 'project-group', id: pg.id }, pg.name)
        },
        {
          id: 'pg-pin',
          label: isPinned ? '取消置顶' : '置顶分组',
          icon: isPinned ? menuIcon(PinOff) : menuIcon(Pin),
          disabled: !cur.caps.canModifyHostSettings,
          disabledReason: cur.caps.hostSettingsReason ?? undefined,
          onSelect: () => void handleTogglePinProjectGroup(pg)
        },
        {
          id: 'pg-color',
          label: '更改颜色',
          icon: menuIcon(Palette),
          children: PROJECT_GROUP_COLOR_PRESETS.map((preset) => ({
            id: `pg-color-${preset.id}`,
            label: preset.label,
            checked: pg.color.toLowerCase() === preset.value.toLowerCase(),
            icon: colorSwatch(preset.value),
            onSelect: async () => {
              try {
                cur.clearLocalError()
                await cur.updateProjectGroup(pg.id, { color: preset.value })
              } catch (err) {
                cur.reportActionError('更新分组颜色失败', err)
              }
            }
          }))
        },
        {
          id: 'pg-toggle-collapse',
          label: isExpanded ? '折叠分组' : '展开分组',
          icon: isExpanded ? menuIcon(ChevronRight) : menuIcon(ChevronDown),
          onSelect: () => cur.toggleProjectGroupCollapse(pg)
        },
        {
          id: 'pg-move-up',
          label: '上移分组',
          icon: menuIcon(ArrowUp),
          dividerBefore: true,
          disabled: pgIndex <= 0,
          onSelect: () => void cur.handleMoveProjectGroupByOffset(pg.id, -1)
        },
        {
          id: 'pg-move-down',
          label: '下移分组',
          icon: menuIcon(ArrowDown),
          disabled: pgIndex < 0 || pgIndex >= sectionGroups.length - 1,
          onSelect: () => void cur.handleMoveProjectGroupByOffset(pg.id, 1)
        },
        {
          id: 'pg-delete',
          label: '删除分组',
          icon: menuIcon(Trash2),
          dividerBefore: true,
          danger: true,
          disabled: !cur.caps.canDeleteResources,
          disabledReason: cur.caps.deleteResourcesReason ?? undefined,
          onSelect: () => handleConfirmDeleteProjectGroup(pg)
        }
      ]
      openMenu({ x, y, title: `项目分组 · ${pg.name}`, items })
    },
    [handleConfirmDeleteProjectGroup, handleTogglePinProjectGroup, openMenu]
  )

  const openProjectContextMenu = useCallback(
    (project: Project, x: number, y: number) => {
      const cur = latestRef.current
      const { caps, settings } = cur
      const projectExpanded = cur.isProjectExpanded(project.id)
      const moveChildren: ContextMenuItem[] = [
        {
          id: 'proj-move-ungrouped',
          label: '未分组',
          checked: project.groupId === null,
          onSelect: () => cur.moveProjectToGroup(project.id, null)
        },
        ...cur.sortedProjectGroups.map((pg, idx) => ({
          id: `proj-move-${pg.id}`,
          label: pg.name,
          checked: project.groupId === pg.id,
          dividerBefore: idx === 0,
          icon: colorSwatch(pg.color),
          onSelect: () => cur.moveProjectToGroup(project.id, pg.id)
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
              cur.clearLocalError()
              await cur.updateProject(project.id, { defaultEngine: 'agy' })
              pushToast({ tone: 'success', message: `已将「${project.name}」默认引擎设为 AGY` })
            } catch (err) {
              cur.reportActionError('更新默认引擎失败', err)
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
              cur.clearLocalError()
              await cur.updateProject(project.id, { defaultEngine: 'codex' })
              pushToast({ tone: 'success', message: `已将「${project.name}」默认引擎设为 Codex` })
            } catch (err) {
              cur.reportActionError('更新默认引擎失败', err)
            }
          }
        },
        {
          id: 'proj-engine-workbuddy',
          label: 'WorkBuddy (codebuddy)',
          checked: project.defaultEngine === 'workbuddy',
          disabled: !caps.canManageHostProjects,
          disabledReason: caps.hostProjectsReason ?? undefined,
          onSelect: async () => {
            try {
              cur.clearLocalError()
              await cur.updateProject(project.id, { defaultEngine: 'workbuddy' })
              pushToast({ tone: 'success', message: `已将「${project.name}」默认引擎设为 WorkBuddy` })
            } catch (err) {
              cur.reportActionError('更新默认引擎失败', err)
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
            cur.clearLocalError()
            await cur.updateProject(project.id, { defaultMode: item.value })
            pushToast({
              tone: 'success',
              message: `已将「${project.name}」默认模式设为 ${item.toast}`
            })
          } catch (err) {
            cur.reportActionError('更新默认模式失败', err)
          }
        }
      }))

      const showDetached = canShowDetachedWindowAction({
        isLocalElectron: hasLocalIpcBridge(),
        isRemote: caps.isRemote
      })
      const canOpenInExplorer = !caps.isRemote && typeof transport.openLocalPath === 'function'
      const showWorktreeEntries = shouldShowWorktreeEntriesForProject(project)
      const worktreeCreateDisabledReason = getWorktreeActionDisabledReason(
        project,
        caps.isRemote,
        caps.canCreateWorktree
      )
      const linkedWorktreeCount = showWorktreeEntries
        ? countLinkedWorktrees(cur.worktreesByProject[project.id])
        : 0

      const items: ContextMenuItem[] = [
        {
          id: 'proj-new-session',
          label: '新建会话',
          icon: menuIcon(Plus),
          onSelect: () => void cur.handleQuickCreateSession(project, null)
        },
        ...(showWorktreeEntries
          ? [
              {
                id: 'proj-new-session-worktree',
                label: '在新 Worktree 中新建会话…',
                icon: menuIcon(GitBranchPlus),
                disabled: Boolean(worktreeCreateDisabledReason),
                disabledReason: worktreeCreateDisabledReason ?? undefined,
                onSelect: () =>
                  cur.openWorktreeDialog({
                    mode: 'create-session',
                    projectId: project.id,
                    groupId: null
                  })
              } satisfies ContextMenuItem,
              {
                id: 'proj-manage-worktrees',
                label: '管理 Worktree…',
                icon: menuIcon(GitBranch),
                hint: linkedWorktreeCount > 0 ? `${linkedWorktreeCount} 个` : undefined,
                onSelect: () => cur.openWorktreeManager(project.id)
              } satisfies ContextMenuItem
            ]
          : []),
        {
          id: 'proj-new-session-group',
          label: '新建对话分组（单层）',
          icon: menuIcon(FolderPlus),
          onSelect: () => cur.openNewSessionGroupForm(project.id)
        },
        {
          id: 'proj-toggle-collapse',
          label: projectExpanded ? '折叠项目会话' : '展开项目会话',
          icon: projectExpanded ? menuIcon(ChevronRight) : menuIcon(ChevronDown),
          onSelect: () => cur.toggleProjectCollapsed(project.id)
        },
        {
          id: 'proj-move-group',
          label: '移至项目分组',
          icon: menuIcon(FolderInput),
          dividerBefore: true,
          children: moveChildren
        },
        {
          id: 'proj-rename',
          label: '重命名项目',
          icon: menuIcon(Pencil),
          hint: 'F2',
          disabled: !caps.canManageHostProjects,
          disabledReason: caps.hostProjectsReason ?? undefined,
          onSelect: () => cur.startInlineEdit({ kind: 'project', id: project.id }, project.name)
        },
        {
          id: 'proj-relocate',
          label: project.rootPathMissing ? '重新定位项目路径…' : '修改项目路径…',
          icon: menuIcon(FolderSync),
          disabled: !caps.canManageHostProjects,
          disabledReason: caps.hostProjectsReason ?? undefined,
          onSelect: () => cur.openRelocateProjectModal(project)
        },
        {
          id: 'proj-default-engine',
          label: '更改默认引擎',
          icon: menuIcon(Sparkles),
          hint:
            project.defaultEngine === 'agy'
              ? 'AGY'
              : project.defaultEngine === 'codex'
                ? 'CDX'
                : 'WB',
          disabled: !caps.canManageHostProjects,
          disabledReason: caps.hostProjectsReason ?? undefined,
          children: engineChildren
        },
        {
          id: 'proj-default-mode',
          label: '更改默认模式',
          icon: menuIcon(ShieldCheck),
          hint: modeHintLabel,
          disabled: !caps.canManageHostProjects,
          disabledReason: caps.hostProjectsReason ?? undefined,
          children: modeChildren
        },
        {
          id: 'proj-default-settings',
          label: '项目默认设置（模型 / 模式）…',
          icon: menuIcon(SlidersHorizontal),
          hint: project.defaultModel ? project.defaultModel : '默认模型',
          disabled: !caps.canManageHostProjects,
          disabledReason: caps.hostProjectsReason ?? undefined,
          onSelect: () => cur.openProjectDefaultsSettings(project.id)
        },
        ...(showDetached
          ? [
              {
                id: 'proj-open-new-window',
                label: '在新窗口打开项目',
                icon: menuIcon(ExternalLink),
                dividerBefore: true,
                onSelect: async () => {
                  try {
                    const scopedSessionId =
                      cur.activeSessionId &&
                      cur.sessions.some(
                        (s) => s.id === cur.activeSessionId && s.projectId === project.id
                      )
                        ? cur.activeSessionId
                        : null
                    await transport.openDetachedWindow({
                      role: 'project',
                      projectId: project.id,
                      sessionId: scopedSessionId
                    })
                  } catch (err) {
                    cur.reportActionError('在新窗口打开项目失败', err)
                  }
                }
              }
            ]
          : []),
        {
          id: 'proj-open-ide',
          label: '在外部 IDE 打开',
          icon: menuIcon(ExternalLink),
          dividerBefore: !showDetached,
          disabled: !caps.canOpenExternalIde,
          disabledReason: caps.externalIdeReason ?? undefined,
          onSelect: async () => {
            await launchExternalIde({ projectId: project.id })
          }
        },
        {
          id: 'proj-open-explorer',
          label: OPEN_IN_EXPLORER_LABEL,
          icon: menuIcon(FolderOpen),
          hint: canOpenInExplorer ? undefined : '仅本地桌面端可用',
          disabled: !canOpenInExplorer || Boolean(project.rootPathMissing),
          disabledReason: !canOpenInExplorer
            ? '远端模式不支持直接打开宿主机资源管理器'
            : project.rootPathMissing
              ? '项目路径不存在，请先重新定位项目路径'
              : undefined,
          onSelect: () => {
            if (!canOpenInExplorer || project.rootPathMissing) return
            openLocalDirectoryInExplorer(project.rootPath)
          }
        },
        {
          id: 'proj-delete',
          label: '从工作台移除项目',
          icon: menuIcon(Trash2),
          dividerBefore: true,
          danger: true,
          disabled: !caps.canDeleteResources,
          disabledReason: caps.deleteResourcesReason ?? undefined,
          onSelect: () => handleConfirmDeleteProject(project)
        }
      ]

      openMenu({ x, y, title: `项目 · ${project.name}`, items })
    },
    [handleConfirmDeleteProject, launchExternalIde, openMenu]
  )

  const openSessionGroupContextMenu = useCallback(
    (sg: SessionGroup, x: number, y: number) => {
      const cur = latestRef.current
      const parentProject = cur.projectById.get(sg.projectId)
      const isArchived = sg.archivedAt !== null
      const isPinned = cur.pinnedSessionGroupIdSet.has(sg.id)
      const archiveEligibility = getSessionGroupArchiveEligibility(sg.id, cur.sessions)
      const sameProjectActiveGroups = sortSessionGroupsByOrder(
        cur.sessionGroups.filter((g) => g.projectId === sg.projectId && g.archivedAt === null),
        cur.pinnedSessionGroupIdSet
      )
      const sectionGroups = sameProjectActiveGroups.filter(
        (g) => cur.pinnedSessionGroupIdSet.has(g.id) === isPinned
      )
      const sgIndex = isArchived ? -1 : sectionGroups.findIndex((g) => g.id === sg.id)
      const isExpanded =
        cur.filterVisibility.effectiveSessionGroupExpanded.get(sg.id) ?? !sg.collapsed
      const items: ContextMenuItem[] = [
        ...(parentProject
          ? [
              {
                id: 'sg-new-session',
                label: '在此组新建会话',
                icon: menuIcon(Plus),
                disabled: isArchived,
                disabledReason: isArchived ? '已归档分组不可新建会话，请先恢复归档' : undefined,
                onSelect: () => void cur.handleQuickCreateSession(parentProject, sg.id)
              }
            ]
          : []),
        {
          id: 'sg-rename',
          label: '重命名分组',
          icon: menuIcon(Pencil),
          hint: 'F2',
          onSelect: () => cur.startInlineEdit({ kind: 'session-group', id: sg.id }, sg.name)
        },
        {
          id: 'sg-pin',
          label: isPinned ? '取消置顶' : '置顶分组',
          icon: isPinned ? menuIcon(PinOff) : menuIcon(Pin),
          disabled: isArchived || !cur.caps.canModifyHostSettings,
          disabledReason: isArchived
            ? '已归档分组不可置顶，请先恢复归档'
            : cur.caps.hostSettingsReason ?? undefined,
          onSelect: () => void handleTogglePinSessionGroup(sg)
        },
        {
          id: 'sg-toggle-collapse',
          label: isExpanded ? '折叠分组' : '展开分组',
          icon: isExpanded ? menuIcon(ChevronRight) : menuIcon(ChevronDown),
          onSelect: () => cur.toggleSessionGroupCollapse(sg)
        },
        {
          id: 'sg-move-up',
          label: '上移分组',
          icon: menuIcon(ArrowUp),
          dividerBefore: true,
          disabled: isArchived || sgIndex <= 0,
          disabledReason: isArchived ? '已归档分组不可调整排序' : undefined,
          onSelect: () => void cur.handleMoveSessionGroupByOffset(sg.projectId, sg.id, -1)
        },
        {
          id: 'sg-move-down',
          label: '下移分组',
          icon: menuIcon(ArrowDown),
          disabled: isArchived || sgIndex < 0 || sgIndex >= sectionGroups.length - 1,
          disabledReason: isArchived ? '已归档分组不可调整排序' : undefined,
          onSelect: () => void cur.handleMoveSessionGroupByOffset(sg.projectId, sg.id, 1)
        },
        {
          id: 'sg-archive',
          label: isArchived ? '恢复归档分组' : '归档分组',
          icon: isArchived ? menuIcon(ArchiveRestore) : menuIcon(Archive),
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
          icon: menuIcon(Trash2),
          dividerBefore: true,
          danger: true,
          disabled: !cur.caps.canDeleteResources,
          disabledReason: cur.caps.deleteResourcesReason ?? undefined,
          onSelect: () => handleConfirmDeleteSessionGroup(sg)
        }
      ]
      openMenu({ x, y, title: `对话分组 · ${sg.name}`, items })
    },
    [
      handleConfirmDeleteSessionGroup,
      handleToggleArchiveSessionGroup,
      handleTogglePinSessionGroup,
      openMenu
    ]
  )

  const openBatchSessionContextMenu = useCallback(
    (x: number, y: number) => {
      const cur = latestRef.current
      const count = cur.visibleSelectedIds.length
      if (count === 0) return

      const hasUnpinned = cur.selectedVisibleSessions.some((s) => !s.pinned)
      const hasPinned = cur.selectedVisibleSessions.some((s) => s.pinned)
      const hasUnarchived = cur.selectedVisibleSessions.some((s) => s.archivedAt === null)
      const hasArchived = cur.selectedVisibleSessions.some((s) => s.archivedAt !== null)

      const moveChildren: ContextMenuItem[] = [
        {
          id: 'batch-move-ungrouped',
          label: '未分组',
          onSelect: async () => {
            try {
              cur.clearLocalError()
              await cur.runBatchAction(
                { action: 'move-group', groupId: null },
                cur.visibleSelectedIds
              )
            } catch (err) {
              cur.reportActionError('批量移动分组失败', err)
            }
          }
        },
        ...cur.batchMoveTargets.groups.map((sg, idx) => ({
          id: `batch-move-${sg.id}`,
          label: sg.name,
          dividerBefore: idx === 0,
          onSelect: async () => {
            try {
              cur.clearLocalError()
              await cur.runBatchAction(
                { action: 'move-group', groupId: sg.id },
                cur.visibleSelectedIds
              )
            } catch (err) {
              cur.reportActionError('批量移动分组失败', err)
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
                icon: menuIcon(Pin),
                onSelect: () =>
                  void cur
                    .runBatchAction({ action: 'pin' }, cur.visibleSelectedIds)
                    .catch((err) => cur.reportActionError('批量置顶失败', err))
              } satisfies ContextMenuItem
            ]
          : []),
        ...(hasPinned
          ? [
              {
                id: 'batch-ctx-unpin',
                label: `批量取消置顶 (${count})`,
                icon: menuIcon(PinOff),
                onSelect: () =>
                  void cur
                    .runBatchAction({ action: 'unpin' }, cur.visibleSelectedIds)
                    .catch((err) => cur.reportActionError('批量取消置顶失败', err))
              } satisfies ContextMenuItem
            ]
          : []),
        {
          id: 'batch-ctx-move-group',
          label: '批量移至对话分组',
          icon: menuIcon(FolderInput),
          disabled: Boolean(cur.batchMoveTargets.hint),
          disabledReason: cur.batchMoveTargets.hint ?? undefined,
          children: moveChildren
        },
        ...(hasUnarchived
          ? [
              {
                id: 'batch-ctx-archive',
                label: `批量归档 (${count})`,
                icon: menuIcon(Archive),
                dividerBefore: true,
                onSelect: () =>
                  void cur
                    .runBatchAction({ action: 'archive' }, cur.visibleSelectedIds)
                    .catch((err) => cur.reportActionError('批量归档失败', err))
              } satisfies ContextMenuItem
            ]
          : []),
        ...(hasArchived
          ? [
              {
                id: 'batch-ctx-unarchive',
                label: `批量恢复归档 (${count})`,
                icon: menuIcon(ArchiveRestore),
                dividerBefore: !hasUnarchived,
                onSelect: () =>
                  void cur
                    .runBatchAction({ action: 'unarchive' }, cur.visibleSelectedIds)
                    .catch((err) => cur.reportActionError('批量恢复归档失败', err))
              } satisfies ContextMenuItem
            ]
          : []),
        {
          id: 'batch-ctx-select-all',
          label: cur.allVisibleSelected ? '取消全选可见' : '全选可见会话',
          icon: menuIcon(CheckSquare),
          dividerBefore: true,
          disabled: cur.visibleFilteredSessionIds.length === 0,
          onSelect: () =>
            cur.setSelectedSessionIds(
              toggleSelectAllVisibleSessions(cur.selectedSessionIds, cur.visibleFilteredSessionIds)
            )
        },
        {
          id: 'batch-ctx-exit',
          label: '退出多选',
          icon: menuIcon(X),
          hint: 'Esc',
          onSelect: () => cur.exitBatchMode()
        },
        {
          id: 'batch-ctx-delete',
          label: `批量删除 ${count} 个会话`,
          icon: menuIcon(Trash2),
          dividerBefore: true,
          danger: true,
          disabled: !cur.caps.canDeleteResources,
          disabledReason: cur.caps.deleteResourcesReason ?? undefined,
          onSelect: () => void cur.handleConfirmBatchDelete()
        }
      ]

      openMenu({ x, y, title: `已选 ${count} 个会话`, items })
    },
    [openMenu]
  )

  const openSessionContextMenu = useCallback(
    (session: Session, source: 'tree' | 'board', x: number, y: number) => {
      const cur = latestRef.current
      const { caps } = cur
      if (
        cur.batchMode &&
        cur.visibleSelectedSet.has(session.id) &&
        cur.visibleSelectedIds.length >= 2
      ) {
        openBatchSessionContextMenu(x, y)
        return
      }
      const sameProjectGroups = sortSessionGroupsByOrder(
        cur.sessionGroups.filter(
          (g) =>
            g.projectId === session.projectId &&
            (session.archivedAt !== null || g.archivedAt === null)
        ),
        cur.pinnedSessionGroupIdSet
      )
      const sessionIsSnoozed = isSessionSnoozed(session, cur.snoozeNow)
      const snoozePresetChildren: ContextMenuItem[] = SESSION_SNOOZE_PRESETS.map((preset) => ({
        id: `sess-snooze-${preset.id}`,
        label: preset.label,
        icon: menuIcon(Clock),
        onSelect: () => void handleSnoozeSession(session, preset.id)
      }))

      const moveChildren: ContextMenuItem[] = [
        {
          id: 'sess-move-ungrouped',
          label: '未分组',
          checked: session.groupId === null,
          onSelect: async () => {
            try {
              cur.clearLocalError()
              await cur.updateSession(session.id, { groupId: null })
            } catch (err) {
              cur.reportActionError('移动会话失败', err)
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
              cur.clearLocalError()
              await cur.updateSession(session.id, { groupId: sg.id })
            } catch (err) {
              cur.reportActionError('移动会话失败', err)
            }
          }
        }))
      ]

      const parentProject = cur.projectById.get(session.projectId) ?? null
      const showForkWorktree = shouldShowWorktreeEntriesForProject(parentProject)
      const forkWorktreeDisabledReason = parentProject
        ? getWorktreeActionDisabledReason(parentProject, caps.isRemote, caps.canCreateWorktree)
        : '未找到所属项目'

      const items: ContextMenuItem[] = [
        {
          id: 'sess-rename',
          label: '重命名会话',
          icon: menuIcon(Pencil),
          hint: 'F2',
          onSelect: () =>
            cur.startInlineEdit({ kind: 'session', id: session.id, source }, session.title)
        },
        ...(showForkWorktree
          ? [
              {
                id: 'sess-fork-worktree',
                label: 'Fork 到新 Worktree…',
                icon: menuIcon(GitBranchPlus),
                disabled: Boolean(forkWorktreeDisabledReason),
                disabledReason: forkWorktreeDisabledReason ?? undefined,
                onSelect: () =>
                  cur.openWorktreeDialog({
                    mode: 'fork-session',
                    projectId: session.projectId,
                    sourceSessionId: session.id,
                    upToMessageId: null
                  })
              } satisfies ContextMenuItem
            ]
          : []),
        {
          id: 'sess-pin',
          label: session.pinned ? '取消置顶' : '置顶到看板',
          icon: session.pinned ? menuIcon(PinOff) : menuIcon(Pin),
          onSelect: async () => {
            try {
              cur.clearLocalError()
              await cur.updateSession(session.id, { pinned: !session.pinned })
            } catch (err) {
              cur.reportActionError('切换置顶失败', err)
            }
          }
        },
        ...(sessionIsSnoozed
          ? [
              {
                id: 'sess-snooze-wake',
                label: '立即唤醒（取消暂缓）',
                icon: menuIcon(Bell),
                hint: session.snoozedUntil
                  ? formatSnoozeRemaining(session.snoozedUntil, cur.snoozeNow)
                  : undefined,
                onSelect: () => void handleWakeSession(session)
              } satisfies ContextMenuItem,
              {
                id: 'sess-snooze-reschedule',
                label: '调整暂缓时间',
                icon: menuIcon(Clock),
                children: snoozePresetChildren
              } satisfies ContextMenuItem
            ]
          : [
              {
                id: 'sess-snooze',
                label: '稍后提醒（Snooze）',
                icon: menuIcon(Clock),
                disabled: session.archivedAt !== null,
                disabledReason: session.archivedAt !== null ? '已归档会话无需暂缓' : undefined,
                children: snoozePresetChildren
              } satisfies ContextMenuItem
            ]),
        {
          id: 'sess-tags',
          label: '编辑标签',
          icon: menuIcon(Tag),
          hint: session.tags.length > 0 ? `${session.tags.length} 个` : undefined,
          onSelect: () =>
            cur.startInlineEdit(
              { kind: 'session-tags', id: session.id, source },
              session.tags.join(', ')
            )
        },
        {
          id: 'sess-move-group',
          label: '移至对话分组',
          icon: menuIcon(FolderInput),
          children: moveChildren
        },
        {
          id: 'sess-never-expire',
          label: '免自动清理',
          icon: menuIcon(ShieldCheck),
          checked: session.neverExpire,
          hint: session.neverExpire ? '已豁免' : undefined,
          disabled: !caps.canManageHostProjects,
          disabledReason: caps.hostProjectsReason ?? undefined,
          onSelect: async () => {
            try {
              cur.clearLocalError()
              await cur.updateSession(session.id, { neverExpire: !session.neverExpire })
            } catch (err) {
              cur.reportActionError('更新清理豁免失败', err)
            }
          }
        },
        {
          id: 'sess-copy-id',
          label: '复制会话 ID',
          icon: menuIcon(Copy),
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
                icon: menuIcon(Copy),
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
          icon: session.archivedAt ? menuIcon(ArchiveRestore) : menuIcon(Archive),
          dividerBefore: true,
          onSelect: async () => {
            const isRestoring = session.archivedAt !== null
            const archivedParentGroup =
              isRestoring && session.groupId
                ? cur.sessionGroups.find(
                    (g) => g.id === session.groupId && g.archivedAt !== null
                  ) ?? null
                : null
            try {
              cur.clearLocalError()
              await cur.updateSession(session.id, {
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
              cur.reportActionError('更新归档状态失败', err)
            }
          }
        },
        {
          id: 'sess-delete',
          label: '删除会话',
          icon: menuIcon(Trash2),
          dividerBefore: true,
          danger: true,
          disabled: !caps.canDeleteResources,
          disabledReason: caps.deleteResourcesReason ?? undefined,
          onSelect: () => handleConfirmDeleteSession(session)
        }
      ]

      openMenu({ x, y, title: session.title, items })
    },
    [
      handleConfirmDeleteSession,
      handleSnoozeSession,
      handleWakeSession,
      openBatchSessionContextMenu,
      openMenu
    ]
  )

  const openSidebarBlankContextMenu = useCallback(
    (x: number, y: number) => {
      const cur = latestRef.current
      openMenu({
        x,
        y,
        title: '工作区操作',
        items: [
          {
            id: 'sidebar-blank-add-project',
            label: '打开项目目录…',
            disabled: !cur.caps.canManageHostProjects,
            onSelect: () =>
              void cur
                .addProjectViaDialog()
                .catch((err) => cur.reportActionError('选择项目目录失败', err))
          },
          {
            id: 'sidebar-blank-manual-path',
            label: '手动输入路径…',
            disabled: !cur.caps.canManageHostProjects,
            onSelect: () => cur.openManualPathForm()
          },
          {
            id: 'sidebar-blank-new-group',
            label: '新建项目分组',
            dividerBefore: true,
            onSelect: () => cur.openNewProjectGroupForm()
          }
        ]
      })
    },
    [openMenu]
  )

  return {
    handleTogglePinProjectGroup,
    handleTogglePinSessionGroup,
    handleSnoozeSession,
    handleWakeSession,
    handleToggleArchiveSessionGroup,
    handleConfirmDeleteSession,
    handleConfirmDeleteProjectGroup,
    handleConfirmDeleteSessionGroup,
    handleConfirmDeleteProject,
    openProjectGroupContextMenu,
    openProjectContextMenu,
    openSessionGroupContextMenu,
    openBatchSessionContextMenu,
    openSessionContextMenu,
    openSidebarBlankContextMenu
  }
}
