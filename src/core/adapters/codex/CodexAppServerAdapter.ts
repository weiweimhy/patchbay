import crypto from 'node:crypto'
import { IdleRuntimeReaper } from '../IdleRuntimeReaper'
import {
  clampBoundedText,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import type {
  AgentQuestionItem,
  AgentStepItem,
  AgentStepStatus,
  ApprovalDiffPreview,
  ModelOption,
  ReasoningSummaryLevel,
  ToolAutoReviewInfo,
  ToolMutationScope,
  UnifiedErrorCode,
  UnifiedMode,
  UnifiedUsage
} from '@shared/events'
import { classifyCodexItem, mergeToolMutationScopes } from '../../diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  type HostMcpEndpoint
} from '../../mcp/PatchbayHostMcpServer'
import type {
  StagedAttachment,
  SubagentStatus,
  SubagentTimelineEntry,
  SubagentToolEntry,
  SubagentUsageSummary,
  SubagentWorkItem
} from '@shared/types'
import { resolveAdapterModelAndEffort } from '@shared/modelSpec'
import { parseCodexModelListResult } from '../../services/ModelDiscoveryService'
import { parseCodexRateLimitsPayload } from '../../services/CodexQuotaService'
import type { InitializeParams } from './generated/InitializeParams'
import type { ReasoningEffort } from './generated/ReasoningEffort'
import type { ReasoningSummary } from './generated/ReasoningSummary'
import type { ReviewDecision } from './generated/ReviewDecision'
import type { JsonValue } from './generated/serde_json/JsonValue'
import type { AskForApproval } from './generated/v2/AskForApproval'
import type { CommandExecutionRequestApprovalResponse } from './generated/v2/CommandExecutionRequestApprovalResponse'
import type { FileChangeRequestApprovalResponse } from './generated/v2/FileChangeRequestApprovalResponse'
import type { GrantedPermissionProfile } from './generated/v2/GrantedPermissionProfile'
import type { ModelReroutedNotification } from './generated/v2/ModelReroutedNotification'
import type { PermissionsRequestApprovalParams } from './generated/v2/PermissionsRequestApprovalParams'
import type { PermissionsRequestApprovalResponse } from './generated/v2/PermissionsRequestApprovalResponse'
import type { SandboxMode } from './generated/v2/SandboxMode'
import type { SandboxPolicy } from './generated/v2/SandboxPolicy'
import type { ServerRequestResolvedNotification } from './generated/v2/ServerRequestResolvedNotification'
import type { ThreadCompactStartParams } from './generated/v2/ThreadCompactStartParams'
import type { ThreadForkParams } from './generated/v2/ThreadForkParams'
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams'
import type { ThreadStartParams } from './generated/v2/ThreadStartParams'
import type { ThreadTokenUsageUpdatedNotification } from './generated/v2/ThreadTokenUsageUpdatedNotification'
import type { ToolRequestUserInputResponse } from './generated/v2/ToolRequestUserInputResponse'
import type { TurnPlanUpdatedNotification } from './generated/v2/TurnPlanUpdatedNotification'
import type { TurnStartParams } from './generated/v2/TurnStartParams'
import type { TurnSteerParams } from './generated/v2/TurnSteerParams'
import type { TurnSteerResponse } from './generated/v2/TurnSteerResponse'
import type { UserInput } from './generated/v2/UserInput'
import { JsonRpcStdioClient, type StdioAdapterOptions } from '../JsonRpcStdioClient'
import type {
  AgentAdapterCallbacks,
  AgentForkSessionParams,
  AgentForkSessionResult,
  AgentPromptParams,
  AgentStartSessionParams,
  AgentSteerParams,
  AgentSteerResult,
  IAgentAdapter
} from '../types'

interface PendingCodexApproval {
  rpcId: string | number
  method: string
  requestedPermissions?: GrantedPermissionProfile
}

interface PendingCodexUserInput {
  rpcId: string | number
  questionIds: string[]
  optionLabelMap: Map<string, string>
}

export interface CodexAppServerAdapterOptions extends StdioAdapterOptions {
  resolveHostMcp?: (sessionId: string) => Promise<HostMcpEndpoint | null>
  isApprovalForced?: (sessionId: string) => boolean
}

interface CodexToolSnapshot {
  name: string
  argsPreview: string
  status: 'running' | 'done' | 'error'
  outputPreview?: string
}

interface TrackedCodexSubagent {
  id: string
  callId?: string
  role: string
  typeName?: string
  model?: string
  workspace?: string
  prompt?: string
  status: SubagentStatus
  startedAt: number
  updatedAt: number
  completedAt: number | null
  currentActivity?: string
  stepCount: number
  toolCallCount: number
  usage?: SubagentUsageSummary
  finalReport?: string
  entries: SubagentTimelineEntry[]
  truncatedEntries: boolean
  activeMessageEntryId?: string
  activeThinkingEntryId?: string
  rolloutPath?: string
}

const MAX_TRACKED_CODEX_SUBAGENTS = 48
const MAX_TRACKED_CODEX_SUBAGENT_ENTRIES = 160
const MAX_CODEX_SUBAGENT_TEXT_CHARS = 8000
const MAX_CODEX_SUBAGENT_PROMPT_PREVIEW_CHARS = 240
const MAX_RETIRED_SUBAGENT_SESSIONS = 30

function mapCodexCollabStatus(raw: unknown): SubagentStatus {
  const s = typeof raw === 'string' ? raw.trim() : ''
  switch (s) {
    case 'pendingInit':
      return 'starting'
    case 'running':
      return 'running'
    case 'completed':
      return 'completed'
    case 'errored':
    case 'notFound':
      return 'error'
    case 'interrupted':
    case 'shutdown':
      return 'interrupted'
    default:
      return 'running'
  }
}

function mapCodexThreadStatusToSubagentStatus(raw: unknown): SubagentStatus {
  if (typeof raw === 'string') {
    if (raw === 'idle') return 'completed'
    if (raw === 'systemError') return 'error'
    if (raw === 'notLoaded') return 'interrupted'
    return 'running'
  }
  const rec = asRecord(raw)
  const kind = typeof rec.type === 'string' ? rec.type : ''
  if (kind === 'active') return 'running'
  if (kind === 'idle') return 'completed'
  if (kind === 'systemError') return 'error'
  if (kind === 'notLoaded') return 'interrupted'
  return 'running'
}

function deriveCodexSubagentRole(input: {
  nickname?: unknown
  role?: unknown
  name?: unknown
  agentPath?: unknown
  threadId: string
}): string {
  for (const cand of [input.nickname, input.role, input.name]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim()
  }
  if (typeof input.agentPath === 'string' && input.agentPath.trim()) {
    const cleaned = input.agentPath.trim().replace(/^\/+/, '')
    if (cleaned) return cleaned
  }
  return `Subagent ${input.threadId.slice(0, 8)}`
}

function cloneSubagentWorkItem(tracked: TrackedCodexSubagent): SubagentWorkItem {
  return {
    id: tracked.id,
    callId: tracked.callId,
    engine: 'codex',
    role: tracked.role,
    typeName: tracked.typeName,
    model: tracked.model,
    workspace: tracked.workspace,
    promptPreview: tracked.prompt
      ? clampBoundedText(tracked.prompt.replace(/\s+/g, ' ').trim(), MAX_CODEX_SUBAGENT_PROMPT_PREVIEW_CHARS)
      : undefined,
    prompt: tracked.prompt,
    status: tracked.status,
    startedAt: tracked.startedAt,
    updatedAt: tracked.updatedAt,
    completedAt: tracked.completedAt,
    currentActivity: tracked.currentActivity,
    stepCount: tracked.stepCount,
    toolCallCount: tracked.toolCallCount,
    usage: tracked.usage ? { ...tracked.usage } : undefined,
    finalReport: tracked.finalReport,
    entries: tracked.entries.map((entry) => ({
      ...entry,
      toolCalls: entry.toolCalls ? entry.toolCalls.map((tc) => ({ ...tc })) : undefined,
      tokens: entry.tokens ? { ...entry.tokens } : undefined
    })),
    ...(tracked.truncatedEntries ? { truncatedEntries: true } : {})
  }
}

interface CodexSessionRuntime {
  terminalErrorEmitted: boolean
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  threadId: string
  mode: UnifiedMode
  activeTurnId: string | null
  activeTurnForceApproval?: boolean
  startingTurnPromise?: Promise<void>
  turnUsageByTurnId: Map<string, UnifiedUsage>
  toolMutations?: Map<string, ToolMutationScope>
  toolAutoReviews?: Map<string, ToolAutoReviewInfo>
  toolSnapshots?: Map<string, CodexToolSnapshot>
  subagents?: Map<string, TrackedCodexSubagent>
  escalationReasonsByItemId?: Map<string, string>
  pendingStrictReviewReason?: string | null
  fileChangePatchesByItemId?: Map<string, ApprovalDiffPreview[]>
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingCodexApproval>
  pendingUserInputs: Map<string, PendingCodexUserInput>
  pendingTurnResolve?: () => void
  pendingTurnReject?: (err: Error) => void
}

export interface CodexModePolicy {
  sandbox: SandboxMode
  approvalPolicy: AskForApproval
  sandboxPolicy: SandboxPolicy
}

export function mapModeToCodexPolicy(mode: UnifiedMode, cwd: string): CodexModePolicy {
  switch (mode) {
    case 'read-only':
      return {
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'readOnly', networkAccess: false }
      }
    case 'turbo':
      return {
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'dangerFullAccess' }
      }
    case 'auto':
      return {
        sandbox: 'workspace-write',
        approvalPolicy: 'never',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false
        }
      }
    case 'approve-edits':
    default:
      return {
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false
        }
      }
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

const MAX_GUARDIAN_REASON_CHARS = 240
const MAX_APPROVAL_DIFF_PREVIEWS = 8
const MAX_APPROVAL_DIFF_CHARS_PER_HUNK = 1600
const MAX_APPROVAL_DIFF_TOTAL_CHARS = 6000
const MAX_APPROVAL_DIFF_PATH_CHARS = 240
const MAX_CACHED_PATCH_ITEMS = 64

function truncateStrict(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

function sanitizeStrictInlineText(raw: unknown, maxChars = MAX_GUARDIAN_REASON_CHARS): string {
  if (typeof raw !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? truncateStrict(cleaned, maxChars) : ''
}

function sanitizeStrictDiffText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '')
  if (!cleaned.trim()) return ''
  return truncateStrict(cleaned, maxChars)
}

export function normalizeCodexServiceTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = sanitizeStrictInlineText(raw, 64)
  return cleaned || null
}

export function normalizeCodexReasoningSummary(raw: unknown): ReasoningSummaryLevel | null {
  if (raw === 'auto' || raw === 'concise' || raw === 'detailed' || raw === 'none') {
    return raw
  }
  return null
}

function formatGuardianRiskLabel(riskLevel: unknown): string {
  if (typeof riskLevel !== 'string') return ''
  switch (riskLevel.trim().toLowerCase()) {
    case 'high':
      return '高风险'
    case 'medium':
      return '中风险'
    case 'low':
      return '低风险'
    default:
      return ''
  }
}

/**
 * Defensively parses Codex `[UNSTABLE]` `item/autoApprovalReview/completed` notifications
 * into Patchbay's shared `ToolAutoReviewInfo` and optional escalation reason.
 * Never throws on missing/null/drifted fields and never leaks raw protocol payloads (Invariant #4).
 */
export function extractCodexGuardianAutoReview(rawParams: unknown): {
  targetItemId: string | null
  autoReview: ToolAutoReviewInfo
  escalationReason?: string
} | null {
  const params = asRecord(rawParams)
  const review = asRecord(params.review)
  const statusRaw =
    typeof review.status === 'string' && review.status.trim()
      ? review.status.trim()
      : typeof params.status === 'string' && params.status.trim()
        ? params.status.trim()
        : ''
  if (!statusRaw) return null

  const normalizedStatus = statusRaw.toLowerCase()
  let decision: ToolAutoReviewInfo['decision'] | null = null
  let fallbackReason = ''

  if (
    normalizedStatus === 'approved' ||
    normalizedStatus === 'auto-approved' ||
    normalizedStatus === 'auto_approved' ||
    normalizedStatus === 'allow' ||
    normalizedStatus === 'allowed'
  ) {
    decision = 'auto-approved'
  } else if (
    normalizedStatus === 'denied' ||
    normalizedStatus === 'deny' ||
    normalizedStatus === 'rejected' ||
    normalizedStatus === 'blocked'
  ) {
    decision = 'denied'
    fallbackReason = 'Guardian 自动审阅已拒绝该操作'
  } else if (normalizedStatus === 'timedout' || normalizedStatus === 'timed_out') {
    decision = 'escalated'
    fallbackReason = 'Guardian 自动审阅超时，已转交人工确认'
  } else if (normalizedStatus === 'aborted') {
    decision = 'escalated'
    fallbackReason = 'Guardian 自动审阅已中止，已转交人工确认'
  } else if (
    normalizedStatus === 'escalated' ||
    normalizedStatus === 'require_approval' ||
    normalizedStatus === 'needs_approval'
  ) {
    decision = 'escalated'
    fallbackReason = 'Guardian 要求人工审批该操作'
  } else {
    // e.g. `inProgress` or unrecognized interim state
    return null
  }

  const targetItemId =
    typeof params.targetItemId === 'string' && params.targetItemId.trim()
      ? params.targetItemId.trim()
      : typeof params.itemId === 'string' && params.itemId.trim()
        ? params.itemId.trim()
        : null

  const riskLabel = formatGuardianRiskLabel(review.riskLevel ?? params.riskLevel)
  const rationale = sanitizeStrictInlineText(
    review.rationale ?? params.rationale ?? review.reason ?? params.reason,
    MAX_GUARDIAN_REASON_CHARS
  )

  let reason = ''
  if (rationale && riskLabel) {
    reason = truncateStrict(`[${riskLabel}] ${rationale}`, MAX_GUARDIAN_REASON_CHARS)
  } else if (rationale) {
    reason = rationale
  } else if (fallbackReason && riskLabel) {
    reason = truncateStrict(`[${riskLabel}] ${fallbackReason}`, MAX_GUARDIAN_REASON_CHARS)
  } else if (fallbackReason) {
    reason = fallbackReason
  } else if (decision === 'auto-approved' && riskLabel) {
    reason = truncateStrict(`Guardian 自动放行（${riskLabel}）`, MAX_GUARDIAN_REASON_CHARS)
  }

  const autoReview: ToolAutoReviewInfo = reason ? { decision, reason } : { decision }
  const escalationReason =
    decision === 'escalated' || decision === 'denied' ? reason || fallbackReason : undefined

  return {
    targetItemId,
    autoReview,
    ...(escalationReason ? { escalationReason } : {})
  }
}

