import { buildGatewayWsUrl } from '@shared/gatewayUrl'
export { buildGatewayWsUrl } from '@shared/gatewayUrl'
import type { EventEnvelope, TerminalEvent } from '@shared/events'
import type {
  GatewayClientFrame,
  GatewayServerFrame,
  RemoteDeviceKind,
  WsConnectionState,
  WsSnapshotSyncEvent
} from '@shared/gateway'
import type { DesktopHostEvent } from '@shared/ipc'
import type { IPatchbayTransport, WorkspaceSnapshot } from '@shared/transport'
import type {
  ChatMessage,
  FileDiffSummary,
  SessionRuntimeState,
  WriteProjectFileInput,
  WriteProjectFileResult
} from '@shared/types'

export interface WebSocketMessageLike {
  data: unknown
}

export interface WebSocketCloseLike {
  code?: number
  reason?: string
}

export interface WebSocketLike {
  readonly readyState: number
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: WebSocketMessageLike) => void) | null
  onerror: ((ev: unknown) => void) | null
  onclose: ((ev: WebSocketCloseLike) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface WsSnapshotSyncPayload extends WsSnapshotSyncEvent {
  workspace: WorkspaceSnapshot | null
  messages: ChatMessage[] | null
  runtime: SessionRuntimeState | null
  diffs: FileDiffSummary[] | null
}

export interface WebSocketTransportOptions {
  baseUrl: string
  token: string
  clientKind?: RemoteDeviceKind
  clientVersion?: string
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  maxMissedPongs?: number
  rpcTimeoutMs?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
  reconnectJitterRatio?: number
  autoConnect?: boolean
  maxTrackedSessions?: number
  webSocketFactory?: (url: string) => WebSocketLike
  onSnapshotRequired?: (payload: WsSnapshotSyncPayload, transport: WebSocketTransport) => void | Promise<void>
}

export class WebSocketRpcError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'WebSocketRpcError'
  }
}

interface PendingRpc {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface PendingReplay {
  sessionId: string
  token: number
  resolve: () => void
  timer: ReturnType<typeof setTimeout>
  retry: () => void
}

const WS_OPEN = 1
const MAX_TRACKED_SESSIONS_DEFAULT = 200
const MAX_BUFFERED_LIVE = 2048

function defaultWebSocketFactory(url: string): WebSocketLike {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('当前运行环境缺少原生 WebSocket 实现')
  }
  return new globalThis.WebSocket(url) as unknown as WebSocketLike
}

const sharedTextDecoder = new TextDecoder()

function decodeMessageDataSync(data: unknown): string | null | undefined {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) {
    return sharedTextDecoder.decode(new Uint8Array(data))
  }
  if (ArrayBuffer.isView(data)) {
    return sharedTextDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return undefined
  }
  return null
}

/**
 * Remote Renderer transport implementing IPatchbayTransport over Patchbay Gateway WS Protocol v1.
 * Features:
 * - First-frame `auth.hello` authentication (never passes token in URL query)
 * - 15s heartbeat ping/pong with 2-miss disconnect detection & visibilitychange probe
 * - Exponential backoff reconnect (1s -> 2s -> 4s -> 8s -> 15s + jitter)
 * - Ordered EventEnvelope.seq catch-up on reconnect & automatic 4-way snapshot alignment on eviction/epoch change
 */
export class WebSocketTransport implements IPatchbayTransport {
  private readonly wsUrl: string
  private readonly token: string
  private readonly clientKind: RemoteDeviceKind
  private readonly clientVersion?: string
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly maxMissedPongs: number
  private readonly rpcTimeoutMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly reconnectJitterRatio: number
  private readonly maxTrackedSessions: number
  private readonly wsFactory: (url: string) => WebSocketLike

  private ws: WebSocketLike | null = null
  private disposed = false
  private manualDisconnect = false
  private fatalAuthRejected = false
  private hasAuthenticatedOnce = false
  private readonly cursorEpochs = new Map<string, string>()
  private previousEpochId: string | null = null
  private requestCounter = 0

  private state: WsConnectionState
  private readyPromise: Promise<WsConnectionState> | null = null
  private resolveReady: ((state: WsConnectionState) => void) | null = null
  private rejectReady: ((err: Error) => void) | null = null

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private missedPongs = 0

  private readonly pendingRpcs = new Map<string, PendingRpc>()
  private readonly pendingReplays = new Map<string, PendingReplay>()
  private readonly sessionListeners = new Set<(envelope: EventEnvelope) => void>()
  private readonly terminalListeners = new Set<(event: TerminalEvent) => void>()
  private readonly desktopEventListeners = new Set<(event: DesktopHostEvent) => void>()
  private readonly connectionListeners = new Set<(state: WsConnectionState) => void>()
  private readonly snapshotListeners = new Set<(payload: WsSnapshotSyncPayload) => void>()

  private readonly lastSeqBySession = new Map<string, number>()
  private readonly replayingSessions = new Set<string>()
  private readonly bufferedLiveBySession = new Map<string, EventEnvelope[]>()
  private readonly resyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly replayTokenBySession = new Map<string, number>()
  private replayTokenSeq = 0

  private readonly visibilityHandler: (() => void) | null = null

  constructor(options: WebSocketTransportOptions) {
    this.wsUrl = buildGatewayWsUrl(options.baseUrl)
    this.token = options.token
    this.clientKind = options.clientKind ?? 'remote-desktop'
    this.clientVersion = options.clientVersion
    this.heartbeatIntervalMs = Math.max(50, options.heartbeatIntervalMs ?? 15_000)
    this.heartbeatTimeoutMs = Math.max(
      25,
      Math.min(options.heartbeatTimeoutMs ?? 5_000, this.heartbeatIntervalMs)
    )
    this.maxMissedPongs = Math.max(1, options.maxMissedPongs ?? 2)
    this.rpcTimeoutMs = Math.max(100, options.rpcTimeoutMs ?? 30_000)
    this.reconnectBaseDelayMs = Math.max(20, options.reconnectBaseDelayMs ?? 1_000)
    this.reconnectMaxDelayMs = Math.max(this.reconnectBaseDelayMs, options.reconnectMaxDelayMs ?? 15_000)
    this.reconnectJitterRatio = Math.max(0, Math.min(1, options.reconnectJitterRatio ?? 0.2))
    this.maxTrackedSessions = Math.max(10, options.maxTrackedSessions ?? MAX_TRACKED_SESSIONS_DEFAULT)
    this.wsFactory = options.webSocketFactory ?? defaultWebSocketFactory

    this.state = {
      status: 'disconnected',
      baseUrl: options.baseUrl,
      deviceId: null,
      deviceName: null,
      hostEpochId: null,
      policy: null,
      reconnectAttempt: 0,
      nextRetryAt: null,
      lastError: null,
      lastPongAt: null,
      revokedReason: null
    }

    if (options.onSnapshotRequired) {
      const cb = options.onSnapshotRequired
      this.snapshotListeners.add((payload) => {
        void cb(payload, this)
      })
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.visibilityHandler = () => {
        if (document.visibilityState !== 'visible' || this.disposed || this.manualDisconnect) return
        if (this.state.status === 'reconnecting') {
          this.clearReconnectTimer()
          this.openSocket()
        } else if (this.state.status === 'connected') {
          this.sendPingNow()
        }
      }
      document.addEventListener('visibilitychange', this.visibilityHandler)
    }

    if (options.autoConnect !== false) {
      void this.connect().catch(() => {
        // Initial connect failure transitions to reconnecting/error state without unhandled rejection
      })
    }
  }

  getConnectionState(): WsConnectionState {
    return { ...this.state }
  }

  subscribeConnectionState(listener: (state: WsConnectionState) => void): () => void {
    this.connectionListeners.add(listener)
    try {
      listener(this.getConnectionState())
    } catch (err) {
      console.error('[Patchbay][WebSocketTransport] connection listener error:', err)
    }
    return () => {
      this.connectionListeners.delete(listener)
    }
  }

