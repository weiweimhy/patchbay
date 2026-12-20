import zlib from 'node:zlib'

const LOCAL_FILE_HEADER_SIG = 0x04034b50
const CENTRAL_DIRECTORY_HEADER_SIG = 0x02014b50
const END_OF_CENTRAL_DIRECTORY_SIG = 0x06054b50

const ZIP_VERSION_20 = 20
const ZIP_FLAG_UTF8 = 0x0800
const ZIP_METHOD_STORE = 0
const ZIP_METHOD_DEFLATE = 8

export const DEFAULT_ZIP_MAX_ENTRIES = 64
export const DEFAULT_ZIP_MAX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024 // 16 MB
export const DEFAULT_ZIP_MAX_COMPRESSED_BYTES = 8 * 1024 * 1024 // 8 MB
export const DEFAULT_ZIP_DEFLATE_MIN_BYTES = 128

const MAX_ZIP32_OFFSET = 0xffffffff
const MAX_ZIP_NAME_BYTES = 0xffff

let crc32Table: Uint32Array | null = null

function getCrc32Table(): Uint32Array {
  if (crc32Table) return crc32Table
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  crc32Table = table
  return table
}

/**
 * Pure TypeScript IEEE 802.3 CRC32 fallback (matches PKWARE ZIP & `zlib.crc32`).
 */
export function computeCrc32Fallback(data: Uint8Array): number {
  const table = getCrc32Table()
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = table[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Computes unsigned 32-bit IEEE 802.3 CRC32 using Node's native `zlib.crc32` when present,
 * falling back to the pure TypeScript table implementation on older runtimes.
 */
export function computeCrc32(data: Uint8Array): number {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(data) >>> 0
  }
  return computeCrc32Fallback(data)
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const valid = Number.isFinite(date.getTime()) ? date : new Date()
  const year = Math.min(2107, Math.max(1980, valid.getFullYear())) - 1980
  const month = valid.getMonth() + 1
  const day = valid.getDate()
  const hours = valid.getHours()
  const minutes = valid.getMinutes()
  const seconds = Math.floor(valid.getSeconds() / 2)
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f)
  const dosDate = ((year & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f)
  return { dosTime, dosDate }
}

/**
 * Strictly validates a ZIP archive entry path:
 * - POSIX forward slashes (`/`) only — rejects backslashes (`\`)
 * - Rejects absolute paths, Windows drive prefixes, `.` / `..` traversal, empty segments,
 *   trailing slash, and ASCII control characters
 */
export function validateZipEntryName(rawName: string): string {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new Error('ZIP entry name must be a non-empty string')
  }
  if (/[\x00-\x1f\x7f]/.test(rawName)) {
    throw new Error(`ZIP entry name contains control characters: ${JSON.stringify(rawName)}`)
  }
  if (rawName.includes('\\')) {
    throw new Error(`ZIP entry name must use forward slashes only (no backslashes): ${rawName}`)
  }
  if (rawName.startsWith('/') || rawName.endsWith('/')) {
    throw new Error(`ZIP entry name cannot start or end with '/': ${rawName}`)
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new Error(`ZIP entry name cannot contain a drive prefix: ${rawName}`)
  }
  const segments = rawName.split('/')
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new Error(`ZIP entry name contains invalid path segment: ${rawName}`)
    }
  }
  const byteLen = Buffer.byteLength(rawName, 'utf8')
  if (byteLen > MAX_ZIP_NAME_BYTES) {
    throw new Error(`ZIP entry name exceeds maximum byte length (${MAX_ZIP_NAME_BYTES}): ${rawName}`)
  }
  return rawName
}

export interface ZeroDepZipWriterOptions {
  maxEntries?: number
  maxTotalUncompressedBytes?: number
  maxTotalCompressedBytes?: number
  deflateMinBytes?: number
}

export interface ZipAddEntryOptions {
  mtime?: Date
  forceStore?: boolean
}

export interface ZipEntryRecord {
  name: string
  uncompressedBytes: number
  compressedBytes: number
  crc32: number
  method: 'store' | 'deflate'
}

interface InternalZipEntry {
  name: string
  nameBuf: Buffer
  payload: Buffer
  uncompressedBytes: number
  compressedBytes: number
  crc32: number
  methodCode: number
  dosTime: number
  dosDate: number
}

/**
 * Zero-dependency PKWARE ZIP v2.0 archive writer backed solely by Node's built-in `node:zlib`.
 * Always sets UTF-8 Language Encoding Flag (`0x0800`) and enforces strict entry path, count,
 * and byte-size limits.
 */
export class ZeroDepZipWriter {
  private readonly maxEntries: number
  private readonly maxTotalUncompressedBytes: number
  private readonly maxTotalCompressedBytes: number
  private readonly deflateMinBytes: number

  private readonly entries: InternalZipEntry[] = []
  private readonly seenLowerNames = new Set<string>()
  private totalUncompressedBytes = 0
  private totalCompressedBytes = 0

