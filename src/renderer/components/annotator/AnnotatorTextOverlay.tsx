import React, { useEffect, useRef } from 'react'
import { clamp, imagePointToCssPoint } from '../../utils/imageAnnotation/annotationGeometry'
import type { ViewportMetrics } from '../../utils/imageAnnotation/annotationTypes'
import {
  resolveTextOverlayKeyAction,
  type PendingTextAnnotation
} from './useImageAnnotator'

export interface AnnotatorTextOverlayProps {
  readonly pendingText: PendingTextAnnotation
  readonly viewportMetrics: ViewportMetrics
  readonly onChange: (nextValue: string) => void
  readonly onCommit: (overrideText?: string) => void
  readonly onCancel: () => void
}

export const AnnotatorTextOverlay: React.FC<AnnotatorTextOverlayProps> = ({
  pendingText,
  viewportMetrics,
  onChange,
  onCommit,
  onCancel
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const settledRef = useRef(false)

  useEffect(() => {
    settledRef.current = false
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [pendingText.id, pendingText.position.x, pendingText.position.y])

  const cssPos = imagePointToCssPoint(
    pendingText.position,
    viewportMetrics.naturalWidth,
    viewportMetrics.naturalHeight,
    viewportMetrics.displayWidth,
    viewportMetrics.displayHeight
  )

  const displayFontSize = Math.max(
    12,
    Math.min(48, Math.round(pendingText.fontSize * viewportMetrics.effectiveScale))
  )
  const minBoxWidth = Math.min(200, Math.max(120, viewportMetrics.displayWidth - 12))
  const left = clamp(cssPos.x, 4, Math.max(4, viewportMetrics.displayWidth - minBoxWidth - 4))
  const top = clamp(cssPos.y, 4, Math.max(4, viewportMetrics.displayHeight - displayFontSize * 2 - 16))
  const maxWidth = Math.max(120, viewportMetrics.displayWidth - left - 6)

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Isolate all keystrokes inside the floating text input from modal & composer shortcuts
    e.stopPropagation()

    const action = resolveTextOverlayKeyAction({
      key: e.key,
      shiftKey: e.shiftKey,
      isComposing: composingRef.current || e.nativeEvent.isComposing,
      keyCode: e.keyCode
    })

    if (action === 'cancel') {
      e.preventDefault()
      e.nativeEvent.stopPropagation()
      settledRef.current = true
      onCancel()
    } else if (action === 'commit') {
      e.preventDefault()
      e.nativeEvent.stopPropagation()
      settledRef.current = true
      onCommit(e.currentTarget.value)
    } else if (e.key === 'Escape') {
      // During IME composition (including Windows Chromium keyCode 229), stop native
      // bubbling so window-level modalEscapeStack never dismisses the modal or text box.
      e.nativeEvent.stopPropagation()
    }
  }

  const handleBlur = (e: React.FocusEvent<HTMLTextAreaElement>) => {
    if (settledRef.current) return
    settledRef.current = true
    const currentValue = e.currentTarget?.value ?? pendingText.value
    if (currentValue.trim().length > 0) {
      onCommit(currentValue)
    } else {
      onCancel()
    }
  }

  return (
    <div
      className="annotator-text-overlay"
      style={{
        left: `${left}px`,
        top: `${top}px`,
        maxWidth: `${maxWidth}px`
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <textarea
        ref={textareaRef}
        className="annotator-text-input"
        rows={1}
        value={pendingText.value}
        placeholder="输入标注文字… (Enter 确认，Shift+Enter 换行，Esc 取消)"
        aria-label="输入标注文字"
        style={{
          color: pendingText.color,
          fontSize: `${displayFontSize}px`,
          minWidth: `${minBoxWidth}px`,
          maxWidth: `${maxWidth}px`
        }}
        onChange={(e) => onChange(e.target.value)}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
        }}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
      />
      <div className="annotator-text-hint">Enter 确认 · Shift+Enter 换行 · Esc 取消</div>
    </div>
  )
}
