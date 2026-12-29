import { create } from 'zustand'
import type { ChatMessage, ChatToolCallItem, SessionSubagentsSnapshot } from '@shared/types'
import type { StorageLike } from './composerHelpers'
import { getBrowserStorage } from './browserStorage'

export const SUBAGENT_PANEL_MIN_WIDTH = 320
export const SUBAGENT_PANEL_MAX_WIDTH = 640
export const SUBAGENT_PANEL_DEFAULT_WIDTH = 420

const SUBAGENT_PANEL_WIDTH_STORAGE_KEY = 'patchbay.subagentPanel.width.v1'
const ACTIVITY_POPOVER_PINNED_STORAGE_KEY = 'patchbay.activityPopover.pinned.v1'
const ACTIVITY_SECTIONS_COLLAPSED_STORAGE_KEY = 'patchbay.activitySections.collapsed.v1'

export type RightActivitySectionKey =
  | 'hubSubagents'
  | 'hubBackgroundTasks'
  | 'activitySubagents'
  | 'activityBackgroundTasks'

export type RightActivityCollapsedSections = Record<RightActivitySectionKey, boolean>

const DEFAULT_COLLAPSED_SECTIONS: RightActivityCollapsedSections = {
  hubSubagents: false,
  hubBackgroundTasks: false,
  activitySubagents: false,
  activityBackgroundTasks: false
}

export type ActivitySelectionTarget =
  | { kind: 'subagent'; id: string }
  | { kind: 'task'; id: string }

