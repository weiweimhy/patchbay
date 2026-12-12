import fs from 'node:fs'
import type { ApprovalAuditEntry } from '@shared/types'
import type { PatchbayPaths } from '../paths'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'

export {
  deriveQuickApprovalRuleDraft,
  evaluateApproval,
  extractApprovalTargets,
  isDangerousApproval,
  isDangerousRulePattern,
  normalizeCommandPattern,
  normalizeFilePattern,
  normalizeRulePattern,
  sanitizeApprovalRulesByProject,
  type ApprovalEvaluationInput,
  type ApprovalEvaluationOptions,
  type ApprovalEvaluationResult,
  type HardGuardCheckResult,
  type QuickApprovalRuleDraft
} from '@shared/approvalRules'

const DEFAULT_MAX_AUDIT_BYTES = 5 * 1024 * 1024

/**
 * Pure Node.js private-dir JSONL audit writer for whitelist auto-allowed approvals.
 * Strictly writes inside %APPDATA%\patchbay\logs\approval-audit.jsonl (never in user repos).
 */
export class ApprovalAuditLogger {
  private readonly maxBytes: number
  private readonly diagnostics?: DiagnosticLogger

  constructor(
    private readonly paths: PatchbayPaths,
    options?: { maxAuditFileBytes?: number; diagnostics?: DiagnosticLogger }
  ) {
    this.maxBytes = options?.maxAuditFileBytes ?? DEFAULT_MAX_AUDIT_BYTES
    this.diagnostics = options?.diagnostics
  }

  private auditFile(index: number): string {
    return index === 0
      ? this.paths.approvalAuditLogPath
      : this.paths.approvalAuditLogPath.replace(/\.jsonl$/, `.${index}.jsonl`)
  }

  write(entry: ApprovalAuditEntry): void {
    const safe: ApprovalAuditEntry = {
      ts: Number.isFinite(entry.ts) ? entry.ts : Date.now(),
      sessionId: entry.sessionId,
      projectId: entry.projectId,
      requestId: entry.requestId,
      kind: entry.kind,
      decision: entry.decision,
      resolvedBy: 'rule',
      ruleId: entry.ruleId,
      ruleScope: entry.ruleScope,
      rulePattern: entry.rulePattern.slice(0, 240),
      ruleMatchType: entry.ruleMatchType,
      summary: entry.summary.slice(0, 240)
    }

    try {
      this.paths.ensureBaseDirs()
      const current = this.auditFile(0)
      if ((fs.statSync(current, { throwIfNoEntry: false })?.size ?? 0) >= this.maxBytes) {
        try {
          const prev1 = this.auditFile(1)
          const prev2 = this.auditFile(2)
          if (fs.existsSync(prev1)) {
            fs.rmSync(prev2, { force: true })
            fs.renameSync(prev1, prev2)
          }
          fs.renameSync(current, prev1)
        } catch (err) {
          // Windows AV/indexer file lock during rotation must not break approval auto-allow.
          this.diagnostics?.debugThrottled(
            'approval.audit-rotate.error',
            formatDiagnosticError(err),
            'approval.audit-rotate.error'
          )
        }
      }
      fs.appendFileSync(current, `${JSON.stringify(safe)}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      // Best-effort audit logging: never abort approval execution on log I/O fault.
      this.diagnostics?.debugThrottled(
        'approval.audit-write.error',
        { sessionId: entry.sessionId, ...formatDiagnosticError(err) },
        'approval.audit-write.error'
      )
    }
  }

  list(limit = 100): ApprovalAuditEntry[] {
    const entries: ApprovalAuditEntry[] = []
    for (let index = 0; index <= 2 && entries.length < limit; index++) {
      const file = this.auditFile(index)
      if (!fs.existsSync(file)) continue
      const content = fs.readFileSync(file, 'utf8').trimEnd()
      if (!content) continue
      for (const line of content.split('\n').reverse()) {
        try {
          const parsed = JSON.parse(line) as Partial<ApprovalAuditEntry>
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof parsed.ts === 'number' &&
            typeof parsed.ruleId === 'string'
          ) {
            entries.push(parsed as ApprovalAuditEntry)
          }
        } catch {
          // Ignore partial trailing line after unclean shutdown
        }
        if (entries.length >= limit) break
      }
    }
    return entries
  }
}
