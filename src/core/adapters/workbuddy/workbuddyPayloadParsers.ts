import { asRecord, toNonEmptyString } from '@shared/runtimeGuards'
import {
  hasBillableUsage,
  type ModelOption,
  type UnifiedErrorCode,
  type UnifiedUsage
} from '@shared/events'
import {
  PATCHBAY_HOST_MCP_ALL_TOOLS,
  PATCHBAY_HOST_MCP_SERVER_NAME
} from '../../mcp/PatchbayHostMcpServer'
import {
  extractAgyCurrentModelId,
  extractAgyThoughtLevelConfig,
  extractPatchbayHostMcpCall
} from '../agy/agyPayloadParsers'

const WORKBUDDY_BANNER_LINE_RE =
  /^(?:CodeBuddy Code HTTP Server|Endpoint\s+https?:\/\/|Web UI\s+https?:\/\/|Auth\s+password|Password\s+|Config\s+|Agent\s+|Permission\s+|Press Ctrl\+C|Listening for channel messages|⚠\s+Authentication is DISABLED|Any local process can execute|through this server\.)/i

const PERSISTENT_PERMISSION_TOKEN_RE =
  /always|session|persist|remember|forever|(?:^|[^a-z])all(?:$|[^a-z])/
const ALLOW_DIRECTION_TOKEN_RE = /(?:^|[^a-z])(allow|approve|permit|grant)(?:$|[^a-z])/
const DENY_DIRECTION_TOKEN_RE = /(?:^|[^a-z])(deny|reject|refuse|block|decline)(?:$|[^a-z])/

const HOST_MCP_PREFIX_PATTERNS = [
  new RegExp(`^(?:mcp__)?${PATCHBAY_HOST_MCP_SERVER_NAME}__([a-z0-9_]+)$`, 'i'),
  new RegExp(`^(?:mcp:)?${PATCHBAY_HOST_MCP_SERVER_NAME}[:/.]([a-z0-9_]+)$`, 'i')
]

export interface ClassifiedWorkBuddyError {
  code: UnifiedErrorCode
  message: string
  recoverable: boolean
}

export function isWorkBuddyBenignBannerLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return true
  return WORKBUDDY_BANNER_LINE_RE.test(trimmed)
}

function normalizePermissionText(value: unknown): string {
  return String(value ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
}

function classifyOptionDirection(opt: Record<string, unknown>): 'allow' | 'deny' | 'conflict' | 'none' {
  const fields = [opt.kind, opt.optionId, opt.id, opt.name]
    .map((v) => normalizePermissionText(v))
    .filter((s) => s.trim().length > 0)
  let hasAllow = false
  let hasDeny = false
  for (const text of fields) {
    if (ALLOW_DIRECTION_TOKEN_RE.test(text)) hasAllow = true
    if (DENY_DIRECTION_TOKEN_RE.test(text)) hasDeny = true
  }
  if (hasAllow && hasDeny) return 'conflict'
  if (hasAllow) return 'allow'
  if (hasDeny) return 'deny'
  return 'none'
}

/**
 * Extracts a strictly one-shot permission option ID for the requested direction ('allow' | 'deny').
 * Validates EVERY identifier field (`kind`, `optionId`, `id`, `name`) so that:
 * - No persistent permission token (`always`, `session`, `persist`, `all`, ...) can pass;
 * - No directional mismatch (e.g. `{ kind: 'reject_once', optionId: 'allow_once' }`) can pass;
 * - No duplicate optionId with conflicting semantics across options can be selected.
 */
export function pickStrictOneShotOptionId(
  options: readonly Record<string, unknown>[],
  direction: 'allow' | 'deny'
): string | null {
  const kindRe =
    direction === 'allow' ? /^(allow|approve)[_-]once$/i : /^(deny|reject)[_-]once$/i

  // Detect duplicate optionIds that carry conflicting or differing semantics across entries
  const seenDirectionById = new Map<string, string>()
  const poisonedIds = new Set<string>()
  for (const opt of options) {
    const chosenId = toNonEmptyString(opt.optionId) ?? toNonEmptyString(opt.id)
    if (!chosenId) continue
    const sig = `${classifyOptionDirection(opt)}:${toNonEmptyString(opt.kind)?.toLowerCase() ?? ''}`
    const prev = seenDirectionById.get(chosenId)
    if (prev !== undefined && prev !== sig) {
      poisonedIds.add(chosenId)
    } else {
      seenDirectionById.set(chosenId, sig)
    }
  }

  for (const opt of options) {
    const chosenId = toNonEmptyString(opt.optionId) ?? toNonEmptyString(opt.id)
    if (!chosenId || poisonedIds.has(chosenId)) continue

    const combinedSemantics = normalizePermissionText(
      [opt.kind, opt.optionId, opt.id, opt.name].join(' ')
    )
    if (PERSISTENT_PERMISSION_TOKEN_RE.test(combinedSemantics)) {
      continue
    }
    if (PERSISTENT_PERMISSION_TOKEN_RE.test(normalizePermissionText(chosenId))) {
      continue
    }

    // All semantic fields must consistently match the target direction with zero conflict
    if (classifyOptionDirection(opt) !== direction) {
      continue
    }

    const kindStr = toNonEmptyString(opt.kind)
    if (kindStr) {
      if (!kindRe.test(kindStr)) continue
      return chosenId
    }
    if (kindRe.test(chosenId)) {
      return chosenId
    }
  }
  return null
}

/**
 * Normalizes WorkBuddy / CodeBuddy tool call payloads so downstream AGY-shared classifiers,
 * diff preview extractors, and approval target extractors see `rawInput` consistently even
 * when WorkBuddy sends arguments under `input`, `arguments`, or `args`.
 */
export function normalizeWorkBuddyToolCall(
  toolCall: Record<string, unknown>
): Record<string, unknown> {
  if (toolCall.rawInput !== undefined) return toolCall
  const fallbackInput = toolCall.input ?? toolCall.arguments ?? toolCall.args
  if (fallbackInput === undefined) return toolCall
  return {
    ...toolCall,
    rawInput: fallbackInput
  }
}

function parseMaybeJsonArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return {}
      }
    }
  }
  return {}
}

