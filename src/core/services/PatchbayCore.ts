import { TurnBaselineTracker } from '../diff/TurnBaselineTracker'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type {
  EngineId,
  EventEnvelope,
  EventReplayResult,
  ModelOption,
  RateLimitInfo,
  ReasoningSummaryLevel,
  TerminalEvent,
  UnifiedEvent,
  UnifiedMode
} from '@shared/events'
import { parseModelEffortSpec } from '@shared/modelSpec'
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
import type { IAgentAdapter } from '../adapters/types'
import { UsageAnalyticsService } from '../analytics/UsageAnalyticsService'
import { ApprovalAuditLogger } from '../approval/ApprovalRuleEngine'
import { AutoCompactService } from '../compact/AutoCompactService'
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
import { FileTreeService } from '../files/FileTreeService'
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
import { ApprovalPolicyService } from './ApprovalPolicyService'
import { ProbeService } from './ProbeService'
import { ModelDiscoveryService } from './ModelDiscoveryService'
import { AgyQuotaService, cloneRateLimitInfo } from './AgyQuotaService'
import { CodexQuotaService } from './CodexQuotaService'
import { ComposerCatalogService } from './ComposerCatalogService'
import { normalizePinnedSkillBinding, SessionMessageStore } from './SessionMessageStore'
import { SessionSearchService } from './SessionSearchService'
import {
  normalizeSessionReasoningSummary,
  normalizeSessionServiceTier,
  TurnExecutionService
} from './TurnExecutionService'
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

/**
 * Pure Node.js local core (Invariant #10: ZERO Electron imports!).
 * Served locally by Electron IPC in P0-P3 and ready for P4 HTTP/WS gateway reuse.
 */
