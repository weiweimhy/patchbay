import crypto from 'node:crypto'
import type {
  ApprovalDiffPreview,
  EngineId,
  EventEnvelope,
  UnifiedEvent
} from '@shared/events'
import type {
  AddApprovalRuleInput,
  ApprovalAuditEntry,
  ApprovalRule,
  PatchbaySettings,
  PendingApproval,
  Project,
  RemoveApprovalRuleInput,
  Session
} from '@shared/types'
import type { IAgentAdapter } from '../adapters/types'
import {
  ApprovalAuditLogger,
  evaluateApproval,
  isDangerousRulePattern,
  normalizeRulePattern
} from '../approval/ApprovalRuleEngine'
import type { SettingsStore } from '../config/SettingsStore'
import type { PatchbayRepository } from '../db/repositories'
import type { TurnWatchdog } from './TurnWatchdog'

interface ResolvedApprovalRecord {
  sessionId: string
  decision: 'allow' | 'deny'
  resolvedBy: 'local' | 'remote' | 'rule' | 'server'
  deviceId?: string
  resolvedAt: number
  completion: Promise<void>
}

export interface ApprovalPolicyServiceDeps {
  repo: PatchbayRepository
  settings: SettingsStore
  approvalAudit: ApprovalAuditLogger
  adapters: Record<EngineId, IAgentAdapter>
  turnWatchdog: TurnWatchdog
  nowFn: () => number
  isDbClosed: () => boolean
  updateSettings: (patch: Partial<PatchbaySettings>) => PatchbaySettings
  emitSessionEvent: (sessionId: string, event: UnifiedEvent) => EventEnvelope
  clearSessionSnoozeIfActive: (sessionId: string, emitEvent?: boolean) => boolean
  hasActiveTurn: (sessionId: string) => boolean
  waitForPendingModeUpdate?: (sessionId: string) => Promise<void>
  getTurnSecurityContext: (sessionId: string) => {
    isRemoteTriggered: boolean
    forceApproval: boolean
    allowRemoteTurbo?: boolean
    remoteDeviceId?: string
  }
  resolveSessionWorkRootSync?: (
    session: { worktreePath?: string | null },
    project: Project
  ) => string
}

function asReadonlyArray<T>(raw: readonly T[] | undefined): readonly T[] | null {
  return Array.isArray(raw) ? (raw as readonly T[]) : null
}

function sanitizeCoreDiffPreviews(
  raw: readonly ApprovalDiffPreview[] | undefined
): ApprovalDiffPreview[] | undefined {
  const list = asReadonlyArray(raw)
  if (!list || list.length === 0) return undefined
  const out: ApprovalDiffPreview[] = []
  let totalChars = 0
  for (const item of list) {
    if (out.length >= 8) break
    if (!item || typeof item.diff !== 'string' || !item.diff.trim()) continue
    const remaining = 6000 - totalChars
    if (remaining <= 32) break
    const diff = item.diff.slice(0, Math.min(1600, remaining))
    const pathStr =
      typeof item.path === 'string' && item.path.trim()
        ? item.path.trim().slice(0, 260)
        : undefined
    out.push(pathStr ? { path: pathStr, diff } : { diff })
    totalChars += diff.length
  }
  return out.length > 0 ? out : undefined
}

/**
 * Internal collaborator of PatchbayCore owning approval request routing,
 * decision submission, whitelist rules, dangerous-command hard blocking,
 * remote forceApproval guards, pending user-input tracking, and session cleanup.
 */
export class ApprovalPolicyService {
  private readonly resolvedApprovals = new Map<string, ResolvedApprovalRecord>()
  private readonly approvalsBySession = new Map<string, Map<string, PendingApproval>>()
  private readonly pendingUserInputsBySession = new Map<string, Set<string>>()
  private readonly sessionApprovalRules = new Map<string, ApprovalRule[]>()

  constructor(private readonly deps: ApprovalPolicyServiceDeps) {}

  private recordResolvedApproval(key: string, record: ResolvedApprovalRecord): void {
    this.resolvedApprovals.set(key, record)
    if (this.resolvedApprovals.size > 500) {
      this.resolvedApprovals.delete(this.resolvedApprovals.keys().next().value!)
    }
  }

