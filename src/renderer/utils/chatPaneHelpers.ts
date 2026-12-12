import type { UnifiedEvent } from '@shared/events'
import { asRecordOrNull as asRecord } from '@shared/runtimeGuards'
import type {
  ChatMessage,
  ChatToolCallItem,
  FileDiffSummary,
  InterruptedSessionRecoveryItem,
  PendingApproval,
  Session,
  SessionRecoverableError
} from '@shared/types'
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
  stepsOpen?: boolean
  showSucceededTools?: boolean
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
 * Real container overflow predicate for showing the floating scroll-to-top button
 * once the user has scrolled meaningfully down a long conversation.
 */
export function shouldShowScrollToTop(metrics: {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
  threshold?: number
}): boolean {
  const threshold = metrics.threshold ?? 240
  const overflow = metrics.scrollHeight - metrics.clientHeight
  if (!Number.isFinite(overflow) || overflow <= threshold) return false
  return metrics.scrollTop > threshold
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

export const CHAT_MESSAGES_BASE_PADDING_BOTTOM = 0
export const CHAT_BOTTOM_BREATHING_MIN_PX = 160
export const CHAT_BOTTOM_BREATHING_MAX_PX = 280
export const CHAT_BOTTOM_BREATHING_VIEWPORT_RATIO = 0.3
export const CHAT_LATEST_TURN_TARGET_ZONE_RATIO = 0.74

export interface ChatBottomSpacerInput {
  viewportHeight: number
  latestTurnHeight: number
  hasContent: boolean
  basePaddingBottom?: number
}

/**
 * Finds the message index where the latest conversational turn starts (the most recent
 * user prompt, falling back to the final message if no user message exists).
 */
export function findLatestTurnStartIndex(
  messages: ReadonlyArray<Pick<ChatMessage, 'role'>>
): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return i
  }
  return messages.length > 0 ? messages.length - 1 : -1
}

/**
 * Computes extra bottom breathing space below the conversation stream so:
 * - A newly submitted prompt + early streaming response sits comfortably in the upper-middle
 *   viewport with generous whitespace above the composer (instead of hugging the bottom edge).
 * - As the reply grows downward, the spacer shrinks proportionally so the prompt stays visually
 *   anchored until the reply fills the reading zone.
 * - After a reply settles (including long replies), users can still scroll down to reveal a
 *   generous blank cushion (~30% of viewport, 160–280px) above the composer.
 */
export function computeChatBottomSpacerHeight(input: ChatBottomSpacerInput): number {
  if (!input.hasContent) return 0
  const vh =
    Number.isFinite(input.viewportHeight) && input.viewportHeight > 0
      ? Math.round(input.viewportHeight)
      : 0
  if (vh <= 0) return 0

  const basePadding =
    Number.isFinite(input.basePaddingBottom) && (input.basePaddingBottom ?? 0) >= 0
      ? Math.round(input.basePaddingBottom ?? CHAT_MESSAGES_BASE_PADDING_BOTTOM)
      : CHAT_MESSAGES_BASE_PADDING_BOTTOM

  const minTotalBreathing = Math.max(
    CHAT_BOTTOM_BREATHING_MIN_PX,
    Math.min(CHAT_BOTTOM_BREATHING_MAX_PX, Math.round(vh * CHAT_BOTTOM_BREATHING_VIEWPORT_RATIO))
  )
  const clampedMinBreathing = Math.min(minTotalBreathing, Math.round(vh * 0.38))
  const targetTurnZone = Math.round(vh * CHAT_LATEST_TURN_TARGET_ZONE_RATIO)
  const turnHeight =
    Number.isFinite(input.latestTurnHeight) && input.latestTurnHeight > 0
      ? Math.round(input.latestTurnHeight)
      : 0

  const desiredTotalBreathing =
    turnHeight > 0
      ? Math.max(clampedMinBreathing, targetTurnZone - turnHeight)
      : clampedMinBreathing

  return Math.max(0, desiredTotalBreathing - basePadding)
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

export const MAX_SCROLL_ANCHOR_SESSIONS = 20

export interface SessionScrollAnchor {
  atBottom: boolean
  topMessageId: string | null
  topOffsetPx: number
  scrollTop: number
}

/**
 * Bounded LRU cache of per-session scroll anchors (most recent 20 sessions by default)
 * so switching back to a non-bottom session restores the user's exact reading position.
 */
export class SessionScrollAnchorCache {
  private readonly entries = new Map<string, SessionScrollAnchor>()
  private readonly maxEntries: number

  constructor(maxEntries = MAX_SCROLL_ANCHOR_SESSIONS) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  get size(): number {
    return this.entries.size
  }

  get(sessionId: string): SessionScrollAnchor | undefined {
    const existing = this.entries.get(sessionId)
    if (!existing) return undefined
    // Refresh LRU recency
    this.entries.delete(sessionId)
    this.entries.set(sessionId, existing)
    return existing
  }

  set(sessionId: string, anchor: SessionScrollAnchor): void {
    if (this.entries.has(sessionId)) {
      this.entries.delete(sessionId)
    }
    this.entries.set(sessionId, {
      atBottom: Boolean(anchor.atBottom),
      topMessageId: anchor.topMessageId,
      topOffsetPx: Number.isFinite(anchor.topOffsetPx) ? Math.max(0, anchor.topOffsetPx) : 0,
      scrollTop: Number.isFinite(anchor.scrollTop) ? Math.max(0, anchor.scrollTop) : 0
    })
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId)
  }

  clear(): void {
    this.entries.clear()
  }

  keys(): string[] {
    return [...this.entries.keys()]
  }
}

