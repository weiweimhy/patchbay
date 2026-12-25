import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction
} from 'react'
import type { ChatMessage } from '@shared/types'
import { useVariableVirtualList } from '../../hooks/useVirtualList'
import { useChatStore, type StreamingTurnState } from '../../stores/chatStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import {
  CHAT_MESSAGES_BASE_PADDING_BOTTOM,
  computeChatBottomSpacerHeight,
  computeVirtualListPaddingBottom,
  estimateMessageCardHeight,
  findLatestTurnStartIndex,
  MAX_SCROLL_ANCHOR_SESSIONS,
  resolveSearchAutoExpandPatch,
  searchChatMessages,
  SessionScrollAnchorCache,
  shouldShowScrollToBottom,
  shouldShowScrollToTop,
  updateMessageFoldStateMap,
  type InheritedFoldPreference
} from '../../utils/chatPaneHelpers'
import {
  applyChatSearchHighlights,
  clearChatSearchHighlights,
  collectChatSearchHighlightRanges,
  expandCollapsedCodeBlockForRange,
  resolveChatSearchStep,
  scrollSearchRangeIntoView
} from '../../utils/chatSearchHighlight'
import { resolveJumpTargetMessage, useGlobalSearchStore } from '../../utils/globalSearchStore'
import { useSubagentPanelStore } from '../../utils/subagentPanelStore'
import {
  buildTurnOutline,
  resolveActiveTurnMessageId,
  type TurnOutlineItem
} from '../../utils/turnOutline'
import type { StreamFoldState } from './useChatStreamingRender'

export const CHAT_MESSAGE_GAP = 18
export const SEARCH_PULSE_DURATION_MS = 1500
export { estimateMessageCardHeight }

export interface UseChatScrollAndVirtualizerParams {
  activeSessionId: string | null
  activeSessionIdRef: MutableRefObject<string | null>
  messages: ChatMessage[]
  streaming: StreamingTurnState | undefined
  isSending: boolean
  throttledStreamingTextLength: number
  throttledStreamingThinkingLength: number
  streamingToolSignature: number
  streamingStepsSignature: string
  streamTurnKey: string | null
  showWatchdogBanner: boolean
  visibleErrorText: string | null
  showUnansweredRetryCard: boolean
  sessionHydratedForId: string | null
  scrollRef: RefObject<HTMLDivElement | null>
  isNearBottomRef: MutableRefObject<boolean>
  setFoldStateByMsgId: Dispatch<SetStateAction<Record<string, InheritedFoldPreference>>>
  setStreamFoldState: Dispatch<SetStateAction<StreamFoldState>>
  onClearSelectionToolbar: () => void
  onCloseHeaderPopovers: () => void
}

