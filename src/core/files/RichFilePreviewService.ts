import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import type {
  ArchivePreviewEntry,
  FileRichPreview,
  HexDumpLine,
  OfficeSheetPreview,
  OfficeSlidePreview
} from '@shared/types'

/** Max inline Base64 payload size for PDF / audio / video (8 MiB -> ~10.7 MiB base64, well below 16 MiB WS cap). */
export const MAX_INLINE_MEDIA_PREVIEW_BYTES = 8 * 1024 * 1024 // 8 MiB
/** Max bytes inspected for unknown binary Hex + ASCII preview. */
export const MAX_HEX_PREVIEW_BYTES = 4096
/** Max ZIP file size eligible for OOXML parsing (32 MiB). Central directory listing works on larger ZIPs too. */
export const MAX_OOXML_ARCHIVE_BYTES = 32 * 1024 * 1024
/** Zip-bomb guard: max decompressed bytes for a single XML entry (4 MiB). */
export const MAX_SINGLE_XML_DECOMPRESS_BYTES = 4 * 1024 * 1024
/** Zip-bomb guard: max cumulative decompressed bytes per OOXML preview (12 MiB). */
export const MAX_TOTAL_OOXML_DECOMPRESS_BYTES = 12 * 1024 * 1024
/** Zip-bomb guard: max compression ratio permitted per entry. */
export const MAX_ZIP_COMPRESSION_RATIO = 120
/** Max entries returned in ZIP central directory preview. */
export const MAX_ARCHIVE_PREVIEW_ENTRIES = 300
/** Max paragraphs extracted for DOCX preview. */
const MAX_DOCX_PARAGRAPHS = 500
/** Max sheets / rows / cols extracted for XLSX preview. */
const MAX_XLSX_SHEETS = 12
const MAX_XLSX_ROWS_PER_SHEET = 200
const MAX_XLSX_COLS_PER_ROW = 40
/** Max slides extracted for PPTX preview. */
const MAX_PPTX_SLIDES = 80

const END_OF_CENTRAL_DIRECTORY_SIG = 0x06054b50
const CENTRAL_DIRECTORY_HEADER_SIG = 0x02014b50
const LOCAL_FILE_HEADER_SIG = 0x04034b50
const ZIP_METHOD_STORE = 0
const ZIP_METHOD_DEFLATE = 8

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.weba': 'audio/webm'
}

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg'
}

const STREAMABLE_SAFE_MIMES = new Set<string>([
  'application/pdf',
  ...Object.values(AUDIO_MIME_BY_EXT),
  ...Object.values(VIDEO_MIME_BY_EXT),
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/x-icon',
  'image/avif'
])

export function isSafeInlineStreamMimeType(mimeType: string): boolean {
  return STREAMABLE_SAFE_MIMES.has(mimeType.trim().toLowerCase())
}

export function guessSafePreviewMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.pdf') return 'application/pdf'
  if (AUDIO_MIME_BY_EXT[ext]) return AUDIO_MIME_BY_EXT[ext]!
  if (VIDEO_MIME_BY_EXT[ext]) return VIDEO_MIME_BY_EXT[ext]!
  if (ext === '.zip') return 'application/zip'
  if (ext === '.docx')
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (ext === '.xlsx')
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (ext === '.pptx')
    return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.bmp') return 'image/bmp'
  if (ext === '.ico') return 'image/x-icon'
  if (ext === '.avif') return 'image/avif'
  return 'application/octet-stream'
}

export function getRichPreviewCategory(
  filePath: string
):
  | { kind: 'pdf'; mimeType: 'application/pdf' }
  | { kind: 'audio'; mimeType: string }
  | { kind: 'video'; mimeType: string }
  | { kind: 'archive'; format: 'zip' }
  | { kind: 'office'; format: 'docx' | 'xlsx' | 'pptx' }
  | null {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.pdf') return { kind: 'pdf', mimeType: 'application/pdf' }
  if (AUDIO_MIME_BY_EXT[ext]) return { kind: 'audio', mimeType: AUDIO_MIME_BY_EXT[ext]! }
  if (VIDEO_MIME_BY_EXT[ext]) return { kind: 'video', mimeType: VIDEO_MIME_BY_EXT[ext]! }
  if (ext === '.zip') return { kind: 'archive', format: 'zip' }
  if (ext === '.docx') return { kind: 'office', format: 'docx' }
  if (ext === '.xlsx') return { kind: 'office', format: 'xlsx' }
  if (ext === '.pptx') return { kind: 'office', format: 'pptx' }
  return null
}

