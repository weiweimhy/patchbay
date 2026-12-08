import { create } from 'zustand'
import type { UnifiedMode } from '@shared/events'
import {
  MAX_QUOTES_PER_COMPOSER,
  upsertQuoteList,
  type ChatQuoteItem
} from './chatSelectionHelpers'

export const SIDE_CHAT_MIN_WIDTH = 300
export const SIDE_CHAT_MAX_WIDTH = 560
export const SIDE_CHAT_DEFAULT_WIDTH = 380

const SIDE_CHAT_WIDTH_STORAGE_KEY = 'patchbay.sideChat.width.v1'
const SIDE_CHAT_THREADS_STORAGE_KEY = 'patchbay.sideChat.threads.v1'
const MAX_PERSISTED_SIDE_THREADS = 30

interface PersistedSideChatMeta {
  sideSessionId: string
  baseMessageCount: number
  mode: UnifiedMode
  updatedAt: number
}

export interface SideChatThreadState {
  open: boolean
  sideSessionId: string | null
  baseMessageCount: number
  quotes: ChatQuoteItem[]
  draft: string
  sourceMessageId: string | null
  mode: UnifiedMode
  focusSignal: number
}

export interface SideChatStoreState {
  drawerWidth: number
  byMainSession: Record<string, SideChatThreadState>

  openWithQuote(mainSessionId: string, quote: ChatQuoteItem): void
  openEmpty(mainSessionId: string): void
  setOpen(mainSessionId: string, open: boolean): void
  toggleOpen(mainSessionId: string): void
  setDraft(mainSessionId: string, draft: string): void
  addQuote(mainSessionId: string, quote: ChatQuoteItem): void
  removeQuote(mainSessionId: string, quoteId: string): void
  clearQuotes(mainSessionId: string): void
  setMode(mainSessionId: string, mode: UnifiedMode): void
  bindSideSession(
    mainSessionId: string,
    sideSessionId: string,
    baseMessageCount: number,
    mode?: UnifiedMode
  ): void
  resetThread(mainSessionId: string, opts?: { keepOpen?: boolean }): void
  pruneMissingSessions(validSessionIds: ReadonlySet<string>): void
  setDrawerWidth(width: number, persist?: boolean): void
  reset(): void
}

function createEmptyThreadState(persisted?: PersistedSideChatMeta): SideChatThreadState {
  return {
    open: false,
    sideSessionId: persisted?.sideSessionId ?? null,
    baseMessageCount: Math.max(0, persisted?.baseMessageCount ?? 0),
    quotes: [],
    draft: '',
    sourceMessageId: null,
    mode: persisted?.mode ?? 'read-only',
    focusSignal: 0
  }
}

function clampSideChatWidth(width: number): number {
  return Math.min(SIDE_CHAT_MAX_WIDTH, Math.max(SIDE_CHAT_MIN_WIDTH, Math.round(width)))
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function getDefaultStorage(): StorageLike | null {
  const candidate = (globalThis as { localStorage?: unknown }).localStorage
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as StorageLike).getItem === 'function' &&
    typeof (candidate as StorageLike).setItem === 'function'
  ) {
    return candidate as StorageLike
  }
  return null
}

function readStoredWidth(): number {
  const store = getDefaultStorage()
  if (!store) return SIDE_CHAT_DEFAULT_WIDTH
  try {
    const raw = store.getItem(SIDE_CHAT_WIDTH_STORAGE_KEY)
    if (!raw) return SIDE_CHAT_DEFAULT_WIDTH
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return SIDE_CHAT_DEFAULT_WIDTH
    return clampSideChatWidth(parsed)
  } catch {
    return SIDE_CHAT_DEFAULT_WIDTH
  }
}

function writeStoredWidth(width: number): void {
  const store = getDefaultStorage()
  if (!store) return
  try {
    store.setItem(SIDE_CHAT_WIDTH_STORAGE_KEY, String(width))
  } catch {
    // Ignore storage errors
  }
}

