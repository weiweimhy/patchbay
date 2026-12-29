import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { AlertTriangle, Loader2, RotateCcw, X } from 'lucide-react'
import type { WsConnectionState } from '@shared/gateway'
import { DEFAULT_SHORTCUT_SETTINGS } from '@shared/shortcuts'
import { resolveEffectiveColorMode } from './utils/settingsHelpers'
import {
  APP_UPDATE_STARTUP_DELAY_MS,
  startAppUpdateAutoCheckScheduler
} from './utils/appUpdateUiHelpers'
import { isSecondaryWindowParams, parseWindowLaunchParams } from '@shared/windowParams'
import { ConfirmDialogHost } from './components/ConfirmDialogHost'
import { ContextMenuHost } from './components/ContextMenuHost'
import { LazyViewFallback } from './components/LazyViewFallback'
import { RootErrorBoundary } from './components/RootErrorBoundary'
import { StatusBar } from './components/StatusBar'
import { TitleBar } from './components/TitleBar'
import { ToastHost } from './components/ToastHost'
const LeftSidebar = lazy(() =>
  import('./components/LeftSidebar').then((m) => ({
    default: m.LeftSidebar
  }))
)
const ChatPane = lazy(() =>
  import('./components/ChatPane').then((m) => ({
    default: m.ChatPane
  }))
)
const RemoteHostConnectView = lazy(() =>
  import('./components/RemoteHostConnectView').then((m) => ({
    default: m.RemoteHostConnectView
  }))
)
const RemoteHostStatusBar = lazy(() =>
  import('./components/RemoteHostConnectView').then((m) => ({
    default: m.RemoteHostStatusBar
  }))
)
import type { StoredMobileCredential } from './mobile/mobileCredentials'
import {
  detectInitialMobileLock,
  MOBILE_BREAKPOINT_PX,
  shouldUseMobileView,
  type ViewportViewOverride
} from './mobile/mobileViewport'
const RemotePairingGate = lazy(() =>
  import('./mobile/RemotePairingGate').then((m) => ({
    default: m.RemotePairingGate
  }))
)
import {
  clearGlobalTerminalBuffers,
  dispatchGlobalTerminalEvent,
  terminalBuffers
} from './utils/terminalEventBus'
import {
  createVcsLiveSyncController,
  type VcsLiveSyncController
} from './utils/vcsLiveSync'
import {
  resolveSessionWorktreeAutoFollow,
  type SessionWorktreeSyncCursor
} from './utils/worktreeHelpers'

const CliHistoryImportModal = lazy(() =>
  import('./components/CliHistoryImportModal').then((m) => ({
    default: m.CliHistoryImportModal
  }))
)
const DetachedWorkbenchShell = lazy(() =>
  import('./components/DetachedWorkbenchShell').then((m) => ({
    default: m.DetachedWorkbenchShell
  }))
)
const GlobalSessionSearchModal = lazy(() =>
  import('./components/GlobalSessionSearchModal').then((m) => ({
    default: m.GlobalSessionSearchModal
  }))
)
const OnboardingWizardModal = lazy(() =>
  import('./components/OnboardingWizardModal').then((m) => ({
    default: m.OnboardingWizardModal
  }))
)
const RightWorkbench = lazy(() =>
  import('./components/RightWorkbench').then((m) => ({
    default: m.RightWorkbench
  }))
)
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({
    default: m.SettingsModal
  }))
)
const AppUpdateModal = lazy(() =>
  import('./components/AppUpdateModal').then((m) => ({
    default: m.AppUpdateModal
  }))
)
const UsageReportModal = lazy(() =>
  import('./components/UsageReportModal').then((m) => ({
    default: m.UsageReportModal
  }))
)
const OrchestrationTopologyModal = lazy(() =>
  import('./components/orchestration/OrchestrationTopologyModal').then((m) => ({
    default: m.OrchestrationTopologyModal
  }))
)
const RunbookCenterModal = lazy(() =>
  import('./components/orchestration/RunbookCenterModal').then((m) => ({
    default: m.RunbookCenterModal
  }))
)
const WorktreeManagerModal = lazy(() =>
  import('./components/WorktreeManagerModal').then((m) => ({
    default: m.WorktreeManagerModal
  }))
)
const CreateWorktreeDialog = lazy(() =>
  import('./components/CreateWorktreeDialog').then((m) => ({
    default: m.CreateWorktreeDialog
  }))
)
const MobilePwaShell = lazy(() =>
  import('./mobile/MobilePwaShell').then((m) => ({
    default: m.MobilePwaShell
  }))
)
import { classifyMarkdownHref, openExternalHref } from './hooks/markdownLink'
import { useChatStore } from './stores/chatStore'
import { useDialogStore } from './stores/dialogStore'
import { pushToast } from './stores/toastStore'
import {
  LEFT_MAX_WIDTH,
  LEFT_MIN_WIDTH,
  resolveEffectiveRightCollapsed,
  RIGHT_MIN_WIDTH,
  useLayoutStore
} from './stores/layoutStore'
import { usePluginDockStore } from './stores/pluginDockStore'
import { useRemoteCapabilities, useRemoteHostStore } from './stores/remoteHostStore'
import { useWorkbenchStore } from './stores/workbenchStore'
import { useHandoffStore } from './stores/handoffStore'
import { useWorkspaceStore } from './stores/workspaceStore'
import { quickEditLifecycle } from './stores/quickEditLifecycle'
import { useSideChatStore } from './utils/sideChatStore'
import { SessionEventBatcher } from './utils/sessionEventBatcher'
import { startRendererPerformanceGuards } from './utils/rendererDiagnostics'
import {
  getActiveTransport,
  hasLocalIpcBridge,
  reportLocalActiveSession,
  subscribeTransportChange,
  transport
} from './transport/ElectronIpcTransport'
import { WebSocketTransport } from './transport/WebSocketTransport'
import {
  computeEffectivePaneWidths,
  computeMaxDraggablePaneWidth,
  computeResizerKeyAction,
  resolveGlobalShortcut,
  resolveTerminalToggleTransition
} from './utils/layoutClamp'
import { playDesktopNotificationSound } from './utils/desktopSound'
import {
  filterVisibleInterruptedSessions,
  formatInterruptedRecoverySummary
} from './utils/chatPaneHelpers'
import { hasBlockingModalOpen as checkBlockingModalOpen } from './utils/modalOverlay'
import { formatSnapshotSyncReason } from './utils/remoteHostHelpers'
import { diffReviewCommentsStore } from './utils/diffReviewCommentsStore'
import { useGlobalSearchStore } from './utils/globalSearchStore'
import { SessionSubagentPoller } from './hooks/useSessionActivity'

function hasBlockingModalOpen(): boolean {
  const ws = useWorkspaceStore.getState()
  return checkBlockingModalOpen({
    extraOpen:
      Boolean(useDialogStore.getState().active) ||
      useGlobalSearchStore.getState().open ||
      ws.settingsOpen ||
      ws.usageReportOpen ||
      ws.cliHistoryImportOpen ||
      ws.orchestrationModalOpen ||
      ws.runbookModalOpen ||
      Boolean(ws.worktreeManagerProjectId) ||
      Boolean(ws.worktreeDialogRequest) ||
      useRemoteHostStore.getState().connectViewOpen
  })
}

