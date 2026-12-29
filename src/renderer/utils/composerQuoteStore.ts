import { create } from 'zustand'
import {
  MAX_QUOTES_PER_COMPOSER,
  upsertQuoteList,
  type ChatQuoteItem
} from './chatSelectionHelpers'
import {
  subscribeDraftClear,
  subscribeHostStorageNamespaceChange
} from './composerHelpers'

export interface ComposerQuoteStoreState {
  bySession: Record<string, ChatQuoteItem[]>
  focusNonceBySession: Record<string, number>
  addQuote(sessionId: string, quote: ChatQuoteItem): void
  removeQuote(sessionId: string, quoteId: string): void
  clearQuotes(sessionId: string): void
  setQuotes(sessionId: string, quotes: ChatQuoteItem[]): void
  omitSessions(removedIds: ReadonlyArray<string>): void
  reset(): void
}

export function createComposerQuoteStore() {
  return create<ComposerQuoteStoreState>((set) => ({
    bySession: {},
    focusNonceBySession: {},

    addQuote(sessionId, quote) {
      if (!sessionId) return
      set((state) => ({
        bySession: {
          ...state.bySession,
          [sessionId]: upsertQuoteList(
            state.bySession[sessionId] ?? [],
            quote,
            MAX_QUOTES_PER_COMPOSER
          )
        },
        focusNonceBySession: {
          ...state.focusNonceBySession,
          [sessionId]: (state.focusNonceBySession[sessionId] ?? 0) + 1
        }
      }))
    },

    removeQuote(sessionId, quoteId) {
      if (!sessionId) return
      set((state) => {
        const cur = state.bySession[sessionId]
        if (!cur) return state
        const next = cur.filter((q) => q.id !== quoteId)
        if (next.length === cur.length) return state
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: next
          }
        }
      })
    },

    clearQuotes(sessionId) {
      if (!sessionId) return
      set((state) => {
        if (!state.bySession[sessionId]?.length) return state
        const next = { ...state.bySession }
        delete next[sessionId]
        return { bySession: next }
      })
    },

    setQuotes(sessionId, quotes) {
      if (!sessionId) return
      set((state) => {
        if (quotes.length === 0) {
          if (!state.bySession[sessionId]?.length) return state
          const next = { ...state.bySession }
          delete next[sessionId]
          return { bySession: next }
        }
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: [...quotes]
          }
        }
      })
    },

    omitSessions(removedIds) {
      if (removedIds.length === 0) return
      set((state) => {
        let changed = false
        const nextBySession = { ...state.bySession }
        const nextFocus = { ...state.focusNonceBySession }
        for (const id of removedIds) {
          if (id in nextBySession) {
            delete nextBySession[id]
            changed = true
          }
          if (id in nextFocus) {
            delete nextFocus[id]
            changed = true
          }
        }
        if (!changed) return state
        return {
          bySession: nextBySession,
          focusNonceBySession: nextFocus
        }
      })
    },

    reset() {
      set({ bySession: {}, focusNonceBySession: {} })
    }
  }))
}

export const useComposerQuoteStore = createComposerQuoteStore()

subscribeDraftClear(() => {
  useComposerQuoteStore.getState().reset()
})

subscribeHostStorageNamespaceChange(() => {
  useComposerQuoteStore.getState().reset()
})
