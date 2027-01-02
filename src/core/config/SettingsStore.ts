import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { sanitizeApprovalRulesByProject } from '../approval/ApprovalRuleEngine'
import { isEngineId } from '@shared/events'
import { stripUtf8Bom } from '../files/FileTreeService'
import type {
  AccentThemeId,
  AppearanceSettings,
  AutoCompactConfig,
  BackupSettings,
  ChatBehaviorSettings,
  ColorMode,
  DesktopCloseBehavior,
  DesktopGuardSettings,
  DesktopNotificationSettings,
  ExternalIdeConfig,
  ExternalIdePresetId,
  PatchbaySettings,
  PluginDockSettings,
  RecentProjectEntry,
  TerminalShellPreset,
  TtlPolicyConfig,
  TurnWatchdogSettings,
  UiDensity,
  UpdateCheckSettings,
  VcsKind,
  WorkbenchPreferencesSettings
} from '@shared/types'
import type { PatchbayPaths } from '../paths'
import type { LanTlsConfig, RemoteGatewayConfig } from '@shared/gateway'
import {
  isPrivateIpv4,
  MAX_GATEWAY_EXTRA_ALLOWED_ORIGINS,
  validateGatewayPublicBaseUrl
} from '@shared/gatewayUrl'
import {
  DEFAULT_REMOTE_VOICE_TRANSCRIBE,
  sanitizeRemoteVoiceTranscribeConfig
} from '../gateway/HostVoiceTranscriptionService'
import { DEFAULT_SHORTCUT_SETTINGS, sanitizeShortcutSettings } from '@shared/shortcuts'
import { sanitizePromptTemplates } from '@shared/promptTemplates'

export { DEFAULT_SHORTCUT_SETTINGS, sanitizeShortcutSettings, sanitizePromptTemplates }

export const DEFAULT_LAN_TLS: LanTlsConfig = {
  enabled: false,
  port: 39282,
  bindHost: ''
}

export const DEFAULT_REMOTE_GATEWAY: RemoteGatewayConfig = {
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
  lanTls: { ...DEFAULT_LAN_TLS },
  voiceTranscribe: { ...DEFAULT_REMOTE_VOICE_TRANSCRIBE }
}

function gatewayConfig(raw: Partial<RemoteGatewayConfig> = {}): RemoteGatewayConfig {
  let publicBaseUrl: string | null = null
  if (typeof raw.publicBaseUrl === 'string' && raw.publicBaseUrl.trim()) {
    const validated = validateGatewayPublicBaseUrl(raw.publicBaseUrl)
    if (validated.valid) {
      publicBaseUrl = validated.normalized
    } else {
      // Never log raw.publicBaseUrl verbatim in case it contained embedded credentials.
      console.warn(`[Patchbay] Dropped invalid remoteGateway.publicBaseUrl: ${validated.error ?? 'validation failed'}`)
    }
  }
  const extraAllowedOrigins: string[] = []
  if (Array.isArray(raw.extraAllowedOrigins)) {
    const seen = new Set<string>()
    let droppedCount = 0
    for (const item of raw.extraAllowedOrigins) {
      if (typeof item !== 'string' || !item.trim()) {
        droppedCount += 1
        continue
      }
      const validated = validateGatewayPublicBaseUrl(item)
      if (!validated.valid || !validated.normalized) {
        droppedCount += 1
        continue
      }
      if (!seen.has(validated.normalized)) {
        if (extraAllowedOrigins.length >= MAX_GATEWAY_EXTRA_ALLOWED_ORIGINS) {
          droppedCount += 1
          continue
        }
        seen.add(validated.normalized)
        extraAllowedOrigins.push(validated.normalized)
      }
    }
    if (droppedCount > 0) {
      console.warn(
        `[Patchbay] Dropped ${droppedCount} invalid or excess remoteGateway.extraAllowedOrigins entry(ies).`
      )
    }
  }
  const { port, maxActiveConnections } = raw
  const resolvedPort =
    typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535
      ? port
      : DEFAULT_REMOTE_GATEWAY.port
  const rawLan = raw.lanTls
  const fallbackLanPort = resolvedPort === DEFAULT_LAN_TLS.port ? DEFAULT_LAN_TLS.port + 1 : DEFAULT_LAN_TLS.port
  const resolvedLanPort =
    typeof rawLan?.port === 'number' &&
    Number.isInteger(rawLan.port) &&
    rawLan.port >= 1024 &&
    rawLan.port <= 65535 &&
    rawLan.port !== resolvedPort
      ? rawLan.port
      : fallbackLanPort
  let resolvedBindHost = ''
  if (typeof rawLan?.bindHost === 'string' && rawLan.bindHost.trim()) {
    const candidate = rawLan.bindHost.trim()
    // Enforce scope only (private RFC 1918 IPv4; wildcard 0.0.0.0 is disallowed) so a temporarily
    // offline NIC is not permanently wiped on startup or unrelated settings updates. Live interface
    // membership is enforced by LocalGatewayServer.startLanTls() before binding.
    if (isPrivateIpv4(candidate)) {
      resolvedBindHost = candidate
    } else {
      console.warn('[Patchbay] Dropped invalid remoteGateway.lanTls.bindHost (must be a private IPv4; 0.0.0.0 is not allowed)')
    }
  }
  const forceApprovalForRemote = raw.forceApprovalForRemote !== false
  return {
    host: '127.0.0.1', publicBaseUrl, extraAllowedOrigins,
    enabled: raw.enabled === true,
    allowRemoteDiscard: raw.allowRemoteDiscard === true,
    forceApprovalForRemote,
    allowRemoteTurbo: forceApprovalForRemote ? false : raw.allowRemoteTurbo === true,
    allowRemoteTerminal: raw.allowRemoteTerminal === true,
    allowRemoteMobileTerminal: raw.allowRemoteMobileTerminal === true,
    allowRemoteQuickEdit: raw.allowRemoteQuickEdit === true,
    allowRemoteWorktree: raw.allowRemoteWorktree === true,
    allowRemoteExternalIde: raw.allowRemoteExternalIde === true,
    port: resolvedPort,
    maxActiveConnections: typeof maxActiveConnections === 'number' && Number.isFinite(maxActiveConnections)
      ? Math.max(1, Math.min(32, Math.floor(maxActiveConnections))) : DEFAULT_REMOTE_GATEWAY.maxActiveConnections,
    keepAwakeWhileRunning: raw.keepAwakeWhileRunning === true,
    notifyOnNewDevice: raw.notifyOnNewDevice !== false,
    lanTls: {
      enabled: rawLan?.enabled === true,
      port: resolvedLanPort,
      bindHost: resolvedBindHost
    },
    voiceTranscribe: sanitizeRemoteVoiceTranscribeConfig(raw.voiceTranscribe)
  }
}

