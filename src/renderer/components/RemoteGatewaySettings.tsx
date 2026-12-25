import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/11-plugins-usage-remote.css'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Network,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  Smartphone,
  Terminal,
  Wifi,
  X
} from 'lucide-react'
import type {
  LanNetworkInterface,
  LanTlsConfig,
  PairedDeviceInfo,
  PairingAllowedKind,
  PairingTicketView,
  RemoteAuditEntry,
  RemoteDeviceKind,
  RemoteGatewayConfig,
  RemoteGatewayStatus,
  TunnelProbeResult,
  TunnelProviderInfo
} from '@shared/gateway'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import { encodeQrMatrix } from '../utils/qrSvg'
import {
  buildGatewayDraftFromConfig,
  countGatewayDraftChanges,
  DEFAULT_REMOTE_GATEWAY_UI_CONFIG,
  filterAuditLogs,
  isGatewayDraftDirty,
  isLoopbackUrl,
  MAX_GATEWAY_PORT,
  MIN_GATEWAY_PORT,
  rewriteTunnelCommandPort,
  validateGatewayExtraAllowedOriginsInput,
  validateGatewayPortInput,
  validateGatewayPublicUrlInput,
  type AuditLogFilter,
  type GatewayDraftSnapshot
} from '../utils/settingsHelpers'
import { useOptionalSettingsDraft } from './settings/SettingsDraftContext'

const DEFAULT_LAN_TLS_UI_CONFIG: LanTlsConfig = {
  enabled: false,
  port: 39282,
  bindHost: ''
}

const REMOTE_DEVICE_KIND_LABELS: Record<RemoteDeviceKind, string> = {
  'mobile-pwa': '手机 PWA',
  'mobile-android': 'Android 客户端',
  'remote-desktop': '副机桌面端'
}

type PairingQrMode = 'entry-url' | 'one-step-json'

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
  if (info.exposure === 'private-tailnet') {
    return {
      text: '私网',
      color: 'var(--tone-success-text)',
      title: '仅同 Tailnet 内已授权设备可访问'
    }
  }
  if (info.exposure === 'private-p2p') {
    return {
      text: 'P2P 私网',
      color: 'var(--tone-success-text)',
      title: '仅同 EasyTier 加密虚拟网内节点可访问，支持纯 IPv4 P2P 打洞直连'
    }
  }
  if (info.exposure === 'self-hosted-https') {
    return {
      text: '自托管 HTTPS',
      color: 'var(--accent)',
      title: '自建反向代理与自动化 TLS 证书（例如 IPv6 直连 + DNS-01 续期）'
    }
  }
  if (info.exposure === 'public-funnel') {
    return {
      text: '公网 Funnel',
      color: 'var(--tone-danger-text)',
      title: '该端口已开启 Tailscale Funnel（面向公网开放），非私网入口；已禁止自动推荐'
    }
  }
  if (info.exposure === 'temporary-public') {
    return {
      text: '临时公网',
      color: 'var(--tone-warn-text)',
      title: 'Quick Tunnel 会创建临时公网入口，非零信任私网；仅建议用于临时测试'
    }
  }
  return null
}

function buildEffectiveCapabilityPills(
  cfg: RemoteGatewayConfig,
  kind: PairingAllowedKind
): Array<{ label: string; tone: 'neutral' | 'ok' | 'warn' }> {
  const pills: Array<{ label: string; tone: 'neutral' | 'ok' | 'warn' }> = []
  if (cfg.forceApprovalForRemote) {
    pills.push({ label: '强制审批', tone: 'neutral' })
  } else if (cfg.allowRemoteTurbo) {
    pills.push({ label: '完全权限 (turbo)', tone: 'warn' })
  } else {
    pills.push({ label: '自动执行 (auto)', tone: 'ok' })
  }
  const hasTerminal =
    kind === 'remote-desktop'
      ? cfg.allowRemoteTerminal === true
      : cfg.allowRemoteMobileTerminal === true
  pills.push({ label: hasTerminal ? '允许终端 PTY' : '不含终端', tone: hasTerminal ? 'warn' : 'neutral' })
  if (cfg.allowRemoteQuickEdit) pills.push({ label: '文件轻编辑', tone: 'ok' })
  if (cfg.allowRemoteWorktree) pills.push({ label: 'Worktree 创建/绑定', tone: 'ok' })
  if (cfg.allowRemoteDiscard) pills.push({ label: '回滚/Commit', tone: 'warn' })
  if (cfg.allowRemoteExternalIde) pills.push({ label: '外部 IDE', tone: 'ok' })
  return pills
}

const PairingQrGraphic: React.FC<{ payload: string; size?: number; maxVersion?: number }> = ({
  payload,
  size = 168,
  maxVersion = 10
}) => {
  const qr = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(payload, maxVersion)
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
  }, [payload, maxVersion])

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

export interface RemoteGatewaySettingsProps {
  onDirtyChange?: (dirty: boolean) => void
}

