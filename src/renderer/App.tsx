import React, { useEffect, useRef, useState } from 'react'
import type { WsConnectionState } from '@shared/gateway'
import { ChatPane } from './components/ChatPane'
import { ConfirmDialogHost } from './components/ConfirmDialogHost'
import { ContextMenuHost } from './components/ContextMenuHost'
import { GlobalPluginDock } from './components/GlobalPluginDock'
import { LeftSidebar } from './components/LeftSidebar'
import { OnboardingWizardModal } from './components/OnboardingWizardModal'
import { RemoteHostConnectView, RemoteHostStatusBar } from './components/RemoteHostConnectView'
import { RightWorkbench } from './components/RightWorkbench'
import { SettingsModal } from './components/SettingsModal'
import { clearGlobalTerminalBuffers, dispatchGlobalTerminalEvent } from './components/TerminalPanel'
import { TitleBar } from './components/TitleBar'
import { ToastHost } from './components/ToastHost'
import { UsageReportModal } from './components/UsageReportModal'
import { MobilePwaShell } from './mobile/MobilePwaShell'
import {
  MOBILE_BREAKPOINT_PX,
  shouldUseMobileView,
  type ViewportViewOverride
} from './mobile/mobileViewport'
import { RemotePairingGate } from './mobile/RemotePairingGate'
import { useChatStore } from './stores/chatStore'
import { useLayoutStore } from './stores/layoutStore'
import { useRemoteHostStore } from './stores/remoteHostStore'
import { useWorkflowStore } from './stores/workflowStore'
import { useWorkspaceStore } from './stores/workspaceStore'
import {
  getActiveTransport,
  hasLocalIpcBridge,
  subscribeTransportChange,
  transport
} from './transport/ElectronIpcTransport'
import { WebSocketTransport } from './transport/WebSocketTransport'

function readViewportWidth(): number {
  if (typeof window === 'undefined') return 1280
  return window.innerWidth || 1280
}

function readLocationSearch(): string {
  if (typeof window === 'undefined') return ''
  return window.location?.search ?? ''
}

interface WorkspaceRuntimeViewProps {
  isLocalElectron: boolean
  browserConnectionState: WsConnectionState | null
  onSignOut?: () => void
}

