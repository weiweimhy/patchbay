/**
 * Pure geometric math, High-DPI bidirectional coordinate mapping, anti-OOM
 * dimension validation, stroke simplification, and filename utilities for
 * Patchbay's Canvas 2D annotation engine.
 */

import {
  ANNOTATION_STROKE_PRESETS,
  IMAGE_SCALE_REFERENCE_SIDE,
  MAX_ANNOTATE_DIMENSION,
  MAX_ANNOTATE_PIXELS,
  MAX_CANVAS_DPR,
  MAX_PEN_POINTS,
  MAX_VIEWPORT_CANVAS_SIDE,
  MAX_VIEWPORT_ZOOM,
  MIN_CANVAS_DPR,
  MIN_MOSAIC_BLOCK_SIZE,
  MIN_VIEWPORT_ZOOM,
  type AnnotationDimensionValidationResult,
  type AnnotationOp,
  type AnnotationStrokePreset,
  type ClientRectLike,
  type ImagePoint,
  type ImageRect,
  type ScaledToolSizes,
  type ViewportMetrics
} from './annotationTypes'

const ANNOTATABLE_RASTER_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
  'tif',
  'tiff'
])

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

/**
 * Validates that an image's natural dimensions are positive finite numbers
 * within the anti-OOM ceiling (single side <= 8192 and total pixels <= 8192*8192).
 */
export function validateAnnotatableImageDimensions(
  width: number,
  height: number,
  maxDimension = MAX_ANNOTATE_DIMENSION,
  maxPixels = MAX_ANNOTATE_PIXELS
): AnnotationDimensionValidationResult {
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    return {
      ok: false,
      code: 'INVALID_DIMENSIONS',
      message: '图片尺寸无效或文件已损坏，无法进入标注模式。',
      width: 0,
      height: 0,
      totalPixels: 0
    }
  }

  const w = Math.floor(width)
  const h = Math.floor(height)
  if (w <= 0 || h <= 0) {
    return {
      ok: false,
      code: 'INVALID_DIMENSIONS',
      message: '图片尺寸为 0 或文件已损坏，无法进入标注模式。',
      width: Math.max(0, w),
      height: Math.max(0, h),
      totalPixels: 0
    }
  }

  const totalPixels = w * h
  if (Math.max(w, h) > maxDimension) {
    return {
      ok: false,
      code: 'DIMENSION_TOO_LARGE',
      message: `图片尺寸 ${w}×${h} 超过单边上限 ${maxDimension}px，已拦截以防内存溢出。`,
      width: w,
      height: h,
      totalPixels
    }
  }

  if (totalPixels > maxPixels) {
    return {
      ok: false,
      code: 'PIXELS_TOO_LARGE',
      message: `图片总像素（${totalPixels.toLocaleString('en-US')}）超过上限 ${maxPixels.toLocaleString('en-US')}，已拦截以防内存溢出。`,
      width: w,
      height: h,
      totalPixels
    }
  }

  return {
    ok: true,
    width: w,
    height: h,
    totalPixels
  }
}

function extractFileExtension(fileName?: string | null): string {
  const trimmed = (fileName ?? '').trim()
  const dotIdx = trimmed.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return ''
  return trimmed.slice(dotIdx + 1).toLowerCase()
}

/**
 * Only raster image attachments are annotatable; SVG and non-image attachments
 * are explicitly excluded for security and rendering consistency.
 */
export function isAnnotatableMimeType(
  mimeType: string | null | undefined,
  fileName?: string | null
): boolean {
  const normalizedMime = (mimeType ?? '').trim().toLowerCase()
  const ext = extractFileExtension(fileName)
  if (ext === 'svg' || ext === 'svgz') return false
  if (normalizedMime) {
    if (!normalizedMime.startsWith('image/')) return false
    if (normalizedMime.includes('svg')) return false
    return true
  }
  return ANNOTATABLE_RASTER_EXTENSIONS.has(ext)
}

export function isAnimatedGifAttachment(
  mimeType: string | null | undefined,
  fileName?: string | null
): boolean {
  const normalizedMime = (mimeType ?? '').trim().toLowerCase()
  if (normalizedMime === 'image/gif') return true
  return extractFileExtension(fileName) === 'gif'
}

/**
 * Computes proportional scaling factor relative to a 900px reference short edge
 * so strokes, callouts, and text remain visually consistent across small snips
 * and 4K/5K HiDPI screenshots.
 */
