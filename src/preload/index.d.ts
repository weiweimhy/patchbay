import type { EventEnvelope, TerminalEvent } from '@shared/events'

export interface PatchbayPreloadApi {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  onRemoteSocket(listener: (event: import('@shared/ipc').RemoteSocketEvent) => void): () => void
  onSessionEvent(listener: (envelope: EventEnvelope) => void): () => void
  onTerminalEvent(listener: (event: TerminalEvent) => void): () => void
}

declare global {
  interface Window {
    patchbayApi: PatchbayPreloadApi
  }
}