  constructor(options?: ZeroDepZipWriterOptions) {
    this.maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_ZIP_MAX_ENTRIES))
    this.maxTotalUncompressedBytes = Math.max(
      1024,
      Math.floor(options?.maxTotalUncompressedBytes ?? DEFAULT_ZIP_MAX_UNCOMPRESSED_BYTES)
    )
    this.maxTotalCompressedBytes = Math.max(
      1024,
      Math.floor(options?.maxTotalCompressedBytes ?? DEFAULT_ZIP_MAX_COMPRESSED_BYTES)
    )
    this.deflateMinBytes = Math.max(
      0,
      Math.floor(options?.deflateMinBytes ?? DEFAULT_ZIP_DEFLATE_MIN_BYTES)
    )
  }

  getEntryCount(): number {
    return this.entries.length
  }

  addEntry(
    rawName: string,
    content: Buffer | Uint8Array | string,
    options?: ZipAddEntryOptions
  ): ZipEntryRecord {
    const name = validateZipEntryName(rawName)
    const lowerKey = name.toLowerCase()
    if (this.seenLowerNames.has(lowerKey)) {
      throw new Error(`Duplicate ZIP entry name: ${name}`)
    }
    if (this.entries.length >= this.maxEntries) {
      throw new Error(`ZIP entry limit exceeded (max ${this.maxEntries})`)
    }

    const rawBuf =
      typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.isBuffer(content)
          ? content
          : Buffer.from(content)

    if (this.totalUncompressedBytes + rawBuf.length > this.maxTotalUncompressedBytes) {
      throw new Error(
        `ZIP total uncompressed size limit exceeded (max ${this.maxTotalUncompressedBytes} bytes)`
      )
    }

    const crc = computeCrc32(rawBuf)
    let methodCode = ZIP_METHOD_STORE
    let payload: Buffer = rawBuf

    if (!options?.forceStore && rawBuf.length >= this.deflateMinBytes) {
      const deflated = zlib.deflateRawSync(rawBuf, { level: 6 })
      if (deflated.length < rawBuf.length) {
        methodCode = ZIP_METHOD_DEFLATE
        payload = deflated
      }
    }

    if (this.totalCompressedBytes + payload.length > this.maxTotalCompressedBytes) {
      throw new Error(
        `ZIP total compressed size limit exceeded (max ${this.maxTotalCompressedBytes} bytes)`
      )
    }

    const nameBuf = Buffer.from(name, 'utf8')
    const { dosTime, dosDate } = toDosDateTime(options?.mtime ?? new Date())

    this.entries.push({
      name,
      nameBuf,
      payload,
      uncompressedBytes: rawBuf.length,
      compressedBytes: payload.length,
      crc32: crc,
      methodCode,
      dosTime,
      dosDate
    })
    this.seenLowerNames.add(lowerKey)
    this.totalUncompressedBytes += rawBuf.length
    this.totalCompressedBytes += payload.length

    return {
      name,
      uncompressedBytes: rawBuf.length,
      compressedBytes: payload.length,
      crc32: crc,
      method: methodCode === ZIP_METHOD_DEFLATE ? 'deflate' : 'store'
    }
  }

  build(): Buffer {
    const localParts: Buffer[] = []
    const centralParts: Buffer[] = []
    let offset = 0

    for (const entry of this.entries) {
      if (offset > MAX_ZIP32_OFFSET) {
        throw new Error('ZIP archive offset exceeds 32-bit ZIP v2.0 limit')
      }

      const localHeader = Buffer.alloc(30 + entry.nameBuf.length)
      localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0)
      localHeader.writeUInt16LE(ZIP_VERSION_20, 4)
      localHeader.writeUInt16LE(ZIP_FLAG_UTF8, 6)
      localHeader.writeUInt16LE(entry.methodCode, 8)
      localHeader.writeUInt16LE(entry.dosTime, 10)
      localHeader.writeUInt16LE(entry.dosDate, 12)
      localHeader.writeUInt32LE(entry.crc32 >>> 0, 14)
      localHeader.writeUInt32LE(entry.compressedBytes >>> 0, 18)
      localHeader.writeUInt32LE(entry.uncompressedBytes >>> 0, 22)
      localHeader.writeUInt16LE(entry.nameBuf.length, 26)
      localHeader.writeUInt16LE(0, 28)
      entry.nameBuf.copy(localHeader, 30)

      const cdHeader = Buffer.alloc(46 + entry.nameBuf.length)
      cdHeader.writeUInt32LE(CENTRAL_DIRECTORY_HEADER_SIG, 0)
      cdHeader.writeUInt16LE(ZIP_VERSION_20, 4)
      cdHeader.writeUInt16LE(ZIP_VERSION_20, 6)
      cdHeader.writeUInt16LE(ZIP_FLAG_UTF8, 8)
      cdHeader.writeUInt16LE(entry.methodCode, 10)
      cdHeader.writeUInt16LE(entry.dosTime, 12)
      cdHeader.writeUInt16LE(entry.dosDate, 14)
      cdHeader.writeUInt32LE(entry.crc32 >>> 0, 16)
      cdHeader.writeUInt32LE(entry.compressedBytes >>> 0, 20)
      cdHeader.writeUInt32LE(entry.uncompressedBytes >>> 0, 24)
      cdHeader.writeUInt16LE(entry.nameBuf.length, 28)
      cdHeader.writeUInt16LE(0, 30) // extra length
      cdHeader.writeUInt16LE(0, 32) // comment length
      cdHeader.writeUInt16LE(0, 34) // disk number start
      cdHeader.writeUInt16LE(0, 36) // internal attrs
      cdHeader.writeUInt32LE(0, 38) // external attrs
      cdHeader.writeUInt32LE(offset >>> 0, 42)
      entry.nameBuf.copy(cdHeader, 46)

      localParts.push(localHeader, entry.payload)
      centralParts.push(cdHeader)
      offset += localHeader.length + entry.payload.length
    }

    const centralDirBuf = Buffer.concat(centralParts)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIG, 0)
    eocd.writeUInt16LE(0, 4) // this disk
    eocd.writeUInt16LE(0, 6) // disk with CD start
    eocd.writeUInt16LE(this.entries.length, 8)
    eocd.writeUInt16LE(this.entries.length, 10)
    eocd.writeUInt32LE(centralDirBuf.length >>> 0, 12)
    eocd.writeUInt32LE(offset >>> 0, 16)
    eocd.writeUInt16LE(0, 20) // comment length

    return Buffer.concat([...localParts, centralDirBuf, eocd])
  }
}

