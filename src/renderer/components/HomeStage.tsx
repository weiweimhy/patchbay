import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  Code2,
  CornerDownRight,
  Cpu,
  FileCode2,
  FileSearch,
  Flame,
  Folder,
  FolderOpen,
  GitBranch,
  Hand,
  History,
  ListChecks,
  Loader2,
  Network,
  Plus,
  Radio,
  SearchCheck,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Target,
  Users,
  Wrench,
  X,
  Zap
} from 'lucide-react'
import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import type { FileSearchMatch, Project, RecentProjectEntry } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { confirmAction } from '../stores/dialogStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { getLocalPathForFile, hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import { useComposerCatalog } from '../hooks/useComposerCatalog'
import {
  applyCollaborationModeToPrompt,
  getCollaborationModesForEngine,
  resolveCollaborationMode,
  SINGLE_AGENT_MODE,
  type CollaborationModeIcon
} from '../utils/collaborationModes'
import {
  buildAtMentionItems,
  buildSkillPaletteItems,
  buildSlashPaletteItems,
  detectComposerToken,
  prepareTriggerInsertion,
  type AtMentionItem,
  type ComposerActiveToken,
  type ComposerTriggerKind,
  type SlashPaletteItem
} from '../utils/composerCompletionHelpers'
import {
  extractClipboardImageFiles,
  extractReferencedFiles,
  findFirstEnabledIndex,
  findNextEnabledIndex,
  formatHandoffBytes,
  MAX_IMAGE_ATTACHMENT_BYTES,
  removeReferencedFileFromText,
  validateImageAttachments
} from '../utils/composerHelpers'
import { primeSessionAttachmentPreview } from '../utils/attachmentPreviewCache'
import {
  COMPOSER_MODES,
  detectModelBrand,
  getComposerModeMeta,
  resolveModelDisplay
} from '../utils/composerPickerHelpers'
import {
  collectKnownModelsForEngine,
  extractDroppedLocalPath,
  formatShortPath,
  normalizeProjectPathKey,
  resolveInitialQuickLaunchPrefs,
  selectDisplayRecentProjects
} from '../utils/homeStageHelpers'
import { formatPrimaryShortcut } from '../utils/layoutClamp'
import { summarizeProbeReadiness } from '../utils/onboardingHelpers'
import { BrandMark } from './BrandMark'
import { ComposerCompletionPopup } from './ComposerCompletionPopup'
import { ComposerPlusMenu } from './ComposerPlusMenu'
import { ModelBrandIcon, ModelPickerPopover } from './ModelPickerPopover'

interface PendingQuickImage {
  id: string
  fileName: string
  mimeType: string
  dataUrl: string
  sizeBytes: number
}

const STARTER_CHIPS = [
  {
    id: 'arch',
    icon: FileSearch,
    label: '梳理项目架构',
    title: '快速了解目录结构、核心入口与关键数据流',
    prompt: '请帮我梳理当前项目的目录结构、核心模块职责和主要入口文件，用简明列表说明。'
  },
  {
    id: 'diff',
    icon: GitBranch,
    label: '审查未提交改动',
    title: '检查工作区 diff 的潜在 bug、边界风险与改进点',
    prompt: '请检查当前工作区的未提交改动，按风险级别指出潜在问题、边界遗漏和改进建议。'
  },
  {
    id: 'fix',
    icon: Code2,
    label: '定位并修复问题',
    title: '结合日志或报错追踪根因并给出最小修改方案',
    prompt: '帮我定位一个问题：'
  },
  {
    id: 'test',
    icon: Sparkles,
    label: '补充关键单测',
    title: '针对核心边界逻辑补齐高价值自动化测试',
    prompt: '请查看当前项目核心模块并识别最值得补齐的边界单元测试场景。'
  }
] as const

function inferImageMimeType(file: File): string {
  if (file.type && file.type.startsWith('image/')) return file.type
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    default:
      return 'image/png'
  }
}