export function extractCodexStrictReviewNotice(rawParams: unknown): {
  itemId: string | null
  reason: string
} {
  const params = asRecord(rawParams)
  const itemId =
    typeof params.itemId === 'string' && params.itemId.trim()
      ? params.itemId.trim()
      : typeof params.targetItemId === 'string' && params.targetItemId.trim()
        ? params.targetItemId.trim()
        : null
  const detail = sanitizeStrictInlineText(
    params.reason ?? params.message ?? params.rationale,
    MAX_GUARDIAN_REASON_CHARS
  )
  const reason = detail
    ? truncateStrict(`Guardian 已触发严格人工审阅：${detail}`, MAX_GUARDIAN_REASON_CHARS)
    : 'Guardian 已触发严格人工审阅，需人工确认敏感操作。'
  return { itemId, reason }
}

function formatCodexPatchKindLabel(rawKind: unknown): string {
  if (typeof rawKind === 'string') {
    const low = rawKind.trim().toLowerCase()
    if (low === 'add') return '新增文件'
    if (low === 'delete') return '删除文件'
    if (low === 'update') return '修改文件'
    return ''
  }
  const rec = asRecord(rawKind)
  const kindType = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : ''
  if (kindType === 'add') return '新增文件'
  if (kindType === 'delete') return '删除文件'
  if (kindType === 'update') {
    const movePath = sanitizeStrictInlineText(rec.move_path ?? rec.movePath, 120)
    return movePath ? `修改并重命名至 ${movePath}` : '修改文件'
  }
  return ''
}

/**
 * Extracts strictly bounded, sanitized diff previews from Codex `item/fileChange/patchUpdated`
 * or legacy `applyPatchApproval` payloads.
 */
export function extractCodexPatchPreviews(rawParams: unknown): {
  itemId: string | null
  diffPreviews: ApprovalDiffPreview[]
} {
  const params = asRecord(rawParams)
  const itemId =
    typeof params.itemId === 'string' && params.itemId.trim()
      ? params.itemId.trim()
      : typeof params.callId === 'string' && params.callId.trim()
        ? params.callId.trim()
        : null

  const collected: ApprovalDiffPreview[] = []
  let totalChars = 0

  const pushPreview = (rawPath: unknown, rawDiff: unknown, rawKind?: unknown): void => {
    if (collected.length >= MAX_APPROVAL_DIFF_PREVIEWS) return
    const remaining = MAX_APPROVAL_DIFF_TOTAL_CHARS - totalChars
    if (remaining <= 0) return
    const cleanPath = sanitizeStrictInlineText(rawPath, MAX_APPROVAL_DIFF_PATH_CHARS) || undefined
    let diff = sanitizeStrictDiffText(
      rawDiff,
      Math.min(MAX_APPROVAL_DIFF_CHARS_PER_HUNK, remaining)
    )
    if (!diff) {
      const kindLabel = formatCodexPatchKindLabel(rawKind)
      if (!cleanPath && !kindLabel) return
      const fallbackText = kindLabel
        ? `[${kindLabel}] ${cleanPath ?? ''}`.trim()
        : `[文件变更] ${cleanPath}`
      diff = truncateStrict(fallbackText, Math.min(MAX_APPROVAL_DIFF_CHARS_PER_HUNK, remaining))
    }
    collected.push(cleanPath ? { path: cleanPath, diff } : { diff })
    totalChars += diff.length
  }

  if (Array.isArray(params.changes)) {
    for (const entry of params.changes) {
      if (collected.length >= MAX_APPROVAL_DIFF_PREVIEWS) break
      const rec = asRecord(entry)
      pushPreview(rec.path ?? rec.filePath, rec.diff ?? rec.unified_diff ?? rec.patch, rec.kind)
    }
  } else if (params.fileChanges && typeof params.fileChanges === 'object' && !Array.isArray(params.fileChanges)) {
    for (const [filePath, rawChange] of Object.entries(params.fileChanges as Record<string, unknown>)) {
      if (collected.length >= MAX_APPROVAL_DIFF_PREVIEWS) break
      const rec = asRecord(rawChange)
      pushPreview(
        filePath,
        rec.unified_diff ?? rec.diff ?? rec.patch ?? rec.content,
        rec.type ?? rec.kind
      )
    }
  }

  return { itemId, diffPreviews: collected }
}

const MAX_APPROVAL_EVAL_COMMAND_CHARS = 8192
const MAX_APPROVAL_EVAL_PATHS = 64
const MAX_APPROVAL_EVAL_PATH_CHARS = 2048

function sanitizeApprovalCommandValue(raw: unknown): { command?: string; truncated: boolean } {
  let text = ''
  if (typeof raw === 'string') {
    text = raw.trim()
  } else if (Array.isArray(raw)) {
    const parts = raw
      .filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
      .map((item) => String(item).trim())
      .filter(Boolean)
    text = parts.join(' ')
  }
  if (!text) return { truncated: false }
  if (text.length > MAX_APPROVAL_EVAL_COMMAND_CHARS) {
    return {
      command: text.slice(0, MAX_APPROVAL_EVAL_COMMAND_CHARS),
      truncated: true
    }
  }
  return { command: text, truncated: false }
}

function extractCodexEvalCommand(params: Record<string, unknown>): {
  command?: string
  truncated: boolean
} {
  for (const key of ['command', 'parsedCmd', 'argv', 'cmd', 'script'] as const) {
    const extracted = sanitizeApprovalCommandValue(params[key])
    if (extracted.command) return extracted
  }
  return { truncated: false }
}

function collectBoundedApprovalPaths(
  rawItems: Iterable<unknown>,
  target: string[],
  seen: Set<string>,
  state: { truncated: boolean }
): void {
  for (const item of rawItems) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    if (trimmed.length > MAX_APPROVAL_EVAL_PATH_CHARS) {
      state.truncated = true
      const bounded = trimmed.slice(0, MAX_APPROVAL_EVAL_PATH_CHARS)
      if (!seen.has(bounded) && target.length < MAX_APPROVAL_EVAL_PATHS) {
        seen.add(bounded)
        target.push(bounded)
      }
      continue
    }
    if (seen.has(trimmed)) continue
    if (target.length >= MAX_APPROVAL_EVAL_PATHS) {
      state.truncated = true
      return
    }
    seen.add(trimmed)
    target.push(trimmed)
  }
}

function extractCodexFileApprovalPaths(
  params: Record<string, unknown>,
  diffPreviews?: readonly ApprovalDiffPreview[]
): { paths: string[]; truncated: boolean } {
  const paths: string[] = []
  const seen = new Set<string>()
  const state = { truncated: false }

  if (diffPreviews) {
    collectBoundedApprovalPaths(
      diffPreviews.map((p) => p.path),
      paths,
      seen,
      state
    )
  }
  collectBoundedApprovalPaths(
    [params.filePath, params.file_path, params.path, params.targetFile, params.grantRoot],
    paths,
    seen,
    state
  )
  for (const listKey of ['paths', 'files'] as const) {
    const list = params[listKey]
    if (Array.isArray(list)) {
      collectBoundedApprovalPaths(list, paths, seen, state)
    }
  }
  for (const changesKey of ['changes', 'fileChanges'] as const) {
    const changes = params[changesKey]
    if (Array.isArray(changes)) {
      const extracted = changes.map((entry) => {
        const rec = asRecord(entry)
        return rec.path ?? rec.filePath ?? rec.file_path
      })
      collectBoundedApprovalPaths(extracted, paths, seen, state)
    } else if (changes && typeof changes === 'object') {
      collectBoundedApprovalPaths(Object.keys(changes as Record<string, unknown>), paths, seen, state)
    }
  }

  return { paths, truncated: state.truncated }
}

function extractCodexPermissionApprovalPaths(params: Record<string, unknown>): {
  paths: string[]
  truncated: boolean
} {
  const perm = asRecord(params.permissions)
  const fsPerm = asRecord(perm.fileSystem)
  const paths: string[] = []
  const seen = new Set<string>()
  const state = { truncated: false }

  if (Array.isArray(fsPerm.write)) {
    collectBoundedApprovalPaths(fsPerm.write, paths, seen, state)
  }
  if (Array.isArray(fsPerm.read)) {
    collectBoundedApprovalPaths(fsPerm.read, paths, seen, state)
  }
  if (Array.isArray(fsPerm.entries)) {
    const entryPaths = fsPerm.entries.map((entry) => {
      const rec = asRecord(entry)
      const pathObj = asRecord(rec.path)
      if (pathObj.type === 'path' && typeof pathObj.path === 'string') return pathObj.path
      if (pathObj.type === 'glob_pattern' && typeof pathObj.pattern === 'string') return pathObj.pattern
      if (typeof rec.path === 'string') return rec.path
      return undefined
    })
    collectBoundedApprovalPaths(entryPaths, paths, seen, state)
  }
  return { paths, truncated: state.truncated }
}

function sanitizeInlineText(raw: unknown, maxChars = 240): string {
  if (typeof raw !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? clampBoundedText(cleaned, maxChars) : ''
}

export function buildCodexHostMcpConfig(hostMcp: HostMcpEndpoint): Record<string, JsonValue> {
  return {
    [`mcp_servers.${hostMcp.serverName}.url`]: hostMcp.url,
    [`mcp_servers.${hostMcp.serverName}.bearer_token_env_var`]: PATCHBAY_HOST_MCP_TOKEN_ENV_VAR
  }
}

export function isUnsupportedThreadConfigError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '')
  if (!message) return false
  if (
    /unknown\s+field\s+[`"']?config[`"']?|unexpected\s+field\s+[`"']?config[`"']?|unrecognized\s+field\s+[`"']?config[`"']?/i.test(
      message
    )
  ) {
    return true
  }
  return (
    /\bconfig\b/i.test(message) &&
    /(unsupported|not[\s_-]?supported|invalid\s+param|unknown\s+field|unexpected\s+field|unrecognized|not\s+allowed|forbidden)/i.test(
      message
    )
  )
}

function formatFsSandboxPath(raw: unknown): string {
  const rec = asRecord(raw)
  if (rec.type === 'path' && typeof rec.path === 'string') return sanitizeInlineText(rec.path, 120)
  if (rec.type === 'glob_pattern' && typeof rec.pattern === 'string') {
    return sanitizeInlineText(rec.pattern, 120)
  }
  if (rec.type === 'special' && typeof rec.value === 'string') {
    return sanitizeInlineText(rec.value, 60)
  }
  return ''
}

export function toGrantedPermissionProfile(raw: unknown): GrantedPermissionProfile {
  const rec = asRecord(raw)
  const granted: GrantedPermissionProfile = {}
  const net = asRecord(rec.network)
  if (typeof net.enabled === 'boolean') {
    granted.network = { enabled: net.enabled }
  }
  const fsPerm = asRecord(rec.fileSystem)
  const hasFsFields =
    Array.isArray(fsPerm.read) ||
    Array.isArray(fsPerm.write) ||
    Array.isArray(fsPerm.entries) ||
    typeof fsPerm.globScanMaxDepth === 'number'
  if (hasFsFields) {
    const read = Array.isArray(fsPerm.read)
      ? fsPerm.read.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : null
    const write = Array.isArray(fsPerm.write)
      ? fsPerm.write.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : null
    granted.fileSystem = {
      read,
      write,
      ...(typeof fsPerm.globScanMaxDepth === 'number'
        ? { globScanMaxDepth: fsPerm.globScanMaxDepth }
        : {}),
      ...(Array.isArray(fsPerm.entries) ? { entries: fsPerm.entries } : {})
    }
  }
  return granted
}

