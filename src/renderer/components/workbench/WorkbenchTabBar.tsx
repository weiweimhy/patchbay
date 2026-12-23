import React, { useEffect, useRef, useState } from 'react'
import {
  Activity,
  ArrowLeft,
  ExternalLink,
  FileCode2,
  FileDiff,
  FolderTree,
  GitBranch,
  List,
  Plug,
  Terminal,
  X
} from 'lucide-react'
import { formatShortcutDisplay, type ShortcutSettings } from '@shared/shortcuts'
import type { useContextMenuStore } from '../../stores/contextMenuStore'
import {
  getQuickEditDraftForTab,
  type QuickEditDraftMap
} from '../../stores/quickEditDrafts'
import {
  makePreviewCacheKey,
  resolvePreviewTabCacheKey,
  type ProjectWorkbenchState,
  type WorkbenchTab
} from '../../stores/workbenchStore'
import { pushModalEscape } from '../../utils/modalEscapeStack'
import type { DisambiguatedTabLabel } from '../../utils/workbenchHelpers'
import type { OpenFileMenuFn } from './types'

export interface OpenWorkbenchTabContextMenuParams {
  e: React.MouseEvent
  tab: WorkbenchTab
  projectId: string
  tabs: readonly WorkbenchTab[]
  closableTabs: readonly WorkbenchTab[]
  projectState: ProjectWorkbenchState | undefined
  projectScopedSessionId: string | null
  shortcuts: ShortcutSettings
  openMenu: ReturnType<typeof useContextMenuStore.getState>['openMenu']
  openFileIdeContextMenu: OpenFileMenuFn
  resolveTabDiffCacheKey: (tab: WorkbenchTab) => string | null
  closeTab: (projectId: string, tabId: string) => void | Promise<unknown>
  closeOtherTabs: (projectId: string, tabId: string) => void | Promise<unknown>
  closeTabsToRight: (projectId: string, tabId: string) => void | Promise<unknown>
  closeAllClosableTabs: (projectId: string) => void | Promise<unknown>
  openFilePreview: (
    projectId: string,
    relPath: string,
    range?: { startLine?: number; endLine?: number; worktreePath?: string | null }
  ) => Promise<void>
  openDiffTab: (
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: 'session' | 'vcs'; worktreePath?: string | null }
  ) => Promise<void>
  onRevealFile: (relPath: string) => void
}

