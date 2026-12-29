import { create } from 'zustand'
import { isEngineId, type EventEnvelope } from '@shared/events'
import { getEngineShortLabel } from './engineLabels'
import type { ChatSessionReference, StagedAttachment } from '@shared/types'
import { resolveBrowserStorage } from './browserStorage'
import {
  extractReferencedFiles,
  FOLLOW_UP_QUEUE_STORAGE_KEY,
  resolveHostScopedStorageKey,
  subscribeDraftClear,
  subscribeHostStorageNamespaceChange,
  type StorageLike
} from './composerHelpers'

export { FOLLOW_UP_QUEUE_STORAGE_KEY }
export const MAX_QUEUED_PROMPTS_PER_SESSION = 20
export const MAX_PERSISTED_QUEUE_SESSIONS = 30
const MAX_PERSISTED_QUEUE_FILE_REFS = 16
const MAX_QUEUE_FILE_REF_LENGTH = 300
const MAX_QUEUE_SESSION_REFS = 6

export const QUEUEABLE_WORKBENCH_SLASH_COMMANDS = new Set([
  'compact',
  'switch',
  'export',
  'readonly',
  'approve',
  'auto',
  'turbo',
  'usage',
  'new',
  'diff',
  'settings'
])

export interface ParsedQueuedSlashCommand {
  commandId: string
  command: string
  args: string
}

/**
 * Recognizes workbench slash commands (such as `/compact`, `/readonly`, `/approve`, etc.)
 * inside a queued prompt so queue drain can route them through workbench/compact handlers
 * instead of blindly sending them as plain chat text.
 */
export function parseQueuedSlashCommand(text: string): ParsedQueuedSlashCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/)
  if (!match) return null
  const commandId = match[1]!.toLowerCase()
  if (!QUEUEABLE_WORKBENCH_SLASH_COMMANDS.has(commandId)) return null
  return {
    commandId,
    command: `/${commandId}`,
    args: (match[2] ?? '').trim()
  }
}

export interface QueuedPromptItem {
  id: string
  text: string
  attachments?: StagedAttachment[]
  fileRefs?: string[]
  referencedSessions?: ChatSessionReference[]
  model?: string
  thoughtLevel?: string
  isSlashCommand?: boolean
  lostImageCount?: number
  lostImageNames?: string[]
  createdAt: number
}

export interface QueuePauseState {
  reason: string
  pausedAt: number
}

export interface PersistedQueuedPromptItem {
  id: string
  text: string
  fileRefs?: string[]
  referencedSessions?: ChatSessionReference[]
  model?: string
  thoughtLevel?: string
  isSlashCommand?: boolean
  lostImageCount?: number
  lostImageNames?: string[]
  createdAt: number
}

export type PersistedFollowUpQueueMap = Record<string, PersistedQueuedPromptItem[]>

export interface QueuedPromptUpdatePatch {
  text?: string
  model?: string | null
  thoughtLevel?: string | null
}

export interface FollowUpQueueState {
  itemsBySession: Record<string, QueuedPromptItem[]>
  pausedBySession: Record<string, QueuePauseState | null>

  enqueue(
    sessionId: string,
    input: {
      text: string
      attachments?: StagedAttachment[]
      fileRefs?: string[]
      referencedSessions?: ChatSessionReference[]
      model?: string | null
      thoughtLevel?: string | null
      isSlashCommand?: boolean
      id?: string
      createdAt?: number
    }
  ): { item: QueuedPromptItem | null; trimmedCount: number }
  prependItem(sessionId: string, item: QueuedPromptItem): void
  updateItem(sessionId: string, itemId: string, nextText: string): boolean
  updateItemOptions(sessionId: string, itemId: string, patch: QueuedPromptUpdatePatch): boolean
  removeItem(sessionId: string, itemId: string): QueuedPromptItem | null
  moveItem(sessionId: string, fromIndex: number, toIndex: number): boolean
  clearSession(sessionId: string): void
  clearAll(): void
  pauseSession(sessionId: string, reason: string, pausedAt?: number): void
  resumeSession(sessionId: string): void
  shiftNext(sessionId: string): QueuedPromptItem | null
  pruneSessions(validSessionIds: ReadonlySet<string>): void
  reloadFromStorage(): void
}

export interface FollowUpQueueStoreOptions {
  storage?: StorageLike | null
  maxItemsPerSession?: number
  maxPersistedSessions?: number
  now?: () => number
  createId?: () => string
}

let fallbackQueueIdCounter = 0

function defaultCreateQueueItemId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return `fq-${globalThis.crypto.randomUUID()}`
    }
  } catch {
    // Fallback below
  }
  fallbackQueueIdCounter += 1
  return `fq-${Date.now()}-${fallbackQueueIdCounter}`
}

function isDataUriLike(raw: string): boolean {
  return /^data:/i.test(raw.trim())
}

function sanitizeQueueFileRefs(rawRefs: readonly unknown[] | undefined): string[] {
  if (!rawRefs || rawRefs.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of rawRefs) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim()
    if (!clean || clean.length > MAX_QUEUE_FILE_REF_LENGTH || isDataUriLike(clean)) continue
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_PERSISTED_QUEUE_FILE_REFS) break
  }
  return out
}

