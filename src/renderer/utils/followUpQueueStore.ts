import { create } from 'zustand'
import type { EventEnvelope } from '@shared/events'
import type { StagedAttachment } from '@shared/types'
import { subscribeDraftClear, type StorageLike } from './composerHelpers'

export const FOLLOW_UP_QUEUE_STORAGE_KEY = 'patchbay.composer.followupQueue.v1'
export const MAX_QUEUED_PROMPTS_PER_SESSION = 20
export const MAX_PERSISTED_QUEUE_SESSIONS = 30

export interface QueuedPromptItem {
  id: string
  text: string
  attachments?: StagedAttachment[]
  createdAt: number
}

export interface QueuePauseState {
  reason: string
  pausedAt: number
}

export interface PersistedQueuedPromptItem {
  id: string
  text: string
  createdAt: number
}

export type PersistedFollowUpQueueMap = Record<string, PersistedQueuedPromptItem[]>

export interface FollowUpQueueState {
  itemsBySession: Record<string, QueuedPromptItem[]>
  pausedBySession: Record<string, QueuePauseState | null>

  enqueue(
    sessionId: string,
    input: {
      text: string
      attachments?: StagedAttachment[]
      id?: string
      createdAt?: number
    }
  ): { item: QueuedPromptItem | null; trimmedCount: number }
  prependItem(sessionId: string, item: QueuedPromptItem): void
  updateItem(sessionId: string, itemId: string, nextText: string): boolean
  removeItem(sessionId: string, itemId: string): QueuedPromptItem | null
  moveItem(sessionId: string, fromIndex: number, toIndex: number): boolean
  clearSession(sessionId: string): void
  clearAll(): void
  pauseSession(sessionId: string, reason: string, pausedAt?: number): void
  resumeSession(sessionId: string): void
  shiftNext(sessionId: string): QueuedPromptItem | null
  pruneSessions(validSessionIds: ReadonlySet<string>): void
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
 * Safely restores lightweight per-session text queues from localStorage.
 * Corrupt JSON or invalid entries are silently skipped, and per-session / total session
 * caps are enforced deterministically.
 */
export function readPersistedFollowUpQueues(
  customStorage?: StorageLike | null,
  maxItemsPerSession = MAX_QUEUED_PROMPTS_PER_SESSION,
  maxPersistedSessions = MAX_PERSISTED_QUEUE_SESSIONS
): Record<string, QueuedPromptItem[]> {
  const storage = resolveStorage(customStorage)
  if (!storage) return {}
  try {
    const raw = storage.getItem(FOLLOW_UP_QUEUE_STORAGE_KEY)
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
        if (!text) continue
        const rawId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : defaultCreateQueueItemId()
        const id = seenIds.has(rawId) ? defaultCreateQueueItemId() : rawId
        seenIds.add(id)
        const createdAt =
          typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0
        items.push({ id, text, createdAt })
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
 * Persists lightweight text-only follow-up queues to localStorage (omitting attachments).
 */
export function writePersistedFollowUpQueues(
  itemsBySession: Record<string, QueuedPromptItem[]>,
  customStorage?: StorageLike | null,
  maxItemsPerSession = MAX_QUEUED_PROMPTS_PER_SESSION,
  maxPersistedSessions = MAX_PERSISTED_QUEUE_SESSIONS
): void {
  const storage = resolveStorage(customStorage)
  if (!storage) return
  try {
    const entries: Array<[string, PersistedQueuedPromptItem[], number]> = []
    for (const [sessionId, list] of Object.entries(itemsBySession)) {
      if (!sessionId || !Array.isArray(list) || list.length === 0) continue
      const compact: PersistedQueuedPromptItem[] = []
      for (const item of list) {
        const text = item.text.trim()
        if (!text) continue
        compact.push({
          id: item.id,
          text,
          createdAt: item.createdAt
        })
      }
      if (compact.length === 0) continue
      const capped = compact.slice(-Math.max(1, maxItemsPerSession))
      const latestAt = capped.reduce((acc, item) => Math.max(acc, item.createdAt), 0)
      entries.push([sessionId, capped, latestAt])
    }
    if (entries.length === 0) {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(FOLLOW_UP_QUEUE_STORAGE_KEY)
      } else {
        storage.setItem(FOLLOW_UP_QUEUE_STORAGE_KEY, '{}')
      }
      return
    }
    entries.sort((a, b) => b[2] - a[2])
    const payload: PersistedFollowUpQueueMap = {}
    for (const [sessionId, items] of entries.slice(0, Math.max(1, maxPersistedSessions))) {
      payload[sessionId] = items
    }
    storage.setItem(FOLLOW_UP_QUEUE_STORAGE_KEY, JSON.stringify(payload))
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
      if (!trimmedText && !cleanAttachments) {
        return { item: null, trimmedCount: 0 }
      }
      const item: QueuedPromptItem = {
        id: input.id ?? createId(),
        text: trimmedText,
        attachments: cleanAttachments,
        createdAt: input.createdAt ?? now()
      }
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
      if (!sessionId || !itemId) return false
      const list = get().itemsBySession[sessionId]
      if (!list || list.length === 0) return false
      const idx = list.findIndex((item) => item.id === itemId)
      if (idx < 0) return false
      const target = list[idx]!
      const trimmed = nextText.trim()
      if (!trimmed && (!target.attachments || target.attachments.length === 0)) {
        return false
      }
      if (target.text === trimmed) return true
      set((state) => {
        const cur = state.itemsBySession[sessionId] ?? []
        const nextList = cur.map((entry) =>
          entry.id === itemId ? { ...entry, text: trimmed } : entry
        )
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
    }
  }))
}

export type FollowUpQueueStoreApi = ReturnType<typeof createFollowUpQueueStore>

export const useFollowUpQueueStore = createFollowUpQueueStore()

// Clear persisted follow-up queues whenever remote sign-out wipes composer drafts
subscribeDraftClear(() => {
  useFollowUpQueueStore.getState().clearAll()
})

export type FollowUpResumeOutcome = 'drained' | 'resumed-waiting' | 'blocked' | 'empty'

export interface FollowUpDrainControllerDeps {
  store: FollowUpQueueStoreApi
  isSessionSending: (sessionId: string) => boolean
  getPendingApprovalCount: (sessionId: string) => number
  hasBlockingError: (sessionId: string) => boolean
  isCompacting: (sessionId: string) => boolean
  hasSession?: (sessionId: string) => boolean
  sendQueuedPrompt: (sessionId: string, item: QueuedPromptItem) => Promise<boolean>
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
  const observedRunningSessions = new Set<string>()
  const observedCompactingSessions = new Set<string>()
  const manualAbortedSessions = new Set<string>()
  const lastSeqBySession = new Map<string, number>()
  const scheduleMicrotask = deps.scheduleMicrotask ?? defaultScheduleMicrotask
  const waitStep = deps.waitStep ?? defaultWaitStep
  const maxAbortSettleSteps = Math.max(1, deps.maxAbortSettleSteps ?? 20)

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

