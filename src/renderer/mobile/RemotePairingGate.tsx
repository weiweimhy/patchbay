import { resetAllWorkspaceStores } from '../stores/remoteHostStore'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { WsConnectionState } from '@shared/gateway'
import { defaultLocalTransport, setActiveTransport } from '../transport/ElectronIpcTransport'
import { WebSocketTransport } from '../transport/WebSocketTransport'
import {
  clearStoredMobileCredential,
  detectDefaultDeviceName,
  exchangePairingCode,
  formatPairingCodeDisplay,
  loadStoredMobileCredential,
  normalizeGatewayBaseUrl,
  parsePairingQrPayload,
  saveStoredMobileCredential,
  type StoredMobileCredential
} from './mobileCredentials'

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

export const RemotePairingGate: React.FC<RemotePairingGateProps> = ({ children }) => {
  const [credential, setCredential] = useState<StoredMobileCredential | null>(() =>
    loadStoredMobileCredential()
  )
  const [wsTransport, setWsTransport] = useState<WebSocketTransport | null>(null)
  const [connectionState, setConnectionState] = useState<WsConnectionState | null>(null)
  const [hasConnectedOnce, setHasConnectedOnce] = useState(false)

  // Pairing form state
  const [baseUrlInput, setBaseUrlInput] = useState<string>(() => getDefaultOriginUrl())
  const [codeInput, setCodeInput] = useState('')
  const [deviceNameInput, setDeviceNameInput] = useState<string>(() => detectDefaultDeviceName())
  const [qrPasteInput, setQrPasteInput] = useState('')
  const [showQrPaste, setShowQrPaste] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [gateNotice, setGateNotice] = useState<string | null>(null)
  const [gateError, setGateError] = useState<string | null>(null)

  const wsRef = useRef<WebSocketTransport | null>(null)

  const teardownTransport = useCallback((clearCreds: boolean, notice?: string) => {
    if (clearCreds) {
      clearStoredMobileCredential()
      setCredential(null)
    }
    const existing = wsRef.current
    wsRef.current = null
    try {
      existing?.dispose()
    } catch {
      // Ignore dispose errors during sign-out
    }
    try {
      resetAllWorkspaceStores()
    } catch {
      // Ignore store reset errors during sign-out
    }
    try {
      setActiveTransport(defaultLocalTransport, 'remote-ws')
    } catch {
      // Safe fallback if re-subscribing in non-Electron browser
    }
    setWsTransport(null)
    setConnectionState(null)
    setHasConnectedOnce(false)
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

  const handleSignOut = useCallback(() => {
    teardownTransport(true, '已退出当前远程连接并清除本机凭据（零业务数据残留）。')
  }, [teardownTransport])

  const handleApplyQrPayload = () => {
    setGateError(null)
    const parsed = parsePairingQrPayload(qrPasteInput)
    if (!parsed.ok) {
      setGateError(parsed.error)
      return
    }
    setBaseUrlInput(parsed.payload.baseUrl)
    setCodeInput(formatPairingCodeDisplay(parsed.payload.code))
    setQrPasteInput('')
    setShowQrPaste(false)
    setGateNotice('已从二维码载荷填入主机地址与一次性配对码，请点击「配对并连接」。')
  }

  const handleSubmitPairing = async (e: React.FormEvent) => {
    e.preventDefault()
    setGateError(null)
    setGateNotice(null)
    setSubmitting(true)
    try {
      const normalizedUrl = normalizeGatewayBaseUrl(baseUrlInput || getDefaultOriginUrl())
      const res = await exchangePairingCode({
        baseUrl: normalizedUrl,
        code: codeInput,
        deviceName: deviceNameInput,
        deviceKind: 'mobile-pwa'
      })
      const nextCred: StoredMobileCredential = {
        baseUrl: normalizedUrl,
        deviceId: res.deviceId,
        deviceName: deviceNameInput.trim(),
        token: res.token,
        pairedAt: Date.now()
      }
      saveStoredMobileCredential(nextCred)
      setCodeInput('')
      setCredential(nextCred)
    } catch (err) {
      setGateError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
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

    return (
      <div className="mobile-gate">
        <div className="mobile-gate-card">
          <div className="mobile-gate-brand">
            <img src="./icon.png" alt="Patchbay" className="mobile-gate-icon" />
            <div>
              <div className="mobile-gate-title">Patchbay Remote</div>
              <div className="mobile-gate-sub">正在建立加密 WebSocket 会话…</div>
            </div>
          </div>
          <div className="mobile-status-box">
            <div>
              <strong>目标主机：</strong>
              <code>{credential.baseUrl}</code>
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
                    ? `主机暂不可达，正在第 ${connectionState.reconnectAttempt} 次自动重试…`
                    : '连接中…'}
              </span>
            </div>
            {connectionState.lastError && (
              <div className="mobile-error-banner">{connectionState.lastError}</div>
            )}
          </div>
          <div className="mobile-gate-actions">
            <button
              type="button"
              className="primary"
              onClick={() => void wsTransport.connect().catch(() => undefined)}
            >
              立即重试
            </button>
            <button type="button" className="danger" onClick={handleSignOut}>
              清除凭据并重新配对
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="mobile-gate">
      <div className="mobile-gate-card">
        <div className="mobile-gate-brand">
          <img src="./icon.png" alt="Patchbay" className="mobile-gate-icon" />
          <div>
            <div className="mobile-gate-title">Patchbay Remote</div>
            <div className="mobile-gate-sub">手机轻量审阅与审批视图 · 零业务离线缓存</div>
          </div>
        </div>

        {gateNotice && <div className="mobile-info-banner">{gateNotice}</div>}
        {gateError && <div className="mobile-error-banner">{gateError}</div>}

        <form className="mobile-gate-form" onSubmit={(e) => void handleSubmitPairing(e)}>
          <label className="mobile-field">
            <span>主机网关地址（经 Tailscale / Cloudflare / frp 暴露）</span>
            <input
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              value={baseUrlInput}
              onChange={(e) => setBaseUrlInput(e.target.value)}
              placeholder="https://my-pc.tailnet.ts.net"
              required
            />
          </label>

          <label className="mobile-field">
            <span>8 位一次性配对码（主机「设置 → 远程访问」生成，120s 有效）</span>
            <input
              type="text"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              className="mobile-code-input"
              value={codeInput}
              onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
              placeholder="例如 ABCD-2345"
              required
            />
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
          <button
            type="button"
            className="ghost"
            onClick={() => setShowQrPaste((v) => !v)}
          >
            {showQrPaste ? '▾ 收起二维码载荷导入' : '▸ 粘贴主机二维码 JSON 载荷快速填入'}
          </button>
          {showQrPaste && (
            <div className="mobile-qr-paste-box">
              <textarea
                rows={3}
                value={qrPasteInput}
                onChange={(e) => setQrPasteInput(e.target.value)}
                placeholder='{"v":1,"baseUrl":"https://...","code":"...","expiresAt":...}'
              />
              <button type="button" onClick={handleApplyQrPayload}>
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
