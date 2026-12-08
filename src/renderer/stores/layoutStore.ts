import { create } from 'zustand'
export { resolveEffectiveRightCollapsed } from '../utils/layoutClamp'

const LEFT_WIDTH_KEY = 'patchbay.layout.leftWidth'
const RIGHT_WIDTH_KEY = 'patchbay.layout.rightWidth'
const LEFT_COLLAPSED_KEY = 'patchbay.layout.leftCollapsed'
const RIGHT_COLLAPSED_KEY = 'patchbay.layout.rightCollapsed'

export const LEFT_MIN_WIDTH = 220
export const LEFT_MAX_WIDTH = 420
export const LEFT_DEFAULT_WIDTH = 268

export const RIGHT_MIN_WIDTH = 300
export const RIGHT_DEFAULT_WIDTH = 460

function readStoredNumber(key: string, fallback: number, min: number, max?: number): number {
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    const rounded = Math.max(min, Math.round(parsed))
    return typeof max === 'number' && Number.isFinite(max) ? Math.min(max, rounded) : rounded
  } catch {
    return fallback
  }
}

function readStoredBool(key: string, fallback: boolean): boolean {
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return fallback
    return raw === '1'
  } catch {
    return fallback
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // ignore storage errors
  }
}

interface LayoutState {
  leftWidth: number
  rightWidth: number
  leftCollapsed: boolean
  rightCollapsed: boolean
  zeroProjectRightExpanded: boolean
  isResizing: boolean
  remotePluginDockExpanded: boolean
  setLeftWidth: (w: number, persist?: boolean) => void
  setRightWidth: (w: number, persist?: boolean) => void
  resetLeftWidth: () => void
  resetRightWidth: () => void
  toggleLeftCollapsed: () => void
  toggleRightCollapsed: (hasProjects?: boolean) => void
  ensureRightVisible: () => void
  setResizing: (resizing: boolean) => void
  setRemotePluginDockExpanded: (expanded: boolean) => void
}

export const useLayoutStore = create<LayoutState>((set) => ({
  leftWidth: readStoredNumber(LEFT_WIDTH_KEY, LEFT_DEFAULT_WIDTH, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH),
  rightWidth: readStoredNumber(RIGHT_WIDTH_KEY, RIGHT_DEFAULT_WIDTH, RIGHT_MIN_WIDTH),
  leftCollapsed: readStoredBool(LEFT_COLLAPSED_KEY, false),
  rightCollapsed: readStoredBool(RIGHT_COLLAPSED_KEY, false),
  zeroProjectRightExpanded: false,
  isResizing: false,
  remotePluginDockExpanded: false,

  setLeftWidth: (w, persist = false) => {
    const clamped = Math.min(LEFT_MAX_WIDTH, Math.max(LEFT_MIN_WIDTH, Math.round(w)))
    if (persist) writeStorage(LEFT_WIDTH_KEY, String(clamped))
    set({ leftWidth: clamped })
  },

  setRightWidth: (w, persist = false) => {
    if (!Number.isFinite(w)) return
    const clamped = Math.max(RIGHT_MIN_WIDTH, Math.round(w))
    if (persist) writeStorage(RIGHT_WIDTH_KEY, String(clamped))
    set({ rightWidth: clamped })
  },

  resetLeftWidth: () => {
    writeStorage(LEFT_WIDTH_KEY, String(LEFT_DEFAULT_WIDTH))
    set({ leftWidth: LEFT_DEFAULT_WIDTH })
  },

  resetRightWidth: () => {
    writeStorage(RIGHT_WIDTH_KEY, String(RIGHT_DEFAULT_WIDTH))
    set({ rightWidth: RIGHT_DEFAULT_WIDTH })
  },

  toggleLeftCollapsed: () =>
    set((s) => {
      const next = !s.leftCollapsed
      writeStorage(LEFT_COLLAPSED_KEY, next ? '1' : '0')
      return { leftCollapsed: next }
    }),

  toggleRightCollapsed: (hasProjects = true) =>
    set((s) => {
      if (!hasProjects) {
        return { zeroProjectRightExpanded: !s.zeroProjectRightExpanded }
      }
      const next = !s.rightCollapsed
      writeStorage(RIGHT_COLLAPSED_KEY, next ? '1' : '0')
      return { rightCollapsed: next }
    }),

  ensureRightVisible: () =>
    set((s) => {
      if (!s.rightCollapsed && s.zeroProjectRightExpanded) return s
      writeStorage(RIGHT_COLLAPSED_KEY, '0')
      return { rightCollapsed: false, zeroProjectRightExpanded: true }
    }),

  setResizing: (resizing) => set({ isResizing: resizing }),

  setRemotePluginDockExpanded: (expanded) => set({ remotePluginDockExpanded: expanded })
}))
