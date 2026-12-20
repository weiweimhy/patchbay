import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { StagedAttachment } from '@shared/types'
import {
  pruneAnnotatedOrigins,
  replaceSingleAttachmentInPlace,
  restoreOriginalAttachmentInPlace,
  type AnnotatedAttachmentOrigin
} from '@renderer/utils/composerHelpers'
import {
  clearModalEscapeStack,
  getModalEscapeStackSize,
  pushModalEscape,
  setModalEscapeTargetForTest,
  type EscapeKeyEventLike
} from '@renderer/utils/modalEscapeStack'
import {
  AnnotationEngineError,
  LOCAL_EXPORT_MAX_BYTES,
  MAX_ANNOTATE_DIMENSION,
  MAX_ANNOTATE_PIXELS,
  MAX_ANNOTATION_HISTORY,
  MAX_PEN_POINTS,
  MAX_VIEWPORT_CANVAS_SIDE,
  REMOTE_EXPORT_MAX_BYTES,
  type AnnotationOp
} from '../src/renderer/utils/imageAnnotation/annotationTypes'
import {
  appendPenPoint,
  buildAnnotatedFileName,
  clientPointToImagePoint,
  computeViewportMetrics,
  getNextCalloutNumber,
  imagePointToClientPoint,
  validateAnnotatableImageDimensions
} from '../src/renderer/utils/imageAnnotation/annotationGeometry'
import {
  canRedoAnnotation,
  canUndoAnnotation,
  clearAnnotations,
  createAnnotationHistory,
  isAnnotationDirty,
  pushAnnotationOp,
  redoAnnotation,
  undoAnnotation
} from '../src/renderer/utils/imageAnnotation/annotationHistory'
import {
  bytesToBase64,
  createManagedObjectUrlPool,
  exportAnnotatedImage,
  extractCleanImagePixels,
  renderAnnotationScene,
  resolveExportByteLimit,
  type CanvasBlobLike,
  type CanvasElementLike,
  type CanvasRenderingContext2DLike,
  type PixelBufferLike
} from '../src/renderer/utils/imageAnnotation/annotationCanvasRenderer'

const { resolveAnnotatorKeyAction, resolveTextOverlayKeyAction } = await vi.importActual<{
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
  }) => { readonly type: string; readonly tool?: string }
  resolveTextOverlayKeyAction: (input: {
    key: string
    shiftKey: boolean
    isComposing: boolean
    keyCode?: number
  }) => 'ignore' | 'cancel' | 'commit' | 'newline'
}>('../src/renderer/components/annotator/useImageAnnotator')

const REPO_ROOT = path.resolve(__dirname, '..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n')
}

function collectFilesRecursive(dirAbs: string, exts: readonly string[]): string[] {
  if (!fs.existsSync(dirAbs)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, exts))
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

function makeAttachment(
  id: string,
  sessionId: string,
  fileName: string,
  mimeType = 'image/png',
  size = 4096
): StagedAttachment {
  return {
    id,
    fileName,
    absPath: `C:/Users/demo/AppData/Roaming/patchbay/sessions/${sessionId}/tmp/${id}-${fileName}`,
    mimeType,
    size
  }
}

function createSyntheticCanvas(options: {
  pixelBuffer?: PixelBufferLike
  taintOnGetImageData?: boolean
  taintOnEncode?: boolean
  sizeForMime?: (mimeType: string, quality?: number) => number
}): {
  canvas: CanvasElementLike
  ctx: CanvasRenderingContext2DLike
  encodeAttempts: Array<{ mimeType: string; quality?: number }>
  fillRectBackgrounds: Array<string | object>
} {
  const encodeAttempts: Array<{ mimeType: string; quality?: number }> = []
  const fillRectBackgrounds: Array<string | object> = []

  const ctx: CanvasRenderingContext2DLike = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '16px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalAlpha: 1,
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    drawImage() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arc() {},
    fillRect(_x, _y, _w, _h) {
      fillRectBackgrounds.push(this.fillStyle)
    },
    strokeRect() {},
    fill() {},
    stroke() {},
    fillText() {},
    strokeText() {},
    measureText(text) {
      return { width: text.length * 12 }
    },
    getImageData(_sx, _sy, sw, sh) {
      if (options.taintOnGetImageData) {
        const err = new Error('The canvas has been tainted by cross-origin data.')
        err.name = 'SecurityError'
        throw err
      }
      if (options.pixelBuffer) return options.pixelBuffer
      return {
        width: sw,
        height: sh,
        data: new Uint8ClampedArray(sw * sh * 4)
      }
    }
  }

  const canvas: CanvasElementLike = {
    width: 0,
    height: 0,
    getContext(contextId) {
      return contextId === '2d' ? ctx : null
    },
    toDataURL(type = 'image/png', quality) {
      encodeAttempts.push({ mimeType: type, quality })
      if (options.taintOnEncode) {
        const err = new Error('Tainted canvases may not be exported.')
        err.name = 'SecurityError'
        throw err
      }
      return `data:${type};base64,${bytesToBase64(new Uint8Array([1, 2, 3, 4]))}`
    },
    toBlob(callback, type = 'image/png', quality) {
      encodeAttempts.push({ mimeType: type, quality })
      if (options.taintOnEncode) {
        const err = new Error('Tainted canvases may not be exported.')
        err.name = 'SecurityError'
        throw err
      }
      const reportedSize = options.sizeForMime ? options.sizeForMime(type, quality) : 1024
      const smallSample = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const blob: CanvasBlobLike = {
        size: reportedSize,
        type,
        arrayBuffer: async () => smallSample.slice().buffer
      }
      callback(blob)
    }
  }

  return { canvas, ctx, encodeAttempts, fillRectBackgrounds }
}

