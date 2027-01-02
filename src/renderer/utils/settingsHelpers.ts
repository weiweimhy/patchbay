import type { EngineId, UnifiedMode } from '@shared/events'
import { sortKeysDeep } from '@shared/runtimeGuards'
import type { RemoteAuditEntry, RemoteGatewayConfig } from '@shared/gateway'
import {
  validateGatewayExtraAllowedOrigins,
  validateGatewayPublicBaseUrl
} from '@shared/gatewayUrl'
import {
  areShortcutSettingsEqual,
  DEFAULT_SHORTCUT_SETTINGS,
  sanitizeShortcutSettings,
  type ShortcutSettings
} from '@shared/shortcuts'
import {
  arePromptTemplatesEqual,
  sanitizePromptTemplates,
  type PromptTemplate
} from '@shared/promptTemplates'
import type {
  AccentThemeId,
  AutoCompactOverride,
  CacheCategoryUsage,
  CacheStats,
  ColorMode,
  DesktopCloseBehavior,
  ExternalIdePresetId,
  PatchbaySettings,
  TerminalShellPreset,
  TtlPolicyConfig,
  UiDensity
} from '@shared/types'
import {
  formatArgsTemplateLines,
  parseArgsTemplateLines,
  PRESET_DEFAULT_ARGS
} from './externalIdeHelpers'
import type { SettingsTabId } from './workspaceStoreFactory'

export const MIN_AUTO_COMPACT_TOKENS = 1_000
export const MAX_AUTO_COMPACT_TOKENS = 10_000_000
export const MIN_AUTO_COMPACT_RATIO_PCT = 10
export const MAX_AUTO_COMPACT_RATIO_PCT = 100
export const MIN_GATEWAY_PORT = 1024
export const MAX_GATEWAY_PORT = 65535
export const MIN_WATCHDOG_STALL_SECONDS = 30
export const MAX_WATCHDOG_STALL_SECONDS = 600
export const MIN_TTL_DAYS = 1
export const MAX_TTL_DAYS = 730
export const MIN_CACHE_MAX_DISK_GB = 0.1
export const MAX_CACHE_MAX_DISK_GB = 50
export const BYTES_PER_GB = 1024 * 1024 * 1024
export const DEFAULT_MAX_MANAGED_WORKTREES = 10
export const MIN_MANAGED_WORKTREES = 1
export const MAX_MANAGED_WORKTREES = 100

export interface SettingsDraftSnapshot {
  defaultEngine: EngineId
  defaultModel: string
  defaultMode: UnifiedMode
  svnPath: string
  workbuddyPath: string
  idePreset: ExternalIdePresetId
  ideExecutablePath: string
  ideArgsText: string
  compactEnabled: boolean
  maxTokens: string
  contextRatio: string
  overridesText: string
  closeBehavior: DesktopCloseBehavior
  trayEnabled: boolean
  launchAtLogin: boolean
  startHiddenToTray: boolean
  notifEnabled: boolean
  notifOnApproval: boolean
  notifOnCompleted: boolean
  notifOnError: boolean
  notifSoundEnabled: boolean
  notifDnd: boolean
  watchdogEnabled: boolean
  watchdogStallSeconds: string
  confirmBeforeDeleteSession: boolean
  colorMode: ColorMode
  accentTheme: AccentThemeId
  uiDensity: UiDensity
  chatFontSize: number
  codeFontSize: number
  sendOnEnter: boolean
  defaultExpandThinking: boolean
  defaultExpandTools: boolean
  autoTagNewSessions: boolean
  diffLineWrap: boolean
  diffCollapseUnchanged: boolean
  terminalShell: TerminalShellPreset
  terminalFontSize: number
  worktreeRootDir: string
  maxManagedWorktreesPerProject: string
  shortcuts: ShortcutSettings
  promptTemplates: PromptTemplate[]
  ttlTmpAndTrashDays: string
  ttlAcceptedBaselinesDays: string
  ttlPendingBaselinesDays: string
  ttlCheckpointsAndHandoffDays: string
  ttlMaxDiskGb: string
  updateAutoCheckEnabled: boolean
  updateIncludePrerelease: boolean
}

export interface DirtySettingsAreas {
  defaultsChanged: boolean
  svnChanged: boolean
  ideChanged: boolean
  contextChanged: boolean
}

export interface GatewayDraftSnapshot {
  portInput: string
  publicBaseUrlInput: string
  extraAllowedOriginsInput?: string
  forceApproval: boolean
  allowTurbo?: boolean
  allowDiscard: boolean
  allowTerminal: boolean
  allowMobileTerminal?: boolean
  allowQuickEdit?: boolean
  allowWorktree?: boolean
  allowIde: boolean
  keepAwakeWhileRunning?: boolean
  notifyOnNewDevice?: boolean
  lanTlsEnabled?: boolean
  lanTlsPortInput?: string
  lanTlsBindHost?: string
  voiceTranscribeEnabled?: boolean
  voiceTranscribeProvider?: 'openai-compatible' | 'gemini'
  voiceTranscribeBaseUrlInput?: string
  voiceTranscribeModelInput?: string
  voiceTranscribeApiKeyInput?: string
}

export const DEFAULT_REMOTE_GATEWAY_UI_CONFIG: RemoteGatewayConfig = {
  enabled: false,
  host: '127.0.0.1',
  port: 39281,
  publicBaseUrl: null,
  extraAllowedOrigins: [],
  allowRemoteDiscard: false,
  forceApprovalForRemote: true,
  allowRemoteTurbo: false,
  allowRemoteTerminal: false,
  allowRemoteMobileTerminal: false,
  allowRemoteQuickEdit: false,
  allowRemoteWorktree: false,
  allowRemoteExternalIde: false,
  maxActiveConnections: 8,
  keepAwakeWhileRunning: false,
  notifyOnNewDevice: true,
  lanTls: {
    enabled: false,
    port: 39282,
    bindHost: ''
  },
  voiceTranscribe: {
    enabled: false,
    provider: 'openai-compatible',
    baseUrl: 'https://api.openai.com',
    model: 'whisper-1',
    apiKey: ''
  }
}

export function formatGatewayExtraAllowedOrigins(origins?: readonly string[] | null): string {
  if (!Array.isArray(origins) || origins.length === 0) return ''
  return origins.join('\n')
}

export function buildGatewayDraftFromConfig(
  cfg?: RemoteGatewayConfig | null
): Required<GatewayDraftSnapshot> {
  const effective = cfg ?? DEFAULT_REMOTE_GATEWAY_UI_CONFIG
  const forceApproval = effective.forceApprovalForRemote !== false
  return {
    portInput: String(effective.port),
    publicBaseUrlInput: effective.publicBaseUrl ?? '',
    extraAllowedOriginsInput: formatGatewayExtraAllowedOrigins(effective.extraAllowedOrigins),
    forceApproval,
    allowTurbo: forceApproval ? false : effective.allowRemoteTurbo === true,
    allowDiscard: effective.allowRemoteDiscard === true,
    allowTerminal: effective.allowRemoteTerminal === true,
    allowMobileTerminal: effective.allowRemoteMobileTerminal === true,
    allowQuickEdit: effective.allowRemoteQuickEdit === true,
    allowWorktree: effective.allowRemoteWorktree === true,
    allowIde: effective.allowRemoteExternalIde === true,
    keepAwakeWhileRunning: effective.keepAwakeWhileRunning === true,
    notifyOnNewDevice: effective.notifyOnNewDevice !== false,
    lanTlsEnabled: effective.lanTls?.enabled === true,
    lanTlsPortInput: String(effective.lanTls?.port ?? 39282),
    lanTlsBindHost: effective.lanTls?.bindHost ?? '',
    voiceTranscribeEnabled: effective.voiceTranscribe?.enabled === true,
    voiceTranscribeProvider:
      effective.voiceTranscribe?.provider === 'gemini' ? 'gemini' : 'openai-compatible',
    voiceTranscribeBaseUrlInput:
      effective.voiceTranscribe?.baseUrl ??
      (effective.voiceTranscribe?.provider === 'gemini'
        ? 'https://generativelanguage.googleapis.com'
        : 'https://api.openai.com'),
    voiceTranscribeModelInput:
      effective.voiceTranscribe?.model ??
      (effective.voiceTranscribe?.provider === 'gemini' ? 'gemini-2.5-flash' : 'whisper-1'),
    voiceTranscribeApiKeyInput: effective.voiceTranscribe?.apiKey ?? ''
  }
}

export interface ContextOverrideRow {
  id: string
  key: string
  enabled: 'inherit' | 'true' | 'false'
  maxTokens: string
  contextRatioPct: string
}

export interface CacheCategoryDisplayMeta {
  category: CacheCategoryUsage['category']
  label: string
  colorVar: string
  formatTtl: (policy: TtlPolicyConfig) => string
}

export interface CacheBarSegment {
  category: CacheCategoryUsage['category']
  label: string
  bytes: number
  fileCount: number
  colorVar: string
  widthPct: number
  shareOfUsedPct: number
}

export interface CacheBarSummary {
  segments: CacheBarSegment[]
  usedPctOfCap: number
  overLimit: boolean
}

