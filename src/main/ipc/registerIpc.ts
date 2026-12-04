import fs from 'node:fs'
import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import {
  IPC_INVOKE_CHANNEL,
  IPC_SESSION_EVENT_CHANNEL,
  IPC_TERMINAL_EVENT_CHANNEL,
  type IpcInvokePayload,
  type IpcInvokeResponse
} from '@shared/ipc'
import type { PatchbayCore } from '@core/services/PatchbayCore'
import type {
  MarkdownExportOptions,
  UsageAnalyticsQuery,
  UsageExportFormat
} from '@shared/types'

const ALLOWED_CORE_METHODS = new Set<string>([
  'probeEnvironment',
  'getSettings',
  'updateSettings',
  'getWorkspace',
  'createProjectGroup',
  'updateProjectGroup',
  'deleteProjectGroup',
  'reorderProjectGroups',
  'createProject',
  'updateProject',
  'deleteProject',
  'reorderProjects',
  'createSessionGroup',
  'updateSessionGroup',
  'deleteSessionGroup',
  'reorderSessionGroups',
  'createSession',
  'updateSession',
  'reorderSessions',
  'batchSessions',
  'deleteSession',
  'getSessionMessages',
  'getSessionRuntime',
  'getSessionUsageSummary',
  'listUsageRecords',
  'sendPrompt',
  'setSessionMode',
  'respondApproval',
  'abortTurn',
  'resumeSession',
  'triggerCompact',
  'stageImageAttachment',
  'replaySessionEvents',
  'listDirectory',
  'readProjectFile',
  'searchProjectFiles',
  'resolveWorkspaceLink',
  'listSessionDiffs',
  'getFileDiff',
  'captureBaseline',
  'acceptDiffHunk',
  'revertDiffHunk',
  'acceptAllDiff',
  'revertAllDiff',
  'undoDiffAction',
  'getVcsKind',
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
  'listWorkflowTemplates',
  'reloadWorkflowTemplates',
  'startWorkflow',
  'getWorkflowRun',
  'listWorkflowRuns',
  'retryWorkflowStep',
  'abortWorkflow',
  'listSessionHandoffs',
  'readSessionHandoff',
  'prepareEngineSwitchHandoff',
  'switchSessionEngine',
  'getSessionLineage',
  'listGlobalPlugins',
  'createGlobalPlugin',
  'updateGlobalPlugin',
  'deleteGlobalPlugin',
  'reorderGlobalPlugins',
  'getPluginRuntimeStates',
  'setPluginRuntimeStatus',
  'getUsageReport',
  'getEngineQuotas',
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
  'listRemoteAuditLogs'
])

export function registerIpcBridge(core: PatchbayCore, getWindow: () => BrowserWindow | null): () => void {
  const unsubSession = core.subscribeSessionEvents((envelope) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC_SESSION_EVENT_CHANNEL, envelope)
    }
  })

  const unsubTerminal = core.subscribeTerminalEvents((event) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC_TERMINAL_EVENT_CHANNEL, event)
    }
  })

  ipcMain.handle(
    IPC_INVOKE_CHANNEL,
    async (evt, payload: IpcInvokePayload): Promise<IpcInvokeResponse> => {
      try {
        const win = getWindow()
        if (
          !win ||
          win.isDestroyed() ||
          evt.sender !== win.webContents ||
          evt.senderFrame !== win.webContents.mainFrame
        ) {
          return { ok: false, error: 'Unauthorized IPC sender or subframe' }
        }
        const { method, args } = payload

        if (method === 'pickDirectory') {
          const win = getWindow()
          const res = win
            ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
            : await dialog.showOpenDialog({ properties: ['openDirectory'] })
          return { ok: true, data: res.canceled ? null : res.filePaths[0] ?? null }
        }

        if (method === 'pickExecutable') {
          const title = typeof args[0] === 'string' ? args[0] : '选择可执行文件'
          const win = getWindow()
          const opts = {
            title,
            properties: ['openFile' as const],
            filters:
              process.platform === 'win32'
                ? [{ name: 'Executable', extensions: ['exe', 'cmd', 'bat'] }]
                : undefined
          }
          const res = win
            ? await dialog.showOpenDialog(win, opts)
            : await dialog.showOpenDialog(opts)
          return { ok: true, data: res.canceled ? null : res.filePaths[0] ?? null }
        }

        if (method === 'pickPluginHtmlFile') {
          const win = getWindow()
          const opts = {
            title: '选择本地插件 HTML 文件',
            properties: ['openFile' as const],
            filters: [{ name: 'HTML Files', extensions: ['html', 'htm'] }]
          }
          const res = win
            ? await dialog.showOpenDialog(win, opts)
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
            const win = getWindow()
            const saveOpts = {
              defaultPath: exported.fileName,
              filters: [{ name: 'Markdown', extensions: ['md'] }]
            }
            const res = win
              ? await dialog.showSaveDialog(win, saveOpts)
              : await dialog.showSaveDialog(saveOpts)
            if (!res.canceled && res.filePath) {
              fs.writeFileSync(res.filePath, exported.markdown, 'utf8')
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
            const win = getWindow()
            const saveOpts = {
              defaultPath: exported.fileName,
              filters:
                safeFormat === 'json'
                  ? [{ name: 'JSON', extensions: ['json'] }]
                  : [{ name: 'CSV', extensions: ['csv'] }]
            }
            const res = win
              ? await dialog.showSaveDialog(win, saveOpts)
              : await dialog.showSaveDialog(saveOpts)
            if (!res.canceled && res.filePath) {
              fs.writeFileSync(res.filePath, exported.content, 'utf8')
              return { ok: true, data: { ...exported, savedPath: res.filePath } }
            }
          }
          return { ok: true, data: exported }
        }

        if (method === 'openExternalUrl') {
          const url = String(args[0] ?? '')
          if (/^https?:\/\//i.test(url)) {
            await shell.openExternal(url)
          }
          return { ok: true, data: null }
        }

        if (!ALLOWED_CORE_METHODS.has(method)) {
          return { ok: false, error: `Unknown IPC method: ${method}` }
        }

        const fn = (core as unknown as Record<string, (...a: unknown[]) => unknown>)[method]
        if (typeof fn !== 'function') {
          return { ok: false, error: `Method not callable on core: ${method}` }
        }

        const data = await fn.apply(core, Array.isArray(args) ? args : [])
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
    unsubTerminal()
    ipcMain.removeHandler(IPC_INVOKE_CHANNEL)
  }
}
