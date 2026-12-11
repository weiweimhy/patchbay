import { TurnBaselineTracker } from '../diff/TurnBaselineTracker'
import { classifyFallbackToolCallEvent } from '../diff/toolMutationClassifier'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  fitToolPreview,
  MAX_TURN_WARNINGS,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../utils/OutputRingBuffer'
import { deriveSessionTitleFromPrompt, isDefaultSessionTitle } from '../utils/sessionTitle'
import { deriveSessionTagFromPrompt, SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type {
  ApprovalDiffPreview,
  EngineId,
  EventEnvelope,
  EventReplayResult,
  ModelOption,
  RateLimitInfo,
  ReasoningSummaryLevel,
  TerminalEvent,
  ToolAutoReviewInfo,
  UnifiedEvent,
  UnifiedMode,
  UnifiedUsage
} from '@shared/events'
import { parseModelEffortSpec } from '@shared/modelSpec'
import { applyPinnedSkillToPrompt } from '@shared/pinnedSkill'
import type { WorkspaceSnapshot } from '@shared/transport'
import { normalizeModelId, resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type { PairedDeviceInfo, PairingTicketView, RemoteAuditEntry, RemoteDeviceSecurityEvent, RemoteGatewayStatus, TunnelProbeResult } from '@shared/gateway'
import { TunnelProbeService } from '../gateway/TunnelProbeService'
import { DevicePairingService } from '../gateway/DevicePairingService'
import { RemotePolicyGuard } from '../gateway/RemotePolicyGuard'
import { LocalGatewayServer } from '../gateway/LocalGatewayServer'
import { PatchbayHostMcpServer } from '../mcp/PatchbayHostMcpServer'
import type {
  AddApprovalRuleInput,
  ApprovalAuditEntry,
  ApprovalRule,
  BackupArchiveInfo,
  BackupExportResult,
  BackupStatus,
  CacheStats,
  ChatMessage,
  ChatMessageFeedback,
  CliHistoryImportInput,
  CliHistoryImportResult,
  CliHistoryScanInput,
  CliHistoryScanResult,
  ComposerCatalogResult,
  CreateGlobalPluginInput,
  DiffBaselineSource,
  DiffMutationResult,
  DoctorDiagnosticsReport,
  EngineQuotaQueryOptions,
  EngineQuotaSnapshot,
  EngineSwitchPreview,
  EnvironmentProbeResult,
  ExternalIdeConfig,
  ExternalIdePresetInfo,
  ExternalFileContentResult,
  FileContentResult,
  FileDiffSummary,
  FileDiffView,
  FileSearchMatch,
  FileTreeEntry,
  ForkSessionInput,
  ForkSessionResult,
  GlobalPlugin,
  GlobalPluginState,
  HandoffFileContent,
  HandoffFileMeta,
  InterruptedSessionRecoveryItem,
  MarkdownExportOptions,
  MarkdownExportResult,
  OpenInExternalIdeInput,
  OpenInExternalIdeResult,
  PatchbaySettings,
  PendingApproval,
  PinnedSkillBinding,
  Project,
  ProjectGroup,
  RemoveApprovalRuleInput,
  RestoreBackupResult,
  RestoreBackupSource,
  Session,
  SessionBatchAction,
  SessionGroup,
  SessionLineage,
  SessionMessageSearchQuery,
  SessionMessageSearchResult,
  SessionRecoverableError,
  SessionRuntimeInfo,
  SessionRuntimeState,
  SessionSubagentsSnapshot,
  SessionUsageSummary,
  StagedAttachment,
  SteerTurnInput,
  SteerTurnResult,
  SubagentWorkItem,
  SwitchSessionEngineInput,
  SwitchSessionEngineResult,
  TerminalTabInfo,
  TtlCleanupResult,
  UpdateGlobalPluginPatch,
  UsageAnalyticsQuery,
  UsageExportFormat,
  UsageExportResult,
  UsageRecord,
  UsageReportResult,
  VcsBlameLine,
  VcsCommit,
  VcsDiscardResult,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind
} from '@shared/types'
import { EventRingBuffer } from '../adapters/EventRingBuffer'
import { AgyAcpAdapter } from '../adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '../adapters/codex/CodexAppServerAdapter'
import type { AgentAdapterCallbacks, IAgentAdapter } from '../adapters/types'
import { UsageAnalyticsService } from '../analytics/UsageAnalyticsService'
import {
  ApprovalAuditLogger,
  evaluateApproval,
  isDangerousRulePattern,
  normalizeRulePattern
} from '../approval/ApprovalRuleEngine'
import { AutoCompactService, evaluateAutoCompact } from '../compact/AutoCompactService'
import { DataBackupService } from '../backup/DataBackupService'
import {
  DEFAULT_WATCHDOG_SETTINGS,
  SettingsStore,
  upsertRecentProjectEntry
} from '../config/SettingsStore'
import { PatchbayDatabase, runQuickCheckOnDatabase } from '../db/Database'
import { PatchbayRepository } from '../db/repositories'
import { BaselineManager } from '../diff/BaselineManager'
import { DiffService } from '../diff/DiffService'
import { formatSessionMarkdown } from '../export/MarkdownExportService'
import { FileTreeService, resolveSafeProjectPath } from '../files/FileTreeService'
import { DEFAULT_CONTINUATION_PROMPT, HandoffPackService } from '../handoff/HandoffPackService'
import { HandoffStore } from '../handoff/HandoffStore'
import { ExternalIdeService, type ExternalIdeServiceDeps } from '../ide/ExternalIdeService'
import {
  CliHistoryImportService,
  type CliHistoryImportServiceOptions
} from '../import/CliHistoryImportService'
import { createPatchbayPaths, type PatchbayPaths } from '../paths'
import { PluginService } from '../plugins/PluginService'
import { TerminalManager } from '../terminal/TerminalManager'
import { TtlCleanupService } from '../ttl/TtlCleanupService'
import { VcsService } from '../vcs/VcsService'
import { ProbeService } from './ProbeService'
import { ModelDiscoveryService } from './ModelDiscoveryService'
import { AgyQuotaService, cloneRateLimitInfo } from './AgyQuotaService'
import { CodexQuotaService } from './CodexQuotaService'
import { ComposerCatalogService } from './ComposerCatalogService'
import { normalizePinnedSkillBinding, SessionMessageStore } from './SessionMessageStore'
import { SessionSearchService } from './SessionSearchService'
import { TurnWatchdog } from './TurnWatchdog'
import { SubagentInspectorService } from './SubagentInspectorService'

export interface PatchbayCoreOptions {
  gatewayStaticDir?: string | null
  gatewayAuthTimeoutMs?: number
  appVersion?: string
  now?: () => number
  dataRoot?: string
  inMemoryDb?: boolean
  adapters?: Partial<Record<EngineId, IAgentAdapter>>
  terminals?: TerminalManager
  probeService?: ProbeService
  modelDiscoveryService?: ModelDiscoveryService
  agyQuotaService?: AgyQuotaService
  codexQuotaService?: CodexQuotaService
  tunnelProbeService?: TunnelProbeService
  externalIdeService?: ExternalIdeService
  externalIdeDeps?: ExternalIdeServiceDeps
  cliHistoryImportOptions?: CliHistoryImportServiceOptions
  subagentInspectorService?: SubagentInspectorService
}

const COLD_START_INTERRUPTED_WINDOW_MS = 24 * 60 * 60 * 1000

const MODE_PRIVILEGE_RANK: Record<UnifiedMode, number> = {
  'read-only': 0,
  'approve-edits': 1,
  auto: 2,
  turbo: 3
}

interface ActiveTurnBuffer {
  baselineToken: string
  aborted: boolean
  finalized?: boolean
  settled?: boolean
  errorEmitted?: boolean
  isRemoteTriggered?: boolean
  forceApproval?: boolean
  mode: UnifiedMode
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
  latestUsage?: UnifiedUsage
}

function normalizeSessionServiceTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed.slice(0, 64) : null
}

function normalizeSessionReasoningSummary(raw: unknown): ReasoningSummaryLevel | null {
  if (raw === 'auto' || raw === 'concise' || raw === 'detailed' || raw === 'none') {
    return raw
  }
  return null
}

function mergeModelOptionsWithThoughtLevels(
  existing: readonly ModelOption[] | undefined,
  incoming: readonly ModelOption[]
): ModelOption[] {
  if (!existing || existing.length === 0) {
    return incoming.map((m) => ({
      ...m,
      ...(m.thoughtLevels ? { thoughtLevels: [...m.thoughtLevels] } : {}),
      ...(m.serviceTiers ? { serviceTiers: m.serviceTiers.map((t) => ({ ...t })) } : {})
    }))
  }
  const existingById = new Map(existing.map((m) => [m.id, m]))
  return incoming.map((m) => {
    const prev = existingById.get(m.id)
    const thoughtLevels =
      m.thoughtLevels && m.thoughtLevels.length > 0
        ? [...m.thoughtLevels]
        : prev?.thoughtLevels && prev.thoughtLevels.length > 0
          ? [...prev.thoughtLevels]
          : undefined
    const defaultThoughtLevel = m.defaultThoughtLevel ?? prev?.defaultThoughtLevel
    const serviceTiers =
      m.serviceTiers && m.serviceTiers.length > 0
        ? m.serviceTiers.map((t) => ({ ...t }))
        : prev?.serviceTiers && prev.serviceTiers.length > 0
          ? prev.serviceTiers.map((t) => ({ ...t }))
          : undefined
    const defaultServiceTier = m.defaultServiceTier ?? prev?.defaultServiceTier
    return {
      ...m,
      ...(thoughtLevels ? { thoughtLevels } : {}),
      ...(defaultThoughtLevel ? { defaultThoughtLevel } : {}),
      ...(serviceTiers ? { serviceTiers } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {})
    }
  })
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

function sanitizeCoreDiffPreviews(
  raw: readonly ApprovalDiffPreview[] | undefined
): ApprovalDiffPreview[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ApprovalDiffPreview[] = []
  let totalChars = 0
  for (const item of raw) {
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
 * Pure Node.js local core (Invariant #10: ZERO Electron imports!).
 * Served locally by Electron IPC in P0-P3 and ready for P4 HTTP/WS gateway reuse.
 */
export class PatchbayCore {
  public readonly hostEpochId = crypto.randomUUID()
  public readonly pairing: DevicePairingService
  public readonly remotePolicy: RemotePolicyGuard
  public readonly gateway: LocalGatewayServer
  private readonly resolvedApprovals = new Map<string, {
    sessionId: string
    decision: 'allow' | 'deny'
    resolvedBy: 'local' | 'remote' | 'rule' | 'server'
    deviceId?: string
    resolvedAt: number
    completion: Promise<void>
  }>()
  public readonly approvalAudit: ApprovalAuditLogger
  public readonly paths: PatchbayPaths
  public readonly settings: SettingsStore
  public readonly database: PatchbayDatabase
  public readonly repo: PatchbayRepository
  public readonly probe: ProbeService
  public readonly modelDiscovery: ModelDiscoveryService
  public readonly agyQuota: AgyQuotaService
  public readonly codexQuota: CodexQuotaService
  public readonly tunnelProbe: TunnelProbeService
  public readonly files: FileTreeService
  public readonly composerCatalog: ComposerCatalogService
  public readonly vcs: VcsService
  public readonly baselines: BaselineManager
  public readonly diff: DiffService
  public readonly terminals: TerminalManager
  public readonly autoCompact: AutoCompactService
  public readonly ttl: TtlCleanupService
  public readonly messageStore: SessionMessageStore
  public readonly sessionSearch: SessionSearchService
  public readonly events: EventRingBuffer
  public readonly handoffs: HandoffStore
  public readonly handoffPack: HandoffPackService
  public readonly plugins: PluginService
  public readonly analytics: UsageAnalyticsService
  public readonly externalIde: ExternalIdeService
  public readonly turnWatchdog: TurnWatchdog
  public readonly backup: DataBackupService
  public readonly cliHistoryImport: CliHistoryImportService
  public readonly hostMcp: PatchbayHostMcpServer
  public readonly subagentInspector: SubagentInspectorService
  private backupPatrolTimer: NodeJS.Timeout | null = null

  private readonly adapters: Record<EngineId, IAgentAdapter>
  private readonly sessionListeners = new Set<(env: EventEnvelope) => void>()
  private readonly settingsListeners = new Set<(settings: PatchbaySettings) => void>()
  private readonly gatewayStatusListeners = new Set<(status: RemoteGatewayStatus) => void>()
  private readonly remoteSecurityListeners = new Set<(event: RemoteDeviceSecurityEvent) => void>()
  private powerAwakeStateProvider: (() => boolean) | null = null
  private readonly appVersion: string
  private readonly modelsBySession = new Map<string, ModelOption[]>()
  private readonly modelsByEngine = new Map<EngineId, ModelOption[]>()
  private readonly rateLimitBySession = new Map<string, RateLimitInfo>()
  private readonly engineQuotas = new Map<EngineId, EngineQuotaSnapshot>([
    ['agy', { engine: 'agy', rateLimit: null, updatedAt: null, sourceSessionId: null }],
    ['codex', { engine: 'codex', rateLimit: null, updatedAt: null, sourceSessionId: null }]
  ])
  private readonly approvalsBySession = new Map<string, Map<string, PendingApproval>>()
  private readonly pendingUserInputsBySession = new Map<string, string>()
  private readonly sessionApprovalRules = new Map<string, ApprovalRule[]>()
  private readonly turnBaselines: TurnBaselineTracker
  private readonly closingBaselines = new Map<string, { turnToken?: string; promise: Promise<void> }>()
  private readonly deletingProjects = new Set<string>()
  private readonly deletingSessions = new Set<string>()
  private readonly switchingEngineSessions = new Set<string>()
  private readonly pendingModeUpdates = new Map<string, Promise<unknown>>()
  private readonly abortingTurns = new Map<string, Promise<void>>()
  private readonly activeTurns = new Map<string, ActiveTurnBuffer>()
  private readonly recoverableErrorsBySession = new Map<string, SessionRecoverableError>()
  private readonly resumingSessions = new Map<string, Promise<SessionRuntimeInfo>>()
  private readonly modeVersionBySession = new Map<string, number>()
  private readonly coldStartInterruptedSessions = new Map<string, InterruptedSessionRecoveryItem>()
  private readonly snoozedUntilBySession = new Map<string, number | null>()
  private readonly pinnedSkillBySession = new Map<string, PinnedSkillBinding | null>()
  private snoozeWakeTimer: NodeJS.Timeout | null = null
  private readonly nowFn: () => number
  private disposePromise: Promise<void> | null = null
  private dbClosed = false
  private readonly compactingSessions = new Map<string, Promise<void>>()
  private readonly forceStoppingSessions = new Map<string, Promise<void>>()

  constructor(options?: PatchbayCoreOptions) {
    this.nowFn = options?.now ?? (() => Date.now())
    this.appVersion = options?.appVersion ?? '0.1.0'
    this.paths = createPatchbayPaths(options?.dataRoot)
    this.paths.ensureBaseDirs()
    this.settings = new SettingsStore(this.paths)
    this.settings.init()

    this.database = new PatchbayDatabase(this.paths, options?.inMemoryDb ?? false)
    this.pairing = new DevicePairingService(this.database.db)
    this.remotePolicy = new RemotePolicyGuard(this.paths)
    this.approvalAudit = new ApprovalAuditLogger(this.paths)
    this.gateway = new LocalGatewayServer({
      core: this, pairing: this.pairing, policyGuard: this.remotePolicy, settings: this.settings,
      hostEpochId: this.hostEpochId, version: options?.appVersion, staticDir: options?.gatewayStaticDir,
      authTimeoutMs: options?.gatewayAuthTimeoutMs,
      onStatusChanged: (status) => {
        const enriched = this.enrichGatewayStatus(status)
        for (const listener of this.gatewayStatusListeners) {
          try {
            listener(enriched)
          } catch {
            // Isolate listener errors
          }
        }
      },
      onDeviceSecurityEvent: (event) => {
        try {
          this.remotePolicy.writeAudit({
            event: 'security.alert',
            deviceId: event.deviceId,
            deviceKind: event.deviceKind,
            remoteAddr: event.remoteAddr,
            allowed: true,
            reason: event.kind
          })
        } catch {
          // Never fail pairing/auth on audit write failure
        }
        for (const listener of this.remoteSecurityListeners) {
          try {
            listener(event)
          } catch {
            // Isolate listener errors
          }
        }
      }
    })
    this.repo = new PatchbayRepository(this.database.db)
    this.probe = options?.probeService ?? new ProbeService()
    this.modelDiscovery = options?.modelDiscoveryService ?? new ModelDiscoveryService()
    this.agyQuota = options?.agyQuotaService ?? new AgyQuotaService()
    this.codexQuota = options?.codexQuotaService ?? new CodexQuotaService()
    this.composerCatalog = new ComposerCatalogService()
    this.tunnelProbe = options?.tunnelProbeService ?? new TunnelProbeService()
    this.files = new FileTreeService(this.paths)
    this.vcs = new VcsService(this.paths, this.settings)
    this.baselines = new BaselineManager(this.paths, this.repo)
    this.turnBaselines = new TurnBaselineTracker(this.vcs, this.baselines, this.paths.dataRoot)
    this.diff = new DiffService(this.baselines, this.vcs)
    this.terminals = options?.terminals ?? new TerminalManager()
    this.autoCompact = new AutoCompactService(this.paths)
    this.ttl = new TtlCleanupService(this.paths, this.repo)
    this.messageStore = new SessionMessageStore(this.paths)
    this.sessionSearch = new SessionSearchService(this.paths, this.repo)
    this.subagentInspector = options?.subagentInspectorService ?? new SubagentInspectorService({ now: options?.now })
    this.events = new EventRingBuffer(500)
    this.handoffs = new HandoffStore(this.paths)
    this.handoffPack = new HandoffPackService({
      repo: this.repo,
      handoffs: this.handoffs,
      messageStore: this.messageStore,
      diff: this.diff,
      vcs: this.vcs
    })
    this.plugins = new PluginService(this.repo)
    this.analytics = new UsageAnalyticsService(this.database.db)
    this.externalIde =
      options?.externalIdeService ??
      new ExternalIdeService(this.settings, options?.externalIdeDeps)
    this.backup = new DataBackupService({
      paths: this.paths,
      database: this.database,
      settings: this.settings,
      appVersion: options?.appVersion ?? '0.1.0',
      now: options?.now
    })
    this.cliHistoryImport = new CliHistoryImportService(this.repo, this.messageStore, {
      now: options?.now,
      ...options?.cliHistoryImportOptions
    })

    this.hostMcp = new PatchbayHostMcpServer(
      {
        getWorkspace: () => this.getWorkspace(),
        getSession: (id) => this.repo.getSession(id),
        getProject: (id) => this.repo.getProject(id),
        getSessionRuntime: (sessionId) => this.getSessionRuntime(sessionId),
        hasActiveTurn: (sessionId) => this.activeTurns.has(sessionId),
        getSessionMessageStats: (sessionId) => {
          const messages = this.messageStore.readMessages(sessionId)
          const last = messages[messages.length - 1]
          return {
            messageCount: messages.length,
            lastRole: last?.role ?? null,
            lastPreview: last?.content ? last.content.slice(0, 300) : null
          }
        },
        getCachedEngineModels: (engine) => this.modelsByEngine.get(engine) ?? [],
        getTurnSecurityContext: (sessionId) => {
          const turn = this.activeTurns.get(sessionId)
          return {
            isRemoteTriggered: turn?.isRemoteTriggered === true,
            forceApproval: turn?.forceApproval === true
          }
        },
        resolveProjectDefaultMode: (projectId) => {
          const project = this.repo.getProject(projectId)
          if (!project) return this.settings.get().defaultMode ?? 'approve-edits'
          return resolveProjectSessionDefaults(project, this.settings.get()).mode
        },
        createSession: (input) => this.createSession(input),
        updateSession: (id, patch) => this.updateSession(id, patch),
        startPromptAsync: (input, opts) => this.startPromptAsync(input, opts),
        notifySessionWorkspaceMeta: (session) => {
          this.emitSessionEvent(session.id, {
            type: 'session.meta',
            title: session.title,
            tags: session.tags
          })
        }
      },
      options?.now
    )

    const resolveHostMcp = (sessionId: string) => this.hostMcp.issueSessionEndpoint(sessionId)
    const isApprovalForced = (sessionId: string): boolean => {
      const turn = this.activeTurns.get(sessionId)
      return turn?.isRemoteTriggered === true || turn?.forceApproval === true
    }

    this.adapters = {
      agy: options?.adapters?.agy ?? new AgyAcpAdapter({ resolveHostMcp, isApprovalForced }),
      codex: options?.adapters?.codex ?? new CodexAppServerAdapter({ resolveHostMcp, isApprovalForced })
    }

    this.turnWatchdog = new TurnWatchdog({
      getConfig: () => this.settings.get().watchdog ?? DEFAULT_WATCHDOG_SETTINGS,
      onStall: (payload) => {
        if (this.dbClosed || !this.activeTurns.has(payload.sessionId)) return
        this.emitSessionEvent(payload.sessionId, {
          type: 'turn.stalled',
          stalledSince: payload.stalledSince,
          silentMs: payload.silentMs,
          lastActivityLabel: payload.lastActivityLabel,
          activeToolCount: payload.activeToolCount
        })
      }
    })

    this.reconcileColdStartInterruptedSessions()
    this.bootstrapSnoozeTimers()
  }

  private normalizeSnoozedUntilValue(raw: unknown): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
    return Math.floor(raw)
  }

  private getSessionSnoozedUntil(sessionId: string): number | null {
    if (this.snoozedUntilBySession.has(sessionId)) {
      return this.snoozedUntilBySession.get(sessionId) ?? null
    }
    const persisted = this.messageStore.readSnoozedUntil(sessionId)
    this.snoozedUntilBySession.set(sessionId, persisted)
    return persisted
  }

  private clearSnoozeWakeTimer(): void {
    if (this.snoozeWakeTimer) {
      clearTimeout(this.snoozeWakeTimer)
      this.snoozeWakeTimer = null
    }
  }

  private rescheduleSnoozeWakeTimer(): void {
    this.clearSnoozeWakeTimer()
    if (this.dbClosed || this.disposePromise) return
    let earliest: number | null = null
    for (const until of this.snoozedUntilBySession.values()) {
      if (until !== null && (earliest === null || until < earliest)) {
        earliest = until
      }
    }
    if (earliest === null) return
    const delayMs = Math.max(10, Math.min(2_147_483_647, earliest - this.nowFn()))
    this.snoozeWakeTimer = setTimeout(() => {
      this.snoozeWakeTimer = null
      this.reconcileExpiredSnoozes()
    }, delayMs)
    this.snoozeWakeTimer.unref?.()
  }

  private bootstrapSnoozeTimers(): void {
    if (this.dbClosed || this.disposePromise) return
    this.snoozedUntilBySession.clear()
    const now = this.nowFn()
    for (const session of this.repo.listSessions()) {
      if (session.archivedAt !== null) {
        this.snoozedUntilBySession.set(session.id, null)
        continue
      }
      const until = this.messageStore.readSnoozedUntil(session.id)
      if (until !== null && until <= now) {
        this.snoozedUntilBySession.set(session.id, null)
        try {
          this.messageStore.writeMeta(session, { snoozedUntil: null })
        } catch {
          // Ignore non-fatal meta cleanup failures at startup
        }
      } else {
        this.snoozedUntilBySession.set(session.id, until)
      }
    }
    this.rescheduleSnoozeWakeTimer()
  }

  getSessionPinnedSkill(sessionId: string): PinnedSkillBinding | null {
    if (this.pinnedSkillBySession.has(sessionId)) {
      return this.pinnedSkillBySession.get(sessionId) ?? null
    }
    const persisted = this.messageStore.readPinnedSkill(sessionId)
    this.pinnedSkillBySession.set(sessionId, persisted)
    return persisted
  }

  private hydrateSessionMeta(session: Session, now = this.nowFn()): Session {
    const withSnooze = this.hydrateSessionSnooze(session, now)
    const pinnedSkill = this.getSessionPinnedSkill(session.id)
    if (!pinnedSkill) return withSnooze
    return { ...withSnooze, pinnedSkill }
  }

  private hydrateSessionSnooze(session: Session, now = this.nowFn()): Session {
    if (session.archivedAt !== null) {
      this.snoozedUntilBySession.set(session.id, null)
      return session
    }
    const until = this.getSessionSnoozedUntil(session.id)
    if (until !== null && until <= now) {
      this.snoozedUntilBySession.set(session.id, null)
      try {
        this.messageStore.writeMeta(session, { snoozedUntil: null })
      } catch {
        // Ignore meta cleanup failure during read hydration
      }
      this.rescheduleSnoozeWakeTimer()
      return session
    }
    if (until === null) {
      return session
    }
    return { ...session, snoozedUntil: until }
  }

  private clearSessionSnoozeIfActive(sessionId: string, emitEvent = true): boolean {
    const current = this.getSessionSnoozedUntil(sessionId)
    if (current === null) return false
    this.snoozedUntilBySession.set(sessionId, null)
    const session = !this.dbClosed ? this.repo.getSession(sessionId) : null
    if (session) {
      try {
        this.messageStore.writeMeta(session, { snoozedUntil: null })
      } catch {
        // Ignore non-fatal meta write failure on auto-wake
      }
    }
    this.rescheduleSnoozeWakeTimer()
    if (emitEvent && !this.dbClosed) {
      this.emitSessionEvent(sessionId, { type: 'session.meta', snoozedUntil: null })
    }
    return true
  }

  reconcileExpiredSnoozes(now = this.nowFn()): string[] {
    if (this.dbClosed || this.disposePromise) return []
    const wokenIds: string[] = []
    for (const session of this.repo.listSessions()) {
      if (session.archivedAt !== null) {
        this.snoozedUntilBySession.set(session.id, null)
        continue
      }
      const until = this.getSessionSnoozedUntil(session.id)
      if (until !== null && until <= now) {
        this.snoozedUntilBySession.set(session.id, null)
        try {
          this.messageStore.writeMeta(session, { snoozedUntil: null })
        } catch {
          // Ignore non-fatal meta cleanup failure on expiry
        }
        wokenIds.push(session.id)
        this.emitSessionEvent(session.id, { type: 'session.meta', snoozedUntil: null })
      }
    }
    this.rescheduleSnoozeWakeTimer()
    return wokenIds
  }

  private reconcileColdStartInterruptedSessions(): void {
    const now = this.nowFn()
    const projectsById = new Map(this.repo.listProjects().map((p) => [p.id, p]))
    for (const session of this.repo.listSessions()) {
      if (session.status === 'waiting-input') {
        const msgs = this.messageStore.readMessages(session.id)
        let hasPersistedPendingQuestions = false
        for (let i = msgs.length - 1; i >= 0; i--) {
          const msg = msgs[i]!
          if (msg.role === 'system' || msg.role === 'checkpoint') continue
          hasPersistedPendingQuestions =
            msg.role === 'assistant' && Boolean(msg.questions && msg.questions.length > 0)
          break
        }
        if (!hasPersistedPendingQuestions) {
          const reconciled = this.repo.updateSession(session.id, { status: 'idle' })
          try {
            if (this.messageStore.readMeta(session.id)) {
              this.messageStore.writeMeta(reconciled)
            }
          } catch {
            // Ignore meta write failures during cold-start reconciliation
          }
        }
        continue
      }
      if (session.status !== 'running' && session.status !== 'waiting-approval') continue
      const previousStatus = session.status
      const reconciled = this.repo.updateSession(session.id, { status: 'idle' })
      try {
        if (this.messageStore.readMeta(session.id)) {
          this.messageStore.writeMeta(reconciled)
        }
      } catch {
        // Ignore meta write failures during cold-start reconciliation
      }
      const project = projectsById.get(session.projectId)
      const ageMs = now - session.lastActiveAt
      const within24h =
        Number.isFinite(session.lastActiveAt) &&
        session.lastActiveAt > 0 &&
        ageMs <= COLD_START_INTERRUPTED_WINDOW_MS
      if (
        project &&
        within24h &&
        session.archivedAt === null &&
        !session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
      ) {
        this.coldStartInterruptedSessions.set(session.id, {
          sessionId: session.id,
          projectId: project.id,
          projectName: project.name,
          title: session.title,
          engine: session.engine,
          previousStatus,
          lastActiveAt: session.lastActiveAt
        })
      }
    }
  }

  // ---------------- Event Subscriptions ----------------

  subscribeSessionEvents(listener: (envelope: EventEnvelope) => void): () => void {
    this.sessionListeners.add(listener)
    return () => {
      this.sessionListeners.delete(listener)
    }
  }

  subscribeSettingsChanged(listener: (settings: PatchbaySettings) => void): () => void {
    this.settingsListeners.add(listener)
    return () => {
      this.settingsListeners.delete(listener)
    }
  }

  subscribeGatewayStatusChanged(listener: (status: RemoteGatewayStatus) => void): () => void {
    this.gatewayStatusListeners.add(listener)
    return () => {
      this.gatewayStatusListeners.delete(listener)
    }
  }

  subscribeRemoteSecurityEvents(listener: (event: RemoteDeviceSecurityEvent) => void): () => void {
    this.remoteSecurityListeners.add(listener)
    return () => {
      this.remoteSecurityListeners.delete(listener)
    }
  }

  setPowerAwakeStateProvider(provider: (() => boolean) | null): void {
    this.powerAwakeStateProvider = provider
  }

  private enrichGatewayStatus(status: RemoteGatewayStatus): RemoteGatewayStatus {
    if (!this.powerAwakeStateProvider) return status
    let keepAwakeActive = false
    try {
      keepAwakeActive = this.powerAwakeStateProvider() === true
    } catch {
      keepAwakeActive = false
    }
    return { ...status, keepAwakeActive }
  }

  getActiveTaskSummary(): {
    runningCount: number
    waitingApprovalCount: number
    totalActiveCount: number
  } {
    const waitingSessionIds = new Set<string>()
    for (const [sessionId, pendingMap] of this.approvalsBySession.entries()) {
      if (pendingMap.size > 0) {
        waitingSessionIds.add(sessionId)
      }
    }

    const runningSessionIds = new Set<string>()
    for (const sessionId of this.activeTurns.keys()) {
      if (!waitingSessionIds.has(sessionId)) runningSessionIds.add(sessionId)
    }
    for (const sessionId of this.compactingSessions.keys()) {
      if (!waitingSessionIds.has(sessionId)) runningSessionIds.add(sessionId)
    }

    const runningCount = runningSessionIds.size
    const waitingApprovalCount = waitingSessionIds.size
    const totalActiveCount = runningCount + waitingApprovalCount

    return {
      runningCount,
      waitingApprovalCount,
      totalActiveCount
    }
  }

  replaySessionEvents(sessionId: string, afterSeq: number): EventEnvelope[] {
    return this.events.replayAfter(sessionId, afterSeq)
  }

  replaySessionEventsWithMeta(sessionId: string, afterSeq: number): EventReplayResult {
    return this.events.replayWithMeta(sessionId, afterSeq)
  }

  getGatewayStatus(): RemoteGatewayStatus {
    return this.enrichGatewayStatus(this.gateway.getStatus())
  }

  probeTunnels(): Promise<TunnelProbeResult> {
    return this.tunnelProbe.probeAll(this.gateway.getStatus().port ?? this.settings.get().remoteGateway?.port ?? 39281)
  }

  async startGateway(): Promise<RemoteGatewayStatus> {
    this.assertNotClosing()
    return this.enrichGatewayStatus(await this.gateway.start())
  }

  async stopGateway(): Promise<RemoteGatewayStatus> {
    await this.gateway.stop()
    return this.enrichGatewayStatus(this.gateway.getStatus())
  }

  createPairingCode(): PairingTicketView {
    const status = this.gateway.getStatus()
    const baseUrl = status.publicBaseUrl ?? status.baseUrl ?? 'http://127.0.0.1:' + this.settings.get().remoteGateway!.port
    const ticket = this.pairing.createPairingCode(baseUrl)
    this.remotePolicy.writeAudit({ event: 'pair.created', allowed: true })
    return ticket
  }

  listPairedDevices(): PairedDeviceInfo[] {
    return this.pairing.listDevices(this.gateway.activeConnectionCounts())
  }

  revokePairedDevice(deviceId: string): void {
    const device = this.pairing.revokeDevice(deviceId)
    if (device) this.remotePolicy.writeAudit({ event: 'device.revoked', deviceId, deviceKind: device.deviceKind, allowed: true })
  }

  listRemoteAuditLogs(limit?: number): RemoteAuditEntry[] { return this.remotePolicy.listAuditLogs(limit) }

  subscribeTerminalEvents(listener: (event: TerminalEvent) => void): () => void {
    return this.terminals.subscribe(listener)
  }

  private emitSessionEvent(sessionId: string, event: UnifiedEvent): EventEnvelope {
    const envelope = this.events.push(sessionId, event)
    for (const listener of [...this.sessionListeners]) {
      try {
        listener(envelope)
      } catch {
        // Isolate subscriber exceptions so remaining windows/transports and adapter callbacks never break
      }
    }
    return envelope
  }

  // ---------------- Environment & Settings ----------------

  async probeEnvironment(options?: { svnPathOverride?: string | null }): Promise<EnvironmentProbeResult> {
    const cfg = this.settings.get()
    const svnPath =
      options && Object.prototype.hasOwnProperty.call(options, 'svnPathOverride')
        ? options.svnPathOverride ?? null
        : cfg.svnPath
    return this.probe.probeAll({ svnPath })
  }

  async runDoctorDiagnostics(): Promise<DoctorDiagnosticsReport> {
    const cfg = this.settings.get()
    return this.probe.runDoctorDiagnostics({
      settingsPath: this.paths.settingsPath,
      dataRoot: this.paths.dataRoot,
      svnPath: cfg.svnPath,
      appVersion: this.appVersion,
      checkDatabase: () =>
        this.dbClosed
          ? { ok: false, details: ['数据库连接已关闭'] }
          : runQuickCheckOnDatabase(this.database.db)
    })
  }

  async listEngineModels(
    engine: EngineId,
    options?: { refresh?: boolean }
  ): Promise<ModelOption[]> {
    const forceRefresh = options?.refresh === true
    const existing = this.modelsByEngine.get(engine)
    if (!forceRefresh) {
      if (existing && existing.length > 0) return existing
    }
    const discovered = await this.modelDiscovery.discover(engine, { refresh: forceRefresh })
    if (discovered.length > 0) {
      const merged = mergeModelOptionsWithThoughtLevels(existing, discovered)
      this.modelsByEngine.set(engine, merged)
      return merged
    }
    return existing ?? []
  }

  getComposerCatalog(input: {
    engine: EngineId
    projectId?: string | null
    refresh?: boolean
  }): ComposerCatalogResult {
    const project = input.projectId ? this.repo.getProject(input.projectId) : null
    return this.composerCatalog.getCatalog({
      engine: input.engine,
      projectRoot: project?.rootPath ?? null,
      refresh: input.refresh
    })
  }

  getSettings(): PatchbaySettings {
    return this.settings.get()
  }

  updateSettings(patch: Partial<PatchbaySettings>): PatchbaySettings {
    const updated = this.settings.update(patch)
    this.turnWatchdog.syncConfig()
    for (const listener of this.settingsListeners) {
      try {
        listener(structuredClone(updated))
      } catch {
        // Ignore subscriber errors during settings broadcast
      }
    }
    return updated
  }

  // ---------------- Projects & Single-Layer Groups ----------------

  getWorkspace(): WorkspaceSnapshot {
    const now = this.nowFn()
    const sessions = this.repo.listSessions().map((s) => this.hydrateSessionMeta(s, now))
    const sessionById = new Map(sessions.map((s) => [s.id, s]))
    const interruptedSessions: InterruptedSessionRecoveryItem[] = []
    for (const [sid, item] of this.coldStartInterruptedSessions.entries()) {
      const latest = sessionById.get(sid)
      if (!latest || latest.archivedAt !== null) {
        this.coldStartInterruptedSessions.delete(sid)
        continue
      }
      interruptedSessions.push({
        ...item,
        title: latest.title
      })
    }
    interruptedSessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    return {
      projectGroups: this.repo.listProjectGroups(),
      projects: this.repo.listProjects(),
      sessionGroups: this.repo.listSessionGroups(),
      sessions,
      interruptedSessions
    }
  }

  createProjectGroup(input: { name: string; color?: string }): ProjectGroup {
    return this.repo.createProjectGroup(input)
  }

  updateProjectGroup(
    id: string,
    patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>>
  ): ProjectGroup {
    return this.repo.updateProjectGroup(id, patch)
  }

  deleteProjectGroup(id: string): void {
    this.repo.deleteProjectGroup(id)
    const pinned = this.settings.get().pinnedProjectGroupIds ?? []
    if (pinned.includes(id)) {
      this.updateSettings({ pinnedProjectGroupIds: pinned.filter((gid) => gid !== id) })
    }
  }

  reorderProjectGroups(orderedIds: string[]): void {
    this.repo.reorderProjectGroups(orderedIds)
  }

  private recordRecentProject(project: Pick<Project, 'name' | 'rootPath' | 'vcsType'>): void {
    const current = this.settings.get().recentProjects
    const next = upsertRecentProjectEntry(current, {
      name: project.name,
      rootPath: project.rootPath,
      vcsType: project.vcsType,
      lastOpenedAt: Date.now()
    })
    this.updateSettings({ recentProjects: next })
  }

  createProject(input: {
    name?: string
    rootPath: string
    groupId?: string | null
    defaultEngine?: EngineId
    defaultModel?: string | null
    defaultMode?: UnifiedMode | null
  }): Project {
    const resolved = path.resolve(input.rootPath)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Project directory does not exist: ${resolved}`)
    }
    const existing = this.repo.getProjectByRootPath(resolved)
    if (existing) {
      this.recordRecentProject(existing)
      return existing
    }
    const vcsType = this.vcs.detectKind(resolved)
    const name = input.name?.trim() || path.basename(resolved) || resolved
    const created = this.repo.createProject({
      name,
      rootPath: resolved,
      vcsType,
      groupId: input.groupId ?? null,
      defaultEngine: input.defaultEngine ?? this.settings.get().defaultEngine,
      defaultModel: input.defaultModel,
      defaultMode: input.defaultMode
    })
    this.recordRecentProject(created)
    return created
  }

  updateProject(
    id: string,
    patch: Partial<
      Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
    >
  ): Project {
    const updated = this.repo.updateProject(id, patch)
    if (patch.name !== undefined) {
      this.recordRecentProject(updated)
    }
    return updated
  }

  async deleteProject(id: string): Promise<void> {
    if (this.deletingProjects.has(id)) throw new Error('项目正在删除')
    this.deletingProjects.add(id)
    try {
      const targetProject = this.repo.getProject(id)
      for (const session of this.repo.listSessions(id)) await this.deleteSession(session.id)
      for (const term of this.terminals.listByProject(id)) this.terminals.close(term.terminalId)
      if (targetProject) {
        this.diff.clearProject(targetProject.rootPath)
      }
      this.repo.deleteProject(id)
      const currentSettings = this.settings.get()
      const settingsPatch: Partial<PatchbaySettings> = {}
      if (targetProject) {
        settingsPatch.recentProjects = upsertRecentProjectEntry(currentSettings.recentProjects, {
          name: targetProject.name,
          rootPath: targetProject.rootPath,
          vcsType: targetProject.vcsType,
          lastOpenedAt: Date.now()
        })
      }
      const existingRules = currentSettings.approvalRulesByProject ?? {}
      if (id in existingRules) {
        const nextRules = { ...existingRules }
        delete nextRules[id]
        settingsPatch.approvalRulesByProject = nextRules
      }
      if (Object.keys(settingsPatch).length > 0) {
        this.updateSettings(settingsPatch)
      }
    } finally {
      this.deletingProjects.delete(id)
    }
  }

  private assertSessionAvailable(id: string): void {
    const session = this.repo.getSession(id)
    if (this.deletingSessions.has(id) || (session && this.deletingProjects.has(session.projectId))) {
      throw new Error('会话所属项目或会话正在删除')
    }
  }

  reorderProjects(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void {
    this.repo.reorderProjects(items)
  }

  // ---------------- Sessions & Single-Layer Session Groups ----------------

  createSessionGroup(input: { projectId: string; name: string }): SessionGroup {
    return this.repo.createSessionGroup(input)
  }

  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): SessionGroup {
    const updated = this.repo.updateSessionGroup(id, patch)
    if (updated.archivedAt !== null) {
      const pinned = this.settings.get().pinnedSessionGroupIds ?? []
      if (pinned.includes(id)) {
        this.updateSettings({ pinnedSessionGroupIds: pinned.filter((gid) => gid !== id) })
      }
    }
    return updated
  }

  deleteSessionGroup(id: string): void {
    this.repo.deleteSessionGroup(id)
    const pinned = this.settings.get().pinnedSessionGroupIds ?? []
    if (pinned.includes(id)) {
      this.updateSettings({ pinnedSessionGroupIds: pinned.filter((gid) => gid !== id) })
    }
  }

  reorderSessionGroups(projectId: string, orderedIds: string[]): void {
    this.repo.reorderSessionGroups(projectId, orderedIds)
  }

  createSession(input: {
    projectId: string
    groupId?: string | null
    title?: string
    engine?: EngineId
    model?: string | null
    mode?: UnifiedMode
  }): Session {
    if (this.deletingProjects.has(input.projectId)) throw new Error('项目正在删除')
    const project = this.repo.getProject(input.projectId)
    if (!project) throw new Error(`Project not found: ${input.projectId}`)
    const resolved = resolveProjectSessionDefaults(project, this.settings.get(), {
      targetEngine: input.engine
    })
    const engine = input.engine ?? resolved.engine
    if (engine !== 'agy' && engine !== 'codex') {
      throw new Error(`不支持的目标引擎: ${String(engine)}`)
    }
    const session = this.repo.createSession({
      ...input,
      engine,
      model: input.model !== undefined ? normalizeModelId(input.model) : resolved.model,
      mode: input.mode ?? resolved.mode
    })
    this.messageStore.writeMeta(session)
    return session
  }

  async switchEmptySessionEngine(sessionId: string, targetEngine: EngineId): Promise<Session> {
    this.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    if (this.switchingEngineSessions.has(sessionId)) {
      throw new Error('当前会话正在切换引擎，请稍候。')
    }
    if (targetEngine !== 'agy' && targetEngine !== 'codex') {
      throw new Error(`不支持的目标引擎: ${String(targetEngine)}`)
    }
    const existing = this.repo.getSession(sessionId)
    if (!existing) throw new Error(`Session not found: ${sessionId}`)
    if (existing.engine === targetEngine) return existing
    if (
      this.activeTurns.has(sessionId) ||
      this.resumingSessions.has(sessionId) ||
      this.compactingSessions.has(sessionId) ||
      this.forceStoppingSessions.has(sessionId) ||
      this.abortingTurns.has(sessionId)
    ) {
      throw new Error('当前会话正在运行，无法直接切换引擎。')
    }
    const hasMessages = this.messageStore.readMessages(sessionId).length > 0
    const hasBaselines = this.repo.listDiffBaselines(sessionId).length > 0
    if (existing.externalSessionId !== null || hasMessages || hasBaselines) {
      throw new Error(
        `会话引擎已锁定（${existing.engine}），当前会话已有对话或变更记录，请使用「切换引擎继续」创建关联续接会话。`
      )
    }
    this.switchingEngineSessions.add(sessionId)
    try {
      try {
        await this.adapters[existing.engine].closeSession(sessionId)
      } catch {
        // Ignore cleanup errors for an idle empty adapter session
      }
      this.assertNotClosing()
      this.assertSessionAvailable(sessionId)
      const fresh = this.repo.getSession(sessionId)
      if (!fresh) throw new Error(`Session not found: ${sessionId}`)
      if (
        fresh.externalSessionId !== null ||
        this.messageStore.readMessages(sessionId).length > 0 ||
        this.repo.listDiffBaselines(sessionId).length > 0
      ) {
        throw new Error(
          `会话引擎已锁定（${fresh.engine}），当前会话已有对话或变更记录，请使用「切换引擎继续」创建关联续接会话。`
        )
      }
      this.modelsBySession.delete(sessionId)
      const project = this.repo.getProject(fresh.projectId)
      const resolved = resolveProjectSessionDefaults(project, this.settings.get(), {
        targetEngine
      })
      const updated = this.repo.updateEmptySessionEngine(sessionId, targetEngine, resolved.model)
      this.messageStore.writeMeta(updated)
      return this.hydrateSessionMeta(updated)
    } finally {
      this.switchingEngineSessions.delete(sessionId)
    }
  }

  updateSession(
    id: string,
    patch: Partial<
      Pick<
        Session,
        | 'title'
        | 'groupId'
        | 'model'
        | 'mode'
        | 'pinned'
        | 'neverExpire'
        | 'unread'
        | 'tags'
        | 'sortOrder'
        | 'archivedAt'
      >
    > & {
      thoughtLevel?: string | null
      serviceTier?: string | null
      reasoningSummary?: ReasoningSummaryLevel | null
      snoozedUntil?: number | null
      pinnedSkill?: PinnedSkillBinding | null
      engine?: never
      parentSessionId?: never
      handoffPath?: never
    }
  ): Session {
    const existing = this.repo.getSession(id)
    const rawPatch = patch as Record<string, unknown>
    if ('engine' in rawPatch && rawPatch.engine !== undefined) {
      throw new Error(
        `会话引擎已锁定${existing ? `（${existing.engine}）` : ''}，禁止直接改写 engine；请使用「切换引擎继续」创建关联续接会话。`
      )
    }
    if (patch.mode !== undefined && existing && patch.mode !== existing.mode) {
      throw new Error('请通过 setSessionMode 切换会话权限模式以确保底层引擎确认生效。')
    }
    const {
      thoughtLevel: explicitThoughtLevel,
      serviceTier: explicitServiceTier,
      reasoningSummary: explicitReasoningSummary,
      snoozedUntil: explicitSnoozedUntil,
      pinnedSkill: explicitPinnedSkill,
      ...repoPatch
    } = patch
    const statusReset =
      repoPatch.unread === false && existing?.status === 'completed-unread'
        ? { status: 'idle' as const }
        : {}
    const updated = this.repo.updateSession(id, { ...repoPatch, ...statusReset })
    let nextThoughtLevel: string | null | undefined
    if (explicitThoughtLevel !== undefined) {
      nextThoughtLevel = explicitThoughtLevel?.trim() || null
    } else if (repoPatch.model !== undefined) {
      const parsed = parseModelEffortSpec(repoPatch.model)
      if (parsed.effort !== null) {
        nextThoughtLevel = parsed.effort
      } else if (existing && parseModelEffortSpec(existing.model).effort !== null) {
        nextThoughtLevel = null
      }
    }
    const prevSnoozedUntil = this.getSessionSnoozedUntil(id)
    const prevPinnedSkill = this.getSessionPinnedSkill(id)
    const metaPatch: {
      thoughtLevel?: string | null
      serviceTier?: string | null
      reasoningSummary?: ReasoningSummaryLevel | null
      snoozedUntil?: number | null
      pinnedSkill?: PinnedSkillBinding | null
    } = {}
    if (nextThoughtLevel !== undefined) {
      metaPatch.thoughtLevel = nextThoughtLevel
    }
    if (explicitServiceTier !== undefined) {
      metaPatch.serviceTier = normalizeSessionServiceTier(explicitServiceTier)
    }
    if (explicitReasoningSummary !== undefined) {
      metaPatch.reasoningSummary = normalizeSessionReasoningSummary(explicitReasoningSummary)
    }
    let snoozeChanged = false
    let nextSnoozedUntil = prevSnoozedUntil
    if (updated.archivedAt !== null) {
      if (prevSnoozedUntil !== null || explicitSnoozedUntil !== undefined) {
        metaPatch.snoozedUntil = null
        nextSnoozedUntil = null
        snoozeChanged = prevSnoozedUntil !== null
      }
    } else if (explicitSnoozedUntil !== undefined) {
      nextSnoozedUntil = this.normalizeSnoozedUntilValue(explicitSnoozedUntil)
      metaPatch.snoozedUntil = nextSnoozedUntil
      snoozeChanged = prevSnoozedUntil !== nextSnoozedUntil
    }
    let pinnedSkillChanged = false
    let nextPinnedSkill = prevPinnedSkill
    if (explicitPinnedSkill !== undefined) {
      nextPinnedSkill = normalizePinnedSkillBinding(explicitPinnedSkill)
      metaPatch.pinnedSkill = nextPinnedSkill
      pinnedSkillChanged =
        (prevPinnedSkill?.name ?? null) !== (nextPinnedSkill?.name ?? null) ||
        (prevPinnedSkill?.label ?? null) !== (nextPinnedSkill?.label ?? null) ||
        (prevPinnedSkill?.description ?? null) !== (nextPinnedSkill?.description ?? null)
    }
    this.messageStore.writeMeta(
      updated,
      Object.keys(metaPatch).length > 0 ? metaPatch : undefined
    )
    if (metaPatch.snoozedUntil !== undefined) {
      this.snoozedUntilBySession.set(id, nextSnoozedUntil)
      this.rescheduleSnoozeWakeTimer()
    }
    if (metaPatch.pinnedSkill !== undefined) {
      this.pinnedSkillBySession.set(id, nextPinnedSkill)
    }
    if ((snoozeChanged || pinnedSkillChanged) && !this.dbClosed) {
      this.emitSessionEvent(id, {
        type: 'session.meta',
        ...(snoozeChanged ? { snoozedUntil: nextSnoozedUntil } : {}),
        ...(pinnedSkillChanged ? { pinnedSkill: nextPinnedSkill } : {})
      })
    }
    return this.hydrateSessionMeta(updated)
  }

  reorderSessions(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void {
    this.repo.reorderSessions(items)
  }

  async batchSessions(action: SessionBatchAction): Promise<void> {
    if (action.action === 'delete') {
      for (const sessionId of action.sessionIds) {
        await this.deleteSession(sessionId)
      }
      return
    }
    this.repo.batchSessions(action)
    if (action.action === 'archive') {
      for (const sessionId of action.sessionIds) {
        this.clearSessionSnoozeIfActive(sessionId, false)
      }
    }
  }

  async deleteSession(id: string): Promise<void> {
    if (this.switchingEngineSessions.has(id)) {
      throw new Error('当前会话正在切换引擎，请稍候重试。')
    }
    if (!this.repo.getSession(id)) return
    this.deletingSessions.add(id)
    this.closingBaselines.delete(id)
    this.turnBaselines.end(id)
    this.turnWatchdog.endTurn(id)
    const turn = this.activeTurns.get(id)
    if (turn) turn.aborted = true
    try {
      const recovery = this.resumingSessions.get(id)
      if (recovery) await Promise.allSettled([recovery])
      const forceStopping = this.forceStoppingSessions.get(id)
      if (forceStopping) await Promise.allSettled([forceStopping])
      const aborting = this.abortingTurns.get(id)
      if (aborting) await Promise.allSettled([aborting])

      const session = this.repo.getSession(id)
      if (session) {
        const adapter =
          session.engine === 'agy' || session.engine === 'codex'
            ? this.adapters[session.engine]
            : undefined
        if (adapter) {
          try {
            if (turn) await adapter.abortTurn(id)
          } finally {
            await adapter.closeSession(id)
          }
        }
      }
      const compacting = this.compactingSessions.get(id)
      if (compacting) {
        await Promise.allSettled([compacting])
        if (session && (session.engine === 'agy' || session.engine === 'codex')) {
          await this.adapters[session.engine].closeSession(id)
        }
      }
      this.events.clearSession(id)
      this.hostMcp.revokeSessionEndpoint(id)
      this.approvalsBySession.delete(id)
      this.pendingUserInputsBySession.delete(id)
      this.sessionApprovalRules.delete(id)
      this.activeTurns.delete(id)
      this.modeVersionBySession.delete(id)
      this.coldStartInterruptedSessions.delete(id)
      this.snoozedUntilBySession.delete(id)
      this.pinnedSkillBySession.delete(id)
      this.rescheduleSnoozeWakeTimer()
      this.recoverableErrorsBySession.delete(id)
      this.repo.deleteSession(id)
      this.diff.clearSession(id)
      this.baselines.clearSession(id)
      this.sessionSearch.invalidateSession(id)
      fs.rmSync(this.paths.sessionMessagesPath(id), { force: true })
      this.modelsBySession.delete(id)
      this.rateLimitBySession.delete(id)
    } finally {
      this.deletingSessions.delete(id)
    }
  }

  // ---------------- Agent Conversation, Approvals, Usage, Auto-Compact ----------------

  getSessionMessages(sessionId: string): ChatMessage[] {
    if (!this.repo.getSession(sessionId)) return []
    return this.messageStore.readMessages(sessionId)
  }

  searchSessionMessages(input: SessionMessageSearchQuery): SessionMessageSearchResult {
    this.assertNotClosing()
    return this.sessionSearch.search(input)
  }

  setMessageFeedback(
    sessionId: string,
    messageId: string,
    feedback: ChatMessageFeedback | null
  ): ChatMessage {
    this.assertSessionAvailable(sessionId)
    if (feedback !== null && feedback !== 'up' && feedback !== 'down') {
      throw new Error(`Invalid message feedback: ${String(feedback)}`)
    }
    return this.messageStore.updateMessageFeedback(sessionId, messageId, feedback)
  }

  getSessionRuntime(sessionId: string): SessionRuntimeState {
    const approvals = this.approvalsBySession.get(sessionId)
    const session = this.repo.getSession(sessionId)
    const watchdogState = this.turnWatchdog.getState(sessionId)
    const models =
      this.modelsBySession.get(sessionId) ??
      (session ? this.modelsByEngine.get(session.engine) : undefined) ??
      []
    const meta = this.messageStore.readMeta(sessionId)
    return {
      sessionId,
      models,
      rateLimit: this.rateLimitBySession.get(sessionId),
      recoverableError: this.recoverableErrorsBySession.get(sessionId) ?? null,
      historyCorruption: this.messageStore.getLastCorruption(sessionId),
      pendingApprovals: approvals ? [...approvals.values()] : [],
      stalledSince: watchdogState?.stalledSince ?? null,
      lastActivityLabel: watchdogState?.lastActivityLabel ?? null,
      activeToolCount: watchdogState?.activeToolCount ?? 0,
      supportsSteer: session ? Boolean(this.adapters[session.engine]?.supportsSteer) : false,
      thoughtLevel: meta?.thoughtLevel ?? null,
      serviceTier: normalizeSessionServiceTier(meta?.serviceTier),
      reasoningSummary: normalizeSessionReasoningSummary(meta?.reasoningSummary)
    }
  }

  resetTurnWatchdog(sessionId: string): void {
    this.turnWatchdog.resetTimer(sessionId)
  }

  async resumeSession(sessionId: string): Promise<SessionRuntimeInfo> {
    this.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    const pending = this.resumingSessions.get(sessionId)
    if (pending) return pending
    const session = this.repo.getSession(sessionId)
    if (!session) throw new Error(`会话不存在：${sessionId}`)
    const project = this.repo.getProject(session.projectId)
    if (!project) throw new Error(`项目不存在：${session.projectId}`)
    if (this.switchingEngineSessions.has(sessionId)) {
      throw new Error('当前会话正在切换引擎，暂不能恢复。')
    }
    if (this.forceStoppingSessions.has(sessionId)) throw new Error('当前会话正在强杀进程，暂不能恢复。')
    if (this.compactingSessions.has(sessionId)) throw new Error('当前会话正在压缩上下文，暂不能恢复。')
    const activeTurn = this.activeTurns.get(sessionId)
    if (activeTurn && !activeTurn.aborted) throw new Error('当前会话有进行中的回合，暂不能恢复。')

    const recovery = this.restartAdapter(session, project)
    this.resumingSessions.set(sessionId, recovery)
    try {
      return await recovery
    } finally {
      this.resumingSessions.delete(sessionId)
    }
  }

  // The normal meta writer stores retention/handoff fields only. Preserve that
  // metadata and checkpoint the recovery outcome alongside the SQLite update.
  private writeRecoveryMeta(session: Session): void {
    let meta = this.messageStore.readMeta(session.id)
    if (!meta) {
      this.messageStore.writeMeta(session)
      meta = this.messageStore.readMeta(session.id)
    }
    const contents = {
      ...meta, status: session.status, externalSessionId: session.externalSessionId, lastActiveAt: session.lastActiveAt
    }
    fs.writeFileSync(this.paths.sessionMetaPath(session.id), JSON.stringify(contents, null, 2) + '\n', 'utf8')
  }

  private async restartAdapter(session: Session, project: Project): Promise<SessionRuntimeInfo> {
    const sessionId = session.id
    const adapter = this.adapters[session.engine]
    try {
      if (this.activeTurns.get(sessionId)?.aborted) {
        this.activeTurns.delete(sessionId)
      }
      this.turnWatchdog.endTurn(sessionId)
      await adapter.closeSession(sessionId)
      this.approvalsBySession.delete(sessionId)
      this.pendingUserInputsBySession.delete(sessionId)
      this.assertNotClosing()
      const previousError = this.recoverableErrorsBySession.get(sessionId)
      const savedMeta = this.messageStore.readMeta(sessionId)
      const savedThoughtLevel = savedMeta?.thoughtLevel ?? null
      const savedServiceTier = normalizeSessionServiceTier(savedMeta?.serviceTier)
      const savedReasoningSummary = normalizeSessionReasoningSummary(savedMeta?.reasoningSummary)
      const start = {
        requireResume: true,
        sessionId,
        cwd: project.rootPath,
        mode: session.mode,
        model: session.model,
        thoughtLevel: savedThoughtLevel,
        serviceTier: savedServiceTier,
        reasoningSummary: savedReasoningSummary,
        externalSessionId: session.externalSessionId
      }
      const externalSessionId = await adapter.ensureSession(start, this.createAdapterCallbacks(project, sessionId))
      this.assertNotClosing()
      const latestError = this.recoverableErrorsBySession.get(sessionId)
      if (latestError && latestError !== previousError) throw new Error(latestError.message)
      this.writeRecoveryMeta(this.repo.updateSession(sessionId, {
        externalSessionId, status: 'idle', lastActiveAt: Date.now()
      }))
      this.recoverableErrorsBySession.delete(sessionId)
      this.coldStartInterruptedSessions.delete(sessionId)
      return this.getSessionRuntime(sessionId)
    } catch (err) {
      if (this.dbClosed) throw err
      this.recoverableErrorsBySession.set(sessionId, {
        message: err instanceof Error ? err.message : String(err),
        code: this.recoverableErrorsBySession.get(sessionId)?.code ?? 'unknown',
        recoverable: true,
        occurredAt: Date.now()
      })
      this.writeRecoveryMeta(this.repo.updateSession(sessionId, {
        externalSessionId: session.externalSessionId, status: 'error', lastActiveAt: Date.now()
      }))
      throw err
    }
  }

  getSessionUsageSummary(sessionId: string): SessionUsageSummary {
    return this.repo.getSessionUsageSummary(sessionId)
  }

  listUsageRecords(sessionId?: string): UsageRecord[] {
    return this.repo.listUsageRecords(sessionId)
  }

  async setSessionMode(sessionId: string, mode: UnifiedMode): Promise<Session> {
    this.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    if (this.switchingEngineSessions.has(sessionId)) {
      throw new Error('当前会话正在切换引擎，暂不能切换权限模式。')
    }
    const prev = this.pendingModeUpdates.get(sessionId) ?? Promise.resolve()
    const run = prev
      .catch(() => {})
      .then(() => this.runSetSessionMode(sessionId, mode))
    this.pendingModeUpdates.set(sessionId, run)
    try {
      return await run
    } finally {
      if (this.pendingModeUpdates.get(sessionId) === run) {
        this.pendingModeUpdates.delete(sessionId)
      }
    }
  }

  private async runSetSessionMode(sessionId: string, mode: UnifiedMode): Promise<Session> {
    this.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    if (this.switchingEngineSessions.has(sessionId)) {
      throw new Error('当前会话正在切换引擎，暂不能切换权限模式。')
    }
    const session = this.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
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
      await this.adapters[session.engine].setMode(sessionId, mode)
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
    this.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    if (!this.repo.getSession(sessionId)) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    let updated = this.repo.updateSession(sessionId, { mode })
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
    if (mode === 'turbo') {
      const turn = this.activeTurns.get(sessionId)
      const pendingMap = this.approvalsBySession.get(sessionId)
      if (
        pendingMap &&
        pendingMap.size > 0 &&
        turn?.isRemoteTriggered !== true &&
        turn?.forceApproval !== true
      ) {
        const pendingIds = [...pendingMap.keys()]
        for (const requestId of pendingIds) {
          await this.resolveApproval({ sessionId, requestId, decision: 'allow' })
        }
        const remaining = this.approvalsBySession.get(sessionId)?.size ?? 0
        if (remaining === 0 && !this.activeTurns.has(sessionId)) {
          const latest = this.repo.getSession(sessionId)
          if (latest && (latest.status === 'waiting-approval' || latest.status === 'running')) {
            updated = this.repo.updateSession(sessionId, { status: 'idle' })
          }
        }
      }
    }
    return updated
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
          this.paths.sessionTmpDir(sessionId),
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

  getActiveTurnPolicyContext(sessionId: string): {
    active: boolean
    turnMode?: UnifiedMode
    sessionMode?: UnifiedMode
    forceApproval: boolean
  } {
    const session = this.repo.getSession(sessionId)
    const turn = this.activeTurns.get(sessionId)
    const active = Boolean(turn && !turn.aborted)
    return {
      active,
      turnMode: active ? turn?.mode : undefined,
      sessionMode: session?.mode,
      forceApproval: active ? turn?.forceApproval === true : false
    }
  }

  async steerSession(input: SteerTurnInput): Promise<SteerTurnResult> {
    this.assertNotClosing()
    this.assertSessionAvailable(input.sessionId)
    if (this.switchingEngineSessions.has(input.sessionId)) {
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
    const session = this.repo.getSession(input.sessionId)
    if (!session) {
      return {
        accepted: false,
        reason: 'session-unavailable',
        errorMessage: `Session not found: ${input.sessionId}`
      }
    }
    const adapter = this.adapters[session.engine]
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
      this.messageStore.appendMessage(session.id, partialAssistant)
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
    this.messageStore.appendMessage(session.id, steeredMessage)
    this.turnWatchdog.recordActivity(session.id, '已注入运行中补充指令')
    this.emitSessionEvent(session.id, {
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

  async sendPrompt(
    input: {
      sessionId: string
      text: string
      mode?: UnifiedMode
      model?: string | null
      thoughtLevel?: string | null
      serviceTier?: string | null
      reasoningSummary?: ReasoningSummaryLevel | null
      attachments?: StagedAttachment[]
      rewindFromMessageId?: string
      retryMessageId?: string
    },
    opts?: { isRemoteTriggered?: boolean; forceApproval?: boolean }
  ): Promise<void> {
    return this.executePrompt(input, undefined, opts)
  }

  startPromptAsync(
    input: Parameters<PatchbayCore['sendPrompt']>[0],
    opts?: { isRemoteTriggered?: boolean; forceApproval?: boolean }
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      void this.executePrompt(input, resolve, opts).then(resolve, reject)
    })
  }

  private async executePrompt(
    input: Parameters<PatchbayCore['sendPrompt']>[0],
    onAccepted?: () => void,
    opts?: { isRemoteTriggered?: boolean; forceApproval?: boolean }
  ): Promise<void> {
    this.assertNotClosing()
    this.assertSessionAvailable(input.sessionId)
    if (this.switchingEngineSessions.has(input.sessionId)) {
      throw new Error('当前会话正在切换引擎，请等待切换完成后再发送。')
    }
    if (this.forceStoppingSessions.has(input.sessionId)) {
      throw new Error('当前会话正在强杀进程，请稍候重试。')
    }
    if (this.resumingSessions.has(input.sessionId)) throw new Error('当前会话正在恢复，请等待恢复完成。')
    if (this.compactingSessions.has(input.sessionId)) {
      throw new Error('当前会话正在执行上下文压缩，请等待压缩完成后再发送下一轮指令。')
    }
    if (this.activeTurns.has(input.sessionId)) {
      throw new Error('当前会话已有进行中的回合，请先等待完成或点击停止。')
    }
    const session = this.repo.getSession(input.sessionId)
    if (!session) throw new Error(`Session not found: ${input.sessionId}`)
    const project = this.repo.getProject(session.projectId)
    if (!project) throw new Error(`Project not found: ${session.projectId}`)

    this.validateSessionAttachments(session.id, input.attachments)

    const rewindFromMessageId = input.rewindFromMessageId?.trim() || null
    const retryMessageId = input.retryMessageId?.trim() || null
    if (rewindFromMessageId && retryMessageId) {
      throw new Error('不能同时指定编辑重发节点与原位重试消息。')
    }
    let rewindPrefixMessages: ChatMessage[] | null = null
    let retryPrefixMessages: ChatMessage[] | null = null
    if (rewindFromMessageId) {
      const existingMessages = this.messageStore.readMessages(session.id)
      const rewindIndex = existingMessages.findIndex((m) => m.id === rewindFromMessageId)
      if (rewindIndex < 0) {
        throw new Error('未找到要编辑重发的历史消息，请刷新会话后重试。')
      }
      if (existingMessages[rewindIndex]!.role !== 'user') {
        throw new Error('仅支持从用户消息节点编辑重发。')
      }
      rewindPrefixMessages = existingMessages.slice(0, rewindIndex)
    } else if (retryMessageId) {
      const existingMessages = this.messageStore.readMessages(session.id)
      const trailingMsg = existingMessages[existingMessages.length - 1]
      const prevMsg = existingMessages[existingMessages.length - 2]
      if (trailingMsg && trailingMsg.id === retryMessageId && trailingMsg.role === 'user') {
        retryPrefixMessages = existingMessages.slice(0, -1)
      } else if (
        prevMsg &&
        prevMsg.id === retryMessageId &&
        prevMsg.role === 'user' &&
        trailingMsg &&
        trailingMsg.role === 'assistant'
      ) {
        retryPrefixMessages = existingMessages.slice(0, -2)
      }
    }

    // Register active turn synchronously BEFORE any await to close race window with concurrent send/compact
    const turnBuffer: ActiveTurnBuffer = {
      baselineToken: crypto.randomUUID(),
      aborted: false,
      isRemoteTriggered: opts?.isRemoteTriggered === true,
      forceApproval: opts?.forceApproval === true,
      mode: input.mode ?? session.mode,
      assistantMessageId: crypto.randomUUID(),
      startedAt: Date.now(),
      text: '',
      thinking: '',
      steps: [],
      questions: [],
      toolCalls: [],
      warnings: []
    }
    this.activeTurns.set(session.id, turnBuffer)
    this.coldStartInterruptedSessions.delete(session.id)
    this.turnWatchdog.startTurn(session.id, '正在启动回合')
    const cancelled = () => turnBuffer.aborted || this.activeTurns.get(session.id) !== turnBuffer

    try {
      let effectiveMode = input.mode ?? session.mode
      const effectiveModel = input.model !== undefined ? input.model : session.model
      const initialModeVersion = this.modeVersionBySession.get(session.id) ?? 0
      const newUserMessage: ChatMessage = {
        id: crypto.randomUUID(),
        sessionId: session.id,
        role: 'user',
        content: input.text,
        attachments: input.attachments,
        createdAt: Date.now()
      }

      const autoTagEnabled = this.settings.get().chatBehavior?.autoTagNewSessions !== false
      const isSideChatSession = session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
      const hasVisibleSessionTags = session.tags.some((t) => t !== SIDE_CHAT_INTERNAL_TAG)
      const isEligibleFirstUserTurnForAutoTag =
        autoTagEnabled &&
        rewindPrefixMessages === null &&
        !isSideChatSession &&
        !hasVisibleSessionTags &&
        this.messageStore.readMessages(session.id).every((m) => m.role !== 'user')

      let resolvedPrompt: { promptText: string; injected: boolean }
      if (rewindPrefixMessages !== null) {
        try {
          await this.adapters[session.engine].closeSession(session.id)
        } catch {
          // Ignore cleanup errors when retiring an idle adapter session before rewind
        }
        if (cancelled()) return
        this.approvalsBySession.delete(session.id)
        this.pendingUserInputsBySession.delete(session.id)
        this.recoverableErrorsBySession.delete(session.id)
        const resetSession = this.repo.updateSession(session.id, {
          externalSessionId: null,
          status: 'running',
          unread: false,
          lastActiveAt: Date.now()
        })
        const hasPriorDialogue = rewindPrefixMessages.some(
          (m) => m.role === 'user' || m.role === 'assistant' || m.role === 'checkpoint'
        )
        if (hasPriorDialogue) {
          this.messageStore.writeMeta(resetSession)
          resolvedPrompt = {
            promptText: this.handoffPack.buildRewindPromptForPrefix({
              projectName: project.name,
              projectRootPath: project.rootPath,
              session: resetSession,
              prefixMessages: rewindPrefixMessages,
              userPrompt: input.text
            }),
            injected: false
          }
        } else {
          this.messageStore.writeMeta(
            resetSession,
            resetSession.handoffPath ? { handoffInjected: false } : undefined
          )
          resolvedPrompt = this.handoffPack.resolveFirstTurnPrompt(resetSession, input.text)
        }
        this.messageStore.saveMessages(session.id, [...rewindPrefixMessages, newUserMessage])
        this.emitSessionEvent(session.id, { type: 'session.meta', messagesRewound: true })
      } else {
        // Resolve first-turn switch-engine handoff injection BEFORE appending the user message
        resolvedPrompt = this.handoffPack.resolveFirstTurnPrompt(session, input.text)

        // Persist clean user message immediately (replacing trailing unanswered user bubble on retry)
        if (retryPrefixMessages !== null) {
          this.messageStore.saveMessages(session.id, [...retryPrefixMessages, newUserMessage])
        } else {
          this.messageStore.appendMessage(session.id, newUserMessage)
        }
      }

      // Auto-derive a concise local title & curated type tag from the first user prompt
      const derivedTitle = isDefaultSessionTitle(session.title)
        ? deriveSessionTitleFromPrompt(input.text)
        : null
      const derivedTag = isEligibleFirstUserTurnForAutoTag
        ? deriveSessionTagFromPrompt(input.text)
        : null
      if (derivedTitle || derivedTag) {
        const nextTags = derivedTag
          ? [...new Set([...session.tags, derivedTag])]
          : undefined
        const patchedSession = this.repo.updateSession(session.id, {
          ...(derivedTitle ? { title: derivedTitle } : {}),
          ...(nextTags ? { tags: nextTags } : {})
        })
        this.messageStore.writeMeta(patchedSession)
        this.emitSessionEvent(session.id, {
          type: 'session.meta',
          ...(derivedTitle ? { title: derivedTitle } : {}),
          ...(nextTags ? { tags: patchedSession.tags } : {})
        })
      }

      if (onAccepted) {
        this.repo.updateSession(session.id, { status: 'running', unread: false, lastActiveAt: Date.now() })
        this.clearSessionSnoozeIfActive(session.id, true)
        onAccepted()
      } else {
        this.clearSessionSnoozeIfActive(session.id, true)
      }
      while (this.pendingModeUpdates.has(session.id)) {
        await this.pendingModeUpdates.get(session.id)?.catch(() => {})
        if (cancelled()) return
      }
      if ((this.modeVersionBySession.get(session.id) ?? 0) !== initialModeVersion) {
        const refreshedBeforeMode = this.repo.getSession(session.id)
        if (!refreshedBeforeMode) return
        effectiveMode = refreshedBeforeMode.mode
      } else if (effectiveMode !== session.mode) {
        await this.adapters[session.engine].setMode(session.id, effectiveMode)
        if (cancelled()) return
      }

      await this.closingBaselines.get(session.id)?.promise
      if (cancelled()) return
      const turnAdapter = this.adapters[session.engine]
      const requireToolEvidence =
        turnAdapter instanceof AgyAcpAdapter || turnAdapter instanceof CodexAppServerAdapter
      await this.turnBaselines.begin(session.id, project, cancelled, {
        requireToolEvidence,
        turnToken: turnBuffer.baselineToken
      })
      this.assertNotClosing()
      if (cancelled()) return

      // Wait for any in-flight setSessionMode to commit to SQLite before reading latest mode
      while (this.pendingModeUpdates.has(session.id)) {
        await this.pendingModeUpdates.get(session.id)?.catch(() => {})
        if (cancelled()) return
      }

      // Re-verify mode version after async baseline capture so a concurrent mode change is
      // adopted seamlessly before launching the turn instead of aborting or clobbering it.
      const latestSession = this.repo.getSession(session.id)
      if (!latestSession) return
      const currentModeVersion = this.modeVersionBySession.get(session.id) ?? 0
      if (currentModeVersion !== initialModeVersion) {
        effectiveMode = latestSession.mode
      }
      turnBuffer.mode = effectiveMode

      const updatedSession = this.repo.updateSession(session.id, {
        mode: effectiveMode,
        model: effectiveModel,
        status: 'running',
        unread: false,
        lastActiveAt: Date.now()
      })
      const parsedModelSpec = parseModelEffortSpec(effectiveModel)
      const persistedMeta = this.messageStore.readMeta(session.id)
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
      this.messageStore.writeMeta(
        updatedSession,
        Object.keys(promptMetaPatch).length > 0 ? promptMetaPatch : undefined
      )

      const adapter = this.adapters[session.engine]
      const callbacks = this.createAdapterCallbacks(project, session.id, turnBuffer)

      // Apply session Always-on Skill uniformly and idempotently across all entry points (remote, switch-engine, host MCP, desktop)
      const pinnedSkill = this.getSessionPinnedSkill(session.id)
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
          cwd: project.rootPath,
          text: outboundPromptText,
          mode: effectiveMode,
          model: effectiveModel,
          thoughtLevel: effectiveThoughtLevel,
          serviceTier: effectiveServiceTier,
          reasoningSummary: effectiveReasoningSummary,
          attachments: input.attachments,
          externalSessionId: updatedSession.externalSessionId,
          forceApproval: turnBuffer.isRemoteTriggered || turnBuffer.forceApproval
        },
        callbacks
      )

      const closingEntry = this.closingBaselines.get(session.id)
      if (closingEntry && (!closingEntry.turnToken || closingEntry.turnToken === turnBuffer.baselineToken)) {
        await closingEntry.promise
      }
      if (turnBuffer.aborted || this.dbClosed || !this.repo.getSession(session.id)) return
      if (this.recoverableErrorsBySession.get(session.id) === previousError) {
        this.recoverableErrorsBySession.delete(session.id)
      }
      if (resolvedPrompt.injected) {
        this.handoffPack.markHandoffInjected(session.id)
      }
    } catch (err) {
      if (turnBuffer.aborted) return
      if (onAccepted && !turnBuffer.errorEmitted && this.activeTurns.get(session.id) === turnBuffer) {
        this.emitSessionEvent(session.id, { type: 'error', fatal: false, message: err instanceof Error ? err.message : String(err) })
      }
      // A crash event may already have retired this turn and started a recovery.
      if (this.activeTurns.get(session.id) === turnBuffer) {
        this.activeTurns.delete(session.id)
        this.turnWatchdog.endTurn(session.id)
        this.finalizeTurnBaselines(session.id, {
          interrupted: true,
          turnToken: turnBuffer.baselineToken
        })
        if (!this.dbClosed && this.repo.getSession(session.id)) {
          this.messageStore.writeMeta(this.repo.updateSession(session.id, {
            status: 'error', lastActiveAt: Date.now()
          }))
        }
      }
      throw err
    } finally {
      turnBuffer.settled = true
      if (turnBuffer.aborted && this.activeTurns.get(session.id) === turnBuffer) {
        this.activeTurns.delete(session.id)
        this.turnWatchdog.endTurn(session.id)
      }
      if (this.activeTurns.get(session.id) !== turnBuffer) {
        this.finalizeTurnBaselines(session.id, {
          interrupted: Boolean(turnBuffer.aborted || turnBuffer.errorEmitted),
          turnToken: turnBuffer.baselineToken
        })
      }
    }
  }

  async respondApproval(input: {
    sessionId: string
    requestId: string
    decision: 'allow' | 'deny'
  }): Promise<void> {
    return this.resolveApproval(input)
  }

  respondApprovalFromRemote(input: Parameters<PatchbayCore['respondApproval']>[0], deviceId: string): Promise<void> {
    return this.resolveApproval(input, deviceId)
  }

  private async resolveApproval(input: Parameters<PatchbayCore['respondApproval']>[0], deviceId?: string): Promise<void> {
    const session = this.repo.getSession(input.sessionId)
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
        throw new Error('该审批已由' + actor +
          '以「' + (previous.decision === 'allow' ? '放行' : '拒绝') + '」处理。')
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
      this.repo.updateSession(input.sessionId, {
        status: hasPendingUserInput ? 'waiting-input' : 'running'
      })
      if (!hasPendingUserInput) {
        this.turnWatchdog.resumeFromApproval(input.sessionId, '审批已处理，等待继续响应')
      }
    }
    const resolvedBy = deviceId === undefined ? 'local' : 'remote'
    const resolvedAt = Date.now()
    const event = { type: 'approval.resolved', requestId: input.requestId, decision, resolvedBy,
      ...(deviceId === undefined ? {} : { deviceId }), resolvedAt } as const
    const completion = Promise.resolve().then(async () => {
      await this.adapters[session.engine].respondApproval(input.sessionId, input.requestId, decision)
      this.emitSessionEvent(input.sessionId, event)
    })
    this.resolvedApprovals.set(key, { sessionId: input.sessionId, decision, resolvedBy, deviceId, resolvedAt, completion })
    if (this.resolvedApprovals.size > 500) this.resolvedApprovals.delete(this.resolvedApprovals.keys().next().value!)
    await completion
    if (blocked) throw new Error(readOnlyError)
  }

  async respondUserInput(input: {
    sessionId: string
    requestId: string
    answers: Record<string, string[]>
  }): Promise<void> {
    const session = this.repo.getSession(input.sessionId)
    if (!session) return
    const adapter = this.adapters[session.engine]
    if (!adapter.respondUserInput) return
    await adapter.respondUserInput(input.sessionId, input.requestId, input.answers)
    if (this.pendingUserInputsBySession.get(input.sessionId) === input.requestId) {
      this.pendingUserInputsBySession.delete(input.sessionId)
      const pendingApprovals = this.approvalsBySession.get(input.sessionId)
      if (!pendingApprovals || pendingApprovals.size === 0) {
        if (this.activeTurns.has(input.sessionId) && this.repo.getSession(input.sessionId)) {
          this.repo.updateSession(input.sessionId, { status: 'running' })
        }
        this.turnWatchdog.resumeFromApproval(input.sessionId, '已提交问题回答，等待继续响应')
      }
    }
  }

  // ---------------- Session & Project Approval Whitelist Rules (P7.5) ----------------

  private getProjectApprovalRules(projectId: string): ApprovalRule[] {
    const map = this.settings.get().approvalRulesByProject ?? {}
    return map[projectId] ? structuredClone(map[projectId]) : []
  }

  listSessionApprovalRules(sessionId: string): ApprovalRule[] {
    const list = this.sessionApprovalRules.get(sessionId)
    return list ? structuredClone(list) : []
  }

  listApprovalAuditLogs(limit = 100): ApprovalAuditEntry[] {
    return this.approvalAudit.list(limit)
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
      const session = this.repo.getSession(sid)
      if (!session) throw new Error(`Session not found: ${sid}`)
      resolvedSessionId = session.id
      resolvedProjectId = session.projectId
      projectRootPath = this.repo.getProject(session.projectId)?.rootPath ?? null
    } else {
      let pid = input.projectId?.trim()
      if (!pid && input.sessionId?.trim()) {
        pid = this.repo.getSession(input.sessionId.trim())?.projectId
      }
      if (!pid) throw new Error('添加项目级审批规则必须提供 projectId')
      const project = this.repo.getProject(pid)
      if (!project) throw new Error(`Project not found: ${pid}`)
      resolvedProjectId = project.id
      projectRootPath = project.rootPath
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
    const currentMap = this.settings.get().approvalRulesByProject ?? {}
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
    this.updateSettings({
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
      const currentMap = this.settings.get().approvalRulesByProject ?? {}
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
        this.updateSettings({ approvalRulesByProject: nextMap })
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
        this.updateSettings({ approvalRulesByProject: nextMap })
      }
    }
  }

  private clearPendingApprovalsForSession(sessionId: string): void {
    const pendingApprovals = this.approvalsBySession.get(sessionId)
    if (!pendingApprovals || pendingApprovals.size === 0) return
    const requestIds = [...pendingApprovals.keys()]
    this.approvalsBySession.delete(sessionId)
    const resolvedAt = this.nowFn()
    for (const requestId of requestIds) {
      const key = JSON.stringify([sessionId, requestId])
      if (!this.resolvedApprovals.has(key)) {
        this.resolvedApprovals.set(key, {
          sessionId,
          decision: 'deny',
          resolvedBy: 'server',
          resolvedAt,
          completion: Promise.resolve()
        })
        if (this.resolvedApprovals.size > 500) {
          this.resolvedApprovals.delete(this.resolvedApprovals.keys().next().value!)
        }
      }
      if (!this.dbClosed) {
        this.emitSessionEvent(sessionId, {
          type: 'approval.resolved',
          requestId,
          decision: 'deny',
          resolvedBy: 'server',
          resolvedAt
        })
      }
    }
  }

  private finalizeTurnOnce(
    project: Project | null,
    sessionId: string,
    turn: ActiveTurnBuffer | undefined,
    stopReason: string,
    turnId: string,
    eventUsage?: UnifiedUsage
  ): boolean {
    if (turn?.finalized) return false
    if (turn) turn.finalized = true

    const session = this.repo.getSession(sessionId)
    const durationMs = turn ? Date.now() - turn.startedAt : null
    const usage = eventUsage ?? turn?.latestUsage

    if (turn) {
      const hasPartialOutput =
        turn.text.length > 0 ||
        turn.thinking.length > 0 ||
        turn.steps.length > 0 ||
        turn.questions.length > 0 ||
        turn.toolCalls.length > 0 ||
        turn.warnings.length > 0
      const stopLower = stopReason.toLowerCase()
      const isCancelled =
        stopLower === 'cancelled' || stopLower === 'canceled' || stopLower === 'interrupted'
      if (session && (!isCancelled || hasPartialOutput)) {
        const warnings = isCancelled && !turn.warnings.some((w) => w.includes('已中止'))
          ? [...turn.warnings, '本回合已被用户中止，已保留已生成的部分内容。']
          : turn.warnings
        const persistedTurnId =
          turn.externalTurnId ??
          (turnId && turnId !== turn.assistantMessageId ? turnId : undefined)
        this.messageStore.appendMessage(sessionId, {
          id: turn.assistantMessageId,
          sessionId,
          role: 'assistant',
          content: turn.text,
          thinking: turn.thinking || undefined,
          steps: turn.steps.length > 0 ? turn.steps : undefined,
          stepsExplanation: turn.steps.length > 0 ? turn.stepsExplanation : undefined,
          questions: turn.questions.length > 0 ? turn.questions : undefined,
          toolCalls: turn.toolCalls.length > 0 ? turn.toolCalls : undefined,
          warnings: warnings.length > 0 ? warnings : undefined,
          usage,
          durationMs: durationMs ?? undefined,
          ...(persistedTurnId ? { turnId: persistedTurnId } : {}),
          createdAt: Date.now()
        })
      }
      if (this.activeTurns.get(sessionId) === turn && (turn.settled || !turn.aborted)) {
        this.activeTurns.delete(sessionId)
      }
    }

    if (session && usage && project) {
      this.repo.insertUsageRecord({
        sessionId: session.id,
        projectId: project.id,
        engine: session.engine,
        model: session.model,
        turnId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedReadTokens: usage.cachedReadTokens,
        cachedWriteTokens: usage.cachedWriteTokens,
        reasoningTokens: usage.reasoningTokens,
        totalTokens: usage.totalTokens,
        contextUsed: usage.contextUsed ?? null,
        contextWindow: usage.contextWindow ?? null,
        durationMs
      })
    }
    return true
  }

  async abortTurn(sessionId: string): Promise<void> {
    if (this.dbClosed) return
    const existingAbort = this.abortingTurns.get(sessionId)
    if (existingAbort) return existingAbort
    const session = this.repo.getSession(sessionId)
    if (!session) return

    const task = (async () => {
      this.pendingUserInputsBySession.delete(sessionId)
      this.clearPendingApprovalsForSession(sessionId)
      this.turnWatchdog.endTurn(sessionId)
      const project = this.repo.getProject(session.projectId) ?? null
      const turn = this.activeTurns.get(sessionId)
      if (turn) {
        turn.aborted = true
      }
      const turnToken = turn?.baselineToken
      if (turnToken) {
        this.turnBaselines.markInterrupted(sessionId, turnToken)
      }
      const preAbortDiscover = turnToken
        ? Promise.resolve(
            this.turnBaselines.discover(sessionId, { allowUnverifiedFallback: true, turnToken })
          ).catch(() => {})
        : Promise.resolve()
      try {
        await this.adapters[session.engine].abortTurn(sessionId)
      } finally {
        await preAbortDiscover
        if (turnToken) {
          await this.finalizeTurnBaselines(sessionId, {
            interrupted: true,
            turnToken
          }).catch(() => {})
        }
        if (turn) {
          const didFinalize = this.finalizeTurnOnce(
            project,
            sessionId,
            turn,
            'cancelled',
            turn.assistantMessageId,
            turn.latestUsage
          )
          if (turn.settled && this.activeTurns.get(sessionId) === turn) {
            this.activeTurns.delete(sessionId)
          }
          if (didFinalize && !this.dbClosed) {
            this.emitSessionEvent(sessionId, {
              type: 'turn.completed',
              turnId: turn.assistantMessageId,
              stopReason: 'cancelled',
              usage: turn.latestUsage
            })
          }
        }
        if (
          !this.dbClosed &&
          this.repo.getSession(sessionId) &&
          !this.recoverableErrorsBySession.has(sessionId) &&
          (!this.activeTurns.has(sessionId) || this.activeTurns.get(sessionId) === turn)
        ) {
          this.repo.updateSession(sessionId, { status: 'idle', lastActiveAt: Date.now() })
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
    }
  }

  /**
   * Hard-kill fallback distinct from soft `abortTurn`:
   * terminates the underlying CLI process tree (`closeSession`), clears in-memory run locks,
   * pending approvals & compacting locks, and emits `force-stopped` completion so desktop & remote
   * clients release UI locks and pause follow-up queues immediately.
   */
  async forceStopSession(sessionId: string): Promise<void> {
    if (this.dbClosed) return
    const existingStop = this.forceStoppingSessions.get(sessionId)
    if (existingStop) return existingStop
    const session = this.repo.getSession(sessionId)
    if (!session) return
    const project = this.repo.getProject(session.projectId) ?? null

    const task = (async () => {
      this.pendingUserInputsBySession.delete(sessionId)
      this.turnWatchdog.endTurn(sessionId)
      this.recoverableErrorsBySession.delete(sessionId)

      // Resolve and clear any lingering approval prompts immediately
      this.clearPendingApprovalsForSession(sessionId)

      const turn = this.activeTurns.get(sessionId)
      if (turn) {
        turn.aborted = true
        turn.settled = true
      }
      const turnToken = turn?.baselineToken
      const compactingTask = this.compactingSessions.get(sessionId)
      if (turnToken) {
        this.turnBaselines.markInterrupted(sessionId, turnToken)
      }

      const preStopDiscover = turnToken
        ? Promise.resolve(
            this.turnBaselines.discover(sessionId, { allowUnverifiedFallback: true, turnToken })
          ).catch(() => {})
        : Promise.resolve()

      try {
        await this.adapters[session.engine].closeSession(sessionId)
      } catch {
        // Force Stop continues cleaning up host locks even if the child process already exited
      } finally {
        await preStopDiscover
        if (turnToken) {
          await this.finalizeTurnBaselines(sessionId, {
            interrupted: true,
            turnToken
          }).catch(() => {})
        }
        if (turn) {
          this.finalizeTurnOnce(
            project,
            sessionId,
            turn,
            'force-stopped',
            turn.assistantMessageId,
            turn.latestUsage
          )
          if (this.activeTurns.get(sessionId) === turn) {
            this.activeTurns.delete(sessionId)
          }
        }
        if (compactingTask && this.compactingSessions.get(sessionId) === compactingTask) {
          this.compactingSessions.delete(sessionId)
        }
        if (!this.dbClosed) {
          const noNewerActiveTurn =
            !this.activeTurns.has(sessionId) || (turn !== undefined && this.activeTurns.get(sessionId) === turn)
          if (noNewerActiveTurn) {
            this.emitSessionEvent(sessionId, {
              type: 'warning',
              message:
                '已强杀会话底层进程树（Force Stop），运行锁已释放且追问队列已暂停；可继续发送新消息或 Resume 重建进程。'
            })
            this.emitSessionEvent(sessionId, {
              type: 'turn.completed',
              turnId: turn?.assistantMessageId ?? crypto.randomUUID(),
              stopReason: 'force-stopped',
              usage: turn?.latestUsage
            })
            if (this.repo.getSession(sessionId)) {
              this.repo.updateSession(sessionId, { status: 'idle', lastActiveAt: this.nowFn() })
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
    this.assertNotClosing()
    this.assertSessionAvailable(sessionId)
    if (this.switchingEngineSessions.has(sessionId)) {
      throw new Error('当前会话正在切换引擎，请等待完成后再执行压缩。')
    }
    if (this.forceStoppingSessions.has(sessionId)) {
      throw new Error('当前会话正在强杀进程，请等待完成后再执行压缩。')
    }
    if (this.resumingSessions.has(sessionId)) throw new Error('当前会话正在恢复，请等待恢复后再执行压缩。')
    if (this.activeTurns.has(sessionId)) {
      throw new Error('当前会话有进行中的回合，请等待回合结束后再执行压缩。')
    }
    const existingCompact = this.compactingSessions.get(sessionId)
    if (existingCompact) return existingCompact
    const task = this.runCompact(sessionId, reason)
    this.compactingSessions.set(sessionId, task)
    try {
      await task
    } finally {
      if (this.compactingSessions.get(sessionId) === task) {
        this.compactingSessions.delete(sessionId)
      }
    }
  }

  private async runCompact(sessionId: string, reason: string): Promise<void> {
    if (this.dbClosed || this.disposePromise || this.deletingSessions.has(sessionId)) return
    const session = this.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    if (this.deletingProjects.has(session.projectId)) return
    const project = this.repo.getProject(session.projectId)
    if (!project) throw new Error(`Project not found: ${session.projectId}`)

    const messages = this.messageStore.readMessages(sessionId)
    const changedFiles = this.diff.listSessionDiffs(sessionId, project.rootPath).map((b) => b.relPath)
    const checkpoint = this.autoCompact.writeCheckpoint({
      session,
      messages,
      triggerReason: reason,
      changedFiles
    })

    // Persist Checkpoint card into conversation history
    this.messageStore.appendMessage(sessionId, {
      id: crypto.randomUUID(),
      sessionId,
      role: 'checkpoint',
      content: checkpoint.summaryMarkdown,
      checkpoint,
      createdAt: checkpoint.createdAt
    })

    this.emitSessionEvent(sessionId, {
      type: 'checkpoint.created',
      checkpointId: checkpoint.checkpointId,
      filePath: checkpoint.filePath,
      summaryMarkdown: checkpoint.summaryMarkdown,
      triggerReason: checkpoint.triggerReason,
      createdAt: checkpoint.createdAt
    })

    const callbacks = this.createAdapterCallbacks(project, sessionId)
    try {
      if (this.deletingSessions.has(sessionId) || this.deletingProjects.has(session.projectId)) return
      const compactRes = await this.adapters[session.engine].compactSession(
        sessionId,
        checkpoint.summaryMarkdown,
        callbacks
      )
      if (this.deletingSessions.has(sessionId) || this.deletingProjects.has(session.projectId) || this.dbClosed) {
        await this.adapters[session.engine].closeSession(sessionId)
        return
      }
      if (compactRes.newExternalSessionId && this.repo.getSession(sessionId)) {
        this.repo.updateSession(sessionId, {
          externalSessionId: compactRes.newExternalSessionId
        })
      }
    } catch (err) {
      if (this.deletingSessions.has(sessionId) || this.deletingProjects.has(session.projectId) || this.dbClosed) {
        return
      }
      this.emitSessionEvent(sessionId, {
        type: 'warning',
        message: `底层压缩调用失败（Checkpoint 已安全落盘）：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    }
  }

  stageImageAttachment(input: {
    sessionId: string
    fileName: string
    mimeType: string
    base64Data: string
  }): StagedAttachment {
    if (!input || typeof input.sessionId !== 'string' || !this.repo.getSession(input.sessionId)) {
      throw new Error(`Session not found: ${input?.sessionId}`)
    }
    return this.files.stageImageAttachment(input)
  }

  readSessionAttachment(input: {
    sessionId: string
    absPath: string
    mimeType?: string
  }): { dataUrl: string; mimeType: string; size: number } | null {
    if (!input || typeof input.sessionId !== 'string' || typeof input.absPath !== 'string') {
      return null
    }
    const session = this.repo.getSession(input.sessionId)
    if (!session) return null
    return this.files.readSessionAttachment(input)
  }

  exportSessionMarkdown(
    sessionId: string,
    options: MarkdownExportOptions
  ): MarkdownExportResult {
    const session = this.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    const project = this.repo.getProject(session.projectId)
    if (!project) throw new Error(`Project not found: ${session.projectId}`)
    const messages = this.messageStore.readMessages(sessionId)
    const usageSummary = this.repo.getSessionUsageSummary(sessionId)
    return formatSessionMarkdown({ project, session, messages, usageSummary, options })
  }

  // ---------------- Files & Link Interception ----------------

  private requireProject(projectId: string): Project {
    if (this.deletingProjects.has(projectId)) throw new Error('项目正在删除')
    const p = this.repo.getProject(projectId)
    if (!p) throw new Error(`Project not found: ${projectId}`)
    return p
  }

  listDirectory(projectId: string, relDir = ''): FileTreeEntry[] {
    return this.files.listDirectory(this.requireProject(projectId).rootPath, relDir)
  }

  readProjectFile(projectId: string, relPath: string): FileContentResult {
    return this.files.readFile(this.requireProject(projectId).rootPath, relPath)
  }

  searchProjectFiles(
    projectId: string,
    query: string,
    limit = 40,
    options?: { includeDirectories?: boolean }
  ): FileSearchMatch[] {
    return this.files.searchFiles(this.requireProject(projectId).rootPath, query, limit, options)
  }

  resolveWorkspaceLink(projectId: string, rawHref: string) {
    return this.files.resolveLink(this.requireProject(projectId).rootPath, rawHref)
  }

  readExternalFile(rawHref: string): ExternalFileContentResult {
    return this.files.readExternalFile(rawHref)
  }

  // ---------------- Full-File Inline Diff & Baseline ----------------

  private finalizeTurnBaselines(
    sessionId: string,
    opts?: { interrupted?: boolean; turnToken?: string }
  ): Promise<void> {
    if (this.dbClosed || this.disposePromise) {
      return Promise.resolve()
    }
    const turnToken = opts?.turnToken
    const existing = this.closingBaselines.get(sessionId)
    if (turnToken !== undefined) {
      const matchesExisting = existing !== undefined && existing.turnToken === turnToken
      if (!matchesExisting && !this.turnBaselines.hasActiveTurnToken(sessionId, turnToken)) {
        // Delayed cleanup from an earlier turn that was already finalized or replaced by a newer turn.
        return Promise.resolve()
      }
    }
    if (opts?.interrupted) {
      this.turnBaselines.markInterrupted(sessionId, turnToken)
    }
    if (existing && (turnToken === undefined || existing.turnToken === turnToken)) {
      if (!opts?.interrupted) return existing.promise
      const entry: { turnToken?: string; promise: Promise<void> } = {
        turnToken: existing.turnToken ?? turnToken,
        promise: Promise.resolve()
      }
      entry.promise = existing.promise
        .catch(() => {})
        .then(() => {
          if (this.dbClosed || this.disposePromise) return
          return this.turnBaselines.discover(sessionId, {
            allowUnverifiedFallback: true,
            turnToken: entry.turnToken
          })
        })
        .finally(() => {
          if (this.closingBaselines.get(sessionId) === entry) {
            this.closingBaselines.delete(sessionId)
            this.turnBaselines.end(sessionId, entry.turnToken)
          }
        })
      this.closingBaselines.set(sessionId, entry)
      void entry.promise.catch(() => {})
      return entry.promise
    }
    const entry: { turnToken?: string; promise: Promise<void> } = {
      turnToken,
      promise: Promise.resolve()
    }
    entry.promise = Promise.resolve()
      .then(() => {
        if (this.dbClosed || this.disposePromise) return
        return this.turnBaselines.discover(sessionId, {
          allowUnverifiedFallback: Boolean(opts?.interrupted),
          turnToken
        })
      })
      .finally(() => {
        if (this.closingBaselines.get(sessionId) === entry) {
          this.closingBaselines.delete(sessionId)
          this.turnBaselines.end(sessionId, turnToken)
        }
      })
    this.closingBaselines.set(sessionId, entry)
    void entry.promise.catch(() => {})
    return entry.promise
  }

  listSessionDiffs(sessionId: string): FileDiffSummary[] | Promise<FileDiffSummary[]> {
    const session = this.repo.getSession(sessionId)
    if (!session) return []
    const project = this.repo.getProject(session.projectId)
    if (!project) return []
    const pending = this.closingBaselines.get(sessionId)?.promise ?? this.turnBaselines.discover(sessionId)
    const list = () => (!this.dbClosed && this.repo.getSession(sessionId)) ? this.diff.listSessionDiffs(sessionId, project.rootPath) : []
    return pending ? pending.then(list) : list()
  }

  async getFileDiff(
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource; maxFullBytes?: number }
  ): Promise<FileDiffView> {
    const project = this.requireProject(projectId)
    if (opts.sessionId) {
      const session = this.repo.getSession(opts.sessionId)
      if (!session || session.projectId !== projectId) {
        throw new Error(
          `跨项目读取 Diff 已拦截：会话 ${opts.sessionId} 不属于项目 ${projectId}`
        )
      }
    }
    return this.diff.getFileDiff(project.rootPath, relPath, {
      sessionId: opts.sessionId,
      source: opts.source,
      maxFullBytes: opts.maxFullBytes,
      vcsKind: project.vcsType
    })
  }

  captureBaseline(sessionId: string, relPath: string): void {
    const session = this.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    const project = this.requireProject(session.projectId)
    this.diff.captureBaseline(sessionId, project.rootPath, relPath)
  }

  private requireSessionAndOwnedProject(
    sessionId: string,
    expectedProjectId?: string
  ): { session: Session; project: Project } {
    const session = this.repo.getSession(sessionId)
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    if (expectedProjectId && session.projectId !== expectedProjectId) {
      throw new Error(
        `跨项目操作已拦截：会话 ${sessionId} 归属项目 ${session.projectId}，与当前工作台项目 ${expectedProjectId} 不一致`
      )
    }
    const project = this.requireProject(session.projectId)
    return { session, project }
  }

  async acceptDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult> {
    const { project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    return this.diff.acceptHunk(
      sessionId,
      project.rootPath,
      relPath,
      hunkIndex,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async revertDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult> {
    const { project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    return this.diff.revertHunk(
      sessionId,
      project.rootPath,
      relPath,
      hunkIndex,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async acceptAllDiff(
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult> {
    const { project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    return this.diff.acceptAll(
      sessionId,
      project.rootPath,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async revertAllDiff(
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult> {
    const { project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    return this.diff.revertAll(
      sessionId,
      project.rootPath,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async undoDiffAction(
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string }
  ): Promise<DiffMutationResult> {
    const { project } = this.requireSessionAndOwnedProject(sessionId, opts?.expectedProjectId)
    return this.diff.undoAction(
      sessionId,
      project.rootPath,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedUndoId
    )
  }

  async revertVcsDiffHunk(
    projectId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult> {
    const project = this.requireProject(projectId)
    return this.diff.revertVcsHunk(
      project.rootPath,
      relPath,
      hunkIndex,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async revertAllVcsDiff(
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult> {
    const project = this.requireProject(projectId)
    return this.diff.revertAllVcs(
      project.rootPath,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedHunkId
    )
  }

  async undoVcsDiffAction(
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string }
  ): Promise<DiffMutationResult> {
    const project = this.requireProject(projectId)
    return this.diff.undoVcsAction(
      project.rootPath,
      relPath,
      project.vcsType,
      opts?.expectedDiskSha256,
      opts?.expectedBaselineSha256,
      opts?.expectedUndoId
    )
  }

  // ---------------- Unified VCS (Git & SVN) ----------------

  getVcsKind(projectId: string): VcsKind {
    const project = this.requireProject(projectId)
    const detected = this.vcs.detectKind(project.rootPath)
    if (detected !== project.vcsType) {
      this.repo.updateProject(projectId, { vcsType: detected })
    }
    return detected
  }

  async getVcsStatus(projectId: string): Promise<VcsFileStatus[]> {
    const project = this.requireProject(projectId)
    return this.vcs.getStatus(project.rootPath, project.vcsType)
  }

  async getVcsBranch(projectId: string): Promise<string | null> {
    const project = this.requireProject(projectId)
    return this.vcs.getBranch(project.rootPath, project.vcsType)
  }

  async getVcsLog(
    projectId: string,
    opts: { limit: number; filePath?: string; offset?: number }
  ): Promise<VcsCommit[]> {
    const project = this.requireProject(projectId)
    return this.vcs.getLog(project.rootPath, opts, project.vcsType)
  }

  async getVcsCommitDiff(projectId: string, rev: string): Promise<VcsFileDiff[]> {
    const project = this.requireProject(projectId)
    return this.vcs.getCommitDiff(project.rootPath, rev, project.vcsType)
  }

  async getVcsBlame(projectId: string, relPath: string): Promise<VcsBlameLine[]> {
    const project = this.requireProject(projectId)
    return this.vcs.getBlame(project.rootPath, relPath, project.vcsType)
  }

  async vcsRevertFiles(
    projectId: string,
    relPaths: string[],
    sessionId?: string | null
  ): Promise<VcsDiscardResult[]> {
    const project = this.requireProject(projectId)
    try {
      return await this.vcs.safeRevertFiles(project.rootPath, relPaths, sessionId, project.vcsType)
    } catch (err) {
      const backups = (err as { backups?: VcsDiscardResult[] }).backups
      if (!backups?.length) throw err
      return backups.map(b => ({ ...b, rollbackError: String(err) }))
    }
  }

  vcsRestoreTrash(projectId: string, relPath: string, trashPath: string): void | Promise<void> {
    const project = this.requireProject(projectId)
    return this.vcs.restoreFromTrash(project.rootPath, relPath, trashPath)
  }

  async vcsCommit(projectId: string, relPaths: string[], message: string): Promise<string> {
    const project = this.requireProject(projectId)
    return this.vcs.commit(project.rootPath, relPaths, message, project.vcsType)
  }

  // ---------------- Persistent Terminals (Project-Scoped) ----------------

  listTerminals(projectId: string): TerminalTabInfo[] {
    return this.terminals.listByProject(projectId)
  }

  createTerminal(projectId: string, title?: string): TerminalTabInfo {
    const project = this.requireProject(projectId)
    const shellPreset = this.settings.get().workbench?.terminalShell ?? 'auto'
    return this.terminals.create(projectId, project.rootPath, title, shellPreset)
  }

  writeTerminal(terminalId: string, data: string): void {
    this.terminals.write(terminalId, data)
  }

  resizeTerminal(terminalId: string, cols: number, rows: number): void {
    this.terminals.resize(terminalId, cols, rows)
  }

  closeTerminal(terminalId: string): void {
    this.terminals.close(terminalId)
  }

  // ---------------- TTL & Cache ----------------

  getCacheStats(): CacheStats {
    return this.ttl.getCacheStats(this.settings.get().ttl)
  }

  runTtlCleanup(options?: { forceTmpAndTrash?: boolean }): TtlCleanupResult {
    const activeSessionIds = new Set<string>([
      ...this.activeTurns.keys(),
      ...this.compactingSessions.keys(),
      ...this.resumingSessions.keys(),
      ...this.forceStoppingSessions.keys(),
      ...this.abortingTurns.keys(),
      ...this.switchingEngineSessions.values()
    ])
    for (const [sid, map] of this.approvalsBySession.entries()) {
      if (map.size > 0) activeSessionIds.add(sid)
    }
    for (const sid of this.pendingUserInputsBySession.keys()) {
      activeSessionIds.add(sid)
    }
    return this.ttl.runCleanup(this.settings.get().ttl, {
      ...options,
      activeSessionIds
    })
  }

  // ---------------- Session Handoffs & Engine Switch ----------------

  listSessionHandoffs(sessionId: string): HandoffFileMeta[] {
    if (!this.repo.getSession(sessionId)) {
      return []
    }
    return this.handoffs.list(sessionId)
  }

  readSessionHandoff(sessionId: string, fileName: string): HandoffFileContent {
    if (!this.repo.getSession(sessionId)) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    return this.handoffs.read(sessionId, fileName)
  }

  // ---------------- Session Engine Switch & Lineage (P2.2) ----------------

  async prepareEngineSwitchHandoff(
    sessionId: string,
    targetEngine: EngineId
  ): Promise<EngineSwitchPreview> {
    return this.handoffPack.prepareEngineSwitchHandoff(sessionId, targetEngine)
  }

  async switchSessionEngine(
    input: SwitchSessionEngineInput,
    opts?: { isRemoteTriggered?: boolean; forceApproval?: boolean }
  ): Promise<SwitchSessionEngineResult> {
    this.assertSessionAvailable(input.sourceSessionId)
    const created = this.handoffPack.createSwitchedSession(input)
    if (input.autoSend) {
      const initialText = input.initialPrompt?.trim() || DEFAULT_CONTINUATION_PROMPT
      await this.sendPrompt(
        {
          sessionId: created.newSession.id,
          text: initialText,
          mode: created.newSession.mode,
          model: created.newSession.model
        },
        opts
      )
      const refreshed = this.repo.getSession(created.newSession.id) ?? created.newSession
      return {
        ...created,
        newSession: refreshed
      }
    }
    return created
  }

  switchSessionEngineFromRemote(
    input: SwitchSessionEngineInput
  ): Promise<SwitchSessionEngineResult> {
    return this.switchSessionEngine(input, {
      isRemoteTriggered: true,
      forceApproval: this.settings.get().remoteGateway?.forceApprovalForRemote ?? true
    })
  }

  async forkSessionFromMessage(input: ForkSessionInput): Promise<ForkSessionResult> {
    this.assertNotClosing()
    this.assertSessionAvailable(input.sourceSessionId)
    const sourceSession = this.repo.getSession(input.sourceSessionId)
    if (!sourceSession) throw new Error(`Session not found: ${input.sourceSessionId}`)
    const project = this.repo.getProject(sourceSession.projectId)
    if (!project) throw new Error(`Project not found: ${sourceSession.projectId}`)

    const sourceMessages = this.messageStore.readMessages(sourceSession.id)
    const targetIdx = sourceMessages.findIndex((m) => m.id === input.upToMessageId)
    if (targetIdx < 0) {
      throw new Error(`Message not found in source session: ${input.upToMessageId}`)
    }

    const targetEngine = input.targetEngine ?? sourceSession.engine
    if (targetEngine !== 'agy' && targetEngine !== 'codex') {
      throw new Error(`不支持的目标引擎: ${String(targetEngine)}`)
    }
    const adapter = this.adapters[sourceSession.engine]
    const canTryNative =
      targetEngine === sourceSession.engine &&
      Boolean(sourceSession.externalSessionId) &&
      typeof adapter.forkExternalSession === 'function'

    if (canTryNative) {
      const newSessionId = crypto.randomUUID()
      const isLatestMessage = targetIdx === sourceMessages.length - 1
      const targetMessage = sourceMessages[targetIdx]!
      const targetTurnId =
        targetMessage.role === 'assistant' &&
        typeof targetMessage.turnId === 'string' &&
        targetMessage.turnId.trim()
          ? targetMessage.turnId.trim()
          : null
      const sourceMeta = this.messageStore.readMeta(sourceSession.id)
      try {
        const nativeFork = await adapter.forkExternalSession!(
          {
            sourceSessionId: sourceSession.id,
            targetSessionId: newSessionId,
            cwd: project.rootPath,
            mode: input.mode ?? sourceSession.mode,
            model: sourceSession.model,
            thoughtLevel: sourceMeta?.thoughtLevel ?? null,
            serviceTier: normalizeSessionServiceTier(sourceMeta?.serviceTier),
            reasoningSummary: normalizeSessionReasoningSummary(sourceMeta?.reasoningSummary),
            sourceExternalSessionId: sourceSession.externalSessionId!,
            isLatestMessage,
            lastTurnId: targetTurnId
          },
          this.createAdapterCallbacks(project, newSessionId)
        )
        this.assertNotClosing()
        if (nativeFork?.externalSessionId) {
          return this.handoffPack.createNativeForkedSession({
            input,
            newSessionId,
            externalSessionId: nativeFork.externalSessionId
          })
        }
        this.hostMcp.revokeSessionEndpoint(newSessionId)
      } catch (err) {
        this.hostMcp.revokeSessionEndpoint(newSessionId)
        if (this.dbClosed) throw err
        // Fall through to HandoffPackService Markdown handoff fork
      }
    }

    this.assertNotClosing()
    return this.handoffPack.forkSessionFromMessage(input)
  }

  getSessionLineage(sessionId: string): SessionLineage {
    return this.handoffPack.getSessionLineage(sessionId)
  }

  async getSessionSubagents(sessionId: string): Promise<SessionSubagentsSnapshot> {
    const session = this.repo.getSession(sessionId)
    if (!session) {
      return {
        sessionId,
        engine: 'agy',
        subagents: [],
        updatedAt: Date.now()
      }
    }

    const sessionToolCalls: Array<import('@shared/types').ChatToolCallItem & { createdAt?: number }> = []
    const seenCallIds = new Set<string>()

    try {
      const persisted = this.messageStore.readMessages(sessionId)
      for (const msg of persisted) {
        if (!msg.toolCalls || msg.toolCalls.length === 0) continue
        for (const tc of msg.toolCalls) {
          if (seenCallIds.has(tc.callId)) continue
          seenCallIds.add(tc.callId)
          sessionToolCalls.push({ ...tc, createdAt: msg.createdAt })
        }
      }
    } catch {
      // Fall back to active turn tool calls if persisted messages are unreadable
    }

    const activeTurn = this.activeTurns.get(sessionId)
    if (activeTurn && activeTurn.toolCalls.length > 0) {
      for (const tc of activeTurn.toolCalls) {
        const existingIdx = sessionToolCalls.findIndex((item) => item.callId === tc.callId)
        if (existingIdx >= 0) {
          sessionToolCalls[existingIdx] = { ...tc, createdAt: activeTurn.startedAt }
        } else {
          seenCallIds.add(tc.callId)
          sessionToolCalls.push({ ...tc, createdAt: activeTurn.startedAt })
        }
      }
    }

    const codexAdapter = this.adapters.codex as {
      getTrackedSubagents?: (id: string) => SubagentWorkItem[]
    }
    const liveCodexSubagents =
      session.engine === 'codex' ? codexAdapter.getTrackedSubagents?.(sessionId) : undefined

    return this.subagentInspector.inspectSessionSubagents({
      sessionId,
      engine: session.engine,
      externalSessionId: session.externalSessionId,
      isSessionRunning: Boolean(activeTurn) || session.status === 'running',
      sessionToolCalls,
      liveCodexSubagents
    })
  }

  // ---------------- Global Plugins (P2.3a) ----------------

  listGlobalPlugins(): GlobalPlugin[] {
    return this.plugins.listGlobalPlugins()
  }

  createGlobalPlugin(input: CreateGlobalPluginInput): GlobalPlugin {
    return this.plugins.createGlobalPlugin(input)
  }

  updateGlobalPlugin(id: string, patch: UpdateGlobalPluginPatch): GlobalPlugin {
    return this.plugins.updateGlobalPlugin(id, patch)
  }

  deleteGlobalPlugin(id: string): void {
    this.plugins.deleteGlobalPlugin(id)
  }

  reorderGlobalPlugins(orderedIds: string[]): void {
    this.plugins.reorderGlobalPlugins(orderedIds)
  }

  getPluginRuntimeStates(): GlobalPluginState[] {
    return this.plugins.getPluginRuntimeStates()
  }

  setPluginRuntimeStatus(
    id: string,
    status: 'active' | 'hibernated'
  ): GlobalPluginState {
    return this.plugins.setPluginRuntimeStatus(id, status)
  }

  // ---------------- Multi-Dimensional Usage Analytics & Engine Quotas (P2.4) ----------------

  getUsageReport(query?: UsageAnalyticsQuery): UsageReportResult {
    return this.analytics.getReport(query)
  }

  async getEngineQuotas(options?: EngineQuotaQueryOptions): Promise<EngineQuotaSnapshot[]> {
    const forceRefresh = options?.forceRefresh === true
    const [agyRes, codexRes] = await Promise.allSettled([
      this.agyQuota.fetchQuotaWithMeta({ forceRefresh }),
      this.codexQuota.fetchQuotaWithMeta({ forceRefresh })
    ])

    const applyFetched = (
      engine: EngineId,
      settled: PromiseSettledResult<{ rateLimit: RateLimitInfo; fetchedAt: number } | null>
    ): void => {
      if (settled.status !== 'fulfilled' || !settled.value) return
      const fetched = settled.value
      const existing = this.engineQuotas.get(engine)
      const existingRl = existing?.rateLimit ?? null
      const existingHasWindows = Boolean(existingRl?.primary || existingRl?.secondary)
      const shouldApply =
        forceRefresh ||
        !existingRl ||
        !existingHasWindows ||
        existing?.updatedAt === null ||
        existing?.updatedAt === undefined ||
        fetched.fetchedAt > existing.updatedAt
      if (shouldApply) {
        this.recordEngineQuota(
          engine,
          fetched.rateLimit,
          existing?.sourceSessionId ?? null,
          fetched.fetchedAt
        )
      }
    }

    applyFetched('agy', agyRes)
    applyFetched('codex', codexRes)

    const engines: EngineId[] = ['agy', 'codex']
    return engines.map((engine) => {
      const snap = this.engineQuotas.get(engine)
      if (!snap) {
        return { engine, rateLimit: null, updatedAt: null, sourceSessionId: null }
      }
      return {
        engine: snap.engine,
        updatedAt: snap.updatedAt,
        sourceSessionId: snap.sourceSessionId,
        rateLimit: snap.rateLimit ? cloneRateLimitInfo(snap.rateLimit) : null
      }
    })
  }

  exportUsageReport(query: UsageAnalyticsQuery, format: UsageExportFormat): UsageExportResult {
    return this.analytics.exportReport(query, format)
  }

  // ---------------- External IDE Deep-Link Launch (P2.5) ----------------

  listExternalIdePresets(): ExternalIdePresetInfo[] {
    return this.externalIde.listPresets()
  }

  async openInExternalIde(input: OpenInExternalIdeInput): Promise<OpenInExternalIdeResult> {
    const project = this.requireProject(input.projectId)
    return this.externalIde.open(project.rootPath, input)
  }

  async testExternalIde(config?: Partial<ExternalIdeConfig>): Promise<OpenInExternalIdeResult> {
    return this.externalIde.testLaunch(config)
  }

  // ---------------- Local Data Backup, Integrity Check & Safe Restore (P7.6) ----------------

  getBackupStatus(): BackupStatus {
    this.assertNotClosing()
    return this.backup.getStatus()
  }

  listBackups(): BackupArchiveInfo[] {
    this.assertNotClosing()
    return this.backup.listBackups()
  }

  createBackupNow(): Promise<BackupArchiveInfo> {
    this.assertNotClosing()
    return this.backup.createBackupNow()
  }

  runAutoBackupIfDue(opts?: { force?: boolean }): Promise<BackupArchiveInfo | null> {
    if (this.disposePromise || this.dbClosed) return Promise.resolve(null)
    return this.backup.runAutoBackupIfDue(opts)
  }

  exportBackupArchive(destPath?: string): Promise<BackupExportResult> {
    this.assertNotClosing()
    const targetPath =
      destPath && destPath.trim()
        ? destPath.trim()
        : path.join(this.paths.backupsDir, this.backup.getDefaultExportFileName())
    return this.backup.exportArchiveToPath(targetPath)
  }

  async restoreBackupArchive(source?: RestoreBackupSource): Promise<RestoreBackupResult> {
    this.assertNotClosing()
    if (
      this.getActiveTaskSummary().totalActiveCount > 0 ||
      this.switchingEngineSessions.size > 0 ||
      this.resumingSessions.size > 0 ||
      this.forceStoppingSessions.size > 0 ||
      this.abortingTurns.size > 0
    ) {
      throw new Error('当前仍有运行中或待审批的任务，请先停止全部活跃任务后再执行数据还原。')
    }
    if (!source || (!source.fileName && !source.filePath)) {
      throw new Error('未指定待还原的备份文件。')
    }
    const preRestoreSessions = this.repo.listSessions()
    const result = await this.backup.restoreFromArchive(source)
    if (result.hotReloaded) {
      // Immediately invalidate pending pairing tickets and terminate active remote gateway sockets
      // so pre-restore online devices cannot issue RPCs against the newly restored database.
      this.pairing.clearPendingPairingTicket()
      await this.gateway.stop().catch(() => {
        this.gateway.forceStopSync()
      })

      // Close all pre-restore & post-restore idle adapter sessions without disposing adapters,
      // and revoke all previously issued host MCP session tokens so old processes cannot cross-talk.
      const postRestoreSessions = this.repo.listSessions()
      const sessionCloseTasks: Array<Promise<void>> = []
      const seenEngineSessions = new Set<string>()
      for (const s of [...preRestoreSessions, ...postRestoreSessions]) {
        const key = `${s.engine}:${s.id}`
        if (seenEngineSessions.has(key)) continue
        seenEngineSessions.add(key)
        const adapter =
          s.engine === 'agy' || s.engine === 'codex' ? this.adapters[s.engine] : undefined
        if (!adapter) continue
        sessionCloseTasks.push(
          adapter.closeSession(s.id).catch(() => {
            // Ignore close errors for idle/nonexistent adapter sessions
          })
        )
      }
      for (const adapter of Object.values(this.adapters)) {
        const bulkCloseAdapter = adapter as IAgentAdapter & { closeAllSessions?: () => Promise<void> }
        if (typeof bulkCloseAdapter.closeAllSessions === 'function') {
          sessionCloseTasks.push(bulkCloseAdapter.closeAllSessions().catch(() => {}))
        }
      }
      await Promise.allSettled(sessionCloseTasks)

      this.hostMcp.revokeAllSessionEndpoints()

      // Close terminals belonging to projects that no longer exist or changed rootPath after restore
      const restoredProjectsById = new Map(this.repo.listProjects().map((p) => [p.id, p]))
      for (const term of this.terminals.listAll()) {
        const restoredProject = restoredProjectsById.get(term.projectId)
        if (!restoredProject || path.resolve(restoredProject.rootPath) !== path.resolve(term.cwd)) {
          this.terminals.close(term.terminalId)
        }
      }

      this.events.clearAll()
      this.closingBaselines.clear()
      this.turnBaselines.dispose()
      this.diff.clearAll()
      this.baselines.clearAll()
      this.coldStartInterruptedSessions.clear()
      this.modelsBySession.clear()
      this.rateLimitBySession.clear()
      this.approvalsBySession.clear()
      this.pendingUserInputsBySession.clear()
      this.sessionApprovalRules.clear()
      this.recoverableErrorsBySession.clear()
      this.resolvedApprovals.clear()
      this.modeVersionBySession.clear()
      this.pinnedSkillBySession.clear()
      this.sessionSearch.clearCache()
      this.reconcileColdStartInterruptedSessions()
      this.bootstrapSnoozeTimers()
      const refreshedSettings = this.settings.get()
      for (const listener of this.settingsListeners) {
        try {
          listener(refreshedSettings)
        } catch {
          // Ignore individual listener failures
        }
      }
    }
    return result
  }

  startBackupMaintenance(patrolIntervalMs = 30 * 60 * 1000): void {
    if (this.disposePromise || this.dbClosed || this.database.inMemory) return
    const runIfIdle = (): void => {
      if (this.disposePromise || this.dbClosed) return
      if (this.getActiveTaskSummary().totalActiveCount > 0) return
      void this.runAutoBackupIfDue().catch(() => {
        // Non-critical background backup failure never interrupts user workflow
      })
    }
    runIfIdle()
    if (this.backupPatrolTimer) {
      clearInterval(this.backupPatrolTimer)
    }
    this.backupPatrolTimer = setInterval(runIfIdle, Math.max(60_000, patrolIntervalMs))
    this.backupPatrolTimer.unref?.()
  }

  // ---------------- Local CLI History Read-Only Scan & Clean Import (P7.7) ----------------

  scanCliHistory(input?: CliHistoryScanInput): CliHistoryScanResult {
    this.assertNotClosing()
    return this.cliHistoryImport.scan(input)
  }

  importCliHistory(input: CliHistoryImportInput): CliHistoryImportResult {
    this.assertNotClosing()
    return this.cliHistoryImport.importSessions(input)
  }

  private recordEngineQuota(
    engine: EngineId,
    rateLimit: RateLimitInfo,
    sourceSessionId: string | null,
    updatedAt = Date.now()
  ): void {
    const prev = this.engineQuotas.get(engine)?.rateLimit ?? null
    const hasWindowSnapshot = Boolean(rateLimit.primary || rateLimit.secondary)
    const nextMerged: RateLimitInfo = {
      limitId: rateLimit.limitId ?? prev?.limitId,
      limitName: rateLimit.limitName ?? prev?.limitName,
      planType: rateLimit.planType ?? prev?.planType,
      tier: rateLimit.tier ?? prev?.tier,
      primary: hasWindowSnapshot
        ? rateLimit.primary
          ? { ...rateLimit.primary }
          : undefined
        : prev?.primary
          ? { ...prev.primary }
          : undefined,
      secondary: hasWindowSnapshot
        ? rateLimit.secondary
          ? { ...rateLimit.secondary }
          : undefined
        : prev?.secondary
          ? { ...prev.secondary }
          : undefined,
      groups:
        rateLimit.groups && rateLimit.groups.length > 0
          ? rateLimit.groups
          : prev?.groups,
      credits: rateLimit.credits !== undefined ? rateLimit.credits : prev?.credits,
      individualLimit:
        rateLimit.individualLimit !== undefined
          ? rateLimit.individualLimit
          : prev?.individualLimit,
      spendControlReached:
        rateLimit.spendControlReached !== undefined
          ? rateLimit.spendControlReached
          : prev?.spendControlReached,
      ordinaryUsageAllowed:
        rateLimit.ordinaryUsageAllowed !== undefined
          ? rateLimit.ordinaryUsageAllowed
          : prev?.ordinaryUsageAllowed
    }
    this.engineQuotas.set(engine, {
      engine,
      rateLimit: cloneRateLimitInfo(nextMerged),
      updatedAt,
      sourceSessionId
    })
  }

  // ---------------- Shutdown ----------------

  private assertNotClosing(): void {
    if (this.disposePromise || this.dbClosed) throw new Error('工作台正在关闭。')
  }

  getRuntimeDiagnostics(): {
    agy: { liveSessions: number; activeTurns: number; liveClients: number }
    codex: { liveSessions: number; activeTurns: number; liveClients: number }
  } {
    const empty = { liveSessions: 0, activeTurns: 0, liveClients: 0 }
    const agyAdapter = this.adapters.agy as { getRuntimeStats?: () => typeof empty }
    const codexAdapter = this.adapters.codex as { getRuntimeStats?: () => typeof empty }
    return {
      agy: typeof agyAdapter.getRuntimeStats === 'function' ? agyAdapter.getRuntimeStats() : empty,
      codex:
        typeof codexAdapter.getRuntimeStats === 'function' ? codexAdapter.getRuntimeStats() : empty
    }
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = Promise.resolve().then(async () => {
        if (this.backupPatrolTimer) {
          clearInterval(this.backupPatrolTimer)
          this.backupPatrolTimer = null
        }
        this.clearSnoozeWakeTimer()
        this.turnWatchdog.dispose()
        await this.gateway.stop()
        await this.hostMcp.stop()
        await Promise.allSettled([
          () => this.terminals.disposeAllAsync(),
          () => this.adapters.agy.disposeAll(),
          () => this.adapters.codex.disposeAll(),
          () => this.backup.waitForIdle()
        ].map(async (cleanup) => cleanup()))
        // Drain any in-flight baseline finalizations before closing SQLite (bounded timeout so shutdown never hangs)
        const pendingBaselines = [...this.closingBaselines.values()].map((entry) => entry.promise)
        if (pendingBaselines.length > 0) {
          await Promise.race([
            Promise.allSettled(pendingBaselines),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2000)
              timer.unref?.()
            })
          ])
        }
        this.closingBaselines.clear()
        this.turnBaselines.dispose()
        this.diff.clearAll()
        this.baselines.clearAll()
        this.closeDatabase()
      })
    }
    return this.disposePromise
  }

  forceCleanupSync(): void {
    if (this.backupPatrolTimer) {
      clearInterval(this.backupPatrolTimer)
      this.backupPatrolTimer = null
    }
    this.clearSnoozeWakeTimer()
    this.turnWatchdog.dispose()
    this.gateway.forceStopSync()
    this.hostMcp.forceStopSync()
    const cleanups = [
      () => this.terminals.disposeAllSync(),
      ...Object.values(this.adapters).map((adapter) => () => {
        const syncAdapter = adapter as IAgentAdapter & { disposeAllSync?: () => void }
        if (typeof syncAdapter.disposeAllSync === 'function') syncAdapter.disposeAllSync()
      })
    ]
    for (const cleanup of cleanups) {
      try { cleanup() } catch { /* Continue emergency cleanup of the remaining resources. */ }
    }
    this.closingBaselines.clear()
    this.turnBaselines.dispose()
    this.diff.clearAll()
    this.baselines.clearAll()
    this.closeDatabase()
  }

  private closeDatabase(): void {
    if (this.dbClosed) return
    try {
      this.database.close()
      this.dbClosed = true
    } catch { /* Allow emergency cleanup to retry if closing failed. */ }
  }

  // ---------------- Internal Adapter Event Handling ----------------

  private createAdapterCallbacks(project: Project, sessionId: string, owner?: ActiveTurnBuffer): AgentAdapterCallbacks {
    return {
      onExternalSessionId: (sid, extId) => {
        if (!this.dbClosed && !owner?.aborted && !this.deletingSessions.has(sid) && this.repo.getSession(sid)) {
          this.repo.updateSession(sid, { externalSessionId: extId })
        }
      },
      onEvent: (sid, event) => {
        if (owner?.aborted || (owner && this.activeTurns.has(sid) && this.activeTurns.get(sid) !== owner)) return
        if (owner && event.type === 'error') owner.errorEmitted = true
        if (!this.dbClosed) this.handleAdapterEvent(project, sid, event)
      }
    }
  }

  private handleAdapterEvent(project: Project, sessionId: string, event: UnifiedEvent): void {
    const turn = this.activeTurns.get(sessionId)

    if (this.deletingSessions.has(sessionId) || this.deletingProjects.has(project.id) || !this.repo.getSession(sessionId)) return
    if (event.type === 'turn.completed' && (!turn || turn.aborted)) return
    this.turnWatchdog.recordEvent(sessionId, event)
    switch (event.type) {
      case 'turn.started': {
        this.recoverableErrorsBySession.delete(sessionId)
        if (turn && typeof event.turnId === 'string' && event.turnId.trim()) {
          turn.externalTurnId = event.turnId.trim()
        }
        break
      }
      case 'session.meta': {
        if (event.commands && event.commands.length > 0) {
          const session = this.repo.getSession(sessionId)
          if (session) {
            this.composerCatalog.seedLiveEngineCommands(session.engine, event.commands)
          }
        }
        if (event.models && event.models.length > 0) {
          const session = this.repo.getSession(sessionId)
          const mergedSessionModels = mergeModelOptionsWithThoughtLevels(
            this.modelsBySession.get(sessionId),
            event.models
          )
          this.modelsBySession.set(sessionId, mergedSessionModels)
          if (session) {
            const mergedEngineModels = mergeModelOptionsWithThoughtLevels(
              this.modelsByEngine.get(session.engine),
              mergedSessionModels
            )
            this.modelsByEngine.set(session.engine, mergedEngineModels)
            this.modelDiscovery.seedCache(session.engine, mergedEngineModels)
          }
        }
        if (event.rateLimit) {
          this.rateLimitBySession.set(sessionId, event.rateLimit)
          const session = this.repo.getSession(sessionId)
          if (session) {
            this.recordEngineQuota(session.engine, event.rateLimit, sessionId)
          }
        }
        if (event.title && this.repo.getSession(sessionId)) {
          const cur = this.repo.getSession(sessionId)!
          if (isDefaultSessionTitle(cur.title)) {
            const titled = this.repo.updateSession(sessionId, { title: event.title })
            this.messageStore.writeMeta(titled)
          } else {
            if (event.models || event.rateLimit) {
              this.emitSessionEvent(sessionId, {
                type: 'session.meta',
                models: event.models,
                rateLimit: event.rateLimit
              })
            }
            return
          }
        }
        break
      }
      case 'text.delta': {
        if (turn) turn.text += event.text
        break
      }
      case 'thinking.delta': {
        if (turn) turn.thinking += event.text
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
        if (event.requestId && event.questions.length > 0) {
          this.pendingUserInputsBySession.set(sessionId, event.requestId)
          this.turnWatchdog.pauseForApproval(sessionId, '等待确认问题')
          const pendingApprovals = this.approvalsBySession.get(sessionId)
          if ((!pendingApprovals || pendingApprovals.size === 0) && this.repo.getSession(sessionId)) {
            this.repo.updateSession(sessionId, { status: 'waiting-input' })
            this.clearSessionSnoozeIfActive(sessionId, true)
          }
        } else if (event.questions.length === 0 && this.pendingUserInputsBySession.delete(sessionId)) {
          const pendingApprovals = this.approvalsBySession.get(sessionId)
          if (!pendingApprovals || pendingApprovals.size === 0) {
            if (this.activeTurns.has(sessionId) && this.repo.getSession(sessionId)) {
              this.repo.updateSession(sessionId, { status: 'running' })
            }
            this.turnWatchdog.resumeFromApproval(sessionId, '问答已结束，等待继续响应')
          }
        }
        break
      }
      case 'tool.call': {
        const mutation =
          event.mutation ??
          classifyFallbackToolCallEvent({ name: event.name, argsPreview: event.argsPreview })
        this.turnBaselines.recordToolActivity(sessionId, mutation, turn?.baselineToken)
        const { mutation: _dropMutation, ...publicEvent } = event
        const boundedAutoReview = sanitizeCoreAutoReview(publicEvent.autoReview)
        const boundedEvent = {
          ...publicEvent,
          mayMutateFiles: mutation.kind !== 'none',
          argsPreview: fitToolPreview(publicEvent.argsPreview, TOOL_ARGS_CORE_MAX_CHARS),
          outputPreview: publicEvent.outputPreview === undefined
            ? undefined
            : fitToolPreview(publicEvent.outputPreview, TOOL_OUTPUT_CORE_MAX_CHARS),
          ...(boundedAutoReview ? { autoReview: boundedAutoReview } : {})
        }
        if (turn) {
          const { type, mayMutateFiles: _dropMayMutate, ...item } = boundedEvent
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
        }
        this.emitSessionEvent(sessionId, boundedEvent)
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
        const session = this.repo.getSession(sessionId)
        if (session?.mode === 'read-only') {
          void this.adapters[session.engine].respondApproval(sessionId, event.requestId, 'deny').catch(() => {
            if (!this.dbClosed) this.emitSessionEvent(sessionId, {
              type: 'warning', message: '只读权限请求的拒绝响应未能送达 Adapter。'
            })
          })
          this.handleAdapterEvent(project, sessionId, {
            type: 'warning', message: `只读模式锁已在核心层拦截权限请求：${event.summary}`
          })
          return
        }
        if (
          session?.mode === 'turbo' &&
          turn?.isRemoteTriggered !== true &&
          turn?.forceApproval !== true
        ) {
          const resolvedAt = Date.now()
          const key = JSON.stringify([sessionId, event.requestId])
          const completion = Promise.resolve()
            .then(() =>
              this.adapters[session.engine].respondApproval(sessionId, event.requestId, 'allow')
            )
            .catch(() => {
              if (!this.dbClosed) {
                this.emitSessionEvent(sessionId, {
                  type: 'warning',
                  message: `完全权限模式自动放行响应未能送达 Adapter（${event.summary}）。`
                })
              }
            })
          this.resolvedApprovals.set(key, {
            sessionId,
            decision: 'allow',
            resolvedBy: 'local',
            resolvedAt,
            completion
          })
          if (this.resolvedApprovals.size > 500) {
            this.resolvedApprovals.delete(this.resolvedApprovals.keys().next().value!)
          }
          this.emitSessionEvent(sessionId, {
            type: 'approval.resolved',
            requestId: event.requestId,
            decision: 'allow',
            resolvedBy: 'local',
            resolvedAt
          })
          return
        }
        if (session) {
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
              isRemoteTriggered: turn?.isRemoteTriggered === true,
              forceApproval: turn?.forceApproval === true,
              projectRootPath: project.rootPath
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
                this.adapters[session.engine].respondApproval(sessionId, event.requestId, 'allow')
              )
              .catch(() => {
                if (!this.dbClosed) {
                  this.emitSessionEvent(sessionId, {
                    type: 'warning',
                    message: `审批白名单自动放行响应未能送达 Adapter（${rule.pattern}）。`
                  })
                }
              })
            this.resolvedApprovals.set(key, {
              sessionId,
              decision: 'allow',
              resolvedBy: 'rule',
              resolvedAt,
              completion
            })
            if (this.resolvedApprovals.size > 500) {
              this.resolvedApprovals.delete(this.resolvedApprovals.keys().next().value!)
            }
            this.approvalAudit.write({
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
            this.emitSessionEvent(sessionId, {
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
            return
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
        if (this.repo.getSession(sessionId)) {
          this.repo.updateSession(sessionId, { status: 'waiting-approval' })
          this.clearSessionSnoozeIfActive(sessionId, true)
        }
        this.turnWatchdog.pauseForApproval(sessionId)
        break
      }
      case 'approval.resolved': {
        const map = this.approvalsBySession.get(sessionId)
        const wasPending = map?.delete(event.requestId) ?? false
        if (wasPending && map && map.size === 0 && this.activeTurns.has(sessionId)) {
          const hasPendingUserInput = this.pendingUserInputsBySession.has(sessionId)
          if (this.repo.getSession(sessionId)) {
            this.repo.updateSession(sessionId, {
              status: hasPendingUserInput ? 'waiting-input' : 'running'
            })
          }
          if (!hasPendingUserInput) {
            this.turnWatchdog.resumeFromApproval(
              sessionId,
              event.resolvedBy === 'server'
                ? '审批已由服务端结束，等待继续响应'
                : '审批已处理，等待继续响应'
            )
          }
        }
        const key = JSON.stringify([sessionId, event.requestId])
        if (!this.resolvedApprovals.has(key)) {
          this.resolvedApprovals.set(key, {
            sessionId,
            decision: event.decision,
            resolvedBy: event.resolvedBy,
            deviceId: event.deviceId,
            resolvedAt: event.resolvedAt,
            completion: Promise.resolve()
          })
          if (this.resolvedApprovals.size > 500) {
            this.resolvedApprovals.delete(this.resolvedApprovals.keys().next().value!)
          }
        }
        break
      }
      case 'usage.updated': {
        if (turn) turn.latestUsage = event.usage
        break
      }
      case 'turn.completed': {
        this.pendingUserInputsBySession.delete(sessionId)
        this.clearPendingApprovalsForSession(sessionId)
        this.turnWatchdog.endTurn(sessionId)
        const stopLower = event.stopReason.toLowerCase()
        const isFailedOrCancelled =
          stopLower === 'failed' ||
          stopLower === 'error' ||
          stopLower === 'cancelled' ||
          stopLower === 'canceled' ||
          stopLower === 'interrupted'
        this.finalizeTurnBaselines(sessionId, {
          interrupted: isFailedOrCancelled,
          turnToken: turn?.baselineToken
        })
        const session = this.repo.getSession(sessionId)
        const usage = event.usage ?? turn?.latestUsage
        const hasPendingQuestions = !isFailedOrCancelled && Boolean(turn && turn.questions.length > 0)
        this.finalizeTurnOnce(project, sessionId, turn, event.stopReason, event.turnId, event.usage)

        if (session) {
          if (session.handoffPath) {
            this.handoffPack.markHandoffInjected(session.id)
          }

          const updated = this.repo.updateSession(session.id, {
            status: isFailedOrCancelled
              ? 'error'
              : hasPendingQuestions
                ? 'waiting-input'
                : 'completed-unread',
            unread: !isFailedOrCancelled,
            lastActiveAt: Date.now()
          })
          const wokeFromSnooze = this.clearSessionSnoozeIfActive(session.id, false)
          this.messageStore.writeMeta(updated, wokeFromSnooze ? { snoozedUntil: null } : undefined)

          // Emit turn.completed first, then evaluate dual-threshold Auto-Compact only on normal completion
          this.emitSessionEvent(sessionId, event)
          if (wokeFromSnooze) {
            this.emitSessionEvent(sessionId, { type: 'session.meta', snoozedUntil: null })
          }

          if (!isFailedOrCancelled && usage) {
            const evalRes = evaluateAutoCompact(this.settings.get().autoCompact, updated, usage)
            if (evalRes.shouldCompact && evalRes.reason) {
              void this.triggerCompact(sessionId, evalRes.reason).catch((err) => {
                if (
                  this.dbClosed ||
                  this.disposePromise ||
                  this.deletingSessions.has(sessionId) ||
                  this.deletingProjects.has(project.id) ||
                  !this.repo.getSession(sessionId)
                ) {
                  return
                }
                this.emitSessionEvent(sessionId, {
                  type: 'warning',
                  message: `自动上下文压缩未能完成：${
                    err instanceof Error ? err.message : String(err)
                  }`
                })
              })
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
        if (event.fatal || event.recoverable || event.code === 'process-exited' || event.code === 'heartbeat-timeout') {
          this.activeTurns.delete(sessionId)
          this.approvalsBySession.delete(sessionId)
          this.pendingUserInputsBySession.delete(sessionId)
          this.turnWatchdog.endTurn(sessionId)
          this.finalizeTurnBaselines(sessionId, {
            interrupted: true,
            turnToken: turn?.baselineToken
          })
          this.recoverableErrorsBySession.set(sessionId, {
            message: event.message,
            code: event.code ?? 'unknown',
            recoverable: event.recoverable ?? true,
            occurredAt: Date.now()
          })
        } else if (isRateOrQuotaInterrupt || turn) {
          this.turnBaselines.markInterrupted(sessionId, turn?.baselineToken)
          void Promise.resolve(
            this.turnBaselines.discover(sessionId, {
              allowUnverifiedFallback: true,
              turnToken: turn?.baselineToken
            })
          ).catch(() => {})
        }
        if (this.repo.getSession(sessionId)) {
          this.clearSessionSnoozeIfActive(sessionId, true)
          this.writeRecoveryMeta(this.repo.updateSession(sessionId, {
            status: 'error',
            lastActiveAt: Date.now(),
            ...(event.code === 'session-not-found' ? { externalSessionId: null } : {})
          }))
        }
        break
      }
      default:
        break
    }

    this.emitSessionEvent(sessionId, event)
  }
}
