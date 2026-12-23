import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { FileDiffView, Project, SubagentWorkItem } from '@shared/types'
import { useVisibleBackgroundTasks } from '../../hooks/useSessionActivity'
import { makeDiffViewKey, useWorkbenchStore } from '../../stores/workbenchStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { isBackgroundTaskActive } from '../../utils/backgroundTaskHelpers'
import { quickEditLifecycle } from '../../stores/quickEditLifecycle'
import { useSubagentPanelStore } from '../../utils/subagentPanelStore'
import type { WorkbenchSyncStoreActions } from './useWorkbenchSync'

const EMPTY_SUBAGENTS: readonly SubagentWorkItem[] = []

/**
 * Thin action adapter for RightWorkbench so RightWorkbench stays focused on layout/composition
 * without repeating ~30 Zustand action selectors and `useWorkbenchSync` action memoization.
 */
export function useRightWorkbenchActions() {
  const storeActions = useWorkbenchStore(
    useShallow((s) => ({
      setSelectedWorktree: s.setSelectedWorktree,
      handleWorktreeRemoved: s.handleWorktreeRemoved,
      toggleEditorLineWrap: s.toggleEditorLineWrap,
      toggleDiffCollapseUnchanged: s.toggleDiffCollapseUnchanged,
      refreshSessionDiffs: s.refreshSessionDiffs,
      ensureProject: s.ensureProject,
      setActiveTab: s.setActiveTab,
      setTabScroll: s.setTabScroll,
      markTabJumpConsumed: s.markTabJumpConsumed,
      loadDirectory: s.loadDirectory,
      refreshDirectoryTree: s.refreshDirectoryTree,
      toggleDirectory: s.toggleDirectory,
      collapseDirectory: s.collapseDirectory,
      collapseAllDirectories: s.collapseAllDirectories,
      revealFileInTree: s.revealFileInTree,
      clearRevealRequest: s.clearRevealRequest,
      openFilePreview: s.openFilePreview,
      openExternalFilePreview: s.openExternalFilePreview,
      refreshFilePreview: s.refreshFilePreview,
      rehydratePreviewTab: s.rehydratePreviewTab,
      openDiffTab: s.openDiffTab,
      refreshDiffTab: s.refreshDiffTab,
      rehydrateDiffTab: s.rehydrateDiffTab,
      updateDiffView: s.updateDiffView,
      refreshVcs: s.refreshVcs,
      refreshVcsStatusSilently: s.refreshVcsStatusSilently,
      setVcsSubTab: s.setVcsSubTab,
      loadFileHistoryAndBlame: s.loadFileHistoryAndBlame,
      setActiveTerminal: s.setActiveTerminal
    }))
  )

  const actions = useMemo(
    () => ({
      ...storeActions,
      closeTab: (projectId: string, tabId: string) =>
        quickEditLifecycle.requestCloseTab(projectId, tabId),
      closeOtherTabs: (projectId: string, keepTabId: string) =>
        quickEditLifecycle.requestCloseOtherTabs(projectId, keepTabId),
      closeTabsToRight: (projectId: string, fromTabId: string) =>
        quickEditLifecycle.requestCloseTabsToRight(projectId, fromTabId),
      closeAllClosableTabs: (projectId: string) =>
        quickEditLifecycle.requestCloseAllClosableTabs(projectId)
    }),
    [storeActions]
  )

  const syncActions = useMemo<WorkbenchSyncStoreActions>(
    () => ({
      ensureProject: actions.ensureProject,
      setActiveTab: actions.setActiveTab,
      closeTab: actions.closeTab,
      setVcsSubTab: actions.setVcsSubTab,
      setSelectedWorktree: actions.setSelectedWorktree,
      handleWorktreeRemoved: actions.handleWorktreeRemoved,
      loadDirectory: actions.loadDirectory,
      refreshDirectoryTree: actions.refreshDirectoryTree,
      refreshVcs: actions.refreshVcs,
      refreshVcsStatusSilently: actions.refreshVcsStatusSilently,
      refreshSessionDiffs: actions.refreshSessionDiffs,
      refreshDiffTab: actions.refreshDiffTab,
      rehydratePreviewTab: actions.rehydratePreviewTab,
      rehydrateDiffTab: actions.rehydrateDiffTab,
      markTabJumpConsumed: actions.markTabJumpConsumed,
      clearRevealRequest: actions.clearRevealRequest,
      revealFileInTree: actions.revealFileInTree,
      openFilePreview: actions.openFilePreview,
      openExternalFilePreview: actions.openExternalFilePreview,
      openDiffTab: actions.openDiffTab
    }),
    [actions]
  )

  return { actions, syncActions }
}

/**
 * Aggregates live subagent & background-task badge counts for the primary workbench tab bar.
 */
export function useRightWorkbenchActivityCounts(params: {
  isDetachedWindow: boolean
  projectScopedSessionId: string | null
}): { scopedActiveActivityCount: number; scopedTotalActivityCount: number } {
  const { isDetachedWindow, projectScopedSessionId } = params
  const scopedSubagents = useSubagentPanelStore((s) =>
    !isDetachedWindow && projectScopedSessionId
      ? s.bySession[projectScopedSessionId]?.snapshot?.subagents ?? EMPTY_SUBAGENTS
      : EMPTY_SUBAGENTS
  )
  const scopedBackgroundTasks = useVisibleBackgroundTasks(
    !isDetachedWindow ? projectScopedSessionId : null
  )
  const scopedActiveActivityCount = useMemo(() => {
    const activeSubs = scopedSubagents.filter(
      (item) => item.status === 'running' || item.status === 'starting'
    ).length
    const activeTasks = scopedBackgroundTasks.filter((t) =>
      isBackgroundTaskActive(t.status)
    ).length
    return activeSubs + activeTasks
  }, [scopedSubagents, scopedBackgroundTasks])
  const scopedTotalActivityCount = scopedSubagents.length + scopedBackgroundTasks.length

  return { scopedActiveActivityCount, scopedTotalActivityCount }
}

