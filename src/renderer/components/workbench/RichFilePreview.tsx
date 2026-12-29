import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  Binary,
  Copy,
  CornerDownRight,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  FolderSearch,
  History,
  Loader2,
  MessagesSquare,
  Music,
  Presentation,
  RefreshCw
} from 'lucide-react'
import type { FileContentResult, FileRichPreview } from '@shared/types'
import { useFileSelectionToolbar } from '../../hooks/useFileSelectionToolbar'
import { pushToast } from '../../stores/toastStore'
import type { WorkbenchTab } from '../../stores/workbenchStore'
import { transport } from '../../transport/ElectronIpcTransport'
import type { ChatQuoteItem } from '../../utils/chatSelectionHelpers'
import { copyToClipboard } from '../../utils/clipboard'
import { buildWholeFileQuote } from '../../utils/fileSelectionContext'
import {
  canUseRemoteFileTransfer,
  dataUrlToBlobUrl,
  requestRemoteFileUrl,
  triggerRemoteFileDownload
} from '../../utils/remoteFileTransfer'
import { formatByteSize } from '../../utils/workbenchHelpers'
import { ChatSelectionToolbar } from '../ChatSelectionToolbar'
import type { OpenFileMenuFn } from './types'
import { OPEN_IN_EXPLORER_LABEL } from './workbenchFileMenu'

export interface RichPreviewSurfaceProps {
  projectId: string
  worktreePath?: string | null
  relPath: string
  absPath?: string
  isExternal?: boolean
  richPreview: FileRichPreview
  onOpenLocalPath?: (absPath: string, opts?: { revealInFolder?: boolean }) => void
}

function getRichKindMeta(rich: FileRichPreview): {
  label: string
  icon: React.ReactNode
} {
  switch (rich.kind) {
    case 'pdf':
      return { label: 'PDF 文档', icon: <FileText size={13} /> }
    case 'audio':
      return { label: '音频', icon: <Music size={13} /> }
    case 'video':
      return { label: '视频', icon: <Film size={13} /> }
    case 'archive':
      return { label: 'ZIP 归档', icon: <Archive size={13} /> }
    case 'office':
      if (rich.format === 'xlsx') {
        return { label: 'Excel (XLSX)', icon: <FileSpreadsheet size={13} /> }
      }
      if (rich.format === 'pptx') {
        return { label: 'PowerPoint (PPTX)', icon: <Presentation size={13} /> }
      }
      return { label: 'Word (DOCX)', icon: <FileText size={13} /> }
    case 'binary-hex':
      return { label: '二进制 Hex 视图', icon: <Binary size={13} /> }
  }
}

