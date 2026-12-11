import React, { type MutableRefObject, type RefObject } from 'react'
import {
  ChevronDown,
  ChevronRight,
  MessageSquarePlus,
  MessageSquareText,
  Pencil,
  Send,
  Trash2,
  X
} from 'lucide-react'
import type { DiffReviewDispatchMode } from '@shared/types'
import {
  formatCommentLineRange,
  shouldIgnoreDiffCommentKeyEvent,
  type DiffReviewComment
} from '../../utils/diffReviewCommentsStore'
import type { DiffCommentComposerState, ReconciledDiffComment } from './cmDiffAnnotations'

export interface DiffReviewCapsulePopoverProps {
  reviewPopoverRef: RefObject<HTMLDivElement | null>
  reviewPopoverOpen: boolean
  onToggleOpen: () => void
  onClose: () => void
  projectCommentsCount: number
  projectCommentsByFile: ReadonlyArray<readonly [string, DiffReviewComment[]]>
  normalizedRelPath: string
  isDetachedWindow: boolean
  dispatchingComments: boolean
  onClearAll: () => void
  onOpenCommentFile?: (relPath: string) => void | Promise<void>
  onRemoveComment: (commentId: string) => void
  onDispatchComments: (mode: DiffReviewDispatchMode) => void
}

