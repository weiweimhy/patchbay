import crypto from 'node:crypto'
import fs from 'node:fs'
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
  RateLimitInfo,
  RateLimitWindow,
  ToolAutoReviewInfo,
  ToolMutationScope,
  UnifiedErrorCode,
  UnifiedMode,
  UnifiedUsage
} from '@shared/events'
import { resolveAdapterModelAndEffort } from '@shared/modelSpec'
import { classifyAgyToolCall, mergeToolMutationScopes } from '../../diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_ALL_TOOLS,
  PATCHBAY_HOST_MCP_MUTATING_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  PATCHBAY_HOST_MCP_SERVER_NAME,
  type HostMcpEndpoint
} from '../../mcp/PatchbayHostMcpServer'
import type { StagedAttachment } from '@shared/types'
import { JsonRpcError, JsonRpcStdioClient, type StdioAdapterOptions } from '../JsonRpcStdioClient'
import type {
  AgentAdapterCallbacks,
  AgentForkSessionParams,
  AgentForkSessionResult,
  AgentPromptParams,
  AgentStartSessionParams,
  IAgentAdapter
} from '../types'

interface PendingAgyApproval {
  rpcId: string | number
  allowOptionId: string | null
  denyOptionId: string | null
}

export interface AgyAcpAdapterOptions extends StdioAdapterOptions {
  resolveHostMcp?: (sessionId: string) => Promise<HostMcpEndpoint | null>
  isApprovalForced?: (sessionId: string) => boolean
}

export interface AgyThoughtLevelConfig {
  configId: string
  options: string[]
  currentValue?: string
}

interface AgySessionRuntime {
  terminalErrorEmitted: boolean
  hasActiveTurn: boolean
  activeTurnForceApproval?: boolean
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  externalSessionId: string
  mode: UnifiedMode
  turboProcess: boolean
  hostMcpAttached: boolean
  availableModes: string[]
  availableModels: ModelOption[]
  supportsImagePrompt: boolean
  supportsAutoReview: boolean
  supportsNativeFork: boolean
  confirmedModel: string | null
  thoughtLevelConfig: AgyThoughtLevelConfig | null
  confirmedThoughtLevel: string | null
  latestContextUsed?: number
  latestContextWindow?: number
  lastStepsSignature?: string
  lastFocusText?: string
  lastQuestionsSignature?: string
  seenQuestionToolCallIds?: Set<string>
  activeTurnQuestionToolCallIds?: Set<string>
  toolMutations?: Map<string, ToolMutationScope>
  toolAutoReviews?: Map<string, ToolAutoReviewInfo>
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingAgyApproval>
}

const MAX_ACP_IMAGE_BYTES = 15 * 1024 * 1024
const MAX_AUTO_REVIEW_REASON_CHARS = 320
const MAX_APPROVAL_DIFF_PREVIEWS = 8
const MAX_APPROVAL_DIFF_CHARS_PER_HUNK = 1600
const MAX_APPROVAL_DIFF_TOTAL_CHARS = 6000
const MAX_APPROVAL_DIFF_PATH_CHARS = 260
const MAX_APPROVAL_EVAL_COMMAND_CHARS = 8192
const MAX_APPROVAL_EVAL_PATHS = 64
const MAX_APPROVAL_EVAL_PATH_CHARS = 2048

function extractAgyApprovalTargets(
  toolCall: Record<string, unknown>,
  diffPreviews?: readonly ApprovalDiffPreview[]
): { command?: string; paths: string[]; truncated: boolean } {
  const rawInput = parseMaybeJsonObject(toolCall.rawInput ?? toolCall.args)
  let command: string | undefined
  let truncated = false

  for (const key of ['CommandLine', 'command', 'cmd', 'script', 'argv', 'shellCommand'] as const) {
    const val = rawInput[key]
    let text = ''
    if (typeof val === 'string') {
      text = val.trim()
    } else if (Array.isArray(val)) {
      text = val
        .filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
        .map((item) => String(item).trim())
        .filter(Boolean)
        .join(' ')
    }
    if (text) {
      if (text.length > MAX_APPROVAL_EVAL_COMMAND_CHARS) {
        command = text.slice(0, MAX_APPROVAL_EVAL_COMMAND_CHARS)
        truncated = true
      } else {
        command = text
      }
      break
    }
  }

  const paths: string[] = []
  const seen = new Set<string>()
  const pushPath = (val: unknown): void => {
    if (typeof val !== 'string') return
    const trimmed = val.trim()
    if (!trimmed) return
    if (trimmed.length > MAX_APPROVAL_EVAL_PATH_CHARS) {
      truncated = true
      const bounded = trimmed.slice(0, MAX_APPROVAL_EVAL_PATH_CHARS)
      if (!seen.has(bounded) && paths.length < MAX_APPROVAL_EVAL_PATHS) {
        seen.add(bounded)
        paths.push(bounded)
      }
      return
    }
    if (seen.has(trimmed)) return
    if (paths.length >= MAX_APPROVAL_EVAL_PATHS) {
      truncated = true
      return
    }
    seen.add(trimmed)
    paths.push(trimmed)
  }

  if (diffPreviews) {
    for (const preview of diffPreviews) {
      pushPath(preview.path)
    }
  }
  for (const key of [
    'TargetFile',
    'targetFile',
    'TargetPath',
    'targetPath',
    'path',
    'Path',
    'filePath',
    'file_path',
    'file',
    'destination',
    'dest',
    'uri'
  ] as const) {
    pushPath(rawInput[key])
  }
  for (const listKey of ['paths', 'files'] as const) {
    const list = rawInput[listKey]
    if (Array.isArray(list)) {
      for (const item of list) pushPath(item)
    }
  }
  pushPath(toolCall.path)
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      const rec = asRecord(loc)
      pushPath(rec.path ?? rec.uri)
    }
  }

  return {
    ...(command ? { command } : {}),
    paths,
    truncated
  }
}

function isCapabilityFlagEnabled(raw: unknown): boolean {
  if (raw === true) return true
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>
    return rec.enabled !== false
  }
  return false
}

export function extractAgyImagePromptCapability(initResult: Record<string, unknown>): boolean {
  const agentCaps = asRecord(initResult.agentCapabilities ?? initResult.agent_capabilities)
  const promptCaps = asRecord(agentCaps.promptCapabilities ?? agentCaps.prompt_capabilities)
  return promptCaps.image === true
}

export function extractAgyHttpMcpCapability(initResult: Record<string, unknown>): boolean {
  const agentCaps = asRecord(initResult.agentCapabilities ?? initResult.agent_capabilities)
  const mcpCaps = asRecord(agentCaps.mcpCapabilities ?? agentCaps.mcp_capabilities)
  return mcpCaps.http === true
}

export function extractAgySystemPromptAppendCapability(initResult: Record<string, unknown>): boolean {
  const agentCaps = asRecord(initResult.agentCapabilities ?? initResult.agent_capabilities)
  const meta = asRecord(agentCaps._meta)
  const agyMeta = asRecord(meta.antigravity)
  const sp = asRecord(agyMeta.systemPrompt ?? agyMeta.system_prompt)
  return sp.append === true
}

export function extractAgyAutoReviewCapability(initResult: Record<string, unknown>): boolean {
  const agentCaps = asRecord(initResult.agentCapabilities ?? initResult.agent_capabilities)
  const meta = asRecord(agentCaps._meta)
  const agyMeta = asRecord(meta.antigravity)
  return isCapabilityFlagEnabled(agyMeta.autoReview ?? agyMeta.auto_review)
}

export function extractAgyNativeForkCapability(initResult: Record<string, unknown>): boolean {
  const agentCaps = asRecord(initResult.agentCapabilities ?? initResult.agent_capabilities)
  const sessionCaps = asRecord(
    agentCaps.sessionCapabilities ??
      agentCaps.session_capabilities ??
      initResult.sessionCapabilities ??
      initResult.session_capabilities
  )
  return isCapabilityFlagEnabled(sessionCaps.fork)
}

function truncateStrict(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars))
  return `${text.slice(0, maxChars - 1)}…`
}

function sanitizeBriefText(raw: string, maxChars: number): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{16,})\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateStrict(cleaned, maxChars)
}

function sanitizeMultilineText(raw: string, maxChars: number): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trimEnd()
  return truncateStrict(cleaned, maxChars)
}

function normalizeAutoReviewDecision(raw: unknown): ToolAutoReviewInfo['decision'] | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase().replace(/[\s_]+/g, '-')
  switch (normalized) {
    case 'auto-approved':
    case 'autoapproved':
    case 'approved':
    case 'approve':
    case 'allow':
    case 'allowed':
    case 'auto-allow':
    case 'auto-allowed':
    case 'pass':
    case 'passed':
      return 'auto-approved'
    case 'escalated':
    case 'escalate':
    case 'ask':
    case 'prompt':
    case 'review':
    case 'manual':
    case 'require-approval':
    case 'requires-approval':
    case 'needs-approval':
      return 'escalated'
    case 'denied':
    case 'deny':
    case 'rejected':
    case 'reject':
    case 'blocked':
    case 'block':
    case 'auto-denied':
      return 'denied'
    default:
      return null
  }
}

export function extractAgyAutoReview(payload: Record<string, unknown>): ToolAutoReviewInfo | undefined {
  const meta = asRecord(payload._meta)
  const agyMeta = asRecord(meta.antigravity)
  const metadata = asRecord(payload.metadata)
  const toolCall = asRecord(payload.toolCall)
  const toolCallMeta = asRecord(toolCall._meta)
  const toolCallAgyMeta = asRecord(toolCallMeta.antigravity)

  const candidates = [
    payload.autoReview,
    payload.auto_review,
    agyMeta.autoReview,
    agyMeta.auto_review,
    meta.autoReview,
    meta.auto_review,
    metadata.autoReview,
    metadata.auto_review,
    toolCall.autoReview,
    toolCall.auto_review,
    toolCallAgyMeta.autoReview,
    toolCallAgyMeta.auto_review,
    toolCallMeta.autoReview,
    toolCallMeta.auto_review
  ]

  for (const candidate of candidates) {
    if (!candidate) continue
    if (typeof candidate === 'string') {
      const decision = normalizeAutoReviewDecision(candidate)
      if (decision) return { decision }
      continue
    }
    const rec = asRecord(candidate)
    const decision = normalizeAutoReviewDecision(
      rec.decision ?? rec.status ?? rec.verdict ?? rec.outcome ?? rec.action
    )
    if (!decision) continue
    const rawReason =
      toNonEmptyString(rec.reason) ??
      toNonEmptyString(rec.explanation) ??
      toNonEmptyString(rec.rationale) ??
      toNonEmptyString(rec.summary) ??
      toNonEmptyString(rec.message)
    const reason = rawReason ? sanitizeBriefText(rawReason, MAX_AUTO_REVIEW_REASON_CHARS) : undefined
    return reason ? { decision, reason } : { decision }
  }
  return undefined
}