export function openWorkbenchTabContextMenu({
  e,
  tab,
  projectId,
  tabs,
  closableTabs,
  projectState,
  projectScopedSessionId,
  shortcuts,
  openMenu,
  openFileIdeContextMenu,
  resolveTabDiffCacheKey,
  closeTab,
  closeOtherTabs,
  closeTabsToRight,
  closeAllClosableTabs,
  openFilePreview,
  openDiffTab,
  onRevealFile
}: OpenWorkbenchTabContextMenuParams): void {
  e.preventDefault()
  e.stopPropagation()

  const tabIndex = tabs.findIndex((t) => t.id === tab.id)
  const hasOtherClosable = closableTabs.some((t) => t.id !== tab.id)
  const hasRightClosable =
    tabIndex >= 0 && tabs.slice(tabIndex + 1).some((t) => !t.id.startsWith('builtin:'))
  const hasAnyClosable = closableTabs.length > 0

  if (tab.id.startsWith('builtin:')) {
    openMenu({
      x: e.clientX,
      y: e.clientY,
      title: tab.title,
      items: [
        {
          id: 'close-all-closable',
          label: '关闭全部 Diff / 预览标签页',
          disabled: !hasAnyClosable,
          onSelect: () => {
            void closeAllClosableTabs(projectId)
          }
        }
      ]
    })
    return
  }

  const batchCloseItems = [
    {
      id: 'close-tab',
      label: '关闭标签页',
      hint: shortcuts.tabClose ? formatShortcutDisplay(shortcuts.tabClose) : undefined,
      dividerBefore: Boolean(tab.relPath),
      onSelect: () => {
        void closeTab(projectId, tab.id)
      }
    },
    {
      id: 'close-other-tabs',
      label: '关闭其他标签页',
      disabled: !hasOtherClosable,
      onSelect: () => {
        void closeOtherTabs(projectId, tab.id)
      }
    },
    {
      id: 'close-right-tabs',
      label: '关闭右侧标签页',
      disabled: !hasRightClosable,
      onSelect: () => {
        void closeTabsToRight(projectId, tab.id)
      }
    },
    {
      id: 'close-all-closable',
      label: '关闭全部标签页',
      disabled: !hasAnyClosable,
      onSelect: () => {
        void closeAllClosableTabs(projectId)
      }
    }
  ]

  if (!tab.relPath) {
    openMenu({
      x: e.clientX,
      y: e.clientY,
      title: tab.title,
      items: batchCloseItems
    })
    return
  }

  const relPath = tab.relPath
  const isExternal = Boolean(tab.isExternal)
  const previewCacheKey =
    tab.kind === 'preview'
      ? resolvePreviewTabCacheKey(tab)
      : makePreviewCacheKey(relPath, tab.worktreePath, isExternal)
  const cachedAbsPath =
    (previewCacheKey ? projectState?.fileContentByPath?.[previewCacheKey]?.absPath : undefined) ??
    projectState?.fileContentByPath?.[relPath]?.absPath
  let targetLine = tab.startLine ?? 1
  if (tab.kind === 'diff') {
    const key = resolveTabDiffCacheKey(tab)
    const view = key ? projectState?.diffViewByKey[key] : undefined
    if (view?.hunks[0]?.newStart) {
      targetLine = view.hunks[0].newStart
    }
  }

  if (isExternal) {
    openFileIdeContextMenu(e, relPath, {
      line: targetLine,
      isExternal: true,
      absPath: cachedAbsPath,
      extraItems: batchCloseItems
    })
    return
  }

  const worktreeOpt = tab.worktreePath !== undefined ? { worktreePath: tab.worktreePath } : {}
  openFileIdeContextMenu(e, relPath, {
    line: targetLine,
    absPath: cachedAbsPath,
    extraItems: [
      ...(tab.kind === 'diff'
        ? [
            {
              id: 'open-preview',
              label: '打开只读预览',
              onSelect: () => {
                void openFilePreview(projectId, relPath, { startLine: targetLine, ...worktreeOpt })
              }
            }
          ]
        : [
            {
              id: 'open-diff',
              label: '打开内联 Diff',
              onSelect: () => {
                void openDiffTab(projectId, relPath, {
                  sessionId: projectScopedSessionId,
                  source: projectScopedSessionId ? 'session' : 'vcs',
                  ...worktreeOpt
                })
              }
            }
          ]),
      {
        id: 'reveal-in-tree',
        label: '在文件树中定位',
        onSelect: () => onRevealFile(relPath)
      },
      ...batchCloseItems
    ]
  })
}

export interface WorkbenchPrimaryTabBarProps {
  projectId: string
  visibleBuiltinTabs: readonly WorkbenchTab[]
  closableTabs: readonly WorkbenchTab[]
  activeSectionId: string
  hasAnyDiffConflict: boolean
  enabledPluginCount: number
  scopedActiveActivityCount: number
  scopedTotalActivityCount: number
  shortcuts: ShortcutSettings
  showDetachedPopout: boolean
  onBackToHub: () => void
  onSelectPrimaryTab: (projectId: string, tab: WorkbenchTab) => void
  onActivateTab: (projectId: string, tabId: string) => void
  onTabContextMenu: (e: React.MouseEvent, tab: WorkbenchTab) => void
  onOpenDetachedWindow: () => void
}