export const DEFAULT_AUTO_COMPACT: AutoCompactConfig = {
  enabled: true,
  maxTokens: 512000,
  contextRatio: 0.7,
  overrides: {}
}

export const DEFAULT_TTL_POLICY: TtlPolicyConfig = {
  tmpAndTrashDays: 7,
  acceptedBaselinesDays: 7,
  pendingBaselinesDays: 14,
  checkpointsAndHandoffDays: 60,
  maxDiskBytes: 2 * 1024 * 1024 * 1024 // 2GB
}

export const PLUGIN_DOCK_MIN_WIDTH = 240
export const PLUGIN_DOCK_MAX_WIDTH = 720

export const DEFAULT_PLUGIN_DOCK: PluginDockSettings = {
  collapsed: true,
  width: 360,
  activePluginId: null,
  autoHibernateMinutes: null
}

export const DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET: Record<ExternalIdePresetId, string[]> = {
  vscode: ['--goto', '{file}:{line}:{col}'],
  cursor: ['--goto', '{file}:{line}:{col}'],
  antigravity: ['--goto', '{file}:{line}:{col}'],
  rider: ['--line', '{line}', '--column', '{col}', '{file}'],
  custom: ['--goto', '{file}:{line}:{col}']
}

export const DEFAULT_EXTERNAL_IDE: ExternalIdeConfig = {
  preset: 'vscode',
  executablePath: null,
  argsTemplate: [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET.vscode]
}

export const DEFAULT_DESKTOP_NOTIFICATIONS: DesktopNotificationSettings = {
  enabled: true,
  onApproval: true,
  onCompleted: true,
  onError: true,
  soundEnabled: false,
  dnd: false
}

export const DEFAULT_DESKTOP_GUARD: DesktopGuardSettings = {
  closeBehavior: 'ask',
  trayEnabled: true,
  launchAtLogin: false,
  startHiddenToTray: false,
  notifications: DEFAULT_DESKTOP_NOTIFICATIONS
}

export const WATCHDOG_MIN_THRESHOLD_SECONDS = 30
export const WATCHDOG_MAX_THRESHOLD_SECONDS = 600

export const DEFAULT_WATCHDOG_SETTINGS: TurnWatchdogSettings = {
  enabled: true,
  stallThresholdSeconds: 90
}

export const BACKUP_MIN_KEEP_COUNT = 1
export const BACKUP_MAX_KEEP_COUNT = 50
export const BACKUP_MIN_INTERVAL_HOURS = 1
export const BACKUP_MAX_INTERVAL_HOURS = 720

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  autoEnabled: true,
  keepCount: 7,
  intervalHours: 24
}

export const DEFAULT_UPDATE_CHECK_SETTINGS: UpdateCheckSettings = {
  autoCheckEnabled: true,
  includePrerelease: false,
  skippedVersion: null
}

export const CHAT_FONT_SIZE_MIN = 12
export const CHAT_FONT_SIZE_MAX = 16
export const CODE_FONT_SIZE_MIN = 11
export const CODE_FONT_SIZE_MAX = 16
export const TERMINAL_FONT_SIZE_MIN = 10
export const TERMINAL_FONT_SIZE_MAX = 20

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = {
  colorMode: 'dark',
  accentTheme: 'cobalt',
  uiDensity: 'comfortable',
  chatFontSize: 14,
  codeFontSize: 12.5
}

export const DEFAULT_CHAT_BEHAVIOR_SETTINGS: ChatBehaviorSettings = {
  sendOnEnter: true,
  defaultExpandThinking: false,
  defaultExpandTools: false,
  autoTagNewSessions: true
}

export const DEFAULT_WORKBENCH_PREFERENCES: WorkbenchPreferencesSettings = {
  diffLineWrap: false,
  diffCollapseUnchanged: false,
  terminalShell: 'auto',
  terminalFontSize: 12.5
}

