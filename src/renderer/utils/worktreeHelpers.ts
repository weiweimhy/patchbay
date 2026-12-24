import type { Project, Session, WorktreeInfo, WorktreeMergeStatus } from '@shared/types'

export type WorktreeDialogRequest =
  | {
      mode: 'create-session'
      projectId: string
      groupId?: string | null
    }
  | {
      mode: 'fork-session'
      projectId: string
      sourceSessionId: string
      upToMessageId?: string | null
    }

export const EMPTY_WORKTREES: readonly WorktreeInfo[] = Object.freeze([])

export const REMOTE_WORKTREE_WRITE_REASON =
  '远程连接模式下禁止在主机创建、删除或清理 Worktree，请在主机端操作'

export const PROJECT_PATH_MISSING_REASON = '项目路径不存在，请先重新定位项目路径'

/**
 * Normalizes a filesystem path for cross-platform equality comparison in the renderer
 * (handles Windows drive-letter casing, `\\?\` extended-length paths, UNC paths,
 * mixed separators, and trailing slashes).
 */
export function normalizeWorktreePathForCompare(raw: string | null | undefined): string {
  if (!raw) return ''
  let trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^(?:\\\\\?\\|\/\/\?\/)/.test(trimmed)) {
    const rest = trimmed.slice(4)
    if (/^UNC[\\/]/i.test(rest)) {
      trimmed = `\\\\${rest.slice(4)}`
    } else {
      trimmed = rest
    }
  }
  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//')
  const isDrive = /^[A-Za-z]:(?:[\\/]|$)/.test(trimmed)
  if (isDrive || isUnc) {
    if (isUnc) {
      const body = trimmed
        .replace(/^[\\/]+/, '')
        .replace(/[\\/]+/g, '\\')
        .replace(/\\+$/, '')
      return body ? `\\\\${body}`.toLowerCase() : '\\\\'
    }
    let normalized = trimmed.replace(/[\\/]+/g, '\\')
    if (/^[A-Za-z]:$/.test(normalized)) {
      normalized += '\\'
    } else if (!/^[A-Za-z]:\\$/.test(normalized)) {
      normalized = normalized.replace(/\\+$/, '')
    }
    return normalized.toLowerCase()
  }
  let normalized = trimmed.replace(/[\\/]+/g, '/')
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

export function isWorktreePathInsideOrEqual(
  parentPath: string | null | undefined,
  candidatePath: string | null | undefined
): boolean {
  const parent = normalizeWorktreePathForCompare(parentPath)
  const candidate = normalizeWorktreePathForCompare(candidatePath)
  if (!parent || !candidate) return false
  if (parent === candidate) return true
  const sep = /^[a-z]:\\|^\\\\/.test(parent) ? '\\' : '/'
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return candidate.startsWith(prefix)
}

export function extractWorktreeBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return 'worktree'
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

export function isSessionBoundToWorktree(
  session: Pick<Session, 'worktreePath'>,
  worktreePath: string
): boolean {
  if (!session.worktreePath) return false
  const a = normalizeWorktreePathForCompare(session.worktreePath)
  const b = normalizeWorktreePathForCompare(worktreePath)
  return Boolean(a) && a === b
}

export function findWorktreeByPath(
  worktrees: readonly WorktreeInfo[] | undefined,
  worktreePath: string | null | undefined
): WorktreeInfo | null {
  if (!worktrees || !worktreePath) return null
  const target = normalizeWorktreePathForCompare(worktreePath)
  if (!target) return null
  return worktrees.find((wt) => normalizeWorktreePathForCompare(wt.path) === target) ?? null
}

export function countLinkedWorktrees(worktrees: readonly WorktreeInfo[] | undefined): number {
  if (!worktrees || worktrees.length === 0) return 0
  let count = 0
  for (const wt of worktrees) {
    if (!wt.isMain && !wt.bare) count += 1
  }
  return count
}

export function shouldShowWorktreeEntriesForProject(
  project: Pick<Project, 'vcsType'> | null | undefined
): boolean {
  return project?.vcsType === 'git'
}

export interface SessionWorktreeBadge {
  label: string
  missing: boolean
  tooltip: string
}

/**
 * Resolves compact sidebar badge metadata for a session bound to a linked Git worktree.
 * Returns null for main-repository sessions (`worktreePath` is null/empty).
 */