/**
 * Decodes UTF-16 LE/BE text buffers strictly when an explicit UTF-16 BOM is present.
 * Kept separate from `decodeTextBuffer` so Diff / VCS / Quick Edit semantics remain unchanged.
 */
export function tryDecodeUtf16BomText(
  buf: Buffer,
  truncated = false
): { encoding: 'utf-16le' | 'utf-16be'; content: string } | null {
  if (buf.length < 2) return null
  let encoding: 'utf-16le' | 'utf-16be' | null = null
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    // Exclude UTF-32 LE BOM (FF FE 00 00)
    if (buf.length >= 4 && buf[2] === 0x00 && buf[3] === 0x00) return null
    encoding = 'utf-16le'
  } else if (buf[0] === 0xfe && buf[1] === 0xff) {
    encoding = 'utf-16be'
  }
  if (!encoding) return null

  const payload = buf.subarray(2)
  const evenLen = payload.length - (payload.length % 2)
  const aligned = payload.subarray(0, evenLen)
  try {
    const content = new TextDecoder(encoding, { fatal: false, ignoreBOM: true }).decode(aligned, {
      stream: truncated
    })
    // Guard against misclassified binary files that happen to start with FF FE / FE FF
    if (content.includes('\u0000')) return null
    return { encoding, content }
  } catch {
    return null
  }
}

export function buildHexDumpLines(buf: Buffer, maxBytes = MAX_HEX_PREVIEW_BYTES): HexDumpLine[] {
  const limit = Math.min(buf.length, maxBytes)
  const lines: HexDumpLine[] = []
  for (let offset = 0; offset < limit; offset += 16) {
    const slice = buf.subarray(offset, Math.min(offset + 16, limit))
    const hexParts: string[] = []
    let ascii = ''
    for (let i = 0; i < 16; i++) {
      if (i < slice.length) {
        const b = slice[i]!
        hexParts.push(b.toString(16).padStart(2, '0'))
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.'
      } else {
        hexParts.push('  ')
        ascii += ' '
      }
      if (i === 7) hexParts.push('')
    }
    lines.push({
      offset: offset.toString(16).padStart(8, '0'),
      hex: hexParts.join(' '),
      ascii
    })
  }
  return lines
}

export async function buildBinaryHexPreviewAsync(
  absPath: string,
  fileSize: number,
  initialBuf?: Buffer
): Promise<FileRichPreview> {
  let sample = initialBuf
  if (!sample) {
    const fh = await fs.promises.open(absPath, 'r')
    try {
      const readLen = Math.min(Math.max(0, fileSize), MAX_HEX_PREVIEW_BYTES)
      if (readLen === 0) {
        sample = Buffer.alloc(0)
      } else {
        const buf = Buffer.allocUnsafe(readLen)
        const { bytesRead } = await fh.read(buf, 0, readLen, 0)
        sample = buf.subarray(0, bytesRead)
      }
    } finally {
      await fh.close()
    }
  }
  const inspected = Math.min(sample.length, MAX_HEX_PREVIEW_BYTES)
  return {
    kind: 'binary-hex',
    mimeType: guessSafePreviewMimeType(absPath),
    bytes: fileSize,
    inspectedBytes: inspected,
    hexLines: buildHexDumpLines(sample, MAX_HEX_PREVIEW_BYTES)
  }
}

