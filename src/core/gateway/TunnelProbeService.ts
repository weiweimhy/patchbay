import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  TunnelExposureKind,
  TunnelProbeResult,
  TunnelProviderInfo,
  TunnelProviderStage
} from '@shared/gateway'
import { resolveTrustedExecutableAsync } from '../utils/resolveExecutable'
import {
  buildTailscaleHttpsOrigin,
  DEFAULT_TAILSCALE_HTTPS_PORT,
  defaultVerifyGatewayHealth,
  inspectTailscaleServeStatus,
  isPlainObject,
  normalizeTailscaleDnsName,
  parseJsonObject,
  type GatewayHealthVerifier,
  type TunnelCommandRunner
} from './tailscaleHelpers'

export type { TunnelCommandRunner } from './tailscaleHelpers'
export { TailscaleServeService, type HostTailscaleServeDeps } from './TailscaleServeService'

export interface TunnelProbeOptions {
  expectedHostEpochId?: string
  verifyHealth?: boolean
}

const execFileAsync = promisify(execFile)

export class TunnelProbeService {
  private readonly runner: TunnelCommandRunner
  private readonly healthVerifier: GatewayHealthVerifier
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  constructor(runner?: TunnelCommandRunner, healthVerifier?: GatewayHealthVerifier) {
    this.runner = runner ?? ((name, args) => this.runTrackedTunnelCommand(name, args))
    this.healthVerifier = healthVerifier ?? defaultVerifyGatewayHealth
  }

  private async runTrackedTunnelCommand(
    name: string,
    args: string[]
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (this.disposed) {
      return { stdout: '', stderr: 'TunnelProbeService is disposed', exitCode: 1 }
    }
    const ac = new AbortController()
    this.activeControllers.add(ac)
    try {
      const executable = await resolveTrustedExecutableAsync(name, { signal: ac.signal })
      const { stdout, stderr } = await execFileAsync(executable.command, [...executable.argsPrefix, ...args], {
        shell: false,
        windowsHide: true,
        timeout: 4_000,
        encoding: 'utf8',
        signal: ac.signal
      })
      return { stdout, stderr, exitCode: 0 }
    } finally {
      this.activeControllers.delete(ac)
    }
  }

