import fs from 'node:fs'
import type {
  AutoCompactConfig,
  PatchbaySettings,
  PluginDockSettings,
  TtlPolicyConfig
} from '@shared/types'
import type { PatchbayPaths } from '../paths'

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
  collapsed: false,
  width: 360,
  activePluginId: null,
  autoHibernateMinutes: null
}

export const DEFAULT_SETTINGS: PatchbaySettings = {
  svnPath: null,
  defaultEngine: 'agy',
  defaultMode: 'approve-edits',
  autoCompact: DEFAULT_AUTO_COMPACT,
  ttl: DEFAULT_TTL_POLICY,
  pluginDock: DEFAULT_PLUGIN_DOCK
}

function mergeSettings(raw: Partial<PatchbaySettings> | null | undefined): PatchbaySettings {
  const input = raw ?? {}
  return {
    svnPath: typeof input.svnPath === 'string' && input.svnPath.trim() ? input.svnPath.trim() : null,
    defaultEngine: input.defaultEngine === 'codex' ? 'codex' : 'agy',
    defaultMode:
      input.defaultMode === 'read-only' || input.defaultMode === 'auto'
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
    }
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
      return defaults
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
      const parsed = JSON.parse(text) as Partial<PatchbaySettings>
      const merged = mergeSettings(parsed)
      this.cached = merged
      return structuredClone(merged)
    } catch {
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
        : current.pluginDock
    })
    this.writeAtomic(next)
    this.cached = next
    return structuredClone(next)
  }

  private writeAtomic(data: PatchbaySettings): void {
    const tmpPath = `${this.paths.settingsPath}.tmp`
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    fs.renameSync(tmpPath, this.paths.settingsPath)
  }
}
