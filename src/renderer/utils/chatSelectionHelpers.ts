import type { Session } from '@shared/types'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'

export const SIDE_CHAT_SESSION_TAG = SIDE_CHAT_INTERNAL_TAG
export const MAX_SELECTION_QUOTE_CHARS = 4000
export const MAX_QUOTES_PER_COMPOSER = 5
export const QUOTE_PREVIEW_MAX_CHARS = 160
export const DEFAULT_QUOTE_FALLBACK_PROMPT = '请针对以上引用内容进一步说明。'

export type ChatQuoteRole = 'user' | 'assistant' | 'system' | 'checkpoint'

export interface ChatQuoteItem {
  id: string
  text: string
  messageId: string | null
  role: ChatQuoteRole
  codeLang?: string | null
  createdAt: number
}

export interface SelectionAnchorRect {
  top: number
  left: number
  width: number
  height: number
  bottom: number
  right: number
}

export interface ToolbarSize {
  width: number
  height: number
}

export interface ToolbarPosition {
  top: number
  left: number
  placement: 'above' | 'below'
}

export interface QuickSideChatPrompt {
  id: string
  label: string
  prompt: string
}

export const QUICK_SIDE_CHAT_PROMPTS: readonly QuickSideChatPrompt[] = [
  {
    id: 'explain',
    label: '解释这段内容',
    prompt: '请用通俗清晰的方式解释这段内容的核心逻辑与含义。'
  },
  {
    id: 'risks',
    label: '检查风险与边界',
    prompt: '这段内容是否存在潜在风险、遗漏的边界条件或需要注意的副作用？'
  },
  {
    id: 'example',
    label: '给个具体示例',
    prompt: '请结合当前上下文给出一个简明具体的示例来说明这段内容。'
  },
  {
    id: 'summarize',
    label: '提炼核心要点',
    prompt: '请将这段内容提炼成简明的关键要点清单。'
  }
] as const

/**
 * Identify ephemeral / docked side-chat sessions that should stay hidden from
 * the primary LeftSidebar tree, cross-project board, and global counters until
 * explicitly promoted by the user.
 */
export function isSideChatSession(session: Pick<Session, 'tags'> | null | undefined): boolean {
  if (!session || !Array.isArray(session.tags)) return false
  return session.tags.includes(SIDE_CHAT_SESSION_TAG)
}

/**
 * Strip internal system tags (such as the side-chat marker) before displaying
 * session tags in UI or when promoting a side chat into a regular session.
 */
export function stripInternalSessionTags(tags: ReadonlyArray<string>): string[] {
  return tags.filter((tag) => tag !== SIDE_CHAT_SESSION_TAG)
}

/**
 * Normalize DOM-selected text from a chat message:
 * - Unifies CRLF/CR to LF
 * - Removes zero-width control chars and trims leading/trailing empty lines
 * - Collapses 3+ consecutive blank lines to 2
 * - Clamps very long selections cleanly to MAX_SELECTION_QUOTE_CHARS
 */
export function normalizeSelectedChatText(
  raw: string,
  maxChars = MAX_SELECTION_QUOTE_CHARS
): string | null {
  if (!raw) return null
  const unified = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')

  const lines = unified.split('\n').map((line) => line.replace(/[ \t]+$/g, ''))
  let start = 0
  let end = lines.length
  while (start < end && lines[start]!.trim() === '') start++
  while (end > start && lines[end - 1]!.trim() === '') end--
  if (start >= end) return null

  const trimmed = lines
    .slice(start, end)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (!trimmed) return null
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

export function buildQuotePreview(text: string, maxChars = QUOTE_PREVIEW_MAX_CHARS): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

export function formatQuoteRoleLabel(quote: Pick<ChatQuoteItem, 'role' | 'codeLang'>): string {
  if (quote.codeLang) {
    return `代码 · ${quote.codeLang}`
  }
  switch (quote.role) {
    case 'user':
      return '引用自提问'
    case 'system':
      return '引用自上下文'
    case 'checkpoint':
      return '引用自摘要'
    default:
      return '引用自回复'
  }
}

export function createChatQuoteItem(input: {
  text: string
  messageId?: string | null
  role?: ChatQuoteRole
  codeLang?: string | null
  id?: string
  createdAt?: number
}): ChatQuoteItem | null {
  const normalized = normalizeSelectedChatText(input.text)
  if (!normalized) return null
  const createdAt = input.createdAt ?? Date.now()
  const id =
    input.id ??
    `quote-${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return {
    id,
    text: normalized,
    messageId: input.messageId ?? null,
    role: input.role ?? 'assistant',
    codeLang: input.codeLang?.trim() || null,
    createdAt
  }
}

/**
 * Append a quote while deduplicating identical text (moving the duplicate to
 * the end) and capping total quote count to keep the composer tidy.
 */
export function upsertQuoteList(
  list: ReadonlyArray<ChatQuoteItem>,
  incoming: ChatQuoteItem,
  maxItems = MAX_QUOTES_PER_COMPOSER
): ChatQuoteItem[] {
  const filtered = list.filter((item) => item.text !== incoming.text)
  const next = [...filtered, incoming]
  if (next.length <= maxItems) return next
  return next.slice(next.length - maxItems)
}

/**
 * Format a single ChatQuoteItem as clean GFM Markdown blockquote text.
 * Preserves adaptive fenced code blocks when the quote came from code.
 */
export function formatQuoteAsMarkdown(quote: Pick<ChatQuoteItem, 'text' | 'codeLang'>): string {
  const body = quote.text.trim()
  if (!body) return ''

  if (quote.codeLang) {
    const longestBackticks = (body.match(/`+/g) ?? []).reduce(
      (max, run) => Math.max(max, run.length),
      0
    )
    const fence = '`'.repeat(Math.max(3, longestBackticks + 1))
    const lang = quote.codeLang.replace(/[^\w.+-]/g, '')
    const fenced = `${fence}${lang}\n${body}\n${fence}`
    return fenced
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n')
  }

  return body
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n')
}

