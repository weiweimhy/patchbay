import { transport } from '../transport/ElectronIpcTransport'
import {
  createPluginDockStore,
  type PluginDockStoreState,
  type PluginDockTransport
} from '../utils/pluginDockStoreFactory'

export type { PluginDockStoreState, PluginDockTransport }
export { createPluginDockStore }

export const usePluginDockStore = createPluginDockStore(transport)
