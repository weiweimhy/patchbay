import crypto from 'node:crypto'
import WebSocket from 'ws'
import { normalizeGatewayBaseUrl, requireSecureGateway } from '@shared/gatewayUrl'
import { REMOTE_SOCKET_EVENT, type RemoteSocketEvent } from '@shared/ipc'
import { applyPinnedSkillToPrompt } from '@shared/pinnedSkill'
import fs from 'node:fs'
import { BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, shell } from 'electron'
import {
  IPC_DESKTOP_EVENT_CHANNEL,
  IPC_INVOKE_CHANNEL,
  IPC_SESSION_EVENT_CHANNEL,
  IPC_TERMINAL_EVENT_CHANNEL,
  IPC_WINDOW_ACTIVE_SESSION_CHANNEL,
  type DesktopHostEvent,
  type IpcInvokePayload,
  type IpcInvokeResponse
} from '@shared/ipc'
import { formatDiagnosticZipFileName } from '@core/diagnostics/DiagnosticBundleService'
import { parseExternalLocalFileHref, parseLiteralLocalFilePath } from '@core/files/FileTreeService'
import {
  getSessionMessagesAsync,
  getWorkspaceAsync,
  listSessionDiffsAsync,
  searchSessionMessagesAsync
} from '@core/services/coreAsyncDispatch'
import type { PatchbayCore } from '@core/services/PatchbayCore'
import {
  normalizeSafeExternalHttpUrl,
  resolveLocalOpenTargetDecision
} from '../security/mainSecurityHelpers'
import type {
  AppUpdateInstallOptions,
  AppUpdateInstallResult,
  DiagnosticZipExportOptions,
  DiagnosticZipExportResult,
  DiffReviewDispatchInput,
  DiffReviewDispatchResult,
  MarkdownExportOptions,
  OpenDetachedWindowInput,
  OpenDetachedWindowResult,
  RestoreBackupSource,
  UsageAnalyticsQuery,
  UsageExportFormat,
  WriteProjectFileResult
} from '@shared/types'

const ALLOWED_CORE_METHOD_LIST = [
  'probeEnvironment',
  'runDoctorDiagnostics',
  'getAppUpdateStatus',
  'checkAppUpdates',
  'checkCliUpdates',
  'listEngineModels',
  'getComposerCatalog',
  'getSettings',
  'updateSettings',
  'getWorkspace',
  'createProjectGroup',
  'updateProjectGroup',
  'deleteProjectGroup',
  'reorderProjectGroups',
  'createProject',
  'updateProject',
  'relocateProject',
  'deleteProject',
  'reorderProjects',
  'listWorktrees',
  'createWorktree',
  'removeWorktree',
  'pruneWorktrees',
  'createSessionGroup',
  'updateSessionGroup',
  'deleteSessionGroup',
  'reorderSessionGroups',
  'createSession',
  'updateSession',
  'switchEmptySessionEngine',
  'reorderSessions',
  'batchSessions',
  'deleteSession',
  'getSessionMessages',
  'searchSessionMessages',
  'getSearchIndexStatus',
  'rebuildSearchIndex',
  'setMessageFeedback',
  'getSessionRuntime',
  'getSessionUsageSummary',
  'listUsageRecords',
  'sendPrompt',
  'steerSession',
  'setSessionMode',
  'respondApproval',
  'respondUserInput',
  'listSessionApprovalRules',
  'addApprovalRule',
  'removeApprovalRule',
  'abortTurn',
  'forceStopSession',
  'resetTurnWatchdog',
  'resumeSession',
  'triggerCompact',
  'stageImageAttachment',
  'readSessionAttachment',
  'replaySessionEvents',
  'listDirectory',
  'readProjectFile',
  'writeProjectFile',
  'searchProjectFiles',
  'resolveWorkspaceLink',
  'readExternalFile',
  'listSessionDiffs',
  'getFileDiff',
  'captureBaseline',
  'acceptDiffHunk',
  'revertDiffHunk',
  'acceptAllDiff',
  'revertAllDiff',
  'undoDiffAction',
  'revertVcsDiffHunk',
  'revertAllVcsDiff',
  'undoVcsDiffAction',
  'getVcsKind',
  'getVcsBranch',
  'getVcsStatus',
  'getVcsLog',
  'getVcsCommitDiff',
  'getVcsBlame',
  'vcsRevertFiles',
  'vcsRestoreTrash',
  'vcsCommit',
  'listTerminals',
  'createTerminal',
  'writeTerminal',
  'resizeTerminal',
  'closeTerminal',
  'getCacheStats',
  'runTtlCleanup',
  'getBackupStatus',
  'listBackups',
  'createBackupNow',
  'scanCliHistory',
  'importCliHistory',
  'listSessionHandoffs',
  'readSessionHandoff',
  'prepareEngineSwitchHandoff',
  'switchSessionEngine',
  'forkSessionFromMessage',
  'getSessionLineage',
  'getSessionSubagents',
  'getOrchestrationTree',
  'listActiveOrchestrationTrees',
  'abortOrchestrationSubtree',
  'listRunbooks',
  'saveRunbook',
  'deleteRunbook',
  'listRunbookRuns',
  'getRunbookRun',
  'startRunbookRun',
  'cancelRunbookRun',
  'listGlobalPlugins',
  'createGlobalPlugin',
  'updateGlobalPlugin',
  'deleteGlobalPlugin',
  'reorderGlobalPlugins',
  'getPluginRuntimeStates',
  'setPluginRuntimeStatus',
  'getUsageReport',
  'scanLocalGlobalUsage',
  'getEngineQuotas',
  'getEngineAuthStatus',
  'startEngineLogin',
  'getEngineLoginAttempt',
  'submitEngineLoginCode',
  'cancelEngineLogin',
  'logoutEngine',
  'reloadEngineRuntime',
  'listExternalIdePresets',
  'openInExternalIde',
  'testExternalIde',
  'getGatewayStatus',
  'startGateway',
  'stopGateway',
  'createPairingCode',
  'listPairedDevices',
  'revokePairedDevice',
  'probeTunnels',
  'configureTailscaleServe',
  'removeTailscaleServe',
  'listLanInterfaces',
  'rotateLanTlsCert',
  'listRemoteAuditLogs',
  'diagnoseRemoteConnectivity'
] as const satisfies readonly (keyof PatchbayCore)[]

