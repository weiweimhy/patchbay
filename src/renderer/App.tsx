import React, { useEffect } from 'react'
import { ChatPane } from './components/ChatPane'
import { ContextMenuHost } from './components/ContextMenuHost'
import { GlobalPluginDock } from './components/GlobalPluginDock'
import { LeftSidebar } from './components/LeftSidebar'
import { OnboardingWizardModal } from './components/OnboardingWizardModal'
import { RightWorkbench } from './components/RightWorkbench'
import { SettingsModal } from './components/SettingsModal'
import { dispatchGlobalTerminalEvent } from './components/TerminalPanel'
import { UsageReportModal } from './components/UsageReportModal'
import { useChatStore } from './stores/chatStore'
import { useWorkflowStore } from './stores/workflowStore'
import { useWorkspaceStore } from './stores/workspaceStore'
import {
  getActiveTransport,
  subscribeTransportChange,
  transport
} from './transport/ElectronIpcTransport'
import { WebSocketTransport } from './transport/WebSocketTransport'

export const App: React.FC = () => {
  const bootstrap = useWorkspaceStore((s) => s.bootstrap)
  const refreshWorkspace = useWorkspaceStore((s) => s.refreshWorkspace)
  const handleEnvelope = useChatStore((s) => s.handleEnvelope)
  const applySnapshotSync = useChatStore((s) => s.applySnapshotSync)
  const handleWorkflowEnvelope = useWorkflowStore((s) => s.handleEnvelope)

  useEffect(() => {
    void bootstrap()
    const unsubSession = transport.subscribeSessionEvents((env) => {
      handleEnvelope(env)
      handleWorkflowEnvelope(env)
    })
    const unsubTerminal = transport.subscribeTerminalEvents((evt) => {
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
  }, [applySnapshotSync, bootstrap, handleEnvelope, handleWorkflowEnvelope, refreshWorkspace])

  return (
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
}
