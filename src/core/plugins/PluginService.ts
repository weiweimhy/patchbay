import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  CreateGlobalPluginInput,
  GlobalPlugin,
  GlobalPluginState,
  PluginRuntimeStatus,
  UpdateGlobalPluginPatch
} from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import { escapesRoot } from '../files/FileTreeService'

export const PLUGIN_PARTITION_PREFIX = 'persist:plugin-'
const PLUGIN_ID_REGEX = /^[a-zA-Z0-9_-]{1,80}$/
const PARTITION_REGEX = /^persist:plugin-([a-zA-Z0-9_-]{1,80})$/
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/
const WINDOWS_ABS_PATH_REGEX = /^[a-zA-Z]:[\\/]/
const UNC_PATH_REGEX = /^(\\\\|\/\/)/
const ALLOWED_LOCAL_HTML_EXTS = new Set(['.html', '.htm'])
const ALLOWED_LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1'])
const MAX_PLUGIN_NAME_LENGTH = 80
const MAX_PLUGIN_ICON_LENGTH = 64

export type ValidatedPluginEntryKind = 'https' | 'http-localhost' | 'local-html'

export interface ValidatedPluginEntry {
  kind: ValidatedPluginEntryKind
  /** Normalized value stored in global_plugins.entry_url_or_path. */
  normalizedEntry: string
  /** Normalized safe URL passed to <webview src="...">. */
  resolvedEntryUrl: string
  /** Resolved real local file path when kind === 'local-html'. */
  localFilePath?: string
}

export interface PluginSecurityDecision {
  allowed: boolean
  pluginId?: string
  reason?: string
}

interface InternalRuntimeRecord {
  status: PluginRuntimeStatus
  lastActivatedAt: number | null
  hibernatedAt: number | null
}

function normalizeComparePath(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithinDirectory(dirPath: string, targetFilePath: string): boolean {
  const rel = path.relative(normalizeComparePath(dirPath), normalizeComparePath(targetFilePath))
  return !escapesRoot(rel)
}

export function buildPluginPartition(pluginId: string): string {
  const trimmed = pluginId.trim()
  if (!PLUGIN_ID_REGEX.test(trimmed)) {
    throw new Error(`非法插件 ID，无法生成隔离 partition：${pluginId}`)
  }
  return `${PLUGIN_PARTITION_PREFIX}${trimmed}`
}

export function extractPluginIdFromPartition(partition: string): string | null {
  if (typeof partition !== 'string') return null
  const match = PARTITION_REGEX.exec(partition.trim())
  return match ? match[1] : null
}

function validateLocalHtmlFile(rawLocalPath: string): ValidatedPluginEntry {
  if (UNC_PATH_REGEX.test(rawLocalPath)) {
    throw new Error('插件禁止使用远程 UNC 网络路径，仅允许本机绝对路径的 .html/.htm 文件。')
  }
  if (!path.isAbsolute(rawLocalPath)) {
    throw new Error('本地插件入口必须为本机绝对路径的 .html/.htm 文件。')
  }

  const resolvedPath = path.resolve(rawLocalPath)
  const ext = path.extname(resolvedPath).toLowerCase()
  if (!ALLOWED_LOCAL_HTML_EXTS.has(ext)) {
    throw new Error(`本地插件入口仅允许 .html 或 .htm 文件，收到：${ext || '无扩展名'}`)
  }

  let stat: fs.Stats
  try {
    stat = fs.statSync(resolvedPath)
  } catch {
    throw new Error(`本地插件 HTML 文件不存在：${resolvedPath}`)
  }
  if (!stat.isFile()) {
    throw new Error(`本地插件路径不是有效文件：${resolvedPath}`)
  }

  const realPath = fs.realpathSync(resolvedPath)
  const realExt = path.extname(realPath).toLowerCase()
  if (!ALLOWED_LOCAL_HTML_EXTS.has(realExt)) {
    throw new Error('本地插件符号链接目标必须为 .html 或 .htm 文件。')
  }

  return {
    kind: 'local-html',
    normalizedEntry: resolvedPath,
    resolvedEntryUrl: pathToFileURL(resolvedPath).toString(),
    localFilePath: realPath
  }
}

function validateParsedPluginUrl(parsed: URL): ValidatedPluginEntry {
  const protocol = parsed.protocol.toLowerCase()

  if (protocol === 'https:') {
    if (!parsed.hostname) {
      throw new Error('HTTPS 插件 URL 缺少有效主机名。')
    }
    return {
      kind: 'https',
      normalizedEntry: parsed.toString(),
      resolvedEntryUrl: parsed.toString()
    }
  }

  if (protocol === 'http:') {
    const host = parsed.hostname.toLowerCase()
    if (!ALLOWED_LOCALHOST_HOSTS.has(host)) {
      throw new Error(
        `HTTP 插件仅允许 localhost 或 127.0.0.1（已拦截：${parsed.origin}），远端地址请使用 https://。`
      )
    }
    return {
      kind: 'http-localhost',
      normalizedEntry: parsed.toString(),
      resolvedEntryUrl: parsed.toString()
    }
  }

  if (protocol === 'file:') {
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      throw new Error(`禁止加载远程主机的 file:// 路径：${parsed.hostname}`)
    }
    let localPath: string
    try {
      localPath = fileURLToPath(parsed)
    } catch {
      throw new Error(`无法解析本地 file:// 插件路径：${parsed.toString()}`)
    }
    return validateLocalHtmlFile(localPath)
  }

  throw new Error(
    `不支持的插件协议「${protocol}」；仅允许 https://、http://localhost、http://127.0.0.1 或本机 .html/.htm 绝对路径。`
  )
}

