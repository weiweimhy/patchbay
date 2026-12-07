import {
  createDialogStore,
  type ConfirmActionOptions,
  type ConfirmDialogCheckboxOption,
  type ConfirmDialogRequest,
  type ConfirmDialogTone,
  type DialogStoreState
} from '../utils/uiPrimitiveStores'

export type {
  ConfirmActionOptions,
  ConfirmDialogCheckboxOption,
  ConfirmDialogRequest,
  ConfirmDialogTone,
  DialogStoreState
}

export const useDialogStore = createDialogStore()

export function confirmAction(options: ConfirmActionOptions): Promise<boolean> {
  return useDialogStore.getState().confirm(options)
}
