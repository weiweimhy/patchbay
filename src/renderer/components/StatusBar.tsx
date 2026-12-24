import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowUpCircle,
  BarChart3,
  Bell,
  BellOff,
  Check,
  ChevronUp,
  Download,
  Loader2,
  Monitor,
  Radio,
  RefreshCw,
  RotateCcw,
  Settings,
  SlidersHorizontal
} from 'lucide-react'
import { decodeTruthyIdSig, encodeTruthyIdSig } from '@shared/runtimeGuards'
import type { WsConnectionStatus } from '@shared/gateway'
import { useChatStore } from '../stores/chatStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge } from '../transport/ElectronIpcTransport'
import {
  computeDownloadPercent,
  isDownloadMatchingRelease
} from '../utils/appUpdateUiHelpers'
import { isSideChatSession } from '../utils/chatSelectionHelpers'
import { formatPrimaryShortcut } from '../utils/layoutClamp'
import { resolveEffectiveSessionStatus, resolveSessionStatusVisual } from '../utils/leftSidebarHelpers'
import { pushModalEscape } from '../utils/modalEscapeStack'
import type { SavedRemoteHostProfile } from '../utils/remoteHostHelpers'

function formatCompactHostUrl(baseUrl: string): string {
  return baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}

function resolveRemoteStatusTag(status: WsConnectionStatus | undefined): string | null {
  if (status === 'connecting') return '连接中'
  if (status === 'reconnecting') return '重连中'
  if (status === 'disconnected') return '已断开'
  if (status === 'revoked') return '已吊销'
  if (status === 'error') return '异常'
  return null
}

