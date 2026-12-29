import type {
  AgentQuestionItem,
  AgentStepItem,
  AgentStepStatus,
  ApprovalDiffPreview,
  EngineId,
  ModelOption,
  RateLimitInfo,
  ReasoningSummaryLevel,
  ToolAutoReviewInfo,
  UnifiedErrorCode,
  UnifiedMode,
  UnifiedUsage
} from './events'
import type { RemoteGatewayConfig } from './gateway'
import type { PromptTemplate } from './promptTemplates'
import type { ShortcutSettings } from './shortcuts'

export type { PromptTemplate } from './promptTemplates'

export type VcsKind = 'git' | 'svn' | 'none'

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'waiting-approval'
  | 'waiting-input'
  | 'completed-unread'
  | 'error'

export interface ProjectGroup {
  id: string
  name: string
  color: string
  sortOrder: number
  collapsed: boolean
  createdAt: number
}

export interface Project {
  id: string
  groupId: string | null
  name: string
  rootPath: string
  vcsType: VcsKind
  sortOrder: number
  defaultEngine: EngineId
  defaultModel: string | null
  defaultMode: UnifiedMode | null
  createdAt: number
  /** Runtime hint hydrated by getWorkspace() when `rootPath` no longer exists on disk. */
  rootPathMissing?: boolean
}

export interface RelocateProjectOptions {
  /** Whether to close existing terminals belonging to this project (default: true). */
  closeTerminals?: boolean
  /** Whether to also update project name to the new directory basename (default: false). */
  syncProjectName?: boolean
  /** Whether to clear persisted externalSessionId on project sessions so next turns start fresh in the new directory (default: false). */
  resetExternalSessions?: boolean
}

export interface RelocateProjectResult {
  project: Project
  previousRootPath: string
  previousVcsType: VcsKind
  closedTerminalIds: string[]
  closedAdapterSessions: number
}

export interface SessionGroup {
  id: string
  projectId: string
  name: string
  sortOrder: number
  collapsed: boolean
  archivedAt: number | null
  createdAt: number
}

export interface PinnedSkillBinding {
  /** Skill bare name without leading `/` or `$` (e.g. `code-review`). */
  name: string
  /** Optional human-readable label for compact badge display. */
  label?: string
  /** Optional short description shown in composer banner / tooltip. */
  description?: string
  /** Discovery source when known (`project` | `user` | `builtin`). */
  source?: 'project' | 'user' | 'builtin'
  /** Unix ms timestamp when pinned. */
  pinnedAt?: number
}

export interface Session {
  id: string
  projectId: string
  groupId: string | null
  title: string
  engine: EngineId
  externalSessionId: string | null
  model: string | null
  mode: UnifiedMode
  status: SessionStatus
  unread: boolean
  pinned: boolean
  neverExpire: boolean
  sortOrder: number
  tags: string[]
  lastActiveAt: number
  archivedAt: number | null
  createdAt: number
  readonly parentSessionId: string | null
  readonly handoffPath: string | null
  /** Optional persisted snooze deadline (Unix ms) hydrated from private sessions/<id>/meta.json. */
  snoozedUntil?: number | null
  /** Optional always-on pinned skill binding hydrated from private sessions/<id>/meta.json. */
  pinnedSkill?: PinnedSkillBinding | null
  /** Bound Git worktree root path (null means main project repository). */
  worktreePath?: string | null
  /** Git branch name recorded when the session was bound to a worktree. */
  worktreeBranch?: string | null
  /** Base ref recorded when creating the bound worktree (for display & merge-status checks). */
  worktreeBaseRef?: string | null
}

export interface InterruptedSessionRecoveryItem {
  sessionId: string
  projectId: string
  projectName: string
  title: string
  engine: EngineId
  previousStatus: 'running' | 'waiting-approval'
  lastActiveAt: number
}

export interface UsageRecord {
  id: string
  sessionId: string
  projectId: string
  engine: EngineId
  model: string | null
  turnId: string | null
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  contextUsed: number | null
  contextWindow: number | null
  durationMs: number | null
  createdAt: number
}

export interface SessionUsageSummary {
  sessionId: string
  turnCount: number
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  latestContextUsed: number | null
  latestContextWindow: number | null
  cacheHitRate: number
}

export interface DiffBaselineRecord {
  sessionId: string
  relPath: string
  baselineBlobPath: string | null
  status: 'modified' | 'added' | 'deleted' | 'accepted' | 'reverted'
  updatedAt: number
}

export interface GlobalPlugin {
  id: string
  name: string
  icon: string
  entryUrlOrPath: string
  sortOrder: number
  enabled: boolean
  pinned: boolean
}

export type PluginRuntimeStatus = 'active' | 'hibernated' | 'disabled'

export interface GlobalPluginState {
  pluginId: string
  status: PluginRuntimeStatus
  partition: string
  resolvedEntryUrl: string
  lastActivatedAt: number | null
  hibernatedAt: number | null
}

export interface CreateGlobalPluginInput {
  name: string
  icon?: string
  entryUrlOrPath: string
  enabled?: boolean
  pinned?: boolean
}

export interface UpdateGlobalPluginPatch {
  name?: string
  icon?: string
  entryUrlOrPath?: string
  sortOrder?: number
  enabled?: boolean
  pinned?: boolean
}

export interface PluginDockSettings {
  collapsed: boolean
  width: number
  activePluginId: string | null
  autoHibernateMinutes: number | null
}

export type ChatStepStatus = AgentStepStatus
export type ChatStepItem = AgentStepItem
export type ChatQuestionItem = AgentQuestionItem

export interface ChatToolCallItem {
  callId: string
  name: string
  argsPreview: string
  status: 'running' | 'done' | 'error'
  outputPreview?: string
  autoReview?: ToolAutoReviewInfo
}

export interface ChatCheckpointItem {
  checkpointId: string
  filePath: string
  summaryMarkdown: string
  triggerReason: string
  createdAt: number
}

export type ChatMessageFeedback = 'up' | 'down'

export interface ChatSessionReference {
  sessionId: string
  title: string
  engine: EngineId
  projectId: string
  projectName?: string
}

export type TokenSpeedBasis = 'streaming' | 'model-elapsed' | 'total-duration'

/**
 * Compact persisted per-turn output throughput summary stored on assistant messages so
 * reopened sessions keep consistent speed metrics instead of falling back to wall-clock duration.
 */
export interface ChatMessageSpeedMetrics {
  tokensPerSec: number
  outputTokens: number
  estimated: boolean
  basis: TokenSpeedBasis
  ttftMs?: number | null
  activeOutputMs?: number | null
  modelElapsedMs?: number | null
  blockedWaitMs?: number | null
}

export interface ChatMessage {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system' | 'checkpoint'
  content: string
  thinking?: string
  steps?: ChatStepItem[]
  stepsExplanation?: string
  questions?: ChatQuestionItem[]
  toolCalls?: ChatToolCallItem[]
  warnings?: string[]
  attachments?: StagedAttachment[]
  /** Other Patchbay sessions referenced via `@` in this user turn (persisted metadata for UI & reuse). */
  referencedSessions?: ChatSessionReference[]
  usage?: UnifiedUsage
  durationMs?: number
  /** Persisted speed metrics computed on turn completion (excluding tool/approval waits). */
  speedMetrics?: ChatMessageSpeedMetrics
  checkpoint?: ChatCheckpointItem
  feedback?: ChatMessageFeedback | null
  /** Marks a user message injected mid-turn via native engine steering (e.g. Codex turn/steer). */
  steered?: boolean
  /** Engine-native turn identifier when available (e.g. Codex turnId for lossless mid-history fork). */
  turnId?: string
  createdAt: number
}

