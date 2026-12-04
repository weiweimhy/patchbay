import type { PairExchangeResponse, RemoteDeviceKind } from '@shared/gateway'

export const MOBILE_CREDENTIAL_STORAGE_KEY = 'patchbay.remote.mobileCredential.v1'

export interface StoredMobileCredential {
  baseUrl: string
  deviceId: string
  deviceName: string
  token: string
  pairedAt: number
}

export interface ParsedPairingQrPayload {
  v: 1
  baseUrl: string
  code: string
  expiresAt: number
}

const PAIRING_CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/

export function normalizeGatewayBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('请输入主机网关地址')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('主机网关地址格式无效，请包含 http:// 或 https://')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的网关协议：${parsed.protocol}（仅支持 http:// 或 https://）`)
  }
  // Never keep query/hash/credentials in baseUrl (Security invariant T3)
  parsed.username = ''
  parsed.password = ''
  parsed.search = ''
  parsed.hash = ''
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${normalizedPath}`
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

export interface ExchangePairingInput {
  baseUrl: string
  code: string
  deviceName: string
  deviceKind?: RemoteDeviceKind
  fetchImpl?: typeof fetch
}

export async function exchangePairingCode(input: ExchangePairingInput): Promise<PairExchangeResponse> {
  const baseUrl = normalizeGatewayBaseUrl(input.baseUrl)
  const code = normalizePairingCode(input.code)
  const deviceName = input.deviceName.trim()
  const deviceKind: RemoteDeviceKind = input.deviceKind ?? 'mobile-pwa'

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
  let response: Response
  try {
    response = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      cache: 'no-store',
      body: JSON.stringify({
        code,
        deviceName,
        deviceKind
      })
    })
  } catch (err) {
    throw new Error(
      `无法连接主机网关（${baseUrl}）：${err instanceof Error ? err.message : String(err)}`
    )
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
