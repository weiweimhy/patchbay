import type { StagedAttachment } from '@shared/types'

export type AttachmentReaderFn = (input: {
  sessionId: string
  absPath: string
  mimeType?: string
}) => Promise<{ dataUrl: string; mimeType: string; size: number } | null>

const MAX_CACHED_ATTACHMENT_PREVIEWS = 120

// LRU map: value is dataUrl string, or null when confirmed missing/expired on disk
const previewCache = new Map<string, string | null>()
const inflightLoads = new Map<string, Promise<string | null>>()

export function buildAttachmentCacheKey(sessionId: string, absPath: string): string {
  return `${sessionId}::${absPath}`
}

function touchLru(key: string, value: string | null): void {
  if (previewCache.has(key)) {
    previewCache.delete(key)
  }
  previewCache.set(key, value)
  while (previewCache.size > MAX_CACHED_ATTACHMENT_PREVIEWS) {
    const oldestKey = previewCache.keys().next().value
    if (oldestKey === undefined) break
    previewCache.delete(oldestKey)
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

export function clearSessionAttachmentPreviewCache(): void {
  previewCache.clear()
  inflightLoads.clear()
}