export interface PendingToolJumpRequest {
  sessionId: string
  callId: string
  nonce: number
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

function loadStoredPopoverPinned(storage: StorageLike | null): boolean {
  if (!storage) return false
  try {
    return storage.getItem(ACTIVITY_POPOVER_PINNED_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function saveStoredPopoverPinned(storage: StorageLike | null, pinned: boolean): void {
  if (!storage) return
  try {
    storage.setItem(ACTIVITY_POPOVER_PINNED_STORAGE_KEY, pinned ? '1' : '0')
  } catch {
    // ignore storage errors
  }
}

function loadStoredCollapsedSections(storage: StorageLike | null): RightActivityCollapsedSections {
  if (!storage) return { ...DEFAULT_COLLAPSED_SECTIONS }
  try {
    const raw = storage.getItem(ACTIVITY_SECTIONS_COLLAPSED_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_COLLAPSED_SECTIONS }
    const parsed = JSON.parse(raw) as Partial<Record<RightActivitySectionKey, unknown>> | null
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_COLLAPSED_SECTIONS }
    return {
      hubSubagents: parsed.hubSubagents === true,
      hubBackgroundTasks: parsed.hubBackgroundTasks === true,
      activitySubagents: parsed.activitySubagents === true,
      activityBackgroundTasks: parsed.activityBackgroundTasks === true
    }
  } catch {
    return { ...DEFAULT_COLLAPSED_SECTIONS }
  }
}

function saveStoredCollapsedSections(
  storage: StorageLike | null,
  sections: RightActivityCollapsedSections
): void {
  if (!storage) return
  try {
    storage.setItem(ACTIVITY_SECTIONS_COLLAPSED_STORAGE_KEY, JSON.stringify(sections))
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
  /** Whether the compact floating activity list popover is currently open for this session. */
  open: boolean
  selectedSubagentId: string | null
  /** Currently inspected item (subagent or background task) in RightWorkbench Activity view. */
  selectedTarget: ActivitySelectionTarget | null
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
    selectedTarget: null,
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
  popoverPinned: boolean
  collapsedSections: RightActivityCollapsedSections
  pendingToolJump: PendingToolJumpRequest | null
  bySession: Record<string, SessionSubagentPanelState>
  setWidth: (width: number, persist?: boolean) => void
  setPopoverPinned: (pinned: boolean) => void
  togglePopoverPinned: () => boolean
  setSectionCollapsed: (section: RightActivitySectionKey, collapsed: boolean) => void
  toggleSectionCollapsed: (section: RightActivitySectionKey) => boolean
  openPanel: (
    sessionId: string,
    opts?: { subagentId?: string | null; callId?: string | null }
  ) => void
  closePanel: (sessionId: string, currentSpawnCount?: number) => void
  togglePanel: (sessionId: string, currentSpawnCount?: number) => boolean
  selectSubagent: (sessionId: string, subagentId: string | null) => void
  selectSubagentByCallId: (sessionId: string, callId: string) => void
  selectActivityTarget: (sessionId: string, target: ActivitySelectionTarget | null) => void
  requestToolCallJump: (sessionId: string, callId: string) => void
  clearToolCallJump: (nonce?: number) => void
  maybeAutoOpenForNewSpawn: (
    sessionId: string,
    spawnCount: number,
    opts?: { blockedByOtherDrawer?: boolean }
  ) => boolean
  setSnapshot: (sessionId: string, snapshot: SessionSubagentsSnapshot) => void
  setLoading: (sessionId: string, loading: boolean) => void
  setError: (sessionId: string, error: string | null) => void
  pruneMissingSessions: (validSessionIds: ReadonlySet<string>) => void
  reset: () => void
}

export function createSubagentPanelStore(storage: StorageLike | null = getBrowserStorage()) {
  let toolJumpNonce = 0
  return create<SubagentPanelStoreState>((set, get) => ({
    width: loadStoredPanelWidth(storage),
    popoverPinned: loadStoredPopoverPinned(storage),
    collapsedSections: loadStoredCollapsedSections(storage),
    pendingToolJump: null,
    bySession: {},

    setWidth: (width, persist = false) => {
      const clamped = clampPanelWidth(width)
      if (persist) saveStoredPanelWidth(storage, clamped)
      set({ width: clamped })
    },

    setPopoverPinned: (pinned) => {
      saveStoredPopoverPinned(storage, pinned)
      set({ popoverPinned: pinned })
    },

    togglePopoverPinned: () => {
      const next = !get().popoverPinned
      saveStoredPopoverPinned(storage, next)
      set({ popoverPinned: next })
      return next
    },

    setSectionCollapsed: (section, collapsed) => {
      const prev = get().collapsedSections
      if (prev[section] === collapsed) return
      const next: RightActivityCollapsedSections = { ...prev, [section]: collapsed }
      saveStoredCollapsedSections(storage, next)
      set({ collapsedSections: next })
    },

    toggleSectionCollapsed: (section) => {
      const nextValue = !get().collapsedSections[section]
      get().setSectionCollapsed(section, nextValue)
      return nextValue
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
        const nextTarget: ActivitySelectionTarget | null = nextSelected
          ? { kind: 'subagent', id: nextSelected }
          : prev.selectedTarget
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              open: true,
              selectedSubagentId: nextSelected,
              selectedTarget: nextTarget,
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
              selectedTarget: subagentId ? { kind: 'subagent', id: subagentId } : null,
              pendingCallId: null
            }
          }
        }
      })
    },

    selectSubagentByCallId: (sessionId, callId) => {
      if (!sessionId || !callId) return
      set((state) => {
        const prev = state.bySession[sessionId] ?? defaultSessionPanelState()
        const match = prev.snapshot?.subagents.find((s) => s.callId === callId)
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              selectedSubagentId: match?.id ?? prev.selectedSubagentId,
              selectedTarget: match ? { kind: 'subagent', id: match.id } : prev.selectedTarget,
              pendingCallId: match ? null : callId
            }
          }
        }
      })
    },

    selectActivityTarget: (sessionId, target) => {
      if (!sessionId) return
      set((state) => {
        const prev = state.bySession[sessionId] ?? defaultSessionPanelState()
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              selectedTarget: target,
              selectedSubagentId:
                target?.kind === 'subagent' ? target.id : prev.selectedSubagentId,
              pendingCallId: null
            }
          }
        }
      })
    },

    requestToolCallJump: (sessionId, callId) => {
      if (!sessionId || !callId) return
      toolJumpNonce += 1
      set({
        pendingToolJump: { sessionId, callId, nonce: toolJumpNonce }
      })
    },

    clearToolCallJump: (nonce) => {
      set((state) => {
        if (!state.pendingToolJump) return state
        if (typeof nonce === 'number' && state.pendingToolJump.nonce !== nonce) return state
        return { pendingToolJump: null }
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

        let nextTarget = prev.selectedTarget
        if (prev.pendingCallId && !nextPendingCallId && nextSelected) {
          nextTarget = { kind: 'subagent', id: nextSelected }
        } else if (nextTarget?.kind === 'subagent') {
          if (!snapshot.subagents.some((s) => s.id === nextTarget!.id)) {
            nextTarget = nextSelected ? { kind: 'subagent', id: nextSelected } : null
          }
        } else if (!nextTarget && nextSelected) {
          nextTarget = { kind: 'subagent', id: nextSelected }
        }

        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...prev,
              snapshot,
              selectedSubagentId: nextSelected,
              selectedTarget: nextTarget,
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
    },

    reset: () => {
      set({ bySession: {}, pendingToolJump: null })
    }
  }))
}

export const useSubagentPanelStore = createSubagentPanelStore()
