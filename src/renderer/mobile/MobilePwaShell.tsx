import React, { useCallback, useEffect, useMemo, useState } from 'react'
import '../styles/03-chat-markdown.css'
import '../styles/04a-lightbox.css'
import '../styles/10-modals-settings.css'
import './mobile.css'
import { useShallow } from 'zustand/react/shallow'
import {
  FileDiff,
  FolderTree,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  Monitor,
  RefreshCw,
  ShieldAlert,
  Terminal,
  X
} from 'lucide-react'
import type { WsConnectionState } from '@shared/gateway'
import { decodeApprovalCountSig, encodeApprovalCountSig } from '@shared/runtimeGuards'
import { useChatStore } from '../stores/chatStore'
import { useHandoffStore } from '../stores/handoffStore'
import { useFollowUpQueueStore } from '../utils/followUpQueueStore'
import { usePromptStashStore } from '../utils/promptStashStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { MobileBoardTab } from './MobileBoardTab'
import { MobileChangesTab } from './MobileChangesTab'
import { MobileChatTab } from './MobileChatTab'
import { MobileFilesTab } from './MobileFilesTab'
import { MobileTerminalTab } from './MobileTerminalTab'
import { bindMobileVisualViewportHeight } from './mobileViewport'
import { computeRetryCountdownSeconds, detectWeakNetworkState } from './weakNetworkHelpers'

export type MobileTabId = 'board' | 'chat' | 'changes' | 'files' | 'terminal'

interface MobilePwaShellProps {
  connectionState: WsConnectionState | null
  hostUrl?: string | null
  deviceName?: string | null
  isRemoteMode: boolean
  canSwitchToDesktop: boolean
  onSwitchToDesktop?: () => void
  onRetryReconnect?: () => Promise<void> | void
  onSignOut?: () => void
  syncNotice?: string | null
  onDismissSyncNotice?: () => void
}

