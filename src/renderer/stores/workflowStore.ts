import { transport } from '../transport/ElectronIpcTransport'
import { createWorkflowStore } from '../utils/workflowStoreFactory'
import { useChatStore } from './chatStore'
import { useWorkspaceStore } from './workspaceStore'

export type { WorkflowState, WorkflowStoreDeps } from '../utils/workflowStoreFactory'
export { createWorkflowStore } from '../utils/workflowStoreFactory'

export const useWorkflowStore = createWorkflowStore({
  transport,
  refreshWorkspace: () => useWorkspaceStore.getState().refreshWorkspace(),
  loadChatSession: (sessionId) => useChatStore.getState().loadSession(sessionId)
})
