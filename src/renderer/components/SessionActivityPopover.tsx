import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Bot,
  ChevronRight,
  Loader2,
  PanelRightOpen,
  Pin,
  PinOff,
  RefreshCw,
  Terminal,
  Wrench,
  X
} from 'lucide-react'
import type { Session, SubagentWorkItem, TerminalTabInfo } from '@shared/types'
import { useLayoutStore } from '../stores/layoutStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { refreshSessionSubagents, useVisibleBackgroundTasks } from '../hooks/useSessionActivity'
import { isBackgroundTaskActive } from '../utils/backgroundTaskHelpers'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { useSubagentPanelStore } from '../utils/subagentPanelStore'
import {
  BackgroundTaskIcon,
  formatBackgroundTaskStatusLabel,
  formatSubagentStatusLabel,
  SubagentStatusIcon
} from './WorkbenchActivityView'

export interface SessionActivityPopoverProps {
  session: Session
  projectId: string | null
  anchorButtonRef?: React.RefObject<HTMLButtonElement | null>
  spawnCallCount: number
}

const EMPTY_TERMINALS: TerminalTabInfo[] = []
const EMPTY_EXIT_CODES: Record<string, number | null> = {}
const EMPTY_TITLE_OVERRIDES: Record<string, string> = {}

