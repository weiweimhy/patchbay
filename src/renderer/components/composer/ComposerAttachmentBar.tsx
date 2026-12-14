import React, { useCallback, useEffect, useMemo, useState } from 'react'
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
  shouldHideAttachmentChipName
} from '../../utils/composerHelpers'
import { ModalShell } from '../ModalShell'

export interface PreviewableAttachmentItem {
  att: StagedAttachment
  src: string
}

export interface ComposerAttachmentLightboxState {
  previewableAttachments: PreviewableAttachmentItem[]
  lightboxIndex: number
  activeLightboxItem: PreviewableAttachmentItem | null
  lightboxCopied: boolean
  openLightbox: (attachmentId: string) => void
  closeLightbox: () => void
  stepLightbox: (delta: -1 | 1) => void
  handleRemoveFromLightbox: () => void
  handleCopyLightboxImage: () => Promise<void>
}

export function useComposerAttachmentLightbox(params: {
  sessionId: string
  focusSignal?: number
  attachments: StagedAttachment[]
  previewUrls: Record<string, string>
  onRemoveAttachment: (id: string) => void
}): ComposerAttachmentLightboxState {
  const { sessionId, focusSignal, attachments, previewUrls, onRemoveAttachment } = params
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<string | null>(null)
  const [lightboxCopied, setLightboxCopied] = useState(false)

  useEffect(() => {
    setLightboxAttachmentId(null)
  }, [sessionId, focusSignal])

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

  useEffect(() => {
    if (lightboxAttachmentId && lightboxIndex < 0) {
      setLightboxAttachmentId(null)
    }
  }, [lightboxAttachmentId, lightboxIndex])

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
    if (!activeLightboxItem || previewableAttachments.length <= 1) return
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
  }, [activeLightboxItem, previewableAttachments.length, stepLightbox])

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
    onRemoveAttachment(removeId)
  }, [activeLightboxItem, previewableAttachments, lightboxIndex, onRemoveAttachment])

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

  return {
    previewableAttachments,
    lightboxIndex,
    activeLightboxItem,
    lightboxCopied,
    openLightbox,
    closeLightbox,
    stepLightbox,
    handleRemoveFromLightbox,
    handleCopyLightboxImage
  }
}

export interface ComposerQuotesBarProps {
  quotes: ChatQuoteItem[]
  onRemoveQuote?: (quoteId: string) => void
  onClearQuotes?: () => void
}

export const ComposerQuotesBar: React.FC<ComposerQuotesBarProps> = ({
  quotes,
  onRemoveQuote,
  onClearQuotes
}) => {
  if (quotes.length === 0) return null
  return (
    <div className="composer-quotes-bar" aria-label="已引用的聊天内容">
      <div className="composer-quotes-header">
        <span className="composer-quotes-label">
          <CornerDownRight size={11} />
          <span>{quotes.length > 1 ? `已引用 ${quotes.length} 段对话内容` : '已引用对话内容'}</span>
        </span>
        {quotes.length > 1 && onClearQuotes && (
          <button
            type="button"
            className="composer-quotes-clear"
            title="清空全部引用"
            onClick={onClearQuotes}
          >
            清空全部
          </button>
        )}
      </div>
      <div className="composer-quotes-list">
        {quotes.map((q) => (
          <div key={q.id} className="composer-quote-card" title={q.text}>
            <span className="composer-quote-badge">{formatQuoteRoleLabel(q)}</span>
            <span className="composer-quote-preview">{buildQuotePreview(q.text)}</span>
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
        ))}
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
        const tooltipSuffix = att.fileName
          ? `：${att.fileName} (${formatHandoffBytes(att.size)})`
          : ` (${formatHandoffBytes(att.size)})`
        return (
          <div
            key={att.id}
            className={`composer-attachment-chip${compactThumbOnly ? ' is-thumb-only' : ''}`}
            title={
              att.fileName
                ? `${att.fileName} (${formatHandoffBytes(att.size)})`
                : `粘贴的图片 (${formatHandoffBytes(att.size)})`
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
        const engLabel = ref.engine === 'agy' ? 'AGY' : 'Codex'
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
    closeLightbox,
    stepLightbox,
    handleCopyLightboxImage,
    handleRemoveFromLightbox
  } = lightbox

  return (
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
  )
}
