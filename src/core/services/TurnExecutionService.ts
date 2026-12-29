import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  hasBillableUsage,
  type EngineId,
  type EventEnvelope,
  type ModelOption,
  type RateLimitInfo,
  type ReasoningSummaryLevel,
  type ToolAutoReviewInfo,
  type UnifiedEvent,
  type UnifiedMode,
  type UnifiedUsage
} from '@shared/events'
import { parseModelEffortSpec } from '@shared/modelSpec'
import { applyPinnedSkillToPrompt } from '@shared/pinnedSkill'
import { deriveSessionTagFromPrompt, SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import {
  appendStreamTokenDelta,
  applyReportedUsageToLiveSpeed,
  createLiveTokenSpeedSample,
  finalizeTurnSpeedRecord,
  recordApprovalSpeedEvent,
  recordToolCallSpeedEvent,
  toPersistedMessageSpeedMetrics,
  type LiveTokenSpeedSample
} from '@shared/tokenSpeed'
import type {
  ChatMessage,
  InFlightUsageItem,
  PinnedSkillBinding,
  Project,
  Session,
  SessionRecoverableError,
  SessionRuntimeInfo,
  SessionRuntimeState,
  StagedAttachment,
  SteerTurnInput,
  SteerTurnResult,
  UsageAnalyticsQuery
} from '@shared/types'
import { AgyAcpAdapter } from '../adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '../adapters/codex/CodexAppServerAdapter'
import { WorkBuddyAcpAdapter } from '../adapters/workbuddy/WorkBuddyAcpAdapter'
import type { AgentAdapterCallbacks, IAgentAdapter } from '../adapters/types'
import { type AutoCompactService, evaluateAutoCompact } from '../compact/AutoCompactService'
import type { SettingsStore } from '../config/SettingsStore'
import type { PatchbayRepository } from '../db/repositories'
import type { DiffService } from '../diff/DiffService'
import type { TurnBaselineTracker } from '../diff/TurnBaselineTracker'
import { classifyFallbackToolCallEvent } from '../diff/toolMutationClassifier'
import { resolveSafeProjectPath } from '../files/FileTreeService'
import type { HandoffPackService } from '../handoff/HandoffPackService'
import type { PatchbayPaths } from '../paths'
import {
  fitToolPreview,
  MAX_TURN_WARNINGS,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../utils/OutputRingBuffer'
import { deriveSessionTitleFromPrompt, isDefaultSessionTitle } from '../utils/sessionTitle'
import type { ApprovalPolicyService } from './ApprovalPolicyService'
import type { ComposerCatalogService } from './ComposerCatalogService'
import type { SessionMessageStore } from './SessionMessageStore'
import type { SessionReferenceService } from './SessionReferenceService'
import type { TurnWatchdog } from './TurnWatchdog'

const MODE_PRIVILEGE_RANK: Record<UnifiedMode, number> = {
  'read-only': 0,
  'approve-edits': 1,
  auto: 2,
  turbo: 3
}

export const MAX_COMPACT_REASON_LENGTH = 120
const COMPACT_REASON_CONTROL_RE = /[\x00-\x1f\x7f\u2028\u2029]+/g

export function normalizeCompactReason(raw: unknown): string {
  if (typeof raw !== 'string') return '手动触发上下文压缩'
  const cleaned = raw.replace(COMPACT_REASON_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return '手动触发上下文压缩'
  return cleaned.slice(0, MAX_COMPACT_REASON_LENGTH)
}

export interface TurnSecurityContext {
  isRemoteTriggered: boolean
  forceApproval: boolean
  /** Present and true only when the host explicitly authorized remote turbo for this turn (omitted when false). */
  allowRemoteTurbo?: boolean
  /** Remote device ID that triggered this turn (for accurate audit attribution). */
  remoteDeviceId?: string
}

/**
 * Single source of truth for whether an active turn's approvals must be forcibly routed to
 * human approval rather than auto-approved in turbo mode.
 * - Host-local turns: forced only when `forceApproval` is true (e.g. compacting).
 * - Remote-triggered turns: forced when `forceApproval` is true OR remote turbo was not authorized.
 */
export function isTurnApprovalForced(ctx: {
  isRemoteTriggered?: boolean
  forceApproval?: boolean
  allowRemoteTurbo?: boolean
}): boolean {
  if (ctx.forceApproval === true) return true
  if (ctx.isRemoteTriggered === true) return ctx.allowRemoteTurbo !== true
  return false
}

export function clampRemoteTurnMode(
  mode: UnifiedMode,
  opts?: SendPromptOptions
): UnifiedMode {
  if (!opts?.isRemoteTriggered && !opts?.forceApproval) {
    return mode
  }
  if (opts.forceApproval) {
    return mode === 'read-only' ? 'read-only' : 'approve-edits'
  }
  if (mode === 'turbo') {
    return opts.allowRemoteTurbo === true ? 'turbo' : 'auto'
  }
  return mode
}

export type SendPromptInput = {
  sessionId: string
  text: string
  mode?: UnifiedMode
  model?: string | null
  thoughtLevel?: string | null
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  attachments?: StagedAttachment[]
  referencedSessionIds?: string[]
  rewindFromMessageId?: string
  retryMessageId?: string
}

export interface SendPromptOptions {
  isRemoteTriggered?: boolean
  forceApproval?: boolean
  allowRemoteTurbo?: boolean
  remoteDeviceId?: string
}

export interface ActiveTurnBuffer {
  baselineToken: string
  operationId: string
  aborted: boolean
  finalized?: boolean
  settled?: boolean
  errorEmitted?: boolean
  isRemoteTriggered?: boolean
  forceApproval?: boolean
  allowRemoteTurbo?: boolean
  remoteDeviceId?: string
  mode: UnifiedMode
  requestedModel: string | null
  actualModel?: string
  assistantMessageId: string
  externalTurnId?: string
  startedAt: number
  text: string
  thinking: string
  steps: NonNullable<ChatMessage['steps']>
  stepsExplanation?: string
  focus?: string
  questions: NonNullable<ChatMessage['questions']>
  toolCalls: NonNullable<ChatMessage['toolCalls']>
  warnings: string[]
  speedSample?: LiveTokenSpeedSample
  latestUsage?: UnifiedUsage
  latestContextUsage?: UnifiedUsage
  latestBillableUsage?: UnifiedUsage
  usagePersisted?: boolean
  lateUsageDeadline?: number
  pendingAutoCompactReason?: string
}

export interface TurnExecutionServiceDeps {
  paths: PatchbayPaths
  repo: PatchbayRepository
  settings: SettingsStore
  adapters: Record<EngineId, IAgentAdapter>
  messageStore: SessionMessageStore
  sessionReference?: SessionReferenceService
  handoffPack: HandoffPackService
  autoCompact: AutoCompactService
  diff: DiffService
  turnBaselines: TurnBaselineTracker
  turnWatchdog: TurnWatchdog
  composerCatalog: ComposerCatalogService
  approvalPolicy: ApprovalPolicyService
  nowFn: () => number
  isDbClosed: () => boolean
  isDisposing: () => boolean
  assertNotClosing: () => void
  assertSessionAvailable: (sessionId: string) => void
  isDeletingSession: (sessionId: string) => boolean
  isDeletingProject: (projectId: string) => boolean
  isSwitchingEngine: (sessionId: string) => boolean
  isWorktreeRemoving?: (worktreePath: string | null | undefined) => boolean
  getSessionModeCeiling?: (sessionId: string) => UnifiedMode | null
  getClosingBaseline: (
    sessionId: string
  ) => { turnToken?: string; promise: Promise<void> } | undefined
  finalizeTurnBaselines: (
    sessionId: string,
    opts?: { interrupted?: boolean; turnToken?: string }
  ) => Promise<void>
  emitSessionEvent: (sessionId: string, event: UnifiedEvent) => EventEnvelope
  getSessionPinnedSkill: (sessionId: string) => PinnedSkillBinding | null
  clearSessionSnoozeIfActive: (sessionId: string, emitEvent?: boolean) => boolean
  clearColdStartInterrupted: (sessionId: string) => void
  getSessionRuntime: (sessionId: string) => SessionRuntimeState
  onSessionMetaModels: (
    sessionId: string,
    session: Session | null,
    models: ModelOption[]
  ) => void
  onSessionMetaRateLimit: (
    sessionId: string,
    session: Session | null,
    rateLimit: RateLimitInfo
  ) => void
  resolveSessionWorkRoot?: (session: Session, project: Project) => Promise<string>
}

export function normalizeSessionServiceTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed.slice(0, 64) : null
}

export function normalizeSessionReasoningSummary(raw: unknown): ReasoningSummaryLevel | null {
  if (raw === 'auto' || raw === 'concise' || raw === 'detailed' || raw === 'none') {
    return raw
  }
  return null
}

function sanitizeCoreAutoReview(
  raw: ToolAutoReviewInfo | undefined
): ToolAutoReviewInfo | undefined {
  if (!raw) return undefined
  if (raw.decision !== 'auto-approved' && raw.decision !== 'escalated' && raw.decision !== 'denied') {
    return undefined
  }
  const reason =
    typeof raw.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim().slice(0, 320)
      : undefined
  return reason ? { decision: raw.decision, reason } : { decision: raw.decision }
}

/**
 * Internal collaborator of PatchbayCore owning turn execution, steer segmentation,
 * soft abort / hard force-stop, re-entrancy-guarded /compact, adapter recovery,
 * serialized mode updates, watchdog coordination, and adapter event stream handling.
 */
export class TurnExecutionService {
  private readonly pendingModeUpdates = new Map<string, Promise<unknown>>()
  private readonly abortingTurns = new Map<string, Promise<void>>()
  private readonly activeTurns = new Map<string, ActiveTurnBuffer>()
  private readonly activeModelBySession = new Map<string, string>()
  private readonly recoverableErrorsBySession = new Map<string, SessionRecoverableError>()
  private readonly resumingSessions = new Map<string, Promise<SessionRuntimeInfo>>()
  private readonly modeVersionBySession = new Map<string, number>()
  private readonly compactingSessions = new Map<string, Promise<void>>()
  private readonly compactingTokens = new Map<string, symbol>()
  private readonly cancelledCompactTokens = new Set<symbol>()
  private readonly compactUsageBySession = new Map<string, UnifiedUsage>()
  private readonly forceStoppingSessions = new Map<string, Promise<void>>()
  private readonly abortedTurnCompleted = new Set<string>()

  constructor(private readonly deps: TurnExecutionServiceDeps) {}

  // ---------------- State Queries & Lifecycle Coordination ----------------

  hasActiveTurn(sessionId: string): boolean {
    return this.activeTurns.has(sessionId)
  }

  hasInFlightSessionWork(sessionId: string): boolean {
    return (
      this.activeTurns.has(sessionId) ||
      this.compactingSessions.has(sessionId) ||
      this.resumingSessions.has(sessionId) ||
      this.abortingTurns.has(sessionId) ||
      this.forceStoppingSessions.has(sessionId)
    )
  }

  getActiveTurnSnapshot(
    sessionId: string
  ): { startedAt: number; toolCalls: NonNullable<ChatMessage['toolCalls']> } | null {
    const turn = this.activeTurns.get(sessionId)
    if (!turn) return null
    return { startedAt: turn.startedAt, toolCalls: turn.toolCalls }
  }

  /**
   * Returns filtered live snapshots of unsettled in-flight turns for separate UI observation.
   * Never persisted directly and excluded from settled ledger sums to prevent double counting.
   */
  listActiveTurnUsageSnapshots(
    query?: UsageAnalyticsQuery,
    settledIds?: ReadonlySet<string>
  ): InFlightUsageItem[] {
    const items: InFlightUsageItem[] = []
    for (const [sessionId, turn] of this.activeTurns.entries()) {
      if (turn.finalized || settledIds?.has(turn.operationId)) continue
      const session = this.deps.repo.getSession(sessionId)
      if (!session) continue
      if (query?.projectId && session.projectId !== query.projectId) continue
      if (query?.sessionId && session.id !== query.sessionId) continue
      if (query?.engine && session.engine !== query.engine) continue
      const effectiveModel =
        turn.actualModel ?? turn.requestedModel ?? this.activeModelBySession.get(sessionId) ?? session.model ?? null
      if (query?.model) {
        if (query.model === 'default') {
          if (effectiveModel && effectiveModel !== 'default') continue
        } else if (effectiveModel !== query.model) {
          continue
        }
      }
      if (typeof query?.fromTs === 'number' && turn.startedAt < query.fromTs) continue
      if (typeof query?.toTs === 'number' && turn.startedAt > query.toTs) continue
      const project = this.deps.repo.getProject(session.projectId)
      const billable = hasBillableUsage(turn.latestBillableUsage) ? { ...turn.latestBillableUsage } : null
      items.push({
        operationId: turn.operationId,
        sessionId: session.id,
        sessionTitle: session.title,
        projectId: session.projectId,
        projectName: project?.name ?? `项目 (${session.projectId.slice(0, 8)})`,
        engine: session.engine,
        model: effectiveModel,
        startedAt: turn.startedAt,
        usage: billable,
        contextUsed: billable?.contextUsed ?? turn.latestContextUsage?.contextUsed ?? null,
        contextWindow: billable?.contextWindow ?? turn.latestContextUsage?.contextWindow ?? null
      })
    }
    return items
  }

  getTurnSecurityContext(sessionId: string): TurnSecurityContext {
    const turn = this.activeTurns.get(sessionId)
    const compacting =
      this.compactingSessions.has(sessionId) || this.compactingTokens.has(sessionId)
    const isRemoteTriggered = turn?.isRemoteTriggered === true
    const forceApproval = turn?.forceApproval === true || compacting
    const allowRemoteTurbo = !forceApproval && isRemoteTriggered && turn?.allowRemoteTurbo === true
    return {
      isRemoteTriggered,
      forceApproval,
      ...(allowRemoteTurbo ? { allowRemoteTurbo: true } : {}),
      ...(turn?.remoteDeviceId ? { remoteDeviceId: turn.remoteDeviceId } : {})
    }
  }

  getActiveTurnPolicyContext(sessionId: string): {
    active: boolean
    turnMode?: UnifiedMode
    sessionMode?: UnifiedMode
    forceApproval: boolean
  } {
    const session = this.deps.repo.getSession(sessionId)
    const turn = this.activeTurns.get(sessionId)
    const active = Boolean(turn && !turn.aborted)
    return {
      active,
      turnMode: active ? turn?.mode : undefined,
      sessionMode: session?.mode,
      forceApproval: active ? turn?.forceApproval === true : false
    }
  }

  isSessionBusy(sessionId: string): boolean {
    return (
      this.activeTurns.has(sessionId) ||
      this.resumingSessions.has(sessionId) ||
      this.compactingSessions.has(sessionId) ||
      this.forceStoppingSessions.has(sessionId) ||
      this.abortingTurns.has(sessionId)
    )
  }

  hasAnyInFlightLifecycleWork(): boolean {
    return (
      this.resumingSessions.size > 0 ||
      this.forceStoppingSessions.size > 0 ||
      this.abortingTurns.size > 0
    )
  }

  getRecoverableError(sessionId: string): SessionRecoverableError | null {
    return this.recoverableErrorsBySession.get(sessionId) ?? null
  }

  getRunningSessionIds(excluding: ReadonlySet<string>): Set<string> {
    const runningSessionIds = new Set<string>()
    for (const sessionId of this.activeTurns.keys()) {
      if (!excluding.has(sessionId)) runningSessionIds.add(sessionId)
    }
    for (const sessionId of this.compactingSessions.keys()) {
      if (!excluding.has(sessionId)) runningSessionIds.add(sessionId)
    }
    return runningSessionIds
  }

  collectActiveSessionIds(target: Set<string>): void {
    for (const sid of this.activeTurns.keys()) target.add(sid)
    for (const sid of this.compactingSessions.keys()) target.add(sid)
    for (const sid of this.resumingSessions.keys()) target.add(sid)
    for (const sid of this.forceStoppingSessions.keys()) target.add(sid)
    for (const sid of this.abortingTurns.keys()) target.add(sid)
  }

  resetTurnWatchdog(sessionId: string): void {
    this.deps.turnWatchdog.resetTimer(sessionId)
  }

  markTurnAbortedForDelete(sessionId: string): boolean {
    this.deps.turnWatchdog.endTurn(sessionId)
    const turn = this.activeTurns.get(sessionId)
    if (turn) turn.aborted = true
    return Boolean(turn)
  }

  async waitForInFlightBeforeAdapterClose(sessionId: string): Promise<void> {
    const recovery = this.resumingSessions.get(sessionId)
    if (recovery) await Promise.allSettled([recovery])
    const forceStopping = this.forceStoppingSessions.get(sessionId)
    if (forceStopping) await Promise.allSettled([forceStopping])
    const aborting = this.abortingTurns.get(sessionId)
    if (aborting) await Promise.allSettled([aborting])
  }

  async waitForCompactingForDelete(sessionId: string): Promise<boolean> {
    const compacting = this.compactingSessions.get(sessionId)
    if (!compacting) return false
    await Promise.allSettled([compacting])
    return true
  }

  clearSessionState(sessionId: string): void {
    this.activeTurns.delete(sessionId)
    this.activeModelBySession.delete(sessionId)
    this.compactUsageBySession.delete(sessionId)
    this.modeVersionBySession.delete(sessionId)
    this.recoverableErrorsBySession.delete(sessionId)
  }

  clearCachesOnRestore(): void {
    this.recoverableErrorsBySession.clear()
    this.activeModelBySession.clear()
    this.compactUsageBySession.clear()
    this.modeVersionBySession.clear()
  }

  // ---------------- Adapter Resume & Recovery ----------------

  async resumeSession(sessionId: string): Promise<SessionRuntimeInfo> {
    this.deps.assertNotClosing()
    this.deps.assertSessionAvailable(sessionId)
    const pending = this.resumingSessions.get(sessionId)
    if (pending) return pending
    const session = this.deps.repo.getSession(sessionId)
    if (!session) throw new Error(`会话不存在：${sessionId}`)
    const project = this.deps.repo.getProject(session.projectId)
    if (!project) throw new Error(`项目不存在：${session.projectId}`)
    if (this.deps.isSwitchingEngine(sessionId)) {
      throw new Error('当前会话正在切换引擎，暂不能恢复。')
    }
    if (this.forceStoppingSessions.has(sessionId)) {
      throw new Error('当前会话正在强杀进程，暂不能恢复。')
    }
    if (this.abortingTurns.has(sessionId)) {
      throw new Error('当前会话正在中止当前回合，请稍候再恢复。')
    }
    if (this.compactingSessions.has(sessionId)) {
      throw new Error('当前会话正在压缩上下文，暂不能恢复。')
    }
    const activeTurn = this.activeTurns.get(sessionId)
    if (activeTurn && !activeTurn.aborted) {
      throw new Error('当前会话有进行中的回合，暂不能恢复。')
    }

    const recovery = this.restartAdapter(session, project)
    this.resumingSessions.set(sessionId, recovery)
    try {
      return await recovery
    } finally {
      this.resumingSessions.delete(sessionId)
    }
  }

  // Route recovery meta updates through SessionMessageStore so atomic .tmp+rename and all metadata fields stay preserved.
  private writeRecoveryMeta(session: Session): void {
    this.deps.messageStore.writeMeta(session, {
      status: session.status,
      externalSessionId: session.externalSessionId
    })
  }

  private hasPartialTurnOutput(turn: ActiveTurnBuffer): boolean {
    return (
      turn.text.length > 0 ||
      turn.thinking.length > 0 ||
      turn.steps.length > 0 ||
      turn.questions.length > 0 ||
      turn.toolCalls.length > 0 ||
      turn.warnings.length > 0
    )
  }

  private finalizeErrorTurnPartialOutput(
    project: Project | null,
    sessionId: string,
    turn: ActiveTurnBuffer | undefined
  ): void {
    if (!turn || turn.aborted || turn.finalized) return
    if (this.hasPartialTurnOutput(turn)) {
      const finalUsage = this.resolveFinalTurnUsage(turn)
      this.finalizeTurnOnce(
        project,
        sessionId,
        turn,
        'error-interrupted',
        turn.externalTurnId ?? turn.assistantMessageId,
        finalUsage.billable
      )
      return
    }
    this.persistPendingBillableUsage(sessionId, turn)
  }

  private persistPendingBillableUsage(sessionId: string, turn: ActiveTurnBuffer | undefined): void {
    if (!turn || turn.finalized || !hasBillableUsage(turn.latestBillableUsage) || this.deps.isDbClosed()) {
      return
    }
    const latestSession = this.deps.repo.getSession(sessionId)
    if (!latestSession) return
    this.persistBillableUsageIdempotent({
      operationId: turn.operationId,
      session: latestSession,
      projectId: latestSession.projectId,
      turn,
      turnId: turn.externalTurnId ?? turn.assistantMessageId,
      billableUsage: turn.latestBillableUsage,
      contextUsage: turn.latestContextUsage,
      durationMs: Date.now() - turn.startedAt
    })
  }

  private scheduleAutoCompact(sessionId: string, projectId: string, reason: string): void {
    void this.triggerCompact(sessionId, reason).catch((err) => {
      if (
        this.deps.isDbClosed() ||
        this.deps.isDisposing() ||
        this.deps.isDeletingSession(sessionId) ||
        this.deps.isDeletingProject(projectId) ||
        !this.deps.repo.getSession(sessionId)
      ) {
        return
      }
      this.deps.emitSessionEvent(sessionId, {
        type: 'warning',
        message: `自动上下文压缩未能完成：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    })
  }

  private async resolveEffectiveProject(session: Session, project: Project): Promise<Project> {
    if (!session.worktreePath?.trim() || !this.deps.resolveSessionWorkRoot) {
      return project
    }
    const effectiveRoot = await this.deps.resolveSessionWorkRoot(session, project)
    return effectiveRoot === project.rootPath ? project : { ...project, rootPath: effectiveRoot }
  }

  private async restartAdapter(session: Session, project: Project): Promise<SessionRuntimeInfo> {
    const sessionId = session.id
    const adapter = this.deps.adapters[session.engine]
    try {
      if (this.activeTurns.get(sessionId)?.aborted) {
        this.activeTurns.delete(sessionId)
      }
      this.deps.turnWatchdog.endTurn(sessionId)
      await adapter.closeSession(sessionId)
      this.deps.approvalPolicy.clearPendingStateSilent(sessionId)
      this.deps.assertNotClosing()
      const previousError = this.recoverableErrorsBySession.get(sessionId)
      const savedMeta = this.deps.messageStore.readMeta(sessionId)
      const savedThoughtLevel = savedMeta?.thoughtLevel ?? null
      const savedServiceTier = normalizeSessionServiceTier(savedMeta?.serviceTier)
      const savedReasoningSummary = normalizeSessionReasoningSummary(savedMeta?.reasoningSummary)
      const effectiveProject = await this.resolveEffectiveProject(session, project)
      const start = {
        requireResume: true,
        sessionId,
        cwd: effectiveProject.rootPath,
        mode: session.mode,
        model: session.model,
        thoughtLevel: savedThoughtLevel,
        serviceTier: savedServiceTier,
        reasoningSummary: savedReasoningSummary,
        externalSessionId: session.externalSessionId
      }
      const externalSessionId = await adapter.ensureSession(
        start,
        this.createAdapterCallbacks(effectiveProject)
      )
      this.deps.assertNotClosing()
      const latestError = this.recoverableErrorsBySession.get(sessionId)
      if (latestError && latestError !== previousError) throw new Error(latestError.message)
      this.writeRecoveryMeta(
        this.deps.repo.updateSession(sessionId, {
          externalSessionId,
          status: 'idle',
          lastActiveAt: Date.now()
        })
      )
      this.recoverableErrorsBySession.delete(sessionId)
      this.deps.clearColdStartInterrupted(sessionId)
      return this.deps.getSessionRuntime(sessionId)
    } catch (err) {
      if (this.deps.isDbClosed()) throw err
      this.recoverableErrorsBySession.set(sessionId, {
        message: err instanceof Error ? err.message : String(err),
        code: this.recoverableErrorsBySession.get(sessionId)?.code ?? 'unknown',
        recoverable: true,
        occurredAt: Date.now()
      })
      this.writeRecoveryMeta(
        this.deps.repo.updateSession(sessionId, {
          externalSessionId: session.externalSessionId,
          status: 'error',
          lastActiveAt: Date.now()
        })
      )
      throw err
    }
  }

  // ---------------- Serialized Session Mode Updates ----------------

  async setSessionMode(
    sessionId: string,
    mode: UnifiedMode,
    opts?: { isRemoteTriggered?: boolean }
  ): Promise<Session> {
    this.deps.assertNotClosing()
    this.deps.assertSessionAvailable(sessionId)
    if (this.deps.isSwitchingEngine(sessionId)) {
      throw new Error('当前会话正在切换引擎，暂不能切换权限模式。')
    }
    const prev = this.pendingModeUpdates.get(sessionId) ?? Promise.resolve()
    const run = prev
      .catch(() => {})
      .then(() => this.runSetSessionMode(sessionId, mode, opts))
    this.pendingModeUpdates.set(sessionId, run)
    try {
      return await run
    } finally {
      if (this.pendingModeUpdates.get(sessionId) === run) {
        this.pendingModeUpdates.delete(sessionId)
      }
    }
  }

  private async runSetSessionMode(
    sessionId: string,
    mode: UnifiedMode,
    opts?: { isRemoteTriggered?: boolean }
  ): Promise<Session> {
    this.deps.assertNotClosing()
    this.deps.assertSessionAvailable(sessionId)
    if (this.deps.isSwitchingEngine(sessionId)) {
      throw new Error('当前会话正在切换引擎，暂不能切换权限模式。')
    }
    const session = this.deps.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    const modeCeiling = this.deps.getSessionModeCeiling?.(sessionId) ?? null
    if (modeCeiling && MODE_PRIVILEGE_RANK[mode] > MODE_PRIVILEGE_RANK[modeCeiling]) {
      throw new Error(`活跃 Runbook 步骤权限已锁定上限为 ${modeCeiling}，禁止提升至 ${mode}。`)
    }
    const prevActiveTurn = this.activeTurns.get(sessionId)
    const prevTurnMode = prevActiveTurn && !prevActiveTurn.aborted ? prevActiveTurn.mode : null
    const elevatedBeforeAwait =
      prevActiveTurn != null &&
      !prevActiveTurn.aborted &&
      MODE_PRIVILEGE_RANK[mode] > MODE_PRIVILEGE_RANK[prevActiveTurn.mode]
    if (elevatedBeforeAwait) {
      prevActiveTurn.mode = mode
    }
    try {
      // Confirm underlying engine accepted the mode BEFORE persisting to DB & bumping modeVersion
      await this.deps.adapters[session.engine].setMode(sessionId, mode)
    } catch (err) {
      if (
        elevatedBeforeAwait &&
        prevTurnMode !== null &&
        this.activeTurns.get(sessionId) === prevActiveTurn &&
        prevActiveTurn.mode === mode
      ) {
        prevActiveTurn.mode = prevTurnMode
      }
      throw err
    }
    this.deps.assertNotClosing()
    this.deps.assertSessionAvailable(sessionId)
    if (!this.deps.repo.getSession(sessionId)) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    let updated = this.deps.repo.updateSession(sessionId, { mode })
    this.modeVersionBySession.set(sessionId, (this.modeVersionBySession.get(sessionId) ?? 0) + 1)
    // Keep active turn policy high-water mark synced upward without ever downgrading a running
    // turn's already-elevated privilege record.
    const activeTurn = this.activeTurns.get(sessionId)
    if (
      activeTurn &&
      !activeTurn.aborted &&
      MODE_PRIVILEGE_RANK[mode] > MODE_PRIVILEGE_RANK[activeTurn.mode]
    ) {
      activeTurn.mode = mode
    }
    // Only host-local mode switches may auto-allow already-pending approvals when escalating to turbo.
    // Remote mode switches must NEVER implicitly approve pre-existing pending approvals.
    if (mode === 'turbo' && opts?.isRemoteTriggered !== true) {
      const idled = await this.deps.approvalPolicy.autoAllowPendingApprovalsForTurbo(sessionId)
      if (idled) {
        updated = idled
      }
    }
    return updated
  }

  // ---------------- Attachment Validation ----------------

  async waitForPendingModeUpdate(sessionId: string): Promise<void> {
    while (this.pendingModeUpdates.has(sessionId)) {
      await this.pendingModeUpdates.get(sessionId)?.catch(() => {})
    }
  }

  private clampModeByCeiling(sessionId: string, mode: UnifiedMode): UnifiedMode {
    const ceiling = this.deps.getSessionModeCeiling?.(sessionId) ?? null
    if (!ceiling) return mode
    return MODE_PRIVILEGE_RANK[mode] > MODE_PRIVILEGE_RANK[ceiling] ? ceiling : mode
  }

  private validateSessionAttachments(
    sessionId: string,
    attachments: readonly StagedAttachment[] | undefined
  ): void {
    for (const attachment of attachments ?? []) {
      if (typeof attachment?.absPath !== 'string' || !path.isAbsolute(attachment.absPath)) {
        throw new Error('附件不属于当前会话')
      }
      let resolvedAttachmentPath: string
      try {
        resolvedAttachmentPath = resolveSafeProjectPath(
          this.deps.paths.sessionTmpDir(sessionId),
          attachment.absPath
        )
      } catch {
        throw new Error('附件不属于当前会话')
      }
      let stat: fs.Stats
      try {
        stat = fs.statSync(resolvedAttachmentPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          throw new Error(
            `附件「${attachment.fileName || '未知文件'}」已失效或被清理，请从输入框移除后重试`
          )
        }
        throw err
      }
      if (!stat.isFile()) {
        throw new Error('附件不属于当前会话')
      }
    }
  }

  // ---------------- Turn Execution & Steering ----------------

  async steerSession(input: SteerTurnInput): Promise<SteerTurnResult> {
    this.deps.assertNotClosing()
    this.deps.assertSessionAvailable(input.sessionId)
    if (this.deps.isSwitchingEngine(input.sessionId)) {
      return {
        accepted: false,
        reason: 'not-steerable',
        errorMessage: '当前会话正在切换引擎，暂不可运行中补充。'
      }
    }
    if (this.forceStoppingSessions.has(input.sessionId)) {
      return {
        accepted: false,
        reason: 'not-steerable',
        errorMessage: '当前会话正在强杀进程，请稍候重试。'
      }
    }
    if (this.resumingSessions.has(input.sessionId)) {
      return {
        accepted: false,
        reason: 'not-steerable',
        errorMessage: '当前会话正在恢复，暂不可运行中补充。'
      }
    }
    if (this.compactingSessions.has(input.sessionId)) {
      return {
        accepted: false,
        reason: 'not-steerable',
        errorMessage: '正在压缩上下文，消息将在压缩完成后自动发送'
      }
    }
    const session = this.deps.repo.getSession(input.sessionId)
    if (!session) {
      return {
        accepted: false,
        reason: 'session-unavailable',
        errorMessage: `Session not found: ${input.sessionId}`
      }
    }
    const adapter = this.deps.adapters[session.engine]
    if (!adapter?.supportsSteer || typeof adapter.steerTurn !== 'function') {
      return {
        accepted: false,
        reason: 'unsupported',
        errorMessage: '当前引擎暂不支持运行中无损补充。'
      }
    }
    const turnBuffer = this.activeTurns.get(session.id)
    if (!turnBuffer || turnBuffer.aborted) {
      return {
        accepted: false,
        reason: 'no-active-turn',
        errorMessage: '当前没有运行中的回合。'
      }
    }
    const trimmedText = typeof input.text === 'string' ? input.text.trim() : ''
    const attachments =
      input.attachments && input.attachments.length > 0 ? input.attachments : undefined
    if (!trimmedText && !attachments) {
      return {
        accepted: false,
        reason: 'error',
        errorMessage: '补充内容不能为空。'
      }
    }
    this.validateSessionAttachments(session.id, attachments)

    const result = await adapter.steerTurn({
      sessionId: session.id,
      text: trimmedText,
      attachments
    })
    if (!result.accepted) {
      return result
    }
    if (
      this.deps.isDbClosed() ||
      this.deps.isDeletingSession(session.id) ||
      this.abortingTurns.has(session.id) ||
      this.forceStoppingSessions.has(session.id) ||
      turnBuffer.aborted ||
      turnBuffer.finalized ||
      this.activeTurns.get(session.id) !== turnBuffer
    ) {
      return {
        accepted: false,
        reason: 'no-active-turn',
        errorMessage: '当前回合在提交补充消息时已结束或被中止。'
      }
    }

    const settledToolCalls = turnBuffer.toolCalls.filter((t) => t.status !== 'running')
    const runningToolCalls = turnBuffer.toolCalls.filter((t) => t.status === 'running')
    const hasPreSteerPartial =
      turnBuffer.text.length > 0 ||
      turnBuffer.thinking.length > 0 ||
      turnBuffer.steps.length > 0 ||
      turnBuffer.questions.length > 0 ||
      settledToolCalls.length > 0 ||
      turnBuffer.warnings.length > 0

    const now = Date.now()
    let frozenAssistantMessageId: string | undefined
    if (hasPreSteerPartial) {
      const partialAssistant: ChatMessage = {
        id: turnBuffer.assistantMessageId,
        sessionId: session.id,
        role: 'assistant',
        content: turnBuffer.text,
        thinking: turnBuffer.thinking || undefined,
        steps: turnBuffer.steps.length > 0 ? [...turnBuffer.steps] : undefined,
        stepsExplanation: turnBuffer.steps.length > 0 ? turnBuffer.stepsExplanation : undefined,
        questions: turnBuffer.questions.length > 0 ? [...turnBuffer.questions] : undefined,
        toolCalls: settledToolCalls.length > 0 ? settledToolCalls : undefined,
        warnings: turnBuffer.warnings.length > 0 ? [...turnBuffer.warnings] : undefined,
        ...(turnBuffer.externalTurnId ? { turnId: turnBuffer.externalTurnId } : {}),
        createdAt: now
      }
      await this.deps.messageStore.appendMessageAsync(session.id, partialAssistant)
      frozenAssistantMessageId = partialAssistant.id
      turnBuffer.assistantMessageId = crypto.randomUUID()
      turnBuffer.text = ''
      turnBuffer.thinking = ''
      turnBuffer.steps = []
      turnBuffer.stepsExplanation = undefined
      turnBuffer.questions = []
      turnBuffer.toolCalls = runningToolCalls
      turnBuffer.warnings = []
    }

    const steeredMessage: ChatMessage = {
      id: crypto.randomUUID(),
      sessionId: session.id,
      role: 'user',
      content: trimmedText,
      attachments,
      steered: true,
      createdAt: frozenAssistantMessageId ? now + 1 : now
    }
    if (this.deps.isDbClosed() || this.deps.isDeletingSession(session.id)) {
      return {
        accepted: false,
        reason: 'no-active-turn',
        errorMessage: '当前回合在保存补充消息时已结束或被删除。'
      }
    }
    await this.deps.messageStore.appendMessageAsync(session.id, steeredMessage)
    this.deps.turnWatchdog.recordActivity(session.id, '已注入运行中补充指令')
    this.deps.emitSessionEvent(session.id, {
      type: 'turn.steered',
      messageId: steeredMessage.id,
      text: steeredMessage.content,
      attachments: steeredMessage.attachments,
      turnId: result.turnId,
      ...(frozenAssistantMessageId ? { frozenAssistantMessageId } : {}),
      createdAt: steeredMessage.createdAt
    })
    return {
      accepted: true,
      turnId: result.turnId,
      messageId: steeredMessage.id
    }
  }

  async sendPrompt(input: SendPromptInput, opts?: SendPromptOptions): Promise<void> {
    return this.executePrompt(input, undefined, opts)
  }

  startPromptAsync(input: SendPromptInput, opts?: SendPromptOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      void this.executePrompt(input, resolve, opts).then(resolve, reject)
    })
  }

  private async executePrompt(
    input: SendPromptInput,
    onAccepted?: () => void,
    opts?: SendPromptOptions
  ): Promise<void> {
    this.deps.assertNotClosing()
    this.deps.assertSessionAvailable(input.sessionId)
    if (this.deps.isSwitchingEngine(input.sessionId)) {
      throw new Error('当前会话正在切换引擎，请等待切换完成后再发送。')
    }
    if (this.forceStoppingSessions.has(input.sessionId)) {
      throw new Error('当前会话正在强杀进程，请稍候重试。')
    }
    if (this.abortingTurns.has(input.sessionId)) {
      throw new Error('当前会话正在中止上一回合，请稍候重试。')
    }
    if (this.resumingSessions.has(input.sessionId)) {
      throw new Error('当前会话正在恢复，请等待恢复完成。')
    }
    if (this.compactingSessions.has(input.sessionId)) {
      throw new Error('当前会话正在执行上下文压缩，请等待压缩完成后再发送下一轮指令。')
    }
    if (this.activeTurns.has(input.sessionId)) {
      throw new Error('当前会话已有进行中的回合，请先等待完成或点击停止。')
    }
    const session = this.deps.repo.getSession(input.sessionId)
    if (!session) throw new Error(`Session not found: ${input.sessionId}`)
    if (session.worktreePath && this.deps.isWorktreeRemoving?.(session.worktreePath)) {
      throw new Error('当前会话绑定的 Worktree 正在删除中，无法发起新回合。')
    }
    const project = this.deps.repo.getProject(session.projectId)
    if (!project) throw new Error(`Project not found: ${session.projectId}`)

    this.validateSessionAttachments(session.id, input.attachments)

    const rewindFromMessageId = input.rewindFromMessageId?.trim() || null
    const retryMessageId = input.retryMessageId?.trim() || null
    if (rewindFromMessageId && retryMessageId) {
      throw new Error('不能同时指定编辑重发节点与原位重试消息。')
    }
    let rewindPrefixMessages: ChatMessage[] | null = null
    let retryPrefixMessages: ChatMessage[] | null = null
    let retriedUserMessage: ChatMessage | null = null
    if (rewindFromMessageId) {
      const existingMessages = this.deps.messageStore.readMessages(session.id)
      const rewindIndex = existingMessages.findIndex((m) => m.id === rewindFromMessageId)
      if (rewindIndex < 0) {
        throw new Error('未找到要编辑重发的历史消息，请刷新会话后重试。')
      }
      if (existingMessages[rewindIndex]!.role !== 'user') {
        throw new Error('仅支持从用户消息节点编辑重发。')
      }
      rewindPrefixMessages = existingMessages.slice(0, rewindIndex)
    } else if (retryMessageId) {
      const existingMessages = this.deps.messageStore.readMessages(session.id)
      const trailingMsg = existingMessages[existingMessages.length - 1]
      const prevMsg = existingMessages[existingMessages.length - 2]
      if (trailingMsg && trailingMsg.id === retryMessageId && trailingMsg.role === 'user') {
        retryPrefixMessages = existingMessages.slice(0, -1)
        retriedUserMessage = trailingMsg
      } else if (
        prevMsg &&
        prevMsg.id === retryMessageId &&
        prevMsg.role === 'user' &&
        trailingMsg &&
        trailingMsg.role === 'assistant'
      ) {
        retryPrefixMessages = existingMessages.slice(0, -2)
        retriedUserMessage = prevMsg
      }
    }

    const effectiveModel = input.model !== undefined ? input.model : session.model
    const assistantMessageId = crypto.randomUUID()
    // Register active turn synchronously BEFORE any await to close race window with concurrent send/compact
    const turnForceApproval = opts?.forceApproval === true
    const turnIsRemote = opts?.isRemoteTriggered === true
    const turnAllowRemoteTurbo =
      turnIsRemote && !turnForceApproval && opts?.allowRemoteTurbo === true
    const startedAt = this.deps.nowFn()
    const turnBuffer: ActiveTurnBuffer = {
      baselineToken: crypto.randomUUID(),
      operationId: assistantMessageId,
      aborted: false,
      isRemoteTriggered: turnIsRemote,
      forceApproval: turnForceApproval,
      allowRemoteTurbo: turnAllowRemoteTurbo,
      ...(opts?.remoteDeviceId ? { remoteDeviceId: opts.remoteDeviceId } : {}),
      mode: this.clampModeByCeiling(session.id, clampRemoteTurnMode(input.mode ?? session.mode, opts)),
      requestedModel: effectiveModel,
      assistantMessageId,
      startedAt,
      text: '',
      thinking: '',
      steps: [],
      questions: [],
      toolCalls: [],
      warnings: [],
      speedSample: createLiveTokenSpeedSample(startedAt)
    }
    this.activeTurns.set(session.id, turnBuffer)
    this.deps.clearColdStartInterrupted(session.id)
    this.deps.turnWatchdog.startTurn(session.id, '正在启动回合')
    const cancelled = () =>
      turnBuffer.aborted ||
      this.activeTurns.get(session.id) !== turnBuffer ||
      this.deps.isDbClosed()

    try {
      const effectiveProject = await this.resolveEffectiveProject(session, project)
      if (cancelled()) return
      if (
        this.deps.isWorktreeRemoving?.(session.worktreePath) ||
        this.deps.isWorktreeRemoving?.(effectiveProject.rootPath)
      ) {
        throw new Error('当前会话绑定的 Worktree 正在删除中，无法发起新回合。')
      }
      let effectiveMode = this.clampModeByCeiling(
        session.id,
        clampRemoteTurnMode(input.mode ?? session.mode, opts)
      )
      const initialModeVersion = this.modeVersionBySession.get(session.id) ?? 0
      const effectiveReferencedSessionIds =
        input.referencedSessionIds !== undefined
          ? input.referencedSessionIds
          : retriedUserMessage?.referencedSessions?.map((ref) => ref.sessionId)
      const resolvedSessionRefs =
        effectiveReferencedSessionIds &&
        effectiveReferencedSessionIds.length > 0 &&
        this.deps.sessionReference
          ? await this.deps.sessionReference.resolvePromptWithReferences({
              currentSessionId: session.id,
              referencedSessionIds: effectiveReferencedSessionIds,
              promptText: input.text
            })
          : { references: [], promptText: input.text }
      if (cancelled()) return

      const newUserMessage: ChatMessage = {
        id: crypto.randomUUID(),
        sessionId: session.id,
        role: 'user',
        content: input.text,
        attachments: input.attachments,
        ...(resolvedSessionRefs.references.length > 0
          ? { referencedSessions: resolvedSessionRefs.references }
          : {}),
        createdAt: Date.now()
      }

      const autoTagEnabled = this.deps.settings.get().chatBehavior?.autoTagNewSessions !== false
      const isSideChatSession = session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
      const hasVisibleSessionTags = session.tags.some((t) => t !== SIDE_CHAT_INTERNAL_TAG)
      const isEligibleFirstUserTurnForAutoTag =
        autoTagEnabled &&
        rewindPrefixMessages === null &&
        !isSideChatSession &&
        !hasVisibleSessionTags &&
        (await this.deps.messageStore.readMessagesAsync(session.id)).every((m) => m.role !== 'user')
      if (cancelled()) return

      let resolvedPrompt: { promptText: string; injected: boolean }
      if (rewindPrefixMessages !== null) {
        try {
          await this.deps.adapters[session.engine].closeSession(session.id)
        } catch {
          // Ignore cleanup errors when retiring an idle adapter session before rewind
        }
        if (cancelled()) return
        this.deps.approvalPolicy.clearPendingStateSilent(session.id)
        this.recoverableErrorsBySession.delete(session.id)
        const resetSession = this.deps.repo.updateSession(session.id, {
          externalSessionId: null,
          status: 'running',
          unread: false,
          lastActiveAt: Date.now()
        })
        const hasPriorDialogue = rewindPrefixMessages.some(
          (m) => m.role === 'user' || m.role === 'assistant' || m.role === 'checkpoint'
        )
        if (hasPriorDialogue) {
          await this.deps.messageStore.writeMetaAsync(resetSession)
          if (cancelled()) return
          resolvedPrompt = {
            promptText: this.deps.handoffPack.buildRewindPromptForPrefix({
              projectName: project.name,
              projectRootPath: effectiveProject.rootPath,
              session: resetSession,
              prefixMessages: rewindPrefixMessages,
              userPrompt: resolvedSessionRefs.promptText
            }),
            injected: false
          }
        } else {
          await this.deps.messageStore.writeMetaAsync(
            resetSession,
            resetSession.handoffPath ? { handoffInjected: false } : undefined
          )
          if (cancelled()) return
          resolvedPrompt = this.deps.handoffPack.resolveFirstTurnPrompt(
            resetSession,
            resolvedSessionRefs.promptText
          )
        }
        await this.deps.messageStore.saveMessagesAsync(session.id, [
          ...rewindPrefixMessages,
          newUserMessage
        ])
        if (cancelled()) return
        this.deps.emitSessionEvent(session.id, { type: 'session.meta', messagesRewound: true })
      } else {
        // Resolve first-turn switch-engine handoff injection BEFORE appending the user message
        resolvedPrompt = this.deps.handoffPack.resolveFirstTurnPrompt(
          session,
          resolvedSessionRefs.promptText
        )

        // Persist clean user message immediately (replacing trailing unanswered user bubble on retry)
        if (retryPrefixMessages !== null) {
          await this.deps.messageStore.saveMessagesAsync(session.id, [
            ...retryPrefixMessages,
            newUserMessage
          ])
        } else {
          await this.deps.messageStore.appendMessageAsync(session.id, newUserMessage)
        }
        if (cancelled()) return
      }

      // Auto-derive a concise local title & curated type tag from the first user prompt
      const currentForMeta = this.deps.repo.getSession(session.id)
      if (!currentForMeta) return
      const derivedTitle = isDefaultSessionTitle(currentForMeta.title)
        ? deriveSessionTitleFromPrompt(input.text)
        : null
      const derivedTag = isEligibleFirstUserTurnForAutoTag
        ? deriveSessionTagFromPrompt(input.text)
        : null
      if (derivedTitle || derivedTag) {
        const nextTags = derivedTag
          ? [...new Set([...currentForMeta.tags, derivedTag])]
          : undefined
        const patchedSession = this.deps.repo.updateSession(session.id, {
          ...(derivedTitle ? { title: derivedTitle } : {}),
          ...(nextTags ? { tags: nextTags } : {})
        })
        await this.deps.messageStore.writeMetaAsync(patchedSession)
        if (cancelled()) return
        this.deps.emitSessionEvent(session.id, {
          type: 'session.meta',
          ...(derivedTitle ? { title: derivedTitle } : {}),
          ...(nextTags ? { tags: patchedSession.tags } : {})
        })
      }

      if (onAccepted) {
        this.deps.repo.updateSession(session.id, {
          status: 'running',
          unread: false,
          lastActiveAt: Date.now()
        })
        this.deps.clearSessionSnoozeIfActive(session.id, true)
        onAccepted()
      } else {
        this.deps.clearSessionSnoozeIfActive(session.id, true)
      }
      while (this.pendingModeUpdates.has(session.id)) {
        await this.pendingModeUpdates.get(session.id)?.catch(() => {})
        if (cancelled()) return
      }
      if ((this.modeVersionBySession.get(session.id) ?? 0) !== initialModeVersion) {
        const refreshedBeforeMode = this.deps.repo.getSession(session.id)
        if (!refreshedBeforeMode) return
        effectiveMode = this.clampModeByCeiling(
          session.id,
          clampRemoteTurnMode(refreshedBeforeMode.mode, opts)
        )
        if (effectiveMode !== refreshedBeforeMode.mode) {
          await this.deps.adapters[session.engine].setMode(session.id, effectiveMode)
          if (cancelled()) return
        }
      } else if (effectiveMode !== session.mode) {
        await this.deps.adapters[session.engine].setMode(session.id, effectiveMode)
        if (cancelled()) return
      }

      await this.deps.getClosingBaseline(session.id)?.promise
      if (cancelled()) return
      const turnAdapter = this.deps.adapters[session.engine]
      const requireToolEvidence =
        turnAdapter instanceof AgyAcpAdapter ||
        turnAdapter instanceof CodexAppServerAdapter ||
        turnAdapter instanceof WorkBuddyAcpAdapter
      await this.deps.turnBaselines.begin(session.id, effectiveProject, cancelled, {
        requireToolEvidence,
        turnToken: turnBuffer.baselineToken
      })
      this.deps.assertNotClosing()
      if (cancelled()) return

      // Wait for any in-flight setSessionMode to commit to SQLite before reading latest mode
      while (this.pendingModeUpdates.has(session.id)) {
        await this.pendingModeUpdates.get(session.id)?.catch(() => {})
        if (cancelled()) return
      }

      // Re-verify mode version after async baseline capture so a concurrent mode change is
      // adopted seamlessly before launching the turn instead of aborting or clobbering it.
      const latestSession = this.deps.repo.getSession(session.id)
      if (!latestSession) return
      const currentModeVersion = this.modeVersionBySession.get(session.id) ?? 0
      if (currentModeVersion !== initialModeVersion) {
        effectiveMode = this.clampModeByCeiling(
          session.id,
          clampRemoteTurnMode(latestSession.mode, opts)
        )
      } else {
        effectiveMode = this.clampModeByCeiling(
          session.id,
          clampRemoteTurnMode(effectiveMode, opts)
        )
      }
      if (
        (opts?.isRemoteTriggered ||
          opts?.forceApproval ||
          Boolean(this.deps.getSessionModeCeiling?.(session.id))) &&
        effectiveMode !== latestSession.mode
      ) {
        await this.deps.adapters[session.engine].setMode(session.id, effectiveMode)
        if (cancelled()) return
      }

      // Re-drain & re-verify mode version after any async adapter.setMode so a concurrent
      // setSessionMode that committed during the await cannot be clobbered by stale effectiveMode.
      while (this.pendingModeUpdates.has(session.id)) {
        await this.pendingModeUpdates.get(session.id)?.catch(() => {})
        if (cancelled()) return
      }
      const postModeSession = this.deps.repo.getSession(session.id)
      if (!postModeSession) return
      const postModeVersion = this.modeVersionBySession.get(session.id) ?? 0
      if (postModeVersion !== currentModeVersion) {
        effectiveMode = this.clampModeByCeiling(
          session.id,
          clampRemoteTurnMode(postModeSession.mode, opts)
        )
      }
      turnBuffer.mode = effectiveMode

      const updatedSession = this.deps.repo.updateSession(session.id, {
        mode: effectiveMode,
        model: effectiveModel,
        status: 'running',
        unread: false,
        lastActiveAt: Date.now()
      })
      const parsedModelSpec = parseModelEffortSpec(effectiveModel)
      const persistedMeta = await this.deps.messageStore.readMetaAsync(session.id)
      if (cancelled()) return
      const persistedThoughtLevel = persistedMeta?.thoughtLevel ?? null
      const hasExplicitThoughtLevel = input.thoughtLevel !== undefined
      const effectiveThoughtLevel = hasExplicitThoughtLevel
        ? input.thoughtLevel?.trim() || null
        : parsedModelSpec.effort ?? persistedThoughtLevel
      const hasExplicitServiceTier = input.serviceTier !== undefined
      const effectiveServiceTier = hasExplicitServiceTier
        ? normalizeSessionServiceTier(input.serviceTier)
        : normalizeSessionServiceTier(persistedMeta?.serviceTier)
      const hasExplicitReasoningSummary = input.reasoningSummary !== undefined
      const effectiveReasoningSummary = hasExplicitReasoningSummary
        ? normalizeSessionReasoningSummary(input.reasoningSummary)
        : normalizeSessionReasoningSummary(persistedMeta?.reasoningSummary)
      const promptMetaPatch: {
        thoughtLevel?: string | null
        serviceTier?: string | null
        reasoningSummary?: ReasoningSummaryLevel | null
      } = {}
      if (hasExplicitThoughtLevel || parsedModelSpec.effort !== null) {
        promptMetaPatch.thoughtLevel = effectiveThoughtLevel
      }
      if (hasExplicitServiceTier) {
        promptMetaPatch.serviceTier = effectiveServiceTier
      }
      if (hasExplicitReasoningSummary) {
        promptMetaPatch.reasoningSummary = effectiveReasoningSummary
      }
      await this.deps.messageStore.writeMetaAsync(
        updatedSession,
        Object.keys(promptMetaPatch).length > 0 ? promptMetaPatch : undefined
      )
      if (cancelled()) return

      const adapter = this.deps.adapters[session.engine]
      const callbacks = this.createAdapterCallbacks(effectiveProject, turnBuffer)

      if (opts?.isRemoteTriggered || opts?.forceApproval) {
        while (this.pendingModeUpdates.has(session.id)) {
          await this.pendingModeUpdates.get(session.id)?.catch(() => {})
          if (cancelled()) return
        }
        const preSendSession = this.deps.repo.getSession(session.id)
        if (!preSendSession) return
        const candidateMode =
          (this.modeVersionBySession.get(session.id) ?? 0) !== initialModeVersion
            ? preSendSession.mode
            : effectiveMode
        effectiveMode = clampRemoteTurnMode(candidateMode, opts)
        turnBuffer.mode = effectiveMode
        if (preSendSession.mode !== effectiveMode) {
          await adapter.setMode(session.id, effectiveMode)
          if (cancelled()) return
          this.deps.repo.updateSession(session.id, { mode: effectiveMode })
        }
      }

      // Apply session Always-on Skill uniformly and idempotently across all entry points (remote, switch-engine, host MCP, desktop)
      const pinnedSkill = this.deps.getSessionPinnedSkill(session.id)
      const outboundPromptText = pinnedSkill
        ? applyPinnedSkillToPrompt(resolvedPrompt.promptText, {
            engine: session.engine,
            pinnedSkill,
            permissionMode: effectiveMode
          })
        : resolvedPrompt.promptText

      const previousError = this.recoverableErrorsBySession.get(session.id)
      await adapter.sendPrompt(
        {
          sessionId: session.id,
          cwd: effectiveProject.rootPath,
          text: outboundPromptText,
          mode: effectiveMode,
          model: effectiveModel,
          thoughtLevel: effectiveThoughtLevel,
          serviceTier: effectiveServiceTier,
          reasoningSummary: effectiveReasoningSummary,
          attachments: input.attachments,
          externalSessionId: updatedSession.externalSessionId,
          forceApproval: isTurnApprovalForced(turnBuffer)
        },
        callbacks
      )

      const closingEntry = this.deps.getClosingBaseline(session.id)
      if (
        closingEntry &&
        (!closingEntry.turnToken || closingEntry.turnToken === turnBuffer.baselineToken)
      ) {
        await closingEntry.promise
      }
      if (turnBuffer.aborted || this.deps.isDbClosed() || !this.deps.repo.getSession(session.id)) {
        return
      }
      if (this.recoverableErrorsBySession.get(session.id) === previousError) {
        this.recoverableErrorsBySession.delete(session.id)
      }
      if (resolvedPrompt.injected) {
        this.deps.handoffPack.markHandoffInjected(session.id)
      }
    } catch (err) {
      if (turnBuffer.aborted || this.deps.isDbClosed()) return
      const ownsActiveTurn = this.activeTurns.get(session.id) === turnBuffer
      if (ownsActiveTurn) {
        // Persist any partial streaming output and confirmed billable tokens synchronously
        // BEFORE emitting any error event or awaiting metadata writes so loadSession sees them.
        this.finalizeErrorTurnPartialOutput(project, session.id, turnBuffer)
        this.activeTurns.delete(session.id)
        this.deps.turnWatchdog.endTurn(session.id)
      }
      if (
        onAccepted &&
        !turnBuffer.errorEmitted &&
        ownsActiveTurn
      ) {
        this.deps.emitSessionEvent(session.id, {
          type: 'error',
          fatal: false,
          message: err instanceof Error ? err.message : String(err)
        })
      }
      if (ownsActiveTurn) {
        void this.deps
          .finalizeTurnBaselines(session.id, {
            interrupted: true,
            turnToken: turnBuffer.baselineToken
          })
          .catch(() => {})
        if (!this.deps.isDbClosed() && !this.deps.isDeletingSession(session.id) && this.deps.repo.getSession(session.id)) {
          await this.deps.messageStore
            .writeMetaAsync(
              this.deps.repo.updateSession(session.id, {
                status: 'error',
                lastActiveAt: Date.now()
              })
            )
            .catch(() => {})
        }
      }
      throw err
    } finally {
      turnBuffer.settled = true
      if (turnBuffer.aborted && this.activeTurns.get(session.id) === turnBuffer) {
        this.activeTurns.delete(session.id)
        this.deps.turnWatchdog.endTurn(session.id)
      }
      if (this.activeTurns.get(session.id) !== turnBuffer) {
        this.releaseTurnBufferPayload(turnBuffer)
        void this.deps
          .finalizeTurnBaselines(session.id, {
            interrupted: Boolean(turnBuffer.aborted || turnBuffer.errorEmitted),
            turnToken: turnBuffer.baselineToken
          })
          .catch(() => {})
      }
      if (turnBuffer.pendingAutoCompactReason && !turnBuffer.aborted && !turnBuffer.errorEmitted) {
        this.scheduleAutoCompact(session.id, project.id, turnBuffer.pendingAutoCompactReason)
      }
    }
  }

  // ---------------- Finalization, Abort, Force Stop & Compact ----------------

  private releaseTurnBufferPayload(turn: ActiveTurnBuffer): void {
    turn.text = ''
    turn.thinking = ''
    turn.steps = []
    turn.stepsExplanation = undefined
    turn.focus = undefined
    turn.questions = []
    turn.toolCalls = []
    turn.warnings = []
    turn.speedSample = undefined
  }

  private resolveRecordedModel(
    session: Session,
    turn: ActiveTurnBuffer | undefined,
    eventModel?: string
  ): string | null {
    const reportedModel =
      eventModel?.trim() ||
      turn?.actualModel?.trim() ||
      this.activeModelBySession.get(session.id) ||
      null
    const requestedModel = turn ? turn.requestedModel : session.model
    let recordedModel: string | null = requestedModel
    if (!recordedModel) {
      recordedModel = reportedModel
    } else if (reportedModel) {
      const parsedReq = parseModelEffortSpec(requestedModel)
      const parsedRep = parseModelEffortSpec(reportedModel)
      if (
        parsedReq.baseModel &&
        parsedRep.baseModel &&
        parsedReq.baseModel !== parsedRep.baseModel
      ) {
        recordedModel = reportedModel
      }
    }
    return recordedModel
  }

  private persistBillableUsageIdempotent(params: {
    operationId: string
    session: Session
    projectId: string
    turn?: ActiveTurnBuffer
    turnId: string
    billableUsage: UnifiedUsage
    contextUsage?: UnifiedUsage
    eventModel?: string
    durationMs: number | null
  }): void {
    const { operationId, session, projectId, turn, turnId, billableUsage, contextUsage, eventModel, durationMs } =
      params
    if (!hasBillableUsage(billableUsage)) return
    const recordedModel = this.resolveRecordedModel(session, turn, eventModel)
    const contextUsed = billableUsage.contextUsed ?? contextUsage?.contextUsed ?? null
    const contextWindow = billableUsage.contextWindow ?? contextUsage?.contextWindow ?? null
    this.deps.repo.insertUsageRecord({
      id: operationId,
      sessionId: session.id,
      projectId,
      engine: session.engine,
      model: recordedModel,
      turnId,
      inputTokens: billableUsage.inputTokens,
      outputTokens: billableUsage.outputTokens,
      cachedReadTokens: billableUsage.cachedReadTokens,
      cachedWriteTokens: billableUsage.cachedWriteTokens,
      reasoningTokens: billableUsage.reasoningTokens,
      totalTokens: billableUsage.totalTokens,
      contextUsed,
      contextWindow,
      durationMs
    })
    if (turn) turn.usagePersisted = true
  }

  private recordTurnUsageSnapshot(turn: ActiveTurnBuffer, usage: UnifiedUsage): void {
    // Reject cross-turn stale usage packets when both turn IDs are known and differ
    if (usage.turnId && turn.externalTurnId && usage.turnId !== turn.externalTurnId) {
      return
    }
    if (usage.contextUsed !== undefined || usage.contextWindow !== undefined) {
      turn.latestContextUsage = {
        engine: usage.engine,
        contextOnly: true,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        contextUsed: usage.contextUsed ?? turn.latestContextUsage?.contextUsed,
        contextWindow: usage.contextWindow ?? turn.latestContextUsage?.contextWindow
      }
    }
    if (hasBillableUsage(usage)) {
      turn.latestBillableUsage = usage
      turn.latestUsage = {
        ...usage,
        contextUsed: usage.contextUsed ?? turn.latestContextUsage?.contextUsed,
        contextWindow: usage.contextWindow ?? turn.latestContextUsage?.contextWindow
      }
    } else if (!turn.latestBillableUsage && turn.latestContextUsage) {
      turn.latestUsage = turn.latestContextUsage
    }
  }

  private resolveFinalTurnUsage(
    turn: ActiveTurnBuffer | undefined,
    eventUsage?: UnifiedUsage
  ): { billable?: UnifiedUsage; display?: UnifiedUsage; context?: UnifiedUsage } {
    const context =
      eventUsage && (eventUsage.contextUsed !== undefined || eventUsage.contextWindow !== undefined)
        ? {
            engine: eventUsage.engine,
            contextOnly: true,
            inputTokens: 0,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            contextUsed: eventUsage.contextUsed ?? turn?.latestContextUsage?.contextUsed,
            contextWindow: eventUsage.contextWindow ?? turn?.latestContextUsage?.contextWindow
          }
        : turn?.latestContextUsage
    const billableRaw = hasBillableUsage(eventUsage)
      ? eventUsage
      : hasBillableUsage(turn?.latestBillableUsage)
        ? turn?.latestBillableUsage
        : undefined
    const billable = billableRaw
      ? {
          ...billableRaw,
          contextUsed: billableRaw.contextUsed ?? context?.contextUsed,
          contextWindow: billableRaw.contextWindow ?? context?.contextWindow
        }
      : undefined
    return {
      billable,
      context,
      display: billable ?? context
    }
  }

  private finalizeTurnOnce(
    project: Project | null,
    sessionId: string,
    turn: ActiveTurnBuffer | undefined,
    stopReason: string,
    turnId: string,
    eventUsage?: UnifiedUsage,
    eventModel?: string
  ): boolean {
    if (turn?.finalized) return false
    if (turn) turn.finalized = true

    const session = this.deps.repo.getSession(sessionId)
    const finalizedAt = this.deps.nowFn()
    const durationMs = turn ? finalizedAt - turn.startedAt : null
    const resolved = this.resolveFinalTurnUsage(turn, eventUsage)
    const messageUsage = resolved.billable
    const speedMetrics =
      turn && !isNaN(finalizedAt)
        ? toPersistedMessageSpeedMetrics(
            finalizeTurnSpeedRecord({
              live: turn.speedSample,
              usage: messageUsage,
              turnStartedAt: turn.startedAt,
              completedAt: finalizedAt
            })
          )
        : undefined

    if (turn) {
      const hasPartialOutput = this.hasPartialTurnOutput(turn)
      const stopLower = stopReason.toLowerCase()
      const isCancelled =
        stopLower === 'cancelled' || stopLower === 'canceled' || stopLower === 'interrupted'
      const isErrorInterrupted = stopLower === 'error-interrupted'
      if (session && ((!isCancelled && !isErrorInterrupted) || hasPartialOutput)) {
        let warnings = turn.warnings
        if (isCancelled && !warnings.some((w) => w.includes('已中止') || w.includes('被中止') || w.includes('异常中止'))) {
          warnings = [
            ...warnings,
            turn.aborted
              ? '本回合已被用户中止，已保留已生成的部分内容。'
              : '本回合被底层引擎提前中止，已保留已生成的部分内容。'
          ]
        } else if (
          isErrorInterrupted &&
          !warnings.some((w) => w.includes('异常中断') || w.includes('已保留已生成的部分内容'))
        ) {
          warnings = [...warnings, '本回合执行异常中断，已保留已生成的部分内容。']
        }
        const toolCalls =
          turn.toolCalls.length > 0
            ? turn.toolCalls.map((tc) => {
                if (tc.status !== 'running') return tc
                return {
                  ...tc,
                  status: isErrorInterrupted || isCancelled ? ('error' as const) : ('done' as const)
                }
              })
            : turn.toolCalls
        const persistedTurnId =
          turn.externalTurnId ??
          (turnId && turnId !== turn.assistantMessageId ? turnId : undefined)
        try {
          this.deps.messageStore.appendMessage(sessionId, {
            id: turn.assistantMessageId,
            sessionId,
            role: 'assistant',
            content: turn.text,
            thinking: turn.thinking || undefined,
            steps: turn.steps.length > 0 ? turn.steps : undefined,
            stepsExplanation: turn.steps.length > 0 ? turn.stepsExplanation : undefined,
            questions: turn.questions.length > 0 ? turn.questions : undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            warnings: warnings.length > 0 ? warnings : undefined,
            usage: messageUsage,
            durationMs: durationMs ?? undefined,
            ...(speedMetrics ? { speedMetrics } : {}),
            ...(persistedTurnId ? { turnId: persistedTurnId } : {}),
            createdAt: finalizedAt
          })
        } catch (persistErr) {
          const reason = persistErr instanceof Error ? persistErr.message : String(persistErr)
          if (!this.deps.isDbClosed()) {
            this.deps.emitSessionEvent(sessionId, {
              type: 'error',
              code: 'unknown',
              fatal: false,
              message: `本回合助手回复写入本地历史失败，请检查磁盘空间或历史文件完整性：${reason}`
            })
          }
        }
      }
      if (this.activeTurns.get(sessionId) === turn && (turn.settled || !turn.aborted)) {
        this.activeTurns.delete(sessionId)
      }
      // Drop heavy streaming payload fields immediately once persisted so idle CLI
      // subprocess callbacks cannot retain megabytes of last-turn text/thinking/toolCalls.
      this.releaseTurnBufferPayload(turn)
    }

    if (!this.deps.isDbClosed() && session && resolved.billable && project) {
      try {
        this.persistBillableUsageIdempotent({
          operationId: turn?.operationId ?? (turnId && turnId.trim() ? turnId.trim() : crypto.randomUUID()),
          session,
          projectId: project.id,
          turn,
          turnId,
          billableUsage: resolved.billable,
          contextUsage: resolved.context,
          eventModel,
          durationMs
        })
      } catch (usageErr) {
        if (!this.deps.isDbClosed()) {
          const reason = usageErr instanceof Error ? usageErr.message : String(usageErr)
          this.deps.emitSessionEvent(sessionId, {
            type: 'warning',
            message: `本回合用量账本写入失败（不影响当前对话）：${reason}`
          })
        }
      }
    }
    return true
  }

  async abortTurn(sessionId: string): Promise<void> {
    if (this.deps.isDbClosed()) return
    const existingAbort = this.abortingTurns.get(sessionId)
    if (existingAbort) return existingAbort
    const session = this.deps.repo.getSession(sessionId)
    if (!session) return

    const task = (async () => {
      this.deps.approvalPolicy.clearPendingUserInput(sessionId)
      this.deps.approvalPolicy.clearPendingApprovalsForSession(sessionId)
      this.deps.turnWatchdog.endTurn(sessionId)
      const project = this.deps.repo.getProject(session.projectId) ?? null
      const turn = this.activeTurns.get(sessionId)
      if (turn) {
        turn.aborted = true
      }
      const turnToken = turn?.baselineToken
      if (turnToken) {
        this.deps.turnBaselines.markInterrupted(sessionId, turnToken)
      }
      // Finalize partial output, detach `activeTurns`, transition session to `idle`, and emit
      // `turn.completed(cancelled)` immediately BEFORE awaiting slow adapter RPCs or VCS scans
      // so desktop/remote UIs exit running state right away while process & diff cleanup finish.
      if (turn) {
        const finalUsage = this.resolveFinalTurnUsage(turn)
        const didFinalize = this.finalizeTurnOnce(
          project,
          sessionId,
          turn,
          'cancelled',
          turn.assistantMessageId,
          finalUsage.billable
        )
        // Allow an authoritative post-cancel usage reply from the same prompt owner within 5s
        // without blocking UI cancel release or stalling fake timers.
        if (!turn.usagePersisted) {
          turn.lateUsageDeadline = Date.now() + 5_000
        }
        // Detach the aborted turn by reference equality even if the hung CLI prompt has not yet
        // settled, so the session never gets permanently locked in `activeTurns`.
        if (this.activeTurns.get(sessionId) === turn) {
          this.activeTurns.delete(sessionId)
        }
        const stillOwnsSession =
          !this.activeTurns.has(sessionId) || this.activeTurns.get(sessionId) === turn
        if (
          !this.deps.isDbClosed() &&
          this.deps.repo.getSession(sessionId) &&
          !this.recoverableErrorsBySession.has(sessionId) &&
          stillOwnsSession
        ) {
          this.deps.repo.updateSession(sessionId, { status: 'idle', lastActiveAt: Date.now() })
        }
        if (didFinalize && stillOwnsSession && !this.deps.isDbClosed()) {
          this.abortedTurnCompleted.add(sessionId)
          this.deps.emitSessionEvent(sessionId, {
            type: 'turn.completed',
            turnId: turn.assistantMessageId,
            stopReason: 'cancelled',
            usage: finalUsage.display
          })
        }
      }
      const preAbortDiscover = turnToken
        ? Promise.resolve(
            this.deps.turnBaselines.discover(sessionId, {
              allowUnverifiedFallback: true,
              turnToken
            })
          ).catch(() => {})
        : Promise.resolve()
      let abortTimedOut = false
      try {
        let abortTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            this.deps.adapters[session.engine].abortTurn(sessionId),
            new Promise<void>((resolve) => {
              abortTimer = setTimeout(() => {
                abortTimedOut = true
                resolve()
              }, 8_000)
              abortTimer.unref?.()
            })
          ])
        } finally {
          if (abortTimer) clearTimeout(abortTimer)
        }
      } finally {
        const noNewerActiveTurn =
          !this.activeTurns.has(sessionId) || this.activeTurns.get(sessionId) === turn
        if (abortTimedOut && noNewerActiveTurn) {
          await this.deps.adapters[session.engine].closeSession(sessionId).catch(() => {})
          if (!this.deps.isDbClosed()) {
            this.deps.emitSessionEvent(sessionId, {
              type: 'warning',
              message: '底层进程在 8 秒内未响应中止指令，已自动终止旧进程并释放会话运行锁。'
            })
          }
        }
        await preAbortDiscover
        if (turnToken) {
          await this.deps
            .finalizeTurnBaselines(sessionId, {
              interrupted: true,
              turnToken
            })
            .catch(() => {})
        }
        if (
          !this.deps.isDbClosed() &&
          this.deps.repo.getSession(sessionId) &&
          !this.recoverableErrorsBySession.has(sessionId) &&
          (!this.activeTurns.has(sessionId) || this.activeTurns.get(sessionId) === turn)
        ) {
          this.deps.repo.updateSession(sessionId, { status: 'idle', lastActiveAt: Date.now() })
        }
      }
    })()

    this.abortingTurns.set(sessionId, task)
    try {
      await task
    } finally {
      if (this.abortingTurns.get(sessionId) === task) {
        this.abortingTurns.delete(sessionId)
      }
      this.abortedTurnCompleted.delete(sessionId)
    }
  }

  /**
   * Hard-kill fallback distinct from soft `abortTurn`:
   * terminates the underlying CLI process tree (`closeSession`), clears in-memory run locks,
   * pending approvals & compacting locks, and emits `force-stopped` completion so desktop & remote
   * clients release UI locks and pause follow-up queues immediately.
   */
  async forceStopSession(sessionId: string): Promise<void> {
    if (this.deps.isDbClosed()) return
    const existingStop = this.forceStoppingSessions.get(sessionId)
    if (existingStop) return existingStop
    const session = this.deps.repo.getSession(sessionId)
    if (!session) return
    const project = this.deps.repo.getProject(session.projectId) ?? null

    const task = (async () => {
      const inFlightAbort = this.abortingTurns.get(sessionId)
      const abortAlreadyCompleted = Boolean(inFlightAbort) && this.abortedTurnCompleted.has(sessionId)
      this.deps.approvalPolicy.clearPendingUserInput(sessionId)
      this.deps.turnWatchdog.endTurn(sessionId)
      this.recoverableErrorsBySession.delete(sessionId)

      // Resolve and clear any lingering approval prompts immediately
      this.deps.approvalPolicy.clearPendingApprovalsForSession(sessionId)

      const turn = this.activeTurns.get(sessionId)
      if (turn) {
        turn.aborted = true
        turn.settled = true
      }
      const turnToken = turn?.baselineToken
      const compactingTask = this.compactingSessions.get(sessionId)
      if (turnToken) {
        this.deps.turnBaselines.markInterrupted(sessionId, turnToken)
      }

      const preStopDiscover = turnToken
        ? Promise.resolve(
            this.deps.turnBaselines.discover(sessionId, {
              allowUnverifiedFallback: true,
              turnToken
            })
          ).catch(() => {})
        : Promise.resolve()

      try {
        await this.deps.adapters[session.engine].closeSession(sessionId)
        // Wait for any overlapping soft-abort tail cleanup to drain so baseline finalization
        // and idle status writes never race across abortTurn and forceStopSession.
        if (inFlightAbort) {
          await inFlightAbort.catch(() => {})
        }
      } catch {
        // Force Stop continues cleaning up host locks even if the child process already exited
      } finally {
        await preStopDiscover
        if (turnToken) {
          await this.deps
            .finalizeTurnBaselines(sessionId, {
              interrupted: true,
              turnToken
            })
            .catch(() => {})
        }
        if (turn) {
          const finalUsage = this.resolveFinalTurnUsage(turn)
          this.finalizeTurnOnce(
            project,
            sessionId,
            turn,
            'force-stopped',
            turn.assistantMessageId,
            finalUsage.billable
          )
          if (this.activeTurns.get(sessionId) === turn) {
            this.activeTurns.delete(sessionId)
          }
        }
        if (compactingTask && this.compactingSessions.get(sessionId) === compactingTask) {
          const compactToken = this.compactingTokens.get(sessionId)
          if (compactToken) {
            this.cancelledCompactTokens.add(compactToken)
            this.compactingTokens.delete(sessionId)
          }
          this.compactingSessions.delete(sessionId)
        }
        if (!this.deps.isDbClosed()) {
          const noNewerActiveTurn =
            !this.activeTurns.has(sessionId) ||
            (turn !== undefined && this.activeTurns.get(sessionId) === turn)
          if (noNewerActiveTurn) {
            const finalDisplayUsage = turn ? this.resolveFinalTurnUsage(turn).display : undefined
            this.deps.emitSessionEvent(sessionId, {
              type: 'warning',
              message:
                '已强杀会话底层进程树（Force Stop），运行锁已释放且追问队列已暂停；可继续发送新消息或 Resume 重建进程。'
            })
            if (!abortAlreadyCompleted || turn !== undefined) {
              this.deps.emitSessionEvent(sessionId, {
                type: 'turn.completed',
                turnId: turn?.assistantMessageId ?? crypto.randomUUID(),
                stopReason: 'force-stopped',
                usage: finalDisplayUsage
              })
            }
            if (this.deps.repo.getSession(sessionId)) {
              this.deps.repo.updateSession(sessionId, {
                status: 'idle',
                lastActiveAt: this.deps.nowFn()
              })
            }
          }
        }
      }
    })()

    this.forceStoppingSessions.set(sessionId, task)
    try {
      await task
    } finally {
      if (this.forceStoppingSessions.get(sessionId) === task) {
        this.forceStoppingSessions.delete(sessionId)
      }
    }
  }

  async triggerCompact(sessionId: string, reason = '手动触发上下文压缩'): Promise<void> {
    this.deps.assertNotClosing()
    this.deps.assertSessionAvailable(sessionId)
    if (this.deps.isSwitchingEngine(sessionId)) {
      throw new Error('当前会话正在切换引擎，请等待完成后再执行压缩。')
    }
    if (this.forceStoppingSessions.has(sessionId)) {
      throw new Error('当前会话正在强杀进程，请等待完成后再执行压缩。')
    }
    if (this.abortingTurns.has(sessionId)) {
      throw new Error('当前会话正在中止当前回合，请等待完成后再执行压缩。')
    }
    if (this.resumingSessions.has(sessionId)) {
      throw new Error('当前会话正在恢复，请等待恢复后再执行压缩。')
    }
    if (this.activeTurns.has(sessionId)) {
      throw new Error('当前会话有进行中的回合，请等待回合结束后再执行压缩。')
    }
    const existingCompact = this.compactingSessions.get(sessionId)
    if (existingCompact) return existingCompact
    const safeReason = normalizeCompactReason(reason)
    const compactToken = Symbol('compact')
    this.compactingTokens.set(sessionId, compactToken)
    const task = this.runCompact(sessionId, safeReason, compactToken)
    this.compactingSessions.set(sessionId, task)
    try {
      await task
    } finally {
      if (this.compactingSessions.get(sessionId) === task) {
        this.compactingSessions.delete(sessionId)
      }
      if (this.compactingTokens.get(sessionId) === compactToken) {
        this.compactingTokens.delete(sessionId)
      }
      this.cancelledCompactTokens.delete(compactToken)
    }
  }

  private async runCompact(sessionId: string, reason: string, compactToken?: symbol): Promise<void> {
    if (
      this.deps.isDbClosed() ||
      this.deps.isDisposing() ||
      this.deps.isDeletingSession(sessionId)
    ) {
      return
    }
    const session = this.deps.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    if (this.deps.isDeletingProject(session.projectId)) return
    const project = this.deps.repo.getProject(session.projectId)
    if (!project) throw new Error(`Project not found: ${session.projectId}`)

    const effectiveProject = await this.resolveEffectiveProject(session, project)
    const messages = await this.deps.messageStore.readMessagesAsync(sessionId)
    const changedFiles = (
      await this.deps.diff.listSessionDiffsAsync(sessionId, effectiveProject.rootPath)
    ).map((b) => b.relPath)
    const checkpoint = this.deps.autoCompact.writeCheckpoint({
      session,
      messages,
      triggerReason: normalizeCompactReason(reason),
      changedFiles
    })

    // Persist Checkpoint card into conversation history
    await this.deps.messageStore.appendMessageAsync(sessionId, {
      id: crypto.randomUUID(),
      sessionId,
      role: 'checkpoint',
      content: checkpoint.summaryMarkdown,
      checkpoint,
      createdAt: checkpoint.createdAt
    })

    this.deps.emitSessionEvent(sessionId, {
      type: 'checkpoint.created',
      checkpointId: checkpoint.checkpointId,
      filePath: checkpoint.filePath,
      summaryMarkdown: checkpoint.summaryMarkdown,
      triggerReason: checkpoint.triggerReason,
      createdAt: checkpoint.createdAt
    })

    const callbacks = this.createAdapterCallbacks(effectiveProject)
    const compactStartedAt = Date.now()
    this.compactUsageBySession.delete(sessionId)
    try {
      if (
        this.deps.isDeletingSession(sessionId) ||
        this.deps.isDeletingProject(session.projectId)
      ) {
        return
      }
      const compactRes = await this.deps.adapters[session.engine].compactSession(
        sessionId,
        checkpoint.summaryMarkdown,
        callbacks
      )
      const isForceCancelled =
        (compactToken !== undefined && this.cancelledCompactTokens.has(compactToken)) ||
        this.forceStoppingSessions.has(sessionId)
      if (
        isForceCancelled ||
        this.deps.isDeletingSession(sessionId) ||
        this.deps.isDeletingProject(session.projectId) ||
        this.deps.isDbClosed()
      ) {
        if (!isForceCancelled) {
          await this.deps.adapters[session.engine].closeSession(sessionId)
        }
        return
      }
      const compactUsage = this.compactUsageBySession.get(sessionId)
      this.compactUsageBySession.delete(sessionId)
      const latestSession = this.deps.repo.getSession(sessionId)
      if (latestSession && hasBillableUsage(compactUsage)) {
        this.persistBillableUsageIdempotent({
          operationId: `compact:${checkpoint.checkpointId}`,
          session: latestSession,
          projectId: project.id,
          turnId: `compact:${checkpoint.checkpointId}`,
          billableUsage: compactUsage,
          durationMs: Math.max(0, Date.now() - compactStartedAt)
        })
      }
      if (compactRes.newExternalSessionId && this.deps.repo.getSession(sessionId)) {
        this.deps.repo.updateSession(sessionId, {
          externalSessionId: compactRes.newExternalSessionId
        })
      }
    } catch (err) {
      this.compactUsageBySession.delete(sessionId)
      const isForceCancelled =
        (compactToken !== undefined && this.cancelledCompactTokens.has(compactToken)) ||
        this.forceStoppingSessions.has(sessionId)
      if (
        isForceCancelled ||
        this.deps.isDeletingSession(sessionId) ||
        this.deps.isDeletingProject(session.projectId) ||
        this.deps.isDbClosed()
      ) {
        return
      }
      this.deps.emitSessionEvent(sessionId, {
        type: 'warning',
        message: `底层压缩调用失败（Checkpoint 已安全落盘）：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    }
  }

  // ---------------- Adapter Callback & Event Stream Handling ----------------

  createAdapterCallbacks(project: Project, owner?: ActiveTurnBuffer): AgentAdapterCallbacks {
    return {
      onExternalSessionId: (sid, extId) => {
        if (
          !this.deps.isDbClosed() &&
          !owner?.aborted &&
          !this.deps.isDeletingSession(sid) &&
          this.deps.repo.getSession(sid)
        ) {
          this.deps.repo.updateSession(sid, { externalSessionId: extId })
        }
      },
      onTurnDiffPaths: (sid, paths) => {
        if (owner && this.activeTurns.has(sid) && this.activeTurns.get(sid) !== owner) {
          return
        }
        if (this.deps.isDbClosed() || paths.length === 0) return
        const turn = owner ?? this.activeTurns.get(sid)
        this.deps.turnBaselines.recordToolActivity(
          sid,
          { kind: 'paths', paths },
          turn?.baselineToken
        )
      },
      onEvent: (sid, event) => {
        if (owner && this.activeTurns.has(sid) && this.activeTurns.get(sid) !== owner) {
          return
        }
        if (owner?.aborted) {
          // Stop streaming content/tools immediately, but allow authoritative post-cancel usage
          // from this same owner to settle idempotently by stable `operationId` within the grace window.
          if (event.type === 'usage.updated' || event.type === 'turn.completed') {
            const incomingUsage = event.type === 'usage.updated' ? event.usage : event.usage
            const incomingModel = event.type === 'turn.completed' ? event.model : undefined
            if (incomingModel?.trim()) owner.actualModel = incomingModel.trim()
            if (incomingUsage) {
              this.recordTurnUsageSnapshot(owner, incomingUsage)
              if (
                owner.finalized &&
                !owner.usagePersisted &&
                owner.lateUsageDeadline !== undefined &&
                Date.now() <= owner.lateUsageDeadline &&
                hasBillableUsage(incomingUsage) &&
                !this.deps.isDbClosed()
              ) {
                const latestSession = this.deps.repo.getSession(sid)
                if (latestSession) {
                  this.persistBillableUsageIdempotent({
                    operationId: owner.operationId,
                    session: latestSession,
                    projectId: project.id,
                    turn: owner,
                    turnId: owner.externalTurnId ?? owner.assistantMessageId,
                    billableUsage: incomingUsage,
                    contextUsage: owner.latestContextUsage,
                    eventModel: incomingModel,
                    durationMs: Math.max(0, Date.now() - owner.startedAt)
                  })
                }
              }
            }
          }
          return
        }
        if (owner && event.type === 'error') owner.errorEmitted = true
        if (!this.deps.isDbClosed()) this.handleAdapterEvent(project, sid, event)
      }
    }
  }

  handleAdapterEvent(project: Project, sessionId: string, event: UnifiedEvent): void {
    const turn = this.activeTurns.get(sessionId)

    let currentSession = this.deps.repo.getSession(sessionId)
    if (
      this.deps.isDeletingSession(sessionId) ||
      this.deps.isDeletingProject(project.id) ||
      !currentSession
    ) {
      return
    }
    if (
      (!turn || turn.aborted) &&
      (event.type === 'turn.started' ||
        event.type === 'turn.completed' ||
        event.type === 'text.delta' ||
        event.type === 'thinking.delta' ||
        event.type === 'steps.updated' ||
        event.type === 'focus.updated' ||
        event.type === 'questions.updated' ||
        event.type === 'tool.call')
    ) {
      return
    }
    this.deps.turnWatchdog.recordEvent(sessionId, event)
    switch (event.type) {
      case 'turn.started': {
        this.recoverableErrorsBySession.delete(sessionId)
        if (turn && typeof event.turnId === 'string' && event.turnId.trim()) {
          const cleanTurnId = event.turnId.trim()
          turn.externalTurnId = cleanTurnId
          turn.speedSample = turn.speedSample
            ? { ...turn.speedSample, turnId: cleanTurnId }
            : createLiveTokenSpeedSample(turn.startedAt, cleanTurnId)
        }
        break
      }
      case 'session.meta': {
        const cleanActiveModel = event.activeModel?.trim()
        if (cleanActiveModel) {
          this.activeModelBySession.set(sessionId, cleanActiveModel)
          if (turn) turn.actualModel = cleanActiveModel
        }
        if (event.commands && event.commands.length > 0) {
          this.deps.composerCatalog.seedLiveEngineCommands(currentSession.engine, event.commands)
        }
        if (event.models && event.models.length > 0) {
          this.deps.onSessionMetaModels(sessionId, currentSession, event.models)
        }
        if (event.rateLimit) {
          this.deps.onSessionMetaRateLimit(sessionId, currentSession, event.rateLimit)
        }
        if (event.title) {
          if (isDefaultSessionTitle(currentSession.title)) {
            const titled = this.deps.repo.updateSession(sessionId, { title: event.title })
            currentSession = titled
            this.deps.messageStore.writeMeta(titled)
          } else {
            if (event.models || event.rateLimit || cleanActiveModel) {
              this.deps.emitSessionEvent(sessionId, {
                type: 'session.meta',
                models: event.models,
                ...(cleanActiveModel ? { activeModel: cleanActiveModel } : {}),
                rateLimit: event.rateLimit
              })
            }
            return
          }
        }
        break
      }
      case 'text.delta': {
        if (turn) {
          turn.text += event.text
          turn.speedSample = appendStreamTokenDelta(
            turn.speedSample,
            event.text,
            this.deps.nowFn(),
            turn.startedAt
          )
        }
        break
      }
      case 'thinking.delta': {
        if (turn) {
          turn.thinking += event.text
          turn.speedSample = appendStreamTokenDelta(
            turn.speedSample,
            event.text,
            this.deps.nowFn(),
            turn.startedAt
          )
        }
        break
      }
      case 'steps.updated': {
        if (turn) {
          turn.steps = event.steps.slice(0, 50).map((s) => ({
            title: s.title.slice(0, 240),
            status: s.status
          }))
          turn.stepsExplanation = event.explanation ? event.explanation.slice(0, 240) : undefined
        }
        break
      }
      case 'focus.updated': {
        if (turn) {
          turn.focus = event.focus.slice(0, 160)
        }
        break
      }
      case 'questions.updated': {
        if (turn) {
          turn.questions = event.questions.slice(0, 12).map((q) => ({
            ...(q.id ? { id: q.id.slice(0, 80) } : {}),
            ...(q.header ? { header: q.header.slice(0, 120) } : {}),
            question: q.question.slice(0, 500),
            options: q.options.slice(0, 16).map((opt) => opt.slice(0, 500)),
            ...(q.isMultiSelect ? { isMultiSelect: true } : {}),
            ...(q.isSecret ? { isSecret: true } : {})
          }))
        }
        this.deps.approvalPolicy.handleQuestionsUpdatedPendingState(sessionId, event)
        break
      }
      case 'tool.call': {
        const mutation =
          event.mutation ??
          classifyFallbackToolCallEvent({ name: event.name, argsPreview: event.argsPreview })
        this.deps.turnBaselines.recordToolActivity(sessionId, mutation, turn?.baselineToken)
        const { mutation: _dropMutation, ...publicEvent } = event
        const boundedAutoReview = sanitizeCoreAutoReview(publicEvent.autoReview)
        const boundedEvent = {
          ...publicEvent,
          mayMutateFiles: mutation.kind !== 'none',
          argsPreview: fitToolPreview(publicEvent.argsPreview, TOOL_ARGS_CORE_MAX_CHARS),
          outputPreview:
            publicEvent.outputPreview === undefined
              ? undefined
              : fitToolPreview(publicEvent.outputPreview, TOOL_OUTPUT_CORE_MAX_CHARS),
          ...(boundedAutoReview ? { autoReview: boundedAutoReview } : {})
        }
        if (turn) {
          const { type: _dropType, mayMutateFiles: _dropMayMutate, ...item } = boundedEvent
          const idx = turn.toolCalls.findIndex((t) => t.callId === item.callId)
          if (idx >= 0) {
            const prev = turn.toolCalls[idx]!
            turn.toolCalls[idx] = {
              ...item,
              ...(item.autoReview ?? prev.autoReview
                ? { autoReview: item.autoReview ?? prev.autoReview }
                : {})
            }
          } else {
            turn.toolCalls.push(item)
          }
          turn.speedSample = recordToolCallSpeedEvent(
            turn.speedSample,
            item.callId,
            item.status,
            this.deps.nowFn(),
            turn.startedAt
          )
        }
        this.deps.emitSessionEvent(sessionId, boundedEvent)
        return
      }
      case 'warning': {
        if (turn) {
          if (turn.warnings.length === MAX_TURN_WARNINGS) turn.warnings.shift()
          turn.warnings.push(event.message)
        }
        break
      }
      case 'approval.request': {
        const handledInternally = this.deps.approvalPolicy.handleApprovalRequest(
          project,
          sessionId,
          event,
          (warningMessage) => {
            this.handleAdapterEvent(project, sessionId, {
              type: 'warning',
              message: warningMessage
            })
          }
        )
        if (handledInternally) return
        if (turn) {
          turn.speedSample = recordApprovalSpeedEvent(
            turn.speedSample,
            event.requestId,
            'pending',
            this.deps.nowFn(),
            turn.startedAt
          )
        }
        break
      }
      case 'approval.resolved': {
        this.deps.approvalPolicy.handleApprovalResolvedEvent(sessionId, event)
        if (turn) {
          turn.speedSample = recordApprovalSpeedEvent(
            turn.speedSample,
            event.requestId,
            'resolved',
            this.deps.nowFn(),
            turn.startedAt
          )
        }
        break
      }
      case 'usage.updated': {
        if (event.usage.scope === 'compact' && this.compactingSessions.has(sessionId)) {
          if (hasBillableUsage(event.usage)) {
            this.compactUsageBySession.set(sessionId, event.usage)
          }
        } else if (turn) {
          this.recordTurnUsageSnapshot(turn, event.usage)
          turn.speedSample = applyReportedUsageToLiveSpeed(
            turn.speedSample,
            event.usage,
            turn.startedAt,
            turn.externalTurnId
          )
        }
        break
      }
      case 'turn.completed': {
        this.deps.approvalPolicy.clearPendingUserInput(sessionId)
        this.deps.approvalPolicy.clearPendingApprovalsForSession(sessionId)
        this.deps.turnWatchdog.endTurn(sessionId)
        const stopLower = event.stopReason.toLowerCase()
        const isFailedOrCancelled =
          stopLower === 'failed' ||
          stopLower === 'error' ||
          stopLower === 'cancelled' ||
          stopLower === 'canceled' ||
          stopLower === 'interrupted'
        void this.deps
          .finalizeTurnBaselines(sessionId, {
            interrupted: isFailedOrCancelled,
            turnToken: turn?.baselineToken
          })
          .catch(() => {})
        const session = this.deps.repo.getSession(sessionId)
        const resolvedUsage = this.resolveFinalTurnUsage(turn, event.usage)
        const hasPendingQuestions =
          !isFailedOrCancelled && Boolean(turn && turn.questions.length > 0)
        this.finalizeTurnOnce(
          project,
          sessionId,
          turn,
          event.stopReason,
          event.turnId,
          event.usage,
          event.model
        )

        if (session) {
          if (session.handoffPath) {
            this.deps.handoffPack.markHandoffInjected(session.id)
          }

          const updated = this.deps.repo.updateSession(session.id, {
            status: isFailedOrCancelled
              ? 'error'
              : hasPendingQuestions
                ? 'waiting-input'
                : 'completed-unread',
            unread: !isFailedOrCancelled,
            lastActiveAt: Date.now()
          })
          const wokeFromSnooze = this.deps.clearSessionSnoozeIfActive(session.id, false)
          this.deps.messageStore.writeMeta(
            updated,
            wokeFromSnooze ? { snoozedUntil: null } : undefined
          )

          // Emit turn.completed first, then evaluate dual-threshold Auto-Compact only on normal completion
          this.deps.emitSessionEvent(sessionId, event)
          if (wokeFromSnooze) {
            this.deps.emitSessionEvent(sessionId, { type: 'session.meta', snoozedUntil: null })
          }

          const compactEvalUsage = resolvedUsage.context ?? resolvedUsage.display
          if (!isFailedOrCancelled && compactEvalUsage && compactEvalUsage.contextUsed !== undefined) {
            const evalRes = evaluateAutoCompact(
              this.deps.settings.get().autoCompact,
              updated,
              compactEvalUsage
            )
            if (evalRes.shouldCompact && evalRes.reason) {
              if (turn && !turn.settled) {
                turn.pendingAutoCompactReason = evalRes.reason
              } else {
                this.scheduleAutoCompact(sessionId, project.id, evalRes.reason)
              }
            }
          }
          return
        }
        break
      }
      case 'error': {
        const isRateOrQuotaInterrupt =
          event.code === 'rate-limit' ||
          event.code === 'rate-limit-5h' ||
          event.code === 'spend-limit' ||
          event.code === 'context-window'
        if (
          event.fatal ||
          event.recoverable ||
          event.code === 'process-exited' ||
          event.code === 'heartbeat-timeout'
        ) {
          this.finalizeErrorTurnPartialOutput(project, sessionId, turn)
          this.activeTurns.delete(sessionId)
          this.deps.approvalPolicy.clearPendingStateSilent(sessionId)
          this.deps.turnWatchdog.endTurn(sessionId)
          void this.deps
            .finalizeTurnBaselines(sessionId, {
              interrupted: true,
              turnToken: turn?.baselineToken
            })
            .catch(() => {})
          this.recoverableErrorsBySession.set(sessionId, {
            message: event.message,
            code: event.code ?? 'unknown',
            recoverable: event.recoverable ?? true,
            occurredAt: Date.now()
          })
        } else if (isRateOrQuotaInterrupt || turn) {
          this.deps.turnBaselines.markInterrupted(sessionId, turn?.baselineToken)
          void Promise.resolve(
            this.deps.turnBaselines.discover(sessionId, {
              allowUnverifiedFallback: true,
              turnToken: turn?.baselineToken
            })
          ).catch(() => {})
        }
        if (this.deps.repo.getSession(sessionId)) {
          this.deps.clearSessionSnoozeIfActive(sessionId, true)
          this.writeRecoveryMeta(
            this.deps.repo.updateSession(sessionId, {
              status: 'error',
              lastActiveAt: Date.now(),
              ...(event.code === 'session-not-found' ? { externalSessionId: null } : {})
            })
          )
        }
        break
      }
      default:
        break
    }

    this.deps.emitSessionEvent(sessionId, event)
  }
}
