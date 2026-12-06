import type { FileTreeEntry } from '@shared/types'

export interface VirtualRange {
  startIndex: number
  endIndex: number
  paddingTop: number
  paddingBottom: number
  totalHeight: number
  visibleCount: number
}

export interface FixedVirtualRangeInput {
  itemCount: number
  itemHeight: number
  scrollTop: number
  viewportHeight: number
  overscan?: number
}

export interface VariableVirtualRangeInput {
  itemCount: number
  estimateSize: (index: number) => number
  measuredSizes?: ReadonlyMap<number, number> | Readonly<Record<number, number>>
  scrollTop: number
  viewportHeight: number
  overscan?: number
  gap?: number
}

export interface HeightChangeEntry {
  key: string
  prevHeight: number | undefined
  nextHeight: number
}

export interface ScrollAnchorCompensationInput {
  scrollTop: number
  itemCount: number
  getItemKey: (index: number) => string
  estimateSize: (index: number) => number
  previousMeasuredByKey: ReadonlyMap<string, number>
  heightChanges: ReadonlyArray<HeightChangeEntry>
  gap?: number
}

export interface FlattenedTreeRow {
  entry: FileTreeEntry
  depth: number
  expanded: boolean
}

function clampNonNegative(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0
}

function readMeasuredSize(
  measured: ReadonlyMap<number, number> | Readonly<Record<number, number>> | undefined,
  index: number
): number | undefined {
  if (!measured) return undefined
  if (measured instanceof Map) {
    return measured.get(index)
  }
  const value = (measured as Readonly<Record<number, number>>)[index]
  return typeof value === 'number' ? value : undefined
}

/**
 * O(1) window slicer for fixed-height lists (File Tree, VCS Status, Blame, Preview lines).
 */
export function computeFixedVirtualRange(input: FixedVirtualRangeInput): VirtualRange {
  const itemCount = Math.max(0, Math.floor(input.itemCount))
  const itemHeight = Math.max(1, Number.isFinite(input.itemHeight) ? input.itemHeight : 28)
  if (itemCount === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
      visibleCount: 0
    }
  }

  const overscan = Math.max(0, Math.floor(input.overscan ?? 8))
  const totalHeight = itemCount * itemHeight
  const viewportHeight = Math.max(itemHeight, clampNonNegative(input.viewportHeight))
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight)
  const scrollTop = Math.min(clampNonNegative(input.scrollTop), maxScrollTop)

  const rawStart = Math.floor(scrollTop / itemHeight)
  const rawEnd = Math.ceil((scrollTop + viewportHeight) / itemHeight)

  const startIndex = Math.max(0, rawStart - overscan)
  const endIndex = Math.min(itemCount, rawEnd + overscan)

  const paddingTop = startIndex * itemHeight
  const paddingBottom = Math.max(0, (itemCount - endIndex) * itemHeight)

  return {
    startIndex,
    endIndex,
    paddingTop,
    paddingBottom,
    totalHeight,
    visibleCount: Math.max(0, endIndex - startIndex)
  }
}

/**
 * Prefix-sum + binary-search window slicer for variable-height lists
 * (ChatPane messages, VcsPanel Commit Log with expandable commit diffs).
 */
