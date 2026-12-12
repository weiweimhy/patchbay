import React, { memo, useCallback, useEffect, useRef, useState } from 'react'
import '../../styles/04a-lightbox.css'
import { Check, ChevronLeft, ChevronRight, Copy, X } from 'lucide-react'
import { pushToast } from '../../stores/toastStore'
import { copyImageToClipboard } from '../../utils/clipboard'
import { formatHandoffBytes } from '../../utils/composerHelpers'
import { ModalShell } from '../ModalShell'
import type { MessageLightboxItem } from './MessageAttachmentsGallery'

export interface ChatImageLightboxState {
  items: MessageLightboxItem[]
  index: number
}

export interface ChatImageLightboxProps {
  lightbox: ChatImageLightboxState | null
  onClose: () => void
  onStep: (delta: -1 | 1) => void
}

export const ChatImageLightbox: React.FC<ChatImageLightboxProps> = memo(
  ({ lightbox, onClose, onStep }) => {
    const [copied, setCopied] = useState(false)
    const copyTimerRef = useRef<number | null>(null)

    const activeItem = lightbox ? lightbox.items[lightbox.index] ?? null : null

    useEffect(() => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
      setCopied(false)
    }, [lightbox])

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
          copyTimerRef.current = null
        }
      }
    }, [])

    useEffect(() => {
      if (!lightbox || lightbox.items.length <= 1) return
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          onStep(-1)
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          onStep(1)
        }
      }
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    }, [lightbox, onStep])

    const handleCopyImage = useCallback(async () => {
      const active = lightbox ? lightbox.items[lightbox.index] : null
      if (!active?.src) return
      const ok = await copyImageToClipboard(active.src)
      if (!ok) {
        pushToast({
          tone: 'error',
          message: '复制图片失败：剪贴板不可用'
        })
        return
      }
      setCopied(true)
      pushToast({
        id: 'chat-lightbox-copied',
        tone: 'success',
        message: `已复制图片：${active.att.fileName}`,
        durationMs: 1800
      })
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 1600)
    }, [lightbox])

    return (
      <ModalShell
        open={Boolean(activeItem)}
        onClose={onClose}
        ariaLabel={activeItem ? `预览会话图片：${activeItem.att.fileName}` : '预览会话图片'}
        cardClassName="composer-lightbox-card"
      >
        {activeItem && lightbox && (
          <>
            <div className="panel-header composer-lightbox-header">
              <div className="composer-lightbox-title-group">
                <strong className="ellipsis">{activeItem.att.fileName}</strong>
                {activeItem.att.size > 0 && (
                  <span className="badge">{formatHandoffBytes(activeItem.att.size)}</span>
                )}
                {lightbox.items.length > 1 && (
                  <span className="badge">
                    {lightbox.index + 1} / {lightbox.items.length}
                  </span>
                )}
              </div>
              <div className="composer-lightbox-actions">
                {lightbox.items.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="icon-btn"
                      title="上一张 (←)"
                      aria-label="上一张会话图片"
                      onClick={() => onStep(-1)}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="下一张 (→)"
                      aria-label="下一张会话图片"
                      onClick={() => onStep(1)}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="ghost composer-lightbox-copy-btn"
                  title="复制图片到剪贴板"
                  onClick={() => void handleCopyImage()}
                >
                  {copied ? (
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
                  className="icon-btn"
                  title="关闭 (Esc)"
                  aria-label="关闭图片预览"
                  onClick={onClose}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="composer-lightbox-body">
              <img
                src={activeItem.src}
                alt={activeItem.att.fileName}
                className="composer-lightbox-img"
              />
            </div>
          </>
        )}
      </ModalShell>
    )
  }
)
ChatImageLightbox.displayName = 'ChatImageLightbox'
