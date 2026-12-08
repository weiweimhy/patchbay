import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { AlertTriangle, Loader2, Minimize2, Paperclip, Wrench } from 'lucide-react'
import { formatTurnOutlineSmartTime, type TurnOutlineItem } from '../utils/turnOutline'

export interface TurnMinimapRailProps {
  items: readonly TurnOutlineItem[]
  activeMessageId: string | null
  isStreamingLastTurn?: boolean
  streamingReplyPreview?: string
  onSelect: (item: TurnOutlineItem) => void
}

const HIDE_GRACE_MS = 120
const DEFAULT_CARD_HALF_HEIGHT_PX = 86
const VIEWPORT_EDGE_PADDING_PX = 14

function clampCardCenterY(rawCenterY: number, containerHeight: number, halfCardHeight: number): number {
  const minCenter = halfCardHeight + VIEWPORT_EDGE_PADDING_PX
  const maxCenter = containerHeight - halfCardHeight - VIEWPORT_EDGE_PADDING_PX
  if (minCenter >= maxCenter) {
    return Math.round(containerHeight / 2)
  }
  return Math.round(Math.min(Math.max(rawCenterY, minCenter), maxCenter))
}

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
    const trackRef = useRef<HTMLDivElement | null>(null)
    const cardRef = useRef<HTMLDivElement | null>(null)
    const hoveredBtnRef = useRef<HTMLElement | null>(null)
    const rawCenterYRef = useRef<number>(0)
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
        hoveredBtnRef.current = null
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
        hoveredBtnRef.current = null
        setHoveredId(null)
      }
    }, [items, hoveredId])

    const updateCardPositionFromButton = useCallback((btnEl: HTMLElement) => {
      const anchorEl = anchorRef.current
      if (!anchorEl) return
      const anchorRect = anchorEl.getBoundingClientRect()
      const btnRect = btnEl.getBoundingClientRect()
      const rawCenterY = btnRect.top + btnRect.height / 2 - anchorRect.top
      rawCenterYRef.current = rawCenterY
      const halfHeight = cardRef.current
        ? Math.ceil(cardRef.current.offsetHeight / 2)
        : DEFAULT_CARD_HALF_HEIGHT_PX
      setCardTop(clampCardCenterY(rawCenterY, anchorRect.height, halfHeight))
    }, [])

    // Re-clamp card position once the actual card height is rendered/measured
    useLayoutEffect(() => {
      if (!hoveredId) return
      const anchorEl = anchorRef.current
      const cardEl = cardRef.current
      if (!anchorEl || !cardEl) return
      const anchorRect = anchorEl.getBoundingClientRect()
      if (hoveredBtnRef.current) {
        const btnRect = hoveredBtnRef.current.getBoundingClientRect()
        rawCenterYRef.current = btnRect.top + btnRect.height / 2 - anchorRect.top
      }
      const halfHeight = Math.ceil(cardEl.offsetHeight / 2)
      setCardTop(clampCardCenterY(rawCenterYRef.current, anchorRect.height, halfHeight))
    }, [hoveredId, items.length, streamingReplyPreview])

    const handleDotEnter = useCallback(
      (messageId: string, el: HTMLElement) => {
        cancelHide()
        hoveredBtnRef.current = el
        updateCardPositionFromButton(el)
        setHoveredId(messageId)
      },
      [cancelHide, updateCardPositionFromButton]
    )

    const effectiveActiveId = activeMessageId ?? items[items.length - 1]?.messageId ?? null

    // Keep the active dot visible when very long sessions make the dot track scroll
    useEffect(() => {
      const trackEl = trackRef.current
      if (!trackEl || !effectiveActiveId) return
      if (trackEl.scrollHeight <= trackEl.clientHeight + 2) return
      const activeNode = trackEl.querySelector<HTMLElement>(
        `[data-turn-dot-id="${CSS.escape(effectiveActiveId)}"]`
      )
      if (activeNode && typeof activeNode.scrollIntoView === 'function') {
        activeNode.scrollIntoView({ block: 'nearest' })
      }
    }, [effectiveActiveId, items.length])

    const hoveredItem = useMemo(
      () => (hoveredId ? items.find((item) => item.messageId === hoveredId) ?? null : null),
      [hoveredId, items]
    )

    if (items.length === 0) return null

    const lastTurnMessageId = items[items.length - 1]?.messageId ?? null
    const isDense = items.length > 24
    const isUltraDense = items.length > 50

    const hoveredIsStreaming = Boolean(
      hoveredItem && isStreamingLastTurn && hoveredItem.messageId === lastTurnMessageId
    )
    const hoveredSummary = hoveredItem
      ? hoveredIsStreaming
        ? streamingReplyPreview || hoveredItem.replyPreview || '正在生成回复…'
        : hoveredItem.replyPreview ||
          (hoveredItem.hasError
            ? hoveredItem.errorToolCallCount > 0
              ? `本轮包含 ${hoveredItem.errorToolCallCount} 次工具执行失败`
              : '本轮执行包含报错或异常中断'
            : hoveredItem.toolCallCount > 0
              ? `本轮调用了 ${hoveredItem.toolCallCount} 个工具`
              : hoveredItem.assistantReplyCount > 0
                ? '已完成回复'
                : '等待回复')
      : ''
    const hoveredHasMeta = Boolean(
      hoveredItem &&
        (hoveredIsStreaming ||
          hoveredItem.toolCallCount > 0 ||
          hoveredItem.hasError ||
          hoveredItem.hasCheckpoint ||
          hoveredItem.attachmentCount > 0)
    )
    const hoveredTime = hoveredItem ? formatTurnOutlineSmartTime(hoveredItem.createdAt) : ''

    const handleDotKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
      if (e.key === 'Escape') {
        cancelHide()
        hoveredBtnRef.current = null
        setHoveredId(null)
        e.currentTarget.blur()
        return
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const nextIdx = e.key === 'ArrowDown' ? idx + 1 : idx - 1
      if (nextIdx < 0 || nextIdx >= items.length) return
      e.preventDefault()
      const trackEl = trackRef.current
      const nextItem = items[nextIdx]
      if (!trackEl || !nextItem) return
      const nextBtn = trackEl.querySelector<HTMLButtonElement>(
        `[data-turn-dot-id="${CSS.escape(nextItem.messageId)}"]`
      )
      nextBtn?.focus()
    }

    return (
      <div
        ref={anchorRef}
        className="turn-rail-anchor"
        role="navigation"
        aria-label="对话轮次大纲"
      >
        <div
          ref={trackRef}
          className={`turn-rail-track${isDense ? ' is-dense' : ''}${
            isUltraDense ? ' is-ultra-dense' : ''
          }`}
          onMouseEnter={cancelHide}
          onMouseLeave={scheduleHide}
          onScroll={() => {
            if (hoveredBtnRef.current) {
              updateCardPositionFromButton(hoveredBtnRef.current)
            }
          }}
        >
          {items.map((item, idx) => {
            const isActive = item.messageId === effectiveActiveId
            const isHovered = item.messageId === hoveredId
            const isLive = isStreamingLastTurn && item.messageId === lastTurnMessageId
            return (
              <button
                key={item.messageId}
                type="button"
                data-turn-dot-id={item.messageId}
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
                onKeyDown={(e) => handleDotKeyDown(e, idx)}
                onClick={() => {
                  cancelHide()
                  hoveredBtnRef.current = null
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
            ref={cardRef}
            className="turn-rail-preview-card"
            role="tooltip"
            style={{ top: `${cardTop}px` }}
            onMouseEnter={cancelHide}
            onMouseLeave={scheduleHide}
            onClick={() => {
              cancelHide()
              hoveredBtnRef.current = null
              setHoveredId(null)
              onSelect(hoveredItem)
            }}
          >
            <div className="turn-rail-card-title">{hoveredItem.title}</div>
            {hoveredSummary && <div className="turn-rail-card-summary">{hoveredSummary}</div>}

            {hoveredHasMeta && (
              <div className="turn-rail-card-chips">
                {hoveredIsStreaming && (
                  <span className="turn-outline-chip tone-info">
                    <Loader2 size={10} className="spin" />
                    <span>生成中</span>
                  </span>
                )}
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
              {hoveredTime && <span className="turn-rail-card-time">{hoveredTime}</span>}
            </div>
          </div>
        )}
      </div>
    )
  }
)
