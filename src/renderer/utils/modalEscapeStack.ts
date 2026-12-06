/**
 * LIFO Escape key stack for layered modals, drawers, confirmation dialogs, and menus.
 * Only the top-most registered layer handles a given Escape press so nested dialogs
 * never close their parent modal simultaneously.
 *
 * Pure ES2023 (no DOM global types required) so it typechecks cleanly in both Node and Web configs.
 */

export interface EscapeKeyEventLike {
  key: string
  defaultPrevented?: boolean
  isComposing?: boolean
  preventDefault(): void
  stopPropagation(): void
}

export interface EscapeEventTargetLike {
  addEventListener(type: 'keydown', listener: (event: EscapeKeyEventLike) => void): void
  removeEventListener(type: 'keydown', listener: (event: EscapeKeyEventLike) => void): void
}

interface ModalEscapeEntry {
  id: number
  onEscape: () => void
}

const escapeStack: ModalEscapeEntry[] = []
let nextEntryId = 1
let attachedTarget: EscapeEventTargetLike | null = null
let customTarget: EscapeEventTargetLike | null = null

function resolveDefaultTarget(): EscapeEventTargetLike | null {
  if (customTarget) return customTarget
  const g = globalThis as { window?: Partial<EscapeEventTargetLike> }
  if (
    g.window &&
    typeof g.window.addEventListener === 'function' &&
    typeof g.window.removeEventListener === 'function'
  ) {
    return g.window as EscapeEventTargetLike
  }
  return null
}

function handleWindowKeyDown(event: EscapeKeyEventLike): void {
  if (event.key !== 'Escape') return
  if (event.defaultPrevented || event.isComposing) return
  if (escapeStack.length === 0) return

  const top = escapeStack[escapeStack.length - 1]
  if (!top) return

  event.preventDefault()
  event.stopPropagation()
  top.onEscape()
}

function syncWindowListener(): void {
  const target = resolveDefaultTarget()
  if (escapeStack.length > 0 && !attachedTarget && target) {
    target.addEventListener('keydown', handleWindowKeyDown)
    attachedTarget = target
  } else if (escapeStack.length === 0 && attachedTarget) {
    attachedTarget.removeEventListener('keydown', handleWindowKeyDown)
    attachedTarget = null
  }
}

export function setModalEscapeTargetForTest(target: EscapeEventTargetLike | null): void {
  if (attachedTarget) {
    attachedTarget.removeEventListener('keydown', handleWindowKeyDown)
    attachedTarget = null
  }
  customTarget = target
  syncWindowListener()
}

export function pushModalEscape(onEscape: () => void): () => void {
  const id = nextEntryId++
  escapeStack.push({ id, onEscape })
  syncWindowListener()

  let removed = false
  return () => {
    if (removed) return
    removed = true
    const idx = escapeStack.findIndex((entry) => entry.id === id)
    if (idx !== -1) {
      escapeStack.splice(idx, 1)
    }
    syncWindowListener()
  }
}

export function triggerTopModalEscape(): boolean {
  if (escapeStack.length === 0) return false
  const top = escapeStack[escapeStack.length - 1]
  if (!top) return false
  top.onEscape()
  return true
}

export function getModalEscapeStackSize(): number {
  return escapeStack.length
}

export function clearModalEscapeStack(): void {
  escapeStack.length = 0
  syncWindowListener()
}
