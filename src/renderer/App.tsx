import React, { useEffect, useState } from 'react'
import type { WsConnectionState } from '@shared/gateway'
import { ChatPane } from './components/ChatPane'
import { ContextMenuHost } from './components/ContextMenuHost'
import { GlobalPluginDock } from './components/GlobalPluginDock'
import { LeftSidebar } from './components/LeftSidebar'
import { OnboardingWizardModal } from './components/OnboardingWizardModal'
import { RemoteHostConnectView, RemoteHostStatusBar } from './components/RemoteHostConnectView'
import { RightWorkbench } from './components/RightWorkbench'
import { SettingsModal } from './components/SettingsModal'
import { clearGlobalTerminalBuffers, dispatchGlobalTerminalEvent } from './components/TerminalPanel'
import { UsageReportModal } from './components/UsageReportModal'
import { MobilePwaShell } from './mobile/MobilePwaShell'
import {
  MOBILE_BREAKPOINT_PX,
  shouldUseMobileView,
  type ViewportViewOverride
} from './mobile/mobileViewport'
import { RemotePairingGate } from './mobile/RemotePairingGate'
import { useChatStore } from './stores/chatStore'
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

  const desktopShell = (
    <>
      <main className="app-shell">
        <LeftSidebar />
        <ChatPane />
        <RightWorkbench />
        <GlobalPluginDock />
      </main>
      <OnboardingWizardModal />
      <SettingsModal />
      <UsageReportModal />
      <ContextMenuHost />
      {isLocalElectron && <RemoteHostConnectView />}
    </>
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
