import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type {
  FileContentResult,
  FileDiffSummary,
  FileDiffView,
  FileTreeEntry,
  VcsFileDiff
} from '@shared/types'
import {
  findTextMatchesInDoc,
  parseLineJumpInput,
  stepMatchIndex,
  stripBomAndNormalizeNewlines
} from '@renderer/utils/codeMirrorShared'
import { makeDiffViewKey } from '@renderer/utils/diffTabLru'
import {
  detectLineEndingOrBomOnlyDiff,
  disambiguateTabLabels,
  loadPersistedWorkbenchMeta,
  loadWorkbenchEditorPrefs,
  MAX_PERSISTED_CLOSABLE_TABS,
  MAX_PERSISTED_WORKBENCH_PROJECTS,
  prunePersistedWorkbenchMap,
  resolveAdjacentDiffFile,
  resolveEffectiveDiffBinding,
  resolveHunkAnchorLine,
  savePersistedWorkbenchMeta,
  serializeProjectWorkbenchMeta,
  shouldTriggerDiffUndoShortcut,
  WORKBENCH_PERSIST_STORAGE_KEY,
  type DiffUndoShortcutInput,
  type StorageLike
} from '@renderer/utils/workbenchHelpers'
import { readRendererStyles } from './helpers/readRendererStyles'

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    }
  }
}

function makeEntry(relPath: string, isDirectory = false): FileTreeEntry {
  return {
    relPath,
    name: relPath.split('/').at(-1) ?? relPath,
    isDirectory,
    size: 0,
    mtimeMs: 0
  }
}

function makeDiffView(overrides?: Partial<FileDiffView>): FileDiffView {
  return {
    relPath: 'src/app.ts',
    baselineSource: 'session',
    baselineState: 'snapshot',
    baselineContent: 'line1\nline2\n',
    diskContent: 'line1\nline2-mod\n',
    baselineExists: true,
    diskExists: true,
    isBinary: false,
    canMutate: true,
    diskSha256: 'disk-sha',
    baselineSha256: 'base-sha',
    lineEnding: 'LF',
    hunks: [
      {
        id: 'h0',
        index: 0,
        oldStart: 2,
        oldLines: 1,
        newStart: 2,
        newLines: 1,
        removedLines: ['line2'],
        addedLines: ['line2-mod']
      }
    ],
    externalConflict: false,
    canUndo: false,
    diskMtimeMs: 1,
    ...overrides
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
  getVcsCommitDiff?: (projectId: string, rev: string) => Promise<VcsFileDiff[]>
  storage?: StorageLike | null
  persistThrottleMs?: number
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
      (async (_projectId: string, relPath: string, opts) =>
        makeDiffView({
          relPath,
          baselineSource: opts.source,
          canMutate: opts.source === 'session'
        }))
  )
  const getVcsCommitDiff = vi.fn(
    overrides?.getVcsCommitDiff ?? (async () => [] as VcsFileDiff[])
  )

  const store = createWorkbenchStore(
    {
      listDirectory,
      readProjectFile,
      getFileDiff,
      getVcsCommitDiff
    },
    {
      storage: overrides?.storage ?? null,
      persistThrottleMs: overrides?.persistThrottleMs ?? 0
    }
  )

  return {
    store,
    actions: store.getState(),
    state: (projectId = 'proj-1') => store.getState().byProject[projectId],
    listDirectory,
    readProjectFile,
    getFileDiff,
    getVcsCommitDiff
  }
}