describe('P12.3 Boundary Hardening, Isolation, Memory Zero-Leak & Closure Guardrails', () => {
  describe('1. High-frequency drawing stress, Undo/Redo/Clear cycles, and multi-image isolation', () => {
    it('handles 250 mixed operations, 4,500-point pen cap, undo/redo/clear cycles, and deterministic replay', () => {
      let state = createAnnotationHistory()
      let longPenPoints: readonly { x: number; y: number }[] = []
      for (let i = 0; i < 4500; i += 1) {
        longPenPoints = appendPenPoint(longPenPoints, { x: i * 2, y: (i % 17) * 3 }, 1)
      }
      expect(longPenPoints).toHaveLength(MAX_PEN_POINTS)

      for (let i = 0; i < 250; i += 1) {
        const mod = i % 6
        let op: AnnotationOp
        if (mod === 0) {
          op = {
            id: `arrow-${i}`,
            tool: 'arrow',
            color: '#ef4444',
            strokeWidth: 5,
            start: { x: 10 + i, y: 20 },
            end: { x: 120 + i, y: 90 }
          }
        } else if (mod === 1) {
          op = {
            id: `rect-${i}`,
            tool: 'rect',
            color: '#38bdf8',
            strokeWidth: 4,
            x: 15,
            y: 25,
            width: 80,
            height: 40
          }
        } else if (mod === 2) {
          op = {
            id: `pen-${i}`,
            tool: 'pen',
            color: '#22c55e',
            strokeWidth: 3,
            points: i === 2 ? longPenPoints : [{ x: 1, y: 1 }, { x: 12, y: 14 }, { x: 24, y: 10 }]
          }
        } else if (mod === 3) {
          op = {
            id: `num-${i}`,
            tool: 'number',
            color: '#f59e0b',
            index: getNextCalloutNumber(state.present),
            center: { x: 40 + (i % 50), y: 50 },
            radius: 16
          }
        } else if (mod === 4) {
          op = {
            id: `txt-${i}`,
            tool: 'text',
            color: '#ffffff',
            position: { x: 20, y: 20 },
            fontSize: 22,
            text: `步骤 ${i}\n中文说明与 Token 异常`
          }
        } else {
          op = {
            id: `mos-${i}`,
            tool: 'mosaic',
            x: 0,
            y: 0,
            width: 32,
            height: 16,
            blockSize: 8
          }
        }
        state = pushAnnotationOp(state, op)
      }

      expect(state.present).toHaveLength(250)
      expect(state.past).toHaveLength(MAX_ANNOTATION_HISTORY)
      expect(isAnnotationDirty(state)).toBe(true)

      // Numbered callout count matches floor((250 + 2) / 6) = 42
      expect(getNextCalloutNumber(state.present)).toBe(43)

      // Undo 10 steps -> redo 4 steps -> clear all -> undo clear -> verify full recovery
      let cursor = state
      for (let i = 0; i < 10; i += 1) {
        cursor = undoAnnotation(cursor)
      }
      expect(cursor.present).toHaveLength(240)
      for (let i = 0; i < 4; i += 1) {
        cursor = redoAnnotation(cursor)
      }
      expect(cursor.present).toHaveLength(244)

      const cleared = clearAnnotations(cursor)
      expect(cleared.present).toHaveLength(0)
      expect(getNextCalloutNumber(cleared.present)).toBe(1)
      expect(canUndoAnnotation(cleared)).toBe(true)
      expect(canRedoAnnotation(cleared)).toBe(false)

      const recovered = undoAnnotation(cleared)
      expect(recovered.present).toHaveLength(244)

      // Replay the entire 244-op scene cleanly on a synthetic Canvas 2D context
      const pixels: PixelBufferLike = {
        width: 40,
        height: 40,
        data: new Uint8ClampedArray(40 * 40 * 4).fill(180)
      }
      const mock = createSyntheticCanvas({ pixelBuffer: pixels })
      expect(() =>
        renderAnnotationScene({
          ctx: mock.ctx,
          image: { synthetic: true },
          naturalWidth: 1920,
          naturalHeight: 1080,
          backingWidth: 1920,
          backingHeight: 1080,
          ops: recovered.present,
          cleanSourcePixels: pixels
        })
      ).not.toThrow()
    })

    it('isolates multiple staged attachments across sessions during re-edits, independent restores, and pruning', () => {
      const a1 = makeAttachment('a1', 'sess-A', '屏幕截图1.png')
      const a2 = makeAttachment('a2', 'sess-A', '屏幕截图2.png')
      const a3 = makeAttachment('a3', 'sess-A', '屏幕截图3.png')
      const b1 = makeAttachment('b1', 'sess-B', '远程日志.png')

      const opArrow: AnnotationOp = {
        id: 'op-1',
        tool: 'arrow',
        color: '#ef4444',
        strokeWidth: 5,
        start: { x: 10, y: 10 },
        end: { x: 100, y: 100 }
      }
      const opMosaic: AnnotationOp = {
        id: 'op-2',
        tool: 'mosaic',
        x: 20,
        y: 20,
        width: 60,
        height: 30,
        blockSize: 12
      }
      const opNum: AnnotationOp = {
        id: 'op-3',
        tool: 'number',
        color: '#38bdf8',
        index: 1,
        center: { x: 50, y: 50 },
        radius: 16
      }

      let filesBySession: Record<string, StagedAttachment[]> = {
        'sess-A': [a1, a2, a3],
        'sess-B': [b1]
      }
      let previewUrls: Record<string, string> = {
        a1: 'data:image/png;base64,A1',
        a2: 'data:image/png;base64,A2',
        a3: 'data:image/png;base64,A3',
        b1: 'data:image/png;base64,B1'
      }
      let origins: Record<string, AnnotatedAttachmentOrigin> = {}

      // Annotate A2 twice, A3 once, B1 once
      const a2v1 = makeAttachment('a2-v1', 'sess-A', buildAnnotatedFileName(a2.fileName, 'png'))
      const step1 = replaceSingleAttachmentInPlace(
        filesBySession,
        previewUrls,
        origins,
        'sess-A',
        'a2',
        a2v1,
        'data:image/png;base64,A2_V1',
        [opArrow]
      )
      const a2v2 = makeAttachment('a2-v2', 'sess-A', buildAnnotatedFileName(a2v1.fileName, 'png'))
      const step2 = replaceSingleAttachmentInPlace(
        step1.filesBySession,
        step1.previewUrls,
        step1.annotatedOriginById,
        'sess-A',
        'a2-v1',
        a2v2,
        'data:image/png;base64,A2_V2',
        [opArrow, opMosaic]
      )
      const a3v1 = makeAttachment('a3-v1', 'sess-A', buildAnnotatedFileName(a3.fileName, 'png'))
      const step3 = replaceSingleAttachmentInPlace(
        step2.filesBySession,
        step2.previewUrls,
        step2.annotatedOriginById,
        'sess-A',
        'a3',
        a3v1,
        'data:image/png;base64,A3_V1',
        [opNum]
      )
      const b1v1 = makeAttachment('b1-v1', 'sess-B', buildAnnotatedFileName(b1.fileName, 'jpg'), 'image/jpeg')
      const step4 = replaceSingleAttachmentInPlace(
        step3.filesBySession,
        step3.previewUrls,
        step3.annotatedOriginById,
        'sess-B',
        'b1',
        b1v1,
        'data:image/jpeg;base64,B1_V1',
        [opMosaic]
      )

      filesBySession = step4.filesBySession
      previewUrls = step4.previewUrls
      origins = step4.annotatedOriginById

      // Verify order, filename non-stacking, and true original retention
      expect(filesBySession['sess-A']?.map((a) => a.id)).toEqual(['a1', 'a2-v2', 'a3-v1'])
      expect(a2v2.fileName).toBe('屏幕截图2-annotated.png')
      expect(origins['a2-v2']?.original).toEqual(a2)
      expect(origins['a2-v2']?.originalPreviewUrl).toBe('data:image/png;base64,A2')
      expect(origins['a2-v2']?.ops).toEqual([opArrow, opMosaic])
      expect(origins['a3-v1']?.original).toEqual(a3)
      expect(origins['b1-v1']?.original).toEqual(b1)

      // Restore ONLY A2 -> A3 and B1 remain completely untouched
      const afterRestoreA2 = restoreOriginalAttachmentInPlace(
        filesBySession,
        previewUrls,
        origins,
        'sess-A',
        'a2-v2'
      )
      expect(afterRestoreA2.restored).toBe(true)
      expect(afterRestoreA2.filesBySession['sess-A']?.map((a) => a.id)).toEqual(['a1', 'a2', 'a3-v1'])
      expect(afterRestoreA2.previewUrls['a2']).toBe('data:image/png;base64,A2')
      expect(afterRestoreA2.previewUrls['a2-v2']).toBeUndefined()
      expect(afterRestoreA2.annotatedOriginById['a2-v2']).toBeUndefined()
      expect(afterRestoreA2.annotatedOriginById['a3-v1']?.original).toEqual(a3)
      expect(afterRestoreA2.annotatedOriginById['b1-v1']?.original).toEqual(b1)

      // Clear session A (e.g. after send) -> prunes A3's origin while preserving session B's origin
      const afterClearA = pruneAnnotatedOrigins(afterRestoreA2.annotatedOriginById, {
        'sess-A': [],
        'sess-B': [b1v1]
      })
      expect(Object.keys(afterClearA)).toEqual(['b1-v1'])
      expect(afterClearA['b1-v1']?.original).toEqual(b1)
    })
  })

  describe('2. HiDPI precision, anti-OOM guards, remote 10 MB vs local 20 MB export, & ObjectURL zero-leak', () => {
    it('maintains < 1e-6 coordinate precision across Windows DPI scales and caps HiDPI backing store at 8192', () => {
      const cases = [
        { w: 1920, h: 1080, dpr: 1.25, zoom: 1.5 },
        { w: 3840, h: 2160, dpr: 1.5, zoom: 2.0 },
        { w: 2560, h: 1440, dpr: 2.0, zoom: 3.0 },
        { w: 8192, h: 4608, dpr: 2.0, zoom: 4.0 },
        { w: 8192, h: 8192, dpr: 3.0, zoom: 4.0 }
      ]

      for (const tc of cases) {
        const dim = validateAnnotatableImageDimensions(tc.w, tc.h)
        expect(dim.ok).toBe(true)

        const metrics = computeViewportMetrics({
          naturalWidth: tc.w,
          naturalHeight: tc.h,
          stageWidth: 1200,
          stageHeight: 760,
          scale: tc.zoom,
          devicePixelRatio: tc.dpr
        })

        expect(metrics.backingWidth).toBeLessThanOrEqual(MAX_VIEWPORT_CANVAS_SIDE)
        expect(metrics.backingHeight).toBeLessThanOrEqual(MAX_VIEWPORT_CANVAS_SIDE)

        const rect = {
          left: 112.4,
          top: 68.8,
          width: metrics.displayWidth,
          height: metrics.displayHeight
        }
        const sample = { x: tc.w * 0.37, y: tc.h * 0.63 }
        const client = imagePointToClientPoint(sample, rect, tc.w, tc.h)
        const mappedBack = clientPointToImagePoint(
          client.clientX,
          client.clientY,
          rect,
          tc.w,
          tc.h
        )
        expect(Math.abs(mappedBack.x - sample.x)).toBeLessThan(1e-6)
        expect(Math.abs(mappedBack.y - sample.y)).toBeLessThan(1e-6)
      }
    })

    it('blocks oversized / corrupted images before allocating any offscreen canvas', async () => {
      const createCanvas = vi.fn(() => createSyntheticCanvas({}).canvas)

      const invalidDims: Array<[number, number, string]> = [
        [MAX_ANNOTATE_DIMENSION + 1, 100, 'DIMENSION_TOO_LARGE'],
        [100, MAX_ANNOTATE_DIMENSION + 1, 'DIMENSION_TOO_LARGE'],
        [10000, 10000, 'DIMENSION_TOO_LARGE'],
        [0, 1080, 'INVALID_DIMENSIONS'],
        [-640, 480, 'INVALID_DIMENSIONS'],
        [Number.NaN, 480, 'INVALID_DIMENSIONS']
      ]

      for (const [w, h, expectedCode] of invalidDims) {
        await expect(
          exportAnnotatedImage({
            image: {},
            naturalWidth: w,
            naturalHeight: h,
            ops: [],
            originalFileName: 'huge.png',
            createCanvas
          })
        ).rejects.toMatchObject({
          name: 'AnnotationEngineError',
          code: expectedCode
        })

        expect(() => extractCleanImagePixels({}, w, h, createCanvas)).toThrow(
          AnnotationEngineError
        )
      }

      // Exact pixel ceiling guard when a custom lower pixel budget is exceeded
      const pixelCapCheck = validateAnnotatableImageDimensions(4096, 4096, MAX_ANNOTATE_DIMENSION, 16_000_000)
      expect(pixelCapCheck.ok).toBe(false)
      if (!pixelCapCheck.ok) {
        expect(pixelCapCheck.code).toBe('PIXELS_TOO_LARGE')
      }
      expect(MAX_ANNOTATE_PIXELS).toBe(67_108_864)
      expect(createCanvas).not.toHaveBeenCalled()
    })

    it('enforces remote 10 MB vs local 20 MB channel export limits, JPEG fallback, and guaranteed canvas release', async () => {
      expect(resolveExportByteLimit('local')).toBe(LOCAL_EXPORT_MAX_BYTES)
      expect(resolveExportByteLimit('remote')).toBe(REMOTE_EXPORT_MAX_BYTES)
      expect(LOCAL_EXPORT_MAX_BYTES).toBe(20 * 1024 * 1024)
      expect(REMOTE_EXPORT_MAX_BYTES).toBe(10 * 1024 * 1024)

      const MB = 1024 * 1024

      // Case A: 14 MB PNG -> lossless PNG in local mode, auto JPEG 0.92 fallback in remote mode
      const localHarness = createSyntheticCanvas({
        sizeForMime: (mime) => (mime === 'image/png' ? 14 * MB : 6 * MB)
      })
      const localResult = await exportAnnotatedImage({
        image: {},
        naturalWidth: 2560,
        naturalHeight: 1440,
        ops: [],
        originalFileName: '报表截图.png',
        channelMode: 'local',
        createCanvas: () => localHarness.canvas
      })
      expect(localResult.mimeType).toBe('image/png')
      expect(localResult.downgradedToJpeg).toBe(false)
      expect(localResult.fileName).toBe('报表截图-annotated.png')
      expect(localHarness.canvas.width).toBe(0)
      expect(localHarness.canvas.height).toBe(0)

      const remoteHarness = createSyntheticCanvas({
        sizeForMime: (mime) => (mime === 'image/png' ? 14 * MB : 6 * MB)
      })
      const remoteResult = await exportAnnotatedImage({
        image: {},
        naturalWidth: 2560,
        naturalHeight: 1440,
        ops: [],
        originalFileName: '报表截图.png',
        channelMode: 'remote',
        createCanvas: () => remoteHarness.canvas
      })
      expect(remoteResult.mimeType).toBe('image/jpeg')
      expect(remoteResult.downgradedToJpeg).toBe(true)
      expect(remoteResult.jpegQuality).toBe(0.92)
      expect(remoteResult.fileName).toBe('报表截图-annotated.jpg')
      expect(remoteHarness.fillRectBackgrounds).toContain('#ffffff')
      expect(remoteHarness.canvas.width).toBe(0)
      expect(remoteHarness.canvas.height).toBe(0)

      // Case B: 24 MB PNG -> JPEG 0.92 = 15 MB (fits local, too big remote) -> JPEG 0.82 = 9.5 MB (fits remote)
      const remoteSecondStep = createSyntheticCanvas({
        sizeForMime: (mime, quality) => {
          if (mime === 'image/png') return 24 * MB
          return quality === 0.92 ? 15 * MB : 9.5 * MB
        }
      })
      const remoteTier2 = await exportAnnotatedImage({
        image: {},
        naturalWidth: 3840,
        naturalHeight: 2160,
        ops: [],
        originalFileName: '4k.png',
        channelMode: 'remote',
        createCanvas: () => remoteSecondStep.canvas
      })
      expect(remoteTier2.mimeType).toBe('image/jpeg')
      expect(remoteTier2.jpegQuality).toBe(0.82)
      expect(remoteSecondStep.encodeAttempts).toEqual([
        { mimeType: 'image/png', quality: undefined },
        { mimeType: 'image/jpeg', quality: 0.92 },
        { mimeType: 'image/jpeg', quality: 0.82 }
      ])
      expect(remoteSecondStep.canvas.width).toBe(0)
      expect(remoteSecondStep.canvas.height).toBe(0)

      // Case C: Still over limit even at 0.82 -> EXPORT_TOO_LARGE + canvas bitmap zeroed
      const overflowHarness = createSyntheticCanvas({
        sizeForMime: () => 11 * MB
      })
      await expect(
        exportAnnotatedImage({
          image: {},
          naturalWidth: 3840,
          naturalHeight: 2160,
          ops: [],
          originalFileName: 'dense.png',
          channelMode: 'remote',
          createCanvas: () => overflowHarness.canvas
        })
      ).rejects.toMatchObject({
        name: 'AnnotationEngineError',
        code: 'EXPORT_TOO_LARGE'
      })
      expect(overflowHarness.canvas.width).toBe(0)
      expect(overflowHarness.canvas.height).toBe(0)

      // Case D: Tainted canvas SecurityError -> CANVAS_TAINTED + canvas bitmap zeroed
      const taintedHarness = createSyntheticCanvas({ taintOnEncode: true })
      await expect(
        exportAnnotatedImage({
          image: {},
          naturalWidth: 800,
          naturalHeight: 600,
          ops: [],
          originalFileName: 'tainted.png',
          createCanvas: () => taintedHarness.canvas
        })
      ).rejects.toMatchObject({
        name: 'AnnotationEngineError',
        code: 'CANVAS_TAINTED'
      })
      expect(taintedHarness.canvas.width).toBe(0)
      expect(taintedHarness.canvas.height).toBe(0)
    })

    it('revokes 100% of created/tracked ObjectURLs across open/switch/cancel/unmount without leaks', () => {
      let seq = 0
      const active = new Set<string>()
      const revoked: string[] = []
      let throwOnRevoke = false

      const pool = createManagedObjectUrlPool({
        createObjectURL() {
          const url = `blob:patchbay://annotator/${++seq}`
          active.add(url)
          return url
        },
        revokeObjectURL(url) {
          active.delete(url)
          revoked.push(url)
          if (throwOnRevoke) {
            throw new Error('simulated teardown revoke error')
          }
        }
      })

      // Cycle 1: open modal, create two blob URLs, ignore non-blob data URLs, switch image -> revokeAll
      const u1 = pool.create({ byteLength: 100 })
      const u2 = pool.create({ byteLength: 200 })
      pool.track('data:image/png;base64,IGNORED')
      expect(pool.size()).toBe(2)
      expect(pool.has(u1)).toBe(true)
      expect(pool.revoke(u1)).toBe(true)
      expect(pool.revoke(u1)).toBe(false) // idempotent double-revoke
      expect(pool.revokeAll()).toBe(1)
      expect(pool.size()).toBe(0)
      expect(active.size).toBe(0)

      // Cycle 2: tracked external blob URL + teardown error resilience -> still reaches 0 leaks
      const u3 = 'blob:patchbay://annotator/external-3'
      active.add(u3)
      pool.track(u3)
      const u4 = pool.create({ byteLength: 300 })
      throwOnRevoke = true
      expect(pool.revokeAll()).toBe(2)
      expect(pool.size()).toBe(0)
      expect(active.size).toBe(0)
      expect(revoked).toEqual([u1, u2, u3, u4])
    })
  })

  describe('3. Layered keyboard isolation & LIFO modal Escape stack non-penetration', () => {
    it('isolates stacked Lightbox + ImageAnnotatorModal Escape events in LIFO order and respects IME/defaultPrevented', () => {
      const listeners: Array<(e: EscapeKeyEventLike) => void> = []
      const fakeWindow = {
        addEventListener(_type: 'keydown', fn: (e: EscapeKeyEventLike) => void) {
          listeners.push(fn)
        },
        removeEventListener(_type: 'keydown', fn: (e: EscapeKeyEventLike) => void) {
          const idx = listeners.indexOf(fn)
          if (idx !== -1) listeners.splice(idx, 1)
        }
      }

      const dispatchEscape = (opts?: { defaultPrevented?: boolean; isComposing?: boolean }) => {
        let prevented = Boolean(opts?.defaultPrevented)
        let stopped = false
        const ev: EscapeKeyEventLike = {
          key: 'Escape',
          defaultPrevented: prevented,
          isComposing: Boolean(opts?.isComposing),
          preventDefault() {
            prevented = true
          },
          stopPropagation() {
            stopped = true
          }
        }
        for (const fn of [...listeners]) {
          fn(ev)
        }
        return { prevented, stopped }
      }

      clearModalEscapeStack()
      setModalEscapeTargetForTest(fakeWindow)
      try {
        const onCloseLightbox = vi.fn()
        const onAnnotatorEscape = vi.fn()

        const popLightbox = pushModalEscape(onCloseLightbox)
        const popAnnotator = pushModalEscape(onAnnotatorEscape)
        expect(getModalEscapeStackSize()).toBe(2)

        // 1. IME active -> neither modal receives Escape
        dispatchEscape({ isComposing: true })
        expect(onAnnotatorEscape).not.toHaveBeenCalled()
        expect(onCloseLightbox).not.toHaveBeenCalled()

        // 2. Already handled inside text overlay / modal keydown -> neither stack layer fires
        dispatchEscape({ defaultPrevented: true })
        expect(onAnnotatorEscape).not.toHaveBeenCalled()
        expect(onCloseLightbox).not.toHaveBeenCalled()

        // 3. Normal Escape -> ONLY top annotator layer handles it; Lightbox stays open!
        const resTop = dispatchEscape()
        expect(resTop.prevented).toBe(true)
        expect(resTop.stopped).toBe(true)
        expect(onAnnotatorEscape).toHaveBeenCalledTimes(1)
        expect(onCloseLightbox).not.toHaveBeenCalled()

        // 4. After annotator closes & pops, Escape closes Lightbox
        popAnnotator()
        expect(getModalEscapeStackSize()).toBe(1)
        dispatchEscape()
        expect(onCloseLightbox).toHaveBeenCalledTimes(1)

        popLightbox()
        expect(getModalEscapeStackSize()).toBe(0)
        expect(listeners).toHaveLength(0)
      } finally {
        clearModalEscapeStack()
        setModalEscapeTargetForTest(null)
      }
    })

    it('enforces IME safety, text-input isolation, discard-confirm guard, and non-penetrating shortcuts', () => {
      const base = {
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

      // Text overlay IME composition & keyCode 229 safety
      expect(resolveTextOverlayKeyAction({ key: 'Enter', shiftKey: false, isComposing: true })).toBe('ignore')
      expect(resolveTextOverlayKeyAction({ key: 'Escape', shiftKey: false, isComposing: true })).toBe('ignore')
      expect(resolveTextOverlayKeyAction({ key: 'Escape', shiftKey: false, isComposing: false, keyCode: 229 })).toBe('ignore')
      expect(resolveTextOverlayKeyAction({ key: 'Enter', shiftKey: true, isComposing: false })).toBe('newline')
      expect(resolveTextOverlayKeyAction({ key: 'Enter', shiftKey: false, isComposing: false })).toBe('commit')
      expect(resolveTextOverlayKeyAction({ key: 'Escape', shiftKey: false, isComposing: false })).toBe('cancel')

      // All 6 tool hotkeys work outside text input and never hijack active text input or discard confirm
      expect(resolveAnnotatorKeyAction({ ...base, key: '1' })).toEqual({ type: 'select-tool', tool: 'arrow' })
      expect(resolveAnnotatorKeyAction({ ...base, key: '2' })).toEqual({ type: 'select-tool', tool: 'rect' })
      expect(resolveAnnotatorKeyAction({ ...base, key: '3' })).toEqual({ type: 'select-tool', tool: 'pen' })
      expect(resolveAnnotatorKeyAction({ ...base, key: '4' })).toEqual({ type: 'select-tool', tool: 'number' })
      expect(resolveAnnotatorKeyAction({ ...base, key: '5' })).toEqual({ type: 'select-tool', tool: 'text' })
      expect(resolveAnnotatorKeyAction({ ...base, key: '6' })).toEqual({ type: 'select-tool', tool: 'mosaic' })

      for (const blockedState of [
        { isTextInputOpen: true },
        { isDiscardConfirmOpen: true },
        { isSaving: true },
        { isComposing: true },
        { keyCode: 229 }
      ]) {
        expect(resolveAnnotatorKeyAction({ ...base, key: '1', ...blockedState })).toEqual({ type: 'noop' })
        expect(resolveAnnotatorKeyAction({ ...base, key: 'z', ctrlKey: true, ...blockedState })).toEqual({ type: 'noop' })
        expect(resolveAnnotatorKeyAction({ ...base, key: 'Enter', ctrlKey: true, ...blockedState })).toEqual({ type: 'noop' })
      }

      // Source-level verification of event isolation & StrictMode-safe draft commit
      const overlaySrc = readRepoFile('src/renderer/components/annotator/AnnotatorTextOverlay.tsx')
      expect(overlaySrc).toContain('e.stopPropagation()')
      expect(overlaySrc).toContain('e.nativeEvent.stopPropagation()')

      const hookSrc = readRepoFile('src/renderer/components/annotator/useImageAnnotator.ts')
      expect(hookSrc).toContain('e.stopPropagation()')
      expect(hookSrc).toContain('draftOpRef')
      expect(hookSrc).not.toMatch(/setDraftOp\(\(prev\)\s*=>\s*\{[\s\S]*?setHistory\(/)

      const barSrc = readRepoFile('src/renderer/components/composer/ComposerAttachmentBar.tsx')
      expect(barSrc).toContain('if (!activeLightboxItem || activeAnnotatorTarget || previewableAttachments.length <= 1) return')
    })
  })

  describe('4. Static architecture, zero-backend/zero-dependency boundary, line-count guardrails, and lazy chunk check', () => {
    it('enforces hard line-count and hook-count guardrails for ChatPane, PromptComposer, and PatchbayCore', () => {
      const chatPaneSrc = readRepoFile('src/renderer/components/ChatPane.tsx')
      expect(chatPaneSrc.split('\n').length).toBeLessThanOrEqual(1650)
      const chatPaneHooks =
        chatPaneSrc.match(/\buse(?:State|Ref|Effect|LayoutEffect|Memo|Callback)\b/g) ?? []
      expect(chatPaneHooks.length).toBeLessThanOrEqual(40)

      const composerSrc = readRepoFile('src/renderer/components/PromptComposer.tsx')
      expect(composerSrc.split('\n').length).toBeLessThanOrEqual(1000)

      const coreSrc = readRepoFile('src/core/services/PatchbayCore.ts')
      expect(coreSrc.split('\n').length).toBeLessThan(1800)
    })

    it('guarantees zero new canvas dependencies, zero backend/DB/shared-contract intrusion, and pure TS engine isolation', () => {
      const pkg = JSON.parse(readRepoFile('package.json')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const allDeps = new Set([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {})
      ])
      for (const bannedLib of [
        'fabric',
        'konva',
        'react-konva',
        'tui-image-editor',
        'markerjs2',
        'excalidraw',
        'roughjs',
        'canvas',
        'sharp'
      ]) {
        expect(allDeps.has(bannedLib), `package.json must not add ${bannedLib}`).toBe(false)
      }

      // Forbidden backend & shared contract files must have zero references to P12 annotator symbols
      const protectedFiles = [
        'src/core/services/PatchbayCore.ts',
        'src/core/diff/DiffService.ts',
        'src/core/gateway/LocalGatewayServer.ts',
        'src/core/db/Database.ts',
        'src/shared/transport.ts',
        'src/shared/types.ts'
      ]
      for (const rel of protectedFiles) {
        const src = readRepoFile(rel)
        expect(src, `${rel} must remain decoupled from P12 annotator`).not.toMatch(
          /ImageAnnotatorModal|imageAnnotation|AnnotationOp\b/
        )
      }

      // Pure TS engine files must have zero React / Electron / Node / Core imports
      const engineDir = path.join(REPO_ROOT, 'src/renderer/utils/imageAnnotation')
      const engineFiles = collectFilesRecursive(engineDir, ['.ts', '.tsx'])
      expect(engineFiles.length).toBe(4)
      for (const abs of engineFiles) {
        const src = fs.readFileSync(abs, 'utf8')
        expect(src, `${abs} must not import react`).not.toMatch(/from\s+['"]react(?:-dom)?['"]/)
        expect(src, `${abs} must not import electron or node builtins`).not.toMatch(
          /from\s+['"](?:electron|node:|better-sqlite3)/
        )
        expect(src, `${abs} must not import src/core`).not.toMatch(/from\s+['"][^'"]*\/core\//)
      }

      // Annotator UI files must never import electron, node builtins, or core services
      const uiDir = path.join(REPO_ROOT, 'src/renderer/components/annotator')
      const uiFiles = collectFilesRecursive(uiDir, ['.ts', '.tsx'])
      expect(uiFiles.length).toBe(4)
      for (const abs of uiFiles) {
        const src = fs.readFileSync(abs, 'utf8')
        expect(src, `${abs} must not import electron or node builtins`).not.toMatch(
          /from\s+['"](?:electron|node:|better-sqlite3)/
        )
        expect(src, `${abs} must not import src/core`).not.toMatch(/from\s+['"][^'"]*\/core\//)
      }
    })

    it('ensures ImageAnnotatorModal and its CSS stay strictly lazy-split from the initial renderer bundle', () => {
      const rendererDir = path.join(REPO_ROOT, 'src/renderer')
      const allRendererFiles = collectFilesRecursive(rendererDir, ['.ts', '.tsx', '.css'])

      for (const abs of allRendererFiles) {
        const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, '/')
        const src = fs.readFileSync(abs, 'utf8')

        if (rel !== 'src/renderer/components/annotator/ImageAnnotatorModal.tsx') {
          expect(src, `${rel} must not statically import ImageAnnotatorModal.css`).not.toContain(
            'ImageAnnotatorModal.css'
          )
        }

        if (
          rel !== 'src/renderer/components/composer/ComposerAttachmentBar.tsx' &&
          rel !== 'src/renderer/components/annotator/ImageAnnotatorModal.tsx'
        ) {
          expect(src, `${rel} must not statically import ImageAnnotatorModal`).not.toMatch(
            /^\s*import\s+[\s\S]*?from\s+['"][^'"]*ImageAnnotatorModal['"]/m
          )
        }
      }

      // When production build output exists, verify separate lazy JS & CSS chunks were emitted
      const builtAssetsDir = path.join(REPO_ROOT, 'out/renderer/assets')
      if (fs.existsSync(builtAssetsDir)) {
        const assetFiles = fs.readdirSync(builtAssetsDir)
        const lazyJs = assetFiles.filter((f) => /^ImageAnnotatorModal-.*\.js$/.test(f))
        const lazyCss = assetFiles.filter((f) => /^ImageAnnotatorModal-.*\.css$/.test(f))
        expect(lazyJs.length).toBeGreaterThanOrEqual(1)
        expect(lazyCss.length).toBeGreaterThanOrEqual(1)
      }
    })
  })
})
