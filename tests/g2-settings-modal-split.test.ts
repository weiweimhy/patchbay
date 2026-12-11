import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SHORTCUT_SETTINGS } from '@shared/shortcuts'
import { DEFAULT_SETTINGS } from '../src/core/config/SettingsStore'
import {
  applySettingsDraftPatch,
  buildSettingsDraftFromSettings,
  getDirtySettingsTabs,
  isSettingsDraftDirty,
  resetSettingsDraftTabToDefaults
} from '../src/renderer/utils/settingsHelpers'

const REPO_ROOT = path.resolve(__dirname, '..')

describe('G2.3 SettingsModal split & SettingsDraftContext invariants', () => {
  it('detects dirty tabs cleanly when patching draft and clears dirty state on reset', () => {
    const baseline = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    expect(isSettingsDraftDirty(baseline, baseline)).toBe(false)
    expect(Array.from(getDirtySettingsTabs(baseline, baseline, false))).toEqual([])

    const modified = applySettingsDraftPatch(baseline, {
      accentTheme: 'emerald',
      watchdogStallSeconds: '180',
      maxTokens: '256000',
      ttlMaxDiskGb: '4'
    })

    expect(isSettingsDraftDirty(baseline, modified)).toBe(true)
    const dirtyTabs = getDirtySettingsTabs(baseline, modified, false)
    expect(dirtyTabs.has('general')).toBe(true)
    expect(dirtyTabs.has('agent')).toBe(true)
    expect(dirtyTabs.has('context')).toBe(true)
    expect(dirtyTabs.has('cache')).toBe(true)
    expect(dirtyTabs.has('workbench')).toBe(false)
    expect(dirtyTabs.has('shortcuts')).toBe(false)

    // Resetting individual tabs restores only that tab's defaults without touching sibling tabs
    const afterResetGeneral = resetSettingsDraftTabToDefaults(modified, 'general')
    expect(afterResetGeneral.accentTheme).toBe('cobalt')
    expect(afterResetGeneral.watchdogStallSeconds).toBe('180')
    expect(afterResetGeneral.maxTokens).toBe('256000')
    expect(getDirtySettingsTabs(baseline, afterResetGeneral, false).has('general')).toBe(false)
    expect(getDirtySettingsTabs(baseline, afterResetGeneral, false).has('agent')).toBe(true)
  })

  it('resets every resettable settings tab to factory defaults independently', () => {
    const baseline = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    const customized = applySettingsDraftPatch(baseline, {
      colorMode: 'light',
      chatFontSize: 16,
      sendOnEnter: false,
      closeBehavior: 'quit',
      notifDnd: true,
      shortcuts: {
        ...DEFAULT_SHORTCUT_SETTINGS,
        toggleLeftPane: 'ctrl+shift+b'
      },
      defaultEngine: 'codex',
      defaultModel: 'gpt-5',
      defaultMode: 'auto',
      watchdogEnabled: false,
      watchdogStallSeconds: '300',
      diffLineWrap: true,
      diffCollapseUnchanged: true,
      terminalShell: 'pwsh',
      terminalFontSize: 15,
      svnPath: 'C:\\svn\\svn.exe',
      idePreset: 'cursor',
      ideExecutablePath: 'C:\\Cursor\\Cursor.exe',
      ideArgsText: '--reuse-window\n{file}',
      compactEnabled: false,
      maxTokens: '256000',
      contextRatio: '85',
      overridesText: '{"codex":{"maxTokens":300000}}',
      ttlTmpAndTrashDays: '3',
      ttlAcceptedBaselinesDays: '4',
      ttlPendingBaselinesDays: '21',
      ttlCheckpointsAndHandoffDays: '90',
      ttlMaxDiskGb: '5'
    })

    const resetShortcuts = resetSettingsDraftTabToDefaults(customized, 'shortcuts')
    expect(resetShortcuts.shortcuts).toEqual(DEFAULT_SHORTCUT_SETTINGS)
    expect(resetShortcuts.defaultEngine).toBe('codex')

    const resetAgent = resetSettingsDraftTabToDefaults(resetShortcuts, 'agent')
    expect(resetAgent.defaultEngine).toBe('agy')
    expect(resetAgent.defaultModel).toBe('')
    expect(resetAgent.defaultMode).toBe('approve-edits')
    expect(resetAgent.watchdogEnabled).toBe(true)
    expect(resetAgent.watchdogStallSeconds).toBe('90')
    expect(resetAgent.idePreset).toBe('cursor')

    const resetWorkbench = resetSettingsDraftTabToDefaults(resetAgent, 'workbench')
    expect(resetWorkbench.diffLineWrap).toBe(false)
    expect(resetWorkbench.diffCollapseUnchanged).toBe(false)
    expect(resetWorkbench.terminalShell).toBe('auto')
    expect(resetWorkbench.terminalFontSize).toBe(12.5)
    expect(resetWorkbench.svnPath).toBe('')
    expect(resetWorkbench.idePreset).toBe('vscode')
    expect(resetWorkbench.ideExecutablePath).toBe('')

    const resetContext = resetSettingsDraftTabToDefaults(resetWorkbench, 'context')
    expect(resetContext.compactEnabled).toBe(true)
    expect(resetContext.maxTokens).toBe('512000')
    expect(resetContext.contextRatio).toBe('70')
    expect(resetContext.overridesText).toBe('{}')

    const resetCache = resetSettingsDraftTabToDefaults(resetContext, 'cache')
    expect(resetCache.ttlTmpAndTrashDays).toBe('7')
    expect(resetCache.ttlAcceptedBaselinesDays).toBe('7')
    expect(resetCache.ttlPendingBaselinesDays).toBe('14')
    expect(resetCache.ttlCheckpointsAndHandoffDays).toBe('60')
    expect(resetCache.ttlMaxDiskGb).toBe('2')

    const resetAll = resetSettingsDraftTabToDefaults(resetCache, 'general')
    expect(isSettingsDraftDirty(baseline, resetAll)).toBe(false)

    // Non-resettable tabs (e.g. remote / usage / prompts) leave draft untouched
    const unchanged = resetSettingsDraftTabToDefaults(customized, 'remote')
    expect(unchanged).toBe(customized)
  })

  it('converges SettingsModal shell to ~500 lines, splits 6 tabs + context, and removes index keys', () => {
    const modalPath = path.join(REPO_ROOT, 'src/renderer/components/SettingsModal.tsx')
    const modalSrc = fs.readFileSync(modalPath, 'utf8')
    const modalLineCount = modalSrc.split(/\r?\n/).length
    expect(modalLineCount).toBeLessThanOrEqual(550)
    expect(modalSrc).toContain('export const SettingsModal')
    expect(modalSrc).toContain('<SettingsDraftProvider')
    expect((modalSrc.match(/\buseState\b/g) ?? []).length).toBeLessThanOrEqual(6)

    const settingsDir = path.join(REPO_ROOT, 'src/renderer/components/settings')
    const expectedFiles = [
      'SettingsDraftContext.tsx',
      'SettingsFooter.tsx',
      'GeneralSettingsTab.tsx',
      'ShortcutsSettingsTab.tsx',
      'AgentSettingsTab.tsx',
      'WorkbenchSettingsTab.tsx',
      'ContextSettingsTab.tsx',
      'CacheBackupSettingsTab.tsx'
    ]
    for (const fileName of expectedFiles) {
      const fullPath = path.join(settingsDir, fileName)
      expect(fs.existsSync(fullPath), `${fileName} must exist`).toBe(true)
      const content = fs.readFileSync(fullPath, 'utf8')
      expect(content, `${fileName} must not use array index keys`).not.toMatch(
        /key=\{(?:idx|index|i)\}/
      )
    }

    const draftCtxSrc = fs.readFileSync(path.join(settingsDir, 'SettingsDraftContext.tsx'), 'utf8')
    expect((draftCtxSrc.match(/\buseState\b/g) ?? []).length).toBeLessThanOrEqual(15)
    expect(draftCtxSrc).toContain('consumeExpandSectionSignal')
    expect(draftCtxSrc).toMatch(/if \(settingsTab === 'shortcuts'\)[\s\S]{0,120}setResetRevision\(/)
    expect(draftCtxSrc).toMatch(/const switched = await handleSelectTab\(tab\)\s*if \(!switched\) return/)

    const workbenchTabSrc = fs.readFileSync(path.join(settingsDir, 'WorkbenchSettingsTab.tsx'), 'utf8')
    expect(workbenchTabSrc).toContain('key={`${check.key}:${line}:${occ}`}')
    expect(workbenchTabSrc).toContain("consumeExpandSectionSignal('section-doctor')")

    const cacheBackupTabSrc = fs.readFileSync(
      path.join(settingsDir, 'CacheBackupSettingsTab.tsx'),
      'utf8'
    )
    expect(cacheBackupTabSrc).toContain("consumeExpandSectionSignal('section-data-backup')")
  })
})
