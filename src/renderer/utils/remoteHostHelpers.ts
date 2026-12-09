import { normalizeGatewayBaseUrl } from '@shared/gatewayUrl'
export { normalizeGatewayBaseUrl } from '@shared/gatewayUrl'
import type {
  PairExchangeResponse,
  RemoteDeviceKind,
  RemoteEffectivePolicy,
  TransportMode,
  WsConnectionState,
  WsSnapshotSyncEvent
} from '@shared/gateway'

export const REMOTE_HOST_PROFILES_STORAGE_KEY = 'patchbay.remote.hostProfiles.v1'
export const MAX_SAVED_REMOTE_HOSTS = 12
export const PAIR_EXCHANGE_TIMEOUT_MS = 12_000

const PAIRING_CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/
const PAIRING_CODE_ALLOWED_CHARS_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]*$/
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?(?:\/.*)?$/i

/**
 * Smartly completes missing protocol for user-entered host addresses:
 * - Loopback hosts (localhost / 127.0.0.1 / [::1]) default to `http://`
 * - Remote hosts default to `https://`
 * - Explicit schemes are preserved untouched.
 */
export function completeRemoteHostBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (EXPLICIT_SCHEME_RE.test(trimmed)) {
    return trimmed
  }
  const cleanHost = trimmed.replace(/^\/+/, '')
  if (!cleanHost) return ''
  if (LOOPBACK_HOST_RE.test(cleanHost)) {
    const normalizedIpv6 = cleanHost.startsWith('::1') ? `[::1]${cleanHost.slice(3)}` : cleanHost
    return `http://${normalizedIpv6}`
  }
  return `https://${cleanHost}`
}

export interface PairingCodeValidationState {
  normalized: string
  formatted: string
  charCount: number
  maxChars: 8
  isValid: boolean
  hasInvalidChars: boolean
  status: 'empty' | 'incomplete' | 'invalid-chars' | 'valid'
  message: string
}

export interface RemoteStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export interface ParsedPairingQrPayload {
  v: 1
  baseUrl: string
  code: string
  expiresAt: number
}

export interface ExchangePairingInput {
  baseUrl: string
  code: string
  deviceName: string
  deviceKind?: RemoteDeviceKind
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface SavedRemoteHostProfile {
  id: string
  alias: string
  baseUrl: string
  deviceId: string
  deviceName: string
  token: string
  pairedAt: number
  lastConnectedAt: number | null
}

export interface RemoteCapabilityFlags {
  isRemote: boolean
  canUseAutoMode: boolean
  autoModeReason: string | null
  canUseTurboMode: boolean
  turboModeReason: string | null
  canDiscardOrRevert: boolean
  discardReason: string | null
  canCommitVcs: boolean
  commitVcsReason: string | null
  canUseTerminal: boolean
  terminalReason: string | null
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  canModifyHostSettings: boolean
  hostSettingsReason: string | null
  canManageHostProjects: boolean
  hostProjectsReason: string | null
  canDeleteResources: boolean
  deleteResourcesReason: string | null
  canSaveExportToHostDisk: boolean
  saveExportToHostDiskReason: string | null
  canUseLocalPluginWebview: boolean
  localPluginWebviewReason: string | null
}

export type HostBannerTone = 'hidden' | 'info' | 'warn' | 'danger' | 'success'

export interface RemoteSyncFeedback {
  kind: 'replaying' | 'caught-up' | 'snapshot-aligned'
  message: string
  timestamp: number
  reason?: WsSnapshotSyncEvent['reason']
}

export interface HostConnectionBannerState {
  visible: boolean
  tone: HostBannerTone
  headline: string
  detail: string
  showReconnectNow: boolean
  showSwitchLocal: boolean
  showRepairAction: boolean
  retryInSeconds: number | null
}

function getDefaultStorage(): RemoteStorageLike | null {
  const candidate = (globalThis as { localStorage?: unknown }).localStorage
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as RemoteStorageLike).getItem === 'function' &&
    typeof (candidate as RemoteStorageLike).setItem === 'function'
  ) {
    return candidate as RemoteStorageLike
  }
  return null
}

export function normalizePairingCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '').toUpperCase()
}

export function isValidPairingCode(raw: string): boolean {
  return PAIRING_CODE_RE.test(normalizePairingCode(raw))
}