export type SteerRejectReason =
  | 'no-active-turn'
  | 'not-steerable'
  | 'unsupported'
  | 'session-unavailable'
  | 'error'

export interface SteerTurnInput {
  sessionId: string
  text: string
  attachments?: StagedAttachment[]
}

export interface SteerTurnResult {
  accepted: boolean
  turnId?: string
  messageId?: string
  reason?: SteerRejectReason
  errorMessage?: string
}

export interface PendingApproval {
  sessionId: string
  requestId: string
  kind: 'file' | 'command' | 'other'
  summary: string
  rawPayload: unknown
  escalationReason?: string
  diffPreviews?: ApprovalDiffPreview[]
  createdAt: number
}

export type ApprovalRuleScope = 'session' | 'project'
export type ApprovalRuleKind = 'command' | 'file'
export type ApprovalRuleMatchType = 'prefix' | 'exact'

export interface ApprovalRule {
  id: string
  scope: ApprovalRuleScope
  projectId?: string
  kind: ApprovalRuleKind
  pattern: string
  matchType: ApprovalRuleMatchType
  createdAt: number
  label?: string
}

export interface AddApprovalRuleInput {
  scope: ApprovalRuleScope
  sessionId?: string
  projectId?: string
  worktreePath?: string | null
  kind: ApprovalRuleKind
  pattern: string
  matchType: ApprovalRuleMatchType
  label?: string
}

export interface RemoveApprovalRuleInput {
  scope: ApprovalRuleScope
  ruleId: string
  sessionId?: string
  projectId?: string
}

export interface ApprovalAuditEntry {
  ts: number
  sessionId: string
  projectId: string
  requestId: string
  kind: 'file' | 'command' | 'other'
  decision: 'allow' | 'deny'
  resolvedBy: 'rule'
  ruleId: string
  ruleScope: ApprovalRuleScope
  rulePattern: string
  ruleMatchType: ApprovalRuleMatchType
  summary: string
}

export type CliCompatibilityStatus = 'compatible' | 'outdated' | 'unknown' | 'missing'

export interface CliProbeItem {
  name: 'agy' | 'codex' | 'workbuddy' | 'git' | 'svn'
  available: boolean
  version: string | null
  executablePath: string | null
  message: string
  details?: Record<string, unknown>
  /** Recommended minimum version baseline for protocol compatibility (agy / codex / workbuddy). */
  minRecommendedVersion?: string | null
  /** Local compatibility status against Patchbay's recommended baseline. */
  compatibility?: CliCompatibilityStatus
  /** Concise manual upgrade command reference for users. */
  upgradeCommand?: string | null
}

export interface EnvironmentProbeResult {
  checkedAt: number
  agy: CliProbeItem
  codex: CliProbeItem
  workbuddy?: CliProbeItem
  git: CliProbeItem
  svn: CliProbeItem
}

export type DoctorCheckSeverity = 'ok' | 'warn' | 'error'

export interface DoctorCliCheckItem {
  name: 'agy' | 'codex' | 'workbuddy' | 'git' | 'svn'
  available: boolean
  severity: DoctorCheckSeverity
  version: string | null
  executablePath: string | null
  message: string
  upgradeHint: string
  minRecommendedVersion?: string | null
  compatibility?: CliCompatibilityStatus
}

export type AppUpdateStatus = 'up-to-date' | 'update-available' | 'skipped' | 'error'

export type AppUpdateAssetKind = 'nsis' | 'portable' | 'checksums' | 'other'

export interface AppUpdateAssetSummary {
  name: string
  sizeBytes: number
  downloadUrl: string
  kind: AppUpdateAssetKind
}

export interface AppUpdateCheckOptions {
  force?: boolean
  includePrerelease?: boolean
}

export interface AppUpdateCheckResult {
  status: AppUpdateStatus
  currentVersion: string
  latestVersion: string | null
  releaseTag: string | null
  releaseName: string | null
  releaseUrl: string | null
  publishedAt: string | null
  prerelease: boolean
  releaseNotes: string | null
  assets: AppUpdateAssetSummary[]
  checkedAt: number
  fromCache: boolean
  skippedVersion: string | null
  errorMessage: string | null
}

export type AppInstallKind = 'nsis' | 'portable' | 'dev' | 'unsupported'

export type AppUpdateDownloadPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'

export interface AppUpdateDownloadState {
  revision: number
  phase: AppUpdateDownloadPhase
  installKind: AppInstallKind
  canAutoInstall: boolean
  unsupportedReason: string | null
  targetVersion: string | null
  releaseTag: string | null
  assetName: string | null
  assetKind: AppUpdateAssetKind | null
  downloadedBytes: number
  totalBytes: number | null
  bytesPerSecond: number
  sha256Expected: string | null
  sha256Actual: string | null
  verified: boolean
  downloadedFilePath: string | null
  errorMessage: string | null
  updatedAt: number
}

export interface AppUpdateInstallOptions {
  confirmedActiveTasks?: boolean
}

export interface AppUpdateInstallResult {
  started: boolean
  error?: string
}

export type CliRemoteUpdateStatus = 'up-to-date' | 'update-available' | 'unsupported' | 'error'

export interface CliRemoteUpdateItem {
  name: 'codex' | 'agy' | 'workbuddy'
  availableLocally: boolean
  currentVersion: string | null
  minRecommendedVersion: string | null
  compatibility: CliCompatibilityStatus
  remoteStatus: CliRemoteUpdateStatus
  latestVersion: string | null
  releaseUrl: string | null
  upgradeCommand: string
  alternativeUpgradeCommand?: string | null
  message: string
  checkedAt: number
}

export interface CliUpdatesCheckResult {
  checkedAt: number
  codex: CliRemoteUpdateItem
  agy: CliRemoteUpdateItem
  workbuddy?: CliRemoteUpdateItem
}

export interface DoctorSettingsCheckResult {
  severity: DoctorCheckSeverity
  exists: boolean
  validJson: boolean
  issues: string[]
  summary: string
}

export interface DoctorDatabaseCheckResult {
  severity: DoctorCheckSeverity
  ok: boolean
  details: string[]
  summary: string
}

export interface DoctorStorageCheckResult {
  severity: DoctorCheckSeverity
  writable: boolean
  availableBytes: number | null
  totalBytes: number | null
  summary: string
}

export interface DoctorSearchIndexCheckResult {
  severity: DoctorCheckSeverity
  ok: boolean
  state: SessionSearchIndexState
  sqliteVersion: string | null
  fts5Available: boolean
  quickCheckOk: boolean
  ftsIntegrityOk: boolean
  indexedSessions: number
  indexedMessages: number
  totalSessions: number
  dbSizeBytes: number
  corruptRecoveryCount: number
  degradedReason: string | null
  details: string[]
  summary: string
}

export interface DoctorDiagnosticsReport {
  checkedAt: number
  overallStatus: DoctorCheckSeverity
  platform: string
  nodeVersion: string
  appVersion: string
  cli: {
    agy: DoctorCliCheckItem
    codex: DoctorCliCheckItem
    workbuddy?: DoctorCliCheckItem
    git: DoctorCliCheckItem
    svn: DoctorCliCheckItem
  }
  settings: DoctorSettingsCheckResult
  database: DoctorDatabaseCheckResult
  storage: DoctorStorageCheckResult
  searchIndex?: DoctorSearchIndexCheckResult
  redactedSummaryText: string
}

export interface DiagnosticZipExportOptions {
  /** Include redacted tail of `%APPDATA%\patchbay\logs\main.log` (default: true). */
  includeMainLog?: boolean
  /** Include IP-stripped, field-whitelisted tail of `remote-audit.jsonl` (default: false). */
  includeRemoteAudit?: boolean
}

