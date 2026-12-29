import { resetAllWorkspaceStores } from '../stores/remoteHostStore'
import { quickEditLifecycle } from '../stores/quickEditLifecycle'
import { clearPersistedDrafts } from '../hooks/useSessionComposer'
import './mobile.css'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ClipboardPaste, Globe, Pencil, RefreshCw, ShieldAlert, Wifi, X } from 'lucide-react'
import type { WsConnectionState } from '@shared/gateway'
import { defaultLocalTransport, setActiveTransport } from '../transport/ElectronIpcTransport'
import { WebSocketTransport } from '../transport/WebSocketTransport'
import {
  clearStoredMobileCredential,
  completeGatewayBaseUrl,
  detectDefaultDeviceName,
  detectMixedContentWarning,
  exchangePairingCode,
  formatPairingCodeDisplay,
  formatPairingCodeInput,
  getMobilePairingCodeState,
  loadRecentMobileHosts,
  loadStoredMobileCredential,
  normalizeGatewayBaseUrl,
  parsePairingQrPayload,
  probeGatewayHealth,
  removeRecentMobileHost,
  resolveEditedMobileHostUrl,
  saveRecentMobileHost,
  saveStoredMobileCredential,
  type GatewayHealthCheckResult,
  type RecentMobileHost,
  type StoredMobileCredential
} from './mobileCredentials'
import { bindMobileVisualViewportHeight } from './mobileViewport'
import { computeRetryCountdownSeconds } from './weakNetworkHelpers'
import { BrandMark } from '../components/BrandMark'

export interface RemoteSessionRenderProps {
  wsTransport: WebSocketTransport
  connectionState: WsConnectionState
  credential: StoredMobileCredential
  onSignOut: () => void
}

interface RemotePairingGateProps {
  children: (props: RemoteSessionRenderProps) => React.ReactNode
}

function getDefaultOriginUrl(): string {
  if (typeof window === 'undefined') return ''
  const origin = window.location?.origin ?? ''
  if (origin.startsWith('http://') || origin.startsWith('https://')) {
    return origin
  }
  return ''
}

const PatchbayBrandLogo: React.FC = () => {
  const [imgError, setImgError] = useState(false)

  if (imgError) {
    return (
      <span className="mobile-gate-icon mobile-gate-icon-fallback" aria-hidden="true">
        <BrandMark size={42} />
      </span>
    )
  }

  return (
    <img
      src="./icon.png"
      alt="Patchbay"
      className="mobile-gate-icon"
      onError={() => setImgError(true)}
    />
  )
}

