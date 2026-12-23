import {
  DEFAULT_SHORTCUT_SETTINGS,
  matchesShortcutEvent,
  resolveTabIndexJumpFromEvent,
  sanitizeShortcutSettings,
  shortcutUsesPrimaryControlModifier,
  type ShortcutEventLike,
  type ShortcutSettings
} from '@shared/shortcuts'
import { resolveTerminalKeyAction } from './vcsUiHelpers'

export type WorkbenchSubTabSurface = 'diff' | 'vcs' | 'terminal'

export type WorkbenchSubTabShortcutAction =
  | { type: 'tab-next' }
  | { type: 'tab-prev' }
  | { type: 'tab-index'; target: number | 'last' }
  | { type: 'tab-close' }

export interface WorkbenchSubTabShortcutInput {
  shortcuts?: Partial<ShortcutSettings> | null
  event: ShortcutEventLike & {
    isComposing?: boolean
    keyCode?: number
    repeat?: boolean
    defaultPrevented?: boolean
  }
  surface: WorkbenchSubTabSurface
  hasBlockingModal: boolean
  targetInEditable: boolean
  targetInQuickEditEditor?: boolean
  targetInTerminal: boolean
  targetInWorkbenchOrBody: boolean
}

export function resolveEffectiveShortcuts(
  shortcuts?: Partial<ShortcutSettings> | null
): ShortcutSettings {
  return shortcuts ? sanitizeShortcutSettings(shortcuts) : DEFAULT_SHORTCUT_SETTINGS
}

/**
 * Resolves universal configurable sub-tab shortcuts across Diff/Preview, VCS, and Terminal panels.
 * Enforces IME composition, blocking-modal, key-repeat, and editable-input guards.
 */
export function resolveWorkbenchSubTabAction(
  input: WorkbenchSubTabShortcutInput
): WorkbenchSubTabShortcutAction | null {
  const {
    event,
    surface,
    hasBlockingModal,
    targetInEditable,
    targetInQuickEditEditor = false,
    targetInTerminal,
    targetInWorkbenchOrBody
  } = input
  if (
    hasBlockingModal ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.repeat
  ) {
    return null
  }

  // Scope guard: never hijack shortcuts when focus is outside the workbench/body and terminal
  // (e.g., left sidebar search, main chat composer, or side-chat input).
  if (!targetInWorkbenchOrBody && !targetInTerminal) {
    return null
  }

  const cfg = resolveEffectiveShortcuts(input.shortcuts)
  const inNonTerminalEditable = targetInEditable && !targetInTerminal

  if (cfg.tabNext && matchesShortcutEvent(cfg.tabNext, event)) {
    if (inNonTerminalEditable && !shortcutUsesPrimaryControlModifier(cfg.tabNext)) return null
    return { type: 'tab-next' }
  }

  if (cfg.tabPrev && matchesShortcutEvent(cfg.tabPrev, event)) {
    if (inNonTerminalEditable && !shortcutUsesPrimaryControlModifier(cfg.tabPrev)) return null
    return { type: 'tab-prev' }
  }

  const indexTarget = resolveTabIndexJumpFromEvent(cfg.tabIndexModifier, event)
  if (indexTarget !== null) {
    if (inNonTerminalEditable) return null
    return { type: 'tab-index', target: indexTarget }
  }

  if (cfg.tabClose && matchesShortcutEvent(cfg.tabClose, event)) {
    // tabClose closes Diff / Preview tabs only; Terminal has its own dedicated terminalCloseTab
    // so Ctrl+W remains 100% available to Shell/Readline backward-kill-word inside Terminal.
    if (surface !== 'diff') return null
    if (targetInTerminal) return null
    if (inNonTerminalEditable) {
      if (targetInQuickEditEditor && shortcutUsesPrimaryControlModifier(cfg.tabClose)) {
        return { type: 'tab-close' }
      }
      return null
    }
    return { type: 'tab-close' }
  }

  return null
}

export type NativeTerminalShortcutAction =
  | { type: 'tab-next' }
  | { type: 'tab-prev' }
  | { type: 'tab-index'; target: number | 'last' }
  | { type: 'new-tab' }
  | { type: 'close-tab' }
  | { type: 'find' }
  | { type: 'clear' }
  | { type: 'select-all' }
  | { type: 'scroll-bottom' }
  | { type: 'scroll-top' }
  | { type: 'scroll-line-up' }
  | { type: 'scroll-line-down' }
  | { type: 'scroll-page-up' }
  | { type: 'scroll-page-down' }
  | { type: 'copy-selection' }
  | { type: 'paste' }
  | { type: 'font-zoom-in' }
  | { type: 'font-zoom-out' }
  | { type: 'font-reset' }
  | { type: 'consume-noop' }
  | { type: 'passthrough' }

export interface NativeTerminalKeyInput {
  shortcuts?: Partial<ShortcutSettings> | null
  event: ShortcutEventLike & {
    type?: string
    isComposing?: boolean
    keyCode?: number
    repeat?: boolean
  }
  hasSelection: boolean
  hasBlockingModal?: boolean
  inXterm?: boolean
}

/**
 * Resolves both configurable terminal shortcuts and native Windows Terminal / Linux / VS Code
 * terminal muscle-memory chords while preserving Shell/Readline keys (Ctrl+R, Ctrl+W, Ctrl+A, Ctrl+K, Ctrl+L, Ctrl+C without selection).
 */