export interface DiagnosticZipEntrySummary {
  name: string
  sizeBytes: number
  compressedBytes: number
  sha256: string
  method: 'store' | 'deflate'
}

export interface DiagnosticZipExportResult {
  canceled: boolean
  fileName: string | null
  savedPath: string | null
  sizeBytes: number
  entryCount: number
  entries: DiagnosticZipEntrySummary[]
  redactionCount: number
  postAuditRedactions: number
  includedMainLog: boolean
  includedRemoteAudit: boolean
  createdAt: number
}

export interface AutoCompactOverride {
  enabled?: boolean
  maxTokens?: number | null
  contextRatio?: number | null
}

export interface AutoCompactConfig {
  enabled: boolean
  maxTokens: number | null
  contextRatio: number | null
  overrides: Record<string, AutoCompactOverride>
}

export interface TtlPolicyConfig {
  tmpAndTrashDays: number
  acceptedBaselinesDays: number
  pendingBaselinesDays: number
  checkpointsAndHandoffDays: number
  maxDiskBytes: number
}

export type DesktopCloseBehavior = 'ask' | 'tray' | 'quit'

export interface DesktopNotificationSettings {
  enabled: boolean
  onApproval: boolean
  onCompleted: boolean
  onError: boolean
  soundEnabled: boolean
  dnd: boolean
}

export interface DesktopGuardSettings {
  closeBehavior: DesktopCloseBehavior
  trayEnabled: boolean
  /** Auto-launch Patchbay when the OS desktop user signs in (packaged builds only). */
  launchAtLogin?: boolean
  /** Start hidden in the system tray when launched with `--start-hidden` (requires `trayEnabled`). */
  startHiddenToTray?: boolean
  notifications: DesktopNotificationSettings
}

export interface TurnWatchdogSettings {
  enabled: boolean
  stallThresholdSeconds: number
}

export interface BackupSettings {
  autoEnabled: boolean
  keepCount: number
  intervalHours: number
}

export interface DbIntegrityCheckResult {
  ok: boolean
  details: string[]
  checkedAt: number
}

export type BackupRecordKind = 'auto' | 'manual' | 'pre-restore'

export interface BackupArchiveInfo {
  fileName: string
  absPath: string
  kind: BackupRecordKind
  sizeBytes: number
  createdAt: number
  appVersion: string | null
}

export interface BackupStatus {
  backupsDir: string
  integrity: DbIntegrityCheckResult
  lastBackupAt: number | null
  lastBackupFileName: string | null
  backupCount: number
  totalBytes: number
  autoEnabled: boolean
  keepCount: number
  intervalHours: number
  pendingRestorePath?: string | null
}

export interface BackupExportResult {
  canceled: boolean
  fileName: string | null
  savedPath: string | null
  sizeBytes: number
  createdAt: number
}

export interface RestoreBackupSource {
  fileName?: string
  filePath?: string
}

export interface RestoreBackupResult {
  restored: boolean
  canceled?: boolean
  requiresRestart: boolean
  hotReloaded: boolean
  preRestoreBackup: BackupArchiveInfo | null
  restoredFrom: string | null
  message: string
}

export interface RecentProjectEntry {
  name: string
  rootPath: string
  vcsType?: VcsKind
  lastOpenedAt: number
}

export type ColorMode = 'dark' | 'light' | 'system'

export type AccentThemeId = 'cobalt' | 'emerald' | 'violet' | 'amber'

export type UiDensity = 'comfortable' | 'compact'

export type TerminalShellPreset = 'auto' | 'powershell' | 'pwsh' | 'cmd' | 'git-bash'

export interface AppearanceSettings {
  colorMode?: ColorMode
  accentTheme: AccentThemeId
  uiDensity: UiDensity
  chatFontSize: number
  codeFontSize: number
}

export interface ChatBehaviorSettings {
  sendOnEnter: boolean
  defaultExpandThinking: boolean
  defaultExpandTools: boolean
  autoTagNewSessions?: boolean
}

export interface WorkbenchPreferencesSettings {
  diffLineWrap: boolean
  diffCollapseUnchanged: boolean
  terminalShell: TerminalShellPreset
  terminalFontSize: number
}

export interface UpdateCheckSettings {
  /** Automatically check GitHub Releases shortly after desktop startup and periodically while running (2h cooldown). */
  autoCheckEnabled: boolean
  /** Include GitHub pre-release versions when checking for Patchbay updates. */
  includePrerelease: boolean
  /** Normalized version skipped by user (e.g. "0.2.0"), or null when none skipped. */
  skippedVersion: string | null
}

export interface PatchbaySettings {
  svnPath: string | null
  /** Optional custom executable or entry script path for WorkBuddy / CodeBuddy CLI (`codebuddy` / `cbc`). */
  workbuddyPath?: string | null
  defaultEngine: EngineId
  defaultModel?: string | null
  defaultMode: UnifiedMode
  autoCompact: AutoCompactConfig
  ttl: TtlPolicyConfig
  pluginDock: PluginDockSettings
  externalIde: ExternalIdeConfig
  onboardingCompleted?: boolean
  confirmBeforeDeleteSession?: boolean
  remoteGateway?: RemoteGatewayConfig
  desktop?: DesktopGuardSettings
  watchdog?: TurnWatchdogSettings
  approvalRulesByProject?: Record<string, ApprovalRule[]>
  backup?: BackupSettings
  recentProjects?: RecentProjectEntry[]
  appearance?: AppearanceSettings
  chatBehavior?: ChatBehaviorSettings
  workbench?: WorkbenchPreferencesSettings
  shortcuts?: ShortcutSettings
  /** Global user-configured prompt templates triggered via `/<trigger>` in composer. */
  promptTemplates?: PromptTemplate[]
  /** Pinned single-layer project group IDs persisted in settings.json (zero DB schema change). */
  pinnedProjectGroupIds?: string[]
  /** Pinned single-layer session group IDs persisted in settings.json (zero DB schema change). */
  pinnedSessionGroupIds?: string[]
  /** Historical project root paths persisted in settings.json (zero DB schema change) for remapping legacy absolute file links. */
  previousRootPathsByProject?: Record<string, string[]>
  /** Optional custom container directory for newly created Git worktrees (null = sibling `<parent>/<repo>.worktrees`). */
  worktreeRootDir?: string | null
  /** Maximum linked worktrees allowed per project for guarded/automated creation (default 10). */
  maxManagedWorktreesPerProject?: number
  /** Lightweight GitHub Releases update-check preferences persisted in settings.json. */
  updates?: UpdateCheckSettings
}

export interface FileTreeEntry {
  name: string
  relPath: string
  isDirectory: boolean
  size: number
  mtimeMs: number
}

export interface FileImagePreview {
  dataUrl: string | null
  mimeType: string
  bytes: number
  tooLarge?: boolean
  maxBytes?: number
  isSvg?: boolean
}

export interface ArchivePreviewEntry {
  name: string
  isDirectory: boolean
  compressedSize: number
  uncompressedSize: number
}

export interface OfficeSheetPreview {
  name: string
  rows: string[][]
  truncated?: boolean
}

export interface OfficeSlidePreview {
  index: number
  texts: string[]
}

export interface HexDumpLine {
  offset: string
  hex: string
  ascii: string
}