/**
 * Validates user-configured plugin entry (URL or local absolute .html/.htm path).
 * Shared by PluginService (Core) and PluginSecurityGuard (Main).
 */
export function validatePluginEntryUrlOrPath(rawEntry: string): ValidatedPluginEntry {
  if (typeof rawEntry !== 'string') {
    throw new Error('插件入口地址不能为空。')
  }
  const trimmed = rawEntry.trim()
  if (!trimmed) {
    throw new Error('插件入口地址不能为空。')
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new Error('插件入口地址包含非法控制字符。')
  }
  if (UNC_PATH_REGEX.test(trimmed)) {
    throw new Error('插件禁止使用远程 UNC 网络路径，仅允许本机绝对路径的 .html/.htm 文件。')
  }

  // Detect raw local OS absolute path before URL parsing (Windows drive letters look like URL schemes)
  if (WINDOWS_ABS_PATH_REGEX.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
    return validateLocalHtmlFile(trimmed)
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(
      '插件入口格式无效；仅允许 https://、http://localhost[:port]、http://127.0.0.1[:port] 或本机已存在的 .html/.htm 绝对路径。'
    )
  }
  return validateParsedPluginUrl(parsed)
}

/**
 * Validates a resolved <webview> src or navigation URL (must be a URL scheme, never a bare filesystem path).
 */
export function validateResolvedPluginUrl(rawUrl: string): ValidatedPluginEntry {
  if (typeof rawUrl !== 'string') {
    throw new Error('插件目标 URL 不能为空。')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new Error('插件目标 URL 为空或包含非法控制字符。')
  }
  if (
    WINDOWS_ABS_PATH_REGEX.test(trimmed) ||
    trimmed.startsWith('/') ||
    UNC_PATH_REGEX.test(trimmed)
  ) {
    throw new Error('Webview 目标地址必须为规范化 URL（https://、http://localhost 或 file:///）。')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`无效的插件目标 URL：${trimmed}`)
  }
  return validateParsedPluginUrl(parsed)
}

/**
 * Checks whether a popup/window.open URL is safe to delegate to OS external browser (http/https only).
 */
export function isSafeExternalUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    const protocol = parsed.protocol.toLowerCase()
    return (protocol === 'https:' || protocol === 'http:') && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export interface PluginServiceOptions {
  now?: () => number
}

/**
 * Pure Node.js Global Plugin management & hibernation lifecycle service (ZERO Electron imports).
 */
export class PluginService {
  private readonly now: () => number
  private readonly runtimeStates = new Map<string, InternalRuntimeRecord>()

  constructor(
    private readonly repo: PatchbayRepository,
    options?: PluginServiceOptions
  ) {
    this.now = options?.now ?? (() => Date.now())
  }

