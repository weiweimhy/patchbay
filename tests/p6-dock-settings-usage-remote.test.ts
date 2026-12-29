import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import {
  isPluginManageFormDirty,
  isUltraNarrowPluginDrawer,
  PLUGIN_DOCK_ULTRA_NARROW_THRESHOLD,
  pruneWebviewStatusMap,
  shouldCloseUnpinnedMenu
} from '@renderer/utils/pluginDockHelpers'
import {
  buildSettingsDraftFromSettings,
  canSwitchOverrideMode,
  getDirtySettingsAreas,
  isGatewayDraftDirty,
  isLoopbackUrl,
  isSettingsDraftDirty,
  rewriteTunnelCommandPort,
  rowsToOverridesRecord,
  parseOverridesJsonText
} from '@renderer/utils/settingsHelpers'
import {
  buildTrendChartModel,
  clampPageToTotal,
  formatContextUsageCell,
  formatContextWindow,
  formatTokenCompact,
  resolveBucketDrillDateRange,
  resolveProjectFilterOptions,
  sortUsageRows
} from '@renderer/utils/usageReportHelpers'
import { completeRemoteHostBaseUrl } from '@renderer/utils/remoteHostHelpers'
import {
  createRemoteHostStore,
  type ManagedRemoteWsClient,
  type RemoteHostStoreDeps
} from '@renderer/utils/remoteHostStoreFactory'
import type { RemoteGatewayConfig, WsConnectionState } from '@shared/gateway'
import type { IPatchbayTransport } from '@shared/transport'
import type { GlobalPlugin, GlobalPluginState, UsageTrendBucket } from '@shared/types'

const repoRoot = path.resolve(__dirname, '..')

