import React, { useMemo } from 'react'
import {
  BarChart3,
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
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge } from '../transport/ElectronIpcTransport'

export const TitleBar: React.FC = () => {
  const { projects, sessions, selectedProjectId, activeSessionId, setSettingsOpen, setUsageReportOpen } =
    useWorkspaceStore()
  const { leftCollapsed, rightCollapsed, toggleLeftCollapsed, toggleRightCollapsed } = useLayoutStore()
  const caps = useRemoteCapabilities()
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )
  const activeProject = useMemo(
    () =>
      projects.find((p) => p.id === (activeSession?.projectId ?? selectedProjectId)) ?? null,
    [projects, activeSession, selectedProjectId]
  )

  return (
    <header className={`app-titlebar ${isLocalElectron ? 'electron-overlay' : ''}`}>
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
          title={leftCollapsed ? '展开左侧项目栏' : '收起左侧项目栏'}
          onClick={toggleLeftCollapsed}
        >
          <PanelLeft size={15} strokeWidth={1.75} />
        </button>

        {activeProject && (
          <div className="titlebar-breadcrumb">
            <span className="breadcrumb-project ellipsis" title={activeProject.rootPath}>
              {activeProject.name}
            </span>
            {activeProject.vcsType !== 'none' && (
              <span className={`pill-vcs ${activeProject.vcsType}`}>
                <GitBranch size={11} strokeWidth={2} />
                {activeProject.vcsType.toUpperCase()}
              </span>
            )}
            {activeSession && (
              <>
                <ChevronRight size={12} className="breadcrumb-sep" />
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
            onClick={openConnectView}
          >
            <Radio size={13} strokeWidth={1.9} />
            <span>{caps.isRemote ? '远程已连' : '远程主机'}</span>
          </button>
        )}

        <button
          type="button"
          className="icon-btn titlebar-btn"
          title="多维 Token 账本与配额观测报表"
          onClick={() => setUsageReportOpen(true)}
        >
          <BarChart3 size={15} strokeWidth={1.75} />
        </button>

        <button
          type="button"
          className="icon-btn titlebar-btn"
          title="设置中心"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={15} strokeWidth={1.75} />
        </button>

        <span className="titlebar-divider" aria-hidden="true" />

        <button
          type="button"
          className={`icon-btn titlebar-btn ${!rightCollapsed ? 'is-active' : ''}`}
          title={rightCollapsed ? '展开右侧工作台' : '收起右侧工作台'}
          onClick={toggleRightCollapsed}
        >
          <PanelRight size={15} strokeWidth={1.75} />
        </button>
      </div>
    </header>
  )
}
