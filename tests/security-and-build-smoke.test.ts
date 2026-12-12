import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyAcpAdapter, mapModeToAgyAcp } from '@core/adapters/agy/AgyAcpAdapter'
import {
  CodexAppServerAdapter,
  mapModeToCodexPolicy
} from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { parseWorkspaceLink, resolveSafeProjectPath } from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'
import { buildPluginPartition, PluginService } from '@core/plugins/PluginService'
import { renderSafeMarkdownHtml } from '@renderer/utils/safeMarkdown'
import type { UnifiedEvent } from '@shared/events'
import {
  enforceWebviewAttachPolicy,
  installPluginSecurityGuard,
  type GuestWebContentsLike,
  type HostWebContentsLike,
  type PreventableEventLike,
  type WebPreferencesLike
} from '../src/main/plugins/PluginSecurityGuard'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class ScriptedRpcChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 54321
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly incoming: JsonRpcMessage[] = []
  private buffer = ''

  constructor(private readonly onMessage?: (msg: JsonRpcMessage, self: ScriptedRpcChild) => void) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      let idx = this.buffer.indexOf('\n')
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (line) {
          const msg = JSON.parse(line) as JsonRpcMessage
          this.incoming.push(msg)
          this.onMessage?.(msg, this)
        }
        idx = this.buffer.indexOf('\n')
      }
    })
  }

  send(msg: JsonRpcMessage): void {
    this.stdout.write(`${JSON.stringify(msg)}\n`)
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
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

function createMockHostAndGuest(initialGuestUrl: string) {
  let currentUrl = initialGuestUrl
  let popupHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | null = null
  const hostListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const guestListeners = new Map<string, Array<(...args: unknown[]) => void>>()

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

  const guest: GuestWebContentsLike = {
    getURL: () => currentUrl,
    setWindowOpenHandler(handler) {
      popupHandler = handler
    },
    on(event: string, listener: (...args: never[]) => void) {
      const list = guestListeners.get(event) ?? []
      list.push(listener as (...args: unknown[]) => void)
      guestListeners.set(event, list)
      return guest
    }
  }

  return {
    host,
    guest,
    setGuestUrl(url: string) {
      currentUrl = url
    },
    emitWillAttach(
      event: PreventableEventLike,
      webPreferences: WebPreferencesLike,
      params: Record<string, string>
    ) {
      for (const fn of hostListeners.get('will-attach-webview') ?? []) {
        fn(event, webPreferences, params)
      }
    },
    emitDidAttach() {
      for (const fn of hostListeners.get('did-attach-webview') ?? []) {
        fn({}, guest)
      }
    },
    emitGuestNavigate(url: string) {
      const evt = createPreventableEvent()
      for (const fn of guestListeners.get('will-navigate') ?? []) {
        fn(evt, url)
      }
      return evt
    },
    emitGuestNestedWebview() {
      const evt = createPreventableEvent()
      for (const fn of guestListeners.get('will-attach-webview') ?? []) {
        fn(evt, {}, {})
      }
      return evt
    },
    triggerPopup(url: string) {
      if (!popupHandler) throw new Error('popup handler not installed')
      return popupHandler({ url })
    }
  }
}

describe('P3.2.3 Security Gate Regressions', () => {
  it('hard-enforces read-only mode lock across AgyAcpAdapter and CodexAppServerAdapter', async () => {
    expect(mapModeToAgyAcp('read-only')).toBe('plan')
    expect(mapModeToCodexPolicy('read-only', 'D:\\repo')).toEqual({
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly', networkAccess: false }
    })

    // 1. Live AgyAcpAdapter read-only permission interception
    const agyChild = new ScriptedRpcChild((msg, self) => {
      if (msg.id !== undefined && msg.method) {
        self.send({ id: msg.id, result: { sessionId: 'agy-ro-1' } })
      }
    })
    const agyAdapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => agyChild,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })
    const agyEvents: UnifiedEvent[] = []
    await agyAdapter.ensureSession(
      { sessionId: 's-agy-ro', cwd: os.tmpdir(), mode: 'read-only' },
      { onEvent: (_sid, ev) => agyEvents.push(ev) }
    )
    // Simulate server sending write permission request while locked in read-only
    agyChild.send({
      jsonrpc: '2.0',
      id: 77,
      method: 'session/request_permission',
      params: {
        toolCall: { title: 'edit src/index.ts', kind: 'edit' },
        options: [
          { optionId: 'allow-once', kind: 'allow' },
          { optionId: 'reject-once', kind: 'reject' }
        ]
      }
    })
    await new Promise((r) => setTimeout(r, 25))

    const agyReply = agyChild.incoming.find((m) => m.id === 77 && !m.method)
    expect(agyReply?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
    expect(agyEvents.some((e) => e.type === 'approval.request')).toBe(false)
    expect(agyEvents.some((e) => e.type === 'warning' && e.message.includes('只读模式锁'))).toBe(true)
    await agyAdapter.disposeAll()

    // 2. Live CodexAppServerAdapter read-only approval interception (file + command)
    const codexChild = new ScriptedRpcChild((msg, self) => {
      if (msg.id !== undefined && msg.method) {
        self.send({ id: msg.id, result: { thread: { id: 'codex-ro-1' } } })
      }
    })
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => codexChild,
        killProcessTree: async (_pid, fallback) => {
          fallback?.()
        },
        killProcessTreeSync: (_pid, fallback) => {
          fallback?.()
        }
      }
    })
    const codexEvents: UnifiedEvent[] = []
    await codexAdapter.ensureSession(
      { sessionId: 's-codex-ro', cwd: os.tmpdir(), mode: 'read-only' },
      { onEvent: (_sid, ev) => codexEvents.push(ev) }
    )
    codexChild.send({
      jsonrpc: '2.0',
      id: 88,
      method: 'item/commandExecution/requestApproval',
      params: { command: 'rm -rf .' }
    })
    codexChild.send({
      jsonrpc: '2.0',
      id: 89,
      method: 'item/fileChange/requestApproval',
      params: { reason: 'modify package.json' }
    })
    await new Promise((r) => setTimeout(r, 25))

    const cmdReply = codexChild.incoming.find((m) => m.id === 88 && !m.method)
    const fileReply = codexChild.incoming.find((m) => m.id === 89 && !m.method)
    expect(cmdReply?.result).toEqual({ decision: 'decline' })
    expect(fileReply?.result).toEqual({ decision: 'decline' })
    expect(codexEvents.some((e) => e.type === 'approval.request')).toBe(false)
    expect(codexEvents.filter((e) => e.type === 'warning')).toHaveLength(2)
    await codexAdapter.disposeAll()
  })

  it('blocks XSS, dangerous/encoded URI schemes, UNC links, and path traversal in Markdown & link resolution', () => {
    const html = renderSafeMarkdownHtml(
      [
        '<iframe src="https://evil.example/x"></iframe>',
        '[js1](JaVaScRiPt:alert(1))',
        '[js2](java&#x09;script:alert(1))',
        '[js3](javascript%3Aalert(1))',
        '[js4](&#106;avascript:alert(1))',
        '[vbs](vbscript:msgbox(1))',
        '[data](data:text/html,<script>alert(1)</script>)',
        '[blob](blob:https://example.com/abc)',
        '[chrome](chrome://settings)',
        '[unc1](<\\\\\\\\evil-host\\\\share\\\\secret.txt>)',
        '[unc2](file://evil-host/share/secret.txt)',
        '[unc3](//evil-host/share/secret.txt)',
        '![bad-img](file:///C:/Windows/win.ini)',
        '![svg-img](data:image/svg+xml,<svg onload=alert(1)>)',
        '[ok-local](目录 名称/文件.ts#L5-L9)',
        '[ok-https](https://example.com/docs)'
      ].join('\n\n')
    )

    expect(html).not.toContain('<iframe')
    expect(html).not.toMatch(/href="[^"]*(?:javascript:|vbscript:|data:|blob:|chrome:|evil-host)/i)
    expect(html).not.toContain('<img ')
    expect(html).toContain('href="https://example.com/docs"')

    const root = makeTempDir('patchbay-sec-link-')
    const subDir = path.join(root, '中文 目录')
    fs.mkdirSync(subDir, { recursive: true })
    fs.writeFileSync(path.join(subDir, '..leading-dots.ts'), 'export const ok = 1\n', 'utf8')

    // Legitimate file with Chinese + spaces + leading dots
    const okLink = parseWorkspaceLink(root, '中文 目录/..leading-dots.ts#L1')
    expect(okLink).toMatchObject({
      isWorkspaceFile: true,
      relPath: '中文 目录/..leading-dots.ts',
      startLine: 1,
      endLine: 1
    })

    // Traversal, encoded traversal, UNC, dangerous schemes, NUL, drive-relative, cross-drive
    const rootDrive = path.resolve(root).slice(0, 2).toUpperCase()
    const otherDrive = rootDrive === 'C:' ? 'D:' : 'C:'
    const blockedLinks = [
      '../outside.txt',
      '..\\..\\Windows\\win.ini',
      '%2e%2e/%2e%2e/outside.txt',
      '%252e%252e%252foutside.txt',
      '..%5c..%5coutside.txt',
      'file://evil-host/share/secret.txt',
      '\\\\evil-host\\share\\secret.txt',
      '//evil-host/share/secret.txt',
      'javascript:alert(1)',
      'data:text/html,hi',
      'src/app.ts%00.md',
      `${otherDrive}\\Windows\\System32\\drivers\\etc\\hosts`,
      `file:///${otherDrive}/Windows/win.ini`,
      `${rootDrive}relative.ts`,
      '.',
      ''
    ]
    for (const href of blockedLinks) {
      expect(parseWorkspaceLink(root, href).isWorkspaceFile, `Should block link: ${href}`).toBe(
        false
      )
    }

    // Direct resolveSafeProjectPath also rejects traversal/NUL/UNC/drive-relative
    expect(() => resolveSafeProjectPath(root, '../escape.ts')).toThrow()
    expect(() => resolveSafeProjectPath(root, 'a\0b.ts')).toThrow()
    expect(() => resolveSafeProjectPath(root, '\\\\server\\share\\a.ts')).toThrow()
    expect(() => resolveSafeProjectPath(root, `${rootDrive}drive-rel.ts`)).toThrow()
  })

  it('hard-enforces plugin sandbox isolation for Chinese paths, dot-prefixed HTML, cross-drive escape, and IPC sender guard', () => {
    const dataRoot = makeTempDir('patchbay-sec-plug-data-')
    const pluginDir = makeTempDir('patchbay-sec-插件 目录-')
    const outsideDir = makeTempDir('patchbay-sec-plug-out-')
    const entryHtml = path.join(pluginDir, 'index.html')
    const dotHtml = path.join(pluginDir, '..helper.html')
    const outsideHtml = path.join(outsideDir, 'escape.html')

    fs.writeFileSync(entryHtml, '<!doctype html><h1>entry</h1>', 'utf8')
    fs.writeFileSync(dotHtml, '<!doctype html><h1>dot</h1>', 'utf8')
    fs.writeFileSync(outsideHtml, '<!doctype html><h1>outside</h1>', 'utf8')

    const db = new PatchbayDatabase(createPatchbayPaths(dataRoot), true)
    const service = new PluginService(new PatchbayRepository(db.db))
    const plugin = service.createGlobalPlugin({
      name: '安全插件',
      entryUrlOrPath: entryHtml
    })
    const entryUrl = pathToFileURL(path.resolve(entryHtml)).toString()
    const partition = buildPluginPartition(plugin.id)

    const { host, emitWillAttach, emitDidAttach, emitGuestNavigate, emitGuestNestedWebview, triggerPopup } =
      createMockHostAndGuest(entryUrl)
    const externalOpened: string[] = []
    const dispose = installPluginSecurityGuard(host, {
      authorizeAttachment: (p, s) => service.authorizeWebviewAttachment(p, s),
      authorizeNavigation: (cur, target, p) => service.authorizeGuestNavigation(cur, target, p),
      onExternalLink: (url) => externalOpened.push(url)
    })

    const attachEvt = createPreventableEvent()
    const prefs: WebPreferencesLike = {
      preload: 'evil.js',
      nodeIntegration: true,
      sandbox: false,
      contextIsolation: false,
      webviewTag: true
    }
    emitWillAttach(attachEvt, prefs, { partition, src: entryUrl })
    expect(attachEvt.defaultPrevented).toBe(false)
    expect(prefs.preload).toBeUndefined()
    expect(prefs.nodeIntegration).toBe(false)
    expect(prefs.sandbox).toBe(true)
    expect(prefs.contextIsolation).toBe(true)
    expect(prefs.webviewTag).toBe(false)

    emitDidAttach()
    // Same-dir ..helper.html is NOT falsely blocked, while outside & cross-drive ARE blocked
    expect(emitGuestNavigate(pathToFileURL(dotHtml).toString()).defaultPrevented).toBe(false)
    expect(emitGuestNavigate(pathToFileURL(outsideHtml).toString()).defaultPrevented).toBe(true)
    const otherDrive = path.resolve(pluginDir).toUpperCase().startsWith('C:') ? 'D:' : 'C:'
    expect(emitGuestNavigate(`file:///${otherDrive}/Windows/evil.html`).defaultPrevented).toBe(true)
    expect(emitGuestNestedWebview().defaultPrevented).toBe(true)

    expect(triggerPopup('file:///C:/Windows/win.ini')).toEqual({ action: 'deny' })
    expect(triggerPopup('javascript:alert(1)')).toEqual({ action: 'deny' })
    expect(externalOpened).toEqual([])

    // Standalone guard rejects remote UNC file:// URLs
    const uncEvt = createPreventableEvent()
    expect(
      enforceWebviewAttachPolicy(uncEvt, {}, { partition, src: 'file://evil/share/a.html' }).allowed
    ).toBe(false)
    expect(uncEvt.defaultPrevented).toBe(true)

    // Verify IPC main bridge strictly checks sender & mainFrame
    const registerIpcSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/main/ipc/registerIpc.ts'),
      'utf8'
    )
    expect(registerIpcSrc).toContain('evt.sender !== win.webContents')
    expect(registerIpcSrc).toContain('evt.senderFrame !== win.webContents.mainFrame')

    dispose()
    db.close()
  })
})

