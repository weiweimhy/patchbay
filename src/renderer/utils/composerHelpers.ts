import type { ChatMessage, StagedAttachment } from '@shared/types'
import { resolveBrowserStorage, type BrowserStorageLike } from './browserStorage'
import { cloneAnnotationOps } from './imageAnnotation/annotationHistory'
import type { AnnotationOp } from './imageAnnotation/annotationTypes'

export const DRAFT_STORAGE_KEY = 'patchbay.composer.drafts.v1'
export const FOLLOW_UP_QUEUE_STORAGE_KEY = 'patchbay.composer.followupQueue.v1'
export const PROMPT_STASH_STORAGE_KEY = 'patchbay.composer.promptStash.v1'
export const SIDE_CHAT_THREADS_STORAGE_KEY = 'patchbay.sideChat.threads.v1'
export const DIFF_REVIEW_COMMENTS_STORAGE_KEY = 'patchbay.diffReviewComments.v1'
export const MAX_PERSISTED_DRAFTS = 30
export const DRAFT_DEBOUNCE_MS = 280
export const MAX_PROMPT_HISTORY = 50
export const MAX_IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024

export const ALLOWED_IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
  'tif',
  'tiff'
])

export interface ImageFileLike {
  name: string
  type: string
  size: number
  lastModified?: number
}

export interface ClipboardItemLike<T extends ImageFileLike> {
  kind?: string
  type: string
  getAsFile(): T | null
}

export interface ClipboardDataLike<T extends ImageFileLike> {
  items?: ArrayLike<ClipboardItemLike<T>> | Iterable<ClipboardItemLike<T>> | null
  files?: ArrayLike<T> | Iterable<T> | null
}

export interface ImageAttachmentValidationResult<T extends ImageFileLike> {
  accepted: T[]
  oversized: T[]
  unsupported: T[]
}

export function isAcceptedImageFile(file: Pick<ImageFileLike, 'name' | 'type'>): boolean {
  const mime = (file.type || '').trim().toLowerCase()
  if (mime) {
    if (!mime.startsWith('image/')) return false
    if (mime.includes('svg')) return false
    return true
  }
  const name = (file.name || '').trim()
  const dotIdx = name.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === name.length - 1) return false
  const ext = name.slice(dotIdx + 1).toLowerCase()
  return ALLOWED_IMAGE_EXTENSIONS.has(ext)
}

function toArrayLike<T>(input?: ArrayLike<T> | Iterable<T> | null): T[] {
  if (!input) return []
  return Array.from(input)
}

function normalizeImageMime(file: Pick<ImageFileLike, 'name' | 'type'>): string {
  const raw = (file.type || '').trim().toLowerCase()
  if (raw.startsWith('image/')) {
    return raw === 'image/jpg' ? 'image/jpeg' : raw
  }
  const name = (file.name || '').trim()
  const dotIdx = name.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === name.length - 1) return ''
  const ext = name.slice(dotIdx + 1).toLowerCase()
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'png':
      return 'image/png'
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
      return ''
  }
}

function isGenericClipboardImageName(name: string): boolean {
  const trimmed = (name || '').trim().toLowerCase()
  return trimmed === '' || /^image(?:\.[a-z0-9]+)?$/.test(trimmed)
}

/**
 * Returns true whenever a staged attachment chip already displays a visual image thumbnail,
 * hiding the filename label on the chip regardless of whether the file has a custom name
 * (filename & size remain accessible in hover tooltips and lightbox preview).
 * Fallback chips without thumbnails still show the filename.
 */
export function shouldHideAttachmentChipName(_fileName: string, hasThumb: boolean): boolean {
  return Boolean(hasThumb)
}

function getClipboardMimePriority(mime: string): number {
  switch (mime) {
    case 'image/png':
      return 6
    case 'image/webp':
      return 5
    case 'image/jpeg':
      return 4
    case 'image/gif':
      return 3
    case 'image/avif':
      return 2
    case 'image/bmp':
      return 1
    default:
      return 0
  }
}

function buildClipboardFileKey(file: ImageFileLike): string {
  const normalizedName = (file.name || '').trim().toLowerCase()
  const normalizedMime = normalizeImageMime(file)
  return `${normalizedName}::${file.size}::${normalizedMime}`
}

/**
 * Extracts and deduplicates image files from both clipboardData.items and clipboardData.files
 * so Windows Explorer file copies and screenshot pastes both work reliably without duplicating
 * a single pasted bitmap across items/files (whose lastModified timestamps often differ by 1ms)
 * or across multi-format Windows clipboard mirrors (e.g. image.png + image.bmp).
 */
export function extractClipboardImageFiles<T extends ImageFileLike>(
  clipboardData: ClipboardDataLike<T> | null | undefined
): T[] {
  if (!clipboardData) return []
  const out: T[] = []
  const seen = new Set<string>()
  let genericImageIndex = -1
  let genericImagePriority = -1

  const pushUnique = (file: T | null | undefined) => {
    if (!file || !isAcceptedImageFile(file)) return
    if (typeof file.size === 'number' && file.size <= 0) return
    const key = buildClipboardFileKey(file)
    if (seen.has(key)) return
    seen.add(key)

    // When Windows clipboard exposes a single pasted bitmap under multiple generic aliases
    // (e.g. image.png + image.bmp, or image.png in items + image.png in files with slightly
    // different encoding/size), keep only the single highest-priority raster representation.
    if (isGenericClipboardImageName(file.name)) {
      const priority = getClipboardMimePriority(normalizeImageMime(file))
      if (genericImageIndex >= 0) {
        if (priority > genericImagePriority) {
          out[genericImageIndex] = file
          genericImagePriority = priority
        }
        return
      }
      genericImageIndex = out.length
      genericImagePriority = priority
    }

    out.push(file)
  }

  for (const item of toArrayLike(clipboardData.items)) {
    if (item.kind && item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) pushUnique(file)
  }
  for (const file of toArrayLike(clipboardData.files)) {
    pushUnique(file)
  }
  return out
}

export function validateImageAttachments<T extends ImageFileLike>(
  files: readonly T[],
  maxBytes = MAX_IMAGE_ATTACHMENT_BYTES
): ImageAttachmentValidationResult<T> {
  const accepted: T[] = []
  const oversized: T[] = []
  const unsupported: T[] = []
  for (const file of files) {
    if (!isAcceptedImageFile(file)) {
      unsupported.push(file)
      continue
    }
    if (file.size > maxBytes) {
      oversized.push(file)
      continue
    }
    accepted.push(file)
  }
  return { accepted, oversized, unsupported }
}

