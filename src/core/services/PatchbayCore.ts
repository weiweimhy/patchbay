import crypto from 'node:crypto'
import path from 'node:path'
import {
  isEngineId,
  type EngineId,
  type EventEnvelope,
  type EventReplayResult,
  type ModelOption,
  type RateLimitInfo,
  type TerminalEvent,
  type UnifiedEvent,
  type UnifiedMode
} from '@shared/events'
import type { WorkspaceSnapshot } from '@shared/transport'
import type {
  PairedDeviceInfo,
  PairingTicketView,
  RemoteAuditEntry,
  RemoteDeviceSecurityEvent,
  RemoteDiagnosticInput,
  RemoteDiagnosticReport,
  RemoteGatewayStatus,
  CreatePairingCodeOptions, LanNetworkInterface, TailscaleServeActionResult, TailscaleServeOptions, TunnelProbeResult
} from '@shared/gateway'
import { TunnelProbeService, TailscaleServeService, type HostTailscaleServeDeps } from '../gateway/TunnelProbeService'
import { RemoteDiagnosticsService } from '../gateway/RemoteDiagnosticsService'
import { registerCoreAsyncHooks } from './coreAsyncDispatch'
import { DevicePairingService } from '../gateway/DevicePairingService'
import { LanTlsCertService, listPrivateLanInterfaces, type LanTlsSecretStorage } from '../gateway/LanTlsCertService'
import { RemotePolicyGuard } from '../gateway/RemotePolicyGuard'
import { LocalGatewayServer } from '../gateway/LocalGatewayServer'
import { PatchbayHostMcpServer } from '../mcp/PatchbayHostMcpServer'
import { createHostMcpCoreBridge } from '../mcp/hostMcpBridge'
import { OrchestrationTopologyService } from '../orchestration/OrchestrationTopologyService'
import { RunbookService, type RunbookCheckRunner } from '../orchestration/RunbookService'
import { SessionReferenceService } from './SessionReferenceService'
import type {
  AbortOrchestrationSubtreeResult, AddApprovalRuleInput, AppUpdateCheckOptions, AppUpdateCheckResult, ApprovalAuditEntry, ApprovalRule,
  BackupArchiveInfo, BackupExportResult, BackupStatus, CacheStats, ChatMessage, ChatMessageFeedback,
  CliHistoryImportInput, CliHistoryImportResult, CliHistoryScanInput, CliHistoryScanResult, CliUpdatesCheckResult,
  ComposerCatalogResult, CreateGlobalPluginInput, CreateWorktreeInput, DiffBaselineSource, DiffMutationResult,
  DiagnosticZipExportOptions, DiagnosticZipExportResult, DoctorDiagnosticsReport,
  EngineAuthQueryOptions, EngineAuthStatusItem, EngineLoginAttemptSnapshot, EngineLoginStartInput,
  EngineLogoutResult, EngineQuotaQueryOptions,
  EngineQuotaSnapshot, EngineSwitchPreview, EnvironmentProbeResult, ExternalIdeConfig, ExternalIdePresetInfo,
  ExternalFileContentResult, FileContentResult, FileDiffSummary, FileDiffView, FileSearchMatch, FileTreeEntry,
  ForkSessionInput, ForkSessionResult, GlobalPlugin, GlobalPluginState, HandoffFileContent, HandoffFileMeta,
  InterruptedSessionRecoveryItem, ListOrchestrationTreesOptions, MarkdownExportOptions, MarkdownExportResult, OpenInExternalIdeInput,
  OpenInExternalIdeResult, OrchestrationTreeSnapshot, OrchestrationTreeSummary, PatchbaySettings, PinnedSkillBinding, Project, ProjectGroup, PruneWorktreesResult,
  RebuildSearchIndexResult, ReloadEngineRuntimeInput, ReloadEngineRuntimeItem, ReloadEngineRuntimeResult,
  RelocateProjectOptions, RelocateProjectResult, RemoveApprovalRuleInput,
  RemoveWorktreeInput, RemoveWorktreeResult, RestoreBackupResult, RestoreBackupSource, RunbookRunRecord,
  RunbookTemplate, SaveRunbookInput, Session, SessionBatchAction,
  SessionGroup, SessionLineage, SessionMessageSearchQuery, SessionMessageSearchResult, SessionSearchIndexStatus,
  SessionRuntimeInfo, SessionRuntimeState, SessionSubagentsSnapshot, SessionUsageSummary, StagedAttachment,
  StartRunbookRunInput, SteerTurnInput, SteerTurnResult, SwitchSessionEngineInput, SwitchSessionEngineResult,
  TerminalTabInfo, TtlCleanupResult, LocalGlobalUsageQuery, LocalGlobalUsageResult, UpdateGlobalPluginPatch,
  UsageAnalyticsQuery, UsageExportFormat, UsageExportResult, UsageRecord, UsageReportResult,
  VcsBlameLine, VcsCommit, VcsDiscardResult, VcsFileDiff, VcsFileStatus, VcsKind, WorktreeInfo,
  WriteProjectFileInput, WriteProjectFileResult
} from '@shared/types'
import { EventRingBuffer } from '../adapters/EventRingBuffer'
import { SharedIdleRuntimePool } from '../adapters/IdleRuntimeReaper'
import { AgyAcpAdapter } from '../adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '../adapters/codex/CodexAppServerAdapter'
import { WorkBuddyAcpAdapter } from '../adapters/workbuddy/WorkBuddyAcpAdapter'
import type { IAgentAdapter } from '../adapters/types'
import { LocalUsageScannerService } from '../analytics/LocalUsageScannerService'
import { UsageAnalyticsService } from '../analytics/UsageAnalyticsService'
import { ApprovalAuditLogger } from '../approval/ApprovalRuleEngine'
import { AutoCompactService } from '../compact/AutoCompactService'
import { DataBackupService } from '../backup/DataBackupService'
import { WorkspaceFileLock } from '../utils/WorkspaceFileLock'
import { DEFAULT_WATCHDOG_SETTINGS, SettingsStore } from '../config/SettingsStore'
import {
  PatchbayDatabase,
  PENDING_RESTORE_DB_FILENAME,
  runQuickCheckOnDatabase
} from '../db/Database'
import { PatchbayRepository } from '../db/repositories'
import { BaselineManager } from '../diff/BaselineManager'
import { collectDatabaseTableCounts, DiagnosticBundleService } from '../diagnostics/DiagnosticBundleService'
import { DiffService } from '../diff/DiffService'
import { TurnBaselineTracker } from '../diff/TurnBaselineTracker'
import { formatSessionMarkdown } from '../export/MarkdownExportService'
import { FileTreeService, isSensitiveProjectTargetAsync, resolveProjectFileAsync } from '../files/FileTreeService'
import { resolveRemoteTransferTargetAsync } from '../files/RichFilePreviewService'
import { QuickEditService } from '../files/QuickEditService'
import { HandoffPackService } from '../handoff/HandoffPackService'
import { HandoffStore } from '../handoff/HandoffStore'
import { ExternalIdeService, type ExternalIdeServiceDeps } from '../ide/ExternalIdeService'
import {
  CliHistoryImportService,
  type CliHistoryImportServiceOptions
} from '../import/CliHistoryImportService'
import { createPatchbayPaths, type PatchbayPaths } from '../paths'
import { DiagnosticLogger, formatDiagnosticError } from '../utils/DiagnosticLogger'
import { PluginService } from '../plugins/PluginService'
import { TerminalManager } from '../terminal/TerminalManager'
import { TtlCleanupService } from '../ttl/TtlCleanupService'
import { createWorktreeRootResolver, GitWorktreeService, type WorktreeRootResolver } from '../vcs/GitWorktreeService'
import { VcsService } from '../vcs/VcsService'
import { AgyQuotaService } from './AgyQuotaService'
import {
  fetchEngineQuotasFromCore,
  inspectSessionSubagentsFromCore,
  mergeModelOptionsWithThoughtLevels
} from './patchbayCoreHelpers'
import { mergeEngineQuotaRateLimit } from './engineQuotaMerge'
import { ApprovalPolicyService } from './ApprovalPolicyService'
import { CodexQuotaService } from './CodexQuotaService'
import { EngineAuthService } from './EngineAuthService'
import { AppUpdateService, type UpdateFetchFn } from './AppUpdateService'
import type { AppInstallEnvironment, UpdateDownloadFetchFn } from './AppUpdateInstallerService'
import { ComposerCatalogService } from './ComposerCatalogService'
import { ModelDiscoveryService } from './ModelDiscoveryService'
import { ProbeService } from './ProbeService'
import {
  type ClosingBaselineEntry,
  SessionDiffCoordinator,
  type SessionDiffMutationOptions,
  type SessionUndoDiffOptions,
  type VcsDiffMutationOptions,
  type VcsUndoDiffOptions
} from './SessionDiffCoordinator'
import {
  type CreateProjectInput,
  type CreateSessionInput,
  type CreateSessionReturn,
  SessionLifecycleService,
  type UpdateProjectPatch,
  type UpdateSessionPatch
} from './SessionLifecycleService'
import { SessionMessageStore } from './SessionMessageStore'
import { SessionFtsIndexService } from '../search/SessionFtsIndexService'
import { SessionSearchService } from './SessionSearchService'
import { SubagentInspectorService } from './SubagentInspectorService'
import {
  isTurnApprovalForced,
  normalizeSessionReasoningSummary,
  normalizeSessionServiceTier,
  type SendPromptInput,
  type SendPromptOptions,
  TurnExecutionService
} from './TurnExecutionService'
import { TurnWatchdog } from './TurnWatchdog'