export function extractAgyEscalationReason(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  autoReview?: ToolAutoReviewInfo
): string | undefined {
  if (autoReview?.reason) return autoReview.reason
  const paramsMeta = asRecord(params._meta)
  const paramsAgyMeta = asRecord(paramsMeta.antigravity)
  const toolMeta = asRecord(toolCall._meta)
  const toolAgyMeta = asRecord(toolMeta.antigravity)
  const raw =
    toNonEmptyString(params.escalationReason) ??
    toNonEmptyString(params.escalation_reason) ??
    toNonEmptyString(paramsAgyMeta.escalationReason) ??
    toNonEmptyString(paramsAgyMeta.escalation_reason) ??
    toNonEmptyString(toolCall.escalationReason) ??
    toNonEmptyString(toolCall.escalation_reason) ??
    toNonEmptyString(toolAgyMeta.escalationReason) ??
    toNonEmptyString(toolAgyMeta.escalation_reason) ??
    toNonEmptyString(params.reason) ??
    toNonEmptyString(toolCall.reason)
  return raw ? sanitizeBriefText(raw, MAX_AUTO_REVIEW_REASON_CHARS) : undefined
}

function buildUnifiedSnippetFromTexts(
  oldText: string | undefined,
  newText: string | undefined,
  headerHint?: string
): string {
  const lines: string[] = []
  if (headerHint) lines.push(headerHint)
  if (oldText !== undefined && oldText.length > 0) {
    for (const line of oldText.replace(/\r\n/g, '\n').split('\n')) {
      lines.push(`- ${line}`)
    }
  }
  if (newText !== undefined && newText.length > 0) {
    for (const line of newText.replace(/\r\n/g, '\n').split('\n')) {
      lines.push(`+ ${line}`)
    }
  }
  return lines.join('\n')
}

function formatRangeHeader(rec: Record<string, unknown>): string | undefined {
  const start =
    typeof rec.StartLine === 'number'
      ? rec.StartLine
      : typeof rec.startLine === 'number'
        ? rec.startLine
        : typeof rec.start_line === 'number'
          ? rec.start_line
          : null
  const end =
    typeof rec.EndLine === 'number'
      ? rec.EndLine
      : typeof rec.endLine === 'number'
        ? rec.endLine
        : typeof rec.end_line === 'number'
          ? rec.end_line
          : null
  if (start !== null && end !== null) return `@@ L${start}-L${end} @@`
  if (start !== null) return `@@ L${start} @@`
  return undefined
}

export function extractAgyApprovalDiffPreviews(
  params: Record<string, unknown>
): ApprovalDiffPreview[] | undefined {
  const toolCall = asRecord(params.toolCall)
  const paramsMeta = asRecord(params._meta)
  const paramsAgyMeta = asRecord(paramsMeta.antigravity)
  const toolMeta = asRecord(toolCall._meta)
  const toolAgyMeta = asRecord(toolMeta.antigravity)
  const rawInput = parseMaybeJsonObject(toolCall.rawInput ?? toolCall.args)

  const defaultPath =
    toNonEmptyString(rawInput.TargetFile) ??
    toNonEmptyString(rawInput.targetFile) ??
    toNonEmptyString(rawInput.path) ??
    toNonEmptyString(rawInput.filePath) ??
    toNonEmptyString(rawInput.file_path) ??
    toNonEmptyString(toolCall.path)

  const collected: ApprovalDiffPreview[] = []
  let totalChars = 0

  const pushPreview = (rawPath: string | undefined, rawDiff: string | undefined): void => {
    if (!rawDiff || !rawDiff.trim()) return
    if (collected.length >= MAX_APPROVAL_DIFF_PREVIEWS) return
    const remainingBudget = MAX_APPROVAL_DIFF_TOTAL_CHARS - totalChars
    if (remainingBudget <= 32) return
    const perHunkCap = Math.min(MAX_APPROVAL_DIFF_CHARS_PER_HUNK, remainingBudget)
    const boundedDiff = sanitizeMultilineText(rawDiff, perHunkCap)
    if (!boundedDiff.trim()) return
    const cleanPath = rawPath
      ? sanitizeBriefText(rawPath, MAX_APPROVAL_DIFF_PATH_CHARS)
      : undefined
    collected.push(cleanPath ? { path: cleanPath, diff: boundedDiff } : { diff: boundedDiff })
    totalChars += boundedDiff.length
  }

  const consumePreviewList = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      if (collected.length >= MAX_APPROVAL_DIFF_PREVIEWS) break
      const rec = asRecord(entry)
      const entryPath =
        toNonEmptyString(rec.path) ??
        toNonEmptyString(rec.filePath) ??
        toNonEmptyString(rec.file_path) ??
        defaultPath
      const directDiff =
        toNonEmptyString(rec.diff) ??
        toNonEmptyString(rec.patch) ??
        toNonEmptyString(rec.unifiedDiff) ??
        toNonEmptyString(rec.unified_diff)
      if (directDiff) {
        pushPreview(entryPath, directDiff)
        continue
      }
      const oldText =
        typeof rec.oldText === 'string'
          ? rec.oldText
          : typeof rec.old_text === 'string'
            ? rec.old_text
            : typeof rec.old_string === 'string'
              ? rec.old_string
              : typeof rec.TargetContent === 'string'
                ? rec.TargetContent
                : typeof rec.targetContent === 'string'
                  ? rec.targetContent
                  : undefined
      const newText =
        typeof rec.newText === 'string'
          ? rec.newText
          : typeof rec.new_text === 'string'
            ? rec.new_text
            : typeof rec.new_string === 'string'
              ? rec.new_string
              : typeof rec.ReplacementContent === 'string'
                ? rec.ReplacementContent
                : typeof rec.replacementContent === 'string'
                  ? rec.replacementContent
                  : undefined
      if (oldText !== undefined || newText !== undefined) {
        pushPreview(entryPath, buildUnifiedSnippetFromTexts(oldText, newText, formatRangeHeader(rec)))
      }
    }
  }

  // 1. Explicit diffPreviews / diffs arrays on params, toolCall, or antigravity _meta
  consumePreviewList(params.diffPreviews ?? params.diff_previews)
  consumePreviewList(toolCall.diffPreviews ?? toolCall.diff_previews)
  consumePreviewList(paramsAgyMeta.diffPreviews ?? paramsAgyMeta.diff_previews)
  consumePreviewList(toolAgyMeta.diffPreviews ?? toolAgyMeta.diff_previews)

  // 2. Standard ACP toolCall.content entries of type "diff"
  if (Array.isArray(toolCall.content)) {
    const diffContentItems = toolCall.content.filter((item) => {
      const rec = asRecord(item)
      return rec.type === 'diff'
    })
    consumePreviewList(diffContentItems)
  }

  // 3. Multi-hunk or single-hunk structured edit payloads in rawInput
  if (collected.length === 0) {
    const chunkList =
      rawInput.ReplacementChunks ??
      rawInput.replacementChunks ??
      rawInput.edits ??
      rawInput.chunks ??
      rawInput.hunks
    if (Array.isArray(chunkList) && chunkList.length > 0) {
      consumePreviewList(chunkList)
    } else {
      const singleOld =
        typeof rawInput.TargetContent === 'string'
          ? rawInput.TargetContent
          : typeof rawInput.old_string === 'string'
            ? rawInput.old_string
            : typeof rawInput.oldText === 'string'
              ? rawInput.oldText
              : undefined
      const singleNew =
        typeof rawInput.ReplacementContent === 'string'
          ? rawInput.ReplacementContent
          : typeof rawInput.new_string === 'string'
            ? rawInput.new_string
            : typeof rawInput.newText === 'string'
              ? rawInput.newText
              : undefined
      if (singleOld !== undefined || singleNew !== undefined) {
        pushPreview(
          defaultPath,
          buildUnifiedSnippetFromTexts(singleOld, singleNew, formatRangeHeader(rawInput))
        )
      }
    }
  }

  return collected.length > 0 ? collected : undefined
}

const THOUGHT_CONFIG_KEYS = new Set([
  'thought_level',
  'thoughtlevel',
  'effort',
  'reasoning_effort',
  'reasoningeffort',
  'thinking_level',
  'thinkinglevel',
  'thinking_budget',
  'thinkingbudget'
])

