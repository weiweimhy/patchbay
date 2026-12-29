import type { ProbeCommandRunner } from '../services/ProbeService'

export type TunnelCommandRunner = ProbeCommandRunner

export type GatewayHealthVerifier = (
  baseUrl: string,
  expectedHostEpochId?: string,
  signal?: AbortSignal
) => Promise<boolean>

export type TailscaleServeHandlerKind = 'proxy' | 'path' | 'text' | 'other'

export interface TailscaleServeRoute {
  httpsPort: number
  mount: string
  proxy: string
  handlerKind: TailscaleServeHandlerKind
  funnelEnabled: boolean
  url: string
  siblingMounts: string[]
}

export interface TailscaleServeInspection {
  /** HTTPS root-path (`/`) routes targeting this gateway port. */
  matchingRootRoutes: TailscaleServeRoute[]
  /** HTTPS non-root routes targeting this gateway port (unsupported as publicBaseUrl). */
  matchingSubpathRoutes: TailscaleServeRoute[]
  /** HTTPS root-path (`/`) routes pointing to a DIFFERENT backend (Proxy, Path, Text, etc.) on this dnsName. */
  conflictingRootRoutes: TailscaleServeRoute[]
  /** Subset of conflictingRootRoutes pointing to another local loopback port (possible stale route after port change). */
  otherLoopbackRootRoutes: Array<{ route: TailscaleServeRoute; targetPort: number }>
  /** Ports on this dnsName that currently have Tailscale Funnel (`AllowFunnel`) enabled (public internet). */
  funnelEnabledPorts: number[]
}

export const DEFAULT_TAILSCALE_HTTPS_PORT = 443
export const GATEWAY_HEALTH_PROBE_TIMEOUT_MS = 3_000

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseJsonObject(text: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text ?? '')
    if (isPlainObject(value)) return value
  } catch {
    /* A stopped daemon may return a diagnostic instead of JSON. */
  }
  return {}
}

/**
 * Strict parser for `tailscale serve status --json` used by mutating operations (fail-closed).
 * Treats empty stdout or JSON `null` as empty `{}` (Tailscale emits `{}` or empty when no routes exist),
 * while rejecting malformed JSON or non-object payloads.
 */
