import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { EditorState, type StateEffectType, type StateField } from '@codemirror/state'
import type { DecorationSet } from '@codemirror/view'
import { DEFAULT_SHORTCUT_SETTINGS } from '@shared/shortcuts'

const repoRoot = path.resolve(__dirname, '..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

interface PreviewHighlightConfig {
  startLine?: number
  endLine?: number
  pulsing: boolean
}

interface MenuItemLike {
  id: string
  disabled?: boolean
  onSelect?: () => void | Promise<void>
}

describe('G2.1 RightWorkbench split architecture & contracts', () => {
  it('preserves RightWorkbench entry export and splits subviews/hooks into workbench/', async () => {
    const rwMod = await vi.importActual<{ RightWorkbench: unknown }>(
      '../src/renderer/components/RightWorkbench'
    )
    const treeMod = await vi.importActual<{
      VirtualizedFileTree: unknown
      FILE_TREE_ROW_HEIGHT: number
      DEEP_SEARCH_LIMIT: number
    }>('../src/renderer/components/workbench/VirtualizedFileTree')
    const previewMod = await vi.importActual<{
      ReadOnlyCodePreview: unknown
    }>('../src/renderer/components/workbench/ReadOnlyCodePreview')
    const tabBarMod = await vi.importActual<{
      WorkbenchTabBar: unknown
      WorkbenchPrimaryTabBar: unknown
      WorkbenchDocTabBar: unknown
    }>('../src/renderer/components/workbench/WorkbenchTabBar')
    const syncMod = await vi.importActual<{
      useWorkbenchSync: unknown
    }>('../src/renderer/components/workbench/useWorkbenchSync')

    expect(typeof rwMod.RightWorkbench).toBe('function')
    expect(typeof treeMod.VirtualizedFileTree).toBe('function')
    expect(typeof previewMod.ReadOnlyCodePreview).toBe('function')
    expect(typeof tabBarMod.WorkbenchTabBar).toBe('function')
    expect(typeof tabBarMod.WorkbenchPrimaryTabBar).toBe('function')
    expect(typeof tabBarMod.WorkbenchDocTabBar).toBe('function')
    expect(typeof syncMod.useWorkbenchSync).toBe('function')
    expect(treeMod.FILE_TREE_ROW_HEIGHT).toBe(28)
    expect(treeMod.DEEP_SEARCH_LIMIT).toBe(40)
  })

  it('converges RightWorkbench.tsx size, removes static CM6 imports, and keeps lazy splits', () => {
    const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
    const lineCount = rwSrc.split(/\r?\n/).length

    expect(lineCount).toBeLessThan(1450)
    // Heavy CM6 preview, diff view, and terminal must stay dynamically imported
    expect(rwSrc).toContain("import('./CodeMirrorDiffView')")
    expect(rwSrc).toContain("import('./TerminalPanel')")
    expect(rwSrc).toContain("import('./workbench/ReadOnlyCodePreview')")
    expect(rwSrc).not.toContain("from '@codemirror/")
    expect(rwSrc).not.toContain("from '../utils/codeMirrorShared'")
    // No selector-less Zustand subscriptions
    expect(rwSrc).not.toMatch(/\buse(Workspace|Workbench|ContextMenu|Layout|PluginDock)Store\(\s*\)/)

    // Session decoupling invariant: project directory & VCS sync run without requiring an active session
    const syncSrc = readRepoFile('src/renderer/components/workbench/useWorkbenchSync.ts')
    expect(syncSrc).toContain('if (!selectedProjectId) return')
    expect(syncSrc).toContain("if (!selectedProject || selectedProject.vcsType === 'none') return")
  })

  it('applies, clamps, updates, and clears line highlights via previewHighlightField', async () => {
    const { previewHighlightField, setPreviewHighlightEffect } = await vi.importActual<{
      previewHighlightField: StateField<DecorationSet>
      setPreviewHighlightEffect: StateEffectType<PreviewHighlightConfig>
    }>('../src/renderer/components/workbench/ReadOnlyCodePreview')

    const initialState = EditorState.create({
      doc: 'line 1\nline 2\nline 3\nline 4',
      extensions: [previewHighlightField]
    })

    const collectClasses = (state: EditorState): Array<{ pos: number; cls: string }> => {
      const decos = state.field(previewHighlightField)
      const items: Array<{ pos: number; cls: string }> = []
      const iter = decos.iter()
      while (iter.value) {
        items.push({
          pos: iter.from,
          cls: String((iter.value.spec as { class?: string }).class ?? '')
        })
        iter.next()
      }
      return items
    }

    expect(collectClasses(initialState)).toEqual([])

    const pulsedState = initialState.update({
      effects: setPreviewHighlightEffect.of({ startLine: 2, endLine: 3, pulsing: true })
    }).state
    expect(collectClasses(pulsedState)).toEqual([
      { pos: pulsedState.doc.line(2).from, cls: 'cm-preview-highlight cm-preview-pulse' },
      { pos: pulsedState.doc.line(3).from, cls: 'cm-preview-highlight cm-preview-pulse' }
    ])

    // Out-of-range endLine clamps safely to doc.lines and transitions pulsing -> steady
    const clampedState = pulsedState.update({
      effects: setPreviewHighlightEffect.of({ startLine: 4, endLine: 99, pulsing: false })
    }).state
    expect(collectClasses(clampedState)).toEqual([
      { pos: clampedState.doc.line(4).from, cls: 'cm-preview-highlight' }
    ])

    // Clearing via 0 startLine removes all decorations
    const clearedState = clampedState.update({
      effects: setPreviewHighlightEffect.of({ startLine: 0, pulsing: false })
    }).state
    expect(collectClasses(clearedState)).toEqual([])
  })

  it('builds builtin and document tab context menus accurately (including sessionless VCS fallback)', async () => {
    const { openWorkbenchTabContextMenu } = await vi.importActual<{
      openWorkbenchTabContextMenu: (params: Record<string, unknown>) => void
    }>('../src/renderer/components/workbench/WorkbenchTabBar')

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    const mockEvent = {
      clientX: 120,
      clientY: 240,
      preventDefault,
      stopPropagation
    }

    const builtinTab = { id: 'builtin:files', kind: 'files', title: '文件' }
    const diffTab = {
      id: 'diff:src/a.ts',
      kind: 'diff',
      title: 'a.ts',
      relPath: 'src/a.ts',
      baselineSource: 'vcs'
    }
    const previewTab = {
      id: 'preview:src/b.ts',
      kind: 'preview',
      title: 'b.ts',
      relPath: 'src/b.ts',
      startLine: 18
    }
    const tabs = [builtinTab, diffTab, previewTab]
    const closableTabs = [diffTab, previewTab]

    const openMenu = vi.fn<(opts: { items: MenuItemLike[] }) => void>()
    const openFileIdeContextMenu = vi.fn<
      (e: unknown, relPath: string, opts?: { line?: number; extraItems?: MenuItemLike[] }) => void
    >()
    const closeTab = vi.fn()
    const closeOtherTabs = vi.fn()
    const closeTabsToRight = vi.fn()
    const closeAllClosableTabs = vi.fn()
    const openFilePreview = vi.fn(async () => {})
    const openDiffTab = vi.fn(async () => {})
    const onRevealFile = vi.fn()

    const projectState = {
      diffViewByKey: {
        'vcs:src/a.ts': {
          hunks: [{ newStart: 42 }]
        }
      }
    }

    // 1. Built-in tab opens compact "close all closable" menu
    openWorkbenchTabContextMenu({
      e: mockEvent,
      tab: builtinTab,
      projectId: 'proj-1',
      tabs,
      closableTabs,
      projectState,
      projectScopedSessionId: null,
      shortcuts: DEFAULT_SHORTCUT_SETTINGS,
      openMenu,
      openFileIdeContextMenu,
      resolveTabDiffCacheKey: () => 'vcs:src/a.ts',
      closeTab,
      closeOtherTabs,
      closeTabsToRight,
      closeAllClosableTabs,
      openFilePreview,
      openDiffTab,
      onRevealFile
    })
    expect(openMenu).toHaveBeenCalledTimes(1)
    const builtinMenuArg = openMenu.mock.calls[0]?.[0]
    expect(builtinMenuArg?.items).toHaveLength(1)
    expect(builtinMenuArg?.items[0]?.id).toBe('close-all-closable')
    expect(builtinMenuArg?.items[0]?.disabled).toBe(false)
    await builtinMenuArg?.items[0]?.onSelect?.()
    expect(closeAllClosableTabs).toHaveBeenCalledWith('proj-1')

    // 2. Diff tab resolves first hunk line (42) and exposes "打开只读预览" + batch close items
    openWorkbenchTabContextMenu({
      e: mockEvent,
      tab: diffTab,
      projectId: 'proj-1',
      tabs,
      closableTabs,
      projectState,
      projectScopedSessionId: null,
      shortcuts: DEFAULT_SHORTCUT_SETTINGS,
      openMenu,
      openFileIdeContextMenu,
      resolveTabDiffCacheKey: () => 'vcs:src/a.ts',
      closeTab,
      closeOtherTabs,
      closeTabsToRight,
      closeAllClosableTabs,
      openFilePreview,
      openDiffTab,
      onRevealFile
    })
    expect(openFileIdeContextMenu).toHaveBeenCalledTimes(1)
    const diffOpts = openFileIdeContextMenu.mock.calls[0]?.[2]
    expect(diffOpts?.line).toBe(42)
    const diffExtraIds = (diffOpts?.extraItems ?? []).map((item) => item.id)
    expect(diffExtraIds).toEqual([
      'open-preview',
      'reveal-in-tree',
      'close-tab',
      'close-other-tabs',
      'close-right-tabs',
      'close-all-closable'
    ])
    await diffOpts?.extraItems?.[0]?.onSelect?.()
    expect(openFilePreview).toHaveBeenCalledWith('proj-1', 'src/a.ts', { startLine: 42 })

    // 3. Preview tab with no active session opens Diff via VCS baseline (decoupled from session)
    openWorkbenchTabContextMenu({
      e: mockEvent,
      tab: previewTab,
      projectId: 'proj-1',
      tabs,
      closableTabs,
      projectState,
      projectScopedSessionId: null,
      shortcuts: DEFAULT_SHORTCUT_SETTINGS,
      openMenu,
      openFileIdeContextMenu,
      resolveTabDiffCacheKey: () => null,
      closeTab,
      closeOtherTabs,
      closeTabsToRight,
      closeAllClosableTabs,
      openFilePreview,
      openDiffTab,
      onRevealFile
    })
    const previewOpts = openFileIdeContextMenu.mock.calls[1]?.[2]
    expect(previewOpts?.line).toBe(18)
    const openDiffItem = previewOpts?.extraItems?.find((i) => i.id === 'open-diff')
    expect(openDiffItem).toBeDefined()
    await openDiffItem?.onSelect?.()
    expect(openDiffTab).toHaveBeenCalledWith('proj-1', 'src/b.ts', {
      sessionId: null,
      source: 'vcs'
    })
  })
})
