import { formatBytes } from '@shared/runtimeGuards'
import type {
  DiffBaselineSource,
  DiffHunk,
  FileDiffSummary,
  FileDiffView,
  FileTreeEntry,
  VcsFileDiff,
  VcsFileStatus
} from '@shared/types'
import type { ConfirmActionOptions } from './uiPrimitiveStores'

export function stripBomAndNormalizeNewlines(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text
  return withoutBom.replace(/\r\n?/g, '\n')
}

export type FileIconTone =
  | 'ts'
  | 'js'
  | 'test'
  | 'json'
  | 'css'
  | 'html'
  | 'md'
  | 'py'
  | 'shell'
  | 'media'
  | 'default'

export function getFileExtensionTone(fileName: string): FileIconTone {
  const lower = fileName.toLowerCase()
  if (/\.(?:test|spec)\.(?:[cm]?[tj]s|[tj]sx)$/.test(lower)) {
    return 'test'
  }
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return 'ts'
  }
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'js'
  }
  if (lower.endsWith('.json') || lower.endsWith('.jsonc') || lower.endsWith('.toml') || lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    return 'json'
  }
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.less')) {
    return 'css'
  }
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.xml') || lower.endsWith('.svg')) {
    return 'html'
  }
  if (lower.endsWith('.md') || lower.endsWith('.mdx') || lower.endsWith('.markdown')) {
    return 'md'
  }
  if (lower.endsWith('.py') || lower.endsWith('.pyw')) {
    return 'py'
  }
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.ps1') || lower.endsWith('.bat') || lower.endsWith('.cmd')) {
    return 'shell'
  }
  if (/\.(png|jpe?g|gif|webp|ico|bmp|mp4|webm|mp3|wav|woff2?|ttf|otf)$/i.test(lower)) {
    return 'media'
  }
  return 'default'
}

/**
 * Returns ordered ancestor directory paths from root ('') down to the immediate parent of `relPath`.
 * Example: 'src/renderer/App.tsx' -> ['', 'src', 'src/renderer']
 */
export function getAncestorDirs(relPath: string): string[] {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return ['']
  const segments = normalized.split('/')
  const dirs: string[] = ['']
  for (let i = 0; i < segments.length - 1; i++) {
    dirs.push(segments.slice(0, i + 1).join('/'))
  }
  return dirs
}

export type FileTreeDisplayRow =
  | {
      kind: 'entry'
      key: string
      entry: FileTreeEntry
      depth: number
      expanded: boolean
      loading: boolean
    }
  | {
      kind: 'loading'
      key: string
      parentDir: string
      depth: number
    }
  | {
      kind: 'empty'
      key: string
      parentDir: string
      depth: number
    }
  | {
      kind: 'error'
      key: string
      parentDir: string
      depth: number
      message: string
    }

export interface BuildFileTreeDisplayRowsInput {
  treeByDir: Readonly<Record<string, FileTreeEntry[]>>
  expandedDirs: Readonly<Record<string, boolean>>
  loadingDirs?: Readonly<Record<string, boolean>>
  dirErrors?: Readonly<Record<string, string>>
  searchQuery?: string
  rootDir?: string
}

/**
 * Builds virtualized file-tree display rows, supporting:
 * - Loading / error / empty-directory placeholder rows for expanded directories
 * - Case-insensitive filter across loaded tree entries (auto-expanding matching ancestors)
 */
export function buildFileTreeDisplayRows(
  input: BuildFileTreeDisplayRowsInput
): FileTreeDisplayRow[] {
  const {
    treeByDir,
    expandedDirs,
    loadingDirs = {},
    dirErrors = {},
    searchQuery = '',
    rootDir = ''
  } = input

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const rows: FileTreeDisplayRow[] = []

  if (!normalizedQuery) {
    const visited = new Set<string>()
    const walk = (relDir: string, depth: number): void => {
      if (visited.has(relDir)) return
      visited.add(relDir)
      const entries = treeByDir[relDir]
      if (!entries) return
      for (const entry of entries) {
        const expanded = entry.isDirectory ? Boolean(expandedDirs[entry.relPath]) : false
        const loading = entry.isDirectory ? Boolean(loadingDirs[entry.relPath]) : false
        rows.push({
          kind: 'entry',
          key: `entry:${entry.relPath}`,
          entry,
          depth,
          expanded,
          loading
        })
        if (entry.isDirectory && expanded) {
          const dirError = dirErrors[entry.relPath]
          const childEntries = treeByDir[entry.relPath]
          if (loading && (!childEntries || childEntries.length === 0)) {
            rows.push({
              kind: 'loading',
              key: `loading:${entry.relPath}`,
              parentDir: entry.relPath,
              depth: depth + 1
            })
          } else if (dirError) {
            rows.push({
              kind: 'error',
              key: `error:${entry.relPath}`,
              parentDir: entry.relPath,
              depth: depth + 1,
              message: dirError
            })
          } else if (childEntries && childEntries.length === 0) {
            rows.push({
              kind: 'empty',
              key: `empty:${entry.relPath}`,
              parentDir: entry.relPath,
              depth: depth + 1
            })
          } else if (childEntries) {
            walk(entry.relPath, depth + 1)
          }
        }
      }
    }
    walk(rootDir, 0)
    return rows
  }

  // Filter mode: determine which loaded directories contain at least one matching descendant
  const matchCache = new Map<string, boolean>()
  const visitingMatch = new Set<string>()

  const entryMatches = (entry: FileTreeEntry): boolean =>
    entry.name.toLowerCase().includes(normalizedQuery) ||
    entry.relPath.toLowerCase().includes(normalizedQuery)

  const dirHasMatch = (relDir: string): boolean => {
    const cached = matchCache.get(relDir)
    if (cached !== undefined) return cached
    if (visitingMatch.has(relDir)) return false
    visitingMatch.add(relDir)
    const entries = treeByDir[relDir]
    let found = false
    if (entries) {
      for (const entry of entries) {
        if (entryMatches(entry)) {
          found = true
          break
        }
        if (entry.isDirectory && dirHasMatch(entry.relPath)) {
          found = true
          break
        }
      }
    }
    visitingMatch.delete(relDir)
    matchCache.set(relDir, found)
    return found
  }

  const visited = new Set<string>()
  const walkFiltered = (relDir: string, depth: number, ancestorMatched: boolean): void => {
    if (visited.has(relDir)) return
    visited.add(relDir)
    const entries = treeByDir[relDir]
    if (!entries) return
    for (const entry of entries) {
      const selfMatched = entryMatches(entry)
      const childMatched = entry.isDirectory ? dirHasMatch(entry.relPath) : false
      if (!ancestorMatched && !selfMatched && !childMatched) continue
      const expanded = entry.isDirectory && (childMatched || Boolean(expandedDirs[entry.relPath]))
      rows.push({
        kind: 'entry',
        key: `entry:${entry.relPath}`,
        entry,
        depth,
        expanded,
        loading: entry.isDirectory ? Boolean(loadingDirs[entry.relPath]) : false
      })
      if (entry.isDirectory && expanded && treeByDir[entry.relPath]) {
        walkFiltered(entry.relPath, depth + 1, ancestorMatched || selfMatched)
      }
    }
  }
  walkFiltered(rootDir, 0, false)
  return rows
}

