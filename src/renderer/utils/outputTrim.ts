export const TOOL_ARGS_COLLAPSE_CHARS = 180
export const TOOL_ARGS_COLLAPSE_LINES = 3
export const TOOL_OUTPUT_COLLAPSE_CHARS = 480
export const TOOL_OUTPUT_COLLAPSE_LINES = 8
export const TOOL_OUTPUT_HARD_CAP_CHARS = 32_768

export const TERMINAL_SCROLLBACK_LIMIT = 1500
export const TERMINAL_BUFFER_MAX_BYTES = 96 * 1024
export const TERMINAL_MAX_EXITED_BUFFERS = 4

export interface CollapsibleTextView {
  preview: string
  fullText: string
  isTruncated: boolean
  originalChars: number
  originalLines: number
  omittedChars: number
  omittedLines: number
}

/**
 * Formats potentially huge tool arguments or outputs into a safe default-collapsed preview
 * while preserving the full bounded text for on-demand expansion.
 */
export function formatCollapsibleOutput(
  raw: string,
  opts?: { maxChars?: number; maxLines?: number; hardCapChars?: number }
): CollapsibleTextView {
  const maxChars = Math.max(32, Math.floor(opts?.maxChars ?? TOOL_OUTPUT_COLLAPSE_CHARS))
  const maxLines = Math.max(1, Math.floor(opts?.maxLines ?? TOOL_OUTPUT_COLLAPSE_LINES))
  const hardCapChars = Math.max(maxChars, Math.floor(opts?.hardCapChars ?? TOOL_OUTPUT_HARD_CAP_CHARS))

  const fullText =
    raw.length > hardCapChars
      ? `${raw.slice(0, hardCapChars)}\n... [已超出单条上限，额外截断 ${raw.length - hardCapChars} 字符]`
      : raw

  const originalChars = raw.length
  const lines = fullText.split(/\r\n|\n/)
  const originalLines = raw.split(/\r\n|\n/).length

  if (fullText.length <= maxChars && lines.length <= maxLines && raw.length <= hardCapChars) {
    return {
      preview: fullText,
      fullText,
      isTruncated: false,
      originalChars,
      originalLines,
      omittedChars: 0,
      omittedLines: 0
    }
  }

  let preview = lines.slice(0, maxLines).join('\n')
  if (preview.length > maxChars) {
    preview = preview.slice(0, maxChars)
  }
  const shownLines = preview.split(/\r\n|\n/).length

  return {
    preview,
    fullText,
    isTruncated: true,
    originalChars,
    originalLines,
    omittedChars: Math.max(0, originalChars - preview.length),
    omittedLines: Math.max(0, originalLines - shownLines)
  }
}

/**
 * Caps streaming or persisted tool output text to avoid unbounded renderer heap growth.
 */
export function clampRendererToolText(
  raw: string | undefined,
  maxChars = TOOL_OUTPUT_HARD_CAP_CHARS
): string | undefined {
  if (raw === undefined) return undefined
  if (raw.length <= maxChars) return raw
  const omitted = raw.length - maxChars
  return `${raw.slice(0, maxChars)}\n... [已裁剪 ${omitted} 字符]`
}

/**
 * Computes UTF-8 byte length for a JS string without allocating Buffer/Uint8Array per character.
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Trims a string from the head so the retained tail fits within `maxBytes` UTF-8 bytes
 * without splitting surrogate pairs.
 */
export function trimTailByUtf8Bytes(text: string, maxBytes: number): string {
  const safeMax = Math.max(16, Math.floor(maxBytes))
  if (utf8ByteLength(text) <= safeMax) return text

  let bytes = 0
  let start = text.length
  for (let i = text.length - 1; i >= 0; i--) {
    const code = text.charCodeAt(i)
    let charBytes = 1
    let step = 1
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prev = text.charCodeAt(i - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charBytes = 4
        step = 2
      } else {
        charBytes = 3
      }
    } else if (code <= 0x7f) {
      charBytes = 1
    } else if (code <= 0x7ff) {
      charBytes = 2
    } else {
      charBytes = 3
    }

    if (bytes + charBytes > safeMax) {
      break
    }
    bytes += charBytes
    start = i - (step - 1)
    if (step === 2) {
      i--
    }
  }

  return text.slice(start)
}

