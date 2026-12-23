import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import type {
  DiffBaselineSource,
  FileContentResult,
  FileDiffView,
  FileTreeEntry,
  OpenInExternalIdeInput,
  OpenInExternalIdeResult,
  Project,
  Session,
  TerminalTabInfo,
  VcsBlameLine,
  VcsCommit,
  VcsDiscardResult,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind,
  WorktreeInfo
} from '@shared/types'
import { DEFAULT_SETTINGS } from '../src/core/config/SettingsStore'
import {
  GitWorktreeService,
  MAX_WINDOWS_WORKTREE_PATH_LENGTH
} from '../src/core/vcs/GitWorktreeService'
import {
  applySettingsDraftPatch,
  buildSettingsDraftFromSettings,
  getDirtySettingsTabs,
  isSettingsDraftDirty,
  resetSettingsDraftTabToDefaults,
  searchSettingsCatalog,
  validateMaxManagedWorktreesInput,
  validateWorktreeRootDirInput
} from '@renderer/utils/settingsHelpers'
import { createWorkspaceStore } from '@renderer/utils/workspaceStoreFactory'
import {
  attachWorktreeScopeToBackups,
  loadScopedVcsCommitDiff,
  runScopedVcsDiscard,
  runUndoDiscardBackups
} from '@renderer/utils/vcsUiHelpers'
import {
  isWorktreePathInsideOrEqual,
  normalizeWorktreePathForCompare,
  resolveSessionWorktreeAutoFollow,
  resolveSessionWorktreeBadge,
  resolveTerminalWorktreeInfo,
  resolveWorktreeScopeFallback
} from '@renderer/utils/worktreeHelpers'

const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

const workbenchStoreModPath = '../src/renderer/stores/workbenchStore'
const worktreeBarModPath = '../src/renderer/components/workbench/WorkbenchWorktreeBar'
const fileMenuModPath = '../src/renderer/components/workbench/workbenchFileMenu'
const chatHeaderModPath = '../src/renderer/components/chat/ChatHeaderBar'

interface MockWorkbenchDeps {
  listDirectory(projectId: string, relDir?: string, worktreePath?: string | null): Promise<FileTreeEntry[]>
  readProjectFile(projectId: string, relPath: string, worktreePath?: string | null): Promise<FileContentResult>
  getFileDiff(
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource; worktreePath?: string | null }
  ): Promise<FileDiffView>
  getVcsKind(projectId: string): Promise<VcsKind>
  getVcsBranch?(projectId: string, worktreePath?: string | null): Promise<string | null>
  getVcsStatus(projectId: string, worktreePath?: string | null): Promise<VcsFileStatus[]>
  getVcsLog(
    projectId: string,
    opts: { limit: number; filePath?: string; offset?: number; worktreePath?: string | null }
  ): Promise<VcsCommit[]>
  getVcsCommitDiff(projectId: string, rev: string, worktreePath?: string | null): Promise<VcsFileDiff[]>
  getVcsBlame(projectId: string, relPath: string, worktreePath?: string | null): Promise<VcsBlameLine[]>
  listTerminals(projectId: string): Promise<TerminalTabInfo[]>
  createTerminal(projectId: string, title?: string, worktreePath?: string | null): Promise<TerminalTabInfo>
  closeTerminal(terminalId: string): Promise<void>
}

interface WorkbenchStoreHandle {
  getState(): {
    byProject: Record<
      string,
      {
        tabs: Array<{ id: string; worktreePath?: string | null }>
        treeByDir: Record<string, FileTreeEntry[]>
        vcsBranch: string | null
        terminals: TerminalTabInfo[]
      }
    >
    selectedWorktreeByProject: Record<string, string | null>
    setSelectedWorktree(projectId: string, worktreePath: string | null): boolean
    handleWorktreeRemoved(projectId: string, removedWorktreePath: string): boolean
    loadDirectory(projectId: string, relDir?: string): Promise<void>
    openFilePreview(projectId: string, relPath: string): Promise<void>
    openDiffTab(
      projectId: string,
      relPath: string,
      opts: { sessionId?: string | null; source: DiffBaselineSource; worktreePath?: string | null }
    ): Promise<void>
    refreshVcs(projectId: string): Promise<void>
    loadFileHistoryAndBlame(projectId: string, relPath: string): Promise<void>
    createTerminal(
      projectId: string,
      opts?: { title?: string; worktreePath?: string | null }
    ): Promise<TerminalTabInfo>
  }
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'demo-repo',
    rootPath: 'D:\\WorkSpace\\中文 项目',
    groupId: null,
    sortOrder: 0,
    vcsType: 'git',
    defaultEngine: 'agy',
    defaultModel: null,
    defaultMode: null,
    createdAt: 1,
    ...overrides
  }
}

function makeWorktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path: 'D:\\WorkSpace\\中文 项目.worktrees\\feat-auth',
    head: 'abcdef1234567890',
    branch: 'feat/auth',
    baseRef: 'main',
    detached: false,
    bare: false,
    isMain: false,
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    missing: false,
    dirtyCount: 0,
    ahead: 1,
    behind: 0,
    mergeStatus: 'unmerged',
    ...overrides
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    projectId: 'proj-1',
    groupId: null,
    title: 'Worktree 会话',
    engine: 'agy',
    model: 'gemini-4',
    mode: 'approve-edits',
    externalSessionId: null,
    worktreePath: null,
    worktreeBranch: null,
    worktreeBaseRef: null,
    status: 'idle',
    pinned: false,
    neverExpire: false,
    unread: false,
    tags: [],
    sortOrder: 0,
    archivedAt: null,
    parentSessionId: null,
    handoffPath: null,
    createdAt: 1,
    lastActiveAt: 1,
    ...overrides
  }
}

function makeFileContent(relPath: string, absPath: string, content = 'hello\n'): FileContentResult {
  return {
    relPath,
    absPath,
    content,
    isBinary: false,
    lineCount: 1,
    lineEnding: 'LF',
    encoding: 'utf-8',
    truncated: false,
    mtimeMs: 100
  }
}

function makeDiffView(relPath: string): FileDiffView {
  return {
    relPath,
    baselineSource: 'vcs',
    baselineState: 'snapshot',
    baselineContent: 'old\n',
    diskContent: 'new\n',
    baselineExists: true,
    diskExists: true,
    baselineSha256: 'base-sha',
    diskSha256: 'disk-sha',
    lineEnding: 'LF',
    canMutate: true,
    hunks: [],
    totalHunkCount: 0,
    canUndo: false,
    externalConflict: false,
    isBinary: false,
    diskMtimeMs: 100
  }
}

function makeMockWorkbenchDeps(): MockWorkbenchDeps {
  return {
    listDirectory: vi.fn(async (_projectId, _relDir, worktreePath): Promise<FileTreeEntry[]> => [
      {
        name: worktreePath ? 'wt-file.ts' : 'main-file.ts',
        relPath: worktreePath ? 'wt-file.ts' : 'main-file.ts',
        isDirectory: false,
        size: 16,
        mtimeMs: 100
      }
    ]),
    readProjectFile: vi.fn(async (_projectId, relPath, worktreePath) =>
      makeFileContent(
        relPath,
        `${worktreePath ?? 'D:\\WorkSpace\\中文 项目'}\\${relPath.replace(/\//g, '\\')}`,
        worktreePath ? `from:${worktreePath}\n` : 'from:main\n'
      )
    ),
    getFileDiff: vi.fn(async (_projectId, relPath) => makeDiffView(relPath)),
    getVcsKind: vi.fn(async () => 'git' as const),
    getVcsBranch: vi.fn(async (_projectId, worktreePath) => (worktreePath ? 'feat/auth' : 'main')),
    getVcsStatus: vi.fn(async (_projectId, worktreePath): Promise<VcsFileStatus[]> => [
      { relPath: worktreePath ? 'src/wt.ts' : 'src/main.ts', status: 'modified', staged: false }
    ]),
    getVcsLog: vi.fn(async (_projectId, opts): Promise<VcsCommit[]> => [
      {
        rev: opts.worktreePath ? 'wt11111' : 'main000',
        shortRev: opts.worktreePath ? 'wt11111' : 'main000',
        author: 'dev',
        date: '2026-12-19',
        message: opts.worktreePath ? 'worktree commit' : 'main commit'
      }
    ]),
    getVcsCommitDiff: vi.fn(async (_projectId, _rev, worktreePath): Promise<VcsFileDiff[]> => [
      {
        relPath: worktreePath ? 'src/wt.ts' : 'src/main.ts',
        status: 'modified',
        oldContent: 'a\n',
        newContent: 'b\n'
      }
    ]),
    getVcsBlame: vi.fn(async () => [
      { lineNumber: 1, rev: 'wt11111', author: 'dev', date: '2026-12-19', content: 'export const x = 1' }
    ]),
    listTerminals: vi.fn(async (): Promise<TerminalTabInfo[]> => []),
    createTerminal: vi.fn(async (projectId, title, worktreePath): Promise<TerminalTabInfo> => ({
      terminalId: `term-${Math.random().toString(36).slice(2, 8)}`,
      projectId,
      title: title ?? 'PowerShell',
      shell: 'powershell.exe',
      cwd: worktreePath ?? 'D:\\WorkSpace\\中文 项目',
      alive: true,
      createdAt: Date.now()
    })),
    closeTerminal: vi.fn(async () => {})
  }
}