async function readBoundedFileBytesAsync(
  absPath: string,
  maxBytes: number
): Promise<{ buf: Buffer; actualBytes: number; tooLarge: boolean }> {
  const fh = await fs.promises.open(absPath, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    const chunkSize = 128 * 1024
    while (total <= maxBytes) {
      const remaining = maxBytes + 1 - total
      const allocLen = Math.min(chunkSize, remaining)
      const chunk = Buffer.allocUnsafe(allocLen)
      const { bytesRead } = await fh.read(chunk, 0, allocLen, total)
      if (bytesRead <= 0) break
      total += bytesRead
      if (total > maxBytes) {
        return { buf: Buffer.alloc(0), actualBytes: total, tooLarge: true }
      }
      chunks.push(bytesRead === allocLen ? chunk : chunk.subarray(0, bytesRead))
    }
    return {
      buf: chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total),
      actualBytes: total,
      tooLarge: false
    }
  } finally {
    await fh.close()
  }
}

interface CentralDirEntryMeta {
  name: string
  isDirectory: boolean
  flags: number
  methodCode: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

interface ParsedCentralDirectory {
  totalEntries: number
  entries: CentralDirEntryMeta[]
  truncated: boolean
  cdOffset: number
}

/**
 * Reads only the ZIP tail (EOCD) and Central Directory from disk without loading full archives into memory.
 */
async function readZipCentralDirectoryBoundedAsync(
  fh: fs.promises.FileHandle,
  fileSize: number,
  maxEntries: number
): Promise<ParsedCentralDirectory> {
  if (fileSize < 22) {
    throw new Error('文件过小，不是有效的 ZIP 归档')
  }
  const tailLen = Math.min(fileSize, 22 + 0xffff)
  const tailOffset = fileSize - tailLen
  const tailBuf = Buffer.allocUnsafe(tailLen)
  const { bytesRead: tailRead } = await fh.read(tailBuf, 0, tailLen, tailOffset)
  const tail = tailBuf.subarray(0, tailRead)

  let eocdPos = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === END_OF_CENTRAL_DIRECTORY_SIG) {
      const commentLen = tail.readUInt16LE(i + 20)
      if (i + 22 + commentLen === tail.length) {
        eocdPos = i
        break
      }
    }
  }
  if (eocdPos < 0) {
    throw new Error('未找到有效的 ZIP 中央目录结束标记（可能已损坏或为 ZIP64/非标准格式）')
  }

  const totalEntries = tail.readUInt16LE(eocdPos + 10)
  const cdSize = tail.readUInt32LE(eocdPos + 12)
  const cdOffset = tail.readUInt32LE(eocdPos + 16)
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 超大归档内置解析，请下载后查看')
  }
  const maxCdReadBytes = 8 * 1024 * 1024
  if (cdSize > maxCdReadBytes) {
    throw new Error('归档目录体积超出安全预览上限，请下载后查看')
  }
  if (cdOffset + cdSize > tailOffset + eocdPos) {
    throw new Error('ZIP 中央目录偏移越界')
  }

  const cdBuf = Buffer.allocUnsafe(cdSize)
  const { bytesRead: cdRead } = await fh.read(cdBuf, 0, cdSize, cdOffset)
  const cd = cdBuf.subarray(0, cdRead)

  const entries: CentralDirEntryMeta[] = []
  let cursor = 0
  let truncated = false
  for (let i = 0; i < totalEntries; i++) {
    if (entries.length >= maxEntries) {
      truncated = true
      break
    }
    if (cursor + 46 > cd.length) break
    if (cd.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_HEADER_SIG) {
      throw new Error('ZIP 中央目录条目签名无效')
    }
    const flags = cd.readUInt16LE(cursor + 8)
    const methodCode = cd.readUInt16LE(cursor + 10)
    const compressedSize = cd.readUInt32LE(cursor + 20)
    const uncompressedSize = cd.readUInt32LE(cursor + 24)
    const nameLen = cd.readUInt16LE(cursor + 28)
    const extraLen = cd.readUInt16LE(cursor + 30)
    const commentLen = cd.readUInt16LE(cursor + 32)
    const localHeaderOffset = cd.readUInt32LE(cursor + 42)
    if (cursor + 46 + nameLen > cd.length) break
    const rawName = cd.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen
    const normalizedName = rawName.replace(/\\/g, '/')
    entries.push({
      name: normalizedName,
      isDirectory: normalizedName.endsWith('/'),
      flags,
      methodCode,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    })
  }
  return { totalEntries, entries, truncated, cdOffset }
}

