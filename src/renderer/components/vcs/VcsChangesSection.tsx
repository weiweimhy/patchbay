import React, { useMemo, useRef } from 'react'
import { AlertTriangle, Lock, RefreshCw, Search, X } from 'lucide-react'
import type { VcsFileStatus, VcsKind } from '@shared/types'
import { useFixedVirtualList } from '../../hooks/useVirtualList'
import { useContextMenuStore } from '../../stores/contextMenuStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { formatExternalIdeMenuLabel } from '../../utils/externalIdeHelpers'
import {
  formatVcsDisplayPath,
  getDiscardBlockReason,
  getVcsStatusBadge,
  type VcsStatusDisplayRow,
  type VcsStatusGroupKey
} from '../../utils/vcsUiHelpers'
import { resolveWorkbenchAbsolutePath } from '../../utils/workbenchHelpers'
import { buildFilePathContextMenuItems } from '../workbench/workbenchFileMenu'

const VCS_STATUS_ROW_HEIGHT = 30

interface VirtualizedStatusListProps {
  projectId: string
  projectRootPath: string
  worktreePath?: string | null
  rows: VcsStatusDisplayRow[]
  selectedFiles: string[]
  onToggleSelect: (relPath: string) => void
  onToggleGroupSelect: (groupPaths: string[]) => void
  onOpenDiff: (relPath: string) => void
  onOpenBlame: (relPath: string) => void
  onDiscard: (item: VcsFileStatus) => void
  canDiscard: boolean
  discardReason: string | null
  canOpenExternalIde: boolean
  busy: boolean
  totalFilteredCount: number
  visibleItemCount: number
  remainingItemCount: number
  hasMoreItems: boolean
  onShowMoreItems: () => void
  onExpandAllItems: () => void
}

