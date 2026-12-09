import {
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Text
} from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  WidgetType
} from '@codemirror/view'
import type { DiffBaselineSource, DiffHunk } from '@shared/types'
import { resolveInlineHunkWidgetPlacement } from './workbenchHelpers'

export interface InlineHunkControlsConfig {
  enabled: boolean
  baselineSource?: DiffBaselineSource
  hunks: readonly DiffHunk[]
  activeHunkIndex: number
  busy: boolean
  allowRevert: boolean
  revertDisabledReason: string | null
  canAccept: boolean
  canRevert: boolean
}

export interface InlineHunkWidgetRenderArgs {
  hunk: DiffHunk
  baselineSource?: DiffBaselineSource
  displayIdx: number
  isActive: boolean
  busy: boolean
  allowRevert: boolean
  revertDisabledReason: string | null
  canAccept: boolean
  canRevert: boolean
}

export type InlineHunkWidgetDomRenderer = (
  args: InlineHunkWidgetRenderArgs
) => ReturnType<WidgetType['toDOM']>

export const setInlineHunkControlsEffect = StateEffect.define<InlineHunkControlsConfig>()

class InlineHunkControlsWidget extends WidgetType {
  constructor(
    private readonly args: InlineHunkWidgetRenderArgs,
    private readonly renderDOM: InlineHunkWidgetDomRenderer
  ) {
    super()
  }

  eq(other: InlineHunkControlsWidget): boolean {
    const a = this.args
    const b = other.args
    return (
      a.hunk.id === b.hunk.id &&
      a.hunk.index === b.hunk.index &&
      a.hunk.oldLines === b.hunk.oldLines &&
      a.hunk.newLines === b.hunk.newLines &&
      a.baselineSource === b.baselineSource &&
      a.displayIdx === b.displayIdx &&
      a.isActive === b.isActive &&
      a.busy === b.busy &&
      a.allowRevert === b.allowRevert &&
      a.revertDisabledReason === b.revertDisabledReason &&
      a.canAccept === b.canAccept &&
      a.canRevert === b.canRevert
    )
  }

  toDOM(): ReturnType<WidgetType['toDOM']> {
    return this.renderDOM(this.args)
  }

  ignoreEvent(event: Event): boolean {
    const type = event.type
    return (
      type === 'mousedown' ||
      type === 'mouseup' ||
      type === 'click' ||
      type === 'dblclick' ||
      type === 'pointerdown' ||
      type === 'pointerup'
    )
  }
}

function buildInlineHunkControlsDecorations(
  doc: Text,
  config: InlineHunkControlsConfig,
  renderDOM: InlineHunkWidgetDomRenderer
): DecorationSet {
  if (!config.enabled || config.hunks.length === 0 || (!config.canAccept && !config.canRevert)) {
    return Decoration.none
  }

  const entries = config.hunks.map((hunk, displayIdx) => {
    const placement = resolveInlineHunkWidgetPlacement(
      hunk,
      doc.lines,
      (lineNo) => {
        const line = doc.line(lineNo)
        return { from: line.from, to: line.to }
      },
      doc.length
    )
    return { hunk, displayIdx, placement }
  })

  entries.sort((a, b) => {
    if (a.placement.pos !== b.placement.pos) return a.placement.pos - b.placement.pos
    if (a.placement.side !== b.placement.side) return a.placement.side - b.placement.side
    return a.displayIdx - b.displayIdx
  })

  const builder = new RangeSetBuilder<Decoration>()
  for (const { hunk, displayIdx, placement } of entries) {
    builder.add(
      placement.pos,
      placement.pos,
      Decoration.widget({
        block: true,
        side: placement.side,
        widget: new InlineHunkControlsWidget(
          {
            hunk,
            baselineSource: config.baselineSource,
            displayIdx,
            isActive: config.activeHunkIndex === displayIdx,
            busy: config.busy,
            allowRevert: config.allowRevert,
            revertDisabledReason: config.revertDisabledReason,
            canAccept: config.canAccept,
            canRevert: config.canRevert
          },
          renderDOM
        )
      })
    )
  }

  return builder.finish()
}

export function createInlineHunkControlsExtension(
  initialConfig: InlineHunkControlsConfig,
  renderDOM: InlineHunkWidgetDomRenderer
): StateField<{ config: InlineHunkControlsConfig; decorations: DecorationSet }> {
  return StateField.define<{ config: InlineHunkControlsConfig; decorations: DecorationSet }>({
    create(state) {
      return {
        config: initialConfig,
        decorations: buildInlineHunkControlsDecorations(state.doc, initialConfig, renderDOM)
      }
    },
    update(value, tr) {
      let nextConfig = value.config
      let configChanged = false
      for (const effect of tr.effects) {
        if (effect.is(setInlineHunkControlsEffect)) {
          nextConfig = effect.value
          configChanged = true
        }
      }
      if (!configChanged && !tr.docChanged) {
        return value
      }
      return {
        config: nextConfig,
        decorations: buildInlineHunkControlsDecorations(tr.state.doc, nextConfig, renderDOM)
      }
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
  })
}
