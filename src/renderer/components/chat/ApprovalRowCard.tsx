import React, { memo, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ChevronRight,
  FileDiff,
  Loader2,
  ShieldAlert,
  Terminal
} from 'lucide-react'
import {
  deriveQuickApprovalRuleDraft,
  isDangerousApproval,
  type QuickApprovalRuleDraft
} from '@shared/approvalRules'
import type { PendingApproval } from '@shared/types'
import {
  formatApprovalPayloadPreview,
  resolveApprovalRiskMeta
} from '../../utils/chatPaneHelpers'

export interface ApprovalRowCardProps {
  req: PendingApproval
  sessionId: string
  projectId?: string | null
  projectRootPath?: string | null
  isPayloadOpen: boolean
  pendingDecision: 'allow' | 'deny' | null
  whitelistingScope?: 'session' | 'project' | null
  canQuickWhitelist?: boolean
  disableActions?: boolean
  onTogglePayload: (requestId: string) => void
  onRespond: (sessionId: string, requestId: string, decision: 'allow' | 'deny') => void | Promise<void>
  onQuickWhitelist?: (
    req: PendingApproval,
    scope: 'session' | 'project',
    draft: QuickApprovalRuleDraft
  ) => void | Promise<void>
}

export const ApprovalRowCard: React.FC<ApprovalRowCardProps> = memo(
  ({
    req,
    sessionId,
    projectId = null,
    projectRootPath = null,
    isPayloadOpen,
    pendingDecision,
    whitelistingScope = null,
    canQuickWhitelist = false,
    disableActions = false,
    onTogglePayload,
    onRespond,
    onQuickWhitelist
  }) => {
    const risk = useMemo(() => resolveApprovalRiskMeta(req.kind), [req.kind])
    const hardGuard = useMemo(
      () => isDangerousApproval(req.kind, req.summary, req.rawPayload),
      [req.kind, req.summary, req.rawPayload]
    )
    const quickDraft = useMemo(
      () =>
        risk.level === 'high' || hardGuard.blockedByHardGuard
          ? null
          : deriveQuickApprovalRuleDraft(req.kind, req.summary, req.rawPayload, projectRootPath),
      [risk.level, hardGuard.blockedByHardGuard, req.kind, req.summary, req.rawPayload, projectRootPath]
    )
    const payloadPreview = useMemo(
      () => formatApprovalPayloadPreview(req.rawPayload),
      [req.rawPayload]
    )
    const [diffOpen, setDiffOpen] = useState(false)
    const diffPreviews = req.diffPreviews ?? []
    const isSubmitting = pendingDecision !== null || whitelistingScope !== null || disableActions
    const showQuickWhitelist = Boolean(
      canQuickWhitelist && risk.level !== 'high' && quickDraft && onQuickWhitelist
    )

    return (
      <div className={`approval-row risk-${risk.level}`}>
        <div className="approval-row-top">
          <div className="approval-row-main">
            <div className="approval-row-header">
              <span className={`approval-kind-title risk-${risk.level}`}>
                {req.kind === 'command' ? <Terminal size={12} /> : <ShieldAlert size={12} />}
                <strong>待审批 · {risk.kindLabel}</strong>
              </span>
              <span className={`approval-risk-badge risk-${risk.level}`}>{risk.riskBadge}</span>
              {hardGuard.blockedByHardGuard && (
                <span
                  className="approval-hard-guard-badge"
                  title={hardGuard.reason ?? '高危硬拦截：禁止自动放行或加入白名单'}
                >
                  高危硬拦截 · 不可加白
                </span>
              )}
              <span className="approval-risk-hint ellipsis">{risk.hint}</span>
            </div>
            <div className="approval-summary-text">{req.summary}</div>
            {req.escalationReason && (
              <div className="approval-escalation-reason" role="note">
                <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                <span className="approval-escalation-label">升级审批原因：</span>
                <span className="approval-escalation-text">{req.escalationReason}</span>
              </div>
            )}
            <div className="approval-toggle-row">
              {diffPreviews.length > 0 && (
                <button
                  type="button"
                  className="ghost approval-diff-toggle"
                  aria-expanded={diffOpen}
                  onClick={() => setDiffOpen((v) => !v)}
                >
                  <ChevronRight
                    size={11}
                    className={`fold-chevron${diffOpen ? ' open' : ''}`}
                  />
                  <FileDiff size={11} />
                  <span>
                    {diffOpen
                      ? '收起变更预览'
                      : `查看变更预览（${diffPreviews.length} 处改动）`}
                  </span>
                </button>
              )}
              {payloadPreview.hasPayload && (
                <button
                  type="button"
                  className="ghost approval-payload-toggle"
                  aria-expanded={isPayloadOpen}
                  onClick={() => onTogglePayload(req.requestId)}
                >
                  <ChevronRight
                    size={11}
                    className={`fold-chevron${isPayloadOpen ? ' open' : ''}`}
                  />
                  <span>{isPayloadOpen ? '收起原始负载' : '查看完整参数 / 原始负载'}</span>
                </button>
              )}
            </div>
          </div>
          <div className="approval-row-actions">
            <button
              type="button"
              className="danger"
              disabled={isSubmitting}
              onClick={() => void onRespond(sessionId, req.requestId, 'deny')}
            >
              {pendingDecision === 'deny' && <Loader2 size={12} className="spin" />}
              {pendingDecision === 'deny' ? '处理中…' : '拒绝'}
            </button>
            <button
              type="button"
              className="primary"
              disabled={isSubmitting}
              onClick={() => void onRespond(sessionId, req.requestId, 'allow')}
            >
              {pendingDecision === 'allow' && <Loader2 size={12} className="spin" />}
              {pendingDecision === 'allow' ? '处理中…' : '允许'}
            </button>
          </div>
        </div>

        {showQuickWhitelist && quickDraft && (
          <div className="approval-whitelist-actions">
            <span className="approval-whitelist-hint ellipsis" title={quickDraft.pattern}>
              快捷白名单（{quickDraft.matchType === 'exact' ? '精确' : '前缀'}：
              <code>{quickDraft.pattern}</code>）
            </span>
            <div className="approval-whitelist-btns">
              <button
                type="button"
                className="ghost approval-whitelist-btn"
                disabled={isSubmitting}
                title={`本会话自动放行同类请求（${quickDraft.label}），随会话关闭自动释放`}
                onClick={() => void onQuickWhitelist?.(req, 'session', quickDraft)}
              >
                {whitelistingScope === 'session' && <Loader2 size={11} className="spin" />}
                <span>本会话允许此类</span>
              </button>
              {projectId && (
                <button
                  type="button"
                  className="ghost approval-whitelist-btn"
                  disabled={isSubmitting}
                  title={`本项目持久自动放行同类请求（${quickDraft.label}），可在设置中心随时移除`}
                  onClick={() => void onQuickWhitelist?.(req, 'project', quickDraft)}
                >
                  {whitelistingScope === 'project' && <Loader2 size={11} className="spin" />}
                  <span>本项目允许此类</span>
                </button>
              )}
            </div>
          </div>
        )}

        {diffOpen && diffPreviews.length > 0 && (
          <div className="approval-diff-box">
            {diffPreviews.map((preview, idx) => (
              <div key={`${preview.path ?? 'hunk'}-${idx}`} className="approval-diff-item">
                {preview.path && (
                  <div className="approval-diff-path ellipsis" title={preview.path}>
                    <FileDiff size={11} style={{ flexShrink: 0 }} />
                    <span>{preview.path}</span>
                  </div>
                )}
                <pre className="approval-diff-pre">
                  {preview.diff.split('\n').map((line, lineIdx) => {
                    const cls = line.startsWith('@@')
                      ? 'approval-diff-line is-hunk'
                      : line.startsWith('+') && !line.startsWith('+++')
                        ? 'approval-diff-line is-add'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'approval-diff-line is-del'
                          : 'approval-diff-line'
                    return (
                      <span key={lineIdx} className={cls}>
                        {line}
                        {'\n'}
                      </span>
                    )
                  })}
                </pre>
              </div>
            ))}
          </div>
        )}

        {isPayloadOpen && payloadPreview.hasPayload && (
          <div className="approval-payload-box">
            {payloadPreview.highlights.length > 0 && (
              <div className="approval-payload-highlights">
                {payloadPreview.highlights.map((h, idx) => (
                  <div key={`${h.label}-${idx}`} className="approval-payload-kv">
                    <span className="approval-payload-k">{h.label}</span>
                    <code className="approval-payload-v">{h.value}</code>
                  </div>
                ))}
              </div>
            )}
            {payloadPreview.rawJson && (
              <pre className="approval-payload-pre">{payloadPreview.rawJson}</pre>
            )}
          </div>
        )}
      </div>
    )
  }
)
