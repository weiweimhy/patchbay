import fs from 'node:fs'
import type { PatchbayPaths } from '../paths'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'
import { asRecordOrNull } from '@shared/runtimeGuards'
import type { CliProbeItem, EnvironmentProbeResult, PatchbaySettings } from '@shared/types'
import { isEngineId, type UnifiedMode } from '@shared/events'
import {
  isHostVoiceTranscribeReady,
  MAX_REMOTE_VOICE_BASE64_CHARS
} from './HostVoiceTranscriptionService'
import type {
  RemoteAuditEntry,
  RemoteAuditEventType,
  RemoteDeviceKind,
  RemoteEffectivePolicy,
  RemoteGatewayConfig,
  RemotePermissionLevel
} from '@shared/gateway'

const readOnly = new Set([
  'probeEnvironment', 'listEngineModels', 'getComposerCatalog', 'getSettings', 'getWorkspace', 'getSessionMessages', 'searchSessionMessages', 'getSessionRuntime',
  'getSessionUsageSummary', 'listUsageRecords', 'replaySessionEvents', 'listDirectory', 'readProjectFile',
  'searchProjectFiles', 'resolveWorkspaceLink', 'listSessionDiffs', 'getFileDiff', 'getVcsKind',
  'getVcsBranch', 'getVcsStatus', 'getVcsLog', 'getVcsCommitDiff', 'getVcsBlame', 'listWorktrees', 'getCacheStats',
  'listSessionHandoffs', 'readSessionHandoff', 'getSessionLineage', 'getSessionSubagents',
  'getOrchestrationTree', 'listActiveOrchestrationTrees', 'listRunbooks', 'listRunbookRuns', 'getRunbookRun',
  'listGlobalPlugins', 'getPluginRuntimeStates', 'getUsageReport', 'getEngineQuotas', 'getEngineAuthStatus', 'listExternalIdePresets',
  'exportSessionMarkdown', 'exportUsageReport', 'readSessionAttachment', 'getAppUpdateStatus',
  'createFileTransferTicket'
])
const controlled = new Set([
  'createSession', 'updateSession', 'switchEmptySessionEngine', 'setMessageFeedback', 'forkSessionFromMessage', 'sendPrompt', 'steerSession', 'setSessionMode', 'respondApproval', 'respondUserInput', 'abortTurn', 'forceStopSession',
  'abortOrchestrationSubtree', 'cancelRunbookRun',
  'resetTurnWatchdog', 'resumeSession', 'triggerCompact', 'stageImageAttachment',
  'prepareEngineSwitchHandoff', 'switchSessionEngine', 'captureBaseline', 'acceptDiffHunk',
  'acceptAllDiff', 'createProjectGroup', 'updateProjectGroup', 'reorderProjectGroups',
  'createSessionGroup', 'updateSessionGroup', 'reorderSessionGroups', 'reorderProjects', 'reorderSessions',
  'batchSessions'
])
const discard = new Set([
  'revertDiffHunk', 'revertAllDiff', 'undoDiffAction', 'revertVcsDiffHunk', 'revertAllVcsDiff', 'undoVcsDiffAction',
  'vcsRevertFiles', 'vcsRestoreTrash', 'vcsCommit'
])
const terminals = new Set(['listTerminals', 'createTerminal', 'writeTerminal', 'resizeTerminal', 'closeTerminal'])
const ide = new Set(['testExternalIde', 'openInExternalIde'])
const hostWrites = new Set([
  'deleteProjectGroup', 'deleteProject', 'deleteSessionGroup', 'deleteSession', 'runTtlCleanup',
  'updateSettings', 'createProject', 'updateProject', 'relocateProject', 'createGlobalPlugin',
  'updateGlobalPlugin', 'deleteGlobalPlugin', 'reorderGlobalPlugins', 'setPluginRuntimeStatus',
  'addApprovalRule', 'removeApprovalRule', 'removeWorktree', 'pruneWorktrees'
])
const hostOnly = new Set([
  'pickDirectory', 'pickExecutable', 'pickPluginHtmlFile', 'pickCliHistoryFile', 'openExternalUrl',
  'readExternalFile', 'openLocalPath',
  'runDoctorDiagnostics', 'exportDiagnosticsZip', 'getSearchIndexStatus', 'rebuildSearchIndex',
  'checkAppUpdates', 'getAppUpdateDownloadState', 'downloadAppUpdate', 'cancelAppUpdateDownload', 'installDownloadedAppUpdate', 'checkCliUpdates',
  'startEngineLogin', 'getEngineLoginAttempt', 'submitEngineLoginCode', 'cancelEngineLogin', 'logoutEngine', 'reloadEngineRuntime',
  'getGatewayStatus', 'startGateway', 'stopGateway', 'createPairingCode', 'listPairedDevices',
  'revokePairedDevice', 'probeTunnels', 'configureTailscaleServe', 'removeTailscaleServe', 'listLanInterfaces', 'rotateLanTlsCert', 'listRemoteAuditLogs', 'diagnoseRemoteConnectivity', 'listSessionApprovalRules',
  'getBackupStatus', 'listBackups', 'createBackupNow', 'exportBackupArchive', 'restoreBackupArchive',
  'scanCliHistory', 'importCliHistory', 'scanLocalGlobalUsage', 'openDetachedWindow', 'focusPrimaryWindow',
  'dispatchDiffReviewAction', 'saveRunbook', 'deleteRunbook', 'startRunbookRun'
])
const quickEditMethods = new Set(['writeProjectFile'])
const worktreeCreateMethods = new Set(['createWorktree'])
const voiceTranscribeMethods = new Set(['transcribeAudio'])
const knownMethods = new Set([...readOnly, ...controlled, ...discard, ...terminals, ...ide, ...quickEditMethods, ...worktreeCreateMethods, ...voiceTranscribeMethods, ...hostWrites, ...hostOnly, 'sub.terminal', 'sub.sessions'])
const sessionPatch = new Set([
  'title',
  'groupId',
  'model',
  'thoughtLevel',
  'serviceTier',
  'reasoningSummary',
  'pinned',
  'unread',
  'tags',
  'sortOrder',
  'archivedAt',
  'snoozedUntil',
  'pinnedSkill'
])
const sessionGroupPatch = new Set(['name', 'sortOrder', 'collapsed', 'archivedAt'])
const reasoningSummaryLevels = new Set<unknown>(['auto', 'concise', 'detailed', 'none'])
const sessionCreate = new Set(['projectId', 'groupId', 'title', 'engine', 'model', 'mode', 'worktree'])
const sessionFork = new Set(['sourceSessionId', 'upToMessageId', 'title', 'targetEngine', 'mode', 'worktree'])
const standardModes = new Set<unknown>(['auto', 'approve-edits', 'read-only'])
const allModes = new Set<unknown>(['auto', 'approve-edits', 'read-only', 'turbo'])
const REMOTE_QUICK_EDIT_MAX_CONTENT_CHARS = 2 * 1024 * 1024