export function computeVariableVirtualRange(input: VariableVirtualRangeInput): VirtualRange {
  const itemCount = Math.max(0, Math.floor(input.itemCount))
  if (itemCount === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
      visibleCount: 0
    }
  }

  const overscan = Math.max(0, Math.floor(input.overscan ?? 5))
  const gap = clampNonNegative(input.gap ?? 0)

  // offsets[i] = top position of item i; offsets[itemCount] = totalHeight
  const offsets = new Float64Array(itemCount + 1)
  for (let i = 0; i < itemCount; i++) {
    const measured = readMeasuredSize(input.measuredSizes, i)
    const rawSize = measured !== undefined && Number.isFinite(measured) && measured > 0
      ? measured
      : input.estimateSize(i)
    const size = Math.max(16, Number.isFinite(rawSize) ? rawSize : 48)
    const trailingGap = i < itemCount - 1 ? gap : 0
    offsets[i + 1] = offsets[i] + size + trailingGap
  }

  const totalHeight = offsets[itemCount]
  const viewportHeight = Math.max(1, clampNonNegative(input.viewportHeight))
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight)
  const scrollTop = Math.min(clampNonNegative(input.scrollTop), maxScrollTop)
  const viewportBottom = scrollTop + viewportHeight

  // Binary search first index whose bottom (offsets[i + 1]) > scrollTop
  let lo = 0
  let hi = itemCount - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid + 1] <= scrollTop) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  const rawStart = lo

  // Binary search last index whose top (offsets[i]) < viewportBottom
  lo = rawStart
  hi = itemCount - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (offsets[mid] < viewportBottom) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  const rawEnd = lo + 1

  const startIndex = Math.max(0, rawStart - overscan)
  const endIndex = Math.min(itemCount, rawEnd + overscan)

  const paddingTop = offsets[startIndex]
  const paddingBottom = Math.max(0, totalHeight - offsets[endIndex])

  return {
    startIndex,
    endIndex,
    paddingTop,
    paddingBottom,
    totalHeight,
    visibleCount: Math.max(0, endIndex - startIndex)
  }
}

/**
 * Computes scrollTop compensation delta when measured heights change for items
 * strictly above the viewport's first visible item, eliminating upward-scroll jitter.
 */
export function computeScrollTopCompensation(input: ScrollAnchorCompensationInput): number {
  const scrollTop = clampNonNegative(input.scrollTop)
  const itemCount = Math.max(0, Math.floor(input.itemCount))
  if (scrollTop <= 0 || itemCount === 0 || input.heightChanges.length === 0) {
    return 0
  }

  const gap = clampNonNegative(input.gap ?? 0)
  const changeByKey = new Map<string, HeightChangeEntry>()
  for (const entry of input.heightChanges) {
    if (Number.isFinite(entry.nextHeight) && entry.nextHeight > 0) {
      changeByKey.set(entry.key, entry)
    }
  }
  if (changeByKey.size === 0) return 0

  let offset = 0
  let delta = 0
  for (let i = 0; i < itemCount; i++) {
    const key = input.getItemKey(i)
    const prevMeasured = input.previousMeasuredByKey.get(key)
    const rawOld =
      prevMeasured !== undefined && Number.isFinite(prevMeasured) && prevMeasured > 0
        ? prevMeasured
        : input.estimateSize(i)
    const oldSize = Math.max(16, Number.isFinite(rawOld) ? rawOld : 48)
    const trailingGap = i < itemCount - 1 ? gap : 0
    const bottom = offset + oldSize + trailingGap

    // First item whose bottom enters the viewport is the anchor item; stop before it.
    if (bottom > scrollTop) {
      break
    }

    const change = changeByKey.get(key)
    if (change) {
      const oldEffective =
        change.prevHeight !== undefined && Number.isFinite(change.prevHeight) && change.prevHeight > 0
          ? Math.max(16, change.prevHeight)
          : oldSize
      const nextEffective = Math.max(16, change.nextHeight)
      delta += nextEffective - oldEffective
    }

    offset = bottom
  }

  if (delta === 0) return 0
  if (scrollTop + delta < 0) return -scrollTop
  return delta
}

/**
 * Flattens a lazily loaded directory tree into visible rows for fixed-height virtual scrolling.
 * Cycle-guarded via visited directory set.
 */
export function flattenFileTree(
  treeByDir: Readonly<Record<string, FileTreeEntry[]>>,
  expandedDirs: Readonly<Record<string, boolean>>,
  rootDir = ''
): FlattenedTreeRow[] {
  const rows: FlattenedTreeRow[] = []
  const visitedDirs = new Set<string>()

  const walk = (relDir: string, depth: number): void => {
    if (visitedDirs.has(relDir)) return
    visitedDirs.add(relDir)
    const entries = treeByDir[relDir]
    if (!entries || entries.length === 0) return

    for (const entry of entries) {
      const expanded = entry.isDirectory ? Boolean(expandedDirs[entry.relPath]) : false
      rows.push({ entry, depth, expanded })
      if (expanded) {
        walk(entry.relPath, depth + 1)
      }
    }
  }

  walk(rootDir, 0)
  return rows
}
