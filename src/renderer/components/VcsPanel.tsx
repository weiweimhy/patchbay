import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/08-vcs-terminal.css'
import { useShallow } from 'zustand/react/shallow'
import { GitBranch, RefreshCw, Undo2, X } from 'lucide-react'
import type { VcsCommit, VcsFileDiff, VcsFileStatus, VcsKind } from '@shared/types'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  buildDiscardConfirmCopy,
  buildExpandAllChangesConfirmCopy,
  buildPaginatedVcsStatusRows,
  countTestFiles,
  filterVcsCommits,
  findExactCommitDiffForPath,
  findMatchingCommitForBlame,
  findUntrackedSelectedForSvn,
  getCommitSubmitDisabledReason,
  getDiscardBlockReason,
  getHiddenSelectedVcsPaths,
  hasRestorableDiscardBackups,
  isTestFilePath,
  partitionDiscardTargets,
  removeHiddenSelectedVcsPaths,
  runUndoDiscardBackups,
  stepChangeListLimit,
  toggleSelectVcsPaths,
  VCS_CHANGE_LIST_PAGE_SIZE
} from '../utils/vcsUiHelpers'
import { VcsChangesSection } from './vcs/VcsChangesSection'
import { VcsCommitLogSection, VcsHistorySection } from './vcs/VcsHistorySection'

interface VcsPanelProps {
  projectId: string
}

const EMPTY_STRING_LIST: string[] = []
const EMPTY_COMMIT_DIFF_CACHE: Record<string, VcsFileDiff[]> = {}
const EMPTY_VCS_STATUS: VcsFileStatus[] = []
const EMPTY_VCS_LOG: VcsCommit[] = []
const EMPTY_DISCARD_BACKUPS: never[] = []
const VCS_AUTO_REFRESH_TTL_MS = 15_000
const lastVcsAutoRefreshAtByProject = new Map<string, number>()

