import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent
} from 'react'
import type { StagedAttachment } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { primeSessionAttachmentPreview } from '../../utils/attachmentPreviewCache'
import {
  createManagedObjectUrlPool,
  exportAnnotatedImage,
  extractCleanImagePixels,
  releaseCanvasBitmap,
  renderAnnotationScene,
  type ManagedObjectUrlPool,
  type PixelBufferLike
} from '../../utils/imageAnnotation/annotationCanvasRenderer'
import {
  appendPenPoint,
  clampViewportZoom,
  clientPointToImagePoint,
  computeViewportMetrics,
  getNextCalloutNumber,
  isMeaningfulAnnotationOp,
  normalizeRectFromPoints,
  resolveScaledToolSizes,
  validateAnnotatableImageDimensions
} from '../../utils/imageAnnotation/annotationGeometry'
import {
  canRedoAnnotation,
  canUndoAnnotation,
  clearAnnotations,
  createAnnotationHistory,
  isAnnotationDirty,
  pushAnnotationOp,
  redoAnnotation,
  resetAnnotationHistory,
  undoAnnotation,
  type AnnotationHistoryState
} from '../../utils/imageAnnotation/annotationHistory'
import {
  ANNOTATION_TOOLS,
  AnnotationEngineError,
  DEFAULT_ANNOTATION_COLOR,
  DEFAULT_STROKE_PRESET,
  type AnnotationOp,
  type AnnotationStrokePreset,
  type AnnotationTool,
  type ExportChannelMode,
  type ImagePoint,
  type ViewportMetrics
} from '../../utils/imageAnnotation/annotationTypes'

export interface PendingTextAnnotation {
  readonly id?: string
  readonly position: ImagePoint
  readonly value: string
  readonly fontSize: number
  readonly color: string
}

export interface PendingTextCommitDeps {
  readonly pendingTextRef: { current: PendingTextAnnotation | null }
  readonly setPendingText: (next: PendingTextAnnotation | null) => void
  readonly pushOp: (op: AnnotationOp) => void
  readonly createId?: () => string
}

/**
 * Atomically consumes pendingTextRef and pushes at most one TextAnnotationOp.
 * Guarantees idempotency when synchronous stage.focus() -> textarea.onBlur and
 * same-tick pointerdown/save/tool-switch paths both attempt to commit.
 */
export function commitPendingTextFromRef(
  deps: PendingTextCommitDeps,
  overrideText?: string
): AnnotationOp | null {
  const current = deps.pendingTextRef.current
  if (!current) return null
  deps.pendingTextRef.current = null
  deps.setPendingText(null)

  const finalText = (overrideText ?? current.value).trim()
  if (!finalText) return null

  const textOp: AnnotationOp = {
    id: deps.createId ? deps.createId() : createOpId('text'),
    tool: 'text',
    color: current.color,
    position: current.position,
    fontSize: current.fontSize,
    text: finalText
  }
  if (!isMeaningfulAnnotationOp(textOp)) return null
  deps.pushOp(textOp)
  return textOp
}

/**
 * Atomically discards any active pending text annotation without pushing to history.
 */
export function cancelPendingTextFromRef(
  pendingTextRef: { current: PendingTextAnnotation | null },
  setPendingText: (next: PendingTextAnnotation | null) => void
): boolean {
  if (!pendingTextRef.current) return false
  pendingTextRef.current = null
  setPendingText(null)
  return true
}

export interface AnnotatorKeyboardEventLike {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly defaultPrevented?: boolean
  readonly target?: EventTarget | null
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation?: () => void
}

function isTextOverlayElement(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const el = node as {
    classList?: { contains?: (cls: string) => boolean }
    closest?: (selector: string) => unknown
  }
  if (el.classList?.contains?.('annotator-text-input')) return true
  if (typeof el.closest === 'function' && Boolean(el.closest('.annotator-text-overlay'))) {
    return true
  }
  return false
}

export interface AnnotatorWindowKeyDownDeps {
  readonly getState: () => {
    readonly isTextInputOpen: boolean
    readonly isDrawing: boolean
    readonly isDiscardConfirmOpen: boolean
    readonly isDirty: boolean
    readonly isSaving: boolean
    readonly stageElement: EventTarget | null
    readonly canvasElement: EventTarget | null
    readonly spacePressed: boolean
  }
  readonly getActiveElement?: () => { readonly tagName?: string } | EventTarget | null
  readonly onSpacePanStart: () => void
  readonly onCancelText: () => void
  readonly onCancelDraw: () => void
  readonly onDismissDiscardConfirm: () => void
  readonly onPromptDiscard: () => void
  readonly onCloseModal: () => void
  readonly onUndo: () => void
  readonly onRedo: () => void
  readonly onSave: () => void
  readonly onZoomIn: () => void
  readonly onZoomOut: () => void
  readonly onZoomFit: () => void
  readonly onSelectTool: (tool: AnnotationTool) => void
}

