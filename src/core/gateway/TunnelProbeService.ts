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
      version: output?.match(/\b\d+(?:\.\d+)+(?:[-+][\w.-]+)?/)?.[0] ?? null,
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
      message: !online
        ? '已检测到 Serve 转发，但 Tailscale 节点报告离线，尚未通过健康检查'
        : options.verifyHealth === false
          ? '已检测到 Serve 转发，本地网关未启动，尚未验证可达性'
          : '已检测到 Serve 转发，但健康检查未通过（请确认本地网关已启动且 HTTPS Serve 已生效）'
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
