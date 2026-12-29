import { formatEngineLabel, type EngineId } from '@shared/events'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type { ChatMessage, ChatSessionReference, FileDiffSummary, Project, Session } from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import type { DiffService } from '../diff/DiffService'
import type { SessionMessageStore } from './SessionMessageStore'

export const MAX_REFERENCED_SESSIONS = 6
export const SINGLE_SESSION_BUDGET_CHARS = 6_000
export const TOTAL_REFERENCES_BUDGET_CHARS = 12_000
export const MCP_MESSAGES_DEFAULT_LIMIT = 6
export const MCP_MESSAGES_MAX_LIMIT = 20
export const MCP_MESSAGES_DEFAULT_MAX_CHARS = 3_000
export const MCP_MESSAGES_MAX_CHARS = 12_000
export const MCP_MESSAGES_TOTAL_BUDGET_CHARS = 24_000

const MAX_SHORT_DIALOGUE_MESSAGES = 12
const MAX_CHECKPOINT_CHARS = 1_200
const MAX_OMITTED_INDEX_ENTRIES = 24
const MAX_TOUCHED_FILES = 15

const DATA_URI_BASE64_RE = /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=\r\n]{48,}/g
const RAW_LARGE_BASE64_RE = /[A-Za-z0-9+/]{512,}={0,2}/g

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function engineLabel(engine: EngineId): string {
  return formatEngineLabel(engine)
}

function formatUtcTimestamp(ts: number): string {
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())} UTC`
}

/**
 * Strips bulky inline base64 payloads and collapses excessive blank lines so referenced
 * conversation text stays clean and token-efficient.
 */
export function sanitizeReferenceMessageContent(raw: string): string {
  if (!raw) return ''
  return raw
    .replace(DATA_URI_BASE64_RE, '[image]')
    .replace(RAW_LARGE_BASE64_RE, '[binary]')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
}

function compactOneLine(raw: string, maxChars: number): string {
  const cleaned = sanitizeReferenceMessageContent(raw).replace(/\s+/g, ' ').trim()
  if (!cleaned) return '（无正文）'
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`
}

function truncateForBudget(
  text: string,
  maxChars: number
): { text: string; truncated: boolean; originalLength: number } {
  const originalLength = text.length
  if (originalLength <= maxChars) {
    return { text, truncated: false, originalLength }
  }
  const safeSlice = Math.max(80, maxChars)
  return {
    text: `${text.slice(0, safeSlice)}\n...（已截断，原文共 ${originalLength} 字符）`,
    truncated: true,
    originalLength
  }
}

/**
 * Filters a session's stored message array to the canonical dialogue sequence shared by
 * both prompt reference injection and `patchbay` Host MCP `get_session_messages`.
 * Keeping one canonical filter guarantees 0-based `offset` indices align 1:1.
 */
export function filterReferenceableMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.filter(
    (m) => m.role === 'user' || m.role === 'assistant' || m.role === 'checkpoint'
  )
}

export interface McpSessionMessageToolSummary {
  name: string
  status: 'running' | 'done' | 'error'
  argsPreview?: string
  outputPreview?: string
}

export interface McpSessionMessageItem {
  index: number
  id: string
  role: 'user' | 'assistant' | 'checkpoint'
  createdAt: number
  content: string
  truncated: boolean
  originalLength: number
  toolCallCount: number
  toolCalls?: McpSessionMessageToolSummary[]
}

export interface QuerySessionMessagesOptions {
  offset?: number
  limit?: number
  query?: string
  includeToolSummaries?: boolean
  maxCharsPerMessage?: number
}

export interface QuerySessionMessagesResult {
  totalMessages: number
  matchedMessages: number
  offset: number
  limit: number
  returnedCount: number
  hasMore: boolean
  nextOffset: number | null
  truncatedByTotalBudget: boolean
  messages: McpSessionMessageItem[]
}

