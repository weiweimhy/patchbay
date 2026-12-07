import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, shell } from 'electron'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { registerIpcBridge } from './ipc/registerIpc'
import { ShutdownCoordinator } from './lifecycle/ShutdownCoordinator'
import { installPluginSecurityGuard } from './plugins/PluginSecurityGuard'

let mainWindow: BrowserWindow | null = null
let core: PatchbayCore | null = null
let unregisterIpc: (() => void) | null = null
let disposePluginGuard: (() => void) | null = null
let idleTtlTimer: NodeJS.Timeout | null = null

function resolveWindowIconPath(): string | undefined {
  const candidates = [
    path.join(__dirname, '../../resources/icon.png'),
    path.join(app.getAppPath(), 'resources/icon.png')
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

function createMainWindow(): void {
  const iconPath = resolveWindowIconPath()
  const isWin = process.platform === 'win32'
  const isMac = process.platform === 'darwin'
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    title: 'Patchbay',
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor: '#0b0c0f',
    autoHideMenuBar: true,
    ...(isWin
      ? {
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: '#0b0c0f',
            symbolColor: '#8e929b',
            height: 38
          }
        }
      : isMac
        ? { titleBarStyle: 'hiddenInset' }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true
    }
  })

  if (isWin) {
    mainWindow.setMenuBarVisibility(false)
  }

  // Enforce hard sandbox isolation for all Global Plugin Dock <webview> guests
  disposePluginGuard = installPluginSecurityGuard(mainWindow.webContents, {
    authorizeAttachment: (partition, src) =>
      core
        ? core.plugins.authorizeWebviewAttachment(partition, src)
        : { allowed: false, reason: 'PatchbayCore 尚未初始化。' },
    authorizeNavigation: (currentUrl, targetUrl, partition) =>
      core
        ? core.plugins.authorizeGuestNavigation(currentUrl, targetUrl, partition)
        : { allowed: false, reason: 'PatchbayCore 尚未初始化。' },
    onExternalLink: (url) => {
      void shell.openExternal(url)
    }
  })

  // Prevent accidental external navigation on Markdown / file links
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(?:https?:\/\/|mailto:)/i.test(url) && !/[\u0000-\u001f\u007f]/.test(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
      try {
        if (new URL(url).origin === new URL(devUrl).origin) return
      } catch {
        // fall through to preventDefault
      }
    }
    event.preventDefault()
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('closed', () => {
    if (disposePluginGuard) {
      disposePluginGuard()
      disposePluginGuard = null
    }
    mainWindow = null
  })
}

async function shutdownCleanly(): Promise<void> {
  if (idleTtlTimer) {
    clearTimeout(idleTtlTimer)
    idleTtlTimer = null
  }
  if (unregisterIpc) {
    unregisterIpc()
    unregisterIpc = null
  }
  if (disposePluginGuard) {
    disposePluginGuard()
    disposePluginGuard = null
  }
  if (core) {
    const instance = core
    await instance.dispose()
    core = null
  }
}

function forceCleanupSync(): void {
  if (idleTtlTimer) {
    clearTimeout(idleTtlTimer)
    idleTtlTimer = null
  }
  if (unregisterIpc) {
    try {
      unregisterIpc()
    } catch {
      // ignore during forced exit
    }
    unregisterIpc = null
  }
  if (disposePluginGuard) {
    try {
      disposePluginGuard()
    } catch {
      // ignore during forced exit
    }
    disposePluginGuard = null
  }
  if (core) {
    const instance = core
    core = null
    instance.forceCleanupSync()
  }
}

const shutdownCoordinator = new ShutdownCoordinator({
  shutdownAsync: shutdownCleanly,
  forceCleanupSync,
  quitApp: () => app.quit(),
  exitProcess: (code) => app.exit(code),
  timeoutMs: 5000
})

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    } else if (BrowserWindow.getAllWindows().length === 0 && core) {
      createMainWindow()
    }
  })

  app.whenReady().then(() => {
    core = new PatchbayCore({
      gatewayStaticDir: path.join(__dirname, '../renderer'),
      appVersion: app.getVersion()
    })
    unregisterIpc = registerIpcBridge(core, () => mainWindow)
    createMainWindow()

    // Auto-start loopback-only gateway if explicitly enabled in settings (never blocks startup)
    if (core.getSettings().remoteGateway?.enabled) {
      void core.startGateway().catch(() => {
        // Failure is recorded in gateway.getStatus().lastError
      })
    }

    // Startup idle-time tiered TTL cleanup (never touches pinned/neverExpire or usage_records)
    idleTtlTimer = setTimeout(() => {
      try {
        core?.runTtlCleanup()
      } catch {
        // ignore non-critical background GC error
      }
    }, 8000)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow()
      }
    })
  })
}

app.on('before-quit', (event) => {
  shutdownCoordinator.handleBeforeQuit(event)
})

app.on('will-quit', (event) => {
  shutdownCoordinator.handleWillQuit(event)
})

process.on('SIGINT', () => {
  shutdownCoordinator.handleSignal()
})

process.on('SIGTERM', () => {
  shutdownCoordinator.handleSignal()
})

process.on('exit', () => {
  shutdownCoordinator.handleProcessExit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
