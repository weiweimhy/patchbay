import React, { memo } from 'react'
import { Loader2, ShieldAlert } from 'lucide-react'
import type { QuickApprovalRuleDraft } from '@shared/approvalRules'
import type { PendingApproval } from '@shared/types'
import { ApprovalRowCard } from './ApprovalRowCard'

export interface ChatApprovalBannerProps {
  approvals: readonly PendingApproval[]
  sessionId: string
  projectId: string
  projectRootPath: string | null
  expandedApprovalIds: Record<string, boolean>
  respondingApprovalIds: Record<string, 'allow' | 'deny' | undefined>
  whitelistingApprovalIds: Record<string, 'session' | 'project' | undefined>
  canQuickWhitelist: boolean
  denyingAllApprovals: boolean
  onDenyAll: () => void | Promise<void>
  onTogglePayload: (requestId: string) => void
  onRespond: (
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny'
  ) => void | Promise<void>
  onQuickWhitelist: (
    req: PendingApproval,
    scope: 'session' | 'project',
    draft: QuickApprovalRuleDraft
  ) => void | Promise<void>
}

export const ChatApprovalBanner: React.FC<ChatApprovalBannerProps> = memo(
  ({
    approvals,
    sessionId,
    projectId,
    projectRootPath,
    expandedApprovalIds,
    respondingApprovalIds,
    whitelistingApprovalIds,
    canQuickWhitelist,
    denyingAllApprovals,
    onDenyAll,
    onTogglePayload,
    onRespond,
    onQuickWhitelist
  }) => {
    if (approvals.length === 0) return null

    return (
      <div className="approval-banner">
        {approvals.length > 1 && (
          <div className="approval-queue-header" role="status">
            <span className="approval-queue-count">
              <ShieldAlert size={13} style={{ flexShrink: 0 }} />
              <strong>共 {approvals.length} 项待审批</strong>
              <span className="approval-queue-hint">请逐项核对放行，或一键安全拒绝全部</span>
            </span>
            <button
              type="button"
              className="danger approval-deny-all-btn"
              disabled={denyingAllApprovals}
              onClick={() => void onDenyAll()}
            >
              {denyingAllApprovals && <Loader2 size={12} className="spin" />}
              <span>{denyingAllApprovals ? '拒绝中…' : '全部拒绝'}</span>
            </button>
          </div>
        )}
        {approvals.map((req) => (
          <ApprovalRowCard
            key={req.requestId}
            req={req}
            sessionId={sessionId}
            projectId={projectId}
            projectRootPath={projectRootPath}
            isPayloadOpen={Boolean(expandedApprovalIds[req.requestId])}
            pendingDecision={respondingApprovalIds[req.requestId] ?? null}
            whitelistingScope={whitelistingApprovalIds[req.requestId] ?? null}
            canQuickWhitelist={canQuickWhitelist}
            disableActions={denyingAllApprovals}
            onTogglePayload={onTogglePayload}
            onRespond={onRespond}
            onQuickWhitelist={onQuickWhitelist}
          />
        ))}
      </div>
    )
  }
)
ChatApprovalBanner.displayName = 'ChatApprovalBanner'