export const VcsPanel: React.FC<VcsPanelProps> = ({ projectId }) => {
  const projectRootPath = useWorkspaceStore(
    (s) => s.projects.find((item) => item.id === projectId)?.rootPath ?? ''
  )
  const projectScopedSessionId = useWorkspaceStore(
    (s) =>
      s.sessions.find((item) => item.id === s.activeSessionId && item.projectId === projectId)
        ?.id ?? null
  )
  const caps = useRemoteCapabilities()
  const {
    vcsBranch,
    subTab,
    selectedFiles,
    statusFilter,
    logSearch,
    commitMessage,
    selectedCommitRev,
    undoBarDismissed,
    commitDiffCache,
    vcsKind,
    statusItems,
    logItems,
    vcsLogHasMore,
    vcsError,
    fileHistory,
    fileHistoryLoading,
    fileHistoryError,
    fileHistoryTargetPath,
    lastDiscardBackups,
    refreshVcs,
    loadMoreVcsLog,
    openDiffTab,
    openCommitFileDiffTab,
    loadFileHistoryAndBlame,
    setVcsSubTab,
    setVcsSelectedFiles,
    setVcsCommitMessage,
    setVcsStatusFilter,
    setVcsLogSearch,
    setVcsSelectedCommitRev,
    setVcsUndoBarDismissed,
    cacheVcsCommitDiff,
    touchVcsCommitDiffCache,
    setLastDiscardBackups
  } = useWorkbenchStore(
    useShallow((s) => {
      const state = s.byProject[projectId]
      return {
        vcsBranch: state?.vcsBranch ?? null,
        subTab: state?.vcsSubTab ?? ('status' as const),
        selectedFiles: state?.vcsSelectedFiles ?? EMPTY_STRING_LIST,
        statusFilter: state?.vcsStatusFilter ?? '',
        logSearch: state?.vcsLogSearch ?? '',
        commitMessage: state?.vcsCommitMessage ?? '',
        selectedCommitRev: state?.vcsSelectedCommitRev ?? null,
        undoBarDismissed: state?.vcsUndoBarDismissed ?? false,
        commitDiffCache: state?.vcsCommitDiffCache ?? EMPTY_COMMIT_DIFF_CACHE,
        vcsKind: (state?.vcsKind ?? 'none') as VcsKind,
        statusItems: state?.vcsStatus ?? EMPTY_VCS_STATUS,
        logItems: state?.vcsLog ?? EMPTY_VCS_LOG,
        vcsLogHasMore: state?.vcsLogHasMore ?? false,
        vcsError: state?.vcsError ?? null,
        fileHistory: state?.vcsFileHistory ?? null,
        fileHistoryLoading: state?.vcsFileHistoryLoading ?? false,
        fileHistoryError: state?.vcsFileHistoryError ?? null,
        fileHistoryTargetPath: state?.vcsFileHistoryTargetPath ?? null,
        lastDiscardBackups: state?.lastDiscardBackups ?? EMPTY_DISCARD_BACKUPS,
        refreshVcs: s.refreshVcs,
        loadMoreVcsLog: s.loadMoreVcsLog,
        openDiffTab: s.openDiffTab,
        openCommitFileDiffTab: s.openCommitFileDiffTab,
        loadFileHistoryAndBlame: s.loadFileHistoryAndBlame,
        setVcsSubTab: s.setVcsSubTab,
        setVcsSelectedFiles: s.setVcsSelectedFiles,
        setVcsCommitMessage: s.setVcsCommitMessage,
        setVcsStatusFilter: s.setVcsStatusFilter,
        setVcsLogSearch: s.setVcsLogSearch,
        setVcsSelectedCommitRev: s.setVcsSelectedCommitRev,
        setVcsUndoBarDismissed: s.setVcsUndoBarDismissed,
        cacheVcsCommitDiff: s.cacheVcsCommitDiff,
        touchVcsCommitDiffCache: s.touchVcsCommitDiffCache,
        setLastDiscardBackups: s.setLastDiscardBackups
      }
    })
  )

  const [loadingCommitRev, setLoadingCommitRev] = useState<string | null>(null)
  const [commitDiffError, setCommitDiffError] = useState<string | null>(null)
  const [openingHistoryCommitRev, setOpeningHistoryCommitRev] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingMoreLog, setLoadingMoreLog] = useState(false)
  const [hideTestFiles, setHideTestFiles] = useState(false)
  const [statusVisibleLimit, setStatusVisibleLimit] = useState(VCS_CHANGE_LIST_PAGE_SIZE)
  const commitInspectSeqRef = useRef(0)

  useEffect(() => {
    setStatusVisibleLimit(VCS_CHANGE_LIST_PAGE_SIZE)
  }, [projectId, statusFilter, hideTestFiles])

  const setSubTab = useCallback(
    (next: 'status' | 'log' | 'history') => setVcsSubTab(projectId, next),
    [projectId, setVcsSubTab]
  )
  const setSelectedFiles = useCallback(
    (next: string[] | ((prev: string[]) => string[])) => setVcsSelectedFiles(projectId, next),
    [projectId, setVcsSelectedFiles]
  )
  const setStatusFilter = useCallback(
    (next: string) => setVcsStatusFilter(projectId, next),
    [projectId, setVcsStatusFilter]
  )
  const setLogSearch = useCallback(
    (next: string) => setVcsLogSearch(projectId, next),
    [projectId, setVcsLogSearch]
  )
  const setCommitMessage = useCallback(
    (next: string) => setVcsCommitMessage(projectId, next),
    [projectId, setVcsCommitMessage]
  )
  const setSelectedCommitRev = useCallback(
    (next: string | null) => setVcsSelectedCommitRev(projectId, next),
    [projectId, setVcsSelectedCommitRev]
  )
  const setUndoBarDismissed = useCallback(
    (next: boolean) => setVcsUndoBarDismissed(projectId, next),
    [projectId, setVcsUndoBarDismissed]
  )

  const mountedRef = useRef(true)
  const writeActionInFlightRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runRefreshVcs = useCallback(async () => {
    setRefreshing(true)
    try {
      await refreshVcs(projectId)
      lastVcsAutoRefreshAtByProject.set(projectId, Date.now())
    } finally {
      if (mountedRef.current) {
        setRefreshing(false)
      }
    }
  }, [projectId, refreshVcs])

  useEffect(() => {
    const lastRefreshedAt = lastVcsAutoRefreshAtByProject.get(projectId) ?? 0
    const hasLoadedVcsState = Boolean(useWorkbenchStore.getState().byProject[projectId]?.vcsKind)
    if (hasLoadedVcsState && Date.now() - lastRefreshedAt < VCS_AUTO_REFRESH_TTL_MS) {
      return
    }
    void runRefreshVcs()
  }, [projectId, runRefreshVcs])

  const testStatusCount = useMemo(() => countTestFiles(statusItems), [statusItems])
  const paginatedStatus = useMemo(
    () =>
      buildPaginatedVcsStatusRows(
        statusItems,
        vcsKind,
        {
          query: statusFilter,
          predicate: hideTestFiles ? (item) => !isTestFilePath(item.relPath) : undefined
        },
        statusVisibleLimit
      ),
    [statusItems, vcsKind, statusFilter, hideTestFiles, statusVisibleLimit]
  )
  const displayStatusRows = paginatedStatus.rows
  const visibleStatusItems = paginatedStatus.visibleItems
  const visibleStatusPaths = useMemo(
    () => visibleStatusItems.map((item) => item.relPath),
    [visibleStatusItems]
  )

  const handleShowMoreStatus = useCallback(() => {
    setStatusVisibleLimit((prev) => stepChangeListLimit(prev, paginatedStatus.totalFilteredCount))
  }, [paginatedStatus.totalFilteredCount])

  const handleExpandAllStatus = useCallback(() => {
    if (!paginatedStatus.hasMore) return
    const copy = buildExpandAllChangesConfirmCopy(
      paginatedStatus.remainingCount,
      paginatedStatus.totalFilteredCount
    )
    void confirmAction({
      ...copy,
      tone: 'primary'
    }).then((confirmed) => {
      if (confirmed) {
        setStatusVisibleLimit(paginatedStatus.totalFilteredCount)
      }
    })
  }, [paginatedStatus.hasMore, paginatedStatus.remainingCount, paginatedStatus.totalFilteredCount])

  const hiddenSelectedPaths = useMemo(
    () => getHiddenSelectedVcsPaths(selectedFiles, visibleStatusPaths),
    [selectedFiles, visibleStatusPaths]
  )

  const selectedItems = useMemo(() => {
    const selectedSet = new Set(selectedFiles)
    return statusItems.filter((item) => selectedSet.has(item.relPath))
  }, [selectedFiles, statusItems])

  const svnUntrackedSelected = useMemo(
    () => findUntrackedSelectedForSvn(selectedFiles, statusItems, vcsKind),
    [selectedFiles, statusItems, vcsKind]
  )

  const filteredLogItems = useMemo(
    () => filterVcsCommits(logItems, logSearch),
    [logItems, logSearch]
  )

  const selectedPartition = useMemo(
    () => partitionDiscardTargets(selectedFiles, statusItems),
    [selectedFiles, statusItems]
  )

  const commitDisabledReason = useMemo(
    () =>
      getCommitSubmitDisabledReason({
        canCommitVcs: caps.canCommitVcs,
        commitVcsReason: caps.commitVcsReason,
        busy,
        hasStatusItems: statusItems.length > 0,
        selectedCount: selectedFiles.length,
        message: commitMessage,
        vcsKind,
        selectedItems
      }),
    [
      caps.canCommitVcs,
      caps.commitVcsReason,
      busy,
      statusItems.length,
      selectedFiles.length,
      commitMessage,
      vcsKind,
      selectedItems
    ]
  )

  const batchDiscardDisabled =
    selectedPartition.discardable.length === 0 || busy || !caps.canDiscardOrRevert

  const batchDiscardTitle = useMemo(() => {
    if (!caps.canDiscardOrRevert) {
      return caps.discardReason ?? '远端策略已禁用 Discard'
    }
    if (selectedFiles.length === 0) {
      return '请先勾选需要安全 Discard 的文件'
    }
    if (selectedPartition.discardable.length === 0 && selectedPartition.blocked.length > 0) {
      const first = selectedPartition.blocked[0]
      return `所选全部为受保护项（如 ${first.item.relPath}）：${first.reason}`
    }
    if (selectedPartition.blocked.length > 0) {
      return `安全 Discard ${selectedPartition.discardable.length} 个可回撤文件（将自动跳过 ${selectedPartition.blocked.length} 个受保护项，先备份至私有 trash/）`
    }
    return `安全 Discard 所选 ${selectedPartition.discardable.length} 个文件（先备份至私有 trash/）`
  }, [caps.canDiscardOrRevert, caps.discardReason, selectedFiles.length, selectedPartition])

  const toggleSelect = (relPath: string) => {
    setSelectedFiles((prev) =>
      prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]
    )
  }

  const handleToggleGroupSelect = (groupPaths: string[]) => {
    setSelectedFiles((prev) => toggleSelectVcsPaths(prev, groupPaths))
  }

  const handleOpenFileHistory = useCallback(
    (relPath: string) => {
      void loadFileHistoryAndBlame(projectId, relPath).catch((err) => {
        pushToast({
          message: `加载文件历史 / Blame 失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      })
    },
    [projectId, loadFileHistoryAndBlame]
  )

  const handleOpenWorkingDiff = useCallback(
    (relPath: string) => {
      void openDiffTab(projectId, relPath, {
        sessionId: projectScopedSessionId,
        source: 'vcs'
      }).catch((err) => {
        pushToast({
          message: `打开 Diff 失败（${relPath}）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      })
    },
    [openDiffTab, projectId, projectScopedSessionId]
  )

  const handleCommit = async () => {
    if (commitDisabledReason || !caps.canCommitVcs || writeActionInFlightRef.current) return
    const trimmedMessage = commitMessage.trim()
    const filesToCommit = [...selectedFiles]
    writeActionInFlightRef.current = true
    try {
      if (vcsKind === 'svn') {
        const confirmed = await confirmAction({
          title: '确认 SVN 提交至远程仓库',
          message: `即将把所选 ${filesToCommit.length} 个文件直接提交至 SVN 远程仓库（此操作不可撤销，请确认文件与提交说明无误）。`,
          details: [`提交说明：${trimmedMessage}`, ...filesToCommit],
          confirmLabel: '确认提交至仓库',
          cancelLabel: '取消',
          tone: 'primary'
        })
        if (!confirmed || !mountedRef.current) return
      }

      setBusy(true)
      setError(null)
      const rev = await transport.vcsCommit(projectId, filesToCommit, trimmedMessage)
      if (!mountedRef.current) return
      setCommitMessage('')
      setSelectedFiles([])
      setFeedback(vcsKind === 'svn' ? `SVN 提交至仓库成功：${rev}` : `提交成功：${rev}`)
      await runRefreshVcs()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      writeActionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const requestSafeDiscard = async (
    targets: VcsFileStatus[],
    skippedBlocked?: ReadonlyArray<{ item: VcsFileStatus; reason: string }>
  ) => {
    if (!caps.canDiscardOrRevert || targets.length === 0 || busy || writeActionInFlightRef.current)
      return
    const blocked = targets
      .map((item) => ({ item, reason: getDiscardBlockReason(item) }))
      .filter((entry): entry is { item: VcsFileStatus; reason: string } => Boolean(entry.reason))
    if (blocked.length > 0) {
      setError(`${blocked[0].item.relPath}：${blocked[0].reason}`)
      return
    }

    writeActionInFlightRef.current = true
    try {
      const copy = buildDiscardConfirmCopy(targets, vcsKind, skippedBlocked)
      const confirmed = await confirmAction({
        title: copy.title,
        message: copy.message,
        details: copy.details,
        confirmLabel: copy.confirmLabel,
        cancelLabel: '取消',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return

      const relPaths = targets.map((t) => t.relPath)
      setBusy(true)
      setError(null)
      try {
        const backups = await transport.vcsRevertFiles(projectId, relPaths, projectScopedSessionId)
        setLastDiscardBackups(projectId, backups)
        if (!mountedRef.current) return
        if (backups.some((b) => b.rollbackError)) {
          setFeedback('部分文件未能自动还原，请点击下方持久 Undo 条恢复')
          throw new Error(backups.find((b) => b.rollbackError)?.rollbackError)
        }
        setSelectedFiles((prev) => prev.filter((p) => !relPaths.includes(p)))
        const skipSuffix =
          skippedBlocked && skippedBlocked.length > 0
            ? `，已跳过 ${skippedBlocked.length} 个受保护项`
            : ''
        setFeedback(`已安全回撤 ${backups.length} 个文件（原内容已备份至私有 trash/${skipSuffix}）`)
        await runRefreshVcs()
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err))
        }
        await runRefreshVcs()
      }
    } finally {
      writeActionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleUndoDiscard = async () => {
    if (
      !caps.canDiscardOrRevert ||
      !hasRestorableDiscardBackups(lastDiscardBackups) ||
      busy ||
      writeActionInFlightRef.current
    ) {
      return
    }
    writeActionInFlightRef.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await runUndoDiscardBackups(
        lastDiscardBackups,
        (relPath, trashPath) => transport.vcsRestoreTrash(projectId, relPath, trashPath),
        (nextRemaining) => setLastDiscardBackups(projectId, nextRemaining)
      )
      if (mountedRef.current) {
        if (result.restoredCount > 0) {
          setFeedback(`已从私有 trash/ 还原 ${result.restoredCount} 个最近回撤的文件`)
        }
        if (result.errors.length > 0) {
          setError(result.errors.join('；'))
        }
      }
      await runRefreshVcs()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
      await runRefreshVcs()
    } finally {
      writeActionInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const loadCommitDiffs = useCallback(
    async (rev: string, opts?: { force?: boolean }) => {
      const cached = useWorkbenchStore.getState().byProject[projectId]?.vcsCommitDiffCache[rev]
      setSelectedCommitRev(rev)
      setCommitDiffError(null)
      if (!opts?.force && cached) {
        touchVcsCommitDiffCache(projectId, rev)
        setLoadingCommitRev(null)
        return
      }
      const seq = ++commitInspectSeqRef.current
      setLoadingCommitRev(rev)
      try {
        const diffs = await transport.getVcsCommitDiff(projectId, rev)
        if (commitInspectSeqRef.current !== seq) return
        cacheVcsCommitDiff(projectId, rev, diffs)
      } catch (err) {
        if (commitInspectSeqRef.current !== seq) return
        setCommitDiffError(err instanceof Error ? err.message : String(err))
      } finally {
        if (commitInspectSeqRef.current === seq) {
          setLoadingCommitRev(null)
        }
      }
    },
    [projectId, setSelectedCommitRev, cacheVcsCommitDiff, touchVcsCommitDiffCache]
  )

  // If returning to Log subtab with a persisted selectedCommitRev whose cache entry was evicted, reload lazily
  useEffect(() => {
    if (subTab !== 'log' || !selectedCommitRev) return
    if (
      commitDiffCache[selectedCommitRev] ||
      loadingCommitRev === selectedCommitRev ||
      commitDiffError
    ) {
      return
    }
    void loadCommitDiffs(selectedCommitRev)
  }, [subTab, selectedCommitRev, commitDiffCache, loadingCommitRev, commitDiffError, loadCommitDiffs])

  const handleInspectCommit = (rev: string) => {
    if (selectedCommitRev === rev) {
      commitInspectSeqRef.current++
      setSelectedCommitRev(null)
      setLoadingCommitRev(null)
      setCommitDiffError(null)
      return
    }
    void loadCommitDiffs(rev)
  }

  const handleLoadMoreLog = async () => {
    if (loadingMoreLog) return
    setLoadingMoreLog(true)
    try {
      const added = await loadMoreVcsLog(projectId, 100)
      if (added === 0) {
        pushToast({ message: '已到达最早提交记录', tone: 'info', durationMs: 2200 })
      }
    } catch (err) {
      pushToast({
        message: `加载更多提交失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    } finally {
      setLoadingMoreLog(false)
    }
  }

  const handleOpenFileHistoryCommit = async (commit: VcsCommit) => {
    if (!fileHistory || openingHistoryCommitRev) return
    setOpeningHistoryCommitRev(commit.rev)
    try {
      const cached = useWorkbenchStore.getState().byProject[projectId]?.vcsCommitDiffCache[commit.rev]
      const diffs = cached ?? (await transport.getVcsCommitDiff(projectId, commit.rev))
      if (!cached) {
        cacheVcsCommitDiff(projectId, commit.rev, diffs)
      } else {
        touchVcsCommitDiffCache(projectId, commit.rev)
      }
      const matched = findExactCommitDiffForPath(diffs, fileHistory.relPath)

      if (!matched) {
        pushToast({
          message: `在提交 ${commit.shortRev} 中未找到精确路径 ${fileHistory.relPath} 的文件内容差异`,
          tone: 'warn',
          durationMs: 3000
        })
        return
      }
      openCommitFileDiffTab(projectId, commit.rev, matched)
    } catch (err) {
      pushToast({
        message: `打开历史提交 Diff 失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3200
      })
    } finally {
      setOpeningHistoryCommitRev(null)
    }
  }

  const handleJumpFromBlameToCommit = (blameRev: string) => {
    const matched = findMatchingCommitForBlame(logItems, blameRev)
    setSubTab('log')
    if (matched) {
      setLogSearch(matched.shortRev)
      void loadCommitDiffs(matched.rev)
    } else {
      setLogSearch(blameRev)
      pushToast({
        message: `当前已加载的 Commit Log 中暂未包含 ${blameRev}，可点击「加载更多提交」继续检索`,
        tone: 'info',
        durationMs: 3200
      })
    }
  }

  const activeCommitDiffs = selectedCommitRev ? commitDiffCache[selectedCommitRev] ?? [] : []
  const restorableBackupCount = lastDiscardBackups.filter((b) => Boolean(b.trashPath)).length
  const showPersistentUndoBar =
    hasRestorableDiscardBackups(lastDiscardBackups) && !undoBarDismissed

  if (vcsKind === 'none') {
    return (
      <div className="vcs-empty-repo">
        <span>
          当前项目未检测到 <code>.git</code> 或 <code>.svn</code> 仓库。
        </span>
        <div>
          <button type="button" disabled={refreshing} onClick={() => void runRefreshVcs()}>
            <RefreshCw size={12} className={refreshing ? 'spin' : undefined} />
            重新检测
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="vcs-panel-root">
      {/* VCS Header (responsive wrapping for 300px RIGHT_MIN_WIDTH) */}
      <div className="vcs-header">
        <div className="vcs-header-tabs">
          <span className={`badge ${vcsKind}`}>{vcsKind.toUpperCase()}</span>
          {vcsBranch && (
            <span className="vcs-branch-badge" title={`当前分支：${vcsBranch}`}>
              <GitBranch size={11} strokeWidth={2} />
              <span className="ellipsis">{vcsBranch}</span>
            </span>
          )}
          <div className="mode-lock vcs-mode-tabs" role="tablist" aria-label="VCS 子视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'status'}
              className={subTab === 'status' ? 'active' : ''}
              onClick={() => setSubTab('status')}
            >
              改动 ({statusItems.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'log'}
              className={subTab === 'log' ? 'active' : ''}
              onClick={() => setSubTab('log')}
            >
              Log ({logItems.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'history'}
              className={subTab === 'history' ? 'active' : ''}
              onClick={() => setSubTab('history')}
            >
              历史/Blame
            </button>
          </div>
        </div>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          title="刷新 VCS 状态与日志"
          aria-label="刷新 VCS 状态与日志"
          disabled={refreshing}
          onClick={() => void runRefreshVcs()}
        >
          <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
        </button>
      </div>

      {caps.isRemote && !caps.canDiscardOrRevert && (
        <div className="remote-policy-notice">
          <span>
            远端只读保护：主机安全策略已禁用 Discard 回撤与 VCS 提交（仍可查看完整状态、内联 Diff、Commit Log 与 Blame）。
          </span>
        </div>
      )}

      {/* Persistent Undo Bar decoupled from transient feedback */}
      {showPersistentUndoBar && (
        <div className="vcs-undo-banner" role="status">
          <span className="ellipsis">
            已备份 {restorableBackupCount} 个最近 Discard 文件至私有 <code>trash/</code>，可随时一键还原
          </span>
          <div className="vcs-banner-actions">
            <button
              type="button"
              className="primary vcs-undo-btn"
              disabled={busy || !caps.canDiscardOrRevert}
              title={
                caps.canDiscardOrRevert
                  ? '从私有 trash/ 还原最近回撤的文件'
                  : caps.discardReason ?? '主机远端安全策略已禁用回撤与还原操作'
              }
              onClick={() => void handleUndoDiscard()}
            >
              <Undo2 size={12} />
              Undo 还原
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="关闭此 Undo 提示条"
              aria-label="关闭 Undo 提示条"
              onClick={() => setUndoBarDismissed(true)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div className="vcs-feedback-banner" role="status">
          <span className="ellipsis">{feedback}</span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="关闭提示"
            aria-label="关闭成功提示"
            onClick={() => setFeedback(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {(error || vcsError) && (
        <div className="vcs-error-banner" role="alert">
          <span className="ellipsis">{error || `VCS 查询失败：${vcsError}`}</span>
          <div className="vcs-banner-actions">
            {vcsError && (
              <button
                type="button"
                className="ghost vcs-retry-btn"
                disabled={refreshing}
                onClick={() => void runRefreshVcs()}
              >
                <RefreshCw size={11} className={refreshing ? 'spin' : undefined} />
                重试
              </button>
            )}
            {error && (
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="关闭错误提示"
                aria-label="关闭错误提示"
                onClick={() => setError(null)}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Subtab 1: Status & Commit & Safe Discard */}
      {subTab === 'status' && (
        <VcsChangesSection
          projectId={projectId}
          projectRootPath={projectRootPath}
          vcsKind={vcsKind}
          vcsError={vcsError}
          statusItems={statusItems}
          displayStatusRows={displayStatusRows}
          selectedFiles={selectedFiles}
          visibleStatusPaths={visibleStatusPaths}
          hiddenSelectedPaths={hiddenSelectedPaths}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          hideTestFiles={hideTestFiles}
          onHideTestFilesChange={setHideTestFiles}
          testStatusCount={testStatusCount}
          totalFilteredCount={paginatedStatus.totalFilteredCount}
          visibleItemCount={paginatedStatus.visibleCount}
          remainingItemCount={paginatedStatus.remainingCount}
          hasMoreItems={paginatedStatus.hasMore}
          onShowMoreItems={handleShowMoreStatus}
          onExpandAllItems={handleExpandAllStatus}
          onClearHiddenSelected={() =>
            setSelectedFiles((prev) => removeHiddenSelectedVcsPaths(prev, visibleStatusPaths))
          }
          onToggleSelect={toggleSelect}
          onToggleGroupSelect={handleToggleGroupSelect}
          onToggleAllVisible={() =>
            setSelectedFiles((prev) => toggleSelectVcsPaths(prev, visibleStatusPaths))
          }
          onOpenDiff={handleOpenWorkingDiff}
          onOpenBlame={handleOpenFileHistory}
          onDiscardItem={(item) => void requestSafeDiscard([item])}
          onBatchDiscard={() =>
            void requestSafeDiscard(selectedPartition.discardable, selectedPartition.blocked)
          }
          batchDiscardDisabled={batchDiscardDisabled}
          batchDiscardTitle={batchDiscardTitle}
          discardableCount={selectedPartition.discardable.length}
          svnUntrackedSelectedCount={svnUntrackedSelected.length}
          commitMessage={commitMessage}
          onCommitMessageChange={setCommitMessage}
          commitDisabledReason={commitDisabledReason}
          onCommit={() => void handleCommit()}
          canCommitVcs={caps.canCommitVcs}
          canDiscard={caps.canDiscardOrRevert}
          discardReason={caps.discardReason}
          canOpenExternalIde={caps.canOpenExternalIde}
          busy={busy}
          refreshing={refreshing}
          onRefresh={() => void runRefreshVcs()}
        />
      )}

      {/* Subtab 2: Virtualized Commit Log & Single Commit File Diffs */}
      {subTab === 'log' && (
        <VcsCommitLogSection
          projectId={projectId}
          projectRootPath={projectRootPath}
          logItems={filteredLogItems}
          totalLoadedCount={logItems.length}
          searchQuery={logSearch}
          onSearchChange={setLogSearch}
          selectedCommitRev={selectedCommitRev}
          loadingCommitRev={loadingCommitRev}
          commitDiffError={commitDiffError}
          commitDiffs={activeCommitDiffs}
          hasMore={vcsLogHasMore}
          loadingMore={loadingMoreLog}
          canOpenExternalIde={caps.canOpenExternalIde}
          onLoadMore={() => void handleLoadMoreLog()}
          onInspectCommit={handleInspectCommit}
          onRetryInspectCommit={(rev) => void loadCommitDiffs(rev, { force: true })}
          onOpenCommitFileDiff={(rev, diff) => openCommitFileDiffTab(projectId, rev, diff)}
        />
      )}

      {/* Subtab 3: Single File History & Virtualized Blame */}
      {subTab === 'history' && (
        <VcsHistorySection
          projectId={projectId}
          projectRootPath={projectRootPath}
          fileHistory={fileHistory}
          fileHistoryLoading={fileHistoryLoading}
          fileHistoryError={fileHistoryError}
          fileHistoryTargetPath={fileHistoryTargetPath}
          openingHistoryCommitRev={openingHistoryCommitRev}
          canOpenExternalIde={caps.canOpenExternalIde}
          onRetryLoadHistory={handleOpenFileHistory}
          onOpenHistoryCommit={(c) => void handleOpenFileHistoryCommit(c)}
          onJumpToCommit={handleJumpFromBlameToCommit}
          onOpenWorkingDiff={handleOpenWorkingDiff}
        />
      )}
    </div>
  )
}
