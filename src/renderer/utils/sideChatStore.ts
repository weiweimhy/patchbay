import { create } from 'zustand'
import type { UnifiedMode } from '@shared/events'
import type { ChatMessage } from '@shared/types'
import {
  createChatQuoteItem,
  MAX_QUOTES_PER_COMPOSER,
  MAX_SELECTION_QUOTE_CHARS,
  upsertQuoteList,
  type ChatQuoteItem
} from './chatSelectionHelpers'
import {
  resolveHostScopedStorageKey,
  SIDE_CHAT_THREADS_STORAGE_KEY,
  subscribeDraftClear,
  subscribeHostStorageNamespaceChange,
  type StorageLike
} from './composerHelpers'

export const SIDE_CHAT_MIN_WIDTH = 300
export const SIDE_CHAT_MAX_WIDTH = 560
export const SIDE_CHAT_DEFAULT_WIDTH = 380

const SIDE_CHAT_WIDTH_STORAGE_KEY = 'patchbay.sideChat.width.v1'
export { SIDE_CHAT_THREADS_STORAGE_KEY }
const MAX_PERSISTED_SIDE_THREADS = 30

interface PersistedSideChatMeta {
  sideSessionId: string
  baseMessageCount: number
  mode: UnifiedMode
  updatedAt: number
}

export interface SideChatPendingAutoPrompt {
  text: string
  mode: UnifiedMode
}

export interface ParsedBtwCommand {
  /** Prompt body with leading `/btw` token stripped. Empty string for bare `/btw`. */
  question: string
}

/**
 * Parses a `/btw` side-question command from the main composer.
 * Matches `/btw` alone or `/btw <question>` (case-insensitive, supports newline after `/btw`).
 * Does NOT match longer command names like `/btw2` or `/btw-foo`.
 */
export function parseBtwCommand(raw: string): ParsedBtwCommand | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = /^\/btw(?:(?:\s+)([\s\S]*))?$/i.exec(trimmed)
  if (!match) return null
  return {
    question: (match[1] ?? '').trim()
  }
}

export interface MainSessionLiveStatusInput {
  focus?: string
  text?: string
  thinking?: string
  toolCalls?: ReadonlyArray<{
    name: string
    status?: string
    argsPreview?: string
  }>
  steps?: ReadonlyArray<{
    title: string
    status: string
  }>
}

/**
 * Builds a compact snapshot quote of an actively running main turn so a `/btw`
 * side-chat question (e.g. `/btw 现在状态`) can see live in-flight progress that
 * has not yet been persisted to `messages.json`.
 */
export function buildMainSessionLiveStatusQuote(
  streaming: MainSessionLiveStatusInput | null | undefined,
  opts?: { isSending?: boolean; isCompacting?: boolean }
): ChatQuoteItem | null {
  const lines: string[] = []
  if (opts?.isCompacting) {
    lines.push('阶段：正在压缩主会话上下文')
  } else if (streaming?.focus?.trim()) {
    lines.push(`阶段：${compactSummarySegment(streaming.focus.trim(), 140)}`)
  } else if (opts?.isSending) {
    lines.push('阶段：主会话正在生成中')
  }

  if (streaming?.steps && streaming.steps.length > 0) {
    const activeSteps = streaming.steps
      .filter((s) => s.status === 'in_progress' || s.status === 'pending')
      .slice(0, 3)
      .map((s) => `[${s.status}] ${compactSummarySegment(s.title, 80)}`)
    if (activeSteps.length > 0) {
      lines.push(`当前计划步骤：${activeSteps.join('；')}`)
    }
  }

  if (streaming?.toolCalls && streaming.toolCalls.length > 0) {
    const recentTools = streaming.toolCalls.slice(-3).map((tc) => {
      const status = tc.status ? `(${tc.status})` : ''
      const summary = tc.argsPreview?.trim()
        ? ` ${compactSummarySegment(tc.argsPreview.trim().replace(/\s+/g, ' '), 90)}`
        : ''
      return `${tc.name}${status}${summary}`
    })
    lines.push(`最近工具调用（共 ${streaming.toolCalls.length} 步）：${recentTools.join(' | ')}`)
  }

  const partialText = streaming?.text?.trim()
  if (partialText) {
    const tail =
      partialText.length > 360 ? `…${partialText.slice(-360).trimStart()}` : partialText
    lines.push(`主会话已输出片段：${tail}`)
  } else if (streaming?.thinking?.trim()) {
    const thinkingTail =
      streaming.thinking.trim().length > 220
        ? `…${streaming.thinking.trim().slice(-220).trimStart()}`
        : streaming.thinking.trim()
    lines.push(`主会话当前思考片段：${thinkingTail}`)
  }

  if (lines.length === 0) return null
  return createChatQuoteItem({
    text: `【主会话实时运行状态快照（尚未落盘）】\n${lines.join('\n')}`,
    role: 'checkpoint'
  })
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
  pendingAutoPrompt: SideChatPendingAutoPrompt | null
}

