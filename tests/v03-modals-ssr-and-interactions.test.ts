import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  return {
    ...actual,
    create: <T,>(initializer: import('zustand').StateCreator<T>) => {
      const api = actual.createStore(initializer)
      const useBoundStore = <U = T>(selector: (state: T) => U = (s) => s as unknown as U) =>
        React.useSyncExternalStore(
          api.subscribe,
          () => selector(api.getState()),
          () => selector(api.getState())
        )
      return Object.assign(useBoundStore, api)
    }
  }
})

const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

const workspaceStoreModPath = '../src/renderer/stores/workspaceStore'
const remoteHostStoreModPath = '../src/renderer/stores/remoteHostStore'
const orchestrationModalModPath = '../src/renderer/components/orchestration/OrchestrationTopologyModal'
const runbookModalModPath = '../src/renderer/components/orchestration/RunbookCenterModal'

interface StoreAccessor {
  getState: () => Record<string, unknown>
  getInitialState: () => Record<string, unknown>
  setState: (partial: Record<string, unknown>) => void
}

let useWorkspaceStore: StoreAccessor
let useRemoteHostStore: StoreAccessor
let OrchestrationTopologyModal: React.FC
let RunbookCenterModal: React.FC

beforeAll(async () => {
  const wsMod = (await import(workspaceStoreModPath)) as { useWorkspaceStore: StoreAccessor }
  const rhMod = (await import(remoteHostStoreModPath)) as { useRemoteHostStore: StoreAccessor }
  const orchMod = (await import(orchestrationModalModPath)) as {
    OrchestrationTopologyModal: React.FC
  }
  const rbMod = (await import(runbookModalModPath)) as { RunbookCenterModal: React.FC }
  useWorkspaceStore = wsMod.useWorkspaceStore
  useRemoteHostStore = rhMod.useRemoteHostStore
  OrchestrationTopologyModal = orchMod.OrchestrationTopologyModal
  RunbookCenterModal = rbMod.RunbookCenterModal
})

beforeEach(() => {
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState())
  useRemoteHostStore.setState(useRemoteHostStore.getInitialState())
})

afterEach(() => {
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState())
  useRemoteHostStore.setState(useRemoteHostStore.getInitialState())
})

