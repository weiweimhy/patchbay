import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerSaveBlocker, safeStorage, session, shell, Tray } from 'electron'
import { createPatchbayPaths } from '@core/paths'
import { detectAppInstallEnvironment } from '@core/services/AppUpdateInstallerService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  IPC_APP_CLOSE_REQUEST_CHANNEL,
  IPC_APP_CLOSE_RESPONSE_CHANNEL,
  IPC_DESKTOP_EVENT_CHANNEL,
  type AppCloseGuardResponse,
  type DesktopHostEvent
} from '@shared/ipc'
import type { AppUpdateInstallOptions, AppUpdateInstallResult, ColorMode, OpenDetachedWindowInput, OpenDetachedWindowResult } from '@shared/types'
import { buildWindowLaunchQuery, buildWindowLaunchUrl } from '@shared/windowParams'
import { registerIpcBridge } from './ipc/registerIpc'
import { createAppUpdateInstallCoordinator } from './lifecycle/AppUpdateLauncher'
import { createElectronUpdateDownloadFetch } from './lifecycle/ElectronUpdateFetch'
import { DesktopNotificationService } from './lifecycle/DesktopNotificationService'
import { DiagnosticLogger, formatDiagnosticError } from './lifecycle/DiagnosticLogger'
import { PowerAwakeGuard } from './lifecycle/PowerAwakeGuard'
import { RendererCloseCoordinator } from './lifecycle/RendererCloseCoordinator'
import { ShutdownCoordinator } from './lifecycle/ShutdownCoordinator'
import {
  formatTrayStatusSummary,
  TrayAndCloseGuard,
  type TrayMenuItemSpec
} from './lifecycle/TrayAndCloseGuard'
import {
  LoginItemService,
  shouldStartHiddenToTray
} from './lifecycle/LoginItemService'
import {
  APP_DISPLAY_NAME,
  cleanupStaleElectronStartMenuShortcut,
  ensureWindowsToastIdentity,
  materializeNotificationIcon,
  WINDOWS_APP_USER_MODEL_ID
} from './lifecycle/WindowsAppIdentity'
import { installPluginSecurityGuard } from './plugins/PluginSecurityGuard'
import {
  installDefaultSessionPermissionGuards,
  installMainProcessErrorGuards,
  installProductionRendererCsp,
  isSafeWindowOpenUrl
} from './security/mainSecurityHelpers'
import { WindowRegistry } from './windows/WindowRegistry'

// Bind desktop brand identity & Windows AUMID before window/notification creation
// while keeping existing userData directory unchanged across platforms.
const initialUserDataDir = app.getPath('userData')
app.setName(APP_DISPLAY_NAME)
if (app.getPath('userData') !== initialUserDataDir) {
  app.setPath('userData', initialUserDataDir)
}
if (process.platform === 'win32') {
  app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)
}

const MAX_SECONDARY_WINDOWS = 8

const windowRegistry = new WindowRegistry<BrowserWindow>()
let mainWindow: BrowserWindow | null = null
let core: PatchbayCore | null = null
let unregisterIpc: (() => void) | null = null
let idleTtlTimer: NodeJS.Timeout | null = null
let trayAndCloseGuard: TrayAndCloseGuard | null = null
let rendererCloseCoordinator: RendererCloseCoordinator | null = null
let handleAppCloseResponseIpc:
  | ((event: Electron.IpcMainEvent, response: AppCloseGuardResponse) => void)
  | null = null
let powerAwakeGuard: PowerAwakeGuard | null = null
let loginItemService: LoginItemService | null = null
let desktopNotificationService: DesktopNotificationService | null = null
let diagnosticLogger: DiagnosticLogger | null = null
let unsubMainSessionEvents: (() => void) | null = null
let unsubMainSettingsChanged: (() => void) | null = null
let unsubMainGatewayStatus: (() => void) | null = null
let unsubMainRemoteSecurity: (() => void) | null = null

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
  windowRegistry.sendToPrimary(IPC_DESKTOP_EVENT_CHANNEL, event)
}

function showMainWindow(): void {
  const primary = windowRegistry.getPrimaryWindow()
  if (primary && !primary.isDestroyed()) {
    if (!primary.isVisible()) primary.show()
    if (primary.isMinimized()) primary.restore()
    primary.focus()
  } else if (BrowserWindow.getAllWindows().length === 0 && core) {
    createMainWindow()
  }
}