export const WorkbenchPrimaryTabBar: React.FC<WorkbenchPrimaryTabBarProps> = ({
  projectId,
  visibleBuiltinTabs,
  closableTabs,
  activeSectionId,
  hasAnyDiffConflict,
  enabledPluginCount,
  scopedActiveActivityCount,
  scopedTotalActivityCount,
  shortcuts,
  showDetachedPopout,
  onBackToHub,
  onSelectPrimaryTab,
  onActivateTab,
  onTabContextMenu,
  onOpenDetachedWindow
}) => {
  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({})

  const handlePrimaryTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (visibleBuiltinTabs.length === 0) return
    const key = e.key
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
    e.preventDefault()
    const currentIdx = Math.max(
      0,
      visibleBuiltinTabs.findIndex((t) => t.id === activeSectionId)
    )
    let nextIdx = currentIdx
    if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % visibleBuiltinTabs.length
    else if (key === 'ArrowLeft')
      nextIdx = (currentIdx - 1 + visibleBuiltinTabs.length) % visibleBuiltinTabs.length
    else if (key === 'Home') nextIdx = 0
    else if (key === 'End') nextIdx = visibleBuiltinTabs.length - 1
    const nextTab = visibleBuiltinTabs[nextIdx]
    if (!nextTab) return
    onActivateTab(projectId, nextTab.id)
    window.requestAnimationFrame(() => {
      tabButtonRefs.current[nextTab.id]?.focus()
    })
  }

  const renderPrimaryTabItem = (tab: WorkbenchTab) => {
    const isActive = tab.id === activeSectionId
    const icon =
      tab.kind === 'files' ? (
        <FolderTree size={13} />
      ) : tab.kind === 'vcs' ? (
        <GitBranch size={13} />
      ) : tab.kind === 'diff-hub' ? (
        <FileDiff
          size={13}
          style={closableTabs.length > 0 || isActive ? { color: 'var(--amber)' } : undefined}
        />
      ) : tab.kind === 'plugins' ? (
        <Plug size={13} />
      ) : tab.kind === 'activity' ? (
        <Activity
          size={13}
          style={scopedActiveActivityCount > 0 ? { color: 'var(--accent)' } : undefined}
        />
      ) : (
        <Terminal size={13} />
      )

    let sectionBadge: React.ReactNode = null
    if (tab.kind === 'diff-hub') {
      if (hasAnyDiffConflict) {
        sectionBadge = (
          <span className="tab-diff-badge tab-diff-badge--conflict" title="存在外部磁盘冲突">
            !
          </span>
        )
      } else if (closableTabs.length > 0) {
        sectionBadge = (
          <span
            className={`tab-section-count ${isActive ? 'active' : ''}`}
            title={`已打开 ${closableTabs.length} 个 Diff / 文件预览标签页`}
          >
            {closableTabs.length > 99 ? '99+' : closableTabs.length}
          </span>
        )
      }
    } else if (tab.kind === 'plugins' && enabledPluginCount > 0) {
      sectionBadge = (
        <span
          className={`tab-section-count ${isActive ? 'active' : ''}`}
          title={`已启用 ${enabledPluginCount} 个插件`}
        >
          {enabledPluginCount > 99 ? '99+' : enabledPluginCount}
        </span>
      )
    } else if (tab.kind === 'activity' && scopedTotalActivityCount > 0) {
      sectionBadge = (
        <span
          className={`tab-section-count ${isActive ? 'active' : ''} ${
            scopedActiveActivityCount > 0 ? 'is-running' : ''
          }`}
          title={
            scopedActiveActivityCount > 0
              ? `${scopedActiveActivityCount} 个运行中 / 共 ${scopedTotalActivityCount} 项监控对象`
              : `共 ${scopedTotalActivityCount} 项子 Agent / 后台任务`
          }
        >
          {scopedActiveActivityCount > 0
            ? scopedActiveActivityCount
            : scopedTotalActivityCount > 99
              ? '99+'
              : scopedTotalActivityCount}
        </span>
      )
    }

    const primaryShortcutBinding =
      tab.kind === 'files'
        ? shortcuts.focusFiles
        : tab.kind === 'vcs'
          ? shortcuts.focusVcs
          : tab.kind === 'diff-hub'
            ? shortcuts.focusDiff
            : tab.kind === 'terminal'
              ? shortcuts.focusTerminal
              : tab.kind === 'plugins'
                ? shortcuts.togglePluginDock
                : null
    const primaryShortcutHint = primaryShortcutBinding
      ? ` (${formatShortcutDisplay(primaryShortcutBinding)})`
      : ''

    return (
      <div
        key={tab.id}
        role="tab"
        aria-selected={isActive}
        className={`tab-btn tab-btn--builtin ${isActive ? 'active' : ''}`}
        onContextMenu={(e) => onTabContextMenu(e, tab)}
      >
        <button
          ref={(el) => {
            tabButtonRefs.current[tab.id] = el
          }}
          type="button"
          className="tab-btn-main"
          tabIndex={isActive ? 0 : -1}
          title={
            tab.kind === 'diff-hub'
              ? closableTabs.length > 0
                ? `Diff 与文件预览${primaryShortcutHint}（已打开 ${closableTabs.length} 个标签 · 右键批量关闭）`
                : `Diff 与文件预览${primaryShortcutHint}`
              : `${tab.title}${primaryShortcutHint}（右键批量关闭已打开标签）`
          }
          onClick={() => onSelectPrimaryTab(projectId, tab)}
        >
          {icon}
          <span className="tab-btn-title">{tab.title}</span>
          {sectionBadge}
        </button>
      </div>
    )
  }

  return (
    <div
      key="workbench-focus-bar"
      className="tab-bar tab-bar--workbench-focus"
      role="tablist"
      aria-label="右侧工作台一级标签栏"
      onKeyDown={handlePrimaryTabListKeyDown}
    >
      <button
        type="button"
        className="icon-btn icon-btn-sm workbench-back-hub-btn"
        title="返回工作台总览 (Hub)"
        aria-label="返回工作台总览"
        onClick={onBackToHub}
      >
        <ArrowLeft size={13} />
      </button>

      <div className="tab-bar-pinned">
        {visibleBuiltinTabs.map((tab) => renderPrimaryTabItem(tab))}
      </div>

      {showDetachedPopout && (
        <div className="tab-bar-overflow">
          <button
            type="button"
            className="icon-btn icon-btn-sm tab-bar-popout-btn"
            title="在独立窗口弹出审阅（双屏并行审阅 Diff / VCS / 终端，关闭辅窗不影响后台任务）"
            aria-label="在独立窗口弹出审阅"
            onClick={onOpenDetachedWindow}
          >
            <ExternalLink size={12} />
          </button>
        </div>
      )}
    </div>
  )
}

