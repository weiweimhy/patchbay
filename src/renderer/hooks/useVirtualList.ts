import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  computeFixedVirtualRange,
  computeVariableVirtualRange,
  type VirtualRange
} from '../utils/virtualList'

const DEFAULT_FALLBACK_VIEWPORT = 640

export interface UseFixedVirtualListOptions {
  itemCount: number
  itemHeight: number
  overscan?: number
  fallbackViewportHeight?: number
  scrollContainerRef?: RefObject<HTMLDivElement | null>
}

export interface UseVariableVirtualListOptions {
  itemCount: number
  getItemKey: (index: number) => string
  estimateSize: (index: number) => number
  overscan?: number
  gap?: number
  fallbackViewportHeight?: number
  scrollContainerRef?: RefObject<HTMLDivElement | null>
}

export interface VirtualListResult {
  scrollRef: RefObject<HTMLDivElement | null>
  range: VirtualRange
  scrollTop: number
  viewportHeight: number
  onScroll: () => void
  scrollToIndex: (index: number, align?: 'start' | 'center' | 'end') => void
  measureElement: (key: string) => (el: HTMLElement | null) => void
  resetMeasurements: () => void
}

function useScrollViewport(externalRef?: RefObject<HTMLDivElement | null>, fallbackHeight = DEFAULT_FALLBACK_VIEWPORT) {
  const internalRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = externalRef ?? internalRef
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(fallbackHeight)
  const rafRef = useRef<number | null>(null)

  const syncScrollNow = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop))
    if (el.clientHeight > 0) {
      setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight))
    }
  }, [scrollRef])

  const onScroll = useCallback(() => {
    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      syncScrollNow()
    })
  }, [syncScrollNow])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return

    syncScrollNow()
    const ro = new ResizeObserver(() => {
      const h = el.clientHeight
      if (h > 0) {
        setViewportHeight((prev) => (prev === h ? prev : h))
      }
    })
    ro.observe(el)

    return () => {
      ro.disconnect()
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [scrollRef, syncScrollNow])

  return { scrollRef, scrollTop, viewportHeight, onScroll, syncScrollNow }
}

/**
 * Zero-dependency fixed-height virtual list hook.
 */
export function useFixedVirtualList(options: UseFixedVirtualListOptions): VirtualListResult {
  const {
    itemCount,
    itemHeight,
    overscan = 8,
    fallbackViewportHeight = DEFAULT_FALLBACK_VIEWPORT,
    scrollContainerRef
  } = options

  const { scrollRef, scrollTop, viewportHeight, onScroll } = useScrollViewport(
    scrollContainerRef,
    fallbackViewportHeight
  )

  const range = useMemo(
    () =>
      computeFixedVirtualRange({
        itemCount,
        itemHeight,
        scrollTop,
        viewportHeight,
        overscan
      }),
    [itemCount, itemHeight, scrollTop, viewportHeight, overscan]
  )

  const scrollToIndex = useCallback(
    (index: number, align: 'start' | 'center' | 'end' = 'start') => {
      const el = scrollRef.current
      if (!el || itemCount === 0) return
      const clamped = Math.max(0, Math.min(itemCount - 1, index))
      const top = clamped * itemHeight
      const vh = el.clientHeight || viewportHeight
      let target = top
      if (align === 'center') {
        target = Math.max(0, top - vh / 2 + itemHeight / 2)
      } else if (align === 'end') {
        target = Math.max(0, top - vh + itemHeight)
      }
      el.scrollTop = target
    },
    [scrollRef, itemCount, itemHeight, viewportHeight]
  )

  const noopMeasure = useCallback(() => () => undefined, [])
  const noopReset = useCallback(() => undefined, [])

  return {
    scrollRef,
    range,
    scrollTop,
    viewportHeight,
    onScroll,
    scrollToIndex,
    measureElement: noopMeasure,
    resetMeasurements: noopReset
  }
}

/**
 * Zero-dependency variable-height virtual list hook with per-key ResizeObserver measurement.
 */
