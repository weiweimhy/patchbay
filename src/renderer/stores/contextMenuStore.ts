import { create } from 'zustand'
import type { OpenInExternalIdeInput, OpenInExternalIdeResult } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'

export interface ContextMenuItem {
  id: string
  label: string
  hint?: string
  disabled?: boolean
  danger?: boolean
  dividerBefore?: boolean
  onSelect: () => void | Promise<void>
}

export interface ContextMenuState {
  open: boolean
  x: number
  y: number
  title?: string
  items: ContextMenuItem[]
}

export interface IdeLaunchToast {
  id: number
  ok: boolean
  message: string
  showSettingsAction?: boolean
}

interface ContextMenuStoreState {
  menu: ContextMenuState | null
  ideToast: IdeLaunchToast | null
  openMenu(opts: { x: number; y: number; title?: string; items: ContextMenuItem[] }): void
  closeMenu(): void
  launchExternalIde(input: OpenInExternalIdeInput): Promise<OpenInExternalIdeResult>
  dismissIdeToast(): void
}

let toastSeq = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null

export const useContextMenuStore = create<ContextMenuStoreState>((set) => ({
  menu: null,
  ideToast: null,

  openMenu(opts) {
    if (opts.items.length === 0) return
    set({
      menu: {
        open: true,
        x: opts.x,
        y: opts.y,
        title: opts.title,
        items: opts.items
      }
    })
  },

  closeMenu() {
    set({ menu: null })
  },

  async launchExternalIde(input) {
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    try {
      const res = await transport.openInExternalIde(input)
      const id = ++toastSeq
      const loc = input.relPath
        ? input.line && input.line >= 1
          ? `${input.relPath}:${Math.floor(input.line)}`
          : input.relPath
        : '项目根目录'

      if (res.launched) {
        set({
          ideToast: {
            id,
            ok: true,
            message: res.message || `已在外部 IDE 打开 ${loc}`
          }
        })
        toastTimer = setTimeout(() => {
          set((state) => (state.ideToast?.id === id ? { ideToast: null } : state))
        }, 2800)
      } else {
        set({
          ideToast: {
            id,
            ok: false,
            message: res.message || `无法在外部 IDE 打开 ${loc}`,
            showSettingsAction: true
          }
        })
        toastTimer = setTimeout(() => {
          set((state) => (state.ideToast?.id === id ? { ideToast: null } : state))
        }, 6500)
      }
      return res
    } catch (err) {
      const id = ++toastSeq
      const message = err instanceof Error ? err.message : String(err)
      set({
        ideToast: {
          id,
          ok: false,
          message: `唤起外部 IDE 失败：${message}`,
          showSettingsAction: true
        }
      })
      toastTimer = setTimeout(() => {
        set((state) => (state.ideToast?.id === id ? { ideToast: null } : state))
      }, 6500)
      return {
        launched: false,
        executablePath: '',
        args: [],
        message
      }
    }
  },

  dismissIdeToast() {
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    set({ ideToast: null })
  }
}))
