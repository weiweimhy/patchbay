import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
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
import type { Project, Session, WorktreeInfo } from '@shared/types'
import { createWorkspaceStore, type WorkspaceStoreDeps } from '@renderer/utils/workspaceStoreFactory'
import {
  buildDirtyForkWarning,
  buildWorktreeMergeCommands,
  computeWorktreeRemoveGuard,
  countLinkedWorktrees,
  formatWorktreeMergeStatus,
  getWorktreeActionDisabledReason,
  isBusySessionForWorktree,
  isSessionBoundToWorktree,
  normalizeWorktreePathForCompare,
  resolveSessionWorktreeBadge,
  shouldShowWorktreeEntriesForProject
} from '@renderer/utils/worktreeHelpers'
import { deriveRemoteCapabilities } from '@renderer/utils/remoteHostHelpers'

const REPO_ROOT = path.resolve(__dirname, '..')
const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

const workspaceStoreModPath = '../src/renderer/stores/workspaceStore'
const remoteHostStoreModPath = '../src/renderer/stores/remoteHostStore'
const chatStoreModPath = '../src/renderer/stores/chatStore'
const sessionRowModPath = '../src/renderer/components/sidebar/SessionRow'
const projectNodeModPath = '../src/renderer/components/sidebar/ProjectNode'
const worktreeManagerModPath = '../src/renderer/components/WorktreeManagerModal'
const createWorktreeDialogModPath = '../src/renderer/components/CreateWorktreeDialog'

interface StoreAccessor {
  getState: () => { reset?: () => void } & Record<string, unknown>
  getInitialState: () => Record<string, unknown>
  setState: (partial: Record<string, unknown>) => void
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-git',
    groupId: null,
    name: 'Patchbay',
    rootPath: 'D:\\Repos\\patchbay',
    vcsType: 'git',
    defaultEngine: 'agy',
    defaultModel: null,
    defaultMode: null,
    sortOrder: 0,
    createdAt: 1000,
    ...overrides
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    projectId: 'proj-git',
    groupId: null,
    title: 'Fix auth bug',
    engine: 'agy',
    model: null,
    mode: 'approve-edits',
    externalSessionId: null,
    parentSessionId: null,
    handoffPath: null,
    worktreePath: null,
    worktreeBranch: null,
    worktreeBaseRef: null,
    pinned: false,
    neverExpire: false,
    unread: false,
    status: 'idle',
    tags: [],
    sortOrder: 0,
    createdAt: 1000,
    lastActiveAt: 1000,
    archivedAt: null,
    snoozedUntil: null,
    ...overrides
  }
}

function makeWorktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path: 'D:\\Repos\\patchbay.worktrees\\feat-auth-a1b2',
    head: '1234567890abcdef',
    branch: 'wt/feat-auth-a1b2',
    detached: false,
    bare: false,
    isMain: false,
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    missing: false,
    dirtyCount: 0,
    ahead: 2,
    behind: 0,
    baseRef: 'main',
    mergeStatus: 'unmerged',
    ...overrides
  }
}