export interface PatchbayCoreOptions {
  gatewayStaticDir?: string | null
  gatewayAuthTimeoutMs?: number
  appVersion?: string
  now?: () => number
  dataRoot?: string
  inMemoryDb?: boolean
  adapters?: Partial<Record<EngineId, IAgentAdapter>>
  terminals?: TerminalManager
  worktreeService?: GitWorktreeService
  probeService?: ProbeService; appUpdateService?: AppUpdateService; appUpdateFetchFn?: UpdateFetchFn; appUpdateDownloadFetchFn?: UpdateDownloadFetchFn; appInstallEnvironment?: AppInstallEnvironment
  modelDiscoveryService?: ModelDiscoveryService
  agyQuotaService?: AgyQuotaService
  codexQuotaService?: CodexQuotaService
  engineAuthService?: EngineAuthService
  tunnelProbeService?: TunnelProbeService; tailscaleServeService?: TailscaleServeService; remoteDiagnosticsService?: RemoteDiagnosticsService
  externalIdeService?: ExternalIdeService
  externalIdeDeps?: ExternalIdeServiceDeps
  cliHistoryImportOptions?: CliHistoryImportServiceOptions
  subagentInspectorService?: SubagentInspectorService
  runbookCheckRunner?: RunbookCheckRunner
  diagnosticLogger?: DiagnosticLogger; lanTlsSecretStorage?: LanTlsSecretStorage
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
  public readonly appUpdates: AppUpdateService
  public readonly modelDiscovery: ModelDiscoveryService
  public readonly agyQuota: AgyQuotaService
  public readonly codexQuota: CodexQuotaService
  public readonly engineAuth: EngineAuthService
  public readonly tunnelProbe: TunnelProbeService
  public readonly tailscaleServe: TailscaleServeService
  public readonly remoteDiagnostics: RemoteDiagnosticsService
  public readonly files: FileTreeService
  public readonly quickEdit: QuickEditService
  public readonly composerCatalog: ComposerCatalogService
  public readonly vcs: VcsService
  public readonly worktrees: GitWorktreeService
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
  public readonly localUsageScanner: LocalUsageScannerService
  public readonly externalIde: ExternalIdeService
  public readonly turnWatchdog: TurnWatchdog
  public readonly backup: DataBackupService
  public readonly cliHistoryImport: CliHistoryImportService
  public readonly hostMcp: PatchbayHostMcpServer
  public readonly orchestration: OrchestrationTopologyService
  public readonly runbooks: RunbookService
  public readonly subagentInspector: SubagentInspectorService
  public readonly lanTlsCert: LanTlsCertService
  public readonly diagnostics: DiagnosticLogger; public readonly diagnosticBundle: DiagnosticBundleService
  private readonly ownsDiagnostics: boolean
  private backupPatrolTimer: NodeJS.Timeout | null = null

  private readonly sharedIdlePool = new SharedIdleRuntimePool()
  private readonly adapters: Record<EngineId, IAgentAdapter>
  private readonly fileLock: WorkspaceFileLock
  private readonly worktreeRoots: WorktreeRootResolver
  private readonly approvalPolicy: ApprovalPolicyService
  private readonly turnExecution: TurnExecutionService
  private readonly sessionDiffCoordinator: SessionDiffCoordinator
  private readonly sessionLifecycle: SessionLifecycleService
  private readonly sessionListeners = new Set<(env: EventEnvelope) => void>()
  private readonly settingsListeners = new Set<(settings: PatchbaySettings) => void>()
  private readonly gatewayStatusListeners = new Set<(status: RemoteGatewayStatus) => void>()
  private readonly remoteSecurityListeners = new Set<(event: RemoteDeviceSecurityEvent) => void>()
  private powerAwakeStateProvider: (() => boolean) | null = null
  private readonly appVersion: string
  private readonly modelsBySession = new Map<string, ModelOption[]>()
  private readonly modelsByEngine = new Map<EngineId, ModelOption[]>()
  private workbuddyConfigEpoch = 0
  private readonly rateLimitBySession = new Map<string, RateLimitInfo>()
  private readonly engineQuotas = new Map<EngineId, EngineQuotaSnapshot>([
    ['agy', { engine: 'agy', rateLimit: null, updatedAt: null, sourceSessionId: null }],
    ['codex', { engine: 'codex', rateLimit: null, updatedAt: null, sourceSessionId: null }],
    ['workbuddy', { engine: 'workbuddy', rateLimit: null, updatedAt: null, sourceSessionId: null }]
  ])
  private readonly turnBaselines: TurnBaselineTracker
  private readonly closingBaselines = new Map<string, ClosingBaselineEntry>()
  private readonly coldStartInterruptedSessions = new Map<string, InterruptedSessionRecoveryItem>()
  private readonly nowFn: () => number
  private disposePromise: Promise<void> | null = null
  private dbClosed = false
  private restoringBackup = false