describe('P3.2.4 Build Entry & Electron Loading Consistency Smoke', () => {
  const repoRoot = path.resolve(__dirname, '..')

  it('aligns package.json, electron.vite.config.ts, main, and preload security & entry contracts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      main: string
      scripts: Record<string, string>
    }
    expect(pkg.main).toBe('./out/main/index.js')
    expect(pkg.scripts.build).toContain('electron-vite build')

    const viteCfg = fs.readFileSync(path.join(repoRoot, 'electron.vite.config.ts'), 'utf8')
    expect(viteCfg).toContain("'better-sqlite3'")
    expect(viteCfg).toContain("'@lydell/node-pty'")

    const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/index.ts'), 'utf8')
    expect(mainSrc).toContain("path.join(__dirname, '../preload/index.js')")
    expect(mainSrc).toContain("path.join(__dirname, '../renderer/index.html')")
    expect(mainSrc).toContain('contextIsolation: true')
    expect(mainSrc).toContain('nodeIntegration: false')
    expect(mainSrc).toContain('sandbox: true')
    expect(mainSrc).not.toContain('sandbox: false')
    expect(mainSrc).toContain('installProductionRendererCsp')
    expect(mainSrc).toContain('installMainProcessErrorGuards')
    expect(mainSrc).toContain('installPluginSecurityGuard')
    expect(mainSrc).toContain('setWindowOpenHandler')
    expect(mainSrc).toContain("on('will-navigate'")
    expect(mainSrc).toContain("on('will-redirect'")

    const preloadSrc = fs.readFileSync(path.join(repoRoot, 'src/preload/index.ts'), 'utf8')
    expect(preloadSrc).toContain("contextBridge.exposeInMainWorld('patchbayApi'")
  })

  it('resolves native modules better-sqlite3 and @lydell/node-pty cleanly', async () => {
    const sqlite = await import('better-sqlite3')
    const pty = await import('@lydell/node-pty')
    expect(typeof sqlite.default).toBe('function')
    expect(typeof pty.spawn).toBe('function')
  })

  it('validates electron-builder packaging config and built out/main, out/preload, and out/renderer artifacts (RV-090)', () => {
    // Always verify electron-builder packaging & native unpack contracts so clean checkouts never silently pass with zero assertions
    const builderCfg = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')
    expect(builderCfg).toContain('asar: true')
    expect(builderCfg).toContain('out/**')
    expect(builderCfg).toContain('**/node_modules/better-sqlite3/prebuilds/win32-x64.node')
    expect(builderCfg).toContain('**/node_modules/@lydell/**')
    expect(builderCfg).toContain('resources/icon.ico')
    expect(fs.existsSync(path.join(repoRoot, 'resources/icon.ico'))).toBe(true)

    const mainOut = path.join(repoRoot, 'out/main/index.js')
    const preloadOut = path.join(repoRoot, 'out/preload/index.js')
    const rendererHtmlPath = path.join(repoRoot, 'out/renderer/index.html')

    if (process.env.PATCHBAY_REQUIRE_BUILD_ARTIFACTS === '1') {
      expect(fs.existsSync(mainOut), 'Missing out/main/index.js under PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1').toBe(true)
      const notices = fs.readFileSync(path.join(repoRoot, 'out/renderer/THIRD-PARTY-NOTICES.txt'), 'utf8')
      for (const name of ['react', '@codemirror/view', 'lucide-react', 'better-sqlite3', '@lydell/node-pty', 'ws']) {
        expect(notices).toContain(`${name}@`)
      }
    }
    if (!fs.existsSync(mainOut)) {
      return
    }

    expect(fs.existsSync(preloadOut)).toBe(true)
    expect(fs.existsSync(rendererHtmlPath)).toBe(true)

    const mainBundle = fs.readFileSync(mainOut, 'utf8')
    const preloadBundle = fs.readFileSync(preloadOut, 'utf8')
    const rendererHtml = fs.readFileSync(rendererHtmlPath, 'utf8')

    expect(mainBundle.length).toBeGreaterThan(1000)
    expect(preloadBundle.length).toBeGreaterThan(100)

    // Built main & preload bundles must parse cleanly under Node syntax check
    execFileSync(process.execPath, ['--check', mainOut], { windowsHide: true })
    execFileSync(process.execPath, ['--check', preloadOut], { windowsHide: true })

    // Built main bundle must preserve sandbox hardening and production CSP
    expect(mainBundle).not.toMatch(/sandbox:\s*(?:false|!1)\b/)
    expect(mainBundle).toContain('Content-Security-Policy')

    // Native modules must stay externalized (not inlined into main bundle)
    expect(mainBundle).toMatch(/require\(["']better-sqlite3["']\)/)
    expect(mainBundle).toMatch(/require\(["']@lydell\/node-pty["']\)/)
    expect(mainBundle).toContain('../preload/index.js')
    expect(mainBundle).toContain('../renderer/index.html')
    expect(preloadBundle).toMatch(/exposeInMainWorld\(["']patchbayApi["']/)

    // Every local asset referenced by out/renderer/index.html must exist on disk
    const assetRefs = [
      ...rendererHtml.matchAll(/(?:src|href)=["'](\.\/[^"']+|\/assets\/[^"']+)["']/g)
    ].map((m) => m[1])
    expect(assetRefs.length).toBeGreaterThan(0)
    for (const ref of assetRefs) {
      const cleaned = ref.replace(/^\.?\//, '')
      const assetPath = path.join(repoRoot, 'out/renderer', cleaned)
      expect(fs.existsSync(assetPath), `Missing built renderer asset: ${ref}`).toBe(true)
    }
  })
})
