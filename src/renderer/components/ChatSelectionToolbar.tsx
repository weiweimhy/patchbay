import React from 'react'
import { Check, Copy, CornerDownRight, MessagesSquare } from 'lucide-react'
import type { ToolbarPosition } from '../utils/chatSelectionHelpers'

export interface ChatSelectionToolbarProps {
  position: ToolbarPosition
  copied?: boolean
  onAddToChat: () => void
  onAskInSideChat: () => void
  onCopy: () => void
}

export const ChatSelectionToolbar: React.FC<ChatSelectionToolbarProps> = ({
  position,
  copied = false,
  onAddToChat,
  onAskInSideChat,
  onCopy
}) => {
  return (
    <div
      className={`chat-selection-toolbar placement-${position.placement}`}
      role="toolbar"
      aria-label="选中文本快捷操作"
      style={{
        top: position.top,
        left: position.left
      }}
      onMouseDown={(e) => {
        // Keep DOM text selection intact while clicking toolbar buttons
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <button
        type="button"
        className="chat-selection-toolbar-btn is-primary"
        title="将选中内容引用到当前对话输入框"
        onClick={(e) => {
          e.stopPropagation()
          onAddToChat()
        }}
      >
        <CornerDownRight size={13} />
        <span>添加到对话</span>
      </button>

      <span className="chat-selection-toolbar-divider" aria-hidden="true" />

      <button
        type="button"
        className="chat-selection-toolbar-btn is-side"
        title="打开侧边聊天针对选中内容独立提问（不污染主会话上下文）"
        onClick={(e) => {
          e.stopPropagation()
          onAskInSideChat()
        }}
      >
        <MessagesSquare size={13} />
        <span>在侧边聊天提问</span>
      </button>

      <span className="chat-selection-toolbar-divider" aria-hidden="true" />

      <button
        type="button"
        className={`chat-selection-toolbar-btn is-copy${copied ? ' is-copied' : ''}`}
        title={copied ? '已复制选中内容' : '复制选中内容'}
        aria-label={copied ? '已复制选中内容' : '复制选中内容'}
        onClick={(e) => {
          e.stopPropagation()
          onCopy()
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
    </div>
  )
}