export const CACHE_CATEGORY_META: Record<CacheCategoryUsage['category'], CacheCategoryDisplayMeta> = {
  tmp: {
    category: 'tmp',
    label: '临时文件 (tmp)',
    colorVar: 'var(--amber)',
    formatTtl: (policy) => `${policy.tmpAndTrashDays} 天未访问清理`
  },
  trash: {
    category: 'trash',
    label: '软删回收区 (trash)',
    colorVar: 'var(--red)',
    formatTtl: (policy) => `${policy.tmpAndTrashDays} 天未访问清理`
  },
  baselines: {
    category: 'baselines',
    label: 'Diff 基线 (baselines)',
    colorVar: 'var(--accent)',
    formatTtl: (policy) =>
      `已接受 ${policy.acceptedBaselinesDays} 天 / 未决 ${policy.pendingBaselinesDays} 天`
  },
  checkpoints: {
    category: 'checkpoints',
    label: '压缩快照 (checkpoints)',
    colorVar: 'var(--green)',
    formatTtl: (policy) => `${policy.checkpointsAndHandoffDays} 天未访问清理`
  },
  handoff: {
    category: 'handoff',
    label: '跨引擎交接 (handoff)',
    colorVar: 'var(--purple)',
    formatTtl: (policy) => `${policy.checkpointsAndHandoffDays} 天未访问清理`
  },
  other: {
    category: 'other',
    label: '其他元数据',
    colorVar: 'var(--text-2)',
    formatTtl: () => '随会话保留'
  }
}

function formatDiskGbInput(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '2'
  const gb = bytes / BYTES_PER_GB
  const rounded = Math.round(gb * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function buildSettingsDraftFromSettings(settings: PatchbaySettings): SettingsDraftSnapshot {
  const desktop = settings.desktop
  const notif = desktop?.notifications
  const watchdog = settings.watchdog
  const appearance = settings.appearance
  const chatBehavior = settings.chatBehavior
  const workbench = settings.workbench
  const ttl = settings.ttl
  return {
    defaultEngine: settings.defaultEngine,
    defaultModel: settings.defaultModel ?? '',
    defaultMode: settings.defaultMode,
    svnPath: settings.svnPath ?? '',
    workbuddyPath: settings.workbuddyPath ?? '',
    idePreset: settings.externalIde.preset,
    ideExecutablePath: settings.externalIde.executablePath ?? '',
    ideArgsText: formatArgsTemplateLines(settings.externalIde.argsTemplate),
    compactEnabled: settings.autoCompact.enabled,
    maxTokens: settings.autoCompact.maxTokens ? String(settings.autoCompact.maxTokens) : '',
    contextRatio: settings.autoCompact.contextRatio
      ? String(Math.round(settings.autoCompact.contextRatio * 100))
      : '',
    overridesText: JSON.stringify(settings.autoCompact.overrides ?? {}, null, 2),
    closeBehavior: desktop?.closeBehavior ?? 'ask',
    trayEnabled: desktop?.trayEnabled ?? true,
    launchAtLogin: desktop?.launchAtLogin === true,
    startHiddenToTray: (desktop?.trayEnabled ?? true) && desktop?.startHiddenToTray === true,
    notifEnabled: notif?.enabled ?? true,
    notifOnApproval: notif?.onApproval ?? true,
    notifOnCompleted: notif?.onCompleted ?? true,
    notifOnError: notif?.onError ?? true,
    notifSoundEnabled: notif?.soundEnabled ?? false,
    notifDnd: notif?.dnd ?? false,
    watchdogEnabled: watchdog?.enabled ?? true,
    watchdogStallSeconds: String(watchdog?.stallThresholdSeconds ?? 90),
    confirmBeforeDeleteSession: settings.confirmBeforeDeleteSession !== false,
    colorMode: appearance?.colorMode ?? 'dark',
    accentTheme: appearance?.accentTheme ?? 'cobalt',
    uiDensity: appearance?.uiDensity ?? 'comfortable',
    chatFontSize: appearance?.chatFontSize ?? 14,
    codeFontSize: appearance?.codeFontSize ?? 12.5,
    sendOnEnter: chatBehavior?.sendOnEnter !== false,
    defaultExpandThinking: chatBehavior?.defaultExpandThinking === true,
    defaultExpandTools: chatBehavior?.defaultExpandTools === true,
    autoTagNewSessions: chatBehavior?.autoTagNewSessions !== false,
    diffLineWrap: workbench?.diffLineWrap === true,
    diffCollapseUnchanged: workbench?.diffCollapseUnchanged === true,
    terminalShell: workbench?.terminalShell ?? 'auto',
    terminalFontSize: workbench?.terminalFontSize ?? 12.5,
    worktreeRootDir: settings.worktreeRootDir ?? '',
    maxManagedWorktreesPerProject: String(
      settings.maxManagedWorktreesPerProject ?? DEFAULT_MAX_MANAGED_WORKTREES
    ),
    shortcuts: sanitizeShortcutSettings(settings.shortcuts ?? DEFAULT_SHORTCUT_SETTINGS),
    promptTemplates: sanitizePromptTemplates(settings.promptTemplates),
    ttlTmpAndTrashDays: String(ttl.tmpAndTrashDays),
    ttlAcceptedBaselinesDays: String(ttl.acceptedBaselinesDays),
    ttlPendingBaselinesDays: String(ttl.pendingBaselinesDays),
    ttlCheckpointsAndHandoffDays: String(ttl.checkpointsAndHandoffDays),
    ttlMaxDiskGb: formatDiskGbInput(ttl.maxDiskBytes),
    updateAutoCheckEnabled: settings.updates?.autoCheckEnabled !== false,
    updateIncludePrerelease: settings.updates?.includePrerelease === true
  }
}

function canonicalizeJsonString(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return '{}'
  try {
    const parsed = JSON.parse(trimmed)
    return JSON.stringify(sortKeysDeep(parsed))
  } catch {
    return trimmed
  }
}

export function getDirtySettingsAreas(
  baseline: SettingsDraftSnapshot,
  current: SettingsDraftSnapshot
): DirtySettingsAreas {
  const defaultsChanged =
    baseline.defaultEngine !== current.defaultEngine ||
    baseline.defaultModel.trim() !== current.defaultModel.trim() ||
    baseline.defaultMode !== current.defaultMode ||
    baseline.closeBehavior !== current.closeBehavior ||
    baseline.trayEnabled !== current.trayEnabled ||
    baseline.launchAtLogin !== current.launchAtLogin ||
    baseline.startHiddenToTray !== current.startHiddenToTray ||
    baseline.notifEnabled !== current.notifEnabled ||
    baseline.notifOnApproval !== current.notifOnApproval ||
    baseline.notifOnCompleted !== current.notifOnCompleted ||
    baseline.notifOnError !== current.notifOnError ||
    baseline.notifSoundEnabled !== current.notifSoundEnabled ||
    baseline.notifDnd !== current.notifDnd ||
    baseline.watchdogEnabled !== current.watchdogEnabled ||
    baseline.watchdogStallSeconds.trim() !== current.watchdogStallSeconds.trim() ||
    baseline.confirmBeforeDeleteSession !== current.confirmBeforeDeleteSession ||
    baseline.colorMode !== current.colorMode ||
    baseline.accentTheme !== current.accentTheme ||
    baseline.uiDensity !== current.uiDensity ||
    baseline.chatFontSize !== current.chatFontSize ||
    baseline.codeFontSize !== current.codeFontSize ||
    baseline.sendOnEnter !== current.sendOnEnter ||
    baseline.defaultExpandThinking !== current.defaultExpandThinking ||
    baseline.defaultExpandTools !== current.defaultExpandTools ||
    baseline.autoTagNewSessions !== current.autoTagNewSessions ||
    baseline.diffLineWrap !== current.diffLineWrap ||
    baseline.diffCollapseUnchanged !== current.diffCollapseUnchanged ||
    baseline.terminalShell !== current.terminalShell ||
    baseline.terminalFontSize !== current.terminalFontSize ||
    baseline.worktreeRootDir.trim() !== current.worktreeRootDir.trim() ||
    baseline.maxManagedWorktreesPerProject.trim() !== current.maxManagedWorktreesPerProject.trim() ||
    !areShortcutSettingsEqual(baseline.shortcuts, current.shortcuts) ||
    !arePromptTemplatesEqual(baseline.promptTemplates, current.promptTemplates) ||
    baseline.ttlTmpAndTrashDays.trim() !== current.ttlTmpAndTrashDays.trim() ||
    baseline.ttlAcceptedBaselinesDays.trim() !== current.ttlAcceptedBaselinesDays.trim() ||
    baseline.ttlPendingBaselinesDays.trim() !== current.ttlPendingBaselinesDays.trim() ||
    baseline.ttlCheckpointsAndHandoffDays.trim() !== current.ttlCheckpointsAndHandoffDays.trim() ||
    baseline.ttlMaxDiskGb.trim() !== current.ttlMaxDiskGb.trim() ||
    baseline.updateAutoCheckEnabled !== current.updateAutoCheckEnabled ||
    baseline.updateIncludePrerelease !== current.updateIncludePrerelease
  const svnChanged =
    baseline.svnPath.trim() !== current.svnPath.trim() ||
    baseline.workbuddyPath.trim() !== current.workbuddyPath.trim()
  const baseArgs = JSON.stringify(parseArgsTemplateLines(baseline.ideArgsText))
  const curArgs = JSON.stringify(parseArgsTemplateLines(current.ideArgsText))
  const ideChanged =
    baseline.idePreset !== current.idePreset ||
    baseline.ideExecutablePath.trim() !== current.ideExecutablePath.trim() ||
    baseArgs !== curArgs
  const contextChanged =
    baseline.compactEnabled !== current.compactEnabled ||
    baseline.maxTokens.trim() !== current.maxTokens.trim() ||
    baseline.contextRatio.trim() !== current.contextRatio.trim() ||
    canonicalizeJsonString(baseline.overridesText) !== canonicalizeJsonString(current.overridesText)

  return { defaultsChanged, svnChanged, ideChanged, contextChanged }
}

export function getDirtySettingsTabs(
  baseline: SettingsDraftSnapshot,
  current: SettingsDraftSnapshot,
  remoteGatewayDirty = false
): Set<SettingsTabId> {
  const dirty = new Set<SettingsTabId>()

  if (
    baseline.colorMode !== current.colorMode ||
    baseline.accentTheme !== current.accentTheme ||
    baseline.uiDensity !== current.uiDensity ||
    baseline.chatFontSize !== current.chatFontSize ||
    baseline.codeFontSize !== current.codeFontSize ||
    baseline.sendOnEnter !== current.sendOnEnter ||
    baseline.defaultExpandThinking !== current.defaultExpandThinking ||
    baseline.defaultExpandTools !== current.defaultExpandTools ||
    baseline.autoTagNewSessions !== current.autoTagNewSessions ||
    baseline.confirmBeforeDeleteSession !== current.confirmBeforeDeleteSession ||
    baseline.closeBehavior !== current.closeBehavior ||
    baseline.trayEnabled !== current.trayEnabled ||
    baseline.launchAtLogin !== current.launchAtLogin ||
    baseline.startHiddenToTray !== current.startHiddenToTray ||
    baseline.notifEnabled !== current.notifEnabled ||
    baseline.notifOnApproval !== current.notifOnApproval ||
    baseline.notifOnCompleted !== current.notifOnCompleted ||
    baseline.notifOnError !== current.notifOnError ||
    baseline.notifSoundEnabled !== current.notifSoundEnabled ||
    baseline.notifDnd !== current.notifDnd ||
    baseline.updateAutoCheckEnabled !== current.updateAutoCheckEnabled ||
    baseline.updateIncludePrerelease !== current.updateIncludePrerelease
  ) {
    dirty.add('general')
  }

  if (!areShortcutSettingsEqual(baseline.shortcuts, current.shortcuts)) {
    dirty.add('shortcuts')
  }

  if (!arePromptTemplatesEqual(baseline.promptTemplates, current.promptTemplates)) {
    dirty.add('prompts')
  }

  if (
    baseline.defaultEngine !== current.defaultEngine ||
    baseline.defaultModel.trim() !== current.defaultModel.trim() ||
    baseline.defaultMode !== current.defaultMode ||
    baseline.watchdogEnabled !== current.watchdogEnabled ||
    baseline.watchdogStallSeconds.trim() !== current.watchdogStallSeconds.trim()
  ) {
    dirty.add('agent')
  }

  const baseArgs = JSON.stringify(parseArgsTemplateLines(baseline.ideArgsText))
  const curArgs = JSON.stringify(parseArgsTemplateLines(current.ideArgsText))
  if (
    baseline.diffLineWrap !== current.diffLineWrap ||
    baseline.diffCollapseUnchanged !== current.diffCollapseUnchanged ||
    baseline.terminalShell !== current.terminalShell ||
    baseline.terminalFontSize !== current.terminalFontSize ||
    baseline.worktreeRootDir.trim() !== current.worktreeRootDir.trim() ||
    baseline.maxManagedWorktreesPerProject.trim() !== current.maxManagedWorktreesPerProject.trim() ||
    baseline.svnPath.trim() !== current.svnPath.trim() ||
    baseline.workbuddyPath.trim() !== current.workbuddyPath.trim() ||
    baseline.idePreset !== current.idePreset ||
    baseline.ideExecutablePath.trim() !== current.ideExecutablePath.trim() ||
    baseArgs !== curArgs
  ) {
    dirty.add('workbench')
  }

  if (
    baseline.compactEnabled !== current.compactEnabled ||
    baseline.maxTokens.trim() !== current.maxTokens.trim() ||
    baseline.contextRatio.trim() !== current.contextRatio.trim() ||
    canonicalizeJsonString(baseline.overridesText) !== canonicalizeJsonString(current.overridesText)
  ) {
    dirty.add('context')
  }

  if (
    baseline.ttlTmpAndTrashDays.trim() !== current.ttlTmpAndTrashDays.trim() ||
    baseline.ttlAcceptedBaselinesDays.trim() !== current.ttlAcceptedBaselinesDays.trim() ||
    baseline.ttlPendingBaselinesDays.trim() !== current.ttlPendingBaselinesDays.trim() ||
    baseline.ttlCheckpointsAndHandoffDays.trim() !== current.ttlCheckpointsAndHandoffDays.trim() ||
    baseline.ttlMaxDiskGb.trim() !== current.ttlMaxDiskGb.trim()
  ) {
    dirty.add('cache')
  }

  if (remoteGatewayDirty) {
    dirty.add('remote')
  }

  return dirty
}

export function isSettingsDraftDirty(
  baseline: SettingsDraftSnapshot,
  current: SettingsDraftSnapshot
): boolean {
  const areas = getDirtySettingsAreas(baseline, current)
  return areas.defaultsChanged || areas.svnChanged || areas.ideChanged || areas.contextChanged
}

export function canSwitchOverrideMode(
  nextMode: 'visual' | 'json',
  visualResult: { ok: true; overrides: Record<string, AutoCompactOverride> } | { ok: false; error: string },
  jsonResult: { ok: true; overrides: Record<string, AutoCompactOverride> } | { ok: false; error: string }
): { ok: true; overrides: Record<string, AutoCompactOverride> } | { ok: false; error: string } {
  if (nextMode === 'json') {
    if (!visualResult.ok) {
      return {
        ok: false,
        error: `无法切换至高级 JSON 模式：${visualResult.error}（请先修正或删除无效行，以免丢失草稿）`
      }
    }
    return visualResult
  }
  if (!jsonResult.ok) {
    return {
      ok: false,
      error: `无法切回可视化模式：${jsonResult.error}`
    }
  }
  return jsonResult
}

export function validateWatchdogStallSeconds(raw: string): {
  valid: boolean
  value: number | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: `静默告警阈值须为 ${MIN_WATCHDOG_STALL_SECONDS}–${MAX_WATCHDOG_STALL_SECONDS} 之间的整数（秒）。`
    }
  }
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < MIN_WATCHDOG_STALL_SECONDS || num > MAX_WATCHDOG_STALL_SECONDS) {
    return {
      valid: false,
      value: null,
      error: `静默告警阈值须在 ${MIN_WATCHDOG_STALL_SECONDS} 至 ${MAX_WATCHDOG_STALL_SECONDS} 秒之间。`
    }
  }
  return { valid: true, value: num, error: null }
}

