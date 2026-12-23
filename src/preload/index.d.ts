import type { EventEnvelope, TerminalEvent } from '@shared/events'
import type {
  AppCloseGuardRequest,
  AppCloseGuardResponse,
  DesktopHostEvent
} from '@shared/ipc'

export interface PatchbayPreloadApi {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  onRemoteSocket(listener: (event: import('@shared/ipc').RemoteSocketEvent) => void): () => void
  onSessionEvent(listener: (envelope: EventEnvelope) => void): () => void
  onTerminalEvent(listener: (event: TerminalEvent) => void): () => void
  onDesktopEvent(listener: (event: DesktopHostEvent) => void): () => void
  onAppCloseRequest?(listener: (request: AppCloseGuardRequest) => void): () => void
  respondAppCloseRequest?(response: AppCloseGuardResponse): void
  reportActiveSession?(sessionId: string | null): void
  getPathForFile?(file: File): string
}

declare global {
  interface Window {
    patchbayApi: PatchbayPreloadApi
  }
}
