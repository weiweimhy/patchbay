import type {
  VcsCommit,
  VcsDiscardResult,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind
} from '@shared/types'
import { normalizeWorktreePathForCompare } from './worktreeHelpers'

export type VcsStatusGroupKey = 'staged' | 'unstaged' | 'untracked'

export interface VcsStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export type VcsStatusDisplayRow =
  | {
      kind: 'header'
      key: string
      group: VcsStatusGroupKey
      label: string
      count: number
    }
  | {
      kind: 'item'
      key: string
      group: VcsStatusGroupKey | 'all'
      item: VcsFileStatus
    }

export interface VcsStatusBadgeInfo {
  code: string
  label: string
}

const VCS_STATUS_BADGE_MAP: Record<VcsFileStatus['status'], VcsStatusBadgeInfo> = {
  modified: { code: 'M', label: '已修改 (Modified)' },
  added: { code: 'A', label: '新增文件 (Added)' },
  deleted: { code: 'D', label: '已删除 (Deleted)' },
  renamed: { code: 'R', label: '已重命名 (Renamed)' },
  conflicted: { code: 'C', label: '合并冲突 (Conflicted)' },
  untracked: { code: '?', label: '未跟踪文件 (Untracked)' }
}

export function getVcsStatusBadge(status: VcsFileStatus['status']): VcsStatusBadgeInfo {
  return VCS_STATUS_BADGE_MAP[status] ?? { code: '?', label: status }
}

export function formatVcsDisplayPath(item: Pick<VcsFileStatus, 'relPath' | 'origPath'>): string {
  return item.origPath ? `${item.origPath} → ${item.relPath}` : item.relPath
}

export function classifyGitStatusGroup(item: VcsFileStatus): VcsStatusGroupKey {
  if (item.status === 'untracked') return 'untracked'
  if (item.staged) return 'staged'
  return 'unstaged'
}

const GIT_GROUP_ORDER: Array<{ group: VcsStatusGroupKey; label: string }> = [
  { group: 'staged', label: '已暂存 (Staged)' },
  { group: 'unstaged', label: '未暂存 (Unstaged)' },
  { group: 'untracked', label: '未跟踪 (Untracked)' }
]

export const VCS_CHANGE_LIST_PAGE_SIZE = 200

export interface PaginatedChangeSlice<T> {
  visibleItems: T[]
  totalCount: number
  visibleCount: number
  remainingCount: number
  hasMore: boolean
  nextBatchCount: number
  pageSize: number
}

/**
 * Slices an already-filtered change list by a bounded visible limit (default 200 items)
 * to protect rendering responsiveness in large repositories.
 */
export function paginateChangeItems<T>(
  items: readonly T[],
  visibleLimit: number = VCS_CHANGE_LIST_PAGE_SIZE,
  pageSize: number = VCS_CHANGE_LIST_PAGE_SIZE
): PaginatedChangeSlice<T> {
  const safePageSize = Math.max(1, Math.floor(pageSize))
  const safeLimit = Number.isFinite(visibleLimit)
    ? Math.max(safePageSize, Math.floor(visibleLimit))
    : items.length
  const totalCount = items.length
  const visibleCount = Math.min(totalCount, safeLimit)
  const remainingCount = Math.max(0, totalCount - visibleCount)
  return {
    visibleItems: visibleCount >= totalCount ? [...items] : items.slice(0, visibleCount),
    totalCount,
    visibleCount,
    remainingCount,
    hasMore: remainingCount > 0,
    nextBatchCount: Math.min(safePageSize, remainingCount),
    pageSize: safePageSize
  }
}

export function stepChangeListLimit(
  currentLimit: number,
  totalCount: number,
  pageSize: number = VCS_CHANGE_LIST_PAGE_SIZE
): number {
  const safePageSize = Math.max(1, Math.floor(pageSize))
  const base = Number.isFinite(currentLimit) ? Math.max(safePageSize, Math.floor(currentLimit)) : safePageSize
  const next = base + safePageSize
  return totalCount > 0 ? Math.min(totalCount, next) : safePageSize
}

export interface FilterVcsStatusOptions {
  query?: string
  predicate?: (item: VcsFileStatus) => boolean
}