interface NetworkInfoLike {
  effectiveType?: string
  saveData?: boolean
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

function readNavigatorNetwork(): { online: boolean; effectiveType: string | null; saveData: boolean } {
  if (typeof navigator === 'undefined') {
    return { online: true, effectiveType: null, saveData: false }
  }
  const conn = (navigator as Navigator & { connection?: NetworkInfoLike }).connection
  return {
    online: navigator.onLine !== false,
    effectiveType: typeof conn?.effectiveType === 'string' ? conn.effectiveType : null,
    saveData: Boolean(conn?.saveData)
  }
}

export const MobilePwaShell: React.FC<MobilePwaShellProps> = ({
  connectionState,
  hostUrl = null,
  deviceName = null,
  isRemoteMode,
  canSwitchToDesktop,
  onSwitchToDesktop,
  onRetryReconnect,
  onSignOut,
  syncNotice,
  onDismissSyncNotice
}) => {
  const { projects, sessions, activeSessionId, selectSession } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      selectSession: s.selectSession
    }))
  )
  const approvalCountSig = useChatStore((s) => encodeApprovalCountSig(s.approvalsBySession))
  const approvalsBySession = useMemo(
    () => decodeApprovalCountSig(approvalCountSig),
    [approvalCountSig]
  )

  const [activeTab, setActiveTab] = useState<MobileTabId>('board')
  const [visitedTabs, setVisitedTabs] = useState<Record<MobileTabId, boolean>>({
    board: true,
    chat: false,
    changes: false,
    files: false,
    terminal: false
  })
  const canUseMobileTerminal = Boolean(
    connectionState?.policy?.allowRemoteTerminal &&
      (connectionState.policy.deviceKind === 'remote-desktop' ||
        connectionState.policy.allowRemoteMobileTerminal === true)
  )

  useEffect(() => {
    if (!canUseMobileTerminal && activeTab === 'terminal') {
      setActiveTab('board')
    }
  }, [canUseMobileTerminal, activeTab])
  const [manualDataSaver, setManualDataSaver] = useState(false)
  const [netInfo, setNetInfo] = useState(readNavigatorNetwork)
  const [signOutSheetOpen, setSignOutSheetOpen] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [composerFocused, setComposerFocused] = useState(false)
  const [pendingOpenFile, setPendingOpenFile] = useState<{
    projectId: string
    relPath: string
    nonce: number
  } | null>(null)
  const handleOpenFileFromChat = useCallback((projectId: string, relPath: string) => {
    setPendingOpenFile((prev) => ({ projectId, relPath, nonce: (prev?.nonce ?? 0) + 1 }))
    setActiveTab('files')
  }, [])

  useEffect(() => {
    setVisitedTabs((prev) => (prev[activeTab] ? prev : { ...prev, [activeTab]: true }))
  }, [activeTab])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const sync = () => setNetInfo(readNavigatorNetwork())
    window.addEventListener('online', sync)
    window.addEventListener('offline', sync)
    const conn = (navigator as Navigator & { connection?: NetworkInfoLike }).connection
    conn?.addEventListener?.('change', sync)
    return () => {
      window.removeEventListener('online', sync)
      window.removeEventListener('offline', sync)
      conn?.removeEventListener?.('change', sync)
    }
  }, [])

  useEffect(() => {
    if (!isRemoteMode || connectionState?.status !== 'reconnecting' || !connectionState.nextRetryAt) {
      return
    }
    setNowTick(Date.now())
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [isRemoteMode, connectionState?.status, connectionState?.nextRetryAt])

  useEffect(() => {
    if (!signOutSheetOpen) return
    return pushModalEscape(() => setSignOutSheetOpen(false))
  }, [signOutSheetOpen])

  useEffect(() => {
    if (activeTab !== 'chat') {
      setComposerFocused(false)
    }
  }, [activeTab])

  useEffect(() => bindMobileVisualViewportHeight(), [])

  useEffect(() => {
    const validIds = new Set(sessions.map((s) => s.id))
    const validProjectIds = new Set(projects.map((p) => p.id))
    useFollowUpQueueStore.getState().pruneSessions(validIds)
    usePromptStashStore.getState().pruneSessions(validIds)
    useHandoffStore.getState().pruneSessions(validIds)
    useChatStore.getState().pruneSessions(validIds)
    useWorkbenchStore.getState().pruneEntities(validProjectIds, validIds)
  }, [projects, sessions])

  const weakNet = useMemo(
    () =>
      detectWeakNetworkState({
        online: netInfo.online,
        wsStatus: isRemoteMode ? (connectionState?.status ?? 'connected') : 'connected',
        effectiveType: netInfo.effectiveType,
        saveData: netInfo.saveData,
        manualDataSaver,
        reconnectAttempt: connectionState?.reconnectAttempt
      }),
    [netInfo, isRemoteMode, connectionState?.status, connectionState?.reconnectAttempt, manualDataSaver]
  )

  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])

  const waitingApprovalSessions = useMemo(() => {
    return sessions.filter(
      (s) =>
        !s.archivedAt &&
        (s.status === 'waiting-approval' || (approvalsBySession[s.id]?.length ?? 0) > 0)
    )
  }, [sessions, approvalsBySession])

  const totalPendingApprovals = useMemo(() => {
    let count = 0
    for (const s of waitingApprovalSessions) {
      count += Math.max(1, approvalsBySession[s.id]?.length ?? 0)
    }
    return count
  }, [waitingApprovalSessions, approvalsBySession])

  // Hide duplicate global approval strip when user is already viewing the only pending session in ChatTab
  const bannerApprovalSessions = useMemo(() => {
    if (activeTab === 'chat' && activeSessionId) {
      return waitingApprovalSessions.filter((s) => s.id !== activeSessionId)
    }
    return waitingApprovalSessions
  }, [waitingApprovalSessions, activeTab, activeSessionId])

  const bannerPendingCount = useMemo(() => {
    let count = 0
    for (const s of bannerApprovalSessions) {
      count += Math.max(1, approvalsBySession[s.id]?.length ?? 0)
    }
    return count
  }, [bannerApprovalSessions, approvalsBySession])

  const handleOpenSession = (sessionId: string) => {
    void selectSession(sessionId).catch(() => {
      // Session selection failure is surfaced by workspaceStore / MobileChatTab
    })
    setActiveTab('chat')
  }

  const handleRetryNow = async () => {
    if (!onRetryReconnect || retrying) return
    setRetrying(true)
    try {
      await onRetryReconnect()
    } catch {
      // Errors surface via connectionState
    } finally {
      setRetrying(false)
    }
  }

  const effectiveDataSaver =
    manualDataSaver || weakNet.severity === 'slow' || weakNet.severity === 'saver'

  const connectionStatusMeta = useMemo(() => {
    if (!isRemoteMode) {
      return { color: 'var(--green)', label: '移动预览' }
    }
    if (!netInfo.online) {
      return { color: 'var(--red)', label: '已离线' }
    }
    switch (connectionState?.status) {
      case 'connected':
        return { color: 'var(--green)', label: '已连接' }
      case 'reconnecting':
        return { color: 'var(--amber)', label: '重连中' }
      case 'connecting':
      case 'authenticating':
        return { color: 'var(--amber)', label: '连接中' }
      case 'revoked':
        return { color: 'var(--red)', label: '已吊销' }
      default:
        return { color: 'var(--red)', label: '已断开' }
    }
  }, [isRemoteMode, netInfo.online, connectionState?.status])

  const retryCountdown = computeRetryCountdownSeconds(connectionState?.nextRetryAt, nowTick)
  const canShowRetryAction =
    isRemoteMode &&
    Boolean(onRetryReconnect) &&
    (connectionState?.status === 'reconnecting' ||
      connectionState?.status === 'disconnected' ||
      connectionState?.status === 'error')

  const hideBottomTabbar = activeTab === 'chat' && composerFocused

  return (
    <div
      className={`mobile-shell${hideBottomTabbar ? ' is-tabbar-hidden' : ''}`}
      data-mobile-pwa="true"
    >
      {/* Compact Top Bar with explicit status text & touch-safe controls */}
      <header className="mobile-topbar">
        <div className="mobile-topbar-left">
          <span
            className="status-dot"
            style={{ background: connectionStatusMeta.color }}
            aria-hidden="true"
          />
          <strong className="mobile-brand-name">Patchbay</strong>
          <span className="mobile-conn-badge" title={connectionState?.deviceName ?? undefined}>
            {connectionStatusMeta.label}
          </span>
        </div>

        <div className="mobile-topbar-right">
          <button
            type="button"
            className={`ghost mobile-pill-btn ${manualDataSaver ? 'active' : ''}`}
            title="开启后大文件与长提交默认仅展示摘要"
            aria-pressed={manualDataSaver}
            onClick={() => setManualDataSaver((v) => !v)}
          >
            {manualDataSaver ? '省流:开' : '省流'}
          </button>
          {canSwitchToDesktop && onSwitchToDesktop && (
            <button
              type="button"
              className="ghost mobile-pill-btn"
              title="切换至桌面视图"
              onClick={onSwitchToDesktop}
            >
              <Monitor size={14} />
              <span>桌面版</span>
            </button>
          )}
          {isRemoteMode && onSignOut && (
            <button
              type="button"
              className="ghost mobile-pill-btn mobile-signout-trigger"
              aria-label="退出远程连接"
              onClick={() => setSignOutSheetOpen(true)}
            >
              <LogOut size={14} />
              <span>退出</span>
            </button>
          )}
        </div>
      </header>

      {/* Weak-network / Reconnecting Degradation Banner with countdown & retry */}
      {weakNet.degraded && (
        <div className={`mobile-net-banner ${weakNet.severity}`}>
          <div className="mobile-net-banner-main">
            <div className="mobile-net-banner-text">
              <strong>
                {weakNet.title}
                {connectionState?.status === 'reconnecting' &&
                  retryCountdown !== null &&
                  retryCountdown > 0 &&
                  ` · ${retryCountdown}s 后重试`}
              </strong>
              <span>{weakNet.detail}</span>
            </div>
            {canShowRetryAction && (
              <button
                type="button"
                className="mobile-net-retry-btn"
                disabled={retrying}
                onClick={() => void handleRetryNow()}
              >
                <RefreshCw size={13} className={retrying ? 'spin' : ''} />
                <span>{retrying ? '重试中…' : '立即重试'}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Snapshot Sync / Catch-up Transient Notice */}
      {syncNotice && (
        <div className="mobile-sync-toast" role="status">
          <span className="ellipsis">{syncNotice}</span>
          {onDismissSyncNotice && (
            <button
              type="button"
              className="mobile-inline-close"
              aria-label="关闭同步提示"
              onClick={onDismissSyncNotice}
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}

      {/* Global Pending Approval Alert Strip (hidden when already handling the only pending session in ChatTab) */}
      {bannerApprovalSessions.length > 0 && (
        <button
          type="button"
          className="mobile-global-approval-strip"
          onClick={() => handleOpenSession(bannerApprovalSessions[0].id)}
        >
          <span className="mobile-global-approval-text">
            <ShieldAlert size={14} style={{ flexShrink: 0 }} />
            <span className="ellipsis">
              有 {bannerPendingCount} 项待审批请求 · [
              {projectById.get(bannerApprovalSessions[0].projectId)?.name ?? '项目'}]{' '}
              {bannerApprovalSessions[0].title}
            </span>
          </span>
          <span className="mobile-global-approval-cta">立即处理 →</span>
        </button>
      )}

      {/* Keep-Alive Tab Content (preserves unsent attachments, scroll position & Diff/Log caches across switches) */}
      <main className="mobile-content">
        {visitedTabs.board && (
          <div
            className="mobile-tab-pane"
            hidden={activeTab !== 'board'}
            aria-hidden={activeTab !== 'board'}
          >
            <MobileBoardTab
              policy={connectionState?.policy ?? null}
              readOnlyDegraded={weakNet.readOnlyHint}
              onOpenSession={handleOpenSession}
              onOpenChanges={() => setActiveTab('changes')}
            />
          </div>
        )}
        {visitedTabs.chat && (
          <div
            className="mobile-tab-pane"
            hidden={activeTab !== 'chat'}
            aria-hidden={activeTab !== 'chat'}
          >
            <MobileChatTab
              policy={connectionState?.policy ?? null}
              readOnlyDegraded={weakNet.readOnlyHint}
              onBackToBoard={() => setActiveTab('board')}
              onOpenChanges={() => setActiveTab('changes')}
              onOpenFile={handleOpenFileFromChat}
              onComposerFocusChange={setComposerFocused}
            />
          </div>
        )}
        {visitedTabs.changes && (
          <div
            className="mobile-tab-pane"
            hidden={activeTab !== 'changes'}
            aria-hidden={activeTab !== 'changes'}
          >
            <MobileChangesTab
              policy={connectionState?.policy ?? null}
              dataSaverMode={effectiveDataSaver}
              readOnlyDegraded={weakNet.readOnlyHint}
            />
          </div>
        )}
        {visitedTabs.files && (
          <div
            className="mobile-tab-pane"
            hidden={activeTab !== 'files'}
            aria-hidden={activeTab !== 'files'}
          >
            <MobileFilesTab
              readOnlyDegraded={weakNet.readOnlyHint}
              pendingOpenFile={pendingOpenFile}
              onConsumePendingOpenFile={() => setPendingOpenFile(null)}
            />
          </div>
        )}
        {visitedTabs.terminal && canUseMobileTerminal && (
          <div
            className="mobile-tab-pane"
            hidden={activeTab !== 'terminal'}
            aria-hidden={activeTab !== 'terminal'}
          >
            <MobileTerminalTab readOnlyDegraded={weakNet.readOnlyHint} />
          </div>
        )}
      </main>

      {/* Bottom Tab Navigation (hidden while composer textarea is focused on mobile) */}
      {!hideBottomTabbar && (
        <nav className="mobile-tabbar" aria-label="移动端主导航">
          <button
            type="button"
            className={`mobile-tab-btn ${activeTab === 'board' ? 'active' : ''}`}
            aria-current={activeTab === 'board' ? 'page' : undefined}
            onClick={() => setActiveTab('board')}
          >
            <span className="mobile-tab-icon-wrap">
              <LayoutDashboard size={18} className="mobile-tab-icon" />
            </span>
            <span>看板</span>
          </button>
          <button
            type="button"
            className={`mobile-tab-btn ${activeTab === 'chat' ? 'active' : ''}`}
            aria-current={activeTab === 'chat' ? 'page' : undefined}
            onClick={() => setActiveTab('chat')}
          >
            <span className="mobile-tab-icon-wrap">
              <MessageSquare size={18} className="mobile-tab-icon" />
              {totalPendingApprovals > 0 && (
                <span className="mobile-tab-badge" aria-label={`${totalPendingApprovals} 项待审批`}>
                  {totalPendingApprovals > 99 ? '99+' : totalPendingApprovals}
                </span>
              )}
            </span>
            <span>对话</span>
          </button>
          <button
            type="button"
            className={`mobile-tab-btn ${activeTab === 'files' ? 'active' : ''}`}
            aria-current={activeTab === 'files' ? 'page' : undefined}
            onClick={() => setActiveTab('files')}
          >
            <span className="mobile-tab-icon-wrap">
              <FolderTree size={18} className="mobile-tab-icon" />
            </span>
            <span>文件</span>
          </button>
          <button
            type="button"
            className={`mobile-tab-btn ${activeTab === 'changes' ? 'active' : ''}`}
            aria-current={activeTab === 'changes' ? 'page' : undefined}
            onClick={() => setActiveTab('changes')}
          >
            <span className="mobile-tab-icon-wrap">
              <FileDiff size={18} className="mobile-tab-icon" />
            </span>
            <span>改动</span>
          </button>
          {canUseMobileTerminal && (
            <button
              type="button"
              className={`mobile-tab-btn ${activeTab === 'terminal' ? 'active' : ''}`}
              aria-current={activeTab === 'terminal' ? 'page' : undefined}
              onClick={() => setActiveTab('terminal')}
            >
              <span className="mobile-tab-icon-wrap">
                <Terminal size={18} className="mobile-tab-icon" />
              </span>
              <span>终端</span>
            </button>
          )}
        </nav>
      )}

      {/* Mobile Lightweight Secondary Confirmation ActionSheet for Sign Out */}
      {signOutSheetOpen && onSignOut && (
        <div
          className="mobile-sheet-backdrop"
          role="presentation"
          onClick={() => setSignOutSheetOpen(false)}
        >
          <div
            className="mobile-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mobile-signout-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mobile-sheet-handle" aria-hidden="true" />
            <div id="mobile-signout-title" className="mobile-sheet-title">
              确认退出远程连接？
            </div>
            {(hostUrl || connectionState?.baseUrl || deviceName || connectionState?.deviceName) && (
              <div className="mobile-sheet-meta">
                {(hostUrl || connectionState?.baseUrl) && (
                  <div className="mobile-sheet-meta-row">
                    <span className="mobile-sheet-meta-label">当前主机</span>
                    <code className="mobile-break-code">
                      {hostUrl || connectionState?.baseUrl}
                    </code>
                  </div>
                )}
                {(deviceName || connectionState?.deviceName) && (
                  <div className="mobile-sheet-meta-row">
                    <span className="mobile-sheet-meta-label">当前设备</span>
                    <span>{deviceName || connectionState?.deviceName}</span>
                  </div>
                )}
              </div>
            )}
            <p className="mobile-sheet-desc">
              退出将清除本机保存的设备配对令牌与本地草稿（零业务数据残留），下次需重新扫码或输入 8 位配对码连接主机；主机上的项目与会话数据不受影响。
            </p>
            <div className="mobile-sheet-actions">
              <button
                type="button"
                className="danger mobile-sheet-btn"
                onClick={() => {
                  setSignOutSheetOpen(false)
                  onSignOut()
                }}
              >
                确认退出并清除凭据
              </button>
              <button
                type="button"
                className="mobile-sheet-btn"
                onClick={() => setSignOutSheetOpen(false)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
