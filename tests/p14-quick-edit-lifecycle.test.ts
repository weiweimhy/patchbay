import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DESKTOP_GUARD, DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { DEFAULT_SHORTCUT_SETTINGS } from '@shared/shortcuts'
import type {
  AppCloseGuardRequest,
  AppCloseGuardResponse
} from '@shared/ipc'
import type {
  DesktopGuardSettings,
  FileContentResult,
  FileDiffView,
  PatchbaySettings,
  WorktreeInfo,
  WriteProjectFileInput,
  WriteProjectFileResult
} from '@shared/types'
import {
  createQuickEditLifecycleCoordinator,
  collectAffectedTabIdsForClose,
  type ElectronAppCloseBridge,
  type QuickEditDraftLike,
  type WorkbenchTabLike
} from '@renderer/utils/quickEditLifecycle'
import {
  createDialogStore,
  type ConfirmChoiceOptions,
  type ConfirmChoiceResult
} from '@renderer/utils/uiPrimitiveStores'
import { resolveWorkbenchSubTabAction } from '@renderer/utils/workbenchShortcuts'
import { RendererCloseCoordinator } from '../src/main/lifecycle/RendererCloseCoordinator'
import {
  TrayAndCloseGuard,
  type ActiveTaskSummary,
  type ClosePromptResult,
  type TrayLike
} from '../src/main/lifecycle/TrayAndCloseGuard'

const repoRoot = path.resolve(__dirname, '..')

const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

interface WorkbenchStoreLike {
  getState(): {
    byProject: Record<string, { tabs: WorkbenchTabLike[] } | undefined>
    quickEditDrafts: Record<string, QuickEditDraftLike & { text: string }>
    openFilePreview(
      projectId: string,
      relPath: string,
      opts?: { worktreePath?: string | null }
    ): Promise<unknown>
    enterQuickEdit(
      projectId: string,
      relPath: string,
      opts?: { worktreePath?: string | null; tabId?: string }
    ): QuickEditDraftLike | null
    updateQuickEditDraft(scopeKey: string, nextText: string): void
    saveQuickEditDraft(scopeKey: string): Promise<WriteProjectFileResult>
    discardQuickEditDraft(scopeKey: string): void
    closeTab(projectId: string, tabId: string): void
    closeOtherTabs(projectId: string, keepTabId: string): void
    closeTabsToRight(projectId: string, fromTabId: string): void
    closeAllClosableTabs(projectId: string): void
    setSelectedWorktree(projectId: string, worktreePath: string | null): boolean
    handleWorktreeRemoved(projectId: string, removedWorktreePath: string): boolean
    syncAvailableWorktrees(projectId: string, worktrees: readonly WorktreeInfo[]): string[]
  }
}

const workbenchStoreModPath = '@renderer/stores/workbenchStore'
const workbenchTabBarModPath = '@renderer/components/workbench/WorkbenchTabBar'

const { createWorkbenchStore } = (await import(workbenchStoreModPath)) as {
  createWorkbenchStore: (
    deps: Record<string, unknown>,
    opts?: { storage?: null; persistThrottleMs?: number }
  ) => WorkbenchStoreLike
}

const { WorkbenchDocTabBar, openWorkbenchTabContextMenu } = (await import(
  workbenchTabBarModPath
)) as {
  WorkbenchDocTabBar: React.ComponentType<Record<string, unknown>>
  openWorkbenchTabContextMenu: (params: Record<string, unknown>) => void
}

afterEach(() => {
  vi.useRealTimers()
})

