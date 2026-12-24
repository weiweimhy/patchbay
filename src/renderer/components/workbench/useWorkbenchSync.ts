import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  resolveTabIndexTarget,
  stepCyclicIndex,
  type ShortcutSettings
} from '@shared/shortcuts'
import type {
  DetachedWindowTab,
  DiffReviewDispatchMode,
  FileDiffSummary,
  Project,
  Session,
  WorktreeInfo
} from '@shared/types'
import {
  classifyMarkdownHref,
  handleMarkdownLink,
  isLikelyExternalLocalHref,
  openExternalHref
} from '../../hooks/markdownLink'
import { pushToast } from '../../stores/toastStore'
import {
  makeCommitDiffViewKey,
  makeDiffViewKey,
  resolvePreviewTabCacheKey,
  useWorkbenchStore,
  type ProjectWorkbenchState,
  type VcsSubTabKind,
  type WorkbenchStoreState,
  type WorkbenchTab
} from '../../stores/workbenchStore'
import { transport } from '../../transport/ElectronIpcTransport'
import {
  classifySessionDiffRefreshTrigger,
  LIVE_DIFF_REFRESH_DEBOUNCE_MS
} from '../../utils/chatPaneHelpers'
import { copyToClipboard } from '../../utils/clipboard'
import {
  diffReviewCommentsStore,
  formatDiffReviewCommentsMarkdown,
  type DiffReviewComment
} from '../../utils/diffReviewCommentsStore'
import { hasBlockingModalOpen } from '../../utils/modalOverlay'
import {
  useSubagentPanelStore,
  type ActivitySelectionTarget
} from '../../utils/subagentPanelStore'
import { resolveEffectiveDiffBinding } from '../../utils/workbenchHelpers'
import { resolveWorkbenchSubTabAction } from '../../utils/workbenchShortcuts'
import {
  normalizeWorktreePathForCompare,
  resolveSessionWorktreeAutoFollow,
  resolveWorktreeScopeFallback,
  type SessionWorktreeSyncCursor
} from '../../utils/worktreeHelpers'

export type WorkbenchSyncStoreActions = Omit<
  Pick<
    WorkbenchStoreState,
    | 'ensureProject'
    | 'setActiveTab'
    | 'closeTab'
    | 'setVcsSubTab'
    | 'setSelectedWorktree'
    | 'handleWorktreeRemoved'
    | 'loadDirectory'
    | 'refreshDirectoryTree'
    | 'refreshVcs'
    | 'refreshVcsStatusSilently'
    | 'refreshSessionDiffs'
    | 'refreshDiffTab'
    | 'rehydratePreviewTab'
    | 'rehydrateDiffTab'
    | 'markTabJumpConsumed'
    | 'clearRevealRequest'
    | 'revealFileInTree'
    | 'openFilePreview'
    | 'openExternalFilePreview'
    | 'openDiffTab'
  >,
  'closeTab'
> & {
  closeTab: (projectId: string, tabId: string) => void | Promise<unknown>
}

export interface UseWorkbenchSyncParams {
  projects: readonly Project[]
  selectedProject: Project | null
  selectedProjectId: string | null
  selectedWorktreePath: string | null
  projectWorktrees: readonly WorktreeInfo[] | undefined
  scopedSession: Session | null
  projectState: ProjectWorkbenchState | undefined
  projectScopedSessionId: string | null
  validProjectSessionIds: Set<string>
  activeTab: WorkbenchTab | undefined
  activeTabId: string
  closableTabs: readonly WorkbenchTab[]
  isWorkbenchVisible: boolean
  isDiffSectionActive: boolean
  isDetachedWindow: boolean
  shortcuts: ShortcutSettings
  sessionDiffs: readonly FileDiffSummary[]
  projectReviewComments: readonly DiffReviewComment[]
  refreshProjectWorktrees?: (
    projectId: string,
    opts?: { includeStatus?: boolean }
  ) => Promise<WorktreeInfo[]>
  actions: WorkbenchSyncStoreActions
}

export interface UseWorkbenchSyncResult {
  rehydrateError: string | null
  handleRetryRehydrate: () => void
  effectiveMountedTerminalProjectIds: string[]
  terminalActivateNonceByProject: Record<string, number>
  handleSelectPrimaryTab: (projectId: string, tab: WorkbenchTab) => void
  dispatchingReviewComments: boolean
  handleDispatchReviewComments: (
    mode: DiffReviewDispatchMode,
    markdown: string,
    commentIds: string[]
  ) => Promise<boolean>
  handleDispatchAllProjectReviewComments: (mode: DiffReviewDispatchMode) => Promise<void>
  refreshSessionDiffs: (sessionId: string | null, opts?: { force?: boolean }) => void
  safeOpenFilePreview: (
    projectId: string,
    relPath: string,
    range?: { startLine?: number; endLine?: number }
  ) => void
  handleOpenLocalPath: (
    absPath: string,
    opts?: { revealInFolder?: boolean; literalPath?: boolean }
  ) => void
  safeOpenExternalFilePreview: (projectId: string, rawHref: string) => Promise<void>
  safeOpenDiffTab: (
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: 'session' | 'vcs' },
    entryHunk?: 'first' | 'last'
  ) => Promise<void>
  handleConsumeJump: (nonce: number) => void
  handleRevealConsumed: () => void
  handleRevealNotFound: (relPath: string) => void
  handleRevealFile: (relPath: string) => void
  resolveTabDiffCacheKey: (tab: WorkbenchTab) => string | null
  handleOpenDetachedWindow: () => void
  handleOpenReviewFromHub: () => void
  handleOpenActivityFromHub: (target?: ActivitySelectionTarget) => void
  handleActivityOpenWorkspacePath: (
    rawPath: string,
    opts?: { startLine?: number; endLine?: number }
  ) => void
  handleActivityMarkdownClick: (e: React.MouseEvent<HTMLDivElement>) => void
}

