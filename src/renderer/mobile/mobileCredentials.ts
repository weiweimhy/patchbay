import { normalizeGatewayBaseUrl } from '@shared/gatewayUrl'
export { normalizeGatewayBaseUrl } from '@shared/gatewayUrl'
import type { GatewayHealthPayload, PairExchangeResponse, RemoteDeviceKind } from '@shared/gateway'

export const MOBILE_CREDENTIAL_STORAGE_KEY = 'patchbay.remote.mobileCredential.v1'
export const MOBILE_RECENT_HOSTS_STORAGE_KEY = 'patchbay.remote.mobileRecentHosts.v1'
export const MAX_RECENT_MOBILE_HOSTS = 6

export interface StoredMobileCredential {
  baseUrl: string
  deviceId: string
  deviceName: string
  token: string
  pairedAt: number
}

/** Sanitized recent host entry persisted on mobile pairing screen (strictly zero tokens/secrets). */
export interface RecentMobileHost {
  alias: string
  baseUrl: string
  deviceName: string
  lastUsedAt: number
}

export interface ParsedPairingQrPayload {
  v: 1
  baseUrl: string
  code: string
  expiresAt: number
}

export interface MobilePairingCodeState {
  normalized: string
  formatted: string
  charCount: number
  maxChars: 8
  isValid: boolean
  hasInvalidChars: boolean
  ambiguousChars: string[]
  otherInvalidChars: string[]
  status: 'empty' | 'incomplete' | 'invalid-chars' | 'valid'
  message: string
}

export interface GatewayHealthCheckResult {
  ok: boolean
  baseUrl: string
  latencyMs: number
  version?: string
  protocolVersion?: number
  hostEpochId?: string
  error?: string
}

const PAIRING_CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/
const PAIRING_CODE_CHAR_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]$/
const AMBIGUOUS_PAIRING_CHARS = new Set(['0', '1', 'I', 'L', 'O'])
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?(?:\/.*)?$/i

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
 * Formats user typing into uppercase `XXXX-XXXX` (max 8 normalized chars)
 * while preserving illegal characters so inline validation can immediately point them out.
 */
export function formatPairingCodeInput(raw: string): string {
  const clean = normalizePairingCode(raw).slice(0, 8)
  if (clean.length > 4) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`
  }
  return clean
}

export function getMobilePairingCodeState(raw: string): MobilePairingCodeState {
  const normalized = normalizePairingCode(raw).slice(0, 8)
  const formatted = formatPairingCodeInput(normalized)
  const charCount = normalized.length
  const ambiguousSet = new Set<string>()
  const otherInvalidSet = new Set<string>()

  for (const ch of normalized) {
    if (!PAIRING_CODE_CHAR_RE.test(ch)) {
      if (AMBIGUOUS_PAIRING_CHARS.has(ch)) {
        ambiguousSet.add(ch)
      } else {
        otherInvalidSet.add(ch)
      }
    }
  }

  const ambiguousChars = [...ambiguousSet]
  const otherInvalidChars = [...otherInvalidSet]
  const hasInvalidChars = ambiguousChars.length > 0 || otherInvalidChars.length > 0
  const valid = isValidPairingCode(normalized)

  if (charCount === 0) {
    return {
      normalized,
      formatted,
      charCount: 0,
      maxChars: 8,
      isValid: false,
      hasInvalidChars: false,
      ambiguousChars: [],
      otherInvalidChars: [],
      status: 'empty',
      message: '0/8 · 不含易混淆字符 0/1/I/L/O'
    }
  }

  if (hasInvalidChars) {
    const parts: string[] = []
    if (ambiguousChars.length > 0) {
      parts.push(`含易混淆字符 ${ambiguousChars.join('/')}（配对码不含 0/1/I/L/O）`)
    }
    if (otherInvalidChars.length > 0) {
      parts.push(`含非法字符 ${otherInvalidChars.join('')}`)
    }
    return {
      normalized,
      formatted,
      charCount,
      maxChars: 8,
      isValid: false,
      hasInvalidChars: true,
      ambiguousChars,
      otherInvalidChars,
      status: 'invalid-chars',
      message: `${charCount}/8 · ${parts.join('；')}`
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
      ambiguousChars: [],
      otherInvalidChars: [],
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
    ambiguousChars: [],
    otherInvalidChars: [],
    status: 'incomplete',
    message: `${charCount}/8`
  }
}

/**
 * Smartly completes missing protocol for user-entered host addresses:
 * - Loopback hosts (localhost / 127.0.0.1 / [::1]) default to `http://`
 * - Remote hosts default to `https://`
 * - Explicit schemes are preserved untouched.
 */
export function completeGatewayBaseUrl(raw: string): string {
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

export function detectMixedContentWarning(
  targetBaseUrl: string,
  pageProtocol?: string
): string | null {
  const proto =
    pageProtocol ??
    (typeof window !== 'undefined' && typeof window.location?.protocol === 'string'
      ? window.location.protocol
      : '')
  if (proto.toLowerCase() !== 'https:') return null
  const completed = completeGatewayBaseUrl(targetBaseUrl)
  if (!completed) return null
  try {
    const parsed = new URL(completed)
    if (parsed.protocol === 'http:') {
      return '当前页面通过 HTTPS 访问，浏览器 Mixed Content 安全策略可能拦截 HTTP 网关请求；请优先使用 Tailscale HTTPS、Cloudflare Tunnel 或带 TLS 的隧道地址。'
    }
  } catch {
    return null
  }
  return null
}

export function deriveMobileHostAlias(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl)
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]') {
      return parsed.port ? `回环主机 (${parsed.hostname}:${parsed.port})` : '本机回环主机'
    }
    return parsed.host || parsed.hostname
  } catch {
    return baseUrl.trim() || '远程主机'
  }
}

