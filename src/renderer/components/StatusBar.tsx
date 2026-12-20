import React, { useCallback, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ArrowUpCircle, BarChart3, Bell, BellOff, Monitor, Radio, Settings } from 'lucide-react'
import { decodeTruthyIdSig, encodeTruthyIdSig } from '@shared/runtimeGuards'
import { useChatStore } from '../stores/chatStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge } from '../transport/ElectronIpcTransport'
import { formatPrimaryShortcut } from '../utils/layoutClamp'
import { isSideChatSession } from '../utils/chatSelectionHelpers'
import { resolveEffectiveSessionStatus, resolveSessionStatusVisual } from '../utils/leftSidebarHelpers'

export const StatusBar: React.FC = () => {
  const {
    sessions,
    activeSessionId,
    settings,
    appUpdate,
    selectSession,
    setSettingsOpen,
    openSettingsTab,
    openSettingsSection,
    updateSettings
  } = useWorkspaceStore(
    useShallow((s) => ({
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      settings: s.settings,
      appUpdate: s.appUpdate,
      selectSession: s.selectSession,
      setSettingsOpen: s.setSettingsOpen,
      openSettingsTab: s.openSettingsTab,
      openSettingsSection: s.openSettingsSection,
      updateSettings: s.updateSettings
    }))
  )
  const [togglingDnd, setTogglingDnd] = useState(false)

  const caps = useRemoteCapabilities()
  const runningSessionSig = useChatStore((s) => encodeTruthyIdSig(s.sendingBySession))
  const sendingBySession = useMemo(() => decodeTruthyIdSig(runningSessionSig), [runningSessionSig])
  const profiles = useRemoteHostStore((s) => s.profiles)
  const activeProfileId = useRemoteHostStore((s) => s.activeProfileId)
  const connectionState = useRemoteHostStore((s) => s.connectionState)
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()

  const platformHint = useMemo(
    () => (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : ''),
    []
  )
  const settingsShortcut = formatPrimaryShortcut(',', platformHint)

  const isDesktopLocalMode = isLocalElectron && !caps.isRemote
  const dndEnabled = settings?.desktop?.notifications?.dnd === true

  const activeRemoteLabel = useMemo(() => {
    if (!caps.isRemote) return '本机'
    const profile = profiles.find((p) => p.id === activeProfileId)
    return profile?.alias || connectionState?.deviceName || '远程主机'
  }, [caps.isRemote, profiles, activeProfileId, connectionState?.deviceName])

  const remoteTone = useMemo<'local' | 'connected' | 'warn' | 'error'>(() => {
    if (!caps.isRemote) return 'local'
    const status = connectionState?.status
    if (status === 'connected') return 'connected'
    if (status === 'connecting' || status === 'reconnecting') return 'warn'
    return 'error'
  }, [caps.isRemote, connectionState?.status])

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
          <button
            type="button"
            className={`statusbar-item statusbar-host-btn tone-${remoteTone}`}
            title={
              caps.isRemote
                ? `当前已连接远程主机：${activeRemoteLabel}（点击管理连接或切回本机）`
                : '当前运行在本机工作台（点击连接远程主力机）'
            }
            aria-label={caps.isRemote ? `管理远程主机连接：${activeRemoteLabel}` : '连接远程主机'}
            onClick={openConnectView}
          >
            <span className={`statusbar-dot tone-${remoteTone}`} aria-hidden="true" />
            {caps.isRemote ? <Radio size={11} strokeWidth={2} /> : <Monitor size={11} strokeWidth={1.9} />}
            <span className="ellipsis">{activeRemoteLabel}</span>
          </button>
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
        {appUpdate?.status === 'update-available' && appUpdate.latestVersion && (
          <button
            type="button"
            className="statusbar-item statusbar-update-btn"
            title={`发现 Patchbay 新版本 v${appUpdate.latestVersion}（点击查看更新日志与下载链接）`}
            aria-label={`发现新版本 v${appUpdate.latestVersion}，点击查看更新`}
            onClick={() => openSettingsSection('general', 'section-app-updates')}
          >
            <ArrowUpCircle size={12} strokeWidth={1.9} />
            <span>更新 v{appUpdate.latestVersion}</span>
          </button>
        )}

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