/**
 * Recognizes Patchbay Host MCP calls emitted by WorkBuddy / CodeBuddy CLI, supporting both:
 * 1. AGY-style `{ name: 'call_mcp_tool', rawInput: { ServerName: 'patchbay', ToolName, Arguments } }`
 * 2. CodeBuddy/Claude-style `{ name/title: 'mcp__patchbay__<toolName>' | 'patchbay__<toolName>', input/rawInput/arguments }`
 */
export function extractWorkBuddyHostMcpCall(
  toolCall: Record<string, unknown>
): { toolName: string; arguments: Record<string, unknown> } | null {
  const normalized = normalizeWorkBuddyToolCall(toolCall)
  const agyMatched = extractPatchbayHostMcpCall(normalized)
  if (agyMatched) return agyMatched

  const candidates = [
    toNonEmptyString(normalized.name),
    toNonEmptyString(normalized.title)
  ].filter((v): v is string => Boolean(v))

  for (const rawLabel of candidates) {
    const token = rawLabel.trim().split(/\s+/)[0] ?? ''
    if (!token) continue
    for (const pattern of HOST_MCP_PREFIX_PATTERNS) {
      const m = pattern.exec(token)
      const toolName = m?.[1]?.trim()
      if (toolName && PATCHBAY_HOST_MCP_ALL_TOOLS.has(toolName)) {
        return {
          toolName,
          arguments: parseMaybeJsonArgs(normalized.rawInput)
        }
      }
    }
  }
  return null
}

export function isWorkBuddyCancelledStopReason(stopReason: string | null | undefined): boolean {
  const normalized = (stopReason ?? '').trim().toLowerCase()
  return normalized === 'cancelled' || normalized === 'canceled' || normalized === 'interrupted'
}

export function isWorkBuddyErrorStopReason(stopReason: string | null | undefined): boolean {
  const normalized = (stopReason ?? '').trim().toLowerCase()
  return (
    normalized === 'error' ||
    normalized === 'failed' ||
    normalized === 'error-interrupted' ||
    normalized === 'error_interrupted'
  )
}

export function parseWorkBuddyAvailableModels(
  sessionResult: Record<string, unknown>,
  fallbackDefaultModelId?: string | null
): ModelOption[] {
  const modelsObj = asRecord(sessionResult.models)
  const rawModels = Array.isArray(modelsObj.availableModels)
    ? modelsObj.availableModels
    : Array.isArray(sessionResult.availableModels)
      ? sessionResult.availableModels
      : []

  const currentModelId =
    toNonEmptyString(modelsObj.currentModelId) ??
    extractAgyCurrentModelId(sessionResult) ??
    fallbackDefaultModelId ??
    null

  const globalThoughtConfig = extractAgyThoughtLevelConfig(sessionResult)
  const parsed: ModelOption[] = []
  const seen = new Set<string>()

  for (const item of rawModels) {
    const rec = asRecord(item)
    const id = toNonEmptyString(rec.modelId) ?? toNonEmptyString(rec.id)
    if (!id || seen.has(id)) continue
    seen.add(id)

    const label = toNonEmptyString(rec.name) ?? id
    const description = toNonEmptyString(rec.description) ?? undefined
    const meta = asRecord(rec._meta)
    const rawEfforts = Array.isArray(meta.effortOptions) ? meta.effortOptions : []
    const effortValues = rawEfforts
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim()
        const entryRec = asRecord(entry)
        return toNonEmptyString(entryRec.value) ?? toNonEmptyString(entryRec.id) ?? ''
      })
      .filter((v) => v.length > 0)

    const supportsReasoning = meta.supportsReasoning !== false
    const thoughtLevels =
      supportsReasoning && effortValues.length > 0
        ? effortValues
        : supportsReasoning && globalThoughtConfig?.options.length
          ? [...globalThoughtConfig.options]
          : undefined

    parsed.push({
      id,
      label,
      ...(description ? { description } : {}),
      isDefault: currentModelId ? id === currentModelId : parsed.length === 0,
      ...(thoughtLevels && thoughtLevels.length > 0 ? { thoughtLevels } : {}),
      ...(thoughtLevels && thoughtLevels.length > 0 && globalThoughtConfig?.currentValue
        ? { defaultThoughtLevel: globalThoughtConfig.currentValue }
        : {})
    })
  }

  return parsed
}