function readViewportWidth(): number {
  if (typeof window === 'undefined') return 1280
  return window.innerWidth || 1280
}

function readLocationSearch(): string {
  if (typeof window === 'undefined') return ''
  return window.location?.search ?? ''
}

function detectStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false
  const standaloneDisplay = Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches)
  const iosStandalone = Boolean(
    typeof navigator !== 'undefined' &&
      (navigator as Navigator & { standalone?: boolean }).standalone
  )
  return standaloneDisplay || iosStandalone
}

function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false
  const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
  const touchPoints =
    typeof navigator !== 'undefined' && typeof navigator.maxTouchPoints === 'number'
      ? navigator.maxTouchPoints > 0
      : false
  return coarse || touchPoints
}

interface WorkspaceRuntimeViewProps {
  isLocalElectron: boolean
  browserConnectionState: WsConnectionState | null
  browserCredential?: StoredMobileCredential | null
  onBrowserRetryReconnect?: () => Promise<void> | void
  onSignOut?: () => void
}

const WorkspaceRuntimeView: React.FC<WorkspaceRuntimeViewProps> = ({
  isLocalElectron,
  browserConnectionState,
  browserCredential = null,
  onBrowserRetryReconnect,
  onSignOut
}) => {
  const bootstrap = useWorkspaceStore((s) => s.bootstrap)
  const refreshWorkspace = useWorkspaceStore((s) => s.refreshWorkspace)
  const selectSession = useWorkspaceStore((s) => s.selectSession)
  const interruptedSessions = useWorkspaceStore((s) => s.interruptedSessions)
  const dismissedInterruptedIds = useWorkspaceStore((s) => s.dismissedInterruptedIds)
  const dismissInterruptedSessions = useWorkspaceStore((s) => s.dismissInterruptedSessions)
  const activeSessionId = useWorkspaceStore((s) => s.activeSessionId)
  const selectedProjectId = useWorkspaceStore((s) => s.selectedProjectId)
  const workspaceSessions = useWorkspaceStore((s) => s.sessions)
  const selectedProjectWorktrees = useWorkspaceStore((s) =>
    selectedProjectId ? s.worktreesByProject[selectedProjectId] : undefined
  )
  const selectedWorktreePath = useWorkbenchStore((s) =>
    selectedProjectId ? s.selectedWorktreeByProject[selectedProjectId] ?? null : null
  )
  const appSettings = useWorkspaceStore((s) => s.settings)
  const workspaceProjects = useWorkspaceStore((s) => s.projects)
  const hasProjects = workspaceProjects.length > 0
  const onboardingOpen = useWorkspaceStore((s) => s.onboardingOpen)
  const settingsOpen = useWorkspaceStore((s) => s.settingsOpen)
  const updateModalOpen = useWorkspaceStore((s) => s.updateModalOpen)
  const usageReportOpen = useWorkspaceStore((s) => s.usageReportOpen)
  const cliHistoryImportOpen = useWorkspaceStore((s) => s.cliHistoryImportOpen)
  const orchestrationModalOpen = useWorkspaceStore((s) => s.orchestrationModalOpen)
  const runbookModalOpen = useWorkspaceStore((s) => s.runbookModalOpen)
  const worktreeManagerProjectId = useWorkspaceStore((s) => s.worktreeManagerProjectId)
  const closeWorktreeManager = useWorkspaceStore((s) => s.closeWorktreeManager)
  const worktreeDialogRequest = useWorkspaceStore((s) => s.worktreeDialogRequest)
  const closeWorktreeDialog = useWorkspaceStore((s) => s.closeWorktreeDialog)
  const globalSearchOpen = useGlobalSearchStore((s) => s.open)
  const [recoveringInterrupted, setRecoveringInterrupted] = useState(false)

  const worktreeManagerProject = useMemo(
    () =>
      worktreeManagerProjectId
        ? workspaceProjects.find((p) => p.id === worktreeManagerProjectId) ?? null
        : null,
    [workspaceProjects, worktreeManagerProjectId]
  )

  // On-demand lightweight Git worktree fetch for Git projects only (zero calls for SVN/none)
  useEffect(() => {
    const ws = useWorkspaceStore.getState()
    for (const p of workspaceProjects) {
      if (p.vcsType !== 'git' || p.rootPathMissing) continue
      if (ws.worktreesByProject[p.id] !== undefined || ws.worktreeLoadingByProject[p.id]) continue
      void ws.refreshProjectWorktrees(p.id, { includeStatus: false }).catch(() => undefined)
    }
  }, [workspaceProjects])

  // Pause infinite CSS animations when hidden & report renderer long tasks
  useEffect(() => startRendererPerformanceGuards(), [])

  // Apply appearance & workbench preferences from persisted settings globally
  useEffect(() => {
    if (typeof document === 'undefined' || !appSettings) return
    const root = document.documentElement
    const appearance = appSettings.appearance
    const applyTheme = () => {
      if (!appearance) return
      const effectiveTheme = resolveEffectiveColorMode(appearance.colorMode)
      root.dataset.theme = effectiveTheme
      root.dataset.colorMode = appearance.colorMode ?? 'dark'
      root.style.colorScheme = effectiveTheme
      root.dataset.accent = appearance.accentTheme
      root.dataset.density = appearance.uiDensity
      root.style.setProperty('--chat-font-size', `${appearance.chatFontSize}px`)
      root.style.setProperty('--code-font-size', `${appearance.codeFontSize}px`)
    }
    applyTheme()

    const wb = appSettings.workbench
    if (wb) {
      useWorkbenchStore.getState().setEditorPrefs({
        editorLineWrap: wb.diffLineWrap,
        diffCollapseUnchanged: wb.diffCollapseUnchanged
      })
    }

    if (
      appearance?.colorMode === 'system' &&
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
      const mq = window.matchMedia('(prefers-color-scheme: light)')
      const onChange = () => applyTheme()
      mq.addEventListener?.('change', onChange)
      return () => mq.removeEventListener?.('change', onChange)
    }
    return undefined
  }, [appSettings])
  const handleEnvelopes = useChatStore((s) => s.handleEnvelopes)
  const applySnapshotSync = useChatStore((s) => s.applySnapshotSync)
  const sessionEventBatcherRef = useRef<SessionEventBatcher | null>(null)

  const remoteMode = useRemoteHostStore((s) => s.mode)
  const remoteConnectViewOpen = useRemoteHostStore((s) => s.connectViewOpen)
  const desktopConnectionState = useRemoteHostStore((s) => s.connectionState)
  const setBrowserConnectionState = useRemoteHostStore((s) => s.setBrowserConnectionState)
  const caps = useRemoteCapabilities()

  const hasAppSettings = Boolean(appSettings)
  const autoCheckUpdatesEnabled = appSettings?.updates?.autoCheckEnabled !== false
  const includePrereleaseUpdates = appSettings?.updates?.includePrerelease === true
  const hasScheduledInitialUpdateCheckRef = useRef(false)

  // Delayed + periodic + focus/online silent GitHub Releases update check on desktop local host
  // (2h core cooldown + 10m error backoff; silent on failure).
  // Remote clients and disabled auto-check windows only pull the host's cached status read-only.
  useEffect(() => {
    if (!hasAppSettings) return
    const ws = useWorkspaceStore.getState()
    if (caps.isRemote || !isLocalElectron) {
      void ws.refreshAppUpdateStatus()
      return startAppUpdateAutoCheckScheduler({
        mode: 'refresh-only',
        onAutoCheck: () => undefined,
        onRefreshStatus: () => {
          void useWorkspaceStore.getState().refreshAppUpdateStatus().catch(() => undefined)
        }
      })
    }
    void ws.refreshAppUpdateStatus()
    void ws.refreshAppUpdateDownloadState()
    if (!autoCheckUpdatesEnabled) {
      return startAppUpdateAutoCheckScheduler({
        mode: 'refresh-only',
        onAutoCheck: () => undefined,
        onRefreshStatus: () => {
          void useWorkspaceStore.getState().refreshAppUpdateStatus().catch(() => undefined)
        }
      })
    }
    const initialDelayMs = hasScheduledInitialUpdateCheckRef.current
      ? 0
      : APP_UPDATE_STARTUP_DELAY_MS
    hasScheduledInitialUpdateCheckRef.current = true
    return startAppUpdateAutoCheckScheduler({
      mode: 'auto',
      initialDelayMs,
      onAutoCheck: ({ force }) => {
        void useWorkspaceStore
          .getState()
          .checkAppUpdates({ force })
          .catch(() => undefined)
      },
      onRefreshStatus: () => {
        void useWorkspaceStore.getState().refreshAppUpdateStatus().catch(() => undefined)
      },
      shouldForceOnOnline: () => {
        const status = useWorkspaceStore.getState().appUpdate?.status
        return !status || status === 'error'
      }
    })
  }, [
    autoCheckUpdatesEnabled,
    includePrereleaseUpdates,
    hasAppSettings,
    caps.isRemote,
    isLocalElectron
  ])

  // Plugins are embedded inside RightWorkbench (Plugins view), so no standalone 4th rail occupies app-shell width
  const pluginDockWidth = 0

  const {
    leftWidth,
    rightWidth,
    leftCollapsed,
    rightCollapsed,
    zeroProjectRightExpanded,
    isResizing,
    setLeftWidth,
    setRightWidth,
    resetLeftWidth,
    resetRightWidth,
    toggleLeftCollapsed,
    toggleRightCollapsed,
    ensureRightVisible,
    setResizing,
    setRemotePluginDockExpanded
  } = useLayoutStore(
    useShallow((s) => ({
      leftWidth: s.leftWidth,
      rightWidth: s.rightWidth,
      leftCollapsed: s.leftCollapsed,
      rightCollapsed: s.rightCollapsed,
      zeroProjectRightExpanded: s.zeroProjectRightExpanded,
      isResizing: s.isResizing,
      setLeftWidth: s.setLeftWidth,
      setRightWidth: s.setRightWidth,
      resetLeftWidth: s.resetLeftWidth,
      resetRightWidth: s.resetRightWidth,
      toggleLeftCollapsed: s.toggleLeftCollapsed,
      toggleRightCollapsed: s.toggleRightCollapsed,
      ensureRightVisible: s.ensureRightVisible,
      setResizing: s.setResizing,
      setRemotePluginDockExpanded: s.setRemotePluginDockExpanded
    }))
  )

  const effectiveRightCollapsed = resolveEffectiveRightCollapsed(
    hasProjects,
    rightCollapsed,
    zeroProjectRightExpanded
  )
  const [hasOpenedRightWorkbench, setHasOpenedRightWorkbench] = useState(
    () => !effectiveRightCollapsed
  )
  useEffect(() => {
    if (!effectiveRightCollapsed) {
      setHasOpenedRightWorkbench(true)
    }
  }, [effectiveRightCollapsed])

  const [resizingPane, setResizingPane] = useState<'left' | 'right' | null>(null)
  const dragStateRef = useRef<{
    pane: 'left' | 'right'
    startX: number
    startWidth: number
    lastWidth: number
    maxWidth: number
  } | null>(null)

  const [viewportWidth, setViewportWidth] = useState<number>(readViewportWidth)
  const launchParams = useMemo(() => parseWindowLaunchParams(readLocationSearch()), [])
  const isSecondaryWindow = isLocalElectron && isSecondaryWindowParams(launchParams)
  const isDetachedWorkbench = isLocalElectron && launchParams.windowRole === 'workbench'

  // Primary-window Quick Edit unsaved-draft close guard:
  // 1) Main-process async close/quit preflight (save/discard/cancel + reveal when hidden in tray)
  // 2) Synchronous `beforeunload` fallback for reloads / browser tabs (bypassed once approved)
  useEffect(() => {
    if (isSecondaryWindow || isDetachedWorkbench) return undefined
    const unbindElectron = isLocalElectron
      ? quickEditLifecycle.bindElectronAppCloseGuard()
      : () => {}
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      quickEditLifecycle.handleBeforeUnload(event)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      unbindElectron()
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [isLocalElectron, isSecondaryWindow, isDetachedWorkbench])
  const [stickyMobileLock] = useState<boolean>(() =>
    isSecondaryWindow
      ? false
      : detectInitialMobileLock({
          hasLocalIpc: isLocalElectron,
          viewportWidth: readViewportWidth(),
          search: readLocationSearch(),
          isStandalonePwa: detectStandalonePwa(),
          isCoarsePointer: detectCoarsePointer()
        })
  )
  const [manualOverride, setManualOverride] = useState<ViewportViewOverride>(null)
  const [mobileSyncNotice, setMobileSyncNotice] = useState<string | null>(null)
  const mobileSyncTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setViewportWidth(readViewportWidth())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const isRemotePluginRestricted = !caps.canUseLocalPluginWebview
  // Plugins are embedded inside RightWorkbench (Plugins view), so no standalone 4th rail occupies app-shell width
  const pluginDockExpanded = false
  const pluginRailVisible = false

  const useMobileLayout = isSecondaryWindow
    ? false
    : shouldUseMobileView({
        hasLocalIpc: isLocalElectron,
        viewportWidth,
        search: readLocationSearch(),
        manualOverride,
        stickyMobileLock
      })

  // Global fallback: any unhandled external web/mailto `<a href>` click anywhere in the app opens in OS default browser
  useEffect(() => {
    const onGlobalExternalLinkClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return
      const targetEl =
        e.target instanceof Element
          ? e.target
          : (e.target as Node | null)?.parentElement ?? null
      const anchor = targetEl?.closest?.('a[href]') ?? null
      const href = anchor?.getAttribute('href')
      if (!href) return
      const classified = classifyMarkdownHref(href)
      if (classified.kind !== 'external' && classified.kind !== 'mailto') return
      e.preventDefault()
      openExternalHref(classified.target)
    }
    document.addEventListener('click', onGlobalExternalLinkClick)
    return () => document.removeEventListener('click', onGlobalExternalLinkClick)
  }, [])

  // Global IDE-grade keyboard shortcuts with IME, repeat, modal-stack, and xterm terminal protection
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (useMobileLayout) return
      const target =
        (e.target as HTMLElement | null) ??
        (typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null)
      const inTerminal = Boolean(target?.closest?.('.xterm'))
      const configuredShortcuts =
        useWorkspaceStore.getState().settings?.shortcuts ?? DEFAULT_SHORTCUT_SETTINGS
      const action = resolveGlobalShortcut({
        key: e.key,
        code: e.code,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        isComposing: e.isComposing,
        repeat: e.repeat,
        inTerminal,
        modalBlocked: hasBlockingModalOpen(),
        shortcuts: configuredShortcuts
      })
      if (!action) return

      if (isDetachedWorkbench) {
        if (
          action === 'focus-workbench-files' ||
          action === 'focus-workbench-vcs' ||
          action === 'focus-workbench-diff' ||
          action === 'focus-workbench-terminal'
        ) {
          e.preventDefault()
          const ws = useWorkspaceStore.getState()
          const targetProjectId = ws.selectedProjectId ?? launchParams.projectId
          if (targetProjectId) {
            const tabId =
              action === 'focus-workbench-files'
                ? 'builtin:files'
                : action === 'focus-workbench-vcs'
                  ? 'builtin:vcs'
                  : action === 'focus-workbench-diff'
                    ? 'builtin:diff'
                    : 'builtin:terminal'
            useWorkbenchStore.getState().setActiveTab(targetProjectId, tabId)
          }
        }
        return
      }

      if (action === 'open-global-search' && Boolean(target?.closest?.('.terminal-panel'))) {
        return
      }

      e.preventDefault()

      const resolveTargetProjectId = (): string | null => {
        const ws = useWorkspaceStore.getState()
        const activeSession = ws.sessions.find((s) => s.id === ws.activeSessionId) ?? null
        return ws.selectedProjectId ?? activeSession?.projectId ?? null
      }

      if (action === 'open-global-search') {
        e.stopPropagation()
        useGlobalSearchStore.getState().openModal()
      } else if (action === 'toggle-left') {
        toggleLeftCollapsed()
      } else if (action === 'toggle-terminal') {
        const wsHasProjects = useWorkspaceStore.getState().projects.length > 0
        const projectId = resolveTargetProjectId()
        const activeTabId = projectId
          ? useWorkbenchStore.getState().byProject[projectId]?.activeTabId ?? 'builtin:files'
          : null
        const layoutState = useLayoutStore.getState()
        const currentRightCollapsed = resolveEffectiveRightCollapsed(
          wsHasProjects,
          layoutState.rightCollapsed,
          layoutState.zeroProjectRightExpanded
        )
        const transition = resolveTerminalToggleTransition({
          rightCollapsed: currentRightCollapsed,
          activeTabId,
          hasProject: Boolean(projectId)
        })
        if (transition === 'open-terminal' && projectId) {
          ensureRightVisible()
          useWorkbenchStore.getState().setActiveTab(projectId, 'builtin:terminal')
        } else if (transition === 'expand-right') {
          ensureRightVisible()
        } else {
          toggleRightCollapsed(wsHasProjects)
        }
      } else if (action === 'toggle-right') {
        const wsHasProjects = useWorkspaceStore.getState().projects.length > 0
        toggleRightCollapsed(wsHasProjects)
      } else if (action === 'open-settings') {
        useWorkspaceStore.getState().setSettingsOpen(true)
      } else if (action === 'focus-sidebar-search') {
        if (useLayoutStore.getState().leftCollapsed) {
          useLayoutStore.getState().toggleLeftCollapsed()
        }
        window.requestAnimationFrame(() => {
          const searchEl = document.querySelector<HTMLInputElement>('[data-sidebar-search="1"]')
          searchEl?.focus()
          searchEl?.select()
        })
      } else if (action === 'toggle-plugin-dock') {
        const projectId = resolveTargetProjectId()
        const layoutState = useLayoutStore.getState()
        const wsHasProjects = useWorkspaceStore.getState().projects.length > 0
        const isCollapsed = resolveEffectiveRightCollapsed(
          wsHasProjects,
          layoutState.rightCollapsed,
          layoutState.zeroProjectRightExpanded
        )
        if (projectId) {
          const curTabId =
            useWorkbenchStore.getState().byProject[projectId]?.activeTabId ?? 'builtin:hub'
          if (!isCollapsed && curTabId === 'builtin:plugins') {
            useWorkbenchStore.getState().setActiveTab(projectId, 'builtin:hub')
          } else {
            ensureRightVisible()
            useWorkbenchStore.getState().setActiveTab(projectId, 'builtin:plugins')
          }
        } else if (isRemotePluginRestricted) {
          const nextExpanded = !(!isCollapsed && layoutState.remotePluginDockExpanded)
          if (nextExpanded) {
            ensureRightVisible()
          }
          setRemotePluginDockExpanded(nextExpanded)
        } else {
          const dock = usePluginDockStore.getState()
          const nextExpanded = !(!isCollapsed && !dock.dockSettings.collapsed)
          if (nextExpanded) {
            ensureRightVisible()
          }
          void dock.setCollapsed(!nextExpanded)
        }
      } else if (
        action === 'focus-workbench-files' ||
        action === 'focus-workbench-vcs' ||
        action === 'focus-workbench-diff' ||
        action === 'focus-workbench-terminal'
      ) {
        ensureRightVisible()
        const projectId = resolveTargetProjectId()
        if (projectId) {
          const tabId =
            action === 'focus-workbench-files'
              ? 'builtin:files'
              : action === 'focus-workbench-vcs'
                ? 'builtin:vcs'
                : action === 'focus-workbench-diff'
                  ? 'builtin:diff'
                  : 'builtin:terminal'
          useWorkbenchStore.getState().setActiveTab(projectId, tabId)
        }
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [
    useMobileLayout,
    isDetachedWorkbench,
    launchParams.projectId,
    isRemotePluginRestricted,
    toggleLeftCollapsed,
    toggleRightCollapsed,
    ensureRightVisible,
    setRemotePluginDockExpanded
  ])

  useEffect(() => {
    if (!resizingPane) return
    const clampDragWidth = (drag: NonNullable<typeof dragStateRef.current>, raw: number): number => {
      const minW = drag.pane === 'left' ? LEFT_MIN_WIDTH : RIGHT_MIN_WIDTH
      return Math.min(drag.maxWidth, Math.max(minW, Math.round(raw)))
    }
    const onMove = (e: MouseEvent) => {
      const drag = dragStateRef.current
      if (!drag) return
      const rawNext =
        drag.pane === 'left'
          ? drag.startWidth + (e.clientX - drag.startX)
          : drag.startWidth + (drag.startX - e.clientX)
      const next = clampDragWidth(drag, rawNext)
      drag.lastWidth = next
      if (drag.pane === 'left') {
        setLeftWidth(next, false)
      } else {
        setRightWidth(next, false)
      }
    }
    const finishDrag = (clientX?: number) => {
      const drag = dragStateRef.current
      if (drag) {
        const rawFinal =
          typeof clientX === 'number'
            ? drag.pane === 'left'
              ? drag.startWidth + (clientX - drag.startX)
              : drag.startWidth + (drag.startX - clientX)
            : drag.lastWidth
        const finalWidth = clampDragWidth(drag, rawFinal)
        if (drag.pane === 'left') {
          setLeftWidth(finalWidth, true)
        } else {
          setRightWidth(finalWidth, true)
        }
      }
      dragStateRef.current = null
      setResizingPane(null)
      setResizing(false)
    }
    const onUp = (e: MouseEvent) => finishDrag(e.clientX)
    const onBlur = () => finishDrag()

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onBlur)
      dragStateRef.current = null
      setResizing(false)
    }
  }, [resizingPane, setLeftWidth, setRightWidth, setResizing])

  useEffect(() => {
    if (!isLocalElectron) {
      setBrowserConnectionState(browserConnectionState)
    }
  }, [isLocalElectron, browserConnectionState, setBrowserConnectionState])

  const effectiveMode = isLocalElectron ? remoteMode : 'remote-ws'
  const effectiveConnectionState = isLocalElectron
    ? desktopConnectionState
    : browserConnectionState
  const isVcsConnectionReady =
    effectiveMode === 'local-ipc' || effectiveConnectionState?.status === 'connected'
  const isVcsConnectionReadyRef = useRef(isVcsConnectionReady)
  isVcsConnectionReadyRef.current = isVcsConnectionReady
  const vcsLiveSyncRef = useRef<VcsLiveSyncController | null>(null)
  const collapsedSessionWtCursorRef = useRef<SessionWorktreeSyncCursor | null>(null)

  const selectedScopedSession = useMemo(
    () =>
      selectedProjectId && activeSessionId
        ? workspaceSessions.find(
            (s) => s.id === activeSessionId && s.projectId === selectedProjectId
          ) ?? null
        : null,
    [workspaceSessions, activeSessionId, selectedProjectId]
  )

  // Keep selected worktree aligned with the active session even when RightWorkbench is collapsed
  useEffect(() => {
    if (hasOpenedRightWorkbench) {
      collapsedSessionWtCursorRef.current = null
      return
    }
    const decision = resolveSessionWorktreeAutoFollow({
      projectId: selectedProjectId,
      scopedSession: selectedScopedSession,
      projectWorktrees: selectedProjectWorktrees,
      lastSynced: collapsedSessionWtCursorRef.current
    })
    collapsedSessionWtCursorRef.current = decision.nextLastSynced
    if (decision.shouldSync && selectedProjectId) {
      useWorkbenchStore.getState().setSelectedWorktree(selectedProjectId, decision.nextWorktreePath)
    }
  }, [hasOpenedRightWorkbench, selectedProjectId, selectedScopedSession, selectedProjectWorktrees])

  // Global VCS & Worktree live sync (focus/visibility, agent/terminal events, adaptive visible polling)
  useEffect(() => {
    const controller = createVcsLiveSyncController({
      getSelectedProjectId: () => useWorkspaceStore.getState().selectedProjectId,
      getProjects: () => useWorkspaceStore.getState().projects,
      getSessions: () => useWorkspaceStore.getState().sessions,
      isConnectionReady: () => isVcsConnectionReadyRef.current,
      isDocumentVisible: () =>
        typeof document === 'undefined' || document.visibilityState === 'visible',
      refreshVcsStatus: (projectId) =>
        useWorkbenchStore.getState().refreshVcsStatusSilently(projectId),
      refreshProjectWorktrees: (projectId, options) =>
        useWorkspaceStore.getState().refreshProjectWorktrees(projectId, options)
    })
    vcsLiveSyncRef.current = controller
    controller.start()

    const handleFocus = () => {
      controller.notifyFocusOrVisible()
    }
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        controller.notifyFocusOrVisible()
      } else {
        controller.notifyVisibilityHidden()
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleFocus)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleFocus)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
      controller.dispose()
      if (vcsLiveSyncRef.current === controller) {
        vcsLiveSyncRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    vcsLiveSyncRef.current?.notifyScopeChanged()
  }, [selectedProjectId, selectedWorktreePath, isVcsConnectionReady, workspaceProjects.length])

  const effectiveLayout = useMemo(
    () =>
      computeEffectivePaneWidths({
        viewportWidth,
        leftWidth,
        rightWidth,
        leftCollapsed,
        rightCollapsed: effectiveRightCollapsed,
        pluginDockExpanded,
        pluginDockWidth,
        hasPluginDockResizer: !isRemotePluginRestricted,
        pluginRailVisible
      }),
    [
      viewportWidth,
      leftWidth,
      rightWidth,
      leftCollapsed,
      effectiveRightCollapsed,
      pluginDockExpanded,
      pluginDockWidth,
      isRemotePluginRestricted,
      pluginRailVisible
    ]
  )

  const maxLeftDraggableWidth = useMemo(
    () =>
      computeMaxDraggablePaneWidth({
        pane: 'left',
        viewportWidth,
        leftWidth,
        rightWidth,
        leftCollapsed,
        rightCollapsed: effectiveRightCollapsed,
        pluginDockExpanded,
        pluginDockWidth,
        hasPluginDockResizer: !isRemotePluginRestricted,
        pluginRailVisible,
        minWidth: LEFT_MIN_WIDTH,
        maxWidth: LEFT_MAX_WIDTH
      }),
    [
      viewportWidth,
      leftWidth,
      rightWidth,
      leftCollapsed,
      effectiveRightCollapsed,
      pluginDockExpanded,
      pluginDockWidth,
      isRemotePluginRestricted,
      pluginRailVisible
    ]
  )

  const maxRightDraggableWidth = useMemo(
    () =>
      computeMaxDraggablePaneWidth({
        pane: 'right',
        viewportWidth,
        leftWidth,
        rightWidth,
        leftCollapsed,
        rightCollapsed: effectiveRightCollapsed,
        pluginDockExpanded,
        pluginDockWidth,
        hasPluginDockResizer: !isRemotePluginRestricted,
        pluginRailVisible,
        minWidth: RIGHT_MIN_WIDTH
      }),
    [
      viewportWidth,
      leftWidth,
      rightWidth,
      leftCollapsed,
      effectiveRightCollapsed,
      pluginDockExpanded,
      pluginDockWidth,
      isRemotePluginRestricted,
      pluginRailVisible
    ]
  )

  const startResize = (pane: 'left' | 'right', e: React.MouseEvent) => {
    e.preventDefault()
    const currentWidth = pane === 'left' ? effectiveLayout.leftWidth : effectiveLayout.rightWidth
    const maxWidth = pane === 'left' ? maxLeftDraggableWidth : maxRightDraggableWidth
    dragStateRef.current = {
      pane,
      startX: e.clientX,
      startWidth: currentWidth,
      lastWidth: currentWidth,
      maxWidth
    }
    setResizingPane(pane)
    setResizing(true)
  }

  const handleResizerKeyDown = (pane: 'left' | 'right', e: React.KeyboardEvent<HTMLDivElement>) => {
    const action = computeResizerKeyAction(pane, e.key, e.shiftKey)
    if (!action) return
    e.preventDefault()
    if (action.type === 'reset') {
      if (pane === 'left') resetLeftWidth()
      else resetRightWidth()
      return
    }
    if (pane === 'left') {
      const next = Math.min(maxLeftDraggableWidth, effectiveLayout.leftWidth + action.delta)
      setLeftWidth(next, true)
    } else {
      const next = Math.min(maxRightDraggableWidth, effectiveLayout.rightWidth + action.delta)
      setRightWidth(next, true)
    }
  }

  useEffect(() => {
    let cancelled = false
    void bootstrap({
      suppressOnboarding: isSecondaryWindow,
      initialProjectId: launchParams.projectId,
      initialSessionId: launchParams.sessionId
    }).then(async () => {
      if (cancelled) return
      const ws = useWorkspaceStore.getState()
      // Proactively discover available CLI models in background so HomeStage / Composer / Settings
      // show real model options immediately without waiting for the first chat turn.
      if (!isDetachedWorkbench) {
        const chatStore = useChatStore.getState()
        if (!ws.probe || ws.probe.agy.available) {
          void chatStore.loadEngineModels('agy')
        }
        if (!ws.probe || ws.probe.codex.available) {
          void chatStore.loadEngineModels('codex')
        }
        if (ws.probe?.workbuddy?.available) {
          void chatStore.loadEngineModels('workbuddy')
        }
      }
      const targetProjectId =
        launchParams.projectId && ws.projects.some((p) => p.id === launchParams.projectId)
          ? launchParams.projectId
          : ws.selectedProjectId
      if (launchParams.sessionId && ws.sessions.some((s) => s.id === launchParams.sessionId)) {
        await ws.selectSession(launchParams.sessionId)
      }
      if (cancelled || !isDetachedWorkbench || !targetProjectId) return
      const wb = useWorkbenchStore.getState()
      wb.ensureProject(targetProjectId)
      if (launchParams.tab === 'diff' && launchParams.relPath) {
        const scopedSession =
          launchParams.sessionId &&
          ws.sessions.some(
            (s) => s.id === launchParams.sessionId && s.projectId === targetProjectId
          )
            ? launchParams.sessionId
            : null
        await wb
          .openDiffTab(targetProjectId, launchParams.relPath, {
            sessionId: scopedSession,
            source: scopedSession ? 'session' : 'vcs'
          })
          .catch(() => {})
      } else if (launchParams.tab === 'preview' && launchParams.relPath) {
        await wb.openFilePreview(targetProjectId, launchParams.relPath).catch(() => {})
      } else if (launchParams.tab === 'diff' || launchParams.tab === 'preview') {
        wb.setActiveTab(targetProjectId, 'builtin:diff')
      } else if (launchParams.tab === 'vcs') {
        wb.setActiveTab(targetProjectId, 'builtin:vcs')
      } else if (launchParams.tab === 'terminal') {
        wb.setActiveTab(targetProjectId, 'builtin:terminal')
      } else if (launchParams.tab === 'files') {
        wb.setActiveTab(targetProjectId, 'builtin:files')
      }
    })
    return () => {
      cancelled = true
    }
  }, [bootstrap, isSecondaryWindow, isDetachedWorkbench, launchParams])

  useEffect(() => {
    const batcher = new SessionEventBatcher({
      isSessionVisible: (sessionId) => {
        const currentMainId = useWorkspaceStore.getState().activeSessionId
        if (currentMainId === sessionId) return true
        if (currentMainId) {
          const side = useSideChatStore.getState().byMainSession[currentMainId]
          if (side?.open && side.sideSessionId === sessionId) return true
        }
        return false
      },
      onFlush: (batch) => {
        handleEnvelopes(batch)
      }
    })
    sessionEventBatcherRef.current = batcher

    const unsubSession = transport.subscribeSessionEvents((env) => {
      vcsLiveSyncRef.current?.notifySessionEvent(env)
      if (isDetachedWorkbench) {
        const scopedSessionId = useWorkspaceStore.getState().activeSessionId
        if (!scopedSessionId || env.sessionId !== scopedSessionId) return
      }
      batcher.enqueue(env)
    })

    let unsubSnapshot: (() => void) | null = null
    const bindSnapshotSync = (active: unknown) => {
      unsubSnapshot?.()
      unsubSnapshot = null
      if (active instanceof WebSocketTransport) {
        unsubSnapshot = active.subscribeSnapshotSync((payload) => {
          batcher.flushSession(payload.sessionId)
          applySnapshotSync(payload)
          void useHandoffStore.getState().loadSessionHandoffs(payload.sessionId).catch(() => {})
          void refreshWorkspace()
          setMobileSyncNotice(formatSnapshotSyncReason(payload.reason))
          if (mobileSyncTimerRef.current !== null) {
            window.clearTimeout(mobileSyncTimerRef.current)
          }
          mobileSyncTimerRef.current = window.setTimeout(() => {
            mobileSyncTimerRef.current = null
            setMobileSyncNotice(null)
          }, 4500)
        })
      }
    }
    bindSnapshotSync(getActiveTransport())
    const unsubTransport = subscribeTransportChange(({ transport: next }) => {
      batcher.flushAll()
      clearGlobalTerminalBuffers()
      bindSnapshotSync(next)
    })

    return () => {
      unsubSession()
      unsubSnapshot?.()
      unsubTransport()
      batcher.dispose()
      if (sessionEventBatcherRef.current === batcher) {
        sessionEventBatcherRef.current = null
      }
      if (mobileSyncTimerRef.current !== null) {
        window.clearTimeout(mobileSyncTimerRef.current)
        mobileSyncTimerRef.current = null
      }
    }
  }, [applySnapshotSync, handleEnvelopes, isDetachedWorkbench, refreshWorkspace])

  useEffect(() => {
    if (activeSessionId) {
      sessionEventBatcherRef.current?.flushSession(activeSessionId)
    }
    if (!isLocalElectron) return
    reportLocalActiveSession(activeSessionId ?? null)
  }, [isLocalElectron, activeSessionId])

  useEffect(() => {
    const unsub = transport.subscribeDesktopEvents?.((evt) => {
      if (evt.type === 'project.relocated') {
        void useWorkspaceStore
          .getState()
          .handleProjectRelocatedEvent(evt.projectId, evt.nextRootPath)
        return
      }
      if (!isLocalElectron) return
      if (evt.type === 'project.file-saved') {
        void useWorkbenchStore.getState().onProjectFileSaved({
          projectId: evt.projectId,
          worktreePath: evt.worktreePath,
          relPath: evt.relPath,
          sha256: evt.sha256,
          mtimeMs: evt.mtimeMs,
          source: 'broadcast'
        })
        return
      }
      if (evt.type === 'notification.sound') {
        playDesktopNotificationSound(evt.kind)
        return
      }
      if (evt.type === 'settings.changed') {
        useWorkspaceStore.setState({ settings: evt.settings })
        return
      }
      if (evt.type === 'app-update.download-state') {
        const ws = useWorkspaceStore.getState()
        const prevPhase = ws.appUpdateDownload?.phase
        ws.applyAppUpdateDownloadState(evt.state)
        if (
          prevPhase !== 'ready' &&
          evt.state.phase === 'ready' &&
          evt.state.verified &&
          !ws.updateModalOpen
        ) {
          pushToast({
            id: 'app-update-ready-toast',
            tone: 'success',
            message: `新版本 v${evt.state.targetVersion ?? ''} 已下载并校验完成，点击底栏「重启更新」即可安装`,
            durationMs: 5000
          })
        }
        return
      }
      if (evt.type === 'notification.clicked') {
        void (async () => {
          const ws = useWorkspaceStore.getState()
          if (!ws.sessions.some((s) => s.id === evt.sessionId)) {
            await ws.refreshWorkspace()
          }
          await useWorkspaceStore.getState().selectSession(evt.sessionId)
        })().catch(() => {
          // Ignore stale notification clicks for deleted sessions
        })
        return
      }
      if (evt.type === 'diff-review.dispatch') {
        void (async () => {
          const ws = useWorkspaceStore.getState()
          if (!ws.sessions.some((s) => s.id === evt.sessionId)) {
            await ws.refreshWorkspace()
          }
          await useWorkspaceStore.getState().selectSession(evt.sessionId)
          if (evt.mode === 'insert') {
            diffReviewCommentsStore.getState().enqueueComposerAction({
              projectId: evt.projectId,
              sessionId: evt.sessionId,
              mode: 'insert',
              markdown: evt.markdown,
              commentIds: evt.commentIds
            })
          } else {
            diffReviewCommentsStore.getState().syncFromStorage()
            pushToast({
              id: 'diff-review-dispatched-from-detached',
              tone: 'success',
              message: `已收到独立审阅窗发送的 ${evt.commentIds.length} 条 Diff 审阅批注`,
              durationMs: 2800
            })
          }
        })().catch((err) => {
          if (evt.mode === 'insert') {
            pushToast({
              id: 'diff-review-dispatch-failed',
              tone: 'warn',
              message: `未能定位目标会话以插入批注（批注草稿已保留）：${err instanceof Error ? err.message : String(err)}`,
              durationMs: 3600
            })
          }
        })
        return
      }
      if (evt.type === 'security.notification.clicked') {
        const ws = useWorkspaceStore.getState()
        ws.setSettingsTab('remote')
        ws.setSettingsOpen(true)
        pushToast({
          id: `remote-sec-${evt.deviceId}`,
          tone: 'warn',
          message:
            evt.kind === 'device.paired'
              ? '检测到新远端设备完成配对，请核对已配对设备列表（非本人操作请立即吊销）'
              : '检测到新远端设备首次连入，请核对活跃连接与设备列表',
          durationMs: 5000
        })
      }
    })
    return () => {
      unsub?.()
    }
  }, [isLocalElectron, effectiveMode])

  const shouldSubscribeTerminal =
    !useMobileLayout &&
    (effectiveMode === 'local-ipc' ||
      Boolean(
        effectiveConnectionState?.policy?.allowRemoteTerminal &&
          effectiveConnectionState?.policy?.deviceKind === 'remote-desktop'
      ))

  useEffect(() => {
    if (!shouldSubscribeTerminal) return
    return transport.subscribeTerminalEvents((evt) => {
      dispatchGlobalTerminalEvent(evt, (projectId, terminalId, exitCode) => {
        useWorkbenchStore.getState().markTerminalExited(projectId, terminalId, exitCode)
        if (exitCode === 0) {
          terminalBuffers.delete(terminalId)
        }
      })
      vcsLiveSyncRef.current?.notifyTerminalEvent(evt)
    })
  }, [shouldSubscribeTerminal])

  const visibleInterruptedSessions = useMemo(
    () =>
      isLocalElectron && effectiveMode === 'local-ipc' && !isSecondaryWindow && !isDetachedWorkbench
        ? filterVisibleInterruptedSessions(interruptedSessions, dismissedInterruptedIds)
        : [],
    [
      isLocalElectron,
      effectiveMode,
      isSecondaryWindow,
      isDetachedWorkbench,
      interruptedSessions,
      dismissedInterruptedIds
    ]
  )

  const handleResumeInterruptedSessions = useCallback(async () => {
    if (recoveringInterrupted || visibleInterruptedSessions.length === 0) return
    setRecoveringInterrupted(true)
    const resumedIds: string[] = []
    let failedCount = 0
    try {
      const chatStore = useChatStore.getState()
      for (const item of visibleInterruptedSessions) {
        const ok = await chatStore.resumeSession(item.sessionId)
        if (ok) {
          resumedIds.push(item.sessionId)
        } else {
          failedCount += 1
        }
      }
      if (resumedIds.length > 0) {
        dismissInterruptedSessions(resumedIds)
        await selectSession(resumedIds[0]!)
      }
      await refreshWorkspace()
      if (resumedIds.length > 0 && failedCount === 0) {
        pushToast({
          id: 'cold-start-recovery-ok',
          tone: 'success',
          message: `已恢复 ${resumedIds.length} 个中断会话连接（未自动发送消息）`,
          durationMs: 3000
        })
      } else if (resumedIds.length > 0 && failedCount > 0) {
        pushToast({
          id: 'cold-start-recovery-partial',
          tone: 'warn',
          message: `已恢复 ${resumedIds.length} 个会话，${failedCount} 个恢复失败，可切至对应会话手动重试`,
          durationMs: 3600
        })
      } else {
        pushToast({
          id: 'cold-start-recovery-fail',
          tone: 'error',
          message: '中断会话恢复失败，请切至对应会话查看错误详情后重试',
          durationMs: 3600
        })
      }
    } finally {
      setRecoveringInterrupted(false)
    }
  }, [
    recoveringInterrupted,
    visibleInterruptedSessions,
    dismissInterruptedSessions,
    selectSession,
    refreshWorkspace
  ])

  const sharedGlobalHosts = (
    <>
      <ContextMenuHost />
      <ConfirmDialogHost />
      <ToastHost />
    </>
  )

  if (useMobileLayout) {
    const canSwitchToDesktop = isLocalElectron || viewportWidth >= MOBILE_BREAKPOINT_PX
    return (
      <>
        <Suspense fallback={<LazyViewFallback variant="shell" label="正在加载移动工作台…" />}>
          <MobilePwaShell
            connectionState={effectiveConnectionState}
            hostUrl={browserCredential?.baseUrl ?? effectiveConnectionState?.baseUrl ?? null}
            deviceName={browserCredential?.deviceName ?? effectiveConnectionState?.deviceName ?? null}
            isRemoteMode={!isLocalElectron}
            canSwitchToDesktop={canSwitchToDesktop}
            onSwitchToDesktop={() => setManualOverride('desktop')}
            onRetryReconnect={!isLocalElectron ? onBrowserRetryReconnect : undefined}
            onSignOut={onSignOut}
            syncNotice={mobileSyncNotice}
            onDismissSyncNotice={() => setMobileSyncNotice(null)}
          />
        </Suspense>
        {sharedGlobalHosts}
      </>
    )
  }

  if (isDetachedWorkbench) {
    return (
      <Suspense fallback={<LazyViewFallback variant="shell" label="正在加载独立审阅窗…" />}>
        <DetachedWorkbenchShell
          requestedProjectId={launchParams.projectId}
          globalHosts={sharedGlobalHosts}
        />
      </Suspense>
    )
  }

  const shellStyle = {
    '--left-pane-w': leftCollapsed ? '0px' : `${effectiveLayout.leftWidth}px`,
    '--right-pane-w': effectiveRightCollapsed ? '0px' : `${effectiveLayout.rightWidth}px`,
    '--plugin-dock-w': `${effectiveLayout.pluginDockWidth}px`
  } as React.CSSProperties

  const desktopShell = (
    <div className={`app-frame ${isResizing ? 'is-resizing' : ''}`}>
      <TitleBar />
      {effectiveMode === 'remote-ws' && (
        <Suspense fallback={null}>
          <RemoteHostStatusBar
            isLocalElectron={isLocalElectron}
            connectionState={effectiveConnectionState}
            onSwitchToMobile={!isLocalElectron ? () => setManualOverride('mobile') : undefined}
            onBrowserRetryReconnect={!isLocalElectron ? onBrowserRetryReconnect : undefined}
            onBrowserSignOut={!isLocalElectron ? onSignOut : undefined}
          />
        </Suspense>
      )}
      {visibleInterruptedSessions.length > 0 && (
        <div
          className="cold-start-recovery-banner"
          role="status"
          aria-live="polite"
          data-testid="cold-start-recovery-banner"
        >
          <span className="cold-start-recovery-lead">
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span className="cold-start-recovery-text">
              {formatInterruptedRecoverySummary(visibleInterruptedSessions)}
            </span>
          </span>
          <div className="cold-start-recovery-actions">
            <button
              type="button"
              className="primary cold-start-recovery-btn"
              disabled={recoveringInterrupted}
              onClick={() => void handleResumeInterruptedSessions()}
            >
              {recoveringInterrupted ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <RotateCcw size={12} />
              )}
              <span>{recoveringInterrupted ? '恢复中…' : '一键恢复'}</span>
            </button>
            <button
              type="button"
              className="ghost cold-start-recovery-btn"
              disabled={recoveringInterrupted}
              onClick={() =>
                dismissInterruptedSessions(visibleInterruptedSessions.map((s) => s.sessionId))
              }
            >
              保持暂停
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="关闭提示（保持会话暂停）"
              aria-label="关闭中断会话恢复横幅"
              disabled={recoveringInterrupted}
              onClick={() =>
                dismissInterruptedSessions(visibleInterruptedSessions.map((s) => s.sessionId))
              }
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}
      <main
        className={`app-shell ${leftCollapsed ? 'left-collapsed' : ''} ${effectiveRightCollapsed ? 'right-collapsed' : ''}`}
        style={shellStyle}
      >
        <div className="pane-slot pane-slot-left">
          <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载项目列表…" />}>
            <LeftSidebar />
          </Suspense>
        </div>
        {!leftCollapsed && (
          <div
            className={`pane-resizer ${resizingPane === 'left' ? 'resizing' : ''}`}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="调整左侧项目栏宽度（双击或按 Home 复位）"
            aria-valuenow={effectiveLayout.leftWidth}
            aria-valuemin={LEFT_MIN_WIDTH}
            aria-valuemax={maxLeftDraggableWidth}
            title="拖拽调整左侧栏宽度（双击或按 Home 复位默认宽度）"
            onMouseDown={(e) => startResize('left', e)}
            onDoubleClick={resetLeftWidth}
            onKeyDown={(e) => handleResizerKeyDown('left', e)}
          />
        )}
        <div className="pane-slot pane-slot-center">
          <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载对话工作区…" />}>
            <ChatPane />
          </Suspense>
        </div>
        {!effectiveRightCollapsed && (
          <div
            className={`pane-resizer ${resizingPane === 'right' ? 'resizing' : ''}`}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="调整右侧工作台宽度（双击或按 Home 复位）"
            aria-valuenow={effectiveLayout.rightWidth}
            aria-valuemin={RIGHT_MIN_WIDTH}
            aria-valuemax={maxRightDraggableWidth}
            title="拖拽调整右侧工作台宽度（双击或按 Home 复位默认宽度）"
            onMouseDown={(e) => startResize('right', e)}
            onDoubleClick={resetRightWidth}
            onKeyDown={(e) => handleResizerKeyDown('right', e)}
          />
        )}
        <div className="pane-slot pane-slot-right">
          {hasOpenedRightWorkbench && (
            <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载工作台…" />}>
              <RightWorkbench />
            </Suspense>
          )}
        </div>
      </main>
      <StatusBar />
      {onboardingOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载引导向导…" />}>
          <OnboardingWizardModal />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载设置…" />}>
          <SettingsModal />
        </Suspense>
      )}
      {updateModalOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载更新窗口…" />}>
          <AppUpdateModal />
        </Suspense>
      )}
      {usageReportOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载用量报表…" />}>
          <UsageReportModal />
        </Suspense>
      )}
      {cliHistoryImportOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载历史导入…" />}>
          <CliHistoryImportModal />
        </Suspense>
      )}
      {orchestrationModalOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载编排拓扑…" />}>
          <OrchestrationTopologyModal />
        </Suspense>
      )}
      {runbookModalOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载 Runbook 工作台…" />}>
          <RunbookCenterModal />
        </Suspense>
      )}
      {worktreeManagerProject && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载 Worktree 管理…" />}>
          <WorktreeManagerModal
            open={Boolean(worktreeManagerProject)}
            project={worktreeManagerProject}
            onClose={closeWorktreeManager}
          />
        </Suspense>
      )}
      {worktreeDialogRequest && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载 Worktree 对话框…" />}>
          <CreateWorktreeDialog
            open={Boolean(worktreeDialogRequest)}
            request={worktreeDialogRequest}
            onClose={closeWorktreeDialog}
          />
        </Suspense>
      )}
      {globalSearchOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载全局搜索…" />}>
          <GlobalSessionSearchModal />
        </Suspense>
      )}
      <SessionSubagentPoller />
      {isLocalElectron && remoteConnectViewOpen && (
        <Suspense fallback={<LazyViewFallback variant="modal" label="正在加载远程主机连接…" />}>
          <RemoteHostConnectView />
        </Suspense>
      )}
      {sharedGlobalHosts}
    </div>
  )

  return desktopShell
}

export const App: React.FC = () => {
  const isLocalElectron = hasLocalIpcBridge()

  const content = !isLocalElectron ? (
    <Suspense fallback={<LazyViewFallback variant="shell" label="正在加载移动工作台…" />}>
      <RemotePairingGate>
        {({ wsTransport, connectionState, credential, onSignOut }) => (
          <WorkspaceRuntimeView
            isLocalElectron={false}
            browserConnectionState={connectionState}
            browserCredential={credential}
            onBrowserRetryReconnect={async () => {
              await wsTransport.connect()
            }}
            onSignOut={onSignOut}
          />
        )}
      </RemotePairingGate>
    </Suspense>
  ) : (
    <WorkspaceRuntimeView isLocalElectron={true} browserConnectionState={null} />
  )

  return <RootErrorBoundary>{content}</RootErrorBoundary>
}