export interface BuildDiffMutationHandlersInput {
  selectedProject: Pick<Project, 'id' | 'vcsType'>
  relPath: string
  activeTabId: string
  view: FileDiffView
  source: 'session' | 'vcs'
  effectiveSessionId: string | null
  projectScopedSessionId: string | null
  worktreeIdeExtra: { worktreePath?: string }
  updateDiffView: (projectId: string, key: string, view: FileDiffView, tabId?: string) => void
  refreshDiffTab: (
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: 'session' | 'vcs' }
  ) => Promise<void>
  refreshSessionDiffs: (sessionId: string | null, opts?: { force?: boolean }) => void
  refreshVcsStatusSilently: (projectId: string) => Promise<void>
}

export interface WorkbenchDiffMutationHandlers {
  onAcceptHunk?: (hunkIndex: number) => Promise<void>
  onRevertHunk: (hunkIndex: number) => Promise<void>
  onAcceptAll?: () => Promise<void>
  onRevertAll: () => Promise<void>
  onUndo: () => Promise<void>
  onRefresh: () => Promise<void>
}

/**
 * Builds guarded Session/VCS Diff mutation callbacks for an active live Diff tab.
 */
export function buildWorkbenchDiffMutationHandlers(
  input: BuildDiffMutationHandlersInput
): WorkbenchDiffMutationHandlers {
  const {
    selectedProject,
    relPath,
    activeTabId,
    view,
    source,
    effectiveSessionId,
    projectScopedSessionId,
    worktreeIdeExtra,
    updateDiffView,
    refreshDiffTab,
    refreshSessionDiffs,
    refreshVcsStatusSilently
  } = input

  const guardOpts = {
    expectedProjectId: selectedProject.id,
    expectedBaselineSha256: view.baselineSha256,
    expectedDiskSha256: view.diskSha256
  }

  const applyDiffMutationResult = (nextView: FileDiffView, diffSource: 'session' | 'vcs') => {
    updateDiffView(
      selectedProject.id,
      makeDiffViewKey(relPath, diffSource, effectiveSessionId),
      nextView,
      activeTabId
    )
    refreshSessionDiffs(projectScopedSessionId, { force: true })
    if (selectedProject.vcsType !== 'none') {
      void refreshVcsStatusSilently(selectedProject.id)
    }
  }

  return {
    onAcceptHunk:
      source === 'session'
        ? async (hunkIndex) => {
            if (!effectiveSessionId) return
            const res = await transport.acceptDiffHunk(effectiveSessionId, relPath, hunkIndex, {
              ...guardOpts,
              expectedHunkId: view.hunks[hunkIndex]?.id
            })
            applyDiffMutationResult(res.view, 'session')
          }
        : undefined,
    onRevertHunk: async (hunkIndex) => {
      if (source === 'vcs') {
        const res = await transport.revertVcsDiffHunk(selectedProject.id, relPath, hunkIndex, {
          expectedBaselineSha256: view.baselineSha256,
          expectedDiskSha256: view.diskSha256,
          expectedHunkId: view.hunks[hunkIndex]?.id,
          ...worktreeIdeExtra
        })
        applyDiffMutationResult(res.view, 'vcs')
        return
      }
      if (!effectiveSessionId) return
      const res = await transport.revertDiffHunk(effectiveSessionId, relPath, hunkIndex, {
        ...guardOpts,
        expectedHunkId: view.hunks[hunkIndex]?.id
      })
      applyDiffMutationResult(res.view, 'session')
    },
    onAcceptAll:
      source === 'session'
        ? async () => {
            if (!effectiveSessionId) return
            const res = await transport.acceptAllDiff(effectiveSessionId, relPath, guardOpts)
            applyDiffMutationResult(res.view, 'session')
          }
        : undefined,
    onRevertAll: async () => {
      if (source === 'vcs') {
        const res = await transport.revertAllVcsDiff(selectedProject.id, relPath, {
          expectedBaselineSha256: view.baselineSha256,
          expectedDiskSha256: view.diskSha256,
          ...worktreeIdeExtra
        })
        applyDiffMutationResult(res.view, 'vcs')
        return
      }
      if (!effectiveSessionId) return
      const res = await transport.revertAllDiff(effectiveSessionId, relPath, guardOpts)
      applyDiffMutationResult(res.view, 'session')
    },
    onUndo: async () => {
      if (source === 'vcs') {
        const res = await transport.undoVcsDiffAction(selectedProject.id, relPath, {
          expectedBaselineSha256: view.baselineSha256,
          expectedDiskSha256: view.diskSha256,
          expectedUndoId: view.latestUndoId ?? undefined,
          ...worktreeIdeExtra
        })
        applyDiffMutationResult(res.view, 'vcs')
        return
      }
      if (!effectiveSessionId) return
      const res = await transport.undoDiffAction(effectiveSessionId, relPath, {
        ...guardOpts,
        expectedUndoId: view.latestUndoId ?? undefined
      })
      applyDiffMutationResult(res.view, 'session')
    },
    onRefresh: async () => {
      await refreshDiffTab(selectedProject.id, relPath, {
        sessionId: effectiveSessionId,
        source
      })
      refreshSessionDiffs(projectScopedSessionId, { force: true })
    }
  }
}