function makeEditableFile(
  relPath: string,
  content: string,
  overrides?: Partial<FileContentResult>
): FileContentResult {
  const sha = overrides?.sha256 ?? `sha-${relPath}-${content.length}-${content.slice(0, 8)}`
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

function makeMockWorkbenchDeps(
  writeImpl?: (input: WriteProjectFileInput) => Promise<WriteProjectFileResult>
) {
  const readProjectFile = vi.fn(
    async (_projectId: string, relPath: string, worktreePath?: string | null) => {
      const tag = worktreePath ? `wt:${worktreePath}` : 'main'
      return makeEditableFile(relPath, `orig(${tag}):${relPath}\n`, {
        absPath: worktreePath
          ? `${worktreePath}\\${relPath.replace(/\//g, '\\')}`
          : `D:\\repo\\${relPath.replace(/\//g, '\\')}`,
        sha256: `sha:${tag}:${relPath}`
      })
    }
  )

  const writeProjectFile = vi.fn(
    writeImpl ??
      (async (input: WriteProjectFileInput): Promise<WriteProjectFileResult> => ({
        ok: true,
        changed: true,
        file: makeEditableFile(input.relPath, input.content, {
          absPath: input.worktreePath
            ? `${input.worktreePath}\\${input.relPath.replace(/\//g, '\\')}`
            : `D:\\repo\\${input.relPath.replace(/\//g, '\\')}`,
          sha256: `sha:saved:${input.relPath}:${input.content.length}`,
          mtimeMs: 2000
        })
      }))
  )

  return {
    listDirectory: vi.fn(async () => []),
    readProjectFile,
    writeProjectFile,
    getFileDiff: vi.fn(
      async (_pid: string, relPath: string): Promise<FileDiffView> => ({
        relPath,
        baselineSource: 'vcs',
        baselineState: 'snapshot',
        baselineContent: '',
        diskContent: '',
        baselineExists: true,
        diskExists: true,
        isBinary: false,
        canMutate: true,
        diskSha256: 'sha-empty',
        lineEnding: 'LF',
        diskMtimeMs: 1000,
        hunks: [],
        canUndo: false,
        externalConflict: false
      })
    ),
    getVcsKind: vi.fn(async () => 'git' as const),
    getVcsBranch: vi.fn(async () => 'main'),
    getVcsStatus: vi.fn(async () => []),
    getVcsLog: vi.fn(async () => []),
    getVcsCommitDiff: vi.fn(async () => []),
    getVcsBlame: vi.fn(async () => []),
    listTerminals: vi.fn(async () => []),
    createTerminal: vi.fn(async (projectId: string) => ({
      terminalId: 't1',
      projectId,
      title: 'Term',
      cwd: 'D:\\repo',
      shell: 'pwsh',
      pid: 1,
      createdAt: 1,
      alive: true
    })),
    closeTerminal: vi.fn(async () => {}),
    listSessionDiffs: vi.fn(async () => [])
  }
}

function createCoordinatorHarness(opts?: {
  writeImpl?: (input: WriteProjectFileInput) => Promise<WriteProjectFileResult>
  promptChoice?: (options: ConfirmChoiceOptions) => Promise<ConfirmChoiceResult>
  projectNames?: Record<string, string>
  now?: () => number
  closeBypassTtlMs?: number
}) {
  const deps = makeMockWorkbenchDeps(opts?.writeImpl)
  const store = createWorkbenchStore(deps, { storage: null, persistThrottleMs: 0 })
  const promptChoice = vi.fn(
    opts?.promptChoice ?? (async (): Promise<ConfirmChoiceResult> => 'cancel')
  )
  const notifyToast = vi.fn()

  const coordinator = createQuickEditLifecycleCoordinator({
    getTabsForProject: (projectId) => store.getState().byProject[projectId]?.tabs ?? [],
    getDrafts: () => store.getState().quickEditDrafts,
    saveDraft: (scopeKey) => store.getState().saveQuickEditDraft(scopeKey),
    discardDraft: (scopeKey) => store.getState().discardQuickEditDraft(scopeKey),
    closeTabNow: (projectId, tabId) => store.getState().closeTab(projectId, tabId),
    closeOtherTabsNow: (projectId, keepTabId) => store.getState().closeOtherTabs(projectId, keepTabId),
    closeTabsToRightNow: (projectId, fromTabId) =>
      store.getState().closeTabsToRight(projectId, fromTabId),
    closeAllClosableTabsNow: (projectId) => store.getState().closeAllClosableTabs(projectId),
    promptChoice,
    notifyToast,
    resolveProjectName: (projectId) => opts?.projectNames?.[projectId],
    now: opts?.now,
    closeBypassTtlMs: opts?.closeBypassTtlMs
  })

  return { deps, store, promptChoice, notifyToast, coordinator }
}

async function openAndDirtyFile(
  store: WorkbenchStoreLike,
  projectId: string,
  relPath: string,
  nextText: string,
  worktreePath: string | null = null
) {
  await store.getState().openFilePreview(projectId, relPath, { worktreePath })
  const tabs = store.getState().byProject[projectId]?.tabs ?? []
  const tab = tabs.find(
    (t) =>
      t.kind === 'preview' &&
      t.relPath === relPath &&
      (t.worktreePath ?? null) === worktreePath
  )
  expect(tab).toBeDefined()
  const draft = store.getState().enterQuickEdit(projectId, relPath, {
    worktreePath,
    tabId: tab!.id
  })
  expect(draft).not.toBeNull()
  store.getState().updateQuickEditDraft(draft!.scopeKey, nextText)
  return { tab: tab!, scopeKey: draft!.scopeKey }
}

function createSettingsFixture(desktopPatch?: Partial<DesktopGuardSettings>): PatchbaySettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    desktop: {
      ...structuredClone(DEFAULT_DESKTOP_GUARD),
      ...desktopPatch,
      notifications: {
        ...DEFAULT_DESKTOP_GUARD.notifications,
        ...(desktopPatch?.notifications ?? {})
      }
    }
  }
}

function createFakeTray(): { tray: TrayLike; isDestroyed: () => boolean; triggerQuit: () => void } {
  let destroyed = false
  let lastTemplate: Array<{ id?: string; click?: () => void }> = []
  const tray: TrayLike = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn((menu) => {
      if (Array.isArray(menu)) {
        lastTemplate = menu as Array<{ id?: string; click?: () => void }>
      }
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => {
      destroyed = true
    })
  }
  return {
    tray,
    isDestroyed: () => destroyed,
    triggerQuit: () => {
      lastTemplate.find((item) => item.id === 'quit')?.click?.()
    }
  }
}

function createCloseEvent() {
  const evt = {
    defaultPrevented: false,
    preventDefault: vi.fn(() => {
      evt.defaultPrevented = true
    })
  }
  return evt
}

function makeWorktree(pathStr: string, overrides?: Partial<WorktreeInfo>): WorktreeInfo {
  return {
    path: pathStr,
    head: 'abc1234',
    branch: 'feat/wt',
    detached: false,
    bare: false,
    isMain: false,
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    missing: false,
    dirtyCount: 0,
    ahead: 0,
    behind: 0,
    baseRef: 'main',
    mergeStatus: 'unmerged',
    ...overrides
  }
}

describe('P14.5 Tri-state ConfirmChoice dialog store compatibility', () => {
  it('resolves primary / secondary / cancel choices and stays compatible with boolean confirm()', async () => {
    const dialogStore = createDialogStore()

    const p1 = dialogStore.getState().confirmChoice({
      title: '保存未保存修改？',
      message: 'a.ts 有未保存修改',
      primaryLabel: '保存',
      secondaryLabel: '放弃',
      cancelLabel: '取消'
    })
    const p2 = dialogStore.getState().confirm({
      title: '删除项目',
      message: '确认删除？'
    })
    const p3 = dialogStore.getState().confirmChoice({
      title: '批量关闭',
      message: '2 个文件未保存',
      primaryLabel: '全部保存',
      secondaryLabel: '全部放弃'
    })

    expect(dialogStore.getState().active?.secondaryLabel).toBe('放弃')
    expect(dialogStore.getState().queue).toHaveLength(2)

    dialogStore.getState().resolveActiveChoice('secondary')
    expect(await p1).toBe('secondary')

    dialogStore.getState().resolveActive(true)
    expect(await p2).toBe(true)

    dialogStore.getState().reset()
    expect(await p3).toBe('cancel')
  })
})