export function computeImageScaleFactor(naturalWidth: number, naturalHeight: number): number {
  if (!Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight)) return 1
  const shortSide = Math.min(naturalWidth, naturalHeight)
  if (shortSide <= 0) return 1
  return Math.max(1, shortSide / IMAGE_SCALE_REFERENCE_SIDE)
}

export function resolveScaledToolSizes(
  preset: AnnotationStrokePreset,
  naturalWidth: number,
  naturalHeight: number
): ScaledToolSizes {
  const cfg = ANNOTATION_STROKE_PRESETS[preset]
  const imageScale = computeImageScaleFactor(naturalWidth, naturalHeight)
  return {
    imageScale,
    strokeWidth: Math.round(cfg.baseStrokeWidth * imageScale * 10) / 10,
    fontSize: Math.round(cfg.baseFontSize * imageScale),
    calloutRadius: Math.round(cfg.baseCalloutRadius * imageScale),
    mosaicBlockSize: Math.max(
      MIN_MOSAIC_BLOCK_SIZE,
      Math.round(cfg.baseMosaicBlockSize * imageScale)
    )
  }
}

export function clampDevicePixelRatio(dpr: number | undefined): number {
  const safe = typeof dpr === 'number' && Number.isFinite(dpr) ? dpr : 1
  return clamp(safe, MIN_CANVAS_DPR, MAX_CANVAS_DPR)
}

export function computeFitScale(
  naturalWidth: number,
  naturalHeight: number,
  stageWidth: number,
  stageHeight: number
): number {
  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    !Number.isFinite(stageWidth) ||
    !Number.isFinite(stageHeight) ||
    naturalWidth <= 0 ||
    naturalHeight <= 0 ||
    stageWidth <= 0 ||
    stageHeight <= 0
  ) {
    return 1
  }
  return Math.min(stageWidth / naturalWidth, stageHeight / naturalHeight, 1)
}

export function clampViewportZoom(scale: number, fitScale = 1): number {
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1
  const lowerBound = Math.min(MIN_VIEWPORT_ZOOM, safeFit)
  return clamp(scale, lowerBound, MAX_VIEWPORT_ZOOM)
}

export interface ComputeViewportMetricsInput {
  readonly naturalWidth: number
  readonly naturalHeight: number
  readonly stageWidth: number
  readonly stageHeight: number
  /** Explicit zoom multiplier in natural image pixels. Defaults to fitScale when omitted. */
  readonly scale?: number
  readonly devicePixelRatio?: number
  readonly maxBackingSide?: number
}

/**
 * Computes CSS display size and HiDPI physical backing-store dimensions while
 * capping single-edge physical pixels to MAX_VIEWPORT_CANVAS_SIDE (8192) to
 * prevent GPU/RAM OOM at high zoom levels.
 */
export function computeViewportMetrics(input: ComputeViewportMetricsInput): ViewportMetrics {
  const naturalWidth = Math.max(1, Math.floor(input.naturalWidth || 1))
  const naturalHeight = Math.max(1, Math.floor(input.naturalHeight || 1))
  const maxBackingSide = Math.max(1, Math.floor(input.maxBackingSide ?? MAX_VIEWPORT_CANVAS_SIDE))

  const fitScale = computeFitScale(
    naturalWidth,
    naturalHeight,
    input.stageWidth,
    input.stageHeight
  )
  const effectiveScale =
    input.scale === undefined ? fitScale : clampViewportZoom(input.scale, fitScale)

  const displayWidth = Math.max(1, Math.round(naturalWidth * effectiveScale))
  const displayHeight = Math.max(1, Math.round(naturalHeight * effectiveScale))

  const requestedDpr = clampDevicePixelRatio(input.devicePixelRatio)
  const maxAllowedDpr = Math.min(
    requestedDpr,
    maxBackingSide / displayWidth,
    maxBackingSide / displayHeight
  )
  const clampedDpr = Math.max(1 / Math.max(displayWidth, displayHeight), maxAllowedDpr)

  const backingWidth = Math.max(
    1,
    Math.min(maxBackingSide, Math.round(displayWidth * clampedDpr))
  )
  const backingHeight = Math.max(
    1,
    Math.min(maxBackingSide, Math.round(displayHeight * clampedDpr))
  )

  return {
    naturalWidth,
    naturalHeight,
    fitScale,
    effectiveScale,
    displayWidth,
    displayHeight,
    clampedDpr,
    backingWidth,
    backingHeight,
    renderScaleX: backingWidth / naturalWidth,
    renderScaleY: backingHeight / naturalHeight
  }
}

