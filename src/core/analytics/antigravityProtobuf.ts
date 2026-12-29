/**
 * Zero-dependency binary Protobuf wire decoder & workspace URI decoder for Antigravity
 * local SQLite telemetry (`conversations/<id>.db` & `conversation_summaries.db`).
 *
 * Ported from `jlcodes99/cockpit-tools` (`antigravity_token_usage/protobuf.rs` & `scanner.rs`)
 * to preserve identical token accounting invariants:
 *   - `f2`: uncached input tokens
 *   - `f3`: raw combined output tokens (`thinking + response_output`)
 *   - `f4`: cache write tokens
 *   - `f5`: cache read tokens
 *   - `f7`: `message_id` (used for cross-fork deduplication)
 *   - `f9`: thinking / reasoning tokens
 *   - `f10`: response-only output tokens
 *   - `responseOutput = f10 ?? max(0, (f3 ?? 0) - f9)`
 *   - `totalTokens = input + responseOutput + thinking + cacheRead + cacheWrite`
 *
 * Zero Electron imports; pure Node.js / Uint8Array.
 */

const MAX_POSITIVE_INT64 = 0x7fff_ffff_ffff_ffffn
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

export const UNASSIGNED_WORKSPACE_KEY = '__none__'
export const UNASSIGNED_WORKSPACE_NAME = '未归属项目'

export interface DecodedWorkspace {
  workspaceUri: string
  workspacePath: string
  workspaceName: string
  workspaceKey: string
}

export interface ParsedUsageProto {
  modelEnum: number | null
  apiProvider: number | null
  messageId: string | null
  /** Uncached input tokens (`f2`). */
  uncachedInputTokens: number
  /** Response-only output tokens (`f10` or `max(0, f3 - f9)`). */
  responseOutputTokens: number
  /** Thinking / reasoning tokens (`f9`). */
  thinkingTokens: number
  /** Cache read tokens (`f5`). */
  cacheReadTokens: number
  /** Cache write tokens (`f4`). */
  cacheWriteTokens: number
  /** Total tokens (`uncachedInput + responseOutput + thinking + cacheRead + cacheWrite`). */
  totalTokens: number
}

export interface ParsedStepMetadataProto {
  timestampMs: number | null
  usage: ParsedUsageProto | null
  fallbackModelEnum: number | null
}

export interface ParsedGenMetadataProto {
  stepIndices: number[]
  modelEnumNumeric: number | null
  modelEnumPlaceholder: string | null
  responseModel: string | null
  friendlyModel: string | null
  usage: ParsedUsageProto | null
}

function readVarint(buf: Uint8Array, offset: number): [bigint, number] | null {
  if (offset >= buf.length) return null
  let result = 0n
  for (let i = 0; i < 10; i++) {
    const idx = offset + i
    if (idx >= buf.length) return null
    const byte = buf[idx]!
    if (i === 9) {
      if (byte > 0x01) return null
      result |= BigInt(byte) << 63n
      return [result, idx + 1]
    }
    result |= BigInt(byte & 0x7f) << BigInt(i * 7)
    if ((byte & 0x80) === 0) {
      return [result, idx + 1]
    }
  }
  return null
}

function varintToSafeTokenCount(val: bigint): number {
  if (val <= 0n || val > MAX_POSITIVE_INT64) return 0
  if (val > MAX_SAFE_BIGINT) return Number.MAX_SAFE_INTEGER
  return Number(val)
}

function varintToPositiveEnum(val: bigint): number | null {
  if (val <= 0n || val > MAX_POSITIVE_INT64 || val > MAX_SAFE_BIGINT) return null
  return Number(val)
}

type ProtoVisitor = (fieldNumber: number, wireType: number, varintVal: bigint, bytesVal: Uint8Array | null) => void

export function visitProtoFields(buf: Uint8Array, visit: ProtoVisitor): number {
  let offset = 0
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset)
    if (!tagRes) break
    const [tag, afterTag] = tagRes
    const fieldNumberBig = tag >> 3n
    const wireType = Number(tag & 0x07n)
    if (fieldNumberBig <= 0n || fieldNumberBig > 0xffff_ffffn) break
    const fieldNumber = Number(fieldNumberBig)

    if (wireType === 0) {
      const valRes = readVarint(buf, afterTag)
      if (!valRes) break
      visit(fieldNumber, 0, valRes[0], null)
      offset = valRes[1]
    } else if (wireType === 1) {
      const end = afterTag + 8
      if (end > buf.length) break
      visit(fieldNumber, 1, 0n, buf.subarray(afterTag, end))
      offset = end
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, afterTag)
      if (!lenRes) break
      const [rawLen, afterLen] = lenRes
      if (rawLen < 0n || rawLen > BigInt(buf.length - afterLen)) break
      const end = afterLen + Number(rawLen)
      visit(fieldNumber, 2, 0n, buf.subarray(afterLen, end))
      offset = end
    } else if (wireType === 5) {
      const end = afterTag + 4
      if (end > buf.length) break
      visit(fieldNumber, 5, 0n, buf.subarray(afterTag, end))
      offset = end
    } else {
      break
    }
  }
  return offset
}

function decodeUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
}

export function parseProtoTimestampMs(buf: Uint8Array): number | null {
  if (buf.length === 0) return null
  let secs: bigint | null = null
  let nanos = 0n

  visitProtoFields(buf, (fieldNumber, wireType, varintVal) => {
    if (wireType !== 0) return
    if (fieldNumber === 1) {
      if (varintVal > 0n && varintVal <= MAX_POSITIVE_INT64) {
        secs = varintVal
      }
    } else if (fieldNumber === 2) {
      if (varintVal <= MAX_POSITIVE_INT64) {
        nanos = varintVal
      }
    }
  })

  if (secs === null || secs <= 0n) return null
  const msBig = secs * 1000n + nanos / 1_000_000n
  if (msBig <= 0n || msBig > MAX_SAFE_BIGINT) return null
  return Number(msBig)
}

export function tryParseUsageProto(buf: Uint8Array): ParsedUsageProto | null {
  if (buf.length === 0) return null
  let modelEnum: number | null = null
  let uncachedInputTokens = 0
  let rawCombinedOutput: number | null = null
  let cacheWriteTokens = 0
  let cacheReadTokens = 0
  let apiProvider: number | null = null
  let messageId: string | null = null
  let thinkingTokens = 0
  let explicitResponseOutput: number | null = null
  let sawRecognized = false

  visitProtoFields(buf, (fieldNumber, wireType, varintVal, bytesVal) => {
    if (wireType === 0) {
      switch (fieldNumber) {
        case 1:
          sawRecognized = true
          modelEnum = varintToPositiveEnum(varintVal)
          break
        case 2:
          sawRecognized = true
          uncachedInputTokens = varintToSafeTokenCount(varintVal)
          break
        case 3:
          sawRecognized = true
          rawCombinedOutput = varintToSafeTokenCount(varintVal)
          break
        case 4:
          sawRecognized = true
          cacheWriteTokens = varintToSafeTokenCount(varintVal)
          break
        case 5:
          sawRecognized = true
          cacheReadTokens = varintToSafeTokenCount(varintVal)
          break
        case 6:
          sawRecognized = true
          apiProvider = varintToPositiveEnum(varintVal)
          break
        case 9:
          sawRecognized = true
          thinkingTokens = varintToSafeTokenCount(varintVal)
          break
        case 10:
          sawRecognized = true
          explicitResponseOutput = varintToSafeTokenCount(varintVal)
          break
      }
    } else if (wireType === 2 && fieldNumber === 7 && bytesVal) {
      sawRecognized = true
      const trimmed = decodeUtf8(bytesVal).trim()
      if (trimmed) {
        messageId = trimmed
      }
    }
  })

  if (!sawRecognized) return null

  const responseOutputTokens =
    explicitResponseOutput !== null
      ? explicitResponseOutput
      : Math.max(0, (rawCombinedOutput ?? 0) - thinkingTokens)

  const totalTokens =
    uncachedInputTokens +
    responseOutputTokens +
    thinkingTokens +
    cacheReadTokens +
    cacheWriteTokens

  return {
    modelEnum,
    apiProvider,
    messageId,
    uncachedInputTokens,
    responseOutputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens
  }
}

export function parseStepMetadataProto(buf: Uint8Array): ParsedStepMetadataProto {
  let timestampMs: number | null = null
  let usage: ParsedUsageProto | null = null
  let fallbackModelEnum: number | null = null

  visitProtoFields(buf, (fieldNumber, wireType, varintVal, bytesVal) => {
    if (fieldNumber === 1 && wireType === 2 && bytesVal) {
      const ts = parseProtoTimestampMs(bytesVal)
      if (ts !== null) timestampMs = ts
    } else if (fieldNumber === 9 && wireType === 2 && bytesVal) {
      const parsed = tryParseUsageProto(bytesVal)
      if (parsed) usage = parsed
    } else if (fieldNumber === 11 && wireType === 0) {
      const en = varintToPositiveEnum(varintVal)
      if (en !== null) fallbackModelEnum = en
    }
  })

  return { timestampMs, usage, fallbackModelEnum }
}

