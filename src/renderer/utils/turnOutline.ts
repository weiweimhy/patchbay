import type { ChatMessage } from '@shared/types'

export interface TurnOutlineItem {
  /** 1-based user turn number (#1..#N) */
  turnNumber: number
  /** Message ID of the user prompt that started this turn */
  messageId: string
  /** Index of the user message in the ChatMessage[] array (for virtual scrollToIndex) */
  messageIndex: number
  /** Concise single-line title extracted from the user prompt */
  title: string
  /** Concise plain-text summary extracted from the assistant reply (or checkpoint) in this turn */
  replyPreview: string
  /** Unix ms timestamp of the user prompt */
  createdAt: number
  /** Total tool calls invoked by assistant replies in this turn */
  toolCallCount: number
  /** Number of tool calls with status === 'error' in this turn */
  errorToolCallCount: number
  /** Total warning entries recorded on assistant replies in this turn */
  warningCount: number
  /** True if any tool call failed or any error/abort warning occurred in this turn */
  hasError: boolean
  /** True if any non-empty warning was emitted in this turn */
  hasWarning: boolean
  /** True if an auto/manual compaction checkpoint occurred in this turn */
  hasCheckpoint: boolean
  /** Number of checkpoint cards within this turn */
  checkpointCount: number
  /** Number of image/file attachments attached to the user prompt */
  attachmentCount: number
  /** Number of assistant reply messages belonging to this turn */
  assistantReplyCount: number
  /** Lowercase searchable text aggregating turn number, prompt, tool names, warnings & checkpoints */
  searchText: string
}

const DEFAULT_MAX_TITLE_LENGTH = 72
const DEFAULT_MAX_REPLY_PREVIEW_LENGTH = 140
const ERROR_WARNING_RE =
  /error|fail|failed|exception|timeout|crash|abort|报错|失败|异常|超时|崩溃|中止/i

export function isErrorLikeWarning(warning: string): boolean {
  return ERROR_WARNING_RE.test(warning)
}

export function extractTurnReplyPreview(
  content: string,
  maxLength = DEFAULT_MAX_REPLY_PREVIEW_LENGTH
): string {
  if (!content) return ''
  const cleaned = content
    .replace(/```[a-zA-Z0-9_-]*\r?\n?/g, ' ')
    .replace(/```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) return ''
  if (cleaned.length <= maxLength) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

export function extractTurnOutlineTitle(
  content: string,
  attachmentCount = 0,
  maxLength = DEFAULT_MAX_TITLE_LENGTH
): string {
  const lines = content.split(/\r?\n/)
  let firstLine = ''
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (trimmed) {
      firstLine = trimmed
      break
    }
  }

  if (!firstLine) {
    return attachmentCount > 0 ? `[附件 ×${attachmentCount}]` : '（空白消息）'
  }

  const stripped = firstLine
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()

  const normalized = stripped || firstLine.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) {
    return normalized
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

/**
 * Aggregates a conversation's ChatMessage[] into per-user-turn outline entries.
 * Each turn begins at a `user` message and summarizes all subsequent `assistant`
 * and `checkpoint` messages until the next `user` message.
 */
export function buildTurnOutline(messages: readonly ChatMessage[]): TurnOutlineItem[] {
  if (!messages || messages.length === 0) return []

  interface MutableTurn {
    item: TurnOutlineItem
    searchParts: string[]
    assistantPreview: string
    checkpointPreview: string
  }

  const turns: MutableTurn[] = []
  let current: MutableTurn | null = null

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg) continue

    if (msg.role === 'user') {
      const turnNumber = turns.length + 1
      const attachmentCount = msg.attachments?.length ?? 0
      const title = extractTurnOutlineTitle(msg.content ?? '', attachmentCount)
      const entry: MutableTurn = {
        item: {
          turnNumber,
          messageId: msg.id,
          messageIndex: i,
          title,
          replyPreview: '',
          createdAt: msg.createdAt,
          toolCallCount: 0,
          errorToolCallCount: 0,
          warningCount: 0,
          hasError: false,
          hasWarning: false,
          hasCheckpoint: false,
          checkpointCount: 0,
          attachmentCount,
          assistantReplyCount: 0,
          searchText: ''
        },
        searchParts: [`#${turnNumber}`, title, msg.content ?? ''],
        assistantPreview: '',
        checkpointPreview: ''
      }
      if (msg.attachments && msg.attachments.length > 0) {
        for (const att of msg.attachments) {
          if (att.fileName) entry.searchParts.push(att.fileName)
        }
      }
      turns.push(entry)
      current = entry
      continue
    }

    if (!current) continue

    if (msg.role === 'assistant') {
      current.item.assistantReplyCount += 1
      const preview = extractTurnReplyPreview(msg.content ?? '')
      if (preview) {
        current.assistantPreview = preview
      }

      if (msg.toolCalls && msg.toolCalls.length > 0) {
        current.item.toolCallCount += msg.toolCalls.length
        for (const tc of msg.toolCalls) {
          if (tc.name) current.searchParts.push(tc.name)
          if (tc.status === 'error') {
            current.item.errorToolCallCount += 1
            current.item.hasError = true
          }
        }
      }

      if (msg.warnings && msg.warnings.length > 0) {
        current.item.warningCount += msg.warnings.length
        current.item.hasWarning = true
        for (const w of msg.warnings) {
          if (!w) continue
          current.searchParts.push(w)
          if (isErrorLikeWarning(w)) {
            current.item.hasError = true
          }
        }
      }
      continue
    }

    if (msg.role === 'checkpoint' || msg.checkpoint) {
      current.item.hasCheckpoint = true
      current.item.checkpointCount += 1
      if (msg.checkpoint?.checkpointId) {
        current.searchParts.push(msg.checkpoint.checkpointId)
      }
      if (msg.checkpoint?.triggerReason) {
        current.searchParts.push(msg.checkpoint.triggerReason)
      }
      if (msg.checkpoint?.summaryMarkdown) {
        current.searchParts.push(msg.checkpoint.summaryMarkdown.slice(0, 300))
        const cpPreview = extractTurnReplyPreview(msg.checkpoint.summaryMarkdown)
        if (cpPreview) {
          current.checkpointPreview = cpPreview
        }
      }
    }
  }

  return turns.map(({ item, searchParts, assistantPreview, checkpointPreview }) => {
    if (item.hasCheckpoint) {
      searchParts.push('checkpoint 压缩 检查点')
    }
    if (item.hasError) {
      searchParts.push('error 报错 失败')
    }
    if (item.toolCallCount > 0) {
      searchParts.push('tool 工具')
    }
    return {
      ...item,
      replyPreview: assistantPreview || checkpointPreview || '',
      searchText: searchParts.join('\n').toLowerCase()
    }
  })
}

