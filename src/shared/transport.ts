import type {
  EngineId,
  EventEnvelope,
  ModelOption,
  ReasoningSummaryLevel,
  TerminalEvent,
  UnifiedMode
} from './events'
import type { DesktopHostEvent } from './ipc'
import type {
  CreatePairingCodeOptions,
  LanNetworkInterface,
  PairedDeviceInfo,
  PairingTicketView,
  RemoteAuditEntry,
  RemoteDiagnosticInput,
  RemoteDiagnosticReport,
  RemoteGatewayStatus,
  TailscaleServeActionResult,
  TailscaleServeOptions,
  TunnelProbeResult
} from './gateway'
import type {
  AbortOrchestrationSubtreeResult,
  AddApprovalRuleInput,
  AppUpdateCheckOptions,
  AppUpdateCheckResult,
  AppUpdateDownloadState,
  AppUpdateInstallOptions,
  AppUpdateInstallResult,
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
  CliUpdatesCheckResult,
  ComposerCatalogResult,
  CreateGlobalPluginInput,
  CreateWorktreeInput,
  DiffBaselineSource,
  DiffMutationResult,
  DiffReviewDispatchInput,
  DiffReviewDispatchResult,
  DiagnosticZipExportOptions,
  DiagnosticZipExportResult,
  DoctorDiagnosticsReport,
  EngineAuthQueryOptions,
  EngineAuthStatusItem,
  EngineLoginAttemptSnapshot,
  EngineLoginStartInput,
  EngineLogoutResult,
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
  FileTransferTicketRequest,
  FileTransferTicketResult,
  FileTreeEntry,
  OpenLocalPathResult,
  ForkSessionInput,
  ForkSessionResult,
  GlobalPlugin,
  GlobalPluginState,
  HandoffFileContent,
  HandoffFileMeta,
  InterruptedSessionRecoveryItem,
  ListOrchestrationTreesOptions,
  MarkdownExportOptions,
  MarkdownExportResult,
  OpenDetachedWindowInput,
  OpenDetachedWindowResult,
  OpenInExternalIdeInput,
  OpenInExternalIdeResult,
  OrchestrationTreeSnapshot,
  OrchestrationTreeSummary,
  PatchbaySettings,
  PinnedSkillBinding,
  Project,
  ProjectGroup,
  PruneWorktreesResult,
  RebuildSearchIndexResult,
  ReloadEngineRuntimeInput,
  ReloadEngineRuntimeResult,
  RelocateProjectOptions,
  RelocateProjectResult,
  RemoveApprovalRuleInput,
  RemoveWorktreeInput,
  RemoveWorktreeResult,
  RestoreBackupResult,
  RestoreBackupSource,
  RunbookRunRecord,
  RunbookTemplate,
  SaveRunbookInput,
  Session,
  SessionBatchAction,
  SessionGroup,
  SessionLineage,
  SessionMessageSearchQuery,
  SessionMessageSearchResult,
  SessionSearchIndexStatus,
  SessionRuntimeInfo,
  SessionRuntimeState,
  SessionSubagentsSnapshot,
  SessionUsageSummary,
  SessionWorktreeBindingInput,
  StagedAttachment,
  StartRunbookRunInput,
  SteerTurnInput,
  SteerTurnResult,
  SwitchSessionEngineInput,
  SwitchSessionEngineResult,
  TerminalTabInfo,
  TtlCleanupResult,
  LocalGlobalUsageQuery,
  LocalGlobalUsageResult,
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
  VcsKind,
  WorktreeInfo,
  WriteProjectFileInput,
  WriteProjectFileResult
} from './types'

export interface WorkspaceSnapshot {
  projectGroups: ProjectGroup[]
  projects: Project[]
  sessionGroups: SessionGroup[]
  sessions: Session[]
  interruptedSessions?: InterruptedSessionRecoveryItem[]
}