export function validateWorktreeRootDirInput(raw: string): {
  valid: boolean
  value: string | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { valid: true, value: null, error: null }
  }
  if (trimmed.includes('\0')) {
    return { valid: false, value: null, error: 'Worktree 根目录路径包含非法空字符。' }
  }
  const isAbsolute =
    /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('/')
  if (!isAbsolute) {
    return {
      valid: false,
      value: null,
      error: '请输入绝对目录路径（例如 D:\\worktrees 或 /tmp/worktrees），或留空使用默认同盘符外部目录。'
    }
  }
  return { valid: true, value: trimmed, error: null }
}

export function validateMaxManagedWorktreesInput(raw: string): {
  valid: boolean
  value: number | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: `单项目托管 Worktree 上限须为 ${MIN_MANAGED_WORKTREES}–${MAX_MANAGED_WORKTREES} 之间的整数。`
    }
  }
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < MIN_MANAGED_WORKTREES || num > MAX_MANAGED_WORKTREES) {
    return {
      valid: false,
      value: null,
      error: `单项目托管 Worktree 上限须在 ${MIN_MANAGED_WORKTREES} 至 ${MAX_MANAGED_WORKTREES} 之间。`
    }
  }
  return { valid: true, value: num, error: null }
}

export function validateAutoCompactMaxTokens(raw: string): {
  valid: boolean
  value: number | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { valid: true, value: null, error: null }
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: `绝对 Token 上限须为 ${MIN_AUTO_COMPACT_TOKENS.toLocaleString()}–${MAX_AUTO_COMPACT_TOKENS.toLocaleString()} 之间的整数（或留空禁用）。`
    }
  }
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < MIN_AUTO_COMPACT_TOKENS || num > MAX_AUTO_COMPACT_TOKENS) {
    return {
      valid: false,
      value: null,
      error: `绝对 Token 上限须在 ${MIN_AUTO_COMPACT_TOKENS.toLocaleString()} 至 ${MAX_AUTO_COMPACT_TOKENS.toLocaleString()} 之间。`
    }
  }
  return { valid: true, value: num, error: null }
}