/**
 * Combine attached composer quote(s) with the user's instruction into a clean
 * Markdown prompt sent to the model.
 */
export function composePromptWithQuotes(
  quotes: ReadonlyArray<Pick<ChatQuoteItem, 'text' | 'codeLang'>>,
  userText: string,
  fallbackInstruction = DEFAULT_QUOTE_FALLBACK_PROMPT
): string {
  const trimmedUser = userText.trim()
  const formattedQuotes = quotes.map(formatQuoteAsMarkdown).filter(Boolean)
  if (formattedQuotes.length === 0) {
    return trimmedUser
  }
  const quoteSection = formattedQuotes.join('\n\n')
  const instruction = trimmedUser || fallbackInstruction
  return `${quoteSection}\n\n${instruction}`
}

/**
 * Compute floating selection toolbar coordinates relative to the chat pane
 * container, preferring placement above the selection and flipping below when
 * near the top edge, while clamping horizontally inside container bounds.
 */
export function computeSelectionToolbarPosition(
  selectionRect: SelectionAnchorRect,
  containerRect: Pick<SelectionAnchorRect, 'top' | 'left' | 'width' | 'height'>,
  toolbarSize: ToolbarSize,
  options?: { gap?: number; padding?: number; topSafeInset?: number }
): ToolbarPosition {
  const gap = options?.gap ?? 10
  const padding = options?.padding ?? 10
  const topSafeInset = options?.topSafeInset ?? 52

  const relTop = selectionRect.top - containerRect.top
  const relBottom = selectionRect.bottom - containerRect.top
  const relCenterX = selectionRect.left - containerRect.left + selectionRect.width / 2

  const aboveTop = relTop - toolbarSize.height - gap
  const belowTop = relBottom + gap

  let placement: 'above' | 'below' = 'above'
  let top = aboveTop

  if (aboveTop < topSafeInset) {
    if (belowTop + toolbarSize.height + padding <= containerRect.height) {
      placement = 'below'
      top = belowTop
    } else {
      top = Math.max(padding, Math.min(aboveTop, containerRect.height - toolbarSize.height - padding))
    }
  } else if (aboveTop + toolbarSize.height + padding > containerRect.height) {
    top = Math.max(padding, containerRect.height - toolbarSize.height - padding)
  }

  const maxLeft = Math.max(padding, containerRect.width - toolbarSize.width - padding)
  const rawLeft = relCenterX - toolbarSize.width / 2
  const left = Math.max(padding, Math.min(rawLeft, maxLeft))

  return {
    top: Math.round(top),
    left: Math.round(left),
    placement
  }
}

/**
 * Build a concise title for a side-chat session (visible if promoted to main).
 */
export function deriveSideChatTitle(
  mainSessionTitle: string | null | undefined,
  quoteText?: string | null,
  questionText?: string | null
): string {
  const snippetSource = (questionText?.trim() || quoteText?.trim() || mainSessionTitle?.trim() || '对话')
    .replace(/\s+/g, ' ')
    .trim()
  const compact =
    snippetSource.length > 26 ? `${snippetSource.slice(0, 25).trimEnd()}…` : snippetSource
  return `侧边提问 · ${compact}`
}
