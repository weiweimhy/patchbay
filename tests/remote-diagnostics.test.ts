import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteDiagnosticsService } from '@core/gateway/RemoteDiagnosticsService'
import { PatchbayCore } from '@core/services/PatchbayCore'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

async function startTempHttpServer(
  handler: http.RequestListener
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
  )
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
  return { url: `http://127.0.0.1:${addr.port}`, server }
}

async function createTempCore(): Promise<PatchbayCore> {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-diag-'))
  const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
  cleanups.push(async () => {
    await core.dispose()
    fs.rmSync(dataRoot, { recursive: true, force: true })
  })
  return core
}

describe('RemoteDiagnosticsService', () => {
  it('verifies full end-to-end loopback gateway health, Origin, WS upgrade, and valid/revoked device tokens', async () => {
    const core = await createTempCore()
    const status = await core.gateway.start({ port: 0 })
    expect(status.running).toBe(true)
    const baseUrl = status.baseUrl!

    // Pair a desktop device to obtain a valid token
    const ticket = core.createPairingCode({ allowedKind: 'remote-desktop' })
    const exchanged = core.pairing.exchangePairingCode({
      code: ticket.code,
      deviceName: 'Test-Workstation',
      deviceKind: 'remote-desktop',
      remoteAddr: '127.0.0.1'
    })
    expect(exchanged.ok).toBe(true)
    if (!exchanged.ok) throw new Error('Expected pairing exchange to succeed')
    const pairedToken = exchanged.token
    const pairedDeviceId = exchanged.deviceId

    // 1) Host self-check passes all steps
    const hostReport = await core.diagnoseRemoteConnectivity({
      targetUrl: baseUrl,
      mode: 'host-self-check',
      configuredPort: status.port
    })
    expect(hostReport.overallStatus).toBe('ok')
    expect(hostReport.exposure).toBe('loopback')
    expect(hostReport.hostEpochIdMatched).toBe(true)
    expect(hostReport.steps.find((s) => s.id === 'host_gateway')?.status).toBe('pass')
    expect(hostReport.steps.find((s) => s.id === 'http_tls_health')?.status).toBe('pass')
    expect(hostReport.steps.find((s) => s.id === 'origin_policy')?.status).toBe('pass')
    expect(hostReport.steps.find((s) => s.id === 'ws_upgrade')?.status).toBe('pass')

    // 2) Client probe with valid token passes device_auth and never echoes token in report
    const clientOk = await core.diagnoseRemoteConnectivity({
      targetUrl: baseUrl,
      mode: 'client-probe',
      deviceToken: pairedToken
    })
    expect(clientOk.overallStatus).toBe('ok')
    expect(clientOk.steps.find((s) => s.id === 'device_auth')?.status).toBe('pass')
    expect(JSON.stringify(clientOk)).not.toContain(pairedToken)

    // 3) Revoking device causes device_auth to fail with REVOKED while ws_upgrade still passes
    core.revokePairedDevice(pairedDeviceId)
    const clientRevoked = await core.diagnoseRemoteConnectivity({
      targetUrl: baseUrl,
      mode: 'client-probe',
      deviceToken: pairedToken
    })
    expect(clientRevoked.overallStatus).toBe('fail')
    expect(clientRevoked.steps.find((s) => s.id === 'ws_upgrade')?.status).toBe('pass')
    const authStep = clientRevoked.steps.find((s) => s.id === 'device_auth')
    expect(authStep?.status).toBe('fail')
    expect(authStep?.summary).toContain('REVOKED')
    expect(JSON.stringify(clientRevoked)).not.toContain(pairedToken)
  })

  it('detects Origin 403 rejection when browser origin is not allowlisted', async () => {
    const core = await createTempCore()
    const status = await core.gateway.start({ port: 0 })
    const report = await core.diagnoseRemoteConnectivity({
      targetUrl: status.baseUrl!,
      mode: 'host-self-check',
      checkBrowserOrigin: 'https://unlisted.example.com',
      configuredPort: status.port
    })
    expect(report.overallStatus).toBe('fail')
    const originStep = report.steps.find((s) => s.id === 'origin_policy')
    expect(originStep?.status).toBe('fail')
    expect(originStep?.summary).toContain('403')
  })

  it('pinpoints non-Patchbay backend and WebSocket Upgrade rejection separately', async () => {
    const wrongService = await startTempHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, service: 'other-app' }))
    })
    const svc = new RemoteDiagnosticsService({ httpTimeoutMs: 2_000, wsTimeoutMs: 2_000 })
    const wrongReport = await svc.diagnose({
      targetUrl: wrongService.url,
      mode: 'client-probe'
    })
    expect(wrongReport.overallStatus).toBe('fail')
    expect(wrongReport.steps.find((s) => s.id === 'http_tls_health')?.status).toBe('fail')
    expect(wrongReport.steps.find((s) => s.id === 'http_tls_health')?.summary).toContain('不是 Patchbay 网关')

    // Health passes, but WS upgrade returns HTTP 426 / 400
    const noWsUpgrade = await startTempHttpServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            service: 'patchbay-gateway',
            version: '0.3.2',
            protocolVersion: 1,
            hostEpochId: 'ep-x'
          })
        )
        return
      }
      res.writeHead(426, { 'Content-Type': 'text/plain' })
      res.end('Upgrade Required')
    })
    const wsFailReport = await svc.diagnose({
      targetUrl: noWsUpgrade.url,
      mode: 'client-probe'
    })
    expect(wsFailReport.overallStatus).toBe('fail')
    expect(wsFailReport.steps.find((s) => s.id === 'http_tls_health')?.status).toBe('pass')
    const wsStep = wsFailReport.steps.find((s) => s.id === 'ws_upgrade')
    expect(wsStep?.status).toBe('fail')
    expect(wsStep?.summary).toContain('426')
  })

  it('rejects insecure non-loopback HTTP URLs and blocks HTTP redirects', async () => {
    const svc = new RemoteDiagnosticsService()
    const badUrl = await svc.diagnose({
      targetUrl: 'http://example.com:39281',
      mode: 'client-probe'
    })
    expect(badUrl.overallStatus).toBe('fail')
    expect(badUrl.steps[0]?.id).toBe('url_format')
    expect(badUrl.steps[0]?.status).toBe('fail')

    const redirectServer = await startTempHttpServer((_req, res) => {
      res.writeHead(302, { Location: 'https://login.example.com' })
      res.end()
    })
    const redirectReport = await svc.diagnose({
      targetUrl: redirectServer.url,
      mode: 'client-probe'
    })
    expect(redirectReport.overallStatus).toBe('fail')
    expect(redirectReport.steps.find((s) => s.id === 'http_tls_health')?.status).toBe('fail')
    expect(redirectReport.steps.find((s) => s.id === 'http_tls_health')?.summary).toContain('重定向')
  })

  it('strictly blocks diagnoseRemoteConnectivity from remote RPC clients (L3 hostOnly)', async () => {
    const core = await createTempCore()
    const verdict = core.remotePolicy.evaluateRpc(
      'diagnoseRemoteConnectivity',
      [{ targetUrl: 'http://127.0.0.1:39281', mode: 'client-probe' }],
      core.getSettings().remoteGateway!,
      'remote-desktop'
    )
    expect(verdict.allowed).toBe(false)
    expect(verdict.level).toBe('L3')
  })
})
