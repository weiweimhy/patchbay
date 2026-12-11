import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import {
  derivePluginRailIndicator,
  getUnpinnedEnabledPlugins,
  isNarrowPluginDrawer,
  matchIconPresetKey,
  PLUGIN_DOCK_NARROW_THRESHOLD,
  validatePluginEntryInput
} from '@renderer/utils/pluginDockHelpers'
import {
  buildSettingsDraftFromSettings,
  computeCacheBarSegments,
  filterAuditLogs,
  formatAutoCompactRulePreview,
  isSettingsDraftDirty,
  overridesRecordToRows,
  parseOverridesJsonText,
  rowsToOverridesRecord,
  validateAutoCompactMaxTokens,
  validateAutoCompactRatioPct,
  validateGatewayPortInput,
  validateGatewayPublicUrlInput
} from '@renderer/utils/settingsHelpers'
import type { RemoteAuditEntry } from '@shared/gateway'
import type { CacheStats, GlobalPlugin } from '@shared/types'
import { readRendererStyles } from './helpers/readRendererStyles'

describe('P5.8a GlobalPluginDock helpers: instant URL validation, icon presets & rail indicators', () => {
  it('validates allowed plugin protocols and blocks unsafe URLs/paths immediately', () => {
    expect(validatePluginEntryInput('https://docs.example.com/app')).toMatchObject({
      valid: true,
      kind: 'https'
    })
    expect(validatePluginEntryInput('http://localhost:5173/panel')).toMatchObject({
      valid: true,
      kind: 'http-localhost'
    })
    expect(validatePluginEntryInput('http://127.0.0.1:8080')).toMatchObject({
      valid: true,
      kind: 'http-localhost'
    })
    expect(validatePluginEntryInput('D:\\Tools\\dashboard.HTML')).toMatchObject({
      valid: true,
      kind: 'local-html'
    })
    expect(validatePluginEntryInput('/opt/plugins/view.htm')).toMatchObject({
      valid: true,
      kind: 'local-html'
    })
    expect(validatePluginEntryInput('file:///D:/tools/panel.html')).toMatchObject({
      valid: true,
      kind: 'local-html'
    })

    // Rejections
    expect(validatePluginEntryInput('').valid).toBe(false)
    expect(validatePluginEntryInput('http://example.com/unsafe').valid).toBe(false)
    expect(validatePluginEntryInput('javascript:alert(1)').valid).toBe(false)
    expect(validatePluginEntryInput('\\\\fileserver\\share\\panel.html').valid).toBe(false)
    expect(validatePluginEntryInput('D:\\Tools\\script.exe').valid).toBe(false)
    expect(validatePluginEntryInput('https://ok.test/\u0007bad').valid).toBe(false)
    expect(validatePluginEntryInput('file://remote-host/share/a.html').valid).toBe(false)
  })

  it('matches icon presets case-insensitively and derives rail indicator states accurately', () => {
    const keys = ['plug', 'globe', 'terminal', 'code']
    expect(matchIconPresetKey('GLOBE', keys)).toBe('globe')
    expect(matchIconPresetKey('  Terminal ', keys)).toBe('terminal')
    expect(matchIconPresetKey('🔌', keys)).toBeNull()
    expect(matchIconPresetKey('', keys)).toBeNull()

    expect(derivePluginRailIndicator('disabled', { loading: true })).toBe('disabled')
    expect(derivePluginRailIndicator('hibernated', { loadError: 'boom' })).toBe('hibernated')
    expect(derivePluginRailIndicator('active', { loading: true })).toBe('loading')
    expect(derivePluginRailIndicator('active', { loading: false, loadError: 'ERR_FAILED' })).toBe(
      'error'
    )
    expect(derivePluginRailIndicator('active', { loading: true, crashed: true })).toBe('error')
    expect(derivePluginRailIndicator('active', { loading: false, loadError: null })).toBe('active')

    expect(isNarrowPluginDrawer(PLUGIN_DOCK_NARROW_THRESHOLD - 1)).toBe(true)
    expect(isNarrowPluginDrawer(PLUGIN_DOCK_NARROW_THRESHOLD)).toBe(false)
    expect(isNarrowPluginDrawer(0)).toBe(false)
  })

  it('lists enabled unpinned plugins in sortOrder for the rail quick menu', () => {
    const plugins: GlobalPlugin[] = [
      { id: 'p1', name: 'Pinned', icon: 'plug', entryUrlOrPath: 'https://a.test', sortOrder: 0, enabled: true, pinned: true },
      { id: 'p2', name: 'Beta', icon: 'code', entryUrlOrPath: 'https://b.test', sortOrder: 2, enabled: true, pinned: false },
      { id: 'p3', name: 'Alpha', icon: 'globe', entryUrlOrPath: 'https://c.test', sortOrder: 1, enabled: true, pinned: false },
      { id: 'p4', name: 'Disabled', icon: 'bot', entryUrlOrPath: 'https://d.test', sortOrder: 0, enabled: false, pinned: false }
    ]
    expect(getUnpinnedEnabledPlugins(plugins).map((p) => p.id)).toEqual(['p3', 'p2'])
  })
})

