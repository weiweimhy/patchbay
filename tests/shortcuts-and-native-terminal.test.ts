import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sanitizeSettingsForBackupArchive } from '@core/backup/DataBackupService'
import { DEFAULT_SETTINGS, SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import {
  captureShortcutFromEvent,
  countCustomizedShortcuts,
  DEFAULT_SHORTCUT_SETTINGS,
  detectShortcutConflicts,
  formatShortcutDisplay,
  matchesShortcutEvent,
  parseShortcutString,
  resolveTabIndexJumpFromEvent,
  resolveTabIndexTarget,
  sanitizeShortcutSettings,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_LAYER_GROUPS,
  stepCyclicIndex
} from '@shared/shortcuts'
import { resolveGlobalShortcut } from '@renderer/utils/layoutClamp'
import {
  buildSettingsDraftFromSettings,
  getDirtySettingsAreas,
  isSettingsDraftDirty,
  searchSettingsCatalog
} from '@renderer/utils/settingsHelpers'
import {
  resolveDiffNavigationShortcut,
  resolveNativeTerminalKeyAction,
  resolveWorkbenchSubTabAction
} from '@renderer/utils/workbenchShortcuts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Global 5-layer configurable shortcuts & native terminal experience', () => {
  describe('Shortcut parsing, sanitization, recording, display & cross-layer conflict detection', () => {
    it('normalizes canonical modifier order, allows empty string to unbind, and rejects unsafe bare keys', () => {
      expect(parseShortcutString('shift+ctrl+tab')).toEqual({
        ctrl: true,
        alt: false,
        shift: true,
        meta: false,
        key: 'Tab'
      })
      expect(parseShortcutString('F8')).toEqual({
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
        key: 'F8'
      })
      expect(parseShortcutString('a')).toBeNull()
      expect(parseShortcutString('Shift+A')).toBeNull()
      expect(parseShortcutString('Tab')).toBeNull()

      const sanitized = sanitizeShortcutSettings({
        toggleRightPane: 'ctrl+alt+j',
        tabNext: 'ctrl+pgdn',
        tabPrev: 'invalid-bare-key',
        tabClose: '',
        tabIndexModifier: 'ctrl',
        terminalNewTab: 'shift+ctrl+t',
        terminalCloseTab: 'ctrl+shift+w'
      })
      expect(sanitized.toggleRightPane).toBe('Ctrl+Alt+J')
      expect(sanitized.tabNext).toBe('Ctrl+PageDown')
      expect(sanitized.tabPrev).toBe(DEFAULT_SHORTCUT_SETTINGS.tabPrev)
      expect(sanitized.tabClose).toBe('')
      expect(sanitized.tabIndexModifier).toBe('ctrl')
      expect(sanitized.terminalNewTab).toBe('Ctrl+Shift+T')
      expect(sanitized.terminalCloseTab).toBe('Ctrl+Shift+W')
    })

    it('captures shortcuts accurately across Windows and macOS Option-key layouts via event.code', () => {
      expect(
        captureShortcutFromEvent({
          key: '∑',
          code: 'KeyW',
          ctrlKey: false,
          altKey: true,
          shiftKey: false,
          metaKey: false
        })
      ).toEqual({ ok: true, binding: 'Alt+W' })

      expect(
        captureShortcutFromEvent({
          key: 'Control',
          code: 'ControlLeft',
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
          metaKey: false
        })
      ).toEqual({ ok: false, reason: 'modifier-only' })

      expect(
        captureShortcutFromEvent({
          key: 't',
          code: 'KeyT',
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          metaKey: false
        })
      ).toEqual({ ok: false, reason: 'needs-modifier' })

      expect(
        matchesShortcutEvent('Alt+W', {
          key: '∑',
          code: 'KeyW',
          ctrlKey: false,
          altKey: true,
          shiftKey: false,
          metaKey: false
        })
      ).toBe(true)
    })

    it('guarantees zero default conflicts across all 5 layers and detects duplicate/tab-index/builtin collisions', () => {
      expect(SHORTCUT_LAYER_GROUPS).toHaveLength(5)
      expect(SHORTCUT_ACTION_IDS.length).toBeGreaterThanOrEqual(23)
      expect(
        Object.values(detectShortcutConflicts(DEFAULT_SHORTCUT_SETTINGS)).every((v) => v === null)
      ).toBe(true)
      expect(countCustomizedShortcuts(DEFAULT_SHORTCUT_SETTINGS)).toBe(0)

      // Intentionally sharing tabClose & terminalCloseTab is allowed
      const sharedClose = detectShortcutConflicts({
        ...DEFAULT_SHORTCUT_SETTINGS,
        tabClose: 'Ctrl+Shift+W',
        terminalCloseTab: 'Ctrl+Shift+W'
      })
      expect(sharedClose.tabClose).toBeNull()
      expect(sharedClose.terminalCloseTab).toBeNull()

      const conflicted = detectShortcutConflicts({
        ...DEFAULT_SHORTCUT_SETTINGS,
        tabNext: 'Ctrl+Tab',
        tabPrev: 'Ctrl+Tab',
        terminalNewTab: 'Ctrl+B',
        togglePluginDock: 'Ctrl+Alt+1',
        diffNextHunk: 'Ctrl+F'
      })
      expect(conflicted.tabNext?.kind).toBe('duplicate')
      expect(conflicted.tabPrev?.kind).toBe('duplicate')
      expect(conflicted.terminalNewTab?.kind).toBe('duplicate')
      expect(conflicted.toggleLeftPane?.kind).toBe('duplicate')
      expect(conflicted.togglePluginDock?.kind).toBe('duplicate')
      expect(conflicted.diffNextHunk?.kind).toBe('builtin')

      expect(formatShortcutDisplay('Ctrl+Shift+Tab', 'Win32')).toBe('Ctrl + Shift + Tab')
      expect(formatShortcutDisplay('', 'Win32')).toBe('未绑定')
    })

    it('resolves 1-9 direct tab jumps with 9 targeting the last tab and handles cyclic stepping', () => {
      expect(
        resolveTabIndexJumpFromEvent('ctrl+alt', {
          key: '1',
          code: 'Digit1',
          ctrlKey: true,
          altKey: true,
          shiftKey: false,
          metaKey: false
        })
      ).toBe(0)
      expect(
        resolveTabIndexJumpFromEvent('ctrl+alt', {
          key: '9',
          code: 'Digit9',
          ctrlKey: true,
          altKey: true,
          shiftKey: false,
          metaKey: false
        })
      ).toBe('last')
      expect(
        resolveTabIndexJumpFromEvent('ctrl', {
          key: '2',
          code: 'Digit2',
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
          metaKey: false
        })
      ).toBe(1)
      expect(
        resolveTabIndexJumpFromEvent('off', {
          key: '1',
          code: 'Digit1',
          ctrlKey: true,
          altKey: true,
          shiftKey: false,
          metaKey: false
        })
      ).toBeNull()

      const tabs = ['a', 'b', 'c']
      expect(resolveTabIndexTarget(tabs, 0)).toBe('a')
      expect(resolveTabIndexTarget(tabs, 'last')).toBe('c')
      expect(resolveTabIndexTarget(tabs, 5)).toBeNull()

      expect(stepCyclicIndex(2, 3, 'next')).toBe(0)
      expect(stepCyclicIndex(0, 3, 'prev')).toBe(2)
      expect(stepCyclicIndex(-1, 3, 'next')).toBe(0)
      expect(stepCyclicIndex(-1, 3, 'prev')).toBe(2)
    })
  })

  describe('Layer 1 & 2 configurable global layout & primary panel navigation', () => {
    const base = {
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      repeat: false,
      inTerminal: false,
      modalBlocked: false,
      shortcuts: DEFAULT_SHORTCUT_SETTINGS
    }

    it('aligns Alt+1..4 strictly with visual panel order (Files/VCS/Diff/Terminal) and never maps Ctrl+Tab to right pane', () => {
      expect(resolveGlobalShortcut({ ...base, altKey: true, key: '1', code: 'Digit1' })).toBe(
        'focus-workbench-files'
      )
      expect(resolveGlobalShortcut({ ...base, altKey: true, key: '2', code: 'Digit2' })).toBe(
        'focus-workbench-vcs'
      )
      expect(resolveGlobalShortcut({ ...base, altKey: true, key: '3', code: 'Digit3' })).toBe(
        'focus-workbench-diff'
      )
      expect(resolveGlobalShortcut({ ...base, altKey: true, key: '4', code: 'Digit4' })).toBe(
        'focus-workbench-terminal'
      )

      // Ctrl+Tab must NEVER toggle the right pane; Ctrl+J toggles right pane and Ctrl+` toggles terminal
      expect(resolveGlobalShortcut({ ...base, ctrlKey: true, key: 'Tab', code: 'Tab' })).toBeNull()
      expect(resolveGlobalShortcut({ ...base, ctrlKey: true, key: 'j', code: 'KeyJ' })).toBe(
        'toggle-right'
      )
      // Works even when Chinese IME emits '·' with code='Backquote'
      expect(resolveGlobalShortcut({ ...base, ctrlKey: true, key: '·', code: 'Backquote' })).toBe(
        'toggle-terminal'
      )

      // Terminal protection preserves Shell Ctrl+B / Ctrl+K / Alt+1..4 while keeping Ctrl+J / Ctrl+` / Ctrl+,
      expect(
        resolveGlobalShortcut({ ...base, ctrlKey: true, key: 'b', code: 'KeyB', inTerminal: true })
      ).toBeNull()
      expect(
        resolveGlobalShortcut({ ...base, ctrlKey: true, key: 'k', code: 'KeyK', inTerminal: true })
      ).toBeNull()
      expect(
        resolveGlobalShortcut({ ...base, altKey: true, key: '3', code: 'Digit3', inTerminal: true })
      ).toBeNull()
      expect(
        resolveGlobalShortcut({ ...base, ctrlKey: true, key: 'j', code: 'KeyJ', inTerminal: true })
      ).toBe('toggle-right')
      expect(
        resolveGlobalShortcut({ ...base, ctrlKey: true, key: '`', code: 'Backquote', inTerminal: true })
      ).toBe('toggle-terminal')

      // Custom rebinding takes effect immediately
      const custom = { ...DEFAULT_SHORTCUT_SETTINGS, toggleRightPane: 'Ctrl+Alt+R' }
      expect(
        resolveGlobalShortcut({ ...base, shortcuts: custom, ctrlKey: true, key: 'j', code: 'KeyJ' })
      ).toBeNull()
      expect(
        resolveGlobalShortcut({
          ...base,
          shortcuts: custom,
          ctrlKey: true,
          altKey: true,
          key: 'r',
          code: 'KeyR'
        })
      ).toBe('toggle-right')
    })
  })

  describe('Core SettingsStore persistence, backup fidelity & SettingsModal helpers', () => {
    it('persists custom shortcuts across reload, retains them in backup archives, and routes Settings search to shortcuts tab', () => {
      const dataRoot = makeTempDir('patchbay-shortcuts-')
      const store = new SettingsStore(createPatchbayPaths(dataRoot))
      store.init()

      const customShortcuts = {
        ...DEFAULT_SHORTCUT_SETTINGS,
        toggleRightPane: 'Ctrl+Shift+J',
        tabNext: 'Ctrl+PageDown',
        tabPrev: 'Ctrl+PageUp',
        tabIndexModifier: 'ctrl' as const,
        diffNextHunk: 'Alt+ArrowDown',
        terminalNewTab: 'Alt+T'
      }
      const updated = store.update({ shortcuts: customShortcuts })
      const reloaded = new SettingsStore(createPatchbayPaths(dataRoot)).get()
      expect(reloaded.shortcuts).toEqual(customShortcuts)
      expect(updated.shortcuts).toEqual(customShortcuts)
      expect(countCustomizedShortcuts(reloaded.shortcuts!)).toBe(6)

      const archived = sanitizeSettingsForBackupArchive(reloaded)
      expect(archived.shortcuts).toEqual(customShortcuts)

      const baseDraft = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
      const modifiedDraft = buildSettingsDraftFromSettings(reloaded)
      expect(isSettingsDraftDirty(baseDraft, modifiedDraft)).toBe(true)
      expect(getDirtySettingsAreas(baseDraft, modifiedDraft).defaultsChanged).toBe(true)

      expect(
        searchSettingsCatalog('切标签').some(
          (e) => e.sectionId === 'section-shortcuts' && e.tab === 'shortcuts'
        )
      ).toBe(true)
    })
  })

  describe('Layer 3 & 4: Universal sub-tab resolver & Diff navigation shortcuts', () => {
    const baseEvent = {
      key: 'Tab',
      code: 'Tab',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: false,
      repeat: false,
      defaultPrevented: false
    }

    it('routes universal tab switching on diff, vcs, and terminal surfaces while isolating Ctrl+W to diff only', () => {
      expect(
        resolveWorkbenchSubTabAction({
          event: baseEvent,
          surface: 'diff',
          hasBlockingModal: false,
          targetInEditable: false,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toEqual({ type: 'tab-next' })

      expect(
        resolveWorkbenchSubTabAction({
          event: { ...baseEvent, shiftKey: true },
          surface: 'vcs',
          hasBlockingModal: false,
          targetInEditable: false,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toEqual({ type: 'tab-prev' })

      // Ctrl+W closes Diff/Preview tabs cleanly
      expect(
        resolveWorkbenchSubTabAction({
          event: { ...baseEvent, key: 'w', code: 'KeyW', ctrlKey: true },
          surface: 'diff',
          hasBlockingModal: false,
          targetInEditable: false,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toEqual({ type: 'tab-close' })

      // Ctrl+W does NOT close Terminal or VCS tabs (protects Shell backward-kill-word!)
      expect(
        resolveWorkbenchSubTabAction({
          event: { ...baseEvent, key: 'w', code: 'KeyW', ctrlKey: true },
          surface: 'terminal',
          hasBlockingModal: false,
          targetInEditable: false,
          targetInTerminal: true,
          targetInWorkbenchOrBody: true
        })
      ).toBeNull()
      expect(
        resolveWorkbenchSubTabAction({
          event: { ...baseEvent, key: 'w', code: 'KeyW', ctrlKey: true },
          surface: 'vcs',
          hasBlockingModal: false,
          targetInEditable: false,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toBeNull()

      // Modal blocks all tab shortcuts
      expect(
        resolveWorkbenchSubTabAction({
          event: baseEvent,
          surface: 'diff',
          hasBlockingModal: true,
          targetInEditable: false,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toBeNull()

      // Alt-only custom tabNext does not hijack non-terminal editable inputs
      expect(
        resolveWorkbenchSubTabAction({
          shortcuts: { ...DEFAULT_SHORTCUT_SETTINGS, tabNext: 'Alt+Right' },
          event: { ...baseEvent, key: 'ArrowRight', code: 'ArrowRight', ctrlKey: false, altKey: true },
          surface: 'diff',
          hasBlockingModal: false,
          targetInEditable: true,
          targetInTerminal: false,
          targetInWorkbenchOrBody: false
        })
      ).toBeNull()
    })

    it('resolves configurable Diff hunk & changed-file navigation shortcuts', () => {
      expect(
        resolveDiffNavigationShortcut({
          event: { key: 'F7', code: 'F7', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false },
          inReviewSurface: true,
          targetEditable: false,
          canStepNextFile: true,
          canStepPrevFile: true,
          hasHunks: true
        })
      ).toBe('next-hunk')

      expect(
        resolveDiffNavigationShortcut({
          event: { key: 'F7', code: 'F7', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false },
          inReviewSurface: true,
          targetEditable: false,
          canStepNextFile: true,
          canStepPrevFile: true,
          hasHunks: true
        })
      ).toBe('prev-hunk')

      expect(
        resolveDiffNavigationShortcut({
          event: {
            key: 'PageDown',
            code: 'PageDown',
            ctrlKey: true,
            altKey: false,
            shiftKey: false,
            metaKey: false
          },
          inReviewSurface: true,
          targetEditable: false,
          canStepNextFile: true,
          canStepPrevFile: true,
          hasHunks: true
        })
      ).toBe('next-file')

      // Custom rebinding & unbinding
      expect(
        resolveDiffNavigationShortcut({
          shortcuts: { ...DEFAULT_SHORTCUT_SETTINGS, diffNextHunk: 'Alt+ArrowDown' },
          event: {
            key: 'ArrowDown',
            code: 'ArrowDown',
            ctrlKey: false,
            altKey: true,
            shiftKey: false,
            metaKey: false
          },
          inReviewSurface: false,
          targetEditable: false,
          canStepNextFile: false,
          canStepPrevFile: false,
          hasHunks: true
        })
      ).toBe('next-hunk')
    })
  })

  describe('Layer 5: Native terminal shortcut resolver (Windows Terminal / VS Code / Shell passthrough)', () => {
    const baseKey = {
      type: 'keydown',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
      isComposing: false,
      repeat: false
    }

    it('supports native terminal tab management, search, clear, select-all, clipboard & viewport scroll', () => {
      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'T', code: 'KeyT' },
          hasSelection: false
        })
      ).toEqual({ type: 'new-tab' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'W', code: 'KeyW' },
          hasSelection: false
        })
      ).toEqual({ type: 'close-tab' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'F', code: 'KeyF' },
          hasSelection: false
        })
      ).toEqual({ type: 'find' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'K', code: 'KeyK' },
          hasSelection: false
        })
      ).toEqual({ type: 'clear' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'A', code: 'KeyA' },
          hasSelection: false
        })
      ).toEqual({ type: 'select-all' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'End', code: 'End' },
          hasSelection: false
        })
      ).toEqual({ type: 'scroll-bottom' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'Home', code: 'Home' },
          hasSelection: false
        })
      ).toEqual({ type: 'scroll-top' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'ArrowUp', code: 'ArrowUp', repeat: true },
          hasSelection: false
        })
      ).toEqual({ type: 'scroll-line-up' })

      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'PageDown', code: 'PageDown', repeat: true },
          hasSelection: false
        })
      ).toEqual({ type: 'scroll-page-down' })

      // Non-repeatable chords consume repeated presses so holding Ctrl+Shift+T never leaks 'T' to PTY
      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'T', code: 'KeyT', repeat: true },
          hasSelection: false
        })
      ).toEqual({ type: 'consume-noop' })

      // Classic Ctrl+Insert copy & Shift+Insert paste
      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'Insert', code: 'Insert', shiftKey: false },
          hasSelection: true
        })
      ).toEqual({ type: 'copy-selection' })
      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'Insert', code: 'Insert', shiftKey: false },
          hasSelection: false
        })
      ).toEqual({ type: 'consume-noop' })
      expect(
        resolveNativeTerminalKeyAction({
          event: { ...baseKey, key: 'Insert', code: 'Insert', ctrlKey: false, shiftKey: true },
          hasSelection: false
        })
      ).toEqual({ type: 'paste' })
    })

    it('preserves native Shell/Readline keys cleanly as passthrough (including Ctrl+W)', () => {
      const shellChords = [
        { key: 'r', code: 'KeyR', ctrlKey: true, shiftKey: false }, // reverse-i-search
        { key: 'w', code: 'KeyW', ctrlKey: true, shiftKey: false }, // backward-kill-word
        { key: 'a', code: 'KeyA', ctrlKey: true, shiftKey: false }, // beginning-of-line
        { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: false }, // kill-line
        { key: 'l', code: 'KeyL', ctrlKey: true, shiftKey: false }, // clear-screen redraw
        { key: 'c', code: 'KeyC', ctrlKey: true, shiftKey: false }, // SIGINT (no selection)
        { key: 'Home', code: 'Home', ctrlKey: false, shiftKey: true }, // PSReadLine select-to-start
        { key: 'End', code: 'End', ctrlKey: false, shiftKey: true } // PSReadLine select-to-end
      ]
      for (const chord of shellChords) {
        expect(
          resolveNativeTerminalKeyAction({
            event: {
              type: 'keydown',
              ...chord,
              altKey: false,
              metaKey: false,
              isComposing: false,
              repeat: false
            },
            hasSelection: false
          })
        ).toEqual({ type: 'passthrough' })
      }
    })
  })
})
