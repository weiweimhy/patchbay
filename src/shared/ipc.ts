export const IPC_INVOKE_CHANNEL = 'patchbay:invoke' as const
export const IPC_SESSION_EVENT_CHANNEL = 'patchbay:session-event' as const
export const IPC_TERMINAL_EVENT_CHANNEL = 'patchbay:terminal-event' as const

export interface IpcInvokePayload {
  method: string
  args: unknown[]
}

export interface IpcInvokeResponse<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}
