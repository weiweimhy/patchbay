import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  Copy,
  CornerDownRight,
  ExternalLink,
  FileDiff,
  FileWarning,
  FolderOpen,
  FolderSearch,
  History,
  Image as ImageIcon,
  Maximize2,
  MessagesSquare,
  RefreshCw,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type { FileContentResult, FileImagePreview } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import type { WorkbenchTab } from '../../stores/workbenchStore'
import type { ChatQuoteItem } from '../../utils/chatSelectionHelpers'
import { copyToClipboard } from '../../utils/clipboard'
import { buildWholeFileQuote } from '../../utils/fileSelectionContext'
import { formatByteSize } from '../../utils/workbenchHelpers'
import type { OpenFileMenuFn } from './types'
import { OPEN_IN_EXPLORER_LABEL } from './workbenchFileMenu'

export type ImagePreviewBackdrop = 'checker' | 'dark' | 'light'
export type ImagePreviewZoomMode = 'fit' | number

const IMAGE_ZOOM_STEPS = [25, 50, 75, 100, 125, 150, 200, 300, 400] as const

export function stepImagePreviewZoom(
  current: ImagePreviewZoomMode,
  direction: 'in' | 'out'
): number {
  const base = current === 'fit' ? 100 : current
  if (direction === 'in') {
    for (const step of IMAGE_ZOOM_STEPS) {
      if (step > base) return step
    }
    return IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1]
  }
  for (let i = IMAGE_ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (IMAGE_ZOOM_STEPS[i] < base) return IMAGE_ZOOM_STEPS[i]
  }
  return IMAGE_ZOOM_STEPS[0]
}

