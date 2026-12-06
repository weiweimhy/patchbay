import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeftRight,
  ArrowUp,
  AtSign,
  BarChart3,
  CornerDownLeft,
  Download,
  FileCode2,
  GitFork,
  Hand,
  ImagePlus,
  Minimize2,
  Plus,
  Shield,
  SlidersHorizontal,
  Square,
  Upload,
  X,
  Zap
} from 'lucide-react'
import type { ModelOption, UnifiedMode } from '@shared/events'
import type {
  AutoCompactConfig,
  FileSearchMatch,
  Session,
  SessionUsageSummary,
  StagedAttachment
} from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'

const SEND_KEY_PREF_STORAGE = 'patchbay.composer.sendOnEnter'

export interface SlashCommandItem {
  id: string
  command: string
  label: string
  description: string
  keywords: string[]
  disabled?: boolean
}

interface ActiveToken {
  kind: '@' | '/'
  start: number
  end: number
  query: string
}

function detectActiveToken(text: string, caret: number): ActiveToken | null {
  const before = text.slice(0, caret)
  // Check @file token immediately before caret
  const atMatch = before.match(/(?:^|\s)@([^\s@]*)$/)
  if (atMatch) {
    const query = atMatch[1] ?? ''
    const start = caret - query.length - 1
    return { kind: '@', start, end: caret, query }
  }
  // Check /slash command token at start of line or after whitespace
  const slashMatch = before.match(/(?:^|\s)\/([^\s/]*)$/)
  if (slashMatch) {
    const query = slashMatch[1] ?? ''
    const start = caret - query.length - 1
    // Only trigger slash menu when input has no preceding non-whitespace text before this token
    if (text.slice(0, start).trim().length === 0) {
      return { kind: '/', start, end: caret, query }
    }
  }
  return null
}

function extractReferencedFiles(text: string): string[] {
  const matches = text.matchAll(/(?:^|\s)@([^\s@]+(?:\.[a-zA-Z0-9_-]+|\/[^\s@]+))/g)
  const seen = new Set<string>()
  for (const m of matches) {
    const raw = m[1]?.replace(/[),.;:!?]+$/, '')
    if (raw) seen.add(raw)
  }
  return [...seen].slice(0, 8)
}

function splitRelPath(relPath: string): { fileName: string; dir: string } {
  const normalized = relPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return { fileName: normalized, dir: '' }
  return { fileName: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}

function readSendOnEnterPref(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = window.localStorage.getItem(SEND_KEY_PREF_STORAGE)
    if (raw === null) return true
    return raw === '1'
  } catch {
    return true
  }
}

