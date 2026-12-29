import React, { useEffect, useMemo, useRef, useState } from 'react'
import '../styles/11-plugins-usage-remote.css'
import { useShallow } from 'zustand/react/shallow'
import { Check, Laptop, RefreshCw, X } from 'lucide-react'
import type { RemoteDiagnosticReport, WsConnectionState } from '@shared/gateway'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { diagnoseDesktopGateway, getActiveTransport } from '../transport/ElectronIpcTransport'
import { WebSocketTransport } from '../transport/WebSocketTransport'
import { RemoteDiagnosticsPanel } from './remote/RemoteDiagnosticsPanel'
import { SshForwardHelperCard } from './remote/SshForwardHelperCard'
import { pushModalEscape } from '../utils/modalEscapeStack'
import {
  completeRemoteHostBaseUrl,
  deriveHostConnectionBanner,
  detectDefaultDesktopDeviceName,
  formatPairingCodeDisplay,
  formatPairingCodeInput,
  getPairingCodeValidationState,
  isValidPairingCode,
  parsePairingQrPayload,
  summarizePolicyBadges,
  type SavedRemoteHostProfile
} from '../utils/remoteHostHelpers'
import { ModalShell } from './ModalShell'

function formatLastTime(ts: number | null): string {
  if (!ts) return '尚未连接'
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(ts)
  }
}