export interface ChatSearchMatch {
  messageIndex: number
  messageId: string
  matchedFields: Array<'content' | 'thinking' | 'toolCalls' | 'steps'>
}

export interface ChatSearchOptions {
  includeThinking?: boolean
  includeToolCalls?: boolean
}

/**
 * Pure in-memory search across session messages matching content (plus checkpoint summary & warnings),
 * and optionally toolCall names/outputs, steps, and thinking traces (including collapsed sections).
 */
export function searchChatMessages(
  messages: ReadonlyArray<
    Pick<
      ChatMessage,
      'id' | 'role' | 'content' | 'thinking' | 'toolCalls' | 'steps' | 'stepsExplanation' | 'warnings' | 'checkpoint'
    >
  >,
  rawQuery: string,
  options?: ChatSearchOptions
): ChatSearchMatch[] {
  const needle = rawQuery.trim().toLowerCase()
  if (!needle || messages.length === 0) return []

  const includeThinking = options?.includeThinking ?? true
  const includeToolCalls = options?.includeToolCalls ?? true
  const matches: ChatSearchMatch[] = []

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    const matchedFields: Array<'content' | 'thinking' | 'toolCalls' | 'steps'> = []

    const primaryText =
      msg.role === 'checkpoint' && msg.checkpoint
        ? `${msg.checkpoint.checkpointId}\n${msg.checkpoint.summaryMarkdown}\n${msg.content}`
        : msg.content
    const warningHit = Boolean(
      msg.warnings && msg.warnings.some((w) => w && w.toLowerCase().includes(needle))
    )
    if ((primaryText && primaryText.toLowerCase().includes(needle)) || warningHit) {
      matchedFields.push('content')
    }

    if (includeThinking && msg.thinking && msg.thinking.toLowerCase().includes(needle)) {
      matchedFields.push('thinking')
    }

    if (
      includeToolCalls &&
      msg.toolCalls &&
      msg.toolCalls.some(
        (tc) =>
          (tc.name && tc.name.toLowerCase().includes(needle)) ||
          (tc.outputPreview && tc.outputPreview.toLowerCase().includes(needle))
      )
    ) {
      matchedFields.push('toolCalls')
    }

    if (
      includeToolCalls &&
      ((msg.steps && msg.steps.some((s) => s.title && s.title.toLowerCase().includes(needle))) ||
        (msg.stepsExplanation && msg.stepsExplanation.toLowerCase().includes(needle)))
    ) {
      matchedFields.push('steps')
    }

    if (matchedFields.length > 0) {
      matches.push({
        messageIndex: i,
        messageId: msg.id,
        matchedFields
      })
    }
  }

  return matches
}

/**
 * Circular next/previous index stepper for in-session search navigation.
 */
export function stepChatSearchIndex(
  currentIndex: number,
  totalMatches: number,
  direction: 1 | -1
): number {
  if (!Number.isFinite(totalMatches) || totalMatches <= 0) return -1
  const count = Math.floor(totalMatches)
  if (!Number.isFinite(currentIndex) || currentIndex < 0 || currentIndex >= count) {
    return direction === 1 ? 0 : count - 1
  }
  return (Math.floor(currentIndex) + direction + count) % count
}

export interface ChatSearchShortcutContext {
  hasActiveSession: boolean
  hasBlockingModal: boolean
  targetInCodeMirror: boolean
  targetInTerminal: boolean
  targetInModal: boolean
}

/**
 * Domain guard deciding whether ChatPane should intercept Ctrl/Cmd+F for in-session search.
 */
export function shouldCaptureChatSearchShortcut(ctx: ChatSearchShortcutContext): boolean {
  if (!ctx.hasActiveSession) return false
  if (ctx.hasBlockingModal || ctx.targetInModal) return false
  if (ctx.targetInCodeMirror || ctx.targetInTerminal) return false
  return true
}

export const MAX_EXPANDED_CODE_SCOPE_ENTRIES = 200