describe('P14.5 Unified async Tab close coordinator (single / others / right / all / middle-click / Ctrl+W)', () => {
  it('computes affected tabs accurately for single / others / right / all while skipping builtin tabs', () => {
    const tabs = [
      { id: 'builtin:hub', kind: 'hub' as const, title: '总览' },
      { id: 'builtin:files', kind: 'files' as const, title: '文件' },
      { id: 'preview:a.ts', kind: 'preview' as const, title: 'a.ts', relPath: 'a.ts' },
      { id: 'preview:b.ts', kind: 'preview' as const, title: 'b.ts', relPath: 'b.ts' },
      { id: 'preview:c.ts', kind: 'preview' as const, title: 'c.ts', relPath: 'c.ts' }
    ]

    expect([...collectAffectedTabIdsForClose(tabs, 'single', 'preview:b.ts')]).toEqual([
      'preview:b.ts'
    ])
    expect([...collectAffectedTabIdsForClose(tabs, 'single', 'builtin:files')]).toEqual([])
    expect([...collectAffectedTabIdsForClose(tabs, 'others', 'preview:b.ts')]).toEqual([
      'preview:a.ts',
      'preview:c.ts'
    ])
    expect([...collectAffectedTabIdsForClose(tabs, 'right', 'preview:a.ts')]).toEqual([
      'preview:b.ts',
      'preview:c.ts'
    ])
    expect([...collectAffectedTabIdsForClose(tabs, 'all')]).toEqual([
      'preview:a.ts',
      'preview:b.ts',
      'preview:c.ts'
    ])
  })

  it('closes clean preview tabs immediately without prompting', async () => {
    const { store, promptChoice, coordinator } = createCoordinatorHarness()
    await store.getState().openFilePreview('p1', 'clean.ts')

    const outcome = await coordinator.requestCloseTab('p1', 'preview:clean.ts')
    expect(outcome).toMatchObject({ proceed: true, decision: 'no-dirty' })
    expect(promptChoice).not.toHaveBeenCalled()
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === 'preview:clean.ts')).toBe(
      false
    )
  })

  it('intercepts single tab close with Save / Discard / Cancel choices', async () => {
    // 1) Cancel keeps tab and dirty draft
    const hCancel = createCoordinatorHarness({ promptChoice: async () => 'cancel' })
    const { tab: t1, scopeKey: sk1 } = await openAndDirtyFile(hCancel.store, 'p1', 'a.ts', 'edited\n')
    const resCancel = await hCancel.coordinator.requestCloseTab('p1', t1.id)
    expect(resCancel).toMatchObject({ proceed: false, decision: 'cancelled' })
    expect(hCancel.promptChoice).toHaveBeenCalledWith(
      expect.objectContaining({ primaryLabel: '保存', secondaryLabel: '放弃', cancelLabel: '取消' })
    )
    expect(hCancel.deps.writeProjectFile).not.toHaveBeenCalled()
    expect(hCancel.store.getState().byProject.p1?.tabs.some((t) => t.id === t1.id)).toBe(true)
    expect(hCancel.store.getState().quickEditDrafts[sk1]?.dirty).toBe(true)

    // 2) Discard closes tab and cleans draft without writing disk
    const hDiscard = createCoordinatorHarness({ promptChoice: async () => 'secondary' })
    const { tab: t2, scopeKey: sk2 } = await openAndDirtyFile(
      hDiscard.store,
      'p1',
      'b.ts',
      'discard-me\n'
    )
    const resDiscard = await hDiscard.coordinator.requestCloseTab('p1', t2.id)
    expect(resDiscard).toMatchObject({ proceed: true, decision: 'discarded' })
    expect(hDiscard.deps.writeProjectFile).not.toHaveBeenCalled()
    expect(hDiscard.store.getState().byProject.p1?.tabs.some((t) => t.id === t2.id)).toBe(false)
    expect(hDiscard.store.getState().quickEditDrafts[sk2]).toBeUndefined()

    // 3) Save persists to disk then closes tab and cleans draft
    const hSave = createCoordinatorHarness({ promptChoice: async () => 'primary' })
    const { tab: t3, scopeKey: sk3 } = await openAndDirtyFile(hSave.store, 'p1', 'c.ts', 'save-me\n')
    const resSave = await hSave.coordinator.requestCloseTab('p1', t3.id)
    expect(resSave).toMatchObject({
      proceed: true,
      decision: 'saved',
      savedScopeKeys: [sk3],
      failedDrafts: []
    })
    expect(hSave.deps.writeProjectFile).toHaveBeenCalledTimes(1)
    expect(hSave.store.getState().byProject.p1?.tabs.some((t) => t.id === t3.id)).toBe(false)
    expect(hSave.store.getState().quickEditDrafts[sk3]).toBeUndefined()
  })

  it('batches dirty drafts into a single summary prompt for close-others / close-right / close-all', async () => {
    const { store, deps, promptChoice, coordinator } = createCoordinatorHarness({
      promptChoice: async () => 'primary'
    })

    const fA = await openAndDirtyFile(store, 'p1', 'a.ts', 'edit-a\n')
    const fB = await openAndDirtyFile(store, 'p1', 'b.ts', 'edit-b\n')
    const fC = await openAndDirtyFile(store, 'p1', 'c.ts', 'edit-c\n')

    // Close tabs to the right of a.ts -> prompts once for b.ts & c.ts, leaves a.ts dirty
    const resRight = await coordinator.requestCloseTabsToRight('p1', fA.tab.id)
    expect(resRight).toMatchObject({
      proceed: true,
      decision: 'saved',
      savedScopeKeys: [fB.scopeKey, fC.scopeKey]
    })
    expect(promptChoice).toHaveBeenCalledTimes(1)
    expect(promptChoice).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryLabel: '全部保存',
        secondaryLabel: '全部放弃',
        cancelLabel: '取消'
      })
    )
    expect(deps.writeProjectFile).toHaveBeenCalledTimes(2)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === fA.tab.id)).toBe(true)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === fB.tab.id)).toBe(false)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === fC.tab.id)).toBe(false)
    expect(store.getState().quickEditDrafts[fA.scopeKey]?.dirty).toBe(true)

    // Reopen d.ts dirty and test close-others keeping d.ts (should save a.ts and close it)
    const fD = await openAndDirtyFile(store, 'p1', 'd.ts', 'edit-d\n')
    const resOthers = await coordinator.requestCloseOtherTabs('p1', fD.tab.id)
    expect(resOthers).toMatchObject({ proceed: true, decision: 'saved', savedScopeKeys: [fA.scopeKey] })
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === fA.tab.id)).toBe(false)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === fD.tab.id)).toBe(true)

    // Close all closable tabs -> saves d.ts and closes it
    const resAll = await coordinator.requestCloseAllClosableTabs('p1')
    expect(resAll).toMatchObject({ proceed: true, decision: 'saved', savedScopeKeys: [fD.scopeKey] })
    expect(
      store.getState().byProject.p1?.tabs.filter((t) => !t.id.startsWith('builtin:'))
    ).toHaveLength(0)
  })

  it('on partial batch save failure: clears succeeded drafts, keeps failed drafts, and aborts close', async () => {
    const { store, notifyToast, coordinator } = createCoordinatorHarness({
      promptChoice: async () => 'primary',
      writeImpl: async (input) => {
        if (input.relPath === 'fail.ts') {
          return {
            ok: false,
            code: 'CONFLICT',
            message: '磁盘文件已被外部修改'
          }
        }
        return {
          ok: true,
          changed: true,
          file: makeEditableFile(input.relPath, input.content, { sha256: 'sha-ok-saved' })
        }
      }
    })

    const okFile = await openAndDirtyFile(store, 'p1', 'ok.ts', 'ok-edited\n')
    const failFile = await openAndDirtyFile(store, 'p1', 'fail.ts', 'fail-edited\n')

    const outcome = await coordinator.requestCloseAllClosableTabs('p1')
    expect(outcome.proceed).toBe(false)
    expect(outcome.decision).toBe('save-failed')
    expect(outcome.savedScopeKeys).toEqual([okFile.scopeKey])
    expect(outcome.failedDrafts).toHaveLength(1)
    expect(outcome.failedDrafts[0]?.code).toBe('CONFLICT')

    // Succeeded item is clean; failed item retains dirty text & conflict status; tabs remain open (close aborted)
    expect(store.getState().quickEditDrafts[okFile.scopeKey]?.dirty).toBe(false)
    expect(store.getState().quickEditDrafts[failFile.scopeKey]?.dirty).toBe(true)
    expect(store.getState().quickEditDrafts[failFile.scopeKey]?.status).toBe('conflict')
    expect(store.getState().quickEditDrafts[failFile.scopeKey]?.text).toBe('fail-edited\n')
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === okFile.tab.id)).toBe(true)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === failFile.tab.id)).toBe(true)
    expect(notifyToast).toHaveBeenCalledTimes(1)
  })

  it('routes WorkbenchTabBar context-menu batch close items and doc tab close actions through the async coordinator', async () => {
    const { store, promptChoice, coordinator } = createCoordinatorHarness({
      promptChoice: async () => 'secondary'
    })
    const fA = await openAndDirtyFile(store, 'p1', 'a.ts', 'dirty-a\n')
    const fB = await openAndDirtyFile(store, 'p1', 'b.ts', 'dirty-b\n')

    const tabs = store.getState().byProject.p1?.tabs ?? []
    const closableTabs = tabs.filter((t) => !t.id.startsWith('builtin:'))

    let capturedMenuItems: Array<{ id: string; onSelect?: () => void }> = []
    openWorkbenchTabContextMenu({
      e: { preventDefault: vi.fn(), stopPropagation: vi.fn(), clientX: 10, clientY: 20 },
      tab: fA.tab,
      projectId: 'p1',
      tabs,
      closableTabs,
      projectState: undefined,
      projectScopedSessionId: null,
      shortcuts: DEFAULT_SHORTCUT_SETTINGS,
      openMenu: vi.fn(),
      openFileIdeContextMenu: (
        _e: unknown,
        _relPath: string,
        opts: { extraItems?: Array<{ id: string; onSelect?: () => void }> }
      ) => {
        capturedMenuItems = opts.extraItems ?? []
      },
      resolveTabDiffCacheKey: () => null,
      closeTab: (pid: string, tid: string) => coordinator.requestCloseTab(pid, tid),
      closeOtherTabs: (pid: string, tid: string) => coordinator.requestCloseOtherTabs(pid, tid),
      closeTabsToRight: (pid: string, tid: string) => coordinator.requestCloseTabsToRight(pid, tid),
      closeAllClosableTabs: (pid: string) => coordinator.requestCloseAllClosableTabs(pid),
      openFilePreview: vi.fn(async () => {}),
      openDiffTab: vi.fn(async () => {}),
      onRevealFile: vi.fn()
    })

    const closeRightItem = capturedMenuItems.find((i) => i.id === 'close-right-tabs')
    expect(closeRightItem).toBeDefined()
    closeRightItem!.onSelect?.()
    await new Promise((r) => setTimeout(r, 10))
    expect(promptChoice).toHaveBeenCalledTimes(1)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === fB.tab.id)).toBe(false)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === fA.tab.id)).toBe(true)

    // Verify WorkbenchDocTabBar renders close buttons & dirty dot cleanly, and middle-click/close-all wiring exists
    const html = renderToStaticMarkup(
      React.createElement(WorkbenchDocTabBar, {
        projectId: 'p1',
        closableTabs: [fA.tab],
        activeTabId: fA.tab.id,
        isDiffSectionActive: true,
        disambigLabels: {},
        projectState: undefined,
        quickEditDrafts: store.getState().quickEditDrafts,
        shortcuts: DEFAULT_SHORTCUT_SETTINGS,
        resolveTabDiffCacheKey: () => null,
        onActivateTab: vi.fn(),
        onCloseTab: (pid: string, tid: string) => coordinator.requestCloseTab(pid, tid),
        onCloseAllClosableTabs: (pid: string) => coordinator.requestCloseAllClosableTabs(pid),
        onTabContextMenu: vi.fn()
      })
    )
    expect(html).toContain('tab-dirty-dot')
    expect(html).toContain('doc-tab-close')

    // Regression checks on wiring across UI entry points and RightWorkbench line-count budget
    const tabBarSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/workbench/WorkbenchTabBar.tsx'),
      'utf8'
    )
    expect(tabBarSrc).toContain('onAuxClick')
    expect(tabBarSrc).toContain('void onCloseTab(projectId, tab.id)')
    expect(tabBarSrc).toContain('void onCloseAllClosableTabs(projectId)')

    const adapterSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/workbench/useRightWorkbenchAdapter.ts'),
      'utf8'
    )
    expect(adapterSrc).toContain('quickEditLifecycle.requestCloseTab')
    expect(adapterSrc).toContain('quickEditLifecycle.requestCloseOtherTabs')
    expect(adapterSrc).toContain('quickEditLifecycle.requestCloseTabsToRight')
    expect(adapterSrc).toContain('quickEditLifecycle.requestCloseAllClosableTabs')

    const sidebarMenuSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/sidebar/useSidebarContextMenu.ts'),
      'utf8'
    )
    expect(sidebarMenuSrc).toContain('quickEditLifecycle.requestDeleteProjectGuard')

    const worktreeModalSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/WorktreeManagerModal.tsx'),
      'utf8'
    )
    expect(worktreeModalSrc).toContain('quickEditLifecycle.requestRemoveWorktreeGuard')

    const appSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/App.tsx'), 'utf8')
    expect(appSrc).toContain('quickEditLifecycle.bindElectronAppCloseGuard')
    expect(appSrc).toContain('quickEditLifecycle.handleBeforeUnload')

    const rwLines = fs
      .readFileSync(path.join(repoRoot, 'src/renderer/components/RightWorkbench.tsx'), 'utf8')
      .split(/\r?\n/).length
    expect(rwLines).toBeLessThan(1450)
  })

  it('allows Ctrl+W tab-close inside Quick Edit CM6 editor while blocking regular inputs and terminals', () => {
    const ctrlW = {
      key: 'w',
      code: 'KeyW',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false
    }

    // Inside Quick Edit CM6 editor -> triggers tab-close (routed to async coordinator)
    expect(
      resolveWorkbenchSubTabAction({
        shortcuts: DEFAULT_SHORTCUT_SETTINGS,
        event: ctrlW,
        surface: 'diff',
        hasBlockingModal: false,
        targetInEditable: true,
        targetInQuickEditEditor: true,
        targetInTerminal: false,
        targetInWorkbenchOrBody: true
      })
    ).toEqual({ type: 'tab-close' })

    // Inside find-bar input / regular input -> still blocked
    expect(
      resolveWorkbenchSubTabAction({
        shortcuts: DEFAULT_SHORTCUT_SETTINGS,
        event: ctrlW,
        surface: 'diff',
        hasBlockingModal: false,
        targetInEditable: true,
        targetInQuickEditEditor: false,
        targetInTerminal: false,
        targetInWorkbenchOrBody: true
      })
    ).toBeNull()

    // Inside terminal -> blocked so Shell backward-kill-word stays intact
    expect(
      resolveWorkbenchSubTabAction({
        shortcuts: DEFAULT_SHORTCUT_SETTINGS,
        event: ctrlW,
        surface: 'diff',
        hasBlockingModal: false,
        targetInEditable: false,
        targetInQuickEditEditor: false,
        targetInTerminal: true,
        targetInWorkbenchOrBody: true
      })
    ).toBeNull()
  })
})