function isValidRemoteWorktreeCreateOptions(value: unknown): boolean {
  if (!record(value)) return false
  const allowedKeys = new Set(['branch', 'slug', 'baseRef', 'useExistingBranch'])
  if (Object.keys(value).some((k) => !allowedKeys.has(k))) return false
  for (const key of ['branch', 'slug', 'baseRef'] as const) {
    const v = value[key]
    if (v !== undefined) {
      if (typeof v !== 'string' || v.length > 256 || REMOTE_CONTROL_OR_NEWLINE_RE.test(v)) {
        return false
      }
    }
  }
  if (value.useExistingBranch !== undefined && typeof value.useExistingBranch !== 'boolean') {
    return false
  }
  return true
}

function isValidRemoteWorktreeBinding(value: unknown): boolean {
  if (value === null) return true
  if (!record(value)) return false
  if (value.mode === 'existing') {
    const allowedKeys = new Set(['mode', 'worktreePath'])
    if (Object.keys(value).some((k) => !allowedKeys.has(k))) return false
    return (
      typeof value.worktreePath === 'string' &&
      value.worktreePath.trim().length > 0 &&
      value.worktreePath.length <= 1024 &&
      !REMOTE_CONTROL_OR_NEWLINE_RE.test(value.worktreePath)
    )
  }
  if (value.mode === 'create') {
    const allowedKeys = new Set(['mode', 'branch', 'slug', 'baseRef', 'useExistingBranch'])
    if (Object.keys(value).some((k) => !allowedKeys.has(k))) return false
    for (const key of ['branch', 'slug', 'baseRef'] as const) {
      const v = value[key]
      if (v !== undefined) {
        if (typeof v !== 'string' || v.length > 256 || REMOTE_CONTROL_OR_NEWLINE_RE.test(v)) {
          return false
        }
      }
    }
    if (value.useExistingBranch !== undefined && typeof value.useExistingBranch !== 'boolean') {
      return false
    }
    return true
  }
  return false
}

function sanitizeRemoteWorktreeBinding(value: unknown): unknown {
  if (!record(value) || value.mode !== 'create') return value
  return {
    mode: 'create' as const,
    ...(value.branch !== undefined ? { branch: value.branch } : {}),
    ...(value.slug !== undefined ? { slug: value.slug } : {}),
    ...(value.baseRef !== undefined ? { baseRef: value.baseRef } : {}),
    ...(value.useExistingBranch !== undefined ? { useExistingBranch: value.useExistingBranch } : {}),
    enforceLimit: true
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface Verdict {
  level: RemotePermissionLevel
  allowed: boolean
  args: unknown[]
  code?: 'REMOTE_POLICY_DENIED'
}
const REMOTE_SEARCH_MAX_QUERY_LENGTH = 500
const REMOTE_SEARCH_MAX_LIMIT = 50
const REMOTE_LINK_MAX_HREF_LENGTH = 2048
const REMOTE_SEARCH_DEFAULT_RATE_LIMIT_MAX = 20
const REMOTE_SEARCH_DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000
const REMOTE_VCS_LOG_MAX_LIMIT = 500
const REMOTE_VCS_LOG_MAX_OFFSET = 100_000
const REMOTE_PROMPT_MAX_LENGTH = 512 * 1024
const REMOTE_PROMPT_MAX_ATTACHMENTS = 32
const REMOTE_REORDER_MAX_ITEMS = 1000
const REMOTE_COMPACT_REASON_MAX_LENGTH = 120
const REMOTE_CONTROL_OR_NEWLINE_RE = /[\x00-\x1f\x7f\u2028\u2029]/
const ALLOWED_REMOTE_BATCH_ACTIONS = new Set([
  'archive',
  'unarchive',
  'pin',
  'unpin',
  'add-tag',
  'remove-tag',
  'move-group'
])
const REMOTE_BATCH_MAX_SESSION_IDS = 200

export interface RemoteActiveTurnPolicyContext {
  active?: boolean
  turnMode?: UnifiedMode
  forceApproval?: boolean
  /** True when the target source session for `forkSessionFromMessage` is bound to a worktree. */
  sourceSessionHasWorktree?: boolean
}

export interface RemotePolicyGuardOptions {
  maxAuditFileBytes?: number
  searchRateLimitMax?: number
  searchRateLimitWindowMs?: number
  now?: () => number
  diagnostics?: DiagnosticLogger
}

const VALID_AUDIT_EVENTS = new Set<RemoteAuditEventType>([
  'pair.created',
  'pair.success',
  'pair.failed',
  'pair.rate_limited',
  'auth.ok',
  'auth.err',
  'device.revoked',
  'security.alert',
  'rpc',
  'sub'
])

function isRemoteAuditEventType(value: unknown): value is RemoteAuditEventType {
  return typeof value === 'string' && VALID_AUDIT_EVENTS.has(value as RemoteAuditEventType)
}

function isRemoteDeviceKind(value: unknown): value is RemoteDeviceKind {
  return value === 'mobile-pwa' || value === 'mobile-android' || value === 'remote-desktop'
}

function isRemotePermissionLevel(value: unknown): value is RemotePermissionLevel {
  return value === 'L0' || value === 'L1' || value === 'L2' || value === 'L3'
}

function parseRemoteAuditEntry(raw: unknown): RemoteAuditEntry | null {
  const item = asRecordOrNull(raw)
  if (!item || typeof item.ts !== 'number' || typeof item.allowed !== 'boolean') return null
  if (!isRemoteAuditEventType(item.event)) return null
  const entry: RemoteAuditEntry = {
    ts: item.ts,
    event: item.event,
    allowed: item.allowed
  }
  if (typeof item.deviceId === 'string' || item.deviceId === null) entry.deviceId = item.deviceId
  if (typeof item.deviceName === 'string' || item.deviceName === null) {
    entry.deviceName = item.deviceName
  }
  if (isRemoteDeviceKind(item.deviceKind) || item.deviceKind === null) {
    entry.deviceKind = item.deviceKind
  }
  if (typeof item.method === 'string') entry.method = item.method
  if (isRemotePermissionLevel(item.level)) entry.level = item.level
  if (typeof item.reason === 'string') entry.reason = item.reason
  if (typeof item.sessionId === 'string') entry.sessionId = item.sessionId
  if (item.decision === 'allow' || item.decision === 'deny') entry.decision = item.decision
  if (typeof item.remoteAddr === 'string' || item.remoteAddr === null) {
    entry.remoteAddr = item.remoteAddr
  }
  if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)) {
    entry.durationMs = item.durationMs
  }
  return entry
}

export class RemotePolicyGuard {
  private readonly searchRequestTimestamps: number[] = []
  constructor(private readonly paths: PatchbayPaths, private readonly options: RemotePolicyGuardOptions = {}) {}