/**
 * Restores failed-send attachments and their preview URLs together so rollback never loses
 * thumbnail or Lightbox previews.
 */
export function mergeRestoredAttachmentsAndPreviews(
  currentFilesBySession: Record<string, StagedAttachment[]>,
  currentPreviewUrls: Record<string, string>,
  sessionId: string,
  restoredAttachments: readonly StagedAttachment[],
  previewSnapshot: Record<string, string>
): {
  filesBySession: Record<string, StagedAttachment[]>
  previewUrls: Record<string, string>
} {
  const existing = currentFilesBySession[sessionId] ?? []
  const existingIds = new Set(existing.map((a) => a.id))
  const toPrepend = restoredAttachments.filter((a) => !existingIds.has(a.id))
  const nextFilesBySession: Record<string, StagedAttachment[]> =
    toPrepend.length > 0
      ? {
          ...currentFilesBySession,
          [sessionId]: [...toPrepend, ...existing]
        }
      : currentFilesBySession

  let previewChanged = false
  const nextPreviewUrls: Record<string, string> = { ...currentPreviewUrls }
  for (const att of restoredAttachments) {
    const snap = previewSnapshot[att.id]
    if (snap && nextPreviewUrls[att.id] !== snap) {
      nextPreviewUrls[att.id] = snap
      previewChanged = true
    }
  }

  return {
    filesBySession: nextFilesBySession,
    previewUrls: previewChanged ? nextPreviewUrls : currentPreviewUrls
  }
}

/**
 * Clones historical message attachments with fresh client-side IDs for composer refill,
 * preserving absPath, fileName, mimeType, and size without colliding with in-flight IDs.
 */
export function cloneReusedAttachments(
  attachments: readonly StagedAttachment[] | undefined,
  nonce = String(Date.now())
): StagedAttachment[] {
  if (!attachments || attachments.length === 0) return []
  return attachments.map((att, idx) => ({
    ...att,
    id: `reused-${nonce}-${idx}-${att.id.slice(0, 8)}`
  }))
}

/**
 * Replaces a session's composer attachments and preview URLs atomically while pruning
 * preview entries no longer referenced by any session or protected submission.
 */
export function replaceSessionAttachmentsAndPreviews(
  currentFilesBySession: Record<string, StagedAttachment[]>,
  currentPreviewUrls: Record<string, string>,
  sessionId: string,
  nextAttachments: readonly StagedAttachment[],
  nextPreviewMap: Record<string, string>,
  protectedIds?: ReadonlySet<string>
): {
  filesBySession: Record<string, StagedAttachment[]>
  previewUrls: Record<string, string>
} {
  const nextList = [...nextAttachments]
  const nextFilesBySession: Record<string, StagedAttachment[]> = {
    ...currentFilesBySession,
    [sessionId]: nextList
  }
  const mergedPreviews: Record<string, string> = { ...currentPreviewUrls }
  for (const att of nextList) {
    const url = nextPreviewMap[att.id]
    if (url) {
      mergedPreviews[att.id] = url
    }
  }
  const prunedPreviews = pruneOrphanPreviewUrls(mergedPreviews, nextFilesBySession, protectedIds)
  return {
    filesBySession: nextFilesBySession,
    previewUrls: prunedPreviews
  }
}

export interface AnnotatedAttachmentOrigin {
  readonly original: StagedAttachment
  readonly originalPreviewUrl: string
  readonly ops: readonly AnnotationOp[]
}

/**
 * Drops annotated-origin mappings whose attachment IDs are no longer present in
 * any session's staged list or protected in-flight submission set.
 */
export function pruneAnnotatedOrigins(
  originsById: Record<string, AnnotatedAttachmentOrigin>,
  filesBySession: Record<string, StagedAttachment[]>,
  protectedIds?: ReadonlySet<string>
): Record<string, AnnotatedAttachmentOrigin> {
  const keys = Object.keys(originsById)
  if (keys.length === 0) return originsById

  const activeIds = new Set<string>()
  for (const list of Object.values(filesBySession)) {
    for (const att of list) {
      activeIds.add(att.id)
    }
  }
  if (protectedIds) {
    for (const id of protectedIds) {
      activeIds.add(id)
    }
  }

  let changed = false
  const next: Record<string, AnnotatedAttachmentOrigin> = {}
  for (const id of keys) {
    if (activeIds.has(id)) {
      next[id] = originsById[id]!
    } else {
      changed = true
    }
  }
  return changed ? next : originsById
}

/**
 * Replaces a single staged attachment in-place (preserving list order) with a
 * newly staged annotated image, recording or updating the original image + vector
 * command snapshot so repeated edits stay lossless and one-click restore works.
 */
export function replaceSingleAttachmentInPlace(
  currentFilesBySession: Record<string, StagedAttachment[]>,
  currentPreviewUrls: Record<string, string>,
  currentOriginsById: Record<string, AnnotatedAttachmentOrigin>,
  sessionId: string,
  oldAttachmentId: string,
  nextAttachment: StagedAttachment,
  nextPreviewUrl: string,
  ops: readonly AnnotationOp[],
  protectedIds?: ReadonlySet<string>
): {
  replaced: boolean
  filesBySession: Record<string, StagedAttachment[]>
  previewUrls: Record<string, string>
  annotatedOriginById: Record<string, AnnotatedAttachmentOrigin>
} {
  const currentList = currentFilesBySession[sessionId] ?? []
  const targetIdx = currentList.findIndex((item) => item.id === oldAttachmentId)
  if (targetIdx < 0) {
    return {
      replaced: false,
      filesBySession: currentFilesBySession,
      previewUrls: currentPreviewUrls,
      annotatedOriginById: currentOriginsById
    }
  }

  const oldAttachment = currentList[targetIdx]!
  const nextList = [...currentList]
  nextList[targetIdx] = nextAttachment
  const nextFilesBySession: Record<string, StagedAttachment[]> = {
    ...currentFilesBySession,
    [sessionId]: nextList
  }

  const mergedPreviews: Record<string, string> = {
    ...currentPreviewUrls,
    [nextAttachment.id]: nextPreviewUrl
  }
  const nextPreviewUrls = pruneOrphanPreviewUrls(mergedPreviews, nextFilesBySession, protectedIds)

  const existingOrigin = currentOriginsById[oldAttachmentId]
  const nextOrigin: AnnotatedAttachmentOrigin = existingOrigin
    ? {
        original: existingOrigin.original,
        originalPreviewUrl: existingOrigin.originalPreviewUrl,
        ops: cloneAnnotationOps(ops)
      }
    : {
        original: oldAttachment,
        originalPreviewUrl: currentPreviewUrls[oldAttachmentId] ?? '',
        ops: cloneAnnotationOps(ops)
      }

  const mergedOrigins: Record<string, AnnotatedAttachmentOrigin> = { ...currentOriginsById }
  if (oldAttachmentId !== nextAttachment.id) {
    delete mergedOrigins[oldAttachmentId]
  }
  mergedOrigins[nextAttachment.id] = nextOrigin

  const nextOriginsById = pruneAnnotatedOrigins(mergedOrigins, nextFilesBySession, protectedIds)

  return {
    replaced: true,
    filesBySession: nextFilesBySession,
    previewUrls: nextPreviewUrls,
    annotatedOriginById: nextOriginsById
  }
}