/**
 * Filters turn outline entries by whitespace-separated case-insensitive keywords.
 * Matches turn numbers (#1), prompt titles/text, tool names, warnings, and checkpoint/error tags.
 */
export function filterTurnOutline(
  items: readonly TurnOutlineItem[],
  query: string
): TurnOutlineItem[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...items]

  const tokens = trimmed.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...items]

  return items.filter((item) => {
    const haystack = item.searchText || `#${item.turnNumber} ${item.title}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

/**
 * Cycles highlighted index inside the TurnOutlinePopover list via ArrowUp (-1) / ArrowDown (+1).
 */
export function stepTurnOutlineIndex(
  currentIndex: number,
  total: number,
  direction: 1 | -1
): number {
  if (total <= 0) return -1
  if (currentIndex < 0 || currentIndex >= total) {
    return direction === 1 ? 0 : total - 1
  }
  return (currentIndex + direction + total) % total
}

export function formatTurnOutlineTime(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return ''
  try {
    return new Date(createdAt).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return ''
  }
}

/**
 * Formats a timestamp as `YYYY年M月D日 HH:mm` for hover preview cards.
 */
export function formatTurnOutlineDateTime(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return ''
  const d = new Date(createdAt)
  if (Number.isNaN(d.getTime())) return ''
  const year = d.getFullYear()
  const month = d.getMonth() + 1
  const day = d.getDate()
  const hours = String(d.getHours()).padStart(2, '0')
  const minutes = String(d.getMinutes()).padStart(2, '0')
  return `${year}年${month}月${day}日 ${hours}:${minutes}`
}

/**
 * Formats a timestamp concisely for Antigravity-style hover cards:
 * - Same calendar day: `HH:mm` (e.g. `11:02`)
 * - Same year, earlier day: `M月D日 HH:mm`
 * - Earlier year: `YYYY年M月D日 HH:mm`
 */
export function formatTurnOutlineSmartTime(
  createdAt: number,
  nowMs: number = Date.now()
): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return ''
  const d = new Date(createdAt)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date(nowMs)
  const hours = String(d.getHours()).padStart(2, '0')
  const minutes = String(d.getMinutes()).padStart(2, '0')
  const sameYear = d.getFullYear() === now.getFullYear()
  const sameDay = sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) {
    return `${hours}:${minutes}`
  }
  if (sameYear) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hours}:${minutes}`
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hours}:${minutes}`
}

/**
 * Resolves which turn outline item should be marked active based on the current
 * top visible message index (or bottom-pinned state).
 */
export function resolveActiveTurnMessageId(
  items: readonly TurnOutlineItem[],
  visibleMessageIndex: number,
  isAtBottom = false
): string | null {
  if (items.length === 0) return null
  if (isAtBottom) {
    return items[items.length - 1]!.messageId
  }
  let matched = items[0]!.messageId
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.messageIndex <= visibleMessageIndex) {
      matched = item.messageId
    } else {
      break
    }
  }
  return matched
}
