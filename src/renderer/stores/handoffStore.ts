import { transport } from '../transport/ElectronIpcTransport'
import { createHandoffStore } from '../utils/handoffStoreFactory'

export type { HandoffState, HandoffStoreDeps } from '../utils/handoffStoreFactory'
export { createHandoffStore } from '../utils/handoffStoreFactory'

export const useHandoffStore = createHandoffStore({ transport })