export const MAX_RECENT_PROJECTS = 8
export const MAX_PINNED_GROUPS = 500
export const DEFAULT_MAX_MANAGED_WORKTREES_PER_PROJECT = 10
export const MIN_MANAGED_WORKTREES_PER_PROJECT = 1
export const MAX_MANAGED_WORKTREES_PER_PROJECT = 100

export function sanitizeWorktreeRootDir(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  return trimmed
}

export function sanitizeMaxManagedWorktrees(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_MAX_MANAGED_WORKTREES_PER_PROJECT
  }
  return Math.min(
    MAX_MANAGED_WORKTREES_PER_PROJECT,
    Math.max(MIN_MANAGED_WORKTREES_PER_PROJECT, Math.floor(raw))
  )
}

export function sanitizePinnedGroupIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.includes('\0') || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= MAX_PINNED_GROUPS) break
  }
  return result
}

function normalizeRecentPathKey(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function isVcsKind(value: unknown): value is VcsKind {
  return value === 'git' || value === 'svn' || value === 'none'
}

export function sanitizeRecentProjects(raw: unknown): RecentProjectEntry[] {
  if (!Array.isArray(raw)) return []
  const byKey = new Map<string, RecentProjectEntry>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as Partial<RecentProjectEntry>
    const rootPath = typeof candidate.rootPath === 'string' ? candidate.rootPath.trim() : ''
    if (!rootPath || rootPath.includes('\0')) continue
    const key = normalizeRecentPathKey(rootPath)
    if (!key) continue
    const fallbackName = rootPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || rootPath
    const name =
      typeof candidate.name === 'string' && candidate.name.trim()
        ? candidate.name.trim()
        : fallbackName
    const lastOpenedAt =
      typeof candidate.lastOpenedAt === 'number' && Number.isFinite(candidate.lastOpenedAt)
        ? Math.max(0, Math.floor(candidate.lastOpenedAt))
        : 0
    const entry: RecentProjectEntry = {
      name,
      rootPath,
      ...(isVcsKind(candidate.vcsType) ? { vcsType: candidate.vcsType } : {}),
      lastOpenedAt
    }
    const existing = byKey.get(key)
    if (!existing || entry.lastOpenedAt >= existing.lastOpenedAt) {
      byKey.set(key, entry)
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt || a.name.localeCompare(b.name))
    .slice(0, MAX_RECENT_PROJECTS)
}

export function upsertRecentProjectEntry(
  current: readonly RecentProjectEntry[] | undefined,
  entry: RecentProjectEntry
): RecentProjectEntry[] {
  return sanitizeRecentProjects([entry, ...(current ?? [])])
}

export function replaceRecentProjectEntry(
  current: readonly RecentProjectEntry[] | undefined,
  previousRootPath: string,
  entry: RecentProjectEntry
): RecentProjectEntry[] {
  const prevKey = normalizeRecentPathKey(previousRootPath)
  const filtered = (current ?? []).filter((item) => normalizeRecentPathKey(item.rootPath) !== prevKey)
  return sanitizeRecentProjects([entry, ...filtered])
}

const MAX_PREVIOUS_ROOT_PATHS_PER_PROJECT = 10

export function sanitizePreviousRootPathsByProject(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  for (const [projectId, list] of Object.entries(raw as Record<string, unknown>)) {
    const cleanId = projectId.trim()
    if (!cleanId || !Array.isArray(list)) continue
    const seen = new Set<string>()
    const nextList: string[] = []
    for (const item of list) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || trimmed.includes('\0')) continue
      const key = normalizeRecentPathKey(trimmed)
      if (!key || seen.has(key)) continue
      seen.add(key)
      nextList.push(trimmed)
      if (nextList.length >= MAX_PREVIOUS_ROOT_PATHS_PER_PROJECT) break
    }
    if (nextList.length > 0) {
      out[cleanId] = nextList
    }
  }
  return out
}

export function recordPreviousProjectRootPath(
  current: Readonly<Record<string, string[]>> | undefined,
  projectId: string,
  previousRootPath: string,
  nextRootPath: string
): Record<string, string[]> {
  const cleanId = projectId.trim()
  const base = sanitizePreviousRootPathsByProject(current)
  if (!cleanId) return base
  const prevKey = normalizeRecentPathKey(previousRootPath)
  const nextKey = normalizeRecentPathKey(nextRootPath)
  const existing = base[cleanId] ?? []
  const merged = [
    ...(prevKey && prevKey !== nextKey ? [previousRootPath.trim()] : []),
    ...existing
  ].filter((p) => {
    const k = normalizeRecentPathKey(p)
    return Boolean(k) && k !== nextKey
  })
  const sanitized = sanitizePreviousRootPathsByProject({ ...base, [cleanId]: merged })
  if (!sanitized[cleanId] || sanitized[cleanId].length === 0) {
    delete sanitized[cleanId]
  }
  return sanitized
}