export const RemotePairingGate: React.FC<RemotePairingGateProps> = ({ children }) => {
  const [credential, setCredential] = useState<StoredMobileCredential | null>(() =>
    loadStoredMobileCredential()
  )
  const [recentHosts, setRecentHosts] = useState<RecentMobileHost[]>(() => loadRecentMobileHosts())
  const [wsTransport, setWsTransport] = useState<WebSocketTransport | null>(null)
  const [connectionState, setConnectionState] = useState<WsConnectionState | null>(null)
  const [hasConnectedOnce, setHasConnectedOnce] = useState(false)

  // Pairing form state
  const [baseUrlInput, setBaseUrlInput] = useState<string>(() => {
    const origin = getDefaultOriginUrl()
    if (origin) return origin
    const recents = loadRecentMobileHosts()
    return recents[0]?.baseUrl ?? ''
  })
  const [codeInput, setCodeInput] = useState('')
  const [deviceNameInput, setDeviceNameInput] = useState<string>(() => detectDefaultDeviceName())
  const [qrPasteInput, setQrPasteInput] = useState('')
  const [showQrPaste, setShowQrPaste] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [probingHealth, setProbingHealth] = useState(false)
  const [healthResult, setHealthResult] = useState<GatewayHealthCheckResult | null>(null)
  const [gateNotice, setGateNotice] = useState<string | null>(null)
  const [gateError, setGateError] = useState<string | null>(null)

  // Initial-connect host address editor (cross-origin change clears stored token and forces re-pairing)
  const [editingHostUrl, setEditingHostUrl] = useState(false)
  const [editHostUrlInput, setEditHostUrlInput] = useState('')
  const [editHostUrlError, setEditHostUrlError] = useState<string | null>(null)
  const [retryNowTick, setRetryNowTick] = useState(() => Date.now())

  const wsRef = useRef<WebSocketTransport | null>(null)
  const credentialRef = useRef<StoredMobileCredential | null>(credential)
  credentialRef.current = credential
  const healthProbeSeqRef = useRef(0)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (credential && wsTransport && connectionState && (hasConnectedOnce || connectionState.status === 'connected')) {
      return
    }
    return bindMobileVisualViewportHeight()
  }, [credential, wsTransport, connectionState, hasConnectedOnce])

  const teardownTransport = useCallback((clearCreds: boolean, notice?: string) => {
    healthProbeSeqRef.current += 1
    setProbingHealth(false)
    const prevCred = credentialRef.current
    if (clearCreds) {
      clearStoredMobileCredential()
      clearPersistedDrafts()
      setCredential(null)
      if (prevCred?.baseUrl) {
        setBaseUrlInput(prevCred.baseUrl)
      }
      if (prevCred?.deviceName) {
        setDeviceNameInput(prevCred.deviceName)
      }
      setGateError(null)
      setHealthResult(null)
      setCodeInput('')
      setQrPasteInput('')
      setShowQrPaste(false)
    }
    const existing = wsRef.current
    wsRef.current = null
    try {
      existing?.dispose()
    } catch {
      // Ignore dispose errors during sign-out
    }
    // Switch active transport BEFORE resetting stores so `subscribeTransportChange`
    // flushes any buffered events from the departing host prior to store clearance.
    try {
      setActiveTransport(defaultLocalTransport, 'remote-ws')
    } catch {
      // Safe fallback if re-subscribing in non-Electron browser
    }
    try {
      resetAllWorkspaceStores()
    } catch {
      // Ignore store reset errors during sign-out
    }
    setWsTransport(null)
    setConnectionState(null)
    setHasConnectedOnce(false)
    setEditingHostUrl(false)
    setEditHostUrlError(null)
    if (notice) {
      setGateNotice(notice)
    }
  }, [])

  useEffect(() => {
    if (!credential) return

    const ws = new WebSocketTransport({
      baseUrl: credential.baseUrl,
      token: credential.token,
      clientKind: 'mobile-pwa',
      autoConnect: true
    })
    wsRef.current = ws
    setActiveTransport(ws, 'remote-ws')
    setWsTransport(ws)
    setConnectionState(ws.getConnectionState())

    const unsub = ws.subscribeConnectionState((next) => {
      setConnectionState(next)
      if (next.status === 'connected') {
        setHasConnectedOnce(true)
        setGateError(null)
        setGateNotice(null)
        setEditingHostUrl(false)
      } else if (next.status === 'revoked') {
        const reason = next.revokedReason || '当前设备已被主机吊销，请重新扫码或输入配对码。'
        teardownTransport(true, reason)
      } else if (next.status === 'error' && /INVALID_TOKEN|鉴权失败/i.test(next.lastError ?? '')) {
        teardownTransport(true, '设备令牌已失效，请重新配对主机。')
      }
    })

    return () => {
      unsub()
      if (wsRef.current === ws) {
        wsRef.current = null
      }
      ws.dispose()
    }
  }, [credential, teardownTransport])

  useEffect(() => {
    if (hasConnectedOnce || connectionState?.status !== 'reconnecting' || !connectionState.nextRetryAt) {
      return
    }
    setRetryNowTick(Date.now())
    const timer = window.setInterval(() => setRetryNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasConnectedOnce, connectionState?.status, connectionState?.nextRetryAt])

  const handleSignOut = useCallback(() => {
    void (async () => {
      const outcome = await quickEditLifecycle.requestSwitchHostGuard('退出当前远程连接')
      if (!outcome.proceed) return
      teardownTransport(true, '已退出当前远程连接并清除本机凭据（零业务数据残留）。')
    })()
  }, [teardownTransport])

  const codeState = useMemo(() => getMobilePairingCodeState(codeInput), [codeInput])
  const mixedContentWarning = useMemo(
    () => detectMixedContentWarning(baseUrlInput),
    [baseUrlInput]
  )

  const handleUrlBlur = () => {
    const completed = completeGatewayBaseUrl(baseUrlInput)
    if (completed && completed !== baseUrlInput) {
      setBaseUrlInput(completed)
    }
  }

  const handleTestConnectivity = async () => {
    const reqId = ++healthProbeSeqRef.current
    setGateError(null)
    setHealthResult(null)
    const rawTarget = baseUrlInput.trim() || getDefaultOriginUrl()
    const completed = completeGatewayBaseUrl(rawTarget)
    if (completed && completed !== baseUrlInput) {
      setBaseUrlInput(completed)
    }
    setProbingHealth(true)
    try {
      const result = await probeGatewayHealth(completed)
      if (healthProbeSeqRef.current !== reqId) return
      setHealthResult(result)
      if (result.ok) {
        setBaseUrlInput(result.baseUrl)
      }
    } finally {
      if (healthProbeSeqRef.current === reqId) {
        setProbingHealth(false)
      }
    }
  }

  const applyQrPayloadText = (rawText: string) => {
    healthProbeSeqRef.current += 1
    setProbingHealth(false)
    setGateError(null)
    setHealthResult(null)
    const parsed = parsePairingQrPayload(rawText)
    if (!parsed.ok) {
      setGateError(parsed.error)
      return false
    }
    setBaseUrlInput(parsed.payload.baseUrl)
    setCodeInput(formatPairingCodeDisplay(parsed.payload.code))
    setQrPasteInput('')
    setShowQrPaste(false)
    setGateNotice('已从配对 JSON 载荷填入主机地址与一次性配对码，请点击「配对并连接主机」。')
    return true
  }

  const handleApplyQrPayload = () => {
    applyQrPayloadText(qrPasteInput)
  }

  const handleReadClipboardQr = async () => {
    setGateError(null)
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      setShowQrPaste(true)
      setGateError('当前浏览器不支持直接读取剪贴板，请展开下方输入框手动粘贴配对 JSON。')
      return
    }
    try {
      const text = await navigator.clipboard.readText()
      if (!text.trim()) {
        setGateError('剪贴板为空，请先在主机端点击「复制配对 JSON」。')
        return
      }
      applyQrPayloadText(text)
    } catch {
      setShowQrPaste(true)
      setGateError('未能获取剪贴板读取权限，请在下方手动粘贴主机复制的配对 JSON。')
    }
  }

  const handleSelectRecentHost = (host: RecentMobileHost) => {
    healthProbeSeqRef.current += 1
    setProbingHealth(false)
    setBaseUrlInput(host.baseUrl)
    if (host.deviceName) {
      setDeviceNameInput(host.deviceName)
    }
    setHealthResult(null)
    setGateError(null)
    setGateNotice(`已填入最近主机「${host.alias}」，请输入新的 8 位一次性配对码。`)
  }

  const handleRemoveRecentHost = (baseUrl: string) => {
    const next = removeRecentMobileHost(baseUrl)
    setRecentHosts(next)
  }

  const handleApplyEditedHostUrl = (e: React.FormEvent) => {
    e.preventDefault()
    if (!credential) return
    setEditHostUrlError(null)
    try {
      const resolved = resolveEditedMobileHostUrl(credential.baseUrl, editHostUrlInput)
      const normalized = resolved.normalized
      if (resolved.kind === 'cross-origin') {
        const prevDeviceName = credential.deviceName
        void (async () => {
          const outcome = await quickEditLifecycle.requestSwitchHostGuard('切换目标主机地址')
          if (!outcome.proceed) return
          teardownTransport(
            true,
            '已更换目标主机地址；出于安全原因已清除旧设备令牌，请输入新主机的 8 位一次性配对码重新配对。'
          )
          setBaseUrlInput(normalized)
          if (prevDeviceName) {
            setDeviceNameInput(prevDeviceName)
          }
        })()
        return
      }
      const updatedCred: StoredMobileCredential = {
        ...credential,
        baseUrl: normalized
      }
      saveStoredMobileCredential(updatedCred)
      setRecentHosts(
        saveRecentMobileHost({ baseUrl: normalized, deviceName: credential.deviceName })
      )
      setBaseUrlInput(normalized)
      setEditingHostUrl(false)
      setCredential(updatedCred)
    } catch (err) {
      setEditHostUrlError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSubmitPairing = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting || submittingRef.current) return
    setGateError(null)
    setGateNotice(null)
    if (!codeState.isValid) {
      setGateError(
        codeState.hasInvalidChars
          ? `配对码${codeState.message}`
          : '请输入完整的 8 位 Crockford Base32 配对码（例如 ABCD-2345）'
      )
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    try {
      const completed = completeGatewayBaseUrl(baseUrlInput || getDefaultOriginUrl())
      const normalizedUrl = normalizeGatewayBaseUrl(completed)
      setBaseUrlInput(normalizedUrl)
      const res = await exchangePairingCode({
        baseUrl: normalizedUrl,
        code: codeInput,
        deviceName: deviceNameInput,
        deviceKind: 'mobile-pwa'
      })
      if (!mountedRef.current) return
      const trimmedName = deviceNameInput.trim()
      const nextCred: StoredMobileCredential = {
        baseUrl: normalizedUrl,
        deviceId: res.deviceId,
        deviceName: trimmedName,
        token: res.token,
        pairedAt: Date.now()
      }
      saveStoredMobileCredential(nextCred)
      setRecentHosts(saveRecentMobileHost({ baseUrl: normalizedUrl, deviceName: trimmedName }))
      setCodeInput('')
      setHealthResult(null)
      setCredential(nextCred)
    } catch (err) {
      if (mountedRef.current) {
        setGateError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      submittingRef.current = false
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  if (credential && wsTransport && connectionState) {
    if (hasConnectedOnce || connectionState.status === 'connected') {
      return (
        <>
          {children({
            wsTransport,
            connectionState,
            credential,
            onSignOut: handleSignOut
          })}
        </>
      )
    }

    const retryCountdown = computeRetryCountdownSeconds(connectionState.nextRetryAt, retryNowTick)
    const editMixedWarning = editingHostUrl ? detectMixedContentWarning(editHostUrlInput) : null

    return (
      <div className="mobile-gate">
        <div className="mobile-gate-card">
          <div className="mobile-gate-brand">
            <PatchbayBrandLogo />
            <div>
              <div className="mobile-gate-title">Patchbay Remote</div>
              <div className="mobile-gate-sub">正在建立加密 WebSocket 会话…</div>
            </div>
          </div>
          <div className="mobile-status-box">
            <div>
              <strong>目标主机：</strong>
              <code className="mobile-break-code">{credential.baseUrl}</code>
            </div>
            <div>
              <strong>当前设备：</strong>
              <span>{credential.deviceName}</span>
            </div>
            <div>
              <strong>连接状态：</strong>
              <span>
                {connectionState.status === 'authenticating'
                  ? '首帧 auth.hello 鉴权中…'
                  : connectionState.status === 'reconnecting'
                    ? `主机暂不可达，第 ${connectionState.reconnectAttempt} 次自动重试${retryCountdown !== null && retryCountdown > 0 ? `（${retryCountdown}s 后）` : '中…'}`
                    : connectionState.status === 'error'
                      ? '连接失败'
                      : '连接中…'}
              </span>
            </div>
            {connectionState.lastError && (
              <div className="mobile-error-banner">{connectionState.lastError}</div>
            )}
          </div>

          {editingHostUrl && (
            <form className="mobile-gate-form" onSubmit={handleApplyEditedHostUrl}>
              <label className="mobile-field">
                <span>修改目标主机地址（更换域名/Origin 将清除旧令牌并需重新配对）</span>
                <input
                  type="text"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={editHostUrlInput}
                  onChange={(e) => setEditHostUrlInput(e.target.value)}
                  onBlur={() => {
                    const completed = completeGatewayBaseUrl(editHostUrlInput)
                    if (completed && completed !== editHostUrlInput) setEditHostUrlInput(completed)
                  }}
                  placeholder="https://my-pc.tailnet.ts.net"
                  required
                />
              </label>
              {editMixedWarning && (
                <div className="mobile-warn-banner">
                  <ShieldAlert size={14} style={{ verticalAlign: 'text-bottom', marginRight: 4 }} />
                  {editMixedWarning}
                </div>
              )}
              {editHostUrlError && <div className="mobile-error-banner">{editHostUrlError}</div>}
              <div className="mobile-gate-actions">
                <button
                  type="button"
                  onClick={() => {
                    setEditingHostUrl(false)
                    setEditHostUrlError(null)
                  }}
                >
                  取消
                </button>
                <button type="submit" className="primary">
                  {(() => {
                    try {
                      return resolveEditedMobileHostUrl(credential.baseUrl, editHostUrlInput)
                        .kind === 'cross-origin'
                        ? '切换地址并重新配对'
                        : '保存地址并重连'
                    } catch {
                      return '保存地址'
                    }
                  })()}
                </button>
              </div>
            </form>
          )}

          <div className="mobile-gate-actions">
            <button
              type="button"
              className="primary"
              onClick={() => void wsTransport.connect().catch(() => undefined)}
            >
              <RefreshCw size={14} /> 立即重试
            </button>
            <button
              type="button"
              onClick={() => {
                setEditHostUrlInput(credential.baseUrl)
                setEditHostUrlError(null)
                setEditingHostUrl((v) => !v)
              }}
            >
              <Pencil size={14} /> 修改地址
            </button>
          </div>
          <button
            type="button"
            className="danger mobile-btn-lg"
            onClick={() => {
              setBaseUrlInput(credential.baseUrl)
              setDeviceNameInput(credential.deviceName)
              handleSignOut()
            }}
          >
            清除凭据并重新配对
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="mobile-gate">
      <div className="mobile-gate-card">
        <div className="mobile-gate-brand">
          <PatchbayBrandLogo />
          <div>
            <div className="mobile-gate-title">Patchbay Remote</div>
            <div className="mobile-gate-sub">手机轻量审阅与审批视图 · 零业务离线缓存</div>
          </div>
        </div>

        {gateNotice && <div className="mobile-info-banner">{gateNotice}</div>}
        {gateError && <div className="mobile-error-banner">{gateError}</div>}

        {recentHosts.length > 0 && (
          <div className="mobile-recent-hosts">
            <div className="mobile-recent-hosts-title">
              <Globe size={13} /> 最近连接的主机（仅存地址，不含令牌）
            </div>
            <div className="mobile-recent-host-list">
              {recentHosts.map((host) => (
                <div key={host.baseUrl} className="mobile-recent-host-chip">
                  <button
                    type="button"
                    className="mobile-recent-host-select"
                    title={host.baseUrl}
                    onClick={() => handleSelectRecentHost(host)}
                  >
                    <span className="ellipsis">{host.alias}</span>
                  </button>
                  <button
                    type="button"
                    className="mobile-recent-host-remove"
                    aria-label={`移除最近主机 ${host.alias}`}
                    onClick={() => handleRemoveRecentHost(host.baseUrl)}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <form className="mobile-gate-form" onSubmit={(e) => void handleSubmitPairing(e)}>
          <div className="mobile-field">
            <label htmlFor="mobile-gateway-url">
              主机网关地址（经 Tailscale / Cloudflare / frp 暴露）
            </label>
            <div className="mobile-url-row">
              <input
                id="mobile-gateway-url"
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={baseUrlInput}
                onChange={(e) => {
                  healthProbeSeqRef.current += 1
                  setProbingHealth(false)
                  setBaseUrlInput(e.target.value)
                  if (healthResult) setHealthResult(null)
                }}
                onBlur={handleUrlBlur}
                placeholder="my-pc.tailnet.ts.net（失焦自动补全 https://）"
                required
              />
              <button
                type="button"
                className="mobile-health-btn"
                disabled={probingHealth || (!baseUrlInput.trim() && !getDefaultOriginUrl())}
                onClick={() => void handleTestConnectivity()}
              >
                <Wifi size={14} />
                {probingHealth ? '测通中…' : '测通'}
              </button>
            </div>
            {mixedContentWarning && (
              <div className="mobile-warn-banner">
                <ShieldAlert size={14} style={{ verticalAlign: 'text-bottom', marginRight: 4 }} />
                {mixedContentWarning}
              </div>
            )}
            {healthResult && (
              <div
                className={
                  healthResult.ok ? 'mobile-success-banner' : 'mobile-error-banner'
                }
              >
                {healthResult.ok
                  ? `✓ 网关连通正常（v${healthResult.version ?? '?'} · ${healthResult.latencyMs}ms）`
                  : healthResult.error}
              </div>
            )}
          </div>

          <label className="mobile-field">
            <span>8 位一次性配对码（主机「设置 → 远程访问」生成，120s 有效）</span>
            <input
              type="text"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              className={`mobile-code-input ${codeState.status === 'invalid-chars' ? 'is-invalid' : codeState.status === 'valid' ? 'is-valid' : ''}`}
              value={codeInput}
              onChange={(e) => setCodeInput(formatPairingCodeInput(e.target.value))}
              placeholder="例如 ABCD-2345"
              required
            />
            <span className={`mobile-code-hint tone-${codeState.status}`}>
              {codeState.message}
            </span>
          </label>

          <label className="mobile-field">
            <span>本设备名称（显示于主机设备管理与审计日志）</span>
            <input
              type="text"
              maxLength={160}
              value={deviceNameInput}
              onChange={(e) => setDeviceNameInput(e.target.value)}
              placeholder="iPhone Safari"
              required
            />
          </label>

          <button type="submit" className="primary mobile-btn-lg" disabled={submitting}>
            {submitting ? '正在配对并换取设备令牌…' : '配对并连接主机'}
          </button>
        </form>

        <div className="mobile-qr-helper">
          <div className="mobile-qr-btn-row">
            <button
              type="button"
              className="mobile-touch-btn"
              onClick={() => void handleReadClipboardQr()}
            >
              <ClipboardPaste size={15} /> 从剪贴板导入配对 JSON
            </button>
            <button
              type="button"
              className="ghost mobile-touch-btn"
              onClick={() => setShowQrPaste((v) => !v)}
            >
              {showQrPaste ? '收起手动粘贴' : '手动粘贴'}
            </button>
          </div>
          {showQrPaste && (
            <div className="mobile-qr-paste-box">
              <textarea
                rows={3}
                value={qrPasteInput}
                onChange={(e) => setQrPasteInput(e.target.value)}
                placeholder='{"v":1,"baseUrl":"https://...","code":"...","expiresAt":...}'
              />
              <button type="button" className="mobile-touch-btn" onClick={handleApplyQrPayload}>
                解析并填入表单
              </button>
            </div>
          )}
        </div>

        <div className="mobile-gate-footnote">
          安全说明：不启用业务数据离线缓存；设备 Token 仅经首帧 <code>auth.hello</code> 鉴权，绝不写入 URL Query；主机一键吊销后即时断开。
        </div>
      </div>
    </div>
  )
}