export function useWorkbenchSync({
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
  actions
}: UseWorkbenchSyncParams): UseWorkbenchSyncResult {
  const {
    ensureProject,
    setActiveTab,
    closeTab,
    setVcsSubTab,
    setSelectedWorktree,
    handleWorktreeRemoved,
    loadDirectory,
    refreshDirectoryTree,
    refreshVcs,
    refreshVcsStatusSilently,
    refreshSessionDiffs: refreshStoreSessionDiffs,
    refreshDiffTab,
    rehydratePreviewTab,
    rehydrateDiffTab,
    markTabJumpConsumed,
    clearRevealRequest,
    revealFileInTree,
    openFilePreview,
    openExternalFilePreview,
    openDiffTab
  } = actions

  const [rehydrateError, setRehydrateError] = useState<string | null>(null)
  const [rehydrateNonce, setRehydrateNonce] = useState(0)
  const [mountedTerminalProjectIds, setMountedTerminalProjectIds] = useState<string[]>([])
  const [terminalActivateNonceByProject, setTerminalActivateNonceByProject] = useState<
    Record<string, number>
  >({})
  const [dispatchingReviewComments, setDispatchingReviewComments] = useState(false)

  const vcsInitScopeByProjectRef = useRef<Map<string, string>>(new Map())
  const worktreeInitRequestedRef = useRef<Set<string>>(new Set())
  const lastSyncedSessionWorktreeRef = useRef<SessionWorktreeSyncCursor | null>(null)
  const notifiedDowngradeTabsRef = useRef<Set<string>>(new Set())
  const dispatchingCommentsRef = useRef(false)
  const mountedRef = useRef(true)
  const lastRehydrateTargetRef = useRef('')
  const failedRehydrateAttemptRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleDispatchReviewComments = useCallback(
    async (mode: DiffReviewDispatchMode, markdown: string, commentIds: string[]): Promise<boolean> => {
      if (!selectedProject || commentIds.length === 0 || !markdown.trim() || dispatchingCommentsRef.current) {
        return false
      }
      dispatchingCommentsRef.current = true
      setDispatchingReviewComments(true)
      try {
        if (isDetachedWindow) {
          if (typeof transport.dispatchDiffReviewAction !== 'function') {
            pushToast({
              message: '当前运行环境不支持跨窗回发批注，批注草稿已保留',
              tone: 'warn',
              durationMs: 3200
            })
            return false
          }
          const res = await transport.dispatchDiffReviewAction({
            projectId: selectedProject.id,
            sessionId: projectScopedSessionId,
            mode,
            markdown,
            commentIds
          })
          if (!res.delivered) {
            pushToast({
              message: res.message ?? '未能将批注送达主窗口目标会话，批注草稿已保留',
              tone: 'warn',
              durationMs: 3600
            })
            return false
          }
          // Only remove locally on `send` (core.startPromptAsync already succeeded);
          // for `insert`, primary window removes comments after actually appending into composer draft.
          if (mode === 'send') {
            diffReviewCommentsStore.getState().removeCommentsByIds(selectedProject.id, commentIds)
          }
          pushToast({
            message:
              mode === 'send'
                ? `已将 ${commentIds.length} 条审阅批注发送至主窗口活跃会话`
                : `已向主窗口投递 ${commentIds.length} 条审阅批注，写入输入框后自动清理草稿`,
            tone: 'success',
            durationMs: 2800
          })
          return true
        }

        if (!projectScopedSessionId) {
          pushToast({
            message: '当前项目暂无活跃会话，请先选中或新建会话后再回发批注（批注草稿已保留）',
            tone: 'warn',
            durationMs: 3400
          })
          return false
        }

        const outcome = await diffReviewCommentsStore.getState().dispatchComposerAction({
          projectId: selectedProject.id,
          sessionId: projectScopedSessionId,
          mode,
          markdown,
          commentIds
        })
        if (!outcome.ok && outcome.reason === 'unhandled') {
          pushToast({
            message: outcome.message ?? '主对话面板未就绪，批注草稿已保留',
            tone: 'warn',
            durationMs: 3400
          })
        }
        return outcome.ok
      } catch (err) {
        pushToast({
          message: `回发批注失败（批注已保留）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3600
        })
        return false
      } finally {
        dispatchingCommentsRef.current = false
        if (mountedRef.current) {
          setDispatchingReviewComments(false)
        }
      }
    },
    [selectedProject, isDetachedWindow, projectScopedSessionId]
  )

  const handleDispatchAllProjectReviewComments = useCallback(
    async (mode: DiffReviewDispatchMode) => {
      if (projectReviewComments.length === 0 || dispatchingCommentsRef.current) return
      const markdown = formatDiffReviewCommentsMarkdown(projectReviewComments)
      const ids = projectReviewComments.map((c) => c.id)
      await handleDispatchReviewComments(mode, markdown, ids)
    },
    [projectReviewComments, handleDispatchReviewComments]
  )

  const safeOpenFilePreview = useCallback(
    (projectId: string, relPath: string, range?: { startLine?: number; endLine?: number }) => {
      void openFilePreview(projectId, relPath, range).catch((err) => {
        pushToast({
          message: `打开文件预览失败（${relPath}）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      })
    },
    [openFilePreview]
  )

  const handleOpenLocalPath = useCallback(
    (absPath: string, opts?: { revealInFolder?: boolean; literalPath?: boolean }) => {
      if (typeof transport.openLocalPath !== 'function') {
        pushToast({
          message: '当前环境不支持直接打开宿主机本地文件',
          tone: 'warn',
          durationMs: 3000
        })
        return
      }
      void transport
        .openLocalPath(absPath, { ...opts, literalPath: opts?.literalPath ?? true })
        .then((res) => {
          if (res.mode === 'reveal') {
            pushToast({
              message: `已在资源管理器中定位：${res.absPath}`,
              tone: 'info',
              durationMs: 2400
            })
          }
        })
        .catch((err) => {
          pushToast({
            message: `打开本地文件失败：${err instanceof Error ? err.message : String(err)}`,
            tone: 'error',
            durationMs: 3400
          })
        })
    },
    []
  )

  const safeOpenExternalFilePreview = useCallback(
    async (projectId: string, rawHref: string) => {
      if (typeof transport.readExternalFile !== 'function') {
        throw new Error('当前环境不支持打开工作区外本地文件')
      }
      const content = await openExternalFilePreview(projectId, rawHref, {
        openTabWhenBinary: false
      })
      const hasRichInline = Boolean(
        content.imagePreview || (content.richPreview && content.richPreview.kind !== 'binary-hex')
      )
      if (content.isBinary && !hasRichInline && typeof transport.openLocalPath === 'function') {
        const res = await transport.openLocalPath(content.absPath)
        pushToast({
          message:
            res.mode === 'reveal'
              ? `已在资源管理器中定位：${res.absPath}`
              : `已使用系统默认应用打开：${res.absPath}`,
          tone: 'info',
          durationMs: 2600
        })
      }
    },
    [openExternalFilePreview]
  )

  const safeOpenDiffTab = useCallback(
    (
      projectId: string,
      relPath: string,
      opts: { sessionId?: string | null; source: 'session' | 'vcs' },
      entryHunk?: 'first' | 'last'
    ) =>
      openDiffTab(projectId, relPath, opts, entryHunk).catch((err) => {
        pushToast({
          message: `打开 Diff 失败（${relPath}）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      }),
    [openDiffTab]
  )

  // Fetch current session changed-files overview strictly when projectScopedSessionId !== null
  const refreshSessionDiffs = useCallback(
    (sessionId: string | null, opts?: { force?: boolean }) => {
      if (!sessionId) return
      void refreshStoreSessionDiffs(sessionId, opts)
    },
    [refreshStoreSessionDiffs]
  )

  useEffect(() => {
    refreshSessionDiffs(projectScopedSessionId)
  }, [projectScopedSessionId, refreshSessionDiffs])

  // Auto-refresh session changed-files overview (and active session Diff tab) on mutating tool completions and turn end
  useEffect(() => {
    if (!projectScopedSessionId || !selectedProjectId) return
    let cancelled = false
    let liveTimer: ReturnType<typeof setTimeout> | null = null
    const triggerRefresh = () => {
      if (cancelled) return
      void refreshStoreSessionDiffs(projectScopedSessionId, { force: true })
        .then(() => {
          if (cancelled) return
          const projState = useWorkbenchStore.getState().byProject[selectedProjectId]
          const curTab = projState?.tabs.find((t) => t.id === projState.activeTabId)
          if (
            curTab &&
            curTab.kind === 'diff' &&
            !curTab.commitRev &&
            curTab.relPath &&
            (curTab.baselineSource ?? 'session') === 'session' &&
            (curTab.baselineSessionId ?? projectScopedSessionId) === projectScopedSessionId
          ) {
            void refreshDiffTab(selectedProjectId, curTab.relPath, {
              sessionId: projectScopedSessionId,
              source: 'session'
            }).catch(() => {})
          }
        })
        .catch(() => {})
    }
    const unsubscribe = transport.subscribeSessionEvents((envelope) => {
      if (cancelled || envelope.sessionId !== projectScopedSessionId) return
      const trigger = classifySessionDiffRefreshTrigger(envelope.event)
      if (!trigger) return
      if (trigger === 'immediate') {
        if (liveTimer !== null) {
          clearTimeout(liveTimer)
          liveTimer = null
        }
        triggerRefresh()
        return
      }
      if (liveTimer !== null) {
        clearTimeout(liveTimer)
      }
      liveTimer = setTimeout(() => {
        liveTimer = null
        triggerRefresh()
      }, LIVE_DIFF_REFRESH_DEBOUNCE_MS)
    })
    return () => {
      cancelled = true
      if (liveTimer !== null) clearTimeout(liveTimer)
      unsubscribe()
    }
  }, [projectScopedSessionId, selectedProjectId, refreshStoreSessionDiffs, refreshDiffTab])

  // Universal configurable sub-tab shortcuts for Diff/Preview & VCS (Terminal handles its own when visible)
  useEffect(() => {
    if (!selectedProject || !isWorkbenchVisible) return
    if (activeTab?.kind === 'terminal') return
    const surface = isDiffSectionActive ? 'diff' : activeTab?.kind === 'vcs' ? 'vcs' : null
    if (!surface) return

    const vcsOrder: readonly VcsSubTabKind[] = ['status', 'log', 'history']
    const onKeyDown = (e: KeyboardEvent) => {
      const hasBlockingModal = hasBlockingModalOpen()
      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const targetInTerminal = Boolean(targetEl?.closest('.xterm, .terminal-panel'))
      const targetInQuickEditEditor = Boolean(
        targetEl?.closest('[data-quick-edit-active="1"] .cm-editor')
      )
      const targetInEditable =
        !targetInTerminal &&
        Boolean(
          targetEl &&
            (targetEl.isContentEditable ||
              targetEl.closest('input, textarea, select, [contenteditable="true"]'))
        )
      const targetInWorkbenchOrBody =
        !targetEl ||
        targetEl === document.body ||
        targetEl === document.documentElement ||
        Boolean(targetEl.closest('.right-workbench, .pane-slot-right, .detached-workbench-shell'))

      const action = resolveWorkbenchSubTabAction({
        shortcuts,
        event: {
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          repeat: e.repeat,
          defaultPrevented: e.defaultPrevented
        },
        surface,
        hasBlockingModal,
        targetInEditable,
        targetInQuickEditEditor,
        targetInTerminal,
        targetInWorkbenchOrBody
      })
      if (!action) return

      if (surface === 'diff') {
        if (action.type === 'tab-close') {
          if (!activeTab || activeTab.id.startsWith('builtin:')) return
          e.preventDefault()
          e.stopPropagation()
          void closeTab(selectedProject.id, activeTab.id)
          return
        }
        if (closableTabs.length === 0) return
        if (action.type === 'tab-next' || action.type === 'tab-prev') {
          e.preventDefault()
          e.stopPropagation()
          const curIdx = closableTabs.findIndex((t) => t.id === activeTabId)
          const nextIdx = stepCyclicIndex(
            curIdx,
            closableTabs.length,
            action.type === 'tab-next' ? 'next' : 'prev'
          )
          const nextTab = closableTabs[nextIdx]
          if (nextTab) setActiveTab(selectedProject.id, nextTab.id)
          return
        }
        if (action.type === 'tab-index') {
          const targetTab = resolveTabIndexTarget(closableTabs, action.target)
          if (!targetTab) return
          e.preventDefault()
          e.stopPropagation()
          setActiveTab(selectedProject.id, targetTab.id)
        }
        return
      }

      // VCS sub-tabs (status / log / history)
      if (action.type === 'tab-next' || action.type === 'tab-prev') {
        e.preventDefault()
        e.stopPropagation()
        const curSub = projectState?.vcsSubTab ?? 'status'
        const curIdx = vcsOrder.indexOf(curSub)
        const nextIdx = stepCyclicIndex(
          curIdx,
          vcsOrder.length,
          action.type === 'tab-next' ? 'next' : 'prev'
        )
        const nextSub = vcsOrder[nextIdx]
        if (nextSub) setVcsSubTab(selectedProject.id, nextSub)
        return
      }
      if (action.type === 'tab-index') {
        const targetSub = resolveTabIndexTarget(vcsOrder, action.target)
        if (!targetSub) return
        e.preventDefault()
        e.stopPropagation()
        setVcsSubTab(selectedProject.id, targetSub)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    selectedProject,
    isWorkbenchVisible,
    activeTab,
    activeTabId,
    isDiffSectionActive,
    closableTabs,
    projectState?.vcsSubTab,
    shortcuts,
    setActiveTab,
    closeTab,
    setVcsSubTab
  ])

  // Keep visited project TerminalPanels mounted across tab/project switches; dispose only on project removal
  useEffect(() => {
    if (!selectedProjectId || activeTab?.kind !== 'terminal') return
    setMountedTerminalProjectIds((prev) =>
      prev.includes(selectedProjectId) ? prev : [...prev, selectedProjectId]
    )
  }, [selectedProjectId, activeTab?.kind])

  useEffect(() => {
    const validIds = new Set(projects.map((p) => p.id))
    setMountedTerminalProjectIds((prev) => {
      const next = prev.filter((id) => validIds.has(id))
      return next.length === prev.length ? prev : next
    })
    setTerminalActivateNonceByProject((prev) => {
      let changed = false
      const next: Record<string, number> = {}
      for (const [id, nonce] of Object.entries(prev)) {
        if (validIds.has(id)) {
          next[id] = nonce
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [projects])

  const handleSelectPrimaryTab = useCallback(
    (projectId: string, tab: WorkbenchTab) => {
      setActiveTab(projectId, tab.id)
      if (tab.kind === 'terminal') {
        setTerminalActivateNonceByProject((prev) => ({
          ...prev,
          [projectId]: (prev[projectId] ?? 0) + 1
        }))
      }
    },
    [setActiveTab]
  )

  const effectiveMountedTerminalProjectIds = useMemo(() => {
    if (
      selectedProject &&
      activeTab?.kind === 'terminal' &&
      !mountedTerminalProjectIds.includes(selectedProject.id)
    ) {
      return [...mountedTerminalProjectIds, selectedProject.id]
    }
    return mountedTerminalProjectIds
  }, [mountedTerminalProjectIds, selectedProject, activeTab?.kind])

  // Lazily fetch Git Worktrees for the selected project so RightWorkbench switcher works even without LeftSidebar or an active session
  useEffect(() => {
    if (!selectedProject || selectedProject.vcsType !== 'git' || !refreshProjectWorktrees) return
    if (projectWorktrees !== undefined) return
    if (worktreeInitRequestedRef.current.has(selectedProject.id)) return
    worktreeInitRequestedRef.current.add(selectedProject.id)
    void refreshProjectWorktrees(selectedProject.id, { includeStatus: false }).catch(() => undefined)
  }, [selectedProject, projectWorktrees, refreshProjectWorktrees])

  // Auto-follow session Worktree scope on session switch while preserving manual override & zero-session independence (Invariant #2)
  useEffect(() => {
    const decision = resolveSessionWorktreeAutoFollow({
      projectId: selectedProjectId,
      scopedSession,
      projectWorktrees,
      lastSynced: lastSyncedSessionWorktreeRef.current
    })
    lastSyncedSessionWorktreeRef.current = decision.nextLastSynced
    if (decision.shouldSync && selectedProjectId) {
      setSelectedWorktree(selectedProjectId, decision.nextWorktreePath)
    }
  }, [selectedProjectId, scopedSession, projectWorktrees, setSelectedWorktree])

  // Smoothly fall back to main repository and prune stale tabs if the selected Worktree disappears
  useEffect(() => {
    if (!selectedProjectId) return
    const fallback = resolveWorktreeScopeFallback(selectedWorktreePath, projectWorktrees)
    if (!fallback.shouldFallback || !fallback.removedPath) return
    const changed = handleWorktreeRemoved(selectedProjectId, fallback.removedPath)
    if (changed) {
      pushToast({
        message: '所选 Worktree 已移除或目录缺失，已自动切回主仓库',
        tone: 'info',
        durationMs: 2800
      })
    }
  }, [selectedProjectId, selectedWorktreePath, projectWorktrees, handleWorktreeRemoved])

  // Load or refresh project directory tree on project or worktree selection (decoupled from active session)
  useEffect(() => {
    if (!selectedProjectId) return
    const ensured = ensureProject(selectedProjectId)
    const hasRestoredExpandedDirs = Object.values(ensured.expandedDirs).some(Boolean)
    if (hasRestoredExpandedDirs) {
      void refreshDirectoryTree(selectedProjectId).catch(() => {
        // Errors surfaced inside VirtualizedFileTree via dirErrors
      })
    } else {
      void loadDirectory(selectedProjectId, '').catch(() => {
        // Error surfaced inside VirtualizedFileTree via dirErrors['']
      })
    }
  }, [selectedProjectId, selectedWorktreePath, ensureProject, loadDirectory, refreshDirectoryTree])

  // Lazily warm VCS status once per active (VCS project, worktree scope) so file tree dots and branch badge appear immediately
  useEffect(() => {
    if (!selectedProject || selectedProject.vcsType === 'none') return
    const scopeKey = `${selectedProject.id}\0${normalizeWorktreePathForCompare(selectedWorktreePath)}`
    if (vcsInitScopeByProjectRef.current.get(selectedProject.id) === scopeKey) return
    vcsInitScopeByProjectRef.current.set(selectedProject.id, scopeKey)
    void refreshVcs(selectedProject.id)
  }, [selectedProject, selectedWorktreePath, refreshVcs])

  // Refresh VCS status & branch silently when the window regains focus (e.g. after switching branches externally)
  useEffect(() => {
    if (!selectedProject || selectedProject.vcsType === 'none') return
    let lastRefreshAt = 0
    const handleFocus = () => {
      const now = Date.now()
      if (now - lastRefreshAt < 2000) return
      lastRefreshAt = now
      void refreshVcsStatusSilently(selectedProject.id)
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [selectedProject, refreshVcsStatusSilently])

  // Compute targeted readiness booleans so unrelated map mutations never re-trigger or storm rehydration
  const activePreviewCacheKey = activeTab ? resolvePreviewTabCacheKey(activeTab) : null
  const activePreviewReady = Boolean(
    activePreviewCacheKey && projectState?.fileContentByPath[activePreviewCacheKey]
  )
  const selectedProjectIdForTab = selectedProject?.id ?? null
  const activeTabIdForRehydrate = activeTab?.id ?? null
  const activeTabKind = activeTab?.kind
  const activeTabRelPath = activeTab?.relPath
  const activeTabWorktreeKey = normalizeWorktreePathForCompare(activeTab?.worktreePath)
  const activeTabCommitRev = activeTab?.commitRev
  const activeTabBaselineSource = activeTab?.baselineSource
  const activeTabBaselineSessionId = activeTab?.baselineSessionId

  const activeDiffTarget = useMemo(() => {
    if (!selectedProjectIdForTab || !activeTabIdForRehydrate || activeTabKind !== 'diff' || !activeTabRelPath) {
      return null
    }
    if (activeTabCommitRev) {
      return {
        key: makeCommitDiffViewKey(activeTabCommitRev, activeTabRelPath),
        downgradedToVcs: false
      }
    }
    const binding = resolveEffectiveDiffBinding({
      baselineSource: activeTabBaselineSource,
      baselineSessionId: activeTabBaselineSessionId,
      validSessionIds: validProjectSessionIds,
      fallbackSessionId: projectScopedSessionId
    })
    return {
      key: makeDiffViewKey(activeTabRelPath, binding.effectiveSource, binding.effectiveSessionId),
      downgradedToVcs: binding.downgradedToVcs
    }
  }, [
    selectedProjectIdForTab,
    activeTabIdForRehydrate,
    activeTabKind,
    activeTabRelPath,
    activeTabCommitRev,
    activeTabBaselineSource,
    activeTabBaselineSessionId,
    validProjectSessionIds,
    projectScopedSessionId
  ])
  const activeDiffReady = Boolean(
    activeDiffTarget &&
      projectState?.diffViewByKey[activeDiffTarget.key] &&
      !activeDiffTarget.downgradedToVcs
  )
  const rehydrateTargetKey =
    selectedProjectIdForTab && activeTabIdForRehydrate
      ? `${selectedProjectIdForTab}|${normalizeWorktreePathForCompare(selectedWorktreePath)}|${activeTabIdForRehydrate}|${activeTabRelPath ?? ''}|${activeTabWorktreeKey}|${activeTabCommitRev ?? ''}|${activeTabBaselineSource ?? ''}|${activeTabBaselineSessionId ?? ''}|${activeDiffTarget?.key ?? ''}|${activeDiffTarget?.downgradedToVcs ? '1' : '0'}`
      : ''
  const rehydrateAttemptKey = `${rehydrateTargetKey}|${rehydrateNonce}`

  // Lazy rehydration when switching back to an LRU-evicted or restored Diff / Preview tab
  useEffect(() => {
    if (lastRehydrateTargetRef.current !== rehydrateTargetKey) {
      lastRehydrateTargetRef.current = rehydrateTargetKey
      failedRehydrateAttemptRef.current = null
      setRehydrateError(null)
    }
    if (!selectedProjectIdForTab || !activeTabIdForRehydrate) return

    if (activeTabKind === 'preview' && activeTabRelPath) {
      if (activePreviewReady) {
        failedRehydrateAttemptRef.current = null
        setRehydrateError(null)
        return
      }
      if (failedRehydrateAttemptRef.current === rehydrateAttemptKey) return
      let cancelled = false
      void rehydratePreviewTab(selectedProjectIdForTab, activeTabIdForRehydrate).catch((err) => {
        if (!cancelled) {
          failedRehydrateAttemptRef.current = rehydrateAttemptKey
          setRehydrateError(err instanceof Error ? err.message : String(err))
        }
      })
      return () => {
        cancelled = true
      }
    }

    if (activeTabKind === 'diff' && activeTabRelPath && activeDiffTarget) {
      if (activeDiffTarget.downgradedToVcs) {
        const noticeKey = `${selectedProjectIdForTab}:${activeTabIdForRehydrate}:${activeTabBaselineSessionId ?? 'none'}`
        if (!notifiedDowngradeTabsRef.current.has(noticeKey)) {
          notifiedDowngradeTabsRef.current.add(noticeKey)
          pushToast({
            message: '原归属会话已删除，已自动降级为 VCS HEAD/BASE 对比',
            tone: 'info',
            durationMs: 3200
          })
        }
      }

      if (activeDiffReady) {
        failedRehydrateAttemptRef.current = null
        setRehydrateError(null)
        return
      }
      if (failedRehydrateAttemptRef.current === rehydrateAttemptKey) return
      let cancelled = false
      void rehydrateDiffTab(selectedProjectIdForTab, activeTabIdForRehydrate, projectScopedSessionId, {
        validSessionIds: validProjectSessionIds
      }).catch((err) => {
        if (!cancelled) {
          failedRehydrateAttemptRef.current = rehydrateAttemptKey
          setRehydrateError(err instanceof Error ? err.message : String(err))
        }
      })
      return () => {
        cancelled = true
      }
    }
  }, [
    selectedProjectIdForTab,
    activeTabIdForRehydrate,
    activeTabKind,
    activeTabRelPath,
    activeTabBaselineSessionId,
    activePreviewReady,
    activeDiffReady,
    activeDiffTarget,
    rehydrateTargetKey,
    rehydrateAttemptKey,
    projectScopedSessionId,
    validProjectSessionIds,
    rehydratePreviewTab,
    rehydrateDiffTab
  ])

  const handleRetryRehydrate = useCallback(() => {
    failedRehydrateAttemptRef.current = null
    setRehydrateError(null)
    setRehydrateNonce((n) => n + 1)
  }, [])

  const handleConsumeJump = useCallback(
    (nonce: number) => {
      if (!selectedProject || !activeTab) return
      markTabJumpConsumed(selectedProject.id, activeTab.id, nonce)
    },
    [selectedProject, activeTab, markTabJumpConsumed]
  )

  const handleRevealConsumed = useCallback(() => {
    if (!selectedProject) return
    clearRevealRequest(selectedProject.id)
  }, [selectedProject, clearRevealRequest])

  const handleRevealNotFound = useCallback((relPath: string) => {
    const normalized = relPath.replace(/\\/g, '/')
    const isParentVcsFile = normalized === '..' || normalized.startsWith('../')
    pushToast({
      message: isParentVcsFile
        ? `文件位于当前项目根目录之外（上级仓库目录）：${relPath}`
        : `文件树中未找到：${relPath}（可能已被删除或被目录过滤忽略）`,
      tone: 'warn',
      durationMs: 3000
    })
  }, [])

  const handleRevealFile = useCallback(
    (relPath: string) => {
      if (!selectedProject) return
      void revealFileInTree(selectedProject.id, relPath).then((found) => {
        if (!found) {
          handleRevealNotFound(relPath)
        }
      })
    },
    [selectedProject, revealFileInTree, handleRevealNotFound]
  )

  const resolveTabDiffCacheKey = useCallback(
    (tab: WorkbenchTab): string | null => {
      if (tab.kind !== 'diff' || !tab.relPath) return null
      if (tab.commitRev) {
        return makeCommitDiffViewKey(tab.commitRev, tab.relPath)
      }
      const binding = resolveEffectiveDiffBinding({
        baselineSource: tab.baselineSource,
        baselineSessionId: tab.baselineSessionId,
        validSessionIds: validProjectSessionIds,
        fallbackSessionId: projectScopedSessionId
      })
      return makeDiffViewKey(tab.relPath, binding.effectiveSource, binding.effectiveSessionId)
    },
    [validProjectSessionIds, projectScopedSessionId]
  )

  const handleOpenDetachedWindow = useCallback(() => {
    if (!selectedProject) return
    const targetTab: DetachedWindowTab =
      activeTab?.kind === 'diff' || activeTab?.kind === 'diff-hub'
        ? 'diff'
        : activeTab?.kind === 'preview'
          ? 'preview'
          : activeTab?.kind === 'vcs'
            ? 'vcs'
            : activeTab?.kind === 'terminal'
              ? 'terminal'
              : 'files'
    void transport
      .openDetachedWindow({
        role: 'workbench',
        projectId: selectedProject.id,
        sessionId: projectScopedSessionId,
        tab: targetTab,
        relPath:
          activeTab?.kind === 'diff' || activeTab?.kind === 'preview'
            ? activeTab.relPath ?? null
            : null
      })
      .catch((err) => {
        pushToast({
          message: `弹出独立审阅窗失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3200
        })
      })
  }, [selectedProject, activeTab, projectScopedSessionId])

  const handleOpenReviewFromHub = useCallback(() => {
    if (!selectedProject) return
    if (closableTabs.length > 0) {
      const target =
        projectState?.lastActiveDocTabId &&
        closableTabs.some((t) => t.id === projectState.lastActiveDocTabId)
          ? projectState.lastActiveDocTabId
          : closableTabs[closableTabs.length - 1].id
      setActiveTab(selectedProject.id, target)
      return
    }
    if (sessionDiffs.length > 0) {
      void safeOpenDiffTab(selectedProject.id, sessionDiffs[0].relPath, {
        sessionId: projectScopedSessionId,
        source: 'session'
      })
      return
    }
    const firstVcs = projectState?.vcsStatus?.[0]
    if (firstVcs) {
      void safeOpenDiffTab(selectedProject.id, firstVcs.relPath, {
        sessionId: null,
        source: 'vcs'
      })
      return
    }
    setActiveTab(selectedProject.id, 'builtin:diff')
  }, [
    selectedProject,
    closableTabs,
    projectState?.lastActiveDocTabId,
    projectState?.vcsStatus,
    sessionDiffs,
    projectScopedSessionId,
    setActiveTab,
    safeOpenDiffTab
  ])

  const handleOpenActivityFromHub = useCallback(
    (target?: ActivitySelectionTarget) => {
      if (!selectedProject) return
      if (projectScopedSessionId && target) {
        useSubagentPanelStore.getState().selectActivityTarget(projectScopedSessionId, target)
      }
      setActiveTab(selectedProject.id, 'builtin:activity')
    },
    [selectedProject, projectScopedSessionId, setActiveTab]
  )

  const handleActivityOpenWorkspacePath = useCallback(
    (rawPath: string, opts?: { startLine?: number; endLine?: number }) => {
      const classified = classifyMarkdownHref(rawPath)
      if (classified.kind === 'external' || classified.kind === 'mailto') {
        openExternalHref(classified.target)
        return
      }
      if (!selectedProject) return
      void (selectedWorktreePath
        ? transport.resolveWorkspaceLink(selectedProject.id, rawPath, selectedWorktreePath)
        : transport.resolveWorkspaceLink(selectedProject.id, rawPath)
      )
        .then((resolved) => {
          if (!resolved?.relPath) {
            if (
              isLikelyExternalLocalHref(rawPath) &&
              typeof transport.readExternalFile === 'function'
            ) {
              return safeOpenExternalFilePreview(selectedProject.id, rawPath)
            }
            pushToast({
              message: `未能定位工作区文件：${rawPath}`,
              tone: 'warn',
              durationMs: 2600
            })
            return
          }
          void safeOpenFilePreview(selectedProject.id, resolved.relPath, opts)
        })
        .catch((err) => {
          pushToast({
            message: `打开文件预览失败：${err instanceof Error ? err.message : String(err)}`,
            tone: 'error',
            durationMs: 2800
          })
        })
    },
    [selectedProject, selectedWorktreePath, safeOpenExternalFilePreview, safeOpenFilePreview]
  )

  const handleActivityMarkdownClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const targetEl = e.target as HTMLElement | null
      const collapseBtn = targetEl?.closest(
        'button[data-toggle-code-collapse="1"]'
      ) as HTMLButtonElement | null
      if (collapseBtn) {
        e.preventDefault()
        e.stopPropagation()
        const block = collapseBtn.closest('.md-code-block')
        if (block) {
          const nextCollapsed = block.classList.toggle('is-collapsed')
          const lineCount = collapseBtn.dataset.lineCount || ''
          const suffix = lineCount ? `（共 ${lineCount} 行）` : ''
          collapseBtn.textContent = nextCollapsed
            ? `展开全部代码${suffix}`
            : `收起代码${suffix}`
          collapseBtn.setAttribute('aria-expanded', String(!nextCollapsed))
        }
        return
      }
      const copyBtn = targetEl?.closest('button[data-copy-code="1"]') as HTMLButtonElement | null
      if (copyBtn) {
        e.preventDefault()
        e.stopPropagation()
        const codeText =
          copyBtn.closest('.md-code-block')?.querySelector('pre code')?.textContent ?? ''
        if (codeText) {
          void copyToClipboard(codeText).then((ok) => {
            if (ok) {
              const orig = copyBtn.textContent
              copyBtn.textContent = '已复制 ✓'
              copyBtn.classList.add('copied')
              window.setTimeout(() => {
                copyBtn.textContent = orig || '复制'
                copyBtn.classList.remove('copied')
              }, 1500)
            } else {
              pushToast({
                message: '复制代码失败：剪贴板不可用',
                tone: 'error',
                durationMs: 2200
              })
            }
          })
        }
        return
      }
      void handleMarkdownLink(
        e,
        selectedProject?.id,
        (relPath, range) => {
          if (!selectedProject) return
          void safeOpenFilePreview(selectedProject.id, relPath, range)
        },
        selectedProject
          ? {
              openExternalFile: (rawHref) => safeOpenExternalFilePreview(selectedProject.id, rawHref),
              ...(selectedWorktreePath ? { worktreePath: selectedWorktreePath } : {})
            }
          : undefined
      ).catch((err) => {
        pushToast({
          message: `无法打开链接：${err instanceof Error ? err.message : String(err)}`,
          tone: 'warn',
          durationMs: 2600
        })
      })
    },
    [selectedProject, selectedWorktreePath, safeOpenFilePreview, safeOpenExternalFilePreview]
  )

  return {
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
  }
}
