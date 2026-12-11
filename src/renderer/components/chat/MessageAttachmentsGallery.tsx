import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, Loader2, Paperclip } from 'lucide-react'
import type { StagedAttachment } from '@shared/types'
import { useContextMenuStore } from '../../stores/contextMenuStore'
import { pushToast } from '../../stores/toastStore'
import { transport } from '../../transport/ElectronIpcTransport'
import {
  getCachedSessionAttachmentPreview,
  loadSessionAttachmentPreview
} from '../../utils/attachmentPreviewCache'
import { copyImageToClipboard, copyToClipboard } from '../../utils/clipboard'
import { formatHandoffBytes } from '../../utils/composerHelpers'

export interface MessageLightboxItem {
  att: StagedAttachment
  src: string
}

export interface MessageAttachmentsGalleryProps {
  sessionId: string
  attachments: StagedAttachment[]
  onOpenLightbox?: (items: MessageLightboxItem[], index: number) => void
}

export const MessageAttachmentsGallery: React.FC<MessageAttachmentsGalleryProps> = memo(
  ({ sessionId, attachments, onOpenLightbox }) => {
    const [previews, setPreviews] = useState<Record<string, string | null | undefined>>(() => {
      const initial: Record<string, string | null | undefined> = {}
      for (const att of attachments) {
        initial[att.id] = getCachedSessionAttachmentPreview(sessionId, att.absPath)
      }
      return initial
    })
    const [copiedId, setCopiedId] = useState<string | null>(null)
    const copyTimerRef = useRef<number | null>(null)

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
          copyTimerRef.current = null
        }
      }
    }, [])

    useEffect(() => {
      let cancelled = false
      const nextInitial: Record<string, string | null | undefined> = {}
      const pending: StagedAttachment[] = []
      for (const att of attachments) {
        const cached = getCachedSessionAttachmentPreview(sessionId, att.absPath)
        nextInitial[att.id] = cached
        if (cached === undefined) {
          pending.push(att)
        }
      }
      setPreviews(nextInitial)
      if (pending.length === 0) return

      const reader = transport.readSessionAttachment?.bind(transport)
      for (const att of pending) {
        void loadSessionAttachmentPreview(sessionId, att, reader).then((dataUrl) => {
          if (cancelled) return
          setPreviews((prev) =>
            prev[att.id] === dataUrl ? prev : { ...prev, [att.id]: dataUrl }
          )
        })
      }
      return () => {
        cancelled = true
      }
    }, [sessionId, attachments])

    const previewableItems = useMemo<MessageLightboxItem[]>(
      () =>
        attachments
          .map((att) => {
            const src = previews[att.id]
            return typeof src === 'string' && src ? { att, src } : null
          })
          .filter((item): item is MessageLightboxItem => item !== null),
      [attachments, previews]
    )

    const handleCopyImage = useCallback(async (att: StagedAttachment, src: string) => {
      const ok = await copyImageToClipboard(src)
      if (!ok) {
        pushToast({
          tone: 'error',
          message: '复制图片失败：剪贴板不可用'
        })
        return
      }
      setCopiedId(att.id)
      pushToast({
        id: `msg-img-copy-${att.id}`,
        tone: 'success',
        message: `已复制图片：${att.fileName}`,
        durationMs: 1800
      })
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId(null)
        copyTimerRef.current = null
      }, 1600)
    }, [])

    const openAtAttachment = useCallback(
      (attId: string) => {
        if (!onOpenLightbox || previewableItems.length === 0) return
        const idx = previewableItems.findIndex((item) => item.att.id === attId)
        if (idx >= 0) {
          onOpenLightbox(previewableItems, idx)
        }
      },
      [onOpenLightbox, previewableItems]
    )

    return (
      <div className="msg-attachments-grid">
        {attachments.map((att) => {
          const src = previews[att.id]
          const isCopied = copiedId === att.id
          if (typeof src === 'string' && src) {
            return (
              <div
                key={att.id}
                className="msg-attachment-card"
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  useContextMenuStore.getState().openMenu({
                    x: e.clientX,
                    y: e.clientY,
                    items: [
                      {
                        id: 'copy-image',
                        label: '复制图片',
                        onSelect: () => {
                          void handleCopyImage(att, src)
                        }
                      },
                      {
                        id: 'open-lightbox',
                        label: '查看大图',
                        onSelect: () => openAtAttachment(att.id)
                      },
                      {
                        id: 'copy-name',
                        label: '复制文件名',
                        onSelect: () => {
                          void copyToClipboard(att.fileName).then((ok) => {
                            if (ok) {
                              pushToast({
                                id: 'msg-img-name-copied',
                                tone: 'success',
                                message: '已复制文件名',
                                durationMs: 1500
                              })
                            }
                          })
                        }
                      }
                    ]
                  })
                }}
              >
                <button
                  type="button"
                  className="msg-attachment-thumb-btn"
                  title={`点击查看大图：${att.fileName}${att.size > 0 ? `（${formatHandoffBytes(att.size)}）` : ''}`}
                  onClick={() => openAtAttachment(att.id)}
                >
                  <img src={src} alt={att.fileName} className="msg-attachment-img" loading="lazy" />
                  <span className="msg-attachment-meta">
                    <span className="msg-attachment-caption ellipsis">{att.fileName}</span>
                    <span className="msg-attachment-sub ellipsis">
                      {att.size > 0 ? formatHandoffBytes(att.size) : '点击查看大图'}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`msg-attachment-copy-btn${isCopied ? ' is-copied' : ''}`}
                  title={isCopied ? '已复制图片' : '复制图片到剪贴板'}
                  aria-label={`复制图片 ${att.fileName}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleCopyImage(att, src)
                  }}
                >
                  {isCopied ? <Check size={12} /> : <Copy size={12} />}
                </button>
              </div>
            )
          }
          if (src === undefined) {
            return (
              <div key={att.id} className="msg-attachment-skeleton" title={att.fileName}>
                <Loader2 size={14} className="spin" />
                <span className="ellipsis">{att.fileName}</span>
              </div>
            )
          }
          return (
            <span
              key={att.id}
              className="badge msg-attachment-missing"
              title={`${att.fileName}（临时图片文件已清理或不存在）`}
            >
              <Paperclip size={11} />
              <span className="ellipsis">{att.fileName}</span>
            </span>
          )
        })}
      </div>
    )
  }
)