function sanitizeQueueImageNames(rawNames: readonly unknown[] | undefined): string[] {
  if (!rawNames || rawNames.length === 0) return []
  const out: string[] = []
  for (const entry of rawNames) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim()
    if (!clean || clean.length > 160 || isDataUriLike(clean)) continue
    out.push(clean)
    if (out.length >= MAX_PERSISTED_QUEUE_FILE_REFS) break
  }
  return out
}

function collectQueueFileRefs(
  text: string,
  explicitRefs?: readonly string[],
  attachments?: readonly StagedAttachment[]
): string[] {
  const candidates: string[] = []
  if (explicitRefs) candidates.push(...explicitRefs)
  const extracted = extractReferencedFiles(text)
  if (extracted.length > 0) candidates.push(...extracted)
  if (attachments) {
    for (const att of attachments) {
      if ((att.mimeType || '').toLowerCase().startsWith('image/')) continue
      if (att.fileName) candidates.push(att.fileName)
    }
  }
  return sanitizeQueueFileRefs(candidates)
}

function sanitizeQueueSessionRefs(
  rawRefs: readonly unknown[] | undefined
): ChatSessionReference[] {
  if (!rawRefs || rawRefs.length === 0) return []
  const seen = new Set<string>()
  const out: ChatSessionReference[] = []
  for (const entry of rawRefs) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : ''
    const title = typeof rec.title === 'string' ? rec.title.trim() : ''
    const engine = isEngineId(rec.engine) ? rec.engine : null
    const projectId = typeof rec.projectId === 'string' ? rec.projectId.trim() : ''
    const projectName =
      typeof rec.projectName === 'string' && rec.projectName.trim()
        ? rec.projectName.trim().slice(0, 120)
        : undefined
    if (!sessionId || sessionId.length > 128 || !engine || !projectId || seen.has(sessionId)) {
      continue
    }
    seen.add(sessionId)
    out.push({
      sessionId,
      title: (title || `${getEngineShortLabel(engine)} 会话`).slice(0, 200),
      engine,
      projectId,
      ...(projectName ? { projectName } : {})
    })
    if (out.length >= MAX_QUEUE_SESSION_REFS) break
  }
  return out
}

function normalizeOptionalString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined
  const clean = val.trim()
  return clean ? clean : undefined
}

/**
 * Safely restores lightweight per-session follow-up queues from localStorage.
 * Preserves text, lightweight file references, per-item model/thoughtLevel, slash command flags,
 * and expired-image metadata (never persisting Base64 image blobs or local absPath).
 * Corrupt JSON or invalid entries are silently skipped, and per-session / total session
 * caps are enforced deterministically.
 */
