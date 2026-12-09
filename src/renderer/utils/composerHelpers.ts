import type { ChatMessage, StagedAttachment } from '@shared/types'

export const DRAFT_STORAGE_KEY = 'patchbay.composer.drafts.v1'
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
 * Returns true when a staged attachment chip already displays a visual thumbnail and its filename
 * is only a meaningless clipboard/paste placeholder (e.g. `image.png`, `image.webp`, `paste-123.png`).
 * Meaningful user-chosen filenames (e.g. `architecture.png`) remain visible.
 */
export function shouldHideAttachmentChipName(fileName: string, hasThumb: boolean): boolean {
  if (!hasThumb) return false
  const trimmed = (fileName || '').trim().toLowerCase()
  return isGenericClipboardImageName(trimmed) || /^paste-\d+(?:\.[a-z0-9]+)?$/.test(trimmed)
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

export interface EditResendTargetStats {
  targetIndex: number
  totalClearedCount: number
  followingCount: number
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

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

let draftStorageEpoch = 0
const draftClearListeners = new Set<() => void>()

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

/**
 * Clears all persisted composer drafts from storage and advances the draft epoch so
 * any pending debounced writes or unmounting `useSessionComposer` instances cannot
 * re-persist stale business drafts (enforcing zero business-data residue on sign-out).
 */
export function clearPersistedDrafts(customStorage?: StorageLike | null): number {
  draftStorageEpoch += 1
  const storage = resolveStorage(customStorage)
  if (storage) {
    try {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(DRAFT_STORAGE_KEY)
      } else {
        storage.setItem(DRAFT_STORAGE_KEY, '{}')
      }
    } catch {
      // Ignore quota or private-mode storage errors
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

function resolveStorage(custom?: StorageLike | null): StorageLike | null {
  if (custom !== undefined) return custom
  try {
    const g = globalThis as { window?: { localStorage?: StorageLike } }
    if (g.window?.localStorage) {
      return g.window.localStorage
    }
  } catch {
    return null
  }
  return null
}

/**
 * Safely reads persisted per-session drafts from localStorage.
 * Corrupt JSON or invalid entries are silently ignored.
 */
export function readPersistedDrafts(customStorage?: StorageLike | null): PersistedDraftMap {
  const storage = resolveStorage(customStorage)
  if (!storage) return {}
  try {
    const raw = storage.getItem(DRAFT_STORAGE_KEY)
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
  customStorage?: StorageLike | null
): void {
  const storage = resolveStorage(customStorage)
  if (!storage) return
  try {
    const pruned = enforceDraftLruLimit(map, MAX_PERSISTED_DRAFTS)
    storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(pruned))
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