export function formatPairingCodeDisplay(raw: string): string {
  const clean = normalizePairingCode(raw)
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`
  }
  return clean
}

/**
 * Formats user typing into uppercase `XXXX-XXXX` (max 8 normalized characters)
 * while preserving illegal characters so inline validation can immediately point them out.
 */
export function formatPairingCodeInput(raw: string): string {
  const clean = normalizePairingCode(raw).slice(0, 8)
  if (clean.length > 4) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`
  }
  return clean
}

export function getPairingCodeValidationState(raw: string): PairingCodeValidationState {
  const normalized = normalizePairingCode(raw).slice(0, 8)
  const formatted = formatPairingCodeInput(normalized)
  const charCount = normalized.length
  const hasInvalidChars = !PAIRING_CODE_ALLOWED_CHARS_RE.test(normalized)
  const valid = isValidPairingCode(normalized)

  if (charCount === 0) {
    return {
      normalized,
      formatted,
      charCount: 0,
      maxChars: 8,
      isValid: false,
      hasInvalidChars: false,
      status: 'empty',
      message: '0/8'
    }
  }
  if (hasInvalidChars) {
    return {
      normalized,
      formatted,
      charCount,
      maxChars: 8,
      isValid: false,
      hasInvalidChars: true,
      status: 'invalid-chars',
      message: `${charCount}/8 · 含无效字符（不含 0/1/I/L/O）`
    }
  }
  if (valid) {
    return {
      normalized,
      formatted,
      charCount,
      maxChars: 8,
      isValid: true,
      hasInvalidChars: false,
      status: 'valid',
      message: '✓ 8/8 格式有效'
    }
  }
  return {
    normalized,
    formatted,
    charCount,
    maxChars: 8,
    isValid: false,
    hasInvalidChars: false,
    status: 'incomplete',
    message: `${charCount}/8`
  }
}

export function parsePairingQrPayload(
  raw: string,
  now = Date.now()
): { ok: true; payload: ParsedPairingQrPayload } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: '二维码载荷不能为空' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: '无法解析二维码载荷，请粘贴主机生成的完整 JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '二维码载荷格式无效' }
  }
  const obj = parsed as Record<string, unknown>
  if (obj.v !== 1) {
    return { ok: false, error: `不支持的配对载荷版本：${String(obj.v ?? 'unknown')}` }
  }
  if (typeof obj.baseUrl !== 'string' || typeof obj.code !== 'string') {
    return { ok: false, error: '二维码载荷缺少 baseUrl 或 code 字段' }
  }
  let baseUrl: string
  try {
    baseUrl = normalizeGatewayBaseUrl(obj.baseUrl)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '网关地址无效' }
  }
  const code = normalizePairingCode(obj.code)
  if (!PAIRING_CODE_RE.test(code)) {
    return { ok: false, error: '配对码格式无效（应为 8 位 Crockford Base32 字符）' }
  }
  const expiresAt =
    typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) ? obj.expiresAt : 0
  if (expiresAt > 0 && now >= expiresAt) {
    return { ok: false, error: '该一次性配对码已过期，请在主机端重新生成' }
  }
  return {
    ok: true,
    payload: {
      v: 1,
      baseUrl,
      code,
      expiresAt
    }
  }
}