  subscribeSnapshotSync(listener: (payload: WsSnapshotSyncPayload) => void): () => void {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  trackSession(sessionId: string, initialSeq?: number): void {
    if (!sessionId) return
    const existing = this.lastSeqBySession.get(sessionId)
    if (existing !== undefined) {
      // Refresh LRU order
      this.lastSeqBySession.delete(sessionId)
      const nextVal = initialSeq !== undefined ? Math.max(existing, initialSeq) : existing
      this.lastSeqBySession.set(sessionId, nextVal)
      return
    }
    this.lastSeqBySession.set(sessionId, Math.max(0, initialSeq ?? 0))
    while (this.lastSeqBySession.size > this.maxTrackedSessions) {
      const oldestKey = this.lastSeqBySession.keys().next().value
      if (oldestKey === undefined) break
      this.untrackSession(oldestKey)
    }
  }

  untrackSession(sessionId: string): void {
    const timer = this.resyncTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.resyncTimers.delete(sessionId)
    }
    this.clearSessionPendingReplays(sessionId)
    this.replayTokenBySession.delete(sessionId)
    this.cursorEpochs.delete(sessionId)
    this.lastSeqBySession.delete(sessionId)
    this.replayingSessions.delete(sessionId)
    this.bufferedLiveBySession.delete(sessionId)
  }

  getLastSeq(sessionId: string): number {
    return this.lastSeqBySession.get(sessionId) ?? 0
  }

  connect(): Promise<WsConnectionState> {
    if (this.disposed) {
      return Promise.reject(new WebSocketRpcError('WS_DISPOSED', 'WebSocketTransport 已销毁'))
    }
    if (this.state.status === 'connected') {
      return Promise.resolve(this.getConnectionState())
    }
    if (this.state.status === 'revoked') {
      return Promise.reject(
        new WebSocketRpcError('REVOKED', this.state.revokedReason ?? '设备已被吊销，请重新配对')
      )
    }
    this.manualDisconnect = false
    this.fatalAuthRejected = false
    if (!this.readyPromise) {
      this.readyPromise = new Promise<WsConnectionState>((resolve, reject) => {
        this.resolveReady = resolve
        this.rejectReady = reject
      })
    }
    if (!this.ws) {
      this.clearReconnectTimer()
      this.openSocket()
    }
    return this.readyPromise
  }

  disconnect(): void {
    this.manualDisconnect = true
    this.clearReconnectTimer()
    this.stopHeartbeat()
    for (const timer of this.resyncTimers.values()) clearTimeout(timer)
    this.resyncTimers.clear()
    this.rejectAllPending(new WebSocketRpcError('WS_DISCONNECTED', '已主动断开远程连接'))
    this.settleReadyReject(new WebSocketRpcError('WS_DISCONNECTED', '已主动断开远程连接'))
    const socket = this.ws
    this.ws = null
    if (socket) {
      this.detachSocketHandlers(socket)
      try {
        socket.close(1000, 'Client disconnected')
      } catch {
        // Ignore close errors
      }
    }
    this.updateState({
      status: 'disconnected',
      nextRetryAt: null,
      reconnectAttempt: 0
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
    }
    this.disconnect()
    this.sessionListeners.clear()
    this.terminalListeners.clear()
    this.desktopEventListeners.clear()
    this.connectionListeners.clear()
    this.snapshotListeners.clear()
    this.lastSeqBySession.clear()
    this.replayingSessions.clear()
    this.bufferedLiveBySession.clear()
    this.replayTokenBySession.clear()
  }

  sendPingNow(): void {
    if (this.state.status !== 'connected' || !this.ws || this.ws.readyState !== WS_OPEN) return
    if (this.pongTimeoutTimer) return
    const socket = this.ws
    if (!this.trySendFrame({ type: 'ping', ts: Date.now() })) {
      this.forceCloseAndReconnect(socket, 4000, '心跳发送失败，正在尝试重连主机')
      return
    }
    this.pongTimeoutTimer = setTimeout(() => {
      this.pongTimeoutTimer = null
      this.missedPongs += 1
      if (this.missedPongs >= this.maxMissedPongs) {
        const currentSocket = this.ws
        if (currentSocket) {
          this.updateState({ lastError: '心跳超时，正在尝试重连主机' })
          this.forceCloseAndReconnect(currentSocket, 4000, 'Heartbeat timeout')
        }
      }
    }, this.heartbeatTimeoutMs)
  }

  private forceCloseAndReconnect(socket: WebSocketLike, code: number, reason: string): void {
    if (this.ws !== socket) return
    // Detach callbacks before closing so half-open sockets stuck in CLOSING never hang or double-fire
    this.detachSocketHandlers(socket)
    try {
      socket.close(code, reason)
    } catch {
      // Ignore close errors on half-open sockets
    }
    this.handleSocketClose(socket, code, reason)
  }

  private clearSessionPendingReplays(sessionId: string): void {
    for (const [id, entry] of [...this.pendingReplays.entries()]) {
      if (entry.sessionId !== sessionId) continue
      this.pendingReplays.delete(id)
      clearTimeout(entry.timer)
      entry.resolve()
    }
  }

  private mergeBufferedLive(
    existing?: EventEnvelope[],
    incoming?: EventEnvelope[],
    floorSeq = 0
  ): EventEnvelope[] {
    const bySeq = new Map<number, EventEnvelope>()
    if (existing) {
      for (const env of existing) {
        if (env.seq > floorSeq && !bySeq.has(env.seq)) {
          bySeq.set(env.seq, env)
        }
      }
    }
    if (incoming) {
      for (const env of incoming) {
        if (env.seq > floorSeq && !bySeq.has(env.seq)) {
          bySeq.set(env.seq, env)
        }
      }
    }
    const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    return sorted.length > MAX_BUFFERED_LIVE ? sorted.slice(0, MAX_BUFFERED_LIVE) : sorted
  }

  async syncTrackedSessions(): Promise<void> {
    if (this.state.status !== 'connected' || !this.ws || this.ws.readyState !== WS_OPEN) return
    const tracked = [...this.lastSeqBySession.entries()]
    if (tracked.length === 0) return
    const epochForReplay = this.previousEpochId ?? this.state.hostEpochId ?? ''
    await Promise.all(tracked.map(([sessionId]) => this.replaySession(sessionId, this.cursorEpochs.get(sessionId) ?? epochForReplay, 0)))
  }

  private replaySession(sessionId: string, epoch: string, attempt: number, backoffStep = 0): Promise<void> {
    if (!this.ws || !this.lastSeqBySession.has(sessionId) || this.disposed || this.manualDisconnect) {
      return Promise.resolve()
    }
    const prevResync = this.resyncTimers.get(sessionId)
    if (prevResync) {
      clearTimeout(prevResync)
      this.resyncTimers.delete(sessionId)
    }
    this.clearSessionPendingReplays(sessionId)

    const id = `replay-${++this.requestCounter}`
    const token = ++this.replayTokenSeq
    this.replayTokenBySession.set(sessionId, token)
    this.replayingSessions.add(sessionId)
    this.cursorEpochs.set(sessionId, epoch)
    const floorSeq = this.lastSeqBySession.get(sessionId) ?? 0
    const mergedBuffer = this.mergeBufferedLive(
      this.bufferedLiveBySession.get(sessionId),
      undefined,
      floorSeq
    )
    this.bufferedLiveBySession.set(sessionId, mergedBuffer)

    return new Promise((resolve) => {
      const retry = () => {
        this.pendingReplays.delete(id)
        if (this.replayTokenBySession.get(sessionId) !== token) {
          resolve()
          return
        }
        if (attempt >= 2) {
          // R2-13: Exhausted immediate attempts; schedule bounded backoff resync instead of freezing forever
          if (!this.disposed && !this.manualDisconnect && this.ws && this.lastSeqBySession.has(sessionId)) {
            const delay = Math.min(
              this.reconnectMaxDelayMs,
              this.reconnectBaseDelayMs * Math.pow(2, Math.min(backoffStep, 5))
            )
            const resyncTimer = setTimeout(() => {
              this.resyncTimers.delete(sessionId)
              if (
                !this.disposed &&
                !this.manualDisconnect &&
                this.state.status === 'connected' &&
                this.replayingSessions.has(sessionId) &&
                this.replayTokenBySession.get(sessionId) === token
              ) {
                void this.replaySession(sessionId, epoch, 0, backoffStep + 1)
              }
            }, delay)
            this.resyncTimers.set(sessionId, resyncTimer)
          }
          resolve()
          return
        }
        resolve(this.replaySession(sessionId, epoch, attempt + 1, backoffStep))
      }
      const timer = setTimeout(retry, this.rpcTimeoutMs)
      this.pendingReplays.set(id, { sessionId, token, resolve, timer, retry })
      if (
        !this.trySendFrame({
          type: 'replay.req',
          id,
          sessionId,
          afterSeq: this.lastSeqBySession.get(sessionId) ?? 0,
          hostEpochId: epoch
        })
      ) {
        clearTimeout(timer)
        this.pendingReplays.delete(id)
        if (this.ws && this.ws.readyState === WS_OPEN) {
          retry()
        } else {
          resolve()
        }
      }
    })
  }

  // ---------------- Socket Lifecycle ----------------

  private openSocket(): void {
    if (
      this.disposed ||
      this.manualDisconnect ||
      this.state.status === 'revoked' ||
      this.fatalAuthRejected
    ) {
      return
    }
    this.stopHeartbeat()

    const prevSocket = this.ws
    if (prevSocket) {
      this.detachSocketHandlers(prevSocket)
      try {
        prevSocket.close()
      } catch {
        // Ignore
      }
      this.ws = null
    }

    this.updateState({
      status: this.hasAuthenticatedOnce ? 'reconnecting' : 'connecting',
      nextRetryAt: null
    })

    let socket: WebSocketLike
    try {
      socket = this.wsFactory(this.wsUrl)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.updateState({ lastError: message })
      this.scheduleReconnect()
      return
    }

    this.ws = socket

    socket.onopen = () => {
      if (this.ws !== socket || this.disposed) return
      this.updateState({ status: 'authenticating', lastError: null })
      if (
        !this.trySendFrame({
          type: 'auth.hello',
          token: this.token,
          clientKind: this.clientKind,
          supportsPolicyUpdates: true,
          ...(this.clientVersion ? { clientVersion: this.clientVersion } : {})
        })
      ) {
        this.forceCloseAndReconnect(socket, 1006, '鉴权握手发送失败')
      }
    }

    const processMessageText = (text: string | null) => {
      if (!text || this.ws !== socket || this.disposed) return
      let frame: GatewayServerFrame
      try {
        frame = JSON.parse(text) as GatewayServerFrame
      } catch {
        return
      }
      this.handleServerFrame(frame)
    }

    socket.onmessage = (ev) => {
      if (this.ws !== socket || this.disposed) return
      const syncText = decodeMessageDataSync(ev.data)
      if (syncText !== undefined) {
        processMessageText(syncText)
        return
      }
      void (ev.data as Blob)
        .text()
        .then(processMessageText)
        .catch(() => {
          // Ignore malformed frame decode errors
        })
    }

    socket.onerror = () => {
      if (this.ws !== socket || this.disposed) return
      this.updateState({ lastError: 'WebSocket 连接异常' })
    }

    socket.onclose = (ev) => {
      this.handleSocketClose(socket, ev?.code ?? 1006, ev?.reason ?? '')
    }
  }

  private detachSocketHandlers(socket: WebSocketLike): void {
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
  }

  private handleSocketClose(socket: WebSocketLike, code: number, reason: string): void {
    if (this.ws !== socket) return
    this.detachSocketHandlers(socket)
    this.ws = null
    this.stopHeartbeat()

    const isRevoked = this.state.status === 'revoked' || code === 4003
    const isFatalAuth = this.fatalAuthRejected || this.state.status === 'error'

    if (isRevoked) {
      const revokedReason = this.state.revokedReason ?? (reason || '设备已被主机吊销')
      this.rejectAllPending(new WebSocketRpcError('REVOKED', revokedReason))
      this.settleReadyReject(new WebSocketRpcError('REVOKED', revokedReason))
      this.updateState({
        status: 'revoked',
        revokedReason,
        lastError: revokedReason,
        nextRetryAt: null
      })
      return
    }

    if (isFatalAuth) {
      const msg = this.state.lastError ?? '设备鉴权失败'
      this.rejectAllPending(new WebSocketRpcError('AUTH_FAILED', msg))
      this.settleReadyReject(new WebSocketRpcError('AUTH_FAILED', msg))
      return
    }

    this.rejectAllPending(new WebSocketRpcError('WS_DISCONNECTED', '与主机的连接已断开'))

    if (this.disposed || this.manualDisconnect) {
      this.settleReadyReject(new WebSocketRpcError('WS_DISCONNECTED', '连接已关闭'))
      this.updateState({ status: 'disconnected', nextRetryAt: null })
      return
    }

    this.updateState({
      status: 'reconnecting',
      lastError: reason || this.state.lastError || `连接中断 (code=${code})`
    })
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.manualDisconnect || this.state.status === 'revoked') return
    this.clearReconnectTimer()

    const attempt = this.state.reconnectAttempt
    const expDelay = Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * Math.pow(2, attempt))
    const jitter = this.reconnectJitterRatio > 0 ? Math.random() * expDelay * this.reconnectJitterRatio : 0
    const delayMs = Math.round(expDelay + jitter)

