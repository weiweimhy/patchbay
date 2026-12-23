import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { computeSha256Hex } from '@core/files/QuickEditCodec'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { EventEnvelope } from '@shared/events'
import {
  IPC_DESKTOP_EVENT_CHANNEL,
  IPC_INVOKE_CHANNEL,
  type DesktopHostEvent,
  type IpcInvokePayload,
  type IpcInvokeResponse
} from '@shared/ipc'
import type {
  FileContentResult,
  FileDiffView,
  FileTreeEntry,
  VcsFileDiff,
  VcsFileStatus,
  WriteProjectFileInput,
  WriteProjectFileResult
} from '@shared/types'
import { createQuickEditLifecycleCoordinator } from '@renderer/utils/quickEditLifecycle'

const workbenchStoreModPath = '@renderer/stores/workbenchStore'
async function loadWorkbenchStoreModule() {
  return await import(workbenchStoreModPath)
}

const electronMockState = vi.hoisted(() => {
  const invokeHandlers = new Map<
    string,
    (evt: unknown, payload: IpcInvokePayload) => Promise<IpcInvokeResponse>
  >()
  const onListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const fromWebContentsMap = new Map<unknown, unknown>()
  return { invokeHandlers, onListeners, fromWebContentsMap }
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
  dialog: {},
  nativeImage: {}
}))

import { registerIpcBridge } from '../src/main/ipc/registerIpc'
import type { BrowserWindow } from 'electron'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(prefix = 'patchbay-p146-git-'): string {
  const repoDir = makeTempDir(prefix)
  execFileSync('git', ['init'], { cwd: repoDir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoDir })
  return repoDir
}

function createFakeAgyAdapter(
  onPrompt: (sessionId: string, callbacks: AgentAdapterCallbacks) => void | Promise<void>
): IAgentAdapter {
  return {
    engine: 'agy',
    async ensureSession() {
      return 'ext-p146-session'
    },
    async sendPrompt(params, callbacks) {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-p146' })
      await onPrompt(params.sessionId, callbacks)
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-p146',
        stopReason: 'end_turn'
      })
    },
    async setMode() {},
    async respondApproval() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession() {},
    async disposeAll() {}
  }
}

class FakeWindow {
  readonly webContents: EventEmitter & {
    mainFrame: { send: ReturnType<typeof vi.fn> }
    isDestroyed: () => boolean
    send: ReturnType<typeof vi.fn>
  }
  constructor() {
    const wc = new EventEmitter() as EventEmitter & {
      mainFrame: { send: ReturnType<typeof vi.fn> }
      isDestroyed: () => boolean
      send: ReturnType<typeof vi.fn>
    }
    wc.mainFrame = { send: vi.fn() }
    wc.isDestroyed = () => false
    wc.send = vi.fn()
    this.webContents = wc
  }
  isDestroyed(): boolean {
    return false
  }
}

function makeEditableFile(
  relPath: string,
  content: string,
  overrides?: Partial<FileContentResult>
): FileContentResult {
  const sha = overrides?.sha256 ?? computeSha256Hex(Buffer.from(content, 'utf8'))
  return {
    relPath,
    absPath: `D:\\repo\\${relPath.replace(/\//g, '\\')}`,
    content,
    encoding: 'utf-8',
    lineEnding: content.includes('\r\n') ? 'CRLF' : 'LF',
    eolKind: content.includes('\r\n') ? 'CRLF' : content.includes('\n') ? 'LF' : 'none',
    sha256: sha,
    editability: { allowed: true },
    isBinary: false,
    truncated: false,
    lineCount: content ? content.split(/\r?\n/).length : 0,
    mtimeMs: 1000,
    ...overrides
  }
}

function makeDiffView(
  relPath: string,
  source: 'vcs' | 'session',
  diskContent: string,
  baselineContent = 'base\n'
): FileDiffView {
  return {
    relPath,
    baselineSource: source,
    baselineState: 'snapshot',
    baselineContent,
    diskContent,
    baselineExists: true,
    diskExists: true,
    isBinary: false,
    canMutate: true,
    diskSha256: computeSha256Hex(Buffer.from(diskContent, 'utf8')),
    lineEnding: 'LF',
    diskMtimeMs: 2000,
    hunks:
      baselineContent === diskContent
        ? []
        : [
            {
              id: 'h0',
              index: 0,
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              removedLines: [baselineContent.trimEnd()],
              addedLines: [diskContent.trimEnd()]
            }
          ],
    canUndo: false,
    externalConflict: false
  }
}

function makeFileEntry(relPath: string, isDirectory = false, size = 10): FileTreeEntry {
  return {
    name: relPath.split('/').pop() || relPath,
    relPath,
    isDirectory,
    size,
    mtimeMs: 1000
  }
}