  listGlobalPlugins(): GlobalPlugin[] {
    return this.repo.listGlobalPlugins()
  }

  getGlobalPlugin(id: string): GlobalPlugin | null {
    return this.repo.getGlobalPlugin(id)
  }

  createGlobalPlugin(input: CreateGlobalPluginInput): GlobalPlugin {
    const name = this.validatePluginName(input.name)
    const icon = this.normalizePluginIcon(input.icon)
    const validated = validatePluginEntryUrlOrPath(input.entryUrlOrPath)
    const enabled = input.enabled ?? true
    const pinned = input.pinned ?? true
    const sortOrder = this.repo.getNextGlobalPluginSortOrder()

    const plugin: GlobalPlugin = {
      id: crypto.randomUUID(),
      name,
      icon,
      entryUrlOrPath: validated.normalizedEntry,
      sortOrder,
      enabled,
      pinned
    }

    const saved = this.repo.upsertGlobalPlugin(plugin)
    this.runtimeStates.set(saved.id, {
      status: saved.enabled ? 'hibernated' : 'disabled',
      lastActivatedAt: null,
      hibernatedAt: null
    })
    return saved
  }

  updateGlobalPlugin(id: string, patch: UpdateGlobalPluginPatch): GlobalPlugin {
    const existing = this.repo.getGlobalPlugin(id)
    if (!existing) {
      throw new Error(`GlobalPlugin not found: ${id}`)
    }

    const nextName =
      patch.name !== undefined ? this.validatePluginName(patch.name) : existing.name
    const nextIcon =
      patch.icon !== undefined ? this.normalizePluginIcon(patch.icon) : existing.icon
    const nextEntry =
      patch.entryUrlOrPath !== undefined
        ? validatePluginEntryUrlOrPath(patch.entryUrlOrPath).normalizedEntry
        : existing.entryUrlOrPath
    const nextSortOrder =
      patch.sortOrder !== undefined
        ? this.validateSortOrder(patch.sortOrder)
        : existing.sortOrder
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled
    const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : existing.pinned

    // Re-validate stored entry when transitioning from disabled -> enabled
    if (!existing.enabled && nextEnabled && patch.entryUrlOrPath === undefined) {
      validatePluginEntryUrlOrPath(nextEntry)
    }

    const saved = this.repo.upsertGlobalPlugin({
      id: existing.id,
      name: nextName,
      icon: nextIcon,
      entryUrlOrPath: nextEntry,
      sortOrder: nextSortOrder,
      enabled: nextEnabled,
      pinned: nextPinned
    })

    const prevState = this.ensureRuntimeRecord(existing)
    if (!saved.enabled) {
      this.runtimeStates.set(saved.id, {
        status: 'disabled',
        lastActivatedAt: prevState.lastActivatedAt,
        hibernatedAt: this.now()
      })
    } else if (!existing.enabled && saved.enabled) {
      this.runtimeStates.set(saved.id, {
        status: 'hibernated',
        lastActivatedAt: prevState.lastActivatedAt,
        hibernatedAt: prevState.hibernatedAt
      })
    }

    return saved
  }

  deleteGlobalPlugin(id: string): void {
    this.repo.deleteGlobalPlugin(id)
    this.runtimeStates.delete(id)
  }

  reorderGlobalPlugins(orderedIds: string[]): void {
    if (!Array.isArray(orderedIds)) {
      throw new Error('orderedIds 必须为字符串数组。')
    }
    this.repo.reorderGlobalPlugins(orderedIds)
  }

  getPluginRuntimeStates(): GlobalPluginState[] {
    const plugins = this.repo.listGlobalPlugins()
    const validIds = new Set(plugins.map((p) => p.id))
    for (const id of [...this.runtimeStates.keys()]) {
      if (!validIds.has(id)) {
        this.runtimeStates.delete(id)
      }
    }
    return plugins.map((plugin) => this.buildStateSnapshot(plugin))
  }

  getPluginRuntimeState(id: string): GlobalPluginState | null {
    const plugin = this.repo.getGlobalPlugin(id)
    if (!plugin) {
      this.runtimeStates.delete(id)
      return null
    }
    return this.buildStateSnapshot(plugin)
  }

