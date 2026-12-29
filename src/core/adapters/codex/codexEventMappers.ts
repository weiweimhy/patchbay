import { asRecord } from '@shared/runtimeGuards'
import { clampBoundedText } from '../../utils/OutputRingBuffer'
import type {
  AgentQuestionItem,
  AgentStepItem,
  AgentStepStatus,
  ApprovalDiffPreview,
  ReasoningSummaryLevel,
  ToolAutoReviewInfo,
  UnifiedErrorCode,
  UnifiedMode
} from '@shared/events'
import {
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  type HostMcpEndpoint
} from '../../mcp/PatchbayHostMcpServer'
import type {
  StagedAttachment,
  SubagentStatus,
  SubagentTimelineEntry,
  SubagentUsageSummary,
  SubagentWorkItem
} from '@shared/types'
import type { JsonValue } from './generated/serde_json/JsonValue'
import type { AskForApproval } from './generated/v2/AskForApproval'
import type { GrantedPermissionProfile } from './generated/v2/GrantedPermissionProfile'
import type { ModelReroutedNotification } from './generated/v2/ModelReroutedNotification'
import type { PermissionsRequestApprovalParams } from './generated/v2/PermissionsRequestApprovalParams'
import type { SandboxMode } from './generated/v2/SandboxMode'
import type { SandboxPolicy } from './generated/v2/SandboxPolicy'
import type { TurnPlanUpdatedNotification } from './generated/v2/TurnPlanUpdatedNotification'
import type { UserInput } from './generated/v2/UserInput'

