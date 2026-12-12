import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_PLUGIN_DOCK,
  PLUGIN_DOCK_MAX_WIDTH,
  PLUGIN_DOCK_MIN_WIDTH,
  SettingsStore
} from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  createPluginDockStore,
  type PluginDockTransport
} from '@renderer/utils/pluginDockStoreFactory'
import {
  clampPluginDockWidth,
  findIdlePluginsToHibernate,
  getMountedWebviewEntries,
  getVisibleRailPlugins,
  reorderPluginIds
} from '@renderer/utils/pluginDockHelpers'
import type { GlobalPlugin, GlobalPluginState } from '@shared/types'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createCoreBackedDockTransport(core: PatchbayCore): PluginDockTransport {
  return {
    getSettings: async () => core.getSettings(),
    updateSettings: async (patch) => core.updateSettings(patch),
    listGlobalPlugins: async () => core.listGlobalPlugins(),
    createGlobalPlugin: async (input) => core.createGlobalPlugin(input),
    updateGlobalPlugin: async (id, patch) => core.updateGlobalPlugin(id, patch),
    deleteGlobalPlugin: async (id) => core.deleteGlobalPlugin(id),
    reorderGlobalPlugins: async (orderedIds) => core.reorderGlobalPlugins(orderedIds),
    getPluginRuntimeStates: async () => core.getPluginRuntimeStates(),
    setPluginRuntimeStatus: async (id, status) => core.setPluginRuntimeStatus(id, status),
    pickPluginHtmlFile: async () => null
  }
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P2.3b GlobalPluginDock Settings, Helpers & Persistent Lifecycle', () => {
  it('merges legacy settings.json with pluginDock defaults, clamps width to [240..720], and preserves other fields', () => {
    const dataRoot = makeTempDir('patchbay-dock-settings-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    // Simulate legacy P0/P1 settings.json without pluginDock key
    fs.writeFileSync(
      paths.settingsPath,
      JSON.stringify(
        {
          svnPath: 'C:\\Tools\\svn.exe',
          defaultEngine: 'codex',
          defaultMode: 'read-only'
        },
        null,
        2
      ),
      'utf8'
    )

    const store = new SettingsStore(paths)
    const initial = store.get()
    expect(initial.pluginDock).toEqual(DEFAULT_PLUGIN_DOCK)
    expect(initial.svnPath).toBe('C:\\Tools\\svn.exe')

    // Clamping below min and above max
    const tooSmall = store.update({
      pluginDock: { collapsed: true, width: 120, activePluginId: 'p-1', autoHibernateMinutes: 15 }
    })
    expect(tooSmall.pluginDock.width).toBe(PLUGIN_DOCK_MIN_WIDTH)
    expect(tooSmall.pluginDock.collapsed).toBe(true)
    expect(tooSmall.pluginDock.activePluginId).toBe('p-1')
    expect(tooSmall.pluginDock.autoHibernateMinutes).toBe(15)
    expect(tooSmall.svnPath).toBe('C:\\Tools\\svn.exe')

    const tooLarge = store.update({
      pluginDock: { ...tooSmall.pluginDock, width: 1200, autoHibernateMinutes: null }
    })
    expect(tooLarge.pluginDock.width).toBe(PLUGIN_DOCK_MAX_WIDTH)
    expect(tooLarge.pluginDock.autoHibernateMinutes).toBeNull()

    // Updating unrelated settings must NOT reset pluginDock
    const afterOtherUpdate = store.update({ svnPath: null })
    expect(afterOtherUpdate.pluginDock.width).toBe(PLUGIN_DOCK_MAX_WIDTH)
    expect(afterOtherUpdate.pluginDock.activePluginId).toBe('p-1')

    // Reload from disk verifies persistence
    const reloaded = new SettingsStore(paths).get()
    expect(reloaded.pluginDock).toEqual(afterOtherUpdate.pluginDock)
  })

  it('keeps mounted <webview> slots ordered by immutable plugin.id regardless of rail sortOrder changes', () => {
    expect(clampPluginDockWidth(100)).toBe(240)
    expect(clampPluginDockWidth(900)).toBe(720)
    expect(clampPluginDockWidth(Number.NaN)).toBe(360)

    expect(reorderPluginIds(['a', 'b', 'c'], 'c', 'a', 'before')).toEqual(['c', 'a', 'b'])
    expect(reorderPluginIds(['a', 'b', 'c'], 'a', 'c', 'after')).toEqual(['b', 'c', 'a'])
    expect(reorderPluginIds(['a', 'b', 'c'], 'a', 'a', 'before')).toEqual(['a', 'b', 'c'])

    const pluginsBefore: GlobalPlugin[] = [
      {
        id: 'plugin-z',
        name: 'Z Tool',
        icon: 'globe',
        entryUrlOrPath: 'https://z.example.com',
        sortOrder: 0,
        enabled: true,
        pinned: true
      },
      {
        id: 'plugin-a',
        name: 'A Tool',
        icon: 'code',
        entryUrlOrPath: 'https://a.example.com',
        sortOrder: 1,
        enabled: true,
        pinned: true
      },
      {
        id: 'plugin-m',
        name: 'M Hibernated',
        icon: 'plug',
        entryUrlOrPath: 'https://m.example.com',
        sortOrder: 2,
        enabled: true,
        pinned: true
      },
      {
        id: 'plugin-d',
        name: 'D Disabled',
        icon: 'plug',
        entryUrlOrPath: 'https://d.example.com',
        sortOrder: 3,
        enabled: false,
        pinned: true
      }
    ]

    const states: Record<string, GlobalPluginState> = {
      'plugin-z': {
        pluginId: 'plugin-z',
        status: 'active',
        partition: 'persist:plugin-plugin-z',
        resolvedEntryUrl: 'https://z.example.com/',
        lastActivatedAt: 1_000,
        hibernatedAt: null
      },
      'plugin-a': {
        pluginId: 'plugin-a',
        status: 'active',
        partition: 'persist:plugin-plugin-a',
        resolvedEntryUrl: 'https://a.example.com/',
        lastActivatedAt: 2_000,
        hibernatedAt: null
      },
      'plugin-m': {
        pluginId: 'plugin-m',
        status: 'hibernated',
        partition: 'persist:plugin-plugin-m',
        resolvedEntryUrl: 'https://m.example.com/',
        lastActivatedAt: null,
        hibernatedAt: 1_500
      },
      'plugin-d': {
        pluginId: 'plugin-d',
        status: 'disabled',
        partition: 'persist:plugin-plugin-d',
        resolvedEntryUrl: 'https://d.example.com/',
        lastActivatedAt: null,
        hibernatedAt: 1_500
      }
    }

    // Rail respects sortOrder and omits disabled plugins
    expect(getVisibleRailPlugins(pluginsBefore, states, 'plugin-z').map((p) => p.id)).toEqual([
      'plugin-z',
      'plugin-a',
      'plugin-m'
    ])

    // Mounted <webview> slots ONLY include active enabled plugins, sorted by immutable plugin.id
    const mountedBefore = getMountedWebviewEntries(pluginsBefore, states)
    expect(mountedBefore.map((e) => e.plugin.id)).toEqual(['plugin-a', 'plugin-z'])

    // After dragging plugin-a above plugin-z (flipping sortOrder), rail order changes
    // but mounted <webview> slot order MUST stay identical so Electron never reloads webviews!
    const pluginsAfter = pluginsBefore.map((p) =>
      p.id === 'plugin-a' ? { ...p, sortOrder: 0 } : p.id === 'plugin-z' ? { ...p, sortOrder: 1 } : p
    )
    expect(getVisibleRailPlugins(pluginsAfter, states, 'plugin-z').map((p) => p.id)).toEqual([
      'plugin-a',
      'plugin-z',
      'plugin-m'
    ])
    const mountedAfter = getMountedWebviewEntries(pluginsAfter, states)
    expect(mountedAfter.map((e) => e.plugin.id)).toEqual(['plugin-a', 'plugin-z'])

    // Idle hibernation sweep excludes focused plugin-a and catches expired plugin-z
    const expired = findIdlePluginsToHibernate(states, 'plugin-a', 10, 1_000 + 11 * 60_000)
    expect(expired).toEqual(['plugin-z'])
  })

  it('persists plugin state across project/session switches, drag reorders, width resizing, and hibernation', async () => {
    const dataRoot = makeTempDir('patchbay-dock-core-')
    const projDirA = makeTempDir('patchbay-proj-a-')
    const projDirB = makeTempDir('patchbay-proj-b-')
    const localPluginDir = makeTempDir('patchbay-本地插件-')
    const localHtmlPath = path.join(localPluginDir, '看板面板.html')
    fs.writeFileSync(localHtmlPath, '<!doctype html><html><body>OK</body></html>', 'utf8')

    const core = new PatchbayCore({ dataRoot })
    coresToDispose.push(core)

    const projA = await core.createProject({ rootPath: projDirA, name: '项目A' })
    const projB = await core.createProject({ rootPath: projDirB, name: '项目B' })
    const sessA = core.createSession({ projectId: projA.id, title: '会话A', engine: 'agy' })
    const sessB = core.createSession({ projectId: projB.id, title: '会话B', engine: 'codex' })

    const dockStore = createPluginDockStore(createCoreBackedDockTransport(core))
    await dockStore.getState().bootstrap()
    expect(dockStore.getState().loaded).toBe(true)
    expect(dockStore.getState().dockSettings.width).toBe(360)

    // Create 2 global plugins (HTTPS + local Chinese HTML)
    const p1 = await dockStore.getState().createPlugin(
      { name: 'API 面板', icon: 'globe', entryUrlOrPath: 'https://docs.example.com' },
      true
    )
    const p2 = await dockStore.getState().createPlugin(
      { name: '本地看板', icon: 'file', entryUrlOrPath: localHtmlPath },
      false
    )

    // p1 is active & mounted; p2 starts hibernated & NOT mounted
    let mounted = getMountedWebviewEntries(
      dockStore.getState().plugins,
      dockStore.getState().runtimeStates
    )
    expect(mounted).toHaveLength(1)
    expect(mounted[0].plugin.id).toBe(p1.id)
    expect(mounted[0].state.partition).toBe(`persist:plugin-${p1.id}`)
    expect(mounted[0].state.resolvedEntryUrl).toBe('https://docs.example.com/')

    // Activate p2 -> both p1 and p2 are active, p2 is focused
    await dockStore.getState().selectPlugin(p2.id)
    expect(dockStore.getState().dockSettings.activePluginId).toBe(p2.id)
    expect(dockStore.getState().dockSettings.collapsed).toBe(false)
    mounted = getMountedWebviewEntries(
      dockStore.getState().plugins,
      dockStore.getState().runtimeStates
    )
    expect(mounted).toHaveLength(2)
    expect(mounted.find((m) => m.plugin.id === p2.id)?.state.resolvedEntryUrl).toMatch(/^file:\/\//)

    // Mutate projects & sessions in PatchbayCore (create/update/delete) -> GlobalPluginDock state MUST remain intact!
    const snapshotBeforeSwitch = {
      activePluginId: dockStore.getState().dockSettings.activePluginId,
      collapsed: dockStore.getState().dockSettings.collapsed,
      mountedIds: mounted.map((m) => m.plugin.id),
      p1ActivatedAt: dockStore.getState().runtimeStates[p1.id]?.lastActivatedAt,
      p2ActivatedAt: dockStore.getState().runtimeStates[p2.id]?.lastActivatedAt
    }

    core.updateSession(sessA.id, { title: '会话A-切换后', pinned: true })
    core.updateSession(sessB.id, { title: '会话B-切换后' })
    await core.deleteSession(sessB.id)
    await core.deleteProject(projB.id)
    expect(core.getWorkspace().projects.map((p) => p.id)).toEqual([projA.id])

    const mountedAfterSwitch = getMountedWebviewEntries(
      dockStore.getState().plugins,
      dockStore.getState().runtimeStates
    )
    expect(dockStore.getState().dockSettings.activePluginId).toBe(
      snapshotBeforeSwitch.activePluginId
    )
    expect(dockStore.getState().dockSettings.collapsed).toBe(snapshotBeforeSwitch.collapsed)
    expect(mountedAfterSwitch.map((m) => m.plugin.id)).toEqual(snapshotBeforeSwitch.mountedIds)
    expect(dockStore.getState().runtimeStates[p1.id]?.lastActivatedAt).toBe(
      snapshotBeforeSwitch.p1ActivatedAt
    )
    expect(dockStore.getState().runtimeStates[p2.id]?.lastActivatedAt).toBe(
      snapshotBeforeSwitch.p2ActivatedAt
    )

    // Auto-hibernation sweep excludes focused p2 and hibernates stale background p1
    await dockStore.getState().setAutoHibernateMinutes(5)
    const futureTs = (snapshotBeforeSwitch.p1ActivatedAt ?? Date.now()) + 10 * 60_000
    const autoHibernated = await dockStore.getState().runIdleHibernationCheck(futureTs)
    expect(autoHibernated).toEqual([p1.id])
    expect(dockStore.getState().runtimeStates[p1.id]?.status).toBe('hibernated')
    expect(dockStore.getState().runtimeStates[p2.id]?.status).toBe('active')

    // Re-activate p1 so both are active before testing reorder & collapse
    await dockStore.getState().activatePlugin(p1.id)
    await dockStore.getState().selectPlugin(p2.id)
    expect(
      getMountedWebviewEntries(
        dockStore.getState().plugins,
        dockStore.getState().runtimeStates
      ).map((m) => m.plugin.id)
    ).toEqual(snapshotBeforeSwitch.mountedIds)

    // Drag reorder p2 before p1 -> persists sortOrder without hibernating or changing mounted slot order
    await dockStore.getState().reorderPlugins([p2.id, p1.id])
    expect(dockStore.getState().plugins.map((p) => p.id)).toEqual([p2.id, p1.id])
    expect(
      getMountedWebviewEntries(
        dockStore.getState().plugins,
        dockStore.getState().runtimeStates
      ).map((m) => m.plugin.id)
    ).toEqual(snapshotBeforeSwitch.mountedIds)

    // Resize dock width and persist to settings.json
    await dockStore.getState().setWidth(480, true)
    expect(core.getSettings().pluginDock.width).toBe(480)

    // Collapse dock WITHOUT hibernating active plugins
    await dockStore.getState().setCollapsed(true)
    expect(dockStore.getState().dockSettings.collapsed).toBe(true)
    expect(core.getSettings().pluginDock.collapsed).toBe(true)
    expect(
      getMountedWebviewEntries(
        dockStore.getState().plugins,
        dockStore.getState().runtimeStates
      )
    ).toHaveLength(2)

    // Hibernate single plugin -> unmounts only p1
    await dockStore.getState().hibernatePlugin(p1.id)
    expect(dockStore.getState().runtimeStates[p1.id]?.status).toBe('hibernated')
    expect(
      getMountedWebviewEntries(
        dockStore.getState().plugins,
        dockStore.getState().runtimeStates
      ).map((m) => m.plugin.id)
    ).toEqual([p2.id])

    // One-click hibernate all -> unmounts every <webview> and collapses dock
    const hibernatedCount = await dockStore.getState().hibernateAllPlugins(true)
    expect(hibernatedCount).toBe(1)
    expect(
      getMountedWebviewEntries(
        dockStore.getState().plugins,
        dockStore.getState().runtimeStates
      )
    ).toHaveLength(0)

    // Cold reload store -> restores persisted width, collapsed state, activePluginId & plugin sort order
    const reloadedStore = createPluginDockStore(createCoreBackedDockTransport(core))
    await reloadedStore.getState().bootstrap()
    expect(reloadedStore.getState().dockSettings.width).toBe(480)
    expect(reloadedStore.getState().dockSettings.collapsed).toBe(true)
    expect(reloadedStore.getState().dockSettings.activePluginId).toBe(p2.id)
    expect(reloadedStore.getState().plugins.map((p) => p.id)).toEqual([p2.id, p1.id])

    // Deleting active plugin clears activePluginId cleanly
    await reloadedStore.getState().deletePlugin(p2.id)
    expect(reloadedStore.getState().dockSettings.activePluginId).toBeNull()
    expect(core.getSettings().pluginDock.activePluginId).toBeNull()
  })

  it('enforces 4-zone top-level mount in App.tsx and zero project/session coupling in GlobalPluginDock', () => {
    const appSource = fs.readFileSync(path.resolve(__dirname, '../src/renderer/App.tsx'), 'utf8')
    const dockSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/GlobalPluginDock.tsx'),
      'utf8'
    )
    const slotSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/plugins/PluginWebviewSlot.tsx'),
      'utf8'
    )
    const manageModalSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/plugins/PluginManageModal.tsx'),
      'utf8'
    )
    const storeSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/stores/pluginDockStore.ts'),
      'utf8'
    )
    const factorySource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/utils/pluginDockStoreFactory.ts'),
      'utf8'
    )

    const stripComments = (src: string): string =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

    const dockCode = stripComments(dockSource)
    const slotCode = stripComments(slotSource)
    const manageModalCode = stripComments(manageModalSource)
    const storeCode = stripComments(storeSource)
    const factoryCode = stripComments(factorySource)

    const workbenchSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )

    // App.tsx mounts core regions at top-level, and GlobalPluginDock is embedded inside RightWorkbench
    expect(appSource).toContain('<LeftSidebar />')
    expect(appSource).toContain('<ChatPane />')
    expect(appSource).toContain('<RightWorkbench />')
    expect(workbenchSource).toContain('<GlobalPluginDock embedded')

    // GlobalPluginDock & pluginDockStore must NEVER bind to project/session stores or IDs
    const forbiddenTokens = [
      'selectedProjectId',
      'activeSessionId',
      'useWorkspaceStore',
      'useChatStore',
      'useWorkbenchStore',
      'useWorkflowStore'
    ]
    for (const token of forbiddenTokens) {
      expect(dockCode, `GlobalPluginDock.tsx must not reference ${token}`).not.toContain(token)
      expect(slotCode, `PluginWebviewSlot.tsx must not reference ${token}`).not.toContain(token)
      expect(manageModalCode, `PluginManageModal.tsx must not reference ${token}`).not.toContain(token)
      expect(storeCode, `pluginDockStore.ts must not reference ${token}`).not.toContain(token)
      expect(factoryCode, `pluginDockStoreFactory.ts must not reference ${token}`).not.toContain(
        token
      )
    }

    // Security invariant: PluginWebviewSlot <webview> passes partition & safe webpreferences, never preload/enabled nodeIntegration
    expect(slotCode).toContain('partition={state.partition}')
    expect(slotCode).toContain('src={state.resolvedEntryUrl}')
    expect(slotCode).toContain(
      'webpreferences="contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes"'
    )
    expect(slotCode).not.toMatch(/nodeIntegration\s*=\s*(yes|true|1)/i)
    expect(slotCode).not.toMatch(/\bpreload\s*=/i)
    expect(slotCode).not.toMatch(/\ballowpopups\b/i)
    expect(dockCode).not.toMatch(/nodeIntegration\s*=\s*(yes|true|1)/i)
    expect(dockCode).not.toMatch(/\bpreload\s*=/i)
    expect(dockCode).not.toMatch(/\ballowpopups\b/i)
  })

  it('keeps embedded GlobalPluginDock mounted across zero-project state, filters detached windows, and aligns target project binding', () => {
    const workbenchSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )
    const hubSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/WorkbenchHubView.tsx'),
      'utf8'
    )
    const titleBarSource = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/TitleBar.tsx'),
      'utf8'
    )
    const appSource = fs.readFileSync(path.resolve(__dirname, '../src/renderer/App.tsx'), 'utf8')

    // Zero-project & project branches share keyed body + plugin keep-alive slot so <webview> never unmounts
    expect(workbenchSource).toContain('key="plugins-keepalive-slot"')
    expect(workbenchSource.match(/key="workbench-body"/g)?.length).toBeGreaterThanOrEqual(2)
    expect(workbenchSource.match(/\{pluginDockKeepAliveSlot\}/g)?.length).toBeGreaterThanOrEqual(2)

    // Detached workbench filters out plugins & activity tabs and hides host-only Hub entries
    expect(workbenchSource).toContain("(!isDetachedWindow || t.kind !== 'plugins')")
    expect(workbenchSource).toContain("isDetachedWindow && rawActiveTab?.kind === 'plugins'")
    expect(workbenchSource).toContain("isDetachedWindow && activeTabId === 'builtin:activity'")
    expect(workbenchSource).toContain('key={selectedProject.id}')
    expect(workbenchSource).toContain('isDetachedWindow={isDetachedWindow}')
    expect(hubSource).toContain('isDetachedWindow?: boolean')
    expect(hubSource).toContain('{!isDetachedWindow && subagents.length > 0 && (')

    // Subagent polling is centralized in SessionSubagentPoller (never duplicated in WorkbenchHubView)
    expect(hubSource).not.toContain('getSessionSubagents')
    expect(appSource).toContain('<SessionSubagentPoller />')

    // Hub background tasks only track current-session agent tasks and project terminals, never sibling sessions
    expect(hubSource).not.toContain('projectSessions')
    expect(hubSource).not.toContain('onSelectSession')
    expect(hubSource).not.toContain("kind: 'session'")

    // TitleBar & App.tsx align plugin toggle with RightWorkbench's selectedProjectId priority
    expect(titleBarSource).toContain(
      'const targetPluginProjectId = selectedProjectId ?? activeSession?.projectId ?? null'
    )
    expect(appSource).toContain('return ws.selectedProjectId ?? activeSession?.projectId ?? null')
    expect(appSource).not.toContain('usePluginDockStore((s) => s.dockSettings.width)')
  })
})