export interface IPatchbayTransport {
  // Environment & Settings
  probeEnvironment(options?: {
    svnPathOverride?: string | null
    workbuddyPathOverride?: string | null
  }): Promise<EnvironmentProbeResult>
  runDoctorDiagnostics(): Promise<DoctorDiagnosticsReport>
  exportDiagnosticsZip(options?: DiagnosticZipExportOptions): Promise<DiagnosticZipExportResult>
  getAppUpdateStatus(): Promise<AppUpdateCheckResult | null>
  checkAppUpdates(options?: AppUpdateCheckOptions): Promise<AppUpdateCheckResult>
  getAppUpdateDownloadState(): Promise<AppUpdateDownloadState>
  downloadAppUpdate(): Promise<AppUpdateDownloadState>
  cancelAppUpdateDownload(): Promise<AppUpdateDownloadState>
  installDownloadedAppUpdate(options?: AppUpdateInstallOptions): Promise<AppUpdateInstallResult>
  checkCliUpdates(): Promise<CliUpdatesCheckResult>
  listEngineModels(engine: EngineId, options?: { refresh?: boolean }): Promise<ModelOption[]>
  getComposerCatalog?(input: {
    engine: EngineId
    projectId?: string | null
    worktreePath?: string | null
    refresh?: boolean
  }): Promise<ComposerCatalogResult>
  getSettings(): Promise<PatchbaySettings>
  updateSettings(patch: Partial<PatchbaySettings>): Promise<PatchbaySettings>
  pickDirectory(): Promise<string | null>
  pickExecutable(title?: string): Promise<string | null>

  // Projects & Single-layer Project Groups
  getWorkspace(): Promise<WorkspaceSnapshot>
  createProjectGroup(input: { name: string; color?: string }): Promise<ProjectGroup>
  updateProjectGroup(
    id: string,
    patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>>
  ): Promise<ProjectGroup>
  deleteProjectGroup(id: string): Promise<void>
  reorderProjectGroups(orderedIds: string[]): Promise<void>

  createProject(input: {
    name?: string
    rootPath: string
    groupId?: string | null
    defaultEngine?: EngineId
    defaultModel?: string | null
    defaultMode?: UnifiedMode | null
  }): Promise<Project>
  updateProject(
    id: string,
    patch: Partial<
      Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
    >
  ): Promise<Project>
  relocateProject(
    id: string,
    nextRootPath: string,
    options?: RelocateProjectOptions
  ): Promise<RelocateProjectResult>
  deleteProject(id: string): Promise<void>
  reorderProjects(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): Promise<void>

  // Git Worktree Management (P10)
  listWorktrees(projectId: string, options?: { includeStatus?: boolean }): Promise<WorktreeInfo[]>
  createWorktree(projectId: string, input?: CreateWorktreeInput): Promise<WorktreeInfo>
  removeWorktree(projectId: string, input: RemoveWorktreeInput): Promise<RemoveWorktreeResult>
  pruneWorktrees(projectId: string): Promise<PruneWorktreesResult>

  // Sessions & Single-layer Session Groups
  createSessionGroup(input: { projectId: string; name: string }): Promise<SessionGroup>
  updateSessionGroup(
    id: string,
    patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>>
  ): Promise<SessionGroup>
  deleteSessionGroup(id: string): Promise<void>
  reorderSessionGroups(projectId: string, orderedIds: string[]): Promise<void>

