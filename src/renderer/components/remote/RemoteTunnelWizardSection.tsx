import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, ChevronDown, ChevronUp, Copy } from 'lucide-react'
import type {
  TunnelProbeResult,
  TunnelProviderId,
  TunnelProviderInfo
} from '@shared/gateway'
import { copyToClipboard } from '../../utils/clipboard'
import {
  buildCaddyHttpsTemplate,
  buildEasyTierDualTemplate,
  buildSshForwardTemplate,
  type RemoteAccessScenarioId
} from '../../utils/remoteAccessTemplates'
import { rewriteTunnelCommandPort } from '../../utils/settingsHelpers'

function providerStatusLabel(info: TunnelProviderInfo): { text: string; color: string } {
  switch (info.stage) {
    case 'verified':
      return { text: '已验证就绪', color: 'var(--green)' }
    case 'forwarding':
      return info.id === 'easytier'
        ? { text: '运行中', color: 'var(--green)' }
        : { text: '已转发 · 待验证', color: 'var(--amber)' }
    case 'authenticated':
      return { text: '已登录 · 未转发', color: 'var(--amber)' }
    case 'installed':
      return { text: '已安装', color: 'var(--amber)' }
    case 'not-installed':
      return { text: '未安装', color: 'var(--text-2)' }
    default:
      break
  }
  switch (info.status) {
    case 'connected':
      return { text: '已连通', color: 'var(--green)' }
    case 'installed':
      return { text: '已安装', color: 'var(--amber)' }
    case 'error':
      return { text: '异常', color: 'var(--red)' }
    default:
      return { text: '未安装', color: 'var(--text-2)' }
  }
}

function providerExposureBadge(
  info: TunnelProviderInfo
): { text: string; color?: string; title: string } | null {
  if (info.exposure === 'loopback') {
    return {
      text: '仅回环',
      color: 'var(--text-2)',
      title: '仅本机回环地址可达（如 SSH LocalForward 隧道端点）'
    }
  }
  if (info.exposure === 'lan') {
    return {
      text: '局域网',
      color: 'var(--accent)',
      title: '仅同局域网私网段可达'
    }
  }
  if (info.exposure === 'private-tailnet') {
    return {
      text: '受控私网',
      color: 'var(--tone-success-text)',
      title: '暴露范围：受控私网（仅同 Tailnet 内已授权设备可访问）'
    }
  }
  if (info.exposure === 'private-p2p') {
    return {
      text: 'P2P 私网',
      color: 'var(--tone-success-text)',
      title: '暴露范围：P2P 私网（仅同 EasyTier 加密虚拟网内节点可访问，支持纯 IPv4 P2P 打洞）'
    }
  }
  if (info.exposure === 'self-hosted-https') {
    return {
      text: '公网/自托管 HTTPS',
      color: 'var(--accent)',
      title: '暴露范围：取决于你的反代与防火墙访问控制（HTTPS 仅提供传输加密，不自动等同于零信任私网）'
    }
  }
  if (info.exposure === 'public-funnel') {
    return {
      text: '公网 Funnel',
      color: 'var(--tone-danger-text)',
      title: '暴露范围：公网（该端口已开启 Tailscale Funnel，非私网入口；已禁止自动推荐）'
    }
  }
  if (info.exposure === 'temporary-public') {
    return {
      text: '临时公网',
      color: 'var(--tone-warn-text)',
      title: '暴露范围：临时公网（Quick Tunnel 无前置身份门禁，仅建议临时测试，非零信任私网）'
    }
  }
  if (info.exposure === 'custom') {
    return {
      text: '自定义入口',
      color: 'var(--text-2)',
      title: '暴露范围取决于服务端与反代配置，请自行确保已启用 HTTPS 与访问控制'
    }
  }
  return null
}

