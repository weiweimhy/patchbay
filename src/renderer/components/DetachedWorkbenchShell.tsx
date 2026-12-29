import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ArrowUpLeft, ChevronRight, GitBranch, MessageSquareText, Send, Sparkles } from 'lucide-react'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import {
  diffReviewCommentsStore,
  formatDiffReviewCommentsMarkdown,
  useDiffReviewCommentsStore
} from '../utils/diffReviewCommentsStore'
import { detectTitleBarPlatformMode } from '../utils/layoutClamp'
import { LazyViewFallback } from './LazyViewFallback'

const RightWorkbench = lazy(() =>
  import('./RightWorkbench').then((m) => ({
    default: m.RightWorkbench
  }))
)

export interface DetachedWorkbenchShellProps {
  requestedProjectId: string | null
  globalHosts: React.ReactNode
}

/**
 * Compact full-width review window shell (`windowRole=workbench`).
 * Shares the same main-process PatchbayCore & SQLite connection while letting users review
 * full-file CM6 inline Diffs, Git/SVN history/blame, and persistent terminals on a second monitor.
 */
export const DetachedWorkbenchShell: React.FC<DetachedWorkbenchShellProps> = ({
  requestedProjectId,
  globalHosts
}) => {
  const { projects, sessions, selectedProjectId, activeSessionId, loading } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      loading: s.loading
    }))
  )
  const isLocalElectron = hasLocalIpcBridge()

  const platformHint = useMemo(
    () => (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : ''),
    []
  )
  const platformMode = useMemo(
    () => detectTitleBarPlatformMode(isLocalElectron, platformHint),
    [isLocalElectron, platformHint]
  )

  const targetProject = useMemo(
    () =>
      projects.find((p) => p.id === (selectedProjectId ?? requestedProjectId)) ?? null,
    [projects, selectedProjectId, requestedProjectId]
  )
  const targetProjectVcsBranch = useWorkbenchStore((s) =>
    targetProject ? s.byProject[targetProject.id]?.vcsBranch ?? null : null
  )

  const scopedSession = useMemo(
    () =>
      targetProject
        ? sessions.find((s) => s.id === activeSessionId && s.projectId === targetProject.id) ?? null
        : null,
    [sessions, activeSessionId, targetProject]
  )

  const commentsByProject = useDiffReviewCommentsStore((s) => s.byProject)
  const pendingComments = useMemo(
    () => (targetProject ? commentsByProject[targetProject.id] ?? [] : []),
    [targetProject, commentsByProject]
  )
  const [dispatchingComments, setDispatchingComments] = useState(false)
  const dispatchingCommentsRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleDetachedDispatchComments = useCallback(
    async (mode: 'insert' | 'send') => {
      if (!targetProject || pendingComments.length === 0 || dispatchingCommentsRef.current) return
      if (typeof transport.dispatchDiffReviewAction !== 'function') {
        pushToast({
          message: '当前运行环境不支持跨窗回发批注，批注草稿已保留',
          tone: 'warn',
          durationMs: 3200
        })
        return
      }
      dispatchingCommentsRef.current = true
      setDispatchingComments(true)
      try {
        const markdown = formatDiffReviewCommentsMarkdown(pendingComments)
        const commentIds = pendingComments.map((c) => c.id)
        const res = await transport.dispatchDiffReviewAction({
          projectId: targetProject.id,
          sessionId: scopedSession?.id ?? null,
          mode,
          markdown,
          commentIds
        })
        if (!res.delivered) {
          pushToast({
            message: res.message ?? '未能送达主窗口目标会话，批注草稿已保留',
            tone: 'warn',
            durationMs: 3600
          })
          return
        }
        // Only remove comments locally for `send` (where core.startPromptAsync already succeeded);
        // for `insert`, the primary window removes them after actually writing into the composer draft.
        if (mode === 'send') {
          diffReviewCommentsStore.getState().removeCommentsByIds(targetProject.id, commentIds)
        }
        pushToast({
          message:
            mode === 'send'
              ? `已将 ${commentIds.length} 条审阅批注发送至主窗口活跃会话`
              : `已向主窗口投递 ${commentIds.length} 条审阅批注，写入输入框后自动清理草稿`,
          tone: 'success',
          durationMs: 2800
        })
      } catch (err) {
        pushToast({
          message: `回发批注失败（批注已保留）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3600
        })
      } finally {
        dispatchingCommentsRef.current = false
        if (mountedRef.current) {
          setDispatchingComments(false)
        }
      }
    },
    [targetProject, pendingComments, scopedSession]
  )

  const handleCopyProjectPath = useCallback(async () => {
    if (!targetProject?.rootPath) return
    const ok = await copyToClipboard(targetProject.rootPath)
    pushToast({
      id: 'detached-copy-project-path',
      tone: ok ? 'success' : 'error',
      message: ok ? `已复制项目路径：${targetProject.rootPath}` : '复制项目路径失败',
      durationMs: 2200
    })
  }, [targetProject])

  const handleFocusPrimary = useCallback(() => {
    void transport.focusPrimaryWindow?.().catch((err) => {
      pushToast({
        id: 'detached-focus-primary-error',
        tone: 'error',
        message: `切回主窗口失败：${err instanceof Error ? err.message : String(err)}`,
        durationMs: 2800
      })
    })
  }, [])

  return (
    <div className="detached-workbench-shell">
      <header className={`app-titlebar detached-workbench-titlebar platform-${platformMode}`}>
        <div className="titlebar-left">
          <div className="titlebar-brand" title="Patchbay 独立审阅窗（关闭此窗不影响主窗口或后台任务）">
            <span className="brand-mark" aria-hidden="true">
              <Sparkles size={13} strokeWidth={2.1} />
            </span>
            <span className="brand-name">Patchbay</span>
          </div>

          <span
            className="detached-workbench-badge"
            title="与主窗口共享同一后端与数据库，关闭本窗口不会中断后台 Agent 任务"
          >
            独立审阅窗
          </span>

          {targetProject && (
            <div className="titlebar-breadcrumb">
              <button
                type="button"
                className="breadcrumb-project ellipsis"
                title={`点击复制项目路径：${targetProject.rootPath}`}
                aria-label={`复制项目路径：${targetProject.name}`}
                onClick={() => void handleCopyProjectPath()}
              >
                {targetProject.name}
              </button>
              {targetProject.vcsType !== 'none' && (
                <span
                  className={`pill-vcs ${targetProject.vcsType}`}
                  title={
                    targetProjectVcsBranch
                      ? `当前项目版本控制：${targetProject.vcsType.toUpperCase()}（${targetProjectVcsBranch}）`
                      : `当前项目版本控制：${targetProject.vcsType.toUpperCase()}`
                  }
                >
                  <GitBranch size={11} strokeWidth={2} />
                  <span className="ellipsis">
                    {targetProjectVcsBranch || targetProject.vcsType.toUpperCase()}
                  </span>
                </span>
              )}
              {scopedSession && (
                <>
                  <ChevronRight size={12} className="breadcrumb-sep" aria-hidden="true" />
                  <span
                    className={`pill-engine ${scopedSession.engine}`}
                    title={`关联会话引擎：${
                      scopedSession.engine === 'agy'
                        ? 'Antigravity (AGY)'
                        : scopedSession.engine === 'codex'
                          ? 'Codex (CDX)'
                          : 'WorkBuddy (WB)'
                    }`}
                  >
                    {scopedSession.engine === 'agy'
                      ? 'AGY'
                      : scopedSession.engine === 'codex'
                        ? 'CDX'
                        : 'WB'}
                  </span>
                  <span className="breadcrumb-session ellipsis" title={scopedSession.title}>
                    {scopedSession.title}
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        <div className="titlebar-right">
          {targetProject && pendingComments.length > 0 && (
            <div className="detached-review-dispatch-group">
              <button
                type="button"
                className="titlebar-pill-btn detached-review-insert-btn"
                disabled={dispatchingComments}
                title={`将 ${pendingComments.length} 条待发批注汇总插入主窗口输入框`}
                onClick={() => void handleDetachedDispatchComments('insert')}
              >
                <MessageSquareText size={12} />
                <span>插入主窗 ({pendingComments.length})</span>
              </button>
              <button
                type="button"
                className="titlebar-pill-btn detached-review-send-btn"
                disabled={dispatchingComments}
                title={`一键将 ${pendingComments.length} 条待发批注发送给主窗口当前活跃会话`}
                onClick={() => void handleDetachedDispatchComments('send')}
              >
                <Send size={12} />
                <span>{dispatchingComments ? '发送中…' : '发回主窗会话'}</span>
              </button>
            </div>
          )}
          <span className="detached-workbench-hint">关闭此窗不影响后台任务</span>
          <button
            type="button"
            className="titlebar-pill-btn detached-return-btn"
            title="切回并聚焦 Patchbay 主窗口"
            aria-label="返回主窗"
            onClick={handleFocusPrimary}
          >
            <ArrowUpLeft size={13} strokeWidth={2} />
            <span>返回主窗</span>
          </button>
        </div>
      </header>

      <main className="detached-workbench-main">
        {!loading && !targetProject ? (
          <div className="detached-workbench-empty">
            <div className="workbench-empty-card">
              <h4 className="workbench-empty-title">未找到对应项目</h4>
              <p className="workbench-empty-desc">
                目标项目可能已在主窗口中移除，请返回主窗口重新选择项目后再弹出独立审阅窗。
              </p>
              <button type="button" className="primary" onClick={handleFocusPrimary}>
                返回主窗
              </button>
            </div>
          </div>
        ) : (
          <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载独立审阅工作台…" />}>
            <RightWorkbench isDetachedWindow />
          </Suspense>
        )}
      </main>

      {globalHosts}
    </div>
  )
}