  async respondApproval(input: {
    sessionId: string
    requestId: string
    decision: 'allow' | 'deny'
  }): Promise<void> {
    return this.resolveApproval(input)
  }

  respondApprovalFromRemote(
    input: {
      sessionId: string
      requestId: string
      decision: 'allow' | 'deny'
    },
    deviceId: string
  ): Promise<void> {
    return this.resolveApproval(input, deviceId)
  }

  async resolveApproval(
    input: {
      sessionId: string
      requestId: string
      decision: 'allow' | 'deny'
    },
    deviceId?: string,
    opts?: { skipWaitPendingMode?: boolean }
  ): Promise<void> {
    // Wait for any in-flight setSessionMode (e.g. tightening to read-only) so UI/audit decision
    // and underlying adapter runtime mode lock never diverge on a race window.
    // Skipped when invoked internally from runSetSessionMode (autoAllowPendingApprovalsForTurbo)
    // to prevent self-await deadlock.
    if (!opts?.skipWaitPendingMode && this.deps.waitForPendingModeUpdate) {
      await this.deps.waitForPendingModeUpdate(input.sessionId)
    }
    const session = this.deps.repo.getSession(input.sessionId)
    if (!session) return
    const blocked = session.mode === 'read-only' && input.decision === 'allow'
    const readOnlyError = '只读模式锁已启用，禁止批准写入或命令执行请求。'
    const key = JSON.stringify([input.sessionId, input.requestId])
    const previous = this.resolvedApprovals.get(key)
    if (previous) {
      if (blocked) throw new Error(readOnlyError)
      if (previous.resolvedBy === 'server') {
        throw new Error('该审批已由服务端超时或取消。')
      }
      if (previous.decision !== input.decision) {
        const actor =
          previous.resolvedBy === 'local'
            ? '桌面端'
            : previous.resolvedBy === 'rule'
              ? '审批白名单规则'
              : '其他设备'
        throw new Error(
          '该审批已由' +
            actor +
            '以「' +
            (previous.decision === 'allow' ? '放行' : '拒绝') +
            '」处理。'
        )
      }
      return previous.completion
    }
    const decision = blocked ? 'deny' : input.decision
    const map = this.approvalsBySession.get(input.sessionId)
    const wasPending = map?.delete(input.requestId)
    if (!wasPending) {
      if (blocked) throw new Error(readOnlyError)
      return
    }
    if (map?.size === 0) {
      const hasPendingUserInput = this.pendingUserInputsBySession.has(input.sessionId)
      this.deps.repo.updateSession(input.sessionId, {
        status: hasPendingUserInput ? 'waiting-input' : 'running'
      })
      if (!hasPendingUserInput) {
        this.deps.turnWatchdog.resumeFromApproval(input.sessionId, '审批已处理，等待继续响应')
      }
    }
    const resolvedBy = deviceId === undefined ? 'local' : 'remote'
    const resolvedAt = Date.now()
    const event = {
      type: 'approval.resolved',
      requestId: input.requestId,
      decision,
      resolvedBy,
      ...(deviceId === undefined ? {} : { deviceId }),
      resolvedAt
    } as const
    const completion = Promise.resolve().then(async () => {
      await this.deps.adapters[session.engine].respondApproval(
        input.sessionId,
        input.requestId,
        decision
      )
      this.deps.emitSessionEvent(input.sessionId, event)
    })
    this.recordResolvedApproval(key, {
      sessionId: input.sessionId,
      decision,
      resolvedBy,
      deviceId,
      resolvedAt,
      completion
    })
    await completion
    if (blocked) throw new Error(readOnlyError)
  }

  async autoAllowPendingApprovalsForTurbo(sessionId: string): Promise<Session | null> {
    const security = this.deps.getTurnSecurityContext(sessionId)
    const pendingMap = this.approvalsBySession.get(sessionId)
    if (
      !pendingMap ||
      pendingMap.size === 0 ||
      security.isRemoteTriggered ||
      security.forceApproval
    ) {
      return null
    }
    const pendingIds = [...pendingMap.keys()]
    for (const requestId of pendingIds) {
      await this.resolveApproval({ sessionId, requestId, decision: 'allow' }, undefined, {
        skipWaitPendingMode: true
      })
    }
    const remaining = this.approvalsBySession.get(sessionId)?.size ?? 0
    if (remaining === 0 && !this.deps.hasActiveTurn(sessionId)) {
      const latest = this.deps.repo.getSession(sessionId)
      if (latest && (latest.status === 'waiting-approval' || latest.status === 'running')) {
        return this.deps.repo.updateSession(sessionId, { status: 'idle' })
      }
    }
    return null
  }

