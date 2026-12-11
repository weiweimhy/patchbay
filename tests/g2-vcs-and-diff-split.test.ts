import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const REPO_ROOT = path.resolve(__dirname, '..')
const VCS_DIR = path.join(REPO_ROOT, 'src/renderer/components/vcs')
const DIFF_DIR = path.join(REPO_ROOT, 'src/renderer/components/diff')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

describe('G2.5 VcsPanel & CodeMirrorDiffView light split architecture and contracts', () => {
  it('converges VcsPanel.tsx to <= 900 lines and isolates vcs/ sub-modules cleanly', () => {
    const vcsEntrySrc = readRepoFile('src/renderer/components/VcsPanel.tsx')
    const lineCount = vcsEntrySrc.split(/\r?\n/).length
    expect(lineCount).toBeLessThanOrEqual(900)
    expect(vcsEntrySrc).toContain('export const VcsPanel')
    expect(vcsEntrySrc).toContain('useWorkbenchStore(')
    expect(vcsEntrySrc).toContain('useShallow(')
    expect(vcsEntrySrc).toContain('确认 SVN 提交至远程仓库')
    expect(vcsEntrySrc).toContain('vcs-undo-banner')

    const expectedVcsFiles = ['VcsChangesSection.tsx', 'VcsHistorySection.tsx']
    for (const fileName of expectedVcsFiles) {
      expect(fs.existsSync(path.join(VCS_DIR, fileName)), `${fileName} must exist`).toBe(true)
    }

    const allVcsFiles = [
      path.join(REPO_ROOT, 'src/renderer/components/VcsPanel.tsx'),
      ...expectedVcsFiles.map((f) => path.join(VCS_DIR, f))
    ]
    for (const filePath of allVcsFiles) {
      const content = fs.readFileSync(filePath, 'utf8')
      const rel = path.relative(REPO_ROOT, filePath)
      expect(content, `${rel} must not use array index keys`).not.toMatch(/key=\{(?:idx|index|i)\}/)
      expect(content, `${rel} must not call selector-less store hooks`).not.toMatch(
        /\buse(Workspace|Chat|ContextMenu|Workbench|Layout|RemoteHost|Handoff)Store\(\s*\)/
      )
    }
  })

  it('converges CodeMirrorDiffView.tsx and isolates diff/ sub-modules while keeping CM6 lifecycle & guards intact', () => {
    const diffEntrySrc = readRepoFile('src/renderer/components/CodeMirrorDiffView.tsx')
    const lineCount = diffEntrySrc.split(/\r?\n/).length
    expect(lineCount).toBeLessThanOrEqual(1600)
    expect(diffEntrySrc).toContain('export const CodeMirrorDiffView')
    expect(diffEntrySrc).toContain('originalDocChangeEffect')
    expect(diffEntrySrc).toContain('EditorState.readOnly.of(true)')
    expect(diffEntrySrc).toContain('EditorView.editable.of(false)')
    expect(diffEntrySrc).toContain('if (!allowRevert) return')
    expect(diffEntrySrc).toContain('if (!allowExternalIde) return')

    const expectedDiffFiles = [
      'cmDiffWidgets.ts',
      'cmDiffAnnotations.ts',
      'DiffAnnotationPopover.tsx',
      'DiffToolbarHeader.tsx',
      'DiffFallbackSurfaces.tsx',
      'DiffReviewChrome.tsx'
    ]
    for (const fileName of expectedDiffFiles) {
      expect(fs.existsSync(path.join(DIFF_DIR, fileName)), `${fileName} must exist`).toBe(true)
    }

    const allDiffFiles = [
      path.join(REPO_ROOT, 'src/renderer/components/CodeMirrorDiffView.tsx'),
      ...expectedDiffFiles.map((f) => path.join(DIFF_DIR, f))
    ]
    for (const filePath of allDiffFiles) {
      const content = fs.readFileSync(filePath, 'utf8')
      const rel = path.relative(REPO_ROOT, filePath)
      expect(content, `${rel} must not use dangerouslySetInnerHTML`).not.toContain(
        'dangerouslySetInnerHTML'
      )
      expect(content, `${rel} must not use array index keys`).not.toMatch(/key=\{(?:idx|index|i)\}/)
      expect(content, `${rel} must not call selector-less store hooks`).not.toMatch(
        /\buse(Workspace|Chat|ContextMenu|Workbench|Layout|RemoteHost|Handoff)Store\(\s*\)/
      )
    }
  })

  it('preserves runtime exports across VcsPanel, CodeMirrorDiffView, vcs/ and diff/ modules', async () => {
    const vcsPanelMod = await vi.importActual<{ VcsPanel: unknown }>(
      '../src/renderer/components/VcsPanel'
    )
    const vcsChangesMod = await vi.importActual<{ VcsChangesSection: unknown }>(
      '../src/renderer/components/vcs/VcsChangesSection'
    )
    const vcsHistoryMod = await vi.importActual<{
      VcsCommitLogSection: unknown
      VcsHistorySection: unknown
    }>('../src/renderer/components/vcs/VcsHistorySection')

    const diffViewMod = await vi.importActual<{ CodeMirrorDiffView: unknown }>(
      '../src/renderer/components/CodeMirrorDiffView'
    )
    const diffWidgetsMod = await vi.importActual<{
      setFocusLineEffect: unknown
      hunkFocusLineField: unknown
      renderInlineHunkBarDOM: unknown
      buildUnifiedMergeExtension: (originalText: string, collapseUnchanged: boolean) => unknown
      isEditableKeyboardTarget: (target: unknown) => boolean
      isDiffRootVisible: (root: unknown) => boolean
    }>('../src/renderer/components/diff/cmDiffWidgets')
    const diffAnnotationsMod = await vi.importActual<{
      createLineGutterCommentClickExtension: unknown
      useDiffAnnotations: unknown
    }>('../src/renderer/components/diff/cmDiffAnnotations')
    const diffPopoverMod = await vi.importActual<{
      DiffReviewCapsulePopover: unknown
      DiffCommentComposerCard: unknown
      DiffFileCommentsBar: unknown
    }>('../src/renderer/components/diff/DiffAnnotationPopover')
    const diffToolbarMod = await vi.importActual<{ DiffToolbarHeader: unknown }>(
      '../src/renderer/components/diff/DiffToolbarHeader'
    )
    const diffFallbackMod = await vi.importActual<{ DiffFallbackSurface: unknown }>(
      '../src/renderer/components/diff/DiffFallbackSurfaces'
    )
    const diffChromeMod = await vi.importActual<{
      DiffNoticeBanners: unknown
      DiffFooterBar: unknown
    }>('../src/renderer/components/diff/DiffReviewChrome')

    expect(typeof vcsPanelMod.VcsPanel).toBe('function')
    expect(typeof vcsChangesMod.VcsChangesSection).toBe('function')
    expect(typeof vcsHistoryMod.VcsCommitLogSection).toBe('function')
    expect(typeof vcsHistoryMod.VcsHistorySection).toBe('function')

    expect(typeof diffViewMod.CodeMirrorDiffView).toBe('function')
    expect(diffWidgetsMod.setFocusLineEffect).toBeDefined()
    expect(diffWidgetsMod.hunkFocusLineField).toBeDefined()
    expect(typeof diffWidgetsMod.renderInlineHunkBarDOM).toBe('function')
    expect(typeof diffWidgetsMod.buildUnifiedMergeExtension).toBe('function')
    expect(typeof diffWidgetsMod.isEditableKeyboardTarget).toBe('function')
    expect(typeof diffWidgetsMod.isDiffRootVisible).toBe('function')
    expect(typeof diffAnnotationsMod.createLineGutterCommentClickExtension).toBe('function')
    expect(typeof diffAnnotationsMod.useDiffAnnotations).toBe('function')
    expect(typeof diffPopoverMod.DiffReviewCapsulePopover).toBe('function')
    expect(typeof diffPopoverMod.DiffCommentComposerCard).toBe('function')
    expect(typeof diffPopoverMod.DiffFileCommentsBar).toBe('function')
    expect(typeof diffToolbarMod.DiffToolbarHeader).toBe('function')
    expect(typeof diffFallbackMod.DiffFallbackSurface).toBe('function')
    expect(typeof diffChromeMod.DiffNoticeBanners).toBe('function')
    expect(typeof diffChromeMod.DiffFooterBar).toBe('function')

    // Pure behavioral sanity checks on cmDiffWidgets guards
    expect(diffWidgetsMod.isEditableKeyboardTarget(null)).toBe(false)
    expect(diffWidgetsMod.isDiffRootVisible(null)).toBe(false)
    expect(diffWidgetsMod.buildUnifiedMergeExtension('a\nb\n', false)).toBeDefined()
    expect(diffWidgetsMod.buildUnifiedMergeExtension('a\nb\n', true)).toBeDefined()
  })
})
