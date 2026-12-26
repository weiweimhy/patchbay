import type { Session } from '@shared/types'
import type { HostMcpTurnSecurityContext, PatchbayHostMcpCore } from '../hostMcpTypes'

export interface HostMcpPromptSecurityOpts {
  isRemoteTriggered: boolean
  forceApproval: boolean
  allowRemoteTurbo: boolean
  remoteDeviceId?: string
}

export interface HostMcpHandlerContext {
  readonly core: PatchbayHostMcpCore
  now(): number
  requireCallingSession(callingSessionId: string): Session
  requireMutableCaller(callingSessionId: string, actionLabel: string): Session
  assertDispatchRateLimit(callingSessionId: string): {
    now: number
    recentSession: number[]
    recentHost: number[]
  }
  enforceDispatchRateLimit(callingSessionId: string): void
  enforceProjectCreateRateLimit(callingSessionId: string): void
  buildPromptSecurityOpts(
    security: HostMcpTurnSecurityContext
  ): HostMcpPromptSecurityOpts | undefined
}
