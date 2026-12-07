import React, { useCallback, useMemo } from 'react'
import { ArrowUpLeft, ChevronRight, GitBranch, Sparkles } from 'lucide-react'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import { detectTitleBarPlatformMode } from '../utils/layoutClamp'
import { RightWorkbench } from './RightWorkbench'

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
  const { projects, sessions, selectedProjectId, activeSessionId, loading } = useWorkspaceStore()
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

  const scopedSession = useMemo(
    () =>
      targetProject
        ? sessions.find((s) => s.id === activeSessionId && s.projectId === targetProject.id) ?? null
        : null,
    [sessions, activeSessionId, targetProject]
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
                  title={`当前项目版本控制：${targetProject.vcsType.toUpperCase()}`}
                >
                  <GitBranch size={11} strokeWidth={2} />
                  {targetProject.vcsType.toUpperCase()}
                </span>
              )}
              {scopedSession && (
                <>
                  <ChevronRight size={12} className="breadcrumb-sep" aria-hidden="true" />
                  <span
                    className={`pill-engine ${scopedSession.engine}`}
                    title={`关联会话引擎：${scopedSession.engine === 'agy' ? 'Antigravity (AGY)' : 'Codex (CDX)'}`}
                  >
                    {scopedSession.engine === 'agy' ? 'AGY' : 'CDX'}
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
          <RightWorkbench isDetachedWindow />
        )}
      </main>

      {globalHosts}
    </div>
  )
}