export type FileRichPreview =
  | {
      kind: 'pdf'
      mimeType: 'application/pdf'
      bytes: number
      dataUrl: string | null
      tooLarge?: boolean
      maxBytes?: number
    }
  | {
      kind: 'audio' | 'video'
      mimeType: string
      bytes: number
      dataUrl: string | null
      tooLarge?: boolean
      maxBytes?: number
    }
  | {
      kind: 'archive'
      format: 'zip'
      bytes: number
      totalEntries: number
      truncated: boolean
      entries: ArchivePreviewEntry[]
      error?: string
    }
  | {
      kind: 'office'
      format: 'docx' | 'xlsx' | 'pptx'
      bytes: number
      truncated: boolean
      paragraphs?: string[]
      sheets?: OfficeSheetPreview[]
      slides?: OfficeSlidePreview[]
      error?: string
    }
  | {
      kind: 'binary-hex'
      mimeType: string
      bytes: number
      inspectedBytes: number
      hexLines: HexDumpLine[]
    }

export interface FileTransferTicketRequest {
  projectId: string
  relPath: string
  worktreePath?: string | null
  purpose: 'download' | 'stream'
}

export interface FileTransferTicketResult {
  ticket: string
  /** Relative gateway path (e.g. `/api/files/stream/<ticket>`), resolved against gateway baseUrl. */
  streamPath: string
  expiresAt: number
  fileName: string
  mimeType: string
  size: number
  purpose: 'download' | 'stream'
}

export type FileEditBlockReason =
  | 'external'
  | 'outside-project'
  | 'sensitive'
  | 'symlink'
  | 'hardlink'
  | 'not-regular-file'
  | 'binary'
  | 'truncated'
  | 'too-large'
  | 'unsupported-encoding'
  | 'mixed-eol'
  | 'read-only'

export type FileEolKind = 'LF' | 'CRLF' | 'mixed' | 'CR' | 'none'

export type FileEditability =
  | { allowed: true }
  | { allowed: false; reason: FileEditBlockReason }

export interface FileContentResult {
  relPath: string
  absPath: string
  content: string
  encoding: string
  lineEnding: 'CRLF' | 'LF'
  isBinary: boolean
  truncated: boolean
  lineCount: number
  mtimeMs: number
  /** Raw disk byte size when available. */
  fileSize?: number
  isExternal?: boolean
  /** Bounded image preview payload for supported raster/SVG image files. */
  imagePreview?: FileImagePreview
  /** Built-in rich preview payload for PDF, audio/video, ZIP, Office (.docx/.xlsx/.pptx), or binary hex dump. */
  richPreview?: FileRichPreview
  /** 完整原始磁盘字节（含 BOM 与原始行尾）的小写 64 位 SHA-256 摘要；截断/二进制/不可读时省略 */
  sha256?: string
  /** 精确原始行尾分类（供编辑资格判定与无损写回使用） */
  eolKind?: FileEolKind
  /** 服务端计算的文件可编辑性判定；缺省按不可编辑处理 */
  editability?: FileEditability
}

export interface ExternalFileContentResult extends FileContentResult {
  isExternal: true
  startLine?: number
  endLine?: number
}

export interface WriteProjectFileInput {
  projectId: string
  worktreePath: string | null
  relPath: string
  expectedSha256: string
  /** CM6 内部 LF 规范化后的正文；BOM/EOL 由服务端基于锁内磁盘原文还原 */
  content: string
}

export type WriteProjectFileErrorCode =
  | 'INVALID_INPUT'
  | 'PROJECT_NOT_FOUND'
  | 'WORKTREE_UNAVAILABLE'
  | 'PATH_DENIED'
  | 'FILE_NOT_FOUND'
  | 'NOT_EDITABLE'
  | 'TOO_LARGE'
  | 'CONFLICT'
  | 'PERMISSION_DENIED'
  | 'FILE_BUSY'
  | 'WRITE_FAILED'
  | 'WRITE_INDETERMINATE'

export type WriteProjectFileResult =
  | { ok: true; file: FileContentResult; changed: boolean }
  | { ok: false; code: WriteProjectFileErrorCode; reason?: FileEditBlockReason; message: string }

export interface OpenLocalPathResult {
  opened: boolean
  mode: 'open' | 'reveal'
  absPath: string
}

export interface FileSearchMatch {
  relPath: string
  name: string
  isDirectory?: boolean
}

export type ComposerCommandCategory = 'engine' | 'skill' | 'workflow'

export interface ComposerCommandEntry {
  id: string
  name: string
  label?: string
  description: string
  category: ComposerCommandCategory
  source:
    | 'acp-live'
    | 'agy-builtin'
    | 'codex-builtin'
    | 'workbuddy-builtin'
    | 'project'
    | 'user'
    | 'builtin'
  insertPrefix: '/' | '$'
  filePath?: string
  keywords?: string[]
}

export interface ComposerRuleEntry {
  relPath: string
  name: string
  scope: 'project' | 'docs'
  description?: string
}

export interface ComposerCatalogResult {
  engine: EngineId
  commands: ComposerCommandEntry[]
  skills: ComposerCommandEntry[]
  rules: ComposerRuleEntry[]
  fetchedAt: number
}

export interface StagedAttachment {
  id: string
  fileName: string
  absPath: string
  mimeType: string
  size: number
}

export type DiffBaselineSource = 'session' | 'vcs'

export interface DiffHunk {
  id: string
  index: number
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  removedLines: string[]
  addedLines: string[]
}

export interface FileDiffSummary {
  relPath: string
  status: 'modified' | 'added' | 'deleted' | 'accepted' | 'reverted'
  hasBaseline: boolean
  externalConflict: boolean
  hunkCount: number
  addedLineCount: number
  removedLineCount: number
  statsSkipped?: boolean
  diskBytes?: number
  updatedAt: number
}

export type DiffBaselineState = 'snapshot' | 'confirmed-new' | 'unavailable'

export interface ImageDiffPreview {
  beforeDataUrl: string | null
  afterDataUrl: string | null
  mimeType: string
  beforeBytes?: number
  afterBytes?: number
  tooLarge?: boolean
  maxBytes?: number
  isSvg?: boolean
}

export interface FileDiffView {
  baselineSha256?: string
  latestUndoId?: string | null
  contentOmitted?: boolean
  baselineBytes?: number
  diskBytes?: number
  totalHunkCount?: number
  totalAddedLines?: number
  totalRemovedLines?: number
  /** Detected text encoding (e.g. 'utf-8', 'utf-8-bom', 'gb18030', 'binary'). */
  encoding?: string
  /** Bounded image preview payload for supported image/SVG files (<= 5MB per side). */
  imageDiff?: ImageDiffPreview
  relPath: string
  baselineSource: DiffBaselineSource
  baselineState: DiffBaselineState
  baselineContent: string
  diskContent: string
  baselineExists: boolean
  diskExists: boolean
  isBinary: boolean
  canMutate: boolean
  canRevert?: boolean
  diskSha256: string
  lineEnding: 'CRLF' | 'LF'
  hunks: DiffHunk[]
  externalConflict: boolean
  canUndo: boolean
  diskMtimeMs: number | null
}

export interface DiffMutationResult {
  view: FileDiffView
  undoId?: string
  trashPath?: string
}

export interface VcsFileStatus {
  discardBlocked?: boolean
  relPath: string
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
  staged?: boolean
  origPath?: string
}

export interface VcsCommit {
  rev: string
  shortRev: string
  author: string
  date: string
  message: string
  files?: string[]
}

export interface VcsFileDiff {
  relPath: string
  status: 'modified' | 'added' | 'deleted' | 'renamed'
  oldContent: string
  newContent: string
  patchText?: string
}

export interface VcsBlameLine {
  lineNumber: number
  rev: string
  author: string
  date: string
  content: string
}

export interface VcsDiscardResult {
  rollbackError?: string
  backupId?: string
  relPath: string
  trashPath: string | null
  restored: boolean
}

export type WorktreeMergeStatus = 'ancestor' | 'patch-equivalent' | 'unmerged' | 'unknown'