export function useVariableVirtualList(options: UseVariableVirtualListOptions): VirtualListResult {
  const {
    itemCount,
    getItemKey,
    estimateSize,
    overscan = 5,
    gap = 0,
    fallbackViewportHeight = DEFAULT_FALLBACK_VIEWPORT,
    scrollContainerRef
  } = options

  const { scrollRef, scrollTop, viewportHeight, onScroll } = useScrollViewport(
    scrollContainerRef,
    fallbackViewportHeight
  )

  const measuredByKeyRef = useRef<Map<string, number>>(new Map())
  const observedElsRef = useRef<Map<HTMLElement, string>>(new Map())
  const observerRef = useRef<ResizeObserver | null>(null)
  const [measureVersion, setMeasureVersion] = useState(0)

  useEffect(() => {
    const ro = new ResizeObserver((entries) => {
      let changed = false
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        const key = observedElsRef.current.get(el)
        if (!key) continue
        const nextHeight = Math.ceil(el.getBoundingClientRect().height)
        if (nextHeight > 0 && measuredByKeyRef.current.get(key) !== nextHeight) {
          measuredByKeyRef.current.set(key, nextHeight)
          changed = true
        }
      }
      if (changed) {
        setMeasureVersion((v) => v + 1)
      }
    })
    observerRef.current = ro
    for (const el of observedElsRef.current.keys()) {
      ro.observe(el)
    }
    return () => {
      ro.disconnect()
      observerRef.current = null
    }
  }, [])

  const measureElement = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      // Remove stale element bound to this key if replaced
      for (const [prevEl, prevKey] of observedElsRef.current.entries()) {
        if (prevKey === key && prevEl !== el) {
          observerRef.current?.unobserve(prevEl)
          observedElsRef.current.delete(prevEl)
        }
      }
      if (!el) return
      observedElsRef.current.set(el, key)
      observerRef.current?.observe(el)
      const h = Math.ceil(el.getBoundingClientRect().height)
      if (h > 0 && measuredByKeyRef.current.get(key) !== h) {
        measuredByKeyRef.current.set(key, h)
        setMeasureVersion((v) => v + 1)
      }
    },
    []
  )

  const resetMeasurements = useCallback(() => {
    measuredByKeyRef.current.clear()
    setMeasureVersion((v) => v + 1)
  }, [])

  const measuredByIndex = useMemo(() => {
    const map = new Map<number, number>()
    const byKey = measuredByKeyRef.current
    if (byKey.size === 0) return map
    for (let i = 0; i < itemCount; i++) {
      const h = byKey.get(getItemKey(i))
      if (h !== undefined) {
        map.set(i, h)
      }
    }
    return map
    // measureVersion forces recomputation when ResizeObserver records new heights
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemCount, getItemKey, measureVersion])

  const range = useMemo(
    () =>
      computeVariableVirtualRange({
        itemCount,
        estimateSize,
        measuredSizes: measuredByIndex,
        scrollTop,
        viewportHeight,
        overscan,
        gap
      }),
    [itemCount, estimateSize, measuredByIndex, scrollTop, viewportHeight, overscan, gap]
  )

  const scrollToIndex = useCallback(
    (index: number, align: 'start' | 'center' | 'end' = 'start') => {
      const el = scrollRef.current
      if (!el || itemCount === 0) return
      const clamped = Math.max(0, Math.min(itemCount - 1, index))
      let offset = 0
      let targetSize = 48
      for (let i = 0; i <= clamped; i++) {
        const size = measuredByKeyRef.current.get(getItemKey(i)) ?? estimateSize(i)
        if (i === clamped) {
          targetSize = size
        } else {
          offset += size + gap
        }
      }
      const vh = el.clientHeight || viewportHeight
      let target = offset
      if (align === 'center') {
        target = Math.max(0, offset - vh / 2 + targetSize / 2)
      } else if (align === 'end') {
        target = Math.max(0, offset - vh + targetSize)
      }
      el.scrollTop = target
    },
    [scrollRef, itemCount, getItemKey, estimateSize, gap, viewportHeight]
  )

  return {
    scrollRef,
    range,
    scrollTop,
    viewportHeight,
    onScroll,
    scrollToIndex,
    measureElement,
    resetMeasurements
  }
}
