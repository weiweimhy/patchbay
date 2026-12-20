import { describe, expect, it, vi } from 'vitest'
import {
  ANNOTATION_COLOR_PALETTE,
  ANNOTATION_TOOLS,
  AnnotationEngineError,
  DEFAULT_ANNOTATION_COLOR,
  LOCAL_EXPORT_MAX_BYTES,
  MAX_ANNOTATE_DIMENSION,
  MAX_ANNOTATE_PIXELS,
  MAX_ANNOTATION_HISTORY,
  MAX_PEN_POINTS,
  MAX_VIEWPORT_CANVAS_SIDE,
  REMOTE_EXPORT_MAX_BYTES,
  type AnnotationOp,
  type ArrowAnnotationOp,
  type MosaicAnnotationOp,
  type NumberAnnotationOp,
  type PenAnnotationOp,
  type RectAnnotationOp,
  type TextAnnotationOp
} from '../src/renderer/utils/imageAnnotation/annotationTypes'
import {
  appendPenPoint,
  buildAnnotatedFileName,
  clientPointToImagePoint,
  computeArrowGeometry,
  computeViewportMetrics,
  getNextCalloutNumber,
  imagePointToClientPoint,
  imagePointToCssPoint,
  isAnimatedGifAttachment,
  isAnnotatableMimeType,
  isMeaningfulAnnotationOp,
  normalizeRectFromPoints,
  resolveScaledToolSizes,
  simplifyPenPoints,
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
  resetAnnotationHistory,
  undoAnnotation
} from '../src/renderer/utils/imageAnnotation/annotationHistory'
import {
  bytesToBase64,
  computeDeterministicMosaicBlocks,
  createManagedObjectUrlPool,
  estimateBase64ByteLength,
  exportAnnotatedImage,
  extractCleanImagePixels,
  releaseCanvasBitmap,
  renderAnnotationScene,
  resolveExportByteLimit,
  wrapAnnotationTextLines,
  type CanvasBlobLike,
  type CanvasElementLike,
  type CanvasRenderingContext2DLike,
  type PixelBufferLike
} from '../src/renderer/utils/imageAnnotation/annotationCanvasRenderer'

interface RecordedCall {
  method: string
  args: unknown[]
  fillStyle?: string | object
  strokeStyle?: string | object
  lineWidth?: number
  font?: string
}

interface MockCanvas2DHarness {
  canvas: CanvasElementLike
  ctx: CanvasRenderingContext2DLike
  calls: RecordedCall[]
  encodeRequests: Array<{ via: 'toBlob' | 'toDataURL'; mimeType?: string; quality?: number }>
}