export function parseTailscaleServeStatusJson(
  text: string | null
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = (text ?? '').trim()
  if (!trimmed || trimmed === 'null') {
    return { ok: true, data: {} }
  }
  try {
    const value: unknown = JSON.parse(trimmed)
    if (isPlainObject(value)) {
      return { ok: true, data: value }
    }
    return { ok: false, error: 'tailscale serve status 返回了非对象 JSON' }
  } catch (err) {
    return {
      ok: false,
      error: `无法解析 tailscale serve status 输出：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export function normalizeTailscaleDnsName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const dnsName = raw.trim().replace(/\.$/, '').toLowerCase()
  if (!dnsName || dnsName.length > 253) return null
  if (!dnsName.split('.').every((label) => DNS_LABEL_RE.test(label))) return null
  return dnsName
}

export function extractLoopbackProxyPort(proxy: string): number | null {
  const target = proxy.trim().replace(/\/+$/, '')
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i.exec(target)
  if (!match) return null
  const port = Number(match[1])
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

export function isGatewayLoopbackTarget(proxy: string, gatewayPort: number): boolean {
  const target = proxy.trim().replace(/\/+$/, '')
  return target === `http://127.0.0.1:${gatewayPort}` || target === `http://localhost:${gatewayPort}`
}

export function buildTailscaleHttpsOrigin(dnsName: string, httpsPort: number): string {
  return `https://${dnsName}${httpsPort === 443 ? '' : ':' + httpsPort}`
}

function describeServeHandler(handler: Record<string, unknown>): {
  kind: TailscaleServeHandlerKind
  label: string
} {
  if (typeof handler.Proxy === 'string') {
    return { kind: 'proxy', label: handler.Proxy }
  }
  if (typeof handler.Path === 'string') {
    return { kind: 'path', label: `Path:${handler.Path}` }
  }
  if (typeof handler.Text === 'string') {
    return { kind: 'text', label: 'Text' }
  }
  const keys = Object.keys(handler)
  return { kind: 'other', label: keys.length > 0 ? `handler(${keys.join(',')})` : 'handler' }
}

function collectFunnelPorts(status: Record<string, unknown>, normalizedDns: string): Set<number> {
  const ports = new Set<number>()
  const allowFunnel = status.AllowFunnel
  if (!isPlainObject(allowFunnel)) return ports
  for (const [authority, enabled] of Object.entries(allowFunnel)) {
    if (enabled !== true) continue
    const endpoint = /^([^:]+):(\d+)$/.exec(authority.trim().toLowerCase())
    if (!endpoint || endpoint[1] !== normalizedDns) continue
    const port = Number(endpoint[2])
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      ports.add(port)
    }
  }
  return ports
}

export function inspectTailscaleServeStatus(
  status: Record<string, unknown>,
  dnsName: string,
  gatewayPort: number
): TailscaleServeInspection {
  const matchingRootRoutes: TailscaleServeRoute[] = []
  const matchingSubpathRoutes: TailscaleServeRoute[] = []
  const conflictingRootRoutes: TailscaleServeRoute[] = []
  const otherLoopbackRootRoutes: Array<{ route: TailscaleServeRoute; targetPort: number }> = []

  const normalizedDns = dnsName.trim().replace(/\.$/, '').toLowerCase()
  const funnelPorts = collectFunnelPorts(status, normalizedDns)

  const web = status.Web
  if (!isPlainObject(web)) {
    return {
      matchingRootRoutes,
      matchingSubpathRoutes,
      conflictingRootRoutes,
      otherLoopbackRootRoutes,
      funnelEnabledPorts: [...funnelPorts].sort((a, b) => a - b)
    }
  }

  for (const [authority, config] of Object.entries(web)) {
    const endpoint = /^([^:]+):(\d+)$/.exec(authority.trim().toLowerCase())
    if (!endpoint || endpoint[1] !== normalizedDns) continue
    const httpsPort = Number(endpoint[2])
    if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) continue
    const listener = isPlainObject(status.TCP) ? status.TCP[httpsPort] : undefined
    if (isPlainObject(listener) && listener.HTTPS !== true) continue
    if (!isPlainObject(config) || !isPlainObject(config.Handlers)) continue

    const mounts = Object.keys(config.Handlers)
    const funnelEnabled = funnelPorts.has(httpsPort)
    for (const [mount, handler] of Object.entries(config.Handlers)) {
      if (!isPlainObject(handler) || !mount.startsWith('/')) {
        continue
      }
      const origin = buildTailscaleHttpsOrigin(normalizedDns, httpsPort)
      const url = mount === '/' ? origin : origin + mount
      const described = describeServeHandler(handler)
      const route: TailscaleServeRoute = {
        httpsPort,
        mount,
        proxy: described.label,
        handlerKind: described.kind,
        funnelEnabled,
        url,
        siblingMounts: mounts.filter((m) => m !== mount)
      }
      if (described.kind === 'proxy' && isGatewayLoopbackTarget(described.label, gatewayPort)) {
        if (mount === '/') {
          matchingRootRoutes.push(route)
        } else {
          matchingSubpathRoutes.push(route)
        }
      } else if (mount === '/') {
        // Any non-matching root handler (Proxy, Path, Text, or unknown) occupies `/` and must not be overwritten.
        conflictingRootRoutes.push(route)
        if (described.kind === 'proxy') {
          const targetPort = extractLoopbackProxyPort(described.label)
          if (targetPort !== null && targetPort !== gatewayPort) {
            otherLoopbackRootRoutes.push({ route, targetPort })
          }
        }
      }
    }
  }

  return {
    matchingRootRoutes,
    matchingSubpathRoutes,
    conflictingRootRoutes,
    otherLoopbackRootRoutes,
    funnelEnabledPorts: [...funnelPorts].sort((a, b) => a - b)
  }
}

export async function defaultVerifyGatewayHealth(
  baseUrl: string,
  expectedHostEpochId?: string,
  externalSignal?: AbortSignal
): Promise<boolean> {
  if (typeof fetch !== 'function' || externalSignal?.aborted) return false
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), GATEWAY_HEALTH_PROBE_TIMEOUT_MS)
  try {
    const cleanBase = baseUrl.replace(/\/+$/, '')
    const res = await fetch(`${cleanBase}/api/health`, {
      method: 'GET',
      redirect: 'error',
      headers: { 'Cache-Control': 'no-store' },
      signal: controller.signal
    })
    if (!res.ok) return false
    const body: unknown = await res.json().catch(() => null)
    if (!isPlainObject(body)) return false
    if (body.ok !== true || body.service !== 'patchbay-gateway') return false
    if (expectedHostEpochId && body.hostEpochId !== expectedHostEpochId) return false
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}
