import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { RemoteGatewayConfig, TailscaleServeActionResult } from '@shared/gateway'
import { validateGatewayPublicBaseUrl } from '@shared/gatewayUrl'
import { resolveTrustedExecutableAsync } from '../utils/resolveExecutable'
import {
  DEFAULT_TAILSCALE_HTTPS_PORT,
  defaultVerifyGatewayHealth,
  inspectTailscaleServeStatus,
  isPlainObject,
  normalizeTailscaleDnsName,
  parseJsonObject,
  parseTailscaleServeStatusJson,
  type GatewayHealthVerifier,
  type TunnelCommandRunner
} from './tailscaleHelpers'

const execFileAsync = promisify(execFile)
const TAILSCALE_COMMAND_TIMEOUT_MS = 15_000

export interface ConfigureTailscaleServeInput {
  gatewayPort: number
  httpsPort?: number
  expectedHostEpochId?: string
  verifyHealth?: boolean
}

export interface RemoveTailscaleServeInput {
  gatewayPort: number
  httpsPort?: number
}

export interface HostTailscaleServeDeps {
  getGatewayStatus: () => { running: boolean; port: number | null }
  getRemoteGatewayConfig: () => RemoteGatewayConfig
  updatePublicBaseUrl: (nextUrl: string | null) => void
  hostEpochId: string
  writeAudit: (entry: { method: string; allowed: boolean; reason: string }) => void
}

function isValidPort(port: unknown, min: number, max = 65535): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= min && port <= max
}

function formatCommandError(stderr: string, stdout: string, fallback: string): string {
  const detail = (stderr || stdout).trim()
  return detail ? `${fallback}：${detail.slice(0, 240)}` : fallback
}

/**
 * Explicit Tailscale Serve lifecycle manager (strictly separated from read-only TunnelProbeService).
 * - Never calls `tailscale serve reset` so unrelated user Serve routes remain untouched.
 * - Refuses to overwrite an existing root (`/`) route pointing to another backend.
 */
export class TailscaleServeService {
  private readonly runner: TunnelCommandRunner
  private readonly healthVerifier: GatewayHealthVerifier
  private readonly activeControllers = new Set<AbortController>()
  private opQueue: Promise<unknown> = Promise.resolve()
  private disposed = false

  constructor(runner?: TunnelCommandRunner, healthVerifier?: GatewayHealthVerifier) {
    this.runner = runner ?? ((name, args) => this.runTrackedCommand(name, args))
    this.healthVerifier = healthVerifier ?? defaultVerifyGatewayHealth
  }

