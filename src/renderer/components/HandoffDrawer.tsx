import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, Copy, FileText, Loader2, X } from 'lucide-react'
import { pushToast } from '../stores/toastStore'
import { useWorkflowStore } from '../stores/workflowStore'
import { copyToClipboard } from '../utils/clipboard'
import { formatHandoffBytes } from '../utils/composerHelpers'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'

export interface HandoffDrawerProps {
  onMarkdownLinkClick: (e: React.MouseEvent<HTMLDivElement>) => void
  onMarkdownContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void
}

export const HandoffDrawer: React.FC<HandoffDrawerProps> = ({
  onMarkdownLinkClick,
  onMarkdownContextMenu
}) => {
  const { drawerHandoff, drawerLoading, drawerError, closeHandoffDrawer } = useWorkflowStore()
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const isOpen = Boolean(drawerHandoff || drawerLoading || drawerError)

  useEffect(() => {
    if (!isOpen) return
    return pushModalEscape(() => closeHandoffDrawer())
  }, [isOpen, closeHandoffDrawer])

  useEffect(() => {
    setCopied(false)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [drawerHandoff?.filePath])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const renderedHtml = useMemo(
    () => (drawerHandoff?.content ? renderSafeMarkdownHtml(drawerHandoff.content) : ''),
    [drawerHandoff?.content]
  )

  if (!isOpen) return null

  const handleCopy = async () => {
    if (!drawerHandoff) return
    const ok = await copyToClipboard(drawerHandoff.content)
    if (ok) {
      setCopied(true)
      pushToast({
        id: 'handoff-copy-ok',
        tone: 'success',
        message: `已复制交接文档原文（${drawerHandoff.fileName}）`,
        durationMs: 2400
      })
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 1800)
    } else {
      pushToast({
        tone: 'error',
        message: '复制交接文档失败：剪贴板不可用'
      })
    }
  }

  return (
    <div className="wf-drawer-backdrop" onClick={() => closeHandoffDrawer()}>
      <aside
        className="wf-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={drawerHandoff ? `交接文档预览：${drawerHandoff.fileName}` : '交接文档预览'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-header wf-drawer-header">
          <div className="wf-drawer-title-group">
            <span className="wf-drawer-icon">
              <FileText size={14} />
            </span>
            <div className="wf-drawer-meta">
              <strong className="ellipsis">
                {drawerHandoff?.fileName ?? (drawerLoading ? '正在加载交接文档…' : '交接文档预览')}
              </strong>
              {drawerHandoff && (
                <div className="wf-drawer-submeta">
                  <span>{formatHandoffBytes(drawerHandoff.size)}</span>
                  <span>·</span>
                  <span>
                    更新于 {new Date(drawerHandoff.updatedAt).toLocaleString('zh-CN', { hour12: false })}
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="wf-drawer-actions">
            {drawerHandoff && (
              <button type="button" onClick={() => void handleCopy()}>
                {copied ? <Check size={12} className="wf-icon-success" /> : <Copy size={12} />}
                <span>{copied ? '已复制' : '复制原文'}</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title="关闭 (Esc)"
              aria-label="关闭交接文档抽屉"
              onClick={() => closeHandoffDrawer()}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {drawerHandoff && (
          <div className="wf-drawer-path-bar" title={drawerHandoff.filePath}>
            {drawerHandoff.filePath}
          </div>
        )}

        <div
          className="scroll-area wf-drawer-body"
          onClick={onMarkdownLinkClick}
          onContextMenu={onMarkdownContextMenu}
        >
          {drawerLoading && (
            <div className="wf-drawer-loading">
              <Loader2 size={15} className="spin" />
              <span>正在读取交接文档…</span>
            </div>
          )}
          {drawerError && (
            <div className="wf-error-banner" role="alert">
              <span className="wf-inline-flex">
                <AlertTriangle size={13} />
                <span>{drawerError}</span>
              </span>
            </div>
          )}
          {drawerHandoff && !drawerLoading && (
            <div className="md-body" dangerouslySetInnerHTML={{ __html: renderedHtml }} />
          )}
        </div>
      </aside>
    </div>
  )
}