    this.updateState({
      status: 'reconnecting',
      reconnectAttempt: attempt + 1,
      nextRetryAt: Date.now() + delayMs
    })

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.openSocket()
    }, delayMs)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.missedPongs = 0
    this.heartbeatTimer = setInterval(() => {
      this.sendPingNow()
    }, this.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer)
      this.pongTimeoutTimer = null
    }
    this.missedPongs = 0
  }

  private sendFrame(frame: GatewayClientFrame): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      throw new WebSocketRpcError('WS_DISCONNECTED', 'WebSocket 当前未连接')
    }
    this.ws.send(JSON.stringify(frame))
  }

  private trySendFrame(frame: GatewayClientFrame): boolean {
    try {
      this.sendFrame(frame)
      return true
    } catch {
      return false
    }
  }

  private handleServerFrame(frame: GatewayServerFrame): void {
    switch (frame.type) {
      case 'auth.ok': {
        const shouldReplay = this.hasAuthenticatedOnce || this.lastSeqBySession.size > 0
        const prevEpoch = this.previousEpochId ?? frame.hostEpochId
        this.hasAuthenticatedOnce = true
        this.updateState({
          status: 'connected',
          deviceId: frame.deviceId,
          deviceName: frame.deviceName,
          hostEpochId: frame.hostEpochId,
          policy: frame.policy,
          reconnectAttempt: 0,
          nextRetryAt: null,
          lastError: null,
          revokedReason: null
        })
        this.startHeartbeat()

        if (this.sessionListeners.size > 0) {
          this.trySendFrame({ type: 'sub.sessions', subscribe: true })
        }
        if (this.terminalListeners.size > 0 && frame.policy.allowRemoteTerminal) {
          this.trySendFrame({ type: 'sub.terminal', subscribe: true })
        }

        if (shouldReplay && this.lastSeqBySession.size > 0) {
          const replaySocket = this.ws
          this.previousEpochId = prevEpoch
          void this.syncTrackedSessions().finally(() => {
            if (this.ws === replaySocket) this.previousEpochId = frame.hostEpochId
          })
        } else {
          this.previousEpochId = frame.hostEpochId
        }

        this.settleReadyResolve(this.getConnectionState())
        return
      }
      case 'auth.err': {
        const isRevoked = frame.code === 'REVOKED'
        const isFatal = frame.code === 'INVALID_TOKEN' || isRevoked
        if (isFatal) {
          this.fatalAuthRejected = true
          this.clearReconnectTimer()
        }
        this.updateState({
          status: isRevoked ? 'revoked' : isFatal ? 'error' : 'reconnecting',
          lastError: frame.message,
          revokedReason: isRevoked ? frame.message : null,
          ...(isFatal ? { nextRetryAt: null } : {})
        })
        if (isFatal) {
          this.settleReadyReject(new WebSocketRpcError(frame.code, frame.message))
        }
        return
      }
      case 'session.revoked': {
        this.updateState({
          status: 'revoked',
          revokedReason: frame.reason,
          lastError: frame.reason,
          nextRetryAt: null
        })
        this.rejectAllPending(new WebSocketRpcError('REVOKED', frame.reason))
        this.settleReadyReject(new WebSocketRpcError('REVOKED', frame.reason))
        return
      }
      case 'pong': {
        if (this.pongTimeoutTimer) {
          clearTimeout(this.pongTimeoutTimer)
          this.pongTimeoutTimer = null
        }
        this.missedPongs = 0
        this.updateState({ lastPongAt: Date.now() })
        return
      }
      case 'policy.updated': {
        const prevAllowTerm = this.state.policy?.allowRemoteTerminal === true
        const nextAllowTerm = frame.policy.allowRemoteTerminal === true
        this.updateState({ policy: frame.policy })
        if (this.terminalListeners.size > 0 && prevAllowTerm !== nextAllowTerm) {
          this.trySendFrame({ type: 'sub.terminal', subscribe: nextAllowTerm })
        }
        return
      }
      case 'rpc.res': {
        const pending = this.pendingRpcs.get(frame.id)
        if (!pending) return
        this.pendingRpcs.delete(frame.id)
        clearTimeout(pending.timer)
        if (frame.ok) {
          pending.resolve(frame.data)
        } else {
          pending.reject(new WebSocketRpcError(frame.code, frame.error))
        }
        return
      }
      case 'event.session': {
        this.handleIncomingSessionEnvelope(frame.envelope)
        return
      }
      case 'event.terminal': {
        for (const listener of [...this.terminalListeners]) {
          try {
            listener(frame.event)
          } catch (err) {
            console.error('[Patchbay][WebSocketTransport] terminal listener error:', err)
          }
        }
        return
      }
      case 'event.project_relocated': {
        const desktopEvt: DesktopHostEvent = {
          type: 'project.relocated',
          projectId: frame.projectId,
          previousRootPath: frame.previousRootPath,
          nextRootPath: frame.nextRootPath
        }
        for (const listener of [...this.desktopEventListeners]) {
          try {
            listener(desktopEvt)
          } catch (err) {
            console.error('[Patchbay][WebSocketTransport] desktop event listener error:', err)
          }
        }
        return
      }
      case 'replay.res': {
        this.handleReplayResponse(frame)
        return
      }
    }
  }

  private handleIncomingSessionEnvelope(envelope: EventEnvelope): void {
    const { sessionId, seq } = envelope
    if (this.replayingSessions.has(sessionId)) {
      const buf = this.bufferedLiveBySession.get(sessionId)
      if (buf && buf.length < MAX_BUFFERED_LIVE) {
        if (!buf.some((item) => item.seq === seq)) {
          buf.push(envelope)
        }
      }
      return
    }
    this.trackSession(sessionId, 0)
    const prevSeq = this.lastSeqBySession.get(sessionId) ?? 0
    if (seq <= prevSeq) return
    if (seq > prevSeq + 1) {
      const epoch = this.cursorEpochs.get(sessionId) ?? this.state.hostEpochId ?? ''
      void this.replaySession(sessionId, epoch, 0)
      const buf = this.bufferedLiveBySession.get(sessionId)
      if (buf && buf.length < MAX_BUFFERED_LIVE && !buf.some((item) => item.seq === seq)) {
        buf.push(envelope)
      }
      return
    }
    this.lastSeqBySession.set(sessionId, seq)
    this.dispatchSessionEnvelope(envelope)
  }

  private handleReplayResponse(res: Extract<GatewayServerFrame, { type: 'replay.res' }>): void {
    const pending = this.pendingReplays.get(res.id)
    if (!pending || pending.sessionId !== res.sessionId) return
    this.pendingReplays.delete(res.id)
    clearTimeout(pending.timer)

    const { sessionId } = res
    const token = pending.token
    if (this.replayTokenBySession.get(sessionId) !== token) {
      pending.resolve()
      return
    }

    if (res.snapshotRequired) {
      // Keep buffering live frames until the store receives the snapshot.
      // Disconnect/untrack/new replay advances or clears replayTokenBySession, invalidating stale RPC results.
      void this.readSnapshot(sessionId, res.hostEpochId, res.latestSeq, res.reason ?? 'window-evicted')
        .then((payload) => {
          if (this.replayTokenBySession.get(sessionId) !== token) return
          this.cursorEpochs.set(sessionId, res.hostEpochId)
          this.lastSeqBySession.set(sessionId, res.latestSeq)
          for (const listener of [...this.snapshotListeners]) {
            try {
              listener(payload)
            } catch (err) {
              console.error('[Patchbay][WebSocketTransport] snapshot listener error:', err)
            }
          }
          this.finishBufferedReplay(sessionId, res.hostEpochId)
        })
        .then(pending.resolve, pending.retry)
      return
    }

    const buffered = this.bufferedLiveBySession.get(sessionId) ?? []
    this.cursorEpochs.set(sessionId, res.hostEpochId)
    this.bufferedLiveBySession.delete(sessionId)
    this.replayingSessions.delete(sessionId)
    const prevSeq = this.lastSeqBySession.get(sessionId) ?? 0
    const remaining = this.drainEnvelopesInOrder(sessionId, [...res.events, ...buffered], prevSeq)
    const currentSeq = this.lastSeqBySession.get(sessionId) ?? 0
    if (res.latestSeq > currentSeq || remaining.length > 0) {
      const retained = this.mergeBufferedLive(remaining, buffered, currentSeq)
      this.bufferedLiveBySession.set(sessionId, retained)
      this.replayingSessions.add(sessionId)
      pending.retry()
      return
    }
    pending.resolve()
  }

  private finishBufferedReplay(sessionId: string, hostEpochId?: string): void {
    const buffered = this.bufferedLiveBySession.get(sessionId) ?? []
    this.bufferedLiveBySession.delete(sessionId)
    this.replayingSessions.delete(sessionId)
    const prevSeq = this.lastSeqBySession.get(sessionId) ?? 0
    const remaining = this.drainEnvelopesInOrder(sessionId, buffered, prevSeq)
    if (
      remaining.length > 0 &&
      !this.disposed &&
      !this.manualDisconnect &&
      this.ws &&
      this.lastSeqBySession.has(sessionId)
    ) {
      this.bufferedLiveBySession.set(sessionId, remaining)
      this.replayingSessions.add(sessionId)
      const epoch = hostEpochId ?? this.cursorEpochs.get(sessionId) ?? this.state.hostEpochId ?? ''
      void this.replaySession(sessionId, epoch, 0)
    }
  }

  private drainEnvelopesInOrder(
    sessionId: string,
    envelopes: EventEnvelope[],
    floorSeq: number
  ): EventEnvelope[] {
    if (envelopes.length === 0) return []
    const bySeq = new Map<number, EventEnvelope>()
    for (const env of envelopes) {
      if (!bySeq.has(env.seq)) bySeq.set(env.seq, env)
    }
    const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    let cursor = Math.max(floorSeq, this.lastSeqBySession.get(sessionId) ?? 0)
    let gapIndex = -1
    for (let i = 0; i < sorted.length; i++) {
      const env = sorted[i]!
      if (env.seq <= cursor) continue
      if (env.seq !== cursor + 1) {
        gapIndex = i
        break
      }
      cursor = env.seq
      this.lastSeqBySession.set(sessionId, cursor)
      this.dispatchSessionEnvelope(env)
    }
    return gapIndex >= 0 ? sorted.slice(gapIndex) : []
  }

  private dispatchSessionEnvelope(envelope: EventEnvelope): void {
    for (const listener of [...this.sessionListeners]) {
      try {
        listener(envelope)
      } catch (err) {
        console.error('[Patchbay][WebSocketTransport] session listener error:', err)
      }
    }
  }

  private async readSnapshot(
    sessionId: string,
    hostEpochId: string,
    latestSeq: number,
    reason: 'epoch-mismatch' | 'window-evicted' | 'seq-ahead'
  ): Promise<WsSnapshotSyncPayload> {
    const [workspaceRes, messagesRes, runtimeRes, diffsRes] = await Promise.allSettled([
      this.getWorkspace(),
      this.getSessionMessages(sessionId),
      this.getSessionRuntime(sessionId),
      this.listSessionDiffs(sessionId)
    ])

    if (workspaceRes.status !== 'fulfilled' || !workspaceRes.value || messagesRes.status !== 'fulfilled' ||
        !Array.isArray(messagesRes.value) || runtimeRes.status !== 'fulfilled' || !runtimeRes.value) {
      throw new Error('关键快照不完整')
    }
    return {
      sessionId,
      hostEpochId,
      latestSeq,
      reason,
      workspace: workspaceRes.value,
      messages: messagesRes.value,
      runtime: runtimeRes.value,
      diffs: diffsRes.status === 'fulfilled' ? diffsRes.value : null
    }
  }

  private async invokeRpc<T>(method: string, ...args: unknown[]): Promise<T> {
    if (this.disposed) {
      throw new WebSocketRpcError('WS_DISPOSED', 'WebSocketTransport 已销毁')
    }
    if (this.state.status === 'revoked') {
      throw new WebSocketRpcError('REVOKED', this.state.revokedReason ?? '设备已被吊销')
    }
    if (this.state.status !== 'connected') {
      await this.connect()
    }
    if (!this.ws || this.ws.readyState !== WS_OPEN || this.state.status !== 'connected') {
      throw new WebSocketRpcError('WS_DISCONNECTED', 'WebSocket 当前未连接')
    }

    const id = `rpc-${++this.requestCounter}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id)
        reject(new WebSocketRpcError('RPC_TIMEOUT', `远端 RPC 超时: ${method}`))
      }, this.rpcTimeoutMs)

      this.pendingRpcs.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      })

      try {
        this.sendFrame({ type: 'rpc.req', id, method, args })
      } catch (err) {
        this.pendingRpcs.delete(id)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(id)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    for (const [id, replay] of this.pendingReplays.entries()) {
      this.pendingReplays.delete(id)
      clearTimeout(replay.timer)
      replay.resolve()
    }
    // The next connection replays from the last applied cursor, not from
    // the last live frame received ahead of an unfinished replay/snapshot.
    for (const timer of this.resyncTimers.values()) {
      clearTimeout(timer)
    }
    this.resyncTimers.clear()
    this.replayingSessions.clear()
    this.bufferedLiveBySession.clear()
    this.replayTokenBySession.clear()
  }

  private settleReadyResolve(state: WsConnectionState): void {
    const resolve = this.resolveReady
    this.readyPromise = null
    this.resolveReady = null
    this.rejectReady = null
    resolve?.(state)
  }

  private settleReadyReject(error: Error): void {
    const reject = this.rejectReady
    this.readyPromise = null
    this.resolveReady = null
    this.rejectReady = null
    reject?.(error)
  }

  private updateState(patch: Partial<WsConnectionState>): void {
    this.state = { ...this.state, ...patch }
    const snapshot = this.getConnectionState()
    for (const listener of [...this.connectionListeners]) {
      try {
        listener(snapshot)
      } catch (err) {
        console.error('[Patchbay][WebSocketTransport] connection listener error:', err)
      }
    }
  }

  // ---------------- IPatchbayTransport Implementation ----------------

  probeEnvironment = (options?: Parameters<IPatchbayTransport['probeEnvironment']>[0]) =>
    options !== undefined
      ? this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['probeEnvironment']>>>(
          'probeEnvironment',
          options
        )
      : this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['probeEnvironment']>>>('probeEnvironment')
  runDoctorDiagnostics = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['runDoctorDiagnostics']>>>(
      'runDoctorDiagnostics'
    )
  exportDiagnosticsZip = (
    options?: Parameters<IPatchbayTransport['exportDiagnosticsZip']>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['exportDiagnosticsZip']>>>(
      'exportDiagnosticsZip',
      options
    )
  getAppUpdateStatus = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getAppUpdateStatus']>>>(
      'getAppUpdateStatus'
    )
  checkAppUpdates = (options?: Parameters<IPatchbayTransport['checkAppUpdates']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['checkAppUpdates']>>>(
      'checkAppUpdates',
      options
    )
  getAppUpdateDownloadState = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getAppUpdateDownloadState']>>>(
      'getAppUpdateDownloadState'
    )
  downloadAppUpdate = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['downloadAppUpdate']>>>(
      'downloadAppUpdate'
    )
  cancelAppUpdateDownload = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['cancelAppUpdateDownload']>>>(
      'cancelAppUpdateDownload'
    )
  installDownloadedAppUpdate = (
    options?: Parameters<IPatchbayTransport['installDownloadedAppUpdate']>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['installDownloadedAppUpdate']>>>(
      'installDownloadedAppUpdate',
      options
    )
  checkCliUpdates = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['checkCliUpdates']>>>(
      'checkCliUpdates'
    )
  listEngineModels = (
    engine: Parameters<IPatchbayTransport['listEngineModels']>[0],
    options?: Parameters<IPatchbayTransport['listEngineModels']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listEngineModels']>>>(
      'listEngineModels',
      engine,
      options
    )
  getComposerCatalog = (
    input: Parameters<NonNullable<IPatchbayTransport['getComposerCatalog']>>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<NonNullable<IPatchbayTransport['getComposerCatalog']>>>>(
      'getComposerCatalog',
      input
    )
  getSettings = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getSettings']>>>('getSettings')
  updateSettings = (patch: Parameters<IPatchbayTransport['updateSettings']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['updateSettings']>>>('updateSettings', patch)
  pickDirectory = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['pickDirectory']>>>('pickDirectory')
  pickExecutable = (title?: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['pickExecutable']>>>('pickExecutable', title)

  getWorkspace = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getWorkspace']>>>('getWorkspace')
  createProjectGroup = (input: Parameters<IPatchbayTransport['createProjectGroup']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createProjectGroup']>>>(
      'createProjectGroup',
      input
    )
  updateProjectGroup = (
    id: string,
    patch: Parameters<IPatchbayTransport['updateProjectGroup']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['updateProjectGroup']>>>(
      'updateProjectGroup',
      id,
      patch
    )
  deleteProjectGroup = (id: string) => this.invokeRpc<void>('deleteProjectGroup', id)
  reorderProjectGroups = (orderedIds: string[]) =>
    this.invokeRpc<void>('reorderProjectGroups', orderedIds)

  createProject = (input: Parameters<IPatchbayTransport['createProject']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createProject']>>>('createProject', input)
  updateProject = (id: string, patch: Parameters<IPatchbayTransport['updateProject']>[1]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['updateProject']>>>('updateProject', id, patch)
  relocateProject = (
    id: string,
    nextRootPath: string,
    options?: Parameters<IPatchbayTransport['relocateProject']>[2]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['relocateProject']>>>(
      'relocateProject',
      id,
      nextRootPath,
      options
    )
  deleteProject = (id: string) => this.invokeRpc<void>('deleteProject', id)
  reorderProjects = (items: Parameters<IPatchbayTransport['reorderProjects']>[0]) =>
    this.invokeRpc<void>('reorderProjects', items)

  listWorktrees = (
    projectId: string,
    options?: Parameters<IPatchbayTransport['listWorktrees']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listWorktrees']>>>(
      'listWorktrees',
      projectId,
      options
    )
  createWorktree = (
    projectId: string,
    input?: Parameters<IPatchbayTransport['createWorktree']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createWorktree']>>>(
      'createWorktree',
      projectId,
      input
    )
  removeWorktree = (
    projectId: string,
    input: Parameters<IPatchbayTransport['removeWorktree']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['removeWorktree']>>>(
      'removeWorktree',
      projectId,
      input
    )
  pruneWorktrees = (projectId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['pruneWorktrees']>>>(
      'pruneWorktrees',
      projectId
    )

  createSessionGroup = (input: Parameters<IPatchbayTransport['createSessionGroup']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createSessionGroup']>>>(
      'createSessionGroup',
      input
    )
  updateSessionGroup = (
    id: string,
    patch: Parameters<IPatchbayTransport['updateSessionGroup']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['updateSessionGroup']>>>(
      'updateSessionGroup',
      id,
      patch
    )
  deleteSessionGroup = (id: string) => this.invokeRpc<void>('deleteSessionGroup', id)
  reorderSessionGroups = (projectId: string, orderedIds: string[]) =>
    this.invokeRpc<void>('reorderSessionGroups', projectId, orderedIds)

  createSession = (input: Parameters<IPatchbayTransport['createSession']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createSession']>>>('createSession', input)
  switchEmptySessionEngine = (
    sessionId: string,
    targetEngine: Parameters<IPatchbayTransport['switchEmptySessionEngine']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['switchEmptySessionEngine']>>>(
      'switchEmptySessionEngine',
      sessionId,
      targetEngine
    )
  updateSession = (id: string, patch: Parameters<IPatchbayTransport['updateSession']>[1]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['updateSession']>>>('updateSession', id, patch)
  reorderSessions = (items: Parameters<IPatchbayTransport['reorderSessions']>[0]) =>
    this.invokeRpc<void>('reorderSessions', items)
  batchSessions = (action: Parameters<IPatchbayTransport['batchSessions']>[0]) =>
    this.invokeRpc<void>('batchSessions', action)
  deleteSession = (id: string) => {
    this.untrackSession(id)
    return this.invokeRpc<void>('deleteSession', id)
  }

  getSessionMessages = (sessionId: string) => {
    this.trackSession(sessionId)
    return this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getSessionMessages']>>>(
      'getSessionMessages',
      sessionId
    )
  }
  searchSessionMessages = (input: Parameters<IPatchbayTransport['searchSessionMessages']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['searchSessionMessages']>>>(
      'searchSessionMessages',
      input
    )
  getSearchIndexStatus = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getSearchIndexStatus']>>>(
      'getSearchIndexStatus'
    )
  rebuildSearchIndex = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['rebuildSearchIndex']>>>(
      'rebuildSearchIndex'
    )
  setMessageFeedback = (
    sessionId: string,
    messageId: string,
    feedback: Parameters<IPatchbayTransport['setMessageFeedback']>[2]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['setMessageFeedback']>>>(
      'setMessageFeedback',
      sessionId,
      messageId,
      feedback
    )
  getSessionRuntime = (sessionId: string) => {
    this.trackSession(sessionId)
    return this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getSessionRuntime']>>>(
      'getSessionRuntime',
      sessionId
    ).then((runtime) => {
      if (
        typeof runtime?.latestSeq === 'number' &&
        Number.isFinite(runtime.latestSeq) &&
        !this.replayingSessions.has(sessionId)
      ) {
        const cur = this.lastSeqBySession.get(sessionId) ?? 0
        if (runtime.latestSeq > cur && this.lastSeqBySession.has(sessionId)) {
          this.lastSeqBySession.set(sessionId, runtime.latestSeq)
        }
      }
      return runtime
    })
  }
  getSessionUsageSummary = (sessionId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getSessionUsageSummary']>>>(
      'getSessionUsageSummary',
      sessionId
    )
  listUsageRecords = (sessionId?: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listUsageRecords']>>>(
      'listUsageRecords',
      sessionId
    )
  sendPrompt = (input: Parameters<IPatchbayTransport['sendPrompt']>[0]) => {
    this.trackSession(input.sessionId)
    return this.invokeRpc<void>('sendPrompt', input)
  }
  steerSession = (input: Parameters<NonNullable<IPatchbayTransport['steerSession']>>[0]) => {
    this.trackSession(input.sessionId)
    return this.invokeRpc<Awaited<ReturnType<NonNullable<IPatchbayTransport['steerSession']>>>>(
      'steerSession',
      input
    )
  }
  setSessionMode = (sessionId: string, mode: Parameters<IPatchbayTransport['setSessionMode']>[1]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['setSessionMode']>>>(
      'setSessionMode',
      sessionId,
      mode
    )
  respondApproval = (input: Parameters<IPatchbayTransport['respondApproval']>[0]) => {
    this.trackSession(input.sessionId)
    return this.invokeRpc<void>('respondApproval', input)
  }
  respondUserInput = (input: Parameters<NonNullable<IPatchbayTransport['respondUserInput']>>[0]) => {
    this.trackSession(input.sessionId)
    return this.invokeRpc<void>('respondUserInput', input)
  }
  listSessionApprovalRules = (sessionId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listSessionApprovalRules']>>>(
      'listSessionApprovalRules',
      sessionId
    )
  addApprovalRule = (input: Parameters<IPatchbayTransport['addApprovalRule']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['addApprovalRule']>>>(
      'addApprovalRule',
      input
    )
  removeApprovalRule = (input: Parameters<IPatchbayTransport['removeApprovalRule']>[0]) =>
    this.invokeRpc<void>('removeApprovalRule', input)
  abortTurn = (sessionId: string) => this.invokeRpc<void>('abortTurn', sessionId)
  forceStopSession = (sessionId: string) => this.invokeRpc<void>('forceStopSession', sessionId)
  resetTurnWatchdog = (sessionId: string) => this.invokeRpc<void>('resetTurnWatchdog', sessionId)
  resumeSession = (sessionId: string) => {
    this.trackSession(sessionId)
    return this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['resumeSession']>>>(
      'resumeSession',
      sessionId
    )
  }
  triggerCompact = (sessionId: string, reason?: string) =>
    this.invokeRpc<void>('triggerCompact', sessionId, reason)
  stageImageAttachment = (input: Parameters<IPatchbayTransport['stageImageAttachment']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['stageImageAttachment']>>>(
      'stageImageAttachment',
      input
    )
  readSessionAttachment = (
    input: Parameters<NonNullable<IPatchbayTransport['readSessionAttachment']>>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<NonNullable<IPatchbayTransport['readSessionAttachment']>>>>(
      'readSessionAttachment',
      input
    )
  exportSessionMarkdown = (
    sessionId: string,
    options: Parameters<IPatchbayTransport['exportSessionMarkdown']>[1],
    saveToDisk?: boolean
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['exportSessionMarkdown']>>>(
      'exportSessionMarkdown',
      sessionId,
      options,
      saveToDisk
    )
  replaySessionEvents = (sessionId: string, afterSeq: number) => {
    this.trackSession(sessionId, afterSeq)
    return this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['replaySessionEvents']>>>(
      'replaySessionEvents',
      sessionId,
      afterSeq
    )
  }
  subscribeSessionEvents = (listener: (envelope: EventEnvelope) => void): (() => void) => {
    const wasEmpty = this.sessionListeners.size === 0
    this.sessionListeners.add(listener)
    if (wasEmpty && this.state.status === 'connected' && this.ws?.readyState === WS_OPEN) {
      this.trySendFrame({ type: 'sub.sessions', subscribe: true })
    }
    return () => {
      this.sessionListeners.delete(listener)
      if (
        this.sessionListeners.size === 0 &&
        this.state.status === 'connected' &&
        this.ws?.readyState === WS_OPEN
      ) {
        try {
          this.sendFrame({ type: 'sub.sessions', subscribe: false })
        } catch {
          // Ignore send failure on closing socket
        }
      }
    }
  }

  listDirectory = (projectId: string, relDir?: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listDirectory']>>>(
      'listDirectory',
      projectId,
      relDir,
      worktreePath
    )
  readProjectFile = (projectId: string, relPath: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['readProjectFile']>>>(
      'readProjectFile',
      projectId,
      relPath,
      worktreePath
    )
  writeProjectFile = async (input: WriteProjectFileInput): Promise<WriteProjectFileResult> => {
    if (this.state.policy?.allowRemoteQuickEdit !== true) {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message: '主机未开启「允许远端文件轻编辑」，仅本地主窗口或经授权远端允许直接写回文件'
      }
    }
    try {
      return await this.invokeRpc<WriteProjectFileResult>('writeProjectFile', input)
    } catch (err) {
      if (err instanceof WebSocketRpcError && err.code === 'REMOTE_POLICY_DENIED') {
        return {
          ok: false,
          code: 'PERMISSION_DENIED',
          message: '主机未开启「允许远端文件轻编辑」，请在主机「设置 → 远程访问」中启用后再试'
        }
      }
      return {
        ok: false,
        code: 'WRITE_FAILED',
        message: err instanceof Error ? err.message : '远端保存文件失败'
      }
    }
  }
  searchProjectFiles = (
    projectId: string,
    query: string,
    limit?: number,
    options?: { includeDirectories?: boolean; worktreePath?: string | null }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['searchProjectFiles']>>>(
      'searchProjectFiles',
      projectId,
      query,
      limit,
      options
    )
  resolveWorkspaceLink = (projectId: string, rawHref: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['resolveWorkspaceLink']>>>(
      'resolveWorkspaceLink',
      projectId,
      rawHref,
      worktreePath
    )

  createFileTransferTicket = (
    input: Parameters<NonNullable<IPatchbayTransport['createFileTransferTicket']>>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<NonNullable<IPatchbayTransport['createFileTransferTicket']>>>>(
      'createFileTransferTicket',
      input
    )

  resolveRemoteStreamUrl = (streamPath: string): string | null => {
    if (!streamPath || !streamPath.startsWith('/')) return null
    return `${this.state.baseUrl}${streamPath}`
  }

  listSessionDiffs = (sessionId: string) => {
    this.trackSession(sessionId)
    return this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listSessionDiffs']>>>(
      'listSessionDiffs',
      sessionId
    )
  }
  getFileDiff = (
    projectId: string,
    relPath: string,
    opts: Parameters<IPatchbayTransport['getFileDiff']>[2]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getFileDiff']>>>(
      'getFileDiff',
      projectId,
      relPath,
      opts
    )
  captureBaseline = (sessionId: string, relPath: string) =>
    this.invokeRpc<void>('captureBaseline', sessionId, relPath)
  acceptDiffHunk = (
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['acceptDiffHunk']>>>(
      'acceptDiffHunk',
      sessionId,
      relPath,
      hunkIndex,
      opts
    )
  revertDiffHunk = (
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['revertDiffHunk']>>>(
      'revertDiffHunk',
      sessionId,
      relPath,
      hunkIndex,
      opts
    )
  acceptAllDiff = (
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['acceptAllDiff']>>>(
      'acceptAllDiff',
      sessionId,
      relPath,
      opts
    )
  revertAllDiff = (
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['revertAllDiff']>>>(
      'revertAllDiff',
      sessionId,
      relPath,
      opts
    )
  undoDiffAction = (
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['undoDiffAction']>>>(
      'undoDiffAction',
      sessionId,
      relPath,
      opts
    )
  revertVcsDiffHunk = (
    projectId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string; worktreePath?: string | null }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['revertVcsDiffHunk']>>>(
      'revertVcsDiffHunk',
      projectId,
      relPath,
      hunkIndex,
      opts
    )
  revertAllVcsDiff = (
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string; worktreePath?: string | null }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['revertAllVcsDiff']>>>(
      'revertAllVcsDiff',
      projectId,
      relPath,
      opts
    )
  undoVcsDiffAction = (
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string; worktreePath?: string | null }
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['undoVcsDiffAction']>>>(
      'undoVcsDiffAction',
      projectId,
      relPath,
      opts
    )

  getVcsKind = (projectId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getVcsKind']>>>('getVcsKind', projectId)
  getVcsBranch = (projectId: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getVcsBranch']>>>(
      'getVcsBranch',
      projectId,
      worktreePath
    )
  getVcsStatus = (projectId: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getVcsStatus']>>>(
      'getVcsStatus',
      projectId,
      worktreePath
    )
  getVcsLog = (projectId: string, opts: Parameters<IPatchbayTransport['getVcsLog']>[1]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getVcsLog']>>>('getVcsLog', projectId, opts)
  getVcsCommitDiff = (projectId: string, rev: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getVcsCommitDiff']>>>(
      'getVcsCommitDiff',
      projectId,
      rev,
      worktreePath
    )
  getVcsBlame = (projectId: string, relPath: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getVcsBlame']>>>(
      'getVcsBlame',
      projectId,
      relPath,
      worktreePath
    )
  vcsRevertFiles = (
    projectId: string,
    relPaths: string[],
    sessionId?: string | null,
    worktreePath?: string | null
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['vcsRevertFiles']>>>(
      'vcsRevertFiles',
      projectId,
      relPaths,
      sessionId,
      worktreePath
    )
  vcsRestoreTrash = (
    projectId: string,
    relPath: string,
    trashPath: string,
    worktreePath?: string | null
  ) => this.invokeRpc<void>('vcsRestoreTrash', projectId, relPath, trashPath, worktreePath)
  vcsCommit = (
    projectId: string,
    relPaths: string[],
    message: string,
    worktreePath?: string | null
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['vcsCommit']>>>(
      'vcsCommit',
      projectId,
      relPaths,
      message,
      worktreePath
    )

  listTerminals = (projectId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listTerminals']>>>('listTerminals', projectId)
  createTerminal = (projectId: string, title?: string, worktreePath?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createTerminal']>>>(
      'createTerminal',
      projectId,
      title,
      worktreePath
    )
  writeTerminal = (terminalId: string, data: string) =>
    this.invokeRpc<void>('writeTerminal', terminalId, data)
  resizeTerminal = (terminalId: string, cols: number, rows: number) =>
    this.invokeRpc<void>('resizeTerminal', terminalId, cols, rows)
  closeTerminal = (terminalId: string) => this.invokeRpc<void>('closeTerminal', terminalId)
  subscribeTerminalEvents = (listener: (event: TerminalEvent) => void): (() => void) => {
    const wasEmpty = this.terminalListeners.size === 0
    this.terminalListeners.add(listener)
    if (
      wasEmpty &&
      this.state.status === 'connected' &&
      this.state.policy?.allowRemoteTerminal &&
      this.ws?.readyState === WS_OPEN
    ) {
      this.trySendFrame({ type: 'sub.terminal', subscribe: true })
    }
    return () => {
      this.terminalListeners.delete(listener)
      if (
        this.terminalListeners.size === 0 &&
        this.state.status === 'connected' &&
        this.ws?.readyState === WS_OPEN
      ) {
        try {
          this.sendFrame({ type: 'sub.terminal', subscribe: false })
        } catch {
          // Ignore send failure on closing socket
        }
      }
    }
  }

  getCacheStats = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getCacheStats']>>>('getCacheStats')
  runTtlCleanup = (options?: Parameters<IPatchbayTransport['runTtlCleanup']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['runTtlCleanup']>>>('runTtlCleanup', options)

  getBackupStatus = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getBackupStatus']>>>('getBackupStatus')
  listBackups = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listBackups']>>>('listBackups')
  createBackupNow = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createBackupNow']>>>('createBackupNow')
  exportBackupArchive = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['exportBackupArchive']>>>(
      'exportBackupArchive'
    )
  restoreBackupArchive = (source?: Parameters<IPatchbayTransport['restoreBackupArchive']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['restoreBackupArchive']>>>(
      'restoreBackupArchive',
      source
    )

  pickCliHistoryFile = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['pickCliHistoryFile']>>>(
      'pickCliHistoryFile'
    )
  scanCliHistory = (input?: Parameters<IPatchbayTransport['scanCliHistory']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['scanCliHistory']>>>(
      'scanCliHistory',
      input
    )
  importCliHistory = (input: Parameters<IPatchbayTransport['importCliHistory']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['importCliHistory']>>>(
      'importCliHistory',
      input
    )

  listSessionHandoffs = (sessionId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listSessionHandoffs']>>>(
      'listSessionHandoffs',
      sessionId
    )
  readSessionHandoff = (sessionId: string, fileName: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['readSessionHandoff']>>>(
      'readSessionHandoff',
      sessionId,
      fileName
    )

  prepareEngineSwitchHandoff = (
    sessionId: string,
    targetEngine: Parameters<IPatchbayTransport['prepareEngineSwitchHandoff']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['prepareEngineSwitchHandoff']>>>(
      'prepareEngineSwitchHandoff',
      sessionId,
      targetEngine
    )
  switchSessionEngine = (input: Parameters<IPatchbayTransport['switchSessionEngine']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['switchSessionEngine']>>>(
      'switchSessionEngine',
      input
    )
  forkSessionFromMessage = (input: Parameters<IPatchbayTransport['forkSessionFromMessage']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['forkSessionFromMessage']>>>(
      'forkSessionFromMessage',
      input
    )
  getSessionLineage = (sessionId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getSessionLineage']>>>(
      'getSessionLineage',
      sessionId
    )
  getSessionSubagents = (sessionId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getSessionSubagents']>>>(
      'getSessionSubagents',
      sessionId
    )
  getOrchestrationTree = (sessionId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getOrchestrationTree']>>>(
      'getOrchestrationTree',
      sessionId
    )
  listActiveOrchestrationTrees = (
    options?: Parameters<IPatchbayTransport['listActiveOrchestrationTrees']>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listActiveOrchestrationTrees']>>>(
      'listActiveOrchestrationTrees',
      ...(options !== undefined ? [options] : [])
    )
  abortOrchestrationSubtree = (rootSessionId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['abortOrchestrationSubtree']>>>(
      'abortOrchestrationSubtree',
      rootSessionId
    )
  listRunbooks = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listRunbooks']>>>('listRunbooks')
  saveRunbook = (input: Parameters<IPatchbayTransport['saveRunbook']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['saveRunbook']>>>('saveRunbook', input)
  deleteRunbook = (id: string) => this.invokeRpc<void>('deleteRunbook', id)
  listRunbookRuns = (projectId?: string | null) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listRunbookRuns']>>>(
      'listRunbookRuns',
      ...(projectId !== undefined ? [projectId] : [])
    )
  getRunbookRun = (runId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getRunbookRun']>>>(
      'getRunbookRun',
      runId
    )
  startRunbookRun = (input: Parameters<IPatchbayTransport['startRunbookRun']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['startRunbookRun']>>>(
      'startRunbookRun',
      input
    )
  cancelRunbookRun = (runId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['cancelRunbookRun']>>>(
      'cancelRunbookRun',
      runId
    )

  listGlobalPlugins = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listGlobalPlugins']>>>('listGlobalPlugins')
  createGlobalPlugin = (input: Parameters<IPatchbayTransport['createGlobalPlugin']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createGlobalPlugin']>>>(
      'createGlobalPlugin',
      input
    )
  updateGlobalPlugin = (
    id: string,
    patch: Parameters<IPatchbayTransport['updateGlobalPlugin']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['updateGlobalPlugin']>>>(
      'updateGlobalPlugin',
      id,
      patch
    )
  deleteGlobalPlugin = (id: string) => this.invokeRpc<void>('deleteGlobalPlugin', id)
  reorderGlobalPlugins = (orderedIds: string[]) =>
    this.invokeRpc<void>('reorderGlobalPlugins', orderedIds)
  getPluginRuntimeStates = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getPluginRuntimeStates']>>>(
      'getPluginRuntimeStates'
    )
  setPluginRuntimeStatus = (
    id: string,
    status: Parameters<IPatchbayTransport['setPluginRuntimeStatus']>[1]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['setPluginRuntimeStatus']>>>(
      'setPluginRuntimeStatus',
      id,
      status
    )
  pickPluginHtmlFile = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['pickPluginHtmlFile']>>>(
      'pickPluginHtmlFile'
    )

  getUsageReport = (query?: Parameters<IPatchbayTransport['getUsageReport']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getUsageReport']>>>('getUsageReport', query)
  scanLocalGlobalUsage = (
    query?: Parameters<NonNullable<IPatchbayTransport['scanLocalGlobalUsage']>>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<NonNullable<IPatchbayTransport['scanLocalGlobalUsage']>>>>(
      'scanLocalGlobalUsage',
      query
    )
  getEngineQuotas = (options?: Parameters<IPatchbayTransport['getEngineQuotas']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getEngineQuotas']>>>(
      'getEngineQuotas',
      options
    )
  getEngineAuthStatus = (options?: Parameters<IPatchbayTransport['getEngineAuthStatus']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getEngineAuthStatus']>>>(
      'getEngineAuthStatus',
      options
    )
  startEngineLogin = (input: Parameters<IPatchbayTransport['startEngineLogin']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['startEngineLogin']>>>(
      'startEngineLogin',
      input
    )
  getEngineLoginAttempt = (attemptId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getEngineLoginAttempt']>>>(
      'getEngineLoginAttempt',
      attemptId
    )
  submitEngineLoginCode = (attemptId: string, code: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['submitEngineLoginCode']>>>(
      'submitEngineLoginCode',
      attemptId,
      code
    )
  cancelEngineLogin = (attemptId: string) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['cancelEngineLogin']>>>(
      'cancelEngineLogin',
      attemptId
    )
  logoutEngine = (engine: Parameters<IPatchbayTransport['logoutEngine']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['logoutEngine']>>>(
      'logoutEngine',
      engine
    )
  reloadEngineRuntime = (input?: Parameters<IPatchbayTransport['reloadEngineRuntime']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['reloadEngineRuntime']>>>(
      'reloadEngineRuntime',
      input
    )
  exportUsageReport = (
    query: Parameters<IPatchbayTransport['exportUsageReport']>[0],
    format: Parameters<IPatchbayTransport['exportUsageReport']>[1],
    saveToDisk?: boolean
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['exportUsageReport']>>>(
      'exportUsageReport',
      query,
      format,
      saveToDisk
    )

  listExternalIdePresets = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listExternalIdePresets']>>>(
      'listExternalIdePresets'
    )
  openInExternalIde = (input: Parameters<IPatchbayTransport['openInExternalIde']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['openInExternalIde']>>>(
      'openInExternalIde',
      input
    )
  testExternalIde = (config?: Parameters<IPatchbayTransport['testExternalIde']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['testExternalIde']>>>(
      'testExternalIde',
      config
    )

  getGatewayStatus = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['getGatewayStatus']>>>('getGatewayStatus')
  startGateway = (options?: Parameters<IPatchbayTransport['startGateway']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['startGateway']>>>('startGateway', options)
  stopGateway = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['stopGateway']>>>('stopGateway')
  createPairingCode = (options?: Parameters<IPatchbayTransport['createPairingCode']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['createPairingCode']>>>('createPairingCode', options)
  listPairedDevices = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listPairedDevices']>>>('listPairedDevices')
  revokePairedDevice = (deviceId: string) => this.invokeRpc<void>('revokePairedDevice', deviceId)
  probeTunnels = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['probeTunnels']>>>('probeTunnels')
  configureTailscaleServe = (
    options?: Parameters<IPatchbayTransport['configureTailscaleServe']>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['configureTailscaleServe']>>>(
      'configureTailscaleServe',
      options
    )
  removeTailscaleServe = (options?: Parameters<IPatchbayTransport['removeTailscaleServe']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['removeTailscaleServe']>>>(
      'removeTailscaleServe',
      options
    )
  listLanInterfaces = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listLanInterfaces']>>>('listLanInterfaces')
  rotateLanTlsCert = () =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['rotateLanTlsCert']>>>('rotateLanTlsCert')
  listRemoteAuditLogs = (limit?: number) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['listRemoteAuditLogs']>>>(
      'listRemoteAuditLogs',
      limit
    )
  diagnoseRemoteConnectivity = (
    input: Parameters<IPatchbayTransport['diagnoseRemoteConnectivity']>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['diagnoseRemoteConnectivity']>>>(
      'diagnoseRemoteConnectivity',
      input
    )

  openDetachedWindow = (input: Parameters<IPatchbayTransport['openDetachedWindow']>[0]) =>
    this.invokeRpc<Awaited<ReturnType<IPatchbayTransport['openDetachedWindow']>>>(
      'openDetachedWindow',
      input
    )
  focusPrimaryWindow = () => this.invokeRpc<void>('focusPrimaryWindow')
  dispatchDiffReviewAction = (
    input: Parameters<NonNullable<IPatchbayTransport['dispatchDiffReviewAction']>>[0]
  ) =>
    this.invokeRpc<Awaited<ReturnType<NonNullable<IPatchbayTransport['dispatchDiffReviewAction']>>>>(
      'dispatchDiffReviewAction',
      input
    )

  subscribeDesktopEvents = (listener: (event: DesktopHostEvent) => void) => {
    this.desktopEventListeners.add(listener)
    return () => {
      this.desktopEventListeners.delete(listener)
    }
  }
}
