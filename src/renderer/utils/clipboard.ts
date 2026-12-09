interface ClipboardNavigatorLike {
  clipboard?: {
    writeText?: (text: string) => Promise<void>
    write?: (items: unknown[]) => Promise<void>
  }
}

interface FocusableNodeLike {
  focus?: (opts?: { preventScroll?: boolean }) => void
}

interface TextareaLike extends FocusableNodeLike {
  value: string
  style: Record<string, string>
  parentNode: { removeChild: (node: TextareaLike) => void } | null
  setAttribute: (name: string, value: string) => void
  select: () => void
}

interface ClipboardDocumentLike {
  activeElement?: FocusableNodeLike | null
  body?: { appendChild: (node: TextareaLike) => void } | null
  createElement?: (tag: string) => TextareaLike
  execCommand?: (command: string) => boolean
}

/**
 * Async-safe clipboard write helper that verifies actual completion before reporting
 * success, preventing false-positive "Copied" feedback when clipboard access fails.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false

  const nav = (globalThis as { navigator?: ClipboardNavigatorLike }).navigator
  if (nav && typeof nav.clipboard?.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to legacy textarea copy fallback when Clipboard API is unavailable/denied
    }
  }

  const doc = (globalThis as { document?: ClipboardDocumentLike }).document
  if (
    !doc ||
    typeof doc.createElement !== 'function' ||
    typeof doc.execCommand !== 'function' ||
    !doc.body
  ) {
    return false
  }

  const textarea = doc.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.left = '-9999px'
  textarea.style.opacity = '0'

  const previousFocus = doc.activeElement ?? null
  doc.body.appendChild(textarea)
  try {
    textarea.focus?.()
    textarea.select()
    return Boolean(doc.execCommand('copy'))
  } catch {
    return false
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea)
    }
    previousFocus?.focus?.({ preventScroll: true })
  }
}

function dataUrlToBlob(dataUrl: string, fallbackMime = 'image/png'): Blob | null {
  const match = dataUrl.match(/^data:([^;]+);base64,([\s\S]+)$/i)
  if (!match) return null
  const mime = match[1] || fallbackMime
  let binary: string
  try {
    binary = atob(match[2]!)
  } catch {
    return null
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new Blob([bytes], { type: mime })
}

interface ImageElementLike {
  naturalWidth: number
  naturalHeight: number
  width: number
  height: number
  onload: (() => void) | null
  onerror: (() => void) | null
  src: string
}

interface CanvasContextLike {
  drawImage: (img: ImageElementLike, dx: number, dy: number) => void
}

interface CanvasElementLike {
  width: number
  height: number
  getContext: (kind: '2d') => CanvasContextLike | null
  toDataURL: (type?: string) => string
  toBlob?: (cb: (blob: Blob | null) => void, type?: string) => void
}

async function convertDataUrlToPng(
  dataUrl: string
): Promise<{ pngDataUrl: string; pngBlob: Blob | null }> {
  if (/^data:image\/png;base64,/i.test(dataUrl)) {
    return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl, 'image/png') }
  }
  const g = globalThis as {
    Image?: new () => ImageElementLike
    document?: { createElement?: (tag: string) => CanvasElementLike }
  }
  if (typeof g.Image !== 'function' || typeof g.document?.createElement !== 'function') {
    return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
  }
  try {
    const ImageCtor = g.Image
    const img = await new Promise<ImageElementLike>((resolve, reject) => {
      const el = new ImageCtor()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Image decode failed'))
      el.src = dataUrl
    })
    const width = img.naturalWidth || img.width
    const height = img.naturalHeight || img.height
    if (width <= 0 || height <= 0) {
      return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
    }
    const canvas = g.document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
    }
    ctx.drawImage(img, 0, 0)
    const pngDataUrl = canvas.toDataURL('image/png')
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((blob: Blob | null) => resolve(blob), 'image/png')
      } else {
        resolve(dataUrlToBlob(pngDataUrl, 'image/png'))
      }
    })
    return { pngDataUrl, pngBlob: pngBlob ?? dataUrlToBlob(pngDataUrl, 'image/png') }
  } catch {
    return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
  }
}

type NativeImageClipboardCopier = (pngDataUrl: string) => Promise<boolean>

let registeredNativeImageCopier: NativeImageClipboardCopier | null = null

export function registerNativeImageClipboardCopier(
  copier: NativeImageClipboardCopier | null
): void {
  registeredNativeImageCopier = copier
}

/**
 * Copies a raster image data URL to the system clipboard.
 * Uses registered native Electron clipboard bridge when available (works regardless of
 * format or focus), and falls back to the Async Clipboard API (`image/png` via canvas conversion)
 * in Web/PWA contexts.
 */