  private allowSearchRate(): boolean {
    const now = this.options.now ? this.options.now() : Date.now()
    const windowMs = Math.max(100, this.options.searchRateLimitWindowMs ?? REMOTE_SEARCH_DEFAULT_RATE_LIMIT_WINDOW_MS)
    const maxReq = Math.max(1, this.options.searchRateLimitMax ?? REMOTE_SEARCH_DEFAULT_RATE_LIMIT_MAX)
    while (this.searchRequestTimestamps.length > 0 && now - this.searchRequestTimestamps[0]! >= windowMs) {
      this.searchRequestTimestamps.shift()
    }
    if (this.searchRequestTimestamps.length >= maxReq) {
      return false
    }
    this.searchRequestTimestamps.push(now)
    return true
  }

  isRemoteTurboEnabled(config: RemoteGatewayConfig): boolean {
    return config.forceApprovalForRemote !== true && config.allowRemoteTurbo === true
  }

  isRemoteVoiceTranscribeEnabled(config: RemoteGatewayConfig): boolean {
    return isHostVoiceTranscribeReady(config.voiceTranscribe)
  }

  canSubscribeTerminal(config: RemoteGatewayConfig, deviceKind: RemoteDeviceKind): boolean {
    if (deviceKind === 'remote-desktop') {
      return config.allowRemoteTerminal === true
    }
    return config.allowRemoteMobileTerminal === true
  }

  effectivePolicy(config: RemoteGatewayConfig, deviceKind: RemoteDeviceKind): RemoteEffectivePolicy {
    const { allowRemoteDiscard, forceApprovalForRemote, allowRemoteExternalIde } = config
    return {
      allowRemoteDiscard,
      forceApprovalForRemote,
      allowRemoteTurbo: this.isRemoteTurboEnabled(config),
      allowRemoteTerminal: this.canSubscribeTerminal(config, deviceKind),
      allowRemoteMobileTerminal: config.allowRemoteMobileTerminal === true,
      allowRemoteQuickEdit: config.allowRemoteQuickEdit === true,
      allowRemoteWorktree: config.allowRemoteWorktree === true,
      allowRemoteExternalIde,
      allowRemoteVoiceTranscribe: this.isRemoteVoiceTranscribeEnabled(config),
      deviceKind
    }
  }