function hideMainWindow(): void {
  const primary = windowRegistry.getPrimaryWindow()
  if (primary && !primary.isDestroyed()) {
    primary.hide()
  }
}

function createNotificationIcon(iconPath: string | undefined): Electron.NativeImage | string | undefined {
  if (!iconPath) return undefined
  if (process.platform === 'win32') {
    return iconPath
  }
  const loaded = nativeImage.createFromPath(iconPath)
  return loaded.isEmpty() ? undefined : loaded
}

function isAppFocused(): boolean {
  return windowRegistry.isAnyWindowFocused()
}

function isSessionFocused(sessionId: string): boolean {
  return windowRegistry.isSessionFocused(sessionId)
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

function resolveResourceAssetPath(filename: string): string | undefined {
  const candidates = [
    path.join(__dirname, '../../resources', filename),
    path.join(app.getAppPath(), 'resources', filename)
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

function resolveNotificationIconSourcePath(): string | undefined {
  return resolveResourceAssetPath('icon.png')
}

function resolveWindowIconPath(): string | undefined {
  if (process.platform === 'win32') {
    const icoPath = resolveResourceAssetPath('icon.ico')
    if (icoPath) {
      if (icoPath.toLowerCase().includes('.asar')) {
        return (
          materializeNotificationIcon(
            icoPath,
            path.join(app.getPath('appData'), 'patchbay', 'app-icon.ico')
          ) ?? icoPath
        )
      }
      return icoPath
    }
  }
  return resolveResourceAssetPath('icon.png')
}

function cleanupOwnedElectronShortcut(): void {
  if (process.platform !== 'win32') return
  cleanupStaleElectronStartMenuShortcut({
    appDataDir: app.getPath('appData'),
    appUserModelId: WINDOWS_APP_USER_MODEL_ID,
    readShortcutLink: (shortcutPath) => shell.readShortcutLink(shortcutPath)
  })
}

function attachWindowSecurity(win: BrowserWindow): () => void {
  // Enforce hard sandbox isolation for all Global Plugin Dock <webview> guests in every window
  const disposeGuard = installPluginSecurityGuard(win.webContents, {
    authorizeAttachment: (partition, src) =>
      core
        ? core.plugins.authorizeWebviewAttachment(partition, src)
        : { allowed: false, reason: 'PatchbayCore 尚未初始化。' },
    authorizeNavigation: (currentUrl, targetUrl, partition) =>
      core
        ? core.plugins.authorizeGuestNavigation(currentUrl, targetUrl, partition)
        : { allowed: false, reason: 'PatchbayCore 尚未初始化。' },
    resolvePartitionSession: (partition) => session.fromPartition(partition),
    onExternalLink: (url) => {
      void shell.openExternal(url)
    }
  })

  // Prevent accidental external navigation on Markdown / file links
  win.webContents.setWindowOpenHandler(({ url }) => {
    const safeUrl = isSafeWindowOpenUrl(url)
    if (safeUrl) {
      void shell.openExternal(safeUrl)
    }
    return { action: 'deny' }
  })

  const preventUnauthorizedHostNavigation = (event: Electron.Event, url: string): void => {
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
      try {
        if (new URL(url).origin === new URL(devUrl).origin) return
      } catch {
        // fall through to preventDefault
      }
    }
    event.preventDefault()
  }

  win.webContents.on('will-navigate', preventUnauthorizedHostNavigation)
  win.webContents.on('will-redirect', preventUnauthorizedHostNavigation)

  // Keep DevTools accessible in dev mode after removing Electron's default Windows/Linux menu accelerators
  if (process.platform !== 'darwin' && !app.isPackaged) {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const isF12 = input.key === 'F12' && !input.control && !input.alt && !input.meta
      const isDevToolsChord =
        input.control && input.shift && !input.alt && !input.meta && input.key.toLowerCase() === 'i'
      if (isF12 || isDevToolsChord) {
        event.preventDefault()
        if (win.webContents.isDevToolsOpened()) {
          win.webContents.closeDevTools()
        } else {
          win.webContents.openDevTools({ mode: 'detach' })
        }
      }
    })
  }

  return disposeGuard
}