describe('P5.8a SettingsModal & RemoteGateway helpers: dirty check, validation, overrides & cache bar', () => {
  it('detects dirty drafts accurately while ignoring whitespace & JSON key-order noise', () => {
    const base = buildSettingsDraftFromSettings({
      ...DEFAULT_SETTINGS,
      autoCompact: {
        ...DEFAULT_SETTINGS.autoCompact,
        overrides: { codex: { contextRatio: 0.75, maxTokens: 400000 } }
      }
    })

    // Reordered JSON keys & extra whitespace should NOT trigger dirty
    const semanticallySame = {
      ...base,
      svnPath: '   ',
      overridesText: '{"codex":{"maxTokens":400000,"contextRatio":0.75}}'
    }
    expect(isSettingsDraftDirty(base, semanticallySame)).toBe(false)

    // Real field mutations MUST trigger dirty
    expect(isSettingsDraftDirty(base, { ...base, svnPath: 'C:\\svn.exe' })).toBe(true)
    expect(isSettingsDraftDirty(base, { ...base, idePreset: 'rider' })).toBe(true)
    expect(isSettingsDraftDirty(base, { ...base, compactEnabled: false })).toBe(true)
    expect(isSettingsDraftDirty(base, { ...base, maxTokens: '256000' })).toBe(true)
    expect(isSettingsDraftDirty(base, { ...base, contextRatio: '80' })).toBe(true)
    expect(isSettingsDraftDirty(base, { ...base, overridesText: '{}' })).toBe(true)
    expect(isSettingsDraftDirty(base, { ...base, confirmBeforeDeleteSession: false })).toBe(true)
    expect(base.confirmBeforeDeleteSession).toBe(true)
  })

  it('validates auto-compact thresholds without silent clamping and formats rule preview', () => {
    expect(validateAutoCompactMaxTokens('')).toEqual({ valid: true, value: null, error: null })
    expect(validateAutoCompactMaxTokens('512000')).toEqual({ valid: true, value: 512000, error: null })
    expect(validateAutoCompactMaxTokens('500').valid).toBe(false)
    expect(validateAutoCompactMaxTokens('99999999').valid).toBe(false)
    expect(validateAutoCompactMaxTokens('abc').valid).toBe(false)

    expect(validateAutoCompactRatioPct('')).toEqual({
      valid: true,
      pct: null,
      valueRatio: null,
      error: null
    })
    expect(validateAutoCompactRatioPct('75')).toEqual({
      valid: true,
      pct: 75,
      valueRatio: 0.75,
      error: null
    })
    // Must reject out-of-range values instead of silently clamping
    expect(validateAutoCompactRatioPct('5').valid).toBe(false)
    expect(validateAutoCompactRatioPct('120').valid).toBe(false)
    expect(validateAutoCompactRatioPct('-10').valid).toBe(false)

    expect(formatAutoCompactRulePreview(false, 512000, 70).tone).toBe('muted')
    expect(formatAutoCompactRulePreview(true, null, null).tone).toBe('warn')
    const both = formatAutoCompactRulePreview(true, 512000, 70)
    expect(both.tone).toBe('info')
    expect(both.text).toContain('512,000')
    expect(both.text).toContain('70%')
  })

  it('round-trips visual context override rows and rejects duplicate or invalid entries', () => {
    const rows = overridesRecordToRows({
      codex: { enabled: true, maxTokens: 400000, contextRatio: 0.75 },
      agy: { enabled: false }
    })
    expect(rows).toHaveLength(2)
    const back = rowsToOverridesRecord(rows)
    expect(back).toEqual({
      ok: true,
      overrides: {
        codex: { enabled: true, maxTokens: 400000, contextRatio: 0.75 },
        agy: { enabled: false }
      }
    })

    // Duplicate target key rejected
    expect(
      rowsToOverridesRecord([
        { id: '1', key: 'codex', enabled: 'inherit', maxTokens: '', contextRatioPct: '70' },
        { id: '2', key: 'codex', enabled: 'inherit', maxTokens: '', contextRatioPct: '80' }
      ]).ok
    ).toBe(false)

    // Invalid JSON & out-of-range ratio in JSON mode rejected
    expect(parseOverridesJsonText('{bad').ok).toBe(false)
    expect(parseOverridesJsonText('[]').ok).toBe(false)
    expect(parseOverridesJsonText('{"codex":{"contextRatio":1.5}}').ok).toBe(false)
    expect(parseOverridesJsonText('{"codex":{"contextRatio":0.8}}')).toEqual({
      ok: true,
      overrides: { codex: { contextRatio: 0.8 } }
    })
  })

  it('computes multi-segment cache capacity bar percentages clamped within 100%', () => {
    const normalStats: CacheStats = {
      dataRoot: 'C:\\Users\\demo\\AppData\\Roaming\\patchbay',
      totalBytes: 500,
      maxDiskBytes: 1000,
      sessionCount: 4,
      pinnedOrExemptCount: 1,
      categories: [
        { category: 'tmp', bytes: 100, fileCount: 2 },
        { category: 'trash', bytes: 150, fileCount: 3 },
        { category: 'baselines', bytes: 200, fileCount: 4 },
        { category: 'checkpoints', bytes: 50, fileCount: 1 },
        { category: 'handoff', bytes: 0, fileCount: 0 },
        { category: 'other', bytes: 0, fileCount: 0 }
      ]
    }
    const normal = computeCacheBarSegments(normalStats)
    expect(normal.overLimit).toBe(false)
    expect(normal.usedPctOfCap).toBe(50)
    expect(normal.segments.reduce((sum, s) => sum + s.widthPct, 0)).toBeCloseTo(50, 4)

    // Over-limit case must normalize total bar width to <= 100%
    const overStats: CacheStats = {
      ...normalStats,
      totalBytes: 2500,
      maxDiskBytes: 1000,
      categories: [
        { category: 'tmp', bytes: 1000, fileCount: 5 },
        { category: 'baselines', bytes: 1500, fileCount: 10 }
      ]
    }
    const over = computeCacheBarSegments(overStats)
    expect(over.overLimit).toBe(true)
    expect(over.usedPctOfCap).toBe(100)
    expect(over.segments.reduce((sum, s) => sum + s.widthPct, 0)).toBeLessThanOrEqual(100.0001)
  })

  it('validates gateway port/public URL strictly and filters audit logs by ALLOW/DENY', () => {
    expect(validateGatewayPortInput('39281')).toEqual({ valid: true, port: 39281, error: null })
    expect(validateGatewayPortInput('1024').valid).toBe(true)
    expect(validateGatewayPortInput('65535').valid).toBe(true)
    expect(validateGatewayPortInput('80').valid).toBe(false)
    expect(validateGatewayPortInput('70000').valid).toBe(false)
    expect(validateGatewayPortInput('39281.5').valid).toBe(false)
    expect(validateGatewayPortInput('').valid).toBe(false)

    expect(validateGatewayPublicUrlInput('')).toEqual({
      valid: true,
      normalized: null,
      error: null
    })
    expect(validateGatewayPublicUrlInput('https://pc.tailnet.ts.net///')).toEqual({
      valid: true,
      normalized: 'https://pc.tailnet.ts.net',
      error: null
    })
    expect(validateGatewayPublicUrlInput('https://user:pass@host.test').valid).toBe(false)
    expect(validateGatewayPublicUrlInput('ftp://host.test').valid).toBe(false)

    const logs: RemoteAuditEntry[] = [
      { ts: 1, event: 'auth.ok', allowed: true },
      { ts: 2, event: 'rpc', method: 'deleteSession', allowed: false, reason: 'denied' },
      { ts: 3, event: 'rpc', method: 'getWorkspace', allowed: true }
    ]
    expect(filterAuditLogs(logs, 'all')).toHaveLength(3)
    expect(filterAuditLogs(logs, 'allow').map((e) => e.ts)).toEqual([1, 3])
    expect(filterAuditLogs(logs, 'deny').map((e) => e.ts)).toEqual([2])
  })
})

