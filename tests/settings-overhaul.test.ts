import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'
import { sanitizeSettingsForBackupArchive } from '@core/backup/DataBackupService'
import {
  DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_CHAT_BEHAVIOR_SETTINGS,
  DEFAULT_SETTINGS,
  DEFAULT_WORKBENCH_PREFERENCES,
  SettingsStore,
  sanitizeAppearanceSettings,
  sanitizeChatBehaviorSettings,
  sanitizeWorkbenchPreferences
} from '@core/config/SettingsStore'
import { resolveNativeIdeExecutable } from '@core/ide/ExternalIdeService'
import { createPatchbayPaths } from '@core/paths'
import { resolveDefaultShell } from '@core/terminal/TerminalManager'
import {
  BYTES_PER_GB,
  PATCHBAY_SHORTCUTS,
  SETTINGS_SEARCH_CATALOG,
  buildSettingsDraftFromSettings,
  getDirtySettingsAreas,
  getDirtySettingsTabs,
  isSettingsDraftDirty,
  resolveEffectiveColorMode,
  searchSettingsCatalog,
  toggleEffectiveColorMode,
  validateCacheMaxDiskGbInput,
  validateTtlDaysInput
} from '@renderer/utils/settingsHelpers'
import type { AccentThemeId, TerminalShellPreset, UiDensity } from '@shared/types'
import { readRendererStyles } from './helpers/readRendererStyles'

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

describe('Settings overhaul: core persistence, sanitization & backup fidelity', () => {
  it('sanitizes and clamps appearance, chatBehavior, and workbench preferences safely', () => {
    expect(sanitizeAppearanceSettings(undefined)).toEqual(DEFAULT_APPEARANCE_SETTINGS)
    expect(
      sanitizeAppearanceSettings({
        colorMode: 'invalid' as unknown as 'dark',
        accentTheme: 'invalid' as AccentThemeId,
        uiDensity: 'wide' as UiDensity,
        chatFontSize: 99,
        codeFontSize: 8
      })
    ).toEqual({
      colorMode: 'dark',
      accentTheme: 'cobalt',
      uiDensity: 'comfortable',
      chatFontSize: 16,
      codeFontSize: 11
    })

    expect(
      sanitizeAppearanceSettings({
        colorMode: 'light',
        accentTheme: 'emerald',
        uiDensity: 'compact',
        chatFontSize: 14,
        codeFontSize: 13.4
      })
    ).toEqual({
      colorMode: 'light',
      accentTheme: 'emerald',
      uiDensity: 'compact',
      chatFontSize: 14,
      codeFontSize: 13.5
    })

    expect(
      sanitizeAppearanceSettings({
        colorMode: 'system'
      }).colorMode
    ).toBe('system')

    expect(sanitizeChatBehaviorSettings(undefined)).toEqual(DEFAULT_CHAT_BEHAVIOR_SETTINGS)
    expect(
      sanitizeChatBehaviorSettings({
        sendOnEnter: false,
        defaultExpandThinking: true,
        defaultExpandTools: true,
        autoTagNewSessions: false
      })
    ).toEqual({
      sendOnEnter: false,
      defaultExpandThinking: true,
      defaultExpandTools: true,
      autoTagNewSessions: false
    })

    expect(sanitizeWorkbenchPreferences(undefined)).toEqual(DEFAULT_WORKBENCH_PREFERENCES)
    expect(
      sanitizeWorkbenchPreferences({
        diffLineWrap: true,
        diffCollapseUnchanged: true,
        terminalShell: 'unknown' as TerminalShellPreset,
        terminalFontSize: 42
      })
    ).toEqual({
      diffLineWrap: true,
      diffCollapseUnchanged: true,
      terminalShell: 'auto',
      terminalFontSize: 20
    })
  })

  it('persists new preferences across reload and retains them in backup archives', () => {
    const dataRoot = makeTempDir('patchbay-settings-overhaul-')
    const store = new SettingsStore(createPatchbayPaths(dataRoot))
    store.init()

    const updated = store.update({
      appearance: {
        accentTheme: 'violet',
        uiDensity: 'compact',
        chatFontSize: 15,
        codeFontSize: 14
      },
      chatBehavior: {
        sendOnEnter: false,
        defaultExpandThinking: true,
        defaultExpandTools: false,
        autoTagNewSessions: false
      },
      workbench: {
        diffLineWrap: true,
        diffCollapseUnchanged: true,
        terminalShell: 'pwsh',
        terminalFontSize: 14.5
      },
      externalIde: {
        preset: 'cursor',
        executablePath: null,
        argsTemplate: ['--goto', '{file}:{line}:{col}']
      }
    })

    const reloaded = new SettingsStore(createPatchbayPaths(dataRoot)).get()
    expect(reloaded.appearance).toEqual(updated.appearance)
    expect(reloaded.chatBehavior).toEqual(updated.chatBehavior)
    expect(reloaded.workbench).toEqual(updated.workbench)
    expect(reloaded.externalIde.preset).toBe('cursor')

    const archived = sanitizeSettingsForBackupArchive(reloaded)
    expect(archived.appearance).toEqual(updated.appearance)
    expect(archived.chatBehavior).toEqual(updated.chatBehavior)
    expect(archived.workbench).toEqual(updated.workbench)
    expect(archived.externalIde.preset).toBe('cursor')
  })
})

