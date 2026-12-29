import type { Session } from '@shared/types'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'

export const SIDE_CHAT_SESSION_TAG = SIDE_CHAT_INTERNAL_TAG
export const MAX_SELECTION_QUOTE_CHARS = 4000
export const MAX_QUOTES_PER_COMPOSER = 5
export const QUOTE_PREVIEW_MAX_CHARS = 160
export const DEFAULT_QUOTE_FALLBACK_PROMPT = '请针对以上引用内容进一步说明。'

export type ChatQuoteRole = 'user' | 'assistant' | 'system' | 'checkpoint' | 'file'

export type FileQuoteSourceKind = 'preview' | 'markdown' | 'csv' | 'diff' | 'rich' | 'image'

export interface ChatQuoteFileContext {
  relPath: string
  absPath?: string | null
  isExternal?: boolean
  startLine?: number | null
  endLine?: number | null
  totalLines?: number | null
  symbolHint?: string | null
  surroundingLine?: string | null
  isWholeFile?: boolean
  isDirtyDraft?: boolean
  sourceKind?: FileQuoteSourceKind
  metaHint?: string | null
}

export interface ChatQuoteItem {
  id: string
  text: string
  messageId: string | null
  role: ChatQuoteRole
  codeLang?: string | null
  fileContext?: ChatQuoteFileContext | null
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

export function formatFileQuoteLocationLabel(
  fileContext: Pick<ChatQuoteFileContext, 'relPath' | 'absPath' | 'isExternal' | 'startLine' | 'endLine'>,
  opts?: { fullPath?: boolean }
): string {
  const rawPath = fileContext.isExternal
    ? fileContext.absPath?.trim() || fileContext.relPath
    : fileContext.relPath
  const normalized = rawPath.replace(/\\/g, '/')
  const base = opts?.fullPath ? normalized : normalized.split('/').pop() || normalized
  const start =
    typeof fileContext.startLine === 'number' && Number.isFinite(fileContext.startLine) && fileContext.startLine > 0
      ? Math.floor(fileContext.startLine)
      : null
  const end =
    typeof fileContext.endLine === 'number' && Number.isFinite(fileContext.endLine) && fileContext.endLine > 0
      ? Math.floor(fileContext.endLine)
      : null
  if (!start) return base
  if (end && end > start) return `${base}:L${start}-L${end}`
  return `${base}:L${start}`
}

export function formatQuoteRoleLabel(
  quote: Pick<ChatQuoteItem, 'role' | 'codeLang' | 'fileContext'>
): string {
  if (quote.fileContext) {
    return formatFileQuoteLocationLabel(quote.fileContext)
  }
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
    case 'file':
      return '引用自文件'
    default:
      return '引用自回复'
  }
}

export function createChatQuoteItem(input: {
  text: string
  messageId?: string | null
  role?: ChatQuoteRole
  codeLang?: string | null
  fileContext?: ChatQuoteFileContext | null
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
    role: input.role ?? (input.fileContext ? 'file' : 'assistant'),
    codeLang: input.codeLang?.trim() || null,
    ...(input.fileContext ? { fileContext: input.fileContext } : {}),
    createdAt
  }
}

function buildQuoteDedupKey(item: ChatQuoteItem): string {
  const fc = item.fileContext
  if (!fc) return `text:${item.text}`
  const pathKey = fc.isExternal ? fc.absPath || fc.relPath : fc.relPath
  return `file:${pathKey}:${fc.startLine ?? ''}:${fc.endLine ?? ''}:${fc.isWholeFile ? 'whole' : 'sel'}:${item.text}`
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
  const incomingKey = buildQuoteDedupKey(incoming)
  const filtered = list.filter((item) => buildQuoteDedupKey(item) !== incomingKey)
  const next = [...filtered, incoming]
  if (next.length <= maxItems) return next
  return next.slice(next.length - maxItems)
}

