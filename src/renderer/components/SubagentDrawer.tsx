import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDownToLine,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Loader2,
  MessageSquareText,
  PauseCircle,
  RefreshCw,
  Wrench,
  X,
  XCircle
} from 'lucide-react'
import type {
  Session,
  SubagentStatus,
  SubagentTimelineEntry,
  SubagentToolEntry,
  SubagentWorkItem
} from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
import { pushToast } from '../stores/toastStore'
import { extractToolCallFileTarget } from '../utils/chatPaneHelpers'
import {
  extractThinkingPreview,
  summarizeToolCall
} from '../utils/chatProcessSummary'
import { copyToClipboard } from '../utils/clipboard'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import {
  SUBAGENT_PANEL_DEFAULT_WIDTH,
  SUBAGENT_PANEL_MAX_WIDTH,
  SUBAGENT_PANEL_MIN_WIDTH,
  useSubagentPanelStore
} from '../utils/subagentPanelStore'

const POLL_INTERVAL_MS = 1200

export interface SubagentDrawerProps {
  session: Session
  isMainSessionRunning: boolean
  subagentCallSignature: string
  spawnCallCount: number
  onOpenWorkspacePath?: (
    rawPath: string,
    opts?: { startLine?: number; endLine?: number }
  ) => void
  onMarkdownLinkClick?: (e: React.MouseEvent<HTMLDivElement>) => void
  onMarkdownContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void
}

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

function formatSubagentStatusLabel(status: SubagentStatus): string {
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

const SubagentStatusIcon: React.FC<{ status: SubagentStatus; size?: number }> = ({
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

interface SubagentToolRowProps {
  tool: SubagentToolEntry
  onOpenWorkspacePath?: SubagentDrawerProps['onOpenWorkspacePath']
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
  onOpenWorkspacePath?: SubagentDrawerProps['onOpenWorkspacePath']
  onMarkdownLinkClick?: SubagentDrawerProps['onMarkdownLinkClick']
  onMarkdownContextMenu?: SubagentDrawerProps['onMarkdownContextMenu']
}

const SubagentTimelineCard: React.FC<SubagentTimelineCardProps> = React.memo(
  ({ entry, onOpenWorkspacePath, onMarkdownLinkClick, onMarkdownContextMenu }) => {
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
              onContextMenu={onMarkdownContextMenu}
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
          <span className="subagent-entry-step-label">
            Step #{entry.stepIndex + 1}
          </span>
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
            onContextMenu={onMarkdownContextMenu}
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )}
      </div>
    )
  }
)