  async respondUserInput(input: {
    sessionId: string
    requestId: string
    answers: Record<string, string[]>
  }): Promise<void> {
    const session = this.deps.repo.getSession(input.sessionId)
    if (!session) return
    const adapter = this.deps.adapters[session.engine]
    if (!adapter.respondUserInput) return
    await adapter.respondUserInput(input.sessionId, input.requestId, input.answers)
    const pendingIds = this.pendingUserInputsBySession.get(input.sessionId)
    if (pendingIds?.delete(input.requestId)) {
      if (pendingIds.size === 0) {
        this.pendingUserInputsBySession.delete(input.sessionId)
      }
      const pendingApprovals = this.approvalsBySession.get(input.sessionId)
      if (
        (!pendingApprovals || pendingApprovals.size === 0) &&
        !this.pendingUserInputsBySession.has(input.sessionId)
      ) {
        if (this.deps.hasActiveTurn(input.sessionId) && this.deps.repo.getSession(input.sessionId)) {
          this.deps.repo.updateSession(input.sessionId, { status: 'running' })
        }
        this.deps.turnWatchdog.resumeFromApproval(input.sessionId, '已提交问题回答，等待继续响应')
      }
    }
  }

  handleQuestionsUpdatedPendingState(
    sessionId: string,
    event: Extract<UnifiedEvent, { type: 'questions.updated' }>
  ): void {
    if (event.requestId && event.questions.length > 0) {
      let pendingIds = this.pendingUserInputsBySession.get(sessionId)
      if (!pendingIds) {
        pendingIds = new Set<string>()
        this.pendingUserInputsBySession.set(sessionId, pendingIds)
      }
      pendingIds.add(event.requestId)
      this.deps.turnWatchdog.pauseForApproval(sessionId, '等待确认问题')
      const pendingApprovals = this.approvalsBySession.get(sessionId)
      if ((!pendingApprovals || pendingApprovals.size === 0) && this.deps.repo.getSession(sessionId)) {
        this.deps.repo.updateSession(sessionId, { status: 'waiting-input' })
        this.deps.clearSessionSnoozeIfActive(sessionId, true)
      }
    } else if (event.questions.length === 0) {
      const pendingIds = this.pendingUserInputsBySession.get(sessionId)
      if (!pendingIds) return
      let removed = false
      if (event.requestId) {
        removed = pendingIds.delete(event.requestId)
        if (pendingIds.size === 0) {
          this.pendingUserInputsBySession.delete(sessionId)
        }
      } else {
        this.pendingUserInputsBySession.delete(sessionId)
        removed = true
      }
      if (!removed || this.pendingUserInputsBySession.has(sessionId)) return
      const pendingApprovals = this.approvalsBySession.get(sessionId)
      if (!pendingApprovals || pendingApprovals.size === 0) {
        if (this.deps.hasActiveTurn(sessionId) && this.deps.repo.getSession(sessionId)) {
          this.deps.repo.updateSession(sessionId, { status: 'running' })
        }
        this.deps.turnWatchdog.resumeFromApproval(sessionId, '问答已结束，等待继续响应')
      }
    }
  }