function makeMockTransportDeps(
  overrides: Partial<WorkspaceStoreDeps['transport']> = {}
): WorkspaceStoreDeps {
  const gitProject = makeProject()
  const svnProject = makeProject({
    id: 'proj-svn',
    name: 'LegacySvn',
    rootPath: 'D:\\Repos\\legacy-svn',
    vcsType: 'svn',
    sortOrder: 1
  })
  const noneProject = makeProject({
    id: 'proj-none',
    name: 'Notes',
    rootPath: 'D:\\Repos\\notes',
    vcsType: 'none',
    sortOrder: 2
  })

  const projects = [gitProject, svnProject, noneProject]
  const sessions = [makeSession()]

  return {
    getTransportMode: () => 'local-ipc',
    transport: {
      getWorkspace: vi.fn(async () => ({
        projectGroups: [],
        projects,
        sessionGroups: [],
        sessions,
        interruptedSessions: []
      })),
      getSettings: vi.fn(async () => ({}) as never),
      probeEnvironment: vi.fn(async () => ({}) as never),
      updateSettings: vi.fn(async (patch) => patch as never),
      pickDirectory: vi.fn(async () => null),
      createProjectGroup: vi.fn(async () => ({}) as never),
      updateProjectGroup: vi.fn(async () => ({}) as never),
      deleteProjectGroup: vi.fn(async () => undefined),
      reorderProjectGroups: vi.fn(async () => undefined),
      createProject: vi.fn(async () => gitProject),
      updateProject: vi.fn(async () => gitProject),
      deleteProject: vi.fn(async () => undefined),
      reorderProjects: vi.fn(async () => undefined),
      createSessionGroup: vi.fn(async () => ({}) as never),
      updateSessionGroup: vi.fn(async () => ({}) as never),
      deleteSessionGroup: vi.fn(async () => undefined),
      reorderSessionGroups: vi.fn(async () => undefined),
      createSession: vi.fn(async (input) =>
        makeSession({
          id: 'sess-created',
          projectId: input.projectId,
          title: input.title ?? 'New WT Session',
          worktreePath:
            input.worktree?.mode === 'existing'
              ? input.worktree.worktreePath
              : input.worktree?.mode === 'create'
                ? 'D:\\Repos\\patchbay.worktrees\\wt-new'
                : null,
          worktreeBranch:
            input.worktree?.mode === 'create' ? input.worktree.branch ?? 'wt/new-1234' : null
        })
      ),
      updateSession: vi.fn(async () => sessions[0]!),
      reorderSessions: vi.fn(async () => undefined),
      batchSessions: vi.fn(async () => ({ updatedCount: 0, deletedCount: 0 }) as never),
      deleteSession: vi.fn(async () => undefined),
      listWorktrees: vi.fn(async () => [
        makeWorktree({
          path: 'D:\\Repos\\patchbay',
          branch: 'main',
          isMain: true,
          mergeStatus: 'ancestor',
          ahead: 0,
          behind: 0
        }),
        makeWorktree()
      ]),
      createWorktree: vi.fn(async (_projectId, input) =>
        makeWorktree({
          path: 'D:\\Repos\\patchbay.worktrees\\wt-created',
          branch: input?.branch ?? 'wt/created-9999'
        })
      ),
      removeWorktree: vi.fn(async (_projectId, input) => ({
        removedPath: input.worktreePath,
        branch: 'wt/feat-auth-a1b2',
        branchDeleted: Boolean(input.deleteBranch)
      })),
      pruneWorktrees: vi.fn(async () => ({
        prunedPaths: ['D:\\Repos\\patchbay.worktrees\\stale'],
        output: 'Removing worktrees/stale'
      })),
      ...overrides
    }
  }
}