export async function copyImageToClipboard(
  dataUrl: string,
  hostCopier?: NativeImageClipboardCopier
): Promise<boolean> {
  if (!dataUrl || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) {
    return false
  }

  const { pngDataUrl, pngBlob } = await convertDataUrlToPng(dataUrl)
  if (!pngBlob) {
    return false
  }

  const nativeCopy = hostCopier ?? registeredNativeImageCopier ?? undefined
  if (nativeCopy) {
    try {
      const ok = await nativeCopy(pngDataUrl)
      if (ok) return true
    } catch {
      // Fall through to Web Clipboard API
    }
  }

  const nav = (globalThis as { navigator?: ClipboardNavigatorLike }).navigator
  const ClipboardItemCtor = (
    globalThis as { ClipboardItem?: new (items: Record<string, Blob>) => unknown }
  ).ClipboardItem
  if (pngBlob && nav && typeof nav.clipboard?.write === 'function' && ClipboardItemCtor) {
    try {
      await nav.clipboard.write([new ClipboardItemCtor({ 'image/png': pngBlob })])
      return true
    } catch {
      return false
    }
  }

  return false
}

export interface TableSelectionClipboardPayload {
  rows: string[][]
  hasHeaderRow: boolean
  tsv: string
  markdown: string
  html: string
  /** Preferred plain-text representation: Markdown table when header is included, clean TSV otherwise. */
  plainText: string
}

function escapeTableHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Normalizes a single table cell value for clipboard output:
 * strips zero-width characters, turns non-breaking spaces into normal spaces,
 * collapses internal newlines/tabs into single spaces so TSV/Markdown columns never shatter.
 */
export function normalizeTableCellText(raw: string): string {
  if (!raw) return ''
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\t+/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .trim()
}

function normalizeTableMatrix(rows: readonly (readonly string[])[]): string[][] {
  if (!rows || rows.length === 0) return []
  let maxCols = 0
  const cleanedRows: string[][] = []
  for (const row of rows) {
    if (!row || row.length === 0) continue
    const cleaned = row.map((cell) => normalizeTableCellText(cell))
    if (cleaned.length > maxCols) maxCols = cleaned.length
    cleanedRows.push(cleaned)
  }
  if (cleanedRows.length === 0 || maxCols === 0) return []
  return cleanedRows.map((row) => {
    if (row.length === maxCols) return row
    const padded = [...row]
    while (padded.length < maxCols) padded.push('')
    return padded
  })
}

/**
 * Formats a 2D table matrix as clean tab-separated values (TSV), preserving empty cells
 * and column alignment across every row.
 */
export function formatTableMatrixAsTsv(rows: readonly (readonly string[])[]): string {
  const normalized = normalizeTableMatrix(rows)
  if (normalized.length === 0) return ''
  return normalized.map((row) => row.join('\t')).join('\n')
}

/**
 * Formats a 2D table matrix as a clean GFM Markdown table, escaping literal pipes `|`
 * and preserving empty cells between delimiters.
 */
export function formatTableMatrixAsMarkdown(
  rows: readonly (readonly string[])[],
  hasHeaderRow = true
): string {
  const normalized = normalizeTableMatrix(rows)
  if (normalized.length === 0) return ''
  const colCount = normalized[0]!.length
  const formatRow = (row: readonly string[]): string =>
    `| ${row.map((cell) => cell.replace(/\|/g, '\\|')).join(' | ')} |`

  if (normalized.length === 1) {
    if (!hasHeaderRow) {
      return formatRow(normalized[0]!)
    }
    const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`
    return `${formatRow(normalized[0]!)}\n${sep}`
  }

  const lines: string[] = [formatRow(normalized[0]!)]
  lines.push(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`)
  for (let i = 1; i < normalized.length; i++) {
    lines.push(formatRow(normalized[i]!))
  }
  return lines.join('\n')
}

