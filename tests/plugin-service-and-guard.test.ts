import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { createPatchbayPaths } from '@core/paths'
import {
  buildPluginPartition,
  extractPluginIdFromPartition,
  PluginService,
  validatePluginEntryUrlOrPath
} from '@core/plugins/PluginService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  enforceWebviewAttachPolicy,
  installPluginSecurityGuard,
  type GuestSessionLike,
  type GuestWebContentsLike,
  type HostWebContentsLike,
  type PreventableEventLike,
  type WebPreferencesLike
} from '../src/main/plugins/PluginSecurityGuard'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createPreventableEvent(): PreventableEventLike & { defaultPrevented: boolean } {
  const evt = {
    defaultPrevented: false,
    preventDefault() {
      evt.defaultPrevented = true
    }
  }
  return evt
}

function createMockGuest(initialGuestUrl = '', session?: GuestSessionLike) {
  let currentUrl = initialGuestUrl
  let windowOpenHandler:
    | ((details: { url: string }) => { action: 'deny' | 'allow' })
    | null = null
  const guestListeners = new Map<string, Array<(...args: unknown[]) => void>>()

  const guest: GuestWebContentsLike = {
    getURL: () => currentUrl,
    session,
    setWindowOpenHandler(handler) {
      windowOpenHandler = handler
    },
    on(event: string, listener: (...args: never[]) => void) {
      const list = guestListeners.get(event) ?? []
      list.push(listener as (...args: unknown[]) => void)
      guestListeners.set(event, list)
      return guest
    }
  }

  return {
    guest,
    setGuestUrl(url: string) {
      currentUrl = url
    },
    triggerWindowOpen(url: string) {
      if (!windowOpenHandler) throw new Error('setWindowOpenHandler was not registered')
      return windowOpenHandler({ url })
    },
    emitGuestWillNavigate(url: string) {
      const evt = createPreventableEvent()
      for (const fn of guestListeners.get('will-navigate') ?? []) {
        fn(evt, url)
      }
      return evt
    },
    emitGuestWillRedirect(url: string) {
      const evt = createPreventableEvent()
      evt.url = url
      for (const fn of guestListeners.get('will-redirect') ?? []) {
        fn(evt, url)
      }
      return evt
    },
    emitGuestWillFrameNavigate(url: string) {
      const evt = createPreventableEvent()
      evt.url = url
      // Electron's will-frame-navigate emits a single details object with url + preventDefault()
      for (const fn of guestListeners.get('will-frame-navigate') ?? []) {
        fn(evt)
      }
      return evt
    },
    emitGuestWillAttachWebview() {
      const evt = createPreventableEvent()
      for (const fn of guestListeners.get('will-attach-webview') ?? []) {
        fn(evt, {}, {})
      }
      return evt
    }
  }
}

