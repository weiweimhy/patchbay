import React from 'react'
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  Check,
  CheckSquare,
  ChevronDown,
  Folder,
  FolderInput,
  FolderOpen,
  History,
  Minus,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Tag,
  Trash2,
  X
} from 'lucide-react'
import { formatSessionTagTooltip, RECOMMENDED_SESSION_TAGS } from '@shared/sessionTags'
import { DEFAULT_SHORTCUT_SETTINGS, formatShortcutDisplay } from '@shared/shortcuts'
import type { PatchbaySettings } from '@shared/types'
import type { RemoteCapabilityFlags } from '../../utils/remoteHostHelpers'
import {
  DEFAULT_COLLAPSED_TAG_LIMIT,
  toggleSelectAllVisibleSessions
} from '../../utils/leftSidebarHelpers'
import type { useSidebarBatchActions } from './useSidebarBatchActions'

export interface SidebarFilterBarProps {
  settings: PatchbaySettings | null
  searchQuery: string
  setSearchQuery: (q: string) => void
  allTags: string[]
  activeTagFilter: string | null
  setActiveTagFilter: (tag: string | null) => void
  tagFilterOpen: boolean
  setTagFilterOpen: React.Dispatch<React.SetStateAction<boolean>>
  tagsExpanded: boolean
  setTagsExpanded: React.Dispatch<React.SetStateAction<boolean>>
  tagStrip: { visibleTags: string[]; hiddenCount: number }
  tagStripMode: 'hidden' | 'full' | 'active-chip'
  sessionsCount: number
  projectsCount: number
  batchMode: boolean
  onToggleBatchMode: () => void
  showArchived: boolean
  setShowArchived: (show: boolean) => void
  caps: RemoteCapabilityFlags
  onOpenCliHistoryImport: () => void
  focusFirstTreeResultRow: () => void
  bannerError: string | null
  visibleWorkspaceError: string | null
  localError: string | null
  onRetryWorkspace: () => void
  onDismissError: () => void
}