/**
 * Formats a 2D table matrix into a clean HTML `<table>` snippet for rich paste targets
 * (Excel, Sheets, Word, Feishu, Notion).
 */
export function formatTableMatrixAsHtml(
  rows: readonly (readonly string[])[],
  hasHeaderRow = true
): string {
  const normalized = normalizeTableMatrix(rows)
  if (normalized.length === 0) return ''
  const renderCells = (row: readonly string[], tag: 'th' | 'td') =>
    row.map((cell) => `<${tag}>${escapeTableHtml(cell)}</${tag}>`).join('')

  if (hasHeaderRow && normalized.length >= 1) {
    const thead = `<thead><tr>${renderCells(normalized[0]!, 'th')}</tr></thead>`
    const bodyRows = normalized
      .slice(1)
      .map((row) => `<tr>${renderCells(row, 'td')}</tr>`)
      .join('')
    const tbody = bodyRows ? `<tbody>${bodyRows}</tbody>` : ''
    return `<table>${thead}${tbody}</table>`
  }

  const bodyRows = normalized.map((row) => `<tr>${renderCells(row, 'td')}</tr>`).join('')
  return `<table><tbody>${bodyRows}</tbody></table>`
}

/**
 * Builds the full multi-format clipboard payload for a multi-cell table selection.
 * Returns `null` for empty or single-cell selections so ordinary text copy stays untouched.
 */
export function buildTableClipboardPayload(
  rows: readonly (readonly string[])[],
  hasHeaderRow = true
): TableSelectionClipboardPayload | null {
  const normalized = normalizeTableMatrix(rows)
  if (normalized.length === 0) return null
  const colCount = normalized[0]!.length
  if (normalized.length === 1 && colCount <= 1) {
    return null
  }

  const tsv = formatTableMatrixAsTsv(normalized)
  const markdown = formatTableMatrixAsMarkdown(normalized, hasHeaderRow)
  const html = formatTableMatrixAsHtml(normalized, hasHeaderRow)
  const plainText = hasHeaderRow ? markdown : tsv
  return {
    rows: normalized,
    hasHeaderRow,
    tsv,
    markdown,
    html,
    plainText
  }
}

function decodeSimpleHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
}

/**
 * Extracts a normalized 2D table matrix from an HTML table fragment (pure Node-safe parser).
 * Preserves empty `<td></td>` / `<th></th>` cells and detects whether the first row is a header.
 */
export function extractTableMatrixFromHtmlFragment(
  html: string
): { rows: string[][]; hasHeaderRow: boolean } | null {
  if (!html || !/<tr\b/i.test(html)) return null
  const rows: string[][] = []
  let hasHeaderRow = false
  const trMatches = html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)
  let rowIdx = 0
  for (const trMatch of trMatches) {
    const trInner = trMatch[1] ?? ''
    const cells: string[] = []
    let rowHasTh = false
    const cellMatches = trInner.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)
    for (const cellMatch of cellMatches) {
      const tag = (cellMatch[1] ?? '').toLowerCase()
      if (tag === 'th') rowHasTh = true
      const rawInner = (cellMatch[2] ?? '')
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<[^>]+>/g, '')
      cells.push(normalizeTableCellText(decodeSimpleHtmlEntities(rawInner)))
    }
    if (cells.length > 0) {
      if (rowIdx === 0 && rowHasTh) hasHeaderRow = true
      rows.push(cells)
      rowIdx += 1
    }
  }
  if (rows.length === 0) return null
  return { rows, hasHeaderRow }
}

export interface DomNodeLike {
  readonly nodeType: number
  readonly parentElement?: DomElementLike | null
  readonly textContent?: string | null
  contains?(other: DomNodeLike | null): boolean
}