  /**
   * Routes an incoming adapter `approval.request` event through read-only lock,
   * local turbo auto-allow, whitelist rule engine, or pending queue.
   * Returns `true` if handled/suppressed internally (caller must NOT re-emit
   * the original `approval.request` event), or `false` if queued as pending.
   */
  handleApprovalRequest(
    project: Project,
    sessionId: string,
    event: Extract<UnifiedEvent, { type: 'approval.request' }>,
    onReadOnlyWarning: (message: string) => void
  ): boolean {
    const session = this.deps.repo.getSession(sessionId)
    const security = this.deps.getTurnSecurityContext(sessionId)

    if (session?.mode === 'read-only') {
      void this.deps.adapters[session.engine]
        .respondApproval(sessionId, event.requestId, 'deny')
        .catch(() => {
          if (!this.deps.isDbClosed()) {
            this.deps.emitSessionEvent(sessionId, {
              type: 'warning',
              message: '只读权限请求的拒绝响应未能送达 Adapter。'
            })
          }
        })
      onReadOnlyWarning(`只读模式锁已在核心层拦截权限请求：${event.summary}`)
      return true
    }

    if (
      session?.mode === 'turbo' &&
      !security.forceApproval &&
      (!security.isRemoteTriggered || security.allowRemoteTurbo === true)
    ) {
      const resolvedAt = Date.now()
      const resolvedBy: 'local' | 'remote' = security.isRemoteTriggered ? 'remote' : 'local'
      const deviceId = security.isRemoteTriggered ? security.remoteDeviceId : undefined
      const key = JSON.stringify([sessionId, event.requestId])
      const completion = Promise.resolve()
        .then(() =>
          this.deps.adapters[session.engine].respondApproval(sessionId, event.requestId, 'allow')
        )
        .catch(() => {
          if (!this.deps.isDbClosed()) {
            this.deps.emitSessionEvent(sessionId, {
              type: 'warning',
              message: `完全权限模式自动放行响应未能送达 Adapter（${event.summary}）。`
            })
          }
        })
      this.recordResolvedApproval(key, {
        sessionId,
        decision: 'allow',
        resolvedBy,
        ...(deviceId ? { deviceId } : {}),
        resolvedAt,
        completion
      })
      this.deps.emitSessionEvent(sessionId, {
        type: 'approval.resolved',
        requestId: event.requestId,
        decision: 'allow',
        resolvedBy,
        ...(deviceId ? { deviceId } : {}),
        resolvedAt
      })
      return true
    }

    if (session) {
      const storedProject = this.deps.repo.getProject(project.id)
      const effectiveProjectRoot =
        storedProject && project.rootPath !== storedProject.rootPath
          ? project.rootPath
          : session.worktreePath && this.deps.resolveSessionWorkRootSync
            ? this.deps.resolveSessionWorkRootSync(session, project)
            : project.rootPath
      const evalRes = evaluateApproval(
        {
          kind: event.kind,
          summary: event.summary,
          rawPayload: event.rawPayload,
          diffPreviews: event.diffPreviews
        },
        this.sessionApprovalRules.get(sessionId) ?? [],
        this.getProjectApprovalRules(project.id),
        {
          isRemoteTriggered: security.isRemoteTriggered,
          forceApproval: security.forceApproval,
          projectRootPath: effectiveProjectRoot
        }
      )
      if (evalRes.autoAllow && evalRes.matchedRule) {
        const rule = evalRes.matchedRule
        const resolvedAt = Date.now()
        const scopeLabel = rule.scope === 'session' ? '会话白名单' : '项目白名单'
        const auditReason = `已由${scopeLabel}规则自动放行（${rule.matchType === 'exact' ? '精确' : '前缀'}: ${rule.pattern}）`
        const key = JSON.stringify([sessionId, event.requestId])
        const completion = Promise.resolve()
          .then(() =>
            this.deps.adapters[session.engine].respondApproval(sessionId, event.requestId, 'allow')
          )
          .catch(() => {
            if (!this.deps.isDbClosed()) {
              this.deps.emitSessionEvent(sessionId, {
                type: 'warning',
                message: `审批白名单自动放行响应未能送达 Adapter（${rule.pattern}）。`
              })
            }
          })
        this.recordResolvedApproval(key, {
          sessionId,
          decision: 'allow',
          resolvedBy: 'rule',
          resolvedAt,
          completion
        })
        this.deps.approvalAudit.write({
          ts: resolvedAt,
          sessionId,
          projectId: project.id,
          requestId: event.requestId,
          kind: event.kind,
          decision: 'allow',
          resolvedBy: 'rule',
          ruleId: rule.id,
          ruleScope: rule.scope,
          rulePattern: rule.pattern,
          ruleMatchType: rule.matchType,
          summary: event.summary.slice(0, 240)
        })
        this.deps.emitSessionEvent(sessionId, {
          type: 'approval.resolved',
          requestId: event.requestId,
          decision: 'allow',
          resolvedBy: 'rule',
          ruleId: rule.id,
          ruleScope: rule.scope,
          ruleLabel: rule.label,
          auditReason,
          resolvedAt
        })
        return true
      }
    }

    let map = this.approvalsBySession.get(sessionId)
    if (!map) {
      map = new Map()
      this.approvalsBySession.set(sessionId, map)
    }
    const boundedEscalationReason =
      typeof event.escalationReason === 'string' && event.escalationReason.trim()
        ? event.escalationReason.trim().slice(0, 320)
        : undefined
    const boundedDiffPreviews = sanitizeCoreDiffPreviews(event.diffPreviews)
    map.set(event.requestId, {
      sessionId,
      requestId: event.requestId,
      kind: event.kind,
      summary: event.summary,
      rawPayload: event.rawPayload,
      ...(boundedEscalationReason ? { escalationReason: boundedEscalationReason } : {}),
      ...(boundedDiffPreviews ? { diffPreviews: boundedDiffPreviews } : {}),
      createdAt: Date.now()
    })
    if (this.deps.repo.getSession(sessionId)) {
      this.deps.repo.updateSession(sessionId, { status: 'waiting-approval' })
      this.deps.clearSessionSnoozeIfActive(sessionId, true)
    }
    this.deps.turnWatchdog.pauseForApproval(sessionId)
    return false
  }