  createSession(input: {
    projectId: string
    groupId?: string | null
    title?: string
    engine?: EngineId
    model?: string | null
    mode?: UnifiedMode
    worktree?: SessionWorktreeBindingInput | null
  }): Promise<Session>
  switchEmptySessionEngine(sessionId: string, targetEngine: EngineId): Promise<Session>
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
    }
  ): Promise<Session>
  reorderSessions(items: Array<{ id: string; groupId: string | null; sortOrder: number }>): Promise<void>
  batchSessions(action: SessionBatchAction): Promise<void>
  deleteSession(id: string): Promise<void>

  // Agent Conversation, Messages, Approvals, Usage, Export, Auto-Compact
  getSessionMessages(sessionId: string): Promise<ChatMessage[]>
  searchSessionMessages(input: SessionMessageSearchQuery): Promise<SessionMessageSearchResult>
  getSearchIndexStatus(): Promise<SessionSearchIndexStatus>
  rebuildSearchIndex(): Promise<RebuildSearchIndexResult>
  setMessageFeedback(
    sessionId: string,
    messageId: string,
    feedback: ChatMessageFeedback | null
  ): Promise<ChatMessage>
  getSessionRuntime(sessionId: string): Promise<SessionRuntimeState>
  getSessionUsageSummary(sessionId: string): Promise<SessionUsageSummary>
  listUsageRecords(sessionId?: string): Promise<UsageRecord[]>
  sendPrompt(input: {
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
  }): Promise<void>
  steerSession?(input: SteerTurnInput): Promise<SteerTurnResult>
  setSessionMode(sessionId: string, mode: UnifiedMode): Promise<Session>
  respondApproval(input: {
    sessionId: string
    requestId: string
    decision: 'allow' | 'deny'
  }): Promise<void>
  respondUserInput?(input: {
    sessionId: string
    requestId: string
    answers: Record<string, string[]>
  }): Promise<void>
  listSessionApprovalRules(sessionId: string): Promise<ApprovalRule[]>
  addApprovalRule(input: AddApprovalRuleInput): Promise<ApprovalRule>
  removeApprovalRule(input: RemoveApprovalRuleInput): Promise<void>
  abortTurn(sessionId: string): Promise<void>
  forceStopSession(sessionId: string): Promise<void>
  resetTurnWatchdog(sessionId: string): Promise<void>
  resumeSession(sessionId: string): Promise<SessionRuntimeInfo>
  triggerCompact(sessionId: string, reason?: string): Promise<void>
  stageImageAttachment(input: {
    sessionId: string
    fileName: string
    mimeType: string
    base64Data: string
  }): Promise<StagedAttachment>
  readSessionAttachment?(input: {
    sessionId: string
    absPath: string
    mimeType?: string
  }): Promise<{ dataUrl: string; mimeType: string; size: number } | null>
  copyImageToClipboard?(dataUrl: string): Promise<boolean>
  exportSessionMarkdown(
    sessionId: string,
    options: MarkdownExportOptions,
    saveToDisk?: boolean
  ): Promise<MarkdownExportResult>
  replaySessionEvents(sessionId: string, afterSeq: number): Promise<EventEnvelope[]>
  subscribeSessionEvents(listener: (envelope: EventEnvelope) => void): () => void

  // Independent Right Workbench: File Tree & Read-Only Preview
  listDirectory(
    projectId: string,
    relDir?: string,
    worktreePath?: string | null
  ): Promise<FileTreeEntry[]>
  readProjectFile(
    projectId: string,
    relPath: string,
    worktreePath?: string | null
  ): Promise<FileContentResult>
  /** Host-only local primary window Quick Edit safe in-place write (L3 denied remotely). */
  writeProjectFile?(input: WriteProjectFileInput): Promise<WriteProjectFileResult>
  searchProjectFiles(
    projectId: string,
    query: string,
    limit?: number,
    options?: { includeDirectories?: boolean; worktreePath?: string | null }
  ): Promise<FileSearchMatch[]>
  resolveWorkspaceLink(
    projectId: string,
    rawHref: string,
    worktreePath?: string | null
  ): Promise<{
    isWorkspaceFile: boolean
    relPath?: string
    startLine?: number
    endLine?: number
    externalUrl?: string
    candidates?: string[]
    incomplete?: boolean
  }>
  createFileTransferTicket?(input: FileTransferTicketRequest): Promise<FileTransferTicketResult>
  /** Resolves a gateway-relative streamPath (e.g. `/api/files/stream/<ticket>`) to an absolute URL on remote transports. */
  resolveRemoteStreamUrl?(streamPath: string): string | null
  /** Host-only local desktop helper: opens a safe http/https URL in the OS default browser. */
  openExternalUrl?(url: string): Promise<void>
  /** Host-only local desktop helper: reads a non-workspace local file for read-only preview. */
  readExternalFile?(rawHref: string): Promise<ExternalFileContentResult>
  /** Host-only local desktop helper: opens a local file/dir in OS default app or reveals it in file manager. */
  openLocalPath?(
    rawPath: string,
    opts?: { revealInFolder?: boolean; literalPath?: boolean }
  ): Promise<OpenLocalPathResult>

  // Full-File Inline Diff & Baseline Engine
  listSessionDiffs(sessionId: string): Promise<FileDiffSummary[]>
  getFileDiff(
    projectId: string,
    relPath: string,
    opts: {
      sessionId?: string | null
      source: DiffBaselineSource
      maxFullBytes?: number
      worktreePath?: string | null
    }
  ): Promise<FileDiffView>
  captureBaseline(sessionId: string, relPath: string): Promise<void>
  acceptDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult>
  revertDiffHunk(
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult>
  acceptAllDiff(
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult>
  revertAllDiff(
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ): Promise<DiffMutationResult>
  undoDiffAction(
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string }
  ): Promise<DiffMutationResult>
  revertVcsDiffHunk(
    projectId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string; worktreePath?: string | null }
  ): Promise<DiffMutationResult>
  revertAllVcsDiff(
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string; worktreePath?: string | null }
  ): Promise<DiffMutationResult>
  undoVcsDiffAction(
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string; worktreePath?: string | null }
  ): Promise<DiffMutationResult>

  // Unified VCS (Git & SVN)
  getVcsKind(projectId: string): Promise<VcsKind>
  getVcsBranch(projectId: string, worktreePath?: string | null): Promise<string | null>
  getVcsStatus(projectId: string, worktreePath?: string | null): Promise<VcsFileStatus[]>
  getVcsLog(
    projectId: string,
    opts: { limit: number; filePath?: string; offset?: number; worktreePath?: string | null }
  ): Promise<VcsCommit[]>
  getVcsCommitDiff(
    projectId: string,
    rev: string,
    worktreePath?: string | null
  ): Promise<VcsFileDiff[]>
  getVcsBlame(
    projectId: string,
    relPath: string,
    worktreePath?: string | null
  ): Promise<VcsBlameLine[]>
  vcsRevertFiles(
    projectId: string,
    relPaths: string[],
    sessionId?: string | null,
    worktreePath?: string | null
  ): Promise<VcsDiscardResult[]>
  vcsRestoreTrash(
    projectId: string,
    relPath: string,
    trashPath: string,
    worktreePath?: string | null
  ): Promise<void>
  vcsCommit(
    projectId: string,
    relPaths: string[],
    message: string,
    worktreePath?: string | null
  ): Promise<string>

  // Persistent Project-Scoped Terminal
  listTerminals(projectId: string): Promise<TerminalTabInfo[]>
  createTerminal(
    projectId: string,
    title?: string,
    worktreePath?: string | null
  ): Promise<TerminalTabInfo>
  writeTerminal(terminalId: string, data: string): Promise<void>
  resizeTerminal(terminalId: string, cols: number, rows: number): Promise<void>
  closeTerminal(terminalId: string): Promise<void>
  subscribeTerminalEvents(listener: (event: TerminalEvent) => void): () => void

  // TTL & Cache Management
  getCacheStats(): Promise<CacheStats>
  runTtlCleanup(options?: { forceTmpAndTrash?: boolean }): Promise<TtlCleanupResult>

  // Local Data Backup, Integrity Check & Safe Restore (P7.6 - Host Local IPC Only, L3 denied remotely)
  getBackupStatus(): Promise<BackupStatus>
  listBackups(): Promise<BackupArchiveInfo[]>
  createBackupNow(): Promise<BackupArchiveInfo>
  exportBackupArchive(): Promise<BackupExportResult>
  restoreBackupArchive(source?: RestoreBackupSource): Promise<RestoreBackupResult>

  // Local CLI History Read-Only Scan & Clean Import (P7.7 - Host Local IPC Only, L3 denied remotely)
  pickCliHistoryFile(): Promise<string | null>
  scanCliHistory(input?: CliHistoryScanInput): Promise<CliHistoryScanResult>
  importCliHistory(input: CliHistoryImportInput): Promise<CliHistoryImportResult>

  // Session Handoffs & Engine Switch Lineage (P2.2)
  listSessionHandoffs(sessionId: string): Promise<HandoffFileMeta[]>
  readSessionHandoff(sessionId: string, fileName: string): Promise<HandoffFileContent>
  prepareEngineSwitchHandoff(
    sessionId: string,
    targetEngine: EngineId
  ): Promise<EngineSwitchPreview>
  switchSessionEngine(input: SwitchSessionEngineInput): Promise<SwitchSessionEngineResult>
  forkSessionFromMessage(input: ForkSessionInput): Promise<ForkSessionResult>
  getSessionLineage(sessionId: string): Promise<SessionLineage>
  getSessionSubagents(sessionId: string): Promise<SessionSubagentsSnapshot>

  // Multi-Session Orchestration Topology & Aggregated Review (v0.3.0)
  getOrchestrationTree(sessionId: string): Promise<OrchestrationTreeSnapshot | null>
  listActiveOrchestrationTrees(
    options?: ListOrchestrationTreesOptions
  ): Promise<OrchestrationTreeSummary[]>
  abortOrchestrationSubtree(rootSessionId: string): Promise<AbortOrchestrationSubtreeResult>

  // Local Structured Runbook Engine (v0.3.0)
  listRunbooks(): Promise<RunbookTemplate[]>
  saveRunbook(input: SaveRunbookInput): Promise<RunbookTemplate>
  deleteRunbook(id: string): Promise<void>
  listRunbookRuns(projectId?: string | null): Promise<RunbookRunRecord[]>
  getRunbookRun(runId: string): Promise<RunbookRunRecord | null>
  startRunbookRun(input: StartRunbookRunInput): Promise<RunbookRunRecord>
  cancelRunbookRun(runId: string): Promise<RunbookRunRecord>

  // Global Plugin Dock (P2.3a / P2.3b)
  listGlobalPlugins(): Promise<GlobalPlugin[]>
  createGlobalPlugin(input: CreateGlobalPluginInput): Promise<GlobalPlugin>
  updateGlobalPlugin(id: string, patch: UpdateGlobalPluginPatch): Promise<GlobalPlugin>
  deleteGlobalPlugin(id: string): Promise<void>
  reorderGlobalPlugins(orderedIds: string[]): Promise<void>
  getPluginRuntimeStates(): Promise<GlobalPluginState[]>
  setPluginRuntimeStatus(
    id: string,
    status: 'active' | 'hibernated'
  ): Promise<GlobalPluginState>
  pickPluginHtmlFile(): Promise<string | null>

  // Multi-Dimensional Usage Analytics & Quota (P2.4)
  getUsageReport(query?: UsageAnalyticsQuery): Promise<UsageReportResult>
  scanLocalGlobalUsage?(query?: LocalGlobalUsageQuery): Promise<LocalGlobalUsageResult>
  getEngineQuotas(options?: EngineQuotaQueryOptions): Promise<EngineQuotaSnapshot[]>
  exportUsageReport(
    query: UsageAnalyticsQuery,
    format: UsageExportFormat,
    saveToDisk?: boolean
  ): Promise<UsageExportResult>

  // Official Engine Auth & Idle Runtime Hot-Reload
  getEngineAuthStatus(options?: EngineAuthQueryOptions): Promise<EngineAuthStatusItem[]>
  startEngineLogin(input: EngineLoginStartInput): Promise<EngineLoginAttemptSnapshot>
  getEngineLoginAttempt(attemptId: string): Promise<EngineLoginAttemptSnapshot | null>
  submitEngineLoginCode(attemptId: string, code: string): Promise<EngineLoginAttemptSnapshot>
  cancelEngineLogin(attemptId: string): Promise<EngineLoginAttemptSnapshot | null>
  logoutEngine(engine: EngineId): Promise<EngineLogoutResult>
  reloadEngineRuntime(input?: ReloadEngineRuntimeInput): Promise<ReloadEngineRuntimeResult>

  // External IDE Deep-Link Launch (P2.5)
  listExternalIdePresets(): Promise<ExternalIdePresetInfo[]>
  openInExternalIde(input: OpenInExternalIdeInput): Promise<OpenInExternalIdeResult>
  testExternalIde(config?: Partial<ExternalIdeConfig>): Promise<OpenInExternalIdeResult>

  // Local Remote Gateway Governance (P4.1 / P4.2 - Host Local IPC Only, L3 denied remotely)
  getGatewayStatus(): Promise<RemoteGatewayStatus>
  startGateway(options?: { onlyIfRunning?: boolean }): Promise<RemoteGatewayStatus>
  stopGateway(): Promise<RemoteGatewayStatus>
  createPairingCode(options?: CreatePairingCodeOptions): Promise<PairingTicketView>
  listPairedDevices(): Promise<PairedDeviceInfo[]>
  revokePairedDevice(deviceId: string): Promise<void>
  probeTunnels(): Promise<TunnelProbeResult>
  configureTailscaleServe(options?: TailscaleServeOptions): Promise<TailscaleServeActionResult>
  removeTailscaleServe(options?: TailscaleServeOptions): Promise<TailscaleServeActionResult>
  listLanInterfaces(): Promise<LanNetworkInterface[]>
  rotateLanTlsCert(): Promise<RemoteGatewayStatus>
  listRemoteAuditLogs(limit?: number): Promise<RemoteAuditEntry[]>
  diagnoseRemoteConnectivity(input: RemoteDiagnosticInput): Promise<RemoteDiagnosticReport>

  // Multi-Window & Detached Review Workbench (P7.8 - Host Local IPC Only, L3 denied remotely)
  openDetachedWindow(input: OpenDetachedWindowInput): Promise<OpenDetachedWindowResult>
  focusPrimaryWindow?(): Promise<void>
  dispatchDiffReviewAction?(input: DiffReviewDispatchInput): Promise<DiffReviewDispatchResult>

  // Local Desktop Host One-Way Events (P7.1 - Notification click / sound / Tray DND sync)
  subscribeDesktopEvents?(listener: (event: DesktopHostEvent) => void): () => void
}