export const RichPreviewSurface: React.FC<RichPreviewSurfaceProps> = ({
  projectId,
  worktreePath = null,
  relPath,
  absPath,
  isExternal = false,
  richPreview,
  onOpenLocalPath
}) => {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [streamUrl, setStreamUrl] = useState<string | null>(null)
  const [streamLoading, setStreamLoading] = useState(false)
  const [streamError, setStreamError] = useState<string | null>(null)
  const [mediaLoadError, setMediaLoadError] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [activeSheetIdx, setActiveSheetIdx] = useState(0)

  const canRemoteTransfer = !isExternal && canUseRemoteFileTransfer(transport)
  const canOpenNative = Boolean(absPath && onOpenLocalPath)
  const meta = useMemo(() => getRichKindMeta(richPreview), [richPreview])

  // Convert inline base64 dataUrl (PDF / audio / video) into a safe ephemeral Blob URL
  useEffect(() => {
    setMediaLoadError(false)
    setStreamUrl(null)
    setStreamError(null)
    setActiveSheetIdx(0)
    if (
      (richPreview.kind === 'pdf' ||
        richPreview.kind === 'audio' ||
        richPreview.kind === 'video') &&
      richPreview.dataUrl
    ) {
      const nextBlob = dataUrlToBlobUrl(richPreview.dataUrl)
      setBlobUrl(nextBlob)
      return () => {
        if (nextBlob) URL.revokeObjectURL(nextBlob)
      }
    }
    setBlobUrl(null)
    return undefined
  }, [relPath, richPreview])

  // For oversized remote PDF / audio / video, automatically acquire a short-lived HTTP Range stream URL
  useEffect(() => {
    if (
      !canRemoteTransfer ||
      !(richPreview.kind === 'pdf' || richPreview.kind === 'audio' || richPreview.kind === 'video') ||
      richPreview.dataUrl ||
      richPreview.bytes === 0
    ) {
      return
    }
    let cancelled = false
    setStreamLoading(true)
    setStreamError(null)
    void requestRemoteFileUrl(transport, {
      projectId,
      relPath,
      worktreePath,
      purpose: 'stream'
    })
      .then((res) => {
        if (!cancelled) setStreamUrl(res.url)
      })
      .catch((err) => {
        if (!cancelled) {
          setStreamError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (!cancelled) setStreamLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [canRemoteTransfer, projectId, relPath, worktreePath, richPreview])

  const handleDownload = async () => {
    if (!canRemoteTransfer || downloading) return
    setDownloading(true)
    try {
      const fileName = await triggerRemoteFileDownload(transport, {
        projectId,
        relPath,
        worktreePath
      })
      pushToast({ message: `已开始下载：${fileName}`, tone: 'success', durationMs: 2400 })
    } catch (err) {
      pushToast({
        message: `下载失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    } finally {
      setDownloading(false)
    }
  }

  const renderFallbackActions = () => (
    <div className="rich-preview-actions">
      {canRemoteTransfer && (
        <button
          type="button"
          className="primary"
          disabled={downloading}
          onClick={() => void handleDownload()}
        >
          {downloading ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
          <span>{downloading ? '准备下载…' : '下载到本地'}</span>
        </button>
      )}
      {canOpenNative && absPath && (
        <>
          <button type="button" className="primary" onClick={() => onOpenLocalPath?.(absPath)}>
            <ExternalLink size={12} />
            <span>用系统默认应用打开</span>
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => onOpenLocalPath?.(absPath, { revealInFolder: true })}
          >
            <FolderOpen size={12} />
            <span>{OPEN_IN_EXPLORER_LABEL}</span>
          </button>
        </>
      )}
    </div>
  )

  const effectiveMediaSrc = blobUrl ?? streamUrl

  return (
    <div className="rich-preview-canvas" data-testid={`rich-preview-${richPreview.kind}`}>
      <div className="rich-preview-meta-bar">
        <div className="rich-preview-meta-left">
          {meta.icon}
          <span className="badge">{meta.label}</span>
          <span className="rich-preview-mono">{formatByteSize(richPreview.bytes)}</span>
          {richPreview.kind === 'archive' && (
            <span className="rich-preview-mono">
              共 {richPreview.totalEntries} 项{richPreview.truncated ? '（已截断展示前 300 项）' : ''}
            </span>
          )}
          {richPreview.kind === 'office' && (
            <span className="rich-preview-hint">内置轻量摘要预览</span>
          )}
          {richPreview.kind === 'binary-hex' && (
            <span className="rich-preview-mono">
              前 {formatByteSize(richPreview.inspectedBytes)} Hex / ASCII
            </span>
          )}
        </div>
        <div className="rich-preview-meta-right">
          {canRemoteTransfer && (
            <button
              type="button"
              className="ghost"
              disabled={downloading}
              onClick={() => void handleDownload()}
            >
              {downloading ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
              <span>{downloading ? '下载中…' : '下载文件'}</span>
            </button>
          )}
        </div>
      </div>

      {/* PDF Preview */}
      {richPreview.kind === 'pdf' && (
        <div className="rich-preview-body rich-preview-body--pdf">
          {streamLoading ? (
            <div className="rich-preview-empty">
              <Loader2 size={18} className="spin" />
              <span>正在建立安全流式通道加载 PDF…</span>
            </div>
          ) : effectiveMediaSrc && !mediaLoadError ? (
            <>
              <iframe
                title={`PDF 预览: ${relPath}`}
                src={effectiveMediaSrc}
                className="rich-preview-pdf-frame"
                onError={() => setMediaLoadError(true)}
              />
              <div className="rich-preview-pdf-footer">
                <span>若当前环境未内置 PDF 插件导致空白，可直接下载或使用系统程序打开。</span>
                {renderFallbackActions()}
              </div>
            </>
          ) : (
            <div className="rich-preview-empty">
              <AlertTriangle size={22} />
              <strong>
                {richPreview.bytes === 0
                  ? 'PDF 文件为空'
                  : streamError
                    ? `无法建立 PDF 流式预览：${streamError}`
                    : richPreview.tooLarge
                      ? `PDF 超出 ${formatByteSize(richPreview.maxBytes ?? 8 * 1024 * 1024)} 内联上限`
                      : '当前环境不支持直接内嵌渲染此 PDF'}
              </strong>
              {renderFallbackActions()}
            </div>
          )}
        </div>
      )}

      {/* Audio / Video Preview */}
      {(richPreview.kind === 'audio' || richPreview.kind === 'video') && (
        <div className="rich-preview-body rich-preview-body--media">
          {streamLoading ? (
            <div className="rich-preview-empty">
              <Loader2 size={18} className="spin" />
              <span>正在建立 HTTP Range 流式播放通道…</span>
            </div>
          ) : effectiveMediaSrc && !mediaLoadError ? (
            <div className="rich-preview-media-stage">
              {richPreview.kind === 'audio' ? (
                <audio
                  controls
                  preload="metadata"
                  src={effectiveMediaSrc}
                  className="rich-preview-audio"
                  onError={() => setMediaLoadError(true)}
                />
              ) : (
                <video
                  controls
                  playsInline
                  preload="metadata"
                  src={effectiveMediaSrc}
                  className="rich-preview-video"
                  onError={() => setMediaLoadError(true)}
                />
              )}
              <div className="rich-preview-media-caption">
                <code>{richPreview.mimeType}</code>
                <span>·</span>
                <span>{formatByteSize(richPreview.bytes)}</span>
              </div>
            </div>
          ) : (
            <div className="rich-preview-empty">
              <AlertTriangle size={22} />
              <strong>
                {richPreview.bytes === 0
                  ? '媒体文件为空'
                  : streamError
                    ? `无法建立媒体流：${streamError}`
                    : mediaLoadError
                      ? '当前浏览器内核无法解码该媒体封装格式'
                      : `文件超出 ${formatByteSize(richPreview.maxBytes ?? 8 * 1024 * 1024)} 内联上限`}
              </strong>
              {renderFallbackActions()}
            </div>
          )}
        </div>
      )}

      {/* ZIP Archive Central Directory */}
      {richPreview.kind === 'archive' && (
        <div className="rich-preview-body scroll-area">
          {richPreview.error ? (
            <div className="rich-preview-empty">
              <AlertTriangle size={22} />
              <strong>{richPreview.error}</strong>
              {renderFallbackActions()}
            </div>
          ) : richPreview.entries.length === 0 ? (
            <div className="rich-preview-empty">
              <span>压缩包为空。</span>
            </div>
          ) : (
            <table className="rich-preview-table">
              <thead>
                <tr>
                  <th>路径</th>
                  <th style={{ width: 96, textAlign: 'right' }}>原始大小</th>
                  <th style={{ width: 96, textAlign: 'right' }}>压缩后</th>
                </tr>
              </thead>
              <tbody>
                {richPreview.entries.map((entry, idx) => (
                  <tr key={`${entry.name}-${idx}`}>
                    <td className="rich-preview-mono">
                      <span className="rich-preview-entry-name">
                        {entry.isDirectory ? <Folder size={12} /> : <FileText size={12} />}
                        <span>{entry.name}</span>
                      </span>
                    </td>
                    <td className="rich-preview-mono" style={{ textAlign: 'right' }}>
                      {entry.isDirectory ? '—' : formatByteSize(entry.uncompressedSize)}
                    </td>
                    <td className="rich-preview-mono" style={{ textAlign: 'right' }}>
                      {entry.isDirectory ? '—' : formatByteSize(entry.compressedSize)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* OOXML Office Preview (DOCX / XLSX / PPTX) */}
      {richPreview.kind === 'office' && (
        <div className="rich-preview-body scroll-area">
          {richPreview.error ? (
            <div className="rich-preview-empty">
              <AlertTriangle size={22} />
              <strong>{richPreview.error}</strong>
              {renderFallbackActions()}
            </div>
          ) : richPreview.format === 'docx' ? (
            <div className="rich-preview-docx">
              {(richPreview.paragraphs ?? []).length === 0 ? (
                <div className="rich-preview-empty">未提取到可见文本段落。</div>
              ) : (
                (richPreview.paragraphs ?? []).map((p, idx) => <p key={`docx-p-${idx}`}>{p}</p>)
              )}
              {richPreview.truncated && (
                <div className="rich-preview-trunc-note">已截断展示前 500 段，完整内容请下载查看。</div>
              )}
            </div>
          ) : richPreview.format === 'xlsx' ? (
            <div className="rich-preview-xlsx">
              {(richPreview.sheets ?? []).length > 1 && (
                <div className="rich-preview-sheet-tabs" role="tablist">
                  {(richPreview.sheets ?? []).map((sheet, idx) => (
                    <button
                      key={`${sheet.name}-${idx}`}
                      type="button"
                      role="tab"
                      aria-selected={activeSheetIdx === idx}
                      className={activeSheetIdx === idx ? 'active' : 'ghost'}
                      onClick={() => setActiveSheetIdx(idx)}
                    >
                      {sheet.name}
                    </button>
                  ))}
                </div>
              )}
              {(() => {
                const sheet = (richPreview.sheets ?? [])[activeSheetIdx]
                if (!sheet || sheet.rows.length === 0) {
                  return <div className="rich-preview-empty">当前工作表为空。</div>
                }
                const maxCols = Math.max(...sheet.rows.map((r) => r.length), 1)
                return (
                  <>
                    <div className="rich-preview-table-scroll">
                      <table className="rich-preview-table rich-preview-table--sheet">
                        <tbody>
                          {sheet.rows.map((row, rIdx) => (
                            <tr key={`xlsx-r-${activeSheetIdx}-${rIdx}`}>
                              <td className="rich-preview-row-num">{rIdx + 1}</td>
                              {Array.from({ length: maxCols }, (_, cIdx) => (
                                <td key={`xlsx-c-${rIdx}-${cIdx}`}>{row[cIdx] ?? ''}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {(sheet.truncated || richPreview.truncated) && (
                      <div className="rich-preview-trunc-note">
                        仅展示前 200 行 × 40 列摘要，完整表格请下载查看。
                      </div>
                    )}
                  </>
                )
              })()}
            </div>
          ) : (
            <div className="rich-preview-pptx">
              {(richPreview.slides ?? []).length === 0 ? (
                <div className="rich-preview-empty">未提取到幻灯片文本内容。</div>
              ) : (
                (richPreview.slides ?? []).map((slide) => (
                  <div key={slide.index} className="rich-preview-slide-card">
                    <div className="rich-preview-slide-head">第 {slide.index} 页</div>
                    {slide.texts.length === 0 ? (
                      <div className="rich-preview-slide-empty">（无文字内容，可能仅含图片或图形）</div>
                    ) : (
                      <div className="rich-preview-slide-body">
                        {slide.texts.map((t, idx) => (
                          <p key={`slide-${slide.index}-t-${idx}`}>{t}</p>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
              {richPreview.truncated && (
                <div className="rich-preview-trunc-note">已截断展示前 80 页，完整演示文稿请下载查看。</div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Generic Binary Hex + ASCII Inspector */}
      {richPreview.kind === 'binary-hex' && (
        <div className="rich-preview-body scroll-area">
          <div className="rich-preview-hex-banner">
            <span>
              通用二进制文件（<code>{richPreview.mimeType}</code> · {formatByteSize(richPreview.bytes)}
              ），已展示头部 {formatByteSize(richPreview.inspectedBytes)} 十六进制视图。
            </span>
            {renderFallbackActions()}
          </div>
          {richPreview.hexLines.length === 0 ? (
            <div className="rich-preview-empty">文件为空（0 B）。</div>
          ) : (
            <pre className="rich-preview-hex-pre">
              {richPreview.hexLines
                .map((line) => `${line.offset}  ${line.hex}  |${line.ascii}|`)
                .join('\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

export interface RichFilePreviewProps {
  projectId: string
  worktreePath?: string | null
  file: FileContentResult
  tab: WorkbenchTab
  onRefresh: () => Promise<void>
  onOpenFileMenu: OpenFileMenuFn
  onOpenLocalPath?: (absPath: string, opts?: { revealInFolder?: boolean }) => void
  onRevealInTree: () => void
  onOpenBlame: () => void
  onAddQuoteToChat?: (quote: ChatQuoteItem) => void
  onAskInSideChat?: (quote: ChatQuoteItem) => void
}

export const RichFilePreview: React.FC<RichFilePreviewProps> = ({
  projectId,
  worktreePath = null,
  file,
  tab,
  onRefresh,
  onOpenFileMenu,
  onOpenLocalPath,
  onRevealInTree,
  onOpenBlame,
  onAddQuoteToChat,
  onAskInSideChat
}) => {
  const [refreshing, setRefreshing] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const isExternalFile = Boolean(tab.isExternal || file.isExternal)
  const displayPath = isExternalFile ? file.absPath || file.relPath : file.relPath
  const richPreview = file.richPreview
  const richMetaHint = richPreview
    ? `${getRichKindMeta(richPreview).label} · ${formatByteSize(richPreview.bytes)}`
    : null
  const isTextSelectableRich = Boolean(
    richPreview &&
      (richPreview.kind === 'office' ||
        richPreview.kind === 'archive' ||
        richPreview.kind === 'binary-hex')
  )

  const selectionBar = useFileSelectionToolbar({
    enabled: Boolean(richPreview && isTextSelectableRich && (onAddQuoteToChat || onAskInSideChat)),
    mode: isTextSelectableRich ? 'dom' : 'none',
    containerRef: rootRef,
    domContentRef: contentRef,
    relPath: file.relPath,
    absPath: file.absPath,
    isExternal: isExternalFile,
    sourceKind: 'rich',
    metaHint: richMetaHint,
    resetKey: tab.id,
    onAddToChat: onAddQuoteToChat,
    onAskInSideChat
  })

  if (!richPreview) return null

  const resolveQuoteForAction = () =>
    selectionBar.captureSelectionQuote() ??
    buildWholeFileQuote({
      relPath: file.relPath,
      absPath: file.absPath,
      isExternal: isExternalFile,
      sourceKind: 'rich',
      metaHint: richMetaHint
    })

  const buildChatContextMenuItems = () => {
    const selectionQuote = selectionBar.captureSelectionQuote()
    const targetQuote =
      selectionQuote ??
      buildWholeFileQuote({
        relPath: file.relPath,
        absPath: file.absPath,
        isExternal: isExternalFile,
        sourceKind: 'rich',
        metaHint: richMetaHint
      })
    if (!targetQuote) return undefined
    const hint = selectionQuote ? '选中内容' : '当前文件'
    const items = []
    if (onAddQuoteToChat) {
      items.push({
        id: 'rich-add-to-chat',
        label: '添加到对话',
        hint,
        onSelect: () => {
          onAddQuoteToChat(targetQuote)
          selectionBar.dismiss(true)
        }
      })
    }
    if (onAskInSideChat) {
      items.push({
        id: 'rich-ask-side-chat',
        label: '在侧边聊天提问',
        hint,
        onSelect: () => {
          onAskInSideChat(targetQuote)
          selectionBar.dismiss(true)
        }
      })
    }
    return items.length > 0 ? items : undefined
  }

  const handleCopyPath = () => {
    void copyToClipboard(displayPath).then((ok) => {
      pushToast({
        message: ok
          ? `已复制路径：${displayPath}`
          : '复制路径失败',
        tone: ok ? 'success' : 'error',
        durationMs: 2000
      })
    })
  }

  const handleManualRefresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void onRefresh()
      .catch((err) => {
        pushToast({
          message: `刷新预览失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 2800
        })
      })
      .finally(() => setRefreshing(false))
  }

  return (
    <div ref={rootRef} className="preview-pane-root" data-testid="rich-file-preview" tabIndex={-1}>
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
              title="将当前选区或文件上下文添加到对话"
              aria-label="添加到对话"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const quote = resolveQuoteForAction()
                if (quote) {
                  onAddQuoteToChat(quote)
                  selectionBar.dismiss(true)
                }
              }}
            >
              <CornerDownRight size={13} />
            </button>
          )}
          {onAskInSideChat && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在侧边聊天针对当前选区或文件提问（不污染主会话上下文）"
              aria-label="在侧边聊天提问"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const quote = resolveQuoteForAction()
                if (quote) {
                  onAskInSideChat(quote)
                  selectionBar.dismiss(true)
                }
              }}
            >
              <MessagesSquare size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="刷新预览"
            aria-label="刷新预览"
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
            title="复制路径"
            aria-label="复制路径"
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
            <button type="button" onClick={onOpenBlame}>
              <History size={12} />
              历史
            </button>
          )}
        </div>
      </div>

      <div
        ref={contentRef}
        style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
        onContextMenu={(e) => {
          onOpenFileMenu(e, file.relPath, {
            isExternal: isExternalFile,
            absPath: file.absPath,
            extraItems: buildChatContextMenuItems()
          })
        }}
      >
        <RichPreviewSurface
          projectId={projectId}
          worktreePath={worktreePath}
          relPath={file.relPath}
          absPath={file.absPath}
          isExternal={isExternalFile}
          richPreview={richPreview}
          onOpenLocalPath={onOpenLocalPath}
        />
      </div>

      {selectionBar.toolbar && (
        <ChatSelectionToolbar
          position={selectionBar.toolbar.position}
          copied={selectionBar.copied}
          onAddToChat={selectionBar.handleAddToChat}
          onAskInSideChat={selectionBar.handleAskInSideChat}
          onCopy={selectionBar.handleCopy}
        />
      )}
    </div>
  )
}
