/**
 * Zero-dependency Canvas 2D vector renderer, deterministic grid-average mosaic
 * engine, 1:1 natural-resolution image exporter (PNG-first with channel-aware
 * JPEG fallback), and bitmap/ObjectURL resource lifecycle utilities.
 *
 * Pure ES2023 structural interfaces (no React or DOM global type imports) so
 * real HTMLCanvasElement / CanvasRenderingContext2D instances pass directly in
 * browser builds while Node Vitest tests run without jsdom or native bindings.
 */

import {
  buildAnnotatedFileName,
  clamp,
  computeArrowGeometry,
  validateAnnotatableImageDimensions
} from './annotationGeometry'
import {
  DEFAULT_JPEG_FALLBACK_QUALITIES,
  LOCAL_EXPORT_MAX_BYTES,
  MIN_MOSAIC_BLOCK_SIZE,
  REMOTE_EXPORT_MAX_BYTES,
  AnnotationEngineError,
  type AnnotatedImageExportResult,
  type AnnotationOp,
  type ArrowAnnotationOp,
  type ExportChannelMode,
  type ExportMimeType,
  type ImageRect,
  type MosaicAnnotationOp,
  type NumberAnnotationOp,
  type PenAnnotationOp,
  type RectAnnotationOp,
  type TextAnnotationOp
} from './annotationTypes'

export interface PixelBufferLike {
  readonly width: number
  readonly height: number
  readonly data: Uint8ClampedArray | Uint8Array
}

export interface TextMetricsLike {
  readonly width: number
}

export interface CanvasRenderingContext2DLike {
  fillStyle: string | object
  strokeStyle: string | object
  lineWidth: number
  lineCap: 'butt' | 'round' | 'square'
  lineJoin: 'bevel' | 'miter' | 'round'
  font: string
  textAlign: 'center' | 'end' | 'left' | 'right' | 'start'
  textBaseline: 'alphabetic' | 'bottom' | 'hanging' | 'ideographic' | 'middle' | 'top'
  shadowColor: string
  shadowBlur: number
  shadowOffsetX: number
  shadowOffsetY: number
  globalAlpha: number
  save(): void
  restore(): void
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void
  clearRect(x: number, y: number, w: number, h: number): void
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void
  beginPath(): void
  closePath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void
  arc(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean
  ): void
  fillRect(x: number, y: number, w: number, h: number): void
  strokeRect(x: number, y: number, w: number, h: number): void
  fill(): void
  stroke(): void
  fillText(text: string, x: number, y: number): void
  strokeText(text: string, x: number, y: number): void
  measureText(text: string): TextMetricsLike
  getImageData?(sx: number, sy: number, sw: number, sh: number): PixelBufferLike
}

export interface CanvasBlobLike {
  readonly size: number
  readonly type: string
  arrayBuffer?: () => Promise<ArrayBuffer>
}

export interface CanvasElementLike {
  width: number
  height: number
  getContext(contextId: '2d'): CanvasRenderingContext2DLike | null
  toDataURL(type?: string, quality?: number): string
  toBlob?: (
    callback: (blob: CanvasBlobLike | null) => void,
    type?: string,
    quality?: number
  ) => void
}

export type CanvasFactory = (width: number, height: number) => CanvasElementLike

export interface MosaicBlock {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly r: number
  readonly g: number
  readonly b: number
  readonly a: number
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  let out = ''
  const len = bytes.length
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!
    const hasB1 = i + 1 < len
    const hasB2 = i + 2 < len
    const b1 = hasB1 ? bytes[i + 1]! : 0
    const b2 = hasB2 ? bytes[i + 2]! : 0
    const triplet = (b0 << 16) | (b1 << 8) | b2
    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f]!
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f]!
    out += hasB1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f]! : '='
    out += hasB2 ? BASE64_ALPHABET[triplet & 0x3f]! : '='
  }
  return out
}