describe('P10.4 Independent Right Workbench Worktree Scope & Windows Boundaries', () => {
  it('switches Worktree scope independently with zero active sessions and forwards worktreePath across tree/preview/VCS/terminal', async () => {
    const { createWorkbenchStore, makePreviewTabId } = await vi.importActual<{
      createWorkbenchStore(deps: MockWorkbenchDeps): WorkbenchStoreHandle
      makePreviewTabId(relPath: string, worktreePath?: string | null, isExternal?: boolean): string
    }>(workbenchStoreModPath)
    const deps = makeMockWorkbenchDeps()
    const store = createWorkbenchStore(deps)
    const wtPath = 'D:\\WorkSpace\\中文 项目.worktrees\\feat-auth'

    // Main repo calls omit worktreePath (preserves backwards compatibility)
    await store.getState().loadDirectory('proj-1', '')
    expect(deps.listDirectory).toHaveBeenLastCalledWith('proj-1', '')
    expect(store.getState().byProject['proj-1']?.treeByDir['']?.[0]?.relPath).toBe('main-file.ts')

    // Switch independently to linked Worktree (zero sessions needed — Invariant #2)
    const changed = store.getState().setSelectedWorktree('proj-1', wtPath)
    expect(changed).toBe(true)
    expect(store.getState().selectedWorktreeByProject['proj-1']).toBe(wtPath)
    expect(store.getState().byProject['proj-1']?.treeByDir).toEqual({})

    // Equivalent Windows casing/slash path is a no-op
    expect(
      store.getState().setSelectedWorktree('proj-1', 'd:/WorkSpace/中文 项目.worktrees/feat-auth/')
    ).toBe(false)

    // File tree, preview, Diff, VCS, Blame & Terminal all forward worktreePath
    await store.getState().loadDirectory('proj-1', '')
    expect(deps.listDirectory).toHaveBeenLastCalledWith('proj-1', '', wtPath)
    expect(store.getState().byProject['proj-1']?.treeByDir['']?.[0]?.relPath).toBe('wt-file.ts')

    await store.getState().openFilePreview('proj-1', 'src/app.ts')
    expect(deps.readProjectFile).toHaveBeenLastCalledWith('proj-1', 'src/app.ts', wtPath)
    const previewTab = store
      .getState()
      .byProject['proj-1']?.tabs.find((t) => t.id === makePreviewTabId('src/app.ts', wtPath))
    expect(previewTab?.worktreePath).toBe(wtPath)

    await store.getState().openDiffTab('proj-1', 'src/wt.ts', { sessionId: null, source: 'vcs' })
    expect(deps.getFileDiff).toHaveBeenLastCalledWith('proj-1', 'src/wt.ts', {
      sessionId: null,
      source: 'vcs',
      worktreePath: wtPath
    })

    await store.getState().refreshVcs('proj-1')
    expect(deps.getVcsStatus).toHaveBeenLastCalledWith('proj-1', wtPath)
    expect(deps.getVcsBranch).toHaveBeenLastCalledWith('proj-1', wtPath)
    expect(deps.getVcsLog).toHaveBeenLastCalledWith('proj-1', { limit: 200, worktreePath: wtPath })
    expect(store.getState().byProject['proj-1']?.vcsBranch).toBe('feat/auth')

    await store.getState().loadFileHistoryAndBlame('proj-1', 'src/wt.ts')
    expect(deps.getVcsBlame).toHaveBeenLastCalledWith('proj-1', 'src/wt.ts', wtPath)
    expect(deps.getVcsLog).toHaveBeenLastCalledWith('proj-1', {
      limit: 100,
      filePath: 'src/wt.ts',
      worktreePath: wtPath
    })

    const term = await store.getState().createTerminal('proj-1')
    expect(deps.createTerminal).toHaveBeenLastCalledWith('proj-1', undefined, wtPath)
    expect(term.cwd).toBe(wtPath)

    // Switching back to main repo clears worktree caches and omits worktreePath
    expect(store.getState().setSelectedWorktree('proj-1', null)).toBe(true)
    expect(store.getState().selectedWorktreeByProject['proj-1']).toBeNull()
    await store.getState().refreshVcs('proj-1')
    expect(deps.getVcsBranch).toHaveBeenLastCalledWith('proj-1')
    expect(store.getState().byProject['proj-1']?.vcsBranch).toBe('main')
  })

  it('auto-follows session Worktree on switch while preserving manual overrides and zero-session independence', () => {
    const wtA = makeWorktree({ path: 'D:\\repo.worktrees\\feat-a', branch: 'feat/a' })
    const wtMissing = makeWorktree({
      path: 'D:\\repo.worktrees\\gone',
      branch: 'feat/gone',
      missing: true,
      prunable: true
    })
    const mainWt = makeWorktree({ path: 'D:\\repo', branch: 'main', isMain: true })
    const worktrees = [mainWt, wtA, wtMissing]

    // 1. No active session: never overrides user's independent selection
    const zeroSession = resolveSessionWorktreeAutoFollow({
      projectId: 'proj-1',
      scopedSession: null,
      projectWorktrees: worktrees,
      lastSynced: null
    })
    expect(zeroSession.shouldSync).toBe(false)

    // 2. Clicking a session bound to wtA auto-follows to wtA
    const followA = resolveSessionWorktreeAutoFollow({
      projectId: 'proj-1',
      scopedSession: { id: 's-a', worktreePath: 'd:/repo.worktrees/feat-a/' },
      projectWorktrees: worktrees,
      lastSynced: zeroSession.nextLastSynced
    })
    expect(followA.shouldSync).toBe(true)
    expect(followA.nextWorktreePath).toBe(wtA.path)

    // 3. User manually switches dropdown back to main repo while staying on s-a -> must NOT snap back
    const manualOverrideStay = resolveSessionWorktreeAutoFollow({
      projectId: 'proj-1',
      scopedSession: { id: 's-a', worktreePath: 'D:\\repo.worktrees\\feat-a' },
      projectWorktrees: worktrees,
      lastSynced: followA.nextLastSynced
    })
    expect(manualOverrideStay.shouldSync).toBe(false)

    // 4. Switching to a main-repo session follows back to main repo (null)
    const followMain = resolveSessionWorktreeAutoFollow({
      projectId: 'proj-1',
      scopedSession: { id: 's-main', worktreePath: null },
      projectWorktrees: worktrees,
      lastSynced: manualOverrideStay.nextLastSynced
    })
    expect(followMain.shouldSync).toBe(true)
    expect(followMain.nextWorktreePath).toBeNull()

    // 5. Clicking a session whose worktree is missing degrades cleanly to main repo
    const followMissing = resolveSessionWorktreeAutoFollow({
      projectId: 'proj-1',
      scopedSession: { id: 's-gone', worktreePath: wtMissing.path },
      projectWorktrees: worktrees,
      lastSynced: followMain.nextLastSynced
    })
    expect(followMissing.shouldSync).toBe(true)
    expect(followMissing.nextWorktreePath).toBeNull()
  })

  it('smoothly falls back to main repo, closes stale Worktree tabs/terminals, and wires workspaceStore removal callback', async () => {
    const { createWorkbenchStore, makePreviewTabId } = await vi.importActual<{
      createWorkbenchStore(deps: MockWorkbenchDeps): WorkbenchStoreHandle
      makePreviewTabId(relPath: string, worktreePath?: string | null, isExternal?: boolean): string
    }>(workbenchStoreModPath)
    const deps = makeMockWorkbenchDeps()
    const store = createWorkbenchStore(deps)
    const wtA = 'D:\\WorkSpace\\中文 项目.worktrees\\feat-auth'

    // Open a main-repo preview tab and a main-repo terminal
    await store.getState().openFilePreview('proj-1', 'README.md')
    const mainTerm = await store.getState().createTerminal('proj-1')

    // Switch to wtA, open preview + diff tabs + worktree terminal
    store.getState().setSelectedWorktree('proj-1', wtA)
    await store.getState().openFilePreview('proj-1', 'src/wt-only.ts')
    await store.getState().openDiffTab('proj-1', 'src/wt-only.ts', { sessionId: null, source: 'vcs' })
    const wtTerm = await store.getState().createTerminal('proj-1')

    const wtOnlyPreviewTabId = makePreviewTabId('src/wt-only.ts', wtA)
    expect(store.getState().byProject['proj-1']?.tabs.map((t) => t.id)).toEqual(
      expect.arrayContaining(['preview:README.md', wtOnlyPreviewTabId, 'diff:src/wt-only.ts'])
    )
    expect(store.getState().byProject['proj-1']?.terminals.map((t) => t.terminalId)).toEqual([
      mainTerm.terminalId,
      wtTerm.terminalId
    ])

    // Remove wtA using different Windows drive casing & forward slashes
    const handled = store
      .getState()
      .handleWorktreeRemoved('proj-1', 'd:/WorkSpace/中文 项目.worktrees/feat-auth/')
    expect(handled).toBe(true)
    expect(store.getState().selectedWorktreeByProject['proj-1']).toBeNull()

    const afterProj = store.getState().byProject['proj-1']!
    const remainingIds = afterProj.tabs.map((t) => t.id)
    expect(remainingIds).toContain('preview:README.md')
    expect(remainingIds).not.toContain(wtOnlyPreviewTabId)
    expect(remainingIds).not.toContain('diff:src/wt-only.ts')
    expect(afterProj.terminals.map((t) => t.terminalId)).toEqual([mainTerm.terminalId])

    // resolveWorktreeScopeFallback detects removed / missing worktrees
    expect(
      resolveWorktreeScopeFallback(wtA, [
        makeWorktree({ path: 'D:\\WorkSpace\\中文 项目', isMain: true })
      ])
    ).toEqual({
      shouldFallback: true,
      removedPath: wtA
    })
    expect(resolveWorktreeScopeFallback(wtA, [makeWorktree({ path: wtA, missing: true })])).toEqual({
      shouldFallback: true,
      removedPath: wtA
    })

    // workspaceStore forwards removeProjectWorktree & pruneProjectWorktrees to onWorktreeRemoved
    const onWorktreeRemoved = vi.fn()
    const ws = createWorkspaceStore({
      getTransportMode: () => 'local-ipc',
      onWorktreeRemoved,
      transport: {
        getWorkspace: vi.fn(async () => ({
          projectGroups: [],
          projects: [makeProject()],
          sessionGroups: [],
          sessions: []
        })),
        getSettings: vi.fn(async () => DEFAULT_SETTINGS),
        probeEnvironment: vi.fn(async () => ({
          agy: { name: 'agy', available: true, version: '1.6.0', executablePath: null, message: '' },
          codex: { name: 'codex', available: true, version: '0.177.3', executablePath: null, message: '' },
          git: { name: 'git', available: true, version: '2.45', executablePath: null, message: '' },
          svn: { name: 'svn', available: false, version: null, executablePath: null, message: '' }
        })),
        updateSettings: vi.fn(async () => DEFAULT_SETTINGS),
        pickDirectory: vi.fn(async () => null),
        createProjectGroup: vi.fn(),
        updateProjectGroup: vi.fn(),
        deleteProjectGroup: vi.fn(),
        reorderProjectGroups: vi.fn(),
        createProject: vi.fn(),
        updateProject: vi.fn(),
        deleteProject: vi.fn(),
        reorderProjects: vi.fn(),
        createSessionGroup: vi.fn(),
        updateSessionGroup: vi.fn(),
        deleteSessionGroup: vi.fn(),
        reorderSessionGroups: vi.fn(),
        createSession: vi.fn(),
        updateSession: vi.fn(),
        reorderSessions: vi.fn(),
        batchSessions: vi.fn(),
        deleteSession: vi.fn(),
        listWorktrees: vi.fn(async () => []),
        removeWorktree: vi.fn(async () => ({
          removedPath: wtA,
          branch: 'feat/auth',
          branchDeleted: false,
          branchDeleteError: null,
          unboundSessionCount: 0,
          closedTerminalCount: 1
        })),
        pruneWorktrees: vi.fn(async () => ({ prunedPaths: ['D:\\WorkSpace\\stale-wt'] }))
      } as never
    })
    await ws.getState().removeProjectWorktree('proj-1', { worktreePath: wtA })
    await ws.getState().pruneProjectWorktrees('proj-1')
    expect(onWorktreeRemoved).toHaveBeenNthCalledWith(1, 'proj-1', wtA)
    expect(onWorktreeRemoved).toHaveBeenNthCalledWith(2, 'proj-1', 'D:\\WorkSpace\\stale-wt')
  })

  it('passes worktreePath to external IDE menu and resolves terminal Worktree branch metadata', async () => {
    const { buildWorkbenchFileContextMenu } = await vi.importActual<{
      buildWorkbenchFileContextMenu(params: {
        projectId: string
        projectRootPath: string
        worktreePath?: string | null
        relPath: string
        line?: number
        canOpenExternalIde: boolean
        canRevealInFolder: boolean
        launchExternalIde: (input: OpenInExternalIdeInput) => Promise<OpenInExternalIdeResult>
        onCopyPath?: (targetPath: string, kind: 'relative' | 'absolute') => void
      }): { title: string; items: Array<{ id: string; onSelect?: () => void }> }
    }>(fileMenuModPath)

    const wtPath = 'D:\\WorkSpace\\中文 项目.worktrees\\feat-auth'
    const launchExternalIde = vi.fn(async () => ({
      launched: true,
      executablePath: 'code.exe',
      args: []
    }))
    const onCopyPath = vi.fn()
    const menu = buildWorkbenchFileContextMenu({
      projectId: 'proj-1',
      projectRootPath: wtPath,
      worktreePath: wtPath,
      relPath: 'src/index.ts',
      line: 18,
      canOpenExternalIde: true,
      canRevealInFolder: true,
      launchExternalIde,
      onCopyPath
    })
    menu.items.find((i) => i.id === 'open-external-ide')?.onSelect?.()
    expect(launchExternalIde).toHaveBeenCalledWith({
      projectId: 'proj-1',
      relPath: 'src/index.ts',
      line: 18,
      column: 1,
      worktreePath: wtPath
    })

    menu.items.find((i) => i.id === 'copy-abs-path')?.onSelect?.()
    expect(onCopyPath).toHaveBeenCalledWith(`${wtPath}\\src\\index.ts`, 'absolute')

    const worktrees = [
      makeWorktree({ path: 'D:\\WorkSpace\\中文 项目', branch: 'main', isMain: true }),
      makeWorktree({ path: wtPath, branch: 'feat/auth', isMain: false })
    ]
    const linkedInfo = resolveTerminalWorktreeInfo(
      '\\\\?\\d:\\WorkSpace\\中文 项目.worktrees\\feat-auth\\packages\\ui',
      'D:\\WorkSpace\\中文 项目',
      worktrees
    )
    expect(linkedInfo).toMatchObject({ label: 'feat/auth', isMain: false })

    const mainInfo = resolveTerminalWorktreeInfo(
      'd:/WorkSpace/中文 项目',
      'D:\\WorkSpace\\中文 项目',
      worktrees
    )
    expect(mainInfo).toMatchObject({ label: 'main', isMain: true })
  })

  it('renders WorkbenchWorktreeBar only for Git projects with >=1 linked Worktree and renders ChatHeaderBar capsule', async () => {
    const { WorkbenchWorktreeBar } = await vi.importActual<{
      WorkbenchWorktreeBar: React.FC<Record<string, unknown>>
    }>(worktreeBarModPath)
    const { ChatHeaderBar } = await vi.importActual<{
      ChatHeaderBar: React.FC<Record<string, unknown>>
    }>(chatHeaderModPath)

    const gitProj = makeProject({ vcsType: 'git' })
    const svnProj = makeProject({ vcsType: 'svn' })
    const mainWt = makeWorktree({ path: gitProj.rootPath, branch: 'main', isMain: true })
    const linkedWt = makeWorktree({
      path: 'D:\\WorkSpace\\中文 项目.worktrees\\feat-auth',
      branch: 'feat/auth',
      dirtyCount: 2
    })
    const missingWt = makeWorktree({
      path: 'D:\\WorkSpace\\中文 项目.worktrees\\gone',
      branch: 'feat/gone',
      missing: true
    })

    // Hidden for SVN / single-worktree Git
    expect(
      renderToStaticMarkup(
        React.createElement(WorkbenchWorktreeBar, {
          project: svnProj,
          worktrees: [mainWt, linkedWt],
          selectedWorktreePath: null,
          onSelectWorktree: () => {}
        })
      )
    ).toBe('')
    expect(
      renderToStaticMarkup(
        React.createElement(WorkbenchWorktreeBar, {
          project: gitProj,
          worktrees: [mainWt],
          selectedWorktreePath: null,
          onSelectWorktree: () => {}
        })
      )
    ).toBe('')

    // Rendered when >= 1 linked worktree exists
    const barHtml = renderToStaticMarkup(
      React.createElement(WorkbenchWorktreeBar, {
        project: gitProj,
        worktrees: [mainWt, linkedWt, missingWt],
        selectedWorktreePath: 'd:/WorkSpace/中文 项目.worktrees/feat-auth',
        onSelectWorktree: () => {},
        onOpenManager: () => {}
      })
    )
    expect(barHtml).toContain('workbench-worktree-bar is-linked-worktree')
    expect(barHtml).toContain('主仓库 (main)')
    expect(barHtml).toContain('⎇ feat/auth · 2 改动')
    expect(barHtml).toContain('[已缺失]')
    expect(barHtml).toContain('disabled=""')

    // ChatHeaderBar renders Worktree capsule for worktree-bound session and hides for main-repo session
    const wtSession = makeSession({
      worktreePath: linkedWt.path,
      worktreeBranch: 'feat/auth',
      worktreeBaseRef: 'main'
    })
    const wtBadge = resolveSessionWorktreeBadge(wtSession, [mainWt, linkedWt])
    const baseHeaderProps = {
      session: wtSession,
      messageCount: 1,
      isStreamingOrSending: false,
      canSaveExportToHostDisk: true,
      tagsOpen: false,
      exportOpen: false,
      searchOpen: false,
      onToggleTags: () => {},
      onCloseTags: () => {},
      onCloseExport: () => {},
      onToggleSearch: () => {},
      onUpdateSession: async () => {},
      onShowNotice: () => {},
      onExport: async () => {},
      activityToggleBtnRef: { current: null },
      subagentPanelOpen: false,
      activityActiveCount: 0,
      activityTotalCount: 0,
      activityHasLiveWork: false,
      onToggleSubagentPanel: () => {},
      sideChatOpen: false,
      sideChatIsSending: false,
      sideChatMsgCount: 0,
      onToggleSideChat: () => {},
      hasAnyProcessDetails: false,
      globalProcessCollapsed: false,
      onToggleGlobalProcessFold: () => {}
    }

    const withCapsuleHtml = renderToStaticMarkup(
      React.createElement(ChatHeaderBar, {
        ...baseHeaderProps,
        worktreeBadge: wtBadge,
        worktreePath: linkedWt.path,
        onCopyWorktreePath: () => {},
        onOpenWorktreeManager: () => {}
      })
    )
    expect(withCapsuleHtml).toContain('chat-worktree-capsule')
    expect(withCapsuleHtml).toContain('feat/auth')
    expect(withCapsuleHtml).toContain('复制 Worktree 路径')
    expect(withCapsuleHtml).toContain(linkedWt.path)

    const withoutCapsuleHtml = renderToStaticMarkup(
      React.createElement(ChatHeaderBar, {
        ...baseHeaderProps,
        session: makeSession({ worktreePath: null }),
        worktreeBadge: null
      })
    )
    expect(withoutCapsuleHtml).not.toContain('chat-worktree-capsule')
  })

  it('tracks, validates, searches, and resets worktreeRootDir & maxManagedWorktreesPerProject in settings helpers', () => {
    const baseline = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    expect(baseline.worktreeRootDir).toBe('')
    expect(baseline.maxManagedWorktreesPerProject).toBe('10')

    const modified = applySettingsDraftPatch(baseline, {
      worktreeRootDir: 'D:\\wt',
      maxManagedWorktreesPerProject: '24'
    })
    expect(isSettingsDraftDirty(baseline, modified)).toBe(true)
    expect(getDirtySettingsTabs(baseline, modified).has('workbench')).toBe(true)

    const reset = resetSettingsDraftTabToDefaults(modified, 'workbench')
    expect(reset.worktreeRootDir).toBe('')
    expect(reset.maxManagedWorktreesPerProject).toBe('10')
    expect(isSettingsDraftDirty(baseline, reset)).toBe(false)

    expect(validateWorktreeRootDirInput('')).toEqual({ valid: true, value: null, error: null })
    expect(validateWorktreeRootDirInput('D:\\短路径\\wt')).toEqual({
      valid: true,
      value: 'D:\\短路径\\wt',
      error: null
    })
    expect(validateWorktreeRootDirInput('relative/wt').valid).toBe(false)
    expect(validateWorktreeRootDirInput('D:\\bad\0path').valid).toBe(false)

    expect(validateMaxManagedWorktreesInput('10')).toEqual({ valid: true, value: 10, error: null })
    expect(validateMaxManagedWorktreesInput('100')).toEqual({ valid: true, value: 100, error: null })
    expect(validateMaxManagedWorktreesInput('0').valid).toBe(false)
    expect(validateMaxManagedWorktreesInput('101').valid).toBe(false)
    expect(validateMaxManagedWorktreesInput('abc').valid).toBe(false)

    expect(
      searchSettingsCatalog('worktree').some((entry) => entry.sectionId === 'section-git-worktree')
    ).toBe(true)
  })

  it('hardens Windows Chinese/space, extended-length, UNC, casing, reserved-name, and 180-char path boundaries', () => {
    // Extended-length `\\?\`, drive casing, mixed separators & Chinese/spaces normalize identically
    const a = normalizeWorktreePathForCompare('D:\\工作区\\中文 项目.worktrees\\feat-中文\\')
    const b = normalizeWorktreePathForCompare('\\\\?\\d:\\工作区\\中文 项目.worktrees\\feat-中文')
    const c = normalizeWorktreePathForCompare('d:/工作区/中文 项目.worktrees/feat-中文/')
    expect(a).toBe('d:\\工作区\\中文 项目.worktrees\\feat-中文')
    expect(b).toBe(a)
    expect(c).toBe(a)

    // UNC & `\\?\UNC\` normalization
    expect(normalizeWorktreePathForCompare('\\\\?\\UNC\\Server\\Share\\Repo\\')).toBe(
      '\\\\server\\share\\repo'
    )
    expect(normalizeWorktreePathForCompare('\\\\SERVER\\share\\repo')).toBe(
      '\\\\server\\share\\repo'
    )

    // Containment checks respect path segment boundaries (never match `feat-auth2` against `feat-auth`)
    expect(
      isWorktreePathInsideOrEqual(
        'D:\\WorkSpace\\repo.worktrees\\feat-auth',
        '\\\\?\\d:\\WorkSpace\\repo.worktrees\\feat-auth\\src\\a.ts'
      )
    ).toBe(true)
    expect(
      isWorktreePathInsideOrEqual(
        'D:\\WorkSpace\\repo.worktrees\\feat-auth',
        'D:\\WorkSpace\\repo.worktrees\\feat-auth2\\src\\a.ts'
      )
    ).toBe(false)

    // Windows 180-char targetPath limit + reserved device names + custom short rootDir
    const svc = new GitWorktreeService()
    const reserved = svc.buildSlugAndPath('D:\\WorkSpace\\中文 项目', {
      branch: 'CON',
      suffix: 'a1b2',
      enforceWindowsPathLimit: true
    })
    expect(reserved.slug).not.toBe('con')
    expect(reserved.targetPath.length).toBeLessThanOrEqual(MAX_WINDOWS_WORKTREE_PATH_LENGTH)

    const longContainer = `D:\\${'长目录名称'.repeat(28)}\\repo`
    const shortened = svc.buildSlugAndPath(longContainer, {
      branch: 'feat/extremely-long-branch-name-that-would-overflow-windows-path',
      suffix: 'beef',
      rootDir: 'D:\\wt',
      enforceWindowsPathLimit: true
    })
    expect(shortened.targetPath.length).toBeLessThanOrEqual(MAX_WINDOWS_WORKTREE_PATH_LENGTH)
  })

  it('P1-4: prevents late discard/commit-diff responses from polluting a switched worktree scope and restores undo backups to their origin worktree', async () => {
    const deps = makeMockWorkbenchDeps()
    const { createWorkbenchStore } = await import(workbenchStoreModPath)
    const store = createWorkbenchStore(deps)
    const wtA = 'D:\\WorkSpace\\中文 项目.worktrees\\feat-a'
    const wtB = 'D:\\WorkSpace\\中文 项目.worktrees\\feat-b'

    store.getState().setSelectedWorktree('proj-1', wtA)

    // 1. Start vcsRevertFiles in wtA, switch to wtB before it resolves -> must NOT pollute wtB's lastDiscardBackups
    let resolveRevert!: (value: VcsDiscardResult[]) => void
    const revertPromise = new Promise<VcsDiscardResult[]>((resolve) => {
      resolveRevert = resolve
    })
    const discardTask = runScopedVcsDiscard({
      projectId: 'proj-1',
      relPaths: ['src/shared.ts'],
      sessionId: 'sess-a',
      requestWorktreePath: wtA,
      getCurrentWorktreePath: () => store.getState().selectedWorktreeByProject['proj-1'] ?? null,
      revertFiles: () => revertPromise,
      setLastDiscardBackups: store.getState().setLastDiscardBackups
    })

    // User switches right workbench to wtB while discard RPC is still in flight
    store.getState().setSelectedWorktree('proj-1', wtB)
    resolveRevert([{ relPath: 'src/shared.ts', restored: true, trashPath: 'C:\\trash\\shared-wtA.bak' }])
    const discardOutcome = await discardTask
    expect(discardOutcome.stale).toBe(true)
    expect(store.getState().byProject['proj-1']?.lastDiscardBackups ?? []).toEqual([])

    // Direct store-level scope guard also drops stale writes from wtA when current scope is wtB
    store
      .getState()
      .setLastDiscardBackups(
        'proj-1',
        attachWorktreeScopeToBackups(
          [{ relPath: 'src/shared.ts', restored: true, trashPath: 'C:\\trash\\shared-wtA.bak' }],
          wtA
        ),
        wtA
      )
    expect(store.getState().byProject['proj-1']?.lastDiscardBackups ?? []).toEqual([])

    // 2. Undo restore always uses each backup item's own origin worktreePath
    const restoredCalls: Array<{ relPath: string; trashPath: string; worktreePath: string | null }> = []
    const taggedBackups = attachWorktreeScopeToBackups(
      [{ relPath: 'src/shared.ts', restored: true, trashPath: 'C:\\trash\\shared-wtA.bak' }],
      wtA
    )
    const undoRes = await runUndoDiscardBackups(taggedBackups, async (relPath, trashPath, item) => {
      restoredCalls.push({
        relPath,
        trashPath,
        worktreePath: item.worktreePath !== undefined ? item.worktreePath : wtB
      })
    })
    expect(undoRes.restoredCount).toBe(1)
    expect(restoredCalls).toEqual([
      { relPath: 'src/shared.ts', trashPath: 'C:\\trash\\shared-wtA.bak', worktreePath: wtA }
    ])

    // 3. Late getVcsCommitDiff from wtA must NOT pollute wtB's vcsCommitDiffCache
    store.getState().setSelectedWorktree('proj-1', wtA)
    let resolveCommitDiff!: (diffs: VcsFileDiff[]) => void
    const commitDiffPromise = new Promise<VcsFileDiff[]>((resolve) => {
      resolveCommitDiff = resolve
    })
    let seq = 1
    const capturedSeq = seq
    const diffTask = loadScopedVcsCommitDiff({
      projectId: 'proj-1',
      rev: 'abc1234',
      requestWorktreePath: wtA,
      getCached: () => store.getState().byProject['proj-1']?.vcsCommitDiffCache['abc1234'],
      getCurrentWorktreePath: () => store.getState().selectedWorktreeByProject['proj-1'] ?? null,
      isSeqCurrent: () => seq === capturedSeq,
      fetchCommitDiff: () => commitDiffPromise,
      cacheCommitDiff: store.getState().cacheVcsCommitDiff,
      touchCommitDiff: store.getState().touchVcsCommitDiffCache
    })

    // User switches to wtB (and VcsPanel scope effect increments seq) before response returns
    seq += 1
    store.getState().setSelectedWorktree('proj-1', wtB)
    resolveCommitDiff([
      { relPath: 'src/wt-a-only.ts', status: 'modified', oldContent: 'a', newContent: 'b' }
    ])
    const diffOutcome = await diffTask
    expect(diffOutcome.stale).toBe(true)
    expect(store.getState().byProject['proj-1']?.vcsCommitDiffCache['abc1234']).toBeUndefined()
  })

  it('P1-5: openFilePreview honors explicit session worktreePath even when right workbench is manually switched to another worktree', async () => {
    const deps = makeMockWorkbenchDeps()
    const { createWorkbenchStore, makePreviewCacheKey, makePreviewTabId } = await import(workbenchStoreModPath)
    const store = createWorkbenchStore(deps)
    const wtA = 'D:\\WorkSpace\\中文 项目.worktrees\\feat-a'
    const wtB = 'D:\\WorkSpace\\中文 项目.worktrees\\feat-b'

    // Right workbench manually switched to wtB, but chat link belongs to session on wtA
    store.getState().setSelectedWorktree('proj-1', wtB)
    await store.getState().openFilePreview('proj-1', 'src/wt-a-new.ts', {
      startLine: 15,
      worktreePath: wtA
    })

    expect(deps.readProjectFile).toHaveBeenLastCalledWith('proj-1', 'src/wt-a-new.ts', wtA)
    const stateAfterWtA = store.getState().byProject['proj-1']!
    expect(
      stateAfterWtA.fileContentByPath[makePreviewCacheKey('src/wt-a-new.ts', wtA)]?.content
    ).toBe(`from:${wtA}\n`)
    expect(
      stateAfterWtA.tabs.find((t: { id: string }) => t.id === makePreviewTabId('src/wt-a-new.ts', wtA))
        ?.worktreePath
    ).toBe(wtA)

    // Conversely, chat link from a main-repo session (worktreePath: null) while right bar is on wtB reads main repo
    await store.getState().openFilePreview('proj-1', 'README.md', { worktreePath: null })
    expect(deps.readProjectFile).toHaveBeenLastCalledWith('proj-1', 'README.md')
    const stateAfterMain = store.getState().byProject['proj-1']!
    expect(stateAfterMain.fileContentByPath['README.md']?.content).toBe('from:main\n')
    expect(
      stateAfterMain.tabs.find((t: { id: string }) => t.id === 'preview:README.md')?.worktreePath
    ).toBeNull()
  })
})