function createMockCanvasHarness(options?: {
  width?: number
  height?: number
  pixelBuffer?: PixelBufferLike
  taintOnGetImageData?: boolean
  taintOnEncode?: boolean
  useToBlob?: boolean
  encodeBytes?: (mimeType: string, quality?: number) => Uint8Array
  encodeDataUrl?: (mimeType: string, quality?: number) => string
}): MockCanvas2DHarness {
  const calls: RecordedCall[] = []
  const encodeRequests: Array<{ via: 'toBlob' | 'toDataURL'; mimeType?: string; quality?: number }> = []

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
    save() {
      calls.push({ method: 'save', args: [] })
    },
    restore() {
      calls.push({ method: 'restore', args: [] })
    },
    setTransform(a, b, c, d, e, f) {
      calls.push({ method: 'setTransform', args: [a, b, c, d, e, f] })
    },
    clearRect(x, y, w, h) {
      calls.push({ method: 'clearRect', args: [x, y, w, h] })
    },
    drawImage(image, dx, dy, dw, dh) {
      calls.push({ method: 'drawImage', args: [image, dx, dy, dw, dh] })
    },
    beginPath() {
      calls.push({ method: 'beginPath', args: [] })
    },
    closePath() {
      calls.push({ method: 'closePath', args: [] })
    },
    moveTo(x, y) {
      calls.push({ method: 'moveTo', args: [x, y] })
    },
    lineTo(x, y) {
      calls.push({ method: 'lineTo', args: [x, y] })
    },
    quadraticCurveTo(cpx, cpy, x, y) {
      calls.push({ method: 'quadraticCurveTo', args: [cpx, cpy, x, y] })
    },
    arc(x, y, radius, startAngle, endAngle, counterclockwise) {
      calls.push({ method: 'arc', args: [x, y, radius, startAngle, endAngle, counterclockwise] })
    },
    fillRect(x, y, w, h) {
      calls.push({ method: 'fillRect', args: [x, y, w, h], fillStyle: this.fillStyle })
    },
    strokeRect(x, y, w, h) {
      calls.push({
        method: 'strokeRect',
        args: [x, y, w, h],
        strokeStyle: this.strokeStyle,
        lineWidth: this.lineWidth
      })
    },
    fill() {
      calls.push({ method: 'fill', args: [], fillStyle: this.fillStyle })
    },
    stroke() {
      calls.push({
        method: 'stroke',
        args: [],
        strokeStyle: this.strokeStyle,
        lineWidth: this.lineWidth
      })
    },
    fillText(text, x, y) {
      calls.push({
        method: 'fillText',
        args: [text, x, y],
        fillStyle: this.fillStyle,
        font: this.font
      })
    },
    strokeText(text, x, y) {
      calls.push({
        method: 'strokeText',
        args: [text, x, y],
        strokeStyle: this.strokeStyle,
        font: this.font
      })
    },
    measureText(text) {
      // Deterministic monospace-like width: CJK wide chars = 16px, ASCII = 10px
      let width = 0
      for (const ch of text) {
        width += ch.charCodeAt(0) > 255 ? 16 : 10
      }
      return { width }
    },
    getImageData(sx, sy, sw, sh) {
      calls.push({ method: 'getImageData', args: [sx, sy, sw, sh] })
      if (options?.taintOnGetImageData) {
        const err = new Error('The canvas has been tainted by cross-origin data.')
        err.name = 'SecurityError'
        throw err
      }
      if (options?.pixelBuffer) return options.pixelBuffer
      return {
        width: sw,
        height: sh,
        data: new Uint8ClampedArray(sw * sh * 4)
      }
    }
  }

  const canvas: CanvasElementLike = {
    width: options?.width ?? 0,
    height: options?.height ?? 0,
    getContext(contextId) {
      return contextId === '2d' ? ctx : null
    },
    toDataURL(type = 'image/png', quality) {
      encodeRequests.push({ via: 'toDataURL', mimeType: type, quality })
      if (options?.taintOnEncode) {
        const err = new Error('Tainted canvases may not be exported.')
        err.name = 'SecurityError'
        throw err
      }
      if (options?.encodeDataUrl) {
        return options.encodeDataUrl(type, quality)
      }
      const bytes = options?.encodeBytes
        ? options.encodeBytes(type, quality)
        : new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
      return `data:${type};base64,${bytesToBase64(bytes)}`
    }
  }

  if (options?.useToBlob) {
    canvas.toBlob = (callback, type = 'image/png', quality) => {
      encodeRequests.push({ via: 'toBlob', mimeType: type, quality })
      if (options.taintOnEncode) {
        const err = new Error('Tainted canvases may not be exported.')
        err.name = 'SecurityError'
        throw err
      }
      const bytes = options.encodeBytes
        ? options.encodeBytes(type, quality)
        : new Uint8Array([1, 2, 3, 4, 5, 6])
      const blob: CanvasBlobLike = {
        size: bytes.byteLength,
        type,
        arrayBuffer: async () => bytes.slice().buffer
      }
      callback(blob)
    }
  }

  return { canvas, ctx, calls, encodeRequests }
}

function createQuadrantPixelBuffer(width: number, height: number): PixelBufferLike {
  const data = new Uint8ClampedArray(width * height * 4)
  const halfW = Math.floor(width / 2)
  const halfH = Math.floor(height / 2)

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4
      if (y < halfH && x < halfW) {
        // Top-left: pure red
        data[idx] = 200
        data[idx + 1] = 20
        data[idx + 2] = 40
        data[idx + 3] = 255
      } else if (y < halfH && x >= halfW) {
        // Top-right: pure green
        data[idx] = 20
        data[idx + 1] = 200
        data[idx + 2] = 60
        data[idx + 3] = 255
      } else if (y >= halfH && x < halfW) {
        // Bottom-left: pure blue
        data[idx] = 40
        data[idx + 1] = 80
        data[idx + 2] = 220
        data[idx + 3] = 255
      } else {
        // Bottom-right: warm amber
        data[idx] = 240
        data[idx + 1] = 180
        data[idx + 2] = 20
        data[idx + 3] = 255
      }
    }
  }
  return { width, height, data }
}