function estimateMcpToolSummaryChars(item: McpSessionMessageToolSummary): number {
  return (
    item.name.length +
    (item.argsPreview?.length ?? 0) +
    (item.outputPreview?.length ?? 0) +
    24
  )
}

function buildMcpToolSummaries(
  msg: ChatMessage,
  includeToolSummaries: boolean,
  maxCharsBudget: number
): {
  summaries: McpSessionMessageToolSummary[] | undefined
  usedChars: number
  truncatedByBudget: boolean
} {
  if (!includeToolSummaries || !msg.toolCalls || msg.toolCalls.length === 0) {
    return { summaries: undefined, usedChars: 0, truncatedByBudget: false }
  }
  const budget = Math.max(0, maxCharsBudget)
  const summaries: McpSessionMessageToolSummary[] = []
  let usedChars = 0
  let truncatedByBudget = false
  const candidates = msg.toolCalls.slice(0, 20)
  for (const tc of candidates) {
    const entry: McpSessionMessageToolSummary = {
      name: tc.name,
      status: tc.status,
      ...(tc.argsPreview ? { argsPreview: compactOneLine(tc.argsPreview, 240) } : {}),
      ...(tc.outputPreview ? { outputPreview: compactOneLine(tc.outputPreview, 400) } : {})
    }
    const cost = estimateMcpToolSummaryChars(entry)
    if (usedChars + cost > budget) {
      if (summaries.length === 0 && budget >= 80) {
        const compactEntry: McpSessionMessageToolSummary = {
          name: tc.name,
          status: tc.status,
          ...(tc.argsPreview ? { argsPreview: compactOneLine(tc.argsPreview, Math.min(120, Math.floor(budget / 3))) } : {}),
          ...(tc.outputPreview ? { outputPreview: compactOneLine(tc.outputPreview, Math.min(180, Math.floor(budget / 2))) } : {})
        }
        summaries.push(compactEntry)
        usedChars += estimateMcpToolSummaryChars(compactEntry)
      }
      truncatedByBudget = true
      break
    }
    summaries.push(entry)
    usedChars += cost
  }
  return {
    summaries: summaries.length > 0 ? summaries : undefined,
    usedChars,
    truncatedByBudget
  }
}

/**
 * Queries a session's canonical messages for the `patchbay` Host MCP `get_session_messages` tool.
 * Supports exact 0-based `offset` + `limit` pagination (matching `<omitted_turns_index>`)
 * as well as case-insensitive AND keyword filtering via `query`.
 */