export function validateAutoCompactRatioPct(raw: string): {
  valid: boolean
  pct: number | null
  valueRatio: number | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { valid: true, pct: null, valueRatio: null, error: null }
  }
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return {
      valid: false,
      pct: null,
      valueRatio: null,
      error: `窗口比例上限须为 ${MIN_AUTO_COMPACT_RATIO_PCT}–${MAX_AUTO_COMPACT_RATIO_PCT} 之间的数字（或留空禁用）。`
    }
  }
  const pct = Number.parseFloat(trimmed)
  if (!Number.isFinite(pct) || pct < MIN_AUTO_COMPACT_RATIO_PCT || pct > MAX_AUTO_COMPACT_RATIO_PCT) {
    return {
      valid: false,
      pct: null,
      valueRatio: null,
      error: `窗口比例上限须在 ${MIN_AUTO_COMPACT_RATIO_PCT}% 至 ${MAX_AUTO_COMPACT_RATIO_PCT}% 之间。`
    }
  }
  return { valid: true, pct, valueRatio: Number((pct / 100).toFixed(4)), error: null }
}

export function formatAutoCompactRulePreview(
  enabled: boolean,
  maxTokens: number | null,
  ratioPct: number | null
): { tone: 'info' | 'warn' | 'muted'; text: string } {
  if (!enabled) {
    return {
      tone: 'muted',
      text: '自动上下文压缩已关闭（仍可在对话输入框手动点击一键压缩）。'
    }
  }
  const clauses: string[] = []
  if (maxTokens !== null) {
    clauses.push(`上下文 ≥ ${maxTokens.toLocaleString()} Tokens`)
  }
  if (ratioPct !== null) {
    clauses.push(`窗口占用 ≥ ${ratioPct}%`)
  }
  if (clauses.length === 0) {
    return {
      tone: 'warn',
      text: '已开启自动压缩，但全局双阈值均留空；仅当命中下方「按引擎/模型覆写」规则时触发。'
    }
  }
  const joiner = clauses.length > 1 ? ' 或 ' : ''
  const suffix = clauses.length > 1 ? '（先到先触发）' : ''
  return {
    tone: 'info',
    text: `Turn 结束安全边界：当 ${clauses.join(joiner)}${suffix} 时，自动生成 Checkpoint 文档并压缩上下文。`
  }
}

let overrideRowSeq = 0
export function createEmptyOverrideRow(): ContextOverrideRow {
  return {
    id: `ovr-${Date.now()}-${++overrideRowSeq}`,
    key: '',
    enabled: 'inherit',
    maxTokens: '',
    contextRatioPct: ''
  }
}

export function overridesRecordToRows(
  overrides: Readonly<Record<string, AutoCompactOverride>>
): ContextOverrideRow[] {
  return Object.entries(overrides).map(([key, cfg], idx) => ({
    id: `ovr-init-${idx}-${key}`,
    key,
    enabled: cfg.enabled === true ? 'true' : cfg.enabled === false ? 'false' : 'inherit',
    maxTokens: typeof cfg.maxTokens === 'number' && Number.isFinite(cfg.maxTokens) ? String(cfg.maxTokens) : '',
    contextRatioPct:
      typeof cfg.contextRatio === 'number' && Number.isFinite(cfg.contextRatio)
        ? String(Math.round(cfg.contextRatio * 100))
        : ''
  }))
}

export function rowsToOverridesRecord(
  rows: readonly ContextOverrideRow[]
): { ok: true; overrides: Record<string, AutoCompactOverride> } | { ok: false; error: string } {
  const result: Record<string, AutoCompactOverride> = {}
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const key = row.key.trim()
    if (!key) {
      return { ok: false, error: `第 ${i + 1} 条覆写规则缺少引擎或模型标识（如 codex / agy / 模型名）。` }
    }
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      return { ok: false, error: `存在重复的覆写目标「${key}」。` }
    }
    const maxCheck = validateAutoCompactMaxTokens(row.maxTokens)
    if (!maxCheck.valid) {
      return { ok: false, error: `覆写「${key}」：${maxCheck.error}` }
    }
    const ratioCheck = validateAutoCompactRatioPct(row.contextRatioPct)
    if (!ratioCheck.valid) {
      return { ok: false, error: `覆写「${key}」：${ratioCheck.error}` }
    }
    const entry: AutoCompactOverride = {}
    if (row.enabled === 'true') entry.enabled = true
    if (row.enabled === 'false') entry.enabled = false
    if (maxCheck.value !== null) entry.maxTokens = maxCheck.value
    if (ratioCheck.valueRatio !== null) entry.contextRatio = ratioCheck.valueRatio
    result[key] = entry
  }
  return { ok: true, overrides: result }
}

export function parseOverridesJsonText(
  raw: string
): { ok: true; overrides: Record<string, AutoCompactOverride> } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: true, overrides: {} }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: '按引擎/模型覆写配置 JSON 格式不正确。' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '覆写配置必须为 JSON 对象（例如 {"codex": {"contextRatio": 0.75}}）。' }
  }
  const overrides: Record<string, AutoCompactOverride> = {}
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    const cleanKey = key.trim()
    if (!cleanKey) {
      return { ok: false, error: '覆写对象中不允许空键名。' }
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      return { ok: false, error: `覆写「${cleanKey}」的值必须为 JSON 对象。` }
    }
    const obj = val as Record<string, unknown>
    const item: AutoCompactOverride = {}
    if (obj.enabled !== undefined) {
      if (typeof obj.enabled !== 'boolean') {
        return { ok: false, error: `覆写「${cleanKey}」的 enabled 须为布尔值。` }
      }
      item.enabled = obj.enabled
    }
    if (obj.maxTokens !== undefined && obj.maxTokens !== null) {
      if (
        typeof obj.maxTokens !== 'number' ||
        !Number.isInteger(obj.maxTokens) ||
        obj.maxTokens < MIN_AUTO_COMPACT_TOKENS ||
        obj.maxTokens > MAX_AUTO_COMPACT_TOKENS
      ) {
        return {
          ok: false,
          error: `覆写「${cleanKey}」的 maxTokens 须为 ${MIN_AUTO_COMPACT_TOKENS.toLocaleString()}–${MAX_AUTO_COMPACT_TOKENS.toLocaleString()} 之间的整数或 null。`
        }
      }
      item.maxTokens = obj.maxTokens
    } else if (obj.maxTokens === null) {
      item.maxTokens = null
    }
    if (obj.contextRatio !== undefined && obj.contextRatio !== null) {
      if (
        typeof obj.contextRatio !== 'number' ||
        !Number.isFinite(obj.contextRatio) ||
        obj.contextRatio < 0.1 ||
        obj.contextRatio > 1
      ) {
        return {
          ok: false,
          error: `覆写「${cleanKey}」的 contextRatio 须为 0.1–1.0 之间的小数或 null。`
        }
      }
      item.contextRatio = obj.contextRatio
    } else if (obj.contextRatio === null) {
      item.contextRatio = null
    }
    overrides[cleanKey] = item
  }
  return { ok: true, overrides }
}

/**
 * Computes multi-segment capacity bar percentages safely clamped within [0, 100].
 * When totalBytes exceeds maxDiskBytes, segments normalize to totalBytes so the bar never overflows.
 */
export function computeCacheBarSegments(stats: CacheStats): CacheBarSummary {
  const safeTotal = Math.max(0, stats.totalBytes)
  const safeCap = Math.max(1, stats.maxDiskBytes)
  const overLimit = safeTotal > safeCap
  const denom = overLimit ? safeTotal : safeCap
  const usedPctOfCap = Math.min(100, Number(((safeTotal / safeCap) * 100).toFixed(2)))

  const segments: CacheBarSegment[] = stats.categories.map((cat) => {
    const meta = CACHE_CATEGORY_META[cat.category] ?? CACHE_CATEGORY_META.other
    const safeBytes = Math.max(0, cat.bytes)
    const widthPct = safeBytes > 0 ? Math.min(100, (safeBytes / denom) * 100) : 0
    const shareOfUsedPct = safeTotal > 0 ? Math.min(100, (safeBytes / safeTotal) * 100) : 0
    return {
      category: cat.category,
      label: meta.label,
      bytes: safeBytes,
      fileCount: cat.fileCount,
      colorVar: meta.colorVar,
      widthPct,
      shareOfUsedPct
    }
  })

  // Guarantee cumulative segment widths never exceed 100% due to rounding
  const sumWidth = segments.reduce((acc, s) => acc + s.widthPct, 0)
  if (sumWidth > 100) {
    const scale = 100 / sumWidth
    for (const seg of segments) {
      seg.widthPct = seg.widthPct * scale
    }
  }

  return {
    segments,
    usedPctOfCap,
    overLimit
  }
}

