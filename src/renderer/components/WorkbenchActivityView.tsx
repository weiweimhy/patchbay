import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/06-workbench-hub-activity.css'
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpRight,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Info,
  Loader2,
  MessageSquareText,
  PauseCircle,
  RefreshCw,
  Server,
  Terminal,
  Workflow,
  Wrench,
  XCircle
} from 'lucide-react'
import type {
  Session,
  SubagentStatus,
  SubagentTimelineEntry,
  SubagentToolEntry,
  SubagentWorkItem
} from '@shared/types'
import { pushToast } from '../stores/toastStore'
import { refreshSessionSubagents, useVisibleBackgroundTasks } from '../hooks/useSessionActivity'
import {
  isBackgroundTaskActive,
  type SessionBackgroundTask,
  type SessionBackgroundTaskKind,
  type SessionBackgroundTaskStatus
} from '../utils/backgroundTaskHelpers'
import { extractToolCallFileTarget } from '../utils/chatPaneHelpers'
import { extractThinkingPreview, summarizeToolCall } from '../utils/chatProcessSummary'
import { copyToClipboard } from '../utils/clipboard'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import {
  useSubagentPanelStore,
  type ActivitySelectionTarget
} from '../utils/subagentPanelStore'

export interface WorkbenchActivityViewProps {
  scopedSession: Session | null
  onOpenWorkspacePath?: (
    rawPath: string,
    opts?: { startLine?: number; endLine?: number }
  ) => void
  onMarkdownLinkClick?: (e: React.MouseEvent<HTMLDivElement>) => void
  onBackToHub: () => void
}

type TimelineFilterKind = 'all' | 'report' | 'tools' | 'errors'

