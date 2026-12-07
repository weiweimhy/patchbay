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
const ERROR_WARNING_RE =
  /error|fail|failed|exception|timeout|crash|abort|报错|失败|异常|超时|崩溃|中止/i

export function isErrorLikeWarning(warning: string): boolean {
  return ERROR_WARNING_RE.test(warning)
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
        searchParts: [`#${turnNumber}`, title, msg.content ?? '']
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
      }
    }
  }

  return turns.map(({ item, searchParts }) => {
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