function extractAgyToolCallContentText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed) parts.push(trimmed)
      continue
    }
    const rec = asRecord(item)
    if (typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim())
      continue
    }
    const nested = asRecord(rec.content)
    if (typeof nested.text === 'string' && nested.text.trim()) {
      parts.push(nested.text.trim())
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function collectConfigOptionValues(rawOptions: unknown, out: string[]): void {
  if (!Array.isArray(rawOptions)) return
  for (const item of rawOptions) {
    if (typeof item === 'string') {
      const v = item.trim()
      if (v && !out.includes(v)) out.push(v)
      continue
    }
    const rec = asRecord(item)
    if (Array.isArray(rec.options)) {
      collectConfigOptionValues(rec.options, out)
      continue
    }
    const value = toNonEmptyString(rec.value) ?? toNonEmptyString(rec.id)
    if (value && !out.includes(value)) {
      out.push(value)
    }
  }
}

export function extractAgyThoughtLevelConfig(
  payload: Record<string, unknown>
): AgyThoughtLevelConfig | null {
  const sessionObj = asRecord(payload.session)
  const rawList =
    (Array.isArray(payload.configOptions) && payload.configOptions) ||
    (Array.isArray(payload.config_options) && payload.config_options) ||
    (Array.isArray(sessionObj.configOptions) && sessionObj.configOptions) ||
    (Array.isArray(sessionObj.config_options) && sessionObj.config_options) ||
    null
  if (!rawList) return null

  for (const item of rawList) {
    const rec = asRecord(item)
    const id = toNonEmptyString(rec.id) ?? toNonEmptyString(rec.configId) ?? toNonEmptyString(rec.config_id)
    const category = toNonEmptyString(rec.category)
    const idKey = id?.toLowerCase().replace(/-/g, '_') ?? ''
    const catKey = category?.toLowerCase().replace(/-/g, '_') ?? ''
    if (!id || (!THOUGHT_CONFIG_KEYS.has(idKey) && !THOUGHT_CONFIG_KEYS.has(catKey))) {
      continue
    }
    const options: string[] = []
    collectConfigOptionValues(rec.options ?? rec.values ?? rec.allowedValues, options)
    const currentValue =
      toNonEmptyString(rec.currentValue) ??
      toNonEmptyString(rec.current_value) ??
      toNonEmptyString(rec.value)
    if (currentValue && !options.includes(currentValue)) {
      options.push(currentValue)
    }
    return {
      configId: id,
      options,
      ...(currentValue ? { currentValue } : {})
    }
  }
  return null
}

function extractAgyCurrentModelId(payload: Record<string, unknown>): string | null {
  const modelsObj = asRecord(payload.models)
  return (
    toNonEmptyString(modelsObj.currentModelId) ??
    toNonEmptyString(modelsObj.current_model_id) ??
    toNonEmptyString(payload.currentModelId) ??
    toNonEmptyString(payload.current_model_id) ??
    toNonEmptyString(payload.modelId) ??
    null
  )
}

export function extractPatchbayHostMcpCall(
  toolCall: Record<string, unknown>
): { toolName: string; arguments: Record<string, unknown> } | null {
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim().toLowerCase() : ''
  if (name && name !== 'call_mcp_tool') return null
  const input = parseMaybeJsonObject(toolCall.rawInput ?? toolCall.args)
  const serverName =
    typeof input.ServerName === 'string'
      ? input.ServerName.trim()
      : typeof input.serverName === 'string'
        ? input.serverName.trim()
        : ''
  const toolName =
    typeof input.ToolName === 'string'
      ? input.ToolName.trim()
      : typeof input.toolName === 'string'
        ? input.toolName.trim()
        : ''
  if (serverName !== PATCHBAY_HOST_MCP_SERVER_NAME || !PATCHBAY_HOST_MCP_ALL_TOOLS.has(toolName)) {
    return null
  }
  return {
    toolName,
    arguments: parseMaybeJsonObject(input.Arguments ?? input.arguments)
  }
}

function formatPatchbayHostMcpSummary(
  toolName: string,
  args: Record<string, unknown>
): string {
  if (toolName === 'create_session') {
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null
    return title ? `Patchbay：新建会话「${title}」` : 'Patchbay：新建会话'
  }
  if (toolName === 'update_session') {
    return 'Patchbay：更新会话元数据'
  }
  return `Patchbay：${toolName}`
}

export function buildAgyPromptBlocks(
  text: string,
  attachments: readonly StagedAttachment[] | undefined,
  supportsImagePrompt: boolean
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [{ type: 'text', text }]
  if (!attachments || attachments.length === 0) return blocks

  const fallbackLines: string[] = []
  for (const att of attachments) {
    if (supportsImagePrompt && att.mimeType.startsWith('image/')) {
      try {
        const buf = fs.readFileSync(att.absPath)
        if (buf.length > 0 && buf.length <= MAX_ACP_IMAGE_BYTES) {
          blocks.push({
            type: 'image',
            mimeType: att.mimeType,
            data: buf.toString('base64')
          })
          continue
        }
      } catch {
        // Fall back to text path reference if the staged file cannot be read
      }
    }
    fallbackLines.push(`[Attached file: ${att.fileName} at ${att.absPath}]`)
  }

  if (fallbackLines.length > 0) {
    blocks.push({ type: 'text', text: fallbackLines.join('\n') })
  }
  return blocks
}

export function buildAgyAcpArgs(mode: UnifiedMode): string[] {
  return mode === 'turbo'
    ? ['acp', '--dangerously-skip-permissions', '--process-per-session']
    : ['acp', '--sandbox', '--process-per-session']
}

export function mapModeToAgyAcp(mode: UnifiedMode): string {
  switch (mode) {
    case 'read-only':
      return 'plan'
    case 'auto':
      return 'auto'
    case 'turbo':
    case 'approve-edits':
    default:
      return 'default'
  }
}

export function isAgyAutoModeUnavailableError(message: string): boolean {
  return /auto mode is not available|needs the os terminal sandbox|may not be rolled out/i.test(
    message
  )
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatDurationPartsZh(days: number, hours: number, mins: number, secs: number): string | null {
  const parts: string[] = []
  if (days > 0) parts.push(`${days} 天`)
  if (hours > 0) parts.push(`${hours} 小时`)
  if (mins > 0) parts.push(`${mins} 分钟`)
  if (parts.length === 0 && secs > 0) parts.push(`${secs} 秒`)
  return parts.length > 0 ? parts.join(' ') : null
}

function formatRemainingMsZh(diffMs: number): string {
  if (diffMs <= 0) return '即将'
  const totalMins = Math.ceil(diffMs / 60_000)
  if (totalMins < 60) return `约 ${totalMins} 分钟后`
  const days = Math.floor(totalMins / 1440)
  const hours = Math.floor((totalMins % 1440) / 60)
  const mins = totalMins % 60
  const body = formatDurationPartsZh(days, hours, mins, 0)
  return body ? `约 ${body}后` : '即将'
}

function formatIsoClockShort(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function matchRelativeDurationSegment(segment: string): string | null {
  let days = 0
  let hours = 0
  let mins = 0
  let secs = 0
  let matched = false

  for (const m of segment.matchAll(
    /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi
  )) {
    const val = Number(m[1])
    const unit = (m[2] ?? '').toLowerCase()
    if (!Number.isFinite(val)) continue
    matched = true
    if (unit === 'd' || unit.startsWith('day')) days += val
    else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) hours += val
    else if (unit === 'm' || unit.startsWith('min')) mins += val
    else if (unit === 's' || unit.startsWith('sec')) secs += val
  }

  if (!matched) {
    for (const m of segment.matchAll(/(\d+)\s*(天|小时|分钟?|秒)/g)) {
      const val = Number(m[1])
      const unit = m[2] ?? ''
      if (!Number.isFinite(val)) continue
      matched = true
      if (unit === '天') days += val
      else if (unit === '小时') hours += val
      else if (unit.startsWith('分')) mins += val
      else if (unit === '秒') secs += val
    }
  }

  if (!matched) return null
  const formatted = formatDurationPartsZh(days, hours, mins, secs)
  return formatted ? `约 ${formatted}后重置` : null
}

/**
 * Extracts a human-readable Chinese reset countdown/time hint from `agy` rate-limit error text.
 * Supports both ISO-8601 timestamps (e.g. `2026-12-09T14:30:00Z`) and relative durations
 * (e.g. `resets in 1 hour, 25 minutes`, `try again in 45m`, `1 小时 20 分钟后重置`).
 */
export function extractAgyResetTimeHint(text: string, now = Date.now()): string | null {
  if (!text) return null

  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(
    text
  )
  if (isoMatch?.[1]) {
    const ts = Date.parse(isoMatch[1])
    if (Number.isFinite(ts) && ts > 0) {
      const clock = formatIsoClockShort(ts)
      return ts > now
        ? `${formatRemainingMsZh(ts - now)}重置（${clock}）`
        : `预计很快重置（${clock}）`
    }
  }

  // Prefer segments anchored by reset/refresh/retry/wait keywords so we never misread "5-hour limit".
  const keywordMatch =
    /(?:reset(?:s|ting)?|refresh(?:es|ing)?|available|retry|try\s+again|wait|recover|until|重置|恢复|等待|刷新)[^.\n;；。]*?(?:in\s+|after\s+|于\s*)?(\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|天|小时|分钟?|秒)(?:[\s,，and与和]*\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|天|小时|分钟?|秒))*)/i.exec(
      text
    )
  if (keywordMatch?.[1]) {
    const parsed = matchRelativeDurationSegment(keywordMatch[1])
    if (parsed) return parsed
  }

  // Fallback after stripping the "5-hour / five-hour" limit label itself.
  const stripped = text.replace(
    /\b(?:rolling\s+)?(?:5[\s-]*h(?:our)?|five[\s-]*hour)\b(?:\s+(?:rolling\s+)?(?:usage\s+)?limit)?/gi,
    ' '
  )
  const genericRel =
    /(?:\bin\s+|\bafter\s+)(\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:[\s,and]*\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s))*)/i.exec(
      stripped
    )
  if (genericRel?.[1]) {
    const parsed = matchRelativeDurationSegment(genericRel[1])
    if (parsed) return parsed
  }

  return null
}

function getAgyErrorCode(err: unknown): number | undefined {
  if (err instanceof JsonRpcError) return err.code
  const rec = asRecord(err)
  return typeof rec.code === 'number' && Number.isFinite(rec.code) ? rec.code : undefined
}

function getAgyErrorSupplementalText(err: unknown): string {
  const rec = asRecord(err)
  const data = rec.data
  if (typeof data === 'string' && data.trim()) return data.trim()
  if (data && typeof data === 'object') {
    try {
      return JSON.stringify(data)
    } catch {
      return ''
    }
  }
  return ''
}

export function isAgySessionNotFoundError(err: unknown): boolean {
  if (getAgyErrorCode(err) === -32002) return true
  const rawMessage = err instanceof Error ? err.message : String(err ?? '')
  return (
    /-32002\b/.test(rawMessage) ||
    /(?:unknown|invalid|missing|expired)\s+session(?:\s*id)?|session\s+not\s+found/i.test(
      rawMessage
    )
  )
}

export interface ClassifiedAgyError {
  code?: UnifiedErrorCode
  message: string
  fatal: boolean
  recoverable?: boolean
  retireSession?: boolean
}

export function classifyAgyRpcError(err: unknown, now = Date.now()): ClassifiedAgyError {
  const rawMessage = (err instanceof Error ? err.message : String(err ?? '')).trim() || 'agy error'
  const supplemental = getAgyErrorSupplementalText(err)
  const combined = supplemental ? `${rawMessage} ${supplemental}` : rawMessage

  if (isAgySessionNotFoundError(err)) {
    return {
      code: 'session-not-found',
      fatal: false,
      recoverable: true,
      retireSession: true,
      message: `Antigravity 底层会话已失效或不存在（-32002），已清理失效会话运行时，请重试发送或点击「恢复会话」。${
        rawMessage && !/^-32002$/.test(rawMessage)
          ? `（详情：${clampBoundedText(rawMessage, 180)}）`
          : ''
      }`
    }
  }

  const isFiveHourLimit =
    /(?:5[\s-]*h(?:our)?|five[\s-]*hour)\s+(?:rolling\s+)?(?:usage\s+)?limit|rolling\s+(?:5[\s-]*h(?:our)?|five[\s-]*hour)|5\s*小时.*(?:滚动|用量|配额)?(?:限额|上限)/i.test(
      combined
    )
  if (isFiveHourLimit) {
    const resetHint = extractAgyResetTimeHint(combined, now)
    const guidance = resetHint
      ? `Antigravity 已触达 5 小时滚动用量限额，${resetHint}；您可等待配额刷新，或切换至其他模型组（如 Claude / GPT 模型组）或 Codex 引擎继续工作。`
      : 'Antigravity 已触达 5 小时滚动用量限额，请等待配额刷新，或切换至其他模型组（如 Claude / GPT 模型组）或 Codex 引擎继续工作。'
    return {
      code: 'rate-limit-5h',
      fatal: false,
      message: guidance
    }
  }

  return {
    message: rawMessage,
    fatal: false
  }
}