export interface TrackedCodexSubagent {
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

const MAX_CODEX_SUBAGENT_PROMPT_PREVIEW_CHARS = 240

export function mapCodexCollabStatus(raw: unknown): SubagentStatus {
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

export function mapCodexThreadStatusToSubagentStatus(raw: unknown): SubagentStatus {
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

export function deriveCodexSubagentRole(input: {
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

export function cloneSubagentWorkItem(tracked: TrackedCodexSubagent): SubagentWorkItem {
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

const MAX_GUARDIAN_REASON_CHARS = 240
const MAX_APPROVAL_DIFF_PREVIEWS = 8
const MAX_APPROVAL_DIFF_CHARS_PER_HUNK = 1600
const MAX_APPROVAL_DIFF_TOTAL_CHARS = 6000
const MAX_APPROVAL_DIFF_PATH_CHARS = 240

function truncateStrict(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

export function sanitizeStrictInlineText(raw: unknown, maxChars = MAX_GUARDIAN_REASON_CHARS): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? truncateStrict(cleaned, maxChars) : ''
}

function sanitizeStrictDiffText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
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

const MAX_EXTRACTED_DIFF_PATHS = 256
const MAX_DIFF_PARSE_CHARS = 2 * 1024 * 1024

function decodeGitCQuotedString(quoted: string): string {
  const inner = quoted.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch !== '\\' || i + 1 >= inner.length) {
      const encoded = Buffer.from(ch, 'utf8')
      for (const b of encoded) bytes.push(b)
      continue
    }
    const next = inner[i + 1]!
    if (next >= '0' && next <= '7') {
      let oct = next
      let consumed = 1
      while (consumed < 3 && i + 1 + consumed < inner.length) {
        const d = inner[i + 1 + consumed]!
        if (d < '0' || d > '7') break
        oct += d
        consumed++
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff)
      i += consumed
      continue
    }
    const simpleEscapes: Record<string, number> = {
      a: 0x07,
      b: 0x08,
      f: 0x0c,
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      v: 0x0b,
      '\\': 0x5c,
      '"': 0x22
    }
    if (next in simpleEscapes) {
      bytes.push(simpleEscapes[next]!)
    } else {
      const encoded = Buffer.from(next, 'utf8')
      for (const b of encoded) bytes.push(b)
    }
    i++
  }
  return Buffer.from(bytes).toString('utf8')
}

function normalizeUnifiedDiffHeaderPath(rawToken: string, stripAbPrefix: boolean): string | null {
  let token = rawToken.trim()
  if (!token) return null
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    token = decodeGitCQuotedString(token)
  }
  token = token.replace(/\\/g, '/')
  if (token === '/dev/null' || token === 'dev/null') return null
  if (stripAbPrefix && (token.startsWith('a/') || token.startsWith('b/'))) {
    token = token.slice(2)
  }
  if (/^\/[A-Za-z]:\//.test(token)) {
    token = token.slice(1)
  }
  const trimmed = token.trim()
  return trimmed || null
}

function parseDiffGitHeaderPaths(rest: string): string[] {
  const trimmed = rest.trim()
  if (!trimmed) return []
  const rawTokens: string[] = []
  let idx = 0
  while (idx < trimmed.length && rawTokens.length < 2) {
    while (idx < trimmed.length && trimmed[idx] === ' ') idx++
    if (idx >= trimmed.length) break
    if (trimmed[idx] === '"') {
      let end = idx + 1
      while (end < trimmed.length) {
        if (trimmed[end] === '\\' && end + 1 < trimmed.length) {
          end += 2
          continue
        }
        if (trimmed[end] === '"') {
          end++
          break
        }
        end++
      }
      rawTokens.push(trimmed.slice(idx, end))
      idx = end
      continue
    }
    // Unquoted `diff --git a/foo bar.ts b/foo bar.ts`: split on ` b/` when unambiguous.
    if (rawTokens.length === 0) {
      const bSep = trimmed.indexOf(' b/', idx)
      if (bSep > idx) {
        rawTokens.push(trimmed.slice(idx, bSep))
        rawTokens.push(trimmed.slice(bSep + 1))
        break
      }
    }
    const nextSpace = trimmed.indexOf(' ', idx)
    if (nextSpace < 0) {
      rawTokens.push(trimmed.slice(idx))
      break
    }
    rawTokens.push(trimmed.slice(idx, nextSpace))
    idx = nextSpace + 1
  }
  const out: string[] = []
  for (const tok of rawTokens) {
    const norm = normalizeUnifiedDiffHeaderPath(tok, true)
    if (norm) out.push(norm)
  }
  return out
}

/**
 * Extracts normalized file paths from a Codex `turn/diff/updated` unified diff payload.
 * Tracks unified diff hunk line counters so added/removed source code lines inside hunks
 * (e.g. `---` / `+++` / `diff --git` literals) are never mistaken for file headers.
 */
export function extractCodexTurnDiffPaths(rawDiff: unknown): string[] {
  if (typeof rawDiff !== 'string' || !rawDiff.trim()) return []
  const text = rawDiff.length > MAX_DIFF_PARSE_CHARS ? rawDiff.slice(0, MAX_DIFF_PARSE_CHARS) : rawDiff
  const lines = text.split(/\r?\n/)
  const paths: string[] = []
  const seen = new Set<string>()
  const pushPath = (candidate: string | null) => {
    if (!candidate || seen.has(candidate) || paths.length >= MAX_EXTRACTED_DIFF_PATHS) return
    seen.add(candidate)
    paths.push(candidate)
  }

  let inHunk = false
  let oldRemaining = 0
  let newRemaining = 0

  for (let i = 0; i < lines.length; i++) {
    if (paths.length >= MAX_EXTRACTED_DIFF_PATHS) break
    const line = lines[i]!

    if (inHunk) {
      if (line.startsWith('diff --git ')) {
        inHunk = false
        oldRemaining = 0
        newRemaining = 0
      } else {
        const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
        if (hunkHeader) {
          oldRemaining = hunkHeader[2] !== undefined ? Number.parseInt(hunkHeader[2], 10) : 1
          newRemaining = hunkHeader[4] !== undefined ? Number.parseInt(hunkHeader[4], 10) : 1
          inHunk = oldRemaining > 0 || newRemaining > 0
          continue
        }
        const prefix = line[0]
        if (prefix === ' ') {
          oldRemaining--
          newRemaining--
        } else if (prefix === '-') {
          oldRemaining--
        } else if (prefix === '+') {
          newRemaining--
        } else if (prefix === '\\') {
          // "\ No newline at end of file" does not decrement line counters
        } else {
          inHunk = false
          oldRemaining = 0
          newRemaining = 0
        }
        if (inHunk) {
          if (oldRemaining <= 0 && newRemaining <= 0) {
            inHunk = false
          }
          continue
        }
      }
    }

    if (line.startsWith('diff --git ')) {
      for (const p of parseDiffGitHeaderPaths(line.slice(11))) {
        pushPath(p)
      }
      continue
    }

    const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunkHeader) {
      oldRemaining = hunkHeader[2] !== undefined ? Number.parseInt(hunkHeader[2], 10) : 1
      newRemaining = hunkHeader[4] !== undefined ? Number.parseInt(hunkHeader[4], 10) : 1
      inHunk = oldRemaining > 0 || newRemaining > 0
      continue
    }

    if (line.startsWith('rename from ')) {
      pushPath(normalizeUnifiedDiffHeaderPath(line.slice(12), false))
      continue
    }
    if (line.startsWith('rename to ')) {
      pushPath(normalizeUnifiedDiffHeaderPath(line.slice(10), false))
      continue
    }
    if (line.startsWith('copy from ')) {
      pushPath(normalizeUnifiedDiffHeaderPath(line.slice(10), false))
      continue
    }
    if (line.startsWith('copy to ')) {
      pushPath(normalizeUnifiedDiffHeaderPath(line.slice(8), false))
      continue
    }

    if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const middle = line.slice('Binary files '.length, -' differ'.length)
      const sep = middle.indexOf(' and ')
      if (sep > 0) {
        pushPath(normalizeUnifiedDiffHeaderPath(middle.slice(0, sep), true))
        pushPath(normalizeUnifiedDiffHeaderPath(middle.slice(sep + 5), true))
      }
      continue
    }

    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const raw = line.slice(4)
      const tabIdx = raw.indexOf('\t')
      const pathPart = tabIdx >= 0 ? raw.slice(0, tabIdx) : raw
      pushPath(normalizeUnifiedDiffHeaderPath(pathPart, true))
    }
  }