export function loadRecentMobileHosts(
  storage?: Pick<Storage, 'getItem'> | null
): RecentMobileHost[] {
  const target =
    storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage
  if (!target) return []
  try {
    const raw = target.getItem(MOBILE_RECENT_HOSTS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const valid: RecentMobileHost[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Partial<RecentMobileHost>
      if (typeof rec.baseUrl !== 'string') continue
      let normalizedUrl: string
      try {
        normalizedUrl = normalizeGatewayBaseUrl(rec.baseUrl)
      } catch {
        continue
      }
      if (seen.has(normalizedUrl)) continue
      seen.add(normalizedUrl)
      const alias =
        typeof rec.alias === 'string' && rec.alias.trim()
          ? rec.alias.trim().slice(0, 64)
          : deriveMobileHostAlias(normalizedUrl)
      const deviceName =
        typeof rec.deviceName === 'string' && rec.deviceName.trim()
          ? rec.deviceName.trim().slice(0, 160)
          : detectDefaultDeviceName()
      const lastUsedAt =
        typeof rec.lastUsedAt === 'number' && Number.isFinite(rec.lastUsedAt)
          ? rec.lastUsedAt
          : 0
      valid.push({ alias, baseUrl: normalizedUrl, deviceName, lastUsedAt })
    }
    return valid
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.alias.localeCompare(b.alias))
      .slice(0, MAX_RECENT_MOBILE_HOSTS)
  } catch {
    return []
  }
}

export function saveRecentMobileHost(
  entry: { baseUrl: string; deviceName: string; alias?: string; lastUsedAt?: number },
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): RecentMobileHost[] {
  const normalizedUrl = normalizeGatewayBaseUrl(completeGatewayBaseUrl(entry.baseUrl))
  const sanitized: RecentMobileHost = {
    alias:
      entry.alias && entry.alias.trim()
        ? entry.alias.trim().slice(0, 64)
        : deriveMobileHostAlias(normalizedUrl),
    baseUrl: normalizedUrl,
    deviceName: entry.deviceName.trim().slice(0, 160) || detectDefaultDeviceName(),
    lastUsedAt: entry.lastUsedAt ?? Date.now()
  }
  const existing = loadRecentMobileHosts(storage)
  const merged = [sanitized, ...existing.filter((item) => item.baseUrl !== normalizedUrl)]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.alias.localeCompare(b.alias))
    .slice(0, MAX_RECENT_MOBILE_HOSTS)

  const target =
    storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage
  if (target) {
    try {
      target.setItem(MOBILE_RECENT_HOSTS_STORAGE_KEY, JSON.stringify(merged))
    } catch {
      // Ignore storage quota or private-browsing write restriction
    }
  }
  return merged
}

