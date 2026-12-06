import type { ReactNode } from 'react'
import { create } from 'zustand'
import type { OpenInExternalIdeInput, OpenInExternalIdeResult } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
import { dismissToast, pushToast } from './toastStore'
import { useWorkspaceStore } from './workspaceStore'

export interface ContextMenuItem {
  id: string
  label: string
  icon?: ReactNode
  hint?: string
  checked?: boolean
  disabled?: boolean
  disabledReason?: string
  danger?: boolean
  dividerBefore?: boolean
  /** Single-level nested submenu items */
  children?: ContextMenuItem[]
  onSelect?: () => void | Promise<void>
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
  showIdeToast(toast: Omit<IdeLaunchToast, 'id'>): void
  dismissIdeToast(): void
}

const IDE_TOAST_ID = 'ide-launch-toast'
let toastSeq = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null

export const useContextMenuStore = create<ContextMenuStoreState>((set, get) => ({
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

  showIdeToast(toast) {
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    const id = ++toastSeq
    const durationMs = toast.ok ? 2800 : 6500

    set({
      ideToast: {
        id,
        ok: toast.ok,
        message: toast.message,
        showSettingsAction: toast.showSettingsAction
      }
    })

    pushToast({
      id: IDE_TOAST_ID,
      tone: toast.ok ? 'success' : 'error',
      message: toast.message,
      durationMs,
      action: toast.showSettingsAction
        ? {
            label: '去配置 IDE',
            onClick: () => {
              get().dismissIdeToast()
              useWorkspaceStore.getState().setSettingsOpen(true)
            }
          }
        : undefined
    })

    toastTimer = setTimeout(() => {
      toastTimer = null
      set((state) => (state.ideToast?.id === id ? { ideToast: null } : state))
    }, durationMs)
  },

  async launchExternalIde(input) {
    try {
      const res = await transport.openInExternalIde(input)
      const loc = input.relPath
        ? input.line && input.line >= 1
          ? `${input.relPath}:${Math.floor(input.line)}`
          : input.relPath
        : '项目根目录'

      if (res.launched) {
        get().showIdeToast({
          ok: true,
          message: res.message || `已在外部 IDE 打开 ${loc}`
        })
      } else {
        get().showIdeToast({
          ok: false,
          message: res.message || `无法在外部 IDE 打开 ${loc}`,
          showSettingsAction: true
        })
      }
      return res
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      get().showIdeToast({
        ok: false,
        message: `唤起外部 IDE 失败：${message}`,
        showSettingsAction: true
      })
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
    dismissToast(IDE_TOAST_ID)
    set({ ideToast: null })
  }
}))
