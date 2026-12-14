import React from 'react'
import { Code2, ExternalLink, FileWarning, Image as ImageIcon, RefreshCw } from 'lucide-react'
import type { FileDiffView } from '@shared/types'
import { formatImageByteDelta } from '../../utils/diffReviewCommentsStore'
import { formatByteSize } from '../../utils/workbenchHelpers'

export interface DiffFallbackSurfaceProps {
  relPath: string
  view: FileDiffView
  showVisualImageDiff: boolean
  isSvgDualMode: boolean
  isBinary: boolean
  isContentOmitted: boolean
  imageCompareMode: 'side-by-side' | 'toggle'
  onImageCompareModeChange: (mode: 'side-by-side' | 'toggle') => void
  imageToggleSide: 'before' | 'after'
  onImageToggleSideChange: (side: 'before' | 'after') => void
  onSwitchSvgToSource: () => void
  displayHunkCount: number
  totalAdded: number
  totalRemoved: number
  targetIdeLine: number
  busy: boolean
  allowExternalIde: boolean
  externalIdeDisabledReason: string | null
  hasExternalIdeHandler: boolean
  onOpenInExternalIde: (line?: number) => void
  onRefresh?: () => void
  onContextMenu?: (e: React.MouseEvent) => void
}

export const DiffFallbackSurface: React.FC<DiffFallbackSurfaceProps> = ({
  relPath,
  view,
  showVisualImageDiff,
  isSvgDualMode,
  isBinary,
  isContentOmitted,
  imageCompareMode,
  onImageCompareModeChange,
  imageToggleSide,
  onImageToggleSideChange,
  onSwitchSvgToSource,
  displayHunkCount,
  totalAdded,
  totalRemoved,
  targetIdeLine,
  busy,
  allowExternalIde,
  externalIdeDisabledReason,
  hasExternalIdeHandler,
  onOpenInExternalIde,
  onRefresh,
  onContextMenu
}) => {
  if (showVisualImageDiff && view.imageDiff) {
    return (
      <div
        className="diff-image-compare"
        data-testid="diff-image-compare"
        onContextMenu={onContextMenu}
      >
        <div className="diff-image-compare-bar">
          <div className="diff-image-compare-meta">
            <ImageIcon size={13} />
            <span className="badge">{view.imageDiff.mimeType.replace('image/', '').toUpperCase()}</span>
            <span className="diff-image-size-delta">
              {formatImageByteDelta(view.imageDiff.beforeBytes, view.imageDiff.afterBytes)}
            </span>
            {isSvgDualMode && (
              <span className="diff-image-svg-guard-hint">
                安全 &lt;img&gt; 隔离渲染 · 视觉态已禁用文本逐块写回
              </span>
            )}
          </div>
          {!view.imageDiff.tooLarge && (
            <div className="mode-lock diff-image-layout-switch" role="group" aria-label="图片对比模式">
              <button
                type="button"
                className={imageCompareMode === 'side-by-side' ? 'active' : ''}
                aria-pressed={imageCompareMode === 'side-by-side'}
                onClick={() => onImageCompareModeChange('side-by-side')}
              >
                并排
              </button>
              <button
                type="button"
                className={imageCompareMode === 'toggle' ? 'active' : ''}
                aria-pressed={imageCompareMode === 'toggle'}
                onClick={() => onImageCompareModeChange('toggle')}
              >
                切换
              </button>
            </div>
          )}
        </div>

        {view.imageDiff.tooLarge ? (
          <div className="diff-omitted-wrap">
            <div className="diff-omitted-card">
              <div className="diff-omitted-icon">
                <FileWarning size={26} />
              </div>
              <h4 className="diff-omitted-title">图片超出 5MB 预览上限</h4>
              <p className="diff-omitted-desc">
                为避免大体积图片占用过高内存，单边超过{' '}
                {formatByteSize(view.imageDiff.maxBytes ?? 5 * 1024 * 1024)} 的图片不直接渲染预览。
              </p>
              <div className="diff-omitted-meta">
                <div className="diff-omitted-metric">
                  <span className="diff-omitted-metric-label">变更前体积</span>
                  <strong>{formatByteSize(view.imageDiff.beforeBytes)}</strong>
                </div>
                <div className="diff-omitted-metric">
                  <span className="diff-omitted-metric-label">变更后体积</span>
                  <strong>{formatByteSize(view.imageDiff.afterBytes)}</strong>
                </div>
              </div>
              <div className="diff-omitted-actions">
                {isSvgDualMode && (
                  <button
                    type="button"
                    className="primary"
                    onClick={onSwitchSvgToSource}
                  >
                    <Code2 size={13} />
                    切换源码 Diff
                  </button>
                )}
                {hasExternalIdeHandler && (
                  <button
                    type="button"
                    className={isSvgDualMode ? undefined : 'primary'}
                    disabled={busy || !allowExternalIde}
                    onClick={() => onOpenInExternalIde(1)}
                  >
                    <ExternalLink size={13} />
                    在外部 IDE 中打开
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : imageCompareMode === 'side-by-side' ? (
          <div className="diff-image-side-grid">
            <div className="diff-image-panel">
              <div className="diff-image-panel-head">
                <span>变更前 ({view.baselineSource === 'session' ? 'Baseline' : 'VCS HEAD/BASE'})</span>
                <span className="diff-image-panel-bytes">
                  {formatByteSize(view.imageDiff.beforeBytes)}
                </span>
              </div>
              <div className="diff-image-stage">
                {view.imageDiff.beforeDataUrl ? (
                  <img
                    src={view.imageDiff.beforeDataUrl}
                    alt={`${relPath} 变更前`}
                    className="diff-image-preview"
                  />
                ) : (
                  <span className="diff-image-empty">变更前不存在（新增图片）</span>
                )}
              </div>
            </div>
            <div className="diff-image-panel">
              <div className="diff-image-panel-head">
                <span>变更后 (当前磁盘)</span>
                <span className="diff-image-panel-bytes">
                  {formatByteSize(view.imageDiff.afterBytes)}
                </span>
              </div>
              <div className="diff-image-stage">
                {view.imageDiff.afterDataUrl ? (
                  <img
                    src={view.imageDiff.afterDataUrl}
                    alt={`${relPath} 变更后`}
                    className="diff-image-preview"
                  />
                ) : (
                  <span className="diff-image-empty">磁盘文件已删除</span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="diff-image-toggle-view">
            <div className="diff-image-toggle-controls">
              <button
                type="button"
                className={imageToggleSide === 'before' ? 'primary' : 'ghost'}
                onClick={() => onImageToggleSideChange('before')}
              >
                变更前 ({formatByteSize(view.imageDiff.beforeBytes)})
              </button>
              <button
                type="button"
                className={imageToggleSide === 'after' ? 'primary' : 'ghost'}
                onClick={() => onImageToggleSideChange('after')}
              >
                变更后 ({formatByteSize(view.imageDiff.afterBytes)})
              </button>
            </div>
            <div
              className="diff-image-stage diff-image-stage--single"
              title="点击快速交替切换变更前/后"
              onClick={() =>
                onImageToggleSideChange(imageToggleSide === 'after' ? 'before' : 'after')
              }
            >
              {imageToggleSide === 'before' ? (
                view.imageDiff.beforeDataUrl ? (
                  <img
                    src={view.imageDiff.beforeDataUrl}
                    alt={`${relPath} 变更前`}
                    className="diff-image-preview"
                  />
                ) : (
                  <span className="diff-image-empty">变更前不存在（新增图片）</span>
                )
              ) : view.imageDiff.afterDataUrl ? (
                <img
                  src={view.imageDiff.afterDataUrl}
                  alt={`${relPath} 变更后`}
                  className="diff-image-preview"
                />
              ) : (
                <span className="diff-image-empty">磁盘文件已删除</span>
              )}
            </div>
          </div>
        )}
      </div>
    )
  }

  if (isBinary) {
    return (
      <div className="diff-omitted-wrap" onContextMenu={onContextMenu}>
        <div className="diff-omitted-card">
          <div className="diff-omitted-icon">
            <FileWarning size={26} />
          </div>
          <h4 className="diff-omitted-title">二进制文件不支持文本内联 Diff</h4>
          <p className="diff-omitted-desc">
            检测到二进制文件，不支持文本内联 Diff 或逐块写回，可前往外部 IDE 或对应工具中查看。
          </p>
          <div className="diff-omitted-meta">
            <div className="diff-omitted-metric">
              <span className="diff-omitted-metric-label">磁盘体积</span>
              <strong>{formatByteSize(view.diskBytes)}</strong>
            </div>
            {view.baselineBytes !== undefined && (
              <div className="diff-omitted-metric">
                <span className="diff-omitted-metric-label">基线体积</span>
                <strong>{formatByteSize(view.baselineBytes)}</strong>
              </div>
            )}
          </div>
          <div className="diff-omitted-actions">
            {hasExternalIdeHandler && (
              <button
                type="button"
                className="primary"
                disabled={busy || !allowExternalIde}
                title={
                  allowExternalIde
                    ? `在外部 IDE 打开 ${relPath}`
                    : externalIdeDisabledReason ?? '主机远端策略已禁用外部 IDE'
                }
                onClick={() => onOpenInExternalIde(1)}
              >
                <ExternalLink size={13} />
                在外部 IDE 中打开
              </button>
            )}
            {onRefresh && (
              <button type="button" disabled={busy} onClick={onRefresh}>
                <RefreshCw size={13} />
                重新检测
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  if (isContentOmitted) {
    return (
      <div className="diff-omitted-wrap" onContextMenu={onContextMenu}>
        <div className="diff-omitted-card">
          <div className="diff-omitted-icon">
            <FileWarning size={26} />
          </div>
          <h4 className="diff-omitted-title">大文件已省略全文内联 Diff 内容</h4>
          <p className="diff-omitted-desc">
            为保持工作台低内存与流畅响应，当前超大文件未加载全文内联 Diff。请前往外部 IDE 进行完整审阅。
          </p>
          <div className="diff-omitted-meta">
            <div className="diff-omitted-metric">
              <span className="diff-omitted-metric-label">磁盘体积</span>
              <strong>{formatByteSize(view.diskBytes)}</strong>
            </div>
            {view.baselineBytes !== undefined && (
              <div className="diff-omitted-metric">
                <span className="diff-omitted-metric-label">基线体积</span>
                <strong>{formatByteSize(view.baselineBytes)}</strong>
              </div>
            )}
            <div className="diff-omitted-metric">
              <span className="diff-omitted-metric-label">总 Hunk 数</span>
              <strong>{displayHunkCount}</strong>
            </div>
            {(totalAdded > 0 || totalRemoved > 0) && (
              <div className="diff-omitted-metric">
                <span className="diff-omitted-metric-label">改动行数</span>
                <strong>
                  <span className="diff-stat-add">+{totalAdded}</span> /{' '}
                  <span className="diff-stat-del">-{totalRemoved}</span>
                </strong>
              </div>
            )}
          </div>
          <div className="diff-omitted-actions">
            {hasExternalIdeHandler && (
              <button
                type="button"
                className="primary"
                disabled={busy || !allowExternalIde}
                title={
                  allowExternalIde
                    ? `在外部 IDE 审阅 ${relPath}`
                    : externalIdeDisabledReason ?? '主机远端策略已禁用外部 IDE'
                }
                onClick={() => onOpenInExternalIde(targetIdeLine)}
              >
                <ExternalLink size={13} />
                在外部 IDE 中审阅
              </button>
            )}
            {onRefresh && (
              <button type="button" disabled={busy} onClick={onRefresh}>
                <RefreshCw size={13} />
                重新检测
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  return null
}
