import React, { useEffect, useMemo, useRef, useState } from 'react'
import '../styles/10-modals-settings.css'
import { useShallow } from 'zustand/react/shallow'
import { AlertTriangle, GitBranchPlus, Info, Loader2, Lock, X } from 'lucide-react'
import type { EngineId } from '@shared/events'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type { SessionWorktreeBindingInput } from '@shared/types'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore, type WorktreeDialogRequest } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  buildDirtyForkWarning,
  EMPTY_WORKTREES,
  formatWorktreeDisplayTitle,
  getWorktreeActionDisabledReason
} from '../utils/worktreeHelpers'
import { ModalShell } from './ModalShell'

export interface CreateWorktreeDialogProps {
  open: boolean
  request: WorktreeDialogRequest | null
  onClose: () => void
}

export const CreateWorktreeDialog: React.FC<CreateWorktreeDialogProps> = ({
  open,
  request,
  onClose
}) => {
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const caps = useRemoteCapabilities()
  const projectId = request?.projectId ?? null

  const {
    projects,
    sessions,
    settings,
    worktrees,
    createSession,
    refreshWorkspace,
    refreshProjectWorktrees,
    selectSession
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      settings: s.settings,
      worktrees: projectId ? s.worktreesByProject[projectId] : undefined,
      createSession: s.createSession,
      refreshWorkspace: s.refreshWorkspace,
      refreshProjectWorktrees: s.refreshProjectWorktrees,
      selectSession: s.selectSession
    }))
  )

  const project = useMemo(
    () => (projectId ? projects.find((p) => p.id === projectId) ?? null : null),
    [projectId, projects]
  )
  const sourceSession = useMemo(
    () =>
      request?.mode === 'fork-session'
        ? sessions.find((s) => s.id === request.sourceSessionId) ?? null
        : null,
    [request, sessions]
  )

  const linkedWorktrees = useMemo(
    () => (worktrees ?? EMPTY_WORKTREES).filter((wt) => !wt.isMain && !wt.bare && !wt.missing),
    [worktrees]
  )

  const branchInputRef = useRef<HTMLInputElement | null>(null)
  const [bindingMode, setBindingMode] = useState<'create' | 'existing'>('create')
  const [selectedExistingPath, setSelectedExistingPath] = useState('')
  const [branch, setBranch] = useState('')
  const [baseRef, setBaseRef] = useState('HEAD')
  const [useExistingBranch, setUseExistingBranch] = useState(false)
  const [sessionTitle, setSessionTitle] = useState('')
  const [engine, setEngine] = useState<EngineId>('agy')

  const [dirtyCount, setDirtyCount] = useState<number>(0)
  const [checkingDirty, setCheckingDirty] = useState(false)
  const [resolvedUpToMessageId, setResolvedUpToMessageId] = useState<string | null>(null)
  const [resolvingMessage, setResolvingMessage] = useState(false)
  const [sourceHasNoMessages, setSourceHasNoMessages] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const disabledReason = project
    ? getWorktreeActionDisabledReason(project, caps.isRemote, caps.canCreateWorktree)
    : '未找到目标项目'
  const isFork = request?.mode === 'fork-session'
  const isActionAllowed = disabledReason === null && (!isFork || Boolean(sourceSession))

  const resetKey = request
    ? request.mode === 'fork-session'
      ? `fork:${request.sourceSessionId}:${request.upToMessageId ?? 'latest'}`
      : `create:${request.projectId}:${request.groupId ?? ''}`
    : 'closed'

  // Reset form fields and probe source state when dialog opens
  useEffect(() => {
    if (!open || !request || !project) return
    let cancelled = false
    setBindingMode('create')
    setSelectedExistingPath(linkedWorktrees[0]?.path ?? '')
    setBranch('')
    setBaseRef('HEAD')
    setUseExistingBranch(false)
    setError(null)
    setDirtyCount(0)
    setSourceHasNoMessages(false)

    if (request.mode === 'create-session') {
      setSessionTitle('')
      setEngine(project.defaultEngine ?? settings?.defaultEngine ?? 'agy')
      setResolvedUpToMessageId(null)
      setResolvingMessage(false)
    } else if (sourceSession) {
      setSessionTitle(`${sourceSession.title} (Fork)`)
      setEngine(sourceSession.engine)
      if (request.upToMessageId) {
        setResolvedUpToMessageId(request.upToMessageId)
        setResolvingMessage(false)
      } else {
        setResolvedUpToMessageId(null)
        setResolvingMessage(true)
        void transport
          .getSessionMessages(sourceSession.id)
          .then((msgs) => {
            if (cancelled || !mountedRef.current) return
            const last = msgs.length > 0 ? msgs[msgs.length - 1] : null
            if (last) {
              setResolvedUpToMessageId(last.id)
              setSourceHasNoMessages(false)
            } else {
              setResolvedUpToMessageId(null)
              setSourceHasNoMessages(true)
            }
          })
          .catch(() => {
            if (cancelled || !mountedRef.current) return
            setSourceHasNoMessages(true)
          })
          .finally(() => {
            if (!cancelled && mountedRef.current) {
              setResolvingMessage(false)
            }
          })
      }
    }

    if (project.vcsType === 'git' && !project.rootPathMissing) {
      void refreshProjectWorktrees(project.id, { includeStatus: false }).catch(() => undefined)
      if (request.mode === 'fork-session') {
        setCheckingDirty(true)
        void transport
          .getVcsStatus(project.id, sourceSession?.worktreePath ?? null)
          .then((entries) => {
            if (!cancelled && mountedRef.current) {
              setDirtyCount(entries.length)
            }
          })
          .catch(() => {
            if (!cancelled && mountedRef.current) {
              setDirtyCount(0)
            }
          })
          .finally(() => {
            if (!cancelled && mountedRef.current) {
              setCheckingDirty(false)
            }
          })
      }
    }

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, resetKey])

  // Keep selectedExistingPath populated when linkedWorktrees loads
  useEffect(() => {
    if (!selectedExistingPath && linkedWorktrees.length > 0) {
      setSelectedExistingPath(linkedWorktrees[0]!.path)
    }
  }, [linkedWorktrees, selectedExistingPath])

  const dirtyWarning = isFork ? buildDirtyForkWarning(dirtyCount, baseRef) : null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!request || !project || !isActionAllowed || submitting) return
    if (isFork && resolvingMessage) return

    const trimmedBranch = branch.trim()
    const trimmedBase = baseRef.trim() || 'HEAD'
    const trimmedTitle = sessionTitle.trim()

    let worktreeBinding: SessionWorktreeBindingInput
    if (bindingMode === 'existing') {
      if (!selectedExistingPath) {
        setError('请选择一个已有 Worktree')
        return
      }
      worktreeBinding = { mode: 'existing', worktreePath: selectedExistingPath }
    } else {
      if (useExistingBranch && !trimmedBranch) {
        setError('复用已有分支时必须填写本地分支名')
        return
      }
      worktreeBinding = {
        mode: 'create',
        branch: trimmedBranch || undefined,
        baseRef: useExistingBranch ? undefined : trimmedBase,
        useExistingBranch
      }
    }

    setSubmitting(true)
    setError(null)
    try {
      if (request.mode === 'create-session') {
        const defaults = resolveProjectSessionDefaults(project, settings, {
          canUseAutoMode: caps.canUseAutoMode,
          canUseTurboMode: caps.canUseTurboMode
        })
        const created = await createSession({
          projectId: project.id,
          groupId: request.groupId ?? null,
          title: trimmedTitle || undefined,
          engine,
          model: engine === defaults.engine ? defaults.model : undefined,
          mode: defaults.mode,
          worktree: worktreeBinding
        })
        if (!mountedRef.current) return
        pushToast({
          tone: 'success',
          message: `已在 Worktree（${created.worktreeBranch ?? '工作树'}）创建会话「${created.title}」`
        })
        onClose()
        return
      }

      if (!sourceSession) {
        setError('源会话不存在或已被删除')
        return
      }

      if (resolvedUpToMessageId) {
        const result = await transport.forkSessionFromMessage({
          sourceSessionId: sourceSession.id,
          upToMessageId: resolvedUpToMessageId,
          title: trimmedTitle || undefined,
          targetEngine: engine,
          worktree: worktreeBinding
        })
        await Promise.all([
          refreshWorkspace(),
          refreshProjectWorktrees(project.id, { includeStatus: false }).catch(() => undefined)
        ])
        await selectSession(result.newSession.id)
        if (!mountedRef.current) return
        pushToast({
          tone: 'success',
          message:
            result.forkMode === 'native'
              ? `已通过原生分叉在 Worktree（${result.newSession.worktreeBranch ?? '新分支'}）创建「${result.newSession.title}」`
              : `已通过交接摘要在 Worktree（${result.newSession.worktreeBranch ?? '新分支'}）分叉「${result.newSession.title}」`
        })
        onClose()
      } else {
        // Empty source session: create a fresh session bound to the target worktree
        const created = await createSession({
          projectId: project.id,
          groupId: sourceSession.groupId,
          title: trimmedTitle || undefined,
          engine,
          model: engine === sourceSession.engine ? sourceSession.model : undefined,
          mode: sourceSession.mode,
          worktree: worktreeBinding
        })
        if (!mountedRef.current) return
        pushToast({
          tone: 'success',
          message: `源会话暂无消息，已在新 Worktree（${created.worktreeBranch ?? '工作树'}）创建同配置会话「${created.title}」`
        })
        onClose()
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  return (
    <ModalShell
      open={open && Boolean(request)}
      onClose={() => {
        if (!submitting) onClose()
      }}
      busy={submitting}
      ariaLabelledBy="create-worktree-dialog-title"
      cardClassName="wt-create-dialog"
      initialFocusRef={branchInputRef}
      focusResetKey={resetKey}
    >
      {request && (
        <form onSubmit={(e) => void handleSubmit(e)} className="wt-dialog-form">
          <div className="modal-header">
            <div className="wt-modal-title-group">
              <GitBranchPlus size={16} aria-hidden="true" />
              <h3 id="create-worktree-dialog-title" className="ellipsis wt-modal-title">
                {isFork
                  ? `Fork 到新 Worktree · ${sourceSession?.title ?? '会话'}`
                  : `在新 Worktree 中新建会话 · ${project?.name ?? '项目'}`}
              </h3>
            </div>
            <button
              type="button"
              className="icon-btn"
              disabled={submitting}
              title="关闭 (Esc)"
              aria-label="关闭弹窗"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>

          <div className="modal-body wt-dialog-body">
            {disabledReason && (
              <div className={`wt-banner ${caps.isRemote ? 'is-info' : 'is-warn'}`} role="alert">
                {caps.isRemote ? <Lock size={14} /> : <AlertTriangle size={14} />}
                <span>{disabledReason}</span>
              </div>
            )}

            {dirtyWarning && (
              <div className="wt-banner is-warn" role="status" data-testid="wt-fork-dirty-warning">
                <AlertTriangle size={14} />
                <span>{dirtyWarning}</span>
              </div>
            )}

            {isFork && checkingDirty && !dirtyWarning && (
              <div className="wt-subtle-note">
                <Loader2 size={12} className="spin" />
                <span>正在检测源工作区未提交修改…</span>
              </div>
            )}

            {isFork && sourceHasNoMessages && !resolvingMessage && (
              <div className="wt-banner is-info" role="status">
                <Info size={14} />
                <span>源会话尚无历史消息，提交后将在目标 Worktree 中创建同配置空白会话。</span>
              </div>
            )}

            {isFork && request.upToMessageId && (
              <div className="wt-subtle-note">
                <Info size={12} />
                <span>将从指定消息节点分叉上下文，并在独立 Worktree 目录继续执行。</span>
              </div>
            )}

            {error && (
              <div className="wf-error-banner" role="alert">
                <span className="wf-inline-flex">
                  <AlertTriangle size={13} />
                  <span>{error}</span>
                </span>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label="关闭错误提示"
                  onClick={() => setError(null)}
                >
                  <X size={12} />
                </button>
              </div>
            )}

            {linkedWorktrees.length > 0 && (
              <div className="wt-mode-toggle" role="radiogroup" aria-label="目标 Worktree 选择方式">
                <label className={`wt-mode-option${bindingMode === 'create' ? ' is-active' : ''}`}>
                  <input
                    type="radio"
                    name="wt-binding-mode"
                    checked={bindingMode === 'create'}
                    disabled={!isActionAllowed || submitting}
                    onChange={() => setBindingMode('create')}
                  />
                  <span>创建新 Worktree（推荐）</span>
                </label>
                <label className={`wt-mode-option${bindingMode === 'existing' ? ' is-active' : ''}`}>
                  <input
                    type="radio"
                    name="wt-binding-mode"
                    checked={bindingMode === 'existing'}
                    disabled={!isActionAllowed || submitting}
                    onChange={() => setBindingMode('existing')}
                  />
                  <span>复用已有 Worktree ({linkedWorktrees.length})</span>
                </label>
              </div>
            )}

            {bindingMode === 'create' ? (
              <>
                <div className="wt-create-grid">
                  <label className="wt-field">
                    <span>分支名{useExistingBranch ? '（必填已有分支）' : '（留空自动生成）'}</span>
                    <input
                      ref={branchInputRef}
                      type="text"
                      value={branch}
                      disabled={!isActionAllowed || submitting}
                      placeholder={
                        useExistingBranch ? '例如 feat/existing' : '例如 feat/fix-bug（留空生成 wt/...）'
                      }
                      onChange={(e) => setBranch(e.target.value)}
                    />
                  </label>
                  <label className="wt-field">
                    <span>基线 Ref</span>
                    <input
                      type="text"
                      value={baseRef}
                      disabled={!isActionAllowed || submitting || useExistingBranch}
                      placeholder="HEAD"
                      onChange={(e) => setBaseRef(e.target.value)}
                    />
                  </label>
                </div>
                <label className="wt-checkbox-inline">
                  <input
                    type="checkbox"
                    checked={useExistingBranch}
                    disabled={!isActionAllowed || submitting}
                    onChange={(e) => setUseExistingBranch(e.target.checked)}
                  />
                  <span>复用已有本地分支（不新建 `-b`）</span>
                </label>
              </>
            ) : (
              <label className="wt-field">
                <span>选择已有 Worktree</span>
                <select
                  value={selectedExistingPath}
                  disabled={!isActionAllowed || submitting}
                  onChange={(e) => setSelectedExistingPath(e.target.value)}
                >
                  {linkedWorktrees.map((wt) => (
                    <option key={wt.path} value={wt.path}>
                      {formatWorktreeDisplayTitle(wt)} — {wt.path}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className="wt-create-grid">
              <label className="wt-field">
                <span>会话标题（可选）</span>
                <input
                  type="text"
                  value={sessionTitle}
                  disabled={!isActionAllowed || submitting}
                  placeholder={isFork ? '默认沿用源会话标题' : '留空使用默认标题'}
                  onChange={(e) => setSessionTitle(e.target.value)}
                />
              </label>
              <label className="wt-field">
                <span>执行引擎</span>
                <select
                  value={engine}
                  disabled={!isActionAllowed || submitting}
                  onChange={(e) => setEngine(e.target.value as EngineId)}
                >
                  <option value="agy">Antigravity (AGY)</option>
                  <option value="codex">Codex (app-server)</option>
                  <option value="workbuddy">WorkBuddy (codebuddy --acp)</option>
                </select>
              </label>
            </div>
          </div>

          <div className="modal-footer wt-dialog-footer">
            <button type="button" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className="primary"
              disabled={!isActionAllowed || submitting || (isFork && resolvingMessage)}
            >
              {submitting || (isFork && resolvingMessage) ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <GitBranchPlus size={12} />
              )}
              <span>{isFork ? 'Fork 到 Worktree' : '创建并启动会话'}</span>
            </button>
          </div>
        </form>
      )}
    </ModalShell>
  )
}