export function normalizeWorkBuddyUsage(
  rawUsage: unknown,
  fallbackContext?: { used?: number; window?: number }
): UnifiedUsage | undefined {
  const usage = asRecord(rawUsage)
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0

  const inputTokens = num(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens)
  const outputTokens = num(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens)
  const cachedReadTokens = num(
    usage.cachedReadTokens ?? usage.cached_read_tokens ?? usage.cacheReadInputTokens
  )
  const cachedWriteTokens = num(
    usage.cachedWriteTokens ?? usage.cached_write_tokens ?? usage.cacheCreationInputTokens
  )
  const reasoningTokens = num(
    usage.thoughtTokens ?? usage.reasoningTokens ?? usage.reasoning_tokens
  )
  const rawTotal = num(usage.totalTokens ?? usage.total_tokens)
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + reasoningTokens

  const contextUsed =
    typeof usage.used === 'number' && Number.isFinite(usage.used) && usage.used >= 0
      ? Math.floor(usage.used)
      : fallbackContext?.used
  const contextWindow =
    typeof usage.size === 'number' && Number.isFinite(usage.size) && usage.size > 0
      ? Math.floor(usage.size)
      : fallbackContext?.window

  const candidate: UnifiedUsage = {
    engine: 'workbuddy',
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens,
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {})
  }

  if (hasBillableUsage(candidate)) {
    return candidate
  }
  if (contextUsed !== undefined || contextWindow !== undefined) {
    return {
      engine: 'workbuddy',
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      contextOnly: true,
      ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {})
    }
  }
  return undefined
}

export function classifyWorkBuddyRpcError(err: unknown): ClassifiedWorkBuddyError {
  const rawMsg = err instanceof Error ? err.message : String(err)
  const dataRec =
    err && typeof err === 'object' && 'data' in err
      ? asRecord((err as { data?: unknown }).data)
      : {}
  const details = toNonEmptyString(dataRec.details)
  const category = toNonEmptyString(dataRec.category)?.toLowerCase() ?? ''
  const combined = `${rawMsg} ${details ?? ''}`.trim()

  if (
    category === 'auth' ||
    /authentication required|please use \/login|unauthorized|not logged in|invalid token/i.test(
      combined
    )
  ) {
    return {
      code: 'unauthorized',
      recoverable: true,
      message:
        'WorkBuddy CLI 未登录：请先安装独立版 CLI（npm install -g @tencent-ai/codebuddy-code）并在终端运行 codebuddy 完成登录，或在设置页检查 WorkBuddy CLI 路径。'
    }
  }
  if (/rate.?limit|429|too many requests|quota/i.test(combined)) {
    return {
      code: 'rate-limit',
      recoverable: true,
      message: `WorkBuddy 触发速率或额度限制：${details ?? rawMsg}`
    }
  }
  if (/context.*(length|limit|window)|token.*limit|too many tokens/i.test(combined)) {
    return {
      code: 'context-window',
      recoverable: true,
      message: `WorkBuddy 上下文窗口已达上限，请执行 /compact 压缩或开启新会话：${details ?? rawMsg}`
    }
  }
  if (/session.*not found|unknown session|invalid session/i.test(combined)) {
    return {
      code: 'session-not-found',
      recoverable: true,
      message: `WorkBuddy 历史会话已失效，将自动创建新会话：${details ?? rawMsg}`
    }
  }
  if (/model.*not found|unsupported model|unknown model/i.test(combined)) {
    return {
      code: 'model-not-found',
      recoverable: true,
      message: `WorkBuddy 模型不可用：${details ?? rawMsg}`
    }
  }
  if (/overload|503|502|service unavailable/i.test(combined)) {
    return {
      code: 'server-overloaded',
      recoverable: true,
      message: `WorkBuddy 服务端暂时繁忙，请稍后重试：${details ?? rawMsg}`
    }
  }
  return {
    code: 'unknown',
    recoverable: true,
    message: details ?? rawMsg
  }
}