export function formatCodexPermissionsApprovalSummary(rawParams: unknown): {
  kind: 'file' | 'other'
  summary: string
  scopes: string[]
} {
  const params = asRecord(rawParams) as Partial<PermissionsRequestApprovalParams>
  const perm = asRecord(params.permissions)
  const fsPerm = asRecord(perm.fileSystem)
  const netPerm = asRecord(perm.network)

  const readPaths: string[] = []
  const writePaths: string[] = []
  if (Array.isArray(fsPerm.read)) {
    for (const p of fsPerm.read) {
      const cleaned = sanitizeInlineText(p, 120)
      if (cleaned) readPaths.push(cleaned)
    }
  }
  if (Array.isArray(fsPerm.write)) {
    for (const p of fsPerm.write) {
      const cleaned = sanitizeInlineText(p, 120)
      if (cleaned) writePaths.push(cleaned)
    }
  }
  if (Array.isArray(fsPerm.entries)) {
    for (const entry of fsPerm.entries) {
      const rec = asRecord(entry)
      const label = formatFsSandboxPath(rec.path)
      if (!label) continue
      if (rec.access === 'write') writePaths.push(label)
      else if (rec.access === 'read') readPaths.push(label)
    }
  }

  const scopes: string[] = []
  const formatList = (items: string[]): string => {
    const unique = [...new Set(items)]
    const head = unique.slice(0, 3).join(', ')
    return unique.length > 3 ? `${head} 等 ${unique.length} 处` : head
  }
  if (writePaths.length > 0) scopes.push(`写入目录 [${formatList(writePaths)}]`)
  if (readPaths.length > 0) scopes.push(`读取目录 [${formatList(readPaths)}]`)
  const wantsNetwork = netPerm.enabled === true
  if (wantsNetwork) scopes.push('网络访问')

  const reason = sanitizeInlineText(params.reason, 200)
  const hasFileOnly = (writePaths.length > 0 || readPaths.length > 0) && !wantsNetwork
  const kind: 'file' | 'other' = hasFileOnly ? 'file' : 'other'

  let summary = ''
  if (scopes.length > 0 && reason) {
    summary = `申请额外权限：${scopes.join('；')}（${reason}）`
  } else if (scopes.length > 0) {
    summary = `申请额外权限：${scopes.join('；')}`
  } else if (reason) {
    summary = `申请额外权限：${reason}`
  } else {
    summary = '允许 Codex 申请额外权限'
  }
  return { kind, summary: clampBoundedText(summary, 320), scopes }
}

export function formatCodexCommandApprovalSummary(rawParams: unknown): {
  summary: string
  actionKind?: string
  networkHost?: string
} {
  const params = asRecord(rawParams)
  const kindRaw = typeof params.kind === 'string' ? params.kind : 'command'
  const command = sanitizeInlineText(params.command, 220)
  const reason = sanitizeInlineText(params.reason, 200)
  const netCtx = asRecord(params.networkApprovalContext)
  const networkHost = sanitizeInlineText(netCtx.host, 120)
  const protocol = sanitizeInlineText(netCtx.protocol, 24)

  const netEndpoint = networkHost
    ? protocol === 'http' || protocol === 'https'
      ? `${protocol}://${networkHost}`
      : protocol
        ? `${protocol}:${networkHost}`
        : networkHost
    : ''
  const netTag = netEndpoint ? `[网络访问 ${netEndpoint}]` : ''

  const detail = command || reason
  let summary = ''
  let actionKind: string | undefined

  if (kindRaw === 'writeStdin') {
    actionKind = 'writeStdin'
    const body = detail || '向运行中终端发送输入'
    summary = netTag ? `[终端输入] ${netTag} ${body}` : `[终端输入] ${body}`
  } else if (kindRaw === 'humanCommand') {
    actionKind = 'humanCommand'
    const body = detail || '执行人工确认命令'
    summary = netTag ? `[人工命令] ${netTag} ${body}` : `[人工命令] ${body}`
  } else if (netTag) {
    actionKind = 'command'
    summary = detail ? `${netTag} ${detail}` : `允许 Codex 访问网络：${netEndpoint}`
  } else {
    summary = detail || '允许 Codex 执行命令'
  }

  return {
    summary: clampBoundedText(summary, 320),
    ...(actionKind ? { actionKind } : {}),
    ...(networkHost ? { networkHost } : {})
  }
}

export function extractCodexUserInputQuestions(rawParams: unknown): {
  questions: AgentQuestionItem[]
  questionIds: string[]
  optionLabelMap: Map<string, string>
} {
  const params = asRecord(rawParams)
  const rawQuestions = Array.isArray(params.questions) ? params.questions : []
  const questions: AgentQuestionItem[] = []
  const questionIds: string[] = []
  const optionLabelMap = new Map<string, string>()

  for (let i = 0; i < rawQuestions.length && questions.length < 12; i++) {
    const rec = asRecord(rawQuestions[i])
    const questionText = sanitizeInlineText(rec.question, 500)
    if (!questionText) continue
    const id = sanitizeInlineText(rec.id, 80) || `q-${i + 1}`
    const header = sanitizeInlineText(rec.header, 120)
    const isSecret = rec.isSecret === true
    const options: string[] = []

    if (Array.isArray(rec.options)) {
      for (const rawOpt of rec.options) {
        if (options.length >= 16) break
        const optRec = asRecord(rawOpt)
        const label = sanitizeInlineText(optRec.label, 240)
        if (!label) continue
        const description = sanitizeInlineText(optRec.description, 240)
        const display = description && description !== label ? `${label} — ${description}` : label
        options.push(display)
        optionLabelMap.set(`${id}::${display}`, label)
      }
    }

    questionIds.push(id)
    questions.push({
      id,
      ...(header ? { header } : {}),
      question: questionText,
      options,
      isMultiSelect: false,
      ...(isSecret ? { isSecret: true } : {})
    })
  }

  return { questions, questionIds, optionLabelMap }
}

function extractCodexErrorKind(
  info: unknown
): { kind: string; httpStatusCode?: number | null } | null {
  if (typeof info === 'string' && info.trim()) {
    return { kind: info.trim() }
  }
  if (info && typeof info === 'object') {
    const entries = Object.entries(info as Record<string, unknown>)
    if (entries.length > 0) {
      const [kind, val] = entries[0]!
      const inner = asRecord(val)
      const httpStatusCode =
        typeof inner.httpStatusCode === 'number' ? inner.httpStatusCode : undefined
      return { kind, httpStatusCode }
    }
  }
  return null
}

export function classifyCodexTurnError(rawError: unknown): {
  code?: UnifiedErrorCode
  message: string
} {
  const errObj = asRecord(rawError)
  const rawMessage = sanitizeInlineText(errObj.message, 400) || 'Codex error'
  const additionalDetails = sanitizeInlineText(errObj.additionalDetails, 240)
  const info = extractCodexErrorKind(errObj.codexErrorInfo)
  const misalignment = asRecord(errObj.misalignment)
  const misalignmentExplanation = sanitizeInlineText(misalignment.detailedExplanation, 500)

  const appendDetail = (prefix: string): string => {
    const detail = rawMessage && rawMessage !== 'Codex error' ? clampBoundedText(rawMessage, 220) : ''
    if (!detail || prefix.includes(detail)) return prefix
    return `${prefix}（详情：${detail}）`
  }

  if (!info || info.kind === 'other') {
    const msg =
      additionalDetails && !rawMessage.includes(additionalDetails)
        ? `${rawMessage}（${additionalDetails}）`
        : rawMessage
    return { message: msg }
  }

  switch (info.kind) {
    case 'usageLimitExceeded':
      return {
        code: 'rate-limit',
        message: appendDetail('Codex 账号额度已用尽，请等待配额重置、升级套餐或切换其他模型/引擎。')
      }
    case 'rateLimitExceeded':
      return {
        code: 'rate-limit',
        message: appendDetail('Codex 请求触发速率限制，请稍后重试或切换其他模型。')
      }
    case 'apiKeySpendLimitExceeded':
      return {
        code: 'spend-limit',
        message: appendDetail('当前 API Key 已达到消费限额，请检查账单预算或更换凭据后重试。')
      }
    case 'projectSpendLimitExceeded':
      return {
        code: 'spend-limit',
        message: appendDetail('当前项目已达到 OpenAI 消费限额，请调整项目预算后重试。')
      }
    case 'organizationSpendLimitExceeded':
      return {
        code: 'spend-limit',
        message: appendDetail('当前组织已达到 OpenAI 消费限额，请联系管理员或调整预算后重试。')
      }
    case 'sessionBudgetExceeded':
      return {
        code: 'spend-limit',
        message: appendDetail('当前会话已达到预算上限，建议新建会话或调整预算配置。')
      }
    case 'contextWindowExceeded':
      return {
        code: 'context-window',
        message: appendDetail('上下文窗口已满，请点击「压缩上下文」或新建会话后继续。')
      }
    case 'modelNotFound':
      return {
        code: 'model-not-found',
        message: appendDetail('所选 Codex 模型不存在或已退役，请在模型选择器中切换至可用模型后重试。')
      }
    case 'sandboxError':
      return {
        code: 'sandbox-error',
        message: appendDetail('Codex 沙箱执行失败，请检查工作区权限或调整会话权限档位。')
      }
    case 'misalignmentPolicyViolation':
    case 'cyberPolicy':
    case 'bioPolicy':
    case 'inferenceHookDenied':
    case 'tooManyDenials': {
      const base = misalignmentExplanation
        ? `触发 Codex 安全策略拦截：${misalignmentExplanation}`
        : '触发 Codex 安全或合规策略拦截，请调整指令表述或缩小操作范围后重试。'
      return {
        code: 'safety-policy',
        message: misalignmentExplanation ? base : appendDetail(base)
      }
    }
    case 'unauthorized':
      return {
        code: 'unauthorized',
        message: appendDetail('Codex 登录认证无效或已过期，请在终端执行 codex login 重新登录后重试。')
      }
    case 'serverOverloaded':
    case 'policyCapacityUnavailable':
    case 'flexUnavailable':
      return {
        code: 'server-overloaded',
        message: appendDetail('Codex 服务端当前繁忙或容量不足，请稍后重试或切换其他模型。')
      }
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts': {
      const statusPart =
        typeof info.httpStatusCode === 'number' ? ` (HTTP ${info.httpStatusCode})` : ''
      return {
        message: appendDetail(`Codex 网络连接或响应流中断${statusPart}，请检查网络或代理设置后重试。`)
      }
    }
    default: {
      const msg =
        additionalDetails && !rawMessage.includes(additionalDetails)
          ? `${rawMessage}（${additionalDetails}）`
          : rawMessage
      return { message: msg }
    }
  }
}

export function formatCodexModelReroutedWarning(rawParams: unknown): string | null {
  const params = asRecord(rawParams) as Partial<ModelReroutedNotification>
  const fromModel = sanitizeInlineText(params.fromModel, 120)
  const toModel = sanitizeInlineText(params.toModel, 120)
  if (!fromModel && !toModel) return null
  const reasonRaw = sanitizeInlineText(params.reason, 120)
  const reasonLabel =
    reasonRaw === 'highRiskCyberActivity'
      ? '高风险网络安全策略路由'
      : reasonRaw
  const suffix = reasonLabel ? `（原因：${reasonLabel}）` : ''
  return `Codex 服务端已将当前模型从 ${fromModel || '原模型'} 自动路由至 ${toModel || '目标模型'}${suffix}。`
}

function mapCodexPlanStepStatus(status: unknown): AgentStepStatus {
  switch (status) {
    case 'completed':
      return 'done'
    case 'inProgress':
    case 'in_progress':
      return 'in_progress'
    case 'failed':
      return 'failed'
    case 'skipped':
      return 'skipped'
    case 'pending':
    default:
      return 'pending'
  }
}

export function extractCodexPlanSteps(
  raw: unknown
): { steps: AgentStepItem[]; explanation?: string } | null {
  const notif = asRecord(raw) as Partial<TurnPlanUpdatedNotification>
  if (!Array.isArray(notif.plan)) return null
  const steps: AgentStepItem[] = []
  for (const entry of notif.plan) {
    if (steps.length >= 50) break
    const rec = asRecord(entry)
    const title = typeof rec.step === 'string' ? rec.step.trim() : ''
    if (!title) continue
    steps.push({
      title: clampBoundedText(title, 240),
      status: mapCodexPlanStepStatus(rec.status)
    })
  }
  if (steps.length === 0) return null
  const explanation =
    typeof notif.explanation === 'string' && notif.explanation.trim()
      ? clampBoundedText(notif.explanation.trim(), 240)
      : undefined
  return { steps, explanation }
}

export function buildCodexUserInputs(
  text: string,
  attachments?: readonly StagedAttachment[]
): UserInput[] {
  const inputs: UserInput[] = []
  if (text.length > 0 || !attachments || attachments.length === 0) {
    inputs.push({ type: 'text', text, text_elements: [] })
  }
  if (attachments && attachments.length > 0) {
    for (const att of attachments) {
      if (att.mimeType.startsWith('image/')) {
        inputs.push({ type: 'localImage', path: att.absPath })
      } else {
        inputs.push({
          type: 'text',
          text: `[Attached file: ${att.fileName} at ${att.absPath}]`,
          text_elements: []
        })
      }
    }
  }
  return inputs
}

export function classifyCodexSteerError(
  err: unknown
): 'no-active-turn' | 'not-steerable' | 'error' {
  const message = err instanceof Error ? err.message : String(err ?? '')
  if (/activeTurnNotSteerable|not[\s_-]?steerable|review|compact/i.test(message)) {
    return 'not-steerable'
  }
  if (
    /no active turn|expectedTurnId|expected_turn_id|turn.*not found|turn.*mismatch|does not match|already completed|not running|no turn in progress/i.test(
      message
    )
  ) {
    return 'no-active-turn'
  }
  return 'error'
}

export class CodexAppServerAdapter implements IAgentAdapter {
  private readonly abortRequested = new Set<string>()
  private readonly closedGenerations = new Map<string, number>()
  private disposed = false
  public readonly engine = 'codex' as const
  public readonly supportsSteer = true
  private readonly sessions = new Map<string, CodexSessionRuntime>()

