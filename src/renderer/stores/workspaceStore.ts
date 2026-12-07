import { getTransportMode, transport } from '../transport/ElectronIpcTransport'
import {
  createWorkspaceStore,
  type SettingsTabId,
  type WorkspaceState,
  type WorkspaceStoreDeps
} from '../utils/workspaceStoreFactory'

export type { SettingsTabId, WorkspaceState, WorkspaceStoreDeps }
export { createWorkspaceStore }

export const useWorkspaceStore = createWorkspaceStore({
  transport,
  getTransportMode
})
