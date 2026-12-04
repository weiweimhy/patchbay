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
import { transport } from './transport/ElectronIpcTransport'

export const App: React.FC = () => {
  const bootstrap = useWorkspaceStore((s) => s.bootstrap)
  const handleEnvelope = useChatStore((s) => s.handleEnvelope)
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
    return () => {
      unsubSession()
      unsubTerminal()
    }
  }, [bootstrap, handleEnvelope, handleWorkflowEnvelope])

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