export interface WorktreeInfo {
  /** Resolved absolute path of the worktree root directory. */
  path: string
  /** HEAD commit SHA, or null for unborn HEAD / bare / missing metadata. */
  head: string | null
  /** Short branch name (without `refs/heads/`), or null when detached or bare. */
  branch: string | null
  /** True when HEAD is detached. */
  detached: boolean
  /** True when the entry is a bare worktree. */
  bare: boolean
  /** True for the primary (main) worktree. */
  isMain: boolean
  /** True when locked via `git worktree lock`. */
  locked: boolean
  /** Optional lock reason reported by git. */
  lockReason: string | null
  /** True when git reports the worktree as prunable. */
  prunable: boolean
  /** Optional prunable reason reported by git. */
  prunableReason: string | null
  /** True when the worktree directory no longer exists on disk. */
  missing: boolean
  /** Number of dirty entries from `git status --porcelain=v1 -z` (0 when missing/bare/clean). */
  dirtyCount: number
  /** Commits ahead of `baseRef` (null if unknown). */
  ahead: number | null
  /** Commits behind `baseRef` (null if unknown). */
  behind: number | null
  /** Base ref used for ahead/behind and merge-status detection (null if unavailable). */
  baseRef: string | null
  /** Merge status relative to `baseRef`. */
  mergeStatus: WorktreeMergeStatus
}

export interface CreateWorktreeInput {
  /** Desired branch name. When omitted, auto-generates `wt/<slug>-<4hex>`. */
  branch?: string
  /** Optional hint used to derive the slug when auto-generating branch/directory names. */
  slug?: string
  /** Base ref to branch from (default `HEAD`). Ignored when `useExistingBranch` is true. */
  baseRef?: string
  /** When true, attach to an existing local branch instead of creating a new branch with `-b`. */
  useExistingBranch?: boolean
  /** Optional custom container root directory override. */
  rootDir?: string | null
  /** Optional project identifier used in drive-root fallback path naming. */
  projectId?: string
  /** When true, enforce `maxManagedWorktrees` linked-worktree cap (e.g. MCP/automated callers). */
  enforceLimit?: boolean
  /** Optional cap override when `enforceLimit` is true (default 10). */
  maxManagedWorktrees?: number
}

export interface RemoveWorktreeInput {
  /** Path of the linked worktree to remove. */
  worktreePath: string
  /** Pass `--force` to `git worktree remove` (required for dirty worktrees). */
  force?: boolean
  /** Also delete the local branch associated with this worktree (default false). */
  deleteBranch?: boolean
  /** Use `git branch -D` instead of `-d` when `deleteBranch` is true (default false). */
  forceDeleteBranch?: boolean
}

export interface RemoveWorktreeResult {
  removedPath: string
  branch: string | null
  branchDeleted: boolean
  branchDeleteError?: string
}

export interface PruneWorktreesResult {
  prunedPaths: string[]
  output: string
}

export type SessionWorktreeBindingInput =
  | {
      mode: 'create'
      branch?: string
      slug?: string
      baseRef?: string
      useExistingBranch?: boolean
      enforceLimit?: boolean
    }
  | {
      mode: 'existing'
      worktreePath: string
    }

export interface TerminalTabInfo {
  terminalId: string
  projectId: string
  title: string
  cwd: string
  shell: string
  alive: boolean
  createdAt: number
}

export interface CacheCategoryUsage {
  category: 'tmp' | 'trash' | 'baselines' | 'checkpoints' | 'handoff' | 'other'
  bytes: number
  fileCount: number
}

export interface CacheStats {
  dataRoot: string
  totalBytes: number
  maxDiskBytes: number
  sessionCount: number
  pinnedOrExemptCount: number
  categories: CacheCategoryUsage[]
}

export interface TtlCleanupResult {
  removedFiles: number
  freedBytes: number
  skippedSessions: number
  pendingBaselineWarnings: Array<{ sessionId: string; title: string; ageDays: number }>
  lruEvictedBytes: number
}

export interface MarkdownExportOptions {
  includeThinking: boolean
  includeToolCalls: boolean
  includeUsageHeader: boolean
}

export interface MarkdownExportResult {
  fileName: string
  markdown: string
  savedPath?: string
}

export interface SessionBatchAction {
  sessionIds: string[]
  action: 'archive' | 'unarchive' | 'pin' | 'unpin' | 'add-tag' | 'remove-tag' | 'move-group' | 'delete'
  tag?: string
  groupId?: string | null
}

export interface SessionRecoverableError {
  message: string
  code: UnifiedErrorCode
  recoverable: boolean
  occurredAt: number
}

export interface SessionHistoryCorruption {
  reason: 'empty' | 'invalid-utf8' | 'invalid-json' | 'invalid-shape' | 'io-error'
  message: string
  filePath: string
  detectedAt: number
}

export interface SessionRuntimeState {
  sessionId: string
  models: ModelOption[]
  rateLimit?: RateLimitInfo
  pendingApprovals: PendingApproval[]
  recoverableError?: SessionRecoverableError | null
  /** Non-fatal notice when persisted session messages.json was empty or corrupted and safely degraded. */
  historyCorruption?: SessionHistoryCorruption | null
  stalledSince?: number | null
  lastActivityLabel?: string | null
  activeToolCount?: number
  /** True when the session's underlying adapter supports non-destructive mid-turn steering. */
  supportsSteer?: boolean
  /** Persisted per-session thought level stored in private sessions/<id>/meta.json. */
  thoughtLevel?: string | null
  /** Persisted per-session Codex service tier (e.g. fast / ultrafast) stored in sessions/<id>/meta.json. */
  serviceTier?: string | null
  /** Persisted per-session Codex reasoning summary preference stored in sessions/<id>/meta.json. */
  reasoningSummary?: ReasoningSummaryLevel | null
  /** Latest monotonic event sequence id emitted for this session on the current host epoch. */
  latestSeq?: number
  /** True when the session currently has an active in-flight turn on the backend. */
  hasActiveTurn?: boolean
  /** Host timestamp (ms) when the currently active turn started, if any. */
  activeTurnStartedAt?: number | null
}

export type SessionRuntimeInfo = SessionRuntimeState

export interface HandoffFileMeta {
  sessionId: string
  fileName: string
  filePath: string
  size: number
  updatedAt: number
}

export interface HandoffFileContent extends HandoffFileMeta {
  content: string
}

export interface EngineSwitchPreview {
  sourceSessionId: string
  sourceEngine: EngineId
  targetEngine: EngineId
  suggestedTitle: string
  defaultFileName: string
  handoffMarkdown: string
  pendingDiffFiles: string[]
  vcsSummary: string
}

export interface SwitchSessionEngineInput {
  sourceSessionId: string
  targetEngine: EngineId
  title?: string
  model?: string | null
  mode?: UnifiedMode
  handoffMarkdown: string
  initialPrompt?: string
  autoSend?: boolean
}

export interface SwitchSessionEngineResult {
  newSession: Session
  handoff: HandoffFileMeta
  sourceSessionId: string
}

export interface ForkSessionInput {
  sourceSessionId: string
  upToMessageId: string
  title?: string
  mode?: UnifiedMode
  targetEngine?: EngineId
  worktree?: SessionWorktreeBindingInput | null
}

export interface ForkSessionResult {
  newSession: Session
  handoff: HandoffFileMeta | null
  sourceSessionId: string
  upToMessageId: string
  copiedMessageCount: number
  forkMode?: 'native' | 'handoff'
}

export interface SessionLineage {
  sessionId: string
  parent: Session | null
  children: Session[]
  handoffFileName: string | null
}

export type UsageTimeGranularity = 'hour' | 'day' | 'week'
export type UsageExportFormat = 'csv' | 'json'

