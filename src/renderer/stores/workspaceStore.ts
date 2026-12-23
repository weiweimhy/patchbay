import { clearComposerCatalogCache } from '../hooks/useComposerCatalog'
import { getTransportMode, transport } from '../transport/ElectronIpcTransport'
import {
  createWorkspaceStore,
  type SettingsTabId,
  type WorktreeDialogRequest,
  type WorkspaceState,
  type WorkspaceStoreDeps
} from '../utils/workspaceStoreFactory'
import { useWorkbenchStore } from './workbenchStore'

export type { SettingsTabId, WorktreeDialogRequest, WorkspaceState, WorkspaceStoreDeps }
export { createWorkspaceStore }

export const useWorkspaceStore = createWorkspaceStore({
  transport,
  getTransportMode,
  onProjectRelocated: (projectId, projectSessionIds) => {
    useWorkbenchStore.getState().resetProject(projectId, projectSessionIds)
    clearComposerCatalogCache()
  },
  onProjectRelocatedRefreshed: (projectId) => {
    const wb = useWorkbenchStore.getState()
    wb.ensureProject(projectId)
    void wb.loadDirectory(projectId, '')
    void wb.refreshVcs(projectId)
    void wb.refreshTerminals(projectId)
  },
  onProjectDeleted: (projectId, projectSessionIds) => {
    useWorkbenchStore.getState().resetProject(projectId, projectSessionIds)
  },
  onWorktreeRemoved: (projectId, removedWorktreePath) => {
    const wb = useWorkbenchStore.getState()
    wb.handleWorktreeRemoved(projectId, removedWorktreePath)
    void wb.refreshTerminals(projectId).catch(() => {})
  },
  onWorktreesRefreshed: (projectId, worktrees) => {
    useWorkbenchStore.getState().syncAvailableWorktrees(projectId, worktrees)
  }
})