describe('Settings overhaul: TerminalManager shell presets & Cursor IDE shim resolution', () => {
  it('resolves Windows shell presets with graceful fallback when optional shells are missing', () => {
    const env = {
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      ProgramFiles: 'C:\\Program Files',
      PATH: 'C:\\Tools;C:\\Program Files\\PowerShell\\7'
    }

    expect(resolveDefaultShell('win32', 'auto', { env, existsSync: () => false }).shell).toBe(
      'powershell.exe'
    )
    expect(resolveDefaultShell('win32', 'cmd', { env, existsSync: () => false })).toEqual({
      shell: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/K', 'chcp 65001 >nul']
    })

    // pwsh present vs missing fallback
    const hasPwsh = (p: string) =>
      p.toLowerCase() === 'c:\\program files\\powershell\\7\\pwsh.exe'
    expect(resolveDefaultShell('win32', 'pwsh', { env, existsSync: hasPwsh }).shell).toBe(
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    )
    expect(resolveDefaultShell('win32', 'pwsh', { env, existsSync: () => false }).shell).toBe(
      'powershell.exe'
    )

    // git-bash present vs missing fallback
    const hasGitBash = (p: string) => p.toLowerCase() === 'c:\\program files\\git\\bin\\bash.exe'
    expect(resolveDefaultShell('win32', 'git-bash', { env, existsSync: hasGitBash })).toEqual({
      shell: 'C:\\Program Files\\Git\\bin\\bash.exe',
      args: ['--login', '-i']
    })
    expect(resolveDefaultShell('win32', 'git-bash', { env, existsSync: () => false }).shell).toBe(
      'powershell.exe'
    )
  })

  it('resolves Windows cursor.cmd shim to native Cursor.exe', () => {
    const fakeExists = (p: string) =>
      p.toLowerCase() === 'c:\\users\\dev\\appdata\\local\\programs\\cursor\\cursor.exe'
    expect(
      resolveNativeIdeExecutable(
        'C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin\\cursor.cmd',
        (p) =>
          p.toLowerCase() ===
          'c:\\users\\dev\\appdata\\local\\programs\\cursor\\resources\\app\\cursor.exe',
        'win32'
      )
    ).toBe('C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\resources\\app\\Cursor.exe')
    expect(
      resolveNativeIdeExecutable(
        'C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\bin\\cursor.cmd',
        fakeExists,
        'win32'
      )
    ).toBe('C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe')
  })
})