describe('P12.1 Annotation Types & Anti-OOM Validation', () => {
  it('exposes 6 tools, 6 high-contrast swatches, and anti-OOM ceilings', () => {
    expect(ANNOTATION_TOOLS.map((t) => t.id)).toEqual([
      'arrow',
      'rect',
      'pen',
      'number',
      'text',
      'mosaic'
    ])
    expect(ANNOTATION_COLOR_PALETTE).toHaveLength(6)
    expect(ANNOTATION_COLOR_PALETTE[0]?.value).toBe(DEFAULT_ANNOTATION_COLOR)
    expect(MAX_ANNOTATE_DIMENSION).toBe(8192)
    expect(MAX_ANNOTATE_PIXELS).toBe(67_108_864)
    expect(MAX_ANNOTATION_HISTORY).toBe(100)
    expect(MAX_PEN_POINTS).toBe(4000)
  })

  it('accepts 8192x8192 boundary and rejects oversized, zero, negative, and NaN dimensions', () => {
    expect(validateAnnotatableImageDimensions(8192, 8192)).toEqual({
      ok: true,
      width: 8192,
      height: 8192,
      totalPixels: 67_108_864
    })

    const tooWide = validateAnnotatableImageDimensions(8193, 100)
    expect(tooWide.ok).toBe(false)
    if (!tooWide.ok) expect(tooWide.code).toBe('DIMENSION_TOO_LARGE')

    const tooTall = validateAnnotatableImageDimensions(100, 8193)
    expect(tooTall.ok).toBe(false)
    if (!tooTall.ok) expect(tooTall.code).toBe('DIMENSION_TOO_LARGE')

    const huge = validateAnnotatableImageDimensions(10000, 10000)
    expect(huge.ok).toBe(false)
    if (!huge.ok) expect(huge.code).toBe('DIMENSION_TOO_LARGE')

    const pixelCap = validateAnnotatableImageDimensions(4000, 4000, 8192, 10_000_000)
    expect(pixelCap.ok).toBe(false)
    if (!pixelCap.ok) expect(pixelCap.code).toBe('PIXELS_TOO_LARGE')

    for (const [w, h] of [
      [0, 0],
      [100, 0],
      [-50, 200],
      [Number.NaN, 100],
      [100, Number.POSITIVE_INFINITY]
    ]) {
      const res = validateAnnotatableImageDimensions(w, h)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.code).toBe('INVALID_DIMENSIONS')
    }
  })

  it('guards raster-only MIME types and identifies animated GIF attachments', () => {
    expect(isAnnotatableMimeType('image/png', 'screen.png')).toBe(true)
    expect(isAnnotatableMimeType('image/jpeg', 'photo.jpg')).toBe(true)
    expect(isAnnotatableMimeType('image/webp', 'shot.webp')).toBe(true)
    expect(isAnnotatableMimeType('image/gif', 'demo.gif')).toBe(true)
    expect(isAnnotatableMimeType('', 'fallback.png')).toBe(true)

    expect(isAnnotatableMimeType('image/svg+xml', 'icon.svg')).toBe(false)
    expect(isAnnotatableMimeType('image/png', 'tricky.svg')).toBe(false)
    expect(isAnnotatableMimeType('application/pdf', 'doc.pdf')).toBe(false)
    expect(isAnnotatableMimeType('', 'notes.txt')).toBe(false)

    expect(isAnimatedGifAttachment('image/gif', 'anim.bin')).toBe(true)
    expect(isAnimatedGifAttachment('', 'loading.GIF')).toBe(true)
    expect(isAnimatedGifAttachment('image/png', 'static.png')).toBe(false)
  })
})