  handleApprovalResolvedEvent(
    sessionId: string,
    event: Extract<UnifiedEvent, { type: 'approval.resolved' }>
  ): void {
    const map = this.approvalsBySession.get(sessionId)
    const wasPending = map?.delete(event.requestId) ?? false
    if (wasPending && map && map.size === 0 && this.deps.hasActiveTurn(sessionId)) {
      const hasPendingUserInput = this.pendingUserInputsBySession.has(sessionId)
      if (this.deps.repo.getSession(sessionId)) {
        this.deps.repo.updateSession(sessionId, {
          status: hasPendingUserInput ? 'waiting-input' : 'running'
        })
      }
      if (!hasPendingUserInput) {
        this.deps.turnWatchdog.resumeFromApproval(
          sessionId,
          event.resolvedBy === 'server'
            ? '审批已由服务端结束，等待继续响应'
            : '审批已处理，等待继续响应'
        )
      }
    }
    const key = JSON.stringify([sessionId, event.requestId])
    if (!this.resolvedApprovals.has(key)) {
      this.recordResolvedApproval(key, {
        sessionId,
        decision: event.decision,
        resolvedBy: event.resolvedBy,
        deviceId: event.deviceId,
        resolvedAt: event.resolvedAt,
        completion: Promise.resolve()
      })
    }
  }

  // ---------------- Session & Project Approval Whitelist Rules (P7.5) ----------------

  private getProjectApprovalRules(projectId: string): ApprovalRule[] {
    const map = this.deps.settings.get().approvalRulesByProject ?? {}
    return map[projectId] ? structuredClone(map[projectId]) : []
  }

  listSessionApprovalRules(sessionId: string): ApprovalRule[] {
    const list = this.sessionApprovalRules.get(sessionId)
    return list ? structuredClone(list) : []
  }

  listApprovalAuditLogs(limit = 100): ApprovalAuditEntry[] {
    return this.deps.approvalAudit.list(limit)
  }