  constructor(options?: PatchbayCoreOptions) {
    this.nowFn = options?.now ?? (() => Date.now())
    this.appVersion = options?.appVersion ?? '0.1.0'
    this.paths = createPatchbayPaths(options?.dataRoot)
    this.paths.ensureBaseDirs()
    this.diagnostics =
      options?.diagnosticLogger ??
      new DiagnosticLogger({ logsDir: this.paths.logsDir, now: this.nowFn })
    this.ownsDiagnostics = !options?.diagnosticLogger
    this.settings = new SettingsStore(this.paths)
    this.settings.init()

    this.database = new PatchbayDatabase(this.paths, options?.inMemoryDb ?? false, this.diagnostics)
    if (this.database.appliedStagedRestore) {
      try {
        this.settings.applyStagedRestoreSettingsIfReady(PENDING_RESTORE_DB_FILENAME)
      } catch (err) {
        this.diagnostics.warn('backup.pending-settings.apply-error', formatDiagnosticError(err))
      }
    }
    this.pairing = new DevicePairingService(this.database.db); this.lanTlsCert = new LanTlsCertService(this.paths, { secretStorage: options?.lanTlsSecretStorage })
    this.remotePolicy = new RemotePolicyGuard(this.paths, { diagnostics: this.diagnostics })
    this.approvalAudit = new ApprovalAuditLogger(this.paths, { diagnostics: this.diagnostics })
    this.gateway = new LocalGatewayServer({
      core: this, pairing: this.pairing, lanTlsCert: this.lanTlsCert,
      policyGuard: this.remotePolicy,
      settings: this.settings,
      hostEpochId: this.hostEpochId,
      version: options?.appVersion,
      staticDir: options?.gatewayStaticDir,
      authTimeoutMs: options?.gatewayAuthTimeoutMs,
      diagnostics: this.diagnostics,
      remoteFiles: {
        listDirectory: async (projectId, relDir = '', worktreePath) =>
          this.files.listDirectory(await this.resolveProjectRootById(projectId, worktreePath), relDir, PatchbayCore.REMOTE_FILE_ACCESS),
        readProjectFile: async (projectId, relPath, worktreePath) =>
          this.files.readFile(await this.resolveProjectRootById(projectId, worktreePath), relPath, PatchbayCore.REMOTE_FILE_ACCESS),
        searchProjectFiles: async (projectId, query, limit = 40, opts) =>
          this.files.searchFiles(await this.resolveProjectRootById(projectId, opts?.worktreePath), query, limit, { ...opts, blockSensitivePaths: true }),
        resolveWorkspaceLink: async (projectId, rawHref, worktreePath) =>
          this.files.resolveLink(await this.resolveProjectRootById(projectId, worktreePath), rawHref, this.settings.get().previousRootPathsByProject?.[projectId], PatchbayCore.REMOTE_FILE_ACCESS),
        resolveTransferTarget: async (projectId, relPath, worktreePath) =>
          resolveRemoteTransferTargetAsync(await this.resolveProjectRootById(projectId, worktreePath), relPath, {
            resolveProjectFileAsync,
            isSensitiveProjectTargetAsync
          }),
        resolveProjectWorkRoot: (project, worktreePath) => this.worktreeRoots.resolveProjectWorkRoot(project, worktreePath),
        resolveSessionWorkRoot: (session, project) => this.worktreeRoots.resolveSessionWorkRoot(session, project)
      },
      onStatusChanged: (status) => {
        const enriched = this.enrichGatewayStatus(status)
        for (const listener of this.gatewayStatusListeners) {
          try {
            listener(enriched)
          } catch (err) {
            this.diagnostics.debugThrottled(
              'core.gateway-status-listener.error',
              formatDiagnosticError(err),
              'core.gateway-status-listener.error'
            )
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
        } catch (err) {
          this.diagnostics.debugThrottled(
            'core.remote-security-audit.error',
            { kind: event.kind, ...formatDiagnosticError(err) },
            'core.remote-security-audit.error'
          )
        }
        for (const listener of this.remoteSecurityListeners) {
          try {
            listener(event)
          } catch (err) {
            this.diagnostics.debugThrottled(
              'core.remote-security-listener.error',
              { kind: event.kind, ...formatDiagnosticError(err) },
              'core.remote-security-listener.error'
            )
          }
        }
      }
    })
    this.repo = new PatchbayRepository(this.database.db)
    this.probe = options?.probeService ?? new ProbeService()
    const updateDownloadFetchFn = options?.appUpdateDownloadFetchFn ?? (options?.appUpdateFetchFn as UpdateDownloadFetchFn | undefined)
    this.appUpdates = options?.appUpdateService ?? new AppUpdateService({
      appVersion: this.appVersion, now: this.nowFn, updatesDir: this.paths.updatesDir,
      ...(options?.appUpdateFetchFn ? { fetchFn: options.appUpdateFetchFn } : {}), ...(updateDownloadFetchFn ? { downloadFetchFn: updateDownloadFetchFn } : {}), ...(options?.appInstallEnvironment ? { installEnvironment: options.appInstallEnvironment } : {}),
      getSkippedVersion: () => this.settings.get().updates?.skippedVersion ?? null, getIncludePrerelease: () => this.settings.get().updates?.includePrerelease === true
    })
    this.modelDiscovery = options?.modelDiscoveryService ?? new ModelDiscoveryService({ getWorkBuddyCliPath: () => this.settings.get().workbuddyPath ?? null })
    this.agyQuota = options?.agyQuotaService ?? new AgyQuotaService()
    this.codexQuota = options?.codexQuotaService ?? new CodexQuotaService()
    this.engineAuth =
      options?.engineAuthService ??
      new EngineAuthService({
        getWorkBuddyCliPath: () => this.settings.get().workbuddyPath ?? null,
        now: this.nowFn,
        onAuthChanged: (engine) => {
          this.invalidateEngineCaches(engine)
        }
      })
    this.composerCatalog = new ComposerCatalogService()
    this.tunnelProbe = options?.tunnelProbeService ?? new TunnelProbeService(); this.tailscaleServe = options?.tailscaleServeService ?? new TailscaleServeService(); this.remoteDiagnostics = options?.remoteDiagnosticsService ?? new RemoteDiagnosticsService()
    this.files = new FileTreeService(this.paths, {
      getSvnExecutable: () => this.settings.get().svnPath || 'svn'
    })
    this.fileLock = new WorkspaceFileLock()
    this.quickEdit = new QuickEditService({ fileLock: this.fileLock })
    this.vcs = new VcsService(this.paths, this.settings, undefined, undefined, this.fileLock)
    this.worktrees = options?.worktreeService ?? new GitWorktreeService()
    this.worktreeRoots = createWorktreeRootResolver(this.worktrees)
    this.baselines = new BaselineManager(this.paths, this.repo)
    this.turnBaselines = new TurnBaselineTracker(this.vcs, this.baselines, this.paths.dataRoot)
    this.diff = new DiffService(this.baselines, this.vcs, { fileLock: this.fileLock })
    this.terminals = options?.terminals ?? new TerminalManager()
    this.autoCompact = new AutoCompactService(this.paths)
    this.ttl = new TtlCleanupService(this.paths, this.repo)
    this.messageStore = new SessionMessageStore(this.paths)
    this.sessionSearch = new SessionSearchService(this.paths, this.repo, { ftsIndex: options?.inMemoryDb ? null : new SessionFtsIndexService(this.paths, this.repo, { isBusy: () => !this.dbClosed && Boolean(this.turnExecution) && this.getActiveTaskSummary().totalActiveCount > 0, diagnostics: this.diagnostics, now: this.nowFn }) })
    this.messageStore.setOnMessagesWritten((id) => this.sessionSearch.markSessionDirty(id))
    if (this.database.appliedStagedRestore) this.sessionSearch.resetPersistentIndexForReconcile(true)
    this.diagnosticBundle = new DiagnosticBundleService({ paths: this.paths, getSettings: () => this.settings.get(), runDoctorDiagnostics: () => this.runDoctorDiagnostics(), getRuntimeDiagnostics: () => this.getRuntimeDiagnostics(), getDatabaseTableCounts: () => collectDatabaseTableCounts(this.database.db), getSearchIndexStatus: () => this.sessionSearch.getIndexStatus(), getCacheStats: () => this.getCacheStats(), appVersion: this.appVersion, now: this.nowFn })
    this.subagentInspector =
      options?.subagentInspectorService ?? new SubagentInspectorService({ now: options?.now })
    this.events = new EventRingBuffer(500)
    this.handoffs = new HandoffStore(this.paths)
    this.handoffPack = new HandoffPackService({
      repo: this.repo,
      handoffs: this.handoffs,
      messageStore: this.messageStore,
      diff: this.diff,
      vcs: this.vcs,
      resolveSessionWorkRoot: this.worktreeRoots.resolveSessionWorkRoot
    })
    this.plugins = new PluginService(this.repo)
    this.analytics = new UsageAnalyticsService(this.database.db)
    this.localUsageScanner = new LocalUsageScannerService({
      now: options?.now,
      cacheFilePath: path.join(this.paths.dataRoot, 'local-usage-scan-cache-v1.json')
    })
    this.externalIde =
      options?.externalIdeService ??
      new ExternalIdeService(this.settings, options?.externalIdeDeps)
    this.backup = new DataBackupService({
      paths: this.paths,
      database: this.database,
      settings: this.settings,
      appVersion: options?.appVersion ?? '0.1.0',
      now: options?.now,
      diagnostics: this.diagnostics
    })
    this.cliHistoryImport = new CliHistoryImportService(this.repo, this.messageStore, {
      now: options?.now,
      ...options?.cliHistoryImportOptions
    })

    this.hostMcp = new PatchbayHostMcpServer(
      createHostMcpCoreBridge({
        core: this,
        repo: this.repo,
        messageStore: this.messageStore,
        sessionSearch: this.sessionSearch,
        modelsByEngine: this.modelsByEngine,
        engineQuotas: this.engineQuotas,
        getTurnExecution: () => this.turnExecution,
        settings: this.settings,
        dataRoot: this.paths.dataRoot,
        getSessionDiffCoordinator: () => this.sessionDiffCoordinator,
        handoffs: this.handoffs,
        getOrchestration: () => this.orchestration,
        assertNotClosing: () => this.assertNotClosing(),
        emitSessionEvent: (sessionId, event) => this.emitSessionEvent(sessionId, event)
      }),
      options?.now
    )

    const resolveHostMcp = (sessionId: string) => this.hostMcp.issueSessionEndpoint(sessionId)
    const isApprovalForced = (sessionId: string): boolean => {
      const ctx = this.turnExecution.getTurnSecurityContext(sessionId)
      return isTurnApprovalForced(ctx)
    }

    this.adapters = {
      agy: options?.adapters?.agy ?? new AgyAcpAdapter({ resolveHostMcp, isApprovalForced, sharedIdlePool: this.sharedIdlePool }),
      codex: options?.adapters?.codex ?? new CodexAppServerAdapter({ resolveHostMcp, isApprovalForced, sharedIdlePool: this.sharedIdlePool }),
      workbuddy: options?.adapters?.workbuddy ?? new WorkBuddyAcpAdapter({ resolveHostMcp, isApprovalForced, sharedIdlePool: this.sharedIdlePool, getCustomCliPath: () => this.settings.get().workbuddyPath ?? null })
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
        this.sessionLifecycle.clearSessionSnoozeIfActive(sessionId, emitEvent),
      hasActiveTurn: (sessionId) => this.turnExecution.hasActiveTurn(sessionId),
      getTurnSecurityContext: (sessionId) => this.turnExecution.getTurnSecurityContext(sessionId),
      resolveSessionWorkRootSync: this.worktreeRoots.resolveSessionWorkRootSync
    })

    this.sessionDiffCoordinator = new SessionDiffCoordinator({
      repo: this.repo,
      vcs: this.vcs,
      baselines: this.baselines,
      diff: this.diff,
      turnBaselines: this.turnBaselines,
      closingBaselines: this.closingBaselines,
      isDbClosed: () => this.dbClosed,
      isDisposing: () => Boolean(this.disposePromise),
      requireProject: (projectId) => this.sessionLifecycle.requireProject(projectId),
      resolveSessionWorkRoot: this.worktreeRoots.resolveSessionWorkRoot,
      resolveValidatedProjectWorkRoot: this.worktreeRoots.resolveProjectWorkRoot
    })

    registerCoreAsyncHooks(this, { search: (i) => (this.assertNotClosing(), this.sessionSearch.searchAsync(i)), listDiffs: (s) => this.sessionDiffCoordinator.listSessionDiffsAsync(s), getMessages: (s) => (this.assertNotClosing(), this.messageStore.readMessagesAsync(s)), getWorkspace: () => (this.assertNotClosing(), this.sessionLifecycle.getWorkspaceAsync()) })

    const sessionReference = new SessionReferenceService({
      repo: this.repo,
      messageStore: this.messageStore,
      diff: this.diff,
      hasActiveTurn: (sessionId) => this.turnExecution.hasActiveTurn(sessionId),
      resolveSessionWorkRoot: this.worktreeRoots.resolveSessionWorkRoot
    })

    this.turnExecution = new TurnExecutionService({
      paths: this.paths,
      repo: this.repo,
      settings: this.settings,
      adapters: this.adapters,
      messageStore: this.messageStore,
      sessionReference,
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
      assertSessionAvailable: (sessionId) => this.sessionLifecycle.assertSessionAvailable(sessionId),
      isDeletingSession: (sessionId) => this.sessionLifecycle.isDeletingSession(sessionId),
      isDeletingProject: (projectId) => this.sessionLifecycle.isDeletingProject(projectId),
      isSwitchingEngine: (sessionId) => this.sessionLifecycle.isSwitchingEngine(sessionId),
      isWorktreeRemoving: (worktreePath) => this.sessionLifecycle.isWorktreeRemoving(worktreePath),
      getSessionModeCeiling: (sessionId) => this.runbooks?.getActiveStepModeCeiling(sessionId) ?? null,
      getClosingBaseline: (sessionId) => this.sessionDiffCoordinator.getClosingBaseline(sessionId),
      finalizeTurnBaselines: (sessionId, opts) => this.finalizeTurnBaselines(sessionId, opts),
      emitSessionEvent: (sessionId, event) => this.emitSessionEvent(sessionId, event),
      getSessionPinnedSkill: (sessionId) => this.sessionLifecycle.getSessionPinnedSkill(sessionId),
      clearSessionSnoozeIfActive: (sessionId, emitEvent) =>
        this.sessionLifecycle.clearSessionSnoozeIfActive(sessionId, emitEvent),
      clearColdStartInterrupted: (sessionId) =>
        this.sessionLifecycle.clearColdStartInterrupted(sessionId),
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
      },
      resolveSessionWorkRoot: this.worktreeRoots.resolveSessionWorkRoot
    })