export function resolveNativeTerminalKeyAction(
  input: NativeTerminalKeyInput
): NativeTerminalShortcutAction {
  const { event, hasSelection, hasBlockingModal = false, inXterm = true } = input
  if (event.type && event.type !== 'keydown') return { type: 'passthrough' }
  if (event.isComposing || event.keyCode === 229 || hasBlockingModal) {
    return { type: 'passthrough' }
  }

  const cfg = resolveEffectiveShortcuts(input.shortcuts)
  const guardRepeat = (action: NativeTerminalShortcutAction): NativeTerminalShortcutAction =>
    event.repeat ? { type: 'consume-noop' } : action

  // 1. Universal & configurable sub-tab switching
  if (cfg.tabNext && matchesShortcutEvent(cfg.tabNext, event)) {
    return guardRepeat({ type: 'tab-next' })
  }
  if (cfg.tabPrev && matchesShortcutEvent(cfg.tabPrev, event)) {
    return guardRepeat({ type: 'tab-prev' })
  }
  const indexTarget = resolveTabIndexJumpFromEvent(cfg.tabIndexModifier, event)
  if (indexTarget !== null) {
    return guardRepeat({ type: 'tab-index', target: indexTarget })
  }

  // 2. Configurable terminal native actions
  if (cfg.terminalNewTab && matchesShortcutEvent(cfg.terminalNewTab, event)) {
    return guardRepeat({ type: 'new-tab' })
  }
  if (cfg.terminalCloseTab && matchesShortcutEvent(cfg.terminalCloseTab, event)) {
    return guardRepeat({ type: 'close-tab' })
  }
  if (cfg.terminalFind && matchesShortcutEvent(cfg.terminalFind, event)) {
    return guardRepeat({ type: 'find' })
  }
  if (cfg.terminalClear && matchesShortcutEvent(cfg.terminalClear, event)) {
    return guardRepeat({ type: 'clear' })
  }
  if (cfg.terminalSelectAll && matchesShortcutEvent(cfg.terminalSelectAll, event)) {
    return guardRepeat({ type: 'select-all' })
  }
  if (cfg.terminalScrollBottom && matchesShortcutEvent(cfg.terminalScrollBottom, event)) {
    return { type: 'scroll-bottom' }
  }

  if (!inXterm) {
    return { type: 'passthrough' }
  }

  // 3. Built-in native Windows Terminal / Linux / VS Code xterm chords
  const key = event.key
  const modCtrl = event.ctrlKey && !event.altKey && !event.metaKey

  // Classic Windows / Linux terminal clipboard: Ctrl+Insert (copy) & Shift+Insert (paste)
  if (key === 'Insert' && modCtrl && !event.shiftKey) {
    return hasSelection ? { type: 'copy-selection' } : { type: 'consume-noop' }
  }
  if (key === 'Insert' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    return { type: 'paste' }
  }

  // Windows Terminal / VS Code viewport scrolling (repeatable when held)
  if (modCtrl && event.shiftKey) {
    if (key === 'ArrowUp') return { type: 'scroll-line-up' }
    if (key === 'ArrowDown') return { type: 'scroll-line-down' }
    if (key === 'PageUp') return { type: 'scroll-page-up' }
    if (key === 'PageDown') return { type: 'scroll-page-down' }
    if (key === 'Home') return { type: 'scroll-top' }
    if (key === 'End') return { type: 'scroll-bottom' }
  }

  // 4. Existing baseline xterm shortcuts (Ctrl+C, Ctrl+Shift+C, Ctrl+V, Ctrl+Shift+V, Ctrl+F, Ctrl+=/-/0)
  const legacy = resolveTerminalKeyAction({
    type: event.type ?? 'keydown',
    key: event.key,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    hasSelection
  })
  return { type: legacy }
}

export type DiffNavigationShortcutAction = 'next-file' | 'prev-file' | 'next-hunk' | 'prev-hunk' | null

export interface DiffNavigationShortcutInput {
  shortcuts?: Partial<ShortcutSettings> | null
  event: ShortcutEventLike & {
    isComposing?: boolean
    keyCode?: number
    defaultPrevented?: boolean
  }
  inReviewSurface: boolean
  targetEditable: boolean
  canStepNextFile: boolean
  canStepPrevFile: boolean
  hasHunks: boolean
}

export function resolveDiffNavigationShortcut(
  input: DiffNavigationShortcutInput
): DiffNavigationShortcutAction {
  const { event } = input
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return null
  const cfg = resolveEffectiveShortcuts(input.shortcuts)

  if (input.inReviewSurface) {
    if (input.canStepNextFile && cfg.diffNextFile && matchesShortcutEvent(cfg.diffNextFile, event)) {
      return 'next-file'
    }
    if (input.canStepPrevFile && cfg.diffPrevFile && matchesShortcutEvent(cfg.diffPrevFile, event)) {
      return 'prev-file'
    }
  }

  if (input.hasHunks && !input.targetEditable) {
    if (cfg.diffNextHunk && matchesShortcutEvent(cfg.diffNextHunk, event)) {
      return 'next-hunk'
    }
    if (cfg.diffPrevHunk && matchesShortcutEvent(cfg.diffPrevHunk, event)) {
      return 'prev-hunk'
    }
  }

  return null
}