  /**
   * Transitions an enabled plugin between 'active' (mount <webview>) and 'hibernated' (unmount <webview> to release Guest process).
   */
  setPluginRuntimeStatus(
    id: string,
    status: 'active' | 'hibernated'
  ): GlobalPluginState {
    const plugin = this.repo.getGlobalPlugin(id)
    if (!plugin) {
      throw new Error(`GlobalPlugin not found: ${id}`)
    }
    if (!plugin.enabled) {
      throw new Error(`插件「${plugin.name}」已禁用，无法切换至 ${status} 状态。`)
    }

    const prev = this.ensureRuntimeRecord(plugin)
    const nowTs = this.now()

    if (status === 'active') {
      const validated = validatePluginEntryUrlOrPath(plugin.entryUrlOrPath)
      const next: InternalRuntimeRecord = {
        status: 'active',
        lastActivatedAt: nowTs,
        hibernatedAt: null
      }
      this.runtimeStates.set(plugin.id, next)
      return {
        pluginId: plugin.id,
        status: next.status,
        partition: buildPluginPartition(plugin.id),
        resolvedEntryUrl: validated.resolvedEntryUrl,
        lastActivatedAt: next.lastActivatedAt,
        hibernatedAt: next.hibernatedAt
      }
    }

    const next: InternalRuntimeRecord = {
      status: 'hibernated',
      lastActivatedAt: prev.lastActivatedAt,
      hibernatedAt: nowTs
    }
    this.runtimeStates.set(plugin.id, next)
    return this.buildStateSnapshot(plugin)
  }

  /**
   * Auto-hibernates active plugins that have been idle longer than maxIdleMinutes.
   * Returns the list of states that transitioned to 'hibernated'.
   */
  hibernateIdlePlugins(
    maxIdleMinutes: number,
    excludePluginId?: string | null
  ): GlobalPluginState[] {
    if (!Number.isFinite(maxIdleMinutes) || maxIdleMinutes <= 0) {
      return []
    }
    const cutoff = this.now() - maxIdleMinutes * 60_000
    const transitioned: GlobalPluginState[] = []

    for (const plugin of this.repo.listGlobalPlugins()) {
      if (!plugin.enabled) continue
      if (excludePluginId && plugin.id === excludePluginId) continue
      const record = this.ensureRuntimeRecord(plugin)
      if (record.status === 'active' && (record.lastActivatedAt ?? 0) <= cutoff) {
        transitioned.push(this.setPluginRuntimeStatus(plugin.id, 'hibernated'))
      }
    }

    return transitioned
  }

  /**
   * Hibernates all active plugins (e.g., when user clicks Dock collapse/hibernate button).
   */
  hibernateAllPlugins(excludePluginId?: string | null): GlobalPluginState[] {
    const transitioned: GlobalPluginState[] = []
    for (const plugin of this.repo.listGlobalPlugins()) {
      if (!plugin.enabled) continue
      if (excludePluginId && plugin.id === excludePluginId) continue
      const record = this.ensureRuntimeRecord(plugin)
      if (record.status === 'active') {
        transitioned.push(this.setPluginRuntimeStatus(plugin.id, 'hibernated'))
      }
    }
    return transitioned
  }