/**
 * Restores an annotated attachment back to its original StagedAttachment and
 * preview URL in-place without triggering any extra IPC or touching disk files.
 */
export function restoreOriginalAttachmentInPlace(
  currentFilesBySession: Record<string, StagedAttachment[]>,
  currentPreviewUrls: Record<string, string>,
  currentOriginsById: Record<string, AnnotatedAttachmentOrigin>,
  sessionId: string,
  annotatedAttachmentId: string,
  protectedIds?: ReadonlySet<string>
): {
  restored: boolean
  restoredAttachment: StagedAttachment | null
  filesBySession: Record<string, StagedAttachment[]>
  previewUrls: Record<string, string>
  annotatedOriginById: Record<string, AnnotatedAttachmentOrigin>
} {
  const origin = currentOriginsById[annotatedAttachmentId]
  if (!origin) {
    return {
      restored: false,
      restoredAttachment: null,
      filesBySession: currentFilesBySession,
      previewUrls: currentPreviewUrls,
      annotatedOriginById: currentOriginsById
    }
  }

  const currentList = currentFilesBySession[sessionId] ?? []
  const targetIdx = currentList.findIndex((item) => item.id === annotatedAttachmentId)
  if (targetIdx < 0) {
    return {
      restored: false,
      restoredAttachment: null,
      filesBySession: currentFilesBySession,
      previewUrls: currentPreviewUrls,
      annotatedOriginById: currentOriginsById
    }
  }

  const nextList = [...currentList]
  nextList[targetIdx] = origin.original
  const nextFilesBySession: Record<string, StagedAttachment[]> = {
    ...currentFilesBySession,
    [sessionId]: nextList
  }

  const mergedPreviews: Record<string, string> = { ...currentPreviewUrls }
  if (origin.originalPreviewUrl) {
    mergedPreviews[origin.original.id] = origin.originalPreviewUrl
  }
  const nextPreviewUrls = pruneOrphanPreviewUrls(mergedPreviews, nextFilesBySession, protectedIds)

  const mergedOrigins: Record<string, AnnotatedAttachmentOrigin> = { ...currentOriginsById }
  delete mergedOrigins[annotatedAttachmentId]
  const nextOriginsById = pruneAnnotatedOrigins(mergedOrigins, nextFilesBySession, protectedIds)

  return {
    restored: true,
    restoredAttachment: origin.original,
    filesBySession: nextFilesBySession,
    previewUrls: nextPreviewUrls,
    annotatedOriginById: nextOriginsById
  }
}

export interface EditResendTargetStats {
  targetIndex: number
  totalClearedCount: number
  followingCount: number
}

export interface EditResendOptimisticFallback {
  content: string
  userMessageOrdinal: number
}

/**
 * Resolves the target user message ID for edit-resend, upgrading an optimistic
 * user message ID to its persisted counterpart after abortTurn + loadSession.
 */
export function resolveEditResendTargetMessageId(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'content'>[],
  messageId: string | null | undefined,
  optimisticPrefix: string,
  fallback?: EditResendOptimisticFallback | null
): string | null {
  if (!messageId) return null
  const direct = messages.find((m) => m.id === messageId && m.role === 'user')
  if (direct) return direct.id
  if (!messageId.startsWith(optimisticPrefix) || !fallback) return null

  const userMessages = messages.filter((m) => m.role === 'user')
  const byOrdinal = userMessages[fallback.userMessageOrdinal]
  if (
    byOrdinal &&
    !byOrdinal.id.startsWith(optimisticPrefix) &&
    byOrdinal.content === fallback.content
  ) {
    return byOrdinal.id
  }
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const candidate = userMessages[i]!
    if (!candidate.id.startsWith(optimisticPrefix) && candidate.content === fallback.content) {
      return candidate.id
    }
  }
  return null
}

/**
 * Calculates how many messages in the session history will be cleared when editing and
 * resending from the given user message ID.
 */
export function countMessagesClearedByEditResend(
  messages: readonly Pick<ChatMessage, 'id' | 'role'>[],
  messageId: string | null | undefined
): EditResendTargetStats | null {
  if (!messageId) return null
  const targetIndex = messages.findIndex((m) => m.id === messageId)
  if (targetIndex < 0) return null
  const target = messages[targetIndex]
  if (!target || target.role !== 'user') return null
  const totalClearedCount = messages.length - targetIndex
  return {
    targetIndex,
    totalClearedCount,
    followingCount: Math.max(0, totalClearedCount - 1)
  }
}

export const DEFAULT_SWITCH_CONTINUATION_PROMPT =
  '请先阅读上述跨引擎交接上下文并核对当前工作区状态，然后继续推进原会话未完成的任务。'

export interface PersistedDraftEntry {
  text: string
  updatedAt: number
}

export type PersistedDraftMap = Record<string, PersistedDraftEntry>

export type StorageLike = BrowserStorageLike

let draftStorageEpoch = 0
let activeHostStorageNamespace = ''
const draftClearListeners = new Set<() => void>()
const hostNamespaceChangeListeners = new Set<(nextNamespace: string, prevNamespace: string) => void>()

export function getActiveHostStorageNamespace(): string {
  return activeHostStorageNamespace
}

