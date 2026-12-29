import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X
} from 'lucide-react'
import type { EngineId } from '@shared/events'
import type {
  EngineAuthStatusItem,
  EngineLoginAttemptSnapshot,
  EngineLoginFlowMethod,
  WorkBuddyAuthEnvironment
} from '@shared/types'
import { openExternalHref } from '../../hooks/markdownLink'
import { useChatStore } from '../../stores/chatStore'
import { confirmAction } from '../../stores/dialogStore'
import { pushToast } from '../../stores/toastStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { copyToClipboard } from '../../utils/clipboard'

export interface EngineAuthControlsProps {
  settingsOpen: boolean
  isReadOnlyRemote: boolean
  disabledReason?: string | null
  hostSessionKey: string
  onRefreshProbe?: () => Promise<void>
}

const ENGINE_DISPLAY_NAME: Record<EngineId, string> = {
  agy: 'Antigravity (agy)',
  codex: 'OpenAI Codex (codex)',
  workbuddy: 'WorkBuddy (codebuddy)'
}

const WORKBUDDY_ENV_BADGE: Record<string, string> = {
  internal: '国内版',
  external: '海外版',
  ioa: 'iOA',
  cloudhosted: '专有云',
  selfhosted: '企业专有域'
}

function getAuthStateBadge(item: EngineAuthStatusItem): {
  label: string
  tone: 'ok' | 'warn' | 'muted'
  dotColor: string
} {
  if (!item.available || item.state === 'unavailable') {
    return { label: '未检测到 CLI', tone: 'muted', dotColor: 'var(--text-2)' }
  }
  if (item.state === 'authenticated') {
    return { label: '已登录', tone: 'ok', dotColor: 'var(--green)' }
  }
  if (item.state === 'unauthenticated') {
    return { label: '未登录', tone: 'warn', dotColor: 'var(--amber)' }
  }
  return { label: '由 CLI 管理', tone: 'muted', dotColor: 'var(--text-2)' }
}