function makeMockDeps(overrides?: Record<string, unknown>) {
  return {
    listDirectory: vi.fn(async (_projectId: string, relDir = '', _wt?: string | null) => {
      if (relDir === '') {
        return [makeFileEntry('src', true, 0), makeFileEntry('docs', true, 0), makeFileEntry('README.md', false, 12)]
      }
      if (relDir === 'src') {
        return [makeFileEntry('src/app.ts', false, 42)]
      }
      return []
    }),
    readProjectFile: vi.fn(
      async (_projectId: string, relPath: string, worktreePath?: string | null) =>
        makeEditableFile(relPath, `disk(${worktreePath ?? 'main'}):${relPath}\n`)
    ),
    writeProjectFile: vi.fn(
      async (input: WriteProjectFileInput): Promise<WriteProjectFileResult> => ({
        ok: true,
        changed: true,
        file: makeEditableFile(input.relPath, input.content, { mtimeMs: 3000 })
      })
    ),
    getFileDiff: vi.fn(
      async (
        _projectId: string,
        relPath: string,
        opts: { sessionId?: string | null; source: 'vcs' | 'session'; worktreePath?: string | null }
      ): Promise<FileDiffView> =>
        makeDiffView(relPath, opts.source, `refreshed(${opts.source}:${opts.worktreePath ?? 'main'})\n`)
    ),
    getVcsKind: vi.fn(async () => 'git' as const),
    getVcsBranch: vi.fn(async () => 'main'),
    getVcsStatus: vi.fn(async (): Promise<VcsFileStatus[]> => [
      { relPath: 'src/app.ts', status: 'modified', staged: false }
    ]),
    getVcsLog: vi.fn(async () => []),
    getVcsCommitDiff: vi.fn(async () => []),
    getVcsBlame: vi.fn(async () => []),
    listTerminals: vi.fn(async () => []),
    createTerminal: vi.fn(async (projectId: string) => ({
      terminalId: 't1',
      projectId,
      title: 'Shell',
      shell: 'pwsh.exe',
      cwd: 'D:\\repo',
      alive: true,
      createdAt: 1000
    })),
    closeTerminal: vi.fn(async () => {}),
    ...overrides
  }
}

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 15))
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  electronMockState.invokeHandlers.clear()
  electronMockState.onListeners.clear()
  electronMockState.fromWebContentsMap.clear()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P14.6 onProjectFileSaved observer sync (VCS / parent tree / Diff / Worktree / stale reads)', () => {
  it('computes POSIX parent relative directories accurately', async () => {
    const { getParentRelDir } = await loadWorkbenchStoreModule()
    expect(getParentRelDir('README.md')).toBe('')
    expect(getParentRelDir('src/app.ts')).toBe('src')
    expect(getParentRelDir('src\\nested\\deep\\file.ts')).toBe('src/nested/deep')
    expect(getParentRelDir('/src/file.ts')).toBe('src')
  })

  it('runs lightweight VCS status refresh, local parent dir refresh, and open Workspace/Session Diff refresh without touching Commit Diff, Commit Log, expandedDirs, or scroll', async () => {
    const {
      createWorkbenchStore,
      makeCommitDiffViewKey,
      makeDiffViewKey,
      makeQuickEditScopeKey
    } = await loadWorkbenchStoreModule()
    const updatedSrcEntries = [makeFileEntry('src/app.ts', false, 99)]
    const deps = makeMockDeps({
      listDirectory: vi.fn(async (_pid: string, relDir = '') => {
        if (relDir === 'src') return updatedSrcEntries
        if (relDir === 'docs') return [makeFileEntry('docs/guide.md', false, 20)]
        return [makeFileEntry('src', true, 0), makeFileEntry('docs', true, 0)]
      })
    })
    const store = createWorkbenchStore(deps)
    const projectId = 'proj-1'

    // Seed loaded directory tree (root, src, docs all expanded), scroll snapshot, and open tabs
    await store.getState().loadDirectory(projectId, '')
    await store.getState().loadDirectory(projectId, 'src')
    await store.getState().loadDirectory(projectId, 'docs')
    store.setState((state: { byProject: Record<string, Record<string, unknown>> }) => ({
      byProject: {
        ...state.byProject,
        [projectId]: {
          ...state.byProject[projectId],
          vcsKind: 'git',
          expandedDirs: { src: true, docs: true },
          tabScrollById: {
            'builtin:files': { scrollTop: 240, scrollLeft: 0, updatedAt: 100 },
            'preview:src/app.ts': { scrollTop: 120, scrollLeft: 8, updatedAt: 100 }
          }
        }
      }
    }))

    // Open preview tab for src/app.ts
    await store.getState().openFilePreview(projectId, 'src/app.ts')
    // Open workspace Diff tab (vcs mode) for src/app.ts AND also seed an alternate cached session diff + historical commit diff
    await store.getState().openDiffTab(projectId, 'src/app.ts', { source: 'vcs' })
    const commitDiff: VcsFileDiff = {
      relPath: 'src/app.ts',
      status: 'modified',
      oldContent: 'old commit\n',
      newContent: 'new commit\n',
      patchText: '@@ -1,1 +1,1 @@\n-old commit\n+new commit\n'
    }
    store.getState().openCommitFileDiffTab(projectId, 'abc1234', commitDiff)

    const staleSessionKey = makeDiffViewKey('src/app.ts', 'session', 'sess-old')
    const commitKey = makeCommitDiffViewKey('abc1234', 'src/app.ts')
    store.getState().updateDiffView(
      projectId,
      staleSessionKey,
      makeDiffView('src/app.ts', 'session', 'stale-session-disk\n')
    )

    // Enter Quick Edit & modify text
    const scopeKey = makeQuickEditScopeKey(projectId, null, 'src/app.ts')
    const initialFile = store.getState().byProject[projectId]!.fileContentByPath['src/app.ts']!
    store.getState().enterQuickEdit(projectId, 'src/app.ts', { file: initialFile })
    store.getState().updateQuickEditDraft(scopeKey, 'const edited = true\n')

    // Reset call counters right before saving
    deps.listDirectory.mockClear()
    deps.getVcsStatus.mockClear()
    deps.getVcsLog.mockClear()
    deps.getVcsBlame.mockClear()
    deps.getVcsCommitDiff.mockClear()
    deps.getFileDiff.mockClear()

    // Save via store (shared exit for toolbar save and lifecycle coordinator save)
    const res = await store.getState().saveQuickEditDraft(scopeKey)
    expect(res.ok).toBe(true)
    await flushAsyncWork()

    // 1. Lightweight VCS status refreshed; full Commit Log / Blame / CommitDiff NEVER called
    expect(deps.getVcsStatus).toHaveBeenCalledTimes(1)
    expect(deps.getVcsStatus).toHaveBeenCalledWith(projectId)
    expect(deps.getVcsLog).not.toHaveBeenCalled()
    expect(deps.getVcsBlame).not.toHaveBeenCalled()
    expect(deps.getVcsCommitDiff).not.toHaveBeenCalled()

    // 2. Local parent directory ('src') ONLY refreshed — root ('') and sibling ('docs') NOT refetched
    expect(deps.listDirectory).toHaveBeenCalledTimes(1)
    expect(deps.listDirectory).toHaveBeenCalledWith(projectId, 'src')
    const projAfter = store.getState().byProject[projectId]!
    expect(projAfter.treeByDir['src']).toEqual(updatedSrcEntries)
    expect(projAfter.expandedDirs).toEqual({ src: true, docs: true })
    expect(projAfter.loadingDirs['src']).toBeUndefined()
    expect(projAfter.tabScrollById['builtin:files']?.scrollTop).toBe(240)
    expect(projAfter.tabScrollById['preview:src/app.ts']?.scrollTop).toBe(120)

    // 3. Matching open Workspace Diff tab refreshed; stale alternate non-commit Diff evicted; Commit Diff untouched
    expect(deps.getFileDiff).toHaveBeenCalledTimes(1)
    expect(deps.getFileDiff).toHaveBeenCalledWith(projectId, 'src/app.ts', {
      source: 'vcs',
      sessionId: null,
      worktreePath: null
    })
    const vcsKey = makeDiffViewKey('src/app.ts', 'vcs', null)
    expect(projAfter.diffViewByKey[vcsKey]?.diskContent).toBe('refreshed(vcs:main)\n')
    expect(projAfter.diffViewByKey[staleSessionKey]).toBeUndefined()
    expect(projAfter.diffViewByKey[commitKey]?.diskContent).toBe('new commit\n')
  })

  it('refreshes open Session Diff tabs on save and skips parent directory fetch when parent dir is not loaded', async () => {
    const { createWorkbenchStore, makeDiffViewKey, makeQuickEditScopeKey } =
      await loadWorkbenchStoreModule()
    const deps = makeMockDeps()
    const store = createWorkbenchStore(deps)
    const projectId = 'proj-sess'

    // Load only root '', NOT 'deep/sub'
    await store.getState().loadDirectory(projectId, '')
    await store.getState().openFilePreview(projectId, 'deep/sub/mod.ts')
    await store.getState().openDiffTab(projectId, 'deep/sub/mod.ts', {
      source: 'session',
      sessionId: 'sess-1'
    })

    const scopeKey = makeQuickEditScopeKey(projectId, null, 'deep/sub/mod.ts')
    store.getState().enterQuickEdit(projectId, 'deep/sub/mod.ts')
    store.getState().updateQuickEditDraft(scopeKey, 'export const v = 2\n')

    deps.listDirectory.mockClear()
    deps.getFileDiff.mockClear()

    const res = await store.getState().saveQuickEditDraft(scopeKey)
    expect(res.ok).toBe(true)
    await flushAsyncWork()

    // Parent dir 'deep/sub' was never expanded/loaded, so listDirectory must NOT be called
    expect(deps.listDirectory).not.toHaveBeenCalled()
    // Open session Diff tab IS refreshed with sessionId preserved
    expect(deps.getFileDiff).toHaveBeenCalledTimes(1)
    expect(deps.getFileDiff).toHaveBeenCalledWith(projectId, 'deep/sub/mod.ts', {
      source: 'session',
      sessionId: 'sess-1',
      worktreePath: null
    })
    const sessionKey = makeDiffViewKey('deep/sub/mod.ts', 'session', 'sess-1')
    expect(store.getState().byProject[projectId]!.diffViewByKey[sessionKey]?.diskContent).toBe(
      'refreshed(session:main)\n'
    )
  })

  it('invalidates in-flight stale preview reads and skips observer refreshes on no-op (changed: false) saves', async () => {
    const { createWorkbenchStore, makeQuickEditScopeKey } = await loadWorkbenchStoreModule()
    let resolveStaleRead!: (file: FileContentResult) => void
    let readCall = 0
    const deps = makeMockDeps({
      readProjectFile: vi.fn(async (_pid: string, relPath: string) => {
        readCall += 1
        if (readCall === 1) {
          return makeEditableFile(relPath, 'v0\n')
        }
        return await new Promise<FileContentResult>((resolve) => {
          resolveStaleRead = resolve
        })
      }),
      writeProjectFile: vi.fn(async (input: WriteProjectFileInput): Promise<WriteProjectFileResult> => {
        if (input.content === 'v0-noop\n') {
          return {
            ok: true,
            changed: false,
            file: makeEditableFile(input.relPath, 'v0\n', { mtimeMs: 1000 })
          }
        }
        return {
          ok: true,
          changed: true,
          file: makeEditableFile(input.relPath, input.content, { mtimeMs: 4000 })
        }
      })
    })

    const store = createWorkbenchStore(deps)
    const projectId = 'proj-stale'
    await store.getState().openFilePreview(projectId, 'a.ts')
    const scopeKey = makeQuickEditScopeKey(projectId, null, 'a.ts')
    store.getState().enterQuickEdit(projectId, 'a.ts')

    // Start a slow external preview read that will resolve AFTER save completes
    const staleReadPromise = store.getState().refreshFilePreview(projectId, 'a.ts')

    // Save new content while stale read is still in flight
    store.getState().updateQuickEditDraft(scopeKey, 'v1-saved\n')
    const saved = await store.getState().saveQuickEditDraft(scopeKey)
    expect(saved.ok).toBe(true)

    // Now resolve the stale read with obsolete content — must be discarded by previewSeq
    resolveStaleRead(makeEditableFile('a.ts', 'stale-v0\n'))
    await staleReadPromise
    expect(store.getState().byProject[projectId]!.fileContentByPath['a.ts']?.content).toBe(
      'v1-saved\n'
    )

    // Verify no-op save (changed: false) does NOT trigger VCS/tree/Diff refresh
    deps.getVcsStatus.mockClear()
    deps.listDirectory.mockClear()
    deps.getFileDiff.mockClear()
    store.getState().updateQuickEditDraft(scopeKey, 'v0-noop\n')
    const noopRes = await store.getState().saveQuickEditDraft(scopeKey)
    expect(noopRes.ok && !noopRes.changed).toBe(true)
    await flushAsyncWork()
    expect(deps.getVcsStatus).not.toHaveBeenCalled()
    expect(deps.listDirectory).not.toHaveBeenCalled()
    expect(deps.getFileDiff).not.toHaveBeenCalled()
  })

  it('isolates Worktree scopes when saving a file outside the currently selected Worktree', async () => {
    const { createWorkbenchStore, makePreviewCacheKey, makeQuickEditScopeKey } =
      await loadWorkbenchStoreModule()
    const deps = makeMockDeps()
    const store = createWorkbenchStore(deps)
    const projectId = 'proj-wt'
    const wtPath = 'D:\\repo-wt-feature'

    // Open main repo file & enter Quick Edit
    await store.getState().openFilePreview(projectId, 'src/shared.ts', { worktreePath: null })
    const mainScopeKey = makeQuickEditScopeKey(projectId, null, 'src/shared.ts')
    store.getState().enterQuickEdit(projectId, 'src/shared.ts', { worktreePath: null })
    store.getState().updateQuickEditDraft(mainScopeKey, 'main-edited\n')

    // Switch active Worktree switcher to linked worktree & load its tree + preview + diff
    store.getState().setSelectedWorktree(projectId, wtPath)
    await store.getState().loadDirectory(projectId, 'src')
    await store.getState().openFilePreview(projectId, 'src/shared.ts', { worktreePath: wtPath })
    await store.getState().openDiffTab(projectId, 'src/shared.ts', {
      source: 'vcs',
      worktreePath: wtPath
    })

    deps.getVcsStatus.mockClear()
    deps.listDirectory.mockClear()
    deps.getFileDiff.mockClear()

    // Save the main-repo draft while linked worktree is selected (e.g. via close guard)
    const res = await store.getState().saveQuickEditDraft(mainScopeKey)
    expect(res.ok).toBe(true)
    await flushAsyncWork()

    // Main-repo preview cache IS updated; linked worktree preview cache is untouched
    const mainCacheKey = makePreviewCacheKey('src/shared.ts', null, false)
    const wtCacheKey = makePreviewCacheKey('src/shared.ts', wtPath, false)
    const proj = store.getState().byProject[projectId]!
    expect(proj.fileContentByPath[mainCacheKey]?.content).toBe('main-edited\n')
    expect(proj.fileContentByPath[wtCacheKey]?.content).toBe(`disk(${wtPath}):src/shared.ts\n`)

    // Selected linked worktree's VCS status, directory tree, and Diff tab MUST NOT be refreshed
    expect(deps.getVcsStatus).not.toHaveBeenCalled()
    expect(deps.listDirectory).not.toHaveBeenCalled()
    expect(deps.getFileDiff).not.toHaveBeenCalled()
  })

  it('triggers identical onProjectFileSaved observer linkage when saving through quickEditLifecycle close coordinator', async () => {
    const { createWorkbenchStore, makePreviewTabId, makeQuickEditScopeKey } =
      await loadWorkbenchStoreModule()
    const deps = makeMockDeps()
    const store = createWorkbenchStore(deps)
    const projectId = 'proj-lifecycle'

    await store.getState().loadDirectory(projectId, 'src')
    await store.getState().openFilePreview(projectId, 'src/app.ts')
    await store.getState().openDiffTab(projectId, 'src/app.ts', { source: 'vcs' })

    const scopeKey = makeQuickEditScopeKey(projectId, null, 'src/app.ts')
    store.getState().enterQuickEdit(projectId, 'src/app.ts')
    store.getState().updateQuickEditDraft(scopeKey, 'saved-during-close\n')

    const coordinator = createQuickEditLifecycleCoordinator({
      getTabsForProject: (pid) => store.getState().byProject[pid]?.tabs ?? [],
      getDrafts: () => store.getState().quickEditDrafts,
      saveDraft: (sk) => store.getState().saveQuickEditDraft(sk),
      discardDraft: (sk) => store.getState().discardQuickEditDraft(sk),
      closeTabNow: (pid, tid) => store.getState().closeTab(pid, tid),
      closeOtherTabsNow: (pid, tid) => store.getState().closeOtherTabs(pid, tid),
      closeTabsToRightNow: (pid, tid) => store.getState().closeTabsToRight(pid, tid),
      closeAllClosableTabsNow: (pid) => store.getState().closeAllClosableTabs(pid),
      promptChoice: vi.fn(async () => 'primary' as const),
      notifyToast: vi.fn()
    })

    deps.getVcsStatus.mockClear()
    deps.listDirectory.mockClear()
    deps.getFileDiff.mockClear()

    const previewTabId = makePreviewTabId('src/app.ts', null, false)
    const outcome = await coordinator.requestCloseTab(projectId, previewTabId)
    expect(outcome.proceed).toBe(true)
    await flushAsyncWork()

    expect(deps.getVcsStatus).toHaveBeenCalledTimes(1)
    expect(deps.listDirectory).toHaveBeenCalledWith(projectId, 'src')
    expect(deps.getFileDiff).toHaveBeenCalledTimes(1)
  })
})