export function estimateBase64ByteLength(base64Data: string): number {
  const clean = base64Data.trim()
  if (!clean) return 0
  let padding = 0
  if (clean.endsWith('==')) padding = 2
  else if (clean.endsWith('=')) padding = 1
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

function parseDataUrl(dataUrl: string): { mimeType: string; base64Data: string } | null {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]*)$/.exec(dataUrl)
  if (!match) return null
  return {
    mimeType: match[1]!.trim().toLowerCase(),
    base64Data: match[2]!.replace(/\s+/g, '')
  }
}

function isSecurityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const candidate = err as { name?: unknown; message?: unknown }
  if (candidate.name === 'SecurityError') return true
  if (typeof candidate.message === 'string' && /tainted|security/i.test(candidate.message)) {
    return true
  }
  return false
}

function isLightColor(hex: string): boolean {
  const normalized = hex.trim().toLowerCase()
  const match = /^#([0-9a-f]{6})$/.exec(normalized)
  if (!match) return normalized === '#fff' || normalized === 'white'
  const raw = match[1]!
  const r = Number.parseInt(raw.slice(0, 2), 16)
  const g = Number.parseInt(raw.slice(2, 4), 16)
  const b = Number.parseInt(raw.slice(4, 6), 16)
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b
  return luminance >= 210
}

/**
 * Computes deterministic, zero-randomness grid-averaged pixel blocks for a
 * rectangular mosaic region sampled from clean source RGBA pixels.
 */
export function computeDeterministicMosaicBlocks(
  sourcePixels: PixelBufferLike,
  rect: ImageRect,
  blockSize: number
): MosaicBlock[] {
  const imgW = Math.floor(sourcePixels.width)
  const imgH = Math.floor(sourcePixels.height)
  if (imgW <= 0 || imgH <= 0 || sourcePixels.data.length < imgW * imgH * 4) {
    return []
  }

  const x0 = Math.floor(clamp(rect.x, 0, imgW))
  const y0 = Math.floor(clamp(rect.y, 0, imgH))
  const x1 = Math.ceil(clamp(rect.x + rect.width, 0, imgW))
  const y1 = Math.ceil(clamp(rect.y + rect.height, 0, imgH))
  if (x1 <= x0 || y1 <= y0) return []

  const step = Math.max(MIN_MOSAIC_BLOCK_SIZE, Math.round(blockSize || MIN_MOSAIC_BLOCK_SIZE))
  const blocks: MosaicBlock[] = []
  const data = sourcePixels.data

  for (let by = y0; by < y1; by += step) {
    const bh = Math.min(step, y1 - by)
    for (let bx = x0; bx < x1; bx += step) {
      const bw = Math.min(step, x1 - bx)
      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumA = 0
      let count = 0

      for (let py = by; py < by + bh; py += 1) {
        const rowOffset = py * imgW * 4
        for (let px = bx; px < bx + bw; px += 1) {
          const idx = rowOffset + px * 4
          sumR += data[idx]!
          sumG += data[idx + 1]!
          sumB += data[idx + 2]!
          sumA += data[idx + 3]!
          count += 1
        }
      }

      if (count > 0) {
        blocks.push({
          x: bx,
          y: by,
          width: bw,
          height: bh,
          r: Math.round(sumR / count),
          g: Math.round(sumG / count),
          b: Math.round(sumB / count),
          a: Math.round(sumA / count)
        })
      }
    }
  }

  return blocks
}

/**
 * Splits annotation text by explicit newlines and wraps long lines within
 * maxWidth using the supplied measurement callback (handles both CJK and Latin).
 */
