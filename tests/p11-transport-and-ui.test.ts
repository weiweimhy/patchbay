import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  IPC_INVOKE_CHANNEL,
  type IpcInvokePayload,
  type IpcInvokeResponse
} from '@shared/ipc'
import type {
  DiagnosticZipExportResult,
  SessionSearchIndexStatus
} from '@shared/types'

const electronMockState = vi.hoisted(() => {
  const invokeHandlers = new Map<
    string,
    (evt: unknown, payload: IpcInvokePayload) => Promise<IpcInvokeResponse>
  >()
  const onListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const fromWebContentsMap = new Map<unknown, unknown>()
  const showSaveDialogCalls: unknown[] = []
  let nextSaveDialogResult: { canceled: boolean; filePath?: string } = { canceled: true }

  return {
    invokeHandlers,
    onListeners,
    fromWebContentsMap,
    showSaveDialogCalls,
    getNextSaveDialogResult: () => nextSaveDialogResult,
    setNextSaveDialogResult: (res: { canceled: boolean; filePath?: string }) => {
      nextSaveDialogResult = res
    }
  }
})

vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (evt: unknown, payload: IpcInvokePayload) => Promise<IpcInvokeResponse>
    ) => {
      electronMockState.invokeHandlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      electronMockState.invokeHandlers.delete(channel)
    },
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const list = electronMockState.onListeners.get(channel) ?? []
      list.push(listener)
      electronMockState.onListeners.set(channel, list)
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      const list = electronMockState.onListeners.get(channel) ?? []
      electronMockState.onListeners.set(
        channel,
        list.filter((fn) => fn !== listener)
      )
    }
  },
  BrowserWindow: {
    fromWebContents: (wc: unknown) => electronMockState.fromWebContentsMap.get(wc) ?? null
  },
  shell: {
    openExternal: async () => {},
    openPath: async () => '',
    showItemInFolder: () => {}
  },
  clipboard: {},
  ClipboardItem: class {},
  dialog: {
    showSaveDialog: async (...args: unknown[]) => {
      electronMockState.showSaveDialogCalls.push(args)
      return electronMockState.getNextSaveDialogResult()
    }
  },
  nativeImage: {}
}))

import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { readZipEntries } from '@core/diagnostics/ZeroDepZipWriter'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { ProbeService } from '@core/services/ProbeService'
import { registerIpcBridge } from '../src/main/ipc/registerIpc'
import type {
  DiagnosticZipExportResult as DiagnosticZipExportResultType,
  SessionMessageSearchResult
} from '@shared/types'

const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

const doctorZipControlsModPath = '../src/renderer/components/settings/DoctorDiagnosticZipControls'
const searchIndexCardModPath = '../src/renderer/components/settings/SearchIndexStatusCard'
const globalSearchModalModPath = '../src/renderer/components/GlobalSessionSearchModal'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeWindow() {
  const mainFrame = { send: vi.fn() }
  const webContents = {
    mainFrame,
    isDestroyed: () => false,
    send: vi.fn(),
    once: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn()
  }
  const win = {
    webContents,
    isDestroyed: () => false
  }
  electronMockState.fromWebContentsMap.set(webContents, win)
  return {
    win: win as unknown as Electron.BrowserWindow,
    evt: { sender: webContents, senderFrame: mainFrame }
  }
}

function createFastProbeService(): ProbeService {
  return new ProbeService(async (cmd) => {
    if (cmd === 'agy') return { stdout: '1.6.0\n', stderr: '', exitCode: 0 }
    if (cmd === 'codex') {
      return {
        stdout: JSON.stringify({ appServerVersion: '0.177.3' }),
        stderr: '',
        exitCode: 0
      }
    }
    if (cmd === 'git') return { stdout: 'git version 2.54.0.windows.1\n', stderr: '', exitCode: 0 }
    return { stdout: '', stderr: 'not found', exitCode: 1 }
  })
}