export const StatusBar: React.FC = () => {
  const {
    sessions,
    activeSessionId,
    settings,
    appUpdate,
    appUpdateDownload,
    selectSession,
    setSettingsOpen,
    setUpdateModalOpen,
    openSettingsTab,
    openSettingsSection,
    updateSettings
  } = useWorkspaceStore(
    useShallow((s) => ({
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      settings: s.settings,
      appUpdate: s.appUpdate,
      appUpdateDownload: s.appUpdateDownload,
      selectSession: s.selectSession,
      setSettingsOpen: s.setSettingsOpen,
      setUpdateModalOpen: s.setUpdateModalOpen,
      openSettingsTab: s.openSettingsTab,
      openSettingsSection: s.openSettingsSection,
      updateSettings: s.updateSettings
    }))
  )
  const [togglingDnd, setTogglingDnd] = useState(false)
  const [hostMenuOpen, setHostMenuOpen] = useState(false)
  const [switchingHost, setSwitchingHost] = useState(false)
  const hostSwitcherRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)

  const caps = useRemoteCapabilities()
  const runningSessionSig = useChatStore((s) => encodeTruthyIdSig(s.sendingBySession))
  const sendingBySession = useMemo(() => decodeTruthyIdSig(runningSessionSig), [runningSessionSig])
  const {
    profiles,
    activeProfileId,
    connectionState,
    connectViewOpen,
    busy,
    connectingProfileId,
    openConnectView,
    connectToProfile,
    switchToLocal,
    retryReconnectNow
  } = useRemoteHostStore(
    useShallow((s) => ({
      profiles: s.profiles,
      activeProfileId: s.activeProfileId,
      connectionState: s.connectionState,
      connectViewOpen: s.connectViewOpen,
      busy: s.busy,
      connectingProfileId: s.connectingProfileId,
      openConnectView: s.openConnectView,
      connectToProfile: s.connectToProfile,
      switchToLocal: s.switchToLocal,
      retryReconnectNow: s.retryReconnectNow
    }))
  )
  const isLocalElectron = hasLocalIpcBridge()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const platformHint = useMemo(
    () => (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : ''),
    []
  )
  const settingsShortcut = formatPrimaryShortcut(',', platformHint)

  const isDesktopLocalMode = isLocalElectron && !caps.isRemote
  const dndEnabled = settings?.desktop?.notifications?.dnd === true
  const hasHostSwitchChoices = isLocalElectron && (profiles.length > 0 || caps.isRemote)
  const isHostBusy = busy || switchingHost

  const connectingProfile = useMemo(
    () => (connectingProfileId ? profiles.find((p) => p.id === connectingProfileId) ?? null : null),
    [profiles, connectingProfileId]
  )

  const activeRemoteLabel = useMemo(() => {
    if (!caps.isRemote) return '本机'
    const profile = profiles.find((p) => p.id === activeProfileId)
    return profile?.alias || connectionState?.deviceName || '远程主机'
  }, [caps.isRemote, profiles, activeProfileId, connectionState?.deviceName])

  const hostButtonLabel = useMemo(() => {
    if (isHostBusy) {
      if (connectingProfile) return `连接 ${connectingProfile.alias}…`
      return '切换中…'
    }
    return activeRemoteLabel
  }, [isHostBusy, connectingProfile, activeRemoteLabel])

  const remoteTone = useMemo<'local' | 'connected' | 'warn' | 'error'>(() => {
    if (!caps.isRemote) return 'local'
    const status = connectionState?.status
    if (status === 'connected') return 'connected'
    if (status === 'connecting' || status === 'reconnecting') return 'warn'
    return 'error'
  }, [caps.isRemote, connectionState?.status])

  const remoteStatusTag = useMemo(
    () => (caps.isRemote ? resolveRemoteStatusTag(connectionState?.status) : null),
    [caps.isRemote, connectionState?.status]
  )

  const activeProfileMissing = useMemo(
    () => caps.isRemote && (!activeProfileId || !profiles.some((p) => p.id === activeProfileId)),
    [caps.isRemote, activeProfileId, profiles]
  )

  const canRetryReconnect = useMemo(() => {
    if (!caps.isRemote) return false
    const status = connectionState?.status
    return status === 'reconnecting' || status === 'disconnected' || status === 'error'
  }, [caps.isRemote, connectionState?.status])

  useEffect(() => {
    if (!hasHostSwitchChoices || connectViewOpen) {
      setHostMenuOpen(false)
    }
  }, [hasHostSwitchChoices, connectViewOpen])

  useEffect(() => {
    if (!hostMenuOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (!hostSwitcherRef.current?.contains(e.target as Node)) {
        setHostMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    const popEscape = pushModalEscape(() => setHostMenuOpen(false))
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      popEscape()
    }
  }, [hostMenuOpen])

  const unreadSessions = useMemo(
    () =>
      sessions.filter((s) => {
        if (s.archivedAt || isSideChatSession(s)) return false
        const eff = resolveEffectiveSessionStatus(s, sendingBySession)
        return resolveSessionStatusVisual(eff).dotClass === 'completed-unread'
      }),
    [sessions, sendingBySession]
  )

  const nextUnreadSession = useMemo(() => {
    if (unreadSessions.length === 0) return null
    return unreadSessions.find((s) => s.id !== activeSessionId) ?? unreadSessions[0] ?? null
  }, [unreadSessions, activeSessionId])

  const handleHostButtonClick = useCallback(() => {
    if (!hasHostSwitchChoices) {
      openConnectView()
      return
    }
    setHostMenuOpen((open) => !open)
  }, [hasHostSwitchChoices, openConnectView])

  const handleSwitchToLocal = useCallback(async () => {
    if (!caps.isRemote) {
      setHostMenuOpen(false)
      return
    }
    if (isHostBusy) return
    setHostMenuOpen(false)
    setSwitchingHost(true)
    try {
      await switchToLocal('已切回本机工作台。')
      pushToast({
        id: 'statusbar-host-switch',
        tone: 'info',
        message: '已切回本机工作台',
        durationMs: 2200
      })
    } catch (err) {
      pushToast({
        id: 'statusbar-host-switch',
        tone: 'error',
        message: `切回本机工作台失败：${err instanceof Error ? err.message : String(err)}`,
        durationMs: 3200
      })
    } finally {
      if (mountedRef.current) {
        setSwitchingHost(false)
      }
    }
  }, [caps.isRemote, isHostBusy, switchToLocal])

  const handleRetryReconnect = useCallback(async () => {
    if (isHostBusy || !canRetryReconnect) return
    setHostMenuOpen(false)
    setSwitchingHost(true)
    try {
      await retryReconnectNow()
    } catch (err) {
      pushToast({
        id: 'statusbar-host-switch',
        tone: 'error',
        message: `重连远程主机失败：${err instanceof Error ? err.message : String(err)}`,
        durationMs: 3200
      })
    } finally {
      if (mountedRef.current) {
        setSwitchingHost(false)
      }
    }
  }, [isHostBusy, canRetryReconnect, retryReconnectNow])

  const handleConnectProfile = useCallback(
    async (profile: SavedRemoteHostProfile) => {
      const isCurrent = caps.isRemote && activeProfileId === profile.id
      if (isCurrent) {
        if (canRetryReconnect) {
          await handleRetryReconnect()
        } else {
          setHostMenuOpen(false)
        }
        return
      }
      if (isHostBusy) return
      setSwitchingHost(true)
      try {
        const connected = await connectToProfile(profile.id)
        if (!mountedRef.current) return
        if (connected) {
          setHostMenuOpen(false)
          pushToast({
            id: 'statusbar-host-switch',
            tone: 'success',
            message: `已切换至远程主机：${profile.alias}`,
            durationMs: 2400
          })
        } else {
          const errMsg =
            useRemoteHostStore.getState().error || `连接远程主机「${profile.alias}」失败`
          pushToast({
            id: 'statusbar-host-switch',
            tone: 'error',
            message: errMsg,
            durationMs: 3600
          })
        }
      } catch (err) {
        if (mountedRef.current) {
          pushToast({
            id: 'statusbar-host-switch',
            tone: 'error',
            message: `连接远程主机失败：${err instanceof Error ? err.message : String(err)}`,
            durationMs: 3600
          })
        }
      } finally {
        if (mountedRef.current) {
          setSwitchingHost(false)
        }
      }
    },
    [caps.isRemote, activeProfileId, canRetryReconnect, handleRetryReconnect, isHostBusy, connectToProfile]
  )

  const handleOpenManageModal = useCallback(() => {
    setHostMenuOpen(false)
    openConnectView()
  }, [openConnectView])

  const handleToggleDnd = useCallback(async () => {
    if (!isDesktopLocalMode || togglingDnd) return
    const currentDesktop = settings?.desktop ?? {
      closeBehavior: 'ask' as const,
      trayEnabled: true,
      notifications: {
        enabled: true,
        onApproval: true,
        onCompleted: true,
        onError: true,
        soundEnabled: false,
        dnd: false
      }
    }
    const nextDnd = !currentDesktop.notifications.dnd
    setTogglingDnd(true)
    try {
      await updateSettings({
        desktop: {
          ...currentDesktop,
          notifications: {
            ...currentDesktop.notifications,
            dnd: nextDnd
          }
        }
      })
      pushToast({
        id: 'statusbar-dnd-toggle',
        tone: nextDnd ? 'warn' : 'info',
        message: nextDnd
          ? '已开启免打扰：窗口失焦时静默桌面通知与提示音'
          : '已关闭免打扰：恢复桌面通知推送',
        durationMs: 2200
      })
    } catch (err) {
      pushToast({
        id: 'statusbar-dnd-toggle',
        tone: 'error',
        message: `切换免打扰失败：${err instanceof Error ? err.message : String(err)}`,
        durationMs: 3000
      })
    } finally {
      setTogglingDnd(false)
    }
  }, [isDesktopLocalMode, togglingDnd, settings, updateSettings])

  return (
    <footer className="app-statusbar" role="contentinfo" aria-label="全局状态栏">
      <div className="statusbar-left">
        {isLocalElectron ? (
          <div className="statusbar-host-switcher" ref={hostSwitcherRef}>
            <button
              type="button"
              className={`statusbar-item statusbar-host-btn tone-${remoteTone} ${hostMenuOpen ? 'is-open' : ''}`}
              title={
                hasHostSwitchChoices
                  ? caps.isRemote
                    ? `当前已连接远程主机：${activeRemoteLabel}（点击快速切换本机或远程主机）`
                    : `当前运行在本机工作台（点击快速切换已保存的 ${profiles.length} 台远程主机）`
                  : '当前运行在本机工作台（点击连接远程主力机）'
              }
              aria-label={
                hasHostSwitchChoices
                  ? `切换本机或远程主机（当前：${activeRemoteLabel}）`
                  : '连接远程主机'
              }
              aria-haspopup={hasHostSwitchChoices ? 'menu' : 'dialog'}
              aria-expanded={hasHostSwitchChoices ? hostMenuOpen : undefined}
              onClick={handleHostButtonClick}
            >
              <span className={`statusbar-dot tone-${remoteTone}`} aria-hidden="true" />
              {isHostBusy ? (
                <Loader2 size={11} strokeWidth={2} className="spin" />
              ) : caps.isRemote ? (
                <Radio size={11} strokeWidth={2} />
              ) : (
                <Monitor size={11} strokeWidth={1.9} />
              )}
              <span className="ellipsis">{hostButtonLabel}</span>
              {hasHostSwitchChoices && (
                <ChevronUp
                  size={10}
                  strokeWidth={2}
                  className={`statusbar-host-chevron ${hostMenuOpen ? 'is-open' : ''}`}
                  aria-hidden="true"
                />
              )}
            </button>

            {hostMenuOpen && hasHostSwitchChoices && (
              <div
                className="statusbar-host-popover"
                role="menu"
                aria-label="切换本机或远程主机"
              >
                <div className="statusbar-host-popover-head">
                  <span>切换工作台主机</span>
                  {isHostBusy && <span className="statusbar-host-popover-busy">切换中…</span>}
                </div>

                <div className="statusbar-host-popover-list">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={!caps.isRemote}
                    disabled={isHostBusy}
                    className={`statusbar-host-option ${!caps.isRemote ? 'is-active' : ''}`}
                    onClick={() => void handleSwitchToLocal()}
                  >
                    <span className="statusbar-dot tone-local" aria-hidden="true" />
                    <Monitor size={13} strokeWidth={1.9} className="statusbar-host-option-icon" />
                    <span className="statusbar-host-option-meta">
                      <span className="statusbar-host-option-name ellipsis">本机</span>
                      <span className="statusbar-host-option-sub ellipsis">本地工作台</span>
                    </span>
                    {!caps.isRemote && (
                      <Check size={12} strokeWidth={2.3} className="statusbar-host-option-check" />
                    )}
                  </button>

                  {(profiles.length > 0 || activeProfileMissing) && (
                    <div className="statusbar-host-popover-section">远程主机</div>
                  )}

                  {activeProfileMissing && (
                    <div className="statusbar-host-option is-active is-static">
                      <span className={`statusbar-dot tone-${remoteTone}`} aria-hidden="true" />
                      <Radio size={13} strokeWidth={2} className="statusbar-host-option-icon" />
                      <span className="statusbar-host-option-meta">
                        <span className="statusbar-host-option-name ellipsis">{activeRemoteLabel}</span>
                        <span className="statusbar-host-option-sub ellipsis">
                          {connectionState?.baseUrl
                            ? formatCompactHostUrl(connectionState.baseUrl)
                            : '当前远程会话'}
                        </span>
                      </span>
                      {remoteStatusTag ? (
                        <span className={`statusbar-host-option-status tone-${remoteTone}`}>
                          {remoteStatusTag}
                        </span>
                      ) : (
                        <Check size={12} strokeWidth={2.3} className="statusbar-host-option-check" />
                      )}
                    </div>
                  )}

                  {profiles.map((profile) => {
                    const isCurrent = caps.isRemote && activeProfileId === profile.id
                    const isConnectingThis = busy && connectingProfileId === profile.id
                    const dotTone = isCurrent ? remoteTone : 'idle'
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isCurrent}
                        disabled={isHostBusy && !isConnectingThis}
                        className={`statusbar-host-option ${isCurrent ? 'is-active' : ''}`}
                        title={`${profile.alias} (${profile.baseUrl})`}
                        onClick={() => void handleConnectProfile(profile)}
                      >
                        <span className={`statusbar-dot tone-${dotTone}`} aria-hidden="true" />
                        <Radio size={13} strokeWidth={2} className="statusbar-host-option-icon" />
                        <span className="statusbar-host-option-meta">
                          <span className="statusbar-host-option-name ellipsis">{profile.alias}</span>
                          <span className="statusbar-host-option-sub ellipsis">
                            {formatCompactHostUrl(profile.baseUrl)}
                          </span>
                        </span>
                        {isConnectingThis ? (
                          <span className="statusbar-host-option-status tone-warn">
                            <Loader2 size={11} strokeWidth={2} className="spin" />
                            <span>连接中</span>
                          </span>
                        ) : isCurrent ? (
                          remoteStatusTag ? (
                            <span className={`statusbar-host-option-status tone-${remoteTone}`}>
                              {remoteStatusTag}
                            </span>
                          ) : (
                            <Check size={12} strokeWidth={2.3} className="statusbar-host-option-check" />
                          )
                        ) : null}
                      </button>
                    )
                  })}
                </div>

                <div className="statusbar-host-popover-divider" />

                <div className="statusbar-host-popover-footer">
                  {canRetryReconnect && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={isHostBusy}
                      className="statusbar-host-action-btn"
                      onClick={() => void handleRetryReconnect()}
                    >
                      <RefreshCw size={12} strokeWidth={2} />
                      <span>立即重连当前主机</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={isHostBusy}
                    className="statusbar-host-action-btn"
                    onClick={handleOpenManageModal}
                  >
                    <SlidersHorizontal size={12} strokeWidth={1.9} />
                    <span>管理 / 配对远程主机…</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <span
            className={`statusbar-item statusbar-host-static tone-${remoteTone}`}
            title={`远程主机：${activeRemoteLabel}`}
          >
            <span className={`statusbar-dot tone-${remoteTone}`} aria-hidden="true" />
            <Radio size={11} strokeWidth={2} />
            <span className="ellipsis">{activeRemoteLabel}</span>
          </span>
        )}

        {unreadSessions.length > 0 && nextUnreadSession && (
          <button
            type="button"
            className="statusbar-item statusbar-unread-btn"
            title={`当前有 ${unreadSessions.length} 个已完成未读会话（点击跳转：${nextUnreadSession.title}）`}
            aria-label={`当前有 ${unreadSessions.length} 个已完成未读会话`}
            onClick={() => void selectSession(nextUnreadSession.id)}
          >
            <span className="statusbar-dot tone-connected" aria-hidden="true" />
            <span>{unreadSessions.length} 未读</span>
          </button>
        )}
      </div>

      <div className="statusbar-right">
        {(() => {
          const matchingDownload =
            isDesktopLocalMode && isDownloadMatchingRelease(appUpdateDownload, appUpdate)
              ? appUpdateDownload
              : null
          const activeDownload =
            isDesktopLocalMode &&
            (appUpdateDownload?.phase === 'downloading' ||
              appUpdateDownload?.phase === 'verifying' ||
              appUpdateDownload?.phase === 'installing')
              ? appUpdateDownload
              : matchingDownload
          const dlPhase = activeDownload?.phase ?? 'idle'
          const dlPercent = isDesktopLocalMode ? computeDownloadPercent(activeDownload) : null
          const isReady = dlPhase === 'ready' && Boolean(activeDownload?.verified)
          const isDownloading = dlPhase === 'downloading'
          const isVerifying = dlPhase === 'verifying'
          const isInstalling = dlPhase === 'installing'
          const showBadge =
            isReady ||
            isDownloading ||
            isVerifying ||
            isInstalling ||
            (appUpdate?.status === 'update-available' && Boolean(appUpdate.latestVersion))

          if (!showBadge) return null

          const versionLabel = activeDownload?.targetVersion || appUpdate?.latestVersion || ''
          const handleOpenUpdate = () => {
            if (isDesktopLocalMode) {
              setUpdateModalOpen(true)
            } else {
              openSettingsSection('general', 'section-app-updates')
            }
          }

          if (isReady) {
            return (
              <button
                type="button"
                className="statusbar-item statusbar-update-btn is-ready"
                title={`Patchbay v${versionLabel} 已下载并校验完成，点击立即退出并更新`}
                aria-label={`新版本 v${versionLabel} 已就绪，点击重启更新`}
                onClick={handleOpenUpdate}
              >
                <RotateCcw size={12} strokeWidth={2} />
                <span>重启更新 v{versionLabel}</span>
              </button>
            )
          }

          if (isDownloading || isVerifying || isInstalling) {
            const label = isInstalling
              ? '正在更新…'
              : isVerifying
                ? '校验更新…'
                : dlPercent !== null
                  ? `下载更新 ${dlPercent}%`
                  : '下载更新中…'
            return (
              <button
                type="button"
                className="statusbar-item statusbar-update-btn is-downloading"
                title="点击查看更新下载进度"
                aria-label={label}
                onClick={handleOpenUpdate}
              >
                {isDownloading ? (
                  <Download size={12} strokeWidth={2} />
                ) : (
                  <Loader2 size={12} strokeWidth={2} className="spin" />
                )}
                <span>{label}</span>
              </button>
            )
          }

          return (
            <button
              type="button"
              className="statusbar-item statusbar-update-btn"
              title={`发现 Patchbay 新版本 v${versionLabel}（点击下载并一键更新）`}
              aria-label={`发现新版本 v${versionLabel}，点击查看更新`}
              onClick={handleOpenUpdate}
            >
              <ArrowUpCircle size={12} strokeWidth={1.9} />
              <span>更新 v{versionLabel}</span>
            </button>
          )
        })()}

        <button
          type="button"
          className="statusbar-item"
          title="全局 Token 用量账本与统计报表"
          aria-label="打开 Token 用量账本"
          onClick={() => openSettingsTab('usage')}
        >
          <BarChart3 size={12} strokeWidth={1.8} />
          <span>用量</span>
        </button>

        {isDesktopLocalMode && (
          <button
            type="button"
            className={`statusbar-item statusbar-dnd-btn ${dndEnabled ? 'is-dnd' : ''}`}
            disabled={togglingDnd}
            title={
              dndEnabled
                ? '免打扰已开启（点击恢复失焦桌面通知与提示音）'
                : '桌面通知已开启（点击开启免打扰，静默失焦通知与提示音）'
            }
            aria-label={dndEnabled ? '关闭桌面通知免打扰' : '开启桌面通知免打扰'}
            aria-pressed={dndEnabled}
            onClick={() => void handleToggleDnd()}
          >
            {dndEnabled ? (
              <>
                <BellOff size={12} strokeWidth={1.9} />
                <span>免打扰</span>
              </>
            ) : (
              <Bell size={12} strokeWidth={1.8} />
            )}
          </button>
        )}

        <button
          type="button"
          className="statusbar-item"
          title={`设置中心 (${settingsShortcut} · 含全局用量账本与上下文策略)`}
          aria-label={`打开设置中心 (${settingsShortcut})`}
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={12} strokeWidth={1.8} />
          <span>设置</span>
        </button>
      </div>
    </footer>
  )
}
