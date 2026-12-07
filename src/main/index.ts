import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, dialog, Menu, nativeImage, Notification, shell, Tray } from 'electron'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { IPC_DESKTOP_EVENT_CHANNEL, type DesktopHostEvent } from '@shared/ipc'
import { registerIpcBridge } from './ipc/registerIpc'
import { DesktopNotificationService } from './lifecycle/DesktopNotificationService'
import { ShutdownCoordinator } from './lifecycle/ShutdownCoordinator'
import {
  formatTrayStatusSummary,
  TrayAndCloseGuard,
  type TrayMenuItemSpec
} from './lifecycle/TrayAndCloseGuard'
import { installPluginSecurityGuard } from './plugins/PluginSecurityGuard'

let mainWindow: BrowserWindow | null = null
let core: PatchbayCore | null = null
let unregisterIpc: (() => void) | null = null
let disposePluginGuard: (() => void) | null = null
let idleTtlTimer: NodeJS.Timeout | null = null
let trayAndCloseGuard: TrayAndCloseGuard | null = null
let desktopNotificationService: DesktopNotificationService | null = null
let unsubMainSessionEvents: (() => void) | null = null
let unsubMainSettingsChanged: (() => void) | null = null

// Minimal 16x16 indigo PNG fallback when resources/icon.png is unavailable
const FALLBACK_TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAHUlEQVR42mP4z8DwHwyZGBgY/oMww6gG6GoYDAwAYu4DA1x9t5kAAAAASUVORK5CYII='

function createTrayNativeImage(): Electron.NativeImage {
  const iconPath = resolveWindowIconPath()
  if (iconPath) {
    const loaded = nativeImage.createFromPath(iconPath)
    if (!loaded.isEmpty()) {
      return process.platform === 'win32'
        ? loaded.resize({ width: 16, height: 16 })
        : loaded
    }
  }
  return nativeImage.createFromDataURL(FALLBACK_TRAY_ICON_DATA_URL)
}

function sendDesktopEvent(event: DesktopHostEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_DESKTOP_EVENT_CHANNEL, event)
  }
}

function showMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) mainWindow.show()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  } else if (BrowserWindow.getAllWindows().length === 0 && core) {
    createMainWindow()
  }
}

function hideMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide()
  }
}

function isAppFocused(): boolean {
  return BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()
  )
}

function buildElectronTrayMenu(template: TrayMenuItemSpec[]): Electron.Menu {
  return Menu.buildFromTemplate(
    template.map((item) => {
      if (item.type === 'separator') {
        return { type: 'separator' as const }
      }
      return {
        id: item.id,
        label: item.label,
        type: item.type,
        enabled: item.enabled,
        checked: item.checked,
        click: item.click
      }
    })
  )
}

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

  mainWindow.on('close', (event) => {
    trayAndCloseGuard?.handleWindowClose(event)
  })

  mainWindow.on('closed', () => {
    if (disposePluginGuard) {
      disposePluginGuard()
      disposePluginGuard = null
    }
    mainWindow = null
  })
}

function teardownDesktopLifecycle(): void {
  if (unsubMainSessionEvents) {
    try {
      unsubMainSessionEvents()
    } catch {
      // ignore
    }
    unsubMainSessionEvents = null
  }
  if (unsubMainSettingsChanged) {
    try {
      unsubMainSettingsChanged()
    } catch {
      // ignore
    }
    unsubMainSettingsChanged = null
  }
  if (desktopNotificationService) {
    try {
      desktopNotificationService.dispose()
    } catch {
      // ignore
    }
    desktopNotificationService = null
  }
  if (trayAndCloseGuard) {
    try {
      trayAndCloseGuard.dispose()
    } catch {
      // ignore
    }
    trayAndCloseGuard = null
  }
}