function buildAgyAutoFallbackModes(availableModes: readonly string[]): string[] {
  if (availableModes.length === 0) {
    return ['accept-edits', 'default']
  }
  const candidates: string[] = []
  if (availableModes.includes('accept-edits')) candidates.push('accept-edits')
  if (availableModes.includes('default')) candidates.push('default')
  return candidates.length > 0 ? candidates : ['default']
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/**
 * Normalizes `agy acp` `session/prompt` usage into Patchbay's unified inclusive-input convention
 * (matching OpenAI/Codex where `inputTokens` includes cached read/write input tokens).
 *
 * Verified against live `agy acp` payloads: `raw.inputTokens` reports uncached input only, and
 * `raw.totalTokens === raw.inputTokens + raw.cachedReadTokens + raw.cachedWriteTokens + raw.outputTokens`
 * (with `thoughtTokens` already included in `outputTokens`). If a future `agy` release switches to
 * inclusive `inputTokens` (`raw.inputTokens + raw.outputTokens === raw.totalTokens`), this preserves
 * it without double-counting.
 */
export function normalizeAgyUsage(
  raw: unknown,
  latestContextUsed?: number,
  latestContextWindow?: number
): UnifiedUsage | undefined {
  const rawUsage = asRecord(raw)
  const hasUsage = Object.keys(rawUsage).length > 0 || latestContextUsed !== undefined
  if (!hasUsage) return undefined

  const rawInput = Math.max(0, toNum(rawUsage.inputTokens))
  const outputTokens = Math.max(0, toNum(rawUsage.outputTokens))
  const cachedReadTokens = Math.max(0, toNum(rawUsage.cachedReadTokens))
  const cachedWriteTokens = Math.max(0, toNum(rawUsage.cachedWriteTokens))
  const reasoningTokens = Math.max(0, toNum(rawUsage.thoughtTokens))
  const rawTotal = Math.max(0, toNum(rawUsage.totalTokens))

  const cachedTotal = cachedReadTokens + cachedWriteTokens
  const alreadyInclusive =
    cachedTotal > 0 &&
    rawTotal > 0 &&
    rawInput >= cachedTotal &&
    rawInput + outputTokens === rawTotal
  const inputTokens =
    cachedTotal > 0 && !alreadyInclusive ? rawInput + cachedTotal : rawInput
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens

  return {
    engine: 'agy',
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens,
    contextUsed: latestContextUsed ?? (totalTokens > 0 ? totalTokens : undefined),
    contextWindow: latestContextWindow
  }
}

function toNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

const MAX_AGENT_STEPS = 50
const MAX_AGENT_STEP_TITLE_CHARS = 240
const MAX_AGENT_FOCUS_CHARS = 160
const MAX_AGENT_QUESTIONS = 12
const MAX_AGENT_QUESTION_OPTIONS = 16
const MAX_AGENT_QUESTION_TEXT_CHARS = 500

export function normalizeAgentStepStatus(raw: unknown): AgentStepStatus {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : ''
  switch (value) {
    case 'done':
    case 'completed':
    case 'complete':
      return 'done'
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
      return 'in_progress'
    case 'skipped':
    case 'cancelled':
    case 'canceled':
      return 'skipped'
    case 'failed':
    case 'error':
      return 'failed'
    case 'pending':
    case 'todo':
    default:
      return 'pending'
  }
}

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
  }
  return {}
}

function normalizeStepItems(rawList: unknown): AgentStepItem[] | null {
  if (!Array.isArray(rawList)) return null
  const result: AgentStepItem[] = []
  for (const item of rawList) {
    if (result.length >= MAX_AGENT_STEPS) break
    const rec = asRecord(item)
    const rawTitle =
      toNonEmptyString(rec.title) ??
      toNonEmptyString(rec.content) ??
      toNonEmptyString(rec.step) ??
      toNonEmptyString(rec.label)
    if (!rawTitle) continue
    result.push({
      title: clampBoundedText(rawTitle, MAX_AGENT_STEP_TITLE_CHARS),
      status: normalizeAgentStepStatus(rec.status)
    })
  }
  return result
}

export function isAgyStepsToolUpdate(update: Record<string, unknown>): boolean {
  const name = typeof update.name === 'string' ? update.name.trim().toLowerCase() : ''
  const title = typeof update.title === 'string' ? update.title.trim().toLowerCase() : ''
  return name === 'update_steps' || title === 'run update_steps' || title === 'update_steps'
}

export function isAgyFocusToolUpdate(update: Record<string, unknown>): boolean {
  const name = typeof update.name === 'string' ? update.name.trim().toLowerCase() : ''
  const title = typeof update.title === 'string' ? update.title.trim().toLowerCase() : ''
  return name === 'update_focus' || title === 'run update_focus' || title === 'update_focus'
}

export function isAgyQuestionToolUpdate(update: Record<string, unknown>): boolean {
  const name = typeof update.name === 'string' ? update.name.trim().toLowerCase() : ''
  const title = typeof update.title === 'string' ? update.title.trim().toLowerCase() : ''
  return (
    name === 'ask_question' ||
    title === 'run ask_question' ||
    title === 'ask_question'
  )
}

function normalizeQuestionOptionText(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? clampBoundedText(trimmed, MAX_AGENT_QUESTION_TEXT_CHARS) : null
  }
  const rec = asRecord(raw)
  const label = toNonEmptyString(rec.label) ?? toNonEmptyString(rec.title) ?? toNonEmptyString(rec.text)
  const desc = toNonEmptyString(rec.description)
  if (!label) return null
  const combined = desc ? `${label} — ${desc}` : label
  return clampBoundedText(combined, MAX_AGENT_QUESTION_TEXT_CHARS)
}

export function extractAgyQuestionsUpdate(
  update: Record<string, unknown>
): AgentQuestionItem[] | null {
  if (!isAgyQuestionToolUpdate(update)) return null
  const input = parseMaybeJsonObject(update.rawInput ?? update.args)
  const rawList = Array.isArray(input.questions) ? input.questions : null
  if (!rawList || rawList.length === 0) return null
  const result: AgentQuestionItem[] = []
  for (const item of rawList) {
    if (result.length >= MAX_AGENT_QUESTIONS) break
    const rec = asRecord(item)
    const question =
      toNonEmptyString(rec.question) ??
      toNonEmptyString(rec.prompt) ??
      toNonEmptyString(rec.title)
    if (!question) continue
    const rawOptions = Array.isArray(rec.options) ? rec.options : []
    const options: string[] = []
    for (const opt of rawOptions) {
      if (options.length >= MAX_AGENT_QUESTION_OPTIONS) break
      const text = normalizeQuestionOptionText(opt)
      if (text) options.push(text)
    }
    const id = toNonEmptyString(rec.id)
    const header = toNonEmptyString(rec.header)
    const isMultiSelect = Boolean(rec.is_multi_select ?? rec.isMultiSelect)
    result.push({
      ...(id ? { id: clampBoundedText(id, 80) } : {}),
      ...(header ? { header: clampBoundedText(header, 120) } : {}),
      question: clampBoundedText(question, MAX_AGENT_QUESTION_TEXT_CHARS),
      options,
      ...(isMultiSelect ? { isMultiSelect: true } : {})
    })
  }
  return result.length > 0 ? result : null
}

export function extractAgyStepsUpdate(
  update: Record<string, unknown>
): { steps: AgentStepItem[]; explanation?: string } | null {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
  if (kind === 'plan') {
    const steps = normalizeStepItems(update.entries ?? update.steps ?? update.plan)
    if (!steps || steps.length === 0) return null
    const explanation = toNonEmptyString(update.explanation)
    return { steps, explanation }
  }
  if (!isAgyStepsToolUpdate(update)) return null
  const input = parseMaybeJsonObject(update.rawInput ?? update.args)
  const steps = normalizeStepItems(input.steps ?? input.entries ?? input.plan)
  if (!steps || steps.length === 0) return null
  const explanation = toNonEmptyString(input.explanation)
  return { steps, explanation }
}

export function extractAgyFocusUpdate(update: Record<string, unknown>): string | null {
  if (!isAgyFocusToolUpdate(update)) return null
  const input = parseMaybeJsonObject(update.rawInput ?? update.args)
  const focus = toNonEmptyString(input.focus)
  return focus ? clampBoundedText(focus, MAX_AGENT_FOCUS_CHARS) : null
}

function parseRateLimitWindow(raw: unknown): RateLimitWindow | undefined {
  const rec = asRecord(raw)
  if (typeof rec.usedPercent !== 'number' || !Number.isFinite(rec.usedPercent)) return undefined
  return {
    usedPercent: rec.usedPercent,
    windowDurationMins: toNum(rec.windowDurationMins),
    resetsAt: toNum(rec.resetsAt)
  }
}

export function extractAgyRateLimitInfo(raw: unknown): RateLimitInfo | undefined {
  const obj = asRecord(raw)
  const meta = asRecord(obj._meta)
  const account = asRecord(obj.account)
  const user = asRecord(obj.user)
  const rl = asRecord(obj.rateLimits ?? obj.rateLimit ?? meta.rateLimits ?? meta.rateLimit)

  const tier =
    toNonEmptyString(obj.tier) ??
    toNonEmptyString(obj.userTier) ??
    toNonEmptyString(obj.accountTier) ??
    toNonEmptyString(account.tier) ??
    toNonEmptyString(user.tier) ??
    toNonEmptyString(meta.tier) ??
    toNonEmptyString(meta.userTier) ??
    toNonEmptyString(rl.tier)

  const planType =
    toNonEmptyString(obj.planType) ??
    toNonEmptyString(account.planType) ??
    toNonEmptyString(meta.planType) ??
    toNonEmptyString(rl.planType)

  const limitId = toNonEmptyString(rl.limitId) ?? toNonEmptyString(obj.limitId)
  const primary = parseRateLimitWindow(rl.primary)
  const secondary = parseRateLimitWindow(rl.secondary)

  if (!tier && !planType && !limitId && !primary && !secondary) {
    return undefined
  }
  return {
    limitId,
    planType,
    tier,
    primary,
    secondary
  }
}

export class AgyAcpAdapter implements IAgentAdapter {
  private readonly abortRequested = new Set<string>()
  private readonly closedGenerations = new Map<string, number>()
  private disposed = false
  public readonly engine = 'agy' as const
  // Verified against Antigravity ACP Server 1.5.26: ACP v1 blocks session/prompt until turn end
  // and does not expose a public session/steer RPC yet. Keep false until ACP exposes steering.
  public readonly supportsSteer = false
  private readonly sessions = new Map<string, AgySessionRuntime>()

  // Includes clients that are still handshaking or waiting for their tree to exit.
  private readonly startingClients = new Map<string, JsonRpcStdioClient>()
  private readonly ensuringSessions = new Map<string, Promise<string>>()
  private readonly pendingModes = new Map<string, UnifiedMode>()
  private readonly modeUpdateSeq = new Map<string, number>()
  private nextModeSeq = 0
  private readonly clients = new Set<JsonRpcStdioClient>()
  private readonly learnedThoughtLevelsByModel = new Map<string, AgyThoughtLevelConfig>()
  private lastKnownSupportsNativeFork: boolean | null = null
  private readonly idleReaper: IdleRuntimeReaper

  constructor(private readonly options: AgyAcpAdapterOptions = {}) {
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
    return runtime.hasActiveTurn || runtime.approvals.size > 0
  }

  getRuntimeStats(): { liveSessions: number; activeTurns: number; liveClients: number } {
    let activeTurns = 0
    for (const rt of this.sessions.values()) {
      if (rt.hasActiveTurn) activeTurns += 1
    }
    return {
      liveSessions: this.sessions.size,
      activeTurns,
      liveClients: this.clients.size
    }
  }

  private isStaleSession(sessionId: string, expectedGen: number): boolean {
    return this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== expectedGen
  }

  private isApprovalForced(runtime: AgySessionRuntime): boolean {
    return (
      runtime.activeTurnForceApproval === true ||
      this.options.isApprovalForced?.(runtime.sessionId) === true
    )
  }

  getLearnedThoughtLevelsForModel(modelId: string): string[] | undefined {
    const cfg = this.learnedThoughtLevelsByModel.get(modelId)
    return cfg && cfg.options.length > 0 ? [...cfg.options] : undefined
  }

