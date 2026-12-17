import { isLoopbackHostname, normalizeGatewayBaseUrl } from '@shared/gatewayUrl'
export { normalizeGatewayBaseUrl } from '@shared/gatewayUrl'
import {
  AMBIGUOUS_PAIRING_CHARS,
  completeGatewayBaseUrl,
  formatPairingCodeInput,
  isValidPairingCode,
  normalizePairingCode,
  PAIRING_CODE_CHAR_RE
} from '@shared/pairing'
export {
  completeGatewayBaseUrl,
  formatPairingCodeDisplay,
  formatPairingCodeInput,
  isValidPairingCode,
  normalizePairingCode,
  parsePairingQrPayload,
  resolveEditedGatewayHostUrl as resolveEditedMobileHostUrl,
  type EditedGatewayHostUrlDecision as EditedMobileHostUrlDecision,
  type ParsedPairingQrPayload
} from '@shared/pairing'
import { resolveBrowserStorage } from '../utils/browserStorage'
export {
  exchangePairingCode,
  PAIRING_EXCHANGE_TIMEOUT_MS,
  type ExchangePairingInput
} from '../utils/pairingClient'
import type { GatewayHealthPayload } from '@shared/gateway'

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
    if (isLoopbackHostname(parsed.hostname)) {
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
  const target = resolveBrowserStorage(storage)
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

  const target = resolveBrowserStorage(storage)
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
  const target = resolveBrowserStorage(storage)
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
  const target = resolveBrowserStorage(storage)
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
  const target = resolveBrowserStorage(storage)
  if (!target) return
  try {
    target.setItem(MOBILE_CREDENTIAL_STORAGE_KEY, JSON.stringify(cred))
  } catch {
    // Ignore storage quota or private-browsing write restriction
  }
}

export function clearStoredMobileCredential(storage?: Pick<Storage, 'removeItem'> | null): void {
  const target = resolveBrowserStorage(storage)
  if (!target) return
  try {
    target.removeItem?.(MOBILE_CREDENTIAL_STORAGE_KEY)
  } catch {
    // Ignore storage error
  }
}