/**
 * Builds fast lookup maps for file-level VCS status and directory-level dirty indicators.
 */
export function buildVcsStatusMaps(vcsStatus: readonly VcsFileStatus[]): {
  fileStatusByPath: Record<string, VcsFileStatus['status']>
  dirStatusByPath: Record<string, VcsFileStatus['status']>
} {
  const fileStatusByPath: Record<string, VcsFileStatus['status']> = {}
  const dirStatusByPath: Record<string, VcsFileStatus['status']> = {}
  const priority: Record<VcsFileStatus['status'], number> = {
    conflicted: 6,
    deleted: 5,
    modified: 4,
    renamed: 3,
    added: 2,
    untracked: 1
  }

  for (const item of vcsStatus) {
    const normalized = item.relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!normalized) continue
    const prev = fileStatusByPath[normalized]
    if (!prev || priority[item.status] > priority[prev]) {
      fileStatusByPath[normalized] = item.status
    }
    for (const dir of getAncestorDirs(normalized)) {
      if (!dir) continue
      const prevDir = dirStatusByPath[dir]
      if (!prevDir || priority[item.status] > priority[prevDir]) {
        dirStatusByPath[dir] = item.status
      }
    }
  }

  return { fileStatusByPath, dirStatusByPath }
}

/**
 * Circularly advances hunk navigation index for Prev/Next Hunk & F7/Shift+F7.
 */
export function stepHunkIndex(
  currentIndex: number,
  totalCount: number,
  direction: 'prev' | 'next'
): number {
  const count = Math.floor(totalCount)
  if (!Number.isFinite(count) || count <= 0) return -1
  if (direction === 'next') {
    if (currentIndex < 0 || currentIndex >= count - 1) return 0
    return currentIndex + 1
  }
  if (currentIndex <= 0 || currentIndex >= count) return count - 1
  return currentIndex - 1
}

/**
 * Advances hunk navigation while respecting a post-accept/revert removal gap.
 * When `currentIndex < 0` and `removedGapIndex` records the index of a hunk that was just
 * accepted or reverted (leaving the viewport at the gap between `removedGapIndex - 1` and
 * `removedGapIndex`), `'next'` lands on the hunk now occupying `removedGapIndex` (wrapping
 * to 0 if the last hunk was removed) instead of skipping it, and `'prev'` lands on the hunk
 * immediately preceding the gap.
 */
export function stepHunkIndexFromCursor(
  currentIndex: number,
  totalCount: number,
  direction: 'prev' | 'next',
  removedGapIndex: number | null = null
): number {
  const count = Math.floor(totalCount)
  if (!Number.isFinite(count) || count <= 0) return -1
  if (currentIndex < 0 && removedGapIndex !== null && Number.isFinite(removedGapIndex)) {
    const gap = Math.max(0, Math.floor(removedGapIndex))
    if (direction === 'next') {
      return gap < count ? gap : 0
    }
    if (gap <= 0) return count - 1
    return Math.min(gap - 1, count - 1)
  }
  return stepHunkIndex(currentIndex, count, direction)
}

export function formatByteSize(bytes?: number | null): string {
  return formatBytes(bytes, {
    includeGb: false,
    invalidFallback: '未知大小',
    roundBytes: true
  })
}

export interface MinimalTextChange {
  from: number
  to: number
  insert: string
}

/**
 * Computes the minimal single-span replacement from `prev` to `next` by trimming
 * common prefix and suffix, used for flicker-free CM6 incremental dispatch.
 */
export function computeMinimalTextChange(
  prev: string,
  next: string
): MinimalTextChange | null {
  if (prev === next) return null
  const prevLen = prev.length
  const nextLen = next.length
  let prefix = 0
  const minLen = Math.min(prevLen, nextLen)
  while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < prevLen - prefix &&
    suffix < nextLen - prefix &&
    prev.charCodeAt(prevLen - 1 - suffix) === next.charCodeAt(nextLen - 1 - suffix)
  ) {
    suffix++
  }

  return {
    from: prefix,
    to: prevLen - suffix,
    insert: next.slice(prefix, nextLen - suffix)
  }
}

export interface LineEndingOrBomDiffInfo {
  isOnlyLineEndingOrBom: boolean
  hasLineEndingDiff: boolean
  hasBomDiff: boolean
}

/**
 * Detects when a text file diff has raw differences (CRLF <-> LF or UTF-8 BOM),
 * while the normalized visible text content is identical (causing CM6 unifiedMergeView to render 0 hunks).
 */
