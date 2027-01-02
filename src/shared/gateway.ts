import type { EventEnvelope, TerminalEvent } from './events'

export type RemoteDeviceKind = 'mobile-pwa' | 'mobile-android' | 'remote-desktop'
export type PairingAllowedKind = 'mobile' | 'remote-desktop'
export type RemotePermissionLevel = 'L0' | 'L1' | 'L2' | 'L3'

export interface CreatePairingCodeOptions {
  allowedKind?: PairingAllowedKind
}

export interface LanTlsConfig {
  enabled: boolean
  port: number
  /** Explicitly selected local RFC 1918 private IPv4 interface address, or '' (unset). */
  bindHost: string
}

export interface LanTlsStatus {
  running: boolean
  port: number | null
  bindHost: string | null
  urls: string[]
  tlsPinSha256: string | null
  certExpiresAt: number | null
  certSanMismatch?: boolean
  /** Indicates whether the persisted private key is wrapped by OS encryption (e.g. DPAPI) or relies on OS user-dir isolation only. */
  keyProtection?: 'os-protected' | 'file-only'
  lastError: string | null
}

export interface LanNetworkInterface {
  name: string
  address: string
  netmask: string
  cidr: string | null
}

export type RemoteVoiceTranscribeProvider = 'openai-compatible' | 'gemini'

export interface RemoteVoiceTranscribeConfig {
  enabled: boolean
  provider: RemoteVoiceTranscribeProvider
  baseUrl: string
  model: string
  /** Optional API key stored on desktop host (always redacted from remote getSettings / diagnostics). */
  apiKey?: string
}

export interface TranscribeAudioInput {
  audioBase64: string
  mimeType: 'audio/wav'
  language?: string
}

export interface TranscribeAudioResult {
  text: string
  provider: RemoteVoiceTranscribeProvider
  model: string
}

export interface RemoteGatewayConfig {
  enabled: boolean
  host: '127.0.0.1'
  port: number
  publicBaseUrl: string | null
  /** Optional extra browser Origins allowed alongside `publicBaseUrl` and the active loopback port (e.g. forwarded loopback ports or secondary HTTPS entrypoints). */
  extraAllowedOrigins?: string[]
  allowRemoteDiscard: boolean
  forceApprovalForRemote: boolean
  /** Allow remote clients to run Agent turns in full-access `turbo` mode (requires `forceApprovalForRemote === false`). */
  allowRemoteTurbo?: boolean
  allowRemoteTerminal: boolean
  /** Allow mobile devices (`mobile-pwa` / `mobile-android`) to access remote PTY terminals (separate from desktop `allowRemoteTerminal`). */
  allowRemoteMobileTerminal?: boolean
  /** Allow remote clients to perform Quick Edit (`writeProjectFile`) on eligible project text files. */
  allowRemoteQuickEdit?: boolean
  /** Allow remote clients to create, bind, and fork into managed Git worktrees (excludes remove/prune). */
  allowRemoteWorktree?: boolean
  allowRemoteExternalIde: boolean
  maxActiveConnections: number
  keepAwakeWhileRunning?: boolean
  notifyOnNewDevice?: boolean
  lanTls?: LanTlsConfig
  /** Host-proxied voice transcription configuration so mobile clients can dictate with zero local API keys. */
  voiceTranscribe?: RemoteVoiceTranscribeConfig
}

export interface RemoteEffectivePolicy {
  allowRemoteDiscard: boolean
  forceApprovalForRemote: boolean
  allowRemoteTurbo?: boolean
  allowRemoteTerminal: boolean
  allowRemoteMobileTerminal?: boolean
  allowRemoteQuickEdit?: boolean
  allowRemoteWorktree?: boolean
  allowRemoteExternalIde: boolean
  /** True when the desktop host has a valid, enabled voice transcription proxy ready for `transcribeAudio`. */
  allowRemoteVoiceTranscribe?: boolean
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
  keepAwakeActive?: boolean
  lanTls?: LanTlsStatus
}

export interface PairingTicketView {
  code: string
  expiresAt: number
  ttlMs: number
  baseUrl: string
  /** Direct browser-openable entry URL (never contains tokens or pairing code). */
  entryUrl?: string
  /** Allowed device category bound to this pairing ticket (defaults to 'mobile'). */
  allowedKind?: PairingAllowedKind
  /** Present when LAN TLS is active at ticket creation time (`v: 2` QR payload). */
  lanUrls?: string[]
  /** SPKI SHA-256 certificate pin (`sha256/...`) paired with `lanUrls`. */
  tlsPinSha256?: string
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
  | 'security.alert'
  | 'rpc'
  | 'sub'

export type RemoteDeviceSecurityEventKind = 'device.paired' | 'device.first_connected'

export interface RemoteDeviceSecurityEvent {
  kind: RemoteDeviceSecurityEventKind
  deviceId: string
  deviceName: string
  deviceKind: RemoteDeviceKind
  remoteAddr: string | null
  ts: number
}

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
      /** Client supports receiving asynchronous `policy.updated` server push frames. */
      supportsPolicyUpdates?: boolean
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
      type: 'event.project_relocated'
      projectId: string
      previousRootPath: string
      nextRootPath: string
    }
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
  | { type: 'policy.updated'; policy: RemoteEffectivePolicy }
  | { type: 'session.revoked'; reason: string }