async function readZipEntryTextBoundedAsync(
  fh: fs.promises.FileHandle,
  entry: CentralDirEntryMeta,
  cdOffset: number,
  budget: { remainingBytes: number }
): Promise<string> {
  if ((entry.flags & 0x01) !== 0) {
    throw new Error('文档已加密，暂不支持内置预览')
  }
  const maxEntryOut = Math.min(MAX_SINGLE_XML_DECOMPRESS_BYTES, budget.remainingBytes)
  if (maxEntryOut <= 0) {
    throw new Error('文档解压体积超出安全预算上限')
  }
  if (entry.uncompressedSize > maxEntryOut) {
    throw new Error('文档内部 XML 条目体积超出安全预览上限')
  }
  if (
    entry.compressedSize > 0 &&
    entry.uncompressedSize / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
  ) {
    throw new Error('检测到异常压缩比，已中止内置解压以防护 Zip Bomb')
  }
  if (entry.localHeaderOffset + 30 > cdOffset) {
    throw new Error('ZIP 本地文件头越界')
  }

  const lfh = Buffer.allocUnsafe(30)
  const { bytesRead: lfhRead } = await fh.read(lfh, 0, 30, entry.localHeaderOffset)
  if (lfhRead < 30 || lfh.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIG) {
    throw new Error('ZIP 本地文件头签名无效')
  }
  const localNameLen = lfh.readUInt16LE(26)
  const localExtraLen = lfh.readUInt16LE(28)
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > cdOffset || entry.compressedSize > MAX_SINGLE_XML_DECOMPRESS_BYTES) {
    throw new Error('ZIP 压缩数据边界无效')
  }

  const compBuf = Buffer.allocUnsafe(entry.compressedSize)
  let compReadTotal = 0
  while (compReadTotal < entry.compressedSize) {
    const { bytesRead } = await fh.read(
      compBuf,
      compReadTotal,
      entry.compressedSize - compReadTotal,
      dataStart + compReadTotal
    )
    if (bytesRead <= 0) break
    compReadTotal += bytesRead
  }
  const compressed = compBuf.subarray(0, compReadTotal)

  let rawOut: Buffer
  if (entry.methodCode === ZIP_METHOD_STORE) {
    if (compressed.length > maxEntryOut) {
      throw new Error('文档条目超出安全解压预算')
    }
    rawOut = compressed
  } else if (entry.methodCode === ZIP_METHOD_DEFLATE) {
    rawOut = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryOut })
  } else {
    throw new Error(`不支持的 ZIP 压缩算法 (${entry.methodCode})`)
  }

  if (
    compressed.length > 0 &&
    rawOut.length / compressed.length > MAX_ZIP_COMPRESSION_RATIO
  ) {
    throw new Error('检测到实际解压压缩比异常，已中止预览')
  }
  budget.remainingBytes -= rawOut.length
  const text = rawOut.toString('utf8')
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(text.slice(0, 4096))) {
    throw new Error('文档包含 XML DTD/实体声明，已按安全策略拒绝解析')
  }
  return text
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&amp;/g, '&')
}

/**
 * Linear (non-backtracking) XML tag text extractor for OOXML paragraphs/runs/slides.
 * Avoids catastrophic regex backtracking on untrusted XML.
 */