export function detectLineEndingOrBomOnlyDiff(
  view: Pick<
    FileDiffView,
    | 'baselineContent'
    | 'diskContent'
    | 'baselineExists'
    | 'diskExists'
    | 'isBinary'
    | 'contentOmitted'
    | 'hunks'
    | 'totalHunkCount'
    | 'baselineSha256'
    | 'diskSha256'
  >
): LineEndingOrBomDiffInfo {
  if (view.isBinary || view.contentOmitted || !view.baselineExists || !view.diskExists) {
    return { isOnlyLineEndingOrBom: false, hasLineEndingDiff: false, hasBomDiff: false }
  }

  const hasRawDiff =
    view.hunks.length > 0 ||
    (view.totalHunkCount !== undefined && view.totalHunkCount > 0) ||
    view.baselineContent !== view.diskContent ||
    (view.baselineSha256 !== undefined && view.baselineSha256 !== view.diskSha256)

  if (!hasRawDiff) {
    return { isOnlyLineEndingOrBom: false, hasLineEndingDiff: false, hasBomDiff: false }
  }

  const normalizedBaseline = stripBomAndNormalizeNewlines(view.baselineContent)
  const normalizedDisk = stripBomAndNormalizeNewlines(view.diskContent)
  if (normalizedBaseline !== normalizedDisk) {
    return { isOnlyLineEndingOrBom: false, hasLineEndingDiff: false, hasBomDiff: false }
  }

  const baseBom = view.baselineContent.startsWith('\uFEFF')
  const diskBom = view.diskContent.startsWith('\uFEFF')
  const hasBomDiff = baseBom !== diskBom
  const baseNoBom = baseBom ? view.baselineContent.slice(1) : view.baselineContent
  const diskNoBom = diskBom ? view.diskContent.slice(1) : view.diskContent
  const hasLineEndingDiff = baseNoBom !== diskNoBom

  return {
    isOnlyLineEndingOrBom: true,
    hasLineEndingDiff,
    hasBomDiff
  }
}

export interface ResolvedDiffBinding {
  effectiveSessionId: string | null
  effectiveSource: DiffBaselineSource
  downgradedToVcs: boolean
}

/**
 * Resolves the canonical `(effectiveSource, effectiveSessionId)` for a live Diff tab
 * against the currently existing sessions in the project, preventing cache-key divergence
 * when the original owning session has been deleted.
 */
export function resolveEffectiveDiffBinding(input: {
  baselineSource?: DiffBaselineSource
  baselineSessionId?: string | null
  validSessionIds: ReadonlySet<string>
  fallbackSessionId?: string | null
}): ResolvedDiffBinding {
  const { baselineSource, baselineSessionId, validSessionIds, fallbackSessionId } = input
  const validFallback =
    fallbackSessionId && validSessionIds.has(fallbackSessionId) ? fallbackSessionId : null

  if (baselineSessionId) {
    if (validSessionIds.has(baselineSessionId)) {
      return {
        effectiveSessionId: baselineSessionId,
        effectiveSource: baselineSource ?? 'session',
        downgradedToVcs: false
      }
    }
    // Original session no longer exists: downgrade cleanly to VCS HEAD/BASE
    return {
      effectiveSessionId: null,
      effectiveSource: 'vcs',
      downgradedToVcs: baselineSource !== 'vcs'
    }
  }

  if (baselineSource === 'vcs') {
    return {
      effectiveSessionId: null,
      effectiveSource: 'vcs',
      downgradedToVcs: false
    }
  }

  if (baselineSource === 'session') {
    if (validFallback) {
      return {
        effectiveSessionId: validFallback,
        effectiveSource: 'session',
        downgradedToVcs: false
      }
    }
    return {
      effectiveSessionId: null,
      effectiveSource: 'vcs',
      downgradedToVcs: true
    }
  }

  if (validFallback) {
    return {
      effectiveSessionId: validFallback,
      effectiveSource: 'session',
      downgradedToVcs: false
    }
  }

  return {
    effectiveSessionId: null,
    effectiveSource: 'vcs',
    downgradedToVcs: false
  }
}

/**
 * Calibrates the 1-based anchor line in the disk document for scrolling to a DiffHunk,
 * handling pure-deletion blocks at BOF, middle, or EOF cleanly.
 */
export function resolveHunkAnchorLine(
  hunk: Pick<DiffHunk, 'newStart' | 'newLines' | 'oldLines'>,
  docLines: number
): number {
  const safeDocLines = Math.max(1, Math.floor(docLines || 1))
  const rawStart = Number.isFinite(hunk.newStart) ? Math.floor(hunk.newStart) : 1

  if (hunk.newLines === 0 && hunk.oldLines > 0) {
    if (rawStart <= 0) return 1
    if (rawStart > safeDocLines) return safeDocLines
    return rawStart
  }

  return Math.min(Math.max(1, rawStart || 1), safeDocLines)
}

export interface HunkScrollTarget {
  anchorLine: number
  pos: number
  isPureDeletion: boolean
  isEofDeletion: boolean
}

/**
 * Resolves the exact CM6 document position to scroll to for a DiffHunk.
 * Pure deletions past EOF anchor at `docLength` so the trailing deleted chunk widget
 * enters view; all other hunks anchor at the start of their calibrated anchor line.
 */
export function resolveHunkScrollTarget(
  hunk: Pick<DiffHunk, 'newStart' | 'newLines' | 'oldLines'>,
  docLines: number,
  getLineBounds: (lineNumber: number) => { from: number; to: number },
  docLength: number
): HunkScrollTarget {
  const safeDocLines = Math.max(1, Math.floor(docLines || 1))
  const safeDocLength = Math.max(0, Math.floor(docLength || 0))
  const rawStart = Number.isFinite(hunk.newStart) ? Math.floor(hunk.newStart) : 1
  const isPureDeletion = hunk.newLines === 0 && hunk.oldLines > 0
  const isEofDeletion = isPureDeletion && rawStart > safeDocLines
  const anchorLine = resolveHunkAnchorLine(hunk, safeDocLines)
  const rawPos = isEofDeletion ? safeDocLength : getLineBounds(anchorLine).from
  const pos = Math.min(Math.max(0, rawPos), safeDocLength)
  return {
    anchorLine,
    pos,
    isPureDeletion,
    isEofDeletion
  }
}