type AllowedCoreMethod = (typeof ALLOWED_CORE_METHOD_LIST)[number]
const ALLOWED_CORE_METHODS: ReadonlySet<string> = new Set<string>(ALLOWED_CORE_METHOD_LIST)

function isAllowedCoreMethod(method: string): method is AllowedCoreMethod {
  return ALLOWED_CORE_METHODS.has(method)
}

function wrapWsRemoteSocket(ws: WebSocket): RemoteSocketLike {
  return {
    get readyState() {
      return ws.readyState
    },
    on(
      event: 'open' | 'message' | 'error' | 'close',
      listener:
        | (() => void)
        | ((data: Buffer | string | ArrayBuffer | Buffer[]) => void)
        | ((err: unknown) => void)
        | ((code: number, reason: Buffer | string) => void)
    ) {
      if (event === 'open') {
        return ws.on('open', listener as () => void)
      }
      if (event === 'message') {
        return ws.on('message', listener as (data: WebSocket.RawData) => void)
      }
      if (event === 'error') {
        return ws.on('error', listener as (err: Error) => void)
      }
      return ws.on('close', listener as (code: number, reason: Buffer) => void)
    },
    send(data: string) {
      ws.send(data)
    },
    close() {
      ws.close()
    },
    terminate() {
      ws.terminate()
    }
  }
}

export interface RegisterIpcWindowSource {
  listAliveWindows(): BrowserWindow[]
  getPrimaryWindow(): BrowserWindow | null
  findByWebContents?(webContents: Electron.WebContents): BrowserWindow | null
  broadcast?(channel: string, ...args: unknown[]): number
  sendToPrimary?(channel: string, ...args: unknown[]): boolean
  setWindowActiveSession?(win: BrowserWindow, sessionId: string | null): boolean
  getPrimaryActiveSessionId?(): string | null
}

export const MAX_REMOTE_SOCKETS = 16
export const REMOTE_PAIR_TIMEOUT_MS = 15_000

export interface RemoteSocketLike {
  readonly readyState: number
  on(event: 'open', listener: () => void): unknown
  on(event: 'message', listener: (data: Buffer | string | ArrayBuffer | Buffer[]) => void): unknown
  on(event: 'error', listener: (err: unknown) => void): unknown
  on(event: 'close', listener: (code: number, reason: Buffer | string) => void): unknown
  send(data: string): void
  close(): void
  terminate(): void
}

interface ManagedRemoteSocket {
  socket: RemoteSocketLike
  owner: Electron.WebContents
  detachLifecycle: () => void
}

export interface RegisterIpcOptions {
  openDetachedWindow?: (
    input: OpenDetachedWindowInput
  ) => Promise<OpenDetachedWindowResult> | OpenDetachedWindowResult
  focusPrimaryWindow?: () => void
  installDownloadedAppUpdate?: (
    options?: AppUpdateInstallOptions
  ) => Promise<AppUpdateInstallResult> | AppUpdateInstallResult
  fetchImpl?: typeof fetch
  createWebSocket?: (url: URL, options: { followRedirects: false }) => RemoteSocketLike
  openExternal?: (url: string) => Promise<void>
  openPath?: (absPath: string) => Promise<string>
  showItemInFolder?: (absPath: string) => void
  pairTimeoutMs?: number
  maxRemoteSockets?: number
}