export function querySessionMessagesForMcp(
  rawMessages: readonly ChatMessage[],
  opts?: QuerySessionMessagesOptions
): QuerySessionMessagesResult {
  const canonical = filterReferenceableMessages(rawMessages)
  const totalMessages = canonical.length

  const rawLimit =
    typeof opts?.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.floor(opts.limit)
      : MCP_MESSAGES_DEFAULT_LIMIT
  const limit = Math.max(1, Math.min(MCP_MESSAGES_MAX_LIMIT, rawLimit))

  const rawOffset =
    typeof opts?.offset === 'number' && Number.isFinite(opts.offset) ? Math.floor(opts.offset) : 0
  const offset = Math.max(0, rawOffset)

  const rawMaxChars =
    typeof opts?.maxCharsPerMessage === 'number' && Number.isFinite(opts.maxCharsPerMessage)
      ? Math.floor(opts.maxCharsPerMessage)
      : MCP_MESSAGES_DEFAULT_MAX_CHARS
  const maxCharsPerMessage = Math.max(200, Math.min(MCP_MESSAGES_MAX_CHARS, rawMaxChars))
  const includeToolSummaries = opts?.includeToolSummaries === true

  const queryTerms =
    typeof opts?.query === 'string' && opts.query.trim()
      ? opts.query
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 12)
      : []

  const indexed = canonical.map((msg, index) => ({ msg, index }))
  const matched =
    queryTerms.length === 0
      ? indexed
      : indexed.filter(({ msg }) => {
          const parts: string[] = [
            sanitizeReferenceMessageContent(msg.content || msg.checkpoint?.summaryMarkdown || '')
          ]
          if (msg.toolCalls && msg.toolCalls.length > 0) {
            for (const tc of msg.toolCalls) {
              parts.push(tc.name)
              if (tc.argsPreview) parts.push(tc.argsPreview)
              if (includeToolSummaries && tc.outputPreview) parts.push(tc.outputPreview)
            }
          }
          const haystack = parts.join('\n').toLowerCase()
          return queryTerms.every((term) => haystack.includes(term))
        })

  const matchedMessages = matched.length
  const page = matched.slice(offset, offset + limit)

  const out: McpSessionMessageItem[] = []
  let usedChars = 0
  let truncatedByTotalBudget = false

  for (const { msg, index } of page) {
    const rawText =
      msg.role === 'checkpoint'
        ? msg.checkpoint?.summaryMarkdown || msg.content || ''
        : msg.content || ''
    const cleaned = sanitizeReferenceMessageContent(rawText)
    const remainingBudget = MCP_MESSAGES_TOTAL_BUDGET_CHARS - usedChars
    if (out.length > 0 && remainingBudget < 240) {
      truncatedByTotalBudget = true
      break
    }
    const effectiveLimit = Math.min(maxCharsPerMessage, Math.max(240, remainingBudget))
    const { text, truncated, originalLength } = truncateForBudget(cleaned, effectiveLimit)
    usedChars += text.length
    const toolBudget = Math.max(0, MCP_MESSAGES_TOTAL_BUDGET_CHARS - usedChars)
    const {
      summaries: toolSummaries,
      usedChars: toolChars,
      truncatedByBudget: toolsTruncatedByBudget
    } = buildMcpToolSummaries(msg, includeToolSummaries, toolBudget)
    usedChars += toolChars
    if (toolsTruncatedByBudget) {
      truncatedByTotalBudget = true
    }
    out.push({
      index,
      id: msg.id,
      role: msg.role as 'user' | 'assistant' | 'checkpoint',
      createdAt: msg.createdAt,
      content: text,
      truncated,
      originalLength,
      toolCallCount: msg.toolCalls?.length ?? 0,
      ...(toolSummaries ? { toolCalls: toolSummaries } : {})
    })
  }

  const nextCursor = offset + out.length
  const hasMore = nextCursor < matchedMessages

  return {
    totalMessages,
    matchedMessages,
    offset,
    limit,
    returnedCount: out.length,
    hasMore,
    nextOffset: hasMore ? nextCursor : null,
    truncatedByTotalBudget,
    messages: out
  }
}

export interface BuildReferencedSessionBlockInput {
  session: Session
  projectName?: string
  messages: readonly ChatMessage[]
  diffs?: readonly FileDiffSummary[]
  isRunning?: boolean
  budgetChars?: number
}

interface FormattedMessageEntry {
  canonicalIndex: number
  msg: ChatMessage
  cleanedContent: string
}

function formatMessageLineBlock(entry: FormattedMessageEntry, maxChars: number): {
  rendered: string
  truncated: boolean
} {
  const roleLabel =
    entry.msg.role === 'user'
      ? 'User'
      : entry.msg.role === 'assistant'
        ? 'Assistant'
        : 'Checkpoint'
  const { text, truncated } = truncateForBudget(entry.cleanedContent || '（无正文）', maxChars)
  const toolNote =
    entry.msg.role === 'assistant' && entry.msg.toolCalls && entry.msg.toolCalls.length > 0
      ? `\n[本轮调用工具数: ${entry.msg.toolCalls.length}，如需查看工具输出请调 get_session_messages(offset=${entry.canonicalIndex}, limit=1, includeToolSummaries=true)]`
      : ''
  return {
    rendered: `[msg #${entry.canonicalIndex} · ${roleLabel}]\n${text}${toolNote}`,
    truncated
  }
}