export function formatImageFormatLabel(mimeType: string): string {
  const normalized = (mimeType || '').toLowerCase()
  if (normalized === 'image/svg+xml') return 'SVG'
  if (normalized === 'image/jpeg') return 'JPG'
  if (normalized === 'image/x-icon' || normalized === 'image/vnd.microsoft.icon') return 'ICO'
  return normalized.replace(/^image\//, '').toUpperCase() || 'IMAGE'
}

export interface ImagePreviewCanvasProps {
  relPath: string
  absPath?: string
  imagePreview: FileImagePreview
  onOpenLocalPath?: (absPath: string, opts?: { revealInFolder?: boolean }) => void
  onContextMenu?: (e: React.MouseEvent) => void
  extraFallbackActions?: React.ReactNode
}

export const ImagePreviewCanvas: React.FC<ImagePreviewCanvasProps> = ({
  relPath,
  absPath,
  imagePreview,
  onOpenLocalPath,
  onContextMenu,
  extraFallbackActions
}) => {
  const [zoomMode, setZoomMode] = useState<ImagePreviewZoomMode>('fit')
  const [backdrop, setBackdrop] = useState<ImagePreviewBackdrop>('checker')
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [loadError, setLoadError] = useState(false)
  const stageRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setZoomMode('fit')
    setNaturalSize(null)
    setLoadError(false)
  }, [relPath, imagePreview.dataUrl])

  const formatLabel = formatImageFormatLabel(imagePreview.mimeType)
  const canOpenNative = Boolean(absPath && onOpenLocalPath)
  const canZoom = Boolean(imagePreview.dataUrl && !imagePreview.tooLarge && !loadError)

  useEffect(() => {
    const stageEl = stageRef.current
    if (!stageEl || !canZoom) return
    const onNativeWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const direction = e.deltaY < 0 ? 'in' : 'out'
      setZoomMode((prev) => stepImagePreviewZoom(prev, direction))
    }
    stageEl.addEventListener('wheel', onNativeWheel, { passive: false })
    return () => {
      stageEl.removeEventListener('wheel', onNativeWheel)
    }
  }, [canZoom, imagePreview.dataUrl])

  const handleToggleFitOrActual = useCallback(() => {
    setZoomMode((prev) => (prev === 'fit' ? 100 : 'fit'))
  }, [])

  const imgStyle: React.CSSProperties | undefined = (() => {
    if (zoomMode === 'fit') return undefined
    const scale = zoomMode / 100
    if (naturalSize && naturalSize.width > 0 && naturalSize.height > 0) {
      return {
        width: Math.max(1, Math.round(naturalSize.width * scale)),
        height: Math.max(1, Math.round(naturalSize.height * scale))
      }
    }
    return {
      width: `${Math.round(scale * 100)}%`,
      maxWidth: 'none',
      maxHeight: 'none'
    }
  })()

  return (
    <div
      className="preview-image-canvas"
      data-testid="preview-image-canvas"
      onContextMenu={onContextMenu}
    >
      <div className="preview-image-toolbar">
        <div className="preview-image-meta">
          <ImageIcon size={13} />
          <span className="badge">{formatLabel}</span>
          <span className="preview-image-meta-mono">{formatByteSize(imagePreview.bytes)}</span>
          {naturalSize && naturalSize.width > 0 && naturalSize.height > 0 && (
            <span className="preview-image-meta-mono">
              {naturalSize.width} × {naturalSize.height} px
            </span>
          )}
          {imagePreview.isSvg && (
            <span className="diff-image-svg-guard-hint">安全 &lt;img&gt; 隔离渲染</span>
          )}
        </div>

        {canZoom && (
          <div className="preview-image-controls">
            <div className="preview-view-switch" role="group" aria-label="图片背景底纹">
              <button
                type="button"
                className={`preview-view-switch-btn${backdrop === 'checker' ? ' is-active' : ''}`}
                aria-pressed={backdrop === 'checker'}
                title="透明棋盘格背景"
                onClick={() => setBackdrop('checker')}
              >
                棋盘
              </button>
              <button
                type="button"
                className={`preview-view-switch-btn${backdrop === 'dark' ? ' is-active' : ''}`}
                aria-pressed={backdrop === 'dark'}
                title="深色纯底背景（便于查看浅色透明图）"
                onClick={() => setBackdrop('dark')}
              >
                暗底
              </button>
              <button
                type="button"
                className={`preview-view-switch-btn${backdrop === 'light' ? ' is-active' : ''}`}
                aria-pressed={backdrop === 'light'}
                title="浅色纯底背景（便于查看深色透明图）"
                onClick={() => setBackdrop('light')}
              >
                亮底
              </button>
            </div>

            <div className="preview-image-zoom-group" role="group" aria-label="图片缩放控制">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="缩小"
                aria-label="缩小"
                disabled={typeof zoomMode === 'number' && zoomMode <= IMAGE_ZOOM_STEPS[0]}
                onClick={() => setZoomMode((prev) => stepImagePreviewZoom(prev, 'out'))}
              >
                <ZoomOut size={13} />
              </button>
              <button
                type="button"
                className="ghost preview-image-zoom-readout"
                title="点击在「适应窗口」与「100% 原始尺寸」之间切换"
                onClick={handleToggleFitOrActual}
              >
                {zoomMode === 'fit' ? '适应' : `${zoomMode}%`}
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="放大"
                aria-label="放大"
                disabled={
                  typeof zoomMode === 'number' &&
                  zoomMode >= IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1]
                }
                onClick={() => setZoomMode((prev) => stepImagePreviewZoom(prev, 'in'))}
              >
                <ZoomIn size={13} />
              </button>
              {zoomMode !== 'fit' && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title="适应窗口"
                  aria-label="适应窗口"
                  onClick={() => setZoomMode('fit')}
                >
                  <Maximize2 size={12} />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {imagePreview.tooLarge ? (
        <div className="diff-omitted-wrap">
          <div className="diff-omitted-card">
            <div className="diff-omitted-icon">
              <FileWarning size={26} />
            </div>
            <h4 className="diff-omitted-title">
              图片超出 {formatByteSize(imagePreview.maxBytes ?? 10 * 1024 * 1024)} 预览上限
            </h4>
            <p className="diff-omitted-desc">
              当前图片体积为 {formatByteSize(imagePreview.bytes)}
              ，为避免占用过高内存不直接内联渲染，可使用系统默认应用查看。
            </p>
            <div className="diff-omitted-actions">
              {extraFallbackActions}
              {canOpenNative && absPath && (
                <>
                  <button
                    type="button"
                    className="primary"
                    onClick={() => onOpenLocalPath?.(absPath)}
                  >
                    <ExternalLink size={13} />
                    用系统默认应用打开
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => onOpenLocalPath?.(absPath, { revealInFolder: true })}
                  >
                    <FolderOpen size={13} />
                    {OPEN_IN_EXPLORER_LABEL}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      ) : !imagePreview.dataUrl || loadError ? (
        <div className="diff-omitted-wrap">
          <div className="diff-omitted-card">
            <div className="diff-omitted-icon">
              <FileWarning size={26} />
            </div>
            <h4 className="diff-omitted-title">
              {imagePreview.bytes === 0 ? '图片文件为空' : '无法解码此图片文件'}
            </h4>
            <p className="diff-omitted-desc">
              {imagePreview.bytes === 0
                ? '当前图片文件大小为 0 字节。'
                : '文件可能已损坏或使用了当前浏览器内核不支持的编码格式，可尝试用系统默认应用打开。'}
            </p>
            <div className="diff-omitted-actions">
              {extraFallbackActions}
              {canOpenNative && absPath && (
                <>
                  <button
                    type="button"
                    className="primary"
                    onClick={() => onOpenLocalPath?.(absPath)}
                  >
                    <ExternalLink size={13} />
                    用系统默认应用打开
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => onOpenLocalPath?.(absPath, { revealInFolder: true })}
                  >
                    <FolderOpen size={13} />
                    {OPEN_IN_EXPLORER_LABEL}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div
          ref={stageRef}
          className={`preview-image-stage preview-image-stage--${backdrop}${
            zoomMode === 'fit' ? ' is-fit' : ' is-zoomed'
          } scroll-area`}
        >
          <img
            src={imagePreview.dataUrl}
            alt={relPath}
            draggable={false}
            style={imgStyle}
            className={`preview-image-img${zoomMode === 'fit' ? ' preview-image-img--fit' : ''}`}
            title="双击切换适应窗口 / 100% 原寸，按住 Ctrl 滚轮缩放"
            onDoubleClick={handleToggleFitOrActual}
            onLoad={(e) => {
              const img = e.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
              }
            }}
            onError={() => {
              setLoadError(true)
            }}
          />
        </div>
      )}
    </div>
  )
}

export interface ImageFilePreviewProps {
  file: FileContentResult
  tab: WorkbenchTab
  onRefresh: () => Promise<void>
  onOpenFileMenu: OpenFileMenuFn
  onOpenLocalPath?: (absPath: string, opts?: { revealInFolder?: boolean }) => void
  onRevealInTree: () => void
  onOpenDiff: () => void
  onOpenBlame: () => void
  onAddQuoteToChat?: (quote: ChatQuoteItem) => void
  onAskInSideChat?: (quote: ChatQuoteItem) => void
}

export const ImageFilePreview: React.FC<ImageFilePreviewProps> = ({
  file,
  tab,
  onRefresh,
  onOpenFileMenu,
  onOpenLocalPath,
  onRevealInTree,
  onOpenDiff,
  onOpenBlame,
  onAddQuoteToChat,
  onAskInSideChat
}) => {
  const [refreshing, setRefreshing] = useState(false)
  const isExternalFile = Boolean(tab.isExternal || file.isExternal)
  const displayPath = isExternalFile ? file.absPath || file.relPath : file.relPath
  const imagePreview = file.imagePreview

  const handleCopyPath = () => {
    void copyToClipboard(displayPath).then((ok) => {
      if (ok) {
        pushToast({
          message: isExternalFile ? `已复制文件路径：${displayPath}` : `已复制相对路径：${displayPath}`,
          tone: 'success',
          durationMs: 2000
        })
      } else {
        pushToast({
          message: isExternalFile ? '复制文件路径失败' : '复制相对路径失败',
          tone: 'error',
          durationMs: 2400
        })
      }
    })
  }

  const handleManualRefresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void onRefresh()
      .catch((err) => {
        pushToast({
          message: `刷新图片失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 2800
        })
      })
      .finally(() => setRefreshing(false))
  }

  if (!imagePreview) return null

  const buildImageFileQuote = () =>
    buildWholeFileQuote({
      relPath: file.relPath,
      absPath: file.absPath,
      isExternal: isExternalFile,
      sourceKind: 'image',
      metaHint: `${formatImageFormatLabel(imagePreview.mimeType)} · ${formatByteSize(imagePreview.bytes)}`
    })

  const buildChatContextMenuItems = () => {
    const items = []
    if (onAddQuoteToChat) {
      items.push({
        id: 'image-add-to-chat',
        label: '添加到对话',
        onSelect: () => {
          const quote = buildImageFileQuote()
          if (quote) onAddQuoteToChat(quote)
        }
      })
    }
    if (onAskInSideChat) {
      items.push({
        id: 'image-ask-side-chat',
        label: '在侧边聊天提问',
        onSelect: () => {
          const quote = buildImageFileQuote()
          if (quote) onAskInSideChat(quote)
        }
      })
    }
    return items.length > 0 ? items : undefined
  }

  return (
    <div className="preview-pane-root" data-testid="image-file-preview" tabIndex={-1}>
      <div
        className="workbench-subbar"
        onContextMenu={(e) => {
          onOpenFileMenu(e, file.relPath, {
            isExternal: isExternalFile,
            absPath: file.absPath,
            extraItems: buildChatContextMenuItems()
          })
        }}
      >
        <span
          className="ellipsis"
          style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
          title={displayPath}
        >
          {isExternalFile && (
            <span className="badge" style={{ marginRight: 6, verticalAlign: 'middle' }}>
              工作区外
            </span>
          )}
          {displayPath}
        </span>

        <div className="workbench-subbar-actions">
          {onAddQuoteToChat && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="将此图片文件上下文添加到对话"
              aria-label="添加到对话"
              onClick={() => {
                const quote = buildImageFileQuote()
                if (quote) onAddQuoteToChat(quote)
              }}
            >
              <CornerDownRight size={13} />
            </button>
          )}
          {onAskInSideChat && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在侧边聊天针对此文件提问（不污染主会话上下文）"
              aria-label="在侧边聊天提问"
              onClick={() => {
                const quote = buildImageFileQuote()
                if (quote) onAskInSideChat(quote)
              }}
            >
              <MessagesSquare size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="刷新图片"
            aria-label="刷新图片"
            disabled={refreshing}
            onClick={handleManualRefresh}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
          </button>
          {!isExternalFile && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在文件树中定位此文件"
              aria-label="在文件树中定位此文件"
              onClick={onRevealInTree}
            >
              <FolderSearch size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={isExternalFile ? '复制完整路径' : '复制相对路径'}
            aria-label={isExternalFile ? '复制完整路径' : '复制相对路径'}
            onClick={handleCopyPath}
          >
            <Copy size={13} />
          </button>
          {onOpenLocalPath && file.absPath && (
            <>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title={OPEN_IN_EXPLORER_LABEL}
                aria-label={OPEN_IN_EXPLORER_LABEL}
                onClick={() => onOpenLocalPath(file.absPath, { revealInFolder: true })}
              >
                <FolderOpen size={13} />
              </button>
              <button
                type="button"
                className="ghost"
                title={`用系统默认应用打开 ${file.absPath}`}
                onClick={() => onOpenLocalPath(file.absPath)}
              >
                <ExternalLink size={12} />
                打开
              </button>
            </>
          )}
          {!isExternalFile && (
            <>
              <button type="button" onClick={onOpenDiff}>
                <FileDiff size={12} />
                图片 Diff
              </button>
              <button type="button" onClick={onOpenBlame}>
                <History size={12} />
                历史
              </button>
            </>
          )}
        </div>
      </div>

      <ImagePreviewCanvas
        relPath={file.relPath}
        absPath={file.absPath}
        imagePreview={imagePreview}
        onOpenLocalPath={onOpenLocalPath}
        onContextMenu={(e) => {
          onOpenFileMenu(e, file.relPath, {
            isExternal: isExternalFile,
            absPath: file.absPath,
            extraItems: buildChatContextMenuItems()
          })
        }}
      />
    </div>
  )
}