    this.sessionLifecycle = new SessionLifecycleService({
      paths: this.paths,
      repo: this.repo,
      settings: this.settings,
      vcs: this.vcs,
      worktrees: this.worktrees,
      fileLock: this.fileLock,
      terminals: this.terminals,
      events: this.events,
      hostMcp: this.hostMcp,
      messageStore: this.messageStore,
      sessionSearch: this.sessionSearch,
      handoffs: this.handoffs,
      handoffPack: this.handoffPack,
      adapters: this.adapters,
      approvalPolicy: this.approvalPolicy,
      turnExecution: this.turnExecution,
      diffCoordinator: this.sessionDiffCoordinator,
      coldStartInterruptedSessions: this.coldStartInterruptedSessions,
      nowFn: this.nowFn,
      isDbClosed: () => this.dbClosed,
      isDisposing: () => Boolean(this.disposePromise),
      assertNotClosing: () => this.assertNotClosing(),
      updateSettings: (patch) => this.updateSettings(patch),
      emitSessionEvent: (sessionId, event) => this.emitSessionEvent(sessionId, event),
      clearSessionModelCache: (sessionId) => {
        this.modelsBySession.delete(sessionId)
      },
      clearSessionRateLimitCache: (sessionId) => {
        this.rateLimitBySession.delete(sessionId)
      },
      clearAllSessionRuntimeCaches: () => {
        this.modelsBySession.clear()
        this.rateLimitBySession.clear()
      },
      isRunbookUsingProject: (pid) => this.runbooks?.isProjectInUse(pid) ?? false,
      isRunbookUsingWorktree: (wt) => this.runbooks?.isWorktreeInUse(wt) ?? false,
      onSessionDeleting: (sid) => this.runbooks?.notifySessionDeleting(sid),
      waitRunbookSessionReleased: (sid) => this.runbooks?.waitForSessionReleased(sid) ?? Promise.resolve(),
      onProjectDeleting: (pid) => this.runbooks?.notifyProjectDeleting(pid),
      waitRunbookProjectReleased: (pid) => this.runbooks?.waitForProjectReleased(pid) ?? Promise.resolve(),
      sendPrompt: (input, opts) => this.sendPrompt(input, opts),
      resolveSessionWorkRoot: this.worktreeRoots.resolveSessionWorkRoot,
      resolveValidatedProjectWorkRoot: this.worktreeRoots.resolveProjectWorkRoot,
      diagnostics: this.diagnostics
    })

    this.sessionLifecycle.reconcileColdStartInterruptedSessions()
    this.sessionLifecycle.bootstrapSnoozeTimers()

    this.orchestration = new OrchestrationTopologyService({
      repo: this.repo,
      messageStore: this.messageStore,
      getSessionRuntime: (sid) => this.getSessionRuntime(sid),
      listActiveTurnUsageSnapshots: () => this.turnExecution.listActiveTurnUsageSnapshots(),
      listSessionDiffs: (sid) => this.sessionDiffCoordinator.listSessionDiffsAsync(sid),
      listWorktrees: (pid, opts) => this.sessionLifecycle.listWorktrees(pid, opts),
      hasActiveTurn: (sid) => this.turnExecution.hasActiveTurn(sid),
      abortTurn: (sid) => this.turnExecution.abortTurn(sid),
      onSubtreeAborted: (sids) => this.runbooks?.notifyExternalSubtreeAbort(sids),
      now: this.nowFn
    })

