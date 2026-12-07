import React, { useCallback, useMemo, useState } from 'react'
import {
  ArrowUpLeft,
  BarChart3,
  Bell,
  BellOff,
  ChevronRight,
  GitBranch,
  PanelLeft,
  PanelRight,
  Plug,
  Radio,
  Settings,
  ShieldAlert
} from 'lucide-react'
import { parseWindowLaunchParams } from '@shared/windowParams'
import { BrandMark } from './BrandMark'
import { useChatStore } from '../stores/chatStore'
import { resolveEffectiveRightCollapsed, useLayoutStore } from '../stores/layoutStore'
import { usePluginDockStore } from '../stores/pluginDockStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import {
  detectTitleBarPlatformMode,
  formatAltShortcut,
  formatPrimaryShortcut,
  selectTitleBarPendingApprovals
} from '../utils/layoutClamp'

export const TitleBar: React.FC = () => {
  const {
    projects,
    sessions,
    selectedProjectId,
    activeSessionId,
    settings,
    selectSession,
    setSettingsOpen,
    openSettingsTab,
    updateSettings
  } = useWorkspaceStore()
  const [togglingDnd, setTogglingDnd] = useState(false)
  const approvalsBySession = useChatStore((s) => s.approvalsBySession)
  const {
    leftCollapsed,
    rightCollapsed,
    zeroProjectRightExpanded,
    remotePluginDockExpanded,
    toggleLeftCollapsed,
    toggleRightCollapsed,
    setRemotePluginDockExpanded
  } = useLayoutStore()
  const hasProjects = projects.length > 0
  const effectiveRightCollapsed = resolveEffectiveRightCollapsed(
    hasProjects,
    rightCollapsed,
    zeroProjectRightExpanded
  )
  const pluginDockCollapsed = usePluginDockStore((s) => s.dockSettings.collapsed)
  const setPluginDockCollapsed = usePluginDockStore((s) => s.setCollapsed)
  const caps = useRemoteCapabilities()
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()
  const isSecondaryProjectWindow = useMemo(
    () =>
      isLocalElectron &&
      parseWindowLaunchParams(typeof window !== 'undefined' ? window.location?.search : '')
        .windowRole === 'project',
    [isLocalElectron]
  )

  const platformHint = useMemo(
    () => (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : ''),
    []
  )

  const platformMode = useMemo(
    () => detectTitleBarPlatformMode(isLocalElectron, platformHint),
    [isLocalElectron, platformHint]
  )

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )
  const activeProject = useMemo(
    () =>
      projects.find((p) => p.id === (activeSession?.projectId ?? selectedProjectId)) ?? null,
    [projects, activeSession, selectedProjectId]
  )

  const pendingApprovals = useMemo(
    () =>
      selectTitleBarPendingApprovals({
        sessions,
        approvalsBySession,
        activeSessionId,
        leftCollapsed
      }),
    [sessions, approvalsBySession, activeSessionId, leftCollapsed]
  )

  const targetApprovalProjectName = useMemo(() => {
    if (!pendingApprovals.targetProjectId) return null
    return projects.find((p) => p.id === pendingApprovals.targetProjectId)?.name ?? null
  }, [projects, pendingApprovals.targetProjectId])

  const isRemotePluginRestricted = !caps.canUseLocalPluginWebview
  const pluginDockExpanded = isRemotePluginRestricted
    ? remotePluginDockExpanded
    : !pluginDockCollapsed

  const handleTogglePluginDock = useCallback(() => {
    if (isRemotePluginRestricted) {
      setRemotePluginDockExpanded(!remotePluginDockExpanded)
      return
    }
    void setPluginDockCollapsed(!pluginDockCollapsed)
  }, [
    isRemotePluginRestricted,
    remotePluginDockExpanded,
    setRemotePluginDockExpanded,
    pluginDockCollapsed,
    setPluginDockCollapsed
  ])

  const handleCopyProjectPath = useCallback(async () => {
    if (!activeProject?.rootPath) return
    const targetPath = activeProject.rootPath
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(targetPath)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = targetPath
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand('copy')
        document.body.removeChild(textarea)
      }
      pushToast({
        id: 'titlebar-copy-project-path',
        tone: 'success',
        message: `已复制项目路径：${targetPath}`,
        durationMs: 2200
      })
    } catch {
      pushToast({
        id: 'titlebar-copy-project-path',
        tone: 'error',
        message: '复制项目路径失败，请检查剪贴板权限',
        durationMs: 3000
      })
    }
  }, [activeProject])

  const isDesktopLocalMode = isLocalElectron && !caps.isRemote
  const dndEnabled = settings?.desktop?.notifications?.dnd === true

  const handleToggleDnd = useCallback(async () => {
    if (!isDesktopLocalMode || togglingDnd) return
    const currentDesktop = settings?.desktop ?? {
      closeBehavior: 'ask' as const,
      trayEnabled: true,
      notifications: {
        enabled: true,
        onApproval: true,
        onCompleted: true,
        onError: true,
        soundEnabled: false,
        dnd: false
      }
    }
    const nextDnd = !currentDesktop.notifications.dnd
    setTogglingDnd(true)
    try {
      await updateSettings({
        desktop: {
          ...currentDesktop,
          notifications: {
            ...currentDesktop.notifications,
            dnd: nextDnd
          }
        }
      })
      pushToast({
        id: 'titlebar-dnd-toggle',
        tone: nextDnd ? 'warn' : 'info',
        message: nextDnd
          ? '已开启免打扰：窗口失焦时静默桌面通知与提示音'
          : '已关闭免打扰：恢复桌面通知推送',
        durationMs: 2200
      })
    } catch (err) {
      pushToast({
        id: 'titlebar-dnd-toggle',
        tone: 'error',
        message: `切换免打扰失败：${err instanceof Error ? err.message : String(err)}`,
        durationMs: 3000
      })
    } finally {
      setTogglingDnd(false)
    }
  }, [isDesktopLocalMode, togglingDnd, settings, updateSettings])

  const leftShortcut = formatPrimaryShortcut('B', platformHint)
  const rightShortcut = formatPrimaryShortcut('J', platformHint)
  const settingsShortcut = formatPrimaryShortcut(',', platformHint)
  const pluginShortcut = formatAltShortcut('P', platformHint)

  const leftToggleLabel = leftCollapsed
    ? `展开左侧项目栏 (${leftShortcut})`
    : `收起左侧项目栏 (${leftShortcut})`
  const rightToggleLabel = effectiveRightCollapsed
    ? `展开右侧工作台 (${rightShortcut})`
    : `收起右侧工作台 (${rightShortcut})`
  const pluginToggleLabel = pluginDockExpanded
    ? `收起全局插件栏 (${pluginShortcut})`
    : `展开全局插件栏 (${pluginShortcut})`

  return (
    <header className={`app-titlebar platform-${platformMode}`}>
      <div className="titlebar-left">
        <div className="titlebar-brand" title="Patchbay — 跨 Agent 编排与审阅工作台">
          <BrandMark size={20} className="brand-mark-svg" />
          <span className="brand-name">Patchbay</span>
        </div>

        {isSecondaryProjectWindow && (
          <span
            className="detached-workbench-badge"
            title="当前为独立项目副窗口（关闭本窗口不会退出主窗口或中断后台任务）"
          >
            项目副窗
          </span>
        )}

        <button
          type="button"
          className={`icon-btn titlebar-btn ${!leftCollapsed ? 'is-active' : ''}`}
          title={leftToggleLabel}
          aria-label={leftToggleLabel}
          aria-pressed={!leftCollapsed}
          onClick={toggleLeftCollapsed}
        >
          <PanelLeft size={15} strokeWidth={1.75} />
        </button>

        {activeProject && (
          <div className="titlebar-breadcrumb">
            <button
              type="button"
              className="breadcrumb-project ellipsis"
              title={`点击复制项目路径：${activeProject.rootPath}`}
              aria-label={`复制项目路径：${activeProject.name}`}
              onClick={() => void handleCopyProjectPath()}
            >
              {activeProject.name}
            </button>
            {activeProject.vcsType !== 'none' && (
              <span
                className={`pill-vcs ${activeProject.vcsType}`}
                title={`当前项目版本控制：${activeProject.vcsType.toUpperCase()}`}
              >
                <GitBranch size={11} strokeWidth={2} />
                {activeProject.vcsType.toUpperCase()}
              </span>
            )}
            {activeSession && (
              <>
                <ChevronRight size={12} className="breadcrumb-sep" aria-hidden="true" />
                <span
                  className={`pill-engine ${activeSession.engine}`}
                  title={`当前会话引擎：${activeSession.engine === 'agy' ? 'Antigravity (AGY)' : 'Codex (CDX)'}`}
                >
                  {activeSession.engine === 'agy' ? 'AGY' : 'CDX'}
                </span>
                <span className="breadcrumb-session ellipsis" title={activeSession.title}>
                  {activeSession.title}
                </span>
              </>
            )}
          </div>
        )}
      </div>

      <div className="titlebar-right">
        {isSecondaryProjectWindow && (
          <button
            type="button"
            className="titlebar-pill-btn detached-return-btn"
            title="切回并聚焦 Patchbay 主窗口"
            aria-label="返回主窗"
            onClick={() => void transport.focusPrimaryWindow?.().catch(() => {})}
          >
            <ArrowUpLeft size={13} strokeWidth={2} />
            <span>返回主窗</span>
          </button>
        )}

        {pendingApprovals.visible && pendingApprovals.targetSessionId && (
          <button
            type="button"
            className="titlebar-pill-btn titlebar-approval-pill"
            title={
              targetApprovalProjectName
                ? `点击跳转审批：[${targetApprovalProjectName}] ${pendingApprovals.targetSessionTitle ?? ''}`
                : `点击跳转审批：${pendingApprovals.targetSessionTitle ?? ''}`
            }
            aria-label={`跳转至待审批会话（共 ${pendingApprovals.totalCount} 项待审批）`}
            onClick={() => {
              if (pendingApprovals.targetSessionId) {
                void selectSession(pendingApprovals.targetSessionId)
              }
            }}
          >
            <ShieldAlert size={13} strokeWidth={2} />
            <span>{pendingApprovals.totalCount} 待审批</span>
          </button>
        )}

        {isLocalElectron &&
          (caps.isRemote ? (
            <button
              type="button"
              className="titlebar-pill-btn remote-active"
              title="管理远程主机连接或切回本地工作台"
              aria-label="管理远程主机连接"
              onClick={openConnectView}
            >
              <Radio size={13} strokeWidth={1.9} />
              <span>远程已连</span>
            </button>
          ) : (
            <button
              type="button"
              className="icon-btn titlebar-btn"
              title="连接远程主机（作为副机连接远程主力机）"
              aria-label="连接远程主机"
              onClick={openConnectView}
            >
              <Radio size={15} strokeWidth={1.75} />
            </button>
          ))}

        {sessions.length > 0 && (
          <button
            type="button"
            className="icon-btn titlebar-btn"
            title="全局 Token 用量账本与统计报表"
            aria-label="打开 Token 用量账本"
            onClick={() => openSettingsTab('usage')}
          >
            <BarChart3 size={15} strokeWidth={1.75} />
          </button>
        )}

        {isDesktopLocalMode && (dndEnabled || sessions.length > 0) && (
          <button
            type="button"
            className={`icon-btn titlebar-btn titlebar-dnd-btn ${dndEnabled ? 'is-dnd' : ''}`}
            disabled={togglingDnd}
            title={
              dndEnabled
                ? '免打扰已开启（点击恢复失焦桌面通知与提示音）'
                : '免打扰已关闭（点击静默窗口失焦桌面通知与提示音）'
            }
            aria-label={dndEnabled ? '关闭桌面通知免打扰' : '开启桌面通知免打扰'}
            aria-pressed={dndEnabled}
            onClick={() => void handleToggleDnd()}
          >
            {dndEnabled ? (
              <BellOff size={15} strokeWidth={1.85} />
            ) : (
              <Bell size={15} strokeWidth={1.75} />
            )}
          </button>
        )}

        <button
          type="button"
          className="icon-btn titlebar-btn"
          title={`设置中心 (${settingsShortcut} · 含全局用量账本与上下文策略)`}
          aria-label={`打开设置中心 (${settingsShortcut})`}
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={15} strokeWidth={1.75} />
        </button>

        <span className="titlebar-divider" aria-hidden="true" />

        <button
          type="button"
          className={`icon-btn titlebar-btn ${!effectiveRightCollapsed ? 'is-active' : ''}`}
          title={rightToggleLabel}
          aria-label={rightToggleLabel}
          aria-pressed={!effectiveRightCollapsed}
          onClick={() => toggleRightCollapsed(hasProjects)}
        >
          <PanelRight size={15} strokeWidth={1.75} />
        </button>

        <button
          type="button"
          className={`icon-btn titlebar-btn ${pluginDockExpanded ? 'is-active' : ''}`}
          title={pluginToggleLabel}
          aria-label={pluginToggleLabel}
          aria-pressed={pluginDockExpanded}
          onClick={handleTogglePluginDock}
        >
          <Plug size={14} strokeWidth={1.8} />
        </button>
      </div>
    </header>
  )
}