export function filterVcsStatusItems(
  items: readonly VcsFileStatus[],
  filterOrOpts: string | FilterVcsStatusOptions = ''
): VcsFileStatus[] {
  const opts: FilterVcsStatusOptions =
    typeof filterOrOpts === 'string' ? { query: filterOrOpts } : filterOrOpts
  const q = (opts.query ?? '').trim().toLowerCase()
  const pred = opts.predicate
  if (!q && !pred) return [...items]
  return items.filter((item) => {
    if (pred && !pred(item)) return false
    if (!q) return true
    return (
      item.relPath.toLowerCase().includes(q) ||
      (item.origPath ? item.origPath.toLowerCase().includes(q) : false)
    )
  })
}

export interface PaginatedVcsStatusResult {
  rows: VcsStatusDisplayRow[]
  visibleItems: VcsFileStatus[]
  totalFilteredCount: number
  visibleCount: number
  remainingCount: number
  hasMore: boolean
  nextBatchCount: number
  pageSize: number
}

/**
 * Always filters across the FULL VCS status list first (and preserves Git group order),
 * then paginates to `visibleLimit` items (default 200) before emitting display rows.
 */
export function buildPaginatedVcsStatusRows(
  items: readonly VcsFileStatus[],
  vcsKind: VcsKind,
  filterOrOpts: string | FilterVcsStatusOptions = '',
  visibleLimit: number = VCS_CHANGE_LIST_PAGE_SIZE,
  pageSize: number = VCS_CHANGE_LIST_PAGE_SIZE
): PaginatedVcsStatusResult {
  const filtered = filterVcsStatusItems(items, filterOrOpts)
  if (filtered.length === 0) {
    const safePageSize = Math.max(1, Math.floor(pageSize))
    return {
      rows: [],
      visibleItems: [],
      totalFilteredCount: 0,
      visibleCount: 0,
      remainingCount: 0,
      hasMore: false,
      nextBatchCount: 0,
      pageSize: safePageSize
    }
  }

  let ordered: VcsFileStatus[]
  if (vcsKind === 'git') {
    const staged: VcsFileStatus[] = []
    const unstaged: VcsFileStatus[] = []
    const untracked: VcsFileStatus[] = []
    for (const item of filtered) {
      const group = classifyGitStatusGroup(item)
      if (group === 'staged') staged.push(item)
      else if (group === 'unstaged') unstaged.push(item)
      else untracked.push(item)
    }
    ordered = [...staged, ...unstaged, ...untracked]
  } else {
    ordered = filtered
  }

  const page = paginateChangeItems(ordered, visibleLimit, pageSize)
  const rows = buildVcsStatusRows(page.visibleItems, vcsKind, '')
  return {
    rows,
    visibleItems: page.visibleItems,
    totalFilteredCount: page.totalCount,
    visibleCount: page.visibleCount,
    remainingCount: page.remainingCount,
    hasMore: page.hasMore,
    nextBatchCount: page.nextBatchCount,
    pageSize: page.pageSize
  }
}

export function buildExpandAllChangesConfirmCopy(
  remainingCount: number,
  totalCount: number
): {
  title: string
  message: string
  confirmLabel: string
  cancelLabel: string
} {
  return {
    title: '确认展开全部变更文件',
    message: `当前共有 ${totalCount} 个变更文件（还有 ${remainingCount} 项未展开）。一次性展开全部可能增加大仓库列表交互开销，确认继续吗？`,
    confirmLabel: `展开全部 (${totalCount})`,
    cancelLabel: '取消'
  }
}

/**
 * Builds virtualizable display rows for VCS status items.
 * - Filters by `filterQuery` (case-insensitive substring across `relPath` and `origPath`).
 * - In Git mode, groups items into Staged / Unstaged / Untracked with section headers.
 * - In SVN (or other) mode, keeps a clean flat list.
 */