describe('P12.1 HiDPI Viewport Metrics & Bidirectional Coordinate Mapping', () => {
  it('round-trips coordinates with < 1e-6 precision across DPR 1..3 and zoom scales', () => {
    const naturalWidth = 2560
    const naturalHeight = 1440
    const dprs = [1, 1.25, 1.5, 2, 3]
    const zooms = [0.25, 0.5, 0.75, 1, 1.5, 2.5, 4]
    const testPoints = [
      { x: 0, y: 0 },
      { x: 123.456, y: 789.123 },
      { x: 1280, y: 720 },
      { x: 2559.5, y: 1439.25 },
      { x: naturalWidth, y: naturalHeight }
    ]

    for (const dpr of dprs) {
      for (const zoom of zooms) {
        const metrics = computeViewportMetrics({
          naturalWidth,
          naturalHeight,
          stageWidth: 1100,
          stageHeight: 720,
          scale: zoom,
          devicePixelRatio: dpr
        })

        expect(metrics.backingWidth).toBeLessThanOrEqual(MAX_VIEWPORT_CANVAS_SIDE)
        expect(metrics.backingHeight).toBeLessThanOrEqual(MAX_VIEWPORT_CANVAS_SIDE)
        expect(metrics.backingWidth).toBeGreaterThanOrEqual(1)
        expect(metrics.backingHeight).toBeGreaterThanOrEqual(1)

        // Simulate fractional Windows DPI bounding rect offset
        const canvasRect = {
          left: 147.33333333333334,
          top: 83.66666666666667,
          width: metrics.displayWidth / dpr * dpr + 0.25,
          height: metrics.displayHeight + 0.5
        }

        for (const pt of testPoints) {
          const client = imagePointToClientPoint(pt, canvasRect, naturalWidth, naturalHeight)
          const roundTrip = clientPointToImagePoint(
            client.clientX,
            client.clientY,
            canvasRect,
            naturalWidth,
            naturalHeight
          )
          expect(Math.abs(roundTrip.x - pt.x)).toBeLessThan(1e-6)
          expect(Math.abs(roundTrip.y - pt.y)).toBeLessThan(1e-6)

          const css = imagePointToCssPoint(
            pt,
            naturalWidth,
            naturalHeight,
            metrics.displayWidth,
            metrics.displayHeight
          )
          const recoveredFromCss = clientPointToImagePoint(
            css.x,
            css.y,
            { left: 0, top: 0, width: metrics.displayWidth, height: metrics.displayHeight },
            naturalWidth,
            naturalHeight
          )
          expect(Math.abs(recoveredFromCss.x - pt.x)).toBeLessThan(1e-6)
          expect(Math.abs(recoveredFromCss.y - pt.y)).toBeLessThan(1e-6)
        }
      }
    }
  })

  it('clamps out-of-bounds pointer coords, avoids upscaling small images in fit mode, and caps HiDPI backing store at 8192', () => {
    const small = computeViewportMetrics({
      naturalWidth: 400,
      naturalHeight: 300,
      stageWidth: 1200,
      stageHeight: 900,
      devicePixelRatio: 1.5
    })
    expect(small.fitScale).toBe(1)
    expect(small.effectiveScale).toBe(1)
    expect(small.displayWidth).toBe(400)
    expect(small.displayHeight).toBe(300)
    expect(small.backingWidth).toBe(600)
    expect(small.backingHeight).toBe(450)

    const extremeZoom = computeViewportMetrics({
      naturalWidth: 4096,
      naturalHeight: 2160,
      stageWidth: 1000,
      stageHeight: 800,
      scale: 4,
      devicePixelRatio: 3
    })
    expect(extremeZoom.backingWidth).toBe(MAX_VIEWPORT_CANVAS_SIDE)
    expect(extremeZoom.backingHeight).toBeLessThanOrEqual(MAX_VIEWPORT_CANVAS_SIDE)
    expect(extremeZoom.renderScaleX).toBeCloseTo(extremeZoom.backingWidth / 4096, 8)

    const rect = { left: 100, top: 50, width: 500, height: 250 }
    expect(clientPointToImagePoint(20, -10, rect, 1000, 500)).toEqual({ x: 0, y: 0 })
    expect(clientPointToImagePoint(999, 999, rect, 1000, 500)).toEqual({ x: 1000, y: 500 })
  })
})

describe('P12.1 Geometry Helpers, Pen Simplification, Callout Numbering & Filenames', () => {
  it('filters sub-threshold jitter points and enforces the 4,000-point pen ceiling', () => {
    // At scale=0.5, screen threshold 1.5px => 3.0 image px
    const raw = [
      { x: 10, y: 10 },
      { x: 11, y: 10.5 }, // distance ~1.12 < 3 -> dropped
      { x: 12, y: 11 }, // distance ~2.24 < 3 -> dropped
      { x: 14, y: 10 }, // distance 4 >= 3 -> kept
      { x: 15, y: 10 }, // distance 1 < 3 -> dropped
      { x: 18, y: 10 } // distance 4 >= 3 -> kept
    ]
    const simplified = simplifyPenPoints(raw, 0.5)
    expect(simplified).toEqual([
      { x: 10, y: 10 },
      { x: 14, y: 10 },
      { x: 18, y: 10 }
    ])

    // Stress ceiling: 5,000 well-spaced points must cap cleanly at MAX_PEN_POINTS (4,000)
    let pts: readonly { x: number; y: number }[] = []
    for (let i = 0; i < 5000; i += 1) {
      pts = appendPenPoint(pts, { x: i * 10, y: 0 }, 1)
    }
    expect(pts).toHaveLength(MAX_PEN_POINTS)
    const afterCap = appendPenPoint(pts, { x: 99999, y: 0 }, 1)
    expect(afterCap).toBe(pts)
  })

  it('normalizes drag rects, Shift-constrained squares within bounds, arrow geometry, and callout indices', () => {
    const reverseRect = normalizeRectFromPoints({ x: 200, y: 180 }, { x: 50, y: 60 })
    expect(reverseRect).toEqual({ x: 50, y: 60, width: 150, height: 120 })

    const boundedSquare = normalizeRectFromPoints(
      { x: 90, y: 90 },
      { x: 150, y: 10 },
      { square: true, bounds: { width: 100, height: 100 } }
    )
    // Max upward is 90, max rightward is 10 -> square constrained to 10x10 inside bounds
    expect(boundedSquare).toEqual({ x: 90, y: 80, width: 10, height: 10 })

    const arrow = computeArrowGeometry({ x: 10, y: 20 }, { x: 110, y: 20 }, 5)
    expect(arrow.length).toBeCloseTo(100, 6)
    expect(arrow.angle).toBeCloseTo(0, 6)
    expect(arrow.leftWing.x).toBeCloseTo(arrow.rightWing.x, 6)
    expect(arrow.leftWing.y - 20).toBeCloseTo(-(arrow.rightWing.y - 20), 6)
    expect(arrow.shaftEnd.x).toBeLessThan(110)

    const ops: AnnotationOp[] = [
      { id: 'n1', tool: 'number', color: '#ef4444', index: 1, center: { x: 10, y: 10 }, radius: 18 },
      { id: 'n2', tool: 'number', color: '#ef4444', index: 2, center: { x: 40, y: 40 }, radius: 18 },
      { id: 'n3', tool: 'number', color: '#ef4444', index: 3, center: { x: 80, y: 80 }, radius: 18 }
    ]
    expect(getNextCalloutNumber([])).toBe(1)
    expect(getNextCalloutNumber(ops)).toBe(4)
    // Undo #3 -> next callout is #3 again
    expect(getNextCalloutNumber(ops.slice(0, 2))).toBe(3)

    // Meaningful op filtering
    expect(
      isMeaningfulAnnotationOp({
        id: 'a0',
        tool: 'arrow',
        color: '#ef4444',
        strokeWidth: 5,
        start: { x: 10, y: 10 },
        end: { x: 10.5, y: 10.5 }
      })
    ).toBe(false)
    expect(
      isMeaningfulAnnotationOp({
        id: 't0',
        tool: 'text',
        color: '#ef4444',
        position: { x: 10, y: 10 },
        fontSize: 20,
        text: '   '
      })
    ).toBe(false)

    // Proportional scaling on 4K vs small snip
    const smallSizes = resolveScaledToolSizes('md', 400, 300)
    const uhdSizes = resolveScaledToolSizes('md', 3840, 2160)
    expect(smallSizes.imageScale).toBe(1)
    expect(uhdSizes.imageScale).toBeCloseTo(2160 / 900, 6)
    expect(uhdSizes.strokeWidth).toBeGreaterThan(smallSizes.strokeWidth)
    expect(uhdSizes.mosaicBlockSize).toBeGreaterThanOrEqual(8)
  })

  it('generates idempotent annotated filenames for ASCII, Chinese, and repeated edits', () => {
    expect(buildAnnotatedFileName('bug.png', 'png')).toBe('bug-annotated.png')
    expect(buildAnnotatedFileName('报错截图.png', 'png')).toBe('报错截图-annotated.png')
    expect(buildAnnotatedFileName('报错截图-annotated.png', 'jpg')).toBe('报错截图-annotated.jpg')
    expect(buildAnnotatedFileName('C:\\tmp\\screen.v2.webp', 'png')).toBe('screen.v2-annotated.png')
    expect(buildAnnotatedFileName('', 'png')).toBe('screenshot-annotated.png')
  })
})

