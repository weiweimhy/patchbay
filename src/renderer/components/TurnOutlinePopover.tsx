import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ListOrdered,
  Minimize2,
  Paperclip,
  Search,
  Wrench,
  X
} from 'lucide-react'
import { pushModalEscape } from '../utils/modalEscapeStack'
import {
  filterTurnOutline,
  formatTurnOutlineTime,
  stepTurnOutlineIndex,
  type TurnOutlineItem
} from '../utils/turnOutline'

export interface TurnOutlinePopoverProps {
  open: boolean
  items: readonly TurnOutlineItem[]
  activeMessageId?: string | null
  onSelect: (item: TurnOutlineItem) => void
  onClose: () => void
}

export const TurnOutlinePopover: React.FC<TurnOutlinePopoverProps> = ({
  open,
  items,
  activeMessageId = null,
  onSelect,
  onClose
}) => {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const filteredItems = useMemo(() => filterTurnOutline(items, query), [items, query])

  // Register on modalEscapeStack so Escape closes this popover cleanly without hijacking higher modals
  useEffect(() => {
    if (!open) return
    return pushModalEscape(() => onCloseRef.current())
  }, [open])

  // Reset filter and focus input on open; highlight last visited turn if present
  useEffect(() => {
    if (!open) {
      setQuery('')
      setActiveIndex(0)
      return
    }
    setQuery('')
    const preferredIdx = activeMessageId
      ? items.findIndex((item) => item.messageId === activeMessageId)
      : -1
    setActiveIndex(preferredIdx >= 0 ? preferredIdx : items.length > 0 ? 0 : -1)
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(raf)
    // Only reset on open transition
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Keep activeIndex in bounds whenever filtered list changes
  useEffect(() => {
    if (!open) return
    if (filteredItems.length === 0) {
      setActiveIndex(-1)
      return
    }
    setActiveIndex((prev) => {
      if (prev < 0 || prev >= filteredItems.length) return 0
      return prev
    })
  }, [open, filteredItems.length])

  // Keep keyboard-highlighted item visible inside scroll viewport
  useEffect(() => {
    if (!open || activeIndex < 0) return
    const listEl = listRef.current
    if (!listEl) return
    const activeNode = listEl.querySelector<HTMLElement>(`[data-outline-idx="${activeIndex}"]`)
    if (activeNode && typeof activeNode.scrollIntoView === 'function') {
      activeNode.scrollIntoView({ block: 'nearest' })
    }
  }, [open, activeIndex, filteredItems.length])

  if (!open) return null

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      setActiveIndex((prev) => stepTurnOutlineIndex(prev, filteredItems.length, 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      setActiveIndex((prev) => stepTurnOutlineIndex(prev, filteredItems.length, -1))
      return
    }
    if (e.key === 'Enter') {
      const target =
        activeIndex >= 0 && activeIndex < filteredItems.length
          ? filteredItems[activeIndex]
          : filteredItems[0]
      if (!target) return
      e.preventDefault()
      e.stopPropagation()
      onSelect(target)
    }
  }

  return (
    <div
      className="turn-outline-popover"
      role="region"
      aria-label="长会话轮次大纲"
      onKeyDown={handleKeyDown}
    >
      <div className="turn-outline-header">
        <div className="turn-outline-title">
          <ListOrdered size={13} style={{ color: 'var(--tone-info-text)', flexShrink: 0 }} />
          <strong>轮次大纲</strong>
          <span className="turn-outline-count">
            {query.trim()
              ? `${filteredItems.length}/${items.length} 轮`
              : `共 ${items.length} 轮`}
          </span>
        </div>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          title="关闭大纲 (Esc)"
          aria-label="关闭轮次大纲"
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>

      <div className="turn-outline-filter-wrap">
        <Search size={12} className="turn-outline-filter-icon" />
        <input
          ref={inputRef}
          type="text"
          className="turn-outline-filter-input"
          placeholder="快筛轮次 / 关键词 / #序号 / 报错 / checkpoint…"
          aria-label="筛选会话轮次"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActiveIndex(0)
          }}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
        />
        {query && (
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="清空筛选"
            aria-label="清空筛选"
            onClick={() => {
              setQuery('')
              setActiveIndex(0)
              inputRef.current?.focus()
            }}
          >
            <X size={11} />
          </button>
        )}
      </div>

      <div ref={listRef} className="turn-outline-list" role="listbox" aria-label="对话轮次列表">
        {filteredItems.length === 0 ? (
          <div className="turn-outline-empty">
            <span>未找到匹配的对话轮次</span>
            {query.trim() && (
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setQuery('')
                  setActiveIndex(0)
                  inputRef.current?.focus()
                }}
              >
                清空筛选
              </button>
            )}
          </div>
        ) : (
          filteredItems.map((item, idx) => {
            const isHighlighted = idx === activeIndex
            const isVisited = activeMessageId === item.messageId
            const timeLabel = formatTurnOutlineTime(item.createdAt)
            const hasMeta =
              item.toolCallCount > 0 ||
              item.hasError ||
              item.hasCheckpoint ||
              item.attachmentCount > 0
            return (
              <button
                key={item.messageId}
                type="button"
                role="option"
                aria-selected={isHighlighted}
                data-outline-idx={idx}
                className={`turn-outline-item${isHighlighted ? ' is-highlighted' : ''}${
                  isVisited ? ' is-visited' : ''
                }`}
                title={`#${item.turnNumber} ${item.title}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => onSelect(item)}
              >
                <div className="turn-outline-item-top">
                  <span className="turn-outline-num">#{item.turnNumber}</span>
                  <span className="turn-outline-item-title ellipsis">{item.title}</span>
                  {timeLabel && <span className="turn-outline-time">{timeLabel}</span>}
                </div>
                {hasMeta && (
                  <div className="turn-outline-item-meta">
                    {item.toolCallCount > 0 && (
                      <span className="turn-outline-chip">
                        <Wrench size={10} />
                        <span>{item.toolCallCount} 工具</span>
                      </span>
                    )}
                    {item.hasError && (
                      <span className="turn-outline-chip tone-danger">
                        <AlertTriangle size={10} />
                        <span>
                          {item.errorToolCallCount > 0
                            ? `${item.errorToolCallCount} 失败`
                            : '含报错'}
                        </span>
                      </span>
                    )}
                    {item.hasCheckpoint && (
                      <span className="turn-outline-chip tone-checkpoint">
                        <Minimize2 size={10} />
                        <span>
                          {item.checkpointCount > 1
                            ? `Checkpoint ×${item.checkpointCount}`
                            : 'Checkpoint'}
                        </span>
                      </span>
                    )}
                    {item.attachmentCount > 0 && (
                      <span className="turn-outline-chip">
                        <Paperclip size={10} />
                        <span>{item.attachmentCount} 附件</span>
                      </span>
                    )}
                  </div>
                )}
              </button>
            )
          })
        )}
      </div>

      <div className="turn-outline-footer">
        <span>↑↓ 选择 · Enter 跳转定位 · Esc 关闭</span>
      </div>
    </div>
  )
}
