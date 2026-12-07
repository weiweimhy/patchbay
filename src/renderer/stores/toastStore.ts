import {
  createToastStore,
  getToastRetentionPriority,
  MAX_TOAST_COUNT,
  type ToastAction,
  type ToastInput,
  type ToastItem,
  type ToastPauseSource,
  type ToastStoreState,
  type ToastTone
} from '../utils/uiPrimitiveStores'

export { getToastRetentionPriority, MAX_TOAST_COUNT }
export type { ToastAction, ToastInput, ToastItem, ToastPauseSource, ToastStoreState, ToastTone }

export const useToastStore = createToastStore()

export function pushToast(input: ToastInput): string {
  return useToastStore.getState().pushToast(input)
}

export function dismissToast(id: string): void {
  useToastStore.getState().dismissToast(id)
}

export function clearToasts(): void {
  useToastStore.getState().clearToasts()
}