  private async runTrackedHealthCheck(url: string, expectedHostEpochId?: string): Promise<boolean> {
    if (this.disposed) return false
    const ac = new AbortController()
    this.activeControllers.add(ac)
    try {
      return await this.healthVerifier(url, expectedHostEpochId, ac.signal)
    } catch {
      return false
    } finally {
      this.activeControllers.delete(ac)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
  }

  disposeSync(): void {
    this.dispose()
  }

  private async output(command: string, args: string[]): Promise<string | null> {
    try {
      const result = await this.runner(command, args)
      return result.exitCode === 0 ? (result.stdout.trim() || result.stderr.trim()) : null
    } catch {
      return null
    }
  }

  private provider(
    id: TunnelProviderInfo['id'],
    label: string,
    executable: string,
    output: string | null,
    suggestedCommand: string,
    exposure: TunnelExposureKind,
    installedMessage?: string
  ): TunnelProviderInfo {
    const available = output !== null
    const stage: TunnelProviderStage = available ? 'installed' : 'not-installed'
    return {
      id,
      label,
      available,
      running: false,
      status: available ? 'installed' : 'not-installed',
      stage,
      exposure,
      verified: false,
      detectedDnsUrl: null,
      executablePath: available ? executable : null,
      version: output?.match(/(?:^|[\s(])v?(\d+(?:\.\d+)+(?:[-+][\w.-]+)?)/i)?.[1] ?? null,
      publicUrl: null,
      suggestedCommand,
      message: available
        ? (installedMessage ?? `已检测到 ${label} 客户端`)
        : `未检测到 ${executable}，请确认已安装并加入 PATH`
    }
  }

  async probeTailscale(
    gatewayPort: number,
    options: TunnelProbeOptions = {}
  ): Promise<TunnelProviderInfo> {
    const version = await this.output('tailscale', ['version'])
    const info = this.provider(
      'tailscale',
      'Tailscale',
      'tailscale',
      version,
      `tailscale serve --bg http://127.0.0.1:${gatewayPort}`,
      'private-tailnet',
      '已检测到 Tailscale 客户端，尚未登录或后台服务未运行'
    )
    info.recommended = true
    if (!info.available) return info

    const status = parseJsonObject(await this.output('tailscale', ['status', '--json']))
    const self = status.Self
    if (status.BackendState !== 'Running' || !isPlainObject(self)) return info

    const dnsName = normalizeTailscaleDnsName(self.DNSName)
    if (!dnsName) return info

    const detectedDnsUrl = buildTailscaleHttpsOrigin(dnsName, DEFAULT_TAILSCALE_HTTPS_PORT)
    const online = self.Online !== false
    const serve = parseJsonObject(await this.output('tailscale', ['serve', 'status', '--json']))
    const inspection = inspectTailscaleServeStatus(serve, dnsName, gatewayPort)

    // Pick root-path HTTPS route (prefer 443).
    const rootRoute =
      inspection.matchingRootRoutes.find((r) => r.httpsPort === DEFAULT_TAILSCALE_HTTPS_PORT) ??
      inspection.matchingRootRoutes[0] ??
      null

    const staleLoopback = inspection.otherLoopbackRootRoutes[0] ?? null
    const staleRouteHint = staleLoopback
      ? `检测到根路径路由 ${staleLoopback.route.url} 当前指向本机另一端口 127.0.0.1:${staleLoopback.targetPort}（非当前网关端口 ${gatewayPort}）。若为修改 Patchbay 端口后的遗留转发，请确认无其他服务占用后执行 tailscale serve --https=${staleLoopback.route.httpsPort} off 清理。`
      : null

    if (!rootRoute) {
      const hasSubpathOnly = inspection.matchingSubpathRoutes.length > 0
      const hasConflict = inspection.conflictingRootRoutes.some(
        (r) => r.httpsPort === DEFAULT_TAILSCALE_HTTPS_PORT
      )
      const detail = hasSubpathOnly
        ? `检测到子路径转发（${inspection.matchingSubpathRoutes[0]!.mount}），暂仅支持根路径 /`
        : hasConflict
          ? '尚未配置本网关转发（默认 HTTPS 443 已被其他服务占用）'
          : '尚未配置指向本网关的 Serve 转发'
      return {
        ...info,
        status: 'installed',
        stage: 'authenticated',
        running: true,
        verified: false,
        publicUrl: null,
        detectedDnsUrl,
        staleRouteHint,
        message: `${online ? 'Tailscale 已在线' : 'Tailscale 已运行，节点报告离线'}，${detail}`
      }
    }

    if (rootRoute.funnelEnabled) {
      return {
        ...info,
        status: 'connected',
        stage: 'forwarding',
        exposure: 'public-funnel',
        running: true,
        verified: false,
        publicUrl: rootRoute.url,
        detectedDnsUrl,
        staleRouteHint,
        message: `检测到端口 ${rootRoute.httpsPort} 已开启 Tailscale Funnel（公网暴露，非私网），已禁止自动推荐；请先关闭 Funnel 或改用其他端口`
      }
    }

    const shouldVerify = options.verifyHealth !== false && online
    const verified = shouldVerify
      ? await this.runTrackedHealthCheck(rootRoute.url, options.expectedHostEpochId)
      : false

    if (verified) {
      return {
        ...info,
        status: 'connected',
        stage: 'verified',
        running: true,
        verified: true,
        publicUrl: rootRoute.url,
        detectedDnsUrl,
        staleRouteHint,
        message: 'Tailscale 已在线，Serve 转发已配置且网关健康检查通过'
      }
    }

    return {
      ...info,
      status: 'connected',
      stage: 'forwarding',
      running: true,
      verified: false,
      publicUrl: rootRoute.url,
      detectedDnsUrl,
      staleRouteHint,
      message: !online
        ? '已检测到 Serve 转发，但 Tailscale 节点报告离线，尚未通过健康检查'
        : options.verifyHealth === false
          ? '已检测到 Serve 转发，本地网关未启动，尚未验证可达性'
          : '已检测到 Serve 转发，但健康检查未通过（请确认本地网关已启动且 HTTPS Serve 已生效）'
    }
  }

  async probeCaddy(gatewayPort: number): Promise<TunnelProviderInfo> {
    const version = await this.output('caddy', ['version'])
    return this.provider(
      'caddy',
      'Caddy',
      'caddy',
      version,
      `caddy reverse-proxy --from https://<你的域名>:28443 --to http://127.0.0.1:${gatewayPort}`,
      'self-hosted-https',
      '已检测到 Caddy 客户端（适合 IPv6 直连 + DNS-01 自动证书反代，免开 80/443 端口；配置后请手动填入入口地址）'
    )
  }

  private parseEasyTierPeers(raw: string): {
    running: boolean
    localIpv4: string | null
    p2pCount: number
    relayCount: number
    otherPeerCount: number
  } {
    const trimmed = raw.trim()
    if (!trimmed) {
      return { running: false, localIpv4: null, p2pCount: 0, relayCount: 0, otherPeerCount: 0 }
    }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        let localIpv4: string | null = null
        let p2pCount = 0
        let relayCount = 0
        let otherPeerCount = 0
        let recognizedRow = false
        for (const row of parsed) {
          if (!isPlainObject(row)) continue
          const cost = typeof row.cost === 'string' ? row.cost.trim().toLowerCase() : ''
          const ipv4 = typeof row.ipv4 === 'string' ? row.ipv4.trim() : ''
          if (!cost && !ipv4 && typeof row.hostname !== 'string') continue
          recognizedRow = true
          if (cost === 'local') {
            if (ipv4 && !localIpv4) localIpv4 = ipv4
          } else if (cost === 'p2p') {
            p2pCount += 1
          } else if (cost.startsWith('relay')) {
            relayCount += 1
          } else if (cost) {
            otherPeerCount += 1
          }
        }
        return {
          running: recognizedRow || parsed.length === 0,
          localIpv4,
          p2pCount,
          relayCount,
          otherPeerCount
        }
      }
    } catch {
      // Fallback to table text output from `easytier-cli peer`
    }

    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^[┌├└─┼┬┴│+\-=]+$/.test(line))
    let localIpv4: string | null = null
    let p2pCount = 0
    let relayCount = 0
    let otherPeerCount = 0
    let sawTable = false
    for (const line of lines) {
      if (/\bipv4\b/i.test(line) && /\bcost\b/i.test(line)) {
        sawTable = true
        continue
      }
      if (!line.includes('│') && !line.includes('|')) continue
      const cols = line
        .split(/[│|]/)
        .map((cell) => cell.trim())
        .filter((cell) => cell.length > 0)
      if (cols.length < 3) continue
      const ipCol = cols.find((c) => /^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(c)) ?? ''
      const costCol = cols.find((c) => /^(?:local|p2p|relay(?:\(\d+\))?)$/i.test(c))?.toLowerCase() ?? ''
      if (!costCol) continue
      sawTable = true
      if (costCol === 'local') {
        if (ipCol && !localIpv4) localIpv4 = ipCol
      } else if (costCol === 'p2p') {
        p2pCount += 1
      } else if (costCol.startsWith('relay')) {
        relayCount += 1
      } else {
        otherPeerCount += 1
      }
    }
    return {
      running: sawTable,
      localIpv4,
      p2pCount,
      relayCount,
      otherPeerCount
    }
  }

  async probeEasyTier(gatewayPort: number): Promise<TunnelProviderInfo> {
    const cliVersion = await this.output('easytier-cli', ['--version'])
    const coreVersion = cliVersion === null ? await this.output('easytier-core', ['--version']) : null
    const detectedVersion = cliVersion ?? coreVersion
    const detectedExec = cliVersion !== null ? 'easytier-cli' : 'easytier-core'
    const info = this.provider(
      'easytier',
      'EasyTier',
      detectedExec,
      detectedVersion,
      `easytier-core --port-forward tcp://127.0.0.1:${gatewayPort}/10.144.144.1:39283`,
      'private-p2p',
      `已检测到 EasyTier 客户端，尚未检测到运行中的守护进程（适合纯 IPv4 副机 P2P 加密端口转发至 127.0.0.1:${gatewayPort}）`
    )
    if (!info.available || cliVersion === null) return info

    const peerRaw =
      (await this.output('easytier-cli', ['-o', 'json', 'peer'])) ??
      (await this.output('easytier-cli', ['peer']))
    if (!peerRaw) return info

    const summary = this.parseEasyTierPeers(peerRaw)
    if (!summary.running) return info

    const parts: string[] = []
    if (summary.localIpv4) {
      parts.push(`虚拟 IP ${summary.localIpv4}`)
    } else {
      parts.push('no_tun 模式')
    }
    if (summary.p2pCount > 0) parts.push(`P2P 直连 ${summary.p2pCount} 个对端`)
    if (summary.relayCount > 0) parts.push(`中继 ${summary.relayCount} 个对端`)
    if (summary.otherPeerCount > 0) parts.push(`其他连接 ${summary.otherPeerCount} 个对端`)
    if (summary.p2pCount === 0 && summary.relayCount === 0 && summary.otherPeerCount === 0) {
      parts.push('暂未检测到远端对端')
    }

    return {
      ...info,
      status: 'connected',
      stage: 'forwarding',
      running: true,
      verified: false,
      publicUrl: null,
      message: `EasyTier 运行中（${parts.join(' · ')}）；远端可通过本地端口转发或网关桥接访问`
    }
  }

  async probeCloudflared(gatewayPort: number): Promise<TunnelProviderInfo> {
    return this.provider(
      'cloudflared',
      'Cloudflare Tunnel',
      'cloudflared',
      await this.output('cloudflared', ['--version']),
      `cloudflared tunnel --url http://127.0.0.1:${gatewayPort}`,
      'temporary-public',
      '已检测到 cloudflared（下方 Quick Tunnel 为临时公网测试入口，非零信任私网，任何知晓链接者均可访问入口）'
    )
  }

  async probeFrp(gatewayPort: number): Promise<TunnelProviderInfo> {
    const version =
      (await this.output('frpc', ['-v'])) ?? (await this.output('frpc', ['--version']))
    return this.provider(
      'frp',
      'frp',
      'frpc',
      version,
      `frpc http --local-ip 127.0.0.1 --local-port ${gatewayPort}`,
      'custom',
      '已检测到 frpc 客户端（仅校验版本，需自行确认服务端与 HTTPS 反代已生效）'
    )
  }

  async probeAll(
    gatewayPort: number,
    options: TunnelProbeOptions = {}
  ): Promise<TunnelProbeResult> {
    const providers = await Promise.all([
      this.probeTailscale(gatewayPort, options),
      this.probeCaddy(gatewayPort),
      this.probeEasyTier(gatewayPort),
      this.probeCloudflared(gatewayPort),
      this.probeFrp(gatewayPort)
    ])
    const verifiedUrl =
      providers.find((provider) => provider.verified === true && provider.publicUrl)?.publicUrl ??
      null
    return {
      gatewayPort,
      providers,
      checkedAt: Date.now(),
      recommendedProvider: 'tailscale',
      suggestedPublicUrl: verifiedUrl
    }
  }
}