export const RemoteGatewaySettings: React.FC<RemoteGatewaySettingsProps> = ({ onDirtyChange }) => {
  const settings = useWorkspaceStore((s) => s.settings)
  const updateSettings = useWorkspaceStore((s) => s.updateSettings)
  const isRemoteMode = useRemoteCapabilities().isRemote
  const draftCtx = useOptionalSettingsDraft()

  const currentCfg: RemoteGatewayConfig =
    settings?.remoteGateway ?? DEFAULT_REMOTE_GATEWAY_UI_CONFIG

  // Fallback local draft when rendered standalone outside SettingsDraftProvider (e.g. unit tests)
  const [localDraft, setLocalDraft] = useState<Required<GatewayDraftSnapshot>>(() =>
    buildGatewayDraftFromConfig(currentCfg)
  )
  const prevCfgRef = useRef<RemoteGatewayConfig>(currentCfg)

  useEffect(() => {
    if (draftCtx) return
    const prev = prevCfgRef.current
    prevCfgRef.current = currentCfg
    if (prev === currentCfg) return
    const prevSnap = buildGatewayDraftFromConfig(prev)
    const nextSnap = buildGatewayDraftFromConfig(currentCfg)
    setLocalDraft((cur) => {
      let changed = false
      const merged: Required<GatewayDraftSnapshot> = { ...cur }
      const keys = Object.keys(nextSnap) as Array<keyof Required<GatewayDraftSnapshot>>
      for (const k of keys) {
        if (prevSnap[k] !== nextSnap[k] && cur[k] === prevSnap[k]) {
          ;(merged as Record<string, unknown>)[k] = nextSnap[k]
          changed = true
        }
      }
      return changed ? merged : cur
    })
  }, [draftCtx, currentCfg])

  const gwDraft: Required<GatewayDraftSnapshot> = draftCtx
    ? draftCtx.remoteGatewayDraft
    : localDraft

  const patchGwDraft = useCallback(
    (
      patch:
        | Partial<Required<GatewayDraftSnapshot>>
        | ((prev: Required<GatewayDraftSnapshot>) => Required<GatewayDraftSnapshot>)
    ) => {
      if (draftCtx) {
        draftCtx.patchRemoteGatewayDraft(patch)
      } else {
        setLocalDraft((prev) => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }))
      }
    },
    [draftCtx]
  )

  const resetGwDraft = useCallback(() => {
    if (draftCtx) {
      draftCtx.resetRemoteGatewayDraft()
    } else {
      prevCfgRef.current = currentCfg
      setLocalDraft(buildGatewayDraftFromConfig(currentCfg))
    }
    setError(null)
    setFeedback(null)
  }, [draftCtx, currentCfg])

  const [status, setStatus] = useState<RemoteGatewayStatus | null>(null)
  const [tunnels, setTunnels] = useState<TunnelProbeResult | null>(null)
  const [devices, setDevices] = useState<PairedDeviceInfo[]>([])
  const [showRevokedDevices, setShowRevokedDevices] = useState(false)
  const [auditLogs, setAuditLogs] = useState<RemoteAuditEntry[]>([])
  const [auditFilter, setAuditFilter] = useState<AuditLogFilter>('all')
  const [refreshingAudit, setRefreshingAudit] = useState(false)
  const [showAudit, setShowAudit] = useState(false)
  const [ticket, setTicket] = useState<PairingTicketView | null>(null)
  const [qrMode, setQrMode] = useState<PairingQrMode>('entry-url')
  const [pairingAllowedKind, setPairingAllowedKind] = useState<PairingAllowedKind>('mobile')
  const [remainingSec, setRemainingSec] = useState(0)
  const [lanInterfaces, setLanInterfaces] = useState<LanNetworkInterface[]>([])
  const [lanExpanded, setLanExpanded] = useState<boolean>(
    () => Boolean(currentCfg.lanTls?.enabled) || Boolean(gwDraft.lanTlsEnabled)
  )
  const [rotatingCert, setRotatingCert] = useState(false)
  const [expandedTunnelCmds, setExpandedTunnelCmds] = useState<Record<string, boolean>>({})
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [busy, setBusy] = useState(false)
  const [probingTunnels, setProbingTunnels] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const actionInFlightRef = useRef(false)
  const refreshSeqRef = useRef(0)
  const tunnelSeqRef = useRef(0)
  const auditSeqRef = useRef(0)
  const prevKeepAwakeRef = useRef<boolean | undefined>(currentCfg.keepAwakeWhileRunning)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      refreshSeqRef.current += 1
      tunnelSeqRef.current += 1
      auditSeqRef.current += 1
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
      if (!draftCtx) {
        onDirtyChange?.(false)
      }
    }
  }, [draftCtx, onDirtyChange])

  const portValidation = useMemo(() => validateGatewayPortInput(gwDraft.portInput), [gwDraft.portInput])
  const publicUrlValidation = useMemo(
    () => validateGatewayPublicUrlInput(gwDraft.publicBaseUrlInput),
    [gwDraft.publicBaseUrlInput]
  )
  const extraOriginsValidation = useMemo(
    () => validateGatewayExtraAllowedOriginsInput(gwDraft.extraAllowedOriginsInput),
    [gwDraft.extraAllowedOriginsInput]
  )
  const lanTlsPortValidation = useMemo(() => {
    const check = validateGatewayPortInput(gwDraft.lanTlsPortInput)
    if (!check.valid) return check
    if (portValidation.valid && portValidation.port !== null && check.port === portValidation.port) {
      return {
        valid: false,
        port: null,
        error: `局域网 TLS 端口不可与主回环端口（${portValidation.port}）相同。`
      }
    }
    return check
  }, [gwDraft.lanTlsPortInput, portValidation.valid, portValidation.port])

  // Auto-expand LAN TLS section if enabled or has validation error / runtime error
  useEffect(() => {
    if (gwDraft.lanTlsEnabled && !lanTlsPortValidation.valid) {
      setLanExpanded(true)
    }
  }, [gwDraft.lanTlsEnabled, lanTlsPortValidation.valid])

  useEffect(() => {
    if (status?.lanTls?.running || status?.lanTls?.lastError) {
      setLanExpanded(true)
    }
  }, [status?.lanTls?.running, status?.lanTls?.lastError])

  const dirtyCount = useMemo(() => {
    if (isRemoteMode) return 0
    return countGatewayDraftChanges(currentCfg, gwDraft)
  }, [isRemoteMode, currentCfg, gwDraft])

  const isGatewayDirty = useMemo(() => {
    if (isRemoteMode) return false
    return isGatewayDraftDirty(currentCfg, gwDraft)
  }, [isRemoteMode, currentCfg, gwDraft])

  useEffect(() => {
    if (!draftCtx) {
      onDirtyChange?.(isGatewayDirty)
    }
  }, [draftCtx, isGatewayDirty, onDirtyChange])

  const isConfigValid =
    portValidation.valid &&
    publicUrlValidation.valid &&
    extraOriginsValidation.valid &&
    (!gwDraft.lanTlsEnabled || lanTlsPortValidation.valid)

  const draftPortDiffersFromRunning = Boolean(
    status?.running &&
      status.port !== null &&
      portValidation.valid &&
      portValidation.port !== null &&
      status.port !== portValidation.port
  )

  const persistedPortDiffersFromRunning = Boolean(
    status?.running && status.port !== null && status.port !== currentCfg.port
  )

  const refreshAll = useCallback(async () => {
    if (isRemoteMode) return
    const reqSeq = ++refreshSeqRef.current
    try {
      const [nextStatus, nextDevices, nextIfaces] = await Promise.all([
        transport.getGatewayStatus(),
        transport.listPairedDevices(),
        transport.listLanInterfaces()
      ])
      if (!mountedRef.current || reqSeq !== refreshSeqRef.current) return
      setStatus(nextStatus)
      setDevices(nextDevices)
      setLanInterfaces(nextIfaces)
    } catch (err) {
      if (!mountedRef.current || reqSeq !== refreshSeqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [isRemoteMode])

  const refreshTunnels = useCallback(async () => {
    if (isRemoteMode) return
    const reqSeq = ++tunnelSeqRef.current
    setProbingTunnels(true)
    try {
      const res = await transport.probeTunnels()
      if (!mountedRef.current || reqSeq !== tunnelSeqRef.current) return
      setTunnels(res)
    } catch (err) {
      if (!mountedRef.current || reqSeq !== tunnelSeqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqSeq === tunnelSeqRef.current) {
        setProbingTunnels(false)
      }
    }
  }, [isRemoteMode])

  const refreshAudit = useCallback(async () => {
    if (isRemoteMode) return
    const reqSeq = ++auditSeqRef.current
    setRefreshingAudit(true)
    try {
      const logs = await transport.listRemoteAuditLogs(50)
      if (!mountedRef.current || reqSeq !== auditSeqRef.current) return
      setAuditLogs(logs)
    } catch {
      // Ignore transient audit read error
    } finally {
      if (mountedRef.current && reqSeq === auditSeqRef.current) {
        setRefreshingAudit(false)
      }
    }
  }, [isRemoteMode])

  useEffect(() => {
    if (isRemoteMode) return
    prevKeepAwakeRef.current = currentCfg.keepAwakeWhileRunning
    void refreshAll()
    void refreshTunnels()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keepAwake change is handled separately without double-firing on mount
  }, [isRemoteMode, refreshAll, refreshTunnels])

  useEffect(() => {
    if (isRemoteMode) return
    if (prevKeepAwakeRef.current === currentCfg.keepAwakeWhileRunning) return
    prevKeepAwakeRef.current = currentCfg.keepAwakeWhileRunning
    void refreshAll()
  }, [isRemoteMode, currentCfg.keepAwakeWhileRunning, refreshAll])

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
    }
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [ticket])

  const filteredAuditLogs = useMemo(
    () => filterAuditLogs(auditLogs, auditFilter),
    [auditLogs, auditFilter]
  )
  const allowAuditCount = useMemo(
    () => auditLogs.filter((entry) => entry.allowed).length,
    [auditLogs]
  )
  const denyAuditCount = auditLogs.length - allowAuditCount
  const effectiveCapabilityPills = useMemo(
    () => buildEffectiveCapabilityPills(currentCfg, pairingAllowedKind),
    [currentCfg, pairingAllowedKind]
  )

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

  const persistGatewayDraft = async (
    overrides?: Partial<RemoteGatewayConfig>
  ): Promise<RemoteGatewayConfig | null> => {
    setError(null)
    const portCheck = validateGatewayPortInput(gwDraft.portInput)
    if (!portCheck.valid || portCheck.port === null) {
      setError(portCheck.error ?? `端口须为 ${MIN_GATEWAY_PORT}–${MAX_GATEWAY_PORT} 之间的整数。`)
      return null
    }
    const urlCheck = validateGatewayPublicUrlInput(gwDraft.publicBaseUrlInput)
    if (!urlCheck.valid) {
      setError(urlCheck.error ?? '零信任隧道入口地址格式无效。')
      return null
    }
    const extraOriginsCheck = validateGatewayExtraAllowedOriginsInput(gwDraft.extraAllowedOriginsInput)
    if (!extraOriginsCheck.valid) {
      setError(extraOriginsCheck.error ?? '额外允许的浏览器来源格式无效。')
      return null
    }
    const lanPortCheck = validateGatewayPortInput(gwDraft.lanTlsPortInput)
    if (gwDraft.lanTlsEnabled && (!lanPortCheck.valid || lanPortCheck.port === null)) {
      setLanExpanded(true)
      setError(
        lanPortCheck.error ?? `局域网 TLS 端口须为 ${MIN_GATEWAY_PORT}–${MAX_GATEWAY_PORT} 之间的整数。`
      )
      return null
    }
    if (gwDraft.lanTlsEnabled && lanPortCheck.port === portCheck.port) {
      setLanExpanded(true)
      setError(`局域网 TLS 端口不可与主回环端口（${portCheck.port}）相同。`)
      return null
    }
    const resolvedLanPort =
      lanPortCheck.valid && lanPortCheck.port !== null && lanPortCheck.port !== portCheck.port
        ? lanPortCheck.port
        : portCheck.port === DEFAULT_LAN_TLS_UI_CONFIG.port
          ? DEFAULT_LAN_TLS_UI_CONFIG.port + 1
          : DEFAULT_LAN_TLS_UI_CONFIG.port
    const nextForceApproval = gwDraft.forceApproval
    const nextConfig: RemoteGatewayConfig = {
      ...currentCfg,
      host: '127.0.0.1',
      port: portCheck.port,
      publicBaseUrl: urlCheck.normalized,
      extraAllowedOrigins: extraOriginsCheck.normalized,
      forceApprovalForRemote: nextForceApproval,
      allowRemoteTurbo: nextForceApproval ? false : gwDraft.allowTurbo === true,
      allowRemoteDiscard: gwDraft.allowDiscard,
      allowRemoteTerminal: gwDraft.allowTerminal,
      allowRemoteMobileTerminal: gwDraft.allowMobileTerminal === true,
      allowRemoteQuickEdit: gwDraft.allowQuickEdit === true,
      allowRemoteWorktree: gwDraft.allowWorktree === true,
      allowRemoteExternalIde: gwDraft.allowIde,
      keepAwakeWhileRunning: gwDraft.keepAwakeWhileRunning,
      notifyOnNewDevice: gwDraft.notifyOnNewDevice,
      lanTls: {
        enabled: gwDraft.lanTlsEnabled,
        port: resolvedLanPort,
        bindHost: gwDraft.lanTlsBindHost.trim()
      },
      ...overrides
    }
    await updateSettings({ remoteGateway: nextConfig })
    return nextConfig
  }

  /**
   * Starts or stops the local gateway strictly using PERSISTED config (never implicitly commits unsaved form drafts).
   */
  const handleToggleGateway = async () => {
    if (busy || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setError(null)
    setFeedback(null)

    try {
      const isCurrentlyRunning = Boolean(status?.running)
      if (isCurrentlyRunning) {
        const activeWs = status?.activeConnections ?? 0
        const confirmed = await confirmAction({
          title: '停止本地远程安全网关',
          message:
            '停止本地网关后，所有远程连接的手机客户端（PWA / Android）与副机桌面端都将立即断开。',
          details: [
            activeWs > 0
              ? `当前有 ${activeWs} 个活跃 WebSocket 远程连接将被强制中断。`
              : '当前无活跃远程连接。',
            `监听地址：${status?.baseUrl ?? `http://127.0.0.1:${currentCfg.port}`}`
          ],
          confirmLabel: '确认停止网关',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return
      }

      setBusy(true)
      if (isCurrentlyRunning) {
        const stopped = await transport.stopGateway()
        if (!stopped.running) {
          await updateSettings({
            remoteGateway: {
              ...currentCfg,
              enabled: false
            }
          })
        }
        if (!mountedRef.current) return
        setStatus(stopped)
        if (!stopped.running) {
          setTicket(null)
          setQrMode('entry-url')
          setFeedback('本地安全网关已停止')
        } else {
          setError(stopped.lastError ?? '停止本地安全网关失败，网关仍在运行。')
        }
      } else {
        const started = await transport.startGateway()
        if (started.running) {
          await updateSettings({
            remoteGateway: {
              ...currentCfg,
              enabled: true
            }
          })
        }
        if (!mountedRef.current) return
        setStatus(started)
        if (started.running) {
          if (started.lanTls?.lastError) {
            setError(`本地网关已启动，但 LAN TLS 未启动：${started.lanTls.lastError}`)
          } else {
            setFeedback(
              isGatewayDirty
                ? `本地网关已按已保存配置启动（${started.baseUrl ?? 'http://127.0.0.1'}）；表单仍有未保存修改，如需生效请点击下方保存。`
                : `本地安全网关已监听 ${started.baseUrl ?? 'http://127.0.0.1'}`
            )
          }
        } else {
          setError(started.lastError ?? '本地安全网关未能启动，请检查端口占用后重试。')
        }
      }
      await refreshAll()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  /**
   * Restarts a running gateway to apply a persisted port change.
   */
  const handleRestartGateway = async (cfgToUse: RemoteGatewayConfig = currentCfg) => {
    const activeWs = status?.activeConnections ?? 0
    if (activeWs > 0) {
      const confirmed = await confirmAction({
        title: '重启本地网关以切换端口',
        message: `重启网关将短暂断开当前 ${activeWs} 个活跃远程连接，并切换监听端口至 ${cfgToUse.port}。`,
        confirmLabel: '确认重启',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return false
    }
    await transport.stopGateway()
    const restarted = await transport.startGateway()
    if (restarted.running) {
      await updateSettings({
        remoteGateway: {
          ...cfgToUse,
          enabled: true
        }
      })
    }
    if (!mountedRef.current) return restarted.running
    setStatus(restarted)
    setTicket(null)
    setQrMode('entry-url')
    if (restarted.running) {
      if (restarted.lanTls?.lastError) {
        setError(`网关已重启至端口 ${restarted.port}，但 LAN TLS 启动失败：${restarted.lanTls.lastError}`)
      } else {
        setFeedback(`本地网关已重启并监听 ${restarted.baseUrl ?? `http://127.0.0.1:${cfgToUse.port}`}`)
      }
      return true
    }
    setError(restarted.lastError ?? '重启网关失败，请检查新端口是否被占用。')
    return false
  }

  const handleSaveGatewayPolicy = async (mode: 'save' | 'save-and-start' | 'save-and-restart' = 'save') => {
    if (busy || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setBusy(true)
    setError(null)
    setFeedback(null)
    try {
      const saved = await persistGatewayDraft()
      if (!saved || !mountedRef.current) return

      if (mode === 'save-and-start' && !status?.running) {
        const started = await transport.startGateway()
        if (started.running) {
          await updateSettings({
            remoteGateway: {
              ...saved,
              enabled: true
            }
          })
        }
        if (!mountedRef.current) return
        setStatus(started)
        await refreshAll()
        await refreshTunnels()
        if (mountedRef.current) {
          if (!started.running) {
            setError(`配置已保存，但启动网关失败：${started.lastError ?? '请检查端口占用'}`)
          } else if (started.lanTls?.lastError) {
            setError(`配置已保存且主网关已启动，但 LAN TLS 未启动：${started.lanTls.lastError}`)
          } else {
            setFeedback(`配置已保存，本地安全网关已监听 ${started.baseUrl ?? `http://127.0.0.1:${saved.port}`}`)
          }
        }
        return
      }

      if (mode === 'save-and-restart' && status?.running) {
        await handleRestartGateway(saved)
        await refreshAll()
        await refreshTunnels()
        return
      }

      const synced = await transport.startGateway({ onlyIfRunning: true })
      if (!mountedRef.current) return
      setStatus(synced)
      await refreshAll()
      await refreshTunnels()
      if (mountedRef.current) {
        if (synced.lanTls?.lastError) {
          setError(`配置已保存，但 LAN TLS 未启动：${synced.lanTls.lastError}`)
        } else if (synced.running && synced.port !== null && synced.port !== saved.port) {
          setFeedback(
            `配置已保存；当前网关仍在监听 ${synced.port}，请点击顶部「重启网关」切换到端口 ${saved.port}`
          )
        } else if (synced.running) {
          setFeedback('配置已保存并实时应用到已连接的远程设备')
        } else {
          setFeedback('网关配置已保存')
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleRestartFromHero = async () => {
    if (busy || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setBusy(true)
    setError(null)
    setFeedback(null)
    try {
      await handleRestartGateway(currentCfg)
      await refreshAll()
      await refreshTunnels()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  /**
   * Generates a pairing ticket strictly using the currently running / persisted gateway configuration.
   * Never implicitly commits unsaved draft permission toggles.
   */
  const handleCreatePairingCode = async () => {
    if (busy || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setBusy(true)
    setError(null)
    setFeedback(null)
    try {
      if (!status?.running) {
        const started = await transport.startGateway()
        if (started.running) {
          await updateSettings({
            remoteGateway: {
              ...currentCfg,
              enabled: true
            }
          })
        }
        if (!mountedRef.current) return
        setStatus(started)
        if (!started.running) {
          setError(started.lastError ?? '本地安全网关启动失败，无法生成配对码。')
          return
        }
      }
      const nextTicket = await transport.createPairingCode({ allowedKind: pairingAllowedKind })
      if (!mountedRef.current) return
      setTicket(nextTicket)
      setQrMode('entry-url')
      await refreshAll()
      if (showAudit && mountedRef.current) void refreshAudit()
      if (mountedRef.current && isGatewayDirty) {
        setFeedback('已使用当前已保存的网关策略生成配对码（表单中未保存的更改尚未生效）')
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleRotateLanTlsCert = async () => {
    if (busy || rotatingCert || actionInFlightRef.current) return
    actionInFlightRef.current = true
    try {
      const confirmed = await confirmAction({
        title: '轮换局域网 TLS 自签证书',
        message: '确定重新生成局域网直连 TLS 证书与私钥吗？',
        details: [
          '轮换后当前正在通过局域网 TLS 连接的设备将被立即断开，监听器会自动使用新证书重启，并作废尚未兑换的配对码。',
          '所有已绑定旧证书指纹（SPKI Pin）的 Android 客户端需在主机端重新生成配对码并扫码。',
          '注意：轮换证书不会自动吊销已配对设备的长期 Token；若怀疑私钥泄露，请同步在下方设备列表中吊销对应设备。'
        ],
        confirmLabel: '确认轮换证书',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return
      setRotatingCert(true)
      setError(null)
      setFeedback(null)
      const nextStatus = await transport.rotateLanTlsCert()
      if (!mountedRef.current) return
      setStatus(nextStatus)
      setTicket(null)
      setQrMode('entry-url')
      setFeedback('已轮换局域网 TLS 证书并重启 LAN 监听（旧设备需重新扫码）')
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setRotatingCert(false)
      }
    }
  }

  const handleRevokeDevice = async (device: PairedDeviceInfo) => {
    if (busy || actionInFlightRef.current) return
    actionInFlightRef.current = true
    try {
      const confirmed = await confirmAction({
        title: '吊销已配对设备',
        message: `确定吊销设备「${device.name}」的远端访问凭据吗？`,
        details: [
          `设备类型：${REMOTE_DEVICE_KIND_LABELS[device.deviceKind]} (${device.deviceKind}) · Token 前缀：${device.tokenPrefix}…`,
          device.activeConnections > 0
            ? `将立即踢断该设备的 ${device.activeConnections} 个活跃连接。`
            : '吊销后该设备需重新生成一次性配对码方可连接。'
        ],
        confirmLabel: '确认吊销',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return

      setBusy(true)
      setError(null)
      setFeedback(null)
      await transport.revokePairedDevice(device.id)
      await refreshAll()
      if (!mountedRef.current) return
      if (showAudit) void refreshAudit()
      setFeedback(`已吊销设备「${device.name}」并即时断开其活跃连接`)
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleConfigureTailscaleServe = async () => {
    if (busy || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setBusy(true)
    setError(null)
    setFeedback(null)
    try {
      if (
        status?.running &&
        portValidation.port !== null &&
        status.port !== null &&
        status.port !== portValidation.port
      ) {
        setError(
          `当前网关仍在监听 ${status.port}，而输入框端口为 ${portValidation.port}。请先保存并重启本地网关切换到新端口，再执行一键配置。`
        )
        return
      }
      if (!status?.running) {
        const started = await transport.startGateway()
        if (started.running) {
          await updateSettings({
            remoteGateway: {
              ...currentCfg,
              enabled: true
            }
          })
        }
        if (!mountedRef.current) return
        setStatus(started)
        if (!started.running) {
          setError(started.lastError ?? '本地安全网关启动失败，无法配置 Tailscale Serve。')
          return
        }
      }
      const res = await transport.configureTailscaleServe()
      if (!mountedRef.current) return
      if (res.ok && res.verified && res.publicUrl) {
        patchGwDraft({ publicBaseUrlInput: res.publicUrl })
        setFeedback(`${res.message} 已自动更新入口地址。`)
      } else if (res.ok) {
        setFeedback(res.message)
      } else {
        setError(res.message)
      }
      await refreshAll()
      await refreshTunnels()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleRemoveTailscaleServe = async () => {
    if (busy || actionInFlightRef.current) return
    actionInFlightRef.current = true
    try {
      const confirmed = await confirmAction({
        title: '撤销 Patchbay 的 Tailscale Serve 转发',
        message: '确定移除指向当前 Patchbay 网关的 Tailscale Serve 转发路由吗？',
        details: [
          '仅移除指向当前回环端口的根路径（/）路由，不会执行全局 serve reset，也不会影响你在 Tailscale 上配置的其他服务。',
          '撤销后，外部设备将无法再通过该 Tailscale HTTPS 地址访问本机网关。'
        ],
        confirmLabel: '确认撤销转发',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return

      setBusy(true)
      setError(null)
      setFeedback(null)
      const res = await transport.removeTailscaleServe()
      if (!mountedRef.current) return
      const removedList = res.removedUrls ?? (res.removedUrl ? [res.removedUrl] : [])
      const currentDraftUrl = gwDraft.publicBaseUrlInput.trim().replace(/\/+$/, '')
      if (currentDraftUrl && removedList.includes(currentDraftUrl)) {
        patchGwDraft({ publicBaseUrlInput: '' })
      }
      if (res.ok) {
        setFeedback(res.message)
      } else {
        setError(res.message)
      }
      await refreshAll()
      await refreshTunnels()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleCopyText = async (value: string, label: string, key: string) => {
    const ok = await copyToClipboard(value)
    if (ok) {
      setCopiedKey(key)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopiedKey(null)
      }, 1800)
      setFeedback(`已复制${label}`)
    } else {
      setFeedback(`剪贴板写入受限，请手动复制${label}`)
    }
  }

  const activeDevices = devices.filter((d) => d.revokedAt === null)
  const revokedDevices = devices.filter((d) => d.revokedAt !== null)
  const isTicketExpired = Boolean(ticket && remainingSec <= 0)
  const ticketIsLoopback = Boolean(ticket && isLoopbackUrl(ticket.baseUrl))
  const previewPort =
    portValidation.valid && portValidation.port !== null
      ? portValidation.port
      : tunnels?.gatewayPort ?? currentCfg.port

  return (
    <div className="gateway-settings-layout">
      {/* Top Sticky Dismissible Feedback / Error Banner */}
      {(error || feedback) && (
        <div
          className={`gateway-sticky-notice ${error ? 'error' : 'success'}`}
          role={error ? 'alert' : 'status'}
        >
          <div className="gateway-sticky-notice-copy">
            {error ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
            <span>{error ?? feedback}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭通知"
            onClick={() => {
              setError(null)
              setFeedback(null)
            }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* CARD 1: Gateway Runtime Status & Start/Stop Hero */}
      <section className="gateway-card gateway-hero-card" aria-label="本地安全网关运行状态">
        <div className="gateway-hero-top">
          <div className="gateway-hero-heading">
            <span
              className={`gateway-hero-dot ${status?.running ? 'is-running' : 'is-stopped'}`}
              aria-hidden="true"
            />
            <div className="gateway-hero-title-group">
              <div className="gateway-hero-title-row">
                <strong>{status?.running ? '本地安全网关运行中' : '本地安全网关未启动'}</strong>
                <span className="badge">强制回环 127.0.0.1</span>
                {currentCfg.enabled && !status?.running && (
                  <span className="badge" title="应用下次启动时将尝试自动拉起网关">
                    下次启动自启
                  </span>
                )}
              </div>
              <div className="gateway-hero-metrics">
                <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                  {status?.running && status.baseUrl
                    ? status.baseUrl
                    : `127.0.0.1:${currentCfg.port}`}
                </span>
                <span className="badge">
                  活跃 WS：{status?.activeConnections ?? 0} /{' '}
                  {status?.maxActiveConnections ?? currentCfg.maxActiveConnections}
                </span>
                <span className="badge">已绑设备：{activeDevices.length}</span>
                {(() => {
                  const awakeEnabled = currentCfg.keepAwakeWhileRunning === true
                  const awakeActive =
                    status?.keepAwakeActive ?? Boolean(status?.running && awakeEnabled)
                  if (awakeActive) {
                    return (
                      <span
                        className="badge"
                        style={{ color: 'var(--tone-success-text)' }}
                        title="已激活系统防休眠（prevent-app-suspension），允许息屏但阻止主机自动睡眠断联"
                      >
                        防休眠：生效中
                      </span>
                    )
                  }
                  if (awakeEnabled) {
                    return (
                      <span
                        className="badge"
                        style={{ color: 'var(--tone-warn-text)' }}
                        title="已开启防休眠开关，本地网关启动后自动生效"
                      >
                        防休眠：待启动
                      </span>
                    )
                  }
                  return (
                    <span className="badge" title="未开启远程防休眠守护">
                      防休眠：未开启
                    </span>
                  )
                })()}
                {status?.hostEpochId && (
                  <span className="badge" title={`Host Epoch ID: ${status.hostEpochId}`}>
                    Epoch: {status.hostEpochId.slice(0, 8)}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="gateway-hero-actions">
            {persistedPortDiffersFromRunning && (
              <button
                type="button"
                disabled={busy}
                title={`当前监听 ${status?.port}，点击重启以切换到已保存端口 ${currentCfg.port}`}
                onClick={() => void handleRestartFromHero()}
              >
                <RefreshCw size={12} className={busy ? 'spin' : undefined} />
                重启切换端口
              </button>
            )}
            <button
              type="button"
              className={status?.running ? 'danger' : 'primary'}
              disabled={busy}
              onClick={() => void handleToggleGateway()}
            >
              <Power size={13} />
              {status?.running ? '停止本地网关' : '启动本地网关'}
            </button>
          </div>
        </div>
      </section>

      {/* CARD 2: Network Entry & Remote Permission Policy (with dedicated Save Bar) */}
      <section className="gateway-card" aria-label="网络入口与远端安全策略">
        <div className="gateway-card-header">
          <div className="gateway-card-title">
            <Shield size={14} />
            <span>网络入口与远端权限策略</span>
          </div>
          {isGatewayDirty ? (
            <span className="badge settings-dirty-badge">有 {dirtyCount} 项未保存修改</span>
          ) : (
            <span className="badge">已同步保存</span>
          )}
        </div>

        {/* Network Entry Inputs */}
        <div className="gateway-policy-grid">
          <label className="gateway-field">
            <span className="gateway-field-label">
              <span>回环端口</span>
              <span className="gateway-field-hint">
                127.0.0.1 · {MIN_GATEWAY_PORT}–{MAX_GATEWAY_PORT}
              </span>
            </span>
            <input
              type="number"
              min={MIN_GATEWAY_PORT}
              max={MAX_GATEWAY_PORT}
              step={1}
              className={!portValidation.valid ? 'input-invalid' : undefined}
              style={{ fontFamily: 'var(--mono)' }}
              value={gwDraft.portInput}
              onChange={(e) => patchGwDraft({ portInput: e.target.value })}
              placeholder="39281"
            />
            {!portValidation.valid && (
              <span className="settings-field-error">{portValidation.error}</span>
            )}
          </label>
          <label className="gateway-field">
            <span className="gateway-field-label">
              <span>远程访问入口地址</span>
              <span className="gateway-field-hint">
                跨设备必填（仅 HTTPS 根路径）· 控制浏览器 Origin 放行与扫码入口
              </span>
            </span>
            <div className="gateway-url-input-row">
              <input
                className={!publicUrlValidation.valid ? 'input-invalid' : undefined}
                style={{ flex: 1, minWidth: 0, fontFamily: 'var(--mono)', fontSize: 12 }}
                value={gwDraft.publicBaseUrlInput}
                onChange={(e) => patchGwDraft({ publicBaseUrlInput: e.target.value })}
                placeholder="例如 https://my-pc.tailnet.ts.net"
              />
              {tunnels?.suggestedPublicUrl && (
                <button
                  type="button"
                  onClick={() => patchGwDraft({ publicBaseUrlInput: tunnels.suggestedPublicUrl ?? '' })}
                >
                  填入推荐地址
                </button>
              )}
            </div>
            {!publicUrlValidation.valid && (
              <span className="settings-field-error">{publicUrlValidation.error}</span>
            )}
          </label>
          <label className="gateway-field gateway-field-span-all">
            <span className="gateway-field-label">
              <span>额外允许的浏览器来源（可选）</span>
              <span className="gateway-field-hint">
                多链路 / 异端口回环转发专用（如 http://127.0.0.1:39291 或备用 https:// 域名）· 保存即生效
              </span>
            </span>
            <textarea
              rows={2}
              className={`gateway-origins-textarea${!extraOriginsValidation.valid ? ' input-invalid' : ''}`}
              value={gwDraft.extraAllowedOriginsInput}
              onChange={(e) => patchGwDraft({ extraAllowedOriginsInput: e.target.value })}
              placeholder={'每行或逗号分隔（最多 8 条），例如：\nhttp://127.0.0.1:39291'}
            />
            {!extraOriginsValidation.valid && (
              <span className="settings-field-error">{extraOriginsValidation.error}</span>
            )}
          </label>
        </div>

        {/* Structured Permission Groups */}
        <div className="gateway-policy-groups">
          {/* Group A: Agent Execution & Approval */}
          <div className="gateway-policy-group">
            <div className="gateway-policy-group-title">Agent 执行模式与审批</div>
            <label className="gateway-check-row">
              <input
                type="checkbox"
                checked={gwDraft.forceApproval}
                onChange={(e) => {
                  const checked = e.target.checked
                  patchGwDraft({
                    forceApproval: checked,
                    ...(checked ? { allowTurbo: false } : {})
                  })
                }}
              />
              <span className="gateway-check-copy">
                <span className="gateway-check-title">
                  远端强制走审批（禁止远端切换 <code>auto</code> / <code>turbo</code>）
                </span>
                <span className="gateway-check-desc">
                  开启后所有远端发起的 Agent 回合均需人工审批确认，优先级高于下方完全权限开关。
                </span>
              </span>
            </label>

            <label
              className={`gateway-check-row gateway-check-row--high-priv${
                gwDraft.forceApproval ? ' is-disabled' : ''
              }`}
            >
              <input
                type="checkbox"
                checked={!gwDraft.forceApproval && gwDraft.allowTurbo}
                disabled={gwDraft.forceApproval}
                onChange={(e) => patchGwDraft({ allowTurbo: e.target.checked })}
              />
              <span className="gateway-check-copy">
                <span className="gateway-check-title">
                  允许远端使用完全权限模式（<code>turbo</code> · 免常规审批）
                  <span className="badge gateway-high-priv-badge">高权 · 全部已配对设备</span>
                </span>
                <span className="gateway-check-desc">
                  {gwDraft.forceApproval
                    ? '当前已勾选「远端强制走审批」，需先取消强制审批后才能开启完全权限模式。'
                    : '关闭后远端最高仅限 auto；开启后手机与副机发起的新 turbo 回合将与主机本地完全权限享有相同的免常规审批策略（无沙箱进程以主机账户运行，不构成系统级凭证隔离；Agent 主动提问仍会正常交互）。'}
                </span>
              </span>
            </label>
          </div>

          {/* Group B: Workspace & Code Operations */}
          <div className="gateway-policy-group">
            <div className="gateway-policy-group-title">代码、文件与工作区操作</div>
            <div className="gateway-check-grid">
              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.allowQuickEdit}
                  onChange={(e) => patchGwDraft({ allowQuickEdit: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">允许远端文件轻编辑（Quick Edit）</span>
                  <span className="gateway-check-desc">
                    允许在文件预览中编辑保存文本文件，仍强制沿用乐观锁、敏感路径与 1 MiB 护栏。
                  </span>
                </span>
              </label>

              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.allowWorktree}
                  onChange={(e) => patchGwDraft({ allowWorktree: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">允许远端托管 Git Worktree</span>
                  <span className="gateway-check-desc">
                    仅放开创建、绑定与 Fork 到 Worktree；删除与 Prune 清理保留在主机端。
                  </span>
                </span>
              </label>

              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.allowDiscard}
                  onChange={(e) => patchGwDraft({ allowDiscard: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">允许远端回滚 / Discard / Commit</span>
                  <span className="gateway-check-desc">
                    开放 Diff 逐块回撤、VCS 丢弃改动与提交代码（默认关闭防误操作）。
                  </span>
                </span>
              </label>

              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.allowIde}
                  onChange={(e) => patchGwDraft({ allowIde: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">允许远端唤起主机外部 IDE</span>
                  <span className="gateway-check-desc">
                    允许远端一键在主机桌面打开外部编辑器定位到当前文件行（默认关闭）。
                  </span>
                </span>
              </label>
            </div>
          </div>

          {/* Group C: Terminal & Host Guards */}
          <div className="gateway-policy-group">
            <div className="gateway-policy-group-title">远程终端 PTY 与主机守护</div>
            <div className="gateway-check-grid">
              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.allowTerminal}
                  onChange={(e) => patchGwDraft({ allowTerminal: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">允许副机桌面端使用远程终端 PTY</span>
                  <span className="gateway-check-desc">
                    向已配对的副机桌面端开放主机持久化终端（具有主机账户 Shell 权限）。
                  </span>
                </span>
              </label>

              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.allowMobileTerminal}
                  onChange={(e) => patchGwDraft({ allowMobileTerminal: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">
                    允许移动端使用远程终端 PTY
                    <span className="badge">独立授权</span>
                  </span>
                  <span className="gateway-check-desc">
                    向手机 PWA / Android 开放远程终端协议权限（默认关闭，独立于副机桌面端）。
                  </span>
                </span>
              </label>

              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.keepAwakeWhileRunning}
                  onChange={(e) => patchGwDraft({ keepAwakeWhileRunning: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">网关运行时阻止主机自动休眠</span>
                  <span className="gateway-check-desc">
                    Keep Awake · 允许息屏，停止网关或退出应用自动释放。
                  </span>
                </span>
              </label>

              <label className="gateway-check-row">
                <input
                  type="checkbox"
                  checked={gwDraft.notifyOnNewDevice}
                  onChange={(e) => patchGwDraft({ notifyOnNewDevice: e.target.checked })}
                />
                <span className="gateway-check-copy">
                  <span className="gateway-check-title">新设备配对或首次连入推送安全告警</span>
                  <span className="gateway-check-desc">
                    桌面强提醒通知，独立于常规免打扰（DND）设置。
                  </span>
                </span>
              </label>
            </div>
          </div>
        </div>

        {/* Collapsible LAN TLS (Native Android Direct) */}
        <div className="gateway-lan-tls-box">
          <div className="gateway-lan-tls-header">
            <label className="gateway-lan-tls-toggle">
              <input
                type="checkbox"
                checked={gwDraft.lanTlsEnabled}
                onChange={(e) => {
                  const checked = e.target.checked
                  patchGwDraft({ lanTlsEnabled: checked })
                  if (checked) setLanExpanded(true)
                }}
              />
              <Wifi size={13} />
              <span className="gateway-lan-tls-title">局域网安全直连（TLS · 供原生 Android 客户端）</span>
            </label>
            <div className="gateway-lan-tls-header-right">
              {status?.lanTls?.running ? (
                <span className="badge" style={{ color: 'var(--tone-success-text)' }}>
                  TLS 运行中（:{status.lanTls.port}）
                </span>
              ) : (
                <span className="badge">{gwDraft.lanTlsEnabled ? '待保存/启动' : '未启用'}</span>
              )}
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11.5, padding: '2px 8px' }}
                aria-expanded={lanExpanded}
                onClick={() => setLanExpanded((v) => !v)}
              >
                {lanExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                {lanExpanded ? '收起详情' : '配置详情'}
              </button>
            </div>
          </div>

          {lanExpanded && (
            <div className="gateway-lan-tls-body">
              <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                独立局域网 HTTPS/WSS 监听（仅暴露 API/WS，不托管静态 PWA；主网关仍严格绑定 127.0.0.1）。
              </div>
              <div className="gateway-form-grid">
                <label className="gateway-field">
                  <span className="gateway-field-label">
                    <span>LAN TLS 端口</span>
                    <span className="gateway-field-hint">独立于主回环端口（默认 39282）</span>
                  </span>
                  <input
                    type="number"
                    min={MIN_GATEWAY_PORT}
                    max={MAX_GATEWAY_PORT}
                    className={
                      gwDraft.lanTlsEnabled && !lanTlsPortValidation.valid
                        ? 'input-invalid'
                        : undefined
                    }
                    value={gwDraft.lanTlsPortInput}
                    onChange={(e) => patchGwDraft({ lanTlsPortInput: e.target.value })}
                    disabled={!gwDraft.lanTlsEnabled}
                  />
                  {gwDraft.lanTlsEnabled && !lanTlsPortValidation.valid && (
                    <span className="settings-field-error">{lanTlsPortValidation.error}</span>
                  )}
                </label>
                <label className="gateway-field">
                  <span className="gateway-field-label">
                    <span>绑定网卡（仅私网 IPv4）</span>
                    <span className="gateway-field-hint">禁止绑定 0.0.0.0</span>
                  </span>
                  <select
                    value={gwDraft.lanTlsBindHost}
                    onChange={(e) => patchGwDraft({ lanTlsBindHost: e.target.value })}
                    disabled={!gwDraft.lanTlsEnabled}
                  >
                    <option value="">请选择私网网卡…</option>
                    {lanInterfaces.map((iface) => (
                      <option key={iface.address} value={iface.address}>
                        {iface.address}（{iface.name}）
                      </option>
                    ))}
                    {gwDraft.lanTlsBindHost &&
                      gwDraft.lanTlsBindHost !== '0.0.0.0' &&
                      !lanInterfaces.some((i) => i.address === gwDraft.lanTlsBindHost) && (
                        <option value={gwDraft.lanTlsBindHost}>
                          {gwDraft.lanTlsBindHost}（当前未在线）
                        </option>
                      )}
                  </select>
                </label>
              </div>
              {status?.lanTls?.lastError && (
                <div className="gateway-error-box" role="alert">
                  LAN TLS 异常：{status.lanTls.lastError}
                </div>
              )}
              {status?.lanTls?.running && (
                <div className="gateway-lan-tls-status">
                  <div>
                    <strong>可连接地址：</strong>
                    {status.lanTls.urls.length > 0 ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                        {status.lanTls.urls.map((url) => (
                          <div
                            key={url}
                            style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
                          >
                            <code>{url}</code>
                            <button
                              type="button"
                              className="ghost"
                              style={{ fontSize: 11, padding: '1px 6px' }}
                              onClick={() => void handleCopyText(url, '局域网地址', `lan-url-${url}`)}
                            >
                              {copiedKey === `lan-url-${url}` ? '已复制' : '复制'}
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <span style={{ color: 'var(--text-2)' }}>未检测到活跃私网 IPv4</span>
                    )}
                  </div>
                  {status.lanTls.tlsPinSha256 && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong>证书 SPKI 指纹：</strong>
                      <code className="gateway-lan-tls-pin">{status.lanTls.tlsPinSha256}</code>
                      <button
                        type="button"
                        className="ghost"
                        style={{ fontSize: 11, padding: '1px 6px' }}
                        onClick={() =>
                          void handleCopyText(status.lanTls!.tlsPinSha256!, '证书指纹', 'lan-pin')
                        }
                      >
                        {copiedKey === 'lan-pin' ? '已复制' : '复制指纹'}
                      </button>
                    </div>
                  )}
                  {status.lanTls.certSanMismatch && (
                    <div className="gateway-loopback-warn" role="status">
                      <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                      <span>
                        当前自签证书 SAN 未包含全部活跃局域网 IP；若 Android 客户端报主机名校验失败，请点击下方「轮换证书」重新签发并重新扫码。
                      </span>
                    </div>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <span style={{ color: 'var(--text-2)' }}>
                      到期时间：{formatTime(status.lanTls.certExpiresAt)}
                      {status.lanTls.keyProtection === 'os-protected'
                        ? ' · 私钥已由系统安全存储加密（DPAPI/Keychain）'
                        : ' · 私钥依赖当前系统用户目录权限隔离'}
                    </span>
                    <button
                      type="button"
                      className="danger"
                      style={{ fontSize: 11.5, padding: '2px 8px' }}
                      disabled={busy || rotatingCert}
                      onClick={() => void handleRotateLanTlsCert()}
                    >
                      <RefreshCw size={12} className={rotatingCert ? 'spin' : undefined} />
                      {rotatingCert ? '轮换中...' : '轮换证书'}
                    </button>
                  </div>
                </div>
              )}
              <div style={{ fontSize: 11, color: 'var(--text-2)', lineHeight: 1.5 }}>
                提示：首次开启时 Windows 防火墙可能会弹窗，建议仅勾选「专用网络」；如手机开启代理 App（Clash / sing-box 等），请放行局域网网段直连（Bypass LAN）。
              </div>
            </div>
          )}
        </div>

        {/* Dedicated Config Card Save Bar (fully decoupled from pairing & start/stop) */}
        <div className="gateway-save-bar">
          <div className="gateway-save-bar-status">
            {isGatewayDirty ? (
              <span className="gateway-save-bar-dirty">
                <span className="settings-dirty-dot" />
                <span>
                  有 {dirtyCount} 项未保存修改
                  {draftPortDiffersFromRunning ? '（端口变更需重启网关生效）' : ''}
                </span>
              </span>
            ) : (
              <span className="gateway-save-bar-clean">
                {status?.running
                  ? '配置已保存；修改权限策略保存后会实时推送到已连接设备。'
                  : '配置已保存；点击顶部「启动本地网关」开始监听。'}
              </span>
            )}
          </div>
          <div className="gateway-save-bar-actions">
            {isGatewayDirty && (
              <button type="button" className="ghost" disabled={busy} onClick={resetGwDraft}>
                <RotateCcw size={12} />
                撤销修改
              </button>
            )}
            {status?.running ? (
              draftPortDiffersFromRunning ? (
                <>
                  <button
                    type="button"
                    disabled={busy || !isConfigValid || !isGatewayDirty}
                    onClick={() => void handleSaveGatewayPolicy('save')}
                  >
                    仅保存
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !isConfigValid}
                    onClick={() => void handleSaveGatewayPolicy('save-and-restart')}
                  >
                    <RefreshCw size={12} />
                    保存并重启网关
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={isGatewayDirty ? 'primary' : undefined}
                  disabled={busy || !isConfigValid || !isGatewayDirty}
                  onClick={() => void handleSaveGatewayPolicy('save')}
                >
                  <Save size={12} />
                  保存并应用
                </button>
              )
            ) : (
              <>
                <button
                  type="button"
                  className={isGatewayDirty ? 'primary' : undefined}
                  disabled={busy || !isConfigValid || !isGatewayDirty}
                  onClick={() => void handleSaveGatewayPolicy('save')}
                >
                  <Save size={12} />
                  保存配置
                </button>
                {isGatewayDirty && (
                  <button
                    type="button"
                    disabled={busy || !isConfigValid}
                    onClick={() => void handleSaveGatewayPolicy('save-and-start')}
                  >
                    <Power size={12} />
                    保存并启动
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </section>

      {/* CARD 3: Device Pairing & Paired Devices Management */}
      <section className="gateway-card" aria-label="设备配对与已绑定设备管理">
        <div className="gateway-card-header">
          <div className="gateway-card-title">
            <KeyRound size={14} />
            <span>设备配对与已绑定设备</span>
          </div>
          <span className="badge">已绑定 {activeDevices.length} 台</span>
        </div>

        <div className="gateway-pair-toolbar">
          <fieldset className="gateway-radio-group" aria-label="配对目标设备类型">
            <label
              className={`gateway-radio-pill${pairingAllowedKind === 'mobile' ? ' active' : ''}`}
            >
              <input
                type="radio"
                name="gateway-pairing-kind"
                value="mobile"
                checked={pairingAllowedKind === 'mobile'}
                onChange={() => {
                  setPairingAllowedKind('mobile')
                  setTicket(null)
                }}
              />
              <Smartphone size={12} />
              <span>
                {currentCfg.allowRemoteMobileTerminal ? '移动端（含终端）' : '移动端（默认，不含终端）'}
              </span>
            </label>
            <label
              className={`gateway-radio-pill${
                pairingAllowedKind === 'remote-desktop' ? ' active' : ''
              }`}
            >
              <input
                type="radio"
                name="gateway-pairing-kind"
                value="remote-desktop"
                checked={pairingAllowedKind === 'remote-desktop'}
                onChange={() => {
                  setPairingAllowedKind('remote-desktop')
                  setTicket(null)
                }}
              />
              <Terminal size={12} />
              <span>副机桌面端</span>
            </label>
          </fieldset>

          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void handleCreatePairingCode()}
          >
            {busy ? '处理中...' : '生成一次性配对码与二维码（120s）'}
          </button>
        </div>

        {/* Effective Policy Summary for the Selected Device Kind */}
        <div className="gateway-effective-summary">
          <span className="gateway-effective-summary-label">该类型设备当前生效权限：</span>
          {effectiveCapabilityPills.map((pill) => (
            <span
              key={pill.label}
              className={`badge gateway-cap-pill gateway-cap-pill--${pill.tone}`}
            >
              {pill.label}
            </span>
          ))}
        </div>

        {isGatewayDirty && (
          <div className="gateway-loopback-warn" role="status">
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>
              上方表单有 {dirtyCount} 项未保存修改；生成配对码仅采用当前已保存策略，不会隐式提交草稿。
            </span>
          </div>
        )}

        {/* Pairing Ticket + Zero-Dependency QR SVG */}
        {ticket && (
          <div className={`gateway-pairing-card ${isTicketExpired ? 'expired' : ''}`}>
            <div className={isTicketExpired ? 'gateway-qr-expired-wrap' : undefined}>
              {qrMode === 'one-step-json' ? (
                <PairingQrGraphic payload={ticket.qrPayload} maxVersion={15} />
              ) : (
                <PairingQrGraphic payload={ticket.entryUrl || ticket.baseUrl} />
              )}
            </div>
            <div className="gateway-pairing-meta">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="gateway-pairing-code">{formatCode(ticket.code)}</span>
                <span className="badge">
                  {ticket.allowedKind === 'remote-desktop'
                    ? '仅限副机桌面端'
                    : currentCfg.allowRemoteMobileTerminal
                      ? '仅限移动端（含终端）'
                      : '仅限移动端'}
                </span>
                {isTicketExpired ? (
                  <span className="badge" style={{ color: 'var(--tone-danger-text)' }}>
                    已过期
                  </span>
                ) : (
                  <span
                    className="badge"
                    style={{
                      color:
                        remainingSec <= 20 ? 'var(--tone-danger-text)' : 'var(--tone-success-text)'
                    }}
                  >
                    剩余 {remainingSec}s
                  </span>
                )}
                {isTicketExpired ? (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void handleCreatePairingCode()}
                  >
                    <RefreshCw size={12} className={busy ? 'spin' : undefined} />
                    重新生成
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopyText(ticket.code, '配对码', 'pair-code')}
                    >
                      {copiedKey === 'pair-code' ? <Check size={12} /> : <Copy size={12} />}
                      {copiedKey === 'pair-code' ? '已复制' : '复制配对码'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyText(ticket.entryUrl || ticket.baseUrl, '入口链接', 'pair-url')
                      }
                      title="复制可直接用浏览器打开的入口地址（不含配对码或 Token）"
                    >
                      {copiedKey === 'pair-url' ? <Check size={12} /> : <Copy size={12} />}
                      {copiedKey === 'pair-url' ? '已复制链接' : '复制入口链接'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyText(ticket.qrPayload, '配对 JSON', 'pair-json')}
                      title="复制完整配对 JSON（可直接粘贴到副机或手机配对页）"
                    >
                      {copiedKey === 'pair-json' ? <Check size={12} /> : <Copy size={12} />}
                      {copiedKey === 'pair-json' ? '已复制 JSON' : '复制配对 JSON'}
                    </button>
                  </>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-1)', wordBreak: 'break-all' }}>
                入口地址：<code>{ticket.baseUrl}</code>
              </div>
              {ticket.lanUrls && ticket.lanUrls.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--text-1)', wordBreak: 'break-all' }}>
                  局域网直连：<code>{ticket.lanUrls.join(', ')}</code>
                </div>
              )}
              {ticket.tlsPinSha256 && (
                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--text-1)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    flexWrap: 'wrap',
                    wordBreak: 'break-all'
                  }}
                >
                  <span>
                    证书指纹：<code>{ticket.tlsPinSha256}</code>
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText(ticket.tlsPinSha256!, 'TLS 证书指纹', 'pair-pin')
                    }
                    title="复制 SPKI SHA-256 指纹，用于与 Android 扫码确认弹窗对照"
                  >
                    {copiedKey === 'pair-pin' ? <Check size={11} /> : <Copy size={11} />}
                    {copiedKey === 'pair-pin' ? '已复制' : '复制指纹'}
                  </button>
                </div>
              )}
              <fieldset className="gateway-radio-group gateway-radio-group--compact" aria-label="二维码内容模式">
                <label className={`gateway-radio-pill${qrMode === 'entry-url' ? ' active' : ''}`}>
                  <input
                    type="radio"
                    name="gateway-qr-mode"
                    value="entry-url"
                    checked={qrMode === 'entry-url'}
                    onChange={() => setQrMode('entry-url')}
                  />
                  <span>入口链接（默认）</span>
                </label>
                <label className={`gateway-radio-pill${qrMode === 'one-step-json' ? ' active' : ''}`}>
                  <input
                    type="radio"
                    name="gateway-qr-mode"
                    value="one-step-json"
                    checked={qrMode === 'one-step-json'}
                    onChange={() => setQrMode('one-step-json')}
                  />
                  <span>原生 App 一步扫码（含短期码）</span>
                </label>
              </fieldset>
              {ticketIsLoopback && (
                <div className="gateway-loopback-warn" role="status">
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  <span>
                    {ticket.lanUrls && ticket.lanUrls.length > 0 && ticket.allowedKind !== 'remote-desktop'
                      ? qrMode === 'one-step-json'
                        ? '当前公网入口为本机回环地址，但当前二维码已包含局域网 v2 TLS 直连信息，可直接用 Android 原生 App 扫码；若需经浏览器或跨网访问，请在上方填写零信任隧道入口地址（如 Tailscale HTTPS / Cloudflare Tunnel）并重新生成配对码。'
                        : '当前入口为本机回环地址，Android 原生 App 可切换上方「原生 App 一步扫码（含短期码）」走局域网 v2 TLS 直连；若需经浏览器或跨网访问，请在上方填写零信任隧道入口地址（如 Tailscale HTTPS / Cloudflare Tunnel）并重新生成配对码。'
                      : '当前入口为本机回环地址，仅限本机测试；若需手机或副机跨设备访问，请先在上方填写零信任隧道入口地址（如 Tailscale HTTPS / Cloudflare Tunnel）并重新生成配对码。'}
                  </span>
                </div>
              )}
              {qrMode === 'one-step-json' ? (
                <div className="gateway-qr-secret-warn" role="status">
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  <span>
                    安全提示：该二维码包含 120s 一次性配对码（
                    {ticket.lanUrls?.length ? 'v2 · 含局域网直连地址与 TLS 证书指纹' : 'v1'}
                    ），仅限本机现场扫码，切勿截屏或转发；单次兑换或 5 次输错立即作废。
                  </span>
                </div>
              ) : (
                <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                  手机系统相机扫描二维码可直接打开入口网页，再输入上方 8 位一次性配对码（单次兑换或 5 次输错立即作废）；二维码仅含入口地址，绝不含配对码或长期 Token。
                </div>
              )}
            </div>
          </div>
        )}

        {/* Active & Revoked Paired Devices */}
        <div className="gateway-devices-block">
          <div className="gateway-sub-title">已配对设备（吊销将即时踢断活跃 WebSocket）</div>
          {activeDevices.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-2)' }}>暂无已配对设备。</div>
          ) : (
            <div className="gateway-device-list">
              {activeDevices.map((dev) => (
                <div key={dev.id} className="gateway-device-row">
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong>{dev.name}</strong>
                      <span className="badge" title={dev.deviceKind}>
                        {REMOTE_DEVICE_KIND_LABELS[dev.deviceKind]}
                      </span>
                      <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                        {dev.tokenPrefix}…
                      </span>
                      {dev.activeConnections > 0 && (
                        <span className="badge" style={{ color: 'var(--tone-success-text)' }}>
                          在线 ({dev.activeConnections})
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                      最近活跃：{formatTime(dev.lastSeenAt)} · 来源：{dev.lastRemoteAddr ?? '未知'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    onClick={() => void handleRevokeDevice(dev)}
                  >
                    一键吊销
                  </button>
                </div>
              ))}
            </div>
          )}
          {revokedDevices.length > 0 && (
            <div style={{ marginTop: 6 }}>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11.5, padding: '2px 4px', color: 'var(--text-2)' }}
                onClick={() => setShowRevokedDevices((v) => !v)}
              >
                {showRevokedDevices ? '▾ 收起' : '▸ 查看'}已吊销历史设备（{revokedDevices.length}{' '}
                台 · 保留用于审计溯源）
              </button>
              {showRevokedDevices && (
                <div className="gateway-device-list" style={{ marginTop: 6 }}>
                  {revokedDevices.map((dev) => (
                    <div key={dev.id} className="gateway-device-row revoked">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{dev.name}</strong>
                          <span className="badge" title={dev.deviceKind}>
                            {REMOTE_DEVICE_KIND_LABELS[dev.deviceKind]}
                          </span>
                          <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                            {dev.tokenPrefix}…
                          </span>
                          <span className="badge" style={{ color: 'var(--tone-danger-text)' }}>
                            已吊销
                          </span>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                          吊销时间：{formatTime(dev.revokedAt)} · 最近来源：{dev.lastRemoteAddr ?? '未知'}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* CARD 4: Zero-Trust Tunnel Probe Wizard & Audit Logs */}
      <section className="gateway-card" aria-label="远程隧道探测与安全审计">
        <div className="gateway-card-header">
          <div className="gateway-card-title">
            <Network size={14} />
            <span>零信任隧道探测与配置向导</span>
            <span className="gateway-card-subtitle">不自建公网中继 · 支持 Tailscale / Caddy / EasyTier 等私网与自托管方案</span>
          </div>
          <button type="button" disabled={probingTunnels} onClick={() => void refreshTunnels()}>
            <RefreshCw size={12} className={probingTunnels ? 'spin' : undefined} />
            {probingTunnels ? '探测中...' : '重新探测隧道'}
          </button>
        </div>

        <div className="gateway-tunnel-grid">
          {(tunnels?.providers ?? []).map((provider) => {
            const badge = providerStatusLabel(provider)
            const exposureBadge = providerExposureBadge(provider)
            const cmdExpanded = Boolean(expandedTunnelCmds[provider.id])
            const displayCommand = rewriteTunnelCommandPort(
              provider.suggestedCommand,
              tunnels?.gatewayPort ?? currentCfg.port,
              previewPort
            )
            const cmdCopyKey = `tunnel-cmd-${provider.id}`
            const isTailscale = provider.id === 'tailscale'
            const canConfigureTailscale = isTailscale && provider.stage === 'authenticated'
            const canRemoveTailscale =
              isTailscale && (provider.stage === 'forwarding' || provider.stage === 'verified')
            return (
              <div key={provider.id} className="gateway-tunnel-card">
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
                      onClick={() => patchGwDraft({ publicBaseUrlInput: provider.publicUrl ?? '' })}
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
                {(canConfigureTailscale || canRemoveTailscale) && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                    {canConfigureTailscale && (
                      <button
                        type="button"
                        className="primary"
                        style={{ fontSize: 11.5 }}
                        disabled={busy || !portValidation.valid}
                        onClick={() => void handleConfigureTailscaleServe()}
                      >
                        一键配置私网转发
                      </button>
                    )}
                    {isTailscale && provider.stage === 'forwarding' && (
                      <button
                        type="button"
                        style={{ fontSize: 11.5 }}
                        disabled={busy || probingTunnels}
                        onClick={() => void refreshTunnels()}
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
                        onClick={() => void handleRemoveTailscaleServe()}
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
                        void handleCopyText(displayCommand, `${provider.label} 启动命令`, cmdCopyKey)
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

        {/* Collapsible Security Audit Logs */}
        <div className="gateway-audit-section">
          <div className="gateway-audit-header">
            <button
              type="button"
              className="ghost"
              style={{ fontSize: 12, padding: '2px 4px' }}
              onClick={() => setShowAudit((v) => !v)}
            >
              {showAudit
                ? '▾ 收起最近远端操作审计日志'
                : '▸ 查看最近远端操作审计日志（脱敏 · 零明文 Token）'}
            </button>

            {showAudit && (
              <div className="gateway-audit-toolbar">
                <div className="gateway-audit-filters" role="group" aria-label="审计结果筛选">
                  <button
                    type="button"
                    className={`ghost ${auditFilter === 'all' ? 'active' : ''}`}
                    onClick={() => setAuditFilter('all')}
                  >
                    全部 ({auditLogs.length})
                  </button>
                  <button
                    type="button"
                    className={`ghost ${auditFilter === 'allow' ? 'active' : ''}`}
                    onClick={() => setAuditFilter('allow')}
                  >
                    ALLOW ({allowAuditCount})
                  </button>
                  <button
                    type="button"
                    className={`ghost ${auditFilter === 'deny' ? 'active' : ''}`}
                    onClick={() => setAuditFilter('deny')}
                  >
                    DENY ({denyAuditCount})
                  </button>
                </div>
                <button
                  type="button"
                  className="ghost"
                  disabled={refreshingAudit}
                  onClick={() => void refreshAudit()}
                >
                  <RefreshCw size={12} className={refreshingAudit ? 'spin' : undefined} />
                  刷新
                </button>
              </div>
            )}
          </div>

          {showAudit && (
            <div className="gateway-audit-list">
              {filteredAuditLogs.length === 0 ? (
                <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                  {auditLogs.length === 0
                    ? '暂无远端审计记录。'
                    : `当前筛选（${auditFilter.toUpperCase()}）下无匹配审计记录。`}
                </div>
              ) : (
                filteredAuditLogs.map((entry, idx) => (
                  <div key={`${entry.ts}-${idx}`} className="gateway-audit-row">
                    <span
                      className={`gateway-audit-verdict ${entry.allowed ? 'allow' : 'deny'}`}
                    >
                      {entry.allowed ? 'ALLOW' : 'DENY'}
                    </span>
                    <code>{entry.event}</code>
                    {entry.method && <code>{entry.method}</code>}
                    {entry.level && <span className="badge">{entry.level}</span>}
                    {(entry.deviceName || entry.deviceId) && (
                      <span className="badge" title={entry.deviceId ?? undefined}>
                        {entry.deviceName ?? entry.deviceId?.slice(0, 8)}
                      </span>
                    )}
                    {entry.remoteAddr && (
                      <code style={{ color: 'var(--text-2)' }}>{entry.remoteAddr}</code>
                    )}
                    {typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && (
                      <span className="badge" style={{ fontFamily: 'var(--mono)' }}>
                        {Math.round(entry.durationMs)}ms
                      </span>
                    )}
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
      </section>
    </div>
  )
}