const LEADING_CSI_FRAGMENT_RE =
  /^(?:\[[0-9;:?]+[\x20-\x2f]*[A-Za-z@~]|\?[0-9;]+[hl]|;[0-9;:]*[\x20-\x2f]*[A-Za-z@~]|[0-9]+(?:;[0-9]+)+[\x20-\x2f]*[A-Za-z@~]|[0-9]{1,3}m)/

/**
 * Strips broken leading ANSI CSI/OSC/ST escape fragments that can appear at the head
 * of a byte-trimmed terminal replay buffer, while preserving complete ESC sequences
 * and ordinary plain text.
 */
export function stripLeadingIncompleteAnsi(text: string): string {
  if (!text) return text

  // Preserve complete ESC sequences at the start of the buffer (drop only a lone trailing ESC)
  if (text.charCodeAt(0) === 0x1b) {
    return text.length === 1 ? '' : text
  }

  let current = text

  // 1. Strip orphan OSC / DCS / APC payload terminated by BEL (\x07) or ST (\x1b\\)
  //    when no ESC introducer or line break precedes it.
  const scanLimit = Math.min(current.length, 256)
  for (let i = 0; i < scanLimit; i++) {
    const ch = current.charCodeAt(i)
    if (ch === 0x0a || ch === 0x0d) break
    if (ch === 0x07) {
      current = current.slice(i + 1)
      break
    }
    if (ch === 0x1b) {
      if (i + 1 < current.length && current.charCodeAt(i + 1) === 0x5c) {
        current = current.slice(i + 2)
      }
      break
    }
  }

  if (!current || current.charCodeAt(0) === 0x1b) {
    return current === '\x1b' ? '' : current
  }

  // 2. Strip severed CSI introducer / parameter tails (e.g. `[38;5;196m`, `38;5;196m`, `;5;196m`, `?25h`, `0m`)
  const csiMatch = LEADING_CSI_FRAGMENT_RE.exec(current)
  if (csiMatch) {
    current = current.slice(csiMatch[0].length)
  }

  return current
}

export interface TerminalBufferRegistryOptions {
  maxBytesPerTerminal?: number
  maxExitedTerminals?: number
}

/**
 * Bounded offscreen terminal output buffer registry.
 * - Caps every terminal's offscreen buffer to `maxBytesPerTerminal` UTF-8 bytes.
 * - Automatically evicts oldest exited terminal buffers when exceeding `maxExitedTerminals`.
 * - Supports orphan pruning when terminals are closed or naturally exit.
 */
export class TerminalBufferRegistry {
  private readonly maxBytesPerTerminal: number
  private readonly maxExitedTerminals: number
  private readonly buffers = new Map<string, string>()
  private readonly exitedOrder: string[] = []
  private readonly exitedSet = new Set<string>()
  private readonly truncatedSet = new Set<string>()

  constructor(opts?: TerminalBufferRegistryOptions) {
    this.maxBytesPerTerminal = Math.max(256, Math.floor(opts?.maxBytesPerTerminal ?? TERMINAL_BUFFER_MAX_BYTES))
    this.maxExitedTerminals = Math.max(0, Math.floor(opts?.maxExitedTerminals ?? TERMINAL_MAX_EXITED_BUFFERS))
  }

  append(terminalId: string, chunk: string): string {
    if (!chunk) return this.buffers.get(terminalId) ?? ''
    const prev = this.buffers.get(terminalId) ?? ''
    const combined = prev + chunk
    const next = trimTailByUtf8Bytes(combined, this.maxBytesPerTerminal)
    if (next.length < combined.length) {
      this.truncatedSet.add(terminalId)
    }
    this.buffers.set(terminalId, next)
    return next
  }

  markExited(terminalId: string, exitCode?: number | null): string {
    const notice = `\r\n[终端已退出, code=${exitCode ?? 0}]\r\n`
    const next = this.append(terminalId, notice)
    if (!this.exitedSet.has(terminalId)) {
      this.exitedSet.add(terminalId)
      this.exitedOrder.push(terminalId)
    }
    this.evictExcessExited()
    return next
  }

  get(terminalId: string): string {
    return this.buffers.get(terminalId) ?? ''
  }

  getReplay(terminalId: string): string {
    const raw = this.buffers.get(terminalId) ?? ''
    if (!raw) return ''
    return this.truncatedSet.has(terminalId) ? stripLeadingIncompleteAnsi(raw) : raw
  }

  wasTruncated(terminalId: string): boolean {
    return this.truncatedSet.has(terminalId)
  }

  getByteSize(terminalId: string): number {
    const val = this.buffers.get(terminalId)
    return val ? utf8ByteLength(val) : 0
  }

  has(terminalId: string): boolean {
    return this.buffers.has(terminalId)
  }

  /**
   * Clears captured replay content for a terminal (e.g. user clicked Clear Screen)
   * without deleting exited lifecycle tracking so replay will not resurrect old lines.
   */
  clearContent(terminalId: string): void {
    this.buffers.delete(terminalId)
    this.truncatedSet.delete(terminalId)
  }

  delete(terminalId: string): void {
    this.buffers.delete(terminalId)
    this.truncatedSet.delete(terminalId)
    if (this.exitedSet.delete(terminalId)) {
      const idx = this.exitedOrder.indexOf(terminalId)
      if (idx >= 0) this.exitedOrder.splice(idx, 1)
    }
  }

  /**
   * Removes exited terminal buffers that are no longer tracked in `knownTerminalIds`.
   */
  pruneExitedNotIn(knownTerminalIds: ReadonlySet<string>): string[] {
    const removed: string[] = []
    for (const id of [...this.exitedOrder]) {
      if (!knownTerminalIds.has(id)) {
        this.delete(id)
        removed.push(id)
      }
    }
    return removed
  }

  size(): number {
    return this.buffers.size
  }

  clear(): void {
    this.buffers.clear()
    this.truncatedSet.clear()
    this.exitedOrder.length = 0
    this.exitedSet.clear()
  }

  private evictExcessExited(): void {
    while (this.exitedOrder.length > this.maxExitedTerminals) {
      const oldest = this.exitedOrder.shift()
      if (!oldest) break
      this.exitedSet.delete(oldest)
      this.truncatedSet.delete(oldest)
      this.buffers.delete(oldest)
    }
  }
}