function buildOmittedTurnsIndex(omitted: readonly FormattedMessageEntry[]): string[] {
  if (omitted.length === 0) return []
  const lines: string[] = []
  let i = 0
  while (i < omitted.length) {
    const curr = omitted[i]!
    const next = omitted[i + 1]
    if (
      curr.msg.role === 'user' &&
      next &&
      next.msg.role === 'assistant' &&
      next.canonicalIndex === curr.canonicalIndex + 1
    ) {
      const uPreview = compactOneLine(curr.cleanedContent, 56)
      const aPreview = compactOneLine(next.cleanedContent, 64)
      lines.push(
        `- msg #${curr.canonicalIndex}-${next.canonicalIndex} (offset=${curr.canonicalIndex}, limit=2): 用户「${uPreview}」 → 助手「${aPreview}」`
      )
      i += 2
    } else {
      const label =
        curr.msg.role === 'user'
          ? '用户'
          : curr.msg.role === 'assistant'
            ? '助手'
            : 'Checkpoint'
      lines.push(
        `- msg #${curr.canonicalIndex} (offset=${curr.canonicalIndex}, limit=1): ${label}「${compactOneLine(
          curr.cleanedContent,
          72
        )}」`
      )
      i += 1
    }
  }

  if (lines.length <= MAX_OMITTED_INDEX_ENTRIES) {
    return lines
  }
  const headCount = Math.floor(MAX_OMITTED_INDEX_ENTRIES / 2)
  const tailCount = MAX_OMITTED_INDEX_ENTRIES - headCount
  const omittedIndexLinesCount = lines.length - headCount - tailCount
  return [
    ...lines.slice(0, headCount),
    `- ...（另有 ${omittedIndexLinesCount} 组中间轮次未列出，可用 get_session_messages 的 query 或 offset 检索）...`,
    ...lines.slice(lines.length - tailCount)
  ]
}

/**
 * Formats a single referenced session into a token-budgeted `<session>` XML block:
 * - Short dialogues are injected in full with zero extra tool calls needed.
 * - Long dialogues inject latest checkpoint (if any) + opening turn + tail turns +
 *   an `<omitted_turns_index>` with exact `offset`/`limit` pointers for `get_session_messages`.
 */
