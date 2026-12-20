import React from 'react'
import {
  ArrowUpRight,
  Check,
  Eraser,
  Grid3x3,
  Hash,
  Loader2,
  Maximize2,
  Pencil,
  Redo2,
  RotateCcw,
  Square,
  Type,
  Undo2,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import {
  ANNOTATION_COLOR_PALETTE,
  ANNOTATION_STROKE_PRESETS,
  ANNOTATION_TOOLS,
  type AnnotationStrokePreset,
  type AnnotationTool
} from '../../utils/imageAnnotation/annotationTypes'

export interface AnnotatorToolbarProps {
  readonly activeTool: AnnotationTool
  readonly activeColor: string
  readonly activeStrokePreset: AnnotationStrokePreset
  readonly zoomPercent: number
  readonly isFitScale: boolean
  readonly canUndo: boolean
  readonly canRedo: boolean
  readonly hasOps: boolean
  readonly hasOriginalToRestore: boolean
  readonly saving: boolean
  readonly imageReady: boolean
  readonly onSelectTool: (tool: AnnotationTool) => void
  readonly onSelectColor: (color: string) => void
  readonly onSelectStrokePreset: (preset: AnnotationStrokePreset) => void
  readonly onUndo: () => void
  readonly onRedo: () => void
  readonly onClearAll: () => void
  readonly onZoomOut: () => void
  readonly onZoomIn: () => void
  readonly onZoomFit: () => void
  readonly onZoomActual: () => void
  readonly onRestoreOriginal?: () => void
  readonly onSave: () => void
  readonly onCancel: () => void
}

const STROKE_PRESET_ORDER: readonly AnnotationStrokePreset[] = ['sm', 'md', 'lg']

function renderToolIcon(tool: AnnotationTool): React.ReactNode {
  switch (tool) {
    case 'arrow':
      return <ArrowUpRight size={15} />
    case 'rect':
      return <Square size={14} />
    case 'pen':
      return <Pencil size={14} />
    case 'number':
      return <Hash size={14} />
    case 'text':
      return <Type size={14} />
    case 'mosaic':
      return <Grid3x3 size={14} />
  }
}

export const AnnotatorToolbar: React.FC<AnnotatorToolbarProps> = ({
  activeTool,
  activeColor,
  activeStrokePreset,
  zoomPercent,
  isFitScale,
  canUndo,
  canRedo,
  hasOps,
  hasOriginalToRestore,
  saving,
  imageReady,
  onSelectTool,
  onSelectColor,
  onSelectStrokePreset,
  onUndo,
  onRedo,
  onClearAll,
  onZoomOut,
  onZoomIn,
  onZoomFit,
  onZoomActual,
  onRestoreOriginal,
  onSave,
  onCancel
}) => {
  // Prevent toolbar mouse clicks from prematurely blurring an active text overlay
  // or stealing focus onto Undo/Redo/Clear buttons that immediately become disabled.
  const preventFocusSteal = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
  }

  return (
    <div className="annotator-toolbar" role="toolbar" aria-label="图片标注工具栏">
      {/* 6 Vector Drawing Tools */}
      <div className="annotator-toolbar-group" aria-label="标注工具">
        {ANNOTATION_TOOLS.map((item) => {
          const isActive = activeTool === item.id
          return (
            <button
              key={item.id}
              type="button"
              className={`annotator-tool-btn${isActive ? ' is-active' : ''}`}
              aria-pressed={isActive}
              title={`${item.label} (${item.shortcutKey})`}
              disabled={saving}
              onMouseDown={preventFocusSteal}
              onClick={() => onSelectTool(item.id)}
            >
              {renderToolIcon(item.id)}
              <span className="annotator-tool-label">{item.label}</span>
            </button>
          )
        })}
      </div>

      <span className="annotator-toolbar-divider" aria-hidden="true" />

      {/* Color Swatches */}
      <div className="annotator-toolbar-group annotator-color-group" aria-label="标注颜色">
        {ANNOTATION_COLOR_PALETTE.map((swatch) => {
          const isActive = activeColor.toLowerCase() === swatch.value.toLowerCase()
          return (
            <button
              key={swatch.value}
              type="button"
              className={`annotator-color-swatch${isActive ? ' is-active' : ''}${
                swatch.value === '#ffffff' ? ' is-light' : ''
              }`}
              title={`颜色：${swatch.label}`}
              aria-label={`选择颜色：${swatch.label}`}
              aria-pressed={isActive}
              disabled={saving}
              onMouseDown={preventFocusSteal}
              onClick={() => onSelectColor(swatch.value)}
            >
              <span
                className="annotator-color-dot"
                style={{ backgroundColor: swatch.value }}
              />
            </button>
          )
        })}
      </div>

      {/* Stroke / Size Presets */}
      <div className="annotator-toolbar-group annotator-stroke-group" aria-label="线宽与字号">
        {STROKE_PRESET_ORDER.map((presetId) => {
          const cfg = ANNOTATION_STROKE_PRESETS[presetId]
          const isActive = activeStrokePreset === presetId
          return (
            <button
              key={presetId}
              type="button"
              className={`annotator-size-btn${isActive ? ' is-active' : ''}`}
              aria-pressed={isActive}
              title={`尺寸：${cfg.label}`}
              disabled={saving}
              onMouseDown={preventFocusSteal}
              onClick={() => onSelectStrokePreset(presetId)}
            >
              {cfg.label}
            </button>
          )
        })}
      </div>

      <span className="annotator-toolbar-divider" aria-hidden="true" />

      {/* History Controls */}
      <div className="annotator-toolbar-group" aria-label="历史操作">
        <button
          type="button"
          className="icon-btn annotator-icon-btn"
          title="撤销 (Ctrl+Z)"
          aria-label="撤销标注"
          disabled={saving || !canUndo}
          onMouseDown={preventFocusSteal}
          onClick={onUndo}
        >
          <Undo2 size={14} />
        </button>
        <button
          type="button"
          className="icon-btn annotator-icon-btn"
          title="重做 (Ctrl+Y)"
          aria-label="重做标注"
          disabled={saving || !canRedo}
          onMouseDown={preventFocusSteal}
          onClick={onRedo}
        >
          <Redo2 size={14} />
        </button>
        <button
          type="button"
          className="icon-btn annotator-icon-btn"
          title="清空全部标注（可撤销）"
          aria-label="清空全部标注"
          disabled={saving || !hasOps}
          onMouseDown={preventFocusSteal}
          onClick={onClearAll}
        >
          <Eraser size={14} />
        </button>
      </div>

      <span className="annotator-toolbar-divider" aria-hidden="true" />

      {/* Viewport Zoom Controls */}
      <div className="annotator-toolbar-group annotator-zoom-group" aria-label="画布缩放">
        <button
          type="button"
          className="icon-btn annotator-icon-btn"
          title="缩小 (-)"
          aria-label="缩小画布"
          disabled={saving || !imageReady}
          onMouseDown={preventFocusSteal}
          onClick={onZoomOut}
        >
          <ZoomOut size={14} />
        </button>
        <button
          type="button"
          className={`annotator-zoom-readout${isFitScale ? ' is-fit' : ''}`}
          title="点击切换适应窗口 / 100% 原尺寸"
          disabled={saving || !imageReady}
          onMouseDown={preventFocusSteal}
          onClick={isFitScale ? onZoomActual : onZoomFit}
        >
          {zoomPercent}%
        </button>
        <button
          type="button"
          className="icon-btn annotator-icon-btn"
          title="放大 (+)"
          aria-label="放大画布"
          disabled={saving || !imageReady}
          onMouseDown={preventFocusSteal}
          onClick={onZoomIn}
        >
          <ZoomIn size={14} />
        </button>
        <button
          type="button"
          className={`icon-btn annotator-icon-btn${isFitScale ? ' is-active' : ''}`}
          title="适应窗口 (0)"
          aria-label="适应窗口"
          disabled={saving || !imageReady}
          onMouseDown={preventFocusSteal}
          onClick={onZoomFit}
        >
          <Maximize2 size={13} />
        </button>
      </div>

      {/* Right Action Buttons */}
      <div className="annotator-toolbar-actions">
        {hasOriginalToRestore && onRestoreOriginal && (
          <button
            type="button"
            className="ghost annotator-action-btn"
            title="丢弃所有标注并立即还原为原图"
            disabled={saving}
            onMouseDown={preventFocusSteal}
            onClick={onRestoreOriginal}
          >
            <RotateCcw size={13} />
            <span>还原原图</span>
          </button>
        )}
        <button
          type="button"
          className="ghost annotator-action-btn"
          title="取消 (Esc)"
          disabled={saving}
          onMouseDown={preventFocusSteal}
          onClick={onCancel}
        >
          <X size={13} />
          <span>取消</span>
        </button>
        <button
          type="button"
          className="primary annotator-action-btn annotator-save-btn"
          title="以原图分辨率无损保存并替换草稿附件 (Ctrl+Enter)"
          disabled={saving || !imageReady}
          onMouseDown={preventFocusSteal}
          onClick={onSave}
        >
          {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
          <span>{saving ? '导出中…' : '保存应用'}</span>
        </button>
      </div>
    </div>
  )
}