describe('P10.3 Git Worktree sidebar badges, modals & guards', () => {
  let useWorkspaceStoreRef: StoreAccessor
  let useChatStoreRef: StoreAccessor
  let useRemoteHostStoreRef: StoreAccessor
  let SessionRowComp: React.ComponentType<Record<string, unknown>>
  let ProjectNodeComp: React.ComponentType<Record<string, unknown>>
  let WorktreeManagerModalComp: React.ComponentType<Record<string, unknown>>
  let CreateWorktreeDialogComp: React.ComponentType<Record<string, unknown>>

  beforeAll(async () => {
    const wsMod = (await import(workspaceStoreModPath)) as { useWorkspaceStore: StoreAccessor }
    const chatMod = (await import(chatStoreModPath)) as { useChatStore: StoreAccessor }
    const remoteMod = (await import(remoteHostStoreModPath)) as {
      useRemoteHostStore: StoreAccessor
    }
    const rowMod = (await import(sessionRowModPath)) as {
      SessionRow: React.ComponentType<Record<string, unknown>>
    }
    const nodeMod = (await import(projectNodeModPath)) as {
      ProjectNode: React.ComponentType<Record<string, unknown>>
    }
    const mgrMod = (await import(worktreeManagerModPath)) as {
      WorktreeManagerModal: React.ComponentType<Record<string, unknown>>
    }
    const dlgMod = (await import(createWorktreeDialogModPath)) as {
      CreateWorktreeDialog: React.ComponentType<Record<string, unknown>>
    }
    useWorkspaceStoreRef = wsMod.useWorkspaceStore
    useChatStoreRef = chatMod.useChatStore
    useRemoteHostStoreRef = remoteMod.useRemoteHostStore
    SessionRowComp = rowMod.SessionRow
    ProjectNodeComp = nodeMod.ProjectNode
    WorktreeManagerModalComp = mgrMod.WorktreeManagerModal
    CreateWorktreeDialogComp = dlgMod.CreateWorktreeDialog
  })

  beforeEach(() => {
    useWorkspaceStoreRef.getState().reset?.()
    useChatStoreRef.getState().reset?.()
    useRemoteHostStoreRef.setState({
      mode: 'local-ipc',
      connectionState: null
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes Windows paths, resolves session badges & missing state, and counts linked worktrees', () => {
    expect(normalizeWorktreePathForCompare('D:/Repos/Patchbay.worktrees/feat-1/')).toBe(
      'd:\\repos\\patchbay.worktrees\\feat-1'
    )
    expect(
      isSessionBoundToWorktree(
        makeSession({ worktreePath: 'd:\\repos\\patchbay.worktrees\\feat-auth-a1b2\\' }),
        'D:/Repos/patchbay.worktrees/feat-auth-a1b2'
      )
    ).toBe(true)

    const mainWt = makeWorktree({ path: 'D:\\Repos\\patchbay', branch: 'main', isMain: true })
    const activeWt = makeWorktree()
    const missingWt = makeWorktree({
      path: 'D:\\Repos\\patchbay.worktrees\\gone',
      branch: 'wt/gone-0001',
      missing: true,
      prunable: true
    })

    expect(countLinkedWorktrees([mainWt, activeWt, missingWt])).toBe(2)

    // Main-repo session produces no badge
    expect(resolveSessionWorktreeBadge(makeSession(), [mainWt, activeWt])).toBeNull()

    // Active linked worktree session produces normal badge
    const activeBadge = resolveSessionWorktreeBadge(
      makeSession({
        worktreePath: activeWt.path,
        worktreeBranch: activeWt.branch
      }),
      [mainWt, activeWt]
    )
    expect(activeBadge).not.toBeNull()
    expect(activeBadge?.label).toBe('wt/feat-auth-a1b2')
    expect(activeBadge?.missing).toBe(false)
    expect(activeBadge?.tooltip).toContain(activeWt.path)

    // Missing/prunable worktree triggers warning state
    const missingBadge = resolveSessionWorktreeBadge(
      makeSession({
        worktreePath: missingWt.path,
        worktreeBranch: missingWt.branch
      }),
      [mainWt, missingWt]
    )
    expect(missingBadge?.missing).toBe(true)
    expect(missingBadge?.tooltip).toContain('警告')

    // Worktree deleted externally & no longer present after list loaded -> missing warning
    const evictedBadge = resolveSessionWorktreeBadge(
      makeSession({
        worktreePath: 'D:\\Repos\\patchbay.worktrees\\deleted-outside',
        worktreeBranch: 'wt/deleted'
      }),
      [mainWt]
    )
    expect(evictedBadge?.missing).toBe(true)

    // Before worktrees list has loaded -> do not false-positive missing warning
    const unloadedBadge = resolveSessionWorktreeBadge(
      makeSession({
        worktreePath: activeWt.path,
        worktreeBranch: activeWt.branch
      }),
      undefined
    )
    expect(unloadedBadge?.missing).toBe(false)
  })

  it('enforces safe removal gates for main repo, remote mode, busy sessions, dirty trees & unmerged branches', () => {
    const busySess1 = makeSession({ id: 's-run-1', title: '重构认证', status: 'running' })
    const busySess2 = makeSession({ id: 's-run-2', title: '修复测试', status: 'waiting-approval' })
    const idleSess = makeSession({ id: 's-idle', title: '闲置会话', status: 'idle' })

    expect(isBusySessionForWorktree(busySess1)).toBe(true)
    expect(isBusySessionForWorktree(busySess2)).toBe(true)
    expect(isBusySessionForWorktree(idleSess, { 's-idle': true })).toBe(true)
    expect(isBusySessionForWorktree(idleSess, {}, { 's-idle': { question: 'ok?' } })).toBe(true)
    expect(isBusySessionForWorktree(idleSess, {}, {}, { 's-idle': 1 })).toBe(true)
    expect(isBusySessionForWorktree(idleSess)).toBe(false)

    // Main repo blocked
    const mainGuard = computeWorktreeRemoveGuard({
      worktree: makeWorktree({ isMain: true }),
      busySessions: [],
      isRemote: false,
      confirmForceDirty: false,
      deleteBranch: false,
      forceDeleteBranch: false
    })
    expect(mainGuard.canOpenRemove).toBe(false)
    expect(mainGuard.canSubmitRemove).toBe(false)
    expect(mainGuard.blockedReason).toContain('主仓库')

    // Remote read-only blocked
    const remoteGuard = computeWorktreeRemoveGuard({
      worktree: makeWorktree(),
      busySessions: [],
      isRemote: true,
      confirmForceDirty: true,
      deleteBranch: false,
      forceDeleteBranch: false
    })
    expect(remoteGuard.canOpenRemove).toBe(false)
    expect(remoteGuard.blockedReason).toContain('远程连接模式')

    // Busy sessions hard-blocked with first 2 titles
    const busyGuard = computeWorktreeRemoveGuard({
      worktree: makeWorktree(),
      busySessions: [busySess1, busySess2, makeSession({ id: 's-3', title: '第三个' })],
      isRemote: false,
      confirmForceDirty: true,
      deleteBranch: false,
      forceDeleteBranch: false
    })
    expect(busyGuard.canOpenRemove).toBe(false)
    expect(busyGuard.blockedReason).toContain('重构认证')
    expect(busyGuard.blockedReason).toContain('修复测试')
    expect(busyGuard.blockedReason).toContain('等')

    // Dirty worktree requires explicit --force checkbox
    const dirtyUnchecked = computeWorktreeRemoveGuard({
      worktree: makeWorktree({ dirtyCount: 3, mergeStatus: 'ancestor' }),
      busySessions: [],
      isRemote: false,
      confirmForceDirty: false,
      deleteBranch: false,
      forceDeleteBranch: false
    })
    expect(dirtyUnchecked.canOpenRemove).toBe(true)
    expect(dirtyUnchecked.requiresForceDirty).toBe(true)
    expect(dirtyUnchecked.canSubmitRemove).toBe(false)

    const dirtyChecked = computeWorktreeRemoveGuard({
      worktree: makeWorktree({ dirtyCount: 3, mergeStatus: 'ancestor' }),
      busySessions: [],
      isRemote: false,
      confirmForceDirty: true,
      deleteBranch: false,
      forceDeleteBranch: false
    })
    expect(dirtyChecked.canSubmitRemove).toBe(true)

    // Unmerged branch deletion requires explicit -D confirmation; default deleteBranch=false submits cleanly
    const unmergedNoBranchDelete = computeWorktreeRemoveGuard({
      worktree: makeWorktree({ dirtyCount: 0, mergeStatus: 'unmerged' }),
      busySessions: [],
      isRemote: false,
      confirmForceDirty: false,
      deleteBranch: false,
      forceDeleteBranch: false
    })
    expect(unmergedNoBranchDelete.canSubmitRemove).toBe(true)

    const unmergedDeleteWithoutForce = computeWorktreeRemoveGuard({
      worktree: makeWorktree({ dirtyCount: 0, mergeStatus: 'unmerged' }),
      busySessions: [],
      isRemote: false,
      confirmForceDirty: false,
      deleteBranch: true,
      forceDeleteBranch: false
    })
    expect(unmergedDeleteWithoutForce.requiresForceDeleteBranch).toBe(true)
    expect(unmergedDeleteWithoutForce.canSubmitRemove).toBe(false)

    const unmergedDeleteWithForce = computeWorktreeRemoveGuard({
      worktree: makeWorktree({ dirtyCount: 0, mergeStatus: 'unmerged' }),
      busySessions: [],
      isRemote: false,
      confirmForceDirty: false,
      deleteBranch: true,
      forceDeleteBranch: true
    })
    expect(unmergedDeleteWithForce.canSubmitRemove).toBe(true)

    // Merge commands & status labels
    const cmds = buildWorktreeMergeCommands({ branch: 'wt/fix-auth', baseRef: 'main' })
    expect(cmds?.mergeCommand).toBe('git checkout main && git merge --no-ff wt/fix-auth')
    expect(cmds?.rebaseCommand).toBe('git rebase main')
    expect(formatWorktreeMergeStatus('patch-equivalent').label).toContain('等价')
    expect(formatWorktreeMergeStatus('unmerged').hint).toContain('Squash Merge')
  })

  it('hides/disables worktree actions for non-Git projects & generates non-blocking dirty fork warnings', () => {
    expect(shouldShowWorktreeEntriesForProject(makeProject({ vcsType: 'git' }))).toBe(true)
    expect(shouldShowWorktreeEntriesForProject(makeProject({ vcsType: 'svn' }))).toBe(false)
    expect(shouldShowWorktreeEntriesForProject(makeProject({ vcsType: 'none' }))).toBe(false)

    expect(getWorktreeActionDisabledReason(makeProject({ vcsType: 'svn' }), false)).toContain(
      '仅 Git'
    )
    expect(getWorktreeActionDisabledReason(makeProject({ vcsType: 'git' }), true)).toContain(
      '远程连接模式'
    )
    expect(
      getWorktreeActionDisabledReason(
        makeProject({ vcsType: 'git', rootPathMissing: true }),
        false
      )
    ).toContain('路径不存在')
    expect(getWorktreeActionDisabledReason(makeProject({ vcsType: 'git' }), false)).toBeNull()

    expect(buildDirtyForkWarning(0, 'main')).toBeNull()
    const warn = buildDirtyForkWarning(4, 'main')
    expect(warn).toContain('4 处未提交改动')
    expect(warn).toContain('基于 main 创建')
    expect(warn).toContain('git stash')
  })

  it('fetches worktrees on-demand only for Git projects in workspaceStoreFactory and syncs mutations', async () => {
    const deps = makeMockTransportDeps()
    const store = createWorkspaceStore(deps)
    await store.getState().bootstrap({ suppressOnboarding: true })

    // Non-Git projects never call transport.listWorktrees
    const svnList = await store.getState().refreshProjectWorktrees('proj-svn')
    const noneList = await store.getState().refreshProjectWorktrees('proj-none')
    expect(svnList).toEqual([])
    expect(noneList).toEqual([])
    expect(deps.transport.listWorktrees).not.toHaveBeenCalled()

    // Git project calls listWorktrees & stores result
    const gitList = await store
      .getState()
      .refreshProjectWorktrees('proj-git', { includeStatus: true })
    expect(gitList).toHaveLength(2)
    expect(deps.transport.listWorktrees).toHaveBeenCalledWith('proj-git', { includeStatus: true })
    expect(store.getState().worktreesByProject['proj-git']).toHaveLength(2)

    // Create, prune & remove trigger refreshes
    await store.getState().createProjectWorktree('proj-git', { branch: 'feat/demo' })
    expect(deps.transport.createWorktree).toHaveBeenCalledWith('proj-git', { branch: 'feat/demo' })

    await store.getState().pruneProjectWorktrees('proj-git')
    expect(deps.transport.pruneWorktrees).toHaveBeenCalledWith('proj-git')

    await store.getState().removeProjectWorktree('proj-git', {
      worktreePath: 'D:\\Repos\\patchbay.worktrees\\feat-auth-a1b2',
      force: false,
      deleteBranch: false
    })
    expect(deps.transport.removeWorktree).toHaveBeenCalledWith('proj-git', {
      worktreePath: 'D:\\Repos\\patchbay.worktrees\\feat-auth-a1b2',
      force: false,
      deleteBranch: false
    })

    // createSession passes through worktree binding
    const createdSess = await store.getState().createSession({
      projectId: 'proj-git',
      worktree: { mode: 'create', branch: 'feat/new-sess' }
    })
    expect(createdSess.worktreeBranch).toBe('feat/new-sess')
    expect(deps.transport.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-git',
        worktree: { mode: 'create', branch: 'feat/new-sess' }
      })
    )

    // Deleting project cleans worktrees cache & modal pointers
    store.getState().openWorktreeManager('proj-git')
    store.getState().openWorktreeDialog({ mode: 'create-session', projectId: 'proj-git' })
    await store.getState().deleteProject('proj-git')
    expect(store.getState().worktreesByProject['proj-git']).toBeUndefined()
    expect(store.getState().worktreeManagerProjectId).toBeNull()
    expect(store.getState().worktreeDialogRequest).toBeNull()
  })

  it('renders SessionRow & ProjectNode worktree badges while preserving single-layer grouping and hiding for non-Git', () => {
    const SessionRow = SessionRowComp
    const ProjectNode = ProjectNodeComp

    const noop = () => undefined
    const asyncNoop = async () => undefined
    const refObj = { current: null }
    const boolRef = { current: false }

    // SessionRow normal badge vs missing warning badge
    const wtRowHtml = renderToStaticMarkup(
      React.createElement(SessionRow as React.ComponentType<Record<string, unknown>>, {
        session: makeSession({
          worktreePath: 'D:\\Repos\\patchbay.worktrees\\feat-ui',
          worktreeBranch: 'wt/feat-ui'
        }),
        worktreeBadgeLabel: 'wt/feat-ui',
        worktreeBadgeMissing: false,
        worktreeBadgeTooltip: 'Worktree: wt/feat-ui',
        isActive: false,
        isChecked: false,
        isHighlighted: false,
        batchMode: false,
        canDeleteResources: true,
        deleteResourcesReason: null,
        isRenaming: false,
        isEditingTags: false,
        inlineEditValue: '',
        allTags: [],
        dropClass: '',
        inlineEditInputRef: refObj,
        skipNextBlurCommitRef: boolRef,
        onInlineEditValueChange: noop,
        onCommitInlineEdit: asyncNoop,
        onCancelInlineEdit: noop,
        onSessionDragStart: noop,
        onSessionDragEnd: noop,
        onSessionDragOver: noop,
        onSessionDragLeave: noop,
        onSessionDrop: noop,
        onSessionContextMenu: noop,
        onNavRowKeyDown: noop,
        onSessionInteraction: noop,
        onActivateSession: noop,
        onShiftArrowSession: noop,
        onStartRenameSession: noop,
        onTogglePinSession: noop,
        onDeleteSession: noop,
        onDeleteKeySession: noop
      })
    )
    expect(wtRowHtml).toContain('sidebar-session-wt-badge')
    expect(wtRowHtml).toContain('wt/feat-ui')
    expect(wtRowHtml).not.toContain('sidebar-session-wt-badge is-missing')

    const missingRowHtml = renderToStaticMarkup(
      React.createElement(SessionRow as React.ComponentType<Record<string, unknown>>, {
        session: makeSession({
          worktreePath: 'D:\\Repos\\patchbay.worktrees\\deleted',
          worktreeBranch: 'wt/deleted'
        }),
        worktreeBadgeLabel: 'wt/deleted',
        worktreeBadgeMissing: true,
        worktreeBadgeTooltip: '警告：目录已缺失',
        isActive: false,
        isChecked: false,
        isHighlighted: false,
        batchMode: false,
        canDeleteResources: true,
        deleteResourcesReason: null,
        isRenaming: false,
        isEditingTags: false,
        inlineEditValue: '',
        allTags: [],
        dropClass: '',
        inlineEditInputRef: refObj,
        skipNextBlurCommitRef: boolRef,
        onInlineEditValueChange: noop,
        onCommitInlineEdit: asyncNoop,
        onCancelInlineEdit: noop,
        onSessionDragStart: noop,
        onSessionDragEnd: noop,
        onSessionDragOver: noop,
        onSessionDragLeave: noop,
        onSessionDrop: noop,
        onSessionContextMenu: noop,
        onNavRowKeyDown: noop,
        onSessionInteraction: noop,
        onActivateSession: noop,
        onShiftArrowSession: noop,
        onStartRenameSession: noop,
        onTogglePinSession: noop,
        onDeleteSession: noop,
        onDeleteKeySession: noop
      })
    )
    expect(missingRowHtml).toContain('sidebar-session-wt-badge is-missing')
    expect(missingRowHtml).toContain('目录缺失')

    // ProjectNode renders WT N badge for Git project with linked worktrees, hides for SVN, and keeps flat single-layer children
    const gitProject = makeProject()
    const svnProject = makeProject({ id: 'proj-svn', name: 'SvnApp', vcsType: 'svn' })
    const linkedWt = makeWorktree()
    const boundSession = makeSession({
      id: 'sess-wt',
      title: 'WT Task',
      worktreePath: linkedWt.path,
      worktreeBranch: linkedWt.branch
    })

    const fakeTree = {
      highlightedSessionId: null,
      filterVisibility: {
        filterActive: false,
        hasAnyMatch: true,
        visibleProjectIds: new Set(['proj-git', 'proj-svn']),
        visibleProjectGroupIds: new Set<string>(),
        visibleSessionGroupIds: new Set<string>(),
        effectiveProjectGroupExpanded: new Map<string, boolean>(),
        effectiveSessionGroupExpanded: new Map<string, boolean>()
      },
      activeSidebarPath: {
        activeProjectId: 'proj-git',
        activeSessionGroupId: null,
        activeProjectGroupIds: new Set<string>()
      },
      visibleSessionGroups: [],
      filteredSessions: [boundSession],
      pinnedSessionGroupIdSet: new Set<string>(),
      allTags: [],
      isProjectExpanded: () => true,
      toggleProjectCollapsed: noop,
      toggleSessionGroupCollapse: noop
    }
    const fakeInline = {
      inlineEdit: null,
      inlineEditValue: '',
      inlineEditInputRef: refObj,
      skipNextBlurCommitRef: boolRef,
      setInlineEditValue: noop,
      startInlineEdit: noop,
      commitInlineEdit: asyncNoop,
      cancelInlineEdit: noop
    }
    const fakeDnd = {
      dragPayload: null,
      draggedSessionRecord: null,
      setDragPayload: noop,
      clearDragState: noop,
      updateDropIndicator: noop,
      clearDropIfLeaving: noop,
      dropClassFor: () => '',
      handleDropProject: asyncNoop,
      handleDropSessionGroup: asyncNoop,
      handleDropSession: asyncNoop,
      handleSessionDragStart: noop,
      handleSessionDragOver: noop,
      handleSessionDragLeave: noop,
      handleSessionDrop: noop
    }

    const commonNodeProps = {
      selectedProjectId: 'proj-git',
      activeSessionId: null,
      batchMode: false,
      selectedSessionIdSet: new Set<string>(),
      caps: deriveRemoteCapabilities('local-ipc', null),
      tree: fakeTree as never,
      inline: fakeInline as never,
      dnd: fakeDnd as never,
      selectProject: noop,
      newSessionGroupForProject: null,
      setNewSessionGroupForProject: noop,
      newSessionGroupName: '',
      setNewSessionGroupName: noop,
      submittingForm: false,
      openNewSessionGroupForm: noop,
      handleSubmitNewSessionGroup: asyncNoop,
      handleQuickCreateSession: asyncNoop,
      openProjectContextMenu: noop,
      onOpenRelocateProject: noop,
      onOpenWorktreeManager: noop,
      openSessionGroupContextMenu: noop,
      openSessionContextMenu: noop,
      handleNavRowKeyDown: noop,
      handleSessionInteraction: noop,
      handleActivateSession: noop,
      handleShiftArrowSession: noop,
      handleStartRenameSession: noop,
      handleTogglePinSession: noop,
      handleConfirmDeleteProject: asyncNoop,
      handleConfirmDeleteSessionGroup: asyncNoop,
      handleToggleArchiveSessionGroup: asyncNoop,
      handleDeleteSession: noop,
      handleDeleteKeySession: noop
    }

    const gitNodeHtml = renderToStaticMarkup(
      React.createElement(ProjectNode as React.ComponentType<Record<string, unknown>>, {
        ...commonNodeProps,
        project: gitProject,
        worktreesByProject: {
          'proj-git': [
            makeWorktree({ path: gitProject.rootPath, branch: 'main', isMain: true }),
            linkedWt
          ]
        }
      })
    )
    expect(gitNodeHtml).toContain('sidebar-wt-badge')
    expect(gitNodeHtml).toContain('WT 1')
    expect(gitNodeHtml).toContain('sidebar-session-wt-badge')
    expect(gitNodeHtml).toContain('wt/feat-auth-a1b2')
    // Single-layer grouping invariant: no nested worktree tree folder inserted under ProjectNode
    expect(gitNodeHtml).not.toContain('sidebar-worktree-group')

    const svnNodeHtml = renderToStaticMarkup(
      React.createElement(ProjectNode as React.ComponentType<Record<string, unknown>>, {
        ...commonNodeProps,
        project: svnProject,
        worktreesByProject: {
          'proj-svn': [linkedWt]
        }
      })
    )
    expect(svnNodeHtml).not.toContain('sidebar-wt-badge')
    expect(svnNodeHtml).not.toContain('WT 1')
  })

  it('renders WorktreeManagerModal & CreateWorktreeDialog in local vs remote read-only mode', () => {
    const useWorkspaceStore = useWorkspaceStoreRef
    const useRemoteHostStore = useRemoteHostStoreRef
    const WorktreeManagerModal = WorktreeManagerModalComp
    const CreateWorktreeDialog = CreateWorktreeDialogComp

    const gitProject = makeProject()
    const mainWt = makeWorktree({
      path: gitProject.rootPath,
      branch: 'main',
      isMain: true,
      mergeStatus: 'ancestor',
      ahead: 0,
      behind: 0
    })
    const linkedWt = makeWorktree({
      dirtyCount: 2,
      ahead: 3,
      behind: 1,
      mergeStatus: 'patch-equivalent'
    })
    const runningSession = makeSession({
      id: 'sess-running',
      title: '正在构建',
      status: 'running',
      worktreePath: linkedWt.path,
      worktreeBranch: linkedWt.branch
    })

    useWorkspaceStore.setState({
      projects: [gitProject],
      sessions: [runningSession],
      worktreesByProject: { 'proj-git': [mainWt, linkedWt] },
      worktreeLoadingByProject: { 'proj-git': false },
      worktreeErrorByProject: { 'proj-git': null }
    })

    // Local mode renders status pills, merge/rebase copy buttons, and busy-session disabled delete button
    const localMgrHtml = renderToStaticMarkup(
      React.createElement(WorktreeManagerModal, {
        open: true,
        project: gitProject,
        onClose: () => undefined
      })
    )
    expect(localMgrHtml).toContain('Git Worktree 管理')
    expect(localMgrHtml).toContain('补丁等价已合入')
    expect(localMgrHtml).toContain('未提交 2')
    expect(localMgrHtml).toContain('↑3 ↓1')
    expect(localMgrHtml).toContain('复制 Merge')
    expect(localMgrHtml).toContain('复制 Rebase')
    expect(localMgrHtml).toContain('1 运行中')
    expect(localMgrHtml).toContain('正在构建')

    // Remote read-only mode displays read-only banner & disables mutating controls
    useRemoteHostStore.setState({
      mode: 'remote-ws',
      connectionState: {
        status: 'connected',
        baseUrl: 'http://127.0.0.1:4721',
        deviceId: 'dev-1',
        deviceName: 'Remote',
        lastSeq: 1,
        epoch: 1,
        reconnectAttempt: 0,
        nextRetryAt: null,
        lastError: null,
        revokedReason: null,
        policy: {
          deviceKind: 'remote-desktop',
          forceApprovalForRemote: true,
          allowRemoteDiscard: false,
          allowRemoteTerminal: false,
          allowRemoteExternalIde: false
        }
      }
    })

    const remoteMgrHtml = renderToStaticMarkup(
      React.createElement(WorktreeManagerModal, {
        open: true,
        project: gitProject,
        onClose: () => undefined
      })
    )
    expect(remoteMgrHtml).toContain('当前为远程连接模式')
    expect(remoteMgrHtml).toContain('复制 Merge')

    const remoteForkDialogHtml = renderToStaticMarkup(
      React.createElement(CreateWorktreeDialog, {
        open: true,
        request: {
          mode: 'fork-session',
          projectId: 'proj-git',
          sourceSessionId: 'sess-running',
          upToMessageId: 'msg-42'
        },
        onClose: () => undefined
      })
    )
    expect(remoteForkDialogHtml).toContain('Fork 到新 Worktree')
    expect(remoteForkDialogHtml).toContain('远程连接模式下禁止')
    expect(remoteForkDialogHtml).toContain('从指定消息节点分叉上下文')
  })

  it('wires sidebar context menus, message footer fork-to-worktree entry, and App modal mounts without violating contracts', () => {
    const contextMenuSrc = readRepoFile('src/renderer/components/sidebar/useSidebarContextMenu.ts')
    const chatPaneSrc = readRepoFile('src/renderer/components/ChatPane.tsx')
    const msgCardSrc = readRepoFile('src/renderer/components/chat/ChatMessageCard.tsx')
    const msgActionsSrc = readRepoFile('src/renderer/components/chat/useChatMessageActions.ts')
    const appSrc = readRepoFile('src/renderer/App.tsx')
    const managerSrc = readRepoFile('src/renderer/components/WorktreeManagerModal.tsx')

    // Sidebar context menu entries gated on Git projects
    expect(contextMenuSrc).toContain('proj-new-session-worktree')
    expect(contextMenuSrc).toContain('proj-manage-worktrees')
    expect(contextMenuSrc).toContain('sess-fork-worktree')
    expect(contextMenuSrc).toContain('shouldShowWorktreeEntriesForProject')

    // Message action fork-to-worktree gated on Git projects
    expect(msgActionsSrc).toContain('handleForkToWorktreeFromMessage')
    expect(chatPaneSrc).toContain('shouldShowWorktreeEntriesForProject(activeProject)')
    expect(chatPaneSrc).toContain('onForkToWorktreeFromMessage')
    expect(msgCardSrc).toContain('Fork 到新 Worktree')

    // ModalShell & ConfirmDialogHost reused
    expect(managerSrc).toContain('ModalShell')
    expect(managerSrc).toContain('confirmAction')
    expect(appSrc).toContain('WorktreeManagerModal')
    expect(appSrc).toContain('CreateWorktreeDialog')
    expect(appSrc).toContain('worktreeManagerProjectId')
    expect(appSrc).toContain('worktreeDialogRequest')
  })
})
