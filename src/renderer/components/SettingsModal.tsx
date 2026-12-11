import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Archive,
  BarChart3,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Database,
  Download,
  FileText,
  Gauge,
  HardDrive,
  History,
  Keyboard,
  MessageSquare,
  Monitor,
  Moon,
  Palette,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Upload,
  Volume2,
  X
} from 'lucide-react'
import type { EngineId, UnifiedMode } from '@shared/events'
import {
  areShortcutSettingsEqual,
  captureShortcutFromEvent,
  countCustomizedShortcuts,
  DEFAULT_SHORTCUT_SETTINGS,
  detectShortcutConflicts,
  formatShortcutDisplay,
  SHORTCUT_ACTION_META,
  SHORTCUT_LAYER_GROUPS,
  type ShortcutActionId,
  type ShortcutSettings,
  type TabIndexModifier
} from '@shared/shortcuts'
import type {
  AccentThemeId,
  ApprovalRuleKind,
  ApprovalRuleMatchType,
  BackupArchiveInfo,
  BackupRecordKind,
  BackupStatus,
  CacheStats,
  ColorMode,
  DesktopCloseBehavior,
  DoctorCheckSeverity,
  DoctorDiagnosticsReport,
  ExternalIdePresetId,
  ExternalIdePresetInfo,
  OpenInExternalIdeResult,
  PromptTemplate,
  TerminalShellPreset,
  TtlCleanupResult,
  UiDensity
} from '@shared/types'
import { confirmAction } from '../stores/dialogStore'
import { useLayoutStore } from '../stores/layoutStore'
import { useChatStore } from '../stores/chatStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { useWorkspaceStore, type SettingsTabId } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import { copyToClipboard } from '../utils/clipboard'
import { collectKnownModelsForEngine } from '../utils/homeStageHelpers'
import {
  PRESET_DEFAULT_ARGS,
  formatArgsTemplateLines,
  parseArgsTemplateLines
} from '../utils/externalIdeHelpers'
import { playDesktopNotificationSound } from '../utils/desktopSound'
import { pushModalEscape } from '../utils/modalEscapeStack'
import {
  ACCENT_THEME_OPTIONS,
  CACHE_CATEGORY_META,
  MAX_AUTO_COMPACT_RATIO_PCT,
  MAX_AUTO_COMPACT_TOKENS,
  MAX_CACHE_MAX_DISK_GB,
  MAX_TTL_DAYS,
  MAX_WATCHDOG_STALL_SECONDS,
  MIN_AUTO_COMPACT_RATIO_PCT,
  MIN_AUTO_COMPACT_TOKENS,
  MIN_CACHE_MAX_DISK_GB,
  MIN_TTL_DAYS,
  MIN_WATCHDOG_STALL_SECONDS,
  PATCHBAY_SHORTCUTS,
  TERMINAL_SHELL_OPTIONS,
  buildSettingsDraftFromSettings,
  canSwitchOverrideMode,
  computeCacheBarSegments,
  createEmptyOverrideRow,
  formatAutoCompactRulePreview,
  getDirtySettingsAreas,
  getDirtySettingsTabs,
  getSettingsSectionClassName,
  isSettingsDraftDirty,
  overridesRecordToRows,
  parseOverridesJsonText,
  resolveEffectiveColorMode,
  resolveSettingsSearchSectionState,
  rowsToOverridesRecord,
  searchSettingsCatalog,
  shouldFocusSettingsSearchShortcut,
  toggleEffectiveColorMode,
  validateAutoCompactMaxTokens,
  validateAutoCompactRatioPct,
  validateCacheMaxDiskGbInput,
  validateTtlDaysInput,
  validateWatchdogStallSeconds,
  type ContextOverrideRow,
  type SettingsDraftSnapshot,
  type SettingsSearchEntry
} from '../utils/settingsHelpers'
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN
} from '../utils/vcsUiHelpers'
import { formatTokenCompact } from '../utils/usageReportHelpers'
import { ModalShell } from './ModalShell'
import { PromptTemplatesSettingsSection } from './PromptTemplatesSettingsSection'
import { RemoteGatewaySettings } from './RemoteGatewaySettings'
import { formatBytes } from '@shared/runtimeGuards'
import { UsageAnalyticsContent } from './UsageReportModal'

function formatBackupKindLabel(kind: BackupRecordKind): string {
  if (kind === 'pre-restore') return '还原前应急'
  if (kind === 'manual') return '手动备份'
  return '自动轮转'
}

function formatBackupTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return String(ts)
  }
}

const FALLBACK_IDE_PRESETS: Array<{ id: ExternalIdePresetId; label: string; subtitle: string }> = [
  { id: 'vscode', label: 'VS Code', subtitle: '自动探测 Code.exe' },
  { id: 'cursor', label: 'Cursor', subtitle: '自动探测 Cursor.exe' },
  { id: 'antigravity', label: 'Antigravity IDE', subtitle: '自动探测 Antigravity' },
  { id: 'rider', label: 'JetBrains Rider', subtitle: '自动探测 rider64.exe' },
  { id: 'custom', label: '自定义外部 IDE', subtitle: '手动指定可执行文件与参数' }
]

const SETTINGS_NAV: Array<{
  id: SettingsTabId
  label: string
  hint: string
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>
}> = [
  { id: 'general', label: '常规与外观', hint: '主题 · 字号 · 通知 · 对话', icon: Palette },
  { id: 'shortcuts', label: '快捷键', hint: '全局 · 面板 · 标签 · Diff · 终端', icon: Keyboard },
  { id: 'prompts', label: '快捷提示词', hint: '全局 /短词 展开常用提示词', icon: FileText },
  { id: 'agent', label: 'Agent 与安全', hint: '默认引擎 · 看门狗 · 审批白名单', icon: Bot },
  { id: 'workbench', label: '审阅与终端', hint: 'Diff · Shell · 外部 IDE · CLI', icon: Terminal },
  { id: 'context', label: '上下文与压缩', hint: '双阈值自动压缩策略', icon: Gauge },
  { id: 'usage', label: '全局用量与配额', hint: '跨项目账本与配额窗口', icon: BarChart3 },
  { id: 'cache', label: '缓存与备份', hint: '私有目录 · TTL · 数据备份', icon: HardDrive },
  { id: 'remote', label: '远程访问', hint: '本地安全网关与隧道', icon: Radio }
]

function applyAppearancePreviewToDom(appearance: {
  colorMode?: ColorMode
  accentTheme: AccentThemeId
  uiDensity: UiDensity
  chatFontSize: number
  codeFontSize: number
}): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const effectiveTheme = resolveEffectiveColorMode(appearance.colorMode)
  root.dataset.theme = effectiveTheme
  root.dataset.colorMode = appearance.colorMode ?? 'dark'
  root.style.colorScheme = effectiveTheme
  root.dataset.accent = appearance.accentTheme
  root.dataset.density = appearance.uiDensity
  root.style.setProperty('--chat-font-size', `${appearance.chatFontSize}px`)
  root.style.setProperty('--code-font-size', `${appearance.codeFontSize}px`)
}

