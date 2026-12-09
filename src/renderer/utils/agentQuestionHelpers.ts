import type { ChatMessage, ChatQuestionItem, ChatToolCallItem } from '@shared/types'

export interface ParsedAgentQuestionOption {
  index: number
  rawText: string
  label: string
  isRecommended: boolean
}

export interface ParsedAgentQuestion {
  id: string
  header?: string
  question: string
  isMultiSelect: boolean
  isSecret?: boolean
  options: ParsedAgentQuestionOption[]
}

export interface QuestionDraftAnswer {
  selectedIndices: number[]
  customEnabled: boolean
  customText: string
}

export interface ActivePendingQuestions {
  messageId: string
  questions: ParsedAgentQuestion[]
}

const RECOMMENDED_PREFIX_RE =
  /^(?:\(\s*(?:recommended|推荐)\s*\)|（\s*(?:recommended|推荐)\s*）|\[\s*(?:recommended|推荐)\s*\])\s*/i
const RECOMMENDED_SUFFIX_RE =
  /\s*(?:\(\s*(?:recommended|推荐)\s*\)|（\s*(?:recommended|推荐)\s*）|\[\s*(?:recommended|推荐)\s*\])$/i
const LEADING_INDEX_RE = /^\[\d+\]\s*/

export function parseQuestionOption(rawText: string, index: number): ParsedAgentQuestionOption {
  let cleaned = rawText.trim().replace(LEADING_INDEX_RE, '').trim()
  let isRecommended = false

  if (RECOMMENDED_PREFIX_RE.test(cleaned)) {
    isRecommended = true
    cleaned = cleaned.replace(RECOMMENDED_PREFIX_RE, '').trim()
  }
  if (RECOMMENDED_SUFFIX_RE.test(cleaned)) {
    isRecommended = true
    cleaned = cleaned.replace(RECOMMENDED_SUFFIX_RE, '').trim()
  }

  return {
    index,
    rawText: rawText.trim(),
    label: cleaned || rawText.trim(),
    isRecommended
  }
}

export function normalizeQuestionItems(
  items: readonly ChatQuestionItem[] | undefined | null
): ParsedAgentQuestion[] {
  if (!items || items.length === 0) return []
  const result: ParsedAgentQuestion[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const question = typeof item?.question === 'string' ? item.question.trim() : ''
    if (!question) continue
    const rawOptions = Array.isArray(item.options) ? item.options : []
    const options = rawOptions
      .map((opt) => (typeof opt === 'string' ? opt.trim() : ''))
      .filter(Boolean)
      .map((opt, optIdx) => parseQuestionOption(opt, optIdx))
    result.push({
      id: item.id?.trim() || `q-${i + 1}`,
      header: item.header?.trim() || undefined,
      question,
      isMultiSelect: Boolean(item.isMultiSelect),
      ...(item.isSecret ? { isSecret: true } : {}),
      options
    })
  }
  return result
}

function isAskQuestionToolCall(tc: ChatToolCallItem): boolean {
  const name = tc.name.trim().toLowerCase()
  return (
    name === 'ask_question' ||
    name === 'run ask_question' ||
    name === 'request_user_input' ||
    name === 'run request_user_input'
  )
}