const SCENARIOS: Array<{
  id: RemoteAccessScenarioId
  label: string
  summary: string
  highlightProvider?: TunnelProviderId
}> = [
  {
    id: 'tailscale',
    label: '我有 Tailscale（跨网首选）',
    summary: '双方登录同一 Tailnet 后可一键配置受控私网 HTTPS 转发，支持手机 PWA、Android 与副机桌面端。',
    highlightProvider: 'tailscale'
  },
  {
    id: 'lan-android',
    label: '同局域网（Android 直连）',
    summary: '开启上方「局域网安全直连（LAN TLS）」并用 Android 原生 App 一步扫码；注意浏览器 PWA 不支持 LAN TLS 端口。'
  },
  {
    id: 'ssh-forward',
    label: '副机有 SSH 访问能力',
    summary: '复用系统 OpenSSH LocalForward（支持 ProxyJump 跳板），零第三方穿透软件，副机直连 127.0.0.1 回环端点。'
  },
  {
    id: 'caddy-https',
    label: '我有域名与自建反代（Caddy）',
    summary: '适合已有公网 IPv6/内网 WireGuard + 自有域名用户；HTTPS 仅加密传输，请配合防火墙或私网控制访问范围。',
    highlightProvider: 'caddy'
  },
  {
    id: 'easytier',
    label: '已有 EasyTier P2P 虚拟网',
    summary: '适合纯 IPv4 副机通过 P2P 端口转发连回家里主机；Patchbay 不保存也不接管你的 EasyTier 组网密钥。',
    highlightProvider: 'easytier'
  },
  {
    id: 'custom',
    label: '其他自定义隧道（frp / CF）',
    summary: '任意能转发到本机回环端口且透传 WebSocket Upgrade 的根路径 HTTPS 入口均可零代码接入。',
    highlightProvider: 'cloudflared'
  }
]

export interface RemoteTunnelWizardSectionProps {
  tunnels: TunnelProbeResult | null
  currentPort: number
  previewPort: number
  busy: boolean
  probingTunnels: boolean
  portValid: boolean
  copiedKey: string | null
  onCopyText: (value: string, label: string, key: string) => void
  onAdoptPublicUrl: (url: string) => void
  onConfigureTailscale: () => void
  onRemoveTailscale: () => void
  onRefreshTunnels: () => void
}