  // Includes clients that are still handshaking or waiting for their tree to exit.
  private readonly startingClients = new Map<string, JsonRpcStdioClient>()
  private readonly ensuringSessions = new Map<string, Promise<string>>()
  private readonly pendingModes = new Map<string, UnifiedMode>()
  private readonly modeUpdateSeq = new Map<string, number>()
  private nextModeSeq = 0
  private readonly clients = new Set<JsonRpcStdioClient>()
  private readonly retiredSubagentsBySession = new Map<string, SubagentWorkItem[]>()
  private readonly idleReaper: IdleRuntimeReaper

  constructor(private readonly options: CodexAppServerAdapterOptions = {}) {
    this.idleReaper = new IdleRuntimeReaper({
      idleTtlMs: options.idleSessionTtlMs,
      maxIdleSessions: options.maxIdleSessions,
      sweepIntervalMs: options.idleSweepIntervalMs,
      now: options.idleClock,
      listSessionIds: () => this.sessions.keys(),
      isProtected: (sessionId) => this.isSessionProtectedFromEviction(sessionId),
      onEvict: (sessionId) => {
        if (!this.isSessionProtectedFromEviction(sessionId)) {
          void this.closeSession(sessionId).catch(() => {})
        }
      }
    })
  }

  private isSessionProtectedFromEviction(sessionId: string): boolean {
    if (this.ensuringSessions.has(sessionId) || this.startingClients.has(sessionId)) return true
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return true
    return (
      runtime.activeTurnId !== null ||
      runtime.pendingTurnResolve !== undefined ||
      runtime.startingTurnPromise !== undefined ||
      runtime.approvals.size > 0 ||
      runtime.pendingUserInputs.size > 0
    )
  }

  getRuntimeStats(): { liveSessions: number; activeTurns: number; liveClients: number } {
    let activeTurns = 0
    for (const rt of this.sessions.values()) {
      if (rt.activeTurnId !== null || rt.pendingTurnResolve !== undefined) activeTurns += 1
    }
    return {
      liveSessions: this.sessions.size,
      activeTurns,
      liveClients: this.clients.size
    }
  }

  getTrackedSubagents(sessionId: string): SubagentWorkItem[] {
    const rt = this.sessions.get(sessionId)
    if (rt?.subagents && rt.subagents.size > 0) {
      return [...rt.subagents.values()]
        .map(cloneSubagentWorkItem)
        .sort((a, b) => a.startedAt - b.startedAt)
    }
    const retired = this.retiredSubagentsBySession.get(sessionId)
    return retired ? retired.map((item) => ({ ...item, entries: [...item.entries] })) : []
  }

  private upsertTrackedSubagent(
    runtime: CodexSessionRuntime,
    threadId: string,
    patch?: {
      callId?: string
      role?: string
      typeName?: string
      model?: string
      workspace?: string
      prompt?: string
      status?: SubagentStatus
      currentActivity?: string
      finalReport?: string
      rolloutPath?: string
      now?: number
    }
  ): TrackedCodexSubagent {
    const map = (runtime.subagents ??= new Map<string, TrackedCodexSubagent>())
    const now = patch?.now ?? Date.now()
    let tracked = map.get(threadId)
    if (!tracked) {
      if (map.size >= MAX_TRACKED_CODEX_SUBAGENTS) {
        const oldestKey = map.keys().next().value
        if (oldestKey !== undefined) map.delete(oldestKey)
      }
      tracked = {
        id: threadId,
        callId: patch?.callId,
        role: patch?.role || `Subagent ${threadId.slice(0, 8)}`,
        typeName: patch?.typeName || 'codex-subagent',
        model: patch?.model,
        workspace: patch?.workspace,
        prompt: patch?.prompt ? clampBoundedText(patch.prompt, MAX_CODEX_SUBAGENT_TEXT_CHARS) : undefined,
        status: patch?.status ?? 'starting',
        startedAt: now,
        updatedAt: now,
        completedAt: null,
        currentActivity: patch?.currentActivity,
        stepCount: 0,
        toolCallCount: 0,
        entries: [],
        truncatedEntries: false,
        rolloutPath: patch?.rolloutPath
      }
      map.set(threadId, tracked)
      if (tracked.prompt) {
        this.appendSubagentEntry(tracked, {
          id: `${threadId}:task`,
          stepIndex: 0,
          kind: 'task',
          timestamp: now,
          status: 'done',
          title: '分派任务',
          text: tracked.prompt
        })
      }
      return tracked
    }

    tracked.updatedAt = now
    if (patch?.callId && !tracked.callId) tracked.callId = patch.callId
    if (patch?.role && (!tracked.role || tracked.role.startsWith('Subagent '))) {
      tracked.role = patch.role
    }
    if (patch?.typeName && (!tracked.typeName || tracked.typeName === 'codex-subagent')) {
      tracked.typeName = patch.typeName
    }
    if (patch?.model) tracked.model = patch.model
    if (patch?.workspace) tracked.workspace = patch.workspace
    if (patch?.rolloutPath) tracked.rolloutPath = patch.rolloutPath
    if (patch?.prompt && !tracked.prompt) {
      tracked.prompt = clampBoundedText(patch.prompt, MAX_CODEX_SUBAGENT_TEXT_CHARS)
      if (!tracked.entries.some((e) => e.kind === 'task')) {
        this.appendSubagentEntry(tracked, {
          id: `${threadId}:task`,
          stepIndex: 0,
          kind: 'task',
          timestamp: now,
          status: 'done',
          title: '分派任务',
          text: tracked.prompt
        })
      }
    }
    if (patch?.status) {
      tracked.status = patch.status
      if (patch.status === 'completed' || patch.status === 'error' || patch.status === 'interrupted') {
        tracked.completedAt = now
      } else if (patch.status === 'running' || patch.status === 'starting') {
        tracked.completedAt = null
      }
    }
    if (patch?.currentActivity !== undefined) {
      tracked.currentActivity = patch.currentActivity
    }
    if (patch?.finalReport) {
      tracked.finalReport = clampBoundedText(patch.finalReport, MAX_CODEX_SUBAGENT_TEXT_CHARS)
    }
    return tracked
  }

  private appendSubagentEntry(
    tracked: TrackedCodexSubagent,
    entry: SubagentTimelineEntry
  ): void {
    const existingIdx = tracked.entries.findIndex((e) => e.id === entry.id)
    if (existingIdx >= 0) {
      tracked.entries[existingIdx] = entry
      return
    }
    if (tracked.entries.length >= MAX_TRACKED_CODEX_SUBAGENT_ENTRIES) {
      tracked.entries.shift()
      tracked.truncatedEntries = true
    }
    tracked.entries.push(entry)
    tracked.stepCount = Math.max(tracked.stepCount, tracked.entries.length)
  }