describe('P6.8 GlobalPluginDock, Settings, Gateway, Usage & RemoteHost Hardening', () => {
  describe('GlobalPluginDock status pruning, unpinned menu reset & manage form dirty checks', () => {
    const makePlugin = (id: string, overrides?: Partial<GlobalPlugin>): GlobalPlugin => ({
      id,
      name: `Plugin ${id}`,
      icon: 'plug',
      entryUrlOrPath: `https://${id}.example.com`,
      sortOrder: 0,
      enabled: true,
      pinned: true,
      ...overrides
    })

    const makeState = (id: string, url: string): GlobalPluginState => ({
      pluginId: id,
      status: 'active',
      partition: `persist:plugin-${id}`,
      resolvedEntryUrl: url,
      lastActivatedAt: 1_000,
      hibernatedAt: null
    })

    it('prunes status entries for hibernated, removed, and URL-changed plugins without touching stable ones', () => {
      const p1 = makePlugin('p1')
      const p2 = makePlugin('p2')
      const mounted = [
        { plugin: p1, state: makeState('p1', 'https://p1.example.com/') },
        { plugin: p2, state: makeState('p2', 'https://p2-v2.example.com/') }
      ]
      const prevStatuses = {
        p1: { loading: false, loadError: null, crashed: false },
        p2: { loading: false, loadError: 'ERR_FAILED', crashed: true },
        p3_hibernated: { loading: false, loadError: 'crashed', crashed: true }
      }
      const prevUrls = {
        p1: 'https://p1.example.com/',
        p2: 'https://p2-v1.example.com/'
      }

      const pruned = pruneWebviewStatusMap(prevStatuses, mounted, prevUrls)
      expect(Object.keys(pruned)).toEqual(['p1'])
      expect(pruned.p1).toEqual(prevStatuses.p1)

      // Stable map returns identical reference when nothing needs pruning
      const stable = pruneWebviewStatusMap(
        { p1: prevStatuses.p1 },
        mounted,
        { p1: 'https://p1.example.com/', p2: 'https://p2-v2.example.com/' }
      )
      expect(stable).toEqual({ p1: prevStatuses.p1 })
    })

    it('auto-closes unpinned menu when list empties or remote mode restricts dock, and detects ultra-narrow width', () => {
      expect(shouldCloseUnpinnedMenu(true, 0, false)).toBe(true)
      expect(shouldCloseUnpinnedMenu(true, 2, true)).toBe(true)
      expect(shouldCloseUnpinnedMenu(true, 2, false)).toBe(false)
      expect(shouldCloseUnpinnedMenu(false, 0, true)).toBe(false)

      expect(isUltraNarrowPluginDrawer(PLUGIN_DOCK_ULTRA_NARROW_THRESHOLD - 1)).toBe(true)
      expect(isUltraNarrowPluginDrawer(PLUGIN_DOCK_ULTRA_NARROW_THRESHOLD)).toBe(false)
      expect(isUltraNarrowPluginDrawer(0)).toBe(false)
    })

    it('detects plugin management form dirty state accurately across create, edit, and idle settings', () => {
      const target = makePlugin('p1', { name: 'Docs', icon: 'book', entryUrlOrPath: 'https://docs.test' })
      expect(
        isPluginManageFormDirty(
          'create',
          { name: '', icon: 'plug', entryUrlOrPath: '', enabled: true, pinned: true, idleInput: '' },
          null,
          null
        )
      ).toBe(false)
      expect(
        isPluginManageFormDirty(
          'create',
          { name: 'API', icon: 'plug', entryUrlOrPath: '', enabled: true, pinned: true, idleInput: '' },
          null,
          null
        )
      ).toBe(true)
      expect(
        isPluginManageFormDirty(
          'edit',
          { name: 'Docs', icon: 'book', entryUrlOrPath: 'https://docs.test', enabled: true, pinned: true, idleInput: '15' },
          target,
          15
        )
      ).toBe(false)
      expect(
        isPluginManageFormDirty(
          'edit',
          { name: 'Docs', icon: 'book', entryUrlOrPath: 'https://docs.test', enabled: true, pinned: true, idleInput: '30' },
          target,
          15
        )
      ).toBe(true)
    })
  })

  describe('SettingsModal & RemoteGatewaySettings consistency helpers', () => {
    it('tracks defaultEngine/defaultMode in dirty checks and scopes probe refreshes by dirty area', () => {
      const base = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
      expect(isSettingsDraftDirty(base, { ...base })).toBe(false)

      const modeChanged = { ...base, defaultMode: 'read-only' as const }
      expect(isSettingsDraftDirty(base, modeChanged)).toBe(true)
      expect(getDirtySettingsAreas(base, modeChanged)).toEqual({
        defaultsChanged: true,
        svnChanged: false,
        ideChanged: false,
        contextChanged: false
      })

      const engineChanged = { ...base, defaultEngine: 'codex' as const }
      expect(isSettingsDraftDirty(base, engineChanged)).toBe(true)

      const onlySvn = { ...base, svnPath: 'C:\\TortoiseSVN\\bin\\svn.exe' }
      expect(getDirtySettingsAreas(base, onlySvn)).toEqual({
        defaultsChanged: false,
        svnChanged: true,
        ideChanged: false,
        contextChanged: false
      })
    })

    it('blocks switching from visual override rows to JSON mode when visual rows are invalid', () => {
      const invalidVisual = rowsToOverridesRecord([
        { id: 'r1', key: '', enabled: 'inherit', maxTokens: '100000', contextRatioPct: '' }
      ])
      const validJson = parseOverridesJsonText('{}')
      const switchToJson = canSwitchOverrideMode('json', invalidVisual, validJson)
      expect(switchToJson.ok).toBe(false)
      if (!switchToJson.ok) {
        expect(switchToJson.error).toContain('无法切换至高级 JSON 模式')
      }

      const validVisual = rowsToOverridesRecord([
        { id: 'r1', key: 'codex', enabled: 'true', maxTokens: '200000', contextRatioPct: '75' }
      ])
      expect(canSwitchOverrideMode('json', validVisual, validJson).ok).toBe(true)
    })

    it('detects gateway dirty state, loopback URLs, and rewrites tunnel command ports dynamically', () => {
      const cfg: RemoteGatewayConfig = {
        enabled: true,
        host: '127.0.0.1',
        port: 39281,
        publicBaseUrl: 'https://pc.tailnet.ts.net',
        allowRemoteDiscard: false,
        forceApprovalForRemote: true,
        allowRemoteTerminal: false,
        allowRemoteExternalIde: false,
        maxActiveConnections: 8
      }
      const cleanDraft = {
        portInput: '39281',
        publicBaseUrlInput: 'https://pc.tailnet.ts.net/',
        forceApproval: true,
        allowDiscard: false,
        allowTerminal: false,
        allowIde: false
      }
      expect(isGatewayDraftDirty(cfg, cleanDraft)).toBe(false)
      expect(isGatewayDraftDirty(cfg, { ...cleanDraft, portInput: '40000' })).toBe(true)
      expect(isGatewayDraftDirty(cfg, { ...cleanDraft, allowTerminal: true })).toBe(true)

      expect(isLoopbackUrl('http://127.0.0.1:39281')).toBe(true)
      expect(isLoopbackUrl('http://localhost:39281')).toBe(true)
      expect(isLoopbackUrl('http://[::1]:39281')).toBe(true)
      expect(isLoopbackUrl('https://pc.tailnet.ts.net')).toBe(false)

      expect(
        rewriteTunnelCommandPort('tailscale serve --bg http://127.0.0.1:39281', 39281, 41234)
      ).toBe('tailscale serve --bg http://127.0.0.1:41234')
      expect(
        rewriteTunnelCommandPort('frpc http --local-ip 127.0.0.1 --local-port 39281', 39281, 41234)
      ).toBe('frpc http --local-ip 127.0.0.1 --local-port 41234')
    })
  })

  describe('UsageReportModal pagination clamping, deleted project filter, cross-year trend & sorting', () => {
    it('clamps out-of-range page numbers back to the last valid page', () => {
      expect(clampPageToTotal(5, 20, 45)).toBe(3)
      expect(clampPageToTotal(1, 20, 0)).toBe(1)
      expect(clampPageToTotal(3, 20, 0)).toBe(1)
      expect(clampPageToTotal(2, 20, 60)).toBe(2)
    })

    it('preserves deleted project filter selection instead of falling back to All Projects', () => {
      const result = resolveProjectFilterOptions(
        [{ id: 'p-live', name: 'Active Repo' }],
        [{ projectId: 'p-gone', projectName: 'Legacy Repo' }],
        'p-gone'
      )
      expect(result.selectedDeletedLabel).toBe('Legacy Repo（已删除）')
      expect(result.options[0]).toEqual({
        id: 'p-gone',
        label: 'Legacy Repo（已删除）',
        deleted: true
      })
    })

    it('renders year prefixes on cross-year trend buckets and computes day/week drill ranges', () => {
      const makeBucket = (bucketKey: string, bucketStartTs: number): UsageTrendBucket => ({
        bucketKey,
        bucketStartTs,
        turnCount: 2,
        inputTokens: 1000,
        outputTokens: 200,
        cachedReadTokens: 300,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1200,
        cacheHitRate: 0.3,
        avgDurationMs: 500
      })

      const crossYear = buildTrendChartModel([
        makeBucket('2025-12-31', new Date(2025, 11, 31).getTime()),
        makeBucket('2026-01-01', new Date(2026, 0, 1).getTime())
      ])
      expect(crossYear.bars.map((b) => b.shortLabel)).toEqual(['25-12-31', '26-01-01'])

      expect(
        resolveBucketDrillDateRange(
          { bucketKey: '2026-12-07', bucketStartTs: new Date(2026, 11, 7).getTime() },
          'day'
        )
      ).toEqual({ fromDate: '2026-12-07', toDate: '2026-12-07' })

      expect(
        resolveBucketDrillDateRange(
          { bucketKey: '2026-W49', bucketStartTs: new Date(2026, 11, 7).getTime() },
          'week'
        )
      ).toEqual({ fromDate: '2026-12-07', toDate: '2026-12-13' })
    })

    it('formats single-turn context usage cells and sorts rows with null values last', () => {
      expect(formatContextUsageCell(null, null)).toBe('—')
      expect(formatContextUsageCell(50_000, 200_000)).toBe('50k / 200k (25%)')
      expect(formatContextUsageCell(238_419, 1_048_576)).toBe('238.4k / 1M (23%)')
      expect(formatContextUsageCell(12_000, null)).toBe('12k')

      expect(formatContextWindow(1_048_576)).toBe('1M')
      expect(formatContextWindow(2_097_152)).toBe('2M')
      expect(formatContextWindow(524_288)).toBe('512k')
      expect(formatContextWindow(131_072)).toBe('128k')
      expect(formatContextWindow(272_000)).toBe('272k')
      expect(formatContextWindow(258_400)).toBe('258.4k')

      expect(formatTokenCompact(238_419)).toBe('238.4k')
      expect(formatTokenCompact(810_157)).toBe('810.2k')
      expect(formatTokenCompact(36_000)).toBe('36k')
      expect(formatTokenCompact(512_000)).toBe('512k')
      expect(formatTokenCompact(999_950)).toBe('1M')
      expect(formatTokenCompact(100_000_000)).toBe('100M')
      expect(formatTokenCompact(1_250_000_000)).toBe('1.25B')

      const rows = [
        { name: 'B', dur: null as number | null },
        { name: 'A', dur: 300 },
        { name: 'C', dur: 100 }
      ]
      expect(sortUsageRows(rows, (r) => r.dur, 'asc').map((r) => r.name)).toEqual(['C', 'A', 'B'])
      expect(sortUsageRows(rows, (r) => r.dur, 'desc').map((r) => r.name)).toEqual(['A', 'C', 'B'])
    })
  })

  describe('RemoteHostConnectView URL completion & immediate code clear on exchange', () => {
    it('completes bare hostnames with https:// and loopback hosts with http://', () => {
      expect(completeRemoteHostBaseUrl('my-pc.tailnet.ts.net')).toBe('https://my-pc.tailnet.ts.net')
      expect(completeRemoteHostBaseUrl('127.0.0.1:39281')).toBe('http://127.0.0.1:39281')
      expect(completeRemoteHostBaseUrl('localhost:39281')).toBe('http://localhost:39281')
      expect(completeRemoteHostBaseUrl('::1:39281')).toBe('http://[::1]:39281')
      expect(completeRemoteHostBaseUrl('https://existing.test')).toBe('https://existing.test')
      expect(completeRemoteHostBaseUrl('   ')).toBe('')
    })

    it('invokes onPaired immediately after ticket exchange and guides user to reconnect when WS handshake fails', async () => {
      const storageMap = new Map<string, string>()
      const storage = {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v)
      }

      const failingWs = {
        connect: vi.fn(async () => {
          throw new Error('ECONNREFUSED')
        }),
        disconnect: vi.fn(),
        dispose: vi.fn(),
        getConnectionState: (): WsConnectionState => ({
          status: 'disconnected',
          baseUrl: 'https://host.tailnet.ts.net',
          deviceId: null,
          deviceName: null,
          hostEpochId: null,
          policy: null,
          reconnectAttempt: 0,
          nextRetryAt: null,
          lastError: 'ECONNREFUSED',
          lastPongAt: null,
          revokedReason: null
        }),
        subscribeConnectionState: () => () => {},
        subscribeSnapshotSync: () => () => {}
      } as unknown as ManagedRemoteWsClient

      const deps: RemoteHostStoreDeps = {
        localTransport: {} as IPatchbayTransport,
        hasLocalIpc: () => true,
        setActiveTransport: vi.fn(),
        createWsTransport: () => failingWs,
        exchangePairing: vi.fn(async () => ({
          deviceId: 'dev-99',
          token: 'pb_dev_validtoken123',
          hostEpochId: 'epoch-1',
          policy: {
            deviceKind: 'remote-desktop' as const,
            forceApprovalForRemote: true,
            allowRemoteDiscard: false,
            allowRemoteTerminal: false,
            allowRemoteExternalIde: false
          }
        })),
        resetWorkspaceStores: vi.fn(),
        bootstrapWorkspace: vi.fn(async () => {}),
        refreshWorkspace: vi.fn(async () => {}),
        storage
      }

      const store = createRemoteHostStore(deps)
      const onPaired = vi.fn()
      const res = await store.getState().pairAndConnect({
        baseUrl: 'host.tailnet.ts.net',
        code: 'ABCD-2345',
        deviceName: 'My Laptop',
        onPaired
      })

      // WS failed so pairAndConnect returns null, BUT profile is saved and onPaired fired immediately!
      expect(res).toBeNull()
      expect(onPaired).toHaveBeenCalledTimes(1)
      expect(onPaired.mock.calls[0][0]).toMatchObject({
        id: 'dev-99',
        baseUrl: 'https://host.tailnet.ts.net'
      })
      expect(store.getState().profiles).toHaveLength(1)
      expect(store.getState().lastNotice).toContain('一次性配对码已核销')
      expect(store.getState().error).toContain('ECONNREFUSED')
    })
  })

  describe('Structural wiring & five-modal initialFocusRef invariants', () => {
    const readComp = (name: string) =>
      fs.readFileSync(path.join(repoRoot, 'src/renderer/components', name), 'utf8')

    it('wires semantic initialFocusRef across all 5 modals and prevents focus landing on close X', () => {
      for (const file of [
        'plugins/PluginManageModal.tsx',
        'SettingsModal.tsx',
        'OnboardingWizardModal.tsx',
        'RemoteHostConnectView.tsx',
        'UsageReportModal.tsx'
      ]) {
        expect(readComp(file), `${file} must pass initialFocusRef to ModalShell`).toMatch(
          /initialFocusRef=\{/
        )
      }
    })

    it('wires P6.8 stability fixes into GlobalPluginDock, Onboarding, Settings, Gateway, Usage & RemoteHost', () => {
      const dock = readComp('GlobalPluginDock.tsx')
      expect(dock).toContain('pruneWebviewStatusMap(')
      expect(dock).toContain('shouldCloseUnpinnedMenu(')
      expect(dock).toContain("style.setProperty('--plugin-dock-w'")
      expect(dock).toContain('全局插件栏（远程只读）')

      const onboarding = readComp('OnboardingWizardModal.tsx')
      expect(onboarding).toContain('wasOpenRef')
      const remoteSwitchFn = onboarding.match(/const handleSwitchToRemoteHost\s*=\s*\(\)\s*=>\s*\{([^}]*)\}/)
      expect(remoteSwitchFn).not.toBeNull()
      expect(remoteSwitchFn![1]).not.toContain('handleSkip')
      expect(remoteSwitchFn![1]).not.toContain('onboardingCompleted')
      expect(onboarding.indexOf('<div className="onboarding-footer">')).toBeGreaterThan(
        onboarding.lastIndexOf('</div>\n\n      <div className="onboarding-footer">')
      )

      const settings = readComp('SettingsModal.tsx')
      const settingsDraft = readComp('settings/SettingsDraftContext.tsx')
      const workbenchTab = readComp('settings/WorkbenchSettingsTab.tsx')
      const cacheBackupTab = readComp('settings/CacheBackupSettingsTab.tsx')
      expect(workbenchTab).toContain('prevSvnPath')
      expect(settings).toContain('onDirtyChange={setRemoteGatewayDirty}')
      expect(settingsDraft).toContain('canSwitchOverrideMode(')
      expect(settingsDraft).toContain('defaultEngine')
      expect(settingsDraft).toContain('defaultMode')
      expect(settings).not.toContain('2GB LRU')
      expect(cacheBackupTab).not.toContain('2GB LRU')

      const gateway = readComp('RemoteGatewaySettings.tsx')
      const tunnelWizard = readComp('remote/RemoteTunnelWizardSection.tsx')
      expect(gateway).toContain('isGatewayDraftDirty(')
      expect(gateway).toContain('isLoopbackUrl(')
      expect(tunnelWizard).toContain('rewriteTunnelCommandPort(')
      expect(gateway).toContain('重新生成')
      expect(gateway).toContain('entry.deviceName')
      expect(gateway).toContain('entry.remoteAddr')
      expect(gateway).toContain('entry.durationMs')

      const usage = readComp('UsageReportModal.tsx')
      expect(usage).toContain('requestSeqRef')
      expect(usage).toContain('clampPageToTotal(')
      expect(usage).toContain('triggerBrowserBlobDownload(')
      expect(usage).toContain('formatContextUsageCell(')
      expect(usage).toContain('resolveBucketDrillDateRange(')

      const remote = readComp('RemoteHostConnectView.tsx')
      expect(remote).toContain('inputMode="url"')
      expect(remote).toContain('completeRemoteHostBaseUrl(')
      expect(remote).toContain('onPaired:')
      expect(remote).toContain('actionsDisabled')
    })
  })
})