describe('P14.6 Detached secondary window broadcast & cache invalidation', () => {
  it('broadcasts lightweight project.file-saved metadata ONLY to non-sender secondary windows on changed saves', async () => {
    const dataDir = makeTempDir('pb-p146-ipc-data-')
    const repoDir = makeTempDir('pb-p146-ipc-repo-')
    const absFile = path.join(repoDir, 'src', 'hello.ts')
    fs.mkdirSync(path.dirname(absFile), { recursive: true })
    fs.writeFileSync(absFile, 'const a = 1\n', 'utf8')

    const core = new PatchbayCore({ dataRoot: dataDir })
    cores.push(core)
    const project = core.createProject({ name: 'P146 IPC', rootPath: repoDir })

    const primaryWin = new FakeWindow()
    const detachedWin = new FakeWindow()
    const secondaryProjectWin = new FakeWindow()

    const disposeIpc = registerIpcBridge(core, {
      listAliveWindows: () =>
        [primaryWin, detachedWin, secondaryProjectWin] as unknown as BrowserWindow[],
      getPrimaryWindow: () => primaryWin as unknown as BrowserWindow,
      findByWebContents: (wc) => {
        const raw = wc as unknown
        if (raw === primaryWin.webContents) return primaryWin as unknown as BrowserWindow
        if (raw === detachedWin.webContents) return detachedWin as unknown as BrowserWindow
        if (raw === secondaryProjectWin.webContents) {
          return secondaryProjectWin as unknown as BrowserWindow
        }
        return null
      }
    })

    try {
      const handler = electronMockState.invokeHandlers.get(IPC_INVOKE_CHANNEL)!
      const initialSha = computeSha256Hex(Buffer.from('const a = 1\n', 'utf8'))

      // 1. No-op save (identical content -> changed: false) must NOT broadcast
      const noopRes = await handler(
        { sender: primaryWin.webContents, senderFrame: primaryWin.webContents.mainFrame },
        {
          method: 'writeProjectFile',
          args: [
            {
              projectId: project.id,
              worktreePath: null,
              relPath: 'src/hello.ts',
              expectedSha256: initialSha,
              content: 'const a = 1\n'
            } satisfies WriteProjectFileInput
          ]
        }
      )
      expect(noopRes.ok).toBe(true)
      expect((noopRes.data as WriteProjectFileResult).ok).toBe(true)
      expect(primaryWin.webContents.send).not.toHaveBeenCalled()
      expect(detachedWin.webContents.send).not.toHaveBeenCalled()
      expect(secondaryProjectWin.webContents.send).not.toHaveBeenCalled()

      // 2. Real save (changed: true) broadcasts lightweight metadata ONLY to secondary windows
      const newContent = 'const a = 2 // secret draft body never sent over broadcast\n'
      const saveRes = await handler(
        { sender: primaryWin.webContents, senderFrame: primaryWin.webContents.mainFrame },
        {
          method: 'writeProjectFile',
          args: [
            {
              projectId: project.id,
              worktreePath: null,
              relPath: 'src/hello.ts',
              expectedSha256: initialSha,
              content: newContent
            } satisfies WriteProjectFileInput
          ]
        }
      )
      expect(saveRes.ok).toBe(true)
      const writeResult = saveRes.data as Extract<WriteProjectFileResult, { ok: true }>
      expect(writeResult.ok).toBe(true)
      expect(writeResult.changed).toBe(true)

      // Primary sender does NOT receive duplicate broadcast
      expect(primaryWin.webContents.send).not.toHaveBeenCalled()
      // Both Detached workbench & secondary project window receive lightweight cache invalidation
      for (const win of [detachedWin, secondaryProjectWin]) {
        expect(win.webContents.send).toHaveBeenCalledTimes(1)
        const [channel, payload] = win.webContents.send.mock.calls[0] as [string, DesktopHostEvent]
        expect(channel).toBe(IPC_DESKTOP_EVENT_CHANNEL)
        expect(payload).toEqual({
          type: 'project.file-saved',
          projectId: project.id,
          worktreePath: null,
          relPath: 'src/hello.ts',
          sha256: writeResult.file.sha256,
          mtimeMs: writeResult.file.mtimeMs
        })
        // Never leak file contents or draft text
        expect(JSON.stringify(payload)).not.toContain('secret draft body')
        expect('content' in payload).toBe(false)
      }

      // 3. Failed save (stale SHA conflict) must NOT broadcast
      detachedWin.webContents.send.mockClear()
      const conflictRes = await handler(
        { sender: primaryWin.webContents, senderFrame: primaryWin.webContents.mainFrame },
        {
          method: 'writeProjectFile',
          args: [
            {
              projectId: project.id,
              worktreePath: null,
              relPath: 'src/hello.ts',
              expectedSha256: initialSha,
              content: 'const a = 3\n'
            } satisfies WriteProjectFileInput
          ]
        }
      )
      expect(conflictRes.ok).toBe(true)
      expect((conflictRes.data as WriteProjectFileResult).ok).toBe(false)
      expect(detachedWin.webContents.send).not.toHaveBeenCalled()
    } finally {
      disposeIpc()
    }
  })

  it('handles project.file-saved broadcast in Detached window: evicts inactive preview cache, refreshes active preview in-place, and syncs VCS/tree/Diff', async () => {
    const { createWorkbenchStore, makePreviewTabId } = await loadWorkbenchStoreModule()
    let readVersion = 1
    const deps = makeMockDeps({
      readProjectFile: vi.fn(async (_pid: string, relPath: string) =>
        makeEditableFile(relPath, `version-${readVersion}:${relPath}\n`)
      )
    })
    const detachedStore = createWorkbenchStore(deps)
    const projectId = 'proj-detached'

    // Open two preview tabs in Detached window: a.ts (inactive) and b.ts (active)
    await detachedStore.getState().loadDirectory(projectId, 'src')
    await detachedStore.getState().openFilePreview(projectId, 'src/a.ts')
    await detachedStore.getState().openFilePreview(projectId, 'src/b.ts')
    await detachedStore.getState().openDiffTab(projectId, 'src/a.ts', { source: 'vcs' })
    // Switch active tab back to src/b.ts so src/a.ts is inactive preview & src/b.ts is active preview
    detachedStore.getState().setActiveTab(projectId, makePreviewTabId('src/b.ts', null, false))

    expect(detachedStore.getState().byProject[projectId]!.fileContentByPath['src/a.ts']?.content).toBe(
      'version-1:src/a.ts\n'
    )
    expect(detachedStore.getState().byProject[projectId]!.fileContentByPath['src/b.ts']?.content).toBe(
      'version-1:src/b.ts\n'
    )

    // Simulate Primary saving inactive file src/a.ts
    readVersion = 2
    deps.readProjectFile.mockClear()
    deps.getVcsStatus.mockClear()
    deps.listDirectory.mockClear()
    deps.getFileDiff.mockClear()

    await detachedStore.getState().onProjectFileSaved({
      projectId,
      worktreePath: null,
      relPath: 'src/a.ts',
      source: 'broadcast'
    })

    // Inactive preview cache for src/a.ts is evicted without eager readProjectFile
    expect(
      detachedStore.getState().byProject[projectId]!.fileContentByPath['src/a.ts']
    ).toBeUndefined()
    expect(deps.readProjectFile).not.toHaveBeenCalled()
    // Active preview for src/b.ts remains intact
    expect(detachedStore.getState().byProject[projectId]!.fileContentByPath['src/b.ts']?.content).toBe(
      'version-1:src/b.ts\n'
    )
    // Open Diff tab for src/a.ts, VCS status, and parent dir 'src' are refreshed
    expect(deps.getFileDiff).toHaveBeenCalledWith(projectId, 'src/a.ts', {
      source: 'vcs',
      sessionId: null,
      worktreePath: null
    })
    expect(deps.getVcsStatus).toHaveBeenCalledTimes(1)
    expect(deps.listDirectory).toHaveBeenCalledWith(projectId, 'src')

    // Simulate Primary saving ACTIVE preview file src/b.ts -> refreshes in-place
    deps.readProjectFile.mockClear()
    await detachedStore.getState().onProjectFileSaved({
      projectId,
      worktreePath: null,
      relPath: 'src/b.ts',
      source: 'broadcast'
    })
    expect(deps.readProjectFile).toHaveBeenCalledWith(projectId, 'src/b.ts')
    expect(detachedStore.getState().byProject[projectId]!.fileContentByPath['src/b.ts']?.content).toBe(
      'version-2:src/b.ts\n'
    )

    // Switch back to previously evicted inactive preview tab src/a.ts -> rehydrates fresh version-2
    deps.readProjectFile.mockClear()
    const tabIdA = makePreviewTabId('src/a.ts', null, false)
    detachedStore.getState().setActiveTab(projectId, tabIdA)
    await detachedStore.getState().rehydratePreviewTab(projectId, tabIdA)
    expect(deps.readProjectFile).toHaveBeenCalledWith(projectId, 'src/a.ts')
    expect(detachedStore.getState().byProject[projectId]!.fileContentByPath['src/a.ts']?.content).toBe(
      'version-2:src/a.ts\n'
    )
  })

  it('evicts stale active preview cache when broadcast refreshFilePreview fails in Detached window', async () => {
    const { createWorkbenchStore } = await loadWorkbenchStoreModule()
    let failReads = false
    const deps = makeMockDeps({
      readProjectFile: vi.fn(async (_pid: string, relPath: string) => {
        if (failReads) {
          throw new Error('ENOENT: file removed')
        }
        return makeEditableFile(relPath, 'old-version\n')
      })
    })
    const detachedStore = createWorkbenchStore(deps)
    const projectId = 'proj-detached-err'

    await detachedStore.getState().openFilePreview(projectId, 'src/b.ts')
    expect(detachedStore.getState().byProject[projectId]!.fileContentByPath['src/b.ts']?.content).toBe(
      'old-version\n'
    )

    failReads = true
    await detachedStore.getState().onProjectFileSaved({
      projectId,
      worktreePath: null,
      relPath: 'src/b.ts',
      source: 'broadcast'
    })

    // Must not silently retain obsolete pre-save content after refresh failure
    expect(
      detachedStore.getState().byProject[projectId]!.fileContentByPath['src/b.ts']
    ).toBeUndefined()
  })

  it('wires ElectronIpcTransport.subscribeDesktopEvents and default quickEditLifecycle.bindElectronAppCloseGuard() via window.patchbayApi', async () => {
    const ipcTransportModPath = '@renderer/transport/ElectronIpcTransport'
    const quickEditLifecycleStoreModPath = '@renderer/stores/quickEditLifecycle'
    const { ElectronIpcTransport } = await import(ipcTransportModPath)
    const { quickEditLifecycle } = await import(quickEditLifecycleStoreModPath)

    const desktopListeners = new Set<(evt: DesktopHostEvent) => void>()
    const closeListeners = new Set<(req: { requestId: string; reason: 'window-close' | 'app-quit' }) => void>()
    const closeResponses: Array<{ requestId: string; action: 'reveal' | 'allow' | 'cancel' }> = []

    const hadWindow = 'window' in globalThis
    const prevWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      patchbayApi: {
        onDesktopEvent: (listener: (evt: DesktopHostEvent) => void) => {
          desktopListeners.add(listener)
          return () => desktopListeners.delete(listener)
        },
        onAppCloseRequest: (
          listener: (req: { requestId: string; reason: 'window-close' | 'app-quit' }) => void
        ) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        },
        respondAppCloseRequest: (res: { requestId: string; action: 'reveal' | 'allow' | 'cancel' }) => {
          closeResponses.push(res)
        }
      }
    }

    try {
      const ipcTransport = new ElectronIpcTransport()
      const received: DesktopHostEvent[] = []
      const unsubDesktop = ipcTransport.subscribeDesktopEvents((evt: DesktopHostEvent) =>
        received.push(evt)
      )
      const payload: DesktopHostEvent = {
        type: 'project.file-saved',
        projectId: 'proj-wire',
        worktreePath: null,
        relPath: 'src/wired.ts',
        sha256: 'a'.repeat(64),
        mtimeMs: 12345
      }
      for (const listener of desktopListeners) listener(payload)
      expect(received).toEqual([payload])
      unsubDesktop()
      expect(desktopListeners.size).toBe(0)

      // Parameterless bindElectronAppCloseGuard() uses getLocalAppCloseBridge()
      const unbindClose = quickEditLifecycle.bindElectronAppCloseGuard()
      expect(closeListeners.size).toBe(1)
      for (const listener of closeListeners) {
        listener({ requestId: 'req-p146-1', reason: 'window-close' })
      }
      expect(closeResponses).toEqual([{ requestId: 'req-p146-1', action: 'allow' }])
      unbindClose()
      expect(closeListeners.size).toBe(0)
    } finally {
      if (hadWindow) {
        ;(globalThis as Record<string, unknown>).window = prevWindow
      } else {
        delete (globalThis as Record<string, unknown>).window
      }
    }
  })
})

