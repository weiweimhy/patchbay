/**
 * Pure ES2023 types and constants for Patchbay's zero-dependency Canvas 2D
 * image annotation engine.
 *
 * Intentionally avoids React and DOM global types so it typechecks cleanly
 * under both tsconfig.web.json and tsconfig.test.json (Node).
 */

export type AnnotationTool = 'arrow' | 'rect' | 'pen' | 'number' | 'text' | 'mosaic'

export type AnnotationStrokePreset = 'sm' | 'md' | 'lg'

export type ExportChannelMode = 'local' | 'remote'

export type ExportMimeType = 'image/png' | 'image/jpeg'

export interface AnnotationToolDefinition {
  readonly id: AnnotationTool
  readonly label: string
  readonly shortcutKey: '1' | '2' | '3' | '4' | '5' | '6'
}

export const ANNOTATION_TOOLS: readonly AnnotationToolDefinition[] = [
  { id: 'arrow', label: '箭头', shortcutKey: '1' },
  { id: 'rect', label: '矩形框', shortcutKey: '2' },
  { id: 'pen', label: '画笔', shortcutKey: '3' },
  { id: 'number', label: '编号', shortcutKey: '4' },
  { id: 'text', label: '文字', shortcutKey: '5' },
  { id: 'mosaic', label: '马赛克', shortcutKey: '6' }
] as const

export interface AnnotationColorSwatch {
  readonly value: string
  readonly label: string
}

export const ANNOTATION_COLOR_PALETTE: readonly AnnotationColorSwatch[] = [
  { value: '#ef4444', label: '红' },
  { value: '#f59e0b', label: '琥珀' },
  { value: '#22c55e', label: '翠绿' },
  { value: '#38bdf8', label: '天蓝' },
  { value: '#a855f7', label: '紫' },
  { value: '#ffffff', label: '纯白' }
] as const

export const DEFAULT_ANNOTATION_COLOR = '#ef4444'

export interface AnnotationStrokePresetConfig {
  readonly id: AnnotationStrokePreset
  readonly label: string
  readonly baseStrokeWidth: number
  readonly baseFontSize: number
  readonly baseCalloutRadius: number
  readonly baseMosaicBlockSize: number
}

export const ANNOTATION_STROKE_PRESETS: Readonly<
  Record<AnnotationStrokePreset, AnnotationStrokePresetConfig>
> = {
  sm: {
    id: 'sm',
    label: '细',
    baseStrokeWidth: 3,
    baseFontSize: 18,
    baseCalloutRadius: 15,
    baseMosaicBlockSize: 10
  },
  md: {
    id: 'md',
    label: '中',
    baseStrokeWidth: 5,
    baseFontSize: 24,
    baseCalloutRadius: 20,
    baseMosaicBlockSize: 16
  },
  lg: {
    id: 'lg',
    label: '粗',
    baseStrokeWidth: 8,
    baseFontSize: 32,
    baseCalloutRadius: 26,
    baseMosaicBlockSize: 24
  }
} as const

export const DEFAULT_STROKE_PRESET: AnnotationStrokePreset = 'md'

/** Anti-OOM image dimension and pixel ceilings (8192 x 8192). */
export const MAX_ANNOTATE_DIMENSION = 8192
export const MAX_ANNOTATE_PIXELS = 8192 * 8192 // 67,108,864

/** Maximum physical backing-store edge length for the interactive viewport canvas. */
export const MAX_VIEWPORT_CANVAS_SIDE = 8192

/** History and stroke safety ceilings. */
export const MAX_ANNOTATION_HISTORY = 100
export const MAX_PEN_POINTS = 4000
export const MIN_MOSAIC_BLOCK_SIZE = 8

/** Viewport zoom & DPR clamping bounds. */
export const MIN_VIEWPORT_ZOOM = 0.25
export const MAX_VIEWPORT_ZOOM = 4.0
export const MIN_CANVAS_DPR = 1
export const MAX_CANVAS_DPR = 3

