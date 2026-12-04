import { transport } from '../transport/ElectronIpcTransport'
import { createChatStore } from '../utils/chatStoreFactory'
import { useWorkspaceStore } from './workspaceStore'

export type { ChatState, ChatStoreDeps, StreamingTurnState } from '../utils/chatStoreFactory'
export { createChatStore } from '../utils/chatStoreFactory'

export const useChatStore = createChatStore({
  transport,
  refreshWorkspace: () => useWorkspaceStore.getState().refreshWorkspace()
})
