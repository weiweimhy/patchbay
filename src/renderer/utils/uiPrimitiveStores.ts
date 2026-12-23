import { create } from 'zustand'

/* ============================================================================
   Confirm Dialog Store Factory (Pure ES2023, Zero DOM Dependency)
   ============================================================================ */

export type ConfirmDialogTone = 'danger' | 'primary'

export type ConfirmChoiceResult = 'primary' | 'secondary' | 'cancel'

export interface ConfirmDialogCheckboxOption {
  label: string
  defaultChecked?: boolean
  /** Invoked only when the user confirms (never on cancel, close, or reset). */
  onConfirmed?: (checked: boolean) => void
}

export interface ConfirmActionOptions {
  title: string
  message: string
  details?: string | string[]
  confirmLabel?: string
  cancelLabel?: string
  tone?: ConfirmDialogTone
  checkbox?: ConfirmDialogCheckboxOption
}

export interface ConfirmChoiceOptions {
  title: string
  message: string
  details?: string | string[]
  primaryLabel: string
  primaryTone?: ConfirmDialogTone
  secondaryLabel?: string
  secondaryTone?: ConfirmDialogTone
  cancelLabel?: string
}

export interface ConfirmDialogRequest {
  id: number
  title: string
  message: string
  details: string[]
  confirmLabel: string
  cancelLabel: string
  tone: ConfirmDialogTone
  secondaryLabel?: string
  secondaryTone?: ConfirmDialogTone
  checkbox: ConfirmDialogCheckboxOption | null
  resolve: (confirmed: boolean) => void
  resolveChoice?: (choice: ConfirmChoiceResult) => void
}

export interface DialogStoreState {
  active: ConfirmDialogRequest | null
  queue: ConfirmDialogRequest[]
  confirm(options: ConfirmActionOptions): Promise<boolean>
  confirmChoice(options: ConfirmChoiceOptions): Promise<ConfirmChoiceResult>
  resolveActive(confirmed: boolean, checkboxChecked?: boolean): void
  resolveActiveChoice(choice: ConfirmChoiceResult, checkboxChecked?: boolean): void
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
      const checkboxLabel = options.checkbox?.label?.trim()
      const checkbox: ConfirmDialogCheckboxOption | null = checkboxLabel
        ? {
            label: checkboxLabel,
            defaultChecked: Boolean(options.checkbox?.defaultChecked),
            onConfirmed: options.checkbox?.onConfirmed
          }
        : null

      return new Promise<boolean>((resolve) => {
        const request: ConfirmDialogRequest = {
          id: ++dialogSeq,
          title: options.title,
          message: options.message,
          details,
          confirmLabel,
          cancelLabel,
          tone,
          checkbox,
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

    confirmChoice(options) {
      const tone: ConfirmDialogTone = options.primaryTone ?? 'primary'
      const confirmLabel = options.primaryLabel.trim() || '确认'
      const secondaryLabel = options.secondaryLabel?.trim() || undefined
      const secondaryTone: ConfirmDialogTone | undefined = secondaryLabel
        ? options.secondaryTone ?? 'danger'
        : undefined
      const cancelLabel = options.cancelLabel?.trim() || '取消'
      const details = normalizeDetails(options.details)

      return new Promise<ConfirmChoiceResult>((resolveChoice) => {
        const request: ConfirmDialogRequest = {
          id: ++dialogSeq,
          title: options.title,
          message: options.message,
          details,
          confirmLabel,
          cancelLabel,
          tone,
          secondaryLabel,
          secondaryTone,
          checkbox: null,
          resolve: (confirmed) => resolveChoice(confirmed ? 'primary' : 'cancel'),
          resolveChoice
        }

        set((state) => {
          if (!state.active) {
            return { active: request }
          }
          return { queue: [...state.queue, request] }
        })
      })
    },

    resolveActive(confirmed, checkboxChecked = false) {
      get().resolveActiveChoice(confirmed ? 'primary' : 'cancel', checkboxChecked)
    },

    resolveActiveChoice(choice, checkboxChecked = false) {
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

      try {
        if (choice === 'primary' && current.checkbox?.onConfirmed) {
          current.checkbox.onConfirmed(Boolean(checkboxChecked))
        }
      } finally {
        if (current.resolveChoice) {
          current.resolveChoice(choice)
        } else {
          current.resolve(choice === 'primary')
        }
      }
    },

    reset() {
      const { active, queue } = get()
      set({ active: null, queue: [] })
      if (active) {
        if (active.resolveChoice) active.resolveChoice('cancel')
        else active.resolve(false)
      }
      for (const item of queue) {
        if (item.resolveChoice) item.resolveChoice('cancel')
        else item.resolve(false)
      }
    }
  }))
}