export const DEFAULT_SETTINGS: PatchbaySettings = {
  remoteGateway: DEFAULT_REMOTE_GATEWAY,
  svnPath: null,
  workbuddyPath: null,
  defaultEngine: 'agy',
  defaultModel: null,
  defaultMode: 'approve-edits',
  autoCompact: DEFAULT_AUTO_COMPACT,
  ttl: DEFAULT_TTL_POLICY,
  pluginDock: DEFAULT_PLUGIN_DOCK,
  externalIde: DEFAULT_EXTERNAL_IDE,
  onboardingCompleted: false,
  confirmBeforeDeleteSession: true,
  desktop: DEFAULT_DESKTOP_GUARD,
  watchdog: DEFAULT_WATCHDOG_SETTINGS,
  approvalRulesByProject: {},
  backup: DEFAULT_BACKUP_SETTINGS,
  recentProjects: [],
  appearance: DEFAULT_APPEARANCE_SETTINGS,
  chatBehavior: DEFAULT_CHAT_BEHAVIOR_SETTINGS,
  workbench: DEFAULT_WORKBENCH_PREFERENCES,
  shortcuts: DEFAULT_SHORTCUT_SETTINGS,
  promptTemplates: [],
  pinnedProjectGroupIds: [],
  pinnedSessionGroupIds: [],
  previousRootPathsByProject: {},
  worktreeRootDir: null,
  maxManagedWorktreesPerProject: DEFAULT_MAX_MANAGED_WORKTREES_PER_PROJECT,
  updates: DEFAULT_UPDATE_CHECK_SETTINGS
}

function isColorMode(value: unknown): value is ColorMode {
  return value === 'dark' || value === 'light' || value === 'system'
}

function isAccentThemeId(value: unknown): value is AccentThemeId {
  return value === 'cobalt' || value === 'emerald' || value === 'violet' || value === 'amber'
}

function isUiDensity(value: unknown): value is UiDensity {
  return value === 'comfortable' || value === 'compact'
}

function isTerminalShellPreset(value: unknown): value is TerminalShellPreset {
  return (
    value === 'auto' ||
    value === 'powershell' ||
    value === 'pwsh' ||
    value === 'cmd' ||
    value === 'git-bash'
  )
}

function clampHalfStep(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.round(value * 2) / 2
  return Math.min(max, Math.max(min, rounded))
}

export function sanitizeAppearanceSettings(
  raw?: Partial<AppearanceSettings> | null
): AppearanceSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  const chatFontSize =
    typeof input.chatFontSize === 'number' && Number.isFinite(input.chatFontSize)
      ? Math.min(CHAT_FONT_SIZE_MAX, Math.max(CHAT_FONT_SIZE_MIN, Math.round(input.chatFontSize)))
      : DEFAULT_APPEARANCE_SETTINGS.chatFontSize
  return {
    colorMode: isColorMode(input.colorMode)
      ? input.colorMode
      : DEFAULT_APPEARANCE_SETTINGS.colorMode,
    accentTheme: isAccentThemeId(input.accentTheme)
      ? input.accentTheme
      : DEFAULT_APPEARANCE_SETTINGS.accentTheme,
    uiDensity: isUiDensity(input.uiDensity)
      ? input.uiDensity
      : DEFAULT_APPEARANCE_SETTINGS.uiDensity,
    chatFontSize,
    codeFontSize: clampHalfStep(
      input.codeFontSize,
      CODE_FONT_SIZE_MIN,
      CODE_FONT_SIZE_MAX,
      DEFAULT_APPEARANCE_SETTINGS.codeFontSize
    )
  }
}

export function sanitizeChatBehaviorSettings(
  raw?: Partial<ChatBehaviorSettings> | null
): ChatBehaviorSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    sendOnEnter:
      typeof input.sendOnEnter === 'boolean'
        ? input.sendOnEnter
        : DEFAULT_CHAT_BEHAVIOR_SETTINGS.sendOnEnter,
    defaultExpandThinking:
      typeof input.defaultExpandThinking === 'boolean'
        ? input.defaultExpandThinking
        : DEFAULT_CHAT_BEHAVIOR_SETTINGS.defaultExpandThinking,
    defaultExpandTools:
      typeof input.defaultExpandTools === 'boolean'
        ? input.defaultExpandTools
        : DEFAULT_CHAT_BEHAVIOR_SETTINGS.defaultExpandTools,
    autoTagNewSessions:
      typeof input.autoTagNewSessions === 'boolean'
        ? input.autoTagNewSessions
        : DEFAULT_CHAT_BEHAVIOR_SETTINGS.autoTagNewSessions
  }
}

export function sanitizeWorkbenchPreferences(
  raw?: Partial<WorkbenchPreferencesSettings> | null
): WorkbenchPreferencesSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    diffLineWrap:
      typeof input.diffLineWrap === 'boolean'
        ? input.diffLineWrap
        : DEFAULT_WORKBENCH_PREFERENCES.diffLineWrap,
    diffCollapseUnchanged:
      typeof input.diffCollapseUnchanged === 'boolean'
        ? input.diffCollapseUnchanged
        : DEFAULT_WORKBENCH_PREFERENCES.diffCollapseUnchanged,
    terminalShell: isTerminalShellPreset(input.terminalShell)
      ? input.terminalShell
      : DEFAULT_WORKBENCH_PREFERENCES.terminalShell,
    terminalFontSize: clampHalfStep(
      input.terminalFontSize,
      TERMINAL_FONT_SIZE_MIN,
      TERMINAL_FONT_SIZE_MAX,
      DEFAULT_WORKBENCH_PREFERENCES.terminalFontSize
    )
  }
}

