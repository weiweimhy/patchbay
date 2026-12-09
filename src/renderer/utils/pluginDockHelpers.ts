import type { GlobalPlugin, GlobalPluginState, PluginDockSettings } from '@shared/types'

export const PLUGIN_DOCK_MIN_WIDTH = 240
export const PLUGIN_DOCK_MAX_WIDTH = 720
export const PLUGIN_DOCK_DEFAULT_WIDTH = 360
export const PLUGIN_DOCK_RAIL_WIDTH = 46
export const PLUGIN_DOCK_NARROW_THRESHOLD = 300
export const PLUGIN_DOCK_ULTRA_NARROW_THRESHOLD = 220

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/
const WINDOWS_ABS_PATH_REGEX = /^[a-zA-Z]:[\\/]/
const UNC_PATH_REGEX = /^(\\\\|\/\/)/
const LOCAL_HTML_EXT_REGEX = /\.html?$/i
const ALLOWED_LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1'])

export type PluginEntryKind = 'https' | 'http-localhost' | 'local-html'

export interface PluginEntryValidationResult {
  valid: boolean
  kind?: PluginEntryKind
  hint?: string
  error?: string
}

export type PluginRailIndicator = 'active' | 'loading' | 'error' | 'hibernated' | 'disabled'

export interface PluginWebviewIndicatorInput {
  loading?: boolean
  loadError?: string | null
  crashed?: boolean
}

export function isNarrowPluginDrawer(width: number): boolean {
  return Number.isFinite(width) && width > 0 && width < PLUGIN_DOCK_NARROW_THRESHOLD
}

export function isUltraNarrowPluginDrawer(width: number): boolean {
  return Number.isFinite(width) && width > 0 && width < PLUGIN_DOCK_ULTRA_NARROW_THRESHOLD
}

export function shouldCloseUnpinnedMenu(
  menuOpen: boolean,
  unpinnedCount: number,
  isRemoteRestricted: boolean
): boolean {
  return menuOpen && (isRemoteRestricted || unpinnedCount === 0)
}

/**
 * Prunes stale webview status entries for hibernated, disabled, removed, or URL-changed plugins
 * so outdated crash/load-error indicators never linger on the icon rail or manage modal.
 */
export function pruneWebviewStatusMap<T>(
  statusById: Readonly<Record<string, T>>,
  mountedEntries: ReadonlyArray<MountedPluginWebviewEntry>,
  prevUrlById?: Readonly<Record<string, string>>
): Record<string, T> {
  const mountedUrlById = new Map<string, string>()
  for (const entry of mountedEntries) {
    mountedUrlById.set(entry.plugin.id, entry.state.resolvedEntryUrl)
  }

  let changed = false
  const next: Record<string, T> = {}
  for (const [id, info] of Object.entries(statusById)) {
    const activeUrl = mountedUrlById.get(id)
    if (activeUrl === undefined) {
      changed = true
      continue
    }
    if (prevUrlById && prevUrlById[id] !== undefined && prevUrlById[id] !== activeUrl) {
      changed = true
      continue
    }
    next[id] = info
  }

  return changed ? next : (statusById as Record<string, T>)
}

export interface PluginManageFormDraft {
  name: string
  icon: string
  entryUrlOrPath: string
  enabled: boolean
  pinned: boolean
  idleInput: string
}

export function isPluginManageFormDirty(
  mode: 'create' | 'edit',
  draft: PluginManageFormDraft,
  editingTarget: GlobalPlugin | null,
  autoHibernateMinutes: number | null
): boolean {
  const baselineIdle = autoHibernateMinutes ? String(autoHibernateMinutes) : ''
  if (draft.idleInput.trim() !== baselineIdle) return true

  if (mode === 'edit' && editingTarget) {
    if (draft.name.trim() !== editingTarget.name.trim()) return true
    if ((draft.icon.trim() || 'plug') !== (editingTarget.icon.trim() || 'plug')) return true
    if (draft.entryUrlOrPath.trim() !== editingTarget.entryUrlOrPath.trim()) return true
    if (draft.enabled !== editingTarget.enabled) return true
    if (draft.pinned !== editingTarget.pinned) return true
    return false
  }

  return (
    draft.name.trim().length > 0 ||
    draft.entryUrlOrPath.trim().length > 0 ||
    (draft.icon.trim() || 'plug') !== 'plug' ||
    !draft.enabled ||
    !draft.pinned
  )
}

/**
 * Pure frontend instant validation matching PluginService's protocol/path rules.
 * Accepts https://, http://localhost[:port], http://127.0.0.1[:port], or local absolute .html/.htm paths.
 */