export function buildVcsStatusRows(
  items: VcsFileStatus[],
  vcsKind: VcsKind,
  filterQuery = ''
): VcsStatusDisplayRow[] {
  const filtered = filterVcsStatusItems(items, filterQuery)

  if (filtered.length === 0) return []

  if (vcsKind !== 'git') {
    return filtered.map((item) => ({
      kind: 'item',
      key: `item:all:${item.relPath}`,
      group: 'all',
      item
    }))
  }

  const buckets: Record<VcsStatusGroupKey, VcsFileStatus[]> = {
    staged: [],
    unstaged: [],
    untracked: []
  }
  for (const item of filtered) {
    buckets[classifyGitStatusGroup(item)].push(item)
  }

  const rows: VcsStatusDisplayRow[] = []
  for (const { group, label } of GIT_GROUP_ORDER) {
    const groupItems = buckets[group]
    if (groupItems.length === 0) continue
    rows.push({
      kind: 'header',
      key: `header:${group}`,
      group,
      label,
      count: groupItems.length
    })
    for (const item of groupItems) {
      rows.push({
        kind: 'item',
        key: `item:${group}:${item.relPath}`,
        group,
        item
      })
    }
  }

  return rows
}

export function getVisibleVcsStatusItems(rows: readonly VcsStatusDisplayRow[]): VcsFileStatus[] {
  const result: VcsFileStatus[] = []
  for (const row of rows) {
    if (row.kind === 'item') {
      result.push(row.item)
    }
  }
  return result
}

export function getHiddenSelectedVcsPaths(
  selectedFiles: readonly string[],
  visiblePaths: readonly string[]
): string[] {
  if (selectedFiles.length === 0) return []
  const visibleSet = new Set(visiblePaths)
  return selectedFiles.filter((p) => !visibleSet.has(p))
}

export function toggleSelectVcsPaths(
  selectedFiles: readonly string[],
  targetPaths: readonly string[]
): string[] {
  if (targetPaths.length === 0) return [...selectedFiles]
  const selectedSet = new Set(selectedFiles)
  const allTargetsSelected = targetPaths.every((p) => selectedSet.has(p))
  if (allTargetsSelected) {
    const removeSet = new Set(targetPaths)
    return selectedFiles.filter((p) => !removeSet.has(p))
  }
  const next = [...selectedFiles]
  for (const p of targetPaths) {
    if (!selectedSet.has(p)) {
      selectedSet.add(p)
      next.push(p)
    }
  }
  return next
}

export function removeHiddenSelectedVcsPaths(
  selectedFiles: readonly string[],
  visiblePaths: readonly string[]
): string[] {
  const visibleSet = new Set(visiblePaths)
  return selectedFiles.filter((p) => visibleSet.has(p))
}

export function findUntrackedSelectedForSvn(
  selectedFiles: readonly string[],
  statusItems: readonly VcsFileStatus[],
  vcsKind: VcsKind
): VcsFileStatus[] {
  if (vcsKind !== 'svn' || selectedFiles.length === 0) return []
  const selectedSet = new Set(selectedFiles)
  return statusItems.filter((item) => item.status === 'untracked' && selectedSet.has(item.relPath))
}

export function normalizeVcsRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '')
}

const TEST_DIR_SEGMENTS = new Set([
  '__tests__',
  '__test__',
  'tests',
  'test',
  '__mocks__',
  'spec',
  'specs'
])

/**
 * Identifies common test/spec files across JS/TS, Go, Python, Rust, Ruby, C#, Java, Kotlin, Scala, Swift.
 * Uses segment-exact directory matching so production paths like `src/contest/app.ts` are never misclassified.
 */
export function isTestFilePath(relPath: string): boolean {
  const normalized = normalizeVcsRelPath(relPath)
  if (!normalized) return false
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0) return false
  const fileName = parts[parts.length - 1]!

  for (let i = 0; i < parts.length - 1; i++) {
    if (TEST_DIR_SEGMENTS.has(parts[i]!.toLowerCase())) {
      return true
    }
  }

  // *.test.*, *.spec.*
  if (/\.(?:test|spec)\.[^./]+$/i.test(fileName)) return true
  // *_test.go, *_test.py, *_test.rs, *_spec.rb, *_tests.cs, etc.
  if (/(?:_tests?|_specs?)\.[^./]+$/i.test(fileName)) return true
  // Python pytest prefix: test_*.py
  if (/^test_[^/]+\.py$/i.test(fileName)) return true
  // PascalCase *Test.cs / *Tests.cs / *Test.java / *Tests.java / *Test.kt / *Spec.scala / *Tests.swift
  if (/(?:Tests?|Spec)\.(?:cs|java|kt|kts|scala|swift)$/.test(fileName)) return true

  return false
}

