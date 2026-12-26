import fs from 'node:fs'
import path from 'node:path'
import { asRecord, pad2, toNonEmptyString, toNum } from '@shared/runtimeGuards'
import { clampBoundedText } from '../../utils/OutputRingBuffer'
import type {
  AgentQuestionItem,
  AgentStepItem,
  AgentStepStatus,
  ApprovalDiffPreview,
  ModelOption,
  RateLimitInfo,
  RateLimitWindow,
  ToolAutoReviewInfo,
  UnifiedErrorCode,
  UnifiedMode,
  UnifiedUsage
} from '@shared/events'
import {
  PATCHBAY_HOST_MCP_ALL_TOOLS,
  PATCHBAY_HOST_MCP_SERVER_NAME
} from '../../mcp/PatchbayHostMcpServer'
import type { StagedAttachment } from '@shared/types'
import { JsonRpcError } from '../JsonRpcStdioClient'

export interface AgyThoughtLevelConfig {
  configId: string
  options: string[]
  currentValue?: string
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

export function extractAgyApprovalTargets(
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

export function extractAgyLoadSessionCapability(initResult: Record<string, unknown>): boolean {
  const agentCaps = asRecord(initResult.agentCapabilities ?? initResult.agent_capabilities)
  return isCapabilityFlagEnabled(agentCaps.loadSession ?? agentCaps.load_session)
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
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{16,})\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateStrict(cleaned, maxChars)
}

function sanitizeMultilineText(raw: string, maxChars: number): string {
  const cleaned = raw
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

export function extractAgyToolCallContentText(content: unknown): string | undefined {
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

export function collectConfigOptionValues(rawOptions: unknown, out: string[]): void {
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

export function extractAgyCurrentModelId(payload: Record<string, unknown>): string | null {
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

export function formatPatchbayHostMcpSummary(
  toolName: string,
  args: Record<string, unknown>
): string {
  switch (toolName) {
    case 'create_session': {
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null
      return title ? `Patchbay：新建会话「${title}」` : 'Patchbay：新建会话'
    }
    case 'update_session':
      return 'Patchbay：更新会话元数据'
    case 'send_session_prompt':
      return args.steer === true ? 'Patchbay：向运行中会话补充指令' : 'Patchbay：向已有会话发送消息'
    case 'fork_session': {
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null
      return title ? `Patchbay：分叉会话「${title}」` : 'Patchbay：分叉会话'
    }
    case 'list_sessions':
      return 'Patchbay：列出工作区会话与分组'
    case 'get_session':
      return 'Patchbay：查看会话状态'
    case 'get_session_messages': {
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : null
      return query ? `Patchbay：检索对话消息「${query}」` : 'Patchbay：读取引用对话消息'
    }
    case 'search_sessions': {
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : null
      return query ? `Patchbay：跨会话全文搜索「${query}」` : 'Patchbay：跨会话全文搜索'
    }
    case 'list_projects':
      return 'Patchbay：列出项目与项目分组'
    case 'create_project': {
      const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : null
      const rootPath =
        typeof args.rootPath === 'string' && args.rootPath.trim() ? args.rootPath.trim() : null
      const label = name ?? (rootPath ? path.basename(rootPath.replace(/[\\/]+$/, '')) || rootPath : null)
      return label ? `Patchbay：注册新项目「${label}」` : 'Patchbay：注册新项目'
    }
    case 'manage_project_groups': {
      const action = typeof args.action === 'string' ? args.action : ''
      if (action === 'create') {
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : null
        return name ? `Patchbay：新建项目分组「${name}」` : 'Patchbay：新建项目分组'
      }
      if (action === 'reorder') return 'Patchbay：调整项目分组排序'
      return 'Patchbay：更新项目分组'
    }
    case 'update_project':
      return Array.isArray(args.assignments)
        ? `Patchbay：批量整理项目分组（${args.assignments.length} 项）`
        : 'Patchbay：更新项目配置与分组'
    case 'relocate_project': {
      const rootPath =
        typeof args.rootPath === 'string' && args.rootPath.trim() ? args.rootPath.trim() : null
      const folder = rootPath
        ? path.basename(rootPath.replace(/[\\/]+$/, '')) || rootPath
        : null
      return folder ? `Patchbay：修改项目路径至「${folder}」` : 'Patchbay：修改项目路径'
    }
    case 'manage_session_groups': {
      const action = typeof args.action === 'string' ? args.action : ''
      if (action === 'create') {
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : null
        return name ? `Patchbay：新建会话分组「${name}」` : 'Patchbay：新建会话分组'
      }
      if (action === 'reorder') return 'Patchbay：调整会话分组排序'
      return 'Patchbay：更新会话分组'
    }
    case 'list_worktrees':
      return 'Patchbay：列出 Git Worktree'
    case 'get_session_review':
      return 'Patchbay：查看会话变更与谱系'
    case 'get_engine_status':
      return 'Patchbay：查看引擎模型与额度状态'
    default:
      return `Patchbay：${toolName}`
  }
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

export function isAgyWorkerOrTransportDeadError(text: string): boolean {
  const normalized = text.trim()
  if (!normalized) return false
  return (
    /\b(?:front:\s*)?worker(?:\s+#?\d+)?\s+(?:has\s+)?(?:exited|died|crashed|terminated|stopped|closed|gone|unavailable)\b/i.test(
      normalized
    ) ||
    /\b(?:acp|backend|language[\s_-]?server|server)\s+(?:worker|process)\s+(?:has\s+)?(?:exited|died|crashed|terminated|stopped|closed|gone|unavailable)\b/i.test(
      normalized
    ) ||
    /\bfailed\s+to\s+(?:start|spawn|launch|reach|connect(?:\s+to)?)\s+(?:acp\s+)?worker\b/i.test(
      normalized
    ) ||
    /\b(?:broken\s+pipe|transport\s+is\s+closing|ipc\s+channel\s+closed|use\s+of\s+closed\s+network\s+connection)\b/i.test(
      normalized
    ) ||
    /\brpc\s+error:\s*code\s*=\s*(?:Unavailable|Canceled|DeadlineExceeded)\b.*\b(?:transport\s+is\s+closing|broken\s+pipe|worker|EOF)\b/i.test(
      normalized
    ) ||
    /\b(?:sqlite_ext_rc=\d+.*out\s+of\s+memory|runtime:\s*out\s+of\s+memory)\b/i.test(normalized)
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

  if (isAgyWorkerOrTransportDeadError(combined)) {
    return {
      code: 'process-exited',
      fatal: true,
      recoverable: true,
      retireSession: true,
      message: `Antigravity 底层工作进程异常退出或连接中断，已清理失效进程，请点击「恢复会话」或「恢复并重试」续接上下文。（详情：${clampBoundedText(rawMessage, 180)}）`
    }
  }

  return {
    message: rawMessage,
    fatal: false
  }
}

export function buildAgyAutoFallbackModes(availableModes: readonly string[]): string[] {
  if (availableModes.length === 0) {
    return ['accept-edits', 'default']
  }
  const candidates: string[] = []
  if (availableModes.includes('accept-edits')) candidates.push('accept-edits')
  if (availableModes.includes('default')) candidates.push('default')
  return candidates.length > 0 ? candidates : ['default']
}

function toSafeNonNegInt(raw: unknown): number {
  const n = toNum(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor(Math.min(n, Number.MAX_SAFE_INTEGER))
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
 *
 * Safety invariants:
 * - Never fabricates billable tokens when `raw` has no token breakdown (emits `contextOnly: true`
 *   if only context telemetry is available).
 * - Never backfills `contextUsed` from cumulative `totalTokens` (which can exceed the window on
 *   multi-step tool turns and falsely trigger auto-compact).
 */
export function normalizeAgyUsage(
  raw: unknown,
  latestContextUsed?: number,
  latestContextWindow?: number
): UnifiedUsage | undefined {
  const rawUsage = asRecord(raw)
  const safeContextUsed =
    typeof latestContextUsed === 'number' && Number.isFinite(latestContextUsed) && latestContextUsed >= 0
      ? Math.floor(latestContextUsed)
      : undefined
  const safeContextWindow =
    typeof latestContextWindow === 'number' && Number.isFinite(latestContextWindow) && latestContextWindow > 0
      ? Math.floor(latestContextWindow)
      : undefined

  const rawInput = toSafeNonNegInt(rawUsage.inputTokens)
  const outputTokens = toSafeNonNegInt(rawUsage.outputTokens)
  const cachedReadTokens = toSafeNonNegInt(rawUsage.cachedReadTokens)
  const cachedWriteTokens = toSafeNonNegInt(rawUsage.cachedWriteTokens)
  const reasoningTokens = toSafeNonNegInt(rawUsage.thoughtTokens)
  const rawTotal = toSafeNonNegInt(rawUsage.totalTokens)

  const hasBillableComponents =
    rawInput > 0 || outputTokens > 0 || cachedReadTokens > 0 || cachedWriteTokens > 0 || reasoningTokens > 0

  if (!hasBillableComponents) {
    if (safeContextUsed === undefined && safeContextWindow === undefined) {
      return undefined
    }
    return {
      engine: 'agy',
      contextOnly: true,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      contextUsed: safeContextUsed,
      contextWindow: safeContextWindow
    }
  }

  const cachedTotal = cachedReadTokens + cachedWriteTokens
  const effectiveOutput = Math.max(outputTokens, reasoningTokens)
  let inputTokens: number
  if (cachedTotal <= 0) {
    inputTokens = rawInput
  } else if (rawTotal > 0) {
    if (rawInput >= cachedTotal && rawInput + effectiveOutput === rawTotal) {
      // Already inclusive of cached read/write tokens
      inputTokens = rawInput
    } else if (rawInput + cachedTotal + effectiveOutput === rawTotal) {
      // Verified exclusive agy format
      inputTokens = rawInput + cachedTotal
    } else if (rawInput >= cachedTotal && rawInput + outputTokens === rawTotal) {
      inputTokens = rawInput
    } else {
      // Defensive fallback for inconsistent payloads: guarantee inputTokens >= cachedTotal
      inputTokens = rawInput >= cachedTotal ? rawInput : rawInput + cachedTotal
    }
  } else {
    // No totalTokens reported: live agy payloads report uncached inputTokens separately from cached tokens
    inputTokens = rawInput + cachedTotal
  }

  const computedTotal = inputTokens + effectiveOutput
  const totalTokens = rawTotal > 0 ? Math.max(rawTotal, computedTotal) : computedTotal

  return {
    engine: 'agy',
    inputTokens,
    outputTokens: effectiveOutput,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens,
    contextUsed: safeContextUsed,
    contextWindow: safeContextWindow
  }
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

export function parseAgyAvailableModes(sessionResult: Record<string, unknown>): string[] {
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

export function parseAgyAvailableModels(
  sessionResult: Record<string, unknown>,
  defaultModelId?: string | null
): ModelOption[] {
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
      rec.thoughtLevels ??
        rec.thought_levels ??
        rec.supportedThoughtLevels ??
        rec.supportedReasoningEfforts,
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
      ...(defaultModelId && id === defaultModelId ? { isDefault: true } : {}),
      ...(inlineLevels.length > 0 ? { thoughtLevels: inlineLevels } : {}),
      ...(inlineDefault ? { defaultThoughtLevel: inlineDefault } : {})
    })
  }
  return result
}

export type AgyAsyncWaitToolKind = 'swarm_wait' | 'subagent_async' | 'other'

export const AGY_PREMATURE_ASYNC_SILENCE_MS = 15_000

const SWARM_WAIT_TOOL_RE = /\bswarm_wait\b/i
const SUBAGENT_ASYNC_TOOL_RE = /\b(?:invoke_subagent|send_message)\b/i
const WAITING_PLACEHOLDER_ZH_RE =
  /(?:等待|正在等待|静候|稍候)[^\n]{0,30}(?:返回|结果|汇报|回报|完成|响应|消息|回复)/
const WAITING_PLACEHOLDER_EN_RE =
  /\b(?:waiting|awaiting)\s+(?:for\s+)?(?:the\s+)?(?:subagent|worker|agent|result|results|reply|response|report|completion|update)\b/i

export function classifyAgyAsyncWaitTool(
  update: Record<string, unknown>,
  resolvedName: string
): AgyAsyncWaitToolKind {
  const candidates = [
    resolvedName,
    typeof update.title === 'string' ? update.title : '',
    typeof update.name === 'string' ? update.name : '',
    typeof update.toolName === 'string' ? update.toolName : ''
  ]
  for (const raw of candidates) {
    const text = raw.trim()
    if (!text) continue
    if (SWARM_WAIT_TOOL_RE.test(text)) return 'swarm_wait'
    if (SUBAGENT_ASYNC_TOOL_RE.test(text)) return 'subagent_async'
  }
  return 'other'
}

function isShortWaitingPlaceholder(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 240) return false
  if (/^#{1,6}\s/m.test(trimmed)) return false
  return WAITING_PLACEHOLDER_ZH_RE.test(trimmed) || WAITING_PLACEHOLDER_EN_RE.test(trimmed)
}

export interface AgyPrematureAsyncEndInput {
  stopReason: string
  lastToolKind: AgyAsyncWaitToolKind | null
  lastToolName: string | null
  textAfterLastTool: string
  silenceAfterLastActivityMs: number
  silenceThresholdMs?: number
}

export function detectAgyPrematureAsyncEnd(input: AgyPrematureAsyncEndInput): string | null {
  const stopLower = input.stopReason.trim().toLowerCase()
  if (
    stopLower === 'cancelled' ||
    stopLower === 'canceled' ||
    stopLower === 'failed' ||
    stopLower === 'error' ||
    stopLower === 'interrupted'
  ) {
    return null
  }
  if (input.lastToolKind !== 'swarm_wait' && input.lastToolKind !== 'subagent_async') {
    return null
  }

  const trimmedText = input.textAfterLastTool.trim()
  const silenceThreshold = input.silenceThresholdMs ?? AGY_PREMATURE_ASYNC_SILENCE_MS

  if (input.lastToolKind === 'swarm_wait') {
    if (trimmedText.length === 0 || isShortWaitingPlaceholder(trimmedText)) {
      return '检测到会话在执行 swarm_wait 等待蜂群回报后异常提前结束（可能存在子 Agent 漏调工具、蜂群全员静默死锁或底层提前收口），请继续追问核查各 Worker 状态。'
    }
    return null
  }

  const isSilentEnd =
    trimmedText.length === 0 ||
    input.silenceAfterLastActivityMs >= silenceThreshold ||
    isShortWaitingPlaceholder(trimmedText)
  if (!isSilentEnd) return null

  const toolLabel = input.lastToolName?.trim() || 'invoke_subagent'
  return `检测到会话在派发/等待子 Agent（${toolLabel}）后未收到最终汇总即异常提前结束（可能因底层工作进程异常退出、子 Agent 被取消或未回报导致），请核查子任务状态或继续追问恢复。`
}

export interface AgyEmptyOrAbnormalEndInput {
  stopReason: string
  hasTextOutput: boolean
  hasThinkingOutput: boolean
  hasQuestionsOutput: boolean
  toolCallCount: number
  readOnlyBlockedTools?: readonly string[]
  abortedByUser?: boolean
}

export function detectAgyEmptyOrAbnormalEnd(input: AgyEmptyOrAbnormalEndInput): string | null {
  if (input.abortedByUser) return null
  const stopReason = input.stopReason.trim()
  const stopLower = stopReason.toLowerCase()
  const blocked = (input.readOnlyBlockedTools ?? []).map((t) => t.trim()).filter(Boolean)
  const blockedPreview =
    blocked.length > 0
      ? blocked.length <= 2
        ? blocked.join('、')
        : `${blocked.slice(0, 2).join('、')} 等 ${blocked.length} 项`
      : ''

  if (stopLower === 'max_tokens' || stopLower === 'max_output_tokens') {
    return 'Antigravity 输出达到单轮 Token 上限（max_tokens）而异常截断，请继续追问以补全剩余内容。'
  }
  if (stopLower === 'max_turn_requests') {
    return 'Antigravity 达到单轮最大工具调用次数上限（max_turn_requests）而异常提前结束，请继续追问以汇总结论。'
  }
  if (stopLower === 'refusal') {
    return 'Antigravity 拒绝了本次请求（refusal），未生成正常回答。'
  }
  if (stopLower === 'cancelled' || stopLower === 'canceled' || stopLower === 'interrupted') {
    if (blockedPreview) {
      return `只读模式锁已拦截权限请求（${blockedPreview}），导致底层回合被中止且未输出完整回答；可切换至「审批」模式后重试。`
    }
    if (!input.hasTextOutput && !input.hasQuestionsOutput) {
      return 'Antigravity 底层回合被异常中止且未输出回答正文，请点击重试或继续追问。'
    }
    return null
  }
  if (stopLower === 'failed' || stopLower === 'error') {
    return !input.hasTextOutput && !input.hasQuestionsOutput
      ? `Antigravity 本轮异常结束（stopReason=${stopReason}）且未输出回答正文，请点击重试或查看诊断日志。`
      : null
  }

  if (input.hasTextOutput || input.hasQuestionsOutput) {
    return null
  }

  if (blockedPreview) {
    return `只读模式锁已拦截权限请求（${blockedPreview}），Antigravity 未输出回答正文即异常提前结束；可切换至「审批」模式后重试。`
  }
  if (input.toolCallCount > 0) {
    return `Antigravity 完成 ${input.toolCallCount} 次工具调用后未输出回答正文即异常提前结束（stopReason=${stopReason || 'end_turn'}），可能是底层模型空收口或只读/Plan 模式提前终止，请点击重试或继续追问。`
  }
  if (input.hasThinkingOutput) {
    return `Antigravity 完成思考后未输出回答正文即异常提前结束（stopReason=${stopReason || 'end_turn'}），请点击重试或继续追问。`
  }
  return null
}