/**
 * Window-level capture keydown handler scoped to an open ImageAnnotatorModal.
 * Keeps Ctrl+Z / Ctrl+Y / Ctrl+Enter / 1-6 / Space / Escape functional even when
 * focus drops to document.body or .modal-card (e.g. clicking Clear/Undo buttons
 * that become disabled, or clicking statusbar/backdrop), while strictly yielding
 * to inline text editing & IME composition and never leaking to ChatPane/Lightbox.
 */
export function createAnnotatorWindowKeyDownHandler(
  deps: AnnotatorWindowKeyDownDeps
): (e: AnnotatorKeyboardEventLike) => void {
  return (e: AnnotatorKeyboardEventLike) => {
    if (e.defaultPrevented) return
    if (e.isComposing || e.keyCode === 229) return

    const state = deps.getState()
    const activeEl =
      deps.getActiveElement !== undefined
        ? deps.getActiveElement()
        : typeof document !== 'undefined'
          ? document.activeElement
          : null

    // While the floating text overlay is active and owns the event/focus,
    // yield completely to AnnotatorTextOverlay (typing, IME, Enter, Shift+Enter, Escape, Ctrl+Z).
    if (
      state.isTextInputOpen &&
      (isTextOverlayElement(e.target) || isTextOverlayElement(activeEl))
    ) {
      return
    }

    const activeTagName =
      activeEl && typeof activeEl === 'object' && 'tagName' in activeEl
        ? String((activeEl as { tagName?: string }).tagName ?? '')
        : undefined

    // Spacebar hold for canvas panning (disabled while editing text, confirming discard, saving, or on interactive controls)
    if (e.key === ' ' && !state.isTextInputOpen && !state.isDiscardConfirmOpen && !state.isSaving) {
      const tag = (activeTagName ?? '').toUpperCase()
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && tag !== 'BUTTON' && tag !== 'A') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation?.()
        if (!state.spacePressed) {
          deps.onSpacePanStart()
        }
        return
      }
    }

    // While saving, swallow Escape so it cannot dismiss the modal or leak to Lightbox
    if (state.isSaving && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation?.()
      return
    }

    const focusInStage = Boolean(
      activeEl &&
        state.stageElement &&
        (activeEl === state.stageElement || activeEl === state.canvasElement)
    )

    const action = resolveAnnotatorKeyAction({
      key: e.key,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      isComposing: Boolean(e.isComposing),
      keyCode: e.keyCode,
      isTextInputOpen: state.isTextInputOpen,
      isDrawing: state.isDrawing,
      isDiscardConfirmOpen: state.isDiscardConfirmOpen,
      isDirty: state.isDirty,
      isSaving: state.isSaving,
      activeTagName,
      focusInStage
    })

    if (action.type === 'noop') {
      return
    }

    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation?.()

    switch (action.type) {
      case 'cancel-text':
        deps.onCancelText()
        return
      case 'cancel-draw':
        deps.onCancelDraw()
        return
      case 'dismiss-discard-confirm':
        deps.onDismissDiscardConfirm()
        return
      case 'prompt-discard':
        deps.onPromptDiscard()
        return
      case 'close-modal':
        deps.onCloseModal()
        return
      case 'undo':
        deps.onUndo()
        return
      case 'redo':
        deps.onRedo()
        return
      case 'save':
        deps.onSave()
        return
      case 'zoom-in':
        deps.onZoomIn()
        return
      case 'zoom-out':
        deps.onZoomOut()
        return
      case 'zoom-fit':
        deps.onZoomFit()
        return
      case 'select-tool':
        deps.onSelectTool(action.tool)
        return
    }
  }
}

export interface AnnotatorKeyEventInput {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
  readonly isComposing: boolean
  readonly keyCode?: number
  readonly isTextInputOpen: boolean
  readonly isDrawing: boolean
  readonly isDiscardConfirmOpen: boolean
  readonly isDirty: boolean
  readonly isSaving: boolean
  readonly activeTagName?: string
  readonly focusInStage?: boolean
}

export type AnnotatorKeyAction =
  | { readonly type: 'noop' }
  | { readonly type: 'cancel-text' }
  | { readonly type: 'cancel-draw' }
  | { readonly type: 'dismiss-discard-confirm' }
  | { readonly type: 'prompt-discard' }
  | { readonly type: 'close-modal' }
  | { readonly type: 'undo' }
  | { readonly type: 'redo' }
  | { readonly type: 'save' }
  | { readonly type: 'zoom-in' }
  | { readonly type: 'zoom-out' }
  | { readonly type: 'zoom-fit' }
  | { readonly type: 'select-tool'; readonly tool: AnnotationTool }

/**
 * Pure layered keyboard-isolation resolver for ImageAnnotatorModal.
 * Guarantees IME safety, Escape layer priority (text -> active draw -> discard
 * confirm -> dirty check -> close), Undo/Redo isolation, and Enter save isolation.
 */