export function validatePluginEntryInput(rawEntry: string): PluginEntryValidationResult {
  if (typeof rawEntry !== 'string') {
    return { valid: false, error: '请输入插件入口 URL 或本机 .html/.htm 文件路径。' }
  }
  const trimmed = rawEntry.trim()
  if (!trimmed) {
    return { valid: false, error: '请输入插件入口 URL 或本机 .html/.htm 文件路径。' }
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    return { valid: false, error: '入口地址包含非法控制字符。' }
  }
  if (UNC_PATH_REGEX.test(trimmed)) {
    return {
      valid: false,
      error: '禁止使用远程 UNC 网络路径，仅允许本机绝对路径的 .html/.htm 文件。'
    }
  }

  // Raw local OS absolute path (Windows drive letter or POSIX leading single slash)
  if (WINDOWS_ABS_PATH_REGEX.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
    if (!LOCAL_HTML_EXT_REGEX.test(trimmed)) {
      return {
        valid: false,
        error: '本机插件入口仅允许 .html 或 .htm 文件。'
      }
    }
    return {
      valid: true,
      kind: 'local-html',
      hint: '本机 HTML 沙箱面板（保存时校验文件存在性）'
    }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return {
      valid: false,
      error: '格式无效；仅允许 https://、http://localhost、http://127.0.0.1 或本机 .html/.htm 绝对路径。'
    }
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'https:') {
    if (!parsed.hostname) {
      return { valid: false, error: 'HTTPS 入口缺少有效主机名。' }
    }
    return { valid: true, kind: 'https', hint: `HTTPS 沙箱网页 (${parsed.host})` }
  }

  if (protocol === 'http:') {
    const host = parsed.hostname.toLowerCase()
    if (!ALLOWED_LOCALHOST_HOSTS.has(host)) {
      return {
        valid: false,
        error: `HTTP 仅允许 localhost 或 127.0.0.1（已拦截：${parsed.origin}），远端地址请使用 https://。`
      }
    }
    return { valid: true, kind: 'http-localhost', hint: `本机开发服务 (${parsed.host})` }
  }

  if (protocol === 'file:') {
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return { valid: false, error: `禁止加载远程主机的 file:// 路径：${parsed.hostname}` }
    }
    const rawPathname = parsed.pathname || ''
    if (/^\/{2,}/.test(rawPathname)) {
      return {
        valid: false,
        error: '禁止使用远程 UNC 网络路径，仅允许本机绝对路径的 .html/.htm 文件。'
      }
    }
    let cleanPath: string
    try {
      cleanPath = decodeURIComponent(rawPathname)
    } catch {
      return {
        valid: false,
        error: 'file:// 入口 URL 包含无效的百分号编码（请检查 % 转义格式）。'
      }
    }
    if (/^\/{2,}|^\/?\\\\/.test(cleanPath)) {
      return {
        valid: false,
        error: '禁止使用远程 UNC 网络路径，仅允许本机绝对路径的 .html/.htm 文件。'
      }
    }
    if (!LOCAL_HTML_EXT_REGEX.test(cleanPath)) {
      return { valid: false, error: 'file:// 入口仅允许 .html 或 .htm 文件。' }
    }
    return { valid: true, kind: 'local-html', hint: '本地 file:// HTML 面板' }
  }

  return {
    valid: false,
    error: `不支持的协议「${protocol}」；仅允许 https://、http://localhost、http://127.0.0.1 或本机 .html/.htm。`
  }
}

/**
 * Case-insensitive icon preset matcher.
 */
export function matchIconPresetKey(icon: string, presetKeys: readonly string[]): string | null {
  const normalized = (icon || '').trim().toLowerCase()
  if (!normalized) return null
  for (const key of presetKeys) {
    if (key.toLowerCase() === normalized) return key
  }
  return null
}

/**
 * Derives the rail dot & header status indicator from runtime state + live webview status.
 */
export function derivePluginRailIndicator(
  runtimeStatus: GlobalPluginState['status'] | undefined,
  webviewStatus?: PluginWebviewIndicatorInput | null
): PluginRailIndicator {
  if (runtimeStatus === 'disabled') return 'disabled'
  if (runtimeStatus !== 'active') return 'hibernated'
  if (webviewStatus?.crashed || webviewStatus?.loadError) return 'error'
  if (webviewStatus?.loading) return 'loading'
  return 'active'
}

/**
 * Returns enabled plugins that are NOT pinned to the icon rail, sorted by sortOrder then name.
 */
export function getUnpinnedEnabledPlugins(plugins: readonly GlobalPlugin[]): GlobalPlugin[] {
  return [...plugins]
    .filter((plugin) => plugin.enabled && !plugin.pinned)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
}

export const DEFAULT_PLUGIN_DOCK_SETTINGS: PluginDockSettings = {
  collapsed: true,
  width: PLUGIN_DOCK_DEFAULT_WIDTH,
  activePluginId: null,
  autoHibernateMinutes: null
}

/**
 * Progressive disclosure: hides the far-right 46px plugin icon rail entirely when
 * no global plugins are configured and the panel is collapsed, leaving only the
 * TitleBar entry icon until the user opens the dock or adds their first plugin.
 */
export function shouldShowPluginDockRail(pluginCount: number, isExpanded: boolean): boolean {
  return pluginCount > 0 || isExpanded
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