const WorkspaceRuntimeView: React.FC<WorkspaceRuntimeViewProps> = ({
  isLocalElectron,
  browserConnectionState,
  onSignOut
}) => {
  const bootstrap = useWorkspaceStore((s) => s.bootstrap)
  const refreshWorkspace = useWorkspaceStore((s) => s.refreshWorkspace)
  const handleEnvelope = useChatStore((s) => s.handleEnvelope)
  const applySnapshotSync = useChatStore((s) => s.applySnapshotSync)
  const handleWorkflowEnvelope = useWorkflowStore((s) => s.handleEnvelope)

  const remoteMode = useRemoteHostStore((s) => s.mode)
  const desktopConnectionState = useRemoteHostStore((s) => s.connectionState)
  const setBrowserConnectionState = useRemoteHostStore((s) => s.setBrowserConnectionState)
  const {
    leftWidth,
    rightWidth,
    leftCollapsed,
    rightCollapsed,
    setLeftWidth,
    setRightWidth,
    toggleLeftCollapsed,
    toggleRightCollapsed
  } = useLayoutStore()
  const [resizingPane, setResizingPane] = useState<'left' | 'right' | null>(null)
  const dragStateRef = useRef<{ pane: 'left' | 'right'; startX: number; startWidth: number } | null>(
    null
  )

  // Global IDE-grade keyboard shortcuts (Ctrl+B left sidebar, Ctrl+J / Ctrl+` right workbench, Ctrl+K sidebar search)
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      if (!mod || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'b' && !e.shiftKey) {
        e.preventDefault()
        toggleLeftCollapsed()
      } else if ((key === 'j' || e.key === '`') && !e.shiftKey) {
        e.preventDefault()
        toggleRightCollapsed()
      } else if (key === 'k' && !e.shiftKey) {
        e.preventDefault()
        if (useLayoutStore.getState().leftCollapsed) {
          useLayoutStore.getState().toggleLeftCollapsed()
        }
        window.requestAnimationFrame(() => {
          const searchEl = document.querySelector<HTMLInputElement>('[data-sidebar-search="1"]')
          searchEl?.focus()
          searchEl?.select()
        })
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [toggleLeftCollapsed, toggleRightCollapsed])

  useEffect(() => {
    if (!resizingPane) return
    const onMove = (e: MouseEvent) => {
      const drag = dragStateRef.current
      if (!drag) return
      if (drag.pane === 'left') {
        setLeftWidth(drag.startWidth + (e.clientX - drag.startX), false)
      } else {
        setRightWidth(drag.startWidth + (drag.startX - e.clientX), false)
      }
    }
    const onUp = (e: MouseEvent) => {
      const drag = dragStateRef.current
      if (drag) {
        if (drag.pane === 'left') {
          setLeftWidth(drag.startWidth + (e.clientX - drag.startX), true)
        } else {
          setRightWidth(drag.startWidth + (drag.startX - e.clientX), true)
        }
      }
      dragStateRef.current = null
      setResizingPane(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [resizingPane, setLeftWidth, setRightWidth])

  const startResize = (pane: 'left' | 'right', e: React.MouseEvent) => {
    e.preventDefault()
    dragStateRef.current = {
      pane,
      startX: e.clientX,
      startWidth: pane === 'left' ? leftWidth : rightWidth
    }
    setResizingPane(pane)
  }

  useEffect(() => {
    if (!isLocalElectron) {
      setBrowserConnectionState(browserConnectionState)
    }
  }, [isLocalElectron, browserConnectionState, setBrowserConnectionState])

  const effectiveMode = isLocalElectron ? remoteMode : 'remote-ws'
  const effectiveConnectionState = isLocalElectron
    ? desktopConnectionState
    : browserConnectionState

  const [viewportWidth, setViewportWidth] = useState<number>(readViewportWidth)
  const [manualOverride, setManualOverride] = useState<ViewportViewOverride>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setViewportWidth(readViewportWidth())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const useMobileLayout = shouldUseMobileView({
    hasLocalIpc: isLocalElectron,
    viewportWidth,
    search: readLocationSearch(),
    manualOverride
  })

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  useEffect(() => {
    const unsubSession = transport.subscribeSessionEvents((env) => {
      handleEnvelope(env)
      handleWorkflowEnvelope(env)
    })

    let unsubSnapshot: (() => void) | null = null
    const bindSnapshotSync = (active: unknown) => {
      unsubSnapshot?.()
      unsubSnapshot = null
      if (active instanceof WebSocketTransport) {
        unsubSnapshot = active.subscribeSnapshotSync((payload) => {
          applySnapshotSync(payload)
          const workflows = useWorkflowStore.getState()
          workflows.resetSessionCursor(payload.sessionId, payload.latestSeq, payload.hostEpochId)
          void workflows.loadSessionWorkflows(payload.sessionId).catch(() => {})
          void refreshWorkspace()
        })
      }
    }
    bindSnapshotSync(getActiveTransport())
    const unsubTransport = subscribeTransportChange(({ transport: next }) => {
      clearGlobalTerminalBuffers()
      bindSnapshotSync(next)
    })

    return () => {
      unsubSession()
      unsubSnapshot?.()
      unsubTransport()
    }
  }, [applySnapshotSync, handleEnvelope, handleWorkflowEnvelope, refreshWorkspace])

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
      dispatchGlobalTerminalEvent(evt)
    })
  }, [shouldSubscribeTerminal])

  if (useMobileLayout) {
    const canSwitchToDesktop = isLocalElectron || viewportWidth >= MOBILE_BREAKPOINT_PX
    return (
      <MobilePwaShell
        connectionState={effectiveConnectionState}
        isRemoteMode={!isLocalElectron}
        canSwitchToDesktop={canSwitchToDesktop}
        onSwitchToDesktop={() => setManualOverride('desktop')}
        onSignOut={onSignOut}
      />
    )
  }

  const shellStyle = {
    '--left-pane-w': leftCollapsed ? '0px' : `${leftWidth}px`,
    '--right-pane-w': rightCollapsed ? '0px' : `${rightWidth}px`
  } as React.CSSProperties

  const desktopShell = (
    <div className={`app-frame ${resizingPane ? 'is-resizing' : ''}`}>
      <TitleBar />
      <main
        className={`app-shell ${leftCollapsed ? 'left-collapsed' : ''} ${rightCollapsed ? 'right-collapsed' : ''}`}
        style={shellStyle}
      >
        <div className="pane-slot pane-slot-left">
          <LeftSidebar />
        </div>
        {!leftCollapsed && (
          <div
            className={`pane-resizer ${resizingPane === 'left' ? 'resizing' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左侧项目栏宽度"
            onMouseDown={(e) => startResize('left', e)}
          />
        )}
        <div className="pane-slot pane-slot-center">
          <ChatPane />
        </div>
        {!rightCollapsed && (
          <div
            className={`pane-resizer ${resizingPane === 'right' ? 'resizing' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整右侧工作台宽度"
            onMouseDown={(e) => startResize('right', e)}
          />
        )}
        <div className="pane-slot pane-slot-right">
          <RightWorkbench />
        </div>
        <GlobalPluginDock />
      </main>
      <OnboardingWizardModal />
      <SettingsModal />
      <UsageReportModal />
      <ContextMenuHost />
      <ConfirmDialogHost />
      <ToastHost />
      {isLocalElectron && <RemoteHostConnectView />}
    </div>
  )

  if (effectiveMode === 'remote-ws') {
    return (
      <div className="remote-desktop-wrapper">
        <RemoteHostStatusBar
          isLocalElectron={isLocalElectron}
          connectionState={effectiveConnectionState}
          onSwitchToMobile={!isLocalElectron ? () => setManualOverride('mobile') : undefined}
          onBrowserSignOut={!isLocalElectron ? onSignOut : undefined}
        />
        {desktopShell}
      </div>
    )
  }

  return desktopShell
}

export const App: React.FC = () => {
  const isLocalElectron = hasLocalIpcBridge()

  if (!isLocalElectron) {
    return (
      <RemotePairingGate>
        {({ connectionState, onSignOut }) => (
          <WorkspaceRuntimeView
            isLocalElectron={false}
            browserConnectionState={connectionState}
            onSignOut={onSignOut}
          />
        )}
      </RemotePairingGate>
    )
  }

  return <WorkspaceRuntimeView isLocalElectron={true} browserConnectionState={null} />
}