function extractTagTextRuns(xml: string, targetTag: string): string[] {
  const results: string[] = []
  const openPrefix = `<${targetTag}`
  const closeTag = `</${targetTag}>`
  let pos = 0
  while (pos < xml.length) {
    const start = xml.indexOf(openPrefix, pos)
    if (start < 0) break
    const afterName = xml[start + openPrefix.length]
    if (afterName !== '>' && afterName !== ' ' && afterName !== '\t' && afterName !== '\r' && afterName !== '\n' && afterName !== '/') {
      pos = start + openPrefix.length
      continue
    }
    const openEnd = xml.indexOf('>', start + openPrefix.length)
    if (openEnd < 0) break
    if (xml[openEnd - 1] === '/') {
      pos = openEnd + 1
      continue
    }
    const closeStart = xml.indexOf(closeTag, openEnd + 1)
    if (closeStart < 0) break
    const inner = xml.slice(openEnd + 1, closeStart)
    results.push(decodeXmlEntities(inner))
    pos = closeStart + closeTag.length
  }
  return results
}

function parseDocxParagraphs(documentXml: string): { paragraphs: string[]; truncated: boolean } {
  const paragraphs: string[] = []
  let truncated = false
  let pos = 0
  while (pos < documentXml.length) {
    const pStart = documentXml.indexOf('<w:p', pos)
    if (pStart < 0) break
    const ch = documentXml[pStart + 4]
    if (ch !== '>' && ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n' && ch !== '/') {
      pos = pStart + 4
      continue
    }
    const pOpenEnd = documentXml.indexOf('>', pStart + 4)
    if (pOpenEnd < 0) break
    if (documentXml[pOpenEnd - 1] === '/') {
      pos = pOpenEnd + 1
      continue
    }
    const pClose = documentXml.indexOf('</w:p>', pOpenEnd + 1)
    if (pClose < 0) break
    const pInner = documentXml.slice(pOpenEnd + 1, pClose)
    const runs = extractTagTextRuns(pInner, 'w:t')
    const line = runs.join('').trim()
    if (line) {
      if (paragraphs.length >= MAX_DOCX_PARAGRAPHS) {
        truncated = true
        break
      }
      paragraphs.push(line)
    }
    pos = pClose + 6
  }
  return { paragraphs, truncated }
}

function parseXmlAttr(tagSlice: string, attrName: string): string | null {
  const needle = `${attrName}="`
  const idx = tagSlice.indexOf(needle)
  if (idx < 0) return null
  const valStart = idx + needle.length
  const valEnd = tagSlice.indexOf('"', valStart)
  if (valEnd < 0) return null
  return decodeXmlEntities(tagSlice.slice(valStart, valEnd))
}

function colRefToIndex(cellRef: string): number {
  let idx = 0
  for (let i = 0; i < cellRef.length; i++) {
    const code = cellRef.charCodeAt(i)
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64)
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96)
    } else {
      break
    }
  }
  return Math.max(0, idx - 1)
}

function parseXlsxSharedStrings(xml: string): string[] {
  const out: string[] = []
  let pos = 0
  while (pos < xml.length && out.length < 50_000) {
    const start = xml.indexOf('<si', pos)
    if (start < 0) break
    const openEnd = xml.indexOf('>', start + 3)
    if (openEnd < 0) break
    const close = xml.indexOf('</si>', openEnd + 1)
    if (close < 0) break
    const inner = xml.slice(openEnd + 1, close)
    out.push(extractTagTextRuns(inner, 't').join(''))
    pos = close + 5
  }
  return out
}