export function resolveAnnotatorKeyAction(input: AnnotatorKeyEventInput): AnnotatorKeyAction {
  if (input.isSaving) {
    return { type: 'noop' }
  }
  if (input.isComposing || input.keyCode === 229) {
    return { type: 'noop' }
  }

  const key = input.key
  const lower = key.toLowerCase()
  const mod = input.ctrlKey || input.metaKey

  if (key === 'Escape') {
    if (input.isTextInputOpen) return { type: 'cancel-text' }
    if (input.isDrawing) return { type: 'cancel-draw' }
    if (input.isDiscardConfirmOpen) return { type: 'dismiss-discard-confirm' }
    if (input.isDirty) return { type: 'prompt-discard' }
    return { type: 'close-modal' }
  }

  // While the inline text overlay is active, let the textarea own typing/Undo/Enter.
  if (input.isTextInputOpen) {
    return { type: 'noop' }
  }

  // While discard confirmation banner is visible, avoid accidental edits/saves.
  if (input.isDiscardConfirmOpen) {
    return { type: 'noop' }
  }

  if (mod && !input.altKey) {
    if (lower === 'z' && !input.shiftKey) {
      return { type: 'undo' }
    }
    if (lower === 'y' || (lower === 'z' && input.shiftKey)) {
      return { type: 'redo' }
    }
    if (key === 'Enter') {
      return { type: 'save' }
    }
    if (key === '=' || key === '+') {
      return { type: 'zoom-in' }
    }
    if (key === '-') {
      return { type: 'zoom-out' }
    }
    if (key === '0') {
      return { type: 'zoom-fit' }
    }
  }

  if (key === 'Enter' && !mod && !input.altKey && !input.shiftKey && input.focusInStage) {
    return { type: 'save' }
  }

  if (!mod && !input.altKey && !input.shiftKey) {
    const tag = (input.activeTagName ?? '').toUpperCase()
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      const matchedTool = ANNOTATION_TOOLS.find((t) => t.shortcutKey === key)
      if (matchedTool) {
        return { type: 'select-tool', tool: matchedTool.id }
      }
      if (key === '+' || key === '=') {
        return { type: 'zoom-in' }
      }
      if (key === '-') {
        return { type: 'zoom-out' }
      }
      if (key === '0') {
        return { type: 'zoom-fit' }
      }
    }
  }

  return { type: 'noop' }
}

export interface TextOverlayKeyInput {
  readonly key: string
  readonly shiftKey: boolean
  readonly isComposing: boolean
  readonly keyCode?: number
}

export type TextOverlayKeyAction = 'ignore' | 'cancel' | 'commit' | 'newline'

/**
 * Pure IME-safe key resolver for AnnotatorTextOverlay.
 */
export function resolveTextOverlayKeyAction(input: TextOverlayKeyInput): TextOverlayKeyAction {
  if (input.isComposing || input.keyCode === 229) {
    return 'ignore'
  }
  if (input.key === 'Escape') {
    return 'cancel'
  }
  if (input.key === 'Enter') {
    return input.shiftKey ? 'newline' : 'commit'
  }
  return 'ignore'
}

export interface ImageAnnotatorApplyPayload {
  readonly staged: StagedAttachment
  readonly previewUrl: string
  readonly ops: readonly AnnotationOp[]
}

export interface UseImageAnnotatorOptions {
  readonly open: boolean
  readonly sessionId: string
  readonly imageSrc: string
  readonly originalFileName: string
  readonly initialOps: readonly AnnotationOp[]
  readonly channelMode: ExportChannelMode
  readonly onApply: (payload: ImageAnnotatorApplyPayload) => void
  readonly onClose: () => void
  readonly onError?: (message: string) => void
}