export function wrapAnnotationTextLines(
  text: string,
  maxWidth: number,
  measureWidth: (segment: string) => number
): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rawParagraphs = normalized.split('\n')
  const safeMaxWidth = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : Number.POSITIVE_INFINITY
  const result: string[] = []

  for (const paragraph of rawParagraphs) {
    if (paragraph.length === 0) {
      result.push('')
      continue
    }
    if (measureWidth(paragraph) <= safeMaxWidth) {
      result.push(paragraph)
      continue
    }

    let current = ''
    for (const ch of paragraph) {
      const candidate = current + ch
      if (current.length > 0 && measureWidth(candidate) > safeMaxWidth) {
        result.push(current)
        current = ch === ' ' ? '' : ch
      } else {
        current = candidate
      }
    }
    if (current.length > 0) {
      result.push(current)
    }
  }

  return result
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2DLike,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.quadraticCurveTo(x + width, y, x + width, y + r)
  ctx.lineTo(x + width, y + height - r)
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height)
  ctx.lineTo(x + r, y + height)
  ctx.quadraticCurveTo(x, y + height, x, y + height - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

function drawArrowOp(ctx: CanvasRenderingContext2DLike, op: ArrowAnnotationOp): void {
  const geom = computeArrowGeometry(op.start, op.end, op.strokeWidth)
  if (geom.length < 1) return

  ctx.save()
  ctx.strokeStyle = op.color
  ctx.fillStyle = op.color
  ctx.lineWidth = op.strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.shadowColor = isLightColor(op.color)
    ? 'rgba(15, 17, 23, 0.7)'
    : 'rgba(15, 17, 23, 0.35)'
  ctx.shadowBlur = Math.max(2, op.strokeWidth * 0.6)
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 1

  // Shaft
  ctx.beginPath()
  ctx.moveTo(op.start.x, op.start.y)
  ctx.lineTo(geom.shaftEnd.x, geom.shaftEnd.y)
  ctx.stroke()

  // Arrowhead triangle
  ctx.beginPath()
  ctx.moveTo(op.end.x, op.end.y)
  ctx.lineTo(geom.leftWing.x, geom.leftWing.y)
  ctx.lineTo(geom.rightWing.x, geom.rightWing.y)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

function drawRectOp(ctx: CanvasRenderingContext2DLike, op: RectAnnotationOp): void {
  if (op.width <= 0 || op.height <= 0) return

  ctx.save()
  ctx.strokeStyle = op.color
  ctx.lineWidth = op.strokeWidth
  ctx.lineJoin = 'miter'
  ctx.shadowColor = isLightColor(op.color)
    ? 'rgba(15, 17, 23, 0.7)'
    : 'rgba(15, 17, 23, 0.32)'
  ctx.shadowBlur = Math.max(2, op.strokeWidth * 0.5)
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 1
  ctx.strokeRect(op.x, op.y, op.width, op.height)
  ctx.restore()
}

function drawPenOp(ctx: CanvasRenderingContext2DLike, op: PenAnnotationOp): void {
  if (op.points.length === 0) return

  ctx.save()
  ctx.strokeStyle = op.color
  ctx.fillStyle = op.color
  ctx.lineWidth = op.strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.shadowColor = isLightColor(op.color)
    ? 'rgba(15, 17, 23, 0.65)'
    : 'rgba(15, 17, 23, 0.3)'
  ctx.shadowBlur = Math.max(1.5, op.strokeWidth * 0.45)
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 1

  if (op.points.length === 1) {
    const pt = op.points[0]!
    ctx.beginPath()
    ctx.arc(pt.x, pt.y, Math.max(1, op.strokeWidth / 2), 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
    return
  }

  ctx.beginPath()
  const first = op.points[0]!
  ctx.moveTo(first.x, first.y)

  if (op.points.length === 2) {
    const second = op.points[1]!
    ctx.lineTo(second.x, second.y)
  } else {
    for (let i = 1; i < op.points.length - 1; i += 1) {
      const curr = op.points[i]!
      const next = op.points[i + 1]!
      const midX = (curr.x + next.x) / 2
      const midY = (curr.y + next.y) / 2
      ctx.quadraticCurveTo(curr.x, curr.y, midX, midY)
    }
    const last = op.points[op.points.length - 1]!
    ctx.lineTo(last.x, last.y)
  }

  ctx.stroke()
  ctx.restore()
}

function drawNumberOp(ctx: CanvasRenderingContext2DLike, op: NumberAnnotationOp): void {
  const lightFill = isLightColor(op.color)
  const borderColor = lightFill ? '#0f1117' : '#ffffff'
  const textColor = lightFill ? '#0f1117' : '#ffffff'
  const borderWidth = Math.max(2, Math.round(op.radius * 0.14))

  ctx.save()
  ctx.shadowColor = 'rgba(15, 17, 23, 0.45)'
  ctx.shadowBlur = Math.max(4, op.radius * 0.3)
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 1.5

  ctx.beginPath()
  ctx.arc(op.center.x, op.center.y, op.radius, 0, Math.PI * 2)
  ctx.fillStyle = op.color
  ctx.fill()

  ctx.shadowBlur = 0
  ctx.shadowOffsetY = 0
  ctx.lineWidth = borderWidth
  ctx.strokeStyle = borderColor
  ctx.stroke()

  const label = String(op.index)
  const fontScale = label.length >= 3 ? 0.92 : label.length === 2 ? 1.05 : 1.18
  const fontSize = Math.max(10, Math.round(op.radius * fontScale))
  ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif`
  ctx.fillStyle = textColor
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, op.center.x, op.center.y + 0.5)
  ctx.restore()
}

function drawTextOp(
  ctx: CanvasRenderingContext2DLike,
  op: TextAnnotationOp,
  naturalWidth: number
): void {
  const trimmed = op.text.trim()
  if (!trimmed) return

  ctx.save()
  const fontSize = Math.max(12, Math.round(op.fontSize))
  ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif`
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'

  const padX = Math.max(6, Math.round(fontSize * 0.35))
  const padY = Math.max(4, Math.round(fontSize * 0.22))
  const lineHeight = Math.round(fontSize * 1.32)
  const availableWidth = Math.max(
    fontSize * 4,
    naturalWidth - op.position.x - padX * 2 - 4
  )

  const lines = wrapAnnotationTextLines(op.text, availableWidth, (seg) => {
    const metrics = ctx.measureText(seg)
    return typeof metrics?.width === 'number' && Number.isFinite(metrics.width)
      ? metrics.width
      : seg.length * fontSize * 0.65
  })

  let maxLineWidth = 0
  for (const line of lines) {
    const metrics = ctx.measureText(line)
    const w =
      typeof metrics?.width === 'number' && Number.isFinite(metrics.width)
        ? metrics.width
        : line.length * fontSize * 0.65
    if (w > maxLineWidth) maxLineWidth = w
  }

  const boxWidth = Math.max(fontSize, maxLineWidth) + padX * 2
  const boxHeight = lines.length * lineHeight + padY * 2
  const boxX = clamp(op.position.x, 0, Math.max(0, naturalWidth - boxWidth))
  const boxY = Math.max(0, op.position.y)

  const lightText = isLightColor(op.color)
  ctx.fillStyle = lightText ? 'rgba(15, 17, 23, 0.78)' : 'rgba(15, 17, 23, 0.72)'
  drawRoundedRectPath(ctx, boxX, boxY, boxWidth, boxHeight, Math.max(4, fontSize * 0.22))
  ctx.fill()

  ctx.fillStyle = op.color
  ctx.strokeStyle = 'rgba(15, 17, 23, 0.65)'
  ctx.lineWidth = Math.max(1.5, fontSize * 0.08)
  ctx.lineJoin = 'round'

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const textX = boxX + padX
    const textY = boxY + padY + i * lineHeight + Math.round((lineHeight - fontSize) * 0.35)
    if (line.length > 0) {
      ctx.strokeText(line, textX, textY)
      ctx.fillText(line, textX, textY)
    }
  }
  ctx.restore()
}

function drawMosaicOp(
  ctx: CanvasRenderingContext2DLike,
  op: MosaicAnnotationOp,
  cleanSourcePixels: PixelBufferLike | null
): void {
  if (op.width <= 0 || op.height <= 0) return

  ctx.save()
  if (cleanSourcePixels) {
    const blocks = computeDeterministicMosaicBlocks(
      cleanSourcePixels,
      { x: op.x, y: op.y, width: op.width, height: op.height },
      op.blockSize
    )
    for (const block of blocks) {
      const alpha = Math.round((block.a / 255) * 1000) / 1000
      ctx.fillStyle = `rgba(${block.r}, ${block.g}, ${block.b}, ${alpha})`
      ctx.fillRect(block.x, block.y, block.width, block.height)
    }
  } else {
    // Deterministic checkerboard fallback if caller omitted pixel buffer
    const step = Math.max(MIN_MOSAIC_BLOCK_SIZE, Math.round(op.blockSize))
    const x1 = op.x + op.width
    const y1 = op.y + op.height
    let row = 0
    for (let y = op.y; y < y1; y += step) {
      const h = Math.min(step, y1 - y)
      let col = 0
      for (let x = op.x; x < x1; x += step) {
        const w = Math.min(step, x1 - x)
        ctx.fillStyle = (row + col) % 2 === 0 ? '#1e2430' : '#334155'
        ctx.fillRect(x, y, w, h)
        col += 1
      }
      row += 1
    }
  }
  ctx.restore()
}

export function renderAnnotationOp(
  ctx: CanvasRenderingContext2DLike,
  op: AnnotationOp,
  naturalWidth: number,
  cleanSourcePixels: PixelBufferLike | null = null
): void {
  switch (op.tool) {
    case 'arrow':
      drawArrowOp(ctx, op)
      return
    case 'rect':
      drawRectOp(ctx, op)
      return
    case 'pen':
      drawPenOp(ctx, op)
      return
    case 'number':
      drawNumberOp(ctx, op)
      return
    case 'text':
      drawTextOp(ctx, op, naturalWidth)
      return
    case 'mosaic':
      drawMosaicOp(ctx, op, cleanSourcePixels)
      return
  }
}

export interface RenderAnnotationSceneOptions {
  readonly ctx: CanvasRenderingContext2DLike
  readonly image: unknown
  readonly naturalWidth: number
  readonly naturalHeight: number
  readonly ops: readonly AnnotationOp[]
  readonly draftOp?: AnnotationOp | null
  readonly backingWidth?: number
  readonly backingHeight?: number
  readonly scaleX?: number
  readonly scaleY?: number
  readonly cleanSourcePixels?: PixelBufferLike | null
  readonly backgroundColor?: string
}

/**
 * Renders the base image and replays all vector annotation ops (plus an
 * optional live draft op) in natural image coordinates with HiDPI transform.
 */
export function renderAnnotationScene(options: RenderAnnotationSceneOptions): void {
  const {
    ctx,
    image,
    naturalWidth,
    naturalHeight,
    ops,
    draftOp = null,
    backingWidth = naturalWidth,
    backingHeight = naturalHeight,
    scaleX = backingWidth / naturalWidth,
    scaleY = backingHeight / naturalHeight,
    backgroundColor
  } = options

  ctx.save()
  try {
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, backingWidth, backingHeight)

    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0)
    if (backgroundColor) {
      ctx.fillStyle = backgroundColor
      ctx.fillRect(0, 0, naturalWidth, naturalHeight)
    }
    ctx.drawImage(image, 0, 0, naturalWidth, naturalHeight)

    const needsMosaic =
      ops.some((op) => op.tool === 'mosaic') || draftOp?.tool === 'mosaic'

    let sourcePixels: PixelBufferLike | null = options.cleanSourcePixels ?? null
    if (
      needsMosaic &&
      !sourcePixels &&
      scaleX === 1 &&
      scaleY === 1 &&
      typeof ctx.getImageData === 'function'
    ) {
      try {
        sourcePixels = ctx.getImageData(0, 0, naturalWidth, naturalHeight)
      } catch (err) {
        if (isSecurityError(err)) {
          throw new AnnotationEngineError(
            'CANVAS_TAINTED',
            '图片受跨域安全策略限制，无法读取像素以执行马赛克或导出。'
          )
        }
        throw err
      }
    }

    for (const op of ops) {
      renderAnnotationOp(ctx, op, naturalWidth, sourcePixels)
    }
    if (draftOp) {
      renderAnnotationOp(ctx, draftOp, naturalWidth, sourcePixels)
    }
  } finally {
    ctx.restore()
  }
}