function formatDurationCompact(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000))
  if (safe < 60) return `${safe}s`
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  if (mins < 60) return `${mins}m ${secs}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

export const SessionActivityPopover: React.FC<SessionActivityPopoverProps> = ({
  session,
  projectId,
  anchorButtonRef,
  spawnCallCount
}) => {
  const sessionId = session.id
  const panelState = useSubagentPanelStore((s) => s.bySession[sessionId])
  const popoverPinned = useSubagentPanelStore((s) => s.popoverPinned)
  const togglePopoverPinned = useSubagentPanelStore((s) => s.togglePopoverPinned)
  const closePanel = useSubagentPanelStore((s) => s.closePanel)
  const selectActivityTarget = useSubagentPanelStore((s) => s.selectActivityTarget)

  const rightCollapsed = useLayoutStore((s) => s.rightCollapsed)
  const ensureRightVisible = useLayoutStore((s) => s.ensureRightVisible)

  const openActivityTab = useWorkbenchStore((s) => s.openActivityTab)
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab)
  const setActiveTerminal = useWorkbenchStore((s) => s.setActiveTerminal)
  const rightActiveTabId = useWorkbenchStore((s) =>
    projectId ? s.byProject[projectId]?.activeTabId ?? 'builtin:hub' : null
  )
  const terminals = useWorkbenchStore((s) =>
    projectId ? s.byProject[projectId]?.terminals ?? EMPTY_TERMINALS : EMPTY_TERMINALS
  )
  const terminalExitCodes = useWorkbenchStore((s) =>
    projectId ? s.byProject[projectId]?.terminalExitCodes ?? EMPTY_EXIT_CODES : EMPTY_EXIT_CODES
  )
  const terminalTitleOverrides = useWorkbenchStore((s) =>
    projectId
      ? s.byProject[projectId]?.terminalTitleOverrides ?? EMPTY_TITLE_OVERRIDES
      : EMPTY_TITLE_OVERRIDES
  )

  const open = Boolean(panelState?.open)
  const loading = Boolean(panelState?.loading)
  const selectedTarget = panelState?.selectedTarget ?? null
  const isRightActivityVisible = !rightCollapsed && rightActiveTabId === 'builtin:activity'

  const subagents: readonly SubagentWorkItem[] = useMemo(() => {
    const list = panelState?.snapshot?.subagents ?? []
    return [...list].sort((a, b) => {
      const aActive = a.status === 'running' || a.status === 'starting' ? 1 : 0
      const bActive = b.status === 'running' || b.status === 'starting' ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      return (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0)
    })
  }, [panelState?.snapshot?.subagents])

  const backgroundTasks = useVisibleBackgroundTasks(sessionId)

  const runningTerminals = useMemo(
    () =>
      terminals.filter((term) => {
        const exitCode = terminalExitCodes[term.terminalId]
        return term.alive && (exitCode === null || exitCode === undefined)
      }),
    [terminals, terminalExitCodes]
  )

  const activeCount = useMemo(() => {
    const activeSubs = subagents.filter(
      (s) => s.status === 'running' || s.status === 'starting'
    ).length
    const activeTasks = backgroundTasks.filter((t) => isBackgroundTaskActive(t.status)).length
    return activeSubs + activeTasks + runningTerminals.length
  }, [subagents, backgroundTasks, runningTerminals.length])

  const totalCount = subagents.length + backgroundTasks.length + runningTerminals.length
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  useEffect(() => {
    if (!open || activeCount === 0) return
    setNowTick(Date.now())
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, activeCount])

  // Escape key closes floating popover
  useEffect(() => {
    if (!open) return
    return pushModalEscape(() => {
      closePanel(sessionId, spawnCallCount)
    })
  }, [open, sessionId, spawnCallCount, closePanel])

  // Click outside closes popover when unpinned
  useEffect(() => {
    if (!open || popoverPinned) return
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target)) return
      if (anchorButtonRef?.current?.contains(target)) return
      closePanel(sessionId, spawnCallCount)
    }
    window.addEventListener('mousedown', handlePointerDown)
    return () => window.removeEventListener('mousedown', handlePointerDown)
  }, [open, popoverPinned, sessionId, spawnCallCount, closePanel, anchorButtonRef])

  if (!open) return null

  const handleOpenSubagentInRight = (subagentId: string) => {
    selectActivityTarget(sessionId, { kind: 'subagent', id: subagentId })
    if (projectId) {
      openActivityTab(projectId)
    } else {
      ensureRightVisible()
    }
    if (!popoverPinned) {
      closePanel(sessionId, spawnCallCount)
    }
  }

  const handleOpenTaskInRight = (taskId: string) => {
    selectActivityTarget(sessionId, { kind: 'task', id: taskId })
    if (projectId) {
      openActivityTab(projectId)
    } else {
      ensureRightVisible()
    }
    if (!popoverPinned) {
      closePanel(sessionId, spawnCallCount)
    }
  }

  const handleOpenTerminalInRight = (terminalId: string) => {
    if (projectId) {
      setActiveTerminal(projectId, terminalId)
      ensureRightVisible()
      setActiveTab(projectId, 'builtin:terminal')
    }
    if (!popoverPinned) {
      closePanel(sessionId, spawnCallCount)
    }
  }

  const hasActivityMonitorItems = subagents.length + backgroundTasks.length > 0

  const handleOpenAllInRight = () => {
    if (!hasActivityMonitorItems && runningTerminals.length > 0) {
      handleOpenTerminalInRight(runningTerminals[0]!.terminalId)
      return
    }
    if (projectId) {
      openActivityTab(projectId)
    } else {
      ensureRightVisible()
    }
    if (!popoverPinned) {
      closePanel(sessionId, spawnCallCount)
    }
  }

  return (
    <aside
      ref={popoverRef}
      className={`activity-popover${popoverPinned ? ' is-pinned' : ''}`}
      aria-label="子 Agent 与后台任务列表"
      data-testid="session-activity-popover"
    >
      <div className="activity-popover-header">
        <div className="activity-popover-header-left">
          <Activity size={13} className="activity-popover-icon" />
          <strong className="activity-popover-title">子 Agent 与后台任务</strong>
          {totalCount > 0 && (
            <span className={`subagent-count-pill${activeCount > 0 ? ' is-running' : ''}`}>
              {activeCount > 0 ? `${activeCount} 运行中` : `${totalCount} 项`}
            </span>
          )}
        </div>
        <div className="activity-popover-actions">
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={
              !hasActivityMonitorItems && runningTerminals.length > 0
                ? '在右侧工作台展开终端面板'
                : '在右侧工作台展开监控面板'
            }
            aria-label={
              !hasActivityMonitorItems && runningTerminals.length > 0
                ? '在右侧工作台展开终端面板'
                : '在右侧工作台展开监控面板'
            }
            onClick={handleOpenAllInRight}
          >
            <PanelRightOpen size={13} />
          </button>
          <button
            type="button"
            className={`icon-btn icon-btn-sm${popoverPinned ? ' is-active' : ''}`}
            title={
              popoverPinned
                ? '已固定浮窗（点击条目后保持展开，点击取消固定）'
                : '固定浮窗（点击条目后不自动收起）'
            }
            aria-label={popoverPinned ? '取消固定浮窗' : '固定浮窗'}
            aria-pressed={popoverPinned}
            onClick={() => togglePopoverPinned()}
          >
            {popoverPinned ? <Pin size={12} /> : <PinOff size={12} />}
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="立即刷新状态"
            aria-label="立即刷新状态"
            onClick={() => void refreshSessionSubagents(sessionId, { showLoading: true })}
          >
            <RefreshCw size={12} className={loading ? 'spin' : undefined} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="关闭列表浮窗 (Esc)"
            aria-label="关闭列表浮窗"
            onClick={() => closePanel(sessionId, spawnCallCount)}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="scroll-area activity-popover-body">
        {totalCount === 0 ? (
          <div className="activity-popover-empty">
            {loading ? <Loader2 size={16} className="spin" /> : <Bot size={16} />}
            <span>
              {loading ? '正在读取子 Agent 与后台任务…' : '当前会话暂无子 Agent 或后台任务'}
            </span>
          </div>
        ) : (
          <>
            {subagents.length > 0 && (
              <section className="activity-popover-section" aria-label="子 Agent 列表">
                <div className="activity-popover-section-head">
                  <span>子 Agent</span>
                  <span className="activity-popover-section-count">{subagents.length}</span>
                </div>
                <div className="activity-popover-list">
                  {subagents.map((item) => {
                    const isViewingInRight =
                      isRightActivityVisible &&
                      selectedTarget?.kind === 'subagent' &&
                      selectedTarget.id === item.id
                    const endTs =
                      item.status === 'running' || item.status === 'starting'
                        ? Math.max(nowTick, item.updatedAt)
                        : item.completedAt ?? item.updatedAt
                    const elapsed = formatDurationCompact(endTs - item.startedAt)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`activity-popover-row${isViewingInRight ? ' is-viewing' : ''} status-${item.status}`}
                        title={
                          item.currentActivity
                            ? `${item.role} — ${item.currentActivity}（点击在右侧面板查看详情）`
                            : `${item.role}（点击在右侧面板查看详情）`
                        }
                        onClick={() => handleOpenSubagentInRight(item.id)}
                      >
                        <SubagentStatusIcon status={item.status} size={13} />
                        <div className="activity-popover-row-main">
                          <div className="activity-popover-row-top">
                            <span className="activity-popover-row-title ellipsis">{item.role}</span>
                            <span className={`subagent-status-pill status-${item.status}`}>
                              {formatSubagentStatusLabel(item.status)}
                            </span>
                          </div>
                          {item.currentActivity && (
                            <div className="activity-popover-row-sub ellipsis">
                              {item.currentActivity}
                            </div>
                          )}
                          <div className="activity-popover-row-meta">
                            <span>{elapsed}</span>
                            {item.toolCallCount > 0 && (
                              <span className="activity-popover-meta-stat">
                                <Wrench size={10} /> {item.toolCallCount}
                              </span>
                            )}
                            {isViewingInRight && (
                              <span className="activity-popover-viewing-tag">右侧查看中</span>
                            )}
                          </div>
                        </div>
                        <ChevronRight size={13} className="activity-popover-row-arrow" />
                      </button>
                    )
                  })}
                </div>
              </section>
            )}

            {(backgroundTasks.length > 0 || runningTerminals.length > 0) && (
              <section className="activity-popover-section" aria-label="后台任务列表">
                <div className="activity-popover-section-head">
                  <span>后台任务</span>
                  <span className="activity-popover-section-count">
                    {backgroundTasks.length + runningTerminals.length}
                  </span>
                </div>
                <div className="activity-popover-list">
                  {backgroundTasks.map((task) => {
                    const isViewingInRight =
                      isRightActivityVisible &&
                      selectedTarget?.kind === 'task' &&
                      selectedTarget.id === task.id
                    const endTs = isBackgroundTaskActive(task.status)
                      ? Math.max(nowTick, task.updatedAt)
                      : task.completedAt ?? task.updatedAt
                    const elapsed = formatDurationCompact(endTs - task.startedAt)
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className={`activity-popover-row${isViewingInRight ? ' is-viewing' : ''} status-${task.status}`}
                        title={
                          task.commandOrTarget
                            ? `${task.title} — ${task.commandOrTarget}（点击在右侧面板查看详情）`
                            : `${task.title}（点击在右侧面板查看详情）`
                        }
                        onClick={() => handleOpenTaskInRight(task.id)}
                      >
                        <BackgroundTaskIcon kind={task.kind} status={task.status} size={13} />
                        <div className="activity-popover-row-main">
                          <div className="activity-popover-row-top">
                            <span className="activity-popover-row-title ellipsis">{task.title}</span>
                            <span className={`subagent-status-pill status-${task.status}`}>
                              {formatBackgroundTaskStatusLabel(task.status)}
                            </span>
                          </div>
                          {task.commandOrTarget && task.commandOrTarget !== task.title && (
                            <div className="activity-popover-row-sub ellipsis">
                              {task.commandOrTarget}
                            </div>
                          )}
                          <div className="activity-popover-row-meta">
                            <span>{elapsed}</span>
                            {isViewingInRight && (
                              <span className="activity-popover-viewing-tag">右侧查看中</span>
                            )}
                          </div>
                        </div>
                        <ChevronRight size={13} className="activity-popover-row-arrow" />
                      </button>
                    )
                  })}

                  {runningTerminals.map((term) => {
                    const label = terminalTitleOverrides[term.terminalId]?.trim() || term.title || '终端'
                    return (
                      <button
                        key={`term:${term.terminalId}`}
                        type="button"
                        className="activity-popover-row status-running"
                        title={`在右侧终端面板聚焦：${label}`}
                        onClick={() => handleOpenTerminalInRight(term.terminalId)}
                      >
                        <Terminal size={13} className="subagent-status-icon is-running" />
                        <div className="activity-popover-row-main">
                          <div className="activity-popover-row-top">
                            <span className="activity-popover-row-title ellipsis">{label}</span>
                            <span className="subagent-status-pill status-running">终端运行中</span>
                          </div>
                        </div>
                        <ChevronRight size={13} className="activity-popover-row-arrow" />
                      </button>
                    )
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>

      <div className="activity-popover-footer">
        <span>点击条目在右侧面板展开完整详情</span>
      </div>
    </aside>
  )
}