describe('P12.1 Immutable Undo/Redo History Stack', () => {
  const makeRect = (id: string, x: number): RectAnnotationOp => ({
    id,
    tool: 'rect',
    color: '#ef4444',
    strokeWidth: 5,
    x,
    y: 10,
    width: 100,
    height: 60
  })

  it('supports immutable push, undo, redo, undoable clear, idempotent empty clear, and dirty tracking', () => {
    const initial = createAnnotationHistory()
    expect(canUndoAnnotation(initial)).toBe(false)
    expect(canRedoAnnotation(initial)).toBe(false)
    expect(isAnnotationDirty(initial)).toBe(false)
    expect(clearAnnotations(initial)).toBe(initial)

    const s1 = pushAnnotationOp(initial, makeRect('r1', 10))
    const s2 = pushAnnotationOp(s1, makeRect('r2', 20))
    expect(initial.present).toHaveLength(0)
    expect(s1.present).toHaveLength(1)
    expect(s2.present).toHaveLength(2)
    expect(isAnnotationDirty(s2)).toBe(true)

    const undone1 = undoAnnotation(s2)
    expect(undone1.present.map((o) => o.id)).toEqual(['r1'])
    expect(canRedoAnnotation(undone1)).toBe(true)

    const undone2 = undoAnnotation(undone1)
    expect(undone2.present).toHaveLength(0)
    expect(isAnnotationDirty(undone2)).toBe(false)
    expect(undoAnnotation(undone2)).toBe(undone2)

    const redone = redoAnnotation(undone2)
    expect(redone.present.map((o) => o.id)).toEqual(['r1'])

    // New op after undo clears redo branch
    const branched = pushAnnotationOp(redone, makeRect('r3', 30))
    expect(canRedoAnnotation(branched)).toBe(false)
    expect(branched.present.map((o) => o.id)).toEqual(['r1', 'r3'])

    // Clear all is undoable, second clear is idempotent
    const cleared = clearAnnotations(branched)
    expect(cleared.present).toHaveLength(0)
    expect(canUndoAnnotation(cleared)).toBe(true)
    expect(clearAnnotations(cleared)).toBe(cleared)

    const restoredFromClear = undoAnnotation(cleared)
    expect(restoredFromClear.present.map((o) => o.id)).toEqual(['r1', 'r3'])

    const reset = resetAnnotationHistory(restoredFromClear, [makeRect('seed', 5)])
    expect(reset.past).toHaveLength(0)
    expect(reset.future).toHaveLength(0)
    expect(reset.present.map((o) => o.id)).toEqual(['seed'])
    expect(isAnnotationDirty(reset)).toBe(false)
  })

  it('truncates oldest undo history beyond MAX_ANNOTATION_HISTORY (100 steps)', () => {
    let state = createAnnotationHistory()
    for (let i = 1; i <= 125; i += 1) {
      state = pushAnnotationOp(state, makeRect(`r-${i}`, i))
    }
    expect(state.present).toHaveLength(125)
    expect(state.past).toHaveLength(MAX_ANNOTATION_HISTORY)

    let undoCount = 0
    while (canUndoAnnotation(state)) {
      state = undoAnnotation(state)
      undoCount += 1
    }
    expect(undoCount).toBe(MAX_ANNOTATION_HISTORY)
    expect(state.present).toHaveLength(25)
  })
})