export function parseGenMetadataProto(buf: Uint8Array, needUsage = true): ParsedGenMetadataProto {
  const stepIndices: number[] = []
  let modelEnumNumeric: number | null = null
  let modelEnumPlaceholder: string | null = null
  let responseModel: string | null = null
  let friendlyModel: string | null = null
  let usage: ParsedUsageProto | null = null

  visitProtoFields(buf, (fieldNumber, wireType, varintVal, bytesVal) => {
    if (fieldNumber === 2 && wireType === 2 && bytesVal) {
      let off = 0
      while (off < bytesVal.length) {
        const res = readVarint(bytesVal, off)
        if (!res) break
        const [v, next] = res
        if (v >= 0n && v <= MAX_POSITIVE_INT64 && v <= MAX_SAFE_BIGINT) {
          stepIndices.push(Number(v))
        }
        off = next
      }
    } else if (fieldNumber === 2 && wireType === 0) {
      if (varintVal >= 0n && varintVal <= MAX_POSITIVE_INT64 && varintVal <= MAX_SAFE_BIGINT) {
        stepIndices.push(Number(varintVal))
      }
    } else if (fieldNumber === 1 && wireType === 2 && bytesVal) {
      visitProtoFields(bytesVal, (innerField, innerWire, innerVarint, innerBytes) => {
        if (innerField === 3 && innerWire === 0) {
          const en = varintToPositiveEnum(innerVarint)
          if (en !== null) modelEnumNumeric = en
        } else if (innerField === 4 && innerWire === 2 && innerBytes && needUsage) {
          const parsed = tryParseUsageProto(innerBytes)
          if (parsed) usage = parsed
        } else if (innerField === 19 && innerWire === 2 && innerBytes) {
          const trimmed = decodeUtf8(innerBytes).trim()
          if (trimmed) responseModel = trimmed
        } else if (innerField === 21 && innerWire === 2 && innerBytes) {
          const trimmed = decodeUtf8(innerBytes).trim()
          if (trimmed) friendlyModel = trimmed
        } else if (innerField === 20 && innerWire === 2 && innerBytes) {
          let k: string | null = null
          let v: string | null = null
          visitProtoFields(innerBytes, (kvField, kvWire, _kvVarint, kvBytes) => {
            if (kvWire !== 2 || !kvBytes) return
            if (kvField === 1) k = decodeUtf8(kvBytes)
            else if (kvField === 2) v = decodeUtf8(kvBytes)
          })
          if (k === 'model_enum' && v) {
            const trimmed = (v as string).trim()
            if (trimmed) modelEnumPlaceholder = trimmed
          }
        }
      })
    }
  })

  return {
    stepIndices,
    modelEnumNumeric,
    modelEnumPlaceholder,
    responseModel,
    friendlyModel,
    usage
  }
}

function percentDecodeUtf8(input: string): string {
  const bytes: number[] = []
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    if (ch === 0x25 && i + 2 < input.length) {
      const hex = input.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16))
        i += 2
        continue
      }
    }
    const charBytes = Buffer.from(input[i]!, 'utf8')
    for (const b of charBytes) bytes.push(b)
  }
  return Buffer.from(bytes).toString('utf8')
}