function parseXlsxSheetRows(
  sheetXml: string,
  sharedStrings: readonly string[]
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = []
  let truncated = false
  let pos = 0
  while (pos < sheetXml.length) {
    const rStart = sheetXml.indexOf('<row', pos)
    if (rStart < 0) break
    const ch = sheetXml[rStart + 4]
    if (ch !== '>' && ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      pos = rStart + 4
      continue
    }
    const rOpenEnd = sheetXml.indexOf('>', rStart + 4)
    if (rOpenEnd < 0) break
    if (sheetXml[rOpenEnd - 1] === '/') {
      pos = rOpenEnd + 1
      continue
    }
    const rClose = sheetXml.indexOf('</row>', rOpenEnd + 1)
    if (rClose < 0) break
    if (rows.length >= MAX_XLSX_ROWS_PER_SHEET) {
      truncated = true
      break
    }
    const rowXml = sheetXml.slice(rOpenEnd + 1, rClose)
    const cells: string[] = []
    let cPos = 0
    while (cPos < rowXml.length) {
      const cStart = rowXml.indexOf('<c', cPos)
      if (cStart < 0) break
      const cCh = rowXml[cStart + 2]
      if (cCh !== '>' && cCh !== ' ' && cCh !== '\t' && cCh !== '/') {
        cPos = cStart + 2
        continue
      }
      const cOpenEnd = rowXml.indexOf('>', cStart + 2)
      if (cOpenEnd < 0) break
      const cTag = rowXml.slice(cStart, cOpenEnd + 1)
      if (rowXml[cOpenEnd - 1] === '/') {
        cPos = cOpenEnd + 1
        continue
      }
      const cClose = rowXml.indexOf('</c>', cOpenEnd + 1)
      if (cClose < 0) break
      const cInner = rowXml.slice(cOpenEnd + 1, cClose)
      const ref = parseXmlAttr(cTag, 'r')
      const cellType = parseXmlAttr(cTag, 't')
      const colIdx = ref ? colRefToIndex(ref) : cells.length
      if (colIdx < MAX_XLSX_COLS_PER_ROW) {
        while (cells.length <= colIdx) cells.push('')
        let val = ''
        if (cellType === 's') {
          const vRuns = extractTagTextRuns(cInner, 'v')
          const ssIdx = Number.parseInt(vRuns[0] ?? '', 10)
          val = Number.isInteger(ssIdx) && ssIdx >= 0 && ssIdx < sharedStrings.length ? sharedStrings[ssIdx]! : ''
        } else if (cellType === 'inlineStr') {
          val = extractTagTextRuns(cInner, 't').join('')
        } else {
          val = extractTagTextRuns(cInner, 'v')[0] ?? ''
        }
        cells[colIdx] = val
      } else {
        truncated = true
      }
      cPos = cClose + 4
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells)
    }
    pos = rClose + 6
  }
  return { rows, truncated }
}

function parseXlsxSheetNames(workbookXml: string): string[] {
  const names: string[] = []
  let pos = 0
  while (pos < workbookXml.length && names.length < MAX_XLSX_SHEETS) {
    const start = workbookXml.indexOf('<sheet', pos)
    if (start < 0) break
    const ch = workbookXml[start + 6]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      pos = start + 6
      continue
    }
    const end = workbookXml.indexOf('>', start + 6)
    if (end < 0) break
    const tag = workbookXml.slice(start, end + 1)
    const name = parseXmlAttr(tag, 'name')
    if (name) names.push(name)
    pos = end + 1
  }
  return names
}

/**
 * Builds rich preview payload for PDF, audio/video, ZIP archives, and OOXML (.docx/.xlsx/.pptx).
 * Never throws on untrusted/malformed files — degrades cleanly with a structured error message.
 */