export interface UsageAnalyticsQuery {
  fromTs?: number | null
  toTs?: number | null
  projectId?: string | null
  sessionId?: string | null
  engine?: EngineId | null
  model?: string | null
  granularity?: UsageTimeGranularity
  /** Client timezone offset in minutes (same sign as Date#getTimezoneOffset: UTC+8 => -480). */
  tzOffsetMinutes?: number | null
  page?: number
  pageSize?: number
}

export interface InFlightUsageItem {
  operationId: string
  sessionId: string
  sessionTitle: string
  projectId: string
  projectName: string
  engine: EngineId
  model: string | null
  startedAt: number
  /** Confirmed billable delta accumulated so far (null when engine only reports at turn end, e.g. agy). */
  usage: UnifiedUsage | null
  contextUsed: number | null
  contextWindow: number | null
}

export interface UsageTotals {
  turnCount: number
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number
  avgDurationMs: number | null
}

export interface UsageProjectBreakdown extends UsageTotals {
  projectId: string
  projectName: string
}

export interface UsageSessionBreakdown extends UsageTotals {
  sessionId: string
  sessionTitle: string
  projectId: string
  engine: EngineId
  model: string | null
  distinctModelCount?: number
  lastUsedAt: number
}

export interface UsageEngineModelBreakdown extends UsageTotals {
  engine: EngineId
  model: string
  /** Optional human-readable display name (e.g. "Gemini 4 Neon (High)"). */
  displayName?: string
  /** Optional distinct session/conversation count using this model. */
  sessionCount?: number
  /** Optional share percentage (0..100) of total tokens. */
  sharePercent?: number
}

export interface UsageTrendBucket extends UsageTotals {
  bucketKey: string
  bucketStartTs: number
}

export interface UsageReportResult {
  query: UsageAnalyticsQuery
  totals: UsageTotals
  byProject: UsageProjectBreakdown[]
  bySession: UsageSessionBreakdown[]
  byEngineModel: UsageEngineModelBreakdown[]
  trend: UsageTrendBucket[]
  records: UsageRecord[]
  totalRecordCount: number
  /** Active in-flight turns shown separately from settled SQLite ledger totals (never summed together). */
  inFlightTurns?: InFlightUsageItem[]
}

export type LocalUsageSourceId = 'agy-cli' | 'agy-desktop' | 'codex-cli'

export interface LocalGlobalUsageQuery {
  fromTs?: number | null
  toTs?: number | null
  sources?: LocalUsageSourceId[]
  granularity?: UsageTimeGranularity
  tzOffsetMinutes?: number | null
  /** Optional workspace/project key filter (normalized path or '__none__'). */
  projectKey?: string | null
  /** Optional canonical model ID filter. */
  model?: string | null
  /** Optional engine filter ('agy' | 'codex'). */
  engine?: EngineId | null
  forceRescan?: boolean
}

export interface LocalGlobalUsageSourceSummary {
  sourceId: LocalUsageSourceId
  label: string
  engine: EngineId
  available: boolean
  rootPath: string
  sessionCount: number
  eventCount: number
  deduplicatedCount: number
  skippedFiles: number
  totals: UsageTotals
}

export interface LocalUsageProjectBreakdown extends UsageTotals {
  projectKey: string
  projectName: string
  projectPath: string
  sessionCount: number
  sharePercent: number
  lastActiveAt: number | null
}

export interface LocalUsageCatalogProjectOption {
  projectKey: string
  projectName: string
  projectPath: string
  sessionCount: number
}

export interface LocalUsageCatalogModelOption {
  engine: EngineId
  model: string
  displayName: string
}

export interface LocalGlobalUsageResult {
  query: LocalGlobalUsageQuery
  scannedAt: number
  durationMs: number
  totals: UsageTotals
  deduplicatedEvents: number
  sources: LocalGlobalUsageSourceSummary[]
  byProject: LocalUsageProjectBreakdown[]
  byModel: UsageEngineModelBreakdown[]
  trend: UsageTrendBucket[]
  /** Number of distinct active local calendar days in the filtered result. */
  activeDays: number
  /** Average total tokens per active day in the filtered result. */
  avgTokensPerActiveDay: number
  /** Total distinct matched sessions/conversations across selected sources. */
  totalSessions: number
  /** Unfiltered project/workspace options discovered in the current scan for dropdown filtering. */
  availableProjects: LocalUsageCatalogProjectOption[]
  /** Unfiltered engine+model options discovered in the current scan for dropdown filtering. */
  availableModels: LocalUsageCatalogModelOption[]
}

export interface EngineQuotaQueryOptions {
  forceRefresh?: boolean
  /** Optional subset of engines to probe; defaults to all engines (`['agy', 'codex']`). */
  engines?: EngineId[]
}

export interface EngineQuotaSnapshot {
  engine: EngineId
  rateLimit: RateLimitInfo | null
  updatedAt: number | null
  sourceSessionId: string | null
}

export interface UsageExportResult {
  format: UsageExportFormat
  fileName: string
  content: string
  rowCount: number
  savedPath?: string
}

export type ExternalIdePresetId = 'vscode' | 'cursor' | 'antigravity' | 'rider' | 'custom'

export interface ExternalIdeConfig {
  preset: ExternalIdePresetId
  executablePath: string | null
  argsTemplate: string[]
}

export interface ExternalIdePresetInfo {
  id: ExternalIdePresetId
  label: string
  defaultArgsTemplate: string[]
  detectedPath: string | null
  available: boolean
}

export interface OpenInExternalIdeInput {
  projectId: string
  worktreePath?: string | null
  relPath?: string | null
  line?: number | null
  column?: number | null
}

export interface OpenInExternalIdeResult {
  launched: boolean
  executablePath: string
  args: string[]
  message?: string
}

// ---------------- Local CLI History Read-Only Scan & Clean Import (P7.7) ----------------

export type CliHistorySourceFormat = 'codex-session' | 'agy-transcript' | 'generic-jsonl'

export interface CliHistoryScanInput {
  customDir?: string | null
  customFile?: string | null
}

export interface CliHistoryCleanupStats {
  strippedSystemReminders: number
  strippedEnvironmentContexts: number
  strippedCompactionBlocks: number
  strippedToolSchemaBlocks: number
  droppedNoiseRecords: number
}

export interface CliHistoryCandidate {
  importSourceHash: string
  engine: EngineId
  sourceFormat: CliHistorySourceFormat
  sourcePath: string
  fileName: string
  fileSizeBytes: number
  externalSessionId: string | null
  title: string
  previewText: string
  cwd: string | null
  model: string | null
  messageCount: number
  userMessageCount: number
  assistantMessageCount: number
  startedAt: number
  updatedAt: number
  matchedProjectId: string | null
  matchedProjectName: string | null
  alreadyImported: boolean
  importedSessionId: string | null
  cleanupStats: CliHistoryCleanupStats
}

export type CliHistorySkipReason =
  | 'credential-blacklist'
  | 'too-large'
  | 'unreadable'
  | 'empty-or-unsupported'

export interface CliHistoryScanSkippedItem {
  path: string
  reason: CliHistorySkipReason
  detail: string
}

export interface CliHistoryScanResult {
  scannedAt: number
  scannedRoots: string[]
  candidates: CliHistoryCandidate[]
  skipped: CliHistoryScanSkippedItem[]
}

export interface CliHistoryImportSelection {
  sourcePath: string
  importSourceHash?: string
  projectId: string
  title?: string
  engine?: EngineId
  archiveOnImport?: boolean
  tags?: string[]
}

export interface CliHistoryImportInput {
  items: CliHistoryImportSelection[]
  archiveByDefault?: boolean
}