export function filterOutTestFiles<T extends { relPath: string }>(
  items: readonly T[],
  hideTestFiles: boolean
): T[] {
  if (!hideTestFiles) return [...items]
  return items.filter((item) => !isTestFilePath(item.relPath))
}

export function countTestFiles<T extends { relPath: string }>(items: readonly T[]): number {
  let count = 0
  for (const item of items) {
    if (isTestFilePath(item.relPath)) count++
  }
  return count
}

/**
 * Strictly matches a commit diff entry by normalized relative path to avoid
 * opening a wrong same-basename file in another directory.
 */
export function findExactCommitDiffForPath(
  diffs: readonly VcsFileDiff[],
  relPath: string
): VcsFileDiff | undefined {
  const targetNorm = normalizeVcsRelPath(relPath)
  if (!targetNorm) return undefined
  return diffs.find((d) => normalizeVcsRelPath(d.relPath) === targetNorm)
}

export function isUncommittedBlameRev(rev: string): boolean {
  const trimmed = rev.trim()
  if (!trimmed || trimmed === '-') return true
  return /^0{7,}$/.test(trimmed)
}

/**
 * Returns a Chinese explanation if a VCS status entry cannot be safely discarded
 * (matching VcsService.safeRevertFiles guardrails), or `null` if safe to discard.
 */
export function getDiscardBlockReason(item: VcsFileStatus): string | null {
  if (item.discardBlocked) {
    return '安全护栏禁用 Discard：该条目为受保护状态或特殊文件类型，无法无损回撤'
  }
  if (item.status === 'conflicted') {
    return '冲突文件暂不支持自动 Discard，请先手动解决合并冲突'
  }
  if (item.origPath) {
    return '重命名文件暂不支持无损自动 Discard，请在终端手动还原'
  }
  return null
}

export interface DiscardTargetPartition {
  discardable: VcsFileStatus[]
  blocked: Array<{ item: VcsFileStatus; reason: string }>
}

export function partitionDiscardTargets(
  relPaths: string[],
  statusItems: VcsFileStatus[]
): DiscardTargetPartition {
  const byPath = new Map(statusItems.map((item) => [item.relPath, item]))
  const discardable: VcsFileStatus[] = []
  const blocked: Array<{ item: VcsFileStatus; reason: string }> = []

  for (const relPath of relPaths) {
    const item = byPath.get(relPath)
    if (!item) continue
    const reason = getDiscardBlockReason(item)
    if (reason) {
      blocked.push({ item, reason })
    } else {
      discardable.push(item)
    }
  }

  return { discardable, blocked }
}

export interface DiscardConfirmCopy {
  title: string
  message: string
  details: string[]
  confirmLabel: string
}

export function buildDiscardConfirmCopy(
  targets: VcsFileStatus[],
  vcsKind: VcsKind,
  skippedBlocked?: ReadonlyArray<{ item: VcsFileStatus; reason: string }>
): DiscardConfirmCopy {
  const untracked = targets.filter((t) => t.status === 'untracked')
  const tracked = targets.filter((t) => t.status !== 'untracked')
  const baseLabel = vcsKind === 'svn' ? 'SVN BASE' : 'Git HEAD'

  const parts: string[] = []
  if (tracked.length > 0) {
    parts.push(`${tracked.length} 个已跟踪改动将还原至 ${baseLabel} 版本`)
  }
  if (untracked.length > 0) {
    parts.push(`${untracked.length} 个未跟踪文件将从工作区移除并移入私有 trash/ 回收区`)
  }

  const summary = parts.length > 0 ? `${parts.join('；')}。` : `将回撤 ${targets.length} 个文件。`
  const skippedNotice =
    skippedBlocked && skippedBlocked.length > 0
      ? `已自动跳过 ${skippedBlocked.length} 个受保护项（仅回撤其余 ${targets.length} 个可安全项）。`
      : ''
  const details = targets.map((t) =>
    t.status === 'untracked'
      ? `[未跟踪 → 移入 trash/] ${t.relPath}`
      : `[${getVcsStatusBadge(t.status).code} → 还原至 ${baseLabel}] ${formatVcsDisplayPath(t)}`
  )
  if (skippedBlocked && skippedBlocked.length > 0) {
    for (const entry of skippedBlocked) {
      details.push(`[已跳过受保护项] ${formatVcsDisplayPath(entry.item)}（${entry.reason}）`)
    }
  }

  return {
    title: '高危操作二次确认 — 安全 Discard',
    message: `${summary}${skippedNotice}执行前所有文件都会先备份至 Patchbay 私有 trash/ 目录（绝不污染业务仓库），操作完成后随时可点击顶部持久 Undo 条还原。`,
    details,
    confirmLabel: `确认备份并 Discard (${targets.length})`
  }
}