describe('P12.1 Canvas 2D Vector Renderer & Deterministic Mosaic', () => {
  it('computes exact deterministic grid-averaged mosaic blocks without border overflow', () => {
    const pixels = createQuadrantPixelBuffer(20, 20)

    // Top-left 10x10 is pure (200, 20, 40, 255), top-right 10x10 is (20, 200, 60, 255)
    const blocksA = computeDeterministicMosaicBlocks(
      pixels,
      { x: 0, y: 0, width: 20, height: 10 },
      10
    )
    const blocksB = computeDeterministicMosaicBlocks(
      pixels,
      { x: 0, y: 0, width: 20, height: 10 },
      10
    )
    expect(blocksA).toEqual(blocksB)
    expect(blocksA).toEqual([
      { x: 0, y: 0, width: 10, height: 10, r: 200, g: 20, b: 40, a: 255 },
      { x: 10, y: 0, width: 10, height: 10, r: 20, g: 200, b: 60, a: 255 }
    ])

    // Cross-quadrant region centered across all 4 quadrants: 16x16 block averages 4 equal quadrants
    const centerBlock = computeDeterministicMosaicBlocks(
      pixels,
      { x: 2, y: 2, width: 16, height: 16 },
      16
    )
    expect(centerBlock).toEqual([
      {
        x: 2,
        y: 2,
        width: 16,
        height: 16,
        r: Math.round((200 + 20 + 40 + 240) / 4), // 125
        g: Math.round((20 + 200 + 80 + 180) / 4), // 120
        b: Math.round((40 + 60 + 220 + 20) / 4), // 85
        a: 255
      }
    ])

    // Out-of-bounds rect clamps cleanly to image edge without black border artifacts
    const clamped = computeDeterministicMosaicBlocks(
      pixels,
      { x: 12, y: 12, width: 50, height: 50 },
      10
    )
    expect(clamped).toEqual([
      { x: 12, y: 12, width: 8, height: 8, r: 240, g: 180, b: 20, a: 255 }
    ])
  })

  it('replays all 6 annotation tools with expected Canvas 2D draw sequences and multiline text wrapping', () => {
    const wrapped = wrapAnnotationTextLines(
      '第一行错误说明\n第二行很长很长的中文说明文本需要自动折行',
      80,
      (seg) => seg.length * 16
    )
    expect(wrapped.length).toBeGreaterThanOrEqual(4)
    expect(wrapped[0]).toBe('第一行错误')
    expect(wrapped[1]).toBe('说明')

    const pixels = createQuadrantPixelBuffer(20, 20)
    const harness = createMockCanvasHarness({ width: 200, height: 100, pixelBuffer: pixels })

    const arrowOp: ArrowAnnotationOp = {
      id: 'op-arrow',
      tool: 'arrow',
      color: '#ef4444',
      strokeWidth: 5,
      start: { x: 10, y: 10 },
      end: { x: 100, y: 50 }
    }
    const rectOp: RectAnnotationOp = {
      id: 'op-rect',
      tool: 'rect',
      color: '#38bdf8',
      strokeWidth: 4,
      x: 20,
      y: 20,
      width: 60,
      height: 40
    }
    const penOp: PenAnnotationOp = {
      id: 'op-pen',
      tool: 'pen',
      color: '#22c55e',
      strokeWidth: 3,
      points: [
        { x: 5, y: 5 },
        { x: 15, y: 12 },
        { x: 25, y: 20 },
        { x: 35, y: 18 }
      ]
    }
    const numberOp: NumberAnnotationOp = {
      id: 'op-num',
      tool: 'number',
      color: '#f59e0b',
      index: 1,
      center: { x: 50, y: 50 },
      radius: 18
    }
    const textOp: TextAnnotationOp = {
      id: 'op-text',
      tool: 'text',
      color: '#ffffff',
      position: { x: 15, y: 15 },
      fontSize: 20,
      text: '关键报错\n请检查这里'
    }
    const mosaicOp: MosaicAnnotationOp = {
      id: 'op-mosaic',
      tool: 'mosaic',
      x: 0,
      y: 0,
      width: 20,
      height: 10,
      blockSize: 10
    }

    renderAnnotationScene({
      ctx: harness.ctx,
      image: { mockImage: true },
      naturalWidth: 200,
      naturalHeight: 100,
      backingWidth: 400,
      backingHeight: 200,
      ops: [mosaicOp, arrowOp, rectOp, penOp, numberOp, textOp],
      cleanSourcePixels: pixels
    })

    const methods = harness.calls.map((c) => c.method)
    expect(methods[0]).toBe('save')
    expect(methods).toContain('clearRect')
    expect(methods).toContain('drawImage')
    expect(methods).toContain('strokeRect') // rect
    expect(methods).toContain('quadraticCurveTo') // smooth pen + text rounded box
    expect(methods).toContain('arc') // number callout circle
    expect(methods).toContain('strokeText') // high-contrast text outline
    expect(methods).toContain('fillText') // number + text lines

    const mosaicFills = harness.calls.filter(
      (c) => c.method === 'fillRect' && typeof c.fillStyle === 'string' && c.fillStyle.startsWith('rgba(')
    )
    expect(mosaicFills).toHaveLength(2)
    expect(mosaicFills[0]?.fillStyle).toBe('rgba(200, 20, 40, 1)')
    expect(mosaicFills[1]?.fillStyle).toBe('rgba(20, 200, 60, 1)')

    const drawnTexts = harness.calls
      .filter((c) => c.method === 'fillText')
      .map((c) => c.args[0])
    expect(drawnTexts).toContain('1')
    expect(drawnTexts).toContain('关键报错')
    expect(drawnTexts).toContain('请检查这里')
  })
})