export function useChatScrollAndVirtualizer(params: UseChatScrollAndVirtualizerParams) {
  const {
    activeSessionId,
    activeSessionIdRef,
    messages,
    streaming,
    isSending,
    throttledStreamingTextLength,
    throttledStreamingThinkingLength,
    streamingToolSignature,
    streamingStepsSignature,
    streamTurnKey,
    showWatchdogBanner,
    visibleErrorText,
    showUnansweredRetryCard,
    sessionHydratedForId,
    scrollRef,
    isNearBottomRef,
    setFoldStateByMsgId,
    setStreamFoldState,
    onClearSelectionToolbar,
    onCloseHeaderPopovers
  } = params

  const selectSession = useWorkspaceStore((s) => s.selectSession)

  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [showScrollTop, setShowScrollTop] = useState(false)
  const [activeOutlineMessageId, setActiveOutlineMessageId] = useState<string | null>(null)

  const scrollAnchorBySessionRef = useRef(new SessionScrollAnchorCache(MAX_SCROLL_ANCHOR_SESSIONS))
  const programmaticScrollRef = useRef(false)
  const programmaticResetRafRef = useRef<number | null>(null)
  const jumpBottomLockUntilRef = useRef(0)
  const twoStageBottomActiveRef = useRef(false)
  const twoStageBottomRafRef = useRef<number | null>(null)
  const restoreScrollRafRef = useRef<number | null>(null)
  const pendingRestoreSessionRef = useRef<string | null>(null)
  const lastScrollTopRef = useRef(0)

  // In-session lightweight Ctrl+F search state
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIncludeTools, setSearchIncludeTools] = useState(true)
  const [searchIncludeThinking, setSearchIncludeThinking] = useState(true)
  const [activeSearchIndex, setActiveSearchIndex] = useState(-1)
  const [activeOccurrenceIndex, setActiveOccurrenceIndex] = useState(0)
  const [activeMessageMatchCount, setActiveMessageMatchCount] = useState(0)
  const [searchStepNonce, setSearchStepNonce] = useState(0)
  const [searchPulse, setSearchPulse] = useState<{ messageId: string; nonce: number } | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchPulseTimerRef = useRef<number | null>(null)
  const activeOccurrenceIndexRef = useRef(0)
  const activeMessageMatchCountRef = useRef(0)
  const pendingOccurrenceTargetRef = useRef<number | 'first' | 'last' | null>(null)
  const pendingScrollToActiveRangeRef = useRef(false)
  const searchHighlightRafRef = useRef<number | null>(null)

  // Subagent / activity panel tool jump focus state
  const pendingToolJump = useSubagentPanelStore((s) => s.pendingToolJump)
  const clearToolCallJump = useSubagentPanelStore((s) => s.clearToolCallJump)
  const [focusedToolCall, setFocusedToolCall] = useState<{ callId: string; nonce: number } | null>(
    null
  )
  const toolJumpRafRef = useRef<number | null>(null)

  // Turn outline items
  const turnOutlineItems = useMemo(() => buildTurnOutline(messages), [messages])

  // Virtualizer setup
  const getMessageKey = useCallback(
    (index: number) => messages[index]?.id ?? String(index),
    [messages]
  )
  const estimateMessageHeight = useCallback(
    (index: number) => {
      const m = messages[index]
      return m ? estimateMessageCardHeight(m) : 88
    },
    [messages]
  )

  const {
    range: messageRange,
    viewportHeight: chatViewportHeight,
    onScroll: onVirtualScroll,
    syncScrollNow: syncVirtualScrollNow,
    scrollToIndex: scrollToMessageIndex,
    measureElement: measureMessageEl,
    resetMeasurements: resetMessageMeasurements
  } = useVariableVirtualList({
    itemCount: messages.length,
    getItemKey: getMessageKey,
    estimateSize: estimateMessageHeight,
    overscan: 6,
    gap: CHAT_MESSAGE_GAP,
    scrollContainerRef: scrollRef,
    containerMountKey: Boolean(activeSessionId)
  })

  const visibleMessages = useMemo(
    () => messages.slice(messageRange.startIndex, messageRange.endIndex),
    [messages, messageRange.startIndex, messageRange.endIndex]
  )

  const virtualPaddingBottom = computeVirtualListPaddingBottom(
    messageRange,
    messages.length,
    visibleMessages.length,
    CHAT_MESSAGE_GAP
  )

  // Bottom breathing spacer measurement
  const liveTailRef = useRef<HTMLDivElement | null>(null)
  const prevMeasuredSessionIdRef = useRef<string | null>(activeSessionId)
  const [latestTurnHeight, setLatestTurnHeight] = useState(0)

  const hasLiveTail = Boolean(
    streaming || isSending || showWatchdogBanner || visibleErrorText || showUnansweredRetryCard
  )
  const hasChatContent = messages.length > 0 || hasLiveTail
  const latestTurnStartIndex = useMemo(() => findLatestTurnStartIndex(messages), [messages])
  const latestTurnStartMsgId =
    latestTurnStartIndex >= 0 ? (messages[latestTurnStartIndex]?.id ?? null) : null
  const lastMessageId = messages.length > 0 ? (messages[messages.length - 1]?.id ?? null) : null

  useLayoutEffect(() => {
    const sessionChanged = prevMeasuredSessionIdRef.current !== activeSessionId
    prevMeasuredSessionIdRef.current = activeSessionId

    const container = scrollRef.current
    if (!container || !hasChatContent) {
      setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
      return
    }

    const measureLatestTurn = (resetIfUnmeasurable: boolean) => {
      const liveTailEl = hasLiveTail ? liveTailRef.current : null
      if (!latestTurnStartMsgId) {
        if (liveTailEl) {
          const h = Math.ceil(liveTailEl.getBoundingClientRect().height)
          if (h > 0) {
            setLatestTurnHeight((prev) => (prev === h ? prev : h))
            return
          }
        }
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      if (messageRange.endIndex < messages.length) {
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      const startEl = container.querySelector<HTMLElement>(
        `[data-msg-id="${CSS.escape(latestTurnStartMsgId)}"]`
      )
      if (!startEl) {
        if (latestTurnStartIndex >= 0 && latestTurnStartIndex < messageRange.startIndex) {
          const fallbackTall = Math.max(chatViewportHeight, container.clientHeight)
          if (fallbackTall > 0) {
            setLatestTurnHeight((prev) => (prev === fallbackTall ? prev : fallbackTall))
            return
          }
        }
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      const endEl =
        liveTailEl ??
        (lastMessageId
          ? container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(lastMessageId)}"]`)
          : startEl)
      if (!endEl) {
        if (resetIfUnmeasurable) {
          setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
        }
        return
      }

      const measured = Math.ceil(
        endEl.getBoundingClientRect().bottom - startEl.getBoundingClientRect().top
      )
      if (measured > 0) {
        setLatestTurnHeight((prev) => (prev === measured ? prev : measured))
      } else if (resetIfUnmeasurable) {
        setLatestTurnHeight((prev) => (prev === 0 ? prev : 0))
      }
    }

    measureLatestTurn(sessionChanged)

    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      measureLatestTurn(false)
    })
    const observed = new Set<HTMLElement>()
    const observeIfPresent = (el: HTMLElement | null) => {
      if (el && !observed.has(el)) {
        observed.add(el)
        ro.observe(el)
      }
    }

    if (latestTurnStartMsgId) {
      observeIfPresent(
        container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(latestTurnStartMsgId)}"]`)
      )
    }
    if (lastMessageId && lastMessageId !== latestTurnStartMsgId) {
      observeIfPresent(
        container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(lastMessageId)}"]`)
      )
    }
    if (hasLiveTail) {
      observeIfPresent(liveTailRef.current)
    }

    return () => {
      ro.disconnect()
    }
  }, [
    activeSessionId,
    hasChatContent,
    hasLiveTail,
    latestTurnStartIndex,
    latestTurnStartMsgId,
    lastMessageId,
    messages.length,
    messageRange.startIndex,
    messageRange.endIndex,
    chatViewportHeight,
    scrollRef
  ])

  const bottomSpacerHeight = useMemo(
    () =>
      computeChatBottomSpacerHeight({
        viewportHeight: chatViewportHeight,
        latestTurnHeight,
        hasContent: hasChatContent,
        basePaddingBottom: CHAT_MESSAGES_BASE_PADDING_BOTTOM
      }),
    [chatViewportHeight, latestTurnHeight, hasChatContent]
  )

  const cancelScrollAnimations = useCallback(() => {
    if (programmaticResetRafRef.current !== null) {
      window.cancelAnimationFrame(programmaticResetRafRef.current)
      programmaticResetRafRef.current = null
    }
    if (twoStageBottomRafRef.current !== null) {
      window.cancelAnimationFrame(twoStageBottomRafRef.current)
      twoStageBottomRafRef.current = null
    }
    if (restoreScrollRafRef.current !== null) {
      window.cancelAnimationFrame(restoreScrollRafRef.current)
      restoreScrollRafRef.current = null
    }
    programmaticScrollRef.current = false
    twoStageBottomActiveRef.current = false
  }, [])

  useEffect(() => {
    return () => {
      cancelScrollAnimations()
      if (searchPulseTimerRef.current !== null) {
        window.clearTimeout(searchPulseTimerRef.current)
        searchPulseTimerRef.current = null
      }
    }
  }, [cancelScrollAnimations])

  const captureScrollAnchor = useCallback(
    (sessionId: string | null) => {
      if (!sessionId) return
      const el = scrollRef.current
      if (!el) return
      const atBottom = isNearBottomRef.current
      let topMessageId: string | null = null
      let topOffsetPx = 0
      if (!atBottom) {
        const containerRect = el.getBoundingClientRect()
        const nodes = el.querySelectorAll<HTMLElement>('[data-msg-id]')
        for (const node of nodes) {
          const rect = node.getBoundingClientRect()
          if (rect.bottom > containerRect.top + 1) {
            topMessageId = node.dataset.msgId ?? null
            topOffsetPx = Math.max(0, Math.round(containerRect.top - rect.top))
            break
          }
        }
      }
      scrollAnchorBySessionRef.current.set(sessionId, {
        atBottom,
        topMessageId,
        topOffsetPx,
        scrollTop: el.scrollTop
      })
    },
    [isNearBottomRef, scrollRef]
  )

  const pinToBottomNow = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    programmaticScrollRef.current = true
    el.scrollTop = el.scrollHeight
    lastScrollTopRef.current = el.scrollTop
    syncVirtualScrollNow()
    setShowScrollBottom(false)
    setShowScrollTop(
      shouldShowScrollToTop({
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight
      })
    )
    if (activeSessionId) {
      scrollAnchorBySessionRef.current.set(activeSessionId, {
        atBottom: true,
        topMessageId: null,
        topOffsetPx: 0,
        scrollTop: el.scrollTop
      })
    }
    if (programmaticResetRafRef.current !== null) {
      window.cancelAnimationFrame(programmaticResetRafRef.current)
    }
    programmaticResetRafRef.current = window.requestAnimationFrame(() => {
      programmaticResetRafRef.current = null
      programmaticScrollRef.current = false
    })
  }, [activeSessionId, scrollRef, syncVirtualScrollNow])

  // Reset search, outline & scroll anchor strategy on session switch
  useEffect(() => {
    setSearchOpen(false)
    setSearchQuery('')
    setActiveSearchIndex(-1)
    setSearchPulse(null)
    setActiveOutlineMessageId(null)

    cancelScrollAnimations()
    resetMessageMeasurements()
    lastScrollTopRef.current = 0
    const pendingGlobalJump = useGlobalSearchStore.getState().pendingJump
    const savedAnchor = activeSessionId
      ? scrollAnchorBySessionRef.current.get(activeSessionId)
      : undefined
    if (activeSessionId && pendingGlobalJump && pendingGlobalJump.sessionId === activeSessionId) {
      isNearBottomRef.current = false
      pendingRestoreSessionRef.current = null
      jumpBottomLockUntilRef.current = Date.now() + 900
    } else if (activeSessionId && savedAnchor && !savedAnchor.atBottom) {
      isNearBottomRef.current = false
      pendingRestoreSessionRef.current = activeSessionId
      jumpBottomLockUntilRef.current = 0
    } else {
      isNearBottomRef.current = true
      pendingRestoreSessionRef.current = null
      jumpBottomLockUntilRef.current = 0
      setShowScrollBottom(false)
      setShowScrollTop(false)
    }
  }, [activeSessionId, cancelScrollAnimations, isNearBottomRef, resetMessageMeasurements])

  // Restore saved non-bottom reading position once the session's messages are available
  useEffect(() => {
    if (!activeSessionId || pendingRestoreSessionRef.current !== activeSessionId) return
    if (messages.length === 0) return
    const savedAnchor = scrollAnchorBySessionRef.current.get(activeSessionId)
    pendingRestoreSessionRef.current = null
    if (!savedAnchor || savedAnchor.atBottom) {
      isNearBottomRef.current = true
      pinToBottomNow()
      return
    }

    const el = scrollRef.current
    if (!el) return
    const targetIdx = savedAnchor.topMessageId
      ? messages.findIndex((m) => m.id === savedAnchor.topMessageId)
      : -1

    programmaticScrollRef.current = true
    const restoreSessionId = activeSessionId
    if (targetIdx >= 0) {
      scrollToMessageIndex(targetIdx, 'start', () => {
        if (activeSessionIdRef.current !== restoreSessionId) {
          programmaticScrollRef.current = false
          return
        }
        const container = scrollRef.current
        if (!container) {
          programmaticScrollRef.current = false
          return
        }
        if (savedAnchor.topOffsetPx > 0) {
          const anchorNode = savedAnchor.topMessageId
            ? container.querySelector<HTMLElement>(
                `[data-msg-id="${CSS.escape(savedAnchor.topMessageId)}"]`
              )
            : null
          const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
          if (anchorNode) {
            const cRect = container.getBoundingClientRect()
            const nRect = anchorNode.getBoundingClientRect()
            const exactTop = container.scrollTop + (nRect.top - cRect.top) + savedAnchor.topOffsetPx
            container.scrollTop = Math.min(maxScrollTop, Math.max(0, exactTop))
          } else {
            container.scrollTop = Math.min(
              maxScrollTop,
              Math.max(0, container.scrollTop + savedAnchor.topOffsetPx)
            )
          }
          syncVirtualScrollNow()
        }
        lastScrollTopRef.current = container.scrollTop
        setShowScrollBottom(
          shouldShowScrollToBottom({
            scrollHeight: container.scrollHeight,
            scrollTop: container.scrollTop,
            clientHeight: container.clientHeight
          })
        )
        setShowScrollTop(
          shouldShowScrollToTop({
            scrollHeight: container.scrollHeight,
            scrollTop: container.scrollTop,
            clientHeight: container.clientHeight
          })
        )
        restoreScrollRafRef.current = window.requestAnimationFrame(() => {
          restoreScrollRafRef.current = null
          programmaticScrollRef.current = false
        })
      })
    } else {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight)
      el.scrollTop = Math.min(savedAnchor.scrollTop, maxTop)
      lastScrollTopRef.current = el.scrollTop
      syncVirtualScrollNow()
      setShowScrollBottom(
        shouldShowScrollToBottom({
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight
        })
      )
      setShowScrollTop(
        shouldShowScrollToTop({
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight
        })
      )
      programmaticResetRafRef.current = window.requestAnimationFrame(() => {
        programmaticResetRafRef.current = null
        programmaticScrollRef.current = false
      })
    }
  }, [
    activeSessionId,
    activeSessionIdRef,
    isNearBottomRef,
    messages,
    pinToBottomNow,
    scrollRef,
    scrollToMessageIndex,
    syncVirtualScrollNow
  ])

  // Sticky bottom auto-follow on streaming updates and message appends
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (activeSessionId && pendingRestoreSessionRef.current === activeSessionId) {
      return
    }
    const pendingGlobalJumpNow = useGlobalSearchStore.getState().pendingJump
    if (
      activeSessionId &&
      pendingGlobalJumpNow &&
      pendingGlobalJumpNow.sessionId === activeSessionId
    ) {
      return
    }
    if (isNearBottomRef.current) {
      pinToBottomNow()
    } else {
      setShowScrollBottom(
        shouldShowScrollToBottom({
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight
        })
      )
      setShowScrollTop(
        shouldShowScrollToTop({
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight
        })
      )
    }
  }, [
    activeSessionId,
    messages.length,
    messageRange.totalHeight,
    bottomSpacerHeight,
    isSending,
    throttledStreamingTextLength,
    throttledStreamingThinkingLength,
    streaming?.toolCalls.length,
    streamingToolSignature,
    streamingStepsSignature,
    streaming?.warnings.length,
    showWatchdogBanner,
    visibleErrorText,
    showUnansweredRetryCard,
    isNearBottomRef,
    pinToBottomNow,
    scrollRef
  ])

  const cancelTwoStageBottom = useCallback(() => {
    if (twoStageBottomRafRef.current !== null) {
      window.cancelAnimationFrame(twoStageBottomRafRef.current)
      twoStageBottomRafRef.current = null
    }
    twoStageBottomActiveRef.current = false
    programmaticScrollRef.current = false
  }, [])

  // Two-stage bottom chase: stage 1 jumps near the tail to mount & measure real heights,
  // stage 2 converges cleanly to the true bottom without smooth-scroll self-interruption.
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    cancelScrollAnimations()
    jumpBottomLockUntilRef.current = 0
    pendingRestoreSessionRef.current = null
    isNearBottomRef.current = true
    twoStageBottomActiveRef.current = true
    programmaticScrollRef.current = true
    setShowScrollBottom(false)
    if (turnOutlineItems.length > 0) {
      const lastTurnId = turnOutlineItems[turnOutlineItems.length - 1]!.messageId
      setActiveOutlineMessageId((prev) => (prev === lastTurnId ? prev : lastTurnId))
    }

    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distance > el.clientHeight * 1.2) {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
    } else {
      el.scrollTop = el.scrollHeight
    }
    lastScrollTopRef.current = el.scrollTop
    syncVirtualScrollNow()

    let remainingFrames = 4
    let prevScrollHeight = el.scrollHeight
    const converge = () => {
      twoStageBottomRafRef.current = null
      const container = scrollRef.current
      if (!container || !twoStageBottomActiveRef.current) return
      container.scrollTop = container.scrollHeight
      lastScrollTopRef.current = container.scrollTop
      syncVirtualScrollNow()
      const settled = Math.abs(container.scrollHeight - prevScrollHeight) <= 1
      prevScrollHeight = container.scrollHeight
      remainingFrames -= 1
      if (remainingFrames > 0 && !settled) {
        twoStageBottomRafRef.current = window.requestAnimationFrame(converge)
      } else {
        twoStageBottomActiveRef.current = false
        programmaticScrollRef.current = false
        setShowScrollBottom(false)
        setShowScrollTop(
          shouldShowScrollToTop({
            scrollHeight: container.scrollHeight,
            scrollTop: container.scrollTop,
            clientHeight: container.clientHeight
          })
        )
        if (activeSessionId) {
          scrollAnchorBySessionRef.current.set(activeSessionId, {
            atBottom: true,
            topMessageId: null,
            topOffsetPx: 0,
            scrollTop: container.scrollTop
          })
        }
      }
    }
    twoStageBottomRafRef.current = window.requestAnimationFrame(converge)
  }, [
    activeSessionId,
    cancelScrollAnimations,
    isNearBottomRef,
    scrollRef,
    syncVirtualScrollNow,
    turnOutlineItems
  ])

  const scrollToTop = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    cancelScrollAnimations()
    jumpBottomLockUntilRef.current = 0
    pendingRestoreSessionRef.current = null
    isNearBottomRef.current = false
    programmaticScrollRef.current = true
    el.scrollTop = 0
    lastScrollTopRef.current = 0
    syncVirtualScrollNow()
    setShowScrollTop(false)
    setShowScrollBottom(
      shouldShowScrollToBottom({
        scrollHeight: el.scrollHeight,
        scrollTop: 0,
        clientHeight: el.clientHeight
      })
    )
    if (turnOutlineItems.length > 0) {
      const firstTurnId = turnOutlineItems[0]!.messageId
      setActiveOutlineMessageId((prev) => (prev === firstTurnId ? prev : firstTurnId))
    }
    if (activeSessionId) {
      scrollAnchorBySessionRef.current.set(activeSessionId, {
        atBottom: false,
        topMessageId: messages[0]?.id ?? null,
        topOffsetPx: 0,
        scrollTop: 0
      })
    }
    if (programmaticResetRafRef.current !== null) {
      window.cancelAnimationFrame(programmaticResetRafRef.current)
    }
    programmaticResetRafRef.current = window.requestAnimationFrame(() => {
      programmaticResetRafRef.current = null
      programmaticScrollRef.current = false
    })
  }, [
    activeSessionId,
    cancelScrollAnimations,
    isNearBottomRef,
    messages,
    scrollRef,
    syncVirtualScrollNow,
    turnOutlineItems
  ])

  // Lightweight in-session search (Ctrl+F)
  const searchMatches = useMemo(
    () =>
      searchOpen
        ? searchChatMessages(messages, searchQuery, {
            includeThinking: searchIncludeThinking,
            includeToolCalls: searchIncludeTools
          })
        : [],
    [searchOpen, messages, searchQuery, searchIncludeThinking, searchIncludeTools]
  )
  const searchMatchIdSet = useMemo(
    () => new Set(searchMatches.map((m) => m.messageId)),
    [searchMatches]
  )
  const activeSearchMatch =
    activeSearchIndex >= 0 && activeSearchIndex < searchMatches.length
      ? searchMatches[activeSearchIndex] ?? null
      : null
  const activeSearchExpand = useMemo(
    () => resolveSearchAutoExpandPatch(activeSearchMatch),
    [activeSearchMatch]
  )

  const triggerSearchPulse = useCallback((messageId: string) => {
    setSearchPulse({ messageId, nonce: Date.now() })
    if (searchPulseTimerRef.current !== null) {
      window.clearTimeout(searchPulseTimerRef.current)
    }
    searchPulseTimerRef.current = window.setTimeout(() => {
      setSearchPulse(null)
      searchPulseTimerRef.current = null
    }, SEARCH_PULSE_DURATION_MS)
  }, [])

  // TurnMinimapRail / TurnOutline active turn sync
  const activeOutlineRafRef = useRef<number | null>(null)

  const messageIndexById = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m) map.set(m.id, i)
    }
    return map
  }, [messages])

  const syncActiveOutlineTurnNow = useCallback(() => {
    if (turnOutlineItems.length === 0) {
      setActiveOutlineMessageId(null)
      return
    }
    const el = scrollRef.current
    if (!el || isNearBottomRef.current) {
      const bottomId = resolveActiveTurnMessageId(
        turnOutlineItems,
        Math.max(0, messages.length - 1),
        true
      )
      setActiveOutlineMessageId((prev) => (prev === bottomId ? prev : bottomId))
      return
    }
    const containerRect = el.getBoundingClientRect()
    const probeY = containerRect.top + Math.min(96, Math.max(24, containerRect.height * 0.18))
    const nodes = el.querySelectorAll<HTMLElement>('[data-msg-id]')
    let visibleMsgId: string | null = null
    for (const node of nodes) {
      const rect = node.getBoundingClientRect()
      if (rect.bottom > probeY) {
        visibleMsgId = node.dataset.msgId ?? null
        break
      }
    }
    const visibleIdx =
      visibleMsgId !== null
        ? (messageIndexById.get(visibleMsgId) ?? messageRange.startIndex)
        : messageRange.startIndex
    const nextId = resolveActiveTurnMessageId(turnOutlineItems, visibleIdx, false)
    setActiveOutlineMessageId((prev) => (prev === nextId ? prev : nextId))
  }, [
    turnOutlineItems,
    messages.length,
    messageIndexById,
    messageRange.startIndex,
    isNearBottomRef,
    scrollRef
  ])

  const scheduleSyncActiveOutlineTurn = useCallback(() => {
    if (activeOutlineRafRef.current !== null) return
    activeOutlineRafRef.current = window.requestAnimationFrame(() => {
      activeOutlineRafRef.current = null
      syncActiveOutlineTurnNow()
    })
  }, [syncActiveOutlineTurnNow])

  useEffect(() => {
    syncActiveOutlineTurnNow()
  }, [syncActiveOutlineTurnNow])

  useEffect(() => {
    return () => {
      if (activeOutlineRafRef.current !== null) {
        window.cancelAnimationFrame(activeOutlineRafRef.current)
        activeOutlineRafRef.current = null
      }
    }
  }, [])

  const jumpToMessageIndex = useCallback(
    (
      messageIndex: number,
      messageId: string,
      align: 'start' | 'center' = 'center',
      preferSmooth = false,
      withPulse = true
    ) => {
      if (messageIndex < 0 || messageIndex >= messages.length) return
      cancelTwoStageBottom()
      pendingRestoreSessionRef.current = null
      isNearBottomRef.current = false
      programmaticScrollRef.current = true
      jumpBottomLockUntilRef.current = Date.now() + 900

      const container = scrollRef.current
      const hadNodeBeforeJump = Boolean(
        container?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`)
      )
      let usedSmooth = false
      if (preferSmooth && container) {
        const existingNode = container.querySelector<HTMLElement>(
          `[data-msg-id="${CSS.escape(messageId)}"]`
        )
        if (existingNode && typeof container.scrollTo === 'function') {
          const cRect = container.getBoundingClientRect()
          const nRect = existingNode.getBoundingClientRect()
          const itemTop = container.scrollTop + (nRect.top - cRect.top)
          const desiredTop =
            align === 'center'
              ? Math.max(0, itemTop - container.clientHeight / 2 + nRect.height / 2)
              : Math.max(0, itemTop - 16)
          if (
            Math.abs(desiredTop - container.scrollTop) <=
            Math.max(800, container.clientHeight * 2.5)
          ) {
            container.scrollTo({ top: desiredTop, behavior: 'smooth' })
            usedSmooth = true
          }
        }
      }

      const scheduleReleaseAfterSettle = () => {
        if (programmaticResetRafRef.current !== null) {
          window.cancelAnimationFrame(programmaticResetRafRef.current)
        }
        programmaticResetRafRef.current = window.requestAnimationFrame(() => {
          programmaticResetRafRef.current = null
          programmaticScrollRef.current = false
          const el = scrollRef.current
          if (el) {
            lastScrollTopRef.current = el.scrollTop
            setShowScrollBottom(
              shouldShowScrollToBottom({
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
                clientHeight: el.clientHeight
              })
            )
            setShowScrollTop(
              shouldShowScrollToTop({
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
                clientHeight: el.clientHeight
              })
            )
            captureScrollAnchor(activeSessionId)
            scheduleSyncActiveOutlineTurn()
          }
        })
      }

      if (!usedSmooth) {
        scrollToMessageIndex(messageIndex, align, () => {
          if (withPulse && !hadNodeBeforeJump) {
            triggerSearchPulse(messageId)
          }
          scheduleReleaseAfterSettle()
        })
      } else {
        scheduleReleaseAfterSettle()
      }
      if (withPulse) {
        triggerSearchPulse(messageId)
      }
    },
    [
      activeSessionId,
      cancelTwoStageBottom,
      captureScrollAnchor,
      isNearBottomRef,
      messages.length,
      scheduleSyncActiveOutlineTurn,
      scrollRef,
      scrollToMessageIndex,
      triggerSearchPulse
    ]
  )

  const navigateToSearchMatch = useCallback(
    (targetIdx: number, occurrenceTarget: number | 'first' | 'last' = 'first') => {
      if (targetIdx < 0 || targetIdx >= searchMatches.length) {
        setActiveSearchIndex(-1)
        activeOccurrenceIndexRef.current = 0
        activeMessageMatchCountRef.current = 0
        pendingOccurrenceTargetRef.current = null
        pendingScrollToActiveRangeRef.current = false
        setActiveOccurrenceIndex(0)
        setActiveMessageMatchCount(0)
        return
      }
      const match = searchMatches[targetIdx]!
      setActiveSearchIndex(targetIdx)
      pendingOccurrenceTargetRef.current = occurrenceTarget
      if (typeof occurrenceTarget === 'number') {
        activeOccurrenceIndexRef.current = occurrenceTarget
        setActiveOccurrenceIndex(occurrenceTarget)
      } else if (occurrenceTarget === 'first') {
        activeOccurrenceIndexRef.current = 0
        setActiveOccurrenceIndex(0)
      }
      pendingScrollToActiveRangeRef.current = true
      setSearchStepNonce((n) => n + 1)
      const autoExpand = resolveSearchAutoExpandPatch(match)
      if (autoExpand) {
        setFoldStateByMsgId((prev) =>
          updateMessageFoldStateMap(prev, autoExpand.messageId, {
            ...(autoExpand.thinkingOpen ? { thinkingOpen: true } : {}),
            ...(autoExpand.toolsOpen ? { toolsOpen: true, showSucceededTools: true } : {}),
            ...(autoExpand.stepsOpen ? { stepsOpen: true } : {})
          })
        )
      }
      jumpToMessageIndex(match.messageIndex, match.messageId, 'center', false, false)
    },
    [jumpToMessageIndex, searchMatches, setFoldStateByMsgId]
  )

  // Global cross-session search jump consumer
  const pendingGlobalSearchJump = useGlobalSearchStore((s) => s.pendingJump)
  const consumeGlobalSearchJump = useGlobalSearchStore((s) => s.consumeJump)
  const globalSearchJumpRafRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (globalSearchJumpRafRef.current !== null) {
        window.cancelAnimationFrame(globalSearchJumpRafRef.current)
        globalSearchJumpRafRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!activeSessionId || !pendingGlobalSearchJump) return
    if (pendingGlobalSearchJump.sessionId !== activeSessionId) return

    isNearBottomRef.current = false
    pendingRestoreSessionRef.current = null
    jumpBottomLockUntilRef.current = Math.max(jumpBottomLockUntilRef.current, Date.now() + 900)

    const isHydrated = sessionHydratedForId === activeSessionId
    if (!isHydrated) {
      return
    }
    if (messages.length === 0) {
      consumeGlobalSearchJump(pendingGlobalSearchJump.nonce)
      return
    }

    const resolved = resolveJumpTargetMessage(messages, pendingGlobalSearchJump)
    if (!resolved) {
      consumeGlobalSearchJump(pendingGlobalSearchJump.nonce)
      return
    }

    let expandedFold = false
    if (pendingGlobalSearchJump.matchedField === 'thinking') {
      expandedFold = true
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, { thinkingOpen: true })
      )
    } else if (pendingGlobalSearchJump.matchedField === 'toolCalls') {
      expandedFold = true
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, {
          toolsOpen: true,
          showSucceededTools: true
        })
      )
    } else if (pendingGlobalSearchJump.matchedField === 'steps') {
      expandedFold = true
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, { stepsOpen: true })
      )
    }

    const targetNonce = pendingGlobalSearchJump.nonce
    if (globalSearchJumpRafRef.current !== null) {
      window.cancelAnimationFrame(globalSearchJumpRafRef.current)
      globalSearchJumpRafRef.current = null
    }

    const runJump = () => {
      globalSearchJumpRafRef.current = null
      jumpToMessageIndex(resolved.messageIndex, resolved.messageId, 'center', false)
      consumeGlobalSearchJump(targetNonce)
    }

    if (expandedFold) {
      globalSearchJumpRafRef.current = window.requestAnimationFrame(() => {
        globalSearchJumpRafRef.current = window.requestAnimationFrame(runJump)
      })
    } else {
      globalSearchJumpRafRef.current = window.requestAnimationFrame(runJump)
    }

    return () => {
      if (globalSearchJumpRafRef.current !== null) {
        window.cancelAnimationFrame(globalSearchJumpRafRef.current)
        globalSearchJumpRafRef.current = null
      }
    }
  }, [
    activeSessionId,
    messages,
    sessionHydratedForId,
    pendingGlobalSearchJump,
    consumeGlobalSearchJump,
    isNearBottomRef,
    jumpToMessageIndex,
    setFoldStateByMsgId
  ])

  // Cross-pane jump from RightWorkbench Activity View to a specific tool call
  useEffect(() => {
    if (!pendingToolJump) return
    const { sessionId: targetSessionId, callId, nonce } = pendingToolJump
    if (activeSessionId !== targetSessionId) {
      void selectSession(targetSessionId)
      return
    }

    let cancelled = false
    const cancelScheduledRaf = () => {
      if (toolJumpRafRef.current !== null) {
        window.cancelAnimationFrame(toolJumpRafRef.current)
        toolJumpRafRef.current = null
      }
    }

    const chatSnapshot = useChatStore.getState()
    const currentStreaming = chatSnapshot.streamingBySession[targetSessionId]
    const currentMessages = chatSnapshot.messagesBySession[targetSessionId] ?? []

    isNearBottomRef.current = false
    pendingRestoreSessionRef.current = null
    jumpBottomLockUntilRef.current = Math.max(jumpBottomLockUntilRef.current, Date.now() + 900)

    const inStreaming = Boolean(currentStreaming?.toolCalls.some((tc) => tc.callId === callId))
    if (inStreaming) {
      setStreamFoldState((prev) => ({
        turnKey: streamTurnKey,
        thinkingOpen: prev.turnKey === streamTurnKey ? prev.thinkingOpen : false,
        toolsOpen: true
      }))
      setFocusedToolCall({ callId, nonce })
      cancelScheduledRaf()
      toolJumpRafRef.current = window.requestAnimationFrame(() => {
        if (cancelled) return
        toolJumpRafRef.current = window.requestAnimationFrame(() => {
          toolJumpRafRef.current = null
          if (cancelled) return
          const row = scrollRef.current?.querySelector<HTMLElement>(
            `[data-call-id="${CSS.escape(callId)}"]`
          )
          row?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          clearToolCallJump(nonce)
        })
      })
      return () => {
        cancelled = true
        cancelScheduledRaf()
      }
    }

    if (sessionHydratedForId !== activeSessionId) {
      return
    }

    const msgIndex = currentMessages.findIndex((m) =>
      m.toolCalls?.some((tc) => tc.callId === callId)
    )
    if (msgIndex < 0) {
      clearToolCallJump(nonce)
      return
    }
    const targetMsg = currentMessages[msgIndex]!
    setFoldStateByMsgId((prev) =>
      updateMessageFoldStateMap(prev, targetMsg.id, {
        toolsOpen: true,
        showSucceededTools: true
      })
    )
    setFocusedToolCall({ callId, nonce })
    cancelScheduledRaf()
    toolJumpRafRef.current = window.requestAnimationFrame(() => {
      if (cancelled) return
      toolJumpRafRef.current = window.requestAnimationFrame(() => {
        if (cancelled) return
        jumpToMessageIndex(msgIndex, targetMsg.id, 'center', false)
        toolJumpRafRef.current = window.requestAnimationFrame(() => {
          toolJumpRafRef.current = null
          if (cancelled) return
          const row = scrollRef.current?.querySelector<HTMLElement>(
            `[data-call-id="${CSS.escape(callId)}"]`
          )
          row?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          clearToolCallJump(nonce)
        })
      })
    })
    return () => {
      cancelled = true
      cancelScheduledRaf()
    }
  }, [
    pendingToolJump,
    activeSessionId,
    selectSession,
    streamTurnKey,
    sessionHydratedForId,
    isNearBottomRef,
    jumpToMessageIndex,
    clearToolCallJump,
    scrollRef,
    setFoldStateByMsgId,
    setStreamFoldState
  ])

  const handleSelectOutlineTurn = useCallback(
    (item: TurnOutlineItem) => {
      setActiveOutlineMessageId(item.messageId)
      jumpToMessageIndex(item.messageIndex, item.messageId, 'start', true)
    },
    [jumpToMessageIndex]
  )

  const stepSearchMatch = useCallback(
    (direction: 1 | -1) => {
      const decision = resolveChatSearchStep({
        activeMessageIndex: activeSearchIndex,
        totalMatchedMessages: searchMatches.length,
        activeOccurrenceIndex: activeOccurrenceIndexRef.current,
        activeMessageOccurrenceCount: activeMessageMatchCountRef.current,
        direction
      })
      if (decision.kind === 'noop') return
      if (decision.kind === 'within-message') {
        const nextOcc =
          typeof decision.nextOccurrenceTarget === 'number' ? decision.nextOccurrenceTarget : 0
        activeOccurrenceIndexRef.current = nextOcc
        pendingOccurrenceTargetRef.current = nextOcc
        pendingScrollToActiveRangeRef.current = true
        setActiveOccurrenceIndex(nextOcc)
        setSearchStepNonce((n) => n + 1)
        return
      }
      navigateToSearchMatch(decision.nextMessageIndex, decision.nextOccurrenceTarget)
    },
    [activeSearchIndex, navigateToSearchMatch, searchMatches.length]
  )

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setActiveSearchIndex(-1)
    activeOccurrenceIndexRef.current = 0
    activeMessageMatchCountRef.current = 0
    pendingOccurrenceTargetRef.current = null
    pendingScrollToActiveRangeRef.current = false
    setActiveOccurrenceIndex(0)
    setActiveMessageMatchCount(0)
    setSearchPulse(null)
    clearChatSearchHighlights()
  }, [])

  const openSearch = useCallback(() => {
    onCloseHeaderPopovers()
    setSearchOpen(true)
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [onCloseHeaderPopovers])

  const handleToggleSearch = useCallback(() => {
    if (searchOpen) {
      closeSearch()
    } else {
      openSearch()
    }
  }, [searchOpen, closeSearch, openSearch])

  const handleClearSearch = useCallback(() => {
    setSearchQuery('')
    setActiveSearchIndex(-1)
    activeOccurrenceIndexRef.current = 0
    activeMessageMatchCountRef.current = 0
    pendingOccurrenceTargetRef.current = null
    pendingScrollToActiveRangeRef.current = false
    setActiveOccurrenceIndex(0)
    setActiveMessageMatchCount(0)
    setSearchPulse(null)
    clearChatSearchHighlights()
    searchInputRef.current?.focus()
  }, [])

  const handleToggleSearchTools = useCallback(() => {
    setSearchIncludeTools((v) => !v)
  }, [])

  const handleToggleSearchThinking = useCallback(() => {
    setSearchIncludeThinking((v) => !v)
  }, [])

  // Auto-jump to first match when search opens or query/scope/session changes (including delayed hydration)
  const searchAutoJumpPendingRef = useRef(false)
  const navigateToSearchMatchRef = useRef(navigateToSearchMatch)
  navigateToSearchMatchRef.current = navigateToSearchMatch

  useEffect(() => {
    if (!searchOpen) {
      searchAutoJumpPendingRef.current = false
      setActiveSearchIndex(-1)
      return
    }
    searchAutoJumpPendingRef.current = true
  }, [searchOpen, activeSessionId, searchQuery, searchIncludeTools, searchIncludeThinking])

  useEffect(() => {
    if (!searchOpen) return
    if (searchMatches.length === 0) {
      setActiveSearchIndex(-1)
      activeOccurrenceIndexRef.current = 0
      activeMessageMatchCountRef.current = 0
      pendingOccurrenceTargetRef.current = null
      pendingScrollToActiveRangeRef.current = false
      setActiveOccurrenceIndex(0)
      setActiveMessageMatchCount(0)
      return
    }
    if (searchAutoJumpPendingRef.current) {
      searchAutoJumpPendingRef.current = false
      navigateToSearchMatchRef.current(0, 'first')
    }
  }, [
    searchOpen,
    activeSessionId,
    searchQuery,
    searchIncludeTools,
    searchIncludeThinking,
    searchMatches.length
  ])

  // Precise keyword-level CSS Custom Highlight sync + auto-scroll to active occurrence
  const syncSearchHighlightsNow = useCallback(() => {
    const trimmed = searchQuery.trim()
    if (!searchOpen || !trimmed) {
      clearChatSearchHighlights()
      activeMessageMatchCountRef.current = 0
      setActiveMessageMatchCount((prev) => (prev === 0 ? prev : 0))
      return
    }

    const container = scrollRef.current
    if (!container) return

    const pendingTarget = pendingOccurrenceTargetRef.current
    const requestedOccIdx =
      pendingTarget === 'first'
        ? 0
        : pendingTarget === 'last'
          ? Number.MAX_SAFE_INTEGER
          : typeof pendingTarget === 'number'
            ? pendingTarget
            : activeOccurrenceIndexRef.current

    const collected = collectChatSearchHighlightRanges(container, {
      query: trimmed,
      includeThinking: searchIncludeThinking,
      includeTools: searchIncludeTools,
      activeMessageId: activeSearchMatch?.messageId ?? null,
      activeOccurrenceIndex: requestedOccIdx
    })

    if (
      pendingScrollToActiveRangeRef.current &&
      collected.activeRange &&
      expandCollapsedCodeBlockForRange(collected.activeRange)
    ) {
      applyChatSearchHighlights(collected.otherRanges, collected.activeRange)
      if (searchHighlightRafRef.current !== null) {
        window.cancelAnimationFrame(searchHighlightRafRef.current)
      }
      searchHighlightRafRef.current = window.requestAnimationFrame(() => {
        searchHighlightRafRef.current = null
        syncSearchHighlightsNow()
      })
      return
    }

    activeMessageMatchCountRef.current = collected.activeMessageRangeCount
    setActiveMessageMatchCount((prev) =>
      prev === collected.activeMessageRangeCount ? prev : collected.activeMessageRangeCount
    )

    if (collected.resolvedActiveOccurrenceIndex >= 0) {
      activeOccurrenceIndexRef.current = collected.resolvedActiveOccurrenceIndex
      setActiveOccurrenceIndex((prev) =>
        prev === collected.resolvedActiveOccurrenceIndex
          ? prev
          : collected.resolvedActiveOccurrenceIndex
      )
      pendingOccurrenceTargetRef.current = null
    }

    applyChatSearchHighlights(collected.otherRanges, collected.activeRange)

    if (pendingScrollToActiveRangeRef.current && collected.activeRange) {
      programmaticScrollRef.current = true
      jumpBottomLockUntilRef.current = Math.max(jumpBottomLockUntilRef.current, Date.now() + 500)
      const scrolled = scrollSearchRangeIntoView(container, collected.activeRange, {
        forceCenter: true
      })
      if (scrolled) {
        pendingScrollToActiveRangeRef.current = false
        if (programmaticResetRafRef.current !== null) {
          window.cancelAnimationFrame(programmaticResetRafRef.current)
        }
        programmaticResetRafRef.current = window.requestAnimationFrame(() => {
          programmaticResetRafRef.current = null
          programmaticScrollRef.current = false
          const el = scrollRef.current
          if (el) {
            lastScrollTopRef.current = el.scrollTop
            setShowScrollBottom(
              shouldShowScrollToBottom({
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
                clientHeight: el.clientHeight
              })
            )
            setShowScrollTop(
              shouldShowScrollToTop({
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
                clientHeight: el.clientHeight
              })
            )
            captureScrollAnchor(activeSessionId)
            scheduleSyncActiveOutlineTurn()
          }
        })
      } else {
        programmaticScrollRef.current = false
      }
    }
  }, [
    activeSearchMatch?.messageId,
    activeSessionId,
    captureScrollAnchor,
    scheduleSyncActiveOutlineTurn,
    scrollRef,
    searchIncludeThinking,
    searchIncludeTools,
    searchOpen,
    searchQuery
  ])

  const syncSearchHighlightsRef = useRef(syncSearchHighlightsNow)
  syncSearchHighlightsRef.current = syncSearchHighlightsNow

  const scheduleSearchHighlightSync = useCallback(() => {
    if (searchHighlightRafRef.current !== null) return
    searchHighlightRafRef.current = window.requestAnimationFrame(() => {
      searchHighlightRafRef.current = null
      syncSearchHighlightsRef.current()
    })
  }, [])

  useEffect(() => {
    if (!searchOpen || !searchQuery.trim()) {
      if (searchHighlightRafRef.current !== null) {
        window.cancelAnimationFrame(searchHighlightRafRef.current)
        searchHighlightRafRef.current = null
      }
      clearChatSearchHighlights()
      return
    }

    scheduleSearchHighlightSync()
    const container = scrollRef.current
    if (!container || typeof MutationObserver === 'undefined') {
      return
    }

    const observer = new MutationObserver(() => {
      scheduleSearchHighlightSync()
    })
    observer.observe(container, {
      childList: true,
      subtree: true,
      characterData: true
    })

    return () => {
      observer.disconnect()
    }
  }, [
    searchOpen,
    searchQuery,
    searchIncludeThinking,
    searchIncludeTools,
    activeSearchMatch?.messageId,
    activeOccurrenceIndex,
    searchStepNonce,
    messageRange.startIndex,
    messageRange.endIndex,
    messages,
    activeSessionId,
    scrollRef,
    scheduleSearchHighlightSync
  ])

  useEffect(() => {
    return () => {
      if (searchHighlightRafRef.current !== null) {
        window.cancelAnimationFrame(searchHighlightRafRef.current)
        searchHighlightRafRef.current = null
      }
      clearChatSearchHighlights()
    }
  }, [])

  // Scroll container event handlers
  const handleMessagesWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      jumpBottomLockUntilRef.current = 0
      pendingScrollToActiveRangeRef.current = false
      if (e.deltaY < 0) {
        cancelTwoStageBottom()
        isNearBottomRef.current = false
      }
    },
    [cancelTwoStageBottom, isNearBottomRef]
  )

  const handleMessagesTouchStart = useCallback(() => {
    jumpBottomLockUntilRef.current = 0
    pendingScrollToActiveRangeRef.current = false
    if (twoStageBottomActiveRef.current) {
      cancelTwoStageBottom()
    }
  }, [cancelTwoStageBottom])

  const handleMessagesScroll = useCallback(() => {
    onClearSelectionToolbar()
    const el = scrollRef.current
    if (el) {
      const prevTop = lastScrollTopRef.current
      const curTop = el.scrollTop
      const nearBottom = el.scrollHeight - curTop - el.clientHeight <= 80

      if (programmaticScrollRef.current || twoStageBottomActiveRef.current) {
        // Only yield bottom lock if user explicitly dragged scrollbar upward during bottom chase
        if (twoStageBottomActiveRef.current && curTop < prevTop - 24 && !nearBottom) {
          cancelTwoStageBottom()
          isNearBottomRef.current = false
        }
      } else {
        const scrolledUp = curTop < prevTop - 1
        const scrolledDown = curTop > prevTop + 1
        const jumpLocked = Date.now() < jumpBottomLockUntilRef.current
        if (nearBottom) {
          if (!jumpLocked && (scrolledDown || isNearBottomRef.current)) {
            isNearBottomRef.current = true
          }
        } else if (scrolledUp) {
          isNearBottomRef.current = false
        }
        setShowScrollBottom(
          shouldShowScrollToBottom({
            scrollHeight: el.scrollHeight,
            scrollTop: curTop,
            clientHeight: el.clientHeight
          })
        )
        setShowScrollTop(
          shouldShowScrollToTop({
            scrollHeight: el.scrollHeight,
            scrollTop: curTop,
            clientHeight: el.clientHeight
          })
        )
        captureScrollAnchor(activeSessionId)
        scheduleSyncActiveOutlineTurn()
      }
      lastScrollTopRef.current = curTop
    }
    onVirtualScroll()
  }, [
    activeSessionId,
    cancelTwoStageBottom,
    captureScrollAnchor,
    isNearBottomRef,
    onClearSelectionToolbar,
    onVirtualScroll,
    scheduleSyncActiveOutlineTurn,
    scrollRef
  ])

  return {
    messageRange,
    visibleMessages,
    virtualPaddingBottom,
    measureMessageEl,
    liveTailRef,
    hasLiveTail,
    bottomSpacerHeight,
    showScrollBottom,
    scrollToBottom,
    showScrollTop,
    scrollToTop,
    handleMessagesWheel,
    handleMessagesTouchStart,
    handleMessagesScroll,
    turnOutlineItems,
    activeOutlineMessageId,
    handleSelectOutlineTurn,
    searchOpen,
    searchQuery,
    setSearchQuery,
    searchIncludeTools,
    searchIncludeThinking,
    activeSearchIndex,
    activeOccurrenceIndex,
    activeMessageMatchCount,
    searchMatches,
    searchMatchIdSet,
    activeSearchMatch,
    activeSearchExpand,
    searchPulse,
    searchInputRef,
    stepSearchMatch,
    closeSearch,
    openSearch,
    handleToggleSearch,
    handleClearSearch,
    handleToggleSearchTools,
    handleToggleSearchThinking,
    focusedToolCall
  }
}
