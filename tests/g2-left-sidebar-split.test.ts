import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const REPO_ROOT = path.resolve(__dirname, '..')
const SIDEBAR_DIR = path.join(REPO_ROOT, 'src/renderer/components/sidebar')
const REACT_MEMO_TYPE = Symbol.for('react.memo')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

describe('G2.4 LeftSidebar split architecture, React.memo isolation & contracts', () => {
  it('converges LeftSidebar.tsx shell to ~800 lines and splits all expected sidebar modules', () => {
    const entrySrc = readRepoFile('src/renderer/components/LeftSidebar.tsx')
    const lineCount = entrySrc.split(/\r?\n/).length
    expect(lineCount).toBeLessThanOrEqual(900)
    expect(entrySrc).toContain('export const LeftSidebar')
    expect(entrySrc).toContain('useWorkspaceStore(')
    expect(entrySrc).toContain('useShallow(')

    const expectedFiles = [
      'SidebarFilterBar.tsx',
      'SessionRow.tsx',
      'ProjectNode.tsx',
      'ProjectGroupSection.tsx',
      'InlineRenameInput.tsx',
      'SidebarBoardSection.tsx',
      'useSidebarDragDrop.ts',
      'useSidebarContextMenu.ts',
      'useSidebarBatchActions.ts',
      'useSidebarTreeState.ts'
    ]
    for (const fileName of expectedFiles) {
      const fullPath = path.join(SIDEBAR_DIR, fileName)
      expect(fs.existsSync(fullPath), `${fileName} must exist`).toBe(true)
    }

    const allSidebarFiles = [
      path.join(REPO_ROOT, 'src/renderer/components/LeftSidebar.tsx'),
      ...expectedFiles.map((fileName) => path.join(SIDEBAR_DIR, fileName))
    ]
    for (const filePath of allSidebarFiles) {
      const content = fs.readFileSync(filePath, 'utf8')
      const rel = path.relative(REPO_ROOT, filePath)
      expect(content, `${rel} must not use array index keys`).not.toMatch(/key=\{(?:idx|index|i)\}/)
      expect(content, `${rel} must not call selector-less store hooks`).not.toMatch(
        /\buse(Workspace|Chat|ContextMenu|Workbench|Layout)Store\(\s*\)/
      )
      expect(content, `${rel} must not subscribe to full streamingBySession`).not.toMatch(
        /useChatStore\(\s*\([^)]*\)\s*=>\s*[^)]*\.streamingBySession\b/
      )
    }
  })

  it('preserves exports and wraps SessionRow / BoardSessionRow / SnoozedSessionRow / StatusIndicator in React.memo', async () => {
    const leftSidebarMod = await vi.importActual<{ LeftSidebar: unknown }>(
      '../src/renderer/components/LeftSidebar'
    )
    const sessionRowMod = await vi.importActual<{
      SessionRow: { $$typeof?: symbol }
      BoardSessionRow: { $$typeof?: symbol }
      SnoozedSessionRow: { $$typeof?: symbol }
      StatusIndicator: { $$typeof?: symbol }
      InlineTagEditor: unknown
      EMPTY_SIDEBAR_TAGS: string[]
    }>('../src/renderer/components/sidebar/SessionRow')
    const filterBarMod = await vi.importActual<{
      SidebarFilterBar: unknown
      SidebarInlineAddForms: unknown
      SidebarBatchDock: unknown
    }>('../src/renderer/components/sidebar/SidebarFilterBar')
    const projectNodeMod = await vi.importActual<{
      ProjectNode: unknown
      CollapsedStatusBadges: unknown
    }>('../src/renderer/components/sidebar/ProjectNode')
    const projectGroupMod = await vi.importActual<{ ProjectGroupSection: unknown }>(
      '../src/renderer/components/sidebar/ProjectGroupSection'
    )
    const boardSectionMod = await vi.importActual<{
      SidebarBoardSection: unknown
      SidebarSnoozedSection: unknown
    }>('../src/renderer/components/sidebar/SidebarBoardSection')
    const inlineMod = await vi.importActual<{
      InlineRenameInput: unknown
      useSidebarInlineEdit: unknown
      useSidebarKeyboardNav: unknown
    }>('../src/renderer/components/sidebar/InlineRenameInput')
    const dragMod = await vi.importActual<{ useSidebarDragDrop: unknown }>(
      '../src/renderer/components/sidebar/useSidebarDragDrop'
    )
    const menuMod = await vi.importActual<{ useSidebarContextMenu: unknown }>(
      '../src/renderer/components/sidebar/useSidebarContextMenu'
    )
    const batchMod = await vi.importActual<{ useSidebarBatchActions: unknown }>(
      '../src/renderer/components/sidebar/useSidebarBatchActions'
    )
    const treeMod = await vi.importActual<{ useSidebarTreeState: unknown }>(
      '../src/renderer/components/sidebar/useSidebarTreeState'
    )

    expect(typeof leftSidebarMod.LeftSidebar).toBe('function')
    expect(sessionRowMod.SessionRow.$$typeof).toBe(REACT_MEMO_TYPE)
    expect(sessionRowMod.BoardSessionRow.$$typeof).toBe(REACT_MEMO_TYPE)
    expect(sessionRowMod.SnoozedSessionRow.$$typeof).toBe(REACT_MEMO_TYPE)
    expect(sessionRowMod.StatusIndicator.$$typeof).toBe(REACT_MEMO_TYPE)
    expect(typeof sessionRowMod.InlineTagEditor).toBe('function')
    expect(sessionRowMod.EMPTY_SIDEBAR_TAGS).toEqual([])

    expect(typeof filterBarMod.SidebarFilterBar).toBe('function')
    expect(typeof filterBarMod.SidebarInlineAddForms).toBe('function')
    expect(typeof filterBarMod.SidebarBatchDock).toBe('function')
    expect(typeof projectNodeMod.ProjectNode).toBe('function')
    expect(typeof projectNodeMod.CollapsedStatusBadges).toBe('function')
    expect(typeof projectGroupMod.ProjectGroupSection).toBe('function')
    expect(typeof boardSectionMod.SidebarBoardSection).toBe('function')
    expect(typeof boardSectionMod.SidebarSnoozedSection).toBe('function')
    expect(typeof inlineMod.InlineRenameInput).toBe('function')
    expect(typeof inlineMod.useSidebarInlineEdit).toBe('function')
    expect(typeof inlineMod.useSidebarKeyboardNav).toBe('function')
    expect(typeof dragMod.useSidebarDragDrop).toBe('function')
    expect(typeof menuMod.useSidebarContextMenu).toBe('function')
    expect(typeof batchMod.useSidebarBatchActions).toBe('function')
    expect(typeof treeMod.useSidebarTreeState).toBe('function')

    // Ensure ProjectNode passes stable props (no inline arrow functions) to React.memo(SessionRow)
    const projectNodeSrc = readRepoFile('src/renderer/components/sidebar/ProjectNode.tsx')
    const sessionRowUsageMatch = projectNodeSrc.match(/<SessionRow[\s\S]*?\/>/)
    expect(sessionRowUsageMatch).not.toBeNull()
    expect(sessionRowUsageMatch?.[0]).toContain('EMPTY_SIDEBAR_TAGS')
    expect(sessionRowUsageMatch?.[0]).not.toContain('=>')
  })

  it('resolves inline edit navigation keys and vertical drag drop halves deterministically', async () => {
    const { getInlineEditNavKey } = await vi.importActual<{
      getInlineEditNavKey: (
        target:
          | { kind: 'project-group'; id: string }
          | { kind: 'project'; id: string }
          | { kind: 'session-group'; id: string }
          | { kind: 'session'; id: string; source: 'tree' | 'board' }
          | { kind: 'session-tags'; id: string; source: 'tree' | 'board' }
      ) => string
    }>('../src/renderer/components/sidebar/InlineRenameInput')
    const { computePointerVerticalPosition } = await vi.importActual<{
      computePointerVerticalPosition: (e: {
        clientY: number
        currentTarget: { getBoundingClientRect: () => { top: number; height: number } }
      }) => 'before' | 'after'
    }>('../src/renderer/components/sidebar/useSidebarDragDrop')

    expect(getInlineEditNavKey({ kind: 'project-group', id: 'pg-1' })).toBe('pg:pg-1')
    expect(getInlineEditNavKey({ kind: 'project', id: 'proj-1' })).toBe('proj:proj-1')
    expect(getInlineEditNavKey({ kind: 'session-group', id: 'sg-1' })).toBe('sg:sg-1')
    expect(getInlineEditNavKey({ kind: 'session', id: 's-1', source: 'tree' })).toBe('sess:tree:s-1')
    expect(getInlineEditNavKey({ kind: 'session', id: 's-2', source: 'board' })).toBe(
      'sess:board:s-2'
    )
    expect(getInlineEditNavKey({ kind: 'session-tags', id: 's-3', source: 'tree' })).toBe(
      'sess:tree:s-3'
    )

    const makeDragEvent = (clientY: number) => ({
      clientY,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 100, height: 40 })
      }
    })
    expect(computePointerVerticalPosition(makeDragEvent(100))).toBe('before')
    expect(computePointerVerticalPosition(makeDragEvent(119))).toBe('before')
    expect(computePointerVerticalPosition(makeDragEvent(120))).toBe('after')
    expect(computePointerVerticalPosition(makeDragEvent(139))).toBe('after')
  })

  it('preserves filter-mode local collapse, single-layer drop guard, group pin, and snooze wiring', () => {
    const treeSrc = readRepoFile('src/renderer/components/sidebar/useSidebarTreeState.ts')
    const dragSrc = readRepoFile('src/renderer/components/sidebar/useSidebarDragDrop.ts')
    const sessionRowSrc = readRepoFile('src/renderer/components/sidebar/SessionRow.tsx')

    expect(treeSrc).toContain('toggleFilterCollapseOverride')
    expect(treeSrc).toContain('filterCollapsedOverrideIds')
    expect(treeSrc).toContain('pinnedProjectGroupIds')
    expect(treeSrc).toContain('pinnedSessionGroupIds')
    expect(treeSrc).toContain('selectSnoozedSessions')
    expect(dragSrc).toContain('canAcceptDrop')
    expect(dragSrc).toContain('computeProjectGroupReorderIds')
    expect(dragSrc).toContain('computeSessionGroupReorderIds')
    expect(sessionRowSrc).toContain('formatSnoozeRemaining')
    expect(sessionRowSrc).toContain('e.nativeEvent.isComposing')
  })
})
