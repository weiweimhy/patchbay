import type { DiffBaselineSource, FileDiffView, VcsFileDiff } from '@shared/types'

export const DEFAULT_MAX_DIFF_CACHE_ENTRIES = 5
export const DEFAULT_MAX_PREVIEW_CACHE_ENTRIES = 8

export interface TabScrollSnapshot {
  scrollTop: number
  scrollLeft: number
  updatedAt: number
}

export interface DiffTabMetaSnapshot {
  tabId: string
  relPath: string
  baselineSource: DiffBaselineSource
  baselineSessionId: string | null
  canUndo: boolean
  commitRev?: string
  commitStatus?: VcsFileDiff['status']
}

export interface LruPutResult<T> {
  cache: Record<string, T>
  order: string[]
  evictedKeys: string[]
}

export function makeDiffViewKey(
  relPath: string,
  source: DiffBaselineSource,
  sessionId?: string | null
): string {
  return `${source}::${sessionId ?? 'none'}::${relPath}`
}

export function makeCommitDiffViewKey(rev: string, relPath: string): string {
  return `commit::${rev}::${relPath}`
}

export function toSyntheticCommitDiffView(diff: VcsFileDiff): FileDiffView {
  return {
    relPath: diff.relPath,
    baselineSource: 'vcs',
    baselineState: 'snapshot',
    baselineContent: diff.oldContent,
    diskContent: diff.newContent,
    baselineExists: diff.status !== 'added',
    diskExists: diff.status !== 'deleted',
    isBinary: false,
    canMutate: false,
    diskSha256: '',
    lineEnding: 'LF',
    hunks: [],
    externalConflict: false,
    canUndo: false,
    diskMtimeMs: null
  }
}

/**
 * Moves `key` to the MRU (tail) position of the order array.
 */
export function lruTouch(order: readonly string[], key: string): string[] {
  const next = order.filter((k) => k !== key)
  next.push(key)
  return next
}

/**
 * Inserts or updates `key` at the MRU tail and evicts the oldest unpinned entries
 * whenever the cache exceeds `maxEntries`.
 */
export function lruPut<T>(
  cache: Readonly<Record<string, T>>,
  order: readonly string[],
  key: string,
  value: T,
  maxEntries: number,
  pinnedKeys?: ReadonlySet<string>
): LruPutResult<T> {
  const safeMax = Math.max(1, Math.floor(maxEntries))
  const nextCache: Record<string, T> = { ...cache, [key]: value }
  const nextOrder = lruTouch(order, key)
  const evictedKeys: string[] = []

  let idx = 0
  while (nextOrder.length > safeMax && idx < nextOrder.length) {
    const candidate = nextOrder[idx]
    if (candidate === key || pinnedKeys?.has(candidate)) {
      idx++
      continue
    }
    nextOrder.splice(idx, 1)
    delete nextCache[candidate]
    evictedKeys.push(candidate)
  }

  return {
    cache: nextCache,
    order: nextOrder,
    evictedKeys
  }
}

export function lruRemove<T>(
  cache: Readonly<Record<string, T>>,
  order: readonly string[],
  key: string
): { cache: Record<string, T>; order: string[] } {
  const nextCache: Record<string, T> = { ...cache }
  delete nextCache[key]
  return {
    cache: nextCache,
    order: order.filter((k) => k !== key)
  }
}

export function lruEvictOverflow<T>(
  cache: Readonly<Record<string, T>>,
  order: readonly string[],
  maxEntries: number,
  pinnedKeys?: ReadonlySet<string>
): LruPutResult<T> {
  const safeMax = Math.max(1, Math.floor(maxEntries))
  const nextCache: Record<string, T> = { ...cache }
  const nextOrder = order.filter((k) => Object.prototype.hasOwnProperty.call(nextCache, k))
  const evictedKeys: string[] = []

  let idx = 0
  while (nextOrder.length > safeMax && idx < nextOrder.length) {
    const candidate = nextOrder[idx]
    if (pinnedKeys?.has(candidate)) {
      idx++
      continue
    }
    nextOrder.splice(idx, 1)
    delete nextCache[candidate]
    evictedKeys.push(candidate)
  }

  return {
    cache: nextCache,
    order: nextOrder,
    evictedKeys
  }
}
