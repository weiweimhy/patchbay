import { normalizeGatewayBaseUrl } from './gatewayUrl'

export const PAIRING_CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/
export const PAIRING_CODE_CHAR_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]$/
export const PAIRING_CODE_ALLOWED_CHARS_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]*$/
export const AMBIGUOUS_PAIRING_CHARS = new Set(['0', '1', 'I', 'L', 'O'])

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?(?:\/.*)?$/i

export interface ParsedPairingQrPayload {
  v: 1
  baseUrl: string
  code: string
  expiresAt: number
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