export function removeRecentMobileHost(
  baseUrl: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): RecentMobileHost[] {
  const existing = loadRecentMobileHosts(storage)
  const next = existing.filter((item) => item.baseUrl !== baseUrl)
  const target =
    storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage
  if (target) {
    try {
      target.setItem(MOBILE_RECENT_HOSTS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage errors
    }
  }
  return next
}

export async function probeGatewayHealth(
  rawBaseUrl: string,
  fetchImpl?: typeof fetch,
  timeoutMs = 6000
): Promise<GatewayHealthCheckResult> {
  const startedAt = Date.now()
  let baseUrl: string
  try {
    baseUrl = normalizeGatewayBaseUrl(completeGatewayBaseUrl(rawBaseUrl))
  } catch (err) {
    return {
      ok: false,
      baseUrl: rawBaseUrl.trim(),
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: err instanceof Error ? err.message : String(err)
    }
  }

  const doFetch = fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== 'function') {
    return {
      ok: false,
      baseUrl,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: '当前环境缺少 fetch 实现，无法测试连通性'
    }
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer =
    controller && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort()
        }, timeoutMs)
      : null

  try {
    const response = await doFetch(`${baseUrl}/api/health`, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: controller?.signal
    })
    const latencyMs = Math.max(0, Date.now() - startedAt)
    if (response.status === 403) {
      return {
        ok: false,
        baseUrl,
        latencyMs,
        error: '网关拒绝了当前来源（HTTP 403），请核对主机隧道入口地址设置'
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        baseUrl,
        latencyMs,
        error: `网关返回异常状态（HTTP ${response.status}）`
      }
    }
    const payload = (await response.json()) as Partial<GatewayHealthPayload>
    if (!payload || payload.ok !== true || payload.service !== 'patchbay-gateway') {
      return {
        ok: false,
        baseUrl,
        latencyMs,
        error: '目标服务响应格式不匹配 Patchbay 网关（请核对地址与端口）'
      }
    }
    return {
      ok: true,
      baseUrl,
      latencyMs,
      version: typeof payload.version === 'string' ? payload.version : undefined,
      protocolVersion:
        typeof payload.protocolVersion === 'number' ? payload.protocolVersion : undefined,
      hostEpochId: typeof payload.hostEpochId === 'string' ? payload.hostEpochId : undefined
    }
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt)
    const aborted =
      err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message))
    return {
      ok: false,
      baseUrl,
      latencyMs,
      error: aborted
        ? `连接超时（>${Math.round(timeoutMs / 1000)}s），请检查主机网关或隧道状态`
        : `无法连通主机网关：${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    if (timer !== null) clearTimeout(timer)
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
  const expiresAt = typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) ? obj.expiresAt : 0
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

export function detectDefaultDeviceName(userAgent?: string): string {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '')
  if (/iPhone/i.test(ua)) return 'iPhone / PWA'
  if (/iPad/i.test(ua)) return 'iPad / PWA'
  if (/Android/i.test(ua)) {
    if (/EdgA|Edg/i.test(ua)) return 'Android Edge / PWA'
    if (/Chrome/i.test(ua)) return 'Android Chrome / PWA'
    return 'Android / PWA'
  }
  if (/Macintosh/i.test(ua)) return 'Mac Browser / PWA'
  if (/Windows/i.test(ua)) return 'Windows Browser / PWA'
  return 'Mobile Browser / PWA'
}

export function loadStoredMobileCredential(
  storage?: Pick<Storage, 'getItem'> | null
): StoredMobileCredential | null {
  const target = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage
  if (!target) return null
  try {
    const raw = target.getItem(MOBILE_CREDENTIAL_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredMobileCredential>
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.baseUrl !== 'string' ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.deviceName !== 'string' ||
      typeof parsed.token !== 'string' ||
      !parsed.token.startsWith('pb_dev_')
    ) {
      return null
    }
    return {
      baseUrl: normalizeGatewayBaseUrl(parsed.baseUrl),
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName,
      token: parsed.token,
      pairedAt: typeof parsed.pairedAt === 'number' ? parsed.pairedAt : Date.now()
    }
  } catch {
    return null
  }
}

export function saveStoredMobileCredential(
  cred: StoredMobileCredential,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  const target = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage
  if (!target) return
  try {
    target.setItem(MOBILE_CREDENTIAL_STORAGE_KEY, JSON.stringify(cred))
  } catch {
    // Ignore storage quota or private-browsing write restriction
  }
}

export function clearStoredMobileCredential(storage?: Pick<Storage, 'removeItem'> | null): void {
  const target = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage
  if (!target) return
  try {
    target.removeItem(MOBILE_CREDENTIAL_STORAGE_KEY)
  } catch {
    // Ignore storage error
  }
}

export const PAIRING_EXCHANGE_TIMEOUT_MS = 12_000

export interface ExchangePairingInput {
  baseUrl: string
  code: string
  deviceName: string
  deviceKind?: RemoteDeviceKind
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export async function exchangePairingCode(input: ExchangePairingInput): Promise<PairExchangeResponse> {
  const baseUrl = normalizeGatewayBaseUrl(input.baseUrl)
  const code = normalizePairingCode(input.code)
  const deviceName = input.deviceName.trim()
  const deviceKind: RemoteDeviceKind = input.deviceKind ?? 'mobile-pwa'
  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs >= 0
      ? input.timeoutMs
      : PAIRING_EXCHANGE_TIMEOUT_MS

  if (!PAIRING_CODE_RE.test(code)) {
    throw new Error('请输入有效的 8 位配对码')
  }
  if (!deviceName || deviceName.length > 160) {
    throw new Error('请输入 1–160 字符以内的设备名称')
  }

  const doFetch = input.fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== 'function') {
    throw new Error('当前环境缺少 fetch 实现，无法发起配对请求')
  }

  const endpoint = `${baseUrl}/api/pair/exchange`
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer =
    controller && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort()
        }, timeoutMs)
      : null

  let response: Response
  try {
    response = await doFetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json'
      },
      cache: 'no-store',
      signal: controller?.signal,
      body: JSON.stringify({
        code,
        deviceName,
        deviceKind
      })
    })
  } catch (err) {
    const aborted =
      (controller?.signal.aborted ?? false) ||
      (err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message)))
    if (aborted) {
      const secs = Math.max(1, Math.round(timeoutMs / 1000))
      throw new Error(`配对请求超时（>${secs}s），请检查主机网关或隧道状态后重试`)
    }
    throw new Error(
      `无法连接主机网关（${baseUrl}）：${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    if (timer !== null) clearTimeout(timer)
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