function createOpId(tool: AnnotationTool): string {
  return `${tool}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4]

function findNextZoomStep(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    for (const step of ZOOM_STEPS) {
      if (step > current + 0.02) return step
    }
    return ZOOM_STEPS[ZOOM_STEPS.length - 1]!
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i]! < current - 0.02) return ZOOM_STEPS[i]!
  }
  return ZOOM_STEPS[0]!
}

export function useImageAnnotator(options: UseImageAnnotatorOptions) {
  const {
    open,
    sessionId,
    imageSrc,
    originalFileName,
    initialOps,
    channelMode,
    onApply,
    onClose,
    onError
  } = options

  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const loadedImageRef = useRef<HTMLImageElement | null>(null)
  const cleanPixelsRef = useRef<PixelBufferLike | null>(null)
  const objectUrlPoolRef = useRef<ManagedObjectUrlPool | null>(null)
  const mountedRef = useRef(true)
  const saveSeqRef = useRef(0)
  const draftOpRef = useRef<AnnotationOp | null>(null)
  const pendingTextRef = useRef<PendingTextAnnotation | null>(null)
  const dragStartRef = useRef<ImagePoint | null>(null)
  const activePointerIdRef = useRef<number | null>(null)
  const spacePressedRef = useRef(false)
  const panStateRef = useRef<{
    pointerId: number
    startClientX: number
    startClientY: number
    startScrollLeft: number
    startScrollTop: number
  } | null>(null)

  const [tool, setTool] = useState<AnnotationTool>('arrow')
  const [color, setColor] = useState<string>(DEFAULT_ANNOTATION_COLOR)
  const [strokePreset, setStrokePreset] = useState<AnnotationStrokePreset>(DEFAULT_STROKE_PRESET)
  const [history, setHistory] = useState<AnnotationHistoryState>(() =>
    createAnnotationHistory(initialOps)
  )
  const [draftOp, setDraftOp] = useState<AnnotationOp | null>(null)
  const [pendingText, setPendingText] = useState<PendingTextAnnotation | null>(null)
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [isSpacePanning, setIsSpacePanning] = useState(false)
  const [isPanDragging, setIsPanDragging] = useState(false)
  const [imageReady, setImageReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 820,
    height: 540
  })
  const [explicitScale, setExplicitScale] = useState<number | undefined>(undefined)

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onApplyRef = useRef(onApply)
  onApplyRef.current = onApply
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const initialOpsRef = useRef(initialOps)
  initialOpsRef.current = initialOps

  if (!objectUrlPoolRef.current) {
    objectUrlPoolRef.current = createManagedObjectUrlPool()
  }

  const setCanvasNode = useCallback((node: HTMLCanvasElement | null) => {
    const prev = canvasRef.current
    if (prev && prev !== node) {
      releaseCanvasBitmap(prev)
    }
    canvasRef.current = node
  }, [])

  const updateDraftOp = useCallback(
    (next: AnnotationOp | null | ((prev: AnnotationOp | null) => AnnotationOp | null)) => {
      if (typeof next === 'function') {
        const resolved = next(draftOpRef.current)
        draftOpRef.current = resolved
        setDraftOp(resolved)
      } else {
        draftOpRef.current = next
        setDraftOp(next)
      }
    },
    []
  )

  const updatePendingText = useCallback(
    (
      next:
        | PendingTextAnnotation
        | null
        | ((prev: PendingTextAnnotation | null) => PendingTextAnnotation | null)
    ) => {
      if (typeof next === 'function') {
        const resolved = next(pendingTextRef.current)
        pendingTextRef.current = resolved
        setPendingText(resolved)
      } else {
        pendingTextRef.current = next
        setPendingText(next)
      }
    },
    []
  )

  useEffect(() => {
    mountedRef.current = true
    const pool = objectUrlPoolRef.current
    return () => {
      mountedRef.current = false
      pool?.revokeAll()
      releaseCanvasBitmap(canvasRef.current)
      cleanPixelsRef.current = null
      loadedImageRef.current = null
    }
  }, [])

  // Measure available stage dimensions via ResizeObserver
  useEffect(() => {
    if (!open) return
    const stage = stageRef.current
    if (!stage) return

    const updateSize = () => {
      const rect = stage.getBoundingClientRect()
      const nextW = Math.max(240, Math.floor(rect.width - 32))
      const nextH = Math.max(180, Math.floor(rect.height - 32))
      setStageSize((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
      )
    }

    updateSize()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(updateSize)
      observer.observe(stage)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', updateSize)
    return () => window.removeEventListener('resize', updateSize)
  }, [open])

  // Load source image, validate anti-OOM dimensions, and reset editor session state
  useEffect(() => {
    const pool = objectUrlPoolRef.current
    const initialCanvas = canvasRef.current
    if (!open || !imageSrc) {
      pool?.revokeAll()
      cleanPixelsRef.current = null
      loadedImageRef.current = null
      releaseCanvasBitmap(initialCanvas)
      setImageReady(false)
      setNaturalSize(null)
      updateDraftOp(null)
      updatePendingText(null)
      setDiscardConfirmOpen(false)
      setLoadError(null)
      return
    }

    let cancelled = false
    setImageReady(false)
    setLoadError(null)
    setNaturalSize(null)
    updateDraftOp(null)
    updatePendingText(null)
    setDiscardConfirmOpen(false)
    setExplicitScale(undefined)
    setHistory((prev) => resetAnnotationHistory(prev, initialOpsRef.current))
    cleanPixelsRef.current = null
    loadedImageRef.current = null
    pool?.revokeAll()

    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      if (cancelled || !mountedRef.current) return
      const validation = validateAnnotatableImageDimensions(img.naturalWidth, img.naturalHeight)
      if (!validation.ok) {
        setLoadError(validation.message)
        if (onErrorRef.current) {
          onErrorRef.current(validation.message)
        } else {
          pushToast({
            id: 'annotator-oom-blocked',
            tone: 'error',
            message: validation.message,
            durationMs: 4200
          })
        }
        onCloseRef.current()
        return
      }
      loadedImageRef.current = img
      setNaturalSize({ width: validation.width, height: validation.height })
      setImageReady(true)
    }
    img.onerror = () => {
      if (cancelled || !mountedRef.current) return
      const msg = '图片加载失败或文件已损坏，无法进入标注模式。'
      setLoadError(msg)
      if (onErrorRef.current) {
        onErrorRef.current(msg)
      } else {
        pushToast({
          id: 'annotator-load-failed',
          tone: 'error',
          message: msg,
          durationMs: 3600
        })
      }
      onCloseRef.current()
    }
    img.src = imageSrc

    return () => {
      cancelled = true
      img.onload = null
      img.onerror = null
      pool?.revokeAll()
      cleanPixelsRef.current = null
      loadedImageRef.current = null
    }
  }, [open, imageSrc, updateDraftOp, updatePendingText])

  // Track Spacebar hold for canvas panning (disabled while editing text)
  useEffect(() => {
    if (!open) return
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space' || e.key === ' ') {
        spacePressedRef.current = false
        setIsSpacePanning(false)
        setIsPanDragging(false)
        panStateRef.current = null
      }
    }
    const handleBlur = () => {
      spacePressedRef.current = false
      setIsSpacePanning(false)
      setIsPanDragging(false)
      panStateRef.current = null
    }
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleBlur)
    }
  }, [open])

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1

  const viewportMetrics: ViewportMetrics | null = useMemo(() => {
    if (!naturalSize) return null
    return computeViewportMetrics({
      naturalWidth: naturalSize.width,
      naturalHeight: naturalSize.height,
      stageWidth: stageSize.width,
      stageHeight: stageSize.height,
      scale: explicitScale,
      devicePixelRatio: dpr
    })
  }, [naturalSize, stageSize.width, stageSize.height, explicitScale, dpr])

  const ensureCleanPixels = useCallback((): PixelBufferLike | null => {
    if (cleanPixelsRef.current) return cleanPixelsRef.current
    const img = loadedImageRef.current
    if (!img || !naturalSize) return null
    try {
      const pixels = extractCleanImagePixels(img, naturalSize.width, naturalSize.height)
      cleanPixelsRef.current = pixels
      return pixels
    } catch (err) {
      if (err instanceof AnnotationEngineError && err.code === 'CANVAS_TAINTED') {
        pushToast({
          id: 'annotator-canvas-tainted',
          tone: 'error',
          message: err.message,
          durationMs: 3600
        })
      }
      return null
    }
  }, [naturalSize])

  // Repaint HiDPI interactive canvas whenever scene state updates
  useEffect(() => {
    if (!open || !imageReady || !naturalSize || !viewportMetrics) return
    const canvas = canvasRef.current
    const img = loadedImageRef.current
    if (!canvas || !img) return

    if (canvas.width !== viewportMetrics.backingWidth) {
      canvas.width = viewportMetrics.backingWidth
    }
    if (canvas.height !== viewportMetrics.backingHeight) {
      canvas.height = viewportMetrics.backingHeight
    }

    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const needsMosaic =
      history.present.some((op) => op.tool === 'mosaic') || draftOp?.tool === 'mosaic'
    const cleanPixels = needsMosaic ? ensureCleanPixels() : cleanPixelsRef.current

    renderAnnotationScene({
      ctx,
      image: img,
      naturalWidth: naturalSize.width,
      naturalHeight: naturalSize.height,
      ops: history.present,
      draftOp,
      backingWidth: viewportMetrics.backingWidth,
      backingHeight: viewportMetrics.backingHeight,
      scaleX: viewportMetrics.renderScaleX,
      scaleY: viewportMetrics.renderScaleY,
      cleanSourcePixels: cleanPixels
    })
  }, [open, imageReady, naturalSize, viewportMetrics, history.present, draftOp, ensureCleanPixels])

  const commitPendingText = useCallback((overrideText?: string): AnnotationOp | null => {
    return commitPendingTextFromRef(
      {
        pendingTextRef,
        setPendingText,
        pushOp: (op) => setHistory((prev) => pushAnnotationOp(prev, op))
      },
      overrideText
    )
  }, [])

  const cancelPendingText = useCallback(() => {
    cancelPendingTextFromRef(pendingTextRef, setPendingText)
  }, [])

  const updatePendingTextValue = useCallback(
    (nextValue: string) => {
      updatePendingText((prev) => (prev ? { ...prev, value: nextValue } : null))
    },
    [updatePendingText]
  )

  const handleSelectTool = useCallback(
    (nextTool: AnnotationTool) => {
      if (pendingTextRef.current) {
        commitPendingText()
      }
      updateDraftOp(null)
      dragStartRef.current = null
      setTool(nextTool)
    },
    [commitPendingText, updateDraftOp]
  )

  const handleSelectColor = useCallback(
    (nextColor: string) => {
      setColor(nextColor)
      updatePendingText((prev) => (prev ? { ...prev, color: nextColor } : null))
    },
    [updatePendingText]
  )

  const handleSelectStrokePreset = useCallback(
    (nextPreset: AnnotationStrokePreset) => {
      setStrokePreset(nextPreset)
      if (naturalSize) {
        const sizes = resolveScaledToolSizes(nextPreset, naturalSize.width, naturalSize.height)
        updatePendingText((prev) => (prev ? { ...prev, fontSize: sizes.fontSize } : null))
      }
    },
    [naturalSize, updatePendingText]
  )

  const handleUndo = useCallback(() => {
    setDiscardConfirmOpen(false)
    updateDraftOp(null)
    setHistory((prev) => undoAnnotation(prev))
  }, [updateDraftOp])

  const handleRedo = useCallback(() => {
    setDiscardConfirmOpen(false)
    updateDraftOp(null)
    setHistory((prev) => redoAnnotation(prev))
  }, [updateDraftOp])

  const handleClearAll = useCallback(() => {
    if (pendingTextRef.current) {
      cancelPendingText()
    }
    updateDraftOp(null)
    setHistory((prev) => clearAnnotations(prev))
  }, [cancelPendingText, updateDraftOp])

  const handleZoomIn = useCallback(() => {
    if (!viewportMetrics) return
    const next = findNextZoomStep(viewportMetrics.effectiveScale, 1)
    setExplicitScale(clampViewportZoom(next, viewportMetrics.fitScale))
  }, [viewportMetrics])

  const handleZoomOut = useCallback(() => {
    if (!viewportMetrics) return
    const next = findNextZoomStep(viewportMetrics.effectiveScale, -1)
    setExplicitScale(clampViewportZoom(next, viewportMetrics.fitScale))
  }, [viewportMetrics])

  const handleZoomFit = useCallback(() => {
    setExplicitScale(undefined)
  }, [])

  const handleZoomActual = useCallback(() => {
    if (!viewportMetrics) return
    setExplicitScale(clampViewportZoom(1, viewportMetrics.fitScale))
  }, [viewportMetrics])

  const handleStageWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      if (!viewportMetrics || !(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
      const next = clampViewportZoom(
        viewportMetrics.effectiveScale * factor,
        viewportMetrics.fitScale
      )
      setExplicitScale(next)
    },
    [viewportMetrics]
  )

  const handleCanvasPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (saving || !imageReady || !naturalSize || !viewportMetrics) return
      if (e.button !== 0) return

      setDiscardConfirmOpen(false)

      // Focus stage so subsequent keyboard shortcuts stay scoped to the modal
      stageRef.current?.focus({ preventScroll: true })

      if (spacePressedRef.current && stageRef.current) {
        panStateRef.current = {
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startScrollLeft: stageRef.current.scrollLeft,
          startScrollTop: stageRef.current.scrollTop
        }
        setIsPanDragging(true)
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
        } catch {
          // ignore pointer capture failures in synthetic environments
        }
        return
      }

      const canvas = canvasRef.current
      if (!canvas) return
      const rect = canvas.getBoundingClientRect()
      const imgPoint = clientPointToImagePoint(
        e.clientX,
        e.clientY,
        rect,
        naturalSize.width,
        naturalSize.height
      )
      const sizes = resolveScaledToolSizes(strokePreset, naturalSize.width, naturalSize.height)

      if (tool === 'text') {
        if (pendingTextRef.current) {
          commitPendingText()
        }
        updatePendingText({
          id: createOpId('text'),
          position: imgPoint,
          value: '',
          fontSize: sizes.fontSize,
          color
        })
        return
      }

      if (pendingTextRef.current) {
        commitPendingText()
      }

      if (tool === 'number') {
        const nextIndex = getNextCalloutNumber(history.present)
        const numberOp: AnnotationOp = {
          id: createOpId('number'),
          tool: 'number',
          color,
          index: nextIndex,
          center: imgPoint,
          radius: sizes.calloutRadius
        }
        setHistory((prev) => pushAnnotationOp(prev, numberOp))
        return
      }

      dragStartRef.current = imgPoint
      activePointerIdRef.current = e.pointerId
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        // ignore pointer capture failures
      }

      if (tool === 'arrow') {
        updateDraftOp({
          id: createOpId('arrow'),
          tool: 'arrow',
          color,
          strokeWidth: sizes.strokeWidth,
          start: imgPoint,
          end: imgPoint
        })
      } else if (tool === 'rect') {
        updateDraftOp({
          id: createOpId('rect'),
          tool: 'rect',
          color,
          strokeWidth: sizes.strokeWidth,
          x: imgPoint.x,
          y: imgPoint.y,
          width: 0,
          height: 0
        })
      } else if (tool === 'mosaic') {
        ensureCleanPixels()
        updateDraftOp({
          id: createOpId('mosaic'),
          tool: 'mosaic',
          x: imgPoint.x,
          y: imgPoint.y,
          width: 0,
          height: 0,
          blockSize: sizes.mosaicBlockSize
        })
      } else if (tool === 'pen') {
        updateDraftOp({
          id: createOpId('pen'),
          tool: 'pen',
          color,
          strokeWidth: sizes.strokeWidth,
          points: [imgPoint]
        })
      }
    },
    [
      saving,
      imageReady,
      naturalSize,
      viewportMetrics,
      strokePreset,
      tool,
      color,
      commitPendingText,
      updatePendingText,
      history.present,
      ensureCleanPixels,
      updateDraftOp
    ]
  )

  const handleCanvasPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (panStateRef.current && stageRef.current) {
        const pan = panStateRef.current
        if (pan.pointerId === e.pointerId) {
          stageRef.current.scrollLeft = pan.startScrollLeft - (e.clientX - pan.startClientX)
          stageRef.current.scrollTop = pan.startScrollTop - (e.clientY - pan.startClientY)
        }
        return
      }

      if (
        !dragStartRef.current ||
        activePointerIdRef.current !== e.pointerId ||
        !naturalSize ||
        !viewportMetrics
      ) {
        return
      }

      const canvas = canvasRef.current
      if (!canvas) return
      const rect = canvas.getBoundingClientRect()
      const currentPt = clientPointToImagePoint(
        e.clientX,
        e.clientY,
        rect,
        naturalSize.width,
        naturalSize.height
      )
      const startPt = dragStartRef.current
      const bounds = { width: naturalSize.width, height: naturalSize.height }

      updateDraftOp((prev) => {
        if (!prev) return null
        switch (prev.tool) {
          case 'arrow':
            return { ...prev, end: currentPt }
          case 'rect': {
            const box = normalizeRectFromPoints(startPt, currentPt, {
              square: e.shiftKey,
              bounds
            })
            return { ...prev, ...box }
          }
          case 'mosaic': {
            const box = normalizeRectFromPoints(startPt, currentPt, {
              square: e.shiftKey,
              bounds
            })
            return { ...prev, ...box }
          }
          case 'pen': {
            const nextPoints = appendPenPoint(
              prev.points,
              currentPt,
              viewportMetrics.effectiveScale
            )
            if (nextPoints === prev.points) return prev
            return { ...prev, points: nextPoints }
          }
          default:
            return prev
        }
      })
    },
    [naturalSize, viewportMetrics, updateDraftOp]
  )

  const finishActiveDrawing = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>, commit: boolean) => {
      if (panStateRef.current && panStateRef.current.pointerId === e.pointerId) {
        panStateRef.current = null
        setIsPanDragging(false)
        try {
          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId)
          }
        } catch {
          // ignore release errors
        }
        return
      }

      if (activePointerIdRef.current !== e.pointerId) return
      activePointerIdRef.current = null
      dragStartRef.current = null
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      } catch {
        // ignore release errors
      }

      const finished = draftOpRef.current
      updateDraftOp(null)
      if (commit && finished && isMeaningfulAnnotationOp(finished)) {
        setHistory((h) => pushAnnotationOp(h, finished))
      }
    },
    [updateDraftOp]
  )

  const handleCanvasPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => finishActiveDrawing(e, true),
    [finishActiveDrawing]
  )

  const handleCanvasPointerCancel = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => finishActiveDrawing(e, false),
    [finishActiveDrawing]
  )

  const dirty = useMemo(
    () => isAnnotationDirty(history) || Boolean(pendingText && pendingText.value.trim().length > 0),
    [history, pendingText]
  )

  const requestClose = useCallback(() => {
    if (saving) return
    if (pendingTextRef.current) {
      cancelPendingText()
      return
    }
    if (draftOpRef.current) {
      updateDraftOp(null)
      dragStartRef.current = null
      activePointerIdRef.current = null
      return
    }
    if (discardConfirmOpen) {
      setDiscardConfirmOpen(false)
      return
    }
    if (dirty) {
      setDiscardConfirmOpen(true)
      return
    }
    onCloseRef.current()
  }, [saving, cancelPendingText, discardConfirmOpen, dirty, updateDraftOp])

  const confirmDiscardAndClose = useCallback(() => {
    if (saving) return
    setDiscardConfirmOpen(false)
    cancelPendingText()
    updateDraftOp(null)
    onCloseRef.current()
  }, [saving, cancelPendingText, updateDraftOp])

  const dismissDiscardConfirm = useCallback(() => {
    setDiscardConfirmOpen(false)
  }, [])

  const handleSave = useCallback(async () => {
    if (saving || !imageReady || !naturalSize || !loadedImageRef.current) return

    let finalOps = history.present
    if (pendingTextRef.current) {
      const committed = commitPendingText()
      if (committed) {
        finalOps = [...finalOps, committed]
      }
    }

    const seq = ++saveSeqRef.current
    setSaving(true)
    setDiscardConfirmOpen(false)

    try {
      const needsMosaic = finalOps.some((op) => op.tool === 'mosaic')
      const cleanPixels = needsMosaic ? ensureCleanPixels() : cleanPixelsRef.current

      const exported = await exportAnnotatedImage({
        image: loadedImageRef.current,
        naturalWidth: naturalSize.width,
        naturalHeight: naturalSize.height,
        ops: finalOps,
        originalFileName,
        channelMode,
        cleanSourcePixels: cleanPixels
      })

      if (!mountedRef.current || saveSeqRef.current !== seq) return

      if (exported.downgradedToJpeg) {
        pushToast({
          id: 'annotator-jpeg-fallback',
          tone: 'info',
          message: `PNG 超出通道体积上限，已自动转为高画质 JPEG（质量 ${Math.round((exported.jpegQuality ?? 0.92) * 100)}%）保存。`,
          durationMs: 3600
        })
      }

      const staged = await transport.stageImageAttachment({
        sessionId,
        fileName: exported.fileName,
        mimeType: exported.mimeType,
        base64Data: exported.dataUrl
      })

      if (!mountedRef.current || saveSeqRef.current !== seq) return

      primeSessionAttachmentPreview(sessionId, staged.absPath, exported.dataUrl)
      onApplyRef.current({
        staged,
        previewUrl: exported.dataUrl,
        ops: finalOps
      })
      onCloseRef.current()
    } catch (err) {
      if (!mountedRef.current || saveSeqRef.current !== seq) return
      const message =
        err instanceof Error ? err.message : '保存标注图片失败，请稍后重试。'
      if (onErrorRef.current) {
        onErrorRef.current(message)
      } else {
        pushToast({
          id: 'annotator-export-error',
          tone: 'error',
          message,
          durationMs: 4200
        })
      }
    } finally {
      if (mountedRef.current && saveSeqRef.current === seq) {
        setSaving(false)
      }
    }
  }, [
    saving,
    imageReady,
    naturalSize,
    history.present,
    commitPendingText,
    ensureCleanPixels,
    originalFileName,
    channelMode,
    sessionId
  ])

  const windowKeyDownRef = useRef<(e: KeyboardEvent) => void>(() => {})
  windowKeyDownRef.current = createAnnotatorWindowKeyDownHandler({
    getState: () => ({
      isTextInputOpen: Boolean(pendingTextRef.current),
      isDrawing: Boolean(draftOpRef.current),
      isDiscardConfirmOpen: discardConfirmOpen,
      isDirty: dirty,
      isSaving: saving,
      stageElement: stageRef.current,
      canvasElement: canvasRef.current,
      spacePressed: spacePressedRef.current
    }),
    onSpacePanStart: () => {
      spacePressedRef.current = true
      setIsSpacePanning(true)
    },
    onCancelText: cancelPendingText,
    onCancelDraw: () => {
      updateDraftOp(null)
      dragStartRef.current = null
      activePointerIdRef.current = null
    },
    onDismissDiscardConfirm: () => setDiscardConfirmOpen(false),
    onPromptDiscard: () => setDiscardConfirmOpen(true),
    onCloseModal: () => onCloseRef.current(),
    onUndo: handleUndo,
    onRedo: handleRedo,
    onSave: () => {
      void handleSave()
    },
    onZoomIn: handleZoomIn,
    onZoomOut: handleZoomOut,
    onZoomFit: handleZoomFit,
    onSelectTool: handleSelectTool
  })

  // Attach capture-phase window keydown listener while modal is open so shortcuts stay
  // active even when focus drops to document.body / .modal-card (e.g. after disabled Clear/Undo).
  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onWindowKeyDown = (e: KeyboardEvent) => {
      windowKeyDownRef.current(e)
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown, true)
    }
  }, [open])

  return {
    stageRef,
    canvasRef,
    setCanvasNode,
    tool,
    color,
    strokePreset,
    ops: history.present,
    opCount: history.present.length,
    canUndo: canUndoAnnotation(history),
    canRedo: canRedoAnnotation(history),
    dirty,
    saving,
    imageReady,
    loadError,
    naturalSize,
    viewportMetrics,
    pendingText,
    discardConfirmOpen,
    isSpacePanning,
    isPanDragging,
    isFitScale: explicitScale === undefined,
    setStrokePreset,
    handleSelectStrokePreset,
    handleSelectTool,
    handleSelectColor,
    handleUndo,
    handleRedo,
    handleClearAll,
    handleZoomIn,
    handleZoomOut,
    handleZoomFit,
    handleZoomActual,
    handleStageWheel,
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    handleCanvasPointerUp,
    handleCanvasPointerCancel,
    updatePendingTextValue,
    commitPendingText,
    cancelPendingText,
    requestClose,
    confirmDiscardAndClose,
    dismissDiscardConfirm,
    handleSave
  }
}