async function shutdownCleanly(): Promise<void> {
  if (idleTtlTimer) {
    clearTimeout(idleTtlTimer)
    idleTtlTimer = null
  }
  teardownDesktopLifecycle()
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
  teardownDesktopLifecycle()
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
    showMainWindow()
  })

  app.whenReady().then(() => {
    core = new PatchbayCore({
      gatewayStaticDir: path.join(__dirname, '../renderer'),
      appVersion: app.getVersion()
    })
    unregisterIpc = registerIpcBridge(core, () => mainWindow)

    trayAndCloseGuard = new TrayAndCloseGuard({
      hasActiveTasks: () => (core ? core.getActiveTaskSummary().totalActiveCount > 0 : false),
      getActiveTaskSummary: () =>
        core
          ? core.getActiveTaskSummary()
          : { runningCount: 0, waitingApprovalCount: 0, activeWorkflowCount: 0, totalActiveCount: 0 },
      getSettings: () => core!.getSettings(),
      updateSettings: (patch) => core!.updateSettings(patch),
      showClosePrompt: async (summary) => {
        const parentWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
        const statusLine = formatTrayStatusSummary(summary)
        const wfSuffix =
          summary.activeWorkflowCount > 0 ? ` · 活跃编排 ${summary.activeWorkflowCount}` : ''
        const opts: Electron.MessageBoxOptions = {
          type: 'question',
          title: '仍有运行中的任务',
          message: '关闭主窗口前，请选择处理方式',
          detail: `当前仍有活跃任务：${statusLine}${wfSuffix}。\n最小化到系统托盘可保持任务在后台继续执行；强制退出将终止全部子进程与终端。`,
          buttons: ['最小化到系统托盘', '强制停止任务并退出', '取消'],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
          checkboxLabel: '记住此次选择',
          checkboxChecked: false
        }
        const res = parentWin
          ? await dialog.showMessageBox(parentWin, opts)
          : await dialog.showMessageBox(opts)
        const action = res.response === 0 ? 'tray' : res.response === 1 ? 'quit' : 'cancel'
        return { action, remember: Boolean(res.checkboxChecked) }
      },
      hideMainWindow,
      showMainWindow,
      quitApp: () => app.quit(),
      isMainWindowHidden: () => Boolean(mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()),
      createTray: () => new Tray(createTrayNativeImage()),
      buildContextMenu: buildElectronTrayMenu
    })

    desktopNotificationService = new DesktopNotificationService({
      getSettings: () => core!.getSettings(),
      isAppFocused,
      getSessionContext: (sessionId) => {
        if (!core) return null
        const session = core.repo.getSession(sessionId)
        if (!session) return null
        const project = core.repo.getProject(session.projectId)
        return {
          sessionTitle: session.title,
          projectId: session.projectId,
          projectName: project?.name ?? null
        }
      },
      isNotificationSupported: () => Notification.isSupported(),
      createNotification: (options) =>
        new Notification({
          title: options.title,
          body: options.body,
          silent: options.silent
        }),
      onNotificationClicked: (payload) => {
        showMainWindow()
        sendDesktopEvent({
          type: 'notification.clicked',
          sessionId: payload.sessionId,
          projectId: payload.projectId,
          kind: payload.kind
        })
      },
      onPlaySound: (payload) => {
        sendDesktopEvent({
          type: 'notification.sound',
          sessionId: payload.sessionId,
          kind: payload.kind
        })
      }
    })

    trayAndCloseGuard.syncWithSettings()

    unsubMainSessionEvents = core.subscribeSessionEvents((envelope) => {
      desktopNotificationService?.handleEnvelope(envelope)
      const type = envelope.event.type
      if (
        type === 'turn.started' ||
        type === 'turn.completed' ||
        type === 'approval.request' ||
        type === 'approval.resolved' ||
        type === 'workflow.updated' ||
        type === 'error'
      ) {
        trayAndCloseGuard?.refreshTrayMenu()
      }
    })

    unsubMainSettingsChanged = core.subscribeSettingsChanged(() => {
      trayAndCloseGuard?.syncWithSettings()
    })

    createMainWindow()

    // Auto-start loopback-only gateway if explicitly enabled in settings (never blocks startup)
    if (core.getSettings().remoteGateway?.enabled) {
      void core.startGateway().catch(() => {
        // Failure is recorded in gateway.getStatus().lastError
      })
    }

    // Startup idle-time tiered TTL cleanup & automatic rotating backup patrol
    idleTtlTimer = setTimeout(() => {
      try {
        core?.runTtlCleanup()
      } catch {
        // ignore non-critical background GC error
      }
      try {
        core?.startBackupMaintenance()
      } catch {
        // ignore non-critical background backup patrol error
      }
    }, 8000)

    app.on('activate', () => {
      showMainWindow()
    })
  })
}

app.on('before-quit', (event) => {
  trayAndCloseGuard?.markQuitting()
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
