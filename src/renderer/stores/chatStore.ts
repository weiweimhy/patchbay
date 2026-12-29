import { parseWindowLaunchParams } from '@shared/windowParams'
import { transport } from '../transport/ElectronIpcTransport'
import { createChatStore } from '../utils/chatStoreFactory'
import { useSideChatStore } from '../utils/sideChatStore'
import { useWorkspaceStore } from './workspaceStore'

export type { ChatState, ChatStoreDeps, StreamingTurnState } from '../utils/chatStoreFactory'
export { createChatStore } from '../utils/chatStoreFactory'

function isCurrentWindowDetachedWorkbench(): boolean {
  if (typeof window === 'undefined') return false
  return parseWindowLaunchParams(window.location?.search ?? '').windowRole === 'workbench'
}

export const useChatStore = createChatStore({
  transport,
  refreshWorkspace: () => useWorkspaceStore.getState().refreshWorkspace(),
  shouldSyncSession: (sessionId) => {
    if (isCurrentWindowDetachedWorkbench()) return false
    const currentMainId = useWorkspaceStore.getState().activeSessionId
    if (currentMainId === sessionId) return true
    if (currentMainId) {
      const side = useSideChatStore.getState().byMainSession[currentMainId]
      if (side?.open && side.sideSessionId === sessionId) return true
    }
    return false
  }
})
