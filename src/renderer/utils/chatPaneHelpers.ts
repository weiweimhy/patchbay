import type { ChatMessage, ChatToolCallItem, PendingApproval } from '@shared/types'
import { summarizeToolCall } from './chatProcessSummary'
import type { VirtualRange } from './virtualList'

export type ApprovalRiskLevel = 'high' | 'medium'

export interface ApprovalRiskMeta {
  level: ApprovalRiskLevel
  kindLabel: string
  riskBadge: string
  hint: string
}

export interface ApprovalPayloadHighlight {
  label: string
  value: string
}

export interface ApprovalPayloadPreview {
  hasPayload: boolean
  highlights: ApprovalPayloadHighlight[]
  rawJson: string
  truncated: boolean
}

export interface ToolCallFileTarget {
  rawPath: string
  startLine?: number
  endLine?: number
}

export interface PendingFoldInheritance {
  sessionId: string
  turnKey: string | null
  prevLastAssistantId: string | null
  thinkingOpen: boolean
  toolsOpen: boolean
}

export interface InheritedFoldPreference {
  thinkingOpen: boolean
  toolsOpen: boolean
}

const DEFAULT_PAYLOAD_MAX_CHARS = 16_000
const LONG_ASSISTANT_CHARS = 600
const LONG_ASSISTANT_LINES = 14

export function resolveApprovalRiskMeta(kind: PendingApproval['kind']): ApprovalRiskMeta {
  if (kind === 'command') {
    return {
      level: 'high',
      kindLabel: '命令执行',
      riskBadge: '高风险命令',
      hint: '将在本机 Shell 中执行指令，请展开核对完整命令与工作目录'
    }
  }
  if (kind === 'file') {
    return {
      level: 'medium',
      kindLabel: '文件修改',
      riskBadge: '写入工作区',
      hint: '将改动工作区文件内容，可通过右侧 Diff 审阅或回撤'
    }
  }
  return {
    level: 'medium',
    kindLabel: '敏感操作',
    riskBadge: '需确认',
    hint: '请核对操作摘要与原始负载参数'
  }
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function formatFieldValue(val: unknown): string | null {
  if (typeof val === 'string') {
    const trimmed = val.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (Array.isArray(val)) {
    const parts = val
      .map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item) : null))
      .filter((s): s is string => Boolean(s && s.trim()))
    return parts.length > 0 ? parts.join(' ') : null
  }
  return null
}

function collectCandidateRecords(rawPayload: unknown): Record<string, unknown>[] {
  const root = asRecord(rawPayload)
  if (!root) return []
  const records: Record<string, unknown>[] = [root]
  for (const nestedKey of ['params', 'input', 'arguments', 'args', 'toolCall', 'payload']) {
    const nested = asRecord(root[nestedKey])
    if (nested) records.push(nested)
  }
  return records
}

function pickFirstHighlight(
  records: Record<string, unknown>[],
  keys: string[]
): string | null {
  for (const rec of records) {
    for (const key of keys) {
      const val = formatFieldValue(rec[key])
      if (val) return val
    }
  }
  return null
}

function safePrettyJson(value: unknown, maxChars: number): { text: string; truncated: boolean } {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return { text: '', truncated: false }
    if (trimmed.length > maxChars) {
      return { text: `${trimmed.slice(0, maxChars)}\n… (已截断，超出 ${maxChars} 字符)`, truncated: true }
    }
    return { text: trimmed, truncated: false }
  }

  const seen = new WeakSet<object>()
  let serialized = ''
  try {
    serialized =
      JSON.stringify(
        value,
        (_key, val: unknown) => {
          if (typeof val === 'bigint') return val.toString()
          if (val && typeof val === 'object') {
            if (seen.has(val)) return '[Circular]'
            seen.add(val)
          }
          return val
        },
        2
      ) ?? ''
  } catch {
    serialized = String(value)
  }

  if (serialized.length > maxChars) {
    return {
      text: `${serialized.slice(0, maxChars)}\n… (已截断，超出 ${maxChars} 字符)`,
      truncated: true
    }
  }
  return { text: serialized, truncated: false }
}

/**
 * Formats an approval request's rawPayload for collapsible inspection,
 * extracting key command/path/cwd/reason highlights plus pretty-printed JSON.
 */
export function formatApprovalPayloadPreview(
  rawPayload: unknown,
  maxChars = DEFAULT_PAYLOAD_MAX_CHARS
): ApprovalPayloadPreview {
  if (rawPayload === null || rawPayload === undefined) {
    return { hasPayload: false, highlights: [], rawJson: '', truncated: false }
  }

  if (typeof rawPayload === 'string' && rawPayload.trim().length === 0) {
    return { hasPayload: false, highlights: [], rawJson: '', truncated: false }
  }

  if (
    typeof rawPayload === 'object' &&
    !Array.isArray(rawPayload) &&
    Object.keys(rawPayload as Record<string, unknown>).length === 0
  ) {
    return { hasPayload: false, highlights: [], rawJson: '', truncated: false }
  }

  const records = collectCandidateRecords(rawPayload)
  const highlights: ApprovalPayloadHighlight[] = []
  const pushIfPresent = (label: string, keys: string[]) => {
    const val = pickFirstHighlight(records, keys)
    if (val && !highlights.some((h) => h.label === label && h.value === val)) {
      highlights.push({ label, value: val })
    }
  }

  pushIfPresent('命令', ['command', 'CommandLine', 'cmd', 'parsedCmd', 'argv'])
  pushIfPresent('目录', ['cwd', 'workdir', 'workingDirectory', 'dir'])
  pushIfPresent('路径', ['path', 'Path', 'filePath', 'file_path', 'targetFile', 'TargetFile', 'files'])
  pushIfPresent('说明', ['reason', 'justification', 'description'])

  const { text: rawJson, truncated } = safePrettyJson(rawPayload, maxChars)
  return {
    hasPayload: rawJson.length > 0 || highlights.length > 0,
    highlights,
    rawJson,
    truncated
  }
}