function resolveWindowChromePalette(colorMode?: ColorMode): {
  backgroundColor: string
  symbolColor: string
} {
  const effectiveLight =
    colorMode === 'light' || (colorMode === 'system' && !nativeTheme.shouldUseDarkColors)
  return effectiveLight
    ? { backgroundColor: '#f4f6f9', symbolColor: '#334155' }
    : { backgroundColor: '#0b0c0f', symbolColor: '#8e929b' }
}

function syncNativeWindowTheme(colorMode?: ColorMode): void {
  const mode: ColorMode = colorMode ?? 'dark'
  if (nativeTheme.themeSource !== mode) {
    nativeTheme.themeSource = mode
  }
  const palette = resolveWindowChromePalette(mode)
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.setBackgroundColor(palette.backgroundColor)
    } catch {
      // ignore unsupported window state
    }
    if (process.platform === 'win32' && typeof win.setTitleBarOverlay === 'function') {
      try {
        win.setTitleBarOverlay({
          color: palette.backgroundColor,
          symbolColor: palette.symbolColor,
          height: 38
        })
      } catch {
        // ignore if window does not use titleBarOverlay
      }
    }
  }
}

function buildWindowChromeOptions(opts: {
  width: number
  height: number
  minWidth: number
  minHeight: number
  title: string
  webviewTag: boolean
}): Electron.BrowserWindowConstructorOptions {
  const iconPath = resolveWindowIconPath()
  const isWin = process.platform === 'win32'
  const isMac = process.platform === 'darwin'
  const palette = resolveWindowChromePalette(core?.getSettings().appearance?.colorMode)
  return {
    width: opts.width,
    height: opts.height,
    minWidth: opts.minWidth,
    minHeight: opts.minHeight,
    title: opts.title,
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor: palette.backgroundColor,
    autoHideMenuBar: true,
    ...(isWin
      ? {
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: palette.backgroundColor,
            symbolColor: palette.symbolColor,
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
      sandbox: true,
      webviewTag: opts.webviewTag
    }
  }
}

function attachWindowDiagnostics(win: BrowserWindow, role: string): void {
  let unresponsiveAt: number | null = null
  win.on('unresponsive', () => {
    unresponsiveAt = Date.now()
    diagnosticLogger?.logWithSnapshot('WARN', 'window.unresponsive', {
      windowId: win.id,
      role
    })
  })
  win.on('responsive', () => {
    const durationMs = unresponsiveAt !== null ? Date.now() - unresponsiveAt : undefined
    unresponsiveAt = null
    diagnosticLogger?.logWithSnapshot('INFO', 'window.responsive', {
      windowId: win.id,
      role,
      ...(durationMs !== undefined ? { durationMs } : {})
    })
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    if (role === 'primary') {
      rendererCloseCoordinator?.handlePrimaryWindowLost()
    }
    diagnosticLogger?.logWithSnapshot('ERROR', 'renderer.gone', {
      windowId: win.id,
      role,
      reason: details.reason,
      exitCode: details.exitCode
    })
  })
}

function createMainWindow(options?: { startHidden?: boolean }): void {
  const isWin = process.platform === 'win32'
  mainWindow = new BrowserWindow({
    ...buildWindowChromeOptions({
      width: 1480,
      height: 920,
      minWidth: 1080,
      minHeight: 680,
      title: 'Patchbay',
      webviewTag: true
    }),
    show: !options?.startHidden
  })

  if (isWin) {
    mainWindow.setMenuBarVisibility(false)
  }

  const disposeGuard = attachWindowSecurity(mainWindow)
  attachWindowDiagnostics(mainWindow, 'primary')
  windowRegistry.registerPrimary(mainWindow, disposeGuard)

  if (process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (trayAndCloseGuard?.getIsQuitting()) {
      event.preventDefault()
    }
  })

  mainWindow.on('close', (event) => {
    void Promise.resolve(trayAndCloseGuard?.handleWindowClose(event)).catch((err) => {
      console.error('[patchbay] window close handler failed:', err)
    })
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    rendererCloseCoordinator?.handlePrimaryWindowLost()
    windowRegistry.destroyAllSecondaryWindows()
  })
}