describe('P12.1 1:1 Export Pipeline, JPEG Fallback, Security Guards & Resource Pools', () => {
  it('exports 1:1 lossless PNG via toBlob and always releases offscreen canvas bitmap', async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42])
    const harness = createMockCanvasHarness({
      useToBlob: true,
      encodeBytes: () => payload
    })

    const result = await exportAnnotatedImage({
      image: { kind: 'img' },
      naturalWidth: 1920,
      naturalHeight: 1080,
      ops: [
        {
          id: 'r1',
          tool: 'rect',
          color: '#ef4444',
          strokeWidth: 5,
          x: 100,
          y: 100,
          width: 300,
          height: 200
        }
      ],
      originalFileName: '界面报错.png',
      channelMode: 'local',
      createCanvas: () => harness.canvas
    })

    expect(result.mimeType).toBe('image/png')
    expect(result.ext).toBe('png')
    expect(result.fileName).toBe('界面报错-annotated.png')
    expect(result.width).toBe(1920)
    expect(result.height).toBe(1080)
    expect(result.downgradedToJpeg).toBe(false)
    expect(result.base64Data).toBe(bytesToBase64(payload))
    expect(result.byteSize).toBe(payload.byteLength)
    expect(estimateBase64ByteLength(result.base64Data)).toBe(payload.byteLength)
    expect(harness.encodeRequests).toEqual([{ via: 'toBlob', mimeType: 'image/png', quality: undefined }])
    // Offscreen canvas must be zeroed in finally
    expect(harness.canvas.width).toBe(0)
    expect(harness.canvas.height).toBe(0)
  })

  it('downgrades oversized PNG to JPEG (0.92 -> 0.82) based on channel limit and rejects if still oversized', async () => {
    expect(resolveExportByteLimit('local')).toBe(LOCAL_EXPORT_MAX_BYTES)
    expect(resolveExportByteLimit('remote')).toBe(REMOTE_EXPORT_MAX_BYTES)

    // Case 1: PNG = 1200B (> 1000B limit), JPEG 0.92 = 1100B (> 1000B), JPEG 0.82 = 750B (<= 1000B)
    const fallbackHarness = createMockCanvasHarness({
      encodeBytes: (mime, quality) => {
        if (mime === 'image/png') return new Uint8Array(1200)
        if (quality === 0.92) return new Uint8Array(1100)
        return new Uint8Array(750)
      }
    })

    const downgraded = await exportAnnotatedImage({
      image: { kind: 'img' },
      naturalWidth: 1600,
      naturalHeight: 900,
      ops: [],
      originalFileName: '4k-capture.png',
      maxBytes: 1000,
      createCanvas: () => fallbackHarness.canvas
    })

    expect(downgraded.mimeType).toBe('image/jpeg')
    expect(downgraded.ext).toBe('jpg')
    expect(downgraded.fileName).toBe('4k-capture-annotated.jpg')
    expect(downgraded.downgradedToJpeg).toBe(true)
    expect(downgraded.jpegQuality).toBe(0.82)
    expect(downgraded.byteSize).toBe(750)
    expect(fallbackHarness.encodeRequests).toEqual([
      { via: 'toDataURL', mimeType: 'image/png', quality: undefined },
      { via: 'toDataURL', mimeType: 'image/jpeg', quality: 0.92 },
      { via: 'toDataURL', mimeType: 'image/jpeg', quality: 0.82 }
    ])
    // Flattened onto white background before JPEG encode
    const whiteBackfill = fallbackHarness.calls.find(
      (c) => c.method === 'fillRect' && c.fillStyle === '#ffffff'
    )
    expect(whiteBackfill).toBeDefined()
    expect(fallbackHarness.canvas.width).toBe(0)
    expect(fallbackHarness.canvas.height).toBe(0)

    // Case 2: All formats exceed limit -> throws EXPORT_TOO_LARGE and still releases canvas
    const tooLargeHarness = createMockCanvasHarness({
      encodeBytes: () => new Uint8Array(2048)
    })
    await expect(
      exportAnnotatedImage({
        image: { kind: 'img' },
        naturalWidth: 800,
        naturalHeight: 600,
        ops: [],
        originalFileName: 'huge.png',
        maxBytes: 512,
        createCanvas: () => tooLargeHarness.canvas
      })
    ).rejects.toMatchObject({
      name: 'AnnotationEngineError',
      code: 'EXPORT_TOO_LARGE'
    })
    expect(tooLargeHarness.canvas.width).toBe(0)
    expect(tooLargeHarness.canvas.height).toBe(0)
  })

  it('blocks OOM dimensions before allocating canvas and maps SecurityError to CANVAS_TAINTED', async () => {
    const createCanvasSpy = vi.fn(() => createMockCanvasHarness().canvas)
    await expect(
      exportAnnotatedImage({
        image: { kind: 'img' },
        naturalWidth: 9000,
        naturalHeight: 9000,
        ops: [],
        originalFileName: 'oom.png',
        createCanvas: createCanvasSpy
      })
    ).rejects.toMatchObject({
      name: 'AnnotationEngineError',
      code: 'DIMENSION_TOO_LARGE'
    })
    expect(createCanvasSpy).not.toHaveBeenCalled()

    const taintedEncodeHarness = createMockCanvasHarness({ taintOnEncode: true })
    await expect(
      exportAnnotatedImage({
        image: { kind: 'img' },
        naturalWidth: 400,
        naturalHeight: 300,
        ops: [],
        originalFileName: 'cors.png',
        createCanvas: () => taintedEncodeHarness.canvas
      })
    ).rejects.toMatchObject({
      name: 'AnnotationEngineError',
      code: 'CANVAS_TAINTED'
    })
    expect(taintedEncodeHarness.canvas.width).toBe(0)
    expect(taintedEncodeHarness.canvas.height).toBe(0)

    const taintedPixelHarness = createMockCanvasHarness({ taintOnGetImageData: true })
    expect(() =>
      extractCleanImagePixels({ kind: 'img' }, 100, 100, () => taintedPixelHarness.canvas)
    ).toThrow(AnnotationEngineError)
    expect(taintedPixelHarness.canvas.width).toBe(0)
    expect(taintedPixelHarness.canvas.height).toBe(0)
  })

  it('releases Canvas bitmaps and tracks/revokes 100% of blob: ObjectURLs idempotently', () => {
    const dummyCanvas = { width: 1280, height: 720 }
    releaseCanvasBitmap(dummyCanvas)
    expect(dummyCanvas).toEqual({ width: 0, height: 0 })

    let seq = 0
    const revoked: string[] = []
    const pool = createManagedObjectUrlPool({
      createObjectURL: () => `blob:patchbay-test/${++seq}`,
      revokeObjectURL: (url) => {
        revoked.push(url)
      }
    })

    const u1 = pool.create({ byteLength: 10 })
    const u2 = pool.create({ byteLength: 20 })
    pool.track('blob:patchbay-test/external')
    pool.track('data:image/png;base64,AAAA') // Non-blob URLs are ignored

    expect(pool.size()).toBe(3)
    expect(pool.has(u1)).toBe(true)
    expect(pool.has('data:image/png;base64,AAAA')).toBe(false)

    // Single revoke is idempotent
    expect(pool.revoke(u1)).toBe(true)
    expect(pool.revoke(u1)).toBe(false)
    expect(revoked).toEqual([u1])
    expect(pool.size()).toBe(2)

    // revokeAll clears remaining tracked URLs exactly once
    const remainingCount = pool.revokeAll()
    expect(remainingCount).toBe(2)
    expect(pool.size()).toBe(0)
    expect(revoked).toEqual([u1, u2, 'blob:patchbay-test/external'])
    expect(pool.revokeAll()).toBe(0)
  })
})