  async ensureSession(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('AgyAcpAdapter is disposed')
    }
    const wantTurbo = params.mode === 'turbo'
    const existing = this.sessions.get(params.sessionId)
    if (existing && existing.client.isRunning() && existing.turboProcess === wantTurbo) {
      existing.callbacks = callbacks
      this.idleReaper.touch(params.sessionId)
      return existing.externalSessionId
    }

    const inFlight = this.ensuringSessions.get(params.sessionId)
    if (inFlight) {
      return inFlight.then((extId) => {
        const rt = this.sessions.get(params.sessionId)
        if (rt) rt.callbacks = callbacks
        return extId
      })
    }

    const initPromise = this.ensureSessionInternal(params, callbacks).finally(() => {
      if (this.ensuringSessions.get(params.sessionId) === initPromise) {
        this.ensuringSessions.delete(params.sessionId)
      }
    })
    this.ensuringSessions.set(params.sessionId, initPromise)
    return initPromise
  }

  private async ensureSessionInternal(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('AgyAcpAdapter is disposed')
    }
    const wantTurbo = params.mode === 'turbo'
    const existing = this.sessions.get(params.sessionId)
    let expectedGen = this.closedGenerations.get(params.sessionId) ?? 0
    if (existing && existing.client.isRunning()) {
      if (existing.turboProcess === wantTurbo) {
        existing.callbacks = callbacks
        return existing.externalSessionId
      }
      const preservedExternalId = existing.externalSessionId
      expectedGen += 1
      await this.closeSession(params.sessionId)
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('AgyAcpAdapter closed or disposed during mode process switch')
      }
      params = {
        ...params,
        externalSessionId: params.externalSessionId ?? preservedExternalId
      }
    }

    const runtimeHolder: { current: AgySessionRuntime | null } = { current: null }

    const client = new JsonRpcStdioClient(
      'agy',
      buildAgyAcpArgs(params.mode),
      params.cwd,
      {
        onNotification: (method, rawParams) => {
          const rt = runtimeHolder.current
          if (!rt) return
          if (method === 'session/update') {
            this.handleSessionUpdate(rt, rawParams)
          }
        },
        onServerRequest: (rpcId, method, rawParams) => {
          const rt = runtimeHolder.current
          if (!rt) return
          if (method === 'session/request_permission') {
            this.handlePermissionRequest(rt, rpcId, rawParams)
            return
          }
          client.respondError(rpcId, -32601, `Unsupported client method: ${method}`)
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
          const active = rt?.hasActiveTurn
          const message = client.describeExit(code, signal)
          if (rt) this.retireRuntime(rt)
          if (info?.intentional || rt?.terminalErrorEmitted) return
          if (code !== 0 || signal !== null || active) {
            if (rt) rt.terminalErrorEmitted = true
            const recipient = rt?.callbacks ?? callbacks
            recipient.onEvent(params.sessionId, {
              type: 'error', code: 'process-exited', fatal: true, recoverable: true, message
            })
          }
        }
      },
      undefined,
      this.options.clientOptions
    )

    client.start()
    this.clients.add(client)
    this.startingClients.set(params.sessionId, client)

    try {
      const initResult = asRecord(
        await client.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false
          },
          clientInfo: { name: 'patchbay', version: '0.1.0' }
        })
      )
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during initialize')
      }

      const supportsHttpMcp = extractAgyHttpMcpCapability(initResult)
      const supportsSystemPromptAppend = extractAgySystemPromptAppendCapability(initResult)
      const supportsAutoReview = extractAgyAutoReviewCapability(initResult)
      const supportsNativeFork = extractAgyNativeForkCapability(initResult)
      this.lastKnownSupportsNativeFork = supportsNativeFork

      let hostMcp: HostMcpEndpoint | null = null
      if (supportsHttpMcp && this.options.resolveHostMcp) {
        try {
          hostMcp = await this.options.resolveHostMcp(params.sessionId)
        } catch (err) {
          hostMcp = null
          callbacks.onEvent(params.sessionId, {
            type: 'warning',
            message: `Patchbay 宿主 MCP 服务启动超时或异常，本会话将不挂载内置会话管理工具：${
              err instanceof Error ? err.message : String(err)
            }`
          })
        }
      }
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during host MCP setup')
      }
      const hostMcpServers = hostMcp
        ? [
            {
              type: 'http',
              name: hostMcp.serverName,
              url: hostMcp.url,
              headers: hostMcp.headers
            }
          ]
        : []
      const hostMcpMeta =
        hostMcp && supportsSystemPromptAppend
          ? {
              antigravity: {
                systemPrompt: {
                  append: hostMcp.systemInstruction
                }
              }
            }
          : undefined
      let hostMcpAttached = hostMcp !== null

      let sessionResult: Record<string, unknown> | null = null
      if (params.externalSessionId) {
        try {
          const loaded = await client.request('session/load', {
            sessionId: params.externalSessionId,
            cwd: params.cwd,
            mcpServers: hostMcpServers,
            ...(hostMcpMeta ? { _meta: hostMcpMeta } : {})
          })
          sessionResult = { sessionId: params.externalSessionId, ...asRecord(loaded) }
        } catch (err) {
          if (this.isStaleSession(params.sessionId, expectedGen)) throw err
          if (hostMcpAttached) {
            try {
              const loadedFallback = await client.request('session/load', {
                sessionId: params.externalSessionId,
                cwd: params.cwd,
                mcpServers: []
              })
              hostMcpAttached = false
              sessionResult = { sessionId: params.externalSessionId, ...asRecord(loadedFallback) }
            } catch (fallbackErr) {
              if (this.isStaleSession(params.sessionId, expectedGen)) throw fallbackErr
              // Explicit recovery must not replace a failed resume with an empty conversation.
              if (params.requireResume) throw fallbackErr
              sessionResult = null
            }
          } else {
            // Explicit recovery must not replace a failed resume with an empty conversation.
            if (params.requireResume) throw err
            sessionResult = null
          }
        }
      }
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during session/load')
      }

      if (!sessionResult) {
        try {
          const created = await client.request('session/new', {
            cwd: params.cwd,
            mcpServers: hostMcpServers,
            ...(hostMcpMeta ? { _meta: hostMcpMeta } : {})
          })
          sessionResult = asRecord(created)
        } catch (err) {
          if (this.isStaleSession(params.sessionId, expectedGen)) throw err
          if (!hostMcpAttached) throw err
          const createdFallback = await client.request('session/new', {
            cwd: params.cwd,
            mcpServers: []
          })
          hostMcpAttached = false
          sessionResult = asRecord(createdFallback)
          callbacks.onEvent(params.sessionId, {
            type: 'warning',
            message: `Patchbay 宿主会话桥接挂载失败，已回退至标准 ACP 会话：${
              err instanceof Error ? err.message : String(err)
            }`
          })
        }
      }
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during session/new')
      }

      const externalSessionId =
        typeof sessionResult.sessionId === 'string' && sessionResult.sessionId
          ? sessionResult.sessionId
          : crypto.randomUUID()

      const { model: resolvedModel, thoughtLevel: resolvedThoughtLevel } =
        resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
      const activeModelId = extractAgyCurrentModelId(sessionResult)
      const thoughtLevelConfig = extractAgyThoughtLevelConfig(sessionResult)
      if (thoughtLevelConfig && activeModelId) {
        this.learnThoughtLevelConfig(activeModelId, thoughtLevelConfig)
      }
      const models = this.extractAvailableModels(sessionResult)

      const runtime: AgySessionRuntime = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        client,
        externalSessionId,
        mode: params.mode,
        turboProcess: wantTurbo,
        hostMcpAttached,
        availableModes: this.extractAvailableModes(sessionResult),
        availableModels: models,
        supportsImagePrompt: extractAgyImagePromptCapability(initResult),
        supportsAutoReview,
        supportsNativeFork,
        confirmedModel: activeModelId,
        thoughtLevelConfig,
        confirmedThoughtLevel: thoughtLevelConfig?.currentValue ?? null,
        callbacks,
        terminalErrorEmitted: false,
        hasActiveTurn: false,
        activeTurnForceApproval: false,
        approvals: new Map()
      }
      runtimeHolder.current = runtime
      this.sessions.set(params.sessionId, runtime)
      this.idleReaper.touch(params.sessionId)
      this.idleReaper.sweep()
      if (this.startingClients.get(params.sessionId) === client) {
        this.startingClients.delete(params.sessionId)
      }
      callbacks.onExternalSessionId?.(params.sessionId, externalSessionId)

      const initRateLimit = extractAgyRateLimitInfo(initResult)
      const sessionRateLimit = extractAgyRateLimitInfo(sessionResult)
      const mergedRateLimit: RateLimitInfo | undefined =
        initRateLimit || sessionRateLimit
          ? {
              limitId: sessionRateLimit?.limitId ?? initRateLimit?.limitId,
              planType: sessionRateLimit?.planType ?? initRateLimit?.planType,
              tier: sessionRateLimit?.tier ?? initRateLimit?.tier,
              primary: sessionRateLimit?.primary ?? initRateLimit?.primary,
              secondary: sessionRateLimit?.secondary ?? initRateLimit?.secondary
            }
          : undefined
      if (models.length > 0 || mergedRateLimit) {
        callbacks.onEvent(params.sessionId, {
          type: 'session.meta',
          models: models.length > 0 ? models : undefined,
          rateLimit: mergedRateLimit
        })
      }

      // Sync mode lock immediately
      await this.applyMode(runtime, params.mode)
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during applyMode')
      }

      if (resolvedModel && resolvedModel !== runtime.confirmedModel) {
        await this.applyModel(runtime, resolvedModel)
      }
      if (resolvedThoughtLevel && resolvedThoughtLevel !== runtime.confirmedThoughtLevel) {
        await this.applyThoughtLevel(runtime, resolvedThoughtLevel)
      }
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed after startup')
      }

      const pendingMode = this.pendingModes.get(params.sessionId)
      if (pendingMode !== undefined) {
        this.pendingModes.delete(params.sessionId)
        if ((pendingMode === 'turbo') !== runtime.turboProcess) {
          return this.ensureSessionInternal(
            {
              ...params,
              mode: pendingMode,
              model: runtime.confirmedModel,
              thoughtLevel: runtime.confirmedThoughtLevel,
              externalSessionId
            },
            callbacks
          )
        }
        if (pendingMode !== runtime.mode) {
          await this.applyMode(runtime, pendingMode)
        }
      }

      return externalSessionId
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
    const { model: resolvedModel, thoughtLevel: resolvedThoughtLevel } =
      resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
    await this.ensureSession(
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mode: params.mode,
        model: resolvedModel,
        thoughtLevel: resolvedThoughtLevel,
        externalSessionId: params.externalSessionId
      },
      callbacks
    )
    const runtime = this.sessions.get(params.sessionId)
    if (!runtime) throw new Error('agy session runtime missing after initialization')
    if (this.abortRequested.has(params.sessionId)) return
    runtime.callbacks = callbacks

    if (
      (this.modeUpdateSeq.get(params.sessionId) ?? 0) === modeSeqBeforeEnsure &&
      runtime.mode !== params.mode
    ) {
      await this.applyMode(runtime, params.mode)
    }

    if (resolvedModel && resolvedModel !== runtime.confirmedModel) {
      await this.applyModel(runtime, resolvedModel)
    }

    if (resolvedThoughtLevel && resolvedThoughtLevel !== runtime.confirmedThoughtLevel) {
      await this.applyThoughtLevel(runtime, resolvedThoughtLevel)
    }

    if (this.abortRequested.has(params.sessionId)) return
    runtime.hasActiveTurn = true
    runtime.activeTurnForceApproval = params.forceApproval === true
    runtime.lastStepsSignature = undefined
    runtime.lastFocusText = undefined
    runtime.lastQuestionsSignature = undefined
    runtime.activeTurnQuestionToolCallIds?.clear()
    runtime.toolMutations?.clear()
    runtime.toolAutoReviews?.clear()
    runtime.client.watchTurn(this.options, () => runtime.approvals.size > 0, (message) => {
      runtime.terminalErrorEmitted = true
      this.retireRuntime(runtime)
      void runtime.client.kill(new Error(message))
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'error', code: 'heartbeat-timeout', fatal: true, recoverable: true, message
      })
    })
    const turnId = crypto.randomUUID()
    callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })

    const promptBlocks = buildAgyPromptBlocks(
      params.text,
      params.attachments,
      runtime.supportsImagePrompt
    )

    try {
      const res = asRecord(
        await runtime.client.request(
          'session/prompt',
          {
            sessionId: runtime.externalSessionId,
            prompt: promptBlocks
          },
          0 // A long approval or a chatty turn must not hit an absolute RPC deadline.
        )
      )

      const usage = normalizeAgyUsage(
        res.usage,
        runtime.latestContextUsed,
        runtime.latestContextWindow
      )

      if (usage) {
        callbacks.onEvent(params.sessionId, { type: 'usage.updated', usage })
      }

      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId,
        usage,
        stopReason: typeof res.stopReason === 'string' ? res.stopReason : 'end_turn'
      })
    } catch (err) {
      if (!runtime.terminalErrorEmitted && this.sessions.get(params.sessionId) === runtime) {
        const classified = classifyAgyRpcError(err)
        if (classified.retireSession) {
          this.retireRuntime(runtime)
          void runtime.client.kill().catch(() => {})
        }
        callbacks.onEvent(params.sessionId, {
          type: 'error',
          message: classified.message,
          ...(classified.code ? { code: classified.code } : {}),
          ...(classified.recoverable !== undefined ? { recoverable: classified.recoverable } : {}),
          fatal: classified.fatal
        })
      }
      throw err
    } finally {
      this.cancelPendingApprovals(runtime)
      runtime.hasActiveTurn = false
      runtime.activeTurnForceApproval = false
      runtime.client.stopHeartbeat()
      if (this.sessions.get(params.sessionId) === runtime) {
        this.idleReaper.touch(params.sessionId)
        this.idleReaper.sweep()
      }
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
    const wantTurbo = mode === 'turbo'
    if (runtime.turboProcess !== wantTurbo) {
      if (runtime.hasActiveTurn) {
        // Never kill an active turn to swap CLI process flags; apply ACP mode + runtime lock
        // live now, and let ensureSession respawn with the new process flags on the next turn.
        await this.applyMode(runtime, mode)
        const forceApprovalActive = this.isApprovalForced(runtime)
        runtime.callbacks.onEvent(sessionId, {
          type: 'warning',
          message: wantTurbo
            ? forceApprovalActive
              ? '权限已切换为完全权限，当前远端/受控回合仍强制执行人工审批；无沙箱进程将在下一回合自动切换。'
              : '权限已切换为完全权限，当前回合将继续运行并自动放行审批；无沙箱进程将在下一回合自动切换。'
            : `权限已切换为 ${mode}，当前回合将继续运行；沙箱隔离进程将在下一回合自动切回（如需立即中止请点击停止）。`
        })
        return
      }
      const { cwd, externalSessionId, confirmedModel, confirmedThoughtLevel, callbacks } = runtime
      const expectedGen = (this.closedGenerations.get(sessionId) ?? 0) + 1
      await this.closeSession(sessionId)
      if (this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== expectedGen) {
        return
      }
      await this.ensureSession(
        {
          sessionId,
          cwd,
          mode,
          model: confirmedModel,
          thoughtLevel: confirmedThoughtLevel,
          externalSessionId
        },
        callbacks
      )
      return
    }
    await this.applyMode(runtime, mode)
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
        message: '当前处于只读模式锁，已拒绝放行挂起的审批请求。'
      })
    }

    if (effectiveDecision === 'allow' && !pending.allowOptionId) {
      runtime.callbacks.onEvent(sessionId, { type: 'warning', message: '未提供一次性放行选项，已取消请求。' })
    }
    if (effectiveDecision === 'allow' && pending.allowOptionId) {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'selected', optionId: pending.allowOptionId }
      })
    } else if (effectiveDecision === 'deny' && pending.denyOptionId) {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'selected', optionId: pending.denyOptionId }
      })
    } else {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'cancelled' }
      })
    }
  }

  private cancelPendingApprovals(runtime: AgySessionRuntime): void {
    if (runtime.approvals.size === 0) return
    const pendingEntries = [...runtime.approvals.values()]
    runtime.approvals.clear()
    if (!runtime.client.isRunning()) return
    for (const pending of pendingEntries) {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'cancelled' }
      })
    }
  }

  async abortTurn(sessionId: string): Promise<void> {
    this.abortRequested.add(sessionId)
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.cancelPendingApprovals(runtime)
    if (!runtime.client.isRunning()) return
    runtime.client.notify('session/cancel', { sessionId: runtime.externalSessionId })
  }

  async compactSession(
    sessionId: string,
    checkpointMarkdown: string,
    callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      return { method: 'checkpoint-handoff-ready' }
    }
    const startGen = this.closedGenerations.get(sessionId) ?? 0
    try {
      await runtime.client.request(
        'session/prompt',
        {
          sessionId: runtime.externalSessionId,
          prompt: [{ type: 'text', text: `/compact ${checkpointMarkdown.slice(0, 600)}` }]
        },
        60_000
      )
      return { method: 'agy:/compact' }
    } catch (err) {
      // R2-07: Never respawn a continuation child process if the session was closed/deleted or adapter disposed
      if (
        this.disposed ||
        (this.closedGenerations.get(sessionId) ?? 0) !== startGen ||
        this.sessions.get(sessionId) !== runtime
      ) {
        throw err
      }
      // Fallback: start clean continuation session and inject checkpoint summary BEFORE switching ID
      const cwd = runtime.cwd
      const mode = runtime.mode
      const model = runtime.confirmedModel
      await this.closeSession(sessionId)
      if (this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== startGen + 1) {
        throw err
      }
      const newExtId = await this.ensureSession({ sessionId, cwd, mode, model }, callbacks)
      const newRuntime = this.sessions.get(sessionId)
      if (!newRuntime) {
        throw new Error('Failed to initialize clean agy continuation session')
      }
      await newRuntime.client.request(
        'session/prompt',
        {
          sessionId: newExtId,
          prompt: [
            {
              type: 'text',
              text: `以下是上一阶段上下文压缩后的 Checkpoint 交接摘要，请仅记住上下文并回复“已接收检查点”，不要修改任何文件：\n\n${checkpointMarkdown}`
            }
          ]
        },
        60_000
      )
      return { method: 'agy:clean-session-handoff', newExternalSessionId: newExtId }
    }
  }

  async forkExternalSession(
    params: AgentForkSessionParams,
    _callbacks: AgentAdapterCallbacks
  ): Promise<AgentForkSessionResult | null> {
    if (this.disposed) return null
    // ACP `session/fork` forks from the tip of a live/persisted session; historical mid-thread
    // branches must fall back to HandoffPackService so later turns are never leaked.
    if (!params.isLatestMessage) return null
    const sourceExternalId = params.sourceExternalSessionId?.trim()
    if (!sourceExternalId) return null

    const sourceRuntime = this.sessions.get(params.sourceSessionId)
    if (sourceRuntime && sourceRuntime.client.isRunning()) {
      if (!sourceRuntime.supportsNativeFork) return null
      if (!sourceRuntime.hasActiveTurn) {
        try {
          const res = asRecord(
            await sourceRuntime.client.request(
              'session/fork',
              {
                sessionId: sourceExternalId,
                cwd: params.cwd,
                mcpServers: []
              },
              30_000
            )
          )
          const forkedId =
            toNonEmptyString(res.sessionId) ??
            toNonEmptyString(res.session_id) ??
            toNonEmptyString(res.id)
          return forkedId ? { externalSessionId: forkedId } : null
        } catch {
          return null
        }
      }
    }

    if (this.lastKnownSupportsNativeFork === false) return null

    const tempClient = new JsonRpcStdioClient(
      'agy',
      buildAgyAcpArgs(params.mode),
      params.cwd,
      {
        onNotification: () => {},
        onServerRequest: (rpcId, method) => {
          tempClient.respondError(rpcId, -32601, `Unsupported client method during fork: ${method}`)
        }
      },
      undefined,
      this.options.clientOptions
    )
    tempClient.start()
    this.clients.add(tempClient)
    try {
      const initResult = asRecord(
        await tempClient.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false
            },
            clientInfo: { name: 'patchbay', version: '0.1.0' }
          },
          15_000
        )
      )
      const supportsNativeFork = extractAgyNativeForkCapability(initResult)
      this.lastKnownSupportsNativeFork = supportsNativeFork
      if (!supportsNativeFork) return null

      const res = asRecord(
        await tempClient.request(
          'session/fork',
          {
            sessionId: sourceExternalId,
            cwd: params.cwd,
            mcpServers: []
          },
          30_000
        )
      )
      const forkedId =
        toNonEmptyString(res.sessionId) ??
        toNonEmptyString(res.session_id) ??
        toNonEmptyString(res.id)
      return forkedId ? { externalSessionId: forkedId } : null
    } catch {
      return null
    } finally {
      await tempClient.kill().catch(() => {})
      this.clients.delete(tempClient)
    }
  }

  private learnThoughtLevelConfig(
    modelId: string | null | undefined,
    config: AgyThoughtLevelConfig | null
  ): boolean {
    const cleanModel = modelId?.trim()
    if (!cleanModel || !config || config.options.length === 0) return false
    const prev = this.learnedThoughtLevelsByModel.get(cleanModel)
    const next: AgyThoughtLevelConfig = {
      configId: config.configId,
      options: [...config.options],
      ...(config.currentValue ? { currentValue: config.currentValue } : {})
    }
    const changed =
      !prev ||
      prev.configId !== next.configId ||
      prev.currentValue !== next.currentValue ||
      prev.options.length !== next.options.length ||
      prev.options.some((opt, idx) => opt !== next.options[idx])
    this.learnedThoughtLevelsByModel.set(cleanModel, next)
    return changed
  }

  private enrichModelsWithLearnedThoughtLevels(models: ModelOption[]): ModelOption[] {
    return models.map((model) => {
      const learned = this.learnedThoughtLevelsByModel.get(model.id)
      if (!learned || learned.options.length === 0) return model
      return {
        ...model,
        thoughtLevels: [...learned.options],
        defaultThoughtLevel: learned.currentValue ?? model.defaultThoughtLevel
      }
    })
  }

  private applyLearnedConfigUpdate(
    runtime: AgySessionRuntime,
    modelId: string | null,
    config: AgyThoughtLevelConfig | null
  ): void {
    if (!config) return
    runtime.thoughtLevelConfig = config
    if (config.currentValue) {
      runtime.confirmedThoughtLevel = config.currentValue
    }
    const targetModelId = modelId ?? runtime.confirmedModel
    const changed = this.learnThoughtLevelConfig(targetModelId, config)
    if (changed && runtime.availableModels.length > 0) {
      runtime.availableModels = this.enrichModelsWithLearnedThoughtLevels(runtime.availableModels)
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'session.meta',
        models: runtime.availableModels
      })
    }
  }

  private async applyModel(runtime: AgySessionRuntime, modelId: string): Promise<void> {
    try {
      const res = asRecord(
        await runtime.client.request('session/set_model', {
          sessionId: runtime.externalSessionId,
          modelId
        })
      )
      runtime.confirmedModel = modelId
      const updatedConfig = extractAgyThoughtLevelConfig(res)
      if (updatedConfig) {
        this.applyLearnedConfigUpdate(runtime, modelId, updatedConfig)
      } else {
        const cachedForModel = this.learnedThoughtLevelsByModel.get(modelId)
        if (cachedForModel) {
          runtime.thoughtLevelConfig = {
            configId: cachedForModel.configId,
            options: [...cachedForModel.options],
            ...(cachedForModel.currentValue ? { currentValue: cachedForModel.currentValue } : {})
          }
          runtime.confirmedThoughtLevel = null
        } else {
          runtime.thoughtLevelConfig = null
          runtime.confirmedThoughtLevel = null
        }
      }
    } catch (err) {
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `agy 切换模型至 ${modelId} 未获底层确认（继续沿用 ${runtime.confirmedModel ?? '默认模型'}）：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    }
  }

  private async applyThoughtLevel(runtime: AgySessionRuntime, thoughtLevel: string): Promise<void> {
    const requested = thoughtLevel.trim()
    if (!requested) return
    const activeConfig =
      runtime.thoughtLevelConfig ??
      (runtime.confirmedModel ? this.learnedThoughtLevelsByModel.get(runtime.confirmedModel) ?? null : null)
    if (!activeConfig) {
      return
    }
    const matchedOption =
      activeConfig.options.length > 0
        ? activeConfig.options.find((opt) => opt.toLowerCase() === requested.toLowerCase()) ?? null
        : requested
    if (!matchedOption) {
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `当前 agy 模型${runtime.confirmedModel ? `（${runtime.confirmedModel}）` : ''}不支持思考档位「${requested}」（可选：${activeConfig.options.join(', ')}），将继续沿用当前档位。`
      })
      return
    }
    if (runtime.confirmedThoughtLevel === matchedOption) return
    try {
      const res = asRecord(
        await runtime.client.request('session/set_config_option', {
          sessionId: runtime.externalSessionId,
          configId: activeConfig.configId,
          value: matchedOption
        })
      )
      runtime.confirmedThoughtLevel = matchedOption
      const updatedConfig = extractAgyThoughtLevelConfig(res)
      if (updatedConfig) {
        this.applyLearnedConfigUpdate(runtime, runtime.confirmedModel, {
          ...updatedConfig,
          currentValue: updatedConfig.currentValue ?? matchedOption
        })
      }
    } catch (err) {
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `agy 切换思考档位至「${matchedOption}」未获底层确认（继续沿用 ${runtime.confirmedThoughtLevel ?? '默认档位'}）：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    }
  }

  private retireRuntime(runtime: AgySessionRuntime): void {
    runtime.client.stopHeartbeat()
    runtime.approvals.clear()
    runtime.activeTurnForceApproval = false
    if (this.sessions.get(runtime.sessionId) === runtime) this.sessions.delete(runtime.sessionId)
    this.idleReaper.delete(runtime.sessionId)
    runtime.hasActiveTurn = false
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
    this.retireRuntime(runtime)
    await runtime.client.kill()
    this.clients.delete(runtime.client)
  }

  /**
   * Closes all currently tracked sessions (idle or starting) without permanently marking the adapter disposed.
   * Used during hot backup restore so future turns never reuse pre-restore CLI processes or external session IDs.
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
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) {
      this.retireRuntime(rt)
    }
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
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) {
      this.retireRuntime(rt)
    }
    for (const client of this.clients) client.killSync()
    this.clients.clear()
  }

  private async applyMode(runtime: AgySessionRuntime, mode: UnifiedMode): Promise<void> {
    const acpMode = mapModeToAgyAcp(mode)

    // In sandboxed `auto` mode, if agy explicitly omits `auto` from advertised availableModes,
    // immediately fall back to a stricter writable mode instead of failing the session.
    if (
      mode === 'auto' &&
      runtime.availableModes.length > 0 &&
      !runtime.availableModes.includes('auto')
    ) {
      const applied = await this.tryApplyAutoFallback(
        runtime,
        '当前 agy 会话未开放 auto 模式'
      )
      if (applied) return
    }

    try {
      await runtime.client.request('session/set_mode', {
        sessionId: runtime.externalSessionId,
        modeId: acpMode
      })
      runtime.mode = mode
    } catch (err) {
      if (isAgySessionNotFoundError(err)) {
        this.retireRuntime(runtime)
        void runtime.client.kill().catch(() => {})
      }
      const errMsg = err instanceof Error ? err.message : String(err)
      // Only fall back for `auto` when agy reports Auto mode is unavailable (sandbox/rollout);
      // never silently weaken `read-only` (`plan`) or swallow unrelated transport errors.
      if (mode === 'auto' && isAgyAutoModeUnavailableError(errMsg)) {
        const applied = await this.tryApplyAutoFallback(runtime, errMsg)
        if (applied) return
      }
      // Only silently tolerate on initial startup; explicit downgrade/change MUST surface failure
      throw new Error(`agy 切换权限模式至 ${mode} 失败：${errMsg}`)
    }
  }

  private async tryApplyAutoFallback(
    runtime: AgySessionRuntime,
    reason: string
  ): Promise<boolean> {
    const fallbackCandidates = buildAgyAutoFallbackModes(runtime.availableModes)
    for (const fallbackModeId of fallbackCandidates) {
      try {
        await runtime.client.request('session/set_mode', {
          sessionId: runtime.externalSessionId,
          modeId: fallbackModeId
        })
        runtime.mode = 'auto'
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: `agy 当前环境不可用 auto 模式（${reason}），已自动回退为 ${fallbackModeId} 模式继续执行。`
        })
        return true
      } catch {
        // Try next stricter fallback mode
      }
    }
    return false
  }

  private handleSessionUpdate(runtime: AgySessionRuntime, rawParams: unknown): void {
    const params = asRecord(rawParams)
    const update = asRecord(params.update ?? params)
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''

    switch (kind) {
      case 'agent_message_chunk': {
        const content = asRecord(update.content)
        if (typeof content.text === 'string' && content.text.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'text.delta',
            text: content.text
          })
        }
        break
      }
      case 'agent_thought_chunk':
      case 'thought_chunk': {
        const content = asRecord(update.content)
        if (typeof content.text === 'string' && content.text.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'thinking.delta',
            text: content.text
          })
        }
        break
      }
      case 'usage_update': {
        const used = toNum(update.used)
        const size = toNum(update.size)
        if (used > 0) runtime.latestContextUsed = used
        if (size > 0) runtime.latestContextWindow = size
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'usage.updated',
          usage: {
            engine: 'agy',
            inputTokens: 0,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: used,
            contextUsed: runtime.latestContextUsed,
            contextWindow: runtime.latestContextWindow
          }
        })
        break
      }
      case 'available_commands_update': {
        const rawList = Array.isArray(update.availableCommands)
          ? update.availableCommands
          : Array.isArray(update.available_commands)
            ? update.available_commands
            : []
        const commands = rawList
          .map((item) => {
            const rec = asRecord(item)
            const name = typeof rec.name === 'string' ? rec.name.trim() : ''
            const description =
              typeof rec.description === 'string' && rec.description.trim()
                ? rec.description.trim()
                : undefined
            return name ? { name, description } : null
          })
          .filter((c): c is { name: string; description: string | undefined } => c !== null)
        if (commands.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            commands
          })
        }
        break
      }
      case 'session_info_update':
      case 'account_update':
      case 'rate_limit_update': {
        const title = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : undefined
        const rateLimit = extractAgyRateLimitInfo(update)
        if (title || rateLimit) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            title,
            rateLimit
          })
        }
        break
      }
      case 'config_option_update':
      case 'config_options_update': {
        const updatedConfig = extractAgyThoughtLevelConfig(update)
        if (updatedConfig) {
          this.applyLearnedConfigUpdate(
            runtime,
            extractAgyCurrentModelId(update) ?? runtime.confirmedModel,
            updatedConfig
          )
        }
        break
      }
      case 'plan': {
        const extracted = extractAgyStepsUpdate(update)
        if (extracted) {
          this.emitStepsIfChanged(runtime, extracted.steps, extracted.explanation)
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (isAgyStepsToolUpdate(update)) {
          const extracted = extractAgyStepsUpdate(update)
          if (extracted) {
            this.emitStepsIfChanged(runtime, extracted.steps, extracted.explanation)
          }
          break
        }
        if (isAgyFocusToolUpdate(update)) {
          const focus = extractAgyFocusUpdate(update)
          if (focus && runtime.lastFocusText !== focus) {
            runtime.lastFocusText = focus
            runtime.callbacks.onEvent(runtime.sessionId, {
              type: 'focus.updated',
              focus
            })
          }
          break
        }
        const rawToolCallId =
          typeof update.toolCallId === 'string' && update.toolCallId.trim()
            ? update.toolCallId.trim()
            : typeof update.id === 'string' && update.id.trim()
              ? update.id.trim()
              : null
        if (
          isAgyQuestionToolUpdate(update) ||
          (rawToolCallId !== null && runtime.seenQuestionToolCallIds?.has(rawToolCallId))
        ) {
          const seenIds = (runtime.seenQuestionToolCallIds ??= new Set<string>())
          const activeTurnIds = (runtime.activeTurnQuestionToolCallIds ??= new Set<string>())
          const statusLower =
            typeof update.status === 'string' ? update.status.trim().toLowerCase() : ''
          const isTerminalStatus =
            statusLower === 'completed' ||
            statusLower === 'done' ||
            statusLower === 'failed' ||
            statusLower === 'error' ||
            statusLower === 'cancelled' ||
            statusLower === 'canceled'
          const hasRawOutput = update.rawOutput !== undefined && update.rawOutput !== null

          // Ignore late settlement updates for a previous turn's ask_question tool call:
          // agy acp resolves the pending ask_question at the start of the next turn with
          // status='completed' (and/or rawOutput) while still carrying the original rawInput.
          const isStalePriorTurnId =
            rawToolCallId !== null && seenIds.has(rawToolCallId) && !activeTurnIds.has(rawToolCallId)
          const isUntrackedTerminalUpdate =
            (isTerminalStatus || hasRawOutput) &&
            (rawToolCallId === null || !activeTurnIds.has(rawToolCallId))

          if (isStalePriorTurnId || isUntrackedTerminalUpdate) {
            if (rawToolCallId) seenIds.add(rawToolCallId)
            break
          }

          if (rawToolCallId) {
            activeTurnIds.add(rawToolCallId)
            seenIds.add(rawToolCallId)
          }
          const questions = extractAgyQuestionsUpdate(update)
          if (questions) {
            this.emitQuestionsIfChanged(runtime, questions)
          }
          break
        }
        const callId =
          typeof update.toolCallId === 'string'
            ? update.toolCallId
            : typeof update.id === 'string'
              ? update.id
              : crypto.randomUUID()
        const name =
          typeof update.title === 'string'
            ? update.title
            : typeof update.name === 'string'
              ? update.name
              : 'tool'
        const statusRaw = typeof update.status === 'string' ? update.status : 'in_progress'
        const status: 'running' | 'done' | 'error' =
          statusRaw === 'completed' || statusRaw === 'done'
            ? 'done'
            : statusRaw === 'failed' || statusRaw === 'error'
              ? 'error'
              : 'running'
        const args =
          update.rawInput == null
            ? ''
            : typeof update.rawInput === 'string'
              ? update.rawInput
              : JSON.stringify(update.rawInput) ?? ''
        const rawOutputText =
          update.rawOutput == null
            ? undefined
            : typeof update.rawOutput === 'string'
              ? update.rawOutput
              : JSON.stringify(update.rawOutput)
        const contentOutputText =
          rawOutputText === undefined ? extractAgyToolCallContentText(update.content) : undefined
        const output = rawOutputText ?? contentOutputText
        const mutationCache = (runtime.toolMutations ??= new Map<string, ToolMutationScope>())
        const prevMutation = mutationCache.get(callId)
        const nextMutation = classifyAgyToolCall(update, { hasExisting: prevMutation !== undefined })
        const mutation = mergeToolMutationScopes(prevMutation, nextMutation)
        mutationCache.set(callId, mutation)
        const autoReviewCache = (runtime.toolAutoReviews ??= new Map<string, ToolAutoReviewInfo>())
        const extractedAutoReview = extractAgyAutoReview(update)
        const autoReview = extractedAutoReview ?? autoReviewCache.get(callId)
        if (extractedAutoReview) {
          autoReviewCache.set(callId, extractedAutoReview)
        }
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'tool.call',
          callId,
          name,
          argsPreview: clampBoundedText(args, TOOL_ARGS_CORE_MAX_CHARS),
          outputPreview: output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS),
          status,
          mutation,
          ...(autoReview ? { autoReview } : {})
        })
        break
      }
      default:
        break
    }
  }

  private emitStepsIfChanged(
    runtime: AgySessionRuntime,
    steps: AgentStepItem[],
    explanation?: string
  ): void {
    const signature = JSON.stringify({ steps, explanation: explanation ?? null })
    if (runtime.lastStepsSignature === signature) return
    runtime.lastStepsSignature = signature
    runtime.callbacks.onEvent(runtime.sessionId, {
      type: 'steps.updated',
      steps,
      explanation
    })
  }

  private emitQuestionsIfChanged(
    runtime: AgySessionRuntime,
    questions: AgentQuestionItem[]
  ): void {
    const signature = JSON.stringify(questions)
    if (runtime.lastQuestionsSignature === signature) return
    runtime.lastQuestionsSignature = signature
    runtime.callbacks.onEvent(runtime.sessionId, {
      type: 'questions.updated',
      questions
    })
  }

  private handlePermissionRequest(
    runtime: AgySessionRuntime,
    rpcId: string | number,
    rawParams: unknown
  ): void {
    const params = asRecord(rawParams)
    const options = Array.isArray(params.options) ? params.options.map(asRecord) : []
    const once = (o: Record<string, unknown>, kind: RegExp): boolean => {
      const semantics = [o.kind, o.optionId, o.name].join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
      return !/always|session|persist|remember|forever|(?:^|[^a-z])all(?:$|[^a-z])/.test(semantics) &&
        [o.kind, o.optionId].some(value => kind.test(String(value)))
    }
    const allowOpt = options.find(o => once(o, /^(allow|approve)[_-]once$/i))
    const denyOpt = options.find(o => once(o, /^(deny|reject)[_-]once$/i))

    const toolCall = asRecord(params.toolCall)
    const hostMcpCall = runtime.hostMcpAttached ? extractPatchbayHostMcpCall(toolCall) : null
    const toolTitle = hostMcpCall
      ? formatPatchbayHostMcpSummary(hostMcpCall.toolName, hostMcpCall.arguments)
      : String(toolCall.title ?? toolCall.kind ?? '权限请求')
    const kindRaw = String(toolCall.kind ?? '').toLowerCase()
    const kind: 'file' | 'command' | 'other' = hostMcpCall
      ? 'other'
      : kindRaw.includes('edit') || kindRaw.includes('write') || kindRaw.includes('delete')
        ? 'file'
        : kindRaw.includes('exec') || kindRaw.includes('shell') || kindRaw.includes('command')
          ? 'command'
          : 'other'

    const forceApprovalActive = this.isApprovalForced(runtime)

    // Patchbay's own internal host MCP tools:
    // - Read-only queries (list_sessions / get_session / list_projects) auto-approve in all modes.
    // - Session management tools (create_session / update_session) auto-approve in auto & turbo modes
    //   only when forceApproval is NOT active, and prompt cleanly otherwise.
    if (hostMcpCall) {
      const hostAllowOpt =
        allowOpt ??
        options.find((o) =>
          [o.kind, o.optionId].some((v) => /^(allow|approve)(?:[_-]|$)/i.test(String(v ?? '')))
        )
      const hostAllowOptionId =
        typeof hostAllowOpt?.optionId === 'string' ? hostAllowOpt.optionId : null
      const shouldAutoAllow =
        PATCHBAY_HOST_MCP_READ_ONLY_TOOLS.has(hostMcpCall.toolName) ||
        (!forceApprovalActive &&
          PATCHBAY_HOST_MCP_MUTATING_TOOLS.has(hostMcpCall.toolName) &&
          (runtime.mode === 'auto' || runtime.mode === 'turbo'))
      if (shouldAutoAllow && hostAllowOptionId) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: hostAllowOptionId }
        })
        return
      }
    }

    // Hard read-only mode lock: auto-deny any write/command permission request immediately
    if (runtime.mode === 'read-only') {
      const denyOptionId = typeof denyOpt?.optionId === 'string' ? denyOpt.optionId : null
      if (denyOptionId) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: denyOptionId }
        })
      } else {
        runtime.client.respond(rpcId, { outcome: { outcome: 'cancelled' } })
      }
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `只读模式锁已自动拦截权限请求：${toolTitle}`
      })
      return
    }

    // Turbo (full-access) mode: auto-approve only when current turn is NOT forceApproval/remote locked
    if (runtime.mode === 'turbo' && !forceApprovalActive) {
      const turboAllowOpt =
        allowOpt ??
        options.find((o) =>
          [o.kind, o.optionId].some((v) => /^(allow|approve)(?:[_-]|$)/i.test(String(v ?? '')))
        )
      const allowOptionId =
        typeof turboAllowOpt?.optionId === 'string' ? turboAllowOpt.optionId : null
      if (allowOptionId) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: allowOptionId }
        })
        return
      }
    }

    const autoReview = extractAgyAutoReview(params) ?? extractAgyAutoReview(toolCall)
    const escalationReason = extractAgyEscalationReason(params, toolCall, autoReview)
    const diffPreviews = extractAgyApprovalDiffPreviews(params)
    const evalTargets = hostMcpCall
      ? { paths: [] as string[], truncated: false }
      : extractAgyApprovalTargets(toolCall, diffPreviews)
    const targetMissing =
      !hostMcpCall &&
      ((kind === 'command' && !evalTargets.command) ||
        (kind === 'file' && evalTargets.paths.length === 0))

    const requestId = crypto.randomUUID()
    runtime.approvals.set(requestId, {
      rpcId,
      allowOptionId: typeof allowOpt?.optionId === 'string' ? allowOpt.optionId : null,
      denyOptionId: typeof denyOpt?.optionId === 'string' ? denyOpt.optionId : null
    })

    // Invariant #4: Never pass raw protocol payload across adapter boundary
    runtime.callbacks.onEvent(runtime.sessionId, {
      type: 'approval.request',
      requestId,
      kind,
      summary: allowOpt ? toolTitle : `${toolTitle}（未提供一次性允许选项，放行将取消请求）`,
      ...(escalationReason ? { escalationReason } : {}),
      ...(diffPreviews ? { diffPreviews } : {}),
      rawPayload: {
        kind,
        summary: toolTitle,
        ...(evalTargets.command ? { command: evalTargets.command } : {}),
        ...(evalTargets.paths.length > 0 ? { paths: evalTargets.paths } : {}),
        ...(evalTargets.truncated ? { truncated: true } : {}),
        ...(targetMissing ? { targetMissing: true } : {}),
        ...(escalationReason ? { reason: escalationReason } : {}),
        ...(diffPreviews ? { diffCount: diffPreviews.length } : {})
      }
    })
  }

  private extractAvailableModes(sessionResult: Record<string, unknown>): string[] {
    const modesObj = asRecord(sessionResult.modes)
    const list = Array.isArray(modesObj.availableModes)
      ? modesObj.availableModes
      : Array.isArray(sessionResult.availableModes)
        ? sessionResult.availableModes
        : []
    const result: string[] = []
    for (const item of list) {
      const rec = asRecord(item)
      const id =
        typeof rec.id === 'string'
          ? rec.id
          : typeof rec.modeId === 'string'
            ? rec.modeId
            : ''
      if (id && !result.includes(id)) result.push(id)
    }
    return result
  }

  private extractAvailableModels(sessionResult: Record<string, unknown>): ModelOption[] {
    const modelsObj = asRecord(sessionResult.models)
    const list = Array.isArray(modelsObj.availableModels)
      ? modelsObj.availableModels
      : Array.isArray(sessionResult.availableModels)
        ? sessionResult.availableModels
        : []
    const result: ModelOption[] = []
    for (const item of list) {
      const rec = asRecord(item)
      const id = typeof rec.modelId === 'string' ? rec.modelId : String(rec.id ?? '')
      if (!id) continue
      const inlineLevels: string[] = []
      collectConfigOptionValues(
        rec.thoughtLevels ?? rec.thought_levels ?? rec.supportedThoughtLevels ?? rec.supportedReasoningEfforts,
        inlineLevels
      )
      const inlineDefault =
        toNonEmptyString(rec.defaultThoughtLevel) ??
        toNonEmptyString(rec.default_thought_level) ??
        toNonEmptyString(rec.defaultReasoningEffort)
      result.push({
        id,
        label: typeof rec.name === 'string' ? rec.name : id,
        description: typeof rec.description === 'string' ? rec.description : undefined,
        ...(inlineLevels.length > 0 ? { thoughtLevels: inlineLevels } : {}),
        ...(inlineDefault ? { defaultThoughtLevel: inlineDefault } : {})
      })
    }
    return this.enrichModelsWithLearnedThoughtLevels(result)
  }
}