export function createBrowserCanvasFactory(): CanvasFactory {
  return (width: number, height: number): CanvasElementLike => {
    const g = globalThis as {
      document?: { createElement?: (tag: string) => unknown }
    }
    if (!g.document || typeof g.document.createElement !== 'function') {
      throw new AnnotationEngineError(
        'CANVAS_UNAVAILABLE',
        '当前运行环境不支持创建离屏 Canvas。'
      )
    }
    const canvas = g.document.createElement('canvas') as CanvasElementLike
    canvas.width = width
    canvas.height = height
    return canvas
  }
}

/**
 * Releases GPU/RAM backing store memory for an offscreen or unmounting Canvas.
 */
export function releaseCanvasBitmap(
  canvas: { width: number; height: number } | null | undefined
): void {
  if (!canvas) return
  canvas.width = 0
  canvas.height = 0
}

/**
 * Extracts a clean 1:1 RGBA pixel snapshot of the original image once for
 * deterministic mosaic rendering across viewport zoom/DPR levels, releasing
 * the temporary offscreen canvas immediately afterwards.
 */
export function extractCleanImagePixels(
  image: unknown,
  naturalWidth: number,
  naturalHeight: number,
  createCanvas: CanvasFactory = createBrowserCanvasFactory()
): PixelBufferLike {
  const dimCheck = validateAnnotatableImageDimensions(naturalWidth, naturalHeight)
  if (!dimCheck.ok) {
    throw new AnnotationEngineError(dimCheck.code, dimCheck.message)
  }

  const offscreen = createCanvas(dimCheck.width, dimCheck.height)
  try {
    offscreen.width = dimCheck.width
    offscreen.height = dimCheck.height
    const ctx = offscreen.getContext('2d')
    if (!ctx || typeof ctx.getImageData !== 'function') {
      throw new AnnotationEngineError(
        'CANVAS_UNAVAILABLE',
        '无法初始化 2D 离屏上下文以读取原图像素。'
      )
    }
    ctx.drawImage(image, 0, 0, dimCheck.width, dimCheck.height)
    try {
      return ctx.getImageData(0, 0, dimCheck.width, dimCheck.height)
    } catch (err) {
      if (isSecurityError(err)) {
        throw new AnnotationEngineError(
          'CANVAS_TAINTED',
          '图片受跨域安全策略限制，无法读取像素以执行马赛克处理。'
        )
      }
      throw err
    }
  } finally {
    releaseCanvasBitmap(offscreen)
  }
}