function normalizeSingleWorkspaceUri(rawUri: string): { uri: string; path: string } {
  const uri = rawUri.trim()
  if (!uri) return { uri: '', path: '' }

  if (uri.slice(0, 7).toLowerCase() === 'file://') {
    const afterScheme = uri.slice(7)
    const withoutQf = afterScheme.split(/[?#]/, 1)[0] ?? ''
    const pathPart =
      withoutQf.slice(0, 10).toLowerCase() === 'localhost/' ? withoutQf.slice(9) : withoutQf

    if (pathPart.startsWith('/')) {
      const decoded = percentDecodeUtf8(pathPart)
      if (
        decoded.length >= 3 &&
        decoded[0] === '/' &&
        /[a-zA-Z]/.test(decoded[1]!) &&
        decoded[2] === ':' &&
        (decoded.length === 3 || decoded[3] === '/' || decoded[3] === '\\')
      ) {
        const drive = decoded[1]!.toUpperCase()
        const tail = decoded.slice(3).replace(/\//g, '\\').replace(/\\+$/, '')
        return { uri, path: tail ? `${drive}:${tail}` : `${drive}:\\` }
      }
      if (decoded === '/') return { uri, path: '/' }
      const trimmed = decoded.replace(/\/+$/, '')
      return { uri, path: trimmed || '/' }
    }

    const decoded = percentDecodeUtf8(pathPart).replace(/\//g, '\\').replace(/^\\+|\\+$/g, '')
    if (!decoded) return { uri: '', path: '' }
    return { uri, path: `\\\\${decoded}` }
  }

  const decoded = percentDecodeUtf8(uri)
  if (decoded.length >= 2 && /[a-zA-Z]/.test(decoded[0]!) && decoded[1] === ':') {
    const drive = decoded[0]!.toUpperCase()
    const tail = decoded.slice(2).replace(/\//g, '\\').replace(/\\+$/, '')
    return { uri, path: tail ? `${drive}:${tail}` : `${drive}:\\` }
  }
  if (decoded.startsWith('/')) {
    return { uri, path: decoded === '/' ? '/' : decoded.replace(/\/+$/, '') || '/' }
  }
  return { uri, path: decoded }
}

export function basenameCrossOs(workspacePath: string): string {
  if (!workspacePath) return UNASSIGNED_WORKSPACE_NAME
  if (workspacePath === '/') return '/'
  const segments = workspacePath.split(/[\\/]/).filter(Boolean)
  const last = segments[segments.length - 1]
  if (!last) return workspacePath
  if (last.length === 2 && last[1] === ':') return `${last}\\`
  return last
}

export function normalizeProjectKey(workspacePath: string): string {
  const trimmed = workspacePath.trim()
  if (!trimmed) return UNASSIGNED_WORKSPACE_KEY
  const clean = trimmed.replace(/[\\/]+$/, '')
  if (!clean) return trimmed
  if (clean.length === 2 && clean[1] === ':') {
    return `${clean[0]!.toLowerCase()}:\\`
  }
  return process.platform === 'win32'
    ? clean.replace(/\//g, '\\').toLowerCase()
    : clean
}

export function decodeWorkspaceUris(rawUris: string | null | undefined): DecodedWorkspace {
  const trimmed = (rawUris ?? '').trim()
  if (!trimmed || trimmed === '[]' || trimmed === 'null') {
    return {
      workspaceUri: '',
      workspacePath: '',
      workspaceName: UNASSIGNED_WORKSPACE_NAME,
      workspaceKey: UNASSIGNED_WORKSPACE_KEY
    }
  }

  let candidate: string | null = null
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed)
      if (Array.isArray(arr)) {
        const first = arr.find((s): s is string => typeof s === 'string' && s.trim().length > 0)
        candidate = first ?? null
      }
    } catch {
      const inner = trimmed.replace(/^\[|\]$/g, '')
      const first = inner
        .split(',')
        .map((s) => s.trim().replace(/^"|"$/g, '').trim())
        .find((s) => s.length > 0)
      candidate = first ?? null
    }
  } else {
    candidate = trimmed.replace(/^"|"$/g, '')
  }

  if (!candidate) {
    return {
      workspaceUri: '',
      workspacePath: '',
      workspaceName: UNASSIGNED_WORKSPACE_NAME,
      workspaceKey: UNASSIGNED_WORKSPACE_KEY
    }
  }

  const normalized = normalizeSingleWorkspaceUri(candidate)
  if (!normalized.path) {
    return {
      workspaceUri: '',
      workspacePath: '',
      workspaceName: UNASSIGNED_WORKSPACE_NAME,
      workspaceKey: UNASSIGNED_WORKSPACE_KEY
    }
  }

  return {
    workspaceUri: normalized.uri,
    workspacePath: normalized.path,
    workspaceName: basenameCrossOs(normalized.path),
    workspaceKey: normalizeProjectKey(normalized.path)
  }
}

export function parseAntigravityTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw >= 100_000_000_000 ? Math.floor(raw) : Math.floor(raw * 1000)
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const val = Number(trimmed)
    if (!Number.isFinite(val) || val <= 0) return null
    return val >= 100_000_000_000 ? Math.floor(val) : Math.floor(val * 1000)
  }
  const withoutMono = trimmed.split(' m=', 1)[0]!.trim()
  const withoutUtc = withoutMono.endsWith(' UTC')
    ? withoutMono.slice(0, -4).trim()
    : withoutMono
  const direct = Date.parse(withoutUtc)
  if (Number.isFinite(direct) && direct > 0) return Math.floor(direct)

  // Go-style `YYYY-MM-DD HH:MM:SS +0000`
  if (withoutUtc.length >= 19 && withoutUtc[10] === ' ') {
    let iso = `${withoutUtc.slice(0, 10)}T${withoutUtc.slice(11).trim()}`
    iso = iso.replace(/ ([+-]\d{2})(\d{2})$/, '$1:$2').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    const afterT = iso.slice(11)
    if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(afterT)) {
      iso += 'Z'
    }
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return null
}