describe('v0.3.0 Modals SSR render & store state transitions', () => {
  it('renders OrchestrationTopologyModal cleanly in closed and open states and manages focus session state', () => {
    expect(renderToStaticMarkup(React.createElement(OrchestrationTopologyModal))).toBe('')

    useWorkspaceStore.setState({ activeSessionId: 'sess-active-1' })
    const openFn = useWorkspaceStore.getState().openOrchestrationModal as (
      focusSessionId?: string | null
    ) => void
    openFn()
    expect(useWorkspaceStore.getState().orchestrationModalOpen).toBe(true)
    expect(useWorkspaceStore.getState().orchestrationFocusSessionId).toBe('sess-active-1')

    openFn('sess-explicit-2')
    expect(useWorkspaceStore.getState().orchestrationFocusSessionId).toBe('sess-explicit-2')

    const html = renderToStaticMarkup(React.createElement(OrchestrationTopologyModal))
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('多会话编排拓扑与聚合审阅台')
    expect(html).toContain('编排树 (0)')
    expect(html).toContain('含已归档')

    const closeFn = useWorkspaceStore.getState().closeOrchestrationModal as () => void
    closeFn()
    expect(useWorkspaceStore.getState().orchestrationModalOpen).toBe(false)
  })

  it('renders RunbookCenterModal cleanly for host and remote-controlled clients', () => {
    expect(renderToStaticMarkup(React.createElement(RunbookCenterModal))).toBe('')

    const setOpen = useWorkspaceStore.getState().setRunbookModalOpen as (open: boolean) => void
    setOpen(true)
    expect(useWorkspaceStore.getState().runbookModalOpen).toBe(true)

    // Desktop local host mode must render host-only "新建模板" button
    useRemoteHostStore.setState({ mode: 'local-ipc', connectionState: null })
    const hostHtml = renderToStaticMarkup(React.createElement(RunbookCenterModal))
    expect(hostHtml).toContain('role="dialog"')
    expect(hostHtml).toContain('aria-modal="true"')
    expect(hostHtml).toContain('本地结构化 Runbook 编排工作台')
    expect(hostHtml).toContain('新建模板')
    expect(hostHtml).toContain('模板库 (0)')
    expect(hostHtml).toContain('运行记录 (0)')

    // Remote client must not render host-only "新建模板" button
    useRemoteHostStore.setState({
      mode: 'remote-ws',
      connectionState: {
        status: 'connected',
        policy: {
          allowRemoteDiscard: false,
          forceApprovalForRemote: true,
          allowRemoteTurbo: false,
          allowRemoteTerminal: false,
          allowRemoteMobileTerminal: false,
          allowRemoteQuickEdit: false,
          allowRemoteWorktree: false,
          allowRemoteExternalIde: false,
          deviceKind: 'remote-desktop'
        }
      }
    })
    const remoteHtml = renderToStaticMarkup(React.createElement(RunbookCenterModal))
    expect(remoteHtml).toContain('本地结构化 Runbook 编排工作台')
    expect(remoteHtml).not.toContain('新建模板')

    setOpen(false)
    expect(useWorkspaceStore.getState().runbookModalOpen).toBe(false)
  })

  it('verifies OrchestrationTopologyModal child-node abort confirmation, cancel button, and in-flight disabled guards in real Electron Chromium DOM', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-v03-orch-dom-'))
    const repoRoot = path.resolve(__dirname, '..')
    try {
      const entryJsx = path.join(tmpRoot, 'entry.jsx')
      const modalImport = path
        .join(repoRoot, 'src/renderer/components/orchestration/OrchestrationTopologyModal.tsx')
        .replace(/\\/g, '/')
      const wsImport = path
        .join(repoRoot, 'src/renderer/stores/workspaceStore.ts')
        .replace(/\\/g, '/')
      const transportImport = path
        .join(repoRoot, 'src/renderer/transport/ElectronIpcTransport.ts')
        .replace(/\\/g, '/')

      fs.writeFileSync(
        entryJsx,
        `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { OrchestrationTopologyModal } from ${JSON.stringify(modalImport)}
import { useWorkspaceStore } from ${JSON.stringify(wsImport)}
import { setActiveTransport } from ${JSON.stringify(transportImport)}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, hint) {
  for (let i = 0; i < 150; i++) {
    const val = pred()
    if (val) return val
    await sleep(15)
  }
  throw new Error('Timed out waiting for: ' + hint)
}

const makeSnapshot = (childRunning) => ({
  focusSessionId: 'root-1',
  summary: {
    rootSessionId: 'root-1',
    rootTitle: 'Coordinator Root',
    rootProjectId: 'p1',
    rootProjectName: 'DemoProj',
    rootEngine: 'agy',
    runbookRunId: null,
    totalNodes: 2,
    runningCount: childRunning ? 1 : 0,
    waitingApprovalCount: 0,
    errorCount: 0,
    idleCount: childRunning ? 1 : 2,
    totalChangedFiles: 0,
    totalConflictFiles: 0,
    totalPendingApprovals: 0,
    totalTokens: 500,
    hasActiveWork: childRunning,
    updatedAt: Date.now(),
    truncated: false,
    cycleDetected: false
  },
  nodes: [
    {
      sessionId: 'root-1',
      parentSessionId: null,
      dispatchKind: null,
      depth: 0,
      childSessionIds: ['child-1'],
      projectId: 'p1',
      projectName: 'DemoProj',
      title: 'Coordinator Root',
      engine: 'agy',
      model: null,
      mode: 'approve-edits',
      status: 'idle',
      archived: false,
      pinned: false,
      createdAt: 1,
      lastActiveAt: 10,
      dispatchedAt: null,
      runbookRunId: null,
      runbookStepId: null,
      worktreePath: null,
      worktreeBranch: null,
      worktreeMergeStatus: null,
      hasActiveTurn: false,
      stalledSince: null,
      lastActivityLabel: null,
      activeToolCount: 0,
      pendingApprovalsCount: 0,
      changedFilesCount: 0,
      conflictFilesCount: 0,
      addedLineCount: 0,
      removedLineCount: 0,
      settledTokens: 200,
      inFlightTokens: 0,
      totalTokens: 200,
      contextUsed: null,
      contextWindow: null,
      contextRatio: null
    },
    {
      sessionId: 'child-1',
      parentSessionId: 'root-1',
      dispatchKind: 'mcp-create',
      depth: 1,
      childSessionIds: [],
      projectId: 'p1',
      projectName: 'DemoProj',
      title: 'Worker Child',
      engine: 'codex',
      model: null,
      mode: 'approve-edits',
      status: childRunning ? 'running' : 'idle',
      archived: false,
      pinned: false,
      createdAt: 2,
      lastActiveAt: 20,
      dispatchedAt: 2,
      runbookRunId: null,
      runbookStepId: null,
      worktreePath: null,
      worktreeBranch: null,
      worktreeMergeStatus: null,
      hasActiveTurn: childRunning,
      stalledSince: null,
      lastActivityLabel: null,
      activeToolCount: childRunning ? 1 : 0,
      pendingApprovalsCount: 0,
      changedFilesCount: 0,
      conflictFilesCount: 0,
      addedLineCount: 0,
      removedLineCount: 0,
      settledTokens: 0,
      inFlightTokens: childRunning ? 300 : 0,
      totalTokens: 300,
      contextUsed: null,
      contextWindow: null,
      contextRatio: null
    }
  ],
  aggregatedDiffs: [],
  aggregatedApprovals: []
})

window.runCheck = async () => {
  let childRunning = true
  const abortedTargets = []
  let releaseAbort = null

  setActiveTransport({
    listActiveOrchestrationTrees: async () => [makeSnapshot(childRunning).summary],
    getOrchestrationTree: async () => makeSnapshot(childRunning),
    abortOrchestrationSubtree: async (targetId) => {
      abortedTargets.push(targetId)
      await new Promise((resolve) => {
        releaseAbort = resolve
      })
      childRunning = false
      return {
        rootSessionId: targetId,
        visitedSessionIds: [targetId],
        abortedSessionIds: [targetId],
        skippedSessionIds: [],
        failed: []
      }
    }
  }, 'local-ipc')

  useWorkspaceStore.setState({
    orchestrationModalOpen: true,
    orchestrationFocusSessionId: 'root-1'
  })

  const root = createRoot(document.getElementById('root'))
  root.render(React.createElement(OrchestrationTopologyModal))

  const findBtn = (text) =>
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)

  // 1. Child row renders 止损子树 alongside top-bar 一键止损
  const childStopBtn = await until(() => findBtn('止损子树'), '止损子树 button')
  const rootStopBtn = findBtn('一键止损')
  if (!rootStopBtn) throw new Error('Expected top-bar 一键止损 button')

  // 2. Clicking 止损子树 reveals 确认中止子树 + 取消
  childStopBtn.click()
  const confirmChildBtn = await until(() => findBtn('确认中止子树'), '确认中止子树 button')
  const cancelChildBtn = findBtn('取消')
  if (!cancelChildBtn) throw new Error('Expected sibling 取消 button next to 确认中止子树')

  // 3. Clicking 取消 restores 止损子树 without invoking abortOrchestrationSubtree
  cancelChildBtn.click()
  const restoredStopBtn = await until(() => findBtn('止损子树'), 'restored 止损子树 after cancel')
  if (findBtn('确认中止子树')) throw new Error('确认中止子树 should disappear after cancel')
  if (abortedTargets.length !== 0) throw new Error('abort should not run when cancelled')

  // 4. Re-open confirmation and confirm -> all abort/cancel/trigger buttons disabled while in-flight
  restoredStopBtn.click()
  const confirmAgain = await until(() => findBtn('确认中止子树'), '确认中止子树 second time')
  confirmAgain.click()
  await until(() => releaseAbort !== null, 'abortOrchestrationSubtree in-flight')

  const inFlightConfirm = findBtn('确认中止子树')
  const inFlightCancel = findBtn('取消')
  const inFlightRootTrigger = findBtn('一键止损')
  if (!inFlightConfirm?.disabled) throw new Error('确认中止子树 must be disabled while aborting')
  if (!inFlightCancel?.disabled) throw new Error('取消 must be disabled while aborting')
  if (!inFlightRootTrigger?.disabled) throw new Error('一键止损 must be disabled while aborting')

  // 5. Resolve abort -> tree refreshes to idle and abort target matches child-1
  releaseAbort()
  await until(() => !findBtn('止损子树') && !findBtn('一键止损'), 'idle tree after abort')
  if (JSON.stringify(abortedTargets) !== JSON.stringify(['child-1'])) {
    throw new Error('Unexpected abort targets: ' + JSON.stringify(abortedTargets))
  }
  root.unmount()
  return 'ORCH_DOM_OK'
}
`,
        'utf8'
      )

      const req = createRequire(import.meta.url)
      const webDir = path.join(tmpRoot, 'web')
      await build({
        configFile: false,
        root: repoRoot,
        logLevel: 'silent',
        resolve: {
          alias: {
            '@shared': path.join(repoRoot, 'src/shared'),
            '@core': path.join(repoRoot, 'src/core'),
            '@renderer': path.join(repoRoot, 'src/renderer'),
            react: path.dirname(req.resolve('react/package.json')),
            'react-dom': path.dirname(req.resolve('react-dom/package.json'))
          }
        },
        esbuild: { jsxDev: false },
        define: { 'process.env.NODE_ENV': JSON.stringify('production') },
        build: {
          outDir: webDir,
          lib: {
            entry: entryJsx,
            name: 'OrchDomCheck',
            formats: ['iife'],
            fileName: () => 'bundle.js'
          }
        }
      })

      fs.writeFileSync(
        path.join(webDir, 'index.html'),
        '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="./bundle.js"></script>',
        'utf8'
      )
      const mainCjs = path.join(tmpRoot, 'main.cjs')
      fs.writeFileSync(
        mainCjs,
        `
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
app.setPath('userData', path.join(__dirname, 'profile'))
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 760,
    webPreferences: { sandbox: true, backgroundThrottling: false }
  })
  const errors = []
  win.webContents.on('console-message', (ev) => {
    if (ev.level === 'error') errors.push(ev.message)
  })
  try {
    await win.loadFile(path.join(__dirname, 'web', 'index.html'))
    const res = await win.webContents.executeJavaScript('window.runCheck()')
    if (errors.length > 0) throw new Error(errors.join('; '))
    console.log(res)
    win.destroy()
    app.exit(0)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    win.destroy()
    app.exit(1)
  }
})
`,
        'utf8'
      )

      const electronBin = createRequire(import.meta.url)('electron') as string
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(electronBin, [mainCjs], { windowsHide: true, timeout: 30_000 }, (err, out, serr) => {
          if (err) reject(new Error(serr || out || err.message))
          else resolve(out)
        })
      })
      expect(stdout).toContain('ORCH_DOM_OK')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }, 45_000)
})