  /**
   * Authorizes a renderer <webview> attachment against registered enabled global plugins.
   * Invoked by Electron Main PluginSecurityGuard inside will-attach-webview.
   */
  authorizeWebviewAttachment(partition: string, src: string): PluginSecurityDecision {
    const pluginId = extractPluginIdFromPartition(partition)
    if (!pluginId) {
      return {
        allowed: false,
        reason: `非法插件 partition：必须符合 ${PLUGIN_PARTITION_PREFIX}<id> 格式。`
      }
    }

    const plugin = this.repo.getGlobalPlugin(pluginId)
    if (!plugin) {
      return {
        allowed: false,
        pluginId,
        reason: `未注册的插件 ID：${pluginId}`
      }
    }
    if (!plugin.enabled) {
      return {
        allowed: false,
        pluginId,
        reason: `插件「${plugin.name}」已禁用，禁止挂载 <webview>。`
      }
    }

    let expected: ValidatedPluginEntry
    try {
      expected = validatePluginEntryUrlOrPath(plugin.entryUrlOrPath)
    } catch (err) {
      return {
        allowed: false,
        pluginId,
        reason: err instanceof Error ? err.message : String(err)
      }
    }

    let actual: ValidatedPluginEntry
    try {
      actual = validateResolvedPluginUrl(src)
    } catch (err) {
      return {
        allowed: false,
        pluginId,
        reason: err instanceof Error ? err.message : String(err)
      }
    }

    if (expected.kind === 'local-html') {
      if (
        actual.kind !== 'local-html' ||
        !expected.localFilePath ||
        !actual.localFilePath ||
        normalizeComparePath(actual.localFilePath) !== normalizeComparePath(expected.localFilePath)
      ) {
        return {
          allowed: false,
          pluginId,
          reason: '本地插件 <webview> src 与已注册 HTML 文件不匹配。'
        }
      }
      return { allowed: true, pluginId }
    }

    if (
      actual.kind !== expected.kind ||
      new URL(actual.resolvedEntryUrl).origin !== new URL(expected.resolvedEntryUrl).origin
    ) {
      return {
        allowed: false,
        pluginId,
        reason: '远程插件 <webview> src 与已注册插件来源（origin）不匹配。'
      }
    }

    return { allowed: true, pluginId }
  }

  /**
   * Authorizes in-guest navigation for an already-attached plugin <webview>.
   * Strictly fail-closed: requires a valid, registered, enabled plugin partition and enforces
   * protocol/origin/directory isolation against loopback escalation and local file escapes.
   */
  authorizeGuestNavigation(
    currentUrl: string,
    targetUrl: string,
    partition?: string
  ): PluginSecurityDecision {
    let target: ValidatedPluginEntry
    try {
      target = validateResolvedPluginUrl(targetUrl)
    } catch (err) {
      return {
        allowed: false,
        reason: err instanceof Error ? err.message : String(err)
      }
    }

    // Fail-closed: require a valid plugin partition bound to a registered, enabled plugin
    const trimmedPartition = typeof partition === 'string' ? partition.trim() : ''
    const pluginId = trimmedPartition ? extractPluginIdFromPartition(trimmedPartition) : null
    if (!pluginId) {
      return {
        allowed: false,
        reason: '缺少或非法的插件 partition，已拒绝插件内导航。'
      }
    }

    const plugin = this.repo.getGlobalPlugin(pluginId)
    if (!plugin) {
      return {
        allowed: false,
        pluginId,
        reason: `插件不存在或已删除，已拒绝导航：${pluginId}`
      }
    }
    if (!plugin.enabled) {
      return {
        allowed: false,
        pluginId: plugin.id,
        reason: `插件「${plugin.name}」已禁用，禁止继续导航。`
      }
    }

    let expected: ValidatedPluginEntry
    try {
      expected = validatePluginEntryUrlOrPath(plugin.entryUrlOrPath)
    } catch (err) {
      return {
        allowed: false,
        pluginId: plugin.id,
        reason: err instanceof Error ? err.message : String(err)
      }
    }

    // Defense-in-depth: never allow http/https guest pages to escalate into local file:// URLs
    if (currentUrl) {
      try {
        const currentProto = new URL(currentUrl).protocol.toLowerCase()
        if ((currentProto === 'https:' || currentProto === 'http:') && target.kind === 'local-html') {
          return {
            allowed: false,
            pluginId: plugin.id,
            reason: '禁止网络插件跳转至本地 file:// 资源。'
          }
        }
      } catch {
        // ignore unparseable currentUrl (e.g. about:blank during initial load)
      }
    }

    // Enforce strict kind & origin boundaries based on the plugin's registered entry
    if (target.kind === 'local-html') {
      if (
        expected.kind !== 'local-html' ||
        !expected.localFilePath ||
        !target.localFilePath
      ) {
        return {
          allowed: false,
          pluginId: plugin.id,
          reason: '禁止非本地 HTML 插件跳转至本地 file:// 资源。'
        }
      }
      if (!isWithinDirectory(path.dirname(expected.localFilePath), target.localFilePath)) {
        return {
          allowed: false,
          pluginId: plugin.id,
          reason: '本地插件禁止跳转至插件目录外的本地文件。'
        }
      }
      return { allowed: true, pluginId: plugin.id }
    }

    if (target.kind === 'http-localhost') {
      if (expected.kind !== 'http-localhost') {
        return {
          allowed: false,
          pluginId: plugin.id,
          reason: '禁止 HTTPS 或本地 HTML 插件导航至本机回环 HTTP 服务（localhost / 127.0.0.1）。'
        }
      }
      if (new URL(target.resolvedEntryUrl).origin !== new URL(expected.resolvedEntryUrl).origin) {
        return {
          allowed: false,
          pluginId: plugin.id,
          reason: '本地回环 HTTP 插件仅允许在已注册同源地址内导航。'
        }
      }
      return { allowed: true, pluginId: plugin.id }
    }

    // target.kind === 'https': require registered HTTPS plugin pinned to its registered origin
    if (expected.kind !== 'https') {
      return {
        allowed: false,
        pluginId: plugin.id,
        reason: '仅已注册 HTTPS 插件允许在同源地址内导航，禁止本地或回环插件跳往外部 HTTPS 页面。'
      }
    }
    if (new URL(target.resolvedEntryUrl).origin !== new URL(expected.resolvedEntryUrl).origin) {
      return {
        allowed: false,
        pluginId: plugin.id,
        reason: 'HTTPS 插件仅允许在已注册同源地址内导航。'
      }
    }

    return { allowed: true, pluginId: plugin.id }
  }