export interface CliHistoryImportedItemResult {
  sourcePath: string
  importSourceHash: string
  status: 'imported' | 'skipped-duplicate' | 'error'
  sessionId?: string
  projectId?: string
  title?: string
  messageCount?: number
  cleanupStats?: CliHistoryCleanupStats
  error?: string
}

export interface CliHistoryImportResult {
  importedCount: number
  duplicateSkippedCount: number
  errorCount: number
  results: CliHistoryImportedItemResult[]
}

// ---------------- Multi-Window & Detached Review Workbench (P7.8) ----------------

export type DetachedWindowRole = 'project' | 'workbench'
export type DetachedWindowTab = 'diff' | 'files' | 'vcs' | 'terminal' | 'preview'

export interface OpenDetachedWindowInput {
  role: DetachedWindowRole
  projectId: string
  sessionId?: string | null
  tab?: DetachedWindowTab
  relPath?: string | null
}

export interface OpenDetachedWindowResult {
  windowId: number
  role: DetachedWindowRole
  projectId: string
  reused: boolean
}

// ---------------- Cross-Window Diff Review Comments Dispatch (P9.1) ----------------

export type DiffReviewDispatchMode = 'insert' | 'send'

export interface DiffReviewDispatchInput {
  projectId: string
  sessionId?: string | null
  mode: DiffReviewDispatchMode
  markdown: string
  commentIds: string[]
}

export interface DiffReviewDispatchResult {
  delivered: boolean
  targetSessionId: string | null
  reason?:
    | 'no-primary-window'
    | 'no-active-session'
    | 'session-mismatch'
    | 'remote-unsupported'
    | 'send-failed'
  message?: string
}

// ---------------- Cross-Session Global Full-Text Search (P9.2a / P11.1) ----------------

export type SessionSearchMatchedField = 'content' | 'thinking' | 'toolCalls' | 'steps'

export type SessionSearchEngineMode = 'fts5' | 'fts5-hybrid' | 'memory-fallback'

export type SessionSearchIndexState =
  | 'ready'
  | 'indexing'
  | 'degraded-memory'
  | 'disabled'

export interface SessionSearchIndexStatus {
  state: SessionSearchIndexState
  engine: SessionSearchEngineMode
  dbPath: string | null
  sqliteVersion: string | null
  fts5Available: boolean
  tokenizer: string
  schemaVersion: string
  indexedSessions: number
  indexedMessages: number
  totalSessions: number
  pendingDirtySessions: number
  dbSizeBytes: number
  lastReconcileAt: number | null
  rebuilding: boolean
  corruptRecoveryCount: number
  degradedReason: string | null
}

export interface RebuildSearchIndexResult {
  ok: boolean
  indexedSessions: number
  indexedMessages: number
  removedOrphanSessions: number
  skippedCorruptSessions: number
  durationMs: number
  status: SessionSearchIndexStatus
  error?: string
}

export interface SessionMessageSearchQuery {
  query: string
  projectId?: string | null
  engine?: EngineId | null
  limit?: number
  includeSideChats?: boolean
  includeArchived?: boolean
}

export interface SessionMessageSearchHit {
  sessionId: string
  projectId: string
  projectName: string
  sessionTitle: string
  engine: EngineId
  archived: boolean
  messageIndex: number
  messageId: string
  role: ChatMessage['role']
  timestamp: number
  snippet: string
  matchStart: number
  matchEnd: number
  matchRanges?: Array<{ start: number; end: number }>
  matchedField: SessionSearchMatchedField
}

export interface SessionMessageSearchResult {
  query: string
  hits: SessionMessageSearchHit[]
  totalMatches: number
  truncated: boolean
  scannedSessions: number
  cacheHits: number
  streamedColdSessions: number
  skippedCorruptSessions: number
  durationMs: number
  searchEngine?: SessionSearchEngineMode
  indexState?: SessionSearchIndexState
}

// ---------------- Subagent Activity Inspector ----------------

export type SubagentStatus = 'starting' | 'running' | 'completed' | 'error' | 'interrupted'

export interface SubagentToolEntry {
  callId: string
  name: string
  argsPreview: string
  outputPreview?: string
  status: 'running' | 'done' | 'error'
}

export interface SubagentUsageSummary {
  inputTokens: number
  cachedReadTokens: number
  outputTokens: number
  totalTokens: number
}

export type SubagentTimelineKind =
  | 'task'
  | 'step'
  | 'message'
  | 'report'
  | 'system'
  | 'error'

export interface SubagentTimelineEntry {
  id: string
  stepIndex: number
  kind: SubagentTimelineKind
  timestamp: number
  status?: 'running' | 'done' | 'error'
  title?: string
  model?: string
  thinking?: string
  text?: string
  toolCalls?: SubagentToolEntry[]
  tokens?: SubagentUsageSummary
}

export interface SubagentWorkItem {
  id: string
  callId?: string
  engine: EngineId
  role: string
  typeName?: string
  model?: string
  workspace?: string
  promptPreview?: string
  prompt?: string
  status: SubagentStatus
  startedAt: number
  updatedAt: number
  completedAt?: number | null
  currentActivity?: string
  stepCount: number
  toolCallCount: number
  usage?: SubagentUsageSummary
  finalReport?: string
  entries: SubagentTimelineEntry[]
  truncatedEntries?: boolean
}

export interface SessionSubagentsSnapshot {
  sessionId: string
  engine: EngineId
  subagents: SubagentWorkItem[]
  updatedAt: number
}

// ---------------- v0.3.0 Multi-Session Orchestration Topology & Aggregated Review ----------------

export type OrchestrationDispatchKind =
  | 'mcp-create'
  | 'mcp-fork'
  | 'switch-engine'
  | 'manual-fork'
  | 'runbook'

export interface SessionOrchestrationMeta {
  dispatchedBySessionId?: string | null
  dispatchKind?: OrchestrationDispatchKind | null
  orchestrationRootId?: string | null
  runbookRunId?: string | null
  runbookStepId?: string | null
  dispatchedAt?: number | null
}

export interface OrchestrationDiffItem {
  sessionId: string
  sessionTitle: string
  projectId: string
  projectName: string
  worktreePath: string | null
  worktreeBranch: string | null
  relPath: string
  status: FileDiffSummary['status']
  externalConflict: boolean
  hunkCount: number
  addedLineCount: number
  removedLineCount: number
  updatedAt: number
}

export interface OrchestrationApprovalItem {
  sessionId: string
  sessionTitle: string
  projectId: string
  projectName: string
  requestId: string
  kind: PendingApproval['kind']
  summary: string
  createdAt: number
}

export interface OrchestrationTopologyNode {
  sessionId: string
  parentSessionId: string | null
  dispatchKind: OrchestrationDispatchKind | null
  depth: number
  childSessionIds: string[]
  projectId: string
  projectName: string
  title: string
  engine: EngineId
  model: string | null
  mode: UnifiedMode
  status: SessionStatus
  archived: boolean
  pinned: boolean
  createdAt: number
  lastActiveAt: number
  dispatchedAt: number | null
  runbookRunId: string | null
  runbookStepId: string | null
  worktreePath: string | null
  worktreeBranch: string | null
  worktreeMergeStatus: WorktreeMergeStatus | null
  hasActiveTurn: boolean
  stalledSince: number | null
  lastActivityLabel: string | null
  activeToolCount: number
  pendingApprovalsCount: number
  changedFilesCount: number
  conflictFilesCount: number
  addedLineCount: number
  removedLineCount: number
  settledTokens: number
  inFlightTokens: number
  totalTokens: number
  contextUsed: number | null
  contextWindow: number | null
  contextRatio: number | null
}

