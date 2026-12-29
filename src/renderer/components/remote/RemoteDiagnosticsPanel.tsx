import React, { useState } from 'react'
import { AlertTriangle, Check, CheckCircle2, Copy, MinusCircle, RefreshCw, XCircle } from 'lucide-react'
import type { RemoteDiagnosticReport, RemoteDiagnosticStepStatus, TunnelExposureKind } from '@shared/gateway'
import { copyToClipboard } from '../../utils/clipboard'

const EXPOSURE_LABELS: Record<TunnelExposureKind, { text: string; color?: string }> = {
  loopback: { text: '仅回环', color: 'var(--text-2)' },
  lan: { text: '局域网', color: 'var(--accent)' },
  'private-tailnet': { text: '受控私网 (Tailnet)', color: 'var(--tone-success-text)' },
  'private-p2p': { text: 'P2P 私网', color: 'var(--tone-success-text)' },
  'self-hosted-https': { text: '公网/自托管 HTTPS', color: 'var(--accent)' },
  'temporary-public': { text: '临时公网', color: 'var(--tone-warn-text)' },
  'public-funnel': { text: '公网 Funnel', color: 'var(--tone-danger-text)' },
  custom: { text: '自定义入口', color: 'var(--text-2)' }
}

const STEP_PREFIX: Record<RemoteDiagnosticStepStatus, string> = {
  pass: '✓',
  warn: '!',
  fail: '✗',
  skipped: '-'
}

export function formatRemoteDiagnosticReportText(report: RemoteDiagnosticReport): string {
  const exposureLabel = EXPOSURE_LABELS[report.exposure]?.text ?? report.exposure
  const lines = [
    `Patchbay 远程连接诊断报告（已脱敏，不含 Token / 配对码）`,
    `时间: ${new Date(report.checkedAt).toISOString()}`,
    `模式: ${report.mode === 'host-self-check' ? '主机端自检' : '访问端实测'}`,
    `入口: ${report.normalizedUrl ?? report.targetUrl}`,
    `暴露范围: ${exposureLabel}`,
    `总体结论: ${report.overallStatus.toUpperCase()} — ${report.summary}`,
    `明细:`
  ]
  for (const step of report.steps) {
    lines.push(
      `  [${STEP_PREFIX[step.status]}] ${step.label} (${step.durationMs}ms): ${step.summary}`
    )
    if (step.suggestion) {
      lines.push(`      建议: ${step.suggestion}`)
    }
  }
  return lines.join('\n')
}

export interface RemoteDiagnosticsPanelProps {
  report: RemoteDiagnosticReport | null
  running: boolean
  error?: string | null
  title?: string
  onRun?: () => void
  runLabel?: string
  disabled?: boolean
  compact?: boolean
}

export const RemoteDiagnosticsPanel: React.FC<RemoteDiagnosticsPanelProps> = ({
  report,
  running,
  error,
  title = '分层连接自检',
  onRun,
  runLabel = '执行连接自检',
  disabled = false,
  compact = false
}) => {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    if (!report) return
    const ok = await copyToClipboard(formatRemoteDiagnosticReportText(report))
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }
  }

  const exposureBadge = report ? EXPOSURE_LABELS[report.exposure] : null

  return (
    <div className={`gateway-diag-panel${compact ? ' compact' : ''}`} role="region" aria-label={title}>
      <div className="gateway-diag-header">
        <div className="gateway-diag-title">
          <strong>{title}</strong>
          {report && exposureBadge && (
            <span
              className="badge"
              style={exposureBadge.color ? { color: exposureBadge.color } : undefined}
              title="根据入口类型判定的网络暴露范围（独立于连通状态）"
            >
              暴露范围：{exposureBadge.text}
            </span>
          )}
          {report?.gatewayVersion && <span className="badge">网关 v{report.gatewayVersion}</span>}
          {report && (report.normalizedUrl || report.targetUrl) && (
            <span
              className="badge"
              style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              title={`检测目标：${report.normalizedUrl ?? report.targetUrl}`}
            >
              {report.normalizedUrl ?? report.targetUrl}
            </span>
          )}
        </div>
        <div className="gateway-diag-actions">
          {report && (
            <button type="button" className="ghost" style={{ fontSize: 11.5 }} onClick={() => void handleCopy()}>
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? '已复制脱敏报告' : '复制脱敏报告'}
            </button>
          )}
          {onRun && (
            <button
              type="button"
              style={{ fontSize: 11.5 }}
              disabled={running || disabled}
              onClick={onRun}
            >
              <RefreshCw size={12} className={running ? 'spin' : undefined} />
              {running ? '自检中...' : runLabel}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="gateway-error-box" role="alert">
          诊断执行失败：{error}
        </div>
      )}

      {report && (
        <>
          <div className={`gateway-diag-summary gateway-diag-summary--${report.overallStatus}`}>
            {report.overallStatus === 'ok' ? (
              <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
            ) : report.overallStatus === 'warn' ? (
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            ) : (
              <XCircle size={14} style={{ flexShrink: 0 }} />
            )}
            <span>{report.summary}</span>
          </div>

          <div className="gateway-diag-steps">
            {report.steps.map((step) => (
              <div key={step.id} className={`gateway-diag-step gateway-diag-step--${step.status}`}>
                <div className="gateway-diag-step-head">
                  <span className="gateway-diag-step-icon" aria-hidden="true">
                    {step.status === 'pass' ? (
                      <CheckCircle2 size={13} />
                    ) : step.status === 'warn' ? (
                      <AlertTriangle size={13} />
                    ) : step.status === 'fail' ? (
                      <XCircle size={13} />
                    ) : (
                      <MinusCircle size={13} />
                    )}
                  </span>
                  <strong className="gateway-diag-step-label">{step.label}</strong>
                  <span className="gateway-diag-step-msg">{step.summary}</span>
                  <span className="gateway-diag-step-ms">{step.durationMs}ms</span>
                </div>
                {step.suggestion && <div className="gateway-diag-step-suggestion">建议：{step.suggestion}</div>}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