  return paths
}

/**
 * Extracts all target file paths from Codex `item/fileChange/patchUpdated` or legacy patch payloads.
 */
export function extractCodexPatchPaths(rawParams: unknown): string[] {
  const params = asRecord(rawParams)
  const paths: string[] = []
  const seen = new Set<string>()
  const add = (val: unknown) => {
    if (typeof val !== 'string') return
    const cleaned = val.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
    const normalized = /^\/[A-Za-z]:\//.test(cleaned) ? cleaned.slice(1) : cleaned
    if (!normalized || seen.has(normalized) || paths.length >= MAX_EXTRACTED_DIFF_PATHS) return
    seen.add(normalized)
    paths.push(normalized)
  }

  if (Array.isArray(params.changes)) {
    for (const entry of params.changes) {
      const rec = asRecord(entry)
      add(rec.path ?? rec.filePath ?? rec.file_path)
      const kindRec = asRecord(rec.kind)
      add(kindRec.move_path ?? kindRec.movePath ?? rec.newPath)
    }
  } else if (params.fileChanges && typeof params.fileChanges === 'object' && !Array.isArray(params.fileChanges)) {
    for (const [filePath, rawChange] of Object.entries(params.fileChanges as Record<string, unknown>)) {
      add(filePath)
      const rec = asRecord(rawChange)
      add(rec.move_path ?? rec.movePath ?? rec.newPath)
      const kindRec = asRecord(rec.kind)
      add(kindRec.move_path ?? kindRec.movePath)
    }
  }

  return paths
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

export function extractCodexEvalCommand(params: Record<string, unknown>): {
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

export function extractCodexFileApprovalPaths(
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

export function extractCodexPermissionApprovalPaths(params: Record<string, unknown>): {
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
    case 'gatewaySpendLimitExceeded':
      return {
        code: 'spend-limit',
        message: appendDetail('当前网关已达到消费限额，请联系管理员或调整网关预算后重试。')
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

export function buildCodexApprovalResponse(
  method: string,
  decision: 'allow' | 'deny',
  requestedPermissions?: GrantedPermissionProfile,
  denyReason = '审批已拒绝或处于只读模式锁'
): unknown {
  if (method === 'item/permissions/requestApproval') {
    return { permissions: decision === 'allow' ? (requestedPermissions ?? {}) : {}, scope: 'turn' }
  }
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    return {
      decision: decision === 'allow' ? 'approved' : { denied: { rejection: denyReason } }
    }
  }
  return { decision: decision === 'allow' ? 'accept' : 'decline' }
}

export function buildCodexUserInputResponse(
  questionIds: readonly string[],
  optionLabelMap: ReadonlyMap<string, string>,
  rawAnswers?: Record<string, string[]>
): { answers: Record<string, { answers: string[] }> } {
  const safeAnswers = rawAnswers && typeof rawAnswers === 'object' ? rawAnswers : {}
  const formatted: { answers: Record<string, { answers: string[] }> } = { answers: {} }
  for (const qId of questionIds) {
    const rawVals = Array.isArray(safeAnswers[qId]) ? safeAnswers[qId] : []
    formatted.answers[qId] = {
      answers: rawVals
        .filter((v): v is string => typeof v === 'string')
        .map((v) => optionLabelMap.get(`${qId}::${v}`) ?? v)
        .map((v) => v.trim())
        .filter(Boolean)
    }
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
  return formatted
}

export function buildAbortedCodexServerResponse(
  method: string,
  rawParams: unknown
): { handled: boolean; response?: unknown } {
  if (
    method === 'item/permissions/requestApproval' ||
    method === 'item/commandExecution/requestApproval' ||
    method === 'item/fileChange/requestApproval' ||
    method === 'execCommandApproval' ||
    method === 'applyPatchApproval'
  ) {
    return {
      handled: true,
      response: buildCodexApprovalResponse(method, 'deny', undefined, '回合已中止，自动拒绝权限请求')
    }
  }
  if (method === 'item/tool/requestUserInput') {
    const extracted = extractCodexUserInputQuestions(rawParams)
    return {
      handled: true,
      response: buildCodexUserInputResponse(extracted.questionIds, new Map())
    }
  }
  return { handled: false }
}
