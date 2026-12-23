import { confirmChoice } from './dialogStore'
import { pushToast } from './toastStore'
import { useWorkbenchStore } from './workbenchStore'
import { useWorkspaceStore } from './workspaceStore'
import { getLocalAppCloseBridge } from '../transport/ElectronIpcTransport'
import {
  createQuickEditLifecycleCoordinator,
  type QuickEditLifecycleCoordinator
} from '../utils/quickEditLifecycle'

export const quickEditLifecycle: QuickEditLifecycleCoordinator =
  createQuickEditLifecycleCoordinator({
    getTabsForProject: (projectId) =>
      useWorkbenchStore.getState().byProject[projectId]?.tabs ?? [],
    getDrafts: () => useWorkbenchStore.getState().quickEditDrafts,
    saveDraft: (scopeKey) => useWorkbenchStore.getState().saveQuickEditDraft(scopeKey),
    discardDraft: (scopeKey) => useWorkbenchStore.getState().discardQuickEditDraft(scopeKey),
    closeTabNow: (projectId, tabId) => useWorkbenchStore.getState().closeTab(projectId, tabId),
    closeOtherTabsNow: (projectId, keepTabId) =>
      useWorkbenchStore.getState().closeOtherTabs(projectId, keepTabId),
    closeTabsToRightNow: (projectId, fromTabId) =>
      useWorkbenchStore.getState().closeTabsToRight(projectId, fromTabId),
    closeAllClosableTabsNow: (projectId) =>
      useWorkbenchStore.getState().closeAllClosableTabs(projectId),
    promptChoice: confirmChoice,
    notifyToast: pushToast,
    resolveProjectName: (projectId) =>
      useWorkspaceStore.getState().projects.find((p) => p.id === projectId)?.name,
    getDefaultElectronBridge: getLocalAppCloseBridge
  })