function splitRelPath(relPath: string): { fileName: string; dir: string } {
  const normalized = relPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return { fileName: normalized, dir: '' }
  return { fileName: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}

export interface HomeStageProps {
  activeProject: Project | null
  onRestoreDraft?: (text: string, sessionId: string) => void
}

export const HomeStage: React.FC<HomeStageProps> = ({ activeProject, onRestoreDraft }) => {
  const {
    projects,
    sessions,
    settings,
    probe,
    selectProject,
    addProject,
    addProjectViaDialog,
    createSession,
    updateSettings,
    setOnboardingOpen,
    setCliHistoryImportOpen
  } = useWorkspaceStore()
  const modelsBySession = useChatStore((s) => s.modelsBySession)
  const modelsByEngine = useChatStore((s) => s.modelsByEngine)
  const modelsLoadingByEngine = useChatStore((s) => s.modelsLoadingByEngine)
  const loadEngineModels = useChatStore((s) => s.loadEngineModels)
  const sendPrompt = useChatStore((s) => s.sendPrompt)
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const caps = useRemoteCapabilities()
  const isLocalElectron = hasLocalIpcBridge()

  const activeProjectVcsCount = useWorkbenchStore((s) =>
    activeProject ? s.byProject[activeProject.id]?.vcsStatus.length ?? 0 : 0
  )

  const platformHint = useMemo(
    () => (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : ''),
    []
  )

  // --- Zero-project Hero state ---
  const [splitMenuOpen, setSplitMenuOpen] = useState(false)
  const [manualPathOpen, setManualPathOpen] = useState(false)
  const [manualPathDraft, setManualPathDraft] = useState('')
  const [addingPath, setAddingPath] = useState(false)
  const [folderDropActive, setFolderDropActive] = useState(false)
  const splitGroupRef = useRef<HTMLDivElement | null>(null)
  const manualPathInputRef = useRef<HTMLInputElement | null>(null)
  const folderDragDepthRef = useRef(0)

  // --- Has-project Quick Launcher state ---
  const initialPrefs = useMemo(
    () =>
      resolveInitialQuickLaunchPrefs({
        settings,
        activeProject,
        probe,
        canUseAutoMode: caps.canUseAutoMode,
        canUseTurboMode: caps.canUseTurboMode
      }),
    [settings, activeProject, probe, caps.canUseAutoMode, caps.canUseTurboMode]
  )

  const [quickPrompt, setQuickPrompt] = useState('')
  const [quickEngine, setQuickEngine] = useState<EngineId>(initialPrefs.engine)
  const [quickMode, setQuickMode] = useState<UnifiedMode>(initialPrefs.mode)
  const [quickModel, setQuickModel] = useState<string | null>(initialPrefs.model)
  const [engineTouched, setEngineTouched] = useState(false)
  const [modeTouched, setModeTouched] = useState(false)
  const [modelTouched, setModelTouched] = useState(false)
  const [quickLaunching, setQuickLaunching] = useState(false)
  const [quickCollabModeId, setQuickCollabModeId] = useState<string>(SINGLE_AGENT_MODE.id)
  const [openPopover, setOpenPopover] = useState<'plus' | 'collab' | 'mode' | 'model' | 'project' | null>(null)
  const [pendingImages, setPendingImages] = useState<PendingQuickImage[]>([])
  const [imageDropActive, setImageDropActive] = useState(false)
  const [atToken, setAtToken] = useState<ComposerActiveToken | null>(null)
  const [atMatches, setAtMatches] = useState<FileSearchMatch[]>([])
  const [atLoading, setAtLoading] = useState(false)
  const [atSelectedIdx, setAtSelectedIdx] = useState(0)

  const quickCardRef = useRef<HTMLDivElement | null>(null)
  const projectSwitcherRef = useRef<HTMLDivElement | null>(null)
  const quickTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const quickFileInputRef = useRef<HTMLInputElement | null>(null)
  const quickPopupItemRefs = useRef<Array<HTMLDivElement | null>>([])
  const quickComposingRef = useRef(false)
  const atReqSeqRef = useRef(0)
  const prevProjectIdRef = useRef<string | null>(activeProject?.id ?? null)
  const prevNonPlanModeRef = useRef<UnifiedMode>(
    initialPrefs.mode === 'read-only' ? 'approve-edits' : initialPrefs.mode
  )

  const {
    catalog: quickCatalog,
    loading: quickCatalogLoading,
    refresh: refreshQuickCatalog
  } = useComposerCatalog(quickEngine, activeProject?.id)

  const activeProjectWorkbench = useWorkbenchStore((s) =>
    activeProject ? s.byProject[activeProject.id] : undefined
  )
  const quickOpenTabPaths = useMemo(() => {
    if (!activeProjectWorkbench?.tabs) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const tab of activeProjectWorkbench.tabs) {
      if ((tab.kind === 'preview' || tab.kind === 'diff') && tab.relPath && !seen.has(tab.relPath)) {
        seen.add(tab.relPath)
        out.push(tab.relPath)
      }
    }
    return out
  }, [activeProjectWorkbench?.tabs])
  const quickVcsFiles = activeProjectWorkbench?.vcsStatus ?? []
  const activeProjectVcsBranch = activeProjectWorkbench?.vcsBranch ?? null

  useEffect(() => {
    if (quickMode !== 'read-only') {
      prevNonPlanModeRef.current = quickMode
    }
  }, [quickMode])

  const syncQuickTextareaHeight = useCallback(() => {
    const el = quickTextareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(240, Math.max(46, el.scrollHeight))
    el.style.height = `${nextHeight}px`
  }, [])

  useEffect(() => {
    syncQuickTextareaHeight()
  }, [quickPrompt, syncQuickTextareaHeight])

  // Sync async settings / probe / project defaults into Quick Launcher (fixes P0 bug!)
  useEffect(() => {
    const nextProjectId = activeProject?.id ?? null
    if (prevProjectIdRef.current !== nextProjectId) {
      prevProjectIdRef.current = nextProjectId
      setEngineTouched(false)
      setModeTouched(false)
      setModelTouched(false)
      setQuickModel(initialPrefs.model)
      setAtToken(null)
      setAtMatches([])
      setOpenPopover(null)
      setQuickCollabModeId(SINGLE_AGENT_MODE.id)
      setQuickEngine(initialPrefs.engine)
      setQuickMode(initialPrefs.mode)
      return
    }
    if (!engineTouched) {
      setQuickEngine(initialPrefs.engine)
    }
    if (!modeTouched) {
      setQuickMode(initialPrefs.mode)
    }
    if (!modelTouched) {
      setQuickModel(initialPrefs.model)
    }
  }, [
    activeProject?.id,
    initialPrefs.engine,
    initialPrefs.mode,
    initialPrefs.model,
    engineTouched,
    modeTouched,
    modelTouched
  ])

  // Enforce remote auto/turbo-mode guard dynamically
  useEffect(() => {
    if (!caps.canUseAutoMode && (quickMode === 'auto' || quickMode === 'turbo')) {
      setQuickMode('approve-edits')
    } else if (!caps.canUseTurboMode && quickMode === 'turbo') {
      setQuickMode('auto')
    }
  }, [caps.canUseAutoMode, caps.canUseTurboMode, quickMode])

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!splitMenuOpen && !openPopover) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (splitMenuOpen && splitGroupRef.current && !splitGroupRef.current.contains(target)) {
        setSplitMenuOpen(false)
      }
      if (openPopover === 'project') {
        if (projectSwitcherRef.current && !projectSwitcherRef.current.contains(target)) {
          setOpenPopover(null)
        }
      } else if (
        openPopover &&
        quickCardRef.current &&
        !quickCardRef.current.contains(target) &&
        !(target instanceof Element && target.closest('[data-model-picker-submenu="true"]'))
      ) {
        setOpenPopover(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[aria-modal="true"], .modal-backdrop')) return
        if (splitMenuOpen) {
          e.stopPropagation()
          setSplitMenuOpen(false)
        } else if (openPopover) {
          e.stopPropagation()
          setOpenPopover(null)
        }
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [splitMenuOpen, openPopover])

  // Ensure models are discovered for the selected Quick Launcher engine
  useEffect(() => {
    void loadEngineModels(quickEngine)
  }, [quickEngine, loadEngineModels])

  // Refresh/ensure models if user opens model picker while list is still empty
  useEffect(() => {
    if (openPopover === 'model') {
      void loadEngineModels(quickEngine)
    }
  }, [openPopover, quickEngine, loadEngineModels])

  // Focus manual path input when expanded
  useEffect(() => {
    if (manualPathOpen) {
      window.requestAnimationFrame(() => manualPathInputRef.current?.focus())
    }
  }, [manualPathOpen])

  // Workspace-wide @file + @folder search for Quick Launcher
  useEffect(() => {
    if (!activeProject || atToken?.kind !== '@') {
      setAtMatches([])
      setAtLoading(false)
      return
    }
    const reqId = ++atReqSeqRef.current
    setAtLoading(true)
    const timer = window.setTimeout(() => {
      void transport
        .searchProjectFiles(activeProject.id, atToken.query, 24, { includeDirectories: true })
        .then((matches) => {
          if (reqId !== atReqSeqRef.current) return
          setAtMatches(matches)
        })
        .catch(() => {
          if (reqId !== atReqSeqRef.current) return
          setAtMatches([])
        })
        .finally(() => {
          if (reqId === atReqSeqRef.current) setAtLoading(false)
        })
    }, 80)
    return () => window.clearTimeout(timer)
  }, [activeProject, atToken])

  const quickAtItems = useMemo<AtMentionItem[]>(() => {
    if (atToken?.kind !== '@') return []
    return buildAtMentionItems({
      query: atToken.query,
      engine: quickEngine,
      fileMatches: atMatches,
      openTabPaths: quickOpenTabPaths,
      vcsFiles: quickVcsFiles,
      rules: quickCatalog?.rules ?? [],
      skills: quickCatalog?.skills ?? []
    })
  }, [atToken, quickEngine, atMatches, quickOpenTabPaths, quickVcsFiles, quickCatalog])

  const quickSlashItems = useMemo<SlashPaletteItem[]>(() => {
    if (atToken?.kind === '/') {
      return buildSlashPaletteItems({
        query: atToken.query,
        engine: quickEngine,
        workbenchCommands: [
          {
            id: 'readonly',
            command: '/readonly',
            label: '切换至只读模式',
            description: '新建会话锁定只读分析与规划权限',
            keywords: ['readonly', 'ro', '只读', 'plan']
          },
          {
            id: 'approve',
            command: '/approve',
            label: '切换至审批模式',
            description: '修改文件或执行命令前人工确认',
            keywords: ['approve', '审批', 'confirm']
          },
          {
            id: 'auto',
            command: '/auto',
            label: '切换至自动模式',
            description: caps.canUseAutoMode
              ? '允许工作区内自动执行修改与常规命令'
              : caps.autoModeReason ?? '远端策略已禁用',
            keywords: ['auto', '自动'],
            disabled: !caps.canUseAutoMode
          },
          {
            id: 'turbo',
            command: '/turbo',
            label: '切换至完全权限',
            description: caps.canUseTurboMode
              ? '无沙箱跳过全部审批，直接执行'
              : caps.turboModeReason ?? '远端策略已禁用',
            keywords: ['turbo', 'yolo', '完全权限', '全放行'],
            disabled: !caps.canUseTurboMode
          },
          {
            id: 'model',
            command: '/model',
            label: '切换会话模型',
            description: '打开模型与推理档位选择菜单',
            keywords: ['model', '模型', 'effort']
          },
          {
            id: 'clear',
            command: '/clear',
            label: '清空输入框',
            description: '清除当前输入框内容',
            keywords: ['clear', '清空']
          }
        ],
        catalog: quickCatalog
      })
    }
    if (atToken?.kind === '$') {
      return buildSkillPaletteItems({
        query: atToken.query,
        engine: quickEngine,
        catalog: quickCatalog
      })
    }
    return []
  }, [
    atToken,
    quickEngine,
    quickCatalog,
    caps.canUseAutoMode,
    caps.autoModeReason,
    caps.canUseTurboMode,
    caps.turboModeReason
  ])

  useEffect(() => {
    if (atToken?.kind === '/' || atToken?.kind === '$') {
      setAtSelectedIdx(findFirstEnabledIndex(quickSlashItems))
    } else if (atToken?.kind === '@') {
      setAtSelectedIdx(quickAtItems.length > 0 ? 0 : -1)
    } else {
      setAtSelectedIdx(0)
    }
  }, [atToken?.kind, atToken?.query, quickSlashItems, quickAtItems.length])

  useEffect(() => {
    if (!atToken || atSelectedIdx < 0) return
    quickPopupItemRefs.current[atSelectedIdx]?.scrollIntoView?.({ block: 'nearest' })
  }, [atToken, atSelectedIdx])

  const readiness = useMemo(() => summarizeProbeReadiness(probe), [probe])
  const recentProjects = useMemo(
    () => selectDisplayRecentProjects(settings?.recentProjects, projects, 5),
    [settings?.recentProjects, projects]
  )
  const knownModels = useMemo<ModelOption[]>(
    () => collectKnownModelsForEngine(quickEngine, sessions, modelsBySession, modelsByEngine),
    [quickEngine, sessions, modelsBySession, modelsByEngine]
  )
  const quickModelsLoading = Boolean(modelsLoadingByEngine[quickEngine])
  const modelDisplay = useMemo(
    () => resolveModelDisplay(quickModel, knownModels, quickEngine),
    [quickModel, knownModels, quickEngine]
  )
  const modelTriggerBrand = useMemo(
    () =>
      quickModel
        ? detectModelBrand(quickModel, modelDisplay.primary, quickEngine)
        : 'default',
    [quickModel, modelDisplay.primary, quickEngine]
  )
  const referencedFiles = useMemo(() => extractReferencedFiles(quickPrompt), [quickPrompt])

  const handleOpenManualPath = async () => {
    const trimmed = manualPathDraft.trim()
    if (!trimmed || addingPath) return
    setAddingPath(true)
    try {
      await addProject(trimmed)
      setManualPathDraft('')
      setManualPathOpen(false)
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `打开项目失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setAddingPath(false)
    }
  }

  const handleOpenRecent = async (entry: RecentProjectEntry) => {
    if (!caps.canManageHostProjects || addingPath) return
    setAddingPath(true)
    try {
      await addProject(entry.rootPath)
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `无法打开「${entry.name}」：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setAddingPath(false)
    }
  }

  const handleRemoveRecent = async (entry: RecentProjectEntry) => {
    const targetKey = normalizeProjectPathKey(entry.rootPath)
    const next = (settings?.recentProjects ?? []).filter(
      (item) => normalizeProjectPathKey(item.rootPath) !== targetKey
    )
    try {
      await updateSettings({ recentProjects: next })
    } catch {
      // Ignore transient settings errors
    }
  }

  const handleFolderDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    folderDragDepthRef.current = 0
    setFolderDropActive(false)
    if (!isLocalElectron || !caps.canManageHostProjects) return
    const droppedPath = extractDroppedLocalPath(
      e.dataTransfer.files,
      (file) => getLocalPathForFile(file) ?? ''
    )
    if (!droppedPath) {
      pushToast({ tone: 'warn', message: '未读取到本地目录路径，请点击「打开项目目录」选择文件夹。' })
      return
    }
    try {
      const created = await addProject(droppedPath)
      pushToast({ tone: 'success', message: `已打开项目「${created.name}」`, durationMs: 2200 })
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `请拖入有效的本地项目文件夹：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }

  const addQuickImageFiles = useCallback((files: File[]) => {
    if (files.length === 0) return
    const { accepted, oversized, unsupported } = validateImageAttachments(
      files,
      MAX_IMAGE_ATTACHMENT_BYTES
    )
    if (oversized.length > 0) {
      const names = oversized
        .slice(0, 2)
        .map((f) => `${f.name || 'image'} (${formatHandoffBytes(f.size)})`)
        .join('、')
      pushToast({ tone: 'error', message: `图片超过 20 MB 上限，已跳过：${names}` })
    }
    if (unsupported.length > 0 && accepted.length === 0 && oversized.length === 0) {
      pushToast({ tone: 'warn', message: '仅支持常见光栅图片格式（PNG/JPG/GIF/WebP 等）作为附件' })
    }
    for (const file of accepted) {
      const reader = new FileReader()
      reader.onload = () => {
        const dataUrl = String(reader.result ?? '')
        if (!dataUrl) return
        setPendingImages((prev) => [
          ...prev,
          {
            id: `qimg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            fileName: file.name || `paste-${Date.now()}.png`,
            mimeType: inferImageMimeType(file),
            dataUrl,
            sizeBytes: file.size
          }
        ])
      }
      reader.readAsDataURL(file)
    }
  }, [])

  const applyQuickAtItem = useCallback(
    (item: AtMentionItem) => {
      if (!atToken || atToken.kind !== '@') return
      const before = quickPrompt.slice(0, atToken.start)
      const after = quickPrompt.slice(atToken.end)
      const next = `${before}${item.insertText}${after}`
      const nextCaret = before.length + item.insertText.length
      setQuickPrompt(next)
      setAtToken(null)
      setAtMatches([])
      window.requestAnimationFrame(() => {
        const ta = quickTextareaRef.current
        if (!ta) return
        ta.focus()
        ta.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [atToken, quickPrompt]
  )

  const applyQuickSlashItem = useCallback(
    (item: SlashPaletteItem) => {
      if (!atToken || item.disabled) return
      if (item.action === 'insert' && item.insertText) {
        const before = quickPrompt.slice(0, atToken.start)
        const after = quickPrompt.slice(atToken.end)
        const next = `${before}${item.insertText}${after}`
        const nextCaret = before.length + item.insertText.length
        setQuickPrompt(next)
        setAtToken(null)
        window.requestAnimationFrame(() => {
          const ta = quickTextareaRef.current
          if (!ta) return
          ta.focus()
          ta.setSelectionRange(nextCaret, nextCaret)
        })
        return
      }
      const before = quickPrompt.slice(0, atToken.start)
      const after = quickPrompt.slice(atToken.end).replace(/^[ \t]/, '')
      const cleaned = `${before}${after}`.replace(/^[ \t]+/, '')
      setAtToken(null)
      switch (item.workbenchCommandId) {
        case 'readonly':
          setModeTouched(true)
          setQuickMode('read-only')
          setQuickPrompt(cleaned)
          break
        case 'approve':
          setModeTouched(true)
          setQuickMode('approve-edits')
          setQuickPrompt(cleaned)
          break
        case 'auto':
          if (caps.canUseAutoMode) {
            setModeTouched(true)
            setQuickMode('auto')
          }
          setQuickPrompt(cleaned)
          break
        case 'turbo':
          if (caps.canUseTurboMode) {
            setModeTouched(true)
            setQuickMode('turbo')
          }
          setQuickPrompt(cleaned)
          break
        case 'model':
          setQuickPrompt(cleaned)
          setOpenPopover('model')
          return
        case 'clear':
          setQuickPrompt('')
          break
        default:
          setQuickPrompt(cleaned)
          break
      }
      window.requestAnimationFrame(() => quickTextareaRef.current?.focus())
    },
    [atToken, quickPrompt, caps.canUseAutoMode, caps.canUseTurboMode]
  )

  const triggerQuickTokenFromMenu = useCallback(
    (trigger: ComposerTriggerKind) => {
      const ta = quickTextareaRef.current
      const caret = ta?.selectionStart ?? quickPrompt.length
      const { nextText, nextCaret, token } = prepareTriggerInsertion(quickPrompt, caret, trigger)
      setQuickPrompt(nextText)
      setAtToken(token)
      window.requestAnimationFrame(() => {
        if (!ta) return
        ta.focus()
        ta.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [quickPrompt]
  )

  const handleQuickInsertVcsChanges = useCallback(() => {
    if (quickVcsFiles.length === 0) return
    const subset = quickVcsFiles.slice(0, 8).map((f) => `@${f.relPath.replace(/\\/g, '/')}`)
    const suffix = quickVcsFiles.length > 8 ? ` （共 ${quickVcsFiles.length} 个变更文件）` : ''
    const snippet = `${subset.join(' ')}${suffix} `
    const ta = quickTextareaRef.current
    const caret = ta?.selectionStart ?? quickPrompt.length
    const needsSpace = caret > 0 && !/\s/.test(quickPrompt[caret - 1] ?? '')
    const fullInsert = needsSpace ? ` ${snippet}` : snippet
    const next = quickPrompt.slice(0, caret) + fullInsert + quickPrompt.slice(caret)
    const nextCaret = caret + fullInsert.length
    setQuickPrompt(next)
    window.requestAnimationFrame(() => {
      if (!ta) return
      ta.focus()
      ta.setSelectionRange(nextCaret, nextCaret)
    })
  }, [quickPrompt, quickVcsFiles])

  const handleQuickTogglePlanMode = useCallback(() => {
    setModeTouched(true)
    if (quickMode === 'read-only') {
      const candidate = prevNonPlanModeRef.current
      const fallback: UnifiedMode =
        candidate === 'turbo' && !caps.canUseTurboMode
          ? caps.canUseAutoMode
            ? 'auto'
            : 'approve-edits'
          : candidate === 'auto' && !caps.canUseAutoMode
            ? 'approve-edits'
            : candidate
      setQuickMode(fallback)
    } else {
      prevNonPlanModeRef.current = quickMode
      setQuickMode('read-only')
    }
    window.requestAnimationFrame(() => quickTextareaRef.current?.focus())
  }, [quickMode, caps.canUseAutoMode, caps.canUseTurboMode])

  const handleQuickStartSession = async () => {
    if (!activeProject || quickLaunching) return
    const text = quickPrompt.trim()
    if (!text && pendingImages.length === 0) return
    setQuickLaunching(true)
    const snapshotImages = [...pendingImages]
    try {
      const effectiveMode: UnifiedMode =
        !caps.canUseAutoMode && (quickMode === 'auto' || quickMode === 'turbo')
          ? 'approve-edits'
          : !caps.canUseTurboMode && quickMode === 'turbo'
            ? 'auto'
            : quickMode
      const created = await createSession({
        projectId: activeProject.id,
        engine: quickEngine,
        model: quickModel,
        mode: effectiveMode
      })
      const stagedAttachments = []
      for (const img of snapshotImages) {
        try {
          const staged = await transport.stageImageAttachment({
            sessionId: created.id,
            fileName: img.fileName,
            mimeType: img.mimeType,
            base64Data: img.dataUrl
          })
          primeSessionAttachmentPreview(created.id, staged.absPath, img.dataUrl)
          stagedAttachments.push(staged)
        } catch (err) {
          pushToast({
            tone: 'warn',
            message: `附件「${img.fileName}」暂存失败：${err instanceof Error ? err.message : String(err)}`
          })
        }
      }
      setQuickPrompt('')
      setPendingImages([])
      setAtToken(null)
      const activeQuickCollab = resolveCollaborationMode(quickEngine, quickCollabModeId)
      const basePrompt = text || '请查看附带的图片并给出分析。'
      const promptToSend = applyCollaborationModeToPrompt(basePrompt, activeQuickCollab)
      setQuickCollabModeId(SINGLE_AGENT_MODE.id)
      const ok = await sendPrompt({
        sessionId: created.id,
        text: promptToSend,
        mode: created.mode,
        model: created.model,
        attachments: stagedAttachments.length > 0 ? stagedAttachments : undefined
      })
      if (!ok && text) {
        onRestoreDraft?.(text, created.id)
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        message: `创建会话失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setQuickLaunching(false)
    }
  }

  // ============================================================================
  // State A: Zero-Project Welcome Hero (Progressive Disclosure + Split CTA)
  // ============================================================================
  if (!activeProject) {
    const canDragFolder = isLocalElectron && caps.canManageHostProjects
    const searchKey = formatPrimaryShortcut('K', platformHint)
    const leftKey = formatPrimaryShortcut('B', platformHint)
    const rightKey = formatPrimaryShortcut('J', platformHint)
    const settingsKey = formatPrimaryShortcut(',', platformHint)

    return (
      <section className="panel chat-pane">
        <div
          className={`chat-empty-scroll home-stage-scroll ${folderDropActive ? 'is-folder-drop' : ''}`}
          onDragEnter={(e) => {
            if (!canDragFolder || !e.dataTransfer.types.includes('Files')) return
            e.preventDefault()
            folderDragDepthRef.current += 1
            setFolderDropActive(true)
          }}
          onDragOver={(e) => {
            if (!canDragFolder || !e.dataTransfer.types.includes('Files')) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
          }}
          onDragLeave={() => {
            if (!canDragFolder) return
            folderDragDepthRef.current = Math.max(0, folderDragDepthRef.current - 1)
            if (folderDragDepthRef.current === 0) setFolderDropActive(false)
          }}
          onDrop={(e) => {
            if (!canDragFolder || !e.dataTransfer.types.includes('Files')) return
            void handleFolderDrop(e)
          }}
        >
          {folderDropActive && (
            <div className="home-drop-overlay" aria-live="polite">
              <div className="home-drop-ring">
                <FolderOpen size={24} />
                <strong>松开以打开本地项目目录</strong>
                <span>不会向业务仓库写入任何临时文件</span>
              </div>
            </div>
          )}

          <div className="chat-empty-state home-welcome-stage">
            <div className="chat-empty-hero home-welcome-hero">
              <div className="home-brand-emblem">
                <BrandMark size={48} />
              </div>
              <h1 className="home-welcome-title">Patchbay</h1>
              <p className="home-welcome-subtitle">跨 Agent 编排与审阅工作台</p>
            </div>

            {/* Single Primary Split CTA (Visual Hierarchy Rule: 1 Primary per screen) */}
            {caps.canManageHostProjects ? (
              <div className="home-cta-block">
                <div className="home-split-cta" ref={splitGroupRef}>
                  <button
                    type="button"
                    className="primary home-split-cta-main"
                    disabled={addingPath}
                    onClick={() => {
                      setSplitMenuOpen(false)
                      void addProjectViaDialog().catch((err) =>
                        pushToast({
                          tone: 'error',
                          message: `选择目录失败：${err instanceof Error ? err.message : String(err)}`
                        })
                      )
                    }}
                  >
                    <FolderOpen size={15} />
                    <span>打开项目目录</span>
                  </button>
                  <button
                    type="button"
                    className={`primary home-split-cta-caret ${splitMenuOpen ? 'is-open' : ''}`}
                    disabled={addingPath}
                    aria-label="更多打开项目方式"
                    aria-haspopup="menu"
                    aria-expanded={splitMenuOpen}
                    title="手动输入路径或导入历史"
                    onClick={() => setSplitMenuOpen((v) => !v)}
                  >
                    <ChevronDown size={14} />
                  </button>

                  {splitMenuOpen && (
                    <div className="home-split-menu" role="menu" aria-label="打开项目选项">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setSplitMenuOpen(false)
                          setManualPathOpen(true)
                        }}
                      >
                        <CornerDownRight size={13} />
                        <span>手动输入本地路径…</span>
                      </button>
                      {caps.canModifyHostSettings && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setSplitMenuOpen(false)
                            setCliHistoryImportOpen(true)
                          }}
                        >
                          <History size={13} />
                          <span>导入本机 CLI 历史（agy / codex）</span>
                        </button>
                      )}
                      {isLocalElectron && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setSplitMenuOpen(false)
                            openConnectView()
                          }}
                        >
                          <Radio size={13} />
                          <span>连接远程主机…</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {manualPathOpen && (
                  <form
                    className="home-manual-path-row"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void handleOpenManualPath()
                    }}
                  >
                    <input
                      ref={manualPathInputRef}
                      type="text"
                      placeholder="输入本地项目文件夹绝对路径，如 E:\apps\my-repo"
                      value={manualPathDraft}
                      disabled={addingPath}
                      onChange={(e) => setManualPathDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation()
                          setManualPathOpen(false)
                        }
                      }}
                    />
                    <button
                      type="submit"
                      disabled={addingPath || !manualPathDraft.trim()}
                    >
                      打开
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      aria-label="取消手动输入"
                      onClick={() => setManualPathOpen(false)}
                    >
                      <X size={13} />
                    </button>
                  </form>
                )}

                {canDragFolder && !manualPathOpen && (
                  <div className="home-drag-hint">或直接拖入本地文件夹</div>
                )}
              </div>
            ) : (
              <div className="home-cta-block">
                <button
                  type="button"
                  className="primary home-remote-cta"
                  onClick={openConnectView}
                >
                  <Radio size={14} />
                  <span>管理远程主机连接</span>
                </button>
                <div className="home-drag-hint">
                  {caps.hostProjectsReason ?? '当前为远端只读模式，仅可浏览主机已有项目'}
                </div>
              </div>
            )}

            {/* Recent Projects (up to 5 minimalist rows) */}
            {recentProjects.length > 0 && caps.canManageHostProjects && (
              <div className="home-recent-section">
                <div className="home-recent-header">最近项目</div>
                <div className="home-recent-list">
                  {recentProjects.map((entry) => (
                    <div key={entry.rootPath} className="home-recent-row">
                      <button
                        type="button"
                        className="home-recent-open"
                        disabled={addingPath}
                        title={`打开 ${entry.rootPath}`}
                        onClick={() => void handleOpenRecent(entry)}
                      >
                        <Folder size={13} className="home-recent-icon" />
                        <span className="home-recent-name ellipsis">{entry.name}</span>
                        {entry.vcsType && entry.vcsType !== 'none' && (
                          <span className={`pill-vcs ${entry.vcsType}`}>
                            {entry.vcsType.toUpperCase()}
                          </span>
                        )}
                        <span className="home-recent-path ellipsis">
                          {formatShortPath(entry.rootPath)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm home-recent-remove"
                        title="从最近列表移除"
                        aria-label={`移除最近项目 ${entry.name}`}
                        onClick={() => void handleRemoveRecent(entry)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Non-blocking CLI Readiness Pill Strip */}
            {probe && (
              <div className="home-env-strip" aria-label="本地工具链就绪状态">
                <button
                  type="button"
                  className="home-env-pill"
                  title={probe.agy.message}
                  onClick={() => setOnboardingOpen(true)}
                >
                  <span className={`home-env-dot ${probe.agy.available ? 'ok' : 'missing'}`} />
                  <span>AGY</span>
                </button>
                <button
                  type="button"
                  className="home-env-pill"
                  title={probe.codex.message}
                  onClick={() => setOnboardingOpen(true)}
                >
                  <span className={`home-env-dot ${probe.codex.available ? 'ok' : 'missing'}`} />
                  <span>Codex</span>
                </button>
                <button
                  type="button"
                  className="home-env-pill"
                  title={probe.git.message}
                  onClick={() => setOnboardingOpen(true)}
                >
                  <span className={`home-env-dot ${probe.git.available ? 'ok' : 'optional'}`} />
                  <span>Git</span>
                </button>
                {probe.svn.available && (
                  <button
                    type="button"
                    className="home-env-pill"
                    title={probe.svn.message}
                    onClick={() => setOnboardingOpen(true)}
                  >
                    <span className="home-env-dot ok" />
                    <span>SVN</span>
                  </button>
                )}
                {!readiness.hasAnyAgent && (
                  <button
                    type="button"
                    className="home-env-warn-link"
                    onClick={() => setOnboardingOpen(true)}
                  >
                    <Wrench size={11} />
                    <span>未检测到 Agent CLI · 点击配置</span>
                  </button>
                )}
              </div>
            )}

            {/* Low-profile Secondary Action Links */}
            <div className="home-secondary-links">
              {caps.canModifyHostSettings && (
                <button
                  type="button"
                  className="home-link-btn"
                  onClick={() => setCliHistoryImportOpen(true)}
                >
                  <History size={12} />
                  <span>导入本机 CLI 历史</span>
                </button>
              )}
              {isLocalElectron && (
                <button type="button" className="home-link-btn" onClick={openConnectView}>
                  <Radio size={12} />
                  <span>连接远程主机</span>
                </button>
              )}
              <button
                type="button"
                className="home-link-btn"
                onClick={() => setOnboardingOpen(true)}
              >
                <SlidersHorizontal size={12} />
                <span>环境配置向导</span>
              </button>
            </div>
          </div>

          <footer className="home-shortcuts-footer" aria-hidden="true">
            <span>
              <kbd>{searchKey}</kbd> 搜索
            </span>
            <span>
              <kbd>{leftKey}</kbd> 侧栏
            </span>
            <span>
              <kbd>{rightKey}</kbd> 工作台
            </span>
            <span>
              <kbd>{settingsKey}</kbd> 设置
            </span>
          </footer>
        </div>
      </section>
    )
  }

  // ============================================================================
  // State B: Has-Project Quick Launcher (Engine + Model + @file + Images + Chips)
  // ============================================================================
  const agyReady = probe ? probe.agy.available : true
  const codexReady = probe ? probe.codex.available : true
  const qModeMeta = getComposerModeMeta(quickMode)
  const canSendQuick = !quickLaunching && (quickPrompt.trim().length > 0 || pendingImages.length > 0)

  return (
    <section className="panel chat-pane">
      <div className="chat-empty-scroll home-stage-scroll">
        <div className="chat-empty-state home-launcher-stage">
          {/* Compact Project Context Header (with quick project switcher) */}
          <div className="home-launcher-header">
            <div className="home-launcher-title-row" ref={projectSwitcherRef}>
              <BrandMark size={28} />
              {projects.length > 1 ? (
                <button
                  type="button"
                  className={`home-project-switcher ${openPopover === 'project' ? 'is-open' : ''}`}
                  aria-haspopup="listbox"
                  aria-expanded={openPopover === 'project'}
                  title="切换目标项目"
                  onClick={() => setOpenPopover((cur) => (cur === 'project' ? null : 'project'))}
                >
                  <span className="ellipsis">{activeProject.name}</span>
                  <ChevronDown size={14} />
                </button>
              ) : (
                <h2 className="home-launcher-project-name ellipsis">{activeProject.name}</h2>
              )}

              {openPopover === 'project' && projects.length > 1 && (
                <div className="home-project-popover" role="listbox" aria-label="选择项目">
                  {projects.map((p) => {
                    const selected = p.id === activeProject.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`home-project-option ${selected ? 'is-selected' : ''}`}
                        onClick={() => {
                          selectProject(p.id)
                          setOpenPopover(null)
                        }}
                      >
                        <Folder size={13} />
                        <span className="ellipsis">{p.name}</span>
                        {p.vcsType !== 'none' && (
                          <span className={`pill-vcs ${p.vcsType}`}>{p.vcsType.toUpperCase()}</span>
                        )}
                        {selected && <Check size={13} className="home-project-check" />}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="home-launcher-meta" title={activeProject.rootPath}>
              {activeProject.vcsType !== 'none' && (
                <span
                  className={`pill-vcs ${activeProject.vcsType}`}
                  title={
                    activeProjectVcsBranch
                      ? `${activeProject.vcsType.toUpperCase()} · 当前分支：${activeProjectVcsBranch}`
                      : activeProject.vcsType.toUpperCase()
                  }
                >
                  <GitBranch size={10} />
                  <span className="ellipsis">
                    {activeProjectVcsBranch || activeProject.vcsType.toUpperCase()}
                  </span>
                </span>
              )}
              {activeProjectVcsCount > 0 && (
                <span className="home-launcher-dirty-pill">{activeProjectVcsCount} 项未提交变更</span>
              )}
              <span className="home-launcher-path ellipsis">
                {formatShortPath(activeProject.rootPath, 52)}
              </span>
            </div>
          </div>

          {/* Compact Starter Suggestion Chips */}
          <div className="starter-chips-row">
            {STARTER_CHIPS.map((item) => {
              const Icon = item.icon
              const showDirtyCount = item.id === 'diff' && activeProjectVcsCount > 0
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`starter-chip ${showDirtyCount ? 'is-highlighted' : ''}`}
                  disabled={quickLaunching}
                  title={item.title}
                  onClick={async () => {
                    const current = quickPrompt.trim()
                    if (current && current !== item.prompt.trim()) {
                      const confirmed = await confirmAction({
                        title: '替换当前草稿？',
                        message: '输入框中已有未发送的内容，是否替换为选中的提示词？',
                        confirmLabel: '替换草稿',
                        cancelLabel: '保留当前草稿',
                        tone: 'primary'
                      })
                      if (!confirmed) return
                    }
                    setQuickPrompt(item.prompt)
                    setAtToken(null)
                    window.requestAnimationFrame(() => {
                      const ta = quickTextareaRef.current
                      if (!ta) return
                      ta.focus()
                      const len = ta.value.length
                      ta.setSelectionRange(len, len)
                    })
                  }}
                >
                  <Icon size={12} />
                  <span>{item.label}</span>
                  {showDirtyCount && (
                    <span className="starter-chip-count">{activeProjectVcsCount}</span>
                  )}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      {/* Unified Bottom Composer Dock (matches active-session PromptComposer placement & width) */}
      <div className="composer-dock">
        <div className="composer-shell" ref={quickCardRef}>
          {/* Unified Plus Action Menu Popover */}
          {openPopover === 'plus' && (
            <ComposerPlusMenu
              engine={quickEngine}
              hasProject={Boolean(activeProject)}
              vcsDirtyCount={activeProjectVcsCount || quickVcsFiles.length}
              isPlanMode={quickMode === 'read-only'}
              onPickImages={() => quickFileInputRef.current?.click()}
              onTriggerAt={() => triggerQuickTokenFromMenu('@')}
              onTriggerSlash={() => triggerQuickTokenFromMenu('/')}
              onTriggerSkill={() => triggerQuickTokenFromMenu(quickEngine === 'codex' ? '$' : '/')}
              onInsertVcsChanges={quickVcsFiles.length > 0 ? handleQuickInsertVcsChanges : undefined}
              onTogglePlanMode={handleQuickTogglePlanMode}
              onClose={() => setOpenPopover(null)}
            />
          )}

          {/* Unified Floating @context / /command / $skill Palette */}
          {atToken && (
            <ComposerCompletionPopup
              activeToken={atToken}
              engine={quickEngine}
              hasProject={Boolean(activeProject)}
              atItems={quickAtItems}
              atLoading={atLoading}
              slashItems={quickSlashItems}
              catalogLoading={quickCatalogLoading}
              onRefreshCatalog={refreshQuickCatalog}
              selectedIndex={atSelectedIdx}
              onSelectIndex={setAtSelectedIdx}
              onPickAtItem={applyQuickAtItem}
              onPickSlashItem={applyQuickSlashItem}
              itemRefs={quickPopupItemRefs}
            />
          )}

          {/* Model Picker Popover */}
          {openPopover === 'model' && (
            <ModelPickerPopover
              engine={quickEngine}
              selectedModelId={quickModel}
              models={knownModels}
              loading={quickModelsLoading}
              ariaLabel="选择新建会话模型"
              onSelect={(modelId) => {
                setQuickModel(modelId)
                setModelTouched(true)
                setOpenPopover(null)
              }}
              onRefresh={() => {
                void loadEngineModels(quickEngine, { refresh: true })
              }}
              onClose={() => setOpenPopover(null)}
            />
          )}

          {/* Mode Picker Popover */}
          {openPopover === 'mode' && (
            <div
              className="composer-picker-popover composer-mode-popover"
              role="listbox"
              aria-label="选择新建会话权限模式"
            >
              <div className="composer-picker-list">
                {COMPOSER_MODES.map((item) => {
                  const disabled =
                    (item.id === 'auto' && !caps.canUseAutoMode) ||
                    (item.id === 'turbo' && !caps.canUseTurboMode)
                  const disabledReason =
                    item.id === 'turbo'
                      ? caps.turboModeReason ?? '远端策略已禁用'
                      : caps.autoModeReason ?? '远端策略已禁用'
                  const selected = quickMode === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={disabled}
                      className={`composer-picker-option composer-mode-option tone-${item.tone}${
                        selected ? ' is-selected' : ''
                      }`}
                      onClick={() => {
                        if (disabled) return
                        setModeTouched(true)
                        setQuickMode(item.id)
                        setOpenPopover(null)
                      }}
                    >
                      <span className={`composer-mode-option-icon tone-${item.tone}`}>
                        {item.id === 'read-only' ? (
                          <Shield size={13} />
                        ) : item.id === 'approve-edits' ? (
                          <Hand size={13} />
                        ) : item.id === 'turbo' ? (
                          <Flame size={13} />
                        ) : (
                          <Zap size={13} />
                        )}
                      </span>
                      <div className="composer-picker-option-main">
                        <div className="composer-picker-option-title">
                          <span>{item.label}</span>
                        </div>
                        <span className="composer-picker-option-desc ellipsis">
                          {disabled ? disabledReason : item.shortDescription}
                        </span>
                      </div>
                      {selected && <Check size={13} className="composer-picker-check" />}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* Engine-Native Collaboration Mode Popover (Single Agent / Swarm / Plan / Goal / Boost / Review) */}
          {openPopover === 'collab' && (() => {
            const quickCollabOptions = getCollaborationModesForEngine(quickEngine)
            const activeQuickCollab = resolveCollaborationMode(quickEngine, quickCollabModeId)
            const renderIcon = (icon: CollaborationModeIcon, size = 13) => {
              switch (icon) {
                case 'single': return <Bot size={size} />
                case 'swarm': return <Network size={size} />
                case 'plan': return <ListChecks size={size} />
                case 'goal': return <Target size={size} />
                case 'boost': return <Sparkles size={size} />
                case 'teamwork': return <Users size={size} />
                case 'review': return <SearchCheck size={size} />
              }
            }
            return (
              <div
                className="composer-picker-popover composer-collab-popover"
                role="listbox"
                aria-label="选择新对话协作模式"
              >
                <div className="composer-picker-section-title">
                  {quickEngine === 'agy' ? 'Antigravity 原生模式' : 'Codex 原生模式'}
                </div>
                <div className="composer-picker-list">
                  {quickCollabOptions.map((item) => {
                    const selected = activeQuickCollab.id === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`composer-picker-option composer-collab-option${
                          selected ? ' is-selected' : ''
                        }`}
                        onClick={() => {
                          setQuickCollabModeId(item.id)
                          setOpenPopover(null)
                          window.requestAnimationFrame(() => quickTextareaRef.current?.focus())
                        }}
                      >
                        <span className={`composer-collab-option-icon icon-${item.icon}`}>
                          {renderIcon(item.icon, 13)}
                        </span>
                        <div className="composer-picker-option-main">
                          <div className="composer-picker-option-title">
                            <span>{item.title}</span>
                            {item.badge && (
                              <span className="composer-picker-secondary-badge">{item.badge}</span>
                            )}
                          </div>
                          <div className="composer-picker-option-desc">{item.description}</div>
                        </div>
                        {selected && <Check size={13} className="composer-picker-check" />}
                      </button>
                    )
                  })}
                </div>
                <div className="composer-picker-footer-hint">
                  首轮发送自动附带对应指令 · 复用主输入框直接发起
                </div>
              </div>
            )
          })()}

          {/* Upgraded Full-Power Quick Launcher Card */}
          <div
            className={`composer-card quick-launcher-card ${imageDropActive ? 'is-dragging' : ''}`}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes('Files')) return
              e.preventDefault()
              setImageDropActive(true)
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
              setImageDropActive(false)
            }}
            onDrop={(e) => {
              if (!e.dataTransfer.types.includes('Files')) return
              e.preventDefault()
              setImageDropActive(false)
              addQuickImageFiles(Array.from(e.dataTransfer.files))
            }}
          >
            {/* Active Native Collaboration Mode Strip (1-line lightweight banner) */}
            {(() => {
              const activeQuickCollab = resolveCollaborationMode(quickEngine, quickCollabModeId)
              if (activeQuickCollab.id === SINGLE_AGENT_MODE.id) return null
              const iconNode =
                activeQuickCollab.icon === 'swarm' ? <Network size={12} /> :
                activeQuickCollab.icon === 'plan' ? <ListChecks size={12} /> :
                activeQuickCollab.icon === 'goal' ? <Target size={12} /> :
                activeQuickCollab.icon === 'boost' ? <Sparkles size={12} /> :
                activeQuickCollab.icon === 'teamwork' ? <Users size={12} /> :
                <SearchCheck size={12} />
              return (
                <div className="composer-collab-strip" role="status">
                  <div className="composer-collab-strip-main">
                    <span className={`composer-collab-strip-icon icon-${activeQuickCollab.icon}`}>
                      {iconNode}
                    </span>
                    <strong>{activeQuickCollab.title}</strong>
                    {activeQuickCollab.badge && (
                      <code className="composer-collab-strip-cmd">{activeQuickCollab.badge}</code>
                    )}
                    <span className="composer-collab-strip-desc ellipsis">
                      {activeQuickCollab.description}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="composer-collab-strip-clear"
                    title="退出协作模式，恢复单 Agent"
                    aria-label="退出协作模式"
                    onClick={() => setQuickCollabModeId(SINGLE_AGENT_MODE.id)}
                  >
                    <X size={11} />
                    <span>退出</span>
                  </button>
                </div>
              )
            })()}

            {/* Referenced @file chips & pending image thumbnails */}
            {(referencedFiles.length > 0 || pendingImages.length > 0) && (
              <div className="quick-context-strip">
                {referencedFiles.map((refPath) => (
                  <span key={refPath} className="quick-file-chip" title={refPath}>
                    <FileCode2 size={11} />
                    <span className="ellipsis">{splitRelPath(refPath).fileName}</span>
                    <button
                      type="button"
                      className="ghost"
                      aria-label={`移除引用 ${refPath}`}
                      onClick={() => setQuickPrompt((prev) => removeReferencedFileFromText(prev, refPath))}
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}
                {pendingImages.map((img) => (
                  <span key={img.id} className="quick-image-chip" title={img.fileName}>
                    <img src={img.dataUrl} alt={img.fileName} />
                    <span className="ellipsis">{img.fileName}</span>
                    <button
                      type="button"
                      className="ghost"
                      aria-label={`移除附件 ${img.fileName}`}
                      onClick={() => setPendingImages((prev) => prev.filter((item) => item.id !== img.id))}
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              ref={quickTextareaRef}
              rows={1}
              className="composer-textarea"
              placeholder={`向 ${quickEngine === 'agy' ? 'Antigravity' : 'Codex'} 描述任务…（@ 引用文件与规则 · / 命令与技能 · $ 技能 · Enter 发送）`}
              value={quickPrompt}
              disabled={quickLaunching}
              onChange={(e) => {
                const nextVal = e.target.value
                setQuickPrompt(nextVal)
                setAtToken(detectComposerToken(nextVal, e.target.selectionStart ?? nextVal.length))
              }}
              onClick={(e) => {
                const ta = e.currentTarget
                setAtToken(detectComposerToken(ta.value, ta.selectionStart ?? ta.value.length))
              }}
              onKeyUp={(e) => {
                if (quickComposingRef.current) return
                if (
                  ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key) ||
                  (!atToken && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
                ) {
                  const ta = e.currentTarget
                  setAtToken(detectComposerToken(ta.value, ta.selectionStart ?? ta.value.length))
                }
              }}
              onBlur={() => {
                quickComposingRef.current = false
              }}
              onPaste={(e) => {
                const pasted = extractClipboardImageFiles<File>(e.clipboardData)
                if (pasted.length > 0) {
                  e.preventDefault()
                  addQuickImageFiles(pasted)
                }
              }}
              onCompositionStart={() => {
                quickComposingRef.current = true
              }}
              onCompositionEnd={(e) => {
                quickComposingRef.current = false
                const ta = e.currentTarget
                setAtToken(detectComposerToken(ta.value, ta.selectionStart ?? ta.value.length))
              }}
              onKeyDown={(e) => {
                if (quickComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return
                }
                const activeCount =
                  atToken?.kind === '@'
                    ? quickAtItems.length
                    : atToken?.kind === '/' || atToken?.kind === '$'
                      ? quickSlashItems.length
                      : 0
                if (atToken?.kind === '@' && atLoading && atToken.query.length > 0) {
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    e.preventDefault()
                    return
                  }
                }
                if (atToken && activeCount > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    if (atToken.kind === '/' || atToken.kind === '$') {
                      setAtSelectedIdx((i) => findNextEnabledIndex(quickSlashItems, i, 1))
                    } else {
                      setAtSelectedIdx((i) => (i + 1) % activeCount)
                    }
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    if (atToken.kind === '/' || atToken.kind === '$') {
                      setAtSelectedIdx((i) => findNextEnabledIndex(quickSlashItems, i, -1))
                    } else {
                      setAtSelectedIdx((i) => (i - 1 + activeCount) % activeCount)
                    }
                    return
                  }
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    e.preventDefault()
                    if (atToken.kind === '@') {
                      const target = quickAtItems[atSelectedIdx]
                      if (target) applyQuickAtItem(target)
                    } else {
                      const target =
                        (atSelectedIdx >= 0 ? quickSlashItems[atSelectedIdx] : undefined) ??
                        quickSlashItems.find((item) => !item.disabled)
                      if (target && !target.disabled) applyQuickSlashItem(target)
                    }
                    return
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                  e.preventDefault()
                  if (canSendQuick) void handleQuickStartSession()
                }
              }}
            />

            <input
              ref={quickFileInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? [])
                if (picked.length > 0) addQuickImageFiles(picked)
                e.target.value = ''
              }}
            />

            <div className="composer-toolbar">
              <div className="composer-toolbar-left">
                {/* Unified + Action Menu (Codex / Antigravity style) */}
                <button
                  type="button"
                  className={`composer-tool-btn composer-tool-icon composer-plus-btn${
                    openPopover === 'plus' ? ' active' : ''
                  }`}
                  aria-haspopup="menu"
                  aria-expanded={openPopover === 'plus'}
                  aria-label="添加图片、引用上下文或快捷操作"
                  title="添加图片、引用文件 (@)、命令与技能 (/)、规划模式"
                  onClick={() => {
                    setAtToken(null)
                    setOpenPopover((cur) => (cur === 'plus' ? null : 'plus'))
                  }}
                >
                  <Plus size={15} strokeWidth={2.1} />
                </button>

                {/* Engine Segment Control with accurate semantic styling & readiness dot */}
                <div className="quick-engine-segment" role="group" aria-label="选择会话引擎">
                  <button
                    type="button"
                    className={`quick-engine-btn engine-agy ${quickEngine === 'agy' ? 'active' : ''} ${
                      !agyReady ? 'is-unavailable' : ''
                    }`}
                    title={agyReady ? 'Antigravity (agy)' : 'Antigravity (未检测到 agy CLI)'}
                    onClick={() => {
                      setEngineTouched(true)
                      if (quickEngine !== 'agy') {
                        setQuickEngine('agy')
                        setQuickModel(null)
                      }
                    }}
                  >
                    <span className={`quick-engine-dot ${agyReady ? 'agy' : 'missing'}`} />
                    <span>Antigravity</span>
                  </button>
                  <button
                    type="button"
                    className={`quick-engine-btn engine-codex ${quickEngine === 'codex' ? 'active' : ''} ${
                      !codexReady ? 'is-unavailable' : ''
                    }`}
                    title={codexReady ? 'OpenAI Codex (codex)' : 'Codex (未检测到 codex CLI)'}
                    onClick={() => {
                      setEngineTouched(true)
                      if (quickEngine !== 'codex') {
                        setQuickEngine('codex')
                        setQuickModel(null)
                      }
                    }}
                  >
                    <span className={`quick-engine-dot ${codexReady ? 'codex' : 'missing'}`} />
                    <span>Codex</span>
                  </button>
                </div>

                {/* Model Picker Trigger */}
                <button
                  type="button"
                  className={`composer-picker-trigger composer-model-trigger${
                    openPopover === 'model' ? ' open' : ''
                  }`}
                  aria-haspopup="dialog"
                  aria-expanded={openPopover === 'model'}
                  title={
                    quickModel
                      ? `当前模型：${modelDisplay.primary}${modelDisplay.secondary ? ` ${modelDisplay.secondary}` : ''}`
                      : '选择模型'
                  }
                  onClick={() => setOpenPopover((cur) => (cur === 'model' ? null : 'model'))}
                >
                  {quickModel ? (
                    <ModelBrandIcon brand={modelTriggerBrand} size={13} />
                  ) : (
                    <Cpu size={12} />
                  )}
                  <span className="composer-picker-primary ellipsis">{modelDisplay.primary}</span>
                  {modelDisplay.secondary && !modelDisplay.isDefault && (
                    <span className="composer-picker-secondary">{modelDisplay.secondary}</span>
                  )}
                  <ChevronDown
                    size={11}
                    className={`composer-picker-chevron${openPopover === 'model' ? ' open' : ''}`}
                  />
                </button>

                {(() => {
                  const activeQuickCollab = resolveCollaborationMode(quickEngine, quickCollabModeId)
                  const isActive = activeQuickCollab.id !== SINGLE_AGENT_MODE.id
                  const iconNode =
                    activeQuickCollab.icon === 'single' ? <Bot size={13} /> :
                    activeQuickCollab.icon === 'swarm' ? <Network size={13} /> :
                    activeQuickCollab.icon === 'plan' ? <ListChecks size={13} /> :
                    activeQuickCollab.icon === 'goal' ? <Target size={13} /> :
                    activeQuickCollab.icon === 'boost' ? <Sparkles size={13} /> :
                    activeQuickCollab.icon === 'teamwork' ? <Users size={13} /> :
                    <SearchCheck size={13} />
                  return (
                    <button
                      type="button"
                      className={`composer-picker-trigger composer-collab-trigger${
                        isActive ? ' is-active' : ''
                      }${openPopover === 'collab' ? ' open' : ''}`}
                      aria-haspopup="listbox"
                      aria-expanded={openPopover === 'collab'}
                      title={
                        isActive
                          ? `协作模式：${activeQuickCollab.title}（${activeQuickCollab.command}）· 点击切换或退出`
                          : `协作模式：${activeQuickCollab.title} · 点击切换蜂群、规划等原生模式`
                      }
                      onClick={() => setOpenPopover((cur) => (cur === 'collab' ? null : 'collab'))}
                    >
                      {iconNode}
                      <span className="composer-collab-label">{activeQuickCollab.label}</span>
                      <ChevronDown
                        size={11}
                        className={`composer-picker-chevron${openPopover === 'collab' ? ' open' : ''}`}
                      />
                    </button>
                  )
                })()}
              </div>

              <div className="composer-toolbar-right">
                <button
                  type="button"
                  className={`composer-picker-trigger composer-mode-trigger tone-${qModeMeta.tone}${
                    openPopover === 'mode' ? ' open' : ''
                  }`}
                  aria-haspopup="listbox"
                  aria-expanded={openPopover === 'mode'}
                  title={`权限模式：${qModeMeta.label}（点击切换）`}
                  onClick={() => setOpenPopover((cur) => (cur === 'mode' ? null : 'mode'))}
                >
                  {quickMode === 'read-only' ? (
                    <Shield size={13} />
                  ) : quickMode === 'approve-edits' ? (
                    <Hand size={13} />
                  ) : quickMode === 'turbo' ? (
                    <Flame size={13} />
                  ) : (
                    <Zap size={13} />
                  )}
                  <span className="composer-picker-primary">{qModeMeta.label}</span>
                  <ChevronDown
                    size={11}
                    className={`composer-picker-chevron${openPopover === 'mode' ? ' open' : ''}`}
                  />
                </button>

                <button
                  type="button"
                  className="composer-send-btn"
                  disabled={!canSendQuick}
                  title="创建会话并发送 (Enter)"
                  aria-label="创建会话并发送"
                  onClick={() => void handleQuickStartSession()}
                >
                  {quickLaunching ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <ArrowUp size={16} strokeWidth={2.4} />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