export interface WorkbenchDocTabBarProps {
  projectId: string
  closableTabs: readonly WorkbenchTab[]
  activeTabId: string
  isDiffSectionActive: boolean
  disambigLabels: Record<string, DisambiguatedTabLabel>
  projectState: ProjectWorkbenchState | undefined
  quickEditDrafts?: Readonly<QuickEditDraftMap>
  shortcuts: ShortcutSettings
  resolveTabDiffCacheKey: (tab: WorkbenchTab) => string | null
  onActivateTab: (projectId: string, tabId: string) => void
  onCloseTab: (projectId: string, tabId: string) => void | Promise<unknown>
  onCloseAllClosableTabs: (projectId: string) => void | Promise<unknown>
  onTabContextMenu: (e: React.MouseEvent, tab: WorkbenchTab) => void
}

export const WorkbenchDocTabBar: React.FC<WorkbenchDocTabBarProps> = ({
  projectId,
  closableTabs,
  activeTabId,
  isDiffSectionActive,
  disambigLabels,
  projectState,
  quickEditDrafts,
  shortcuts,
  resolveTabDiffCacheKey,
  onActivateTab,
  onCloseTab,
  onCloseAllClosableTabs,
  onTabContextMenu
}) => {
  const [allTabsMenuOpen, setAllTabsMenuOpen] = useState(false)
  const tabScrollRef = useRef<HTMLDivElement | null>(null)
  const activeTabElRef = useRef<HTMLDivElement | null>(null)
  const allTabsWrapRef = useRef<HTMLDivElement | null>(null)
  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({})

  // Close "All Tabs" dropdown on Escape or outside click
  useEffect(() => {
    if (!allTabsMenuOpen) return
    const popEscape = pushModalEscape(() => setAllTabsMenuOpen(false))
    const onPointerDown = (e: MouseEvent) => {
      if (!allTabsWrapRef.current?.contains(e.target as Node)) {
        setAllTabsMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      popEscape()
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [allTabsMenuOpen])

  // Close "All Tabs" menu when switching projects or leaving the Diff section
  useEffect(() => {
    setAllTabsMenuOpen(false)
  }, [projectId, isDiffSectionActive])

  // Auto-scroll active closable tab into view when activeTabId changes
  useEffect(() => {
    const el = activeTabElRef.current
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    }
  }, [activeTabId, projectId])

  const handleDocTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (closableTabs.length === 0) return
    const key = e.key
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
    e.preventDefault()
    const currentIdx = Math.max(
      0,
      closableTabs.findIndex((t) => t.id === activeTabId)
    )
    let nextIdx = currentIdx
    if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % closableTabs.length
    else if (key === 'ArrowLeft')
      nextIdx = (currentIdx - 1 + closableTabs.length) % closableTabs.length
    else if (key === 'Home') nextIdx = 0
    else if (key === 'End') nextIdx = closableTabs.length - 1
    const nextTab = closableTabs[nextIdx]
    if (!nextTab) return
    onActivateTab(projectId, nextTab.id)
    window.requestAnimationFrame(() => {
      tabButtonRefs.current[nextTab.id]?.focus()
    })
  }

  const renderDocTabItem = (tab: WorkbenchTab) => {
    const isActive = tab.id === activeTabId
    const disambig = disambigLabels[tab.id]?.disambiguator
    const icon =
      tab.kind === 'diff' ? (
        <FileDiff size={12} style={{ color: 'var(--amber)', flexShrink: 0 }} />
      ) : (
        <FileCode2 size={12} style={{ color: 'var(--tone-info-text)', flexShrink: 0 }} />
      )

    let diffBadge: React.ReactNode = null
    if (tab.kind === 'diff') {
      const cacheKey = resolveTabDiffCacheKey(tab)
      const loadedView = cacheKey ? projectState?.diffViewByKey[cacheKey] : undefined
      const meta = projectState?.diffMetaByTabId[tab.id]
      const conflict = loadedView?.externalConflict ?? meta?.externalConflict ?? false
      const hunks =
        loadedView !== undefined
          ? loadedView.totalHunkCount ?? loadedView.hunks.length
          : meta?.hunkCount ?? 0
      if (conflict) {
        diffBadge = (
          <span className="tab-diff-badge tab-diff-badge--conflict" title="检测到外部磁盘冲突">
            !
          </span>
        )
      } else if (hunks > 0) {
        diffBadge = (
          <span className="tab-diff-badge" title={`${hunks} 处改动块`}>
            {hunks > 99 ? '99+' : hunks}
          </span>
        )
      }
    } else if (tab.kind === 'preview' && quickEditDrafts) {
      const draft = getQuickEditDraftForTab(quickEditDrafts, projectId, tab)
      if (draft?.dirty) {
        const isDanger = draft.status === 'conflict' || draft.orphanedWorktree
        diffBadge = (
          <span
            className={`tab-dirty-dot${isDanger ? ' is-danger' : ''}`}
            title={
              draft.orphanedWorktree
                ? '所属 Worktree 已删除，存在未保存草稿'
                : draft.status === 'conflict'
                  ? '存在未保存修改且磁盘已冲突'
                  : '存在未保存修改'
            }
            aria-label="未保存"
          >
            ●
          </span>
        )
      }
    }

    return (
      <div
        key={tab.id}
        ref={isActive ? activeTabElRef : undefined}
        role="tab"
        aria-selected={isActive}
        className={`doc-tab ${isActive ? 'active' : ''}`}
        onContextMenu={(e) => onTabContextMenu(e, tab)}
        onMouseDown={(e) => {
          if (e.button === 1) {
            e.preventDefault()
          }
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault()
            void onCloseTab(projectId, tab.id)
          }
        }}
      >
        <button
          ref={(el) => {
            tabButtonRefs.current[tab.id] = el
          }}
          type="button"
          className="doc-tab-main"
          tabIndex={isActive ? 0 : -1}
          title={
            tab.relPath
              ? `${tab.relPath}（中键关闭${shortcuts.tabClose ? ` · ${formatShortcutDisplay(shortcuts.tabClose)} 关闭当前` : ''}${shortcuts.tabNext ? ` · ${formatShortcutDisplay(shortcuts.tabNext)} 切换标签` : ''} · 右键更多操作）`
              : tab.title
          }
          onClick={() => onActivateTab(projectId, tab.id)}
        >
          {icon}
          <span className="doc-tab-title">{tab.title}</span>
          {disambig && (
            <span className="tab-btn-disambig" title={tab.relPath}>
              {disambig}
            </span>
          )}
          {diffBadge}
        </button>
        <button
          type="button"
          className="icon-btn icon-btn-sm doc-tab-close"
          title={`关闭标签页${shortcuts.tabClose ? ` (${formatShortcutDisplay(shortcuts.tabClose)})` : ''}`}
          aria-label={`关闭 ${tab.title}`}
          onClick={() => {
            void onCloseTab(projectId, tab.id)
          }}
        >
          <X size={11} />
        </button>
      </div>
    )
  }

  if (closableTabs.length === 0) return null

  return (
    <div className="doc-tab-bar">
      <div
        ref={tabScrollRef}
        className="tab-bar-scroll doc-tab-bar-scroll"
        role="tablist"
        aria-label="Diff 与文件预览标签栏"
        onKeyDown={handleDocTabListKeyDown}
        onWheel={(e) => {
          const el = tabScrollRef.current
          if (!el || el.scrollWidth <= el.clientWidth) return
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            el.scrollLeft += e.deltaY
            e.preventDefault()
          }
        }}
      >
        {closableTabs.map((tab) => renderDocTabItem(tab))}
      </div>

      <div ref={allTabsWrapRef} className="doc-tab-bar-actions">
        <button
          type="button"
          className={`icon-btn icon-btn-sm tab-bar-overflow-btn ${allTabsMenuOpen ? 'is-active' : ''}`}
          aria-haspopup="menu"
          aria-expanded={allTabsMenuOpen}
          aria-label={`全部已打开标签页（共 ${closableTabs.length} 个）`}
          title={`全部已打开标签页（共 ${closableTabs.length} 个）`}
          onClick={() => setAllTabsMenuOpen((v) => !v)}
        >
          <List size={12} />
          <span className="tab-bar-overflow-count">{closableTabs.length}</span>
        </button>

        {allTabsMenuOpen && (
          <div
            className="tab-bar-all-menu"
            role="menu"
            aria-label="全部已打开的 Diff 与文件预览标签页"
          >
            <div className="tab-bar-all-menu-header">
              <span>已打开标签 ({closableTabs.length})</span>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11, padding: '1px 6px' }}
                onClick={() => {
                  void onCloseAllClosableTabs(projectId)
                  setAllTabsMenuOpen(false)
                }}
              >
                关闭全部
              </button>
            </div>
            <div className="tab-bar-all-menu-list">
              {closableTabs.map((tab) => {
                const isActive = tab.id === activeTabId
                const disambig = disambigLabels[tab.id]?.disambiguator
                const previewDraft =
                  tab.kind === 'preview' && quickEditDrafts
                    ? getQuickEditDraftForTab(quickEditDrafts, projectId, tab)
                    : undefined
                return (
                  <div
                    key={`all-tab:${tab.id}`}
                    className={`tab-bar-all-menu-item ${isActive ? 'active' : ''}`}
                    onContextMenu={(e) => {
                      setAllTabsMenuOpen(false)
                      onTabContextMenu(e, tab)
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="tab-bar-all-menu-select"
                      title={tab.relPath ?? tab.title}
                      onClick={() => {
                        onActivateTab(projectId, tab.id)
                        setAllTabsMenuOpen(false)
                      }}
                    >
                      {tab.kind === 'diff' ? (
                        <FileDiff size={12} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                      ) : (
                        <FileCode2
                          size={12}
                          style={{ color: 'var(--tone-info-text)', flexShrink: 0 }}
                        />
                      )}
                      <span className="ellipsis">{tab.title}</span>
                      {disambig && <span className="tab-btn-disambig">{disambig}</span>}
                      {previewDraft?.dirty && (
                        <span
                          className={`tab-dirty-dot${
                            previewDraft.status === 'conflict' || previewDraft.orphanedWorktree
                              ? ' is-danger'
                              : ''
                          }`}
                          title="存在未保存修改"
                          aria-label="未保存"
                        >
                          ●
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title="关闭标签页"
                      aria-label={`关闭 ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        void onCloseTab(projectId, tab.id)
                      }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export const WorkbenchTabBar = WorkbenchPrimaryTabBar
