import React, { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import '../styles/06-workbench-hub-activity.css'
import '../styles/07-diff-codemirror.css'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  ArrowLeft,
  ExternalLink,
  FileCode2,
  FileDiff,
  FolderOpen,
  FolderTree,
  GitBranch,
  Loader2,
  MessageSquareText,
  Plug,
  RefreshCw
} from 'lucide-react'
import {
  DEFAULT_SHORTCUT_SETTINGS,
  sanitizeShortcutSettings
} from '@shared/shortcuts'
import type { FileDiffSummary } from '@shared/types'
import { canShowDetachedWindowAction } from '@shared/windowParams'
import { useComposerQuoteStore } from '../utils/composerQuoteStore'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { useLayoutStore } from '../stores/layoutStore'
import { usePluginDockStore } from '../stores/pluginDockStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import {
  makeCommitDiffViewKey,
  makeDiffViewKey,
  makePreviewCacheKey,
  resolvePreviewTabCacheKey,
  useWorkbenchStore,
  type WorkbenchTab
} from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import {
  formatFileQuoteLocationLabel,
  type ChatQuoteItem
} from '../utils/chatSelectionHelpers'
import { useDiffReviewCommentsStore } from '../utils/diffReviewCommentsStore'
import { useSideChatStore } from '../utils/sideChatStore'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import { resolveEffectiveRightCollapsed } from '../utils/layoutClamp'
import { countTestFiles, filterOutTestFiles } from '../utils/vcsUiHelpers'
import {
  disambiguateTabLabels,
  getFileExtensionTone,
  resolveEffectiveDiffBinding
} from '../utils/workbenchHelpers'
import { LazyViewFallback } from './LazyViewFallback'
import { WorkbenchHubView } from './WorkbenchHubView'
const GlobalPluginDock = lazy(() =>
  import('./GlobalPluginDock').then((m) => ({ default: m.GlobalPluginDock }))
)
const VcsPanel = lazy(() => import('./VcsPanel').then((m) => ({ default: m.VcsPanel })))
const WorkbenchActivityView = lazy(() =>
  import('./WorkbenchActivityView').then((m) => ({ default: m.WorkbenchActivityView }))
)
import { ImageFilePreview } from './workbench/ImageFilePreview'
import { RichFilePreview } from './workbench/RichFilePreview'
import type { OpenFileMenuFn } from './workbench/types'
import {
  buildWorkbenchDiffMutationHandlers,
  useRightWorkbenchActions,
  useRightWorkbenchActivityCounts
} from './workbench/useRightWorkbenchAdapter'
import { useWorkbenchSync } from './workbench/useWorkbenchSync'
import { VirtualizedFileTree } from './workbench/VirtualizedFileTree'
import {
  buildWorkbenchFileContextMenu,
  OPEN_IN_EXPLORER_LABEL,
  openLocalDirectoryInExplorer
} from './workbench/workbenchFileMenu'
import {
  openWorkbenchTabContextMenu,
  WorkbenchDocTabBar,
  WorkbenchPrimaryTabBar
} from './workbench/WorkbenchTabBar'
import { WorkbenchWorktreeBar } from './workbench/WorkbenchWorktreeBar'
import { normalizeWorktreePathForCompare } from '../utils/worktreeHelpers'

const CodeMirrorDiffView = lazy(() =>
  import('./CodeMirrorDiffView').then((m) => ({
    default: m.CodeMirrorDiffView
  }))
)
const TerminalPanel = lazy(() =>
  import('./TerminalPanel').then((m) => ({
    default: m.TerminalPanel
  }))
)
const ReadOnlyCodePreview = lazy(() =>
  import('./workbench/ReadOnlyCodePreview').then((m) => ({
    default: m.ReadOnlyCodePreview
  }))
)

const ACTIVITY_BUILTIN_TAB: WorkbenchTab = {
  id: 'builtin:activity',
  kind: 'activity',
  title: '监控'
}

export interface RightWorkbenchProps {
  isDetachedWindow?: boolean
}