  private async runTrackedCommand(
    name: string,
    args: string[]
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (this.disposed) {
      return { stdout: '', stderr: 'TailscaleServeService is disposed', exitCode: 1 }
    }
    const ac = new AbortController()
    this.activeControllers.add(ac)
    try {
      const executable = await resolveTrustedExecutableAsync(name, { signal: ac.signal })
      const { stdout, stderr } = await execFileAsync(
        executable.command,
        [...executable.argsPrefix, ...args],
        {
          shell: false,
          windowsHide: true,
          timeout: TAILSCALE_COMMAND_TIMEOUT_MS,
          encoding: 'utf8',
          signal: ac.signal
        }
      )
      return { stdout, stderr, exitCode: 0 }
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string }
      return {
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' && e.stderr ? e.stderr : (e.message ?? String(err)),
        exitCode: typeof e.code === 'number' ? e.code : 1
      }
    } finally {
      this.activeControllers.delete(ac)
    }
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn)
    this.opQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async runTrackedHealthCheck(url: string, expectedHostEpochId?: string): Promise<boolean> {
    if (this.disposed) return false
    const ac = new AbortController()
    this.activeControllers.add(ac)
    try {
      return await this.healthVerifier(url, expectedHostEpochId, ac.signal)
    } catch {
      return false
    } finally {
      this.activeControllers.delete(ac)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const ac of this.activeControllers) {
      ac.abort()
    }
    this.activeControllers.clear()
  }

  disposeSync(): void {
    this.dispose()
  }

  private async execTailscale(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    try {
      return await this.runner('tailscale', args)
    } catch (err) {
      return {
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1
      }
    }
  }

  private async readOnlineDnsName(): Promise<
    { ok: true; dnsName: string; online: boolean } | { ok: false; message: string }
  > {
    const version = await this.execTailscale(['version'])
    if (version.exitCode !== 0) {
      return { ok: false, message: '未检测到 tailscale 客户端，请先安装并加入 PATH。' }
    }
    const statusRes = await this.execTailscale(['status', '--json'])
    if (statusRes.exitCode !== 0) {
      return {
        ok: false,
        message: formatCommandError(statusRes.stderr, statusRes.stdout, '无法读取 Tailscale 状态')
      }
    }
    const status = parseJsonObject(statusRes.stdout)
    const self = status.Self
    if (status.BackendState !== 'Running' || !isPlainObject(self)) {
      return {
        ok: false,
        message: `Tailscale 尚未就绪（当前状态：${String(status.BackendState ?? 'unknown')}），请先登录并启动 Tailscale。`
      }
    }
    const dnsName = normalizeTailscaleDnsName(self.DNSName)
    if (!dnsName) {
      return {
        ok: false,
        message: '未获取到合法的 Tailscale MagicDNS 域名，请在 Tailscale 控制台确认已启用 MagicDNS 与 HTTPS。'
      }
    }
    return { ok: true, dnsName, online: self.Online !== false }
  }

  configure(input: ConfigureTailscaleServeInput): Promise<TailscaleServeActionResult> {
    return this.runExclusive(() => this.configureUnlocked(input))
  }

  private async configureUnlocked(
    input: ConfigureTailscaleServeInput
  ): Promise<TailscaleServeActionResult> {
    const httpsPort = input.httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT
    if (!isValidPort(input.gatewayPort, 1024)) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort,
        message: '本地网关端口无效（须为 1024–65535 之间的整数）。'
      }
    }
    if (!isValidPort(httpsPort, 1)) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort: DEFAULT_TAILSCALE_HTTPS_PORT,
        message: 'Tailscale HTTPS 端口无效（须为 1–65535 之间的整数）。'
      }
    }

    const node = await this.readOnlineDnsName()
    if (!node.ok) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort,
        message: node.message
      }
    }

    const beforeRes = await this.execTailscale(['serve', 'status', '--json'])
    if (beforeRes.exitCode !== 0) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort,
        message: formatCommandError(
          beforeRes.stderr,
          beforeRes.stdout,
          '读取现有 Tailscale Serve 状态失败，为避免误覆盖已有路由已中止配置'
        )
      }
    }
    const parsedBefore = parseTailscaleServeStatusJson(beforeRes.stdout)
    if (!parsedBefore.ok) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort,
        message: `${parsedBefore.error}，为避免误覆盖已有路由已中止配置。`
      }
    }
    const inspection = inspectTailscaleServeStatus(parsedBefore.data, node.dnsName, input.gatewayPort)
    const existing = inspection.matchingRootRoutes.find((r) => r.httpsPort === httpsPort)

    if (inspection.funnelEnabledPorts.includes(httpsPort)) {
      return {
        ok: false,
        configured: Boolean(existing),
        verified: false,
        funnelEnabled: true,
        publicUrl: existing?.url ?? null,
        httpsPort,
        message: `HTTPS 端口 ${httpsPort} 已开启 Tailscale Funnel（公网暴露），为防止将本地网关暴露到公网已拒绝自动配置。请先执行 tailscale funnel --https=${httpsPort} off 或改用其他端口。`
      }
    }

    if (existing) {
      const shouldVerify = input.verifyHealth !== false && node.online
      const verified = shouldVerify
        ? await this.runTrackedHealthCheck(existing.url, input.expectedHostEpochId)
        : false
      return {
        ok: true,
        configured: true,
        verified,
        alreadyConfigured: true,
        publicUrl: existing.url,
        httpsPort,
        message: verified
          ? `Tailscale Serve 已指向当前网关（${existing.url}）且健康检查通过。`
          : `Tailscale Serve 已指向当前网关（${existing.url}），但健康检查暂未通过，请确认本地网关已启动且节点在线。`
      }
    }

    const conflict = inspection.conflictingRootRoutes.find((r) => r.httpsPort === httpsPort)
    if (conflict) {
      return {
        ok: false,
        configured: false,
        verified: false,
        conflict: true,
        publicUrl: null,
        httpsPort,
        message: `HTTPS 端口 ${httpsPort} 的根路径 / 已被其他服务占用（${conflict.proxy}），为避免误覆盖已取消配置。请先释放该路由或手动配置。`
      }
    }

    const applyRes = await this.execTailscale([
      'serve',
      '--bg',
      `--https=${httpsPort}`,
      `http://127.0.0.1:${input.gatewayPort}`
    ])
    if (applyRes.exitCode !== 0) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort,
        message: formatCommandError(applyRes.stderr, applyRes.stdout, '创建 Tailscale Serve 转发失败')
      }
    }

    const afterRes = await this.execTailscale(['serve', 'status', '--json'])
    if (afterRes.exitCode !== 0) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort,
        message: formatCommandError(afterRes.stderr, afterRes.stdout, '已执行 tailscale serve，但读取 status 确认失败')
      }
    }
    const parsedAfter = parseTailscaleServeStatusJson(afterRes.stdout)
    const afterInspection = parsedAfter.ok
      ? inspectTailscaleServeStatus(parsedAfter.data, node.dnsName, input.gatewayPort)
      : {
          matchingRootRoutes: [],
          matchingSubpathRoutes: [],
          conflictingRootRoutes: [],
          otherLoopbackRootRoutes: [],
          funnelEnabledPorts: []
        }
    const created = afterInspection.matchingRootRoutes.find((r) => r.httpsPort === httpsPort)
    if (!created) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort,
        message: '已执行 tailscale serve，但未能从 serve status 确认新转发路由已生效。'
      }
    }
    if (created.funnelEnabled) {
      const rollbackArgs =
        created.siblingMounts.length > 0
          ? ['serve', `--https=${httpsPort}`, '--set-path=/', 'off']
          : ['serve', `--https=${httpsPort}`, 'off']
      const rollback = await this.execTailscale(rollbackArgs)
      const rolledBack = rollback.exitCode === 0
      return {
        ok: false,
        configured: !rolledBack,
        verified: false,
        funnelEnabled: true,
        publicUrl: rolledBack ? null : created.url,
        httpsPort,
        message: rolledBack
          ? `检测到端口 ${httpsPort} 处于 Tailscale Funnel 公网暴露状态，已自动回滚刚创建的转发路由并拒绝设为私网入口。`
          : `检测到端口 ${httpsPort} 处于 Tailscale Funnel 公网暴露状态，自动回滚失败，请立即手动执行 tailscale ${rollbackArgs.join(' ')}。`
      }
    }

    const shouldVerify = input.verifyHealth !== false && node.online
    const verified = shouldVerify
      ? await this.runTrackedHealthCheck(created.url, input.expectedHostEpochId)
      : false

    return {
      ok: true,
      configured: true,
      verified,
      publicUrl: created.url,
      httpsPort,
      message: verified
        ? `已配置 Tailscale Serve 转发（${created.url}）并通过健康检查。`
        : `已配置 Tailscale Serve 转发（${created.url}），但健康检查暂未通过（请确认本地网关已启动且 Tailscale 后台已启用 Serve/HTTPS）。`
    }
  }

  remove(input: RemoveTailscaleServeInput): Promise<TailscaleServeActionResult> {
    return this.runExclusive(() => this.removeUnlocked(input))
  }

  private async removeUnlocked(
    input: RemoveTailscaleServeInput
  ): Promise<TailscaleServeActionResult> {
    const requestedPort = input.httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT
    if (!isValidPort(input.gatewayPort, 1024)) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort: requestedPort,
        message: '本地网关端口无效（须为 1024–65535 之间的整数）。'
      }
    }
    if (input.httpsPort !== undefined && !isValidPort(input.httpsPort, 1)) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort: DEFAULT_TAILSCALE_HTTPS_PORT,
        message: 'Tailscale HTTPS 端口无效（须为 1–65535 之间的整数）。'
      }
    }

    const node = await this.readOnlineDnsName()
    if (!node.ok) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort: requestedPort,
        message: node.message
      }
    }

    const statusRes = await this.execTailscale(['serve', 'status', '--json'])
    if (statusRes.exitCode !== 0) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort: requestedPort,
        message: formatCommandError(statusRes.stderr, statusRes.stdout, '读取 Tailscale Serve 状态失败')
      }
    }

    const parsedStatus = parseTailscaleServeStatusJson(statusRes.stdout)
    if (!parsedStatus.ok) {
      return {
        ok: false,
        configured: false,
        verified: false,
        publicUrl: null,
        httpsPort: requestedPort,
        message: parsedStatus.error
      }
    }
    const inspection = inspectTailscaleServeStatus(parsedStatus.data, node.dnsName, input.gatewayPort)
    const targets = inspection.matchingRootRoutes.filter((r) =>
      input.httpsPort !== undefined ? r.httpsPort === input.httpsPort : true
    )

    if (targets.length === 0) {
      return {
        ok: true,
        configured: false,
        verified: false,
        publicUrl: null,
        removedUrl: null,
        httpsPort: requestedPort,
        message: '未检测到指向当前 Patchbay 网关的 Tailscale Serve 转发，未做任何修改。'
      }
    }

    // Never call `tailscale serve reset`; remove only the exact route(s) targeting this gateway.
    const removedUrls: string[] = []
    for (const route of targets) {
      const args =
        route.siblingMounts.length > 0
          ? ['serve', `--https=${route.httpsPort}`, '--set-path=/', 'off']
          : ['serve', `--https=${route.httpsPort}`, 'off']
      const res = await this.execTailscale(args)
      if (res.exitCode !== 0) {
        return {
          ok: false,
          configured: true,
          verified: false,
          publicUrl: route.url,
          removedUrl: removedUrls[0] ?? null,
          removedUrls,
          httpsPort: route.httpsPort,
          message: formatCommandError(
            res.stderr,
            res.stdout,
            `撤销 Tailscale Serve 转发（${route.url}）失败`
          )
        }
      }
      removedUrls.push(route.url)
    }

    const removedUrl = removedUrls[0] ?? null
    return {
      ok: true,
      configured: false,
      verified: false,
      publicUrl: null,
      removedUrl,
      removedUrls,
      httpsPort: targets[0]!.httpsPort,
      message: `已撤销指向当前网关的 Tailscale Serve 转发（${removedUrls.join('、')}），未影响其他 Serve 配置。`
    }
  }

  configureForHost(
    deps: HostTailscaleServeDeps,
    httpsPort?: number
  ): Promise<TailscaleServeActionResult> {
    return this.runExclusive(async () => {
      const status = deps.getGatewayStatus()
      const initial = deps.getRemoteGatewayConfig()
      const result = await this.configureUnlocked({
        gatewayPort: status.port ?? initial.port,
        httpsPort,
        expectedHostEpochId: deps.hostEpochId,
        verifyHealth: status.running
      })
      if (this.disposed) return result
      if (result.ok && result.verified && result.publicUrl) {
        const validated = validateGatewayPublicBaseUrl(result.publicUrl)
        const latest = deps.getRemoteGatewayConfig()
        if (validated.valid && validated.normalized && latest.publicBaseUrl !== validated.normalized) {
          deps.updatePublicBaseUrl(validated.normalized)
        }
      }
      try {
        deps.writeAudit({ method: 'configureTailscaleServe', allowed: result.ok, reason: result.message })
      } catch {
        /* Never break Tailscale configure result on audit log I/O failure */
      }
      return result
    })
  }

  removeForHost(
    deps: HostTailscaleServeDeps,
    httpsPort?: number
  ): Promise<TailscaleServeActionResult> {
    return this.runExclusive(async () => {
      const status = deps.getGatewayStatus()
      const initial = deps.getRemoteGatewayConfig()
      const result = await this.removeUnlocked({
        gatewayPort: status.port ?? initial.port,
        httpsPort
      })
      if (this.disposed) return result
      const removedList = result.removedUrls ?? (result.removedUrl ? [result.removedUrl] : [])
      if (removedList.length > 0) {
        const latest = deps.getRemoteGatewayConfig()
        if (latest.publicBaseUrl && removedList.includes(latest.publicBaseUrl)) {
          deps.updatePublicBaseUrl(null)
        }
      }
      try {
        deps.writeAudit({ method: 'removeTailscaleServe', allowed: result.ok, reason: result.message })
      } catch {
        /* Never break Tailscale remove result on audit log I/O failure */
      }
      return result
    })
  }
}
