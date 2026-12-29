import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import '../../styles/04a-lightbox.css'
import { splitRelPath } from '@shared/runtimeGuards'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerDownRight,
  FileCode2,
  ImagePlus,
  Loader2,
  MessageSquare,
  Paperclip,
  Pencil,
  RotateCcw,
  Trash2,
  X
} from 'lucide-react'
import type { ChatSessionReference, StagedAttachment } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import { copyImageToClipboard } from '../../utils/clipboard'
import {
  buildQuotePreview,
  formatQuoteRoleLabel,
  type ChatQuoteItem
} from '../../utils/chatSelectionHelpers'
import {
  formatHandoffBytes,
  removeReferencedFileFromText,
  shouldHideAttachmentChipName,
  type AnnotatedAttachmentOrigin
} from '../../utils/composerHelpers'
import { isAnnotatableMimeType } from '../../utils/imageAnnotation/annotationGeometry'
import type { AnnotationOp } from '../../utils/imageAnnotation/annotationTypes'
import type { ImageAnnotatorApplyPayload } from '../annotator/useImageAnnotator'
import { ModalShell } from '../ModalShell'

const LazyImageAnnotatorModal = React.lazy(() =>
  import('../annotator/ImageAnnotatorModal').then((m) => ({
    default: m.ImageAnnotatorModal
  }))
)

export interface ComposerAttachmentAnnotationBridge {
  readonly origins: Record<string, AnnotatedAttachmentOrigin>
  readonly onReplace: (
    oldAttachmentId: string,
    nextAttachment: StagedAttachment,
    nextPreviewUrl: string,
    ops: readonly AnnotationOp[]
  ) => void
  readonly onRestore: (annotatedAttachmentId: string) => void
}

export interface ActiveAnnotatorTarget {
  readonly sessionId: string
  readonly attachmentId: string
  readonly imageSrc: string
  readonly originalFileName: string
  readonly mimeType: string
  readonly initialOps: readonly AnnotationOp[]
  readonly hasOriginalToRestore: boolean
}

export interface PreviewableAttachmentItem {
  att: StagedAttachment
  src: string
}

export interface ComposerAttachmentLightboxState {
  previewableAttachments: PreviewableAttachmentItem[]
  lightboxIndex: number
  activeLightboxItem: PreviewableAttachmentItem | null
  lightboxCopied: boolean
  annotatedOrigins: Record<string, AnnotatedAttachmentOrigin>
  canAnnotateAttachments: boolean
  activeAnnotatorTarget: ActiveAnnotatorTarget | null
  openLightbox: (attachmentId: string) => void
  closeLightbox: () => void
  stepLightbox: (delta: -1 | 1) => void
  handleRemoveFromLightbox: () => void
  handleCopyLightboxImage: () => Promise<void>
  openAnnotator: (attachmentId: string) => void
  closeAnnotator: () => void
  handleAnnotatorApply: (payload: ImageAnnotatorApplyPayload) => void
  handleRestoreOriginalAttachment: (annotatedAttachmentId: string) => void
}