export function validateGatewayPortInput(raw: string): {
  valid: boolean
  port: number | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return {
      valid: false,
      port: null,
      error: `请输入回环监听端口（${MIN_GATEWAY_PORT}–${MAX_GATEWAY_PORT}）。`
    }
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      port: null,
      error: `端口须为 ${MIN_GATEWAY_PORT}–${MAX_GATEWAY_PORT} 之间的整数。`
    }
  }
  const port = Number.parseInt(trimmed, 10)
  if (!Number.isInteger(port) || port < MIN_GATEWAY_PORT || port > MAX_GATEWAY_PORT) {
    return {
      valid: false,
      port: null,
      error: `端口超出合法范围，请填写 ${MIN_GATEWAY_PORT}–${MAX_GATEWAY_PORT} 之间的整数。`
    }
  }
  return { valid: true, port, error: null }
}

export function validateGatewayPublicUrlInput(raw: string): {
  valid: boolean
  normalized: string | null
  error: string | null
} {
  return validateGatewayPublicBaseUrl(raw)
}

export function validateGatewayExtraAllowedOriginsInput(raw: string): {
  valid: boolean
  normalized: string[]
  error: string | null
} {
  return validateGatewayExtraAllowedOrigins(raw)
}

export type AuditLogFilter = 'all' | 'allow' | 'deny'

export function filterAuditLogs(
  logs: readonly RemoteAuditEntry[],
  filter: AuditLogFilter
): RemoteAuditEntry[] {
  if (filter === 'allow') return logs.filter((entry) => entry.allowed)
  if (filter === 'deny') return logs.filter((entry) => !entry.allowed)
  return [...logs]
}

export function countGatewayDraftChanges(
  baseline: RemoteGatewayConfig,
  draft: GatewayDraftSnapshot
): number {
  let changes = 0
  if (draft.portInput.trim() !== String(baseline.port)) changes += 1
  const baseUrl = (baseline.publicBaseUrl ?? '').trim().replace(/\/+$/, '')
  const curUrl = draft.publicBaseUrlInput.trim().replace(/\/+$/, '')
  if (baseUrl !== curUrl) changes += 1
  if (draft.extraAllowedOriginsInput !== undefined) {
    const baseOrigins = baseline.extraAllowedOrigins ?? []
    const parsedDraft = validateGatewayExtraAllowedOrigins(draft.extraAllowedOriginsInput)
    if (!parsedDraft.valid) {
      changes += 1
    } else if (
      parsedDraft.normalized.length !== baseOrigins.length ||
      parsedDraft.normalized.some((item, idx) => item !== baseOrigins[idx])
    ) {
      changes += 1
    }
  }
  if (draft.forceApproval !== baseline.forceApprovalForRemote) changes += 1
  const baseTurbo = baseline.forceApprovalForRemote ? false : baseline.allowRemoteTurbo === true
  if (draft.allowTurbo !== undefined && draft.allowTurbo !== baseTurbo) changes += 1
  if (draft.allowDiscard !== baseline.allowRemoteDiscard) changes += 1
  if (draft.allowTerminal !== baseline.allowRemoteTerminal) changes += 1
  if (
    draft.allowMobileTerminal !== undefined &&
    draft.allowMobileTerminal !== (baseline.allowRemoteMobileTerminal === true)
  ) {
    changes += 1
  }
  if (
    draft.allowQuickEdit !== undefined &&
    draft.allowQuickEdit !== (baseline.allowRemoteQuickEdit === true)
  ) {
    changes += 1
  }
  if (
    draft.allowWorktree !== undefined &&
    draft.allowWorktree !== (baseline.allowRemoteWorktree === true)
  ) {
    changes += 1
  }
  if (draft.allowIde !== baseline.allowRemoteExternalIde) changes += 1
  if (
    draft.keepAwakeWhileRunning !== undefined &&
    draft.keepAwakeWhileRunning !== (baseline.keepAwakeWhileRunning === true)
  ) {
    changes += 1
  }
  if (
    draft.notifyOnNewDevice !== undefined &&
    draft.notifyOnNewDevice !== (baseline.notifyOnNewDevice !== false)
  ) {
    changes += 1
  }
  if (
    draft.lanTlsEnabled !== undefined &&
    draft.lanTlsEnabled !== (baseline.lanTls?.enabled === true)
  ) {
    changes += 1
  }
  if (
    draft.lanTlsPortInput !== undefined &&
    draft.lanTlsPortInput.trim() !== String(baseline.lanTls?.port ?? 39282)
  ) {
    changes += 1
  }
  if (
    draft.lanTlsBindHost !== undefined &&
    draft.lanTlsBindHost.trim() !== (baseline.lanTls?.bindHost ?? '').trim()
  ) {
    changes += 1
  }
  const baseVoice = baseline.voiceTranscribe
  if (
    draft.voiceTranscribeEnabled !== undefined &&
    draft.voiceTranscribeEnabled !== (baseVoice?.enabled === true)
  ) {
    changes += 1
  }
  const baseVoiceProvider = baseVoice?.provider === 'gemini' ? 'gemini' : 'openai-compatible'
  if (
    draft.voiceTranscribeProvider !== undefined &&
    draft.voiceTranscribeProvider !== baseVoiceProvider
  ) {
    changes += 1
  }
  const baseVoiceUrl =
    baseVoice?.baseUrl ??
    (baseVoiceProvider === 'gemini'
      ? 'https://generativelanguage.googleapis.com'
      : 'https://api.openai.com')
  if (
    draft.voiceTranscribeBaseUrlInput !== undefined &&
    draft.voiceTranscribeBaseUrlInput.trim() !== baseVoiceUrl.trim()
  ) {
    changes += 1
  }
  const baseVoiceModel =
    baseVoice?.model ?? (baseVoiceProvider === 'gemini' ? 'gemini-2.5-flash' : 'whisper-1')
  if (
    draft.voiceTranscribeModelInput !== undefined &&
    draft.voiceTranscribeModelInput.trim() !== baseVoiceModel.trim()
  ) {
    changes += 1
  }
  if (
    draft.voiceTranscribeApiKeyInput !== undefined &&
    draft.voiceTranscribeApiKeyInput.trim() !== (baseVoice?.apiKey ?? '').trim()
  ) {
    changes += 1
  }
  return changes
}

export function isGatewayDraftDirty(
  baseline: RemoteGatewayConfig,
  draft: GatewayDraftSnapshot
): boolean {
  return countGatewayDraftChanges(baseline, draft) > 0
}

export function isLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

const VOICE_TRANSCRIBE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/
const VOICE_TRANSCRIBE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export interface GatewayVoiceTranscribeValidationResult {
  valid: boolean
  isLoopback: boolean
  baseUrlError: string | null
  modelError: string | null
  apiKeyError: string | null
  error: string | null
}

export function validateGatewayVoiceTranscribeInput(
  draft: Pick<
    GatewayDraftSnapshot,
    | 'voiceTranscribeEnabled'
    | 'voiceTranscribeProvider'
    | 'voiceTranscribeBaseUrlInput'
    | 'voiceTranscribeModelInput'
    | 'voiceTranscribeApiKeyInput'
  >
): GatewayVoiceTranscribeValidationResult {
  if (draft.voiceTranscribeEnabled !== true) {
    return {
      valid: true,
      isLoopback: false,
      baseUrlError: null,
      modelError: null,
      apiKeyError: null,
      error: null
    }
  }
  const provider = draft.voiceTranscribeProvider === 'gemini' ? 'gemini' : 'openai-compatible'
  const rawUrl = (draft.voiceTranscribeBaseUrlInput ?? '').trim()
  let baseUrlError: string | null = null
  let isLoopback = false

  if (!rawUrl) {
    baseUrlError = '请输入语音转写服务地址'
  } else if (rawUrl.length > 512 || /\s/.test(rawUrl) || VOICE_TRANSCRIBE_CONTROL_CHAR_RE.test(rawUrl)) {
    baseUrlError = '语音转写服务地址格式无效'
  } else if (rawUrl.includes('?') || rawUrl.includes('#')) {
    baseUrlError = '语音转写服务地址不能包含查询参数或片段标识'
  } else {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.username || parsed.password) {
        baseUrlError = '语音转写服务地址不能内嵌账号密码'
      } else {
        const host = parsed.hostname.toLowerCase()
        isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
        if (provider === 'gemini') {
          if (parsed.protocol !== 'https:') {
            baseUrlError = 'Gemini 服务地址必须使用 https://'
          }
        } else if (!(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback))) {
          baseUrlError = '非本机地址必须使用 https://（仅本机 127.0.0.1 / localhost 允许 http://）'
        }
      }
    } catch {
      baseUrlError = '语音转写服务地址格式无效'
    }
  }

  const rawModel = (draft.voiceTranscribeModelInput ?? '').trim()
  const modelCandidate =
    provider === 'gemini' && rawModel.startsWith('models/')
      ? rawModel.slice('models/'.length)
      : rawModel
  let modelError: string | null = null
  if (!rawModel) {
    modelError = '请输入语音转写模型名称'
  } else if (
    rawModel.length > 128 ||
    !modelCandidate ||
    modelCandidate.includes('..') ||
    !VOICE_TRANSCRIBE_MODEL_RE.test(modelCandidate)
  ) {
    modelError = '模型名称仅支持字母、数字及 . _ / -，且不能包含 ..'
  }

  const rawApiKey = (draft.voiceTranscribeApiKeyInput ?? '').trim()
  let apiKeyError: string | null = null
  if (VOICE_TRANSCRIBE_CONTROL_CHAR_RE.test(rawApiKey)) {
    apiKeyError = 'API Key 不能包含控制字符或换行'
  } else if (!(provider === 'openai-compatible' && isLoopback) && rawApiKey.length === 0) {
    apiKeyError = '非本机服务必须填写 API Key（仅存本机，永不下发给手机）'
  }

  const error = baseUrlError ?? modelError ?? apiKeyError
  return {
    valid: error === null,
    isLoopback,
    baseUrlError,
    modelError,
    apiKeyError,
    error
  }
}

