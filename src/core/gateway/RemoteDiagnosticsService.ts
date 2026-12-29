import dns from 'node:dns/promises'
import net from 'node:net'
import WebSocket from 'ws'
import type {
  RemoteDiagnosticInput,
  RemoteDiagnosticReport,
  RemoteDiagnosticStep,
  RemoteDiagnosticStepId,
  RemoteDiagnosticStepStatus,
  RemoteGatewayStatus,
  TunnelExposureKind
} from '@shared/gateway'
import { isLoopbackHostname, validateGatewayPublicBaseUrl } from '@shared/gatewayUrl'
import { isPlainObject } from './tailscaleHelpers'

export type DiagnosticDnsLookup = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>

export type DiagnosticFetch = (
  input: string,
  init?: RequestInit
) => Promise<Response>

export type DiagnosticWebSocketFactory = (
  url: string,
  options: { followRedirects: boolean; headers?: Record<string, string>; handshakeTimeout: number }
) => WebSocket

export interface RemoteDiagnosticsServiceOptions {
  lookup?: DiagnosticDnsLookup
  fetchImpl?: DiagnosticFetch
  createWebSocket?: DiagnosticWebSocketFactory
  dnsTimeoutMs?: number
  httpTimeoutMs?: number
  wsTimeoutMs?: number
}

export interface HostDiagnosticContext {
  gatewayStatus: RemoteGatewayStatus
  hostEpochId: string
  configuredPort: number
}

const DEFAULT_DNS_TIMEOUT_MS = 3_000
const DEFAULT_HTTP_TIMEOUT_MS = 4_000
const DEFAULT_WS_TIMEOUT_MS = 4_000

function classifyExposureByUrl(normalizedUrl: string | null): TunnelExposureKind {
  if (!normalizedUrl) return 'custom'
  try {
    const parsed = new URL(normalizedUrl)
    const host = parsed.hostname.toLowerCase()
    if (isLoopbackHostname(host)) return 'loopback'
    if (host.endsWith('.ts.net')) return 'private-tailnet'
    if (host.endsWith('.trycloudflare.com')) return 'temporary-public'
    return 'self-hosted-https'
  } catch {
    return 'custom'
  }
}

function getCauseErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null
  const rec = err as { code?: unknown; cause?: unknown }
  if (typeof rec.code === 'string' && rec.code) return rec.code
  if (rec.cause && typeof rec.cause === 'object') {
    const causeCode = (rec.cause as { code?: unknown }).code
    if (typeof causeCode === 'string' && causeCode) return causeCode
  }
  return null
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const causeMsg =
      err.cause && typeof err.cause === 'object' && typeof (err.cause as { message?: unknown }).message === 'string'
        ? (err.cause as { message: string }).message
        : ''
    return causeMsg && !err.message.includes(causeMsg) ? `${err.message} (${causeMsg})` : err.message
  }
  return String(err)
}

function isTlsError(code: string | null, msg: string): boolean {
  if (
    code &&
    /CERT|TLS|SSL|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS/i.test(
      code
    )
  ) {
    return true
  }
  return /certificate|tls|ssl|self[- ]signed|unable to verify|altnames|hostname\/ip does not match/i.test(
    msg
  )
}