function openDetachedWindow(input: OpenDetachedWindowInput): OpenDetachedWindowResult {
  if (!core) {
    throw new Error('PatchbayCore 尚未初始化')
  }
  const project = core.repo.getProject(input.projectId)
  if (!project) {
    throw new Error(`未找到指定项目：${input.projectId}`)
  }

  const existing = windowRegistry.findSecondaryMatch({
    role: input.role,
    projectId: input.projectId,
    sessionId: input.sessionId ?? null,
    tab: input.tab ?? null,
    relPath: input.relPath ?? null
  })
  if (existing && !existing.window.isDestroyed()) {
    if (!existing.window.isVisible()) existing.window.show()
    if (existing.window.isMinimized()) existing.window.restore()
    existing.window.focus()
    return {
      windowId: existing.id,
      role: input.role,
      projectId: input.projectId,
      reused: true
    }
  }

  if (windowRegistry.getSecondaryCount() >= MAX_SECONDARY_WINDOWS) {
    throw new Error(`已达到独立窗口数量上限（最多 ${MAX_SECONDARY_WINDOWS} 个辅窗），请先关闭部分窗口`)
  }

  const isWin = process.platform === 'win32'
  const isWorkbench = input.role === 'workbench'
  const secondaryWin = new BrowserWindow(
    buildWindowChromeOptions({
      width: isWorkbench ? 1160 : 1400,
      height: isWorkbench ? 820 : 880,
      minWidth: isWorkbench ? 720 : 1080,
      minHeight: isWorkbench ? 520 : 680,
      title: isWorkbench ? `Patchbay · 独立审阅 — ${project.name}` : `Patchbay — ${project.name}`,
      webviewTag: !isWorkbench
    })
  )

  if (isWin) {
    secondaryWin.setMenuBarVisibility(false)
  }

  const disposeGuard = attachWindowSecurity(secondaryWin)
  attachWindowDiagnostics(secondaryWin, input.role)
  windowRegistry.registerSecondary(secondaryWin, {
    role: input.role,
    projectId: input.projectId,
    sessionId: input.sessionId ?? null,
    tab: input.tab ?? null,
    relPath: input.relPath ?? null,
    disposeGuard
  })

  const query = buildWindowLaunchQuery(input)
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void secondaryWin.loadURL(buildWindowLaunchUrl(devUrl, input))
  } else {
    void secondaryWin.loadFile(path.join(__dirname, '../renderer/index.html'), { query })
  }

  return {
    windowId: secondaryWin.id,
    role: input.role,
    projectId: input.projectId,
    reused: false
  }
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
  if (unsubMainGatewayStatus) {
    try {
      unsubMainGatewayStatus()
    } catch {
      // ignore
    }
    unsubMainGatewayStatus = null
  }
  if (unsubMainRemoteSecurity) {
    try {
      unsubMainRemoteSecurity()
    } catch {
      // ignore
    }
    unsubMainRemoteSecurity = null
  }
  if (powerAwakeGuard) {
    try {
      powerAwakeGuard.dispose()
    } catch {
      // ignore
    }
    powerAwakeGuard = null
  }
  if (diagnosticLogger) {
    diagnosticLogger.info('app.shutdown')
    diagnosticLogger.dispose()
    diagnosticLogger = null
  }
  core?.setPowerAwakeStateProvider(null)
  if (desktopNotificationService) {
    try {
      desktopNotificationService.dispose()
    } catch {
      // ignore
    }
    desktopNotificationService = null
  }
  if (handleAppCloseResponseIpc) {
    try {
      ipcMain.removeListener(IPC_APP_CLOSE_RESPONSE_CHANNEL, handleAppCloseResponseIpc)
    } catch {
      // ignore
    }
    handleAppCloseResponseIpc = null
  }
  if (rendererCloseCoordinator) {
    try {
      rendererCloseCoordinator.dispose()
    } catch {
      // ignore
    }
    rendererCloseCoordinator = null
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
  windowRegistry.destroyAllSecondaryWindows()
  windowRegistry.disposeAllGuards()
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
  try {
    windowRegistry.destroyAllSecondaryWindows()
    windowRegistry.disposeAllGuards()
  } catch {
    // ignore during forced exit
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

const mainProcessErrorGuard = installMainProcessErrorGuards({
  cleanupSync: () => shutdownCoordinator.handleProcessExit(),
  exitProcess: (code) => app.exit(code),
  showErrorBox: (title, content) => dialog.showErrorBox(title, content)
})

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })

  app.whenReady()
    .then(async () => {
      installProductionRendererCsp(
        session.defaultSession,
        Boolean(process.env['ELECTRON_RENDERER_URL'])
      )
      installDefaultSessionPermissionGuards(session.defaultSession, {
        onDenied: (permission, kind) => {
          diagnosticLogger?.logWithSnapshot('WARN', 'security.permission.denied', {
            permission,
            kind
          })
        }
      })

      const defaultPaths = createPatchbayPaths()
      diagnosticLogger = new DiagnosticLogger({
        logsDir: defaultPaths.logsDir,
        getSnapshot: () => ({
          windows: BrowserWindow.getAllWindows().length,
          ...(core ? core.getRuntimeDiagnostics() : {})
        })
      })

      const lanTlsSecretStorage = safeStorage.isEncryptionAvailable()
        ? {
            encrypt: (plain: string) => safeStorage.encryptString(plain),
            decrypt: (cipher: Buffer) => safeStorage.decryptString(cipher)
          }
        : undefined
      core = new PatchbayCore({
        gatewayStaticDir: path.join(__dirname, '../renderer'),
        appVersion: app.getVersion(),
        appInstallEnvironment: detectAppInstallEnvironment({
          platform: process.platform,
          isPackaged: app.isPackaged,
          execPath: process.execPath,
          portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE ?? null
        }),
        appUpdateFetchFn: (url, init) => net.fetch(url, init),
        appUpdateDownloadFetchFn: createElectronUpdateDownloadFetch((opts) => net.request(opts)),
        diagnosticLogger,
        lanTlsSecretStorage
      })

      diagnosticLogger.startEventLoopMonitor()
      diagnosticLogger.logWithSnapshot('INFO', 'app.ready', {
        version: app.getVersion(),
        platform: process.platform
      })
    app.on('child-process-gone', (_event, details) => {
      diagnosticLogger?.logWithSnapshot('ERROR', 'child-process.gone', {
        type: details.type,
        reason: details.reason,
        exitCode: details.exitCode,
        serviceName: details.serviceName ?? null
      })
    })
    const installDownloadedAppUpdate = createAppUpdateInstallCoordinator({
      getVerifiedInstallPayload: () => {
        if (!core) {
          throw new Error('PatchbayCore 尚未初始化')
        }
        return {
          ...core.appUpdates.getVerifiedInstallPayload(),
          logPath: path.join(defaultPaths.logsDir, 'updater.log')
        }
      },
      verifyInstallPayloadIntegrity: (payload) => {
        if (!core) {
          return Promise.reject(new Error('PatchbayCore 尚未初始化'))
        }
        return core.appUpdates.verifyInstallPayloadIntegrity(payload)
      },
      markInstalling: () => {
        core?.appUpdates.markInstalling()
      },
      restoreReadyAfterInstallAbort: (errorMessage) => {
        core?.appUpdates.restoreReadyAfterInstallAbort(errorMessage)
      },
      getActiveTaskSummary: () =>
        core
          ? core.getActiveTaskSummary()
          : { runningCount: 0, waitingApprovalCount: 0, totalActiveCount: 0 },
      confirmActiveTasks: async (summary) => {
        const parentWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
        const statusLine = formatTrayStatusSummary(summary)
        const opts: Electron.MessageBoxOptions = {
          type: 'warning',
          title: '确认退出并安装更新',
          message: '当前仍有活跃任务正在运行',
          detail: `检测到未完成任务（${statusLine}）。继续安装更新将立即退出 Patchbay 并中止运行中的任务与终端，随后自动升级并重启。`,
          buttons: ['强制退出并更新', '稍后更新'],
          defaultId: 1,
          cancelId: 1,
          noLink: true
        }
        const res = parentWin
          ? await dialog.showMessageBox(parentWin, opts)
          : await dialog.showMessageBox(opts)
        return res.response === 0
      },
      confirmRendererClose: () =>
        rendererCloseCoordinator
          ? rendererCloseCoordinator.confirmClose()
          : Promise.resolve('allow'),
      requestSafeQuit: () => {
        if (trayAndCloseGuard) {
          trayAndCloseGuard.requestSafeQuit()
        } else {
          app.quit()
        }
      },
      onLaunched: (info) => {
        diagnosticLogger?.info('app-update.install.launched', info)
      },
      onFailed: (err) => {
        diagnosticLogger?.warn('app-update.install.failed', formatDiagnosticError(err))
      }
    })

    const runInstallDownloadedAppUpdate = (
      options?: AppUpdateInstallOptions
    ): Promise<AppUpdateInstallResult> => installDownloadedAppUpdate(options)

    unregisterIpc = registerIpcBridge(core, windowRegistry, {
      openDetachedWindow,
      focusPrimaryWindow: showMainWindow,
      installDownloadedAppUpdate: runInstallDownloadedAppUpdate
    })

    powerAwakeGuard = new PowerAwakeGuard({
      blocker: powerSaveBlocker,
      getSettings: () => core!.getSettings(),
      isGatewayRunning: () => Boolean(core?.getGatewayStatus().running),
      onStateChanged: () => {
        trayAndCloseGuard?.refreshTrayMenu()
      }
    })
    core.setPowerAwakeStateProvider(() => powerAwakeGuard?.isActive() ?? false)

    rendererCloseCoordinator = new RendererCloseCoordinator({
      sendCloseRequest: (request) => {
        const primary = windowRegistry.getPrimaryWindow()
        if (!primary || primary.isDestroyed() || primary.webContents.isDestroyed()) {
          return false
        }
        primary.webContents.send(IPC_APP_CLOSE_REQUEST_CHANNEL, request)
        return true
      },
      revealPrimaryWindow: showMainWindow,
      ackTimeoutMs: 2000
    })

    handleAppCloseResponseIpc = (event, response) => {
      const primary = windowRegistry.getPrimaryWindow()
      if (!primary || event.sender !== primary.webContents) {
        return
      }
      rendererCloseCoordinator?.handleRendererResponse(response)
    }
    ipcMain.on(IPC_APP_CLOSE_RESPONSE_CHANNEL, handleAppCloseResponseIpc)

    trayAndCloseGuard = new TrayAndCloseGuard({
      hasActiveTasks: () => (core ? core.getActiveTaskSummary().totalActiveCount > 0 : false),
      getActiveTaskSummary: () =>
        core
          ? core.getActiveTaskSummary()
          : { runningCount: 0, waitingApprovalCount: 0, totalActiveCount: 0 },
      getSettings: () => core!.getSettings(),
      updateSettings: (patch) => core!.updateSettings(patch),
      isGatewayRunning: () => Boolean(core?.getGatewayStatus().running),
      getGatewayActiveConnections: () => core?.getGatewayStatus().activeConnections ?? 0,
      isKeepAwakeActive: () => powerAwakeGuard?.isActive() ?? false,
      confirmRendererClose: () =>
        rendererCloseCoordinator ? rendererCloseCoordinator.confirmClose() : Promise.resolve('allow'),
      showClosePrompt: async (summary) => {
        const parentWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
        const statusLine = formatTrayStatusSummary(summary)
        const opts: Electron.MessageBoxOptions = {
          type: 'question',
          title: '仍有运行中的任务',
          message: '关闭主窗口前，请选择处理方式',
          detail: `当前仍有活跃任务：${statusLine}。\n最小化到系统托盘可保持任务在后台继续执行；强制退出将终止全部子进程与终端。`,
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

    cleanupOwnedElectronShortcut()

    const toastIdentity = await ensureWindowsToastIdentity({
      appUserModelId: WINDOWS_APP_USER_MODEL_ID,
      displayName: APP_DISPLAY_NAME,
      sourceIconPath: resolveNotificationIconSourcePath(),
      targetIconPath: path.join(app.getPath('appData'), 'patchbay', 'app-icon.png')
    })
    const notificationIcon = createNotificationIcon(toastIdentity.iconPath)

    desktopNotificationService = new DesktopNotificationService({
      getSettings: () => core!.getSettings(),
      isAppFocused,
      isSessionFocused,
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
      createNotification: (options) => {
        const instance = new Notification({
          ...(options.id ? { id: options.id } : {}),
          title: options.title,
          body: options.body,
          silent: options.silent,
          ...(notificationIcon ? { icon: notificationIcon } : {})
        })
        if (process.platform === 'win32' && !app.isPackaged) {
          setTimeout(() => {
            cleanupOwnedElectronShortcut()
          }, 1500)
        }
        return instance
      },
      onNotificationClicked: (payload) => {
        showMainWindow()
        sendDesktopEvent({
          type: 'notification.clicked',
          sessionId: payload.sessionId,
          projectId: payload.projectId,
          kind: payload.kind
        })
      },
      onSecurityNotificationClicked: (event) => {
        showMainWindow()
        sendDesktopEvent({
          type: 'security.notification.clicked',
          deviceId: event.deviceId,
          kind: event.kind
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

    loginItemService = new LoginItemService({
      isPackaged: app.isPackaged,
      platform: process.platform,
      setLoginItemSettings: (payload) => app.setLoginItemSettings(payload),
      onError: (err) => {
        diagnosticLogger?.warn('main.login-item.sync-error', formatDiagnosticError(err))
      }
    })

    trayAndCloseGuard.syncWithSettings()
    powerAwakeGuard.sync()
    loginItemService.sync(core.getSettings().desktop)

    unsubMainSessionEvents = core.subscribeSessionEvents((envelope) => {
      desktopNotificationService?.handleEnvelope(envelope)
      const type = envelope.event.type
      if (
        type === 'turn.started' ||
        type === 'turn.completed' ||
        type === 'approval.request' ||
        type === 'approval.resolved' ||
        type === 'error'
      ) {
        trayAndCloseGuard?.refreshTrayMenu()
      }
    })

    unsubMainSettingsChanged = core.subscribeSettingsChanged(() => {
      powerAwakeGuard?.sync()
      trayAndCloseGuard?.syncWithSettings()
      loginItemService?.sync(core?.getSettings().desktop)
      syncNativeWindowTheme(core?.getSettings().appearance?.colorMode)
    })

    nativeTheme.on('updated', () => {
      if (core?.getSettings().appearance?.colorMode === 'system') {
        syncNativeWindowTheme('system')
      }
    })
    syncNativeWindowTheme(core.getSettings().appearance?.colorMode)

    unsubMainGatewayStatus = core.subscribeGatewayStatusChanged(() => {
      powerAwakeGuard?.sync()
      trayAndCloseGuard?.refreshTrayMenu()
    })

    unsubMainRemoteSecurity = core.subscribeRemoteSecurityEvents((event) => {
      desktopNotificationService?.handleRemoteSecurityEvent(event)
    })

    if (process.platform !== 'darwin') {
      // Remove Electron's default Windows/Linux application menu so its hidden accelerators
      // (Ctrl+W, Ctrl+R, Ctrl+Shift+R, Ctrl+=/-/0) never hijack terminal shell chords or custom tab shortcuts.
      Menu.setApplicationMenu(null)
    }

    const startHidden = shouldStartHiddenToTray(process.argv, core.getSettings().desktop)
    createMainWindow({ startHidden })
    if (startHidden) {
      trayAndCloseGuard.markStartedHiddenToTray()
    }

    // Idle-time background FTS5 full-text search index reconciliation (2s initial delay, yields when busy)
    core.sessionSearch.scheduleBackgroundReconcile()

    // Auto-start loopback-only gateway if explicitly enabled in settings (never blocks startup)
    if (core.getSettings().remoteGateway?.enabled) {
      void core.startGateway().catch((err) => {
        diagnosticLogger?.warn('main.gateway-autostart.error', formatDiagnosticError(err))
        console.warn('[Patchbay] Failed to auto-start remote gateway:', err)
      })
    }

    // Startup idle-time tiered TTL cleanup & automatic rotating backup patrol
    idleTtlTimer = setTimeout(() => {
      if (core) {
        void core.runTtlCleanup().catch((err) => {
          diagnosticLogger?.debugThrottled(
            'main.idle-ttl.error',
            formatDiagnosticError(err),
            'main.idle-ttl.error'
          )
        })
      }
      try {
        core?.appUpdates.cleanupStaleUpdates()
      } catch (err) {
        diagnosticLogger?.debugThrottled(
          'main.update-cleanup.error',
          formatDiagnosticError(err),
          'main.update-cleanup.error'
        )
      }
      try {
        core?.startBackupMaintenance()
      } catch (err) {
        diagnosticLogger?.debugThrottled(
          'main.backup-patrol.error',
          formatDiagnosticError(err),
          'main.backup-patrol.error'
        )
      }
    }, 8000)

    app.on('activate', () => {
      showMainWindow()
    })
  })
    .catch((err) => {
      mainProcessErrorGuard.handleStartupFailure(err)
    })
}

app.on('before-quit', (event) => {
  if (trayAndCloseGuard && !trayAndCloseGuard.handleBeforeQuit(event)) {
    return
  }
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
