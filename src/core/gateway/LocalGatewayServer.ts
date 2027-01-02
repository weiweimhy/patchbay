import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import WebSocket, { WebSocketServer } from 'ws'
import { isEngineId, type UnifiedMode } from '@shared/events'
import type {
  GatewayAuthErrorCode, GatewayClientFrame, GatewayServerFrame, PairedDeviceInfo,
  RemoteAuditEntry, RemoteDeviceSecurityEvent, RemoteGatewayStatus, TranscribeAudioInput
} from '@shared/gateway'
import type { FileTransferTicketRequest, FileTransferTicketResult, ListOrchestrationTreesOptions, Project, Session, SwitchSessionEngineInput, VcsFileDiff } from '@shared/types'
import { validateGatewayPublicBaseUrl } from '@shared/gatewayUrl'
import { DEFAULT_REMOTE_GATEWAY, type SettingsStore } from '../config/SettingsStore'
import {
  isLexicallySensitiveRemoteRelPath,
  isSensitiveProjectPathForRemoteVcsAsync,
  resolveProjectFile,
  resolveSafeProjectPath
} from '../files/FileTreeService'
import { getRenamedCommitDiffOldPath } from '../vcs/GitProvider'
import { isSafeInlineStreamMimeType } from '../files/RichFilePreviewService'
import {
  getSessionMessagesAsync,
  getWorkspaceAsync,
  listSessionDiffsAsync,
  searchSessionMessagesAsync
} from '../services/coreAsyncDispatch'
import type { PatchbayCore } from '../services/PatchbayCore'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'
import type { DevicePairingService } from './DevicePairingService'
import {
  HostVoiceTranscriptionError,
  HostVoiceTranscriptionService
} from './HostVoiceTranscriptionService'
import {
  isAllowedLanBindHost,
  isPrivateIpv4,
  listPrivateLanInterfaces,
  type LanTlsCertService
} from './LanTlsCertService'
import type { RemotePolicyGuard } from './RemotePolicyGuard'

interface RemoteTransferTarget {
  absPath: string
  relPath: string
  fileName: string
  mimeType: string
  size: number
  mtimeMs: number
}

interface FileTransferTicketRecord extends RemoteTransferTarget {
  ticket: string
  deviceId: string
  purpose: 'download' | 'stream'
  expiresAt: number
  usesRemaining: number
}

const FILE_TICKET_TTL_MS = 120_000
const MAX_FILE_TICKETS_PER_DEVICE = 32
const MAX_FILE_TICKETS_TOTAL = 256
const FILE_STREAM_ROUTE_PREFIX = '/api/files/stream/'
const FILE_TICKET_RE = /^[a-f0-9]{64}$/

function buildSafeContentDisposition(fileName: string): string {
  const cleaned = fileName.replace(/[\x00-\x1f\x7f"\\]/g, '_').trim() || 'download'
  const asciiFallback = cleaned.replace(/[^\x20-\x7e]/g, '_') || 'download'
  const encodedUtf8 = encodeURIComponent(cleaned).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number
): { ok: true; start: number; end: number } | { ok: false } {
  const trimmed = rangeHeader.trim()
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed)
  if (!match) return { ok: false }
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return { ok: false }
  if (totalSize <= 0) return { ok: false }
  if (!rawStart) {
    const suffixLen = Number.parseInt(rawEnd!, 10)
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { ok: false }
    const start = Math.max(0, totalSize - suffixLen)
    return { ok: true, start, end: totalSize - 1 }
  }
  const start = Number.parseInt(rawStart, 10)
  const end = rawEnd ? Number.parseInt(rawEnd, 10) : totalSize - 1
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return { ok: false }
  }
  return { ok: true, start, end: Math.min(end, totalSize - 1) }
}

interface RemoteFileHandlers {
  listDirectory: (projectId: string, relDir?: string, worktreePath?: string | null) => Promise<unknown>
  readProjectFile: (projectId: string, relPath: string, worktreePath?: string | null) => Promise<unknown>
  searchProjectFiles: (
    projectId: string,
    query: string,
    limit?: number,
    options?: { includeDirectories?: boolean; worktreePath?: string | null }
  ) => Promise<unknown>
  resolveWorkspaceLink: (projectId: string, rawHref: string, worktreePath?: string | null) => Promise<unknown>
  resolveTransferTarget?: (
    projectId: string,
    relPath: string,
    worktreePath?: string | null
  ) => Promise<RemoteTransferTarget>
  resolveProjectWorkRoot?: (project: Project, worktreePath?: string | null) => Promise<string>
  resolveSessionWorkRoot?: (session: Session, project: Project) => Promise<string>
}

interface GatewayOptions {
  core: PatchbayCore
  pairing: DevicePairingService
  policyGuard: RemotePolicyGuard
  settings: SettingsStore
  lanTlsCert?: LanTlsCertService
  voiceTranscriptionService?: HostVoiceTranscriptionService
  hostEpochId: string
  version?: string
  staticDir?: string | null
  authTimeoutMs?: number
  diagnostics?: DiagnosticLogger
  remoteFiles?: RemoteFileHandlers
  isRestoringBackup?: () => boolean
  onStatusChanged?: (status: RemoteGatewayStatus) => void
  onDeviceSecurityEvent?: (event: RemoteDeviceSecurityEvent) => void
}
interface Connection {
  ws: WebSocket
  remoteAddr: string | null
  isLanTls?: boolean
  supportsPolicyUpdates?: boolean
  device?: PairedDeviceInfo
  timer?: NodeJS.Timeout
  authenticating?: boolean
  authRejected?: boolean
  inFlightRpc?: number
  unsubSessions?: () => void
  unsubTerminal?: () => void
}
const MAX_IN_FLIGHT_RPC_PER_CONN = 16
const LOOPBACK = '127.0.0.1'
const SAFE_REMOTE_SEND_PROMPT_ERRORS = new Set([
  '当前会话正在切换引擎，请等待切换完成后再发送。',
  '当前会话正在强杀进程，请稍候重试。',
  '当前会话正在恢复，请等待恢复完成。',
  '当前会话正在执行上下文压缩，请等待压缩完成后再发送下一轮指令。',
  '当前会话已有进行中的回合，请先等待完成或点击停止。',
  '不能同时指定编辑重发节点与原位重试消息。',
  '未找到要编辑重发的历史消息，请刷新会话后重试。',
  '仅支持从用户消息节点编辑重发。'
])
const SAFE_REMOTE_DIFF_ERRORS = new Set([
  '目标 Hunk 已改变，请先刷新 Diff 视图。',
  '磁盘或基线已改变，请先刷新 Diff 视图。',
  '磁盘文件已发生外部变更，请先刷新 Diff 视图后再执行逐块操作。',
  '目标路径不是普通文件，已禁止 Diff 变更操作。',
  '目标路径不是普通文件，已禁止逐块 Diff 操作。'
])
const SAFE_REMOTE_HUNK_INDEX_RE = /^hunkIndex 越界：\d+（当前共 \d+ 块）$/