export function buildReferencedSessionBlock(input: BuildReferencedSessionBlockInput): {
  block: string
  needsDeepReadHint: boolean
} {
  const { session, projectName, diffs = [], isRunning = false } = input
  const budgetChars = Math.max(1_200, input.budgetChars ?? SINGLE_SESSION_BUDGET_CHARS)
  const canonical = filterReferenceableMessages(input.messages)

  const headerAttrs = [
    `id="${escapeXmlAttr(session.id)}"`,
    `title="${escapeXmlAttr(session.title || '未命名会话')}"`,
    `engine="${escapeXmlAttr(session.engine)}"`,
    ...(projectName ? [`project="${escapeXmlAttr(projectName)}"`] : []),
    `status="${escapeXmlAttr(session.status)}"`,
    `messages="${canonical.length}"`,
    ...(session.lastActiveAt ? [`updatedAt="${escapeXmlAttr(formatUtcTimestamp(session.lastActiveAt))}"`] : []),
    ...(isRunning ? ['running="true"'] : [])
  ].join(' ')

  const touchedFiles = diffs
    .filter((d) => d.status === 'modified' || d.status === 'added' || d.status === 'deleted')
    .slice(0, MAX_TOUCHED_FILES)

  const lines: string[] = [`  <session ${headerAttrs}>`]

  if (canonical.length === 0) {
    lines.push(
      `    <summary_scope>${
        isRunning
          ? '该会话正在运行中，目前尚无已落盘的完整历史消息。'
          : '该会话目前暂无历史对话消息。'
      }</summary_scope>`
    )
    if (touchedFiles.length > 0) {
      lines.push('    <touched_files>')
      for (const f of touchedFiles) {
        lines.push(`      - ${f.relPath} (${f.status})`)
      }
      lines.push('    </touched_files>')
    }
    lines.push('  </session>')
    return { block: lines.join('\n'), needsDeepReadHint: false }
  }

  let latestCheckpoint: FormattedMessageEntry | null = null
  const dialogueEntries: FormattedMessageEntry[] = []

  for (let idx = 0; idx < canonical.length; idx++) {
    const msg = canonical[idx]!
    if (msg.role === 'checkpoint') {
      const cleaned = sanitizeReferenceMessageContent(
        msg.checkpoint?.summaryMarkdown || msg.content || ''
      )
      if (cleaned) {
        latestCheckpoint = { canonicalIndex: idx, msg, cleanedContent: cleaned }
      }
      continue
    }
    const cleaned = sanitizeReferenceMessageContent(msg.content || '')
    dialogueEntries.push({ canonicalIndex: idx, msg, cleanedContent: cleaned })
  }

  const totalDialogueChars = dialogueEntries.reduce((sum, e) => sum + e.cleanedContent.length, 0)
  const isShortComplete =
    dialogueEntries.length <= MAX_SHORT_DIALOGUE_MESSAGES && totalDialogueChars <= budgetChars

  let anyTruncated = false
  let hasOmitted = false

  if (isShortComplete) {
    const runningSuffix = isRunning ? '（目标会话仍在运行，以下为截至当前的已完成轮次）' : ''
    lines.push(
      `    <summary_scope>已完整注入全部 ${dialogueEntries.length} 条对话消息，无需再调用 get_session_messages 读取正文${runningSuffix}。</summary_scope>`
    )
    if (latestCheckpoint) {
      const cp = truncateForBudget(latestCheckpoint.cleanedContent, MAX_CHECKPOINT_CHARS)
      lines.push('    <checkpoint>')
      lines.push(cp.text)
      lines.push('    </checkpoint>')
    }
    lines.push('    <messages>')
    for (const entry of dialogueEntries) {
      const { rendered, truncated } = formatMessageLineBlock(entry, budgetChars)
      if (truncated) anyTruncated = true
      lines.push(rendered)
      lines.push('')
    }
    lines.push('    </messages>')
  } else {
    let remainingBudget = budgetChars
    let checkpointRendered: string | null = null
    if (latestCheckpoint) {
      const cpCap = Math.min(MAX_CHECKPOINT_CHARS, Math.floor(remainingBudget * 0.22))
      const cp = truncateForBudget(latestCheckpoint.cleanedContent, cpCap)
      checkpointRendered = cp.text
      remainingBudget = Math.max(800, remainingBudget - cp.text.length)
      if (cp.truncated) anyTruncated = true
    }

    // Opening turn: first user message (+ immediate assistant reply if present)
    const headEntries: FormattedMessageEntry[] = []
    if (dialogueEntries.length > 0) {
      headEntries.push(dialogueEntries[0]!)
      if (
        dialogueEntries.length > 1 &&
        dialogueEntries[0]!.msg.role === 'user' &&
        dialogueEntries[1]!.msg.role === 'assistant'
      ) {
        headEntries.push(dialogueEntries[1]!)
      }
    }

    const headBudgetEach = Math.min(1_000, Math.max(360, Math.floor(remainingBudget * 0.18)))
    const headBlocks: Array<{ entry: FormattedMessageEntry; rendered: string }> = []
    for (const entry of headEntries) {
      const { rendered, truncated } = formatMessageLineBlock(entry, headBudgetEach)
      if (truncated) anyTruncated = true
      headBlocks.push({ entry, rendered })
      remainingBudget = Math.max(400, remainingBudget - rendered.length)
    }

    const headIds = new Set(headEntries.map((e) => e.canonicalIndex))
    const tailCandidates = dialogueEntries.filter((e) => !headIds.has(e.canonicalIndex))

    // Fill tail messages from newest backwards within remaining budget (at least last 2 when available)
    const selectedTail: Array<{ entry: FormattedMessageEntry; rendered: string }> = []
    const tailMaxItems = 6
    const tailSingleCap = Math.min(1_400, Math.max(420, Math.floor(remainingBudget * 0.45)))
    let tailBudget = remainingBudget

    for (let i = tailCandidates.length - 1; i >= 0 && selectedTail.length < tailMaxItems; i--) {
      const entry = tailCandidates[i]!
      const mustInclude = selectedTail.length < 2
      if (!mustInclude && tailBudget < 320) break
      const cap = mustInclude
        ? Math.min(tailSingleCap, Math.max(320, tailBudget))
        : Math.min(tailSingleCap, tailBudget)
      const { rendered, truncated } = formatMessageLineBlock(entry, cap)
      if (!mustInclude && rendered.length > tailBudget) break
      if (truncated) anyTruncated = true
      selectedTail.unshift({ entry, rendered })
      tailBudget = Math.max(0, tailBudget - rendered.length)
    }

    const includedSet = new Set<number>([
      ...headBlocks.map((b) => b.entry.canonicalIndex),
      ...selectedTail.map((b) => b.entry.canonicalIndex)
    ])
    const omittedEntries = dialogueEntries.filter((e) => !includedSet.has(e.canonicalIndex))
    hasOmitted = omittedEntries.length > 0

    const runningSuffix = isRunning ? '；目标会话仍在运行中' : ''
    lines.push(
      `    <summary_scope>已注入首轮目标 (${headBlocks.length} 条) + 最近回复 (${selectedTail.length} 条)${
        hasOmitted ? `，中间省略 ${omittedEntries.length} 条` : ''
      }（共 ${dialogueEntries.length} 条对话消息${runningSuffix}）。${
        hasOmitted || anyTruncated
          ? '若回答涉及被省略或被截断轮次的具体细节、代码或报错，请先调用 get_session_messages 核实，禁止凭目录猜测。'
          : ''
      }</summary_scope>`
    )

    if (checkpointRendered) {
      lines.push('    <checkpoint>')
      lines.push(checkpointRendered)
      lines.push('    </checkpoint>')
    }

    lines.push('    <messages>')
    for (const block of headBlocks) {
      lines.push(block.rendered)
      lines.push('')
    }
    if (hasOmitted) {
      lines.push(
        `    ...（中间省略 ${omittedEntries.length} 条消息，详见下方 <omitted_turns_index>）...`
      )
      lines.push('')
    }
    for (const block of selectedTail) {
      lines.push(block.rendered)
      lines.push('')
    }
    lines.push('    </messages>')

    if (hasOmitted) {
      lines.push('    <omitted_turns_index>')
      for (const idxLine of buildOmittedTurnsIndex(omittedEntries)) {
        lines.push(`      ${idxLine}`)
      }
      lines.push('    </omitted_turns_index>')
    }
  }

  if (touchedFiles.length > 0) {
    lines.push('    <touched_files>')
    for (const f of touchedFiles) {
      lines.push(`      - ${f.relPath} (${f.status})`)
    }
    lines.push('    </touched_files>')
  }

  lines.push('  </session>')
  const hasToolCalls = dialogueEntries.some((e) => (e.msg.toolCalls?.length ?? 0) > 0)
  return {
    block: lines.join('\n'),
    needsDeepReadHint: hasOmitted || anyTruncated || hasToolCalls
  }
}

