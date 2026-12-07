import type { EngineId, UnifiedMode } from '@shared/events'
import type { RemoteAuditEntry, RemoteGatewayConfig } from '@shared/gateway'
import type {
  AutoCompactOverride,
  CacheCategoryUsage,
  CacheStats,
  DesktopCloseBehavior,
  ExternalIdePresetId,
  PatchbaySettings,
  TtlPolicyConfig
} from '@shared/types'
import { formatArgsTemplateLines, parseArgsTemplateLines } from './externalIdeHelpers'

export const MIN_AUTO_COMPACT_TOKENS = 1_000
export const MAX_AUTO_COMPACT_TOKENS = 10_000_000
export const MIN_AUTO_COMPACT_RATIO_PCT = 10
export const MAX_AUTO_COMPACT_RATIO_PCT = 100
export const MIN_GATEWAY_PORT = 1024
export const MAX_GATEWAY_PORT = 65535
export const MIN_WATCHDOG_STALL_SECONDS = 30
export const MAX_WATCHDOG_STALL_SECONDS = 600

export interface SettingsDraftSnapshot {
  defaultEngine: EngineId
  defaultModel: string
  defaultMode: UnifiedMode
  svnPath: string
  idePreset: ExternalIdePresetId
  ideExecutablePath: string
  ideArgsText: string
  compactEnabled: boolean
  maxTokens: string
  contextRatio: string
  overridesText: string
  closeBehavior: DesktopCloseBehavior
  trayEnabled: boolean
  notifEnabled: boolean
  notifOnApproval: boolean
  notifOnCompleted: boolean
  notifOnError: boolean
  notifSoundEnabled: boolean
  notifDnd: boolean
  watchdogEnabled: boolean
  watchdogStallSeconds: string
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
  forceApproval: boolean
  allowDiscard: boolean
  allowTerminal: boolean
  allowIde: boolean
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

export function buildSettingsDraftFromSettings(settings: PatchbaySettings): SettingsDraftSnapshot {
  const desktop = settings.desktop
  const notif = desktop?.notifications
  const watchdog = settings.watchdog
  return {
    defaultEngine: settings.defaultEngine,
    defaultModel: settings.defaultModel ?? '',
    defaultMode: settings.defaultMode,
    svnPath: settings.svnPath ?? '',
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
    notifEnabled: notif?.enabled ?? true,
    notifOnApproval: notif?.onApproval ?? true,
    notifOnCompleted: notif?.onCompleted ?? true,
    notifOnError: notif?.onError ?? true,
    notifSoundEnabled: notif?.soundEnabled ?? false,
    notifDnd: notif?.dnd ?? false,
    watchdogEnabled: watchdog?.enabled ?? true,
    watchdogStallSeconds: String(watchdog?.stallThresholdSeconds ?? 90)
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

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep)
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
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
    baseline.notifEnabled !== current.notifEnabled ||
    baseline.notifOnApproval !== current.notifOnApproval ||
    baseline.notifOnCompleted !== current.notifOnCompleted ||
    baseline.notifOnError !== current.notifOnError ||
    baseline.notifSoundEnabled !== current.notifSoundEnabled ||
    baseline.notifDnd !== current.notifDnd ||
    baseline.watchdogEnabled !== current.watchdogEnabled ||
    baseline.watchdogStallSeconds.trim() !== current.watchdogStallSeconds.trim()
  const svnChanged = baseline.svnPath.trim() !== current.svnPath.trim()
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
  const trimmed = raw.trim()
  if (!trimmed) {
    return { valid: true, normalized: null, error: null }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return {
      valid: false,
      normalized: null,
      error: '隧道入口地址格式无效，请输入完整的 https:// 或 http:// URL。'
    }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      valid: false,
      normalized: null,
      error: '隧道入口地址仅支持 https:// 或 http:// 协议。'
    }
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: null,
      error: '隧道入口地址不允许携带内嵌账号密码凭据。'
    }
  }
  return {
    valid: true,
    normalized: parsed.href.replace(/\/+$/, ''),
    error: null
  }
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

export function isGatewayDraftDirty(
  baseline: RemoteGatewayConfig,
  draft: GatewayDraftSnapshot
): boolean {
  if (draft.portInput.trim() !== String(baseline.port)) return true
  const baseUrl = (baseline.publicBaseUrl ?? '').trim().replace(/\/+$/, '')
  const curUrl = draft.publicBaseUrlInput.trim().replace(/\/+$/, '')
  if (baseUrl !== curUrl) return true
  if (draft.forceApproval !== baseline.forceApprovalForRemote) return true
  if (draft.allowDiscard !== baseline.allowRemoteDiscard) return true
  if (draft.allowTerminal !== baseline.allowRemoteTerminal) return true
  if (draft.allowIde !== baseline.allowRemoteExternalIde) return true
  return false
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
