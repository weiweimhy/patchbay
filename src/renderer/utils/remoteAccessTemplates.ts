export type RemoteAccessScenarioId =
  | 'lan-android'
  | 'tailscale'
  | 'ssh-forward'
  | 'easytier'
  | 'caddy-https'
  | 'custom'

export interface SshForwardTemplateInput {
  sshHostAlias: string
  localPort: number
  remoteGatewayPort: number
  /** Remote host target on the SSH server side (defaults to 127.0.0.1; may be a LAN bridge IP when hopping via a bastion/LXC). */
  remoteBindHost?: string
}

export interface SshForwardTemplateResult {
  cliCommand: string
  sshConfigSnippet: string
  connectUrl: string
  browserOriginHint: string | null
  portReuseWarning: string
}

export interface CaddyTemplateInput {
  domain: string
  httpsPort: number
  gatewayPort: number
}

export interface CaddyTemplateResult {
  caddyfileSnippet: string
  publicBaseUrl: string
  securityNote: string
}

export interface EasyTierTemplateInput {
  hostVirtualIp: string
  bridgePort: number
  localForwardPort: number
  gatewayPort: number
}

export interface EasyTierTemplateResult {
  hostCaddyBridgeSnippet: string
  clientForwardCommand: string
  clientConnectUrl: string
  browserOriginHint: string | null
  exampleIpNotice: string
}

function clampPort(value: number, fallback: number): number {
  if (Number.isInteger(value) && value >= 1 && value <= 65535) return value
  return fallback
}

function sanitizeToken(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\x00-\x1f\x7f\s]/g, '')
    .replace(/[^A-Za-z0-9._:@[\]-]/g, '')
    .replace(/^-+/, '')
    .trim()
  return cleaned || fallback
}

function formatHostForPortForward(host: string): string {
  // Bare IPv6 literals must be wrapped in brackets inside ssh -L / tcp:// forward specs
  if (host.includes(':') && !host.startsWith('[')) {
    return `[${host}]`
  }
  return host
}

export function buildSshForwardTemplate(input: SshForwardTemplateInput): SshForwardTemplateResult {
  const hostAlias = sanitizeToken(input.sshHostAlias, 'my-home-pc')
  const localPort = clampPort(input.localPort, 39281)
  const remotePort = clampPort(input.remoteGatewayPort, 39281)
  const remoteBindHost = formatHostForPortForward(
    sanitizeToken(input.remoteBindHost ?? '127.0.0.1', '127.0.0.1')
  )

  const cliCommand = `ssh -N -L 127.0.0.1:${localPort}:${remoteBindHost}:${remotePort} ${hostAlias}`
  const sshConfigSnippet = [
    `Host ${hostAlias}`,
    `  # 请确保已配置 HostName / User / IdentityFile（或 ProxyJump）`,
    `  LocalForward 127.0.0.1:${localPort} ${remoteBindHost}:${remotePort}`,
    `  ExitOnForwardFailure yes`
  ].join('\n')
  const connectUrl = `http://127.0.0.1:${localPort}`
  const browserOriginHint =
    localPort !== remotePort
      ? `本地转发端口（${localPort}）与主机网关端口（${remotePort}）不同：副机桌面端可直接连 ${connectUrl}；若想用副机浏览器打开 PWA，请在主机「额外允许的浏览器来源」中添加 ${connectUrl}。`
      : null

  return {
    cliCommand,
    sshConfigSnippet,
    connectUrl,
    browserOriginHint,
    portReuseWarning:
      '安全提醒：若多个远端主机复用同一个本地回环端口，切换隧道目标前请先核对主机别名，切勿将旧主机的已配对 Profile 直接连向新目标。'
  }
}

export function buildCaddyHttpsTemplate(input: CaddyTemplateInput): CaddyTemplateResult {
  const stripped = input.domain
    .replace(/[\r\n\t\x00-\x1f\x7f\s]/g, '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
  const domain = sanitizeToken(stripped, 'patchbay.example.com')
  const httpsPort = clampPort(input.httpsPort, 28443)
  const gatewayPort = clampPort(input.gatewayPort, 39281)
  const authority = httpsPort === 443 ? domain : `${domain}:${httpsPort}`
  const publicBaseUrl = `https://${authority}`

  const caddyfileSnippet = [
    `# 如需 DNS-01 自动续期（免开 80/443），请在全局块自行配置你使用的 DNS 插件与独立环境变量文件，切勿把 DNS API Key 填入 Patchbay。`,
    `https://${authority} {`,
    `    header X-Robots-Tag "noindex, nofollow"`,
    `    reverse_proxy 127.0.0.1:${gatewayPort} {`,
    `        flush_interval -1`,
    `    }`,
    `}`
  ].join('\n')

  return {
    caddyfileSnippet,
    publicBaseUrl,
    securityNote:
      '注意：HTTPS 仅提供传输加密与服务端身份校验，不自动等同于零信任私网。请配合防火墙白名单、内网 VPN（如 WireGuard）或强访问控制使用。'
  }
}

export function buildEasyTierDualTemplate(input: EasyTierTemplateInput): EasyTierTemplateResult {
  const hostIp = sanitizeToken(input.hostVirtualIp, '10.144.144.1')
  const forwardHostIp = formatHostForPortForward(hostIp)
  const bridgePort = clampPort(input.bridgePort, 39283)
  const localPort = clampPort(input.localForwardPort, 39281)
  const gatewayPort = clampPort(input.gatewayPort, 39281)
  const subnetPrefix = hostIp.split('.').slice(0, 3).join('.')
  const cidrHint = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(subnetPrefix)
    ? `${subnetPrefix}.0/24`
    : '10.144.144.0/24'

  const hostCaddyBridgeSnippet = [
    `# 主机侧桥接（示例 Caddyfile）：绑定虚拟网卡 IP 且仅放行 EasyTier 虚拟网段，严禁向公网或整段局域网敞开`,
    `# 注意避开 Patchbay 默认 LAN TLS 端口 39282`,
    `http://:${bridgePort} {`,
    `    bind ${hostIp}`,
    `    @easytier remote_ip ${cidrHint}`,
    `    handle @easytier {`,
    `        reverse_proxy 127.0.0.1:${gatewayPort} {`,
    `            flush_interval -1`,
    `        }`,
    `    }`,
    `    handle {`,
    `        abort`,
    `    }`,
    `}`
  ].join('\n')

  const clientForwardCommand = `easytier-core --no-tun --port-forward tcp://127.0.0.1:${localPort}/${forwardHostIp}:${bridgePort} YOUR_EASYTIER_ARGS`
  const clientConnectUrl = `http://127.0.0.1:${localPort}`
  const browserOriginHint =
    localPort !== gatewayPort
      ? `副机本地端口（${localPort}）与主机网关端口（${gatewayPort}）不同：若用副机浏览器访问 PWA，请在主机「额外允许的浏览器来源」中添加 ${clientConnectUrl}。`
      : null

  return {
    hostCaddyBridgeSnippet,
    clientForwardCommand,
    clientConnectUrl,
    browserOriginHint,
    exampleIpNotice:
      '上述虚拟 IP（默认 10.144.144.1）仅为占位示例，请替换为你现有 EasyTier 网络中主机的真实虚拟 IP；Patchbay 不保存也不管理你的 EasyTier 组网密钥。'
  }
}