export function resolveSafeRemoteRpcErrorMessage(method: string, err: unknown): string {
  if (err instanceof HostVoiceTranscriptionError) return err.safeRemoteMessage
  if (!(err instanceof Error)) return '主机执行此操作失败'
  if (method === 'respondApproval' && /^(该审批已由|只读模式锁)/.test(err.message)) {
    return err.message
  }
  if (method === 'sendPrompt' && SAFE_REMOTE_SEND_PROMPT_ERRORS.has(err.message)) {
    return err.message
  }
  if (
    (method === 'acceptDiffHunk' || method === 'acceptAllDiff') &&
    (SAFE_REMOTE_DIFF_ERRORS.has(err.message) || SAFE_REMOTE_HUNK_INDEX_RE.test(err.message))
  ) {
    return err.message
  }
  return '主机执行此操作失败'
}
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2'
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function send(ws: WebSocket, frame: GatewayServerFrame): void {
  if (ws.readyState !== WebSocket.OPEN) return
  if (ws.bufferedAmount > 16 * 1024 * 1024) { ws.terminate(); return }
  ws.send(JSON.stringify(frame))
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isUnifiedMode(value: unknown): value is UnifiedMode {
  return (
    value === 'read-only' ||
    value === 'approve-edits' ||
    value === 'auto' ||
    value === 'turbo'
  )
}

function parseSwitchSessionEngineInput(raw: Record<string, unknown>): SwitchSessionEngineInput {
  if (raw.targetEngine !== undefined && !isEngineId(raw.targetEngine)) {
    throw new Error('Invalid switchSessionEngine targetEngine')
  }
  const parsed: SwitchSessionEngineInput = {
    sourceSessionId: typeof raw.sourceSessionId === 'string' ? raw.sourceSessionId : '',
    targetEngine: isEngineId(raw.targetEngine) ? raw.targetEngine : 'agy',
    handoffMarkdown: typeof raw.handoffMarkdown === 'string' ? raw.handoffMarkdown : ''
  }
  if (typeof raw.title === 'string') parsed.title = raw.title
  if (typeof raw.model === 'string' || raw.model === null) parsed.model = raw.model
  if (isUnifiedMode(raw.mode)) parsed.mode = raw.mode
  if (typeof raw.initialPrompt === 'string') parsed.initialPrompt = raw.initialPrompt
  if (typeof raw.autoSend === 'boolean') parsed.autoSend = raw.autoSend
  return parsed
}

export class LocalGatewayServer {
  private server: http.Server | null = null
  private wsServer: WebSocketServer | null = null
  private lanServer: https.Server | null = null
  private lanWsServer: WebSocketServer | null = null
  private lanBindHost: string | null = null
  private lanUrls: string[] = []
  private lanPinSha256: string | null = null
  private lanCertExpiresAt: number | null = null
  private lanCertSanMismatch = false
  private lanLastError: string | null = null
  private lanOpQueue: Promise<unknown> = Promise.resolve()
  private lanOpSeq = 0
  private starting: Promise<RemoteGatewayStatus> | null = null
  private stopping: Promise<void> | null = null
  private removeRevocationListener?: () => void
  private removeProjectRelocatedListener?: () => void
  private readonly connections = new Map<WebSocket, Connection>()
  private readonly devices = new Map<string, Set<Connection>>()
  private readonly fileTickets = new Map<string, FileTransferTicketRecord>()
  private readonly activeFileStreamsByDevice = new Map<string, Set<fs.ReadStream>>()
  private readonly voiceTranscriptionService: HostVoiceTranscriptionService
  private startedAt: number | null = null
  private lastError: string | null = null

  constructor(private readonly options: GatewayOptions) {
    this.voiceTranscriptionService =
      options.voiceTranscriptionService ?? new HostVoiceTranscriptionService()
  }

  private get config() { return this.options.settings.get().remoteGateway ?? DEFAULT_REMOTE_GATEWAY }

  private get port(): number | null {
    const address = this.server?.address()
    return address && typeof address === 'object' ? address.port : null
  }

  private get lanPort(): number | null {
    const address = this.lanServer?.address()
    return address && typeof address === 'object' ? address.port : null
  }

  getStatus(): RemoteGatewayStatus {
    const { publicBaseUrl, maxActiveConnections } = this.config
    const port = this.port
    const lanPort = this.lanPort
    const certInfo = lanPort === null ? (this.options.lanTlsCert?.getCertInfo() ?? null) : null
    return {
      running: port !== null,
      host: LOOPBACK,
      port,
      baseUrl: port ? 'http://127.0.0.1:' + port : null,
      publicBaseUrl,
      maxActiveConnections,
      activeConnections: this.connections.size,
      hostEpochId: this.options.hostEpochId,
      protocolVersion: 1,
      pairedDeviceCount: this.options.pairing.countActiveDevices(),
      startedAt: this.startedAt,
      lastError: this.lastError,
      lanTls: {
        running: lanPort !== null,
        port: lanPort,
        bindHost: lanPort !== null ? this.lanBindHost : null,
        urls: lanPort !== null ? [...this.lanUrls] : [],
        tlsPinSha256: lanPort !== null ? this.lanPinSha256 : (certInfo?.tlsPinSha256 ?? null),
        certExpiresAt: lanPort !== null ? this.lanCertExpiresAt : (certInfo?.expiresAt ?? null),
        certSanMismatch: lanPort !== null ? this.lanCertSanMismatch : false,
        keyProtection: this.options.lanTlsCert?.keyProtection ?? 'file-only',
        lastError: this.lanLastError
      }
    }
  }

  activeConnectionCounts(): Map<string, number> {
    return new Map(Array.from(this.devices, ([id, conns]) => [id, conns.size]))
  }

  /**
   * Pushes updated effective remote policies to all currently authenticated remote connections
   * and immediately tears down unauthorized terminal subscriptions.
   */
  broadcastPolicyUpdated(): void {
    const cfg = this.config
    for (const conn of this.connections.values()) {
      if (!conn.device) continue
      const policy = this.options.policyGuard.effectivePolicy(cfg, conn.device.deviceKind)
      if (!policy.allowRemoteTerminal && conn.unsubTerminal) {
        conn.unsubTerminal()
        conn.unsubTerminal = undefined
      }
      if (conn.supportsPolicyUpdates) {
        send(conn.ws, { type: 'policy.updated', policy })
      }
    }
  }

  private runLanExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lanOpQueue.then(fn, fn)
    this.lanOpQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  async start(
    override: { host?: string; port?: number; lanPort?: number; lanBindHost?: string; onlyIfRunning?: boolean } = {}
  ): Promise<RemoteGatewayStatus> {
    const cfg = this.config
    if (cfg.host !== LOOPBACK || (override.host !== undefined && override.host !== LOOPBACK)) {
      throw new Error('Gateway must bind strictly to 127.0.0.1, refused: ' + (override.host ?? cfg.host))
    }
    if (this.stopping) await this.stopping
    if (this.starting) return this.starting
    if (override.onlyIfRunning && !this.server?.listening) {
      return this.getStatus()
    }
    if (this.server?.listening) {
      await this.syncLanTlsWithConfig(override)
      return this.getStatus()
    }
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        this.options.diagnostics?.debugThrottled(
          'gateway.http.error',
          formatDiagnosticError(err),
          'gateway.http.error'
        )
        if (!res.headersSent) json(res, 500, { error: 'Gateway request failed' })
        else res.destroy()
      })
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 })
    this.server = server
    this.wsServer = wss
    this.removeRevocationListener = this.options.pairing.onDeviceRevoked((id, reason) => this.disconnectDevice(id, reason))
    this.removeProjectRelocatedListener =
      typeof this.options.core.subscribeProjectRelocated === 'function'
        ? this.options.core.subscribeProjectRelocated((event) => {
            for (const conn of this.connections.values()) {
              if (!conn.device) continue
              send(conn.ws, {
                type: 'event.project_relocated',
                projectId: event.projectId,
                previousRootPath: event.previousRootPath,
                nextRootPath: event.nextRootPath
              })
            }
          })
        : undefined
    server.on('upgrade', (req, socket, head) => {
      let status = 0
      try {
        status = this.requestError(req) || (req.url?.split('?')[0] !== '/ws' ? 404 : 0)
      } catch (err) {
        this.options.diagnostics?.debugThrottled(
          'gateway.upgrade.error',
          formatDiagnosticError(err),
          'gateway.upgrade.error'
        )
        status = 400
      }
      if (status || this.server !== server) {
        const code = status || 503
        socket.end('HTTP/1.1 ' + code + ' ' + http.STATUS_CODES[code] + '\r\nConnection: close\r\n\r\n')
        return
      }
      wss.handleUpgrade(req, socket, head, ws => this.connected(ws, req.socket.remoteAddress ?? null))
    })
    this.starting = new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(override.port ?? cfg.port, LOOPBACK, () => {
        server.removeListener('error', reject)
        if (this.server !== server) { server.close(); reject(new Error('网关启动已取消')); return }
        this.startedAt = Date.now()
        this.lastError = null
        resolve()
      })
    }).then(async () => {
      await this.syncLanTlsWithConfig(override)
      const nextStatus = this.getStatus()
      this.notifyStatusChanged(nextStatus)
      return nextStatus
    })
    try {
      return await this.starting
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : '网关启动失败'
      if (this.server === server) this.forceStopSync()
      throw err
    } finally {
      this.starting = null
    }
  }

  syncLanTlsWithConfig(override: { lanPort?: number; lanBindHost?: string } = {}): Promise<void> {
    return this.runLanExclusive(async () => {
      const seq = ++this.lanOpSeq
      if (!this.server?.listening) {
        this.stopLanTlsSync()
        return
      }
      const lanCfg = this.config.lanTls
      const enabled = lanCfg?.enabled === true
      if (!enabled) {
        const wasRunning = this.lanServer !== null
        if (wasRunning) this.options.pairing.clearPendingPairingTicket()
        await this.stopLanTls()
        if (this.lanOpSeq !== seq) return
        this.lanLastError = null
        if (wasRunning) this.notifyStatusChanged(this.getStatus())
        return
      }
      const desiredHost = (override.lanBindHost ?? lanCfg?.bindHost ?? '').trim()
      const desiredPort = override.lanPort ?? lanCfg?.port ?? 39282
      if (
        this.lanServer?.listening &&
        this.lanBindHost === desiredHost &&
        (desiredPort !== 0 ? this.lanPort === desiredPort : override.lanPort === undefined)
      ) {
        return
      }
      if (this.lanServer !== null) {
        this.options.pairing.clearPendingPairingTicket()
      }
      await this.stopLanTls()
      if (!this.server?.listening || this.lanOpSeq !== seq) return
      await this.startLanTls(desiredHost, desiredPort, seq)
      if (this.lanOpSeq === seq) {
        this.notifyStatusChanged(this.getStatus())
      }
    })
  }

  rotateLanTlsCert(): Promise<RemoteGatewayStatus> {
    return this.runLanExclusive(async () => {
      if (!this.options.lanTlsCert) {
        throw new Error('LAN TLS 证书服务未初始化')
      }
      const seq = ++this.lanOpSeq
      const interfaces = listPrivateLanInterfaces()
      const cfgHost = (this.config.lanTls?.bindHost ?? '').trim()
      const activeHost = (this.lanBindHost ?? cfgHost).trim()
      const sanIps =
        activeHost && isPrivateIpv4(activeHost)
          ? [activeHost]
          : interfaces.map((iface) => iface.address)
      this.options.lanTlsCert.rotate(sanIps)
      this.options.pairing.clearPendingPairingTicket()
      if (this.server?.listening && (this.lanServer?.listening || this.config.lanTls?.enabled === true)) {
        const currentPort = this.lanPort ?? this.config.lanTls?.port ?? 39282
        await this.stopLanTls()
        if (this.server?.listening && this.lanOpSeq === seq) {
          await this.startLanTls(activeHost, currentPort, seq)
        }
      }
      const nextStatus = this.getStatus()
      if (this.lanOpSeq === seq) {
        this.notifyStatusChanged(nextStatus)
      }
      return nextStatus
    })
  }

  private async startLanTls(bindHost: string, lanPort: number, seq: number): Promise<void> {
    if (!this.server?.listening || this.lanOpSeq !== seq) return
    if (!this.options.lanTlsCert) {
      this.lanLastError = 'LAN TLS 证书服务未初始化'
      return
    }
    if (!bindHost) {
      this.lanLastError = '未选择局域网绑定网卡地址，请在设置中选择一个私网 IPv4 网卡'
      return
    }
    if (!isAllowedLanBindHost(bindHost)) {
      this.lanLastError = `局域网绑定地址无效或非本机私网 IPv4（禁止 0.0.0.0）：${bindHost}`
      return
    }
    if (this.port !== null && lanPort === this.port) {
      this.lanLastError = `局域网 TLS 端口（${lanPort}）不可与主回环网关端口（${this.port}）相同`
      return
    }
    const sanIps = [bindHost]
    let bundle
    try {
      bundle = this.options.lanTlsCert.ensureCert(sanIps)
    } catch (err) {
      this.lanLastError = err instanceof Error ? err.message : 'LAN TLS 证书初始化失败'
      return
    }
    if (!this.server?.listening || this.lanOpSeq !== seq) return
    const lanServer = https.createServer(
      { key: bundle.keyPem, cert: bundle.certPem, minVersion: 'TLSv1.2', handshakeTimeout: 10_000 },
      (req, res) => {
        void this.handleHttp(req, res, true).catch((err) => {
          this.options.diagnostics?.debugThrottled(
            'gateway.lan-https.error',
            formatDiagnosticError(err),
            'gateway.lan-https.error'
          )
          if (!res.headersSent) json(res, 500, { error: 'Gateway request failed' })
          else res.destroy()
        })
      }
    )
    lanServer.headersTimeout = 10_000
    lanServer.requestTimeout = 30_000
    lanServer.keepAliveTimeout = 5_000
    const lanWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 })
    this.lanServer = lanServer
    this.lanWsServer = lanWss
    this.lanBindHost = bindHost
    this.lanPinSha256 = bundle.tlsPinSha256
    this.lanCertExpiresAt = bundle.expiresAt

    lanServer.on('upgrade', (req, socket, head) => {
      let status = 0
      try {
        status = this.requestError(req, true) || (req.url?.split('?')[0] !== '/ws' ? 404 : 0)
      } catch (err) {
        this.options.diagnostics?.debugThrottled(
          'gateway.lan-upgrade.error',
          formatDiagnosticError(err),
          'gateway.lan-upgrade.error'
        )
        status = 400
      }
      if (status || this.lanServer !== lanServer) {
        const code = status || 503
        socket.end('HTTP/1.1 ' + code + ' ' + http.STATUS_CODES[code] + '\r\nConnection: close\r\n\r\n')
        return
      }
      lanWss.handleUpgrade(req, socket, head, (ws) =>
        this.connected(ws, req.socket.remoteAddress ?? null, true)
      )
    })

    try {
      await new Promise<void>((resolve, reject) => {
        lanServer.once('error', reject)
        lanServer.listen(lanPort, bindHost, () => {
          lanServer.removeListener('error', reject)
          const addr = lanServer.address()
          const actualPort = addr && typeof addr === 'object' ? addr.port : null
          if (!this.server?.listening || this.lanServer !== lanServer || this.lanOpSeq !== seq || actualPort === null) {
            lanWss.close()
            lanServer.close()
            reject(new Error('LAN TLS 监听启动已取消'))
            return
          }
          const hosts = [bindHost]
          const certSanSet = new Set(bundle.sanIps)
          this.lanUrls = hosts.map((host) => `https://${host}:${actualPort}`)
          this.lanCertSanMismatch = hosts.some((host) => !certSanSet.has(host))
          this.lanLastError = null
          resolve()
        })
      })
    } catch (err) {
      if (this.lanServer === lanServer && this.lanOpSeq === seq && this.server?.listening) {
        this.lanLastError = err instanceof Error ? err.message : 'LAN TLS 监听启动失败'
        this.stopLanTlsSync()
      } else {
        if (this.lanServer === lanServer) {
          this.stopLanTlsSync()
        } else {
          lanWss.close()
          if (lanServer.listening) lanServer.close()
        }
      }
    }
  }

  private async stopLanTls(): Promise<void> {
    const lanServer = this.lanServer
    const closed = lanServer?.listening
      ? new Promise<void>((done) => lanServer.once('close', done))
      : undefined
    this.stopLanTlsSync()
    if (closed) await closed
  }

  private stopLanTlsSync(): void {
    for (const conn of [...this.connections.values()]) {
      if (conn.isLanTls) {
        this.release(conn)
        conn.ws.terminate()
      }
    }
    for (const ws of this.lanWsServer?.clients ?? []) ws.terminate()
    this.lanWsServer?.close()
    this.lanWsServer = null
    const lanServer = this.lanServer
    this.lanServer = null
    this.lanBindHost = null
    this.lanUrls = []
    this.lanPinSha256 = null
    this.lanCertExpiresAt = null
    this.lanCertSanMismatch = false
    if (lanServer?.listening) lanServer.close()
    lanServer?.closeAllConnections()
  }

  private requestError(req: http.IncomingMessage, isLanTls = false): number {
    const raw = req.url ?? ''
    if (!raw.startsWith('/') || raw.startsWith('//')) return 400
    const origin = req.headers.origin
    if (origin !== undefined) {
      // LAN TLS does not serve a browser PWA; reject all browser Origin headers outright.
      if (isLanTls) return 403
      const { publicBaseUrl, extraAllowedOrigins } = this.config
      const allowedOrigins = new Set<string>(['http://127.0.0.1:' + this.port])
      if (publicBaseUrl) {
        try {
          allowedOrigins.add(new URL(publicBaseUrl).origin)
        } catch {
          // Ignore malformed persisted publicBaseUrl
        }
      }
      if (Array.isArray(extraAllowedOrigins)) {
        for (const rawEntry of extraAllowedOrigins) {
          if (typeof rawEntry !== 'string' || !rawEntry.trim()) continue
          const check = validateGatewayPublicBaseUrl(rawEntry)
          if (check.valid && check.normalized) {
            allowedOrigins.add(check.normalized)
          }
        }
      }
      if (!allowedOrigins.has(origin)) return 403
    }
    const separator = raw.indexOf('?')
    if (separator === -1) return 0
    const route = raw.slice(0, separator)
    if (route === '/ws' || route.startsWith('/api/')) {
      const query = new URLSearchParams(raw.slice(separator + 1))
      for (const key of query.keys()) if (['token', 'access_token', 'auth'].includes(key.toLowerCase())) return 400
    }
    return 0
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse, isLanTls = false): Promise<void> {
    const status = this.requestError(req, isLanTls)
    if (status) return json(res, status, { error: http.STATUS_CODES[status] })
    if (req.headers.origin) {
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin)
    }
    if (req.method === 'OPTIONS') {
      if (req.headers.origin) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
        res.setHeader('Access-Control-Max-Age', '600')
      }
      res.writeHead(204)
      res.end()
      return
    }
    const route = req.url!.split('?')[0]
    if (route === '/api/health' && req.method === 'GET') {
      return json(res, 200, { ok: true, service: 'patchbay-gateway', version: this.options.version ?? '0.1.0',
        protocolVersion: 1, hostEpochId: this.options.hostEpochId })
    }
    if (route === '/api/pair/exchange' && req.method === 'POST') {
      const remoteAddr = req.socket.remoteAddress ?? null
      const fail = (code: number) => {
        try {
          this.options.policyGuard.writeAudit({ event: code === 429 ? 'pair.rate_limited' : 'pair.failed', remoteAddr, allowed: false })
        } catch { /* Never break HTTP response on audit log I/O failure */ }
        json(res, code, { error: http.STATUS_CODES[code] })
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > 64 * 1024) {
          res.setHeader('Connection', 'close')
          fail(413)
          req.destroy()
          return
        }
        chunks.push(chunk)
      }
      let input: unknown
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail(400) }
      if (!object(input)) return fail(400)
      const result = this.options.pairing.exchangePairingCode({
        code: input.code as string, deviceName: input.deviceName as string,
        deviceKind: input.deviceKind as PairedDeviceInfo['deviceKind'] | undefined,
        remoteAddr,
        source: isLanTls ? 'lan' : 'loopback'
      })
      if (!result.ok) {
        if (result.rateLimited && result.retryAfterSec !== undefined) {
          res.setHeader('Retry-After', String(result.retryAfterSec))
          if (req.headers.origin) {
            res.setHeader('Access-Control-Expose-Headers', 'Retry-After')
          }
        }
        return fail(result.rateLimited ? 429 : result.forbidden ? 403 : 401)
      }
      const { deviceId, deviceName, deviceKind, token } = result
      try {
        this.options.policyGuard.writeAudit({ event: 'pair.success', deviceId, deviceKind, remoteAddr, allowed: true })
      } catch { /* Never break pair response on audit log I/O failure */ }
      this.emitDeviceSecurityEvent({
        kind: 'device.paired',
        deviceId,
        deviceName,
        deviceKind,
        remoteAddr,
        ts: Date.now()
      })
      return json(res, 200, { deviceId, token, hostEpochId: this.options.hostEpochId,
        policy: this.options.policyGuard.effectivePolicy(this.config, deviceKind) })
    }
    if (
      route.startsWith(FILE_STREAM_ROUTE_PREFIX) &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
      await this.handleFileStreamHttp(req, res, route.slice(FILE_STREAM_ROUTE_PREFIX.length))
      return
    }
    if (isLanTls) {
      return json(res, 404, { error: 'Not Found' })
    }
    const root = this.options.staticDir
    if (!root || route.startsWith('/api/') || route === '/ws' || !['HEAD', 'GET'].includes(req.method!)) {
      return json(res, 404, { error: 'Not Found' })
    }
    const rootStat = await fs.promises.stat(root).catch(() => null)
    if (!rootStat?.isDirectory()) {
      return json(res, 404, { error: 'Not Found' })
    }
    let file: string
    try {
      const decoded = decodeURIComponent(route)
      if (/[\0\\:]/.test(decoded) || decoded.split('/').includes('..') || decoded.startsWith('//')) throw new Error()
      const rootReal = await fs.promises.realpath(root)
      const target = resolveSafeProjectPath(rootReal, decoded.slice(1) || 'index.html')
      const targetStat = await fs.promises.stat(target).catch(() => null)
      if (!targetStat?.isFile()) return json(res, 404, { error: 'Not Found' })
      file = await fs.promises.realpath(target)
      const relToRoot = path.relative(rootReal, file)
      if (!relToRoot || relToRoot === '.' || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
        throw new Error('Forbidden static path')
      }
    } catch { return json(res, 403, { error: 'Forbidden' }) }
    const ext = path.extname(file)
    const cacheControl =
      ext === '.html' || ext === '.webmanifest'
        ? 'no-cache, no-store, must-revalidate'
        : route.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache'
    res.writeHead(200, {
      'Content-Type': mime[ext] ?? 'application/octet-stream',
      'Cache-Control': cacheControl,
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' data: blob:; frame-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff'
    })
    if (req.method === 'HEAD') res.end()
    else await pipeline(fs.createReadStream(file), res)
  }

  private connected(ws: WebSocket, remoteAddr: string | null, isLanTls = false): void {
    const conn: Connection = { ws, remoteAddr, isLanTls }
    ws.on('error', () => ws.terminate())
    ws.once('close', () => this.release(conn))
    const maxActive = this.config.maxActiveConnections
    const globalPendingLimit = maxActive <= 1 ? maxActive : Math.max(1, Math.floor(maxActive / 2))
    const perSourcePendingLimit =
      globalPendingLimit <= 1 ? globalPendingLimit : Math.max(1, Math.floor(globalPendingLimit / 2))
    let pendingCount = 0
    let sourcePendingCount = 0
    for (const active of this.connections.values()) {
      if (!active.device) {
        pendingCount += 1
        if (Boolean(active.isLanTls) === isLanTls) sourcePendingCount += 1
      }
    }
    if (
      this.connections.size >= maxActive ||
      pendingCount >= globalPendingLimit ||
      sourcePendingCount >= perSourcePendingLimit
    ) {
      return this.authError(conn, 'CONNECTION_LIMIT', 4008)
    }
    this.connections.set(ws, conn)
    conn.timer = setTimeout(() => this.authError(conn, 'AUTH_TIMEOUT', 4001), this.options.authTimeoutMs ?? 3000)
    ws.on('message', (raw, binary) => {
      if (ws.readyState !== WebSocket.OPEN || !this.connections.has(ws) || conn.authRejected) return
      if (!conn.device) {
        if (conn.authenticating) {
          this.authError(conn, 'INVALID_TOKEN', 4001)
          return
        }
        conn.authenticating = true
      }
      void (async () => {
        if (conn.authRejected) return
        let frame: unknown
        try { if (!binary) frame = JSON.parse(raw.toString()) } catch { /* handled below */ }
        if (!conn.device) {
          try {
            if (!object(frame) || frame.type !== 'auth.hello' || typeof frame.token !== 'string') return this.authError(conn, 'INVALID_TOKEN', 4001)
            const auth = this.options.pairing.verifyDeviceToken(frame.token, remoteAddr)
            if (!auth.ok) {
              if (auth.code === 'RATE_LIMITED') {
                return this.authError(conn, 'CONNECTION_LIMIT', 4008)
              }
              return this.authError(conn, auth.code, auth.code === 'REVOKED' ? 4003 : 4001, auth.deviceId)
            }
            conn.device = auth.device
            conn.supportsPolicyUpdates = frame.supportsPolicyUpdates === true
            clearTimeout(conn.timer)
            const { id, name, deviceKind } = auth.device
            let group = this.devices.get(id)
            if (!group) this.devices.set(id, group = new Set())
            group.add(conn)
            this.audit(conn, { event: 'auth.ok', allowed: true })
            if (auth.isFirstConnection) {
              this.emitDeviceSecurityEvent({
                kind: 'device.first_connected',
                deviceId: id,
                deviceName: name,
                deviceKind,
                remoteAddr,
                ts: Date.now()
              })
            }
            send(ws, { type: 'auth.ok', deviceId: id, deviceName: name, hostEpochId: this.options.hostEpochId,
              protocolVersion: 1, policy: this.options.policyGuard.effectivePolicy(this.config, deviceKind) })
          } finally {
            conn.authenticating = false
          }
          return
        }
        if (!object(frame)) { ws.close(1007); return }
        await this.handleFrame(conn, frame as GatewayClientFrame)
      })().catch((err) => {
        this.options.diagnostics?.debugThrottled(
          'gateway.ws.message-error',
          formatDiagnosticError(err),
          'gateway.ws.message-error'
        )
        ws.close(1011, 'Gateway request failed')
      })
    })
  }

  private authError(conn: Connection, code: GatewayAuthErrorCode, closeCode: number, deviceId?: string): void {
    conn.authRejected = true
    this.release(conn)
    try {
      this.audit(conn, { event: 'auth.err', allowed: false, reason: code, deviceId })
      send(conn.ws, { type: 'auth.err', code, message: code })
    } catch {
      // Even an unwritable audit volume must not leave the connection open.
      conn.ws.terminate()
      return
    }
    conn.ws.close(closeCode, code)
    const fallback = setTimeout(() => {
      try {
        conn.ws.terminate()
      } catch {
        // Ignore termination race if socket already closed
      }
    }, 100)
    fallback.unref?.()
    conn.ws.once('close', () => clearTimeout(fallback))
  }

  private audit(conn: Connection, entry: Omit<RemoteAuditEntry, 'ts'>): void {
    try {
      this.options.policyGuard.writeAudit({ deviceId: conn.device?.id, deviceKind: conn.device?.deviceKind,
        remoteAddr: conn.remoteAddr, ...entry })
    } catch {
      // Never let audit log I/O faults break active RPC or auth responses
    }
  }

  private async handleFrame(conn: Connection, frame: GatewayClientFrame): Promise<void> {
    const { ws, device } = conn
    const { core, policyGuard, hostEpochId } = this.options
    switch (frame.type) {
      case 'rpc.req':
        if (typeof frame.method !== 'string' || !Array.isArray(frame.args) || typeof frame.id !== 'string') break
        if ((conn.inFlightRpc ?? 0) >= MAX_IN_FLIGHT_RPC_PER_CONN) {
          send(ws, { type: 'rpc.res', id: frame.id, ok: false, code: 'RPC_FAILED', error: '并发请求过多，请稍后重试' })
          return
        }
        conn.inFlightRpc = (conn.inFlightRpc ?? 0) + 1
        try {
          await this.rpc(conn, frame)
        } finally {
          conn.inFlightRpc = Math.max(0, (conn.inFlightRpc ?? 1) - 1)
        }
        return
      case 'sub.sessions':
        if (typeof frame.subscribe !== 'boolean') break
        conn.unsubSessions?.()
        conn.unsubSessions = frame.subscribe ? core.subscribeSessionEvents(envelope => send(ws, { type: 'event.session', envelope })) : undefined
        return
      case 'sub.terminal': {
        if (typeof frame.subscribe !== 'boolean') break
        conn.unsubTerminal?.()
        conn.unsubTerminal = undefined
        const allowed = policyGuard.canSubscribeTerminal(this.config, device!.deviceKind)
        this.audit(conn, { event: 'sub', level: 'L2', method: 'sub.terminal', allowed })
        if (!allowed) send(ws, { type: 'rpc.res', id: 'sub.terminal', ok: false, code: 'REMOTE_POLICY_DENIED', error: '终端订阅未授权' })
        else if (frame.subscribe) conn.unsubTerminal = core.subscribeTerminalEvents(event => {
          if (policyGuard.canSubscribeTerminal(this.config, device!.deviceKind)) send(ws, { type: 'event.terminal', event })
          else { conn.unsubTerminal?.(); conn.unsubTerminal = undefined }
        })
        return
      }
      case 'replay.req': {
        if (typeof frame.id !== 'string' || typeof frame.sessionId !== 'string' || !Number.isSafeInteger(frame.afterSeq) || frame.afterSeq < 0) break
        const { sessionId, afterSeq, id } = frame
        const { oldestSeq, latestSeq, events, truncated } = core.replaySessionEventsWithMeta(sessionId, afterSeq)
        const reason = frame.hostEpochId !== hostEpochId ? 'epoch-mismatch'
          : afterSeq > latestSeq ? 'seq-ahead' : truncated ? 'window-evicted' : undefined
        send(ws, { type: 'replay.res', id, sessionId, hostEpochId, oldestSeq, latestSeq,
          snapshotRequired: !!reason, reason, events: reason ? [] : events })
        return
      }
      case 'ping':
        if (!Number.isFinite(frame.ts)) break
        send(ws, { type: 'pong', ts: frame.ts, serverTs: Date.now() })
        return
    }
    ws.close(1008, 'Invalid frame')
  }

  private async rpc(conn: Connection, frame: Extract<GatewayClientFrame, {type: 'rpc.req'}>): Promise<void> {
    const { core, policyGuard } = this.options
    const { method, id } = frame
    if (this.options.isRestoringBackup?.()) {
      send(conn.ws, {
        type: 'rpc.res',
        id,
        ok: false,
        code: 'RPC_FAILED',
        error: '主机正在执行数据还原，请稍候重试'
      })
      return
    }
    const start = Date.now()
    const rawInput = object(frame.args[0]) ? frame.args[0] : {}
    let inheritedMode
    let activeTurnContext
    if (method === 'sendPrompt' && typeof rawInput.sessionId === 'string') inheritedMode = core.repo.getSession(rawInput.sessionId)?.mode
    if ((method === 'resumeSession' || method === 'triggerCompact') && typeof frame.args[0] === 'string') {
      inheritedMode = core.repo.getSession(frame.args[0])?.mode
    }
    if (method === 'steerSession' && typeof rawInput.sessionId === 'string') {
      const ctx = core.getActiveTurnPolicyContext(rawInput.sessionId)
      inheritedMode = ctx.sessionMode
      activeTurnContext = {
        active: ctx.active,
        turnMode: ctx.turnMode,
        forceApproval: ctx.forceApproval
      }
    }
    if (
      method === 'forkSessionFromMessage' &&
      typeof rawInput.sourceSessionId === 'string'
    ) {
      const sourceSession = core.repo.getSession(rawInput.sourceSessionId)
      if (rawInput.mode == null) {
        inheritedMode = sourceSession?.mode
      }
      if (sourceSession?.worktreePath?.trim()) {
        activeTurnContext = {
          ...(activeTurnContext ?? {}),
          sourceSessionHasWorktree: true
        }
      }
    }
    if (rawInput.mode == null) {
      if (method === 'createSession') {
        const project =
          typeof rawInput.projectId === 'string' ? core.repo.getProject(rawInput.projectId) : null
        inheritedMode = project?.defaultMode ?? core.getSettings().defaultMode
      }
      if (
        method === 'switchSessionEngine' &&
        typeof rawInput.sourceSessionId === 'string'
      ) {
        inheritedMode = core.repo.getSession(rawInput.sourceSessionId)?.mode
      }
    }
    const verdict = policyGuard.evaluateRpc(
      method,
      frame.args,
      this.config,
      conn.device!.deviceKind,
      inheritedMode,
      activeTurnContext
    )
    const { args, level } = verdict
    const input = object(args[0]) ? args[0] : {}
    const entry: Omit<RemoteAuditEntry, 'ts'> = { event: 'rpc', level, method, allowed: verdict.allowed }
    const sessionId = rawInput.sessionId ?? rawInput.sourceSessionId ?? frame.args[0]
    if (typeof sessionId === 'string') entry.sessionId = sessionId
    if (method === 'respondApproval' && (rawInput.decision === 'allow' || rawInput.decision === 'deny')) entry.decision = rawInput.decision
    if (!verdict.allowed) {
      this.audit(conn, { ...entry, reason: verdict.code, durationMs: Date.now() - start })
      send(conn.ws, { type: 'rpc.res', id, ok: false, code: 'REMOTE_POLICY_DENIED', error: '主机策略不允许此远端操作' })
      return
    }
    let result: GatewayServerFrame
    try {
      let data: unknown
      if (method === 'respondApproval') {
        data = await core.respondApprovalFromRemote(input as Parameters<PatchbayCore['respondApproval']>[0], conn.device!.id)
      } else if (method === 'getSettings') {
        data = policyGuard.redactSettings(core.getSettings())
      } else if (method === 'probeEnvironment') {
        data = policyGuard.redactProbeResult(await core.probeEnvironment(), core.getSettings())
      } else {
        await this.validateVcsOperandsAsync(method, args)
        if ((method === 'sendPrompt' || method === 'steerSession') && input.attachments != null) {
          const tmp = core.paths.sessionTmpDir(input.sessionId as string)
          if (!Array.isArray(input.attachments)) throw new Error()
          for (const attachment of input.attachments) {
            if (!object(attachment) || typeof attachment.absPath !== 'string' || !path.isAbsolute(attachment.absPath)) throw new Error()
            const resolvedAtt = resolveSafeProjectPath(tmp, attachment.absPath)
            const attStat = await fs.promises.stat(resolvedAtt).catch(() => null)
            if (!attStat?.isFile()) throw new Error()
          }
        }
        // Only methods explicitly admitted by the closed policy table reach dispatch.
        const invoke = core[method as keyof PatchbayCore] as (...params: unknown[]) => unknown
        if (method === 'sendPrompt') {
          data = await core.startPromptAsync(
            input as Parameters<PatchbayCore['sendPrompt']>[0],
            {
              isRemoteTriggered: true,
              forceApproval: this.config.forceApprovalForRemote,
              allowRemoteTurbo: policyGuard.isRemoteTurboEnabled(this.config),
              remoteDeviceId: conn.device!.id
            }
          )
        } else if (method === 'setSessionMode') {
          data = await core.setSessionMode(args[0] as string, args[1] as UnifiedMode, {
            isRemoteTriggered: true
          })
        } else if (method === 'switchSessionEngine') {
          data = await core.switchSessionEngineFromRemote(
            parseSwitchSessionEngineInput(input),
            conn.device!.id
          )
        } else if (method === 'listDirectory' && this.options.remoteFiles) {
          data = await this.options.remoteFiles.listDirectory(
            args[0] as string,
            args[1] as string | undefined,
            args[2] as string | null | undefined
          )
        } else if (method === 'readProjectFile' && this.options.remoteFiles) {
          data = await this.options.remoteFiles.readProjectFile(
            args[0] as string,
            args[1] as string,
            args[2] as string | null | undefined
          )
        } else if (method === 'searchProjectFiles' && this.options.remoteFiles) {
          data = await this.options.remoteFiles.searchProjectFiles(
            args[0] as string,
            args[1] as string,
            args[2] as number | undefined,
            args[3] as { includeDirectories?: boolean; worktreePath?: string | null } | undefined
          )
        } else if (method === 'resolveWorkspaceLink' && this.options.remoteFiles) {
          data = await this.options.remoteFiles.resolveWorkspaceLink(
            args[0] as string,
            args[1] as string,
            args[2] as string | null | undefined
          )
        } else if (method === 'createFileTransferTicket') {
          data = await this.issueFileTransferTicket(
            conn.device!.id,
            args[0] as FileTransferTicketRequest
          )
        } else if (method === 'transcribeAudio') {
          data = await this.voiceTranscriptionService.transcribe(
            this.config.voiceTranscribe,
            args[0] as TranscribeAudioInput
          )
        } else if (method === 'searchSessionMessages') {
          data = await searchSessionMessagesAsync(
            core,
            args[0] as Parameters<PatchbayCore['searchSessionMessages']>[0]
          )
        } else if (method === 'listSessionDiffs') {
          data = await listSessionDiffsAsync(core, args[0] as string)
        } else if (method === 'getSessionMessages') {
          data = await getSessionMessagesAsync(core, args[0] as string)
        } else if (method === 'getWorkspace') {
          data = await getWorkspaceAsync(core)
        } else if (method === 'getOrchestrationTree') {
          data = await core.orchestration.getOrchestrationTree(args[0] as string, {
            excludeDiffRelPath: isLexicallySensitiveRemoteRelPath
          })
        } else if (method === 'listActiveOrchestrationTrees') {
          data = await core.orchestration.listActiveOrchestrationTrees(
            args[0] as ListOrchestrationTreesOptions | undefined,
            { excludeDiffRelPath: isLexicallySensitiveRemoteRelPath }
          )
        } else if (method === 'getVcsCommitDiff') {
          const rawDiffs = await core.getVcsCommitDiff(
            args[0] as string,
            args[1] as string,
            args[2] as string | null | undefined
          )
          data = Array.isArray(rawDiffs)
            ? rawDiffs.filter((entry: VcsFileDiff) => {
                if (typeof entry?.relPath !== 'string') return false
                if (isLexicallySensitiveRemoteRelPath(entry.relPath)) return false
                const oldRelPath = getRenamedCommitDiffOldPath(entry)
                if (oldRelPath && isLexicallySensitiveRemoteRelPath(oldRelPath)) return false
                return true
              })
            : rawDiffs
        } else {
          data = await invoke.apply(core, args)
        }
      }
      result = { type: 'rpc.res', id, ok: true, data: data ?? null }
    } catch (err) {
      entry.reason = 'RPC_FAILED'
      const message = resolveSafeRemoteRpcErrorMessage(method, err)
      result = { type: 'rpc.res', id, ok: false, code: 'RPC_FAILED', error: message }
    }
    if (level !== 'L0') this.audit(conn, { ...entry, durationMs: Date.now() - start })
    send(conn.ws, result)
  }

  // Local UI callers pick paths from the project tree. Remote JSON has no such guarantee;
  // check containment, effective worktree root, sensitive-file blocklist, and ensure a path
  // cannot be interpreted as a provider CLI option/URL.
  private async validateVcsOperandsAsync(method: string, args: unknown[]): Promise<void> {
    let files: unknown[]
    let effectiveRoot: string
    const resolveProjectRoot = async (project: Project, worktreePath?: unknown): Promise<string> => {
      if (typeof worktreePath === 'string' && worktreePath.trim() && this.options.remoteFiles?.resolveProjectWorkRoot) {
        return this.options.remoteFiles.resolveProjectWorkRoot(project, worktreePath)
      }
      return project.rootPath
    }
    const resolveSessionRoot = async (session: Session, project: Project): Promise<string> => {
      if (session.worktreePath?.trim() && this.options.remoteFiles?.resolveSessionWorkRoot) {
        return this.options.remoteFiles.resolveSessionWorkRoot(session, project)
      }
      return project.rootPath
    }

    if (
      method === 'captureBaseline' ||
      method === 'acceptDiffHunk' ||
      method === 'revertDiffHunk' ||
      method === 'acceptAllDiff' ||
      method === 'revertAllDiff' ||
      method === 'undoDiffAction'
    ) {
      const file = args[1]
      if (typeof file !== 'string' || /^[-/\\^]|[:\0]/.test(file)) {
        throw new Error('Invalid project-relative operand')
      }
      if (isLexicallySensitiveRemoteRelPath(file)) {
        throw new Error('Sensitive project path denied for remote access')
      }
      const session = this.options.core.repo.getSession(args[0] as string)
      if (!session) return
      const project = this.options.core.repo.getProject(session.projectId)
      if (!project) throw new Error('Unknown project')
      effectiveRoot = await resolveSessionRoot(session, project)
      files = [file]
    } else if (
      method === 'getVcsBlame' ||
      method === 'getFileDiff' ||
      method === 'revertVcsDiffHunk' ||
      method === 'revertAllVcsDiff' ||
      method === 'undoVcsDiffAction' ||
      method === 'vcsRestoreTrash' ||
      (method === 'getVcsLog' && object(args[1]) && args[1].filePath) ||
      method === 'vcsCommit' ||
      method === 'vcsRevertFiles'
    ) {
      const project = this.options.core.repo.getProject(args[0] as string)
      if (!project) throw new Error('Unknown project')

      if (method === 'getFileDiff') {
        const opts = object(args[2]) ? args[2] : {}
        let session: Session | null = null
        if (typeof opts.sessionId === 'string' && opts.sessionId.trim()) {
          session = this.options.core.repo.getSession(opts.sessionId)
          if (!session || session.projectId !== project.id) {
            throw new Error('Cross-project session diff denied')
          }
        }
        effectiveRoot =
          opts.source === 'session' && session
            ? await resolveSessionRoot(session, project)
            : opts.worktreePath !== undefined
              ? await resolveProjectRoot(project, opts.worktreePath)
              : session
                ? await resolveSessionRoot(session, project)
                : project.rootPath
        files = [args[1]]
      } else if (method === 'getVcsBlame') {
        effectiveRoot = await resolveProjectRoot(project, args[2])
        files = [args[1]]
      } else if (method === 'revertVcsDiffHunk') {
        effectiveRoot = await resolveProjectRoot(project, object(args[3]) ? args[3].worktreePath : undefined)
        files = [args[1]]
      } else if (method === 'revertAllVcsDiff' || method === 'undoVcsDiffAction') {
        effectiveRoot = await resolveProjectRoot(project, object(args[2]) ? args[2].worktreePath : undefined)
        files = [args[1]]
      } else if (method === 'vcsRestoreTrash') {
        effectiveRoot = await resolveProjectRoot(project, args[3])
        files = [args[1]]
      } else if (method === 'getVcsLog') {
        const opts = object(args[1]) ? args[1] : {}
        effectiveRoot = await resolveProjectRoot(project, opts.worktreePath)
        files = [opts.filePath]
      } else {
        if (!Array.isArray(args[1])) throw new Error('Invalid file list')
        effectiveRoot = await resolveProjectRoot(project, args[3])
        files = args[1]
      }
    } else {
      return
    }

    for (const file of files) {
      if (typeof file !== 'string' || /^[-/\\^]|[:\0]/.test(file)) throw new Error('Invalid project-relative operand')
      const { absPath, relPath } = resolveProjectFile(effectiveRoot, file)
      if (relPath.startsWith('-')) throw new Error('Invalid CLI operand')
      if (await isSensitiveProjectPathForRemoteVcsAsync(effectiveRoot, relPath, absPath)) {
        throw new Error('Sensitive project path denied for remote access')
      }
    }
  }

  private release(conn: Connection): void {
    clearTimeout(conn.timer)
    conn.unsubSessions?.()
    conn.unsubTerminal?.()
    conn.unsubSessions = conn.unsubTerminal = undefined
    this.connections.delete(conn.ws)
    if (conn.device) {
      const group = this.devices.get(conn.device.id)
      group?.delete(conn)
      if (!group?.size) this.devices.delete(conn.device.id)
    }
  }

  private pruneExpiredFileTickets(now = Date.now()): void {
    for (const [key, rec] of this.fileTickets) {
      if (rec.expiresAt <= now || rec.usesRemaining <= 0) {
        this.fileTickets.delete(key)
      }
    }
  }

  private revokeDeviceFileTransfers(deviceId: string): void {
    for (const [key, rec] of this.fileTickets) {
      if (rec.deviceId === deviceId) {
        this.fileTickets.delete(key)
      }
    }
    const streams = this.activeFileStreamsByDevice.get(deviceId)
    if (streams) {
      for (const stream of streams) {
        try {
          stream.destroy()
        } catch {
          // ignore stream destruction race
        }
      }
      this.activeFileStreamsByDevice.delete(deviceId)
    }
  }

  private async issueFileTransferTicket(
    deviceId: string,
    input: FileTransferTicketRequest
  ): Promise<FileTransferTicketResult> {
    if (!this.options.remoteFiles?.resolveTransferTarget) {
      throw new Error('文件传输服务未初始化')
    }
    const target = await this.options.remoteFiles.resolveTransferTarget(
      input.projectId,
      input.relPath,
      input.worktreePath
    )
    const now = Date.now()
    this.pruneExpiredFileTickets(now)
    let deviceCount = 0
    for (const rec of this.fileTickets.values()) {
      if (rec.deviceId === deviceId) deviceCount += 1
    }
    if (deviceCount >= MAX_FILE_TICKETS_PER_DEVICE || this.fileTickets.size >= MAX_FILE_TICKETS_TOTAL) {
      // Evict oldest ticket for this device or globally to avoid blocking legitimate retries
      for (const [key, rec] of this.fileTickets) {
        if (deviceCount >= MAX_FILE_TICKETS_PER_DEVICE && rec.deviceId !== deviceId) continue
        this.fileTickets.delete(key)
        break
      }
    }
    const ticket = crypto.randomBytes(32).toString('hex')
    const expiresAt = now + FILE_TICKET_TTL_MS
    const rec: FileTransferTicketRecord = {
      ...target,
      ticket,
      deviceId,
      purpose: input.purpose,
      expiresAt,
      usesRemaining: input.purpose === 'download' ? 1 : 200
    }
    this.fileTickets.set(ticket, rec)
    return {
      ticket,
      streamPath: `${FILE_STREAM_ROUTE_PREFIX}${ticket}`,
      expiresAt,
      fileName: target.fileName,
      mimeType: target.mimeType,
      size: target.size,
      purpose: input.purpose
    }
  }

  private async handleFileStreamHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawTicket: string
  ): Promise<void> {
    if (!FILE_TICKET_RE.test(rawTicket)) {
      return json(res, 404, { error: 'Not Found' })
    }
    const now = Date.now()
    this.pruneExpiredFileTickets(now)
    const rec = this.fileTickets.get(rawTicket)
    if (!rec || rec.expiresAt <= now || rec.usesRemaining <= 0) {
      this.fileTickets.delete(rawTicket)
      return json(res, 404, { error: 'Transfer ticket expired or invalid' })
    }
    let st: fs.Stats
    try {
      st = await fs.promises.stat(rec.absPath)
    } catch {
      this.fileTickets.delete(rawTicket)
      return json(res, 404, { error: 'File no longer available' })
    }
    if (!st.isFile()) {
      this.fileTickets.delete(rawTicket)
      return json(res, 403, { error: 'Forbidden' })
    }
    if (st.size !== rec.size || Math.floor(st.mtimeMs) !== Math.floor(rec.mtimeMs)) {
      this.fileTickets.delete(rawTicket)
      return json(res, 409, { error: 'File changed on disk; please retry' })
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined
    let start = 0
    let end = Math.max(0, rec.size - 1)
    let isPartial = false
    if (rangeHeader) {
      const parsedRange = parseSingleByteRange(rangeHeader, rec.size)
      if (!parsedRange.ok) {
        res.writeHead(416, {
          'Content-Range': `bytes */${rec.size}`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff'
        })
        res.end()
        return
      }
      start = parsedRange.start
      end = parsedRange.end
      isPartial = true
    }

    // Consume ticket use on GET (HEAD probes do not burn single-use downloads)
    if (req.method === 'GET') {
      rec.usesRemaining -= 1
      if (rec.usesRemaining <= 0) {
        this.fileTickets.delete(rawTicket)
      }
    }

    const allowInline =
      rec.purpose === 'stream' && isSafeInlineStreamMimeType(rec.mimeType)
    const contentLength = rec.size === 0 ? 0 : end - start + 1
    const headers: Record<string, string | number> = {
      'Content-Type': allowInline ? rec.mimeType : 'application/octet-stream',
      'Content-Length': contentLength,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox"
    }
    if (!allowInline) {
      headers['Content-Disposition'] = buildSafeContentDisposition(rec.fileName)
    }
    if (isPartial) {
      headers['Content-Range'] = `bytes ${start}-${end}/${rec.size}`
    }

    res.writeHead(isPartial ? 206 : 200, headers)
    if (req.method === 'HEAD' || rec.size === 0) {
      res.end()
      return
    }

    const readStream = fs.createReadStream(rec.absPath, { start, end })
    let deviceStreams = this.activeFileStreamsByDevice.get(rec.deviceId)
    if (!deviceStreams) {
      deviceStreams = new Set()
      this.activeFileStreamsByDevice.set(rec.deviceId, deviceStreams)
    }
    deviceStreams.add(readStream)
    const cleanupStream = () => {
      deviceStreams?.delete(readStream)
      if (deviceStreams && deviceStreams.size === 0) {
        this.activeFileStreamsByDevice.delete(rec.deviceId)
      }
    }
    req.once('close', () => {
      if (!res.writableEnded) readStream.destroy()
    })
    try {
      await pipeline(readStream, res)
    } catch {
      // Client abort or device revocation destroys stream cleanly
    } finally {
      cleanupStream()
    }
  }

  disconnectDevice(deviceId: string, reason: string): void {
    this.revokeDeviceFileTransfers(deviceId)
    for (const conn of this.devices.get(deviceId) ?? []) {
      this.release(conn)
      send(conn.ws, { type: 'session.revoked', reason })
      conn.ws.close(4003, Buffer.byteLength(reason) <= 123 ? reason : 'REVOKED')
      const fallback = setTimeout(() => conn.ws.terminate(), 25)
      conn.ws.once('close', () => clearTimeout(fallback))
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.lanOpSeq += 1
    const server = this.server
    const lanServer = this.lanServer
    const pendingLan = this.lanOpQueue
    if (!server && !lanServer) {
      return Promise.allSettled([pendingLan]).then(() => {
        this.stopLanTlsSync()
      })
    }
    const pending = this.starting
    const closed = server?.listening ? new Promise<void>(done => server.once('close', done)) : undefined
    const lanClosed = lanServer?.listening ? new Promise<void>(done => lanServer.once('close', done)) : undefined
    this.forceStopSync()
    this.stopping = Promise.allSettled([closed, lanClosed, pending, pendingLan]).then(() => {
      this.stopLanTlsSync()
      this.lanLastError = null
      this.stopping = null
    })
    return this.stopping
  }

  forceStopSync(): void {
    const wasRunning = this.port !== null || this.startedAt !== null || this.lanPort !== null
    this.lanOpSeq += 1
    this.options.pairing.clearPendingPairingTicket()
    this.removeRevocationListener?.()
    this.removeRevocationListener = undefined
    this.removeProjectRelocatedListener?.()
    this.removeProjectRelocatedListener = undefined
    this.stopLanTlsSync()
    this.lanLastError = null
    this.fileTickets.clear()
    for (const streams of this.activeFileStreamsByDevice.values()) {
      for (const stream of streams) {
        try {
          stream.destroy()
        } catch {
          // ignore
        }
      }
    }
    this.activeFileStreamsByDevice.clear()
    for (const conn of this.connections.values()) { this.release(conn); conn.ws.terminate() }
    for (const ws of this.wsServer?.clients ?? []) ws.terminate()
    this.wsServer?.close()
    this.wsServer = null
    const server = this.server
    this.server = null
    this.startedAt = null
    if (server?.listening) server.close()
    server?.closeAllConnections()
    if (wasRunning) {
      this.notifyStatusChanged(this.getStatus())
    }
  }

  private notifyStatusChanged(status: RemoteGatewayStatus): void {
    try {
      this.options.onStatusChanged?.(status)
    } catch (err) {
      this.options.diagnostics?.debugThrottled(
        'gateway.status-listener.error',
        formatDiagnosticError(err),
        'gateway.status-listener.error'
      )
    }
  }

  private emitDeviceSecurityEvent(event: RemoteDeviceSecurityEvent): void {
    try {
      this.options.onDeviceSecurityEvent?.(event)
    } catch (err) {
      this.options.diagnostics?.debugThrottled(
        'gateway.security-event-listener.error',
        formatDiagnosticError(err),
        'gateway.security-event-listener.error'
      )
    }
  }
}
