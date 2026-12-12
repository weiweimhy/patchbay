import type { EngineId } from './events'
import type { UsageRecord } from './types'

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function toNum(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function toPositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

export function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export interface FormatBytesOptions {
  /** Include GB unit for values >= 1 GiB (default: true). */
  includeGb?: boolean
  /** Fallback text returned for null, undefined, NaN, Infinity, or negative numbers. */
  invalidFallback?: string
  /** Round sub-1KiB values to nearest integer (default: false). */
  roundBytes?: boolean
}

export function formatBytes(bytes?: number | null, options: FormatBytesOptions = {}): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    if (options.invalidFallback !== undefined) {
      return options.invalidFallback
    }
    return '0 B'
  }
  if (bytes < 1024) {
    return `${options.roundBytes ? Math.round(bytes) : bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  const includeGb = options.includeGb ?? true
  if (includeGb && bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export interface SortKeysDeepOptions {
  /** Omit object entries whose value is `undefined` (default: false). */
  omitUndefined?: boolean
}

export function sortKeysDeep(value: unknown, options: SortKeysDeepOptions = {}): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item, options))
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const child = record[key]
      if (options.omitUndefined && child === undefined) {
        continue
      }
      sorted[key] = sortKeysDeep(child, options)
    }
    return sorted
  }
  return value
}

export function splitRelPath(relPath: string): { fileName: string; dir: string } {
  const normalized = relPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return { fileName: normalized, dir: '' }
  return { fileName: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}

export interface ImageFileLike {
  type?: string
  name?: string
}

export function inferImageMimeType(file: ImageFileLike): string {
  if (file.type && file.type.startsWith('image/')) {
    return file.type
  }
  const ext = file.name?.split('.').pop()?.toLowerCase() ?? ''
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    case 'ico':
      return 'image/x-icon'
    case 'tif':
    case 'tiff':
      return 'image/tiff'
    default:
      return 'image/png'
  }
}

export interface UsageRecordRow {
  id: string
  session_id: string
  project_id: string
  engine: EngineId
  model: string | null
  turn_id: string | null
  input_tokens: number
  output_tokens: number
  cached_read_tokens: number
  cached_write_tokens: number
  reasoning_tokens: number
  total_tokens: number
  context_used: number | null
  context_window: number | null
  duration_ms: number | null
  created_at: number
}

export function mapUsageRecord(row: UsageRecordRow): UsageRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    projectId: row.project_id,
    engine: row.engine,
    model: row.model,
    turnId: row.turn_id,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedReadTokens: row.cached_read_tokens,
    cachedWriteTokens: row.cached_write_tokens,
    reasoningTokens: row.reasoning_tokens,
    totalTokens: row.total_tokens,
    contextUsed: row.context_used,
    contextWindow: row.context_window,
    durationMs: row.duration_ms,
    createdAt: row.created_at
  }
}

export const RUNTIME_CACHE_MAX_ENTRIES = 1024

/** Insert/update a key in a Map while evicting oldest insertion-ordered entries above `maxSize`. */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number = RUNTIME_CACHE_MAX_ENTRIES
): void {
  if (maxSize <= 0) return
  if (map.has(key)) {
    map.delete(key)
  } else {
    while (map.size >= maxSize) {
      const oldest = map.keys().next()
      if (oldest.done) break
      map.delete(oldest.value)
    }
  }
  map.set(key, value)
}

/** Add a value to a Set while evicting oldest insertion-ordered entries above `maxSize`. */
export function addBoundedSetEntry<T>(
  set: Set<T>,
  value: T,
  maxSize: number = RUNTIME_CACHE_MAX_ENTRIES
): void {
  if (maxSize <= 0) return
  if (set.has(value)) {
    set.delete(value)
  } else {
    while (set.size >= maxSize) {
      const oldest = set.values().next()
      if (oldest.done) break
      set.delete(oldest.value)
    }
  }
  set.add(value)
}

/** Encode a session-keyed map of truthy flags into a stable primitive selector string. */
export function encodeTruthyIdSig(record: Readonly<Record<string, unknown>>): string {
  const keys = Object.keys(record).filter((k) => Boolean(record[k]))
  return keys.join('\0')
}

/** Reconstruct a boolean lookup map from an `encodeTruthyIdSig` string. */
export function decodeTruthyIdSig(sig: string): Record<string, boolean> {
  const map: Record<string, boolean> = {}
  if (!sig) return map
  for (const id of sig.split('\0')) {
    if (id) map[id] = true
  }
  return map
}

/** Encode per-session pending approval counts into an `<id>\0<count>` signature string. */
export function encodeApprovalCountSig(
  approvalsBySession: Readonly<Record<string, readonly unknown[] | undefined>>
): string {
  const parts: string[] = []
  for (const [id, list] of Object.entries(approvalsBySession)) {
    if (list && list.length > 0) parts.push(`${id}\0${list.length}`)
  }
  return parts.join('\n')
}

/** Reconstruct per-session approval length arrays from an `<id>\0<count>` signature string. */
export function decodeApprovalCountSig(sig: string): Record<string, readonly unknown[]> {
  const map: Record<string, readonly unknown[]> = {}
  if (!sig) return map
  for (const entry of sig.split('\n')) {
    const sep = entry.indexOf('\0')
    if (sep <= 0) continue
    const id = entry.slice(0, sep)
    const count = Number(entry.slice(sep + 1))
    if (Number.isFinite(count) && count > 0) {
      map[id] = new Array(count)
    }
  }
  return map
}