export class PatchbayCore {
  public readonly hostEpochId = crypto.randomUUID()
  public readonly pairing: DevicePairingService
  public readonly remotePolicy: RemotePolicyGuard
  public readonly gateway: LocalGatewayServer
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
  private readonly approvalPolicy: ApprovalPolicyService
  private readonly turnExecution: TurnExecutionService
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
  private readonly turnBaselines: TurnBaselineTracker
  private readonly closingBaselines = new Map<string, { turnToken?: string; promise: Promise<void> }>()
  private readonly deletingProjects = new Set<string>()
  private readonly deletingSessions = new Set<string>()
  private readonly switchingEngineSessions = new Set<string>()
  private readonly coldStartInterruptedSessions = new Map<string, InterruptedSessionRecoveryItem>()
  private readonly snoozedUntilBySession = new Map<string, number | null>()
  private readonly pinnedSkillBySession = new Map<string, PinnedSkillBinding | null>()
  private snoozeWakeTimer: NodeJS.Timeout | null = null
  private readonly nowFn: () => number
  private disposePromise: Promise<void> | null = null
  private dbClosed = false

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
        hasActiveTurn: (sessionId) => this.turnExecution.hasActiveTurn(sessionId),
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
        getTurnSecurityContext: (sessionId) => this.turnExecution.getTurnSecurityContext(sessionId),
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
      const ctx = this.turnExecution.getTurnSecurityContext(sessionId)
      return ctx.isRemoteTriggered || ctx.forceApproval
    }

    this.adapters = {
      agy: options?.adapters?.agy ?? new AgyAcpAdapter({ resolveHostMcp, isApprovalForced }),
      codex: options?.adapters?.codex ?? new CodexAppServerAdapter({ resolveHostMcp, isApprovalForced })
    }

    this.turnWatchdog = new TurnWatchdog({
      getConfig: () => this.settings.get().watchdog ?? DEFAULT_WATCHDOG_SETTINGS,
      onStall: (payload) => {
        if (this.dbClosed || !this.turnExecution.hasActiveTurn(payload.sessionId)) return
        this.emitSessionEvent(payload.sessionId, {
          type: 'turn.stalled',
          stalledSince: payload.stalledSince,
          silentMs: payload.silentMs,
          lastActivityLabel: payload.lastActivityLabel,
          activeToolCount: payload.activeToolCount
        })
      }
    })

    this.approvalPolicy = new ApprovalPolicyService({
      repo: this.repo,
      settings: this.settings,
      approvalAudit: this.approvalAudit,
      adapters: this.adapters,
      turnWatchdog: this.turnWatchdog,
      nowFn: this.nowFn,
      isDbClosed: () => this.dbClosed,
      updateSettings: (patch) => this.updateSettings(patch),
      emitSessionEvent: (sessionId, event) => this.emitSessionEvent(sessionId, event),
      clearSessionSnoozeIfActive: (sessionId, emitEvent) =>
        this.clearSessionSnoozeIfActive(sessionId, emitEvent),
      hasActiveTurn: (sessionId) => this.turnExecution.hasActiveTurn(sessionId),
      getTurnSecurityContext: (sessionId) => this.turnExecution.getTurnSecurityContext(sessionId)
    })

    this.turnExecution = new TurnExecutionService({
      paths: this.paths,
      repo: this.repo,
      settings: this.settings,
      adapters: this.adapters,
      messageStore: this.messageStore,
      handoffPack: this.handoffPack,
      autoCompact: this.autoCompact,
      diff: this.diff,
      turnBaselines: this.turnBaselines,
      turnWatchdog: this.turnWatchdog,
      composerCatalog: this.composerCatalog,
      approvalPolicy: this.approvalPolicy,
      nowFn: this.nowFn,
      isDbClosed: () => this.dbClosed,
      isDisposing: () => Boolean(this.disposePromise),
      assertNotClosing: () => this.assertNotClosing(),
      assertSessionAvailable: (sessionId) => this.assertSessionAvailable(sessionId),
      isDeletingSession: (sessionId) => this.deletingSessions.has(sessionId),
      isDeletingProject: (projectId) => this.deletingProjects.has(projectId),
      isSwitchingEngine: (sessionId) => this.switchingEngineSessions.has(sessionId),
      getClosingBaseline: (sessionId) => this.closingBaselines.get(sessionId),
      finalizeTurnBaselines: (sessionId, opts) => this.finalizeTurnBaselines(sessionId, opts),
      emitSessionEvent: (sessionId, event) => this.emitSessionEvent(sessionId, event),
      getSessionPinnedSkill: (sessionId) => this.getSessionPinnedSkill(sessionId),
      clearSessionSnoozeIfActive: (sessionId, emitEvent) =>
        this.clearSessionSnoozeIfActive(sessionId, emitEvent),
      clearColdStartInterrupted: (sessionId) => {
        this.coldStartInterruptedSessions.delete(sessionId)
      },
      getSessionRuntime: (sessionId) => this.getSessionRuntime(sessionId),
      onSessionMetaModels: (sessionId, session, models) => {
        const mergedSessionModels = mergeModelOptionsWithThoughtLevels(
          this.modelsBySession.get(sessionId),
          models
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
      },
      onSessionMetaRateLimit: (sessionId, session, rateLimit) => {
        this.rateLimitBySession.set(sessionId, rateLimit)
        if (session) {
          this.recordEngineQuota(session.engine, rateLimit, sessionId)
        }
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
    const waitingSessionIds = this.approvalPolicy.getWaitingApprovalSessionIds()
    const runningSessionIds = this.turnExecution.getRunningSessionIds(waitingSessionIds)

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
    if (this.turnExecution.isSessionBusy(sessionId)) {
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
    const hadActiveTurn = this.turnExecution.markTurnAbortedForDelete(id)
    try {
      await this.turnExecution.waitForInFlightBeforeAdapterClose(id)

      const session = this.repo.getSession(id)
      if (session) {
        const adapter =
          session.engine === 'agy' || session.engine === 'codex'
            ? this.adapters[session.engine]
            : undefined
        if (adapter) {
          try {
            if (hadActiveTurn) await adapter.abortTurn(id)
          } finally {
            await adapter.closeSession(id)
          }
        }
      }
      const waitedCompacting = await this.turnExecution.waitForCompactingForDelete(id)
      if (waitedCompacting && session && (session.engine === 'agy' || session.engine === 'codex')) {
        await this.adapters[session.engine].closeSession(id)
      }
      this.events.clearSession(id)
      this.hostMcp.revokeSessionEndpoint(id)
      this.approvalPolicy.clearSessionOnDelete(id)
      this.turnExecution.clearSessionState(id)
      this.coldStartInterruptedSessions.delete(id)
      this.snoozedUntilBySession.delete(id)
      this.pinnedSkillBySession.delete(id)
      this.rescheduleSnoozeWakeTimer()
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
      recoverableError: this.turnExecution.getRecoverableError(sessionId),
      historyCorruption: this.messageStore.getLastCorruption(sessionId),
      pendingApprovals: this.approvalPolicy.getPendingApprovals(sessionId),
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
    this.turnExecution.resetTurnWatchdog(sessionId)
  }

  async resumeSession(sessionId: string): Promise<SessionRuntimeInfo> {
    return this.turnExecution.resumeSession(sessionId)
  }

  getSessionUsageSummary(sessionId: string): SessionUsageSummary {
    return this.repo.getSessionUsageSummary(sessionId)
  }

  listUsageRecords(sessionId?: string): UsageRecord[] {
    return this.repo.listUsageRecords(sessionId)
  }

  async setSessionMode(sessionId: string, mode: UnifiedMode): Promise<Session> {
    return this.turnExecution.setSessionMode(sessionId, mode)
  }

  getActiveTurnPolicyContext(sessionId: string): {
    active: boolean
    turnMode?: UnifiedMode
    sessionMode?: UnifiedMode
    forceApproval: boolean
  } {
    return this.turnExecution.getActiveTurnPolicyContext(sessionId)
  }

  async steerSession(input: SteerTurnInput): Promise<SteerTurnResult> {
    return this.turnExecution.steerSession(input)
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
    return this.turnExecution.sendPrompt(input, opts)
  }

  startPromptAsync(
    input: Parameters<PatchbayCore['sendPrompt']>[0],
    opts?: { isRemoteTriggered?: boolean; forceApproval?: boolean }
  ): Promise<void> {
    return this.turnExecution.startPromptAsync(input, opts)
  }

  async respondApproval(input: {
    sessionId: string
    requestId: string
    decision: 'allow' | 'deny'
  }): Promise<void> {
    return this.approvalPolicy.respondApproval(input)
  }

  respondApprovalFromRemote(
    input: Parameters<PatchbayCore['respondApproval']>[0],
    deviceId: string
  ): Promise<void> {
    return this.approvalPolicy.respondApprovalFromRemote(input, deviceId)
  }

  async respondUserInput(input: {
    sessionId: string
    requestId: string
    answers: Record<string, string[]>
  }): Promise<void> {
    return this.approvalPolicy.respondUserInput(input)
  }

  // ---------------- Session & Project Approval Whitelist Rules (P7.5) ----------------

  listSessionApprovalRules(sessionId: string): ApprovalRule[] {
    return this.approvalPolicy.listSessionApprovalRules(sessionId)
  }

  listApprovalAuditLogs(limit = 100): ApprovalAuditEntry[] {
    return this.approvalPolicy.listApprovalAuditLogs(limit)
  }

  addApprovalRule(input: AddApprovalRuleInput): ApprovalRule {
    return this.approvalPolicy.addApprovalRule(input)
  }

  removeApprovalRule(input: RemoveApprovalRuleInput): void {
    this.approvalPolicy.removeApprovalRule(input)
  }

  async abortTurn(sessionId: string): Promise<void> {
    return this.turnExecution.abortTurn(sessionId)
  }

  /**
   * Hard-kill fallback distinct from soft `abortTurn`:
   * terminates the underlying CLI process tree (`closeSession`), clears in-memory run locks,
   * pending approvals & compacting locks, and emits `force-stopped` completion so desktop & remote
   * clients release UI locks and pause follow-up queues immediately.
   */
  async forceStopSession(sessionId: string): Promise<void> {
    return this.turnExecution.forceStopSession(sessionId)
  }

  async triggerCompact(sessionId: string, reason = '手动触发上下文压缩'): Promise<void> {
    return this.turnExecution.triggerCompact(sessionId, reason)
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
    const activeSessionIds = new Set<string>(this.switchingEngineSessions.values())
    this.turnExecution.collectActiveSessionIds(activeSessionIds)
    this.approvalPolicy.collectActiveSessionIds(activeSessionIds)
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
          this.turnExecution.createAdapterCallbacks(project)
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

    const activeTurn = this.turnExecution.getActiveTurnSnapshot(sessionId)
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
      this.turnExecution.hasAnyInFlightLifecycleWork()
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
      this.approvalPolicy.clearAll()
      this.turnExecution.clearCachesOnRestore()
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

  protected handleAdapterEvent(project: Project, sessionId: string, event: UnifiedEvent): void {
    this.turnExecution.handleAdapterEvent(project, sessionId, event)
  }
}