/**
 * Maps a pointer client position into natural image pixel coordinates using
 * the canvas's actual bounding rect, avoiding fractional Windows DPI (125%/150%)
 * rounding drift and scroll-offset errors.
 */
export function clientPointToImagePoint(
  clientX: number,
  clientY: number,
  canvasRect: ClientRectLike,
  naturalWidth: number,
  naturalHeight: number
): ImagePoint {
  if (
    !Number.isFinite(canvasRect.width) ||
    !Number.isFinite(canvasRect.height) ||
    canvasRect.width <= 0 ||
    canvasRect.height <= 0 ||
    naturalWidth <= 0 ||
    naturalHeight <= 0
  ) {
    return { x: 0, y: 0 }
  }

  const rawX = ((clientX - canvasRect.left) / canvasRect.width) * naturalWidth
  const rawY = ((clientY - canvasRect.top) / canvasRect.height) * naturalHeight

  return {
    x: clamp(rawX, 0, naturalWidth),
    y: clamp(rawY, 0, naturalHeight)
  }
}

/**
 * Maps a natural image pixel coordinate to CSS coordinates relative to the
 * rendered canvas element (used for positioning the floating text input).
 */
export function imagePointToCssPoint(
  point: ImagePoint,
  naturalWidth: number,
  naturalHeight: number,
  displayWidth: number,
  displayHeight: number
): { readonly x: number; readonly y: number } {
  if (naturalWidth <= 0 || naturalHeight <= 0 || displayWidth <= 0 || displayHeight <= 0) {
    return { x: 0, y: 0 }
  }
  return {
    x: (clamp(point.x, 0, naturalWidth) / naturalWidth) * displayWidth,
    y: (clamp(point.y, 0, naturalHeight) / naturalHeight) * displayHeight
  }
}

/**
 * Exact inverse of clientPointToImagePoint for points inside [0, naturalWidth] x [0, naturalHeight].
 */
export function imagePointToClientPoint(
  point: ImagePoint,
  canvasRect: ClientRectLike,
  naturalWidth: number,
  naturalHeight: number
): { readonly clientX: number; readonly clientY: number } {
  if (naturalWidth <= 0 || naturalHeight <= 0) {
    return { clientX: canvasRect.left, clientY: canvasRect.top }
  }
  const css = imagePointToCssPoint(
    point,
    naturalWidth,
    naturalHeight,
    canvasRect.width,
    canvasRect.height
  )
  return {
    clientX: canvasRect.left + css.x,
    clientY: canvasRect.top + css.y
  }
}

export interface NormalizeRectOptions {
  readonly square?: boolean
  readonly bounds?: { readonly width: number; readonly height: number }
}

/**
 * Normalizes a drag rectangle from arbitrary start/end points to positive
 * width/height, optionally constraining to a 1:1 square (Shift key) and
 * clamping within image bounds.
 */
export function normalizeRectFromPoints(
  start: ImagePoint,
  end: ImagePoint,
  options?: NormalizeRectOptions
): ImageRect {
  const bounds = options?.bounds
  const sx = bounds ? clamp(start.x, 0, bounds.width) : start.x
  const sy = bounds ? clamp(start.y, 0, bounds.height) : start.y
  let ex = bounds ? clamp(end.x, 0, bounds.width) : end.x
  let ey = bounds ? clamp(end.y, 0, bounds.height) : end.y

  if (options?.square) {
    const dx = ex - sx
    const dy = ey - sy
    const dirX = dx >= 0 ? 1 : -1
    const dirY = dy >= 0 ? 1 : -1
    let side = Math.max(Math.abs(dx), Math.abs(dy))
    if (bounds) {
      const maxX = dirX > 0 ? bounds.width - sx : sx
      const maxY = dirY > 0 ? bounds.height - sy : sy
      side = Math.min(side, maxX, maxY)
    }
    ex = sx + dirX * side
    ey = sy + dirY * side
  }

  const x = Math.min(sx, ex)
  const y = Math.min(sy, ey)
  const width = Math.abs(ex - sx)
  const height = Math.abs(ey - sy)
  return { x, y, width, height }
}

export interface ArrowGeometry {
  readonly length: number
  readonly angle: number
  readonly headLength: number
  readonly leftWing: ImagePoint
  readonly rightWing: ImagePoint
  readonly shaftEnd: ImagePoint
}

/**
 * Computes arrow triangle wings and a recessed shaft endpoint so rounded line
 * caps never poke past the arrowhead tip.
 */