export interface SideChatStoreState {
  drawerWidth: number
  byMainSession: Record<string, SideChatThreadState>

  openWithQuote(mainSessionId: string, quote: ChatQuoteItem): void
  openWithReadOnlyAnalysis(
    mainSessionId: string,
    input: { prompt: string; quote?: ChatQuoteItem | null }
  ): void
  openWithBtw(
    mainSessionId: string,
    input: { question: string; quotes?: ChatQuoteItem[] }
  ): void
  consumePendingAutoPrompt(mainSessionId: string): SideChatPendingAutoPrompt | null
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
  reloadFromStorage(): void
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
    focusSignal: 0,
    pendingAutoPrompt: null
  }
}

function stripLeadingMarkdownBlockquotes(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  let idx = 0
  while (idx < lines.length) {
    const t = lines[idx]!.trim()
    if (t === '' || t.startsWith('>')) {
      idx++
    } else {
      break
    }
  }
  const rest = lines.slice(idx).join('\n').trim()
  return rest || raw.trim()
}

function compactSummarySegment(raw: string, maxChars: number): string {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Distills a side-chat thread into a single unified `ChatQuoteItem` (`role: 'checkpoint'`)
 * that can be attached to the main composer without overwriting the user's draft.
 */
export function buildSideChatSummaryQuote(
  messages: ReadonlyArray<Pick<ChatMessage, 'id' | 'role' | 'content'>>,
  opts?: { maxChars?: number; maxTurns?: number }
): ChatQuoteItem | null {
  const maxChars = Math.min(
    MAX_SELECTION_QUOTE_CHARS,
    Math.max(240, Math.floor(opts?.maxChars ?? 2200))
  )
  const maxTurns = Math.max(1, Math.floor(opts?.maxTurns ?? 4))

  const dialogue = messages.filter(
    (m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim().length > 0
  )
  if (dialogue.length === 0) return null

  interface QaTurn {
    question?: string
    answer?: string
  }

  const turns: QaTurn[] = []
  for (const msg of dialogue) {
    if (msg.role === 'user') {
      const cleaned = stripLeadingMarkdownBlockquotes(msg.content)
      turns.push({ question: cleaned })
    } else {
      const cleaned = msg.content.trim()
      const last = turns[turns.length - 1]
      if (last && last.answer === undefined) {
        last.answer = cleaned
      } else {
        turns.push({ answer: cleaned })
      }
    }
  }

  const totalTurns = turns.length
  const keptTurns = turns.slice(-maxTurns)
  const omittedCount = totalTurns - keptTurns.length
  const header =
    omittedCount > 0
      ? `【侧聊问答摘要（共 ${totalTurns} 轮，保留最近 ${keptTurns.length} 轮）】`
      : `【侧聊问答摘要（共 ${totalTurns} 轮）】`

  const budgetForBody = Math.max(180, maxChars - header.length - 16)
  const perTurnBudget = Math.max(120, Math.floor(budgetForBody / keptTurns.length))

  const blocks: string[] = []
  for (let i = 0; i < keptTurns.length; i++) {
    const turn = keptTurns[i]!
    const isLatest = i === keptTurns.length - 1
    // Give the final turn (usually the landed conclusion) extra room when multiple turns exist
    const turnCap = isLatest ? Math.max(perTurnBudget, Math.floor(budgetForBody * 0.55)) : perTurnBudget
    const qCap = turn.answer ? Math.min(220, Math.max(80, Math.floor(turnCap * 0.3))) : turnCap
    const aCap = Math.max(100, turnCap - qCap)
    const lines: string[] = []
    const prefix = keptTurns.length > 1 ? `${i + 1 + omittedCount}. ` : ''
    if (turn.question) {
      const singleLineQ = turn.question.replace(/\s+/g, ' ').trim()
      lines.push(`${prefix}提问：${compactSummarySegment(singleLineQ, qCap)}`)
    }
    if (turn.answer) {
      const label = turn.question ? '   结论：' : `${prefix}结论：`
      lines.push(`${label}${compactSummarySegment(turn.answer, aCap)}`)
    }
    if (lines.length > 0) {
      blocks.push(lines.join('\n'))
    }
  }

  if (blocks.length === 0) return null
  const combined = `${header}\n${blocks.join('\n')}`
  const clamped =
    combined.length <= maxChars
      ? combined
      : `${combined.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`

  const lastMsg = dialogue[dialogue.length - 1]!
  return createChatQuoteItem({
    text: clamped,
    messageId: lastMsg.id,
    role: 'checkpoint'
  })
}

function clampSideChatWidth(width: number): number {
  return Math.min(SIDE_CHAT_MAX_WIDTH, Math.max(SIDE_CHAT_MIN_WIDTH, Math.round(width)))
}

function resolveSideChatStorage(custom?: StorageLike | null): StorageLike | null {
  if (custom !== undefined) return custom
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

function readStoredWidth(customStorage?: StorageLike | null): number {
  const store = resolveSideChatStorage(customStorage)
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

function writeStoredWidth(width: number, customStorage?: StorageLike | null): void {
  const store = resolveSideChatStorage(customStorage)
  if (!store) return
  try {
    store.setItem(SIDE_CHAT_WIDTH_STORAGE_KEY, String(width))
  } catch {
    // Ignore storage errors
  }
}

function readPersistedThreads(
  customStorage?: StorageLike | null,
  hostNamespace?: string
): Record<string, SideChatThreadState> {
  const store = resolveSideChatStorage(customStorage)
  if (!store) return {}
  try {
    const raw = store.getItem(
      resolveHostScopedStorageKey(SIDE_CHAT_THREADS_STORAGE_KEY, hostNamespace)
    )
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, SideChatThreadState> = {}
    for (const [mainId, entry] of Object.entries(
      parsed as Record<string, Partial<PersistedSideChatMeta>>
    )) {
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

function writePersistedThreads(
  byMainSession: Record<string, SideChatThreadState>,
  customStorage?: StorageLike | null,
  hostNamespace?: string
): void {
  const store = resolveSideChatStorage(customStorage)
  if (!store) return
  try {
    const storageKey = resolveHostScopedStorageKey(SIDE_CHAT_THREADS_STORAGE_KEY, hostNamespace)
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
    if (entries.length === 0) {
      if (typeof store.removeItem === 'function') {
        store.removeItem(storageKey)
      } else {
        store.setItem(storageKey, '{}')
      }
      return
    }
    const trimmed = entries.slice(-MAX_PERSISTED_SIDE_THREADS)
    const payload: Record<string, PersistedSideChatMeta> = {}
    for (const [k, v] of trimmed) {
      payload[k] = v
    }
    store.setItem(storageKey, JSON.stringify(payload))
  } catch {
    // Ignore storage errors
  }
}

export function createSideChatStore(options?: {
  persist?: boolean
  storage?: StorageLike | null
}) {
  const persistEnabled = options?.persist !== false
  const customStorage = options?.storage
  const persistThreads = (byMain: Record<string, SideChatThreadState>) => {
    if (persistEnabled) writePersistedThreads(byMain, customStorage)
  }
  return create<SideChatStoreState>((set, get) => ({
    drawerWidth: persistEnabled ? readStoredWidth(customStorage) : SIDE_CHAT_DEFAULT_WIDTH,
    byMainSession: persistEnabled ? readPersistedThreads(customStorage) : {},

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

    openWithReadOnlyAnalysis(mainSessionId, input) {
      if (!mainSessionId || !input.prompt.trim()) return
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        const nextQuotes = input.quote
          ? upsertQuoteList(cur.quotes, input.quote, MAX_QUOTES_PER_COMPOSER)
          : cur.quotes
        const nextByMain: Record<string, SideChatThreadState> = {
          ...state.byMainSession,
          [mainSessionId]: {
            ...cur,
            open: true,
            mode: 'read-only',
            quotes: nextQuotes,
            pendingAutoPrompt: {
              text: input.prompt.trim(),
              mode: 'read-only'
            },
            focusSignal: cur.focusSignal + 1
          }
        }
        persistThreads(nextByMain)
        return { byMainSession: nextByMain }
      })
    },

    openWithBtw(mainSessionId, input) {
      if (!mainSessionId) return
      const trimmedQuestion = input.question.trim()
      const incomingQuotes = (input.quotes ?? []).filter(Boolean)
      set((state) => {
        const cur = state.byMainSession[mainSessionId] ?? createEmptyThreadState()
        let nextQuotes = cur.quotes
        for (const q of incomingQuotes) {
          nextQuotes = upsertQuoteList(nextQuotes, q, MAX_QUOTES_PER_COMPOSER)
        }
        const effectiveMode: UnifiedMode = cur.sideSessionId ? cur.mode : 'read-only'
        const hasAutoPrompt = trimmedQuestion.length > 0 || incomingQuotes.length > 0
        const nextByMain: Record<string, SideChatThreadState> = {
          ...state.byMainSession,
          [mainSessionId]: {
            ...cur,
            open: true,
            mode: effectiveMode,
            quotes: nextQuotes,
            pendingAutoPrompt: hasAutoPrompt
              ? {
                  text: trimmedQuestion || '请结合以上引用回答',
                  mode: effectiveMode
                }
              : cur.pendingAutoPrompt,
            focusSignal: cur.focusSignal + 1
          }
        }
        persistThreads(nextByMain)
        return { byMainSession: nextByMain }
      })
    },

    consumePendingAutoPrompt(mainSessionId) {
      if (!mainSessionId) return null
      const cur = get().byMainSession[mainSessionId]
      if (!cur?.pendingAutoPrompt) return null
      const pending = cur.pendingAutoPrompt
      set((state) => {
        const latest = state.byMainSession[mainSessionId]
        if (!latest?.pendingAutoPrompt) return state
        return {
          byMainSession: {
            ...state.byMainSession,
            [mainSessionId]: {
              ...latest,
              pendingAutoPrompt: null
            }
          }
        }
      })
      return pending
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
        persistThreads(nextByMain)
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
        persistThreads(nextByMain)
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
        persistThreads(nextByMain)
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
        persistThreads(nextByMain)
        return { byMainSession: nextByMain }
      })
    },

    setDrawerWidth(width, persist = false) {
      const clamped = clampSideChatWidth(width)
      if (persist && persistEnabled) writeStoredWidth(clamped, customStorage)
      set({ drawerWidth: clamped })
    },

    reloadFromStorage() {
      set({
        byMainSession: persistEnabled ? readPersistedThreads(customStorage) : {}
      })
    },

    reset() {
      persistThreads({})
      set({ byMainSession: {} })
    }
  }))
}

export const useSideChatStore = createSideChatStore({ persist: true })

// Wipe persisted side-chat bindings on remote sign-out / draft clear
subscribeDraftClear(() => {
  useSideChatStore.getState().reset()
})

// Isolate persisted side-chat bindings per host profile when switching hosts
subscribeHostStorageNamespaceChange(() => {
  useSideChatStore.getState().reloadFromStorage()
})
