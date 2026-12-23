import { REMOTE_SOCKET_EVENT, type RemoteSocketEvent } from '@shared/ipc'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { EventEnvelope, TerminalEvent } from '@shared/events'
import {
  IPC_APP_CLOSE_REQUEST_CHANNEL,
  IPC_APP_CLOSE_RESPONSE_CHANNEL,
  IPC_DESKTOP_EVENT_CHANNEL,
  IPC_INVOKE_CHANNEL,
  IPC_SESSION_EVENT_CHANNEL,
  IPC_TERMINAL_EVENT_CHANNEL,
  IPC_WINDOW_ACTIVE_SESSION_CHANNEL,
  type AppCloseGuardRequest,
  type AppCloseGuardResponse,
  type DesktopHostEvent,
  type IpcInvokeResponse
} from '@shared/ipc'

const api = {
  async invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    const resp = (await ipcRenderer.invoke(IPC_INVOKE_CHANNEL, {
      method,
      args
    })) as IpcInvokeResponse<T>
    if (!resp.ok) {
      throw new Error(resp.error || `IPC invoke failed: ${method}`)
    }
    return resp.data as T
  },

  onRemoteSocket(listener: (event: RemoteSocketEvent) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, data: RemoteSocketEvent) => listener(data)
    ipcRenderer.on(REMOTE_SOCKET_EVENT, handler)
    return () => ipcRenderer.removeListener(REMOTE_SOCKET_EVENT, handler)
  },

  onSessionEvent(listener: (envelope: EventEnvelope) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, envelope: EventEnvelope): void => {
      listener(envelope)
    }
    ipcRenderer.on(IPC_SESSION_EVENT_CHANNEL, handler)
    return () => {
      ipcRenderer.removeListener(IPC_SESSION_EVENT_CHANNEL, handler)
    }
  },

  onTerminalEvent(listener: (event: TerminalEvent) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, termEvent: TerminalEvent): void => {
      listener(termEvent)
    }
    ipcRenderer.on(IPC_TERMINAL_EVENT_CHANNEL, handler)
    return () => {
      ipcRenderer.removeListener(IPC_TERMINAL_EVENT_CHANNEL, handler)
    }
  },

  onDesktopEvent(listener: (event: DesktopHostEvent) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, desktopEvent: DesktopHostEvent): void => {
      listener(desktopEvent)
    }
    ipcRenderer.on(IPC_DESKTOP_EVENT_CHANNEL, handler)
    return () => {
      ipcRenderer.removeListener(IPC_DESKTOP_EVENT_CHANNEL, handler)
    }
  },

  onAppCloseRequest(listener: (request: AppCloseGuardRequest) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, request: AppCloseGuardRequest): void => {
      listener(request)
    }
    ipcRenderer.on(IPC_APP_CLOSE_REQUEST_CHANNEL, handler)
    return () => {
      ipcRenderer.removeListener(IPC_APP_CLOSE_REQUEST_CHANNEL, handler)
    }
  },

  respondAppCloseRequest(response: AppCloseGuardResponse): void {
    ipcRenderer.send(IPC_APP_CLOSE_RESPONSE_CHANNEL, response)
  },

  reportActiveSession(sessionId: string | null): void {
    ipcRenderer.send(IPC_WINDOW_ACTIVE_SESSION_CHANNEL, sessionId)
  },

  getPathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  }
}

contextBridge.exposeInMainWorld('patchbayApi', api)
