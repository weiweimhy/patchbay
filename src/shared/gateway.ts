import type { EventEnvelope, TerminalEvent } from './events'

export type RemoteDeviceKind = 'mobile-pwa' | 'remote-desktop'
export type RemotePermissionLevel = 'L0' | 'L1' | 'L2' | 'L3'

export interface RemoteGatewayConfig {
  enabled: boolean
  host: '127.0.0.1'
  port: number
  publicBaseUrl: string | null
  allowRemoteDiscard: boolean
  forceApprovalForRemote: boolean
  allowRemoteTerminal: boolean
  allowRemoteExternalIde: boolean
  maxActiveConnections: number
}

export interface RemoteEffectivePolicy {
  allowRemoteDiscard: boolean
  forceApprovalForRemote: boolean
  allowRemoteTerminal: boolean
  allowRemoteExternalIde: boolean
  deviceKind: RemoteDeviceKind
}

export interface RemoteGatewayStatus {
  running: boolean
  host: '127.0.0.1'
  port: number | null
  baseUrl: string | null
  publicBaseUrl: string | null
  hostEpochId: string
  protocolVersion: 1
  activeConnections: number
  maxActiveConnections: number
  pairedDeviceCount: number
  startedAt: number | null
  lastError: string | null
}

export interface PairingTicketView {
  code: string
  expiresAt: number
  ttlMs: number
  baseUrl: string
  qrPayload: string
}

export interface PairedDeviceInfo {
  id: string
  name: string
  deviceKind: RemoteDeviceKind
  tokenPrefix: string
  scopes: string[]
  createdAt: number
  lastSeenAt: number | null
  lastRemoteAddr: string | null
  revokedAt: number | null
  activeConnections: number
}

export type RemoteAuditEventType =
  | 'pair.created'
  | 'pair.success'
  | 'pair.failed'
  | 'pair.rate_limited'
  | 'auth.ok'
  | 'auth.err'
  | 'device.revoked'
  | 'rpc'
  | 'sub'

export interface RemoteAuditEntry {
  ts: number
  event: RemoteAuditEventType
  deviceId?: string | null
  deviceName?: string | null
  deviceKind?: RemoteDeviceKind | null
  method?: string
  level?: RemotePermissionLevel
  allowed: boolean
  reason?: string
  sessionId?: string
  decision?: 'allow' | 'deny'
  remoteAddr?: string | null
  durationMs?: number
}

export interface GatewayHealthPayload {
  ok: true
  service: 'patchbay-gateway'
  version: string
  protocolVersion: 1
  hostEpochId: string
}

export interface PairExchangeRequest {
  code: string
  deviceName: string
  deviceKind?: RemoteDeviceKind
}

export interface PairExchangeResponse {
  deviceId: string
  token: string
  hostEpochId: string
  policy: RemoteEffectivePolicy
}

export type GatewayAuthErrorCode =
  | 'INVALID_TOKEN'
  | 'REVOKED'
  | 'CONNECTION_LIMIT'
  | 'AUTH_TIMEOUT'

export type GatewayClientFrame =
  | {
      type: 'auth.hello'
      token: string
      clientVersion?: string
      clientKind: RemoteDeviceKind
    }
  | { type: 'rpc.req'; id: string; method: string; args: unknown[] }
  | { type: 'sub.sessions'; subscribe: boolean }
  | { type: 'sub.terminal'; subscribe: boolean }
  | { type: 'replay.req'; id: string; sessionId: string; afterSeq: number; hostEpochId: string }
  | { type: 'ping'; ts: number }

export type GatewayServerFrame =
  | {
      type: 'auth.ok'
      deviceId: string
      deviceName: string
      hostEpochId: string
      protocolVersion: 1
      policy: RemoteEffectivePolicy
    }
  | { type: 'auth.err'; code: GatewayAuthErrorCode; message: string }
  | { type: 'rpc.res'; id: string; ok: true; data: unknown }
  | { type: 'rpc.res'; id: string; ok: false; code: string; error: string }
  | { type: 'event.session'; envelope: EventEnvelope }
  | { type: 'event.terminal'; event: TerminalEvent }
  | {
      type: 'replay.res'
      id: string
      sessionId: string
      hostEpochId: string
      events: EventEnvelope[]
      oldestSeq: number | null
      latestSeq: number
      snapshotRequired: boolean
      reason?: 'epoch-mismatch' | 'window-evicted' | 'seq-ahead'
    }
  | { type: 'pong'; ts: number; serverTs: number }
  | { type: 'session.revoked'; reason: string }
