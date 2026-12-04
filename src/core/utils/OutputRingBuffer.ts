export const DEFAULT_STDIO_MAX_LINES = 100
export const DEFAULT_STDIO_MAX_LINE_CHARS = 2048
export const DEFAULT_STDIO_MAX_BYTES = 64 * 1024
export const TOOL_ARGS_CORE_MAX_CHARS = 2048
export const TOOL_OUTPUT_CORE_MAX_CHARS = 16_384
export const MAX_TURN_WARNINGS = 100

export interface OutputRingBufferOptions {
  maxLines?: number
  maxLineChars?: number
  maxTotalBytes?: number
}

export interface OutputRingBufferStats {
  lineCount: number
  totalBytes: number
  droppedLines: number
  truncatedLines: number
}

function limit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
}

// Own the bounded prefix; a V8 sliced string can otherwise retain the entire source chunk.
function copyPrefix(text: string, length: number): string {
  return Buffer.from(text.slice(0, length), 'utf16le').toString('utf16le')
}

function safePrefixEnd(text: string, length: number): number {
  const last = text.charCodeAt(length - 1)
  return last >= 0xd800 && last <= 0xdbff ? length - 1 : length
}

export function clampBoundedText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${copyPrefix(text, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

// At the IPC/persistence boundary the marker itself must fit within the limit.
export function fitToolPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  // Only recognize the suffix produced by clampBoundedText at this exact boundary.
  const suffix = text.length - maxChars <= 64 ? text.slice(maxChars) : ''
  const priorMarker = /^\n\.\.\. \[truncated (\d+) chars\]$/.exec(suffix)
  const originalLength = priorMarker ? maxChars + Number(priorMarker[1]) : text.length
  const available = maxChars - `\n... [truncated ${originalLength} chars]`.length
  if (available < 0) return copyPrefix(text, safePrefixEnd(text, Math.max(0, maxChars)))
  const prefixLength = safePrefixEnd(text, available)
  return `${copyPrefix(text, prefixLength)}\n... [truncated ${originalLength - prefixLength} chars]`
}

export class OutputRingBuffer {
  private readonly maxLines: number
  private readonly maxLineChars: number
  private readonly maxTotalBytes: number
  private readonly entries: { text: string; bytes: number }[] = []
  private head = 0
  private lineCount = 0
  private totalBytes = 0
  private droppedLines = 0
  private truncatedLines = 0

  constructor(opts: OutputRingBufferOptions = {}) {
    this.maxLines = limit(opts.maxLines, DEFAULT_STDIO_MAX_LINES)
    this.maxLineChars = limit(opts.maxLineChars, DEFAULT_STDIO_MAX_LINE_CHARS)
    this.maxTotalBytes = limit(opts.maxTotalBytes, DEFAULT_STDIO_MAX_BYTES)
  }

  push(line: string): string {
    let text = line
    let truncated = line.length > this.maxLineChars
    if (truncated) {
      const end = safePrefixEnd(line, this.maxLineChars)
      text = `${copyPrefix(line, end)}... [truncated ${line.length - end} chars]`
    }
    let bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.maxTotalBytes) {
      truncated = true
      const prefix = Buffer.allocUnsafe(this.maxTotalBytes)
      bytes = prefix.write(text, 'utf8') // Buffer.write never writes a partial code point.
      text = prefix.toString('utf8', 0, bytes)
    }
    if (truncated) this.truncatedLines++
    if (this.maxLines === 0) {
      this.droppedLines++
      return text
    }
    while (
      this.lineCount > 0 &&
      (this.lineCount >= this.maxLines || this.totalBytes + bytes > this.maxTotalBytes)
    ) {
      this.totalBytes -= this.entries[this.head].bytes
      delete this.entries[this.head]
      this.head = (this.head + 1) % this.maxLines
      this.lineCount--
      this.droppedLines++
    }
    this.entries[(this.head + this.lineCount) % this.maxLines] = { text, bytes }
    this.lineCount++
    this.totalBytes += bytes
    return text
  }

  toArray(): string[] {
    return this.tail(this.lineCount)
  }

  tail(count: number): string[] {
    const size = Math.min(this.lineCount, Math.max(0, Math.floor(count)))
    return Array.from({ length: size }, (_, i) =>
      this.entries[(this.head + this.lineCount - size + i) % this.maxLines].text
    )
  }

  getStats(): OutputRingBufferStats {
    return {
      lineCount: this.lineCount,
      totalBytes: this.totalBytes,
      droppedLines: this.droppedLines,
      truncatedLines: this.truncatedLines
    }
  }

  clear(): void {
    this.entries.length = 0
    this.head = 0
    this.lineCount = 0
    this.totalBytes = 0
    this.droppedLines = 0
    this.truncatedLines = 0
  }
}
