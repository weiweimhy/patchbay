import { getModalEscapeStackSize } from './modalEscapeStack'

/**
 * Unified blocking-modal detector shared across App, TerminalPanel, CodeMirrorDiffView,
 * ChatPane, and RightWorkbench. Pure ES2023 (no DOM global types required) so it typechecks
 * cleanly in both Node and Web configs.
 */

export const BLOCKING_MODAL_SELECTOR = '[aria-modal="true"], .modal-backdrop'

export interface ModalDocumentLike {
  querySelector(selector: string): unknown
}

export interface HasBlockingModalOptions {
  /** Number of escape-stack layers owned by the caller itself (default: 0). */
  ownEscapeLayerCount?: number
  /** Whether to check `getModalEscapeStackSize() > ownEscapeLayerCount` (default: true). */
  checkEscapeStack?: boolean
  /** CSS selector checked via `document.querySelector` (default: `BLOCKING_MODAL_SELECTOR`). */
  selector?: string
  /** Optional caller-supplied boolean (e.g., store modal flags in App.tsx). */
  extraOpen?: boolean
  /** Optional document override for unit tests. */
  doc?: ModalDocumentLike | null
}

export function hasBlockingModalOpen(options: HasBlockingModalOptions = {}): boolean {
  if (options.extraOpen) return true

  const checkEscapeStack = options.checkEscapeStack ?? true
  const ownLayers = options.ownEscapeLayerCount ?? 0
  if (checkEscapeStack && getModalEscapeStackSize() > ownLayers) {
    return true
  }

  const doc =
    options.doc !== undefined
      ? options.doc
      : (globalThis as { document?: ModalDocumentLike }).document ?? null
  if (!doc || typeof doc.querySelector !== 'function') {
    return false
  }
  return Boolean(doc.querySelector(options.selector ?? BLOCKING_MODAL_SELECTOR))
}
