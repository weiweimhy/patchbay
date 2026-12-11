import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { FileContentResult, FileDiffView, FileTreeEntry, VcsFileDiff, VcsFileStatus } from '@shared/types'
import {
  computeSyntheticHunksFromContent,
  makeDiffViewKey,
  parseUnifiedPatchHunks,
  toSyntheticCommitDiffView
} from '@renderer/utils/diffTabLru'
import {
  buildFileTreeDisplayRows,
  buildVcsStatusMaps,
  computeMinimalTextChange,
  formatByteSize,
  getAncestorDirs,
  getFileExtensionTone,
  resolveHunkScrollTarget,
  stepHunkIndex,
  stepHunkIndexFromCursor
} from '@renderer/utils/workbenchHelpers'

function makeEntry(relPath: string, isDirectory = false): FileTreeEntry {
  return {
    relPath,
    name: relPath.split('/').at(-1) ?? relPath,
    isDirectory,
    size: 0,
    mtimeMs: 0
  }
}

async function createTestWorkbench(overrides?: {
  listDirectory?: (projectId: string, relDir?: string) => Promise<FileTreeEntry[]>
  readProjectFile?: (projectId: string, relPath: string) => Promise<FileContentResult>
  getFileDiff?: (
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: 'session' | 'vcs' }
  ) => Promise<FileDiffView>
}) {
  const storeModule = '@renderer/stores/workbenchStore'
  const { createWorkbenchStore } = await import(storeModule)

  const listDirectory = vi.fn(
    overrides?.listDirectory ?? (async () => [] as FileTreeEntry[])
  )
  const readProjectFile = vi.fn(
    overrides?.readProjectFile ??
      (async (_projectId: string, relPath: string): Promise<FileContentResult> => ({
        relPath,
        absPath: relPath,
        content: `content of ${relPath}\nline 2\nline 3`,
        encoding: 'utf8',
        lineEnding: 'LF',
        isBinary: false,
        truncated: false,
        lineCount: 3,
        mtimeMs: 1
      }))
  )
  const getFileDiff = vi.fn(
    overrides?.getFileDiff ??
      (async (_projectId: string, relPath: string, opts): Promise<FileDiffView> => ({
        relPath,
        baselineSource: opts.source,
        baselineState: 'snapshot',
        baselineContent: 'a\nb\n',
        diskContent: 'a\nc\n',
        baselineExists: true,
        diskExists: true,
        isBinary: false,
        canMutate: opts.source === 'session',
        diskSha256: 'sha',
        lineEnding: 'LF',
        hunks: [
          {
            id: `h-${relPath}`,
            index: 0,
            oldStart: 2,
            oldLines: 1,
            newStart: 2,
            newLines: 1,
            removedLines: ['b'],
            addedLines: ['c']
          }
        ],
        externalConflict: false,
        canUndo: false,
        diskMtimeMs: 1
      }))
  )

  const store = createWorkbenchStore({
    listDirectory,
    readProjectFile,
    getFileDiff
  })
  return {
    store,
    actions: store.getState(),
    state: (projectId = 'proj-1') => store.getState().byProject[projectId],
    listDirectory,
    readProjectFile,
    getFileDiff
  }
}