  const drainNextOnce = async (sessionId: string): Promise<boolean> => {
    if (!canSafelySendNow(sessionId)) return false
    drainingSessionIds.add(sessionId)
    let shifted: QueuedPromptItem | null = null
    try {
      shifted = store.getState().shiftNext(sessionId)
      if (!shifted) return false
      const ok = await deps.sendQueuedPrompt(sessionId, shifted)
      if (!ok) {
        store.getState().prependItem(sessionId, shifted)
        const reason = '自动发送下一条追问失败，待发队列已自动暂停'
        store.getState().pauseSession(sessionId, reason)
        deps.onPaused?.(sessionId, reason)
        return false
      }
      observedRunningSessions.add(sessionId)
      deps.onDrained?.(sessionId, shifted, 'auto')
      return true
    } catch (err) {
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
    }
  }

  const waitUntilIdle = async (sessionId: string): Promise<void> => {
    for (let step = 0; step < maxAbortSettleSteps; step++) {
      if (!deps.isSessionSending(sessionId)) {
        // Yield once so backend abortTurn cleanup can finalize activeTurns before re-sending
        await waitStep()
        return
      }
      await waitStep()
    }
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
            return
          }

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
      try {
        const wasRunning =
          deps.isSessionSending(sessionId) || observedRunningSessions.has(sessionId)
        if (wasRunning) {
          priorityInterruptingSessions.add(sessionId)
          try {
            await deps.abortTurn(sessionId)
            observedRunningSessions.delete(sessionId)
            manualAbortedSessions.delete(sessionId)
            await waitUntilIdle(sessionId)
          } finally {
            priorityInterruptingSessions.delete(sessionId)
          }
        }
        const ok = await deps.sendQueuedPrompt(sessionId, targetItem)
        if (!ok) {
          store.getState().prependItem(sessionId, targetItem)
          const reason = '插队发送失败，已恢复至队列首位并暂停自动发送'
          store.getState().pauseSession(sessionId, reason)
          deps.onPaused?.(sessionId, reason)
          return false
        }
        observedRunningSessions.add(sessionId)
        deps.onDrained?.(sessionId, targetItem, 'priority')
        return true
      } catch (err) {
        store.getState().prependItem(sessionId, targetItem)
        const msg = err instanceof Error ? err.message : String(err)
        const reason = `插队发送失败（${msg}），已恢复至队列首位并暂停自动发送`
        store.getState().pauseSession(sessionId, reason)
        deps.onPaused?.(sessionId, reason)
        return false
      } finally {
        priorityInterruptingSessions.delete(sessionId)
        drainingSessionIds.delete(sessionId)
      }
    },

    resetSessionTracking(sessionId: string) {
      observedRunningSessions.delete(sessionId)
      manualAbortedSessions.delete(sessionId)
      lastSeqBySession.delete(sessionId)
    }
  }
}