  evaluateRpc(
    method: string,
    args: unknown[],
    config: RemoteGatewayConfig,
    kind: RemoteDeviceKind,
    inheritedMode?: UnifiedMode,
    activeTurnContext?: RemoteActiveTurnPolicyContext
  ): Verdict {
    const deny = (level: RemotePermissionLevel): Verdict => ({ allowed: false, level, args: [], code: 'REMOTE_POLICY_DENIED' })
    const allow = (level: RemotePermissionLevel, safeArgs = args): Verdict => ({ allowed: true, level, args: safeArgs })
    const input = args[0]
    if (method === 'exportSessionMarkdown' || method === 'exportUsageReport') {
      return args[2] != null && args[2] !== false ? deny('L3') : allow('L0', args.slice(0, 2))
    }
    if (readOnly.has(method)) {
      if (method === 'listWorktrees') {
        if (typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 128) return deny('L0')
        const rawOpts = args[1]
        if (rawOpts !== undefined) {
          if (
            !record(rawOpts) ||
            Object.keys(rawOpts).some((k) => k !== 'includeStatus') ||
            (rawOpts.includeStatus !== undefined && typeof rawOpts.includeStatus !== 'boolean')
          ) {
            return deny('L0')
          }
          return allow('L0', [
            args[0],
            ...(rawOpts.includeStatus !== undefined ? [{ includeStatus: rawOpts.includeStatus }] : [])
          ])
        }
        return allow('L0', [args[0]])
      }
      // VCS revisions are positional CLI operands, not options.
      if (method === 'getVcsCommitDiff' && (typeof args[1] !== 'string' || !/^[a-zA-Z0-9][\w./~^-]*$/.test(args[1]))) return deny('L0')
      if (method === 'getVcsLog') {
        if (typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 128) return deny('L0')
        const rawOpts = args[1]
        if (rawOpts !== undefined) {
          if (!record(rawOpts)) return deny('L0')
          if (
            rawOpts.limit !== undefined &&
            (typeof rawOpts.limit !== 'number' ||
              !Number.isFinite(rawOpts.limit) ||
              rawOpts.limit < 1 ||
              rawOpts.limit > REMOTE_VCS_LOG_MAX_LIMIT)
          ) {
            return deny('L0')
          }
          if (
            rawOpts.offset !== undefined &&
            (typeof rawOpts.offset !== 'number' ||
              !Number.isFinite(rawOpts.offset) ||
              rawOpts.offset < 0 ||
              rawOpts.offset > REMOTE_VCS_LOG_MAX_OFFSET)
          ) {
            return deny('L0')
          }
          if (
            rawOpts.filePath !== undefined &&
            (typeof rawOpts.filePath !== 'string' ||
              rawOpts.filePath.length > 1024 ||
              /[\x00-\x1f\x7f]/.test(rawOpts.filePath))
          ) {
            return deny('L0')
          }
          if (
            rawOpts.worktreePath !== undefined &&
            rawOpts.worktreePath !== null &&
            (typeof rawOpts.worktreePath !== 'string' ||
              rawOpts.worktreePath.length > 1024 ||
              /[\x00-\x1f\x7f]/.test(rawOpts.worktreePath))
          ) {
            return deny('L0')
          }
        }
      }
      // Guard getFileDiff options on remote clients (bounded maxFullBytes if supplied).
      if (method === 'getFileDiff') {
        const diffOpts = args[2]
        if (!record(diffOpts) || (diffOpts.source !== 'session' && diffOpts.source !== 'vcs')) {
          return deny('L0')
        }
        if (
          diffOpts.maxFullBytes !== undefined &&
          (typeof diffOpts.maxFullBytes !== 'number' || !Number.isFinite(diffOpts.maxFullBytes) || diffOpts.maxFullBytes <= 0)
        ) {
          return deny('L0')
        }
        if (
          diffOpts.worktreePath !== undefined &&
          diffOpts.worktreePath !== null &&
          (typeof diffOpts.worktreePath !== 'string' ||
            diffOpts.worktreePath.length > 1024 ||
            /[\x00-\x1f\x7f]/.test(diffOpts.worktreePath))
        ) {
          return deny('L0')
        }
      }
      // Guard workspace link resolution input lengths, control characters, extra args & rate limits.
      if (method === 'resolveWorkspaceLink') {
        if (typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 128) {
          return deny('L0')
        }
        if (
          typeof args[1] !== 'string' ||
          !args[1].trim() ||
          args[1].length > REMOTE_LINK_MAX_HREF_LENGTH ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(args[1])
        ) {
          return deny('L0')
        }
        const worktreeArg = args[2]
        if (
          worktreeArg !== undefined &&
          worktreeArg !== null &&
          (typeof worktreeArg !== 'string' ||
            worktreeArg.length > 1024 ||
            REMOTE_CONTROL_OR_NEWLINE_RE.test(worktreeArg))
        ) {
          return deny('L0')
        }
        if (!this.allowSearchRate()) {
          return deny('L0')
        }
        return allow(
          'L0',
          worktreeArg !== undefined ? [args[0], args[1], worktreeArg] : [args[0], args[1]]
        )
      }
      // Guard cross-session search query length, schema & rate limits on remote clients.
      if (method === 'searchSessionMessages') {
        if (!record(input) || typeof input.query !== 'string') return deny('L0')
        const trimmed = input.query.trim()
        if (trimmed.length > REMOTE_SEARCH_MAX_QUERY_LENGTH) return deny('L0')
        if (
          input.projectId != null &&
          (typeof input.projectId !== 'string' || input.projectId.length > 128)
        ) {
          return deny('L0')
        }
        if (input.engine != null && input.engine !== 'agy' && input.engine !== 'codex' && input.engine !== 'workbuddy') {
          return deny('L0')
        }
        if (
          input.limit != null &&
          (typeof input.limit !== 'number' || !Number.isFinite(input.limit) || input.limit <= 0)
        ) {
          return deny('L0')
        }
        if (input.includeSideChats != null && typeof input.includeSideChats !== 'boolean') {
          return deny('L0')
        }
        if (input.includeArchived != null && typeof input.includeArchived !== 'boolean') {
          return deny('L0')
        }
        if (!this.allowSearchRate()) {
          return deny('L0')
        }
        const safeLimit =
          typeof input.limit === 'number'
            ? Math.max(1, Math.min(REMOTE_SEARCH_MAX_LIMIT, Math.floor(input.limit)))
            : REMOTE_SEARCH_MAX_LIMIT
        return allow('L0', [
          {
            query: trimmed,
            ...(input.projectId != null ? { projectId: input.projectId } : {}),
            ...(input.engine != null ? { engine: input.engine } : {}),
            limit: safeLimit,
            ...(input.includeSideChats != null ? { includeSideChats: input.includeSideChats } : {}),
            ...(input.includeArchived != null ? { includeArchived: input.includeArchived } : {})
          }
        ])
      }
      // Enforce host TTL cache for remote quota / auth status queries to prevent forced CLI probe spam.
      if (method === 'getEngineQuotas') return allow('L0', [])
      if (method === 'getEngineAuthStatus') return allow('L0', [])
      if (method === 'getOrchestrationTree') {
        if (
          typeof args[0] !== 'string' ||
          !args[0].trim() ||
          args[0].length > 128 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(args[0])
        ) {
          return deny('L0')
        }
        return allow('L0', [args[0].trim()])
      }
      if (method === 'listActiveOrchestrationTrees') {
        if (input === undefined || input === null) return allow('L0', [])
        if (!record(input)) return deny('L0')
        const allowedKeys = new Set([
          'projectId',
          'includeArchived',
          'recentWindowMs',
          'includeSingleRunbook',
          'limit'
        ])
        if (Object.keys(input).some((k) => !allowedKeys.has(k))) return deny('L0')
        if (
          input.projectId !== undefined &&
          input.projectId !== null &&
          (typeof input.projectId !== 'string' ||
            input.projectId.length > 128 ||
            REMOTE_CONTROL_OR_NEWLINE_RE.test(input.projectId))
        ) {
          return deny('L0')
        }
        if (input.includeArchived !== undefined && typeof input.includeArchived !== 'boolean') {
          return deny('L0')
        }
        if (
          input.includeSingleRunbook !== undefined &&
          typeof input.includeSingleRunbook !== 'boolean'
        ) {
          return deny('L0')
        }
        if (
          input.recentWindowMs !== undefined &&
          (typeof input.recentWindowMs !== 'number' ||
            !Number.isFinite(input.recentWindowMs) ||
            input.recentWindowMs < 0)
        ) {
          return deny('L0')
        }
        if (
          input.limit !== undefined &&
          (typeof input.limit !== 'number' ||
            !Number.isFinite(input.limit) ||
            input.limit < 1 ||
            input.limit > 50)
        ) {
          return deny('L0')
        }
        return allow('L0', [input])
      }
      if (method === 'listRunbooks') {
        return allow('L0', [])
      }
      if (method === 'listRunbookRuns') {
        const pid = args[0]
        if (
          pid !== undefined &&
          pid !== null &&
          (typeof pid !== 'string' || pid.length > 128 || REMOTE_CONTROL_OR_NEWLINE_RE.test(pid))
        ) {
          return deny('L0')
        }
        return allow('L0', pid != null ? [pid] : [])
      }
      if (method === 'getRunbookRun') {
        if (
          typeof args[0] !== 'string' ||
          !args[0].trim() ||
          args[0].length > 128 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(args[0])
        ) {
          return deny('L0')
        }
        return allow('L0', [args[0].trim()])
      }
      if (method === 'createFileTransferTicket') {
        if (!record(input)) return deny('L0')
        const allowedKeys = new Set(['projectId', 'relPath', 'worktreePath', 'purpose'])
        if (Object.keys(input).some((k) => !allowedKeys.has(k))) return deny('L0')
        if (
          typeof input.projectId !== 'string' ||
          !input.projectId.trim() ||
          input.projectId.length > 128 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(input.projectId)
        ) {
          return deny('L0')
        }
        if (
          typeof input.relPath !== 'string' ||
          !input.relPath.trim() ||
          input.relPath.length > 1024 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(input.relPath)
        ) {
          return deny('L0')
        }
        if (
          input.worktreePath !== undefined &&
          input.worktreePath !== null &&
          (typeof input.worktreePath !== 'string' ||
            input.worktreePath.length > 1024 ||
            REMOTE_CONTROL_OR_NEWLINE_RE.test(input.worktreePath))
        ) {
          return deny('L0')
        }
        if (input.purpose !== 'download' && input.purpose !== 'stream') {
          return deny('L0')
        }
        return allow('L0', [
          {
            projectId: input.projectId,
            relPath: input.relPath,
            worktreePath: typeof input.worktreePath === 'string' ? input.worktreePath : null,
            purpose: input.purpose
          }
        ])
      }
      return allow('L0')
    }
    if (discard.has(method)) return config.allowRemoteDiscard ? allow('L2') : deny('L2')
    if (terminals.has(method)) return this.canSubscribeTerminal(config, kind) ? allow('L2') : deny('L2')
    // Only the host's configured executable/arguments may be tested.
    if (ide.has(method)) return config.allowRemoteExternalIde ? allow('L2', method === 'testExternalIde' ? [] : args) : deny('L2')
    if (quickEditMethods.has(method)) {
      if (config.allowRemoteQuickEdit !== true) return deny('L3')
      if (!record(input)) return deny('L2')
      const allowedKeys = new Set(['projectId', 'worktreePath', 'relPath', 'expectedSha256', 'content'])
      if (Object.keys(input).some((k) => !allowedKeys.has(k))) return deny('L2')
      if (
        typeof input.projectId !== 'string' ||
        !input.projectId.trim() ||
        input.projectId.length > 128 ||
        REMOTE_CONTROL_OR_NEWLINE_RE.test(input.projectId)
      ) {
        return deny('L2')
      }
      if (
        input.worktreePath !== null &&
        input.worktreePath !== undefined &&
        (typeof input.worktreePath !== 'string' ||
          input.worktreePath.length > 1024 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(input.worktreePath))
      ) {
        return deny('L2')
      }
      if (
        typeof input.relPath !== 'string' ||
        !input.relPath.trim() ||
        input.relPath.length > 1024 ||
        REMOTE_CONTROL_OR_NEWLINE_RE.test(input.relPath)
      ) {
        return deny('L2')
      }
      if (
        typeof input.expectedSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(input.expectedSha256)
      ) {
        return deny('L2')
      }
      if (
        typeof input.content !== 'string' ||
        input.content.length > REMOTE_QUICK_EDIT_MAX_CONTENT_CHARS
      ) {
        return deny('L2')
      }
      return allow('L2', [
        {
          projectId: input.projectId,
          worktreePath: typeof input.worktreePath === 'string' ? input.worktreePath : null,
          relPath: input.relPath,
          expectedSha256: input.expectedSha256,
          content: input.content
        }
      ])
    }
    if (worktreeCreateMethods.has(method)) {
      if (config.allowRemoteWorktree !== true) return deny('L2')
      if (
        typeof args[0] !== 'string' ||
        !args[0].trim() ||
        args[0].length > 128 ||
        REMOTE_CONTROL_OR_NEWLINE_RE.test(args[0])
      ) {
        return deny('L2')
      }
      const rawCreateOpts = args[1]
      if (rawCreateOpts !== undefined && !isValidRemoteWorktreeCreateOptions(rawCreateOpts)) {
        return deny('L2')
      }
      const sanitizedCreateOpts: Record<string, unknown> = { enforceLimit: true }
      if (record(rawCreateOpts)) {
        if (rawCreateOpts.branch !== undefined) sanitizedCreateOpts.branch = rawCreateOpts.branch
        if (rawCreateOpts.slug !== undefined) sanitizedCreateOpts.slug = rawCreateOpts.slug
        if (rawCreateOpts.baseRef !== undefined) sanitizedCreateOpts.baseRef = rawCreateOpts.baseRef
        if (rawCreateOpts.useExistingBranch !== undefined) {
          sanitizedCreateOpts.useExistingBranch = rawCreateOpts.useExistingBranch
        }
      }
      return allow('L2', [args[0], sanitizedCreateOpts])
    }
    if (voiceTranscribeMethods.has(method)) {
      if (!this.isRemoteVoiceTranscribeEnabled(config)) return deny('L1')
      if (!record(input)) return deny('L1')
      const allowedKeys = new Set(['audioBase64', 'mimeType', 'language'])
      if (Object.keys(input).some((k) => !allowedKeys.has(k))) return deny('L1')
      if (input.mimeType !== 'audio/wav') return deny('L1')
      if (
        typeof input.audioBase64 !== 'string' ||
        !input.audioBase64.trim() ||
        input.audioBase64.length > MAX_REMOTE_VOICE_BASE64_CHARS
      ) {
        return deny('L1')
      }
      if (
        input.language !== undefined &&
        input.language !== null &&
        (typeof input.language !== 'string' ||
          input.language.length > 32 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(input.language))
      ) {
        return deny('L1')
      }
      const normalizedLanguage =
        typeof input.language === 'string' ? input.language.trim() : ''
      return allow('L1', [
        {
          audioBase64: input.audioBase64.trim(),
          mimeType: 'audio/wav',
          ...(normalizedLanguage ? { language: normalizedLanguage } : {})
        }
      ])
    }
    if (hostWrites.has(method)) return deny('L2')
    if (!controlled.has(method)) return deny('L3')

    const turboAllowed = this.isRemoteTurboEnabled(config)
    const allowedModes = turboAllowed ? allModes : standardModes

    switch (method) {
      case 'abortOrchestrationSubtree':
      case 'cancelRunbookRun': {
        if (
          typeof args[0] !== 'string' ||
          !args[0].trim() ||
          args[0].length > 128 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(args[0])
        ) {
          return deny('L1')
        }
        return allow('L1', [args[0].trim()])
      }
      case 'createSession':
      case 'sendPrompt':
      case 'switchSessionEngine':
      case 'forkSessionFromMessage': {
        if (!record(input) || (input.mode != null && !allowedModes.has(input.mode))) return deny('L1')
        if (method === 'createSession') {
          if (
            Object.keys(input).some((key) => !sessionCreate.has(key)) ||
            (input.engine != null &&
              input.engine !== 'codex' &&
              input.engine !== 'agy' &&
              input.engine !== 'workbuddy')
          ) {
            return deny('L1')
          }
          if (input.worktree !== undefined) {
            if (config.allowRemoteWorktree !== true || !isValidRemoteWorktreeBinding(input.worktree)) {
              return deny('L1')
            }
          }
        }
        if (
          method === 'sendPrompt' &&
          input.rewindFromMessageId != null &&
          (typeof input.rewindFromMessageId !== 'string' || !input.rewindFromMessageId.trim())
        ) {
          return deny('L1')
        }
        if (
          method === 'sendPrompt' &&
          input.retryMessageId != null &&
          (typeof input.retryMessageId !== 'string' || !input.retryMessageId.trim())
        ) {
          return deny('L1')
        }
        if (
          method === 'sendPrompt' &&
          input.reasoningSummary != null &&
          !reasoningSummaryLevels.has(input.reasoningSummary)
        ) {
          return deny('L1')
        }
        if (
          method === 'sendPrompt' &&
          (typeof input.text !== 'string' ||
            input.text.length > REMOTE_PROMPT_MAX_LENGTH ||
            (input.attachments !== undefined &&
              (!Array.isArray(input.attachments) || input.attachments.length > REMOTE_PROMPT_MAX_ATTACHMENTS)))
        ) {
          return deny('L1')
        }
        if (
          method === 'sendPrompt' &&
          input.serviceTier != null &&
          typeof input.serviceTier !== 'string'
        ) {
          return deny('L1')
        }
        if (
          method === 'sendPrompt' &&
          input.referencedSessionIds !== undefined &&
          (!Array.isArray(input.referencedSessionIds) ||
            input.referencedSessionIds.length > 6 ||
            input.referencedSessionIds.some(
              (id) => typeof id !== 'string' || !id.trim() || id.length > 128
            ))
        ) {
          return deny('L1')
        }
        if (
          method === 'switchSessionEngine' &&
          input.targetEngine != null &&
          !isEngineId(input.targetEngine)
        ) {
          return deny('L1')
        }
        if (
          method === 'forkSessionFromMessage' &&
          (Object.keys(input).some((key) => !sessionFork.has(key)) ||
            typeof input.sourceSessionId !== 'string' ||
            typeof input.upToMessageId !== 'string' ||
            (input.title != null && typeof input.title !== 'string') ||
            (input.worktree !== undefined &&
              (config.allowRemoteWorktree !== true || !isValidRemoteWorktreeBinding(input.worktree))) ||
            (input.worktree === undefined &&
              activeTurnContext?.sourceSessionHasWorktree === true &&
              config.allowRemoteWorktree !== true) ||
            (input.targetEngine != null &&
              input.targetEngine !== 'codex' &&
              input.targetEngine !== 'agy' &&
              input.targetEngine !== 'workbuddy'))
        ) {
          return deny('L1')
        }
        const nextInput =
          (method === 'createSession' || method === 'forkSessionFromMessage') &&
          input.worktree !== undefined
            ? { ...input, worktree: sanitizeRemoteWorktreeBinding(input.worktree) }
            : input
        // Omitting mode must not inherit an automatic or unsandboxed turbo host/session default unless authorized.
        if (config.forceApprovalForRemote) {
          const mode = method === 'sendPrompt' && inheritedMode === 'read-only' ? inheritedMode : nextInput.mode ?? inheritedMode
          return allow('L1', [{ ...nextInput, mode: mode === 'read-only' ? 'read-only' : 'approve-edits' }])
        }
        if (nextInput.mode == null && inheritedMode === 'turbo' && !turboAllowed) {
          return allow('L1', [{ ...nextInput, mode: 'auto' }])
        }
        if (nextInput !== input) {
          return allow('L1', [nextInput])
        }
        break
      }
      case 'steerSession': {
        if (
          !record(input) ||
          typeof input.sessionId !== 'string' ||
          !input.sessionId.trim() ||
          typeof input.text !== 'string'
        ) {
          return deny('L1')
        }
        const turnMode = activeTurnContext?.turnMode
        // Remote clients may only steer into a turbo turn/session when host explicitly authorized remote turbo.
        if ((turnMode === 'turbo' || inheritedMode === 'turbo') && !turboAllowed) {
          return deny('L1')
        }
        // When forceApprovalForRemote is active, refuse steering into any non-read-only turn
        // that was not locked with forceApproval (e.g. host auto/approve-edits with whitelists).
        // Check BOTH turnMode and inheritedMode so hot-switching a read-only turn upward (or
        // downgrading a high-privilege session mode mid-turn) can never bypass this guard.
        if (config.forceApprovalForRemote) {
          if (activeTurnContext?.active) {
            const isStrictlyReadOnly =
              turnMode === 'read-only' &&
              (inheritedMode == null || inheritedMode === 'read-only')
            if (!isStrictlyReadOnly && activeTurnContext.forceApproval !== true) {
              return deny('L1')
            }
          } else if (
            (turnMode === 'auto' || inheritedMode === 'auto') &&
            activeTurnContext?.forceApproval !== true
          ) {
            return deny('L1')
          }
        }
        break
      }
      case 'setMessageFeedback': {
        if (
          typeof args[0] !== 'string' ||
          typeof args[1] !== 'string' ||
          (args[2] !== null && args[2] !== 'up' && args[2] !== 'down')
        ) {
          return deny('L1')
        }
        break
      }
      case 'setSessionMode':
        if (
          !allowedModes.has(args[1]) ||
          (config.forceApprovalForRemote && (args[1] === 'auto' || args[1] === 'turbo'))
        ) {
          return deny('L1')
        }
        break
      case 'updateSessionGroup': {
        if (typeof args[0] !== 'string' || !args[0].trim()) return deny('L1')
        const patch = args[1]
        if (!record(patch) || Object.keys(patch).some((key) => !sessionGroupPatch.has(key))) {
          return deny('L1')
        }
        if (patch.name !== undefined && typeof patch.name !== 'string') return deny('L1')
        if (
          patch.sortOrder !== undefined &&
          (typeof patch.sortOrder !== 'number' || !Number.isFinite(patch.sortOrder))
        ) {
          return deny('L1')
        }
        if (patch.collapsed !== undefined && typeof patch.collapsed !== 'boolean') {
          return deny('L1')
        }
        if (
          patch.archivedAt !== undefined &&
          patch.archivedAt !== null &&
          (typeof patch.archivedAt !== 'number' ||
            !Number.isFinite(patch.archivedAt) ||
            patch.archivedAt <= 0)
        ) {
          return deny('L1')
        }
        break
      }
      case 'updateSession': {
        if (typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 128) return deny('L1')
        const patch = args[1]
        if (!record(patch) || Object.keys(patch).some(key => !sessionPatch.has(key))) return deny('L1')
        if (patch.title !== undefined && (typeof patch.title !== 'string' || patch.title.length > 300)) {
          return deny('L1')
        }
        if (
          patch.groupId !== undefined &&
          patch.groupId !== null &&
          (typeof patch.groupId !== 'string' || patch.groupId.length > 128)
        ) {
          return deny('L1')
        }
        if (
          patch.model !== undefined &&
          patch.model !== null &&
          (typeof patch.model !== 'string' || patch.model.length > 128)
        ) {
          return deny('L1')
        }
        if (
          patch.thoughtLevel !== undefined &&
          patch.thoughtLevel !== null &&
          (typeof patch.thoughtLevel !== 'string' || patch.thoughtLevel.length > 64)
        ) {
          return deny('L1')
        }
        if (patch.pinned !== undefined && typeof patch.pinned !== 'boolean') return deny('L1')
        if (patch.unread !== undefined && typeof patch.unread !== 'boolean') return deny('L1')
        if (
          patch.tags !== undefined &&
          (!Array.isArray(patch.tags) ||
            patch.tags.length > 50 ||
            !patch.tags.every((tag) => typeof tag === 'string' && tag.length <= 64))
        ) {
          return deny('L1')
        }
        if (
          patch.sortOrder !== undefined &&
          (typeof patch.sortOrder !== 'number' || !Number.isFinite(patch.sortOrder))
        ) {
          return deny('L1')
        }
        if (
          patch.archivedAt !== undefined &&
          patch.archivedAt !== null &&
          (typeof patch.archivedAt !== 'number' ||
            !Number.isFinite(patch.archivedAt) ||
            patch.archivedAt <= 0)
        ) {
          return deny('L1')
        }
        if (patch.reasoningSummary != null && !reasoningSummaryLevels.has(patch.reasoningSummary)) {
          return deny('L1')
        }
        if (patch.serviceTier != null && typeof patch.serviceTier !== 'string') {
          return deny('L1')
        }
        if (
          patch.snoozedUntil !== undefined &&
          patch.snoozedUntil !== null &&
          (typeof patch.snoozedUntil !== 'number' ||
            !Number.isFinite(patch.snoozedUntil) ||
            patch.snoozedUntil <= 0)
        ) {
          return deny('L1')
        }
        if (patch.pinnedSkill !== undefined && patch.pinnedSkill !== null) {
          if (!record(patch.pinnedSkill)) return deny('L1')
          const rawName = patch.pinnedSkill.name
          if (typeof rawName !== 'string') return deny('L1')
          const bareName = rawName.trim().replace(/^[/|$]+/, '')
          if (!bareName || bareName.length > 128 || /[\s\r\n]/.test(bareName)) {
            return deny('L1')
          }
          if (
            patch.pinnedSkill.label !== undefined &&
            (typeof patch.pinnedSkill.label !== 'string' || patch.pinnedSkill.label.length > 128)
          ) {
            return deny('L1')
          }
          if (
            patch.pinnedSkill.description !== undefined &&
            (typeof patch.pinnedSkill.description !== 'string' ||
              patch.pinnedSkill.description.length > 500)
          ) {
            return deny('L1')
          }
          if (
            patch.pinnedSkill.source !== undefined &&
            patch.pinnedSkill.source !== 'project' &&
            patch.pinnedSkill.source !== 'user' &&
            patch.pinnedSkill.source !== 'builtin'
          ) {
            return deny('L1')
          }
          if (
            patch.pinnedSkill.pinnedAt !== undefined &&
            (typeof patch.pinnedSkill.pinnedAt !== 'number' ||
              !Number.isFinite(patch.pinnedSkill.pinnedAt) ||
              patch.pinnedSkill.pinnedAt <= 0)
          ) {
            return deny('L1')
          }
        }
        break
      }
      case 'switchEmptySessionEngine':
        if (
          typeof args[0] !== 'string' ||
          (args[1] !== 'codex' && args[1] !== 'agy' && args[1] !== 'workbuddy')
        )
          return deny('L1')
        break
      case 'respondApproval':
        if (!record(input) || typeof input.sessionId !== 'string' || typeof input.requestId !== 'string' ||
            (input.decision !== 'allow' && input.decision !== 'deny')) return deny('L1')
        break
      case 'respondUserInput': {
        if (!record(input) || typeof input.sessionId !== 'string' || typeof input.requestId !== 'string' ||
            !record(input.answers)) return deny('L1')
        for (const vals of Object.values(input.answers)) {
          if (!Array.isArray(vals) || !vals.every((v) => typeof v === 'string')) {
            return deny('L1')
          }
        }
        break
      }
      case 'stageImageAttachment': {
        if (!record(input) || typeof input.base64Data !== 'string') return deny('L1')
        if (
          typeof input.sessionId !== 'string' ||
          !input.sessionId.trim() ||
          input.sessionId !== input.sessionId.trim() ||
          input.sessionId.length > 128 ||
          /[\x00-\x1f\x7f\\/:*?"<>|]/.test(input.sessionId) ||
          input.sessionId.includes('..') ||
          input.sessionId.startsWith('.') ||
          input.sessionId.endsWith('.') ||
          input.sessionId.toLowerCase() === '_vcs_trash'
        ) {
          return deny('L1')
        }
        if (
          typeof input.fileName !== 'string' ||
          !input.fileName.trim() ||
          input.fileName.length > 255 ||
          /[\x00-\x1f\x7f]/.test(input.fileName)
        ) {
          return deny('L1')
        }
        if (
          typeof input.mimeType !== 'string' ||
          !input.mimeType.trim() ||
          input.mimeType.length > 128 ||
          /[\x00-\x1f\x7f]/.test(input.mimeType)
        ) {
          return deny('L1')
        }
        const data = input.base64Data.replace(/^data:[^;]+;base64,/, '')
        if (Buffer.from(data, 'base64').length > 10 * 1024 * 1024) return deny('L1')
        break
      }
      case 'forceStopSession':
        if (typeof args[0] !== 'string' || !args[0].trim()) return deny('L1')
        break
      case 'resumeSession': {
        if (args.length > 1) return deny('L1')
        if (
          typeof args[0] !== 'string' ||
          !args[0].trim() ||
          args[0] !== args[0].trim() ||
          args[0].length > 128 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(args[0])
        ) {
          return deny('L1')
        }
        if (inheritedMode === 'turbo' && !turboAllowed) {
          return deny('L1')
        }
        return allow('L1', [args[0]])
      }
      case 'triggerCompact': {
        if (args.length > 2) return deny('L1')
        if (
          typeof args[0] !== 'string' ||
          !args[0].trim() ||
          args[0] !== args[0].trim() ||
          args[0].length > 128 ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(args[0])
        ) {
          return deny('L1')
        }
        if (inheritedMode === 'turbo' && !turboAllowed) {
          return deny('L1')
        }
        const rawReason = args[1]
        if (rawReason === undefined) {
          return allow('L1', [args[0]])
        }
        if (
          typeof rawReason !== 'string' ||
          rawReason.length > REMOTE_COMPACT_REASON_MAX_LENGTH ||
          REMOTE_CONTROL_OR_NEWLINE_RE.test(rawReason)
        ) {
          return deny('L1')
        }
        const trimmedReason = rawReason.trim()
        return allow('L1', trimmedReason ? [args[0], trimmedReason] : [args[0]])
      }
      case 'createProjectGroup': {
        if (
          !record(input) ||
          typeof input.name !== 'string' ||
          !input.name.trim() ||
          input.name.length > 200 ||
          (input.color !== undefined && (typeof input.color !== 'string' || input.color.length > 64))
        ) {
          return deny('L1')
        }
        break
      }
      case 'updateProjectGroup': {
        if (typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 128) return deny('L1')
        const patch = args[1]
        if (!record(patch)) return deny('L1')
        if (patch.name !== undefined && (typeof patch.name !== 'string' || patch.name.length > 200)) {
          return deny('L1')
        }
        if (
          patch.sortOrder !== undefined &&
          (typeof patch.sortOrder !== 'number' || !Number.isFinite(patch.sortOrder))
        ) {
          return deny('L1')
        }
        if (patch.collapsed !== undefined && typeof patch.collapsed !== 'boolean') return deny('L1')
        break
      }
      case 'createSessionGroup': {
        if (
          !record(input) ||
          typeof input.projectId !== 'string' ||
          !input.projectId.trim() ||
          input.projectId.length > 128 ||
          typeof input.name !== 'string' ||
          !input.name.trim() ||
          input.name.length > 200
        ) {
          return deny('L1')
        }
        break
      }
      case 'reorderProjectGroups': {
        if (
          !Array.isArray(args[0]) ||
          args[0].length > REMOTE_REORDER_MAX_ITEMS ||
          !args[0].every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 128)
        ) {
          return deny('L1')
        }
        break
      }
      case 'reorderSessionGroups': {
        if (
          typeof args[0] !== 'string' ||
          !args[0].trim() ||
          args[0].length > 128 ||
          !Array.isArray(args[1]) ||
          args[1].length > REMOTE_REORDER_MAX_ITEMS ||
          !args[1].every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 128)
        ) {
          return deny('L1')
        }
        break
      }
      case 'reorderProjects':
      case 'reorderSessions': {
        if (
          !Array.isArray(args[0]) ||
          args[0].length > REMOTE_REORDER_MAX_ITEMS ||
          !args[0].every(
            (item) =>
              record(item) &&
              typeof item.id === 'string' &&
              item.id.trim().length > 0 &&
              item.id.length <= 128 &&
              (item.groupId === null ||
                (typeof item.groupId === 'string' && item.groupId.length <= 128)) &&
              typeof item.sortOrder === 'number' &&
              Number.isFinite(item.sortOrder)
          )
        ) {
          return deny('L1')
        }
        break
      }
      case 'batchSessions': {
        const rawBatch = args[0]
        if (args.length !== 1 || !record(rawBatch)) return deny('L2')
        if (typeof rawBatch.action !== 'string' || !ALLOWED_REMOTE_BATCH_ACTIONS.has(rawBatch.action)) {
          return deny('L2')
        }
        if (
          !Array.isArray(rawBatch.sessionIds) ||
          rawBatch.sessionIds.length === 0 ||
          rawBatch.sessionIds.length > REMOTE_BATCH_MAX_SESSION_IDS ||
          rawBatch.sessionIds.some((id) => typeof id !== 'string' || !id.trim())
        ) {
          return deny('L2')
        }
        if (rawBatch.tag !== undefined && typeof rawBatch.tag !== 'string') return deny('L2')
        if (rawBatch.groupId !== undefined && rawBatch.groupId !== null && typeof rawBatch.groupId !== 'string') {
          return deny('L2')
        }
        break
      }
    }
    return allow('L1')
  }

  redactSettings(settings: PatchbaySettings): PatchbaySettings {
    const copy = structuredClone(settings)
    copy.svnPath = copy.svnPath ? '[configured]' : null
    if ('workbuddyPath' in copy) {
      copy.workbuddyPath = copy.workbuddyPath ? '[configured]' : null
    }
    copy.externalIde.executablePath = copy.externalIde.executablePath ? '[configured]' : null
    if ('worktreeRootDir' in copy && copy.worktreeRootDir) {
      copy.worktreeRootDir = '[configured]'
    }
    if ('recentProjects' in copy) {
      copy.recentProjects = []
    }
    if (copy.remoteGateway?.voiceTranscribe) {
      copy.remoteGateway = {
        ...copy.remoteGateway,
        voiceTranscribe: {
          ...copy.remoteGateway.voiceTranscribe,
          apiKey: copy.remoteGateway.voiceTranscribe.apiKey ? '[configured]' : ''
        }
      }
    }
    return copy
  }

  redactProbeResult(
    probe: EnvironmentProbeResult,
    settings?: Pick<PatchbaySettings, 'svnPath' | 'workbuddyPath'> | null
  ): EnvironmentProbeResult {
    const copy = structuredClone(probe)
    const configuredPaths = [settings?.workbuddyPath, settings?.svnPath]
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .map((p) => p.trim())

    const hasPathLikeChars = (value: string): boolean => /[\\/]/.test(value) || /^[a-zA-Z]:/.test(value)
    const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const stripConfiguredPaths = (text: string, extraPaths: string[]): string => {
      let out = text
      for (const raw of [...extraPaths, ...configuredPaths]) {
        if (!raw) continue
        const candidates = [raw, raw.replace(/\\/g, '/'), raw.replace(/\//g, '\\')]
        for (const candidate of candidates) {
          if (!candidate) continue
          const flags = process.platform === 'win32' || /^[a-zA-Z]:/.test(candidate) ? 'gi' : 'g'
          const re = new RegExp(escapeRegExp(candidate), flags)
          out = out.replace(re, '[configured]')
        }
      }
      return out
    }

    const redactItem = (item: CliProbeItem | undefined): void => {
      if (!item) return
      const extraPaths: string[] = []
      if (typeof item.executablePath === 'string' && item.executablePath.trim()) {
        const trimmed = item.executablePath.trim()
        if (hasPathLikeChars(trimmed)) {
          extraPaths.push(trimmed)
          item.executablePath = '[configured]'
        }
      }
      if (typeof item.message === 'string' && item.message) {
        item.message = stripConfiguredPaths(item.message, extraPaths)
      }
    }

    redactItem(copy.agy)
    redactItem(copy.codex)
    redactItem(copy.workbuddy)
    redactItem(copy.git)
    redactItem(copy.svn)
    return copy
  }

  private auditFile(index: number): string {
    return index === 0 ? this.paths.remoteAuditLogPath : this.paths.remoteAuditLogPath.replace(/\.jsonl$/, '.' + index + '.jsonl')
  }

  writeAudit(entry: Omit<RemoteAuditEntry, 'ts'>): void {
    // Never serialize an RPC argument, client-supplied device label or exception message.
    const safe: RemoteAuditEntry = { ts: Date.now(), event: entry.event, allowed: entry.allowed }
    if (entry.deviceId) safe.deviceId = entry.deviceId
    if (entry.deviceKind) safe.deviceKind = entry.deviceKind
    if (entry.remoteAddr) safe.remoteAddr = entry.remoteAddr
    if (entry.method) safe.method = knownMethods.has(entry.method) ? entry.method : '[unknown]'
    if (entry.level) safe.level = entry.level
    if (entry.reason) safe.reason = entry.reason.replace(/pb_dev_[\w-]+/gi, '[redacted]').slice(0, 120)
    if (entry.decision === 'allow' || entry.decision === 'deny') safe.decision = entry.decision
    // Session identifiers are host-generated UUIDs; never record arbitrary RPC input as metadata.
    if (entry.sessionId && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(entry.sessionId)) safe.sessionId = entry.sessionId
    if (entry.durationMs !== undefined) safe.durationMs = entry.durationMs

    try {
      this.paths.ensureBaseDirs()
      const current = this.auditFile(0)
      if ((fs.statSync(current, { throwIfNoEntry: false })?.size ?? 0) >= (this.options.maxAuditFileBytes ?? 5 * 1024 * 1024)) {
        try {
          const prev1 = this.auditFile(1)
          const prev2 = this.auditFile(2)
          if (fs.existsSync(prev1)) {
            fs.rmSync(prev2, { force: true })
            fs.renameSync(prev1, prev2)
          }
          fs.renameSync(current, prev1)
        } catch (err) {
          // Windows AV/indexer file lock during rotation must not abort completed RPCs.
          this.options.diagnostics?.debugThrottled(
            'remote.audit-rotate.error',
            formatDiagnosticError(err),
            'remote.audit-rotate.error'
          )
        }
      }
      fs.appendFileSync(current, JSON.stringify(safe) + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      // Best-effort audit logging: never break RPC/auth response on log I/O failure.
      this.options.diagnostics?.debugThrottled(
        'remote.audit-write.error',
        { event: entry.event, ...formatDiagnosticError(err) },
        'remote.audit-write.error'
      )
    }
  }

  listAuditLogs(limit = 200): RemoteAuditEntry[] {
    const entries: RemoteAuditEntry[] = []
    for (let index = 0; index <= 2 && entries.length < limit; index++) {
      const file = this.auditFile(index)
      if (!fs.existsSync(file)) continue
      let content: string
      try {
        content = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      for (const line of content.trimEnd().split('\n').reverse()) {
        try {
          const parsed = parseRemoteAuditEntry(JSON.parse(line))
          if (parsed) entries.push(parsed)
        } catch { /* Ignore an incomplete line after an unclean shutdown. */ }
        if (entries.length >= limit) break
      }
    }
    return entries
  }
}