function tryReadArgsObject(rawArgs: string): Record<string, unknown> | null {
  const trimmed = rawArgs.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fallback regex extraction for truncated JSON previews
  }

  const fallback: Record<string, unknown> = {}
  const strRe = /"(Path|path|file_path|filePath|TargetFile|targetFile)"\s*:\s*"((?:\\.|[^"\\])*)"/g
  let match: RegExpExecArray | null
  while ((match = strRe.exec(trimmed)) !== null) {
    try {
      fallback[match[1]] = JSON.parse(`"${match[2]}"`)
    } catch {
      fallback[match[1]] = match[2]
    }
  }
  const numRe = /"(StartLine|EndLine|startLine|endLine)"\s*:\s*(\d+)/g
  while ((match = numRe.exec(trimmed)) !== null) {
    fallback[match[1]] = Number(match[2])
  }
  return Object.keys(fallback).length > 0 ? fallback : null
}

function normalizeExtractedPath(raw: string): string {
  return raw.trim().replace(/^\/+([A-Za-z]:[\\/])/, '$1')
}

function readOptionalPositiveInt(obj: Record<string, unknown> | null, keys: string[]): number | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return Math.floor(val)
    }
  }
  return undefined
}

/**
 * Extracts a clickable workspace file target (and optional line range) from a tool call.
 */
export function extractToolCallFileTarget(tc: ChatToolCallItem): ToolCallFileTarget | null {
  const rawName = (tc.name || '').trim()
  const parsedArgs = tc.argsPreview ? tryReadArgsObject(tc.argsPreview) : null
  const startLine = readOptionalPositiveInt(parsedArgs, ['StartLine', 'startLine'])
  const endLine = readOptionalPositiveInt(parsedArgs, ['EndLine', 'endLine'])

  const filePrefixMatch = rawName.match(/^File\s+(.+)$/i)
  if (filePrefixMatch && filePrefixMatch[1].trim()) {
    return {
      rawPath: normalizeExtractedPath(filePrefixMatch[1]),
      startLine,
      endLine
    }
  }

  if (parsedArgs) {
    for (const key of ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'targetFile']) {
      const val = parsedArgs[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        return {
          rawPath: normalizeExtractedPath(val),
          startLine,
          endLine
        }
      }
    }
  }

  return null
}

/**
 * Returns the trailing filename of a POSIX or Windows path for compact badges.
 */
export function extractFileBaseName(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : filePath
}

/**
 * Real container overflow predicate for showing the floating scroll-to-bottom button
 * (no arbitrary `messages.length > 2` gate).
 */
export function shouldShowScrollToBottom(metrics: {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
  threshold?: number
}): boolean {
  const threshold = metrics.threshold ?? 80
  const overflow = metrics.scrollHeight - metrics.clientHeight
  if (!Number.isFinite(overflow) || overflow <= threshold) return false
  const distanceFromBottom = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight
  return distanceFromBottom > threshold
}

/**
 * Determines whether an assistant message is long enough to merit a bottom copy action.
 */
export function isLongAssistantMessage(content: string): boolean {
  if (!content) return false
  if (content.length >= LONG_ASSISTANT_CHARS) return true
  return content.split(/\r\n|\n/).length >= LONG_ASSISTANT_LINES
}

/**
 * Formats a compact single-line summary of failed tools for settled (non-streaming) batches.
 */
export function formatSettledToolErrorsSummary(errorTools: ChatToolCallItem[]): string {
  if (errorTools.length === 0) return ''
  const first = summarizeToolCall(errorTools[errorTools.length - 1])
  const head = first.detail ? `${first.title} · ${first.detail}` : first.title
  if (errorTools.length === 1) return head
  return `${head} 等 ${errorTools.length} 项失败`
}

/**
 * Adjusts virtual list bottom CSS padding so total scroll height stays exact with
 * flex `gap` across all scroll windows (zero 18px jump when virtual edges toggle).
 */
export function computeVirtualListPaddingBottom(
  range: Pick<VirtualRange, 'endIndex' | 'paddingBottom'>,
  itemCount: number,
  visibleCount: number,
  gap: number
): number {
  const base = Math.max(0, range.paddingBottom)
  if (visibleCount <= 0 || range.endIndex >= itemCount || gap <= 0) {
    return base
  }
  return base + gap
}

/**
 * Maps user-opened streaming fold preferences onto the newly persisted assistant message
 * once streaming finishes and the DB message arrives.
 */
export function resolveInheritedFoldOnSettle(
  pending: PendingFoldInheritance | null | undefined,
  messages: ReadonlyArray<Pick<ChatMessage, 'id' | 'role'>>,
  sessionId: string
): { messageId: string; preference: InheritedFoldPreference } | null {
  if (!pending || pending.sessionId !== sessionId) return null
  if (!pending.thinkingOpen && !pending.toolsOpen) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'assistant') {
      if (msg.id !== pending.prevLastAssistantId) {
        return {
          messageId: msg.id,
          preference: {
            thinkingOpen: pending.thinkingOpen,
            toolsOpen: pending.toolsOpen
          }
        }
      }
      return null
    }
  }
  return null
}
