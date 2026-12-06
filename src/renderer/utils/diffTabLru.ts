import type { DiffBaselineSource, DiffHunk, FileDiffView, VcsFileDiff } from '@shared/types'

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
  hunkCount?: number
  externalConflict?: boolean
  commitRev?: string
  commitStatus?: VcsFileDiff['status']
}

export interface LruPutResult<T> {
  cache: Record<string, T>
  order: string[]
  evictedKeys: string[]
}

export interface ParsedPatchHunksResult {
  hunks: DiffHunk[]
  totalAddedLines: number
  totalRemovedLines: number
  firstChangedLine: number | null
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

const UNIFIED_HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/

/**
 * Parses unified diff patch text (`@@ -a,b +c,d @@`) into structured `DiffHunk[]`,
 * aggregate `+N/-M` counts, and the 1-based line number of the first changed line.
 */
export function parseUnifiedPatchHunks(patchText: string): ParsedPatchHunksResult {
  if (!patchText || !patchText.trim()) {
    return { hunks: [], totalAddedLines: 0, totalRemovedLines: 0, firstChangedLine: null }
  }

  const rawLines = patchText.replace(/\r\n/g, '\n').split('\n')
  const hunks: DiffHunk[] = []
  let totalAddedLines = 0
  let totalRemovedLines = 0

  let inHunk = false
  let curOld = 1
  let curNew = 1

  let pendingOldStart = 1
  let pendingNewStart = 1
  let pendingRemoved: string[] = []
  let pendingAdded: string[] = []

  const flushRun = (): void => {
    if (pendingRemoved.length === 0 && pendingAdded.length === 0) return
    const index = hunks.length
    hunks.push({
      id: `patch-hunk-${index}-${pendingOldStart}-${pendingNewStart}-${pendingRemoved.length}-${pendingAdded.length}`,
      index,
      oldStart: Math.max(1, pendingOldStart),
      oldLines: pendingRemoved.length,
      newStart: Math.max(1, pendingNewStart),
      newLines: pendingAdded.length,
      removedLines: pendingRemoved,
      addedLines: pendingAdded
    })
    totalRemovedLines += pendingRemoved.length
    totalAddedLines += pendingAdded.length
    pendingRemoved = []
    pendingAdded = []
  }

  for (const line of rawLines) {
    const header = UNIFIED_HUNK_HEADER_RE.exec(line)
    if (header) {
      flushRun()
      inHunk = true
      curOld = Number.parseInt(header[1], 10)
      curNew = Number.parseInt(header[3], 10)
      continue
    }

    if (!inHunk) continue
    if (line.startsWith('diff --git ') || line.startsWith('Index: ')) {
      flushRun()
      inHunk = false
      continue
    }
    if (line.startsWith('\\ No newline')) {
      continue
    }

    const prefix = line[0]
    if (prefix === '-') {
      if (pendingRemoved.length === 0 && pendingAdded.length === 0) {
        pendingOldStart = curOld
        pendingNewStart = curNew
      }
      pendingRemoved.push(line.slice(1))
      curOld++
    } else if (prefix === '+') {
      if (pendingRemoved.length === 0 && pendingAdded.length === 0) {
        pendingOldStart = curOld
        pendingNewStart = curNew
      }
      pendingAdded.push(line.slice(1))
      curNew++
    } else if (prefix === ' ') {
      flushRun()
      curOld++
      curNew++
    } else if (line === '') {
      // Trailing split newline at end of patch text
      flushRun()
    }
  }

  flushRun()

  return {
    hunks,
    totalAddedLines,
    totalRemovedLines,
    firstChangedLine: hunks[0]?.newStart ?? null
  }
}

function splitExactLinesForDiff(text: string): string[] {
  const cleaned = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (!cleaned) return []
  return cleaned.replace(/\r\n/g, '\n').match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/**
 * Pure browser-safe line-level hunk computation used when a commit diff carries
 * `oldContent`/`newContent` without precomputed `patchText`.
 */
export function computeSyntheticHunksFromContent(
  oldContent: string,
  newContent: string
): ParsedPatchHunksResult {
  if (oldContent === newContent) {
    return { hunks: [], totalAddedLines: 0, totalRemovedLines: 0, firstChangedLine: null }
  }

  const oldLines = splitExactLinesForDiff(oldContent)
  const newLines = splitExactLinesForDiff(newContent)

  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix)
  const b = newLines.slice(prefix, newLines.length - suffix)
  const n = a.length
  const m = b.length

  if (n === 0 && m === 0) {
    return { hunks: [], totalAddedLines: 0, totalRemovedLines: 0, firstChangedLine: null }
  }

  type Op = { kind: 'equal' | 'delete' | 'insert'; oldIndex: number; newIndex: number; line: string }
  const ops: Op[] = []

  if (n * m > 1_000_000) {
    for (let i = 0; i < n; i++) {
      ops.push({ kind: 'delete', oldIndex: prefix + i, newIndex: prefix, line: a[i] })
    }
    for (let j = 0; j < m; j++) {
      ops.push({ kind: 'insert', oldIndex: prefix + n, newIndex: prefix + j, line: b[j] })
    }
  } else {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) {
      const row = dp[i]
      const nextRow = dp[i + 1]
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          row[j] = nextRow[j + 1] + 1
        } else {
          row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1]
        }
      }
    }

    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        ops.push({ kind: 'equal', oldIndex: prefix + i, newIndex: prefix + j, line: a[i] })
        i++
        j++
      } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
        ops.push({ kind: 'insert', oldIndex: prefix + i, newIndex: prefix + j, line: b[j] })
        j++
      } else {
        ops.push({ kind: 'delete', oldIndex: prefix + i, newIndex: prefix + j, line: a[i] })
        i++
      }
    }
  }

  const hunks: DiffHunk[] = []
  let totalAddedLines = 0
  let totalRemovedLines = 0
  let idx = 0

  while (idx < ops.length) {
    if (ops[idx].kind === 'equal') {
      idx++
      continue
    }
    const oldStart = ops[idx].oldIndex + 1
    const newStart = ops[idx].newIndex + 1
    const removedLines: string[] = []
    const addedLines: string[] = []
    while (idx < ops.length && ops[idx].kind !== 'equal') {
      if (ops[idx].kind === 'delete') {
        removedLines.push(ops[idx].line.replace(/\n$/, ''))
      } else {
        addedLines.push(ops[idx].line.replace(/\n$/, ''))
      }
      idx++
    }
    const hunkIndex = hunks.length
    hunks.push({
      id: `commit-hunk-${hunkIndex}-${oldStart}-${newStart}-${removedLines.length}-${addedLines.length}`,
      index: hunkIndex,
      oldStart,
      oldLines: removedLines.length,
      newStart,
      newLines: addedLines.length,
      removedLines,
      addedLines
    })
    totalRemovedLines += removedLines.length
    totalAddedLines += addedLines.length
  }

  return {
    hunks,
    totalAddedLines,
    totalRemovedLines,
    firstChangedLine: hunks[0]?.newStart ?? null
  }
}

export function toSyntheticCommitDiffView(diff: VcsFileDiff): FileDiffView {
  const parsed =
    diff.patchText && diff.patchText.trim().length > 0
      ? parseUnifiedPatchHunks(diff.patchText)
      : computeSyntheticHunksFromContent(diff.oldContent, diff.newContent)

  const lineEnding: 'CRLF' | 'LF' =
    diff.newContent.includes('\r\n') || (!diff.newContent && diff.oldContent.includes('\r\n'))
      ? 'CRLF'
      : 'LF'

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
    lineEnding,
    hunks: parsed.hunks,
    totalHunkCount: parsed.hunks.length,
    totalAddedLines: parsed.totalAddedLines,
    totalRemovedLines: parsed.totalRemovedLines,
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