describe('P14.6 Concurrency & lifecycle race regressions', () => {
  it('clears loadingDirs when onProjectFileSaved supersedes an in-flight loadDirectory (both resolve and reject paths)', async () => {
    const { createWorkbenchStore } = await loadWorkbenchStoreModule()
    let resolveLoad1!: (entries: FileTreeEntry[]) => void
    let resolveSaveRefresh1!: (entries: FileTreeEntry[]) => void
    let resolveLoad2!: (entries: FileTreeEntry[]) => void
    let rejectSaveRefresh2!: (err: Error) => void
    let callIdx = 0

    const deps = makeMockDeps({
      listDirectory: vi.fn((_pid: string, relDir = '') => {
        if (relDir !== 'src') return Promise.resolve([])
        callIdx += 1
        if (callIdx === 1) return Promise.resolve([makeFileEntry('src/app.ts', false, 10)])
        if (callIdx === 2) {
          return new Promise<FileTreeEntry[]>((resolve) => {
            resolveLoad1 = resolve
          })
        }
        if (callIdx === 3) {
          return new Promise<FileTreeEntry[]>((resolve) => {
            resolveSaveRefresh1 = resolve
          })
        }
        if (callIdx === 4) {
          return new Promise<FileTreeEntry[]>((resolve) => {
            resolveLoad2 = resolve
          })
        }
        return new Promise<FileTreeEntry[]>((_resolve, reject) => {
          rejectSaveRefresh2 = reject
        })
      })
    })

    const store = createWorkbenchStore(deps)
    const projectId = 'proj-dir-race'

    // Seed 'src' in treeByDir
    await store.getState().loadDirectory(projectId, 'src')
    expect(store.getState().byProject[projectId]!.loadingDirs['src']).toBeUndefined()

    // Case 1: loadDirectory in flight -> onProjectFileSaved supersedes -> both resolve
    const inFlightLoad1 = store.getState().loadDirectory(projectId, 'src')
    expect(store.getState().byProject[projectId]!.loadingDirs['src']).toBe(true)

    const saveRefresh1 = store.getState().onProjectFileSaved({
      projectId,
      worktreePath: null,
      relPath: 'src/app.ts',
      source: 'local'
    })
    resolveLoad1([makeFileEntry('src/app.ts', false, 11)])
    await inFlightLoad1
    resolveSaveRefresh1([makeFileEntry('src/app.ts', false, 22)])
    await saveRefresh1

    expect(store.getState().byProject[projectId]!.loadingDirs['src']).toBeUndefined()
    expect(store.getState().byProject[projectId]!.treeByDir['src']?.[0]?.size).toBe(22)

    // Case 2: loadDirectory in flight -> onProjectFileSaved supersedes -> save refresh rejects
    const inFlightLoad2 = store.getState().loadDirectory(projectId, 'src')
    expect(store.getState().byProject[projectId]!.loadingDirs['src']).toBe(true)

    const saveRefresh2 = store.getState().onProjectFileSaved({
      projectId,
      worktreePath: null,
      relPath: 'src/app.ts',
      source: 'local'
    })
    resolveLoad2([makeFileEntry('src/app.ts', false, 33)])
    await inFlightLoad2
    rejectSaveRefresh2(new Error('transient EIO'))
    await saveRefresh2

    expect(store.getState().byProject[projectId]!.loadingDirs['src']).toBeUndefined()
  })

  it('does not resurrect diffMetaByTabId or diffViewByKey when batch close saves a dirty draft and closes the open Diff tab while getFileDiff is in flight', async () => {
    const { createWorkbenchStore, makeDiffViewKey, makeQuickEditScopeKey } =
      await loadWorkbenchStoreModule()
    let resolveDelayedDiff!: (view: FileDiffView) => void
    let diffCalls = 0
    const deps = makeMockDeps({
      getFileDiff: vi.fn((_pid: string, relPath: string, opts: { source: 'vcs' | 'session' }) => {
        diffCalls += 1
        if (diffCalls === 1) {
          return Promise.resolve(makeDiffView(relPath, opts.source, 'before-save\n'))
        }
        return new Promise<FileDiffView>((resolve) => {
          resolveDelayedDiff = resolve
        })
      })
    })
    const store = createWorkbenchStore(deps)
    const projectId = 'proj-batch-close-diff'

    await store.getState().openFilePreview(projectId, 'src/app.ts')
    await store.getState().openDiffTab(projectId, 'src/app.ts', { source: 'vcs' })
    const scopeKey = makeQuickEditScopeKey(projectId, null, 'src/app.ts')
    store.getState().enterQuickEdit(projectId, 'src/app.ts')
    store.getState().updateQuickEditDraft(scopeKey, 'edited-before-close-all\n')

    const coordinator = createQuickEditLifecycleCoordinator({
      getTabsForProject: (pid) => store.getState().byProject[pid]?.tabs ?? [],
      getDrafts: () => store.getState().quickEditDrafts,
      saveDraft: (sk) => store.getState().saveQuickEditDraft(sk),
      discardDraft: (sk) => store.getState().discardQuickEditDraft(sk),
      closeTabNow: (pid, tid) => store.getState().closeTab(pid, tid),
      closeOtherTabsNow: (pid, tid) => store.getState().closeOtherTabs(pid, tid),
      closeTabsToRightNow: (pid, tid) => store.getState().closeTabsToRight(pid, tid),
      closeAllClosableTabsNow: (pid) => store.getState().closeAllClosableTabs(pid),
      promptChoice: vi.fn(async () => 'primary' as const),
      notifyToast: vi.fn()
    })

    // Close all closable tabs -> saves draft (kicks off async refreshDiffTab) -> immediately closes diff:src/app.ts
    const outcome = await coordinator.requestCloseAllClosableTabs(projectId)
    expect(outcome.proceed).toBe(true)
    expect(
      store.getState().byProject[projectId]!.tabs.some((t: { id: string }) => t.id === 'diff:src/app.ts')
    ).toBe(false)

    // Now the in-flight getFileDiff from onProjectFileSaved resolves AFTER the Diff tab was closed
    resolveDelayedDiff(makeDiffView('src/app.ts', 'vcs', 'late-after-close\n'))
    await flushAsyncWork()

    const projAfter = store.getState().byProject[projectId]!
    const vcsKey = makeDiffViewKey('src/app.ts', 'vcs', null)
    expect(projAfter.diffMetaByTabId['diff:src/app.ts']).toBeUndefined()
    expect(projAfter.diffViewByKey[vcsKey]).toBeUndefined()
  })

  it('preserves in-flight refreshVcs commit log when onProjectFileSaved triggers refreshVcsStatusSilently', async () => {
    const { createWorkbenchStore } = await loadWorkbenchStoreModule()
    let resolveFullStatus!: (list: VcsFileStatus[]) => void
    let resolveFullLog!: (
      commits: Array<{
        rev: string
        shortRev: string
        author: string
        date: string
        subject: string
      }>
    ) => void
    let statusCalls = 0
    const deps = makeMockDeps({
      getVcsStatus: vi.fn(() => {
        statusCalls += 1
        if (statusCalls === 1) {
          return new Promise<VcsFileStatus[]>((resolve) => {
            resolveFullStatus = resolve
          })
        }
        return Promise.resolve([{ relPath: 'src/app.ts', status: 'modified', staged: false }])
      }),
      getVcsLog: vi.fn(
        () =>
          new Promise<
            Array<{
              rev: string
              shortRev: string
              author: string
              date: string
              subject: string
            }>
          >((resolve) => {
            resolveFullLog = resolve
          })
      )
    })
    const store = createWorkbenchStore(deps)
    const projectId = 'proj-vcs-race'
    store.getState().ensureProject(projectId)

    // Start full refreshVcs (loads status + log)
    const fullRefresh = store.getState().refreshVcs(projectId)
    await flushAsyncWork()

    // While refreshVcs is in flight, Quick Edit save triggers refreshVcsStatusSilently
    await store.getState().onProjectFileSaved({
      projectId,
      worktreePath: null,
      relPath: 'src/app.ts',
      source: 'local'
    })
    expect(store.getState().byProject[projectId]!.vcsStatus).toEqual([
      { relPath: 'src/app.ts', status: 'modified', staged: false }
    ])

    // Now the earlier refreshVcs resolves with older status but valid initial commit log
    resolveFullStatus([{ relPath: 'src/old.ts', status: 'modified', staged: false }])
    resolveFullLog([
      {
        rev: 'abc123456789',
        shortRev: 'abc1234',
        author: 'Tester',
        date: '2026-12-23T00:00:00Z',
        subject: 'initial commit'
      }
    ])
    await fullRefresh

    const proj = store.getState().byProject[projectId]!
    // Newer silent status MUST NOT be overwritten by older refreshVcs status
    expect(proj.vcsStatus).toEqual([{ relPath: 'src/app.ts', status: 'modified', staged: false }])
    // Commit log from refreshVcs MUST be preserved instead of dropped
    expect(proj.vcsLog).toHaveLength(1)
    expect(proj.vcsLog[0]?.rev).toBe('abc123456789')
  })
})

