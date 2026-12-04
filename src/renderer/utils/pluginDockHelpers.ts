import type { GlobalPlugin, GlobalPluginState, PluginDockSettings } from '@shared/types'

export const PLUGIN_DOCK_MIN_WIDTH = 240
export const PLUGIN_DOCK_MAX_WIDTH = 720
export const PLUGIN_DOCK_DEFAULT_WIDTH = 360
export const PLUGIN_DOCK_RAIL_WIDTH = 46

export const DEFAULT_PLUGIN_DOCK_SETTINGS: PluginDockSettings = {
  collapsed: false,
  width: PLUGIN_DOCK_DEFAULT_WIDTH,
  activePluginId: null,
  autoHibernateMinutes: null
}

export interface MountedPluginWebviewEntry {
  plugin: GlobalPlugin
  state: GlobalPluginState
}

/**
 * Clamps plugin dock width into the frozen spec range [240, 720].
 */
export function clampPluginDockWidth(width: number): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) {
    return PLUGIN_DOCK_DEFAULT_WIDTH
  }
  return Math.min(PLUGIN_DOCK_MAX_WIDTH, Math.max(PLUGIN_DOCK_MIN_WIDTH, Math.round(width)))
}

/**
 * Normalizes persisted PluginDockSettings with safe defaults.
 */
export function normalizePluginDockSettings(
  raw?: Partial<PluginDockSettings> | null
): PluginDockSettings {
  return {
    collapsed: typeof raw?.collapsed === 'boolean' ? raw.collapsed : DEFAULT_PLUGIN_DOCK_SETTINGS.collapsed,
    width: clampPluginDockWidth(raw?.width ?? DEFAULT_PLUGIN_DOCK_SETTINGS.width),
    activePluginId:
      typeof raw?.activePluginId === 'string' && raw.activePluginId.trim()
        ? raw.activePluginId.trim()
        : null,
    autoHibernateMinutes:
      raw?.autoHibernateMinutes === null
        ? null
        : typeof raw?.autoHibernateMinutes === 'number' &&
            Number.isFinite(raw.autoHibernateMinutes) &&
            raw.autoHibernateMinutes >= 1
          ? Math.floor(raw.autoHibernateMinutes)
          : DEFAULT_PLUGIN_DOCK_SETTINGS.autoHibernateMinutes
  }
}

/**
 * Computes a new ordered ID list when dragging draggedId before/after targetId.
 * Pure helper; returns original array copy when inputs are invalid or unchanged.
 */
export function reorderPluginIds(
  orderedIds: readonly string[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after' = 'before'
): string[] {
  if (!draggedId || !targetId || draggedId === targetId) {
    return [...orderedIds]
  }
  const fromIdx = orderedIds.indexOf(draggedId)
  const targetIdx = orderedIds.indexOf(targetId)
  if (fromIdx < 0 || targetIdx < 0) {
    return [...orderedIds]
  }

  const next = orderedIds.filter((id) => id !== draggedId)
  const nextTargetIdx = next.indexOf(targetId)
  const insertIdx = position === 'after' ? nextTargetIdx + 1 : nextTargetIdx
  next.splice(insertIdx, 0, draggedId)
  return next
}

/**
 * Returns plugins shown in the far-right vertical icon rail, ordered by fixed custom sortOrder.
 * Includes enabled pinned plugins plus any currently active/selected enabled plugin so it remains accessible.
 */
export function getVisibleRailPlugins(
  plugins: readonly GlobalPlugin[],
  runtimeStates: Readonly<Record<string, GlobalPluginState>>,
  activePluginId: string | null
): GlobalPlugin[] {
  return [...plugins]
    .filter((plugin) => {
      if (!plugin.enabled) return false
      if (plugin.pinned) return true
      if (plugin.id === activePluginId) return true
      return runtimeStates[plugin.id]?.status === 'active'
    })
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
}

/**
 * Returns the exact set of plugins that MUST have a live <webview> mounted in the DOM.
 *
 * CRITICAL ELECTRON INVARIANT:
 * 1. Only enabled plugins with status === 'active' and a valid resolvedEntryUrl are mounted.
 *    Hibernated or disabled plugins are excluded so React unmounts their <webview> DOM node
 *    and releases the underlying Electron Guest process.
 * 2. Entries are ALWAYS sorted by immutable `plugin.id` (NEVER by `sortOrder`), so dragging icons
 *    to reorder plugins never moves a <webview> DOM node and never causes Electron to reload it.
 */
export function getMountedWebviewEntries(
  plugins: readonly GlobalPlugin[],
  runtimeStates: Readonly<Record<string, GlobalPluginState>>
): MountedPluginWebviewEntry[] {
  const mounted: MountedPluginWebviewEntry[] = []
  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    const state = runtimeStates[plugin.id]
    if (!state || state.status !== 'active' || !state.resolvedEntryUrl) continue
    mounted.push({ plugin, state })
  }
  mounted.sort((a, b) => a.plugin.id.localeCompare(b.plugin.id))
  return mounted
}

/**
 * Resolves a valid activePluginId against the current plugin list.
 */
export function resolveActivePluginId(
  plugins: readonly GlobalPlugin[],
  candidateId: string | null
): string | null {
  if (!candidateId) return null
  const match = plugins.find((p) => p.id === candidateId && p.enabled)
  return match ? match.id : null
}

/**
 * Finds background active plugin IDs that have exceeded autoHibernateMinutes.
 * Excludes the currently focused activePluginId when dock is expanded.
 */
export function findIdlePluginsToHibernate(
  runtimeStates: Readonly<Record<string, GlobalPluginState>>,
  focusedPluginId: string | null,
  autoHibernateMinutes: number | null,
  nowTs: number
): string[] {
  if (!autoHibernateMinutes || !Number.isFinite(autoHibernateMinutes) || autoHibernateMinutes < 1) {
    return []
  }
  const cutoff = nowTs - autoHibernateMinutes * 60_000
  const expired: string[] = []
  for (const state of Object.values(runtimeStates)) {
    if (state.status !== 'active') continue
    if (focusedPluginId && state.pluginId === focusedPluginId) continue
    if ((state.lastActivatedAt ?? 0) <= cutoff) {
      expired.push(state.pluginId)
    }
  }
  return expired
}