export function resolveHostScopedStorageKey(
  baseKey: string,
  namespace: string = activeHostStorageNamespace
): string {
  const clean = namespace.trim()
  if (!clean || clean === 'local') return baseKey
  return `${baseKey}::${clean}`
}

export function setActiveHostStorageNamespace(nextNamespace: string | null | undefined): string {
  const normalized = (nextNamespace ?? '').trim()
  const canonical = normalized === 'local' ? '' : normalized
  if (canonical === activeHostStorageNamespace) {
    return activeHostStorageNamespace
  }
  const prev = activeHostStorageNamespace
  activeHostStorageNamespace = canonical
  for (const listener of [...hostNamespaceChangeListeners]) {
    try {
      listener(canonical, prev)
    } catch {
      // Isolate listener errors
    }
  }
  return activeHostStorageNamespace
}

export function subscribeHostStorageNamespaceChange(
  listener: (nextNamespace: string, prevNamespace: string) => void
): () => void {
  hostNamespaceChangeListeners.add(listener)
  return () => {
    hostNamespaceChangeListeners.delete(listener)
  }
}

export function getDraftStorageEpoch(): number {
  return draftStorageEpoch
}

export function subscribeDraftClear(listener: () => void): () => void {
  draftClearListeners.add(listener)
  return () => {
    draftClearListeners.delete(listener)
  }
}

export function shouldFlushPersistedDrafts(
  instanceEpoch: number,
  currentEpoch: number,
  dirty: boolean
): boolean {
  return dirty && instanceEpoch === currentEpoch
}

export const PERSISTED_BUSINESS_STORAGE_KEYS = [
  DRAFT_STORAGE_KEY,
  FOLLOW_UP_QUEUE_STORAGE_KEY,
  PROMPT_STASH_STORAGE_KEY,
  SIDE_CHAT_THREADS_STORAGE_KEY,
  DIFF_REVIEW_COMMENTS_STORAGE_KEY
] as const

/**
 * Clears all persisted composer drafts and business UI caches (follow-up queues,
 * prompt stashes, side-chat bindings, diff review comments) from storage and advances
 * the draft epoch so any pending debounced writes or unmounting instances cannot
 * re-persist stale business data (enforcing zero business-data residue on sign-out).
 */
export function clearPersistedDrafts(customStorage?: StorageLike | null): number {
  draftStorageEpoch += 1
  const storage = resolveBrowserStorage(customStorage)
  if (storage) {
    const keysToRemove = new Set<string>()
    for (const baseKey of PERSISTED_BUSINESS_STORAGE_KEYS) {
      keysToRemove.add(baseKey)
      keysToRemove.add(resolveHostScopedStorageKey(baseKey))
    }
    const enumerable = storage as StorageLike & { length?: number; key?: (index: number) => string | null }
    if (typeof enumerable.length === 'number' && typeof enumerable.key === 'function') {
      try {
        for (let i = 0; i < enumerable.length; i += 1) {
          const k = enumerable.key(i)
          if (!k) continue
          if (
            PERSISTED_BUSINESS_STORAGE_KEYS.some(
              (baseKey) => k === baseKey || k.startsWith(`${baseKey}::`)
            )
          ) {
            keysToRemove.add(k)
          }
        }
      } catch {
        // Ignore storage enumeration errors
      }
    }
    for (const key of keysToRemove) {
      try {
        if (typeof storage.removeItem === 'function') {
          storage.removeItem(key)
        } else {
          storage.setItem(key, '{}')
        }
      } catch {
        // Ignore quota or private-mode storage errors
      }
    }
  }
  for (const listener of [...draftClearListeners]) {
    try {
      listener()
    } catch {
      // Isolate listener errors
    }
  }
  return draftStorageEpoch
}

/**
 * Safely reads persisted per-session drafts from localStorage.
 * Corrupt JSON or invalid entries are silently ignored.
 */
export function readPersistedDrafts(
  customStorage?: StorageLike | null,
  hostNamespace?: string
): PersistedDraftMap {
  const storage = resolveBrowserStorage(customStorage)
  if (!storage) return {}
  try {
    const raw = storage.getItem(resolveHostScopedStorageKey(DRAFT_STORAGE_KEY, hostNamespace))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: PersistedDraftMap = {}
    for (const [sessionId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId || !entry || typeof entry !== 'object') continue
      const candidate = entry as { text?: unknown; updatedAt?: unknown }
      if (typeof candidate.text === 'string' && candidate.text.length > 0) {
        const updatedAt =
          typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
            ? candidate.updatedAt
            : 0
        result[sessionId] = { text: candidate.text, updatedAt }
      }
    }
    return enforceDraftLruLimit(result, MAX_PERSISTED_DRAFTS)
  } catch {
    return {}
  }
}

export function enforceDraftLruLimit(
  map: PersistedDraftMap,
  maxEntries = MAX_PERSISTED_DRAFTS
): PersistedDraftMap {
  const entries = Object.entries(map).filter(([, value]) => value.text.length > 0)
  if (entries.length <= maxEntries) {
    return Object.fromEntries(entries)
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  return Object.fromEntries(entries.slice(0, maxEntries))
}

/**
 * Inserts, updates, or removes a session draft while enforcing strict LRU capping.
 */
export function upsertPersistedDraft(
  current: PersistedDraftMap,
  sessionId: string,
  text: string,
  now = Date.now(),
  maxEntries = MAX_PERSISTED_DRAFTS
): PersistedDraftMap {
  if (!sessionId) return current
  const next: PersistedDraftMap = { ...current }
  if (!text) {
    if (!(sessionId in next)) return current
    delete next[sessionId]
    return next
  }
  next[sessionId] = { text, updatedAt: now }
  return enforceDraftLruLimit(next, maxEntries)
}

export function writePersistedDrafts(
  map: PersistedDraftMap,
  customStorage?: StorageLike | null,
  hostNamespace?: string
): void {
  const storage = resolveBrowserStorage(customStorage)
  if (!storage) return
  try {
    const pruned = enforceDraftLruLimit(map, MAX_PERSISTED_DRAFTS)
    storage.setItem(
      resolveHostScopedStorageKey(DRAFT_STORAGE_KEY, hostNamespace),
      JSON.stringify(pruned)
    )
  } catch {
    // Ignore quota or private-mode storage errors
  }
}

export function toDraftTextRecord(map: PersistedDraftMap): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [sessionId, entry] of Object.entries(map)) {
    if (entry.text) out[sessionId] = entry.text
  }
  return out
}

