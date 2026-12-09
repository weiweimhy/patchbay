import { create } from 'zustand'
import type { SessionSearchMatchedField } from '@shared/types'

export const GLOBAL_SEARCH_HISTORY_STORAGE_KEY = 'patchbay:global-search-history:v1'
export const GLOBAL_SEARCH_HISTORY_LIMIT = 10

export interface GlobalSearchStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface GlobalSearchJumpTarget {
  sessionId: string
  messageIndex: number
  messageId: string
  matchedField?: SessionSearchMatchedField
  nonce: number
}

export interface SnippetHighlightSegment {
  text: string
  highlight: boolean
}

function resolveDefaultStorage(): GlobalSearchStorageLike | null {
  try {
    const g = globalThis as { localStorage?: Partial<GlobalSearchStorageLike> }
    if (
      g.localStorage &&
      typeof g.localStorage.getItem === 'function' &&
      typeof g.localStorage.setItem === 'function'
    ) {
      return g.localStorage as GlobalSearchStorageLike
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return null
}

export function normalizeRecentSearchQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').slice(0, 500)
}

export function addRecentSearchHistory(
  existing: readonly string[],
  rawQuery: string,
  limit = GLOBAL_SEARCH_HISTORY_LIMIT
): string[] {
  const normalized = normalizeRecentSearchQuery(rawQuery)
  if (!normalized) return [...existing].slice(0, Math.max(1, limit))

  const lower = normalized.toLowerCase()
  const filtered = existing.filter((item) => normalizeRecentSearchQuery(item).toLowerCase() !== lower)
  return [normalized, ...filtered].slice(0, Math.max(1, limit))
}

export function removeRecentSearchHistoryItem(
  existing: readonly string[],
  query: string
): string[] {
  const target = normalizeRecentSearchQuery(query).toLowerCase()
  if (!target) return [...existing]
  return existing.filter((item) => normalizeRecentSearchQuery(item).toLowerCase() !== target)
}

export function loadRecentSearchHistory(
  storage: GlobalSearchStorageLike | null = resolveDefaultStorage(),
  limit = GLOBAL_SEARCH_HISTORY_LIMIT
): string[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(GLOBAL_SEARCH_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const normalized = normalizeRecentSearchQuery(item)
      if (!normalized) continue
      const key = normalized.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(normalized)
      if (out.length >= Math.max(1, limit)) break
    }
    return out
  } catch {
    return []
  }
}

export function saveRecentSearchHistory(
  list: readonly string[],
  storage: GlobalSearchStorageLike | null = resolveDefaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(
      GLOBAL_SEARCH_HISTORY_STORAGE_KEY,
      JSON.stringify(list.slice(0, GLOBAL_SEARCH_HISTORY_LIMIT))
    )
  } catch {
    // Ignore quota or disabled storage errors
  }
}

export function buildSearchSnippetSegments(
  snippet: string,
  matchRanges?: readonly { start: number; end: number }[],
  matchStart?: number,
  matchEnd?: number
): SnippetHighlightSegment[] {
  if (!snippet) return []
  const rawRanges =
    Array.isArray(matchRanges) && matchRanges.length > 0
      ? matchRanges
      : typeof matchStart === 'number' && typeof matchEnd === 'number' && matchEnd > matchStart
        ? [{ start: matchStart, end: matchEnd }]
        : []

  const clamped = rawRanges
    .map((r) => ({
      start: Math.max(0, Math.min(snippet.length, Math.floor(r.start))),
      end: Math.max(0, Math.min(snippet.length, Math.floor(r.end)))
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end)

  if (clamped.length === 0) {
    return [{ text: snippet, highlight: false }]
  }

  const merged: Array<{ start: number; end: number }> = [clamped[0]!]
  for (let i = 1; i < clamped.length; i++) {
    const cur = clamped[i]!
    const prev = merged[merged.length - 1]!
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end)
    } else {
      merged.push({ ...cur })
    }
  }

  const segments: SnippetHighlightSegment[] = []
  let cursor = 0
  for (const range of merged) {
    if (range.start > cursor) {
      segments.push({ text: snippet.slice(cursor, range.start), highlight: false })
    }
    segments.push({ text: snippet.slice(range.start, range.end), highlight: true })
    cursor = range.end
  }
  if (cursor < snippet.length) {
    segments.push({ text: snippet.slice(cursor), highlight: false })
  }
  return segments
}

/**
 * Resolves a global search jump target against the loaded messages array.
 * Prefers exact `messageId` match (resilient to intermediate appends/deletes),
 * falling back to `messageIndex` when within bounds.
 */
export function resolveJumpTargetMessage(
  messages: readonly { id: string }[],
  target: Pick<GlobalSearchJumpTarget, 'messageId' | 'messageIndex'>
): { messageIndex: number; messageId: string } | null {
  if (messages.length === 0) return null
  if (target.messageId) {
    const byId = messages.findIndex((m) => m.id === target.messageId)
    if (byId >= 0) {
      return { messageIndex: byId, messageId: messages[byId]!.id }
    }
  }
  if (
    Number.isInteger(target.messageIndex) &&
    target.messageIndex >= 0 &&
    target.messageIndex < messages.length
  ) {
    return {
      messageIndex: target.messageIndex,
      messageId: messages[target.messageIndex]!.id
    }
  }
  return null
}

export interface GlobalSearchStoreState {
  open: boolean
  initialQuery: string
  recentQueries: string[]
  pendingJump: GlobalSearchJumpTarget | null
  openModal(initialQuery?: string): void
  closeModal(): void
  recordHistory(query: string): void
  removeHistoryItem(query: string): void
  clearHistory(): void
  requestJump(target: Omit<GlobalSearchJumpTarget, 'nonce'>): number
  consumeJump(nonce: number): void
  resetTransient(): void
}

let nextJumpNonce = 1

export function createGlobalSearchStore(storage?: GlobalSearchStorageLike | null) {
  const effectiveStorage = storage === undefined ? resolveDefaultStorage() : storage

  return create<GlobalSearchStoreState>((set, get) => ({
    open: false,
    initialQuery: '',
    recentQueries: loadRecentSearchHistory(effectiveStorage),
    pendingJump: null,

    openModal(initialQuery) {
      set((state) => ({
        open: true,
        initialQuery: typeof initialQuery === 'string' ? initialQuery : state.initialQuery,
        recentQueries: loadRecentSearchHistory(effectiveStorage)
      }))
    },

    closeModal() {
      set({ open: false })
    },

    recordHistory(query) {
      const next = addRecentSearchHistory(get().recentQueries, query)
      saveRecentSearchHistory(next, effectiveStorage)
      set({ recentQueries: next })
    },

    removeHistoryItem(query) {
      const next = removeRecentSearchHistoryItem(get().recentQueries, query)
      saveRecentSearchHistory(next, effectiveStorage)
      set({ recentQueries: next })
    },

    clearHistory() {
      saveRecentSearchHistory([], effectiveStorage)
      set({ recentQueries: [] })
    },

    requestJump(target) {
      const nonce = nextJumpNonce++
      set({
        pendingJump: {
          ...target,
          nonce
        }
      })
      return nonce
    },

    consumeJump(nonce) {
      const current = get().pendingJump
      if (current && current.nonce === nonce) {
        set({ pendingJump: null })
      }
    },

    resetTransient() {
      set({ open: false, initialQuery: '', pendingJump: null })
    }
  }))
}

export const useGlobalSearchStore = createGlobalSearchStore()