export function sanitizeBackupSettings(raw?: Partial<BackupSettings> | null): BackupSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  const keepCount =
    typeof input.keepCount === 'number' && Number.isFinite(input.keepCount)
      ? Math.min(BACKUP_MAX_KEEP_COUNT, Math.max(BACKUP_MIN_KEEP_COUNT, Math.round(input.keepCount)))
      : DEFAULT_BACKUP_SETTINGS.keepCount
  const intervalHours =
    typeof input.intervalHours === 'number' && Number.isFinite(input.intervalHours)
      ? Math.min(
          BACKUP_MAX_INTERVAL_HOURS,
          Math.max(BACKUP_MIN_INTERVAL_HOURS, Math.round(input.intervalHours))
        )
      : DEFAULT_BACKUP_SETTINGS.intervalHours
  return {
    autoEnabled:
      typeof input.autoEnabled === 'boolean'
        ? input.autoEnabled
        : DEFAULT_BACKUP_SETTINGS.autoEnabled,
    keepCount,
    intervalHours
  }
}

export function sanitizeWatchdogSettings(
  raw?: Partial<TurnWatchdogSettings> | null
): TurnWatchdogSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  const rawThreshold = input.stallThresholdSeconds
  const clampedThreshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
      ? Math.min(
          WATCHDOG_MAX_THRESHOLD_SECONDS,
          Math.max(WATCHDOG_MIN_THRESHOLD_SECONDS, Math.round(rawThreshold))
        )
      : DEFAULT_WATCHDOG_SETTINGS.stallThresholdSeconds
  return {
    enabled:
      typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_WATCHDOG_SETTINGS.enabled,
    stallThresholdSeconds: clampedThreshold
  }
}

function isDesktopCloseBehavior(value: unknown): value is DesktopCloseBehavior {
  return value === 'ask' || value === 'tray' || value === 'quit'
}

export function sanitizeDesktopGuardSettings(
  raw?: Partial<DesktopGuardSettings> | null
): DesktopGuardSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  const rawNotif =
    input.notifications && typeof input.notifications === 'object'
      ? input.notifications
      : ({} as Partial<DesktopNotificationSettings>)
  const trayEnabled =
    typeof input.trayEnabled === 'boolean'
      ? input.trayEnabled
      : DEFAULT_DESKTOP_GUARD.trayEnabled
  const launchAtLogin =
    typeof input.launchAtLogin === 'boolean'
      ? input.launchAtLogin
      : DEFAULT_DESKTOP_GUARD.launchAtLogin === true
  const startHiddenToTray =
    trayEnabled && typeof input.startHiddenToTray === 'boolean'
      ? input.startHiddenToTray
      : false
  return {
    closeBehavior: isDesktopCloseBehavior(input.closeBehavior)
      ? input.closeBehavior
      : DEFAULT_DESKTOP_GUARD.closeBehavior,
    trayEnabled,
    launchAtLogin,
    startHiddenToTray,
    notifications: {
      enabled:
        typeof rawNotif.enabled === 'boolean'
          ? rawNotif.enabled
          : DEFAULT_DESKTOP_NOTIFICATIONS.enabled,
      onApproval:
        typeof rawNotif.onApproval === 'boolean'
          ? rawNotif.onApproval
          : DEFAULT_DESKTOP_NOTIFICATIONS.onApproval,
      onCompleted:
        typeof rawNotif.onCompleted === 'boolean'
          ? rawNotif.onCompleted
          : DEFAULT_DESKTOP_NOTIFICATIONS.onCompleted,
      onError:
        typeof rawNotif.onError === 'boolean'
          ? rawNotif.onError
          : DEFAULT_DESKTOP_NOTIFICATIONS.onError,
      soundEnabled:
        typeof rawNotif.soundEnabled === 'boolean'
          ? rawNotif.soundEnabled
          : DEFAULT_DESKTOP_NOTIFICATIONS.soundEnabled,
      dnd:
        typeof rawNotif.dnd === 'boolean'
          ? rawNotif.dnd
          : DEFAULT_DESKTOP_NOTIFICATIONS.dnd
    }
  }
}

function isExternalIdePresetId(value: unknown): value is ExternalIdePresetId {
  return (
    value === 'vscode' ||
    value === 'cursor' ||
    value === 'antigravity' ||
    value === 'rider' ||
    value === 'custom'
  )
}

function sanitizeArgsTemplate(raw: unknown, fallbackPreset: ExternalIdePresetId): string[] {
  if (Array.isArray(raw)) {
    const cleaned = raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && !item.includes('\0'))
    if (cleaned.length > 0) {
      return cleaned
    }
  }
  return [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET[fallbackPreset]]
}

function sanitizeUpdateCheckSettings(
  raw?: Partial<UpdateCheckSettings> | null
): UpdateCheckSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  const skipped =
    typeof input.skippedVersion === 'string' &&
    input.skippedVersion.trim().length > 0 &&
    !input.skippedVersion.includes('\0') &&
    input.skippedVersion.trim().length <= 64
      ? input.skippedVersion.trim().replace(/^v/i, '')
      : null
  return {
    autoCheckEnabled:
      typeof input.autoCheckEnabled === 'boolean'
        ? input.autoCheckEnabled
        : DEFAULT_UPDATE_CHECK_SETTINGS.autoCheckEnabled,
    includePrerelease:
      typeof input.includePrerelease === 'boolean'
        ? input.includePrerelease
        : DEFAULT_UPDATE_CHECK_SETTINGS.includePrerelease,
    skippedVersion: skipped
  }
}

