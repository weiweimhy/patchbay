/**
 * Local zero-cost session title derivation from the user's first prompt.
 *
 * Cleans Markdown syntax, fenced code blocks, `@file` mentions, bare URLs,
 * and mild conversational openers, then extracts a concise first sentence
 * bounded by visual column width (CJK=2, ASCII=1).
 *
 * Returns `null` when no meaningful natural-language text remains (e.g. pure
 * code, blank text, or pure file mentions) so the caller can fall back to the
 * underlying engine's native title event.
 */

export const DEFAULT_SESSION_TITLE = '新会话'
export const DEFAULT_MAX_TITLE_DISPLAY_WIDTH = 40

const FENCED_CODE_BLOCK_RE = /(?:```[\s\S]*?```|~~~[\s\S]*?~~~)/g
const UNCLOSED_FENCE_RE = /(?:```|~~~)[\s\S]*$/g
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\([^)]+\)/g
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
const INLINE_CODE_RE = /`([^`\r\n]+)`/g
const EMPHASIS_RE = /(\*\*|__|~~)([^*\n_~]+?)\1/g
// Match @file mentions at start or after whitespace, avoiding email addresses like a@b.com
const AT_FILE_MENTION_RE = /(^|\s)@(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s@]*[\\/][^\s@]*|[^\s@]+\.[A-Za-z0-9]{1,10})(?=\s|$|[，。！？、,;；:：)])/g
const BARE_URL_RE = /https?:\/\/\S+/gi
const LINE_PREFIX_RE = /^(?:\s*(?:#{1,6}\s+|>\s*|[-*+•]\s+|\d+[.)、]\s+)(?:\[[ xX]\]\s+)?)+/
const GREETING_PREFIX_RE = /^(?:你好|您好|哈喽|嗨|hi|hello|hey)(?:[，,！!。.\s]+|$)/i
const POLITE_OPENER_RE =
  /^(?:请问(?:一下)?|麻烦(?:你)?(?:帮我|帮忙)?|请(?:你)?(?:帮我|帮忙)?|帮我|帮忙|能不能(?:帮我)?|可以(?:帮我)?|我想(?:让你?|请)?|我要|需要(?:你)?)[，,：:\s]*/
const TRAILING_PUNCT_RE = /[，,、。.:：;；\-–—(\[【（\s]+$/
const MEANINGFUL_CHAR_RE = /[\p{Script=Han}\p{Letter}\p{Number}]/gu

export function isDefaultSessionTitle(title: string | null | undefined): boolean {
  const trimmed = (title ?? '').trim()
  return trimmed.length === 0 || trimmed === DEFAULT_SESSION_TITLE || trimmed.startsWith(DEFAULT_SESSION_TITLE)
}

export function measureDisplayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    width += cp <= 0x7f ? 1 : 2
  }
  return width
}

function cleanLine(raw: string): string {
  let line = raw
  line = line.replace(MARKDOWN_IMAGE_RE, '$1')
  line = line.replace(MARKDOWN_LINK_RE, '$1')
  line = line.replace(INLINE_CODE_RE, '$1')
  line = line.replace(EMPHASIS_RE, '$2')
  line = line.replace(AT_FILE_MENTION_RE, '$1')
  line = line.replace(BARE_URL_RE, ' ')
  line = line.replace(LINE_PREFIX_RE, '')
  line = line.replace(/\s+/g, ' ').trim()
  return line
}

function stripMildOpeners(text: string): string {
  let current = text
  const afterGreeting = current.replace(GREETING_PREFIX_RE, '').trim()
  if (afterGreeting && measureDisplayWidth(afterGreeting) >= 8) {
    current = afterGreeting
  }
  const afterPolite = current.replace(POLITE_OPENER_RE, '').trim()
  if (afterPolite && measureDisplayWidth(afterPolite) >= 8) {
    current = afterPolite
  }
  return current
}

function extractFirstSentence(line: string, maxWidth: number): string {
  // Prefer stopping at Chinese/English sentence enders (avoid breaking filenames like LeftSidebar.tsx or v1.2)
  const boundaryRe = /[。！？!?]|(?<!\d)\.(?=\s|$)/g
  let match: RegExpExecArray | null
  while ((match = boundaryRe.exec(line)) !== null) {
    const endIdx = match.index + match[0].length
    const sentence = line.slice(0, endIdx).trim()
    const cleanWidth = measureDisplayWidth(sentence.replace(TRAILING_PUNCT_RE, '').trim())
    if (cleanWidth >= 10 && cleanWidth <= maxWidth) {
      return sentence
    }
    if (cleanWidth > maxWidth) {
      return sentence
    }
  }
  return line
}

function truncateByDisplayWidth(text: string, maxWidth: number): string {
  const normalized = text.replace(TRAILING_PUNCT_RE, '').trim()
  if (measureDisplayWidth(normalized) <= maxWidth) {
    return normalized
  }

  // When a single sentence exceeds maxWidth, prefer landing cleanly on a clause boundary (comma/semicolon)
  // if the leading clause is already substantial (>= 16 display cols, i.e. >= 8 CJK chars).
  const clauseRe = /[，,；;]/g
  let bestClause = ''
  let clauseMatch: RegExpExecArray | null
  while ((clauseMatch = clauseRe.exec(normalized)) !== null) {
    const candidate = normalized.slice(0, clauseMatch.index).replace(TRAILING_PUNCT_RE, '').trim()
    const width = measureDisplayWidth(candidate)
    if (width >= 16 && width <= maxWidth) {
      bestClause = candidate
      break
    }
    if (width > maxWidth) break
  }
  if (bestClause) {
    return bestClause
  }

  const budget = Math.max(4, maxWidth - 2)
  const chars = Array.from(normalized)
  let acc = ''
  let width = 0
  let cutIndex = 0

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]
    const cp = ch.codePointAt(0) ?? 0
    const chWidth = cp <= 0x7f ? 1 : 2
    if (width + chWidth > budget) {
      cutIndex = i
      break
    }
    acc += ch
    width += chWidth
    cutIndex = i + 1
  }

  // If cutting in the middle of an ASCII word, try to step back to the nearest whitespace/delimiter
  const prevChar = cutIndex > 0 ? chars[cutIndex - 1] : ''
  const nextChar = cutIndex < chars.length ? chars[cutIndex] : ''
  if (/[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar)) {
    const lastBreak = acc.search(/[\s，,、；;：:][^\s，,、；;：:]*$/)
    if (lastBreak > 0 && measureDisplayWidth(acc.slice(0, lastBreak)) >= Math.floor(budget * 0.55)) {
      acc = acc.slice(0, lastBreak)
    }
  }

  const trimmed = acc.replace(TRAILING_PUNCT_RE, '').trim()
  return trimmed ? `${trimmed}…` : ''
}

export function deriveSessionTitleFromPrompt(
  prompt: string,
  maxWidth: number = DEFAULT_MAX_TITLE_DISPLAY_WIDTH
): string | null {
  if (typeof prompt !== 'string' || !prompt.trim()) return null

  const withoutCodeBlocks = prompt
    .replace(FENCED_CODE_BLOCK_RE, '\n')
    .replace(UNCLOSED_FENCE_RE, '\n')

  const lines = withoutCodeBlocks.split(/\r?\n/)
  let candidate = ''

  for (const rawLine of lines) {
    const cleaned = cleanLine(rawLine)
    if (!cleaned) continue
    const meaningfulMatches = cleaned.match(MEANINGFUL_CHAR_RE)
    if (!meaningfulMatches || meaningfulMatches.length < 2) continue
    candidate = cleaned
    break
  }

  if (!candidate) return null

  candidate = stripMildOpeners(candidate)
  candidate = extractFirstSentence(candidate, maxWidth)
  candidate = truncateByDisplayWidth(candidate, maxWidth)

  const finalMatches = candidate.match(MEANINGFUL_CHAR_RE)
  if (!finalMatches || finalMatches.length < 2) return null

  return candidate
}
