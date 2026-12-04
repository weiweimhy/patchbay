import React, { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  PairedDeviceInfo,
  PairingTicketView,
  RemoteAuditEntry,
  RemoteGatewayConfig,
  RemoteGatewayStatus,
  TunnelProbeResult,
  TunnelProviderInfo
} from '@shared/gateway'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { getTransportMode, transport } from '../transport/ElectronIpcTransport'
import { encodeQrMatrix } from '../utils/qrSvg'

const DEFAULT_GATEWAY_UI_CONFIG: RemoteGatewayConfig = {
  enabled: false,
  host: '127.0.0.1',
  port: 39281,
  publicBaseUrl: null,
  allowRemoteDiscard: false,
  forceApprovalForRemote: true,
  allowRemoteTerminal: false,
  allowRemoteExternalIde: false,
  maxActiveConnections: 8
}

function formatCode(code: string): string {
  const clean = code.trim().toUpperCase()
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`
  return clean
}

function formatTime(ts: number | null): string {
  if (!ts) return '尚未活跃'
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return String(ts)
  }
}

function providerStatusLabel(info: TunnelProviderInfo): { text: string; color: string } {
  switch (info.status) {
    case 'connected':
      return { text: '已连通', color: 'var(--green)' }
    case 'installed':
      return { text: '已安装', color: 'var(--amber)' }
    case 'error':
      return { text: '异常', color: 'var(--red, #ef4444)' }
    default:
      return { text: '未安装', color: 'var(--text-2)' }
  }
}

const PairingQrGraphic: React.FC<{ payload: string; size?: number }> = ({ payload, size = 168 }) => {
  const qr = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(payload)
      const quiet = 4
      const total = matrix.size + quiet * 2
      const parts: string[] = []
      for (let r = 0; r < matrix.size; r++) {
        let c = 0
        while (c < matrix.size) {
          if (!matrix.modules[r][c]) {
            c++
            continue
          }
          const startC = c
          while (c < matrix.size && matrix.modules[r][c]) c++
          parts.push(`M${startC + quiet},${r + quiet}h${c - startC}v1h-${c - startC}z`)
        }
      }
      return { total, path: parts.join(''), version: matrix.version, error: null as string | null }
    } catch (err) {
      return {
        total: 0,
        path: '',
        version: 0,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }, [payload])

  if (qr.error) {
    return <div className="gateway-error-box">二维码生成失败：{qr.error}</div>
  }

  return (
    <div className="gateway-qr-frame" title={`QR v${qr.version} (ECC-M)`}>
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={`0 0 ${qr.total} ${qr.total}`}
        width={size}
        height={size}
        shapeRendering="crispEdges"
        role="img"
        aria-label="Patchbay 配对二维码"
      >
        <rect width={qr.total} height={qr.total} fill="#ffffff" />
        <path d={qr.path} fill="#0f172a" />
      </svg>
    </div>
  )
}

export const RemoteGatewaySettings: React.FC = () => {
  const { settings, updateSettings } = useWorkspaceStore()
  const isRemoteMode = getTransportMode() === 'remote-ws'

  const currentCfg: RemoteGatewayConfig = settings?.remoteGateway ?? DEFAULT_GATEWAY_UI_CONFIG

  const [status, setStatus] = useState<RemoteGatewayStatus | null>(null)
  const [tunnels, setTunnels] = useState<TunnelProbeResult | null>(null)
  const [devices, setDevices] = useState<PairedDeviceInfo[]>([])
  const [auditLogs, setAuditLogs] = useState<RemoteAuditEntry[]>([])
  const [showAudit, setShowAudit] = useState(false)
  const [ticket, setTicket] = useState<PairingTicketView | null>(null)
  const [remainingSec, setRemainingSec] = useState(0)

  const [portInput, setPortInput] = useState(String(currentCfg.port))
  const [publicBaseUrlInput, setPublicBaseUrlInput] = useState(currentCfg.publicBaseUrl ?? '')
  const [forceApproval, setForceApproval] = useState(currentCfg.forceApprovalForRemote)
  const [allowDiscard, setAllowDiscard] = useState(currentCfg.allowRemoteDiscard)
  const [allowTerminal, setAllowTerminal] = useState(currentCfg.allowRemoteTerminal)
  const [allowIde, setAllowIde] = useState(currentCfg.allowRemoteExternalIde)

  const [busy, setBusy] = useState(false)
  const [probingTunnels, setProbingTunnels] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setPortInput(String(currentCfg.port))
    setPublicBaseUrlInput(currentCfg.publicBaseUrl ?? '')
    setForceApproval(currentCfg.forceApprovalForRemote)
    setAllowDiscard(currentCfg.allowRemoteDiscard)
    setAllowTerminal(currentCfg.allowRemoteTerminal)
    setAllowIde(currentCfg.allowRemoteExternalIde)
  }, [
    currentCfg.port,
    currentCfg.publicBaseUrl,
    currentCfg.forceApprovalForRemote,
    currentCfg.allowRemoteDiscard,
    currentCfg.allowRemoteTerminal,
    currentCfg.allowRemoteExternalIde
  ])

  const refreshAll = useCallback(async () => {
    if (isRemoteMode) return
    try {
      const [nextStatus, nextDevices] = await Promise.all([
        transport.getGatewayStatus(),
        transport.listPairedDevices()
      ])
      setStatus(nextStatus)
      setDevices(nextDevices)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [isRemoteMode])

  const refreshTunnels = useCallback(async () => {
    if (isRemoteMode) return
    setProbingTunnels(true)
    try {
      const res = await transport.probeTunnels()
      setTunnels(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProbingTunnels(false)
    }
  }, [isRemoteMode])

  const refreshAudit = useCallback(async () => {
    if (isRemoteMode) return
    try {
      const logs = await transport.listRemoteAuditLogs(30)
      setAuditLogs(logs)
    } catch {
      // Ignore transient audit read error
    }
  }, [isRemoteMode])

  useEffect(() => {
    if (isRemoteMode) return
    void refreshAll()
    void refreshTunnels()
  }, [isRemoteMode, refreshAll, refreshTunnels])

  useEffect(() => {
    if (showAudit && !isRemoteMode) {
      void refreshAudit()
    }
  }, [showAudit, isRemoteMode, refreshAudit])

  useEffect(() => {
    if (!ticket) {
      setRemainingSec(0)
      return
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((ticket.expiresAt - Date.now()) / 1000))
      setRemainingSec(left)
      if (left <= 0) {
        setTicket(null)
      }
    }
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [ticket])

  if (isRemoteMode) {
    return (
      <div className="gateway-settings-box">
        <div className="section-title">
          <span>远程访问网关与零信任隧道（主机专属）</span>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
          当前处于远端连接模式，网关启停、配对码生成与设备吊销仅允许在主机桌面端执行。
        </div>
      </div>
    )
  }

  const persistGatewayConfig = async (overrides?: Partial<RemoteGatewayConfig>) => {
    setError(null)
    const parsedPort = Number.parseInt(portInput.trim(), 10)
    const safePort = Number.isFinite(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : currentCfg.port
    const trimmedUrl = publicBaseUrlInput.trim()
    const nextConfig: RemoteGatewayConfig = {
      ...currentCfg,
      host: '127.0.0.1',
      port: safePort,
      publicBaseUrl: trimmedUrl || null,
      forceApprovalForRemote: forceApproval,
      allowRemoteDiscard: allowDiscard,
      allowRemoteTerminal: allowTerminal,
      allowRemoteExternalIde: allowIde,
      ...overrides
    }
    await updateSettings({ remoteGateway: nextConfig })
    return nextConfig
  }

  const handleToggleGateway = async () => {
    setBusy(true)
    setError(null)
    setFeedback(null)
    try {
      if (status?.running) {
        await persistGatewayConfig({ enabled: false })
        const stopped = await transport.stopGateway()
        setStatus(stopped)
        setTicket(null)
        setFeedback('本地安全网关已停止')
      } else {
        await persistGatewayConfig({ enabled: true })
        const started = await transport.startGateway()
        setStatus(started)
        setFeedback(`本地安全网关已监听 ${started.baseUrl ?? 'http://127.0.0.1'}`)
      }
      await refreshAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveGatewayPolicy = async () => {
    setBusy(true)
    setError(null)
    setFeedback(null)
    try {
      await persistGatewayConfig()
      await refreshAll()
      await refreshTunnels()
      setFeedback('远端网关策略与入口地址已保存（若修改了端口请重启网关生效）')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCreatePairingCode = async () => {
    setError(null)
    setFeedback(null)
    try {
      if (!status?.running) {
        await persistGatewayConfig({ enabled: true })
        const started = await transport.startGateway()
        setStatus(started)
      }
      const nextTicket = await transport.createPairingCode()
      setTicket(nextTicket)
      if (showAudit) void refreshAudit()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRevokeDevice = async (device: PairedDeviceInfo) => {
    setError(null)
    setFeedback(null)
    try {
      await transport.revokePairedDevice(device.id)
      await refreshAll()
      if (showAudit) void refreshAudit()
      setFeedback(`已吊销设备「${device.name}」并即时断开其活跃连接`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCopyText = async (value: string, label: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
        setFeedback(`已复制${label}`)
      }
    } catch {
      setFeedback(`请手动复制${label}`)
    }
  }

  const activeDevices = devices.filter((d) => d.revokedAt === null)
  const revokedDevices = devices.filter((d) => d.revokedAt !== null)

  return (
    <div className="gateway-settings-box">
      <div className="section-title">
        <span>远程访问安全网关与零信任隧道（强制回环 127.0.0.1）</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button disabled={probingTunnels} onClick={() => void refreshTunnels()}>
            {probingTunnels ? '探测隧道中...' : '重新探测隧道'}
          </button>
          <button
            className={status?.running ? 'danger' : 'primary'}
            disabled={busy}
            onClick={() => void handleToggleGateway()}
          >
            {status?.running ? '停止本地网关' : '启动本地网关'}
          </button>
        </div>
      </div>

      {/* Status Bar */}
      <div className="gateway-status-strip">
        <span
          className="status-dot"
          style={{ background: status?.running ? 'var(--green)' : 'var(--text-2)' }}
        />
        <strong>{status?.running ? '网关运行中' : '网关未启动'}</strong>
        <span className="badge">
          {status?.running && status.baseUrl ? status.baseUrl : `127.0.0.1:${currentCfg.port}`}
        </span>
        <span className="badge">
          活跃 WS：{status?.activeConnections ?? 0} / {status?.maxActiveConnections ?? currentCfg.maxActiveConnections}
        </span>
        <span className="badge">已绑设备：{activeDevices.length}</span>
        {status?.hostEpochId && (
          <span className="badge" title={`Host Epoch ID: ${status.hostEpochId}`}>
            Epoch: {status.hostEpochId.slice(0, 8)}
          </span>
        )}
      </div>

      {/* Port, Public URL & Security Policy */}
      <div className="gateway-policy-grid">
        <label className="gateway-field">
          <span>回环端口（仅绑定 127.0.0.1，1024–65535）</span>
          <input
            value={portInput}
            onChange={(e) => setPortInput(e.target.value)}
            placeholder="39281"
          />
        </label>
        <label className="gateway-field">
          <span>零信任隧道入口地址（可选，用于生成手机扫码入口）</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
              value={publicBaseUrlInput}
              onChange={(e) => setPublicBaseUrlInput(e.target.value)}
              placeholder="例如 https://my-pc.tailnet.ts.net"
            />
            {tunnels?.suggestedPublicUrl && (
              <button
                type="button"
                onClick={() => setPublicBaseUrlInput(tunnels.suggestedPublicUrl ?? '')}
              >
                填入推荐地址
              </button>
            )}
          </div>
        </label>
      </div>

      <div className="gateway-checkboxes">
        <label>
          <input
            type="checkbox"
            checked={forceApproval}
            onChange={(e) => setForceApproval(e.target.checked)}
          />
          远端强制走审批（禁止远端切换 <code>auto</code> 自动执行）
        </label>
        <label>
          <input
            type="checkbox"
            checked={allowDiscard}
            onChange={(e) => setAllowDiscard(e.target.checked)}
          />
          允许远端执行回滚 / Discard / Commit（默认关闭以防误操作）
        </label>
        <label>
          <input
            type="checkbox"
            checked={allowTerminal}
            onChange={(e) => setAllowTerminal(e.target.checked)}
          />
          允许副机桌面端使用远程终端 PTY（手机端始终禁止）
        </label>
        <label>
          <input
            type="checkbox"
            checked={allowIde}
            onChange={(e) => setAllowIde(e.target.checked)}
          />
          允许远端唤起主机外部 IDE（默认关闭）
        </label>
      </div>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button disabled={busy} onClick={() => void handleSaveGatewayPolicy()}>
          保存网关策略
        </button>
        <button className="primary" disabled={busy} onClick={() => void handleCreatePairingCode()}>
          生成一次性配对码与二维码（120s）
        </button>
      </div>

      {/* Pairing Ticket + Zero-Dependency QR SVG */}
      {ticket && (
        <div className="gateway-pairing-card">
          <PairingQrGraphic payload={ticket.qrPayload} />
          <div className="gateway-pairing-meta">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="gateway-pairing-code">{formatCode(ticket.code)}</span>
              <span className="badge" style={{ color: remainingSec <= 20 ? '#fca5a5' : '#86efac' }}>
                剩余 {remainingSec}s
              </span>
              <button onClick={() => void handleCopyText(ticket.code, '配对码')}>复制配对码</button>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-1)' }}>
              入口地址：<code>{ticket.baseUrl}</code>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
              一次性有效（单次兑换或 5 次输错立即作废）；二维码仅包含入口地址与短时配对码，绝不含长期 Token。
            </div>
          </div>
        </div>
      )}

      {/* Zero-Trust Tunnel Probe Wizard */}
      <div>
        <div className="gateway-sub-title">
          零信任私网隧道探测向导（不自建公网中继 · 优先推荐 Tailscale）
        </div>
        <div className="gateway-tunnel-grid">
          {(tunnels?.providers ?? []).map((provider) => {
            const badge = providerStatusLabel(provider)
            return (
              <div key={provider.id} className="gateway-tunnel-card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="status-dot" style={{ background: badge.color }} />
                  <strong>{provider.label}</strong>
                  {provider.recommended && <span className="badge">推荐</span>}
                  <span className="badge" style={{ marginLeft: 'auto' }}>
                    {badge.text}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{provider.message}</div>
                {provider.publicUrl && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
                    <code className="ellipsis">{provider.publicUrl}</code>
                    <button
                      className="ghost"
                      style={{ fontSize: 11 }}
                      onClick={() => setPublicBaseUrlInput(provider.publicUrl ?? '')}
                    >
                      采用
                    </button>
                  </div>
                )}
                <div className="gateway-cmd-row">
                  <code className="ellipsis" title={provider.suggestedCommand}>
                    {provider.suggestedCommand}
                  </code>
                  <button
                    className="ghost"
                    style={{ fontSize: 11, flexShrink: 0 }}
                    onClick={() => void handleCopyText(provider.suggestedCommand, `${provider.label} 启动命令`)}
                  >
                    复制命令
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Paired Devices & Instant Revocation */}
      <div>
        <div className="gateway-sub-title">已配对设备管理（吊销将即时踢断活跃 WebSocket）</div>
        {activeDevices.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-2)' }}>暂无已配对设备。</div>
        ) : (
          <div className="gateway-device-list">
            {activeDevices.map((dev) => (
              <div key={dev.id} className="gateway-device-row">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <strong>{dev.name}</strong>
                    <span className="badge">{dev.deviceKind}</span>
                    <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                      {dev.tokenPrefix}…
                    </span>
                    {dev.activeConnections > 0 && (
                      <span className="badge" style={{ color: '#86efac' }}>
                        在线 ({dev.activeConnections})
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                    最近活跃：{formatTime(dev.lastSeenAt)} · 来源：{dev.lastRemoteAddr ?? '未知'}
                  </div>
                </div>
                <button className="danger" onClick={() => void handleRevokeDevice(dev)}>
                  一键吊销
                </button>
              </div>
            ))}
          </div>
        )}
        {revokedDevices.length > 0 && (
          <div style={{ fontSize: 11.5, color: 'var(--text-2)', marginTop: 6 }}>
            已吊销历史记录：{revokedDevices.length} 台（保留用于审计溯源）
          </div>
        )}
      </div>

      {/* Audit Logs */}
      <div>
        <button
          className="ghost"
          style={{ fontSize: 12, padding: 0 }}
          onClick={() => setShowAudit((v) => !v)}
        >
          {showAudit ? '▾ 收起最近远端操作审计日志' : '▸ 查看最近远端操作审计日志（脱敏 · 零明文 Token）'}
        </button>
        {showAudit && (
          <div className="gateway-audit-list">
            {auditLogs.length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>暂无远端审计记录。</div>
            ) : (
              auditLogs.map((entry, idx) => (
                <div key={`${entry.ts}-${idx}`} className="gateway-audit-row">
                  <span style={{ color: entry.allowed ? '#86efac' : '#fca5a5' }}>
                    {entry.allowed ? 'ALLOW' : 'DENY'}
                  </span>
                  <code>{entry.event}</code>
                  {entry.method && <code>{entry.method}</code>}
                  {entry.level && <span className="badge">{entry.level}</span>}
                  {entry.reason && <span style={{ color: 'var(--text-2)' }}>{entry.reason}</span>}
                  <span style={{ marginLeft: 'auto', color: 'var(--text-2)' }}>
                    {formatTime(entry.ts)}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {error && <div className="gateway-error-box">{error}</div>}
      {feedback && <div style={{ color: '#86efac', fontSize: 12 }}>{feedback}</div>}
    </div>
  )
}