export function useComposerAttachmentLightbox(params: {
  sessionId: string
  focusSignal?: number
  attachments: StagedAttachment[]
  previewUrls: Record<string, string>
  onRemoveAttachment: (id: string) => void
  attachmentAnnotation?: ComposerAttachmentAnnotationBridge
}): ComposerAttachmentLightboxState {
  const {
    sessionId,
    focusSignal,
    attachments,
    previewUrls,
    onRemoveAttachment,
    attachmentAnnotation
  } = params
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<string | null>(null)
  const [annotatingAttachmentId, setAnnotatingAttachmentId] = useState<string | null>(null)
  const [lightboxCopied, setLightboxCopied] = useState(false)

  useEffect(() => {
    setLightboxAttachmentId(null)
    setAnnotatingAttachmentId(null)
  }, [sessionId, focusSignal])

  const annotatedOrigins = useMemo(
    () => attachmentAnnotation?.origins ?? {},
    [attachmentAnnotation]
  )
  const canAnnotateAttachments = Boolean(attachmentAnnotation)

  const previewableAttachments = useMemo(
    () =>
      attachments
        .map((att) => ({
          att,
          src: previewUrls[att.id] ?? ''
        }))
        .filter((item) => Boolean(item.src)),
    [attachments, previewUrls]
  )

  const lightboxIndex = useMemo(
    () =>
      lightboxAttachmentId
        ? previewableAttachments.findIndex((item) => item.att.id === lightboxAttachmentId)
        : -1,
    [lightboxAttachmentId, previewableAttachments]
  )
  const activeLightboxItem =
    lightboxIndex >= 0 ? (previewableAttachments[lightboxIndex] ?? null) : null

  const activeAnnotatorTarget = useMemo<ActiveAnnotatorTarget | null>(() => {
    if (!annotatingAttachmentId || !attachmentAnnotation) return null
    const att = attachments.find((item) => item.id === annotatingAttachmentId)
    if (!att || !isAnnotatableMimeType(att.mimeType, att.fileName)) return null
    const currentSrc = previewUrls[att.id] ?? ''
    const origin = annotatedOrigins[att.id]
    const baseSrc = origin?.originalPreviewUrl || currentSrc
    if (!baseSrc) return null
    return {
      sessionId,
      attachmentId: att.id,
      imageSrc: baseSrc,
      originalFileName: origin?.original.fileName || att.fileName,
      mimeType: origin?.original.mimeType || att.mimeType,
      initialOps: origin?.ops ?? [],
      hasOriginalToRestore: Boolean(origin)
    }
  }, [
    annotatingAttachmentId,
    attachmentAnnotation,
    attachments,
    previewUrls,
    annotatedOrigins,
    sessionId
  ])

  useEffect(() => {
    if (lightboxAttachmentId && lightboxIndex < 0) {
      setLightboxAttachmentId(null)
    }
  }, [lightboxAttachmentId, lightboxIndex])

  useEffect(() => {
    if (annotatingAttachmentId && !activeAnnotatorTarget) {
      setAnnotatingAttachmentId(null)
    }
  }, [annotatingAttachmentId, activeAnnotatorTarget])

  const stepLightbox = useCallback(
    (delta: -1 | 1) => {
      if (previewableAttachments.length <= 1 || lightboxIndex < 0) return
      const nextIdx =
        (lightboxIndex + delta + previewableAttachments.length) % previewableAttachments.length
      const nextItem = previewableAttachments[nextIdx]
      if (nextItem) {
        setLightboxAttachmentId(nextItem.att.id)
      }
    },
    [previewableAttachments, lightboxIndex]
  )

  useEffect(() => {
    // Suspend Lightbox arrow-key navigation while the layered annotator modal is open
    if (!activeLightboxItem || activeAnnotatorTarget || previewableAttachments.length <= 1) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        stepLightbox(-1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        stepLightbox(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeLightboxItem, activeAnnotatorTarget, previewableAttachments.length, stepLightbox])

  const handleRemoveFromLightbox = useCallback(() => {
    if (!activeLightboxItem) return
    const removeId = activeLightboxItem.att.id
    const remaining = previewableAttachments.filter((item) => item.att.id !== removeId)
    if (remaining.length > 0) {
      const nextIdx = Math.min(lightboxIndex, remaining.length - 1)
      setLightboxAttachmentId(remaining[nextIdx]?.att.id ?? null)
    } else {
      setLightboxAttachmentId(null)
    }
    if (annotatingAttachmentId === removeId) {
      setAnnotatingAttachmentId(null)
    }
    onRemoveAttachment(removeId)
  }, [
    activeLightboxItem,
    previewableAttachments,
    lightboxIndex,
    annotatingAttachmentId,
    onRemoveAttachment
  ])

  const handleCopyLightboxImage = useCallback(async () => {
    if (!activeLightboxItem?.src) return
    const ok = await copyImageToClipboard(activeLightboxItem.src)
    if (!ok) {
      pushToast({
        tone: 'error',
        message: '复制图片失败：剪贴板不可用'
      })
      return
    }
    setLightboxCopied(true)
    pushToast({
      id: 'composer-lightbox-copied',
      tone: 'success',
      message: '已复制图片到剪贴板',
      durationMs: 1800
    })
    window.setTimeout(() => setLightboxCopied(false), 1600)
  }, [activeLightboxItem])

  const openLightbox = useCallback((attachmentId: string) => {
    setLightboxAttachmentId(attachmentId)
  }, [])

  const closeLightbox = useCallback(() => {
    setLightboxAttachmentId(null)
  }, [])

  const openAnnotator = useCallback(
    (attachmentId: string) => {
      if (!attachmentAnnotation) return
      setAnnotatingAttachmentId(attachmentId)
    },
    [attachmentAnnotation]
  )

  const closeAnnotator = useCallback(() => {
    setAnnotatingAttachmentId(null)
  }, [])

  const handleAnnotatorApply = useCallback(
    (payload: ImageAnnotatorApplyPayload) => {
      if (!attachmentAnnotation || !annotatingAttachmentId) return
      const targetId = annotatingAttachmentId
      attachmentAnnotation.onReplace(targetId, payload.staged, payload.previewUrl, payload.ops)
      if (lightboxAttachmentId === targetId) {
        setLightboxAttachmentId(payload.staged.id)
      }
      setAnnotatingAttachmentId(null)
    },
    [attachmentAnnotation, annotatingAttachmentId, lightboxAttachmentId]
  )

  const handleRestoreOriginalAttachment = useCallback(
    (annotatedAttachmentId: string) => {
      if (!attachmentAnnotation) return
      const origin = annotatedOrigins[annotatedAttachmentId]
      attachmentAnnotation.onRestore(annotatedAttachmentId)
      if (origin && lightboxAttachmentId === annotatedAttachmentId) {
        setLightboxAttachmentId(origin.original.id)
      }
      if (annotatingAttachmentId === annotatedAttachmentId) {
        setAnnotatingAttachmentId(null)
      }
    },
    [attachmentAnnotation, annotatedOrigins, lightboxAttachmentId, annotatingAttachmentId]
  )

  return {
    previewableAttachments,
    lightboxIndex,
    activeLightboxItem,
    lightboxCopied,
    annotatedOrigins,
    canAnnotateAttachments,
    activeAnnotatorTarget,
    openLightbox,
    closeLightbox,
    stepLightbox,
    handleRemoveFromLightbox,
    handleCopyLightboxImage,
    openAnnotator,
    closeAnnotator,
    handleAnnotatorApply,
    handleRestoreOriginalAttachment
  }
}

export interface ComposerQuotesBarProps {
  quotes: ChatQuoteItem[]
  compact?: boolean
  onRemoveQuote?: (quoteId: string) => void
  onClearQuotes?: () => void
  onOpenFileQuote?: (
    relPath: string,
    range?: { startLine?: number; endLine?: number }
  ) => void
}

export const ComposerQuotesBar: React.FC<ComposerQuotesBarProps> = ({
  quotes,
  compact = false,
  onRemoveQuote,
  onClearQuotes,
  onOpenFileQuote
}) => {
  if (quotes.length === 0) return null
  const hasFileQuotes = quotes.some((q) => Boolean(q.fileContext))
  const headerText = compact
    ? `已引用 ${quotes.length} 段`
    : quotes.length > 1
      ? hasFileQuotes
        ? `已引用 ${quotes.length} 段内容`
        : `已引用 ${quotes.length} 段对话内容`
      : hasFileQuotes
        ? '已引用文件内容'
        : '已引用对话内容'

  return (
    <div
      className={`composer-quotes-bar${compact ? ' is-compact' : ''}`}
      aria-label={compact ? '侧边聊天引用内容' : '已引用的内容'}
    >
      <div className="composer-quotes-header">
        <span className="composer-quotes-label">
          <CornerDownRight size={11} />
          <span>{headerText}</span>
        </span>
        {quotes.length > 1 && onClearQuotes && (
          <button
            type="button"
            className="composer-quotes-clear"
            title="清空全部引用"
            onClick={onClearQuotes}
          >
            {compact ? '清空' : '清空全部'}
          </button>
        )}
      </div>
      <div className="composer-quotes-list">
        {quotes.map((q) => {
          const fc = q.fileContext ?? null
          const badgeLabel = formatQuoteRoleLabel(q)
          const canJumpToFile = Boolean(fc && !fc.isExternal && onOpenFileQuote)
          const tooltipLines = [
            fc
              ? `${fc.isExternal ? fc.absPath || fc.relPath : fc.relPath}${
                  fc.startLine
                    ? `:L${fc.startLine}${fc.endLine && fc.endLine > fc.startLine ? `-L${fc.endLine}` : ''}`
                    : ''
                }${fc.symbolHint ? ` · ${fc.symbolHint}` : ''}`
              : null,
            q.text
          ].filter(Boolean)
          return (
            <div key={q.id} className="composer-quote-card" title={tooltipLines.join('\n')}>
              {canJumpToFile && fc ? (
                <button
                  type="button"
                  className="composer-quote-badge is-file is-clickable"
                  title={`点击在右侧定位 ${fc.relPath}${fc.startLine ? `:L${fc.startLine}` : ''}`}
                  onClick={() =>
                    onOpenFileQuote?.(
                      fc.relPath,
                      fc.startLine
                        ? { startLine: fc.startLine, endLine: fc.endLine ?? fc.startLine }
                        : undefined
                    )
                  }
                >
                  <FileCode2 size={10} />
                  <span>{badgeLabel}</span>
                </button>
              ) : (
                <span className={`composer-quote-badge${fc ? ' is-file' : ''}`}>
                  {fc && <FileCode2 size={10} />}
                  <span>{badgeLabel}</span>
                </span>
              )}
              {fc?.symbolHint && !fc.isWholeFile && (
                <span className="composer-quote-symbol" title={`所在作用域：${fc.symbolHint}`}>
                  {fc.symbolHint}
                </span>
              )}
              <span className="composer-quote-preview">
                {buildQuotePreview(q.text, compact ? 120 : undefined)}
              </span>
              {onRemoveQuote && (
                <button
                  type="button"
                  className="composer-quote-remove"
                  title="移除该引用"
                  aria-label="移除该引用"
                  onClick={() => onRemoveQuote(q.id)}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface ComposerAttachmentBarProps {
  attachments: StagedAttachment[]
  previewUrls: Record<string, string>
  stagingCount: number
  referencedFiles: string[]
  referencedSessions?: readonly ChatSessionReference[]
  value: string
  onChange: (next: string) => void
  onRemoveAttachment: (id: string) => void
  onOpenLightbox: (id: string) => void
  annotatedOrigins?: Record<string, AnnotatedAttachmentOrigin>
  onOpenAnnotator?: (id: string) => void
  onRestoreOriginalAttachment?: (id: string) => void
  onOpenFilePreview?: (relPath: string) => void
  onRemoveReferencedSession?: (sessionId: string) => void
  onOpenReferencedSession?: (sessionId: string) => void
}

export const ComposerAttachmentBar: React.FC<ComposerAttachmentBarProps> = ({
  attachments,
  previewUrls,
  stagingCount,
  referencedFiles,
  referencedSessions = [],
  value,
  onChange,
  onRemoveAttachment,
  onOpenLightbox,
  annotatedOrigins,
  onOpenAnnotator,
  onRestoreOriginalAttachment,
  onOpenFilePreview,
  onRemoveReferencedSession,
  onOpenReferencedSession
}) => {
  if (
    attachments.length === 0 &&
    stagingCount === 0 &&
    referencedFiles.length === 0 &&
    referencedSessions.length === 0
  ) {
    return null
  }

  return (
    <div className="composer-chips-bar">
      {stagingCount > 0 && (
        <div
          className="composer-attachment-chip composer-attachment-staging"
          role="status"
          aria-live="polite"
        >
          <Loader2 size={13} className="spin composer-status-spinner" />
          <span>{stagingCount > 1 ? `加载附件中… (${stagingCount})` : '加载附件中…'}</span>
        </div>
      )}

      {attachments.map((att) => {
        const thumb = previewUrls[att.id]
        const compactThumbOnly = shouldHideAttachmentChipName(att.fileName, Boolean(thumb))
        const canAnnotate =
          Boolean(thumb) &&
          Boolean(onOpenAnnotator) &&
          isAnnotatableMimeType(att.mimeType, att.fileName)
        const isAnnotated = Boolean(annotatedOrigins?.[att.id])
        const tooltipSuffix = att.fileName
          ? `：${att.fileName} (${formatHandoffBytes(att.size)})`
          : ` (${formatHandoffBytes(att.size)})`
        return (
          <div
            key={att.id}
            className={`composer-attachment-chip${compactThumbOnly ? ' is-thumb-only' : ''}${
              isAnnotated ? ' is-annotated' : ''
            }`}
            title={
              att.fileName
                ? `${att.fileName} (${formatHandoffBytes(att.size)})${isAnnotated ? ' · 已标注' : ''}`
                : `粘贴的图片 (${formatHandoffBytes(att.size)})${isAnnotated ? ' · 已标注' : ''}`
            }
          >
            <button
              type="button"
              className="composer-attachment-preview-trigger"
              disabled={!thumb}
              title={thumb ? `点击查看大图${tooltipSuffix}` : att.fileName || '附件'}
              aria-label={att.fileName ? `查看大图 ${att.fileName}` : '查看大图'}
              onClick={() => {
                if (thumb) onOpenLightbox(att.id)
              }}
            >
              {thumb ? (
                <img
                  src={thumb}
                  alt={att.fileName || '图片附件'}
                  className="composer-attachment-thumb"
                />
              ) : att.mimeType.startsWith('image/') ? (
                <ImagePlus size={14} className="composer-attachment-fallback-icon" />
              ) : (
                <Paperclip size={14} className="composer-attachment-fallback-icon" />
              )}
              {!compactThumbOnly && (
                <span className="ellipsis composer-attachment-name">{att.fileName}</span>
              )}
            </button>
            {isAnnotated && (
              <span className="composer-attachment-annotated-badge" title="已标注（悬停可二次编辑或还原原图）">
                已标
              </span>
            )}
            {canAnnotate && onOpenAnnotator && (
              <button
                type="button"
                className="composer-attachment-annotate-btn"
                title={isAnnotated ? '继续标注截图' : '标注截图'}
                aria-label={att.fileName ? `标注截图 ${att.fileName}` : '标注截图'}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenAnnotator(att.id)
                }}
              >
                <Pencil size={10} />
              </button>
            )}
            {isAnnotated && onRestoreOriginalAttachment && (
              <button
                type="button"
                className="composer-attachment-restore-btn"
                title="还原原图"
                aria-label={att.fileName ? `还原原图 ${att.fileName}` : '还原原图'}
                onClick={(e) => {
                  e.stopPropagation()
                  onRestoreOriginalAttachment(att.id)
                }}
              >
                <RotateCcw size={10} />
              </button>
            )}
            <button
              type="button"
              className={
                compactThumbOnly
                  ? 'composer-attachment-remove'
                  : 'icon-btn icon-btn-sm composer-attachment-remove'
              }
              title="移除附件"
              aria-label={att.fileName ? `移除附件 ${att.fileName}` : '移除图片附件'}
              onClick={(e) => {
                e.stopPropagation()
                onRemoveAttachment(att.id)
              }}
            >
              <X size={compactThumbOnly ? 11 : 12} strokeWidth={compactThumbOnly ? 2.4 : 2} />
            </button>
          </div>
        )
      })}

      {referencedSessions.map((ref) => {
        const engLabel =
          ref.engine === 'agy' ? 'AGY' : ref.engine === 'codex' ? 'Codex' : 'WorkBuddy'
        const metaTip = ref.projectName
          ? `${ref.title}（${ref.projectName} · ${engLabel}）`
          : `${ref.title}（${engLabel}）`
        return (
          <div key={ref.sessionId} className="composer-session-chip-wrap" title={metaTip}>
            <button
              type="button"
              className="composer-session-chip"
              title={`点击跳转至引用对话：${metaTip}`}
              onClick={() => onOpenReferencedSession?.(ref.sessionId)}
            >
              <MessageSquare size={12} />
              <span className="composer-session-chip-title ellipsis">{ref.title}</span>
              <span className={`composer-session-chip-engine is-${ref.engine}`}>{engLabel}</span>
            </button>
            {onRemoveReferencedSession && (
              <button
                type="button"
                className="composer-session-chip-remove"
                title={`移除引用对话「${ref.title}」`}
                aria-label={`移除引用对话 ${ref.title}`}
                onClick={() => onRemoveReferencedSession(ref.sessionId)}
              >
                <X size={11} />
              </button>
            )}
          </div>
        )
      })}

      {referencedFiles.map((relPath) => (
        <div key={relPath} className="composer-file-chip-wrap" title={relPath}>
          <button
            type="button"
            className="composer-file-chip"
            title={`点击在右侧工作台预览 ${relPath}`}
            onClick={() => onOpenFilePreview?.(relPath)}
          >
            <FileCode2 size={12} />
            <span>{splitRelPath(relPath).fileName}</span>
          </button>
          <button
            type="button"
            className="composer-file-chip-remove"
            title={`移除引用 @${relPath}`}
            aria-label={`移除引用 ${relPath}`}
            onClick={() => onChange(removeReferencedFileFromText(value, relPath))}
          >
            <X size={11} />
          </button>
        </div>
      ))}
    </div>
  )
}

export interface ComposerAttachmentLightboxProps {
  lightbox: ComposerAttachmentLightboxState
}

export const ComposerAttachmentLightbox: React.FC<ComposerAttachmentLightboxProps> = ({
  lightbox
}) => {
  const {
    activeLightboxItem,
    previewableAttachments,
    lightboxIndex,
    lightboxCopied,
    annotatedOrigins,
    canAnnotateAttachments,
    activeAnnotatorTarget,
    closeLightbox,
    stepLightbox,
    handleCopyLightboxImage,
    handleRemoveFromLightbox,
    openAnnotator,
    closeAnnotator,
    handleAnnotatorApply,
    handleRestoreOriginalAttachment
  } = lightbox

  const canAnnotateActiveLightbox = Boolean(
    activeLightboxItem &&
      canAnnotateAttachments &&
      isAnnotatableMimeType(activeLightboxItem.att.mimeType, activeLightboxItem.att.fileName)
  )
  const isActiveLightboxAnnotated = Boolean(
    activeLightboxItem && annotatedOrigins[activeLightboxItem.att.id]
  )

  return (
    <>
      <ModalShell
        open={Boolean(activeLightboxItem)}
        onClose={closeLightbox}
        ariaLabel={
          activeLightboxItem ? `预览附件图片：${activeLightboxItem.att.fileName}` : '预览附件图片'
        }
        cardClassName="composer-lightbox-card"
      >
        {activeLightboxItem && (
          <>
            <div className="panel-header composer-lightbox-header">
              <div className="composer-lightbox-title-group">
                <strong className="ellipsis">{activeLightboxItem.att.fileName}</strong>
                <span className="badge">{formatHandoffBytes(activeLightboxItem.att.size)}</span>
                {isActiveLightboxAnnotated && (
                  <span className="badge composer-lightbox-annotated-badge">已标注</span>
                )}
                {previewableAttachments.length > 1 && (
                  <span className="badge">
                    {lightboxIndex + 1} / {previewableAttachments.length}
                  </span>
                )}
              </div>
              <div className="composer-lightbox-actions">
                {previewableAttachments.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="icon-btn"
                      title="上一张 (←)"
                      aria-label="上一张附件图片"
                      onClick={() => stepLightbox(-1)}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="下一张 (→)"
                      aria-label="下一张附件图片"
                      onClick={() => stepLightbox(1)}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </>
                )}
                {canAnnotateActiveLightbox && (
                  <button
                    type="button"
                    className="ghost composer-lightbox-annotate-btn"
                    title={isActiveLightboxAnnotated ? '在原图上继续编辑标注' : '打开轻标注弹窗'}
                    onClick={() => openAnnotator(activeLightboxItem.att.id)}
                  >
                    <Pencil size={12} />
                    <span>{isActiveLightboxAnnotated ? '继续标注' : '标注'}</span>
                  </button>
                )}
                {isActiveLightboxAnnotated && (
                  <button
                    type="button"
                    className="ghost composer-lightbox-restore-btn"
                    title="一键还原为未标注原图"
                    onClick={() => handleRestoreOriginalAttachment(activeLightboxItem.att.id)}
                  >
                    <RotateCcw size={12} />
                    <span>还原原图</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ghost composer-lightbox-copy-btn"
                  title="复制图片到剪贴板"
                  onClick={() => void handleCopyLightboxImage()}
                >
                  {lightboxCopied ? (
                    <>
                      <Check size={12} style={{ color: 'var(--green)' }} />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy size={12} />
                      <span>复制图片</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  className="danger composer-lightbox-remove-btn"
                  title="从当前草稿移除此附件"
                  onClick={handleRemoveFromLightbox}
                >
                  <Trash2 size={12} />
                  <span>移除</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭 (Esc)"
                  aria-label="关闭图片预览"
                  onClick={closeLightbox}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="composer-lightbox-body">
              <img
                src={activeLightboxItem.src}
                alt={activeLightboxItem.att.fileName}
                className="composer-lightbox-img"
              />
            </div>
          </>
        )}
      </ModalShell>

      {activeAnnotatorTarget && (
        <Suspense fallback={null}>
          <LazyImageAnnotatorModal
            open={true}
            sessionId={activeAnnotatorTarget.sessionId}
            imageSrc={activeAnnotatorTarget.imageSrc}
            originalFileName={activeAnnotatorTarget.originalFileName}
            mimeType={activeAnnotatorTarget.mimeType}
            initialOps={activeAnnotatorTarget.initialOps}
            hasOriginalToRestore={activeAnnotatorTarget.hasOriginalToRestore}
            onApply={handleAnnotatorApply}
            onRestoreOriginal={
              activeAnnotatorTarget.hasOriginalToRestore
                ? () => handleRestoreOriginalAttachment(activeAnnotatorTarget.attachmentId)
                : undefined
            }
            onClose={closeAnnotator}
          />
        </Suspense>
      )}
    </>
  )
}