export const DiffReviewCapsulePopover: React.FC<DiffReviewCapsulePopoverProps> = ({
  reviewPopoverRef,
  reviewPopoverOpen,
  onToggleOpen,
  onClose,
  projectCommentsCount,
  projectCommentsByFile,
  normalizedRelPath,
  isDetachedWindow,
  dispatchingComments,
  onClearAll,
  onOpenCommentFile,
  onRemoveComment,
  onDispatchComments
}) => {
  return (
    <div ref={reviewPopoverRef} className="diff-review-capsule-wrap">
      <button
        type="button"
        className={`diff-review-capsule ${reviewPopoverOpen ? 'is-active' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={reviewPopoverOpen}
        title={`查看并回发当前项目的 ${projectCommentsCount} 条待发 Diff 审阅批注`}
        onClick={onToggleOpen}
      >
        <MessageSquareText size={12} />
        <span>待发批注 ({projectCommentsCount})</span>
      </button>

      {reviewPopoverOpen && (
        <div
          className="diff-review-popover"
          role="dialog"
          aria-label="待发 Diff 审阅批注汇总"
        >
          <div className="diff-review-popover-header">
            <span>待发审阅批注 ({projectCommentsCount})</span>
            <button
              type="button"
              className="ghost diff-review-clear-btn"
              disabled={dispatchingComments}
              onClick={onClearAll}
            >
              清空全部
            </button>
          </div>
          <div className="diff-review-popover-list">
            {projectCommentsByFile.map(([file, items]) => (
              <div key={file} className="diff-review-popover-group">
                <button
                  type="button"
                  className="diff-review-popover-file"
                  title={`打开 ${file} 的 Diff`}
                  onClick={() => {
                    onClose()
                    if (file !== normalizedRelPath) {
                      void onOpenCommentFile?.(file)
                    }
                  }}
                >
                  <span className="ellipsis">{file}</span>
                  <span className="badge">{items.length}</span>
                </button>
                {items.map((c) => (
                  <div key={c.id} className="diff-review-popover-item">
                    <div className="diff-review-popover-item-head">
                      <span className="badge">
                        {formatCommentLineRange(c.startLine, c.endLine)}
                      </span>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        title="删除此批注"
                        aria-label="删除此批注"
                        onClick={() => onRemoveComment(c.id)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                    <p className="diff-review-popover-item-text">{c.comment}</p>
                  </div>
                ))}
              </div>
            ))}
          </div>
          <div className="diff-review-popover-actions">
            <button
              type="button"
              className="ghost"
              disabled={dispatchingComments}
              title={
                isDetachedWindow
                  ? '将全部待发批注汇总插入主窗口目标会话输入框'
                  : '将全部待发批注汇总插入当前会话输入框'
              }
              onClick={() => onDispatchComments('insert')}
            >
              汇总插入输入框
            </button>
            <button
              type="button"
              className="primary"
              disabled={dispatchingComments}
              title={
                isDetachedWindow
                  ? '将全部待发批注一键发送给主窗口当前项目活跃会话'
                  : '将全部待发批注一键发送给当前会话'
              }
              onClick={() => onDispatchComments('send')}
            >
              <Send size={12} />
              <span>{dispatchingComments ? '发送中…' : '一键发送给当前会话'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export interface DiffCommentComposerCardProps {
  relPath: string
  composer: DiffCommentComposerState
  commentTextareaRef: RefObject<HTMLTextAreaElement | null>
  commentComposingRef: MutableRefObject<boolean>
  onTextChange: (nextText: string) => void
  onCancel: () => void
  onSave: () => void
}

export const DiffCommentComposerCard: React.FC<DiffCommentComposerCardProps> = ({
  relPath,
  composer,
  commentTextareaRef,
  commentComposingRef,
  onTextChange,
  onCancel,
  onSave
}) => {
  return (
    <div
      className="diff-comment-editor"
      role="region"
      aria-label="行内审阅批注输入卡片"
    >
      <div className="diff-comment-editor-head">
        <span className="diff-comment-editor-loc">
          <MessageSquarePlus size={12} />
          <span>
            {composer.editingId ? '编辑审阅批注' : '添加审阅批注'} ·{' '}
            <code>
              {relPath}:{formatCommentLineRange(composer.startLine, composer.endLine)}
            </code>
          </span>
        </span>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          title="取消 (Esc)"
          aria-label="取消审阅批注"
          onClick={onCancel}
        >
          <X size={12} />
        </button>
      </div>
      {composer.lineSnippet.trim() && (
        <pre className="diff-comment-snippet">{composer.lineSnippet}</pre>
      )}
      <textarea
        ref={commentTextareaRef}
        rows={2}
        className="diff-comment-textarea"
        placeholder="输入针对此代码行的修改建议（Ctrl+Enter 保存，Esc 取消）..."
        value={composer.text}
        onChange={(e) => onTextChange(e.target.value)}
        onCompositionStart={() => {
          commentComposingRef.current = true
        }}
        onCompositionEnd={() => {
          commentComposingRef.current = false
        }}
        onKeyDown={(e) => {
          if (commentComposingRef.current || shouldIgnoreDiffCommentKeyEvent(e.nativeEvent)) {
            if (e.key === 'Escape' || e.keyCode === 27 || e.keyCode === 229) {
              e.stopPropagation()
              e.nativeEvent.stopPropagation?.()
            }
            return
          }
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onCancel()
            return
          }
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault()
            e.stopPropagation()
            onSave()
          }
        }}
      />
      <div className="diff-comment-editor-actions">
        <span className="diff-comment-editor-hint">草稿自动跨窗持久化，刷新 Diff 不丢失</span>
        <div className="diff-comment-editor-btns">
          <button type="button" className="ghost" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={!composer.text.trim()}
            onClick={onSave}
          >
            {composer.editingId ? '保存修改' : '保存批注'}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface DiffFileCommentsBarProps {
  reconciledFileComments: readonly ReconciledDiffComment[]
  projectCommentsCount: number
  collapsed: boolean
  onToggleCollapsed: () => void
  dispatchingComments: boolean
  onDispatchComments: (mode: DiffReviewDispatchMode) => void
  onJumpToLine: (lineNumber: number) => void
  onEditComment: (item: DiffReviewComment) => void
  onRemoveComment: (commentId: string) => void
}

export const DiffFileCommentsBar: React.FC<DiffFileCommentsBarProps> = ({
  reconciledFileComments,
  projectCommentsCount,
  collapsed,
  onToggleCollapsed,
  dispatchingComments,
  onDispatchComments,
  onJumpToLine,
  onEditComment,
  onRemoveComment
}) => {
  return (
    <div className="diff-file-comments-bar" role="region" aria-label="本文件待发审阅批注">
      <div className="diff-file-comments-head">
        <button
          type="button"
          className="ghost diff-file-comments-toggle"
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
        >
          <MessageSquareText size={12} />
          <span>本文件批注 ({reconciledFileComments.length})</span>
          {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        </button>
        <div className="diff-file-comments-head-actions">
          <button
            type="button"
            className="ghost"
            disabled={dispatchingComments}
            onClick={() => onDispatchComments('insert')}
          >
            插入输入框
          </button>
          <button
            type="button"
            className="primary"
            disabled={dispatchingComments}
            onClick={() => onDispatchComments('send')}
          >
            <Send size={11} />
            <span>发送全部 ({projectCommentsCount})</span>
          </button>
        </div>
      </div>
      {!collapsed && (
        <div className="diff-file-comments-list">
          {reconciledFileComments.map(({ item, location }) => (
            <div key={item.id} className="diff-file-comment-row">
              <button
                type="button"
                className="badge diff-comment-loc-btn"
                title={
                  location.snippetMatched
                    ? location.drifted
                      ? `原行 ${formatCommentLineRange(item.startLine, item.endLine)}，刷新后定位至 ${formatCommentLineRange(location.anchorStartLine, location.anchorEndLine)}（点击跳转）`
                      : `跳转到 ${formatCommentLineRange(location.anchorStartLine, location.anchorEndLine)}`
                    : '原代码行已变动，保留摘录引用（点击跳转附近行）'
                }
                onClick={() => onJumpToLine(location.anchorStartLine)}
              >
                {formatCommentLineRange(location.anchorStartLine, location.anchorEndLine)}
                {!location.snippetMatched ? ' · 已变动' : location.drifted ? ' · 已追踪' : ''}
              </button>
              <span className="diff-file-comment-body" title={item.comment}>
                {item.comment}
              </span>
              <div className="diff-file-comment-actions">
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title="编辑此批注"
                  aria-label="编辑此批注"
                  onClick={() => onEditComment(item)}
                >
                  <Pencil size={11} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title="删除此批注"
                  aria-label="删除此批注"
                  onClick={() => onRemoveComment(item.id)}
                >
                  <Trash2 size={11} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
