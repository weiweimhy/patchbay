import { create } from 'zustand'

/* ============================================================================
   Confirm Dialog Store Factory (Pure ES2023, Zero DOM Dependency)
   ============================================================================ */

export type ConfirmDialogTone = 'danger' | 'primary'

export interface ConfirmActionOptions {
  title: string
  message: string
  details?: string | string[]
  confirmLabel?: string
  cancelLabel?: string
  tone?: ConfirmDialogTone
}

export interface ConfirmDialogRequest {
  id: number
  title: string
  message: string
  details: string[]
  confirmLabel: string
  cancelLabel: string
  tone: ConfirmDialogTone
  resolve: (confirmed: boolean) => void
}

export interface DialogStoreState {
  active: ConfirmDialogRequest | null
  queue: ConfirmDialogRequest[]
  confirm(options: ConfirmActionOptions): Promise<boolean>
  resolveActive(confirmed: boolean): void
  reset(): void
}

function normalizeDetails(details?: string | string[]): string[] {
  if (!details) return []
  const list = Array.isArray(details) ? details : [details]
  return list.map((item) => item.trim()).filter(Boolean)
}

export function createDialogStore() {
  let dialogSeq = 0

  return create<DialogStoreState>((set, get) => ({
    active: null,
    queue: [],

    confirm(options) {
      const tone: ConfirmDialogTone = options.tone ?? 'primary'
      const confirmLabel =
        options.confirmLabel?.trim() || (tone === 'danger' ? '确认删除' : '确认')
      const cancelLabel = options.cancelLabel?.trim() || '取消'
      const details = normalizeDetails(options.details)

      return new Promise<boolean>((resolve) => {
        const request: ConfirmDialogRequest = {
          id: ++dialogSeq,
          title: options.title,
          message: options.message,
          details,
          confirmLabel,
          cancelLabel,
          tone,
          resolve
        }

        set((state) => {
          if (!state.active) {
            return { active: request }
          }
          return { queue: [...state.queue, request] }
        })
      })
    },

    resolveActive(confirmed) {
      const current = get().active
      if (!current) return

      set((state) => {
        if (state.active?.id !== current.id) return state
        const [next, ...rest] = state.queue
        return {
          active: next ?? null,
          queue: rest
        }
      })

      current.resolve(confirmed)
    },

    reset() {
      const { active, queue } = get()
      set({ active: null, queue: [] })
      if (active) active.resolve(false)
      for (const item of queue) {
        item.resolve(false)
      }
    }
  }))
}

/* ============================================================================
   Toast Store Factory (Pure ES2023, Zero DOM Dependency)
   ============================================================================ */

export type ToastTone = 'info' | 'success' | 'warn' | 'error'

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastInput {
  id?: string
  tone?: ToastTone
  title?: string
  message: string
  durationMs?: number
  action?: ToastAction
}

export interface ToastItem {
  id: string
  tone: ToastTone
  title?: string
  message: string
  durationMs: number
  remainingMs: number
  paused: boolean
  startedAt: number | null
  createdAt: number
  action?: ToastAction
}

export interface ToastStoreState {
  toasts: ToastItem[]
  pushToast(input: ToastInput): string
  dismissToast(id: string): void
  pauseToast(id: string): void
  resumeToast(id: string): void
  clearToasts(): void
}

export const MAX_TOAST_COUNT = 4

function defaultDurationForTone(tone: ToastTone): number {
  if (tone === 'error') return 6500
  if (tone === 'warn') return 4500
  return 3000
}

export function createToastStore() {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let toastSeq = 0

  function clearTimer(id: string): void {
    const existing = timers.get(id)
    if (existing !== undefined) {
      clearTimeout(existing)
      timers.delete(id)
    }
  }

  function scheduleAutoDismiss(
    id: string,
    delayMs: number,
    dismiss: (targetId: string) => void
  ): void {
    clearTimer(id)
    if (delayMs <= 0 || !Number.isFinite(delayMs)) return
    const handle = setTimeout(() => {
      timers.delete(id)
      dismiss(id)
    }, delayMs)
    timers.set(id, handle)
  }

  return create<ToastStoreState>((set, get) => ({
    toasts: [],

    pushToast(input) {
      const tone: ToastTone = input.tone ?? 'info'
      const id = input.id?.trim() || `toast-${++toastSeq}`
      const durationMs =
        input.durationMs !== undefined ? input.durationMs : defaultDurationForTone(tone)
      const autoClose = durationMs > 0 && Number.isFinite(durationMs)
      const now = Date.now()

      clearTimer(id)

      const item: ToastItem = {
        id,
        tone,
        title: input.title,
        message: input.message,
        durationMs,
        remainingMs: autoClose ? durationMs : 0,
        paused: false,
        startedAt: autoClose ? now : null,
        createdAt: now,
        action: input.action
      }

      const evictedIds: string[] = []
      set((state) => {
        const withoutDup = state.toasts.filter((t) => t.id !== id)
        const next = [...withoutDup, item]
        if (next.length > MAX_TOAST_COUNT) {
          const overflow = next.length - MAX_TOAST_COUNT
          for (let i = 0; i < overflow; i++) {
            evictedIds.push(next[i].id)
          }
          return { toasts: next.slice(overflow) }
        }
        return { toasts: next }
      })

      for (const evictedId of evictedIds) {
        clearTimer(evictedId)
      }

      if (autoClose) {
        scheduleAutoDismiss(id, durationMs, (targetId) => get().dismissToast(targetId))
      }

      return id
    },

    dismissToast(id) {
      clearTimer(id)
      set((state) => {
        if (!state.toasts.some((t) => t.id === id)) return state
        return { toasts: state.toasts.filter((t) => t.id !== id) }
      })
    },

    pauseToast(id) {
      const target = get().toasts.find((t) => t.id === id)
      if (!target || target.paused) return
      if (target.durationMs <= 0 || !Number.isFinite(target.durationMs)) return

      clearTimer(id)
      const now = Date.now()
      const elapsed = target.startedAt !== null ? Math.max(0, now - target.startedAt) : 0
      const remainingMs = Math.max(0, target.remainingMs - elapsed)

      set((state) => ({
        toasts: state.toasts.map((t) =>
          t.id === id ? { ...t, paused: true, remainingMs, startedAt: null } : t
        )
      }))
    },

    resumeToast(id) {
      const target = get().toasts.find((t) => t.id === id)
      if (!target || !target.paused) return
      if (target.durationMs <= 0 || !Number.isFinite(target.durationMs)) return

      if (target.remainingMs <= 0) {
        get().dismissToast(id)
        return
      }

      const now = Date.now()
      set((state) => ({
        toasts: state.toasts.map((t) =>
          t.id === id ? { ...t, paused: false, startedAt: now } : t
        )
      }))
      scheduleAutoDismiss(id, target.remainingMs, (targetId) => get().dismissToast(targetId))
    },

    clearToasts() {
      for (const id of [...timers.keys()]) {
        clearTimer(id)
      }
      set({ toasts: [] })
    }
  }))
}
