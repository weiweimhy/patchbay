import {
  createDialogStore,
  type ConfirmActionOptions,
  type ConfirmDialogRequest,
  type ConfirmDialogTone,
  type DialogStoreState
} from '../utils/uiPrimitiveStores'

export type { ConfirmActionOptions, ConfirmDialogRequest, ConfirmDialogTone, DialogStoreState }

export const useDialogStore = createDialogStore()

export function confirmAction(options: ConfirmActionOptions): Promise<boolean> {
  return useDialogStore.getState().confirm(options)
}
