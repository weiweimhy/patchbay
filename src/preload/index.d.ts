import type { EventEnvelope, TerminalEvent } from '@shared/events'

export interface PatchbayPreloadApi {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  onSessionEvent(listener: (envelope: EventEnvelope) => void): () => void
  onTerminalEvent(listener: (event: TerminalEvent) => void): () => void
}

declare global {
  interface Window {
    patchbayApi: PatchbayPreloadApi
  }
}