export function isGatewayVoiceTranscribeReady(
  cfg?: RemoteGatewayConfig['voiceTranscribe'] | null
): boolean {
  if (!cfg || cfg.enabled !== true) return false
  return validateGatewayVoiceTranscribeInput({
    voiceTranscribeEnabled: true,
    voiceTranscribeProvider: cfg.provider,
    voiceTranscribeBaseUrlInput: cfg.baseUrl,
    voiceTranscribeModelInput: cfg.model,
    voiceTranscribeApiKeyInput: cfg.apiKey ?? ''
  }).valid
}

export function rewriteTunnelCommandPort(
  command: string,
  fromPort: number,
  toPort: number
): string {
  if (
    !command ||
    !Number.isInteger(fromPort) ||
    !Number.isInteger(toPort) ||
    fromPort === toPort ||
    toPort < MIN_GATEWAY_PORT ||
    toPort > MAX_GATEWAY_PORT
  ) {
    return command
  }
  const fromStr = String(fromPort)
  return command
    .replace(new RegExp(`(127\\.0\\.0\\.1|localhost):${fromStr}(?=\\b|\\/|$)`, 'g'), `$1:${toPort}`)
    .replace(new RegExp(`(--local-port\\s+)${fromStr}(?=\\b|$)`, 'g'), `$1${toPort}`)
}

export function validateTtlDaysInput(
  raw: string,
  label: string,
  min = MIN_TTL_DAYS,
  max = MAX_TTL_DAYS
): { valid: boolean; value: number | null; error: string | null } {
  const trimmed = raw.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: `${label}须为 ${min}–${max} 之间的整数（天）。`
    }
  }
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return {
      valid: false,
      value: null,
      error: `${label}须在 ${min} 至 ${max} 天之间。`
    }
  }
  return { valid: true, value: num, error: null }
}

export function validateCacheMaxDiskGbInput(raw: string): {
  valid: boolean
  gb: number | null
  bytes: number | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return {
      valid: false,
      gb: null,
      bytes: null,
      error: `磁盘上限须为 ${MIN_CACHE_MAX_DISK_GB}–${MAX_CACHE_MAX_DISK_GB} 之间的数字（GB）。`
    }
  }
  const gb = Number.parseFloat(trimmed)
  if (!Number.isFinite(gb) || gb < MIN_CACHE_MAX_DISK_GB || gb > MAX_CACHE_MAX_DISK_GB) {
    return {
      valid: false,
      gb: null,
      bytes: null,
      error: `磁盘上限须在 ${MIN_CACHE_MAX_DISK_GB} GB 至 ${MAX_CACHE_MAX_DISK_GB} GB 之间。`
    }
  }
  return {
    valid: true,
    gb,
    bytes: Math.round(gb * BYTES_PER_GB),
    error: null
  }
}

export function resolveEffectiveColorMode(
  colorMode: ColorMode | undefined,
  systemPrefersLight?: boolean
): 'dark' | 'light' {
  if (colorMode === 'light') return 'light'
  if (colorMode === 'system') {
    if (typeof systemPrefersLight === 'boolean') {
      return systemPrefersLight ? 'light' : 'dark'
    }
    const win = (
      globalThis as unknown as {
        window?: { matchMedia?: (query: string) => { matches: boolean } }
      }
    ).window
    if (win && typeof win.matchMedia === 'function') {
      return win.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    }
    return 'dark'
  }
  return 'dark'
}

export function toggleEffectiveColorMode(
  colorMode: ColorMode | undefined,
  systemPrefersLight?: boolean
): 'dark' | 'light' {
  return resolveEffectiveColorMode(colorMode, systemPrefersLight) === 'light' ? 'dark' : 'light'
}

export interface AccentThemeOption {
  id: AccentThemeId
  label: string
  swatch: string
  description: string
}

export const ACCENT_THEME_OPTIONS: ReadonlyArray<AccentThemeOption> = [
  { id: 'cobalt', label: '钴蓝', swatch: '#4f8cff', description: 'Obsidian 默认' },
  { id: 'emerald', label: '翡翠', swatch: '#34d399', description: '低疲劳护眼' },
  { id: 'violet', label: '紫罗兰', swatch: '#a78bfa', description: '沉浸聚焦' },
  { id: 'amber', label: '琥珀', swatch: '#f59e0b', description: '高辨识暖色' }
]

export interface TerminalShellOption {
  id: TerminalShellPreset
  label: string
  hint: string
}

export const TERMINAL_SHELL_OPTIONS: ReadonlyArray<TerminalShellOption> = [
  { id: 'auto', label: '自动默认（Windows PowerShell / 系统 Shell）', hint: '推荐 · 自动注入 UTF-8 环境' },
  { id: 'powershell', label: 'Windows PowerShell (powershell.exe)', hint: '系统内置 PowerShell 5.1' },
  { id: 'pwsh', label: 'PowerShell 7 (pwsh.exe)', hint: '未安装时自动回退 Windows PowerShell' },
  { id: 'cmd', label: '命令提示符 (cmd.exe)', hint: '自动切换代码页至 UTF-8 (chcp 65001)' },
  { id: 'git-bash', label: 'Git Bash (bash.exe)', hint: '自动探测 Git for Windows 安装路径' }
]

export interface SettingsSearchEntry {
  id: string
  tab: SettingsTabId
  tabLabel: string
  sectionId: string
  title: string
  description: string
  keywords: readonly string[]
}

