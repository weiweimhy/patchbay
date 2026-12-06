import type { VcsCommit, VcsDiscardResult, VcsFileStatus, VcsKind } from '@shared/types'

export type VcsStatusGroupKey = 'staged' | 'unstaged' | 'untracked'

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
  const q = filterQuery.trim().toLowerCase()
  const filtered = q
    ? items.filter(
        (item) =>
          item.relPath.toLowerCase().includes(q) ||
          (item.origPath ? item.origPath.toLowerCase().includes(q) : false)
      )
    : items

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
  vcsKind: VcsKind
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
  const details = targets.map((t) =>
    t.status === 'untracked'
      ? `[未跟踪 → 移入 trash/] ${t.relPath}`
      : `[${getVcsStatusBadge(t.status).code} → 还原至 ${baseLabel}] ${formatVcsDisplayPath(t)}`
  )

  return {
    title: '高危操作二次确认 — 安全 Discard',
    message: `${summary}执行前所有文件都会先备份至 Patchbay 私有 trash/ 目录（绝不污染业务仓库），操作完成后随时可点击顶部持久 Undo 条还原。`,
    details,
    confirmLabel: `确认备份并 Discard (${targets.length})`
  }
}

export function hasRestorableDiscardBackups(backups: VcsDiscardResult[]): boolean {
  return backups.some((b) => Boolean(b.trashPath))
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

export type TerminalKeyAction = 'copy-selection' | 'paste' | 'passthrough'

/**
 * Determines how xterm should handle clipboard shortcuts:
 * - Ctrl+C / Cmd+C copies selection when text is selected; sends SIGINT (\x03) when nothing is selected.
 * - Ctrl+Shift+C copies selection (never falls through to SIGINT when shift is held).
 * - Ctrl+V / Cmd+V (and Ctrl+Shift+V) performs structured clipboard paste.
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
    return 'passthrough'
  }

  if (lower === 'v') {
    return 'paste'
  }

  return 'passthrough'
}

export const TERMINAL_FONT_SIZE_MIN = 10
export const TERMINAL_FONT_SIZE_MAX = 20
export const TERMINAL_FONT_SIZE_DEFAULT = 12.5

export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return TERMINAL_FONT_SIZE_DEFAULT
  const rounded = Math.round(size * 2) / 2
  return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, rounded))
}