afterEach(async () => {
  electronMockState.invokeHandlers.clear()
  electronMockState.onListeners.clear()
  electronMockState.fromWebContentsMap.clear()
  electronMockState.showSaveDialogCalls.length = 0
  electronMockState.setNextSaveDialogResult({ canceled: true })

  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P11.3 Core/IPC/Transport wiring, RemotePolicyGuard hostOnly, and Doctor/FTS5 UI', () => {
  it('blocks getSearchIndexStatus, rebuildSearchIndex, and exportDiagnosticsZip as hostOnly L3 on RemotePolicyGuard', () => {
    const dataRoot = makeTempDir('pb-p113-guard-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    const cfg = DEFAULT_SETTINGS.remoteGateway!

    for (const method of ['getSearchIndexStatus', 'rebuildSearchIndex', 'exportDiagnosticsZip']) {
      for (const deviceKind of ['mobile-pwa', 'mobile-android', 'remote-desktop'] as const) {
        const verdict = guard.evaluateRpc(method, [], cfg, deviceKind)
        expect(verdict, `${method} must be L3 denied for ${deviceKind}`).toEqual({
          allowed: false,
          level: 'L3',
          args: [],
          code: 'REMOTE_POLICY_DENIED'
        })
      }
    }
  })

  it('wires PatchbayCore FTS5 index, Doctor searchIndex probe, and zero-credential ZIP export while staying < 1,800 lines', async () => {
    const corePath = path.join(REPO_ROOT, 'src/core/services/PatchbayCore.ts')
    const coreLines = fs.readFileSync(corePath, 'utf8').split(/\r?\n/).length
    expect(coreLines).toBeLessThan(1800)
    expect(coreLines).toBeLessThanOrEqual(1790)

    const mainIndexSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main/index.ts'), 'utf8')
    expect(mainIndexSrc).toContain('scheduleBackgroundReconcile')

    const dataRoot = makeTempDir('pb-p113-core-')
    const repoDir = makeTempDir('pb-p113-repo-')
    const core = new PatchbayCore({
      dataRoot,
      probeService: createFastProbeService()
    })
    cores.push(core)

    const project = core.createProject({ name: 'P11CoreProj', rootPath: repoDir })
    const session = core.createSession({
      projectId: project.id,
      engine: 'codex',
      title: 'FTS5 Wiring Session'
    })
    core.messageStore.saveMessages(session.id, [
      {
        id: 'm1',
        sessionId: session.id,
        role: 'user',
        content: '请帮我检查全文检索与脱敏诊断包链路',
        createdAt: Date.now()
      }
    ])

    const searchRes = core.searchSessionMessages({ query: '脱敏诊断包' })
    expect(searchRes.hits).toHaveLength(1)
    expect(searchRes.searchEngine).toBe('fts5')

    const status = core.getSearchIndexStatus()
    expect(status.fts5Available).toBe(true)
    expect(status.indexedSessions).toBe(1)
    expect(status.indexedMessages).toBe(1)

    const rebuilt = await core.rebuildSearchIndex()
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.indexedSessions).toBe(1)
    expect(rebuilt.indexedMessages).toBe(1)

    const doctor = await core.runDoctorDiagnostics()
    expect(doctor.searchIndex).toBeDefined()
    expect(doctor.searchIndex?.ok).toBe(true)
    expect(doctor.searchIndex?.indexedSessions).toBe(1)

    const zipOut = path.join(makeTempDir('pb-p113-zip-'), 'diag.zip')
    const exported = await core.exportDiagnosticsZip(zipOut, {
      includeMainLog: true,
      includeRemoteAudit: false
    })
    expect(exported.canceled).toBe(false)
    expect(exported.savedPath).toBe(zipOut)
    expect(fs.existsSync(zipOut)).toBe(true)

    const entries = readZipEntries(fs.readFileSync(zipOut))
    const names = entries.map((e) => e.name)
    expect(names).toContain('manifest.json')
    expect(names).toContain('doctor-report.json')
    expect(names).toContain('runtime-stats.json')
    expect(names).toContain('settings-summary.json')
    expect(names).not.toContain('logs/remote-audit-summary.jsonl')
    for (const entry of entries) {
      expect(entry.data.toString('utf8')).not.toContain('脱敏诊断包链路')
    }
  })

  it('enforces registerIpcBridge path-injection guard, native save dialog .zip suffix, and core forwarding', async () => {
    const dataRoot = makeTempDir('pb-p113-ipc-')
    const outDir = makeTempDir('pb-p113-ipc-out-')
    const core = new PatchbayCore({
      dataRoot,
      probeService: createFastProbeService()
    })
    cores.push(core)

    const { win, evt } = createFakeWindow()
    const disposeIpc = registerIpcBridge(core, () => win)
    const handler = electronMockState.invokeHandlers.get(IPC_INVOKE_CHANNEL)
    expect(handler).toBeTypeOf('function')

    try {
      // 1. Reject arbitrary path injection attempts via string or path-like keys
      const injectedPayloads: unknown[][] = [
        [path.join(outDir, 'evil.zip')],
        [{ destPath: path.join(outDir, 'evil.zip') }],
        [{ filePath: path.join(outDir, 'evil.zip') }],
        [{ targetPath: path.join(outDir, 'evil.zip') }],
        [{ outputPath: path.join(outDir, 'evil.zip') }],
        [{ path: path.join(outDir, 'evil.zip') }],
        [{ includeMainLog: true }, path.join(outDir, 'extra.zip')],
        [{ unknownKey: true }]
      ]
      for (const badArgs of injectedPayloads) {
        const res = await handler!(evt, { method: 'exportDiagnosticsZip', args: badArgs })
        expect(res.ok, `Expected rejection for args ${JSON.stringify(badArgs)}`).toBe(false)
      }
      expect(electronMockState.showSaveDialogCalls).toHaveLength(0)

      // 2. Dialog cancel returns canceled=true without writing file
      electronMockState.setNextSaveDialogResult({ canceled: true })
      const canceledRes = await handler!(evt, {
        method: 'exportDiagnosticsZip',
        args: [{ includeMainLog: false, includeRemoteAudit: true }]
      })
      expect(canceledRes.ok).toBe(true)
      expect((canceledRes.data as DiagnosticZipExportResult).canceled).toBe(true)
      expect((canceledRes.data as DiagnosticZipExportResult).includedMainLog).toBe(false)
      expect((canceledRes.data as DiagnosticZipExportResult).includedRemoteAudit).toBe(true)

      // 3. Dialog confirmed path without .zip automatically receives .zip suffix
      const pickedNoExt = path.join(outDir, 'my-doctor-bundle')
      electronMockState.setNextSaveDialogResult({ canceled: false, filePath: pickedNoExt })
      const okRes = await handler!(evt, {
        method: 'exportDiagnosticsZip',
        args: [{ includeMainLog: true, includeRemoteAudit: false }]
      })
      expect(okRes.ok).toBe(true)
      const exportData = okRes.data as DiagnosticZipExportResult
      expect(exportData.canceled).toBe(false)
      expect(exportData.savedPath).toBe(`${pickedNoExt}.zip`)
      expect(fs.existsSync(`${pickedNoExt}.zip`)).toBe(true)

      // 4. getSearchIndexStatus & rebuildSearchIndex forward through ALLOWED_CORE_METHODS
      const statusRes = await handler!(evt, { method: 'getSearchIndexStatus', args: [] })
      expect(statusRes.ok).toBe(true)
      expect((statusRes.data as SessionSearchIndexStatus).fts5Available).toBe(true)

      const rebuildRes = await handler!(evt, { method: 'rebuildSearchIndex', args: [] })
      expect(rebuildRes.ok).toBe(true)
      expect((rebuildRes.data as { ok: boolean }).ok).toBe(true)
    } finally {
      disposeIpc()
    }
  })

  it('renders DoctorDiagnosticZipControls, SearchIndexStatusCard, and GlobalSessionSearchModal badges across desktop & remote-readonly states', async () => {
    const { DoctorDiagnosticZipControls } = (await import(doctorZipControlsModPath)) as {
      DoctorDiagnosticZipControls: React.FC<{
        isReadOnlyRemote: boolean
        disabledReason?: string | null
        initialResult?: DiagnosticZipExportResultType | null
      }>
    }
    const { SearchIndexStatusCard } = (await import(searchIndexCardModPath)) as {
      SearchIndexStatusCard: React.FC<{
        settingsOpen: boolean
        isReadOnlyRemote: boolean
        hostSessionKey: string
        disabledReason?: string | null
        initialStatus?: SessionSearchIndexStatus | null
        onRebuilt?: () => void
      }>
    }
    const { resolveSearchEngineBadge } = (await import(globalSearchModalModPath)) as {
      resolveSearchEngineBadge: (
        result: Pick<SessionMessageSearchResult, 'searchEngine' | 'indexState'> | null,
        status?: SessionSearchIndexStatus | null
      ) => { label: string; tone: string; title: string } | null
    }

    const sampleExportResult: DiagnosticZipExportResult = {
      canceled: false,
      fileName: 'patchbay-diagnostics-20261219-120000.zip',
      savedPath: 'C:\\Temp\\patchbay-diagnostics-20261219-120000.zip',
      sizeBytes: 18432,
      entryCount: 6,
      entries: [],
      redactionCount: 9,
      postAuditRedactions: 0,
      includedMainLog: true,
      includedRemoteAudit: false,
      createdAt: Date.now()
    }

    // 1. DoctorDiagnosticZipControls (desktop + exported result)
    const desktopZipHtml = renderToStaticMarkup(
      React.createElement(DoctorDiagnosticZipControls, {
        isReadOnlyRemote: false,
        initialResult: sampleExportResult
      })
    )
    expect(desktopZipHtml).toContain('一键导出诊断 ZIP')
    expect(desktopZipHtml).toContain('绝不含对话正文')
    expect(desktopZipHtml).toContain('附带脱敏主日志')
    expect(desktopZipHtml).toContain('附带脱敏远端审计元数据')
    expect(desktopZipHtml).toContain('打开所在目录')
    expect(desktopZipHtml).toContain('patchbay-diagnostics-20261219-120000.zip')

    // 2. DoctorDiagnosticZipControls (remote read-only disables controls)
    const remoteZipHtml = renderToStaticMarkup(
      React.createElement(DoctorDiagnosticZipControls, {
        isReadOnlyRemote: true,
        disabledReason: '远端只读策略禁止导出'
      })
    )
    expect(remoteZipHtml).toMatch(/data-testid="doctor-export-zip-btn"[^>]*disabled=""/)
    expect(remoteZipHtml).toContain('远端只读策略禁止导出')

    const readyStatus: SessionSearchIndexStatus = {
      state: 'ready',
      engine: 'fts5',
      dbPath: 'C:\\Users\\demo\\AppData\\Roaming\\patchbay\\search-index.db',
      sqliteVersion: '3.54.1',
      fts5Available: true,
      tokenizer: 'trigram-ci-v1',
      schemaVersion: '1',
      indexedSessions: 42,
      indexedMessages: 1280,
      totalSessions: 42,
      pendingDirtySessions: 0,
      dbSizeBytes: 524288,
      lastReconcileAt: Date.now(),
      rebuilding: false,
      corruptRecoveryCount: 0,
      degradedReason: null
    }

    // 3. SearchIndexStatusCard (ready, degraded-memory, remote-readonly)
    const readyCardHtml = renderToStaticMarkup(
      React.createElement(SearchIndexStatusCard, {
        settingsOpen: true,
        isReadOnlyRemote: false,
        hostSessionKey: 'local',
        initialStatus: readyStatus
      })
    )
    expect(readyCardHtml).toContain('FTS5 就绪')
    expect(readyCardHtml).toContain('42 / 42')
    expect(readyCardHtml).toContain('SQLite 3.54.1')
    expect(readyCardHtml).toContain('立即重建索引')

    const degradedCardHtml = renderToStaticMarkup(
      React.createElement(SearchIndexStatusCard, {
        settingsOpen: true,
        isReadOnlyRemote: false,
        hostSessionKey: 'local',
        initialStatus: {
          ...readyStatus,
          state: 'degraded-memory',
          engine: 'memory-fallback',
          corruptRecoveryCount: 2,
          degradedReason: 'SQLITE_CORRUPT: database disk image is malformed'
        }
      })
    )
    expect(degradedCardHtml).toContain('内存降级')
    expect(degradedCardHtml).toContain('SQLITE_CORRUPT')
    expect(degradedCardHtml).toContain('累计自动自愈 2 次')

    const remoteCardHtml = renderToStaticMarkup(
      React.createElement(SearchIndexStatusCard, {
        settingsOpen: true,
        isReadOnlyRemote: true,
        hostSessionKey: 'remote-1',
        disabledReason: '远端只读模式禁用索引管理'
      })
    )
    expect(remoteCardHtml).toMatch(/data-testid="search-index-rebuild-btn"[^>]*disabled=""/)
    expect(remoteCardHtml).toContain('远端只读模式禁用索引管理')

    // 4. GlobalSessionSearchModal compact engine badges
    expect(resolveSearchEngineBadge({ searchEngine: 'fts5', indexState: 'ready' })).toMatchObject({
      label: 'FTS5',
      tone: 'fts5'
    })
    expect(
      resolveSearchEngineBadge({ searchEngine: 'fts5-hybrid', indexState: 'ready' })
    ).toMatchObject({
      label: 'FTS5',
      tone: 'fts5'
    })
    expect(
      resolveSearchEngineBadge({ searchEngine: 'fts5', indexState: 'indexing' })
    ).toMatchObject({
      label: '建索引中',
      tone: 'indexing'
    })
    expect(
      resolveSearchEngineBadge({ searchEngine: 'memory-fallback', indexState: 'degraded-memory' })
    ).toMatchObject({
      label: '内存降级',
      tone: 'fallback'
    })

    // 5. WorkbenchSettingsTab thin mount verification
    const workbenchSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/settings/WorkbenchSettingsTab.tsx'),
      'utf8'
    )
    expect(workbenchSrc).toContain('DoctorDiagnosticZipControls')
    expect(workbenchSrc).toContain('SearchIndexStatusCard')
    expect(workbenchSrc).toContain('doctorReport.searchIndex')
  })
})