export interface ScopedVcsDiscardBackup extends VcsDiscardResult {
  /** Normalized worktree root where this discard backup was created (`null` = main repo). */
  worktreePath?: string | null
}

export function isSameVcsWorktreeScope(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  return normalizeWorktreePathForCompare(a) === normalizeWorktreePathForCompare(b)
}

export function attachWorktreeScopeToBackups(
  backups: readonly VcsDiscardResult[],
  worktreePath: string | null | undefined
): ScopedVcsDiscardBackup[] {
  const scope = worktreePath?.trim() || null
  return backups.map((item) => ({ ...item, worktreePath: scope }))
}

export function buildBatchDiscardTitle(params: {
  canDiscardOrRevert: boolean
  discardReason: string | null
  selectedCount: number
  discardableCount: number
  blocked: ReadonlyArray<{ item: VcsFileStatus; reason: string }>
}): string {
  if (!params.canDiscardOrRevert) {
    return params.discardReason ?? '远端策略已禁用 Discard'
  }
  if (params.selectedCount === 0) {
    return '请先勾选需要安全 Discard 的文件'
  }
  if (params.discardableCount === 0 && params.blocked.length > 0) {
    const first = params.blocked[0]
    return `所选全部为受保护项（如 ${first.item.relPath}）：${first.reason}`
  }
  if (params.blocked.length > 0) {
    return `安全 Discard ${params.discardableCount} 个可回撤文件（将自动跳过 ${params.blocked.length} 个受保护项，先备份至私有 trash/）`
  }
  return `安全 Discard 所选 ${params.discardableCount} 个文件（先备份至私有 trash/）`
}

export function hasRestorableDiscardBackups<T extends VcsDiscardResult>(
  backups: readonly T[]
): boolean {
  return backups.some((b) => Boolean(b.trashPath))
}

export interface RunUndoDiscardBackupsResult<T extends VcsDiscardResult = VcsDiscardResult> {
  restoredCount: number
  remaining: T[]
  missingPaths: string[]
  errors: string[]
}

/**
 * Restores all backups that have a valid `trashPath`, skipping entries lacking a backup so a
 * single missing-trash entry can never deadlock restoration of remaining valid backups.
 * Only genuinely unrestored valid backups remain in `remaining` for retry.
 */
