import { create } from 'zustand'
import type { StagedAttachment } from '@shared/types'
import {
  extractReferencedFiles,
  resolveHostScopedStorageKey,
  subscribeDraftClear,
  subscribeHostStorageNamespaceChange,
  type StorageLike
} from './composerHelpers'

export const PROMPT_STASH_STORAGE_KEY = 'patchbay.composer.promptStash.v1'
export const MAX_STASH_ITEMS_PER_SESSION = 10
export const MAX_PERSISTED_STASH_SESSIONS = 30
const MAX_PERSISTED_FILE_REFS = 16
const MAX_FILE_REF_LENGTH = 300

export interface PromptStashItem {
  id: string
  /** Exact raw draft text preserving leading spaces/indentation and line breaks. */
  text: string
  /** Live in-memory staged attachments (never persisted as Base64 in localStorage). */
  attachments?: StagedAttachment[]
  /** Live in-memory preview data URLs keyed by attachment ID (never persisted to localStorage). */
  previewUrls?: Record<string, string>
  /** Lightweight file path references persisted across reloads (e.g. @src/a.ts). */
  fileRefs?: string[]
  /** Count of in-memory image attachments that expired across a page reload. */
  lostImageCount?: number
  /** Lightweight file names of image attachments that expired across a page reload. */
  lostImageNames?: string[]
  createdAt: number
}

export interface PersistedPromptStashItem {
  id: string
  text: string
  fileRefs?: string[]
  lostImageCount?: number
  lostImageNames?: string[]
  createdAt: number
}

export type PersistedPromptStashMap = Record<string, PersistedPromptStashItem[]>

export interface StashPromptInput {
  text: string
  attachments?: StagedAttachment[]
  previewUrls?: Record<string, string>
  fileRefs?: string[]
  id?: string
  createdAt?: number
}

export interface StashPromptResult {
  ok: boolean
  reason?: 'invalid-session' | 'empty' | 'full'
  item: PromptStashItem | null
}

export interface PromptStashState {
  itemsBySession: Record<string, PromptStashItem[]>

  stash(sessionId: string, input: StashPromptInput): StashPromptResult
  pop(sessionId: string, itemId: string): PromptStashItem | null
  remove(sessionId: string, itemId: string): PromptStashItem | null
  clearSession(sessionId: string): void
  clearAll(): void
  pruneSessions(validSessionIds: ReadonlySet<string>): void
  reloadFromStorage(): void
}

export interface PromptStashStoreOptions {
  storage?: StorageLike | null
  maxItemsPerSession?: number
  maxPersistedSessions?: number
  now?: () => number
  createId?: () => string
}

let fallbackStashIdCounter = 0

function defaultCreateStashId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return `ps-${globalThis.crypto.randomUUID()}`
    }
  } catch {
    // Fallback below
  }
  fallbackStashIdCounter += 1
  return `ps-${Date.now()}-${fallbackStashIdCounter}`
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

function isDataUriLike(raw: string): boolean {
  return /^data:/i.test(raw.trim())
}

function sanitizeFileRefs(rawRefs: readonly unknown[] | undefined): string[] {
  if (!rawRefs || rawRefs.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of rawRefs) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim()
    if (!clean || clean.length > MAX_FILE_REF_LENGTH || isDataUriLike(clean)) continue
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_PERSISTED_FILE_REFS) break
  }
  return out
}

function sanitizeImageNames(rawNames: readonly unknown[] | undefined): string[] {
  if (!rawNames || rawNames.length === 0) return []
  const out: string[] = []
  for (const entry of rawNames) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim()
    if (!clean || clean.length > 160 || isDataUriLike(clean)) continue
    out.push(clean)
    if (out.length >= MAX_PERSISTED_FILE_REFS) break
  }
  return out
}