export function makeCodeBlockKey(scopeId: string, blockIndex: number): string {
  return `${scopeId}:${blockIndex}`
}

/**
 * Updates per-message/scope code block expand states while bounding total tracked scopes.
 */
export function updateExpandedCodeBlockMap(
  prev: Record<string, Record<number, boolean>>,
  scopeId: string,
  blockIndex: number,
  expanded: boolean,
  maxScopes = MAX_EXPANDED_CODE_SCOPE_ENTRIES
): Record<string, Record<number, boolean>> {
  const prevScope = prev[scopeId]
  if (prevScope && prevScope[blockIndex] === expanded) {
    return prev
  }
  const next: Record<string, Record<number, boolean>> = {
    ...prev,
    [scopeId]: {
      ...(prevScope ?? {}),
      [blockIndex]: expanded
    }
  }
  const keys = Object.keys(next)
  if (keys.length > maxScopes) {
    const excess = keys.length - maxScopes
    for (let i = 0; i < excess; i++) {
      delete next[keys[i]!]
    }
  }
  return next
}

/**
 * Resolves whether the current session error card can offer one-click CLI resume.
 * When `recoverableError` explicitly marks `recoverable === false`, returns `false`
 * even if `session.status === 'error'` so fatal errors remain dismissible.
 */
export function resolveCanResumeSession(
  sessionStatus: Session['status'] | null | undefined,
  recoverableError: Pick<SessionRecoverableError, 'recoverable'> | null | undefined
): boolean {
  if (!sessionStatus) return false
  if (recoverableError) {
    return recoverableError.recoverable === true
  }
  return sessionStatus === 'error'
}

/**
 * Prunes stale entries from a string-keyed record, preserving object identity
 * when no keys were removed.
 */
export function pruneRecordByAllowedKeys<T>(
  prev: Record<string, T>,
  allowedKeys: Iterable<string>
): Record<string, T> {
  const keys = Object.keys(prev)
  if (keys.length === 0) return prev
  const allowed = allowedKeys instanceof Set ? allowedKeys : new Set(allowedKeys)
  let changed = false
  for (const key of keys) {
    if (!allowed.has(key)) {
      changed = true
      break
    }
  }
  if (!changed) return prev
  const next: Record<string, T> = {}
  for (const key of keys) {
    if (allowed.has(key)) {
      next[key] = prev[key]!
    }
  }
  return next
}

/**
 * Finds the latest failed tool call ID so clicking the collapsed red error summary
 * opens and focuses the most recent failure directly.
 */
export function findLastErrorToolCallId(
  toolCalls: ReadonlyArray<Pick<ChatToolCallItem, 'callId' | 'status'>>
): string | null {
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const tc = toolCalls[i]
    if (tc && tc.status === 'error') {
      return tc.callId
    }
  }
  return null
}

export const MAX_MESSAGE_FOLD_ENTRIES = 300

export function updateMessageFoldStateMap(
  prev: Record<string, InheritedFoldPreference>,
  messageId: string,
  patch: Partial<InheritedFoldPreference>,
  maxEntries = MAX_MESSAGE_FOLD_ENTRIES
): Record<string, InheritedFoldPreference> {
  const existing = prev[messageId] ?? { thinkingOpen: false, toolsOpen: false }
  const nextPref: InheritedFoldPreference = {
    thinkingOpen: patch.thinkingOpen ?? existing.thinkingOpen,
    toolsOpen: patch.toolsOpen ?? existing.toolsOpen,
    ...(patch.stepsOpen !== undefined || existing.stepsOpen !== undefined
      ? { stepsOpen: patch.stepsOpen ?? existing.stepsOpen }
      : {}),
    ...(patch.showSucceededTools !== undefined || existing.showSucceededTools !== undefined
      ? { showSucceededTools: patch.showSucceededTools ?? existing.showSucceededTools }
      : {})
  }
  if (
    prev[messageId] &&
    existing.thinkingOpen === nextPref.thinkingOpen &&
    existing.toolsOpen === nextPref.toolsOpen &&
    existing.stepsOpen === nextPref.stepsOpen &&
    existing.showSucceededTools === nextPref.showSucceededTools
  ) {
    return prev
  }
  const next: Record<string, InheritedFoldPreference> = {
    ...prev,
    [messageId]: nextPref
  }
  const keys = Object.keys(next)
  if (keys.length > maxEntries) {
    const excess = keys.length - maxEntries
    for (let i = 0; i < excess; i++) {
      delete next[keys[i]!]
    }
  }
  return next
}

/**
 * Formats a compact relative timestamp for settled assistant messages
 * (e.g. "刚刚", "13 分钟前", "2 小时前", "3 天前").
 */
