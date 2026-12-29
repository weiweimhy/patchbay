import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { EngineId, UnifiedMode } from '@shared/events'
import { type ShortcutActionId, type ShortcutSettings } from '@shared/shortcuts'
import type {
  EnvironmentProbeResult,
  PatchbaySettings,
  Project,
  PromptTemplate,
  Session
} from '@shared/types'
import { useChatStore } from '../../stores/chatStore'
import { confirmAction } from '../../stores/dialogStore'
import { useLayoutStore } from '../../stores/layoutStore'
import { useRemoteCapabilities, useRemoteHostStore } from '../../stores/remoteHostStore'
import { useWorkspaceStore, type SettingsTabId } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { parseArgsTemplateLines } from '../../utils/externalIdeHelpers'
import {
  DEFAULT_FALLBACK_DRAFT,
  applyAppearancePreviewToDom,
  applySettingsDraftPatch,
  resetSettingsDraftTabToDefaults
} from './settingsDraftHelpers'

export {
  applyAppearancePreviewToDom,
  applySettingsDraftPatch,
  resetSettingsDraftTabToDefaults
}
import {
  buildGatewayDraftFromConfig,
  buildSettingsDraftFromSettings,
  canSwitchOverrideMode,
  createEmptyOverrideRow,
  DEFAULT_MAX_MANAGED_WORKTREES,
  DEFAULT_REMOTE_GATEWAY_UI_CONFIG,
  getDirtySettingsAreas,
  getDirtySettingsTabs,
  isGatewayDraftDirty,
  isSettingsDraftDirty,
  overridesRecordToRows,
  parseOverridesJsonText,
  resolveEffectiveColorMode,
  rowsToOverridesRecord,
  validateAutoCompactMaxTokens,
  validateAutoCompactRatioPct,
  validateCacheMaxDiskGbInput,
  validateMaxManagedWorktreesInput,
  validateTtlDaysInput,
  validateWatchdogStallSeconds,
  validateWorktreeRootDirInput,
  type ContextOverrideRow,
  type GatewayDraftSnapshot,
  type SettingsDraftSnapshot
} from '../../utils/settingsHelpers'

export type PromptEditorFlushFn = () =>
  | { ok: true; templates: PromptTemplate[] }
  | { ok: false; error: string }

export interface ProjectDefaultsDraftState {
  targetId: string
  engine: EngineId
  model: string
  mode: 'inherit' | UnifiedMode
}

export interface ExpandSectionSignal {
  sectionId: string
  nonce: number
}

export interface SettingsTabRefreshers {
  refreshIdePresets?: () => Promise<void>
  loadCacheStats?: () => Promise<void>
  loadBackupData?: () => Promise<void>
}

export interface SettingsDraftContextValue {
  // Store / capability snapshots
  settings: PatchbaySettings | null
  projects: Project[]
  selectedProjectId: string | null
  sessions: Session[]
  probe: EnvironmentProbeResult | null
  settingsOpen: boolean
  settingsTab: SettingsTabId
  settingsFocusProjectId: string | null
  clearSettingsFocusProjectId: () => void
  updateSettings: (patch: Parameters<ReturnType<typeof useWorkspaceStore.getState>['updateSettings']>[0]) => Promise<void>
  updateProject: (
    id: string,
    patch: {
      name?: string
      defaultEngine?: EngineId
      defaultModel?: string | null
      defaultMode?: UnifiedMode | null
    }
  ) => Promise<void>
  refreshProbe: () => Promise<void>
  refreshWorkspace: () => Promise<void>
  caps: ReturnType<typeof useRemoteCapabilities>
  isReadOnlyRemote: boolean
  hostSessionKey: string

  // Unified draft state (replaces 42 scattered persisted useStates)
  draft: SettingsDraftSnapshot
  currentDraft: SettingsDraftSnapshot
  baselineDraft: SettingsDraftSnapshot | null
  patchDraft: (
    patch:
      | Partial<SettingsDraftSnapshot>
      | ((prev: SettingsDraftSnapshot) => SettingsDraftSnapshot)
  ) => void
  setDraftField: <K extends keyof SettingsDraftSnapshot>(
    key: K,
    value: SettingsDraftSnapshot[K]
  ) => void
  updateShortcuts: (updater: (prev: ShortcutSettings) => ShortcutSettings) => void
  setPromptTemplates: (templates: PromptTemplate[]) => void

  // Appearance helpers
  systemPrefersLight: boolean
  effectiveDraftColorMode: 'dark' | 'light'
  restorePersistedAppearancePreview: () => void

  // Context overrides visual/json dual editor
  overrideMode: 'visual' | 'json'
  overrideRows: ContextOverrideRow[]
  visualRowsValidation: ReturnType<typeof rowsToOverridesRecord>
  jsonTextValidation: ReturnType<typeof parseOverridesJsonText>
  handleToggleOverrideMode: (nextMode: 'visual' | 'json') => void
  handleUpdateOverrideRow: (id: string, patch: Partial<ContextOverrideRow>) => void
  handleRemoveOverrideRow: (id: string) => void
  handleAddOverrideRow: () => void

