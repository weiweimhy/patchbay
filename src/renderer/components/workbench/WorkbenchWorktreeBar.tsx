import React, { useMemo } from 'react'
import { GitBranch, Settings2 } from 'lucide-react'
import type { Project, WorktreeInfo } from '@shared/types'
import {
  countLinkedWorktrees,
  findWorktreeByPath,
  formatWorktreeScopeOptionLabel,
  shouldShowWorktreeEntriesForProject
} from '../../utils/worktreeHelpers'

export interface WorkbenchWorktreeBarProps {
  project: Pick<Project, 'id' | 'name' | 'rootPath' | 'vcsType'>
  worktrees: readonly WorktreeInfo[] | undefined
  selectedWorktreePath: string | null
  onSelectWorktree: (worktreePath: string | null) => void
  onOpenManager?: () => void
}

export const WorkbenchWorktreeBar: React.FC<WorkbenchWorktreeBarProps> = ({
  project,
  worktrees,
  selectedWorktreePath,
  onSelectWorktree,
  onOpenManager
}) => {
  const isGit = shouldShowWorktreeEntriesForProject(project)
  const linkedCount = useMemo(() => countLinkedWorktrees(worktrees), [worktrees])

  const { mainWorktree, linkedWorktrees, activeWorktree, selectValue } = useMemo(() => {
    const list = worktrees ?? []
    const main = list.find((wt) => wt.isMain && !wt.bare) ?? null
    const linked = list.filter((wt) => !wt.isMain && !wt.bare)
    const matched = selectedWorktreePath ? findWorktreeByPath(linked, selectedWorktreePath) : null
    return {
      mainWorktree: main,
      linkedWorktrees: linked,
      activeWorktree: matched,
      selectValue: matched ? matched.path : ''
    }
  }, [worktrees, selectedWorktreePath])

  if (!isGit || linkedCount < 1) {
    return null
  }

  const isLinkedActive = Boolean(activeWorktree)
  const activeFullPath = activeWorktree?.path ?? mainWorktree?.path ?? project.rootPath
  const activeScopeTitle = isLinkedActive
    ? `当前工作台作用域：Worktree「${activeWorktree!.branch ?? activeWorktree!.path}」\n路径：${activeFullPath}\n（独立于当前会话，可随时切回主仓库）`
    : `当前工作台作用域：主仓库${mainWorktree?.branch ? ` (${mainWorktree.branch})` : ''}\n路径：${activeFullPath}\n（共 ${linkedCount} 个独立 Worktree 可切换）`

  return (
    <div
      className={`workbench-worktree-bar${isLinkedActive ? ' is-linked-worktree' : ''}`}
      data-testid="workbench-worktree-bar"
      title={activeScopeTitle}
    >
      <span className="workbench-worktree-icon" aria-hidden="true">
        <GitBranch size={12} />
      </span>
      <select
        className="workbench-worktree-select"
        aria-label="切换右侧工作台 Worktree 作用域"
        value={selectValue}
        onChange={(e) => {
          const next = e.target.value.trim()
          onSelectWorktree(next ? next : null)
        }}
      >
        <option value="">
          {mainWorktree ? formatWorktreeScopeOptionLabel(mainWorktree) : '主仓库'}
        </option>
        {linkedWorktrees.map((wt) => (
          <option key={wt.path} value={wt.path} disabled={Boolean(wt.missing || wt.prunable)}>
            {formatWorktreeScopeOptionLabel(wt)}
          </option>
        ))}
      </select>
      {isLinkedActive && (
        <span className="workbench-worktree-tag" title={activeFullPath}>
          WT
        </span>
      )}
      {onOpenManager && (
        <button
          type="button"
          className="icon-btn icon-btn-sm workbench-worktree-manage-btn"
          title={`管理「${project.name}」的 Git Worktree（共 ${linkedCount} 个独立工作树）`}
          aria-label="管理 Git Worktree"
          onClick={onOpenManager}
        >
          <Settings2 size={12} />
        </button>
      )}
    </div>
  )
}