export const SidebarFilterBar: React.FC<SidebarFilterBarProps> = ({
  settings,
  searchQuery,
  setSearchQuery,
  allTags,
  activeTagFilter,
  setActiveTagFilter,
  tagFilterOpen,
  setTagFilterOpen,
  tagsExpanded,
  setTagsExpanded,
  tagStrip,
  tagStripMode,
  sessionsCount,
  projectsCount,
  batchMode,
  onToggleBatchMode,
  showArchived,
  setShowArchived,
  caps,
  onOpenCliHistoryImport,
  focusFirstTreeResultRow,
  bannerError,
  visibleWorkspaceError,
  localError,
  onRetryWorkspace,
  onDismissError
}) => (
  <>
    {/* Sleek Search & Governance Top Strip (no duplication with TitleBar) */}
    <div className="sidebar-search-bar">
      <div className="sidebar-search-input-wrap">
        <Search size={13} className="sidebar-search-icon" />
        <input
          data-sidebar-search="1"
          className="sidebar-search-input"
          placeholder={
            settings?.shortcuts?.focusSidebarSearch === ''
              ? '搜索会话/引擎/模型…'
              : `搜索会话/引擎/模型… (${formatShortcutDisplay(
                  settings?.shortcuts?.focusSidebarSearch ??
                    DEFAULT_SHORTCUT_SETTINGS.focusSidebarSearch
                )})`
          }
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              focusFirstTreeResultRow()
              return
            }
            if (e.key === 'Escape') {
              if (searchQuery) {
                e.preventDefault()
                setSearchQuery('')
              } else {
                e.currentTarget.blur()
              }
            }
          }}
        />
        {searchQuery && (
          <button
            type="button"
            className="icon-btn sidebar-search-clear"
            title="清空搜索"
            aria-label="清空搜索"
            onClick={() => setSearchQuery('')}
          >
            <X size={12} />
          </button>
        )}
      </div>

      {(allTags.length > 0 || Boolean(activeTagFilter)) && (
        <button
          type="button"
          className={`icon-btn ${tagFilterOpen || Boolean(activeTagFilter) ? 'is-active' : ''}`}
          title={
            activeTagFilter
              ? `标签筛选中：#${activeTagFilter}（点击${tagFilterOpen ? '收起' : '展开'}标签栏）`
              : tagFilterOpen
                ? '收起标签筛选'
                : '按标签筛选会话'
          }
          aria-label="按标签筛选会话"
          aria-pressed={tagFilterOpen || Boolean(activeTagFilter)}
          onClick={() => setTagFilterOpen((v) => !v)}
        >
          <Tag size={14} />
        </button>
      )}

      {sessionsCount > 0 && (
        <>
          <button
            type="button"
            className={`icon-btn ${batchMode ? 'is-active' : ''}`}
            title="批量整理会话（也可直接 Ctrl / Shift + 左键多选）"
            aria-label="批量整理会话"
            aria-pressed={batchMode}
            onClick={onToggleBatchMode}
          >
            <CheckSquare size={14} />
          </button>
          <button
            type="button"
            className={`icon-btn ${showArchived ? 'is-active' : ''}`}
            title={showArchived ? '隐藏已归档会话与分组' : '显示已归档会话与分组'}
            aria-label={showArchived ? '隐藏已归档会话与分组' : '显示已归档会话与分组'}
            aria-pressed={showArchived}
            onClick={() => setShowArchived(!showArchived)}
          >
            <Archive size={14} />
          </button>
        </>
      )}
      {projectsCount > 0 && (
        <button
          type="button"
          className="icon-btn"
          title={
            caps.canModifyHostSettings
              ? '导入本机 CLI 历史会话（agy / codex）'
              : caps.hostSettingsReason ?? '远端只读模式不支持导入本机 CLI 历史'
          }
          aria-label="导入 CLI 历史"
          disabled={!caps.canModifyHostSettings}
          onClick={onOpenCliHistoryImport}
        >
          <History size={14} />
        </button>
      )}
    </div>

    {/* Dismissible Workspace / Action Error Banner */}
    {bannerError && (
      <div className="sidebar-error-banner" role="alert">
        <AlertCircle size={13} className="sidebar-error-icon" />
        <span className="sidebar-error-text" title={bannerError}>
          {bannerError}
        </span>
        {visibleWorkspaceError && !localError && (
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="重新加载工作区"
            aria-label="重新加载工作区"
            onClick={onRetryWorkspace}
          >
            <RefreshCw size={11} />
          </button>
        )}
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          title="关闭提示"
          aria-label="关闭错误提示"
          onClick={onDismissError}
        >
          <X size={11} />
        </button>
      </div>
    )}

    {/* On-demand Tag Filter Pills */}
    {tagStripMode !== 'hidden' && (
      <div className="sidebar-tag-strip">
        {tagStripMode === 'full' && (
          <div className={`sidebar-tag-pills ${tagsExpanded ? 'is-expanded' : ''}`}>
            <button
              type="button"
              className={`tag-pill ${!activeTagFilter ? 'active' : ''}`}
              onClick={() => setActiveTagFilter(null)}
            >
              全部
            </button>
            {tagStrip.visibleTags.map((tag) => (
              <button
                key={tag}
                type="button"
                className={`tag-pill ${activeTagFilter === tag ? 'active' : ''}`}
                title={formatSessionTagTooltip(tag)}
                onClick={() => setActiveTagFilter(activeTagFilter === tag ? null : tag)}
              >
                #{tag}
              </button>
            ))}
            {activeTagFilter && !allTags.includes(activeTagFilter) && (
              <button
                type="button"
                className="tag-pill active"
                title="当前标签不在可见会话中，点击清除"
                onClick={() => setActiveTagFilter(null)}
              >
                #{activeTagFilter} ×
              </button>
            )}
            {tagStrip.hiddenCount > 0 && (
              <button
                type="button"
                className="tag-pill sidebar-tag-more"
                onClick={() => setTagsExpanded(true)}
              >
                +{tagStrip.hiddenCount}
              </button>
            )}
            {tagsExpanded && allTags.length > DEFAULT_COLLAPSED_TAG_LIMIT && (
              <button
                type="button"
                className="tag-pill sidebar-tag-more"
                onClick={() => setTagsExpanded(false)}
              >
                收起
              </button>
            )}
          </div>
        )}

        {tagStripMode === 'active-chip' && activeTagFilter && (
          <div className="sidebar-active-tag-bar">
            <button
              type="button"
              className="tag-pill active"
              title={`${formatSessionTagTooltip(activeTagFilter)}（点击展开全部标签）`}
              onClick={() => setTagFilterOpen(true)}
            >
              #{activeTagFilter}
            </button>
            <button
              type="button"
              className="tag-pill sidebar-tag-more"
              title="清除标签筛选"
              aria-label="清除标签筛选"
              onClick={() => setActiveTagFilter(null)}
            >
              清除
            </button>
          </div>
        )}
      </div>
    )}
  </>
)

