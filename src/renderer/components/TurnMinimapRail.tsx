import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Minimize2, Paperclip, Wrench } from 'lucide-react'
import { formatTurnOutlineDateTime, type TurnOutlineItem } from '../utils/turnOutline'

export interface TurnMinimapRailProps {
  items: readonly TurnOutlineItem[]
  activeMessageId: string | null
  isStreamingLastTurn?: boolean
  streamingReplyPreview?: string
  onSelect: (item: TurnOutlineItem) => void
}

const HIDE_GRACE_MS = 110
const CARD_VERTICAL_MARGIN_PX = 84

export const TurnMinimapRail: React.FC<TurnMinimapRailProps> = memo(
  ({
    items,
    activeMessageId,
    isStreamingLastTurn = false,
    streamingReplyPreview = '',
    onSelect
  }) => {
    const [hoveredId, setHoveredId] = useState<string | null>(null)
    const [cardTop, setCardTop] = useState<number>(0)
    const anchorRef = useRef<HTMLDivElement | null>(null)
    const hideTimerRef = useRef<number | null>(null)

    const cancelHide = useCallback(() => {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current)
        hideTimerRef.current = null
      }
    }, [])

    const scheduleHide = useCallback(() => {
      cancelHide()
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null
        setHoveredId(null)
      }, HIDE_GRACE_MS)
    }, [cancelHide])

    useEffect(() => {
      return () => {
        if (hideTimerRef.current !== null) {
          window.clearTimeout(hideTimerRef.current)
          hideTimerRef.current = null
        }
      }
    }, [])

    // Clear hovered state if items list resets or removes the hovered turn
    useEffect(() => {
      if (!hoveredId) return
      if (!items.some((item) => item.messageId === hoveredId)) {
        setHoveredId(null)
      }
    }, [items, hoveredId])

    const updateCardPositionFromButton = useCallback((btnEl: HTMLElement) => {
      const anchorEl = anchorRef.current
      if (!anchorEl) return
      const anchorRect = anchorEl.getBoundingClientRect()
      const btnRect = btnEl.getBoundingClientRect()
      const rawCenterY = btnRect.top + btnRect.height / 2 - anchorRect.top
      const maxTop = Math.max(CARD_VERTICAL_MARGIN_PX, anchorRect.height - CARD_VERTICAL_MARGIN_PX)
      const clamped = Math.min(Math.max(rawCenterY, CARD_VERTICAL_MARGIN_PX), maxTop)
      setCardTop(Math.round(clamped))
    }, [])

    const handleDotEnter = useCallback(
      (messageId: string, el: HTMLElement) => {
        cancelHide()
        updateCardPositionFromButton(el)
        setHoveredId(messageId)
      },
      [cancelHide, updateCardPositionFromButton]
    )

    const hoveredItem = useMemo(
      () => (hoveredId ? items.find((item) => item.messageId === hoveredId) ?? null : null),
      [hoveredId, items]
    )

    if (items.length === 0) return null

    const effectiveActiveId = activeMessageId ?? items[items.length - 1]?.messageId ?? null
    const lastTurnMessageId = items[items.length - 1]?.messageId ?? null

    const hoveredIsStreaming = Boolean(
      hoveredItem && isStreamingLastTurn && hoveredItem.messageId === lastTurnMessageId
    )
    const hoveredSummary = hoveredItem
      ? hoveredIsStreaming
        ? streamingReplyPreview || hoveredItem.replyPreview || '正在生成回复…'
        : hoveredItem.replyPreview ||
          (hoveredItem.hasError
            ? '本轮执行包含报错或失败记录'
            : hoveredItem.assistantReplyCount > 0
              ? '已完成回复'
              : '等待回复')
      : ''
    const hoveredHasMeta = Boolean(
      hoveredItem &&
        (hoveredItem.toolCallCount > 0 ||
          hoveredItem.hasError ||
          hoveredItem.hasCheckpoint ||
          hoveredItem.attachmentCount > 0)
    )
    const hoveredDateTime = hoveredItem ? formatTurnOutlineDateTime(hoveredItem.createdAt) : ''

    return (
      <div
        ref={anchorRef}
        className="turn-rail-anchor"
        role="navigation"
        aria-label="对话轮次快速定位点"
      >
        <div
          className="turn-rail-track"
          onMouseEnter={cancelHide}
          onMouseLeave={scheduleHide}
        >
          {items.map((item) => {
            const isActive = item.messageId === effectiveActiveId
            const isHovered = item.messageId === hoveredId
            const isLive = isStreamingLastTurn && item.messageId === lastTurnMessageId
            return (
              <button
                key={item.messageId}
                type="button"
                className={`turn-rail-dot-btn${isActive ? ' is-active' : ''}${
                  isHovered ? ' is-hovered' : ''
                }${item.hasError ? ' has-error' : ''}${
                  item.hasCheckpoint ? ' has-checkpoint' : ''
                }${isLive ? ' is-streaming' : ''}`}
                aria-label={`跳转到第 ${item.turnNumber} 轮：${item.title}`}
                aria-current={isActive ? 'true' : undefined}
                onMouseEnter={(e) => handleDotEnter(item.messageId, e.currentTarget)}
                onFocus={(e) => handleDotEnter(item.messageId, e.currentTarget)}
                onBlur={scheduleHide}
                onClick={() => {
                  cancelHide()
                  setHoveredId(null)
                  onSelect(item)
                }}
              >
                <span className="turn-rail-dot" aria-hidden="true" />
              </button>
            )
          })}
        </div>

        {hoveredItem && (
          <div
            className="turn-rail-preview-card"
            role="tooltip"
            style={{ top: `${cardTop}px` }}
            onMouseEnter={cancelHide}
            onMouseLeave={scheduleHide}
            onClick={() => {
              cancelHide()
              setHoveredId(null)
              onSelect(hoveredItem)
            }}
          >
            <div className="turn-rail-card-title">{hoveredItem.title}</div>
            {hoveredSummary && <div className="turn-rail-card-summary">{hoveredSummary}</div>}

            {hoveredHasMeta && (
              <div className="turn-rail-card-chips">
                {hoveredItem.toolCallCount > 0 && (
                  <span className="turn-outline-chip">
                    <Wrench size={10} />
                    <span>{hoveredItem.toolCallCount} 工具</span>
                  </span>
                )}
                {hoveredItem.hasError && (
                  <span className="turn-outline-chip tone-danger">
                    <AlertTriangle size={10} />
                    <span>
                      {hoveredItem.errorToolCallCount > 0
                        ? `${hoveredItem.errorToolCallCount} 失败`
                        : '含报错'}
                    </span>
                  </span>
                )}
                {hoveredItem.hasCheckpoint && (
                  <span className="turn-outline-chip tone-checkpoint">
                    <Minimize2 size={10} />
                    <span>
                      {hoveredItem.checkpointCount > 1
                        ? `Checkpoint ×${hoveredItem.checkpointCount}`
                        : 'Checkpoint'}
                    </span>
                  </span>
                )}
                {hoveredItem.attachmentCount > 0 && (
                  <span className="turn-outline-chip">
                    <Paperclip size={10} />
                    <span>{hoveredItem.attachmentCount} 附件</span>
                  </span>
                )}
              </div>
            )}

            <div className="turn-rail-card-footer">
              <span className="turn-rail-card-index">
                {hoveredItem.turnNumber} of {items.length}
              </span>
              {hoveredDateTime && <span className="turn-rail-card-time">{hoveredDateTime}</span>}
            </div>
          </div>
        )}
      </div>
    )
  }
)