/**
 * Removes base64 preview URLs that are no longer referenced by any staged attachment
 * across all sessions, preventing unbounded memory growth.
 */
export function pruneOrphanPreviewUrls(
  previewUrls: Record<string, string>,
  filesBySession: Record<string, StagedAttachment[]>,
  protectedIds?: ReadonlySet<string>
): Record<string, string> {
  const keys = Object.keys(previewUrls)
  if (keys.length === 0) return previewUrls

  const activeIds = new Set<string>()
  for (const list of Object.values(filesBySession)) {
    for (const att of list) {
      activeIds.add(att.id)
    }
  }
  if (protectedIds) {
    for (const id of protectedIds) {
      activeIds.add(id)
    }
  }

  let changed = false
  const next: Record<string, string> = {}
  for (const id of keys) {
    if (activeIds.has(id)) {
      next[id] = previewUrls[id]
    } else {
      changed = true
    }
  }
  return changed ? next : previewUrls
}

const EXTENSIONLESS_FILE_NAMES = new Set([
  'dockerfile',
  'makefile',
  'gnumakefile',
  'readme',
  'license',
  'licence',
  'changelog',
  'changes',
  'contributing',
  'codeowners',
  'authors',
  'notice',
  'procfile',
  'gemfile',
  'rakefile',
  'vagrantfile',
  'brewfile',
  'justfile',
  'taskfile',
  'jenkinsfile',
  'cmakelists',
  'containerfile',
  'podfile',
  'fastfile',
  'appfile',
  'cartfile',
  'berksfile',
  'capfile',
  'guardfile',
  'flake',
  'owners'
])

function isLikelyFileToken(raw: string): boolean {
  if (!raw || raw === '.' || raw === '..') return false
  if (raw.includes('/') || raw.includes('\\')) {
    const normalized = raw.replace(/\\/g, '/')
    return !normalized.startsWith('/') && !normalized.endsWith('/')
  }
  // Dotfiles like .gitignore, .editorconfig, .npmrc
  if (raw.startsWith('.') && raw.length > 1 && /^[.][a-zA-Z0-9._-]+$/.test(raw)) {
    return true
  }
  // Standard filename.ext
  if (/^[^\s@/\\]+\.[a-zA-Z0-9_-]+$/.test(raw)) {
    return true
  }
  // Known extensionless files (Dockerfile, Makefile, README, LICENSE, etc.)
  return EXTENSIONLESS_FILE_NAMES.has(raw.toLowerCase())
}

/**
 * Extracts referenced workspace file tokens (@path/to/file, @file.ts, @Dockerfile, @Makefile, @README, @.gitignore).
 * Normalizes Windows backslashes to forward slashes before deduplicating.
 */
export function extractReferencedFiles(text: string): string[] {
  const matches = text.matchAll(/(?:^|[\s,，、;；(（[【])@([^\s@,，、;；)）\]】]+)/g)
  const seen = new Set<string>()
  for (const m of matches) {
    const raw = m[1]?.replace(/[),.;:!?，。、；：！？]+$/, '')
    if (raw && isLikelyFileToken(raw)) {
      seen.add(raw.replace(/\\/g, '/'))
    }
  }
  return [...seen].slice(0, 8)
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Removes all occurrences of @relPath (matching both / and \ path separators) from prompt text
 * without clobbering unrelated indentation spaces on other lines.
 */
export function removeReferencedFileFromText(text: string, relPath: string): string {
  if (!text || !relPath) return text
  const normalized = relPath.replace(/\\/g, '/')
  const tokenPattern = normalized
    .split('/')
    .map((seg) => escapeRegExp(seg))
    .join('[/\\\\]')
  const re = new RegExp(
    `(^|[\\s,，、;；(（[【])@${tokenPattern}(?=[),.;:!?，。、；：！？]*(?:\\s|$|[\\s,，、;；)）\\]】]))([ \\t]?)`,
    'g'
  )
  return text.replace(re, (_match, prefix: string, trailingSpace: string) => {
    if (prefix === '' || prefix === '\n' || prefix === '\r') {
      return prefix
    }
    if (prefix === ' ' || prefix === '\t') {
      return trailingSpace ? prefix : ''
    }
    return prefix
  })
}

/**
 * Removes only the [start, end] slash command token (plus at most one immediately following
 * horizontal space) so any trailing user prompt text after the slash token is preserved.
 */
export function removeSlashTokenFromText(text: string, start: number, end: number): string {
  const safeStart = Math.max(0, Math.min(start, text.length))
  const safeEnd = Math.max(safeStart, Math.min(end, text.length))
  const before = text.slice(0, safeStart)
  let after = text.slice(safeEnd)
  if (after.startsWith(' ') || after.startsWith('\t')) {
    after = after.slice(1)
  }
  const combined = before + after
  return before.trim().length === 0 ? combined.replace(/^[ \t]+/, '') : combined
}

/**
 * Merges persisted user-message history seeds with in-session local history, removing consecutive
 * duplicates and capping to maxEntries.
 */
export function mergeSeededPromptHistory(
  seeded: readonly string[],
  local: readonly string[],
  maxEntries = MAX_PROMPT_HISTORY
): string[] {
  const merged: string[] = []
  const push = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    if (merged[merged.length - 1] === trimmed) return
    merged.push(trimmed)
  }
  for (const item of seeded) push(item)
  for (const item of local) push(item)
  return merged.slice(-maxEntries)
}

export function isCaretOnFirstLine(text: string, caret: number): boolean {
  const clamped = Math.max(0, Math.min(caret, text.length))
  return text.slice(0, clamped).indexOf('\n') === -1
}

export function isCaretOnLastLine(text: string, caret: number): boolean {
  const clamped = Math.max(0, Math.min(caret, text.length))
  return text.indexOf('\n', clamped) === -1
}

export interface HistoryNavStepInput {
  direction: 'up' | 'down'
  value: string
  caret: number
  selectionEnd: number
  history: readonly string[]
  historyIdx: number
  savedDraft: string
  browsingUnedited: boolean
}

export interface HistoryNavStepResult {
  handled: boolean
  nextValue: string
  nextHistoryIdx: number
  nextSavedDraft: string
  nextBrowsingUnedited: boolean
  nextCaret: number
}

/**
 * Resolves ArrowUp / ArrowDown prompt history navigation, allowing smooth consecutive paging
 * across multi-line entries when browsing unedited history or when the caret sits on the
 * boundary line (first line for ArrowUp, last line for ArrowDown).
 */
