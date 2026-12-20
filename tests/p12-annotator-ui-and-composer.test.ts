import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { StagedAttachment } from '@shared/types'
import {
  pruneAnnotatedOrigins,
  replaceSingleAttachmentInPlace,
  restoreOriginalAttachmentInPlace,
  type AnnotatedAttachmentOrigin
} from '@renderer/utils/composerHelpers'
import {
  clearAnnotations,
  createAnnotationHistory,
  pushAnnotationOp,
  redoAnnotation,
  undoAnnotation
} from '@renderer/utils/imageAnnotation/annotationHistory'
import {
  clearModalEscapeStack,
  pushModalEscape,
  setModalEscapeTargetForTest,
  type EscapeKeyEventLike
} from '@renderer/utils/modalEscapeStack'
import type { AnnotationOp, AnnotationTool, ViewportMetrics } from '@renderer/utils/imageAnnotation/annotationTypes'

const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

const {
  resolveAnnotatorKeyAction,
  resolveTextOverlayKeyAction,
  commitPendingTextFromRef,
  cancelPendingTextFromRef,
  createAnnotatorWindowKeyDownHandler
} = await vi.importActual<{
  resolveAnnotatorKeyAction: (input: {
    key: string
    ctrlKey: boolean
    metaKey: boolean
    shiftKey: boolean
    altKey: boolean
    isComposing: boolean
    keyCode?: number
    isTextInputOpen: boolean
    isDrawing: boolean
    isDiscardConfirmOpen: boolean
    isDirty: boolean
    isSaving: boolean
    activeTagName?: string
    focusInStage?: boolean
  }) => unknown
  resolveTextOverlayKeyAction: (input: {
    key: string
    shiftKey: boolean
    isComposing: boolean
    keyCode?: number
  }) => 'ignore' | 'cancel' | 'commit' | 'newline'
  commitPendingTextFromRef: (
    deps: {
      pendingTextRef: {
        current: {
          id?: string
          position: { x: number; y: number }
          value: string
          fontSize: number
          color: string
        } | null
      }
      setPendingText: (next: unknown) => void
      pushOp: (op: AnnotationOp) => void
      createId?: () => string
    },
    overrideText?: string
  ) => AnnotationOp | null
  cancelPendingTextFromRef: (
    pendingTextRef: { current: unknown },
    setPendingText: (next: null) => void
  ) => boolean
  createAnnotatorWindowKeyDownHandler: (deps: {
    getState: () => {
      isTextInputOpen: boolean
      isDrawing: boolean
      isDiscardConfirmOpen: boolean
      isDirty: boolean
      isSaving: boolean
      stageElement: EventTarget | null
      canvasElement: EventTarget | null
      spacePressed: boolean
    }
    getActiveElement?: () => { tagName?: string } | EventTarget | null
    onSpacePanStart: () => void
    onCancelText: () => void
    onCancelDraw: () => void
    onDismissDiscardConfirm: () => void
    onPromptDiscard: () => void
    onCloseModal: () => void
    onUndo: () => void
    onRedo: () => void
    onSave: () => void
    onZoomIn: () => void
    onZoomOut: () => void
    onZoomFit: () => void
    onSelectTool: (tool: AnnotationTool) => void
  }) => (e: {
    key: string
    ctrlKey: boolean
    metaKey: boolean
    shiftKey: boolean
    altKey: boolean
    isComposing?: boolean
    keyCode?: number
    defaultPrevented?: boolean
    target?: EventTarget | null
    preventDefault(): void
    stopPropagation(): void
    stopImmediatePropagation?: () => void
  }) => void
}>('../src/renderer/components/annotator/useImageAnnotator')

const { AnnotatorToolbar } = await vi.importActual<{
  AnnotatorToolbar: React.FC<Record<string, unknown>>
}>('../src/renderer/components/annotator/AnnotatorToolbar')

const { AnnotatorTextOverlay } = await vi.importActual<{
  AnnotatorTextOverlay: React.FC<Record<string, unknown>>
}>('../src/renderer/components/annotator/AnnotatorTextOverlay')

const { ImageAnnotatorModal } = await vi.importActual<{
  ImageAnnotatorModal: React.FC<Record<string, unknown>>
}>('../src/renderer/components/annotator/ImageAnnotatorModal')

const { ComposerAttachmentBar } = await vi.importActual<{
  ComposerAttachmentBar: React.FC<Record<string, unknown>>
}>('../src/renderer/components/composer/ComposerAttachmentBar')

const REPO_ROOT = path.resolve(__dirname, '..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n')
}

function makeAttachment(id: string, fileName: string, mimeType = 'image/png', size = 2048): StagedAttachment {
  return {
    id,
    fileName,
    absPath: `C:/Users/demo/AppData/Roaming/patchbay/sessions/s1/tmp/${id}-${fileName}`,
    mimeType,
    size
  }
}

const SAMPLE_ARROW_OP: AnnotationOp = {
  id: 'arrow-1',
  tool: 'arrow',
  color: '#ef4444',
  strokeWidth: 5,
  start: { x: 10, y: 20 },
  end: { x: 120, y: 80 }
}

const SAMPLE_MOSAIC_OP: AnnotationOp = {
  id: 'mosaic-1',
  tool: 'mosaic',
  x: 40,
  y: 40,
  width: 96,
  height: 32,
  blockSize: 16
}