export function formatRelativeMessageTime(createdAt: number, now = Date.now()): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return ''
  const diffMs = Math.max(0, now - createdAt)
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} 天前`
  const date = new Date(createdAt)
  const nowDate = new Date(now)
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${mm}-${dd}`
  }
  return `${date.getFullYear()}-${mm}-${dd}`
}

export interface PendingSessionDiffsSummary {
  files: FileDiffSummary[]
  fileCount: number
  totalAdded: number
  totalRemoved: number
  conflictCount: number
  hasSkippedStats: boolean
  firstRelPath: string | null
}

/**
 * Aggregates still-unreviewed session diffs (`modified` / `added` / `deleted`),
 * excluding files already marked `accepted` or `reverted`.
 */
export function summarizePendingSessionDiffs(
  diffs: readonly FileDiffSummary[] | null | undefined
): PendingSessionDiffsSummary {
  if (!diffs || diffs.length === 0) {
    return {
      files: [],
      fileCount: 0,
      totalAdded: 0,
      totalRemoved: 0,
      conflictCount: 0,
      hasSkippedStats: false,
      firstRelPath: null
    }
  }

  const pending = diffs.filter(
    (item) => item.status === 'modified' || item.status === 'added' || item.status === 'deleted'
  )
  if (pending.length === 0) {
    return {
      files: [],
      fileCount: 0,
      totalAdded: 0,
      totalRemoved: 0,
      conflictCount: 0,
      hasSkippedStats: false,
      firstRelPath: null
    }
  }

  const sorted = [...pending].sort((a, b) => {
    if (a.externalConflict !== b.externalConflict) {
      return a.externalConflict ? -1 : 1
    }
    if (a.updatedAt !== b.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    return a.relPath.localeCompare(b.relPath)
  })

  let totalAdded = 0
  let totalRemoved = 0
  let conflictCount = 0
  let hasSkippedStats = false

  for (const item of sorted) {
    totalAdded += Math.max(0, item.addedLineCount || 0)
    totalRemoved += Math.max(0, item.removedLineCount || 0)
    if (item.externalConflict) conflictCount += 1
    if (item.statsSkipped) hasSkippedStats = true
  }

  return {
    files: sorted,
    fileCount: sorted.length,
    totalAdded,
    totalRemoved,
    conflictCount,
    hasSkippedStats,
    firstRelPath: sorted[0]?.relPath ?? null
  }
}

export const LIVE_DIFF_REFRESH_DEBOUNCE_MS = 350

/**
 * Decides whether an incoming session event should trigger a session diff refresh:
 * - `turn.completed` / `error`: immediate refresh (flushes final discover & cleanup)
 * - mutating `tool.call` completion: debounced live refresh (Antigravity-style incremental Review bar)
 */
export function classifySessionDiffRefreshTrigger(
  event: UnifiedEvent
): 'immediate' | 'debounced' | null {
  if (event.type === 'turn.completed' || event.type === 'error') {
    return 'immediate'
  }
  if (
    event.type === 'tool.call' &&
    (event.status === 'done' || event.status === 'error') &&
    event.mayMutateFiles !== false
  ) {
    return 'debounced'
  }
  return null
}

export function splitRelPathForDisplay(relPath: string): { baseName: string; dirPath: string } {
  const normalized = relPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) {
    return { baseName: normalized, dirPath: '' }
  }
  return {
    baseName: normalized.slice(idx + 1),
    dirPath: normalized.slice(0, idx)
  }
}

export type TrailingRetryReason = 'unanswered' | 'inline-error' | 'aborted' | 'empty-assistant'

export interface TrailingRetryContext {
  /** The user message whose prompt/attachments should be resent on retry. */
  userMessage: ChatMessage
  /** The failed/interrupted trailing assistant message, if one was persisted. */
  assistantMessage: ChatMessage | null
  /** Classification driving retry card copy and follow-up queue auto-pause. */
  reason: TrailingRetryReason
  /** Concise error summary extracted from an inline CLI warning/error line. */
  errorSummary: string | null
  /**
   * Whether `retryMessageId` should replace the trailing `[user]` or `[user, failedAssistant]`
   * in-place. Set to false when the partial assistant turn already ran tool calls or produced
   * substantive reply content so retrying never erases prior work from chat history.
   */
  replaceTrailingInPlace: boolean
}

const CLI_WARNING_LINE_RE = /^⚠️?\s+(.+)$/
const RETRYABLE_CLI_ERROR_RE =
  /(?:please\s+try\s+again|try\s+again(?:\s+later)?|network\s+(?:issue|error)|connection\s+(?:reset|closed|refused|lost|timed?\s*out|failed)|request\s+timed?\s*out|timed?\s*out|rate\s+limit|too\s+many\s+requests|temporarily\s+unavailable|service\s+unavailable|server\s+(?:error|issue|overloaded)|internal\s+(?:server\s+)?error|model\s+(?:capacity|overloaded|unavailable)|failed\s+to\s+(?:construct|connect|fetch|send|stream|complete)|unexpected\s+eof|econnreset|econnrefused|etimedout|请稍后重试|请重试|网络异常|连接失败|服务暂不可用)/i