export function resolveHistoryNavigation(input: HistoryNavStepInput): HistoryNavStepResult {
  const {
    direction,
    value,
    caret,
    selectionEnd,
    history,
    historyIdx,
    savedDraft,
    browsingUnedited
  } = input
  const noop: HistoryNavStepResult = {
    handled: false,
    nextValue: value,
    nextHistoryIdx: historyIdx,
    nextSavedDraft: savedDraft,
    nextBrowsingUnedited: browsingUnedited,
    nextCaret: caret
  }

  if (history.length === 0 || caret !== selectionEnd) {
    return noop
  }

  if (direction === 'up') {
    const canStepUp =
      historyIdx < 0
        ? value.length === 0
        : browsingUnedited || isCaretOnFirstLine(value, caret)
    if (!canStepUp) return noop

    const nextSaved = historyIdx < 0 ? value : savedDraft
    const nextIdx = historyIdx < 0 ? history.length - 1 : Math.max(0, historyIdx - 1)
    const nextVal = history[nextIdx] ?? ''
    return {
      handled: true,
      nextValue: nextVal,
      nextHistoryIdx: nextIdx,
      nextSavedDraft: nextSaved,
      nextBrowsingUnedited: true,
      nextCaret: nextVal.length
    }
  }

  // direction === 'down'
  if (historyIdx < 0) return noop
  const canStepDown = browsingUnedited || isCaretOnLastLine(value, caret)
  if (!canStepDown) return noop

  if (historyIdx < history.length - 1) {
    const nextIdx = historyIdx + 1
    const nextVal = history[nextIdx] ?? ''
    return {
      handled: true,
      nextValue: nextVal,
      nextHistoryIdx: nextIdx,
      nextSavedDraft: savedDraft,
      nextBrowsingUnedited: true,
      nextCaret: nextVal.length
    }
  }

  return {
    handled: true,
    nextValue: savedDraft,
    nextHistoryIdx: -1,
    nextSavedDraft: savedDraft,
    nextBrowsingUnedited: false,
    nextCaret: savedDraft.length
  }
}

/**
 * Finds the first non-disabled item index for keyboard-navigable menus; returns -1 if none.
 */
export function findFirstEnabledIndex<T extends { disabled?: boolean }>(items: readonly T[]): number {
  return items.findIndex((item) => !item.disabled)
}

/**
 * Circularly advances to the next non-disabled item index; returns -1 if all items are disabled.
 */
export function findNextEnabledIndex<T extends { disabled?: boolean }>(
  items: readonly T[],
  currentIndex: number,
  direction: 1 | -1
): number {
  const len = items.length
  if (len === 0) return -1
  const start = currentIndex < 0 || currentIndex >= len ? (direction === 1 ? -1 : 0) : currentIndex
  for (let step = 1; step <= len; step++) {
    const idx = (start + direction * step + len * 2) % len
    if (!items[idx]?.disabled) return idx
  }
  return -1
}

export function formatHandoffBytes(size: number): string {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}

export type SwitchModelMode = 'default' | 'preset' | 'custom'

/**
 * Keeps SwitchEngineModal in 'custom' mode when the user clears the custom model input
 * so the text field never unmounts mid-edit. Returning to 'default' only happens via explicit <select>.
 */
export function resolveSwitchModelModeAfterInput(
  currentMode: SwitchModelMode,
  nextInputValue: string
): SwitchModelMode {
  if (currentMode === 'custom') return 'custom'
  return nextInputValue.trim() ? 'custom' : currentMode
}

export function resolveAdjacentHandoffFile<T extends { fileName: string }>(
  files: readonly T[],
  currentFileName: string | null | undefined,
  delta: -1 | 1
): { currentIndex: number; target: T | null } {
  if (!currentFileName || files.length === 0) {
    return { currentIndex: -1, target: null }
  }
  const idx = files.findIndex((f) => f.fileName === currentFileName)
  if (idx < 0) return { currentIndex: -1, target: null }
  if (files.length <= 1) return { currentIndex: idx, target: null }
  const nextIdx = (idx + delta + files.length) % files.length
  return { currentIndex: idx, target: files[nextIdx] ?? null }
}

export interface LocalFileReferenceItem<T extends ImageFileLike = ImageFileLike> {
  file: T
  absPath: string
  relPath: string | null
  referenceText: string
  isInsideProject: boolean
  isOversized: boolean
}

export interface PartitionComposerFilesResult<T extends ImageFileLike> {
  imageFiles: T[]
  oversizedImages: T[]
  fileReferences: LocalFileReferenceItem<T>[]
  unresolvedNonImages: T[]
}

const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:\//
const AT_TOKEN_FORBIDDEN_RE = /[\s@,，、;；()（）[\]【】]/

/**
 * Formats a non-image local file path into a canonical workspace `@relPath` reference
 * (when inside the active project root without whitespace/delimiters) or a portable
 * `[Attached file: name at absPath]` reference otherwise.
 */
export function formatLocalFileReference(
  absPath: string,
  fileName: string,
  projectRootPath?: string | null
): { referenceText: string; relPath: string | null; isInsideProject: boolean } {
  const cleanedAbs = absPath.replace(/[\r\n]+/g, '').trim()
  const normAbs = cleanedAbs.replace(/\\/g, '/')
  const baseName =
    (fileName || normAbs.split('/').pop() || 'file').replace(/[\r\n\]]+/g, ' ').trim() || 'file'

  let relPath: string | null = null
  let isInsideProject = false

  const rawRoot = (projectRootPath ?? '').replace(/[\r\n]+/g, '').trim()
  if (rawRoot) {
    const normRoot = rawRoot.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normRoot) {
      const caseInsensitive =
        WINDOWS_DRIVE_PREFIX_RE.test(normRoot) || WINDOWS_DRIVE_PREFIX_RE.test(normAbs)
      const cmpAbs = caseInsensitive ? normAbs.toLowerCase() : normAbs
      const cmpRoot = caseInsensitive ? normRoot.toLowerCase() : normRoot
      if (cmpAbs.startsWith(`${cmpRoot}/`)) {
        const candidate = normAbs.slice(normRoot.length + 1).replace(/^\/+/, '')
        const segments = candidate.split('/')
        if (candidate && !segments.some((seg) => seg === '..' || seg === '.')) {
          relPath = candidate
          isInsideProject = true
        }
      }
    }
  }

  if (isInsideProject && relPath && !AT_TOKEN_FORBIDDEN_RE.test(relPath)) {
    return {
      referenceText: `@${relPath}`,
      relPath,
      isInsideProject: true
    }
  }

  const safeAbs = cleanedAbs.replace(/\]/g, '')
  return {
    referenceText: `[Attached file: ${baseName} at ${safeAbs}]`,
    relPath,
    isInsideProject
  }
}