export interface SidebarInlineAddFormsProps {
  showGroupInput: boolean
  setShowGroupInput: (show: boolean) => void
  newProjectGroupName: string
  setNewProjectGroupName: (name: string) => void
  onSubmitNewProjectGroup: () => Promise<void>
  showManualPath: boolean
  setShowManualPath: (show: boolean) => void
  manualPathInput: string
  setManualPathInput: (path: string) => void
  onSubmitManualPath: () => Promise<void>
  submittingForm: boolean
}

export const SidebarInlineAddForms: React.FC<SidebarInlineAddFormsProps> = ({
  showGroupInput,
  setShowGroupInput,
  newProjectGroupName,
  setNewProjectGroupName,
  onSubmitNewProjectGroup,
  showManualPath,
  setShowManualPath,
  manualPathInput,
  setManualPathInput,
  onSubmitManualPath,
  submittingForm
}) => {
  if (!showGroupInput && !showManualPath) return null
  return (
    <div className="sidebar-inline-form-wrap">
      {showGroupInput && (
        <div className="sidebar-footer-form">
          <input
            placeholder="新建项目分组名（单层）"
            value={newProjectGroupName}
            autoFocus
            onChange={(e) => setNewProjectGroupName(e.target.value)}
            onBlur={(e) => {
              if (!e.currentTarget.value.trim()) {
                setShowGroupInput(false)
                setNewProjectGroupName('')
              }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && newProjectGroupName.trim()) {
                e.preventDefault()
                void onSubmitNewProjectGroup()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setShowGroupInput(false)
              }
            }}
          />
          <button
            type="button"
            className="primary"
            disabled={submittingForm || !newProjectGroupName.trim()}
            onClick={() => void onSubmitNewProjectGroup()}
          >
            添加
          </button>
        </div>
      )}
      {showManualPath && (
        <div className="sidebar-footer-form">
          <input
            placeholder="输入本地目录路径..."
            value={manualPathInput}
            autoFocus
            onChange={(e) => setManualPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && manualPathInput.trim()) {
                e.preventDefault()
                void onSubmitManualPath()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setShowManualPath(false)
              }
            }}
          />
          <button
            type="button"
            className="primary"
            disabled={submittingForm || !manualPathInput.trim()}
            onClick={() => void onSubmitManualPath()}
          >
            确定
          </button>
        </div>
      )}
    </div>
  )
}

export type SidebarBatchController = ReturnType<typeof useSidebarBatchActions>

export interface SidebarBatchDockProps {
  batch: SidebarBatchController
  selectedSessionIds: string[]
  visibleFilteredSessionIds: string[]
  caps: RemoteCapabilityFlags
  setSelectedSessionIds: (ids: string[]) => void
  clearSessionSelection: () => void
}

