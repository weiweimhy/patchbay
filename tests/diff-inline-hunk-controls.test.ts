import { describe, expect, it } from 'vitest'
import { EditorState, Text } from '@codemirror/state'
import { getChunks, unifiedMergeView } from '@codemirror/merge'
import { computeDiffHunks } from '@core/diff/hunkPatch'
import {
  createInlineHunkControlsExtension,
  setInlineHunkControlsEffect,
  type InlineHunkControlsConfig,
  type InlineHunkWidgetDomRenderer
} from '@renderer/utils/diffInlineHunkControls'
import { resolveInlineHunkWidgetPlacement } from '@renderer/utils/workbenchHelpers'

const stubRenderDOM: InlineHunkWidgetDomRenderer = () =>
  ({}) as ReturnType<InlineHunkWidgetDomRenderer>

describe('Inline per-hunk accept/revert controls in CodeMirrorDiffView', () => {
  it('computes accurate block-widget tail placement below modified, added, and deleted hunks', () => {
    const doc = Text.of(['line1', 'line2', 'line3', 'line4'])
    const getLineBounds = (lineNo: number) => {
      const line = doc.line(lineNo)
      return { from: line.from, to: line.to }
    }

    // Normal modification spanning lines 2..3 -> sits right below line 3 with side 1 (WidgetAfter)
    expect(
      resolveInlineHunkWidgetPlacement(
        { newStart: 2, newLines: 2, oldLines: 1 },
        doc.lines,
        getLineBounds,
        doc.length
      )
    ).toEqual({
      pos: doc.line(3).to,
      side: 1,
      anchorLine: 3
    })

    // Pure insertion at line 1 (1 line) -> sits right below line 1 with side 1
    expect(
      resolveInlineHunkWidgetPlacement(
        { newStart: 1, newLines: 1, oldLines: 0 },
        doc.lines,
        getLineBounds,
        doc.length
      )
    ).toEqual({
      pos: doc.line(1).to,
      side: 1,
      anchorLine: 1
    })

    // Pure deletion in the middle (before line 3) -> side 0 (BlockBefore after cm-deletedChunk's side -1, above line 3)
    expect(
      resolveInlineHunkWidgetPlacement(
        { newStart: 3, newLines: 0, oldLines: 2 },
        doc.lines,
        getLineBounds,
        doc.length
      )
    ).toEqual({
      pos: doc.line(3).from,
      side: 0,
      anchorLine: 3
    })

    // Pure deletion at EOF with no trailing empty line (newStart > doc.lines) -> side 1 at doc.length
    expect(
      resolveInlineHunkWidgetPlacement(
        { newStart: 5, newLines: 0, oldLines: 2 },
        doc.lines,
        getLineBounds,
        doc.length
      )
    ).toEqual({
      pos: doc.length,
      side: 1,
      anchorLine: 4
    })

    // Empty document (entire file deleted) -> side 0 directly below cm-deletedChunk (side -1)
    const emptyDoc = Text.of([''])
    expect(
      resolveInlineHunkWidgetPlacement(
        { newStart: 1, newLines: 0, oldLines: 3 },
        emptyDoc.lines,
        (lineNo) => {
          const line = emptyDoc.line(lineNo)
          return { from: line.from, to: line.to }
        },
        emptyDoc.length
      )
    ).toEqual({
      pos: 0,
      side: 0,
      anchorLine: 1
    })
  })

  it('aligns CM6 inline hunk tail decorations with unifiedMergeView chunk ends and reacts to state updates', () => {
    const baseline = [
      "import { VcsService } from '@core/vcs/VcsService'",
      "import { summarizePendingSessionDiffs } from '@renderer/utils/chatPaneHelpers'",
      '',
      'const a = 1',
      'const b = 2',
      'const deleted1 = true',
      'const deleted2 = true',
      'const c = 3',
      'const d = 4',
      ''
    ].join('\n')

    const disk = [
      "import { VcsService } from '@core/vcs/VcsService'",
      'import {',
      '  classifySessionDiffRefreshTrigger,',
      '  summarizePendingSessionDiffs',
      "} from '@renderer/utils/chatPaneHelpers'",
      '',
      'const a = 1',
      'const b = 20',
      'const c = 3',
      'const d = 4',
      ''
    ].join('\n')

    const hunks = computeDiffHunks(baseline, disk)
    expect(hunks).toHaveLength(2)

    const initialConfig: InlineHunkControlsConfig = {
      enabled: true,
      hunks,
      activeHunkIndex: 0,
      busy: false,
      allowRevert: true,
      revertDisabledReason: null,
      canAccept: true,
      canRevert: true
    }

    const field = createInlineHunkControlsExtension(initialConfig, stubRenderDOM)
    const state = EditorState.create({
      doc: disk,
      extensions: [
        unifiedMergeView({
          original: baseline,
          mergeControls: false,
          highlightChanges: true,
          gutter: true
        }),
        field
      ]
    })

    const mergeChunks = getChunks(state)?.chunks ?? []
    expect(mergeChunks).toHaveLength(2)

    const initialRanges: Array<{ from: number; side: number; block: boolean }> = []
    state.field(field).decorations.between(0, state.doc.length, (from, _to, value) => {
      initialRanges.push({
        from,
        side: value.spec.side,
        block: Boolean(value.spec.block)
      })
    })

    // Each inline tail capsule anchors right after the hunk's last changed line (mergeChunk.endB) with side 1
    expect(initialRanges).toEqual([
      { from: mergeChunks[0].endB, side: 1, block: true },
      { from: mergeChunks[1].endB, side: 1, block: true }
    ])

    // Pure deletion chunk: widget anchors at mergeChunk.fromB with side 0 (right below cm-deletedChunk's side -1)
    const pureDelDisk = [
      "import { VcsService } from '@core/vcs/VcsService'",
      "import { summarizePendingSessionDiffs } from '@renderer/utils/chatPaneHelpers'",
      '',
      'const a = 1',
      'const b = 2',
      'const c = 3',
      'const d = 4',
      ''
    ].join('\n')
    const pureDelHunks = computeDiffHunks(baseline, pureDelDisk)
    expect(pureDelHunks).toHaveLength(1)
    const pureDelField = createInlineHunkControlsExtension(
      { ...initialConfig, hunks: pureDelHunks },
      stubRenderDOM
    )
    const pureDelState = EditorState.create({
      doc: pureDelDisk,
      extensions: [
        unifiedMergeView({
          original: baseline,
          mergeControls: false,
          highlightChanges: true,
          gutter: true
        }),
        pureDelField
      ]
    })
    const pureDelChunks = getChunks(pureDelState)?.chunks ?? []
    expect(pureDelChunks).toHaveLength(1)
    const pureDelRanges: Array<{ from: number; side: number; block: boolean }> = []
    pureDelState
      .field(pureDelField)
      .decorations.between(0, pureDelState.doc.length, (from, _to, value) => {
        pureDelRanges.push({ from, side: value.spec.side, block: Boolean(value.spec.block) })
      })
    expect(pureDelRanges).toEqual([{ from: pureDelChunks[0].fromB, side: 0, block: true }])

    // Disabling (e.g., VCS HEAD/BASE or read-only commit diff) clears all inline hunk bars
    const disabledState = state.update({
      effects: setInlineHunkControlsEffect.of({
        ...initialConfig,
        enabled: false
      })
    }).state
    expect(disabledState.field(field).decorations.size).toBe(0)

    // Re-enabling with a single remaining hunk updates decorations cleanly without errors
    const reducedState = disabledState.update({
      effects: setInlineHunkControlsEffect.of({
        ...initialConfig,
        enabled: true,
        hunks: [hunks[1]],
        activeHunkIndex: 0,
        busy: true,
        allowRevert: false,
        revertDisabledReason: '主机远端安全策略已禁用回撤操作'
      })
    }).state
    expect(reducedState.field(field).decorations.size).toBe(1)

    // Document shrink still rebuilds safely without out-of-range line errors
    const shrunkState = reducedState.update({
      changes: { from: 0, to: reducedState.doc.length, insert: 'short' }
    }).state
    expect(shrunkState.field(field).decorations.size).toBe(1)

    // VCS HEAD/BASE revert-only mode (canAccept: false, canRevert: true) renders inline revert controls
    const vcsRevertOnlyState = state.update({
      effects: setInlineHunkControlsEffect.of({
        ...initialConfig,
        enabled: true,
        baselineSource: 'vcs',
        canAccept: false,
        canRevert: true
      })
    }).state
    expect(vcsRevertOnlyState.field(field).decorations.size).toBe(2)
  })
})