describe('P14.5 Delete Project / Remove Worktree preflight & external Worktree deletion orphan protection', () => {
  it('preflights delete-project drafts: cancel blocks, discard clears drafts, save writes before proceeding', async () => {
    const hCancel = createCoordinatorHarness({
      promptChoice: async () => 'cancel',
      projectNames: { p1: 'Alpha' }
    })
    const d1 = await openAndDirtyFile(hCancel.store, 'p1', 'src/a.ts', 'dirty-p1\n')
    const d2 = await openAndDirtyFile(hCancel.store, 'p2', 'src/b.ts', 'dirty-p2\n')

    const cancelOut = await hCancel.coordinator.requestDeleteProjectGuard('p1', 'Alpha')
    expect(cancelOut).toMatchObject({ proceed: false, decision: 'cancelled' })
    expect(hCancel.store.getState().quickEditDrafts[d1.scopeKey]?.dirty).toBe(true)
    expect(hCancel.store.getState().quickEditDrafts[d2.scopeKey]?.dirty).toBe(true)

    // Save path writes dirty drafts before proceeding; subsequent resetProject clears project drafts
    const hSave = createCoordinatorHarness({
      promptChoice: async () => 'primary',
      projectNames: { p1: 'Alpha' }
    })
    const s1 = await openAndDirtyFile(hSave.store, 'p1', 'src/save-before-del.ts', 'saved-text\n')
    const s2 = await openAndDirtyFile(hSave.store, 'p2', 'src/other.ts', 'other-dirty\n')
    const saveOut = await hSave.coordinator.requestDeleteProjectGuard('p1', 'Alpha')
    expect(saveOut).toMatchObject({
      proceed: true,
      decision: 'saved',
      savedScopeKeys: [s1.scopeKey]
    })
    expect(hSave.deps.writeProjectFile).toHaveBeenCalledTimes(1)
    expect(hSave.store.getState().quickEditDrafts[s1.scopeKey]?.dirty).toBe(false)
    expect(hSave.store.getState().quickEditDrafts[s2.scopeKey]?.dirty).toBe(true)

    // Discard removes only p1 draft, keeps p2 draft untouched
    hCancel.promptChoice.mockResolvedValueOnce('secondary')
    const discardOut = await hCancel.coordinator.requestDeleteProjectGuard('p1', 'Alpha')
    expect(discardOut).toMatchObject({ proceed: true, decision: 'discarded' })
    expect(hCancel.store.getState().quickEditDrafts[d1.scopeKey]).toBeUndefined()
    expect(hCancel.store.getState().quickEditDrafts[d2.scopeKey]?.dirty).toBe(true)
  })

  it('preflights remove-worktree drafts scoped strictly to that worktree and clears discarded drafts so removal leaves no orphan', async () => {
    const wtPath = 'D:\\repo-wt-feat'
    const { store, deps, promptChoice, coordinator } = createCoordinatorHarness({
      promptChoice: async () => 'secondary'
    })

    const mainFile = await openAndDirtyFile(store, 'p1', 'shared.ts', 'main-dirty\n', null)
    const wtFile = await openAndDirtyFile(store, 'p1', 'shared.ts', 'wt-dirty\n', wtPath)

    const out = await coordinator.requestRemoveWorktreeGuard('p1', wtPath, 'feat/demo')
    expect(out).toMatchObject({ proceed: true, decision: 'discarded' })
    expect(promptChoice).toHaveBeenCalledTimes(1)
    expect(deps.writeProjectFile).not.toHaveBeenCalled()
    // Worktree draft discarded; main repo draft preserved untouched
    expect(store.getState().quickEditDrafts[wtFile.scopeKey]).toBeUndefined()
    expect(store.getState().quickEditDrafts[mainFile.scopeKey]?.dirty).toBe(true)

    // Subsequent handleWorktreeRemoved cleanly closes the worktree tab without leaving an orphan
    store.getState().handleWorktreeRemoved('p1', wtPath)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === wtFile.tab.id)).toBe(false)
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === mainFile.tab.id)).toBe(true)
  })

  it('protects dirty drafts in externally deleted non-selected Worktrees as orphaned, refuses writes, and downgrades close prompt', async () => {
    const wtGone = 'D:\\repo-wt-gone'
    const wtAlive = 'D:\\repo-wt-alive'
    const { store, deps, promptChoice, coordinator } = createCoordinatorHarness({
      promptChoice: async () => 'cancel'
    })

    // Open dirty draft in wtGone, clean draft in wtGone, and dirty draft in main repo (currently selected)
    const wtDirty = await openAndDirtyFile(store, 'p1', 'app.ts', 'unsaved-in-gone-wt\n', wtGone)
    await store.getState().openFilePreview('p1', 'clean.ts', { worktreePath: wtGone })
    store.getState().enterQuickEdit('p1', 'clean.ts', { worktreePath: wtGone })
    store.getState().setSelectedWorktree('p1', null) // Switch active scope back to main repo

    // Invalid empty/no-main worktree list must NOT falsely orphan anything
    expect(store.getState().syncAvailableWorktrees('p1', [])).toEqual([])
    expect(store.getState().quickEditDrafts[wtDirty.scopeKey]?.orphanedWorktree).toBe(false)

    // External deletion detected on refreshProjectWorktrees -> wtGone missing/disappeared
    const removed = store.getState().syncAvailableWorktrees('p1', [
      makeWorktree('D:\\repo', { isMain: true, branch: 'main' }),
      makeWorktree(wtAlive, { branch: 'feat/alive' }),
      makeWorktree(wtGone, { branch: 'feat/gone', missing: true, prunable: true })
    ])
    expect(removed).toEqual([wtGone])

    // Dirty draft in gone worktree is preserved, marked orphanedWorktree, tab kept, text copyable
    const orphanDraft = store.getState().quickEditDrafts[wtDirty.scopeKey]
    expect(orphanDraft?.orphanedWorktree).toBe(true)
    expect(orphanDraft?.dirty).toBe(true)
    expect(orphanDraft?.text).toBe('unsaved-in-gone-wt\n')
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === wtDirty.tab.id)).toBe(true)
    // Clean tab in gone worktree was cleaned up
    expect(
      store
        .getState()
        .byProject.p1?.tabs.some((t) => t.relPath === 'clean.ts' && t.worktreePath === wtGone)
    ).toBe(false)

    // Attempting to save orphaned draft MUST be refused without calling backend writeProjectFile (never writes to main repo)
    const saveRes = await store.getState().saveQuickEditDraft(wtDirty.scopeKey)
    expect(saveRes).toMatchObject({ ok: false, code: 'WORKTREE_UNAVAILABLE' })
    expect(deps.writeProjectFile).not.toHaveBeenCalled()

    // Closing an orphaned tab degrades prompt to Discard / Cancel (no misleading Save button)
    const closeCancel = await coordinator.requestCloseTab('p1', wtDirty.tab.id)
    expect(closeCancel).toMatchObject({ proceed: false, decision: 'cancelled' })
    const lastPrompt = promptChoice.mock.calls.at(-1)?.[0]
    expect(lastPrompt).toMatchObject({
      primaryLabel: '放弃修改并继续',
      primaryTone: 'danger',
      cancelLabel: '取消'
    })
    expect(lastPrompt?.secondaryLabel).toBeUndefined()

    // Choosing primary ("放弃修改并继续") closes the orphaned tab cleanly
    promptChoice.mockResolvedValueOnce('primary')
    const closeDiscard = await coordinator.requestCloseTab('p1', wtDirty.tab.id)
    expect(closeDiscard).toMatchObject({ proceed: true, decision: 'discarded' })
    expect(store.getState().byProject.p1?.tabs.some((t) => t.id === wtDirty.tab.id)).toBe(false)
    expect(store.getState().quickEditDrafts[wtDirty.scopeKey]).toBeUndefined()
  })
})