export const SubagentDrawer: React.FC<SubagentDrawerProps> = ({
  session,
  isMainSessionRunning,
  subagentCallSignature,
  spawnCallCount,
  onOpenWorkspacePath,
  onMarkdownLinkClick,
  onMarkdownContextMenu
}) => {
  const sessionId = session.id
  const panelState = useSubagentPanelStore((s) => s.bySession[sessionId])
  const width = useSubagentPanelStore((s) => s.width)
  const setWidth = useSubagentPanelStore((s) => s.setWidth)
  const closePanel = useSubagentPanelStore((s) => s.closePanel)
  const selectSubagent = useSubagentPanelStore((s) => s.selectSubagent)
  const setSnapshot = useSubagentPanelStore((s) => s.setSnapshot)
  const setLoading = useSubagentPanelStore((s) => s.setLoading)
  const setError = useSubagentPanelStore((s) => s.setError)

  const open = Boolean(panelState?.open)
  const snapshot = panelState?.snapshot ?? null
  const loading = Boolean(panelState?.loading)
  const error = panelState?.error ?? null
  const subagents = snapshot?.subagents ?? []
  const selectedSubagent: SubagentWorkItem | null = useMemo(() => {
    if (subagents.length === 0) return null
    if (panelState?.selectedSubagentId) {
      const found = subagents.find((s) => s.id === panelState.selectedSubagentId)
      if (found) return found
    }
    return subagents[subagents.length - 1] ?? null
  }, [subagents, panelState?.selectedSubagentId])

  const runningCount = useMemo(
    () => subagents.filter((s) => s.status === 'running' || s.status === 'starting').length,
    [subagents]
  )

  const [resizing, setResizing] = useState(false)
  const [autoScroll, setAutoScroll] = useState(true)
  const [promptOpen, setPromptOpen] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const timelineRef = useRef<HTMLDivElement | null>(null)
  const fetchInFlightRef = useRef(false)
  const lastEntryFingerprintRef = useRef('')

  const fetchSnapshot = useCallback(
    async (opts?: { showLoading?: boolean }) => {
      if (fetchInFlightRef.current) return
      fetchInFlightRef.current = true
      if (opts?.showLoading) setLoading(sessionId, true)
      try {
        const snap = await transport.getSessionSubagents(sessionId)
        setSnapshot(sessionId, snap)
      } catch (err) {
        setError(sessionId, err instanceof Error ? err.message : String(err))
      } finally {
        fetchInFlightRef.current = false
      }
    },
    [sessionId, setLoading, setSnapshot, setError]
  )

  // Immediate refresh whenever drawer opens or session / subagent tool calls change
  useEffect(() => {
    if (!open) return
    void fetchSnapshot({ showLoading: !snapshot })
  }, [open, sessionId, subagentCallSignature])

  // Adaptive polling while drawer is open and work is still in flight
  const shouldPoll = open && (isMainSessionRunning || runningCount > 0)
  useEffect(() => {
    if (!shouldPoll) return
    const timer = window.setInterval(() => {
      void fetchSnapshot()
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [shouldPoll, fetchSnapshot])

  // Final settle fetch right after main session stops running
  const prevMainRunningRef = useRef(isMainSessionRunning)
  useEffect(() => {
    const wasRunning = prevMainRunningRef.current
    prevMainRunningRef.current = isMainSessionRunning
    if (open && wasRunning && !isMainSessionRunning) {
      const t = window.setTimeout(() => {
        void fetchSnapshot()
      }, 450)
      return () => window.clearTimeout(t)
    }
    return undefined
  }, [open, isMainSessionRunning, fetchSnapshot])

  // 1-second clock tick for elapsed duration badges only while active
  useEffect(() => {
    if (!open || runningCount === 0) return
    setNowTick(Date.now())
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, runningCount])

  // Reset prompt collapse when switching selected subagent
  useEffect(() => {
    setPromptOpen(false)
    setAutoScroll(true)
  }, [selectedSubagent?.id])

  // Auto-scroll timeline to bottom when new steps arrive
  useEffect(() => {
    if (!open || !autoScroll || !selectedSubagent) return
    const lastEntry = selectedSubagent.entries[selectedSubagent.entries.length - 1]
    const fingerprint = `${selectedSubagent.id}:${selectedSubagent.entries.length}:${lastEntry?.id ?? ''}:${lastEntry?.status ?? ''}:${lastEntry?.text?.length ?? 0}:${selectedSubagent.updatedAt}`
    if (fingerprint === lastEntryFingerprintRef.current) return
    lastEntryFingerprintRef.current = fingerprint
    const el = timelineRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [open, autoScroll, selectedSubagent])

  // Escape key closes drawer
  useEffect(() => {
    if (!open) return
    return pushModalEscape(() => {
      closePanel(sessionId, spawnCallCount)
    })
  }, [open, sessionId, spawnCallCount, closePanel])

  const handleResizeMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault()
      const startX = e.clientX
      const startWidth = width
      let latestWidth = startWidth
      setResizing(true)

      const onMove = (ev: MouseEvent) => {
        const delta = startX - ev.clientX
        latestWidth = Math.min(
          SUBAGENT_PANEL_MAX_WIDTH,
          Math.max(SUBAGENT_PANEL_MIN_WIDTH, startWidth + delta)
        )
        setWidth(latestWidth, false)
      }

      const onUp = () => {
        setResizing(false)
        setWidth(latestWidth, true)
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }

      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [width, setWidth]
  )

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setAutoScroll(distanceFromBottom <= 36)
  }, [])

  const handleCopyId = useCallback(async (id: string) => {
    const ok = await copyToClipboard(id)
    if (ok) {
      setCopiedId(true)
      window.setTimeout(() => setCopiedId(false), 1400)
      pushToast({ tone: 'info', message: '已复制子 Agent ID', durationMs: 1600 })
    }
  }, [])

  if (!open) return null

  return (
    <aside
      className={`subagent-drawer${resizing ? ' is-resizing' : ''}`}
      style={{ width }}
      aria-label="子 Agent 工作面板"
    >
      <div
        className="subagent-drawer-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整子 Agent 面板宽度（双击复位）"
        title="拖拽调整子 Agent 面板宽度（双击复位）"
        onMouseDown={handleResizeMouseDown}
        onDoubleClick={() => setWidth(SUBAGENT_PANEL_DEFAULT_WIDTH, true)}
      />

      {/* Drawer Header */}
      <div className="subagent-drawer-header">
        <div className="subagent-drawer-header-left">
          <span className="subagent-title-icon" aria-hidden="true">
            <Bot size={14} />
          </span>
          <strong className="subagent-title">子 Agent</strong>
          {subagents.length > 0 && (
            <span
              className={`subagent-count-pill${runningCount > 0 ? ' is-running' : ''}`}
            >
              {runningCount > 0
                ? `${runningCount} 运行中 / ${subagents.length}`
                : `${subagents.length} 个`}
            </span>
          )}
        </div>
        <div className="subagent-drawer-header-actions">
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
            className="icon-btn icon-btn-sm"
            title="立即刷新子 Agent 状态"
            aria-label="立即刷新子 Agent 状态"
            onClick={() => void fetchSnapshot({ showLoading: true })}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="收起子 Agent 面板 (Esc)"
            aria-label="收起子 Agent 面板"
            onClick={() => closePanel(sessionId, spawnCallCount)}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Error Notice */}
      {error && (
        <div className="subagent-error-banner">
          <AlertTriangle size={12} />
          <span className="ellipsis">{error}</span>
        </div>
      )}

      {/* Empty State */}
      {subagents.length === 0 ? (
        <div className="subagent-empty">
          <div className="subagent-empty-icon">
            {loading ? <Loader2 size={20} className="spin" /> : <Bot size={20} />}
          </div>
          <div className="subagent-empty-title">
            {loading ? '正在加载子 Agent 记录…' : '当前会话暂无子 Agent'}
          </div>
          <p className="subagent-empty-desc">
            当主 Agent 启动子 Agent（Agy <code>invoke_subagent</code> 或 Codex <code>spawnAgent</code>）时，这里会自动实时展示每个子 Agent 的思考、工具调用与汇报进度。
          </p>
        </div>
      ) : (
        <>
          {/* Subagent Selector List */}
          <div className="subagent-list" role="tablist" aria-label="子 Agent 列表">
            {subagents.map((item) => {
              const isSelected = selectedSubagent?.id === item.id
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
                  className={`subagent-card${isSelected ? ' is-selected' : ''} status-${item.status}`}
                  onClick={() => selectSubagent(sessionId, item.id)}
                >
                  <div className="subagent-card-top">
                    <SubagentStatusIcon status={item.status} size={13} />
                    <span className="subagent-card-role ellipsis">{item.role}</span>
                    <span className={`subagent-status-pill status-${item.status}`}>
                      {formatSubagentStatusLabel(item.status)}
                    </span>
                  </div>
                  {item.currentActivity && (
                    <div className="subagent-card-activity ellipsis">{item.currentActivity}</div>
                  )}
                  <div className="subagent-card-meta">
                    {item.typeName && <span className="subagent-meta-chip">{item.typeName}</span>}
                    {item.model && <span className="subagent-meta-chip ellipsis">{item.model}</span>}
                    <span className="subagent-meta-stat">
                      <Wrench size={10} /> {item.toolCallCount}
                    </span>
                    <span className="subagent-meta-stat">{elapsed}</span>
                    {item.usage && item.usage.totalTokens > 0 && (
                      <span className="subagent-meta-stat">
                        {formatTokensCompact(item.usage.totalTokens)}
                      </span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>

          {/* Selected Subagent Detail & Live Timeline */}
          {selectedSubagent && (
            <div className="subagent-detail">
              <div className="subagent-detail-summary">
                <div className="subagent-detail-head">
                  <div className="subagent-detail-title-row">
                    <SubagentStatusIcon status={selectedSubagent.status} size={14} />
                    <strong className="subagent-detail-role ellipsis">{selectedSubagent.role}</strong>
                  </div>
                  <button
                    type="button"
                    className="ghost subagent-id-btn"
                    title={`点击复制子 Agent ID：${selectedSubagent.id}`}
                    onClick={() => void handleCopyId(selectedSubagent.id)}
                  >
                    <span>{selectedSubagent.id.slice(0, 8)}</span>
                    {copiedId ? <Check size={10} /> : <Copy size={10} />}
                  </button>
                </div>

                <div className="subagent-detail-stats">
                  <span>{selectedSubagent.stepCount} 步</span>
                  <span>·</span>
                  <span>{selectedSubagent.toolCallCount} 次工具</span>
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
              </div>

              <div
                ref={timelineRef}
                className="scroll-area subagent-timeline"
                onScroll={handleTimelineScroll}
              >
                {selectedSubagent.truncatedEntries && (
                  <div className="subagent-truncated-note">
                    记录较长，当前展示最近 {selectedSubagent.entries.length} 条步骤。
                  </div>
                )}

                {selectedSubagent.entries.length === 0 ? (
                  <div className="subagent-timeline-empty">
                    {selectedSubagent.status === 'starting' || selectedSubagent.status === 'running' ? (
                      <>
                        <Loader2 size={14} className="spin" />
                        <span>等待子 Agent 产生首个工作步骤…</span>
                      </>
                    ) : (
                      <span>暂无可展示的详细步骤日志。</span>
                    )}
                  </div>
                ) : (
                  selectedSubagent.entries.map((entry) => (
                    <SubagentTimelineCard
                      key={entry.id}
                      entry={entry}
                      onOpenWorkspacePath={onOpenWorkspacePath}
                      onMarkdownLinkClick={onMarkdownLinkClick}
                      onMarkdownContextMenu={onMarkdownContextMenu}
                    />
                  ))
                )}

                {(selectedSubagent.status === 'running' ||
                  selectedSubagent.status === 'starting') && (
                  <div className="subagent-live-footer">
                    <Loader2 size={12} className="spin" />
                    <span className="ellipsis">
                      {selectedSubagent.currentActivity || '子 Agent 正在工作中…'}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </aside>
  )
}