/**
 * Appends canonical local file path references to the composer draft without duplicating
 * references already present in the text.
 */
export function appendFileReferencesToDraft(draft: string, references: readonly string[]): string {
  const uniqueNew: string[] = []
  const seen = new Set<string>()
  for (const raw of references) {
    const ref = raw.trim()
    if (!ref || seen.has(ref)) continue
    seen.add(ref)
    if (draft.includes(ref)) continue
    uniqueNew.push(ref)
  }
  if (uniqueNew.length === 0) return draft
  const joined = uniqueNew.join(' ')
  if (!draft) return `${joined} `
  return /\s$/.test(draft) ? `${draft}${joined} ` : `${draft} ${joined} `
}

/**
 * Classifies dropped or picked local files for PromptComposer:
 * - Raster images <= 20MB stay in `imageFiles` (direct staging).
 * - Raster images > 20MB stay in `oversizedImages` (preserving the strict 20MB image limit).
 * - Non-image files (including oversized logs/CSVs/archives) degrade automatically to canonical
 *   path references when a local path is resolvable, instead of failing with a rejection error.
 */
export function partitionComposerIncomingFiles<T extends ImageFileLike>(
  files: readonly T[],
  opts?: {
    projectRootPath?: string | null
    maxImageBytes?: number
    getPathForFile?: ((file: T) => string | null | undefined) | null
  }
): PartitionComposerFilesResult<T> {
  const maxImageBytes = opts?.maxImageBytes ?? MAX_IMAGE_ATTACHMENT_BYTES
  const imageFiles: T[] = []
  const oversizedImages: T[] = []
  const fileReferences: LocalFileReferenceItem<T>[] = []
  const unresolvedNonImages: T[] = []

  for (const file of files) {
    if (isAcceptedImageFile(file)) {
      if (file.size > maxImageBytes) {
        oversizedImages.push(file)
      } else {
        imageFiles.push(file)
      }
      continue
    }

    const bridgedPath = opts?.getPathForFile?.(file)?.trim()
    const legacyPath = (file as T & { path?: string }).path?.trim()
    const absPath = bridgedPath || legacyPath || ''

    if (!absPath) {
      unresolvedNonImages.push(file)
      continue
    }

    const formatted = formatLocalFileReference(absPath, file.name, opts?.projectRootPath)
    fileReferences.push({
      file,
      absPath,
      relPath: formatted.relPath,
      referenceText: formatted.referenceText,
      isInsideProject: formatted.isInsideProject,
      isOversized: file.size > maxImageBytes
    })
  }

  return {
    imageFiles,
    oversizedImages,
    fileReferences,
    unresolvedNonImages
  }
}

export interface PendingNextTurnModelState {
  runningModel: string | null
  nextModel: string | null
}

/**
 * Tracks whether a model change made while a turn is actively streaming is pending
 * for the next turn. Switching back to the currently running model clears the pending state.
 */
export function computeNextTurnModelSwitchState(input: {
  isSending: boolean
  currentModel: string | null
  nextModel: string | null
  existingPending?: PendingNextTurnModelState | null
}): {
  changed: boolean
  pending: PendingNextTurnModelState | null
  shouldNotifyNextTurn: boolean
} {
  if (input.currentModel === input.nextModel) {
    return {
      changed: false,
      pending: input.existingPending ?? null,
      shouldNotifyNextTurn: false
    }
  }
  if (!input.isSending) {
    return {
      changed: true,
      pending: null,
      shouldNotifyNextTurn: false
    }
  }
  const runningModel = input.existingPending
    ? input.existingPending.runningModel
    : input.currentModel
  if (input.nextModel === runningModel) {
    return {
      changed: true,
      pending: null,
      shouldNotifyNextTurn: false
    }
  }
  return {
    changed: true,
    pending: {
      runningModel,
      nextModel: input.nextModel
    },
    shouldNotifyNextTurn: true
  }
}

export function formatMidTurnModelSwitchToast(targetModelLabel?: string | null): string {
  const clean = (targetModelLabel ?? '').trim()
  return clean
    ? `已切换模型，将在下一回合生效（${clean}）`
    : '已切换模型，将在下一回合生效'
}

export type ComposerEnterAction =
  | 'none'
  | 'alt-running-mode'
  | 'send-and-move-on'
  | 'modifier-submit'
  | 'plain-submit'

/**
 * Pure keyboard decision resolver for Enter chords in PromptComposer.
 * Guarantees `Ctrl+Shift+Enter` (Send & Move On) never collides with `Alt+Enter` (follow-up queue / steer / diff accept)
 * or plain `Shift+Enter` (newline).
 */
export function resolveComposerEnterAction(input: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing?: boolean
  sendOnEnter: boolean
}): ComposerEnterAction {
  if (input.key !== 'Enter' || input.isComposing) return 'none'
  const hasModifier = input.ctrlKey || input.metaKey

  if (input.altKey && !hasModifier && !input.shiftKey) {
    return 'alt-running-mode'
  }
  if (hasModifier && input.shiftKey && !input.altKey) {
    return 'send-and-move-on'
  }
  if (hasModifier && !input.shiftKey && !input.altKey) {
    return 'modifier-submit'
  }
  if (input.sendOnEnter && !hasModifier && !input.shiftKey && !input.altKey) {
    return 'plain-submit'
  }
  return 'none'
}

export interface ClipboardPasteDataLike<T extends ImageFileLike> extends ClipboardDataLike<T> {
  types?: ArrayLike<string> | Iterable<string> | null
  getData?: (format: string) => string
}

export type ComposerPasteActionKind = 'none' | 'plain-text' | 'images-only' | 'mixed'

export interface ComposerPasteDecision<T extends ImageFileLike> {
  kind: ComposerPasteActionKind
  preventDefault: boolean
  images: T[]
  plainText: string
}