export interface InlineHunkWidgetPlacement {
  pos: number
  side: number
  anchorLine: number
}

/**
 * Computes the CM6 block-widget anchor position and `side` for a DiffHunk's inline
 * accept/revert toolbar so it sits directly at the TAIL (bottom) of the hunk:
 * - Modified / inserted hunks (`newLines > 0`): `pos = doc.line(endLine).to`, `side: 1`
 *   (`BlockType.WidgetAfter`), directly below the last changed line.
 * - Pure deletions (`newLines === 0 && oldLines > 0`) within doc bounds:
 *   `pos = doc.line(anchorLine).from`, `side: 0` (`BlockType.WidgetBefore`), which
 *   sorts immediately AFTER CM6's `cm-deletedChunk` widget (`side: -1`) and above the
 *   following unchanged line.
 * - Pure deletions past the last line (EOF without trailing newline):
 *   `pos = docLength`, `side: 1`.
 */
export function resolveInlineHunkWidgetPlacement(
  hunk: Pick<DiffHunk, 'newStart' | 'newLines' | 'oldLines'>,
  docLines: number,
  getLineBounds: (lineNumber: number) => { from: number; to: number },
  docLength: number
): InlineHunkWidgetPlacement {
  const safeDocLines = Math.max(1, Math.floor(docLines || 1))
  const safeDocLength = Math.max(0, Math.floor(docLength || 0))
  const rawStart = Number.isFinite(hunk.newStart) ? Math.floor(hunk.newStart) : 1

  // Pure deletion (no new lines in disk doc)
  if (hunk.newLines <= 0) {
    if (hunk.oldLines > 0 && rawStart > safeDocLines) {
      return {
        pos: safeDocLength,
        side: 1,
        anchorLine: safeDocLines
      }
    }

    const anchorLine = resolveHunkAnchorLine(hunk, safeDocLines)
    const rawPos = getLineBounds(anchorLine).from
    const pos = Math.min(Math.max(0, rawPos), safeDocLength)
    return {
      pos,
      side: 0,
      anchorLine
    }
  }

  // Modification or pure insertion: anchor right after the last changed line
  const startLine = resolveHunkAnchorLine(hunk, safeDocLines)
  const endLine = Math.min(safeDocLines, Math.max(startLine, startLine + hunk.newLines - 1))
  const rawPos = getLineBounds(endLine).to
  const pos = Math.min(Math.max(0, rawPos), safeDocLength)

  return {
    pos,
    side: 1,
    anchorLine: endLine
  }
}

/**
 * Resolves the previous or next changed file in the current session's diff list.
 */
export function resolveAdjacentDiffFile(
  files: readonly FileDiffSummary[],
  currentRelPath: string,
  direction: 'prev' | 'next'
): FileDiffSummary | null {
  if (files.length === 0) return null
  const normalizedCurrent = currentRelPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const currentIdx = files.findIndex(
    (f) => f.relPath.replace(/\\/g, '/').replace(/^\/+/, '') === normalizedCurrent
  )
  if (currentIdx < 0) {
    return direction === 'next' ? files[0] : files[files.length - 1]
  }
  if (files.length === 1) return null
  const nextIdx =
    direction === 'next'
      ? (currentIdx + 1) % files.length
      : (currentIdx - 1 + files.length) % files.length
  return files[nextIdx] ?? null
}

export interface TabDisambiguationItem {
  id: string
  kind: 'hub' | 'files' | 'vcs' | 'diff-hub' | 'terminal' | 'plugins' | 'activity' | 'preview' | 'diff'
  title: string
  relPath?: string
  worktreePath?: string | null
}

export interface DisambiguatedTabLabel {
  displayTitle: string
  disambiguator?: string
}

/**
 * Appends the shortest unique trailing parent-directory suffix for tabs that share
 * the same visible title (e.g. `src/a/index.ts` and `src/b/index.ts` -> `a` / `b`).
 */
