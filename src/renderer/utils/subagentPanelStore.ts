import { create } from 'zustand'
import type { ChatMessage, ChatToolCallItem, SessionSubagentsSnapshot } from '@shared/types'
import type { StorageLike } from './composerHelpers'

export const SUBAGENT_PANEL_MIN_WIDTH = 320
export const SUBAGENT_PANEL_MAX_WIDTH = 640
export const SUBAGENT_PANEL_DEFAULT_WIDTH = 420

const SUBAGENT_PANEL_WIDTH_STORAGE_KEY = 'patchbay.subagentPanel.width.v1'

function getBrowserStorage(): StorageLike | null {
  try {
    const g = globalThis as { localStorage?: StorageLike }
    return g.localStorage ?? null
  } catch {
    return null
  }
}

function clampPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return SUBAGENT_PANEL_DEFAULT_WIDTH
  return Math.min(SUBAGENT_PANEL_MAX_WIDTH, Math.max(SUBAGENT_PANEL_MIN_WIDTH, Math.round(width)))
}

function loadStoredPanelWidth(storage: StorageLike | null): number {
  if (!storage) return SUBAGENT_PANEL_DEFAULT_WIDTH
  try {
    const raw = storage.getItem(SUBAGENT_PANEL_WIDTH_STORAGE_KEY)
    if (!raw) return SUBAGENT_PANEL_DEFAULT_WIDTH
    return clampPanelWidth(Number(raw))
  } catch {
    return SUBAGENT_PANEL_DEFAULT_WIDTH
  }
}

function saveStoredPanelWidth(storage: StorageLike | null, width: number): void {
  if (!storage) return
  try {
    storage.setItem(SUBAGENT_PANEL_WIDTH_STORAGE_KEY, String(clampPanelWidth(width)))
  } catch {
    // ignore storage errors
  }
}

export function isSubagentToolCall(tc: Pick<ChatToolCallItem, 'name'>): boolean {
  const lower = (tc.name || '').trim().toLowerCase()
  if (!lower) return false
  return (
    lower === 'invoke_subagent' ||
    lower === 'run invoke_subagent' ||
    lower.endsWith(' invoke_subagent') ||
    lower === 'collabagenttoolcall' ||
    lower.startsWith('collabagenttoolcall:') ||
    lower === 'subagentactivity' ||
    lower === 'spawnagent'
  )
}

export function isSubagentSpawnToolCall(tc: Pick<ChatToolCallItem, 'name' | 'argsPreview'>): boolean {
  const lower = (tc.name || '').trim().toLowerCase()
  if (
    lower === 'invoke_subagent' ||
    lower === 'run invoke_subagent' ||
    lower.endsWith(' invoke_subagent') ||
    lower === 'spawnagent' ||
    lower === 'collabagenttoolcall:spawnagent'
  ) {
    return true
  }
  if (lower === 'subagentactivity') {
    return !tc.argsPreview || /"kind"\s*:\s*"started"/i.test(tc.argsPreview)
  }
  return false
}

export function collectSubagentToolCalls(
  messages: ReadonlyArray<Pick<ChatMessage, 'toolCalls'>> | undefined,
  streamingToolCalls?: ReadonlyArray<ChatToolCallItem> | undefined
): ChatToolCallItem[] {
  const out: ChatToolCallItem[] = []
  const seen = new Set<string>()
  if (messages) {
    for (const msg of messages) {
      if (!msg.toolCalls || msg.toolCalls.length === 0) continue
      for (const tc of msg.toolCalls) {
        if (!isSubagentToolCall(tc) || seen.has(tc.callId)) continue
        seen.add(tc.callId)
        out.push(tc)
      }
    }
  }
  if (streamingToolCalls) {
    for (const tc of streamingToolCalls) {
      if (!isSubagentToolCall(tc)) continue
      const idx = out.findIndex((existing) => existing.callId === tc.callId)
      if (idx >= 0) {
        out[idx] = tc
      } else {
        seen.add(tc.callId)
        out.push(tc)
      }
    }
  }
  return out
}

export interface SessionSubagentPanelState {
  open: boolean
  selectedSubagentId: string | null
  pendingCallId: string | null
  /** Number of spawn tool calls present when user explicitly closed the panel. */
  dismissedSpawnCount: number
  /** Highest spawn tool call count we already auto-opened for in this session. */
  lastAutoOpenedSpawnCount: number
  snapshot: SessionSubagentsSnapshot | null
  loading: boolean
  error: string | null
}

function defaultSessionPanelState(): SessionSubagentPanelState {
  return {
    open: false,
    selectedSubagentId: null,
    pendingCallId: null,
    dismissedSpawnCount: 0,
    lastAutoOpenedSpawnCount: 0,
    snapshot: null,
    loading: false,
    error: null
  }
}

export interface SubagentPanelStoreState {
  width: number
  bySession: Record<string, SessionSubagentPanelState>
  setWidth: (width: number, persist?: boolean) => void
  openPanel: (
    sessionId: string,
    opts?: { subagentId?: string | null; callId?: string | null }
  ) => void
  closePanel: (sessionId: string, currentSpawnCount?: number) => void
  togglePanel: (sessionId: string, currentSpawnCount?: number) => boolean
  selectSubagent: (sessionId: string, subagentId: string | null) => void
  maybeAutoOpenForNewSpawn: (
    sessionId: string,
    spawnCount: number,
    opts?: { blockedByOtherDrawer?: boolean }
  ) => boolean
  setSnapshot: (sessionId: string, snapshot: SessionSubagentsSnapshot) => void
  setLoading: (sessionId: string, loading: boolean) => void
  setError: (sessionId: string, error: string | null) => void
  pruneMissingSessions: (validSessionIds: ReadonlySet<string>) => void
}