const SettingsModalContent: React.FC = () => {
  const {
    projects,
    selectedProjectId,
    settings,
    probe,
    sessions,
    settingsOpen,
    settingsTab,
    settingsFocusProjectId,
    setSettingsOpen,
    setSettingsTab,
    clearSettingsFocusProjectId,
    setOnboardingOpen,
    setCliHistoryImportOpen,
    updateSettings,
    updateProject,
    refreshProbe,
    refreshWorkspace,
    selectSession
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      selectedProjectId: s.selectedProjectId,
      settings: s.settings,
      probe: s.probe,
      sessions: s.sessions,
      settingsOpen: s.settingsOpen,
      settingsTab: s.settingsTab,
      settingsFocusProjectId: s.settingsFocusProjectId,
      setSettingsOpen: s.setSettingsOpen,
      setSettingsTab: s.setSettingsTab,
      clearSettingsFocusProjectId: s.clearSettingsFocusProjectId,
      setOnboardingOpen: s.setOnboardingOpen,
      setCliHistoryImportOpen: s.setCliHistoryImportOpen,
      updateSettings: s.updateSettings,
      updateProject: s.updateProject,
      refreshProbe: s.refreshProbe,
      refreshWorkspace: s.refreshWorkspace,
      selectSession: s.selectSession
    }))
  )
  const modelsBySession = useChatStore((s) => s.modelsBySession)
  const modelsByEngine = useChatStore((s) => s.modelsByEngine)
  const loadEngineModels = useChatStore((s) => s.loadEngineModels)
  const caps = useRemoteCapabilities()
  const isReadOnlyRemote = !caps.canModifyHostSettings
  const hostSessionKey = useRemoteHostStore((s) => `${s.mode}:${s.activeProfileId ?? 'local'}`)

  // Search & section jump state
  const [searchQuery, setSearchQuery] = useState('')
  const [highlightedSectionId, setHighlightedSectionId] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const pendingScrollSectionRef = useRef<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // General & Appearance draft state
  const [colorMode, setColorMode] = useState<ColorMode>('dark')
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
      : false
  )
  const [accentTheme, setAccentTheme] = useState<AccentThemeId>('cobalt')
  const [uiDensity, setUiDensity] = useState<UiDensity>('comfortable')
  const [chatFontSize, setChatFontSize] = useState<number>(14)
  const [codeFontSize, setCodeFontSize] = useState<number>(12.5)
  const [sendOnEnter, setSendOnEnter] = useState<boolean>(true)
  const [defaultExpandThinking, setDefaultExpandThinking] = useState<boolean>(false)
  const [defaultExpandTools, setDefaultExpandTools] = useState<boolean>(false)
  const [autoTagNewSessions, setAutoTagNewSessions] = useState<boolean>(true)
  const [confirmBeforeDeleteSession, setConfirmBeforeDeleteSession] = useState(true)

  // Desktop guard & notifications
  const [closeBehavior, setCloseBehavior] = useState<DesktopCloseBehavior>('ask')
  const [trayEnabled, setTrayEnabled] = useState(true)
  const [notifEnabled, setNotifEnabled] = useState(true)
  const [notifOnApproval, setNotifOnApproval] = useState(true)
  const [notifOnCompleted, setNotifOnCompleted] = useState(true)
  const [notifOnError, setNotifOnError] = useState(true)
  const [notifSoundEnabled, setNotifSoundEnabled] = useState(false)
  const [notifDnd, setNotifDnd] = useState(false)

  // Agent defaults, project defaults, watchdog & approval rules
  const [defaultEngine, setDefaultEngine] = useState<EngineId>('agy')
  const [defaultModel, setDefaultModel] = useState('')
  const [defaultMode, setDefaultMode] = useState<UnifiedMode>('approve-edits')
  const [projectDefaultTargetId, setProjectDefaultTargetId] = useState('')
  const [projectDefaultEngine, setProjectDefaultEngine] = useState<EngineId>('agy')
  const [projectDefaultModel, setProjectDefaultModel] = useState('')
  const [projectDefaultMode, setProjectDefaultMode] = useState<'inherit' | UnifiedMode>('inherit')
  const [savingProjectDefaults, setSavingProjectDefaults] = useState(false)
  const [projectDefaultsFeedback, setProjectDefaultsFeedback] = useState<{
    ok: boolean
    text: string
  } | null>(null)
  const projectDefaultsSectionRef = useRef<HTMLDivElement | null>(null)

  const [watchdogEnabled, setWatchdogEnabled] = useState(true)
  const [watchdogStallSeconds, setWatchdogStallSeconds] = useState('90')
  const [ruleDraftProjectId, setRuleDraftProjectId] = useState('')
  const [ruleDraftKind, setRuleDraftKind] = useState<ApprovalRuleKind>('file')
  const [ruleDraftMatchType, setRuleDraftMatchType] = useState<ApprovalRuleMatchType>('prefix')
  const [ruleDraftPattern, setRuleDraftPattern] = useState('')
  const [ruleMutating, setRuleMutating] = useState(false)
  const [ruleFeedback, setRuleFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  // Workbench: Diff, Terminal, External IDE & CLI/SVN
  const [diffLineWrap, setDiffLineWrap] = useState<boolean>(false)
  const [diffCollapseUnchanged, setDiffCollapseUnchanged] = useState<boolean>(false)
  const [terminalShell, setTerminalShell] = useState<TerminalShellPreset>('auto')
  const [terminalFontSize, setTerminalFontSize] = useState<number>(12.5)
  const [shortcuts, setShortcuts] = useState<ShortcutSettings>(() => ({
    ...DEFAULT_SHORTCUT_SETTINGS
  }))
  const [promptTemplates, setPromptTemplates] = useState<PromptTemplate[]>([])
  const [promptEditorDirty, setPromptEditorDirty] = useState(false)
  const promptEditorFlushRef = useRef<
    (() => { ok: true; templates: PromptTemplate[] } | { ok: false; error: string }) | null
  >(null)
  const registerPromptEditorFlush = useCallback(
    (
      fn:
        | (() => { ok: true; templates: PromptTemplate[] } | { ok: false; error: string })
        | null
    ) => {
      promptEditorFlushRef.current = fn
    },
    []
  )
  const [recordingShortcutId, setRecordingShortcutId] = useState<ShortcutActionId | null>(null)
  const [recordingHint, setRecordingHint] = useState<string | null>(null)
  const [shortcutFilter, setShortcutFilter] = useState('')
  const [svnPath, setSvnPath] = useState('')
  const [svnVerifying, setSvnVerifying] = useState(false)
  const [svnVerifyNotice, setSvnVerifyNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [probingCli, setProbingCli] = useState(false)
  const [probingIde, setProbingIde] = useState(false)
  const [doctorReport, setDoctorReport] = useState<DoctorDiagnosticsReport | null>(null)
  const [doctorLoading, setDoctorLoading] = useState(false)
  const [doctorError, setDoctorError] = useState<string | null>(null)
  const [doctorCopied, setDoctorCopied] = useState(false)
  const [doctorExpanded, setDoctorExpanded] = useState(false)
  const [shortcutCheatsheetExpanded, setShortcutCheatsheetExpanded] = useState(false)
  const [backupHistoryExpanded, setBackupHistoryExpanded] = useState(false)
  const doctorCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [idePresets, setIdePresets] = useState<ExternalIdePresetInfo[]>([])
  const [idePreset, setIdePreset] = useState<ExternalIdePresetId>('vscode')
  const [ideExecutablePath, setIdeExecutablePath] = useState('')
  const [ideArgsText, setIdeArgsText] = useState('--goto\n{file}:{line}:{col}')
  const [ideTesting, setIdeTesting] = useState(false)
  const [ideTestResult, setIdeTestResult] = useState<OpenInExternalIdeResult | null>(null)

  // Context & Auto-Compact
  const [compactEnabled, setCompactEnabled] = useState(true)
  const [maxTokens, setMaxTokens] = useState('512000')
  const [contextRatio, setContextRatio] = useState('70')
  const [overrideMode, setOverrideMode] = useState<'visual' | 'json'>('visual')
  const [overrideRows, setOverrideRows] = useState<ContextOverrideRow[]>([])
  const [overridesText, setOverridesText] = useState('{}')

  // Cache TTL & Backup
  const [ttlTmpAndTrashDays, setTtlTmpAndTrashDays] = useState('7')
  const [ttlAcceptedBaselinesDays, setTtlAcceptedBaselinesDays] = useState('7')
  const [ttlPendingBaselinesDays, setTtlPendingBaselinesDays] = useState('14')
  const [ttlCheckpointsAndHandoffDays, setTtlCheckpointsAndHandoffDays] = useState('60')
  const [ttlMaxDiskGb, setTtlMaxDiskGb] = useState('2')
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null)
  const [cacheLoading, setCacheLoading] = useState(false)
  const [cacheError, setCacheError] = useState<string | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const [cleanupResult, setCleanupResult] = useState<TtlCleanupResult | null>(null)
  const [pendingWarningsOpen, setPendingWarningsOpen] = useState(true)

  const [backupStatus, setBackupStatus] = useState<BackupStatus | null>(null)
  const [backupList, setBackupList] = useState<BackupArchiveInfo[]>([])
  const [backupLoading, setBackupLoading] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupNotice, setBackupNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const [remoteGatewayDirty, setRemoteGatewayDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const wasOpenRef = useRef(false)
  const activeNavRef = useRef<HTMLButtonElement | null>(null)
  const saveMsgTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const cacheStatsSeqRef = useRef(0)
  const backupSeqRef = useRef(0)
  const ideSeqRef = useRef(0)
  const doctorSeqRef = useRef(0)
  const doctorAttemptedRef = useRef(false)
  const saveInFlightRef = useRef(false)
  const backupActionInFlightRef = useRef(false)
  const cleanupInFlightRef = useRef(false)
  const ruleActionInFlightRef = useRef(false)
  const navConfirmInFlightRef = useRef(false)
  const browseInFlightRef = useRef(false)
  const svnVerifyInFlightRef = useRef(false)
  const projectDefaultsInFlightRef = useRef(false)
  const ruleComposingRef = useRef(false)
  const hostSessionKeyRef = useRef(hostSessionKey)
  hostSessionKeyRef.current = hostSessionKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cacheStatsSeqRef.current += 1
      backupSeqRef.current += 1
      ideSeqRef.current += 1
      doctorSeqRef.current += 1
      if (saveMsgTimerRef.current) {
        clearTimeout(saveMsgTimerRef.current)
        saveMsgTimerRef.current = null
      }
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = null
      }
      if (doctorCopyTimerRef.current) {
        clearTimeout(doctorCopyTimerRef.current)
        doctorCopyTimerRef.current = null
      }
    }
  }, [])

  // Invalidate in-flight probes/stats and reset host-scoped cached results when switching host
  useEffect(() => {
    cacheStatsSeqRef.current += 1
    backupSeqRef.current += 1
    ideSeqRef.current += 1
    doctorSeqRef.current += 1
    doctorAttemptedRef.current = false
    setDoctorReport(null)
    setDoctorError(null)
    setDoctorLoading(false)
    setCacheStats(null)
    setCacheError(null)
    setCacheLoading(false)
    setBackupStatus(null)
    setBackupList([])
    setBackupLoading(false)
    setIdePresets([])
    setProbingIde(false)
    setSvnVerifyNotice(null)
    setIdeTestResult(null)
  }, [hostSessionKey])

  const restorePersistedAppearancePreview = useCallback(() => {
    if (!settings?.appearance) return
    applyAppearancePreviewToDom(settings.appearance)
  }, [settings?.appearance])

  const hydrateFromSettings = useCallback((src: NonNullable<typeof settings>) => {
    const draft = buildSettingsDraftFromSettings(src)
    setColorMode(draft.colorMode)
    setAccentTheme(draft.accentTheme)
    setUiDensity(draft.uiDensity)
    setChatFontSize(draft.chatFontSize)
    setCodeFontSize(draft.codeFontSize)
    setSendOnEnter(draft.sendOnEnter)
    setDefaultExpandThinking(draft.defaultExpandThinking)
    setDefaultExpandTools(draft.defaultExpandTools)
    setAutoTagNewSessions(draft.autoTagNewSessions)
    setConfirmBeforeDeleteSession(draft.confirmBeforeDeleteSession)
    setDefaultEngine(draft.defaultEngine)
    setDefaultModel(draft.defaultModel)
    setDefaultMode(draft.defaultMode)
    setCloseBehavior(draft.closeBehavior)
    setTrayEnabled(draft.trayEnabled)
    setNotifEnabled(draft.notifEnabled)
    setNotifOnApproval(draft.notifOnApproval)
    setNotifOnCompleted(draft.notifOnCompleted)
    setNotifOnError(draft.notifOnError)
    setNotifSoundEnabled(draft.notifSoundEnabled)
    setNotifDnd(draft.notifDnd)
    setWatchdogEnabled(draft.watchdogEnabled)
    setWatchdogStallSeconds(draft.watchdogStallSeconds)
    setDiffLineWrap(draft.diffLineWrap)
    setDiffCollapseUnchanged(draft.diffCollapseUnchanged)
    setTerminalShell(draft.terminalShell)
    setTerminalFontSize(draft.terminalFontSize)
    setShortcuts({ ...draft.shortcuts })
    setPromptTemplates(draft.promptTemplates.map((tpl) => ({ ...tpl })))
    setPromptEditorDirty(false)
    setRecordingShortcutId(null)
    setRecordingHint(null)
    setSvnPath(draft.svnPath)
    setIdePreset(draft.idePreset)
    setIdeExecutablePath(draft.ideExecutablePath)
    setIdeArgsText(draft.ideArgsText)
    setCompactEnabled(draft.compactEnabled)
    setMaxTokens(draft.maxTokens)
    setContextRatio(draft.contextRatio)
    setOverridesText(draft.overridesText)
    setOverrideRows(overridesRecordToRows(src.autoCompact.overrides ?? {}))
    setOverrideMode('visual')
    setTtlTmpAndTrashDays(draft.ttlTmpAndTrashDays)
    setTtlAcceptedBaselinesDays(draft.ttlAcceptedBaselinesDays)
    setTtlPendingBaselinesDays(draft.ttlPendingBaselinesDays)
    setTtlCheckpointsAndHandoffDays(draft.ttlCheckpointsAndHandoffDays)
    setTtlMaxDiskGb(draft.ttlMaxDiskGb)
    setIdeTestResult(null)
    setSvnVerifyNotice(null)
    setRuleFeedback(null)
    setProjectDefaultsFeedback(null)
    setError(null)
  }, [])

  // Live preview appearance changes while modal is open (reverts cleanly on cancel/reset)
  useEffect(() => {
    if (!settingsOpen || !settings) return
    const applyDraftPreview = () => {
      applyAppearancePreviewToDom({
        colorMode,
        accentTheme,
        uiDensity,
        chatFontSize,
        codeFontSize
      })
    }
    applyDraftPreview()

    if (
      colorMode === 'system' &&
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
      const mq = window.matchMedia('(prefers-color-scheme: light)')
      const onChange = () => {
        setSystemPrefersLight(mq.matches)
        applyDraftPreview()
      }
      setSystemPrefersLight(mq.matches)
      mq.addEventListener?.('change', onChange)
      return () => mq.removeEventListener?.('change', onChange)
    }
    return undefined
  }, [settingsOpen, settings, colorMode, accentTheme, uiDensity, chatFontSize, codeFontSize])

  const effectiveProjectDefaultId = useMemo(() => {
    if (projectDefaultTargetId && projects.some((p) => p.id === projectDefaultTargetId)) {
      return projectDefaultTargetId
    }
    if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) {
      return selectedProjectId
    }
    return projects[0]?.id ?? ''
  }, [projectDefaultTargetId, selectedProjectId, projects])

  const selectedProjectForDefaults = useMemo(
    () => projects.find((p) => p.id === effectiveProjectDefaultId) ?? null,
    [projects, effectiveProjectDefaultId]
  )

  useEffect(() => {
    if (!settingsOpen || !settingsFocusProjectId) return
    if (projects.some((p) => p.id === settingsFocusProjectId)) {
      setProjectDefaultTargetId(settingsFocusProjectId)
      setProjectDefaultsFeedback(null)
    }
    clearSettingsFocusProjectId()
    requestAnimationFrame(() => {
      projectDefaultsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }, [settingsOpen, settingsFocusProjectId, projects, clearSettingsFocusProjectId])

  const selectedProjectDefaultsId = selectedProjectForDefaults?.id ?? null
  const selectedProjectDefaultsEngine = selectedProjectForDefaults?.defaultEngine
  const selectedProjectDefaultsModel = selectedProjectForDefaults?.defaultModel ?? ''
  const selectedProjectDefaultsMode = selectedProjectForDefaults?.defaultMode ?? 'inherit'

  useEffect(() => {
    if (!selectedProjectDefaultsId || !selectedProjectDefaultsEngine) return
    setProjectDefaultEngine(selectedProjectDefaultsEngine)
    setProjectDefaultModel(selectedProjectDefaultsModel)
    setProjectDefaultMode(selectedProjectDefaultsMode)
  }, [
    selectedProjectDefaultsId,
    selectedProjectDefaultsEngine,
    selectedProjectDefaultsModel,
    selectedProjectDefaultsMode
  ])

  useEffect(() => {
    if (!settingsOpen) return
    void loadEngineModels(defaultEngine)
    void loadEngineModels(projectDefaultEngine)
  }, [settingsOpen, defaultEngine, projectDefaultEngine, loadEngineModels])

  // Scroll to target section after jumping from Settings Search
  useEffect(() => {
    if (!settingsOpen || !pendingScrollSectionRef.current) return
    const targetId = pendingScrollSectionRef.current
    pendingScrollSectionRef.current = null
    requestAnimationFrame(() => {
      const container = scrollContainerRef.current
      if (!container) return
      const el = container.querySelector<HTMLElement>(`[data-settings-section="${targetId}"]`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        setHighlightedSectionId(targetId)
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = setTimeout(() => {
          highlightTimerRef.current = null
          setHighlightedSectionId(null)
        }, 1600)
      }
    })
  }, [settingsOpen, settingsTab])

  const globalKnownModels = useMemo(
    () => collectKnownModelsForEngine(defaultEngine, sessions, modelsBySession, modelsByEngine),
    [defaultEngine, sessions, modelsBySession, modelsByEngine]
  )

  const projectKnownModels = useMemo(
    () =>
      collectKnownModelsForEngine(projectDefaultEngine, sessions, modelsBySession, modelsByEngine),
    [projectDefaultEngine, sessions, modelsBySession, modelsByEngine]
  )

  const isProjectDefaultsDirty = useMemo(() => {
    if (!selectedProjectForDefaults) return false
    const nextModel = projectDefaultModel.trim() || null
    const nextMode = projectDefaultMode === 'inherit' ? null : projectDefaultMode
    return (
      selectedProjectForDefaults.defaultEngine !== projectDefaultEngine ||
      (selectedProjectForDefaults.defaultModel ?? null) !== nextModel ||
      (selectedProjectForDefaults.defaultMode ?? null) !== nextMode
    )
  }, [selectedProjectForDefaults, projectDefaultEngine, projectDefaultModel, projectDefaultMode])

  const handleSaveProjectDefaults = useCallback(async () => {
    if (
      !selectedProjectForDefaults ||
      isReadOnlyRemote ||
      savingProjectDefaults ||
      projectDefaultsInFlightRef.current
    ) {
      return
    }
    projectDefaultsInFlightRef.current = true
    setSavingProjectDefaults(true)
    setProjectDefaultsFeedback(null)
    try {
      await updateProject(selectedProjectForDefaults.id, {
        defaultEngine: projectDefaultEngine,
        defaultModel: projectDefaultModel.trim() || null,
        defaultMode: projectDefaultMode === 'inherit' ? null : projectDefaultMode
      })
      if (!mountedRef.current) return
      setProjectDefaultsFeedback({
        ok: true,
        text: `已保存「${selectedProjectForDefaults.name}」默认会话配置`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setProjectDefaultsFeedback({
        ok: false,
        text: `保存项目默认配置失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      projectDefaultsInFlightRef.current = false
      if (mountedRef.current) {
        setSavingProjectDefaults(false)
      }
    }
  }, [
    selectedProjectForDefaults,
    isReadOnlyRemote,
    savingProjectDefaults,
    updateProject,
    projectDefaultEngine,
    projectDefaultModel,
    projectDefaultMode
  ])

  const loadCacheStats = useCallback(async () => {
    const reqSeq = ++cacheStatsSeqRef.current
    const hostKey = hostSessionKeyRef.current
    setCacheLoading(true)
    setCacheError(null)
    try {
      const stats = await transport.getCacheStats()
      if (!mountedRef.current || reqSeq !== cacheStatsSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setCacheStats(stats)
    } catch (err) {
      if (!mountedRef.current || reqSeq !== cacheStatsSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setCacheError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqSeq === cacheStatsSeqRef.current && hostKey === hostSessionKeyRef.current) {
        setCacheLoading(false)
      }
    }
  }, [])

  const loadBackupData = useCallback(async () => {
    const reqSeq = ++backupSeqRef.current
    const hostKey = hostSessionKeyRef.current
    if (isReadOnlyRemote) {
      setBackupStatus(null)
      setBackupList([])
      setBackupLoading(false)
      return
    }
    setBackupLoading(true)
    try {
      const [status, list] = await Promise.all([
        transport.getBackupStatus(),
        transport.listBackups()
      ])
      if (!mountedRef.current || reqSeq !== backupSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setBackupStatus(status)
      setBackupList(list)
    } catch (err) {
      if (!mountedRef.current || reqSeq !== backupSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setBackupNotice({
        ok: false,
        text: `加载备份状态失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      if (mountedRef.current && reqSeq === backupSeqRef.current && hostKey === hostSessionKeyRef.current) {
        setBackupLoading(false)
      }
    }
  }, [isReadOnlyRemote])

  const refreshIdePresets = useCallback(async () => {
    const reqSeq = ++ideSeqRef.current
    const hostKey = hostSessionKeyRef.current
    setProbingIde(true)
    try {
      const list = await transport.listExternalIdePresets()
      if (!mountedRef.current || reqSeq !== ideSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setIdePresets(list)
    } catch {
      // Ignore probe error in restricted test environments
    } finally {
      if (mountedRef.current && reqSeq === ideSeqRef.current && hostKey === hostSessionKeyRef.current) {
        setProbingIde(false)
      }
    }
  }, [])

  const handleRefreshCliProbe = useCallback(async () => {
    setProbingCli(true)
    try {
      await refreshProbe()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setProbingCli(false)
      }
    }
  }, [refreshProbe])

  const runDoctorCheck = useCallback(async () => {
    const reqSeq = ++doctorSeqRef.current
    const hostKey = hostSessionKeyRef.current
    doctorAttemptedRef.current = true
    if (isReadOnlyRemote) {
      setDoctorReport(null)
      setDoctorError(null)
      setDoctorLoading(false)
      return
    }
    setDoctorLoading(true)
    setDoctorError(null)
    try {
      const report = await transport.runDoctorDiagnostics()
      if (!mountedRef.current || reqSeq !== doctorSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setDoctorReport(report)
    } catch (err) {
      if (!mountedRef.current || reqSeq !== doctorSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setDoctorError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqSeq === doctorSeqRef.current && hostKey === hostSessionKeyRef.current) {
        setDoctorLoading(false)
      }
    }
  }, [isReadOnlyRemote])

  const handleCopyDoctorSummary = useCallback(async () => {
    if (!doctorReport) return
    const ok = await copyToClipboard(doctorReport.redactedSummaryText)
    if (!ok) {
      setDoctorError('剪贴板写入受限，请稍后重试复制诊断摘要')
      return
    }
    setDoctorCopied(true)
    if (doctorCopyTimerRef.current) clearTimeout(doctorCopyTimerRef.current)
    doctorCopyTimerRef.current = setTimeout(() => {
      doctorCopyTimerRef.current = null
      if (mountedRef.current) {
        setDoctorCopied(false)
      }
    }, 1800)
  }, [doctorReport])

  useEffect(() => {
    if (!settingsOpen || settingsTab !== 'workbench' || isReadOnlyRemote) return
    if (!doctorReport && !doctorLoading && !doctorError && !doctorAttemptedRef.current) {
      void runDoctorCheck()
    }
  }, [settingsOpen, settingsTab, isReadOnlyRemote, doctorReport, doctorLoading, doctorError, runDoctorCheck])

  useEffect(() => {
    if (!settingsOpen || !settings) {
      wasOpenRef.current = false
      doctorAttemptedRef.current = false
      cacheStatsSeqRef.current += 1
      backupSeqRef.current += 1
      ideSeqRef.current += 1
      doctorSeqRef.current += 1
      setRemoteGatewayDirty(false)
      setSearchQuery('')
      setHighlightedSectionId(null)
      return
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true
      hydrateFromSettings(settings)
      setRemoteGatewayDirty(false)
      setSaveMessage(null)
      setCleanupResult(null)
      setBackupNotice(null)
      void loadCacheStats()
      void loadBackupData()
      void refreshIdePresets()
    }
  }, [settingsOpen, settings, hydrateFromSettings, loadCacheStats, loadBackupData, refreshIdePresets])

  // Keep overridesText in sync when editing in visual mode
  const visualRowsValidation = useMemo(() => rowsToOverridesRecord(overrideRows), [overrideRows])
  const jsonTextValidation = useMemo(() => parseOverridesJsonText(overridesText), [overridesText])

  const effectiveOverridesText = useMemo(() => {
    if (overrideMode === 'json') return overridesText
    if (visualRowsValidation.ok) {
      return JSON.stringify(visualRowsValidation.overrides, null, 2)
    }
    // Preserve dirty signal when visual rows are incomplete/invalid
    return `__visual_draft__:${JSON.stringify(overrideRows)}`
  }, [overrideMode, overridesText, visualRowsValidation, overrideRows])

  // Register non-empty settings search on LIFO modalEscapeStack so Esc clears search before closing modal
  const hasSearchQuery = searchQuery.length > 0
  useEffect(() => {
    if (!settingsOpen || !hasSearchQuery) return
    return pushModalEscape(() => {
      setSearchQuery('')
      setHighlightedSectionId(null)
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus()
      })
    })
  }, [settingsOpen, hasSearchQuery])

  // Capture-phase Ctrl+F / Cmd+F inside open SettingsModal focuses and selects the settings search input
  useEffect(() => {
    if (!settingsOpen) return
    const onFindKeyDown = (e: KeyboardEvent) => {
      const hasNestedDialog =
        Boolean(document.querySelector('.modal-backdrop--confirm')) ||
        document.querySelectorAll('.modal-backdrop').length > 1
      if (
        !shouldFocusSettingsSearchShortcut(
          {
            key: e.key,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            isComposing: e.isComposing,
            keyCode: e.keyCode,
            defaultPrevented: e.defaultPrevented
          },
          {
            settingsOpen,
            isRecordingShortcut: Boolean(recordingShortcutId),
            hasNestedDialog
          }
        )
      ) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      const input = searchInputRef.current
      if (input) {
        input.focus()
        input.select()
      }
    }
    window.addEventListener('keydown', onFindKeyDown, true)
    return () => window.removeEventListener('keydown', onFindKeyDown, true)
  }, [settingsOpen, recordingShortcutId])

  // Capture-phase key recorder when editing a customizable shortcut (Esc cancels without closing SettingsModal)
  useEffect(() => {
    if (!recordingShortcutId || !settingsOpen || isReadOnlyRemote) return
    const popEscape = pushModalEscape(() => {
      setRecordingShortcutId(null)
      setRecordingHint(null)
    })
    const onRecordKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setRecordingShortcutId(null)
        setRecordingHint(null)
        return
      }
      const res = captureShortcutFromEvent({
        key: e.key,
        code: e.code,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey
      })
      if (!res.ok) {
        if (res.reason === 'needs-modifier') {
          e.preventDefault()
          e.stopPropagation()
          setRecordingHint('请搭配 Ctrl / Alt / Meta 修饰键，或使用 F1–F12 功能键（按 Esc 取消）')
        }
        return
      }
      e.preventDefault()
      e.stopPropagation()
      setShortcuts((prev) => ({ ...prev, [recordingShortcutId]: res.binding }))
      setRecordingShortcutId(null)
      setRecordingHint(null)
    }
    window.addEventListener('keydown', onRecordKeyDown, true)
    return () => {
      popEscape()
      window.removeEventListener('keydown', onRecordKeyDown, true)
    }
  }, [recordingShortcutId, settingsOpen, isReadOnlyRemote])

  const shortcutConflicts = useMemo(() => detectShortcutConflicts(shortcuts), [shortcuts])
  const shortcutConflictCount = useMemo(
    () => Object.values(shortcutConflicts).filter(Boolean).length,
    [shortcutConflicts]
  )
  const customizedShortcutCount = useMemo(() => countCustomizedShortcuts(shortcuts), [shortcuts])
  const shortcutsModifiedFromDefault = useMemo(
    () => !areShortcutSettingsEqual(shortcuts, DEFAULT_SHORTCUT_SETTINGS),
    [shortcuts]
  )

  const baselineDraft = useMemo<SettingsDraftSnapshot | null>(
    () => (settings ? buildSettingsDraftFromSettings(settings) : null),
    [settings]
  )

  const currentDraft = useMemo<SettingsDraftSnapshot>(
    () => ({
      defaultEngine,
      defaultModel,
      defaultMode,
      svnPath,
      idePreset,
      ideExecutablePath,
      ideArgsText,
      compactEnabled,
      maxTokens,
      contextRatio,
      overridesText: effectiveOverridesText,
      closeBehavior,
      trayEnabled,
      notifEnabled,
      notifOnApproval,
      notifOnCompleted,
      notifOnError,
      notifSoundEnabled,
      notifDnd,
      watchdogEnabled,
      watchdogStallSeconds,
      confirmBeforeDeleteSession,
      colorMode,
      accentTheme,
      uiDensity,
      chatFontSize,
      codeFontSize,
      sendOnEnter,
      defaultExpandThinking,
      defaultExpandTools,
      autoTagNewSessions,
      diffLineWrap,
      diffCollapseUnchanged,
      terminalShell,
      terminalFontSize,
      shortcuts,
      promptTemplates,
      ttlTmpAndTrashDays,
      ttlAcceptedBaselinesDays,
      ttlPendingBaselinesDays,
      ttlCheckpointsAndHandoffDays,
      ttlMaxDiskGb
    }),
    [
      defaultEngine,
      defaultModel,
      defaultMode,
      svnPath,
      idePreset,
      ideExecutablePath,
      ideArgsText,
      compactEnabled,
      maxTokens,
      contextRatio,
      effectiveOverridesText,
      closeBehavior,
      trayEnabled,
      notifEnabled,
      notifOnApproval,
      notifOnCompleted,
      notifOnError,
      notifSoundEnabled,
      notifDnd,
      watchdogEnabled,
      watchdogStallSeconds,
      confirmBeforeDeleteSession,
      colorMode,
      accentTheme,
      uiDensity,
      chatFontSize,
      codeFontSize,
      sendOnEnter,
      defaultExpandThinking,
      defaultExpandTools,
      autoTagNewSessions,
      diffLineWrap,
      diffCollapseUnchanged,
      terminalShell,
      terminalFontSize,
      shortcuts,
      promptTemplates,
      ttlTmpAndTrashDays,
      ttlAcceptedBaselinesDays,
      ttlPendingBaselinesDays,
      ttlCheckpointsAndHandoffDays,
      ttlMaxDiskGb
    ]
  )

  const isDirty = useMemo(() => {
    if (!baselineDraft || isReadOnlyRemote) return false
    return isSettingsDraftDirty(baselineDraft, currentDraft)
  }, [baselineDraft, currentDraft, isReadOnlyRemote])

  const dirtyTabs = useMemo(() => {
    if (!baselineDraft || isReadOnlyRemote) return new Set<SettingsTabId>()
    const tabs = getDirtySettingsTabs(baselineDraft, currentDraft, remoteGatewayDirty)
    if (promptEditorDirty) tabs.add('prompts')
    if (isProjectDefaultsDirty) tabs.add('agent')
    return tabs
  }, [
    baselineDraft,
    currentDraft,
    remoteGatewayDirty,
    promptEditorDirty,
    isProjectDefaultsDirty,
    isReadOnlyRemote
  ])

  const hasAnyDirty =
    isDirty ||
    (!isReadOnlyRemote && (remoteGatewayDirty || isProjectDefaultsDirty || promptEditorDirty))

  const maxTokensCheck = useMemo(() => validateAutoCompactMaxTokens(maxTokens), [maxTokens])
  const contextRatioCheck = useMemo(() => validateAutoCompactRatioPct(contextRatio), [contextRatio])
  const watchdogCheck = useMemo(
    () => validateWatchdogStallSeconds(watchdogStallSeconds),
    [watchdogStallSeconds]
  )
  const ttlTmpCheck = useMemo(
    () => validateTtlDaysInput(ttlTmpAndTrashDays, 'tmp/trash 保留天数'),
    [ttlTmpAndTrashDays]
  )
  const ttlAcceptedCheck = useMemo(
    () => validateTtlDaysInput(ttlAcceptedBaselinesDays, '已接受基线保留天数'),
    [ttlAcceptedBaselinesDays]
  )
  const ttlPendingCheck = useMemo(
    () => validateTtlDaysInput(ttlPendingBaselinesDays, '未决基线保留天数'),
    [ttlPendingBaselinesDays]
  )
  const ttlCkptCheck = useMemo(
    () => validateTtlDaysInput(ttlCheckpointsAndHandoffDays, '压缩/交接文档保留天数'),
    [ttlCheckpointsAndHandoffDays]
  )
  const ttlMaxDiskCheck = useMemo(
    () => validateCacheMaxDiskGbInput(ttlMaxDiskGb),
    [ttlMaxDiskGb]
  )

  const rulePreview = useMemo(
    () =>
      formatAutoCompactRulePreview(
        compactEnabled,
        maxTokensCheck.valid ? maxTokensCheck.value : null,
        contextRatioCheck.valid ? contextRatioCheck.pct : null
      ),
    [compactEnabled, maxTokensCheck, contextRatioCheck]
  )

  const cacheBarSummary = useMemo(
    () => (cacheStats ? computeCacheBarSegments(cacheStats) : null),
    [cacheStats]
  )

  const searchResults = useMemo(() => searchSettingsCatalog(searchQuery), [searchQuery])
  const searchSectionState = useMemo(
    () => resolveSettingsSearchSectionState(searchResults, settingsTab, searchQuery),
    [searchResults, settingsTab, searchQuery]
  )

  const effectiveRuleProjectId = useMemo(() => {
    if (ruleDraftProjectId && projects.some((p) => p.id === ruleDraftProjectId)) {
      return ruleDraftProjectId
    }
    return projects[0]?.id ?? ''
  }, [ruleDraftProjectId, projects])

  const projectApprovalRuleGroups = useMemo(() => {
    const map = settings?.approvalRulesByProject ?? {}
    const projectNameById = new Map(projects.map((p) => [p.id, p.name]))
    return Object.entries(map)
      .filter(([, list]) => Array.isArray(list) && list.length > 0)
      .map(([projectId, rules]) => ({
        projectId,
        projectName: projectNameById.get(projectId) ?? `项目 (${projectId.slice(0, 8)})`,
        rules
      }))
  }, [settings?.approvalRulesByProject, projects])

  const totalProjectApprovalRules = useMemo(
    () => projectApprovalRuleGroups.reduce((sum, g) => sum + g.rules.length, 0),
    [projectApprovalRuleGroups]
  )

  const syncSettingsFromCore = useCallback(async () => {
    const latest = await transport.getSettings()
    useWorkspaceStore.setState({ settings: latest })
  }, [])

  const handleAddProjectApprovalRule = useCallback(async () => {
    if (isReadOnlyRemote || ruleMutating || ruleActionInFlightRef.current) return
    const targetProjectId = effectiveRuleProjectId
    const pattern = ruleDraftPattern.trim()
    if (!targetProjectId) {
      setRuleFeedback({ ok: false, text: '请先在左侧添加至少一个本地项目。' })
      return
    }
    if (!pattern) {
      setRuleFeedback({ ok: false, text: '请输入要加白的命令或路径匹配模式。' })
      return
    }
    ruleActionInFlightRef.current = true
    setRuleMutating(true)
    setRuleFeedback(null)
    try {
      const created = await transport.addApprovalRule({
        scope: 'project',
        projectId: targetProjectId,
        kind: ruleDraftKind,
        matchType: ruleDraftMatchType,
        pattern
      })
      await syncSettingsFromCore()
      if (!mountedRef.current) return
      setRuleDraftPattern('')
      setRuleFeedback({
        ok: true,
        text: `已添加项目白名单规则：${created.pattern}`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setRuleFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      ruleActionInFlightRef.current = false
      if (mountedRef.current) {
        setRuleMutating(false)
      }
    }
  }, [
    isReadOnlyRemote,
    ruleMutating,
    effectiveRuleProjectId,
    ruleDraftPattern,
    ruleDraftKind,
    ruleDraftMatchType,
    syncSettingsFromCore
  ])

  const handleRemoveProjectApprovalRule = useCallback(
    async (projectId: string, ruleId: string) => {
      if (isReadOnlyRemote || ruleMutating || ruleActionInFlightRef.current) return
      ruleActionInFlightRef.current = true
      setRuleMutating(true)
      setRuleFeedback(null)
      try {
        await transport.removeApprovalRule({ scope: 'project', projectId, ruleId })
        await syncSettingsFromCore()
        if (!mountedRef.current) return
        setRuleFeedback({ ok: true, text: '已移除审批白名单规则' })
      } catch (err) {
        if (!mountedRef.current) return
        setRuleFeedback({
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        })
      } finally {
        ruleActionInFlightRef.current = false
        if (mountedRef.current) {
          setRuleMutating(false)
        }
      }
    },
    [isReadOnlyRemote, ruleMutating, syncSettingsFromCore]
  )

  const handleClearProjectApprovalRules = useCallback(
    async (projectId: string, projectName: string, count: number) => {
      if (isReadOnlyRemote || ruleMutating || ruleActionInFlightRef.current) return
      ruleActionInFlightRef.current = true
      try {
        const confirmed = await confirmAction({
          title: `清空「${projectName}」的审批白名单？`,
          message: `确定清空该项目下全部 ${count} 条持久化审批白名单规则吗？清空后后续写入或命令将重新弹出人工审批。`,
          confirmLabel: '确认清空',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return
        setRuleMutating(true)
        setRuleFeedback(null)
        await transport.removeApprovalRule({ scope: 'project', projectId, ruleId: '*' })
        await syncSettingsFromCore()
        if (!mountedRef.current) return
        setRuleFeedback({ ok: true, text: `已清空「${projectName}」的全部审批白名单规则` })
      } catch (err) {
        if (!mountedRef.current) return
        setRuleFeedback({
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        })
      } finally {
        ruleActionInFlightRef.current = false
        if (mountedRef.current) {
          setRuleMutating(false)
        }
      }
    },
    [isReadOnlyRemote, ruleMutating, syncSettingsFromCore]
  )

  const handleUpdateBackupPolicy = useCallback(
    async (patch: Partial<{ autoEnabled: boolean; keepCount: number; intervalHours: number }>) => {
      if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
      backupActionInFlightRef.current = true
      setBackupBusy(true)
      setBackupNotice(null)
      try {
        const current = settings?.backup ?? { autoEnabled: true, keepCount: 7, intervalHours: 24 }
        await updateSettings({
          backup: {
            ...current,
            ...patch
          }
        })
        await loadBackupData()
      } catch (err) {
        if (!mountedRef.current) return
        setBackupNotice({
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        })
      } finally {
        backupActionInFlightRef.current = false
        if (mountedRef.current) {
          setBackupBusy(false)
        }
      }
    },
    [isReadOnlyRemote, backupBusy, settings?.backup, updateSettings, loadBackupData]
  )

  const handleCreateBackupNow = useCallback(async () => {
    if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
    backupActionInFlightRef.current = true
    setBackupBusy(true)
    setBackupNotice(null)
    try {
      const created = await transport.createBackupNow()
      await loadBackupData()
      if (!mountedRef.current) return
      setBackupNotice({
        ok: true,
        text: `已创建本地热备份：${created.fileName}（${formatBytes(created.sizeBytes)}）`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setBackupNotice({
        ok: false,
        text: `立即备份失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      backupActionInFlightRef.current = false
      if (mountedRef.current) {
        setBackupBusy(false)
      }
    }
  }, [isReadOnlyRemote, backupBusy, loadBackupData])

  const handleExportBackupArchive = useCallback(async () => {
    if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
    backupActionInFlightRef.current = true
    setBackupBusy(true)
    setBackupNotice(null)
    try {
      const res = await transport.exportBackupArchive()
      if (!mountedRef.current || res.canceled || !res.savedPath) {
        return
      }
      setBackupNotice({
        ok: true,
        text: `已导出脱敏归档（${formatBytes(res.sizeBytes)}）：${res.savedPath}`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setBackupNotice({
        ok: false,
        text: `导出备份包失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      backupActionInFlightRef.current = false
      if (mountedRef.current) {
        setBackupBusy(false)
      }
    }
  }, [isReadOnlyRemote, backupBusy])

  const handleRestoreBackup = useCallback(
    async (fileName?: string) => {
      if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
      backupActionInFlightRef.current = true
      try {
        const confirmed = await confirmAction({
          title: fileName ? '确认从此历史备份还原数据？' : '确认从外部备份包还原数据？',
          message: fileName
            ? `即将使用「${fileName}」覆盖当前本地数据库与配置文件。`
            : '即将选择本地 .patchbay-backup.json.gz 归档文件并覆盖当前本地数据库与配置文件。',
          details: [
            '还原前将严格校验 gzip 结构、dbSha256、settingsSha256 与 SQLite PRAGMA quick_check。',
            '所有校验通过后，系统会先为当前运行库自动拍一份 pre-restore 应急备份再执行替换。',
            '为确保远端安全，备份包不包含也不导入已配对远端设备凭据，远端网关将保持关闭态。'
          ],
          confirmLabel: '确认安全还原',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return

        setBackupBusy(true)
        setBackupNotice(null)
        const res = await transport.restoreBackupArchive(fileName ? { fileName } : undefined)
        if (!mountedRef.current || res.canceled) return
        if (res.hotReloaded) {
          await Promise.all([refreshWorkspace(), syncSettingsFromCore(), loadCacheStats()])
          const latestSettings = useWorkspaceStore.getState().settings
          if (latestSettings && mountedRef.current) {
            hydrateFromSettings(latestSettings)
          }
        }
        await loadBackupData()
        if (!mountedRef.current) return
        setBackupNotice({
          ok: res.restored,
          text: res.message
        })
      } catch (err) {
        if (!mountedRef.current) return
        setBackupNotice({
          ok: false,
          text: `还原失败（当前数据未被修改）：${err instanceof Error ? err.message : String(err)}`
        })
      } finally {
        backupActionInFlightRef.current = false
        if (mountedRef.current) {
          setBackupBusy(false)
        }
      }
    },
    [
      isReadOnlyRemote,
      backupBusy,
      refreshWorkspace,
      syncSettingsFromCore,
      loadCacheStats,
      hydrateFromSettings,
      loadBackupData
    ]
  )

  const handleRequestClose = useCallback(async () => {
    if (saving || navConfirmInFlightRef.current) return
    navConfirmInFlightRef.current = true
    try {
      if (hasAnyDirty && !isReadOnlyRemote) {
        const message =
          remoteGatewayDirty && !isDirty && !isProjectDefaultsDirty
            ? '远程访问网关配置有尚未保存的修改，关闭后将丢失这些更改。'
            : isProjectDefaultsDirty && !isDirty && !remoteGatewayDirty
              ? '当前「项目默认会话配置」有尚未保存的修改，关闭后将丢失这些更改。'
              : '当前设置中心有尚未保存的修改，关闭后将丢失这些更改。'
        const discard = await confirmAction({
          title: '放弃未保存的设置更改？',
          message,
          confirmLabel: '放弃并关闭',
          cancelLabel: '继续编辑',
          tone: 'danger'
        })
        if (!discard || !mountedRef.current) return
      }
      restorePersistedAppearancePreview()
      setRemoteGatewayDirty(false)
      setSettingsOpen(false)
    } finally {
      navConfirmInFlightRef.current = false
    }
  }, [
    saving,
    hasAnyDirty,
    isDirty,
    remoteGatewayDirty,
    isProjectDefaultsDirty,
    isReadOnlyRemote,
    restorePersistedAppearancePreview,
    setSettingsOpen
  ])

  if (!settingsOpen || !settings) return null

  const currentPresetInfo = idePresets.find((p) => p.id === idePreset) ?? null
  const showSaveFooter =
    settingsTab === 'general' ||
    settingsTab === 'shortcuts' ||
    settingsTab === 'prompts' ||
    settingsTab === 'agent' ||
    settingsTab === 'workbench' ||
    settingsTab === 'context' ||
    settingsTab === 'cache' ||
    isDirty ||
    promptEditorDirty

  const idePresetCards = FALLBACK_IDE_PRESETS.map((fallback) => {
    const detected = idePresets.find((p) => p.id === fallback.id)
    return {
      id: fallback.id,
      label: detected?.label ?? fallback.label,
      available: detected?.available ?? false,
      detectedPath: detected?.detectedPath ?? null,
      subtitle: fallback.subtitle,
      isCustom: fallback.id === 'custom'
    }
  })

  const handleSelectTab = async (tab: SettingsTabId) => {
    if (tab === settingsTab || navConfirmInFlightRef.current) return
    if (settingsTab === 'remote' && remoteGatewayDirty && !isReadOnlyRemote) {
      navConfirmInFlightRef.current = true
      try {
        const discard = await confirmAction({
          title: '放弃未保存的远程网关更改？',
          message: '远程访问网关配置有尚未保存的修改，切换分类后将丢失这些更改。',
          confirmLabel: '放弃并切换',
          cancelLabel: '留在远程访问',
          tone: 'danger'
        })
        if (!discard || !mountedRef.current) return
        setRemoteGatewayDirty(false)
      } finally {
        navConfirmInFlightRef.current = false
      }
    }
    if (settingsTab === 'prompts' && promptEditorDirty && !isReadOnlyRemote) {
      const flushRes = promptEditorFlushRef.current?.()
      if (flushRes && !flushRes.ok) {
        navConfirmInFlightRef.current = true
        try {
          const discard = await confirmAction({
            title: '放弃正在编辑的快捷提示词？',
            message: `${flushRes.error}。若现在切换分类，正在编辑的模板表单内容将被丢弃。`,
            confirmLabel: '放弃并切换',
            cancelLabel: '继续编辑',
            tone: 'danger'
          })
          if (!discard || !mountedRef.current) return
          setPromptEditorDirty(false)
        } finally {
          navConfirmInFlightRef.current = false
        }
      }
    }
    setSaveMessage(null)
    setError(null)
    setRecordingShortcutId(null)
    setRecordingHint(null)
    setIdeTestResult(null)
    setSvnVerifyNotice(null)
    setSettingsTab(tab)
    if (tab === 'cache') {
      void loadCacheStats()
      void loadBackupData()
    }
  }

  const handleJumpSearchResult = async (entry: SettingsSearchEntry) => {
    if (entry.sectionId === 'section-doctor') setDoctorExpanded(true)
    if (entry.sectionId === 'section-data-backup') setBackupHistoryExpanded(true)
    pendingScrollSectionRef.current = entry.sectionId
    if (entry.tab !== settingsTab) {
      await handleSelectTab(entry.tab)
    } else {
      const container = scrollContainerRef.current
      const el = container?.querySelector<HTMLElement>(
        `[data-settings-section="${entry.sectionId}"]`
      )
      if (el) {
        pendingScrollSectionRef.current = null
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        setHighlightedSectionId(entry.sectionId)
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = setTimeout(() => {
          highlightTimerRef.current = null
          setHighlightedSectionId(null)
        }, 1600)
      }
    }
  }

  const handlePresetChange = (nextPreset: ExternalIdePresetId) => {
    if (isReadOnlyRemote) return
    setIdePreset(nextPreset)
    setIdeTestResult(null)
    const info = idePresets.find((p) => p.id === nextPreset)
    const defaultArgs =
      info && info.defaultArgsTemplate.length > 0
        ? info.defaultArgsTemplate
        : PRESET_DEFAULT_ARGS[nextPreset]
    setIdeArgsText(formatArgsTemplateLines(defaultArgs))
  }

  const handleBrowseIdeExecutable = async () => {
    if (isReadOnlyRemote || browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickExecutable('选择外部 IDE 可执行文件 (.exe)')
      if (picked && mountedRef.current) {
        setIdeExecutablePath(picked)
        setIdeTestResult(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(`选择外部 IDE 路径失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      browseInFlightRef.current = false
    }
  }

  const handleTestExternalIde = async () => {
    const parsedArgs = parseArgsTemplateLines(ideArgsText)
    if (parsedArgs.length === 0) {
      setIdeTestResult({
        launched: false,
        executablePath: ideExecutablePath.trim(),
        args: [],
        message: '参数模板不能为空（至少保留一行参数，如 --goto 与 {file}:{line}:{col}）'
      })
      return
    }
    setIdeTesting(true)
    setIdeTestResult(null)
    try {
      const res = await transport.testExternalIde({
        preset: idePreset,
        executablePath: ideExecutablePath.trim() || null,
        argsTemplate: parsedArgs
      })
      setIdeTestResult(res)
    } catch (err) {
      setIdeTestResult({
        launched: false,
        executablePath: ideExecutablePath.trim(),
        args: [],
        message: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setIdeTesting(false)
    }
  }

  const handleQuickVerifySvn = async () => {
    if (isReadOnlyRemote || svnVerifying || svnVerifyInFlightRef.current) return
    svnVerifyInFlightRef.current = true
    const hostKey = hostSessionKeyRef.current
    setSvnVerifying(true)
    setSvnVerifyNotice(null)
    const prevSvnPath = settings.svnPath ?? null
    const candidateSvnPath = svnPath.trim() || null
    const temporarilySwapped = candidateSvnPath !== prevSvnPath
    try {
      let latestSvn = useWorkspaceStore.getState().probe?.svn
      if (temporarilySwapped) {
        const probed = await transport.probeEnvironment({ svnPathOverride: candidateSvnPath })
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        latestSvn = probed.svn
      } else {
        await refreshProbe()
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        latestSvn = useWorkspaceStore.getState().probe?.svn
      }
      if (latestSvn?.available) {
        setSvnVerifyNotice({
          ok: true,
          text: `SVN 可用${latestSvn.version ? ` (${latestSvn.version})` : ''} · ${
            latestSvn.executablePath ?? latestSvn.message
          }${temporarilySwapped ? '（仅探测未落盘，点击「保存设置」生效）' : ''}`
        })
      } else {
        setSvnVerifyNotice({
          ok: false,
          text: latestSvn?.message ?? '未检测到可用 svn.exe，请检查路径是否正确。'
        })
      }
    } catch (err) {
      if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
      setSvnVerifyNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      svnVerifyInFlightRef.current = false
      if (mountedRef.current) {
        setSvnVerifying(false)
      }
    }
  }

  const handleToggleOverrideMode = (nextMode: 'visual' | 'json') => {
    if (nextMode === overrideMode) return
    setError(null)
    const check = canSwitchOverrideMode(nextMode, visualRowsValidation, jsonTextValidation)
    if (!check.ok) {
      setError(check.error)
      return
    }
    if (nextMode === 'json') {
      setOverridesText(JSON.stringify(check.overrides, null, 2))
      setOverrideMode('json')
    } else {
      setOverrideRows(overridesRecordToRows(check.overrides))
      setOverrideMode('visual')
    }
  }

  const handleUpdateOverrideRow = (id: string, patch: Partial<ContextOverrideRow>) => {
    setOverrideRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }

  const handleRemoveOverrideRow = (id: string) => {
    setOverrideRows((prev) => prev.filter((row) => row.id !== id))
  }

  const handleResetChanges = () => {
    hydrateFromSettings(settings)
    restorePersistedAppearancePreview()
    setSaveMessage(null)
  }

  const handleSave = async () => {
    if (isReadOnlyRemote || saving || saveInFlightRef.current) return
    setError(null)

    if (!maxTokensCheck.valid) {
      setError(maxTokensCheck.error ?? '绝对 Token 上限配置无效')
      setSettingsTab('context')
      return
    }
    if (!contextRatioCheck.valid) {
      setError(contextRatioCheck.error ?? '窗口比例上限配置无效')
      setSettingsTab('context')
      return
    }

    const overridesRes =
      overrideMode === 'visual' ? visualRowsValidation : jsonTextValidation
    if (!overridesRes.ok) {
      setError(overridesRes.error)
      setSettingsTab('context')
      return
    }

    if (!watchdogCheck.valid) {
      setError(watchdogCheck.error ?? '看门狗静默告警阈值无效')
      setSettingsTab('agent')
      return
    }

    const parsedIdeArgs = parseArgsTemplateLines(ideArgsText)
    if (parsedIdeArgs.length === 0) {
      setError('外部 IDE 参数模板不能为空（每行一个参数）')
      setSettingsTab('workbench')
      return
    }

    for (const check of [ttlTmpCheck, ttlAcceptedCheck, ttlPendingCheck, ttlCkptCheck]) {
      if (!check.valid) {
        setError(check.error ?? 'TTL 保留天数无效')
        setSettingsTab('cache')
        return
      }
    }
    if (!ttlMaxDiskCheck.valid || ttlMaxDiskCheck.bytes === null) {
      setError(ttlMaxDiskCheck.error ?? '缓存磁盘上限无效')
      setSettingsTab('cache')
      return
    }

    let templatesToSave = promptTemplates
    if (promptEditorFlushRef.current) {
      const flushRes = promptEditorFlushRef.current()
      if (!flushRes.ok) {
        setError(flushRes.error)
        setSettingsTab('prompts')
        return
      }
      templatesToSave = flushRes.templates
    }

    const dirtyAreas = baselineDraft
      ? getDirtySettingsAreas(baselineDraft, currentDraft)
      : { defaultsChanged: true, svnChanged: true, ideChanged: true, contextChanged: true }

    saveInFlightRef.current = true
    setSaving(true)
    try {
      await updateSettings({
        defaultEngine,
        defaultModel: defaultModel.trim() || null,
        defaultMode,
        svnPath: svnPath.trim() || null,
        confirmBeforeDeleteSession,
        appearance: {
          colorMode,
          accentTheme,
          uiDensity,
          chatFontSize,
          codeFontSize
        },
        chatBehavior: {
          sendOnEnter,
          defaultExpandThinking,
          defaultExpandTools,
          autoTagNewSessions
        },
        workbench: {
          diffLineWrap,
          diffCollapseUnchanged,
          terminalShell,
          terminalFontSize
        },
        shortcuts,
        promptTemplates: templatesToSave,
        desktop: {
          closeBehavior,
          trayEnabled,
          notifications: {
            enabled: notifEnabled,
            onApproval: notifOnApproval,
            onCompleted: notifOnCompleted,
            onError: notifOnError,
            soundEnabled: notifSoundEnabled,
            dnd: notifDnd
          }
        },
        watchdog: {
          enabled: watchdogEnabled,
          stallThresholdSeconds: watchdogCheck.value ?? 90
        },
        externalIde: {
          preset: idePreset,
          executablePath: ideExecutablePath.trim() || null,
          argsTemplate: parsedIdeArgs
        },
        autoCompact: {
          enabled: compactEnabled,
          maxTokens: maxTokensCheck.value,
          contextRatio: contextRatioCheck.valueRatio,
          overrides: overridesRes.overrides
        },
        ttl: {
          tmpAndTrashDays: ttlTmpCheck.value ?? settings.ttl.tmpAndTrashDays,
          acceptedBaselinesDays: ttlAcceptedCheck.value ?? settings.ttl.acceptedBaselinesDays,
          pendingBaselinesDays: ttlPendingCheck.value ?? settings.ttl.pendingBaselinesDays,
          checkpointsAndHandoffDays: ttlCkptCheck.value ?? settings.ttl.checkpointsAndHandoffDays,
          maxDiskBytes: ttlMaxDiskCheck.bytes
        }
      })
      setOverridesText(JSON.stringify(overridesRes.overrides, null, 2))
      setOverrideRows(overridesRecordToRows(overridesRes.overrides))
      const probesToRun: Array<Promise<void>> = []
      if (dirtyAreas.svnChanged) probesToRun.push(handleRefreshCliProbe())
      if (dirtyAreas.ideChanged) probesToRun.push(refreshIdePresets())
      if (settingsTab === 'cache') probesToRun.push(loadCacheStats())
      if (probesToRun.length > 0) {
        await Promise.all(probesToRun)
      }
      if (saveMsgTimerRef.current) clearTimeout(saveMsgTimerRef.current)
      if (mountedRef.current) {
        setSaveMessage('设置已保存并生效')
        saveMsgTimerRef.current = setTimeout(() => {
          saveMsgTimerRef.current = null
          if (mountedRef.current) {
            setSaveMessage(null)
          }
        }, 3000)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      saveInFlightRef.current = false
      if (mountedRef.current) {
        setSaving(false)
      }
    }
  }

  const handleBrowseSvn = async () => {
    if (isReadOnlyRemote || browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickExecutable('选择 svn.exe')
      if (picked && mountedRef.current) {
        setSvnPath(picked)
        setSvnVerifyNotice(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        setSvnVerifyNotice({
          ok: false,
          text: `选择 svn.exe 失败：${err instanceof Error ? err.message : String(err)}`
        })
      }
    } finally {
      browseInFlightRef.current = false
    }
  }

  const handleCleanup = async (forceTmpAndTrash: boolean) => {
    if (isReadOnlyRemote || cleaning || cleanupInFlightRef.current) return
    cleanupInFlightRef.current = true
    try {
      if (forceTmpAndTrash) {
        const confirmed = await confirmAction({
          title: '立即清理所有非豁免 tmp / trash',
          message:
            '确定立即清空全部非 Pinned / 非免清理会话的临时文件（tmp）与软删回收区（trash）吗？',
          details: [
            '已清理的 trash 软删备份将不可再通过 Undo 恢复。',
            `当前有 ${cacheStats?.pinnedOrExemptCount ?? 0} 个 Pinned / 豁免会话会被安全跳过。`,
            'SQLite 中的 usage_records 永久 Token 账本不受任何影响（零改动）。'
          ],
          confirmLabel: '确认立即清理',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return
      }

      setCleaning(true)
      setError(null)
      const res = await transport.runTtlCleanup({ forceTmpAndTrash })
      if (!mountedRef.current) return
      setCleanupResult(res)
      setPendingWarningsOpen(true)
      const nextStats = await transport.getCacheStats()
      if (mountedRef.current) {
        setCacheStats(nextStats)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      cleanupInFlightRef.current = false
      if (mountedRef.current) {
        setCleaning(false)
      }
    }
  }

  const handleJumpPendingSession = async (sessionId: string) => {
    if (navConfirmInFlightRef.current) return
    navConfirmInFlightRef.current = true
    try {
      if (hasAnyDirty && !isReadOnlyRemote) {
        const discard = await confirmAction({
          title: '放弃未保存的设置并前往审阅？',
          message: '设置中心存在尚未保存的更改，跳转会话将关闭设置弹窗并放弃这些修改。',
          confirmLabel: '放弃并前往审阅',
          cancelLabel: '留在设置',
          tone: 'danger'
        })
        if (!discard || !mountedRef.current) return
      }
      restorePersistedAppearancePreview()
      setRemoteGatewayDirty(false)
      setSettingsOpen(false)
      await selectSession(sessionId)
      useLayoutStore.getState().ensureRightVisible()
    } catch (err) {
      if (mountedRef.current) {
        setError(`跳转会话失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      navConfirmInFlightRef.current = false
    }
  }

  const handleOpenOnboardingWizard = async () => {
    if (isReadOnlyRemote || saving || navConfirmInFlightRef.current) return
    navConfirmInFlightRef.current = true
    try {
      if (hasAnyDirty) {
        const discard = await confirmAction({
          title: '放弃未保存的设置并打开首启向导？',
          message: '设置中心存在尚未保存的更改，打开首启向导将关闭设置弹窗并放弃这些修改。',
          confirmLabel: '放弃并打开向导',
          cancelLabel: '留在设置',
          tone: 'danger'
        })
        if (!discard || !mountedRef.current) return
      }
      restorePersistedAppearancePreview()
      setRemoteGatewayDirty(false)
      setSettingsOpen(false)
      setOnboardingOpen(true)
    } finally {
      navConfirmInFlightRef.current = false
    }
  }

  const handleOpenCliHistoryImport = async () => {
    if (isReadOnlyRemote || saving || navConfirmInFlightRef.current) return
    navConfirmInFlightRef.current = true
    try {
      if (hasAnyDirty) {
        const proceed = await confirmAction({
          title: '存在未保存的设置更改',
          message: '当前设置中心存在尚未保存的更改，是否继续打开「导入 CLI 历史」向导？（导入完成后请记得保存设置）',
          confirmLabel: '继续打开导入',
          cancelLabel: '留在设置'
        })
        if (!proceed || !mountedRef.current) return
      }
      setCliHistoryImportOpen(true)
    } finally {
      navConfirmInFlightRef.current = false
    }
  }

  const sectionClass = (sectionId: string) =>
    getSettingsSectionClassName(sectionId, highlightedSectionId, searchSectionState)

  const handleResetCurrentTabDefaults = () => {
    if (isReadOnlyRemote || saving) return
    setError(null)
    setSaveMessage(null)
    switch (settingsTab) {
      case 'general':
        setColorMode('dark')
        setAccentTheme('cobalt')
        setUiDensity('comfortable')
        setChatFontSize(14)
        setCodeFontSize(12.5)
        setSendOnEnter(true)
        setDefaultExpandThinking(false)
        setDefaultExpandTools(false)
        setAutoTagNewSessions(true)
        setConfirmBeforeDeleteSession(true)
        setCloseBehavior('ask')
        setTrayEnabled(true)
        setNotifEnabled(true)
        setNotifOnApproval(true)
        setNotifOnCompleted(true)
        setNotifOnError(true)
        setNotifSoundEnabled(false)
        setNotifDnd(false)
        break
      case 'shortcuts':
        setShortcuts({ ...DEFAULT_SHORTCUT_SETTINGS })
        setRecordingShortcutId(null)
        setRecordingHint(null)
        break
      case 'agent':
        setDefaultEngine('agy')
        setDefaultModel('')
        setDefaultMode('approve-edits')
        setWatchdogEnabled(true)
        setWatchdogStallSeconds('90')
        break
      case 'workbench':
        setDiffLineWrap(false)
        setDiffCollapseUnchanged(false)
        setTerminalShell('auto')
        setTerminalFontSize(12.5)
        setSvnPath('')
        setIdePreset('vscode')
        setIdeExecutablePath('')
        setIdeArgsText(formatArgsTemplateLines(PRESET_DEFAULT_ARGS.vscode))
        break
      case 'context':
        setCompactEnabled(true)
        setMaxTokens('512000')
        setContextRatio('70')
        setOverrideRows([])
        setOverridesText('{}')
        setOverrideMode('visual')
        break
      case 'cache':
        setTtlTmpAndTrashDays('7')
        setTtlAcceptedBaselinesDays('7')
        setTtlPendingBaselinesDays('14')
        setTtlCheckpointsAndHandoffDays('60')
        setTtlMaxDiskGb('2')
        break
      default:
        break
    }
  }

  const effectiveDraftColorMode = resolveEffectiveColorMode(colorMode, systemPrefersLight)
  const canResetCurrentTabDefaults =
    !isReadOnlyRemote &&
    (settingsTab === 'general' ||
      settingsTab === 'shortcuts' ||
      settingsTab === 'agent' ||
      settingsTab === 'workbench' ||
      settingsTab === 'context' ||
      settingsTab === 'cache')

  const totalCheatsheetShortcuts = PATCHBAY_SHORTCUTS.reduce((sum, g) => sum + g.items.length, 0)

  return (
    <ModalShell
      open={settingsOpen}
      onClose={() => void handleRequestClose()}
      busy={saving}
      ariaLabel="Patchbay 设置中心"
      cardClassName="settings-modal-card"
      initialFocusRef={activeNavRef}
    >
      <div className="panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SlidersHorizontal size={14} style={{ color: 'var(--accent)' }} />
          <strong>设置中心</strong>
          {hasAnyDirty && <span className="badge settings-dirty-badge">未保存</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {!isReadOnlyRemote && (
            <button
              type="button"
              className="icon-btn"
              title={
                effectiveDraftColorMode === 'light'
                  ? '预览深色模式（点击底部「保存设置」持久化）'
                  : '预览亮色模式（点击底部「保存设置」持久化）'
              }
              aria-label={
                effectiveDraftColorMode === 'light' ? '切换预览深色模式' : '切换预览亮色模式'
              }
              onClick={() => setColorMode(toggleEffectiveColorMode(colorMode, systemPrefersLight))}
            >
              {effectiveDraftColorMode === 'light' ? <Moon size={14} /> : <Sun size={14} />}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="关闭设置 (Esc)"
            aria-label="关闭设置中心"
            onClick={() => void handleRequestClose()}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="settings-shell">
        {/* Left Navigation Rail with Instant Search */}
        <nav className="settings-nav" aria-label="设置分类">
          <div className="settings-search-box">
            <Search size={13} className="settings-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              aria-label="搜索设置项"
              placeholder="搜索设置… 如 字体 / Cursor / 审批"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter' && searchResults.length > 0) {
                  e.preventDefault()
                  void handleJumpSearchResult(searchResults[0])
                }
              }}
            />
            {searchQuery ? (
              <button
                type="button"
                className="icon-btn settings-search-clear"
                title="清空搜索 (Esc)"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchQuery('')
                  setHighlightedSectionId(null)
                  searchInputRef.current?.focus()
                }}
              >
                <X size={11} />
              </button>
            ) : (
              <kbd className="settings-search-kbd" aria-hidden="true">
                Ctrl+F
              </kbd>
            )}
          </div>

          {searchQuery.trim() ? (
            <div className="settings-search-results" role="list" aria-label="设置搜索结果">
              {searchResults.length === 0 ? (
                <div className="settings-search-empty">未找到匹配的设置项</div>
              ) : (
                searchResults.map((entry) => {
                  const isCurrentSection =
                    entry.tab === settingsTab &&
                    (highlightedSectionId === entry.sectionId ||
                      searchSectionState.matchedSectionIdsInActiveTab.has(entry.sectionId))
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="listitem"
                      className={`settings-search-hit${isCurrentSection ? ' is-active' : ''}`}
                      onClick={() => void handleJumpSearchResult(entry)}
                    >
                      <div className="settings-search-hit-head">
                        <span className="settings-search-hit-title">{entry.title}</span>
                        <span className="badge">{entry.tabLabel}</span>
                      </div>
                      <span className="settings-search-hit-desc">{entry.description}</span>
                    </button>
                  )
                })
              )}
            </div>
          ) : (
            SETTINGS_NAV.map((item) => {
              const Icon = item.icon
              const isActive = settingsTab === item.id
              const isTabDirty = dirtyTabs.has(item.id)
              return (
                <button
                  key={item.id}
                  ref={isActive ? activeNavRef : undefined}
                  type="button"
                  className={`settings-nav-item ${isActive ? 'active' : ''}`}
                  onClick={() => void handleSelectTab(item.id)}
                >
                  <Icon size={15} strokeWidth={1.8} />
                  <span className="settings-nav-copy">
                    <span className="settings-nav-label-row">
                      <span className="settings-nav-label">{item.label}</span>
                      {isTabDirty && (
                        <span
                          className="settings-nav-dirty-dot"
                          title="该分类有未保存更改"
                          aria-label="未保存"
                        />
                      )}
                    </span>
                    <span className="settings-nav-hint">{item.hint}</span>
                  </span>
                </button>
              )
            })
          )}
        </nav>

        {/* Right Scrollable Content */}
        <div className="settings-content">
          <div
            className={`settings-content-scroll${
              searchSectionState.isFiltering && searchSectionState.hasMatchInActiveTab
                ? ' is-search-filtering'
                : ''
            }`}
            ref={scrollContainerRef}
          >
            {isReadOnlyRemote && (
              <div className="remote-host-banner info">
                <span>
                  {caps.hostSettingsReason ??
                    '当前处于远程连接模式：仅可只读查看主机设置，所有修改、路径浏览与缓存清理须在主机端执行。'}
                </span>
              </div>
            )}

            {searchSectionState.isFiltering && (
              <div className="settings-search-banner" role="status" aria-live="polite">
                <div className="settings-search-banner-head">
                  <span className="settings-search-banner-text">
                    <Search size={12} aria-hidden="true" />
                    {searchResults.length === 0 ? (
                      <>未找到匹配「{searchQuery.trim()}」的设置区块</>
                    ) : searchSectionState.hasMatchInActiveTab ? (
                      <>
                        已过滤高亮当前分类 {searchSectionState.matchedSectionIdsInActiveTab.size} 个匹配区块（全部共{' '}
                        {searchResults.length} 处）
                      </>
                    ) : (
                      <>
                        当前分类无匹配项，其他分类共命中 {searchResults.length} 处（按 Enter 或点击下方直达）
                      </>
                    )}
                  </span>
                  <button
                    type="button"
                    className="ghost settings-search-banner-clear"
                    onClick={() => {
                      setSearchQuery('')
                      setHighlightedSectionId(null)
                      searchInputRef.current?.focus()
                    }}
                  >
                    <X size={11} />
                    <span>清空筛选 (Esc)</span>
                  </button>
                </div>
                {searchSectionState.otherTabMatches.length > 0 && (
                  <div className="settings-search-banner-jumps">
                    {searchSectionState.otherTabMatches.map((entry) => (
                      <button
                        key={`jump:${entry.id}`}
                        type="button"
                        className="settings-search-jump-pill"
                        onClick={() => void handleJumpSearchResult(entry)}
                      >
                        <span>{entry.tabLabel}</span>
                        <span className="settings-search-jump-sep">·</span>
                        <span>{entry.title}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Tab 1: General, Appearance, Chat Interaction, Desktop Guard & Shortcuts */}
            {settingsTab === 'general' && (
              <>
                <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
                  <div
                    className={sectionClass('section-appearance')}
                    data-settings-section="section-appearance"
                  >
                    <div className="settings-section-head">
                      <div>
                        <h3 className="settings-section-title">外观、主题色与排版</h3>
                        <p className="settings-section-desc">
                          实时预览并保存深色 / 亮色外观模式、工作台强调色、信息密度与正文/代码字号（取消关闭时自动还原）。
                        </p>
                      </div>
                    </div>

                    <div className="ide-settings-box">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>外观模式</span>
                        <div
                          className="settings-segmented settings-segmented-3"
                          role="radiogroup"
                          aria-label="外观模式"
                        >
                          <button
                            type="button"
                            role="radio"
                            aria-checked={colorMode === 'dark'}
                            className={colorMode === 'dark' ? 'active' : undefined}
                            onClick={() => setColorMode('dark')}
                          >
                            <Moon size={13} />
                            <span>深色模式</span>
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={colorMode === 'light'}
                            className={colorMode === 'light' ? 'active' : undefined}
                            onClick={() => setColorMode('light')}
                          >
                            <Sun size={13} />
                            <span>亮色模式</span>
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={colorMode === 'system'}
                            className={colorMode === 'system' ? 'active' : undefined}
                            onClick={() => setColorMode('system')}
                          >
                            <Monitor size={13} />
                            <span>跟随系统</span>
                          </button>
                        </div>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>强调主题色</span>
                        <div className="settings-swatch-grid" role="radiogroup" aria-label="强调主题色">
                          {ACCENT_THEME_OPTIONS.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={accentTheme === opt.id}
                              className={`settings-swatch-card ${accentTheme === opt.id ? 'selected' : ''}`}
                              onClick={() => setAccentTheme(opt.id)}
                            >
                              <span
                                className="settings-swatch-dot"
                                style={{ background: opt.swatch }}
                              />
                              <span className="settings-swatch-copy">
                                <strong>{opt.label}</strong>
                                <span>{opt.description}</span>
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="settings-two-col">
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <span style={{ fontSize: 12, color: 'var(--text-1)' }}>界面信息密度</span>
                          <div className="settings-segmented" role="radiogroup" aria-label="界面信息密度">
                            <button
                              type="button"
                              role="radio"
                              aria-checked={uiDensity === 'comfortable'}
                              className={uiDensity === 'comfortable' ? 'active' : undefined}
                              onClick={() => setUiDensity('comfortable')}
                            >
                              标准舒适
                            </button>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={uiDensity === 'compact'}
                              className={uiDensity === 'compact' ? 'active' : undefined}
                              onClick={() => setUiDensity('compact')}
                            >
                              紧凑高密度
                            </button>
                          </div>
                        </div>

                        <div className="settings-range-pair">
                          <label className="settings-range-field">
                            <div className="settings-range-head">
                              <span>对话与正文字号</span>
                              <code>{chatFontSize} px</code>
                            </div>
                            <input
                              type="range"
                              aria-label="对话与正文字号"
                              min={12}
                              max={16}
                              step={1}
                              value={chatFontSize}
                              onChange={(e) => setChatFontSize(Number(e.target.value))}
                            />
                          </label>
                          <label className="settings-range-field">
                            <div className="settings-range-head">
                              <span>代码与 Diff 字号</span>
                              <code>{codeFontSize} px</code>
                            </div>
                            <input
                              type="range"
                              aria-label="代码与 Diff 字号"
                              min={11}
                              max={16}
                              step={0.5}
                              value={codeFontSize}
                              onChange={(e) => setCodeFontSize(Number(e.target.value))}
                            />
                          </label>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="settings-divider" />

                  <div
                    className={sectionClass('section-chat-behavior')}
                    data-settings-section="section-chat-behavior"
                  >
                    <div className="settings-section-head">
                      <div>
                        <h3 className="settings-section-title">对话与输入交互</h3>
                        <p className="settings-section-desc">
                          定制输入框发送快捷键、思考过程与工具调用卡片的默认展开偏好。
                        </p>
                      </div>
                    </div>

                    <div className="ide-settings-box">
                      <div className="settings-two-col">
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                            <MessageSquare
                              size={12}
                              style={{ verticalAlign: '-2px', marginRight: 5, color: 'var(--accent)' }}
                            />
                            消息发送快捷键（与输入框右下角同步）
                          </span>
                          <div className="settings-segmented" role="radiogroup" aria-label="消息发送快捷键">
                            <button
                              type="button"
                              role="radio"
                              aria-checked={sendOnEnter}
                              className={sendOnEnter ? 'active' : undefined}
                              onClick={() => setSendOnEnter(true)}
                            >
                              Enter 发送 · Shift+Enter 换行
                            </button>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={!sendOnEnter}
                              className={!sendOnEnter ? 'active' : undefined}
                              onClick={() => setSendOnEnter(false)}
                            >
                              Ctrl+Enter 发送 · Enter 换行
                            </button>
                          </div>
                        </div>

                        <div className="desktop-guard-subrow">
                          <label className="desktop-guard-check-row">
                            <input
                              type="checkbox"
                              checked={defaultExpandThinking}
                              onChange={(e) => setDefaultExpandThinking(e.target.checked)}
                            />
                            <span>默认展开思考过程（Thinking / Reasoning）</span>
                          </label>
                          <label className="desktop-guard-check-row">
                            <input
                              type="checkbox"
                              checked={defaultExpandTools}
                              onChange={(e) => setDefaultExpandTools(e.target.checked)}
                            />
                            <span>默认展开工具调用明细（Tool Calls）</span>
                          </label>
                          <label className="desktop-guard-check-row">
                            <input
                              type="checkbox"
                              checked={autoTagNewSessions}
                              onChange={(e) => setAutoTagNewSessions(e.target.checked)}
                            />
                            <span>新会话自动按首条消息打预设标签（feat / bug / refactor / review / docs / ops）</span>
                          </label>
                          <label className="desktop-guard-check-row">
                            <input
                              type="checkbox"
                              checked={confirmBeforeDeleteSession}
                              onChange={(e) => setConfirmBeforeDeleteSession(e.target.checked)}
                            />
                            <span>删除单个会话前弹出二次确认（批量删除始终确认）</span>
                          </label>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="settings-divider" />

                  <div
                    className={sectionClass('section-desktop-guard')}
                    data-settings-section="section-desktop-guard"
                  >
                    <div className="settings-section-head">
                      <div>
                        <h3 className="settings-section-title">关闭行为、系统托盘与桌面通知</h3>
                        <p className="settings-section-desc">
                          防止关闭主窗口时误杀运行中任务，并在窗口失焦或隐藏至托盘时按事件类型推送原生桌面通知。
                        </p>
                      </div>
                    </div>

                    <div className="ide-settings-box desktop-guard-box">
                      <div className="settings-two-col">
                        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          <span style={{ fontSize: 12, color: 'var(--text-1)' }}>主窗口关闭行为</span>
                          <select
                            aria-label="主窗口关闭行为"
                            value={closeBehavior}
                            onChange={(e) => {
                              const next = e.target.value as DesktopCloseBehavior
                              setCloseBehavior(next)
                              if (next === 'tray' && !trayEnabled) {
                                setTrayEnabled(true)
                              }
                            }}
                          >
                            <option value="ask">存在活跃任务时询问（推荐）</option>
                            <option value="tray">直接最小化到系统托盘</option>
                            <option value="quit">直接停止任务并退出</option>
                          </select>
                        </label>

                        <div className="desktop-guard-subrow">
                          <label className="desktop-guard-check-row">
                            <input
                              type="checkbox"
                              checked={trayEnabled}
                              onChange={(e) => {
                                const checked = e.target.checked
                                setTrayEnabled(checked)
                                if (!checked && closeBehavior === 'tray') {
                                  setCloseBehavior('ask')
                                }
                              }}
                            />
                            <span>启用系统托盘驻留（状态摘要、一键恢复与安全退出）</span>
                          </label>
                          <label className="desktop-guard-check-row">
                            <input
                              type="checkbox"
                              checked={notifDnd}
                              onChange={(e) => setNotifDnd(e.target.checked)}
                            />
                            <span>免打扰模式（DND · 临时静默全部桌面通知与提示音）</span>
                          </label>
                        </div>
                      </div>

                      <div className="settings-divider" />

                      <div className="desktop-guard-notif-head">
                        <label className="desktop-guard-check-row">
                          <input
                            type="checkbox"
                            checked={notifEnabled}
                            onChange={(e) => setNotifEnabled(e.target.checked)}
                          />
                          <Bell size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          <span style={{ color: 'var(--text-0)', fontWeight: 550 }}>
                            启用原生桌面通知（后台或非当前会话触发，每条审批独立提醒）
                          </span>
                        </label>
                      </div>

                      <div className="desktop-guard-checkbox-grid">
                        <label
                          className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}
                        >
                          <input
                            type="checkbox"
                            disabled={!notifEnabled}
                            checked={notifOnApproval}
                            onChange={(e) => setNotifOnApproval(e.target.checked)}
                          />
                          <span>等待审批请求时通知</span>
                        </label>
                        <label
                          className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}
                        >
                          <input
                            type="checkbox"
                            disabled={!notifEnabled}
                            checked={notifOnCompleted}
                            onChange={(e) => setNotifOnCompleted(e.target.checked)}
                          />
                          <span>任务回合完成时通知</span>
                        </label>
                        <label
                          className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}
                        >
                          <input
                            type="checkbox"
                            disabled={!notifEnabled}
                            checked={notifOnError}
                            onChange={(e) => setNotifOnError(e.target.checked)}
                          />
                          <span>任务致命报错时通知</span>
                        </label>
                        <div className="desktop-guard-sound-row">
                          <label
                            className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}
                          >
                            <input
                              type="checkbox"
                              disabled={!notifEnabled}
                              checked={notifSoundEnabled}
                              onChange={(e) => setNotifSoundEnabled(e.target.checked)}
                            />
                            <span>通知时播放轻量提示音</span>
                          </label>
                          <button
                            type="button"
                            className="ghost"
                            style={{ fontSize: 11, padding: '2px 7px' }}
                            disabled={!notifEnabled}
                            title="试听 Web Audio 轻量提示音"
                            onClick={() => {
                              playDesktopNotificationSound('completed')
                            }}
                          >
                            <Volume2 size={12} />
                            试听
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </fieldset>
              </>
            )}

            {/* Tab 2: Layered Keyboard Shortcuts Configuration & Reference */}
            {settingsTab === 'shortcuts' && (
              <div
                className={sectionClass('section-shortcuts')}
                data-settings-section="section-shortcuts"
              >
                <div className="settings-section-head">
                  <div>
                    <h3 className="settings-section-title">
                      <Keyboard
                        size={14}
                        style={{ verticalAlign: '-2px', marginRight: 6, color: 'var(--accent)' }}
                      />
                      全局五层快捷键配置
                    </h3>
                    <p className="settings-section-desc">
                      按「全局布局 → 右栏一级面板 → 通用子标签 → Diff 审阅 → 集成终端」逐层隔离，默认对齐 VS Code / 浏览器 / Windows Terminal 认知。点击键位即可录制（Esc 取消）。
                    </p>
                  </div>
                  {!isReadOnlyRemote && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={!shortcutsModifiedFromDefault}
                      title="将全部可配置快捷键恢复为默认值"
                      onClick={() => {
                        setShortcuts({ ...DEFAULT_SHORTCUT_SETTINGS })
                        setRecordingShortcutId(null)
                        setRecordingHint(null)
                      }}
                    >
                      <RotateCcw size={12} />
                      恢复全部默认
                      {customizedShortcutCount > 0 ? ` (${customizedShortcutCount})` : ''}
                    </button>
                  )}
                </div>

                <div className="settings-shortcut-toolbar">
                  <div className="settings-shortcut-filter-wrap">
                    <Search size={13} aria-hidden="true" />
                    <input
                      type="text"
                      className="settings-shortcut-filter-input"
                      placeholder="筛选快捷键（按功能或按键，如 Ctrl+Tab / 右侧栏 / 终端 / F7）..."
                      aria-label="筛选快捷键"
                      value={shortcutFilter}
                      onChange={(e) => setShortcutFilter(e.target.value)}
                    />
                    {shortcutFilter && (
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        aria-label="清空快捷键筛选"
                        onClick={() => setShortcutFilter('')}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                  {shortcutConflictCount > 0 && (
                    <span className="settings-shortcut-conflict-pill" role="alert">
                      <AlertTriangle size={12} />
                      检测到 {shortcutConflictCount} 处键位冲突
                    </span>
                  )}
                </div>

                {recordingHint && (
                  <div className="settings-shortcut-hint" role="status">
                    <AlertTriangle size={13} />
                    <span>{recordingHint}</span>
                  </div>
                )}

                <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
                  <div className="settings-shortcut-layers">
                    {SHORTCUT_LAYER_GROUPS.map((layer) => {
                      const q = shortcutFilter.trim().toLowerCase()
                      const groupItems = SHORTCUT_ACTION_META.filter((m) => {
                        if (m.group !== layer.id) return false
                        if (!q) return true
                        const displayKey = formatShortcutDisplay(shortcuts[m.id]).toLowerCase()
                        const rawKey = shortcuts[m.id].toLowerCase()
                        return (
                          m.label.toLowerCase().includes(q) ||
                          m.description.toLowerCase().includes(q) ||
                          displayKey.includes(q) ||
                          rawKey.includes(q) ||
                          layer.title.toLowerCase().includes(q)
                        )
                      })
                      const showTabIndexRow =
                        layer.id === 'tabs' &&
                        (!q ||
                          '数字键 1~9 直达子标签 ctrl+alt+1~9 ctrl+1~9'.includes(q) ||
                          layer.title.toLowerCase().includes(q))
                      if (groupItems.length === 0 && !showTabIndexRow) return null

                      return (
                        <div key={layer.id} className="settings-shortcut-card settings-shortcut-layer-card">
                          <div className="settings-shortcut-layer-head">
                            <span className="settings-shortcut-layer-badge">{layer.layerLabel}</span>
                            <div className="settings-shortcut-layer-titles">
                              <div className="settings-shortcut-group-title">{layer.title}</div>
                              <div className="settings-shortcut-layer-subtitle">{layer.subtitle}</div>
                            </div>
                          </div>
                          <div className="settings-shortcut-list">
                            {groupItems.map((meta) => {
                              const value = shortcuts[meta.id]
                              const isRecording = recordingShortcutId === meta.id
                              const conflict = shortcutConflicts[meta.id]
                              const isDefault = value === meta.defaultBinding
                              return (
                                <div key={meta.id} className="settings-shortcut-edit-row">
                                  <div className="settings-shortcut-edit-info">
                                    <span className="settings-shortcut-edit-label">
                                      {meta.label}
                                    </span>
                                    <span className="settings-shortcut-edit-desc">
                                      {meta.description}
                                    </span>
                                    {conflict && (
                                      <span className="settings-shortcut-conflict" role="alert">
                                        <AlertTriangle size={11} />
                                        {conflict.message}
                                      </span>
                                    )}
                                  </div>
                                  <div className="settings-shortcut-edit-controls">
                                    <button
                                      type="button"
                                      className={`settings-shortcut-recorder ${isRecording ? 'is-recording' : ''} ${!value ? 'is-unbound' : ''} ${conflict ? 'has-conflict' : ''}`}
                                      aria-pressed={isRecording}
                                      aria-label={`配置「${meta.label}」快捷键，当前 ${formatShortcutDisplay(value)}`}
                                      title={
                                        isRecording
                                          ? '请直接按下目标组合键（Esc 取消）'
                                          : '点击录制新快捷键'
                                      }
                                      onClick={() => {
                                        setRecordingHint(null)
                                        setRecordingShortcutId(isRecording ? null : meta.id)
                                      }}
                                    >
                                      {isRecording ? '按下组合键...' : formatShortcutDisplay(value)}
                                    </button>
                                    {!isDefault && (
                                      <button
                                        type="button"
                                        className="icon-btn icon-btn-sm"
                                        title={`恢复默认 (${formatShortcutDisplay(meta.defaultBinding)})`}
                                        aria-label={`恢复「${meta.label}」默认快捷键`}
                                        onClick={() => {
                                          setShortcuts((prev) => ({
                                            ...prev,
                                            [meta.id]: meta.defaultBinding
                                          }))
                                          if (isRecording) {
                                            setRecordingShortcutId(null)
                                            setRecordingHint(null)
                                          }
                                        }}
                                      >
                                        <RotateCcw size={11} />
                                      </button>
                                    )}
                                    {value && (
                                      <button
                                        type="button"
                                        className="icon-btn icon-btn-sm"
                                        title="清除并禁用此快捷键"
                                        aria-label={`清除「${meta.label}」快捷键`}
                                        onClick={() => {
                                          setShortcuts((prev) => ({ ...prev, [meta.id]: '' }))
                                          if (isRecording) {
                                            setRecordingShortcutId(null)
                                            setRecordingHint(null)
                                          }
                                        }}
                                      >
                                        <X size={11} />
                                      </button>
                                    )}
                                  </div>
                                </div>
                              )
                            })}

                            {showTabIndexRow && (
                              <div className="settings-shortcut-edit-row settings-shortcut-modifier-row">
                                <div className="settings-shortcut-edit-info">
                                  <span className="settings-shortcut-edit-label">
                                    数字键 1~9 直达子标签
                                  </span>
                                  <span className="settings-shortcut-edit-desc">
                                    1~8 跳至对应子标签，9 跳至末项（默认 Ctrl+Alt+1~9，与一级面板 Alt+1~4 零冲突）
                                  </span>
                                </div>
                                <div
                                  className="settings-segmented settings-segmented-compact"
                                  role="radiogroup"
                                  aria-label="数字键直达子标签修饰键"
                                >
                                  {(
                                    [
                                      { id: 'ctrl+alt', label: 'Ctrl+Alt+1~9' },
                                      { id: 'ctrl', label: 'Ctrl+1~9' },
                                      { id: 'off', label: '关闭' }
                                    ] as Array<{ id: TabIndexModifier; label: string }>
                                  ).map((opt) => (
                                    <button
                                      key={opt.id}
                                      type="button"
                                      role="radio"
                                      aria-checked={shortcuts.tabIndexModifier === opt.id}
                                      className={`settings-segmented-btn ${shortcuts.tabIndexModifier === opt.id ? 'active' : ''}`}
                                      onClick={() =>
                                        setShortcuts((prev) => ({
                                          ...prev,
                                          tabIndexModifier: opt.id
                                        }))
                                      }
                                    >
                                      {opt.label}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </fieldset>

                <div className="settings-divider" />

                <div className="settings-collapsible-box">
                  <button
                    type="button"
                    className="ghost settings-collapsible-toggle"
                    aria-expanded={shortcutCheatsheetExpanded}
                    onClick={() => setShortcutCheatsheetExpanded((v) => !v)}
                  >
                    {shortcutCheatsheetExpanded ? (
                      <ChevronDown size={14} />
                    ) : (
                      <ChevronRight size={14} />
                    )}
                    <span>默认只读快捷键速查表</span>
                    <span className="badge">{totalCheatsheetShortcuts} 项</span>
                  </button>
                  {shortcutCheatsheetExpanded && (
                    <div className="settings-shortcuts-grid">
                      {PATCHBAY_SHORTCUTS.map((group) => (
                        <div key={group.group} className="settings-shortcut-card">
                          <div className="settings-shortcut-group-title">{group.group}</div>
                          <div className="settings-shortcut-list">
                            {group.items.map((item) => (
                              <div key={item.keys} className="settings-shortcut-row">
                                <span className="settings-shortcut-desc">{item.desc}</span>
                                <kbd className="settings-kbd">{item.keys}</kbd>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Tab: Global Prompt Templates */}
            {settingsTab === 'prompts' && (
              <PromptTemplatesSettingsSection
                templates={promptTemplates}
                onChange={setPromptTemplates}
                readOnly={isReadOnlyRemote}
                sectionClassName={sectionClass('section-prompt-templates')}
                onRegisterFlush={registerPromptEditorFlush}
                onEditorDirtyChange={setPromptEditorDirty}
              />
            )}

            {/* Tab 2: Agent Defaults, Project Defaults, Watchdog & Approval Whitelist */}
            {settingsTab === 'agent' && (
              <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
                <div
                  className={sectionClass('section-agent-defaults')}
                  data-settings-section="section-agent-defaults"
                >
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">新建会话全局默认（引擎 · 模型 · 权限模式）</h3>
                      <p className="settings-section-desc">
                        未在项目级单独覆盖时，新建会话将默认采用此处指定的 Agent 引擎、模型与安全档位。
                      </p>
                    </div>
                  </div>

                  <div className="ide-settings-box">
                    <div className="settings-two-col">
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>默认 Agent 引擎</span>
                        <select
                          aria-label="新建会话默认 Agent 引擎"
                          value={defaultEngine}
                          onChange={(e) => setDefaultEngine(e.target.value as EngineId)}
                        >
                          <option value="agy">
                            Antigravity (agy) {probe?.agy.available ? '· 已就绪' : '· 未检测到'}
                          </option>
                          <option value="codex">
                            OpenAI Codex (codex) {probe?.codex.available ? '· 已就绪' : '· 未检测到'}
                          </option>
                        </select>
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>默认权限安全档位</span>
                        <select
                          aria-label="新建会话默认权限安全档位"
                          value={defaultMode}
                          onChange={(e) => setDefaultMode(e.target.value as UnifiedMode)}
                        >
                          <option value="read-only">只读模式（严禁写文件与执行变更）</option>
                          <option value="approve-edits">审批模式（推荐 · 写操作需人工确认）</option>
                          <option value="auto">自动模式（信任工作区自动执行）</option>
                          <option value="turbo">完全权限（高风险 · 无沙箱跳过全部审批）</option>
                        </select>
                      </label>
                    </div>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                      <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                        全局默认模型 ID（留空使用 CLI 默认）
                      </span>
                      <input
                        aria-label="全局新建会话默认模型 ID"
                        list="settings-global-default-models"
                        style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                        placeholder={
                          defaultEngine === 'agy'
                            ? '留空使用 Antigravity CLI 默认模型'
                            : '留空使用 Codex CLI 默认模型'
                        }
                        value={defaultModel}
                        onChange={(e) => setDefaultModel(e.target.value)}
                      />
                      <datalist id="settings-global-default-models">
                        {globalKnownModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label && m.label !== m.id ? m.label : m.id}
                          </option>
                        ))}
                      </datalist>
                    </label>
                  </div>
                </div>

                <div className="settings-divider" />

                <div
                  className={sectionClass('section-project-defaults')}
                  data-settings-section="section-project-defaults"
                  ref={projectDefaultsSectionRef}
                >
                  <div className="ide-settings-box">
                    <div className="section-title" style={{ marginBottom: 0 }}>
                      <span>项目默认会话配置（一键新建时生效）</span>
                    </div>
                    <p className="settings-section-desc" style={{ margin: 0 }}>
                      点击左侧栏项目或分组的 <code>+</code> 时将直接按项目默认引擎、模型与模式一键创建会话；模型留空或模式选「继承全局」时回退上方全局设置。创建会话后仍可在输入框底部随时修改。
                    </p>
                    {projects.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
                        尚未添加项目。添加项目后可在这里为每个项目单独指定默认引擎、模型与权限模式。
                      </div>
                    ) : (
                      <>
                        <div className="settings-two-col">
                          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                            <span style={{ fontSize: 12, color: 'var(--text-1)' }}>目标项目</span>
                            <select
                              aria-label="选择要配置默认值的项目"
                              value={effectiveProjectDefaultId}
                              onChange={(e) => {
                                setProjectDefaultTargetId(e.target.value)
                                setProjectDefaultsFeedback(null)
                              }}
                            >
                              {projects.map((proj) => (
                                <option key={proj.id} value={proj.id}>
                                  {proj.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                            <span style={{ fontSize: 12, color: 'var(--text-1)' }}>项目默认引擎</span>
                            <select
                              aria-label="项目默认 Agent 引擎"
                              value={projectDefaultEngine}
                              onChange={(e) => {
                                setProjectDefaultEngine(e.target.value as EngineId)
                                setProjectDefaultsFeedback(null)
                              }}
                            >
                              <option value="agy">Antigravity (agy)</option>
                              <option value="codex">OpenAI Codex (codex)</option>
                            </select>
                          </label>
                        </div>
                        <div className="settings-two-col">
                          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                            <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                              项目默认模型 ID（留空继承全局/CLI 默认）
                            </span>
                            <input
                              aria-label="项目默认模型 ID"
                              list="settings-project-default-models"
                              style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                              placeholder={
                                projectDefaultEngine === defaultEngine && defaultModel.trim()
                                  ? `留空继承全局：${defaultModel.trim()}`
                                  : `留空使用 ${projectDefaultEngine === 'agy' ? 'AGY' : 'Codex'} CLI 默认`
                              }
                              value={projectDefaultModel}
                              onChange={(e) => {
                                setProjectDefaultModel(e.target.value)
                                setProjectDefaultsFeedback(null)
                              }}
                            />
                            <datalist id="settings-project-default-models">
                              {projectKnownModels.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label && m.label !== m.id ? m.label : m.id}
                                </option>
                              ))}
                            </datalist>
                          </label>
                          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                            <span style={{ fontSize: 12, color: 'var(--text-1)' }}>项目默认权限模式</span>
                            <select
                              aria-label="项目默认权限模式"
                              value={projectDefaultMode}
                              onChange={(e) => {
                                setProjectDefaultMode(e.target.value as 'inherit' | UnifiedMode)
                                setProjectDefaultsFeedback(null)
                              }}
                            >
                              <option value="inherit">
                                继承全局（当前：
                                {defaultMode === 'read-only'
                                  ? '只读'
                                  : defaultMode === 'auto'
                                    ? '自动'
                                    : defaultMode === 'turbo'
                                      ? '完全权限'
                                      : '审批'}
                                ）
                              </option>
                              <option value="read-only">只读模式</option>
                              <option value="approve-edits">审批模式</option>
                              <option value="auto">自动模式</option>
                              <option value="turbo">完全权限（无沙箱 · 免审批）</option>
                            </select>
                          </label>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <button
                            type="button"
                            className={isProjectDefaultsDirty ? 'primary' : undefined}
                            disabled={
                              isReadOnlyRemote ||
                              savingProjectDefaults ||
                              !selectedProjectForDefaults ||
                              !isProjectDefaultsDirty
                            }
                            onClick={() => void handleSaveProjectDefaults()}
                          >
                            {savingProjectDefaults ? '保存中…' : '保存此项目默认配置'}
                          </button>
                          {projectDefaultsFeedback && (
                            <span
                              style={{
                                fontSize: 12,
                                color: projectDefaultsFeedback.ok ? 'var(--green)' : 'var(--red)'
                              }}
                            >
                              {projectDefaultsFeedback.text}
                            </span>
                          )}
                        </div>
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 4,
                            marginTop: 4,
                            borderTop: '1px solid var(--border-subtle)',
                            paddingTop: 8
                          }}
                        >
                          {projects.map((proj) => {
                            const active = proj.id === effectiveProjectDefaultId
                            const modeText =
                              proj.defaultMode === 'read-only'
                                ? '只读'
                                : proj.defaultMode === 'approve-edits'
                                  ? '审批'
                                  : proj.defaultMode === 'auto'
                                    ? '自动'
                                    : proj.defaultMode === 'turbo'
                                      ? '完全权限'
                                      : '继承全局'
                            return (
                              <button
                                key={proj.id}
                                type="button"
                                onClick={() => {
                                  setProjectDefaultTargetId(proj.id)
                                  setProjectDefaultsFeedback(null)
                                }}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  padding: '5px 8px',
                                  borderRadius: 6,
                                  background: active ? 'var(--bg-2)' : 'transparent',
                                  border: active
                                    ? '1px solid var(--border-strong)'
                                    : '1px solid transparent',
                                  textAlign: 'left',
                                  fontSize: 12
                                }}
                              >
                                <span className="ellipsis" style={{ fontWeight: active ? 600 : 400 }}>
                                  {proj.name}
                                </span>
                                <span
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 6,
                                    flexShrink: 0,
                                    color: 'var(--text-2)',
                                    fontFamily: 'var(--mono)',
                                    fontSize: 11
                                  }}
                                >
                                  <span className="badge">{proj.defaultEngine.toUpperCase()}</span>
                                  <span>{proj.defaultModel ?? '继承模型'}</span>
                                  <span>·</span>
                                  <span>{modeText}</span>
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                <div className="settings-divider" />

                <div
                  className={sectionClass('section-watchdog')}
                  data-settings-section="section-watchdog"
                >
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">Thinking 假死看门狗</h3>
                      <p className="settings-section-desc">
                        监控运行中回合的流式输出、思考与工具心跳；审批等待期间自动暂停计时，有工具正在执行时自动放宽静默阈值（至少 5 分钟），超时无新事件时在中栏弹出非阻塞告警条并提供继续等待、强制中止或一键恢复。
                      </p>
                    </div>
                  </div>

                  <div className="ide-settings-box watchdog-settings-box">
                    <div className="settings-two-col">
                      <label className="desktop-guard-check-row" style={{ alignSelf: 'center' }}>
                        <input
                          type="checkbox"
                          checked={watchdogEnabled}
                          onChange={(e) => setWatchdogEnabled(e.target.checked)}
                        />
                        <Clock size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                        <span style={{ color: 'var(--text-0)', fontWeight: 550 }}>
                          启用流式心跳假死看门狗
                        </span>
                      </label>

                      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          静默告警阈值（秒，范围 {MIN_WATCHDOG_STALL_SECONDS}–{MAX_WATCHDOG_STALL_SECONDS}）
                        </span>
                        <input
                          type="number"
                          min={MIN_WATCHDOG_STALL_SECONDS}
                          max={MAX_WATCHDOG_STALL_SECONDS}
                          step={10}
                          disabled={!watchdogEnabled}
                          aria-label="看门狗静默告警阈值（秒）"
                          value={watchdogStallSeconds}
                          onChange={(e) => setWatchdogStallSeconds(e.target.value)}
                        />
                      </label>
                    </div>
                    {!watchdogCheck.valid && (
                      <div className="settings-inline-notice error">
                        <AlertTriangle size={13} />
                        <span>{watchdogCheck.error}</span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="settings-divider" />

                <div
                  className={sectionClass('section-approval-rules')}
                  data-settings-section="section-approval-rules"
                >
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">审批白名单规则</h3>
                      <p className="settings-section-desc">
                        管理按项目持久化的自动放行规则（会话级规则随会话关闭自动释放）；破坏性命令、Git/SVN 远端写、提权、路径穿越及凭据路径受不可绕过硬拦截保护，远端模式始终强制人工审批。
                      </p>
                    </div>
                    <span className="badge">
                      <ShieldCheck size={11} />
                      {totalProjectApprovalRules} 条项目规则
                    </span>
                  </div>

                  <div className="ide-settings-box approval-rules-box">
                    <div className="approval-rules-guard-note">
                      <ShieldCheck size={13} style={{ color: 'var(--green)', flexShrink: 0 }} />
                      <span>
                        高危硬拦截始终生效：<code>rm -rf</code> / <code>Remove-Item -Recurse</code> /{' '}
                        <code>git push</code> / <code>git reset --hard</code> / <code>curl | sh</code> /{' '}
                        <code>sudo</code> / <code>.env</code> / <code>.ssh</code> / <code>auth.json</code>{' '}
                        等请求永远不会自动放行。
                      </span>
                    </div>

                    {projects.length > 0 && (
                      <div className="approval-rules-add-row">
                        <select
                          aria-label="选择规则归属项目"
                          value={effectiveRuleProjectId}
                          disabled={isReadOnlyRemote || ruleMutating}
                          onChange={(e) => setRuleDraftProjectId(e.target.value)}
                        >
                          {projects.map((proj) => (
                            <option key={proj.id} value={proj.id}>
                              {proj.name}
                            </option>
                          ))}
                        </select>
                        <select
                          aria-label="选择审批规则类型"
                          value={ruleDraftKind}
                          disabled={isReadOnlyRemote || ruleMutating}
                          onChange={(e) => setRuleDraftKind(e.target.value as ApprovalRuleKind)}
                        >
                          <option value="file">文件修改</option>
                          <option value="command">命令执行</option>
                        </select>
                        <select
                          aria-label="选择匹配方式"
                          value={ruleDraftMatchType}
                          disabled={isReadOnlyRemote || ruleMutating}
                          onChange={(e) =>
                            setRuleDraftMatchType(e.target.value as ApprovalRuleMatchType)
                          }
                        >
                          <option value="prefix">前缀匹配</option>
                          <option value="exact">精确匹配</option>
                        </select>
                        <input
                          style={{ flex: 1, minWidth: 160, fontFamily: 'var(--mono)', fontSize: 12 }}
                          placeholder={
                            ruleDraftKind === 'file'
                              ? '如 src/renderer 或 package.json'
                              : '如 npm run test:run 或 git status'
                          }
                          value={ruleDraftPattern}
                          disabled={isReadOnlyRemote || ruleMutating}
                          onChange={(e) => setRuleDraftPattern(e.target.value)}
                          onCompositionStart={() => {
                            ruleComposingRef.current = true
                          }}
                          onCompositionEnd={() => {
                            ruleComposingRef.current = false
                          }}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229 || ruleComposingRef.current) {
                              return
                            }
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void handleAddProjectApprovalRule()
                            }
                          }}
                        />
                        <button
                          type="button"
                          disabled={isReadOnlyRemote || ruleMutating || !ruleDraftPattern.trim()}
                          onClick={() => void handleAddProjectApprovalRule()}
                        >
                          <Plus size={12} />
                          添加规则
                        </button>
                      </div>
                    )}

                    {ruleFeedback && (
                      <div
                        className={`settings-inline-notice ${ruleFeedback.ok ? 'ok' : 'error'}`}
                        role={ruleFeedback.ok ? 'status' : 'alert'}
                      >
                        {ruleFeedback.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                        <span>{ruleFeedback.text}</span>
                      </div>
                    )}

                    {projectApprovalRuleGroups.length === 0 ? (
                      <div className="approval-rules-empty">
                        暂无项目级审批白名单规则。可在非高危审批卡片上点击「本项目允许此类」快捷加入，或在上方手动添加。
                      </div>
                    ) : (
                      <div className="approval-rules-groups">
                        {projectApprovalRuleGroups.map((group) => (
                          <div key={group.projectId} className="approval-rules-group">
                            <div className="approval-rules-group-head">
                              <strong className="ellipsis">{group.projectName}</strong>
                              <span className="badge">{group.rules.length} 条</span>
                              <button
                                type="button"
                                className="ghost approval-rules-clear-btn"
                                disabled={isReadOnlyRemote || ruleMutating}
                                onClick={() =>
                                  void handleClearProjectApprovalRules(
                                    group.projectId,
                                    group.projectName,
                                    group.rules.length
                                  )
                                }
                              >
                                <Trash2 size={11} />
                                清空
                              </button>
                            </div>
                            <div className="approval-rules-list">
                              {group.rules.map((rule) => (
                                <div key={rule.id} className="approval-rule-item">
                                  <span className={`badge approval-rule-kind-${rule.kind}`}>
                                    {rule.kind === 'command' ? '命令' : '文件'}
                                  </span>
                                  <span className="badge">
                                    {rule.matchType === 'exact' ? '精确' : '前缀'}
                                  </span>
                                  <code className="approval-rule-pattern ellipsis" title={rule.pattern}>
                                    {rule.pattern}
                                  </code>
                                  {rule.label && (
                                    <span className="approval-rule-label ellipsis" title={rule.label}>
                                      {rule.label}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    className="ghost danger-icon-btn"
                                    title="移除此白名单规则"
                                    aria-label={`移除审批白名单规则 ${rule.pattern}`}
                                    disabled={isReadOnlyRemote || ruleMutating}
                                    onClick={() =>
                                      void handleRemoveProjectApprovalRule(group.projectId, rule.id)
                                    }
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </fieldset>
            )}

            {/* Tab 3: Workbench (Diff, Terminal, External IDE, CLI Probe & SVN) */}
            {settingsTab === 'workbench' && (
              <>
                <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
                  <div
                    className={sectionClass('section-diff-review')}
                    data-settings-section="section-diff-review"
                  >
                    <div className="settings-section-head">
                      <div>
                        <h3 className="settings-section-title">Diff 与代码审阅偏好</h3>
                        <p className="settings-section-desc">
                          控制右侧全文内联 Diff 与只读代码预览的默认显示行为（与右栏顶部快捷图标双向同步）。
                        </p>
                      </div>
                    </div>

                    <div className="ide-settings-box">
                      <div className="settings-two-col">
                        <label className="desktop-guard-check-row">
                          <input
                            type="checkbox"
                            checked={diffLineWrap}
                            onChange={(e) => setDiffLineWrap(e.target.checked)}
                          />
                          <span>Diff 与代码预览默认开启自动换行（Soft Wrap）</span>
                        </label>
                        <label className="desktop-guard-check-row">
                          <input
                            type="checkbox"
                            checked={diffCollapseUnchanged}
                            onChange={(e) => setDiffCollapseUnchanged(e.target.checked)}
                          />
                          <span>内联 Diff 默认折叠未改动上下文行（聚焦变更块）</span>
                        </label>
                      </div>
                    </div>
                  </div>

                  <div className="settings-divider" />

                  <div
                    className={sectionClass('section-terminal-prefs')}
                    data-settings-section="section-terminal-prefs"
                  >
                    <div className="settings-section-head">
                      <div>
                        <h3 className="settings-section-title">集成终端偏好</h3>
                        <p className="settings-section-desc">
                          指定新建项目终端所使用的默认 Shell（已打开的终端不受影响）以及终端字体大小。
                        </p>
                      </div>
                    </div>

                    <div className="ide-settings-box">
                      <div className="settings-two-col">
                        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          <span style={{ fontSize: 12, color: 'var(--text-1)' }}>新建终端默认 Shell</span>
                          <select
                            aria-label="新建终端默认 Shell"
                            value={terminalShell}
                            onChange={(e) => setTerminalShell(e.target.value as TerminalShellPreset)}
                          >
                            {TERMINAL_SHELL_OPTIONS.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                          <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                            {TERMINAL_SHELL_OPTIONS.find((o) => o.id === terminalShell)?.hint}
                          </span>
                        </label>

                        <label className="settings-range-field" style={{ alignSelf: 'center' }}>
                          <div className="settings-range-head">
                            <span>集成终端字号（Ctrl + / - 亦可微调）</span>
                            <code>{terminalFontSize} px</code>
                          </div>
                          <input
                            type="range"
                            aria-label="集成终端字号"
                            min={TERMINAL_FONT_SIZE_MIN}
                            max={TERMINAL_FONT_SIZE_MAX}
                            step={0.5}
                            value={terminalFontSize}
                            onChange={(e) => setTerminalFontSize(Number(e.target.value))}
                          />
                        </label>
                      </div>
                      <div className="settings-terminal-shortcut-banner">
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          终端支持类原生快捷键（新建{' '}
                          <code>{formatShortcutDisplay(shortcuts.terminalNewTab)}</code> · 关闭{' '}
                          <code>{formatShortcutDisplay(shortcuts.terminalCloseTab)}</code> · 切标签{' '}
                          <code>{formatShortcutDisplay(shortcuts.tabNext)}</code>）与 Shell 键位直通。
                        </span>
                        <button
                          type="button"
                          className="ghost"
                          style={{ flexShrink: 0 }}
                          onClick={() => {
                            pendingScrollSectionRef.current = 'section-shortcuts'
                            void handleSelectTab('shortcuts')
                          }}
                        >
                          <Keyboard size={12} />
                          配置快捷键
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="settings-divider" />

                  <div
                    className={sectionClass('section-external-ide')}
                    data-settings-section="section-external-ide"
                  >
                    <div className="settings-section-head">
                      <div>
                        <h3 className="settings-section-title">外部 IDE 一键精准定位</h3>
                        <p className="settings-section-desc">
                          右键文件、行号或 Diff Hunk 时按数组参数安全唤起外部编辑器（严禁 Shell 拼接）。
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={probingIde}
                        onClick={() => void refreshIdePresets()}
                      >
                        <RefreshCw size={13} className={probingIde ? 'spin' : undefined} />
                        {probingIde ? '探测中...' : '重新探测'}
                      </button>
                    </div>

                    <div className="ide-settings-box">
                      <div className="ide-preset-head-row">
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          选择 IDE 预设（点击切换默认参数模板）：
                        </span>
                        {currentPresetInfo && idePreset !== 'custom' && (
                          <span className="badge" title={currentPresetInfo.detectedPath ?? '未探测到'}>
                            <span
                              className="status-dot"
                              style={{
                                background: currentPresetInfo.available ? 'var(--green)' : 'var(--amber)'
                              }}
                            />
                            {currentPresetInfo.available ? '已自动探测' : '未探测到（可手动指定）'}
                          </span>
                        )}
                        <button
                          type="button"
                          style={{ marginLeft: 'auto' }}
                          disabled={ideTesting || !caps.canOpenExternalIde || isReadOnlyRemote}
                          title={caps.canOpenExternalIde ? undefined : caps.externalIdeReason ?? undefined}
                          onClick={() => void handleTestExternalIde()}
                        >
                          <Play size={12} />
                          {ideTesting ? '唤起测试中...' : '测试唤起'}
                        </button>
                      </div>

                      <div className="ide-preset-chips" role="radiogroup" aria-label="外部 IDE 预设">
                        {idePresetCards.map((card) => (
                          <button
                            key={card.id}
                            type="button"
                            role="radio"
                            aria-checked={idePreset === card.id}
                            className={`ide-preset-chip ${idePreset === card.id ? 'selected' : ''}`}
                            title={card.detectedPath ?? card.subtitle}
                            onClick={() => handlePresetChange(card.id)}
                          >
                            <div className="ide-preset-chip-top">
                              <span
                                className="status-dot"
                                style={{
                                  background: card.isCustom
                                    ? 'var(--accent)'
                                    : card.available
                                      ? 'var(--green)'
                                      : 'var(--text-2)'
                                }}
                              />
                              <strong className="ellipsis">{card.label}</strong>
                            </div>
                            <span className="ide-preset-chip-path ellipsis">
                              {card.isCustom ? card.subtitle : card.detectedPath ?? '未检测到'}
                            </span>
                          </button>
                        ))}
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          可执行文件路径（<code>.exe</code>，留空时按当前预设自动探测）：
                        </span>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <input
                            style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                            placeholder={
                              currentPresetInfo?.detectedPath
                                ? `留空自动使用：${currentPresetInfo.detectedPath}`
                                : '例如 C:\\Users\\...\\Code.exe 或 Cursor.exe 或 rider64.exe'
                            }
                            value={ideExecutablePath}
                            onChange={(e) => {
                              setIdeExecutablePath(e.target.value)
                              setIdeTestResult(null)
                            }}
                          />
                          <button
                            type="button"
                            disabled={isReadOnlyRemote}
                            title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                            onClick={() => void handleBrowseIdeExecutable()}
                          >
                            浏览...
                          </button>
                          {ideExecutablePath && (
                            <button
                              type="button"
                              onClick={() => {
                                setIdeExecutablePath('')
                                setIdeTestResult(null)
                              }}
                            >
                              自动探测
                            </button>
                          )}
                        </div>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                            命令行参数数组模板（<strong>每行一个参数</strong>，支持{' '}
                            <code>{'{file}'}</code> <code>{'{line}'}</code> <code>{'{col}'}</code>{' '}
                            <code>{'{project}'}</code>）：
                          </span>
                          {currentPresetInfo && (
                            <button
                              type="button"
                              className="ghost"
                              style={{ fontSize: 11 }}
                              onClick={() =>
                                setIdeArgsText(formatArgsTemplateLines(currentPresetInfo.defaultArgsTemplate))
                              }
                            >
                              恢复默认参数
                            </button>
                          )}
                        </div>
                        <textarea
                          rows={3}
                          style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                          value={ideArgsText}
                          onChange={(e) => {
                            setIdeArgsText(e.target.value)
                            setIdeTestResult(null)
                          }}
                        />
                        <div style={{ fontSize: 11, color: 'var(--text-2)', fontFamily: 'var(--mono)' }}>
                          argv 预览：{JSON.stringify(parseArgsTemplateLines(ideArgsText))}
                        </div>
                      </div>

                      {ideTestResult && (
                        <div className={`ide-test-result ${ideTestResult.launched ? 'ok' : 'error'}`}>
                          <div>
                            {ideTestResult.launched ? '✓ ' : '✗ '}
                            {ideTestResult.message ||
                              (ideTestResult.launched ? '已成功唤起外部 IDE' : '唤起失败')}
                          </div>
                          {ideTestResult.executablePath && (
                            <div style={{ fontFamily: 'var(--mono)', fontSize: 11, opacity: 0.9 }}>
                              可执行文件：{ideTestResult.executablePath}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </fieldset>

                <div className="settings-divider" />

                <div
                  className={sectionClass('section-cli-env')}
                  data-settings-section="section-cli-env"
                >
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">本地 CLI 健康探针与 SVN 路径</h3>
                      <p className="settings-section-desc">
                        检查 Antigravity、Codex、Git 与 SVN 本机可执行环境状态，并支持手动指定 <code>svn.exe</code>。
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        disabled={isReadOnlyRemote}
                        title={
                          isReadOnlyRemote
                            ? caps.hostSettingsReason ?? '远端只读模式不支持导入本机 CLI 历史'
                            : '只读扫描本机 agy / codex 历史并干净导入'
                        }
                        onClick={() => void handleOpenCliHistoryImport()}
                      >
                        <History size={13} />
                        导入 CLI 历史
                      </button>
                      <button
                        type="button"
                        disabled={isReadOnlyRemote}
                        title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                        onClick={() => void handleOpenOnboardingWizard()}
                      >
                        <Sparkles size={13} />
                        首启向导
                      </button>
                      <button
                        type="button"
                        disabled={probingCli}
                        onClick={() => void handleRefreshCliProbe()}
                      >
                        <RefreshCw size={13} className={probingCli ? 'spin' : undefined} />
                        {probingCli ? '探测中...' : '重新探测'}
                      </button>
                    </div>
                  </div>

                  <div className="settings-probe-grid">
                    {probe &&
                      [probe.agy, probe.codex, probe.git, probe.svn].map((item) => (
                        <div key={item.name} className="settings-probe-card">
                          <div className="settings-probe-head">
                            <span
                              className="status-dot"
                              style={{ background: item.available ? 'var(--green)' : 'var(--amber)' }}
                            />
                            <strong>{item.name.toUpperCase()}</strong>
                            {item.version && <span className="badge">{item.version}</span>}
                          </div>
                          <div className="settings-probe-msg">{item.message}</div>
                          <div
                            className="settings-probe-exe ellipsis"
                            title={item.executablePath ?? '未检测到可执行路径'}
                          >
                            {item.executablePath ?? '路径：未检测到'}
                          </div>
                        </div>
                      ))}
                  </div>

                  <fieldset
                    className="settings-fieldset"
                    disabled={isReadOnlyRemote}
                    style={{ marginTop: 12 }}
                  >
                    <div className="settings-svn-row">
                      <input
                        style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                        placeholder="SVN 路径，例如 C:\Program Files\TortoiseSVN\bin\svn.exe（留空走 PATH）"
                        value={svnPath}
                        onChange={(e) => {
                          setSvnPath(e.target.value)
                          setSvnVerifyNotice(null)
                        }}
                      />
                      <button
                        type="button"
                        disabled={isReadOnlyRemote}
                        title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                        onClick={() => void handleBrowseSvn()}
                      >
                        浏览...
                      </button>
                      {svnPath.trim().length > 0 && (
                        <button
                          type="button"
                          disabled={isReadOnlyRemote}
                          title="清空自定义路径，改由系统 PATH 查找 svn.exe"
                          onClick={() => {
                            setSvnPath('')
                            setSvnVerifyNotice(null)
                          }}
                        >
                          清空走 PATH
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isReadOnlyRemote || svnVerifying}
                        title="应用当前 SVN 路径并立即探测版本与可用性"
                        onClick={() => void handleQuickVerifySvn()}
                      >
                        <RefreshCw size={12} className={svnVerifying ? 'spin' : undefined} />
                        {svnVerifying ? '验证中...' : '快速验证'}
                      </button>
                    </div>
                    {svnVerifyNotice && (
                      <div
                        className={`settings-inline-notice ${svnVerifyNotice.ok ? 'ok' : 'error'}`}
                        style={{ marginTop: 8 }}
                      >
                        {svnVerifyNotice.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                        <span>{svnVerifyNotice.text}</span>
                      </div>
                    )}
                  </fieldset>
                </div>

                <div className="settings-divider" />

                <div
                  className={sectionClass('section-doctor')}
                  data-settings-section="section-doctor"
                >
                  <div className="settings-section-head">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="ghost settings-collapsible-inline-btn"
                          aria-expanded={doctorExpanded}
                          onClick={() => setDoctorExpanded((v) => !v)}
                        >
                          {doctorExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <h3 className="settings-section-title">
                            环境诊断（Patchbay Doctor · 零凭证只读自检）
                          </h3>
                        </button>
                        {doctorReport && (
                          <span
                            className={`badge ${
                              doctorReport.overallStatus === 'error'
                                ? 'danger'
                                : doctorReport.overallStatus === 'warn'
                                  ? 'warn'
                                  : ''
                            }`}
                          >
                            {doctorReport.overallStatus === 'ok'
                              ? '自检全部正常'
                              : doctorReport.overallStatus === 'warn'
                                ? '存在提醒项'
                                : '发现异常项'}
                          </span>
                        )}
                      </div>
                      <p className="settings-section-desc">
                        一站式核查 <code>settings.json</code> 异常、CLI 版本与升级命令、SQLite{' '}
                        <code>PRAGMA quick_check</code> 及私有数据目录可写性与磁盘余量；报告严格脱敏，绝不输出环境变量或凭据。
                      </p>
                    </div>
                    {!isReadOnlyRemote && (
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          disabled={doctorLoading}
                          onClick={() => {
                            setDoctorExpanded(true)
                            void runDoctorCheck()
                          }}
                        >
                          <RefreshCw size={13} className={doctorLoading ? 'spin' : undefined} />
                          {doctorLoading ? '自检中…' : '重新自检'}
                        </button>
                        <button
                          type="button"
                          disabled={!doctorReport || doctorLoading}
                          onClick={() => void handleCopyDoctorSummary()}
                        >
                          {doctorCopied ? <Check size={13} /> : <Copy size={13} />}
                          {doctorCopied ? '已复制脱敏摘要' : '复制脱敏摘要'}
                        </button>
                      </div>
                    )}
                  </div>

                  {!doctorExpanded ? null : isReadOnlyRemote ? (
                    <div className="doctor-remote-readonly-hint">
                      <ShieldCheck size={14} style={{ flexShrink: 0 }} />
                      <span>
                        当前处于远端只读模式，Patchbay Doctor 本机环境与存储诊断仅在主机桌面端开放执行。
                      </span>
                    </div>
                  ) : (
                    <div className="doctor-card">
                      {doctorError && (
                        <div className="settings-inline-notice error" role="alert">
                          <AlertTriangle size={13} />
                          <span>环境自检失败：{doctorError}</span>
                        </div>
                      )}

                      {doctorReport ? (
                        <>
                          <div className="doctor-summary-bar">
                            <span
                              className={`doctor-severity-pill is-${doctorReport.overallStatus}`}
                            >
                              {doctorReport.overallStatus === 'ok'
                                ? '整体健康'
                                : doctorReport.overallStatus === 'warn'
                                  ? '存在告警'
                                  : '存在异常'}
                            </span>
                            <span className="badge">Patchbay {doctorReport.appVersion}</span>
                            <span className="badge">{doctorReport.platform}</span>
                            <span className="badge">Node {doctorReport.nodeVersion}</span>
                            <span className="doctor-checked-at">
                              检查时间：{new Date(doctorReport.checkedAt).toLocaleTimeString()}
                            </span>
                          </div>

                          <div className="doctor-checks-grid">
                            {(
                              [
                                {
                                  key: 'settings',
                                  title: 'settings.json 校验',
                                  severity: doctorReport.settings.severity,
                                  summary: doctorReport.settings.summary,
                                  details: doctorReport.settings.issues
                                },
                                {
                                  key: 'database',
                                  title: 'SQLite PRAGMA quick_check',
                                  severity: doctorReport.database.severity,
                                  summary: doctorReport.database.summary,
                                  details: doctorReport.database.ok
                                    ? []
                                    : doctorReport.database.details
                                },
                                {
                                  key: 'storage',
                                  title: '私有数据目录与磁盘余量',
                                  severity: doctorReport.storage.severity,
                                  summary: doctorReport.storage.summary,
                                  details: []
                                }
                              ] as Array<{
                                key: string
                                title: string
                                severity: DoctorCheckSeverity
                                summary: string
                                details: string[]
                              }>
                            ).map((check) => (
                              <div key={check.key} className="doctor-check-item">
                                <div className="doctor-check-head">
                                  <span
                                    className={`doctor-dot is-${check.severity}`}
                                    aria-hidden="true"
                                  />
                                  <strong>{check.title}</strong>
                                </div>
                                <div className="doctor-check-summary">{check.summary}</div>
                                {check.details.length > 0 && (
                                  <ul className="doctor-issue-list">
                                    {check.details.map((line, idx) => (
                                      <li key={idx}>{line}</li>
                                    ))}
                                  </ul>
                                )}
                              </div>
                            ))}
                          </div>

                          <div className="doctor-cli-list">
                            {(['agy', 'codex', 'git', 'svn'] as const).map((toolKey) => {
                              const item = doctorReport.cli[toolKey]
                              return (
                                <div key={toolKey} className="doctor-cli-row">
                                  <span
                                    className={`doctor-dot is-${item.severity}`}
                                    aria-hidden="true"
                                  />
                                  <strong className="doctor-cli-name">
                                    {item.name.toUpperCase()}
                                  </strong>
                                  <span className="badge">
                                    {item.version ?? (item.available ? '就绪' : '未就绪')}
                                  </span>
                                  <span className="doctor-cli-hint ellipsis" title={item.upgradeHint}>
                                    升级参考：{item.upgradeHint}
                                  </span>
                                </div>
                              )
                            })}
                          </div>
                        </>
                      ) : (
                        <div className="doctor-empty-hint">
                          {doctorLoading ? '正在执行零凭证环境自检…' : '点击「重新自检」生成本地环境诊断报告。'}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}

            {/* Tab 4: Global Context Policy & Dual-Threshold Auto-Compact */}
            {settingsTab === 'context' && (
              <div
                className={sectionClass('section-context-compact')}
                data-settings-section="section-context-compact"
              >
                <div className="settings-section-head">
                  <div>
                    <h3 className="settings-section-title">全局上下文压缩策略</h3>
                    <p className="settings-section-desc">
                      配置双阈值自动压缩（仅在 Turn 结束安全边界触发）；每个会话的实时上下文占比与一键压缩可在输入框直接查看与操作。
                    </p>
                  </div>
                </div>

                <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
                  <div className="settings-card">
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={compactEnabled}
                        onChange={(e) => setCompactEnabled(e.target.checked)}
                      />
                      <span style={{ color: 'var(--text-0)', fontWeight: 550 }}>
                        启用自动上下文压缩（自动落盘 <code>checkpoints/ckpt-NNN.md</code> 并释放上下文窗口）
                      </span>
                    </label>

                    <div className={`settings-rule-preview ${rulePreview.tone}`}>
                      <Gauge size={14} style={{ flexShrink: 0 }} />
                      <span>{rulePreview.text}</span>
                    </div>

                    <div className="settings-two-col">
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <span className="settings-field-label-row">
                          <span>
                            绝对 Token 上限（{formatTokenCompact(MIN_AUTO_COMPACT_TOKENS)}–
                            {formatTokenCompact(MAX_AUTO_COMPACT_TOKENS)}，留空禁用）
                          </span>
                          {maxTokensCheck.valid && maxTokensCheck.value !== null && (
                            <span className="badge settings-token-preview-badge">
                              = {formatTokenCompact(maxTokensCheck.value)}
                            </span>
                          )}
                        </span>
                        <input
                          type="number"
                          min={MIN_AUTO_COMPACT_TOKENS}
                          max={MAX_AUTO_COMPACT_TOKENS}
                          step={1000}
                          className={!maxTokensCheck.valid ? 'input-invalid' : undefined}
                          value={maxTokens}
                          onChange={(e) => setMaxTokens(e.target.value)}
                          placeholder="512000"
                          style={{ fontFamily: 'var(--mono)' }}
                        />
                        <div className="settings-preset-pills" role="group" aria-label="Token 上限快捷预设">
                          {[
                            { label: '256k', value: '256000' },
                            { label: '512k', value: '512000' },
                            { label: '1M', value: '1000000' }
                          ].map((preset) => (
                            <button
                              key={preset.value}
                              type="button"
                              className={`ghost settings-preset-pill ${maxTokens.trim() === preset.value ? 'active' : ''}`}
                              onClick={() => setMaxTokens(preset.value)}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                        {!maxTokensCheck.valid && (
                          <span className="settings-field-error">{maxTokensCheck.error}</span>
                        )}
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          窗口比例上限 %（{MIN_AUTO_COMPACT_RATIO_PCT}–{MAX_AUTO_COMPACT_RATIO_PCT}
                          %，留空禁用）
                        </span>
                        <input
                          type="number"
                          min={MIN_AUTO_COMPACT_RATIO_PCT}
                          max={MAX_AUTO_COMPACT_RATIO_PCT}
                          step={1}
                          className={!contextRatioCheck.valid ? 'input-invalid' : undefined}
                          value={contextRatio}
                          onChange={(e) => setContextRatio(e.target.value)}
                          placeholder="70"
                          style={{ fontFamily: 'var(--mono)' }}
                        />
                        {!contextRatioCheck.valid && (
                          <span className="settings-field-error">{contextRatioCheck.error}</span>
                        )}
                      </label>
                    </div>

                    {/* Engine / Model Overrides: Visual Row Editor + Advanced JSON Toggle */}
                    <div className="settings-overrides-block">
                      <div className="settings-overrides-head">
                        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-1)' }}>
                          按引擎 / 模型覆写规则
                        </span>
                        <div className="settings-mode-toggle" role="group" aria-label="覆写编辑模式">
                          <button
                            type="button"
                            className={`ghost ${overrideMode === 'visual' ? 'active' : ''}`}
                            onClick={() => handleToggleOverrideMode('visual')}
                          >
                            可视化行编辑
                          </button>
                          <button
                            type="button"
                            className={`ghost ${overrideMode === 'json' ? 'active' : ''}`}
                            onClick={() => handleToggleOverrideMode('json')}
                          >
                            <Code2 size={12} />
                            高级 JSON 模式
                          </button>
                        </div>
                      </div>

                      {overrideMode === 'visual' ? (
                        <div className="settings-override-rows">
                          {overrideRows.length === 0 ? (
                            <div className="settings-override-empty">
                              暂无引擎/模型覆写规则，全部会话均使用上方全局阈值。点击下方可按{' '}
                              <code>agy</code> / <code>codex</code> 或具体模型名单独覆写。
                            </div>
                          ) : (
                            <>
                              <div className="settings-override-cols-head">
                                <span>引擎 / 模型标识</span>
                                <span>开关覆写</span>
                                <span>Token 上限</span>
                                <span>比例 %</span>
                                <span />
                              </div>
                              {overrideRows.map((row) => (
                                <div key={row.id} className="settings-override-row">
                                  <input
                                    list="patchbay-override-targets"
                                    value={row.key}
                                    onChange={(e) =>
                                      handleUpdateOverrideRow(row.id, { key: e.target.value })
                                    }
                                    placeholder="如 codex / agy / gpt-5"
                                    style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                                  />
                                  <select
                                    value={row.enabled}
                                    onChange={(e) =>
                                      handleUpdateOverrideRow(row.id, {
                                        enabled: e.target.value as ContextOverrideRow['enabled']
                                      })
                                    }
                                  >
                                    <option value="inherit">继承全局</option>
                                    <option value="true">强制启用</option>
                                    <option value="false">强制禁用</option>
                                  </select>
                                  <input
                                    type="number"
                                    min={MIN_AUTO_COMPACT_TOKENS}
                                    max={MAX_AUTO_COMPACT_TOKENS}
                                    step={1000}
                                    value={row.maxTokens}
                                    onChange={(e) =>
                                      handleUpdateOverrideRow(row.id, { maxTokens: e.target.value })
                                    }
                                    placeholder="继承"
                                    style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                                  />
                                  <input
                                    type="number"
                                    min={MIN_AUTO_COMPACT_RATIO_PCT}
                                    max={MAX_AUTO_COMPACT_RATIO_PCT}
                                    step={1}
                                    value={row.contextRatioPct}
                                    onChange={(e) =>
                                      handleUpdateOverrideRow(row.id, {
                                        contextRatioPct: e.target.value
                                      })
                                    }
                                    placeholder="继承"
                                    style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                                  />
                                  <button
                                    type="button"
                                    className="ghost danger-icon-btn"
                                    title="删除此覆写规则"
                                    aria-label="删除覆写规则"
                                    onClick={() => handleRemoveOverrideRow(row.id)}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </div>
                              ))}
                            </>
                          )}
                          <datalist id="patchbay-override-targets">
                            <option value="agy" />
                            <option value="codex" />
                          </datalist>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <button
                              type="button"
                              onClick={() =>
                                setOverrideRows((prev) => [...prev, createEmptyOverrideRow()])
                              }
                            >
                              <Plus size={12} />
                              添加覆写规则
                            </button>
                          </div>
                          {!visualRowsValidation.ok && (
                            <div className="settings-field-error">{visualRowsValidation.error}</div>
                          )}
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                            示例：<code>{`{"codex": {"contextRatio": 0.75, "maxTokens": 400000}}`}</code>
                          </span>
                          <textarea
                            rows={5}
                            className={!jsonTextValidation.ok ? 'input-invalid' : undefined}
                            style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                            value={overridesText}
                            onChange={(e) => setOverridesText(e.target.value)}
                          />
                          {!jsonTextValidation.ok && (
                            <span className="settings-field-error">{jsonTextValidation.error}</span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </fieldset>
              </div>
            )}

            {/* Tab 5: Global Usage Analytics & Engine Quotas */}
            {settingsTab === 'usage' && (
              <div className={sectionClass('section-usage')} data-settings-section="section-usage">
                <UsageAnalyticsContent active={settingsOpen} embedded />
              </div>
            )}

            {/* Tab 6: Cache, Editable TTL Policy & Data Backup */}
            {settingsTab === 'cache' && (
              <>
                <div
                  className={sectionClass('section-cache-ttl')}
                  data-settings-section="section-cache-ttl"
                >
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">私有缓存占用与分级 TTL 清理</h3>
                      <p className="settings-section-desc">
                        所有临时附件、Diff 基线与软删回收区均隔离在 Patchbay 私有目录；Pinned 会话免清理，SQLite Token 账本永久保留。
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={cacheLoading}
                      onClick={() => void loadCacheStats()}
                    >
                      <RefreshCw size={12} className={cacheLoading ? 'spin' : undefined} />
                      {cacheLoading ? '统计中...' : '刷新统计'}
                    </button>
                  </div>
                  {cacheLoading && !cacheStats && (
                    <div className="settings-card settings-cache-placeholder">
                      <RefreshCw size={14} className="spin" />
                      <span>正在扫描私有数据目录缓存占用…</span>
                    </div>
                  )}
                  {cacheError && !cacheStats && (
                    <div className="settings-inline-notice error" role="alert">
                      <AlertTriangle size={14} />
                      <span style={{ flex: 1 }}>加载缓存统计失败：{cacheError}</span>
                      <button type="button" onClick={() => void loadCacheStats()}>
                        重试
                      </button>
                    </div>
                  )}
                  {cacheError && cacheStats && (
                    <div className="settings-inline-notice error" role="alert">
                      <AlertTriangle size={13} />
                      <span>刷新缓存统计失败：{cacheError}</span>
                    </div>
                  )}
                  {cacheStats && cacheBarSummary && (
                    <div className="settings-card">
                      <div className="cache-summary-top">
                        <div style={{ fontSize: 12, color: 'var(--text-1)', lineHeight: 1.6 }}>
                          数据目录：<code>{cacheStats.dataRoot}</code>
                        </div>
                        <div className="cache-capacity-metrics">
                          <strong style={{ color: 'var(--text-0)' }}>
                            {formatBytes(cacheStats.totalBytes)}
                          </strong>
                          <span> / {formatBytes(cacheStats.maxDiskBytes)}</span>
                          <span
                            className={`badge ${cacheBarSummary.overLimit ? 'cache-over-badge' : ''}`}
                          >
                            {cacheBarSummary.overLimit
                              ? '已超出上限（将触发 LRU 兜底）'
                              : `已用 ${cacheBarSummary.usedPctOfCap.toFixed(1)}%`}
                          </span>
                          <span className="badge">
                            免清理会话：{cacheStats.pinnedOrExemptCount} / {cacheStats.sessionCount}
                          </span>
                        </div>
                      </div>

                      {/* Segmented Capacity Bar */}
                      <div
                        className="cache-capacity-bar"
                        role="img"
                        aria-label={`缓存容量占用 ${cacheBarSummary.usedPctOfCap.toFixed(1)}%`}
                      >
                        {cacheBarSummary.segments.map((seg) =>
                          seg.widthPct > 0 ? (
                            <div
                              key={seg.category}
                              className="cache-capacity-segment"
                              style={{
                                width: `${seg.widthPct}%`,
                                background: seg.colorVar
                              }}
                              title={`${seg.label}：${formatBytes(seg.bytes)}（${seg.fileCount} 个文件，占当前缓存 ${seg.shareOfUsedPct.toFixed(1)}%）`}
                            />
                          ) : null
                        )}
                      </div>

                      {/* Category Details with Chinese Labels & TTL Days */}
                      <div className="cache-category-grid">
                        {cacheBarSummary.segments.map((seg) => {
                          const meta = CACHE_CATEGORY_META[seg.category]
                          return (
                            <div key={seg.category} className="cache-category-card">
                              <div className="cache-category-head">
                                <span
                                  className="status-dot"
                                  style={{ background: seg.colorVar }}
                                />
                                <strong>{meta.label}</strong>
                                <span className="cache-category-bytes">{formatBytes(seg.bytes)}</span>
                              </div>
                              <div className="cache-category-meta">
                                <span>{seg.fileCount} 个文件</span>
                                <span>·</span>
                                <span>{meta.formatTtl(settings.ttl)}</span>
                              </div>
                            </div>
                          )
                        })}
                      </div>

                      {/* Editable Tiered TTL Retention & Disk Limit */}
                      <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
                        <div className="settings-ttl-editor">
                          <div className="settings-ttl-editor-head">
                            <strong>分级清理保留期与容量上限</strong>
                            <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                              修改后点击底部「保存设置」生效
                            </span>
                          </div>
                          <div className="settings-ttl-grid">
                            <label className="settings-ttl-field">
                              <span>tmp / trash（天）</span>
                              <input
                                type="number"
                                min={MIN_TTL_DAYS}
                                max={MAX_TTL_DAYS}
                                className={!ttlTmpCheck.valid ? 'input-invalid' : undefined}
                                value={ttlTmpAndTrashDays}
                                onChange={(e) => setTtlTmpAndTrashDays(e.target.value)}
                              />
                            </label>
                            <label className="settings-ttl-field">
                              <span>已接受基线（天）</span>
                              <input
                                type="number"
                                min={MIN_TTL_DAYS}
                                max={MAX_TTL_DAYS}
                                className={!ttlAcceptedCheck.valid ? 'input-invalid' : undefined}
                                value={ttlAcceptedBaselinesDays}
                                onChange={(e) => setTtlAcceptedBaselinesDays(e.target.value)}
                              />
                            </label>
                            <label className="settings-ttl-field">
                              <span>未决基线（天）</span>
                              <input
                                type="number"
                                min={MIN_TTL_DAYS}
                                max={MAX_TTL_DAYS}
                                className={!ttlPendingCheck.valid ? 'input-invalid' : undefined}
                                value={ttlPendingBaselinesDays}
                                onChange={(e) => setTtlPendingBaselinesDays(e.target.value)}
                              />
                            </label>
                            <label className="settings-ttl-field">
                              <span>压缩 / 交接（天）</span>
                              <input
                                type="number"
                                min={MIN_TTL_DAYS}
                                max={MAX_TTL_DAYS}
                                className={!ttlCkptCheck.valid ? 'input-invalid' : undefined}
                                value={ttlCheckpointsAndHandoffDays}
                                onChange={(e) => setTtlCheckpointsAndHandoffDays(e.target.value)}
                              />
                            </label>
                            <label className="settings-ttl-field">
                              <span>磁盘总上限（GB）</span>
                              <input
                                type="number"
                                min={MIN_CACHE_MAX_DISK_GB}
                                max={MAX_CACHE_MAX_DISK_GB}
                                step={0.5}
                                className={!ttlMaxDiskCheck.valid ? 'input-invalid' : undefined}
                                value={ttlMaxDiskGb}
                                onChange={(e) => setTtlMaxDiskGb(e.target.value)}
                              />
                            </label>
                          </div>
                          {(!ttlTmpCheck.valid ||
                            !ttlAcceptedCheck.valid ||
                            !ttlPendingCheck.valid ||
                            !ttlCkptCheck.valid ||
                            !ttlMaxDiskCheck.valid) && (
                            <div className="settings-field-error">
                              {ttlTmpCheck.error ??
                                ttlAcceptedCheck.error ??
                                ttlPendingCheck.error ??
                                ttlCkptCheck.error ??
                                ttlMaxDiskCheck.error}
                            </div>
                          )}
                        </div>
                      </fieldset>

                      <div className="cache-ledger-guard">
                        <ShieldCheck size={14} style={{ color: 'var(--green)', flexShrink: 0 }} />
                        <span>
                          永久账本保护：<code>patchbay.db</code> 中的 <code>usage_records</code>{' '}
                          Token 消耗记录永不随缓存 GC 或手动清理删除。
                        </span>
                      </div>

                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          disabled={isReadOnlyRemote || cleaning}
                          title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                          onClick={() => void handleCleanup(false)}
                        >
                          <RefreshCw size={12} className={cleaning ? 'spin' : undefined} />
                          {cleaning ? '清理中...' : '按 TTL 规则清理过期缓存'}
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={isReadOnlyRemote || cleaning}
                          title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                          onClick={() => void handleCleanup(true)}
                        >
                          {cleaning ? '清理中...' : '立即清理所有非豁免 tmp / trash'}
                        </button>
                      </div>

                      {cleanupResult && (
                        <div className="cache-cleanup-result">
                          <div className="cache-cleanup-summary">
                            <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                            <span>
                              已清理 <strong>{cleanupResult.removedFiles}</strong> 个文件，释放{' '}
                              <strong>{formatBytes(cleanupResult.freedBytes)}</strong>
                              {cleanupResult.lruEvictedBytes > 0
                                ? `（其中触发 ${formatBytes(cacheStats.maxDiskBytes)} LRU 兜底回收 ${formatBytes(cleanupResult.lruEvictedBytes)}）`
                                : '（未触发 LRU 兜底回收）'}
                              ；跳过 {cleanupResult.skippedSessions} 个 Pinned/豁免会话，
                              <code>usage_records</code> 永久账本零改动。
                            </span>
                          </div>

                          {cleanupResult.pendingBaselineWarnings.length > 0 && (
                            <div className="cache-pending-warnings">
                              <button
                                type="button"
                                className="ghost cache-pending-toggle"
                                onClick={() => setPendingWarningsOpen((v) => !v)}
                              >
                                {pendingWarningsOpen ? (
                                  <ChevronDown size={13} />
                                ) : (
                                  <ChevronRight size={13} />
                                )}
                                <AlertTriangle size={13} style={{ color: 'var(--amber)' }} />
                                <span>
                                  有 {cleanupResult.pendingBaselineWarnings.length}{' '}
                                  个会话存在即将到期的未决 Diff 基线（待审阅）
                                </span>
                              </button>
                              {pendingWarningsOpen && (
                                <div className="cache-pending-list">
                                  {cleanupResult.pendingBaselineWarnings.map((w) => {
                                    const sessionExists = sessions.some((s) => s.id === w.sessionId)
                                    return (
                                      <div key={w.sessionId} className="cache-pending-row">
                                        <strong className="ellipsis">{w.title}</strong>
                                        <code>{w.sessionId.slice(0, 8)}</code>
                                        <span className="badge">
                                          已滞留 {Math.floor(w.ageDays)} 天
                                        </span>
                                        <button
                                          type="button"
                                          className="ghost"
                                          style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 7px' }}
                                          disabled={!sessionExists}
                                          title={
                                            sessionExists
                                              ? '关闭设置并跳转至该会话右侧工作台审阅 Diff'
                                              : '该会话已被删除'
                                          }
                                          onClick={() => void handleJumpPendingSession(w.sessionId)}
                                        >
                                          {sessionExists ? '前往审阅' : '会话已删'}
                                        </button>
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Local Data Backup, SQLite Integrity Self-Check & Safe Restore (P7.6) */}
                <div
                  className={sectionClass('section-data-backup')}
                  data-settings-section="section-data-backup"
                  style={{ marginTop: 18 }}
                >
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">数据备份与恢复</h3>
                      <p className="settings-section-desc">
                        启动与空闲期自动轮转热备至私有 <code>backups/</code> 目录；导出归档自动剥离远端配对凭据并附带 SHA256 校验，还原前强制留存 <code>pre-restore</code> 应急快照。
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={isReadOnlyRemote || backupLoading || backupBusy}
                      title={isReadOnlyRemote ? caps.hostSettingsReason ?? '仅本机主机可执行备份管理' : undefined}
                      onClick={() => void loadBackupData()}
                    >
                      <RefreshCw size={12} className={backupLoading ? 'spin' : undefined} />
                      {backupLoading ? '自检中...' : '重新自检'}
                    </button>
                  </div>

                  {isReadOnlyRemote ? (
                    <div className="settings-card">
                      <div className="settings-inline-notice warn">
                        <AlertTriangle size={14} />
                        <span>
                          当前为远程连接模式：本地 SQLite 完整性自检、数据备份导出与安全还原仅支持在主机桌面端直接操作，已禁止远端调用。
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="settings-card backup-manage-card">
                      {/* SQLite Integrity Status & Summary */}
                      <div className="backup-status-row">
                        <div className="backup-integrity-pill-group">
                          <span
                            className={`badge ${
                              backupStatus?.integrity.ok === false
                                ? 'backup-integrity-bad'
                                : 'backup-integrity-ok'
                            }`}
                          >
                            <Database size={11} />
                            {backupLoading && !backupStatus
                              ? 'SQLite 完整性检测中...'
                              : backupStatus?.integrity.ok === false
                                ? 'SQLite 完整性异常 (quick_check 失败)'
                                : 'SQLite 完整性正常 (PRAGMA quick_check: ok)'}
                          </span>
                          {backupStatus && (
                            <span className="badge">
                              历史备份：{backupStatus.backupCount} 份 ·{' '}
                              {formatBytes(backupStatus.totalBytes)}
                            </span>
                          )}
                        </div>
                        {backupStatus && (
                          <div className="backup-dir-line">
                            <span>备份目录：</span>
                            <code>{backupStatus.backupsDir}</code>
                          </div>
                        )}
                        {backupStatus?.integrity.ok === false && (
                          <div className="settings-inline-notice error" role="alert">
                            <AlertTriangle size={13} />
                            <span>
                              完整性检查详情：{backupStatus.integrity.details.join('；')}
                            </span>
                          </div>
                        )}
                      </div>

                      {/* Auto-Rotation Policy Controls */}
                      <div className="backup-policy-row">
                        <label className="settings-checkbox-label">
                          <input
                            type="checkbox"
                            checked={settings.backup?.autoEnabled ?? true}
                            disabled={backupBusy}
                            onChange={(e) =>
                              void handleUpdateBackupPolicy({ autoEnabled: e.target.checked })
                            }
                          />
                          <span>启用自动轮转备份</span>
                        </label>
                        <div className="backup-policy-selects">
                          <label className="backup-inline-field">
                            <span>轮转间隔</span>
                            <select
                              value={String(settings.backup?.intervalHours ?? 24)}
                              disabled={backupBusy || !(settings.backup?.autoEnabled ?? true)}
                              onChange={(e) =>
                                void handleUpdateBackupPolicy({
                                  intervalHours: Number.parseInt(e.target.value, 10) || 24
                                })
                              }
                            >
                              <option value="6">每 6 小时</option>
                              <option value="12">每 12 小时</option>
                              <option value="24">每 24 小时（推荐）</option>
                              <option value="72">每 3 天</option>
                              <option value="168">每 7 天</option>
                            </select>
                          </label>
                          <label className="backup-inline-field">
                            <span>保留份数</span>
                            <select
                              value={String(settings.backup?.keepCount ?? 7)}
                              disabled={backupBusy || !(settings.backup?.autoEnabled ?? true)}
                              onChange={(e) =>
                                void handleUpdateBackupPolicy({
                                  keepCount: Number.parseInt(e.target.value, 10) || 7
                                })
                              }
                            >
                              <option value="3">最近 3 份</option>
                              <option value="5">最近 5 份</option>
                              <option value="7">最近 7 份（推荐）</option>
                              <option value="14">最近 14 份</option>
                              <option value="30">最近 30 份</option>
                            </select>
                          </label>
                        </div>
                      </div>

                      {/* Primary Backup / Export / Restore Actions */}
                      <div className="backup-actions-row">
                        <button
                          type="button"
                          className="primary"
                          disabled={backupBusy}
                          onClick={() => void handleCreateBackupNow()}
                        >
                          <Archive size={13} />
                          {backupBusy ? '处理中...' : '立即备份'}
                        </button>
                        <button
                          type="button"
                          disabled={backupBusy}
                          onClick={() => void handleExportBackupArchive()}
                        >
                          <Download size={13} />
                          导出备份包
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={backupBusy}
                          onClick={() => void handleRestoreBackup()}
                        >
                          <Upload size={13} />
                          从文件还原
                        </button>
                      </div>

                      {backupNotice && (
                        <div
                          className={`settings-inline-notice ${backupNotice.ok ? 'ok' : 'error'}`}
                          role={backupNotice.ok ? 'status' : 'alert'}
                        >
                          {backupNotice.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                          <span>{backupNotice.text}</span>
                        </div>
                      )}

                      {/* Rotating History List (Collapsible) */}
                      <div className="backup-history-section">
                        <div className="backup-history-head">
                          <button
                            type="button"
                            className="ghost settings-collapsible-inline-btn"
                            aria-expanded={backupHistoryExpanded}
                            onClick={() => setBackupHistoryExpanded((v) => !v)}
                          >
                            {backupHistoryExpanded ? (
                              <ChevronDown size={13} />
                            ) : (
                              <ChevronRight size={13} />
                            )}
                            <strong>历史备份列表</strong>
                            <span className="badge">{backupList.length} 份</span>
                          </button>
                          <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                            单文件脱敏归档（<code>.patchbay-backup.json.gz</code>）
                          </span>
                        </div>
                        {backupHistoryExpanded &&
                          (backupList.length === 0 ? (
                            <div className="backup-history-empty">
                              暂无本地备份副本。点击上方「立即备份」即可拍下当前数据库与配置快照。
                            </div>
                          ) : (
                            <div className="backup-history-list">
                              {backupList.map((item) => (
                                <div key={item.fileName} className="backup-history-row">
                                  <span className={`badge backup-kind-${item.kind}`}>
                                    {formatBackupKindLabel(item.kind)}
                                  </span>
                                  <div className="backup-history-meta">
                                    <span className="backup-history-time">
                                      {formatBackupTime(item.createdAt)}
                                    </span>
                                    <code className="backup-history-file ellipsis" title={item.fileName}>
                                      {item.fileName}
                                    </code>
                                  </div>
                                  <span className="backup-history-size">
                                    {formatBytes(item.sizeBytes)}
                                  </span>
                                  <button
                                    type="button"
                                    className="ghost backup-restore-row-btn"
                                    disabled={backupBusy}
                                    title="校验并还原到此历史备份（还原前自动拍 pre-restore 应急备份）"
                                    onClick={() => void handleRestoreBackup(item.fileName)}
                                  >
                                    <RotateCcw size={12} />
                                    一键恢复
                                  </button>
                                </div>
                              ))}
                            </div>
                          ))}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            {/* Tab 7: Remote Access Gateway & Zero-Trust Tunnel Wizard */}
            {settingsTab === 'remote' && (
              <div className={sectionClass('section-remote')} data-settings-section="section-remote">
                <RemoteGatewaySettings onDirtyChange={setRemoteGatewayDirty} />
              </div>
            )}
          </div>

          {showSaveFooter && (
            <div className="settings-footer">
              <div className="settings-footer-status">
                {error ? (
                  <span className="settings-footer-error">
                    <AlertTriangle size={13} />
                    <span>{error}</span>
                  </span>
                ) : saveMessage ? (
                  <span className="settings-footer-saved">
                    <Check size={13} />
                    <span>{saveMessage}</span>
                  </span>
                ) : isDirty ? (
                  <span className="settings-footer-dirty">
                    <span className="settings-dirty-dot" />
                    <span>有未保存的更改</span>
                    <button
                      type="button"
                      className="ghost settings-reset-btn"
                      disabled={saving}
                      onClick={handleResetChanges}
                    >
                      <RotateCcw size={12} />
                      重置更改
                    </button>
                  </span>
                ) : null}
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {canResetCurrentTabDefaults && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={saving}
                    title="仅将当前分类的表单草稿恢复为出厂默认值（点击「保存设置」后生效）"
                    onClick={handleResetCurrentTabDefaults}
                  >
                    <RotateCcw size={12} />
                    恢复本页默认
                  </button>
                )}
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleRequestClose()}
                >
                  {isReadOnlyRemote ? '关闭' : '取消'}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={isReadOnlyRemote || saving}
                  title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                  onClick={() => void handleSave()}
                >
                  {saving ? '保存中...' : '保存设置'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </ModalShell>
  )
}

export const SettingsModal: React.FC = () => {
  const settingsOpen = useWorkspaceStore((s) => s.settingsOpen)
  if (!settingsOpen) return null
  return <SettingsModalContent />
}