    this.runbooks = new RunbookService({
      paths: this.paths,
      repo: this.repo,
      createSession: (input) => this.createSession(input),
      sendPrompt: (input) => this.sendPrompt(input),
      readSessionMessages: (sid) => this.messageStore.readMessages(sid),
      handoffs: this.handoffs,
      recordOrchestrationDispatch: (sid, meta) => this.orchestration.recordDispatch(sid, meta),
      listWorktrees: (pid, opts) => this.sessionLifecycle.listWorktrees(pid, opts),
      createWorktree: (pid, input) => this.sessionLifecycle.createWorktree(pid, input),
      resolveSessionWorkRoot: this.worktreeRoots.resolveSessionWorkRoot,
      abortOrchestrationSubtree: (rootId) => this.orchestration.abortOrchestrationSubtree(rootId),
      abortTurn: (sid) => this.turnExecution.abortTurn(sid),
      isDeletingProject: (pid) => this.sessionLifecycle.isDeletingProject(pid),
      isDeletingSession: (sid) => this.sessionLifecycle.isDeletingSession(sid),
      isWorktreeRemoving: (wt) => this.sessionLifecycle.isWorktreeRemoving(wt),
      isRestoringBackup: () => this.restoringBackup,
      ...(options?.runbookCheckRunner ? { runCheckCommand: options.runbookCheckRunner } : {}),
      now: this.nowFn
    })
  }

  // ---------------- Session Metadata & Snooze ----------------

  getSessionPinnedSkill(sessionId: string): PinnedSkillBinding | null {
    return this.sessionLifecycle.getSessionPinnedSkill(sessionId)
  }

  reconcileExpiredSnoozes(now = this.nowFn()): string[] {
    return this.sessionLifecycle.reconcileExpiredSnoozes(now)
  }

  // ---------------- Event Subscriptions ----------------

  subscribeSessionEvents(listener: (envelope: EventEnvelope) => void): () => void {
    this.sessionListeners.add(listener)
    return () => { this.sessionListeners.delete(listener) }
  }

  subscribeSettingsChanged(listener: (settings: PatchbaySettings) => void): () => void {
    this.settingsListeners.add(listener)
    return () => { this.settingsListeners.delete(listener) }
  }

  subscribeGatewayStatusChanged(listener: (status: RemoteGatewayStatus) => void): () => void {
    this.gatewayStatusListeners.add(listener)
    return () => { this.gatewayStatusListeners.delete(listener) }
  }

  subscribeRemoteSecurityEvents(listener: (event: RemoteDeviceSecurityEvent) => void): () => void {
    this.remoteSecurityListeners.add(listener)
    return () => { this.remoteSecurityListeners.delete(listener) }
  }

  subscribeProjectRelocated(listener: (e: { projectId: string; previousRootPath: string; nextRootPath: string }) => void): () => void {
    return this.sessionLifecycle.subscribeProjectRelocated(listener)
  }

  setPowerAwakeStateProvider(provider: (() => boolean) | null): void {
    this.powerAwakeStateProvider = provider
  }

  private enrichGatewayStatus(status: RemoteGatewayStatus): RemoteGatewayStatus {
    if (!this.powerAwakeStateProvider) return status
    let keepAwakeActive = false
    try {
      keepAwakeActive = this.powerAwakeStateProvider() === true
    } catch (err) {
      keepAwakeActive = false
      this.diagnostics.debugThrottled(
        'core.power-awake-provider.error',
        formatDiagnosticError(err),
        'core.power-awake-provider.error'
      )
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
    const counted = new Set<string>([...waitingSessionIds, ...runningSessionIds])
    const extraRunbookCount = this.runbooks?.countActiveRunsWithoutTurn(counted) ?? 0
    const runningCount = runningSessionIds.size + extraRunbookCount
    const waitingApprovalCount = waitingSessionIds.size
    return {
      runningCount,
      waitingApprovalCount,
      totalActiveCount: runningCount + waitingApprovalCount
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

  probeTunnels(): Promise<TunnelProbeResult> { const s = this.gateway.getStatus(); return this.tunnelProbe.probeAll(s.port ?? this.settings.get().remoteGateway?.port ?? 39281, { expectedHostEpochId: this.hostEpochId, verifyHealth: s.running }) }
  private get tailscaleDeps(): HostTailscaleServeDeps {
    return { getGatewayStatus: () => this.gateway.getStatus(), getRemoteGatewayConfig: () => this.settings.get().remoteGateway!, hostEpochId: this.hostEpochId, updatePublicBaseUrl: (publicBaseUrl) => { this.updateSettings({ remoteGateway: { ...this.settings.get().remoteGateway!, publicBaseUrl } }) }, writeAudit: (e) => this.remotePolicy.writeAudit({ event: 'rpc', level: 'L3', ...e }) }
  }
  configureTailscaleServe(options?: TailscaleServeOptions): Promise<TailscaleServeActionResult> { this.assertNotClosing(); return this.tailscaleServe.configureForHost(this.tailscaleDeps, options?.httpsPort) }
  removeTailscaleServe(options?: TailscaleServeOptions): Promise<TailscaleServeActionResult> { this.assertNotClosing(); return this.tailscaleServe.removeForHost(this.tailscaleDeps, options?.httpsPort) }

  listLanInterfaces(): LanNetworkInterface[] { return listPrivateLanInterfaces() }
  async rotateLanTlsCert(): Promise<RemoteGatewayStatus> { this.assertNotClosing(); const s = await this.gateway.rotateLanTlsCert(); this.remotePolicy.writeAudit({ event: 'rpc', level: 'L3', method: 'rotateLanTlsCert', allowed: true }); return this.enrichGatewayStatus(s) }

  async startGateway(options?: { onlyIfRunning?: boolean }): Promise<RemoteGatewayStatus> {
    this.assertNotClosing()
    return this.enrichGatewayStatus(await this.gateway.start(options?.onlyIfRunning ? { onlyIfRunning: true } : undefined))
  }

  async stopGateway(): Promise<RemoteGatewayStatus> {
    await this.gateway.stop()
    return this.enrichGatewayStatus(this.gateway.getStatus())
  }

  createPairingCode(options?: CreatePairingCodeOptions): PairingTicketView {
    const s = this.gateway.getStatus(), lt = s.lanTls, allowedKind = options?.allowedKind
    const baseUrl = s.publicBaseUrl ?? s.baseUrl ?? 'http://127.0.0.1:' + this.settings.get().remoteGateway!.port
    const ticket = this.pairing.createPairingCode(baseUrl, lt?.running && lt.urls.length && lt.tlsPinSha256 ? { lanUrls: lt.urls, tlsPinSha256: lt.tlsPinSha256, allowedKind } : { allowedKind })
    this.remotePolicy.writeAudit({ event: 'pair.created', allowed: true }); return ticket
  }

  listPairedDevices(): PairedDeviceInfo[] {
    return this.pairing.listDevices(this.gateway.activeConnectionCounts())
  }

  revokePairedDevice(deviceId: string): void {
    const device = this.pairing.revokeDevice(deviceId)
    if (device) {
      this.remotePolicy.writeAudit({
        event: 'device.revoked',
        deviceId,
        deviceKind: device.deviceKind,
        allowed: true
      })
    }
  }

  listRemoteAuditLogs(limit?: number): RemoteAuditEntry[] {
    return this.remotePolicy.listAuditLogs(limit)
  }

  diagnoseRemoteConnectivity(input: RemoteDiagnosticInput): Promise<RemoteDiagnosticReport> {
    const gatewayStatus = this.enrichGatewayStatus(this.gateway.getStatus())
    const configuredPort = this.settings.get().remoteGateway?.port ?? 39281
    return this.remoteDiagnostics.diagnose(
      input,
      input?.mode === 'host-self-check'
        ? { gatewayStatus, hostEpochId: this.hostEpochId, configuredPort }
        : undefined
    )
  }

  subscribeTerminalEvents(listener: (event: TerminalEvent) => void): () => void {
    return this.terminals.subscribe(listener)
  }

  private emitSessionEvent(sessionId: string, event: UnifiedEvent): EventEnvelope {
    if (event.type === 'turn.completed') {
      this.runbooks?.notifyExternalTurnCompleted(sessionId, event.stopReason)
    }
    const envelope = this.events.push(sessionId, event)
    for (const listener of [...this.sessionListeners]) {
      try {
        listener(envelope)
      } catch (err) {
        // Isolate subscriber exceptions so remaining windows/transports and adapter callbacks never break
        this.diagnostics.debugThrottled(
          'core.session-listener.error',
          { sessionId, eventType: event.type, ...formatDiagnosticError(err) },
          'core.session-listener.error'
        )
      }
    }
    return envelope
  }

  // ---------------- Environment & Settings ----------------

  async probeEnvironment(options?: { svnPathOverride?: string | null; workbuddyPathOverride?: string | null }): Promise<EnvironmentProbeResult> {
    const cfg = this.settings.get()
    const svnPath = options && Object.prototype.hasOwnProperty.call(options, 'svnPathOverride') ? options.svnPathOverride ?? null : cfg.svnPath
    const hasWbOverride = Boolean(options) && Object.prototype.hasOwnProperty.call(options, 'workbuddyPathOverride')
    const workbuddyPath = hasWbOverride ? options?.workbuddyPathOverride ?? null : cfg.workbuddyPath ?? null
    return this.probe.probeAll({ svnPath, ...(hasWbOverride || workbuddyPath !== null ? { workbuddyPath } : {}) })
  }

  async runDoctorDiagnostics(): Promise<DoctorDiagnosticsReport> {
    const cfg = this.settings.get()
    return this.probe.runDoctorDiagnostics({
      settingsPath: this.paths.settingsPath,
      dataRoot: this.paths.dataRoot,
      svnPath: cfg.svnPath,
      workbuddyPath: cfg.workbuddyPath ?? null,
      appVersion: this.appVersion,
      checkDatabase: () =>
        this.dbClosed
          ? { ok: false, details: ['数据库连接已关闭'] }
          : runQuickCheckOnDatabase(this.database.db),
      checkSearchIndex: () => ({ status: this.sessionSearch.getIndexStatus(), health: this.sessionSearch.checkIndexHealth() })
    })
  }

  getSearchIndexStatus(): SessionSearchIndexStatus { this.assertNotClosing(); return this.sessionSearch.getIndexStatus() }
  rebuildSearchIndex(): Promise<RebuildSearchIndexResult> { this.assertNotClosing(); return this.sessionSearch.rebuildIndexAsync() }
  exportDiagnosticsZip(destPath: string, options?: DiagnosticZipExportOptions): Promise<DiagnosticZipExportResult> { this.assertNotClosing(); return this.diagnosticBundle.exportBundleAsync(destPath, options) }

  getAppUpdateStatus(): AppUpdateCheckResult | null { return this.appUpdates.getCachedStatus() }
  checkAppUpdates(options?: AppUpdateCheckOptions): Promise<AppUpdateCheckResult> { this.assertNotClosing(); return this.appUpdates.checkForUpdates(options) }
  checkCliUpdates(): Promise<CliUpdatesCheckResult> { this.assertNotClosing(); return this.probe.checkCliUpdates({ workbuddyPath: this.settings.get().workbuddyPath ?? null }) }

  async listEngineModels(
    engine: EngineId,
    options?: { refresh?: boolean }
  ): Promise<ModelOption[]> {
    const forceRefresh = options?.refresh === true
    const existing = this.modelsByEngine.get(engine)
    if (!forceRefresh && existing && existing.length > 0) return existing
    const wbEpochAtStart = engine === 'workbuddy' ? this.workbuddyConfigEpoch : 0
    const discovered = await this.modelDiscovery.discover(engine, { refresh: forceRefresh })
    if (engine === 'workbuddy' && wbEpochAtStart !== this.workbuddyConfigEpoch) {
      return this.modelsByEngine.get('workbuddy') ?? []
    }
    if (discovered.length > 0) {
      const merged = mergeModelOptionsWithThoughtLevels(existing, discovered)
      this.modelsByEngine.set(engine, merged)
      return merged
    }
    return existing ?? []
  }

  async getComposerCatalog(input: { engine: EngineId; projectId?: string | null; worktreePath?: string | null; refresh?: boolean }): Promise<ComposerCatalogResult> {
    const project = input.projectId ? this.repo.getProject(input.projectId) : null
    const projectRoot = project ? await this.worktreeRoots.resolveProjectWorkRoot(project, input.worktreePath) : null
    return this.composerCatalog.getCatalogAsync({ engine: input.engine, projectRoot, refresh: input.refresh })
  }

  getSettings(): PatchbaySettings {
    return this.settings.get()
  }

  updateSettings(patch: Partial<PatchbaySettings>): PatchbaySettings {
    const prevWorkBuddyPath = this.settings.get().workbuddyPath ?? null
    const updated = this.settings.update(patch)
    if ((updated.workbuddyPath ?? null) !== prevWorkBuddyPath) {
      this.workbuddyConfigEpoch += 1
      this.modelsByEngine.delete('workbuddy')
      this.modelDiscovery.invalidate('workbuddy')
      if (!this.dbClosed) {
        for (const session of this.repo.listSessions()) {
          if (session.engine === 'workbuddy') {
            this.modelsBySession.delete(session.id)
          }
        }
      }
      this.engineAuth?.clearCache?.('workbuddy')
    }
    this.turnWatchdog.syncConfig()
    if (patch.remoteGateway !== undefined) {
      this.gateway.broadcastPolicyUpdated()
    }
    for (const listener of this.settingsListeners) {
      try {
        listener(structuredClone(updated))
      } catch (err) {
        // Ignore subscriber errors during settings broadcast
        this.diagnostics.debugThrottled(
          'core.settings-listener.error',
          formatDiagnosticError(err),
          'core.settings-listener.error'
        )
      }
    }
    return updated
  }

  // ---------------- Projects & Single-Layer Groups ----------------

  getWorkspace(): WorkspaceSnapshot {
    return this.sessionLifecycle.getWorkspace()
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
    this.sessionLifecycle.deleteProjectGroup(id)
  }

  reorderProjectGroups(orderedIds: string[]): void {
    this.repo.reorderProjectGroups(orderedIds)
  }

  createProject(input: CreateProjectInput): Project {
    return this.sessionLifecycle.createProject(input)
  }

  updateProject(id: string, patch: UpdateProjectPatch): Project {
    return this.sessionLifecycle.updateProject(id, patch)
  }

  async relocateProject(id: string, nextRootPath: string, options?: RelocateProjectOptions): Promise<RelocateProjectResult> {
    return this.sessionLifecycle.relocateProject(id, nextRootPath, options)
  }

  async deleteProject(id: string): Promise<void> {
    return this.sessionLifecycle.deleteProject(id)
  }

  reorderProjects(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void {
    this.repo.reorderProjects(items)
  }

  listWorktrees(projectId: string, options?: { includeStatus?: boolean }): Promise<WorktreeInfo[]> { return this.sessionLifecycle.listWorktrees(projectId, options) }
  createWorktree(projectId: string, input?: CreateWorktreeInput): Promise<WorktreeInfo> { return this.sessionLifecycle.createWorktree(projectId, input) }
  removeWorktree(projectId: string, input: RemoveWorktreeInput): Promise<RemoveWorktreeResult> { return this.sessionLifecycle.removeWorktree(projectId, input) }
  pruneWorktrees(projectId: string): Promise<PruneWorktreesResult> { return this.sessionLifecycle.pruneWorktrees(projectId) }

  // ---------------- Sessions & Single-Layer Session Groups ----------------

  createSessionGroup(input: { projectId: string; name: string }): SessionGroup {
    return this.repo.createSessionGroup(input)
  }

  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): SessionGroup {
    return this.sessionLifecycle.updateSessionGroup(id, patch)
  }

  deleteSessionGroup(id: string): void {
    this.sessionLifecycle.deleteSessionGroup(id)
  }

  reorderSessionGroups(projectId: string, orderedIds: string[]): void {
    this.repo.reorderSessionGroups(projectId, orderedIds)
  }

  createSession<T extends CreateSessionInput>(input: T): CreateSessionReturn<T> {
    return this.sessionLifecycle.createSession(input)
  }

  async switchEmptySessionEngine(sessionId: string, targetEngine: EngineId): Promise<Session> {
    return this.sessionLifecycle.switchEmptySessionEngine(sessionId, targetEngine)
  }

  updateSession(id: string, patch: UpdateSessionPatch): Session {
    return this.sessionLifecycle.updateSession(id, patch)
  }

  reorderSessions(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): void {
    this.repo.reorderSessions(items)
  }

  async batchSessions(action: SessionBatchAction): Promise<void> {
    return this.sessionLifecycle.batchSessions(action)
  }

  async deleteSession(id: string): Promise<void> {
    return this.sessionLifecycle.deleteSession(id)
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
    this.sessionLifecycle.assertSessionAvailable(sessionId)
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
      reasoningSummary: normalizeSessionReasoningSummary(meta?.reasoningSummary),
      latestSeq: this.events.getLastSeq(sessionId),
      hasActiveTurn: this.turnExecution.hasActiveTurn(sessionId)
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

  async setSessionMode(
    sessionId: string,
    mode: UnifiedMode,
    opts?: { isRemoteTriggered?: boolean }
  ): Promise<Session> {
    return this.turnExecution.setSessionMode(sessionId, mode, opts)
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

  async sendPrompt(input: SendPromptInput, opts?: SendPromptOptions): Promise<void> {
    return this.turnExecution.sendPrompt(input, opts)
  }

  startPromptAsync(input: SendPromptInput, opts?: SendPromptOptions): Promise<void> {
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
    this.runbooks?.notifyExternalTurnAbort(sessionId, '步骤会话回合已被外部中止')
    return this.turnExecution.abortTurn(sessionId)
  }

  async forceStopSession(sessionId: string): Promise<void> {
    this.runbooks?.notifyExternalTurnAbort(sessionId, '步骤会话已被强制停止')
    return this.turnExecution.forceStopSession(sessionId)
  }

  async triggerCompact(sessionId: string, reason = '手动触发上下文压缩'): Promise<void> {
    return this.turnExecution.triggerCompact(sessionId, reason)
  }

  async stageImageAttachment(input: {
    sessionId: string
    fileName: string
    mimeType: string
    base64Data: string
  }): Promise<StagedAttachment> {
    if (!input || typeof input.sessionId !== 'string' || !this.repo.getSession(input.sessionId)) {
      throw new Error(`Session not found: ${input?.sessionId}`)
    }
    return this.files.stageImageAttachment(input)
  }

  async readSessionAttachment(input: {
    sessionId: string
    absPath: string
    mimeType?: string
  }): Promise<{ dataUrl: string; mimeType: string; size: number } | null> {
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
    const effectiveRootPath = this.worktreeRoots.resolveSessionWorkRootSync(session, project)
    return formatSessionMarkdown({ project, session, messages, usageSummary, options, effectiveRootPath })
  }

  // ---------------- Files & Link Interception ----------------
  private static readonly REMOTE_FILE_ACCESS = { blockSensitivePaths: true, allowEnclosingVcsRoot: false } as const
  private resolveProjectRootById(projectId: string, worktreePath?: string | null): Promise<string> {
    return this.worktreeRoots.resolveProjectWorkRoot(this.sessionLifecycle.requireProject(projectId), worktreePath)
  }
  async listDirectory(projectId: string, relDir = '', worktreePath?: string | null): Promise<FileTreeEntry[]> {
    return this.files.listDirectory(await this.resolveProjectRootById(projectId, worktreePath), relDir)
  }
  async readProjectFile(projectId: string, relPath: string, worktreePath?: string | null): Promise<FileContentResult> {
    return this.files.readFile(await this.resolveProjectRootById(projectId, worktreePath), relPath)
  }
  async writeProjectFile(input: WriteProjectFileInput): Promise<WriteProjectFileResult> {
    this.assertNotClosing()
    return this.quickEdit.writeProjectFile(input, {
      getProject: (id) => (this.sessionLifecycle.isDeletingProject(id) ? null : this.repo.getProject(id)),
      resolveProjectWorkRoot: async (project, worktreePath) => {
        if (worktreePath && this.sessionLifecycle.isWorktreeRemoving(worktreePath)) throw new Error('目标 Worktree 正在删除中')
        const resolved = await this.worktreeRoots.resolveProjectWorkRoot(project, worktreePath)
        if (worktreePath && this.sessionLifecycle.isWorktreeRemoving(resolved)) throw new Error('目标 Worktree 正在删除中')
        return resolved
      }
    })
  }
  async searchProjectFiles(projectId: string, query: string, limit = 40, options?: { includeDirectories?: boolean; worktreePath?: string | null }): Promise<FileSearchMatch[]> {
    return this.files.searchFiles(await this.resolveProjectRootById(projectId, options?.worktreePath), query, limit, options)
  }
  async resolveWorkspaceLink(projectId: string, rawHref: string, worktreePath?: string | null) {
    return this.files.resolveLink(await this.resolveProjectRootById(projectId, worktreePath), rawHref, this.settings.get().previousRootPathsByProject?.[projectId])
  }

  async readExternalFile(rawHref: string): Promise<ExternalFileContentResult> {
    return this.files.readExternalFile(rawHref)
  }

  // ---------------- Full-File Inline Diff & Baseline ----------------

  private finalizeTurnBaselines(
    sessionId: string,
    opts?: { interrupted?: boolean; turnToken?: string }
  ): Promise<void> {
    return this.sessionDiffCoordinator.finalizeTurnBaselines(sessionId, opts)
  }

  listSessionDiffs(sessionId: string): FileDiffSummary[] | Promise<FileDiffSummary[]> {
    return this.sessionDiffCoordinator.listSessionDiffs(sessionId)
  }

  async getFileDiff(projectId: string, relPath: string, opts: { sessionId?: string | null; source: DiffBaselineSource; maxFullBytes?: number; worktreePath?: string | null }): Promise<FileDiffView> {
    return this.sessionDiffCoordinator.getFileDiff(projectId, relPath, opts)
  }

  captureBaseline(sessionId: string, relPath: string): void | Promise<void> {
    return this.sessionDiffCoordinator.captureBaseline(sessionId, relPath)
  }

  async acceptDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.acceptDiffHunk(sessionId, relPath, hunkIndex, opts)
  }

  async revertDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.revertDiffHunk(sessionId, relPath, hunkIndex, opts)
  }

  async acceptAllDiff(
    sessionId: string,
    relPath: string,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.acceptAllDiff(sessionId, relPath, opts)
  }

  async revertAllDiff(
    sessionId: string,
    relPath: string,
    opts?: SessionDiffMutationOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.revertAllDiff(sessionId, relPath, opts)
  }

  async undoDiffAction(
    sessionId: string,
    relPath: string,
    opts?: SessionUndoDiffOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.undoDiffAction(sessionId, relPath, opts)
  }

  async revertVcsDiffHunk(
    projectId: string,
    relPath: string,
    hunkIndex: number,
    opts?: VcsDiffMutationOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.revertVcsDiffHunk(projectId, relPath, hunkIndex, opts)
  }

  async revertAllVcsDiff(
    projectId: string,
    relPath: string,
    opts?: VcsDiffMutationOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.revertAllVcsDiff(projectId, relPath, opts)
  }

  async undoVcsDiffAction(
    projectId: string,
    relPath: string,
    opts?: VcsUndoDiffOptions
  ): Promise<DiffMutationResult> {
    return this.sessionDiffCoordinator.undoVcsDiffAction(projectId, relPath, opts)
  }

  // ---------------- Unified VCS (Git & SVN) ----------------

  getVcsKind(projectId: string): VcsKind {
    return this.sessionDiffCoordinator.getVcsKind(projectId)
  }

  async getVcsStatus(projectId: string, worktreePath?: string | null): Promise<VcsFileStatus[]> { return this.sessionDiffCoordinator.getVcsStatus(projectId, worktreePath) }
  async getVcsBranch(projectId: string, worktreePath?: string | null): Promise<string | null> { return this.sessionDiffCoordinator.getVcsBranch(projectId, worktreePath) }
  async getVcsLog(projectId: string, opts: { limit: number; filePath?: string; offset?: number; worktreePath?: string | null }): Promise<VcsCommit[]> { return this.sessionDiffCoordinator.getVcsLog(projectId, opts) }
  async getVcsCommitDiff(projectId: string, rev: string, worktreePath?: string | null): Promise<VcsFileDiff[]> { return this.sessionDiffCoordinator.getVcsCommitDiff(projectId, rev, worktreePath) }
  async getVcsBlame(projectId: string, relPath: string, worktreePath?: string | null): Promise<VcsBlameLine[]> { return this.sessionDiffCoordinator.getVcsBlame(projectId, relPath, worktreePath) }
  async vcsRevertFiles(projectId: string, relPaths: string[], sessionId?: string | null, worktreePath?: string | null): Promise<VcsDiscardResult[]> { return this.sessionDiffCoordinator.vcsRevertFiles(projectId, relPaths, sessionId, worktreePath) }
  vcsRestoreTrash(projectId: string, relPath: string, trashPath: string, worktreePath?: string | null): void | Promise<void> { return this.sessionDiffCoordinator.vcsRestoreTrash(projectId, relPath, trashPath, worktreePath) }
  async vcsCommit(projectId: string, relPaths: string[], message: string, worktreePath?: string | null): Promise<string> { return this.sessionDiffCoordinator.vcsCommit(projectId, relPaths, message, worktreePath) }

  // ---------------- Persistent Terminals (Project-Scoped) ----------------

  listTerminals(projectId: string): TerminalTabInfo[] {
    return this.terminals.listByProject(projectId)
  }

  createTerminal<W extends string | null | undefined = undefined>(projectId: string, title?: string, worktreePath?: W): W extends string ? Promise<TerminalTabInfo> : TerminalTabInfo {
    const project = this.sessionLifecycle.requireProject(projectId)
    const shellPreset = this.settings.get().workbench?.terminalShell ?? 'auto'
    const res = typeof worktreePath === 'string' && worktreePath.trim()
      ? (this.sessionLifecycle.isWorktreeRemoving(worktreePath)
          ? Promise.reject(new Error('目标 Worktree 正在删除中，无法打开终端'))
          : this.worktreeRoots.resolveProjectWorkRoot(project, worktreePath).then((root) => {
              if (this.sessionLifecycle.isWorktreeRemoving(worktreePath) || this.sessionLifecycle.isWorktreeRemoving(root)) throw new Error('目标 Worktree 正在删除中，无法打开终端')
              return this.terminals.create(projectId, root, title, shellPreset)
            }))
      : this.terminals.create(projectId, project.rootPath, title, shellPreset)
    return res as W extends string ? Promise<TerminalTabInfo> : TerminalTabInfo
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

  getCacheStats(): Promise<CacheStats> {
    return this.ttl.getCacheStats(this.settings.get().ttl)
  }

  runTtlCleanup(options?: { forceTmpAndTrash?: boolean }): Promise<TtlCleanupResult> {
    const activeSessionIds = new Set<string>()
    this.sessionLifecycle.collectActiveSessionIds(activeSessionIds)
    this.turnExecution.collectActiveSessionIds(activeSessionIds)
    this.approvalPolicy.collectActiveSessionIds(activeSessionIds)
    this.runbooks.collectActiveSessionIds(activeSessionIds)
    return this.ttl.runCleanup(this.settings.get().ttl, {
      ...options,
      activeSessionIds
    })
  }

  // ---------------- Session Handoffs, Engine Switch & Lineage (P2.2) ----------------

  listSessionHandoffs(sessionId: string): HandoffFileMeta[] {
    return this.sessionLifecycle.listSessionHandoffs(sessionId)
  }

  readSessionHandoff(sessionId: string, fileName: string): HandoffFileContent {
    return this.sessionLifecycle.readSessionHandoff(sessionId, fileName)
  }

  async prepareEngineSwitchHandoff(
    sessionId: string,
    targetEngine: EngineId
  ): Promise<EngineSwitchPreview> {
    return this.sessionLifecycle.prepareEngineSwitchHandoff(sessionId, targetEngine)
  }

  async switchSessionEngine(
    input: SwitchSessionEngineInput,
    opts?: {
      isRemoteTriggered?: boolean
      forceApproval?: boolean
      allowRemoteTurbo?: boolean
      remoteDeviceId?: string
    }
  ): Promise<SwitchSessionEngineResult> {
    return this.sessionLifecycle.switchSessionEngine(input, opts)
  }

  switchSessionEngineFromRemote(
    input: SwitchSessionEngineInput,
    remoteDeviceId?: string
  ): Promise<SwitchSessionEngineResult> {
    const gw = this.settings.get().remoteGateway
    const forceApproval = gw?.forceApprovalForRemote !== false
    const allowRemoteTurbo = !forceApproval && gw?.allowRemoteTurbo === true
    return this.switchSessionEngine(input, {
      isRemoteTriggered: true,
      forceApproval,
      allowRemoteTurbo,
      ...(remoteDeviceId ? { remoteDeviceId } : {})
    })
  }

  async forkSessionFromMessage(input: ForkSessionInput): Promise<ForkSessionResult> {
    return this.sessionLifecycle.forkSessionFromMessage(input)
  }

  getSessionLineage(sessionId: string): SessionLineage {
    return this.sessionLifecycle.getSessionLineage(sessionId)
  }

  async getSessionSubagents(sessionId: string): Promise<SessionSubagentsSnapshot> {
    return inspectSessionSubagentsFromCore({
      sessionId,
      repo: this.repo,
      messageStore: this.messageStore,
      turnExecution: this.turnExecution,
      adapters: this.adapters,
      subagentInspector: this.subagentInspector
    })
  }

  getOrchestrationTree(sessionId: string): Promise<OrchestrationTreeSnapshot | null> {
    this.assertNotClosing()
    return this.orchestration.getOrchestrationTree(sessionId)
  }

  listActiveOrchestrationTrees(
    options?: ListOrchestrationTreesOptions
  ): Promise<OrchestrationTreeSummary[]> {
    this.assertNotClosing()
    return this.orchestration.listActiveOrchestrationTrees(options)
  }

  abortOrchestrationSubtree(rootSessionId: string): Promise<AbortOrchestrationSubtreeResult> {
    this.assertNotClosing()
    return this.orchestration.abortOrchestrationSubtree(rootSessionId)
  }

  listRunbooks(): RunbookTemplate[] { this.assertNotClosing(); return this.runbooks.listRunbooks() }
  saveRunbook(input: SaveRunbookInput): RunbookTemplate { this.assertNotClosing(); return this.runbooks.saveRunbook(input) }
  deleteRunbook(id: string): void { this.assertNotClosing(); this.runbooks.deleteRunbook(id) }
  listRunbookRuns(projectId?: string | null): RunbookRunRecord[] { this.assertNotClosing(); return this.runbooks.listRunbookRuns(projectId) }
  getRunbookRun(runId: string): RunbookRunRecord | null { this.assertNotClosing(); return this.runbooks.getRunbookRun(runId) }
  startRunbookRun(input: StartRunbookRunInput): Promise<RunbookRunRecord> { this.assertNotClosing(); return this.runbooks.startRunbookRun(input) }
  cancelRunbookRun(runId: string): Promise<RunbookRunRecord> { this.assertNotClosing(); return this.runbooks.cancelRunbookRun(runId) }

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

  setPluginRuntimeStatus(id: string, status: 'active' | 'hibernated'): GlobalPluginState {
    return this.plugins.setPluginRuntimeStatus(id, status)
  }

  // ---------------- Multi-Dimensional Usage Analytics & Engine Quotas (P2.4) ----------------

  getUsageReport(query?: UsageAnalyticsQuery): UsageReportResult {
    const report = this.analytics.getReport(query)
    const settledIds = new Set(report.records.map((r) => r.id))
    return {
      ...report,
      inFlightTurns: this.turnExecution.listActiveTurnUsageSnapshots(query, settledIds)
    }
  }

  scanLocalGlobalUsage(query?: LocalGlobalUsageQuery): Promise<LocalGlobalUsageResult> {
    this.assertNotClosing()
    return this.localUsageScanner.scan(query)
  }

  async getEngineQuotas(options?: EngineQuotaQueryOptions): Promise<EngineQuotaSnapshot[]> {
    return fetchEngineQuotasFromCore({
      options,
      agyQuota: this.agyQuota,
      codexQuota: this.codexQuota,
      engineQuotas: this.engineQuotas,
      recordEngineQuota: (engine, rateLimit, sourceSessionId, updatedAt, mode) =>
        this.recordEngineQuota(engine, rateLimit, sourceSessionId, updatedAt, mode)
    })
  }

  // ---------------- Official Engine Auth & Idle Runtime Hot-Reload ----------------

  private invalidateEngineCaches(engine: EngineId): void {
    this.modelsByEngine.delete(engine)
    this.modelDiscovery.clearCache(engine)
    this.engineAuth.clearCache(engine)
    if (engine === 'agy') {
      this.agyQuota.clearCache()
    } else if (engine === 'codex') {
      this.codexQuota.clearCache()
    }
    this.engineQuotas.set(engine, {
      engine,
      rateLimit: null,
      updatedAt: null,
      sourceSessionId: null
    })
  }

  getEngineAuthStatus(options?: EngineAuthQueryOptions): Promise<EngineAuthStatusItem[]> {
    this.assertNotClosing()
    return this.engineAuth.getStatus(options)
  }

  startEngineLogin(input: EngineLoginStartInput): Promise<EngineLoginAttemptSnapshot> {
    this.assertNotClosing()
    return this.engineAuth.startLogin(input)
  }

  getEngineLoginAttempt(attemptId: string): EngineLoginAttemptSnapshot | null {
    this.assertNotClosing()
    return this.engineAuth.getAttempt(attemptId)
  }

  submitEngineLoginCode(attemptId: string, code: string): Promise<EngineLoginAttemptSnapshot> {
    this.assertNotClosing()
    return this.engineAuth.submitLoginCode(attemptId, code)
  }

  cancelEngineLogin(attemptId: string): Promise<EngineLoginAttemptSnapshot | null> {
    this.assertNotClosing()
    return this.engineAuth.cancelLogin(attemptId)
  }

  async logoutEngine(engine: EngineId): Promise<EngineLogoutResult> {
    this.assertNotClosing()
    const result = await this.engineAuth.logout(engine)
    if (result.ok) {
      await this.closeIdleSessionsForEngine(engine)
      this.invalidateEngineCaches(engine)
    }
    return result
  }

  private async closeIdleSessionsForEngine(engine: EngineId): Promise<{
    closedIdleSessionCount: number
    skippedActiveSessionIds: string[]
  }> {
    const adapter = this.adapters[engine] as IAgentAdapter & {
      getTrackedSessionIds?: () => string[]
    }
    const trackedIds = new Set<string>(
      typeof adapter.getTrackedSessionIds === 'function' ? adapter.getTrackedSessionIds() : []
    )
    const engineSessions = this.repo.listSessions().filter((s) => s.engine === engine)
    const activeIds = new Set<string>()
    for (const session of engineSessions) {
      const isBusy =
        session.status === 'running' ||
        this.turnExecution.hasActiveTurn(session.id) ||
        this.approvalPolicy.getPendingApprovals(session.id).length > 0
      if (isBusy) {
        activeIds.add(session.id)
      }
    }
    for (const sid of trackedIds) {
      if (
        this.turnExecution.hasActiveTurn(sid) ||
        this.approvalPolicy.getPendingApprovals(sid).length > 0
      ) {
        activeIds.add(sid)
      }
    }

    const idleTrackedIds = [...trackedIds].filter((sid) => !activeIds.has(sid))
    let closedIdleSessionCount = 0
    if (idleTrackedIds.length > 0) {
      const results = await Promise.allSettled(
        idleTrackedIds.map(async (sid) => {
          await adapter.closeSession(sid)
          this.modelsBySession.delete(sid)
          this.rateLimitBySession.delete(sid)
        })
      )
      closedIdleSessionCount = results.filter((r) => r.status === 'fulfilled').length
    }

    // Also clear stale per-session rate-limit / model snapshots for non-running sessions of this engine
    for (const session of engineSessions) {
      if (!activeIds.has(session.id)) {
        this.modelsBySession.delete(session.id)
        this.rateLimitBySession.delete(session.id)
      }
    }

    return {
      closedIdleSessionCount,
      skippedActiveSessionIds: [...activeIds]
    }
  }

  async reloadEngineRuntime(
    input?: ReloadEngineRuntimeInput
  ): Promise<ReloadEngineRuntimeResult> {
    this.assertNotClosing()
    const requested =
      Array.isArray(input?.engines) && input.engines.length > 0
        ? [...new Set(input.engines.filter((e): e is EngineId => isEngineId(e)))]
        : (['agy', 'codex', 'workbuddy'] as EngineId[])
    const engines: EngineId[] =
      requested.length > 0 ? requested : ['agy', 'codex', 'workbuddy']
    const shouldRefreshAuth = input?.refreshAuth !== false
    const shouldRefreshQuotas = input?.refreshQuotas !== false
    const shouldRefreshModels = input?.refreshModels === true

    const items: ReloadEngineRuntimeItem[] = await Promise.all(
      engines.map(async (engine) => {
        const { closedIdleSessionCount, skippedActiveSessionIds } =
          await this.closeIdleSessionsForEngine(engine)
        this.invalidateEngineCaches(engine)

        const [authRes, quotaRes, modelRes] = await Promise.allSettled([
          shouldRefreshAuth
            ? this.engineAuth.getStatus({ engines: [engine], forceRefresh: true })
            : Promise.resolve(null),
          shouldRefreshQuotas && (engine === 'agy' || engine === 'codex')
            ? this.getEngineQuotas({ engines: [engine], forceRefresh: true })
            : Promise.resolve(null),
          shouldRefreshModels
            ? this.listEngineModels(engine, { refresh: true })
            : Promise.resolve(null)
        ])

        const authStatus =
          authRes.status === 'fulfilled' && Array.isArray(authRes.value)
            ? (authRes.value[0] ?? null)
            : null
        const quotaRefreshed =
          quotaRes.status === 'fulfilled' &&
          Array.isArray(quotaRes.value) &&
          Boolean(quotaRes.value.find((q) => q.engine === engine)?.rateLimit)
        const modelsRefreshed =
          modelRes.status === 'fulfilled' &&
          Array.isArray(modelRes.value) &&
          modelRes.value.length > 0

        return {
          engine,
          closedIdleSessionCount,
          skippedActiveSessionIds,
          quotaRefreshed,
          modelsRefreshed,
          authStatus
        }
      })
    )

    const totalClosed = items.reduce((sum, item) => sum + item.closedIdleSessionCount, 0)
    const totalSkipped = items.reduce((sum, item) => sum + item.skippedActiveSessionIds.length, 0)
    const authRefreshedCount = items.filter((item) => item.authStatus !== null && item.authStatus !== undefined).length
    const quotaExpectedCount = shouldRefreshQuotas
      ? items.filter((item) => item.engine === 'agy' || item.engine === 'codex').length
      : 0
    const quotaRefreshedCount = items.filter((item) => item.quotaRefreshed).length

    const engineLabels = items.map((i) => i.engine.toUpperCase()).join(' / ')
    const parts: string[] = [`已重载 ${engineLabels}`]
    parts.push(
      totalClosed > 0
        ? `释放 ${totalClosed} 个空闲引擎进程`
        : '当前无驻留空闲进程，已清空引擎缓存'
    )
    const refreshNotes: string[] = []
    if (shouldRefreshAuth && authRefreshedCount > 0) {
      refreshNotes.push('登录态')
    }
    if (quotaExpectedCount > 0 && quotaRefreshedCount > 0) {
      refreshNotes.push('配额')
    }
    if (shouldRefreshModels && items.some((i) => i.modelsRefreshed)) {
      refreshNotes.push('模型列表')
    }
    if (refreshNotes.length > 0) {
      parts.push(`已刷新${refreshNotes.join('与')}`)
    }
    if (quotaExpectedCount > 0 && quotaRefreshedCount === 0) {
      parts.push('配额暂未获取到最新数据')
    }
    if (totalSkipped > 0) {
      parts.push(`${totalSkipped} 个运行中会话已保留未打断`)
    }

    return {
      reloadedAt: this.nowFn(),
      items,
      summary: `${parts.join('，')}。`
    }
  }

  exportUsageReport(query: UsageAnalyticsQuery, format: UsageExportFormat): UsageExportResult {
    return this.analytics.exportReport(query, format)
  }

  // ---------------- External IDE Deep-Link Launch (P2.5) ----------------

  listExternalIdePresets(): Promise<ExternalIdePresetInfo[]> {
    return this.externalIde.listPresets()
  }

  async openInExternalIde(input: OpenInExternalIdeInput): Promise<OpenInExternalIdeResult> {
    const root = await this.resolveProjectRootById(input.projectId, input.worktreePath)
    return this.externalIde.open(root, input)
  }

  async testExternalIde(config?: Partial<ExternalIdeConfig>): Promise<OpenInExternalIdeResult> {
    return this.externalIde.testLaunch(config)
  }

  // ---------------- Local Data Backup, Integrity Check & Safe Restore (P7.6) ----------------

  getBackupStatus(): Promise<BackupStatus> {
    this.assertNotClosing()
    return this.backup.getStatus()
  }

  listBackups(): Promise<BackupArchiveInfo[]> {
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
    if (this.restoringBackup) {
      throw new Error('正在执行备份还原，请勿重复操作。')
    }
    if (!source || (!source.fileName && !source.filePath)) {
      throw new Error('未指定待还原的备份文件。')
    }
    this.restoringBackup = true
    try {
      if (
        this.getActiveTaskSummary().totalActiveCount > 0 ||
        this.sessionLifecycle.hasSwitchingEngineSessions() ||
        this.turnExecution.hasAnyInFlightLifecycleWork() ||
        this.runbooks.hasActiveRuns()
      ) {
        throw new Error('当前仍有运行中或待审批的任务，请先停止全部活跃任务后再执行数据还原。')
      }
      await this.ttl.waitForIdle()
      await this.messageStore.waitForIdle()
      await this.sessionDiffCoordinator.drainAndClearOnDispose(2000)
      if (this.runbooks.hasActiveRuns()) {
        throw new Error('当前仍有运行中或待审批的任务，请先停止全部活跃任务后再执行数据还原。')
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
        await this.sessionLifecycle.resetWorkspaceAfterBackupRestore(preRestoreSessions)
        const refreshedSettings = this.settings.get()
        for (const listener of this.settingsListeners) {
          try {
            listener(refreshedSettings)
          } catch (err) {
            // Ignore individual listener failures
            this.diagnostics.debugThrottled(
              'core.settings-listener.error',
              { phase: 'restore-backup', ...formatDiagnosticError(err) },
              'core.settings-listener.error'
            )
          }
        }
      }
      return result
    } finally {
      this.restoringBackup = false
    }
  }

  startBackupMaintenance(patrolIntervalMs = 30 * 60 * 1000): void {
    if (this.disposePromise || this.dbClosed || this.database.inMemory) return
    const runIfIdle = (): void => {
      if (this.disposePromise || this.dbClosed) return
      if (this.getActiveTaskSummary().totalActiveCount > 0) return
      void this.runAutoBackupIfDue().catch((err) => {
        // Non-critical background backup failure never interrupts user workflow
        this.diagnostics.debugThrottled(
          'core.auto-backup.error',
          formatDiagnosticError(err),
          'core.auto-backup.error'
        )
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

  scanCliHistory(input?: CliHistoryScanInput): Promise<CliHistoryScanResult> {
    this.assertNotClosing()
    return this.cliHistoryImport.scan(input)
  }

  importCliHistory(input: CliHistoryImportInput): Promise<CliHistoryImportResult> {
    this.assertNotClosing()
    return this.cliHistoryImport.importSessions(input)
  }

  private recordEngineQuota(
    engine: EngineId,
    rateLimit: RateLimitInfo,
    sourceSessionId: string | null,
    updatedAt = Date.now(),
    mode: 'merge' | 'replace' = 'merge'
  ): void {
    const prev = this.engineQuotas.get(engine)?.rateLimit ?? null
    this.engineQuotas.set(engine, {
      engine,
      rateLimit: mergeEngineQuotaRateLimit(prev, rateLimit, mode),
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
    workbuddy: { liveSessions: number; activeTurns: number; liveClients: number }
  } {
    const empty = { liveSessions: 0, activeTurns: 0, liveClients: 0 }
    const stats = (a: IAgentAdapter) => (a as { getRuntimeStats?: () => typeof empty }).getRuntimeStats?.() ?? empty
    return { agy: stats(this.adapters.agy), codex: stats(this.adapters.codex), workbuddy: stats(this.adapters.workbuddy) }
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = Promise.resolve().then(async () => {
        if (this.backupPatrolTimer) clearInterval(this.backupPatrolTimer)
        this.backupPatrolTimer = null
        this.runbooks.dispose()
        this.sessionLifecycle.dispose()
        this.turnWatchdog.dispose()
        this.probe?.disposeSync?.()
        this.appUpdates?.disposeSync?.()
        this.agyQuota?.disposeSync?.()
        this.tunnelProbe?.disposeSync?.(); this.tailscaleServe?.disposeSync?.()
        await Promise.allSettled(
          [
            () => this.gateway.stop(), () => this.hostMcp.stop(),
            () => this.modelDiscovery?.dispose?.(), () => this.codexQuota?.dispose?.(),
            () => this.engineAuth?.dispose?.(),
            () => this.terminals.disposeAllAsync(), () => this.adapters.agy.disposeAll(),
            () => this.adapters.codex.disposeAll(), () => this.adapters.workbuddy.disposeAll(),
            () => this.backup.waitForIdle(),
            () => this.messageStore.waitForIdle(), () => this.ttl.waitForIdle(), () => this.runbooks.waitForIdle(3_500)
          ].map((fn) => Promise.resolve().then(fn))
        )
        this.sharedIdlePool.clear()
        await this.sessionDiffCoordinator.drainAndClearOnDispose(2000)
        this.closeDatabase()
        if (this.ownsDiagnostics) this.diagnostics.dispose()
      })
    }
    return this.disposePromise
  }

  forceCleanupSync(): void {
    if (this.backupPatrolTimer) {
      clearInterval(this.backupPatrolTimer)
      this.backupPatrolTimer = null
    }
    this.runbooks.forceCleanupSync()
    this.sessionLifecycle.dispose()
    this.turnWatchdog.dispose()
    this.probe?.disposeSync?.()
    this.appUpdates?.disposeSync?.()
    this.agyQuota?.disposeSync?.()
    this.tunnelProbe?.disposeSync?.(); this.tailscaleServe?.disposeSync?.()
    this.modelDiscovery?.disposeSync?.()
    this.codexQuota?.disposeSync?.()
    this.engineAuth?.disposeSync?.()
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
      try {
        cleanup()
      } catch {
        /* Continue emergency cleanup of the remaining resources. */
      }
    }
    this.sharedIdlePool.clear()
    this.sessionDiffCoordinator.clearAllState()
    this.closeDatabase()
    if (this.ownsDiagnostics) {
      this.diagnostics.dispose()
    }
  }

  private closeDatabase(): void {
    if (this.dbClosed) return
    try { this.sessionSearch.dispose() } catch { /* ignore search index teardown errors */ }
    try {
      this.database.close()
      this.dbClosed = true
    } catch {
      /* Allow emergency cleanup to retry if closing failed. */
    }
  }

  // ---------------- Internal Adapter Event Handling ----------------

  protected handleAdapterEvent(project: Project, sessionId: string, event: UnifiedEvent): void {
    this.turnExecution.handleAdapterEvent(project, sessionId, event)
  }
}
