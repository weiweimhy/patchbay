export function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase()
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '[::1]' || clean === '::1'
}

export function requireSecureGateway(url: URL): void {
  if (['http:', 'ws:'].includes(url.protocol) && !isLoopbackHostname(url.hostname)) {
    throw new Error('非回环网关必须使用 HTTPS / WSS 加密连接。')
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