export interface DomElementLike extends DomNodeLike {
  readonly tagName: string
  readonly children: ArrayLike<DomElementLike>
  readonly ownerDocument?: {
    createRange?: () => DomRangeLike
  } | null
  closest?(selector: string): DomElementLike | null
  querySelectorAll?(selector: string): ArrayLike<DomElementLike>
}

export interface DomRangeLike {
  readonly startContainer: DomNodeLike
  readonly startOffset: number
  readonly endContainer: DomNodeLike
  readonly endOffset: number
  intersectsNode(node: DomNodeLike): boolean
  selectNodeContents(node: DomNodeLike): void
  setStart(node: DomNodeLike, offset: number): void
  setEnd(node: DomNodeLike, offset: number): void
  toString(): string
}

export interface DomSelectionLike {
  readonly isCollapsed: boolean
  readonly rangeCount: number
  getRangeAt(index: number): DomRangeLike
}

/**
 * Inspects a live DOM Selection inside a rendered Markdown container (`.md-body` / `.chat-scroll`).
 * When the selection spans multiple cells (across rows and/or columns) of a Markdown `<table>`,
 * returns a clean multi-format clipboard payload (`plainText`, `tsv`, `markdown`, `html`) without
 * dropping empty cells or mangling cell boundaries.
 * Returns `null` for non-table or single-cell selections so native text copy behaves normally.
 */
export function extractTableClipboardFromDomSelection(
  selection: DomSelectionLike | null | undefined,
  rootContainer?: DomNodeLike | null
): TableSelectionClipboardPayload | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null
  }
  const range = selection.getRangeAt(0)
  if (
    rootContainer &&
    typeof rootContainer.contains === 'function' &&
    (!rootContainer.contains(range.startContainer) || !rootContainer.contains(range.endContainer))
  ) {
    return null
  }

  const toElement = (node: DomNodeLike): DomElementLike | null =>
    node.nodeType === 1 ? (node as DomElementLike) : (node.parentElement ?? null)

  const startEl = toElement(range.startContainer)
  const endEl = toElement(range.endContainer)
  const startTable = startEl?.closest?.('table') ?? null
  const endTable = endEl?.closest?.('table') ?? null
  if (!startTable || !endTable || startTable !== endTable) {
    return null
  }
  if (!startTable.closest?.('.md-body')) {
    return null
  }

  const tableRows = Array.from(startTable.querySelectorAll?.('tr') ?? [])
  if (tableRows.length === 0) return null

  const ownerDoc = startTable.ownerDocument
  const extractedRows: string[][] = []
  let hasHeaderRow = false

  for (const tr of tableRows) {
    const cells = Array.from(tr.children).filter(
      (el) => el.tagName === 'TH' || el.tagName === 'TD'
    )
    if (cells.length === 0) continue

    const selectedRowCells: string[] = []
    let rowContainsHeader = false
    for (const cell of cells) {
      let intersects = false
      try {
        intersects = range.intersectsNode(cell)
      } catch {
        intersects = false
      }
      if (!intersects) continue

      const startsInCell = Boolean(cell.contains?.(range.startContainer))
      const endsInCell = Boolean(cell.contains?.(range.endContainer))
      let cellText: string
      if ((startsInCell || endsInCell) && ownerDoc && typeof ownerDoc.createRange === 'function') {
        try {
          const cellRange = ownerDoc.createRange()
          cellRange.selectNodeContents(cell)
          if (startsInCell) {
            cellRange.setStart(range.startContainer, range.startOffset)
          }
          if (endsInCell) {
            cellRange.setEnd(range.endContainer, range.endOffset)
          }
          cellText = cellRange.toString()
        } catch {
          cellText = cell.textContent ?? ''
        }
      } else {
        cellText = cell.textContent ?? ''
      }

      if (cell.tagName === 'TH') {
        rowContainsHeader = true
      }
      selectedRowCells.push(normalizeTableCellText(cellText))
    }

    if (selectedRowCells.length > 0) {
      if (extractedRows.length === 0 && rowContainsHeader) {
        hasHeaderRow = true
      }
      extractedRows.push(selectedRowCells)
    }
  }

  return buildTableClipboardPayload(extractedRows, hasHeaderRow)
}