describe('Settings overhaul: helpers dirty check, TTL validation, search & shortcuts', () => {
  it('tracks per-tab dirty indicators and resolves/toggles effective color modes cleanly', () => {
    const base = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    expect(getDirtySettingsTabs(base, { ...base }, false).size).toBe(0)

    const dirtyTabs = getDirtySettingsTabs(
      base,
      {
        ...base,
        colorMode: 'light',
        maxTokens: '1000000',
        ttlMaxDiskGb: '4'
      },
      true
    )
    expect([...dirtyTabs].sort()).toEqual(['cache', 'context', 'general', 'remote'])

    expect(resolveEffectiveColorMode('dark', true)).toBe('dark')
    expect(resolveEffectiveColorMode('light', false)).toBe('light')
    expect(resolveEffectiveColorMode('system', true)).toBe('light')
    expect(resolveEffectiveColorMode('system', false)).toBe('dark')

    expect(toggleEffectiveColorMode('dark')).toBe('light')
    expect(toggleEffectiveColorMode('light')).toBe('dark')
    expect(toggleEffectiveColorMode('system', true)).toBe('dark')
    expect(toggleEffectiveColorMode('system', false)).toBe('light')
  })

  it('detects dirty changes for appearance, chatBehavior, workbench & TTL without triggering CLI/IDE probes', () => {
    const base = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    expect(isSettingsDraftDirty(base, { ...base })).toBe(false)

    for (const patch of [
      { accentTheme: 'emerald' as const },
      { uiDensity: 'compact' as const },
      { chatFontSize: 15 },
      { codeFontSize: 14 },
      { sendOnEnter: false },
      { defaultExpandThinking: true },
      { defaultExpandTools: true },
      { diffLineWrap: true },
      { diffCollapseUnchanged: true },
      { terminalShell: 'cmd' as const },
      { terminalFontSize: 15 },
      { ttlTmpAndTrashDays: '14' },
      { ttlMaxDiskGb: '4' }
    ]) {
      const next = { ...base, ...patch }
      expect(isSettingsDraftDirty(base, next)).toBe(true)
      expect(getDirtySettingsAreas(base, next)).toEqual({
        defaultsChanged: true,
        svnChanged: false,
        ideChanged: false,
        contextChanged: false
      })
    }
  })

  it('validates TTL retention days and max disk GB strictly', () => {
    expect(validateTtlDaysInput('7', 'tmp/trash')).toEqual({ valid: true, value: 7, error: null })
    expect(validateTtlDaysInput('0', 'tmp/trash').valid).toBe(false)
    expect(validateTtlDaysInput('999', 'tmp/trash').valid).toBe(false)
    expect(validateTtlDaysInput('3.5', 'tmp/trash').valid).toBe(false)

    expect(validateCacheMaxDiskGbInput('2')).toEqual({
      valid: true,
      gb: 2,
      bytes: 2 * BYTES_PER_GB,
      error: null
    })
    expect(validateCacheMaxDiskGbInput('0.5').valid).toBe(true)
    expect(validateCacheMaxDiskGbInput('0.05').valid).toBe(false)
    expect(validateCacheMaxDiskGbInput('60').valid).toBe(false)
    expect(validateCacheMaxDiskGbInput('abc').valid).toBe(false)
  })

  it('searches settings catalog across Chinese/English multi-token queries', () => {
    expect(searchSettingsCatalog('')).toEqual([])
    expect(searchSettingsCatalog('   ')).toEqual([])

    const cursorHits = searchSettingsCatalog('cursor ide')
    expect(cursorHits.some((h) => h.id === 'external-ide' && h.tab === 'workbench')).toBe(true)

    const shellHits = searchSettingsCatalog('终端 shell')
    expect(shellHits.some((h) => h.id === 'terminal-prefs' && h.tab === 'workbench')).toBe(true)

    const themeHits = searchSettingsCatalog('主题 字体')
    expect(themeHits.some((h) => h.id === 'appearance' && h.tab === 'general')).toBe(true)

    const ttlHits = searchSettingsCatalog('TTL 缓存')
    expect(ttlHits.some((h) => h.id === 'cache-ttl' && h.tab === 'cache')).toBe(true)

    expect(SETTINGS_SEARCH_CATALOG.length).toBeGreaterThanOrEqual(15)
    expect(PATCHBAY_SHORTCUTS.length).toBeGreaterThanOrEqual(2)
  })
})

