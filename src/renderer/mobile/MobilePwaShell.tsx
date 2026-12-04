import React, { useEffect, useMemo, useState } from 'react'
import type { WsConnectionState } from '@shared/gateway'
import { useChatStore } from '../stores/chatStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { MobileBoardTab } from './MobileBoardTab'
import { MobileChangesTab } from './MobileChangesTab'
import { MobileChatTab } from './MobileChatTab'
import { detectWeakNetworkState } from './weakNetworkHelpers'

export type MobileTabId = 'board' | 'chat' | 'changes'

interface MobilePwaShellProps {
  connectionState: WsConnectionState | null
  isRemoteMode: boolean
  canSwitchToDesktop: boolean
  onSwitchToDesktop?: () => void
  onSignOut?: () => void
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
  isRemoteMode,
  canSwitchToDesktop,
  onSwitchToDesktop,
  onSignOut
}) => {
  const { projects, sessions, activeSessionId, selectSession } = useWorkspaceStore()
  const approvalsBySession = useChatStore((s) => s.approvalsBySession)

  const [activeTab, setActiveTab] = useState<MobileTabId>('board')
  const [manualDataSaver, setManualDataSaver] = useState(false)
  const [netInfo, setNetInfo] = useState(readNavigatorNetwork)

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

  const handleOpenSession = (sessionId: string) => {
    void selectSession(sessionId)
    setActiveTab('chat')
  }

  const effectiveDataSaver =
    manualDataSaver || weakNet.severity === 'slow' || weakNet.severity === 'saver'

  const statusDotColor = !isRemoteMode
    ? 'var(--green)'
    : connectionState?.status === 'connected'
      ? 'var(--green)'
      : connectionState?.status === 'reconnecting' ||
          connectionState?.status === 'connecting' ||
          connectionState?.status === 'authenticating'
        ? 'var(--amber)'
        : 'var(--red)'

  return (
    <div className="mobile-shell" data-mobile-pwa="true">
      {/* Compact Top Bar */}
      <header className="mobile-topbar">
        <div className="mobile-topbar-left">
          <span className="status-dot" style={{ background: statusDotColor }} />
          <strong>Patchbay</strong>
          <span className="badge">
            {isRemoteMode ? (connectionState?.deviceName ?? 'PWA') : '移动预览'}
          </span>
        </div>

        <div className="mobile-topbar-right">
          <button
            type="button"
            className={`ghost mobile-pill-btn ${manualDataSaver ? 'active' : ''}`}
            title="开启后大文件与长提交默认仅展示摘要"
            onClick={() => setManualDataSaver((v) => !v)}
          >
            {manualDataSaver ? '省流:开' : '省流'}
          </button>
          {canSwitchToDesktop && onSwitchToDesktop && (
            <button
              type="button"
              className="ghost mobile-pill-btn"
              onClick={onSwitchToDesktop}
            >
              桌面版
            </button>
          )}
          {isRemoteMode && onSignOut && (
            <button type="button" className="ghost mobile-pill-btn" onClick={onSignOut}>
              退出
            </button>
          )}
        </div>
      </header>

      {/* Weak-network / Reconnecting Degradation Banner */}
      {weakNet.degraded && (
        <div className={`mobile-net-banner ${weakNet.severity}`}>
          <strong>{weakNet.title}</strong>
          <span>{weakNet.detail}</span>
        </div>
      )}

      {/* Global Pending Approval Alert Strip */}
      {waitingApprovalSessions.length > 0 && (
        <button
          type="button"
          className="mobile-global-approval-strip"
          onClick={() => handleOpenSession(waitingApprovalSessions[0].id)}
        >
          <span>
            ⏳ 有 {totalPendingApprovals} 项待审批请求 · [
            {projectById.get(waitingApprovalSessions[0].projectId)?.name ?? '项目'}]
            {' '}
            {waitingApprovalSessions[0].title}
          </span>
          <span style={{ fontWeight: 600 }}>立即处理 →</span>
        </button>
      )}

      {/* Active Tab Content */}
      <main className="mobile-content">
        {activeTab === 'board' && (
          <MobileBoardTab
            policy={connectionState?.policy ?? null}
            readOnlyDegraded={weakNet.readOnlyHint}
            onOpenSession={handleOpenSession}
            onOpenChanges={() => setActiveTab('changes')}
          />
        )}
        {activeTab === 'chat' && (
          <MobileChatTab
            policy={connectionState?.policy ?? null}
            readOnlyDegraded={weakNet.readOnlyHint}
            onBackToBoard={() => setActiveTab('board')}
            onOpenChanges={() => setActiveTab('changes')}
          />
        )}
        {activeTab === 'changes' && (
          <MobileChangesTab
            policy={connectionState?.policy ?? null}
            dataSaverMode={effectiveDataSaver}
            readOnlyDegraded={weakNet.readOnlyHint}
          />
        )}
      </main>

      {/* Bottom 3-Tab Navigation (Spec 8.6: Board / Chat & Approvals / Changes Overview) */}
      <nav className="mobile-tabbar" aria-label="移动端主导航">
        <button
          type="button"
          className={`mobile-tab-btn ${activeTab === 'board' ? 'active' : ''}`}
          onClick={() => setActiveTab('board')}
        >
          <span className="mobile-tab-icon">📋</span>
          <span>看板</span>
        </button>
        <button
          type="button"
          className={`mobile-tab-btn ${activeTab === 'chat' ? 'active' : ''}`}
          onClick={() => setActiveTab('chat')}
        >
          <span className="mobile-tab-icon">💬</span>
          <span>
            对话与审批
            {totalPendingApprovals > 0 && (
              <span className="mobile-tab-badge">{totalPendingApprovals}</span>
            )}
          </span>
        </button>
        <button
          type="button"
          className={`mobile-tab-btn ${activeTab === 'changes' ? 'active' : ''}`}
          onClick={() => setActiveTab('changes')}
        >
          <span className="mobile-tab-icon">±</span>
          <span>{activeSessionId ? '改动概览' : '项目改动'}</span>
        </button>
      </nav>
    </div>
  )
}