function formatDurationCompact(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000))
  if (safe < 60) return `${safe}s`
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  if (mins < 60) return `${mins}m ${secs}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return String(tokens)
}

function formatTimeShort(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return ''
  }
}

export function formatSubagentStatusLabel(status: SubagentStatus): string {
  switch (status) {
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'completed':
      return '已完成'
    case 'error':
      return '失败'
    case 'interrupted':
      return '已中断'
  }
}

export function formatBackgroundTaskKindLabel(kind: SessionBackgroundTaskKind): string {
  switch (kind) {
    case 'daemon':
      return '常驻服务'
    case 'schedule':
      return '定时任务'
    case 'workflow':
      return '异步工作流'
    case 'command':
      return '后台命令'
  }
}

export function formatBackgroundTaskStatusLabel(status: SessionBackgroundTaskStatus): string {
  switch (status) {
    case 'running':
      return '运行中'
    case 'tracking':
      return '后台追踪中'
    case 'scheduled':
      return '已定时'
    case 'completed':
      return '已完成'
    case 'stopped':
      return '已取消'
    case 'error':
      return '失败'
  }
}

export const SubagentStatusIcon: React.FC<{ status: SubagentStatus; size?: number }> = ({
  status,
  size = 13
}) => {
  switch (status) {
    case 'starting':
      return <Clock size={size} className="subagent-status-icon is-starting" />
    case 'running':
      return <Loader2 size={size} className="spin subagent-status-icon is-running" />
    case 'completed':
      return <CheckCircle2 size={size} className="subagent-status-icon is-completed" />
    case 'error':
      return <XCircle size={size} className="subagent-status-icon is-error" />
    case 'interrupted':
      return <PauseCircle size={size} className="subagent-status-icon is-interrupted" />
  }
}

export const BackgroundTaskIcon: React.FC<{
  kind: SessionBackgroundTaskKind
  status: SessionBackgroundTaskStatus
  size?: number
}> = ({ kind, status, size = 13 }) => {
  const toneClass =
    status === 'running'
      ? 'is-running'
      : status === 'tracking' || status === 'scheduled'
        ? 'is-starting'
        : status === 'completed'
          ? 'is-completed'
          : status === 'error'
            ? 'is-error'
            : 'is-interrupted'

  if (status === 'running') {
    return <Loader2 size={size} className={`spin subagent-status-icon ${toneClass}`} />
  }
  switch (kind) {
    case 'daemon':
      return <Server size={size} className={`subagent-status-icon ${toneClass}`} />
    case 'schedule':
      return <Clock size={size} className={`subagent-status-icon ${toneClass}`} />
    case 'workflow':
      return <Workflow size={size} className={`subagent-status-icon ${toneClass}`} />
    case 'command':
      return <Terminal size={size} className={`subagent-status-icon ${toneClass}`} />
  }
}

interface SubagentToolRowProps {
  tool: SubagentToolEntry
  onOpenWorkspacePath?: WorkbenchActivityViewProps['onOpenWorkspacePath']
}

const SubagentToolRow: React.FC<SubagentToolRowProps> = React.memo(
  ({ tool, onOpenWorkspacePath }) => {
    const [expanded, setExpanded] = useState(false)
    const summary = useMemo(() => summarizeToolCall(tool), [tool])
    const fileTarget = useMemo(() => extractToolCallFileTarget(tool), [tool])
    const canExpand = summary.hasPayload

    return (
      <div
        className={`subagent-tool-row${tool.status === 'error' ? ' is-error' : ''}${
          expanded ? ' is-expanded' : ''
        }`}
      >
        <div className="subagent-tool-head">
          <button
            type="button"
            className="subagent-tool-toggle"
            disabled={!canExpand}
            aria-expanded={canExpand ? expanded : undefined}
            onClick={() => {
              if (canExpand) setExpanded((v) => !v)
            }}
          >
            <ChevronRight
              size={11}
              className={`fold-chevron${expanded ? ' open' : ''}${canExpand ? '' : ' muted-hidden'}`}
            />
            {tool.status === 'running' ? (
              <Loader2 size={11} className="spin subagent-status-icon is-running" />
            ) : tool.status === 'error' ? (
              <XCircle size={11} className="subagent-status-icon is-error" />
            ) : (
              <CheckCircle2 size={11} className="subagent-status-icon is-completed" />
            )}
            <strong className="subagent-tool-name">{summary.title}</strong>
            {summary.detail && <span className="subagent-tool-detail ellipsis">{summary.detail}</span>}
          </button>
          {fileTarget && onOpenWorkspacePath && (
            <button
              type="button"
              className="subagent-tool-open-btn"
              title={`在右侧工作台预览：${fileTarget.rawPath}`}
              onClick={() =>
                onOpenWorkspacePath(fileTarget.rawPath, {
                  startLine: fileTarget.startLine,
                  endLine: fileTarget.endLine
                })
              }
            >
              <ExternalLink size={11} />
            </button>
          )}
        </div>
        {expanded && canExpand && (
          <div className="subagent-tool-body">
            {tool.argsPreview?.trim() && (
              <div className="subagent-tool-section">
                <div className="subagent-tool-section-label">参数</div>
                <pre className="subagent-tool-pre">{tool.argsPreview}</pre>
              </div>
            )}
            {tool.outputPreview?.trim() && (
              <div className="subagent-tool-section">
                <div className="subagent-tool-section-label">输出</div>
                <pre className="subagent-tool-pre">{tool.outputPreview}</pre>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }
)

interface SubagentTimelineCardProps {
  entry: SubagentTimelineEntry
  onOpenWorkspacePath?: WorkbenchActivityViewProps['onOpenWorkspacePath']
  onMarkdownLinkClick?: WorkbenchActivityViewProps['onMarkdownLinkClick']
}

const SubagentTimelineCard: React.FC<SubagentTimelineCardProps> = React.memo(
  ({ entry, onOpenWorkspacePath, onMarkdownLinkClick }) => {
    const [thinkOpen, setThinkOpen] = useState(false)
    const [taskExpanded, setTaskExpanded] = useState(false)
    const [copied, setCopied] = useState(false)

    const thinkingPreview = useMemo(
      () => (entry.thinking ? extractThinkingPreview(entry.thinking, 120) : ''),
      [entry.thinking]
    )
    const renderedHtml = useMemo(
      () => (entry.text ? renderSafeMarkdownHtml(entry.text) : ''),
      [entry.text]
    )

    const handleCopyText = useCallback(async () => {
      if (!entry.text) return
      const ok = await copyToClipboard(entry.text)
      if (ok) {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1400)
      }
    }, [entry.text])

    if (entry.kind === 'task' || entry.kind === 'system') {
      const text = entry.text ?? ''
      const isLong = text.length > 260
      return (
        <div className={`subagent-entry subagent-entry-${entry.kind}`}>
          <div className="subagent-entry-meta">
            <span className="subagent-entry-tag">
              {entry.title || (entry.kind === 'task' ? '分派任务' : '主 Agent 消息')}
            </span>
            <span className="subagent-entry-time">{formatTimeShort(entry.timestamp)}</span>
          </div>
          {isLong ? (
            <div className="subagent-collapsible-text">
              <div className={`subagent-plain-text${taskExpanded ? ' is-expanded' : ''}`}>
                {taskExpanded ? text : `${text.slice(0, 240).trimEnd()}…`}
              </div>
              <button
                type="button"
                className="ghost subagent-inline-toggle"
                onClick={() => setTaskExpanded((v) => !v)}
              >
                {taskExpanded ? '收起' : '展开全文'}
              </button>
            </div>
          ) : (
            <div className="subagent-plain-text is-expanded">{text}</div>
          )}
        </div>
      )
    }

    if (entry.kind === 'report' || entry.kind === 'message') {
      return (
        <div className={`subagent-entry subagent-entry-${entry.kind}`}>
          <div className="subagent-entry-meta">
            <span className="subagent-entry-tag">
              <MessageSquareText size={11} />
              <span>{entry.title || (entry.kind === 'report' ? '汇报给主 Agent' : '子 Agent 输出')}</span>
            </span>
            <div className="subagent-entry-meta-right">
              <span className="subagent-entry-time">{formatTimeShort(entry.timestamp)}</span>
              {entry.text && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title="复制内容"
                  onClick={() => void handleCopyText()}
                >
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                </button>
              )}
            </div>
          </div>
          {renderedHtml && (
            <div
              className="md-body subagent-md-body"
              onClick={onMarkdownLinkClick}
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          )}
        </div>
      )
    }

    if (entry.kind === 'error') {
      return (
        <div className="subagent-entry subagent-entry-error">
          <div className="subagent-entry-meta">
            <span className="subagent-entry-tag">
              <AlertTriangle size={11} />
              <span>{entry.title || '执行错误'}</span>
            </span>
            <span className="subagent-entry-time">{formatTimeShort(entry.timestamp)}</span>
          </div>
          {entry.text && <pre className="subagent-tool-pre">{entry.text}</pre>}
        </div>
      )
    }

    return (
      <div className="subagent-entry subagent-entry-step">
        <div className="subagent-entry-meta">
          <span className="subagent-entry-step-label">Step #{entry.stepIndex + 1}</span>
          <div className="subagent-entry-meta-right">
            {entry.tokens && entry.tokens.totalTokens > 0 && (
              <span
                className="subagent-entry-tokens"
                title={`输入 ${entry.tokens.inputTokens} / 缓存 ${entry.tokens.cachedReadTokens} / 输出 ${entry.tokens.outputTokens}`}
              >
                {formatTokensCompact(entry.tokens.totalTokens)} tok
              </span>
            )}
            <span className="subagent-entry-time">{formatTimeShort(entry.timestamp)}</span>
          </div>
        </div>

        {entry.thinking && (
          <div className="subagent-thinking-box">
            <button
              type="button"
              className="subagent-thinking-toggle"
              aria-expanded={thinkOpen}
              onClick={() => setThinkOpen((v) => !v)}
            >
              <ChevronRight size={11} className={`fold-chevron${thinkOpen ? ' open' : ''}`} />
              <Brain size={11} />
              <span className="subagent-thinking-label">思考</span>
              {!thinkOpen && thinkingPreview && (
                <span className="subagent-thinking-preview ellipsis">{thinkingPreview}</span>
              )}
            </button>
            {thinkOpen && <div className="subagent-thinking-body">{entry.thinking}</div>}
          </div>
        )}

        {entry.toolCalls && entry.toolCalls.length > 0 && (
          <div className="subagent-tool-list">
            {entry.toolCalls.map((tool) => (
              <SubagentToolRow
                key={tool.callId}
                tool={tool}
                onOpenWorkspacePath={onOpenWorkspacePath}
              />
            ))}
          </div>
        )}

        {renderedHtml && (
          <div
            className="md-body subagent-md-body"
            onClick={onMarkdownLinkClick}
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )}
      </div>
    )
  }
)

function filterSubagentEntries(
  entries: readonly SubagentTimelineEntry[],
  filter: TimelineFilterKind
): SubagentTimelineEntry[] {
  if (filter === 'all') return [...entries]
  if (filter === 'report') {
    return entries.filter((e) => e.kind === 'report' || e.kind === 'message')
  }
  if (filter === 'tools') {
    return entries.filter((e) => Boolean(e.toolCalls && e.toolCalls.length > 0))
  }
  return entries.filter(
    (e) => e.kind === 'error' || Boolean(e.toolCalls?.some((t) => t.status === 'error'))
  )
}

export const WorkbenchActivityView: React.FC<WorkbenchActivityViewProps> = ({
  scopedSession,
  onOpenWorkspacePath,
  onMarkdownLinkClick,
  onBackToHub
}) => {
  const sessionId = scopedSession?.id ?? null
  const panelState = useSubagentPanelStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const selectActivityTarget = useSubagentPanelStore((s) => s.selectActivityTarget)
  const requestToolCallJump = useSubagentPanelStore((s) => s.requestToolCallJump)
  const subagentsCollapsed = useSubagentPanelStore((s) => s.collapsedSections.activitySubagents)
  const backgroundTasksCollapsed = useSubagentPanelStore(
    (s) => s.collapsedSections.activityBackgroundTasks
  )
  const toggleSectionCollapsed = useSubagentPanelStore((s) => s.toggleSectionCollapsed)

  const backgroundTasks = useVisibleBackgroundTasks(sessionId)
  const snapshot = panelState?.snapshot ?? null
  const loading = Boolean(panelState?.loading)
  const error = panelState?.error ?? null

  const subagents: readonly SubagentWorkItem[] = useMemo(() => {
    const list = snapshot?.subagents ?? []
    return [...list].sort((a, b) => {
      const aActive = a.status === 'running' || a.status === 'starting' ? 1 : 0
      const bActive = b.status === 'running' || b.status === 'starting' ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      return (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0)
    })
  }, [snapshot?.subagents])

  const resolvedSelection = useMemo<
    | { kind: 'subagent'; item: SubagentWorkItem }
    | { kind: 'task'; item: SessionBackgroundTask }
    | null
  >(() => {
    const target = panelState?.selectedTarget ?? null
    if (target?.kind === 'subagent') {
      const found = subagents.find((s) => s.id === target.id)
      if (found) return { kind: 'subagent', item: found }
    } else if (target?.kind === 'task') {
      const found = backgroundTasks.find((t) => t.id === target.id)
      if (found) return { kind: 'task', item: found }
    }
    if (panelState?.selectedSubagentId) {
      const found = subagents.find((s) => s.id === panelState.selectedSubagentId)
      if (found) return { kind: 'subagent', item: found }
    }
    const activeSub = subagents.find((s) => s.status === 'running' || s.status === 'starting')
    if (activeSub) return { kind: 'subagent', item: activeSub }
    const activeTask = backgroundTasks.find((t) => isBackgroundTaskActive(t.status))
    if (activeTask) return { kind: 'task', item: activeTask }
    if (subagents[0]) return { kind: 'subagent', item: subagents[0] }
    if (backgroundTasks[0]) return { kind: 'task', item: backgroundTasks[0] }
    return null
  }, [panelState?.selectedTarget, panelState?.selectedSubagentId, subagents, backgroundTasks])

  const selectedSubagent =
    resolvedSelection?.kind === 'subagent' ? resolvedSelection.item : null
  const selectedTask = resolvedSelection?.kind === 'task' ? resolvedSelection.item : null

  const hasAnyActiveItem = useMemo(() => {
    return (
      subagents.some((s) => s.status === 'running' || s.status === 'starting') ||
      backgroundTasks.some((t) => isBackgroundTaskActive(t.status))
    )
  }, [subagents, backgroundTasks])

  const [nowTick, setNowTick] = useState(() => Date.now())
  const [autoScroll, setAutoScroll] = useState(true)
  const [promptOpen, setPromptOpen] = useState(false)
  const [rawArgsOpen, setRawArgsOpen] = useState(false)
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilterKind>('all')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const timelineRef = useRef<HTMLDivElement | null>(null)
  const lastEntryFingerprintRef = useRef('')

  useEffect(() => {
    if (!hasAnyActiveItem) return
    setNowTick(Date.now())
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasAnyActiveItem])

  useEffect(() => {
    setPromptOpen(false)
    setRawArgsOpen(false)
    setTimelineFilter('all')
    setAutoScroll(true)
    lastEntryFingerprintRef.current = ''
  }, [resolvedSelection?.kind, resolvedSelection?.item.id])

  useEffect(() => {
    if (!autoScroll || !selectedSubagent || timelineFilter !== 'all') return
    const lastEntry = selectedSubagent.entries[selectedSubagent.entries.length - 1]
    const fingerprint = `${selectedSubagent.id}:${selectedSubagent.entries.length}:${lastEntry?.id ?? ''}:${lastEntry?.status ?? ''}:${lastEntry?.text?.length ?? 0}:${selectedSubagent.updatedAt}`
    if (fingerprint === lastEntryFingerprintRef.current) return
    lastEntryFingerprintRef.current = fingerprint
    const el = timelineRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [autoScroll, selectedSubagent, timelineFilter])

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setAutoScroll(distanceFromBottom <= 36)
  }, [])

  const handleCopy = useCallback(async (key: string, text: string, label: string) => {
    if (!text) return
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400)
      pushToast({ tone: 'info', message: `已复制${label}`, durationMs: 1600 })
    }
  }, [])

  const handleSelectTarget = useCallback(
    (target: ActivitySelectionTarget) => {
      if (!sessionId) return
      selectActivityTarget(sessionId, target)
    },
    [sessionId, selectActivityTarget]
  )

  const handleJumpToCall = useCallback(
    (callId?: string) => {
      if (!sessionId || !callId) return
      requestToolCallJump(sessionId, callId)
    },
    [sessionId, requestToolCallJump]
  )

  const subagentFilterCounts = useMemo(() => {
    if (!selectedSubagent) return { all: 0, report: 0, tools: 0, errors: 0 }
    const entries = selectedSubagent.entries
    return {
      all: entries.length,
      report: entries.filter((e) => e.kind === 'report' || e.kind === 'message').length,
      tools: entries.filter((e) => Boolean(e.toolCalls && e.toolCalls.length > 0)).length,
      errors: entries.filter(
        (e) => e.kind === 'error' || Boolean(e.toolCalls?.some((t) => t.status === 'error'))
      ).length
    }
  }, [selectedSubagent])

  const filteredSubagentEntries = useMemo(() => {
    if (!selectedSubagent) return []
    return filterSubagentEntries(selectedSubagent.entries, timelineFilter)
  }, [selectedSubagent, timelineFilter])

  if (!scopedSession) {
    return (
      <div className="workbench-activity-root" data-testid="workbench-activity-view">
        <div className="workbench-activity-empty">
          <div className="subagent-empty-icon">
            <Activity size={20} />
          </div>
          <div className="subagent-empty-title">当前项目暂无关联会话</div>
          <p className="subagent-empty-desc">
            在左侧选择或新建一个会话后，这里会以完整宽屏视图展示该会话的子 Agent 工作流与后台任务日志。
          </p>
          <button type="button" className="ghost" onClick={onBackToHub}>
            返回工作台总览
          </button>
        </div>
      </div>
    )
  }

  const totalItems = subagents.length + backgroundTasks.length

  if (totalItems === 0) {
    return (
      <div className="workbench-activity-root" data-testid="workbench-activity-view">
        <div className="workbench-activity-empty">
          <div className="subagent-empty-icon">
            {loading ? <Loader2 size={20} className="spin" /> : <Activity size={20} />}
          </div>
          <div className="subagent-empty-title">
            {loading ? '正在加载运行态记录…' : '当前会话暂无子 Agent 或后台任务'}
          </div>
          <p className="subagent-empty-desc">
            当主 Agent 启动子 Agent、后台常驻命令、定时任务或异步工作流时，可在对话顶栏浮窗或此处展开查看完整详情。
          </p>
          <div className="workbench-activity-empty-actions">
            <button
              type="button"
              className="ghost"
              onClick={() => void refreshSessionSubagents(scopedSession.id, { showLoading: true })}
            >
              <RefreshCw size={12} className={loading ? 'spin' : undefined} />
              <span>刷新</span>
            </button>
            <button type="button" className="ghost" onClick={onBackToHub}>
              返回工作台总览
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="workbench-activity-root" data-testid="workbench-activity-view">
      {error && (
        <div className="subagent-error-banner">
          <AlertTriangle size={12} />
          <span className="ellipsis">{error}</span>
        </div>
      )}

      <div className="workbench-activity-layout">
        {/* Master List: compact horizontal switcher strip on <720px, left sidebar rail on >=720px */}
        <aside className="workbench-activity-rail" aria-label="子 Agent 与后台任务切换列表">
          <div className="workbench-activity-rail-header">
            <span className="workbench-activity-rail-session ellipsis" title={scopedSession.title}>
              {scopedSession.title || '当前会话'}
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="刷新子 Agent 与运行状态"
              aria-label="刷新子 Agent 与运行状态"
              onClick={() => void refreshSessionSubagents(scopedSession.id, { showLoading: true })}
            >
              <RefreshCw size={12} className={loading ? 'spin' : undefined} />
            </button>
          </div>

          <div className="workbench-activity-rail-scroll" aria-label="监控对象列表">
            {subagents.length > 0 && (
              <div className={`workbench-activity-group${subagentsCollapsed ? ' is-collapsed' : ''}`}>
                <button
                  type="button"
                  className="workbench-activity-group-label"
                  aria-expanded={!subagentsCollapsed}
                  title={subagentsCollapsed ? '展开子 Agent 列表' : '收起子 Agent 列表'}
                  onClick={() => toggleSectionCollapsed('activitySubagents')}
                >
                  <ChevronRight
                    size={11}
                    className={`fold-chevron${subagentsCollapsed ? '' : ' open'}`}
                  />
                  <Bot size={11} />
                  <span>子 Agent ({subagents.length})</span>
                </button>
                {!subagentsCollapsed && (
                  <div
                    className="workbench-activity-group-items"
                    role="tablist"
                    aria-label="子 Agent 列表"
                  >
                    {subagents.map((item) => {
                      const isSelected =
                        resolvedSelection?.kind === 'subagent' &&
                        resolvedSelection.item.id === item.id
                      const endTs =
                        item.status === 'running' || item.status === 'starting'
                          ? Math.max(nowTick, item.updatedAt)
                          : item.completedAt ?? item.updatedAt
                      const elapsed = formatDurationCompact(endTs - item.startedAt)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="tab"
                          aria-selected={isSelected}
                          className={`workbench-activity-nav-item${isSelected ? ' is-selected' : ''} status-${item.status}`}
                          title={item.currentActivity ? `${item.role} — ${item.currentActivity}` : item.role}
                          onClick={() => handleSelectTarget({ kind: 'subagent', id: item.id })}
                        >
                          <SubagentStatusIcon status={item.status} size={13} />
                          <div className="workbench-activity-nav-body">
                            <div className="workbench-activity-nav-title ellipsis">{item.role}</div>
                            <div className="workbench-activity-nav-meta">
                              <span>{formatSubagentStatusLabel(item.status)}</span>
                              <span>·</span>
                              <span>{elapsed}</span>
                              {item.toolCallCount > 0 && (
                                <>
                                  <span>·</span>
                                  <span>{item.toolCallCount} 工具</span>
                                </>
                              )}
                            </div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            {backgroundTasks.length > 0 && (
              <div
                className={`workbench-activity-group${backgroundTasksCollapsed ? ' is-collapsed' : ''}`}
              >
                <button
                  type="button"
                  className="workbench-activity-group-label"
                  aria-expanded={!backgroundTasksCollapsed}
                  title={backgroundTasksCollapsed ? '展开后台任务列表' : '收起后台任务列表'}
                  onClick={() => toggleSectionCollapsed('activityBackgroundTasks')}
                >
                  <ChevronRight
                    size={11}
                    className={`fold-chevron${backgroundTasksCollapsed ? '' : ' open'}`}
                  />
                  <Terminal size={11} />
                  <span>后台任务 ({backgroundTasks.length})</span>
                </button>
                {!backgroundTasksCollapsed && (
                  <div
                    className="workbench-activity-group-items"
                    role="tablist"
                    aria-label="后台任务列表"
                  >
                    {backgroundTasks.map((task) => {
                      const isSelected =
                        resolvedSelection?.kind === 'task' && resolvedSelection.item.id === task.id
                      const endTs = isBackgroundTaskActive(task.status)
                        ? Math.max(nowTick, task.updatedAt)
                        : task.completedAt ?? task.updatedAt
                      const elapsed = formatDurationCompact(endTs - task.startedAt)
                      return (
                        <button
                          key={task.id}
                          type="button"
                          role="tab"
                          aria-selected={isSelected}
                          className={`workbench-activity-nav-item${isSelected ? ' is-selected' : ''} status-${task.status}`}
                          title={task.commandOrTarget ? `${task.title} — ${task.commandOrTarget}` : task.title}
                          onClick={() => handleSelectTarget({ kind: 'task', id: task.id })}
                        >
                          <BackgroundTaskIcon kind={task.kind} status={task.status} size={13} />
                          <div className="workbench-activity-nav-body">
                            <div className="workbench-activity-nav-title ellipsis">{task.title}</div>
                            <div className="workbench-activity-nav-meta">
                              <span>{formatBackgroundTaskStatusLabel(task.status)}</span>
                              <span>·</span>
                              <span>{elapsed}</span>
                            </div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>

        {/* Detail Pane */}
        <div className="workbench-activity-detail">
          {selectedSubagent && (
            <>
              <div className="workbench-activity-detail-head">
                <div className="workbench-activity-detail-title-row">
                  <SubagentStatusIcon status={selectedSubagent.status} size={15} />
                  <strong className="workbench-activity-detail-title ellipsis">
                    {selectedSubagent.role}
                  </strong>
                  <span className={`subagent-status-pill status-${selectedSubagent.status}`}>
                    {formatSubagentStatusLabel(selectedSubagent.status)}
                  </span>
                </div>

                <div className="workbench-activity-detail-actions">
                  {selectedSubagent.callId && (
                    <button
                      type="button"
                      className="ghost workbench-activity-action-btn"
                      title="在主对话流中定位并展开该子 Agent 的调用卡片"
                      onClick={() => handleJumpToCall(selectedSubagent.callId)}
                    >
                      <ArrowUpRight size={12} />
                      <span>定位主对话</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`icon-btn icon-btn-sm${autoScroll ? ' is-active' : ''}`}
                    title={autoScroll ? '自动跟随最新步骤（已开启）' : '点击滚到底部并开启自动跟随'}
                    aria-label="自动跟随最新步骤"
                    aria-pressed={autoScroll}
                    onClick={() => {
                      setAutoScroll(true)
                      if (timelineRef.current) {
                        timelineRef.current.scrollTop = timelineRef.current.scrollHeight
                      }
                    }}
                  >
                    <ArrowDownToLine size={13} />
                  </button>
                  <button
                    type="button"
                    className="ghost subagent-id-btn"
                    title={`点击复制子 Agent ID：${selectedSubagent.id}`}
                    onClick={() => void handleCopy('subagent-id', selectedSubagent.id, '子 Agent ID')}
                  >
                    <span>{selectedSubagent.id.slice(0, 8)}</span>
                    {copiedKey === 'subagent-id' ? <Check size={10} /> : <Copy size={10} />}
                  </button>
                </div>
              </div>

              <div className="workbench-activity-subhead">
                <div className="subagent-detail-stats">
                  {selectedSubagent.typeName && (
                    <span className="subagent-meta-chip">{selectedSubagent.typeName}</span>
                  )}
                  {selectedSubagent.model && (
                    <span className="subagent-meta-chip">{selectedSubagent.model}</span>
                  )}
                  <span>{selectedSubagent.stepCount} 步</span>
                  <span>·</span>
                  <span>
                    <Wrench size={10} style={{ verticalAlign: '-1px', marginRight: 2 }} />
                    {selectedSubagent.toolCallCount} 次工具
                  </span>
                  <span>·</span>
                  <span>
                    耗时{' '}
                    {formatDurationCompact(
                      (selectedSubagent.status === 'running' ||
                      selectedSubagent.status === 'starting'
                        ? Math.max(nowTick, selectedSubagent.updatedAt)
                        : selectedSubagent.completedAt ?? selectedSubagent.updatedAt) -
                        selectedSubagent.startedAt
                    )}
                  </span>
                  {selectedSubagent.usage && selectedSubagent.usage.totalTokens > 0 && (
                    <>
                      <span>·</span>
                      <span
                        title={`输入 ${selectedSubagent.usage.inputTokens.toLocaleString()} / 缓存命中 ${selectedSubagent.usage.cachedReadTokens.toLocaleString()} / 输出 ${selectedSubagent.usage.outputTokens.toLocaleString()}`}
                      >
                        {formatTokensCompact(selectedSubagent.usage.totalTokens)} tok
                      </span>
                    </>
                  )}
                </div>

                {selectedSubagent.prompt && (
                  <div className="subagent-prompt-disclosure">
                    <button
                      type="button"
                      className="subagent-prompt-toggle"
                      aria-expanded={promptOpen}
                      onClick={() => setPromptOpen((v) => !v)}
                    >
                      <ChevronRight size={11} className={`fold-chevron${promptOpen ? ' open' : ''}`} />
                      <span className="subagent-prompt-label">任务说明</span>
                      {!promptOpen && selectedSubagent.promptPreview && (
                        <span className="subagent-prompt-preview ellipsis">
                          {selectedSubagent.promptPreview}
                        </span>
                      )}
                    </button>
                    {promptOpen && (
                      <div className="subagent-prompt-body">{selectedSubagent.prompt}</div>
                    )}
                  </div>
                )}

                {selectedSubagent.entries.length > 0 && (
                  <div className="workbench-activity-filters" role="group" aria-label="步骤筛选">
                    {(
                      [
                        { id: 'all', label: '全部', count: subagentFilterCounts.all },
                        { id: 'report', label: '汇报', count: subagentFilterCounts.report },
                        { id: 'tools', label: '工具', count: subagentFilterCounts.tools },
                        { id: 'errors', label: '错误', count: subagentFilterCounts.errors }
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        className={`workbench-activity-filter-pill${timelineFilter === f.id ? ' is-active' : ''}${
                          f.id === 'errors' && f.count > 0 ? ' is-error' : ''
                        }`}
                        onClick={() => setTimelineFilter(f.id)}
                      >
                        <span>{f.label}</span>
                        {f.count > 0 && <span className="workbench-activity-filter-count">{f.count}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div
                ref={timelineRef}
                className="scroll-area subagent-timeline workbench-activity-timeline"
                onScroll={handleTimelineScroll}
              >
                {selectedSubagent.truncatedEntries && (
                  <div className="subagent-truncated-note">
                    记录较长，当前展示最近 {selectedSubagent.entries.length} 条步骤。
                  </div>
                )}

                {filteredSubagentEntries.length === 0 ? (
                  <div className="subagent-timeline-empty">
                    {timelineFilter !== 'all' ? (
                      <span>当前筛选条件下暂无匹配步骤。</span>
                    ) : selectedSubagent.status === 'starting' ||
                      selectedSubagent.status === 'running' ? (
                      <>
                        <Loader2 size={14} className="spin" />
                        <span>等待子 Agent 产生首个工作步骤…</span>
                      </>
                    ) : (
                      <span>暂无可展示的详细步骤日志。</span>
                    )}
                  </div>
                ) : (
                  filteredSubagentEntries.map((entry) => (
                    <SubagentTimelineCard
                      key={entry.id}
                      entry={entry}
                      onOpenWorkspacePath={onOpenWorkspacePath}
                      onMarkdownLinkClick={onMarkdownLinkClick}
                    />
                  ))
                )}

                {(selectedSubagent.status === 'running' ||
                  selectedSubagent.status === 'starting') && (
                  <div className="subagent-live-footer">
                    <Loader2 size={12} className="spin" />
                    <span className="ellipsis">
                      {selectedSubagent.currentActivity || '子 Agent 正在执行中…'}
                    </span>
                  </div>
                )}
              </div>
            </>
          )}

          {selectedTask && (
            <>
              <div className="workbench-activity-detail-head">
                <div className="workbench-activity-detail-title-row">
                  <BackgroundTaskIcon
                    kind={selectedTask.kind}
                    status={selectedTask.status}
                    size={15}
                  />
                  <strong className="workbench-activity-detail-title ellipsis">
                    {selectedTask.title}
                  </strong>
                  <span className={`subagent-status-pill status-${selectedTask.status}`}>
                    {formatBackgroundTaskStatusLabel(selectedTask.status)}
                  </span>
                </div>

                <div className="workbench-activity-detail-actions">
                  <button
                    type="button"
                    className="ghost workbench-activity-action-btn"
                    title="在主对话流中定位该后台任务的发起工具卡片"
                    onClick={() => handleJumpToCall(selectedTask.callId)}
                  >
                    <ArrowUpRight size={12} />
                    <span>定位主对话</span>
                  </button>
                  {selectedTask.taskId && (
                    <button
                      type="button"
                      className="ghost subagent-id-btn"
                      title={`点击复制任务 ID：${selectedTask.taskId}`}
                      onClick={() => void handleCopy('task-id', selectedTask.taskId!, '任务 ID')}
                    >
                      <span>{selectedTask.taskId.slice(0, 10)}</span>
                      {copiedKey === 'task-id' ? <Check size={10} /> : <Copy size={10} />}
                    </button>
                  )}
                </div>
              </div>

              <div className="workbench-activity-subhead">
                <div className="subagent-detail-stats">
                  <span className="subagent-meta-chip">
                    {formatBackgroundTaskKindLabel(selectedTask.kind)}
                  </span>
                  {selectedTask.engineHint && (
                    <span className="subagent-meta-chip">
                      {selectedTask.engineHint === 'agy'
                        ? 'AGY'
                        : selectedTask.engineHint === 'codex'
                          ? 'Codex'
                          : 'WorkBuddy'}
                    </span>
                  )}
                  <span>开始于 {formatTimeShort(selectedTask.startedAt)}</span>
                  <span>·</span>
                  <span>
                    已持续{' '}
                    {formatDurationCompact(
                      (isBackgroundTaskActive(selectedTask.status)
                        ? Math.max(nowTick, selectedTask.updatedAt)
                        : selectedTask.completedAt ?? selectedTask.updatedAt) -
                        selectedTask.startedAt
                    )}
                  </span>
                  {selectedTask.cronExpression && (
                    <>
                      <span>·</span>
                      <span>Cron: {selectedTask.cronExpression}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="scroll-area workbench-activity-task-scroll">
                {selectedTask.isInferredStatus && (
                  <div className="workbench-activity-notice">
                    <Info size={13} />
                    <span>
                      该任务由宿主 CLI 异步托管，当前状态根据工具调用与任务管理记录推导（只读观测）；如需查询最新日志或终止任务，请在主对话中指令 Agent 执行。
                    </span>
                  </div>
                )}

                {selectedTask.commandOrTarget && (
                  <section className="workbench-activity-block">
                    <div className="workbench-activity-block-head">
                      <span>{selectedTask.kind === 'schedule' ? '定时配置 / 触发说明' : '命令 / 目标'}</span>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        title="复制内容"
                        onClick={() =>
                          void handleCopy('task-cmd', selectedTask.commandOrTarget!, '命令/目标')
                        }
                      >
                        {copiedKey === 'task-cmd' ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </div>
                    <pre className="workbench-activity-code">{selectedTask.commandOrTarget}</pre>
                  </section>
                )}

                {selectedTask.outputPreview?.trim() && (
                  <section className="workbench-activity-block">
                    <div className="workbench-activity-block-head">
                      <span>
                        最新输出日志（{selectedTask.outputPreview.split(/\r?\n/).length} 行）
                      </span>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        title="复制输出日志"
                        onClick={() =>
                          void handleCopy('task-out', selectedTask.outputPreview!, '输出日志')
                        }
                      >
                        {copiedKey === 'task-out' ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </div>
                    <pre className="workbench-activity-code workbench-activity-code--output">
                      {selectedTask.outputPreview}
                    </pre>
                  </section>
                )}

                {selectedTask.events.length > 0 && (
                  <section className="workbench-activity-block">
                    <div className="workbench-activity-block-head">
                      <span>生命周期轨迹 ({selectedTask.events.length})</span>
                    </div>
                    <div className="workbench-activity-events">
                      {selectedTask.events.map((ev, idx) => (
                        <div key={`${ev.callId}:${idx}`} className="workbench-activity-event-row">
                          <span className={`workbench-activity-event-dot status-${ev.status}`} />
                          <div className="workbench-activity-event-body">
                            <div className="workbench-activity-event-top">
                              <span className="workbench-activity-event-summary">{ev.summary}</span>
                              <span className="subagent-entry-time">
                                {formatTimeShort(ev.timestamp)}
                              </span>
                            </div>
                          </div>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title="在主对话定位此记录"
                            aria-label="在主对话定位此记录"
                            onClick={() => handleJumpToCall(ev.callId)}
                          >
                            <ArrowUpRight size={11} />
                          </button>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {selectedTask.argsPreview?.trim() && (
                  <div className="subagent-prompt-disclosure">
                    <button
                      type="button"
                      className="subagent-prompt-toggle"
                      aria-expanded={rawArgsOpen}
                      onClick={() => setRawArgsOpen((v) => !v)}
                    >
                      <ChevronRight size={11} className={`fold-chevron${rawArgsOpen ? ' open' : ''}`} />
                      <span className="subagent-prompt-label">原始调用参数</span>
                    </button>
                    {rawArgsOpen && (
                      <pre className="workbench-activity-code">{selectedTask.argsPreview}</pre>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