export function resolveSessionWorktreeBadge(
  session: Pick<Session, 'worktreePath' | 'worktreeBranch' | 'worktreeBaseRef'>,
  projectWorktrees: readonly WorktreeInfo[] | undefined
): SessionWorktreeBadge | null {
  const wtPath = session.worktreePath?.trim()
  if (!wtPath) return null

  const matched = findWorktreeByPath(projectWorktrees, wtPath)
  const isLoaded = projectWorktrees !== undefined
  const missing = matched ? Boolean(matched.missing || matched.prunable) : isLoaded

  const branchLabel =
    matched?.branch?.trim() ||
    session.worktreeBranch?.trim() ||
    (matched?.detached && matched.head ? matched.head.slice(0, 7) : '') ||
    extractWorktreeBasename(wtPath)

  const tooltipLines = [`Worktree: ${branchLabel}`, `路径: ${wtPath}`]
  if (missing) {
    tooltipLines.push('警告：该 Worktree 目录已缺失或已失效，请在「管理 Worktree…」中清理失效记录。')
  } else if (matched?.locked) {
    tooltipLines.push(
      matched.lockReason ? `已锁定：${matched.lockReason}` : '该 Worktree 当前处于锁定状态'
    )
  }

  return {
    label: branchLabel,
    missing,
    tooltip: tooltipLines.join('\n')
  }
}

export function isBusySessionForWorktree(
  session: Pick<Session, 'id' | 'status'>,
  sendingBySession?: Readonly<Record<string, boolean>>,
  pendingQuestionBySession?: Readonly<Record<string, unknown>>,
  pendingApprovalCountBySession?: Readonly<Record<string, number>>
): boolean {
  if (
    session.status === 'running' ||
    session.status === 'waiting-approval' ||
    session.status === 'waiting-input'
  ) {
    return true
  }
  if (sendingBySession?.[session.id]) return true
  if (pendingQuestionBySession?.[session.id]) return true
  if ((pendingApprovalCountBySession?.[session.id] ?? 0) > 0) return true
  return false
}

export interface WorktreeRemoveGuardInput {
  worktree: Pick<WorktreeInfo, 'isMain' | 'missing' | 'dirtyCount' | 'branch' | 'mergeStatus'>
  busySessions: readonly Pick<Session, 'id' | 'title'>[]
  isRemote: boolean
  confirmForceDirty: boolean
  deleteBranch: boolean
  forceDeleteBranch: boolean
}

export interface WorktreeRemoveGuardResult {
  canOpenRemove: boolean
  blockedReason: string | null
  requiresForceDirty: boolean
  canForceDeleteBranch: boolean
  requiresForceDeleteBranch: boolean
  canSubmitRemove: boolean
}

export function computeWorktreeRemoveGuard(
  input: WorktreeRemoveGuardInput
): WorktreeRemoveGuardResult {
  const { worktree, busySessions, isRemote, confirmForceDirty, deleteBranch, forceDeleteBranch } =
    input

  let blockedReason: string | null = null
  if (worktree.isMain) {
    blockedReason = '主仓库目录不可删除'
  } else if (isRemote) {
    blockedReason = REMOTE_WORKTREE_WRITE_REASON
  } else if (busySessions.length > 0) {
    const preview = busySessions
      .slice(0, 2)
      .map((s) => `「${s.title}」`)
      .join('、')
    const suffix = busySessions.length > 2 ? ' 等' : ''
    blockedReason = `有 ${busySessions.length} 个绑定会话正在运行或等待确认（${preview}${suffix}），请先停止后再清理`
  }

  const canOpenRemove = blockedReason === null
  const requiresForceDirty = !worktree.missing && worktree.dirtyCount > 0
  const hasBranch = Boolean(worktree.branch && worktree.branch.trim())
  const isUnmergedBranch = hasBranch && worktree.mergeStatus !== 'ancestor'
  const canForceDeleteBranch = deleteBranch && isUnmergedBranch
  const requiresForceDeleteBranch =
    deleteBranch && hasBranch && worktree.mergeStatus === 'unmerged'

  const canSubmitRemove =
    canOpenRemove &&
    (!requiresForceDirty || confirmForceDirty) &&
    (!requiresForceDeleteBranch || forceDeleteBranch)

  return {
    canOpenRemove,
    blockedReason,
    requiresForceDirty,
    canForceDeleteBranch,
    requiresForceDeleteBranch,
    canSubmitRemove
  }
}