describe('P14.6 Agent Turn baseline invariance & real Git/Worktree regression', () => {
  it('preserves existing Agent Turn baseline blob, avoids synthetic events/auto-commit, and prevents misattributing unrelated Quick Edit saves to an active Turn', async () => {
    const dataDir = makeTempDir('pb-p146-core-data-')
    const repoDir = initGitRepo('pb-p146-core-git-')

    const agentRel = 'src/agent.ts'
    const userRel = 'src/user-note.ts'
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repoDir, agentRel), 'export const v = "v0"\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, userRel), 'export const note = "initial"\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

    let releaseTurn!: () => void
    let markAgentReady!: () => void
    const agentReady = new Promise<void>((resolve) => {
      markAgentReady = resolve
    })
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })

    const fakeAgy = createFakeAgyAdapter(async (sessionId, callbacks) => {
      // Agent emits explicit tool evidence ONLY for src/agent.ts and edits it v0 -> v1
      callbacks.onEvent(sessionId, {
        type: 'tool.call',
        callId: 'tc-1',
        name: 'write_file',
        argsPreview: agentRel,
        status: 'running',
        mutation: { kind: 'paths', paths: [agentRel] }
      })
      fs.writeFileSync(path.join(repoDir, agentRel), 'export const v = "v1-agent"\n', 'utf8')
      callbacks.onEvent(sessionId, {
        type: 'tool.call',
        callId: 'tc-1',
        name: 'write_file',
        argsPreview: agentRel,
        status: 'done',
        mutation: { kind: 'paths', paths: [agentRel] }
      })
      markAgentReady()
      await turnGate
    })

    const core = new PatchbayCore({
      dataRoot: dataDir,
      adapters: { agy: fakeAgy }
    })
    cores.push(core)
    const paths = core.paths

    const project = core.createProject({ name: 'Baseline Guard', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'Turn' })

    // Pre-capture session baseline for src/agent.ts (v0) as happens during Agent edit
    await core.captureBaseline(session.id, agentRel)

    // Subscribe to session events to verify writeProjectFile NEVER emits synthetic Agent events
    const receivedEvents: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => receivedEvents.push(env))

    // Start active Agent Turn
    const turnPromise = core.sendPrompt({ sessionId: session.id, text: 'update agent.ts' })
    await agentReady

    const baselineDir = paths.sessionBaselinesDir(session.id)
    const baselineFilesBefore = fs.readdirSync(baselineDir).sort()
    expect(baselineFilesBefore.length).toBeGreaterThan(0)
    const baselineBlobPath = path.join(baselineDir, baselineFilesBefore[0]!)
    const baselineBlobBytesBefore = fs.readFileSync(baselineBlobPath)
    expect(baselineBlobBytesBefore.toString('utf8')).toBe('export const v = "v0"\n')

    const eventCountBeforeQuickEdit = receivedEvents.length

    // 1. User Quick-Edits src/agent.ts (v1-agent -> v2-user) WHILE Agent Turn is active
    const agentSnap = await core.readProjectFile(project.id, agentRel)
    const saveAgent = await core.writeProjectFile({
      projectId: project.id,
      worktreePath: null,
      relPath: agentRel,
      expectedSha256: agentSnap.sha256!,
      content: 'export const v = "v2-user"\n'
    })
    expect(saveAgent.ok && saveAgent.changed).toBe(true)

    // 2. User Quick-Edits unrelated src/user-note.ts WHILE Agent Turn is active
    const userSnap = await core.readProjectFile(project.id, userRel)
    const saveUser = await core.writeProjectFile({
      projectId: project.id,
      worktreePath: null,
      relPath: userRel,
      expectedSha256: userSnap.sha256!,
      content: 'export const note = "edited-by-user"\n'
    })
    expect(saveUser.ok && saveUser.changed).toBe(true)

    // writeProjectFile MUST NOT emit any synthetic Agent EventEnvelope
    expect(receivedEvents.length).toBe(eventCountBeforeQuickEdit)

    // Finish the Agent Turn
    releaseTurn()
    await turnPromise
    unsub()

    // Baseline blob for src/agent.ts is STILL exact pre-turn "v0" bytes (never overwritten!)
    expect(fs.readFileSync(baselineBlobPath).equals(baselineBlobBytesBefore)).toBe(true)

    // Session Diff for src/agent.ts compares preserved original baseline "v0" vs new disk "v2-user"
    const sessionDiffView = await core.getFileDiff(project.id, agentRel, {
      sessionId: session.id,
      source: 'session'
    })
    expect(sessionDiffView.baselineContent).toBe('export const v = "v0"\n')
    expect(sessionDiffView.diskContent).toBe('export const v = "v2-user"\n')

    // Workspace VCS Diff for src/agent.ts compares HEAD "v0" vs new disk "v2-user"
    const vcsDiffView = await core.getFileDiff(project.id, agentRel, { source: 'vcs' })
    expect(vcsDiffView.baselineContent).toBe('export const v = "v0"\n')
    expect(vcsDiffView.diskContent).toBe('export const v = "v2-user"\n')

    // Unrelated user Quick Edit file MUST NOT be misattributed into session diffs
    const sessionDiffs = await core.listSessionDiffs(session.id)
    expect(sessionDiffs.map((d) => d.relPath)).toEqual([agentRel])
    expect(sessionDiffs.some((d) => d.relPath === userRel)).toBe(false)

    // VCS status shows both modified unstaged; ZERO auto-stage or auto-commit
    const vcsStatus = await core.getVcsStatus(project.id)
    expect(vcsStatus.find((s) => s.relPath === userRel)).toMatchObject({
      relPath: userRel,
      status: 'modified',
      staged: false
    })
    const cachedDiff = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: repoDir,
      encoding: 'utf8'
    }).trim()
    expect(cachedDiff).toBe('')
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
    expect(headAfter).toBe(headBefore)
  })

  it('isolates linked Git Worktree Quick Edit writes from Main repo files, VCS status, and session baselines', async () => {
    const dataDir = makeTempDir('pb-p146-wt-data-')
    const repoDir = initGitRepo('pb-p146-wt-main-')
    const wtBase = makeTempDir('pb-p146-wt-linked-')
    const wtDir = path.join(wtBase, 'feature-wt')

    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'main-initial\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
    execFileSync('git', ['worktree', 'add', '-b', 'feat-p146', wtDir], { cwd: repoDir })

    const core = new PatchbayCore({ dataRoot: dataDir })
    cores.push(core)
    const project = core.createProject({ name: 'WT Isolation', rootPath: repoDir })
    const mainSession = core.createSession({ projectId: project.id, engine: 'agy', title: 'Main' })
    await core.captureBaseline(mainSession.id, 'app.txt')

    // Quick Edit inside linked worktree ONLY
    const wtFile = await core.readProjectFile(project.id, 'app.txt', wtDir)
    const writeRes = await core.writeProjectFile({
      projectId: project.id,
      worktreePath: wtDir,
      relPath: 'app.txt',
      expectedSha256: wtFile.sha256!,
      content: 'worktree-edited\n'
    })
    expect(writeRes.ok && writeRes.changed).toBe(true)

    // Linked worktree updated & shows modified VCS status
    expect(fs.readFileSync(path.join(wtDir, 'app.txt'), 'utf8')).toBe('worktree-edited\n')
    const wtStatus = await core.getVcsStatus(project.id, wtDir)
    expect(wtStatus.some((s) => s.relPath === 'app.txt' && s.status === 'modified')).toBe(true)

    // Main repository file, VCS status, and session baseline are completely untouched
    expect(fs.readFileSync(path.join(repoDir, 'app.txt'), 'utf8')).toBe('main-initial\n')
    const mainStatus = await core.getVcsStatus(project.id, null)
    expect(mainStatus).toEqual([])
    const mainDiff = await core.getFileDiff(project.id, 'app.txt', {
      sessionId: mainSession.id,
      source: 'session'
    })
    expect(mainDiff.baselineContent).toBe('main-initial\n')
    expect(mainDiff.diskContent).toBe('main-initial\n')
    expect(mainDiff.hunks).toHaveLength(0)
  })
})