async function encodeCanvasPayload(
  canvas: CanvasElementLike,
  mimeType: ExportMimeType,
  quality?: number
): Promise<{ base64Data: string; dataUrl: string; byteSize: number }> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<CanvasBlobLike | null>((resolve, reject) => {
      try {
        canvas.toBlob!((result) => resolve(result), mimeType, quality)
      } catch (err) {
        reject(err)
      }
    })
    if (blob && typeof blob.arrayBuffer === 'function') {
      const buffer = await blob.arrayBuffer()
      const bytes = new Uint8Array(buffer)
      const base64Data = bytesToBase64(bytes)
      return {
        base64Data,
        dataUrl: `data:${mimeType};base64,${base64Data}`,
        byteSize: blob.size > 0 ? blob.size : bytes.byteLength
      }
    }
  }

  const dataUrl = canvas.toDataURL(mimeType, quality)
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) {
    throw new AnnotationEngineError('EXPORT_FAILED', 'Canvas 导出结果无效。')
  }
  return {
    base64Data: parsed.base64Data,
    dataUrl,
    byteSize: estimateBase64ByteLength(parsed.base64Data)
  }
}

export function resolveExportByteLimit(
  channelMode: ExportChannelMode = 'local',
  customMaxBytes?: number
): number {
  if (typeof customMaxBytes === 'number' && Number.isFinite(customMaxBytes) && customMaxBytes > 0) {
    return Math.floor(customMaxBytes)
  }
  return channelMode === 'remote' ? REMOTE_EXPORT_MAX_BYTES : LOCAL_EXPORT_MAX_BYTES
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export interface ExportAnnotatedImageOptions {
  readonly image: unknown
  readonly naturalWidth: number
  readonly naturalHeight: number
  readonly ops: readonly AnnotationOp[]
  readonly originalFileName: string
  readonly channelMode?: ExportChannelMode
  readonly maxBytes?: number
  readonly createCanvas?: CanvasFactory
  readonly cleanSourcePixels?: PixelBufferLike | null
  readonly jpegQualities?: readonly number[]
}

/**
 * Replays all vector annotations onto a 1:1 natural-resolution offscreen canvas
 * and encodes as lossless PNG first. When PNG exceeds the active channel limit
 * (20 MB local / 10 MB remote), falls back to JPEG (0.92 -> 0.82) per G-P12-02 A,
 * always releasing the offscreen canvas bitmap in `finally`.
 */
export async function exportAnnotatedImage(
  options: ExportAnnotatedImageOptions
): Promise<AnnotatedImageExportResult> {
  const dimCheck = validateAnnotatableImageDimensions(
    options.naturalWidth,
    options.naturalHeight
  )
  if (!dimCheck.ok) {
    throw new AnnotationEngineError(dimCheck.code, dimCheck.message)
  }

  const limitBytes = resolveExportByteLimit(options.channelMode, options.maxBytes)
  const createCanvas = options.createCanvas ?? createBrowserCanvasFactory()
  const exportCanvas = createCanvas(dimCheck.width, dimCheck.height)

  try {
    exportCanvas.width = dimCheck.width
    exportCanvas.height = dimCheck.height
    const ctx = exportCanvas.getContext('2d')
    if (!ctx) {
      throw new AnnotationEngineError(
        'CANVAS_UNAVAILABLE',
        '无法获取离屏 Canvas 2D 上下文，导出已中止。'
      )
    }

    renderAnnotationScene({
      ctx,
      image: options.image,
      naturalWidth: dimCheck.width,
      naturalHeight: dimCheck.height,
      ops: options.ops,
      backingWidth: dimCheck.width,
      backingHeight: dimCheck.height,
      scaleX: 1,
      scaleY: 1,
      cleanSourcePixels: options.cleanSourcePixels ?? null
    })

    let pngEncoded: { base64Data: string; dataUrl: string; byteSize: number }
    try {
      pngEncoded = await encodeCanvasPayload(exportCanvas, 'image/png')
    } catch (err) {
      if (isSecurityError(err)) {
        throw new AnnotationEngineError(
          'CANVAS_TAINTED',
          '画布受跨域安全策略限制，无法导出标注图片。'
        )
      }
      throw err
    }

    if (pngEncoded.byteSize <= limitBytes) {
      return {
        mimeType: 'image/png',
        ext: 'png',
        fileName: buildAnnotatedFileName(options.originalFileName, 'png'),
        base64Data: pngEncoded.base64Data,
        dataUrl: pngEncoded.dataUrl,
        byteSize: pngEncoded.byteSize,
        width: dimCheck.width,
        height: dimCheck.height,
        downgradedToJpeg: false
      }
    }

    // PNG exceeded channel payload limit -> flatten onto white background and try JPEG fallback
    const qualities =
      options.jpegQualities && options.jpegQualities.length > 0
        ? options.jpegQualities
        : DEFAULT_JPEG_FALLBACK_QUALITIES

    renderAnnotationScene({
      ctx,
      image: options.image,
      naturalWidth: dimCheck.width,
      naturalHeight: dimCheck.height,
      ops: options.ops,
      backingWidth: dimCheck.width,
      backingHeight: dimCheck.height,
      scaleX: 1,
      scaleY: 1,
      cleanSourcePixels: options.cleanSourcePixels ?? null,
      backgroundColor: '#ffffff'
    })

    let lastByteSize = pngEncoded.byteSize
    for (const quality of qualities) {
      let jpegEncoded: { base64Data: string; dataUrl: string; byteSize: number }
      try {
        jpegEncoded = await encodeCanvasPayload(exportCanvas, 'image/jpeg', quality)
      } catch (err) {
        if (isSecurityError(err)) {
          throw new AnnotationEngineError(
            'CANVAS_TAINTED',
            '画布受跨域安全策略限制，无法导出标注图片。'
          )
        }
        throw err
      }
      lastByteSize = jpegEncoded.byteSize
      if (jpegEncoded.byteSize <= limitBytes) {
        return {
          mimeType: 'image/jpeg',
          ext: 'jpg',
          fileName: buildAnnotatedFileName(options.originalFileName, 'jpg'),
          base64Data: jpegEncoded.base64Data,
          dataUrl: jpegEncoded.dataUrl,
          byteSize: jpegEncoded.byteSize,
          width: dimCheck.width,
          height: dimCheck.height,
          downgradedToJpeg: true,
          jpegQuality: quality
        }
      }
    }

    throw new AnnotationEngineError(
      'EXPORT_TOO_LARGE',
      `导出图片体积（${formatMb(lastByteSize)}）仍超过当前通道上限（${formatMb(limitBytes)}），请裁剪或压缩原图后重试。`
    )
  } finally {
    releaseCanvasBitmap(exportCanvas)
  }
}

export interface ObjectUrlApiLike {
  createObjectURL(obj: unknown): string
  revokeObjectURL(url: string): void
}

export interface ManagedObjectUrlPool {
  create(blob: unknown): string
  track(url: string): string
  revoke(url: string): boolean
  revokeAll(): number
  size(): number
  has(url: string): boolean
}

function resolveDefaultObjectUrlApi(): ObjectUrlApiLike | null {
  const g = globalThis as { URL?: Partial<ObjectUrlApiLike> }
  if (
    g.URL &&
    typeof g.URL.createObjectURL === 'function' &&
    typeof g.URL.revokeObjectURL === 'function'
  ) {
    return {
      createObjectURL: (obj: unknown) => g.URL!.createObjectURL!(obj),
      revokeObjectURL: (url: string) => g.URL!.revokeObjectURL!(url)
    }
  }
  return null
}

/**
 * Tracks all blob: ObjectURLs created or adopted during an annotation session
 * so modal close, cancel, image switch, or unmount revokes 100% of them once.
 */
export function createManagedObjectUrlPool(
  customApi?: ObjectUrlApiLike | null
): ManagedObjectUrlPool {
  const activeUrls = new Set<string>()
  const getApi = (): ObjectUrlApiLike | null => customApi ?? resolveDefaultObjectUrlApi()

  return {
    create(blob: unknown): string {
      const api = getApi()
      if (!api) {
        throw new AnnotationEngineError(
          'CANVAS_UNAVAILABLE',
          '当前环境不支持创建 ObjectURL。'
        )
      }
      const url = api.createObjectURL(blob)
      activeUrls.add(url)
      return url
    },
    track(url: string): string {
      if (url.startsWith('blob:')) {
        activeUrls.add(url)
      }
      return url
    },
    revoke(url: string): boolean {
      if (!activeUrls.has(url)) return false
      activeUrls.delete(url)
      const api = getApi()
      if (api) {
        try {
          api.revokeObjectURL(url)
        } catch {
          // Ignore double-revoke or environment errors during teardown
        }
      }
      return true
    },
    revokeAll(): number {
      const urls = [...activeUrls]
      activeUrls.clear()
      const api = getApi()
      if (api) {
        for (const url of urls) {
          try {
            api.revokeObjectURL(url)
          } catch {
            // Ignore teardown errors
          }
        }
      }
      return urls.length
    },
    size(): number {
      return activeUrls.size
    },
    has(url: string): boolean {
      return activeUrls.has(url)
    }
  }
}