const STANDALONE_TRANSIENT_ERROR_RE =
  /(?:there\s+was\s+a\s+network\s+issue|network\s+(?:issue|error)|connection\s+(?:reset|closed|refused|lost|timed?\s*out|failed)|request\s+timed?\s*out|rate\s+limit|too\s+many\s+requests|temporarily\s+unavailable|service\s+unavailable|internal\s+(?:server\s+)?error|overloaded)/i
const STANDALONE_RETRY_CUE_RE = /(?:please\s+try\s+again|try\s+again(?:\s+later)?|请稍后重试|请重试)/i

function hasRetryableUserPayload(msg: ChatMessage | undefined): boolean {
  if (!msg || msg.role !== 'user') return false
  return msg.content.trim().length > 0 || Boolean(msg.attachments && msg.attachments.length > 0)
}

/**
 * Detects inline CLI error/retry messages emitted inside assistant text (e.g. `agy acp` emitting
 * `\n⚠ There was a network issue connecting to the server, please try again.\n` and completing
 * with `stopReason: 'end_turn'`).
 */
export function extractInlineAssistantError(
  content: string
): { summary: string; isPureError: boolean } | null {
  const trimmed = content.trim()
  if (!trimmed) return null

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  if (lines.length === 0) return null

  // Case 1: Pure CLI inline warning/error output (1–3 lines, all prefixed with ⚠)
  if (lines.length <= 3 && lines.every((line) => CLI_WARNING_LINE_RE.test(line))) {
    const summary = lines
      .map((line) => line.replace(CLI_WARNING_LINE_RE, '$1').trim())
      .filter(Boolean)
      .join(' ')
    if (summary) {
      return { summary, isPureError: true }
    }
  }

  // Case 2: Substantive partial output ending with a CLI `⚠ <retryable error>` line outside code fences
  if (lines.length > 1) {
    const lastLine = lines[lines.length - 1]!
    const match = CLI_WARNING_LINE_RE.exec(lastLine)
    const fenceCount = (trimmed.match(/```/g) ?? []).length
    if (match && fenceCount % 2 === 0) {
      const candidate = match[1]!.trim()
      if (RETRYABLE_CLI_ERROR_RE.test(candidate)) {
        return { summary: candidate, isPureError: false }
      }
    }
  }

  // Case 3: Short standalone transient network/server retry prompt without `⚠`
  if (
    trimmed.length <= 280 &&
    !trimmed.includes('```') &&
    !/^#{1,6}\s/m.test(trimmed) &&
    STANDALONE_TRANSIENT_ERROR_RE.test(trimmed) &&
    STANDALONE_RETRY_CUE_RE.test(trimmed)
  ) {
    return { summary: trimmed, isPureError: true }
  }

  return null
}

/**
 * Returns the last message when a session ends on an unanswered user prompt (e.g. after a
 * 0-output abort, crash, or interrupted turn), enabling an inline one-click retry affordance.
 */
export function resolveTrailingUnansweredUserMessage(
  messages: readonly ChatMessage[]
): ChatMessage | null {
  if (messages.length === 0) return null
  const last = messages[messages.length - 1]
  return last && hasRetryableUserPayload(last) ? last : null
}

/**
 * Resolves whether the conversation ends in a retryable state:
 * - Unanswered trailing user message (0-output abort/crash)
 * - Trailing assistant turn that emitted an inline CLI error/retry prompt (e.g. `⚠ There was a network issue...`)
 * - Trailing assistant turn interrupted/aborted by the user
 * - Trailing empty assistant turn (e.g. thinking-only with no text/tools/steps/questions)
 */
export function resolveTrailingRetryContext(
  messages: readonly ChatMessage[]
): TrailingRetryContext | null {
  if (messages.length === 0) return null
  const last = messages[messages.length - 1]
  if (!last) return null
  if (hasRetryableUserPayload(last)) {
    return {
      userMessage: last,
      assistantMessage: null,
      reason: 'unanswered',
      errorSummary: null,
      replaceTrailingInPlace: true
    }
  }

  if (last.role !== 'assistant' || messages.length < 2) {
    return null
  }

  const prev = messages[messages.length - 2]
  if (!prev || !hasRetryableUserPayload(prev)) {
    return null
  }

  const hasToolCalls = Boolean(last.toolCalls && last.toolCalls.length > 0)
  const hasQuestions = Boolean(last.questions && last.questions.length > 0)
  const hasSteps = Boolean(last.steps && last.steps.length > 0)

  const inlineError = extractInlineAssistantError(last.content)
  if (inlineError) {
    return {
      userMessage: prev,
      assistantMessage: last,
      reason: 'inline-error',
      errorSummary: inlineError.summary,
      replaceTrailingInPlace: inlineError.isPureError && !hasToolCalls && !hasQuestions
    }
  }

  const isAborted = Boolean(last.warnings?.some((w) => isUserAbortedWarning(w)))
  if (isAborted) {
    return {
      userMessage: prev,
      assistantMessage: last,
      reason: 'aborted',
      errorSummary: null,
      replaceTrailingInPlace: !hasToolCalls && !hasQuestions && last.content.trim().length === 0
    }
  }

  if (last.content.trim().length === 0 && !hasToolCalls && !hasQuestions && !hasSteps) {
    return {
      userMessage: prev,
      assistantMessage: last,
      reason: 'empty-assistant',
      errorSummary: null,
      replaceTrailingInPlace: true
    }
  }

  return null
}

/**
 * Finds the most recent non-empty user message in the conversation for abort-and-retry flows.
 */
export function findLatestUserMessage(messages: readonly ChatMessage[]): ChatMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg && hasRetryableUserPayload(msg)) return msg
  }
  return null
}