export const RemoteHostConnectView: React.FC = () => {
  const {
    mode,
    connectViewOpen,
    profiles,
    activeProfileId,
    connectionState,
    lastNotice,
    busy,
    connectingProfileId,
    error,
    closeConnectView,
    pairAndConnect,
    connectToProfile,
    switchToLocal,
    removeProfile,
    renameProfile,
    clearNotice,
    clearError
  } = useRemoteHostStore(
    useShallow((s) => ({
      mode: s.mode,
      connectViewOpen: s.connectViewOpen,
      profiles: s.profiles,
      activeProfileId: s.activeProfileId,
      connectionState: s.connectionState,
      lastNotice: s.lastNotice,
      busy: s.busy,
      connectingProfileId: s.connectingProfileId,
      error: s.error,
      closeConnectView: s.closeConnectView,
      pairAndConnect: s.pairAndConnect,
      connectToProfile: s.connectToProfile,
      switchToLocal: s.switchToLocal,
      removeProfile: s.removeProfile,
      renameProfile: s.renameProfile,
      clearNotice: s.clearNotice,
      clearError: s.clearError
    }))
  )

  const [aliasInput, setAliasInput] = useState('')
  const [baseUrlInput, setBaseUrlInput] = useState('')
  const [codeInput, setCodeInput] = useState('')
  const [deviceNameInput, setDeviceNameInput] = useState(() => detectDefaultDesktopDeviceName())
  const [showQrPaste, setShowQrPaste] = useState(false)
  const [qrPasteInput, setQrPasteInput] = useState('')
  const [localMsg, setLocalMsg] = useState<string | null>(null)
  const [localErr, setLocalErr] = useState<string | null>(null)
  const [diagReport, setDiagReport] = useState<RemoteDiagnosticReport | null>(null)
  const [runningDiag, setRunningDiag] = useState(false)
  const [diagError, setDiagError] = useState<string | null>(null)
  const [editingAliasId, setEditingAliasId] = useState<string | null>(null)
  const [editingAliasDraft, setEditingAliasDraft] = useState('')
  const baseUrlInputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)
  const diagSeqRef = useRef(0)
  const submitInFlightRef = useRef(false)
  const removeInFlightRef = useRef(false)
  const switchInFlightRef = useRef(false)
  const renameComposingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      diagSeqRef.current += 1
    }
  }, [])

  const codeValidation = useMemo(() => getPairingCodeValidationState(codeInput), [codeInput])
  const pairingCodeReady = isValidPairingCode(codeInput)

  // Reset transient feedback, QR paste drawer, and inline rename draft on open/close
  useEffect(() => {
    diagSeqRef.current += 1
    setRunningDiag(false)
    setLocalMsg(null)
    setLocalErr(null)
    setDiagReport(null)
    setDiagError(null)
    setEditingAliasId(null)
    setEditingAliasDraft('')
    setShowQrPaste(false)
    setQrPasteInput('')
  }, [connectViewOpen])

  // Register inline rename cancel on LIFO modalEscapeStack so Esc exits rename before closing modal
  useEffect(() => {
    if (!connectViewOpen || editingAliasId === null) return
    return pushModalEscape(() => {
      setEditingAliasId(null)
      setEditingAliasDraft('')
    })
  }, [connectViewOpen, editingAliasId])

  if (!connectViewOpen) return null

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null

  const runClientDiagnostic = async (targetUrl: string, deviceToken?: string | null) => {
    if (runningDiag) return
    const completed = completeRemoteHostBaseUrl(targetUrl) || targetUrl.trim()
    if (!completed) {
      setDiagError('请先填写主机入口地址再执行连接自检。')
      return
    }
    const seq = ++diagSeqRef.current
    setRunningDiag(true)
    setDiagError(null)
    try {
      const report = await diagnoseDesktopGateway({
        targetUrl: completed,
        mode: 'client-probe',
        deviceToken: deviceToken ?? null
      })
      if (mountedRef.current && seq === diagSeqRef.current) setDiagReport(report)
    } catch (err) {
      if (mountedRef.current && seq === diagSeqRef.current) {
        setDiagError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current && seq === diagSeqRef.current) setRunningDiag(false)
    }
  }

  const handleApplyQrPayload = () => {
    setLocalErr(null)
    clearError()
    const parsed = parsePairingQrPayload(qrPasteInput)
    if (!parsed.ok) {
      setLocalErr(parsed.error)
      return
    }
    setBaseUrlInput(parsed.payload.baseUrl)
    setCodeInput(formatPairingCodeDisplay(parsed.payload.code))
    setQrPasteInput('')
    setShowQrPaste(false)
    setLocalMsg('已从主机二维码载荷填入网关地址与 8 位一次性配对码，请点击「配对并连接远程主机」。')
  }

  const handleSubmitPair = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy || submitInFlightRef.current) return
    setLocalErr(null)
    setLocalMsg(null)
    clearError()
    const completedUrl = completeRemoteHostBaseUrl(baseUrlInput)
    if (!completedUrl) {
      setLocalErr('请输入主机隧道地址（如 my-pc.tailnet.ts.net 或 https://...）。')
      return
    }
    if (completedUrl !== baseUrlInput) {
      setBaseUrlInput(completedUrl)
    }
    if (!pairingCodeReady) {
      setLocalErr('请输入有效的 8 位一次性配对码（不含易混淆字符 0/1/I/L/O）。')
      return
    }
    if (!deviceNameInput.trim()) {
      setLocalErr('请输入本副机设备名称（用于主机设备列表与审计溯源）。')
      return
    }
    submitInFlightRef.current = true
    try {
      const created = await pairAndConnect({
        alias: aliasInput,
        baseUrl: completedUrl,
        code: codeInput,
        deviceName: deviceNameInput.trim(),
        onPaired: () => {
          if (mountedRef.current) {
            setCodeInput('')
          }
        }
      })
      if (created && mountedRef.current) {
        setAliasInput('')
        setBaseUrlInput('')
        setCodeInput('')
      }
    } catch (err) {
      if (mountedRef.current) {
        setLocalErr(err instanceof Error ? err.message : String(err))
      }
    } finally {
      submitInFlightRef.current = false
    }
  }

  const handleSwitchToLocal = async (notice: string) => {
    if (busy || switchInFlightRef.current) return
    switchInFlightRef.current = true
    setLocalErr(null)
    try {
      await switchToLocal(notice)
    } catch (err) {
      if (mountedRef.current) {
        setLocalErr(`切回本地工作台失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      switchInFlightRef.current = false
    }
  }

  const startRename = (p: SavedRemoteHostProfile) => {
    setEditingAliasId(p.id)
    setEditingAliasDraft(p.alias)
  }

  const cancelRename = () => {
    setEditingAliasId(null)
    setEditingAliasDraft('')
  }

  const commitRename = (profileId: string) => {
    renameProfile(profileId, editingAliasDraft)
    setEditingAliasId(null)
    setEditingAliasDraft('')
  }

  const handleRemoveProfile = async (p: SavedRemoteHostProfile, isCurrent: boolean) => {
    if (busy || removeInFlightRef.current) return
    removeInFlightRef.current = true
    try {
      const ok = await confirmAction({
        title: '移除已保存的远程主机',
        message: `确定从本机移除远程主机「${p.alias}」吗？`,
        details: isCurrent
          ? [
              `地址：${p.baseUrl}`,
              '该主机当前处于连接状态，移除后将立即断开远程会话并切回本地工作台。',
              '此操作仅删除本副机保存的别名与设备 Token，不影响主力机数据。'
            ]
          : [
              `地址：${p.baseUrl}`,
              '此操作仅删除本副机保存的别名与设备 Token，后续如需连接需在主力机重新生成配对码。'
            ],
        confirmLabel: '确认移除',
        tone: 'danger'
      })
      if (!ok || !mountedRef.current) return
      if (editingAliasId === p.id) {
        cancelRename()
      }
      await removeProfile(p.id)
    } catch (err) {
      if (mountedRef.current) {
        setLocalErr(`移除远程主机失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      removeInFlightRef.current = false
    }
  }

  return (
    <ModalShell
      open={connectViewOpen}
      onClose={closeConnectView}
      busy={busy}
      ariaLabel="连接远程主机（Remote Host 模式）"
      cardClassName="remote-host-modal"
      initialFocusRef={baseUrlInputRef}
    >
      <div className="panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
          <Laptop size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <strong>副机连接远程主机（Remote Host 模式）</strong>
          <span className="badge">
            {mode === 'remote-ws'
              ? `当前已连远程：${activeProfile?.alias ?? connectionState?.baseUrl ?? 'Remote'}`
              : '当前处于：本地工作台'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {mode === 'remote-ws' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSwitchToLocal('已切回本机工作台。')}
            >
              切回本地工作台
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            disabled={busy}
            title="关闭窗口 (Esc)"
            aria-label="关闭远程主机连接窗口"
            onClick={closeConnectView}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="modal-body">
        <div className="remote-host-info-box">
          <div>
            <strong>免配环境直连主力机完整四区工作台：</strong>
            支持复用完整项目树、对话流、CodeMirror 6 全文内联 Diff 与 Git/SVN 视图，并自动按主机{' '}
            <code>auth.ok.policy</code> 灰显受限高危操作。
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
            安全隔离：副机本地仅保存主机别名、规范化 URL 与设备 Token（绝不写入任何业务仓库）；Token 仅经首帧{' '}
            <code>auth.hello</code> 鉴权，主机离线时自动退避重连并按 <code>seq</code> 增量追帧。
          </div>
        </div>

        {lastNotice && (
          <div className="remote-host-banner info" role="status">
            <span>{lastNotice}</span>
            <button type="button" className="ghost" aria-label="关闭提示" onClick={clearNotice}>
              ×
            </button>
          </div>
        )}

        {localMsg && (
          <div className="remote-host-banner success" role="status">
            <span>{localMsg}</span>
            <button
              type="button"
              className="ghost"
              aria-label="关闭成功提示"
              onClick={() => setLocalMsg(null)}
            >
              ×
            </button>
          </div>
        )}

        {(error || localErr) && (
          <div className="remote-host-banner danger" role="alert">
            <span>{localErr ?? error}</span>
            <button
              type="button"
              className="ghost"
              aria-label="关闭错误提示"
              onClick={() => {
                setLocalErr(null)
                clearError()
              }}
            >
              ×
            </button>
          </div>
        )}

        {/* Saved Remote Host Profiles */}
        <div>
          <div className="section-title">
            <span>已保存的远程主机（仅存别名 / URL / 设备 Token）</span>
            <span>{profiles.length}</span>
          </div>

          {profiles.length === 0 ? (
            <div className="remote-host-empty">
              尚无已配对的远程主机。请在主力机打开「设置 → 远程访问」启动本地安全网关并生成 8 位一次性配对码，然后在下方完成首次配对。
            </div>
          ) : (
            <div className="remote-host-profile-list">
              {profiles.map((p) => {
                const isCurrent = mode === 'remote-ws' && activeProfileId === p.id
                const isConnectingThis = busy && connectingProfileId === p.id
                return (
                  <div
                    key={p.id}
                    className={`remote-host-profile-row ${isCurrent ? 'active' : ''}`}
                  >
                    <div className="remote-host-profile-meta">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {editingAliasId === p.id ? (
                          <>
                            <input
                              value={editingAliasDraft}
                              aria-label="编辑远程主机别名"
                              onChange={(e) => setEditingAliasDraft(e.target.value)}
                              onCompositionStart={() => {
                                renameComposingRef.current = true
                              }}
                              onCompositionEnd={() => {
                                renameComposingRef.current = false
                              }}
                              onKeyDown={(e) => {
                                if (
                                  e.nativeEvent.isComposing ||
                                  e.keyCode === 229 ||
                                  renameComposingRef.current
                                ) {
                                  return
                                }
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  commitRename(p.id)
                                }
                                if (e.key === 'Escape') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  e.nativeEvent?.stopPropagation?.()
                                  cancelRename()
                                }
                              }}
                              style={{ width: 180, padding: '2px 6px', fontSize: 12 }}
                              autoFocus
                            />
                            <button
                              type="button"
                              className="primary"
                              onClick={() => commitRename(p.id)}
                            >
                              保存
                            </button>
                            <button type="button" onClick={cancelRename}>
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <span
                              className="status-dot"
                              style={{
                                background: isCurrent
                                  ? connectionState?.status === 'connected'
                                    ? 'var(--green)'
                                    : 'var(--amber)'
                                  : 'var(--text-2)'
                              }}
                            />
                            <strong>{p.alias}</strong>
                            {isCurrent && <span className="badge">当前连接</span>}
                            <span className="badge">{p.deviceName}</span>
                          </>
                        )}
                      </div>
                      <div className="remote-host-profile-url" title={p.baseUrl}>
                        <code>{p.baseUrl}</code>
                        <span>· 最近连接：{formatLastTime(p.lastConnectedAt)}</span>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
                      {isCurrent ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSwitchToLocal('已断开远程主机并切回本地工作台。')}
                        >
                          断开切本地
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="primary"
                          disabled={busy}
                          onClick={() => void connectToProfile(p.id)}
                        >
                          {isConnectingThis ? '连接中…' : '连接主机'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy || runningDiag}
                        title="从本机发起 DNS / TLS / 网关身份 / WS / 已配对凭据分层自检"
                        onClick={() => void runClientDiagnostic(p.baseUrl, p.token)}
                      >
                        诊断
                      </button>
                      {editingAliasId !== p.id && (
                        <button type="button" disabled={busy} onClick={() => startRename(p)}>
                          重命名
                        </button>
                      )}
                      <button
                        type="button"
                        className="danger"
                        disabled={busy}
                        title="从副机移除此主机别名与设备 Token"
                        onClick={() => void handleRemoveProfile(p, isCurrent)}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* SSH LocalForward Helper (R1.4) */}
        <SshForwardHelperCard
          busy={busy}
          runningDiag={runningDiag}
          onApplyUrl={(url) => {
            setBaseUrlInput(url)
            setLocalMsg(`已填入 SSH 本地转发地址 ${url}，请输入主机一次性配对码并连接。`)
            baseUrlInputRef.current?.focus()
          }}
          onTestUrl={(url) => {
            void runClientDiagnostic(url)
          }}
        />

        {/* New Host Pairing Form */}
        <form className="remote-host-pair-form" onSubmit={(e) => void handleSubmitPair(e)}>
          <div className="section-title" style={{ marginBottom: 0 }}>
            <span>配对新的远程主机（经私网隧道、SSH 本地转发或自托管 HTTPS 入口）</span>
            <button
              type="button"
              className="ghost"
              onClick={() => setShowQrPaste((v) => !v)}
            >
              {showQrPaste ? '▾ 收起二维码 JSON 粘贴' : '▸ 粘贴主机二维码 JSON 快速填入'}
            </button>
          </div>

          {showQrPaste && (
            <div className="remote-host-qr-box">
              <textarea
                rows={2}
                style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                value={qrPasteInput}
                onChange={(e) => setQrPasteInput(e.target.value)}
                placeholder='{"v":1,"baseUrl":"https://host.tailnet.ts.net","code":"ABCD2345","expiresAt":...}'
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" onClick={handleApplyQrPayload}>
                  解析并填入表单
                </button>
              </div>
            </div>
          )}

          <div className="remote-host-form-grid">
            <label className="gateway-field">
              <span>主机隧道地址（必填，裸域名失焦自动补全 https://）</span>
              <input
                ref={baseUrlInputRef}
                type="text"
                inputMode="url"
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                onBlur={() => {
                  const completed = completeRemoteHostBaseUrl(baseUrlInput)
                  if (completed && completed !== baseUrlInput) {
                    setBaseUrlInput(completed)
                  }
                }}
                placeholder="my-pc.tailnet.ts.net 或 http://127.0.0.1:39281"
                disabled={busy}
                required
              />
            </label>

            <label className="gateway-field">
              <span>主机别名（可选，留空自动按地址生成）</span>
              <input
                type="text"
                maxLength={64}
                value={aliasInput}
                onChange={(e) => setAliasInput(e.target.value)}
                placeholder="例如：办公室主力机"
                disabled={busy}
              />
            </label>

            <label className="gateway-field">
              <span className="remote-host-code-label">
                <span>8 位一次性配对码（主机 120s 有效）</span>
                <span className={`remote-host-code-status ${codeValidation.status}`}>
                  {codeValidation.status === 'valid' && <Check size={11} strokeWidth={2.5} />}
                  {codeValidation.message}
                </span>
              </span>
              <input
                type="text"
                spellCheck={false}
                className={`remote-host-code-input ${
                  codeValidation.status === 'valid'
                    ? 'valid'
                    : codeValidation.status === 'invalid-chars'
                      ? 'invalid'
                      : ''
                }`}
                value={codeInput}
                onChange={(e) => setCodeInput(formatPairingCodeInput(e.target.value))}
                placeholder="例如 ABCD-2345"
                disabled={busy}
                required
              />
            </label>

            <label className="gateway-field">
              <span>本副机设备名称（显示于主机设备列表与审计日志）</span>
              <input
                type="text"
                maxLength={160}
                value={deviceNameInput}
                onChange={(e) => setDeviceNameInput(e.target.value)}
                placeholder="Patchbay Desktop (Windows)"
                disabled={busy}
                required
              />
            </label>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              disabled={busy || runningDiag || !baseUrlInput.trim()}
              onClick={() => void runClientDiagnostic(baseUrlInput)}
            >
              {runningDiag ? '自检中…' : '测试连通性'}
            </button>
            <button type="submit" className="primary" disabled={busy}>
              {busy ? '正在换票并连接主机…' : '配对并连接远程主机'}
            </button>
          </div>
        </form>

        {(diagReport || diagError || runningDiag) && (
          <RemoteDiagnosticsPanel
            title="访问端分层连接自检"
            report={diagReport}
            running={runningDiag}
            error={diagError}
            compact
          />
        )}
      </div>
    </ModalShell>
  )
}

interface RemoteHostStatusBarProps {
  isLocalElectron: boolean
  connectionState: WsConnectionState | null
  onSwitchToMobile?: () => void
  onBrowserRetryReconnect?: () => Promise<void> | void
  onBrowserSignOut?: () => void
}

export const RemoteHostStatusBar: React.FC<RemoteHostStatusBarProps> = ({
  isLocalElectron,
  connectionState,
  onSwitchToMobile,
  onBrowserRetryReconnect,
  onBrowserSignOut
}) => {
  const {
    mode,
    profiles,
    activeProfileId,
    busy,
    syncFeedback,
    openConnectView,
    retryReconnectNow,
    switchToLocal,
    clearSyncFeedback
  } = useRemoteHostStore(
    useShallow((s) => ({
      mode: s.mode,
      profiles: s.profiles,
      activeProfileId: s.activeProfileId,
      busy: s.busy,
      syncFeedback: s.syncFeedback,
      openConnectView: s.openConnectView,
      retryReconnectNow: s.retryReconnectNow,
      switchToLocal: s.switchToLocal,
      clearSyncFeedback: s.clearSyncFeedback
    }))
  )

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null
  const [nowTs, setNowTs] = useState(() => Date.now())
  const [reconnectingManual, setReconnectingManual] = useState(false)

  useEffect(() => {
    if (connectionState?.status !== 'reconnecting') return
    setNowTs(Date.now())
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [connectionState?.status, connectionState?.nextRetryAt])

  useEffect(() => {
    if (connectionState?.status === 'connected' || connectionState?.status === 'revoked') {
      setReconnectingManual(false)
    }
  }, [connectionState?.status])

  const policyBadges = useMemo(
    () => summarizePolicyBadges(connectionState?.policy),
    [connectionState?.policy]
  )

  const banner = useMemo(
    () =>
      deriveHostConnectionBanner({
        mode: isLocalElectron ? mode : 'remote-ws',
        hostAlias: activeProfile?.alias ?? connectionState?.deviceName ?? null,
        connectionState,
        syncFeedback,
        now: nowTs
      }),
    [isLocalElectron, mode, activeProfile?.alias, connectionState, syncFeedback, nowTs]
  )

  const handleManualReconnect = async () => {
    if (reconnectingManual) return
    setReconnectingManual(true)
    try {
      if (isLocalElectron) {
        await retryReconnectNow()
      } else if (onBrowserRetryReconnect) {
        await onBrowserRetryReconnect()
      } else {
        const active = getActiveTransport()
        if (active instanceof WebSocketTransport) {
          await active.connect()
        }
      }
    } catch {
      // Connection state listener surfaces any reconnect error in the banner
    } finally {
      setReconnectingManual(false)
    }
  }

  const handleSafeSwitchToLocal = async (notice: string) => {
    try {
      await switchToLocal(notice)
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `切回本地工作台失败：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }

  const hostLabel = activeProfile?.alias ?? connectionState?.deviceName ?? '远程主机'
  const hostTooltip = connectionState?.baseUrl
    ? `${hostLabel} (${connectionState.baseUrl})`
    : hostLabel

  const statusColor =
    connectionState?.status === 'connected'
      ? 'var(--green)'
      : connectionState?.status === 'revoked' || connectionState?.status === 'error'
        ? 'var(--red)'
        : 'var(--amber)'

  const policySummaryTooltip = useMemo(
    () => policyBadges.map((b) => `${b.label}：${b.title}`).join('\n'),
    [policyBadges]
  )
  const actionsDisabled = busy || reconnectingManual

  return (
    <div className="remote-host-chrome" role="region" aria-label="远程主机连接状态栏">
      <div className="remote-desktop-strip">
        <div className="remote-strip-left">
          <span className="status-dot" style={{ background: statusColor, flexShrink: 0 }} />
          <strong className="remote-strip-brand">
            {isLocalElectron ? 'Remote Host' : 'Patchbay Remote'}
          </strong>
          <span className="badge remote-strip-host-badge ellipsis" title={hostTooltip}>
            {hostLabel}
          </span>
          <div className="remote-strip-policies" title={policySummaryTooltip}>
            {policyBadges.map((b) => (
              <span
                key={b.label}
                className={`badge remote-strip-policy-badge ${b.allowed ? 'policy-allow' : 'policy-lock'}`}
                title={b.title}
              >
                {b.label}
              </span>
            ))}
          </div>
        </div>

        <div className="remote-strip-actions">
          {isLocalElectron ? (
            <>
              <button type="button" disabled={actionsDisabled} onClick={openConnectView}>
                切换远程主机
              </button>
                <button
                type="button"
                className="primary"
                disabled={actionsDisabled}
                onClick={() => void handleSafeSwitchToLocal('已切回本地工作台。')}
              >
                切回本地工作台
              </button>
            </>
          ) : (
            <>
              {onSwitchToMobile && (
                <button type="button" disabled={actionsDisabled} onClick={onSwitchToMobile}>
                  切换手机轻量视图
                </button>
              )}
              {onBrowserSignOut && (
                <button
                  type="button"
                  className="danger"
                  disabled={actionsDisabled}
                  onClick={onBrowserSignOut}
                >
                  退出远程连接
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {banner.visible && (
        <div
          className={`remote-host-offline-banner ${banner.tone}`}
          role={banner.tone === 'danger' ? 'alert' : 'status'}
        >
          <div className="remote-host-offline-copy">
            <strong>{banner.headline}</strong>
            <span>{banner.detail}</span>
          </div>
          <div className="remote-host-offline-actions">
            {banner.showReconnectNow && (
              <button
                type="button"
                className="primary"
                disabled={actionsDisabled}
                onClick={() => void handleManualReconnect()}
              >
                <RefreshCw size={12} className={reconnectingManual ? 'spin' : undefined} />
                {reconnectingManual ? '重连中…' : '立即重连'}
              </button>
            )}
            {banner.showRepairAction && isLocalElectron && (
              <button type="button" disabled={actionsDisabled} onClick={openConnectView}>
                重新配对主机
              </button>
            )}
            {!isLocalElectron &&
              onBrowserSignOut &&
              (banner.showRepairAction || banner.showReconnectNow || banner.tone === 'danger') && (
                <button type="button" disabled={actionsDisabled} onClick={onBrowserSignOut}>
                  返回配对页
                </button>
              )}
            {banner.showSwitchLocal && isLocalElectron && (
              <button
                type="button"
                disabled={actionsDisabled}
                onClick={() => void handleSafeSwitchToLocal('主机暂不可达，已切回本地工作台。')}
              >
                切回本地工作台
              </button>
            )}
            {banner.tone === 'success' && (
              <button
                type="button"
                className="ghost"
                onClick={clearSyncFeedback}
                title="关闭提示"
                aria-label="关闭同步提示"
              >
                ×
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
