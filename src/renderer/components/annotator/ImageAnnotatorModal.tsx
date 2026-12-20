import React from 'react'
import './ImageAnnotatorModal.css'
import { AlertTriangle, Info, Loader2 } from 'lucide-react'
import { useRemoteCapabilities } from '../../stores/remoteHostStore'
import { isAnimatedGifAttachment } from '../../utils/imageAnnotation/annotationGeometry'
import type { AnnotationOp, ExportChannelMode } from '../../utils/imageAnnotation/annotationTypes'
import { ModalShell } from '../ModalShell'
import { AnnotatorTextOverlay } from './AnnotatorTextOverlay'
import { AnnotatorToolbar } from './AnnotatorToolbar'
import {
  useImageAnnotator,
  type ImageAnnotatorApplyPayload
} from './useImageAnnotator'

export interface ImageAnnotatorModalProps {
  readonly open: boolean
  readonly sessionId: string
  readonly imageSrc: string
  readonly originalFileName: string
  readonly mimeType: string
  readonly initialOps: readonly AnnotationOp[]
  readonly hasOriginalToRestore: boolean
  readonly channelModeOverride?: ExportChannelMode
  readonly onApply: (payload: ImageAnnotatorApplyPayload) => void
  readonly onRestoreOriginal?: () => void
  readonly onClose: () => void
}

export const ImageAnnotatorModal: React.FC<ImageAnnotatorModalProps> = ({
  open,
  sessionId,
  imageSrc,
  originalFileName,
  mimeType,
  initialOps,
  hasOriginalToRestore,
  channelModeOverride,
  onApply,
  onRestoreOriginal,
  onClose
}) => {
  const isRemote = useRemoteCapabilities().isRemote
  const channelMode: ExportChannelMode = channelModeOverride ?? (isRemote ? 'remote' : 'local')
  const isGif = isAnimatedGifAttachment(mimeType, originalFileName)

  const annotator = useImageAnnotator({
    open,
    sessionId,
    imageSrc,
    originalFileName,
    initialOps,
    channelMode,
    onApply,
    onClose
  })

  const zoomPercent = annotator.viewportMetrics
    ? Math.round(annotator.viewportMetrics.effectiveScale * 100)
    : 100

  const stageCursorClass = annotator.isPanDragging
    ? 'is-panning-active'
    : annotator.isSpacePanning
      ? 'is-panning-ready'
      : annotator.tool === 'text'
        ? 'is-tool-text'
        : 'is-tool-draw'

  return (
    <ModalShell
      open={open}
      onClose={annotator.requestClose}
      ariaLabel={`标注截图：${originalFileName || '图片附件'}`}
      busy={annotator.saving}
      closeOnBackdrop={!annotator.dirty && !annotator.saving}
      zIndexVar="confirm"
      backdropClassName="annotator-modal-backdrop"
      cardClassName="annotator-modal-card"
    >
      <div className="annotator-modal-shell">
        <AnnotatorToolbar
          activeTool={annotator.tool}
          activeColor={annotator.color}
          activeStrokePreset={annotator.strokePreset}
          zoomPercent={zoomPercent}
          isFitScale={annotator.isFitScale}
          canUndo={annotator.canUndo}
          canRedo={annotator.canRedo}
          hasOps={annotator.opCount > 0}
          hasOriginalToRestore={hasOriginalToRestore}
          saving={annotator.saving}
          imageReady={annotator.imageReady}
          onSelectTool={annotator.handleSelectTool}
          onSelectColor={annotator.handleSelectColor}
          onSelectStrokePreset={annotator.handleSelectStrokePreset}
          onUndo={annotator.handleUndo}
          onRedo={annotator.handleRedo}
          onClearAll={annotator.handleClearAll}
          onZoomOut={annotator.handleZoomOut}
          onZoomIn={annotator.handleZoomIn}
          onZoomFit={annotator.handleZoomFit}
          onZoomActual={annotator.handleZoomActual}
          onRestoreOriginal={
            hasOriginalToRestore && onRestoreOriginal
              ? () => {
                  onRestoreOriginal()
                  onClose()
                }
              : undefined
          }
          onSave={() => void annotator.handleSave()}
          onCancel={annotator.requestClose}
        />

        {isGif && (
          <div className="annotator-banner annotator-banner-info" role="status">
            <Info size={13} />
            <span>GIF 标注后将导出为静态 PNG，原文件不会被覆盖且可一键还原。</span>
          </div>
        )}

        {annotator.discardConfirmOpen && (
          <div className="annotator-banner annotator-banner-warn" role="alert">
            <div className="annotator-banner-warn-text">
              <AlertTriangle size={14} />
              <span>当前有未保存的标注修改，确定放弃并关闭吗？</span>
            </div>
            <div className="annotator-banner-warn-actions">
              <button
                type="button"
                className="ghost annotator-banner-btn"
                onClick={annotator.dismissDiscardConfirm}
              >
                继续编辑
              </button>
              <button
                type="button"
                className="danger annotator-banner-btn"
                onClick={annotator.confirmDiscardAndClose}
              >
                放弃修改
              </button>
            </div>
          </div>
        )}

        <div
          ref={annotator.stageRef}
          className={`annotator-stage ${stageCursorClass}`}
          tabIndex={0}
          aria-label="图片标注画布舞台"
          onWheel={annotator.handleStageWheel}
        >
          {!annotator.imageReady && !annotator.loadError && (
            <div className="annotator-stage-loading" role="status">
              <Loader2 size={18} className="spin" />
              <span>正在载入原图…</span>
            </div>
          )}

          {annotator.imageReady && annotator.viewportMetrics && (
            <div
              className="annotator-canvas-frame"
              style={{
                width: `${annotator.viewportMetrics.displayWidth}px`,
                height: `${annotator.viewportMetrics.displayHeight}px`
              }}
            >
              <canvas
                ref={annotator.setCanvasNode}
                className="annotator-canvas"
                style={{
                  width: `${annotator.viewportMetrics.displayWidth}px`,
                  height: `${annotator.viewportMetrics.displayHeight}px`
                }}
                onPointerDown={annotator.handleCanvasPointerDown}
                onPointerMove={annotator.handleCanvasPointerMove}
                onPointerUp={annotator.handleCanvasPointerUp}
                onPointerCancel={annotator.handleCanvasPointerCancel}
              />
              {annotator.pendingText && (
                <AnnotatorTextOverlay
                  pendingText={annotator.pendingText}
                  viewportMetrics={annotator.viewportMetrics}
                  onChange={annotator.updatePendingTextValue}
                  onCommit={annotator.commitPendingText}
                  onCancel={annotator.cancelPendingText}
                />
              )}
            </div>
          )}
        </div>

        <div className="annotator-statusbar">
          <div className="annotator-statusbar-left">
            <span className="ellipsis annotator-statusbar-name" title={originalFileName}>
              {originalFileName || '截图附件'}
            </span>
            {annotator.naturalSize && (
              <span className="badge">
                {annotator.naturalSize.width} × {annotator.naturalSize.height}
              </span>
            )}
            <span className="badge">已标注 {annotator.opCount} 项</span>
            <span className="badge">
              {channelMode === 'remote' ? '远端上限 10 MB' : '本地上限 20 MB'}
            </span>
          </div>
          <div className="annotator-statusbar-hints">
            <span>1–6 切工具</span>
            <span>Shift 正方形</span>
            <span>Space 拖动画布</span>
            <span>Ctrl+Z / Ctrl+Y 撤销重做</span>
            <span>Ctrl+Enter 保存</span>
          </div>
        </div>
      </div>
    </ModalShell>
  )
}

export default ImageAnnotatorModal