export async function buildRichPreviewPayloadAsync(
  absPath: string,
  fileSize: number
): Promise<FileRichPreview | null> {
  const category = getRichPreviewCategory(absPath)
  if (!category) return null

  if (category.kind === 'pdf' || category.kind === 'audio' || category.kind === 'video') {
    if (fileSize === 0) {
      return category.kind === 'pdf'
        ? {
            kind: 'pdf',
            mimeType: 'application/pdf',
            bytes: 0,
            dataUrl: null,
            tooLarge: false,
            maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
          }
        : {
            kind: category.kind,
            mimeType: category.mimeType,
            bytes: 0,
            dataUrl: null,
            tooLarge: false,
            maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
          }
    }
    if (fileSize > MAX_INLINE_MEDIA_PREVIEW_BYTES) {
      return category.kind === 'pdf'
        ? {
            kind: 'pdf',
            mimeType: 'application/pdf',
            bytes: fileSize,
            dataUrl: null,
            tooLarge: true,
            maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
          }
        : {
            kind: category.kind,
            mimeType: category.mimeType,
            bytes: fileSize,
            dataUrl: null,
            tooLarge: true,
            maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
          }
    }
    const readRes = await readBoundedFileBytesAsync(absPath, MAX_INLINE_MEDIA_PREVIEW_BYTES)
    if (readRes.tooLarge) {
      return category.kind === 'pdf'
        ? {
            kind: 'pdf',
            mimeType: 'application/pdf',
            bytes: Math.max(fileSize, readRes.actualBytes),
            dataUrl: null,
            tooLarge: true,
            maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
          }
        : {
            kind: category.kind,
            mimeType: category.mimeType,
            bytes: Math.max(fileSize, readRes.actualBytes),
            dataUrl: null,
            tooLarge: true,
            maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
          }
    }
    const dataUrl =
      readRes.actualBytes > 0
        ? `data:${category.mimeType};base64,${readRes.buf.toString('base64')}`
        : null
    return category.kind === 'pdf'
      ? {
          kind: 'pdf',
          mimeType: 'application/pdf',
          bytes: readRes.actualBytes,
          dataUrl,
          tooLarge: false,
          maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
        }
      : {
          kind: category.kind,
          mimeType: category.mimeType,
          bytes: readRes.actualBytes,
          dataUrl,
          tooLarge: false,
          maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES
        }
  }

  if (category.kind === 'archive') {
    const fh = await fs.promises.open(absPath, 'r')
    try {
      const cd = await readZipCentralDirectoryBoundedAsync(fh, fileSize, MAX_ARCHIVE_PREVIEW_ENTRIES)
      const entries: ArchivePreviewEntry[] = cd.entries.map((e) => ({
        name: e.name,
        isDirectory: e.isDirectory,
        compressedSize: e.compressedSize,
        uncompressedSize: e.uncompressedSize
      }))
      return {
        kind: 'archive',
        format: 'zip',
        bytes: fileSize,
        totalEntries: cd.totalEntries,
        truncated: cd.truncated,
        entries
      }
    } catch (err) {
      return {
        kind: 'archive',
        format: 'zip',
        bytes: fileSize,
        totalEntries: 0,
        truncated: false,
        entries: [],
        error: err instanceof Error ? err.message : '解析 ZIP 目录失败'
      }
    } finally {
      await fh.close()
    }
  }

  // OOXML (.docx / .xlsx / .pptx) bounded zero-dependency parser
  if (fileSize > MAX_OOXML_ARCHIVE_BYTES) {
    return {
      kind: 'office',
      format: category.format,
      bytes: fileSize,
      truncated: true,
      error: `文档体积超出安全内置解析上限（${Math.round(MAX_OOXML_ARCHIVE_BYTES / (1024 * 1024))} MB），请下载后使用本机办公软件打开。`
    }
  }

  const fh = await fs.promises.open(absPath, 'r')
  try {
    const cd = await readZipCentralDirectoryBoundedAsync(fh, fileSize, 2000)
    const entryMap = new Map<string, CentralDirEntryMeta>()
    for (const entry of cd.entries) {
      entryMap.set(entry.name.toLowerCase(), entry)
    }
    const budget = { remainingBytes: MAX_TOTAL_OOXML_DECOMPRESS_BYTES }

    if (category.format === 'docx') {
      const docEntry = entryMap.get('word/document.xml')
      if (!docEntry) {
        return {
          kind: 'office',
          format: 'docx',
          bytes: fileSize,
          truncated: false,
          error: '未找到 word/document.xml，文件可能不是标准 .docx 文档。'
        }
      }
      const xml = await readZipEntryTextBoundedAsync(fh, docEntry, cd.cdOffset, budget)
      const { paragraphs, truncated } = parseDocxParagraphs(xml)
      return {
        kind: 'office',
        format: 'docx',
        bytes: fileSize,
        truncated,
        paragraphs
      }
    }

    if (category.format === 'xlsx') {
      const wbEntry = entryMap.get('xl/workbook.xml')
      const sheetNames = wbEntry
        ? parseXlsxSheetNames(await readZipEntryTextBoundedAsync(fh, wbEntry, cd.cdOffset, budget))
        : []
      const ssEntry = entryMap.get('xl/sharedstrings.xml')
      const sharedStrings = ssEntry
        ? parseXlsxSharedStrings(await readZipEntryTextBoundedAsync(fh, ssEntry, cd.cdOffset, budget))
        : []

      const sheetEntries = cd.entries
        .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
        .sort((a, b) => {
          const na = Number.parseInt(a.name.match(/sheet(\d+)\.xml/i)?.[1] ?? '0', 10)
          const nb = Number.parseInt(b.name.match(/sheet(\d+)\.xml/i)?.[1] ?? '0', 10)
          return na - nb
        })

      const sheets: OfficeSheetPreview[] = []
      let truncated = sheetEntries.length > MAX_XLSX_SHEETS
      for (let i = 0; i < Math.min(sheetEntries.length, MAX_XLSX_SHEETS); i++) {
        const sheetEntry = sheetEntries[i]!
        const xml = await readZipEntryTextBoundedAsync(fh, sheetEntry, cd.cdOffset, budget)
        const parsed = parseXlsxSheetRows(xml, sharedStrings)
        if (parsed.truncated) truncated = true
        sheets.push({
          name: sheetNames[i] ?? `Sheet ${i + 1}`,
          rows: parsed.rows,
          truncated: parsed.truncated
        })
      }
      return {
        kind: 'office',
        format: 'xlsx',
        bytes: fileSize,
        truncated,
        sheets
      }
    }

    // pptx
    const slideEntries = cd.entries
      .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.name))
      .sort((a, b) => {
        const na = Number.parseInt(a.name.match(/slide(\d+)\.xml/i)?.[1] ?? '0', 10)
        const nb = Number.parseInt(b.name.match(/slide(\d+)\.xml/i)?.[1] ?? '0', 10)
        return na - nb
      })
    const slides: OfficeSlidePreview[] = []
    const truncated = slideEntries.length > MAX_PPTX_SLIDES
    for (let i = 0; i < Math.min(slideEntries.length, MAX_PPTX_SLIDES); i++) {
      const slideEntry = slideEntries[i]!
      const xml = await readZipEntryTextBoundedAsync(fh, slideEntry, cd.cdOffset, budget)
      const texts = extractTagTextRuns(xml, 'a:t')
        .map((t) => t.trim())
        .filter(Boolean)
      slides.push({ index: i + 1, texts })
    }
    return {
      kind: 'office',
      format: 'pptx',
      bytes: fileSize,
      truncated,
      slides
    }
  } catch (err) {
    return {
      kind: 'office',
      format: category.format,
      bytes: fileSize,
      truncated: false,
      error: err instanceof Error ? err.message : '解析 Office 文档失败'
    }
  } finally {
    await fh.close()
  }
}