// ---------------- P8.6a Chat Flow Review Polish Helpers ----------------

export const COMPACTING_STEER_QUEUE_TOAST = '正在压缩上下文，消息将在压缩完成后自动发送'
export const COLD_START_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000

const COMPACTING_STEER_ERROR_RE = /(?:正在(?:执行)?(?:上下文)?压缩|压缩上下文|activeTurnNotSteerable\s*:\s*compact|compacting)/i

export function isCompactingSteerError(errorMessage: string | null | undefined): boolean {
  if (!errorMessage) return false
  return COMPACTING_STEER_ERROR_RE.test(errorMessage)
}

export function filterVisibleInterruptedSessions(
  items: readonly InterruptedSessionRecoveryItem[] | null | undefined,
  dismissedIds: readonly string[] | ReadonlySet<string>
): InterruptedSessionRecoveryItem[] {
  if (!items || items.length === 0) return []
  const dismissed = dismissedIds instanceof Set ? dismissedIds : new Set(dismissedIds)
  return items.filter((item) => !dismissed.has(item.sessionId))
}

export function formatInterruptedRecoverySummary(
  items: readonly InterruptedSessionRecoveryItem[]
): string {
  if (items.length === 0) return ''
  const first = items[0]!
  const prevLabel = first.previousStatus === 'waiting-approval' ? '等待审批' : '运行中'
  if (items.length === 1) {
    return `检测到上次退出时有 1 个 24 小时内中断会话（[${first.projectName}] ${first.title} · 原状态：${prevLabel}），已收敛为暂停态`
  }
  return `检测到上次退出时有 ${items.length} 个 24 小时内中断会话（[${first.projectName}] ${first.title} 等），均已收敛为暂停态`
}

export function hasMessageProcessDetails(
  msg: Pick<ChatMessage, 'thinking' | 'toolCalls' | 'steps'>
): boolean {
  return Boolean(
    (msg.thinking && msg.thinking.trim().length > 0) ||
      (msg.toolCalls && msg.toolCalls.length > 0) ||
      (msg.steps && msg.steps.length > 0)
  )
}

export interface FailedTurnAnalysis {
  isFailedOrRateLimited: boolean
  kind: 'rate-limit' | 'tool-error' | 'inline-error' | 'warning-error' | null
  rootCauseSummary: string | null
  succeededToolCount: number
  failedToolCount: number
}

const RATE_LIMIT_TEXT_RE =
  /(?:5\s*小时|5-hour|five[- ]hour|rate[\s-]*limit|quota|too\s+many\s+requests|429|消费限额|滚动限额|额度不足|限额)/i
const WARNING_FAILURE_RE =
  /(?:失败|异常|错误|超时|中止|中断|拒绝|failed|error|timeout|aborted|cancelled|canceled|interrupted|denied)/i
const USER_ABORT_WARNING_RE = /(?:本回合已被用户中止|已被用户中止)/

export function isUserAbortedWarning(warning: string): boolean {
  return USER_ABORT_WARNING_RE.test(warning)
}

export function filterWarningsDedupedWithRootCause(
  warnings: readonly string[] | undefined,
  rootCauseSummary: string | null | undefined
): string[] {
  if (!warnings || warnings.length === 0) return []
  const normalizedRootCause = rootCauseSummary?.trim()
  if (!normalizedRootCause) return [...warnings]
  return warnings.filter((w) => w.trim() !== normalizedRootCause)
}