  addApprovalRule(input: AddApprovalRuleInput): ApprovalRule {
    if (input.scope !== 'session' && input.scope !== 'project') {
      throw new Error(`无效的审批规则作用域：${String(input.scope)}`)
    }
    if (input.kind !== 'command' && input.kind !== 'file') {
      throw new Error(`审批白名单仅支持 command 或 file 类型，不支持：${String(input.kind)}`)
    }
    if (input.matchType !== 'prefix' && input.matchType !== 'exact') {
      throw new Error(`无效的匹配模式：${String(input.matchType)}`)
    }

    let projectRootPath: string | null = null
    let resolvedProjectId: string | undefined
    let resolvedSessionId: string | undefined

    if (input.scope === 'session') {
      const sid = input.sessionId?.trim()
      if (!sid) throw new Error('添加会话级审批规则必须提供 sessionId')
      const session = this.deps.repo.getSession(sid)
      if (!session) throw new Error(`Session not found: ${sid}`)
      resolvedSessionId = session.id
      resolvedProjectId = session.projectId
      const proj = this.deps.repo.getProject(session.projectId)
      projectRootPath = proj
        ? this.deps.resolveSessionWorkRootSync
          ? this.deps.resolveSessionWorkRootSync(session, proj)
          : session.worktreePath?.trim() || proj.rootPath
        : null
    } else {
      let pid = input.projectId?.trim()
      const refSession = input.sessionId?.trim()
        ? this.deps.repo.getSession(input.sessionId.trim())
        : null
      if (!pid && refSession) {
        pid = refSession.projectId
      }
      if (!pid) throw new Error('添加项目级审批规则必须提供 projectId')
      const project = this.deps.repo.getProject(pid)
      if (!project) throw new Error(`Project not found: ${pid}`)
      resolvedProjectId = project.id
      if (refSession && refSession.projectId === project.id && refSession.worktreePath?.trim()) {
        projectRootPath = this.deps.resolveSessionWorkRootSync
          ? this.deps.resolveSessionWorkRootSync(refSession, project)
          : refSession.worktreePath.trim()
      } else if (input.worktreePath?.trim()) {
        projectRootPath = this.deps.resolveSessionWorkRootSync
          ? this.deps.resolveSessionWorkRootSync({ worktreePath: input.worktreePath }, project)
          : input.worktreePath.trim()
      } else {
        projectRootPath = project.rootPath
      }
    }

    const normalizedPattern = normalizeRulePattern(input.kind, input.pattern ?? '', projectRootPath)
    const dangerCheck = isDangerousRulePattern(input.kind, normalizedPattern)
    if (dangerCheck.dangerous) {
      throw new Error(dangerCheck.reason ?? '高危规则模式禁止加入审批白名单')
    }

    const cleanLabel =
      typeof input.label === 'string' && input.label.trim().length > 0
        ? input.label.trim().slice(0, 120)
        : undefined
    const dedupCmp = (rule: ApprovalRule) =>
      rule.kind === input.kind &&
      rule.matchType === input.matchType &&
      (input.kind === 'file'
        ? rule.pattern.toLowerCase() === normalizedPattern.toLowerCase()
        : rule.pattern === normalizedPattern)

    if (input.scope === 'session' && resolvedSessionId) {
      const existing = this.sessionApprovalRules.get(resolvedSessionId) ?? []
      const dup = existing.find(dedupCmp)
      if (dup) return structuredClone(dup)
      const created: ApprovalRule = {
        id: crypto.randomUUID(),
        scope: 'session',
        projectId: resolvedProjectId,
        kind: input.kind,
        pattern: normalizedPattern,
        matchType: input.matchType,
        createdAt: Date.now(),
        ...(cleanLabel ? { label: cleanLabel } : {})
      }
      const next = [...existing, created].slice(-100)
      this.sessionApprovalRules.set(resolvedSessionId, next)
      return structuredClone(created)
    }

    const pid = resolvedProjectId!
    const currentMap = this.deps.settings.get().approvalRulesByProject ?? {}
    const existing = currentMap[pid] ?? []
    const dup = existing.find(dedupCmp)
    if (dup) return structuredClone(dup)

    const created: ApprovalRule = {
      id: crypto.randomUUID(),
      scope: 'project',
      projectId: pid,
      kind: input.kind,
      pattern: normalizedPattern,
      matchType: input.matchType,
      createdAt: Date.now(),
      ...(cleanLabel ? { label: cleanLabel } : {})
    }
    const nextProjectRules = [...existing, created].slice(-200)
    this.deps.updateSettings({
      approvalRulesByProject: {
        ...currentMap,
        [pid]: nextProjectRules
      }
    })
    return structuredClone(created)
  }