export const SETTINGS_SEARCH_CATALOG: ReadonlyArray<SettingsSearchEntry> = [
  {
    id: 'appearance',
    tab: 'general',
    tabLabel: '常规与外观',
    sectionId: 'section-appearance',
    title: '外观、主题色与排版',
    description: '深色/浅色/跟随系统外观模式、强调主题色、界面紧凑度、对话字号与代码/Diff 字号',
    keywords: ['theme', 'light', 'dark', 'system', 'color', 'accent', 'density', 'font', 'size', '外观', '亮色', '浅色', '深色', '跟随系统', '主题', '强调色', '紧凑', '字体', '字号', '缩放', '排版']
  },
  {
    id: 'chat-interaction',
    tab: 'general',
    tabLabel: '常规与外观',
    sectionId: 'section-chat-behavior',
    title: '对话与输入交互',
    description: 'Enter / Ctrl+Enter 发送快捷键、思考与工具默认展开、删会话确认',
    keywords: ['enter', 'ctrl+enter', 'send', 'thinking', 'tools', 'fold', 'confirm', '发送', '快捷键', '思考', '工具', '展开', '折叠', '删除', '确认']
  },
  {
    id: 'desktop-guard',
    tab: 'general',
    tabLabel: '常规与外观',
    sectionId: 'section-desktop-guard',
    title: '关闭行为、系统托盘与桌面通知',
    description: '关闭主窗口策略、托盘驻留、免打扰 DND、审批/完成/报错通知与提示音',
    keywords: ['close', 'tray', 'notification', 'dnd', 'sound', '关闭', '托盘', '通知', '免打扰', '提示音', '声音']
  },
  {
    id: 'app-updates',
    tab: 'general',
    tabLabel: '常规与外观',
    sectionId: 'section-app-updates',
    title: '版本与更新（GitHub Releases）',
    description: '检查 Patchbay 最新开源发行版、预览 Release Notes、跳过版本与预发布渠道开关',
    keywords: ['update', 'version', 'release', 'github', 'prerelease', 'upgrade', '更新', '版本', '检查更新', '发行版', '预发布', '跳过']
  },
  {
    id: 'shortcuts',
    tab: 'shortcuts',
    tabLabel: '快捷键',
    sectionId: 'section-shortcuts',
    title: '全局五层快捷键配置与速查',
    description: '自定义全局布局、右栏面板、Diff / 终端 / VCS 通用子标签、Diff 审阅与终端类原生快捷键',
    keywords: [
      'shortcut',
      'hotkey',
      'keymap',
      'keyboard',
      'ctrl',
      'alt',
      'tab',
      'diff',
      'terminal',
      'f7',
      'sidebar',
      'panel',
      '快捷键',
      '键位',
      '热键',
      '标签',
      '切标签',
      '终端',
      '右侧栏',
      '左侧栏',
      '面板',
      '自定义'
    ]
  },
  {
    id: 'prompt-templates',
    tab: 'prompts',
    tabLabel: '快捷提示词',
    sectionId: 'section-prompt-templates',
    title: '全局快捷提示词模板（/短词自动填入）',
    description: '配置常用提示词短词（如 /rvd、/push）与说明，在输入框输入 /短词 一键展开填入完整提示词，支持 JSON 导入导出',
    keywords: [
      'prompt',
      'template',
      'snippet',
      'slash',
      'quick',
      'command',
      'macro',
      'import',
      'export',
      'json',
      '提示词',
      '模板',
      '快捷',
      '短词',
      '短语',
      '斜杠',
      '自动填入',
      '常用',
      '导入',
      '导出'
    ]
  },
  {
    id: 'agent-defaults',
    tab: 'agent',
    tabLabel: 'Agent 与安全',
    sectionId: 'section-agent-defaults',
    title: '新建会话全局默认（引擎 · 模型 · 权限模式）',
    description: '默认 AGY / Codex / WorkBuddy 引擎、默认模型 ID 与权限安全档位',
    keywords: ['agent', 'engine', 'model', 'mode', 'agy', 'codex', 'workbuddy', 'codebuddy', 'turbo', 'read-only', '引擎', '模型', '权限', '默认', '只读', '自动']
  },
  {
    id: 'project-defaults',
    tab: 'agent',
    tabLabel: 'Agent 与安全',
    sectionId: 'section-project-defaults',
    title: '项目默认会话配置',
    description: '按项目覆盖一键新建会话的默认引擎、模型与权限模式',
    keywords: ['project', 'override', '项目', '默认', '覆盖', '引擎', '模型']
  },
  {
    id: 'watchdog',
    tab: 'agent',
    tabLabel: 'Agent 与安全',
    sectionId: 'section-watchdog',
    title: 'Thinking 假死看门狗',
    description: '流式心跳超时检测与静默告警阈值（30–600 秒）',
    keywords: ['watchdog', 'stall', 'hang', 'timeout', '看门狗', '假死', '超时', '心跳', '卡死']
  },
  {
    id: 'approval-rules',
    tab: 'agent',
    tabLabel: 'Agent 与安全',
    sectionId: 'section-approval-rules',
    title: '审批白名单规则',
    description: '项目级命令/文件自动放行白名单与不可绕过高危硬拦截',
    keywords: ['approval', 'whitelist', 'allowlist', 'security', 'guard', '审批', '白名单', '安全', '拦截', '放行', '规则']
  },
  {
    id: 'diff-review',
    tab: 'workbench',
    tabLabel: '审阅与终端',
    sectionId: 'section-diff-review',
    title: 'Diff 与代码审阅偏好',
    description: '默认自动换行与折叠未改动行，与右栏工具条实时双向同步',
    keywords: ['diff', 'wrap', 'collapse', 'unchanged', 'review', 'codemirror', '换行', '折叠', '审阅', '代码']
  },
  {
    id: 'terminal-prefs',
    tab: 'workbench',
    tabLabel: '审阅与终端',
    sectionId: 'section-terminal-prefs',
    title: '集成终端偏好',
    description: '默认 Shell（PowerShell / pwsh / CMD / Git Bash）与终端字号',
    keywords: ['terminal', 'shell', 'powershell', 'pwsh', 'cmd', 'bash', 'pty', '终端', '字号']
  },
  {
    id: 'git-worktree',
    tab: 'workbench',
    tabLabel: '审阅与终端',
    sectionId: 'section-git-worktree',
    title: 'Git Worktree 托管偏好',
    description: '自定义默认 Worktree 根目录（解决长路径或统一收纳）与单项目托管数量上限',
    keywords: ['worktree', 'git', 'branch', 'fork', 'root', 'limit', 'max', '工作树', '分支', '根目录', '上限']
  },
  {
    id: 'external-ide',
    tab: 'workbench',
    tabLabel: '审阅与终端',
    sectionId: 'section-external-ide',
    title: '外部 IDE 一键精准定位',
    description: 'VS Code / Cursor / Antigravity IDE / Rider / 自定义可执行文件与参数模板',
    keywords: ['ide', 'vscode', 'cursor', 'antigravity', 'rider', 'editor', 'goto', '外部', '编辑器', '定位']
  },
  {
    id: 'cli-env',
    tab: 'workbench',
    tabLabel: '审阅与终端',
    sectionId: 'section-cli-env',
    title: '本地 CLI 健康探针与 SVN 路径',
    description: '检测 agy / codex / workbuddy / git / svn 环境、首启向导、导入 CLI 历史与手动指定 CLI 路径',
    keywords: ['cli', 'probe', 'git', 'svn', 'history', 'import', 'onboarding', '探针', '环境', '历史', '导入', '向导']
  },
  {
    id: 'engine-auth',
    tab: 'workbench',
    tabLabel: '审阅与终端',
    sectionId: 'section-engine-auth',
    title: '引擎官方登录与热重载',
    description: '通过官方协议登录/登出 Antigravity、Codex 与 WorkBuddy（区分国内版/海外版/企业专有域），外部切号后一键热重载空闲进程并刷新配额与模型',
    keywords: ['login', 'logout', 'auth', 'account', 'oauth', 'device', 'reload', 'quota', 'cockpit', 'agy', 'codex', 'workbuddy', 'codebuddy', 'internal', 'external', '登录', '登出', '认证', '账号', '授权', '设备码', '切号', '热重载', '重载', '配额', '国内版', '海外版', '国际版', '企业专有域']
  },
  {
    id: 'doctor',
    tab: 'workbench',
    tabLabel: '审阅与终端',
    sectionId: 'section-doctor',
    title: 'Patchbay Doctor 一键环境与配置自检',
    description: '零凭证检查 settings.json 异常、CLI 版本与升级命令、SQLite 完整性及私有数据目录磁盘余量',
    keywords: ['doctor', 'diagnostic', 'health', 'sqlite', 'quick_check', 'disk', 'settings', '诊断', '自检', '健康', '体检', '磁盘']
  },
  {
    id: 'context-compact',
    tab: 'context',
    tabLabel: '上下文与压缩',
    sectionId: 'section-context-compact',
    title: '全局上下文压缩策略',
    description: '双阈值自动压缩（Token 上限 / 窗口占比）与按引擎/模型覆写规则',
    keywords: ['context', 'compact', 'token', 'checkpoint', 'override', '上下文', '压缩', '阈值', '覆写']
  },
  {
    id: 'usage-quota',
    tab: 'usage',
    tabLabel: '全局用量与配额',
    sectionId: 'section-usage',
    title: '全局用量与配额账本',
    description: '跨项目 Token 消耗趋势、会话明细、速率配额与 CSV/JSON 导出',
    keywords: ['usage', 'quota', 'token', 'cost', 'analytics', 'csv', '用量', '配额', '账本', '统计', '导出']
  },
  {
    id: 'cache-ttl',
    tab: 'cache',
    tabLabel: '缓存与备份',
    sectionId: 'section-cache-ttl',
    title: '私有缓存占用与分级 TTL 策略',
    description: '可视化容量占用、可调保留天数/磁盘上限与一键清理（永不删账本）',
    keywords: ['cache', 'ttl', 'cleanup', 'disk', 'trash', 'baseline', '缓存', '清理', '磁盘', '回收', '基线']
  },
  {
    id: 'data-backup',
    tab: 'cache',
    tabLabel: '缓存与备份',
    sectionId: 'section-data-backup',
    title: '数据备份与安全还原',
    description: 'SQLite 完整性自检、自动轮转备份、脱敏归档导出与一键恢复',
    keywords: ['backup', 'restore', 'sqlite', 'export', '备份', '恢复', '还原', '数据库', '归档']
  },
  {
    id: 'remote-gateway',
    tab: 'remote',
    tabLabel: '远程访问',
    sectionId: 'section-remote',
    title: '本地安全网关与零信任隧道',
    description: '回环网关端口、防休眠守护、新设备安全告警、设备配对码与吊销、远端安全护栏与审计日志',
    keywords: ['remote', 'gateway', 'tunnel', 'mobile', 'pwa', 'pair', 'audit', 'awake', 'sleep', 'security', 'alert', 'turbo', 'quick edit', 'worktree', 'terminal', 'pty', '远程', '网关', '隧道', '手机', '配对', '审计', '防休眠', '休眠', '安全告警', '完全权限', '轻编辑', '工作树', '终端']
  }
]

