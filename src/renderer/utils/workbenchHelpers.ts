import type { FileTreeEntry, VcsFileStatus } from '@shared/types'

export type FileIconTone =
  | 'ts'
  | 'js'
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

export function formatByteSize(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return '未知大小'
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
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
