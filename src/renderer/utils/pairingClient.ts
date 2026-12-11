import { normalizeGatewayBaseUrl } from '@shared/gatewayUrl'
import { isValidPairingCode, normalizePairingCode } from '@shared/pairing'
import type { PairExchangeResponse, RemoteDeviceKind } from '@shared/gateway'

export const PAIRING_EXCHANGE_TIMEOUT_MS = 12_000

export type DesktopPairFn = (base: string, code: string, name: string) => Promise<Response>

export interface ExchangePairingInput {
  baseUrl: string
  code: string
  deviceName: string
  deviceKind?: RemoteDeviceKind
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export async function exchangePairingCode(
  input: ExchangePairingInput,
  desktopPair?: DesktopPairFn
): Promise<PairExchangeResponse> {
  const baseUrl = normalizeGatewayBaseUrl(input.baseUrl)
  const code = normalizePairingCode(input.code)
  const deviceName = input.deviceName.trim()
  const deviceKind: RemoteDeviceKind = input.deviceKind ?? 'mobile-pwa'
  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs >= 0
      ? Math.floor(input.timeoutMs)
      : PAIRING_EXCHANGE_TIMEOUT_MS

  if (!isValidPairingCode(code)) {
    throw new Error('请输入有效的 8 位配对码')
  }
  if (!deviceName || deviceName.length > 160) {
    throw new Error('请输入 1–160 字符以内的设备名称')
  }

  const doFetch: typeof fetch =
    input.fetchImpl ??
    (desktopPair ? () => desktopPair(baseUrl, code, deviceName) : globalThis.fetch)
  if (typeof doFetch !== 'function') {
    throw new Error('当前环境缺少 fetch 实现，无法发起配对请求')
  }

  const endpoint = `${baseUrl}/api/pair/exchange`
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | null = null
  let timedOut = false
  let response: Response
  try {
    const requestInit: RequestInit & { cache?: 'no-store' } = {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
      },
      cache: 'no-store',
      signal: controller?.signal,
      body: JSON.stringify({
        code,
        deviceName,
        deviceKind
      })
    }
    const fetchPromise = doFetch(endpoint, requestInit)
    if (timeoutMs > 0) {
      const secs = Math.max(1, Math.round(timeoutMs / 1000))
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          try {
            controller?.abort()
          } catch {
            // Ignore abort errors
          }
          reject(new Error(`配对请求超时（>${secs}s），请检查主机网关或隧道状态后重试`))
        }, timeoutMs)
      })
      response = await Promise.race([fetchPromise, timeoutPromise])
    } else {
      response = await fetchPromise
    }
  } catch (err) {
    const aborted =
      timedOut ||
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