export function formatWorktreeMergeStatus(status: WorktreeMergeStatus): {
  label: string
  tone: 'success' | 'info' | 'warn' | 'muted'
  hint: string
} {
  switch (status) {
    case 'ancestor':
      return {
        label: '已合入',
        tone: 'success',
        hint: 'git merge-base --is-ancestor 检测通过，HEAD 已合入基线分支'
      }
    case 'patch-equivalent':
      return {
        label: '补丁等价已合入',
        tone: 'info',
        hint: 'git cherry 检测到提交补丁已通过 rebase 或 cherry-pick 合入基线'
      }
    case 'unmerged':
      return {
        label: '未合入',
        tone: 'warn',
        hint: '存在未合入基线的提交（若通过 Squash Merge 合入，请人工确认后再清理）'
      }
    default:
      return {
        label: '状态未知',
        tone: 'muted',
        hint: '缺少可比对的基线分支或工作树目录缺失'
      }
  }
}

function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9._/@:+-]+$/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

export function buildWorktreeMergeCommands(
  worktree: Pick<WorktreeInfo, 'branch' | 'baseRef'>
): { mergeCommand: string; rebaseCommand: string } | null {
  const branch = worktree.branch?.trim()
  if (!branch) return null
  const baseRef = worktree.baseRef?.trim() || 'HEAD'
  const qBranch = quoteShellArg(branch)
  const qBase = quoteShellArg(baseRef)
  return {
    mergeCommand:
      baseRef !== 'HEAD'
        ? `git checkout ${qBase} && git merge --no-ff ${qBranch}`
        : `git merge --no-ff ${qBranch}`,
    rebaseCommand: `git rebase ${baseRef !== 'HEAD' ? qBase : 'main'}`
  }
}

export function buildDirtyForkWarning(
  dirtyCount: number,
  baseRef?: string | null
): string | null {
  if (dirtyCount <= 0) return null
  const refLabel = baseRef?.trim() || 'HEAD'
  return `当前源工作区有 ${dirtyCount} 处未提交改动。新 Worktree 将基于 ${refLabel} 创建，不包含当前未提交修改（不会自动执行 git stash 或 git commit）。`
}

export function getWorktreeActionDisabledReason(
  project: Pick<Project, 'vcsType' | 'rootPathMissing'>,
  isRemote: boolean,
  canCreateWorktreeRemote = false
): string | null {
  if (project.vcsType !== 'git') return '仅 Git 仓库支持 Worktree'
  if (isRemote && !canCreateWorktreeRemote) return REMOTE_WORKTREE_WRITE_REASON
  if (project.rootPathMissing) return PROJECT_PATH_MISSING_REASON
  return null
}

export function formatWorktreeDisplayTitle(
  worktree: Pick<WorktreeInfo, 'isMain' | 'branch' | 'detached' | 'head' | 'path'>
): string {
  if (worktree.isMain) {
    return worktree.branch ? `${worktree.branch}（主仓库）` : '主仓库'
  }
  if (worktree.branch) return worktree.branch
  if (worktree.detached && worktree.head) return `DETACHED ${worktree.head.slice(0, 7)}`
  return extractWorktreeBasename(worktree.path)
}

export function formatWorktreeScopeOptionLabel(
  worktree: Pick<WorktreeInfo, 'isMain' | 'branch' | 'detached' | 'head' | 'path' | 'dirtyCount' | 'missing' | 'prunable'>
): string {
  const dirtySuffix = !worktree.missing && worktree.dirtyCount > 0 ? ` · ${worktree.dirtyCount} 改动` : ''
  const missingSuffix = worktree.missing || worktree.prunable ? ' [已缺失]' : ''
  if (worktree.isMain) {
    const branchPart = worktree.branch ? ` (${worktree.branch})` : ''
    return `主仓库${branchPart}${dirtySuffix}`
  }
  const branchLabel =
    worktree.branch?.trim() ||
    (worktree.detached && worktree.head ? `DETACHED ${worktree.head.slice(0, 7)}` : '') ||
    extractWorktreeBasename(worktree.path)
  return `⎇ ${branchLabel}${dirtySuffix}${missingSuffix}`
}

export interface SessionWorktreeSyncCursor {
  projectId: string
  sessionId: string
  worktreePath: string | null
}

