import {
  createDialogStore,
  type ConfirmActionOptions,
  type ConfirmChoiceOptions,
  type ConfirmChoiceResult,
  type ConfirmDialogCheckboxOption,
  type ConfirmDialogRequest,
  type ConfirmDialogTone,
  type DialogStoreState
} from '../utils/uiPrimitiveStores'

export type {
  ConfirmActionOptions,
  ConfirmChoiceOptions,
  ConfirmChoiceResult,
  ConfirmDialogCheckboxOption,
  ConfirmDialogRequest,
  ConfirmDialogTone,
  DialogStoreState
}

export const useDialogStore = createDialogStore()

export function confirmAction(options: ConfirmActionOptions): Promise<boolean> {
  return useDialogStore.getState().confirm(options)
}

export function confirmChoice(options: ConfirmChoiceOptions): Promise<ConfirmChoiceResult> {
  return useDialogStore.getState().confirmChoice(options)
}
