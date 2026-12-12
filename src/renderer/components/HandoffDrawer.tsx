import React, { useEffect, useMemo, useRef, useState } from 'react'
import '../styles/09-home-approvals-workflow.css'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  RotateCcw,
  X
} from 'lucide-react'
import { pushToast } from '../stores/toastStore'
import { useHandoffStore } from '../stores/handoffStore'
import { copyToClipboard } from '../utils/clipboard'
import { formatHandoffBytes, resolveAdjacentHandoffFile } from '../utils/composerHelpers'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import { isElementVisibleForFocus } from './ModalShell'

const DRAWER_FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

function getDrawerFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE_SELECTOR)).filter(
    isElementVisibleForFocus
  )
}

export interface HandoffDrawerProps {
  onMarkdownLinkClick: (e: React.MouseEvent<HTMLDivElement>) => void
  onMarkdownContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void
}

export const HandoffDrawer: React.FC<HandoffDrawerProps> = ({
  onMarkdownLinkClick,
  onMarkdownContextMenu
}) => {
  const {
    drawerHandoff,
    drawerTarget,
    drawerLoading,
    drawerError,
    handoffsBySession,
    openHandoffDrawer,
    closeHandoffDrawer
  } = useHandoffStore(
    useShallow((s) => ({
      drawerHandoff: s.drawerHandoff,
      drawerTarget: s.drawerTarget,
      drawerLoading: s.drawerLoading,
      drawerError: s.drawerError,
      handoffsBySession: s.handoffsBySession,
      openHandoffDrawer: s.openHandoffDrawer,
      closeHandoffDrawer: s.closeHandoffDrawer
    }))
  )
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const drawerRef = useRef<HTMLElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const mouseDownOnBackdropRef = useRef(false)

  const isOpen = Boolean(drawerHandoff || drawerTarget || drawerLoading || drawerError)
  const activeSessionId = drawerTarget?.sessionId ?? drawerHandoff?.sessionId ?? null
  const currentFileName = drawerHandoff?.fileName ?? drawerTarget?.fileName ?? null
  const sessionHandoffs = useMemo(
    () => (activeSessionId ? handoffsBySession[activeSessionId] ?? [] : []),
    [activeSessionId, handoffsBySession]
  )

  const prevNav = useMemo(
    () => resolveAdjacentHandoffFile(sessionHandoffs, currentFileName, -1),
    [sessionHandoffs, currentFileName]
  )
  const nextNav = useMemo(
    () => resolveAdjacentHandoffFile(sessionHandoffs, currentFileName, 1),
    [sessionHandoffs, currentFileName]
  )
  const hasMultipleHandoffs = sessionHandoffs.length > 1 && prevNav.currentIndex >= 0

  useEffect(() => {
    if (!isOpen) return
    return pushModalEscape(() => closeHandoffDrawer())
  }, [isOpen, closeHandoffDrawer])

  // Capture focus on open, place initial focus inside drawer, and restore focus on close
  useEffect(() => {
    if (!isOpen) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null

    const raf = window.requestAnimationFrame(() => {
      const closeBtn = closeBtnRef.current
      if (closeBtn && closeBtn.isConnected && isElementVisibleForFocus(closeBtn)) {
        closeBtn.focus()
        return
      }
      const drawer = drawerRef.current
      if (!drawer) return
      const focusables = getDrawerFocusables(drawer)
      if (focusables.length > 0) {
        focusables[0].focus()
      } else {
        drawer.focus()
      }
    })

    return () => {
      window.cancelAnimationFrame(raf)
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        try {
          prev.focus()
        } catch {
          // ignore focus errors
        }
      }
    }
  }, [isOpen])

  // Reset copy status and body scroll position when switching documents
  useEffect(() => {
    setCopied(false)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0
    }
  }, [drawerHandoff?.filePath, drawerTarget?.sessionId, drawerTarget?.fileName])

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

  const handleBackdropMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    mouseDownOnBackdropRef.current = e.target === e.currentTarget
  }

  const handleBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const startedOnBackdrop = mouseDownOnBackdropRef.current
    mouseDownOnBackdropRef.current = false
    if (!startedOnBackdrop || e.target !== e.currentTarget) return
    closeHandoffDrawer()
  }

  const handleDrawerKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab') return
    const drawer = drawerRef.current
    if (!drawer) return
    const focusables = getDrawerFocusables(drawer)
    if (focusables.length === 0) {
      e.preventDefault()
      drawer.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const current = document.activeElement
    if (e.shiftKey) {
      if (current === first || current === drawer || !drawer.contains(current)) {
        e.preventDefault()
        last.focus()
      }
    } else if (current === last || !drawer.contains(current)) {
      e.preventDefault()
      first.focus()
    }
  }

  const handleCopy = async () => {
    if (!drawerHandoff || drawerLoading) return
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

  const displayTitle =
    drawerHandoff?.fileName ??
    drawerTarget?.fileName ??
    (drawerLoading ? '正在加载交接文档…' : '交接文档预览')

  return (
    <div
      className="wf-drawer-backdrop"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <aside
        ref={drawerRef}
        className="wf-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={currentFileName ? `交接文档预览：${currentFileName}` : '交接文档预览'}
        tabIndex={-1}
        onKeyDown={handleDrawerKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-header wf-drawer-header">
          <div className="wf-drawer-title-group">
            <span className="wf-drawer-icon">
              <FileText size={14} />
            </span>
            <div className="wf-drawer-meta">
              <strong className="ellipsis">{displayTitle}</strong>
              {drawerHandoff && !drawerLoading && (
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
            {hasMultipleHandoffs && activeSessionId && (
              <div className="wf-drawer-nav" role="group" aria-label="切换会话交接文档">
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title={prevNav.target ? `上一份：${prevNav.target.fileName}` : '上一份'}
                  aria-label="上一份交接文档"
                  disabled={!prevNav.target}
                  onClick={() => {
                    if (prevNav.target) {
                      void openHandoffDrawer(activeSessionId, prevNav.target.fileName)
                    }
                  }}
                >
                  <ChevronLeft size={13} />
                </button>
                <span className="wf-drawer-nav-count">
                  {prevNav.currentIndex + 1}/{sessionHandoffs.length}
                </span>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title={nextNav.target ? `下一份：${nextNav.target.fileName}` : '下一份'}
                  aria-label="下一份交接文档"
                  disabled={!nextNav.target}
                  onClick={() => {
                    if (nextNav.target) {
                      void openHandoffDrawer(activeSessionId, nextNav.target.fileName)
                    }
                  }}
                >
                  <ChevronRight size={13} />
                </button>
              </div>
            )}
            {drawerHandoff && !drawerLoading && (
              <button type="button" onClick={() => void handleCopy()}>
                {copied ? <Check size={12} className="wf-icon-success" /> : <Copy size={12} />}
                <span>{copied ? '已复制' : '复制原文'}</span>
              </button>
            )}
            <button
              ref={closeBtnRef}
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

        {drawerHandoff && !drawerLoading && (
          <div className="wf-drawer-path-bar" title={drawerHandoff.filePath}>
            {drawerHandoff.filePath}
          </div>
        )}

        <div
          ref={bodyRef}
          className="scroll-area wf-drawer-body"
          onClick={onMarkdownLinkClick}
          onContextMenu={onMarkdownContextMenu}
        >
          {drawerLoading && (
            <div className="wf-drawer-loading">
              <Loader2 size={15} className="spin" />
              <span>
                {drawerTarget?.fileName
                  ? `正在读取 ${drawerTarget.fileName}…`
                  : '正在读取交接文档…'}
              </span>
            </div>
          )}
          {drawerError && (
            <div className="wf-error-banner" role="alert">
              <span className="wf-inline-flex">
                <AlertTriangle size={13} />
                <span>{drawerError}</span>
              </span>
              {drawerTarget && (
                <button
                  type="button"
                  className="ghost wf-compact-btn"
                  onClick={() => void openHandoffDrawer(drawerTarget.sessionId, drawerTarget.fileName)}
                >
                  <RotateCcw size={12} />
                  <span>重试</span>
                </button>
              )}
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
