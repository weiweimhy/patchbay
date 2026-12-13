import type { IBufferCellPosition, IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm'

export interface ExtractedTerminalWebLink {
  url: string
  /** Inclusive UTF-16 start index in the logical line string. */
  startIndex: number
  /** Exclusive UTF-16 end index in the logical line string. */
  endIndex: number
}

const MAX_WRAPPED_LINK_LINES = 16
const TERMINAL_URL_CANDIDATE_RE =
  /https?:\/\/[^\s\u0000-\u001f\u007f"'<>`，。；：！？（）【】《》“”‘’、]+/gi
const TRAILING_PUNCT_RE = /[.,;:!?~]+$/

function countChar(text: string, ch: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++
  }
  return count
}

function trimTrailingUrlPunctuation(raw: string): string {
  let trimmed = raw
  while (trimmed.length > 0) {
    const withoutPunct = trimmed.replace(TRAILING_PUNCT_RE, '')
    if (withoutPunct !== trimmed) {
      trimmed = withoutPunct
      continue
    }
    const last = trimmed[trimmed.length - 1]
    if (last === ')' && countChar(trimmed, ')') > countChar(trimmed, '(')) {
      trimmed = trimmed.slice(0, -1)
      continue
    }
    if (last === ']' && countChar(trimmed, ']') > countChar(trimmed, '[')) {
      trimmed = trimmed.slice(0, -1)
      continue
    }
    if (last === '}' && countChar(trimmed, '}') > countChar(trimmed, '{')) {
      trimmed = trimmed.slice(0, -1)
      continue
    }
    break
  }
  return trimmed
}

function isValidTerminalHttpUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate)
    const protocol = parsed.protocol.toLowerCase()
    if (protocol !== 'http:' && protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (!host) return false
    return (
      host === 'localhost' ||
      host.includes('.') ||
      (host.startsWith('[') && host.endsWith(']')) ||
      Boolean(parsed.port)
    )
  } catch {
    return false
  }
}

/**
 * Extracts validated `http://` / `https://` URLs from a terminal logical line,
 * stripping trailing sentence punctuation and unbalanced closing brackets.
 */
export function extractTerminalWebLinks(text: string): ExtractedTerminalWebLink[] {
  if (!text || !/https?:\/\//i.test(text)) {
    return []
  }
  const results: ExtractedTerminalWebLink[] = []
  const re = new RegExp(TERMINAL_URL_CANDIDATE_RE.source, 'gi')
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const raw = match[0]
    const cleaned = trimTrailingUrlPunctuation(raw)
    if (!cleaned || !isValidTerminalHttpUrl(cleaned)) continue
    const startIndex = match.index
    const endIndex = startIndex + cleaned.length
    results.push({ url: cleaned, startIndex, endIndex })
  }
  return results
}

interface CellSpan {
  charStart: number
  charEnd: number
  xStart: number
  xEnd: number
  y: number
}

function buildWrappedLogicalLine(
  buffer: Terminal['buffer']['active'],
  bufferLineNumber: number
): { text: string; spans: CellSpan[] } | null {
  const targetIdx = bufferLineNumber - 1
  if (targetIdx < 0 || targetIdx >= buffer.length) return null

  let startIdx = targetIdx
  let stepsUp = 0
  while (startIdx > 0 && stepsUp < MAX_WRAPPED_LINK_LINES) {
    const cur = buffer.getLine(startIdx)
    if (!cur || !cur.isWrapped) break
    startIdx--
    stepsUp++
  }

  let endIdx = targetIdx
  let stepsDown = 0
  while (endIdx + 1 < buffer.length && stepsDown < MAX_WRAPPED_LINK_LINES) {
    const next = buffer.getLine(endIdx + 1)
    if (!next || !next.isWrapped) break
    endIdx++
    stepsDown++
  }

  let text = ''
  const spans: CellSpan[] = []

  for (let rowIdx = startIdx; rowIdx <= endIdx; rowIdx++) {
    const line: IBufferLine | undefined = buffer.getLine(rowIdx)
    if (!line) continue
    const isLastRow = rowIdx === endIdx
    const rawStr = line.translateToString(isLastRow)
    if (!rawStr) continue

    const y = rowIdx + 1
    let col = 0
    let emittedLen = 0
    const targetLen = rawStr.length
    const maxCols = line.length
    let effectiveMaxCol = maxCols
    if (!isLastRow) {
      let lastNonEmpty = -1
      for (let c = maxCols - 1; c >= 0; c--) {
        const cell = line.getCell(c)
        if (!cell) continue
        if (cell.getWidth() > 0 && cell.getChars() !== '') {
          lastNonEmpty = c + Math.max(1, cell.getWidth())
          break
        }
      }
      if (lastNonEmpty >= 0) {
        effectiveMaxCol = Math.min(maxCols, lastNonEmpty)
      }
    }
    while (col < effectiveMaxCol && emittedLen < targetLen) {
      const cell = line.getCell(col)
      if (!cell) {
        col++
        continue
      }
      const width = cell.getWidth()
      if (width === 0) {
        col++
        continue
      }
      const chars = cell.getChars() || ' '
      const charStart = text.length
      text += chars
      const charEnd = text.length
      emittedLen += chars.length
      spans.push({
        charStart,
        charEnd,
        xStart: col + 1,
        xEnd: col + Math.max(1, width),
        y
      })
      col += Math.max(1, width)
    }
  }

  return { text, spans }
}

function mapCharRangeToBufferRange(
  spans: readonly CellSpan[],
  startIndex: number,
  endIndex: number
): { start: IBufferCellPosition; end: IBufferCellPosition } | null {
  if (spans.length === 0 || endIndex <= startIndex) return null
  let startSpan: CellSpan | null = null
  let endSpan: CellSpan | null = null

  for (const span of spans) {
    if (!startSpan && span.charEnd > startIndex) {
      startSpan = span
    }
    if (span.charStart < endIndex) {
      endSpan = span
    } else if (startSpan) {
      break
    }
  }

  if (!startSpan || !endSpan) return null
  return {
    start: { x: startSpan.xStart, y: startSpan.y },
    end: { x: endSpan.xEnd, y: endSpan.y }
  }
}

/**
 * Creates a zero-dependency xterm.js link provider that detects `http://` and `https://`
 * URLs (including wrapped multi-line URLs and wide CJK prefixes) and opens them via the
 * OS default browser callback on Ctrl/Cmd+Click so plain clicks to focus the terminal never
 * trigger accidental external navigation.
 */
export function createTerminalWebLinkProvider(
  term: Terminal,
  onOpenUrl: (url: string) => void
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const logical = buildWrappedLogicalLine(term.buffer.active, bufferLineNumber)
      if (!logical || !logical.text) {
        callback(undefined)
        return
      }
      const matches = extractTerminalWebLinks(logical.text)
      if (matches.length === 0) {
        callback(undefined)
        return
      }
      const links: ILink[] = []
      for (const item of matches) {
        const range = mapCharRangeToBufferRange(logical.spans, item.startIndex, item.endIndex)
        if (!range) continue
        // Only emit links that touch the requested bufferLineNumber so xterm doesn't duplicate
        if (bufferLineNumber < range.start.y || bufferLineNumber > range.end.y) continue
        links.push({
          range,
          text: item.url,
          decorations: {
            pointerCursor: true,
            underline: true
          },
          activate(event: MouseEvent, text: string) {
            if (event.button !== 0) return
            if (!event.ctrlKey && !event.metaKey) return
            event.preventDefault()
            onOpenUrl(text)
          }
        })
      }
      callback(links.length > 0 ? links : undefined)
    }
  }
}