export interface ParsedZipEntry {
  name: string
  data: Buffer
  crc32: number
  method: 'store' | 'deflate'
  flags: number
  compressedSize: number
  uncompressedSize: number
}

/**
 * Lightweight read-only ZIP v2.0 parser and integrity verifier (checks EOCD, Central Directory,
 * Local File Headers, DEFLATE inflation, and CRC32 for every entry).
 */
export function readZipEntries(zipBuffer: Buffer): ParsedZipEntry[] {
  if (zipBuffer.length < 22) {
    throw new Error('Invalid ZIP buffer: shorter than EOCD record')
  }

  let eocdOffset = -1
  const minOffset = Math.max(0, zipBuffer.length - 22 - 0xffff)
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === END_OF_CENTRAL_DIRECTORY_SIG) {
      const commentLen = zipBuffer.readUInt16LE(i + 20)
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP buffer: End of Central Directory signature not found')
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10)
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12)
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16)
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP buffer: Central Directory extends past EOCD')
  }

  const entries: ParsedZipEntry[] = []
  let cursor = cdOffset
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error(`Invalid ZIP buffer: truncated Central Directory header at entry ${i}`)
    }
    if (zipBuffer.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_HEADER_SIG) {
      throw new Error(`Invalid ZIP buffer: bad Central Directory signature at entry ${i}`)
    }

    const flags = zipBuffer.readUInt16LE(cursor + 8)
    const methodCode = zipBuffer.readUInt16LE(cursor + 10)
    const expectedCrc = zipBuffer.readUInt32LE(cursor + 16)
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20)
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24)
    const nameLen = zipBuffer.readUInt16LE(cursor + 28)
    const extraLen = zipBuffer.readUInt16LE(cursor + 30)
    const commentLen = zipBuffer.readUInt16LE(cursor + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42)

    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Invalid ZIP buffer: local header out of bounds for ${name}`)
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP buffer: bad Local File Header signature for ${name}`)
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
    const localName = zipBuffer
      .subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen)
      .toString('utf8')
    if (localName !== name) {
      throw new Error(`ZIP header mismatch: CD name "${name}" != local name "${localName}"`)
    }

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > cdOffset) {
      throw new Error(`Invalid ZIP buffer: compressed payload out of bounds for ${name}`)
    }

    const compressedBuf = zipBuffer.subarray(dataStart, dataEnd)
    let data: Buffer
    let method: 'store' | 'deflate'
    if (methodCode === ZIP_METHOD_STORE) {
      data = Buffer.from(compressedBuf)
      method = 'store'
    } else if (methodCode === ZIP_METHOD_DEFLATE) {
      data = zlib.inflateRawSync(compressedBuf)
      method = 'deflate'
    } else {
      throw new Error(`Unsupported ZIP compression method ${methodCode} for ${name}`)
    }

    if (data.length !== uncompressedSize) {
      throw new Error(
        `ZIP size mismatch for ${name}: expected ${uncompressedSize}, got ${data.length}`
      )
    }
    const actualCrc = computeCrc32(data)
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP CRC32 mismatch for ${name}: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`
      )
    }

    entries.push({
      name,
      data,
      crc32: actualCrc,
      method,
      flags,
      compressedSize,
      uncompressedSize
    })
  }

  return entries
}
