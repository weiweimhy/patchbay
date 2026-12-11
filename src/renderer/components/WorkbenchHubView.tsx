import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitBranch,
  Loader2,
  MessagesSquare,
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
import { useSubagentPanelStore } from '../utils/subagentPanelStore'
import { useSideChatStore } from '../utils/sideChatStore'
import { getFileExtensionTone } from '../utils/workbenchHelpers'

export interface WorkbenchHubViewProps {
  project: Project
  scopedSession: Session | null
  projectSessions: readonly Session[]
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
  onOpenFilePreview: (relPath: string) => void
  onOpenFileDiff: (relPath: string) => void
  onSelectSession: (sessionId: string) => void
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
  kind: 'terminal' | 'session'
  title: string
  subtitle?: string
  status: 'running' | 'waiting' | 'exited'
  terminalId?: string
  sessionId?: string
}

export const WorkbenchHubView: React.FC<WorkbenchHubViewProps> = ({
  project,
  scopedSession,
  projectSessions,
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
  onOpenFilePreview,
  onOpenFileDiff,
  onSelectSession,
  onOpenDetachedPopout,
  onRefreshWorkspace
}) => {
  const [query, setQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<FileSearchMatch[]>([])
  const [searching, setSearching] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const [showAllBackground, setShowAllBackground] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const scopedSessionId = scopedSession?.id ?? null
  const subagentState = useSubagentPanelStore((s) =>
    scopedSessionId ? s.bySession[scopedSessionId] ?? null : null
  )
  const openSubagentPanel = useSubagentPanelStore((s) => s.openPanel)
  const setSubagentSnapshot = useSubagentPanelStore((s) => s.setSnapshot)

  const sideChatThread = useSideChatStore((s) =>
    scopedSessionId ? s.byMainSession[scopedSessionId] ?? null : null
  )
  const toggleSideChatOpen = useSideChatStore((s) => s.toggleOpen)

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

  // Lightweight subagent snapshot sync when hub is open on an active session
  useEffect(() => {
    if (isDetachedWindow || !scopedSessionId || typeof transport.getSessionSubagents !== 'function') {
      return
    }
    let cancelled = false
    const sync = () => {
      void transport
        .getSessionSubagents(scopedSessionId)
        .then((snap) => {
          if (!cancelled && snap) {
            setSubagentSnapshot(scopedSessionId, snap)
          }
        })
        .catch(() => {
          // ignore transient poll errors in hub overview
        })
    }
    if (!useSubagentPanelStore.getState().bySession[scopedSessionId]?.snapshot) {
      sync()
    }
    const intervalMs = scopedSession?.status === 'running' ? 2400 : 12000
    const timer = window.setInterval(sync, intervalMs)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [isDetachedWindow, scopedSessionId, scopedSession?.status, setSubagentSnapshot])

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
      void transport
        .searchProjectFiles(project.id, trimmed, HUB_SEARCH_LIMIT)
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
  }, [project.id, query])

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
    return [...list].sort((a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0))
  }, [subagentState?.snapshot?.subagents])

  const backgroundTasks: BackgroundTaskItem[] = useMemo(() => {
    const items: BackgroundTaskItem[] = []
    for (const term of terminals) {
      const exitCode = terminalExitCodes[term.terminalId]
      const title = terminalTitleOverrides[term.terminalId]?.trim() || term.title || '终端'
      items.push({
        id: `term:${term.terminalId}`,
        kind: 'terminal',
        title,
        subtitle:
          exitCode === null || exitCode === undefined
            ? term.alive
              ? 'running'
              : 'exited'
            : exitCode === 0
              ? 'exited (0)'
              : `exited (${exitCode})`,
        status: exitCode === null || exitCode === undefined ? (term.alive ? 'running' : 'exited') : 'exited',
        terminalId: term.terminalId
      })
    }
    if (!isDetachedWindow) {
      for (const sess of projectSessions) {
        if (sess.id === scopedSessionId) continue
        if (sess.status !== 'running' && sess.status !== 'waiting-approval') continue
        items.push({
          id: `sess:${sess.id}`,
          kind: 'session',
          title: sess.title || '未命名会话',
          subtitle: `${sess.engine} · ${sess.status === 'waiting-approval' ? '等待审批' : '运行中'}`,
          status: sess.status === 'waiting-approval' ? 'waiting' : 'running',
          sessionId: sess.id
        })
      }
    }
    return items
  }, [isDetachedWindow, terminals, terminalExitCodes, terminalTitleOverrides, projectSessions, scopedSessionId])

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

  const handleOpenSideQuestion = () => {
    if (!scopedSessionId) return
    // Keep SubagentDrawer mutually exclusive with SideChatDrawer
    useSubagentPanelStore.getState().closePanel(scopedSessionId)
    toggleSideChatOpen(scopedSessionId)
  }

  const handleOpenSubagent = (subagentId?: string) => {
    if (!scopedSessionId) return
    useSideChatStore.getState().setOpen(scopedSessionId, false)
    openSubagentPanel(scopedSessionId, subagentId ? { subagentId } : undefined)
  }

  const visibleSubagents = subagents.slice(0, HUB_LIST_PREVIEW_LIMIT)
  const visibleBackground = showAllBackground
    ? backgroundTasks
    : backgroundTasks.slice(0, HUB_LIST_PREVIEW_LIMIT)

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

      {/* Body: Either Search Results or Antigravity-inspired Hub Overview */}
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
            {/* Primary Actions List (Antigravity-style clean vertical menu, no Browser) */}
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
                  <span>Review</span>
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
                  <span>Open File</span>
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
                  <span>Terminal</span>
                </span>
                <span className="workbench-hub-nav-meta">
                  {terminals.length > 0 && (
                    <span className="workbench-hub-count-chip">{terminals.length}</span>
                  )}
                </span>
              </button>

              {!isDetachedWindow && (
                <button
                  type="button"
                  className={`workbench-hub-nav-row ${!scopedSessionId ? 'is-muted' : ''}`}
                  disabled={!scopedSessionId}
                  title={
                    scopedSessionId
                      ? '在主会话中浮窗打开 Side Question（侧边提问，不挤压主对话）'
                      : '请先在左侧选择或新建一个会话'
                  }
                  onClick={handleOpenSideQuestion}
                >
                  <span className="workbench-hub-nav-lead">
                    <MessagesSquare size={15} />
                    <span>Side Question</span>
                  </span>
                  <span className="workbench-hub-nav-meta">
                    {sideChatThread?.open && (
                      <span className="workbench-hub-pill is-accent">已打开</span>
                    )}
                  </span>
                </button>
              )}

              {!isDetachedWindow && (
                <button
                  type="button"
                  className="workbench-hub-nav-row"
                  onClick={onOpenPlugins}
                >
                  <span className="workbench-hub-nav-lead">
                    <Plug size={15} />
                    <span>Plugins</span>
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

            {/* Dynamic Section 1: Subagents */}
            {!isDetachedWindow && subagents.length > 0 && (
              <section className="workbench-hub-section" aria-label="子 Agent 列表">
                <div className="workbench-hub-section-header">
                  <span className="workbench-hub-section-title">Subagents</span>
                  <span className="workbench-hub-section-badge">{subagents.length}</span>
                </div>
                <div className="workbench-hub-section-list">
                  {visibleSubagents.map((item) => {
                    const durationMs =
                      item.startedAt > 0
                        ? Math.max(0, (item.completedAt ?? item.updatedAt ?? item.startedAt) - item.startedAt)
                        : 0
                    const duration = formatDurationShort(durationMs)
                    const label = item.role || item.promptPreview || item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="workbench-hub-item-row"
                        title={item.promptPreview ? `${label} — ${item.promptPreview}` : label}
                        onClick={() => handleOpenSubagent(item.id)}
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
                      onClick={() => handleOpenSubagent()}
                    >
                      See all
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* Dynamic Section 2: Background Tasks (Active Terminals + Parallel Running Sessions) */}
            {backgroundTasks.length > 0 && (
              <section className="workbench-hub-section" aria-label="后台任务列表">
                <div className="workbench-hub-section-header">
                  <span className="workbench-hub-section-title">Background Tasks</span>
                  <span className="workbench-hub-section-badge">{backgroundTasks.length}</span>
                </div>
                <div className="workbench-hub-section-list">
                  {visibleBackground.map((task) => (
                    <button
                      key={task.id}
                      type="button"
                      className="workbench-hub-item-row"
                      title={task.subtitle ? `${task.title} (${task.subtitle})` : task.title}
                      onClick={() => {
                        if (task.kind === 'terminal' && task.terminalId) {
                          onOpenTerminal(task.terminalId)
                        } else if (task.kind === 'session' && task.sessionId) {
                          onSelectSession(task.sessionId)
                        }
                      }}
                    >
                      {task.kind === 'terminal' ? (
                        <Terminal
                          size={14}
                          className={`workbench-hub-status-icon ${task.status === 'running' ? 'is-running' : 'is-idle'}`}
                        />
                      ) : (
                        <Bot
                          size={14}
                          className={`workbench-hub-status-icon ${task.status === 'waiting' ? 'is-warn' : 'is-running'}`}
                        />
                      )}
                      <span className="workbench-hub-item-title ellipsis">{task.title}</span>
                      {task.subtitle && (
                        <span className="workbench-hub-item-meta">{task.subtitle}</span>
                      )}
                    </button>
                  ))}
                  {backgroundTasks.length > HUB_LIST_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      className="workbench-hub-see-all"
                      onClick={() => setShowAllBackground((v) => !v)}
                    >
                      {showAllBackground ? 'Show less' : 'See all'}
                    </button>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}