export const EngineAuthControls: React.FC<EngineAuthControlsProps> = ({
  settingsOpen,
  isReadOnlyRemote,
  disabledReason,
  hostSessionKey,
  onRefreshProbe
}) => {
  const [statuses, setStatuses] = useState<EngineAuthStatusItem[]>([])
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [reloadingEngine, setReloadingEngine] = useState<EngineId | 'all' | null>(null)
  const [startingLoginEngine, setStartingLoginEngine] = useState<EngineId | null>(null)
  const [loggingOutEngine, setLoggingOutEngine] = useState<EngineId | null>(null)
  const [activeAttempt, setActiveAttempt] = useState<EngineLoginAttemptSnapshot | null>(null)
  const [codeDraft, setCodeDraft] = useState('')
  const [submittingCode, setSubmittingCode] = useState(false)
  const [showWorkBuddyEnterprise, setShowWorkBuddyEnterprise] = useState(false)
  const [workBuddyEndpointDraft, setWorkBuddyEndpointDraft] = useState('')
  const [copiedValue, setCopiedValue] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const mountedRef = useRef(true)
  const statusSeqRef = useRef(0)
  const hostSessionKeyRef = useRef(hostSessionKey)
  hostSessionKeyRef.current = hostSessionKey
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const codeComposingRef = useRef(false)
  const endpointComposingRef = useRef(false)
  const lastAutoOpenedAttemptRef = useRef<string | null>(null)
  const reloadingInFlightRef = useRef(false)
  const queuedReloadTargetRef = useRef<EngineId | 'all' | null>(null)

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      statusSeqRef.current += 1
      stopPolling()
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [stopPolling])

  useEffect(() => {
    statusSeqRef.current += 1
    stopPolling()
    reloadingInFlightRef.current = false
    queuedReloadTargetRef.current = null
    setStatuses([])
    setActiveAttempt(null)
    setCodeDraft('')
    setShowWorkBuddyEnterprise(false)
    setWorkBuddyEndpointDraft('')
    setNotice(null)
    setLoadingStatus(false)
    setReloadingEngine(null)
    setStartingLoginEngine(null)
    setLoggingOutEngine(null)
  }, [hostSessionKey, stopPolling])

  const handleOpenExternalUrl = useCallback((url: string, label: string) => {
    const opened = openExternalHref(url)
    if (!opened) {
      pushToast({
        id: 'engine-auth-open-url-failed',
        tone: 'error',
        message: `无法自动拉起系统浏览器打开${label}，请点击「复制」按钮后手动粘贴到浏览器打开`,
        durationMs: 3600
      })
    }
  }, [])

  const loadStatuses = useCallback(
    async (forceRefresh = false) => {
      const reqSeq = ++statusSeqRef.current
      const hostKey = hostSessionKeyRef.current
      setLoadingStatus(true)
      try {
        const next = await transport.getEngineAuthStatus(
          isReadOnlyRemote ? undefined : { forceRefresh, includePendingAttempt: true }
        )
        if (!mountedRef.current || reqSeq !== statusSeqRef.current || hostKey !== hostSessionKeyRef.current) {
          return
        }
        setStatuses(next)
        if (!isReadOnlyRemote) {
          const restoredPending = next
            .map((item) => item.pendingAttempt)
            .find(
              (attempt): attempt is EngineLoginAttemptSnapshot =>
                Boolean(attempt && attempt.status === 'pending')
            )
          if (restoredPending) {
            // Avoid re-popping the browser automatically when restoring an already-started login
            lastAutoOpenedAttemptRef.current = restoredPending.attemptId
            setActiveAttempt((prev) =>
              prev && prev.status === 'pending' && prev.attemptId === restoredPending.attemptId
                ? restoredPending
                : prev && prev.status === 'pending'
                  ? prev
                  : restoredPending
            )
          }
        }
      } catch (err) {
        if (!mountedRef.current || reqSeq !== statusSeqRef.current || hostKey !== hostSessionKeyRef.current) {
          return
        }
        setNotice({
          ok: false,
          text: `检测引擎登录状态失败：${err instanceof Error ? err.message : String(err)}`
        })
      } finally {
        if (mountedRef.current && reqSeq === statusSeqRef.current && hostKey === hostSessionKeyRef.current) {
          setLoadingStatus(false)
        }
      }
    },
    [isReadOnlyRemote]
  )

  useEffect(() => {
    if (!settingsOpen) return
    void loadStatuses(false)
  }, [settingsOpen, hostSessionKey, loadStatuses])

  const handleCopyText = useCallback(async (text: string, label: string) => {
    const ok = await copyToClipboard(text)
    if (!ok) {
      pushToast({
        id: 'engine-auth-copy-error',
        tone: 'error',
        message: `剪贴板写入受限，请手动复制${label}`,
        durationMs: 2600
      })
      return
    }
    setCopiedValue(text)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      if (mountedRef.current) setCopiedValue(null)
    }, 1800)
  }, [])

  const handleReloadEngine = useCallback(
    async (
      target: EngineId | 'all',
      silentToast = false,
      options?: { queueIfBusy?: boolean }
    ) => {
      if (isReadOnlyRemote) return
      if (reloadingInFlightRef.current) {
        if (options?.queueIfBusy) {
          const prevQueued = queuedReloadTargetRef.current
          queuedReloadTargetRef.current =
            prevQueued && prevQueued !== target ? 'all' : target
        }
        return
      }
      const hostKey = hostSessionKeyRef.current
      reloadingInFlightRef.current = true
      setReloadingEngine(target)
      setNotice(null)
      try {
        const shouldRefreshWorkBuddyModels = target === 'workbuddy' || target === 'all'
        const res = await transport.reloadEngineRuntime({
          engines: target === 'all' ? undefined : [target],
          refreshAuth: true,
          refreshQuotas: true,
          refreshModels: shouldRefreshWorkBuddyModels
        })
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        setStatuses((prev) => {
          const updatedMap = new Map(prev.map((item) => [item.engine, item]))
          for (const item of res.items) {
            if (item.authStatus) {
              updatedMap.set(item.engine, item.authStatus)
            }
          }
          return (['agy', 'codex', 'workbuddy'] as EngineId[])
            .map((eng) => updatedMap.get(eng))
            .filter((x): x is EngineAuthStatusItem => Boolean(x))
        })
        if (shouldRefreshWorkBuddyModels) {
          void useChatStore.getState().loadEngineModels('workbuddy', { refresh: true }).catch(() => undefined)
        }
        setNotice({ ok: true, text: res.summary })
        if (!silentToast) {
          pushToast({
            id: `engine-reload-${target}`,
            tone: 'success',
            message: res.summary,
            durationMs: 3600
          })
        }
        if (onRefreshProbe) {
          void onRefreshProbe().catch(() => undefined)
        }
      } catch (err) {
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        setNotice({ ok: false, text: `热重载引擎失败：${msg}` })
      } finally {
        if (hostKey === hostSessionKeyRef.current) {
          reloadingInFlightRef.current = false
        }
        if (mountedRef.current && hostKey === hostSessionKeyRef.current) {
          setReloadingEngine(null)
          const nextQueued = queuedReloadTargetRef.current
          if (nextQueued) {
            queuedReloadTargetRef.current = null
            void handleReloadEngine(nextQueued, false, { queueIfBusy: false })
          }
        }
      }
    },
    [isReadOnlyRemote, onRefreshProbe]
  )

  // Poll pending login attempt until completion / failure / cancellation
  const activeAttemptId = activeAttempt?.attemptId ?? null
  const activeAttemptStatus = activeAttempt?.status ?? null
  const activeAttemptEngine = activeAttempt?.engine ?? null
  useEffect(() => {
    stopPolling()
    if (!activeAttemptId || activeAttemptStatus !== 'pending' || !activeAttemptEngine) return

    const attemptId = activeAttemptId
    const engine = activeAttemptEngine
    const hostKey = hostSessionKeyRef.current

    pollTimerRef.current = setInterval(() => {
      void transport
        .getEngineLoginAttempt(attemptId)
        .then((next) => {
          if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
          if (!next) {
            stopPolling()
            return
          }
          setActiveAttempt(next)
          if (next.status !== 'pending') {
            stopPolling()
            if (next.status === 'completed') {
              setCodeDraft('')
              setNotice({
                ok: true,
                text: next.message ?? `${engine.toUpperCase()} 官方登录已完成，正在热重载空闲进程并刷新配额…`
              })
              void handleReloadEngine(engine, false, { queueIfBusy: true })
            } else if (next.status === 'failed') {
              setNotice({
                ok: false,
                text: next.error ?? `${engine.toUpperCase()} 官方登录未完成。`
              })
            } else if (next.status === 'cancelled') {
              setNotice({ ok: true, text: next.message ?? '已取消登录。' })
            }
          }
        })
        .catch(() => {
          // Non-fatal transient poll error; next tick retries
        })
    }, 1200)

    return () => {
      stopPolling()
    }
  }, [activeAttemptId, activeAttemptStatus, activeAttemptEngine, stopPolling, handleReloadEngine])

  // Auto-open official Codex browser authUrl once when returned
  useEffect(() => {
    if (!activeAttempt || activeAttempt.status !== 'pending') return
    if (activeAttempt.engine === 'codex' && activeAttempt.method === 'browser' && activeAttempt.authUrl) {
      if (lastAutoOpenedAttemptRef.current !== activeAttempt.attemptId) {
        lastAutoOpenedAttemptRef.current = activeAttempt.attemptId
        handleOpenExternalUrl(activeAttempt.authUrl, '官方授权页')
      }
    }
  }, [activeAttempt, handleOpenExternalUrl])

  const handleStartLogin = useCallback(
    async (
      engine: EngineId,
      method: EngineLoginFlowMethod,
      workbuddyOptions?: {
        environment: WorkBuddyAuthEnvironment
        endpoint?: string
      }
    ) => {
      if (isReadOnlyRemote || startingLoginEngine !== null) return
      const hostKey = hostSessionKeyRef.current
      setStartingLoginEngine(engine)
      setNotice(null)
      setCodeDraft('')
      try {
        const snap = await transport.startEngineLogin({
          engine,
          method,
          ...(workbuddyOptions
            ? {
                workbuddyEnvironment: workbuddyOptions.environment,
                ...(workbuddyOptions.endpoint
                  ? { workbuddyEndpoint: workbuddyOptions.endpoint }
                  : {})
              }
            : {})
        })
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        setActiveAttempt(snap)
        if (workbuddyOptions?.environment === 'selfhosted' && snap.status !== 'failed') {
          setShowWorkBuddyEnterprise(false)
        }
        if (snap.status === 'completed') {
          void handleReloadEngine(engine, false, { queueIfBusy: true })
        } else if (snap.status === 'failed') {
          setNotice({ ok: false, text: snap.error ?? '发起官方登录失败。' })
        }
      } catch (err) {
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        setNotice({
          ok: false,
          text: `发起 ${engine.toUpperCase()} 官方登录失败：${err instanceof Error ? err.message : String(err)}`
        })
      } finally {
        if (mountedRef.current && hostKey === hostSessionKeyRef.current) {
          setStartingLoginEngine(null)
        }
      }
    },
    [isReadOnlyRemote, startingLoginEngine, handleReloadEngine]
  )

  const handleSubmitCode = useCallback(async () => {
    if (!activeAttempt || activeAttempt.status !== 'pending' || submittingCode) return
    const clean = codeDraft.trim()
    if (!clean) {
      setNotice({ ok: false, text: '请先粘贴浏览器授权页面返回的授权码。' })
      return
    }
    setSubmittingCode(true)
    setNotice(null)
    try {
      const next = await transport.submitEngineLoginCode(activeAttempt.attemptId, clean)
      if (!mountedRef.current) return
      setActiveAttempt(next)
      setCodeDraft('')
    } catch (err) {
      if (!mountedRef.current) return
      setNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (mountedRef.current) {
        setSubmittingCode(false)
      }
    }
  }, [activeAttempt, codeDraft, submittingCode])

  const handleCancelLogin = useCallback(async () => {
    if (!activeAttempt) return
    try {
      const next = await transport.cancelEngineLogin(activeAttempt.attemptId)
      if (!mountedRef.current) return
      setActiveAttempt(next)
      setCodeDraft('')
    } catch (err) {
      if (!mountedRef.current) return
      setNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    }
  }, [activeAttempt])

  const handleLogout = useCallback(
    async (engine: EngineId) => {
      if (isReadOnlyRemote || loggingOutEngine !== null) return
      const confirmed = await confirmAction({
        title: `退出 ${engine.toUpperCase()} 官方登录？`,
        message: `确认通过官方协议退出 ${ENGINE_DISPLAY_NAME[engine]} 登录状态吗？这将清除该 CLI 保存的本机登录态并释放空闲引擎进程（正在运行的会话不会被强杀）。`,
        confirmLabel: '确认退出登录',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return

      const hostKey = hostSessionKeyRef.current
      setLoggingOutEngine(engine)
      setNotice(null)
      try {
        const res = await transport.logoutEngine(engine)
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        setNotice({ ok: res.ok, text: res.message })
        await loadStatuses(true)
        if (res.ok && engine === 'workbuddy') {
          void useChatStore.getState().loadEngineModels('workbuddy', { refresh: true }).catch(() => undefined)
        }
      } catch (err) {
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        setNotice({
          ok: false,
          text: `退出登录失败：${err instanceof Error ? err.message : String(err)}`
        })
      } finally {
        if (mountedRef.current && hostKey === hostSessionKeyRef.current) {
          setLoggingOutEngine(null)
        }
      }
    },
    [isReadOnlyRemote, loggingOutEngine, loadStatuses]
  )

  const orderedItems: EngineAuthStatusItem[] =
    statuses.length > 0
      ? statuses
      : (['agy', 'codex', 'workbuddy'] as EngineId[]).map((engine) => ({
          engine,
          available: true,
          state: 'unknown',
          supportsOfficialLogin: true,
          supportsDeviceCodeLogin: engine === 'codex',
          supportsNoBrowserLogin: engine === 'agy',
          supportsLogout: true,
          message: loadingStatus ? '正在检测官方登录状态…' : '点击「检测登录态」读取当前认证信息。',
          checkedAt: 0
        }))

  return (
    <div>
      <div className="settings-section-head">
        <div>
          <h3 className="settings-section-title">引擎官方登录与热重载</h3>
          <p className="settings-section-desc">
            仅通过官方协议与 CLI（<code>agy login</code> / <code>codex app-server</code> / <code>codebuddy</code> 官方认证协议）完成登录与登出，绝不读写或托管外部凭据文件。WorkBuddy 区分国内版与海外版（两套账号独立），切换站点后将自动重载空闲进程并刷新可用模型列表（运行中会话不会被中断）。
          </p>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={loadingStatus}
            onClick={() => void loadStatuses(!isReadOnlyRemote)}
          >
            <RefreshCw size={13} className={loadingStatus ? 'spin' : undefined} />
            {loadingStatus ? '检测中...' : '检测登录态'}
          </button>
          <button
            type="button"
            disabled={isReadOnlyRemote || reloadingEngine !== null}
            title={
              isReadOnlyRemote
                ? disabledReason ?? '远端只读模式不支持热重载宿主机引擎进程'
                : '释放空闲 CLI 进程并刷新全部引擎登录态与配额（不中断运行中会话）'
            }
            onClick={() => void handleReloadEngine('all')}
          >
            <RotateCcw size={13} className={reloadingEngine === 'all' ? 'spin' : undefined} />
            {reloadingEngine === 'all' ? '热重载中...' : '热重载空闲引擎'}
          </button>
        </div>
      </div>

      <div className="settings-probe-grid">
        {orderedItems.map((item) => {
          const badge = getAuthStateBadge(item)
          const busy =
            startingLoginEngine === item.engine ||
            loggingOutEngine === item.engine ||
            reloadingEngine === item.engine ||
            reloadingEngine === 'all'
          const hostDisabled = isReadOnlyRemote || !item.available || busy

          return (
            <div key={item.engine} className="settings-probe-card">
              <div className="settings-probe-head">
                <span className="status-dot" style={{ background: badge.dotColor }} />
                <strong>{item.engine.toUpperCase()}</strong>
                <span className={`badge ${badge.tone === 'warn' ? 'warn' : ''}`}>
                  {badge.label}
                </span>
                {item.planType && item.planType !== 'unknown' && (
                  <span className="badge">{item.planType}</span>
                )}
                {item.authEnvironment && WORKBUDDY_ENV_BADGE[item.authEnvironment] && (
                  <span className="badge">{WORKBUDDY_ENV_BADGE[item.authEnvironment]}</span>
                )}
                {item.workspaceName && (
                  <span className="badge ellipsis" title={item.workspaceName}>
                    {item.workspaceName}
                  </span>
                )}
              </div>
              <div className="settings-probe-msg">{item.message}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {item.supportsOfficialLogin && item.engine !== 'workbuddy' && (
                  <button
                    type="button"
                    disabled={hostDisabled}
                    title={
                      isReadOnlyRemote
                        ? disabledReason ?? '仅本机桌面端支持发起官方登录'
                        : item.engine === 'codex'
                          ? '调用 Codex 官方协议在浏览器完成 ChatGPT OAuth 登录'
                          : '调用官方 agy login 在浏览器完成登录'
                    }
                    onClick={() => void handleStartLogin(item.engine, 'browser')}
                  >
                    {startingLoginEngine === item.engine ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <LogIn size={12} />
                    )}
                    <span>{item.state === 'authenticated' ? '重新登录' : '浏览器登录'}</span>
                  </button>
                )}
                {item.supportsOfficialLogin && item.engine === 'workbuddy' && (
                  <>
                    <button
                      type="button"
                      disabled={hostDisabled}
                      title={
                        isReadOnlyRemote
                          ? disabledReason ?? '仅本机桌面端支持发起官方登录'
                          : '通过官方认证协议登录 WorkBuddy 国内版（微信 / 腾讯云国内站）'
                      }
                      onClick={() =>
                        void handleStartLogin('workbuddy', 'browser', { environment: 'internal' })
                      }
                    >
                      {startingLoginEngine === 'workbuddy' ? (
                        <Loader2 size={12} className="spin" />
                      ) : (
                        <LogIn size={12} />
                      )}
                      <span>国内版登录</span>
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={hostDisabled}
                      title={
                        isReadOnlyRemote
                          ? disabledReason ?? '仅本机桌面端支持发起官方登录'
                          : '通过官方认证协议登录 WorkBuddy 海外版 / 国际版（Google / GitHub）'
                      }
                      onClick={() =>
                        void handleStartLogin('workbuddy', 'browser', { environment: 'external' })
                      }
                    >
                      <Globe size={12} />
                      <span>海外版登录</span>
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={hostDisabled}
                      title="登录企业专有域 / 私有化部署 WorkBuddy 服务"
                      onClick={() => setShowWorkBuddyEnterprise((prev) => !prev)}
                    >
                      <Building2 size={12} />
                      <span>企业专有域</span>
                    </button>
                  </>
                )}
                {item.supportsNoBrowserLogin && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={hostDisabled}
                    title="通过 agy login --no-browser 获取授权链接并在页面内回填授权码（适合浏览器多账号 Profile）"
                    onClick={() => void handleStartLogin(item.engine, 'no-browser')}
                  >
                    <KeyRound size={12} />
                    <span>链接/授权码登录</span>
                  </button>
                )}
                {item.supportsDeviceCodeLogin && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={hostDisabled}
                    title="通过 Codex 官方设备码流程登录（无需本地回调端口）"
                    onClick={() => void handleStartLogin(item.engine, 'device-code')}
                  >
                    <KeyRound size={12} />
                    <span>设备码登录</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ghost"
                  disabled={isReadOnlyRemote || busy}
                  title={`释放 ${item.engine.toUpperCase()} 空闲进程并刷新该引擎登录态与配额`}
                  onClick={() => void handleReloadEngine(item.engine)}
                >
                  <RotateCcw
                    size={12}
                    className={reloadingEngine === item.engine ? 'spin' : undefined}
                  />
                  <span>热重载</span>
                </button>
                {item.supportsLogout && item.state === 'authenticated' && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={hostDisabled}
                    title={`通过官方协议退出 ${item.engine.toUpperCase()} 登录`}
                    onClick={() => void handleLogout(item.engine)}
                  >
                    <LogOut size={12} />
                    <span>退出</span>
                  </button>
                )}
              </div>
              {item.engine === 'workbuddy' &&
                item.supportsOfficialLogin &&
                showWorkBuddyEnterprise && (
                  <div
                    style={{
                      display: 'flex',
                      gap: 6,
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      marginTop: 8
                    }}
                  >
                    <input
                      type="url"
                      style={{ flex: 1, minWidth: 180, fontFamily: 'var(--mono)', fontSize: 12 }}
                      placeholder="https://codebuddy.your-company.com"
                      value={workBuddyEndpointDraft}
                      disabled={hostDisabled}
                      onChange={(e) => setWorkBuddyEndpointDraft(e.target.value)}
                      onCompositionStart={() => {
                        endpointComposingRef.current = true
                      }}
                      onCompositionEnd={() => {
                        endpointComposingRef.current = false
                      }}
                      onKeyDown={(e) => {
                        if (
                          e.nativeEvent.isComposing ||
                          e.keyCode === 229 ||
                          endpointComposingRef.current
                        ) {
                          return
                        }
                        if (e.key === 'Enter' && workBuddyEndpointDraft.trim()) {
                          e.preventDefault()
                          void handleStartLogin('workbuddy', 'browser', {
                            environment: 'selfhosted',
                            endpoint: workBuddyEndpointDraft.trim()
                          })
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="primary"
                      disabled={hostDisabled || !workBuddyEndpointDraft.trim()}
                      onClick={() =>
                        void handleStartLogin('workbuddy', 'browser', {
                          environment: 'selfhosted',
                          endpoint: workBuddyEndpointDraft.trim()
                        })
                      }
                    >
                      <LogIn size={12} />
                      <span>发起登录</span>
                    </button>
                  </div>
                )}
            </div>
          )
        })}
      </div>

      {activeAttempt && (
        <div
          className="ide-settings-box"
          style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}
          role="status"
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {activeAttempt.status === 'pending' ? (
                <Loader2 size={14} className="spin" style={{ color: 'var(--accent)' }} />
              ) : activeAttempt.status === 'completed' ? (
                <CheckCircle2 size={14} style={{ color: 'var(--green)' }} />
              ) : (
                <AlertTriangle size={14} style={{ color: 'var(--amber)' }} />
              )}
              <strong>
                {ENGINE_DISPLAY_NAME[activeAttempt.engine]} ·{' '}
                {activeAttempt.status === 'pending'
                  ? '等待官方授权完成'
                  : activeAttempt.status === 'completed'
                    ? '登录已完成'
                    : activeAttempt.status === 'cancelled'
                      ? '已取消登录'
                      : '登录未完成'}
              </strong>
            </div>
            {activeAttempt.status === 'pending' ? (
              <button type="button" className="ghost" onClick={() => void handleCancelLogin()}>
                <X size={12} />
                <span>取消登录</span>
              </button>
            ) : (
              <button
                type="button"
                className="ghost"
                aria-label="关闭登录状态面板"
                onClick={() => setActiveAttempt(null)}
              >
                <X size={12} />
              </button>
            )}
          </div>

          {(activeAttempt.message || activeAttempt.error) && (
            <div style={{ fontSize: 12, color: activeAttempt.error ? 'var(--red)' : 'var(--text-1)' }}>
              {activeAttempt.error ?? activeAttempt.message}
            </div>
          )}

          {activeAttempt.status === 'pending' && activeAttempt.authUrl && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="primary"
                onClick={() => handleOpenExternalUrl(activeAttempt.authUrl!, '官方授权页')}
              >
                <ExternalLink size={12} />
                <span>在浏览器打开官方授权页</span>
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => void handleCopyText(activeAttempt.authUrl!, '授权链接')}
              >
                {copiedValue === activeAttempt.authUrl ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedValue === activeAttempt.authUrl ? '已复制链接' : '复制授权链接'}</span>
              </button>
            </div>
          )}

          {activeAttempt.status === 'pending' &&
            (activeAttempt.verificationUrl || activeAttempt.userCode) && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'var(--bg-2)',
                  border: '1px solid var(--border-subtle)'
                }}
              >
                {activeAttempt.userCode && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontSize: 12, color: 'var(--text-2)' }}>设备码：</span>
                    <code style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.08em' }}>
                      {activeAttempt.userCode}
                    </code>
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => void handleCopyText(activeAttempt.userCode!, '设备码')}
                    >
                      {copiedValue === activeAttempt.userCode ? (
                        <Check size={12} />
                      ) : (
                        <Copy size={12} />
                      )}
                      <span>{copiedValue === activeAttempt.userCode ? '已复制' : '复制'}</span>
                    </button>
                  </div>
                )}
                {activeAttempt.verificationUrl && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => handleOpenExternalUrl(activeAttempt.verificationUrl!, '设备验证页面')}
                  >
                    <ExternalLink size={12} />
                    <span>打开验证页面</span>
                  </button>
                )}
              </div>
            )}

          {activeAttempt.status === 'pending' && activeAttempt.awaitingCodeInput && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="password"
                autoComplete="off"
                style={{ flex: 1, minWidth: 220, fontFamily: 'var(--mono)', fontSize: 12 }}
                placeholder="粘贴浏览器授权页面返回的授权码（仅转发给官方 agy CLI，不落盘）"
                value={codeDraft}
                disabled={submittingCode}
                onChange={(e) => setCodeDraft(e.target.value)}
                onCompositionStart={() => {
                  codeComposingRef.current = true
                }}
                onCompositionEnd={() => {
                  codeComposingRef.current = false
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || codeComposingRef.current) {
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleSubmitCode()
                  }
                }}
              />
              <button
                type="button"
                className="primary"
                disabled={submittingCode || !codeDraft.trim()}
                onClick={() => void handleSubmitCode()}
              >
                {submittingCode ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
                <span>{submittingCode ? '提交中…' : '提交授权码'}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {notice && (
        <div
          className={`settings-inline-notice ${notice.ok ? 'ok' : 'error'}`}
          style={{ marginTop: 10 }}
          role={notice.ok ? 'status' : 'alert'}
        >
          {notice.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
          <span>{notice.text}</span>
        </div>
      )}
    </div>
  )
}
