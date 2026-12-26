import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ArrowUpLeft, BookOpenCheck, Moon, Network, PanelLeft, PanelRight, Plug, Search, ShieldAlert, Sun } from 'lucide-react'
import {
  DEFAULT_SHORTCUT_SETTINGS,
  formatShortcutDisplay,
  sanitizeShortcutSettings
} from '@shared/shortcuts'
import { decodeApprovalCountSig, encodeApprovalCountSig } from '@shared/runtimeGuards'
import { parseWindowLaunchParams } from '@shared/windowParams'
import { BrandMark } from './BrandMark'
import { useChatStore } from '../stores/chatStore'
import { resolveEffectiveRightCollapsed, useLayoutStore } from '../stores/layoutStore'
import { usePluginDockStore } from '../stores/pluginDockStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import { useGlobalSearchStore } from '../utils/globalSearchStore'
import { isSideChatSession } from '../utils/chatSelectionHelpers'
import {
  resolveEffectiveColorMode,
  toggleEffectiveColorMode
} from '../utils/settingsHelpers'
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
    selectSession,
    settings,
    updateSettings,
    openOrchestrationModal,
    setRunbookModalOpen
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      selectSession: s.selectSession,
      settings: s.settings,
      updateSettings: s.updateSettings,
      openOrchestrationModal: s.openOrchestrationModal,
      setRunbookModalOpen: s.setRunbookModalOpen
    }))
  )
  const shortcuts = useMemo(
    () =>
      settings?.shortcuts ? sanitizeShortcutSettings(settings.shortcuts) : DEFAULT_SHORTCUT_SETTINGS,
    [settings?.shortcuts]
  )
  const pendingApprovalSig = useChatStore((s) => encodeApprovalCountSig(s.approvalsBySession))
  const {
    leftCollapsed,
    rightCollapsed,
    zeroProjectRightExpanded,
    remotePluginDockExpanded,
    toggleLeftCollapsed,
    toggleRightCollapsed,
    setRemotePluginDockExpanded
  } = useLayoutStore(
    useShallow((s) => ({
      leftCollapsed: s.leftCollapsed,
      rightCollapsed: s.rightCollapsed,
      zeroProjectRightExpanded: s.zeroProjectRightExpanded,
      remotePluginDockExpanded: s.remotePluginDockExpanded,
      toggleLeftCollapsed: s.toggleLeftCollapsed,
      toggleRightCollapsed: s.toggleRightCollapsed,
      setRemotePluginDockExpanded: s.setRemotePluginDockExpanded
    }))
  )
  const hasProjects = projects.length > 0
  const effectiveRightCollapsed = resolveEffectiveRightCollapsed(
    hasProjects,
    rightCollapsed,
    zeroProjectRightExpanded
  )
  const pluginDockCollapsed = usePluginDockStore((s) => s.dockSettings.collapsed)
  const setPluginDockCollapsed = usePluginDockStore((s) => s.setCollapsed)
  const caps = useRemoteCapabilities()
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

  const visibleSessions = useMemo(
    () => sessions.filter((s) => !isSideChatSession(s)),
    [sessions]
  )

  const pendingApprovals = useMemo(
    () =>
      selectTitleBarPendingApprovals({
        sessions: visibleSessions,
        approvalsBySession: decodeApprovalCountSig(pendingApprovalSig),
        activeSessionId,
        leftCollapsed
      }),
    [visibleSessions, pendingApprovalSig, activeSessionId, leftCollapsed]
  )

  const targetApprovalProjectName = useMemo(() => {
    if (!pendingApprovals.targetProjectId) return null
    return projects.find((p) => p.id === pendingApprovals.targetProjectId)?.name ?? null
  }, [projects, pendingApprovals.targetProjectId])

  const isRemotePluginRestricted = !caps.canUseLocalPluginWebview
  const targetPluginProjectId = selectedProjectId ?? activeSession?.projectId ?? null
  const activeWorkbenchTabId = useWorkbenchStore((s) =>
    targetPluginProjectId ? s.byProject[targetPluginProjectId]?.activeTabId ?? 'builtin:hub' : null
  )
  const ensureRightVisible = useLayoutStore((s) => s.ensureRightVisible)
  const pluginDockExpanded = targetPluginProjectId
    ? !effectiveRightCollapsed && activeWorkbenchTabId === 'builtin:plugins'
    : !effectiveRightCollapsed &&
      (isRemotePluginRestricted ? remotePluginDockExpanded : !pluginDockCollapsed)

  const handleTogglePluginDock = useCallback(() => {
    if (targetPluginProjectId) {
      if (!effectiveRightCollapsed && activeWorkbenchTabId === 'builtin:plugins') {
        useWorkbenchStore.getState().setActiveTab(targetPluginProjectId, 'builtin:hub')
      } else {
        ensureRightVisible()
        useWorkbenchStore.getState().setActiveTab(targetPluginProjectId, 'builtin:plugins')
      }
      return
    }
    if (isRemotePluginRestricted) {
      const nextExpanded = !(!effectiveRightCollapsed && remotePluginDockExpanded)
      if (nextExpanded) {
        ensureRightVisible()
      }
      setRemotePluginDockExpanded(nextExpanded)
      return
    }
    const nextExpanded = !(!effectiveRightCollapsed && !pluginDockCollapsed)
    if (nextExpanded) {
      ensureRightVisible()
    }
    void setPluginDockCollapsed(!nextExpanded)
  }, [
    targetPluginProjectId,
    effectiveRightCollapsed,
    activeWorkbenchTabId,
    ensureRightVisible,
    isRemotePluginRestricted,
    remotePluginDockExpanded,
    setRemotePluginDockExpanded,
    pluginDockCollapsed,
    setPluginDockCollapsed
  ])

  const handleCopyProjectPath = useCallback(async () => {
    if (!activeProject?.rootPath) return
    const targetPath = activeProject.rootPath
    const ok = await copyToClipboard(targetPath)
    pushToast({
      id: 'titlebar-copy-project-path',
      tone: ok ? 'success' : 'error',
      message: ok
        ? `已复制项目路径：${targetPath}`
        : '复制项目路径失败，请检查剪贴板权限',
      durationMs: ok ? 2200 : 3000
    })
  }, [activeProject])

  const leftShortcut = shortcuts.toggleLeftPane
    ? formatShortcutDisplay(shortcuts.toggleLeftPane, platformHint)
    : formatPrimaryShortcut('B', platformHint)
  const rightShortcut = shortcuts.toggleRightPane
    ? formatShortcutDisplay(shortcuts.toggleRightPane, platformHint)
    : formatPrimaryShortcut('J', platformHint)
  const pluginShortcut = shortcuts.togglePluginDock
    ? formatShortcutDisplay(shortcuts.togglePluginDock, platformHint)
    : formatAltShortcut('P', platformHint)

  const globalSearchShortcut = formatShortcutDisplay('Ctrl+Shift+F', platformHint)
  const globalSearchLabel = `跨会话全局搜索 (${globalSearchShortcut})`
  const openGlobalSearch = useGlobalSearchStore((s) => s.openModal)

  const leftToggleLabel = leftCollapsed
    ? `展开左侧项目栏 (${leftShortcut})`
    : `收起左侧项目栏 (${leftShortcut})`
  const rightToggleLabel = effectiveRightCollapsed
    ? `展开右侧工作台 (${rightShortcut})`
    : `收起右侧工作台 (${rightShortcut})`
  const pluginToggleLabel = pluginDockExpanded
    ? `收起全局插件栏 (${pluginShortcut})`
    : `展开全局插件栏 (${pluginShortcut})`

  const configuredColorMode = settings?.appearance?.colorMode
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
      : false
  )

  useEffect(() => {
    if (
      configuredColorMode !== 'system' ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return undefined
    }
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const sync = () => setSystemPrefersLight(mq.matches)
    sync()
    mq.addEventListener?.('change', sync)
    return () => mq.removeEventListener?.('change', sync)
  }, [configuredColorMode])

  const effectiveColorMode = resolveEffectiveColorMode(configuredColorMode, systemPrefersLight)
  const canToggleColorMode = caps.canModifyHostSettings
  const themeToggleLabel =
    effectiveColorMode === 'light' ? '切换为深色模式' : '切换为亮色模式'

  const handleToggleColorMode = useCallback(() => {
    if (!canToggleColorMode) return
    const nextMode = toggleEffectiveColorMode(configuredColorMode, systemPrefersLight)
    const baseAppearance = settings?.appearance ?? {
      colorMode: 'dark' as const,
      accentTheme: 'cobalt' as const,
      uiDensity: 'comfortable' as const,
      chatFontSize: 14,
      codeFontSize: 12.5
    }
    void updateSettings({
      appearance: {
        ...baseAppearance,
        colorMode: nextMode
      }
    }).catch(() => {})
  }, [canToggleColorMode, configuredColorMode, systemPrefersLight, settings?.appearance, updateSettings])

  return (
    <header className={`app-titlebar platform-${platformMode}`}>
      <div className="titlebar-left">
        <div className="titlebar-brand" title="Patchbay — 跨 Agent 编排与审阅工作台">
          <BrandMark size={20} className="brand-mark-svg" />
          <span className="brand-name">Patchbay</span>
        </div>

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

        {isSecondaryProjectWindow && (
          <div className="titlebar-secondary-context">
            <span
              className="detached-workbench-badge"
              title="当前为独立项目副窗口（关闭本窗口不会退出主窗口或中断后台任务）"
            >
              项目副窗
            </span>
            {activeProject && (
              <button
                type="button"
                className="breadcrumb-project ellipsis"
                title={`点击复制项目路径：${activeProject.rootPath}`}
                aria-label={`复制项目路径：${activeProject.name}`}
                onClick={() => void handleCopyProjectPath()}
              >
                {activeProject.name}
              </button>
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

        <button
          type="button"
          className="icon-btn titlebar-btn"
          title="多会话编排拓扑与聚合审阅台"
          aria-label="多会话编排拓扑与聚合审阅台"
          data-testid="titlebar-orchestration-btn"
          onClick={() => openOrchestrationModal(activeSessionId)}
        >
          <Network size={14} strokeWidth={1.85} />
        </button>

        <button
          type="button"
          className="icon-btn titlebar-btn"
          title="本地 Runbook 编排工作台"
          aria-label="本地 Runbook 编排工作台"
          data-testid="titlebar-runbooks-btn"
          onClick={() => setRunbookModalOpen(true)}
        >
          <BookOpenCheck size={14} strokeWidth={1.85} />
        </button>

        <button
          type="button"
          className="icon-btn titlebar-btn titlebar-search-btn"
          title={globalSearchLabel}
          aria-label={globalSearchLabel}
          data-testid="titlebar-global-search-btn"
          onClick={() => openGlobalSearch()}
        >
          <Search size={14} strokeWidth={1.85} />
        </button>

        {canToggleColorMode && (
          <button
            type="button"
            className="icon-btn titlebar-btn"
            title={themeToggleLabel}
            aria-label={themeToggleLabel}
            data-testid="titlebar-theme-toggle-btn"
            onClick={handleToggleColorMode}
          >
            {effectiveColorMode === 'light' ? (
              <Moon size={14} strokeWidth={1.85} />
            ) : (
              <Sun size={14} strokeWidth={1.85} />
            )}
          </button>
        )}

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