  // Field validations
  maxTokensCheck: ReturnType<typeof validateAutoCompactMaxTokens>
  contextRatioCheck: ReturnType<typeof validateAutoCompactRatioPct>
  watchdogCheck: ReturnType<typeof validateWatchdogStallSeconds>
  ttlTmpCheck: ReturnType<typeof validateTtlDaysInput>
  ttlAcceptedCheck: ReturnType<typeof validateTtlDaysInput>
  ttlPendingCheck: ReturnType<typeof validateTtlDaysInput>
  ttlCkptCheck: ReturnType<typeof validateTtlDaysInput>
  ttlMaxDiskCheck: ReturnType<typeof validateCacheMaxDiskGbInput>
  worktreeRootDirCheck: ReturnType<typeof validateWorktreeRootDirInput>
  maxManagedWorktreesCheck: ReturnType<typeof validateMaxManagedWorktreesInput>

  // Project defaults draft (preserved across tab switches)
  effectiveProjectDefaultId: string
  selectedProjectForDefaults: Project | null
  projectDefaultsDraft: ProjectDefaultsDraftState
  setProjectDefaultTargetId: (id: string) => void
  patchProjectDefaultsDraft: (patch: Partial<Omit<ProjectDefaultsDraftState, 'targetId'>>) => void
  isProjectDefaultsDirty: boolean

  // Remote gateway draft (preserved across tab switches)
  remoteGatewayDraft: Required<GatewayDraftSnapshot>
  patchRemoteGatewayDraft: (
    patch:
      | Partial<Required<GatewayDraftSnapshot>>
      | ((prev: Required<GatewayDraftSnapshot>) => Required<GatewayDraftSnapshot>)
  ) => void
  resetRemoteGatewayDraft: () => void

  // Cross-tab dirty & coordination
  isDirty: boolean
  dirtyTabs: Set<SettingsTabId>
  hasAnyDirty: boolean
  remoteGatewayDirty: boolean
  setRemoteGatewayDirty: (dirty: boolean) => void
  promptEditorDirty: boolean
  setPromptEditorDirty: (dirty: boolean) => void
  registerPromptEditorFlush: (fn: PromptEditorFlushFn | null) => void
  recordingShortcutId: ShortcutActionId | null
  setRecordingShortcutId: (id: ShortcutActionId | null) => void
  resetRevision: number

  // Save / error status
  saving: boolean
  saveMessage: string | null
  error: string | null
  setError: (msg: string | null) => void
  setSaveMessage: (msg: string | null) => void

  // Section search/highlight & jump coordination
  sectionClass: (sectionId: string) => string
  expandSectionSignal: ExpandSectionSignal | null
  notifyExpandSection: (sectionId: string) => void
  consumeExpandSectionSignal: (sectionId: string) => void
  requestJumpToSection: (tab: SettingsTabId, sectionId: string) => Promise<void>
  registerTabRefreshers: (patch: SettingsTabRefreshers) => void

  // Actions
  hydrateFromSettings: (src: PatchbaySettings) => void
  syncSettingsFromCore: () => Promise<void>
  handleResetChanges: () => void
  handleResetCurrentTabDefaults: () => void
  handleSave: () => Promise<void>
  handleRequestClose: () => Promise<void>
  handleSelectTab: (tab: SettingsTabId) => Promise<boolean>
  handleJumpPendingSession: (sessionId: string) => Promise<void>
  handleOpenOnboardingWizard: () => Promise<void>
  handleOpenCliHistoryImport: () => Promise<void>
}

const SettingsDraftContext = createContext<SettingsDraftContextValue | null>(null)

export interface SettingsDraftProviderProps {
  sectionClass: (sectionId: string) => string
  onScheduleSectionScroll: (sectionId: string) => void
  onResetSearch: () => void
  children: React.ReactNode
}