/** Reference shorter image edge (px) for proportional stroke/font scaling. */
export const IMAGE_SCALE_REFERENCE_SIDE = 900

/** Channel export payload ceilings matching local IPC vs RemotePolicyGuard limits. */
export const LOCAL_EXPORT_MAX_BYTES = 20 * 1024 * 1024
export const REMOTE_EXPORT_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_JPEG_FALLBACK_QUALITIES: readonly number[] = [0.92, 0.82]

export interface ImagePoint {
  readonly x: number
  readonly y: number
}

export interface ImageRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface ClientRectLike {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface ArrowAnnotationOp {
  readonly id: string
  readonly tool: 'arrow'
  readonly color: string
  readonly strokeWidth: number
  readonly start: ImagePoint
  readonly end: ImagePoint
}

export interface RectAnnotationOp {
  readonly id: string
  readonly tool: 'rect'
  readonly color: string
  readonly strokeWidth: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface PenAnnotationOp {
  readonly id: string
  readonly tool: 'pen'
  readonly color: string
  readonly strokeWidth: number
  readonly points: readonly ImagePoint[]
}

export interface NumberAnnotationOp {
  readonly id: string
  readonly tool: 'number'
  readonly color: string
  readonly index: number
  readonly center: ImagePoint
  readonly radius: number
}

export interface TextAnnotationOp {
  readonly id: string
  readonly tool: 'text'
  readonly color: string
  readonly position: ImagePoint
  readonly fontSize: number
  readonly text: string
}

export interface MosaicAnnotationOp {
  readonly id: string
  readonly tool: 'mosaic'
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly blockSize: number
}

export type AnnotationOp =
  | ArrowAnnotationOp
  | RectAnnotationOp
  | PenAnnotationOp
  | NumberAnnotationOp
  | TextAnnotationOp
  | MosaicAnnotationOp

export type AnnotationDimensionErrorCode =
  | 'INVALID_DIMENSIONS'
  | 'DIMENSION_TOO_LARGE'
  | 'PIXELS_TOO_LARGE'

export type AnnotationDimensionValidationResult =
  | {
      readonly ok: true
      readonly width: number
      readonly height: number
      readonly totalPixels: number
    }
  | {
      readonly ok: false
      readonly code: AnnotationDimensionErrorCode
      readonly message: string
      readonly width: number
      readonly height: number
      readonly totalPixels: number
    }

export interface ViewportMetrics {
  readonly naturalWidth: number
  readonly naturalHeight: number
  readonly fitScale: number
  readonly effectiveScale: number
  readonly displayWidth: number
  readonly displayHeight: number
  readonly clampedDpr: number
  readonly backingWidth: number
  readonly backingHeight: number
  readonly renderScaleX: number
  readonly renderScaleY: number
}

export interface ScaledToolSizes {
  readonly imageScale: number
  readonly strokeWidth: number
  readonly fontSize: number
  readonly calloutRadius: number
  readonly mosaicBlockSize: number
}

export type AnnotationEngineErrorCode =
  | AnnotationDimensionErrorCode
  | 'CANVAS_TAINTED'
  | 'CANVAS_UNAVAILABLE'
  | 'EXPORT_TOO_LARGE'
  | 'EXPORT_FAILED'

export class AnnotationEngineError extends Error {
  readonly code: AnnotationEngineErrorCode

  constructor(code: AnnotationEngineErrorCode, message: string) {
    super(message)
    this.name = 'AnnotationEngineError'
    this.code = code
  }
}

export interface AnnotatedImageExportResult {
  readonly mimeType: ExportMimeType
  readonly ext: 'png' | 'jpg'
  readonly fileName: string
  readonly base64Data: string
  readonly dataUrl: string
  readonly byteSize: number
  readonly width: number
  readonly height: number
  readonly downgradedToJpeg: boolean
  readonly jpegQuality?: number
}
