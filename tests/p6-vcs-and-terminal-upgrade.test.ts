import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { TerminalTabInfo, VcsFileDiff, VcsFileStatus } from '@shared/types'
import { TerminalBufferRegistry } from '@renderer/utils/outputTrim'
import {
  buildDiscardConfirmCopy,
  buildVcsStatusRows,
  findExactCommitDiffForPath,
  findUntrackedSelectedForSvn,
  getCommitSubmitDisabledReason,
  getHiddenSelectedVcsPaths,
  getVisibleVcsStatusItems,
  isUncommittedBlameRev,
  loadPersistedTerminalFontSize,
  partitionDiscardTargets,
  removeHiddenSelectedVcsPaths,
  resolveTerminalKeyAction,
  savePersistedTerminalFontSize,
  searchTerminalBufferLines,
  stepTerminalMatchIndex,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_STORAGE_KEY,
  toggleSelectVcsPaths,
  type TerminalBufferLike
} from '@renderer/utils/vcsUiHelpers'
import { readRendererStyles } from './helpers/readRendererStyles'

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
    removeItem(key: string) {
      map.delete(key)
    }
  }
}

describe('P6.7 VcsPanel & TerminalPanel Upgrade', () => {
  describe('Filtered visible selection, group toggle & hidden-selection awareness', () => {
    const items: VcsFileStatus[] = [
      { relPath: 'src/app.ts', status: 'modified', staged: true },
      { relPath: 'src/utils.ts', status: 'modified', staged: false },
      { relPath: 'docs/readme.md', status: 'untracked' }
    ]

    it('selects and unselects only currently visible filtered items while tracking hidden selections', () => {
      const filteredRows = buildVcsStatusRows(items, 'git', 'src/')
      const visible = getVisibleVcsStatusItems(filteredRows).map((i) => i.relPath)
      expect(visible).toEqual(['src/app.ts', 'src/utils.ts'])

      // Start with a hidden file already selected
      const initialSelected = ['docs/readme.md']
      expect(getHiddenSelectedVcsPaths(initialSelected, visible)).toEqual(['docs/readme.md'])

      // Select all visible adds only visible items and preserves existing selection
      const afterSelectVisible = toggleSelectVcsPaths(initialSelected, visible)
      expect(afterSelectVisible).toEqual(['docs/readme.md', 'src/app.ts', 'src/utils.ts'])
      expect(getHiddenSelectedVcsPaths(afterSelectVisible, visible)).toEqual(['docs/readme.md'])

      // Unselect all visible removes only visible items
      const afterUnselectVisible = toggleSelectVcsPaths(afterSelectVisible, visible)
      expect(afterUnselectVisible).toEqual(['docs/readme.md'])

      // Clear hidden selected drops only out-of-filter items
      expect(removeHiddenSelectedVcsPaths(afterSelectVisible, visible)).toEqual([
        'src/app.ts',
        'src/utils.ts'
      ])
    })

    it('supports per-group select/deselect toggling without clobbering other groups', () => {
      const selected = ['docs/readme.md']
      const afterGroupSelect = toggleSelectVcsPaths(selected, ['src/app.ts', 'src/utils.ts'])
      expect(afterGroupSelect).toEqual(['docs/readme.md', 'src/app.ts', 'src/utils.ts'])

      const afterGroupDeselect = toggleSelectVcsPaths(afterGroupSelect, ['src/app.ts', 'src/utils.ts'])
      expect(afterGroupDeselect).toEqual(['docs/readme.md'])
    })
  })

  describe('SVN untracked commit guard, smart batch Discard, exact path match & uncommitted blame', () => {
    const items: VcsFileStatus[] = [
      { relPath: 'src/tracked.ts', status: 'modified', staged: false },
      { relPath: 'src/new-file.ts', status: 'untracked' },
      { relPath: 'src/conflict.ts', status: 'conflicted' },
      { relPath: 'src/protected.ts', status: 'modified', discardBlocked: true }
    ]

    it('blocks SVN commit when untracked files are selected, while allowing Git commits', () => {
      const selected = ['src/tracked.ts', 'src/new-file.ts']
      expect(findUntrackedSelectedForSvn(selected, items, 'svn').map((i) => i.relPath)).toEqual([
        'src/new-file.ts'
      ])
      expect(findUntrackedSelectedForSvn(selected, items, 'git')).toEqual([])

      const svnReason = getCommitSubmitDisabledReason({
        canCommitVcs: true,
        commitVcsReason: null,
        busy: false,
        hasStatusItems: true,
        selectedCount: 2,
        message: 'commit msg',
        vcsKind: 'svn',
        selectedItems: items.slice(0, 2)
      })
      expect(svnReason).toContain('未纳入 SVN 版本控制')

      const gitReason = getCommitSubmitDisabledReason({
        canCommitVcs: true,
        commitVcsReason: null,
        busy: false,
        hasStatusItems: true,
        selectedCount: 2,
        message: 'commit msg',
        vcsKind: 'git',
        selectedItems: items.slice(0, 2)
      })
      expect(gitReason).toBeNull()
    })

    it('partitions smart batch Discard targets and explicitly reports skipped protected items in confirm copy', () => {
      const part = partitionDiscardTargets(
        items.map((i) => i.relPath),
        items
      )
      expect(part.discardable.map((i) => i.relPath)).toEqual(['src/tracked.ts', 'src/new-file.ts'])
      expect(part.blocked.map((b) => b.item.relPath)).toEqual([
        'src/conflict.ts',
        'src/protected.ts'
      ])

      const copy = buildDiscardConfirmCopy(part.discardable, 'git', part.blocked)
      expect(copy.message).toContain('已自动跳过 2 个受保护项')
      expect(copy.confirmLabel).toBe('确认备份并 Discard (2)')
      expect(copy.details.some((d) => d.includes('[已跳过受保护项]') && d.includes('src/conflict.ts'))).toBe(
        true
      )
      expect(copy.details.some((d) => d.includes('[已跳过受保护项]') && d.includes('src/protected.ts'))).toBe(
        true
      )
    })

    it('matches commit file history strictly by normalized relative path (never wrong same-basename file)', () => {
      const diffs: VcsFileDiff[] = [
        { relPath: 'packages/a/index.ts', status: 'modified', oldContent: '', newContent: '' },
        { relPath: 'packages/b/index.ts', status: 'modified', oldContent: '', newContent: '' }
      ]
      expect(findExactCommitDiffForPath(diffs, 'packages\\b\\index.ts')?.relPath).toBe(
        'packages/b/index.ts'
      )
      expect(findExactCommitDiffForPath(diffs, 'packages/c/index.ts')).toBeUndefined()
      expect(findExactCommitDiffForPath([diffs[0]], 'packages/c/index.ts')).toBeUndefined()
    })

    it('detects uncommitted blame revisions (00000000 / 40-zero / dash / empty)', () => {
      expect(isUncommittedBlameRev('00000000')).toBe(true)
      expect(isUncommittedBlameRev('0000000000000000000000000000000000000000')).toBe(true)
      expect(isUncommittedBlameRev('-')).toBe(true)
      expect(isUncommittedBlameRev('')).toBe(true)
      expect(isUncommittedBlameRev('0a1b2c3d')).toBe(false)
      expect(isUncommittedBlameRev('r1042')).toBe(false)
    })
  })

  describe('Terminal shortcuts (Ctrl+Shift+C, Ctrl+F, font zoom), persistence, search & clear buffer', () => {
    const base = {
      type: 'keydown',
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false
    }

    it('never falls through Ctrl+Shift+C without selection to SIGINT, and routes Ctrl+F and font zoom keys', () => {
      expect(
        resolveTerminalKeyAction({ ...base, key: 'C', shiftKey: true, hasSelection: false })
      ).toBe('consume-noop')
      expect(
        resolveTerminalKeyAction({ ...base, key: 'C', shiftKey: true, hasSelection: true })
      ).toBe('copy-selection')
      expect(
        resolveTerminalKeyAction({ ...base, key: 'c', shiftKey: false, hasSelection: false })
      ).toBe('passthrough')
      expect(resolveTerminalKeyAction({ ...base, key: 'f', hasSelection: false })).toBe('find')
      expect(
        resolveTerminalKeyAction({ ...base, key: 'F', shiftKey: true, hasSelection: false })
      ).toBe('passthrough')
      expect(resolveTerminalKeyAction({ ...base, key: '=', hasSelection: false })).toBe(
        'font-zoom-in'
      )
      expect(resolveTerminalKeyAction({ ...base, key: '+', shiftKey: true, hasSelection: false })).toBe(
        'font-zoom-in'
      )
      expect(resolveTerminalKeyAction({ ...base, key: '-', hasSelection: false })).toBe(
        'font-zoom-out'
      )
      expect(resolveTerminalKeyAction({ ...base, key: '0', hasSelection: false })).toBe(
        'font-reset'
      )
    })

    it('persists and clamps terminal font size via localStorage safely', () => {
      const storage = createMemoryStorage()
      expect(loadPersistedTerminalFontSize(storage)).toBe(TERMINAL_FONT_SIZE_DEFAULT)

      savePersistedTerminalFontSize(storage, 15.5)
      expect(storage.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY)).toBe('15.5')
      expect(loadPersistedTerminalFontSize(storage)).toBe(15.5)

      storage.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, '99')
      expect(loadPersistedTerminalFontSize(storage)).toBe(20)

      storage.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, 'not-a-number')
      expect(loadPersistedTerminalFontSize(storage)).toBe(TERMINAL_FONT_SIZE_DEFAULT)
    })

    it('searches xterm buffer lines case-insensitively and case-sensitively with index wrap-around', () => {
      const lines = [
        'Build started: Patchbay v1.0',
        'WARN: patchbay cache warmed',
        'error: PATCHBAY test error'
      ]
      const fakeBuffer: TerminalBufferLike = {
        length: lines.length,
        getLine: (y) => (lines[y] !== undefined ? { translateToString: () => lines[y] } : undefined)
      }

      const insensitive = searchTerminalBufferLines(fakeBuffer, 'patchbay')
      expect(insensitive).toEqual([
        { lineIndex: 0, startCol: 15, length: 8 },
        { lineIndex: 1, startCol: 6, length: 8 },
        { lineIndex: 2, startCol: 7, length: 8 }
      ])

      const sensitive = searchTerminalBufferLines(fakeBuffer, 'Patchbay', { caseSensitive: true })
      expect(sensitive).toEqual([{ lineIndex: 0, startCol: 15, length: 8 }])

      const capped = searchTerminalBufferLines(fakeBuffer, 'patchbay', { maxMatches: 2 })
      expect(capped).toHaveLength(2)

      expect(stepTerminalMatchIndex(-1, 3, 'next')).toBe(0)
      expect(stepTerminalMatchIndex(2, 3, 'next')).toBe(0)
      expect(stepTerminalMatchIndex(0, 3, 'prev')).toBe(2)
      expect(stepTerminalMatchIndex(0, 0, 'next')).toBe(-1)
    })

    it('clears terminal replay buffer without resurrecting old output or dropping exited lifecycle tracking', () => {
      const registry = new TerminalBufferRegistry({ maxBytesPerTerminal: 512, maxExitedTerminals: 2 })
      registry.append('t1', 'line 1\r\nline 2\r\n')
      expect(registry.getReplay('t1')).toContain('line 1')

      registry.clearContent('t1')
      expect(registry.getReplay('t1')).toBe('')
      expect(registry.has('t1')).toBe(false)

      // Subsequent output still appends cleanly
      registry.append('t1', 'fresh line\r\n')
      expect(registry.getReplay('t1')).toBe('fresh line\r\n')

      // Exited buffer cleared stays empty on replay
      registry.markExited('t1', 130)
      registry.clearContent('t1')
      expect(registry.getReplay('t1')).toBe('')
    })
  })

  describe('workbenchStore hoisted VCS state, silent status refresh, commit LRU & terminal restart-in-place', () => {
    it('preserves VCS draft/selection/subtab in memory (excluded from localStorage), caches 15 commit diffs, and restarts terminals in place', async () => {
      const storeModule = '@renderer/stores/workbenchStore'
      const { createWorkbenchStore, MAX_VCS_COMMIT_DIFF_CACHE } = await import(storeModule)
      const storage = createMemoryStorage()
      const onRevealWorkbench = vi.fn()

      const statusList: VcsFileStatus[] = [
        { relPath: 'a.ts', status: 'modified', staged: false },
        { relPath: 'b.ts', status: 'modified', staged: false }
      ]
      const getVcsStatus = vi
        .fn()
        .mockResolvedValueOnce(statusList)
        .mockResolvedValueOnce([statusList[0]])

      const t1: TerminalTabInfo = {
        terminalId: 't-1',
        projectId: 'p1',
        title: '终端 1',
        cwd: 'D:/repo',
        shell: 'pwsh.exe',
        alive: true,
        createdAt: 1
      }
      const t2: TerminalTabInfo = {
        terminalId: 't-2',
        projectId: 'p1',
        title: '终端 2',
        cwd: 'D:/repo',
        shell: 'pwsh.exe',
        alive: true,
        createdAt: 2
      }
      const t3: TerminalTabInfo = {
        terminalId: 't-3',
        projectId: 'p1',
        title: '终端 3',
        cwd: 'D:/repo',
        shell: 'pwsh.exe',
        alive: true,
        createdAt: 3
      }
      const createTerminal = vi.fn().mockResolvedValueOnce(t1).mockResolvedValueOnce(t2).mockResolvedValueOnce(t3)
      const closeTerminal = vi.fn(async () => {})

      const getVcsLog = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('blame failed'))
      const getVcsBlame = vi.fn().mockResolvedValue([])

      const store = createWorkbenchStore(
        {
          listDirectory: vi.fn(async () => []),
          readProjectFile: vi.fn(),
          getFileDiff: vi.fn(),
          getVcsKind: vi.fn(async () => 'git' as const),
          getVcsStatus,
          getVcsLog,
          getVcsCommitDiff: vi.fn(async () => []),
          getVcsBlame,
          listTerminals: vi.fn(async () => []),
          createTerminal,
          closeTerminal
        },
        { storage, persistThrottleMs: 0, onRevealWorkbench }
      )

      await store.getState().refreshVcs('p1')
      store.getState().setVcsSubTab('p1', 'status')
      store.getState().setVcsSelectedFiles('p1', ['a.ts', 'b.ts'])
      store.getState().setVcsCommitMessage('p1', 'wip: keep my draft')
      store.getState().setVcsStatusFilter('p1', 'src')

      // VCS transient state must NOT be serialized into lightweight localStorage metadata
      const persistedRaw = [...storage.map.values()].join('\n')
      expect(persistedRaw).not.toContain('wip: keep my draft')

      // Silent VCS status refresh after Diff mutation prunes removed files without clearing draft or expanding workbench
      await store.getState().refreshVcsStatusSilently('p1')
      expect(store.getState().byProject.p1.vcsSelectedFiles).toEqual(['a.ts'])
      expect(store.getState().byProject.p1.vcsCommitMessage).toBe('wip: keep my draft')
      expect(onRevealWorkbench).toHaveBeenCalledTimes(0)

      // Commit diff LRU enforces 15-entry cap
      for (let i = 0; i < MAX_VCS_COMMIT_DIFF_CACHE + 3; i++) {
        store.getState().cacheVcsCommitDiff('p1', `rev-${i}`, [])
      }
      expect(Object.keys(store.getState().byProject.p1.vcsCommitDiffCache)).toHaveLength(
        MAX_VCS_COMMIT_DIFF_CACHE
      )
      expect(store.getState().byProject.p1.vcsCommitDiffCache['rev-0']).toBeUndefined()

      // loadFileHistoryAndBlame switches to history and records error cleanly on failure
      await expect(store.getState().loadFileHistoryAndBlame('p1', 'a.ts')).rejects.toThrow(
        'blame failed'
      )
      expect(store.getState().byProject.p1.vcsSubTab).toBe('history')
      expect(store.getState().byProject.p1.vcsFileHistoryLoading).toBe(false)
      expect(store.getState().byProject.p1.vcsFileHistoryError).toContain('blame failed')
      expect(onRevealWorkbench).toHaveBeenCalledTimes(1)

      // Terminal rename, exit code tracking & in-place restart preserving slot order and custom title
      await store.getState().createTerminal('p1')
      await store.getState().createTerminal('p1')
      store.getState().setTerminalTitleOverride('p1', 't-1', '构建服务')
      store.getState().setActiveTerminal('p1', 't-1')
      store.getState().markTerminalExited('p1', 't-1', 137)
      expect(store.getState().byProject.p1.terminalExitCodes['t-1']).toBe(137)

      const restarted = await store.getState().restartTerminal('p1', 't-1')
      expect(restarted.terminalId).toBe('t-3')
      expect(
        store.getState().byProject.p1.terminals.map((t: TerminalTabInfo) => t.terminalId)
      ).toEqual(['t-3', 't-2'])
      expect(store.getState().byProject.p1.activeTerminalId).toBe('t-3')
      expect(store.getState().byProject.p1.terminalTitleOverrides['t-3']).toBe('构建服务')
      expect(store.getState().byProject.p1.terminalExitCodes['t-1']).toBeUndefined()
      expect(closeTerminal).toHaveBeenCalledWith('t-1')
    })

    it('auto-creates a single terminal via ensureTerminal when empty, reuses existing/backend terminals, deduplicates concurrent calls, and respects shouldCreate/manual create', async () => {
      const storeModule = '@renderer/stores/workbenchStore'
      const { createWorkbenchStore } = await import(storeModule)

      const makeTerm = (id: string, projectId = 'p1'): TerminalTabInfo => ({
        terminalId: id,
        projectId,
        title: `终端 ${id}`,
        cwd: 'D:/repo',
        shell: 'pwsh.exe',
        alive: true,
        createdAt: 1
      })

      let resolveFirstList!: (items: TerminalTabInfo[]) => void
      const firstListPromise = new Promise<TerminalTabInfo[]>((resolve) => {
        resolveFirstList = resolve
      })

      const listTerminals = vi
        .fn()
        // p1: concurrent ensureTerminal calls see empty backend -> single auto-create
        .mockReturnValueOnce(firstListPromise)
        // p2: backend already has a persistent terminal -> must NOT auto-create
        .mockResolvedValueOnce([makeTerm('p2-existing', 'p2')])
        // p3: user navigates away during refresh -> shouldCreate returns false -> skip create
        .mockResolvedValueOnce([])
        // p4: manual createTerminal started while listTerminals is in flight -> skip auto-create
        .mockImplementationOnce(async () => {
          return []
        })
        // p1: after closing last terminal, re-entering terminal tab auto-creates again
        .mockResolvedValueOnce([])

      let resolveManualCreate!: (t: TerminalTabInfo) => void
      const manualCreatePromise = new Promise<TerminalTabInfo>((resolve) => {
        resolveManualCreate = resolve
      })

      const createTerminal = vi
        .fn()
        .mockResolvedValueOnce(makeTerm('t-auto-1', 'p1'))
        .mockReturnValueOnce(manualCreatePromise)
        .mockResolvedValueOnce(makeTerm('t-auto-2', 'p1'))

      const closeTerminal = vi.fn(async () => {})

      const store = createWorkbenchStore({
        listDirectory: vi.fn(async () => []),
        readProjectFile: vi.fn(),
        getFileDiff: vi.fn(),
        getVcsKind: vi.fn(async () => 'git' as const),
        getVcsStatus: vi.fn(async () => []),
        getVcsLog: vi.fn(async () => []),
        getVcsCommitDiff: vi.fn(async () => []),
        getVcsBlame: vi.fn(async () => []),
        listTerminals,
        createTerminal,
        closeTerminal
      })

      // 1) Concurrent ensureTerminal (e.g., React StrictMode double mount) deduplicates to 1 list + 1 create
      const p1First = store.getState().ensureTerminal('p1', { shouldCreate: () => false })
      const p1Second = store.getState().ensureTerminal('p1', { shouldCreate: () => true })
      resolveFirstList([])
      const [r1, r2] = await Promise.all([p1First, p1Second])
      expect(r1?.terminalId).toBe('t-auto-1')
      expect(r2?.terminalId).toBe('t-auto-1')
      expect(listTerminals).toHaveBeenCalledTimes(1)
      expect(createTerminal).toHaveBeenCalledTimes(1)
      expect(store.getState().byProject.p1.terminals).toHaveLength(1)

      // Calling ensureTerminal when already populated returns existing without extra IPC
      const r3 = await store.getState().ensureTerminal('p1')
      expect(r3?.terminalId).toBe('t-auto-1')
      expect(listTerminals).toHaveBeenCalledTimes(1)
      expect(createTerminal).toHaveBeenCalledTimes(1)

      // 2) Backend already has a persistent terminal -> reuses it without creating another
      const p2Res = await store.getState().ensureTerminal('p2')
      expect(p2Res?.terminalId).toBe('p2-existing')
      expect(createTerminal).toHaveBeenCalledTimes(1)
      expect(store.getState().byProject.p2.terminals.map((t: TerminalTabInfo) => t.terminalId)).toEqual([
        'p2-existing'
      ])

      // 3) User switches away before refresh finishes -> shouldCreate() is false -> does not spawn PTY
      const p3Res = await store.getState().ensureTerminal('p3', { shouldCreate: () => false })
      expect(p3Res).toBeNull()
      expect(createTerminal).toHaveBeenCalledTimes(1)
      expect(store.getState().byProject.p3?.terminals ?? []).toHaveLength(0)

      // 4) Manual createTerminal in flight during ensureTerminal refresh -> does not double-create
      const manualTask = store.getState().createTerminal('p4')
      const ensureP4 = store.getState().ensureTerminal('p4')
      const p4EnsureResult = await ensureP4
      expect(p4EnsureResult).toBeNull()
      resolveManualCreate(makeTerm('t-manual-p4', 'p4'))
      await manualTask
      expect(createTerminal).toHaveBeenCalledTimes(2)
      expect(store.getState().byProject.p4.terminals).toHaveLength(1)

      // 5) Closing last terminal stays empty (no auto-respawn inside closeTerminal),
      //    and subsequent explicit ensureTerminal re-creates a new terminal
      await store.getState().closeTerminal('p1', 't-auto-1')
      expect(store.getState().byProject.p1.terminals).toHaveLength(0)
      expect(createTerminal).toHaveBeenCalledTimes(2)

      const p1Reentered = await store.getState().ensureTerminal('p1')
      expect(p1Reentered?.terminalId).toBe('t-auto-2')
      expect(store.getState().byProject.p1.terminals).toHaveLength(1)
    })

    it('auto-closes terminal tab on graceful exit (exitCode === 0) while keeping non-zero exited tabs for restart', async () => {
      const storeModule = '@renderer/stores/workbenchStore'
      const { createWorkbenchStore } = await import(storeModule)

      const makeTerm = (id: string, createdAt: number): TerminalTabInfo => ({
        terminalId: id,
        projectId: 'p1',
        title: `终端 ${createdAt}`,
        cwd: 'D:/repo',
        shell: 'powershell.exe',
        alive: true,
        createdAt
      })

      const t1 = makeTerm('t-1', 1)
      const t2 = makeTerm('t-2', 2)
      const t3 = makeTerm('t-3', 3)
      const createTerminal = vi
        .fn()
        .mockResolvedValueOnce(t1)
        .mockResolvedValueOnce(t2)
        .mockResolvedValueOnce(t3)

      const store = createWorkbenchStore({
        listDirectory: vi.fn(async () => []),
        readProjectFile: vi.fn(),
        getFileDiff: vi.fn(),
        getVcsKind: vi.fn(async () => 'git' as const),
        getVcsStatus: vi.fn(async () => []),
        getVcsLog: vi.fn(async () => []),
        getVcsCommitDiff: vi.fn(async () => []),
        getVcsBlame: vi.fn(async () => []),
        listTerminals: vi.fn(async () => []),
        createTerminal,
        closeTerminal: vi.fn(async () => {})
      })

      await store.getState().createTerminal('p1')
      await store.getState().createTerminal('p1')
      await store.getState().createTerminal('p1')
      store.getState().setTerminalTitleOverride('p1', 't-2', '构建终端')
      store.getState().setActiveTerminal('p1', 't-2')

      // 1) Graceful exit on active middle tab closes it, cleans title override, and falls back to neighbor t-1
      store.getState().markTerminalExited('p1', 't-2', 0)
      expect(
        store.getState().byProject.p1.terminals.map((t: TerminalTabInfo) => t.terminalId)
      ).toEqual(['t-1', 't-3'])
      expect(store.getState().byProject.p1.activeTerminalId).toBe('t-1')
      expect(store.getState().byProject.p1.terminalTitleOverrides['t-2']).toBeUndefined()
      expect(store.getState().byProject.p1.terminalExitCodes['t-2']).toBeUndefined()

      // 2) Graceful exit on non-active tab closes it without disturbing activeTerminalId
      store.getState().markTerminalExited('p1', 't-3', 0)
      expect(
        store.getState().byProject.p1.terminals.map((t: TerminalTabInfo) => t.terminalId)
      ).toEqual(['t-1'])
      expect(store.getState().byProject.p1.activeTerminalId).toBe('t-1')

      // 3) Late non-zero exit event for an already-closed terminal does not leak orphan exit codes
      store.getState().markTerminalExited('p1', 't-2', 1)
      expect(store.getState().byProject.p1.terminalExitCodes['t-2']).toBeUndefined()

      // 4) Graceful exit on the last tab clears terminals & activeTerminalId without resurrecting on refresh
      store.getState().markTerminalExited('p1', 't-1', 0)
      expect(store.getState().byProject.p1.terminals).toEqual([])
      expect(store.getState().byProject.p1.activeTerminalId).toBeNull()

      await store.getState().refreshTerminals('p1')
      expect(store.getState().byProject.p1.terminals).toEqual([])
    })
  })

  describe('P6.7 structural & narrow-width CSS regressions', () => {
    const readNormalized = (relPath: string): string =>
      fs.readFileSync(path.resolve(__dirname, relPath), 'utf8').replace(/\r\n/g, '\n')
    const vcsPanelSrc = readNormalized('../src/renderer/components/VcsPanel.tsx')
    const vcsChangesSrc = readNormalized('../src/renderer/components/vcs/VcsChangesSection.tsx')
    const vcsHistorySrc = readNormalized('../src/renderer/components/vcs/VcsHistorySection.tsx')
    const terminalPanelSrc = readNormalized('../src/renderer/components/TerminalPanel.tsx')
    const stylesCss = readRendererStyles()

    it('enforces P6.7 VCS invariants: no history auto-lock effect, SVN confirmAction, exact path match & narrow Blame CSS', () => {
      expect(vcsPanelSrc).not.toContain('if (state?.vcsFileHistory)')
      expect(vcsHistorySrc).not.toContain('if (state?.vcsFileHistory)')
      expect(vcsPanelSrc).toContain('确认 SVN 提交至远程仓库')
      expect(vcsPanelSrc).toContain('findExactCommitDiffForPath(')
      expect(vcsHistorySrc).toContain('isUncommittedBlameRev(')
      expect(vcsChangesSrc).toContain('vcs-hidden-selected-banner')
      expect(vcsChangesSrc).toContain('vcs-protected-icon')

      expect(stylesCss).toContain('.vcs-blame-meta-sticky')
      expect(stylesCss).toContain('width: max-content;')
      expect(stylesCss).toMatch(/\.vcs-blame-scroll\s*\{[^}]*container-type:\s*inline-size;/s)
      expect(stylesCss).toMatch(/@container\s*\(max-width:\s*460px\)\s*\{[\s\S]*?\.vcs-blame-author/s)
      expect(stylesCss).toMatch(/@container\s*\(max-width:\s*300px\)\s*\{[\s\S]*?\.vcs-blame-meta-sticky\s*\{\s*position:\s*static;/s)
    })

    it('enforces P6.7 Terminal invariants: live handle lookup, clear buffer, close-after-await, fit-before-replay, single restart banner & search bar', () => {
      expect(terminalPanelSrc).not.toContain('const activeHandle =')
      expect(terminalPanelSrc).toContain('terminalBuffers.clearContent(')
      expect(terminalPanelSrc).toContain('disableStdin:')
      expect(terminalPanelSrc).toContain('terminal-find-bar')
      expect(terminalPanelSrc).toContain('pushModalEscape(')
      expect(terminalPanelSrc).toContain('exit code')

      // Only single restart button in exited banner (no redundant toolbar restart button)
      expect(terminalPanelSrc).not.toContain('terminal-action-btn')
      const toolbarIdx = terminalPanelSrc.indexOf('className="terminal-toolbar-actions"')
      const bannerIdx = terminalPanelSrc.indexOf('className="terminal-exited-banner"')
      expect(toolbarIdx).toBeGreaterThan(0)
      expect(bannerIdx).toBeGreaterThan(toolbarIdx)
      expect(terminalPanelSrc.slice(toolbarIdx, bannerIdx)).not.toContain('handleRestartTerminal')
      expect(terminalPanelSrc.slice(bannerIdx)).toContain('handleRestartTerminal(activeTerminal)')

      // Cold mount performs fit before replaying buffer
      const openIdx = terminalPanelSrc.indexOf('term.open(container)')
      expect(openIdx).toBeGreaterThan(0)
      const mountSlice = terminalPanelSrc.slice(openIdx)
      const fitIdx = mountSlice.indexOf('performFit()\n    }')
      const replayIdx = mountSlice.indexOf('terminalBuffers.getReplay(')
      expect(fitIdx).toBeGreaterThan(0)
      expect(replayIdx).toBeGreaterThan(fitIdx)

      // handleCloseTerminal awaits closeTerminal before deleting buffers
      const closeFnIdx = terminalPanelSrc.indexOf('const handleCloseTerminal')
      const closeSlice = terminalPanelSrc.slice(closeFnIdx, closeFnIdx + 360)
      expect(closeSlice.indexOf('await closeTerminal(')).toBeGreaterThan(0)
      expect(closeSlice.indexOf('terminalBuffers.delete(')).toBeGreaterThan(
        closeSlice.indexOf('await closeTerminal(')
      )

      // Auto-create on terminal tab activation while keeping + 新建 unchanged
      const rightWorkbenchSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/RightWorkbench.tsx'),
        'utf8'
      )
      expect(terminalPanelSrc).toContain('ensureTerminal(projectId')
      expect(terminalPanelSrc).toContain('activateNonce')
      expect(rightWorkbenchSrc).toContain('handleSelectPrimaryTab')
      expect(rightWorkbenchSrc).toContain('activateNonce={terminalActivateNonceByProject[pid] ?? 0}')
    })
  })
})
