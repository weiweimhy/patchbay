import crypto from 'node:crypto'
import fs from 'node:fs'
import {
  clampBoundedText,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import type {
  AgentQuestionItem,
  AgentStepItem,
  AgentStepStatus,
  ModelOption,
  RateLimitInfo,
  RateLimitWindow,
  ToolMutationScope,
  UnifiedErrorCode,
  UnifiedMode,
  UnifiedUsage
} from '@shared/events'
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
}

interface AgySessionRuntime {
  terminalErrorEmitted: boolean
  hasActiveTurn: boolean
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  externalSessionId: string
  mode: UnifiedMode
  turboProcess: boolean
  hostMcpAttached: boolean
  availableModes: string[]
  supportsImagePrompt: boolean
  confirmedModel: string | null
  latestContextUsed?: number
  latestContextWindow?: number
  lastStepsSignature?: string
  lastFocusText?: string
  lastQuestionsSignature?: string
  toolMutations?: Map<string, ToolMutationScope>
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingAgyApproval>
}

const MAX_ACP_IMAGE_BYTES = 15 * 1024 * 1024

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
  private readonly pendingModes = new Map<string, UnifiedMode>()
  private readonly modeUpdateSeq = new Map<string, number>()
  private nextModeSeq = 0
  private readonly clients = new Set<JsonRpcStdioClient>()

  constructor(private readonly options: AgyAcpAdapterOptions = {}) {}

  async ensureSession(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    const wantTurbo = params.mode === 'turbo'
    const existing = this.sessions.get(params.sessionId)
    if (existing && existing.client.isRunning()) {
      if (existing.turboProcess === wantTurbo) {
        existing.callbacks = callbacks
        return existing.externalSessionId
      }
      const preservedExternalId = existing.externalSessionId
      await this.closeSession(params.sessionId)
      if (this.disposed) {
        throw new Error('AgyAcpAdapter disposed during mode process switch')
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

      const supportsHttpMcp = extractAgyHttpMcpCapability(initResult)
      const supportsSystemPromptAppend = extractAgySystemPromptAppendCapability(initResult)
      const hostMcp =
        supportsHttpMcp && this.options.resolveHostMcp
          ? await this.options.resolveHostMcp(params.sessionId).catch(() => null)
          : null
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

      if (!sessionResult) {
        try {
          const created = await client.request('session/new', {
            cwd: params.cwd,
            mcpServers: hostMcpServers,
            ...(hostMcpMeta ? { _meta: hostMcpMeta } : {})
          })
          sessionResult = asRecord(created)
        } catch (err) {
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

      const externalSessionId =
        typeof sessionResult.sessionId === 'string' && sessionResult.sessionId
          ? sessionResult.sessionId
          : crypto.randomUUID()

      const runtime: AgySessionRuntime = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        client,
        externalSessionId,
        mode: params.mode,
        turboProcess: wantTurbo,
        hostMcpAttached,
        availableModes: this.extractAvailableModes(sessionResult),
        supportsImagePrompt: extractAgyImagePromptCapability(initResult),
        confirmedModel: null,
        callbacks,
        terminalErrorEmitted: false,
        hasActiveTurn: false,
        approvals: new Map()
      }
      runtimeHolder.current = runtime
      this.sessions.set(params.sessionId, runtime)
      this.startingClients.delete(params.sessionId)
      callbacks.onExternalSessionId?.(params.sessionId, externalSessionId)

      const models = this.extractAvailableModels(sessionResult)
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

      if (params.model) {
        await this.applyModel(runtime, params.model)
      }

      const pendingMode = this.pendingModes.get(params.sessionId)
      if (pendingMode !== undefined) {
        this.pendingModes.delete(params.sessionId)
        if (pendingMode !== runtime.mode || (pendingMode === 'turbo') !== runtime.turboProcess) {
          await this.setMode(params.sessionId, pendingMode)
          return this.sessions.get(params.sessionId)?.externalSessionId ?? externalSessionId
        }
      }

      return externalSessionId
    } catch (err) {
      await client.kill()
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

    if (params.model && params.model !== runtime.confirmedModel) {
      await this.applyModel(runtime, params.model)
    }

    if (this.abortRequested.has(params.sessionId)) return
    runtime.hasActiveTurn = true
    runtime.lastStepsSignature = undefined
    runtime.lastFocusText = undefined
    runtime.lastQuestionsSignature = undefined
    runtime.toolMutations?.clear()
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
      runtime.hasActiveTurn = false
      runtime.client.stopHeartbeat()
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
        runtime.callbacks.onEvent(sessionId, {
          type: 'warning',
          message: wantTurbo
            ? '权限已切换为完全权限，当前回合将继续运行并自动放行审批；无沙箱进程将在下一回合自动切换。'
            : `权限已切换为 ${mode}，当前回合将继续运行；沙箱隔离进程将在下一回合自动切回（如需立即中止请点击停止）。`
        })
        return
      }
      const { cwd, externalSessionId, confirmedModel, callbacks } = runtime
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

  async abortTurn(sessionId: string): Promise<void> {
    this.abortRequested.add(sessionId)
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) return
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

  private async applyModel(runtime: AgySessionRuntime, modelId: string): Promise<void> {
    try {
      await runtime.client.request('session/set_model', {
        sessionId: runtime.externalSessionId,
        modelId
      })
      runtime.confirmedModel = modelId
    } catch (err) {
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `agy 切换模型至 ${modelId} 未获底层确认（继续沿用 ${runtime.confirmedModel ?? '默认模型'}）：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    }
  }

  private retireRuntime(runtime: AgySessionRuntime): void {
    runtime.client.stopHeartbeat()
    runtime.approvals.clear()
    if (this.sessions.get(runtime.sessionId) === runtime) this.sessions.delete(runtime.sessionId)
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

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
    for (const rt of this.sessions.values()) {
      this.closedGenerations.set(rt.sessionId, (this.closedGenerations.get(rt.sessionId) ?? 0) + 1)
      this.retireRuntime(rt)
    }
    await Promise.all([...this.clients].map(async (client) => {
      await client.kill()
      this.clients.delete(client)
    }))
  }

  disposeAllSync(): void {
    this.disposed = true
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
    for (const rt of this.sessions.values()) {
      this.closedGenerations.set(rt.sessionId, (this.closedGenerations.get(rt.sessionId) ?? 0) + 1)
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
        if (isAgyQuestionToolUpdate(update)) {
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
        const output =
          update.rawOutput == null
            ? undefined
            : typeof update.rawOutput === 'string'
              ? update.rawOutput
              : JSON.stringify(update.rawOutput)
        const mutationCache = (runtime.toolMutations ??= new Map<string, ToolMutationScope>())
        const prevMutation = mutationCache.get(callId)
        const nextMutation = classifyAgyToolCall(update, { hasExisting: prevMutation !== undefined })
        const mutation = mergeToolMutationScopes(prevMutation, nextMutation)
        mutationCache.set(callId, mutation)
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'tool.call',
          callId,
          name,
          argsPreview: clampBoundedText(args, TOOL_ARGS_CORE_MAX_CHARS),
          outputPreview: output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS),
          status,
          mutation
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

    // Patchbay's own internal host MCP tools:
    // - Read-only queries (list_sessions / get_session / list_projects) auto-approve in all modes.
    // - Session management tools (create_session / update_session) auto-approve in auto & turbo modes,
    //   and prompt with a clear Patchbay summary in approve-edits mode.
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
        (PATCHBAY_HOST_MCP_MUTATING_TOOLS.has(hostMcpCall.toolName) &&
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

    // Turbo (full-access) mode: auto-approve any permission prompt without surfacing an approval banner
    if (runtime.mode === 'turbo') {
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
      rawPayload: { kind, summary: toolTitle }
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
      result.push({
        id,
        label: typeof rec.name === 'string' ? rec.name : id,
        description: typeof rec.description === 'string' ? rec.description : undefined
      })
    }
    return result
  }
}