export const RightWorkbench: React.FC<RightWorkbenchProps> = ({ isDetachedWindow = false }) => {
  const {
    projects,
    sessions,
    selectedProjectId,
    activeSessionId,
    settings,
    updateSettings,
    projectWorktrees,
    refreshProjectWorktrees,
    openWorktreeManager
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      settings: s.settings,
      updateSettings: s.updateSettings,
      projectWorktrees: s.selectedProjectId ? s.worktreesByProject[s.selectedProjectId] : undefined,
      refreshProjectWorktrees: s.refreshProjectWorktrees,
      openWorktreeManager: s.openWorktreeManager
    }))
  )
  const { enabledPluginCount, pluginDockCollapsed, setPluginDockCollapsed } = usePluginDockStore(
    useShallow((s) => ({
      enabledPluginCount: s.plugins.filter((p) => p.enabled).length,
      pluginDockCollapsed: s.dockSettings.collapsed,
      setPluginDockCollapsed: s.setCollapsed
    }))
  )
  const {
    rightCollapsed,
    zeroProjectRightExpanded,
    remotePluginDockExpanded,
    setRemotePluginDockExpanded
  } = useLayoutStore(
    useShallow((s) => ({
      rightCollapsed: s.rightCollapsed,
      zeroProjectRightExpanded: s.zeroProjectRightExpanded,
      remotePluginDockExpanded: s.remotePluginDockExpanded,
      setRemotePluginDockExpanded: s.setRemotePluginDockExpanded
    }))
  )
  const isWorkbenchVisible =
    isDetachedWindow ||
    !resolveEffectiveRightCollapsed(projects.length > 0, rightCollapsed, zeroProjectRightExpanded)
  const shortcuts = useMemo(
    () =>
      settings?.shortcuts ? sanitizeShortcutSettings(settings.shortcuts) : DEFAULT_SHORTCUT_SETTINGS,
    [settings?.shortcuts]
  )
  const { openMenu, launchExternalIde } = useContextMenuStore(
    useShallow((s) => ({
      openMenu: s.openMenu,
      launchExternalIde: s.launchExternalIde
    }))
  )
  const caps = useRemoteCapabilities()
  const isLocalElectron = hasLocalIpcBridge()
  const projectScopedSessionId =
    sessions.find((s) => s.id === activeSessionId && s.projectId === selectedProjectId)?.id ?? null
  const {
    selectedProjectState,
    selectedWorktreePath,
    scopedSessionDiffs,
    quickEditDrafts,
    editorLineWrap,
    diffCollapseUnchanged
  } = useWorkbenchStore(
    useShallow((s) => ({
      selectedProjectState: selectedProjectId ? s.byProject[selectedProjectId] : undefined,
      selectedWorktreePath: selectedProjectId
        ? s.selectedWorktreeByProject[selectedProjectId] ?? null
        : null,
      scopedSessionDiffs: projectScopedSessionId
        ? s.sessionDiffsBySession[projectScopedSessionId]
        : undefined,
      quickEditDrafts: s.quickEditDrafts,
      editorLineWrap: s.editorLineWrap,
      diffCollapseUnchanged: s.diffCollapseUnchanged
    }))
  )
  const { actions: wbActions, syncActions } = useRightWorkbenchActions()
  const {
    setSelectedWorktree,
    toggleEditorLineWrap: toggleStoreEditorLineWrap,
    toggleDiffCollapseUnchanged: toggleStoreDiffCollapseUnchanged,
    setActiveTab,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    closeAllClosableTabs,
    setTabScroll,
    loadDirectory,
    refreshDirectoryTree,
    toggleDirectory,
    collapseDirectory,
    collapseAllDirectories,
    openFilePreview,
    refreshFilePreview,
    openDiffTab,
    refreshDiffTab,
    updateDiffView,
    refreshVcs,
    refreshVcsStatusSilently,
    loadFileHistoryAndBlame,
    setActiveTerminal
  } = wbActions

  const [hideHubTestFiles, setHideHubTestFiles] = useState(false)
  const selectedProjectReviewComments = useDiffReviewCommentsStore((s) =>
    selectedProjectId ? s.byProject[selectedProjectId] : undefined
  )

  const toggleEditorLineWrap = useCallback(() => {
    toggleStoreEditorLineWrap()
    if (caps.canModifyHostSettings && settings?.workbench) {
      const next = !editorLineWrap
      void updateSettings({
        workbench: {
          ...settings.workbench,
          diffLineWrap: next
        }
      }).catch(() => {})
    }
  }, [
    toggleStoreEditorLineWrap,
    caps.canModifyHostSettings,
    settings?.workbench,
    editorLineWrap,
    updateSettings
  ])

  const toggleDiffCollapseUnchanged = useCallback(() => {
    toggleStoreDiffCollapseUnchanged()
    if (caps.canModifyHostSettings && settings?.workbench) {
      const next = !diffCollapseUnchanged
      void updateSettings({
        workbench: {
          ...settings.workbench,
          diffCollapseUnchanged: next
        }
      }).catch(() => {})
    }
  }, [
    toggleStoreDiffCollapseUnchanged,
    caps.canModifyHostSettings,
    settings?.workbench,
    diffCollapseUnchanged,
    updateSettings
  ])

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null
  const selectedProjectSessionIdsKey = selectedProject
    ? sessions
        .filter((s) => s.projectId === selectedProject.id)
        .map((s) => s.id)
        .sort()
        .join('\u0000')
    : ''
  const validProjectSessionIds = useMemo(
    () => new Set(selectedProjectSessionIdsKey ? selectedProjectSessionIdsKey.split('\u0000') : []),
    [selectedProjectSessionIdsKey]
  )

  const projectState = selectedProject ? selectedProjectState : undefined
  const tabs = useMemo(() => projectState?.tabs ?? [], [projectState?.tabs])
  const activeTabId = projectState?.activeTabId ?? 'builtin:hub'
  const rawActiveTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]

  const { scopedActiveActivityCount, scopedTotalActivityCount } = useRightWorkbenchActivityCounts({
    isDetachedWindow,
    projectScopedSessionId
  })

  const disambigLabels = useMemo(() => disambiguateTabLabels(tabs), [tabs])
  const builtinTabs = useMemo(
    () =>
      tabs.filter(
        (t) =>
          t.id.startsWith('builtin:') &&
          t.kind !== 'hub' &&
          (!isDetachedWindow || t.kind !== 'plugins')
      ),
    [tabs, isDetachedWindow]
  )
  const showActivityTab =
    !isDetachedWindow && (activeTabId === 'builtin:activity' || scopedTotalActivityCount > 0)
  const visibleBuiltinTabs = useMemo(
    () => (showActivityTab ? [...builtinTabs, ACTIVITY_BUILTIN_TAB] : builtinTabs),
    [builtinTabs, showActivityTab]
  )
  const activeTab =
    isDetachedWindow && rawActiveTab?.kind === 'plugins'
      ? tabs.find((t) => t.id === 'builtin:hub') ?? builtinTabs[0] ?? rawActiveTab
      : isDetachedWindow && activeTabId === 'builtin:activity'
        ? tabs.find((t) => t.id === 'builtin:hub') ?? builtinTabs[0] ?? rawActiveTab
        : !isDetachedWindow && activeTabId === 'builtin:activity'
          ? ACTIVITY_BUILTIN_TAB
          : rawActiveTab
  const closableTabs = useMemo(() => tabs.filter((t) => !t.id.startsWith('builtin:')), [tabs])
  const isHubActive = activeTab?.kind === 'hub'
  const isPluginsActive = !isDetachedWindow && activeTab?.kind === 'plugins'
  const isRemotePluginRestricted = !caps.canUseLocalPluginWebview
  const zeroProjectPluginsActive =
    !selectedProject &&
    !isDetachedWindow &&
    (isRemotePluginRestricted ? remotePluginDockExpanded : !pluginDockCollapsed)
  const isPluginsViewVisible = isDetachedWindow
    ? false
    : selectedProject
      ? isPluginsActive
      : zeroProjectPluginsActive
  const [pluginsMountedOnce, setPluginsMountedOnce] = useState(isPluginsViewVisible)
  useEffect(() => {
    if (isPluginsViewVisible) setPluginsMountedOnce(true)
  }, [isPluginsViewVisible])
  const isDiffSectionActive =
    activeTab?.kind === 'diff-hub' || activeTab?.kind === 'diff' || activeTab?.kind === 'preview'
  const activeSectionId = isDiffSectionActive ? 'builtin:diff' : activeTab?.id ?? 'builtin:hub'

  const scopedSession = useMemo(
    () =>
      projectScopedSessionId
        ? sessions.find((s) => s.id === projectScopedSessionId) ?? null
        : null,
    [sessions, projectScopedSessionId]
  )

  const sessionDiffs = useMemo<FileDiffSummary[]>(
    () => (projectScopedSessionId ? scopedSessionDiffs ?? [] : []),
    [projectScopedSessionId, scopedSessionDiffs]
  )
  const projectReviewComments = useMemo(
    () => (selectedProject ? selectedProjectReviewComments ?? [] : []),
    [selectedProject, selectedProjectReviewComments]
  )
  const hubTestFileCount = useMemo(() => countTestFiles(sessionDiffs), [sessionDiffs])
  const visibleHubSessionDiffs = useMemo(
    () => filterOutTestFiles(sessionDiffs, hideHubTestFiles),
    [sessionDiffs, hideHubTestFiles]
  )

  const {
    rehydrateError,
    handleRetryRehydrate,
    effectiveMountedTerminalProjectIds,
    terminalActivateNonceByProject,
    handleSelectPrimaryTab,
    dispatchingReviewComments,
    handleDispatchReviewComments,
    handleDispatchAllProjectReviewComments,
    refreshSessionDiffs,
    safeOpenFilePreview,
    handleOpenLocalPath,
    safeOpenExternalFilePreview,
    safeOpenDiffTab,
    handleConsumeJump,
    handleRevealConsumed,
    handleRevealNotFound,
    handleRevealFile,
    resolveTabDiffCacheKey,
    handleOpenDetachedWindow,
    handleOpenReviewFromHub,
    handleOpenActivityFromHub,
    handleActivityOpenWorkspacePath,
    handleActivityMarkdownClick
  } = useWorkbenchSync({
    projects,
    selectedProject,
    selectedProjectId,
    selectedWorktreePath,
    projectWorktrees,
    scopedSession,
    projectState,
    projectScopedSessionId,
    validProjectSessionIds,
    activeTab,
    activeTabId,
    closableTabs,
    isWorkbenchVisible,
    isDiffSectionActive,
    isDetachedWindow,
    shortcuts,
    sessionDiffs,
    projectReviewComments,
    refreshProjectWorktrees,
    actions: syncActions
  })

  const pluginDockKeepAliveSlot = !isDetachedWindow ? (
    <div
      key="plugins-keepalive-slot"
      className="plugins-keepalive-slot"
      style={{ display: isPluginsViewVisible ? 'flex' : 'none' }}
      aria-hidden={!isPluginsViewVisible}
    >
      {pluginsMountedOnce && (
        <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载插件面板…" />}>
          <GlobalPluginDock embedded visible={isWorkbenchVisible && isPluginsViewVisible} />
        </Suspense>
      )}
    </div>
  ) : null

  if (!selectedProject) {
    return (
      <section className="panel right-workbench">
        {zeroProjectPluginsActive && (
          <div key="workbench-focus-bar" className="tab-bar tab-bar--workbench-focus">
            <button
              type="button"
              className="icon-btn icon-btn-sm workbench-back-hub-btn"
              title="收起全局插件视图"
              aria-label="收起全局插件视图"
              onClick={() => {
                if (isRemotePluginRestricted) {
                  setRemotePluginDockExpanded(false)
                } else {
                  void setPluginDockCollapsed(true)
                }
              }}
            >
              <ArrowLeft size={13} />
            </button>
            <div className="tab-bar-pinned">
              <span className="tab-btn active" role="presentation">
                <Plug size={13} />
                <span>插件</span>
              </span>
            </div>
          </div>
        )}
        <div
          key="workbench-body"
          className={`right-workbench-body ${zeroProjectPluginsActive ? '' : 'right-workbench-empty'}`}
        >
          {!zeroProjectPluginsActive && (
            <div className="workbench-empty-watermark">
              选择或添加项目后显示文件树、Diff、Git/SVN 与终端
            </div>
          )}
          {pluginDockKeepAliveSlot}
        </div>
      </section>
    )
  }

  const effectiveProjectRootPath = selectedWorktreePath || selectedProject.rootPath
  const alignedSessionId =
    scopedSession &&
    normalizeWorktreePathForCompare(scopedSession.worktreePath) ===
      normalizeWorktreePathForCompare(selectedWorktreePath)
      ? projectScopedSessionId
      : null
  const worktreeIdeExtra = selectedWorktreePath ? { worktreePath: selectedWorktreePath } : {}

  const handleAddFileQuoteToChat = (quote: ChatQuoteItem) => {
    if (isDetachedWindow) return
    if (!projectScopedSessionId) {
      pushToast({
        id: 'workbench-quote-no-session',
        message: '当前项目暂无活跃会话，请先在左侧选择或新建会话',
        tone: 'warn',
        durationMs: 2800
      })
      return
    }
    useComposerQuoteStore.getState().addQuote(projectScopedSessionId, quote)
    const loc = quote.fileContext ? formatFileQuoteLocationLabel(quote.fileContext) : '选中内容'
    pushToast({
      id: 'workbench-quote-added',
      message: `已添加到对话：${loc}`,
      tone: 'success',
      durationMs: 2000
    })
  }

  const handleAskFileQuoteInSideChat = (quote: ChatQuoteItem) => {
    if (isDetachedWindow) return
    if (!projectScopedSessionId) {
      pushToast({
        id: 'workbench-sidechat-no-session',
        message: '当前项目暂无活跃会话，请先在左侧选择或新建会话',
        tone: 'warn',
        durationMs: 2800
      })
      return
    }
    useSideChatStore.getState().openWithQuote(projectScopedSessionId, quote)
  }

  const fileChatBridgeProps = !isDetachedWindow
    ? {
        onAddQuoteToChat: handleAddFileQuoteToChat,
        onAskInSideChat: handleAskFileQuoteInSideChat
      }
    : {}

  const openFileIdeContextMenu: OpenFileMenuFn = (e, relPath, opts) => {
    e.preventDefault()
    e.stopPropagation()
    const isExt = Boolean(opts?.isExternal)
    const previewKey = makePreviewCacheKey(relPath, isExt ? null : selectedWorktreePath, isExt)
    const cachedAbsPath =
      projectState?.fileContentByPath[previewKey]?.absPath ??
      projectState?.fileContentByPath[relPath]?.absPath ??
      null
    const menu = buildWorkbenchFileContextMenu({
      projectId: selectedProject.id,
      projectRootPath: effectiveProjectRootPath,
      worktreePath: selectedWorktreePath,
      relPath,
      line: opts?.line ?? 1,
      isDirectory: Boolean(opts?.isDirectory),
      isExternal: isExt,
      absPath: opts?.absPath ?? cachedAbsPath,
      extraItems: opts?.extraItems,
      canOpenExternalIde: caps.canOpenExternalIde,
      canRevealInFolder: typeof transport.openLocalPath === 'function',
      launchExternalIde,
      onRevealInFolder: (absPath) => handleOpenLocalPath(absPath, { revealInFolder: true })
    })
    openMenu({
      x: e.clientX,
      y: e.clientY,
      title: menu.title,
      items: menu.items
    })
  }

  const handleTabContextMenu = (e: React.MouseEvent, tab: WorkbenchTab) => {
    openWorkbenchTabContextMenu({
      e,
      tab,
      projectId: selectedProject.id,
      tabs,
      closableTabs,
      projectState,
      projectScopedSessionId: alignedSessionId,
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
      onRevealFile: handleRevealFile
    })
  }

  const activeFileRelPath =
    activeTab && (activeTab.kind === 'preview' || activeTab.kind === 'diff')
      ? activeTab.relPath ?? null
      : null

  const renderDiffRehydrateSkeleton = (relPath: string, errorMessage: string | null) => (
    <div className="diff-view-root">
      <div className="diff-toolbar diff-toolbar--skeleton">
        <div className="diff-toolbar-row diff-toolbar-row--primary">
          <div className="diff-toolbar-left">
            <span className="diff-toolbar-path" title={relPath}>
              {relPath}
            </span>
            <span className="diff-skeleton-pill" />
            <span className="diff-skeleton-pill" />
          </div>
          <div className="diff-toolbar-right">
            <span className="diff-skeleton-btn" />
            <span className="diff-skeleton-btn" />
          </div>
        </div>
      </div>
      <div className="workbench-rehydrate-state">
        {errorMessage ? (
          <div className="workbench-rehydrate-card workbench-rehydrate-card--error">
            <AlertTriangle size={18} />
            <span>恢复 Diff 视图失败：{errorMessage}</span>
            <button type="button" className="primary" onClick={handleRetryRehydrate}>
              <RefreshCw size={12} />
              重试
            </button>
          </div>
        ) : (
          <div className="workbench-rehydrate-card">
            <Loader2 size={16} className="spin" />
            <span>正在按需恢复 Diff 视图（滚动位与 Undo 状态已保留）...</span>
          </div>
        )}
      </div>
    </div>
  )

  const showDetachedPopout = canShowDetachedWindowAction({
    isLocalElectron,
    isRemote: caps.isRemote,
    isDetachedWorkbench: isDetachedWindow,
    hasProject: Boolean(selectedProject)
  })

  const renderActiveContent = () => {
    if (!activeTab) return null

    if (activeTab.kind === 'hub') {
      return (
        <WorkbenchHubView
          key={selectedProject.id}
          project={selectedProject}
          worktreePath={selectedWorktreePath}
          scopedSession={scopedSession}
          sessionDiffs={alignedSessionId ? sessionDiffs : []}
          vcsKind={projectState?.vcsKind ?? selectedProject.vcsType}
          vcsBranch={projectState?.vcsBranch ?? null}
          vcsStatus={projectState?.vcsStatus ?? []}
          pendingReviewCommentCount={projectReviewComments.length}
          terminals={projectState?.terminals ?? []}
          terminalTitleOverrides={projectState?.terminalTitleOverrides ?? {}}
          terminalExitCodes={projectState?.terminalExitCodes ?? {}}
          enabledPluginCount={enabledPluginCount}
          showDetachedPopout={showDetachedPopout}
          isDetachedWindow={isDetachedWindow}
          onOpenReview={handleOpenReviewFromHub}
          onOpenFiles={() => setActiveTab(selectedProject.id, 'builtin:files')}
          onOpenVcs={() => setActiveTab(selectedProject.id, 'builtin:vcs')}
          onOpenTerminal={(terminalId) => {
            if (terminalId) {
              setActiveTerminal(selectedProject.id, terminalId)
            }
            setActiveTab(selectedProject.id, 'builtin:terminal')
          }}
          onOpenPlugins={() => setActiveTab(selectedProject.id, 'builtin:plugins')}
          onOpenActivity={handleOpenActivityFromHub}
          onOpenFilePreview={(relPath) => void safeOpenFilePreview(selectedProject.id, relPath)}
          onOpenFileDiff={(relPath) =>
            void safeOpenDiffTab(selectedProject.id, relPath, {
              sessionId: alignedSessionId,
              source: alignedSessionId ? 'session' : 'vcs'
            })
          }
          onOpenDetachedPopout={handleOpenDetachedWindow}
          onRefreshWorkspace={() => {
            void refreshDirectoryTree(selectedProject.id)
            if (selectedProject.vcsType !== 'none') {
              void refreshVcs(selectedProject.id)
            }
            if (selectedProject.vcsType === 'git') {
              void refreshProjectWorktrees(selectedProject.id, {
                includeStatus: false,
                silent: true
              }).catch(() => undefined)
            }
            if (projectScopedSessionId) {
              refreshSessionDiffs(projectScopedSessionId, { force: true })
            }
          }}
        />
      )
    }

    if (activeTab.kind === 'activity') {
      return (
        <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载执行动态…" />}>
          <WorkbenchActivityView
            key={`${selectedProject.id}:${projectScopedSessionId ?? 'none'}`}
            scopedSession={scopedSession}
            onOpenWorkspacePath={handleActivityOpenWorkspacePath}
            onMarkdownLinkClick={handleActivityMarkdownClick}
            onBackToHub={() => setActiveTab(selectedProject.id, 'builtin:hub')}
          />
        </Suspense>
      )
    }

    if (activeTab.kind === 'plugins') {
      // Rendered in persistent keep-alive slot below so active plugin <webview> never reloads
      return null
    }

    if (activeTab.kind === 'files') {
      return (
        <VirtualizedFileTree
          key={selectedProject.id}
          projectId={selectedProject.id}
          projectName={selectedProject.name}
          projectRootPath={effectiveProjectRootPath}
          worktreePath={selectedWorktreePath}
          treeByDir={projectState?.treeByDir ?? {}}
          expandedDirs={projectState?.expandedDirs ?? {}}
          loadingDirs={projectState?.loadingDirs ?? {}}
          dirErrors={projectState?.dirErrors ?? {}}
          vcsStatus={projectState?.vcsStatus ?? []}
          hasScopedSession={alignedSessionId !== null}
          sessionDiffs={alignedSessionId ? sessionDiffs : []}
          activeFileRelPath={activeFileRelPath}
          revealRequest={projectState?.revealRequest ?? null}
          onRevealConsumed={handleRevealConsumed}
          onRevealNotFound={handleRevealNotFound}
          onOpenRootMenu={(e) => {
            e.preventDefault()
            const canOpenInExplorer = !caps.isRemote && typeof transport.openLocalPath === 'function'
            openMenu({
              x: e.clientX,
              y: e.clientY,
              title: effectiveProjectRootPath,
              items: [
                {
                  id: 'open-root-ide',
                  label: formatExternalIdeMenuLabel(null),
                  hint: caps.canOpenExternalIde ? undefined : '远端策略禁用',
                  disabled: !caps.canOpenExternalIde,
                  onSelect: () => {
                    if (!caps.canOpenExternalIde) return
                    void launchExternalIde({ projectId: selectedProject.id, ...worktreeIdeExtra })
                  }
                },
                {
                  id: 'open-root-explorer',
                  label: OPEN_IN_EXPLORER_LABEL,
                  hint: canOpenInExplorer ? undefined : '仅本地桌面端可用',
                  disabled: !canOpenInExplorer,
                  onSelect: () => {
                    if (!canOpenInExplorer) return
                    openLocalDirectoryInExplorer(effectiveProjectRootPath)
                  }
                }
              ]
            })
          }}
          onOpenFileMenu={openFileIdeContextMenu}
          onOpenRootInIde={() => {
            if (!caps.canOpenExternalIde) return
            void launchExternalIde({ projectId: selectedProject.id, ...worktreeIdeExtra })
          }}
          canOpenExternalIde={caps.canOpenExternalIde}
          externalIdeReason={caps.externalIdeReason}
          onRefreshTree={async () => {
            await refreshDirectoryTree(selectedProject.id)
            if (selectedProject.vcsType !== 'none') {
              void refreshVcs(selectedProject.id)
            }
            if (selectedProject.vcsType === 'git') {
              void refreshProjectWorktrees(selectedProject.id, {
                includeStatus: false,
                silent: true
              }).catch(() => undefined)
            }
            if (projectScopedSessionId) {
              refreshSessionDiffs(projectScopedSessionId)
            }
          }}
          onRefreshDir={(relDir) => void loadDirectory(selectedProject.id, relDir).catch(() => {})}
          onCollapseDir={(relDir) => collapseDirectory(selectedProject.id, relDir)}
          onCollapseAll={() => collapseAllDirectories(selectedProject.id)}
          onToggleDir={(relPath) => void toggleDirectory(selectedProject.id, relPath)}
          onRetryDir={(relPath) => void loadDirectory(selectedProject.id, relPath).catch(() => {})}
          onOpenPreview={(relPath) => safeOpenFilePreview(selectedProject.id, relPath)}
          onOpenDiff={(relPath) =>
            void safeOpenDiffTab(selectedProject.id, relPath, {
              sessionId: alignedSessionId,
              source: alignedSessionId ? 'session' : 'vcs'
            })
          }
          onOpenBlame={(relPath) =>
            void loadFileHistoryAndBlame(selectedProject.id, relPath).catch((err) => {
              pushToast({
                message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
                tone: 'error',
                durationMs: 3400
              })
            })
          }
          onRevealFile={handleRevealFile}
          pendingReviewCommentCount={projectReviewComments.length}
          dispatchingReviewComments={dispatchingReviewComments}
          onDispatchAllReviewComments={handleDispatchAllProjectReviewComments}
        />
      )
    }

    if (activeTab.kind === 'vcs') {
      return (
        <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载版本控制…" />}>
          <VcsPanel key={selectedProject.id} projectId={selectedProject.id} />
        </Suspense>
      )
    }

    if (activeTab.kind === 'terminal') {
      // Rendered in persistent hidden/visible keep-alive slots below to preserve xterm scrollback & TUI state
      return null
    }

    if (activeTab.kind === 'diff-hub') {
      return (
        <div className="diff-empty-state">
          <div className="workbench-empty-icon">
            <FileDiff size={22} />
          </div>
          <div className="diff-empty-title">暂无已打开的 Diff 或文件预览</div>
          <p className="diff-empty-desc">
            从文件树、VCS 改动列表或对话中的文件链接点击任意文件，即可在此以多标签页审阅 Diff 与只读代码。
          </p>
          <div className="diff-empty-actions">
            <button
              type="button"
              className="primary"
              onClick={() => setActiveTab(selectedProject.id, 'builtin:files')}
            >
              <FolderTree size={13} />
              打开文件树
            </button>
            {selectedProject.vcsType !== 'none' && (
              <button
                type="button"
                className="ghost"
                onClick={() => setActiveTab(selectedProject.id, 'builtin:vcs')}
              >
                <GitBranch size={13} />
                查看 VCS 改动
              </button>
            )}
          </div>
          {projectScopedSessionId !== null && sessionDiffs.length > 0 && (
            <div className="diff-empty-session-card">
              <div className="diff-empty-session-header">
                <span>
                  当前会话变更文件 ({visibleHubSessionDiffs.length}
                  {hideHubTestFiles && hubTestFileCount > 0 ? `/${sessionDiffs.length}` : ''})
                </span>
                <div className="file-tree-changed-header-actions">
                  <label
                    className={`diff-hide-tests-chip ${hideHubTestFiles ? 'is-active' : ''}`}
                    title={
                      hubTestFileCount > 0
                        ? `勾选隐藏测试文件（共 ${hubTestFileCount} 个测试文件，匹配 *.test.* / *.spec.* / tests/ / __tests__/ 等）`
                        : '勾选隐藏测试文件（当前列表暂无测试文件，勾选后新出现的测试文件也会自动隐藏）'
                    }
                  >
                    <input
                      type="checkbox"
                      className="diff-hide-tests-checkbox"
                      checked={hideHubTestFiles}
                      onChange={(e) => setHideHubTestFiles(e.target.checked)}
                    />
                    <span>隐藏测试文件 ({hubTestFileCount})</span>
                  </label>
                  {projectReviewComments.length > 0 && (
                    <button
                      type="button"
                      className="diff-review-capsule diff-review-capsule--compact"
                      disabled={dispatchingReviewComments}
                      onClick={() => void handleDispatchAllProjectReviewComments('send')}
                    >
                      <MessageSquareText size={11} />
                      <span>待发批注 ({projectReviewComments.length})</span>
                    </button>
                  )}
                </div>
              </div>
              <div className="diff-empty-session-list">
                {visibleHubSessionDiffs.length === 0 ? (
                  <div className="diff-file-switcher-empty">
                    当前 {sessionDiffs.length} 个变更均为测试文件（已隐藏）
                  </div>
                ) : (
                  visibleHubSessionDiffs.slice(0, 8).map((item) => {
                    const fileName = item.relPath.split('/').pop() ?? item.relPath
                    const extTone = getFileExtensionTone(fileName)
                    return (
                      <button
                        key={`empty-session-diff:${item.relPath}`}
                        type="button"
                        className="diff-empty-session-row"
                        title={`打开 ${item.relPath} 的内联 Diff`}
                        onContextMenu={(e) => openFileIdeContextMenu(e, item.relPath, { line: 1 })}
                        onClick={() =>
                          void safeOpenDiffTab(selectedProject.id, item.relPath, {
                            sessionId: projectScopedSessionId,
                            source: 'session'
                          })
                        }
                      >
                        <FileCode2 size={13} className={`file-icon-tone file-icon-tone--${extTone}`} />
                        <span className="ellipsis diff-empty-session-path">{item.relPath}</span>
                        <span className="file-tree-changed-stats">
                          {item.statsSkipped ? (
                            <span className="badge">大文件</span>
                          ) : !item.hasBaseline ? (
                            <span
                              className="badge"
                              title="并发修改或缺少会话基线，仅只读审阅"
                            >
                              只读
                            </span>
                          ) : (
                            <>
                              {item.addedLineCount > 0 && (
                                <span className="diff-stat-add">+{item.addedLineCount}</span>
                              )}
                              {item.removedLineCount > 0 && (
                                <span className="diff-stat-del">-{item.removedLineCount}</span>
                              )}
                            </>
                          )}
                        </span>
                      </button>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>
      )
    }

    if (activeTab.kind === 'preview' && activeTab.relPath) {
      const previewCacheKey = resolvePreviewTabCacheKey(activeTab)
      const file = previewCacheKey ? projectState?.fileContentByPath[previewCacheKey] : undefined
      const effectivePreviewWorktreePath = activeTab.isExternal
        ? null
        : activeTab.worktreePath !== undefined
          ? activeTab.worktreePath
          : selectedWorktreePath
      if (!file) {
        return (
          <div className="workbench-rehydrate-state">
            {rehydrateError ? (
              <div className="workbench-rehydrate-card workbench-rehydrate-card--error">
                <AlertTriangle size={18} />
                <span>恢复预览失败：{rehydrateError}</span>
                <button type="button" className="primary" onClick={handleRetryRehydrate}>
                  <RefreshCw size={12} />
                  重试
                </button>
              </div>
            ) : (
              <div className="workbench-rehydrate-card">
                <Loader2 size={16} className="spin" />
                <span>正在加载文件内容...</span>
              </div>
            )}
          </div>
        )
      }
      if (file.isBinary) {
        if (file.imagePreview) {
          return (
            <ImageFilePreview
              key={`${selectedProject.id}:${activeTab.id}`}
              file={file}
              tab={activeTab}
              onRefresh={() =>
                refreshFilePreview(selectedProject.id, file.relPath, {
                  isExternal: Boolean(activeTab.isExternal || file.isExternal),
                  worktreePath: effectivePreviewWorktreePath
                })
              }
              onOpenFileMenu={openFileIdeContextMenu}
              onOpenLocalPath={
                typeof transport.openLocalPath === 'function' ? handleOpenLocalPath : undefined
              }
              onRevealInTree={() => handleRevealFile(file.relPath)}
              onOpenDiff={() =>
                void safeOpenDiffTab(selectedProject.id, file.relPath, {
                  sessionId: alignedSessionId,
                  source: alignedSessionId ? 'session' : 'vcs'
                })
              }
              onOpenBlame={() =>
                void loadFileHistoryAndBlame(selectedProject.id, file.relPath).catch((err) => {
                  pushToast({
                    message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
                    tone: 'error',
                    durationMs: 3400
                  })
                })
              }
              {...fileChatBridgeProps}
            />
          )
        }
        if (file.richPreview) {
          return (
            <RichFilePreview
              key={`${selectedProject.id}:${activeTab.id}`}
              projectId={selectedProject.id}
              worktreePath={effectivePreviewWorktreePath}
              file={file}
              tab={activeTab}
              onRefresh={() =>
                refreshFilePreview(selectedProject.id, file.relPath, {
                  isExternal: Boolean(activeTab.isExternal || file.isExternal),
                  worktreePath: effectivePreviewWorktreePath
                })
              }
              onOpenFileMenu={openFileIdeContextMenu}
              onOpenLocalPath={
                typeof transport.openLocalPath === 'function' ? handleOpenLocalPath : undefined
              }
              onRevealInTree={() => handleRevealFile(file.relPath)}
              onOpenBlame={() =>
                void loadFileHistoryAndBlame(selectedProject.id, file.relPath).catch((err) => {
                  pushToast({
                    message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
                    tone: 'error',
                    durationMs: 3400
                  })
                })
              }
              {...fileChatBridgeProps}
            />
          )
        }
        const canOpenNative = Boolean(file.absPath && typeof transport.openLocalPath === 'function')
        return (
          <div
            className="workbench-rehydrate-state"
            onContextMenu={(e) =>
              openFileIdeContextMenu(e, file.relPath, {
                isExternal: Boolean(activeTab.isExternal || file.isExternal),
                absPath: file.absPath
              })
            }
          >
            <div className="workbench-rehydrate-card workbench-rehydrate-card--binary">
              <span>二进制文件（{file.isExternal ? file.absPath : file.relPath}），不支持文本预览。</span>
              {canOpenNative && (
                <div className="workbench-rehydrate-binary-actions">
                  <button
                    type="button"
                    className="primary"
                    onClick={() => handleOpenLocalPath(file.absPath)}
                  >
                    <ExternalLink size={12} />
                    用系统默认应用打开
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => handleOpenLocalPath(file.absPath, { revealInFolder: true })}
                  >
                    <FolderOpen size={12} />
                    {OPEN_IN_EXPLORER_LABEL}
                  </button>
                </div>
              )}
            </div>
          </div>
        )
      }
      const scrollSnap = projectState?.tabScrollById[activeTab.id]
      return (
        <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载代码预览…" />}>
          <ReadOnlyCodePreview
            key={`${selectedProject.id}:${activeTab.id}`}
            projectId={selectedProject.id}
            worktreePath={effectivePreviewWorktreePath}
            file={file}
            tab={activeTab}
            lineWrap={editorLineWrap}
            onToggleLineWrap={toggleEditorLineWrap}
            onRefresh={() =>
              refreshFilePreview(selectedProject.id, file.relPath, {
                isExternal: Boolean(activeTab.isExternal || file.isExternal),
                worktreePath: effectivePreviewWorktreePath
              })
            }
            initialScrollTop={scrollSnap?.scrollTop ?? 0}
            initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
            onScrollChange={(top, left) => setTabScroll(selectedProject.id, activeTab.id, top, left)}
            onConsumeJump={handleConsumeJump}
            onOpenFileMenu={openFileIdeContextMenu}
            onOpenInIde={(line) => {
              if (!caps.canOpenExternalIde) return
              void launchExternalIde({
                projectId: selectedProject.id,
                relPath: file.relPath,
                line,
                column: 1,
                ...worktreeIdeExtra
              })
            }}
            onOpenLinkedFile={(relPath, range) =>
              safeOpenFilePreview(selectedProject.id, relPath, range)
            }
            onOpenExternalLinkedFile={(rawHref) =>
              safeOpenExternalFilePreview(selectedProject.id, rawHref)
            }
            onOpenLocalPath={
              typeof transport.openLocalPath === 'function' ? handleOpenLocalPath : undefined
            }
            onRevealInTree={() => handleRevealFile(file.relPath)}
            canOpenExternalIde={caps.canOpenExternalIde}
            externalIdeReason={caps.externalIdeReason}
            isDetachedWindow={isDetachedWindow}
            isRemote={caps.isRemote}
            canQuickEditRemote={caps.canQuickEdit}
            onOpenDiff={() =>
              void safeOpenDiffTab(selectedProject.id, file.relPath, {
                sessionId: alignedSessionId,
                source: alignedSessionId ? 'session' : 'vcs'
              })
            }
            onOpenBlame={() =>
              void loadFileHistoryAndBlame(selectedProject.id, file.relPath).catch((err) => {
                pushToast({
                  message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
                  tone: 'error',
                  durationMs: 3400
                })
              })
            }
            {...fileChatBridgeProps}
          />
        </Suspense>
      )
    }

    if (activeTab.kind === 'diff' && activeTab.relPath) {
      const scrollSnap = projectState?.tabScrollById[activeTab.id]

      // Case A: Commit historical file diff (read-only, governed by unified 5-slot Diff LRU)
      if (activeTab.commitRev) {
        const key = makeCommitDiffViewKey(activeTab.commitRev, activeTab.relPath)
        const view = projectState?.diffViewByKey[key]
        if (!view) {
          return renderDiffRehydrateSkeleton(activeTab.relPath, rehydrateError)
        }
        return (
          <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载 Diff 视图…" />}>
            <CodeMirrorDiffView
              key={`${selectedProject.id}:${activeTab.id}`}
              projectId={selectedProject.id}
              relPath={activeTab.relPath}
              view={view}
              readOnlyCommitDiff
              isDetachedWindow={isDetachedWindow}
              onOpenCommentFile={(nextRelPath) =>
                safeOpenDiffTab(selectedProject.id, nextRelPath, {
                  sessionId: projectScopedSessionId,
                  source: projectScopedSessionId ? 'session' : 'vcs'
                })
              }
              onDispatchReviewComments={handleDispatchReviewComments}
              lineWrap={editorLineWrap}
              onToggleLineWrap={toggleEditorLineWrap}
              collapseUnchanged={diffCollapseUnchanged}
              onToggleCollapseUnchanged={toggleDiffCollapseUnchanged}
              initialScrollTop={scrollSnap?.scrollTop ?? 0}
              initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
              onScrollChange={(top, left) =>
                setTabScroll(selectedProject.id, activeTab.id, top, left)
              }
              onOpenInExternalIde={(line) =>
                void launchExternalIde({
                  projectId: selectedProject.id,
                  relPath: activeTab.relPath!,
                  line: line ?? 1,
                  column: 1,
                  ...worktreeIdeExtra
                })
              }
              onRevealInTree={() => handleRevealFile(activeTab.relPath!)}
              onHeaderContextMenu={(e, line, extraItems) =>
                openFileIdeContextMenu(e, activeTab.relPath!, { line: line ?? 1, extraItems })
              }
              allowExternalIde={caps.canOpenExternalIde}
              externalIdeDisabledReason={caps.externalIdeReason}
              {...fileChatBridgeProps}
            />
          </Suspense>
        )
      }

      // Case B: Working tree / Session Baseline live Diff (canonical binding shared with rehydrateDiffTab)
      const binding = resolveEffectiveDiffBinding({
        baselineSource: activeTab.baselineSource,
        baselineSessionId: activeTab.baselineSessionId,
        validSessionIds: validProjectSessionIds,
        fallbackSessionId: projectScopedSessionId
      })
      const effectiveSessionId = binding.effectiveSessionId
      const source = binding.effectiveSource
      const switchableSessionId = effectiveSessionId ?? projectScopedSessionId
      const tabSessionTitle =
        sessions.find(
          (s) => s.id === (effectiveSessionId ?? switchableSessionId) && s.projectId === selectedProject.id
        )?.title ?? null
      const key = makeDiffViewKey(activeTab.relPath, source, effectiveSessionId)
      const view = projectState?.diffViewByKey[key]
      if (!view) {
        return renderDiffRehydrateSkeleton(activeTab.relPath, rehydrateError)
      }

      const relPath = activeTab.relPath
      const diffMutationHandlers = buildWorkbenchDiffMutationHandlers({
        selectedProject,
        relPath,
        activeTabId: activeTab.id,
        view,
        source,
        effectiveSessionId,
        projectScopedSessionId,
        worktreeIdeExtra,
        updateDiffView,
        refreshDiffTab,
        refreshSessionDiffs,
        refreshVcsStatusSilently
      })
      return (
        <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载 Diff 视图…" />}>
          <CodeMirrorDiffView
            key={`${selectedProject.id}:${activeTab.id}`}
            projectId={selectedProject.id}
            relPath={relPath}
            view={view}
            isDetachedWindow={isDetachedWindow}
            sessionId={switchableSessionId}
            sessionTitle={tabSessionTitle}
            onOpenCommentFile={(nextRelPath) =>
              safeOpenDiffTab(selectedProject.id, nextRelPath, {
                sessionId: switchableSessionId,
                source: switchableSessionId ? 'session' : 'vcs'
              })
            }
            onDispatchReviewComments={handleDispatchReviewComments}
            entryHunk={activeTab.jumpNonce !== activeTab.jumpConsumedNonce ? activeTab.entryHunk : undefined}
            onEntryHunkConsumed={() => {
              if (activeTab.jumpNonce !== undefined) handleConsumeJump(activeTab.jumpNonce)
            }}
            sessionChangedFiles={projectScopedSessionId ? sessionDiffs : undefined}
            onSelectChangedFile={
              projectScopedSessionId
                ? (nextRelPath, entryHunk) =>
                    safeOpenDiffTab(
                      selectedProject.id,
                      nextRelPath,
                      {
                        sessionId: projectScopedSessionId,
                        source: 'session'
                      },
                      entryHunk
                    )
                : undefined
            }
            lineWrap={editorLineWrap}
            onToggleLineWrap={toggleEditorLineWrap}
            collapseUnchanged={diffCollapseUnchanged}
            onToggleCollapseUnchanged={toggleDiffCollapseUnchanged}
            initialScrollTop={scrollSnap?.scrollTop ?? 0}
            initialScrollLeft={scrollSnap?.scrollLeft ?? 0}
            onScrollChange={(top, left) =>
              setTabScroll(selectedProject.id, activeTab.id, top, left)
            }
            onChangeBaselineSource={(nextSource) =>
              refreshDiffTab(selectedProject.id, relPath, {
                sessionId: nextSource === 'session' ? switchableSessionId : null,
                source: nextSource
              })
            }
            onAcceptHunk={diffMutationHandlers.onAcceptHunk}
            onRevertHunk={diffMutationHandlers.onRevertHunk}
            onAcceptAll={diffMutationHandlers.onAcceptAll}
            onRevertAll={diffMutationHandlers.onRevertAll}
            onUndo={diffMutationHandlers.onUndo}
            onRefresh={diffMutationHandlers.onRefresh}
            onOpenInExternalIde={(line) =>
              void launchExternalIde({
                projectId: selectedProject.id,
                relPath,
                line: line ?? 1,
                column: 1,
                ...worktreeIdeExtra
              })
            }
            onRevealInTree={() => handleRevealFile(relPath)}
            onHeaderContextMenu={(e, line, extraItems) =>
              openFileIdeContextMenu(e, relPath, { line: line ?? 1, extraItems })
            }
            allowRevert={caps.canDiscardOrRevert}
            revertDisabledReason={caps.discardReason}
            allowExternalIde={caps.canOpenExternalIde}
            externalIdeDisabledReason={caps.externalIdeReason}
            {...fileChatBridgeProps}
          />
        </Suspense>
      )
    }

    return null
  }

  const hasAnyDiffConflict = closableTabs.some((tab) => {
    if (tab.kind !== 'diff') return false
    const cacheKey = resolveTabDiffCacheKey(tab)
    const loadedView = cacheKey ? projectState?.diffViewByKey[cacheKey] : undefined
    const meta = projectState?.diffMetaByTabId[tab.id]
    return Boolean(loadedView?.externalConflict ?? meta?.externalConflict)
  })

  return (
    <section className={`panel right-workbench ${isHubActive ? 'is-hub-active' : ''}`}>
      <WorkbenchWorktreeBar
        project={selectedProject}
        worktrees={projectWorktrees}
        selectedWorktreePath={selectedWorktreePath}
        onSelectWorktree={(wtPath) => setSelectedWorktree(selectedProject.id, wtPath)}
        onOpenManager={!isDetachedWindow ? () => openWorktreeManager(selectedProject.id) : undefined}
      />
      {/* Row 1: Compact Focus Navigation (shown when drilled into a tool view; hidden on Hub overview) */}
      {!isHubActive && (
        <WorkbenchPrimaryTabBar
          projectId={selectedProject.id}
          visibleBuiltinTabs={visibleBuiltinTabs}
          closableTabs={closableTabs}
          activeSectionId={activeSectionId}
          hasAnyDiffConflict={hasAnyDiffConflict}
          enabledPluginCount={enabledPluginCount}
          scopedActiveActivityCount={scopedActiveActivityCount}
          scopedTotalActivityCount={scopedTotalActivityCount}
          shortcuts={shortcuts}
          showDetachedPopout={showDetachedPopout}
          onBackToHub={() => setActiveTab(selectedProject.id, 'builtin:hub')}
          onSelectPrimaryTab={handleSelectPrimaryTab}
          onActivateTab={setActiveTab}
          onTabContextMenu={handleTabContextMenu}
          onOpenDetachedWindow={handleOpenDetachedWindow}
        />
      )}

      <div key="workbench-body" className="right-workbench-body">
        {isDiffSectionActive ? (
          <div className="diff-workspace-pane">
            {/* Row 2: Secondary Multi-Tab Strip for Diff & File Preview tabs (mirroring TerminalPanel) */}
            <WorkbenchDocTabBar
              projectId={selectedProject.id}
              closableTabs={closableTabs}
              activeTabId={activeTabId}
              isDiffSectionActive={isDiffSectionActive}
              disambigLabels={disambigLabels}
              projectState={projectState}
              quickEditDrafts={quickEditDrafts}
              shortcuts={shortcuts}
              resolveTabDiffCacheKey={resolveTabDiffCacheKey}
              onActivateTab={setActiveTab}
              onCloseTab={closeTab}
              onCloseAllClosableTabs={closeAllClosableTabs}
              onTabContextMenu={handleTabContextMenu}
            />
            <div className="diff-workspace-stage">{renderActiveContent()}</div>
          </div>
        ) : (
          renderActiveContent()
        )}
        {effectiveMountedTerminalProjectIds.map((pid) => {
          const isTerminalVisible = selectedProject.id === pid && activeTab?.kind === 'terminal'
          return (
            <div
              key={`terminal-keepalive:${pid}`}
              className="terminal-keepalive-slot"
              style={{ display: isTerminalVisible ? 'flex' : 'none' }}
              aria-hidden={!isTerminalVisible}
            >
              <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载终端…" />}>
                <TerminalPanel
                  projectId={pid}
                  visible={isWorkbenchVisible && isTerminalVisible}
                  activateNonce={terminalActivateNonceByProject[pid] ?? 0}
                />
              </Suspense>
            </div>
          )
        })}
        {/* Persistent embedded GlobalPluginDock slot — keeps active <webview> mounted across project/tab switches */}
        {pluginDockKeepAliveSlot}
      </div>
    </section>
  )
}