export const SettingsDraftProvider: React.FC<SettingsDraftProviderProps> = ({
  sectionClass,
  onScheduleSectionScroll,
  onResetSearch,
  children
}) => {
  const {
    projects,
    selectedProjectId,
    settings,
    probe,
    sessions,
    settingsOpen,
    settingsTab,
    settingsFocusProjectId,
    settingsFocusSectionId,
    setSettingsOpen,
    setSettingsTab,
    clearSettingsFocusProjectId,
    clearSettingsFocusSectionId,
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
      settingsFocusSectionId: s.settingsFocusSectionId,
      setSettingsOpen: s.setSettingsOpen,
      setSettingsTab: s.setSettingsTab,
      clearSettingsFocusProjectId: s.clearSettingsFocusProjectId,
      clearSettingsFocusSectionId: s.clearSettingsFocusSectionId,
      setOnboardingOpen: s.setOnboardingOpen,
      setCliHistoryImportOpen: s.setCliHistoryImportOpen,
      updateSettings: s.updateSettings,
      updateProject: s.updateProject,
      refreshProbe: s.refreshProbe,
      refreshWorkspace: s.refreshWorkspace,
      selectSession: s.selectSession
    }))
  )

  const caps = useRemoteCapabilities()
  const isReadOnlyRemote = !caps.canModifyHostSettings
  const hostSessionKey = useRemoteHostStore((s) => `${s.mode}:${s.activeProfileId ?? 'local'}`)

  const [draft, setDraft] = useState<SettingsDraftSnapshot>(() =>
    settings ? buildSettingsDraftFromSettings(settings) : DEFAULT_FALLBACK_DRAFT
  )
  const [overrideMode, setOverrideMode] = useState<'visual' | 'json'>('visual')
  const [overrideRows, setOverrideRows] = useState<ContextOverrideRow[]>(() =>
    settings ? overridesRecordToRows(settings.autoCompact.overrides ?? {}) : []
  )
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
      : false
  )
  const [projectDefaultsDraft, setProjectDefaultsDraft] = useState<ProjectDefaultsDraftState>({
    targetId: '',
    engine: 'agy',
    model: '',
    mode: 'inherit'
  })

  const [remoteGatewayDraft, setRemoteGatewayDraft] = useState<Required<GatewayDraftSnapshot>>(() =>
    buildGatewayDraftFromConfig(settings?.remoteGateway)
  )
  const [remoteGatewayDirtyOverride, setRemoteGatewayDirtyOverride] = useState(false)
  const [promptEditorDirty, setPromptEditorDirty] = useState(false)
  const prevRemoteGatewayBaselineRef = useRef(
    settings?.remoteGateway ?? DEFAULT_REMOTE_GATEWAY_UI_CONFIG
  )
  const [recordingShortcutId, setRecordingShortcutId] = useState<ShortcutActionId | null>(null)
  const [expandSectionSignal, setExpandSectionSignal] = useState<ExpandSectionSignal | null>(null)
  const [resetRevision, setResetRevision] = useState(0)

  const [saving, setSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const wasOpenRef = useRef(false)
  const saveInFlightRef = useRef(false)
  const navConfirmInFlightRef = useRef(false)
  const saveMsgTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const promptEditorFlushRef = useRef<PromptEditorFlushFn | null>(null)
  const tabRefreshersRef = useRef<SettingsTabRefreshers>({})

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (saveMsgTimerRef.current) {
        clearTimeout(saveMsgTimerRef.current)
        saveMsgTimerRef.current = null
      }
    }
  }, [])

  const registerPromptEditorFlush = useCallback((fn: PromptEditorFlushFn | null) => {
    promptEditorFlushRef.current = fn
  }, [])

  const registerTabRefreshers = useCallback((patch: SettingsTabRefreshers) => {
    tabRefreshersRef.current = { ...tabRefreshersRef.current, ...patch }
  }, [])

  const patchDraft = useCallback(
    (
      patch:
        | Partial<SettingsDraftSnapshot>
        | ((prev: SettingsDraftSnapshot) => SettingsDraftSnapshot)
    ) => {
      setDraft((prev) =>
        typeof patch === 'function' ? patch(prev) : applySettingsDraftPatch(prev, patch)
      )
    },
    []
  )

  const setDraftField = useCallback(
    <K extends keyof SettingsDraftSnapshot>(key: K, value: SettingsDraftSnapshot[K]) => {
      setDraft((prev) => (Object.is(prev[key], value) ? prev : { ...prev, [key]: value }))
    },
    []
  )

  const updateShortcuts = useCallback(
    (updater: (prev: ShortcutSettings) => ShortcutSettings) => {
      setDraft((prev) => ({ ...prev, shortcuts: updater(prev.shortcuts) }))
    },
    []
  )

  const setPromptTemplates = useCallback((templates: PromptTemplate[]) => {
    setDraft((prev) => ({ ...prev, promptTemplates: templates }))
  }, [])

  const restorePersistedAppearancePreview = useCallback(() => {
    if (!settings?.appearance) return
    applyAppearancePreviewToDom(settings.appearance)
  }, [settings?.appearance])

  const hydrateFromSettings = useCallback((src: PatchbaySettings) => {
    const nextDraft = buildSettingsDraftFromSettings(src)
    setDraft({
      ...nextDraft,
      shortcuts: { ...nextDraft.shortcuts },
      promptTemplates: nextDraft.promptTemplates.map((tpl) => ({ ...tpl }))
    })
    setOverrideRows(overridesRecordToRows(src.autoCompact.overrides ?? {}))
    setOverrideMode('visual')
    const nextGwCfg = src.remoteGateway ?? DEFAULT_REMOTE_GATEWAY_UI_CONFIG
    prevRemoteGatewayBaselineRef.current = nextGwCfg
    setRemoteGatewayDraft(buildGatewayDraftFromConfig(nextGwCfg))
    setRemoteGatewayDirtyOverride(false)
    setPromptEditorDirty(false)
    setRecordingShortcutId(null)
    setError(null)
    setResetRevision((v) => v + 1)
  }, [])

  // Field-level sync for remote gateway config updates while SettingsModal stays open
  // (preserves user-modified fields across tab switches and external background updates)
  const persistedGatewayCfg = settings?.remoteGateway ?? DEFAULT_REMOTE_GATEWAY_UI_CONFIG
  useEffect(() => {
    const prev = prevRemoteGatewayBaselineRef.current
    prevRemoteGatewayBaselineRef.current = persistedGatewayCfg
    if (!settingsOpen || prev === persistedGatewayCfg) return
    const prevSnap = buildGatewayDraftFromConfig(prev)
    const nextSnap = buildGatewayDraftFromConfig(persistedGatewayCfg)
    setRemoteGatewayDraft((cur) => {
      let changed = false
      const merged: Required<GatewayDraftSnapshot> = { ...cur }
      const keys = Object.keys(nextSnap) as Array<keyof Required<GatewayDraftSnapshot>>
      for (const k of keys) {
        if (prevSnap[k] !== nextSnap[k] && cur[k] === prevSnap[k]) {
          ;(merged as Record<string, unknown>)[k] = nextSnap[k]
          changed = true
        }
      }
      return changed ? merged : cur
    })
  }, [settingsOpen, persistedGatewayCfg])

  const patchRemoteGatewayDraft = useCallback(
    (
      patch:
        | Partial<Required<GatewayDraftSnapshot>>
        | ((prev: Required<GatewayDraftSnapshot>) => Required<GatewayDraftSnapshot>)
    ) => {
      setRemoteGatewayDraft((prev) => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }))
    },
    []
  )

  const resetRemoteGatewayDraft = useCallback(() => {
    const cfg = settings?.remoteGateway ?? DEFAULT_REMOTE_GATEWAY_UI_CONFIG
    prevRemoteGatewayBaselineRef.current = cfg
    setRemoteGatewayDraft(buildGatewayDraftFromConfig(cfg))
    setRemoteGatewayDirtyOverride(false)
  }, [settings?.remoteGateway])

  const remoteGatewayDirty = useMemo(() => {
    if (isReadOnlyRemote) return false
    return (
      remoteGatewayDirtyOverride ||
      isGatewayDraftDirty(persistedGatewayCfg, remoteGatewayDraft)
    )
  }, [isReadOnlyRemote, remoteGatewayDirtyOverride, persistedGatewayCfg, remoteGatewayDraft])

  const setRemoteGatewayDirty = useCallback((dirty: boolean) => {
    setRemoteGatewayDirtyOverride(dirty)
  }, [])

  // Live preview appearance changes while modal is open (reverts cleanly on cancel/reset)
  useEffect(() => {
    if (!settingsOpen || !settings) return
    const applyDraftPreview = () => {
      applyAppearancePreviewToDom({
        colorMode: draft.colorMode,
        accentTheme: draft.accentTheme,
        uiDensity: draft.uiDensity,
        chatFontSize: draft.chatFontSize,
        codeFontSize: draft.codeFontSize
      })
    }
    applyDraftPreview()

    if (
      draft.colorMode === 'system' &&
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
  }, [
    settingsOpen,
    settings,
    draft.colorMode,
    draft.accentTheme,
    draft.uiDensity,
    draft.chatFontSize,
    draft.codeFontSize
  ])

  useEffect(() => {
    if (!settingsOpen || !settings) {
      wasOpenRef.current = false
      setRemoteGatewayDirty(false)
      setRecordingShortcutId(null)
      onResetSearch()
      return
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true
      hydrateFromSettings(settings)
      setRemoteGatewayDirty(false)
      setSaveMessage(null)
    }
  }, [settingsOpen, settings, hydrateFromSettings, onResetSearch, setRemoteGatewayDirty])

  // Project defaults selection & sync
  const effectiveProjectDefaultId = useMemo(() => {
    if (
      projectDefaultsDraft.targetId &&
      projects.some((p) => p.id === projectDefaultsDraft.targetId)
    ) {
      return projectDefaultsDraft.targetId
    }
    if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) {
      return selectedProjectId
    }
    return projects[0]?.id ?? ''
  }, [projectDefaultsDraft.targetId, selectedProjectId, projects])

  const selectedProjectForDefaults = useMemo(
    () => projects.find((p) => p.id === effectiveProjectDefaultId) ?? null,
    [projects, effectiveProjectDefaultId]
  )

  const selectedProjectDefaultsId = selectedProjectForDefaults?.id ?? null
  const selectedProjectDefaultsEngine = selectedProjectForDefaults?.defaultEngine
  const selectedProjectDefaultsModel = selectedProjectForDefaults?.defaultModel ?? ''
  const selectedProjectDefaultsMode = selectedProjectForDefaults?.defaultMode ?? 'inherit'

  useEffect(() => {
    if (!selectedProjectDefaultsId || !selectedProjectDefaultsEngine) return
    setProjectDefaultsDraft((prev) => ({
      targetId: prev.targetId,
      engine: selectedProjectDefaultsEngine,
      model: selectedProjectDefaultsModel,
      mode: selectedProjectDefaultsMode
    }))
  }, [
    selectedProjectDefaultsId,
    selectedProjectDefaultsEngine,
    selectedProjectDefaultsModel,
    selectedProjectDefaultsMode
  ])

  const setProjectDefaultTargetId = useCallback((id: string) => {
    setProjectDefaultsDraft((prev) => ({ ...prev, targetId: id }))
  }, [])

  const patchProjectDefaultsDraft = useCallback(
    (patch: Partial<Omit<ProjectDefaultsDraftState, 'targetId'>>) => {
      setProjectDefaultsDraft((prev) => ({ ...prev, ...patch }))
    },
    []
  )

  const isProjectDefaultsDirty = useMemo(() => {
    if (!selectedProjectForDefaults) return false
    const nextModel = projectDefaultsDraft.model.trim() || null
    const nextMode = projectDefaultsDraft.mode === 'inherit' ? null : projectDefaultsDraft.mode
    return (
      selectedProjectForDefaults.defaultEngine !== projectDefaultsDraft.engine ||
      (selectedProjectForDefaults.defaultModel ?? null) !== nextModel ||
      (selectedProjectForDefaults.defaultMode ?? null) !== nextMode
    )
  }, [selectedProjectForDefaults, projectDefaultsDraft])

  // Context overrides validation
  const visualRowsValidation = useMemo(() => rowsToOverridesRecord(overrideRows), [overrideRows])
  const jsonTextValidation = useMemo(
    () => parseOverridesJsonText(draft.overridesText),
    [draft.overridesText]
  )

  const effectiveOverridesText = useMemo(() => {
    if (overrideMode === 'json') return draft.overridesText
    if (visualRowsValidation.ok) {
      return JSON.stringify(visualRowsValidation.overrides, null, 2)
    }
    // Preserve dirty signal when visual rows are incomplete/invalid
    return `__visual_draft__:${JSON.stringify(overrideRows)}`
  }, [overrideMode, draft.overridesText, visualRowsValidation, overrideRows])

  const baselineDraft = useMemo<SettingsDraftSnapshot | null>(
    () => (settings ? buildSettingsDraftFromSettings(settings) : null),
    [settings]
  )

  const currentDraft = useMemo<SettingsDraftSnapshot>(
    () => ({
      ...draft,
      overridesText: effectiveOverridesText
    }),
    [draft, effectiveOverridesText]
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

  // Validations
  const maxTokensCheck = useMemo(
    () => validateAutoCompactMaxTokens(draft.maxTokens),
    [draft.maxTokens]
  )
  const contextRatioCheck = useMemo(
    () => validateAutoCompactRatioPct(draft.contextRatio),
    [draft.contextRatio]
  )
  const watchdogCheck = useMemo(
    () => validateWatchdogStallSeconds(draft.watchdogStallSeconds),
    [draft.watchdogStallSeconds]
  )
  const ttlTmpCheck = useMemo(
    () => validateTtlDaysInput(draft.ttlTmpAndTrashDays, 'tmp/trash 保留天数'),
    [draft.ttlTmpAndTrashDays]
  )
  const ttlAcceptedCheck = useMemo(
    () => validateTtlDaysInput(draft.ttlAcceptedBaselinesDays, '已接受基线保留天数'),
    [draft.ttlAcceptedBaselinesDays]
  )
  const ttlPendingCheck = useMemo(
    () => validateTtlDaysInput(draft.ttlPendingBaselinesDays, '未决基线保留天数'),
    [draft.ttlPendingBaselinesDays]
  )
  const ttlCkptCheck = useMemo(
    () => validateTtlDaysInput(draft.ttlCheckpointsAndHandoffDays, '压缩/交接文档保留天数'),
    [draft.ttlCheckpointsAndHandoffDays]
  )
  const ttlMaxDiskCheck = useMemo(
    () => validateCacheMaxDiskGbInput(draft.ttlMaxDiskGb),
    [draft.ttlMaxDiskGb]
  )
  const worktreeRootDirCheck = useMemo(
    () => validateWorktreeRootDirInput(draft.worktreeRootDir),
    [draft.worktreeRootDir]
  )
  const maxManagedWorktreesCheck = useMemo(
    () => validateMaxManagedWorktreesInput(draft.maxManagedWorktreesPerProject),
    [draft.maxManagedWorktreesPerProject]
  )

  const syncSettingsFromCore = useCallback(async () => {
    const latest = await transport.getSettings()
    useWorkspaceStore.setState({ settings: latest })
  }, [])

  const handleToggleOverrideMode = useCallback(
    (nextMode: 'visual' | 'json') => {
      if (nextMode === overrideMode) return
      setError(null)
      const check = canSwitchOverrideMode(nextMode, visualRowsValidation, jsonTextValidation)
      if (!check.ok) {
        setError(check.error)
        return
      }
      if (nextMode === 'json') {
        setDraftField('overridesText', JSON.stringify(check.overrides, null, 2))
        setOverrideMode('json')
      } else {
        setOverrideRows(overridesRecordToRows(check.overrides))
        setOverrideMode('visual')
      }
    },
    [overrideMode, visualRowsValidation, jsonTextValidation, setDraftField]
  )

  const handleUpdateOverrideRow = useCallback((id: string, patch: Partial<ContextOverrideRow>) => {
    setOverrideRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }, [])

  const handleRemoveOverrideRow = useCallback((id: string) => {
    setOverrideRows((prev) => prev.filter((row) => row.id !== id))
  }, [])

  const handleAddOverrideRow = useCallback(() => {
    setOverrideRows((prev) => [...prev, createEmptyOverrideRow()])
  }, [])

  const handleResetChanges = useCallback(() => {
    if (!settings) return
    hydrateFromSettings(settings)
    restorePersistedAppearancePreview()
    setSaveMessage(null)
  }, [settings, hydrateFromSettings, restorePersistedAppearancePreview])

  const handleResetCurrentTabDefaults = useCallback(() => {
    if (isReadOnlyRemote || saving) return
    setError(null)
    setSaveMessage(null)
    setDraft((prev) => resetSettingsDraftTabToDefaults(prev, settingsTab))
    if (settingsTab === 'shortcuts') {
      setRecordingShortcutId(null)
      setResetRevision((v) => v + 1)
    } else if (settingsTab === 'context') {
      setOverrideRows([])
      setOverrideMode('visual')
    }
  }, [isReadOnlyRemote, saving, settingsTab])

  const handleSave = useCallback(async () => {
    if (!settings || isReadOnlyRemote || saving || saveInFlightRef.current) return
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

    const overridesRes = overrideMode === 'visual' ? visualRowsValidation : jsonTextValidation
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

    const parsedIdeArgs = parseArgsTemplateLines(draft.ideArgsText)
    if (parsedIdeArgs.length === 0) {
      setError('外部 IDE 参数模板不能为空（每行一个参数）')
      setSettingsTab('workbench')
      return
    }
    if (!worktreeRootDirCheck.valid) {
      setError(worktreeRootDirCheck.error ?? 'Worktree 根目录路径无效')
      setSettingsTab('workbench')
      return
    }
    if (!maxManagedWorktreesCheck.valid) {
      setError(maxManagedWorktreesCheck.error ?? '单项目托管 Worktree 上限无效')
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

    let templatesToSave = draft.promptTemplates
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
        defaultEngine: draft.defaultEngine,
        defaultModel: draft.defaultModel.trim() || null,
        defaultMode: draft.defaultMode,
        svnPath: draft.svnPath.trim() || null,
        workbuddyPath: draft.workbuddyPath.trim() || null,
        confirmBeforeDeleteSession: draft.confirmBeforeDeleteSession,
        appearance: {
          colorMode: draft.colorMode,
          accentTheme: draft.accentTheme,
          uiDensity: draft.uiDensity,
          chatFontSize: draft.chatFontSize,
          codeFontSize: draft.codeFontSize
        },
        chatBehavior: {
          sendOnEnter: draft.sendOnEnter,
          defaultExpandThinking: draft.defaultExpandThinking,
          defaultExpandTools: draft.defaultExpandTools,
          autoTagNewSessions: draft.autoTagNewSessions
        },
        workbench: {
          diffLineWrap: draft.diffLineWrap,
          diffCollapseUnchanged: draft.diffCollapseUnchanged,
          terminalShell: draft.terminalShell,
          terminalFontSize: draft.terminalFontSize
        },
        worktreeRootDir: worktreeRootDirCheck.value,
        maxManagedWorktreesPerProject:
          maxManagedWorktreesCheck.value ?? DEFAULT_MAX_MANAGED_WORKTREES,
        shortcuts: draft.shortcuts,
        promptTemplates: templatesToSave,
        desktop: {
          closeBehavior: draft.closeBehavior,
          trayEnabled: draft.trayEnabled,
          launchAtLogin: draft.launchAtLogin,
          startHiddenToTray: draft.trayEnabled ? draft.startHiddenToTray : false,
          notifications: {
            enabled: draft.notifEnabled,
            onApproval: draft.notifOnApproval,
            onCompleted: draft.notifOnCompleted,
            onError: draft.notifOnError,
            soundEnabled: draft.notifSoundEnabled,
            dnd: draft.notifDnd
          }
        },
        updates: {
          autoCheckEnabled: draft.updateAutoCheckEnabled,
          includePrerelease: draft.updateIncludePrerelease,
          skippedVersion: settings?.updates?.skippedVersion ?? null
        },
        watchdog: {
          enabled: draft.watchdogEnabled,
          stallThresholdSeconds: watchdogCheck.value ?? 90
        },
        externalIde: {
          preset: draft.idePreset,
          executablePath: draft.ideExecutablePath.trim() || null,
          argsTemplate: parsedIdeArgs
        },
        autoCompact: {
          enabled: draft.compactEnabled,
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
      setDraftField('overridesText', JSON.stringify(overridesRes.overrides, null, 2))
      setOverrideRows(overridesRecordToRows(overridesRes.overrides))
      const wbPathChanged =
        (settings.workbuddyPath ?? '').trim() !== draft.workbuddyPath.trim()
      if (wbPathChanged) {
        const wbSessionIds = new Set(
          useWorkspaceStore
            .getState()
            .sessions.filter((s) => s.engine === 'workbuddy')
            .map((s) => s.id)
        )
        useChatStore.setState((state) => {
          const nextByEngine = { ...state.modelsByEngine }
          delete nextByEngine.workbuddy
          const nextBySession = { ...state.modelsBySession }
          for (const sid of wbSessionIds) {
            delete nextBySession[sid]
          }
          return {
            modelsByEngine: nextByEngine,
            modelsBySession: nextBySession
          }
        })
      }
      const probesToRun: Array<Promise<void>> = []
      if (dirtyAreas.svnChanged) {
        probesToRun.push(
          refreshProbe()
            .then(() => {
              if (wbPathChanged && useWorkspaceStore.getState().probe?.workbuddy?.available) {
                void useChatStore.getState().loadEngineModels('workbuddy', { refresh: true })
              }
            })
            .catch((err) => {
              if (mountedRef.current) {
                setError(err instanceof Error ? err.message : String(err))
              }
            })
        )
      }
      if (dirtyAreas.ideChanged && tabRefreshersRef.current.refreshIdePresets) {
        probesToRun.push(tabRefreshersRef.current.refreshIdePresets())
      }
      if (settingsTab === 'cache' && tabRefreshersRef.current.loadCacheStats) {
        probesToRun.push(tabRefreshersRef.current.loadCacheStats())
      }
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
  }, [
    settings,
    isReadOnlyRemote,
    saving,
    maxTokensCheck,
    contextRatioCheck,
    overrideMode,
    visualRowsValidation,
    jsonTextValidation,
    watchdogCheck,
    draft,
    ttlTmpCheck,
    ttlAcceptedCheck,
    ttlPendingCheck,
    ttlCkptCheck,
    ttlMaxDiskCheck,
    worktreeRootDirCheck,
    maxManagedWorktreesCheck,
    baselineDraft,
    currentDraft,
    updateSettings,
    setDraftField,
    refreshProbe,
    settingsTab,
    setSettingsTab
  ])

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
    setRemoteGatewayDirty,
    setSettingsOpen
  ])

  const handleSelectTab = useCallback(
    async (tab: SettingsTabId): Promise<boolean> => {
      if (tab === settingsTab) return true
      if (navConfirmInFlightRef.current) return false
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
            if (!discard || !mountedRef.current) return false
            setPromptEditorDirty(false)
          } finally {
            navConfirmInFlightRef.current = false
          }
        }
      }
      setSaveMessage(null)
      setError(null)
      setRecordingShortcutId(null)
      setSettingsTab(tab)
      return true
    },
    [settingsTab, promptEditorDirty, isReadOnlyRemote, setSettingsTab]
  )

  const notifyExpandSection = useCallback((sectionId: string) => {
    setExpandSectionSignal((prev) => ({ sectionId, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])

  const consumeExpandSectionSignal = useCallback((sectionId: string) => {
    setExpandSectionSignal((prev) => (prev?.sectionId === sectionId ? null : prev))
  }, [])

  useEffect(() => {
    if (!settingsOpen || !settingsFocusSectionId) return
    const targetSection = settingsFocusSectionId
    clearSettingsFocusSectionId()
    notifyExpandSection(targetSection)
    onScheduleSectionScroll(targetSection)
  }, [
    settingsOpen,
    settingsFocusSectionId,
    clearSettingsFocusSectionId,
    notifyExpandSection,
    onScheduleSectionScroll
  ])

  const requestJumpToSection = useCallback(
    async (tab: SettingsTabId, sectionId: string) => {
      if (tab !== settingsTab) {
        const switched = await handleSelectTab(tab)
        if (!switched) return
      }
      notifyExpandSection(sectionId)
      onScheduleSectionScroll(sectionId)
    },
    [notifyExpandSection, onScheduleSectionScroll, settingsTab, handleSelectTab]
  )

  const handleJumpPendingSession = useCallback(
    async (sessionId: string) => {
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
    },
    [
      hasAnyDirty,
      isReadOnlyRemote,
      restorePersistedAppearancePreview,
      setRemoteGatewayDirty,
      setSettingsOpen,
      selectSession
    ]
  )

  const handleOpenOnboardingWizard = useCallback(async () => {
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
  }, [
    isReadOnlyRemote,
    saving,
    hasAnyDirty,
    restorePersistedAppearancePreview,
    setRemoteGatewayDirty,
    setSettingsOpen,
    setOnboardingOpen
  ])

  const handleOpenCliHistoryImport = useCallback(async () => {
    if (isReadOnlyRemote || saving || navConfirmInFlightRef.current) return
    navConfirmInFlightRef.current = true
    try {
      if (hasAnyDirty) {
        const proceed = await confirmAction({
          title: '存在未保存的设置更改',
          message:
            '当前设置中心存在尚未保存的更改，是否继续打开「导入 CLI 历史」向导？（导入完成后请记得保存设置）',
          confirmLabel: '继续打开导入',
          cancelLabel: '留在设置'
        })
        if (!proceed || !mountedRef.current) return
      }
      setCliHistoryImportOpen(true)
    } finally {
      navConfirmInFlightRef.current = false
    }
  }, [isReadOnlyRemote, saving, hasAnyDirty, setCliHistoryImportOpen])

  const effectiveDraftColorMode = resolveEffectiveColorMode(draft.colorMode, systemPrefersLight)

  const value = useMemo<SettingsDraftContextValue>(
    () => ({
      settings,
      projects,
      selectedProjectId,
      sessions,
      probe,
      settingsOpen,
      settingsTab,
      settingsFocusProjectId,
      clearSettingsFocusProjectId,
      updateSettings,
      updateProject,
      refreshProbe,
      refreshWorkspace,
      caps,
      isReadOnlyRemote,
      hostSessionKey,
      draft,
      currentDraft,
      baselineDraft,
      patchDraft,
      setDraftField,
      updateShortcuts,
      setPromptTemplates,
      systemPrefersLight,
      effectiveDraftColorMode,
      restorePersistedAppearancePreview,
      overrideMode,
      overrideRows,
      visualRowsValidation,
      jsonTextValidation,
      handleToggleOverrideMode,
      handleUpdateOverrideRow,
      handleRemoveOverrideRow,
      handleAddOverrideRow,
      maxTokensCheck,
      contextRatioCheck,
      watchdogCheck,
      ttlTmpCheck,
      ttlAcceptedCheck,
      ttlPendingCheck,
      ttlCkptCheck,
      ttlMaxDiskCheck,
      worktreeRootDirCheck,
      maxManagedWorktreesCheck,
      effectiveProjectDefaultId,
      selectedProjectForDefaults,
      projectDefaultsDraft,
      setProjectDefaultTargetId,
      patchProjectDefaultsDraft,
      isProjectDefaultsDirty,
      remoteGatewayDraft,
      patchRemoteGatewayDraft,
      resetRemoteGatewayDraft,
      isDirty,
      dirtyTabs,
      hasAnyDirty,
      remoteGatewayDirty,
      setRemoteGatewayDirty,
      promptEditorDirty,
      setPromptEditorDirty,
      registerPromptEditorFlush,
      recordingShortcutId,
      setRecordingShortcutId,
      resetRevision,
      saving,
      saveMessage,
      error,
      setError,
      setSaveMessage,
      sectionClass,
      expandSectionSignal,
      notifyExpandSection,
      consumeExpandSectionSignal,
      requestJumpToSection,
      registerTabRefreshers,
      hydrateFromSettings,
      syncSettingsFromCore,
      handleResetChanges,
      handleResetCurrentTabDefaults,
      handleSave,
      handleRequestClose,
      handleSelectTab,
      handleJumpPendingSession,
      handleOpenOnboardingWizard,
      handleOpenCliHistoryImport
    }),
    [
      settings,
      projects,
      selectedProjectId,
      sessions,
      probe,
      settingsOpen,
      settingsTab,
      settingsFocusProjectId,
      clearSettingsFocusProjectId,
      updateSettings,
      updateProject,
      refreshProbe,
      refreshWorkspace,
      caps,
      isReadOnlyRemote,
      hostSessionKey,
      draft,
      currentDraft,
      baselineDraft,
      patchDraft,
      setDraftField,
      updateShortcuts,
      setPromptTemplates,
      systemPrefersLight,
      effectiveDraftColorMode,
      restorePersistedAppearancePreview,
      overrideMode,
      overrideRows,
      visualRowsValidation,
      jsonTextValidation,
      handleToggleOverrideMode,
      handleUpdateOverrideRow,
      handleRemoveOverrideRow,
      handleAddOverrideRow,
      maxTokensCheck,
      contextRatioCheck,
      watchdogCheck,
      ttlTmpCheck,
      ttlAcceptedCheck,
      ttlPendingCheck,
      ttlCkptCheck,
      ttlMaxDiskCheck,
      worktreeRootDirCheck,
      maxManagedWorktreesCheck,
      effectiveProjectDefaultId,
      selectedProjectForDefaults,
      projectDefaultsDraft,
      setProjectDefaultTargetId,
      patchProjectDefaultsDraft,
      isProjectDefaultsDirty,
      remoteGatewayDraft,
      patchRemoteGatewayDraft,
      resetRemoteGatewayDraft,
      isDirty,
      dirtyTabs,
      hasAnyDirty,
      remoteGatewayDirty,
      setRemoteGatewayDirty,
      promptEditorDirty,
      registerPromptEditorFlush,
      recordingShortcutId,
      resetRevision,
      saving,
      saveMessage,
      error,
      sectionClass,
      expandSectionSignal,
      notifyExpandSection,
      consumeExpandSectionSignal,
      requestJumpToSection,
      registerTabRefreshers,
      hydrateFromSettings,
      syncSettingsFromCore,
      handleResetChanges,
      handleResetCurrentTabDefaults,
      handleSave,
      handleRequestClose,
      handleSelectTab,
      handleJumpPendingSession,
      handleOpenOnboardingWizard,
      handleOpenCliHistoryImport
    ]
  )

  return <SettingsDraftContext.Provider value={value}>{children}</SettingsDraftContext.Provider>
}

export function useSettingsDraft(): SettingsDraftContextValue {
  const ctx = useContext(SettingsDraftContext)
  if (!ctx) {
    throw new Error('useSettingsDraft must be used within a SettingsDraftProvider')
  }
  return ctx
}

export function useOptionalSettingsDraft(): SettingsDraftContextValue | null {
  return useContext(SettingsDraftContext)
}