export function disambiguateTabLabels(
  tabs: readonly TabDisambiguationItem[]
): Record<string, DisambiguatedTabLabel> {
  const result: Record<string, DisambiguatedTabLabel> = {}
  const groups = new Map<string, TabDisambiguationItem[]>()

  for (const tab of tabs) {
    result[tab.id] = { displayTitle: tab.title }
    if (!tab.relPath || tab.id.startsWith('builtin:')) continue
    const groupKey = `${tab.kind}::${tab.title}`
    const list = groups.get(groupKey)
    if (list) {
      list.push(tab)
    } else {
      groups.set(groupKey, [tab])
    }
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue

    const parentSegmentsById = new Map<string, string[]>()
    let maxDepth = 0
    for (const tab of group) {
      const normalized = (tab.relPath ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      const parts = normalized.split('/').filter(Boolean)
      const parents = parts.length > 1 ? parts.slice(0, -1) : []
      parentSegmentsById.set(tab.id, parents)
      if (parents.length > maxDepth) maxDepth = parents.length
    }

    const suffixFor = (parents: string[], depth: number): string => {
      if (parents.length === 0) return '.'
      return parents.slice(Math.max(0, parents.length - depth)).join('/')
    }

    // Resolve minimum distinguishing depth per tab while keeping siblings concise
    const assignedDepth = new Map<string, number>()
    for (const tab of group) {
      assignedDepth.set(tab.id, 1)
    }

    for (let depth = 1; depth <= Math.max(1, maxDepth); depth++) {
      const counts = new Map<string, string[]>()
      for (const tab of group) {
        const curDepth = assignedDepth.get(tab.id) ?? 1
        const label = suffixFor(parentSegmentsById.get(tab.id) ?? [], curDepth)
        const ids = counts.get(label)
        if (ids) {
          ids.push(tab.id)
        } else {
          counts.set(label, [tab.id])
        }
      }

      let hasCollision = false
      for (const ids of counts.values()) {
        if (ids.length <= 1) continue
        for (const id of ids) {
          const parents = parentSegmentsById.get(id) ?? []
          const curDepth = assignedDepth.get(id) ?? 1
          if (curDepth < parents.length) {
            assignedDepth.set(id, curDepth + 1)
            hasCollision = true
          }
        }
      }
      if (!hasCollision) break
    }

    for (const tab of group) {
      const parents = parentSegmentsById.get(tab.id) ?? []
      const depth = assignedDepth.get(tab.id) ?? 1
      const disambiguator = suffixFor(parents, depth)
      result[tab.id] = {
        displayTitle: tab.title,
        disambiguator
      }
    }

    // If multiple tabs in this group still share the exact same disambiguator (e.g. same relPath across worktrees),
    // append the worktree label so users can distinguish main repo vs linked worktrees at a glance.
    const byDisambig = new Map<string, TabDisambiguationItem[]>()
    for (const tab of group) {
      const d = result[tab.id]?.disambiguator ?? ''
      const list = byDisambig.get(d)
      if (list) list.push(tab)
      else byDisambig.set(d, [tab])
    }
    for (const collided of byDisambig.values()) {
      if (collided.length <= 1) continue
      const hasWorktreeDiff = collided.some((t) => Boolean(t.worktreePath?.trim()))
      if (!hasWorktreeDiff) continue
      for (const tab of collided) {
        const wtRaw = tab.worktreePath?.trim()
        const wtLabel = wtRaw
          ? wtRaw.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || wtRaw
          : '主仓库'
        const base = result[tab.id]?.disambiguator
        result[tab.id] = {
          displayTitle: tab.title,
          disambiguator: base && base !== '.' ? `${wtLabel} · ${base}` : wtLabel
        }
      }
    }
  }

  return result
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export interface PersistedWorkbenchTabMeta {
  id: string
  kind: 'hub' | 'files' | 'vcs' | 'diff-hub' | 'terminal' | 'plugins' | 'activity' | 'preview' | 'diff'
  title: string
  relPath?: string
  isExternal?: boolean
  worktreePath?: string | null
  startLine?: number
  endLine?: number
  baselineSource?: DiffBaselineSource
  baselineSessionId?: string | null
  commitRev?: string
  commitStatus?: VcsFileDiff['status']
}

export interface PersistedTabScrollMeta {
  scrollTop: number
  scrollLeft: number
  updatedAt: number
}

export interface PersistedProjectWorkbenchMeta {
  tabs: PersistedWorkbenchTabMeta[]
  activeTabId: string
  expandedDirs: Record<string, boolean>
  tabScrollById: Record<string, PersistedTabScrollMeta>
  updatedAt: number
}

export interface WorkbenchEditorPrefs {
  editorLineWrap: boolean
  diffCollapseUnchanged: boolean
}

export const WORKBENCH_PERSIST_STORAGE_KEY = 'patchbay.workbench.meta.v1'
export const WORKBENCH_PREFS_STORAGE_KEY = 'patchbay.workbench.editorPrefs.v1'
export const MAX_PERSISTED_WORKBENCH_PROJECTS = 50
export const MAX_PERSISTED_CLOSABLE_TABS = 30
export const MAX_PERSISTED_EXPANDED_DIRS = 120
export const MAX_PERSISTED_SCROLL_ENTRIES = 50

const VALID_TAB_KINDS = new Set([
  'hub',
  'files',
  'vcs',
  'diff-hub',
  'terminal',
  'plugins',
  'preview',
  'diff'
])

/**
 * Extracts strictly lightweight per-project metadata (no file content / diff text)
 * bounded to safe entry counts for localStorage persistence.
 */
export function serializeProjectWorkbenchMeta(input: {
  tabs: readonly PersistedWorkbenchTabMeta[]
  activeTabId: string
  expandedDirs: Readonly<Record<string, boolean>>
  tabScrollById: Readonly<Record<string, PersistedTabScrollMeta>>
  now?: number
}): PersistedProjectWorkbenchMeta {
  const builtins: PersistedWorkbenchTabMeta[] = []
  const closables: PersistedWorkbenchTabMeta[] = []

  for (const tab of input.tabs) {
    if (!tab || typeof tab.id !== 'string' || !VALID_TAB_KINDS.has(tab.kind)) continue
    const clean: PersistedWorkbenchTabMeta = {
      id: tab.id,
      kind: tab.kind,
      title: tab.title,
      ...(tab.relPath ? { relPath: tab.relPath } : {}),
      ...(tab.isExternal ? { isExternal: true } : {}),
      ...(tab.worktreePath !== undefined ? { worktreePath: tab.worktreePath } : {}),
      ...(tab.startLine !== undefined ? { startLine: tab.startLine } : {}),
      ...(tab.endLine !== undefined ? { endLine: tab.endLine } : {}),
      ...(tab.baselineSource ? { baselineSource: tab.baselineSource } : {}),
      ...(tab.baselineSessionId !== undefined ? { baselineSessionId: tab.baselineSessionId } : {}),
      ...(tab.commitRev ? { commitRev: tab.commitRev } : {}),
      ...(tab.commitStatus ? { commitStatus: tab.commitStatus } : {})
    }
    if (tab.id.startsWith('builtin:')) {
      builtins.push(clean)
    } else {
      closables.push(clean)
    }
  }

  const trimmedClosables =
    closables.length > MAX_PERSISTED_CLOSABLE_TABS
      ? closables.slice(-MAX_PERSISTED_CLOSABLE_TABS)
      : closables
  const keptTabs = [...builtins, ...trimmedClosables]
  const keptIds = new Set(keptTabs.map((t) => t.id))

  const expandedDirs: Record<string, boolean> = {}
  let dirCount = 0
  for (const [dir, expanded] of Object.entries(input.expandedDirs)) {
    if (!expanded || !dir) continue
    if (dirCount >= MAX_PERSISTED_EXPANDED_DIRS) break
    expandedDirs[dir] = true
    dirCount++
  }

  const scrollEntries = Object.entries(input.tabScrollById)
    .filter(([tabId, snap]) => keptIds.has(tabId) && snap && Number.isFinite(snap.scrollTop))
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, MAX_PERSISTED_SCROLL_ENTRIES)

  const tabScrollById: Record<string, PersistedTabScrollMeta> = {}
  for (const [tabId, snap] of scrollEntries) {
    tabScrollById[tabId] = {
      scrollTop: Math.max(0, Number(snap.scrollTop) || 0),
      scrollLeft: Math.max(0, Number(snap.scrollLeft) || 0),
      updatedAt: Number.isFinite(snap.updatedAt) ? snap.updatedAt : Date.now()
    }
  }

  const activeTabId = keptIds.has(input.activeTabId)
    ? input.activeTabId
    : input.activeTabId === 'builtin:activity' && keptIds.has('builtin:hub')
      ? 'builtin:hub'
      : 'builtin:files'

  return {
    tabs: keptTabs,
    activeTabId,
    expandedDirs,
    tabScrollById,
    updatedAt: input.now ?? Date.now()
  }
}

export function prunePersistedWorkbenchMap(
  map: Readonly<Record<string, PersistedProjectWorkbenchMeta>>,
  maxProjects = MAX_PERSISTED_WORKBENCH_PROJECTS
): Record<string, PersistedProjectWorkbenchMeta> {
  const safeMax = Math.max(1, Math.floor(maxProjects))
  const entries = Object.entries(map).sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
  const next: Record<string, PersistedProjectWorkbenchMeta> = {}
  for (const [projectId, meta] of entries.slice(0, safeMax)) {
    if (meta && Array.isArray(meta.tabs)) {
      next[projectId] = meta
    }
  }
  return next
}

function readPersistedWorkbenchMap(
  storage: StorageLike | null | undefined
): Record<string, PersistedProjectWorkbenchMeta> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(WORKBENCH_PERSIST_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, PersistedProjectWorkbenchMeta>
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed
  } catch {
    return {}
  }
}