export async function runUndoDiscardBackups<T extends VcsDiscardResult>(
  backups: readonly T[],
  restoreOne: (relPath: string, trashPath: string, item: T) => Promise<void>,
  onUpdateRemaining?: (nextRemaining: T[]) => void
): Promise<RunUndoDiscardBackupsResult<T>> {
  const restorable: T[] = []
  const missingPaths: string[] = []
  for (const item of backups) {
    if (item.trashPath) {
      restorable.push(item)
    } else {
      missingPaths.push(item.relPath)
    }
  }

  let remaining = [...restorable]
  if (missingPaths.length > 0) {
    onUpdateRemaining?.([...remaining])
  }

  let restoredCount = 0
  const errors: string[] = []
  for (const item of restorable) {
    try {
      await restoreOne(item.relPath, item.trashPath!, item)
      restoredCount += 1
      remaining = remaining.filter((entry) => entry !== item)
      onUpdateRemaining?.([...remaining])
    } catch (err) {
      errors.push(`${item.relPath}：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (missingPaths.length > 0) {
    errors.push(`以下文件缺少备份，无法恢复：${missingPaths.join('、')}`)
  }

  return {
    restoredCount,
    remaining,
    missingPaths,
    errors
  }
}

export async function runScopedVcsDiscard(params: {
  projectId: string
  relPaths: string[]
  sessionId: string | null
  requestWorktreePath: string | null
  getCurrentWorktreePath: () => string | null
  revertFiles: (
    projectId: string,
    relPaths: string[],
    sessionId: string | null,
    worktreePath?: string
  ) => Promise<VcsDiscardResult[]>
  setLastDiscardBackups: (
    projectId: string,
    backups: ScopedVcsDiscardBackup[],
    expectedWorktreePath?: string | null
  ) => void
}): Promise<{ stale: boolean; backups: ScopedVcsDiscardBackup[] }> {
  const backups = params.requestWorktreePath
    ? await params.revertFiles(
        params.projectId,
        params.relPaths,
        params.sessionId,
        params.requestWorktreePath
      )
    : await params.revertFiles(params.projectId, params.relPaths, params.sessionId)
  const scoped = attachWorktreeScopeToBackups(backups, params.requestWorktreePath)
  if (!isSameVcsWorktreeScope(params.getCurrentWorktreePath(), params.requestWorktreePath)) {
    return { stale: true, backups: scoped }
  }
  params.setLastDiscardBackups(params.projectId, scoped, params.requestWorktreePath)
  return { stale: false, backups: scoped }
}

export async function loadScopedVcsCommitDiff(params: {
  projectId: string
  rev: string
  requestWorktreePath: string | null
  force?: boolean
  getCached: () => VcsFileDiff[] | undefined
  getCurrentWorktreePath: () => string | null
  isSeqCurrent: () => boolean
  fetchCommitDiff: (
    projectId: string,
    rev: string,
    worktreePath?: string
  ) => Promise<VcsFileDiff[]>
  cacheCommitDiff: (
    projectId: string,
    rev: string,
    diffs: VcsFileDiff[],
    expectedWorktreePath?: string | null
  ) => void
  touchCommitDiff: (
    projectId: string,
    rev: string,
    expectedWorktreePath?: string | null
  ) => void
}): Promise<{ stale: boolean; diffs: VcsFileDiff[] | null; fromCache: boolean }> {
  const cached = !params.force ? params.getCached() : undefined
  if (cached) {
    params.touchCommitDiff(params.projectId, params.rev, params.requestWorktreePath)
    return { stale: false, diffs: cached, fromCache: true }
  }
  const diffs = params.requestWorktreePath
    ? await params.fetchCommitDiff(params.projectId, params.rev, params.requestWorktreePath)
    : await params.fetchCommitDiff(params.projectId, params.rev)
  if (
    !params.isSeqCurrent() ||
    !isSameVcsWorktreeScope(params.getCurrentWorktreePath(), params.requestWorktreePath)
  ) {
    return { stale: true, diffs: null, fromCache: false }
  }
  params.cacheCommitDiff(params.projectId, params.rev, diffs, params.requestWorktreePath)
  return { stale: false, diffs, fromCache: false }
}

export function filterVcsCommits(commits: VcsCommit[], query: string): VcsCommit[] {
  const q = query.trim().toLowerCase()
  if (!q) return commits
  return commits.filter(
    (c) =>
      c.message.toLowerCase().includes(q) ||
      c.author.toLowerCase().includes(q) ||
      c.rev.toLowerCase().includes(q) ||
      c.shortRev.toLowerCase().includes(q)
  )
}

export function findMatchingCommitForBlame(
  commits: VcsCommit[],
  blameRev: string
): VcsCommit | null {
  const normalized = blameRev.trim().toLowerCase()
  if (!normalized) return null
  return (
    commits.find((c) => {
      const full = c.rev.toLowerCase()
      const short = c.shortRev.toLowerCase()
      return (
        full === normalized ||
        short === normalized ||
        full.startsWith(normalized) ||
        normalized.startsWith(short)
      )
    }) ?? null
  )
}

export function getCommitSubmitDisabledReason(params: {
  canCommitVcs: boolean
  commitVcsReason: string | null
  busy: boolean
  hasStatusItems: boolean
  selectedCount: number
  message: string
  vcsKind?: VcsKind
  selectedItems?: readonly VcsFileStatus[]
}): string | null {
  if (!params.canCommitVcs) {
    return params.commitVcsReason ?? '远端策略已禁用 VCS 提交'
  }
  if (params.busy) {
    return '正在执行 VCS 操作，请稍候...'
  }
  if (!params.hasStatusItems) {
    return '工作区暂无未提交改动'
  }
  const hasMessage = params.message.trim().length > 0
  if (params.selectedCount === 0 && !hasMessage) {
    return '请先勾选要提交的文件并输入 Commit Message'
  }
  if (params.selectedCount === 0) {
    return '请至少勾选 1 个改动文件后再提交'
  }
  if (params.vcsKind === 'svn' && params.selectedItems) {
    const untrackedCount = params.selectedItems.filter((item) => item.status === 'untracked').length
    if (untrackedCount > 0) {
      return `所选包含 ${untrackedCount} 个未跟踪文件（未纳入 SVN 版本控制，无法直接提交，请先取消勾选或通过 svn add 纳入版本控制）`
    }
  }
  if (!hasMessage) {
    return '请输入 Commit Message 后再提交'
  }
  return null
}

const BLAME_COMMIT_COLORS = [
  'var(--accent)',
  'var(--green)',
  'var(--amber)',
  'var(--purple)',
  'var(--tone-info-text)',
  'var(--red)'
] as const

export function getBlameCommitAccentColor(rev: string): string {
  let hash = 0
  for (let i = 0; i < rev.length; i++) {
    hash = (hash * 31 + rev.charCodeAt(i)) >>> 0
  }
  return BLAME_COMMIT_COLORS[hash % BLAME_COMMIT_COLORS.length]
}

export type TerminalKeyAction =
  | 'copy-selection'
  | 'consume-noop'
  | 'paste'
  | 'find'
  | 'font-zoom-in'
  | 'font-zoom-out'
  | 'font-reset'
  | 'passthrough'

/**
 * Determines how xterm should handle clipboard, search, and zoom shortcuts:
 * - Ctrl+C / Cmd+C copies selection when text is selected; sends SIGINT (\x03) when nothing is selected.
 * - Ctrl+Shift+C copies selection and NEVER falls through to SIGINT when nothing is selected.
 * - Ctrl+V / Cmd+V (and Ctrl+Shift+V) performs structured clipboard paste.
 * - Ctrl+F / Cmd+F opens lightweight terminal output search.
 * - Ctrl+0 / Ctrl+= / Ctrl+- resets or adjusts terminal font size.
 */
export function resolveTerminalKeyAction(input: {
  type: string
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  hasSelection: boolean
}): TerminalKeyAction {
  if (input.type !== 'keydown') return 'passthrough'
  if (input.altKey) return 'passthrough'
  const mod = input.ctrlKey || input.metaKey
  if (!mod) return 'passthrough'

  const lower = input.key.toLowerCase()
  if (lower === 'c') {
    if (input.hasSelection) {
      return 'copy-selection'
    }
    if (input.shiftKey) {
      return 'consume-noop'
    }
    return 'passthrough'
  }

  if (lower === 'v') {
    return 'paste'
  }

  if (lower === 'f' && !input.shiftKey) {
    return 'find'
  }

  if (input.key === '=' || input.key === '+') {
    return 'font-zoom-in'
  }

  if ((input.key === '-' || input.key === '_') && !input.shiftKey) {
    return 'font-zoom-out'
  }

  if (input.key === '0' && !input.shiftKey) {
    return 'font-reset'
  }

  return 'passthrough'
}

export const TERMINAL_FONT_SIZE_MIN = 10
export const TERMINAL_FONT_SIZE_MAX = 20
export const TERMINAL_FONT_SIZE_DEFAULT = 12.5
export const TERMINAL_FONT_SIZE_STORAGE_KEY = 'patchbay.terminal.fontSize.v1'

export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return TERMINAL_FONT_SIZE_DEFAULT
  const rounded = Math.round(size * 2) / 2
  return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, rounded))
}

export function loadPersistedTerminalFontSize(storage?: VcsStorageLike | null): number {
  if (!storage) return TERMINAL_FONT_SIZE_DEFAULT
  try {
    const raw = storage.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY)
    if (!raw) return TERMINAL_FONT_SIZE_DEFAULT
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return TERMINAL_FONT_SIZE_DEFAULT
    return clampTerminalFontSize(parsed)
  } catch {
    return TERMINAL_FONT_SIZE_DEFAULT
  }
}

export function savePersistedTerminalFontSize(
  storage: VcsStorageLike | null | undefined,
  size: number
): void {
  if (!storage) return
  try {
    storage.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, String(clampTerminalFontSize(size)))
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export interface TerminalBufferLineLike {
  translateToString(trimRight?: boolean): string
}

export interface TerminalBufferLike {
  length: number
  getLine(y: number): TerminalBufferLineLike | undefined
}

export interface TerminalSearchMatch {
  lineIndex: number
  startCol: number
  length: number
}

export const TERMINAL_SEARCH_MAX_MATCHES = 5000

/**
 * Pure zero-dependency substring search across xterm's `buffer.active` lines.
 */
export function searchTerminalBufferLines(
  buffer: TerminalBufferLike,
  query: string,
  opts?: { caseSensitive?: boolean; maxMatches?: number }
): TerminalSearchMatch[] {
  if (!query) return []
  const caseSensitive = Boolean(opts?.caseSensitive)
  const maxMatches = Math.max(1, Math.floor(opts?.maxMatches ?? TERMINAL_SEARCH_MAX_MATCHES))
  const needle = caseSensitive ? query : query.toLowerCase()
  const needleLen = query.length
  const matches: TerminalSearchMatch[] = []

  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    const rawText = line.translateToString(true)
    if (!rawText) continue
    const haystack = caseSensitive ? rawText : rawText.toLowerCase()
    let searchFrom = 0
    while (searchFrom <= haystack.length - needleLen) {
      const idx = haystack.indexOf(needle, searchFrom)
      if (idx === -1) break
      matches.push({ lineIndex: y, startCol: idx, length: needleLen })
      if (matches.length >= maxMatches) return matches
      searchFrom = idx + Math.max(1, needleLen)
    }
  }

  return matches
}

export function stepTerminalMatchIndex(
  currentIndex: number,
  total: number,
  direction: 'prev' | 'next'
): number {
  if (total <= 0) return -1
  if (currentIndex < 0 || currentIndex >= total) {
    return direction === 'prev' ? total - 1 : 0
  }
  return direction === 'next' ? (currentIndex + 1) % total : (currentIndex - 1 + total) % total
}

export const TERMINAL_OSC_TITLE_MAX_LEN = 48
export const TERMINAL_OSC_FULL_TITLE_MAX_LEN = 240

/**
 * Strips control/escape characters, collapses whitespace, and bounds length for xterm OSC titles.
 */
export function sanitizeTerminalOscTitle(
  rawTitle: string | null | undefined,
  maxLength = TERMINAL_OSC_TITLE_MAX_LEN
): string {
  if (typeof rawTitle !== 'string') return ''
  const cleaned = rawTitle
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  const limit = Math.max(1, Math.floor(maxLength))
  if (cleaned.length <= limit) return cleaned
  if (limit === 1) return cleaned.slice(0, 1)
  return `${cleaned.slice(0, limit - 1).trimEnd()}…`
}

export interface ResolvedTerminalTitle {
  displayTitle: string
  fullTitle: string
  source: 'manual' | 'osc' | 'default'
}

/**
 * Resolves terminal tab title with strict priority:
 * manual rename override > live xterm OSC title > default terminal title.
 */
export function resolveTerminalDisplayTitle(input: {
  manualTitle?: string | null
  oscTitle?: string | null
  oscFullTitle?: string | null
  defaultTitle: string
}): ResolvedTerminalTitle {
  const manual = typeof input.manualTitle === 'string' ? input.manualTitle.trim() : ''
  if (manual) {
    return {
      displayTitle: manual,
      fullTitle: manual,
      source: 'manual'
    }
  }
  const osc = sanitizeTerminalOscTitle(input.oscTitle, TERMINAL_OSC_TITLE_MAX_LEN)
  if (osc) {
    const fullOsc = sanitizeTerminalOscTitle(
      input.oscFullTitle ?? input.oscTitle,
      TERMINAL_OSC_FULL_TITLE_MAX_LEN
    )
    return {
      displayTitle: osc,
      fullTitle: fullOsc || osc,
      source: 'osc'
    }
  }
  return {
    displayTitle: input.defaultTitle,
    fullTitle: input.defaultTitle,
    source: 'default'
  }
}