describe('P5.8a UI & CSS wiring invariants', () => {
  const dockSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/GlobalPluginDock.tsx'),
    'utf8'
  )
  const pluginSlotSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/plugins/PluginWebviewSlot.tsx'),
    'utf8'
  )
  const pluginManageSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/plugins/PluginManageModal.tsx'),
    'utf8'
  )
  const settingsSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/SettingsModal.tsx'),
    'utf8'
  )
  const settingsDraftSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/settings/SettingsDraftContext.tsx'),
    'utf8'
  )
  const generalSettingsSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/settings/GeneralSettingsTab.tsx'),
    'utf8'
  )
  const workbenchSettingsSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/settings/WorkbenchSettingsTab.tsx'),
    'utf8'
  )
  const cacheBackupSettingsSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/settings/CacheBackupSettingsTab.tsx'),
    'utf8'
  )
  const gatewaySrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/RemoteGatewaySettings.tsx'),
    'utf8'
  )
  const stylesCss = readRendererStyles()

  it('wires GlobalPluginDock status feedback, crash remount, ModalShell, confirmAction & anti-flash bg', () => {
    expect(dockSrc).toContain('const [webviewStatusById, setWebviewStatusById]')
    expect(pluginSlotSrc).toContain('remountNonce')
    expect(pluginSlotSrc).toContain("el.addEventListener('did-navigate'")
    expect(pluginSlotSrc).toContain("el.addEventListener('did-navigate-in-page'")
    expect(pluginManageSrc).toContain('<ModalShell')
    expect(pluginManageSrc).toContain('confirmAction(')
    expect(dockSrc).toContain('plugin-unpinned-popover')
    expect(dockSrc).toContain('onDoubleClick={() => void setWidth(PLUGIN_DOCK_DEFAULT_WIDTH, true)}')

    expect(stylesCss).toMatch(/\.plugin-webview\s*\{[\s\S]*background:\s*var\(--bg-0\);/)
    expect(stylesCss).toContain('.plugin-dock-resizer::after')
    expect(stylesCss).toContain('.plugin-rail-dot.loading')
    expect(stylesCss).toContain('.plugin-rail-dot.error')
  })

  it('wires SettingsModal dirty protection, fieldset disabled, semantic IDE cards & cache result details', () => {
    expect(settingsSrc).toContain('<ModalShell')
    expect(settingsDraftSrc).toContain('confirmAction(')
    expect(generalSettingsSrc).toContain('disabled={isReadOnlyRemote}')
    expect(generalSettingsSrc).toContain('<fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>')
    expect(workbenchSettingsSrc).toContain('className={`ide-preset-chip')
    expect(cacheBackupSettingsSrc).toContain('lruEvictedBytes')
    expect(cacheBackupSettingsSrc).toContain('pendingBaselineWarnings')
    expect(cacheBackupSettingsSrc).toContain('usage_records')
    expect(cacheBackupSettingsSrc).toContain('type="number"')
    expect(workbenchSettingsSrc).toContain('清空走 PATH')
    expect(workbenchSettingsSrc).toContain('快速验证')
  })

  it('wires RemoteGatewaySettings dangerous confirmations, pairing JSON copy, sticky notice & audit filters', () => {
    expect(gatewaySrc).toContain('confirmAction(')
    expect(gatewaySrc).toContain('停止本地远程安全网关')
    expect(gatewaySrc).toContain('吊销已配对设备')
    expect(gatewaySrc).toContain('复制配对 JSON')
    expect(gatewaySrc).toContain('gateway-sticky-notice')
    expect(gatewaySrc).toContain('filterAuditLogs(')
    expect(gatewaySrc).toContain('validateGatewayPortInput(')
  })
})