function parseQuestionsFromToolArgs(argsPreview: string): ChatQuestionItem[] | null {
  const trimmed = argsPreview.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (!Array.isArray(parsed.questions)) return null
    const items: ChatQuestionItem[] = []
    for (const raw of parsed.questions) {
      if (!raw || typeof raw !== 'object') continue
      const rec = raw as Record<string, unknown>
      const question =
        typeof rec.question === 'string' && rec.question.trim()
          ? rec.question.trim()
          : typeof rec.prompt === 'string' && rec.prompt.trim()
            ? rec.prompt.trim()
            : ''
      if (!question) continue
      const rawOptions = Array.isArray(rec.options) ? rec.options : []
      const options: string[] = []
      for (const opt of rawOptions) {
        if (typeof opt === 'string' && opt.trim()) {
          options.push(opt.trim())
        } else if (opt && typeof opt === 'object') {
          const optRec = opt as Record<string, unknown>
          const label =
            typeof optRec.label === 'string' && optRec.label.trim()
              ? optRec.label.trim()
              : typeof optRec.title === 'string' && optRec.title.trim()
                ? optRec.title.trim()
                : ''
          const desc =
            typeof optRec.description === 'string' && optRec.description.trim()
              ? optRec.description.trim()
              : ''
          if (label) options.push(desc ? `${label} — ${desc}` : label)
        }
      }
      items.push({
        ...(typeof rec.id === 'string' && rec.id.trim() ? { id: rec.id.trim() } : {}),
        ...(typeof rec.header === 'string' && rec.header.trim() ? { header: rec.header.trim() } : {}),
        question,
        options,
        ...(rec.is_multi_select === true || rec.isMultiSelect === true
          ? { isMultiSelect: true }
          : {})
      })
    }
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}

const NUMBERED_OPTION_LINE_RE = /^\s*[-*•]\s*\[(\d+)\]\s+(.+?)\s*$/

/**
 * Parses the exact plain-text markdown dump emitted by headless `agy acp` for `ask_question`:
 * ```
 * Question text?
 * - [1] (Recommended) Option A
 * - [2] Option B
 * ```
 * When `strictRecommendedHint` is true (no explicit `ask_question` tool call present),
 * requires at least one `(Recommended)` / `（推荐）` marker so ordinary bullet lists are never hijacked.
 */
