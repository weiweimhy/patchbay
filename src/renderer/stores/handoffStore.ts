import { create } from 'zustand'
import type { HandoffFileContent, HandoffFileMeta } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'

export interface HandoffState {
  handoffsBySession: Record<string, HandoffFileMeta[]>
  drawerHandoff: HandoffFileContent | null
  drawerTarget: { sessionId: string; fileName: string } | null
  drawerLoading: boolean
  drawerError: string | null

  reset(): void
  loadSessionHandoffs(sessionId: string): Promise<void>
  openHandoffDrawer(sessionId: string, fileName: string): Promise<void>
  closeHandoffDrawer(): void
}

let generation = 0
let drawerRequestId = 0

export const useHandoffStore = create<HandoffState>((set) => ({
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

  async loadSessionHandoffs(sessionId) {
    const reqGen = generation
    try {
      const handoffs = await transport.listSessionHandoffs(sessionId)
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
      const file = await transport.readSessionHandoff(sessionId, fileName)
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