describe('P14.5 Main-process close guard, Renderer async save coordination, tray keep-alive & beforeunload fallback', () => {
  function setupMainAndRendererBridge(opts?: {
    desktop?: Partial<DesktopGuardSettings>
    summary?: ActiveTaskSummary
    closePromptResult?: ClosePromptResult
    choiceResult?: ConfirmChoiceResult
    writeImpl?: (input: WriteProjectFileInput) => Promise<WriteProjectFileResult>
    ackTimeoutMs?: number
    bindRenderer?: boolean
  }) {
    let settings = createSettingsFixture(opts?.desktop)
    const summary: ActiveTaskSummary = opts?.summary ?? {
      runningCount: 0,
      waitingApprovalCount: 0,
      totalActiveCount: 0
    }
    const fakeTray = createFakeTray()
    const hideMainWindow = vi.fn()
    const showMainWindow = vi.fn()
    const quitApp = vi.fn()
    const updateSettings = vi.fn((patch: Partial<PatchbaySettings>) => {
      settings = {
        ...settings,
        ...patch,
        desktop: patch.desktop
          ? {
              ...(settings.desktop ?? DEFAULT_DESKTOP_GUARD),
              ...patch.desktop
            }
          : settings.desktop
      }
      return settings
    })
    const showClosePrompt = vi.fn(
      async (): Promise<ClosePromptResult> =>
        opts?.closePromptResult ?? { action: 'cancel', remember: false }
    )

    const listeners = new Set<(req: AppCloseGuardRequest) => void>()
    const responses: AppCloseGuardResponse[] = []

    const mainCloseCoordinator = new RendererCloseCoordinator({
      sendCloseRequest: (req) => {
        for (const fn of listeners) fn(req)
        return true
      },
      revealPrimaryWindow: showMainWindow,
      ackTimeoutMs: opts?.ackTimeoutMs ?? 2000
    })

    const bridge: ElectronAppCloseBridge = {
      onAppCloseRequest: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      respondAppCloseRequest: (response) => {
        responses.push(response)
        mainCloseCoordinator.handleRendererResponse(response)
      }
    }

    const renderer = createCoordinatorHarness({
      writeImpl: opts?.writeImpl,
      promptChoice: async () => opts?.choiceResult ?? 'cancel'
    })

    const unbind =
      opts?.bindRenderer === false
        ? () => {}
        : renderer.coordinator.bindElectronAppCloseGuard(bridge)

    const guard = new TrayAndCloseGuard({
      hasActiveTasks: () => summary.totalActiveCount > 0,
      getActiveTaskSummary: () => summary,
      getSettings: () => settings,
      updateSettings,
      showClosePrompt,
      confirmRendererClose: () => mainCloseCoordinator.confirmClose(),
      hideMainWindow,
      showMainWindow,
      quitApp,
      createTray: () => fakeTray.tray,
      buildContextMenu: (tpl) => tpl
    })

    return {
      guard,
      mainCloseCoordinator,
      renderer,
      fakeTray,
      hideMainWindow,
      showMainWindow,
      quitApp,
      updateSettings,
      showClosePrompt,
      responses,
      getSettings: () => settings,
      unbind
    }
  }

  it('keeps drafts alive without prompting when minimizing to tray (closeBehavior=tray or active-task tray)', async () => {
    const ctx = setupMainAndRendererBridge({
      desktop: { closeBehavior: 'tray', trayEnabled: true }
    })
    const { scopeKey } = await openAndDirtyFile(ctx.renderer.store, 'p1', 'keep.ts', 'in-tray\n')

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(true)
    expect(ctx.hideMainWindow).toHaveBeenCalledTimes(1)
    expect(ctx.quitApp).not.toHaveBeenCalled()
    expect(ctx.renderer.promptChoice).not.toHaveBeenCalled()
    expect(ctx.renderer.store.getState().quickEditDrafts[scopeKey]?.dirty).toBe(true)
    expect(ctx.renderer.store.getState().quickEditDrafts[scopeKey]?.text).toBe('in-tray\n')
    ctx.unbind()
  })

  it('allows silent quit without flashing hidden main window when there are no dirty drafts', async () => {
    const ctx = setupMainAndRendererBridge({
      desktop: { closeBehavior: 'ask', trayEnabled: true }
    })
    ctx.guard.syncWithSettings()

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(true)
    expect(ctx.showMainWindow).not.toHaveBeenCalled()
    expect(ctx.renderer.promptChoice).not.toHaveBeenCalled()
    expect(ctx.responses.map((r) => r.action)).toEqual(['allow'])
    expect(ctx.guard.getIsQuitting()).toBe(true)
    expect(ctx.quitApp).toHaveBeenCalledTimes(1)
    // Approved close bypass prevents duplicate beforeunload prompt
    const beforeUnloadEvt = { preventDefault: vi.fn(), returnValue: undefined as unknown }
    expect(ctx.renderer.coordinator.handleBeforeUnload(beforeUnloadEvt)).toBe(false)
    expect(beforeUnloadEvt.preventDefault).not.toHaveBeenCalled()
    ctx.unbind()
  })

  it('reveals window, awaits async save in renderer, and approves quit with one-shot beforeunload bypass', async () => {
    const ctx = setupMainAndRendererBridge({
      desktop: { closeBehavior: 'quit', trayEnabled: true },
      choiceResult: 'primary'
    })
    const { scopeKey } = await openAndDirtyFile(ctx.renderer.store, 'p1', 'exit.ts', 'save-on-exit\n')

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(true)
    expect(ctx.showMainWindow).toHaveBeenCalledTimes(1)
    expect(ctx.responses.map((r) => r.action)).toEqual(['reveal', 'allow'])
    expect(ctx.renderer.deps.writeProjectFile).toHaveBeenCalledTimes(1)
    expect(ctx.renderer.store.getState().quickEditDrafts[scopeKey]?.dirty).toBe(false)
    expect(ctx.guard.getIsQuitting()).toBe(true)
    expect(ctx.quitApp).toHaveBeenCalledTimes(1)

    // Subsequent window close after quit approval passes straight through without re-prompting
    const secondEvt = createCloseEvent()
    await ctx.guard.handleWindowClose(secondEvt)
    expect(secondEvt.defaultPrevented).toBe(false)
    expect(ctx.renderer.promptChoice).toHaveBeenCalledTimes(1)
    ctx.unbind()
  })

  it('aborts quit and preserves drafts when user cancels or save fails during close/tray-quit/before-quit', async () => {
    const ctx = setupMainAndRendererBridge({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      choiceResult: 'cancel'
    })
    ctx.guard.syncWithSettings()
    const { scopeKey } = await openAndDirtyFile(ctx.renderer.store, 'p1', 'stay.ts', 'keep-me\n')

    // 1) Window close X -> cancelled
    const evt1 = createCloseEvent()
    await ctx.guard.handleWindowClose(evt1)
    expect(evt1.defaultPrevented).toBe(true)
    expect(ctx.guard.getIsQuitting()).toBe(false)
    expect(ctx.quitApp).not.toHaveBeenCalled()
    expect(ctx.renderer.store.getState().quickEditDrafts[scopeKey]?.dirty).toBe(true)

    // 2) Tray menu "安全退出 Patchbay" -> reveals window & respects cancel
    await ctx.guard.requestQuitFromTray()
    expect(ctx.showMainWindow).toHaveBeenCalledTimes(2)
    expect(ctx.guard.getIsQuitting()).toBe(false)
    expect(ctx.quitApp).not.toHaveBeenCalled()

    // 3) External app 'before-quit' -> intercepted and cancelled
    const beforeQuitEvt = createCloseEvent()
    const allowedSync = ctx.guard.handleBeforeQuit(beforeQuitEvt)
    expect(allowedSync).toBe(false)
    expect(beforeQuitEvt.defaultPrevented).toBe(true)
    await new Promise((r) => setTimeout(r, 10))
    expect(ctx.guard.getIsQuitting()).toBe(false)
    expect(ctx.quitApp).not.toHaveBeenCalled()
    ctx.unbind()
  })

  it('chains active-task close prompt with renderer draft guard and does not persist remember-quit when draft guard cancels', async () => {
    const ctx = setupMainAndRendererBridge({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      summary: { runningCount: 1, waitingApprovalCount: 0, totalActiveCount: 1 },
      closePromptResult: { action: 'quit', remember: true },
      choiceResult: 'cancel'
    })
    await openAndDirtyFile(ctx.renderer.store, 'p1', 'active.ts', 'dirty-active\n')

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(ctx.showClosePrompt).toHaveBeenCalledTimes(1)
    expect(ctx.renderer.promptChoice).toHaveBeenCalledTimes(1)
    expect(ctx.updateSettings).not.toHaveBeenCalled()
    expect(ctx.getSettings().desktop?.closeBehavior).toBe('ask')
    expect(ctx.guard.getIsQuitting()).toBe(false)
    expect(ctx.quitApp).not.toHaveBeenCalled()
    ctx.unbind()
  })

  it('falls back to allow on ACK timeout or renderer crash so quit never deadlocks, while keeping long wait after reveal ACK', async () => {
    vi.useFakeTimers()

    // 1) Unresponsive renderer (no listener bound) -> times out after ackTimeoutMs and allows quit
    const ctxTimeout = setupMainAndRendererBridge({
      desktop: { closeBehavior: 'quit', trayEnabled: false },
      ackTimeoutMs: 500,
      bindRenderer: false
    })
    const closePromise = ctxTimeout.guard.handleWindowClose(createCloseEvent())
    await vi.advanceTimersByTimeAsync(500)
    await closePromise
    expect(ctxTimeout.guard.getIsQuitting()).toBe(true)
    expect(ctxTimeout.quitApp).toHaveBeenCalledTimes(1)

    // 2) After receiving 'reveal' ACK, short timer is cleared and coordinator waits until window lost or explicit decision
    const revealSpy = vi.fn()
    let sentReq: AppCloseGuardRequest | null = null
    const coord = new RendererCloseCoordinator({
      sendCloseRequest: (req) => {
        sentReq = req
        return true
      },
      revealPrimaryWindow: revealSpy,
      ackTimeoutMs: 500
    })

    let settled: string | null = null
    const pending = coord.confirmClose().then((d) => {
      settled = d
      return d
    })
    expect(sentReq).not.toBeNull()
    coord.handleRendererResponse({ requestId: sentReq!.requestId, action: 'reveal' })
    expect(revealSpy).toHaveBeenCalledTimes(1)

    // Even after 10 seconds user is still deciding -> NOT prematurely resolved
    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).toBeNull()

    // If renderer crashes / primary window lost -> settles immediately to 'allow'
    coord.handlePrimaryWindowLost()
    expect(await pending).toBe('allow')
  })

  it('blocks unapproved page reload via synchronous beforeunload fallback when dirty drafts exist', async () => {
    let nowMs = 1000
    const { store, coordinator } = createCoordinatorHarness({
      now: () => nowMs,
      closeBypassTtlMs: 5000
    })
    await openAndDirtyFile(store, 'p1', 'reload.ts', 'unsaved-before-reload\n')

    const reloadEvt = { preventDefault: vi.fn(), returnValue: undefined as unknown }
    expect(coordinator.handleBeforeUnload(reloadEvt)).toBe(true)
    expect(reloadEvt.preventDefault).toHaveBeenCalledTimes(1)
    expect(reloadEvt.returnValue).toBe('')

    // One-shot bypass suppresses duplicate prompt within TTL, then expires
    coordinator.markApprovedAppCloseBypass()
    const approvedEvt = { preventDefault: vi.fn(), returnValue: undefined as unknown }
    expect(coordinator.handleBeforeUnload(approvedEvt)).toBe(false)
    expect(approvedEvt.preventDefault).not.toHaveBeenCalled()

    nowMs += 6000
    const expiredEvt = { preventDefault: vi.fn(), returnValue: undefined as unknown }
    expect(coordinator.handleBeforeUnload(expiredEvt)).toBe(true)

    const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/index.ts'), 'utf8')
    expect(mainSrc).toContain("mainWindow.webContents.on('will-prevent-unload'")
    expect(mainSrc).toContain('trayAndCloseGuard?.getIsQuitting()')
    expect(mainSrc).toContain('trayAndCloseGuard?.markQuitting()')
  })
})