export function readPersistedFollowUpQueues(
  customStorage?: StorageLike | null,
  maxItemsPerSession = MAX_QUEUED_PROMPTS_PER_SESSION,
  maxPersistedSessions = MAX_PERSISTED_QUEUE_SESSIONS,
  hostNamespace?: string
): Record<string, QueuedPromptItem[]> {
  const storage = resolveBrowserStorage(customStorage)
  if (!storage) return {}
  try {
    const raw = storage.getItem(
      resolveHostScopedStorageKey(FOLLOW_UP_QUEUE_STORAGE_KEY, hostNamespace)
    )
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const entries: Array<[string, QueuedPromptItem[], number]> = []
    for (const [sessionId, rawList] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId || !Array.isArray(rawList)) continue
      const items: QueuedPromptItem[] = []
      const seenIds = new Set<string>()
      for (const rawItem of rawList) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const rec = rawItem as Record<string, unknown>
        const text = typeof rec.text === 'string' ? rec.text.trim() : ''
        const fileRefs = sanitizeQueueFileRefs(Array.isArray(rec.fileRefs) ? rec.fileRefs : undefined)
        const referencedSessions = sanitizeQueueSessionRefs(
          Array.isArray(rec.referencedSessions) ? rec.referencedSessions : undefined
        )
        const lostImageCount =
          typeof rec.lostImageCount === 'number' &&
          Number.isFinite(rec.lostImageCount) &&
          rec.lostImageCount > 0
            ? Math.floor(rec.lostImageCount)
            : 0
        const lostImageNames = sanitizeQueueImageNames(
          Array.isArray(rec.lostImageNames) ? rec.lostImageNames : undefined
        )
        if (!text && fileRefs.length === 0 && referencedSessions.length === 0 && lostImageCount === 0) {
          continue
        }

        const rawId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : defaultCreateQueueItemId()
        const id = seenIds.has(rawId) ? defaultCreateQueueItemId() : rawId
        seenIds.add(id)
        const createdAt =
          typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0

        const model = normalizeOptionalString(rec.model)
        const thoughtLevel = normalizeOptionalString(rec.thoughtLevel)
        const isSlashCommand =
          rec.isSlashCommand === true || Boolean(parseQueuedSlashCommand(text))

        const item: QueuedPromptItem = { id, text, createdAt }
        if (fileRefs.length > 0) item.fileRefs = fileRefs
        if (referencedSessions.length > 0) item.referencedSessions = referencedSessions
        if (model) item.model = model
        if (thoughtLevel) item.thoughtLevel = thoughtLevel
        if (isSlashCommand) item.isSlashCommand = true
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
    const out: Record<string, QueuedPromptItem[]> = {}
    for (const [sessionId, items] of entries.slice(0, Math.max(1, maxPersistedSessions))) {
      out[sessionId] = items
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Persists lightweight per-session follow-up queues to localStorage:
 * preserves text, lightweight file references, per-item model/thoughtLevel, slash flags,
 * and expired-image notice counts while omitting binary/Base64 attachments & absPath.
 */
export function writePersistedFollowUpQueues(
  itemsBySession: Record<string, QueuedPromptItem[]>,
  customStorage?: StorageLike | null,
  maxItemsPerSession = MAX_QUEUED_PROMPTS_PER_SESSION,
  maxPersistedSessions = MAX_PERSISTED_QUEUE_SESSIONS,
  hostNamespace?: string
): void {
  const storage = resolveBrowserStorage(customStorage)
  if (!storage) return
  try {
    const storageKey = resolveHostScopedStorageKey(FOLLOW_UP_QUEUE_STORAGE_KEY, hostNamespace)
    const entries: Array<[string, PersistedQueuedPromptItem[], number]> = []
    for (const [sessionId, list] of Object.entries(itemsBySession)) {
      if (!sessionId || !Array.isArray(list) || list.length === 0) continue
      const compact: PersistedQueuedPromptItem[] = []
      for (const item of list) {
        const text = item.text.trim()
        const fileRefs = sanitizeQueueFileRefs(item.fileRefs)
        const referencedSessions = sanitizeQueueSessionRefs(item.referencedSessions)
        const liveImages = (item.attachments ?? []).filter((att) =>
          (att.mimeType || '').toLowerCase().startsWith('image/')
        )
        const lostImageCount =
          liveImages.length > 0 ? liveImages.length : (item.lostImageCount ?? 0)
        const lostImageNames =
          liveImages.length > 0
            ? sanitizeQueueImageNames(liveImages.map((att) => att.fileName || 'image'))
            : sanitizeQueueImageNames(item.lostImageNames)

        if (!text && fileRefs.length === 0 && referencedSessions.length === 0 && lostImageCount === 0) {
          continue
        }

        const persisted: PersistedQueuedPromptItem = {
          id: item.id,
          text,
          createdAt: item.createdAt
        }
        if (fileRefs.length > 0) persisted.fileRefs = fileRefs
        if (referencedSessions.length > 0) persisted.referencedSessions = referencedSessions
        if (item.model) persisted.model = item.model
        if (item.thoughtLevel) persisted.thoughtLevel = item.thoughtLevel
        if (item.isSlashCommand || parseQueuedSlashCommand(text)) {
          persisted.isSlashCommand = true
        }
        if (lostImageCount > 0) {
          persisted.lostImageCount = lostImageCount
          if (lostImageNames.length > 0) persisted.lostImageNames = lostImageNames
        }
        compact.push(persisted)
      }
      if (compact.length === 0) continue
      const capped = compact.slice(-Math.max(1, maxItemsPerSession))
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
    const payload: PersistedFollowUpQueueMap = {}
    for (const [sessionId, items] of entries.slice(0, Math.max(1, maxPersistedSessions))) {
      payload[sessionId] = items
    }
    storage.setItem(storageKey, JSON.stringify(payload))
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function createFollowUpQueueStore(options: FollowUpQueueStoreOptions = {}) {
  const maxItems = Math.max(1, options.maxItemsPerSession ?? MAX_QUEUED_PROMPTS_PER_SESSION)
  const maxSessions = Math.max(1, options.maxPersistedSessions ?? MAX_PERSISTED_QUEUE_SESSIONS)
  const now = options.now ?? (() => Date.now())
  const createId = options.createId ?? defaultCreateQueueItemId
  const customStorage = options.storage

  const persist = (itemsBySession: Record<string, QueuedPromptItem[]>) => {
    writePersistedFollowUpQueues(itemsBySession, customStorage, maxItems, maxSessions)
  }

  const initialItems = readPersistedFollowUpQueues(customStorage, maxItems, maxSessions)

  return create<FollowUpQueueState>((set, get) => ({
    itemsBySession: initialItems,
    pausedBySession: {},

    enqueue(sessionId, input) {
      if (!sessionId) return { item: null, trimmedCount: 0 }
      const trimmedText = input.text.trim()
      const cleanAttachments =
        input.attachments && input.attachments.length > 0 ? [...input.attachments] : undefined
      const fileRefs = collectQueueFileRefs(trimmedText, input.fileRefs, cleanAttachments)
      const referencedSessions = sanitizeQueueSessionRefs(input.referencedSessions)
      if (!trimmedText && !cleanAttachments && fileRefs.length === 0 && referencedSessions.length === 0) {
        return { item: null, trimmedCount: 0 }
      }
      const model = normalizeOptionalString(input.model)
      const thoughtLevel = normalizeOptionalString(input.thoughtLevel)
      const isSlashCommand =
        input.isSlashCommand === true || Boolean(parseQueuedSlashCommand(trimmedText))

      const item: QueuedPromptItem = {
        id: input.id ?? createId(),
        text: trimmedText,
        createdAt: input.createdAt ?? now()
      }
      if (cleanAttachments) item.attachments = cleanAttachments
      if (fileRefs.length > 0) item.fileRefs = fileRefs
      if (referencedSessions.length > 0) item.referencedSessions = referencedSessions
      if (model) item.model = model
      if (thoughtLevel) item.thoughtLevel = thoughtLevel
      if (isSlashCommand) item.isSlashCommand = true

      let trimmedCount = 0
      set((state) => {
        const existing = state.itemsBySession[sessionId] ?? []
        const combined = [...existing, item]
        let nextList = combined
        if (combined.length > maxItems) {
          trimmedCount = combined.length - maxItems
          nextList = combined.slice(combined.length - maxItems)
        }
        const nextItemsBySession = {
          ...state.itemsBySession,
          [sessionId]: nextList
        }
        persist(nextItemsBySession)
        return { itemsBySession: nextItemsBySession }
      })
      return { item, trimmedCount }
    },

    prependItem(sessionId, item) {
      if (!sessionId || !item) return
      set((state) => {
        const existing = state.itemsBySession[sessionId] ?? []
        const deduped = existing.filter((entry) => entry.id !== item.id)
        const nextList = [item, ...deduped].slice(0, maxItems)
        const nextItemsBySession = {
          ...state.itemsBySession,
          [sessionId]: nextList
        }
        persist(nextItemsBySession)
        return { itemsBySession: nextItemsBySession }
      })
    },

    updateItem(sessionId, itemId, nextText) {
      return get().updateItemOptions(sessionId, itemId, { text: nextText })
    },

    updateItemOptions(sessionId, itemId, patch) {
      if (!sessionId || !itemId) return false
      const list = get().itemsBySession[sessionId]
      if (!list || list.length === 0) return false
      const idx = list.findIndex((item) => item.id === itemId)
      if (idx < 0) return false
      const target = list[idx]!

      const hasTextPatch = patch.text !== undefined
      const nextText = hasTextPatch ? patch.text!.trim() : target.text
      const hasLiveAttachments = Boolean(target.attachments && target.attachments.length > 0)
      const hasFileRefs = Boolean(target.fileRefs && target.fileRefs.length > 0)
      const hasSessionRefs = Boolean(target.referencedSessions && target.referencedSessions.length > 0)
      const hasLostImages = Boolean(target.lostImageCount && target.lostImageCount > 0)
      if (!nextText && !hasLiveAttachments && !hasFileRefs && !hasSessionRefs && !hasLostImages) {
        return false
      }

      const nextModel =
        patch.model !== undefined ? normalizeOptionalString(patch.model) : target.model
      const nextThoughtLevel =
        patch.thoughtLevel !== undefined
          ? normalizeOptionalString(patch.thoughtLevel)
          : target.thoughtLevel
      const nextIsSlash = Boolean(parseQueuedSlashCommand(nextText))
      const nextFileRefs = hasTextPatch
        ? collectQueueFileRefs(nextText, target.fileRefs, target.attachments)
        : target.fileRefs ?? []

      set((state) => {
        const cur = state.itemsBySession[sessionId] ?? []
        const nextList = cur.map((entry) => {
          if (entry.id !== itemId) return entry
          const updated: QueuedPromptItem = {
            id: entry.id,
            text: nextText,
            createdAt: entry.createdAt
          }
          // Preserve 100% of existing in-memory attachments & metadata across edits
          if (entry.attachments && entry.attachments.length > 0) {
            updated.attachments = [...entry.attachments]
          }
          if (nextFileRefs.length > 0) {
            updated.fileRefs = nextFileRefs
          }
          if (entry.referencedSessions && entry.referencedSessions.length > 0) {
            updated.referencedSessions = [...entry.referencedSessions]
          }
          if (nextModel) updated.model = nextModel
          if (nextThoughtLevel) updated.thoughtLevel = nextThoughtLevel
          if (nextIsSlash) updated.isSlashCommand = true
          if (entry.lostImageCount && entry.lostImageCount > 0) {
            updated.lostImageCount = entry.lostImageCount
            if (entry.lostImageNames && entry.lostImageNames.length > 0) {
              updated.lostImageNames = [...entry.lostImageNames]
            }
          }
          return updated
        })
        const nextItemsBySession = {
          ...state.itemsBySession,
          [sessionId]: nextList
        }
        persist(nextItemsBySession)
        return { itemsBySession: nextItemsBySession }
      })
      return true
    },

    removeItem(sessionId, itemId) {
      if (!sessionId || !itemId) return null
      const list = get().itemsBySession[sessionId]
      if (!list || list.length === 0) return null
      const target = list.find((item) => item.id === itemId) ?? null
      if (!target) return null
      set((state) => {
        const cur = state.itemsBySession[sessionId] ?? []
        const remaining = cur.filter((entry) => entry.id !== itemId)
        const nextItemsBySession = { ...state.itemsBySession }
        const nextPausedBySession = { ...state.pausedBySession }
        if (remaining.length > 0) {
          nextItemsBySession[sessionId] = remaining
        } else {
          delete nextItemsBySession[sessionId]
          delete nextPausedBySession[sessionId]
        }
        persist(nextItemsBySession)
        return {
          itemsBySession: nextItemsBySession,
          pausedBySession: nextPausedBySession
        }
      })
      return target
    },

    moveItem(sessionId, fromIndex, toIndex) {
      if (!sessionId) return false
      const list = get().itemsBySession[sessionId]
      if (!list || list.length < 2) return false
      if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        fromIndex < 0 ||
        fromIndex >= list.length ||
        toIndex < 0 ||
        toIndex >= list.length ||
        fromIndex === toIndex
      ) {
        return false
      }
      set((state) => {
        const cur = [...(state.itemsBySession[sessionId] ?? [])]
        const [moved] = cur.splice(fromIndex, 1)
        if (!moved) return state
        cur.splice(toIndex, 0, moved)
        const nextItemsBySession = {
          ...state.itemsBySession,
          [sessionId]: cur
        }
        persist(nextItemsBySession)
        return { itemsBySession: nextItemsBySession }
      })
      return true
    },

    clearSession(sessionId) {
      if (!sessionId) return
      const state = get()
      if (!(sessionId in state.itemsBySession) && !(sessionId in state.pausedBySession)) {
        return
      }
      set((prev) => {
        const nextItemsBySession = { ...prev.itemsBySession }
        const nextPausedBySession = { ...prev.pausedBySession }
        delete nextItemsBySession[sessionId]
        delete nextPausedBySession[sessionId]
        persist(nextItemsBySession)
        return {
          itemsBySession: nextItemsBySession,
          pausedBySession: nextPausedBySession
        }
      })
    },

    clearAll() {
      set(() => {
        persist({})
        return {
          itemsBySession: {},
          pausedBySession: {}
        }
      })
    },

    pauseSession(sessionId, reason, pausedAt) {
      if (!sessionId) return
      set((state) => ({
        pausedBySession: {
          ...state.pausedBySession,
          [sessionId]: {
            reason: reason.trim() || '待发队列已暂停',
            pausedAt: pausedAt ?? now()
          }
        }
      }))
    },

    resumeSession(sessionId) {
      if (!sessionId) return
      set((state) => {
        if (!state.pausedBySession[sessionId]) return state
        const nextPausedBySession = { ...state.pausedBySession }
        delete nextPausedBySession[sessionId]
        return { pausedBySession: nextPausedBySession }
      })
    },

    shiftNext(sessionId) {
      if (!sessionId) return null
      const list = get().itemsBySession[sessionId]
      if (!list || list.length === 0) return null
      const head = list[0]!
      set((state) => {
        const cur = state.itemsBySession[sessionId] ?? []
        const rest = cur.slice(1)
        const nextItemsBySession = { ...state.itemsBySession }
        const nextPausedBySession = { ...state.pausedBySession }
        if (rest.length > 0) {
          nextItemsBySession[sessionId] = rest
        } else {
          delete nextItemsBySession[sessionId]
          delete nextPausedBySession[sessionId]
        }
        persist(nextItemsBySession)
        return {
          itemsBySession: nextItemsBySession,
          pausedBySession: nextPausedBySession
        }
      })
      return head
    },

    pruneSessions(validSessionIds) {
      const state = get()
      let changed = false
      const nextItemsBySession: Record<string, QueuedPromptItem[]> = {}
      const nextPausedBySession: Record<string, QueuePauseState | null> = {}

      for (const [sid, list] of Object.entries(state.itemsBySession)) {
        if (validSessionIds.has(sid)) {
          nextItemsBySession[sid] = list
        } else {
          changed = true
        }
      }
      for (const [sid, pause] of Object.entries(state.pausedBySession)) {
        if (validSessionIds.has(sid)) {
          nextPausedBySession[sid] = pause
        } else {
          changed = true
        }
      }
      if (!changed) return
      persist(nextItemsBySession)
      set({
        itemsBySession: nextItemsBySession,
        pausedBySession: nextPausedBySession
      })
    },

    reloadFromStorage() {
      const nextItems = readPersistedFollowUpQueues(customStorage, maxItems, maxSessions)
      set({
        itemsBySession: nextItems,
        pausedBySession: {}
      })
    }
  }))
}

export type FollowUpQueueStoreApi = ReturnType<typeof createFollowUpQueueStore>

export const useFollowUpQueueStore = createFollowUpQueueStore()

// Clear persisted follow-up queues whenever remote sign-out wipes composer drafts
subscribeDraftClear(() => {
  useFollowUpQueueStore.getState().clearAll()
})

// Isolate persisted follow-up queues per host profile when switching hosts
subscribeHostStorageNamespaceChange(() => {
  useFollowUpQueueStore.getState().reloadFromStorage()
})

export type FollowUpResumeOutcome = 'drained' | 'resumed-waiting' | 'blocked' | 'empty'

export type FollowUpSlashOutcome = 'continue' | 'stop' | 'failed'

export interface FollowUpDrainControllerDeps {
  store: FollowUpQueueStoreApi
  isSessionSending: (sessionId: string) => boolean
  getPendingApprovalCount: (sessionId: string) => number
  hasBlockingError: (sessionId: string) => boolean
  isCompacting: (sessionId: string) => boolean
  hasSession?: (sessionId: string) => boolean
  sendQueuedPrompt: (sessionId: string, item: QueuedPromptItem) => Promise<boolean>
  executeSlashCommand?: (
    sessionId: string,
    commandId: string,
    item: QueuedPromptItem
  ) => Promise<FollowUpSlashOutcome>
  abortTurn: (sessionId: string) => Promise<void>
  onDrained?: (sessionId: string, item: QueuedPromptItem, mode: 'auto' | 'priority') => void
  onPaused?: (sessionId: string, reason: string) => void
  scheduleMicrotask?: (fn: () => void) => void
  waitStep?: () => Promise<void>
  maxAbortSettleSteps?: number
}

const ABNORMAL_STOP_REASONS = new Set([
  'cancelled',
  'canceled',
  'aborted',
  'abort',
  'error',
  'failed',
  'interrupted',
  'timeout'
])

export function isAbnormalTurnStopReason(stopReason: string | null | undefined): boolean {
  if (!stopReason) return false
  return ABNORMAL_STOP_REASONS.has(stopReason.trim().toLowerCase())
}

function defaultWaitStep(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 25)
  })
}

function defaultScheduleMicrotask(fn: () => void): void {
  void Promise.resolve().then(fn)
}

/**
 * Pure, deterministic follow-up queue drain & priority cut-in controller.
 * Enforces:
 * - Single-flight draining via `drainingSessionIds` re-entrancy lock;
 * - Auto-drain ONLY after a clean `running -> turn.completed (idle)` transition with
 *   zero pending approvals, no recoverable/session error, no manual abort, and unpaused queue;
 * - Automatic queue pause on turn error, approval interruption, or manual/abnormal abort;
 * - Safe priority cut-in (`interruptAndSendItem`) that aborts current turn, waits for idle
 *   convergence, sends the targeted item, and restores it at queue head on failure.
 */
export function createFollowUpDrainController(deps: FollowUpDrainControllerDeps) {
  const { store } = deps
  const drainingSessionIds = new Set<string>()
  const priorityInterruptingSessions = new Set<string>()
  const pendingPriorityAbortSessions = new Set<string>()
  const observedRunningSessions = new Set<string>()
  const observedCompactingSessions = new Set<string>()
  const manualAbortedSessions = new Set<string>()
  const lastSeqBySession = new Map<string, number>()
  const scheduleMicrotask = deps.scheduleMicrotask ?? defaultScheduleMicrotask
  const waitStep = deps.waitStep ?? defaultWaitStep
  const maxAbortSettleSteps = Math.max(1, deps.maxAbortSettleSteps ?? 20)

  const sessionStillExists = (sessionId: string): boolean =>
    !deps.hasSession || deps.hasSession(sessionId)

  const hasQueuedItems = (sessionId: string): boolean =>
    (store.getState().itemsBySession[sessionId]?.length ?? 0) > 0

  const isPaused = (sessionId: string): boolean => Boolean(store.getState().pausedBySession[sessionId])

  const pauseWithReason = (sessionId: string, reason: string): boolean => {
    if (!hasQueuedItems(sessionId)) return false
    const existing = store.getState().pausedBySession[sessionId]
    if (existing && existing.reason === reason) return false
    store.getState().pauseSession(sessionId, reason)
    deps.onPaused?.(sessionId, reason)
    return true
  }

  const canSafelySendNow = (sessionId: string): boolean => {
    if (!sessionId) return false
    if (deps.hasSession && !deps.hasSession(sessionId)) return false
    if (drainingSessionIds.has(sessionId) || priorityInterruptingSessions.has(sessionId)) {
      return false
    }
    if (isPaused(sessionId)) return false
    if (!hasQueuedItems(sessionId)) return false
    if (deps.isSessionSending(sessionId)) return false
    if (deps.getPendingApprovalCount(sessionId) > 0) return false
    if (deps.hasBlockingError(sessionId)) return false
    if (deps.isCompacting(sessionId)) return false
    return true
  }

  const dispatchQueuedItem = async (
    sessionId: string,
    item: QueuedPromptItem,
    mode: 'auto' | 'priority'
  ): Promise<{ ok: boolean; chainNext: boolean; pauseReason?: string }> => {
    const parsedSlash = parseQueuedSlashCommand(item.text)
    if (parsedSlash && deps.executeSlashCommand) {
      const outcome = await deps.executeSlashCommand(sessionId, parsedSlash.commandId, item)
      if (outcome === 'failed') {
        return {
          ok: false,
          chainNext: false,
          pauseReason:
            parsedSlash.commandId === 'compact'
              ? '队列中的 /compact 压缩失败，待发队列已自动暂停'
              : `队列中的命令 ${parsedSlash.command} 执行失败，待发队列已自动暂停`
        }
      }
      deps.onDrained?.(sessionId, item, mode)
      return {
        ok: true,
        chainNext: outcome === 'continue'
      }
    }

    // Pre-mark running BEFORE awaiting sendQueuedPrompt so a fast turn.completed arriving
    // during the await clears it cleanly without leaving a stale running flag afterward.
    observedRunningSessions.add(sessionId)
    try {
      const ok = await deps.sendQueuedPrompt(sessionId, item)
      if (!ok) {
        observedRunningSessions.delete(sessionId)
        return { ok: false, chainNext: false }
      }
      deps.onDrained?.(sessionId, item, mode)
      return { ok: true, chainNext: false }
    } catch (err) {
      observedRunningSessions.delete(sessionId)
      throw err
    }
  }

  const drainNextOnce = async (sessionId: string): Promise<boolean> => {
    if (!canSafelySendNow(sessionId)) return false
    drainingSessionIds.add(sessionId)
    let shifted: QueuedPromptItem | null = null
    let shouldChainNext = false
    try {
      shifted = store.getState().shiftNext(sessionId)
      if (!shifted) return false
      const result = await dispatchQueuedItem(sessionId, shifted, 'auto')
      if (!result.ok) {
        if (!sessionStillExists(sessionId)) return false
        store.getState().prependItem(sessionId, shifted)
        const reason = result.pauseReason ?? '自动发送下一条追问失败，待发队列已自动暂停'
        store.getState().pauseSession(sessionId, reason)
        deps.onPaused?.(sessionId, reason)
        return false
      }
      shouldChainNext = result.chainNext
      return true
    } catch (err) {
      if (!sessionStillExists(sessionId)) return false
      if (shifted) {
        store.getState().prependItem(sessionId, shifted)
      }
      const msg = err instanceof Error ? err.message : String(err)
      const reason = `自动发送追问异常（${msg}），待发队列已自动暂停`
      store.getState().pauseSession(sessionId, reason)
      deps.onPaused?.(sessionId, reason)
      return false
    } finally {
      drainingSessionIds.delete(sessionId)
      if (
        shouldChainNext &&
        sessionStillExists(sessionId) &&
        hasQueuedItems(sessionId) &&
        !isPaused(sessionId)
      ) {
        scheduleMicrotask(() => {
          void drainNextOnce(sessionId)
        })
      }
    }
  }

  const waitUntilIdle = async (sessionId: string): Promise<boolean> => {
    for (let step = 0; step < maxAbortSettleSteps; step++) {
      if (!deps.isSessionSending(sessionId)) {
        // Yield once so backend abortTurn cleanup can finalize activeTurns before re-sending
        await waitStep()
        return !deps.isSessionSending(sessionId)
      }
      await waitStep()
    }
    return !deps.isSessionSending(sessionId)
  }

  return {
    drainingSessionIds,

    syncRunningSessions(sendingBySession: Record<string, boolean>) {
      for (const [sid, sending] of Object.entries(sendingBySession)) {
        if (sending) {
          observedRunningSessions.add(sid)
        }
      }
    },

    syncCompactingSessions(compactingBySession: Record<string, boolean>) {
      for (const [sid, compacting] of Object.entries(compactingBySession)) {
        if (compacting) {
          observedCompactingSessions.add(sid)
        }
      }
      for (const sid of [...observedCompactingSessions]) {
        if (compactingBySession[sid]) continue
        observedCompactingSessions.delete(sid)
        if (!hasQueuedItems(sid) || isPaused(sid)) continue
        if (deps.hasBlockingError(sid)) {
          pauseWithReason(sid, '上下文压缩失败，待发队列已自动暂停')
          continue
        }
        scheduleMicrotask(() => {
          void drainNextOnce(sid)
        })
      }
    },

    markSessionRunning(sessionId: string) {
      if (!sessionId) return
      observedRunningSessions.add(sessionId)
      manualAbortedSessions.delete(sessionId)
    },

    markManualAbort(sessionId: string) {
      if (!sessionId) return
      manualAbortedSessions.add(sessionId)
      observedRunningSessions.delete(sessionId)
      pauseWithReason(sessionId, '已手动中止当前生成，待发队列已自动暂停')
    },

    pauseIfBlocked(sessionId: string, reason: string) {
      if (!sessionId) return false
      return pauseWithReason(sessionId, reason)
    },

    handleSessionEnvelope(envelope: EventEnvelope) {
      const { sessionId, seq, event } = envelope
      if (!sessionId) return
      const prevSeq = lastSeqBySession.get(sessionId) ?? 0
      if (seq > 0 && seq <= prevSeq) return
      if (seq > 0) {
        lastSeqBySession.set(sessionId, seq)
      }

      switch (event.type) {
        case 'turn.started': {
          observedRunningSessions.add(sessionId)
          manualAbortedSessions.delete(sessionId)
          pendingPriorityAbortSessions.delete(sessionId)
          break
        }
        case 'approval.request': {
          pauseWithReason(sessionId, '当前轮出现待审批操作，待发队列已自动暂停')
          break
        }
        case 'error': {
          observedRunningSessions.delete(sessionId)
          pauseWithReason(sessionId, '上一轮执行报错，待发队列已自动暂停')
          break
        }
        case 'checkpoint.created': {
          if (!deps.isCompacting(sessionId) && !deps.isSessionSending(sessionId) && hasQueuedItems(sessionId) && !isPaused(sessionId)) {
            scheduleMicrotask(() => {
              void drainNextOnce(sessionId)
            })
          }
          break
        }
        case 'turn.completed': {
          const wasRunning =
            observedRunningSessions.has(sessionId) || deps.isSessionSending(sessionId)
          observedRunningSessions.delete(sessionId)

          if (priorityInterruptingSessions.has(sessionId)) {
            manualAbortedSessions.delete(sessionId)
            pendingPriorityAbortSessions.delete(sessionId)
            return
          }

          if (
            pendingPriorityAbortSessions.has(sessionId) &&
            isAbnormalTurnStopReason(event.stopReason)
          ) {
            pendingPriorityAbortSessions.delete(sessionId)
            manualAbortedSessions.delete(sessionId)
            return
          }
          pendingPriorityAbortSessions.delete(sessionId)

          if (manualAbortedSessions.has(sessionId)) {
            manualAbortedSessions.delete(sessionId)
            pauseWithReason(sessionId, '已手动中止当前生成，待发队列已自动暂停')
            return
          }

          if (isAbnormalTurnStopReason(event.stopReason)) {
            pauseWithReason(sessionId, '当前轮已中止，待发队列已自动暂停')
            return
          }

          if (!wasRunning) return
          if (!hasQueuedItems(sessionId) || isPaused(sessionId)) return

          scheduleMicrotask(() => {
            void drainNextOnce(sessionId)
          })
          break
        }
      }
    },

    async tryAutoDrain(sessionId: string): Promise<boolean> {
      return drainNextOnce(sessionId)
    },

    async resumeAndMaybeDrain(sessionId: string): Promise<FollowUpResumeOutcome> {
      if (!sessionId) return 'empty'
      store.getState().resumeSession(sessionId)
      if (!hasQueuedItems(sessionId)) return 'empty'
      if (deps.isSessionSending(sessionId)) return 'resumed-waiting'
      if (
        deps.getPendingApprovalCount(sessionId) > 0 ||
        deps.hasBlockingError(sessionId) ||
        deps.isCompacting(sessionId)
      ) {
        return 'blocked'
      }
      const drained = await drainNextOnce(sessionId)
      return drained ? 'drained' : 'blocked'
    },

    async interruptAndSendItem(sessionId: string, itemId: string): Promise<boolean> {
      if (!sessionId || !itemId) return false
      if (drainingSessionIds.has(sessionId) || priorityInterruptingSessions.has(sessionId)) {
        return false
      }
      if (deps.isCompacting(sessionId)) {
        return false
      }
      if (deps.hasSession && !deps.hasSession(sessionId)) {
        return false
      }
      const targetItem = store.getState().removeItem(sessionId, itemId)
      if (!targetItem) return false

      drainingSessionIds.add(sessionId)
      let shouldChainNext = false
      let keepPendingAbortShield = false
      try {
        const wasRunning =
          deps.isSessionSending(sessionId) || observedRunningSessions.has(sessionId)
        if (wasRunning) {
          priorityInterruptingSessions.add(sessionId)
          pendingPriorityAbortSessions.add(sessionId)
          await deps.abortTurn(sessionId)
          observedRunningSessions.delete(sessionId)
          manualAbortedSessions.delete(sessionId)
          const settled = await waitUntilIdle(sessionId)
          if (!sessionStillExists(sessionId)) {
            pendingPriorityAbortSessions.delete(sessionId)
            return false
          }
          if (!settled) {
            pendingPriorityAbortSessions.delete(sessionId)
            store.getState().prependItem(sessionId, targetItem)
            const reason = '等待当前回合中止超时，已恢复至队列首位并暂停自动发送'
            store.getState().pauseSession(sessionId, reason)
            deps.onPaused?.(sessionId, reason)
            return false
          }
          keepPendingAbortShield = pendingPriorityAbortSessions.has(sessionId)
        }
        if (!sessionStillExists(sessionId)) {
          pendingPriorityAbortSessions.delete(sessionId)
          return false
        }
        const result = await dispatchQueuedItem(sessionId, targetItem, 'priority')
        if (!result.ok) {
          keepPendingAbortShield = false
          pendingPriorityAbortSessions.delete(sessionId)
          if (!sessionStillExists(sessionId)) return false
          store.getState().prependItem(sessionId, targetItem)
          const reason = result.pauseReason ?? '插队发送失败，已恢复至队列首位并暂停自动发送'
          store.getState().pauseSession(sessionId, reason)
          deps.onPaused?.(sessionId, reason)
          return false
        }
        shouldChainNext = result.chainNext
        return true
      } catch (err) {
        keepPendingAbortShield = false
        pendingPriorityAbortSessions.delete(sessionId)
        if (!sessionStillExists(sessionId)) return false
        store.getState().prependItem(sessionId, targetItem)
        const msg = err instanceof Error ? err.message : String(err)
        const reason = `插队发送失败（${msg}），已恢复至队列首位并暂停自动发送`
        store.getState().pauseSession(sessionId, reason)
        deps.onPaused?.(sessionId, reason)
        return false
      } finally {
        priorityInterruptingSessions.delete(sessionId)
        if (!keepPendingAbortShield) {
          pendingPriorityAbortSessions.delete(sessionId)
        }
        drainingSessionIds.delete(sessionId)
        if (
          shouldChainNext &&
          sessionStillExists(sessionId) &&
          hasQueuedItems(sessionId) &&
          !isPaused(sessionId)
        ) {
          scheduleMicrotask(() => {
            void drainNextOnce(sessionId)
          })
        }
      }
    },

    resetSessionTracking(sessionId: string) {
      observedRunningSessions.delete(sessionId)
      observedCompactingSessions.delete(sessionId)
      manualAbortedSessions.delete(sessionId)
      pendingPriorityAbortSessions.delete(sessionId)
      lastSeqBySession.delete(sessionId)
    },

    resetAll() {
      observedRunningSessions.clear()
      observedCompactingSessions.clear()
      manualAbortedSessions.clear()
      pendingPriorityAbortSessions.clear()
      lastSeqBySession.clear()
    }
  }
}