  private handleSubagentNotification(
    runtime: CodexSessionRuntime,
    threadId: string,
    method: string,
    params: Record<string, unknown>
  ): void {
    const now = Date.now()
    const tracked = this.upsertTrackedSubagent(runtime, threadId, { now })

    switch (method) {
      case 'turn/started': {
        tracked.status = 'running'
        tracked.completedAt = null
        tracked.activeMessageEntryId = undefined
        tracked.activeThinkingEntryId = undefined
        tracked.currentActivity = '正在思考与规划…'
        break
      }
      case 'turn/completed': {
        const turn = asRecord(params.turn)
        const stopReason = typeof turn.status === 'string' ? turn.status.toLowerCase() : 'completed'
        tracked.status =
          stopReason === 'failed' || stopReason === 'error'
            ? 'error'
            : stopReason === 'interrupted' || stopReason === 'cancelled' || stopReason === 'canceled'
              ? 'interrupted'
              : 'completed'
        tracked.completedAt = now
        tracked.activeMessageEntryId = undefined
        tracked.activeThinkingEntryId = undefined
        tracked.currentActivity =
          tracked.status === 'completed'
            ? '已完成'
            : tracked.status === 'error'
              ? '执行失败'
              : '已中断'
        break
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!delta) break
        tracked.status = 'running'
        const itemId =
          typeof params.itemId === 'string' && params.itemId.trim()
            ? `think:${params.itemId.trim()}`
            : tracked.activeThinkingEntryId ?? `think:${now}`
        tracked.activeThinkingEntryId = itemId
        const existing = tracked.entries.find((e) => e.id === itemId)
        const merged = clampBoundedText(
          `${existing?.thinking ?? ''}${delta}`,
          MAX_CODEX_SUBAGENT_TEXT_CHARS
        )
        this.appendSubagentEntry(tracked, {
          id: itemId,
          stepIndex: existing?.stepIndex ?? tracked.entries.length,
          kind: 'step',
          timestamp: existing?.timestamp ?? now,
          status: 'running',
          title: '思考过程',
          thinking: merged
        })
        const lastLine = merged.split(/\r?\n/).filter((l) => l.trim()).pop()?.trim()
        if (lastLine) {
          tracked.currentActivity = clampBoundedText(`思考：${lastLine}`, 100)
        }
        break
      }
      case 'item/agentMessage/delta': {
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!delta) break
        tracked.status = 'running'
        const itemId =
          typeof params.itemId === 'string' && params.itemId.trim()
            ? `msg:${params.itemId.trim()}`
            : tracked.activeMessageEntryId ?? `msg:${now}`
        tracked.activeMessageEntryId = itemId
        const existing = tracked.entries.find((e) => e.id === itemId)
        const merged = clampBoundedText(
          `${existing?.text ?? ''}${delta}`,
          MAX_CODEX_SUBAGENT_TEXT_CHARS
        )
        this.appendSubagentEntry(tracked, {
          id: itemId,
          stepIndex: existing?.stepIndex ?? tracked.entries.length,
          kind: 'message',
          timestamp: existing?.timestamp ?? now,
          status: 'running',
          title: '子 Agent 输出',
          text: merged
        })
        tracked.finalReport = merged
        tracked.currentActivity = '正在输出结论…'
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = asRecord(params.item)
        const itemType = String(item.type ?? '')
        const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `item:${now}`
        if (itemType === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text.trim() : ''
          if (text) {
            const entryId = `msg:${itemId}`
            const existing = tracked.entries.find((e) => e.id === entryId)
            this.appendSubagentEntry(tracked, {
              id: entryId,
              stepIndex: existing?.stepIndex ?? tracked.entries.length,
              kind: 'message',
              timestamp: existing?.timestamp ?? now,
              status: method === 'item/completed' ? 'done' : 'running',
              title: '子 Agent 输出',
              text: clampBoundedText(text, MAX_CODEX_SUBAGENT_TEXT_CHARS)
            })
            tracked.finalReport = clampBoundedText(text, MAX_CODEX_SUBAGENT_TEXT_CHARS)
          }
          break
        }
        if (itemType === 'reasoning') {
          const summaryArr = Array.isArray(item.summary)
            ? item.summary.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            : []
          const contentArr = Array.isArray(item.content)
            ? item.content.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            : []
          const thought = [...summaryArr, ...contentArr].join('\n').trim()
          if (thought) {
            const entryId = `think:${itemId}`
            const existing = tracked.entries.find((e) => e.id === entryId)
            this.appendSubagentEntry(tracked, {
              id: entryId,
              stepIndex: existing?.stepIndex ?? tracked.entries.length,
              kind: 'step',
              timestamp: existing?.timestamp ?? now,
              status: method === 'item/completed' ? 'done' : 'running',
              title: '思考过程',
              thinking: clampBoundedText(thought, MAX_CODEX_SUBAGENT_TEXT_CHARS)
            })
          }
          break
        }
        if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          const args = item.command ?? item.changes ?? item.arguments ?? item.query ?? itemType
          const output = [item.aggregatedOutput, item.aggregated_output, item.output].find(
            (v): v is string => typeof v === 'string'
          )
          const toolStatus: SubagentToolEntry['status'] =
            method === 'item/started'
              ? 'running'
              : String(item.status ?? '') === 'failed'
                ? 'error'
                : 'done'
          const argsPreview = clampBoundedText(
            typeof args === 'string' ? args : JSON.stringify(args) ?? '',
            TOOL_ARGS_CORE_MAX_CHARS
          )
          const outputPreview =
            output === undefined ? undefined : clampBoundedText(output, MAX_CODEX_SUBAGENT_TEXT_CHARS)
          const entryId = `tool:${itemId}`
          const existing = tracked.entries.find((e) => e.id === entryId)
          if (!existing) {
            tracked.toolCallCount += 1
          }
          this.appendSubagentEntry(tracked, {
            id: entryId,
            stepIndex: existing?.stepIndex ?? tracked.entries.length,
            kind: 'step',
            timestamp: existing?.timestamp ?? now,
            status: toolStatus,
            toolCalls: [
              {
                callId: itemId,
                name: itemType === 'mcpToolCall' && typeof item.tool === 'string' ? item.tool : itemType,
                argsPreview,
                outputPreview,
                status: toolStatus
              }
            ]
          })
          tracked.status = 'running'
          const shortArgs = argsPreview.replace(/\s+/g, ' ').trim().slice(0, 72)
          tracked.currentActivity = shortArgs ? `${itemType}: ${shortArgs}` : `执行 ${itemType}`
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        const notif = params as unknown as ThreadTokenUsageUpdatedNotification
        const src = notif?.tokenUsage?.total ?? notif?.tokenUsage?.last
        if (src) {
          tracked.usage = {
            inputTokens: toNum(src.inputTokens),
            cachedReadTokens: toNum(src.cachedInputTokens),
            outputTokens: toNum(src.outputTokens),
            totalTokens: toNum(src.totalTokens)
          }
        }
        break
      }
      default:
        break
    }
  }

  private isStaleSession(sessionId: string, expectedGen: number): boolean {
    return this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== expectedGen
  }

  private isApprovalForced(runtime: CodexSessionRuntime): boolean {
    return (
      runtime.activeTurnForceApproval === true ||
      this.options.isApprovalForced?.(runtime.sessionId) === true
    )
  }

  async ensureSession(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('CodexAppServerAdapter is disposed')
    }
    const existing = this.sessions.get(params.sessionId)
    if (existing && existing.client.isRunning()) {
      existing.callbacks = callbacks
      this.idleReaper.touch(params.sessionId)
      return existing.threadId
    }

    const inFlight = this.ensuringSessions.get(params.sessionId)
    if (inFlight) {
      return inFlight.then((threadId) => {
        const rt = this.sessions.get(params.sessionId)
        if (rt) rt.callbacks = callbacks
        return threadId
      })
    }

    const expectedGen = this.closedGenerations.get(params.sessionId) ?? 0
    const initPromise = this.ensureSessionInternal(params, callbacks, expectedGen).finally(() => {
      if (this.ensuringSessions.get(params.sessionId) === initPromise) {
        this.ensuringSessions.delete(params.sessionId)
      }
    })
    this.ensuringSessions.set(params.sessionId, initPromise)
    return initPromise
  }

  private async ensureSessionInternal(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks,
    expectedGen: number
  ): Promise<string> {
    if (this.isStaleSession(params.sessionId, expectedGen)) {
      throw new Error('Codex session closed or adapter disposed before startup')
    }

    const hostMcp = this.options.resolveHostMcp
      ? await this.options.resolveHostMcp(params.sessionId).catch(() => null)
      : null
    if (this.isStaleSession(params.sessionId, expectedGen)) {
      throw new Error('Codex session closed or adapter disposed before startup')
    }

    const codexArgs = ['app-server']
    const hostMcpConfig = hostMcp ? buildCodexHostMcpConfig(hostMcp) : null
    const clientOptions = hostMcp
      ? {
          ...this.options.clientOptions,
          env: {
            ...this.options.clientOptions?.env,
            [PATCHBAY_HOST_MCP_TOKEN_ENV_VAR]: hostMcp.token
          }
        }
      : this.options.clientOptions

    const runtimeHolder: { current: CodexSessionRuntime | null } = { current: null }

    const client = new JsonRpcStdioClient('codex', codexArgs, params.cwd, {
      onNotification: (method, rawParams) => {
        const rt = runtimeHolder.current
        if (!rt) return
        this.handleNotification(rt, method, rawParams)
      },
      onServerRequest: (rpcId, method, rawParams) => {
        const rt = runtimeHolder.current
        if (!rt) return
        this.handleServerRequest(rt, rpcId, method, rawParams)
      },
      onStderr: (line) => {
        const rt = runtimeHolder.current
        if (!rt) return
        if (/warn|deprecated/i.test(line)) {
          rt.callbacks.onEvent(rt.sessionId, { type: 'warning', message: line })
        }
      },
      onExit: (code, signal, info) => {
        this.clients.delete(client)
        if (this.startingClients.get(params.sessionId) === client) this.startingClients.delete(params.sessionId)
        const rt = runtimeHolder.current
        const active = rt && (rt.activeTurnId !== null || !!rt.pendingTurnReject)
        const message = client.describeExit(code, signal)
        if (rt) this.retireRuntime(rt, message)
        if (info?.intentional || rt?.terminalErrorEmitted) return
        if (code !== 0 || signal !== null || active) {
          if (rt) rt.terminalErrorEmitted = true
          const recipient = rt?.callbacks ?? callbacks
          recipient.onEvent(params.sessionId, {
            type: 'error', code: 'process-exited', fatal: true, recoverable: true, message
          })
        }
      }
    }, undefined, clientOptions)

    client.start()
    this.clients.add(client)
    this.startingClients.set(params.sessionId, client)

    try {
      // Invariant #4: Always pin capabilities.experimentalApi = false
      const initParams: InitializeParams = {
        clientInfo: {
          name: 'patchbay',
          title: 'Patchbay',
          version: '0.1.0'
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false
        }
      }
      await client.request('initialize', initParams)
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Codex session closed or adapter disposed during initialize')
      }
      client.notify('initialized', {})

      const policy = mapModeToCodexPolicy(params.mode, params.cwd)
      const normalizedServiceTier = normalizeCodexServiceTier(params.serviceTier)
      let threadId: string | null = null
      let hostMcpConfigDowngraded = false

      const emitConfigDowngradeWarning = (): void => {
        if (hostMcpConfigDowngraded) return
        hostMcpConfigDowngraded = true
        callbacks.onEvent(params.sessionId, {
          type: 'warning',
          message:
            '当前 Codex 服务版本不支持通过 thread/start 或 thread/resume 注入宿主 MCP config，已安全降级为普通对话模式。'
        })
      }

      if (params.externalSessionId) {
        try {
          const baseResumeParams: ThreadResumeParams = {
            threadId: params.externalSessionId,
            cwd: params.cwd,
            sandbox: policy.sandbox,
            approvalPolicy: policy.approvalPolicy,
            ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {})
          }
          const resumeWithMcp: ThreadResumeParams =
            hostMcp && hostMcpConfig
              ? {
                  ...baseResumeParams,
                  config: hostMcpConfig,
                  developerInstructions: hostMcp.systemInstruction
                }
              : baseResumeParams
          let resumedRaw: unknown
          try {
            resumedRaw = await client.request('thread/resume', resumeWithMcp)
          } catch (resumeErr) {
            if (hostMcpConfig && isUnsupportedThreadConfigError(resumeErr)) {
              emitConfigDowngradeWarning()
              resumedRaw = await client.request('thread/resume', baseResumeParams)
            } else {
              throw resumeErr
            }
          }
          if (this.isStaleSession(params.sessionId, expectedGen)) {
            throw new Error('Codex session closed or adapter disposed during thread/resume')
          }
          const resumed = asRecord(resumedRaw)
          const threadObj = asRecord(resumed.thread)
          threadId =
            typeof threadObj.id === 'string'
              ? threadObj.id
              : typeof resumed.threadId === 'string'
                ? resumed.threadId
                : params.externalSessionId
        } catch (err) {
          if (this.isStaleSession(params.sessionId, expectedGen)) throw err
          // Explicit recovery must not replace a failed resume with an empty conversation.
          if (params.requireResume) throw err
          threadId = null
        }
      }

      if (!threadId) {
        const { model: resolvedModel } = resolveAdapterModelAndEffort(params.model)
        const baseStartParams: ThreadStartParams = {
          cwd: params.cwd,
          sandbox: policy.sandbox,
          approvalPolicy: policy.approvalPolicy,
          model: resolvedModel,
          ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {})
        }
        const startWithMcp: ThreadStartParams =
          hostMcp && hostMcpConfig && !hostMcpConfigDowngraded
            ? {
                ...baseStartParams,
                config: hostMcpConfig,
                developerInstructions: hostMcp.systemInstruction
              }
            : baseStartParams
        let startedRaw: unknown
        try {
          startedRaw = await client.request('thread/start', startWithMcp)
        } catch (startErr) {
          if (hostMcpConfig && !hostMcpConfigDowngraded && isUnsupportedThreadConfigError(startErr)) {
            emitConfigDowngradeWarning()
            startedRaw = await client.request('thread/start', baseStartParams)
          } else {
            throw startErr
          }
        }
        if (this.isStaleSession(params.sessionId, expectedGen)) {
          throw new Error('Codex session closed or adapter disposed during thread/start')
        }
        const started = asRecord(startedRaw)
        const threadObj = asRecord(started.thread)
        threadId =
          typeof threadObj.id === 'string'
            ? threadObj.id
            : typeof started.threadId === 'string'
              ? started.threadId
              : crypto.randomUUID()
      }

      const runtime: CodexSessionRuntime = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        client,
        threadId,
        mode: params.mode,
        activeTurnId: null,
        activeTurnForceApproval: false,
        turnUsageByTurnId: new Map(),
        toolAutoReviews: new Map(),
        toolSnapshots: new Map(),
        escalationReasonsByItemId: new Map(),
        pendingStrictReviewReason: null,
        fileChangePatchesByItemId: new Map(),
        callbacks,
        terminalErrorEmitted: false,
        approvals: new Map(),
        pendingUserInputs: new Map()
      }
      runtimeHolder.current = runtime
      this.sessions.set(params.sessionId, runtime)
      this.idleReaper.touch(params.sessionId)
      this.idleReaper.sweep()
      if (this.startingClients.get(params.sessionId) === client) {
        this.startingClients.delete(params.sessionId)
      }
      const pendingMode = this.pendingModes.get(params.sessionId)
      if (pendingMode !== undefined) {
        this.pendingModes.delete(params.sessionId)
        runtime.mode = pendingMode
      }
      callbacks.onExternalSessionId?.(params.sessionId, threadId)
      void this.fetchAvailableModels(runtime)
      return threadId
    } catch (err) {
      if (this.startingClients.get(params.sessionId) === client) {
        this.startingClients.delete(params.sessionId)
      }
      if (runtimeHolder.current && this.sessions.get(params.sessionId) === runtimeHolder.current) {
        this.sessions.delete(params.sessionId)
      }
      await client.kill().catch(() => {})
      this.clients.delete(client)
      throw err
    }
  }

  async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void> {
    this.abortRequested.delete(params.sessionId)
    const modeSeqBeforeEnsure = this.modeUpdateSeq.get(params.sessionId) ?? 0
    await this.ensureSession(
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mode: params.mode,
        model: params.model,
        serviceTier: params.serviceTier,
        reasoningSummary: params.reasoningSummary,
        externalSessionId: params.externalSessionId
      },
      callbacks
    )
    const runtime = this.sessions.get(params.sessionId)
    if (!runtime) throw new Error('codex session runtime missing after initialization')
    if (this.abortRequested.has(params.sessionId)) return
    runtime.callbacks = callbacks
    const effectiveMode =
      (this.modeUpdateSeq.get(params.sessionId) ?? 0) === modeSeqBeforeEnsure
        ? params.mode
        : runtime.mode
    runtime.mode = effectiveMode
    runtime.activeTurnForceApproval = params.forceApproval === true

    const policy = mapModeToCodexPolicy(effectiveMode, params.cwd)
    const inputs = buildCodexUserInputs(params.text, params.attachments)

    const turnPromise = new Promise<void>((resolve, reject) => {
      runtime.pendingTurnResolve = resolve
      runtime.pendingTurnReject = reject
    })

    runtime.client.watchTurn(
      this.options,
      () => runtime.approvals.size > 0 || runtime.pendingUserInputs.size > 0,
      (message) => {
      runtime.terminalErrorEmitted = true
      this.retireRuntime(runtime, message)
      void runtime.client.kill(new Error(message))
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'error', code: 'heartbeat-timeout', fatal: true, recoverable: true, message
      })
    })

    const { model: resolvedModel, thoughtLevel: resolvedEffort } = resolveAdapterModelAndEffort(
      params.model,
      params.thoughtLevel
    )
    const normalizedServiceTier = normalizeCodexServiceTier(params.serviceTier)
    const normalizedReasoningSummary = normalizeCodexReasoningSummary(params.reasoningSummary)
    const turnParams: TurnStartParams = {
      threadId: runtime.threadId,
      input: inputs,
      cwd: params.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      model: resolvedModel,
      effort: (resolvedEffort as ReasoningEffort | null | undefined) ?? null,
      ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {}),
      ...(normalizedReasoningSummary
        ? { summary: normalizedReasoningSummary as ReasoningSummary }
        : {})
    }

    try {
      // Register both rejection handlers before the start reply: the server can exit
      // (or complete a whole turn) before acknowledging turn/start.
      const start = runtime.client.request('turn/start', turnParams, 0).then((result) => {
        if (!runtime.pendingTurnResolve || runtime.activeTurnId) return
        const started = asRecord(result)
        const turnObj = asRecord(started.turn)
        const turnId = typeof turnObj.id === 'string' ? turnObj.id
          : typeof started.turnId === 'string' ? started.turnId : crypto.randomUUID()
        runtime.activeTurnId = turnId
        if (this.abortRequested.has(params.sessionId)) void this.abortTurn(params.sessionId)
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
      })
      runtime.startingTurnPromise = start.catch(() => {})
      await Promise.all([start, turnPromise])
    } catch (err) {
      runtime.pendingTurnResolve = undefined
      runtime.pendingTurnReject = undefined
      if (!runtime.terminalErrorEmitted && this.sessions.get(params.sessionId) === runtime) {
        callbacks.onEvent(params.sessionId, {
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
          fatal: false
        })
      }
      throw err
    } finally {
      this.cancelPendingTurnRequests(runtime)
      runtime.startingTurnPromise = undefined
      runtime.activeTurnId = null
      runtime.activeTurnForceApproval = false
      runtime.client.stopHeartbeat()
      if (this.sessions.get(params.sessionId) === runtime) {
        this.idleReaper.touch(params.sessionId)
        this.idleReaper.sweep()
      }
    }
  }

  async steerTurn(params: AgentSteerParams): Promise<AgentSteerResult> {
    const runtime = this.sessions.get(params.sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      return { accepted: false, reason: 'no-active-turn', errorMessage: '当前没有运行中的 Codex 回合。' }
    }
    // If turn/start is still awaiting acknowledgement, wait briefly for activeTurnId to land.
    if (!runtime.activeTurnId && runtime.startingTurnPromise) {
      await runtime.startingTurnPromise
    }
    const expectedTurnId = runtime.activeTurnId
    if (!expectedTurnId || !runtime.client.isRunning()) {
      return { accepted: false, reason: 'no-active-turn', errorMessage: '当前回合已结束或尚未启动。' }
    }
    const trimmed = params.text.trim()
    const hasAttachments = Boolean(params.attachments && params.attachments.length > 0)
    if (!trimmed && !hasAttachments) {
      return { accepted: false, reason: 'error', errorMessage: '补充内容不能为空。' }
    }
    const steerParams: TurnSteerParams = {
      threadId: runtime.threadId,
      expectedTurnId,
      input: buildCodexUserInputs(trimmed, params.attachments)
    }
    try {
      const raw = asRecord(await runtime.client.request('turn/steer', steerParams, 15_000)) as Partial<TurnSteerResponse>
      const turnId = typeof raw.turnId === 'string' && raw.turnId ? raw.turnId : expectedTurnId
      return { accepted: true, turnId }
    } catch (err) {
      const reason = classifyCodexSteerError(err)
      const errorMessage = err instanceof Error ? err.message : String(err)
      return { accepted: false, reason, errorMessage }
    }
  }

  async setMode(sessionId: string, mode: UnifiedMode): Promise<void> {
    this.modeUpdateSeq.set(sessionId, ++this.nextModeSeq)
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      if (this.startingClients.has(sessionId)) {
        this.pendingModes.set(sessionId, mode)
      }
      return
    }
    this.pendingModes.delete(sessionId)
    const prevMode = runtime.mode
    runtime.mode = mode
    if (prevMode === mode) return

    const hasActiveTurn = runtime.activeTurnId !== null || runtime.startingTurnPromise !== undefined
    if (hasActiveTurn) {
      const rank = (m: UnifiedMode): number =>
        m === 'turbo' ? 3 : m === 'auto' ? 2 : m === 'approve-edits' ? 1 : 0
      const isDowngrade = rank(mode) < rank(prevMode)
      const forceApprovalActive = this.isApprovalForced(runtime)
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: isDowngrade
          ? `权限已降级为 ${mode}，当前回合将继续完成；新的沙箱与审批策略将在下一回合生效（如需立即中止请点击停止）。`
          : mode === 'turbo'
            ? forceApprovalActive
              ? '权限已切换为完全权限，当前远端/受控回合仍强制执行人工审批；无沙箱策略将在下一回合生效。'
              : '权限已切换为完全权限，当前回合将继续运行并自动放行审批；无沙箱策略将在下一回合生效。'
            : `权限已切换为 ${mode}，当前回合将继续运行；新的沙箱与审批策略将在下一回合完全生效。`
      })
    }
  }

  async respondApproval(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny'
  ): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    const pending = runtime.approvals.get(requestId)
    if (!pending) return
    runtime.approvals.delete(requestId)

    // Re-check mode lock on pending approval response: read-only NEVER allows writes
    const effectiveDecision = runtime.mode === 'read-only' ? 'deny' : decision
    if (decision === 'allow' && effectiveDecision === 'deny') {
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: '当前处于只读模式锁，已拒绝放行挂起的 Codex 审批请求。'
      })
    }

    if (pending.method === 'item/commandExecution/requestApproval') {
      const resp: CommandExecutionRequestApprovalResponse = {
        decision: effectiveDecision === 'allow' ? 'accept' : 'decline'
      }
      runtime.client.respond(pending.rpcId, resp)
      return
    }

    if (pending.method === 'item/fileChange/requestApproval') {
      const resp: FileChangeRequestApprovalResponse = {
        decision: effectiveDecision === 'allow' ? 'accept' : 'decline'
      }
      runtime.client.respond(pending.rpcId, resp)
      return
    }

    if (pending.method === 'item/permissions/requestApproval') {
      const resp: PermissionsRequestApprovalResponse = {
        permissions: effectiveDecision === 'allow' ? (pending.requestedPermissions ?? {}) : {},
        scope: 'turn'
      }
      runtime.client.respond(pending.rpcId, resp)
      return
    }

    if (pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval') {
      const legacyDecision: ReviewDecision =
        effectiveDecision === 'allow'
          ? 'approved'
          : { denied: { rejection: '审批已拒绝或处于只读模式锁' } }
      runtime.client.respond(pending.rpcId, { decision: legacyDecision })
      return
    }

    runtime.client.respond(pending.rpcId, {
      decision: effectiveDecision === 'allow' ? 'accept' : 'decline'
    })
  }

  async respondUserInput(
    sessionId: string,
    requestId: string,
    answers: Record<string, string[]>
  ): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    const pending = runtime.pendingUserInputs.get(requestId)
    if (!pending) return

    const safeAnswers = answers && typeof answers === 'object' ? answers : {}
    const formatted: ToolRequestUserInputResponse = { answers: {} }
    for (const qId of pending.questionIds) {
      const rawVals = Array.isArray(safeAnswers[qId]) ? safeAnswers[qId] : []
      const mapped = rawVals
        .filter((v): v is string => typeof v === 'string')
        .map((v) => pending.optionLabelMap.get(`${qId}::${v}`) ?? v)
        .map((v) => v.trim())
        .filter(Boolean)
      formatted.answers[qId] = { answers: mapped }
    }
    for (const [qId, vals] of Object.entries(safeAnswers)) {
      if (!(qId in formatted.answers) && Array.isArray(vals)) {
        formatted.answers[qId] = {
          answers: vals
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean)
        }
      }
    }

    runtime.pendingUserInputs.delete(requestId)
    runtime.client.respond(pending.rpcId, formatted)
    runtime.callbacks.onEvent(sessionId, { type: 'questions.updated', questions: [] })
  }

  private cancelPendingTurnRequests(runtime: CodexSessionRuntime): void {
    const pendingApprovals = [...runtime.approvals.values()]
    runtime.approvals.clear()
    const pendingInputs = [...runtime.pendingUserInputs.values()]
    runtime.pendingUserInputs.clear()
    if (!runtime.client.isRunning()) return
    for (const pending of pendingApprovals) {
      if (pending.method === 'item/permissions/requestApproval') {
        const resp: PermissionsRequestApprovalResponse = { permissions: {}, scope: 'turn' }
        runtime.client.respond(pending.rpcId, resp)
      } else if (pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval') {
        const legacyDecision: ReviewDecision = {
          denied: { rejection: '回合已中止或结束，挂起审批已自动拒绝' }
        }
        runtime.client.respond(pending.rpcId, { decision: legacyDecision })
      } else {
        runtime.client.respond(pending.rpcId, { decision: 'decline' })
      }
    }
    for (const pending of pendingInputs) {
      const formatted: ToolRequestUserInputResponse = { answers: {} }
      for (const qId of pending.questionIds) {
        formatted.answers[qId] = { answers: [] }
      }
      runtime.client.respond(pending.rpcId, formatted)
    }
  }

  async abortTurn(sessionId: string): Promise<void> {
    this.abortRequested.add(sessionId)
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.cancelPendingTurnRequests(runtime)
    if (!runtime.client.isRunning() || !runtime.activeTurnId) return
    try {
      await runtime.client.request(
        'turn/interrupt',
        {
          threadId: runtime.threadId,
          turnId: runtime.activeTurnId
        },
        5_000
      )
    } catch {
      // ignore
    }
  }

  async compactSession(
    sessionId: string,
    _checkpointMarkdown: string,
    _callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      return { method: 'checkpoint-only' }
    }
    const params: ThreadCompactStartParams = { threadId: runtime.threadId }
    await runtime.client.request('thread/compact/start', params)
    return { method: 'codex:thread/compact/start' }
  }

  /**
   * Native Codex `thread/fork` supporting both tip-of-thread forks and lossless historical
   * mid-thread forks via `lastTurnId` (with `excludeTurns: true`).
   * Returns `null` when unavailable or unsupported so callers fall back to `HandoffPackService`.
   */
  async forkExternalSession(
    params: AgentForkSessionParams,
    _callbacks: AgentAdapterCallbacks
  ): Promise<AgentForkSessionResult | null> {
    if (this.disposed) return null
    const sourceThreadId = params.sourceExternalSessionId?.trim()
    if (!sourceThreadId) return null

    const lastTurnId =
      typeof params.lastTurnId === 'string' && params.lastTurnId.trim()
        ? params.lastTurnId.trim()
        : null

    // Historical mid-thread branches require an exact `lastTurnId` so later turns are omitted.
    if (!params.isLatestMessage && !lastTurnId) return null

    const sourceRuntime = this.sessions.get(params.sourceSessionId)
    if (sourceRuntime?.activeTurnId && lastTurnId && sourceRuntime.activeTurnId === lastTurnId) {
      // Codex rejects forking a turn that is currently in progress.
      return null
    }

    const policy = mapModeToCodexPolicy(params.mode, params.cwd)
    const { model: resolvedModel } = resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
    const normalizedServiceTier = normalizeCodexServiceTier(params.serviceTier)

    const baseForkParams: ThreadForkParams = {
      threadId: sourceThreadId,
      excludeTurns: true,
      cwd: params.cwd,
      sandbox: policy.sandbox,
      approvalPolicy: policy.approvalPolicy,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {}),
      ...(lastTurnId ? { lastTurnId } : {})
    }

    const extractForkedThreadId = (rawRes: unknown): string | null => {
      const res = asRecord(rawRes)
      const threadObj = asRecord(res.thread)
      return typeof threadObj.id === 'string' && threadObj.id.trim()
        ? threadObj.id.trim()
        : typeof res.threadId === 'string' && res.threadId.trim()
          ? res.threadId.trim()
          : null
    }

    // Reuse an idle live source app-server process when available to avoid extra cold startup.
    // Intentionally omit targetSessionId host MCP config here because sourceRuntime's env carries
    // the source session's MCP token; the forked session mounts its own MCP token on first ensureSession.
    if (
      sourceRuntime &&
      sourceRuntime.client.isRunning() &&
      sourceRuntime.activeTurnId === null &&
      !sourceRuntime.startingTurnPromise
    ) {
      try {
        const rawRes = await sourceRuntime.client.request('thread/fork', baseForkParams, 30_000)
        const forkedThreadId = extractForkedThreadId(rawRes)
        return forkedThreadId ? { externalSessionId: forkedThreadId } : null
      } catch {
        return null
      }
    }

    const hostMcp = this.options.resolveHostMcp
      ? await this.options.resolveHostMcp(params.targetSessionId).catch(() => null)
      : null
    if (this.disposed) return null
    const hostMcpConfig = hostMcp ? buildCodexHostMcpConfig(hostMcp) : null
    const forkWithMcp: ThreadForkParams =
      hostMcp && hostMcpConfig
        ? {
            ...baseForkParams,
            config: hostMcpConfig,
            developerInstructions: hostMcp.systemInstruction
          }
        : baseForkParams

    const runForkRequest = async (client: JsonRpcStdioClient): Promise<string | null> => {
      let rawRes: unknown
      try {
        rawRes = await client.request('thread/fork', forkWithMcp, 30_000)
      } catch (err) {
        if (hostMcpConfig && isUnsupportedThreadConfigError(err)) {
          rawRes = await client.request('thread/fork', baseForkParams, 30_000)
        } else {
          throw err
        }
      }
      return extractForkedThreadId(rawRes)
    }

    const clientOptions = hostMcp
      ? {
          ...this.options.clientOptions,
          env: {
            ...this.options.clientOptions?.env,
            [PATCHBAY_HOST_MCP_TOKEN_ENV_VAR]: hostMcp.token
          }
        }
      : this.options.clientOptions

    const tempClient = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      params.cwd,
      {
        onNotification: () => {},
        onServerRequest: (rpcId, method) => {
          tempClient.respondError(rpcId, -32601, `Unsupported server request during fork: ${method}`)
        }
      },
      undefined,
      clientOptions
    )
    tempClient.start()
    this.clients.add(tempClient)
    try {
      // Invariant #4: Always pin capabilities.experimentalApi = false
      const initParams: InitializeParams = {
        clientInfo: {
          name: 'patchbay',
          title: 'Patchbay',
          version: '0.1.0'
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false
        }
      }
      await tempClient.request('initialize', initParams, 15_000)
      if (this.disposed) return null
      tempClient.notify('initialized', {})
      const forkedThreadId = await runForkRequest(tempClient)
      return forkedThreadId ? { externalSessionId: forkedThreadId } : null
    } catch {
      return null
    } finally {
      await tempClient.kill().catch(() => {})
      this.clients.delete(tempClient)
    }
  }

  private clearTurnReviewState(runtime: CodexSessionRuntime): void {
    runtime.toolAutoReviews?.clear()
    runtime.toolSnapshots?.clear()
    runtime.escalationReasonsByItemId?.clear()
    runtime.pendingStrictReviewReason = null
    runtime.fileChangePatchesByItemId?.clear()
  }

  private consumeEscalationReason(runtime: CodexSessionRuntime, itemId: string | null): string | undefined {
    if (itemId && runtime.escalationReasonsByItemId) {
      const byItem = runtime.escalationReasonsByItemId.get(itemId)
      if (byItem) {
        runtime.escalationReasonsByItemId.delete(itemId)
        return byItem
      }
    }
    if (runtime.pendingStrictReviewReason) {
      const reason = runtime.pendingStrictReviewReason
      runtime.pendingStrictReviewReason = null
      return reason
    }
    return undefined
  }

  private retireRuntime(runtime: CodexSessionRuntime, message: string): void {
    runtime.client.stopHeartbeat()
    if (runtime.subagents && runtime.subagents.size > 0) {
      if (
        !this.retiredSubagentsBySession.has(runtime.sessionId) &&
        this.retiredSubagentsBySession.size >= MAX_RETIRED_SUBAGENT_SESSIONS
      ) {
        const oldest = this.retiredSubagentsBySession.keys().next().value
        if (oldest !== undefined) this.retiredSubagentsBySession.delete(oldest)
      }
      this.retiredSubagentsBySession.set(
        runtime.sessionId,
        [...runtime.subagents.values()].map(cloneSubagentWorkItem).sort((a, b) => a.startedAt - b.startedAt)
      )
    }
    runtime.approvals.clear()
    runtime.pendingUserInputs.clear()
    runtime.activeTurnForceApproval = false
    this.clearTurnReviewState(runtime)
    if (this.sessions.get(runtime.sessionId) === runtime) this.sessions.delete(runtime.sessionId)
    this.idleReaper.delete(runtime.sessionId)
    runtime.pendingTurnReject?.(new Error(message))
    runtime.pendingTurnResolve = undefined
    runtime.pendingTurnReject = undefined
    runtime.activeTurnId = null
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedGenerations.set(sessionId, (this.closedGenerations.get(sessionId) ?? 0) + 1)
    this.pendingModes.delete(sessionId)
    const starting = this.startingClients.get(sessionId)
    if (starting) {
      this.startingClients.delete(sessionId)
      await starting.kill()
    }
    this.abortRequested.delete(sessionId)
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.retireRuntime(runtime, '会话已关闭')
    await runtime.client.kill()
    this.clients.delete(runtime.client)
  }

  /**
   * Closes all currently tracked sessions (idle or starting) without permanently marking the adapter disposed.
   * Used during hot backup restore so future turns never reuse pre-restore CLI processes or external threads.
   */
  async closeAllSessions(): Promise<void> {
    const sessionIds = new Set<string>([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])
    await Promise.allSettled([...sessionIds].map((sid) => this.closeSession(sid)))
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.idleReaper.stop()
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
    this.retiredSubagentsBySession.clear()
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) this.retireRuntime(rt, '会话已关闭')
    await Promise.all([...this.clients].map(async (client) => {
      await client.kill()
      this.clients.delete(client)
    }))
  }

  disposeAllSync(): void {
    this.disposed = true
    this.idleReaper.stop()
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
    this.retiredSubagentsBySession.clear()
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) this.retireRuntime(rt, '会话已关闭')
    for (const client of this.clients) client.killSync()
    this.clients.clear()
  }

  private handleNotification(
    runtime: CodexSessionRuntime,
    method: string,
    rawParams: unknown
  ): void {
    const params = asRecord(rawParams)

    if (method === 'thread/started') {
      const thread = asRecord(params.thread)
      const childId = typeof thread.id === 'string' ? thread.id.trim() : ''
      if (childId && childId !== runtime.threadId) {
        this.upsertTrackedSubagent(runtime, childId, {
          role: deriveCodexSubagentRole({
            nickname: thread.agentNickname,
            role: thread.agentRole,
            name: thread.name,
            threadId: childId
          }),
          typeName:
            typeof thread.agentRole === 'string' && thread.agentRole.trim()
              ? thread.agentRole.trim()
              : 'codex-subagent',
          model: typeof thread.model === 'string' && thread.model.trim() ? thread.model.trim() : undefined,
          workspace: typeof thread.cwd === 'string' && thread.cwd.trim() ? thread.cwd.trim() : undefined,
          prompt: typeof thread.preview === 'string' && thread.preview.trim() ? thread.preview.trim() : undefined,
          status: mapCodexThreadStatusToSubagentStatus(thread.status),
          rolloutPath: typeof thread.path === 'string' && thread.path.trim() ? thread.path.trim() : undefined
        })
      }
      return
    }

    if (method === 'thread/status/changed') {
      const childId = typeof params.threadId === 'string' ? params.threadId.trim() : ''
      if (childId && childId !== runtime.threadId && runtime.subagents?.has(childId)) {
        this.upsertTrackedSubagent(runtime, childId, {
          status: mapCodexThreadStatusToSubagentStatus(params.status)
        })
      }
      return
    }

    const notifThreadId =
      typeof params.threadId === 'string' && params.threadId.trim() ? params.threadId.trim() : null
    if (
      notifThreadId &&
      notifThreadId !== runtime.threadId &&
      (method === 'turn/started' ||
        method === 'turn/completed' ||
        method === 'item/agentMessage/delta' ||
        method === 'item/reasoning/textDelta' ||
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/started' ||
        method === 'item/completed' ||
        method === 'thread/tokenUsage/updated')
    ) {
      this.handleSubagentNotification(runtime, notifThreadId, method, params)
      return
    }

    switch (method) {
      case 'turn/started': {
        const turn = asRecord(params.turn)
        const turnId = typeof turn.id === 'string' ? turn.id : crypto.randomUUID()
        if (runtime.activeTurnId !== turnId) {
          runtime.activeTurnId = turnId
          runtime.toolMutations?.clear()
          this.clearTurnReviewState(runtime)
          if (this.abortRequested.has(runtime.sessionId)) void this.abortTurn(runtime.sessionId)
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'turn.started', turnId })
        }
        break
      }
      case 'item/agentMessage/delta': {
        if (typeof params.delta === 'string' && params.delta.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'text.delta',
            text: params.delta
          })
        }
        break
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        if (typeof params.delta === 'string' && params.delta.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'thinking.delta',
            text: params.delta
          })
        }
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = asRecord(params.item)
        const itemType = String(item.type ?? '')
        if (itemType === 'error') {
          // Invariant #6: non-fatal error items become warnings
          const message = String(item.message ?? item.text ?? 'Codex non-fatal item error')
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'warning', message })
          break
        }
        if (itemType === 'collabAgentToolCall') {
          const callId = typeof item.id === 'string' ? item.id : crypto.randomUUID()
          const collabTool = typeof item.tool === 'string' ? item.tool : 'spawnAgent'
          const receiverIds = Array.isArray(item.receiverThreadIds)
            ? item.receiverThreadIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : []
          const agentsStates = asRecord(item.agentsStates)
          const allAgentIds = new Set<string>([...receiverIds, ...Object.keys(agentsStates)])
          const promptText =
            typeof item.prompt === 'string' && item.prompt.trim() ? item.prompt.trim() : undefined
          const modelName =
            typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined
          const now = Date.now()
          const status: 'running' | 'done' | 'error' =
            method === 'item/started'
              ? 'running'
              : String(item.status ?? '') === 'failed'
                ? 'error'
                : 'done'

          for (const targetId of allAgentIds) {
            const stateObj = asRecord(agentsStates[targetId])
            const mappedStatus =
              typeof stateObj.status === 'string'
                ? mapCodexCollabStatus(stateObj.status)
                : collabTool === 'closeAgent' || collabTool === 'interruptAgent'
                  ? 'interrupted'
                  : status === 'error'
                    ? 'error'
                    : 'running'
            const stateMessage =
              typeof stateObj.message === 'string' && stateObj.message.trim()
                ? stateObj.message.trim()
                : undefined
            const tracked = this.upsertTrackedSubagent(runtime, targetId, {
              callId: collabTool === 'spawnAgent' ? callId : undefined,
              model: modelName,
              prompt: collabTool === 'spawnAgent' ? promptText : undefined,
              status: mappedStatus,
              finalReport: mappedStatus === 'completed' && stateMessage ? stateMessage : undefined,
              currentActivity:
                stateMessage
                  ? clampBoundedText(stateMessage.replace(/\s+/g, ' '), 100)
                  : mappedStatus === 'completed'
                    ? '已完成'
                    : collabTool === 'spawnAgent'
                      ? '已启动子 Agent'
                      : `协作操作：${collabTool}`,
              now
            })
            if (promptText && collabTool !== 'spawnAgent') {
              this.appendSubagentEntry(tracked, {
                id: `${callId}:${targetId}:input`,
                stepIndex: tracked.entries.length,
                kind: 'system',
                timestamp: now,
                status: 'done',
                title: `主 Agent 指令 (${collabTool})`,
                text: clampBoundedText(promptText, MAX_CODEX_SUBAGENT_TEXT_CHARS)
              })
            }
            if (stateMessage) {
              this.appendSubagentEntry(tracked, {
                id: `${callId}:${targetId}:state`,
                stepIndex: tracked.entries.length,
                kind: mappedStatus === 'completed' ? 'report' : mappedStatus === 'error' ? 'error' : 'system',
                timestamp: now,
                status: mappedStatus === 'error' ? 'error' : 'done',
                title: mappedStatus === 'completed' ? '子 Agent 汇报' : `状态更新 (${String(stateObj.status ?? '')})`,
                text: clampBoundedText(stateMessage, MAX_CODEX_SUBAGENT_TEXT_CHARS)
              })
            }
          }

          const argsObj: Record<string, unknown> = {
            tool: collabTool,
            ...(receiverIds.length > 0 ? { receiverThreadIds: receiverIds } : {}),
            ...(modelName ? { model: modelName } : {}),
            ...(typeof item.reasoningEffort === 'string' ? { reasoningEffort: item.reasoningEffort } : {}),
            ...(promptText ? { prompt: promptText } : {})
          }
          const argsPreview = clampBoundedText(JSON.stringify(argsObj), TOOL_ARGS_CORE_MAX_CHARS)
          const outputPreview =
            Object.keys(agentsStates).length > 0
              ? clampBoundedText(JSON.stringify(agentsStates), TOOL_OUTPUT_CORE_MAX_CHARS)
              : undefined
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'tool.call',
            callId,
            name: `collabAgentToolCall:${collabTool}`,
            argsPreview,
            outputPreview,
            status,
            mutation: { kind: 'none' }
          })
          break
        }
        if (itemType === 'subAgentActivity') {
          const callId = typeof item.id === 'string' ? item.id : crypto.randomUUID()
          const agentThreadId =
            typeof item.agentThreadId === 'string' && item.agentThreadId.trim()
              ? item.agentThreadId.trim()
              : callId
          const kind = typeof item.kind === 'string' ? item.kind : 'started'
          const agentPath = typeof item.agentPath === 'string' ? item.agentPath : undefined
          const modelName =
            typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined
          const mappedStatus: SubagentStatus =
            kind === 'completed'
              ? 'completed'
              : kind === 'interrupted'
                ? 'interrupted'
                : 'running'
          this.upsertTrackedSubagent(runtime, agentThreadId, {
            callId: kind === 'started' ? callId : undefined,
            role: deriveCodexSubagentRole({ agentPath, threadId: agentThreadId }),
            model: modelName,
            status: mappedStatus,
            currentActivity:
              kind === 'completed'
                ? '已完成'
                : kind === 'interrupted'
                  ? '已中断'
                  : kind === 'interacted'
                    ? '正在协作交互…'
                    : '已启动子 Agent'
          })
          const argsPreview = clampBoundedText(
            JSON.stringify({
              kind,
              agentThreadId,
              ...(agentPath ? { agentPath } : {}),
              ...(modelName ? { model: modelName } : {})
            }),
            TOOL_ARGS_CORE_MAX_CHARS
          )
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'tool.call',
            callId,
            name: 'subAgentActivity',
            argsPreview,
            status: method === 'item/started' ? 'running' : 'done',
            mutation: { kind: 'none' }
          })
          break
        }
        if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          const callId = typeof item.id === 'string' ? item.id : crypto.randomUUID()
          const args = item.command ?? item.changes ?? item.arguments ?? item.query ?? itemType
          const output = [item.aggregatedOutput, item.aggregated_output, item.output]
            .find((value): value is string => typeof value === 'string')
          const status: 'running' | 'done' | 'error' =
            method === 'item/started'
              ? 'running'
              : String(item.status ?? '') === 'failed'
                ? 'error'
                : 'done'
          const mutationCache = (runtime.toolMutations ??= new Map<string, ToolMutationScope>())
          const prevMutation = mutationCache.get(callId)
          const mutation = mergeToolMutationScopes(prevMutation, classifyCodexItem(item))
          mutationCache.set(callId, mutation)
          const argsPreview = clampBoundedText(
            typeof args === 'string' ? args : JSON.stringify(args),
            TOOL_ARGS_CORE_MAX_CHARS
          )
          const outputPreview =
            output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS)
          const snapshotCache = (runtime.toolSnapshots ??= new Map<string, CodexToolSnapshot>())
          snapshotCache.set(callId, {
            name: itemType,
            argsPreview,
            status,
            outputPreview
          })
          const autoReview = runtime.toolAutoReviews?.get(callId)
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'tool.call',
            callId,
            name: itemType,
            argsPreview,
            outputPreview,
            status,
            mutation,
            ...(autoReview ? { autoReview } : {})
          })
        }
        break
      }
      case 'item/autoApprovalReview/completed': {
        const parsed = extractCodexGuardianAutoReview(rawParams)
        if (!parsed) break
        if (parsed.targetItemId) {
          const autoReviews = (runtime.toolAutoReviews ??= new Map<string, ToolAutoReviewInfo>())
          autoReviews.set(parsed.targetItemId, parsed.autoReview)
          if (parsed.escalationReason) {
            const escalations = (runtime.escalationReasonsByItemId ??= new Map<string, string>())
            escalations.set(parsed.targetItemId, parsed.escalationReason)
          }
          const snapshot = runtime.toolSnapshots?.get(parsed.targetItemId)
          if (snapshot) {
            const mutation = runtime.toolMutations?.get(parsed.targetItemId)
            runtime.callbacks.onEvent(runtime.sessionId, {
              type: 'tool.call',
              callId: parsed.targetItemId,
              name: snapshot.name,
              argsPreview: snapshot.argsPreview,
              outputPreview: snapshot.outputPreview,
              status: snapshot.status,
              ...(mutation ? { mutation } : {}),
              autoReview: parsed.autoReview
            })
          }
        } else if (parsed.escalationReason) {
          runtime.pendingStrictReviewReason = parsed.escalationReason
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'warning',
            message: `Guardian 审阅提示：${parsed.escalationReason}`
          })
        }
        break
      }
      case 'autoApprovalReview/strictReviewRequired': {
        const notice = extractCodexStrictReviewNotice(rawParams)
        if (notice.itemId) {
          const escalations = (runtime.escalationReasonsByItemId ??= new Map<string, string>())
          escalations.set(notice.itemId, notice.reason)
        } else {
          runtime.pendingStrictReviewReason = notice.reason
        }
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: notice.reason
        })
        break
      }
      case 'item/fileChange/patchUpdated': {
        const extracted = extractCodexPatchPreviews(rawParams)
        if (extracted.itemId && extracted.diffPreviews.length > 0) {
          const patchCache = (runtime.fileChangePatchesByItemId ??= new Map<
            string,
            ApprovalDiffPreview[]
          >())
          if (!patchCache.has(extracted.itemId) && patchCache.size >= MAX_CACHED_PATCH_ITEMS) {
            const oldestKey = patchCache.keys().next().value
            if (oldestKey !== undefined) patchCache.delete(oldestKey)
          }
          patchCache.set(extracted.itemId, extracted.diffPreviews)
        }
        break
      }
      case 'turn/plan/updated': {
        const extracted = extractCodexPlanSteps(rawParams)
        if (extracted) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'steps.updated',
            steps: extracted.steps,
            explanation: extracted.explanation
          })
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        const notif = rawParams as ThreadTokenUsageUpdatedNotification
        const last = notif?.tokenUsage?.last
        const total = notif?.tokenUsage?.total
        const src = last ?? total
        if (src) {
          const usage: UnifiedUsage = {
            engine: 'codex',
            inputTokens: toNum(src.inputTokens),
            outputTokens: toNum(src.outputTokens),
            cachedReadTokens: toNum(src.cachedInputTokens),
            cachedWriteTokens: toNum((src as Record<string, unknown>).cacheWriteInputTokens),
            reasoningTokens: toNum(src.reasoningOutputTokens),
            totalTokens: toNum(src.totalTokens),
            contextUsed: toNum(last?.totalTokens ?? src.totalTokens) || undefined,
            contextWindow: notif.tokenUsage.modelContextWindow ?? undefined
          }
          const usageTurnId = notif.turnId || runtime.activeTurnId || ''
          if (usageTurnId) {
            runtime.turnUsageByTurnId.set(usageTurnId, usage)
          }
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'usage.updated', usage })
        }
        break
      }
      case 'account/rateLimits/updated': {
        const rateLimit = parseCodexRateLimitsPayload(params)
        if (rateLimit) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            rateLimit
          })
        }
        break
      }
      case 'thread/name/updated': {
        const title = typeof params.threadName === 'string' ? params.threadName : params.name
        if (typeof title === 'string' && title.trim()) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            title: title.trim()
          })
        }
        break
      }
      case 'serverRequest/resolved': {
        const notif = rawParams as Partial<ServerRequestResolvedNotification>
        const targetRpcId = notif?.requestId
        if (targetRpcId === undefined || targetRpcId === null) break

        let matchedApprovalId: string | null = null
        for (const [approvalId, pending] of runtime.approvals.entries()) {
          if (pending.rpcId === targetRpcId || String(pending.rpcId) === String(targetRpcId)) {
            matchedApprovalId = approvalId
            break
          }
        }
        if (matchedApprovalId) {
          runtime.approvals.delete(matchedApprovalId)
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'approval.resolved',
            requestId: matchedApprovalId,
            decision: 'deny',
            resolvedBy: 'server',
            auditReason: '该审批请求已由 Codex 服务端超时或取消，已自动清理。',
            resolvedAt: Date.now()
          })
          break
        }

        let matchedUserInputId: string | null = null
        for (const [reqId, pending] of runtime.pendingUserInputs.entries()) {
          if (pending.rpcId === targetRpcId || String(pending.rpcId) === String(targetRpcId)) {
            matchedUserInputId = reqId
            break
          }
        }
        if (matchedUserInputId) {
          runtime.pendingUserInputs.delete(matchedUserInputId)
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'questions.updated',
            questions: []
          })
        }
        break
      }
      case 'model/rerouted': {
        const warningMsg = formatCodexModelReroutedWarning(rawParams)
        if (warningMsg) {
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'warning', message: warningMsg })
        }
        break
      }
      case 'configWarning':
      case 'warning':
      case 'deprecationNotice':
      case 'guardianWarning': {
        // Invariant #6: configWarning must NEVER fail a task
        const message =
          typeof params.summary === 'string'
            ? params.summary
            : typeof params.message === 'string'
              ? params.message
              : JSON.stringify(params)
        runtime.callbacks.onEvent(runtime.sessionId, { type: 'warning', message })
        break
      }
      case 'error': {
        const errPayload = params.error && typeof params.error === 'object' ? params.error : params
        const classified = classifyCodexTurnError(errPayload)
        const willRetry = Boolean(params.willRetry)
        if (willRetry) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'warning',
            message: classified.message
          })
        } else {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'error',
            message: classified.message,
            ...(classified.code ? { code: classified.code } : {}),
            fatal: false
          })
        }
        break
      }
      case 'turn/completed': {
        const turn = asRecord(params.turn)
        const turnId =
          typeof turn.id === 'string' ? turn.id : runtime.activeTurnId ?? crypto.randomUUID()
        const stopReason = typeof turn.status === 'string' ? turn.status : 'completed'
        const completedUsage = runtime.turnUsageByTurnId.get(turnId)
        runtime.turnUsageByTurnId.delete(turnId)
        runtime.toolMutations?.clear()
        this.clearTurnReviewState(runtime)
        this.cancelPendingTurnRequests(runtime)
        runtime.activeTurnId = null
        runtime.client.stopHeartbeat()
        const resolve = runtime.pendingTurnResolve
        runtime.pendingTurnResolve = undefined
        runtime.pendingTurnReject = undefined
        try {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'turn.completed',
            turnId,
            usage: completedUsage,
            stopReason
          })
        } finally {
          resolve?.()
        }
        break
      }
      default:
        break
    }
  }

  private handleServerRequest(
    runtime: CodexSessionRuntime,
    rpcId: string | number,
    method: string,
    rawParams: unknown
  ): void {
    const params = asRecord(rawParams)

    if (method === 'item/permissions/requestApproval') {
      const parsed = formatCodexPermissionsApprovalSummary(params)
      const requestedPermissions = toGrantedPermissionProfile(params.permissions)

      if (runtime.mode === 'read-only') {
        const denyResp: PermissionsRequestApprovalResponse = { permissions: {}, scope: 'turn' }
        runtime.client.respond(rpcId, denyResp)
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: `只读模式锁已自动拦截 Codex 权限申请：${parsed.summary}`
        })
        return
      }

      if (runtime.mode === 'turbo' && !this.isApprovalForced(runtime)) {
        const allowResp: PermissionsRequestApprovalResponse = {
          permissions: requestedPermissions,
          scope: 'turn'
        }
        runtime.client.respond(rpcId, allowResp)
        return
      }

      const requestId = crypto.randomUUID()
      const itemId =
        typeof params.itemId === 'string' && params.itemId.trim() ? params.itemId.trim() : null
      const escalationReason = this.consumeEscalationReason(runtime, itemId)
      const permPaths = extractCodexPermissionApprovalPaths(params)
      runtime.approvals.set(requestId, { rpcId, method, requestedPermissions })
      // Invariant #4: Never leak raw Codex protocol JSON across adapter boundary
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'approval.request',
        requestId,
        kind: parsed.kind,
        summary: parsed.summary,
        ...(escalationReason ? { escalationReason } : {}),
        rawPayload: {
          kind: parsed.kind,
          summary: parsed.summary,
          ...(parsed.scopes.length > 0 ? { scopes: parsed.scopes } : {}),
          ...(permPaths.paths.length > 0 ? { paths: permPaths.paths } : {}),
          ...(permPaths.truncated ? { truncated: true } : {}),
          ...(parsed.kind === 'file' && permPaths.paths.length === 0 ? { targetMissing: true } : {}),
          ...(escalationReason ? { escalationReason } : {})
        }
      })
      return
    }

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'applyPatchApproval'
    ) {
      const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
      const cmdSummary = isFile ? null : formatCodexCommandApprovalSummary(params)
      const summary = isFile
        ? sanitizeStrictInlineText(params.reason ?? params.grantRoot, 320) || '允许 Codex 修改文件'
        : cmdSummary!.summary

      // Hard read-only mode lock: auto-decline write/command requests immediately
      if (runtime.mode === 'read-only') {
        const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval'
        const decision: ReviewDecision | 'decline' = isLegacy
          ? { denied: { rejection: '只读模式锁已自动拦截 Codex 权限请求' } }
          : 'decline'
        runtime.client.respond(rpcId, { decision })
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: `只读模式锁已自动拦截 Codex 权限请求：${summary}`
        })
        return
      }

      // Turbo (full-access) mode: auto-accept only when current turn is NOT forceApproval/remote locked
      if (runtime.mode === 'turbo' && !this.isApprovalForced(runtime)) {
        const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval'
        const decision: ReviewDecision | 'accept' = isLegacy ? 'approved' : 'accept'
        runtime.client.respond(rpcId, { decision })
        return
      }

      const requestId = crypto.randomUUID()
      const itemId =
        typeof params.itemId === 'string' && params.itemId.trim()
          ? params.itemId.trim()
          : typeof params.callId === 'string' && params.callId.trim()
            ? params.callId.trim()
            : null
      const escalationReason = this.consumeEscalationReason(runtime, itemId)
      let diffPreviews: ApprovalDiffPreview[] | undefined
      if (isFile) {
        const cached = itemId ? runtime.fileChangePatchesByItemId?.get(itemId) : undefined
        if (cached && cached.length > 0) {
          diffPreviews = cached
        } else {
          const inline = extractCodexPatchPreviews(params).diffPreviews
          if (inline.length > 0) diffPreviews = inline
        }
      }
      const evalCmd = isFile ? { truncated: false } : extractCodexEvalCommand(params)
      const evalFiles = isFile
        ? extractCodexFileApprovalPaths(params, diffPreviews)
        : { paths: [] as string[], truncated: false }

      runtime.approvals.set(requestId, { rpcId, method })
      // Invariant #4: Never leak raw Codex protocol JSON across adapter boundary
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'approval.request',
        requestId,
        kind: isFile ? 'file' : 'command',
        summary,
        ...(escalationReason ? { escalationReason } : {}),
        ...(diffPreviews && diffPreviews.length > 0 ? { diffPreviews } : {}),
        rawPayload: isFile
          ? {
              kind: 'file',
              summary,
              ...(evalFiles.paths.length > 0 ? { paths: evalFiles.paths } : { targetMissing: true }),
              ...(evalFiles.truncated ? { truncated: true } : {}),
              ...(escalationReason ? { escalationReason } : {}),
              ...(diffPreviews && diffPreviews.length > 0 ? { diffCount: diffPreviews.length } : {})
            }
          : {
              kind: 'command',
              summary,
              ...(evalCmd.command ? { command: evalCmd.command } : { targetMissing: true }),
              ...(evalCmd.truncated ? { truncated: true } : {}),
              ...(cmdSummary?.actionKind ? { actionKind: cmdSummary.actionKind } : {}),
              ...(cmdSummary?.networkHost ? { networkHost: cmdSummary.networkHost } : {}),
              ...(escalationReason ? { escalationReason } : {})
            }
      })
      return
    }

    // Passive defensive compatibility for EXPERIMENTAL item/tool/requestUserInput
    // while strictly keeping capabilities.experimentalApi = false (Invariant #4).
    if (method === 'item/tool/requestUserInput') {
      const extracted = extractCodexUserInputQuestions(rawParams)
      if (extracted.questions.length === 0) {
        const emptyResp: ToolRequestUserInputResponse = { answers: {} }
        runtime.client.respond(rpcId, emptyResp)
        return
      }
      const requestId = crypto.randomUUID()
      runtime.pendingUserInputs.set(requestId, {
        rpcId,
        questionIds: extracted.questionIds,
        optionLabelMap: extracted.optionLabelMap
      })
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'questions.updated',
        requestId,
        questions: extracted.questions
      })
      return
    }

    runtime.client.respondError(rpcId, -32601, `Unsupported server request: ${method}`)
  }

  private async fetchAvailableModels(runtime: CodexSessionRuntime): Promise<void> {
    try {
      const res = await runtime.client.request('model/list', { includeHidden: false }, 10_000)
      if (this.sessions.get(runtime.sessionId) !== runtime) return
      const models = parseCodexModelListResult(res)
      if (models.length > 0) {
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'session.meta',
          models
        })
      }
    } catch {
      // Best-effort discovery: older/custom servers or test mocks may not implement model/list
    }
  }
}