function mergeSettings(raw: Partial<PatchbaySettings> | null | undefined): PatchbaySettings {
  const input = raw ?? {}
  return {
    remoteGateway: gatewayConfig(input.remoteGateway ?? {}),
    svnPath: typeof input.svnPath === 'string' && input.svnPath.trim() ? input.svnPath.trim() : null,
    workbuddyPath:
      typeof input.workbuddyPath === 'string' && input.workbuddyPath.trim()
        ? input.workbuddyPath.trim()
        : null,
    defaultEngine: isEngineId(input.defaultEngine) ? input.defaultEngine : 'agy',
    defaultModel:
      typeof input.defaultModel === 'string' && input.defaultModel.trim()
        ? input.defaultModel.trim()
        : null,
    defaultMode:
      input.defaultMode === 'read-only' ||
      input.defaultMode === 'auto' ||
      input.defaultMode === 'turbo'
        ? input.defaultMode
        : 'approve-edits',
    autoCompact: {
      enabled:
        typeof input.autoCompact?.enabled === 'boolean'
          ? input.autoCompact.enabled
          : DEFAULT_AUTO_COMPACT.enabled,
      maxTokens:
        input.autoCompact?.maxTokens === null
          ? null
          : typeof input.autoCompact?.maxTokens === 'number' && input.autoCompact.maxTokens > 0
            ? Math.floor(input.autoCompact.maxTokens)
            : DEFAULT_AUTO_COMPACT.maxTokens,
      contextRatio:
        input.autoCompact?.contextRatio === null
          ? null
          : typeof input.autoCompact?.contextRatio === 'number' &&
              input.autoCompact.contextRatio > 0 &&
              input.autoCompact.contextRatio <= 1
            ? input.autoCompact.contextRatio
            : DEFAULT_AUTO_COMPACT.contextRatio,
      overrides:
        input.autoCompact?.overrides && typeof input.autoCompact.overrides === 'object'
          ? { ...input.autoCompact.overrides }
          : {}
    },
    ttl: {
      tmpAndTrashDays:
        typeof input.ttl?.tmpAndTrashDays === 'number' && input.ttl.tmpAndTrashDays >= 1
          ? input.ttl.tmpAndTrashDays
          : DEFAULT_TTL_POLICY.tmpAndTrashDays,
      acceptedBaselinesDays:
        typeof input.ttl?.acceptedBaselinesDays === 'number' &&
        input.ttl.acceptedBaselinesDays >= 1
          ? input.ttl.acceptedBaselinesDays
          : DEFAULT_TTL_POLICY.acceptedBaselinesDays,
      pendingBaselinesDays:
        typeof input.ttl?.pendingBaselinesDays === 'number' && input.ttl.pendingBaselinesDays >= 1
          ? input.ttl.pendingBaselinesDays
          : DEFAULT_TTL_POLICY.pendingBaselinesDays,
      checkpointsAndHandoffDays:
        typeof input.ttl?.checkpointsAndHandoffDays === 'number' &&
        input.ttl.checkpointsAndHandoffDays >= 1
          ? input.ttl.checkpointsAndHandoffDays
          : DEFAULT_TTL_POLICY.checkpointsAndHandoffDays,
      maxDiskBytes:
        typeof input.ttl?.maxDiskBytes === 'number' && input.ttl.maxDiskBytes >= 10 * 1024 * 1024
          ? input.ttl.maxDiskBytes
          : DEFAULT_TTL_POLICY.maxDiskBytes
    },
    pluginDock: {
      collapsed:
        typeof input.pluginDock?.collapsed === 'boolean'
          ? input.pluginDock.collapsed
          : DEFAULT_PLUGIN_DOCK.collapsed,
      width:
        typeof input.pluginDock?.width === 'number' && Number.isFinite(input.pluginDock.width)
          ? Math.min(
              PLUGIN_DOCK_MAX_WIDTH,
              Math.max(PLUGIN_DOCK_MIN_WIDTH, Math.round(input.pluginDock.width))
            )
          : DEFAULT_PLUGIN_DOCK.width,
      activePluginId:
        typeof input.pluginDock?.activePluginId === 'string' &&
        input.pluginDock.activePluginId.trim()
          ? input.pluginDock.activePluginId.trim()
          : null,
      autoHibernateMinutes:
        input.pluginDock?.autoHibernateMinutes === null
          ? null
          : typeof input.pluginDock?.autoHibernateMinutes === 'number' &&
              Number.isFinite(input.pluginDock.autoHibernateMinutes) &&
              input.pluginDock.autoHibernateMinutes >= 1
            ? Math.floor(input.pluginDock.autoHibernateMinutes)
            : DEFAULT_PLUGIN_DOCK.autoHibernateMinutes
    },
    externalIde: (() => {
      const preset: ExternalIdePresetId = isExternalIdePresetId(input.externalIde?.preset)
        ? input.externalIde.preset
        : DEFAULT_EXTERNAL_IDE.preset
      const executablePath =
        typeof input.externalIde?.executablePath === 'string' &&
        input.externalIde.executablePath.trim().length > 0
          ? input.externalIde.executablePath.trim()
          : null
      return {
        preset,
        executablePath,
        argsTemplate: sanitizeArgsTemplate(input.externalIde?.argsTemplate, preset)
      }
    })(),
    onboardingCompleted:
      typeof input.onboardingCompleted === 'boolean' ? input.onboardingCompleted : false,
    confirmBeforeDeleteSession:
      typeof input.confirmBeforeDeleteSession === 'boolean'
        ? input.confirmBeforeDeleteSession
        : true,
    desktop: sanitizeDesktopGuardSettings(input.desktop),
    watchdog: sanitizeWatchdogSettings(input.watchdog),
    approvalRulesByProject: sanitizeApprovalRulesByProject(input.approvalRulesByProject),
    backup: sanitizeBackupSettings(input.backup),
    recentProjects: sanitizeRecentProjects(input.recentProjects),
    appearance: sanitizeAppearanceSettings(input.appearance),
    chatBehavior: sanitizeChatBehaviorSettings(input.chatBehavior),
    workbench: sanitizeWorkbenchPreferences(input.workbench),
    shortcuts: sanitizeShortcutSettings(input.shortcuts),
    promptTemplates: sanitizePromptTemplates(input.promptTemplates),
    pinnedProjectGroupIds: sanitizePinnedGroupIds(input.pinnedProjectGroupIds),
    pinnedSessionGroupIds: sanitizePinnedGroupIds(input.pinnedSessionGroupIds),
    previousRootPathsByProject: sanitizePreviousRootPathsByProject(input.previousRootPathsByProject),
    worktreeRootDir: sanitizeWorktreeRootDir(input.worktreeRootDir),
    maxManagedWorktreesPerProject: sanitizeMaxManagedWorktrees(input.maxManagedWorktreesPerProject),
    updates: sanitizeUpdateCheckSettings(input.updates)
  }
}