function makeStep(
  id: RemoteDiagnosticStepId,
  label: string,
  status: RemoteDiagnosticStepStatus,
  summary: string,
  startedAt: number,
  suggestion?: string | null
): RemoteDiagnosticStep {
  return {
    id,
    label,
    status,
    summary,
    ...(suggestion ? { suggestion } : {}),
    durationMs: Math.max(0, Date.now() - startedAt)
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(timeoutMessage)
      err.name = 'TimeoutError'
      reject(err)
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

export class RemoteDiagnosticsService {
  private readonly lookup: DiagnosticDnsLookup
  private readonly fetchImpl: DiagnosticFetch
  private readonly createWebSocket: DiagnosticWebSocketFactory
  private readonly dnsTimeoutMs: number
  private readonly httpTimeoutMs: number
  private readonly wsTimeoutMs: number

  constructor(options: RemoteDiagnosticsServiceOptions = {}) {
    this.lookup =
      options.lookup ??
      ((hostname) => dns.lookup(hostname, { all: true, verbatim: true }))
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.createWebSocket =
      options.createWebSocket ??
      ((url, opts) => new WebSocket(url, opts))
    this.dnsTimeoutMs = options.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    this.wsTimeoutMs = options.wsTimeoutMs ?? DEFAULT_WS_TIMEOUT_MS
  }

  async diagnose(
    input: RemoteDiagnosticInput,
    hostContext?: HostDiagnosticContext
  ): Promise<RemoteDiagnosticReport> {
    const checkedAt = Date.now()
    const rawTarget = typeof input?.targetUrl === 'string' ? input.targetUrl.trim() : ''
    const mode = input?.mode === 'host-self-check' ? 'host-self-check' : 'client-probe'
    const steps: RemoteDiagnosticStep[] = []
    let gatewayVersion: string | null = null
    let hostEpochIdMatched: boolean | null = null

    // Step 1: URL & security policy validation
    const urlStart = Date.now()
    const validated = validateGatewayPublicBaseUrl(rawTarget)
    const normalizedUrl = validated.valid ? validated.normalized : null
    const exposure = classifyExposureByUrl(normalizedUrl)

    if (!validated.valid || !normalizedUrl) {
      steps.push(
        makeStep(
          'url_format',
          '入口地址与协议校验',
          'fail',
          validated.error ?? '入口地址无效',
          urlStart,
          '请填写根路径 HTTPS 地址（如 https://host.tailnet.ts.net）或本机回环地址（如 http://127.0.0.1:39281）。'
        )
      )
      return this.finalizeReport({
        checkedAt,
        mode,
        targetUrl: rawTarget,
        normalizedUrl: null,
        exposure,
        gatewayVersion,
        hostEpochIdMatched,
        steps
      })
    }

    steps.push(
      makeStep(
        'url_format',
        '入口地址与协议校验',
        exposure === 'temporary-public' ? 'warn' : 'pass',
        exposure === 'temporary-public'
          ? `格式合法（${normalizedUrl}），注意该域名属于临时公网入口`
          : `地址合法（${normalizedUrl}）`,
        urlStart,
        exposure === 'temporary-public'
          ? '临时公网入口无前置身份门禁，仅建议用于短时测试，请勿长期对外暴露。'
          : null
      )
    )

    // Step 2: Host local gateway state (host-self-check only)
    if (mode === 'host-self-check' && hostContext) {
      const gwStart = Date.now()
      const st = hostContext.gatewayStatus
      const expectedPort = input.configuredPort ?? hostContext.configuredPort
      if (!st.running) {
        steps.push(
          makeStep(
            'host_gateway',
            '本机网关监听状态',
            'fail',
            '本机安全网关尚未启动',
            gwStart,
            '请先点击上方「启动本地网关」，再重新执行自检。'
          )
        )
        return this.finalizeReport({
          checkedAt,
          mode,
          targetUrl: rawTarget,
          normalizedUrl,
          exposure,
          gatewayVersion,
          hostEpochIdMatched,
          steps
        })
      } else if (st.port !== null && st.port !== expectedPort) {
        steps.push(
          makeStep(
            'host_gateway',
            '本机网关监听状态',
            'warn',
            `网关正在运行（127.0.0.1:${st.port}），但与表单/已保存端口 ${expectedPort} 不一致`,
            gwStart,
            '请保存并重启网关以切换到新端口，并同步更新隧道转发目标端口。'
          )
        )
      } else {
        steps.push(
          makeStep(
            'host_gateway',
            '本机网关监听状态',
            'pass',
            `网关正在监听 ${st.baseUrl ?? `http://127.0.0.1:${st.port ?? expectedPort}`}`,
            gwStart
          )
        )
      }
    }

    // Step 3: DNS resolution
    const parsedUrl = new URL(normalizedUrl)
    const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, '')
    const dnsStart = Date.now()
    if (isLoopbackHostname(rawHost) || net.isIP(rawHost) !== 0) {
      steps.push(
        makeStep(
          'dns_resolve',
          'DNS 域名解析',
          'skipped',
          isLoopbackHostname(rawHost)
            ? `回环地址（${rawHost}），跳过 DNS 解析`
            : `IP 字面量（${rawHost}），跳过 DNS 解析`,
          dnsStart
        )
      )
    } else {
      try {
        const records = await withTimeout(
          this.lookup(rawHost),
          this.dnsTimeoutMs,
          `DNS 解析超时（>${Math.round(this.dnsTimeoutMs / 1000)}s）`
        )
        if (!records || records.length === 0) {
          steps.push(
            makeStep(
              'dns_resolve',
              'DNS 域名解析',
              'fail',
              `域名 ${rawHost} 未返回任何解析记录`,
              dnsStart,
              '请检查 DNS A/AAAA 记录、Tailscale MagicDNS 或内网 DNS 配置。'
            )
          )
          return this.finalizeReport({
            checkedAt,
            mode,
            targetUrl: rawTarget,
            normalizedUrl,
            exposure,
            gatewayVersion,
            hostEpochIdMatched,
            steps
          })
        }
        const v4Count = records.filter((r) => r.family === 4).length
        const v6Count = records.filter((r) => r.family === 6).length
        const familyDesc = [v4Count > 0 ? `IPv4×${v4Count}` : '', v6Count > 0 ? `IPv6×${v6Count}` : '']
          .filter(Boolean)
          .join(' / ')
        steps.push(
          makeStep(
            'dns_resolve',
            'DNS 域名解析',
            'pass',
            `解析成功（${familyDesc || `${records.length} 条记录`}）`,
            dnsStart
          )
        )
      } catch (err) {
        const code = getCauseErrorCode(err)
        const msg = getErrorMessage(err)
        steps.push(
          makeStep(
            'dns_resolve',
            'DNS 域名解析',
            'fail',
            `无法解析域名 ${rawHost}${code ? `（${code}）` : ''}：${msg.slice(0, 120)}`,
            dnsStart,
            rawHost.endsWith('.ts.net')
              ? '请确认本机已登录同一 Tailnet 且启用了 MagicDNS。'
              : '请检查域名拼写、DNS 记录是否生效，或本机代理/VPN 的 DNS 规则。'
          )
        )
        return this.finalizeReport({
          checkedAt,
          mode,
          targetUrl: rawTarget,
          normalizedUrl,
          exposure,
          gatewayVersion,
          hostEpochIdMatched,
          steps
        })
      }
    }

    // Step 4: HTTP / TLS & /api/health identity check
    const healthStart = Date.now()
    const healthUrl = `${normalizedUrl}/api/health`
    try {
      const res = await this.fetchImpl(healthUrl, {
        method: 'GET',
        redirect: 'error',
        headers: { 'Cache-Control': 'no-store' },
        signal: AbortSignal.timeout(this.httpTimeoutMs)
      })
      if (res.status >= 300 && res.status < 400) {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            `收到 HTTP ${res.status} 重定向，Patchbay 已禁止跟随重定向`,
            healthStart,
            '目标入口可能启用了网页登录跳转（如反代鉴权页 / Cloudflare Access），原生桌面客户端不支持重定向登录。'
          )
        )
        return this.finalizeReport({
          checkedAt,
          mode,
          targetUrl: rawTarget,
          normalizedUrl,
          exposure,
          gatewayVersion,
          hostEpochIdMatched,
          steps
        })
      }
      if (!res.ok) {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            `/api/health 返回 HTTP ${res.status}`,
            healthStart,
            res.status === 502 || res.status === 503 || res.status === 504
              ? '反向代理可达，但后端 Patchbay 网关可能未启动、端口不匹配或主机离线。'
              : '请检查反向代理转发目标是否指向 Patchbay 回环端口，且未拦截 /api/health。'
          )
        )
        return this.finalizeReport({
          checkedAt,
          mode,
          targetUrl: rawTarget,
          normalizedUrl,
          exposure,
          gatewayVersion,
          hostEpochIdMatched,
          steps
        })
      }

      const body: unknown = await res.json().catch(() => null)
      if (!isPlainObject(body) || body.ok !== true || body.service !== 'patchbay-gateway') {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            '目标 HTTP 端口可达，但响应不是 Patchbay 网关（service 字段不匹配）',
            healthStart,
            '该地址或端口可能被其他服务占用，或反向代理未正确转发至 Patchbay 网关端口。'
          )
        )
        return this.finalizeReport({
          checkedAt,
          mode,
          targetUrl: rawTarget,
          normalizedUrl,
          exposure,
          gatewayVersion,
          hostEpochIdMatched,
          steps
        })
      }

      gatewayVersion = typeof body.version === 'string' ? body.version : null
      const remoteEpoch = typeof body.hostEpochId === 'string' ? body.hostEpochId : null
      if (mode === 'host-self-check' && hostContext) {
        hostEpochIdMatched = remoteEpoch === hostContext.hostEpochId
        if (!hostEpochIdMatched) {
          steps.push(
            makeStep(
              'http_tls_health',
              'HTTPS 连通性与网关身份校验',
              'warn',
              `目标为 Patchbay 网关（v${gatewayVersion ?? 'unknown'}），但实例代次（hostEpochId）与当前本机不一致`,
              healthStart,
              '该入口可能转发到了另一台主机或另一个 Patchbay 实例，请仔细核对隧道目标地址与端口。'
            )
          )
        } else {
          steps.push(
            makeStep(
              'http_tls_health',
              'HTTPS 连通性与网关身份校验',
              'pass',
              `已确认指向当前 Patchbay 网关（v${gatewayVersion ?? 'unknown'}，协议 v${String(body.protocolVersion ?? 1)}）`,
              healthStart
            )
          )
        }
      } else {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'pass',
            `已确认目标为 Patchbay 网关（v${gatewayVersion ?? 'unknown'}，协议 v${String(body.protocolVersion ?? 1)}）`,
            healthStart
          )
        )
      }
    } catch (err) {
      const code = getCauseErrorCode(err)
      const msg = getErrorMessage(err)
      const isTimeout = err instanceof Error && err.name === 'TimeoutError'
      const isRedirect = /redirect/i.test(msg)
      if (isRedirect) {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            '请求触发了 HTTP 重定向（已被安全策略拦截）',
            healthStart,
            '请检查反向代理或隧道是否开启了网页跳转/登录页拦截。'
          )
        )
      } else if (isTlsError(code, msg)) {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            `TLS 证书校验失败：${msg.slice(0, 140)}`,
            healthStart,
            '请确认域名证书有效、未过期且由系统受信任 CA 签发（如 Caddy ACME / Tailscale HTTPS）。'
          )
        )
      } else if (code === 'ECONNREFUSED') {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            `连接被拒绝（ECONNREFUSED）`,
            healthStart,
            isLoopbackHostname(rawHost)
              ? '本机对应回环端口未监听：请先启动 SSH LocalForward / EasyTier 转发，或确认主机网关已开启。'
              : '目标主机拒绝连接：请检查反向代理/隧道服务是否已启动且监听正确端口。'
          )
        )
      } else if (isTimeout) {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            `连接超时（>${Math.round(this.httpTimeoutMs / 1000)}s），无法区分主机离线与网络不可达`,
            healthStart,
            '请确认主机已开机在线、隧道/VPN 已连接，且防火墙放行了目标端口。'
          )
        )
      } else {
        steps.push(
          makeStep(
            'http_tls_health',
            'HTTPS 连通性与网关身份校验',
            'fail',
            `网络请求失败${code ? `（${code}）` : ''}：${msg.slice(0, 140)}`,
            healthStart,
            '无法区分主机离线与中间网络阻断；请检查隧道状态、本机代理规则与防火墙。'
          )
        )
      }
      return this.finalizeReport({
        checkedAt,
        mode,
        targetUrl: rawTarget,
        normalizedUrl,
        exposure,
        gatewayVersion,
        hostEpochIdMatched,
        steps
      })
    }

    // Step 5: Browser Origin allowlist check
    const rawOriginToTest =
      typeof input.checkBrowserOrigin === 'string' && input.checkBrowserOrigin.trim()
        ? input.checkBrowserOrigin.trim()
        : mode === 'host-self-check'
          ? normalizedUrl
          : null
    const originStart = Date.now()
    if (!rawOriginToTest) {
      steps.push(
        makeStep(
          'origin_policy',
          '浏览器 Origin 白名单校验',
          'skipped',
          '副机桌面端直连不发送浏览器 Origin，已跳过（如需用浏览器访问 PWA 可在主机端自检）',
          originStart
        )
      )
    } else {
      const originCheck = validateGatewayPublicBaseUrl(rawOriginToTest)
      const testedOrigin = originCheck.valid ? originCheck.normalized : null
      if (!testedOrigin) {
        steps.push(
          makeStep(
            'origin_policy',
            '浏览器 Origin 白名单校验',
            'warn',
            '指定的待测浏览器来源格式无效，已跳过',
            originStart
          )
        )
      } else {
        try {
          const originRes = await this.fetchImpl(healthUrl, {
            method: 'GET',
            redirect: 'error',
            headers: {
              'Cache-Control': 'no-store',
              Origin: testedOrigin
            },
            signal: AbortSignal.timeout(this.httpTimeoutMs)
          })
          if (originRes.status === 403) {
            steps.push(
              makeStep(
                'origin_policy',
                '浏览器 Origin 白名单校验',
                'fail',
                `来源 ${testedOrigin} 被网关拒绝（HTTP 403）`,
                originStart,
                '请将此入口保存为主机「公开入口地址」或加入「额外允许的浏览器来源（extraAllowedOrigins）」后再试。'
              )
            )
          } else if (originRes.ok) {
            steps.push(
              makeStep(
                'origin_policy',
                '浏览器 Origin 白名单校验',
                'pass',
                `网关已放行浏览器来源 ${testedOrigin}`,
                originStart
              )
            )
          } else {
            steps.push(
              makeStep(
                'origin_policy',
                '浏览器 Origin 白名单校验',
                'warn',
                `带 Origin 请求返回 HTTP ${originRes.status}`,
                originStart,
                '请确认反向代理已透传 Origin 请求头。'
              )
            )
          }
        } catch (err) {
          steps.push(
            makeStep(
              'origin_policy',
              '浏览器 Origin 白名单校验',
              'warn',
              `Origin 探针异常：${getErrorMessage(err).slice(0, 120)}`,
              originStart
            )
          )
        }
      }
    }

    // Step 6 (& optional Step 7): WebSocket Upgrade + optional device token verification
    const wsUrl = `${normalizedUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')}/ws`
    const hasToken = typeof input.deviceToken === 'string' && input.deviceToken.trim().length > 0
    const tokenValue = hasToken ? input.deviceToken!.trim() : null

    const wsResult = await this.probeWebSocket(wsUrl, tokenValue)
    steps.push(wsResult.wsStep)
    if (wsResult.authStep) {
      steps.push(wsResult.authStep)
    }

    return this.finalizeReport({
      checkedAt,
      mode,
      targetUrl: rawTarget,
      normalizedUrl,
      exposure,
      gatewayVersion,
      hostEpochIdMatched,
      steps
    })
  }

  private probeWebSocket(
    wsUrl: string,
    deviceToken: string | null
  ): Promise<{ wsStep: RemoteDiagnosticStep; authStep: RemoteDiagnosticStep | null }> {
    const wsStart = Date.now()
    return new Promise((resolve) => {
      let settled = false
      let openedAt: number | null = null
      let ws: WebSocket | null = null

      const finish = (wsStep: RemoteDiagnosticStep, authStep: RemoteDiagnosticStep | null) => {
        if (settled) return
        settled = true
        clearTimeout(overallTimer)
        try {
          if (ws) {
            ws.removeAllListeners()
            // Absorb asynchronous 'error' emitted by ws.terminate() when closing mid-handshake
            ws.on('error', () => {})
            if (ws.readyState !== WebSocket.CLOSED) {
              ws.terminate()
            }
          }
        } catch {
          // Ignore close errors during diagnostic cleanup
        }
        resolve({ wsStep, authStep })
      }

      const overallTimer = setTimeout(() => {
        if (openedAt !== null) {
          finish(
            makeStep('ws_upgrade', 'WebSocket 通道握手', 'pass', 'WebSocket Upgrade 握手成功', wsStart),
            deviceToken
              ? makeStep(
                  'device_auth',
                  '已配对设备凭据校验',
                  'fail',
                  `首帧鉴权超时（>${Math.round(this.wsTimeoutMs / 1000)}s）`,
                  openedAt,
                  'WebSocket 已连通但未收到服务端鉴权回执，请检查中间代理是否缓冲或阻断了 WS 文本帧。'
                )
              : null
          )
        } else {
          finish(
            makeStep(
              'ws_upgrade',
              'WebSocket 通道握手',
              'fail',
              `WebSocket 握手超时（>${Math.round(this.wsTimeoutMs / 1000)}s）`,
              wsStart,
              'HTTP 健康检查通过但 WS 握手超时，请检查反向代理或防火墙是否放行 /ws 的 Upgrade 连接。'
            ),
            null
          )
        }
      }, this.wsTimeoutMs)

      try {
        ws = this.createWebSocket(wsUrl, {
          followRedirects: false,
          handshakeTimeout: this.wsTimeoutMs
        })
      } catch (err) {
        finish(
          makeStep(
            'ws_upgrade',
            'WebSocket 通道握手',
            'fail',
            `无法发起 WebSocket 连接：${getErrorMessage(err).slice(0, 120)}`,
            wsStart
          ),
          null
        )
        return
      }

      ws.once('unexpected-response', (_req, res) => {
        const status = res.statusCode ?? 0
        finish(
          makeStep(
            'ws_upgrade',
            'WebSocket 通道握手',
            'fail',
            `WebSocket 升级被拒绝（HTTP ${status || 'unknown'}）`,
            wsStart,
            status === 403
              ? '网关拒绝了该 WS 来源（403），请核对 Origin 白名单或反代配置。'
              : '反向代理可能未开启 WebSocket Upgrade 透传（Connection: Upgrade / Upgrade: websocket）。'
          ),
          null
        )
      })

      ws.once('open', () => {
        openedAt = Date.now()
        const wsStep = makeStep(
          'ws_upgrade',
          'WebSocket 通道握手',
          'pass',
          'WebSocket Upgrade 握手成功（代理透传正常）',
          wsStart
        )
        if (!deviceToken) {
          finish(
            wsStep,
            makeStep(
              'device_auth',
              '已配对设备凭据校验',
              'skipped',
              '未提供设备 Token，仅验证网络与 WS 通道就绪',
              openedAt
            )
          )
          return
        }

        try {
          ws?.send(
            JSON.stringify({
              type: 'auth.hello',
              token: deviceToken,
              clientKind: 'remote-desktop',
              supportsPolicyUpdates: true
            })
          )
        } catch (err) {
          finish(
            wsStep,
            makeStep(
              'device_auth',
              '已配对设备凭据校验',
              'fail',
              `发送鉴权帧失败：${getErrorMessage(err).slice(0, 120)}`,
              openedAt
            )
          )
        }
      })

      ws.on('message', (data) => {
        if (!deviceToken || openedAt === null) return
        let frame: unknown = null
        try {
          frame = JSON.parse(data.toString())
        } catch {
          return
        }
        if (!isPlainObject(frame) || typeof frame.type !== 'string') return
        const wsStep = makeStep(
          'ws_upgrade',
          'WebSocket 通道握手',
          'pass',
          'WebSocket Upgrade 握手成功（代理透传正常）',
          wsStart
        )
        if (frame.type === 'auth.ok') {
          const devName = typeof frame.deviceName === 'string' ? frame.deviceName : '当前设备'
          finish(
            wsStep,
            makeStep(
              'device_auth',
              '已配对设备凭据校验',
              'pass',
              `设备凭据有效（${devName}，端到端全链路就绪）`,
              openedAt
            )
          )
          return
        }
        if (frame.type === 'auth.err') {
          const code = typeof frame.code === 'string' ? frame.code : 'UNKNOWN'
          const suggestion =
            code === 'REVOKED'
              ? '该设备已在主机端被吊销，请在主机重新生成一次性配对码并重新配对。'
              : code === 'CONNECTION_LIMIT'
                ? '主机同时活跃连接数已达上限，请关闭闲置连接或调高主机连接上限。'
                : '设备 Token 无效或指向了不同主机（例如 SSH 本地转发端口切换了目标主机），请核对目标主机或重新配对。'
          finish(
            wsStep,
            makeStep(
              'device_auth',
              '已配对设备凭据校验',
              'fail',
              `网关拒绝设备鉴权（${code}）`,
              openedAt,
              suggestion
            )
          )
        }
      })

      ws.once('error', (err) => {
        const msg = getErrorMessage(err)
        if (openedAt !== null) {
          finish(
            makeStep('ws_upgrade', 'WebSocket 通道握手', 'pass', 'WebSocket Upgrade 握手成功', wsStart),
            deviceToken
              ? makeStep(
                  'device_auth',
                  '已配对设备凭据校验',
                  'fail',
                  `鉴权阶段连接异常断开：${msg.slice(0, 120)}`,
                  openedAt
                )
              : null
          )
        } else {
          finish(
            makeStep(
              'ws_upgrade',
              'WebSocket 通道握手',
              'fail',
              `WebSocket 握手失败：${msg.slice(0, 140)}`,
              wsStart,
              'HTTP 正常但 WebSocket 失败通常意味着反向代理未正确透传 Upgrade 头或屏蔽了 /ws。'
            ),
            null
          )
        }
      })

      ws.once('close', (code) => {
        if (settled) return
        if (openedAt !== null && deviceToken) {
          finish(
            makeStep('ws_upgrade', 'WebSocket 通道握手', 'pass', 'WebSocket Upgrade 握手成功', wsStart),
            makeStep(
              'device_auth',
              '已配对设备凭据校验',
              'fail',
              `连接在收到鉴权回执前关闭（close code ${code}）`,
              openedAt,
              code === 4003
                ? '设备已被主机吊销，请重新配对。'
                : '请检查主机审计日志确认关闭原因。'
            )
          )
        } else {
          finish(
            makeStep(
              'ws_upgrade',
              'WebSocket 通道握手',
              'fail',
              `WebSocket 连接意外关闭（close code ${code}）`,
              wsStart
            ),
            null
          )
        }
      })
    })
  }

  private finalizeReport(params: {
    checkedAt: number
    mode: RemoteDiagnosticReport['mode']
    targetUrl: string
    normalizedUrl: string | null
    exposure: TunnelExposureKind
    gatewayVersion: string | null
    hostEpochIdMatched: boolean | null
    steps: RemoteDiagnosticStep[]
  }): RemoteDiagnosticReport {
    const failed = params.steps.find((s) => s.status === 'fail')
    const warned = params.steps.find((s) => s.status === 'warn')
    const overallStatus: RemoteDiagnosticReport['overallStatus'] = failed
      ? 'fail'
      : warned
        ? 'warn'
        : 'ok'
    const summary = failed
      ? `在「${failed.label}」阶段失败：${failed.summary}`
      : warned
        ? `链路已通，但存在注意事项：${warned.summary}`
        : '全部检查项通过，远程网关 HTTP / WebSocket 通道就绪。'
    return {
      ...params,
      overallStatus,
      summary
    }
  }
}