function createMockHost() {
  const hostListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const host: HostWebContentsLike = {
    on(event: string, listener: (...args: never[]) => void) {
      const list = hostListeners.get(event) ?? []
      list.push(listener as (...args: unknown[]) => void)
      hostListeners.set(event, list)
      return host
    },
    removeListener(event: string, listener: (...args: never[]) => void) {
      const list = hostListeners.get(event) ?? []
      hostListeners.set(
        event,
        list.filter((fn) => fn !== (listener as (...args: unknown[]) => void))
      )
      return host
    }
  }

  return {
    host,
    emitWillAttach(
      event: PreventableEventLike,
      webPreferences: WebPreferencesLike,
      params: Record<string, string>
    ) {
      for (const fn of hostListeners.get('will-attach-webview') ?? []) {
        fn(event, webPreferences, params)
      }
    },
    emitDidAttach(guest: GuestWebContentsLike) {
      for (const fn of hostListeners.get('did-attach-webview') ?? []) {
        fn({}, guest)
      }
    }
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

describe('P2.3a PluginService, Allowlist Validation, Hibernation & Electron Sandbox Guard', () => {
  it('supports global_plugins CRUD, custom icons, drag reorder & persistence across DB restart', () => {
    const dataRoot = makeTempDir('patchbay-p23a-crud-data-')
    const pluginDir = makeTempDir('patchbay-p23a-中文 插件-')
    const localHtml = path.join(pluginDir, '面板.html')
    const localHtm = path.join(pluginDir, 'helper.htm')
    fs.writeFileSync(localHtml, '<!doctype html><h1>中文插件</h1>', 'utf8')
    fs.writeFileSync(localHtm, '<!doctype html><h1>HTM</h1>', 'utf8')

    const paths = createPatchbayPaths(dataRoot)
    const db1 = new PatchbayDatabase(paths)
    const repo1 = new PatchbayRepository(db1.db)
    const service1 = new PluginService(repo1)

    const pHttps = service1.createGlobalPlugin({
      name: 'API 文档',
      icon: 'book',
      entryUrlOrPath: 'https://docs.example.com/panel?tab=1'
    })
    const pLocalhost = service1.createGlobalPlugin({
      name: '本地控制台',
      icon: 'terminal',
      entryUrlOrPath: 'http://localhost:5173/dashboard',
      pinned: false
    })
    const pLoopback = service1.createGlobalPlugin({
      name: '回环工具',
      entryUrlOrPath: 'http://127.0.0.1:8080/tools'
    })
    const pLocalFile = service1.createGlobalPlugin({
      name: '中文离线工具',
      icon: 'sparkles',
      entryUrlOrPath: localHtml
    })
    const pFileUrl = service1.createGlobalPlugin({
      name: 'HTM 面板',
      entryUrlOrPath: pathToFileURL(localHtm).toString()
    })

    expect(pHttps.sortOrder).toBe(0)
    expect(pLocalhost.sortOrder).toBe(1)
    expect(pLocalhost.pinned).toBe(false)
    expect(pLoopback.icon).toBe('plug')
    expect(pLocalFile.entryUrlOrPath).toBe(path.resolve(localHtml))
    expect(pFileUrl.entryUrlOrPath).toBe(path.resolve(localHtm))

    // Update name, icon, pinned, entryUrlOrPath
    const updated = service1.updateGlobalPlugin(pLocalhost.id, {
      name: '本地 Dev 面板',
      icon: 'cpu',
      pinned: true,
      entryUrlOrPath: 'http://localhost:5174/v2'
    })
    expect(updated.name).toBe('本地 Dev 面板')
    expect(updated.icon).toBe('cpu')
    expect(updated.pinned).toBe(true)
    expect(updated.entryUrlOrPath).toBe('http://localhost:5174/v2')

    // Drag reorder with partial list + duplicates + unknown ID
    service1.reorderGlobalPlugins([pLocalFile.id, pHttps.id, pLocalFile.id, 'non-existent-id'])
    const reordered = service1.listGlobalPlugins()
    expect(reordered.map((p) => p.id)).toEqual([
      pLocalFile.id,
      pHttps.id,
      pLocalhost.id,
      pLoopback.id,
      pFileUrl.id
    ])
    expect(reordered.map((p) => p.sortOrder)).toEqual([0, 1, 2, 3, 4])

    // Delete one plugin
    service1.deleteGlobalPlugin(pFileUrl.id)
    expect(service1.getGlobalPlugin(pFileUrl.id)).toBeNull()
    expect(service1.listGlobalPlugins()).toHaveLength(4)

    db1.close()

    // Reopen SQLite to confirm persistence and resolvedEntryUrl encoding for Chinese path
    const db2 = new PatchbayDatabase(paths)
    const service2 = new PluginService(new PatchbayRepository(db2.db))
    const persisted = service2.listGlobalPlugins()
    expect(persisted.map((p) => p.id)).toEqual([
      pLocalFile.id,
      pHttps.id,
      pLocalhost.id,
      pLoopback.id
    ])
    const localState = service2.getPluginRuntimeState(pLocalFile.id)
    expect(localState?.partition).toBe(buildPluginPartition(pLocalFile.id))
    expect(localState?.resolvedEntryUrl).toBe(pathToFileURL(path.resolve(localHtml)).toString())
    db2.close()
  })

  it('rejects disallowed protocols, non-localhost HTTP, UNC paths, missing or non-HTML local files', () => {
    const dir = makeTempDir('patchbay-p23a-invalid-')
    const txtFile = path.join(dir, 'secret.txt')
    const missingHtml = path.join(dir, 'does-not-exist.html')
    fs.writeFileSync(txtFile, 'secret', 'utf8')

    const forbiddenEntries = [
      '',
      '   ',
      'javascript:alert(1)',
      'data:text/html,<h1>evil</h1>',
      'vbscript:msgbox(1)',
      'chrome://settings',
      'about:blank',
      'ftp://files.example.com/index.html',
      'ws://localhost:8080',
      'http://example.com/plugin',
      'http://localhost.evil.com/plugin',
      'http://127.0.0.1.evil.com/plugin',
      'http://192.168.1.20:8080/panel',
      'https://good.example.com/panel\r\nInjected: true',
      '\\\\remote-server\\share\\index.html',
      '//remote-server/share/index.html',
      'file://remote-server/share/index.html',
      './relative/index.html',
      txtFile,
      pathToFileURL(txtFile).toString(),
      missingHtml,
      dir
    ]

    for (const entry of forbiddenEntries) {
      expect(() => validatePluginEntryUrlOrPath(entry), `Expected rejection for: ${entry}`).toThrow()
    }
  })

  it('enforces active/hibernated/disabled runtime lifecycle transitions and idle auto-hibernation', () => {
    let clock = 1_700_000_000_000
    const dataRoot = makeTempDir('patchbay-p23a-life-data-')
    const pluginDir = makeTempDir('patchbay-p23a-life-html-')
    const htmlFile = path.join(pluginDir, 'widget.html')
    fs.writeFileSync(htmlFile, '<!doctype html><p>ok</p>', 'utf8')

    const db = new PatchbayDatabase(createPatchbayPaths(dataRoot), true)
    const service = new PluginService(new PatchbayRepository(db.db), { now: () => clock })

    const p1 = service.createGlobalPlugin({
      name: '计时器',
      entryUrlOrPath: 'https://timer.example.com'
    })
    const p2 = service.createGlobalPlugin({
      name: '离线计算器',
      entryUrlOrPath: htmlFile
    })
    const pDisabled = service.createGlobalPlugin({
      name: '禁用插件',
      entryUrlOrPath: 'http://localhost:3000',
      enabled: false
    })

    // Enabled plugins start lazily in 'hibernated' to avoid spawning idle Guest processes
    const initialStates = service.getPluginRuntimeStates()
    expect(initialStates.find((s) => s.pluginId === p1.id)?.status).toBe('hibernated')
    expect(initialStates.find((s) => s.pluginId === p2.id)?.status).toBe('hibernated')
    expect(initialStates.find((s) => s.pluginId === pDisabled.id)?.status).toBe('disabled')

    // Disabled plugin cannot be activated or hibernated
    expect(() => service.setPluginRuntimeStatus(pDisabled.id, 'active')).toThrow(/已禁用/)
    expect(() => service.setPluginRuntimeStatus(pDisabled.id, 'hibernated')).toThrow(/已禁用/)

    // Activate p1 at t=0, activate p2 at t=+20m
    const s1Active = service.setPluginRuntimeStatus(p1.id, 'active')
    expect(s1Active.status).toBe('active')
    expect(s1Active.lastActivatedAt).toBe(clock)
    expect(s1Active.hibernatedAt).toBeNull()
    expect(extractPluginIdFromPartition(s1Active.partition)).toBe(p1.id)

    clock += 20 * 60_000
    const s2Active = service.setPluginRuntimeStatus(p2.id, 'active')
    expect(s2Active.status).toBe('active')
    expect(s2Active.lastActivatedAt).toBe(clock)

    // Advance 15m (p1 idle 35m, p2 idle 15m): auto-hibernate threshold 30m hibernates only p1
    clock += 15 * 60_000
    const autoHibernated = service.hibernateIdlePlugins(30, p2.id)
    expect(autoHibernated.map((s) => s.pluginId)).toEqual([p1.id])
    expect(service.getPluginRuntimeState(p1.id)?.status).toBe('hibernated')
    expect(service.getPluginRuntimeState(p1.id)?.hibernatedAt).toBe(clock)
    expect(service.getPluginRuntimeState(p2.id)?.status).toBe('active')

    // Disabling an active plugin forces status to 'disabled'
    service.updateGlobalPlugin(p2.id, { enabled: false })
    expect(service.getPluginRuntimeState(p2.id)?.status).toBe('disabled')

    // If local HTML is deleted while disabled, re-enabling rejects cleanly
    fs.unlinkSync(htmlFile)
    expect(() => service.updateGlobalPlugin(p2.id, { enabled: true })).toThrow(/不存在/)
    // getPluginRuntimeStates remains resilient without crashing
    expect(service.getPluginRuntimeStates().find((s) => s.pluginId === p2.id)?.resolvedEntryUrl).toBe(
      ''
    )

    // Re-activate p1 and hibernateAllPlugins
    service.setPluginRuntimeStatus(p1.id, 'active')
    const allHib = service.hibernateAllPlugins()
    expect(allHib.map((s) => s.pluginId)).toEqual([p1.id])
    expect(service.getPluginRuntimeState(p1.id)?.status).toBe('hibernated')

    db.close()
  })

  it('enforces Electron will-attach-webview hard sandbox flags, partition isolation, navigation allowlist & setWindowOpenHandler', () => {
    const dataRoot = makeTempDir('patchbay-p23a-guard-data-')
    const pluginDir = makeTempDir('patchbay-p23a-guard-html-')
    const otherDir = makeTempDir('patchbay-p23a-other-html-')
    const entryHtml = path.join(pluginDir, 'index.html')
    const siblingHtml = path.join(pluginDir, 'subpage.html')
    const outsideHtml = path.join(otherDir, 'escape.html')
    fs.writeFileSync(entryHtml, '<!doctype html><h1>entry</h1>', 'utf8')
    fs.writeFileSync(siblingHtml, '<!doctype html><h1>sub</h1>', 'utf8')
    fs.writeFileSync(outsideHtml, '<!doctype html><h1>outside</h1>', 'utf8')

    const db = new PatchbayDatabase(createPatchbayPaths(dataRoot), true)
    const service = new PluginService(new PatchbayRepository(db.db))

    const httpsPlugin = service.createGlobalPlugin({
      name: 'HTTPS 插件',
      entryUrlOrPath: 'https://panel.example.com/app'
    })
    const localPlugin = service.createGlobalPlugin({
      name: '本地插件',
      entryUrlOrPath: entryHtml
    })
    const disabledPlugin = service.createGlobalPlugin({
      name: '禁用插件',
      entryUrlOrPath: 'https://disabled.example.com',
      enabled: false
    })

    const externalOpened: string[] = []
    const blockedEvents: Array<{ kind: string; url: string; reason: string }> = []
    const mockHost = createMockHost()

    const dispose = installPluginSecurityGuard(mockHost.host, {
      authorizeAttachment: (partition, src) => service.authorizeWebviewAttachment(partition, src),
      authorizeNavigation: (currentUrl, targetUrl, partition) =>
        service.authorizeGuestNavigation(currentUrl, targetUrl, partition),
      onExternalLink: (url) => externalOpened.push(url),
      onBlocked: (detail) => blockedEvents.push(detail)
    })

    // 1. Valid HTTPS plugin attachment: hostile webPreferences MUST be stripped/overwritten
    const hostilePrefs: WebPreferencesLike = {
      preload: 'C:\\evil\\preload.js',
      preloadURL: 'file:///C:/evil/preload.js',
      nodeIntegration: true,
      nodeIntegrationInWorker: true,
      nodeIntegrationInSubFrames: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
      webviewTag: true,
      experimentalFeatures: true,
      enableRemoteModule: true
    }
    const okEvent = createPreventableEvent()
    mockHost.emitWillAttach(okEvent, hostilePrefs, {
      partition: buildPluginPartition(httpsPlugin.id),
      src: 'https://panel.example.com/app'
    })

    expect(okEvent.defaultPrevented).toBe(false)
    expect(hostilePrefs.preload).toBeUndefined()
    expect(hostilePrefs.preloadURL).toBeUndefined()
    expect(hostilePrefs.nodeIntegration).toBe(false)
    expect(hostilePrefs.nodeIntegrationInWorker).toBe(false)
    expect(hostilePrefs.nodeIntegrationInSubFrames).toBe(false)
    expect(hostilePrefs.contextIsolation).toBe(true)
    expect(hostilePrefs.sandbox).toBe(true)
    expect(hostilePrefs.webSecurity).toBe(true)
    expect(hostilePrefs.allowRunningInsecureContent).toBe(false)
    expect(hostilePrefs.webviewTag).toBe(false)
    expect(hostilePrefs.experimentalFeatures).toBe(false)
    expect(hostilePrefs.enableRemoteModule).toBe(false)
    expect(hostilePrefs.partition).toBe(`persist:plugin-${httpsPlugin.id}`)

    // 2. Attach HTTPS guest & test setWindowOpenHandler + navigation + nested webview blocking
    const httpsGuest = createMockGuest('https://panel.example.com/app')
    mockHost.emitDidAttach(httpsGuest.guest)

    expect(httpsGuest.triggerWindowOpen('https://docs.example.com/help')).toEqual({
      action: 'deny'
    })
    expect(externalOpened).toEqual(['https://docs.example.com/help'])

    expect(httpsGuest.triggerWindowOpen('javascript:alert(1)')).toEqual({ action: 'deny' })
    expect(httpsGuest.triggerWindowOpen('file:///C:/Windows/win.ini')).toEqual({ action: 'deny' })
    expect(externalOpened).toEqual(['https://docs.example.com/help'])
    // Burst popup protection denies excessive window.open floods in same guest
    httpsGuest.triggerWindowOpen('https://docs.example.com/a')
    httpsGuest.triggerWindowOpen('https://docs.example.com/b')
    httpsGuest.triggerWindowOpen('https://docs.example.com/overflow')
    expect(externalOpened).toHaveLength(3)
    expect(blockedEvents.some((b) => b.kind === 'popup' && b.url.includes('/overflow'))).toBe(true)

    // HTTPS guest cannot escalate to file:// or navigate to non-localhost http:// or javascript:
    expect(
      httpsGuest.emitGuestWillNavigate(pathToFileURL(entryHtml).toString()).defaultPrevented
    ).toBe(true)
    expect(
      httpsGuest.emitGuestWillNavigate('http://evil.example.com/phish').defaultPrevented
    ).toBe(true)
    expect(httpsGuest.emitGuestWillNavigate('javascript:void(0)').defaultPrevented).toBe(true)
    expect(
      httpsGuest.emitGuestWillNavigate('https://panel.example.com/settings').defaultPrevented
    ).toBe(false)

    // Nested webview inside guest is unconditionally blocked
    expect(httpsGuest.emitGuestWillAttachWebview().defaultPrevented).toBe(true)

    // 3. Blocked attachments: bad partition, disabled plugin, unregistered plugin, mismatched origin, illegal protocol
    const blockedCases: Array<Record<string, string>> = [
      { partition: 'persist:other', src: 'https://panel.example.com/app' },
      { partition: '', src: 'https://panel.example.com/app' },
      { partition: buildPluginPartition(disabledPlugin.id), src: 'https://disabled.example.com/' },
      { partition: 'persist:plugin-unregistered-123', src: 'https://panel.example.com/app' },
      { partition: buildPluginPartition(httpsPlugin.id), src: 'https://other-origin.example.com/' },
      { partition: buildPluginPartition(httpsPlugin.id), src: 'http://evil.com/x' },
      { partition: buildPluginPartition(httpsPlugin.id), src: 'javascript:alert(1)' },
      { partition: buildPluginPartition(localPlugin.id), src: pathToFileURL(outsideHtml).toString() }
    ]

    for (const params of blockedCases) {
      const evt = createPreventableEvent()
      const prefs: WebPreferencesLike = { preload: 'evil.js', nodeIntegration: true, sandbox: false }
      mockHost.emitWillAttach(evt, prefs, params)
      expect(evt.defaultPrevented, `Expected blocked attach for ${JSON.stringify(params)}`).toBe(
        true
      )
      // Hardening flags are stripped even on rejected events
      expect(prefs.preload).toBeUndefined()
      expect(prefs.nodeIntegration).toBe(false)
      expect(prefs.sandbox).toBe(true)
    }

    // 4. Local HTML plugin attachment + same-folder vs escape navigation guard (fresh guest WebContents)
    const localUrl = pathToFileURL(entryHtml).toString()
    const localAttachEvt = createPreventableEvent()
    mockHost.emitWillAttach(
      localAttachEvt,
      {},
      { partition: buildPluginPartition(localPlugin.id), src: localUrl }
    )
    expect(localAttachEvt.defaultPrevented).toBe(false)

    const localGuest = createMockGuest(localUrl)
    mockHost.emitDidAttach(localGuest.guest)
    expect(
      localGuest.emitGuestWillNavigate(pathToFileURL(siblingHtml).toString()).defaultPrevented
    ).toBe(false)
    expect(
      localGuest.emitGuestWillNavigate(pathToFileURL(outsideHtml).toString()).defaultPrevented
    ).toBe(true)

    // Standalone enforceWebviewAttachPolicy without core authorizer still blocks bad URLs/partitions
    const standaloneEvt = createPreventableEvent()
    const standaloneRes = enforceWebviewAttachPolicy(
      standaloneEvt,
      { preload: 'x.js', nodeIntegration: true },
      { partition: 'persist:plugin-demo', src: 'data:text/html,boom' }
    )
    expect(standaloneRes.allowed).toBe(false)
    expect(standaloneEvt.defaultPrevented).toBe(true)

    expect(blockedEvents.length).toBeGreaterThan(0)
    dispose()
    db.close()
  })

  it('wires PatchbayCore, Electron main webviewTag/guard, IPC allowlist & ElectronIpcTransport for all frozen P2.3 plugin methods', () => {
    const dataRoot = makeTempDir('patchbay-p23a-core-data-')
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    coresToDispose.push(core)

    const created = core.createGlobalPlugin({
      name: '核心桥接测试插件',
      icon: 'puzzle',
      entryUrlOrPath: 'https://tools.example.com'
    })
    expect(core.listGlobalPlugins().map((p) => p.id)).toEqual([created.id])

    const active = core.setPluginRuntimeStatus(created.id, 'active')
    expect(active.status).toBe('active')
    expect(core.getPluginRuntimeStates()[0].status).toBe('active')

    const hibernated = core.setPluginRuntimeStatus(created.id, 'hibernated')
    expect(hibernated.status).toBe('hibernated')

    core.updateGlobalPlugin(created.id, { pinned: false })
    expect(core.listGlobalPlugins()[0].pinned).toBe(false)

    core.reorderGlobalPlugins([created.id])
    core.deleteGlobalPlugin(created.id)
    expect(core.listGlobalPlugins()).toHaveLength(0)

    const mainIndexSrc = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8')
    expect(mainIndexSrc).toContain('webviewTag: true')
    expect(mainIndexSrc).toContain('installPluginSecurityGuard')

    const registerIpcSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/main/ipc/registerIpc.ts'),
      'utf8'
    )
    const transportSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/transport/ElectronIpcTransport.ts'),
      'utf8'
    )

    const coreMethods = [
      'listGlobalPlugins',
      'createGlobalPlugin',
      'updateGlobalPlugin',
      'deleteGlobalPlugin',
      'reorderGlobalPlugins',
      'getPluginRuntimeStates',
      'setPluginRuntimeStatus'
    ]
    for (const method of coreMethods) {
      expect(registerIpcSrc, `Missing IPC allowlist method: ${method}`).toContain(`'${method}'`)
      expect(transportSrc, `Missing ElectronIpcTransport method: ${method}`).toContain(
        `${method} =`
      )
    }
    expect(registerIpcSrc).toContain("method === 'pickPluginHtmlFile'")
    expect(transportSrc).toContain('pickPluginHtmlFile =')
  })

  it('blocks will-redirect, will-frame-navigate, loopback escalation, missing partition, disabled plugins, and sensitive permissions (RV-002, RV-035)', () => {
    const dataRoot = makeTempDir('patchbay-r1f1-plug-data-')
    const pluginDirA = makeTempDir('patchbay-r1f1-plug-a-')
    const pluginDirB = makeTempDir('patchbay-r1f1-plug-b-')
    const entryA = path.join(pluginDirA, 'index.html')
    const entryB = path.join(pluginDirB, 'index.html')
    const siblingB = path.join(pluginDirB, 'page2.html')
    fs.writeFileSync(entryA, '<!doctype html><h1>A</h1>', 'utf8')
    fs.writeFileSync(entryB, '<!doctype html><h1>B</h1>', 'utf8')
    fs.writeFileSync(siblingB, '<!doctype html><h1>B2</h1>', 'utf8')

    const db = new PatchbayDatabase(createPatchbayPaths(dataRoot), true)
    const service = new PluginService(new PatchbayRepository(db.db))

    const httpsPlugin = service.createGlobalPlugin({
      name: 'HTTPS 插件',
      entryUrlOrPath: 'https://panel.example.com/app'
    })
    const localhostPlugin = service.createGlobalPlugin({
      name: '本地开发插件',
      entryUrlOrPath: 'http://localhost:5173/dev'
    })
    const localPluginA = service.createGlobalPlugin({
      name: '本地插件 A',
      entryUrlOrPath: entryA
    })
    const localPluginB = service.createGlobalPlugin({
      name: '本地插件 B',
      entryUrlOrPath: entryB
    })

    const httpsPartition = buildPluginPartition(httpsPlugin.id)
    const localhostPartition = buildPluginPartition(localhostPlugin.id)
    const localPartitionA = buildPluginPartition(localPluginA.id)
    const localPartitionB = buildPluginPartition(localPluginB.id)

    // 1. RV-035 direct PluginService.authorizeGuestNavigation fail-closed & loopback isolation checks
    expect(
      service.authorizeGuestNavigation('', pathToFileURL(entryA).toString(), undefined).allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation('', 'https://panel.example.com/app', '').allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation(
        'https://panel.example.com/app',
        'http://127.0.0.1:39281/',
        httpsPartition
      ).allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation(
        'https://panel.example.com/app',
        'http://localhost:39281/api/health',
        httpsPartition
      ).allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation(
        pathToFileURL(entryA).toString(),
        'http://127.0.0.1:39281/',
        localPartitionA
      ).allowed
    ).toBe(false)
    // http-localhost plugin can navigate within its exact registered origin only
    expect(
      service.authorizeGuestNavigation(
        'http://localhost:5173/dev',
        'http://localhost:5173/settings',
        localhostPartition
      ).allowed
    ).toBe(true)
    expect(
      service.authorizeGuestNavigation(
        'http://localhost:5173/dev',
        'http://127.0.0.1:39281/',
        localhostPartition
      ).allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation(
        'http://localhost:5173/dev',
        'http://localhost:8080/other',
        localhostPartition
      ).allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation(
        'http://localhost:5173/dev',
        'https://evil.example.com/',
        localhostPartition
      ).allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation(
        'http://localhost:5173/dev',
        pathToFileURL(entryA).toString(),
        localhostPartition
      ).allowed
    ).toBe(false)

    // Disabling a running plugin immediately blocks further navigation
    service.updateGlobalPlugin(httpsPlugin.id, { enabled: false })
    expect(
      service.authorizeGuestNavigation(
        'https://panel.example.com/app',
        'https://panel.example.com/next',
        httpsPartition
      ).allowed
    ).toBe(false)
    service.updateGlobalPlugin(httpsPlugin.id, { enabled: true })
    expect(
      service.authorizeGuestNavigation(
        'https://panel.example.com/app',
        'https://panel.example.com/next',
        httpsPartition
      ).allowed
    ).toBe(true)
    // Cross-origin HTTPS plugin navigation and local-html -> HTTPS escalation are blocked
    expect(
      service.authorizeGuestNavigation(
        'https://panel.example.com/app',
        'https://attacker.example.com/phish',
        httpsPartition
      ).allowed
    ).toBe(false)
    expect(
      service.authorizeGuestNavigation(
        pathToFileURL(entryA).toString(),
        'https://attacker.example.com/exfil',
        localPartitionA
      ).allowed
    ).toBe(false)

    // 2. RV-002 Electron guard: will-redirect, will-frame-navigate, deterministic session binding & permission denial
    const sessionsByPartition = new Map<
      string,
      GuestSessionLike & {
        requestHandler:
          | ((wc: unknown, perm: string, cb: (granted: boolean) => void) => void)
          | null
        checkHandler:
          | ((wc: unknown, perm: string, origin: string) => boolean)
          | null
      }
    >()
    const getOrCreateSession = (partition: string) => {
      let existing = sessionsByPartition.get(partition)
      if (!existing) {
        existing = {
          requestHandler: null,
          checkHandler: null,
          setPermissionRequestHandler(handler) {
            existing!.requestHandler = handler
          },
          setPermissionCheckHandler(handler) {
            existing!.checkHandler = handler
          }
        }
        sessionsByPartition.set(partition, existing)
      }
      return existing
    }

    const blockedEvents: Array<{ kind: string; url: string; reason: string }> = []
    const mockHost = createMockHost()
    const dispose = installPluginSecurityGuard(mockHost.host, {
      authorizeAttachment: (p, s) => service.authorizeWebviewAttachment(p, s),
      authorizeNavigation: (cur, target, p) => service.authorizeGuestNavigation(cur, target, p),
      resolvePartitionSession: (p) => getOrCreateSession(p),
      onBlocked: (detail) => blockedEvents.push(detail)
    })

    // Simulate cancelled attach for localPluginA (never fires did-attach) followed by localPluginB with empty initial guestURL
    const attachA = createPreventableEvent()
    mockHost.emitWillAttach(attachA, {}, { partition: localPartitionA, src: pathToFileURL(entryA).toString() })
    expect(attachA.defaultPrevented).toBe(false)

    const attachB = createPreventableEvent()
    mockHost.emitWillAttach(attachB, {}, { partition: localPartitionB, src: pathToFileURL(entryB).toString() })
    expect(attachB.defaultPrevented).toBe(false)

    // Guest B attaches with empty URL ('') but bound to session B -> must resolve to localPartitionB, NOT localPartitionA
    const sessionB = getOrCreateSession(localPartitionB)
    const guestB = createMockGuest('', sessionB)
    mockHost.emitDidAttach(guestB.guest)

    expect(guestB.emitGuestWillNavigate(pathToFileURL(siblingB).toString()).defaultPrevented).toBe(false)
    expect(guestB.emitGuestWillNavigate(pathToFileURL(entryA).toString()).defaultPrevented).toBe(true)

    // Permission handlers on sessionB must deny sensitive requests
    expect(sessionB.requestHandler).toBeTypeOf('function')
    expect(sessionB.checkHandler).toBeTypeOf('function')
    let granted: boolean | null = null
    sessionB.requestHandler!({}, 'media', (res) => {
      granted = res
    })
    expect(granted).toBe(false)
    expect(sessionB.checkHandler!({}, 'geolocation', 'file://')).toBe(false)

    // HTTPS plugin redirect & iframe navigation blocking
    const attachHttps = createPreventableEvent()
    mockHost.emitWillAttach(
      attachHttps,
      {},
      { partition: httpsPartition, src: 'https://panel.example.com/app' }
    )
    expect(attachHttps.defaultPrevented).toBe(false)
    const httpsGuest = createMockGuest('https://panel.example.com/app', getOrCreateSession(httpsPartition))
    mockHost.emitDidAttach(httpsGuest.guest)

    // HTTP 302 redirect to metadata service or loopback gateway is blocked
    expect(
      httpsGuest.emitGuestWillRedirect('http://169.254.169.254/latest/meta-data/').defaultPrevented
    ).toBe(true)
    expect(
      httpsGuest.emitGuestWillRedirect('http://127.0.0.1:39281/').defaultPrevented
    ).toBe(true)
    expect(
      httpsGuest.emitGuestWillRedirect('https://panel.example.com/v2').defaultPrevented
    ).toBe(false)

    // Subframe (iframe) navigation to disallowed targets is blocked
    expect(
      httpsGuest.emitGuestWillFrameNavigate('http://127.0.0.1:39281/').defaultPrevented
    ).toBe(true)
    expect(
      httpsGuest.emitGuestWillFrameNavigate(pathToFileURL(entryA).toString()).defaultPrevented
    ).toBe(true)
    expect(
      httpsGuest.emitGuestWillFrameNavigate('https://panel.example.com/embed').defaultPrevented
    ).toBe(false)

    // Ambiguous pending queue without session & with empty URL stays fail-closed
    const mockHostNoSession = createMockHost()
    const disposeNoSession = installPluginSecurityGuard(mockHostNoSession.host, {
      authorizeAttachment: (p, s) => service.authorizeWebviewAttachment(p, s),
      authorizeNavigation: (cur, target, p) => service.authorizeGuestNavigation(cur, target, p)
    })
    mockHostNoSession.emitWillAttach(
      createPreventableEvent(),
      {},
      { partition: localPartitionA, src: pathToFileURL(entryA).toString() }
    )
    mockHostNoSession.emitWillAttach(
      createPreventableEvent(),
      {},
      { partition: localPartitionB, src: pathToFileURL(entryB).toString() }
    )
    const ambiguousGuest = createMockGuest('')
    mockHostNoSession.emitDidAttach(ambiguousGuest.guest)
    expect(
      ambiguousGuest.emitGuestWillNavigate(pathToFileURL(entryA).toString()).defaultPrevented
    ).toBe(true)

    expect(blockedEvents.some((b) => b.kind === 'permission')).toBe(true)
    disposeNoSession()
    dispose()
    db.close()
  })
})