export async function exchangePairingCode(input: ExchangePairingInput, desktopPair?: (base: string, code: string, name: string) => Promise<Response>): Promise<PairExchangeResponse> {
  const baseUrl = normalizeGatewayBaseUrl(input.baseUrl)
  const code = normalizePairingCode(input.code)
  const deviceName = input.deviceName.trim()
  const deviceKind: RemoteDeviceKind = input.deviceKind ?? 'remote-desktop'

  if (!PAIRING_CODE_RE.test(code)) {
    throw new Error('请输入有效的 8 位配对码')
  }
  if (!deviceName || deviceName.length > 160) {
    throw new Error('请输入 1–160 字符以内的设备名称')
  }

  const doFetch: typeof fetch = input.fetchImpl ?? (desktopPair
    ? () => desktopPair(baseUrl, code, deviceName)
    : globalThis.fetch)
  if (typeof doFetch !== 'function') {
    throw new Error('当前环境缺少 fetch 实现，无法发起配对请求')
  }

  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : PAIR_EXCHANGE_TIMEOUT_MS

  const endpoint = `${baseUrl}/api/pair/exchange`
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | null = null
  let timedOut = false
  let response: Response
  try {
    const fetchPromise = doFetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: controller?.signal,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
      },
      body: JSON.stringify({
        code,
        deviceName,
        deviceKind
      })
    })
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        try {
          controller?.abort()
        } catch {
          // Ignore abort errors
        }
        reject(
          new Error(
            `连接主机网关超时（${Math.max(1, Math.round(timeoutMs / 1000))}s），请检查隧道地址或网络连通性。`
          )
        )
      }, timeoutMs)
    })
    response = await Promise.race([fetchPromise, timeoutPromise])
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `连接主机网关超时（${Math.max(1, Math.round(timeoutMs / 1000))}s），请检查隧道地址或网络连通性。`
      )
    }
    throw new Error(
      `无法连接主机网关（${baseUrl}）：${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  if (response.status === 429) {
    throw new Error('配对失败次数过多，网关已触发限流冷却，请 60 秒后在主机端重新生成配对码')
  }
  if (response.status === 401) {
    throw new Error('配对码无效、已过期或已被使用，请在主机端重新生成')
  }
  if (response.status === 403) {
    throw new Error('主机网关拒绝了当前访问来源（Origin 未被允许），请核对主机隧道入口地址配置')
  }
  if (!response.ok) {
    throw new Error(`配对请求失败（HTTP ${response.status}）`)
  }

  const data = (await response.json()) as Partial<PairExchangeResponse>
  if (
    !data ||
    typeof data.deviceId !== 'string' ||
    typeof data.token !== 'string' ||
    !data.token.startsWith('pb_dev_') ||
    typeof data.hostEpochId !== 'string' ||
    !data.policy
  ) {
    throw new Error('主机网关返回了无效的配对响应')
  }

  return data as PairExchangeResponse
}

export function detectDefaultDesktopDeviceName(userAgent?: string): string {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator
  const ua = userAgent ?? (typeof nav?.userAgent === 'string' ? nav.userAgent : '')
  if (/Windows/i.test(ua)) return 'Patchbay Desktop (Windows)'
  if (/Macintosh|Mac OS/i.test(ua)) return 'Patchbay Desktop (macOS)'
  if (/Linux/i.test(ua)) return 'Patchbay Desktop (Linux)'
  return 'Patchbay Desktop'
}

export function deriveDefaultHostAlias(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl)
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      return parsed.port ? `隧道主机 (${parsed.hostname}:${parsed.port})` : '本机回环隧道'
    }
    return parsed.host || parsed.hostname
  } catch {
    return baseUrl.trim() || '远程主机'
  }
}

export function sanitizeHostAlias(alias: string | undefined, baseUrl: string): string {
  const trimmed = (alias ?? '').trim()
  if (trimmed.length > 0) {
    return trimmed.slice(0, 64)
  }
  return deriveDefaultHostAlias(baseUrl).slice(0, 64)
}

function isValidProfileRecord(value: unknown): value is SavedRemoteHostProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Partial<SavedRemoteHostProfile>
  if (
    typeof rec.id !== 'string' ||
    !rec.id.trim() ||
    typeof rec.alias !== 'string' ||
    typeof rec.baseUrl !== 'string' ||
    typeof rec.deviceId !== 'string' ||
    !rec.deviceId.trim() ||
    typeof rec.deviceName !== 'string' ||
    typeof rec.token !== 'string' ||
    !rec.token.startsWith('pb_dev_')
  ) {
    return false
  }
  try {
    normalizeGatewayBaseUrl(rec.baseUrl)
    return true
  } catch {
    return false
  }
}

function sortProfiles(list: SavedRemoteHostProfile[]): SavedRemoteHostProfile[] {
  return [...list].sort((a, b) => {
    const tA = a.lastConnectedAt ?? a.pairedAt
    const tB = b.lastConnectedAt ?? b.pairedAt
    return tB - tA || a.alias.localeCompare(b.alias)
  })
}

export function loadRemoteHostProfiles(
  storage?: Pick<RemoteStorageLike, 'getItem'> | null
): SavedRemoteHostProfile[] {
  const target = storage === undefined ? getDefaultStorage() : storage
  if (!target) return []
  try {
    const raw = target.getItem(REMOTE_HOST_PROFILES_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const valid: SavedRemoteHostProfile[] = []
    for (const item of parsed) {
      if (!isValidProfileRecord(item)) continue
      const normalizedUrl = normalizeGatewayBaseUrl(item.baseUrl)
      if (seen.has(item.id)) continue
      seen.add(item.id)
      valid.push({
        id: item.id,
        alias: sanitizeHostAlias(item.alias, normalizedUrl),
        baseUrl: normalizedUrl,
        deviceId: item.deviceId,
        deviceName: item.deviceName.trim() || 'Patchbay Desktop',
        token: item.token,
        pairedAt:
          typeof item.pairedAt === 'number' && Number.isFinite(item.pairedAt)
            ? item.pairedAt
            : Date.now(),
        lastConnectedAt:
          typeof item.lastConnectedAt === 'number' && Number.isFinite(item.lastConnectedAt)
            ? item.lastConnectedAt
            : null
      })
    }
    return sortProfiles(valid).slice(0, MAX_SAVED_REMOTE_HOSTS)
  } catch {
    return []
  }
}

export function saveRemoteHostProfiles(
  profiles: SavedRemoteHostProfile[],
  storage?: Pick<RemoteStorageLike, 'setItem'> | null
): void {
  const target = storage === undefined ? getDefaultStorage() : storage
  if (!target) return
  try {
    const trimmed = sortProfiles(profiles).slice(0, MAX_SAVED_REMOTE_HOSTS)
    target.setItem(REMOTE_HOST_PROFILES_STORAGE_KEY, JSON.stringify(trimmed))
  } catch {
    // Ignore storage quota or restricted storage failures
  }
}

export function upsertRemoteHostProfile(
  profiles: SavedRemoteHostProfile[],
  next: SavedRemoteHostProfile
): SavedRemoteHostProfile[] {
  const normalizedUrl = normalizeGatewayBaseUrl(next.baseUrl)
  const sanitized: SavedRemoteHostProfile = {
    ...next,
    baseUrl: normalizedUrl,
    alias: sanitizeHostAlias(next.alias, normalizedUrl),
    deviceName: next.deviceName.trim() || 'Patchbay Desktop'
  }
  const filtered = profiles.filter(
    (p) =>
      p.id !== sanitized.id && !(p.baseUrl === sanitized.baseUrl && p.deviceId === sanitized.deviceId)
  )
  return sortProfiles([sanitized, ...filtered]).slice(0, MAX_SAVED_REMOTE_HOSTS)
}

export function removeRemoteHostProfile(
  profiles: SavedRemoteHostProfile[],
  profileId: string
): SavedRemoteHostProfile[] {
  return profiles.filter((p) => p.id !== profileId)
}

export function markRemoteHostConnected(
  profiles: SavedRemoteHostProfile[],
  profileId: string,
  now = Date.now()
): SavedRemoteHostProfile[] {
  return sortProfiles(
    profiles.map((p) => (p.id === profileId ? { ...p, lastConnectedAt: now } : p))
  )
}

export function renameRemoteHostProfile(
  profiles: SavedRemoteHostProfile[],
  profileId: string,
  alias: string
): SavedRemoteHostProfile[] {
  return profiles.map((p) =>
    p.id === profileId ? { ...p, alias: sanitizeHostAlias(alias, p.baseUrl) } : p
  )
}

/**
 * Derive UI capability flags strictly aligned with server-side RemotePolicyGuard (Spec 7.3 & 8.6).
 */
export function deriveRemoteCapabilities(
  mode: TransportMode,
  policy: RemoteEffectivePolicy | null | undefined
): RemoteCapabilityFlags {
  if (mode === 'local-ipc') {
    return {
      isRemote: false,
      canUseAutoMode: true,
      autoModeReason: null,
      canUseTurboMode: true,
      turboModeReason: null,
      canDiscardOrRevert: true,
      discardReason: null,
      canCommitVcs: true,
      commitVcsReason: null,
      canUseTerminal: true,
      terminalReason: null,
      canOpenExternalIde: true,
      externalIdeReason: null,
      canModifyHostSettings: true,
      hostSettingsReason: null,
      canManageHostProjects: true,
      hostProjectsReason: null,
      canDeleteResources: true,
      deleteResourcesReason: null,
      canSaveExportToHostDisk: true,
      saveExportToHostDiskReason: null,
      canUseLocalPluginWebview: true,
      localPluginWebviewReason: null
    }
  }

  const canUseAutoMode = Boolean(policy && !policy.forceApprovalForRemote)
  const canDiscardOrRevert = Boolean(policy?.allowRemoteDiscard)
  const canCommitVcs = Boolean(policy?.allowRemoteDiscard)
  const canUseTerminal = Boolean(
    policy?.allowRemoteTerminal && policy?.deviceKind === 'remote-desktop'
  )
  const canOpenExternalIde = Boolean(policy?.allowRemoteExternalIde)

  return {
    isRemote: true,
    canUseAutoMode,
    autoModeReason: canUseAutoMode
      ? null
      : '主机已开启「远端强制审批」，禁止在远端切换至自动执行模式',
    canUseTurboMode: false,
    turboModeReason: '远端连接模式下禁止开启完全权限模式，请在主机端操作',
    canDiscardOrRevert,
    discardReason: canDiscardOrRevert
      ? null
      : '主机远端安全策略已禁用高危 Discard / 回撤操作',
    canCommitVcs,
    commitVcsReason: canCommitVcs
      ? null
      : '主机远端安全策略已禁用远端 VCS 提交（需主机开启「允许远端回撤与提交」）',
    canUseTerminal,
    terminalReason: canUseTerminal
      ? null
      : '主机远端安全策略未开放远程终端（需在主机「设置 → 远程访问」勾选允许远端终端）',
    canOpenExternalIde,
    externalIdeReason: canOpenExternalIde
      ? null
      : '主机远端安全策略已禁用远端唤起主机外部 IDE',
    canModifyHostSettings: false,
    hostSettingsReason: '远程连接模式下主机设置仅可只读查看，禁止远端修改或执行缓存清理',
    canManageHostProjects: false,
    hostProjectsReason: '远程连接模式下禁止新增或修改主机项目目录，请在主机端操作',
    canDeleteResources: false,
    deleteResourcesReason: '远程连接模式下禁止删除主机项目、分组或会话',
    canSaveExportToHostDisk: false,
    saveExportToHostDiskReason: '远程连接模式下禁止直接写入主机磁盘，请改用「复制」导出',
    canUseLocalPluginWebview: false,
    localPluginWebviewReason:
      '远程连接模式下主机本地插件 <webview> 不可跨机代理，仅展示只读插件清单'
  }
}

export function summarizePolicyBadges(policy: RemoteEffectivePolicy | null | undefined): Array<{
  label: string
  allowed: boolean
  title: string
}> {
  if (!policy) {
    return [{ label: '策略同步中', allowed: false, title: '等待主机 auth.ok 策略握手' }]
  }
  return [
    {
      label: policy.forceApprovalForRemote ? '🔒 强制审批' : '⚡ 允许自动',
      allowed: !policy.forceApprovalForRemote,
      title: policy.forceApprovalForRemote
        ? '主机强制远端会话走审批，禁切 auto'
        : '主机允许远端切换 auto 模式'
    },
    {
      label: policy.allowRemoteDiscard ? '✓ 允许回撤' : '禁 Discard',
      allowed: policy.allowRemoteDiscard,
      title: policy.allowRemoteDiscard
        ? '主机允许远端执行 Diff Revert / VCS Discard'
        : '主机禁用远端高危 Discard / 回撤操作'
    },
    {
      label:
        policy.allowRemoteTerminal && policy.deviceKind === 'remote-desktop'
          ? '✓ 远程终端'
          : '禁终端',
      allowed: policy.allowRemoteTerminal && policy.deviceKind === 'remote-desktop',
      title:
        policy.allowRemoteTerminal && policy.deviceKind === 'remote-desktop'
          ? '主机已向远端桌面开放持久化终端'
          : '主机已禁用远端终端访问'
    },
    {
      label: policy.allowRemoteExternalIde ? '✓ 外部 IDE' : '禁外部 IDE',
      allowed: policy.allowRemoteExternalIde,
      title: policy.allowRemoteExternalIde
        ? '主机允许远端唤起主机外部 IDE'
        : '主机已禁用远端唤起外部 IDE'
    }
  ]
}

export function formatSnapshotSyncReason(reason?: WsSnapshotSyncEvent['reason']): string {
  switch (reason) {
    case 'epoch-mismatch':
      return '主机曾重启，已自动拉取全量状态快照对齐'
    case 'window-evicted':
      return '离线期间新事件超出环形缓冲窗口，已自动拉取快照对齐'
    case 'seq-ahead':
      return '检测到序号回退，已自动拉取最新快照对齐'
    default:
      return '已自动完成状态快照对齐'
  }
}

export function deriveHostConnectionBanner(input: {
  mode: TransportMode
  hostAlias?: string | null
  connectionState: WsConnectionState | null
  syncFeedback?: RemoteSyncFeedback | null
  now?: number
}): HostConnectionBannerState {
  const { mode, hostAlias, connectionState, syncFeedback, now = Date.now() } = input
  const hidden: HostConnectionBannerState = {
    visible: false,
    tone: 'hidden',
    headline: '',
    detail: '',
    showReconnectNow: false,
    showSwitchLocal: false,
    showRepairAction: false,
    retryInSeconds: null
  }

  if (mode !== 'remote-ws' || !connectionState) {
    return hidden
  }

  const label = hostAlias?.trim() || deriveDefaultHostAlias(connectionState.baseUrl)

  if (connectionState.status === 'revoked') {
    return {
      visible: true,
      tone: 'danger',
      headline: `主机「${label}」已吊销此副机凭据`,
      detail:
        connectionState.revokedReason ||
        '主机端已撤销本机设备令牌，当前连接已终止，请重新配对或切回本地工作台。',
      showReconnectNow: false,
      showSwitchLocal: true,
      showRepairAction: true,
      retryInSeconds: null
    }
  }

  if (connectionState.status === 'reconnecting') {
    const retryMs =
      connectionState.nextRetryAt !== null ? Math.max(0, connectionState.nextRetryAt - now) : null
    const retryInSeconds = retryMs !== null ? Math.ceil(retryMs / 1000) : null
    const attemptText =
      connectionState.reconnectAttempt > 0
        ? `第 ${connectionState.reconnectAttempt} 次自动重试`
        : '正在重试'
    const countdownText =
      retryInSeconds !== null && retryInSeconds > 0
        ? `（${retryInSeconds}s 后再次探测）`
        : '（正在探测主机…）'
    return {
      visible: true,
      tone: 'warn',
      headline: `主机「${label}」暂时离线 · ${attemptText}${countdownText}`,
      detail: connectionState.lastError
        ? `${connectionState.lastError}；工作台保持只读可浏览，主机恢复后将自动按 seq 增量追帧。`
        : '与主力机隧道连接中断，工作台保持可浏览状态，主机恢复后将自动按 seq 增量追帧。',
      showReconnectNow: true,
      showSwitchLocal: true,
      showRepairAction: false,
      retryInSeconds
    }
  }

  if (connectionState.status === 'connecting' || connectionState.status === 'authenticating') {
    return {
      visible: true,
      tone: 'info',
      headline:
        connectionState.status === 'authenticating'
          ? `正在与主机「${label}」进行首帧 auth.hello 鉴权…`
          : `正在连接主机「${label}」…`,
      detail: `目标地址：${connectionState.baseUrl}`,
      showReconnectNow: false,
      showSwitchLocal: true,
      showRepairAction: false,
      retryInSeconds: null
    }
  }

  if (connectionState.status === 'error' || connectionState.status === 'disconnected') {
    return {
      visible: true,
      tone: 'danger',
      headline: `主机「${label}」连接中断`,
      detail: connectionState.lastError || '无法维持与主机的 WebSocket 会话，请检查隧道或重新配对。',
      showReconnectNow: true,
      showSwitchLocal: true,
      showRepairAction: true,
      retryInSeconds: null
    }
  }

  if (connectionState.status === 'connected' && syncFeedback) {
    return {
      visible: true,
      tone: syncFeedback.kind === 'replaying' ? 'info' : 'success',
      headline:
        syncFeedback.kind === 'replaying'
          ? `主机「${label}」已恢复，正在按 seq 增量追帧…`
          : `主机「${label}」已恢复连接`,
      detail: syncFeedback.message,
      showReconnectNow: false,
      showSwitchLocal: false,
      showRepairAction: false,
      retryInSeconds: null
    }
  }

  return hidden
}
