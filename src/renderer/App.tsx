import React, { useEffect, useState } from 'react'
import type { WsConnectionState } from '@shared/gateway'
import { ChatPane } from './components/ChatPane'
import { ContextMenuHost } from './components/ContextMenuHost'
import { GlobalPluginDock } from './components/GlobalPluginDock'
import { LeftSidebar } from './components/LeftSidebar'
import { OnboardingWizardModal } from './components/OnboardingWizardModal'
import { RightWorkbench } from './components/RightWorkbench'
import { SettingsModal } from './components/SettingsModal'
import { dispatchGlobalTerminalEvent } from './components/TerminalPanel'
import { UsageReportModal } from './components/UsageReportModal'
import { MobilePwaShell } from './mobile/MobilePwaShell'
import {
  MOBILE_BREAKPOINT_PX,
  shouldUseMobileView,
  type ViewportViewOverride
} from './mobile/mobileViewport'
import { RemotePairingGate } from './mobile/RemotePairingGate'
import { useChatStore } from './stores/chatStore'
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
  connectionState: WsConnectionState | null
  onSignOut?: () => void
}

const WorkspaceRuntimeView: React.FC<WorkspaceRuntimeViewProps> = ({
  isLocalElectron,
  connectionState,
  onSignOut
}) => {
  const bootstrap = useWorkspaceStore((s) => s.bootstrap)
  const refreshWorkspace = useWorkspaceStore((s) => s.refreshWorkspace)
  const handleEnvelope = useChatStore((s) => s.handleEnvelope)
  const applySnapshotSync = useChatStore((s) => s.applySnapshotSync)
  const handleWorkflowEnvelope = useWorkflowStore((s) => s.handleEnvelope)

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
    const unsubSession = transport.subscribeSessionEvents((env) => {
      handleEnvelope(env)
      handleWorkflowEnvelope(env)
    })

    // Mobile PWA hides heavy Terminal and never subscribes to PTY streams (Spec 8.6)
    const unsubTerminal = useMobileLayout
      ? () => undefined
      : transport.subscribeTerminalEvents((evt) => {
          dispatchGlobalTerminalEvent(evt)
        })

    let unsubSnapshot: (() => void) | null = null
    const bindSnapshotSync = (active: unknown) => {
      unsubSnapshot?.()
      unsubSnapshot = null
      if (active instanceof WebSocketTransport) {
        unsubSnapshot = active.subscribeSnapshotSync((payload) => {
          applySnapshotSync({
            sessionId: payload.sessionId,
            latestSeq: payload.latestSeq,
            messages: payload.messages,
            runtime: payload.runtime
          })
          void refreshWorkspace()
        })
      }
    }
    bindSnapshotSync(getActiveTransport())
    const unsubTransport = subscribeTransportChange(({ transport: next }) => {
      bindSnapshotSync(next)
    })

    return () => {
      unsubSession()
      unsubTerminal()
      unsubSnapshot?.()
      unsubTransport()
    }
  }, [
    applySnapshotSync,
    bootstrap,
    handleEnvelope,
    handleWorkflowEnvelope,
    refreshWorkspace,
    useMobileLayout
  ])

  if (useMobileLayout) {
    const canSwitchToDesktop = isLocalElectron || viewportWidth >= MOBILE_BREAKPOINT_PX
    return (
      <MobilePwaShell
        connectionState={connectionState}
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
    </>
  )

  if (!isLocalElectron) {
    return (
      <div className="remote-desktop-wrapper">
        <div className="remote-desktop-strip">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              className="status-dot"
              style={{
                background:
                  connectionState?.status === 'connected' ? 'var(--green)' : 'var(--amber)'
              }}
            />
            <strong>Patchbay Remote</strong>
            <span className="badge">{connectionState?.deviceName ?? 'Browser'}</span>
            <span style={{ color: 'var(--text-2)' }}>
              {connectionState?.status === 'connected'
                ? '已连接主机'
                : '正在同步/重连主机…'}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button type="button" onClick={() => setManualOverride('mobile')}>
              切换手机轻量视图
            </button>
            {onSignOut && (
              <button type="button" className="danger" onClick={onSignOut}>
                退出远程连接
              </button>
            )}
          </div>
        </div>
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
            connectionState={connectionState}
            onSignOut={onSignOut}
          />
        )}
      </RemotePairingGate>
    )
  }

  return <WorkspaceRuntimeView isLocalElectron={true} connectionState={null} />
}
