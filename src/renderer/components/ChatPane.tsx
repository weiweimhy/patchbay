import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type {
  ChatMessage,
  ChatToolCallItem,
  FileSearchMatch,
  SessionLineage,
  StagedAttachment,
  SwitchSessionEngineResult
} from '@shared/types'
import { useVariableVirtualList } from '../hooks/useVirtualList'
import { useChatStore } from '../stores/chatStore'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkflowStore } from '../stores/workflowStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { formatExternalIdeMenuLabel } from '../utils/externalIdeHelpers'
import {
  formatCollapsibleOutput,
  TOOL_ARGS_COLLAPSE_CHARS,
  TOOL_ARGS_COLLAPSE_LINES,
  TOOL_OUTPUT_COLLAPSE_CHARS,
  TOOL_OUTPUT_COLLAPSE_LINES
} from '../utils/outputTrim'
import { renderSafeMarkdownHtml } from '../utils/safeMarkdown'
import { summarizeWorkflowRun } from '../utils/workflowEventReducer'
import { SwitchEngineModal } from './SwitchEngineModal'
import { WorkflowCanvas } from './WorkflowCanvas'

const CHAT_MESSAGE_GAP = 12

function formatTokenCount(n: number | null | undefined): string {
  if (!n || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function renderMarkdownHtml(md: string): string {
  return renderSafeMarkdownHtml(md)
}

function estimateMessageCardHeight(msg: ChatMessage): number {
  if (msg.role === 'checkpoint') return 92
  const contentLines = Math.max(1, Math.ceil(msg.content.length / 72))
  const explicitLines = msg.content.split('\n').length
  const effectiveLines = Math.min(40, Math.max(contentLines, explicitLines))
  const toolExtra = msg.toolCalls && msg.toolCalls.length > 0 ? 40 : 0
  const thinkingExtra = msg.thinking ? 36 : 0
  const warnExtra = msg.warnings && msg.warnings.length > 0 ? 34 : 0
  return Math.max(76, 56 + effectiveLines * 20 + toolExtra + thinkingExtra + warnExtra)
}

const ToolCallItemView: React.FC<{ tc: ChatToolCallItem }> = memo(({ tc }) => {
  const [argsExpanded, setArgsExpanded] = useState(false)
  const [outputExpanded, setOutputExpanded] = useState(false)

  const argsView = useMemo(
    () =>
      tc.argsPreview
        ? formatCollapsibleOutput(tc.argsPreview, {
            maxChars: TOOL_ARGS_COLLAPSE_CHARS,
            maxLines: TOOL_ARGS_COLLAPSE_LINES
          })
        : null,
    [tc.argsPreview]
  )

  const outputView = useMemo(
    () =>
      tc.outputPreview
        ? formatCollapsibleOutput(tc.outputPreview, {
            maxChars: TOOL_OUTPUT_COLLAPSE_CHARS,
            maxLines: TOOL_OUTPUT_COLLAPSE_LINES
          })
        : null,
    [tc.outputPreview]
  )

  return (
    <div className="tool-call-row">
      <div className="tool-call-header">
        <span className="badge">{tc.status}</span>
        <strong>{tc.name}</strong>
        {argsView && (
          <span className="tool-call-args">
            {argsExpanded || !argsView.isTruncated ? argsView.fullText : `${argsView.preview}…`}
          </span>
        )}
        {argsView?.isTruncated && (
          <button
            type="button"
            className="ghost tool-call-toggle"
            onClick={() => setArgsExpanded((v) => !v)}
          >
            {argsExpanded ? '收起参数' : `展开参数 (+${argsView.omittedChars} 字符)`}
          </button>
        )}
      </div>

      {outputView && (
        <div className="tool-call-output-wrap">
          <pre className="tool-call-output">
            {outputExpanded || !outputView.isTruncated
              ? outputView.fullText
              : `${outputView.preview}\n...`}
          </pre>
          {outputView.isTruncated && (
            <button
              type="button"
              className="ghost tool-call-toggle"
              onClick={() => setOutputExpanded((v) => !v)}
            >
              {outputExpanded
                ? '收起输出'
                : `展开完整输出 (共 ${outputView.originalLines} 行 / ${outputView.originalChars} 字符)`}
            </button>
          )}
        </div>
      )}
    </div>
  )
})

interface ChatMessageCardProps {
  msg: ChatMessage
  engine: EngineId
}

const ChatMessageCard: React.FC<ChatMessageCardProps> = memo(({ msg, engine }) => {
  const renderedHtml = useMemo(
    () =>
      renderMarkdownHtml(
        msg.role === 'checkpoint' && msg.checkpoint ? msg.checkpoint.summaryMarkdown : msg.content
      ),
    [msg.role, msg.checkpoint, msg.content]
  )

  if (msg.role === 'checkpoint' && msg.checkpoint) {
    return (
      <div className="msg-card checkpoint">
        <div className="msg-meta">
          <strong>Checkpoint {msg.checkpoint.checkpointId}</strong>
          <span>{msg.checkpoint.triggerReason}</span>
        </div>
        <details className="fold-box">
          <summary>查看已落盘 Checkpoint 摘要 ({msg.checkpoint.filePath})</summary>
          <div className="md-body" dangerouslySetInnerHTML={{ __html: renderedHtml }} />
        </details>
      </div>
    )
  }

  return (
    <div className={`msg-card ${msg.role}`}>
      <div className="msg-meta">
        <strong>
          {msg.role === 'user'
            ? '你'
            : msg.role === 'system'
              ? '系统 · 跨引擎交接'
              : engine.toUpperCase()}
        </strong>
        <span>{new Date(msg.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
      </div>

      {msg.warnings && msg.warnings.length > 0 && (
        <div
          style={{
            marginBottom: 8,
            padding: '6px 8px',
            borderRadius: 5,
            background: 'rgba(245, 158, 11, 0.12)',
            color: '#fcd34d',
            fontSize: 12
          }}
        >
          {msg.warnings.map((w, idx) => (
            <div key={idx}>⚠ {w}</div>
          ))}
        </div>
      )}

      {msg.thinking && (
        <details className="fold-box">
          <summary>思考过程</summary>
          <pre style={{ whiteSpace: 'pre-wrap', margin: '6px 0 0' }}>{msg.thinking}</pre>
        </details>
      )}

      {msg.toolCalls && msg.toolCalls.length > 0 && (
        <details className="fold-box">
          <summary>工具调用 ({msg.toolCalls.length})</summary>
          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {msg.toolCalls.map((tc) => (
              <ToolCallItemView key={tc.callId} tc={tc} />
            ))}
          </div>
        </details>
      )}

      {msg.attachments && msg.attachments.length > 0 && (
        <div style={{ display: 'flex', gap: 6, marginBottom: 6, flexWrap: 'wrap' }}>
          {msg.attachments.map((att) => (
            <span key={att.id} className="badge">
              📎 {att.fileName}
            </span>
          ))}
        </div>
      )}

      <div className="md-body" dangerouslySetInnerHTML={{ __html: renderedHtml }} />
    </div>
  )
})

export const ChatPane: React.FC = () => {
  const {
    projects,
    sessions,
    activeSessionId,
    selectedProjectId,
    selectSession,
    refreshWorkspace,
    updateSession,
    setUsageReportOpen
  } = useWorkspaceStore()
  const {
    messagesBySession,
    streamingBySession,
    usageSummaryBySession,
    liveUsageBySession,
    approvalsBySession,
    sendingBySession,
    resumingBySession,
    errorBySession,
    recoverableErrorBySession,
    loadSession,
    sendPrompt,
    setMode,
    respondApproval,
    abortTurn,
    resumeSession,
    triggerCompact
  } = useChatStore()
  const { openFilePreview, openDiffTab } = useWorkbenchStore()
  const { openMenu, launchExternalIde } = useContextMenuStore()
  const caps = useRemoteCapabilities()
  const {
    runsBySession,
    handoffsBySession,
    drawerHandoff,
    drawerLoading,
    drawerError,
    loadSessionWorkflows,
    abortWorkflow,
    openHandoffDrawer,
    closeHandoffDrawer
  } = useWorkflowStore()

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  )
  const activeProject = useMemo(
    () =>
      projects.find((p) => p.id === (activeSession?.projectId ?? selectedProjectId)) ?? null,
    [projects, activeSession, selectedProjectId]
  )

  const [promptText, setPromptText] = useState('')
  const [attachments, setAttachments] = useState<StagedAttachment[]>([])
  const [atQuery, setAtQuery] = useState<string | null>(null)
  const [atMatches, setAtMatches] = useState<FileSearchMatch[]>([])
  const [tagDraft, setTagDraft] = useState('')
  const [exportOpen, setExportOpen] = useState(false)
  const [exportOpts, setExportOpts] = useState({
    includeThinking: false,
    includeToolCalls: true,
    includeUsageHeader: true
  })
  const [exportNotice, setExportNotice] = useState<string | null>(null)
  const [resumeNotice, setResumeNotice] = useState<string | null>(null)
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const [switchModalOpen, setSwitchModalOpen] = useState(false)
  const [lineage, setLineage] = useState<SessionLineage | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)

  useEffect(() => {
    if (activeSessionId) {
      void loadSession(activeSessionId)
      void loadSessionWorkflows(activeSessionId)
      closeHandoffDrawer()
      setSwitchModalOpen(false)
      setAttachments([])
    }
  }, [activeSessionId, loadSession, loadSessionWorkflows, closeHandoffDrawer])

  useEffect(() => {
    if (!activeSessionId) {
      setLineage(null)
      return
    }
    let cancelled = false
    void transport
      .getSessionLineage(activeSessionId)
      .then((res) => {
        if (!cancelled) setLineage(res)
      })
      .catch(() => {
        if (!cancelled) setLineage(null)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, sessions])

  useEffect(() => {
    if (workflowOpen || (!drawerHandoff && !drawerLoading && !drawerError)) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeHandoffDrawer()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [workflowOpen, drawerHandoff, drawerLoading, drawerError, closeHandoffDrawer])

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  )
  const streaming = activeSessionId ? streamingBySession[activeSessionId] : undefined
  const usageSummary = activeSessionId ? usageSummaryBySession[activeSessionId] : undefined
  const liveUsage = activeSessionId ? liveUsageBySession[activeSessionId] : undefined
  const approvals = activeSessionId ? approvalsBySession[activeSessionId] ?? [] : []
  const isSending = activeSessionId ? Boolean(sendingBySession[activeSessionId]) : false
  const isResuming = activeSessionId ? Boolean(resumingBySession[activeSessionId]) : false
  const sessionError = activeSessionId ? errorBySession[activeSessionId] : null
  const recoverableError = activeSessionId ? recoverableErrorBySession[activeSessionId] ?? null : null
  const canResumeSession = Boolean(
    activeSession && (recoverableError?.recoverable || activeSession.status === 'error')
  )
  const displayErrorText =
    sessionError ??
    recoverableError?.message ??
    (activeSession?.status === 'error'
      ? '底层 CLI 会话已处于错误/中断状态，可点击「恢复会话」重启进程并续接上下文。'
      : null)
  const errorKindLabel =
    recoverableError?.code === 'process-exited'
      ? 'CLI 进程异常退出'
      : recoverableError?.code === 'heartbeat-timeout'
        ? 'CLI 响应心跳超时'
        : '会话错误'
  const sessionRuns = activeSessionId ? runsBySession[activeSessionId] ?? [] : []
  const sessionHandoffs = activeSessionId ? handoffsBySession[activeSessionId] ?? [] : []
  const runningWorkflow = useMemo(
    () => sessionRuns.find((r) => r.status === 'running') ?? null,
    [sessionRuns]
  )
  const runningWorkflowSummary = useMemo(
    () => (runningWorkflow ? summarizeWorkflowRun(runningWorkflow) : null),
    [runningWorkflow]
  )

  const getMessageKey = useCallback((index: number) => messages[index]?.id ?? String(index), [messages])
  const estimateMessageHeight = useCallback(
    (index: number) => {
      const m = messages[index]
      return m ? estimateMessageCardHeight(m) : 96
    },
    [messages]
  )

  const {
    range: messageRange,
    onScroll: onVirtualScroll,
    measureElement: measureMessageEl,
    resetMeasurements: resetMessageMeasurements
  } = useVariableVirtualList({
    itemCount: messages.length,
    getItemKey: getMessageKey,
    estimateSize: estimateMessageHeight,
    overscan: 6,
    gap: CHAT_MESSAGE_GAP,
    scrollContainerRef: scrollRef
  })

  const visibleMessages = useMemo(
    () => messages.slice(messageRange.startIndex, messageRange.endIndex),
    [messages, messageRange.startIndex, messageRange.endIndex]
  )

  useEffect(() => {
    resetMessageMeasurements()
    isNearBottomRef.current = true
  }, [activeSessionId, resetMessageMeasurements])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || !isNearBottomRef.current) return
    el.scrollTop = el.scrollHeight
    onVirtualScroll()
  }, [activeSessionId, messages.length, streaming?.text.length, onVirtualScroll])

  // @file fuzzy path autocomplete
  useEffect(() => {
    if (!activeProject || atQuery === null) {
      setAtMatches([])
      return
    }
    let cancelled = false
    void transport.searchProjectFiles(activeProject.id, atQuery, 10).then((res) => {
      if (!cancelled) setAtMatches(res)
    })
    return () => {
      cancelled = true
    }
  }, [activeProject, atQuery])

  const contextUsed = liveUsage?.contextUsed ?? usageSummary?.latestContextUsed ?? null
  const contextWindow = liveUsage?.contextWindow ?? usageSummary?.latestContextWindow ?? null
  const contextRatio =
    contextUsed && contextWindow && contextWindow > 0 ? Math.min(1, contextUsed / contextWindow) : 0
  const contextBarClass =
    contextRatio >= 0.85 ? 'danger' : contextRatio >= 0.65 ? 'warn' : ''

  // Unified Markdown Link Interceptor (Invariant #7: UTF-8 decode + open in Right Workbench, NEVER external browser for workspace files)
  const handleMarkdownClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest('a')
    if (!target) return
    const href = target.getAttribute('href')
    if (!href) return
    e.preventDefault()

    if (!activeProject) return
    const resolved = await transport.resolveWorkspaceLink(activeProject.id, href)
    if (resolved.isWorkspaceFile && resolved.relPath) {
      await openFilePreview(activeProject.id, resolved.relPath, {
        startLine: resolved.startLine,
        endLine: resolved.endLine
      })
      return
    }
    if (resolved.externalUrl && /^https?:\/\//i.test(resolved.externalUrl)) {
      window.open(resolved.externalUrl, '_blank', 'noopener,noreferrer')
    }
  }

  const handleMarkdownContextMenu = async (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest('a')
    if (!target || !activeProject) return
    const href = target.getAttribute('href')
    if (!href) return

    const clientX = e.clientX
    const clientY = e.clientY
    e.preventDefault()

    const resolved = await transport.resolveWorkspaceLink(activeProject.id, href)
    if (!resolved.isWorkspaceFile || !resolved.relPath) {
      if (resolved.externalUrl && /^https?:\/\//i.test(resolved.externalUrl)) {
        const extUrl = resolved.externalUrl
        openMenu({
          x: clientX,
          y: clientY,
          title: extUrl,
          items: [
            {
              id: 'md-open-ext-url',
              label: '在外部浏览器打开链接',
              onSelect: () => {
                window.open(extUrl, '_blank', 'noopener,noreferrer')
              }
            },
            {
              id: 'md-copy-ext-url',
              label: '复制链接地址',
              onSelect: () => {
                void navigator.clipboard.writeText(extUrl)
              }
            }
          ]
        })
      }
      return
    }

    const relPath = resolved.relPath
    const line = resolved.startLine ?? 1
    const projectScopedSessionId =
      activeSession && activeSession.projectId === activeProject.id ? activeSession.id : null

    openMenu({
      x: clientX,
      y: clientY,
      title: `${relPath}:${line}`,
      items: [
        {
          id: 'md-open-external-ide',
          label: formatExternalIdeMenuLabel(relPath, line),
          hint: caps.canOpenExternalIde ? `L${line}` : '远端策略禁用',
          disabled: !caps.canOpenExternalIde,
          onSelect: () => {
            if (!caps.canOpenExternalIde) return
            void launchExternalIde({
              projectId: activeProject.id,
              relPath,
              line,
              column: 1
            })
          }
        },
        {
          id: 'md-open-preview',
          label: '在右侧工作台打开预览',
          onSelect: () => {
            void openFilePreview(activeProject.id, relPath, {
              startLine: resolved.startLine,
              endLine: resolved.endLine
            })
          }
        },
        {
          id: 'md-open-diff',
          label: '打开内联 Diff',
          onSelect: () => {
            void openDiffTab(activeProject.id, relPath, {
              sessionId: projectScopedSessionId,
              source: projectScopedSessionId ? 'session' : 'vcs'
            })
          }
        },
        {
          id: 'md-copy-path',
          label: '复制相对路径',
          dividerBefore: true,
          onSelect: () => {
            void navigator.clipboard.writeText(relPath)
          }
        }
      ]
    })
  }

  const handleInputChange = (value: string) => {
    setPromptText(value)
    const match = value.match(/(?:^|\s)@([^\s@]*)$/)
    setAtQuery(match ? match[1] : null)
  }

  const handleInsertAtFile = (relPath: string) => {
    setPromptText((prev) => prev.replace(/@([^\s@]*)$/, `@${relPath} `))
    setAtQuery(null)
    setAtMatches([])
  }

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!activeSession) return
    const items = [...e.clipboardData.items]
    const imageItem = items.find((item) => item.type.startsWith('image/'))
    if (!imageItem) return
    const file = imageItem.getAsFile()
    if (!file) return
    e.preventDefault()

    const reader = new FileReader()
    reader.onload = async () => {
      const dataUrl = String(reader.result ?? '')
      if (!dataUrl) return
      const staged = await transport.stageImageAttachment({
        sessionId: activeSession.id,
        fileName: file.name || `paste-${Date.now()}.png`,
        mimeType: file.type || 'image/png',
        base64Data: dataUrl
      })
      setAttachments((prev) => [...prev, staged])
    }
    reader.readAsDataURL(file)
  }

  const handleSend = async () => {
    if (!activeSession || !promptText.trim() || isSending || runningWorkflow) return
    const text = promptText.trim()
    const currentAttachments = [...attachments]
    setPromptText('')
    setAttachments([])
    setAtQuery(null)
    await sendPrompt({
      sessionId: activeSession.id,
      text,
      mode: activeSession.mode,
      model: activeSession.model,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined
    })
  }

  const handleModeChange = async (mode: UnifiedMode) => {
    if (!activeSession) return
    await setMode(activeSession.id, mode)
  }

  const handleResumeSession = async () => {
    if (!activeSession || isResuming || isSending || runningWorkflow) return
    const ok = await resumeSession(activeSession.id)
    if (ok) {
      setResumeNotice('已重启底层 CLI 并恢复会话连接，可继续发送指令。')
      setTimeout(() => setResumeNotice(null), 4000)
    }
  }

  const handleExport = async (saveToDisk: boolean) => {
    if (!activeSession) return
    const res = await transport.exportSessionMarkdown(activeSession.id, exportOpts, saveToDisk)
    if (!saveToDisk) {
      await navigator.clipboard.writeText(res.markdown)
      setExportNotice(`已复制干净 GFM Markdown 到剪贴板 (${res.fileName})`)
    } else if (res.savedPath) {
      setExportNotice(`已导出至 ${res.savedPath}`)
    }
    setTimeout(() => setExportNotice(null), 4000)
  }

  const handleEngineSwitched = async (
    result: SwitchSessionEngineResult,
    opts: { initialPrompt: string; autoSend: boolean }
  ) => {
    setSwitchModalOpen(false)
    await refreshWorkspace()
    await selectSession(result.newSession.id)
    if (opts.autoSend) {
      const promptToRun =
        opts.initialPrompt ||
        '请先阅读上述跨引擎交接上下文并核对当前工作区状态，然后继续推进原会话未完成的任务。'
      void sendPrompt({
        sessionId: result.newSession.id,
        text: promptToRun,
        mode: result.newSession.mode,
        model: result.newSession.model
      })
    } else if (opts.initialPrompt) {
      setPromptText(opts.initialPrompt)
    }
  }

  if (!activeSession) {
    return (
      <section className="panel" style={{ alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <div style={{ textAlign: 'center', maxWidth: 420, color: 'var(--text-1)' }}>
          <h3 style={{ margin: '0 0 8px', color: 'var(--text-0)' }}>未选择活跃会话</h3>
          <p style={{ margin: 0, lineHeight: 1.6 }}>
            你可以在左侧任意项目下点击 <strong>+</strong> 创建 <code>agy</code> 或{' '}
            <code>codex</code> 会话；即使不开启任何会话，右侧工作台（文件树、VCS、终端）也已独立可用。
          </p>
        </div>
      </section>
    )
  }

  return (
    <section className="panel">
      {/* Top Bar: Engine/Model + Live Context Bar + Cumulative Token & Export */}
      <div className="panel-header" style={{ flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span className={`badge ${activeSession.engine}`}>
            {activeSession.engine === 'agy' ? 'AGY ACP' : 'Codex App-Server'}
          </span>
          <strong className="ellipsis" style={{ maxWidth: 180 }} title={activeSession.title}>
            {activeSession.title}
          </strong>
          {activeSession.model && <span className="badge">{activeSession.model}</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div className="context-bar" title="实时上下文窗口占用">
            <span>
              Context {formatTokenCount(contextUsed)}/{formatTokenCount(contextWindow)}
            </span>
            <div className="context-track">
              <div
                className={`context-fill ${contextBarClass}`}
                style={{ width: `${Math.round(contextRatio * 100)}%` }}
              />
            </div>
            <span>{Math.round(contextRatio * 100)}%</span>
          </div>

          <button
            className="badge"
            style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
            title={`点击查看多维 Token 账本报表 | Input: ${usageSummary?.inputTokens ?? 0} | Output: ${usageSummary?.outputTokens ?? 0} | CacheRead: ${usageSummary?.cachedReadTokens ?? 0} | CacheWrite: ${usageSummary?.cachedWriteTokens ?? 0} | Reasoning: ${usageSummary?.reasoningTokens ?? 0}`}
            onClick={() => setUsageReportOpen(true)}
          >
            ↑{formatTokenCount(usageSummary?.inputTokens)} ↓
            {formatTokenCount(usageSummary?.outputTokens)} · 缓存{' '}
            {((usageSummary?.cacheHitRate ?? 0) * 100).toFixed(0)}%
          </button>

          <button
            title="在目标引擎下创建关联续接会话并生成交接包（原会话保持独立）"
            disabled={Boolean(runningWorkflow) || isSending}
            onClick={() => setSwitchModalOpen(true)}
          >
            ⇄ 切换引擎继续
          </button>
          <button
            title="手动生成 Checkpoint 并压缩上下文"
            disabled={Boolean(runningWorkflow) || isSending}
            onClick={() => void triggerCompact(activeSession.id)}
          >
            压缩
          </button>
          <button onClick={() => setExportOpen(!exportOpen)}>导出 MD</button>
        </div>
      </div>

      {/* Session Tags Bar + Export Popover */}
      <div
        style={{
          padding: '5px 12px',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          background: 'var(--bg-1)',
          flexWrap: 'wrap'
        }}
      >
        <span style={{ fontSize: 11, color: 'var(--text-2)' }}>标签：</span>
        {activeSession.tags.map((tag) => (
          <span key={tag} className="badge">
            #{tag}
            <button
              className="ghost"
              style={{ padding: '0 2px', fontSize: 10 }}
              onClick={() =>
                void updateSession(activeSession.id, {
                  tags: activeSession.tags.filter((t) => t !== tag)
                })
              }
            >
              ×
            </button>
          </span>
        ))}
        <input
          placeholder="+ 标签回车"
          value={tagDraft}
          onChange={(e) => setTagDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && tagDraft.trim()) {
              void updateSession(activeSession.id, {
                tags: [...activeSession.tags, tagDraft.trim()]
              })
              setTagDraft('')
            }
          }}
          style={{ width: 96, padding: '2px 6px', fontSize: 11 }}
        />

        {exportOpen && (
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            <label>
              <input
                type="checkbox"
                checked={exportOpts.includeUsageHeader}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeUsageHeader: e.target.checked }))
                }
              />
              Token头
            </label>
            <label>
              <input
                type="checkbox"
                checked={exportOpts.includeToolCalls}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeToolCalls: e.target.checked }))
                }
              />
              工具块
            </label>
            <label>
              <input
                type="checkbox"
                checked={exportOpts.includeThinking}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeThinking: e.target.checked }))
                }
              />
              思考
            </label>
            <button onClick={() => void handleExport(false)}>复制</button>
            <button
              className="primary"
              disabled={!caps.canSaveExportToHostDisk}
              title={
                caps.canSaveExportToHostDisk
                  ? '保存到本地磁盘'
                  : caps.saveExportToHostDiskReason ?? undefined
              }
              onClick={() => void handleExport(true)}
            >
              保存 .md
            </button>
          </div>
        )}
      </div>

      {/* Session Lineage Bar (Parent <-> Child Bidirectional Jump + Handoff Preview) */}
      {lineage && (lineage.parent || lineage.children.length > 0 || lineage.handoffFileName) && (
        <div className="lineage-bar">
          {lineage.parent && (
            <button
              className="lineage-chip"
              title={`跳回源会话：${lineage.parent.title}`}
              onClick={() => void selectSession(lineage.parent!.id)}
            >
              <span>↳ 续接自</span>
              <span className={`badge ${lineage.parent.engine}`}>
                {lineage.parent.engine === 'agy' ? 'AGY' : 'CDX'}
              </span>
              <span className="ellipsis" style={{ maxWidth: 180 }}>
                {lineage.parent.title}
              </span>
            </button>
          )}

          {lineage.handoffFileName && (
            <button
              className="lineage-chip"
              title={`查看跨引擎交接包：${lineage.handoffFileName}`}
              onClick={() => void openHandoffDrawer(activeSession.id, lineage.handoffFileName!)}
            >
              <span>📄 查看交接包</span>
            </button>
          )}

          {lineage.handoffFileName && !messages.some((m) => m.role === 'user') && (
            <span className="badge" style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#93c5fd' }}>
              首轮发送自动注入交接上下文
            </span>
          )}

          {lineage.children.length > 0 && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, color: 'var(--text-2)' }}>↪ 已切引擎续接：</span>
              {lineage.children.map((child) => (
                <button
                  key={child.id}
                  className="lineage-chip"
                  title={`跳转到续接会话：${child.title}`}
                  onClick={() => void selectSession(child.id)}
                >
                  <span className={`badge ${child.engine}`}>
                    {child.engine === 'agy' ? 'AGY' : 'CDX'}
                  </span>
                  <span className="ellipsis" style={{ maxWidth: 160 }}>
                    {child.title}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {(exportNotice || resumeNotice) && (
        <div
          style={{
            padding: '6px 12px',
            background: 'rgba(34, 197, 94, 0.14)',
            color: '#86efac',
            fontSize: 12
          }}
        >
          {resumeNotice ?? exportNotice}
        </div>
      )}

      {/* Pending Approvals Banner */}
      {approvals.length > 0 && (
        <div
          style={{
            padding: 10,
            background: 'rgba(245, 158, 11, 0.14)',
            borderBottom: '1px solid rgba(245, 158, 11, 0.45)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8
          }}
        >
          {approvals.map((req) => (
            <div
              key={req.requestId}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
            >
              <div>
                <strong style={{ color: '#fcd34d' }}>
                  [待审批 · {req.kind === 'file' ? '文件修改' : req.kind === 'command' ? '命令执行' : '操作'}]
                </strong>{' '}
                <span>{req.summary}</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button
                  className="danger"
                  onClick={() => void respondApproval(activeSession.id, req.requestId, 'deny')}
                >
                  拒绝
                </button>
                <button
                  className="primary"
                  onClick={() => void respondApproval(activeSession.id, req.requestId, 'allow')}
                >
                  允许
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Compact Running Workflow Banner when Canvas is collapsed */}
      {!workflowOpen && runningWorkflow && runningWorkflowSummary && (
        <div className="wf-mini-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className="status-dot running" />
            <strong className="ellipsis">编排运行中：{runningWorkflow.templateName}</strong>
            <span className="badge">
              {runningWorkflowSummary.completedSteps}/{runningWorkflowSummary.totalSteps} 步
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button onClick={() => setWorkflowOpen(true)}>展开画布</button>
            <button
              className="danger"
              onClick={() => void abortWorkflow(activeSession.id, runningWorkflow.runId)}
            >
              中止
            </button>
          </div>
        </div>
      )}

      {/* Cross-Agent Workflow Orchestration Canvas & Handoff Drawer */}
      {workflowOpen && (
        <WorkflowCanvas
          sessionId={activeSession.id}
          isChatSending={isSending}
          draftPrompt={promptText}
          onMarkdownLinkClick={handleMarkdownClick}
          onMarkdownContextMenu={handleMarkdownContextMenu}
          onClose={() => setWorkflowOpen(false)}
        />
      )}

      {/* Virtualized Messages Stream */}
      <div
        className="scroll-area chat-messages"
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current
          if (el) {
            isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80
          }
          onVirtualScroll()
        }}
        onClick={handleMarkdownClick}
        onContextMenu={(e) => void handleMarkdownContextMenu(e)}
      >
        {messageRange.paddingTop > 0 && (
          <div style={{ height: messageRange.paddingTop, flexShrink: 0 }} aria-hidden="true" />
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: CHAT_MESSAGE_GAP }}>
          {visibleMessages.map((msg) => (
            <div key={msg.id} ref={measureMessageEl(msg.id)}>
              <ChatMessageCard msg={msg} engine={activeSession.engine} />
            </div>
          ))}
        </div>
        {messageRange.paddingBottom > 0 && (
          <div style={{ height: messageRange.paddingBottom, flexShrink: 0 }} aria-hidden="true" />
        )}

        {/* Live Streaming Turn Card */}
        {streaming && (
          <div className="msg-card assistant" style={{ borderColor: 'var(--accent)' }}>
            <div className="msg-meta">
              <strong>{activeSession.engine.toUpperCase()} · 输出中...</strong>
            </div>
            {streaming.warnings.length > 0 && (
              <div style={{ color: '#fcd34d', fontSize: 12, marginBottom: 6 }}>
                {streaming.warnings.map((w, i) => (
                  <div key={i}>⚠ {w}</div>
                ))}
              </div>
            )}
            {streaming.thinking && (
              <details className="fold-box" open>
                <summary>思考中...</summary>
                <pre style={{ whiteSpace: 'pre-wrap', margin: '6px 0 0' }}>{streaming.thinking}</pre>
              </details>
            )}
            {streaming.toolCalls.length > 0 && (
              <details className="fold-box" open>
                <summary>工具执行 ({streaming.toolCalls.length})</summary>
                <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {streaming.toolCalls.map((tc) => (
                    <ToolCallItemView key={tc.callId} tc={tc} />
                  ))}
                </div>
              </details>
            )}
            <div
              className="md-body"
              dangerouslySetInnerHTML={{
                __html: renderMarkdownHtml(streaming.text || '_正在等待模型响应..._')
              }}
            />
          </div>
        )}

        {displayErrorText && (
          <div
            style={{
              padding: 10,
              borderRadius: 6,
              background: 'rgba(239, 68, 68, 0.14)',
              border: '1px solid rgba(239, 68, 68, 0.45)',
              color: '#fca5a5',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap'
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span
                  className="badge"
                  style={{ background: 'rgba(239, 68, 68, 0.25)', color: '#fecaca' }}
                >
                  {errorKindLabel}
                </span>
                {canResumeSession && (
                  <span style={{ fontSize: 11, color: '#fecaca', opacity: 0.85 }}>
                    可保留历史上下文一键续接
                  </span>
                )}
              </div>
              <div style={{ wordBreak: 'break-word' }}>{displayErrorText}</div>
            </div>

            {canResumeSession && (
              <button
                type="button"
                className="primary"
                disabled={isResuming || isSending || Boolean(runningWorkflow)}
                title="重启底层 CLI 进程并按原 externalSessionId 续接当前会话"
                onClick={() => void handleResumeSession()}
                style={{ flexShrink: 0 }}
              >
                {isResuming ? '恢复中...' : '恢复会话 (Resume)'}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Bottom Composer with Persistent 3-Mode Lock, @file Autocomplete & Paste Image */}
      <div
        style={{
          padding: 10,
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-0)',
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          gap: 8
        }}
      >
        {atQuery !== null && atMatches.length > 0 && (
          <div
            style={{
              position: 'absolute',
              bottom: '100%',
              left: 10,
              right: 10,
              maxHeight: 180,
              overflowY: 'auto',
              background: 'var(--bg-2)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              boxShadow: '0 -8px 24px rgba(0,0,0,0.4)',
              zIndex: 50
            }}
          >
            {atMatches.map((m) => (
              <div
                key={m.relPath}
                className="tree-row"
                onClick={() => handleInsertAtFile(m.relPath)}
              >
                <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{m.relPath}</span>
              </div>
            ))}
          </div>
        )}

        {attachments.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {attachments.map((a) => (
              <span key={a.id} className="badge">
                🖼 {a.fileName}
                <button
                  className="ghost"
                  style={{ padding: '0 2px' }}
                  onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          rows={3}
          placeholder="输入指令... 支持 @文件 补全、粘贴图片（自动暂存私有 tmp/）、Ctrl+Enter 发送"
          value={promptText}
          onChange={(e) => handleInputChange(e.target.value)}
          onPaste={(e) => void handlePaste(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              void handleSend()
            }
          }}
          style={{ width: '100%', resize: 'vertical' }}
        />

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {/* Persistent 3-Mode Lock (Pain point #11) */}
            <div className="mode-lock" title="三档权限模式锁（实时同步到底层 CLI）">
              <button
                className={activeSession.mode === 'read-only' ? 'active readonly' : ''}
                onClick={() => void handleModeChange('read-only')}
              >
                🔒 只读
              </button>
              <button
                className={activeSession.mode === 'approve-edits' ? 'active' : ''}
                onClick={() => void handleModeChange('approve-edits')}
              >
                ✋ 审批
              </button>
              <button
                className={activeSession.mode === 'auto' ? 'active auto' : ''}
                disabled={!caps.canUseAutoMode}
                title={caps.canUseAutoMode ? '自动执行模式' : caps.autoModeReason ?? undefined}
                onClick={() => void handleModeChange('auto')}
              >
                ⚡ 自动
              </button>
            </div>

            {/* Workflow Template Picker & Canvas Toggle */}
            <button
              className={workflowOpen ? 'primary' : ''}
              title="展开/收起跨 Agent 编排模板画布与交接文档"
              onClick={() => setWorkflowOpen((open) => !open)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              {runningWorkflow && <span className="status-dot running" />}
              <span>编排模板 {workflowOpen ? '▴' : '▾'}</span>
              {(sessionRuns.length > 0 || sessionHandoffs.length > 0) && (
                <span className="badge">
                  {sessionRuns.length > 0 ? `${sessionRuns.length}次` : `${sessionHandoffs.length}文档`}
                </span>
              )}
            </button>
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            {isSending ? (
              <button className="danger" onClick={() => void abortTurn(activeSession.id)}>
                停止
              </button>
            ) : (
              <button
                className="primary"
                disabled={!promptText.trim() || Boolean(runningWorkflow)}
                title={runningWorkflow ? '当前会话正在执行跨 Agent 编排，完成后方可发送对话指令' : undefined}
                onClick={() => void handleSend()}
              >
                {runningWorkflow ? '编排运行中...' : '发送 (Ctrl+Enter)'}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Standalone Handoff Preview Drawer when WorkflowCanvas is collapsed */}
      {!workflowOpen && (drawerHandoff || drawerLoading || drawerError) && (
        <div className="wf-drawer-backdrop" onClick={() => closeHandoffDrawer()}>
          <div className="wf-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="panel-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <strong className="ellipsis">
                  {drawerHandoff ? drawerHandoff.fileName : '加载交接包...'}
                </strong>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                {drawerHandoff && (
                  <button
                    onClick={() => {
                      void navigator.clipboard.writeText(drawerHandoff.content)
                    }}
                  >
                    复制原文
                  </button>
                )}
                <button onClick={() => closeHandoffDrawer()}>关闭</button>
              </div>
            </div>
            <div
              className="scroll-area"
              style={{ padding: 14 }}
              onClick={handleMarkdownClick}
              onContextMenu={(e) => void handleMarkdownContextMenu(e)}
            >
              {drawerLoading && <div style={{ color: 'var(--text-2)' }}>正在读取交接包...</div>}
              {drawerError && <div className="wf-error-banner">{drawerError}</div>}
              {drawerHandoff && (
                <>
                  <div
                    style={{
                      fontSize: 11,
                      color: 'var(--text-2)',
                      fontFamily: 'var(--mono)',
                      marginBottom: 10,
                      wordBreak: 'break-all'
                    }}
                  >
                    {drawerHandoff.filePath}
                  </div>
                  <div
                    className="md-body"
                    dangerouslySetInnerHTML={{
                      __html: renderMarkdownHtml(drawerHandoff.content)
                    }}
                  />
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Bidirectional Engine Switch Modal (P2.2) */}
      <SwitchEngineModal
        open={switchModalOpen}
        session={activeSession}
        onClose={() => setSwitchModalOpen(false)}
        onSwitched={handleEngineSwitched}
        onMarkdownLinkClick={handleMarkdownClick}
        onMarkdownContextMenu={handleMarkdownContextMenu}
      />
    </section>
  )
}
