import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { getWorkspaceAsync } from '@core/services/coreAsyncDispatch'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { createWorkspaceStore } from '@renderer/utils/workspaceStoreFactory'
import type { DesktopHostEvent } from '@shared/ipc'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createCore(): PatchbayCore {
  const dataRoot = makeTempDir('patchbay-relocate-data-')
  const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
  coresToDispose.push(core)
  return core
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    const core = coresToDispose.pop()
    if (core) await core.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore Windows cleanup races
      }
    }
  }
})

describe('Project relocation & legacy workspace link remapping', () => {
  it('relocates project rootPath while preserving sessions, groups, usage, re-detecting VCS, and emitting event', async () => {
    const core = createCore()
    const dirA = makeTempDir('patchbay-proj-a-')
    const dirB = makeTempDir('patchbay-proj-b-')
    // Make dirB look like a git repository
    fs.mkdirSync(path.join(dirB, '.git'), { recursive: true })
    fs.writeFileSync(path.join(dirA, 'README.md'), '# A\n', 'utf8')
    fs.writeFileSync(path.join(dirB, 'README.md'), '# B\n', 'utf8')

    const project = core.createProject({ rootPath: dirA, name: 'MyApp' })
    expect(project.vcsType).toBe('none')

    const group = core.createSessionGroup({ projectId: project.id, name: '历史分组' })
    const session = core.createSession({
      projectId: project.id,
      groupId: group.id,
      title: '历史会话 1',
      engine: 'agy'
    })
    core.repo.insertUsageRecord({
      sessionId: session.id,
      projectId: project.id,
      engine: 'agy',
      model: 'gemini-test',
      turnId: null,
      inputTokens: 100,
      outputTokens: 50,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 150,
      contextUsed: null,
      contextWindow: null,
      durationMs: null
    })

    const relocatedEvents: Array<{
      projectId: string
      previousRootPath: string
      nextRootPath: string
    }> = []
    const unsub = core.subscribeProjectRelocated((evt) => relocatedEvents.push(evt))

    try {
      const result = await core.relocateProject(project.id, dirB, {
        closeTerminals: true,
        syncProjectName: true
      })

      expect(result.previousRootPath).toBe(path.resolve(dirA))
      expect(result.previousVcsType).toBe('none')
      expect(result.project.id).toBe(project.id)
      expect(result.project.rootPath).toBe(path.resolve(dirB))
      expect(result.project.vcsType).toBe('git')
      expect(result.project.name).toBe(path.basename(dirB))

      // Sessions, groups, and usage stay attached to the same projectId
      const ws = core.getWorkspace()
      expect(ws.projects.find((p) => p.id === project.id)?.rootPath).toBe(path.resolve(dirB))
      expect(ws.projects.find((p) => p.id === project.id)?.rootPathMissing).toBeUndefined()
      expect(ws.sessionGroups.some((g) => g.id === group.id && g.projectId === project.id)).toBe(true)
      expect(ws.sessions.some((s) => s.id === session.id && s.projectId === project.id)).toBe(true)
      expect(core.listUsageRecords(session.id)).toHaveLength(1)

      // Settings record previousRootPathsByProject & update recentProjects without leaving stale dirA
      const settings = core.getSettings()
      expect(settings.previousRootPathsByProject?.[project.id]).toEqual([path.resolve(dirA)])
      expect(settings.recentProjects?.some((r) => r.rootPath === path.resolve(dirB))).toBe(true)
      expect(settings.recentProjects?.some((r) => r.rootPath === path.resolve(dirA))).toBe(false)

      // Broadcast event emitted
      expect(relocatedEvents).toEqual([
        {
          projectId: project.id,
          previousRootPath: path.resolve(dirA),
          nextRootPath: path.resolve(dirB)
        }
      ])
    } finally {
      unsub()
    }
  })

  it('remaps legacy absolute and file:/// links across chained relocations (A -> B -> C) without prefix collisions', async () => {
    const core = createCore()
    const parent = makeTempDir('patchbay-chain-')
    const dirA = path.join(parent, 'repo')
    const dirASibling = path.join(parent, 'repo-other')
    const dirB = path.join(parent, 'repo-v2')
    const dirC = path.join(parent, 'repo-v3')

    for (const d of [dirA, dirASibling, dirB, dirC]) {
      fs.mkdirSync(path.join(d, 'docs'), { recursive: true })
    }
    fs.writeFileSync(path.join(dirC, 'docs', 'guide.md'), '# Guide\nline2\n', 'utf8')
    fs.writeFileSync(path.join(dirC, 'docs', '中文笔记.md'), '# 中文\n', 'utf8')
    fs.writeFileSync(path.join(dirASibling, 'docs', 'guide.md'), '# Sibling\n', 'utf8')

    const project = core.createProject({ rootPath: dirA })
    await core.relocateProject(project.id, dirB)
    await core.relocateProject(project.id, dirC)

    // Remove old dirA so only dirC exists on disk
    fs.rmSync(dirA, { recursive: true, force: true })

    // 1. Relative link resolves against C
    const relRes = await core.resolveWorkspaceLink(project.id, 'docs/guide.md#L2')
    expect(relRes).toEqual({
      isWorkspaceFile: true,
      relPath: 'docs/guide.md',
      startLine: 2,
      endLine: 2
    })

    // 2. Legacy file:/// link pointing to dirA remaps to dirC with line range preserved
    const legacyFileUrl = `${pathToFileURL(path.join(dirA, 'docs', 'guide.md')).href}#L10-L20`
    const fromARes = await core.resolveWorkspaceLink(project.id, legacyFileUrl)
    expect(fromARes).toEqual({
      isWorkspaceFile: true,
      relPath: 'docs/guide.md',
      startLine: 10,
      endLine: 20
    })

    // 3. Legacy raw absolute path with UTF-8 filename pointing to dirB remaps to dirC
    const fromBRes = await core.resolveWorkspaceLink(
      project.id,
      path.join(dirB, 'docs', '中文笔记.md')
    )
    expect(fromBRes).toEqual({
      isWorkspaceFile: true,
      relPath: 'docs/中文笔记.md',
      startLine: undefined,
      endLine: undefined
    })

    // 4. Sibling directory sharing string prefix (`repo-other`) must NOT falsely match `repo`
    const siblingRes = await core.resolveWorkspaceLink(
      project.id,
      path.join(dirASibling, 'docs', 'guide.md')
    )
    expect(siblingRes.isWorkspaceFile).toBe(false)

    // 5. Missing file under old dirA does not falsely resolve
    const missingRes = await core.resolveWorkspaceLink(
      project.id,
      path.join(dirA, 'docs', 'does-not-exist.md')
    )
    expect(missingRes.isWorkspaceFile).toBe(false)

    // 6. Deleting the project cleans up previousRootPathsByProject
    await core.deleteProject(project.id)
    expect(core.getSettings().previousRootPathsByProject?.[project.id]).toBeUndefined()
  })

  it('enforces guards for missing target dir, duplicate path conflicts, and active sessions', async () => {
    const core = createCore()
    const dirA = makeTempDir('patchbay-guard-a-')
    const dirB = makeTempDir('patchbay-guard-b-')
    const dirC = makeTempDir('patchbay-guard-c-')

    const projA = core.createProject({ rootPath: dirA, name: 'ProjA' })
    core.createProject({ rootPath: dirB, name: 'ProjB' })

    // Missing target directory
    await expect(
      core.relocateProject(projA.id, path.join(dirC, 'non-existent-dir'))
    ).rejects.toThrow('目标目录不存在')

    // Conflict with another project (also test opposite case on Windows)
    const conflictTarget = process.platform === 'win32' ? dirB.toUpperCase() : dirB
    await expect(core.relocateProject(projA.id, conflictTarget)).rejects.toThrow('ProjB')

    // Active running / waiting-approval session blocks relocation
    const session = core.createSession({ projectId: projA.id, title: '执行中任务' })
    core.repo.updateSession(session.id, { status: 'running' })
    await expect(core.relocateProject(projA.id, dirC)).rejects.toThrow('执行中任务')

    core.repo.updateSession(session.id, { status: 'waiting-approval' })
    await expect(core.relocateProject(projA.id, dirC)).rejects.toThrow('执行中任务')

    // Once idle, relocation succeeds
    core.repo.updateSession(session.id, { status: 'idle' })
    const ok = await core.relocateProject(projA.id, dirC)
    expect(ok.project.rootPath).toBe(path.resolve(dirC))
  })

  it('flags rootPathMissing in getWorkspace() when directory is removed and clears after relocation', async () => {
    const core = createCore()
    const dirOld = makeTempDir('patchbay-missing-old-')
    const dirNew = makeTempDir('patchbay-missing-new-')
    const proj = core.createProject({ rootPath: dirOld, name: 'MovedApp' })

    expect(core.getWorkspace().projects.find((p) => p.id === proj.id)?.rootPathMissing).toBeUndefined()

    fs.rmSync(dirOld, { recursive: true, force: true })
    expect(core.getWorkspace().projects.find((p) => p.id === proj.id)?.rootPathMissing).toBe(true)

    await core.relocateProject(proj.id, dirNew)
    expect(core.getWorkspace().projects.find((p) => p.id === proj.id)?.rootPathMissing).toBeUndefined()
  })

  it('resets only the relocated project workbench state and invokes workspaceStore onProjectRelocated hook', async () => {
    const storageMap = new Map<string, string>()
    const memoryStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v)
      },
      removeItem: (k: string) => {
        storageMap.delete(k)
      }
    }

    const storeModule = '../src/renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)
    const workbench = createWorkbenchStore(
      {
        listDirectory: vi.fn(async () => []),
        readProjectFile: vi.fn(),
        readExternalFile: vi.fn(),
        getFileDiff: vi.fn(),
        listSessionDiffs: vi.fn(async () => []),
        getVcsKind: vi.fn(async () => 'none' as const),
        getVcsBranch: vi.fn(async () => null),
        getVcsStatus: vi.fn(async () => []),
        getVcsLog: vi.fn(async () => []),
        getVcsCommitDiff: vi.fn(async () => []),
        getVcsBlame: vi.fn(async () => []),
        vcsRevertFiles: vi.fn(async () => []),
        vcsRestoreTrash: vi.fn(async () => undefined),
        vcsCommit: vi.fn(async () => ({ rev: '1', summary: '' })),
        listTerminals: vi.fn(async () => []),
        createTerminal: vi.fn(),
        closeTerminal: vi.fn(async () => undefined)
      },
      { storage: memoryStorage, persistThrottleMs: 0 }
    )

    workbench.getState().ensureProject('p1')
    workbench.getState().ensureProject('p2')
    workbench.setState((state: { byProject: Record<string, Record<string, unknown>> }) => ({
      byProject: {
        ...state.byProject,
        p1: {
          ...state.byProject.p1!,
          vcsKind: 'git',
          vcsBranch: 'main',
          expandedDirs: { src: true }
        },
        p2: {
          ...state.byProject.p2!,
          vcsKind: 'svn',
          vcsBranch: 'trunk'
        }
      },
      sessionDiffsBySession: {
        s1: [],
        s2: []
      }
    }))

    workbench.getState().resetProject('p1', ['s1'])

    expect(workbench.getState().byProject.p1).toBeUndefined()
    expect(workbench.getState().byProject.p2?.vcsBranch).toBe('trunk')
    expect(workbench.getState().sessionDiffsBySession.s1).toBeUndefined()
    expect(workbench.getState().sessionDiffsBySession.s2).toEqual([])

    const onProjectRelocated = vi.fn()
    const relocateMock = vi.fn(async () => ({
      project: {
        id: 'p1',
        groupId: null,
        name: 'App',
        rootPath: 'D:\\NewApp',
        vcsType: 'git' as const,
        sortOrder: 0,
        defaultEngine: 'agy' as const,
        defaultModel: null,
        defaultMode: null,
        createdAt: 1
      },
      previousRootPath: 'D:\\OldApp',
      previousVcsType: 'none' as const,
      closedTerminalIds: [],
      closedAdapterSessions: 0
    }))

    const workspace = createWorkspaceStore({
      transport: {
        getWorkspace: vi.fn(async () => ({
          projectGroups: [],
          projects: [
            {
              id: 'p1',
              groupId: null,
              name: 'App',
              rootPath: 'D:\\NewApp',
              vcsType: 'git' as const,
              sortOrder: 0,
              defaultEngine: 'agy' as const,
              defaultModel: null,
              defaultMode: null,
              createdAt: 1
            }
          ],
          sessionGroups: [],
          sessions: [],
          interruptedSessions: []
        })),
        getSettings: vi.fn(async () => ({}) as never),
        probeEnvironment: vi.fn(async () => ({}) as never),
        updateSettings: vi.fn(async () => ({}) as never),
        pickDirectory: vi.fn(async () => null),
        createProjectGroup: vi.fn(),
        updateProjectGroup: vi.fn(),
        deleteProjectGroup: vi.fn(),
        reorderProjectGroups: vi.fn(),
        createProject: vi.fn(),
        updateProject: vi.fn(),
        relocateProject: relocateMock,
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
        deleteSession: vi.fn()
      },
      getTransportMode: () => 'local-ipc',
      onProjectRelocated
    })

    workspace.setState({
      sessions: [
        {
          id: 's1',
          projectId: 'p1',
          groupId: null,
          title: 'S1',
          engine: 'agy',
          externalSessionId: null,
          model: null,
          mode: 'approve-edits',
          status: 'idle',
          unread: false,
          pinned: false,
          neverExpire: false,
          sortOrder: 0,
          tags: [],
          lastActiveAt: 1,
          archivedAt: null,
          createdAt: 1,
          parentSessionId: null,
          handoffPath: null
        }
      ]
    })

    await workspace.getState().relocateProject('p1', 'D:\\NewApp')
    expect(relocateMock).toHaveBeenCalledWith('p1', 'D:\\NewApp', undefined)
    expect(onProjectRelocated).toHaveBeenCalledWith('p1', ['s1'])
  })

  it('blocks relocateProject for remote read-only/controlled clients via RemotePolicyGuard', () => {
    const core = createCore()
    const verdict = core.remotePolicy.evaluateRpc(
      'relocateProject',
      ['p1', 'C:\\Temp'],
      DEFAULT_REMOTE_GATEWAY,
      'mobile-pwa'
    )
    expect(verdict.allowed).toBe(false)
    expect(verdict.code).toBe('REMOTE_POLICY_DENIED')
  })

  it('rejects relative paths, prevents concurrent TOCTOU dual-relocate & updateProject races, and remaps hoisted subdir links', async () => {
    const core = createCore()
    const parent = makeTempDir('patchbay-hoist-')
    const subDir = path.join(parent, 'sub')
    const dirOther = makeTempDir('patchbay-other-')
    const dirSharedTarget = makeTempDir('patchbay-shared-target-')
    fs.mkdirSync(path.join(subDir, 'docs'), { recursive: true })
    fs.mkdirSync(path.join(parent, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(parent, 'docs', 'guide.md'), '# Hoisted Guide\n', 'utf8')

    const projA = core.createProject({ rootPath: subDir, name: 'SubProj' })
    const projB = core.createProject({ rootPath: dirOther, name: 'OtherProj' })

    // 1. Reject relative & drive-relative paths
    await expect(core.relocateProject(projA.id, '.')).rejects.toThrow('绝对路径')
    await expect(core.relocateProject(projA.id, 'relative/dir')).rejects.toThrow('绝对路径')
    if (process.platform === 'win32') {
      await expect(core.relocateProject(projA.id, 'C:relative')).rejects.toThrow('绝对路径')
    }

    // 2. Concurrent dual-relocate to the same target (opposite case on Windows) & updateProject lock
    const sessA = core.createSession({ projectId: projA.id, title: 'S-A', engine: 'agy' })
    let releaseClose!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    const agyAdapter = (
      core as unknown as { adapters: { agy: { closeSession: (sessionId: string) => Promise<void> } } }
    ).adapters.agy
    const closeSpy = vi
      .spyOn(agyAdapter, 'closeSession')
      .mockImplementationOnce(async () => {
        await closeGate
      })

    const firstRelocate = core.relocateProject(projA.id, dirSharedTarget)
    // Yield so firstRelocate enters async closeSession while holding relocatingProjects & target key lock
    await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledWith(sessA.id))

    expect(() => core.updateProject(projA.id, { name: 'ConcurrentRename' })).toThrow('正在修改')
    const secondTarget =
      process.platform === 'win32' ? dirSharedTarget.toUpperCase() : dirSharedTarget
    await expect(core.relocateProject(projB.id, secondTarget)).rejects.toThrow('迁移占用')

    releaseClose()
    await firstRelocate
    closeSpy.mockRestore()

    // 3. Hoisting old subdir into parent root (`sub -> parent`) still remaps old `sub/docs/guide.md`
    await core.relocateProject(projA.id, subDir)
    await core.relocateProject(projA.id, parent)
    fs.rmSync(subDir, { recursive: true, force: true })

    const hoistedLink = `${pathToFileURL(path.join(subDir, 'docs', 'guide.md')).href}#L1`
    const hoistedRes = await core.resolveWorkspaceLink(projA.id, hoistedLink)
    expect(hoistedRes).toEqual({
      isWorkspaceFile: true,
      relPath: 'docs/guide.md',
      startLine: 1,
      endLine: 1
    })

    // 4. Async getWorkspaceAsync reflects missing & valid directories without blocking
    const wsAsync = await getWorkspaceAsync(core)
    expect(wsAsync.projects.find((p) => p.id === projA.id)?.rootPathMissing).toBeUndefined()
  })

  it('clears session-level diff undoStacks on relocate and optionally resets externalSessionId', async () => {
    const core = createCore()
    const dirA = makeTempDir('patchbay-undo-a-')
    const dirB = makeTempDir('patchbay-undo-b-')
    fs.writeFileSync(path.join(dirA, 'app.txt'), 'v1\n', 'utf8')
    fs.writeFileSync(path.join(dirB, 'app.txt'), 'v2\n', 'utf8')

    const proj = core.createProject({ rootPath: dirA, name: 'UndoProj' })
    const session = core.createSession({ projectId: proj.id, title: 'UndoSession', engine: 'agy' })
    core.repo.updateSession(session.id, { externalSessionId: 'ext-old-123' })

    // Create a session baseline & accept diff hunk in dirA so DiffService.undoStacks holds a snapshot
    await core.captureBaseline(session.id, 'app.txt')
    fs.writeFileSync(path.join(dirA, 'app.txt'), 'v2\n', 'utf8')
    await core.acceptAllDiff(session.id, 'app.txt')
    const viewBefore = await core.getFileDiff(proj.id, 'app.txt', {
      sessionId: session.id,
      source: 'session'
    })
    expect(viewBefore.canUndo).toBe(true)

    await core.relocateProject(proj.id, dirB, { resetExternalSessions: true })

    // Session undoStack from old dirA must be cleared so undo cannot overwrite dirB/app.txt
    const viewAfter = await core.getFileDiff(proj.id, 'app.txt', {
      sessionId: session.id,
      source: 'session'
    })
    expect(viewAfter.canUndo).toBe(false)
    expect(core.repo.getSession(session.id)?.externalSessionId).toBeNull()
  })

  it('prevents stale in-flight workbench requests from clobbering state after resetProject and deduplicates broadcast refresh', async () => {
    const storeModule = '../src/renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)

    let resolveOldDir!: (entries: Array<{ name: string; relPath: string; isDirectory: boolean }>) => void
    let resolveNewDir!: (entries: Array<{ name: string; relPath: string; isDirectory: boolean }>) => void
    let dirCallCount = 0
    const listDirectory = vi.fn(
      () =>
        new Promise<Array<{ name: string; relPath: string; isDirectory: boolean }>>((resolve) => {
          dirCallCount += 1
          if (dirCallCount === 1) resolveOldDir = resolve
          else resolveNewDir = resolve
        })
    )

    let resolveOldTerms!: (terms: Array<{ terminalId: string; projectId: string; title: string; cwd: string; alive: boolean }>) => void
    let resolveNewTerms!: (terms: Array<{ terminalId: string; projectId: string; title: string; cwd: string; alive: boolean }>) => void
    let termCallCount = 0
    const listTerminals = vi.fn(
      () =>
        new Promise<Array<{ terminalId: string; projectId: string; title: string; cwd: string; alive: boolean }>>((resolve) => {
          termCallCount += 1
          if (termCallCount === 1) resolveOldTerms = resolve
          else resolveNewTerms = resolve
        })
    )

    const workbench = createWorkbenchStore({
      listDirectory,
      readProjectFile: vi.fn(),
      readExternalFile: vi.fn(),
      getFileDiff: vi.fn(),
      listSessionDiffs: vi.fn(async () => []),
      getVcsKind: vi.fn(async () => 'none' as const),
      getVcsBranch: vi.fn(async () => null),
      getVcsStatus: vi.fn(async () => []),
      getVcsLog: vi.fn(async () => []),
      getVcsCommitDiff: vi.fn(async () => []),
      getVcsBlame: vi.fn(async () => []),
      vcsRevertFiles: vi.fn(async () => []),
      vcsRestoreTrash: vi.fn(async () => undefined),
      vcsCommit: vi.fn(async () => ({ rev: '1', summary: '' })),
      listTerminals,
      createTerminal: vi.fn(),
      closeTerminal: vi.fn(async () => undefined)
    })

    // Start in-flight old-directory requests (seq=1)
    const oldDirTask = workbench.getState().loadDirectory('p1', '')
    const oldTermTask = workbench.getState().refreshTerminals('p1')

    // Relocate triggers resetProject, then new-directory requests start (also seq=1 after map clear)
    workbench.getState().resetProject('p1', ['s1'])
    const newDirTask = workbench.getState().loadDirectory('p1', '')
    const newTermTask = workbench.getState().refreshTerminals('p1')

    // New requests resolve FIRST
    resolveNewDir([{ name: 'new.ts', relPath: 'new.ts', isDirectory: false }])
    resolveNewTerms([{ terminalId: 't-new', projectId: 'p1', title: 'New', cwd: 'D:\\New', alive: true }])
    await Promise.all([newDirTask, newTermTask])

    // Stale old requests resolve LATE — per-project generation must discard them
    resolveOldDir([{ name: 'old.ts', relPath: 'old.ts', isDirectory: false }])
    resolveOldTerms([{ terminalId: 't-old', projectId: 'p1', title: 'Old', cwd: 'D:\\Old', alive: true }])
    await Promise.all([oldDirTask, oldTermTask])

    expect(workbench.getState().byProject.p1?.treeByDir['']?.map((e: { name: string }) => e.name)).toEqual(['new.ts'])
    expect(workbench.getState().byProject.p1?.terminals.map((t: { terminalId: string }) => t.terminalId)).toEqual(['t-new'])

    // Verify workspaceStore deduplicates own broadcast event during & right after relocateProject
    const onProjectRelocated = vi.fn()
    const onProjectRelocatedRefreshed = vi.fn()
    let workspaceStore!: ReturnType<typeof createWorkspaceStore>
    const relocateMock = vi.fn(async () => {
      // Simulate synchronous IPC broadcast arriving before RPC returns
      await workspaceStore.getState().handleProjectRelocatedEvent('p1', 'D:\\NewApp')
      return {
        project: {
          id: 'p1',
          groupId: null,
          name: 'App',
          rootPath: 'D:\\NewApp',
          vcsType: 'git' as const,
          sortOrder: 0,
          defaultEngine: 'agy' as const,
          defaultModel: null,
          defaultMode: null,
          createdAt: 1
        },
        previousRootPath: 'D:\\OldApp',
        previousVcsType: 'none' as const,
        closedTerminalIds: [],
        closedAdapterSessions: 0
      }
    })

    workspaceStore = createWorkspaceStore({
      transport: {
        getWorkspace: vi.fn(async () => ({
          projectGroups: [],
          projects: [
            {
              id: 'p1',
              groupId: null,
              name: 'App',
              rootPath: 'D:\\NewApp',
              vcsType: 'git' as const,
              sortOrder: 0,
              defaultEngine: 'agy' as const,
              defaultModel: null,
              defaultMode: null,
              createdAt: 1
            }
          ],
          sessionGroups: [],
          sessions: [],
          interruptedSessions: []
        })),
        getSettings: vi.fn(async () => ({}) as never),
        probeEnvironment: vi.fn(async () => ({}) as never),
        updateSettings: vi.fn(async () => ({}) as never),
        pickDirectory: vi.fn(async () => null),
        createProjectGroup: vi.fn(),
        updateProjectGroup: vi.fn(),
        deleteProjectGroup: vi.fn(),
        reorderProjectGroups: vi.fn(),
        createProject: vi.fn(),
        updateProject: vi.fn(),
        relocateProject: relocateMock,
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
        deleteSession: vi.fn()
      },
      getTransportMode: () => 'local-ipc',
      onProjectRelocated,
      onProjectRelocatedRefreshed
    })

    workspaceStore.setState({ selectedProjectId: 'p1' })
    await workspaceStore.getState().relocateProject('p1', 'D:\\NewApp')
    // A late duplicate broadcast for the same path right after relocate is also ignored
    await workspaceStore.getState().handleProjectRelocatedEvent('p1', 'D:\\NewApp')

    expect(onProjectRelocated).toHaveBeenCalledTimes(1)
    expect(onProjectRelocatedRefreshed).toHaveBeenCalledTimes(1)
  })

  it('broadcasts project.relocated over LocalGatewayServer to connected WebSocketTransport desktop listeners', async () => {
    const core = createCore()
    const dirA = makeTempDir('patchbay-ws-reloc-a-')
    const dirB = makeTempDir('patchbay-ws-reloc-b-')
    const project = core.createProject({ rootPath: dirA, name: 'RemoteSyncProj' })

    await core.gateway.start({ port: 0 })
    const ticket = core.createPairingCode({ allowedKind: 'remote-desktop' })
    const paired = core.pairing.exchangePairingCode({
      code: ticket.code,
      deviceName: 'RemoteDesktop',
      deviceKind: 'remote-desktop'
    })
    if (!paired.ok) throw new Error('Pairing failed')

    const { WebSocketTransport } = await vi.importActual<{
      WebSocketTransport: new (options: {
        baseUrl: string
        token: string
        autoConnect: boolean
        webSocketFactory: (url: string) => WebSocket
      }) => {
        connect(): Promise<unknown>
        dispose(): void
        subscribeDesktopEvents(listener: (evt: DesktopHostEvent) => void): () => void
      }
    }>('@renderer/transport/WebSocketTransport')

    const client = new WebSocketTransport({
      baseUrl: ticket.baseUrl,
      token: paired.token,
      autoConnect: false,
      webSocketFactory: (url) => new WebSocket(url)
    })

    const received: DesktopHostEvent[] = []
    const unsub = client.subscribeDesktopEvents((evt) => received.push(evt))
    try {
      await client.connect()
      await core.relocateProject(project.id, dirB)
      await vi.waitFor(
        () =>
          expect(received).toContainEqual({
            type: 'project.relocated',
            projectId: project.id,
            previousRootPath: path.resolve(dirA),
            nextRootPath: path.resolve(dirB)
          }),
        { timeout: 3000 }
      )
    } finally {
      unsub()
      client.dispose()
    }
  })
})