export function analyzeFailedOrRateLimitedTurn(
  msg: Pick<ChatMessage, 'role' | 'content' | 'toolCalls' | 'steps' | 'warnings'>,
  opts?: {
    isTrailingErrorTurn?: boolean
    externalErrorMessage?: string | null
    externalErrorCode?: string | null
  }
): FailedTurnAnalysis {
  if (msg.role !== 'assistant') {
    return {
      isFailedOrRateLimited: false,
      kind: null,
      rootCauseSummary: null,
      succeededToolCount: 0,
      failedToolCount: 0
    }
  }

  const tools = msg.toolCalls ?? []
  const succeededToolCount = tools.filter((t) => t.status === 'done').length
  const failedTools = tools.filter((t) => t.status === 'error')
  const failedToolCount = failedTools.length
  const failedStep = (msg.steps ?? []).find((s) => s.status === 'failed') ?? null
  const warnings = msg.warnings ?? []
  const rateLimitWarning = warnings.find((w) => RATE_LIMIT_TEXT_RE.test(w)) ?? null
  const failureWarning =
    warnings.find((w) => !isUserAbortedWarning(w) && WARNING_FAILURE_RE.test(w)) ?? null
  const inlineError = extractInlineAssistantError(msg.content)

  const extCode = opts?.externalErrorCode ?? null
  const extMsg = opts?.externalErrorMessage?.trim() || null
  const isExternalRateLimit =
    opts?.isTrailingErrorTurn === true &&
    (extCode === 'rate-limit' ||
      extCode === 'rate-limit-5h' ||
      extCode === 'spend-limit' ||
      Boolean(extMsg && RATE_LIMIT_TEXT_RE.test(extMsg)))

  if (isExternalRateLimit) {
    return {
      isFailedOrRateLimited: true,
      kind: 'rate-limit',
      rootCauseSummary: extMsg || rateLimitWarning || '已触达速率或额度限制',
      succeededToolCount,
      failedToolCount
    }
  }

  if (rateLimitWarning) {
    return {
      isFailedOrRateLimited: true,
      kind: 'rate-limit',
      rootCauseSummary: rateLimitWarning,
      succeededToolCount,
      failedToolCount
    }
  }

  if (inlineError) {
    return {
      isFailedOrRateLimited: true,
      kind: RATE_LIMIT_TEXT_RE.test(inlineError.summary) ? 'rate-limit' : 'inline-error',
      rootCauseSummary: inlineError.summary,
      succeededToolCount,
      failedToolCount
    }
  }

  if (opts?.isTrailingErrorTurn && extMsg) {
    return {
      isFailedOrRateLimited: true,
      kind: 'warning-error',
      rootCauseSummary: extMsg,
      succeededToolCount,
      failedToolCount
    }
  }

  if (failedToolCount > 0) {
    return {
      isFailedOrRateLimited: true,
      kind: 'tool-error',
      rootCauseSummary: `工具执行失败：${formatSettledToolErrorsSummary(failedTools)}`,
      succeededToolCount,
      failedToolCount
    }
  }

  if (failedStep) {
    return {
      isFailedOrRateLimited: true,
      kind: 'warning-error',
      rootCauseSummary: `步骤失败：${failedStep.title}`,
      succeededToolCount,
      failedToolCount
    }
  }

  if (failureWarning) {
    return {
      isFailedOrRateLimited: true,
      kind: 'warning-error',
      rootCauseSummary: failureWarning,
      succeededToolCount,
      failedToolCount
    }
  }

  return {
    isFailedOrRateLimited: false,
    kind: null,
    rootCauseSummary: null,
    succeededToolCount,
    failedToolCount
  }
}

export interface SearchAutoExpandPatch {
  messageId: string
  thinkingOpen: boolean
  toolsOpen: boolean
  stepsOpen: boolean
  showSucceededTools: boolean
}

export function resolveSearchAutoExpandPatch(
  match: ChatSearchMatch | null | undefined
): SearchAutoExpandPatch | null {
  if (!match) return null
  const thinkingOpen = match.matchedFields.includes('thinking')
  const toolsOpen = match.matchedFields.includes('toolCalls')
  const stepsOpen = match.matchedFields.includes('steps')
  if (!thinkingOpen && !toolsOpen && !stepsOpen) return null
  return {
    messageId: match.messageId,
    thinkingOpen,
    toolsOpen,
    stepsOpen,
    showSucceededTools: toolsOpen
  }
}

export interface MessageProcessVisibility {
  thinkingOpen: boolean
  toolsOpen: boolean
  stepsOpen: boolean
  collapseSucceededTools: boolean
  isTurnProcessCollapsed: boolean
}