describe('P6.6 RightWorkbench & CodeMirrorDiffView Efficiency & Defect Closure', () => {
  describe('duplicate tab path disambiguation', () => {
    it('appends the shortest distinguishing parent directory only to colliding tabs', () => {
      const labels = disambiguateTabLabels([
        { id: 'builtin:files', kind: 'files', title: '文件树' },
        { id: 'preview:src/unique.ts', kind: 'preview', title: 'unique.ts', relPath: 'src/unique.ts' },
        { id: 'preview:src/a/index.ts', kind: 'preview', title: 'index.ts', relPath: 'src/a/index.ts' },
        { id: 'preview:src/b/index.ts', kind: 'preview', title: 'index.ts', relPath: 'src/b/index.ts' },
        {
          id: 'diff:packages/web/ui/App.tsx',
          kind: 'diff',
          title: 'Diff: App.tsx',
          relPath: 'packages/web/ui/App.tsx'
        },
        {
          id: 'diff:packages/mobile/ui/App.tsx',
          kind: 'diff',
          title: 'Diff: App.tsx',
          relPath: 'packages/mobile/ui/App.tsx'
        },
        {
          id: 'preview:README.md',
          kind: 'preview',
          title: 'README.md',
          relPath: 'README.md'
        },
        {
          id: 'preview:docs/README.md',
          kind: 'preview',
          title: 'README.md',
          relPath: 'docs/README.md'
        }
      ])

      expect(labels['builtin:files'].disambiguator).toBeUndefined()
      expect(labels['preview:src/unique.ts'].disambiguator).toBeUndefined()
      expect(labels['preview:src/a/index.ts'].disambiguator).toBe('a')
      expect(labels['preview:src/b/index.ts'].disambiguator).toBe('b')
      // Same immediate parent `ui` -> expands to 2 segments (`web/ui` vs `mobile/ui`)
      expect(labels['diff:packages/web/ui/App.tsx'].disambiguator).toBe('web/ui')
      expect(labels['diff:packages/mobile/ui/App.tsx'].disambiguator).toBe('mobile/ui')
      // Root file colliding with nested file
      expect(labels['preview:README.md'].disambiguator).toBe('.')
      expect(labels['preview:docs/README.md'].disambiguator).toBe('docs')
    })
  })

  describe('zero-dependency read-only in-file search & :line jump', () => {
    it('finds case-insensitive and case-sensitive matches with exact 1-based line numbers', () => {
      const doc = 'Alpha beta\nalpha GAMMA alpha\nALPHABETA'

      const insensitive = findTextMatchesInDoc(doc, 'alpha', { caseSensitive: false })
      expect(insensitive).toEqual([
        { from: 0, to: 5, line: 1 },
        { from: 11, to: 16, line: 2 },
        { from: 23, to: 28, line: 2 },
        { from: 29, to: 34, line: 3 }
      ])

      const sensitive = findTextMatchesInDoc(doc, 'alpha', { caseSensitive: true })
      expect(sensitive).toEqual([
        { from: 11, to: 16, line: 2 },
        { from: 23, to: 28, line: 2 }
      ])

      expect(findTextMatchesInDoc(doc, '', { caseSensitive: false })).toEqual([])
      expect(findTextMatchesInDoc(doc, 'alpha', { maxMatches: 2 })).toHaveLength(2)
    })

    it('parses :line and goto-mode bare numbers, clamps to document bounds, and cycles match indices', () => {
      expect(parseLineJumpInput(':42', 100)).toBe(42)
      expect(parseLineJumpInput(': 999', 100)).toBe(100)
      expect(parseLineJumpInput(':0', 100)).toBe(1)
      expect(parseLineJumpInput('42', 100, false)).toBeNull()
      expect(parseLineJumpInput('42', 100, true)).toBe(42)
      expect(parseLineJumpInput(':abc', 100, true)).toBeNull()

      expect(stepMatchIndex(-1, 0, 'next')).toBe(-1)
      expect(stepMatchIndex(-1, 3, 'next')).toBe(0)
      expect(stepMatchIndex(0, 3, 'next')).toBe(1)
      expect(stepMatchIndex(2, 3, 'next')).toBe(0)
      expect(stepMatchIndex(0, 3, 'prev')).toBe(2)
      expect(stepMatchIndex(2, 3, 'prev')).toBe(1)
    })
  })

  describe('pure CRLF/LF & UTF-8 BOM-only diff detection', () => {
    it('identifies CRLF<->LF and BOM-only diffs while excluding real text, binary, or new/deleted diffs', () => {
      expect(stripBomAndNormalizeNewlines('\uFEFFa\r\nb\r\n')).toBe('a\nb\n')

      const crlfOnly = detectLineEndingOrBomOnlyDiff(
        makeDiffView({
          baselineContent: 'const a = 1\r\nconst b = 2\r\n',
          diskContent: 'const a = 1\nconst b = 2\n'
        })
      )
      expect(crlfOnly).toEqual({
        isOnlyLineEndingOrBom: true,
        hasLineEndingDiff: true,
        hasBomDiff: false
      })

      const bomOnly = detectLineEndingOrBomOnlyDiff(
        makeDiffView({
          baselineContent: '\uFEFFconst a = 1\n',
          diskContent: 'const a = 1\n',
          hunks: []
        })
      )
      expect(bomOnly).toEqual({
        isOnlyLineEndingOrBom: true,
        hasLineEndingDiff: false,
        hasBomDiff: true
      })

      const realTextChange = detectLineEndingOrBomOnlyDiff(
        makeDiffView({
          baselineContent: 'const a = 1\n',
          diskContent: 'const a = 2\n'
        })
      )
      expect(realTextChange.isOnlyLineEndingOrBom).toBe(false)

      const binaryFile = detectLineEndingOrBomOnlyDiff(
        makeDiffView({
          isBinary: true,
          baselineContent: '',
          diskContent: ''
        })
      )
      expect(binaryFile.isOnlyLineEndingOrBom).toBe(false)

      const addedEmptyFile = detectLineEndingOrBomOnlyDiff(
        makeDiffView({
          baselineExists: false,
          diskExists: true,
          baselineContent: '',
          diskContent: ''
        })
      )
      expect(addedEmptyFile.isOnlyLineEndingOrBom).toBe(false)
    })
  })

  describe('deleted-session Diff binding downgrade & rehydrate commit-miss error', () => {
    it('downgrades deleted owning session to VCS HEAD/BASE consistently in resolver and store', async () => {
      const validIds = new Set(['s-alive'])
      expect(
        resolveEffectiveDiffBinding({
          baselineSource: 'session',
          baselineSessionId: 's-deleted',
          validSessionIds: validIds,
          fallbackSessionId: 's-alive'
        })
      ).toEqual({
        effectiveSessionId: null,
        effectiveSource: 'vcs',
        downgradedToVcs: true
      })

      expect(
        resolveEffectiveDiffBinding({
          baselineSource: 'session',
          baselineSessionId: 's-alive',
          validSessionIds: validIds,
          fallbackSessionId: null
        })
      ).toEqual({
        effectiveSessionId: 's-alive',
        effectiveSource: 'session',
        downgradedToVcs: false
      })

      const { actions, state, getFileDiff } = await createTestWorkbench()
      await actions.openDiffTab('proj-1', 'src/a.ts', { source: 'session', sessionId: 's-deleted' })

      // Rehydrate after `s-deleted` has been removed from the workspace
      await actions.rehydrateDiffTab('proj-1', 'diff:src/a.ts', 's-alive', {
        validSessionIds: validIds
      })

      expect(getFileDiff).toHaveBeenLastCalledWith('proj-1', 'src/a.ts', {
        sessionId: null,
        source: 'vcs'
      })
      const downgradedTab = state().tabs.find((t: { id: string }) => t.id === 'diff:src/a.ts')
      expect(downgradedTab?.baselineSource).toBe('vcs')
      expect(downgradedTab?.baselineSessionId).toBeNull()
      expect(state().diffMetaByTabId['diff:src/a.ts']?.baselineSource).toBe('vcs')
      expect(state().diffMetaByTabId['diff:src/a.ts']?.baselineSessionId).toBeNull()
      expect(state().diffViewByKey[makeDiffViewKey('src/a.ts', 'vcs', null)]).toBeDefined()
    })

    it('throws a readable error when rehydrating a commit diff whose file is missing from commit payload', async () => {
      const { actions } = await createTestWorkbench({
        getVcsCommitDiff: async () => [
          { relPath: 'other.ts', status: 'modified', oldContent: 'a', newContent: 'b' }
        ]
      })

      // Open commit tab and evict its cache entry via 5 other diff tabs
      actions.openCommitFileDiffTab('proj-1', 'deadbeef1234', {
        relPath: 'missing.ts',
        status: 'modified',
        oldContent: 'old',
        newContent: 'new'
      })
      for (let i = 0; i < 5; i++) {
        await actions.openDiffTab('proj-1', `f${i}.ts`, { source: 'vcs', sessionId: null })
      }
      actions.setActiveTab('proj-1', 'commit-diff:deadbeef1234:missing.ts')

      await expect(
        actions.rehydrateDiffTab('proj-1', 'commit-diff:deadbeef1234:missing.ts')
      ).rejects.toThrow(/deadbee.*missing\.ts/)
    })
  })

  describe('pure-deletion hunk anchor, changed-file cycling & revealFileInTree force refresh', () => {
    it('calibrates pure-deletion hunk anchor lines and cycles session changed files cleanly', () => {
      expect(resolveHunkAnchorLine({ newStart: 0, newLines: 0, oldLines: 3 }, 20)).toBe(1)
      expect(resolveHunkAnchorLine({ newStart: 25, newLines: 0, oldLines: 2 }, 20)).toBe(20)
      expect(resolveHunkAnchorLine({ newStart: 8, newLines: 0, oldLines: 4 }, 20)).toBe(8)
      expect(resolveHunkAnchorLine({ newStart: 12, newLines: 2, oldLines: 1 }, 20)).toBe(12)

      const summary = (relPath: string): FileDiffSummary => ({
        relPath,
        status: 'modified',
        hasBaseline: true,
        externalConflict: false,
        hunkCount: 1,
        addedLineCount: 2,
        removedLineCount: 1,
        updatedAt: 1
      })
      const files = [summary('a.ts'), summary('b.ts'), summary('c.ts')]
      expect(resolveAdjacentDiffFile(files, 'a.ts', 'next')?.relPath).toBe('b.ts')
      expect(resolveAdjacentDiffFile(files, 'c.ts', 'next')?.relPath).toBe('a.ts')
      expect(resolveAdjacentDiffFile(files, 'a.ts', 'prev')?.relPath).toBe('c.ts')
      expect(resolveAdjacentDiffFile(files, 'unrelated.ts', 'next')?.relPath).toBe('a.ts')
      expect(resolveAdjacentDiffFile([summary('only.ts')], 'only.ts', 'next')).toBeNull()
    })

    it('force-refreshes parent directory when revealFileInTree misses cached entries, and returns false if still absent', async () => {
      let includeNewFile = false
      const { actions, state, listDirectory } = await createTestWorkbench({
        listDirectory: async (_projectId, relDir = '') => {
          if (relDir === '') return [makeEntry('src', true)]
          if (relDir === 'src') {
            return includeNewFile
              ? [makeEntry('src/old.ts'), makeEntry('src/newly-created.ts')]
              : [makeEntry('src/old.ts')]
          }
          return []
        }
      })

      await actions.loadDirectory('proj-1', '')
      await actions.toggleDirectory('proj-1', 'src')
      listDirectory.mockClear()

      // Newly created file is not in cached `src` listing yet -> revealFileInTree force-refreshes `src`
      includeNewFile = true
      const found = await actions.revealFileInTree('proj-1', 'src/newly-created.ts')
      expect(found).toBe(true)
      expect(listDirectory).toHaveBeenCalledWith('proj-1', 'src')
      expect(state().revealRequest?.relPath).toBe('src/newly-created.ts')

      // Genuinely missing file returns false cleanly
      const missing = await actions.revealFileInTree('proj-1', 'src/does-not-exist.ts')
      expect(missing).toBe(false)
    })
  })

  describe('lightweight localStorage persistence, 50-project pruning & restart hydration', () => {
    it('strips large payloads, caps closable tabs & 50 projects, and hydrates tabs/scroll/prefs across restarts', async () => {
      const storage = createMemoryStorage()

      // Verify 50-project LRU pruning
      const largeMap: Record<string, ReturnType<typeof serializeProjectWorkbenchMeta>> = {}
      for (let i = 1; i <= 55; i++) {
        largeMap[`p-${i}`] = serializeProjectWorkbenchMeta({
          tabs: [{ id: 'builtin:files', kind: 'files', title: '文件树' }],
          activeTabId: 'builtin:files',
          expandedDirs: {},
          tabScrollById: {},
          now: i * 1000
        })
      }
      const pruned = prunePersistedWorkbenchMap(largeMap)
      expect(Object.keys(pruned)).toHaveLength(MAX_PERSISTED_WORKBENCH_PROJECTS)
      expect(pruned['p-55']).toBeDefined()
      expect(pruned['p-6']).toBeDefined()
      expect(pruned['p-5']).toBeUndefined()

      // Verify per-project closable tab cap
      const manyTabs = [
        { id: 'builtin:files', kind: 'files' as const, title: '文件树' },
        ...Array.from({ length: MAX_PERSISTED_CLOSABLE_TABS + 10 }, (_, idx) => ({
          id: `preview:f-${idx}.ts`,
          kind: 'preview' as const,
          title: `f-${idx}.ts`,
          relPath: `f-${idx}.ts`
        }))
      ]
      const serialized = serializeProjectWorkbenchMeta({
        tabs: manyTabs,
        activeTabId: 'preview:f-0.ts',
        expandedDirs: { src: true },
        tabScrollById: { 'preview:f-0.ts': { scrollTop: 300, scrollLeft: 0, updatedAt: 1 } }
      })
      expect(serialized.tabs).toHaveLength(1 + MAX_PERSISTED_CLOSABLE_TABS)
      // Evicted active tab falls back safely to builtin:files and drops orphan scroll entry
      expect(serialized.activeTabId).toBe('builtin:files')
      expect(serialized.tabScrollById['preview:f-0.ts']).toBeUndefined()

      // Save & hydrate through real workbenchStore
      savePersistedWorkbenchMeta(storage, 'seed', serialized)
      expect(loadPersistedWorkbenchMeta(storage, 'seed')?.expandedDirs).toEqual({ src: true })

      const firstRun = await createTestWorkbench({ storage, persistThrottleMs: 0 })
      await firstRun.actions.openFilePreview('proj-1', 'src/hello.ts')
      firstRun.actions.setTabScroll('proj-1', 'preview:src/hello.ts', 480, 12)
      firstRun.actions.toggleEditorLineWrap()
      firstRun.actions.toggleDiffCollapseUnchanged()

      // Persisted payload must NOT contain file content text
      const rawPersisted = storage.getItem(WORKBENCH_PERSIST_STORAGE_KEY) ?? ''
      expect(rawPersisted).not.toContain('content of src/hello.ts')
      expect(loadWorkbenchEditorPrefs(storage)).toEqual({
        editorLineWrap: true,
        diffCollapseUnchanged: true
      })

      // Cold restart: fresh store hydrates lightweight metadata and preferences, ready for LRU rehydration
      const restarted = await createTestWorkbench({ storage, persistThrottleMs: 0 })
      expect(restarted.store.getState().editorLineWrap).toBe(true)
      expect(restarted.store.getState().diffCollapseUnchanged).toBe(true)
      const hydrated = restarted.actions.ensureProject('proj-1')
      expect(hydrated.activeTabId).toBe('preview:src/hello.ts')
      expect(hydrated.tabs.map((t: { id: string }) => t.id)).toContain('preview:src/hello.ts')
      expect(hydrated.tabScrollById['preview:src/hello.ts']).toMatchObject({
        scrollTop: 480,
        scrollLeft: 12
      })
      expect(hydrated.fileContentByPath['src/hello.ts']).toBeUndefined()
    })
  })

  describe('P6.6 structural defect-prevention regression guards', () => {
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
    const diffWidgetsSrc = fs.readFileSync(
      path.resolve('src/renderer/components/diff/cmDiffWidgets.ts'),
      'utf8'
    )
    const diffChromeSrc = fs.readFileSync(
      path.resolve('src/renderer/components/diff/DiffReviewChrome.tsx'),
      'utf8'
    )
    const findBarSrc = fs.readFileSync(
      path.resolve('src/renderer/components/CodeMirrorFindBar.tsx'),
      'utf8'
    )
    const stylesCss = readRendererStyles()

    it('guards against jump-pulse cancellation, detached-DOM scroll wipe, binary CM6 mount, replace controls & dead CSS', () => {
      // ReadOnlyCodePreview jump effect must NOT depend on tab.jumpConsumedNonce
      expect(previewSrc).toContain('[tab.id, tab.startLine, tab.endLine, tab.jumpNonce]')
      expect(previewSrc).not.toContain(
        '[tab.id, tab.startLine, tab.endLine, tab.jumpNonce, tab.jumpConsumedNonce'
      )
      // Unmount cleanup must flush latestScrollRef rather than scrollDom.scrollTop
      expect(previewSrc).not.toContain(
        'onScrollChangeRef.current(scrollDom.scrollTop, scrollDom.scrollLeft)'
      )
      expect(diffViewSrc).not.toContain(
        'onScrollChangeRef.current?.(scrollDom.scrollTop, scrollDom.scrollLeft)'
      )
      // Binary diff skips CM6 mount and shows binary card + pure EOL/BOM banner + collapseUnchanged
      expect(diffViewSrc).toContain('const shouldSkipEditor = isContentOmitted || isBinary')
      expect(diffChromeSrc).toContain('仅换行符（CRLF ↔ LF）或 UTF-8 BOM 变更')
      expect(diffWidgetsSrc).toContain('collapseUnchanged: { margin: 3, minSize: 4 }')
      expect(diffViewSrc).toContain('EditorView.lineWrapping')
      expect(diffChromeSrc).toContain("activeHunkIndex >= 0 ? activeHunkIndex + 1 : '—'")
      // Truncated preview banner corrected
      expect(previewSrc).toContain('已截断至前部内容（当前显示 {file.lineCount} 行）')
      // Built-in top-level sections pinned separately from secondary Diff/Preview multi-tab bar
      expect(tabBarSrc).toContain('tab-bar-pinned')
      expect(tabBarSrc).toContain('tab-bar-scroll')
      expect(tabBarSrc).toContain('tab-bar-overflow')
      expect(rightWorkbenchSrc).toContain('diff-workspace-pane')
      expect(tabBarSrc).toContain('doc-tab-bar')
      // Find bar is strictly read-only with zero replace/edit controls
      expect(findBarSrc).not.toMatch(/replace|替换/i)
      // Dead .code-line* / .code-lineno* rules removed from styles.css
      expect(stylesCss).not.toContain('.code-line {')
      expect(stylesCss).not.toContain('.code-lineno {')
      // Session Diff Ctrl/Cmd+Z Undo shortcut must be wired before the hunks.length === 0 guard
      const undoCallIdx = diffViewSrc.indexOf('shouldTriggerDiffUndoShortcut(')
      const emptyHunkReturnIdx = diffViewSrc.indexOf('if (view.hunks.length === 0) return')
      expect(undoCallIdx).toBeGreaterThan(-1)
      expect(emptyHunkReturnIdx).toBeGreaterThan(undoCallIdx)
      expect(diffViewSrc).toContain('restoreDiffFocusIfLost')
    })
  })

  describe('Ctrl/Cmd+Z Diff Undo shortcut gating', () => {
    const baseInput = (overrides?: Partial<DiffUndoShortcutInput>): DiffUndoShortcutInput => ({
      key: 'z',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 90,
      defaultPrevented: false,
      canMutateSession: true,
      canUndo: true,
      hasUndoHandler: true,
      busy: false,
      hasBlockingModal: false,
      diffRootVisible: true,
      targetEditable: false,
      targetInTerminal: false,
      targetInDiffOrWorkbench: true,
      targetIsFallbackBody: false,
      ...overrides
    })

    it('triggers on Ctrl+Z and Cmd+Z inside Diff/RightWorkbench or when focus falls back to document.body', () => {
      expect(shouldTriggerDiffUndoShortcut(baseInput())).toBe(true)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ key: 'Z' }))).toBe(true)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ ctrlKey: false, metaKey: true }))).toBe(true)
      expect(
        shouldTriggerDiffUndoShortcut(
          baseInput({ targetInDiffOrWorkbench: false, targetIsFallbackBody: true })
        )
      ).toBe(true)
    })

    it('blocks when modifiers, repeat, IME, editable inputs, terminal, modals, collapsed pane, or read-only/empty stack apply', () => {
      expect(shouldTriggerDiffUndoShortcut(baseInput({ shiftKey: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ altKey: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ ctrlKey: false, metaKey: false }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ key: 'y' }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ repeat: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ isComposing: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ keyCode: 229 }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ defaultPrevented: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ targetEditable: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ targetInTerminal: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ hasBlockingModal: true }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ diffRootVisible: false }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ canMutateSession: false }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ canUndo: false }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ hasUndoHandler: false }))).toBe(false)
      expect(shouldTriggerDiffUndoShortcut(baseInput({ busy: true }))).toBe(false)
      // Focus explicitly on another pane's non-body control (e.g. sidebar button) must not be hijacked
      expect(
        shouldTriggerDiffUndoShortcut(
          baseInput({ targetInDiffOrWorkbench: false, targetIsFallbackBody: false })
        )
      ).toBe(false)
    })
  })
})