export interface OrchestrationTreeSummary {
  rootSessionId: string
  rootTitle: string
  rootProjectId: string
  rootProjectName: string
  rootEngine: EngineId
  runbookRunId: string | null
  totalNodes: number
  runningCount: number
  waitingApprovalCount: number
  errorCount: number
  idleCount: number
  totalChangedFiles: number
  totalConflictFiles: number
  totalPendingApprovals: number
  totalTokens: number
  hasActiveWork: boolean
  updatedAt: number
  truncated: boolean
  cycleDetected: boolean
}

export interface OrchestrationTreeSnapshot {
  summary: OrchestrationTreeSummary
  focusSessionId: string
  nodes: OrchestrationTopologyNode[]
  aggregatedDiffs: OrchestrationDiffItem[]
  aggregatedApprovals: OrchestrationApprovalItem[]
}

export interface ListOrchestrationTreesOptions {
  projectId?: string | null
  includeArchived?: boolean
  recentWindowMs?: number
  includeSingleRunbook?: boolean
  limit?: number
}

export interface AbortOrchestrationSubtreeResult {
  rootSessionId: string
  visitedSessionIds: string[]
  abortedSessionIds: string[]
  skippedSessionIds: string[]
  failed: Array<{ sessionId: string; error: string }>
}

// ---------------- v0.3.0 Local Structured Runbook Engine ----------------

export type RunbookWorktreeStrategy = 'create-isolated' | 'main-read-only' | 'existing-worktree'

export type RunbookCheckPresetId =
  | 'none'
  | 'typecheck'
  | 'lint'
  | 'test-run'
  | 'gateway-contract'

export interface RunbookStepDefinition {
  id: string
  title: string
  engine: EngineId
  model?: string | null
  mode: UnifiedMode
  promptTemplate: string
  postCheckPreset?: RunbookCheckPresetId
  stopOnCheckFailure?: boolean
}

export interface RunbookGuardrails {
  maxDurationMs: number
  maxTotalTokens: number | null
  forbidRemoteGitWrite: true
}

export interface RunbookTemplate {
  id: string
  name: string
  description: string
  builtin: boolean
  worktreeStrategy: RunbookWorktreeStrategy
  steps: RunbookStepDefinition[]
  guardrails: RunbookGuardrails
  createdAt: number
  updatedAt: number
}

export interface SaveRunbookInput {
  id?: string
  name: string
  description?: string
  worktreeStrategy: RunbookWorktreeStrategy
  steps: RunbookStepDefinition[]
  guardrails?: Partial<Omit<RunbookGuardrails, 'forbidRemoteGitWrite'>>
}

export type RunbookRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'budget-exceeded'
  | 'gate-failed'
  | 'interrupted'

export type RunbookStepRunStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped'

export interface RunbookCheckResult {
  preset: RunbookCheckPresetId
  ok: boolean
  exitCode: number | null
  durationMs: number
  outputTail: string
}

export interface RunbookStepRunRecord {
  stepId: string
  title: string
  engine: EngineId
  effectiveMode: UnifiedMode
  status: RunbookStepRunStatus
  sessionId: string | null
  handoffFileName: string | null
  startedAt: number | null
  completedAt: number | null
  tokensUsed: number
  summaryPreview: string | null
  checkResult: RunbookCheckResult | null
  error: string | null
}

export interface RunbookRunRecord {
  id: string
  templateId: string
  templateName: string
  projectId: string
  projectName: string
  worktreeStrategy: RunbookWorktreeStrategy
  worktreePath: string | null
  worktreeBranch: string | null
  userGoal: string | null
  orchestrationRootId: string | null
  status: RunbookRunStatus
  startedAt: number
  updatedAt: number
  completedAt: number | null
  totalTokensUsed: number
  maxDurationMs: number
  maxTotalTokens: number | null
  stopReason: string | null
  steps: RunbookStepRunRecord[]
}

export interface StartRunbookRunInput {
  templateId: string
  projectId: string
  userGoal?: string | null
  worktreeStrategy?: RunbookWorktreeStrategy
  worktreePath?: string | null
  worktreeBranch?: string | null
  maxDurationMs?: number
  maxTotalTokens?: number | null
}

// ---------------- Official Engine Auth & Idle Runtime Hot-Reload ----------------

export type EngineAuthState = 'authenticated' | 'unauthenticated' | 'unknown' | 'unavailable'

export type EngineAuthMethod = 'oauth' | 'device-code' | 'api-key' | 'cli-interactive' | 'unknown'

export interface EngineAuthQueryOptions {
  engines?: EngineId[]
  forceRefresh?: boolean
  /**
   * Local-host-only opt-in to attach any in-progress login attempt snapshot so the desktop UI
   * can resume showing an active OAuth URL / device code after closing & reopening Settings.
   * Stripped on remote transports by RemotePolicyGuard.
   */
  includePendingAttempt?: boolean
}

export type WorkBuddyAuthEnvironment = 'internal' | 'external' | 'ioa' | 'cloudhosted' | 'selfhosted'

export interface EngineAuthStatusItem {
  engine: EngineId
  available: boolean
  state: EngineAuthState
  authMethod?: EngineAuthMethod
  /** Non-secret display label such as email or "API Key". Never contains tokens or secrets. */
  accountLabel?: string | null
  planType?: string | null
  workspaceName?: string | null
  /** Optional non-secret site/edition hint (e.g. 'internal' / 'external' / 'selfhosted' for WorkBuddy). */
  authEnvironment?: string | null
  supportsOfficialLogin: boolean
  supportsDeviceCodeLogin?: boolean
  supportsNoBrowserLogin?: boolean
  supportsLogout: boolean
  message: string
  checkedAt: number
  /** Present only on local host queries with `includePendingAttempt: true` when a login is pending. */
  pendingAttempt?: EngineLoginAttemptSnapshot | null
}

export type EngineLoginFlowMethod = 'browser' | 'device-code' | 'no-browser' | 'api-key'

export interface EngineLoginStartInput {
  engine: EngineId
  method?: EngineLoginFlowMethod
  /** Passed strictly in-memory to official `codex app-server` `account/login/start`; never logged or persisted. */
  apiKey?: string
  /** Optional WorkBuddy target site environment ('internal' = CN, 'external' = International, 'ioa', 'cloudhosted', 'selfhosted'). */
  workbuddyEnvironment?: WorkBuddyAuthEnvironment
  /** Optional custom enterprise endpoint URL when `workbuddyEnvironment === 'selfhosted'`. */
  workbuddyEndpoint?: string
}

export type EngineLoginAttemptStatus = 'pending' | 'completed' | 'failed' | 'cancelled'

export interface EngineLoginAttemptSnapshot {
  attemptId: string
  engine: EngineId
  method: EngineLoginFlowMethod
  status: EngineLoginAttemptStatus
  authUrl?: string | null
  verificationUrl?: string | null
  userCode?: string | null
  awaitingCodeInput?: boolean
  message?: string | null
  error?: string | null
  startedAt: number
  updatedAt: number
}

export interface EngineLogoutResult {
  engine: EngineId
  ok: boolean
  message: string
}

export interface ReloadEngineRuntimeInput {
  engines?: EngineId[]
  refreshAuth?: boolean
  refreshQuotas?: boolean
  refreshModels?: boolean
}

export interface ReloadEngineRuntimeItem {
  engine: EngineId
  closedIdleSessionCount: number
  skippedActiveSessionIds: string[]
  quotaRefreshed: boolean
  modelsRefreshed: boolean
  authStatus?: EngineAuthStatusItem | null
}

export interface ReloadEngineRuntimeResult {
  reloadedAt: number
  items: ReloadEngineRuntimeItem[]
  summary: string
}
