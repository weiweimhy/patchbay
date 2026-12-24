import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/10-modals-settings.css'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  GitBranch,
  GitBranchPlus,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  Wrench,
  X
} from 'lucide-react'
import { decodeTruthyIdSig, encodeTruthyIdSig } from '@shared/runtimeGuards'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type { Project, Session, WorktreeInfo } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { confirmAction } from '../stores/dialogStore'
import { useLayoutStore } from '../stores/layoutStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import { quickEditLifecycle } from '../stores/quickEditLifecycle'
import {
  buildWorktreeMergeCommands,
  computeWorktreeRemoveGuard,
  countLinkedWorktrees,
  EMPTY_WORKTREES,
  formatWorktreeDisplayTitle,
  formatWorktreeMergeStatus,
  isBusySessionForWorktree,
  isSessionBoundToWorktree,
  REMOTE_WORKTREE_WRITE_REASON,
  shouldShowWorktreeEntriesForProject
} from '../utils/worktreeHelpers'
import { ModalShell } from './ModalShell'

export interface WorktreeManagerModalProps {
  open: boolean
  project: Project | null
  onClose: () => void
}

export const WorktreeManagerModal: React.FC<WorktreeManagerModalProps> = ({
  open,
  project,
  onClose
}) => {
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const projectId = project?.id ?? null
  const caps = useRemoteCapabilities()

  const {
    worktrees,
    loading,
    storeError,
    sessions,
    settings,
    refreshProjectWorktrees,
    createProjectWorktree,
    removeProjectWorktree,
    pruneProjectWorktrees,
    createSession,
    selectProject
  } = useWorkspaceStore(
    useShallow((s) => ({
      worktrees: projectId ? s.worktreesByProject[projectId] : undefined,
      loading: projectId ? Boolean(s.worktreeLoadingByProject[projectId]) : false,
      storeError: projectId ? s.worktreeErrorByProject[projectId] ?? null : null,
      sessions: s.sessions,
      settings: s.settings,
      refreshProjectWorktrees: s.refreshProjectWorktrees,
      createProjectWorktree: s.createProjectWorktree,
      removeProjectWorktree: s.removeProjectWorktree,
      pruneProjectWorktrees: s.pruneProjectWorktrees,
      createSession: s.createSession,
      selectProject: s.selectProject
    }))
  )

  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)
  const runningSessionSig = useChatStore((s) => encodeTruthyIdSig(s.sendingBySession))
  const pendingQuestionSig = useChatStore((s) =>
    Object.keys(s.pendingQuestionBySession)
      .filter((k) => Boolean(s.pendingQuestionBySession[k]))
      .join('\0')
  )
  const pendingApprovalSig = useChatStore((s) =>
    Object.keys(s.approvalsBySession)
      .filter((k) => (s.approvalsBySession[k]?.length ?? 0) > 0)
      .join('\0')
  )
  const sendingBySession = useMemo(() => decodeTruthyIdSig(runningSessionSig), [runningSessionSig])
  const pendingQuestionBySession = useMemo(
    () => decodeTruthyIdSig(pendingQuestionSig),
    [pendingQuestionSig]
  )
  const pendingApprovalCountBySession = useMemo(() => {
    const map: Record<string, number> = {}
    if (!pendingApprovalSig) return map
    for (const sid of pendingApprovalSig.split('\0')) {
      if (sid) map[sid] = 1
    }
    return map
  }, [pendingApprovalSig])

  const branchInputRef = useRef<HTMLInputElement | null>(null)
  const [branchInput, setBranchInput] = useState('')
  const [baseRefInput, setBaseRefInput] = useState('HEAD')
  const [useExistingBranch, setUseExistingBranch] = useState(false)
  const [creating, setCreating] = useState(false)
  const [pruning, setPruning] = useState(false)
  const [openingTerminalPath, setOpeningTerminalPath] = useState<string | null>(null)
  const [creatingSessionForPath, setCreatingSessionForPath] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  // Secondary confirmation modal state for safe removal
  const [removeTarget, setRemoveTarget] = useState<WorktreeInfo | null>(null)
  const [confirmForceDirty, setConfirmForceDirty] = useState(false)
  const [deleteBranch, setDeleteBranch] = useState(false)
  const [forceDeleteBranch, setForceDeleteBranch] = useState(false)
  const [removing, setRemoving] = useState(false)

  const copyTimerRef = useRef<number | null>(null)
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const isGitProject = shouldShowWorktreeEntriesForProject(project)
  const canCreateWorktrees = isGitProject && caps.canCreateWorktree && !project?.rootPathMissing
  const canMutateWorktrees = isGitProject && !caps.isRemote && !project?.rootPathMissing
  const list = worktrees ?? EMPTY_WORKTREES
  const linkedCount = useMemo(() => countLinkedWorktrees(list), [list])
  const prunableCount = useMemo(
    () => list.filter((wt) => !wt.isMain && (wt.missing || wt.prunable)).length,
    [list]
  )

  const projectSessions = useMemo(
    () => (projectId ? sessions.filter((s) => s.projectId === projectId) : []),
    [projectId, sessions]
  )

  const getSessionsForWorktree = useCallback(
    (wt: WorktreeInfo): { bound: Session[]; busy: Session[] } => {
      const bound = wt.isMain
        ? projectSessions.filter((s) => !s.worktreePath)
        : projectSessions.filter((s) => isSessionBoundToWorktree(s, wt.path))
      const busy = bound.filter((s) =>
        isBusySessionForWorktree(
          s,
          sendingBySession,
          pendingQuestionBySession,
          pendingApprovalCountBySession
        )
      )
      return { bound, busy }
    },
    [pendingApprovalCountBySession, pendingQuestionBySession, projectSessions, sendingBySession]
  )

  useEffect(() => {
    if (!open || !projectId || !isGitProject) return
    setActionError(null)
    setRemoveTarget(null)
    void refreshProjectWorktrees(projectId, { includeStatus: true }).catch(() => undefined)
  }, [isGitProject, open, projectId, refreshProjectWorktrees])

  const handleRefresh = useCallback(async () => {
    if (!projectId || !isGitProject) return
    setActionError(null)
    try {
      await refreshProjectWorktrees(projectId, { includeStatus: true })
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    }
  }, [isGitProject, projectId, refreshProjectWorktrees])

  const handleCopyText = useCallback(async (key: string, text: string, label: string) => {
    const ok = await copyToClipboard(text)
    if (!ok) {
      pushToast({ tone: 'error', message: `复制${label}失败：剪贴板不可用` })
      return
    }
    if (mountedRef.current) {
      setCopiedKey(key)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        if (mountedRef.current) setCopiedKey(null)
      }, 1500)
    }
    pushToast({ tone: 'success', message: `已复制${label}`, durationMs: 2200 })
  }, [])

  const handleCreateWorktree = useCallback(
    async (alsoStartSession: boolean) => {
      if (!project || !canMutateWorktrees || creating) return
      const trimmedBranch = branchInput.trim()
      const trimmedBase = baseRefInput.trim() || 'HEAD'
      if (useExistingBranch && !trimmedBranch) {
        setActionError('复用已有分支时必须填写本地分支名')
        return
      }
      setCreating(true)
      setActionError(null)
      try {
        if (alsoStartSession) {
          const defaults = resolveProjectSessionDefaults(project, settings, {
            canUseAutoMode: caps.canUseAutoMode,
            canUseTurboMode: caps.canUseTurboMode
          })
          const createdSession = await createSession({
            projectId: project.id,
            engine: defaults.engine,
            model: defaults.model,
            mode: defaults.mode,
            worktree: {
              mode: 'create',
              branch: trimmedBranch || undefined,
              baseRef: useExistingBranch ? undefined : trimmedBase,
              useExistingBranch
            }
          })
          if (!mountedRef.current) return
          setBranchInput('')
          setUseExistingBranch(false)
          pushToast({
            tone: 'success',
            message: `已创建 Worktree（${createdSession.worktreeBranch ?? '新分支'}）并启动会话「${createdSession.title}」`
          })
          onClose()
        } else {
          const created = await createProjectWorktree(project.id, {
            branch: trimmedBranch || undefined,
            baseRef: useExistingBranch ? undefined : trimmedBase,
            useExistingBranch
          })
          if (!mountedRef.current) return
          setBranchInput('')
          setUseExistingBranch(false)
          pushToast({
            tone: 'success',
            message: `已创建 Worktree：${created.branch ?? created.path}`
          })
        }
      } catch (err) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) {
          setCreating(false)
        }
      }
    },
    [
      baseRefInput,
      branchInput,
      canMutateWorktrees,
      caps.canUseAutoMode,
      caps.canUseTurboMode,
      createProjectWorktree,
      createSession,
      creating,
      onClose,
      project,
      settings,
      useExistingBranch
    ]
  )

  const handleStartSessionInWorktree = useCallback(
    async (wt: WorktreeInfo) => {
      if (!project || creatingSessionForPath) return
      if (!wt.isMain && !caps.canCreateWorktree) return
      setCreatingSessionForPath(wt.path)
      setActionError(null)
      try {
        const defaults = resolveProjectSessionDefaults(project, settings, {
          canUseAutoMode: caps.canUseAutoMode,
          canUseTurboMode: caps.canUseTurboMode
        })
        const created = await createSession({
          projectId: project.id,
          engine: defaults.engine,
          model: defaults.model,
          mode: defaults.mode,
          worktree: wt.isMain ? null : { mode: 'existing', worktreePath: wt.path }
        })
        if (!mountedRef.current) return
        pushToast({
          tone: 'success',
          message: wt.isMain
            ? `已在主仓库创建会话「${created.title}」`
            : `已在 Worktree「${wt.branch ?? wt.path}」创建会话「${created.title}」`
        })
        onClose()
      } catch (err) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) {
          setCreatingSessionForPath(null)
        }
      }
    },
    [
      caps.canUseAutoMode,
      caps.canUseTurboMode,
      caps.canCreateWorktree,
      createSession,
      creatingSessionForPath,
      onClose,
      project,
      settings
    ]
  )

  const handleOpenInTerminal = useCallback(
    async (wt: WorktreeInfo) => {
      if (!project || !caps.canUseTerminal || wt.missing || openingTerminalPath) return
      setOpeningTerminalPath(wt.path)
      setActionError(null)
      try {
        const termTitle = wt.isMain
          ? `${project.name}`
          : `${project.name} (${wt.branch ?? 'worktree'})`
        const created = await transport.createTerminal(
          project.id,
          termTitle,
          wt.isMain ? null : wt.path
        )
        const wb = useWorkbenchStore.getState()
        selectProject(project.id)
        wb.ensureProject(project.id)
        wb.setSelectedWorktree(project.id, wt.isMain ? null : wt.path)
        await wb.refreshTerminals(project.id)
        wb.setActiveTerminal(project.id, created.terminalId)
        wb.setActiveTab(project.id, 'builtin:terminal')
        useLayoutStore.getState().ensureRightVisible()
        if (!mountedRef.current) return
        pushToast({
          tone: 'success',
          message: `已在终端打开 ${formatWorktreeDisplayTitle(wt)}`,
          durationMs: 2200
        })
        onClose()
      } catch (err) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) {
          setOpeningTerminalPath(null)
        }
      }
    },
    [caps.canUseTerminal, onClose, openingTerminalPath, project, selectProject]
  )

  const handlePruneWorktrees = useCallback(async () => {
    if (!project || !canMutateWorktrees || pruning) return
    const confirmed = await confirmAction({
      title: '清理失效 Worktree 记录',
      message: `确认对「${project.name}」执行 git worktree prune？`,
      details: [
        prunableCount > 0
          ? `检测到 ${prunableCount} 条目录缺失或已失效的 Worktree 记录`
          : '将扫描并移除 Git 中已失效的 Worktree 管理元数据',
        '不会删除任何仍在磁盘上的有效目录或本地分支'
      ],
      confirmLabel: '执行清理 (Prune)',
      tone: 'primary'
    })
    if (!confirmed) return
    setPruning(true)
    setActionError(null)
    try {
      const res = await pruneProjectWorktrees(project.id)
      if (!mountedRef.current) return
      pushToast({
        tone: 'success',
        message:
          res.prunedPaths.length > 0
            ? `已清理 ${res.prunedPaths.length} 条失效 Worktree 记录`
            : '已完成 prune，无可清理的失效记录'
      })
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setPruning(false)
      }
    }
  }, [canMutateWorktrees, project, prunableCount, pruneProjectWorktrees, pruning])

  const openRemoveConfirm = useCallback((wt: WorktreeInfo) => {
    setRemoveTarget(wt)
    setConfirmForceDirty(false)
    setDeleteBranch(false)
    setForceDeleteBranch(false)
    setActionError(null)
  }, [])

  const removeTargetSessionMeta = useMemo(
    () => (removeTarget ? getSessionsForWorktree(removeTarget) : { bound: [], busy: [] }),
    [getSessionsForWorktree, removeTarget]
  )

  const removeGuard = useMemo(() => {
    if (!removeTarget) return null
    return computeWorktreeRemoveGuard({
      worktree: removeTarget,
      busySessions: removeTargetSessionMeta.busy,
      isRemote: caps.isRemote,
      confirmForceDirty,
      deleteBranch,
      forceDeleteBranch
    })
  }, [
    caps.isRemote,
    confirmForceDirty,
    deleteBranch,
    forceDeleteBranch,
    removeTarget,
    removeTargetSessionMeta.busy
  ])

  const handleConfirmRemove = useCallback(async () => {
    if (!project || !removeTarget || !removeGuard?.canSubmitRemove || removing) return
    const draftGuard = await quickEditLifecycle.requestRemoveWorktreeGuard(
      project.id,
      removeTarget.path,
      formatWorktreeDisplayTitle(removeTarget)
    )
    if (!draftGuard.proceed) return
    setRemoving(true)
    setActionError(null)
    try {
      const res = await removeProjectWorktree(project.id, {
        worktreePath: removeTarget.path,
        force: removeGuard.requiresForceDirty ? confirmForceDirty : false,
        deleteBranch,
        forceDeleteBranch: deleteBranch ? forceDeleteBranch : false
      })
      if (!mountedRef.current) return
      setRemoveTarget(null)
      if (res.branchDeleteError) {
        pushToast({
          tone: 'warn',
          message: `已移除 Worktree，但本地分支删除失败：${res.branchDeleteError}`,
          durationMs: 4200
        })
      } else {
        pushToast({
          tone: 'success',
          message: res.branchDeleted && res.branch
            ? `已安全清理 Worktree 并删除本地分支 ${res.branch}`
            : `已安全清理 Worktree：${removeTarget.branch ?? removeTarget.path}`
        })
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setRemoving(false)
      }
    }
  }, [
    confirmForceDirty,
    deleteBranch,
    forceDeleteBranch,
    project,
    removeGuard,
    removeProjectWorktree,
    removeTarget,
    removing
  ])

  const effectiveError = actionError ?? storeError

  return (
    <>
      <ModalShell
        open={open && Boolean(project)}
        onClose={onClose}
        busy={creating || pruning || removing}
        ariaLabelledBy="worktree-manager-modal-title"
        cardClassName="wt-manager-modal"
        initialFocusRef={branchInputRef}
        focusResetKey={project?.id}
      >
        {project && (
          <div className="wt-manager-shell">
            <div className="modal-header">
              <div className="wt-modal-title-group">
                <GitBranch size={16} aria-hidden="true" />
                <h3 id="worktree-manager-modal-title" className="ellipsis wt-modal-title">
                  Git Worktree 管理 · {project.name}
                </h3>
                {linkedCount > 0 && (
                  <span className="badge wt-header-count-badge">{linkedCount} 个独立工作树</span>
                )}
              </div>
              <div className="wt-modal-header-actions">
                <button
                  type="button"
                  className="ghost wt-compact-btn"
                  disabled={!isGitProject || loading}
                  title="刷新 Worktree 列表与合并状态"
                  onClick={() => void handleRefresh()}
                >
                  <RefreshCw size={12} className={loading ? 'spin' : undefined} />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  className={`ghost wt-compact-btn${prunableCount > 0 ? ' is-warn' : ''}`}
                  disabled={!canMutateWorktrees || pruning}
                  title={
                    caps.isRemote
                      ? REMOTE_WORKTREE_WRITE_REASON
                      : '清理已失效的 Worktree 记录 (git worktree prune)'
                  }
                  onClick={() => void handlePruneWorktrees()}
                >
                  {pruning ? <Loader2 size={12} className="spin" /> : <Wrench size={12} />}
                  <span>清理失效记录{prunableCount > 0 ? ` (${prunableCount})` : ''}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={creating || pruning || removing}
                  title="关闭 (Esc)"
                  aria-label="关闭 Git Worktree 管理弹窗"
                  onClick={onClose}
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            <div className="modal-body wt-manager-body">
              {!isGitProject ? (
                <div className="wt-banner is-warn" role="alert">
                  <AlertTriangle size={14} />
                  <span>
                    项目「{project.name}」当前版本控制类型为 {project.vcsType.toUpperCase()}，仅
                    Git 仓库支持 Worktree 托管。
                  </span>
                </div>
              ) : (
                <>
                  {caps.isRemote && (
                    <div className="wt-banner is-info" role="status">
                      <Lock size={14} />
                      <span>
                        {caps.canCreateWorktree
                          ? '当前为远程连接模式（主机已开启托管 Worktree 创建与绑定）：可新建 Worktree 并在指定 Worktree 中启动会话；删除与 Prune 清理操作保留在主机端执行。'
                          : '当前为远程连接模式：可只读查看主机 Worktree 状态与复制合入命令；如需新建或绑定 Worktree，请在主机「设置 → 远程访问」勾选「允许远端托管 Worktree」。'}
                      </span>
                    </div>
                  )}

                  {effectiveError && (
                    <div className="wf-error-banner" role="alert">
                      <span className="wf-inline-flex">
                        <AlertTriangle size={13} />
                        <span>{effectiveError}</span>
                      </span>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        aria-label="关闭错误提示"
                        onClick={() => setActionError(null)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )}

                  {/* Create new linked worktree form */}
                  <form
                    className="wt-create-card"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void handleCreateWorktree(false)
                    }}
                  >
                    <div className="wt-create-card-title">
                      <GitBranchPlus size={13} />
                      <span>新建独立 Worktree（自动创建于主仓同盘符外部容器目录）</span>
                    </div>
                    <div className="wt-create-grid">
                      <label className="wt-field">
                        <span>分支名{useExistingBranch ? '（必填已有分支）' : '（留空自动生成）'}</span>
                        <input
                          ref={branchInputRef}
                          type="text"
                          value={branchInput}
                          disabled={!canMutateWorktrees || creating}
                          placeholder={useExistingBranch ? '例如 feat/my-existing-branch' : '例如 feat/auth-fix（留空生成 wt/...）'}
                          onChange={(e) => setBranchInput(e.target.value)}
                        />
                      </label>
                      <label className="wt-field">
                        <span>基线 Ref</span>
                        <input
                          type="text"
                          value={baseRefInput}
                          disabled={!canMutateWorktrees || creating || useExistingBranch}
                          placeholder="HEAD"
                          onChange={(e) => setBaseRefInput(e.target.value)}
                        />
                      </label>
                    </div>
                    <div className="wt-create-footer">
                      <label className="wt-checkbox-inline">
                        <input
                          type="checkbox"
                          checked={useExistingBranch}
                          disabled={!canMutateWorktrees || creating}
                          onChange={(e) => setUseExistingBranch(e.target.checked)}
                        />
                        <span>复用已有本地分支（不新建 `-b`）</span>
                      </label>
                      <div className="wt-create-actions">
                        <button
                          type="submit"
                          className="ghost"
                          disabled={!canCreateWorktrees || creating}
                          title={!caps.canCreateWorktree ? (caps.createWorktreeReason ?? REMOTE_WORKTREE_WRITE_REASON) : '仅创建 Worktree 目录'}
                        >
                          {creating ? <Loader2 size={12} className="spin" /> : <Plus size={12} />}
                          <span>新建 Worktree</span>
                        </button>
                        <button
                          type="button"
                          className="primary"
                          disabled={!canCreateWorktrees || creating}
                          title={
                            !caps.canCreateWorktree
                              ? (caps.createWorktreeReason ?? REMOTE_WORKTREE_WRITE_REASON)
                              : '创建 Worktree 并立即在该目录启动新会话'
                          }
                          onClick={() => void handleCreateWorktree(true)}
                        >
                          <GitBranchPlus size={12} />
                          <span>新建并启动会话</span>
                        </button>
                      </div>
                    </div>
                  </form>

                  {/* Worktree list */}
                  <div className="wt-list-section">
                    {loading && list.length === 0 ? (
                      <div className="wt-empty-state">
                        <Loader2 size={15} className="spin" />
                        <span>正在检测 Git Worktree 列表与合并状态…</span>
                      </div>
                    ) : list.length === 0 ? (
                      <div className="wt-empty-state">
                        <span>未检测到 Worktree 条目</span>
                      </div>
                    ) : (
                      list.map((wt) => {
                        const { bound, busy } = getSessionsForWorktree(wt)
                        const mergeMeta = formatWorktreeMergeStatus(wt.mergeStatus)
                        const cmds = wt.isMain ? null : buildWorktreeMergeCommands(wt)
                        const rowRemoveGuard = computeWorktreeRemoveGuard({
                          worktree: wt,
                          busySessions: busy,
                          isRemote: caps.isRemote,
                          confirmForceDirty: false,
                          deleteBranch: false,
                          forceDeleteBranch: false
                        })
                        const startSessionDisabled =
                          wt.missing ||
                          creatingSessionForPath !== null ||
                          (!wt.isMain && !caps.canCreateWorktree)

                        return (
                          <div
                            key={wt.path}
                            className={`wt-item-card${wt.isMain ? ' is-main' : ''}${wt.missing || wt.prunable ? ' is-missing' : ''}`}
                          >
                            <div className="wt-item-top">
                              <div className="wt-item-heading">
                                <span className="wt-item-branch">
                                  {wt.isMain ? '主仓库' : '⎇'} {wt.branch ?? (wt.detached && wt.head ? `DETACHED ${wt.head.slice(0, 7)}` : '未命名')}
                                </span>
                                {wt.isMain && <span className="wt-pill is-main">MAIN</span>}
                                {(wt.missing || wt.prunable) && (
                                  <span
                                    className="wt-pill is-danger"
                                    title={wt.prunableReason ?? '目录已不存在于磁盘'}
                                  >
                                    目录缺失 / 可 Prune
                                  </span>
                                )}
                                {wt.locked && (
                                  <span
                                    className="wt-pill is-warn"
                                    title={wt.lockReason ?? '已通过 git worktree lock 锁定'}
                                  >
                                    已锁定
                                  </span>
                                )}
                                {!wt.missing && (
                                  <span
                                    className={`wt-pill ${wt.dirtyCount > 0 ? 'is-warn' : 'is-success'}`}
                                    title={
                                      wt.dirtyCount > 0
                                        ? `存在 ${wt.dirtyCount} 处未提交更改`
                                        : '工作区干净'
                                    }
                                  >
                                    {wt.dirtyCount > 0 ? `未提交 ${wt.dirtyCount}` : '干净'}
                                  </span>
                                )}
                                {!wt.isMain && (wt.ahead !== null || wt.behind !== null) && (
                                  <span
                                    className="wt-pill is-muted"
                                    title={`相对 ${wt.baseRef ?? '基线'}：领先 ${wt.ahead ?? 0}，落后 ${wt.behind ?? 0}`}
                                  >
                                    ↑{wt.ahead ?? 0} ↓{wt.behind ?? 0}
                                  </span>
                                )}
                                {!wt.isMain && (
                                  <span
                                    className={`wt-pill is-${mergeMeta.tone}`}
                                    title={mergeMeta.hint}
                                  >
                                    {mergeMeta.label}
                                  </span>
                                )}
                              </div>
                              <span
                                className="wt-session-count"
                                title={
                                  busy.length > 0
                                    ? `运行中会话：${busy.map((s) => s.title).join('、')}`
                                    : `共 ${bound.length} 个会话绑定至此工作树`
                                }
                              >
                                {bound.length} 会话{busy.length > 0 ? ` · ${busy.length} 运行中` : ''}
                              </span>
                            </div>

                            <div className="wt-item-path-row">
                              <code className="wt-item-path ellipsis" title={wt.path}>
                                {wt.path}
                              </code>
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                title="复制完整路径"
                                aria-label={`复制路径 ${wt.path}`}
                                onClick={() => void handleCopyText(`path:${wt.path}`, wt.path, '目录路径')}
                              >
                                {copiedKey === `path:${wt.path}` ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            </div>

                            <div className="wt-item-actions">
                              <button
                                type="button"
                                className="ghost wt-compact-btn"
                                disabled={startSessionDisabled}
                                title={
                                  wt.missing
                                    ? '目录已缺失，无法启动会话'
                                    : !wt.isMain && !caps.canCreateWorktree
                                      ? (caps.createWorktreeReason ?? REMOTE_WORKTREE_WRITE_REASON)
                                      : '在此工作树中新建会话'
                                }
                                onClick={() => void handleStartSessionInWorktree(wt)}
                              >
                                <Plus size={12} />
                                <span>新建会话</span>
                              </button>
                              <button
                                type="button"
                                className="ghost wt-compact-btn"
                                disabled={!caps.canUseTerminal || wt.missing || openingTerminalPath !== null}
                                title={
                                  wt.missing
                                    ? '目录已缺失'
                                    : caps.canUseTerminal
                                      ? '在右侧持久化终端打开此目录'
                                      : caps.terminalReason ?? '终端不可用'
                                }
                                onClick={() => void handleOpenInTerminal(wt)}
                              >
                                <Terminal size={12} />
                                <span>终端</span>
                              </button>
                              <button
                                type="button"
                                className="ghost wt-compact-btn"
                                disabled={!caps.canOpenExternalIde || wt.missing}
                                title={
                                  wt.missing
                                    ? '目录已缺失'
                                    : caps.canOpenExternalIde
                                      ? '在外部 IDE 打开此工作树目录'
                                      : caps.externalIdeReason ?? '外部 IDE 不可用'
                                }
                                onClick={() =>
                                  void launchExternalIde({
                                    projectId: project.id,
                                    worktreePath: wt.isMain ? null : wt.path
                                  })
                                }
                              >
                                <ExternalLink size={12} />
                                <span>外部 IDE</span>
                              </button>
                              {cmds && (
                                <>
                                  <button
                                    type="button"
                                    className="ghost wt-compact-btn"
                                    title={`复制合入命令：${cmds.mergeCommand}`}
                                    onClick={() =>
                                      void handleCopyText(
                                        `merge:${wt.path}`,
                                        cmds.mergeCommand,
                                        'Merge 命令'
                                      )
                                    }
                                  >
                                    {copiedKey === `merge:${wt.path}` ? (
                                      <Check size={12} />
                                    ) : (
                                      <Copy size={12} />
                                    )}
                                    <span>复制 Merge</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="ghost wt-compact-btn"
                                    title={`复制变基命令：${cmds.rebaseCommand}`}
                                    onClick={() =>
                                      void handleCopyText(
                                        `rebase:${wt.path}`,
                                        cmds.rebaseCommand,
                                        'Rebase 命令'
                                      )
                                    }
                                  >
                                    {copiedKey === `rebase:${wt.path}` ? (
                                      <Check size={12} />
                                    ) : (
                                      <Copy size={12} />
                                    )}
                                    <span>复制 Rebase</span>
                                  </button>
                                </>
                              )}
                              {!wt.isMain && (
                                <button
                                  type="button"
                                  className="ghost wt-compact-btn wt-danger-btn"
                                  disabled={!rowRemoveGuard.canOpenRemove}
                                  title={
                                    rowRemoveGuard.blockedReason ??
                                    '安全清理此 Worktree（二次确认，保留会话历史与 Token 账本）'
                                  }
                                  onClick={() => openRemoveConfirm(wt)}
                                >
                                  <Trash2 size={12} />
                                  <span>清理</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </ModalShell>

      {/* Secondary safety confirmation dialog for Worktree removal */}
      <ModalShell
        open={Boolean(open && project && removeTarget)}
        onClose={() => {
          if (!removing) setRemoveTarget(null)
        }}
        role="alertdialog"
        zIndexVar="confirm"
        busy={removing}
        ariaLabelledBy="wt-remove-confirm-title"
        cardClassName="confirm-dialog-card wt-remove-confirm-card"
        focusResetKey={removeTarget?.path}
      >
        {project && removeTarget && removeGuard && (
          <>
            <div className="confirm-dialog-header">
              <div className="confirm-dialog-icon danger" aria-hidden="true">
                <AlertTriangle size={16} />
              </div>
              <div className="confirm-dialog-heading">
                <h3 id="wt-remove-confirm-title" className="confirm-dialog-title">
                  安全清理 Git Worktree
                </h3>
              </div>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                disabled={removing}
                aria-label="关闭清理确认弹窗"
                onClick={() => setRemoveTarget(null)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="confirm-dialog-body wt-remove-confirm-body">
              <p className="confirm-dialog-message">
                确认移除 Worktree「{formatWorktreeDisplayTitle(removeTarget)}」？
              </p>

              <div className="confirm-dialog-details">
                <div className="confirm-dialog-detail-line">目录：{removeTarget.path}</div>
                <div className="confirm-dialog-detail-line">
                  合并状态：{formatWorktreeMergeStatus(removeTarget.mergeStatus).label}（
                  {formatWorktreeMergeStatus(removeTarget.mergeStatus).hint}）
                </div>
                <div className="confirm-dialog-detail-line">
                  关联会话：{removeTargetSessionMeta.bound.length} 个（清理后将自动解除目录绑定，
                  <strong>会话记录、聊天历史与 Token 账本将永久保留</strong>）
                </div>
              </div>

              {removeGuard.blockedReason && (
                <div className="wt-banner is-danger" role="alert">
                  <AlertTriangle size={14} />
                  <span>{removeGuard.blockedReason}</span>
                </div>
              )}

              {removeGuard.requiresForceDirty && (
                <label className="wt-confirm-check is-danger">
                  <input
                    type="checkbox"
                    checked={confirmForceDirty}
                    disabled={removing}
                    onChange={(e) => setConfirmForceDirty(e.target.checked)}
                  />
                  <span>
                    该目录仍有 <strong>{removeTarget.dirtyCount}</strong> 处未提交修改，确认使用{' '}
                    <code>--force</code> 强制删除并丢弃未提交改动
                  </span>
                </label>
              )}

              {removeTarget.branch && (
                <div className="wt-confirm-branch-group">
                  <label className="wt-confirm-check">
                    <input
                      type="checkbox"
                      checked={deleteBranch}
                      disabled={removing}
                      onChange={(e) => {
                        setDeleteBranch(e.target.checked)
                        if (!e.target.checked) setForceDeleteBranch(false)
                      }}
                    />
                    <span>
                      同时删除本地分支 <code>{removeTarget.branch}</code>（默认使用安全{' '}
                      <code>git branch -d</code>）
                    </span>
                  </label>

                  {removeGuard.canForceDeleteBranch && (
                    <label className="wt-confirm-check is-warn">
                      <input
                        type="checkbox"
                        checked={forceDeleteBranch}
                        disabled={removing}
                        onChange={(e) => setForceDeleteBranch(e.target.checked)}
                      />
                      <span>
                        {removeGuard.requiresForceDeleteBranch
                          ? `分支尚未完全合入基线，确认使用 git branch -D 强制删除（必选）`
                          : `使用 git branch -D 强制删除分支（补丁等价合入或无基线时可选）`}
                      </span>
                    </label>
                  )}
                </div>
              )}
            </div>

            <div className="confirm-dialog-footer">
              <div className="confirm-dialog-actions">
                <button
                  type="button"
                  disabled={removing}
                  onClick={() => setRemoveTarget(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={!removeGuard.canSubmitRemove || removing}
                  onClick={() => void handleConfirmRemove()}
                >
                  {removing ? <Loader2 size={12} className="spin" /> : null}
                  <span>确认清理</span>
                </button>
              </div>
            </div>
          </>
        )}
      </ModalShell>
    </>
  )
}