export type TunnelProviderId = 'tailscale' | 'caddy' | 'easytier' | 'cloudflared' | 'frp'

export type TunnelProviderStatus = 'connected' | 'installed' | 'not-installed' | 'error'

export type TunnelProviderStage =
  | 'not-installed'
  | 'installed'
  | 'authenticated'
  | 'forwarding'
  | 'verified'

export type TunnelExposureKind =
  | 'loopback'
  | 'lan'
  | 'private-tailnet'
  | 'private-p2p'
  | 'self-hosted-https'
  | 'public-funnel'
  | 'temporary-public'
  | 'custom'

export interface TunnelProviderInfo {
  id: TunnelProviderId
  label: string
  recommended?: boolean
  available: boolean
  running: boolean
  status: TunnelProviderStatus
  stage?: TunnelProviderStage
  exposure?: TunnelExposureKind
  verified?: boolean
  /** Detected DNS URL before Serve forwarding is confirmed (informational only, never auto-suggested). */
  detectedDnsUrl?: string | null
  /** Non-destructive warning when a likely stale route (e.g. pointing to a different local loopback port) is detected. */
  staleRouteHint?: string | null
  version: string | null
  executablePath: string | null
  publicUrl: string | null
  suggestedCommand: string
  message: string
}

export interface TunnelProbeResult {
  checkedAt: number
  gatewayPort: number
  recommendedProvider: TunnelProviderId
  suggestedPublicUrl: string | null
  providers: TunnelProviderInfo[]
}

export interface TailscaleServeOptions {
  httpsPort?: number
}

export interface TailscaleServeActionResult {
  ok: boolean
  configured: boolean
  verified: boolean
  alreadyConfigured?: boolean
  conflict?: boolean
  funnelEnabled?: boolean
  publicUrl: string | null
  removedUrl?: string | null
  removedUrls?: string[]
  httpsPort: number
  message: string
}

export type TransportMode = 'local-ipc' | 'remote-ws'

export type WsConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'revoked'
  | 'error'

export interface WsSnapshotSyncEvent {
  sessionId: string
  hostEpochId: string
  latestSeq: number
  reason: 'epoch-mismatch' | 'window-evicted' | 'seq-ahead'
}

export interface WsConnectionState {
  status: WsConnectionStatus
  baseUrl: string
  deviceId: string | null
  deviceName: string | null
  hostEpochId: string | null
  policy: RemoteEffectivePolicy | null
  reconnectAttempt: number
  nextRetryAt: number | null
  lastError: string | null
  lastPongAt: number | null
  revokedReason: string | null
}

export type RemoteDiagnosticMode = 'host-self-check' | 'client-probe'

export type RemoteDiagnosticStepId =
  | 'url_format'
  | 'host_gateway'
  | 'dns_resolve'
  | 'http_tls_health'
  | 'origin_policy'
  | 'ws_upgrade'
  | 'device_auth'

export type RemoteDiagnosticStepStatus = 'pass' | 'warn' | 'fail' | 'skipped'

export interface RemoteDiagnosticStep {
  id: RemoteDiagnosticStepId
  label: string
  status: RemoteDiagnosticStepStatus
  summary: string
  suggestion?: string | null
  durationMs: number
}

export interface RemoteDiagnosticInput {
  targetUrl: string
  mode: RemoteDiagnosticMode
  /** Optional browser Origin header to test against gateway CORS/CSWSH allowlist. */
  checkBrowserOrigin?: string | null
  /** Optional existing device token (in-memory only; never persisted, logged, or echoed back). */
  deviceToken?: string | null
  /** Optional configured port (for host-self-check drift warning). */
  configuredPort?: number | null
}

export interface RemoteDiagnosticReport {
  checkedAt: number
  mode: RemoteDiagnosticMode
  targetUrl: string
  normalizedUrl: string | null
  exposure: TunnelExposureKind
  overallStatus: 'ok' | 'warn' | 'fail'
  summary: string
  gatewayVersion: string | null
  hostEpochIdMatched: boolean | null
  steps: RemoteDiagnosticStep[]
}
