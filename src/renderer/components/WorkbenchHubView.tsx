import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitBranch,
  Loader2,
  MoreVertical,
  PauseCircle,
  Plug,
  RefreshCw,
  Search,
  Terminal,
  X,
  XCircle
} from 'lucide-react'
import type {
  FileDiffSummary,
  FileSearchMatch,
  Project,
  Session,
  SubagentStatus,
  SubagentWorkItem,
  TerminalTabInfo,
  VcsFileStatus,
  VcsKind
} from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
import { useVisibleBackgroundTasks } from '../hooks/useSessionActivity'
import {
  isBackgroundTaskActive,
  type SessionBackgroundTask
} from '../utils/backgroundTaskHelpers'
import {
  useSubagentPanelStore,
  type ActivitySelectionTarget
} from '../utils/subagentPanelStore'
import { getFileExtensionTone } from '../utils/workbenchHelpers'
import {
  BackgroundTaskIcon,
  formatBackgroundTaskStatusLabel
} from './WorkbenchActivityView'

export interface WorkbenchHubViewProps {
  project: Project
  worktreePath?: string | null
  scopedSession: Session | null
  sessionDiffs: readonly FileDiffSummary[]
  vcsKind: VcsKind
  vcsBranch: string | null
  vcsStatus: readonly VcsFileStatus[]
  pendingReviewCommentCount: number
  terminals: readonly TerminalTabInfo[]
  terminalTitleOverrides: Record<string, string>
  terminalExitCodes: Record<string, number | null>
  enabledPluginCount: number
  showDetachedPopout: boolean
  isDetachedWindow?: boolean
  onOpenReview: () => void
  onOpenFiles: () => void
  onOpenVcs: () => void
  onOpenTerminal: (terminalId?: string) => void
  onOpenPlugins: () => void
  onOpenActivity: (target?: ActivitySelectionTarget) => void
  onOpenFilePreview: (relPath: string) => void
  onOpenFileDiff: (relPath: string) => void
  onOpenDetachedPopout: () => void
  onRefreshWorkspace: () => void
}

const HUB_LIST_PREVIEW_LIMIT = 4
const HUB_SEARCH_DEBOUNCE_MS = 160
const HUB_SEARCH_LIMIT = 18

function renderSubagentStatusIcon(status: SubagentStatus): React.ReactNode {
  switch (status) {
    case 'running':
      return <Loader2 size={14} className="spin workbench-hub-status-icon is-running" />
    case 'completed':
      return <CheckCircle2 size={14} className="workbench-hub-status-icon is-done" />
    case 'error':
      return <XCircle size={14} className="workbench-hub-status-icon is-error" />
    case 'interrupted':
      return <PauseCircle size={14} className="workbench-hub-status-icon is-warn" />
    default:
      return <PauseCircle size={14} className="workbench-hub-status-icon is-idle" />
  }
}

