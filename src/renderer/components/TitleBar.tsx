import React, { useCallback, useMemo } from 'react'
import {
  ChevronRight,
  GitBranch,
  PanelLeft,
  PanelRight,
  Radio,
  Settings,
  Sparkles
} from 'lucide-react'
import { useLayoutStore } from '../stores/layoutStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge } from '../transport/ElectronIpcTransport'
import { detectTitleBarPlatformMode } from '../utils/layoutClamp'

export const TitleBar: React.FC = () => {
  const { projects, sessions, selectedProjectId, activeSessionId, setSettingsOpen } =
    useWorkspaceStore()
  const { leftCollapsed, rightCollapsed, toggleLeftCollapsed, toggleRightCollapsed } = useLayoutStore()
  const caps = useRemoteCapabilities()
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()

  const platformMode = useMemo(() => {
    const hint =
      typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : ''
    return detectTitleBarPlatformMode(isLocalElectron, hint)
  }, [isLocalElectron])

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )
  const activeProject = useMemo(
    () =>
      projects.find((p) => p.id === (activeSession?.projectId ?? selectedProjectId)) ?? null,
    [projects, activeSession, selectedProjectId]
  )

  const handleCopyProjectPath = useCallback(async () => {
    if (!activeProject?.rootPath) return
    const targetPath = activeProject.rootPath
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(targetPath)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = targetPath
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand('copy')
        document.body.removeChild(textarea)
      }
      pushToast({
        id: 'titlebar-copy-project-path',
        tone: 'success',
        message: `已复制项目路径：${targetPath}`,
        durationMs: 2200
      })
    } catch {
      pushToast({
        id: 'titlebar-copy-project-path',
        tone: 'error',
        message: '复制项目路径失败，请检查剪贴板权限',
        durationMs: 3000
      })
    }
  }, [activeProject])

  const leftToggleLabel = leftCollapsed
    ? '展开左侧项目栏 (Ctrl+B)'
    : '收起左侧项目栏 (Ctrl+B)'
  const rightToggleLabel = rightCollapsed
    ? '展开右侧工作台 (Ctrl+J)'
    : '收起右侧工作台 (Ctrl+J)'

  return (
    <header className={`app-titlebar platform-${platformMode}`}>
      <div className="titlebar-left">
        <div className="titlebar-brand" title="Patchbay — 跨 Agent 编排与审阅工作台">
          <span className="brand-mark" aria-hidden="true">
            <Sparkles size={13} strokeWidth={2.1} />
          </span>
          <span className="brand-name">Patchbay</span>
        </div>

        <button
          type="button"
          className={`icon-btn titlebar-btn ${!leftCollapsed ? 'is-active' : ''}`}
          title={leftToggleLabel}
          aria-label={leftToggleLabel}
          aria-pressed={!leftCollapsed}
          onClick={toggleLeftCollapsed}
        >
          <PanelLeft size={15} strokeWidth={1.75} />
        </button>

        {activeProject && (
          <div className="titlebar-breadcrumb">
            <button
              type="button"
              className="breadcrumb-project ellipsis"
              title={`点击复制项目路径：${activeProject.rootPath}`}
              aria-label={`复制项目路径：${activeProject.name}`}
              onClick={() => void handleCopyProjectPath()}
            >
              {activeProject.name}
            </button>
            {activeProject.vcsType !== 'none' && (
              <span className={`pill-vcs ${activeProject.vcsType}`}>
                <GitBranch size={11} strokeWidth={2} />
                {activeProject.vcsType.toUpperCase()}
              </span>
            )}
            {activeSession && (
              <>
                <ChevronRight size={12} className="breadcrumb-sep" aria-hidden="true" />
                <span className={`pill-engine ${activeSession.engine}`}>
                  {activeSession.engine === 'agy' ? 'AGY' : 'CDX'}
                </span>
                <span className="breadcrumb-session ellipsis" title={activeSession.title}>
                  {activeSession.title}
                </span>
              </>
            )}
          </div>
        )}
      </div>

      <div className="titlebar-right">
        {isLocalElectron && (
          <button
            type="button"
            className={`titlebar-pill-btn ${caps.isRemote ? 'remote-active' : ''}`}
            title={
              caps.isRemote
                ? '管理远程主机连接或切回本地工作台'
                : '作为副机连接远程主力机（Remote Host 模式）'
            }
            aria-label={caps.isRemote ? '管理远程主机连接' : '连接远程主机'}
            onClick={openConnectView}
          >
            <Radio size={13} strokeWidth={1.9} />
            <span>{caps.isRemote ? '远程已连' : '远程主机'}</span>
          </button>
        )}

        <button
          type="button"
          className="icon-btn titlebar-btn"
          title="设置中心 (Ctrl+, · 含全局用量账本与上下文策略)"
          aria-label="打开设置中心 (Ctrl+,)"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={15} strokeWidth={1.75} />
        </button>

        <span className="titlebar-divider" aria-hidden="true" />

        <button
          type="button"
          className={`icon-btn titlebar-btn ${!rightCollapsed ? 'is-active' : ''}`}
          title={rightToggleLabel}
          aria-label={rightToggleLabel}
          aria-pressed={!rightCollapsed}
          onClick={toggleRightCollapsed}
        >
          <PanelRight size={15} strokeWidth={1.75} />
        </button>
      </div>
    </header>
  )
}
