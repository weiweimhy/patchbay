import { create } from 'zustand'
import type { HandoffFileContent, HandoffFileMeta } from '@shared/types'

export interface HandoffStoreDeps {
  transport: {
    listSessionHandoffs(sessionId: string): Promise<HandoffFileMeta[]>
    readSessionHandoff(sessionId: string, fileName: string): Promise<HandoffFileContent>
  }
}

export interface HandoffState {
  handoffsBySession: Record<string, HandoffFileMeta[]>
  drawerHandoff: HandoffFileContent | null
  drawerTarget: { sessionId: string; fileName: string } | null
  drawerLoading: boolean
  drawerError: string | null

  reset(): void
  pruneSessions(validSessionIds: ReadonlySet<string>): void
  loadSessionHandoffs(sessionId: string): Promise<void>
  openHandoffDrawer(sessionId: string, fileName: string): Promise<void>
  closeHandoffDrawer(): void
}

export function createHandoffStore(deps: HandoffStoreDeps) {
  let generation = 0
  let drawerRequestId = 0

  return create<HandoffState>((set) => ({
    handoffsBySession: {},
    drawerHandoff: null,
    drawerTarget: null,
    drawerLoading: false,
    drawerError: null,

    reset() {
      generation++
      drawerRequestId++
      set({
        handoffsBySession: {},
        drawerHandoff: null,
        drawerTarget: null,
        drawerLoading: false,
        drawerError: null
      })
    },

    pruneSessions(validSessionIds) {
      set((state) => {
        let changed = false
        const nextHandoffs: Record<string, HandoffFileMeta[]> = {}
        for (const [sid, list] of Object.entries(state.handoffsBySession)) {
          if (validSessionIds.has(sid)) {
            nextHandoffs[sid] = list
          } else {
            changed = true
          }
        }
        const closeDrawer = Boolean(
          state.drawerTarget && !validSessionIds.has(state.drawerTarget.sessionId)
        )
        if (!changed && !closeDrawer) return state
        if (closeDrawer) drawerRequestId++
        return {
          ...(changed ? { handoffsBySession: nextHandoffs } : {}),
          ...(closeDrawer
            ? {
                drawerHandoff: null,
                drawerTarget: null,
                drawerLoading: false,
                drawerError: null
              }
            : {})
        }
      })
    },

    async loadSessionHandoffs(sessionId) {
      const reqGen = generation
      try {
        const handoffs = await deps.transport.listSessionHandoffs(sessionId)
        if (reqGen !== generation) return
        set((state) => ({
          handoffsBySession: { ...state.handoffsBySession, [sessionId]: handoffs }
        }))
      } catch {
        // Ignore transient read errors
      }
    },

    async openHandoffDrawer(sessionId, fileName) {
      const reqId = ++drawerRequestId
      const reqGen = generation
      set({
        drawerHandoff: null,
        drawerTarget: { sessionId, fileName },
        drawerLoading: true,
        drawerError: null
      })
      try {
        const file = await deps.transport.readSessionHandoff(sessionId, fileName)
        if (reqId !== drawerRequestId || reqGen !== generation) return
        set({
          drawerHandoff: file,
          drawerTarget: { sessionId, fileName: file.fileName || fileName },
          drawerLoading: false,
          drawerError: null
        })
      } catch (err) {
        if (reqId !== drawerRequestId || reqGen !== generation) return
        set({
          drawerHandoff: null,
          drawerLoading: false,
          drawerError: err instanceof Error ? err.message : String(err)
        })
      }
    },

    closeHandoffDrawer() {
      drawerRequestId++
      set({ drawerHandoff: null, drawerTarget: null, drawerLoading: false, drawerError: null })
    }
  }))
}