export function computeArrowGeometry(
  start: ImagePoint,
  end: ImagePoint,
  strokeWidth: number
): ArrowGeometry {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy)
  const angle = Math.atan2(dy, dx)
  const desiredHead = Math.max(12, strokeWidth * 3.4)
  const headLength = length > 0 ? Math.min(desiredHead, length * 0.85) : 0
  const wingSpread = Math.PI / 6 // 30 degrees

  const leftWing: ImagePoint = {
    x: end.x - headLength * Math.cos(angle - wingSpread),
    y: end.y - headLength * Math.sin(angle - wingSpread)
  }
  const rightWing: ImagePoint = {
    x: end.x - headLength * Math.cos(angle + wingSpread),
    y: end.y - headLength * Math.sin(angle + wingSpread)
  }
  const shaftRecess = headLength * 0.68
  const shaftEnd: ImagePoint = {
    x: end.x - shaftRecess * Math.cos(angle),
    y: end.y - shaftRecess * Math.sin(angle)
  }

  return {
    length,
    angle,
    headLength,
    leftWing,
    rightWing,
    shaftEnd
  }
}

/**
 * Appends a freehand pen point only when its screen-space distance from the
 * previous point meets the 1.5px jitter threshold, and hard-caps total points
 * at maxPoints (default 4,000) to avoid pointer-drag jank.
 */
export function appendPenPoint(
  points: readonly ImagePoint[],
  nextPoint: ImagePoint,
  effectiveScale: number,
  maxPoints = MAX_PEN_POINTS
): readonly ImagePoint[] {
  if (points.length >= maxPoints) {
    return points
  }
  if (points.length === 0) {
    return [nextPoint]
  }
  const prev = points[points.length - 1]!
  const safeScale =
    Number.isFinite(effectiveScale) && effectiveScale > 0.01 ? effectiveScale : 1
  const minImageDistance = 1.5 / safeScale
  const dist = Math.hypot(nextPoint.x - prev.x, nextPoint.y - prev.y)
  if (dist < minImageDistance) {
    return points
  }
  return [...points, nextPoint]
}

export function simplifyPenPoints(
  rawPoints: readonly ImagePoint[],
  effectiveScale: number,
  maxPoints = MAX_PEN_POINTS
): readonly ImagePoint[] {
  let out: readonly ImagePoint[] = []
  for (const pt of rawPoints) {
    out = appendPenPoint(out, pt, effectiveScale, maxPoints)
    if (out.length >= maxPoints) break
  }
  return out
}

/**
 * Returns the next sequential callout index (max existing number op + 1, or 1
 * when none exist). Undoing callout #3 naturally causes the next click to emit #3.
 */
export function getNextCalloutNumber(ops: readonly AnnotationOp[]): number {
  let maxIndex = 0
  for (const op of ops) {
    if (op.tool === 'number' && Number.isFinite(op.index) && op.index > maxIndex) {
      maxIndex = Math.floor(op.index)
    }
  }
  return maxIndex + 1
}

/**
 * Rejects accidental micro-drags or blank text annotations before pushing onto
 * the Undo/Redo history stack.
 */
export function isMeaningfulAnnotationOp(op: AnnotationOp): boolean {
  switch (op.tool) {
    case 'arrow':
      return Math.hypot(op.end.x - op.start.x, op.end.y - op.start.y) >= 2
    case 'rect':
    case 'mosaic':
      return op.width >= 2 && op.height >= 2
    case 'pen':
      return op.points.length >= 1
    case 'number':
      return op.index >= 1 && op.radius > 0
    case 'text':
      return op.text.trim().length > 0
  }
}

/**
 * Generates a deterministic annotated filename (`<stem>-annotated.<ext>`)
 * without stacking `-annotated-annotated` across repeated edits, preserving
 * Chinese and Unicode characters cleanly.
 */
export function buildAnnotatedFileName(
  originalFileName: string,
  outputExt: 'png' | 'jpg' = 'png'
): string {
  const base = (originalFileName ?? '').trim().replace(/^.*[/\\]/, '')
  if (!base) {
    return `screenshot-annotated.${outputExt}`
  }
  const dotIdx = base.lastIndexOf('.')
  const rawStem = dotIdx > 0 ? base.slice(0, dotIdx) : base
  const cleanStem = rawStem.replace(/(?:-annotated)+$/i, '').trim() || 'screenshot'
  return `${cleanStem}-annotated.${outputExt}`
}