export interface ResolvedRemoteTransferTarget {
  absPath: string
  relPath: string
  fileName: string
  mimeType: string
  size: number
  mtimeMs: number
}

/**
 * Resolves and validates a regular, non-sensitive project file strictly inside `projectRoot`
 * for remote HTTP download / Range streaming. Never falls back to enclosing VCS roots.
 */
export async function resolveRemoteTransferTargetAsync(
  projectRoot: string,
  relPath: string,
  deps: {
    resolveProjectFileAsync: (root: string, rel: string) => Promise<{ absPath: string; relPath: string }>
    isSensitiveProjectTargetAsync: (root: string, rel: string, abs: string) => Promise<boolean>
  }
): Promise<ResolvedRemoteTransferTarget> {
  const resolved = await deps.resolveProjectFileAsync(projectRoot, relPath)
  if (await deps.isSensitiveProjectTargetAsync(projectRoot, resolved.relPath, resolved.absPath)) {
    throw new Error('安全策略已拦截敏感文件传输')
  }
  const st = await fs.promises.stat(resolved.absPath)
  if (!st.isFile()) {
    throw new Error('仅支持传输普通文件')
  }
  return {
    absPath: resolved.absPath,
    relPath: resolved.relPath,
    fileName: path.basename(resolved.absPath),
    mimeType: guessSafePreviewMimeType(resolved.absPath),
    size: st.size,
    mtimeMs: st.mtimeMs
  }
}