export function searchSettingsCatalog(rawQuery: string): SettingsSearchEntry[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (tokens.length === 0) return []
  return SETTINGS_SEARCH_CATALOG.filter((entry) => {
    const haystack = `${entry.title} ${entry.description} ${entry.tabLabel} ${entry.keywords.join(' ')}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

export interface SettingsFindShortcutEventLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  keyCode?: number
  defaultPrevented?: boolean
}

/**
 * Decides whether a keydown inside an open SettingsModal should focus and select
 * the top settings search input (`Ctrl+F` / `Cmd+F`).
 */
export function shouldFocusSettingsSearchShortcut(
  event: SettingsFindShortcutEventLike,
  opts: {
    settingsOpen: boolean
    isRecordingShortcut?: boolean
    hasNestedDialog?: boolean
  }
): boolean {
  if (!opts.settingsOpen || opts.isRecordingShortcut || opts.hasNestedDialog) return false
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false
  return event.key.toLowerCase() === 'f'
}

export interface SettingsSearchSectionState {
  isFiltering: boolean
  matchedSectionIds: ReadonlySet<string>
  matchedSectionIdsInActiveTab: ReadonlySet<string>
  otherTabMatches: SettingsSearchEntry[]
  hasMatchInActiveTab: boolean
  primaryMatch: SettingsSearchEntry | null
}

/**
 * Computes active-tab filtering & highlight visibility state for SettingsModal right-pane sections.
 */
export function resolveSettingsSearchSectionState(
  results: readonly SettingsSearchEntry[],
  activeTab: SettingsTabId,
  rawQuery: string
): SettingsSearchSectionState {
  const isFiltering = rawQuery.trim().length > 0
  if (!isFiltering) {
    return {
      isFiltering: false,
      matchedSectionIds: new Set<string>(),
      matchedSectionIdsInActiveTab: new Set<string>(),
      otherTabMatches: [],
      hasMatchInActiveTab: false,
      primaryMatch: null
    }
  }
  const matchedSectionIds = new Set<string>()
  const matchedSectionIdsInActiveTab = new Set<string>()
  const otherTabMatches: SettingsSearchEntry[] = []
  for (const entry of results) {
    matchedSectionIds.add(entry.sectionId)
    if (entry.tab === activeTab) {
      matchedSectionIdsInActiveTab.add(entry.sectionId)
    } else {
      otherTabMatches.push(entry)
    }
  }
  return {
    isFiltering: true,
    matchedSectionIds,
    matchedSectionIdsInActiveTab,
    otherTabMatches,
    hasMatchInActiveTab: matchedSectionIdsInActiveTab.size > 0,
    primaryMatch: results[0] ?? null
  }
}

export function getSettingsSectionClassName(
  sectionId: string,
  highlightedSectionId: string | null,
  searchState: Pick<
    SettingsSearchSectionState,
    'isFiltering' | 'hasMatchInActiveTab' | 'matchedSectionIdsInActiveTab'
  >
): string {
  const classes = ['settings-section-block']
  if (highlightedSectionId === sectionId) {
    classes.push('is-highlighted')
  }
  if (searchState.isFiltering) {
    if (searchState.matchedSectionIdsInActiveTab.has(sectionId)) {
      classes.push('is-search-match')
    } else if (searchState.hasMatchInActiveTab) {
      classes.push('is-search-filtered-out')
    }
  }
  return classes.join(' ')
}

export interface ShortcutCheatsheetGroup {
  group: string
  items: ReadonlyArray<{ keys: string; desc: string }>
}

export const PATCHBAY_SHORTCUTS: ReadonlyArray<ShortcutCheatsheetGroup> = [
  {
    group: '内置通用与 Diff 审阅按键',
    items: [
      { keys: 'Enter / Ctrl + Enter', desc: '发送消息或加入追问队列（可在「常规与外观」切换）' },
      { keys: 'Ctrl + F', desc: '焦点域内查找（会话内 / Diff 文件内 / 预览内 / 终端内互不冲突）' },
      { keys: 'Ctrl + G', desc: 'Diff 与只读预览内快速跳转到指定行号' },
      { keys: 'Ctrl + Z', desc: '撤销上一次会话 Diff 接受 / 回撤操作' },
      { keys: 'Tab / Shift + Tab', desc: 'Diff 正文中跳至下一处 / 上一处变更块；Esc 返回操作栏' },
      { keys: 'Alt + Enter / Alt + Backspace', desc: 'Diff 正文中接受 / 回撤当前聚焦变更块' },
      { keys: 'Esc', desc: '分层退出录制、下拉补全、搜索框、右键菜单或弹窗' }
    ]
  },
  {
    group: '集成终端内置原生按键与 Shell 直通',
    items: [
      { keys: 'Ctrl + C', desc: '有选区时复制文本，无选区时发送 SIGINT (^C) 中断进程' },
      { keys: 'Ctrl + Shift + C / Ctrl + Insert', desc: '安全复制终端选区（无选区时绝不误发 SIGINT）' },
      { keys: 'Ctrl + V / Ctrl + Shift + V / Shift + Insert', desc: '粘贴剪贴板内容到当前终端' },
      { keys: 'Ctrl + Shift + ↑ / ↓ / PgUp / PgDn / Home', desc: '终端视口逐行 / 翻页 / 滚至顶部（类 Windows Terminal）' },
      { keys: 'Ctrl + = / - / 0', desc: '终端字号放大 / 缩小 / 恢复默认' },
      { keys: 'Ctrl + R / Ctrl + W / Ctrl + L / Ctrl + A / E / K', desc: '完整直通 Shell（历史搜索 / 删词 / 清屏 / 行首尾）不被拦截' }
    ]
  }
]

export const DEFAULT_FALLBACK_DRAFT: SettingsDraftSnapshot = {
  defaultEngine: 'agy',
  defaultModel: '',
  defaultMode: 'approve-edits',
  svnPath: '',
  workbuddyPath: '',
  idePreset: 'vscode',
  ideExecutablePath: '',
  ideArgsText: formatArgsTemplateLines(PRESET_DEFAULT_ARGS.vscode),
  compactEnabled: true,
  maxTokens: '512000',
  contextRatio: '70',
  overridesText: '{}',
  closeBehavior: 'ask',
  trayEnabled: true,
  launchAtLogin: false,
  startHiddenToTray: false,
  notifEnabled: true,
  notifOnApproval: true,
  notifOnCompleted: true,
  notifOnError: true,
  notifSoundEnabled: false,
  notifDnd: false,
  watchdogEnabled: true,
  watchdogStallSeconds: '90',
  confirmBeforeDeleteSession: true,
  colorMode: 'dark',
  accentTheme: 'cobalt',
  uiDensity: 'comfortable',
  chatFontSize: 14,
  codeFontSize: 12.5,
  sendOnEnter: true,
  defaultExpandThinking: false,
  defaultExpandTools: false,
  autoTagNewSessions: true,
  diffLineWrap: false,
  diffCollapseUnchanged: false,
  terminalShell: 'auto',
  terminalFontSize: 12.5,
  worktreeRootDir: '',
  maxManagedWorktreesPerProject: String(DEFAULT_MAX_MANAGED_WORKTREES),
  shortcuts: { ...DEFAULT_SHORTCUT_SETTINGS },
  promptTemplates: [],
  ttlTmpAndTrashDays: '7',
  ttlAcceptedBaselinesDays: '7',
  ttlPendingBaselinesDays: '14',
  ttlCheckpointsAndHandoffDays: '60',
  ttlMaxDiskGb: '2',
  updateAutoCheckEnabled: true,
  updateIncludePrerelease: false
}

export function applySettingsDraftPatch(
  draft: SettingsDraftSnapshot,
  patch: Partial<SettingsDraftSnapshot>
): SettingsDraftSnapshot {
  return {
    ...draft,
    ...patch
  }
}

export function resetSettingsDraftTabToDefaults(
  draft: SettingsDraftSnapshot,
  tab: SettingsTabId
): SettingsDraftSnapshot {
  switch (tab) {
    case 'general':
      return {
        ...draft,
        colorMode: 'dark',
        accentTheme: 'cobalt',
        uiDensity: 'comfortable',
        chatFontSize: 14,
        codeFontSize: 12.5,
        sendOnEnter: true,
        defaultExpandThinking: false,
        defaultExpandTools: false,
        autoTagNewSessions: true,
        confirmBeforeDeleteSession: true,
        closeBehavior: 'ask',
        trayEnabled: true,
        launchAtLogin: false,
        startHiddenToTray: false,
        notifEnabled: true,
        notifOnApproval: true,
        notifOnCompleted: true,
        notifOnError: true,
        notifSoundEnabled: false,
        notifDnd: false,
        updateAutoCheckEnabled: true,
        updateIncludePrerelease: false
      }
    case 'shortcuts':
      return {
        ...draft,
        shortcuts: { ...DEFAULT_SHORTCUT_SETTINGS }
      }
    case 'agent':
      return {
        ...draft,
        defaultEngine: 'agy',
        defaultModel: '',
        defaultMode: 'approve-edits',
        watchdogEnabled: true,
        watchdogStallSeconds: '90'
      }
    case 'workbench':
      return {
        ...draft,
        diffLineWrap: false,
        diffCollapseUnchanged: false,
        terminalShell: 'auto',
        terminalFontSize: 12.5,
        worktreeRootDir: '',
        maxManagedWorktreesPerProject: String(DEFAULT_MAX_MANAGED_WORKTREES),
        svnPath: '',
  workbuddyPath: '',
        idePreset: 'vscode',
        ideExecutablePath: '',
        ideArgsText: formatArgsTemplateLines(PRESET_DEFAULT_ARGS.vscode)
      }
    case 'context':
      return {
        ...draft,
        compactEnabled: true,
        maxTokens: '512000',
        contextRatio: '70',
        overridesText: '{}'
      }
    case 'cache':
      return {
        ...draft,
        ttlTmpAndTrashDays: '7',
        ttlAcceptedBaselinesDays: '7',
        ttlPendingBaselinesDays: '14',
        ttlCheckpointsAndHandoffDays: '60',
        ttlMaxDiskGb: '2'
      }
    default:
      return draft
  }
}
