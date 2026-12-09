import type { StagedAttachment } from '@shared/types'

export type AttachmentReaderFn = (input: {
  sessionId: string
  absPath: string
  mimeType?: string
}) => Promise<{ dataUrl: string; mimeType: string; size: number } | null>

export const MAX_CACHED_ATTACHMENT_PREVIEWS = 120
export const MAX_CACHED_ATTACHMENT_BYTES = 64 * 1024 * 1024

// LRU map: value is dataUrl string, or null when confirmed missing/expired on disk
const previewCache = new Map<string, string | null>()
const previewEntryBytes = new Map<string, number>()
const inflightLoads = new Map<string, Promise<string | null>>()
const sessionEpochs = new Map<string, number>()
let cacheEpoch = 0
let totalCachedBytes = 0
let maxBytesLimit = MAX_CACHED_ATTACHMENT_BYTES

function estimateValueBytes(value: string | null): number {
  if (!value) return 0
  return value.length
}

function revokeIfBlobUrl(url: string | null | undefined): void {
  if (typeof url === 'string' && url.startsWith('blob:')) {
    try {
      globalThis.URL?.revokeObjectURL?.(url)
    } catch {
      // Ignore revoke errors
    }
  }
}

function deleteCacheEntry(key: string, revokeBlob = true): void {
  if (!previewCache.has(key)) return
  const existing = previewCache.get(key)
  previewCache.delete(key)
  const prevBytes = previewEntryBytes.get(key) ?? 0
  previewEntryBytes.delete(key)
  totalCachedBytes = Math.max(0, totalCachedBytes - prevBytes)
  if (revokeBlob) {
    revokeIfBlobUrl(existing)
  }
}

export function buildAttachmentCacheKey(sessionId: string, absPath: string): string {
  return `${sessionId}::${absPath}`
}

function touchLru(key: string, value: string | null): void {
  const bytes = estimateValueBytes(value)
  if (previewCache.has(key)) {
    const prevValue = previewCache.get(key)
    deleteCacheEntry(key, prevValue !== value)
  }
  // Refuse to cache a single payload larger than the total cache byte budget
  if (bytes > maxBytesLimit) {
    return
  }
  previewCache.set(key, value)
  previewEntryBytes.set(key, bytes)
  totalCachedBytes += bytes

  while (
    previewCache.size > MAX_CACHED_ATTACHMENT_PREVIEWS ||
    (totalCachedBytes > maxBytesLimit && previewCache.size > 1)
  ) {
    const oldestKey = previewCache.keys().next().value
    if (oldestKey === undefined) break
    deleteCacheEntry(oldestKey, true)
  }
}

export function primeSessionAttachmentPreview(
  sessionId: string,
  absPath: string,
  dataUrl: string
): void {
  if (!sessionId || !absPath || !dataUrl) return
  touchLru(buildAttachmentCacheKey(sessionId, absPath), dataUrl)
}

export function getCachedSessionAttachmentPreview(
  sessionId: string,
  absPath: string
): string | null | undefined {
  if (!sessionId || !absPath) return null
  const key = buildAttachmentCacheKey(sessionId, absPath)
  if (!previewCache.has(key)) return undefined
  const value = previewCache.get(key) ?? null
  touchLru(key, value)
  return value
}

export function loadSessionAttachmentPreview(
  sessionId: string,
  attachment: Pick<StagedAttachment, 'absPath' | 'mimeType'>,
  reader: AttachmentReaderFn | undefined
): Promise<string | null> {
  if (!sessionId || !attachment.absPath) {
    return Promise.resolve(null)
  }
  const key = buildAttachmentCacheKey(sessionId, attachment.absPath)
  if (previewCache.has(key)) {
    const cached = previewCache.get(key) ?? null
    touchLru(key, cached)
    return Promise.resolve(cached)
  }
  if (!reader) {
    return Promise.resolve(null)
  }
  const existing = inflightLoads.get(key)
  if (existing) return existing

  const requestEpoch = cacheEpoch
  const requestSessionEpoch = sessionEpochs.get(sessionId) ?? 0

  const promise = Promise.resolve()
    .then(() =>
      reader({
        sessionId,
        absPath: attachment.absPath,
        mimeType: attachment.mimeType
      })
    )
    .then(
      (res) => {
        const dataUrl = res?.dataUrl || null
        if (
          requestEpoch !== cacheEpoch ||
          (sessionEpochs.get(sessionId) ?? 0) !== requestSessionEpoch
        ) {
          revokeIfBlobUrl(dataUrl)
          return null
        }
        touchLru(key, dataUrl)
        return dataUrl
      },
      () => null
    )
    .finally(() => {
      if (inflightLoads.get(key) === promise) {
        inflightLoads.delete(key)
      }
    })

  inflightLoads.set(key, promise)
  return promise
}

export function evictSessionAttachmentPreviews(sessionId: string): void {
  if (!sessionId) return
  sessionEpochs.set(sessionId, (sessionEpochs.get(sessionId) ?? 0) + 1)
  const prefix = `${sessionId}::`
  for (const key of [...previewCache.keys()]) {
    if (key.startsWith(prefix)) {
      deleteCacheEntry(key, true)
    }
  }
  for (const key of [...inflightLoads.keys()]) {
    if (key.startsWith(prefix)) {
      inflightLoads.delete(key)
    }
  }
}

export function clearSessionAttachmentPreviewCache(): void {
  cacheEpoch += 1
  sessionEpochs.clear()
  for (const key of [...previewCache.keys()]) {
    deleteCacheEntry(key, true)
  }
  previewCache.clear()
  previewEntryBytes.clear()
  inflightLoads.clear()
  totalCachedBytes = 0
}

export function getAttachmentPreviewCacheStats(): {
  entryCount: number
  totalBytes: number
  maxBytes: number
  epoch: number
} {
  return {
    entryCount: previewCache.size,
    totalBytes: totalCachedBytes,
    maxBytes: maxBytesLimit,
    epoch: cacheEpoch
  }
}

/** Test-only hook to configure byte budget deterministically. */
export function setAttachmentPreviewCacheMaxBytesForTest(bytes?: number): void {
  maxBytesLimit =
    typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0
      ? Math.floor(bytes)
      : MAX_CACHED_ATTACHMENT_BYTES
}