describe('P12.2 ImageAnnotatorModal UI, keyboard isolation, and lossless composer wiring', () => {
  describe('1. Lossless in-place attachment replacement, re-edit, restore, and origin pruning', () => {
    it('replaces a staged attachment in-place while preserving order and recording original + vector ops', () => {
      const a1 = makeAttachment('att-1', 'first.png')
      const a2 = makeAttachment('att-2', 'second.png')
      const a3 = makeAttachment('att-3', 'third.png')
      const annotated2 = makeAttachment('att-2-ann-1', 'second-annotated.png', 'image/png', 4096)

      const filesBySession: Record<string, StagedAttachment[]> = { s1: [a1, a2, a3] }
      const previewUrls: Record<string, string> = {
        'att-1': 'data:image/png;base64,AAA',
        'att-2': 'data:image/png;base64,BBB',
        'att-3': 'data:image/png;base64,CCC'
      }
      const originsById: Record<string, AnnotatedAttachmentOrigin> = {}

      const res = replaceSingleAttachmentInPlace(
        filesBySession,
        previewUrls,
        originsById,
        's1',
        'att-2',
        annotated2,
        'data:image/png;base64,BBB_ANN1',
        [SAMPLE_ARROW_OP]
      )

      expect(res.replaced).toBe(true)
      expect(res.filesBySession['s1']?.map((a) => a.id)).toEqual(['att-1', 'att-2-ann-1', 'att-3'])
      expect(res.previewUrls['att-2-ann-1']).toBe('data:image/png;base64,BBB_ANN1')
      // Old replaced attachment's preview URL is pruned cleanly
      expect(res.previewUrls['att-2']).toBeUndefined()
      expect(res.annotatedOriginById['att-2-ann-1']?.original).toEqual(a2)
      expect(res.annotatedOriginById['att-2-ann-1']?.originalPreviewUrl).toBe(
        'data:image/png;base64,BBB'
      )
      expect(res.annotatedOriginById['att-2-ann-1']?.ops).toEqual([SAMPLE_ARROW_OP])
    })

    it('preserves the true original image across repeated re-edits and restores in-place in one click', () => {
      const orig = makeAttachment('att-orig', 'bug.png')
      const ann1 = makeAttachment('att-ann-1', 'bug-annotated.png')
      const ann2 = makeAttachment('att-ann-2', 'bug-annotated.png')

      const first = replaceSingleAttachmentInPlace(
        { s1: [orig] },
        { 'att-orig': 'data:image/png;base64,ORIG' },
        {},
        's1',
        'att-orig',
        ann1,
        'data:image/png;base64,ANN1',
        [SAMPLE_ARROW_OP]
      )

      const second = replaceSingleAttachmentInPlace(
        first.filesBySession,
        first.previewUrls,
        first.annotatedOriginById,
        's1',
        'att-ann-1',
        ann2,
        'data:image/png;base64,ANN2',
        [SAMPLE_ARROW_OP, SAMPLE_MOSAIC_OP]
      )

      expect(second.replaced).toBe(true)
      expect(second.annotatedOriginById['att-ann-1']).toBeUndefined()
      expect(second.annotatedOriginById['att-ann-2']?.original).toEqual(orig)
      expect(second.annotatedOriginById['att-ann-2']?.originalPreviewUrl).toBe(
        'data:image/png;base64,ORIG'
      )
      expect(second.annotatedOriginById['att-ann-2']?.ops).toHaveLength(2)

      // One-click restore swaps back to original StagedAttachment & original preview without extra IPC
      const restored = restoreOriginalAttachmentInPlace(
        second.filesBySession,
        second.previewUrls,
        second.annotatedOriginById,
        's1',
        'att-ann-2'
      )

      expect(restored.restored).toBe(true)
      expect(restored.restoredAttachment).toEqual(orig)
      expect(restored.filesBySession['s1']).toEqual([orig])
      expect(restored.previewUrls['att-orig']).toBe('data:image/png;base64,ORIG')
      expect(restored.previewUrls['att-ann-2']).toBeUndefined()
      expect(Object.keys(restored.annotatedOriginById)).toHaveLength(0)
    })

    it('returns unchanged state for missing targets and prunes orphan origins on delete/send/session clear', () => {
      const a1 = makeAttachment('att-1', 'a.png')
      const a2 = makeAttachment('att-2', 'b.png')
      const noopReplace = replaceSingleAttachmentInPlace(
        { s1: [a1] },
        { 'att-1': 'data:image/png;base64,A' },
        {},
        's1',
        'missing-id',
        a2,
        'data:image/png;base64,B',
        []
      )
      expect(noopReplace.replaced).toBe(false)

      const origins: Record<string, AnnotatedAttachmentOrigin> = {
        'att-1': {
          original: makeAttachment('raw-1', 'raw-a.png'),
          originalPreviewUrl: 'data:image/png;base64,RAW1',
          ops: [SAMPLE_ARROW_OP]
        },
        'att-2': {
          original: makeAttachment('raw-2', 'raw-b.png'),
          originalPreviewUrl: 'data:image/png;base64,RAW2',
          ops: [SAMPLE_MOSAIC_OP]
        },
        'att-inflight': {
          original: makeAttachment('raw-3', 'raw-c.png'),
          originalPreviewUrl: 'data:image/png;base64,RAW3',
          ops: []
        }
      }

      // att-2 was deleted/sent, att-inflight is protected during send rollback window
      const pruned = pruneAnnotatedOrigins(origins, { s1: [a1] }, new Set(['att-inflight']))
      expect(Object.keys(pruned).sort()).toEqual(['att-1', 'att-inflight'])

      // After send completes and session is cleared, all origins are reclaimed
      const cleared = pruneAnnotatedOrigins(pruned, { s1: [] })
      expect(Object.keys(cleared)).toEqual([])
    })
  })

  describe('2. Layered keyboard isolation & IME composition safety', () => {
    const baseKey = {
      key: '',
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 0,
      isTextInputOpen: false,
      isDrawing: false,
      isDiscardConfirmOpen: false,
      isDirty: false,
      isSaving: false,
      activeTagName: 'DIV',
      focusInStage: true
    }

    it('strictly prioritizes Escape layers without leaking to underlying Lightbox or ChatPane', () => {
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Escape', isTextInputOpen: true })).toEqual({
        type: 'cancel-text'
      })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Escape', isDrawing: true })).toEqual({
        type: 'cancel-draw'
      })
      expect(
        resolveAnnotatorKeyAction({ ...baseKey, key: 'Escape', isDiscardConfirmOpen: true, isDirty: true })
      ).toEqual({
        type: 'dismiss-discard-confirm'
      })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Escape', isDirty: true })).toEqual({
        type: 'prompt-discard'
      })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Escape', isDirty: false })).toEqual({
        type: 'close-modal'
      })
    })

    it('blocks all shortcuts during IME composition or saving, and isolates Undo/Redo/Save/Tools', () => {
      // IME composition guard
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Enter', isComposing: true })).toEqual({
        type: 'noop'
      })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Escape', keyCode: 229 })).toEqual({
        type: 'noop'
      })
      // Busy saving lock
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Escape', isSaving: true })).toEqual({
        type: 'noop'
      })
      expect(
        resolveAnnotatorKeyAction({ ...baseKey, key: 'z', ctrlKey: true, isSaving: true })
      ).toEqual({ type: 'noop' })

      // Undo / Redo / Save
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'z', ctrlKey: true })).toEqual({
        type: 'undo'
      })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'y', ctrlKey: true })).toEqual({
        type: 'redo'
      })
      expect(
        resolveAnnotatorKeyAction({ ...baseKey, key: 'Z', ctrlKey: true, shiftKey: true })
      ).toEqual({ type: 'redo' })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Enter', ctrlKey: true })).toEqual({
        type: 'save'
      })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: 'Enter', focusInStage: true })).toEqual({
        type: 'save'
      })
      expect(
        resolveAnnotatorKeyAction({ ...baseKey, key: 'Enter', focusInStage: false, activeTagName: 'BUTTON' })
      ).toEqual({ type: 'noop' })

      // 1-6 tool switching works outside text input and never hijacks textarea input
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: '6' })).toEqual({
        type: 'select-tool',
        tool: 'mosaic'
      })
      expect(resolveAnnotatorKeyAction({ ...baseKey, key: '6', isTextInputOpen: true })).toEqual({
        type: 'noop'
      })
      expect(
        resolveAnnotatorKeyAction({ ...baseKey, key: 'z', ctrlKey: true, isTextInputOpen: true })
      ).toEqual({ type: 'noop' })
    })

    it('enforces IME-safe Enter/Shift+Enter/Escape rules in AnnotatorTextOverlay', () => {
      expect(
        resolveTextOverlayKeyAction({ key: 'Enter', shiftKey: false, isComposing: true })
      ).toBe('ignore')
      expect(
        resolveTextOverlayKeyAction({ key: 'Enter', shiftKey: false, isComposing: false, keyCode: 229 })
      ).toBe('ignore')
      expect(
        resolveTextOverlayKeyAction({ key: 'Enter', shiftKey: false, isComposing: false })
      ).toBe('commit')
      expect(
        resolveTextOverlayKeyAction({ key: 'Enter', shiftKey: true, isComposing: false })
      ).toBe('newline')
      expect(
        resolveTextOverlayKeyAction({ key: 'Escape', shiftKey: false, isComposing: false })
      ).toBe('cancel')
    })
  })

  describe('3. Static UI rendering for Toolbar, TextOverlay, Modal, and ComposerAttachmentBar', () => {
    it('renders AnnotatorToolbar with all 6 tools, 6 color swatches, 3 sizes, and conditional restore button', () => {
      const noop = () => {}
      const htmlWithRestore = renderToStaticMarkup(
        React.createElement(AnnotatorToolbar, {
          activeTool: 'mosaic',
          activeColor: '#ef4444',
          activeStrokePreset: 'md',
          zoomPercent: 125,
          isFitScale: false,
          canUndo: true,
          canRedo: false,
          hasOps: true,
          hasOriginalToRestore: true,
          saving: false,
          imageReady: true,
          onSelectTool: noop,
          onSelectColor: noop,
          onSelectStrokePreset: noop,
          onUndo: noop,
          onRedo: noop,
          onClearAll: noop,
          onZoomOut: noop,
          onZoomIn: noop,
          onZoomFit: noop,
          onZoomActual: noop,
          onRestoreOriginal: noop,
          onSave: noop,
          onCancel: noop
        })
      )
      expect(htmlWithRestore).toContain('箭头')
      expect(htmlWithRestore).toContain('矩形框')
      expect(htmlWithRestore).toContain('画笔')
      expect(htmlWithRestore).toContain('编号')
      expect(htmlWithRestore).toContain('文字')
      expect(htmlWithRestore).toContain('马赛克')
      expect(htmlWithRestore).toContain('125%')
      expect(htmlWithRestore).toContain('还原原图')
      expect(htmlWithRestore).toContain('保存应用')

      const htmlWithoutRestore = renderToStaticMarkup(
        React.createElement(AnnotatorToolbar, {
          activeTool: 'arrow',
          activeColor: '#ef4444',
          activeStrokePreset: 'sm',
          zoomPercent: 100,
          isFitScale: true,
          canUndo: false,
          canRedo: false,
          hasOps: false,
          hasOriginalToRestore: false,
          saving: false,
          imageReady: true,
          onSelectTool: noop,
          onSelectColor: noop,
          onSelectStrokePreset: noop,
          onUndo: noop,
          onRedo: noop,
          onClearAll: noop,
          onZoomOut: noop,
          onZoomIn: noop,
          onZoomFit: noop,
          onZoomActual: noop,
          onSave: noop,
          onCancel: noop
        })
      )
      expect(htmlWithoutRestore).not.toContain('还原原图')
    })

    it('renders AnnotatorTextOverlay anchored in CSS coordinates and ImageAnnotatorModal with GIF & channel hints', () => {
      const metrics: ViewportMetrics = {
        naturalWidth: 1600,
        naturalHeight: 900,
        fitScale: 0.5,
        effectiveScale: 0.5,
        displayWidth: 800,
        displayHeight: 450,
        clampedDpr: 2,
        backingWidth: 1600,
        backingHeight: 900,
        renderScaleX: 1,
        renderScaleY: 1
      }
      const overlayHtml = renderToStaticMarkup(
        React.createElement(AnnotatorTextOverlay, {
          pendingText: {
            position: { x: 400, y: 200 },
            value: '重点报错',
            fontSize: 24,
            color: '#ef4444'
          },
          viewportMetrics: metrics,
          onChange: () => {},
          onCommit: () => {},
          onCancel: () => {}
        })
      )
      expect(overlayHtml).toContain('annotator-text-overlay')
      expect(overlayHtml).toContain('重点报错')
      expect(overlayHtml).toContain('left:200px')
      expect(overlayHtml).toContain('top:100px')

      const gifRemoteModalHtml = renderToStaticMarkup(
        React.createElement(ImageAnnotatorModal, {
          open: true,
          sessionId: 's1',
          imageSrc: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
          originalFileName: 'demo.gif',
          mimeType: 'image/gif',
          initialOps: [],
          hasOriginalToRestore: false,
          channelModeOverride: 'remote',
          onApply: () => {},
          onClose: () => {}
        })
      )
      expect(gifRemoteModalHtml).toContain('aria-modal="true"')
      expect(gifRemoteModalHtml).toContain('GIF 标注后将导出为静态 PNG')
      expect(gifRemoteModalHtml).toContain('远端上限 10 MB')
    })

    it('shows annotate/restore buttons on raster thumbnails and excludes SVG attachments', () => {
      const pngAtt = makeAttachment('att-png', 'ui.png', 'image/png')
      const annAtt = makeAttachment('att-ann', 'err-annotated.png', 'image/png')
      const svgAtt = makeAttachment('att-svg', 'icon.svg', 'image/svg+xml')

      const html = renderToStaticMarkup(
        React.createElement(ComposerAttachmentBar, {
          attachments: [pngAtt, annAtt, svgAtt],
          previewUrls: {
            'att-png': 'data:image/png;base64,AAA',
            'att-ann': 'data:image/png;base64,BBB',
            'att-svg': 'data:image/svg+xml;base64,CCC'
          },
          stagingCount: 0,
          referencedFiles: [],
          value: '',
          onChange: () => {},
          onRemoveAttachment: () => {},
          onOpenLightbox: () => {},
          annotatedOrigins: {
            'att-ann': {
              original: makeAttachment('att-orig', 'err.png', 'image/png'),
              originalPreviewUrl: 'data:image/png;base64,ORIG',
              ops: [SAMPLE_ARROW_OP]
            }
          },
          onOpenAnnotator: () => {},
          onRestoreOriginalAttachment: () => {}
        })
      )

      expect(html).toContain('aria-label="标注截图 ui.png"')
      expect(html).toContain('aria-label="标注截图 err-annotated.png"')
      expect(html).toContain('aria-label="还原原图 err-annotated.png"')
      expect(html).toContain('composer-attachment-annotated-badge')
      // SVG must never expose an annotate entry
      expect(html).not.toContain('标注截图 icon.svg')
    })
  })

  describe('4. Lazy chunk boundary, lifecycle cleanup, and line-count guardrails', () => {
    it('lazy-loads ImageAnnotatorModal & CSS, revokes ObjectURLs on teardown, and obeys all static hygiene rules', () => {
      const barSrc = readRepoFile('src/renderer/components/composer/ComposerAttachmentBar.tsx')
      expect(barSrc).toContain('React.lazy(')
      expect(barSrc).toContain("import('../annotator/ImageAnnotatorModal')")
      expect(barSrc).toContain('<Suspense fallback={null}>')

      // Annotator CSS must stay lazy with ImageAnnotatorModal, not statically imported in styles.css
      const stylesEntry = readRepoFile('src/renderer/styles.css')
      expect(stylesEntry).not.toContain('ImageAnnotatorModal.css')
      expect(stylesEntry).not.toContain('04b-image-annotator.css')

      const hookSrc = readRepoFile('src/renderer/components/annotator/useImageAnnotator.ts')
      expect(hookSrc).toContain('createManagedObjectUrlPool')
      expect(hookSrc).toContain('revokeAll()')
      expect(hookSrc).toContain('releaseCanvasBitmap')
      expect(hookSrc).toContain('validateAnnotatableImageDimensions')
      expect(hookSrc).toContain('transport.stageImageAttachment')

      const annotatorFiles = [
        'src/renderer/components/annotator/useImageAnnotator.ts',
        'src/renderer/components/annotator/AnnotatorToolbar.tsx',
        'src/renderer/components/annotator/AnnotatorTextOverlay.tsx',
        'src/renderer/components/annotator/ImageAnnotatorModal.tsx',
        'src/renderer/components/composer/ComposerAttachmentBar.tsx'
      ]
      for (const rel of annotatorFiles) {
        const content = readRepoFile(rel)
        expect(content, `${rel} must not use dangerouslySetInnerHTML`).not.toContain(
          'dangerouslySetInnerHTML'
        )
        expect(content, `${rel} must not use array index keys`).not.toMatch(/key=\{(?:idx|index|i)\}/)
        expect(content, `${rel} must not use explicit any`).not.toMatch(/:\s*any\b|\bas\s+any\b/)
        expect(content, `${rel} must not use ts-ignore/ts-expect-error`).not.toMatch(
          /@ts-(?:ignore|expect-error)/
        )
        expect(content, `${rel} must not use console.log`).not.toContain('console.log')
        expect(content, `${rel} must not call selector-less store hooks`).not.toMatch(
          /\buse(Workspace|Chat|ContextMenu|Workbench|Layout|RemoteHost|Handoff)Store\(\s*\)/
        )
      }

      // Hard line-count & hook-count guardrails
      const chatPaneSrc = readRepoFile('src/renderer/components/ChatPane.tsx')
      expect(chatPaneSrc.split('\n').length).toBeLessThanOrEqual(1650)
      const chatPaneHooks =
        chatPaneSrc.match(/\buse(?:State|Ref|Effect|LayoutEffect|Memo|Callback)\b/g) ?? []
      expect(chatPaneHooks.length).toBeLessThanOrEqual(40)

      const composerSrc = readRepoFile('src/renderer/components/PromptComposer.tsx')
      expect(composerSrc.split('\n').length).toBeLessThanOrEqual(1000)
    })
  })

  describe('5. P1 regressions: single-commit text flow, toolbar focus protection, and window-capture shortcuts after blur', () => {
    interface ReactElementLike {
      type: unknown
      props?: {
        children?: unknown
        onMouseDown?: (e: { defaultPrevented: boolean; preventDefault(): void }) => void
        onClick?: () => void
        title?: string
        'aria-label'?: string
      }
    }

    function findButtonElements(
      node: unknown,
      predicate: (props: NonNullable<ReactElementLike['props']>) => boolean,
      acc: ReactElementLike[] = []
    ): ReactElementLike[] {
      if (!node || typeof node !== 'object') return acc
      if (Array.isArray(node)) {
        for (const child of node) findButtonElements(child, predicate, acc)
        return acc
      }
      const el = node as ReactElementLike
      if (el.type === 'button' && el.props && predicate(el.props)) {
        acc.push(el)
      }
      if (el.props && 'children' in el.props) {
        findButtonElements(el.props.children, predicate, acc)
      }
      return acc
    }

    it('P1-1: commits pending text strictly once when canvas pointerdown synchronously focuses stage and triggers textarea onBlur', () => {
      let history = createAnnotationHistory()
      const pendingTextRef: {
        current: {
          id?: string
          position: { x: number; y: number }
          value: string
          fontSize: number
          color: string
        } | null
      } = {
        current: {
          id: 'txt-session-1',
          position: { x: 120, y: 80 },
          value: '报错位置',
          fontSize: 24,
          color: '#ef4444'
        }
      }
      let committedCount = 0
      const setPendingText = vi.fn((next: typeof pendingTextRef.current) => {
        pendingTextRef.current = next
      })
      const commit = (overrideText?: string) =>
        commitPendingTextFromRef(
          {
            pendingTextRef,
            setPendingText: (next) => setPendingText(next as typeof pendingTextRef.current),
            pushOp: (op) => {
              history = pushAnnotationOp(history, op)
            },
            createId: () => `text-op-${++committedCount}`
          },
          overrideText
        )

      // Simulate browser behavior: stageRef.current.focus() synchronously fires textarea.onBlur
      // inside the same pointerdown tick before the pointerdown handler continues.
      const simulateTextareaBlur = () => {
        commit('报错位置')
      }
      const fakeStageFocus = () => {
        simulateTextareaBlur()
      }

      // Click canvas at (x2, y2) with text tool active:
      fakeStageFocus()
      // Same-tick pointerdown continues (even if stale closure attempted a second commit)
      const secondAttempt = commit()
      expect(secondAttempt).toBeNull()

      // Open new text box at (x2, y2)
      setPendingText({
        id: 'txt-session-2',
        position: { x: 360, y: 240 },
        value: '',
        fontSize: 24,
        color: '#ef4444'
      })

      // Strictly 1 op pushed, and a single Ctrl+Z removes it completely
      expect(history.present).toHaveLength(1)
      expect(history.present[0]).toMatchObject({
        tool: 'text',
        text: '报错位置',
        position: { x: 120, y: 80 },
        color: '#ef4444'
      })
      const afterSingleUndo = undoAnnotation(history)
      expect(afterSingleUndo.present).toHaveLength(0)
    })

    it('P1-1: prevents toolbar color swatches, cancel, and clear buttons from blurring active text overlay (live recolor & cancel without commit)', () => {
      let history = createAnnotationHistory()
      let activeColor = '#ef4444'
      let discardConfirmOpen = false
      let modalClosed = false
      const pendingTextRef: {
        current: {
          id?: string
          position: { x: number; y: number }
          value: string
          fontSize: number
          color: string
        } | null
      } = {
        current: {
          id: 'txt-live',
          position: { x: 200, y: 150 },
          value: '待改色文字',
          fontSize: 24,
          color: '#ef4444'
        }
      }

      const commit = (overrideText?: string) =>
        commitPendingTextFromRef(
          {
            pendingTextRef,
            setPendingText: (next) => {
              pendingTextRef.current = next as typeof pendingTextRef.current
            },
            pushOp: (op) => {
              history = pushAnnotationOp(history, op)
            }
          },
          overrideText
        )

      const cancel = () => cancelPendingTextFromRef(pendingTextRef, () => {
        pendingTextRef.current = null
      })

      const requestClose = () => {
        if (pendingTextRef.current) {
          cancel()
          return
        }
        if (history.present.length > 0) {
          discardConfirmOpen = true
          return
        }
        modalClosed = true
      }

      const noop = () => {}
      const tree = AnnotatorToolbar({
        activeTool: 'text',
        activeColor,
        activeStrokePreset: 'md',
        zoomPercent: 100,
        isFitScale: true,
        canUndo: false,
        canRedo: false,
        hasOps: true,
        hasOriginalToRestore: false,
        saving: false,
        imageReady: true,
        onSelectTool: noop,
        onSelectColor: (nextColor: string) => {
          activeColor = nextColor
          if (pendingTextRef.current) {
            pendingTextRef.current = { ...pendingTextRef.current, color: nextColor }
          }
        },
        onSelectStrokePreset: noop,
        onUndo: noop,
        onRedo: noop,
        onClearAll: () => {
          cancel()
          history = clearAnnotations(history)
        },
        onZoomOut: noop,
        onZoomIn: noop,
        onZoomFit: noop,
        onZoomActual: noop,
        onSave: noop,
        onCancel: requestClose
      })

      // 1. Clicking sky-blue color swatch while typing must NOT blur textarea or lose text
      const skySwatch = findButtonElements(tree, (p) => p['aria-label'] === '选择颜色：天蓝')[0]
      expect(skySwatch).toBeDefined()
      const swatchMouseDown = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        }
      }
      skySwatch!.props!.onMouseDown?.(swatchMouseDown)
      expect(swatchMouseDown.defaultPrevented).toBe(true)
      // Browser only blurs active textarea when mousedown is NOT defaultPrevented
      if (!swatchMouseDown.defaultPrevented) {
        commit(pendingTextRef.current?.value)
      }
      skySwatch!.props!.onClick?.()

      expect(history.present).toHaveLength(0)
      expect(pendingTextRef.current).toMatchObject({
        value: '待改色文字',
        color: '#38bdf8'
      })
      expect(activeColor).toBe('#38bdf8')

      // 2. Clicking toolbar "取消" while typing must NOT blur-commit into history or open discard confirm
      const cancelBtn = findButtonElements(tree, (p) => p.title === '取消 (Esc)')[0]
      expect(cancelBtn).toBeDefined()
      const cancelMouseDown = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        }
      }
      cancelBtn!.props!.onMouseDown?.(cancelMouseDown)
      expect(cancelMouseDown.defaultPrevented).toBe(true)
      if (!cancelMouseDown.defaultPrevented) {
        commit(pendingTextRef.current?.value)
      }
      cancelBtn!.props!.onClick?.()

      expect(pendingTextRef.current).toBeNull()
      expect(history.present).toHaveLength(0)
      expect(discardConfirmOpen).toBe(false)
      expect(modalClosed).toBe(false)
      // Even a belated blur callback after cancel stays strictly idempotent (never commits)
      expect(commit('待改色文字')).toBeNull()
      expect(history.present).toHaveLength(0)

      // 3. Clear-all button also prevents premature mousedown focus stealing
      const clearBtn = findButtonElements(tree, (p) => p['aria-label'] === '清空全部标注')[0]
      expect(clearBtn).toBeDefined()
      const clearMouseDown = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        }
      }
      clearBtn!.props!.onMouseDown?.(clearMouseDown)
      expect(clearMouseDown.defaultPrevented).toBe(true)
    })

    it('P1-2: window-capture shortcuts restore cleared annotations via Ctrl+Z after focus drops to document.body and never leak to underlying Lightbox/Chat', () => {
      // Simulate browser window event bus with capture phase + bubble phase (modalEscapeStack & Chat/Lightbox)
      type SyntheticKeyEvent = EscapeKeyEventLike & {
        ctrlKey: boolean
        metaKey: boolean
        shiftKey: boolean
        altKey: boolean
        keyCode?: number
        target?: EventTarget | null
        stopImmediatePropagation(): void
      }
      const captureListeners: Array<(e: SyntheticKeyEvent) => void> = []
      const bubbleListeners: Array<(e: SyntheticKeyEvent) => void> = []

      const fakeWindow = {
        addEventListener(_type: 'keydown', fn: (e: EscapeKeyEventLike) => void, capture?: boolean) {
          if (capture) {
            captureListeners.push(fn as (e: SyntheticKeyEvent) => void)
          } else {
            bubbleListeners.push(fn as (e: SyntheticKeyEvent) => void)
          }
        },
        removeEventListener(_type: 'keydown', fn: (e: EscapeKeyEventLike) => void, capture?: boolean) {
          const list = capture ? captureListeners : bubbleListeners
          const idx = list.indexOf(fn as (e: SyntheticKeyEvent) => void)
          if (idx !== -1) list.splice(idx, 1)
        }
      }

      const dispatchWindowKeyDown = (init: {
        key: string
        ctrlKey?: boolean
        metaKey?: boolean
        shiftKey?: boolean
        altKey?: boolean
        isComposing?: boolean
        keyCode?: number
        target?: EventTarget | null
      }) => {
        let stopped = false
        let immediateStopped = false
        const ev: SyntheticKeyEvent = {
          key: init.key,
          ctrlKey: Boolean(init.ctrlKey),
          metaKey: Boolean(init.metaKey),
          shiftKey: Boolean(init.shiftKey),
          altKey: Boolean(init.altKey),
          isComposing: Boolean(init.isComposing),
          keyCode: init.keyCode ?? 0,
          defaultPrevented: false,
          target: init.target ?? null,
          preventDefault() {
            this.defaultPrevented = true
          },
          stopPropagation() {
            stopped = true
          },
          stopImmediatePropagation() {
            stopped = true
            immediateStopped = true
          }
        }

        for (const fn of [...captureListeners]) {
          fn(ev)
          if (immediateStopped) break
        }
        // Target phase on AnnotatorTextOverlay <textarea>: mirrors AnnotatorTextOverlay.handleKeyDown
        // which isolates IME Escape (keyCode 229) from bubbling up to window-level modalEscapeStack.
        if (!stopped && init.target === (textAreaEl as unknown as EventTarget)) {
          const textAction = resolveTextOverlayKeyAction({
            key: ev.key,
            shiftKey: ev.shiftKey,
            isComposing: Boolean(ev.isComposing),
            keyCode: ev.keyCode
          })
          if (textAction === 'cancel') {
            ev.preventDefault()
            ev.stopPropagation()
            isTextInputOpen = false
          } else if (ev.key === 'Escape') {
            ev.stopPropagation()
          }
        }
        if (!stopped) {
          for (const fn of [...bubbleListeners]) {
            fn(ev)
            if (immediateStopped) break
          }
        }
        return { event: ev, stopped }
      }

      let history = pushAnnotationOp(
        pushAnnotationOp(createAnnotationHistory(), SAMPLE_ARROW_OP),
        SAMPLE_MOSAIC_OP
      )
      let activeTool: AnnotationTool = 'arrow'
      let isTextInputOpen = false
      let isSaving = false
      let isDiscardConfirmOpen = false
      const bodyEl = { tagName: 'BODY' }
      const modalCardEl = { tagName: 'DIV' }
      const textAreaEl = {
        tagName: 'TEXTAREA',
        classList: { contains: (cls: string) => cls === 'annotator-text-input' },
        closest: (sel: string) => (sel === '.annotator-text-overlay' ? {} : null)
      }
      let activeElement: { tagName?: string } | EventTarget | null = bodyEl

      const onSave = vi.fn()
      const onCloseModal = vi.fn()
      const onLightboxClose = vi.fn()
      const onChatBubbleKeyDown = vi.fn()

      const annotatorCaptureHandler = createAnnotatorWindowKeyDownHandler({
        getState: () => ({
          isTextInputOpen,
          isDrawing: false,
          isDiscardConfirmOpen,
          isDirty: history.present.length > 0,
          isSaving,
          stageElement: null,
          canvasElement: null,
          spacePressed: false
        }),
        getActiveElement: () => activeElement,
        onSpacePanStart: vi.fn(),
        onCancelText: () => {
          isTextInputOpen = false
        },
        onCancelDraw: vi.fn(),
        onDismissDiscardConfirm: () => {
          isDiscardConfirmOpen = false
        },
        onPromptDiscard: () => {
          isDiscardConfirmOpen = true
        },
        onCloseModal,
        onUndo: () => {
          history = undoAnnotation(history)
        },
        onRedo: () => {
          history = redoAnnotation(history)
        },
        onSave,
        onZoomIn: vi.fn(),
        onZoomOut: vi.fn(),
        onZoomFit: vi.fn(),
        onSelectTool: (t) => {
          activeTool = t
        }
      })

      clearModalEscapeStack()
      setModalEscapeTargetForTest(fakeWindow)
      const popLightbox = pushModalEscape(onLightboxClose)
      const popAnnotatorShell = pushModalEscape(onCloseModal)
      fakeWindow.addEventListener('keydown', onChatBubbleKeyDown as unknown as (e: EscapeKeyEventLike) => void, false)
      fakeWindow.addEventListener(
        'keydown',
        annotatorCaptureHandler as unknown as (e: EscapeKeyEventLike) => void,
        true
      )

      try {
        // 1. User clicks "清空全部" -> button becomes disabled -> Chromium resets focus to document.body
        history = clearAnnotations(history)
        activeElement = bodyEl
        expect(history.present).toHaveLength(0)

        // Pressing Ctrl+Z while focus is on document.body restores all cleared annotations & blocks bubbling
        const undoRes = dispatchWindowKeyDown({ key: 'z', ctrlKey: true, target: bodyEl as unknown as EventTarget })
        expect(undoRes.event.defaultPrevented).toBe(true)
        expect(undoRes.stopped).toBe(true)
        expect(history.present).toHaveLength(2)
        expect(onChatBubbleKeyDown).not.toHaveBeenCalled()

        // 2. Focus on .modal-card (e.g. clicking statusbar / backdrop): Ctrl+Y, 1-6, Ctrl+Enter all work without leaking
        activeElement = modalCardEl
        const redoRes = dispatchWindowKeyDown({ key: 'y', ctrlKey: true, target: modalCardEl as unknown as EventTarget })
        expect(redoRes.stopped).toBe(true)
        expect(history.present).toHaveLength(0)

        const undoAgainRes = dispatchWindowKeyDown({ key: 'z', ctrlKey: true, target: modalCardEl as unknown as EventTarget })
        expect(undoAgainRes.stopped).toBe(true)
        expect(history.present).toHaveLength(2)

        const toolRes = dispatchWindowKeyDown({ key: '6', target: modalCardEl as unknown as EventTarget })
        expect(toolRes.stopped).toBe(true)
        expect(activeTool).toBe('mosaic')

        const saveRes = dispatchWindowKeyDown({ key: 'Enter', ctrlKey: true, target: modalCardEl as unknown as EventTarget })
        expect(saveRes.stopped).toBe(true)
        expect(onSave).toHaveBeenCalledTimes(1)
        expect(onChatBubbleKeyDown).not.toHaveBeenCalled()

        // 3. Escape while dirty prompts discard banner once and NEVER triggers modalEscapeStack / Lightbox
        const escDirtyRes = dispatchWindowKeyDown({ key: 'Escape', target: bodyEl as unknown as EventTarget })
        expect(escDirtyRes.stopped).toBe(true)
        expect(isDiscardConfirmOpen).toBe(true)
        expect(onCloseModal).not.toHaveBeenCalled()
        expect(onLightboxClose).not.toHaveBeenCalled()

        // Escape dismisses discard banner
        dispatchWindowKeyDown({ key: 'Escape', target: bodyEl as unknown as EventTarget })
        expect(isDiscardConfirmOpen).toBe(false)
        expect(onCloseModal).not.toHaveBeenCalled()
        expect(onLightboxClose).not.toHaveBeenCalled()

        // 4. While text overlay textarea is active or IME composing, capture listener strictly yields
        isTextInputOpen = true
        activeElement = textAreaEl
        const textToolKey = dispatchWindowKeyDown({
          key: '1',
          target: textAreaEl as unknown as EventTarget
        })
        expect(textToolKey.event.defaultPrevented).toBe(false)
        expect(activeTool).toBe('mosaic')

        const textUndoKey = dispatchWindowKeyDown({
          key: 'z',
          ctrlKey: true,
          target: textAreaEl as unknown as EventTarget
        })
        expect(textUndoKey.event.defaultPrevented).toBe(false)
        expect(history.present).toHaveLength(2)

        const imeKey = dispatchWindowKeyDown({
          key: 'z',
          ctrlKey: true,
          isComposing: true,
          target: bodyEl as unknown as EventTarget
        })
        expect(imeKey.event.defaultPrevented).toBe(false)
        const ime229Key = dispatchWindowKeyDown({
          key: 'Escape',
          keyCode: 229,
          target: textAreaEl as unknown as EventTarget
        })
        expect(ime229Key.event.defaultPrevented).toBe(false)
        expect(isTextInputOpen).toBe(true)
        expect(onCloseModal).not.toHaveBeenCalled()
        expect(onLightboxClose).not.toHaveBeenCalled()

        // 5. While saving, Escape is swallowed without closing modal or Lightbox
        isTextInputOpen = false
        isSaving = true
        activeElement = bodyEl
        const escSavingRes = dispatchWindowKeyDown({ key: 'Escape', target: bodyEl as unknown as EventTarget })
        expect(escSavingRes.stopped).toBe(true)
        expect(onCloseModal).not.toHaveBeenCalled()
        expect(onLightboxClose).not.toHaveBeenCalled()

        // 6. Clean modal Escape closes ONLY annotator modal, keeping Lightbox intact
        isSaving = false
        history = createAnnotationHistory()
        const escCleanRes = dispatchWindowKeyDown({ key: 'Escape', target: bodyEl as unknown as EventTarget })
        expect(escCleanRes.stopped).toBe(true)
        expect(onCloseModal).toHaveBeenCalledTimes(1)
        expect(onLightboxClose).not.toHaveBeenCalled()
      } finally {
        fakeWindow.removeEventListener(
          'keydown',
          annotatorCaptureHandler as unknown as (e: EscapeKeyEventLike) => void,
          true
        )
        fakeWindow.removeEventListener(
          'keydown',
          onChatBubbleKeyDown as unknown as (e: EscapeKeyEventLike) => void,
          false
        )
        popAnnotatorShell()
        popLightbox()
        clearModalEscapeStack()
        setModalEscapeTargetForTest(null)
      }

      // Source wiring verification: capture listener on window while open, not restricted to .annotator-modal-shell
      const hookSrc = readRepoFile('src/renderer/components/annotator/useImageAnnotator.ts')
      expect(hookSrc).toContain("window.addEventListener('keydown', onWindowKeyDown, true)")
      expect(hookSrc).toContain("window.removeEventListener('keydown', onWindowKeyDown, true)")
      expect(hookSrc).toContain('pendingTextRef')

      const modalSrc = readRepoFile('src/renderer/components/annotator/ImageAnnotatorModal.tsx')
      expect(modalSrc).not.toContain('onKeyDown={annotator.handleModalKeyDown}')
    })
  })
})