export function loadPersistedWorkbenchMeta(
  storage: StorageLike | null | undefined,
  projectId: string
): PersistedProjectWorkbenchMeta | null {
  if (!storage || !projectId) return null
  const map = readPersistedWorkbenchMap(storage)
  const entry = map[projectId]
  if (!entry || !Array.isArray(entry.tabs)) return null
  return serializeProjectWorkbenchMeta({
    tabs: entry.tabs,
    activeTabId: entry.activeTabId,
    expandedDirs: entry.expandedDirs ?? {},
    tabScrollById: entry.tabScrollById ?? {},
    now: entry.updatedAt
  })
}

export function savePersistedWorkbenchMeta(
  storage: StorageLike | null | undefined,
  projectId: string,
  meta: PersistedProjectWorkbenchMeta,
  maxProjects = MAX_PERSISTED_WORKBENCH_PROJECTS
): void {
  if (!storage || !projectId) return
  try {
    const existing = readPersistedWorkbenchMap(storage)
    const next = prunePersistedWorkbenchMap({ ...existing, [projectId]: meta }, maxProjects)
    storage.setItem(WORKBENCH_PERSIST_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function loadWorkbenchEditorPrefs(
  storage: StorageLike | null | undefined
): WorkbenchEditorPrefs {
  const defaults: WorkbenchEditorPrefs = {
    editorLineWrap: false,
    diffCollapseUnchanged: false
  }
  if (!storage) return defaults
  try {
    const raw = storage.getItem(WORKBENCH_PREFS_STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<WorkbenchEditorPrefs>
    return {
      editorLineWrap: Boolean(parsed?.editorLineWrap),
      diffCollapseUnchanged: Boolean(parsed?.diffCollapseUnchanged)
    }
  } catch {
    return defaults
  }
}

export function saveWorkbenchEditorPrefs(
  storage: StorageLike | null | undefined,
  prefs: WorkbenchEditorPrefs
): void {
  if (!storage) return
  try {
    storage.setItem(WORKBENCH_PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Builds the ConfirmDialog options for "全部回撤" in CodeMirrorDiffView.
 * Upgrades to a high-risk external-edit conflict warning when `externalConflict` is true.
 */
export function buildDiffRevertAllConfirmOptions(
  relPath: string,
  externalConflict: boolean,
  baselineSource: DiffBaselineSource = 'session'
): ConfirmActionOptions {
  if (baselineSource === 'vcs') {
    return {
      title: '确认全部回撤至 VCS HEAD/BASE（安全护栏）',
      message: `即将把 ${relPath} 全部回撤到 VCS HEAD/BASE。回撤前会自动将当前磁盘版本备份至私有 trash/ 目录，随后可点击 Undo 一键恢复。`,
      details: [relPath],
      confirmLabel: '确认全部回撤',
      cancelLabel: '取消',
      tone: 'danger'
    }
  }

  if (externalConflict) {
    return {
      title: '高危警告：外部手改冲突 — 确认全部回撤',
      message:
        '检测到磁盘文件在基线外被外部编辑器/用户修改，全部回撤将覆盖这些外部改动；系统会先将当前磁盘备份至私有 trash/ 以支持 Undo，但更建议先刷新磁盘视图或逐 Hunk 回撤。',
      details: [
        relPath,
        '更安全的做法：先点击「刷新磁盘视图」确认差异，或点击「采纳当前磁盘为新基线」保留外部修改。'
      ],
      confirmLabel: '仍要覆盖并全部回撤',
      cancelLabel: '取消',
      tone: 'danger'
    }
  }

  return {
    title: '确认全部回撤（安全护栏）',
    message: `即将把 ${relPath} 全部回撤到 Session Baseline。回撤前会自动将当前磁盘版本备份至私有 trash/ 目录，随后可点击 Undo 一键恢复。`,
    details: [relPath],
    confirmLabel: '确认全部回撤',
    cancelLabel: '取消',
    tone: 'danger'
  }
}

/**
 * Builds the ConfirmDialog options for "采纳当前磁盘为新基线" in the external conflict banner.
 */
export function buildAdoptDiskAsBaselineConfirmOptions(relPath: string): ConfirmActionOptions {
  return {
    title: '采纳当前磁盘为新基线',
    message: `即将把 ${relPath} 当前磁盘内容（含外部编辑器/用户手动修改）确认为新的 Session Baseline，并消除外部冲突告警。不会改写磁盘文件，且仍可通过 Undo 撤销基线更新。`,
    details: [relPath],
    confirmLabel: '采纳为新基线',
    cancelLabel: '取消',
    tone: 'primary'
  }
}

/**
 * Determines whether the "采纳当前磁盘为新基线" action should be shown in the external conflict banner.
 */
export function canShowAdoptDiskBaselineAction(input: {
  externalConflict: boolean
  canMutateSession: boolean
  allowRevert: boolean
  hasAcceptAll: boolean
}): boolean {
  return Boolean(
    input.externalConflict && input.canMutateSession && input.allowRevert && input.hasAcceptAll
  )
}

export interface DiffUndoShortcutInput {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
  defaultPrevented?: boolean
  canMutateSession: boolean
  canUndo: boolean
  hasUndoHandler: boolean
  busy: boolean
  hasBlockingModal: boolean
  diffRootVisible: boolean
  targetEditable: boolean
  targetInTerminal: boolean
  targetInDiffOrWorkbench: boolean
  targetIsFallbackBody: boolean
  /** True when the keyboard event target resides inside an active Quick Edit pane or toolbar. */
  targetInQuickEdit?: boolean
  /** True when an active Quick Edit preview pane is currently mounted in the DOM. */
  hasActiveQuickEdit?: boolean
}

/**
 * Decides whether a Ctrl/Cmd+Z keydown event should invoke Session Diff Undo.
 * Allows Undo when focus is inside the visible Diff/RightWorkbench area or fell back
 * to document.body after a review button unmounted/disabled or a confirm dialog closed,
 * while never intercepting inputs, textareas, contentEditable editors, Quick Edit panes/toolbars,
 * terminals, or modals.
 */
export function shouldTriggerDiffUndoShortcut(input: DiffUndoShortcutInput): boolean {
  if (input.isComposing || input.keyCode === 229) return false
  if (input.repeat || input.defaultPrevented) return false
  if (!(input.ctrlKey || input.metaKey) || input.altKey || input.shiftKey) return false
  if (input.key.toLowerCase() !== 'z') return false
  if (
    !input.canMutateSession ||
    !input.canUndo ||
    !input.hasUndoHandler ||
    input.busy ||
    input.hasBlockingModal ||
    !input.diffRootVisible
  ) {
    return false
  }
  if (
    input.targetEditable ||
    input.targetInTerminal ||
    input.targetInQuickEdit ||
    input.hasActiveQuickEdit
  ) {
    return false
  }
  return input.targetInDiffOrWorkbench || input.targetIsFallbackBody
}

export const CSV_PREVIEW_MAX_ROWS = 500
export const WORKBENCH_MARKDOWN_VIEW_MODE_STORAGE_KEY = 'patchbay.workbench.markdownViewMode.v1'

export type MarkdownPreviewViewMode = 'rendered' | 'source'
export type CsvPreviewViewMode = 'table' | 'source'

export function isCsvPreviewFile(relPath: string | null | undefined): boolean {
  if (!relPath) return false
  return /\.csv$/i.test(relPath.trim())
}

export function isMarkdownPreviewFile(relPath: string | null | undefined): boolean {
  if (!relPath) return false
  return /\.(?:md|mdx|markdown)$/i.test(relPath.trim())
}

export function loadMarkdownPreviewViewMode(
  storage?: StorageLike | null
): MarkdownPreviewViewMode {
  if (!storage) return 'rendered'
  try {
    const raw = storage.getItem(WORKBENCH_MARKDOWN_VIEW_MODE_STORAGE_KEY)
    return raw === 'source' ? 'source' : 'rendered'
  } catch {
    return 'rendered'
  }
}

export function saveMarkdownPreviewViewMode(
  storage: StorageLike | null | undefined,
  mode: MarkdownPreviewViewMode
): void {
  if (!storage) return
  try {
    storage.setItem(WORKBENCH_MARKDOWN_VIEW_MODE_STORAGE_KEY, mode === 'source' ? 'source' : 'rendered')
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export interface CsvPreviewResult {
  headers: string[]
  rows: string[][]
  columnCount: number
  totalDataRows: number
  page: number
  pageSize: number
  totalPages: number
  truncated: boolean
  omittedRowCount: number
}

function parseCsvPageInternal(
  text: string,
  pageSize: number,
  page: number
): { headers: string[]; rows: string[][]; totalDataRows: number } {
  const headers: string[] = []
  const rows: string[][] = []
  const len = text.length
  if (len === 0) {
    return { headers, rows, totalDataRows: 0 }
  }

  const pageStart = (page - 1) * pageSize
  const pageEnd = pageStart + pageSize

  let recordIndex = 0
  let inQuotes = false
  let atFieldStart = true
  let recordStarted = false
  let recordHasQuotes = false
  let currentRow: string[] | null = []
  let currentField = ''

  const shouldCaptureRecord = (recIdx: number): boolean => {
    if (recIdx === 0) return true
    const dataIdx = recIdx - 1
    return dataIdx >= pageStart && dataIdx < pageEnd
  }

  let capturing = shouldCaptureRecord(0)

  const finishField = () => {
    if (capturing && currentRow) {
      currentRow.push(currentField)
    }
    currentField = ''
    atFieldStart = true
  }

  const finishRecord = () => {
    finishField()
    const isSpuriousBlankLine =
      !recordHasQuotes &&
      capturing &&
      currentRow !== null &&
      currentRow.length === 1 &&
      currentRow[0] === ''
    if (!isSpuriousBlankLine) {
      if (recordIndex === 0) {
        if (currentRow) headers.push(...currentRow)
      } else if (capturing && currentRow) {
        rows.push(currentRow)
      }
      recordIndex += 1
    }
    capturing = shouldCaptureRecord(recordIndex)
    currentRow = capturing ? [] : null
    currentField = ''
    atFieldStart = true
    recordStarted = false
    recordHasQuotes = false
  }

  for (let i = 0; i < len; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          if (capturing) currentField += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else if (capturing) {
        currentField += ch
      }
      continue
    }

    if (atFieldStart && ch === '"') {
      inQuotes = true
      atFieldStart = false
      recordStarted = true
      recordHasQuotes = true
      continue
    }

    if (ch === ',') {
      recordStarted = true
      finishField()
      continue
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < len && text[i + 1] === '\n') {
        i += 1
      }
      if (recordStarted || recordIndex === 0) {
        finishRecord()
      }
      continue
    }

    recordStarted = true
    atFieldStart = false
    if (capturing) {
      currentField += ch
    }
  }

  if (recordStarted || inQuotes) {
    finishRecord()
  }

  const totalDataRows = Math.max(0, recordIndex - 1)
  return { headers, rows, totalDataRows }
}

/**
 * Zero-dependency RFC4180 CSV parser for read-only table preview with bounded per-page rows
 * (default 500 data rows) so large CSV files never stall the renderer DOM.
 */
export function parseCsvPreview(
  rawContent: string,
  opts?: { maxRows?: number; page?: number }
): CsvPreviewResult {
  const pageSize = Math.max(1, Math.floor(opts?.maxRows ?? CSV_PREVIEW_MAX_ROWS))
  const requestedPage = Math.max(1, Math.floor(opts?.page ?? 1))
  const cleaned = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent

  let parsed = parseCsvPageInternal(cleaned, pageSize, requestedPage)
  const totalPages = Math.max(1, Math.ceil(parsed.totalDataRows / pageSize))
  let effectivePage = Math.min(requestedPage, totalPages)

  if (effectivePage !== requestedPage && parsed.totalDataRows > 0) {
    parsed = parseCsvPageInternal(cleaned, pageSize, effectivePage)
  } else if (parsed.totalDataRows === 0) {
    effectivePage = 1
  }

  let columnCount = parsed.headers.length
  for (const row of parsed.rows) {
    if (row.length > columnCount) columnCount = row.length
  }

  return {
    headers: parsed.headers,
    rows: parsed.rows,
    columnCount,
    totalDataRows: parsed.totalDataRows,
    page: effectivePage,
    pageSize,
    totalPages,
    truncated: parsed.totalDataRows > pageSize,
    omittedRowCount: Math.max(0, parsed.totalDataRows - parsed.rows.length)
  }
}

/**
 * Resolves a platform-consistent absolute file path for a workbench tab or file entry.
 * Prefers an explicit `absPath` when available; handles workspace-external paths directly;
 * otherwise joins `projectRootPath` and `relPath` using the root path's native separator.
 */
export function resolveWorkbenchAbsolutePath(
  projectRootPath: string | null | undefined,
  relPath: string | null | undefined,
  opts?: { absPath?: string | null; isExternal?: boolean }
): string | null {
  const explicitAbs = opts?.absPath?.trim()
  if (explicitAbs) return explicitAbs

  const rawRel = (relPath ?? '').trim()
  if (!rawRel) return null

  const root = (projectRootPath ?? '').trim()

  // Already an absolute Windows drive path (e.g. C:/foo or C:\foo)
  if (/^[a-zA-Z]:[\\/]/.test(rawRel)) {
    return rawRel.replace(/\//g, '\\')
  }
  // Already a UNC path
  if (/^(?:\\\\|\/\/)/.test(rawRel)) {
    return rawRel
  }
  // Treat leading "/" as a POSIX absolute path only for external files or when no project root is provided
  if (rawRel.startsWith('/') && (opts?.isExternal || !root)) {
    return rawRel.replace(/\\/g, '/')
  }
  if (opts?.isExternal) {
    return rawRel
  }

  if (!root) return null

  const isUncRoot = /^(?:\\\\|\/\/)/.test(root)
  const useBackslash = isUncRoot
    ? root.startsWith('\\\\')
    : root.includes('\\') || /^[a-zA-Z]:/.test(root)
  const sep = useBackslash ? '\\' : '/'
  let normalizedRoot: string
  if (isUncRoot) {
    const uncPrefix = sep + sep
    const rest = root
      .replace(/^(?:\\\\|\/\/)+/, '')
      .replace(/[\\/]+/g, sep)
      .replace(useBackslash ? /\\+$/ : /\/+$/, '')
    normalizedRoot = rest ? `${uncPrefix}${rest}` : uncPrefix
  } else {
    normalizedRoot = root.replace(/[\\/]+/g, sep)
    if (useBackslash) {
      normalizedRoot = normalizedRoot.replace(/\\+$/, '')
      if (/^[a-zA-Z]:$/.test(normalizedRoot)) {
        normalizedRoot += '\\'
      }
    } else {
      normalizedRoot = normalizedRoot.replace(/\/+$/, '') || '/'
    }
  }

  const normalizedRel = rawRel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
  if (!normalizedRel) return normalizedRoot
  return normalizedRoot.endsWith(sep)
    ? `${normalizedRoot}${normalizedRel}`
    : `${normalizedRoot}${sep}${normalizedRel}`
}