function readPersistedThreads(): Record<string, SideChatThreadState> {
  const store = getDefaultStorage()
  if (!store) return {}
  try {
    const raw = store.getItem(SIDE_CHAT_THREADS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, Partial<PersistedSideChatMeta>>
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, SideChatThreadState> = {}
    for (const [mainId, entry] of Object.entries(parsed)) {
      if (!mainId || !entry || typeof entry.sideSessionId !== 'string' || !entry.sideSessionId) {
        continue
      }
      const mode: UnifiedMode =
        entry.mode === 'approve-edits' || entry.mode === 'auto' || entry.mode === 'turbo'
          ? entry.mode
          : 'read-only'
      out[mainId] = createEmptyThreadState({
        sideSessionId: entry.sideSessionId,
        baseMessageCount:
          typeof entry.baseMessageCount === 'number' && Number.isFinite(entry.baseMessageCount)
            ? Math.max(0, Math.floor(entry.baseMessageCount))
            : 0,
        mode,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now()
      })
    }
    return out
  } catch {
    return {}
  }
}

function writePersistedThreads(byMainSession: Record<string, SideChatThreadState>): void {
  const store = getDefaultStorage()
  if (!store) return
  try {
    const entries: Array<[string, PersistedSideChatMeta]> = []
    for (const [mainId, thread] of Object.entries(byMainSession)) {
      if (!thread.sideSessionId) continue
      entries.push([
        mainId,
        {
          sideSessionId: thread.sideSessionId,
          baseMessageCount: thread.baseMessageCount,
          mode: thread.mode,
          updatedAt: Date.now()
        }
      ])
    }
    const trimmed = entries.slice(-MAX_PERSISTED_SIDE_THREADS)
    const payload: Record<string, PersistedSideChatMeta> = {}
    for (const [k, v] of trimmed) {
      payload[k] = v
    }
    store.setItem(SIDE_CHAT_THREADS_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage errors
  }
}

export function createSideChatStore(options?: { persist?: boolean }) {
  const persistEnabled = options?.persist !== false
  return create<SideChatStoreState>((set) => ({
    drawerWidth: persistEnabled ? readStoredWidth() : SIDE_CHAT_DEFAULT_WIDTH,
    byMainSession: persistEnabled ? readPersistedThreads() : {},

    openWithQuote(mainSessionId, quote) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        const nextThread: SideChatThreadState = {
          ...cur,
          open: true,
          quotes: upsertQuoteList(cur.quotes, quote, MAX_QUOTES_PER_COMPOSER),
          sourceMessageId: quote.messageId ?? cur.sourceMessageId,
          focusSignal: cur.focusSignal + 1
        }
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: nextThread
          }
        }
      })
    },

    openEmpty(mainSessionId) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: {
              ...cur,
              open: true,
              focusSignal: cur.focusSignal + 1
            }
          }
        }
      })
    },

    setOpen(mainSessionId, open) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        if (cur.open === open) return state
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: {
              ...cur,
              open,
              focusSignal: open ? cur.focusSignal + 1 : cur.focusSignal
            }
          }
        }
      })
    },

    toggleOpen(mainSessionId) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        const nextOpen = !cur.open
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: {
              ...cur,
              open: nextOpen,
              focusSignal: nextOpen ? cur.focusSignal + 1 : cur.focusSignal
            }
          }
        }
      })
    },

    setDraft(mainSessionId, draft) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        if (cur.draft === draft) return state
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: { ...cur, draft }
          }
        }
      })
    },

    addQuote(mainSessionId, quote) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: {
              ...cur,
              quotes: upsertQuoteList(cur.quotes, quote, MAX_QUOTES_PER_COMPOSER),
              sourceMessageId: quote.messageId ?? cur.sourceMessageId
            }
          }
        }
      })
    },

    removeQuote(mainSessionId, quoteId) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId]
        if (!cur) return state
        const nextQuotes = cur.quotes.filter((q) => q.id !== quoteId)
        if (nextQuotes.length === cur.quotes.length) return state
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: { ...cur, quotes: nextQuotes }
          }
        }
      })
    },

    clearQuotes(mainSessionId) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId]
        if (!cur || cur.quotes.length === 0) return state
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: { ...cur, quotes: [] }
          }
        }
      })
    },

    setMode(mainSessionId, mode) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        if (cur.mode === mode) return state
        const nextByMain = {
          ...state.byMainSession,
          [mainSessionId]: { ...cur, mode }
        }
        if (persistEnabled) writePersistedThreads(nextByMain)
        return { byMainSession: nextByMain }
      })
    },

    bindSideSession(mainSessionId, sideSessionId, baseMessageCount, mode) {
      if (!mainSessionId || !sideSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        const nextByMain: Record<string, SideChatThreadState> = {
          ...state.byMainSession,
          [mainSessionId]: {
            ...cur,
            sideSessionId,
            baseMessageCount: Math.max(0, Math.floor(baseMessageCount)),
            mode: mode ?? cur.mode
          }
        }
        if (persistEnabled) writePersistedThreads(nextByMain)
        return { byMainSession: nextByMain }
      })
    },

    resetThread(mainSessionId, opts) {
      if (!mainSessionId) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId]
        const keepOpen = opts?.keepOpen ?? cur?.open ?? false
        const nextByMain: Record<string, SideChatThreadState> = {
          ...state.byMainSession,
          [mainSessionId]: {
            ...createEmptyThreadState(),
            open: keepOpen,
            focusSignal: keepOpen ? (cur?.focusSignal ?? 0) + 1 : 0
          }
        }
        if (persistEnabled) writePersistedThreads(nextByMain)
        return { byMainSession: nextByMain }
      })
    },

    pruneMissingSessions(validSessionIds) {
      set((state) => {
        let changed = false
        const nextByMain: Record<string, SideChatThreadState> = {}
        for (const [mainId, thread] of Object.entries(state.byMainSession)) {
          if (!validSessionIds.has(mainId)) {
            changed = true
            continue
          }
          if (thread.sideSessionId && !validSessionIds.has(thread.sideSessionId)) {
            changed = true
            nextByMain[mainId] = {
              ...thread,
              sideSessionId: null,
              baseMessageCount: 0
            }
          } else {
            nextByMain[mainId] = thread
          }
        }
        if (!changed) return state
        if (persistEnabled) writePersistedThreads(nextByMain)
        return { byMainSession: nextByMain }
      })
    },

    setDrawerWidth(width, persist = false) {
      const clamped = clampSideChatWidth(width)
      if (persist && persistEnabled) writeStoredWidth(clamped)
      set({ drawerWidth: clamped })
    },

    reset() {
      set({ byMainSession: {} })
    }
  }))
}

export const useSideChatStore = createSideChatStore({ persist: true })