export const SidebarBatchDock: React.FC<SidebarBatchDockProps> = ({
  batch,
  selectedSessionIds,
  visibleFilteredSessionIds,
  caps,
  setSelectedSessionIds,
  clearSessionSelection
}) => {
  const {
    batchDockRef,
    batchTagInputRef,
    visibleSelectedIds,
    hiddenSelectedIds,
    allVisibleSelected,
    batchEntrySource,
    batchSelectionSummary,
    batchSplitMenu,
    setBatchSplitMenu,
    activeBatchDrawer,
    setActiveBatchDrawer,
    batchTagInput,
    setBatchTagInput,
    batchParsedTags,
    batchCommonTagSet,
    batchPartialTagSet,
    batchMoveTargets,
    exitBatchMode,
    handleBatchToggleAction,
    handleBatchTagsSubmit,
    handleBatchMoveToGroup,
    handleConfirmBatchDelete
  } = batch
  return (
  <div
    ref={batchDockRef}
    className="sidebar-batch-dock"
    role="region"
    aria-label="多选会话批量操作菜单"
  >
    <div className="sidebar-batch-panel">
      <div className="sidebar-batch-header">
        <div className="sidebar-batch-status">
          <span className="sidebar-batch-count" aria-live="polite">
            <strong className="sidebar-batch-badge">{visibleSelectedIds.length}</strong>
            <span>已选</span>
          </span>
          {hiddenSelectedIds.length > 0 && (
            <button
              type="button"
              className="sidebar-batch-hidden-pill"
              title={`另有 ${hiddenSelectedIds.length} 个已选项被当前筛选隐藏（操作仅作用于可见项）；点击剔除隐藏项`}
              onClick={() => setSelectedSessionIds(visibleSelectedIds)}
            >
              +{hiddenSelectedIds.length} 隐藏
            </button>
          )}
        </div>
        <div className="sidebar-batch-header-actions">
          <button
            type="button"
            className="ghost sidebar-batch-done"
            disabled={visibleFilteredSessionIds.length === 0}
            title={allVisibleSelected ? '取消全选可见会话' : '全选可见会话'}
            onClick={() =>
              setSelectedSessionIds(
                toggleSelectAllVisibleSessions(selectedSessionIds, visibleFilteredSessionIds)
              )
            }
          >
            {allVisibleSelected ? '取消全选' : '全选'}
          </button>
          {selectedSessionIds.length > 0 && (
            <button
              type="button"
              className="ghost sidebar-batch-done"
              onClick={() => {
                if (batchEntrySource === 'modifier') {
                  exitBatchMode()
                } else {
                  clearSessionSelection()
                }
              }}
            >
              清空
            </button>
          )}
          <span className="sidebar-batch-vsep" aria-hidden="true" />
          <button
            type="button"
            className="ghost sidebar-batch-close"
            title="完成并退出多选 (Esc)"
            aria-label="完成并退出多选"
            onClick={() => exitBatchMode()}
          >
            <X size={13} strokeWidth={1.9} />
          </button>
        </div>
      </div>

      <div className="sidebar-batch-toolbar" role="toolbar" aria-label="批量会话快捷操作">
        {/* Context-aware Pin / Unpin (with split popover on mixed selection) */}
        <div className="sidebar-batch-split-wrap">
          <div className="sidebar-batch-split">
            <button
              type="button"
              className={`sidebar-batch-tool ${batchSelectionSummary.pinState === 'all' ? 'is-state-on' : ''}`}
              disabled={visibleSelectedIds.length === 0}
              title={
                batchSelectionSummary.pinState === 'all'
                  ? '批量取消置顶'
                  : batchSelectionSummary.pinState === 'mixed'
                    ? `批量置顶（当前 ${batchSelectionSummary.pinnedCount}/${batchSelectionSummary.total} 已置顶）`
                    : '批量置顶'
              }
              onClick={() =>
                void handleBatchToggleAction(
                  batchSelectionSummary.pinState === 'all' ? 'unpin' : 'pin'
                )
              }
            >
              {batchSelectionSummary.pinState === 'all' ? (
                <PinOff size={13} strokeWidth={1.8} />
              ) : (
                <Pin size={13} strokeWidth={1.8} />
              )}
              <span className="sidebar-batch-tool-label">
                {batchSelectionSummary.pinState === 'all' ? '取置' : '置顶'}
              </span>
            </button>
            {batchSelectionSummary.pinState === 'mixed' && (
              <button
                type="button"
                className={`sidebar-batch-split-caret ${batchSplitMenu === 'pin' ? 'is-open' : ''}`}
                disabled={visibleSelectedIds.length === 0}
                aria-label="更多置顶操作"
                aria-expanded={batchSplitMenu === 'pin'}
                title="更多置顶操作"
                onClick={() => setBatchSplitMenu((prev) => (prev === 'pin' ? null : 'pin'))}
              >
                <ChevronDown size={11} strokeWidth={2} />
              </button>
            )}
          </div>
          {batchSplitMenu === 'pin' && batchSelectionSummary.pinState === 'mixed' && (
            <div className="sidebar-batch-popover" role="menu" aria-label="批量置顶选项">
              <button
                type="button"
                role="menuitem"
                className="sidebar-batch-popover-item"
                onClick={() => void handleBatchToggleAction('pin')}
              >
                <Pin size={12.5} strokeWidth={1.8} />
                <span>全部置顶</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="sidebar-batch-popover-item"
                onClick={() => void handleBatchToggleAction('unpin')}
              >
                <PinOff size={12.5} strokeWidth={1.8} />
                <span>全部取消置顶</span>
              </button>
            </div>
          )}
        </div>

        {/* Context-aware Archive / Restore (with split popover on mixed selection) */}
        <div className="sidebar-batch-split-wrap">
          <div className="sidebar-batch-split">
            <button
              type="button"
              className={`sidebar-batch-tool ${batchSelectionSummary.archiveState === 'all' ? 'is-state-on' : ''}`}
              disabled={visibleSelectedIds.length === 0}
              title={
                batchSelectionSummary.archiveState === 'all'
                  ? '批量恢复归档'
                  : batchSelectionSummary.archiveState === 'mixed'
                    ? `批量归档（当前 ${batchSelectionSummary.archivedCount}/${batchSelectionSummary.total} 已归档）`
                    : '批量归档'
              }
              onClick={() =>
                void handleBatchToggleAction(
                  batchSelectionSummary.archiveState === 'all' ? 'unarchive' : 'archive'
                )
              }
            >
              {batchSelectionSummary.archiveState === 'all' ? (
                <ArchiveRestore size={13} strokeWidth={1.8} />
              ) : (
                <Archive size={13} strokeWidth={1.8} />
              )}
              <span className="sidebar-batch-tool-label">
                {batchSelectionSummary.archiveState === 'all' ? '恢复' : '归档'}
              </span>
            </button>
            {batchSelectionSummary.archiveState === 'mixed' && (
              <button
                type="button"
                className={`sidebar-batch-split-caret ${batchSplitMenu === 'archive' ? 'is-open' : ''}`}
                disabled={visibleSelectedIds.length === 0}
                aria-label="更多归档操作"
                aria-expanded={batchSplitMenu === 'archive'}
                title="更多归档操作"
                onClick={() => setBatchSplitMenu((prev) => (prev === 'archive' ? null : 'archive'))}
              >
                <ChevronDown size={11} strokeWidth={2} />
              </button>
            )}
          </div>
          {batchSplitMenu === 'archive' && batchSelectionSummary.archiveState === 'mixed' && (
            <div className="sidebar-batch-popover" role="menu" aria-label="批量归档选项">
              <button
                type="button"
                role="menuitem"
                className="sidebar-batch-popover-item"
                onClick={() => void handleBatchToggleAction('archive')}
              >
                <Archive size={12.5} strokeWidth={1.8} />
                <span>全部归档</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="sidebar-batch-popover-item"
                onClick={() => void handleBatchToggleAction('unarchive')}
              >
                <ArchiveRestore size={12.5} strokeWidth={1.8} />
                <span>全部恢复归档</span>
              </button>
            </div>
          )}
        </div>

        {/* Drawer toggle: Tags */}
        <button
          type="button"
          className={`sidebar-batch-tool ${activeBatchDrawer === 'tags' ? 'is-active' : ''}`}
          disabled={visibleSelectedIds.length === 0}
          aria-expanded={activeBatchDrawer === 'tags'}
          title="批量打标 / 移除标签"
          onClick={() => {
            setBatchSplitMenu(null)
            setActiveBatchDrawer((prev) => (prev === 'tags' ? null : 'tags'))
          }}
        >
          <Tag size={13} strokeWidth={1.8} />
          <span className="sidebar-batch-tool-label">标签</span>
          {batchParsedTags.length > 0 && (
            <span className="sidebar-batch-tool-dot" aria-hidden="true" />
          )}
        </button>

        {/* Drawer toggle: Move Group */}
        <button
          type="button"
          className={`sidebar-batch-tool ${activeBatchDrawer === 'move' ? 'is-active' : ''}`}
          disabled={visibleSelectedIds.length === 0}
          aria-expanded={activeBatchDrawer === 'move'}
          title="批量移动到对话分组"
          onClick={() => {
            setBatchSplitMenu(null)
            setActiveBatchDrawer((prev) => (prev === 'move' ? null : 'move'))
          }}
        >
          <FolderInput size={13} strokeWidth={1.8} />
          <span className="sidebar-batch-tool-label">分组</span>
        </button>

        {/* Physically isolated destructive action */}
        <div className="sidebar-batch-danger-slot">
          <span className="sidebar-batch-vsep" aria-hidden="true" />
          <button
            type="button"
            className="sidebar-batch-tool is-danger"
            disabled={visibleSelectedIds.length === 0 || !caps.canDeleteResources}
            aria-label="批量删除选中会话"
            title={
              caps.canDeleteResources
                ? `批量删除 ${visibleSelectedIds.length} 个会话`
                : caps.deleteResourcesReason ?? '当前模式不支持删除'
            }
            onClick={() => {
              setBatchSplitMenu(null)
              void handleConfirmBatchDelete()
            }}
          >
            <Trash2 size={13.5} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {/* On-demand Drawer A: Batch Tagging */}
      {activeBatchDrawer === 'tags' && (
        <div className="sidebar-batch-drawer" role="region" aria-label="批量标签操作">
          <div className="sidebar-batch-tag-composer">
            <input
              ref={batchTagInputRef}
              placeholder="输入标签（逗号/空格分隔），回车打标…"
              value={batchTagInput}
              onChange={(e) => setBatchTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (
                  e.key === 'Enter' &&
                  visibleSelectedIds.length > 0 &&
                  batchParsedTags.length > 0
                ) {
                  e.preventDefault()
                  void handleBatchTagsSubmit('add-tag')
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  if (batchTagInput) {
                    setBatchTagInput('')
                  } else {
                    setActiveBatchDrawer(null)
                  }
                }
              }}
            />
            <div className="sidebar-batch-tag-submit-group">
              <button
                type="button"
                className="sidebar-batch-tag-submit is-add"
                title="为已选会话添加标签 (Enter)"
                aria-label="添加标签"
                disabled={visibleSelectedIds.length === 0 || batchParsedTags.length === 0}
                onClick={() => void handleBatchTagsSubmit('add-tag')}
              >
                <Plus size={12.5} strokeWidth={2.2} />
                <span>打标</span>
              </button>
              <button
                type="button"
                className="sidebar-batch-tag-submit is-remove"
                title="从已选会话移除标签"
                aria-label="移除标签"
                disabled={visibleSelectedIds.length === 0 || batchParsedTags.length === 0}
                onClick={() => void handleBatchTagsSubmit('remove-tag')}
              >
                <Minus size={12.5} strokeWidth={2.2} />
                <span>移除</span>
              </button>
            </div>
          </div>
          <div className="sidebar-batch-tag-chips" aria-label="推荐预设标签">
            {RECOMMENDED_SESSION_TAGS.map((preset) => {
              const active = batchParsedTags.includes(preset.id)
              const isCommon = batchCommonTagSet.has(preset.id)
              const isPartial = !isCommon && batchPartialTagSet.has(preset.id)
              const baseTooltip = formatSessionTagTooltip(preset.id)
              const stateSuffix = isCommon
                ? '（已选会话均包含）'
                : isPartial
                  ? '（部分已选会话包含）'
                  : ''
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`sidebar-batch-chip ${active ? 'is-selected' : ''} ${isCommon ? 'is-common' : isPartial ? 'is-partial' : ''}`}
                  title={`${baseTooltip}${stateSuffix}`}
                  onClick={() => {
                    const next = active
                      ? batchParsedTags.filter((t) => t !== preset.id)
                      : [...batchParsedTags, preset.id]
                    setBatchTagInput(next.join(', '))
                  }}
                >
                  {(isCommon || isPartial) && (
                    <span className="sidebar-batch-chip-dot" aria-hidden="true" />
                  )}
                  <span>#{preset.id}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* On-demand Drawer B: One-Click Move Group */}
      {activeBatchDrawer === 'move' && (
        <div className="sidebar-batch-drawer" role="region" aria-label="批量移动对话分组">
          <div className="sidebar-batch-drawer-title">
            <span>移动 {visibleSelectedIds.length} 个会话至</span>
          </div>
          {batchMoveTargets.hint ? (
            <div className="sidebar-batch-hint">{batchMoveTargets.hint}</div>
          ) : (
            <div className="sidebar-batch-group-list" role="listbox" aria-label="目标对话分组">
              <button
                type="button"
                role="option"
                aria-selected={batchSelectionSummary.commonGroupId === null}
                className={`sidebar-batch-group-item ${batchSelectionSummary.commonGroupId === null ? 'is-current' : ''}`}
                disabled={
                  visibleSelectedIds.length === 0 || batchSelectionSummary.commonGroupId === null
                }
                onClick={() => void handleBatchMoveToGroup(null, '未分组')}
              >
                <Folder size={12.5} strokeWidth={1.75} className="sidebar-batch-group-icon" />
                <span className="ellipsis">未分组</span>
                {batchSelectionSummary.commonGroupId === null && (
                  <span className="sidebar-batch-group-current">
                    <Check size={11.5} strokeWidth={2.2} />
                    当前
                  </span>
                )}
              </button>
              {batchMoveTargets.groups.map((g) => {
                const isCurrent = batchSelectionSummary.commonGroupId === g.id
                return (
                  <button
                    key={g.id}
                    type="button"
                    role="option"
                    aria-selected={isCurrent}
                    className={`sidebar-batch-group-item ${isCurrent ? 'is-current' : ''}`}
                    disabled={visibleSelectedIds.length === 0 || isCurrent}
                    onClick={() => void handleBatchMoveToGroup(g.id, g.name)}
                  >
                    <FolderOpen
                      size={12.5}
                      strokeWidth={1.75}
                      className="sidebar-batch-group-icon"
                    />
                    <span className="ellipsis">{g.name}</span>
                    {isCurrent && (
                      <span className="sidebar-batch-group-current">
                        <Check size={11.5} strokeWidth={2.2} />
                        当前
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  </div>
  )
}