export function buildReferencedSessionsInjectedPrompt(
  sessionBlocks: readonly string[],
  userPrompt: string,
  includeMcpHint: boolean
): string {
  if (sessionBlocks.length === 0) return userPrompt
  const intro = includeMcpHint
    ? '用户在本次指令中引用了以下历史对话（只读背景参考）。若问题涉及被省略或被截断的轮次、或需要查看具体工具输出，请调用 patchbay MCP 的 `get_session_messages(sessionId, offset/limit/query)` 精准核实，禁止猜测：'
    : '用户在本次指令中引用了以下历史对话（已完整注入，仅作只读背景参考）：'
  return [
    '[Patchbay 引用对话上下文]',
    intro,
    '',
    '<referenced_sessions>',
    ...sessionBlocks,
    '</referenced_sessions>',
    '',
    '[用户当前指令]',
    userPrompt.trim()
  ].join('\n')
}

export interface SessionReferenceServiceDeps {
  repo: PatchbayRepository
  messageStore: SessionMessageStore
  diff: DiffService
  hasActiveTurn: (sessionId: string) => boolean
  resolveSessionWorkRoot?: (session: Session, project: Project) => Promise<string>
}

export interface ResolvedSessionReferencesResult {
  references: ChatSessionReference[]
  promptText: string
}

