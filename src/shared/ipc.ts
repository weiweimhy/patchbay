export const IPC_INVOKE_CHANNEL = 'patchbay:invoke' as const
export const IPC_SESSION_EVENT_CHANNEL = 'patchbay:session-event' as const
export const IPC_TERMINAL_EVENT_CHANNEL = 'patchbay:terminal-event' as const
export const IPC_DESKTOP_EVENT_CHANNEL = 'patchbay:desktop-event' as const
export const IPC_WINDOW_ACTIVE_SESSION_CHANNEL = 'patchbay:window-active-session' as const
export const IPC_APP_CLOSE_REQUEST_CHANNEL = 'patchbay:app-close-request' as const
export const IPC_APP_CLOSE_RESPONSE_CHANNEL = 'patchbay:app-close-response' as const

export interface AppCloseGuardRequest {
  requestId: string
}

export type AppCloseGuardResponseAction = 'allow' | 'cancel' | 'reveal'

export interface AppCloseGuardResponse {
  requestId: string
  action: AppCloseGuardResponseAction
}

export type DesktopNotificationKind = 'approval' | 'completed' | 'error' | 'security'

export type DesktopHostEvent =
  | {
      type: 'notification.clicked'
      sessionId: string
      projectId?: string | null
      kind: DesktopNotificationKind
    }
  | {
      type: 'notification.sound'
      sessionId: string
      kind: DesktopNotificationKind
    }
  | {
      type: 'settings.changed'
      settings: import('./types').PatchbaySettings
    }
  | {
      type: 'diff-review.dispatch'
      projectId: string
      sessionId: string
      mode: import('./types').DiffReviewDispatchMode
      markdown: string
      commentIds: string[]
    }
  | {
      type: 'security.notification.clicked'
      deviceId: string
      kind: import('./gateway').RemoteDeviceSecurityEventKind
    }
  | {
      type: 'project.relocated'
      projectId: string
      previousRootPath: string
      nextRootPath: string
    }
  | {
      type: 'project.file-saved'
      projectId: string
      worktreePath: string | null
      relPath: string
      sha256?: string
      mtimeMs?: number
    }
  | {
      type: 'app-update.download-state'
      state: import('./types').AppUpdateDownloadState
    }

export interface IpcInvokePayload {
  method: string
  args: unknown[]
}

export interface IpcInvokeResponse<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}

export const REMOTE_SOCKET_EVENT = 'patchbay:remote-socket'
export type RemoteSocketEvent =
  | { id: string; type: 'open' | 'error' }
  | { id: string; type: 'message'; data: string }
  | { id: string; type: 'close'; code: number; reason: string }