/**
 * Computes whether changing the active session should auto-follow its Worktree scope in RightWorkbench.
 * - Zero active session (`scopedSession === null`) NEVER forces a worktree change (Invariant #2).
 * - Only triggers when `(projectId, sessionId, session.worktreePath)` actually changes so manual
 *   overrides in the RightWorkbench dropdown are preserved.
 */
export function resolveSessionWorktreeAutoFollow(params: {
  projectId: string | null
  scopedSession: Pick<Session, 'id' | 'worktreePath'> | null
  projectWorktrees: readonly WorktreeInfo[] | undefined
  lastSynced: SessionWorktreeSyncCursor | null
}): {
  shouldSync: boolean
  nextWorktreePath: string | null
  nextLastSynced: SessionWorktreeSyncCursor | null
} {
  const { projectId, scopedSession, projectWorktrees, lastSynced } = params
  if (!projectId || !scopedSession) {
    return {
      shouldSync: false,
      nextWorktreePath: null,
      nextLastSynced: null
    }
  }

  const rawSessionWt = scopedSession.worktreePath?.trim() || null
  const sameCursor =
    lastSynced !== null &&
    lastSynced.projectId === projectId &&
    lastSynced.sessionId === scopedSession.id &&
    normalizeWorktreePathForCompare(lastSynced.worktreePath) ===
      normalizeWorktreePathForCompare(rawSessionWt)

  if (sameCursor) {
    return {
      shouldSync: false,
      nextWorktreePath: rawSessionWt,
      nextLastSynced: lastSynced
    }
  }

  let targetWt: string | null = rawSessionWt
  if (targetWt && projectWorktrees !== undefined) {
    const matched = findWorktreeByPath(projectWorktrees, targetWt)
    if (!matched || matched.missing || matched.prunable || matched.isMain) {
      targetWt = null
    } else {
      targetWt = matched.path
    }
  }

  return {
    shouldSync: true,
    nextWorktreePath: targetWt,
    nextLastSynced: {
      projectId,
      sessionId: scopedSession.id,
      worktreePath: rawSessionWt
    }
  }
}

/**
 * Checks whether the currently selected RightWorkbench worktree scope has been deleted or become
 * missing/prunable once `projectWorktrees` is loaded, signaling a smooth fallback to the main repo.
 */
export function resolveWorktreeScopeFallback(
  selectedWorktreePath: string | null | undefined,
  projectWorktrees: readonly WorktreeInfo[] | undefined
): { shouldFallback: boolean; removedPath: string | null } {
  const selected = selectedWorktreePath?.trim() || null
  if (!selected || projectWorktrees === undefined) {
    return { shouldFallback: false, removedPath: null }
  }
  const matched = findWorktreeByPath(projectWorktrees, selected)
  if (!matched || matched.missing || matched.prunable || matched.isMain) {
    return { shouldFallback: true, removedPath: selected }
  }
  return { shouldFallback: false, removedPath: null }
}

export interface TerminalWorktreeInfo {
  worktree: WorktreeInfo | null
  label: string
  isMain: boolean
}

/**
 * Resolves the Git Worktree metadata corresponding to a terminal's working directory (`cwd`).
 * Prefers longest matching path so linked worktrees are matched accurately even for subdirectories.
 */
export function resolveTerminalWorktreeInfo(
  terminalCwd: string | null | undefined,
  projectRootPath: string | null | undefined,
  worktrees: readonly WorktreeInfo[] | undefined
): TerminalWorktreeInfo | null {
  const cwd = terminalCwd?.trim()
  if (!cwd) return null
  if (worktrees && worktrees.length > 0) {
    const ordered = [...worktrees]
      .filter((wt) => !wt.bare)
      .sort(
        (a, b) =>
          normalizeWorktreePathForCompare(b.path).length -
          normalizeWorktreePathForCompare(a.path).length
      )
    for (const wt of ordered) {
      if (isWorktreePathInsideOrEqual(wt.path, cwd)) {
        const label =
          wt.branch?.trim() ||
          (wt.detached && wt.head ? `DETACHED ${wt.head.slice(0, 7)}` : '') ||
          (wt.isMain ? '主仓库' : extractWorktreeBasename(wt.path))
        return { worktree: wt, label, isMain: wt.isMain }
      }
    }
  }
  if (projectRootPath && isWorktreePathInsideOrEqual(projectRootPath, cwd)) {
    return { worktree: null, label: '主仓库', isMain: true }
  }
  return null
}