describe('Settings overhaul: end-to-end renderer & CSS wiring invariants', () => {
  const rendererRoot = path.resolve(__dirname, '../src/renderer')
  const readRenderer = (rel: string) => fs.readFileSync(path.join(rendererRoot, rel), 'utf8')

  it('wires appearance tokens, bidirectional preferences, 7-tab SettingsModal & CSS', () => {
    const appSrc = readRenderer('App.tsx')
    expect(appSrc).toContain('root.dataset.accent = appearance.accentTheme')
    expect(appSrc).toContain('root.dataset.density = appearance.uiDensity')
    expect(appSrc).toContain("root.style.setProperty('--chat-font-size'")
    expect(appSrc).toContain("root.style.setProperty('--code-font-size'")
    expect(appSrc).toContain('setEditorPrefs({')

    const composerSrc = readPromptComposerSource()
    expect(composerSrc).toContain('settings?.chatBehavior?.sendOnEnter')

    const chatPaneSrc = readRenderer('components/ChatPane.tsx')
    expect(chatPaneSrc).toContain('defaultExpandThinking')
    expect(chatPaneSrc).toContain('defaultExpandTools')

    const terminalSrc = readRenderer('components/TerminalPanel.tsx')
    expect(terminalSrc).toContain('settings?.workbench?.terminalFontSize')

    const workbenchSrc = readRenderer('components/RightWorkbench.tsx')
    expect(workbenchSrc).toContain('diffCollapseUnchanged: next')
    expect(workbenchSrc).toContain('diffLineWrap: next')

    const settingsSrc = readRenderer('components/SettingsModal.tsx')
    const settingsDraftSrc = readRenderer('components/settings/SettingsDraftContext.tsx')
    const generalTabSrc = readRenderer('components/settings/GeneralSettingsTab.tsx')
    const shortcutsTabSrc = readRenderer('components/settings/ShortcutsSettingsTab.tsx')
    const workbenchTabSrc = readRenderer('components/settings/WorkbenchSettingsTab.tsx')
    const cacheBackupTabSrc = readRenderer('components/settings/CacheBackupSettingsTab.tsx')
    expect(settingsSrc).toContain('searchSettingsCatalog(')
    expect(generalTabSrc).toContain('ACCENT_THEME_OPTIONS')
    expect(workbenchTabSrc).toContain('TERMINAL_SHELL_OPTIONS')
    expect(shortcutsTabSrc).toContain('PATCHBAY_SHORTCUTS')
    expect(cacheBackupTabSrc).toContain('分级清理保留期与容量上限')
    expect(settingsDraftSrc).toContain('restorePersistedAppearancePreview')

    const css = readRendererStyles()
    expect(css).toContain(":root[data-accent='emerald']")
    expect(css).toContain(":root[data-accent='violet']")
    expect(css).toContain(":root[data-accent='amber']")
    expect(css).toContain(":root[data-density='compact']")
    expect(css).toContain('.settings-search-box')
    expect(css).toContain('.settings-swatch-grid')
    expect(css).toContain('.settings-ttl-grid')
    expect(css).toMatch(/\.settings-nav-item\s*\{[\s\S]*justify-content:\s*flex-start;/)
    expect(css).toMatch(/\.settings-swatch-card\s*\{[\s\S]*justify-content:\s*flex-start;/)
  })
})