export function normalizePatchbaySettings(raw: unknown): PatchbaySettings {
  const input =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Partial<PatchbaySettings>)
      : null
  return mergeSettings(input)
}

const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const WIN_RENAME_RETRY_DELAYS_MS = [5, 10, 15, 20] as const

function sleepSync(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, ms)
  } catch {
    // Avoid CPU busy-spin if Atomics.wait is disallowed on the current thread
  }
}

export class SettingsStore {
  private cached: PatchbaySettings | null = null

  constructor(private readonly paths: PatchbayPaths) {}

  init(): PatchbaySettings {
    this.paths.ensureBaseDirs()
    if (!fs.existsSync(this.paths.settingsPath)) {
      const defaults = mergeSettings(DEFAULT_SETTINGS)
      this.writeAtomic(defaults)
      this.cached = defaults
      return structuredClone(defaults)
    }
    return this.get()
  }

  get(): PatchbaySettings {
    if (this.cached) return structuredClone(this.cached)
    this.paths.ensureBaseDirs()
    if (!fs.existsSync(this.paths.settingsPath)) {
      const defaults = mergeSettings(DEFAULT_SETTINGS)
      this.writeAtomic(defaults)
      this.cached = defaults
      return structuredClone(defaults)
    }
    try {
      const text = fs.readFileSync(this.paths.settingsPath, 'utf8')
      const parsed = JSON.parse(stripUtf8Bom(text)) as Partial<PatchbaySettings>
      const merged = mergeSettings(parsed)
      this.cached = merged
      return structuredClone(merged)
    } catch {
      const corruptBackupPath = `${this.paths.settingsPath}.corrupt-${Date.now()}.bak`
      try {
        fs.copyFileSync(this.paths.settingsPath, corruptBackupPath)
      } catch {
        // Best-effort quarantine of corrupt user settings before recovery
      }
      const lastGoodBackupPath = `${this.paths.settingsPath}.bak`
      if (fs.existsSync(lastGoodBackupPath)) {
        try {
          const bakText = fs.readFileSync(lastGoodBackupPath, 'utf8')
          const bakParsed = JSON.parse(stripUtf8Bom(bakText)) as Partial<PatchbaySettings>
          const recovered = mergeSettings(bakParsed)
          this.cached = recovered
          return structuredClone(recovered)
        } catch {
          // Fall back to defaults if .bak is also unreadable
        }
      }
      const defaults = mergeSettings(DEFAULT_SETTINGS)
      this.cached = defaults
      return structuredClone(defaults)
    }
  }