const AT_TOKEN_SAFE_PATH_RE = /^[^\s@`"'()[\]{}<>|]+$/

function buildFileContextHeaderLine(fc: ChatQuoteFileContext): string {
  const displayPath = (fc.isExternal ? fc.absPath?.trim() || fc.relPath : fc.relPath).replace(
    /\\/g,
    '/'
  )
  const start =
    typeof fc.startLine === 'number' && Number.isFinite(fc.startLine) && fc.startLine > 0
      ? Math.floor(fc.startLine)
      : null
  const end =
    typeof fc.endLine === 'number' && Number.isFinite(fc.endLine) && fc.endLine > 0
      ? Math.floor(fc.endLine)
      : null

  let locationToken: string
  if (fc.isWholeFile) {
    locationToken =
      !fc.isExternal && AT_TOKEN_SAFE_PATH_RE.test(displayPath)
        ? `@${displayPath}`
        : `\`${displayPath}\``
  } else if (start) {
    const linePart = end && end > start ? `L${start}-L${end}` : `L${start}`
    locationToken = `\`${displayPath}:${linePart}\``
  } else {
    locationToken = `\`${displayPath}\``
  }

  const metaParts: string[] = []
  if (typeof fc.totalLines === 'number' && Number.isFinite(fc.totalLines) && fc.totalLines > 0) {
    metaParts.push(`共 ${Math.floor(fc.totalLines)} 行`)
  }
  if (fc.isWholeFile && start) {
    metaParts.push(`当前查看约 L${start}`)
  }
  if (fc.symbolHint?.trim()) {
    metaParts.push(`作用域：\`${fc.symbolHint.trim().replace(/`/g, "'")}\``)
  }
  if (fc.sourceKind === 'diff') {
    metaParts.push('Diff 审阅视图')
  }
  if (fc.isDirtyDraft) {
    metaParts.push('含未保存编辑草稿')
  }
  if (fc.metaHint?.trim()) {
    metaParts.push(fc.metaHint.trim())
  }
  if (fc.isExternal) {
    metaParts.push('工作区外文件')
  }

  const suffix = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : ''
  return `> 文件：${locationToken}${suffix}`
}

/**
 * Format a single ChatQuoteItem as clean GFM Markdown blockquote text.
 * Preserves adaptive fenced code blocks when the quote came from code and
 * includes structured file-location context when quoted from a workbench file.
 */
export function formatQuoteAsMarkdown(
  quote: Pick<ChatQuoteItem, 'text' | 'codeLang' | 'fileContext'>
): string {
  const fc = quote.fileContext ?? null
  if (fc?.isWholeFile) {
    return buildFileContextHeaderLine(fc)
  }

  const body = quote.text.trim()
  if (!body) return fc ? buildFileContextHeaderLine(fc) : ''

  let bodyBlock: string
  if (quote.codeLang) {
    const longestBackticks = (body.match(/`+/g) ?? []).reduce(
      (max, run) => Math.max(max, run.length),
      0
    )
    const fence = '`'.repeat(Math.max(3, longestBackticks + 1))
    const lang = quote.codeLang.replace(/[^\w.+-]/g, '')
    const fenced = `${fence}${lang}\n${body}\n${fence}`
    bodyBlock = fenced
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n')
  } else {
    bodyBlock = body
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n')
  }

  if (!fc) return bodyBlock

  const lines: string[] = [buildFileContextHeaderLine(fc)]
  if (fc.surroundingLine?.trim()) {
    const safeLine = fc.surroundingLine.trim().replace(/`/g, "'")
    const lineTag =
      typeof fc.startLine === 'number' && fc.startLine > 0 ? `L${Math.floor(fc.startLine)}` : '当前行'
    lines.push(`> 所在行（${lineTag}）：\`${safeLine}\``)
  }
  lines.push(bodyBlock)
  return lines.join('\n')
}

/**
 * Combine attached composer quote(s) with the user's instruction into a clean
 * Markdown prompt sent to the model.
 */
export function composePromptWithQuotes(
  quotes: ReadonlyArray<Pick<ChatQuoteItem, 'text' | 'codeLang' | 'fileContext'>>,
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