  removeApprovalRule(input: RemoveApprovalRuleInput): void {
    const ruleId = input.ruleId?.trim()
    if (!ruleId) return

    if (input.scope === 'session') {
      const sid = input.sessionId?.trim()
      if (!sid) return
      const existing = this.sessionApprovalRules.get(sid)
      if (!existing) return
      if (ruleId === '*') {
        this.sessionApprovalRules.delete(sid)
        return
      }
      const next = existing.filter((r) => r.id !== ruleId)
      if (next.length === 0) this.sessionApprovalRules.delete(sid)
      else this.sessionApprovalRules.set(sid, next)
      return
    }

    if (input.scope === 'project') {
      const currentMap = this.deps.settings.get().approvalRulesByProject ?? {}
      const targetProjectId = input.projectId?.trim()
      if (targetProjectId) {
        const existing = currentMap[targetProjectId]
        if (!existing) return
        const nextMap = { ...currentMap }
        if (ruleId === '*') {
          delete nextMap[targetProjectId]
        } else {
          const filtered = existing.filter((r) => r.id !== ruleId)
          if (filtered.length === existing.length) return
          if (filtered.length === 0) delete nextMap[targetProjectId]
          else nextMap[targetProjectId] = filtered
        }
        this.deps.updateSettings({ approvalRulesByProject: nextMap })
        return
      }
      // Fallback: remove matching ruleId across all projects
      let changed = false
      const nextMap: Record<string, ApprovalRule[]> = {}
      for (const [pid, rules] of Object.entries(currentMap)) {
        const filtered = rules.filter((r) => r.id !== ruleId)
        if (filtered.length !== rules.length) changed = true
        if (filtered.length > 0) nextMap[pid] = filtered
      }
      if (changed) {
        this.deps.updateSettings({ approvalRulesByProject: nextMap })
      }
    }
  }

  // ---------------- Session Cleanup & State Queries ----------------

  clearPendingApprovalsForSession(sessionId: string): void {
    const pendingApprovals = this.approvalsBySession.get(sessionId)
    if (!pendingApprovals || pendingApprovals.size === 0) return
    const requestIds = [...pendingApprovals.keys()]
    this.approvalsBySession.delete(sessionId)
    const resolvedAt = this.deps.nowFn()
    for (const requestId of requestIds) {
      const key = JSON.stringify([sessionId, requestId])
      if (!this.resolvedApprovals.has(key)) {
        this.recordResolvedApproval(key, {
          sessionId,
          decision: 'deny',
          resolvedBy: 'server',
          resolvedAt,
          completion: Promise.resolve()
        })
      }
      if (!this.deps.isDbClosed()) {
        this.deps.emitSessionEvent(sessionId, {
          type: 'approval.resolved',
          requestId,
          decision: 'deny',
          resolvedBy: 'server',
          resolvedAt
        })
      }
    }
  }

  clearPendingUserInput(sessionId: string): void {
    this.pendingUserInputsBySession.delete(sessionId)
  }

  clearPendingStateSilent(sessionId: string): void {
    this.approvalsBySession.delete(sessionId)
    this.pendingUserInputsBySession.delete(sessionId)
  }

  clearSessionOnDelete(sessionId: string): void {
    this.approvalsBySession.delete(sessionId)
    this.pendingUserInputsBySession.delete(sessionId)
    this.sessionApprovalRules.delete(sessionId)
  }

  clearAll(): void {
    this.approvalsBySession.clear()
    this.pendingUserInputsBySession.clear()
    this.sessionApprovalRules.clear()
    this.resolvedApprovals.clear()
  }

  getPendingApprovals(sessionId: string): PendingApproval[] {
    const approvals = this.approvalsBySession.get(sessionId)
    return approvals ? [...approvals.values()] : []
  }

  getWaitingApprovalSessionIds(): Set<string> {
    const waitingSessionIds = new Set<string>()
    for (const [sessionId, pendingMap] of this.approvalsBySession.entries()) {
      if (pendingMap.size > 0) {
        waitingSessionIds.add(sessionId)
      }
    }
    return waitingSessionIds
  }

  collectActiveSessionIds(target: Set<string>): void {
    for (const [sid, map] of this.approvalsBySession.entries()) {
      if (map.size > 0) target.add(sid)
    }
    for (const sid of this.pendingUserInputsBySession.keys()) {
      target.add(sid)
    }
  }
}
