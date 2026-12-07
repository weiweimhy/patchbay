import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowUp,
  AtSign,
  BarChart3,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  CornerDownLeft,
  Download,
  FileCode2,
  Flame,
  Folder,
  GitBranch,
  GitFork,
  Hand,
  ImagePlus,
  ListPlus,
  Loader2,
  Lock,
  Minimize2,
  Monitor,
  Paperclip,
  Pencil,
  Play,
  Plus,
  Radio,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
  Zap
} from 'lucide-react'
import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import type {
  AutoCompactConfig,
  FileSearchMatch,
  Project,
  Session,
  SessionUsageSummary,
  StagedAttachment
} from '@shared/types'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { copyImageToClipboard } from '../utils/clipboard'
import {
  extractReferencedFiles,
  findFirstEnabledIndex,
  findNextEnabledIndex,
  formatHandoffBytes,
  isAcceptedImageFile,
  removeReferencedFileFromText,
  removeSlashTokenFromText,
  resolveHistoryNavigation
} from '../utils/composerHelpers'
import { pushModalEscape } from '../utils/modalEscapeStack'
import {
  formatContextWindow,
  formatTokenCompact,
  formatTokenExact
} from '../utils/usageReportHelpers'
import {
  COMPOSER_MODES,
  detectModelBrand,
  getComposerModeMeta,
  resolveModelDisplay
} from '../utils/composerPickerHelpers'
import type { QueuedPromptItem, QueuePauseState } from '../utils/followUpQueueStore'
import { ModalShell } from './ModalShell'
import { ModelBrandIcon, ModelPickerPopover } from './ModelPickerPopover'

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
  contextCompactedStale?: boolean
  usageSummary?: SessionUsageSummary
  autoCompact?: AutoCompactConfig | null
}

export interface ComposerHostContext {
  label: string
  isRemote: boolean
  tone: 'local' | 'connected' | 'warn' | 'error'
}

export interface PromptComposerProps {
  session: Session
  projectId: string | null
  project?: Project | null
  vcsDirtyCount?: number
  hostContext?: ComposerHostContext | null
  onOpenRemoteHost?: () => void
  onCopyProjectPath?: () => void | Promise<void>
  onOpenVcsPanel?: () => void
  value: string
  onChange: (next: string) => void
  attachments: StagedAttachment[]
  previewUrls: Record<string, string>
  stagingCount?: number
  onStageFiles: (files: File[]) => void
  onRemoveAttachment: (id: string) => void
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  history: string[]
  models: ModelOption[]
  modelsLoading?: boolean
  onRefreshModels?: () => void
  onEnsureModelsLoaded?: () => void
  sessionContext?: SessionContextMetrics
  isSending: boolean
  isCompacting?: boolean
  canExport?: boolean
  isWorkflowRunning: boolean
  workflowOpen: boolean
  workflowBadgeCount: number
  canUseAutoMode: boolean
  autoModeReason: string | null
  canUseTurboMode?: boolean
  turboModeReason?: string | null
  onSend: () => void | Promise<void>
  onAbort: () => void | Promise<void>
  onModeChange: (mode: UnifiedMode) => void | Promise<void>
  onModelChange: (model: string | null) => void | Promise<void>
  canSwitchEngineDirectly?: boolean
  onSwitchEmptyEngine?: (engine: EngineId) => void | Promise<void>
  onToggleWorkflow: () => void
  onCompactContext?: () => void | Promise<void>
  onOpenSwitchEngine?: () => void
  onOpenContextSettings?: () => void
  onOpenGlobalUsage?: () => void
  onOpenFilePreview?: (relPath: string) => void
  onSlashCommand: (commandId: string) => void
  focusSignal?: number
  queuedItems?: QueuedPromptItem[]
  queuePaused?: QueuePauseState | null
  interruptingQueueItemId?: string | null
  onEnqueue?: () => void | Promise<void>
  onUpdateQueueItem?: (itemId: string, nextText: string) => void
  onRemoveQueueItem?: (itemId: string) => void
  onMoveQueueItem?: (fromIndex: number, toIndex: number) => void
  onClearQueue?: () => void
  onResumeQueue?: () => void | Promise<void>
  onInterruptAndSendQueueItem?: (itemId: string) => void | Promise<void>
}