export function resolveMessageProcessVisibility(input: {
  msg: Pick<ChatMessage, 'thinking' | 'toolCalls' | 'steps'>
  foldPreference?: InheritedFoldPreference
  globalProcessCollapsed: boolean
  defaultExpandThinking: boolean
  defaultExpandTools: boolean
  failedAnalysis: FailedTurnAnalysis
  searchForceExpand?: SearchAutoExpandPatch | null
}): MessageProcessVisibility {
  const {
    msg,
    foldPreference,
    globalProcessCollapsed,
    defaultExpandThinking,
    defaultExpandTools,
    failedAnalysis,
    searchForceExpand
  } = input

  const hasThinking = Boolean(msg.thinking && msg.thinking.trim().length > 0)
  const hasTools = Boolean(msg.toolCalls && msg.toolCalls.length > 0)
  const hasSteps = Boolean(msg.steps && msg.steps.length > 0)

  let thinkingOpen: boolean
  let toolsOpen: boolean
  let stepsOpen: boolean

  if (foldPreference) {
    thinkingOpen = foldPreference.thinkingOpen
    toolsOpen = foldPreference.toolsOpen
    stepsOpen =
      foldPreference.stepsOpen !== undefined
        ? foldPreference.stepsOpen
        : !globalProcessCollapsed && !failedAnalysis.isFailedOrRateLimited
  } else if (globalProcessCollapsed) {
    thinkingOpen = false
    toolsOpen = false
    stepsOpen = false
  } else if (failedAnalysis.isFailedOrRateLimited) {
    thinkingOpen = false
    toolsOpen = false
    stepsOpen = false
  } else {
    thinkingOpen = defaultExpandThinking
    toolsOpen = defaultExpandTools
    stepsOpen = true
  }

  let collapseSucceededTools = Boolean(
    failedAnalysis.isFailedOrRateLimited &&
      failedAnalysis.succeededToolCount > 0 &&
      foldPreference?.showSucceededTools !== true
  )

  // Ctrl+F match ALWAYS expands the matching collapsed section(s)
  if (searchForceExpand) {
    if (searchForceExpand.thinkingOpen) thinkingOpen = true
    if (searchForceExpand.toolsOpen) {
      toolsOpen = true
      collapseSucceededTools = false
    }
    if (searchForceExpand.stepsOpen) stepsOpen = true
  }

  const isTurnProcessCollapsed =
    (!hasThinking || !thinkingOpen) &&
    (!hasTools || !toolsOpen) &&
    (!hasSteps || !stepsOpen)

  return {
    thinkingOpen,
    toolsOpen,
    stepsOpen,
    collapseSucceededTools,
    isTurnProcessCollapsed
  }
}

/** Default collapsed visible height (px) for long user message bubbles (~5.5–6 lines). */
export const USER_BUBBLE_COLLAPSED_MAX_HEIGHT = 136
/** Hysteresis buffer (px) above collapsed height before clipping triggers, avoiding tiny clips. */
export const USER_BUBBLE_COLLAPSE_HYSTERESIS_PX = 24
/** Collapsed visible height (px) for user bubbles inside the narrower SideChatDrawer. */
export const SIDE_USER_BUBBLE_COLLAPSED_MAX_HEIGHT = 116

/**
 * Decides whether a user message bubble's natural rendered content height exceeds
 * the default collapsed threshold and should start collapsed with click-to-expand.
 */
export function shouldCollapseUserBubble(
  naturalHeightPx: number,
  maxCollapsedHeight = USER_BUBBLE_COLLAPSED_MAX_HEIGHT,
  hysteresisPx = USER_BUBBLE_COLLAPSE_HYSTERESIS_PX
): boolean {
  if (!Number.isFinite(naturalHeightPx) || naturalHeightPx <= 0) return false
  return naturalHeightPx > maxCollapsedHeight + hysteresisPx
}

/**
 * Estimates initial row height for the virtualized chat message list before ResizeObserver
 * reports the exact DOM measurement. Long user messages default to collapsed height.
 */
export function estimateMessageCardHeight(msg: ChatMessage): number {
  if (msg.role === 'checkpoint') return 88
  const contentLines = Math.max(1, Math.ceil(msg.content.length / 78))
  const explicitLines = msg.content.split('\n').length
  const maxLines = msg.role === 'user' ? 7 : 40
  const effectiveLines = Math.min(maxLines, Math.max(contentLines, explicitLines))
  const toolExtra = msg.toolCalls && msg.toolCalls.length > 0 ? 42 : 0
  const stepsExtra = msg.steps && msg.steps.length > 0 ? 28 + msg.steps.length * 30 : 0
  const thinkingExtra = msg.thinking ? 36 : 0
  const warnExtra = msg.warnings && msg.warnings.length > 0 ? 34 : 0
  const attachmentExtra = msg.attachments && msg.attachments.length > 0 ? 54 : 0
  return Math.max(
    64,
    48 + effectiveLines * 22 + toolExtra + stepsExtra + thinkingExtra + warnExtra + attachmentExtra
  )
}