function formatTokenCompact(n: number | null | undefined): string {
  if (!n || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

function formatTokenExact(n: number | null | undefined): string {
  if (!n || n <= 0) return '0'
  return Math.round(n).toLocaleString('en-US')
}

function resolveEffectiveAutoCompact(
  policy: AutoCompactConfig | null | undefined,
  engine: Session['engine'],
  model: string | null
): { enabled: boolean; maxTokens: number | null; contextRatio: number | null } {
  if (!policy) {
    return { enabled: false, maxTokens: null, contextRatio: null }
  }
  const byEngine = policy.overrides?.[engine]
  const byModel = model ? policy.overrides?.[model] : undefined
  return {
    enabled: policy.enabled,
    maxTokens: byModel?.maxTokens ?? byEngine?.maxTokens ?? policy.maxTokens ?? null,
    contextRatio: byModel?.contextRatio ?? byEngine?.contextRatio ?? policy.contextRatio ?? null
  }
}

export interface SessionContextMetrics {
  contextUsed: number | null
  contextWindow: number | null
  usageSummary?: SessionUsageSummary
  autoCompact?: AutoCompactConfig | null
}

export interface PromptComposerProps {
  session: Session
  projectId: string | null
  value: string
  onChange: (next: string) => void
  attachments: StagedAttachment[]
  previewUrls: Record<string, string>
  onStageFiles: (files: File[]) => void
  onRemoveAttachment: (id: string) => void
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  history: string[]
  models: ModelOption[]
  sessionContext?: SessionContextMetrics
  isSending: boolean
  isWorkflowRunning: boolean
  workflowOpen: boolean
  workflowBadgeCount: number
  canUseAutoMode: boolean
  autoModeReason: string | null
  onSend: () => void | Promise<void>
  onAbort: () => void | Promise<void>
  onModeChange: (mode: UnifiedMode) => void | Promise<void>
  onModelChange: (model: string | null) => void | Promise<void>
  onToggleWorkflow: () => void
  onCompactContext?: () => void | Promise<void>
  onOpenSwitchEngine?: () => void
  onOpenContextSettings?: () => void
  onOpenGlobalUsage?: () => void
  onOpenFilePreview?: (relPath: string) => void
  onSlashCommand: (commandId: string) => void
  focusSignal?: number
}

export const PromptComposer: React.FC<PromptComposerProps> = ({
  session,
  projectId,
  value,
  onChange,
  attachments,
  previewUrls,
  onStageFiles,
  onRemoveAttachment,
  onPaste,
  history,
  models,
  sessionContext,
  isSending,
  isWorkflowRunning,
  workflowOpen,
  workflowBadgeCount,
  canUseAutoMode,
  autoModeReason,
  onSend,
  onAbort,
  onModeChange,
  onModelChange,
  onToggleWorkflow,
  onCompactContext,
  onOpenSwitchEngine,
  onOpenContextSettings,
  onOpenGlobalUsage,
  onOpenFilePreview,
  onSlashCommand,
  focusSignal
}) => {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composingRef = useRef(false)
  const historyIdxRef = useRef<number>(-1)
  const savedDraftBeforeHistoryRef = useRef<string>('')

  const [sendOnEnter, setSendOnEnter] = useState<boolean>(readSendOnEnterPref)
  const [activeToken, setActiveToken] = useState<ActiveToken | null>(null)
  const [atMatches, setAtMatches] = useState<FileSearchMatch[]>([])
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [isDragging, setIsDragging] = useState(false)
  const [customModelMode, setCustomModelMode] = useState(false)
  const [customModelInput, setCustomModelInput] = useState(session.model ?? '')
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false)

  // Auto-resize textarea smoothly (Cursor / Codex / Antigravity feel)
  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(240, Math.max(46, el.scrollHeight))
    el.style.height = `${nextHeight}px`
  }, [])

  useEffect(() => {
    syncTextareaHeight()
  }, [value, syncTextareaHeight])

  // Auto-focus composer on session switch or external focus signal
  useEffect(() => {
    historyIdxRef.current = -1
    setActiveToken(null)
    setCustomModelMode(false)
    setCustomModelInput(session.model ?? '')
    setContextPopoverOpen(false)
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      syncTextareaHeight()
    })
    return () => window.cancelAnimationFrame(raf)
  }, [session.id, focusSignal, syncTextareaHeight])

  // Close session context popover on outside click, Escape, or @ / popup activation
  useEffect(() => {
    if (activeToken && contextPopoverOpen) {
      setContextPopoverOpen(false)
    }
  }, [activeToken, contextPopoverOpen])

  useEffect(() => {
    if (!contextPopoverOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (shellRef.current && shellRef.current.contains(e.target as Node)) return
      setContextPopoverOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextPopoverOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [contextPopoverOpen])

  const slashCommands = useMemo<SlashCommandItem[]>(
    () => [
      {
        id: 'compact',
        command: '/compact',
        label: '压缩上下文',
        description: '生成 Checkpoint 摘要并释放上下文窗口',
        keywords: ['compact', 'yasuo', '压缩', 'checkpoint'],
        disabled: isSending || isWorkflowRunning
      },
      {
        id: 'switch',
        command: '/switch',
        label: '切换引擎续接',
        description: `从 ${session.engine.toUpperCase()} 生成交接包并切换到另一引擎`,
        keywords: ['switch', 'engine', '切换', '引擎', 'agy', 'codex'],
        disabled: isSending || isWorkflowRunning
      },
      {
        id: 'workflow',
        command: '/workflow',
        label: workflowOpen ? '收起编排画布' : '展开跨 Agent 编排',
        description: '运行或查看多 Agent 声明式编排模板',
        keywords: ['workflow', '编排', '模板', 'pipeline']
      },
      {
        id: 'export',
        command: '/export',
        label: '导出 Markdown',
        description: '导出干净 GFM 对话记录到剪贴板或本地文件',
        keywords: ['export', 'markdown', 'md', '导出']
      },
      {
        id: 'readonly',
        command: '/readonly',
        label: '切换至只读模式',
        description: '锁定底层的只读权限，禁止写入或执行修改',
        keywords: ['readonly', 'ro', '只读', 'plan']
      },
      {
        id: 'approve',
        command: '/approve',
        label: '切换至审批模式',
        description: '写文件或执行命令前弹窗人工确认',
        keywords: ['approve', '审批', 'confirm']
      },
      {
        id: 'auto',
        command: '/auto',
        label: '切换至自动模式',
        description: canUseAutoMode ? '允许自动执行修改与命令' : autoModeReason ?? '远端策略已禁用',
        keywords: ['auto', '自动', 'yolo'],
        disabled: !canUseAutoMode
      },
      {
        id: 'usage',
        command: '/usage',
        label: '查看 Token 账本报表',
        description: '打开多维 Token 统计、缓存命中率与配额面板',
        keywords: ['usage', 'token', '账本', '报表', 'quota']
      },
      {
        id: 'new',
        command: '/new',
        label: '新建同项目会话',
        description: `在当前项目下快速创建新的 ${session.engine.toUpperCase()} 会话`,
        keywords: ['new', '新建', 'session', '对话']
      }
    ],
    [session.engine, isSending, isWorkflowRunning, workflowOpen, canUseAutoMode, autoModeReason]
  )

  const filteredSlashCommands = useMemo(() => {
    if (activeToken?.kind !== '/') return []
    const q = activeToken.query.trim().toLowerCase()
    if (!q) return slashCommands
    return slashCommands.filter(
      (cmd) =>
        cmd.command.toLowerCase().includes(q) ||
        cmd.label.toLowerCase().includes(q) ||
        cmd.keywords.some((k) => k.toLowerCase().includes(q))
    )
  }, [activeToken, slashCommands])

  // Debounced @file fuzzy search
  useEffect(() => {
    if (!projectId || activeToken?.kind !== '@') {
      setAtMatches([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void transport
        .searchProjectFiles(projectId, activeToken.query, 12)
        .then((res) => {
          if (!cancelled) {
            setAtMatches(res)
            setSelectedIndex(0)
          }
        })
        .catch(() => {
          if (!cancelled) setAtMatches([])
        })
    }, 65)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, activeToken])

  useEffect(() => {
    setSelectedIndex(0)
  }, [activeToken?.kind, activeToken?.query])

  const popupItemsCount =
    activeToken?.kind === '@'
      ? atMatches.length
      : activeToken?.kind === '/'
        ? filteredSlashCommands.length
        : 0

  const referencedFiles = useMemo(() => extractReferencedFiles(value), [value])

  const updateCaretToken = (nextText: string, caretPos: number) => {
    setActiveToken(detectActiveToken(nextText, caretPos))
  }

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value
    historyIdxRef.current = -1
    onChange(next)
    updateCaretToken(next, e.target.selectionStart ?? next.length)
  }

  const applyAtSelection = (relPath: string) => {
    if (!activeToken || activeToken.kind !== '@') return
    const insertion = `@${relPath} `
    const next = value.slice(0, activeToken.start) + insertion + value.slice(activeToken.end)
    const nextCaret = activeToken.start + insertion.length
    onChange(next)
    setActiveToken(null)
    setAtMatches([])
    window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextCaret, nextCaret)
    })
  }

  const applySlashSelection = (cmd: SlashCommandItem) => {
    if (cmd.disabled) return
    onChange('')
    setActiveToken(null)
    onSlashCommand(cmd.id)
    window.requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const insertAtTrigger = () => {
    const el = textareaRef.current
    const caret = el?.selectionStart ?? value.length
    const needsSpace = caret > 0 && !/\s/.test(value[caret - 1] ?? '')
    const snippet = needsSpace ? ' @' : '@'
    const next = value.slice(0, caret) + snippet + value.slice(caret)
    const nextCaret = caret + snippet.length
    onChange(next)
    setActiveToken({ kind: '@', start: nextCaret - 1, end: nextCaret, query: '' })
    window.requestAnimationFrame(() => {
      if (!el) return
      el.focus()
      el.setSelectionRange(nextCaret, nextCaret)
    })
  }

  const toggleSendOnEnter = () => {
    setSendOnEnter((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(SEND_KEY_PREF_STORAGE, next ? '1' : '0')
      } catch {
        // ignore storage errors
      }
      return next
    })
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Strictly guard CJK IME composition (never trigger send/select while choosing IME candidates!)
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }

    // 1. Floating @file or /command menu keyboard navigation
    if (activeToken && popupItemsCount > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedIndex((i) => (i + 1) % popupItemsCount)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedIndex((i) => (i - 1 + popupItemsCount) % popupItemsCount)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        if (activeToken.kind === '@') {
          const match = atMatches[selectedIndex]
          if (match) applyAtSelection(match.relPath)
        } else {
          const cmd = filteredSlashCommands[selectedIndex]
          if (cmd) applySlashSelection(cmd)
        }
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setActiveToken(null)
        return
      }
    } else if (activeToken && e.key === 'Escape') {
      e.preventDefault()
      setActiveToken(null)
      return
    }

    // 2. Prompt history navigation with ArrowUp / ArrowDown when empty or browsing history
    const el = textareaRef.current
    const caret = el?.selectionStart ?? 0
    const selectionEnd = el?.selectionEnd ?? 0
    if (
      e.key === 'ArrowUp' &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      history.length > 0 &&
      caret === 0 &&
      selectionEnd === 0 &&
      (value.length === 0 || historyIdxRef.current >= 0)
    ) {
      e.preventDefault()
      if (historyIdxRef.current < 0) {
        savedDraftBeforeHistoryRef.current = value
        historyIdxRef.current = history.length - 1
      } else if (historyIdxRef.current > 0) {
        historyIdxRef.current -= 1
      }
      const recalled = history[historyIdxRef.current] ?? ''
      onChange(recalled)
      window.requestAnimationFrame(() => {
        el?.setSelectionRange(recalled.length, recalled.length)
      })
      return
    }

    if (
      e.key === 'ArrowDown' &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      historyIdxRef.current >= 0 &&
      caret === value.length
    ) {
      e.preventDefault()
      if (historyIdxRef.current < history.length - 1) {
        historyIdxRef.current += 1
        const recalled = history[historyIdxRef.current] ?? ''
        onChange(recalled)
      } else {
        historyIdxRef.current = -1
        onChange(savedDraftBeforeHistoryRef.current)
      }
      return
    }

    // 3. Send shortcut (Enter sends by default; Shift+Enter newline; Ctrl/Cmd+Enter always sends)
    if (e.key === 'Enter') {
      const hasModifier = e.ctrlKey || e.metaKey
      if (hasModifier || (sendOnEnter && !e.shiftKey && !e.altKey)) {
        e.preventDefault()
        if (!isSending && !isWorkflowRunning && value.trim()) {
          void onSend()
        }
      }
    }
  }

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if ([...e.dataTransfer.items].some((item) => item.kind === 'file')) {
      e.preventDefault()
      if (!isDragging) setIsDragging(true)
    }
  }

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDragging(false)
    }
  }

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setIsDragging(false)
    const dropped = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'))
    if (dropped.length > 0) {
      onStageFiles(dropped)
    }
  }

  const renderSlashIcon = (id: string) => {
    switch (id) {
      case 'compact':
        return <Minimize2 size={13} />
      case 'switch':
        return <ArrowLeftRight size={13} />
      case 'workflow':
        return <GitFork size={13} />
      case 'export':
        return <Download size={13} />
      case 'readonly':
        return <Shield size={13} />
      case 'approve':
        return <Hand size={13} />
      case 'auto':
        return <Zap size={13} />
      case 'usage':
        return <BarChart3 size={13} />
      default:
        return <Plus size={13} />
    }
  }

  const canSend = Boolean(value.trim()) && !isSending && !isWorkflowRunning

  // Session-level Context Window & Token Usage derived metrics
  const ctxUsed = sessionContext?.contextUsed ?? null
  const ctxWindow = sessionContext?.contextWindow ?? null
  const usage = sessionContext?.usageSummary
  const effectiveCompact = useMemo(
    () => resolveEffectiveAutoCompact(sessionContext?.autoCompact, session.engine, session.model),
    [sessionContext?.autoCompact, session.engine, session.model]
  )
  const hasKnownWindow = Boolean(ctxWindow && ctxWindow > 0)
  const contextRatio =
    hasKnownWindow && ctxUsed !== null && ctxWindow ? Math.min(1, Math.max(0, ctxUsed / ctxWindow)) : 0
  const contextPct = Math.round(contextRatio * 100)
  const contextRemaining =
    hasKnownWindow && ctxWindow !== null && ctxUsed !== null ? Math.max(0, ctxWindow - ctxUsed) : null

  // Effective threshold marker on the context bar (minimum of ratio threshold and maxTokens/window)
  const compactThresholdRatio = useMemo(() => {
    if (!effectiveCompact.enabled) return null
    const candidates: number[] = []
    if (effectiveCompact.contextRatio && effectiveCompact.contextRatio > 0) {
      candidates.push(Math.min(1, effectiveCompact.contextRatio))
    }
    if (effectiveCompact.maxTokens && ctxWindow && ctxWindow > 0) {
      candidates.push(Math.min(1, effectiveCompact.maxTokens / ctxWindow))
    }
    return candidates.length > 0 ? Math.min(...candidates) : null
  }, [effectiveCompact, ctxWindow])

  const hitCompactWarn =
    (compactThresholdRatio !== null && contextRatio >= Math.max(0.55, compactThresholdRatio - 0.1)) ||
    (effectiveCompact.enabled &&
      effectiveCompact.maxTokens !== null &&
      ctxUsed !== null &&
      ctxUsed >= effectiveCompact.maxTokens * 0.85)

  const contextSeverity: 'normal' | 'warn' | 'danger' =
    contextRatio >= 0.85 ||
    (effectiveCompact.enabled &&
      effectiveCompact.maxTokens !== null &&
      ctxUsed !== null &&
      ctxUsed >= effectiveCompact.maxTokens)
      ? 'danger'
      : contextRatio >= 0.65 || hitCompactWarn
        ? 'warn'
        : 'normal'

  const ringRadius = 6
  const ringCircumference = 2 * Math.PI * ringRadius
  const ringOffset = ringCircumference * (1 - contextRatio)

  const contextPillLabel = hasKnownWindow
    ? `${formatTokenCompact(ctxUsed)}/${formatTokenCompact(ctxWindow)}`
    : ctxUsed && ctxUsed > 0
      ? formatTokenCompact(ctxUsed)
      : '上下文'

  const contextTooltip = hasKnownWindow
    ? `当前会话上下文：${formatTokenExact(ctxUsed)} / ${formatTokenExact(ctxWindow)} (${contextPct}%) · 累计 ↑${formatTokenCompact(usage?.inputTokens)} ↓${formatTokenCompact(usage?.outputTokens)} · 缓存命中 ${((usage?.cacheHitRate ?? 0) * 100).toFixed(0)}%（点击展开详情与快捷压缩）`
    : `当前会话上下文占用与累计用量（累计 ↑${formatTokenCompact(usage?.inputTokens)} ↓${formatTokenCompact(usage?.outputTokens)}，点击展开详情）`

  return (
    <div className="composer-dock">
      <div className="composer-shell" ref={shellRef}>
        {/* Session Context & Usage Popover anchored above Composer */}
        {contextPopoverOpen && (
          <div className="composer-context-popover" role="dialog" aria-label="当前会话上下文与用量">
            <div className="ctx-pop-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <strong>当前会话上下文与用量</strong>
                <span className="badge" style={{ fontSize: 10 }}>
                  {usage?.turnCount ?? 0} 轮
                </span>
              </div>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="关闭"
                onClick={() => setContextPopoverOpen(false)}
              >
                <X size={13} />
              </button>
            </div>

            <div className="ctx-pop-section">
              <div className="ctx-pop-limit-row">
                <span className="ctx-pop-label">上下文窗口限制</span>
                <span className={`ctx-pop-value ${contextSeverity}`}>
                  {hasKnownWindow
                    ? `${formatTokenExact(ctxUsed)} / ${formatTokenExact(ctxWindow)} (${contextPct}%)`
                    : ctxUsed && ctxUsed > 0
                      ? `${formatTokenExact(ctxUsed)} tokens`
                      : '首轮响应后自动上报'}
                </span>
              </div>

              <div className="ctx-pop-track">
                <div
                  className={`ctx-pop-fill ${contextSeverity}`}
                  style={{ width: `${Math.min(100, Math.max(0, contextRatio * 100))}%` }}
                />
                {compactThresholdRatio !== null && (
                  <span
                    className="ctx-pop-threshold"
                    style={{ left: `${Math.round(compactThresholdRatio * 100)}%` }}
                    title={`自动压缩触发线：${Math.round(compactThresholdRatio * 100)}%`}
                  />
                )}
              </div>

              <div className="ctx-pop-subrow">
                <span>
                  {contextRemaining !== null
                    ? `剩余可用 ${formatTokenExact(contextRemaining)} tokens`
                    : '尚未获取到模型窗口上限'}
                </span>
                <span>
                  {effectiveCompact.enabled
                    ? `自动压缩：${effectiveCompact.contextRatio ? `${Math.round(effectiveCompact.contextRatio * 100)}%` : ''}${effectiveCompact.contextRatio && effectiveCompact.maxTokens ? ' / ' : ''}${effectiveCompact.maxTokens ? formatTokenCompact(effectiveCompact.maxTokens) : ''}`
                    : '自动压缩：已关闭'}
                </span>
              </div>
            </div>

            <div className="ctx-pop-metrics">
              <div className="ctx-pop-metric">
                <span>输入 Input</span>
                <strong>{formatTokenCompact(usage?.inputTokens)}</strong>
              </div>
              <div className="ctx-pop-metric">
                <span>输出 Output</span>
                <strong>{formatTokenCompact(usage?.outputTokens)}</strong>
              </div>
              <div className="ctx-pop-metric">
                <span>缓存命中</span>
                <strong>{((usage?.cacheHitRate ?? 0) * 100).toFixed(0)}%</strong>
              </div>
              <div className="ctx-pop-metric">
                <span>{(usage?.reasoningTokens ?? 0) > 0 ? '思考推理' : '会话合计'}</span>
                <strong>
                  {(usage?.reasoningTokens ?? 0) > 0
                    ? formatTokenCompact(usage?.reasoningTokens)
                    : formatTokenCompact(usage?.totalTokens)}
                </strong>
              </div>
            </div>

            <div className="ctx-pop-actions">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {onCompactContext && (
                  <button
                    type="button"
                    className={contextSeverity !== 'normal' ? 'primary' : ''}
                    disabled={isSending || isWorkflowRunning}
                    title="生成 Checkpoint 并压缩当前会话上下文 (/compact)"
                    onClick={() => {
                      setContextPopoverOpen(false)
                      void onCompactContext()
                    }}
                  >
                    <Minimize2 size={12} />
                    压缩上下文
                  </button>
                )}
                {onOpenSwitchEngine && (
                  <button
                    type="button"
                    disabled={isSending || isWorkflowRunning}
                    title="生成交接包并切换到另一引擎继续 (/switch)"
                    onClick={() => {
                      setContextPopoverOpen(false)
                      onOpenSwitchEngine()
                    }}
                  >
                    <ArrowLeftRight size={12} />
                    切引擎续接
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                {onOpenContextSettings && (
                  <button
                    type="button"
                    className="ghost"
                    style={{ fontSize: 11.5 }}
                    onClick={() => {
                      setContextPopoverOpen(false)
                      onOpenContextSettings()
                    }}
                  >
                    <SlidersHorizontal size={12} />
                    阈值设置
                  </button>
                )}
                {onOpenGlobalUsage && (
                  <button
                    type="button"
                    className="ghost"
                    style={{ fontSize: 11.5 }}
                    onClick={() => {
                      setContextPopoverOpen(false)
                      onOpenGlobalUsage()
                    }}
                  >
                    <BarChart3 size={12} />
                    全局账本
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
        {/* Floating @file Autocomplete Palette */}
        {activeToken?.kind === '@' && atMatches.length > 0 && (
          <div className="composer-popup" role="listbox" aria-label="引用项目文件">
            <div className="composer-popup-header">
              <span>引用文件 · {activeToken.query ? `匹配 "${activeToken.query}"` : '最近/项目文件'}</span>
              <span>↑↓ 选择 · ↵/Tab 插入 · Esc 关闭</span>
            </div>
            {atMatches.map((m, idx) => {
              const { fileName, dir } = splitRelPath(m.relPath)
              return (
                <div
                  key={m.relPath}
                  role="option"
                  aria-selected={idx === selectedIndex}
                  className={`composer-popup-item ${idx === selectedIndex ? 'selected' : ''}`}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    applyAtSelection(m.relPath)
                  }}
                >
                  <div className="composer-popup-item-main">
                    <FileCode2 size={14} style={{ color: '#93c5fd', flexShrink: 0 }} />
                    <span className="composer-popup-item-title">{fileName}</span>
                    {dir && <span className="composer-popup-item-sub">{dir}</span>}
                  </div>
                  <span className="composer-popup-kbd" aria-hidden={idx !== selectedIndex}>
                    ↵
                  </span>
                </div>
              )
            })}
          </div>
        )}

        {/* Floating / Slash Command Palette */}
        {activeToken?.kind === '/' && filteredSlashCommands.length > 0 && (
          <div className="composer-popup" role="listbox" aria-label="快捷斜杠命令">
            <div className="composer-popup-header">
              <span>快捷命令</span>
              <span>↑↓ 选择 · ↵ 执行 · Esc 关闭</span>
            </div>
            {filteredSlashCommands.map((cmd, idx) => (
              <div
                key={cmd.id}
                role="option"
                aria-selected={idx === selectedIndex}
                className={`composer-popup-item ${idx === selectedIndex ? 'selected' : ''}`}
                style={cmd.disabled ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
                onMouseEnter={() => setSelectedIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  applySlashSelection(cmd)
                }}
              >
                <div className="composer-popup-item-main">
                  <span style={{ color: '#93c5fd', display: 'inline-flex', flexShrink: 0 }}>
                    {renderSlashIcon(cmd.id)}
                  </span>
                  <span className="composer-popup-item-title">{cmd.command}</span>
                  <span className="composer-popup-item-sub">
                    {cmd.label} — {cmd.description}
                  </span>
                </div>
                <span
                  className={`composer-popup-kbd${cmd.disabled ? ' disabled' : ''}`}
                  aria-hidden={idx !== selectedIndex || cmd.disabled}
                >
                  ↵
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Main Floating Composer Card */}
        <div
          className={`composer-card ${isDragging ? 'is-dragging' : ''}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {isDragging && (
            <div className="composer-drop-overlay">
              <Upload size={16} />
              <span>松开鼠标添加图片附件（暂存至 Patchbay 私有目录）</span>
            </div>
          )}

          {/* Staged Image Thumbnails & Referenced @file Chips */}
          {(attachments.length > 0 || referencedFiles.length > 0) && (
            <div className="composer-chips-bar">
              {attachments.map((att) => {
                const thumb = previewUrls[att.id]
                return (
                  <div key={att.id} className="composer-attachment-chip" title={att.fileName}>
                    {thumb ? (
                      <img src={thumb} alt={att.fileName} className="composer-attachment-thumb" />
                    ) : (
                      <ImagePlus size={14} style={{ color: 'var(--text-2)', marginLeft: 4 }} />
                    )}
                    <span className="ellipsis" style={{ maxWidth: 130 }}>
                      {att.fileName}
                    </span>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title="移除附件"
                      onClick={() => onRemoveAttachment(att.id)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                )
              })}

              {referencedFiles.map((relPath) => (
                <button
                  key={relPath}
                  type="button"
                  className="composer-file-chip"
                  title={`点击在右侧工作台预览 ${relPath}`}
                  onClick={() => onOpenFilePreview?.(relPath)}
                >
                  <FileCode2 size={12} />
                  <span>{splitRelPath(relPath).fileName}</span>
                </button>
              ))}
            </div>
          )}

          {/* Auto-growing Borderless Textarea */}
          <textarea
            ref={textareaRef}
            rows={1}
            className="composer-textarea"
            placeholder={
              isWorkflowRunning
                ? '跨 Agent 编排运行中，完成后可继续输入...'
                : `给 ${session.engine === 'agy' ? 'Antigravity' : 'Codex'} 发送指令…  @ 引用文件 · / 快捷命令 · 粘贴或拖入图片`
            }
            value={value}
            onChange={handleTextChange}
            onPaste={onPaste}
            onClick={(e) => updateCaretToken(value, e.currentTarget.selectionStart ?? value.length)}
            onKeyUp={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                updateCaretToken(value, e.currentTarget.selectionStart ?? value.length)
              }
            }}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false
              updateCaretToken(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)
            }}
            onKeyDown={handleKeyDown}
          />

          {/* Hidden File Picker for Image Attachments */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              const picked = e.target.files ? [...e.target.files] : []
              if (picked.length > 0) onStageFiles(picked)
              e.target.value = ''
            }}
          />

          {/* Bottom Micro-Toolbar */}
          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              {/* Persistent 3-Mode Lock (Pain point #11) */}
              <div className="mode-lock" title="三档权限模式锁（实时同步到底层 CLI）">
                <button
                  type="button"
                  className={session.mode === 'read-only' ? 'active readonly' : ''}
                  onClick={() => void onModeChange('read-only')}
                >
                  <Shield size={12} />
                  <span>只读</span>
                </button>
                <button
                  type="button"
                  className={session.mode === 'approve-edits' ? 'active' : ''}
                  onClick={() => void onModeChange('approve-edits')}
                >
                  <Hand size={12} />
                  <span>审批</span>
                </button>
                <button
                  type="button"
                  className={session.mode === 'auto' ? 'active auto' : ''}
                  disabled={!canUseAutoMode}
                  title={canUseAutoMode ? '自动执行模式' : autoModeReason ?? undefined}
                  onClick={() => void onModeChange('auto')}
                >
                  <Zap size={12} />
                  <span>自动</span>
                </button>
              </div>

              {/* Inline Model Switcher (Codex / Cursor style) */}
              {customModelMode ? (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    value={customModelInput}
                    onChange={(e) => setCustomModelInput(e.target.value)}
                    placeholder="模型 ID（留空用默认）"
                    style={{ height: 27, width: 150, fontSize: 11.5, padding: '2px 7px' }}
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void onModelChange(customModelInput.trim() || null)
                        setCustomModelMode(false)
                      } else if (e.key === 'Escape') {
                        setCustomModelMode(false)
                      }
                    }}
                    onBlur={() => {
                      void onModelChange(customModelInput.trim() || null)
                      setCustomModelMode(false)
                    }}
                  />
                </div>
              ) : (
                <select
                  className="composer-model-select"
                  title="切换当前会话模型"
                  value={session.model ?? ''}
                  onChange={(e) => {
                    const next = e.target.value
                    if (next === '__custom__') {
                      setCustomModelInput(session.model ?? '')
                      setCustomModelMode(true)
                      return
                    }
                    void onModelChange(next || null)
                  }}
                >
                  <option value="">默认模型 ({session.engine.toUpperCase()})</option>
                  {session.model && !models.some((m) => m.id === session.model) && (
                    <option value={session.model}>{session.model}</option>
                  )}
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label || m.id}
                    </option>
                  ))}
                  <option value="__custom__">自定义模型 ID…</option>
                </select>
              )}

              {/* Attach Image */}
              <button
                type="button"
                className="composer-tool-btn"
                title="添加图片附件（也支持直接 Ctrl+V 粘贴或拖入）"
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus size={14} />
              </button>

              {/* Quick @file trigger */}
              <button
                type="button"
                className="composer-tool-btn"
                title="引用项目文件 (@)"
                disabled={!projectId}
                onClick={insertAtTrigger}
              >
                <AtSign size={14} />
              </button>

              {/* Workflow Orchestration Toggle */}
              <button
                type="button"
                className={`composer-tool-btn ${workflowOpen ? 'active' : ''}`}
                title="展开/收起跨 Agent 编排模板画布与交接文档"
                onClick={onToggleWorkflow}
              >
                {isWorkflowRunning ? (
                  <span className="status-dot running" />
                ) : (
                  <GitFork size={13} />
                )}
                <span>编排</span>
                {workflowBadgeCount > 0 && (
                  <span className="badge" style={{ padding: '0 5px', fontSize: 10 }}>
                    {workflowBadgeCount}
                  </span>
                )}
              </button>
            </div>

            <div className="composer-toolbar-right">
              {/* Session-Level Context Window & Usage Pill (Right beside Input for instant visibility) */}
              <button
                type="button"
                className={`composer-context-pill ${contextSeverity} ${contextPopoverOpen ? 'open' : ''}`}
                title={contextTooltip}
                onClick={() => setContextPopoverOpen((v) => !v)}
              >
                <svg className="context-ring" viewBox="0 0 16 16" aria-hidden="true">
                  <circle className="context-ring-track" cx="8" cy="8" r={ringRadius} />
                  <circle
                    className={`context-ring-fill ${contextSeverity}`}
                    cx="8"
                    cy="8"
                    r={ringRadius}
                    strokeDasharray={ringCircumference}
                    strokeDashoffset={ringOffset}
                  />
                </svg>
                <span className="composer-context-text">{contextPillLabel}</span>
                {hasKnownWindow && <span className="composer-context-pct">{contextPct}%</span>}
                {!hasKnownWindow && (usage?.totalTokens ?? 0) > 0 && (
                  <span className="composer-context-pct">
                    ↑{formatTokenCompact(usage?.inputTokens)} ↓{formatTokenCompact(usage?.outputTokens)}
                  </span>
                )}
              </button>

              {contextSeverity !== 'normal' && onCompactContext && (
                <button
                  type="button"
                  className="composer-compact-quick-btn"
                  disabled={isSending || isWorkflowRunning}
                  title="上下文接近上限，一键压缩释放窗口 (/compact)"
                  onClick={() => void onCompactContext()}
                >
                  <Minimize2 size={12} />
                  <span>压缩</span>
                </button>
              )}

              <button
                type="button"
                className="composer-hint-btn"
                title={
                  sendOnEnter
                    ? 'Enter 发送 · Shift+Enter 换行（点击切换为 Ctrl+Enter 发送）'
                    : 'Ctrl+Enter 发送 · Enter 换行（点击切换为 Enter 发送）'
                }
                onClick={toggleSendOnEnter}
              >
                <CornerDownLeft size={11} />
                <span>{sendOnEnter ? 'Enter' : 'Ctrl+↵'}</span>
              </button>

              {isSending ? (
                <button
                  type="button"
                  className="composer-send-btn stop"
                  title="停止生成"
                  onClick={() => void onAbort()}
                >
                  <Square size={12} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  className="composer-send-btn"
                  disabled={!canSend}
                  title={
                    isWorkflowRunning
                      ? '当前会话正在执行跨 Agent 编排，完成后方可发送'
                      : sendOnEnter
                        ? '发送 (Enter)'
                        : '发送 (Ctrl+Enter)'
                  }
                  onClick={() => void onSend()}
                >
                  <ArrowUp size={16} strokeWidth={2.4} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