  private ensureRuntimeRecord(plugin: GlobalPlugin): InternalRuntimeRecord {
    const existing = this.runtimeStates.get(plugin.id)
    if (existing) {
      if (!plugin.enabled && existing.status !== 'disabled') {
        const updated: InternalRuntimeRecord = {
          status: 'disabled',
          lastActivatedAt: existing.lastActivatedAt,
          hibernatedAt: existing.hibernatedAt
        }
        this.runtimeStates.set(plugin.id, updated)
        return updated
      }
      if (plugin.enabled && existing.status === 'disabled') {
        const updated: InternalRuntimeRecord = {
          status: 'hibernated',
          lastActivatedAt: existing.lastActivatedAt,
          hibernatedAt: existing.hibernatedAt
        }
        this.runtimeStates.set(plugin.id, updated)
        return updated
      }
      return existing
    }

    const initial: InternalRuntimeRecord = {
      status: plugin.enabled ? 'hibernated' : 'disabled',
      lastActivatedAt: null,
      hibernatedAt: null
    }
    this.runtimeStates.set(plugin.id, initial)
    return initial
  }

  private buildStateSnapshot(plugin: GlobalPlugin): GlobalPluginState {
    const record = this.ensureRuntimeRecord(plugin)
    let resolvedEntryUrl = ''
    try {
      resolvedEntryUrl = validatePluginEntryUrlOrPath(plugin.entryUrlOrPath).resolvedEntryUrl
    } catch {
      resolvedEntryUrl = ''
    }

    return {
      pluginId: plugin.id,
      status: plugin.enabled ? record.status : 'disabled',
      partition: buildPluginPartition(plugin.id),
      resolvedEntryUrl,
      lastActivatedAt: record.lastActivatedAt,
      hibernatedAt: record.hibernatedAt
    }
  }

  private validatePluginName(raw: string): string {
    if (typeof raw !== 'string') {
      throw new Error('插件名称不能为空。')
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new Error('插件名称不能为空。')
    }
    if (trimmed.length > MAX_PLUGIN_NAME_LENGTH) {
      throw new Error(`插件名称不能超过 ${MAX_PLUGIN_NAME_LENGTH} 个字符。`)
    }
    return trimmed
  }

  private normalizePluginIcon(raw?: string): string {
    if (typeof raw !== 'string') return 'plug'
    const trimmed = raw.trim()
    if (!trimmed) return 'plug'
    if (trimmed.length > MAX_PLUGIN_ICON_LENGTH) {
      throw new Error(`插件图标标识不能超过 ${MAX_PLUGIN_ICON_LENGTH} 个字符。`)
    }
    return trimmed
  }

  private validateSortOrder(value: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('sortOrder 必须为非负整数。')
    }
    return Math.floor(value)
  }
}