export class SessionReferenceService {
  constructor(private readonly deps: SessionReferenceServiceDeps) {}

  /**
   * Resolves requested `referencedSessionIds` into persisted UI metadata and an enriched
   * outbound prompt text with token-budgeted context blocks.
   */
  async resolvePromptWithReferences(params: {
    currentSessionId: string
    referencedSessionIds?: readonly string[]
    promptText: string
  }): Promise<ResolvedSessionReferencesResult> {
    const rawIds = params.referencedSessionIds
    if (!rawIds || rawIds.length === 0) {
      return { references: [], promptText: params.promptText }
    }

    const uniqueIds: string[] = []
    const seen = new Set<string>()
    for (const rawId of rawIds) {
      if (typeof rawId !== 'string') continue
      const id = rawId.trim()
      if (!id || id === params.currentSessionId || seen.has(id)) continue
      seen.add(id)
      uniqueIds.push(id)
      if (uniqueIds.length >= MAX_REFERENCED_SESSIONS) break
    }

    if (uniqueIds.length === 0) {
      return { references: [], promptText: params.promptText }
    }

    const resolvedEntries: Array<{ session: Session; project: Project | null }> = []
    for (const id of uniqueIds) {
      const session = this.deps.repo.getSession(id)
      if (!session || (Array.isArray(session.tags) && session.tags.includes(SIDE_CHAT_INTERNAL_TAG))) {
        continue
      }
      const project = this.deps.repo.getProject(session.projectId)
      resolvedEntries.push({ session, project })
    }

    if (resolvedEntries.length === 0) {
      return { references: [], promptText: params.promptText }
    }

    const perSessionBudget = Math.min(
      SINGLE_SESSION_BUDGET_CHARS,
      Math.max(2_000, Math.floor(TOTAL_REFERENCES_BUDGET_CHARS / resolvedEntries.length))
    )

    const loaded = await Promise.all(
      resolvedEntries.map(async ({ session, project }) => {
        const effectiveRoot = project
          ? session.worktreePath && this.deps.resolveSessionWorkRoot
            ? await this.deps.resolveSessionWorkRoot(session, project).catch(() => project.rootPath)
            : project.rootPath
          : null
        const [messages, diffs] = await Promise.all([
          this.deps.messageStore.readMessagesAsync(session.id).catch(() => [] as ChatMessage[]),
          effectiveRoot
            ? this.deps.diff
                .listSessionDiffsAsync(session.id, effectiveRoot)
                .catch(() => [] as FileDiffSummary[])
            : Promise.resolve([] as FileDiffSummary[])
        ])
        const { block, needsDeepReadHint } = buildReferencedSessionBlock({
          session,
          projectName: project?.name,
          messages,
          diffs,
          isRunning: this.deps.hasActiveTurn(session.id),
          budgetChars: perSessionBudget
        })
        const ref: ChatSessionReference = {
          sessionId: session.id,
          title: session.title || `${engineLabel(session.engine)} 会话`,
          engine: session.engine,
          projectId: session.projectId,
          ...(project?.name ? { projectName: project.name } : {})
        }
        return { ref, block, needsDeepReadHint }
      })
    )

    const references = loaded.map((item) => item.ref)
    const blocks = loaded.map((item) => item.block)
    const includeMcpHint = loaded.some((item) => item.needsDeepReadHint)

    return {
      references,
      promptText: buildReferencedSessionsInjectedPrompt(blocks, params.promptText, includeMcpHint)
    }
  }
}