function formatDurationShort(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const secs = Math.floor(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m`
  return `${Math.floor(mins / 60)}h`
}

interface BackgroundTaskItem {
  id: string
  kind: 'agent-task' | 'terminal'
  title: string
  subtitle?: string
  status: 'running' | 'exited'
  agentTask?: SessionBackgroundTask
  terminalId?: string
}

export const WorkbenchHubView: React.FC<WorkbenchHubViewProps> = ({
  project,
  worktreePath,
  scopedSession,
  sessionDiffs,
  vcsKind,
  vcsBranch,
  vcsStatus,
  pendingReviewCommentCount,
  terminals,
  terminalTitleOverrides,
  terminalExitCodes,
  enabledPluginCount,
  showDetachedPopout,
  isDetachedWindow = false,
  onOpenReview,
  onOpenFiles,
  onOpenVcs,
  onOpenTerminal,
  onOpenPlugins,
  onOpenActivity,
  onOpenFilePreview,
  onOpenFileDiff,
  onOpenDetachedPopout,
  onRefreshWorkspace
}) => {
  const [query, setQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<FileSearchMatch[]>([])
  const [searching, setSearching] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const [showAllBackground, setShowAllBackground] = useState(false)
  const [showExitedTerminals, setShowExitedTerminals] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const scopedSessionId = scopedSession?.id ?? null
  const subagentState = useSubagentPanelStore((s) =>
    scopedSessionId ? s.bySession[scopedSessionId] ?? null : null
  )
  const subagentsCollapsed = useSubagentPanelStore((s) => s.collapsedSections.hubSubagents)
  const backgroundTasksCollapsed = useSubagentPanelStore(
    (s) => s.collapsedSections.hubBackgroundTasks
  )
  const toggleSectionCollapsed = useSubagentPanelStore((s) => s.toggleSectionCollapsed)
  const sessionBackgroundTasks = useVisibleBackgroundTasks(
    !isDetachedWindow ? scopedSessionId : null
  )

  // Close overflow menu on outside click
  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (!menuWrapRef.current?.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [menuOpen])

  // Quick Open project file search
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setSearchMatches([])
      setSearching(false)
      setSelectedIndex(0)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void (worktreePath
        ? transport.searchProjectFiles(project.id, trimmed, HUB_SEARCH_LIMIT, { worktreePath })
        : transport.searchProjectFiles(project.id, trimmed, HUB_SEARCH_LIMIT)
      )
        .then((matches) => {
          if (!cancelled) {
            setSearchMatches(matches)
            setSelectedIndex(0)
            setSearching(false)
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSearchMatches([])
            setSearching(false)
          }
        })
    }, HUB_SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [project.id, worktreePath, query])

  const diffStats = useMemo(() => {
    let added = 0
    let removed = 0
    for (const d of sessionDiffs) {
      added += d.addedLineCount ?? 0
      removed += d.removedLineCount ?? 0
    }
    const fileCount = sessionDiffs.length > 0 ? sessionDiffs.length : vcsStatus.length
    return { added, removed, fileCount }
  }, [sessionDiffs, vcsStatus.length])

  const subagents: readonly SubagentWorkItem[] = useMemo(() => {
    const list = subagentState?.snapshot?.subagents ?? []
    return [...list].sort((a, b) => {
      const aActive = a.status === 'running' || a.status === 'starting' ? 1 : 0
      const bActive = b.status === 'running' || b.status === 'starting' ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      return (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0)
    })
  }, [subagentState?.snapshot?.subagents])

  const { activeBackgroundTasks, exitedTerminalTasks } = useMemo(() => {
    const active: BackgroundTaskItem[] = []
    const exited: BackgroundTaskItem[] = []

    if (!isDetachedWindow) {
      for (const task of sessionBackgroundTasks) {
        active.push({
          id: `agent-task:${task.id}`,
          kind: 'agent-task',
          title: task.title,
          subtitle: formatBackgroundTaskStatusLabel(task.status),
          status: isBackgroundTaskActive(task.status) ? 'running' : 'exited',
          agentTask: task
        })
      }
    }

    for (const term of terminals) {
      const exitCode = terminalExitCodes[term.terminalId]
      const title = terminalTitleOverrides[term.terminalId]?.trim() || term.title || '终端'
      const isAlive = term.alive && (exitCode === null || exitCode === undefined)
      const item: BackgroundTaskItem = {
        id: `term:${term.terminalId}`,
        kind: 'terminal',
        title,
        subtitle: isAlive
          ? '终端运行中'
          : exitCode === 0
            ? '已退出 (0)'
            : exitCode !== null && exitCode !== undefined
              ? `已退出 (${exitCode})`
              : '已退出',
        status: isAlive ? 'running' : 'exited',
        terminalId: term.terminalId
      }
      if (isAlive) active.push(item)
      else exited.push(item)
    }

    return { activeBackgroundTasks: active, exitedTerminalTasks: exited }
  }, [
    isDetachedWindow,
    sessionBackgroundTasks,
    terminals,
    terminalExitCodes,
    terminalTitleOverrides
  ])

  const filteredDiffMatches = useMemo(() => {
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return []
    return sessionDiffs
      .filter((d) => d.relPath.toLowerCase().includes(trimmed))
      .slice(0, 6)
  }, [query, sessionDiffs])

  const combinedSearchItems = useMemo(() => {
    const items: Array<
      | { key: string; type: 'diff'; relPath: string; diff: FileDiffSummary }
      | { key: string; type: 'file'; relPath: string }
    > = []
    const seen = new Set<string>()
    for (const d of filteredDiffMatches) {
      seen.add(d.relPath)
      items.push({ key: `diff:${d.relPath}`, type: 'diff', relPath: d.relPath, diff: d })
    }
    for (const m of searchMatches) {
      if (seen.has(m.relPath)) continue
      items.push({ key: `file:${m.relPath}`, type: 'file', relPath: m.relPath })
    }
    return items
  }, [filteredDiffMatches, searchMatches])

  const handleOpenSearchItem = useCallback(
    (item: (typeof combinedSearchItems)[number]) => {
      if (item.type === 'diff') {
        onOpenFileDiff(item.relPath)
      } else {
        onOpenFilePreview(item.relPath)
      }
      setQuery('')
    },
    [onOpenFileDiff, onOpenFilePreview]
  )

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      if (query) {
        e.preventDefault()
        setQuery('')
      }
      return
    }
    if (!query.trim() || combinedSearchItems.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((prev) => (prev + 1) % combinedSearchItems.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((prev) => (prev - 1 + combinedSearchItems.length) % combinedSearchItems.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = combinedSearchItems[selectedIndex] ?? combinedSearchItems[0]
      if (target) handleOpenSearchItem(target)
    }
  }

  const visibleSubagents = subagents.slice(0, HUB_LIST_PREVIEW_LIMIT)
  const visibleBackground = showAllBackground
    ? activeBackgroundTasks
    : activeBackgroundTasks.slice(0, HUB_LIST_PREVIEW_LIMIT)

  const runningTerminalCount = useMemo(
    () =>
      terminals.filter((t) => {
        const code = terminalExitCodes[t.terminalId]
        return t.alive && (code === null || code === undefined)
      }).length,
    [terminals, terminalExitCodes]
  )

  const isSearching = query.trim().length > 0

  return (
    <div className="workbench-hub" data-testid="workbench-hub">
      {/* Top Quick Open Search Bar + Overflow Menu */}
      <div className="workbench-hub-search-row">
        <div className="workbench-hub-search-box">
          <Search size={14} className="workbench-hub-search-icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="workbench-hub-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="搜索项目文件或变更..."
            aria-label="搜索项目文件或变更"
          />
          {searching && <Loader2 size={13} className="spin workbench-hub-search-spinner" />}
          {query && !searching && (
            <button
              type="button"
              className="workbench-hub-search-clear"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('')
                searchInputRef.current?.focus()
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>

        <div ref={menuWrapRef} className="workbench-hub-menu-wrap">
          <button
            type="button"
            className="icon-btn icon-btn-sm workbench-hub-menu-btn"
            aria-label="工作台更多操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <MoreVertical size={14} />
          </button>
          {menuOpen && (
            <div className="workbench-hub-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                className="workbench-hub-menu-item"
                onClick={() => {
                  setMenuOpen(false)
                  onRefreshWorkspace()
                }}
              >
                <RefreshCw size={13} />
                <span>刷新文件树与 VCS 状态</span>
              </button>
              {showDetachedPopout && (
                <button
                  type="button"
                  role="menuitem"
                  className="workbench-hub-menu-item"
                  onClick={() => {
                    setMenuOpen(false)
                    onOpenDetachedPopout()
                  }}
                >
                  <ExternalLink size={13} />
                  <span>独立窗口弹出审阅</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Body: Either Search Results or Unified Hub Overview */}
      <div className="workbench-hub-scroll">
        {isSearching ? (
          <div className="workbench-hub-search-results" role="listbox" aria-label="文件搜索结果">
            {combinedSearchItems.length === 0 ? (
              <div className="workbench-hub-search-empty">
                {searching ? '正在搜索项目文件...' : `未找到匹配「${query.trim()}」的文件`}
              </div>
            ) : (
              combinedSearchItems.map((item, idx) => {
                const fileName = item.relPath.split('/').pop() ?? item.relPath
                const extTone = getFileExtensionTone(fileName)
                const isSelected = idx === selectedIndex
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`workbench-hub-search-item ${isSelected ? 'is-selected' : ''}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => handleOpenSearchItem(item)}
                  >
                    {item.type === 'diff' ? (
                      <FileDiff size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                    ) : (
                      <FileCode2
                        size={14}
                        className={`file-icon-tone file-icon-tone--${extTone}`}
                        style={{ flexShrink: 0 }}
                      />
                    )}
                    <span className="workbench-hub-search-item-path ellipsis" title={item.relPath}>
                      {item.relPath}
                    </span>
                    {item.type === 'diff' && (
                      <span className="workbench-hub-search-item-meta">
                        {item.diff.addedLineCount > 0 && (
                          <span className="diff-stat-add">+{item.diff.addedLineCount}</span>
                        )}
                        {item.diff.removedLineCount > 0 && (
                          <span className="diff-stat-del">-{item.diff.removedLineCount}</span>
                        )}
                      </span>
                    )}
                  </button>
                )
              })
            )}
          </div>
        ) : (
          <>
            {/* Primary Project-Level Actions (Unified Chinese labels, strictly decoupled from session) */}
            <nav className="workbench-hub-nav" aria-label="右侧工作台主入口">
              <button
                type="button"
                className="workbench-hub-nav-row"
                onClick={onOpenReview}
              >
                <span className="workbench-hub-nav-lead">
                  <FileDiff
                    size={15}
                    className={diffStats.fileCount > 0 ? 'workbench-hub-icon-amber' : ''}
                  />
                  <span>审阅</span>
                </span>
                <span className="workbench-hub-nav-meta">
                  {pendingReviewCommentCount > 0 && (
                    <span className="workbench-hub-pill is-accent">
                      {pendingReviewCommentCount} 批注
                    </span>
                  )}
                  {diffStats.added > 0 && (
                    <span className="diff-stat-add">+{diffStats.added}</span>
                  )}
                  {diffStats.removed > 0 && (
                    <span className="diff-stat-del">-{diffStats.removed}</span>
                  )}
                  {diffStats.fileCount > 0 && (
                    <span className="workbench-hub-count-chip">{diffStats.fileCount}</span>
                  )}
                </span>
              </button>

              <button
                type="button"
                className="workbench-hub-nav-row"
                onClick={onOpenFiles}
              >
                <span className="workbench-hub-nav-lead">
                  <FileCode2 size={15} />
                  <span>文件</span>
                </span>
              </button>

              <button
                type="button"
                className="workbench-hub-nav-row"
                onClick={onOpenVcs}
              >
                <span className="workbench-hub-nav-lead">
                  <GitBranch size={15} />
                  <span>{vcsKind === 'svn' ? 'SVN' : 'VCS'}</span>
                </span>
                <span className="workbench-hub-nav-meta">
                  {vcsBranch && (
                    <span className="workbench-hub-branch ellipsis" title={vcsBranch}>
                      {vcsBranch}
                    </span>
                  )}
                  {vcsStatus.length > 0 && (
                    <span className="workbench-hub-count-chip">{vcsStatus.length}</span>
                  )}
                </span>
              </button>

              <button
                type="button"
                className="workbench-hub-nav-row"
                onClick={() => onOpenTerminal()}
              >
                <span className="workbench-hub-nav-lead">
                  <Terminal size={15} />
                  <span>终端</span>
                </span>
                <span className="workbench-hub-nav-meta">
                  {runningTerminalCount > 0 ? (
                    <span className="workbench-hub-count-chip">{runningTerminalCount}</span>
                  ) : terminals.length > 0 ? (
                    <span className="workbench-hub-count-chip">{terminals.length}</span>
                  ) : null}
                </span>
              </button>

              {!isDetachedWindow && (
                <button
                  type="button"
                  className="workbench-hub-nav-row"
                  onClick={onOpenPlugins}
                >
                  <span className="workbench-hub-nav-lead">
                    <Plug size={15} />
                    <span>插件</span>
                  </span>
                  <span className="workbench-hub-nav-meta">
                    {enabledPluginCount > 0 && (
                      <span className="workbench-hub-count-chip">{enabledPluginCount}</span>
                    )}
                    <ChevronRight size={14} className="workbench-hub-chevron" />
                  </span>
                </button>
              )}
            </nav>

            {/* Dynamic Section 1: Subagents (opens directly in RightWorkbench Activity View) */}
            {!isDetachedWindow && subagents.length > 0 && (
              <section
                className={`workbench-hub-section${subagentsCollapsed ? ' is-collapsed' : ''}`}
                aria-label="子 Agent 列表"
              >
                <button
                  type="button"
                  className="workbench-hub-section-header"
                  aria-expanded={!subagentsCollapsed}
                  title={subagentsCollapsed ? '展开子 Agent 列表' : '收起子 Agent 列表'}
                  onClick={() => toggleSectionCollapsed('hubSubagents')}
                >
                  <ChevronRight
                    size={13}
                    className={`fold-chevron${subagentsCollapsed ? '' : ' open'}`}
                  />
                  <span className="workbench-hub-section-title">子 Agent</span>
                  <span className="workbench-hub-section-badge">{subagents.length}</span>
                </button>
                {!subagentsCollapsed && (
                  <div className="workbench-hub-section-list">
                    {visibleSubagents.map((item) => {
                      const durationMs =
                        item.startedAt > 0
                          ? Math.max(
                              0,
                              (item.completedAt ?? item.updatedAt ?? item.startedAt) -
                                item.startedAt
                            )
                          : 0
                      const duration = formatDurationShort(durationMs)
                      const label = item.role || item.promptPreview || item.id
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="workbench-hub-item-row"
                          title={item.promptPreview ? `${label} — ${item.promptPreview}` : label}
                          onClick={() => onOpenActivity({ kind: 'subagent', id: item.id })}
                        >
                          {renderSubagentStatusIcon(item.status)}
                          <span className="workbench-hub-item-title ellipsis">{label}</span>
                          {duration && <span className="workbench-hub-item-meta">{duration}</span>}
                        </button>
                      )
                    })}
                    {subagents.length > HUB_LIST_PREVIEW_LIMIT && (
                      <button
                        type="button"
                        className="workbench-hub-see-all"
                        onClick={() => onOpenActivity()}
                      >
                        查看全部 ({subagents.length})
                      </button>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Dynamic Section 2: Background Tasks (Session Agent Tasks + Active Terminals) */}
            {(activeBackgroundTasks.length > 0 || exitedTerminalTasks.length > 0) && (
              <section
                className={`workbench-hub-section${backgroundTasksCollapsed ? ' is-collapsed' : ''}`}
                aria-label="后台任务列表"
              >
                <button
                  type="button"
                  className="workbench-hub-section-header"
                  aria-expanded={!backgroundTasksCollapsed}
                  title={backgroundTasksCollapsed ? '展开后台任务列表' : '收起后台任务列表'}
                  onClick={() => toggleSectionCollapsed('hubBackgroundTasks')}
                >
                  <ChevronRight
                    size={13}
                    className={`fold-chevron${backgroundTasksCollapsed ? '' : ' open'}`}
                  />
                  <span className="workbench-hub-section-title">后台任务</span>
                  {activeBackgroundTasks.length > 0 ? (
                    <span className="workbench-hub-section-badge">
                      {activeBackgroundTasks.length}
                    </span>
                  ) : (
                    <span
                      className="workbench-hub-section-badge is-muted"
                      title={`${exitedTerminalTasks.length} 个已退出终端`}
                    >
                      {exitedTerminalTasks.length}
                    </span>
                  )}
                </button>
                {!backgroundTasksCollapsed && (
                  <div className="workbench-hub-section-list">
                    {visibleBackground.map((task) => (
                      <button
                        key={task.id}
                        type="button"
                        className="workbench-hub-item-row"
                        title={task.subtitle ? `${task.title} (${task.subtitle})` : task.title}
                        onClick={() => {
                          if (task.kind === 'agent-task' && task.agentTask) {
                            onOpenActivity({ kind: 'task', id: task.agentTask.id })
                          } else if (task.kind === 'terminal' && task.terminalId) {
                            onOpenTerminal(task.terminalId)
                          }
                        }}
                      >
                        {task.kind === 'agent-task' && task.agentTask ? (
                          <BackgroundTaskIcon
                            kind={task.agentTask.kind}
                            status={task.agentTask.status}
                            size={14}
                          />
                        ) : (
                          <Terminal
                            size={14}
                            className={`workbench-hub-status-icon ${
                              task.status === 'running' ? 'is-running' : 'is-idle'
                            }`}
                          />
                        )}
                        <span className="workbench-hub-item-title ellipsis">{task.title}</span>
                        {task.subtitle && (
                          <span className="workbench-hub-item-meta">{task.subtitle}</span>
                        )}
                      </button>
                    ))}

                    {activeBackgroundTasks.length > HUB_LIST_PREVIEW_LIMIT && (
                      <button
                        type="button"
                        className="workbench-hub-see-all"
                        onClick={() => setShowAllBackground((v) => !v)}
                      >
                        {showAllBackground
                          ? '收起部分'
                          : `展开全部 (${activeBackgroundTasks.length})`}
                      </button>
                    )}

                    {exitedTerminalTasks.length > 0 && (
                      <>
                        <button
                          type="button"
                          className="workbench-hub-see-all"
                          onClick={() => setShowExitedTerminals((v) => !v)}
                        >
                          {showExitedTerminals
                            ? `隐藏已退出终端 (${exitedTerminalTasks.length})`
                            : `已退出终端 (${exitedTerminalTasks.length})`}
                        </button>
                        {showExitedTerminals &&
                          exitedTerminalTasks.map((task) => (
                            <button
                              key={task.id}
                              type="button"
                              className="workbench-hub-item-row is-exited"
                              title={task.subtitle ? `${task.title} (${task.subtitle})` : task.title}
                              onClick={() => {
                                if (task.terminalId) onOpenTerminal(task.terminalId)
                              }}
                            >
                              <Terminal size={14} className="workbench-hub-status-icon is-idle" />
                              <span className="workbench-hub-item-title ellipsis">{task.title}</span>
                              {task.subtitle && (
                                <span className="workbench-hub-item-meta">{task.subtitle}</span>
                              )}
                            </button>
                          ))}
                      </>
                    )}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}
