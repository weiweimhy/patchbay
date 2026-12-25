import React, { memo, useRef } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'

export interface ChatSearchBarProps {
  inputRef: React.RefObject<HTMLInputElement | null>
  query: string
  matchCount: number
  activeIndex: number
  activeOccurrenceIndex?: number
  activeMessageMatchCount?: number
  includeTools: boolean
  includeThinking: boolean
  onQueryChange: (nextQuery: string) => void
  onClear: () => void
  onToggleIncludeTools: () => void
  onToggleIncludeThinking: () => void
  onStepMatch: (direction: 1 | -1) => void
  onClose: () => void
}

export const ChatSearchBar: React.FC<ChatSearchBarProps> = memo(
  ({
    inputRef,
    query,
    matchCount,
    activeIndex,
    activeOccurrenceIndex = 0,
    activeMessageMatchCount = 0,
    includeTools,
    includeThinking,
    onQueryChange,
    onClear,
    onToggleIncludeTools,
    onToggleIncludeThinking,
    onStepMatch,
    onClose
  }) => {
    const searchComposingRef = useRef(false)

    return (
      <div className="chat-search-bar" role="search" aria-label="会话内消息搜索">
        <div className="chat-search-input-wrap">
          <Search size={13} className="chat-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="chat-search-input"
            placeholder="搜索会话消息（Enter 下一处 / Shift+Enter 上一处）..."
            value={query}
            aria-label="搜索当前会话消息内容"
            onChange={(e) => onQueryChange(e.target.value)}
            onCompositionStart={() => {
              searchComposingRef.current = true
            }}
            onCompositionEnd={() => {
              searchComposingRef.current = false
            }}
            onKeyDown={(e) => {
              if (searchComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                return
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                onStepMatch(e.shiftKey ? -1 : 1)
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="清空搜索词"
              aria-label="清空搜索词"
              onClick={onClear}
            >
              <X size={11} />
            </button>
          )}
        </div>

        <span className="chat-search-count" aria-live="polite">
          {query.trim()
            ? matchCount > 0 && activeIndex >= 0
              ? activeMessageMatchCount > 1
                ? `第 ${activeIndex + 1}/${matchCount} 条 · ${Math.min(activeOccurrenceIndex + 1, activeMessageMatchCount)}/${activeMessageMatchCount} 处`
                : `第 ${activeIndex + 1}/${matchCount} 条`
              : '无匹配'
            : '输入关键词'}
        </span>

        <div className="chat-search-toggles">
          <button
            type="button"
            className={`ghost chat-search-scope-btn${includeTools ? ' is-active' : ''}`}
            aria-pressed={includeTools}
            title="同时匹配工具调用名称"
            onClick={onToggleIncludeTools}
          >
            工具
          </button>
          <button
            type="button"
            className={`ghost chat-search-scope-btn${includeThinking ? ' is-active' : ''}`}
            aria-pressed={includeThinking}
            title="同时匹配思考过程文本"
            onClick={onToggleIncludeThinking}
          >
            思考
          </button>
        </div>

        <div className="chat-search-nav">
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="上一处匹配 (Shift+Enter)"
            aria-label="上一处匹配"
            disabled={matchCount === 0}
            onClick={() => onStepMatch(-1)}
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="下一处匹配 (Enter)"
            aria-label="下一处匹配"
            disabled={matchCount === 0}
            onClick={() => onStepMatch(1)}
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="关闭搜索 (Esc)"
            aria-label="关闭会话搜索"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </div>
    )
  }
)
ChatSearchBar.displayName = 'ChatSearchBar'