export function createSubagentPanelStore(storage: StorageLike | null = getBrowserStorage()) {
  return create<SubagentPanelStoreState>((set, get) => ({
    width: loadStoredPanelWidth(storage),
    bySession: {},

    setWidth: (width, persist = false) => {
      const clamped = clampPanelWidth(width)
      if (persist) saveStoredPanelWidth(storage, clamped)
      set({ width: clamped })
    },

    openPanel: (sessionId, opts) => {
      if (!sessionId) return
      set((state) => {
        const prev = state.bySession[sessionId] ?? defaultSessionPanelState()
        let nextSelected = opts?.subagentId !== undefined ? opts.subagentId : prev.selectedSubagentId
        if (!nextSelected && opts?.callId && prev.snapshot) {
          const match = prev.snapshot.subagents.find((s) => s.callId === opts.callId)
          if (match) nextSelected = match.id
        }
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              open: true,
              selectedSubagentId: nextSelected,
              pendingCallId: opts?.callId ?? prev.pendingCallId
            }
          }
        }
      })
    },

    closePanel: (sessionId, currentSpawnCount) => {
      if (!sessionId) return
      set((state) => {
        const prev = state.bySession[sessionId]
        if (!prev || !prev.open) return state
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              open: false,
              pendingCallId: null,
              dismissedSpawnCount:
                typeof currentSpawnCount === 'number'
                  ? Math.max(prev.dismissedSpawnCount, currentSpawnCount)
                  : prev.dismissedSpawnCount
            }
          }
        }
      })
    },

    togglePanel: (sessionId, currentSpawnCount) => {
      if (!sessionId) return false
      const prev = get().bySession[sessionId] ?? defaultSessionPanelState()
      const nextOpen = !prev.open
      if (nextOpen) {
        get().openPanel(sessionId)
      } else {
        get().closePanel(sessionId, currentSpawnCount)
      }
      return nextOpen
    },

    selectSubagent: (sessionId, subagentId) => {
      if (!sessionId) return
      set((state) => {
        const prev = state.bySession[sessionId] ?? defaultSessionPanelState()
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              selectedSubagentId: subagentId,
              pendingCallId: null
            }
          }
        }
      })
    },

    maybeAutoOpenForNewSpawn: (sessionId, spawnCount, opts) => {
      if (!sessionId || spawnCount <= 0) return false
      const prev = get().bySession[sessionId] ?? defaultSessionPanelState()
      if (spawnCount <= prev.lastAutoOpenedSpawnCount || spawnCount <= prev.dismissedSpawnCount) {
        return false
      }
      if (opts?.blockedByOtherDrawer) {
        set((state) => {
          const cur = state.bySession[sessionId] ?? defaultSessionPanelState()
          return {
            bySession: {
              ...state.bySession,
              [sessionId]: {
                ...cur,
                lastAutoOpenedSpawnCount: Math.max(cur.lastAutoOpenedSpawnCount, spawnCount)
              }
            }
          }
        })
        return false
      }
      set((state) => {
        const cur = state.bySession[sessionId] ?? defaultSessionPanelState()
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...cur,
              open: true,
              lastAutoOpenedSpawnCount: Math.max(cur.lastAutoOpenedSpawnCount, spawnCount)
            }
          }
        }
      })
      return true
    },

    setSnapshot: (sessionId, snapshot) => {
      if (!sessionId) return
      set((state) => {
        const prev = state.bySession[sessionId] ?? defaultSessionPanelState()
        let nextSelected = prev.selectedSubagentId
        let nextPendingCallId = prev.pendingCallId

        if (nextPendingCallId) {
          const matchByCall = snapshot.subagents.find((s) => s.callId === nextPendingCallId)
          if (matchByCall) {
            nextSelected = matchByCall.id
            nextPendingCallId = null
          }
        }

        const stillExists =
          nextSelected !== null && snapshot.subagents.some((s) => s.id === nextSelected)
        if (!stillExists) {
          const active = [...snapshot.subagents]
            .reverse()
            .find((s) => s.status === 'running' || s.status === 'starting')
          nextSelected = active?.id ?? snapshot.subagents[snapshot.subagents.length - 1]?.id ?? null
        }

        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              snapshot,
              selectedSubagentId: nextSelected,
              pendingCallId: nextPendingCallId,
              loading: false,
              error: null
            }
          }
        }
      })
    },

    setLoading: (sessionId, loading) => {
      if (!sessionId) return
      set((state) => {
        const prev = state.bySession[sessionId] ?? defaultSessionPanelState()
        if (prev.loading === loading) return state
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: { ...prev, loading }
          }
        }
      })
    },

    setError: (sessionId, error) => {
      if (!sessionId) return
      set((state) => {
        const prev = state.bySession[sessionId] ?? defaultSessionPanelState()
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: { ...prev, error, loading: false }
          }
        }
      })
    },

    pruneMissingSessions: (validSessionIds) => {
      set((state) => {
        let changed = false
        const next: Record<string, SessionSubagentPanelState> = {}
        for (const [sid, value] of Object.entries(state.bySession)) {
          if (validSessionIds.has(sid)) {
            next[sid] = value
          } else {
            changed = true
          }
        }
        return changed ? { bySession: next } : state
      })
    }
  }))
}

export const useSubagentPanelStore = createSubagentPanelStore()
