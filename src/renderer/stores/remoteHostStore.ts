import { useMemo } from 'react'
import {
  createDesktopGatewaySocket,
  pairDesktopGateway,
  defaultLocalTransport,
  hasLocalIpcBridge,
  setActiveTransport
} from '../transport/ElectronIpcTransport'
import { WebSocketTransport } from '../transport/WebSocketTransport'
import {
  deriveRemoteCapabilities,
  exchangePairingCode,
  type RemoteCapabilityFlags
} from '../utils/remoteHostHelpers'
import {
  createRemoteHostStore,
  type RemoteHostStoreState
} from '../utils/remoteHostStoreFactory'
import { clearComposerCatalogCache } from '../hooks/useComposerCatalog'
import { clearSessionAttachmentPreviewCache } from '../utils/attachmentPreviewCache'
import { setActiveHostStorageNamespace } from '../utils/composerHelpers'
import { useGlobalSearchStore } from '../utils/globalSearchStore'
import { useSubagentPanelStore } from '../utils/subagentPanelStore'
import { useChatStore } from './chatStore'
import { useContextMenuStore } from './contextMenuStore'
import { useDialogStore } from './dialogStore'
import { usePluginDockStore } from './pluginDockStore'
import { useWorkbenchStore } from './workbenchStore'
import { useHandoffStore } from './handoffStore'
import { quickEditLifecycle } from './quickEditLifecycle'
import { useWorkspaceStore } from './workspaceStore'

export type { RemoteHostStoreState }

export function resetAllWorkspaceStores(): void {
  useWorkspaceStore.getState().reset()
  useChatStore.getState().reset()
  useWorkbenchStore.getState().reset()
  useHandoffStore.getState().reset()
  usePluginDockStore.getState().reset()
  useContextMenuStore.getState().closeMenu()
  useContextMenuStore.getState().dismissIdeToast()
  useDialogStore.getState().reset()
  useGlobalSearchStore.getState().resetTransient()
  useSubagentPanelStore.getState().reset()
  clearComposerCatalogCache()
  clearSessionAttachmentPreviewCache()
}

export const useRemoteHostStore = createRemoteHostStore({
  localTransport: defaultLocalTransport,
  hasLocalIpc: hasLocalIpcBridge,
  setActiveTransport,
  onHostNamespaceChange: setActiveHostStorageNamespace,
  exchangePairing: input => exchangePairingCode(input, hasLocalIpcBridge() ? pairDesktopGateway : undefined),
  createWsTransport: (opts) => new WebSocketTransport({ ...opts, webSocketFactory: (hasLocalIpcBridge() ? createDesktopGatewaySocket : undefined) }),
  resetWorkspaceStores: resetAllWorkspaceStores,
  beforeSwitchHostGuard: async (contextLabel) => {
    const outcome = await quickEditLifecycle.requestSwitchHostGuard(contextLabel)
    return outcome.proceed
  },
  bootstrapWorkspace: async () => {
    await useWorkspaceStore.getState().bootstrap()
    await usePluginDockStore.getState().bootstrap()
  },
  refreshWorkspace: async () => {
    await useWorkspaceStore.getState().refreshWorkspace()
  }
})

/**
 * Reactive UI capability flags derived from current transport mode & `auth.ok.policy`.
 */
export function useRemoteCapabilities(): RemoteCapabilityFlags {
  const mode = useRemoteHostStore((s) => s.mode)
  const policy = useRemoteHostStore((s) => s.connectionState?.policy ?? null)
  return useMemo(() => deriveRemoteCapabilities(mode, policy), [mode, policy])
}