export function parseQuestionMarkdownDump(
  content: string,
  options?: { requireRecommendedHint?: boolean }
): ChatQuestionItem[] {
  if (!content.trim()) return []
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const items: ChatQuestionItem[] = []

  let i = 0
  while (i < lines.length) {
    const rawLine = lines[i]!.trim()
    if (!rawLine || NUMBERED_OPTION_LINE_RE.test(rawLine)) {
      i++
      continue
    }

    // Look ahead past optional blank lines for `- [1] ...`
    let j = i + 1
    while (j < lines.length && lines[j]!.trim() === '') j++

    const firstOpt = j < lines.length ? NUMBERED_OPTION_LINE_RE.exec(lines[j]!) : null
    if (!firstOpt || Number(firstOpt[1]) !== 1) {
      i++
      continue
    }

    const parsedOptions: string[] = []
    let expectedNum = 1
    while (j < lines.length) {
      const m = NUMBERED_OPTION_LINE_RE.exec(lines[j]!)
      if (!m || Number(m[1]) !== expectedNum) break
      parsedOptions.push(m[2]!.trim())
      expectedNum++
      j++
    }

    if (parsedOptions.length >= 2) {
      const cleanQuestion = rawLine
        .replace(/^#{1,4}\s+/, '')
        .replace(/^\*\*(.+)\*\*$/, '$1')
        .trim()
      if (cleanQuestion) {
        items.push({
          question: cleanQuestion,
          options: parsedOptions
        })
      }
      i = j
      continue
    }

    i++
  }

  if (items.length === 0) return []
  if (options?.requireRecommendedHint) {
    const hasRecommended = items.some((q) =>
      q.options.some((opt) => RECOMMENDED_PREFIX_RE.test(opt) || RECOMMENDED_SUFFIX_RE.test(opt))
    )
    if (!hasRecommended) return []
  }

  return items
}

export function extractMessageQuestions(
  msg: Pick<ChatMessage, 'questions' | 'toolCalls' | 'content'> | null | undefined
): ParsedAgentQuestion[] {
  if (!msg) return []

  // Priority 1: Structured questions captured directly from adapter rawInput (never truncated)
  if (msg.questions && msg.questions.length > 0) {
    const normalized = normalizeQuestionItems(msg.questions)
    if (normalized.length > 0) return normalized
  }

  // Priority 2: Legacy/persisted ask_question tool call JSON args
  const askToolCalls = (msg.toolCalls ?? []).filter(isAskQuestionToolCall)
  if (askToolCalls.length > 0) {
    for (let i = askToolCalls.length - 1; i >= 0; i--) {
      const parsed = parseQuestionsFromToolArgs(askToolCalls[i]!.argsPreview)
      if (parsed && parsed.length > 0) {
        const normalized = normalizeQuestionItems(parsed)
        if (normalized.length > 0) return normalized
      }
    }
    // Fallback when argsPreview was truncated at 2048 chars: parse exact agy markdown dump
    const fromDump = parseQuestionMarkdownDump(msg.content, { requireRecommendedHint: false })
    if (fromDump.length > 0) return normalizeQuestionItems(fromDump)
  }

  // Priority 3: Exact agy acp dump with explicit (Recommended) marker (e.g. imported history)
  const fromRecommendedDump = parseQuestionMarkdownDump(msg.content, {
    requireRecommendedHint: true
  })
  if (fromRecommendedDump.length > 0) {
    return normalizeQuestionItems(fromRecommendedDump)
  }

  return []
}

function normalizeForMatch(text: string): string {
  return text
    .trim()
    .replace(/^#{1,4}\s+/, '')
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/[？?]\s*$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/**
 * Strips the duplicated plain-text `ask_question` listing emitted by `agy acp` from message content,
 * while preserving any normal assistant prose written before or after the questions.
 */
export function stripQuestionDumpFromContent(
  content: string,
  questions: readonly ParsedAgentQuestion[],
  opts?: { streaming?: boolean }
): string {
  if (!content || questions.length === 0) return content

  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const normalizedQuestions = questions.map((q) => ({
    qNorm: normalizeForMatch(q.question),
    optNorms: new Set(
      q.options.flatMap((o) => [normalizeForMatch(o.rawText), normalizeForMatch(o.label)])
    ),
    optCount: q.options.length
  }))

  const keepLine = new Array<boolean>(lines.length).fill(true)
  let i = 0

  while (i < lines.length) {
    const lineNorm = normalizeForMatch(lines[i]!)
    if (!lineNorm) {
      i++
      continue
    }

    const matchedQ = normalizedQuestions.find(
      (q) =>
        q.qNorm === lineNorm ||
        (opts?.streaming && lineNorm.length >= 4 && q.qNorm.startsWith(lineNorm))
    )

    if (!matchedQ) {
      i++
      continue
    }

    // Check following lines for bullet options
    let j = i + 1
    while (j < lines.length && lines[j]!.trim() === '') j++

    let optionLinesMatched = 0
    let k = j
    while (k < lines.length) {
      const optMatch = /^\s*[-*•]\s*(?:\[\d+\]\s*)?(.+?)\s*$/.exec(lines[k]!)
      if (!optMatch) break
      const optBody = optMatch[1]!.trim()
      const optNorm = normalizeForMatch(optBody)
      const optWithoutRec = normalizeForMatch(
        optBody.replace(RECOMMENDED_PREFIX_RE, '').replace(RECOMMENDED_SUFFIX_RE, '')
      )
      const isKnownOption =
        matchedQ.optNorms.has(optNorm) ||
        matchedQ.optNorms.has(optWithoutRec) ||
        (opts?.streaming &&
          [...matchedQ.optNorms].some((known) => known.startsWith(optNorm) || known.startsWith(optWithoutRec)))
      if (!isKnownOption) break
      optionLinesMatched++
      k++
    }

    const isStreamingTailOnly = opts?.streaming && j >= lines.length
    if (optionLinesMatched > 0 || isStreamingTailOnly) {
      const endIdx = optionLinesMatched > 0 ? k : lines.length
      for (let idx = i; idx < endIdx; idx++) {
        keepLine[idx] = false
      }
      i = endIdx
      continue
    }

    i++
  }

  const remaining = lines.filter((_, idx) => keepLine[idx]).join('\n')
  return remaining.replace(/\n{3,}/g, '\n\n').trim()
}

export function findActivePendingQuestions(
  messages: readonly ChatMessage[],
  opts?: { isSending?: boolean; hasStreaming?: boolean }
): ActivePendingQuestions | null {
  if (opts?.isSending || opts?.hasStreaming) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role === 'system' || msg.role === 'checkpoint') continue
    if (msg.role !== 'assistant') return null
    const questions = extractMessageQuestions(msg)
    return questions.length > 0 ? { messageId: msg.id, questions } : null
  }
  return null
}

export function createEmptyDraftAnswer(): QuestionDraftAnswer {
  return {
    selectedIndices: [],
    customEnabled: false,
    customText: ''
  }
}

export function isQuestionAnswered(answer: QuestionDraftAnswer | undefined): boolean {
  if (!answer) return false
  if (answer.selectedIndices.length > 0) return true
  if (answer.customEnabled && answer.customText.trim().length > 0) return true
  return false
}

export function getRecommendedOptionIndex(question: ParsedAgentQuestion): number {
  const recIdx = question.options.findIndex((o) => o.isRecommended)
  return recIdx >= 0 ? recIdx : -1
}

export function hasAnyRecommendedOption(questions: readonly ParsedAgentQuestion[]): boolean {
  return questions.some((q) => getRecommendedOptionIndex(q) >= 0)
}

export function formatQuestionAnswersPrompt(
  questions: readonly ParsedAgentQuestion[],
  answersById: Record<string, QuestionDraftAnswer | undefined>
): string {
  const entries: Array<{
    q: ParsedAgentQuestion
    selectedLabels: string[]
    customText: string
  }> = []

  for (const q of questions) {
    const ans = answersById[q.id]
    if (!isQuestionAnswered(ans)) continue
    const selectedLabels = [...(ans?.selectedIndices ?? [])]
      .sort((a, b) => a - b)
      .map((idx) => {
        const opt = q.options[idx]
        return opt ? `[${idx + 1}] ${opt.label}` : null
      })
      .filter((v): v is string => v !== null)
    const customText = ans?.customEnabled ? ans.customText.trim() : ''
    entries.push({ q, selectedLabels, customText })
  }

  if (entries.length === 0) return ''

  if (questions.length === 1 && entries.length === 1) {
    const { q, selectedLabels, customText } = entries[0]!
    if (selectedLabels.length === 1 && !customText) {
      return `关于「${q.question}」：\n选择：${selectedLabels[0]}`
    }
    if (selectedLabels.length === 0 && customText) {
      return `关于「${q.question}」：\n${customText}`
    }
    const parts: string[] = [`关于「${q.question}」：`]
    if (selectedLabels.length > 0) {
      parts.push(`选择：${selectedLabels.join('；')}`)
    }
    if (customText) {
      parts.push(`补充：${customText}`)
    }
    return parts.join('\n')
  }

  const lines: string[] = ['以下是我对上述问题的确认：', '']
  entries.forEach((entry, idx) => {
    lines.push(`${idx + 1}. ${entry.q.question}`)
    if (entry.selectedLabels.length > 0) {
      lines.push(`   - 选择：${entry.selectedLabels.join('；')}`)
    }
    if (entry.customText) {
      lines.push(
        `   - ${entry.selectedLabels.length > 0 ? '补充' : '自定义'}：${entry.customText}`
      )
    }
  })
  return lines.join('\n').trim()
}

export function extractStructuredQuestionAnswers(
  questions: readonly ParsedAgentQuestion[],
  answersById: Record<string, QuestionDraftAnswer | undefined>
): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const q of questions) {
    const ans = answersById[q.id]
    if (!isQuestionAnswered(ans)) continue
    const values: string[] = []
    for (const idx of [...(ans?.selectedIndices ?? [])].sort((a, b) => a - b)) {
      const opt = q.options[idx]
      if (opt) values.push(opt.rawText || opt.label)
    }
    const customText = ans?.customEnabled ? ans.customText.trim() : ''
    if (customText) values.push(customText)
    if (values.length > 0) {
      result[q.id] = values
    }
  }
  return result
}