export function registerIpcBridge(
  core: PatchbayCore,
  windowSource: (() => BrowserWindow | null) | RegisterIpcWindowSource,
  options: RegisterIpcOptions = {}
): () => void {
  const fetchImpl = options.fetchImpl ?? fetch
  const createWebSocket =
    options.createWebSocket ?? ((url, opts) => wrapWsRemoteSocket(new WebSocket(url, opts)))
  const openExternal = options.openExternal ?? ((url) => shell.openExternal(url))
  const openPath = options.openPath ?? ((absPath) => shell.openPath(absPath))
  const showItemInFolder = options.showItemInFolder ?? ((absPath) => shell.showItemInFolder(absPath))
  const pairTimeoutMs =
    typeof options.pairTimeoutMs === 'number' && options.pairTimeoutMs > 0
      ? options.pairTimeoutMs
      : REMOTE_PAIR_TIMEOUT_MS
  const maxRemoteSockets =
    typeof options.maxRemoteSockets === 'number' && options.maxRemoteSockets > 0
      ? options.maxRemoteSockets
      : MAX_REMOTE_SOCKETS

  const sockets = new Map<string, ManagedRemoteSocket>()
  const closeSockets = () => {
    for (const entry of [...sockets.values()]) {
      try {
        entry.detachLifecycle()
      } catch {
        // ignore lifecycle listener teardown errors
      }
      try {
        entry.socket.terminate()
      } catch {
        // ignore socket terminate errors
      }
    }
    sockets.clear()
  }

  const getAliveWindows = (): BrowserWindow[] => {
    if (typeof windowSource === 'function') {
      const win = windowSource()
      return win && !win.isDestroyed() && !win.webContents.isDestroyed() ? [win] : []
    }
    return windowSource.listAliveWindows()
  }

  const broadcastToWindows = (channel: string, payload: unknown): void => {
    if (typeof windowSource !== 'function' && typeof windowSource.broadcast === 'function') {
      windowSource.broadcast(channel, payload)
      return
    }
    for (const win of getAliveWindows()) {
      try {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(channel, payload)
        }
      } catch {
        // Ignore delivery errors on closing windows
      }
    }
  }

  const broadcastToOtherWindows = (
    sender: BrowserWindow,
    channel: string,
    payload: unknown
  ): void => {
    for (const target of getAliveWindows()) {
      if (target === sender) continue
      try {
        if (!target.isDestroyed() && !target.webContents.isDestroyed()) {
          target.webContents.send(channel, payload)
        }
      } catch {
        // Ignore delivery errors on closing windows
      }
    }
  }

  const resolveSenderWindow = (sender: Electron.WebContents): BrowserWindow | null => {
    if (typeof windowSource === 'function') {
      return windowSource()
    }
    if (typeof windowSource.findByWebContents === 'function') {
      return windowSource.findByWebContents(sender)
    }
    const fromSender = BrowserWindow.fromWebContents(sender)
    if (!fromSender) return null
    return windowSource.listAliveWindows().find((w) => w === fromSender) ?? null
  }

  const unsubSession = core.subscribeSessionEvents((envelope) => {
    broadcastToWindows(IPC_SESSION_EVENT_CHANNEL, envelope)
  })

  const unsubTerminal = core.subscribeTerminalEvents((event) => {
    broadcastToWindows(IPC_TERMINAL_EVENT_CHANNEL, event)
  })

  const unsubSettings =
    typeof core.subscribeSettingsChanged === 'function'
      ? core.subscribeSettingsChanged((settings) => {
          const payload: DesktopHostEvent = { type: 'settings.changed', settings }
          broadcastToWindows(IPC_DESKTOP_EVENT_CHANNEL, payload)
        })
      : () => {}

  const unsubProjectRelocated =
    typeof core.subscribeProjectRelocated === 'function'
      ? core.subscribeProjectRelocated((event) => {
          const payload: DesktopHostEvent = {
            type: 'project.relocated',
            projectId: event.projectId,
            previousRootPath: event.previousRootPath,
            nextRootPath: event.nextRootPath
          }
          broadcastToWindows(IPC_DESKTOP_EVENT_CHANNEL, payload)
        })
      : () => {}

  const pendingFileSaveSourceWindows = new Map<string, BrowserWindow>()
  const unsubProjectFileSaved =
    typeof core.quickEdit?.subscribeFileSaved === 'function'
      ? core.quickEdit.subscribeFileSaved((event) => {
          const payload: DesktopHostEvent = {
            type: 'project.file-saved',
            projectId: event.projectId,
            worktreePath: event.worktreePath,
            relPath: event.relPath,
            ...(event.sha256 ? { sha256: event.sha256 } : {}),
            mtimeMs: event.mtimeMs
          }
          const originWin = event.sourceTag
            ? pendingFileSaveSourceWindows.get(event.sourceTag) ?? null
            : null
          if (originWin) {
            broadcastToOtherWindows(originWin, IPC_DESKTOP_EVENT_CHANNEL, payload)
          } else {
            broadcastToWindows(IPC_DESKTOP_EVENT_CHANNEL, payload)
          }
        })
      : () => {}

  const unsubAppUpdateDownload =
    typeof core.appUpdates?.subscribeDownloadState === 'function'
      ? core.appUpdates.subscribeDownloadState((state) => {
          const payload: DesktopHostEvent = {
            type: 'app-update.download-state',
            state
          }
          broadcastToWindows(IPC_DESKTOP_EVENT_CHANNEL, payload)
        })
      : () => {}

  const handleWindowActiveSession = (
    evt: Electron.IpcMainEvent,
    sessionId: unknown
  ): void => {
    if (typeof windowSource === 'function' || typeof windowSource.setWindowActiveSession !== 'function') {
      return
    }
    const win = resolveSenderWindow(evt.sender)
    if (
      !win ||
      win.isDestroyed() ||
      evt.sender !== win.webContents ||
      evt.senderFrame !== win.webContents.mainFrame
    ) {
      return
    }
    const normalized = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
    windowSource.setWindowActiveSession(win, normalized)
  }
  ipcMain.on(IPC_WINDOW_ACTIVE_SESSION_CHANNEL, handleWindowActiveSession)

  ipcMain.handle(
    IPC_INVOKE_CHANNEL,
    async (evt, payload: IpcInvokePayload): Promise<IpcInvokeResponse> => {
      try {
        const win = resolveSenderWindow(evt.sender)
        if (
          !win ||
          win.isDestroyed() ||
          evt.sender !== win.webContents ||
          evt.senderFrame !== win.webContents.mainFrame
        ) {
          return { ok: false, error: 'Unauthorized IPC sender or subframe' }
        }
        const dialogHost = BrowserWindow.fromWebContents(evt.sender) ?? win
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return { ok: false, error: 'Invalid IPC payload' }
        }
        const { method } = payload
        if (typeof method !== 'string' || !method.trim()) {
          return { ok: false, error: 'Invalid IPC method' }
        }
        const rawArgs = (payload as { args?: unknown }).args
        if (rawArgs !== undefined && !Array.isArray(rawArgs)) {
          return { ok: false, error: `Invalid arguments for IPC method: ${method}` }
        }
        const args = rawArgs ?? []

        if (method === 'remoteHostPair') {
          const [baseUrl, code, deviceName] = args.map(String)
          let response: Response
          try {
            response = await fetchImpl(normalizeGatewayBaseUrl(baseUrl) + '/api/pair/exchange', {
              method: 'POST',
              redirect: 'error',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code, deviceName, deviceKind: 'remote-desktop' }),
              signal: AbortSignal.timeout(pairTimeoutMs)
            })
          } catch (err) {
            if (err instanceof Error && err.name === 'TimeoutError') {
              throw new Error(`连接远端网关配对超时（${Math.round(pairTimeoutMs / 1000)} 秒），请检查地址与网络状态`)
            }
            throw err
          }
          let body: unknown = null
          try {
            body = await response.json()
          } catch {
            body = null
          }
          return { ok: true, data: { status: response.status, body } }
        }
        if (method === 'remoteSocketOpen') {
          const id = typeof args[0] === 'string' ? args[0].trim() : ''
          const rawUrl = String(args[1] ?? '')
          if (!id) throw new Error('无效的网关 WebSocket 连接 ID')
          if (sockets.size >= maxRemoteSockets) {
            throw new Error(`远端 WebSocket 连接数已达上限（最多 ${maxRemoteSockets} 路）`)
          }
          const url = new URL(rawUrl)
          requireSecureGateway(url)
          if (
            !['ws:', 'wss:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            !url.pathname.endsWith('/ws') ||
            sockets.has(id)
          ) {
            throw new Error('无效的网关 WebSocket 连接')
          }
          const owner = evt.sender
          const frame = evt.senderFrame
          const isOwnerAlive = (): boolean => {
            try {
              return !win.isDestroyed() && !win.webContents.isDestroyed() && !owner.isDestroyed()
            } catch {
              return false
            }
          }
          const notify = (event: RemoteSocketEvent): void => {
            try {
              if (!isOwnerAlive()) return
              if (frame !== win.webContents.mainFrame) return
              frame.send(REMOTE_SOCKET_EVENT, event)
            } catch {
              // Ignore delivery errors when window/webContents is tearing down
            }
          }
          let lifecycleDetached = false
          const detachLifecycle = (): void => {
            if (lifecycleDetached) return
            lifecycleDetached = true
            try {
              if (!owner.isDestroyed()) {
                owner.removeListener('destroyed', cleanup)
                owner.removeListener('did-start-navigation', onNavigate)
                owner.removeListener('render-process-gone', cleanup)
              }
            } catch {
              // Ignore listener cleanup errors on destroyed WebContents
            }
          }
          const socket = createWebSocket(url, { followRedirects: false })
          const cleanup = (): void => {
            detachLifecycle()
            if (sockets.get(id)?.socket === socket) {
              sockets.delete(id)
            }
            try {
              socket.terminate()
            } catch {
              // ignore terminate errors
            }
          }
          const onNavigate = (
            _navEvt: Electron.Event,
            _url: string,
            isInPlace: boolean,
            isMainFrame: boolean
          ): void => {
            if (isMainFrame && !isInPlace) cleanup()
          }
          sockets.set(id, { socket, owner, detachLifecycle })
          owner.once('destroyed', cleanup)
          owner.on('did-start-navigation', onNavigate)
          owner.once('render-process-gone', cleanup)
          socket.on('open', () => notify({ id, type: 'open' }))
          socket.on('message', (data) => notify({ id, type: 'message', data: data.toString() }))
          socket.on('error', () => notify({ id, type: 'error' }))
          socket.on('close', (code, reason) => {
            if (sockets.get(id)?.socket === socket) {
              sockets.delete(id)
            }
            detachLifecycle()
            notify({ id, type: 'close', code, reason: reason.toString() })
          })
          return { ok: true }
        }
        if (method === 'remoteSocketSend' || method === 'remoteSocketClose') {
          const id = String(args[0] ?? '')
          const entry = sockets.get(id)
          if (entry && entry.owner !== evt.sender) {
            throw new Error('无权操作其他窗口的远端连接')
          }
          if (method === 'remoteSocketClose') {
            entry?.socket.close()
          } else if (entry && entry.socket.readyState === WebSocket.OPEN) {
            entry.socket.send(String(args[1] ?? ''))
          } else {
            throw new Error('远端连接已关闭')
          }
          return { ok: true }
        }

        if (method === 'copyImageToClipboard') {
          const dataUrl = typeof args[0] === 'string' ? args[0] : ''
          if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) {
            return { ok: true, data: false }
          }
          const img = nativeImage.createFromDataURL(dataUrl)
          if (img.isEmpty()) {
            return { ok: true, data: false }
          }
          const pngBuf = img.toPNG()
          if (pngBuf.length === 0) {
            return { ok: true, data: false }
          }
          await clipboard.write([
            new ClipboardItem({
              'image/png': new Blob([new Uint8Array(pngBuf)], { type: 'image/png' })
            })
          ])
          return { ok: true, data: true }
        }

        if (method === 'pickDirectory') {
          const res = dialogHost
            ? await dialog.showOpenDialog(dialogHost, { properties: ['openDirectory'] })
            : await dialog.showOpenDialog({ properties: ['openDirectory'] })
          return { ok: true, data: res.canceled ? null : res.filePaths[0] ?? null }
        }

        if (method === 'pickExecutable') {
          const title = typeof args[0] === 'string' ? args[0] : '选择可执行文件'
          const opts = {
            title,
            properties: ['openFile' as const],
            filters:
              process.platform === 'win32'
                ? [{ name: 'Executable', extensions: ['exe', 'cmd', 'bat'] }]
                : undefined
          }
          const res = dialogHost
            ? await dialog.showOpenDialog(dialogHost, opts)
            : await dialog.showOpenDialog(opts)
          return { ok: true, data: res.canceled ? null : res.filePaths[0] ?? null }
        }

        if (method === 'pickPluginHtmlFile') {
          const opts = {
            title: '选择本地插件 HTML 文件',
            properties: ['openFile' as const],
            filters: [{ name: 'HTML Files', extensions: ['html', 'htm'] }]
          }
          const res = dialogHost
            ? await dialog.showOpenDialog(dialogHost, opts)
            : await dialog.showOpenDialog(opts)
          return { ok: true, data: res.canceled ? null : res.filePaths[0] ?? null }
        }

        if (method === 'pickCliHistoryFile') {
          const opts = {
            title: '选择 CLI 历史会话文件 (.jsonl)',
            properties: ['openFile' as const],
            filters: [{ name: 'JSONL Transcripts (*.jsonl)', extensions: ['jsonl'] }]
          }
          const res = dialogHost
            ? await dialog.showOpenDialog(dialogHost, opts)
            : await dialog.showOpenDialog(opts)
          return { ok: true, data: res.canceled ? null : res.filePaths[0] ?? null }
        }

        if (method === 'exportSessionMarkdown') {
          const [sessionId, options, saveToDisk] = args as [
            string,
            MarkdownExportOptions,
            boolean | undefined
          ]
          const exported = core.exportSessionMarkdown(sessionId, options)
          if (saveToDisk) {
            const saveOpts = {
              defaultPath: exported.fileName,
              filters: [{ name: 'Markdown', extensions: ['md'] }]
            }
            const res = dialogHost
              ? await dialog.showSaveDialog(dialogHost, saveOpts)
              : await dialog.showSaveDialog(saveOpts)
            if (!res.canceled && res.filePath) {
              await fs.promises.writeFile(res.filePath, exported.markdown, 'utf8')
              return { ok: true, data: { ...exported, savedPath: res.filePath } }
            }
          }
          return { ok: true, data: exported }
        }

        if (method === 'exportUsageReport') {
          const [query, format, saveToDisk] = args as [
            UsageAnalyticsQuery | undefined,
            UsageExportFormat | undefined,
            boolean | undefined
          ]
          const safeFormat: UsageExportFormat = format === 'json' ? 'json' : 'csv'
          const exported = core.exportUsageReport(query ?? {}, safeFormat)
          if (saveToDisk) {
            const saveOpts = {
              defaultPath: exported.fileName,
              filters:
                safeFormat === 'json'
                  ? [{ name: 'JSON', extensions: ['json'] }]
                  : [{ name: 'CSV', extensions: ['csv'] }]
            }
            const res = dialogHost
              ? await dialog.showSaveDialog(dialogHost, saveOpts)
              : await dialog.showSaveDialog(saveOpts)
            if (!res.canceled && res.filePath) {
              await fs.promises.writeFile(res.filePath, exported.content, 'utf8')
              return { ok: true, data: { ...exported, savedPath: res.filePath } }
            }
          }
          return { ok: true, data: exported }
        }

        if (method === 'exportBackupArchive') {
          const defaultName = core.backup.getDefaultExportFileName()
          const saveOpts = {
            title: '导出 Patchbay 本地备份归档',
            defaultPath: defaultName,
            filters: [{ name: 'Patchbay Backup (*.patchbay-backup.json.gz)', extensions: ['gz'] }]
          }
          const res = dialogHost
            ? await dialog.showSaveDialog(dialogHost, saveOpts)
            : await dialog.showSaveDialog(saveOpts)
          if (res.canceled || !res.filePath) {
            return {
              ok: true,
              data: {
                canceled: true,
                fileName: null,
                savedPath: null,
                sizeBytes: 0,
                createdAt: Date.now()
              }
            }
          }
          const suffix = '.patchbay-backup.json.gz'
          const targetPath = res.filePath.toLowerCase().endsWith(suffix)
            ? res.filePath
            : `${res.filePath.replace(/\.gz$/i, '')}${suffix}`
          const exported = await core.exportBackupArchive(targetPath)
          return { ok: true, data: exported }
        }

        if (method === 'exportDiagnosticsZip') {
          const rawOptions = args[0]
          if (args.length > 1 || typeof rawOptions === 'string') {
            return {
              ok: false,
              error: '安全策略禁止通过 IPC 直接传入任意诊断包导出路径，请使用系统文件保存对话框'
            }
          }
          if (rawOptions !== undefined) {
            if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
              return { ok: false, error: '无效的诊断包导出参数' }
            }
            const optionKeys = Object.keys(rawOptions)
            if (
              optionKeys.some((key) =>
                ['destPath', 'filePath', 'targetPath', 'outputPath', 'path'].includes(key)
              )
            ) {
              return {
                ok: false,
                error: '安全策略禁止通过 IPC 直接传入任意诊断包导出路径，请使用系统文件保存对话框'
              }
            }
            if (optionKeys.some((key) => key !== 'includeMainLog' && key !== 'includeRemoteAudit')) {
              return { ok: false, error: '无效的诊断包导出参数' }
            }
          }
          const optsRecord = rawOptions as Record<string, unknown> | undefined
          if (
            (optsRecord?.includeMainLog !== undefined &&
              typeof optsRecord.includeMainLog !== 'boolean') ||
            (optsRecord?.includeRemoteAudit !== undefined &&
              typeof optsRecord.includeRemoteAudit !== 'boolean')
          ) {
            return { ok: false, error: '无效的诊断包导出参数' }
          }
          const safeOptions: DiagnosticZipExportOptions = {
            ...(typeof optsRecord?.includeMainLog === 'boolean'
              ? { includeMainLog: optsRecord.includeMainLog }
              : {}),
            ...(typeof optsRecord?.includeRemoteAudit === 'boolean'
              ? { includeRemoteAudit: optsRecord.includeRemoteAudit }
              : {})
          }
          const defaultName = formatDiagnosticZipFileName()
          const saveOpts = {
            title: '导出 Patchbay 脱敏诊断包 (.zip)',
            defaultPath: defaultName,
            filters: [{ name: 'Patchbay Diagnostics (*.zip)', extensions: ['zip'] }]
          }
          const res = dialogHost
            ? await dialog.showSaveDialog(dialogHost, saveOpts)
            : await dialog.showSaveDialog(saveOpts)
          if (res.canceled || !res.filePath) {
            const canceledResult: DiagnosticZipExportResult = {
              canceled: true,
              fileName: null,
              savedPath: null,
              sizeBytes: 0,
              entryCount: 0,
              entries: [],
              redactionCount: 0,
              postAuditRedactions: 0,
              includedMainLog: safeOptions.includeMainLog !== false,
              includedRemoteAudit: safeOptions.includeRemoteAudit === true,
              createdAt: Date.now()
            }
            return { ok: true, data: canceledResult }
          }
          const targetPath = res.filePath.toLowerCase().endsWith('.zip')
            ? res.filePath
            : `${res.filePath}.zip`
          const exported = await core.exportDiagnosticsZip(targetPath, safeOptions)
          return { ok: true, data: exported }
        }

        if (method === 'restoreBackupArchive') {
          const source = (args[0] ?? undefined) as RestoreBackupSource | undefined
          if (source && typeof source === 'object' && typeof source.fileName === 'string' && source.fileName.trim()) {
            const restored = await core.restoreBackupArchive({ fileName: source.fileName })
            return { ok: true, data: restored }
          }
          if (source && typeof source === 'object' && source.filePath !== undefined) {
            return { ok: false, error: '安全策略禁止通过 IPC 直接传入任意备份文件路径，请使用系统文件选择器' }
          }
          const openOpts = {
            title: '选择 Patchbay 备份归档文件还原',
            properties: ['openFile' as const],
            filters: [{ name: 'Patchbay Backup (*.patchbay-backup.json.gz)', extensions: ['gz'] }]
          }
          const res = dialogHost
            ? await dialog.showOpenDialog(dialogHost, openOpts)
            : await dialog.showOpenDialog(openOpts)
          if (res.canceled || !res.filePaths[0]) {
            return {
              ok: true,
              data: {
                restored: false,
                canceled: true,
                requiresRestart: false,
                hotReloaded: false,
                preRestoreBackup: null,
                restoredFrom: null,
                message: '已取消还原'
              }
            }
          }
          const restored = await core.restoreBackupArchive({ filePath: res.filePaths[0] })
          return { ok: true, data: restored }
        }

        if (method === 'getAppUpdateDownloadState') {
          return { ok: true, data: core.appUpdates.getDownloadState() }
        }

        if (method === 'downloadAppUpdate') {
          return { ok: true, data: await core.appUpdates.startDownload() }
        }

        if (method === 'cancelAppUpdateDownload') {
          return { ok: true, data: core.appUpdates.cancelDownload() }
        }

        if (method === 'installDownloadedAppUpdate') {
          if (!options.installDownloadedAppUpdate) {
            const unsupported: AppUpdateInstallResult = {
              started: false,
              error: '当前运行环境不支持应用内一键安装'
            }
            return { ok: true, data: unsupported }
          }
          const rawOpts =
            args[0] && typeof args[0] === 'object' ? (args[0] as Record<string, unknown>) : null
          const installOpts: AppUpdateInstallOptions | undefined = rawOpts
            ? {
                ...(typeof rawOpts.confirmedActiveTasks === 'boolean'
                  ? { confirmedActiveTasks: rawOpts.confirmedActiveTasks }
                  : {})
              }
            : undefined
          const data = await options.installDownloadedAppUpdate(installOpts)
          return { ok: true, data }
        }

        if (method === 'openDetachedWindow') {
          if (!options.openDetachedWindow) {
            return { ok: false, error: '当前运行环境不支持打开独立窗口' }
          }
          const input = args[0] as OpenDetachedWindowInput | undefined
          if (
            !input ||
            typeof input !== 'object' ||
            (input.role !== 'project' && input.role !== 'workbench') ||
            typeof input.projectId !== 'string' ||
            !input.projectId.trim()
          ) {
            return { ok: false, error: '无效的独立窗口打开参数' }
          }
          const data = await options.openDetachedWindow(input)
          return { ok: true, data }
        }

        if (method === 'focusPrimaryWindow') {
          if (options.focusPrimaryWindow) {
            options.focusPrimaryWindow()
          } else {
            const primary =
              typeof windowSource === 'function' ? windowSource() : windowSource.getPrimaryWindow()
            if (primary && !primary.isDestroyed()) {
              if (!primary.isVisible()) primary.show()
              if (primary.isMinimized()) primary.restore()
              primary.focus()
            }
          }
          return { ok: true, data: null }
        }

        if (method === 'dispatchDiffReviewAction') {
          const input = args[0] as DiffReviewDispatchInput | undefined
          if (
            !input ||
            typeof input !== 'object' ||
            typeof input.projectId !== 'string' ||
            !input.projectId.trim() ||
            (input.mode !== 'insert' && input.mode !== 'send') ||
            typeof input.markdown !== 'string' ||
            !input.markdown.trim() ||
            !Array.isArray(input.commentIds)
          ) {
            return { ok: false, error: '无效的审阅批注回发参数' }
          }

          const commentIds = input.commentIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          const primaryActiveId =
            typeof windowSource !== 'function' && typeof windowSource.getPrimaryActiveSessionId === 'function'
              ? windowSource.getPrimaryActiveSessionId()
              : null

          const candidateSessionIds = [primaryActiveId, input.sessionId ?? null].filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0
          )
          let targetSession = null
          for (const cid of candidateSessionIds) {
            const found = core.repo.getSession(cid)
            if (found && found.projectId === input.projectId) {
              targetSession = found
              break
            }
          }

          if (!targetSession) {
            const res: DiffReviewDispatchResult = {
              delivered: false,
              targetSessionId: null,
              reason: 'no-active-session',
              message: '主窗口当前项目暂无活跃会话，请先在主窗口选中或新建会话后再回发批注（批注草稿已保留）'
            }
            return { ok: true, data: res }
          }

          const primary =
            typeof windowSource === 'function' ? windowSource() : windowSource.getPrimaryWindow()
          const primaryAlive = Boolean(
            primary && !primary.isDestroyed() && !primary.webContents.isDestroyed()
          )

          const sendToPrimaryWindow = (eventPayload: DesktopHostEvent): boolean => {
            if (typeof windowSource !== 'function' && typeof windowSource.sendToPrimary === 'function') {
              return windowSource.sendToPrimary(IPC_DESKTOP_EVENT_CHANNEL, eventPayload)
            }
            if (!primaryAlive || !primary) return false
            try {
              primary.webContents.send(IPC_DESKTOP_EVENT_CHANNEL, eventPayload)
              return true
            } catch {
              return false
            }
          }

          const focusPrimary = () => {
            if (options.focusPrimaryWindow) {
              options.focusPrimaryWindow()
            } else if (primaryAlive && primary) {
              if (!primary.isVisible()) primary.show()
              if (primary.isMinimized()) primary.restore()
              primary.focus()
            }
          }

          if (input.mode === 'insert') {
            if (!primaryAlive) {
              const res: DiffReviewDispatchResult = {
                delivered: false,
                targetSessionId: null,
                reason: 'no-primary-window',
                message: '未找到可用的主窗口，批注草稿已保留'
              }
              return { ok: true, data: res }
            }
            const delivered = sendToPrimaryWindow({
              type: 'diff-review.dispatch',
              projectId: input.projectId,
              sessionId: targetSession.id,
              mode: 'insert',
              markdown: input.markdown,
              commentIds
            })
            if (!delivered) {
              const res: DiffReviewDispatchResult = {
                delivered: false,
                targetSessionId: null,
                reason: 'no-primary-window',
                message: '向主窗口投递批注失败，批注草稿已保留'
              }
              return { ok: true, data: res }
            }
            focusPrimary()
            const res: DiffReviewDispatchResult = {
              delivered: true,
              targetSessionId: targetSession.id
            }
            return { ok: true, data: res }
          }

          try {
            const outboundText = applyPinnedSkillToPrompt(input.markdown, {
              engine: targetSession.engine,
              pinnedSkill: core.getSessionPinnedSkill(targetSession.id),
              permissionMode: targetSession.mode
            })
            await core.startPromptAsync({
              sessionId: targetSession.id,
              text: outboundText,
              mode: targetSession.mode,
              model: targetSession.model
            })
          } catch (err) {
            const res: DiffReviewDispatchResult = {
              delivered: false,
              targetSessionId: targetSession.id,
              reason: 'send-failed',
              message: err instanceof Error ? err.message : String(err)
            }
            return { ok: true, data: res }
          }

          if (primaryAlive) {
            sendToPrimaryWindow({
              type: 'diff-review.dispatch',
              projectId: input.projectId,
              sessionId: targetSession.id,
              mode: 'send',
              markdown: input.markdown,
              commentIds
            })
            focusPrimary()
          }
          const res: DiffReviewDispatchResult = {
            delivered: true,
            targetSessionId: targetSession.id
          }
          return { ok: true, data: res }
        }

        if (method === 'openExternalUrl') {
          const safeUrl = normalizeSafeExternalHttpUrl(String(args[0] ?? ''))
          if (safeUrl) {
            await openExternal(safeUrl)
          }
          return { ok: true, data: null }
        }

        if (method === 'openLocalPath') {
          const rawTarget = String(args[0] ?? '')
          const opts = (args[1] ?? {}) as { revealInFolder?: boolean; literalPath?: boolean }
          const parsed = opts.literalPath
            ? parseLiteralLocalFilePath(rawTarget)
            : parseExternalLocalFileHref(rawTarget)
          if (!parsed) {
            return { ok: false, error: `无效的本地路径：${rawTarget}` }
          }
          const decision = await resolveLocalOpenTargetDecision(parsed.absPath, opts)
          if (!decision.ok) {
            return { ok: false, error: decision.error }
          }
          if (decision.mode === 'reveal') {
            showItemInFolder(decision.targetPath)
            return { ok: true, data: { opened: true, mode: 'reveal', absPath: decision.absPath } }
          }
          const errMsg = await openPath(decision.targetPath)
          if (errMsg && errMsg.trim()) {
            return { ok: false, error: `打开本地文件失败：${errMsg.trim()}` }
          }
          return { ok: true, data: { opened: true, mode: 'open', absPath: decision.absPath } }
        }

        if (method === 'writeProjectFile') {
          const primary =
            typeof windowSource === 'function' ? windowSource() : windowSource.getPrimaryWindow()
          if (!primary || win !== primary) {
            const denied: WriteProjectFileResult = {
              ok: false,
              code: 'PERMISSION_DENIED',
              message: '独立副窗暂不支持快速编辑保存，请在本地主窗口执行保存'
            }
            return { ok: true, data: denied }
          }
          const input = args[0] as Parameters<PatchbayCore['writeProjectFile']>[0]
          const sourceTag = `ipc:${crypto.randomUUID()}`
          pendingFileSaveSourceWindows.set(sourceTag, win)
          try {
            const data = await core.writeProjectFile(input, { sourceTag })
            return { ok: true, data }
          } finally {
            pendingFileSaveSourceWindows.delete(sourceTag)
          }
        }

        if (!isAllowedCoreMethod(method)) {
          return { ok: false, error: `Unknown IPC method: ${method}` }
        }

        const fn = core[method]
        if (typeof fn !== 'function') {
          return { ok: false, error: `Method not callable on core: ${method}` }
        }

        const data =
          method === 'sendPrompt'
            ? await core.startPromptAsync(args[0] as Parameters<PatchbayCore['sendPrompt']>[0])
            : method === 'searchSessionMessages'
              ? await searchSessionMessagesAsync(
                  core,
                  args[0] as Parameters<PatchbayCore['searchSessionMessages']>[0]
                )
              : method === 'listSessionDiffs'
                ? await listSessionDiffsAsync(core, args[0] as string)
                : method === 'getSessionMessages'
                  ? await getSessionMessagesAsync(core, args[0] as string)
                  : method === 'getWorkspace'
                    ? await getWorkspaceAsync(core)
                    : await (fn as (...a: unknown[]) => unknown).apply(core, args)
        return { ok: true, data }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  return () => {
    unsubSession()
    closeSockets()
    unsubTerminal()
    unsubSettings()
    unsubProjectRelocated()
    unsubProjectFileSaved()
    unsubAppUpdateDownload()
    ipcMain.removeListener(IPC_WINDOW_ACTIVE_SESSION_CHANNEL, handleWindowActiveSession)
    ipcMain.removeHandler(IPC_INVOKE_CHANNEL)
  }
}