/* ============================================================================
   Toast Store Factory (Pure ES2023, Zero DOM Dependency)
   ============================================================================ */

export type ToastTone = 'info' | 'success' | 'warn' | 'error'
export type ToastPauseSource = 'hover' | 'focus'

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
  hoverPaused: boolean
  focusPaused: boolean
  startedAt: number | null
  createdAt: number
  action?: ToastAction
}

export interface ToastStoreState {
  toasts: ToastItem[]
  pushToast(input: ToastInput): string
  dismissToast(id: string): void
  pauseToast(id: string, source?: ToastPauseSource): void
  resumeToast(id: string, source?: ToastPauseSource): void
  clearToasts(): void
}

export const MAX_TOAST_COUNT = 4

export function getToastRetentionPriority(item: Pick<ToastItem, 'tone' | 'action'>): number {
  const hasAction = Boolean(item.action)
  if (!hasAction && (item.tone === 'info' || item.tone === 'success')) return 0
  if (!hasAction && item.tone === 'warn') return 1
  if (hasAction && (item.tone === 'info' || item.tone === 'success')) return 2
  if (!hasAction && item.tone === 'error') return 3
  if (hasAction && item.tone === 'warn') return 4
  return 5
}

function pickToastEvictionIndex(list: ToastItem[]): number {
  const searchEnd = Math.max(1, list.length - 1)
  let bestIndex = 0
  let bestPriority = getToastRetentionPriority(list[0])
  for (let i = 1; i < searchEnd; i++) {
    const prio = getToastRetentionPriority(list[i])
    if (prio < bestPriority) {
      bestPriority = prio
      bestIndex = i
    }
  }
  return bestIndex
}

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
        hoverPaused: false,
        focusPaused: false,
        startedAt: autoClose ? now : null,
        createdAt: now,
        action: input.action
      }

      const evictedIds: string[] = []
      set((state) => {
        const withoutDup = state.toasts.filter((t) => t.id !== id)
        const next = [...withoutDup, item]
        while (next.length > MAX_TOAST_COUNT) {
          const evictIdx = pickToastEvictionIndex(next)
          const [removed] = next.splice(evictIdx, 1)
          if (removed) evictedIds.push(removed.id)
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

    pauseToast(id, source) {
      const target = get().toasts.find((t) => t.id === id)
      if (!target) return
      if (target.durationMs <= 0 || !Number.isFinite(target.durationMs)) return

      const nextHoverPaused = source === 'focus' ? target.hoverPaused : true
      const nextFocusPaused = source === 'focus' ? true : target.focusPaused
      if (
        target.paused &&
        nextHoverPaused === target.hoverPaused &&
        nextFocusPaused === target.focusPaused
      ) {
        return
      }

      if (!target.paused) {
        clearTimer(id)
        const now = Date.now()
        const elapsed = target.startedAt !== null ? Math.max(0, now - target.startedAt) : 0
        const remainingMs = Math.max(0, target.remainingMs - elapsed)

        set((state) => ({
          toasts: state.toasts.map((t) =>
            t.id === id
              ? {
                  ...t,
                  paused: true,
                  hoverPaused: nextHoverPaused,
                  focusPaused: nextFocusPaused,
                  remainingMs,
                  startedAt: null
                }
              : t
          )
        }))
        return
      }

      set((state) => ({
        toasts: state.toasts.map((t) =>
          t.id === id
            ? {
                ...t,
                hoverPaused: nextHoverPaused,
                focusPaused: nextFocusPaused
              }
            : t
        )
      }))
    },

    resumeToast(id, source) {
      const target = get().toasts.find((t) => t.id === id)
      if (!target || !target.paused) return
      if (target.durationMs <= 0 || !Number.isFinite(target.durationMs)) return

      const nextHoverPaused = source === 'focus' ? target.hoverPaused : false
      const nextFocusPaused = source === 'hover' ? target.focusPaused : false
      const stillPaused = nextHoverPaused || nextFocusPaused

      if (stillPaused) {
        if (
          nextHoverPaused === target.hoverPaused &&
          nextFocusPaused === target.focusPaused
        ) {
          return
        }
        set((state) => ({
          toasts: state.toasts.map((t) =>
            t.id === id
              ? {
                  ...t,
                  hoverPaused: nextHoverPaused,
                  focusPaused: nextFocusPaused
                }
              : t
          )
        }))
        return
      }

      if (target.remainingMs <= 0) {
        get().dismissToast(id)
        return
      }

      const now = Date.now()
      set((state) => ({
        toasts: state.toasts.map((t) =>
          t.id === id
            ? {
                ...t,
                paused: false,
                hoverPaused: false,
                focusPaused: false,
                startedAt: now
              }
            : t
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