const OFFICE_RICH_HTML_RE =
  /urn:schemas-microsoft-com:office|schemas-microsoft-com|Word\.Document|Excel\.Sheet|PowerPoint\.Slide|\bmso-|class=["']?Mso|data-sheets-|content=["'][^"']*(?:Microsoft|WPS)/i

function stripHtmlTagsToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isBareImageUrlText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || /\s/.test(trimmed)) return false
  return /^(?:https?:\/\/\S+|data:image\/\S+)$/i.test(trimmed)
}

/**
 * Classifies a composer textarea paste event to eliminate two classic rich-clipboard bugs:
 * 1. Word / Excel / WPS / rich-text editors on Windows/macOS attach a synthetic preview bitmap
 *    (`image.png` / `image.bmp`) alongside `text/plain` + `text/html` (without a real `<img>`).
 *    Previously calling `e.preventDefault()` swallowed the user's text and turned it into an image.
 *    We now prefer plain text paste (`kind: 'plain-text'`, `preventDefault: false`, `images: []`).
 * 2. Explicit mixed text + image paste (e.g., copying prose + `<img>` or text + named image files)
 *    previously called `e.preventDefault()`, discarding the text. We now return
 *    `kind: 'mixed'`, `preventDefault: false`, `images` so the textarea pastes the text natively
 *    while the composer simultaneously stages the image attachment(s).
 */
export function resolveComposerPasteAction<T extends ImageFileLike>(
  clipboardData: ClipboardPasteDataLike<T> | null | undefined
): ComposerPasteDecision<T> {
  if (!clipboardData) {
    return { kind: 'none', preventDefault: false, images: [], plainText: '' }
  }

  const images = extractClipboardImageFiles<T>(clipboardData)
  const plainText =
    typeof clipboardData.getData === 'function' ? clipboardData.getData('text/plain') || '' : ''
  const html =
    typeof clipboardData.getData === 'function' ? clipboardData.getData('text/html') || '' : ''
  const types = toArrayLike(clipboardData.types).map((t) => String(t).toLowerCase())

  if (images.length === 0) {
    return { kind: 'none', preventDefault: false, images: [], plainText }
  }

  const trimmedText = plainText.trim()
  if (!trimmedText) {
    return { kind: 'images-only', preventDefault: true, images, plainText: '' }
  }

  const hasExplicitHtmlImg = /<img\b/i.test(html)
  // Browser "Copy Image" sometimes puts the bare image URL in text/plain alongside <img src="...">
  if (images.length === 1 && hasExplicitHtmlImg && isBareImageUrlText(trimmedText)) {
    const htmlProse = stripHtmlTagsToText(html)
    if (!htmlProse) {
      return { kind: 'images-only', preventDefault: true, images, plainText: '' }
    }
  }

  const allGenericBitmaps = images.every((img) => isGenericClipboardImageName(img.name))
  const hasRichMarkup =
    html.trim().length > 0 || types.includes('text/html') || types.includes('text/rtf')
  const hasOfficeMarkup = OFFICE_RICH_HTML_RE.test(html)

  // Rich text / Office / Spreadsheet synthetic preview bitmap -> paste clean plain text only
  if (allGenericBitmaps && images.length === 1 && hasRichMarkup) {
    const isSyntheticOfficeTablePreview =
      hasOfficeMarkup && /<table\b/i.test(html) && !/<img\b[^>]*src=["']https?:/i.test(html)
    if (!hasExplicitHtmlImg || isSyntheticOfficeTablePreview) {
      return { kind: 'plain-text', preventDefault: false, images: [], plainText }
    }
  }

  // Explicit mixed text + image paste: let textarea insert text natively AND stage images
  return {
    kind: 'mixed',
    preventDefault: false,
    images,
    plainText
  }
}

export const COMPACT_AND_SEND_CONTEXT_RATIO = 0.7
export const COMPACT_AND_SEND_IDLE_MS = 30 * 60 * 1000

export interface CompactAndSendHint {
  recommended: boolean
  reason: 'high-context' | 'long-idle' | null
}

/**
 * Determines whether the composer should surface a prominent one-click "Compact & Send"
 * suggestion (when context usage >= 70% or the session has been idle for >= 30 minutes).
 */
export function shouldHighlightCompactAndSend(input: {
  contextRatio: number
  isContextStale?: boolean
  hasMessages: boolean
  lastActiveAt?: number | null
  now?: number
  contextThreshold?: number
  idleThresholdMs?: number
}): CompactAndSendHint {
  if (!input.hasMessages || input.isContextStale) {
    return { recommended: false, reason: null }
  }
  const ratioThreshold = input.contextThreshold ?? COMPACT_AND_SEND_CONTEXT_RATIO
  if (Number.isFinite(input.contextRatio) && input.contextRatio >= ratioThreshold) {
    return { recommended: true, reason: 'high-context' }
  }
  const idleMs = input.idleThresholdMs ?? COMPACT_AND_SEND_IDLE_MS
  const now = input.now ?? Date.now()
  if (
    typeof input.lastActiveAt === 'number' &&
    Number.isFinite(input.lastActiveAt) &&
    input.lastActiveAt > 0 &&
    now - input.lastActiveAt >= idleMs
  ) {
    return { recommended: true, reason: 'long-idle' }
  }
  return { recommended: false, reason: null }
}

export interface ExecuteCompactAndSendDeps {
  sessionId: string
  triggerCompact: (sessionId: string) => Promise<boolean>
  sendAfterCompact: () => Promise<boolean>
  onCompactFailed?: (sessionId: string) => void
}

export interface ExecuteCompactAndSendResult {
  status: 'sent' | 'compact-failed' | 'send-failed'
}

/**
 * Pure two-phase orchestrator for one-click "Compact & Send":
 * 1. Invokes the existing re-entrancy-guarded `/compact` flow without clearing draft/attachments.
 * 2. Only sends the pending draft & attachments if compaction succeeds; aborts on failure so
 *    draft text and attachments remain untouched.
 */
export async function executeCompactAndSend(
  deps: ExecuteCompactAndSendDeps
): Promise<ExecuteCompactAndSendResult> {
  let compacted = false
  try {
    compacted = await deps.triggerCompact(deps.sessionId)
  } catch {
    compacted = false
  }
  if (!compacted) {
    deps.onCompactFailed?.(deps.sessionId)
    return { status: 'compact-failed' }
  }
  const sent = await deps.sendAfterCompact()
  return { status: sent ? 'sent' : 'send-failed' }
}