  update(patch: Partial<PatchbaySettings>): PatchbaySettings {
    const current = this.get()
    const next = mergeSettings({
      ...current,
      ...patch,
      remoteGateway: { ...current.remoteGateway!, ...patch.remoteGateway },
      autoCompact: patch.autoCompact
        ? {
            ...current.autoCompact,
            ...patch.autoCompact,
            overrides: patch.autoCompact.overrides
              ? { ...patch.autoCompact.overrides }
              : current.autoCompact.overrides
          }
        : current.autoCompact,
      ttl: patch.ttl ? { ...current.ttl, ...patch.ttl } : current.ttl,
      pluginDock: patch.pluginDock
        ? { ...current.pluginDock, ...patch.pluginDock }
        : current.pluginDock,
      externalIde: patch.externalIde
        ? {
            ...current.externalIde,
            ...patch.externalIde,
            argsTemplate: patch.externalIde.argsTemplate
              ? [...patch.externalIde.argsTemplate]
              : patch.externalIde.preset && patch.externalIde.preset !== current.externalIde.preset
                ? [...DEFAULT_EXTERNAL_IDE_ARGS_BY_PRESET[patch.externalIde.preset]]
                : [...current.externalIde.argsTemplate]
          }
        : current.externalIde,
      desktop: patch.desktop
        ? {
            ...(current.desktop ?? DEFAULT_DESKTOP_GUARD),
            ...patch.desktop,
            notifications: {
              ...(current.desktop?.notifications ?? DEFAULT_DESKTOP_NOTIFICATIONS),
              ...(patch.desktop.notifications ?? {})
            }
          }
        : current.desktop ?? DEFAULT_DESKTOP_GUARD,
      watchdog: patch.watchdog
        ? {
            ...(current.watchdog ?? DEFAULT_WATCHDOG_SETTINGS),
            ...patch.watchdog
          }
        : current.watchdog ?? DEFAULT_WATCHDOG_SETTINGS,
      approvalRulesByProject:
        patch.approvalRulesByProject !== undefined
          ? patch.approvalRulesByProject
          : current.approvalRulesByProject ?? {},
      backup: patch.backup
        ? {
            ...(current.backup ?? DEFAULT_BACKUP_SETTINGS),
            ...patch.backup
          }
        : current.backup ?? DEFAULT_BACKUP_SETTINGS,
      recentProjects:
        patch.recentProjects !== undefined ? patch.recentProjects : current.recentProjects ?? [],
      appearance: patch.appearance
        ? {
            ...(current.appearance ?? DEFAULT_APPEARANCE_SETTINGS),
            ...patch.appearance
          }
        : current.appearance ?? DEFAULT_APPEARANCE_SETTINGS,
      chatBehavior: patch.chatBehavior
        ? {
            ...(current.chatBehavior ?? DEFAULT_CHAT_BEHAVIOR_SETTINGS),
            ...patch.chatBehavior
          }
        : current.chatBehavior ?? DEFAULT_CHAT_BEHAVIOR_SETTINGS,
      workbench: patch.workbench
        ? {
            ...(current.workbench ?? DEFAULT_WORKBENCH_PREFERENCES),
            ...patch.workbench
          }
        : current.workbench ?? DEFAULT_WORKBENCH_PREFERENCES,
      shortcuts: patch.shortcuts
        ? {
            ...(current.shortcuts ?? DEFAULT_SHORTCUT_SETTINGS),
            ...patch.shortcuts
          }
        : current.shortcuts ?? DEFAULT_SHORTCUT_SETTINGS,
      promptTemplates:
        patch.promptTemplates !== undefined
          ? patch.promptTemplates
          : current.promptTemplates ?? [],
      pinnedProjectGroupIds:
        patch.pinnedProjectGroupIds !== undefined
          ? patch.pinnedProjectGroupIds
          : current.pinnedProjectGroupIds ?? [],
      pinnedSessionGroupIds:
        patch.pinnedSessionGroupIds !== undefined
          ? patch.pinnedSessionGroupIds
          : current.pinnedSessionGroupIds ?? [],
      previousRootPathsByProject:
        patch.previousRootPathsByProject !== undefined
          ? patch.previousRootPathsByProject
          : current.previousRootPathsByProject ?? {},
      updates: patch.updates
        ? {
            ...(current.updates ?? DEFAULT_UPDATE_CHECK_SETTINGS),
            ...patch.updates
          }
        : current.updates ?? DEFAULT_UPDATE_CHECK_SETTINGS
    })
    this.writeAtomic(next)
    this.cached = next
    return structuredClone(next)
  }

  replaceAll(nextRaw: Partial<PatchbaySettings>): PatchbaySettings {
    this.paths.ensureBaseDirs()
    const next = mergeSettings(nextRaw)
    this.writeAtomic(next)
    this.cached = next
    return structuredClone(next)
  }

  reload(): PatchbaySettings {
    this.cached = null
    return this.get()
  }

  applyStagedRestoreSettingsIfReady(pendingDbFileName: string): boolean {
    const pendingDbPath = path.join(this.paths.backupsDir, pendingDbFileName)
    const pendingSettingsPath = path.join(this.paths.backupsDir, `${pendingDbFileName}.settings.json`)
    if (fs.existsSync(pendingDbPath) || !fs.existsSync(pendingSettingsPath)) {
      return false
    }
    const raw = fs.readFileSync(pendingSettingsPath, 'utf8')
    const parsed = JSON.parse(stripUtf8Bom(raw)) as Partial<PatchbaySettings>
    this.replaceAll(parsed)
    fs.rmSync(pendingSettingsPath, { force: true })
    return true
  }

  private writeAtomic(data: PatchbaySettings): void {
    const tmpPath = `${this.paths.settingsPath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
      const retryDelays = process.platform === 'win32' ? WIN_RENAME_RETRY_DELAYS_MS : []
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          fs.renameSync(tmpPath, this.paths.settingsPath)
          return
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          const isWinTransient =
            process.platform === 'win32' &&
            (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
          if (isWinTransient && attempt < retryDelays.length) {
            sleepSync(retryDelays[attempt]!)
            continue
          }
          // Only allow copy fallback on genuine cross-device link (EXDEV).
          // On Windows EPERM/EBUSY/EACCES exhaustion, fail closed to preserve the existing
          // settings.json atomically instead of risking partial in-place truncation.
          if (code === 'EXDEV') {
            if (fs.existsSync(this.paths.settingsPath)) {
              try {
                fs.copyFileSync(this.paths.settingsPath, `${this.paths.settingsPath}.bak`)
              } catch {
                // best-effort backup before cross-device copy
              }
            }
            fs.copyFileSync(tmpPath, this.paths.settingsPath)
            try {
              fs.rmSync(tmpPath, { force: true })
            } catch {
              // ignore temp cleanup failure after EXDEV fallback
            }
            return
          }
          throw err
        }
      }
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true })
      } catch {
        // ignore temp cleanup failure
      }
      throw err
    }
  }
}