export const PromptComposer: React.FC<PromptComposerProps> = ({
  session,
  projectId,
  project = null,
  vcsDirtyCount = 0,
  hostContext = null,
  onOpenRemoteHost,
  onCopyProjectPath,
  onOpenVcsPanel,
  value,
  onChange,
  attachments,
  previewUrls,
  stagingCount = 0,
  onStageFiles,
  onRemoveAttachment,
  onPaste,
  history,
  models,
  modelsLoading = false,
  onRefreshModels,
  onEnsureModelsLoaded,
  sessionContext,
  isSending,
  isCompacting = false,
  canExport = true,
  isWorkflowRunning,
  workflowOpen,
  workflowBadgeCount,
  canUseAutoMode,
  autoModeReason,
  canUseTurboMode = canUseAutoMode,
  turboModeReason = null,
  onSend,
  onAbort,
  onModeChange,
  onModelChange,
  canSwitchEngineDirectly = false,
  onSwitchEmptyEngine,
  onToggleWorkflow,
  onCompactContext,
  onOpenSwitchEngine,
  onOpenContextSettings,
  onOpenGlobalUsage,
  onOpenFilePreview,
  onSlashCommand,
  focusSignal,
  queuedItems = [],
  queuePaused = null,
  interruptingQueueItemId = null,
  onEnqueue,
  onUpdateQueueItem,
  onRemoveQueueItem,
  onMoveQueueItem,
  onClearQueue,
  onResumeQueue,
  onInterruptAndSendQueueItem
}) => {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const popupItemRefs = useRef<Array<HTMLDivElement | null>>([])
  const composingRef = useRef(false)
  const queueEditComposingRef = useRef(false)
  const atRequestSeqRef = useRef(0)
  const historyIdxRef = useRef<number>(-1)
  const savedDraftBeforeHistoryRef = useRef<string>('')
  const browsingHistoryUneditedRef = useRef<boolean>(false)

  const [sendOnEnter, setSendOnEnter] = useState<boolean>(readSendOnEnterPref)
  const settingsSendOnEnter = useWorkspaceStore((s) => s.settings?.chatBehavior?.sendOnEnter)
  const settingsChatBehavior = useWorkspaceStore((s) => s.settings?.chatBehavior)
  const updateSettings = useWorkspaceStore((s) => s.updateSettings)
  const caps = useRemoteCapabilities()

  useEffect(() => {
    if (typeof settingsSendOnEnter !== 'boolean') return
    setSendOnEnter(settingsSendOnEnter)
    try {
      window.localStorage.setItem(SEND_KEY_PREF_STORAGE, settingsSendOnEnter ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }, [settingsSendOnEnter])
  const [activeToken, setActiveToken] = useState<ActiveToken | null>(null)
  const [atMatches, setAtMatches] = useState<FileSearchMatch[]>([])
  const [atLoading, setAtLoading] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [isDragging, setIsDragging] = useState(false)
  const [aborting, setAborting] = useState(false)
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<string | null>(null)
  const [lightboxCopied, setLightboxCopied] = useState(false)
  const [openPopover, setOpenPopover] = useState<'engine' | 'model' | 'mode' | 'context' | null>(null)
  const [modeHighlightIdx, setModeHighlightIdx] = useState(0)
  const [queueCollapsed, setQueueCollapsed] = useState(false)
  const [editingQueueItemId, setEditingQueueItemId] = useState<string | null>(null)
  const [editingQueueText, setEditingQueueText] = useState('')

  const contextPopoverOpen = openPopover === 'context'
  const enginePopoverOpen = openPopover === 'engine'
  const modelPopoverOpen = openPopover === 'model'
  const modePopoverOpen = openPopover === 'mode'

  const modelDisplay = useMemo(
    () => resolveModelDisplay(session.model, models, session.engine),
    [session.model, models, session.engine]
  )
  const modelTriggerBrand = useMemo(
    () =>
      session.model
        ? detectModelBrand(session.model, modelDisplay.primary, session.engine)
        : 'default',
    [session.model, modelDisplay.primary, session.engine]
  )
  const modeMeta = useMemo(() => getComposerModeMeta(session.mode), [session.mode])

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

  // Auto-focus composer on session switch or external focus signal (placing caret at end)
  useEffect(() => {
    historyIdxRef.current = -1
    browsingHistoryUneditedRef.current = false
    setActiveToken(null)
    setOpenPopover(null)
    setAborting(false)
    setLightboxAttachmentId(null)
    setEditingQueueItemId(null)
    setEditingQueueText('')
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const endPos = el.value.length
      el.setSelectionRange(endPos, endPos)
      syncTextareaHeight()
    })
    return () => window.cancelAnimationFrame(raf)
  }, [session.id, focusSignal, syncTextareaHeight])

  // Reset inline queue editor if the edited item disappears (e.g. drained or removed)
  useEffect(() => {
    if (editingQueueItemId && !queuedItems.some((item) => item.id === editingQueueItemId)) {
      setEditingQueueItemId(null)
      setEditingQueueText('')
    }
  }, [editingQueueItemId, queuedItems])

  const startEditingQueueItem = useCallback((item: QueuedPromptItem) => {
    setQueueCollapsed(false)
    setEditingQueueItemId(item.id)
    setEditingQueueText(item.text)
  }, [])

  const cancelEditingQueueItem = useCallback(() => {
    setEditingQueueItemId(null)
    setEditingQueueText('')
  }, [])

  const commitEditingQueueItem = useCallback(
    (item: QueuedPromptItem) => {
      const trimmed = editingQueueText.trim()
      if (!trimmed && (!item.attachments || item.attachments.length === 0)) {
        pushToast({
          id: 'followup-edit-empty',
          tone: 'warn',
          message: '追问文本不能为空，如需移除请点击删除按钮',
          durationMs: 2200
        })
        return
      }
      onUpdateQueueItem?.(item.id, trimmed)
      setEditingQueueItemId(null)
      setEditingQueueText('')
    },
    [editingQueueText, onUpdateQueueItem]
  )

  // Reset aborting transition once sending settles
  useEffect(() => {
    if (!isSending) {
      setAborting(false)
    }
  }, [isSending])

  const handleAbortClick = useCallback(async () => {
    if (aborting || !isSending) return
    setAborting(true)
    try {
      await onAbort()
    } catch (err) {
      setAborting(false)
      pushToast({
        tone: 'error',
        message: `停止生成失败：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }, [aborting, isSending, onAbort])

  // Close toolbar popovers when @ or / autocomplete activates
  useEffect(() => {
    if (activeToken && openPopover) {
      setOpenPopover(null)
    }
  }, [activeToken, openPopover])

  // Ensure engine models are loaded when user opens the model picker
  useEffect(() => {
    if (!modelPopoverOpen) return
    onEnsureModelsLoaded?.()
  }, [modelPopoverOpen, onEnsureModelsLoaded])

  // Register open toolbar popover on shared LIFO modalEscapeStack
  useEffect(() => {
    if (!openPopover) return
    return pushModalEscape(() => {
      setOpenPopover(null)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    })
  }, [openPopover])

  // Register active @file / /slash autocomplete popup on shared LIFO modalEscapeStack
  useEffect(() => {
    if (!activeToken) return
    return pushModalEscape(() => {
      setActiveToken(null)
      setAtLoading(false)
    })
  }, [activeToken])

  const selectModelId = useCallback(
    (modelId: string | null) => {
      void onModelChange(modelId)
      setOpenPopover(null)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [onModelChange]
  )

  const selectPermissionMode = useCallback(
    (mode: UnifiedMode) => {
      if (mode === 'auto' && !canUseAutoMode) return
      if (mode === 'turbo' && !canUseTurboMode) return
      void onModeChange(mode)
      setOpenPopover(null)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [canUseAutoMode, canUseTurboMode, onModeChange]
  )

  // Close open popover on outside click, plus keyboard nav for mode popover (Escape handled by modalEscapeStack)
  useEffect(() => {
    if (!openPopover) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (target && shellRef.current && shellRef.current.contains(target)) return
      if (target instanceof Element && target.closest('[data-model-picker-submenu="true"]')) return
      setOpenPopover(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (openPopover === 'mode') {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setModeHighlightIdx((i) => (i + 1) % COMPOSER_MODES.length)
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          setModeHighlightIdx((i) => (i - 1 + COMPOSER_MODES.length) % COMPOSER_MODES.length)
        } else if (e.key === 'Enter') {
          e.preventDefault()
          const target = COMPOSER_MODES[modeHighlightIdx]
          if (target) selectPermissionMode(target.id)
        }
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [openPopover, modeHighlightIdx, selectPermissionMode])

  const toggleEnginePopover = () => {
    setActiveToken(null)
    if (!canSwitchEngineDirectly) {
      setOpenPopover(null)
      onOpenSwitchEngine?.()
      return
    }
    setOpenPopover((cur) => (cur === 'engine' ? null : 'engine'))
  }

  const selectDirectEngine = (engine: EngineId) => {
    setOpenPopover(null)
    if (engine === session.engine) {
      window.requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    void onSwitchEmptyEngine?.(engine)
  }

  const toggleModelPopover = () => {
    setActiveToken(null)
    if (modelPopoverOpen) {
      setOpenPopover(null)
      return
    }
    setOpenPopover('model')
  }

  const toggleModePopover = () => {
    setActiveToken(null)
    if (modePopoverOpen) {
      setOpenPopover(null)
      return
    }
    const idx = COMPOSER_MODES.findIndex((m) => m.id === session.mode)
    setModeHighlightIdx(idx >= 0 ? idx : 0)
    setOpenPopover('mode')
  }

  const toggleContextPopover = () => {
    setActiveToken(null)
    setOpenPopover((cur) => (cur === 'context' ? null : 'context'))
  }

  const renderModeIcon = (mode: UnifiedMode, size = 13) => {
    switch (mode) {
      case 'read-only':
        return <Shield size={size} />
      case 'approve-edits':
        return <Hand size={size} />
      case 'auto':
        return <Zap size={size} />
      case 'turbo':
        return <Flame size={size} />
    }
  }

  const slashCommands = useMemo<SlashCommandItem[]>(
    () => [
      {
        id: 'compact',
        command: '/compact',
        label: isCompacting ? '正在压缩上下文…' : '压缩上下文',
        description: isCompacting
          ? '正在生成 Checkpoint 摘要并释放上下文窗口…'
          : '生成 Checkpoint 摘要并释放上下文窗口',
        keywords: ['compact', 'yasuo', '压缩', 'checkpoint'],
        disabled: isSending || isWorkflowRunning || isCompacting
      },
      {
        id: 'switch',
        command: '/switch',
        label: '切换引擎续接',
        description: `从 ${session.engine.toUpperCase()} 生成交接包并切换到另一引擎`,
        keywords: ['switch', 'engine', '切换', '引擎', 'agy', 'codex'],
        disabled: isSending || isWorkflowRunning || isCompacting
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
        description: canExport
          ? '导出干净 GFM 对话记录到剪贴板或本地文件'
          : '当前会话暂无可导出的已落盘消息',
        keywords: ['export', 'markdown', 'md', '导出'],
        disabled: !canExport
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
        description: canUseAutoMode ? '允许工作区内自动执行修改与常规命令' : autoModeReason ?? '远端策略已禁用',
        keywords: ['auto', '自动'],
        disabled: !canUseAutoMode
      },
      {
        id: 'turbo',
        command: '/turbo',
        label: '切换至完全权限',
        description: canUseTurboMode
          ? '无沙箱跳过全部审批，直接执行'
          : turboModeReason ?? '远端策略已禁用',
        keywords: ['turbo', 'yolo', 'full', '完全权限', '全权限', '极速', '全放行', 'danger'],
        disabled: !canUseTurboMode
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
    [
      session.engine,
      isSending,
      isCompacting,
      canExport,
      isWorkflowRunning,
      workflowOpen,
      canUseAutoMode,
      autoModeReason,
      canUseTurboMode,
      turboModeReason
    ]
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

  // Debounced @file fuzzy search with monotonic sequence guard against stale responses
  useEffect(() => {
    if (!projectId || activeToken?.kind !== '@') {
      atRequestSeqRef.current += 1
      setAtMatches([])
      setAtLoading(false)
      return
    }
    let cancelled = false
    const reqSeq = ++atRequestSeqRef.current
    setAtLoading(true)
    const timer = window.setTimeout(() => {
      void transport
        .searchProjectFiles(projectId, activeToken.query, 12)
        .then((res) => {
          if (!cancelled && reqSeq === atRequestSeqRef.current) {
            setAtMatches(res)
            setAtLoading(false)
            setSelectedIndex(res.length > 0 ? 0 : -1)
          }
        })
        .catch(() => {
          if (!cancelled && reqSeq === atRequestSeqRef.current) {
            setAtMatches([])
            setAtLoading(false)
            setSelectedIndex(-1)
          }
        })
    }, 65)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, activeToken])

  useEffect(() => {
    if (activeToken?.kind === '/') {
      setSelectedIndex(findFirstEnabledIndex(filteredSlashCommands))
    } else if (activeToken?.kind === '@') {
      setSelectedIndex(atMatches.length > 0 ? 0 : -1)
    } else {
      setSelectedIndex(0)
    }
  }, [activeToken?.kind, activeToken?.query, filteredSlashCommands, atMatches.length])

  // Keep highlighted autocomplete option visible within the scrollable popup
  useEffect(() => {
    if (!activeToken || selectedIndex < 0) return
    popupItemRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeToken, selectedIndex])

  const popupItemsCount =
    activeToken?.kind === '@'
      ? atMatches.length
      : activeToken?.kind === '/'
        ? filteredSlashCommands.length
        : 0

  const referencedFiles = useMemo(() => extractReferencedFiles(value), [value])

  const updateCaretToken = useCallback(
    (nextText: string, caretPos: number) => {
      const nextToken = detectActiveToken(nextText, caretPos)
      setActiveToken((prev) => {
        if (
          nextToken?.kind === '@' &&
          projectId &&
          (prev?.kind !== '@' || prev.query !== nextToken.query)
        ) {
          // Immediately mark loading and clear stale matches during debounce window
          setAtLoading(true)
          setAtMatches([])
          setSelectedIndex(-1)
        } else if (nextToken?.kind !== '@') {
          setAtLoading(false)
        }
        return nextToken
      })
    },
    [projectId]
  )

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value
    historyIdxRef.current = -1
    browsingHistoryUneditedRef.current = false
    onChange(next)
    if (composingRef.current) return
    updateCaretToken(next, e.target.selectionStart ?? next.length)
  }

  const applyAtSelection = (relPath: string) => {
    if (!activeToken || activeToken.kind !== '@') return
    const insertion = `@${relPath} `
    const next = value.slice(0, activeToken.start) + insertion + value.slice(activeToken.end)
    const nextCaret = activeToken.start + insertion.length
    onChange(next)
    setActiveToken(null)
    setAtLoading(false)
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
    const nextText =
      activeToken?.kind === '/'
        ? removeSlashTokenFromText(value, activeToken.start, activeToken.end)
        : ''
    onChange(nextText)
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
    if (projectId) {
      setAtLoading(true)
      setAtMatches([])
      setSelectedIndex(-1)
    }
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
      if (caps.canModifyHostSettings && settingsChatBehavior) {
        void updateSettings({
          chatBehavior: {
            ...settingsChatBehavior,
            sendOnEnter: next
          }
        }).catch(() => {})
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
    if (activeToken?.kind === '@' && atLoading) {
      // Prevent accidental send of partial @query or selecting stale items while debounced search is in flight
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        return
      }
    }

    if (activeToken && popupItemsCount > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (activeToken.kind === '/') {
          setSelectedIndex((i) => findNextEnabledIndex(filteredSlashCommands, i, 1))
        } else {
          setSelectedIndex((i) => (i + 1) % popupItemsCount)
        }
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (activeToken.kind === '/') {
          setSelectedIndex((i) => findNextEnabledIndex(filteredSlashCommands, i, -1))
        } else {
          setSelectedIndex((i) => (i - 1 + popupItemsCount) % popupItemsCount)
        }
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        if (activeToken.kind === '@') {
          const match = atMatches[selectedIndex]
          if (match) applyAtSelection(match.relPath)
        } else {
          const cmd =
            (selectedIndex >= 0 ? filteredSlashCommands[selectedIndex] : undefined) ??
            filteredSlashCommands.find((c) => !c.disabled)
          if (cmd && !cmd.disabled) applySlashSelection(cmd)
        }
        return
      }
    }

    // 2. Prompt history navigation with ArrowUp / ArrowDown (supports multi-line paging)
    const el = textareaRef.current
    const caret = el?.selectionStart ?? 0
    const selectionEnd = el?.selectionEnd ?? 0
    if (
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const nav = resolveHistoryNavigation({
        direction: e.key === 'ArrowUp' ? 'up' : 'down',
        value,
        caret,
        selectionEnd,
        history,
        historyIdx: historyIdxRef.current,
        savedDraft: savedDraftBeforeHistoryRef.current,
        browsingUnedited: browsingHistoryUneditedRef.current
      })
      if (nav.handled) {
        e.preventDefault()
        historyIdxRef.current = nav.nextHistoryIdx
        savedDraftBeforeHistoryRef.current = nav.nextSavedDraft
        browsingHistoryUneditedRef.current = nav.nextBrowsingUnedited
        onChange(nav.nextValue)
        window.requestAnimationFrame(() => {
          el?.setSelectionRange(nav.nextCaret, nav.nextCaret)
        })
        return
      }
    }

    // 3. Send or Enqueue shortcut (when running, send key enqueues follow-up prompt; Shift+Enter always inserts newline)
    if (e.key === 'Enter') {
      const hasModifier = e.ctrlKey || e.metaKey
      const hasQueueContent = Boolean(value.trim()) || attachments.length > 0
      if (hasModifier) {
        e.preventDefault()
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
        } else if (isWorkflowRunning || isCompacting) {
          pushToast({
            id: 'composer-busy-send',
            tone: 'info',
            message: isCompacting
              ? '正在压缩上下文，完成后方可发送'
              : '跨 Agent 编排运行中，完成后方可发送',
            durationMs: 2600
          })
        } else if (isSending) {
          if (onEnqueue && hasQueueContent) {
            void onEnqueue()
          } else {
            pushToast({
              id: 'composer-busy-send',
              tone: 'info',
              message: onEnqueue
                ? '输入追问内容后可加入待发队列，或点击停止中断当前生成'
                : '模型正在生成中，点击停止可中断或等待完成后发送',
              durationMs: 2600
            })
          }
        } else if (hasQueueContent) {
          void onSend()
        }
        return
      }
      if (sendOnEnter && !e.shiftKey && !e.altKey) {
        if (isWorkflowRunning || isCompacting) {
          // Let plain Enter insert a newline so the user can draft the next prompt smoothly
          return
        }
        if (isSending) {
          if (!onEnqueue) return
          if (!hasQueueContent) return
          e.preventDefault()
          if (stagingCount > 0) {
            pushToast({
              id: 'composer-staging-send',
              tone: 'info',
              message: '正在暂存图片附件，请稍候完成后再加入队列',
              durationMs: 2400
            })
            return
          }
          void onEnqueue()
          return
        }
        e.preventDefault()
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
          return
        }
        if (hasQueueContent) {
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
    const allFiles = [...e.dataTransfer.files]
    if (allFiles.length === 0) return
    const droppedImages = allFiles.filter((f) => isAcceptedImageFile(f))
    const skippedCount = allFiles.length - droppedImages.length
    if (droppedImages.length > 0) {
      onStageFiles(droppedImages)
      if (skippedCount > 0) {
        pushToast({
          tone: 'warn',
          message: `已跳过 ${skippedCount} 个非图片文件（仅支持光栅图片附件，引用项目文件请使用 @）`,
          durationMs: 3200
        })
      }
    } else {
      pushToast({
        tone: 'warn',
        message: '仅支持拖入常见图片作为附件；如需引用代码或文档请使用 @ 搜索项目文件',
        durationMs: 3200
      })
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

  const previewableAttachments = useMemo(
    () =>
      attachments
        .map((att) => ({
          att,
          src: previewUrls[att.id] ?? ''
        }))
        .filter((item) => Boolean(item.src)),
    [attachments, previewUrls]
  )

  const lightboxIndex = useMemo(
    () =>
      lightboxAttachmentId
        ? previewableAttachments.findIndex((item) => item.att.id === lightboxAttachmentId)
        : -1,
    [lightboxAttachmentId, previewableAttachments]
  )
  const activeLightboxItem = lightboxIndex >= 0 ? previewableAttachments[lightboxIndex] ?? null : null

  useEffect(() => {
    if (lightboxAttachmentId && lightboxIndex < 0) {
      setLightboxAttachmentId(null)
    }
  }, [lightboxAttachmentId, lightboxIndex])

  const stepLightbox = useCallback(
    (delta: -1 | 1) => {
      if (previewableAttachments.length <= 1 || lightboxIndex < 0) return
      const nextIdx =
        (lightboxIndex + delta + previewableAttachments.length) % previewableAttachments.length
      const nextItem = previewableAttachments[nextIdx]
      if (nextItem) {
        setLightboxAttachmentId(nextItem.att.id)
      }
    },
    [previewableAttachments, lightboxIndex]
  )

  useEffect(() => {
    if (!activeLightboxItem || previewableAttachments.length <= 1) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        stepLightbox(-1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        stepLightbox(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeLightboxItem, previewableAttachments.length, stepLightbox])

  const handleRemoveFromLightbox = useCallback(() => {
    if (!activeLightboxItem) return
    const removeId = activeLightboxItem.att.id
    const remaining = previewableAttachments.filter((item) => item.att.id !== removeId)
    if (remaining.length > 0) {
      const nextIdx = Math.min(lightboxIndex, remaining.length - 1)
      setLightboxAttachmentId(remaining[nextIdx]?.att.id ?? null)
    } else {
      setLightboxAttachmentId(null)
    }
    onRemoveAttachment(removeId)
  }, [activeLightboxItem, previewableAttachments, lightboxIndex, onRemoveAttachment])

  const handleCopyLightboxImage = useCallback(async () => {
    if (!activeLightboxItem?.src) return
    const ok = await copyImageToClipboard(activeLightboxItem.src)
    if (!ok) {
      pushToast({
        tone: 'error',
        message: '复制图片失败：剪贴板不可用'
      })
      return
    }
    setLightboxCopied(true)
    pushToast({
      id: 'composer-lightbox-copied',
      tone: 'success',
      message: '已复制图片到剪贴板',
      durationMs: 1800
    })
    window.setTimeout(() => setLightboxCopied(false), 1600)
  }, [activeLightboxItem])

  const hasQueueableContent = Boolean(value.trim()) || attachments.length > 0
  const canEnqueue =
    Boolean(onEnqueue) &&
    isSending &&
    !isWorkflowRunning &&
    !isCompacting &&
    stagingCount === 0 &&
    hasQueueableContent
  const canSend =
    hasQueueableContent &&
    !isSending &&
    !isWorkflowRunning &&
    !isCompacting &&
    stagingCount === 0
  const isAutoModeDegraded =
    (session.mode === 'auto' && !canUseAutoMode) ||
    (session.mode === 'turbo' && !canUseTurboMode)
  const degradedModeReason =
    session.mode === 'turbo'
      ? turboModeReason ?? '远端策略禁止完全权限模式，当前执行已降级锁定，建议切换为其他模式'
      : autoModeReason ?? '远端策略禁止自动模式，当前执行已降级锁定，建议切换为「审批」或「只读」'

  // Session-level Context Window & Token Usage derived metrics
  const isContextStale = Boolean(sessionContext?.contextCompactedStale)
  const rawCtxUsed = sessionContext?.contextUsed ?? null
  const ctxUsed = isContextStale ? null : rawCtxUsed
  const ctxWindow = sessionContext?.contextWindow ?? null
  const usage = sessionContext?.usageSummary
  const effectiveCompact = useMemo(
    () => resolveEffectiveAutoCompact(sessionContext?.autoCompact, session.engine, session.model),
    [sessionContext?.autoCompact, session.engine, session.model]
  )
  const hasKnownWindow = Boolean(!isContextStale && ctxWindow && ctxWindow > 0)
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
    !isContextStale &&
    ((compactThresholdRatio !== null && contextRatio >= Math.max(0.55, compactThresholdRatio - 0.1)) ||
      (effectiveCompact.enabled &&
        effectiveCompact.maxTokens !== null &&
        ctxUsed !== null &&
        ctxUsed >= effectiveCompact.maxTokens * 0.85))

  const contextSeverity: 'normal' | 'warn' | 'danger' = isContextStale
    ? 'normal'
    : contextRatio >= 0.85 ||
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

  const compactTriggerSummary = useMemo(() => {
    if (!effectiveCompact.enabled) {
      return { label: '自动压缩：已关闭', tooltip: undefined as string | undefined }
    }
    const ratio =
      effectiveCompact.contextRatio && effectiveCompact.contextRatio > 0
        ? effectiveCompact.contextRatio
        : null
    const maxTokens =
      effectiveCompact.maxTokens && effectiveCompact.maxTokens > 0
        ? effectiveCompact.maxTokens
        : null
    const ratioPct = ratio !== null ? Math.round(ratio * 100) : null

    if (ratio === null && maxTokens === null) {
      return {
        label: '自动压缩：未设阈值',
        tooltip: '已开启自动压缩，但当前模型未配置比例或绝对上限'
      }
    }

    if (ctxWindow && ctxWindow > 0) {
      const ratioTokens = ratio !== null ? Math.round(ratio * ctxWindow) : null
      const effectiveTokens =
        ratioTokens !== null && maxTokens !== null
          ? Math.min(ratioTokens, maxTokens)
          : (maxTokens ?? ratioTokens)!
      const effectivePct = Math.round(Math.min(1, effectiveTokens / ctxWindow) * 100)
      const label = `自动压缩：≥${formatTokenCompact(effectiveTokens)} (${effectivePct}%)`

      let tooltip: string
      if (ratioTokens !== null && maxTokens !== null && ratioPct !== null) {
        tooltip = `双阈值先到者触发：窗口 ≥ ${ratioPct}% (${formatTokenCompact(ratioTokens)}) 或 用量 ≥ ${formatTokenCompact(maxTokens)}；当前在 ${formatTokenCompact(effectiveTokens)} (${effectivePct}%) 触发`
      } else if (ratioTokens !== null && ratioPct !== null) {
        tooltip = `窗口占比 ≥ ${ratioPct}% (${formatTokenCompact(ratioTokens)} / ${formatContextWindow(ctxWindow)}) 时自动压缩`
      } else {
        tooltip = `上下文用量 ≥ ${formatTokenCompact(effectiveTokens)} (${effectivePct}%) 时自动压缩`
      }
      return { label, tooltip }
    }

    if (ratioPct !== null && maxTokens !== null) {
      return {
        label: `自动压缩：≥${ratioPct}% 或 ${formatTokenCompact(maxTokens)}`,
        tooltip: '双阈值按先达到者触发自动压缩（首轮响应获取窗口上限后显示具体触发值）'
      }
    }
    if (ratioPct !== null) {
      return { label: `自动压缩：≥${ratioPct}%`, tooltip: `窗口占比 ≥ ${ratioPct}% 时自动压缩` }
    }
    return {
      label: `自动压缩：≥${formatTokenCompact(maxTokens)}`,
      tooltip: `上下文用量 ≥ ${formatTokenCompact(maxTokens)} 时自动压缩`
    }
  }, [effectiveCompact, ctxWindow])

  const contextPillLabel = isCompacting
    ? '压缩中…'
    : isContextStale
      ? '已压缩'
      : hasKnownWindow
        ? `${formatTokenCompact(ctxUsed)}/${formatContextWindow(ctxWindow)}`
        : ctxUsed && ctxUsed > 0
          ? formatTokenCompact(ctxUsed)
          : '上下文'

  const contextTooltip = isCompacting
    ? '正在创建 Checkpoint 并压缩当前会话上下文…'
    : isContextStale
      ? `已创建 Checkpoint，下轮对话后更新最新窗口占用 · 累计 ↑${formatTokenCompact(usage?.inputTokens)} ↓${formatTokenCompact(usage?.outputTokens)}（点击展开详情）`
      : hasKnownWindow
        ? `当前会话上下文：${formatTokenCompact(ctxUsed)} / ${formatContextWindow(ctxWindow)} (${contextPct}% · 精确 ${formatTokenExact(ctxUsed)} / ${formatTokenExact(ctxWindow)}) · 累计 ↑${formatTokenCompact(usage?.inputTokens)} ↓${formatTokenCompact(usage?.outputTokens)} · 缓存命中 ${((usage?.cacheHitRate ?? 0) * 100).toFixed(0)}%（点击展开详情与快捷压缩）`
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
                onClick={() => setOpenPopover(null)}
              >
                <X size={13} />
              </button>
            </div>

            <div className="ctx-pop-section">
              <div className="ctx-pop-limit-row">
                <span className="ctx-pop-label">模型上下文窗口</span>
                <span
                  className={`ctx-pop-value ${contextSeverity}`}
                  title={
                    !isContextStale && hasKnownWindow && ctxUsed !== null
                      ? `精确值：${formatTokenExact(ctxUsed)} / ${formatTokenExact(ctxWindow)} tokens`
                      : !isContextStale && ctxUsed && ctxUsed > 0
                        ? `精确值：${formatTokenExact(ctxUsed)} tokens`
                        : undefined
                  }
                >
                  {isContextStale
                    ? '已压缩（下轮对话后更新）'
                    : hasKnownWindow
                      ? `${formatTokenCompact(ctxUsed)} / ${formatContextWindow(ctxWindow)} (${contextPct}%)`
                      : ctxUsed && ctxUsed > 0
                        ? `${formatTokenCompact(ctxUsed)} tokens`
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
                    title={compactTriggerSummary.tooltip}
                  />
                )}
              </div>

              <div className="ctx-pop-subrow">
                <span
                  title={
                    !isContextStale && contextRemaining !== null
                      ? `精确剩余：${formatTokenExact(contextRemaining)} tokens`
                      : undefined
                  }
                >
                  {isContextStale
                    ? '已创建 Checkpoint，下轮对话后更新最新窗口占用'
                    : contextRemaining !== null
                      ? `剩余可用 ${formatTokenCompact(contextRemaining)}`
                      : '尚未获取到模型窗口上限'}
                </span>
                <span title={compactTriggerSummary.tooltip}>{compactTriggerSummary.label}</span>
              </div>
            </div>

            <div className="ctx-pop-metrics">
              <div className="ctx-pop-metric" title={`精确输入：${formatTokenExact(usage?.inputTokens)} tokens`}>
                <span>输入 Input</span>
                <strong>{formatTokenCompact(usage?.inputTokens)}</strong>
              </div>
              <div className="ctx-pop-metric" title={`精确输出：${formatTokenExact(usage?.outputTokens)} tokens`}>
                <span>输出 Output</span>
                <strong>{formatTokenCompact(usage?.outputTokens)}</strong>
              </div>
              <div className="ctx-pop-metric">
                <span>缓存命中</span>
                <strong>{((usage?.cacheHitRate ?? 0) * 100).toFixed(0)}%</strong>
              </div>
              <div
                className="ctx-pop-metric"
                title={
                  (usage?.reasoningTokens ?? 0) > 0
                    ? `精确思考推理：${formatTokenExact(usage?.reasoningTokens)} tokens`
                    : `精确会话合计：${formatTokenExact(usage?.totalTokens)} tokens`
                }
              >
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
                    disabled={isSending || isWorkflowRunning || isCompacting}
                    title={
                      isCompacting
                        ? '正在压缩上下文并生成 Checkpoint…'
                        : '生成 Checkpoint 并压缩当前会话上下文 (/compact)'
                    }
                    onClick={() => {
                      setOpenPopover(null)
                      void onCompactContext()
                    }}
                  >
                    {isCompacting ? <Loader2 size={12} className="spin" /> : <Minimize2 size={12} />}
                    {isCompacting ? '压缩中…' : '压缩上下文'}
                  </button>
                )}
                {onOpenSwitchEngine && (
                  <button
                    type="button"
                    disabled={isSending || isWorkflowRunning || isCompacting}
                    title="生成交接包并切换到另一引擎继续 (/switch)"
                    onClick={() => {
                      setOpenPopover(null)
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
                      setOpenPopover(null)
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
                      setOpenPopover(null)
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
        {/* Direct Engine Picker Popover (available before first message) */}
        {enginePopoverOpen && canSwitchEngineDirectly && (
          <div
            className="composer-picker-popover composer-engine-popover"
            role="listbox"
            aria-label="切换当前空会话引擎"
          >
            <div className="composer-picker-list">
              {(
                [
                  {
                    id: 'agy' as EngineId,
                    primary: 'Antigravity',
                    secondary: 'AGY',
                    description: 'Antigravity CLI (agy acp)'
                  },
                  {
                    id: 'codex' as EngineId,
                    primary: 'OpenAI Codex',
                    secondary: 'Codex',
                    description: 'Codex CLI (codex app-server)'
                  }
                ] as const
              ).map((item) => {
                const selected = session.engine === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`composer-picker-option${selected ? ' is-selected' : ''}`}
                    onClick={() => selectDirectEngine(item.id)}
                  >
                    <div className="composer-picker-option-main">
                      <div className="composer-picker-option-title">
                        <span>{item.primary}</span>
                        <span className="composer-picker-secondary-badge">{item.secondary}</span>
                      </div>
                      <div className="composer-picker-option-desc">{item.description}</div>
                    </div>
                    {selected && <Check size={13} className="composer-picker-check" />}
                  </button>
                )
              })}
            </div>
            <div className="composer-picker-footer-hint">
              未发送消息前可直接切换引擎；发送后仍可通过交接包切换
            </div>
          </div>
        )}
        {/* Antigravity-style Model Picker Popover */}
        {modelPopoverOpen && (
          <ModelPickerPopover
            engine={session.engine}
            selectedModelId={session.model}
            models={models}
            loading={modelsLoading}
            ariaLabel="切换当前会话模型"
            onSelect={selectModelId}
            onRefresh={onRefreshModels}
            onClose={() => {
              setOpenPopover(null)
              window.requestAnimationFrame(() => textareaRef.current?.focus())
            }}
          />
        )}

        {/* Antigravity-style Compact Permission Mode Popover */}
        {modePopoverOpen && (
          <div
            className="composer-picker-popover composer-mode-popover"
            role="listbox"
            aria-label="切换会话权限模式"
          >
            {isAutoModeDegraded && (
              <div className="composer-mode-degraded-note" role="status">
                <Lock size={12} style={{ flexShrink: 0 }} />
                <span>{degradedModeReason}</span>
              </div>
            )}
            <div className="composer-picker-list">
              {COMPOSER_MODES.map((item, idx) => {
                const disabled =
                  (item.id === 'auto' && !canUseAutoMode) ||
                  (item.id === 'turbo' && !canUseTurboMode)
                const disabledReason =
                  item.id === 'turbo'
                    ? turboModeReason ?? '远端策略已禁用'
                    : autoModeReason ?? '远端策略已禁用'
                const selected = session.mode === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={disabled}
                    className={`composer-picker-option composer-mode-option tone-${item.tone}${
                      selected ? ' is-selected' : ''
                    }${idx === modeHighlightIdx ? ' is-highlighted' : ''}`}
                    onMouseEnter={() => setModeHighlightIdx(idx)}
                    onClick={() => selectPermissionMode(item.id)}
                  >
                    <span className={`composer-mode-option-icon tone-${item.tone}`}>
                      {renderModeIcon(item.id, 13)}
                    </span>
                    <div className="composer-picker-option-main">
                      <div className="composer-picker-option-title">
                        <span>{item.label}</span>
                      </div>
                      <span className="composer-picker-option-desc ellipsis">
                        {disabled ? disabledReason : item.shortDescription}
                      </span>
                    </div>
                    {selected && (
                      <Check size={13} className="composer-picker-check" aria-hidden="true" />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Floating @file Autocomplete Palette */}
        {activeToken?.kind === '@' && (
          <div className="composer-popup" role="listbox" aria-label="引用项目文件">
            <div className="composer-popup-header">
              <span>引用文件 · {activeToken.query ? `匹配 "${activeToken.query}"` : '最近/项目文件'}</span>
              <span>↑↓ 选择 · ↵/Tab 插入 · Esc 关闭</span>
            </div>
            {atLoading ? (
              <div className="composer-popup-empty">
                <Loader2 size={12} className="spin" />
                <span>搜索中…</span>
              </div>
            ) : !projectId ? (
              <div className="composer-popup-empty">当前会话未绑定工作区项目</div>
            ) : atMatches.length === 0 ? (
              <div className="composer-popup-empty">
                {activeToken.query ? `无匹配 “${activeToken.query}” 的项目文件` : '未找到可引用的项目文件'}
              </div>
            ) : (
              atMatches.map((m, idx) => {
                const { fileName, dir } = splitRelPath(m.relPath)
                return (
                  <div
                    key={m.relPath}
                    ref={(el) => {
                      popupItemRefs.current[idx] = el
                    }}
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
                      <FileCode2 size={14} className="composer-popup-accent-icon" />
                      <span className="composer-popup-item-title">{fileName}</span>
                      {dir && <span className="composer-popup-item-sub">{dir}</span>}
                    </div>
                    <span className="composer-popup-kbd" aria-hidden={idx !== selectedIndex}>
                      ↵
                    </span>
                  </div>
                )
              })
            )}
          </div>
        )}

        {/* Floating / Slash Command Palette */}
        {activeToken?.kind === '/' && (
          <div className="composer-popup" role="listbox" aria-label="快捷斜杠命令">
            <div className="composer-popup-header">
              <span>快捷命令</span>
              <span>↑↓ 选择 · ↵ 执行 · Esc 关闭</span>
            </div>
            {filteredSlashCommands.length === 0 ? (
              <div className="composer-popup-empty">
                无匹配 “/{activeToken.query}” 的快捷命令
              </div>
            ) : (
              filteredSlashCommands.map((cmd, idx) => (
                <div
                  key={cmd.id}
                  ref={(el) => {
                    popupItemRefs.current[idx] = el
                  }}
                  role="option"
                  aria-disabled={cmd.disabled || undefined}
                  aria-selected={idx === selectedIndex && !cmd.disabled}
                  className={`composer-popup-item${idx === selectedIndex && !cmd.disabled ? ' selected' : ''}${
                    cmd.disabled ? ' is-disabled' : ''
                  }`}
                  onMouseEnter={() => {
                    if (!cmd.disabled) setSelectedIndex(idx)
                  }}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    applySlashSelection(cmd)
                  }}
                >
                  <div className="composer-popup-item-main">
                    <span className="composer-popup-accent-icon">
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
              ))
            )}
          </div>
        )}

        {/* Antigravity-style Unified Frame: Context Cap + Embedded Follow-up Queue + Floating Composer Card */}
        <div
          className={`composer-frame${hostContext || project ? ' has-context-cap' : ''}${
            queuedItems.length > 0 ? ' has-queue' : ''
          }${queuedItems.length > 0 && queuePaused ? ' is-queue-paused' : ''}`}
        >
          {(hostContext || project) && (
            <div className="composer-context-cap" aria-label="当前执行上下文">
              {hostContext &&
                (onOpenRemoteHost ? (
                  <button
                    type="button"
                    className={`composer-cap-item composer-cap-host tone-${hostContext.tone}`}
                    title={
                      hostContext.isRemote
                        ? `当前已连接远程主机：${hostContext.label}（点击切换或管理远程连接）`
                        : '当前运行在本机（点击连接远程主机）'
                    }
                    aria-label={
                      hostContext.isRemote
                        ? `当前执行主机：${hostContext.label}，点击切换`
                        : '当前执行主机：本机，点击连接远程主机'
                    }
                    onClick={onOpenRemoteHost}
                  >
                    {hostContext.isRemote ? (
                      <>
                        <span className={`statusbar-dot tone-${hostContext.tone}`} aria-hidden="true" />
                        <Radio size={11} strokeWidth={2} />
                      </>
                    ) : (
                      <Monitor size={12} strokeWidth={1.85} />
                    )}
                    <span className="ellipsis">{hostContext.label}</span>
                    <ChevronDown size={11} className="composer-cap-chevron" aria-hidden="true" />
                  </button>
                ) : (
                  <span
                    className={`composer-cap-item composer-cap-host is-static tone-${hostContext.tone}`}
                    title={`当前执行主机：${hostContext.label}`}
                  >
                    {hostContext.isRemote ? (
                      <>
                        <span className={`statusbar-dot tone-${hostContext.tone}`} aria-hidden="true" />
                        <Radio size={11} strokeWidth={2} />
                      </>
                    ) : (
                      <Monitor size={12} strokeWidth={1.85} />
                    )}
                    <span className="ellipsis">{hostContext.label}</span>
                  </span>
                ))}

              {project && (
                <button
                  type="button"
                  className="composer-cap-item composer-cap-project"
                  title={`点击复制项目路径：${project.rootPath}`}
                  aria-label={`复制项目路径：${project.name}`}
                  onClick={() => void onCopyProjectPath?.()}
                >
                  <Folder size={12} strokeWidth={1.85} />
                  <span className="ellipsis">{project.name}</span>
                </button>
              )}

              {project && project.vcsType !== 'none' && (
                <button
                  type="button"
                  className={`composer-cap-item composer-cap-vcs vcs-${project.vcsType}${
                    vcsDirtyCount > 0 ? ' is-dirty' : ''
                  }`}
                  title={
                    vcsDirtyCount > 0
                      ? `${project.vcsType.toUpperCase()} · ${vcsDirtyCount} 项未提交变更（点击在右侧工作台查看）`
                      : `${project.vcsType.toUpperCase()} 版本控制（点击在右侧工作台打开）`
                  }
                  aria-label={`打开 ${project.vcsType.toUpperCase()} 变更面板`}
                  onClick={() => onOpenVcsPanel?.()}
                >
                  <GitBranch size={11} strokeWidth={2} />
                  <span>{project.vcsType.toUpperCase()}</span>
                  {vcsDirtyCount > 0 && (
                    <span className="composer-cap-dirty-count">{vcsDirtyCount}</span>
                  )}
                </button>
              )}
            </div>
          )}

          {/* Collapsible Per-Session Follow-up Queue Bar (P7.2, integrated inside composer-frame) */}
          {queuedItems.length > 0 && (
            <div
              className={`composer-queue-bar${queuePaused ? ' is-paused' : ''}${
                queueCollapsed ? ' is-collapsed' : ''
              }`}
              role="region"
              aria-label="待发追问队列"
            >
              <div className="composer-queue-header">
                <button
                  type="button"
                  className="composer-queue-toggle"
                  aria-expanded={!queueCollapsed}
                  onClick={() => setQueueCollapsed((v) => !v)}
                >
                  {queueCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  <ListPlus size={12} className="composer-queue-icon" />
                  <strong>待发队列 ({queuedItems.length})</strong>
                  {queuePaused && (
                    <span className="composer-queue-paused-pill">
                      <AlertTriangle size={10} />
                      <span>已暂停</span>
                    </span>
                  )}
                </button>

                <div className="composer-queue-header-actions">
                  {queuePaused && onResumeQueue && (
                    <button
                      type="button"
                      className="composer-queue-resume-btn"
                      title="解除暂停并恢复队列自动发送"
                      onClick={() => void onResumeQueue()}
                    >
                      <Play size={10} fill="currentColor" />
                      <span>恢复自动发送</span>
                    </button>
                  )}
                  {onClearQueue && (
                    <button
                      type="button"
                      className="ghost composer-queue-clear-btn"
                      title="清空当前会话全部待发追问"
                      onClick={onClearQueue}
                    >
                      清空
                    </button>
                  )}
                </div>
              </div>

              {queuePaused && (
                <div className="composer-queue-pause-banner" role="status">
                  <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                  <span className="ellipsis" title={queuePaused.reason}>
                    {queuePaused.reason}
                  </span>
                </div>
              )}

              {!queueCollapsed && (
                <div className="composer-queue-list">
                  {queuedItems.map((item, idx) => {
                    const isEditing = editingQueueItemId === item.id
                    const isInterrupting = interruptingQueueItemId === item.id
                    const attCount = item.attachments?.length ?? 0
                    const attTitle =
                      attCount > 0
                        ? item.attachments!.map((a) => a.fileName).join('、')
                        : undefined
                    return (
                      <div
                        key={item.id}
                        className={`composer-queue-item${isEditing ? ' is-editing' : ''}`}
                      >
                        <span className="composer-queue-index">#{idx + 1}</span>
                        {isEditing ? (
                          <div className="composer-queue-edit-wrap">
                            <textarea
                              className="composer-queue-edit-input"
                              rows={2}
                              autoFocus
                              value={editingQueueText}
                              aria-label={`编辑第 ${idx + 1} 条待发追问`}
                              onChange={(e) => setEditingQueueText(e.target.value)}
                              onCompositionStart={() => {
                                queueEditComposingRef.current = true
                              }}
                              onCompositionEnd={() => {
                                queueEditComposingRef.current = false
                              }}
                              onKeyDown={(e) => {
                                if (
                                  queueEditComposingRef.current ||
                                  e.nativeEvent.isComposing ||
                                  e.keyCode === 229
                                ) {
                                  return
                                }
                                if (e.key === 'Escape') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  cancelEditingQueueItem()
                                } else if (
                                  e.key === 'Enter' &&
                                  (!e.shiftKey || e.ctrlKey || e.metaKey)
                                ) {
                                  e.preventDefault()
                                  commitEditingQueueItem(item)
                                }
                              }}
                            />
                            <div className="composer-queue-edit-actions">
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                title="保存修改 (Enter)"
                                aria-label="保存修改"
                                onClick={() => commitEditingQueueItem(item)}
                              >
                                <Check size={12} style={{ color: 'var(--green)' }} />
                              </button>
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                title="取消编辑 (Esc)"
                                aria-label="取消编辑"
                                onClick={cancelEditingQueueItem}
                              >
                                <X size={12} />
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div
                              className="composer-queue-item-body"
                              title={item.text || attTitle || ''}
                              onDoubleClick={() => startEditingQueueItem(item)}
                            >
                              <span className="composer-queue-item-text">
                                {item.text || '（仅图片附件）'}
                              </span>
                              {attCount > 0 && (
                                <span
                                  className="composer-queue-att-badge"
                                  title={`附件：${attTitle}`}
                                >
                                  <Paperclip size={10} />
                                  <span>{attCount}</span>
                                </span>
                              )}
                            </div>

                            <div className="composer-queue-item-actions">
                              {onInterruptAndSendQueueItem && (
                                <button
                                  type="button"
                                  className="composer-queue-cutin-btn"
                                  disabled={
                                    isWorkflowRunning ||
                                    isCompacting ||
                                    interruptingQueueItemId !== null
                                  }
                                  title={
                                    isSending
                                      ? '中止当前生成并立即发送此条追问'
                                      : '立即发送此条追问'
                                  }
                                  aria-label={
                                    isSending ? '中止当前并立即发送' : '立即发送此条追问'
                                  }
                                  onClick={() => void onInterruptAndSendQueueItem(item.id)}
                                >
                                  {isInterrupting ? (
                                    <Loader2 size={11} className="spin" />
                                  ) : (
                                    <Zap size={11} />
                                  )}
                                  <span>{isSending ? '插队发' : '立即发'}</span>
                                </button>
                              )}
                              {onUpdateQueueItem && (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm"
                                  title="编辑文本"
                                  aria-label="编辑队列项"
                                  onClick={() => startEditingQueueItem(item)}
                                >
                                  <Pencil size={11} />
                                </button>
                              )}
                              {onMoveQueueItem && (
                                <>
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn-sm"
                                    disabled={idx === 0}
                                    title="上移"
                                    aria-label="上移队列项"
                                    onClick={() => onMoveQueueItem(idx, idx - 1)}
                                  >
                                    <ChevronUp size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn-sm"
                                    disabled={idx === queuedItems.length - 1}
                                    title="下移"
                                    aria-label="下移队列项"
                                    onClick={() => onMoveQueueItem(idx, idx + 1)}
                                  >
                                    <ChevronDown size={12} />
                                  </button>
                                </>
                              )}
                              {onRemoveQueueItem && (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm composer-queue-delete-btn"
                                  title="删除此条"
                                  aria-label="删除队列项"
                                  onClick={() => onRemoveQueueItem(item.id)}
                                >
                                  <Trash2 size={11} />
                                </button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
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

          {/* Live Generating / Orchestrating / Compacting Status Strip */}
          {(isSending || isWorkflowRunning || isCompacting) && (
            <div className="composer-status-strip" role="status">
              <div className="composer-status-strip-main">
                <Loader2 size={12} className="spin composer-status-spinner" />
                <span className="ellipsis">
                  {isSending
                    ? aborting
                      ? '正在中断生成…'
                      : onEnqueue
                        ? '正在生成中 · 可继续输入并加入待发队列（Shift+Enter 换行）'
                        : '正在生成中 · 点击停止可中断（Enter 可继续起草换行）'
                    : isCompacting
                      ? '正在压缩上下文并生成 Checkpoint…'
                      : '跨 Agent 编排运行中 · 完成后方可发送'}
                </span>
              </div>
              {isSending && (
                <button
                  type="button"
                  className="composer-status-stop-btn"
                  disabled={aborting}
                  onClick={() => void handleAbortClick()}
                >
                  {aborting ? <Loader2 size={11} className="spin" /> : <Square size={10} fill="currentColor" />}
                  <span>{aborting ? '中断中…' : '停止'}</span>
                </button>
              )}
            </div>
          )}

          {/* Staged Image Thumbnails & Referenced @file Chips */}
          {(attachments.length > 0 || stagingCount > 0 || referencedFiles.length > 0) && (
            <div className="composer-chips-bar">
              {stagingCount > 0 && (
                <div
                  className="composer-attachment-chip composer-attachment-staging"
                  role="status"
                  aria-live="polite"
                >
                  <Loader2 size={13} className="spin composer-status-spinner" />
                  <span>
                    {stagingCount > 1 ? `加载附件中… (${stagingCount})` : '加载附件中…'}
                  </span>
                </div>
              )}

              {attachments.map((att) => {
                const thumb = previewUrls[att.id]
                return (
                  <div key={att.id} className="composer-attachment-chip" title={att.fileName}>
                    <button
                      type="button"
                      className="composer-attachment-preview-trigger"
                      disabled={!thumb}
                      title={
                        thumb
                          ? `点击查看大图：${att.fileName} (${formatHandoffBytes(att.size)})`
                          : att.fileName
                      }
                      onClick={() => {
                        if (thumb) setLightboxAttachmentId(att.id)
                      }}
                    >
                      {thumb ? (
                        <img src={thumb} alt={att.fileName} className="composer-attachment-thumb" />
                      ) : (
                        <ImagePlus size={14} className="composer-attachment-fallback-icon" />
                      )}
                      <span className="ellipsis composer-attachment-name">{att.fileName}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title="移除附件"
                      aria-label={`移除附件 ${att.fileName}`}
                      onClick={() => onRemoveAttachment(att.id)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                )
              })}

              {referencedFiles.map((relPath) => (
                <div key={relPath} className="composer-file-chip-wrap" title={relPath}>
                  <button
                    type="button"
                    className="composer-file-chip"
                    title={`点击在右侧工作台预览 ${relPath}`}
                    onClick={() => onOpenFilePreview?.(relPath)}
                  >
                    <FileCode2 size={12} />
                    <span>{splitRelPath(relPath).fileName}</span>
                  </button>
                  <button
                    type="button"
                    className="composer-file-chip-remove"
                    title={`移除引用 @${relPath}`}
                    aria-label={`移除引用 ${relPath}`}
                    onClick={() => onChange(removeReferencedFileFromText(value, relPath))}
                  >
                    <X size={11} />
                  </button>
                </div>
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
            onClick={(e) => {
              browsingHistoryUneditedRef.current = false
              updateCaretToken(value, e.currentTarget.selectionStart ?? value.length)
            }}
            onKeyUp={(e) => {
              if (composingRef.current) return
              if (
                e.key === 'ArrowLeft' ||
                e.key === 'ArrowRight' ||
                e.key === 'Home' ||
                e.key === 'End' ||
                (!activeToken && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
              ) {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                  browsingHistoryUneditedRef.current = false
                }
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

          {/* Bottom Micro-Toolbar (Antigravity-inspired clean inline triggers) */}
          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              {/* Attach Image */}
              <button
                type="button"
                className="composer-tool-btn composer-tool-icon"
                title="添加图片附件（也支持直接 Ctrl+V 粘贴或拖入）"
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus size={14} />
              </button>

              {/* Quick @file trigger */}
              <button
                type="button"
                className="composer-tool-btn composer-tool-icon"
                title="引用项目文件 (@)"
                disabled={!projectId}
                onClick={insertAtTrigger}
              >
                <AtSign size={14} />
              </button>

              {/* Inline Engine Trigger (direct switch on empty session; handoff switch after first turn) */}
              {(canSwitchEngineDirectly || onOpenSwitchEngine) && (
                <button
                  type="button"
                  className={`composer-picker-trigger composer-engine-trigger engine-${session.engine}${
                    enginePopoverOpen ? ' open' : ''
                  }`}
                  aria-haspopup={canSwitchEngineDirectly ? 'listbox' : 'dialog'}
                  aria-expanded={canSwitchEngineDirectly ? enginePopoverOpen : undefined}
                  disabled={isSending || isWorkflowRunning || isCompacting}
                  title={
                    canSwitchEngineDirectly
                      ? `切换引擎（当前：${session.engine === 'agy' ? 'Antigravity' : 'Codex'}，首条消息前可直接更改）`
                      : `当前引擎：${session.engine === 'agy' ? 'Antigravity' : 'Codex'}（点击通过交接包切换引擎）`
                  }
                  onClick={toggleEnginePopover}
                >
                  <span className="composer-engine-dot" aria-hidden="true" />
                  <span className="composer-picker-primary">
                    {session.engine === 'agy' ? 'AGY' : 'Codex'}
                  </span>
                  {canSwitchEngineDirectly ? (
                    <ChevronDown
                      size={11}
                      className={`composer-picker-chevron${enginePopoverOpen ? ' open' : ''}`}
                      aria-hidden="true"
                    />
                  ) : (
                    <ArrowLeftRight size={11} className="composer-picker-chevron" aria-hidden="true" />
                  )}
                </button>
              )}

              {/* Inline Model Picker Trigger */}
              <button
                type="button"
                className={`composer-picker-trigger composer-model-trigger${modelPopoverOpen ? ' open' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={modelPopoverOpen}
                title={`切换模型（当前：${session.model ?? `默认模型 (${session.engine.toUpperCase()})`}）`}
                onClick={toggleModelPopover}
              >
                {session.model ? (
                  <ModelBrandIcon brand={modelTriggerBrand} size={13} />
                ) : (
                  <Sparkles
                    size={13}
                    className={`composer-model-sparkle ${session.engine}`}
                    aria-hidden="true"
                  />
                )}
                <span className="composer-picker-primary ellipsis">{modelDisplay.primary}</span>
                {modelDisplay.secondary &&
                  !((canSwitchEngineDirectly || onOpenSwitchEngine) && modelDisplay.isDefault) && (
                    <span className="composer-picker-secondary">{modelDisplay.secondary}</span>
                  )}
                <ChevronDown
                  size={12}
                  className={`composer-picker-chevron${modelPopoverOpen ? ' open' : ''}`}
                  aria-hidden="true"
                />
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
                <span className="composer-workflow-label">编排</span>
                {workflowBadgeCount > 0 && (
                  <span className="badge composer-badge-compact">{workflowBadgeCount}</span>
                )}
              </button>
            </div>

            <div className="composer-toolbar-right">
              {/* Compact Inline Permission Mode Trigger (Antigravity-style) */}
              <button
                type="button"
                className={`composer-picker-trigger composer-mode-trigger tone-${modeMeta.tone}${
                  isAutoModeDegraded ? ' is-degraded' : ''
                }${modePopoverOpen ? ' open' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={modePopoverOpen}
                title={
                  isAutoModeDegraded
                    ? `权限模式：${modeMeta.label}（${degradedModeReason}，点击可切换）`
                    : `权限模式：${modeMeta.label}（${modeMeta.shortDescription}，点击切换）`
                }
                onClick={toggleModePopover}
              >
                {renderModeIcon(session.mode, 13)}
                <span className="composer-picker-primary">{modeMeta.label}</span>
                {isAutoModeDegraded && (
                  <span className="composer-mode-degraded-badge">
                    <Lock size={10} aria-hidden="true" />
                    <span>降级锁定</span>
                  </span>
                )}
                <ChevronDown
                  size={11}
                  className={`composer-picker-chevron${modePopoverOpen ? ' open' : ''}`}
                  aria-hidden="true"
                />
              </button>

              {/* Session-Level Context Window & Usage Pill */}
              <button
                type="button"
                className={`composer-context-pill ${contextSeverity} ${contextPopoverOpen ? 'open' : ''}`}
                title={contextTooltip}
                onClick={toggleContextPopover}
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

              {(contextSeverity !== 'normal' || isCompacting) && onCompactContext && (
                <button
                  type="button"
                  className={`composer-compact-quick-btn${isCompacting ? ' is-compacting' : ''}`}
                  disabled={isSending || isWorkflowRunning || isCompacting}
                  title={
                    isCompacting
                      ? '正在压缩上下文并生成 Checkpoint…'
                      : '上下文接近上限，一键压缩释放窗口 (/compact)'
                  }
                  onClick={() => void onCompactContext()}
                >
                  {isCompacting ? <Loader2 size={12} className="spin" /> : <Minimize2 size={12} />}
                  <span className="composer-compact-label">{isCompacting ? '压缩中…' : '压缩'}</span>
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
                <div className="composer-running-actions">
                  {onEnqueue && !isWorkflowRunning && !isCompacting && (
                    <button
                      type="button"
                      className="composer-enqueue-btn"
                      disabled={!canEnqueue}
                      title={
                        stagingCount > 0
                          ? '正在暂存图片附件，请稍候完成后加入队列'
                          : !hasQueueableContent
                            ? '输入追问内容或添加图片后可一键加入待发队列'
                            : sendOnEnter
                              ? '加入待发队列 (Enter / Ctrl+Enter)'
                              : '加入待发队列 (Ctrl+Enter)'
                      }
                      aria-label="加入待发队列"
                      onClick={() => void onEnqueue()}
                    >
                      <ListPlus size={13} />
                      <span className="composer-enqueue-label">加入队列</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`composer-send-btn stop${aborting ? ' is-aborting' : ''}`}
                    disabled={aborting}
                    title={aborting ? '正在中断生成…' : '停止生成'}
                    aria-label={aborting ? '正在中断生成' : '停止生成'}
                    onClick={() => void handleAbortClick()}
                  >
                    {aborting ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Square size={12} fill="currentColor" />
                    )}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="composer-send-btn"
                  disabled={!canSend}
                  title={
                    stagingCount > 0
                      ? '正在暂存图片附件，请稍候完成后发送'
                      : isWorkflowRunning
                        ? '当前会话正在执行跨 Agent 编排，完成后方可发送'
                        : isCompacting
                          ? '正在压缩上下文，完成后方可发送'
                          : sendOnEnter
                            ? '发送 (Enter)'
                            : '发送 (Ctrl+Enter)'
                  }
                  aria-label="发送消息"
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

      {/* Image Attachment Lightbox Preview (mounted outside .composer-shell container-type) */}
      <ModalShell
        open={Boolean(activeLightboxItem)}
        onClose={() => setLightboxAttachmentId(null)}
        ariaLabel={
          activeLightboxItem ? `预览附件图片：${activeLightboxItem.att.fileName}` : '预览附件图片'
        }
        cardClassName="composer-lightbox-card"
      >
        {activeLightboxItem && (
          <>
            <div className="panel-header composer-lightbox-header">
              <div className="composer-lightbox-title-group">
                <strong className="ellipsis">{activeLightboxItem.att.fileName}</strong>
                <span className="badge">{formatHandoffBytes(activeLightboxItem.att.size)}</span>
                {previewableAttachments.length > 1 && (
                  <span className="badge">
                    {lightboxIndex + 1} / {previewableAttachments.length}
                  </span>
                )}
              </div>
              <div className="composer-lightbox-actions">
                {previewableAttachments.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="icon-btn"
                      title="上一张 (←)"
                      aria-label="上一张附件图片"
                      onClick={() => stepLightbox(-1)}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="下一张 (→)"
                      aria-label="下一张附件图片"
                      onClick={() => stepLightbox(1)}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="ghost composer-lightbox-copy-btn"
                  title="复制图片到剪贴板"
                  onClick={() => void handleCopyLightboxImage()}
                >
                  {lightboxCopied ? (
                    <>
                      <Check size={12} style={{ color: 'var(--green)' }} />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy size={12} />
                      <span>复制图片</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  className="danger composer-lightbox-remove-btn"
                  title="从当前草稿移除此附件"
                  onClick={handleRemoveFromLightbox}
                >
                  <Trash2 size={12} />
                  <span>移除</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭 (Esc)"
                  aria-label="关闭图片预览"
                  onClick={() => setLightboxAttachmentId(null)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="composer-lightbox-body">
              <img
                src={activeLightboxItem.src}
                alt={activeLightboxItem.att.fileName}
                className="composer-lightbox-img"
              />
            </div>
          </>
        )}
      </ModalShell>
    </div>
  )
}
