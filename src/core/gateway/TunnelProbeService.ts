import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { TunnelProbeResult, TunnelProviderInfo } from '@shared/gateway'
import type { ProbeCommandRunner } from '../services/ProbeService'
import { resolveTrustedExecutableAsync } from '../utils/resolveExecutable'

export type TunnelCommandRunner = ProbeCommandRunner

const execFileAsync = promisify(execFile)

function jsonObject(text: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text ?? '')
    if (isObject(value)) return value
  } catch { /* A stopped daemon may return a diagnostic instead of JSON. */ }
  return {}
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function serveUrl(status: Record<string, unknown>, dnsName: string, port: number): string | null {
  const web = status.Web
  if (!isObject(web)) return null
  for (const [authority, config] of Object.entries(web)) {
    const endpoint = /^([^:]+):(\d+)$/.exec(authority.toLowerCase())
    if (!endpoint || endpoint[1] !== dnsName) continue
    const httpsPort = Number(endpoint[2])
    if (httpsPort < 1 || httpsPort > 65535) continue
    const listener = isObject(status.TCP) ? status.TCP[httpsPort] : undefined
    if (isObject(listener) && listener.HTTPS !== true) continue
    if (!isObject(config) || !isObject(config.Handlers)) continue
    for (const [mount, handler] of Object.entries(config.Handlers)) {
      if (!isObject(handler) || typeof handler.Proxy !== 'string' || !mount.startsWith('/')) continue
      const target = handler.Proxy.replace(/\/$/, '')
      if (target !== `http://127.0.0.1:${port}` && target !== `http://localhost:${port}`) continue
      const origin = `https://${dnsName}${httpsPort === 443 ? '' : ':' + httpsPort}`
      return mount === '/' ? origin : origin + mount
    }
  }
  return null
}

export class TunnelProbeService {
  private readonly runner: TunnelCommandRunner
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  constructor(runner?: TunnelCommandRunner) {
    this.runner = runner ?? ((name, args) => this.runTrackedTunnelCommand(name, args))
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
    id: TunnelProviderInfo['id'], label: string, executable: string, output: string | null, suggestedCommand: string
  ): TunnelProviderInfo {
    const available = output !== null
    return {
      id, label, available, running: false, status: available ? 'installed' : 'not-installed',
      executablePath: available ? executable : null,
      version: output?.match(/\b\d+(?:\.\d+)+(?:[-+][\w.-]+)?/)?.[0] ?? null,
      publicUrl: null, suggestedCommand,
      message: available ? `已检测到 ${label} 客户端` : `未检测到 ${executable}，请确认已安装并加入 PATH`
    }
  }

  async probeTailscale(gatewayPort: number): Promise<TunnelProviderInfo> {
    const version = await this.output('tailscale', ['version'])
    const info = this.provider('tailscale', 'Tailscale', 'tailscale', version,
      `tailscale serve --bg http://127.0.0.1:${gatewayPort}`)
    info.recommended = true
    if (!info.available) return info
    const status = jsonObject(await this.output('tailscale', ['status', '--json']))
    const self = status.Self
    if (status.BackendState !== 'Running' || !isObject(self) || typeof self.DNSName !== 'string') return info
    const dnsName = self.DNSName.trim().replace(/\.$/, '').toLowerCase()
    if (dnsName.length > 253 || !dnsName.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return info
    const serve = jsonObject(await this.output('tailscale', ['serve', 'status', '--json']))
    const configuredUrl = serveUrl(serve, dnsName, gatewayPort)
    const forwarding = configuredUrl ? '检测到网关转发' : '尚未确认网关转发'
    return {
      ...info, status: 'connected', running: true, publicUrl: configuredUrl ?? `https://${dnsName}`,
      message: `${self.Online === false ? 'Tailscale 已运行，节点报告离线' : 'Tailscale 已连接'}，${forwarding}`
    }
  }

  async probeCloudflared(gatewayPort: number): Promise<TunnelProviderInfo> {
    return this.provider('cloudflared', 'Cloudflare Tunnel', 'cloudflared', await this.output('cloudflared', ['--version']),
      `cloudflared tunnel --url http://127.0.0.1:${gatewayPort}`)
  }

  async probeFrp(gatewayPort: number): Promise<TunnelProviderInfo> {
    const version = await this.output('frpc', ['-v']) ?? await this.output('frpc', ['--version'])
    return this.provider('frp', 'frp', 'frpc', version, `frpc http --local-ip 127.0.0.1 --local-port ${gatewayPort}`)
  }

  async probeAll(gatewayPort: number): Promise<TunnelProbeResult> {
    const providers = await Promise.all([
      this.probeTailscale(gatewayPort), this.probeCloudflared(gatewayPort), this.probeFrp(gatewayPort)
    ])
    return {
      gatewayPort, providers, checkedAt: Date.now(), recommendedProvider: 'tailscale',
      suggestedPublicUrl: providers.find(provider => provider.publicUrl)?.publicUrl ?? null
    }
  }
}
