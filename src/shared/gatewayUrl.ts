const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const LEADING_ZERO_RE = /^0\d/

/**
 * Returns true iff `ip` is a canonical RFC 1918 private IPv4 address
 * (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`).
 * Rejects loopback (`127.x`), link-local (`169.254.x`), unspecified (`0.0.0.0`),
 * leading-zero octets, IPv6, hostnames, and public addresses.
 */
export function isPrivateIpv4(ip: string): boolean {
  const match = IPV4_RE.exec(ip)
  if (!match) return false
  const octets: number[] = []
  for (let i = 1; i <= 4; i++) {
    const part = match[i]!
    if (LEADING_ZERO_RE.test(part)) return false
    const value = Number.parseInt(part, 10)
    if (value < 0 || value > 255) return false
    octets.push(value)
  }
  const [a, b] = octets
  if (a === 10) return true
  if (a === 172 && b! >= 16 && b! <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

export function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase()
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '[::1]' || clean === '::1'
}

export function requireSecureGateway(url: URL): void {
  if (['http:', 'ws:'].includes(url.protocol) && !isLoopbackHostname(url.hostname)) {
    throw new Error('非回环网关必须使用 HTTPS / WSS 加密连接。')
  }
}

export interface GatewayPublicUrlValidationResult {
  valid: boolean
  normalized: string | null
  error: string | null
}

/**
 * Shared validation contract for host `remoteGateway.publicBaseUrl`.
 * Empty values are allowed (meaning loopback-only).
 * Non-empty values must be root-path URLs without credentials, query, or hash;
 * non-loopback hosts must use `https://`.
 */
export function validateGatewayPublicBaseUrl(raw: string): GatewayPublicUrlValidationResult {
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
      error: '入口地址格式无效，请输入完整的 https:// 根路径 URL。'
    }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      valid: false,
      normalized: null,
      error: '入口地址仅支持 https://（本机回环测试允许 http://）。'
    }
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: null,
      error: '入口地址不允许携带内嵌账号密码凭据。'
    }
  }
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    return {
      valid: false,
      normalized: null,
      error: '非回环入口地址必须使用 https:// 加密协议。'
    }
  }
  if (parsed.search || parsed.hash) {
    return {
      valid: false,
      normalized: null,
      error: '入口地址不支持携带查询参数（?）或片段（#）。'
    }
  }
  if (parsed.pathname.replace(/\/+$/, '') !== '') {
    return {
      valid: false,
      normalized: null,
      error: '入口地址仅支持根路径（例如 https://my-pc.tailnet.ts.net），暂不支持子路径。'
    }
  }
  return {
    valid: true,
    normalized: parsed.origin,
    error: null
  }
}

export const MAX_GATEWAY_EXTRA_ALLOWED_ORIGINS = 8

export interface GatewayExtraAllowedOriginsValidationResult {
  valid: boolean
  normalized: string[]
  error: string | null
}

/**
 * Parses and validates optional extra allowed browser Origins for `LocalGatewayServer`.
 * Accepts either a newline/comma/semicolon-separated string or a string array.
 * Every entry must satisfy the same root-path HTTPS / loopback-HTTP constraints as `publicBaseUrl`
 * (no wildcard `*`, no paths/query/hash, no embedded credentials).
 */
export function validateGatewayExtraAllowedOrigins(
  raw: string | readonly string[] | null | undefined
): GatewayExtraAllowedOriginsValidationResult {
  const tokens: string[] = []
  if (typeof raw === 'string') {
    for (const part of raw.split(/[\r\n,;]+/)) {
      const trimmed = part.trim()
      if (trimmed) tokens.push(trimmed)
    }
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') {
        return {
          valid: false,
          normalized: [],
          error: '额外允许来源条目必须为字符串 URL。'
        }
      }
      const trimmed = item.trim()
      if (trimmed) tokens.push(trimmed)
    }
  }

  const normalized: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token === '*' || token.includes('*')) {
      return {
        valid: false,
        normalized: [],
        error: `不允许通配符来源（${token}），请填写精确的根路径 Origin。`
      }
    }
    const check = validateGatewayPublicBaseUrl(token)
    if (!check.valid || !check.normalized) {
      return {
        valid: false,
        normalized: [],
        error: `来源「${token}」无效：${check.error ?? '仅支持 https:// 或回环 http:// 根路径 Origin。'}`
      }
    }
    if (!seen.has(check.normalized)) {
      seen.add(check.normalized)
      normalized.push(check.normalized)
    }
    if (normalized.length > MAX_GATEWAY_EXTRA_ALLOWED_ORIGINS) {
      return {
        valid: false,
        normalized: [],
        error: `最多允许配置 ${MAX_GATEWAY_EXTRA_ALLOWED_ORIGINS} 个额外浏览器来源。`
      }
    }
  }

  return {
    valid: true,
    normalized,
    error: null
  }
}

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
  requireSecureGateway(parsed)
  // Never keep query/hash/credentials in baseUrl (Security invariant T3)
  parsed.username = ''
  parsed.password = ''
  parsed.search = ''
  parsed.hash = ''
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${normalizedPath}`
}

export function buildGatewayWsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim()
  if (!trimmed) {
    throw new Error('Gateway baseUrl 不能为空')
  }
  const parsed = new URL(trimmed)
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:'
  } else if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:'
  } else if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`不支持的网关协议: ${parsed.protocol}`)
  }
  // Security invariant T3: never pass credentials or arbitrary query strings in WS URL
  requireSecureGateway(parsed)
  parsed.username = ''
  parsed.password = ''
  parsed.search = ''
  parsed.hash = ''
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = normalizedPath.endsWith('/ws') ? normalizedPath : `${normalizedPath}/ws`
  return parsed.toString()
}