export const RemoteTunnelWizardSection: React.FC<RemoteTunnelWizardSectionProps> = ({
  tunnels,
  currentPort,
  previewPort,
  busy,
  probingTunnels,
  portValid,
  copiedKey,
  onCopyText,
  onAdoptPublicUrl,
  onConfigureTailscale,
  onRemoveTailscale,
  onRefreshTunnels
}) => {
  const [scenario, setScenario] = useState<RemoteAccessScenarioId>('tailscale')
  const [expandedTunnelCmds, setExpandedTunnelCmds] = useState<Record<string, boolean>>({})
  const [localCopy, setLocalCopy] = useState<string | null>(null)

  // Template state (pure client-side generators, zero credentials stored)
  const [caddyDomain, setCaddyDomain] = useState('patchbay.example.com')
  const [caddyHttpsPort, setCaddyHttpsPort] = useState('28443')
  const [etVirtualIp, setEtVirtualIp] = useState('10.144.144.1')
  const [etBridgePort, setEtBridgePort] = useState('39283')
  const [etClientPort, setEtClientPort] = useState(String(previewPort))
  const [sshAlias, setSshAlias] = useState('my-home-pc')
  const [sshLocalPort, setSshLocalPort] = useState(String(previewPort))
  const prevPreviewPortRef = useRef(previewPort)

  useEffect(() => {
    const prevPortStr = String(prevPreviewPortRef.current)
    const nextPortStr = String(previewPort)
    if (prevPortStr !== nextPortStr) {
      prevPreviewPortRef.current = previewPort
      setEtClientPort((cur) => (cur === prevPortStr ? nextPortStr : cur))
      setSshLocalPort((cur) => (cur === prevPortStr ? nextPortStr : cur))
    }
  }, [previewPort])

  const activeScenario = SCENARIOS.find((s) => s.id === scenario) ?? SCENARIOS[0]!

  const caddyTpl = useMemo(
    () =>
      buildCaddyHttpsTemplate({
        domain: caddyDomain,
        httpsPort: Number.parseInt(caddyHttpsPort, 10),
        gatewayPort: previewPort
      }),
    [caddyDomain, caddyHttpsPort, previewPort]
  )

  const etTpl = useMemo(
    () =>
      buildEasyTierDualTemplate({
        hostVirtualIp: etVirtualIp,
        bridgePort: Number.parseInt(etBridgePort, 10),
        localForwardPort: Number.parseInt(etClientPort, 10),
        gatewayPort: previewPort
      }),
    [etVirtualIp, etBridgePort, etClientPort, previewPort]
  )

  const sshTpl = useMemo(
    () =>
      buildSshForwardTemplate({
        sshHostAlias: sshAlias,
        localPort: Number.parseInt(sshLocalPort, 10),
        remoteGatewayPort: previewPort
      }),
    [sshAlias, sshLocalPort, previewPort]
  )

  const copySnippet = async (text: string, key: string) => {
    const ok = await copyToClipboard(text)
    if (ok) {
      setLocalCopy(key)
      setTimeout(() => setLocalCopy((prev) => (prev === key ? null : prev)), 1800)
    }
  }

  return (
    <>
      {/* Scenario-driven Access Guide */}
      <div className="remote-wizard-bar" role="region" aria-label="按场景选择远程接入方式">
        <div style={{ fontSize: 12, fontWeight: 600 }}>按你现有的网络条件选择接入方式</div>
        <div className="remote-wizard-pills" role="tablist" aria-label="远程接入场景">
          {SCENARIOS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={scenario === item.id}
              className={`remote-wizard-pill${scenario === item.id ? ' active' : ''}`}
              onClick={() => setScenario(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: 11.5, color: 'var(--text-2)', lineHeight: 1.5 }}>
          {activeScenario.summary}
        </div>

        {scenario === 'ssh-forward' && (
          <div className="remote-template-box">
            <div className="remote-template-grid">
              <label className="gateway-field">
                <span>副机 SSH Host 别名</span>
                <input
                  type="text"
                  value={sshAlias}
                  onChange={(e) => setSshAlias(e.target.value)}
                />
              </label>
              <label className="gateway-field">
                <span>副机本地监听端口</span>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={sshLocalPort}
                  onChange={(e) => setSshLocalPort(e.target.value)}
                />
              </label>
            </div>
            <div className="gateway-diag-header">
              <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>副机终端转发命令</span>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11 }}
                onClick={() => void copySnippet(sshTpl.cliCommand, 'ssh-cmd')}
              >
                {localCopy === 'ssh-cmd' ? <Check size={11} /> : <Copy size={11} />}
                {localCopy === 'ssh-cmd' ? '已复制' : '复制命令'}
              </button>
            </div>
            <pre className="remote-template-code">{sshTpl.cliCommand}</pre>
            {sshTpl.browserOriginHint && (
              <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{sshTpl.browserOriginHint}</div>
            )}
          </div>
        )}

        {scenario === 'caddy-https' && (
          <div className="remote-template-box">
            <div className="remote-template-grid">
              <label className="gateway-field">
                <span>你的域名</span>
                <input
                  type="text"
                  value={caddyDomain}
                  onChange={(e) => setCaddyDomain(e.target.value)}
                />
              </label>
              <label className="gateway-field">
                <span>HTTPS 端口</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={caddyHttpsPort}
                  onChange={(e) => setCaddyHttpsPort(e.target.value)}
                />
              </label>
            </div>
            <div className="gateway-diag-header">
              <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                最小 Caddyfile 片段（目标 <code>127.0.0.1:{previewPort}</code>）
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="ghost"
                  style={{ fontSize: 11 }}
                  onClick={() => onAdoptPublicUrl(caddyTpl.publicBaseUrl)}
                >
                  填入入口 {caddyTpl.publicBaseUrl}
                </button>
                <button
                  type="button"
                  className="ghost"
                  style={{ fontSize: 11 }}
                  onClick={() => void copySnippet(caddyTpl.caddyfileSnippet, 'caddy-tpl')}
                >
                  {localCopy === 'caddy-tpl' ? <Check size={11} /> : <Copy size={11} />}
                  {localCopy === 'caddy-tpl' ? '已复制' : '复制片段'}
                </button>
              </div>
            </div>
            <pre className="remote-template-code">{caddyTpl.caddyfileSnippet}</pre>
            <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{caddyTpl.securityNote}</div>
          </div>
        )}

        {scenario === 'easytier' && (
          <div className="remote-template-box">
            <div className="remote-template-grid">
              <label className="gateway-field">
                <span>主机 EasyTier 虚拟 IP（示例）</span>
                <input
                  type="text"
                  value={etVirtualIp}
                  onChange={(e) => setEtVirtualIp(e.target.value)}
                />
              </label>
              <label className="gateway-field">
                <span>主机桥接端口（避开 39282）</span>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={etBridgePort}
                  onChange={(e) => setEtBridgePort(e.target.value)}
                />
              </label>
              <label className="gateway-field">
                <span>副机本地映射端口</span>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={etClientPort}
                  onChange={(e) => setEtClientPort(e.target.value)}
                />
              </label>
            </div>
            <div className="gateway-diag-header">
              <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>主机侧反代桥接片段</span>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11 }}
                onClick={() => void copySnippet(etTpl.hostCaddyBridgeSnippet, 'et-host')}
              >
                {localCopy === 'et-host' ? <Check size={11} /> : <Copy size={11} />}
                {localCopy === 'et-host' ? '已复制' : '复制主机片段'}
              </button>
            </div>
            <pre className="remote-template-code">{etTpl.hostCaddyBridgeSnippet}</pre>
            <div className="gateway-diag-header">
              <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                副机侧端口转发命令（连接地址 <code>{etTpl.clientConnectUrl}</code>）
              </span>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11 }}
                onClick={() => void copySnippet(etTpl.clientForwardCommand, 'et-client')}
              >
                {localCopy === 'et-client' ? <Check size={11} /> : <Copy size={11} />}
                {localCopy === 'et-client' ? '已复制' : '复制副机命令'}
              </button>
            </div>
            <pre className="remote-template-code">{etTpl.clientForwardCommand}</pre>
            <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{etTpl.exampleIpNotice}</div>
            {etTpl.browserOriginHint && (
              <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{etTpl.browserOriginHint}</div>
            )}
          </div>
        )}
      </div>

      {/* Installed Local Tunnel Probes Grid */}
      <div className="gateway-tunnel-grid">
        {(tunnels?.providers ?? []).map((provider) => {
          const badge = providerStatusLabel(provider)
          const exposureBadge = providerExposureBadge(provider)
          const cmdExpanded = Boolean(expandedTunnelCmds[provider.id])
          const displayCommand = rewriteTunnelCommandPort(
            provider.suggestedCommand,
            tunnels?.gatewayPort ?? currentPort,
            previewPort
          )
          const cmdCopyKey = `tunnel-cmd-${provider.id}`
          const isTailscale = provider.id === 'tailscale'
          const canConfigureTailscale = isTailscale && provider.stage === 'authenticated'
          const canRemoveTailscale =
            isTailscale && (provider.stage === 'forwarding' || provider.stage === 'verified')
          const isHighlighted = activeScenario.highlightProvider === provider.id
          return (
            <div
              key={provider.id}
              className="gateway-tunnel-card"
              style={isHighlighted ? { borderColor: 'var(--accent)' } : undefined}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span className="status-dot" style={{ background: badge.color }} />
                <strong>{provider.label}</strong>
                {provider.recommended && <span className="badge">推荐</span>}
                {exposureBadge && (
                  <span
                    className="badge"
                    style={exposureBadge.color ? { color: exposureBadge.color } : undefined}
                    title={exposureBadge.title}
                  >
                    {exposureBadge.text}
                  </span>
                )}
                <span className="badge" style={{ marginLeft: 'auto' }}>
                  {badge.text}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{provider.message}</div>
              {provider.publicUrl && provider.verified && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
                  <code className="ellipsis">{provider.publicUrl}</code>
                  <button
                    type="button"
                    className="ghost"
                    style={{ fontSize: 11 }}
                    onClick={() => onAdoptPublicUrl(provider.publicUrl ?? '')}
                  >
                    采用
                  </button>
                </div>
              )}
              {provider.publicUrl && !provider.verified && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11.5,
                    color: 'var(--text-2)'
                  }}
                >
                  <code className="ellipsis">{provider.publicUrl}</code>
                  <span>（未验证通过，暂不自动推荐）</span>
                </div>
              )}
              {!provider.publicUrl && provider.detectedDnsUrl && (
                <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                  节点域名：<code>{provider.detectedDnsUrl}</code>（尚未配置转发）
                </div>
              )}
              {provider.staleRouteHint && (
                <div className="gateway-loopback-warn" role="status">
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  <span>{provider.staleRouteHint}</span>
                </div>
              )}
              {(canConfigureTailscale || canRemoveTailscale) && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                  {canConfigureTailscale && (
                    <button
                      type="button"
                      className="primary"
                      style={{ fontSize: 11.5 }}
                      disabled={busy || !portValid}
                      onClick={onConfigureTailscale}
                    >
                      一键配置私网转发
                    </button>
                  )}
                  {isTailscale && provider.stage === 'forwarding' && (
                    <button
                      type="button"
                      style={{ fontSize: 11.5 }}
                      disabled={busy || probingTunnels}
                      onClick={onRefreshTunnels}
                    >
                      重新验证
                    </button>
                  )}
                  {canRemoveTailscale && (
                    <button
                      type="button"
                      className="danger"
                      style={{ fontSize: 11.5 }}
                      disabled={busy}
                      onClick={onRemoveTailscale}
                    >
                      撤销 Patchbay 转发
                    </button>
                  )}
                </div>
              )}
              {isTailscale && canRemoveTailscale && (
                <div style={{ fontSize: 10.5, color: 'var(--text-2)' }}>
                  提示：停止本地网关不会自动删除后台持续的 Tailscale Serve 转发，取消共享请点「撤销 Patchbay 转发」。
                </div>
              )}
              <div className={`gateway-cmd-row ${cmdExpanded ? 'expanded' : ''}`}>
                <code className="gateway-cmd-code" title={displayCommand}>
                  {displayCommand}
                </code>
                <div className="gateway-cmd-actions">
                  <button
                    type="button"
                    className="ghost"
                    style={{ fontSize: 11, flexShrink: 0 }}
                    title={cmdExpanded ? '收起命令' : '展开查看完整命令'}
                    onClick={() =>
                      setExpandedTunnelCmds((prev) => ({
                        ...prev,
                        [provider.id]: !prev[provider.id]
                      }))
                    }
                  >
                    {cmdExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    {cmdExpanded ? '收起' : '展开'}
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    style={{ fontSize: 11, flexShrink: 0 }}
                    onClick={() =>
                      onCopyText(displayCommand, `${provider.label} 启动命令`, cmdCopyKey)
                    }
                  >
                    {copiedKey === cmdCopyKey ? <Check size={12} /> : null}
                    {copiedKey === cmdCopyKey ? '已复制' : '复制命令'}
                  </button>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </>
  )
}
