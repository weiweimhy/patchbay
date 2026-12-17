import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_GATEWAY, SettingsStore } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { TailscaleServeService } from '@core/gateway/TailscaleServeService'
import { defaultVerifyGatewayHealth } from '@core/gateway/tailscaleHelpers'
import { TunnelProbeService, type TunnelCommandRunner } from '@core/gateway/TunnelProbeService'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { validateGatewayPublicBaseUrl } from '@shared/gatewayUrl'
import { resolveEditedGatewayHostUrl } from '@shared/pairing'
import { validateGatewayPublicUrlInput } from '@renderer/utils/settingsHelpers'

const GATEWAY_PORT = 39281
const ONLINE_STATUS = JSON.stringify({
  BackendState: 'Running',
  Self: { DNSName: 'dev-box.tailnet.ts.net.', Online: true }
})

function makeRunner(
  handler: (cmd: string, args: string[]) => { stdout: string; stderr: string; exitCode: number } | Promise<{ stdout: string; stderr: string; exitCode: number }>
) {
  return vi.fn<TunnelCommandRunner>((cmd, args) => Promise.resolve(handler(cmd, args)))
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe('Phase 1: remote gateway URL validation, QR entryUrl & cross-origin guard', () => {
  it('enforces identical root-path HTTPS-or-loopback validation across shared, SettingsStore, and renderer helper', () => {
    const validCases: Array<[string, string | null]> = [
      ['', null],
      ['   ', null],
      ['https://dev-box.tailnet.ts.net', 'https://dev-box.tailnet.ts.net'],
      ['https://dev-box.tailnet.ts.net/', 'https://dev-box.tailnet.ts.net'],
      ['https://dev-box.tailnet.ts.net///', 'https://dev-box.tailnet.ts.net'],
      ['https://dev-box.tailnet.ts.net:8443/', 'https://dev-box.tailnet.ts.net:8443'],
      ['http://127.0.0.1:39281', 'http://127.0.0.1:39281'],
      ['http://localhost:39281/', 'http://localhost:39281']
    ]
    const invalidCases = [
      'http://192.168.1.10:39281',
      'http://example.com',
      'https://dev-box.tailnet.ts.net/patchbay',
      'https://dev-box.tailnet.ts.net/?foo=bar',
      'https://dev-box.tailnet.ts.net/#section',
      'https://user:pass@dev-box.tailnet.ts.net',
      'ftp://dev-box.tailnet.ts.net',
      'not-a-url'
    ]

    const dir = makeTempDir('patchbay-url-val-')
    try {
      const store = new SettingsStore(createPatchbayPaths(dir))
      for (const [raw, expected] of validCases) {
        const shared = validateGatewayPublicBaseUrl(raw)
        const ui = validateGatewayPublicUrlInput(raw)
        expect(shared.valid, raw).toBe(true)
        expect(shared.normalized, raw).toBe(expected)
        expect(ui, raw).toEqual(shared)
        const saved = store.update({
          remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, publicBaseUrl: raw }
        })
        expect(saved.remoteGateway?.publicBaseUrl, raw).toBe(expected)
      }
      for (const raw of invalidCases) {
        const shared = validateGatewayPublicBaseUrl(raw)
        const ui = validateGatewayPublicUrlInput(raw)
        expect(shared.valid, raw).toBe(false)
        expect(shared.normalized, raw).toBeNull()
        expect(shared.error, raw).toBeTruthy()
        expect(ui, raw).toEqual(shared)
        const saved = store.update({
          remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, publicBaseUrl: raw }
        })
        expect(saved.remoteGateway?.publicBaseUrl, raw).toBeNull()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('emits a direct browser-openable entryUrl (without code or token) while preserving legacy JSON qrPayload', async () => {
    const dir = makeTempDir('patchbay-qr-entry-')
    const core = new PatchbayCore({ dataRoot: dir, inMemoryDb: true })
    try {
      core.updateSettings({
        remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, publicBaseUrl: 'https://dev-box.tailnet.ts.net' }
      })
      const ticket = core.createPairingCode()
      expect(ticket.entryUrl).toBe('https://dev-box.tailnet.ts.net')
      expect(ticket.entryUrl).not.toContain(ticket.code)
      expect(JSON.parse(ticket.qrPayload)).toMatchObject({
        v: 1,
        baseUrl: 'https://dev-box.tailnet.ts.net',
        code: ticket.code
      })
    } finally {
      await core.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('classifies edited mobile host URLs via resolveEditedGatewayHostUrl and wires UI entry points', () => {
    expect(
      resolveEditedGatewayHostUrl('https://dev-box.tailnet.ts.net', 'https://dev-box.tailnet.ts.net/')
    ).toEqual({ kind: 'same-origin', normalized: 'https://dev-box.tailnet.ts.net' })
    expect(
      resolveEditedGatewayHostUrl('https://dev-box.tailnet.ts.net', 'dev-box.tailnet.ts.net:443')
    ).toEqual({ kind: 'same-origin', normalized: 'https://dev-box.tailnet.ts.net' })
    expect(
      resolveEditedGatewayHostUrl('https://dev-box.tailnet.ts.net', 'https://evil.example')
    ).toEqual({ kind: 'cross-origin', normalized: 'https://evil.example' })
    expect(
      resolveEditedGatewayHostUrl('https://dev-box.tailnet.ts.net', 'https://dev-box.tailnet.ts.net:8443')
    ).toEqual({ kind: 'cross-origin', normalized: 'https://dev-box.tailnet.ts.net:8443' })
    expect(() =>
      resolveEditedGatewayHostUrl('https://dev-box.tailnet.ts.net', 'http://192.168.1.10:39281')
    ).toThrow(/HTTPS/)

    const settingsSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/RemoteGatewaySettings.tsx'),
      'utf8'
    )
    expect(settingsSrc).toContain('<PairingQrGraphic payload={ticket.entryUrl || ticket.baseUrl} />')
    expect(settingsSrc).toContain('跨设备必填（仅 HTTPS 根路径）')

    const gateSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/mobile/RemotePairingGate.tsx'),
      'utf8'
    )
    expect(gateSrc).toContain('resolveEditedMobileHostUrl(credential.baseUrl, editHostUrlInput)')
  })

  it('verifies defaultVerifyGatewayHealth against a real HTTP server (ok, mismatch, redirect, abort)', async () => {
    let mode: 'ok' | 'wrong-epoch' | 'redirect' | 'error' | 'hang' = 'ok'
    const hangRef: { release: (() => void) | null } = { release: null }
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        if (mode === 'redirect') {
          res.writeHead(302, { Location: '/target' })
          res.end()
          return
        }
        if (mode === 'error') {
          res.writeHead(500)
          res.end()
          return
        }
        if (mode === 'hang') {
          hangRef.release = () => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: true, service: 'patchbay-gateway', hostEpochId: 'ep-1' }))
            }
          }
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            service: 'patchbay-gateway',
            hostEpochId: mode === 'ok' ? 'ep-1' : 'ep-other'
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`
    try {
      expect(await defaultVerifyGatewayHealth(baseUrl, 'ep-1')).toBe(true)
      mode = 'wrong-epoch'
      expect(await defaultVerifyGatewayHealth(baseUrl, 'ep-1')).toBe(false)
      mode = 'redirect'
      expect(await defaultVerifyGatewayHealth(baseUrl, 'ep-1')).toBe(false)
      mode = 'error'
      expect(await defaultVerifyGatewayHealth(baseUrl, 'ep-1')).toBe(false)
      mode = 'hang'
      const ac = new AbortController()
      const pending = defaultVerifyGatewayHealth(baseUrl, 'ep-1', ac.signal)
      ac.abort()
      expect(await pending).toBe(false)
    } finally {
      hangRef.release?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('keeps forwarding Tailscale route out of suggestedPublicUrl when health verification fails', async () => {
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return {
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true } },
            Web: {
              'dev-box.tailnet.ts.net:443': {
                Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } }
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'missing', exitCode: 1 }
    })
    const probe = new TunnelProbeService(runner, async () => false)
    const result = await probe.probeAll(GATEWAY_PORT)
    expect(result.suggestedPublicUrl).toBeNull()
    expect(result.providers[0]).toMatchObject({
      stage: 'forwarding',
      verified: false,
      publicUrl: 'https://dev-box.tailnet.ts.net'
    })
  })
})

describe('Phase 2: TailscaleServeService & PatchbayCore integration', () => {
  it('refuses to overwrite a conflicting root route on the target HTTPS port', async () => {
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return {
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true } },
            Web: {
              'dev-box.tailnet.ts.net:443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } }
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    })
    const svc = new TailscaleServeService(runner, async () => true)
    const res = await svc.configure({ gatewayPort: GATEWAY_PORT })
    expect(res).toMatchObject({ ok: false, configured: false, conflict: true, publicUrl: null })
    expect(runner.mock.calls.some(([, args]) => args.includes('--bg'))).toBe(false)
  })

  it('returns alreadyConfigured without re-running tailscale serve when route already matches', async () => {
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return {
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true } },
            Web: {
              'dev-box.tailnet.ts.net:443': {
                Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } }
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    })
    const svc = new TailscaleServeService(runner, async () => true)
    const res = await svc.configure({ gatewayPort: GATEWAY_PORT })
    expect(res).toMatchObject({
      ok: true,
      configured: true,
      verified: true,
      alreadyConfigured: true,
      publicUrl: 'https://dev-box.tailnet.ts.net'
    })
    expect(runner.mock.calls.some(([, args]) => args.includes('--bg'))).toBe(false)
  })

  it('configures Tailscale Serve, verifies health, and removes only the matching route (never reset)', async () => {
    let serveStatus: Record<string, unknown> = {}
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return { stdout: JSON.stringify(serveStatus), stderr: '', exitCode: 0 }
      }
      if (key === `serve --bg --https=443 http://127.0.0.1:${GATEWAY_PORT}`) {
        serveStatus = {
          TCP: { 443: { HTTPS: true } },
          Web: {
            'dev-box.tailnet.ts.net:443': {
              Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } }
            }
          }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      if (key === 'serve --https=443 off') {
        serveStatus = {}
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: `unexpected: ${key}`, exitCode: 1 }
    })
    const health = vi.fn(async () => true)
    const svc = new TailscaleServeService(runner, health)

    const configured = await svc.configure({
      gatewayPort: GATEWAY_PORT,
      expectedHostEpochId: 'epoch-xyz'
    })
    expect(configured).toMatchObject({
      ok: true,
      configured: true,
      verified: true,
      publicUrl: 'https://dev-box.tailnet.ts.net',
      httpsPort: 443
    })
    expect(health).toHaveBeenCalledWith('https://dev-box.tailnet.ts.net', 'epoch-xyz', expect.any(AbortSignal))

    const removed = await svc.remove({ gatewayPort: GATEWAY_PORT })
    expect(removed).toMatchObject({
      ok: true,
      configured: false,
      removedUrl: 'https://dev-box.tailnet.ts.net'
    })
    expect(runner.mock.calls.some(([, args]) => args.includes('reset'))).toBe(false)
  })

  it('uses --set-path=/ off when sibling mounts share the same HTTPS port', async () => {
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return {
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true } },
            Web: {
              'dev-box.tailnet.ts.net:443': {
                Handlers: {
                  '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` },
                  '/other': { Proxy: 'http://127.0.0.1:9000' }
                }
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (key === 'serve --https=443 --set-path=/ off') {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: `unexpected: ${key}`, exitCode: 1 }
    })
    const svc = new TailscaleServeService(runner)
    const removed = await svc.remove({ gatewayPort: GATEWAY_PORT })
    expect(removed).toMatchObject({ ok: true, configured: false, removedUrl: 'https://dev-box.tailnet.ts.net' })
    expect(runner).toHaveBeenCalledWith('tailscale', ['serve', '--https=443', '--set-path=/', 'off'])
    expect(runner.mock.calls.some(([, args]) => args.includes('reset'))).toBe(false)
  })

  it('persists publicBaseUrl only when verified and blocks remote RPC calls via RemotePolicyGuard', async () => {
    const dir = makeTempDir('patchbay-ts-core-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dir))
    expect(
      guard.evaluateRpc('configureTailscaleServe', [], DEFAULT_REMOTE_GATEWAY, 'remote-desktop')
    ).toMatchObject({ allowed: false, level: 'L3', code: 'REMOTE_POLICY_DENIED' })
    expect(
      guard.evaluateRpc('removeTailscaleServe', [], DEFAULT_REMOTE_GATEWAY, 'remote-desktop')
    ).toMatchObject({ allowed: false, level: 'L3', code: 'REMOTE_POLICY_DENIED' })

    let healthPasses = false
    let serveStatus: Record<string, unknown> = {}
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') return { stdout: JSON.stringify(serveStatus), stderr: '', exitCode: 0 }
      if (key.startsWith('serve --bg --https=443 ')) {
        const proxy = args[3]!
        serveStatus = {
          TCP: { 443: { HTTPS: true } },
          Web: { 'dev-box.tailnet.ts.net:443': { Handlers: { '/': { Proxy: proxy } } } }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      if (key === 'serve --https=443 off') {
        serveStatus = {}
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    })

    const tailscaleServe = new TailscaleServeService(runner, async () => healthPasses)
    const core = new PatchbayCore({ dataRoot: dir, inMemoryDb: true, tailscaleServeService: tailscaleServe })
    try {
      await core.gateway.start({ port: 0 })
      const unverified = await core.configureTailscaleServe()
      expect(unverified).toMatchObject({ ok: true, configured: true, verified: false })
      expect(core.getSettings().remoteGateway?.publicBaseUrl).toBeNull()

      healthPasses = true
      const verified = await core.configureTailscaleServe()
      expect(verified).toMatchObject({ ok: true, configured: true, verified: true, alreadyConfigured: true })
      expect(core.getSettings().remoteGateway?.publicBaseUrl).toBe('https://dev-box.tailnet.ts.net')

      const removed = await core.removeTailscaleServe()
      expect(removed).toMatchObject({ ok: true, removedUrl: 'https://dev-box.tailnet.ts.net' })
      expect(core.getSettings().remoteGateway?.publicBaseUrl).toBeNull()
    } finally {
      await core.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects configuring on a Funnel-enabled port and marks probed Funnel routes as public-funnel (P0-1)', async () => {
    const funnelStatus = JSON.stringify({
      TCP: { 443: { HTTPS: true } },
      AllowFunnel: { 'dev-box.tailnet.ts.net:443': true },
      Web: {
        'dev-box.tailnet.ts.net:443': {
          Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } }
        }
      }
    })
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') return { stdout: funnelStatus, stderr: '', exitCode: 0 }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    })
    const svc = new TailscaleServeService(runner, async () => true)
    const cfgRes = await svc.configure({ gatewayPort: GATEWAY_PORT })
    expect(cfgRes).toMatchObject({ ok: false, funnelEnabled: true, verified: false })
    expect(runner.mock.calls.some(([, args]) => args.includes('--bg'))).toBe(false)

    const probe = new TunnelProbeService(runner, async () => true)
    const probed = await probe.probeAll(GATEWAY_PORT)
    expect(probed.suggestedPublicUrl).toBeNull()
    expect(probed.providers[0]).toMatchObject({
      exposure: 'public-funnel',
      verified: false,
      stage: 'forwarding'
    })
  })

  it('treats non-Proxy root handlers (Path/Text) as conflicts and fails closed when serve status fails (P1-1)', async () => {
    const pathConflictRunner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return {
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true } },
            Web: {
              'dev-box.tailnet.ts.net:443': {
                Handlers: { '/': { Path: 'C:\\www' } }
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    })
    const res1 = await new TailscaleServeService(pathConflictRunner).configure({ gatewayPort: GATEWAY_PORT })
    expect(res1).toMatchObject({ ok: false, conflict: true })
    expect(pathConflictRunner.mock.calls.some(([, args]) => args.includes('--bg'))).toBe(false)

    const statusFailRunner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') return { stdout: '', stderr: 'permission denied', exitCode: 1 }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    })
    const res2 = await new TailscaleServeService(statusFailRunner).configure({ gatewayPort: GATEWAY_PORT })
    expect(res2).toMatchObject({ ok: false, configured: false })
    expect(statusFailRunner.mock.calls.some(([, args]) => args.includes('--bg'))).toBe(false)
  })

  it('re-reads latest publicBaseUrl after remove, clears matching multi-port removedUrls, and serializes concurrent calls (P1-2)', async () => {
    let currentUrl: string | null = 'https://dev-box.tailnet.ts.net:8443'
    let releaseOff: (() => void) | null = null
    const callOrder: string[] = []
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      callOrder.push(key)
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return {
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
            Web: {
              'dev-box.tailnet.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } } },
              'dev-box.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } } }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (key === 'serve --https=443 off') {
        return new Promise((resolve) => {
          releaseOff = () => resolve({ stdout: '', stderr: '', exitCode: 0 })
        })
      }
      if (key === 'serve --https=8443 off') {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    })

    const svc = new TailscaleServeService(runner)
    const updatePublicBaseUrl = vi.fn((next: string | null) => {
      currentUrl = next
    })
    const deps = {
      getGatewayStatus: () => ({ running: true, port: GATEWAY_PORT }),
      getRemoteGatewayConfig: () => ({ ...DEFAULT_REMOTE_GATEWAY, publicBaseUrl: currentUrl }),
      updatePublicBaseUrl,
      hostEpochId: 'ep-1',
      writeAudit: vi.fn()
    }

    // Start removeForHost; wait until blocked on 443 off, then verify second call queues behind it
    const p1 = svc.removeForHost(deps)
    await vi.waitFor(() => expect(releaseOff).toBeTruthy())
    const p2 = svc.removeForHost(deps)
    // While p1 is in flight, user changes publicBaseUrl to a completely different URL -> must NOT be wiped!
    currentUrl = 'https://custom-user.example'
    releaseOff!()
    const r1 = await p1
    expect(r1.removedUrls).toEqual(['https://dev-box.tailnet.ts.net', 'https://dev-box.tailnet.ts.net:8443'])
    expect(updatePublicBaseUrl).not.toHaveBeenCalled()

    // Release second queued call's 443 off; this time point currentUrl at the second port (8443) -> MUST be wiped!
    await vi.waitFor(() => expect(callOrder.filter((c) => c === 'serve --https=443 off').length).toBe(2))
    currentUrl = 'https://dev-box.tailnet.ts.net:8443'
    releaseOff!()
    await p2
    expect(updatePublicBaseUrl).toHaveBeenCalledWith(null)
  })

  it('rolls back newly created Serve route when Funnel is enabled mid-configure and skips settings writes after dispose (P2-3)', async () => {
    let statusCalls = 0
    let releaseApply: (() => void) | null = null
    const runner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        statusCalls += 1
        if (statusCalls === 1) return { stdout: '{}', stderr: '', exitCode: 0 }
        return {
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true } },
            AllowFunnel: { 'dev-box.tailnet.ts.net:443': true },
            Web: {
              'dev-box.tailnet.ts.net:443': {
                Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } }
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (key === `serve --bg --https=443 http://127.0.0.1:${GATEWAY_PORT}`) {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      if (key === 'serve --https=443 off') {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: `unexpected: ${key}`, exitCode: 1 }
    })
    const svc = new TailscaleServeService(runner, async () => true)
    const res = await svc.configure({ gatewayPort: GATEWAY_PORT })
    expect(res).toMatchObject({ ok: false, configured: false, funnelEnabled: true, publicUrl: null })
    expect(runner).toHaveBeenCalledWith('tailscale', ['serve', '--https=443', 'off'])

    // Disposed mid-flight must not call updatePublicBaseUrl or writeAudit
    const slowRunner = makeRunner((_cmd, args) => {
      const key = args.join(' ')
      if (key === 'version') return { stdout: '1.80.0', stderr: '', exitCode: 0 }
      if (key === 'status --json') return { stdout: ONLINE_STATUS, stderr: '', exitCode: 0 }
      if (key === 'serve status --json') {
        return new Promise((resolve) => {
          releaseApply = () =>
            resolve({
              stdout: JSON.stringify({
                TCP: { 443: { HTTPS: true } },
                Web: { 'dev-box.tailnet.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${GATEWAY_PORT}` } } } }
              }),
              stderr: '',
              exitCode: 0
            })
        })
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    const slowSvc = new TailscaleServeService(slowRunner, async () => true)
    const updatePublicBaseUrl = vi.fn()
    const writeAudit = vi.fn()
    const pending = slowSvc.configureForHost({
      getGatewayStatus: () => ({ running: true, port: GATEWAY_PORT }),
      getRemoteGatewayConfig: () => ({ ...DEFAULT_REMOTE_GATEWAY }),
      updatePublicBaseUrl,
      hostEpochId: 'ep-1',
      writeAudit
    })
    await vi.waitFor(() => expect(releaseApply).toBeTruthy())
    slowSvc.dispose()
    releaseApply!()
    await pending
    expect(updatePublicBaseUrl).not.toHaveBeenCalled()
    expect(writeAudit).not.toHaveBeenCalled()
  })
})