const VirtualizedStatusList: React.FC<VirtualizedStatusListProps> = ({
  projectId,
  projectRootPath,
  worktreePath,
  rows,
  selectedFiles,
  onToggleSelect,
  onToggleGroupSelect,
  onOpenDiff,
  onOpenBlame,
  onDiscard,
  canDiscard,
  discardReason,
  canOpenExternalIde,
  busy,
  totalFilteredCount,
  visibleItemCount,
  remainingItemCount,
  hasMoreItems,
  onShowMoreItems,
  onExpandAllItems
}) => {
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)
  const { scrollRef, range, onScroll } = useFixedVirtualList({
    itemCount: rows.length,
    itemHeight: VCS_STATUS_ROW_HEIGHT,
    overscan: 10
  })

  const visibleRows = rows.slice(range.startIndex, range.endIndex)
  const selectedSet = useMemo(() => new Set(selectedFiles), [selectedFiles])

  const groupPathsMap = useMemo(() => {
    const map: Record<VcsStatusGroupKey, string[]> = {
      staged: [],
      unstaged: [],
      untracked: []
    }
    for (const row of rows) {
      if (row.kind === 'item' && row.group !== 'all') {
        map[row.group].push(row.item.relPath)
      }
    }
    return map
  }, [rows])

  return (
    <div ref={scrollRef} className="scroll-area vcs-list-scroll" onScroll={onScroll}>
      {range.paddingTop > 0 && <div style={{ height: range.paddingTop }} aria-hidden="true" />}
      {visibleRows.map((row) => {
        if (row.kind === 'header') {
          const groupPaths = groupPathsMap[row.group]
          const allGroupSelected =
            groupPaths.length > 0 && groupPaths.every((p) => selectedSet.has(p))
          return (
            <div
              key={row.key}
              className={`vcs-group-header vcs-group-header--${row.group} virtual-fixed-row`}
              style={{ height: VCS_STATUS_ROW_HEIGHT }}
            >
              <span className="vcs-group-label ellipsis">{row.label}</span>
              <div className="vcs-group-header-right">
                <button
                  type="button"
                  className="ghost vcs-group-select-btn"
                  disabled={busy || groupPaths.length === 0}
                  title={
                    allGroupSelected
                      ? `取消勾选「${row.label}」全部文件`
                      : `勾选「${row.label}」全部文件`
                  }
                  onClick={() => onToggleGroupSelect(groupPaths)}
                >
                  {allGroupSelected ? '取消本组' : '全选本组'}
                </button>
                <span className="vcs-group-count">{row.count}</span>
              </div>
            </div>
          )
        }

        const item = row.item
        const checked = selectedSet.has(item.relPath)
        const badge = getVcsStatusBadge(item.status)
        const displayPath = formatVcsDisplayPath(item)
        const blockReason = getDiscardBlockReason(item)
        const inlineDiscardDisabled = !canDiscard || Boolean(blockReason) || busy
        const inlineDiscardTitle = !canDiscard
          ? discardReason ?? '远端策略已禁用 Discard'
          : blockReason ??
            (item.status === 'untracked'
              ? '安全移入私有 trash/（可 Undo 恢复）'
              : '安全 Discard 并还原此文件（先备份至私有 trash/）')

        return (
          <div
            key={row.key}
            role="button"
            tabIndex={0}
            className={`tree-row vcs-status-row virtual-fixed-row ${checked ? 'is-selected' : ''}`}
            style={{ height: VCS_STATUS_ROW_HEIGHT }}
            title={`${displayPath} · ${badge.label}${blockReason ? ` · ${blockReason}` : ''}（点击或按 Enter 打开内联 Diff）`}
            onClick={() => onOpenDiff(item.relPath)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onOpenDiff(item.relPath)
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              openMenu({
                x: e.clientX,
                y: e.clientY,
                title: displayPath,
                items: [
                  {
                    id: 'vcs-open-ide',
                    label: formatExternalIdeMenuLabel(item.relPath, 1),
                    hint: canOpenExternalIde ? 'L1' : '远端策略禁用',
                    disabled: !canOpenExternalIde,
                    onSelect: () => {
                      if (!canOpenExternalIde) return
                      void launchExternalIde({
                        projectId,
                        relPath: item.relPath,
                        line: 1,
                        column: 1,
                        ...(worktreePath ? { worktreePath } : {})
                      })
                    }
                  },
                  {
                    id: 'vcs-open-diff',
                    label: '打开内联 Diff',
                    onSelect: () => onOpenDiff(item.relPath)
                  },
                  {
                    id: 'vcs-blame',
                    label: '查看单文件历史 / Blame',
                    onSelect: () => onOpenBlame(item.relPath)
                  },
                  ...buildFilePathContextMenuItems({
                    relPath: item.relPath,
                    absPath: resolveWorkbenchAbsolutePath(projectRootPath, item.relPath),
                    dividerBefore: true,
                    canRevealInFolder: typeof transport.openLocalPath === 'function',
                    idPrefix: 'vcs-'
                  }),
                  {
                    id: 'vcs-discard',
                    label: '安全 Discard',
                    danger: true,
                    dividerBefore: true,
                    disabled: inlineDiscardDisabled,
                    disabledReason: blockReason ?? discardReason ?? undefined,
                    onSelect: () => {
                      if (inlineDiscardDisabled) return
                      onDiscard(item)
                    }
                  }
                ]
              })
            }}
          >
            <input
              type="checkbox"
              checked={checked}
              aria-label={`勾选 ${item.relPath}`}
              onClick={(e) => e.stopPropagation()}
              onChange={() => onToggleSelect(item.relPath)}
            />
            <span className={`vcs-status-pill ${item.status}`} title={badge.label}>
              {badge.code}
            </span>
            <span className="ellipsis vcs-status-path" title={displayPath}>
              {displayPath}
            </span>
            {blockReason && (
              <span
                className="vcs-protected-icon"
                title={blockReason}
                aria-label="受保护项，自动跳过批量 Discard"
              >
                <Lock size={11} />
              </span>
            )}
            <div className="row-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="ghost vcs-row-action-btn"
                tabIndex={-1}
                title="打开内联 Diff"
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenDiff(item.relPath)
                }}
              >
                Diff
              </button>
              <button
                type="button"
                className="ghost vcs-row-action-btn"
                tabIndex={-1}
                title="查看单文件历史与 Blame"
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenBlame(item.relPath)
                }}
              >
                历史
              </button>
              <button
                type="button"
                className="danger vcs-row-action-btn"
                tabIndex={-1}
                disabled={inlineDiscardDisabled}
                title={inlineDiscardTitle}
                onClick={(e) => {
                  e.stopPropagation()
                  if (inlineDiscardDisabled) return
                  onDiscard(item)
                }}
              >
                Discard
              </button>
            </div>
          </div>
        )
      })}
      {range.paddingBottom > 0 && (
        <div style={{ height: range.paddingBottom }} aria-hidden="true" />
      )}
      {hasMoreItems && (
        <div className="vcs-pagination-bar" role="region" aria-label="变更文件分页控制">
          <span className="vcs-pagination-meta">
            已显示 {visibleItemCount} / {totalFilteredCount} 项
          </span>
          <div className="vcs-pagination-actions">
            <button type="button" onClick={onShowMoreItems}>
              显示更多（剩余 {remainingItemCount} 项）
            </button>
            <button type="button" className="ghost" onClick={onExpandAllItems}>
              展开全部
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export interface VcsChangesSectionProps {
  projectId: string
  projectRootPath: string
  worktreePath?: string | null
  vcsKind: VcsKind
  vcsError: string | null
  statusItems: VcsFileStatus[]
  displayStatusRows: VcsStatusDisplayRow[]
  selectedFiles: string[]
  visibleStatusPaths: string[]
  hiddenSelectedPaths: string[]
  statusFilter: string
  onStatusFilterChange: (next: string) => void
  hideTestFiles: boolean
  onHideTestFilesChange: (next: boolean) => void
  testStatusCount: number
  totalFilteredCount: number
  visibleItemCount: number
  remainingItemCount: number
  hasMoreItems: boolean
  onShowMoreItems: () => void
  onExpandAllItems: () => void
  onClearHiddenSelected: () => void
  onToggleSelect: (relPath: string) => void
  onToggleGroupSelect: (groupPaths: string[]) => void
  onToggleAllVisible: () => void
  onOpenDiff: (relPath: string) => void
  onOpenBlame: (relPath: string) => void
  onDiscardItem: (item: VcsFileStatus) => void
  onBatchDiscard: () => void
  batchDiscardDisabled: boolean
  batchDiscardTitle: string
  discardableCount: number
  svnUntrackedSelectedCount: number
  commitMessage: string
  onCommitMessageChange: (next: string) => void
  commitDisabledReason: string | null
  onCommit: () => void
  canCommitVcs: boolean
  canDiscard: boolean
  discardReason: string | null
  canOpenExternalIde: boolean
  busy: boolean
  refreshing: boolean
  onRefresh: () => void
}

export const VcsChangesSection: React.FC<VcsChangesSectionProps> = ({
  projectId,
  projectRootPath,
  worktreePath,
  vcsKind,
  vcsError,
  statusItems,
  displayStatusRows,
  selectedFiles,
  visibleStatusPaths,
  hiddenSelectedPaths,
  statusFilter,
  onStatusFilterChange,
  hideTestFiles,
  onHideTestFilesChange,
  testStatusCount,
  totalFilteredCount,
  visibleItemCount,
  remainingItemCount,
  hasMoreItems,
  onShowMoreItems,
  onExpandAllItems,
  onClearHiddenSelected,
  onToggleSelect,
  onToggleGroupSelect,
  onToggleAllVisible,
  onOpenDiff,
  onOpenBlame,
  onDiscardItem,
  onBatchDiscard,
  batchDiscardDisabled,
  batchDiscardTitle,
  discardableCount,
  svnUntrackedSelectedCount,
  commitMessage,
  onCommitMessageChange,
  commitDisabledReason,
  onCommit,
  canCommitVcs,
  canDiscard,
  discardReason,
  canOpenExternalIde,
  busy,
  refreshing,
  onRefresh
}) => {
  const statusFilterInputRef = useRef<HTMLInputElement | null>(null)
  const commitComposingRef = useRef(false)

  const selectedSet = useMemo(() => new Set(selectedFiles), [selectedFiles])
  const isFilteringStatus = statusFilter.trim().length > 0 || hideTestFiles
  const allVisibleSelected =
    visibleStatusPaths.length > 0 && visibleStatusPaths.every((p) => selectedSet.has(p))

  return (
    <div className="vcs-subtab-body">
      {!vcsError && (statusItems.length > 0 || statusFilter.length > 0 || hideTestFiles) && (
        <div className="vcs-filter-bar">
          <Search size={12} className="vcs-filter-icon" />
          <input
            ref={statusFilterInputRef}
            type="text"
            className="vcs-filter-input"
            placeholder="过滤改动文件路径..."
            aria-label="过滤 VCS 改动文件"
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (statusFilter) {
                  onStatusFilterChange('')
                } else {
                  statusFilterInputRef.current?.blur()
                }
              }
            }}
          />
          {statusFilter && (
            <button
              type="button"
              className="icon-btn icon-btn-sm vcs-filter-clear"
              title="清空过滤"
              aria-label="清空改动过滤"
              onClick={() => onStatusFilterChange('')}
            >
              <X size={11} />
            </button>
          )}
          <label
            className={`diff-hide-tests-chip ${hideTestFiles ? 'is-active' : ''}`}
            title={
              testStatusCount > 0
                ? `勾选隐藏测试文件（共 ${testStatusCount} 个测试文件，匹配 *.test.* / *.spec.* / tests/ / __tests__/ 等）`
                : '勾选隐藏测试文件（当前改动暂无测试文件，勾选后新出现的测试文件也会自动隐藏）'
            }
          >
            <input
              type="checkbox"
              className="diff-hide-tests-checkbox"
              checked={hideTestFiles}
              onChange={(e) => onHideTestFilesChange(e.target.checked)}
            />
            <span>隐藏测试文件 ({testStatusCount})</span>
          </label>
        </div>
      )}

      {hiddenSelectedPaths.length > 0 && (
        <div className="vcs-hidden-selected-banner" role="status">
          <span className="ellipsis">
            另有 {hiddenSelectedPaths.length} 个已勾选文件被当前过滤隐藏
          </span>
          <button
            type="button"
            className="ghost vcs-hidden-clear-btn"
            onClick={onClearHiddenSelected}
          >
            清除隐藏已选
          </button>
        </div>
      )}

      {vcsError ? (
        <div className="vcs-empty-hint vcs-empty-hint--error">
          <span>无法获取仓库状态，请检查 Git / SVN 配置或路径（{vcsError}）。</span>
          <button type="button" disabled={refreshing} onClick={onRefresh}>
            <RefreshCw size={12} className={refreshing ? 'spin' : undefined} />
            重试加载
          </button>
        </div>
      ) : statusItems.length === 0 ? (
        <div className="vcs-empty-hint">
          <span>工作区干净，暂无未提交改动。</span>
        </div>
      ) : displayStatusRows.length === 0 ? (
        <div className="vcs-empty-hint">
          <span>
            {statusFilter.trim()
              ? `未找到匹配「${statusFilter.trim()}」的改动文件`
              : hideTestFiles
                ? `当前 ${statusItems.length} 个改动均为测试文件（已隐藏）`
                : '暂无匹配改动文件'}
          </span>
          <div className="vcs-empty-actions">
            {statusFilter.trim() && (
              <button type="button" className="ghost" onClick={() => onStatusFilterChange('')}>
                清空过滤
              </button>
            )}
            {hideTestFiles && (
              <button type="button" className="ghost" onClick={() => onHideTestFilesChange(false)}>
                显示测试文件
              </button>
            )}
          </div>
        </div>
      ) : (
        <VirtualizedStatusList
          projectId={projectId}
          projectRootPath={projectRootPath}
          worktreePath={worktreePath}
          rows={displayStatusRows}
          selectedFiles={selectedFiles}
          onToggleSelect={onToggleSelect}
          onToggleGroupSelect={onToggleGroupSelect}
          onOpenDiff={onOpenDiff}
          onOpenBlame={onOpenBlame}
          onDiscard={onDiscardItem}
          canDiscard={canDiscard}
          discardReason={discardReason}
          canOpenExternalIde={canOpenExternalIde}
          busy={busy}
          totalFilteredCount={totalFilteredCount}
          visibleItemCount={visibleItemCount}
          remainingItemCount={remainingItemCount}
          hasMoreItems={hasMoreItems}
          onShowMoreItems={onShowMoreItems}
          onExpandAllItems={onExpandAllItems}
        />
      )}

      <div className="vcs-commit-box">
        {svnUntrackedSelectedCount > 0 && (
          <div className="vcs-svn-untracked-warn" role="status">
            <AlertTriangle size={12} />
            <span className="ellipsis">
              已选含 {svnUntrackedSelectedCount} 个未跟踪文件（未纳入 SVN 版本控制，无法直接提交）
            </span>
          </div>
        )}
        <textarea
          rows={2}
          className="vcs-commit-textarea"
          disabled={statusItems.length === 0 || busy || !canCommitVcs}
          placeholder={
            vcsKind === 'svn'
              ? '输入 SVN 提交说明（将直接提交至远程仓库，Ctrl+Enter 触发确认提交）...'
              : '输入 Commit Message（Ctrl+Enter 快捷提交）...'
          }
          value={commitMessage}
          onChange={(e) => onCommitMessageChange(e.target.value)}
          onCompositionStart={() => {
            commitComposingRef.current = true
          }}
          onCompositionEnd={() => {
            commitComposingRef.current = false
          }}
          onKeyDown={(e) => {
            if (commitComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
              return
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault()
              onCommit()
            }
          }}
        />
        <div className="vcs-commit-actions">
          <div className="vcs-commit-actions-left">
            <button
              type="button"
              disabled={visibleStatusPaths.length === 0 || busy}
              onClick={onToggleAllVisible}
            >
              {isFilteringStatus || hasMoreItems
                ? allVisibleSelected
                  ? '取消可见全选'
                  : `全选可见 (${visibleStatusPaths.length})`
                : allVisibleSelected
                  ? '取消全选'
                  : '全选改动'}
            </button>
            <button
              type="button"
              className="danger"
              disabled={batchDiscardDisabled}
              title={batchDiscardTitle}
              onClick={() => {
                if (batchDiscardDisabled) return
                onBatchDiscard()
              }}
            >
              安全 Discard ({discardableCount})
            </button>
          </div>
          <button
            type="button"
            className="primary vcs-commit-submit-btn"
            disabled={Boolean(commitDisabledReason)}
            title={
              commitDisabledReason ??
              (vcsKind === 'svn'
                ? `将所选 ${selectedFiles.length} 个文件直接提交至 SVN 仓库（将弹出二次确认，Ctrl+Enter）`
                : `提交所选 ${selectedFiles.length} 个文件 (Ctrl+Enter)`)
            }
            onClick={onCommit}
          >
            {vcsKind === 'svn'
              ? `SVN 提交至仓库 (${selectedFiles.length})`
              : `提交 (${selectedFiles.length})`}
          </button>
        </div>
      </div>
    </div>
  )
}