describe('P14.6 Closure guardrails & M-P14.1 checklist verification', () => {
  it('enforces P14 architectural budgets, zero-Electron core invariant, App.tsx broadcast hook, and M-P14.1 registration', () => {
    const rightWorkbenchSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )
    expect(rightWorkbenchSrc.split(/\r?\n/).length).toBeLessThan(1450)
    expect(rightWorkbenchSrc).not.toMatch(/from\s+['"]@codemirror\//)
    expect(rightWorkbenchSrc).not.toMatch(/from\s+['"]codemirror['"]/)

    const patchbayCoreSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/core/services/PatchbayCore.ts'),
      'utf8'
    )
    expect(patchbayCoreSrc.split(/\r?\n/).length).toBeLessThanOrEqual(1790)

    for (const coreFile of [
      'src/core/files/QuickEditCodec.ts',
      'src/core/files/QuickEditService.ts'
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, coreFile), 'utf8')
      expect(src).not.toMatch(/from\s+['"]electron['"]/)
      expect(src).not.toMatch(/require\(\s*['"]electron['"]\s*\)/)
    }

    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/App.tsx'), 'utf8')
    expect(appSrc).toContain("evt.type === 'project.file-saved'")
    expect(appSrc).toContain('onProjectFileSaved')

    const manualChecklist = fs.readFileSync(
      path.join(REPO_ROOT, 'docs/roadmap/02-人工实机核验清单.md'),
      'utf8'
    )
    expect(manualChecklist).toContain('`M-P14.1`')
    expect(manualChecklist).toContain('P14.6')
    expect(manualChecklist).toContain('Detached 副窗只读刷新')
    expect(manualChecklist).toContain('Agent Turn 活跃时手动保存不污染原始基线')
  })
})