function collectLightweightFileRefs(
  text: string,
  explicitRefs?: readonly string[],
  attachments?: readonly StagedAttachment[]
): string[] {
  const candidates: string[] = []
  if (explicitRefs) {
    candidates.push(...explicitRefs)
  }
  const extracted = extractReferencedFiles(text)
  if (extracted.length > 0) {
    candidates.push(...extracted)
  }
  if (attachments) {
    for (const att of attachments) {
      if (att.mimeType && att.mimeType.toLowerCase().startsWith('image/')) continue
      if (att.fileName) candidates.push(att.fileName)
    }
  }
  return sanitizeFileRefs(candidates)
}

function buildPreviewSnapshot(
  attachments: readonly StagedAttachment[] | undefined,
  previewUrls: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!attachments || attachments.length === 0 || !previewUrls) return undefined
  const snapshot: Record<string, string> = {}
  let count = 0
  for (const att of attachments) {
    const url = previewUrls[att.id]
    if (url) {
      snapshot[att.id] = url
      count += 1
    }
  }
  return count > 0 ? snapshot : undefined
}

/**
 * Formats a compact one-line preview of a stashed prompt for pill display.
 */
export function buildPromptStashPreview(item: Pick<PromptStashItem, 'text' | 'attachments' | 'lostImageCount' | 'fileRefs'>, maxChars = 36): string {
  const firstNonEmptyLine =
    item.text
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ''
  if (firstNonEmptyLine) {
    return firstNonEmptyLine.length > maxChars
      ? `${firstNonEmptyLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
      : firstNonEmptyLine
  }
  const liveImages = item.attachments?.length ?? 0
  if (liveImages > 0) {
    return liveImages === 1 ? `图片：${item.attachments![0]!.fileName}` : `${liveImages} 张图片附件`
  }
  if ((item.lostImageCount ?? 0) > 0) {
    return `${item.lostImageCount} 张已失活图片`
  }
  if (item.fileRefs && item.fileRefs.length > 0) {
    return `@${item.fileRefs[0]}`
  }
  return '暂存草稿'
}

/**
 * Safely restores per-session prompt stashes from localStorage while preserving raw
 * leading indentation and lightweight file references (never Base64 image data).
 */
export function readPersistedPromptStashes(
  customStorage?: StorageLike | null,
  maxItemsPerSession = MAX_STASH_ITEMS_PER_SESSION,
  maxPersistedSessions = MAX_PERSISTED_STASH_SESSIONS,
  hostNamespace?: string
): Record<string, PromptStashItem[]> {
  const storage = resolveStorage(customStorage)
  if (!storage) return {}
  try {
    const raw = storage.getItem(
      resolveHostScopedStorageKey(PROMPT_STASH_STORAGE_KEY, hostNamespace)
    )
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const entries: Array<[string, PromptStashItem[], number]> = []
    for (const [sessionId, rawList] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId || !Array.isArray(rawList)) continue
      const items: PromptStashItem[] = []
      const seenIds = new Set<string>()
      for (const rawItem of rawList) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const rec = rawItem as Record<string, unknown>
        const text = typeof rec.text === 'string' ? rec.text : ''
        const fileRefs = sanitizeFileRefs(Array.isArray(rec.fileRefs) ? rec.fileRefs : undefined)
        const lostImageCount =
          typeof rec.lostImageCount === 'number' &&
          Number.isFinite(rec.lostImageCount) &&
          rec.lostImageCount > 0
            ? Math.floor(rec.lostImageCount)
            : 0
        const lostImageNames = sanitizeImageNames(
          Array.isArray(rec.lostImageNames) ? rec.lostImageNames : undefined
        )
        if (!text.trim() && fileRefs.length === 0 && lostImageCount === 0) continue

        const rawId =
          typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : defaultCreateStashId()
        const id = seenIds.has(rawId) ? defaultCreateStashId() : rawId
        seenIds.add(id)
        const createdAt =
          typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0

        const item: PromptStashItem = {
          id,
          text,
          createdAt
        }
        if (fileRefs.length > 0) item.fileRefs = fileRefs
        if (lostImageCount > 0) {
          item.lostImageCount = lostImageCount
          if (lostImageNames.length > 0) item.lostImageNames = lostImageNames
        }
        items.push(item)
      }
      if (items.length === 0) continue
      const capped = items.slice(0, Math.max(1, maxItemsPerSession))
      const latestAt = capped.reduce((acc, item) => Math.max(acc, item.createdAt), 0)
      entries.push([sessionId, capped, latestAt])
    }
    entries.sort((a, b) => b[2] - a[2])
    const out: Record<string, PromptStashItem[]> = {}
    for (const [sessionId, items] of entries.slice(0, Math.max(1, maxPersistedSessions))) {
      out[sessionId] = items
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Persists per-session prompt stashes to localStorage:
 * - Preserves exact raw text (including leading indentation)
 * - Keeps lightweight file path references
 * - NEVER serializes image Base64 data URLs or binary blobs; records lostImageCount/names instead
 */
export function writePersistedPromptStashes(
  itemsBySession: Record<string, PromptStashItem[]>,
  customStorage?: StorageLike | null,
  maxItemsPerSession = MAX_STASH_ITEMS_PER_SESSION,
  maxPersistedSessions = MAX_PERSISTED_STASH_SESSIONS,
  hostNamespace?: string
): void {
  const storage = resolveStorage(customStorage)
  if (!storage) return
  try {
    const storageKey = resolveHostScopedStorageKey(PROMPT_STASH_STORAGE_KEY, hostNamespace)
    const entries: Array<[string, PersistedPromptStashItem[], number]> = []
    for (const [sessionId, list] of Object.entries(itemsBySession)) {
      if (!sessionId || !Array.isArray(list) || list.length === 0) continue
      const compact: PersistedPromptStashItem[] = []
      for (const item of list) {
        const liveImages = (item.attachments ?? []).filter((a) =>
          (a.mimeType || '').toLowerCase().startsWith('image/')
        )
        const lostImageCount =
          liveImages.length > 0 ? liveImages.length : (item.lostImageCount ?? 0)
        const lostImageNames =
          liveImages.length > 0
            ? sanitizeImageNames(liveImages.map((a) => a.fileName || 'image'))
            : sanitizeImageNames(item.lostImageNames)
        const fileRefs = sanitizeFileRefs(item.fileRefs)

        if (!item.text.trim() && fileRefs.length === 0 && lostImageCount === 0) continue

        const persisted: PersistedPromptStashItem = {
          id: item.id,
          text: item.text,
          createdAt: item.createdAt
        }
        if (fileRefs.length > 0) persisted.fileRefs = fileRefs
        if (lostImageCount > 0) {
          persisted.lostImageCount = lostImageCount
          if (lostImageNames.length > 0) persisted.lostImageNames = lostImageNames
        }
        compact.push(persisted)
      }
      if (compact.length === 0) continue
      const capped = compact.slice(0, Math.max(1, maxItemsPerSession))
      const latestAt = capped.reduce((acc, item) => Math.max(acc, item.createdAt), 0)
      entries.push([sessionId, capped, latestAt])
    }

    if (entries.length === 0) {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(storageKey)
      } else {
        storage.setItem(storageKey, '{}')
      }
      return
    }
    entries.sort((a, b) => b[2] - a[2])
    const payload: PersistedPromptStashMap = {}
    for (const [sessionId, items] of entries.slice(0, Math.max(1, maxPersistedSessions))) {
      payload[sessionId] = items
    }
    storage.setItem(storageKey, JSON.stringify(payload))
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function createPromptStashStore(options: PromptStashStoreOptions = {}) {
  const maxItems = Math.max(1, options.maxItemsPerSession ?? MAX_STASH_ITEMS_PER_SESSION)
  const maxSessions = Math.max(1, options.maxPersistedSessions ?? MAX_PERSISTED_STASH_SESSIONS)
  const now = options.now ?? (() => Date.now())
  const createId = options.createId ?? defaultCreateStashId
  const customStorage = options.storage

  const persist = (itemsBySession: Record<string, PromptStashItem[]>) => {
    writePersistedPromptStashes(itemsBySession, customStorage, maxItems, maxSessions)
  }

  const initialItems = readPersistedPromptStashes(customStorage, maxItems, maxSessions)

  return create<PromptStashState>((set, get) => ({
    itemsBySession: initialItems,

    stash(sessionId, input) {
      if (!sessionId) {
        return { ok: false, reason: 'invalid-session', item: null }
      }
      // Preserve exact text including leading indentation and trailing newlines
      const rawText = typeof input.text === 'string' ? input.text : ''
      const cleanAttachments =
        input.attachments && input.attachments.length > 0 ? [...input.attachments] : undefined
      const fileRefs = collectLightweightFileRefs(rawText, input.fileRefs, cleanAttachments)

      if (!rawText.trim() && !cleanAttachments && fileRefs.length === 0) {
        return { ok: false, reason: 'empty', item: null }
      }

      const existing = get().itemsBySession[sessionId] ?? []
      // Full-box protection: refuse to overwrite older stashes when cap is reached
      if (existing.length >= maxItems) {
        return { ok: false, reason: 'full', item: null }
      }

      const previewSnapshot = buildPreviewSnapshot(cleanAttachments, input.previewUrls)
      const item: PromptStashItem = {
        id: input.id ?? createId(),
        text: rawText,
        createdAt: input.createdAt ?? now()
      }
      if (cleanAttachments) item.attachments = cleanAttachments
      if (previewSnapshot) item.previewUrls = previewSnapshot
      if (fileRefs.length > 0) item.fileRefs = fileRefs

      set((state) => {
        const cur = state.itemsBySession[sessionId] ?? []
        const nextItemsBySession = {
          ...state.itemsBySession,
          [sessionId]: [item, ...cur]
        }
        persist(nextItemsBySession)
        return { itemsBySession: nextItemsBySession }
      })

      return { ok: true, item }
    },

    pop(sessionId, itemId) {
      if (!sessionId || !itemId) return null
      const list = get().itemsBySession[sessionId]
      if (!list || list.length === 0) return null
      const target = list.find((entry) => entry.id === itemId) ?? null
      if (!target) return null
      set((state) => {
        const cur = state.itemsBySession[sessionId] ?? []
        const remaining = cur.filter((entry) => entry.id !== itemId)
        const nextItemsBySession = { ...state.itemsBySession }
        if (remaining.length > 0) {
          nextItemsBySession[sessionId] = remaining
        } else {
          delete nextItemsBySession[sessionId]
        }
        persist(nextItemsBySession)
        return { itemsBySession: nextItemsBySession }
      })
      return target
    },

    remove(sessionId, itemId) {
      return get().pop(sessionId, itemId)
    },

    clearSession(sessionId) {
      if (!sessionId) return
      if (!(sessionId in get().itemsBySession)) return
      set((state) => {
        const nextItemsBySession = { ...state.itemsBySession }
        delete nextItemsBySession[sessionId]
        persist(nextItemsBySession)
        return { itemsBySession: nextItemsBySession }
      })
    },

    clearAll() {
      set(() => {
        persist({})
        return { itemsBySession: {} }
      })
    },

    pruneSessions(validSessionIds) {
      const state = get()
      let changed = false
      const nextItemsBySession: Record<string, PromptStashItem[]> = {}
      for (const [sid, list] of Object.entries(state.itemsBySession)) {
        if (validSessionIds.has(sid)) {
          nextItemsBySession[sid] = list
        } else {
          changed = true
        }
      }
      if (!changed) return
      persist(nextItemsBySession)
      set({ itemsBySession: nextItemsBySession })
    },

    reloadFromStorage() {
      const nextItems = readPersistedPromptStashes(customStorage, maxItems, maxSessions)
      set({ itemsBySession: nextItems })
    }
  }))
}

export type PromptStashStoreApi = ReturnType<typeof createPromptStashStore>

export const usePromptStashStore = createPromptStashStore()

subscribeDraftClear(() => {
  usePromptStashStore.getState().clearAll()
})

subscribeHostStorageNamespaceChange(() => {
  usePromptStashStore.getState().reloadFromStorage()
})