describe('P5.6 RightWorkbench & CodeMirrorDiffView Refinements', () => {
  describe('parallel file tree refresh & stale directory pruning', () => {
    it('refreshes root and all expanded subdirectories in parallel and prunes deleted dirs + descendants', async () => {
      let diskTree: Record<string, FileTreeEntry[]> = {
        '': [makeEntry('src', true), makeEntry('docs', true), makeEntry('README.md')],
        src: [makeEntry('src/nested', true), makeEntry('src/index.ts')],
        'src/nested': [makeEntry('src/nested/leaf.ts')],
        docs: [makeEntry('docs/guide.md')]
      }

      const { actions, state, listDirectory } = await createTestWorkbench({
        listDirectory: async (_projectId, relDir = '') => {
          if (!(relDir in diskTree)) {
            throw new Error(`ENOENT: ${relDir}`)
          }
          return diskTree[relDir]
        }
      })

      await actions.loadDirectory('proj-1', '')
      await actions.toggleDirectory('proj-1', 'src')
      await actions.toggleDirectory('proj-1', 'src/nested')
      await actions.toggleDirectory('proj-1', 'docs')

      expect(state().expandedDirs).toEqual({
        src: true,
        'src/nested': true,
        docs: true
      })

      // Simulate disk mutations: new file added in docs, while `src` (and thus `src/nested`) was deleted
      diskTree = {
        '': [makeEntry('docs', true), makeEntry('README.md'), makeEntry('package.json')],
        docs: [makeEntry('docs/guide.md'), makeEntry('docs/new-note.md')]
      }
      listDirectory.mockClear()

      await actions.refreshDirectoryTree('proj-1')

      // All expanded dirs + root were requested in parallel
      const requestedDirs = listDirectory.mock.calls.map((c) => c[1])
      expect(requestedDirs).toEqual(expect.arrayContaining(['', 'src', 'src/nested', 'docs']))

      // Root and surviving `docs` got updated; deleted `src` & `src/nested` were pruned cleanly
      expect(state().treeByDir[''].map((e: FileTreeEntry) => e.relPath)).toEqual([
        'docs',
        'README.md',
        'package.json'
      ])
      expect(state().treeByDir.docs.map((e: FileTreeEntry) => e.relPath)).toEqual([
        'docs/guide.md',
        'docs/new-note.md'
      ])
      expect(state().expandedDirs).toEqual({ docs: true })
      expect(state().treeByDir.src).toBeUndefined()
      expect(state().treeByDir['src/nested']).toBeUndefined()
    })

    it('records directory load errors and reveals nested files by expanding ancestors', async () => {
      let shouldFailSub = true
      const diskTree: Record<string, FileTreeEntry[]> = {
        '': [makeEntry('src', true)],
        src: [makeEntry('src/components', true)],
        'src/components': [makeEntry('src/components/App.tsx')]
      }

      const { actions, state } = await createTestWorkbench({
        listDirectory: async (_projectId, relDir = '') => {
          if (relDir === 'src' && shouldFailSub) {
            throw new Error('permission denied')
          }
          return diskTree[relDir] ?? []
        }
      })

      await actions.loadDirectory('proj-1', '')
      await actions.toggleDirectory('proj-1', 'src')
      expect(state().expandedDirs.src).toBe(true)
      expect(state().dirErrors.src).toContain('permission denied')

      shouldFailSub = false
      await actions.revealFileInTree('proj-1', 'src/components/App.tsx')

      expect(state().activeTabId).toBe('builtin:files')
      expect(state().expandedDirs).toMatchObject({ src: true, 'src/components': true })
      expect(state().dirErrors.src).toBeUndefined()
      expect(state().revealRequest?.relPath).toBe('src/components/App.tsx')

      actions.collapseAllDirectories('proj-1')
      expect(state().expandedDirs).toEqual({})
    })
  })

  describe('patchText & synthetic commit Diff hunk parsing', () => {
    it('parses unified patchText into exact hunks, +N/-M counts, and first changed line', () => {
      const patchText = [
        'diff --git a/src/foo.ts b/src/foo.ts',
        '--- a/src/foo.ts',
        '+++ b/src/foo.ts',
        '@@ -10,5 +10,6 @@ function foo() {',
        ' const a = 1',
        ' const b = 2',
        '-const c = 3',
        '+const c = 30',
        '+const d = 40',
        ' return a + b',
        '@@ -30,3 +31,2 @@ function bar() {',
        ' const x = true',
        '-const unused = false',
        ' return x'
      ].join('\n')

      const parsed = parseUnifiedPatchHunks(patchText)
      expect(parsed.hunks).toHaveLength(2)
      expect(parsed.totalAddedLines).toBe(2)
      expect(parsed.totalRemovedLines).toBe(2)
      // Context lines 10 & 11 are skipped; first real change starts at line 12
      expect(parsed.firstChangedLine).toBe(12)
      expect(parsed.hunks[0]).toMatchObject({
        index: 0,
        oldStart: 12,
        oldLines: 1,
        newStart: 12,
        newLines: 2,
        removedLines: ['const c = 3'],
        addedLines: ['const c = 30', 'const d = 40']
      })
      expect(parsed.hunks[1]).toMatchObject({
        index: 1,
        oldStart: 31,
        oldLines: 1,
        newStart: 32,
        newLines: 0,
        removedLines: ['const unused = false'],
        addedLines: []
      })

      const synthetic = toSyntheticCommitDiffView({
        relPath: 'src/foo.ts',
        status: 'modified',
        oldContent: 'old',
        newContent: 'new',
        patchText
      })
      expect(synthetic.hunks).toHaveLength(2)
      expect(synthetic.totalHunkCount).toBe(2)
      expect(synthetic.totalAddedLines).toBe(2)
      expect(synthetic.totalRemovedLines).toBe(2)
      expect(synthetic.hunks[0].newStart).toBe(12)
    })

    it('falls back to computing real hunks & CRLF detection when patchText is omitted', () => {
      const diff: VcsFileDiff = {
        relPath: 'src/win.ts',
        status: 'modified',
        oldContent: 'line1\r\noldLine2\r\nline3\r\nline4\r\noldLine5\r\n',
        newContent: 'line1\r\nnewLine2a\r\nnewLine2b\r\nline3\r\nline4\r\nnewLine5\r\n'
      }
      const view = toSyntheticCommitDiffView(diff)
      expect(view.lineEnding).toBe('CRLF')
      expect(view.hunks).toHaveLength(2)
      expect(view.totalHunkCount).toBe(2)
      expect(view.totalAddedLines).toBe(3)
      expect(view.totalRemovedLines).toBe(2)
      expect(view.hunks[0]).toMatchObject({ oldStart: 2, newStart: 2, oldLines: 1, newLines: 2 })
      expect(view.hunks[1]).toMatchObject({ oldStart: 5, newStart: 6, oldLines: 1, newLines: 1 })

      // Identical content produces 0 hunks
      expect(computeSyntheticHunksFromContent('same\n', 'same\n')).toEqual({
        hunks: [],
        totalAddedLines: 0,
        totalRemovedLines: 0,
        firstChangedLine: null
      })
    })
  })

  describe('hunk navigation, tab batch close, jump consumption & file-tree helpers', () => {
    it('cycles Prev/Next Hunk indices cleanly including wrap-around and empty lists', () => {
      expect(stepHunkIndex(-1, 0, 'next')).toBe(-1)
      expect(stepHunkIndex(-1, 0, 'prev')).toBe(-1)
      expect(stepHunkIndex(-1, 3, 'next')).toBe(0)
      expect(stepHunkIndex(0, 3, 'next')).toBe(1)
      expect(stepHunkIndex(2, 3, 'next')).toBe(0)
      expect(stepHunkIndex(-1, 3, 'prev')).toBe(2)
      expect(stepHunkIndex(0, 3, 'prev')).toBe(2)
      expect(stepHunkIndex(2, 3, 'prev')).toBe(1)
    })

    it('steps accurately from a post-accept/revert removal gap without skipping adjacent hunks', () => {
      // Removed hunk #1 (gap=0) out of 3 -> 2 remaining [old #2 (0), old #3 (1)]
      expect(stepHunkIndexFromCursor(-1, 2, 'next', 0)).toBe(0)
      expect(stepHunkIndexFromCursor(-1, 2, 'prev', 0)).toBe(1)

      // Removed middle hunk #2 (gap=1) out of 3 -> 2 remaining [old #1 (0), old #3 (1)]
      expect(stepHunkIndexFromCursor(-1, 2, 'next', 1)).toBe(1)
      expect(stepHunkIndexFromCursor(-1, 2, 'prev', 1)).toBe(0)

      // Removed last hunk #3 (gap=2) out of 3 -> 2 remaining [old #1 (0), old #2 (1)]
      expect(stepHunkIndexFromCursor(-1, 2, 'next', 2)).toBe(0)
      expect(stepHunkIndexFromCursor(-1, 2, 'prev', 2)).toBe(1)

      // Once a hunk is active (currentIndex >= 0), delegates to regular circular stepping
      expect(stepHunkIndexFromCursor(0, 2, 'next', 1)).toBe(1)
      expect(stepHunkIndexFromCursor(-1, 0, 'next', 0)).toBe(-1)
    })

    it('resolves CM6 scroll target positions for normal, pure-deletion, and EOF-deletion hunks', () => {
      const getBounds = (lineNo: number) => ({ from: (lineNo - 1) * 10, to: lineNo * 10 - 1 })
      // Normal hunk at line 5
      expect(resolveHunkScrollTarget({ newStart: 5, newLines: 2, oldLines: 1 }, 10, getBounds, 99)).toEqual({
        anchorLine: 5,
        pos: 40,
        isPureDeletion: false,
        isEofDeletion: false
      })
      // Pure deletion inside document (before line 4)
      expect(resolveHunkScrollTarget({ newStart: 4, newLines: 0, oldLines: 3 }, 10, getBounds, 99)).toEqual({
        anchorLine: 4,
        pos: 30,
        isPureDeletion: true,
        isEofDeletion: false
      })
      // Pure deletion past EOF anchors at docLength so the trailing deleted block is centered
      expect(resolveHunkScrollTarget({ newStart: 11, newLines: 0, oldLines: 2 }, 10, getBounds, 99)).toEqual({
        anchorLine: 10,
        pos: 99,
        isPureDeletion: true,
        isEofDeletion: true
      })
    })

    it('closes other tabs, tabs to the right, and all closable tabs while preserving built-ins and cleaning LRU cache', async () => {
      const { actions, state } = await createTestWorkbench()
      await actions.openFilePreview('proj-1', 'a.ts')
      await actions.openFilePreview('proj-1', 'b.ts')
      await actions.openDiffTab('proj-1', 'c.ts', { source: 'session', sessionId: 's1' })
      await actions.openFilePreview('proj-1', 'd.ts')

      const cKey = makeDiffViewKey('c.ts', 'session', 's1')
      expect(state().diffViewByKey[cKey]).toBeDefined()
      expect(state().diffMetaByTabId['diff:c.ts']?.hunkCount).toBe(1)

      // Close tabs to right of preview:b.ts -> removes diff:c.ts and preview:d.ts
      actions.closeTabsToRight('proj-1', 'preview:b.ts')
      expect(state().tabs.map((t: { id: string }) => t.id)).toEqual([
        'builtin:hub',
        'builtin:diff',
        'builtin:files',
        'builtin:vcs',
        'builtin:terminal',
        'builtin:plugins',
        'preview:a.ts',
        'preview:b.ts'
      ])
      expect(state().diffViewByKey[cKey]).toBeUndefined()
      expect(state().fileContentByPath['d.ts']).toBeUndefined()
      expect(state().activeTabId).toBe('preview:b.ts')

      // Close other tabs keeping preview:a.ts -> removes preview:b.ts but keeps built-ins
      actions.closeOtherTabs('proj-1', 'preview:a.ts')
      expect(state().tabs.map((t: { id: string }) => t.id)).toEqual([
        'builtin:hub',
        'builtin:diff',
        'builtin:files',
        'builtin:vcs',
        'builtin:terminal',
        'builtin:plugins',
        'preview:a.ts'
      ])
      expect(state().fileContentByPath['b.ts']).toBeUndefined()
      expect(state().activeTabId).toBe('preview:a.ts')

      // Close all closable tabs -> leaves only built-in tabs and stays in builtin:diff empty state
      actions.closeAllClosableTabs('proj-1')
      expect(state().tabs.map((t: { id: string }) => t.id)).toEqual([
        'builtin:hub',
        'builtin:diff',
        'builtin:files',
        'builtin:vcs',
        'builtin:terminal',
        'builtin:plugins'
      ])
      expect(state().fileContentByPath['a.ts']).toBeUndefined()
      expect(state().activeTabId).toBe('builtin:diff')
      expect(state().lastActiveDocTabId).toBeNull()
    })

    it('remembers lastActiveDocTabId when toggling away from and back to builtin:diff', async () => {
      const { actions, state } = await createTestWorkbench()
      // Clicking builtin:diff with 0 open document tabs stays on builtin:diff
      actions.setActiveTab('proj-1', 'builtin:diff')
      expect(state().activeTabId).toBe('builtin:diff')

      await actions.openFilePreview('proj-1', 'a.ts')
      await actions.openDiffTab('proj-1', 'b.ts', { source: 'session', sessionId: 's1' })
      expect(state().activeTabId).toBe('diff:b.ts')
      expect(state().lastActiveDocTabId).toBe('diff:b.ts')

      // Switch to VCS then click Diff top-level tab -> restores diff:b.ts automatically
      actions.setActiveTab('proj-1', 'builtin:vcs')
      expect(state().activeTabId).toBe('builtin:vcs')
      actions.setActiveTab('proj-1', 'builtin:diff')
      expect(state().activeTabId).toBe('diff:b.ts')

      // Close diff:b.ts while active -> falls back to adjacent open doc tab preview:a.ts
      actions.closeTab('proj-1', 'diff:b.ts')
      expect(state().activeTabId).toBe('preview:a.ts')
      expect(state().lastActiveDocTabId).toBe('preview:a.ts')

      // Close preview:a.ts while viewing builtin:files -> stays on builtin:files and clears lastActiveDocTabId
      actions.setActiveTab('proj-1', 'builtin:files')
      actions.closeTab('proj-1', 'preview:a.ts')
      expect(state().activeTabId).toBe('builtin:files')
      expect(state().lastActiveDocTabId).toBeNull()

      // Clicking builtin:diff now enters empty Diff hub cleanly
      actions.setActiveTab('proj-1', 'builtin:diff')
      expect(state().activeTabId).toBe('builtin:diff')
    })

    it('tracks preview startLine jump consumption so switching back does not overwrite user scroll', async () => {
      const { actions, state } = await createTestWorkbench()
      await actions.openFilePreview('proj-1', 'app.ts', { startLine: 42, endLine: 45 })
      const tab1 = state().tabs.find((t: { id: string }) => t.id === 'preview:app.ts')
      expect(tab1?.startLine).toBe(42)
      expect(tab1?.jumpNonce).toBeDefined()
      expect(tab1?.jumpConsumedNonce).toBeUndefined()

      actions.markTabJumpConsumed('proj-1', 'preview:app.ts', tab1!.jumpNonce!)
      const tab2 = state().tabs.find((t: { id: string }) => t.id === 'preview:app.ts')
      expect(tab2?.jumpConsumedNonce).toBe(tab1?.jumpNonce)

      // Opening with a new startLine allocates a fresh unconsumed jumpNonce and resets scroll
      actions.setTabScroll('proj-1', 'preview:app.ts', 640, 0)
      await actions.openFilePreview('proj-1', 'app.ts', { startLine: 12 })
      const tab3 = state().tabs.find((t: { id: string }) => t.id === 'preview:app.ts')
      expect(tab3?.startLine).toBe(12)
      expect(tab3?.jumpNonce).not.toBe(tab1?.jumpNonce)
      expect(tab3?.jumpConsumedNonce).toBeUndefined()
      expect(state().tabScrollById['preview:app.ts']).toBeUndefined()
    })

    it('builds file tree rows with loading/error/empty placeholders, search auto-expand, and VCS status maps', () => {
      const treeByDir: Record<string, FileTreeEntry[]> = {
        '': [makeEntry('src', true), makeEntry('emptyDir', true), makeEntry('brokenDir', true), makeEntry('loadingDir', true)],
        src: [makeEntry('src/utils', true), makeEntry('src/main.ts')],
        'src/utils': [makeEntry('src/utils/helper.ts')],
        emptyDir: []
      }

      const normalRows = buildFileTreeDisplayRows({
        treeByDir,
        expandedDirs: { emptyDir: true, brokenDir: true, loadingDir: true },
        loadingDirs: { loadingDir: true },
        dirErrors: { brokenDir: 'EACCES' }
      })

      expect(normalRows.find((r) => r.kind === 'empty' && r.parentDir === 'emptyDir')).toBeDefined()
      expect(normalRows.find((r) => r.kind === 'error' && r.parentDir === 'brokenDir')).toMatchObject({
        message: 'EACCES'
      })
      expect(normalRows.find((r) => r.kind === 'loading' && r.parentDir === 'loadingDir')).toBeDefined()

      // Filter mode auto-expands ancestors to reach `src/utils/helper.ts`
      const filteredRows = buildFileTreeDisplayRows({
        treeByDir,
        expandedDirs: {},
        searchQuery: 'helper'
      })
      expect(
        filteredRows.map((r) => (r.kind === 'entry' ? [r.entry.relPath, r.depth, r.expanded] : r.kind))
      ).toEqual([
        ['src', 0, true],
        ['src/utils', 1, true],
        ['src/utils/helper.ts', 2, false]
      ])

      const vcsStatus: VcsFileStatus[] = [
        { relPath: 'src/utils/helper.ts', status: 'modified' },
        { relPath: 'src/main.ts', status: 'conflicted' }
      ]
      const { fileStatusByPath, dirStatusByPath } = buildVcsStatusMaps(vcsStatus)
      expect(fileStatusByPath['src/utils/helper.ts']).toBe('modified')
      expect(dirStatusByPath['src/utils']).toBe('modified')
      expect(dirStatusByPath.src).toBe('conflicted')

      expect(getAncestorDirs('src/utils/helper.ts')).toEqual(['', 'src', 'src/utils'])
      expect(getFileExtensionTone('App.tsx')).toBe('ts')
      expect(getFileExtensionTone('p7-tray-close-and-notifications.test.ts')).toBe('test')
      expect(getFileExtensionTone('ChatPane.spec.tsx')).toBe('test')
      expect(getFileExtensionTone('styles.scss')).toBe('css')
      expect(getFileExtensionTone('script.py')).toBe('py')
      expect(formatByteSize(1536)).toBe('1.5 KB')
      expect(computeMinimalTextChange('hello world', 'hello patchbay world')).toEqual({
        from: 6,
        to: 6,
        insert: 'patchbay '
      })
      expect(computeMinimalTextChange('same', 'same')).toBeNull()
    })
  })

  describe('static architectural, read-only & remote capability regression guards', () => {
    const rightWorkbenchSrc = fs.readFileSync(
      path.resolve('src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )
    const previewSrc = fs.readFileSync(
      path.resolve('src/renderer/components/workbench/ReadOnlyCodePreview.tsx'),
      'utf8'
    )
    const tabBarSrc = fs.readFileSync(
      path.resolve('src/renderer/components/workbench/WorkbenchTabBar.tsx'),
      'utf8'
    )
    const diffViewSrc = fs.readFileSync(
      path.resolve('src/renderer/components/CodeMirrorDiffView.tsx'),
      'utf8'
    )
    const diffChromeSrc = fs.readFileSync(
      path.resolve('src/renderer/components/diff/DiffReviewChrome.tsx'),
      'utf8'
    )

    it('preserves remote capability guards, read-only CM6 mode, and ConfirmDialogHost integration', () => {
      expect(rightWorkbenchSrc).toContain('useRemoteCapabilities()')
      expect(rightWorkbenchSrc).toContain('allowRevert={caps.canDiscardOrRevert}')
      expect(rightWorkbenchSrc).toContain('allowExternalIde={caps.canOpenExternalIde}')
      expect(previewSrc).toContain('EditorState.readOnly.of(true)')
      expect(previewSrc).toContain('EditorView.editable.of(false)')
      expect(previewSrc).toContain('file.truncated')
      expect(tabBarSrc).toContain('onAuxClick')
      expect(tabBarSrc).toContain('onWheel')
      expect(tabBarSrc).toContain('closeOtherTabs')
      expect(tabBarSrc).toContain('closeTabsToRight')

      expect(diffViewSrc).toContain('if (!allowRevert) return')
      expect(diffViewSrc).toContain('if (!allowExternalIde) return')
      expect(diffChromeSrc).toContain('全部接受')
      expect(diffChromeSrc).toContain('全部回撤')
      expect(diffViewSrc).toContain('confirmAction(')
      expect(diffViewSrc).toContain('originalDocChangeEffect')
      expect(diffViewSrc).toContain('view.contentOmitted')
      expect(diffViewSrc).toContain("e.key !== 'F7'")
      expect(diffViewSrc).toContain('EditorState.readOnly.of(true)')
      expect(diffViewSrc).toContain('EditorView.editable.of(false)')
      // Revert All modal must no longer be hand-rolled inline
      expect(diffViewSrc).not.toContain('confirmRevertAll')
      expect(diffChromeSrc).not.toContain('confirmRevertAll')
    })
  })
})
