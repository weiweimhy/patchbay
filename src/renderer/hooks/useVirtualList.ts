import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  computeFixedVirtualRange,
  computeScrollTopCompensation,
  computeVariableVirtualRange,
  type HeightChangeEntry,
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
  /** Optional key that re-binds the scroll container ResizeObserver when the DOM node mounts later. */
  containerMountKey?: string | number | boolean | null
}

export interface VirtualListResult {
  scrollRef: RefObject<HTMLDivElement | null>
  range: VirtualRange
  scrollTop: number
  viewportHeight: number
  onScroll: () => void
  syncScrollNow: () => void
  scrollToIndex: (
    index: number,
    align?: 'start' | 'center' | 'end',
    onSettled?: () => void
  ) => void
  measureElement: (key: string) => (el: HTMLElement | null) => void
  resetMeasurements: () => void
}

function useScrollViewport(
  externalRef?: RefObject<HTMLDivElement | null>,
  fallbackHeight = DEFAULT_FALLBACK_VIEWPORT,
  containerMountKey?: string | number | boolean | null
) {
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

  const resetScrollTop = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    const el = scrollRef.current
    if (el) {
      el.scrollTop = 0
    }
    setScrollTop(0)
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
  }, [scrollRef, syncScrollNow, containerMountKey])

  return { scrollRef, scrollTop, viewportHeight, onScroll, syncScrollNow, resetScrollTop }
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

  const { scrollRef, scrollTop, viewportHeight, onScroll, syncScrollNow } = useScrollViewport(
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
    (index: number, align: 'start' | 'center' | 'end' = 'start', onSettled?: () => void) => {
      const el = scrollRef.current
      if (!el || itemCount === 0) {
        onSettled?.()
        return
      }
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
      syncScrollNow()
      onSettled?.()
    },
    [scrollRef, itemCount, itemHeight, viewportHeight, syncScrollNow]
  )

  const noopMeasure = useCallback(() => () => undefined, [])
  const noopReset = useCallback(() => undefined, [])

  return {
    scrollRef,
    range,
    scrollTop,
    viewportHeight,
    onScroll,
    syncScrollNow,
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
    scrollContainerRef,
    containerMountKey
  } = options

  const { scrollRef, scrollTop, viewportHeight, onScroll, syncScrollNow, resetScrollTop } =
    useScrollViewport(scrollContainerRef, fallbackViewportHeight, containerMountKey)

  const measuredByKeyRef = useRef<Map<string, number>>(new Map())
  const observedElsRef = useRef<Map<HTMLElement, string>>(new Map())
  const observedByKeyRef = useRef<Map<string, HTMLElement>>(new Map())
  const measureCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map())
  const observerRef = useRef<ResizeObserver | null>(null)
  const calibrationRafRef = useRef<number | null>(null)
  const pendingSettledRef = useRef<(() => void) | null>(null)
  const latestOptionsRef = useRef({ itemCount, getItemKey, estimateSize, gap })
  latestOptionsRef.current = { itemCount, getItemKey, estimateSize, gap }
  const [measureVersion, setMeasureVersion] = useState(0)

  const cancelPendingCalibration = useCallback(() => {
    if (calibrationRafRef.current !== null) {
      window.cancelAnimationFrame(calibrationRafRef.current)
      calibrationRafRef.current = null
    }
    const pendingSettled = pendingSettledRef.current
    pendingSettledRef.current = null
    pendingSettled?.()
  }, [])

  useEffect(() => {
    return () => {
      cancelPendingCalibration()
    }
  }, [cancelPendingCalibration])

  // Prune ghost measured keys when list shrinks or optimistic keys are replaced by persisted IDs
  useEffect(() => {
    const measured = measuredByKeyRef.current
    if (measured.size === 0) return
    if (itemCount === 0) {
      measured.clear()
      setMeasureVersion((v) => v + 1)
      return
    }
    const activeKeys = new Set<string>()
    for (let i = 0; i < itemCount; i++) {
      activeKeys.add(getItemKey(i))
    }
    let pruned = false
    for (const key of [...measured.keys()]) {
      if (!activeKeys.has(key)) {
        measured.delete(key)
        pruned = true
      }
    }
    if (pruned) {
      setMeasureVersion((v) => v + 1)
    }
  }, [itemCount, getItemKey])

  const applyHeightChanges = useCallback(
    (changes: HeightChangeEntry[]) => {
      if (changes.length === 0) return
      const el = scrollRef.current
      const opts = latestOptionsRef.current
      let delta = 0
      if (el && el.scrollTop > 0) {
        delta = computeScrollTopCompensation({
          scrollTop: el.scrollTop,
          itemCount: opts.itemCount,
          getItemKey: opts.getItemKey,
          estimateSize: opts.estimateSize,
          previousMeasuredByKey: measuredByKeyRef.current,
          heightChanges: changes,
          gap: opts.gap
        })
      }

      for (const change of changes) {
        measuredByKeyRef.current.set(change.key, change.nextHeight)
      }

      if (el && delta !== 0) {
        el.scrollTop = Math.max(0, el.scrollTop + delta)
        syncScrollNow()
      }

      setMeasureVersion((v) => v + 1)
    },
    [scrollRef, syncScrollNow]
  )

  useEffect(() => {
    const ro = new ResizeObserver((entries) => {
      const changes: HeightChangeEntry[] = []
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        const key = observedElsRef.current.get(el)
        if (!key) continue
        const nextHeight = Math.ceil(el.getBoundingClientRect().height)
        const prevHeight = measuredByKeyRef.current.get(key)
        if (nextHeight > 0 && prevHeight !== nextHeight) {
          changes.push({ key, prevHeight, nextHeight })
        }
      }
      if (changes.length > 0) {
        applyHeightChanges(changes)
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
  }, [applyHeightChanges])

  const measureElement = useCallback(
    (key: string) => {
      const existing = measureCallbacksRef.current.get(key)
      if (existing) return existing

      const callback = (el: HTMLElement | null) => {
        const prevEl = observedByKeyRef.current.get(key)
        if (prevEl && prevEl !== el) {
          observerRef.current?.unobserve(prevEl)
          observedElsRef.current.delete(prevEl)
          observedByKeyRef.current.delete(key)
        }
        if (!el) {
          measureCallbacksRef.current.delete(key)
          return
        }
        if (prevEl !== el) {
          observedElsRef.current.set(el, key)
          observedByKeyRef.current.set(key, el)
          observerRef.current?.observe(el)
        }
        const h = Math.ceil(el.getBoundingClientRect().height)
        const prevHeight = measuredByKeyRef.current.get(key)
        if (h > 0 && prevHeight !== h) {
          applyHeightChanges([{ key, prevHeight, nextHeight: h }])
        }
      }

      measureCallbacksRef.current.set(key, callback)
      return callback
    },
    [applyHeightChanges]
  )

  const resetMeasurements = useCallback(() => {
    cancelPendingCalibration()
    measuredByKeyRef.current.clear()
    resetScrollTop()
    setMeasureVersion((v) => v + 1)
  }, [cancelPendingCalibration, resetScrollTop])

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

  const computeScrollTargetForIndex = useCallback(
    (index: number, align: 'start' | 'center' | 'end', vh: number): number | null => {
      const opts = latestOptionsRef.current
      if (opts.itemCount === 0) return null
      const clamped = Math.max(0, Math.min(opts.itemCount - 1, index))
      let offset = 0
      let targetSize = 48
      for (let i = 0; i <= clamped; i++) {
        const size = measuredByKeyRef.current.get(opts.getItemKey(i)) ?? opts.estimateSize(i)
        if (i === clamped) {
          targetSize = size
        } else {
          offset += size + opts.gap
        }
      }
      if (align === 'center') {
        return Math.max(0, offset - vh / 2 + targetSize / 2)
      }
      if (align === 'end') {
        return Math.max(0, offset - vh + targetSize)
      }
      return Math.max(0, offset)
    },
    []
  )

  const scrollToIndex = useCallback(
    (index: number, align: 'start' | 'center' | 'end' = 'start', onSettled?: () => void) => {
      const el = scrollRef.current
      const opts = latestOptionsRef.current
      if (!el || opts.itemCount === 0) {
        onSettled?.()
        return
      }
      cancelPendingCalibration()

      const clamped = Math.max(0, Math.min(opts.itemCount - 1, index))
      const targetKey = opts.getItemKey(clamped)
      const vh = el.clientHeight || viewportHeight
      const initialTarget = computeScrollTargetForIndex(clamped, align, vh)
      if (initialTarget === null) {
        onSettled?.()
        return
      }

      el.scrollTop = initialTarget
      syncScrollNow()

      pendingSettledRef.current = onSettled ?? null
      const finishCalibration = () => {
        calibrationRafRef.current = null
        const cb = pendingSettledRef.current
        pendingSettledRef.current = null
        cb?.()
      }

      // Multi-pass calibration: keep refining until the target card mounts and remains aligned
      // across one quiet frame after ResizeObserver measures newly mounted neighbor heights.
      let remainingPasses = 8
      let settledMountedFrames = 0
      const calibrate = () => {
        calibrationRafRef.current = null
        const container = scrollRef.current
        if (!container) {
          finishCalibration()
          return
        }
        const currentOpts = latestOptionsRef.current
        if (clamped >= currentOpts.itemCount || currentOpts.getItemKey(clamped) !== targetKey) {
          finishCalibration()
          return
        }
        const currentVh = container.clientHeight || viewportHeight
        const mountedNode = observedByKeyRef.current.get(targetKey)
        let desiredTop: number | null = null
        const isMounted = Boolean(mountedNode && container.contains(mountedNode))
        if (isMounted && mountedNode) {
          const cRect = container.getBoundingClientRect()
          const mRect = mountedNode.getBoundingClientRect()
          const itemTopInScroll = container.scrollTop + (mRect.top - cRect.top)
          const itemHeight = mRect.height
          if (align === 'center') {
            desiredTop = Math.max(0, itemTopInScroll - currentVh / 2 + itemHeight / 2)
          } else if (align === 'end') {
            desiredTop = Math.max(0, itemTopInScroll - currentVh + itemHeight)
          } else {
            desiredTop = Math.max(0, itemTopInScroll)
          }
        } else {
          desiredTop = computeScrollTargetForIndex(clamped, align, currentVh)
        }

        let moved = false
        if (desiredTop !== null) {
          const maxScrollTop = Math.max(0, container.scrollHeight - currentVh)
          const clampedDesired = Math.min(Math.max(0, desiredTop), maxScrollTop)
          if (Math.abs(container.scrollTop - clampedDesired) > 1.5) {
            container.scrollTop = clampedDesired
            syncScrollNow()
            moved = true
          }
        }

        if (isMounted && !moved) {
          settledMountedFrames += 1
        } else {
          settledMountedFrames = 0
        }

        remainingPasses -= 1
        if (remainingPasses > 0 && settledMountedFrames < 2) {
          calibrationRafRef.current = window.requestAnimationFrame(calibrate)
        } else {
          finishCalibration()
        }
      }

      calibrationRafRef.current = window.requestAnimationFrame(calibrate)
    },
    [scrollRef, viewportHeight, cancelPendingCalibration, computeScrollTargetForIndex, syncScrollNow]
  )

  return {
    scrollRef,
    range,
    scrollTop,
    viewportHeight,
    onScroll,
    syncScrollNow,
    scrollToIndex,
    measureElement,
    resetMeasurements
  }
}
