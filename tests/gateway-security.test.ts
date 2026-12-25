import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sanitizeSettingsForBackupArchive } from '@core/backup/DataBackupService'
import { DEFAULT_REMOTE_GATEWAY, SettingsStore } from '@core/config/SettingsStore'
import { EventRingBuffer } from '@core/adapters/EventRingBuffer'
import type { IAgentAdapter } from '@core/adapters/types'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { DevicePairingService } from '@core/gateway/DevicePairingService'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore, type PatchbayCoreOptions } from '@core/services/PatchbayCore'
import {
  buildGatewayDraftFromConfig,
  countGatewayDraftChanges,
  validateGatewayExtraAllowedOriginsInput
} from '@renderer/utils/settingsHelpers'
import type { GatewayClientFrame, GatewayServerFrame, PairExchangeResponse, RemoteDeviceKind } from '@shared/gateway'
import { MAX_GATEWAY_EXTRA_ALLOWED_ORIGINS, validateGatewayExtraAllowedOrigins } from '@shared/gatewayUrl'

const cores: PatchbayCore[] = []
const roots: string[] = []
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-gateway-test-'))
  roots.push(root)
  return root
}
function host(options?: PatchbayCoreOptions) {
  const core = new PatchbayCore({ dataRoot: temp(), ...options })
  cores.push(core)
  return core
}
afterEach(async () => {
  try {
    for (const core of cores.splice(0)) await core.dispose()
  } finally {
    vi.restoreAllMocks()
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  }
})
async function start(core: PatchbayCore) {
  return (await core.gateway.start({ port: 0 })).port!
}
function request(port: number, route: string, options: { body?: unknown; headers?: http.OutgoingHttpHeaders; method?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route,
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'), headers: options.headers }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body))
  })
}
function exchange(port: number, code: string, deviceKind: RemoteDeviceKind = 'mobile-pwa') {
  return request(port, '/api/pair/exchange', { body: { code, deviceName: 'Test client', deviceKind } })
}
async function pair(core: PatchbayCore, port: number, deviceKind?: RemoteDeviceKind) {
  const result = await exchange(
    port,
    core.createPairingCode(deviceKind === 'remote-desktop' ? { allowedKind: 'remote-desktop' } : undefined).code,
    deviceKind
  )
  expect(result.status).toBe(200)
  return JSON.parse(result.text) as PairExchangeResponse
}
function openClient(port: number, headers?: http.OutgoingHttpHeaders) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', { headers })
  const frames: GatewayServerFrame[] = []
  let wake: ((frame: GatewayServerFrame) => void) | undefined
  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString()) as GatewayServerFrame
    if (wake) { const deliver = wake; wake = undefined; deliver(frame) }
    else frames.push(frame)
  })
  const next = (): Promise<GatewayServerFrame> => frames.length
    ? Promise.resolve(frames.shift()!) : new Promise(resolve => { wake = resolve })
  const send = (frame: GatewayClientFrame) => ws.send(JSON.stringify(frame))
  const roundTrip = (frame: GatewayClientFrame) => { send(frame); return next() }
  return { ws, opened: once(ws, 'open'), closed: once(ws, 'close'), next, send, roundTrip,
    rpc: (method: string, ...args: unknown[]) => roundTrip({ type: 'rpc.req', id: 'call', method, args }) }
}
async function login(port: number, token: string) {
  const client = openClient(port)
  await client.opened
  expect(await client.roundTrip({ type: 'auth.hello', clientKind: 'remote-desktop', token })).toMatchObject({ type: 'auth.ok' })
  return client
}
async function upgradeStatus(port: number, route: string, origin?: string) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + route, { origin })
  const [req, res] = await once(ws, 'unexpected-response') as [http.ClientRequest, http.IncomingMessage]
  res.resume()
  req.destroy()
  return res.statusCode
}

describe('P4.1 host security boundaries', () => {
  it('T1: merges old settings, clamps host/port/origin/limits and only binds the loopback interface', async () => {
    const paths = createPatchbayPaths(temp())
    fs.writeFileSync(paths.settingsPath, '{"defaultEngine":"codex"}')
    const store = new SettingsStore(paths)
    expect(store.get().remoteGateway).toEqual(DEFAULT_REMOTE_GATEWAY)
    const cfg = { ...DEFAULT_REMOTE_GATEWAY, host: '0.0.0.0' as '127.0.0.1', port: 999,
      publicBaseUrl: 'file:///bad', maxActiveConnections: 99 }
    expect(store.update({ remoteGateway: cfg }).remoteGateway).toEqual({ ...DEFAULT_REMOTE_GATEWAY, maxActiveConnections: 32 })
    expect(store.update({ remoteGateway: { ...cfg, maxActiveConnections: -1, publicBaseUrl: 'https://tunnel.test/' } }).remoteGateway)
      .toMatchObject({ maxActiveConnections: 1, publicBaseUrl: 'https://tunnel.test' })
    expect(store.update({ remoteGateway: { ...cfg, publicBaseUrl: 'https://tunnel.test/path' } }).remoteGateway)
      .toMatchObject({ publicBaseUrl: null })
    expect(store.update({ remoteGateway: { ...cfg, publicBaseUrl: 'http://tunnel.test' } }).remoteGateway)
      .toMatchObject({ publicBaseUrl: null })
    const core = host()
    for (const addr of ['0.0.0.0', '192.168.1.10']) await expect(core.gateway.start({ host: addr, port: 0 })).rejects.toThrow('127.0.0.1')
    const listen = vi.spyOn(http.Server.prototype, 'listen')
    const port = await start(core)
    expect(listen).toHaveBeenCalledWith(0, '127.0.0.1', expect.any(Function))
    expect(core.getGatewayStatus()).toMatchObject({ running: true, host: '127.0.0.1', port, baseUrl: 'http://127.0.0.1:' + port })
    expect(await core.stopGateway()).toMatchObject({ running: false, port: null })
  })

  it('T2/T3: rejects foreign origins and query credentials before HTTP or WS handling', async () => {
    const core = host()
    core.updateSettings({ remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, publicBaseUrl: 'https://tunnel.test' } })
    const port = await start(core)
    for (const origin of [undefined, 'http://127.0.0.1:' + port, 'https://tunnel.test', 'https://evil.example']) {
      const res = await request(port, '/api/health', { headers: origin ? { Origin: origin } : {} })
      expect(res.headers['access-control-allow-origin']).not.toBe('*')
      expect(res.status).toBe(origin === 'https://evil.example' ? 403 : 200)
      if (res.status === 200) expect(JSON.parse(res.text)).toEqual({
        ok: true, service: 'patchbay-gateway', version: '0.1.0', protocolVersion: 1, hostEpochId: core.hostEpochId
      })
    }
    expect(await upgradeStatus(port, '/ws', 'https://evil.example')).toBe(403)
    for (const key of ['token', 'access_token', 'auth']) {
      expect((await request(port, '/api/health?' + key + '=test')).status).toBe(400)
      expect(await upgradeStatus(port, '/ws?' + key + '=test')).toBe(400)
    }
    const client = openClient(port, { origin: 'https://tunnel.test' })
    await client.opened
    client.ws.close()
  })

  it('T2 extraAllowedOrigins: validates, sanitizes, allows forwarded loopback & secondary HTTPS origins live, and strips in backup', async () => {
    expect(validateGatewayExtraAllowedOrigins('http://127.0.0.1:39291/\nhttps://v6.example.com:28443/, http://127.0.0.1:39291')).toEqual({
      valid: true,
      normalized: ['http://127.0.0.1:39291', 'https://v6.example.com:28443'],
      error: null
    })
    expect(validateGatewayExtraAllowedOrigins('*').valid).toBe(false)
    expect(validateGatewayExtraAllowedOrigins('https://*.example.com').valid).toBe(false)
    expect(validateGatewayExtraAllowedOrigins('http://not-loopback.example:39291').valid).toBe(false)
    expect(validateGatewayExtraAllowedOrigins('https://v6.example.com:28443/sub').valid).toBe(false)
    const tooMany = Array.from(
      { length: MAX_GATEWAY_EXTRA_ALLOWED_ORIGINS + 1 },
      (_, idx) => `http://127.0.0.1:${39300 + idx}`
    )
    expect(validateGatewayExtraAllowedOrigins(tooMany).valid).toBe(false)

    const core = host()
    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        publicBaseUrl: 'https://primary.example.com:28443',
        extraAllowedOrigins: [
          'http://127.0.0.1:39291/',
          'https://secondary.example.com:28443',
          'http://evil.example',
          '*',
          'https://secondary.example.com:28443'
        ]
      }
    })
    expect(core.getSettings().remoteGateway?.extraAllowedOrigins).toEqual([
      'http://127.0.0.1:39291',
      'https://secondary.example.com:28443'
    ])

    const port = await start(core)
    expect((await request(port, '/api/health', { headers: { Origin: 'http://127.0.0.1:39291' } })).status).toBe(200)
    expect((await request(port, '/api/health', { headers: { Origin: 'https://secondary.example.com:28443' } })).status).toBe(200)
    expect((await request(port, '/api/health', { headers: { Origin: 'http://127.0.0.1:39292' } })).status).toBe(403)
    expect(await upgradeStatus(port, '/ws', 'http://127.0.0.1:39292')).toBe(403)

    const wsAllowed = openClient(port, { origin: 'http://127.0.0.1:39291' })
    await wsAllowed.opened
    wsAllowed.ws.close()

    // Live update takes effect without restarting gateway
    core.updateSettings({
      remoteGateway: {
        ...core.getSettings().remoteGateway!,
        extraAllowedOrigins: ['http://127.0.0.1:39292']
      }
    })
    expect((await request(port, '/api/health', { headers: { Origin: 'http://127.0.0.1:39292' } })).status).toBe(200)
    expect((await request(port, '/api/health', { headers: { Origin: 'http://127.0.0.1:39291' } })).status).toBe(403)

    // Backup archive sanitizer clears extraAllowedOrigins
    const sanitized = sanitizeSettingsForBackupArchive(core.getSettings())
    expect(sanitized.remoteGateway?.extraAllowedOrigins).toEqual([])

    // Settings UI draft helpers track dirty state & validation cleanly
    const baseline = core.getSettings().remoteGateway!
    const draft = buildGatewayDraftFromConfig(baseline)
    expect(draft.extraAllowedOriginsInput).toBe('http://127.0.0.1:39292')
    expect(countGatewayDraftChanges(baseline, draft)).toBe(0)
    expect(
      countGatewayDraftChanges(baseline, { ...draft, extraAllowedOriginsInput: 'http://127.0.0.1:39292/' })
    ).toBe(0)
    expect(
      countGatewayDraftChanges(baseline, {
        ...draft,
        extraAllowedOriginsInput: 'http://127.0.0.1:39292\nhttp://127.0.0.1:39293'
      })
    ).toBe(1)
    expect(validateGatewayExtraAllowedOriginsInput('http://127.0.0.1:39293').normalized).toEqual([
      'http://127.0.0.1:39293'
    ])
  })

  it('T3: authenticates the first frame only, ignores cookies and bounds pending connections', async () => {
    const core = host({ gatewayAuthTimeoutMs: 100 })
    core.updateSettings({ remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, maxActiveConnections: 1 } })
    const port = await start(core)
    const { token } = await pair(core, port)
    const waiting = openClient(port)
    await waiting.opened
    const excess = openClient(port)
    await excess.opened
    expect(await excess.next()).toMatchObject({ type: 'auth.err', code: 'CONNECTION_LIMIT' })
    expect((await excess.closed)[0]).toBe(4008)
    expect(await waiting.next()).toMatchObject({ type: 'auth.err', code: 'AUTH_TIMEOUT' })
    expect((await waiting.closed)[0]).toBe(4001)
    for (const frame of [
      { type: 'rpc.req', id: 'early', method: 'getWorkspace', args: [] },
      { type: 'sub.sessions', subscribe: true },
      { type: 'replay.req', id: 'early', sessionId: 'any', afterSeq: 0, hostEpochId: core.hostEpochId },
      { type: 'auth.hello', token: 'invalid', clientKind: 'mobile-pwa' }
    ] satisfies GatewayClientFrame[]) {
      const client = openClient(port, { Cookie: 'token=' + token })
      await client.opened
      expect(await client.roundTrip(frame)).toMatchObject({ type: 'auth.err', code: 'INVALID_TOKEN' })
      expect((await client.closed)[0]).toBe(4001)
    }
  })

  it('T4: tickets expire, replace and consume atomically; only independently salted HMACs persist', async () => {
    let now = 1000000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const core = host()
    const port = await start(core)
    const old = core.createPairingCode()
    const expired = core.createPairingCode()
    expect((await exchange(port, old.code)).status).toBe(401)
    now += 120000
    expect((await exchange(port, expired.code)).status).toBe(401)
    const ticket = core.createPairingCode()
    expect(ticket.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/)
    expect(JSON.parse(ticket.qrPayload)).toEqual({ v: 1, baseUrl: ticket.baseUrl, code: ticket.code, expiresAt: now + 120000 })
    const formatted = ticket.code.toLowerCase().slice(0, 4) + ' - ' + ticket.code.slice(4)
    const attempts = await Promise.all([exchange(port, formatted), exchange(port, formatted)])
    expect(attempts.map(a => a.status).sort()).toEqual([200, 401])
    const { token, deviceId } = JSON.parse(attempts.find(a => a.status === 200)!.text) as PairExchangeResponse
    expect(/^pb_dev_[\w-]{43}$/.test(token)).toBe(true)
    await pair(core, port)
    const rows = core.database.db.prepare('SELECT * FROM paired_devices').all() as Array<{
      id: string; token_hash: string; token_salt: string; token_prefix: string
    }>
    expect(JSON.stringify(rows).includes(token)).toBe(false)
    const row = rows.find(r => r.id === deviceId)!
    expect(row.token_salt).toMatch(/^[a-f0-9]{32}$/)
    expect(row.token_prefix === token.slice(0, 10)).toBe(true)
    expect(row.token_hash === crypto.createHmac('sha256', row.token_salt).update(token).digest('hex')).toBe(true)
    expect(new Set(rows.map(r => r.token_salt)).size).toBe(2)
    expect(core.listPairedDevices()[0]).not.toHaveProperty('token_hash')
    const memoryOnly = core.createPairingCode()
    const restarted = new DevicePairingService(core.database.db)
    expect(restarted.exchangePairingCode({ code: memoryOnly.code, deviceName: 'x' }).ok).toBe(false)
    expect(restarted.verifyDeviceToken(token).ok).toBe(true)
  })

  it('T4: caps the request body, invalidates on the fifth failure and enforces cooldown across tickets', async () => {
    let now = 1000000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const core = host()
    const port = await start(core)
    expect((await exchange(port, 'x'.repeat(65536))).status).toBe(413)
    const ticket = core.createPairingCode()
    for (let i = 1; i <= 5; i++) expect((await exchange(port, 'wrong')).status).toBe(i === 5 ? 429 : 401)
    expect((await exchange(port, ticket.code)).status).toBe(429)
    now += 60001
    expect((await exchange(port, ticket.code)).status).toBe(401)
    for (let i = 0; i < 4; i++) await exchange(port, 'wrong')
    const replacement = core.createPairingCode()
    expect((await exchange(port, replacement.code)).status).toBe(429)
    now += 60001
    expect((await exchange(port, replacement.code)).status).toBe(200)
    expect(core.listRemoteAuditLogs().map(e => e.event)).toContain('pair.rate_limited')
  })

  it('T5: revoking a device disconnects all its subscriptions immediately, and persists rejection', async () => {
    const core = host()
    const port = await start(core)
    const { deviceId, token } = await pair(core, port)
    const clients = await Promise.all([login(port, token), login(port, token)])
    for (const c of clients) {
      c.send({ type: 'sub.sessions', subscribe: true })
      expect(await c.roundTrip({ type: 'ping', ts: 44 })).toMatchObject({ type: 'pong', ts: 44 })
    }
    expect(core.listPairedDevices()[0].activeConnections).toBe(2)
    const before = performance.now()
    core.revokePairedDevice(deviceId)
    for (const c of clients) {
      expect(await c.next()).toMatchObject({ type: 'session.revoked' })
      expect((await c.closed)[0]).toBe(4003)
    }
    expect(performance.now() - before).toBeLessThan(200)
    expect(core.getGatewayStatus()).toMatchObject({ activeConnections: 0, pairedDeviceCount: 0 })
    const rejected = openClient(port)
    await rejected.opened
    expect(await rejected.roundTrip({ type: 'auth.hello', token, clientKind: 'remote-desktop' })).toMatchObject({ type: 'auth.err', code: 'REVOKED' })
    expect((await rejected.closed)[0]).toBe(4003)
  })

  it('T6: enforces all privilege levels at RPC dispatch using the paired identity, not the hello kind', async () => {
    const core = host()
    const port = await start(core)
    core.updateSettings({ svnPath: 'C:\\host\\svn.exe', externalIde: {
      ...core.getSettings().externalIde, executablePath: 'C:\\host\\ide.exe'
    } })
    const mobile = await login(port, (await pair(core, port)).token)
    expect(await mobile.rpc('getWorkspace')).toMatchObject({ ok: true, data: { projects: [] } })
    expect(await mobile.rpc('getSettings')).toMatchObject({ ok: true, data: {
      svnPath: '[configured]', externalIde: { executablePath: '[configured]' }
    } })
    expect(core.getSettings().svnPath).toBe('C:\\host\\svn.exe')
    const spy = vi.spyOn(core, 'startPromptAsync').mockResolvedValue(undefined)
    for (const mode of ['auto', undefined, 'read-only']) {
      await mobile.rpc('sendPrompt', { sessionId: 's1', text: 'private prompt', mode })
      expect(spy.mock.lastCall?.[0].mode).toBe(mode === 'read-only' ? mode : 'approve-edits')
    }
    const project = core.createProject({ rootPath: temp() })
    const readonly = core.createSession({ projectId: project.id, engine: 'agy', mode: 'read-only' })
    for (const mode of [undefined, 'auto']) {
      await mobile.rpc('sendPrompt', { sessionId: readonly.id, text: 'inherited', mode })
      expect(spy.mock.lastCall?.[0].mode).toBe('read-only')
    }
    const denied: [string, ...unknown[]][] = [
      ['setSessionMode', 's1', 'auto'], ['updateSession', 's1', { neverExpire: true }],
      ['updateSession', 's1', { mode: 'auto' }], ['updateSession', 's1', { engine: 'agy' }],
      ['revertAllDiff'], ['undoDiffAction'], ['vcsRevertFiles'], ['deleteSession'], ['batchSessions', { action: 'delete' }],
      ['createTerminal'], ['updateSettings'], ['openInExternalIde'], ['pickDirectory'],
      ['exportSessionMarkdown', 's1', {}, true], ['exportUsageReport', {}, 'json', true],
      ['startGateway'], ['stopGateway'], ['createPairingCode'], ['revokePairedDevice'], ['dispose'], ['constructor']
    ]
    for (const [method, ...args] of denied) expect(await mobile.rpc(method, ...args), method).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
    core.updateSettings({ remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, allowRemoteTerminal: true } })
    expect(await mobile.roundTrip({ type: 'sub.terminal', subscribe: true })).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
    const desktop = await login(port, (await pair(core, port, 'remote-desktop')).token)
    const tty = vi.spyOn(core, 'listTerminals').mockReturnValue([])
    expect(await mobile.rpc('listTerminals')).toMatchObject({ ok: false })
    expect(await desktop.rpc('listTerminals', 'p')).toMatchObject({ ok: true, data: [] })
    expect(tty).toHaveBeenCalledTimes(1)
    const audit = core.listRemoteAuditLogs()
    for (const level of ['L1', 'L2', 'L3']) expect(audit.some(e => e.level === level && !e.allowed)).toBe(true)
    expect(JSON.stringify(audit)).not.toContain('private prompt')
  })

  it('T6: preserves safe defaults, permits host opt-ins and enforces the decoded attachment limit', async () => {
    const core = host()
    const projectId = core.createProject({ rootPath: temp() }).id
    const port = await start(core)
    const client = await login(port, (await pair(core, port)).token)
    core.updateSettings({ defaultMode: 'read-only' })
    expect(await client.rpc('createSession', { projectId, engine: 'agy' })).toMatchObject({ ok: true, data: { mode: 'read-only' } })
    expect(await client.rpc('createSession', { projectId, engine: 'agy', mode: 'auto' })).toMatchObject({ ok: true, data: { mode: 'approve-edits' } })
    const switched = vi.spyOn(core, 'switchSessionEngine').mockRejectedValue(new Error('test adapter not started'))
    await client.rpc('switchSessionEngine', { mode: 'auto' })
    expect(switched.mock.lastCall?.[0].mode).toBe('approve-edits')
    const settings = { ...DEFAULT_REMOTE_GATEWAY, allowRemoteDiscard: true, allowRemoteExternalIde: true }
    core.updateSettings({ remoteGateway: settings })
    const revert = vi.spyOn(core, 'revertAllDiff').mockRejectedValue(new Error('test only'))
    await client.rpc('revertAllDiff', 's', 'f')
    expect(revert).toHaveBeenCalledTimes(1)
    const ide = vi.spyOn(core, 'testExternalIde').mockResolvedValue({ launched: false, args: [], executablePath: '' })
    expect(await client.rpc('testExternalIde', { executablePath: 'not-from-host' })).toMatchObject({ ok: true })
    expect(ide).toHaveBeenCalledWith()
    expect(await client.rpc('deleteSession')).toMatchObject({ code: 'REMOTE_POLICY_DENIED' })
    for (const size of [10 * 1024 * 1024, 10 * 1024 * 1024 + 1]) {
      const data = Buffer.alloc(size).toString('base64')
      const verdict = core.remotePolicy.evaluateRpc(
        'stageImageAttachment',
        [{ sessionId: 's1', fileName: 'paste.png', mimeType: 'image/png', base64Data: data }],
        settings,
        'mobile-pwa'
      )
      expect(verdict.allowed).toBe(size === 10 * 1024 * 1024)
    }
    // RV-037: missing/invalid sessionId, fileName, or mimeType must be rejected at RemotePolicyGuard
    for (const badPayload of [
      { base64Data: 'YQ==' },
      { sessionId: '.', fileName: 'a.png', mimeType: 'image/png', base64Data: 'YQ==' },
      { sessionId: '_vcs_trash', fileName: 'a.png', mimeType: 'image/png', base64Data: 'YQ==' },
      { sessionId: 's1', fileName: 'bad\r\n.png', mimeType: 'image/png', base64Data: 'YQ==' },
      { sessionId: 's1', fileName: 'a.png', mimeType: '', base64Data: 'YQ==' }
    ]) {
      expect(
        core.remotePolicy.evaluateRpc('stageImageAttachment', [badPayload], settings, 'mobile-pwa').allowed
      ).toBe(false)
    }
    // RV-036: undoDiffAction is gated by allowRemoteDiscard (L2)
    expect(
      core.remotePolicy.evaluateRpc('undoDiffAction', ['s1', 'a.ts'], { ...DEFAULT_REMOTE_GATEWAY, allowRemoteDiscard: false }, 'mobile-pwa')
    ).toMatchObject({ allowed: false, level: 'L2', code: 'REMOTE_POLICY_DENIED' })
    expect(
      core.remotePolicy.evaluateRpc('undoDiffAction', ['s1', 'a.ts'], { ...DEFAULT_REMOTE_GATEWAY, allowRemoteDiscard: true }, 'mobile-pwa')
    ).toMatchObject({ allowed: true, level: 'L2' })
  })

  it('can stop during startup, restart, and release the port and all WS clients on forced shutdown', async () => {
    const core = host()
    const starting = core.gateway.start({ port: 0 })
    const stopping = core.gateway.stop()
    await expect(starting).rejects.toThrow('取消')
    await stopping
    const port = await start(core)
    const client = await login(port, (await pair(core, port)).token)
    core.gateway.forceStopSync()
    await client.closed
    expect(core.getGatewayStatus()).toMatchObject({ running: false, activeConnections: 0 })
    expect((await core.gateway.start({ port })).port).toBe(port)
  })

  it('T7: concurrent remote/local decisions forward once, broadcast once and reject conflicts', async () => {
    let release!: () => void
    const gate = new Promise<void>(done => { release = done })
    const respondApproval = vi.fn(() => gate)
    const adapter: IAgentAdapter = {
      engine: 'agy', respondApproval, ensureSession: async p => p.sessionId, abortTurn: async () => {},
      setMode: async () => {}, compactSession: async () => ({ method: 'mock' }), closeSession: async () => {},
      disposeAll: async () => {}, sendPrompt: async (p, cb) => cb.onEvent(p.sessionId, {
        type: 'approval.request', requestId: 'r', kind: 'file', summary: 'review', rawPayload: {}
      })
    }
    const core = host({ adapters: { agy: adapter } })
    const project = core.createProject({ rootPath: temp() })
    const { id: sessionId } = core.createSession({ projectId: project.id, engine: 'agy' })
    await core.sendPrompt({ sessionId, text: 'review' })
    const port = await start(core)
    const { deviceId, token } = await pair(core, port)
    const remote = await login(port, token)
    const observer = await login(port, token)
    observer.send({ type: 'sub.sessions', subscribe: true })
    await observer.roundTrip({ type: 'ping', ts: 1 })
    const input = { sessionId, requestId: 'r', decision: 'allow' } as const
    const rpc = remote.rpc('respondApproval', input)
    await vi.waitFor(() => expect(respondApproval).toHaveBeenCalledTimes(1))
    const duplicate = core.respondApproval(input)
    await expect(core.respondApproval({ ...input, decision: 'deny' })).rejects.toThrow('其他设备')
    release()
    expect(await rpc).toMatchObject({ ok: true })
    await duplicate
    expect(await observer.next()).toMatchObject({ type: 'event.session', envelope: {
      sessionId, event: { type: 'approval.resolved', resolvedBy: 'remote', deviceId, requestId: 'r', decision: 'allow' }
    } })
    await core.respondApproval(input)
    expect(respondApproval).toHaveBeenCalledTimes(1)
    expect(core.getSessionRuntime(sessionId).pendingApprovals).toEqual([])
    expect(core.replaySessionEvents(sessionId, 0).filter(e => e.event.type === 'approval.resolved')).toHaveLength(1)
    expect(core.listRemoteAuditLogs().find(e => e.method === 'respondApproval')).toMatchObject({ sessionId, decision: 'allow', deviceId })
  })

  it('T8: serves only real static descendants, isolates and rotates allowlisted audit records', async () => {
    const staticDir = temp()
    const business = temp()
    fs.writeFileSync(path.join(staticDir, 'index.html'), 'test page')
    const core = host({ gatewayStaticDir: staticDir })
    core.createProject({ rootPath: business })
    // A directory junction does not require the Windows symlink privilege.
    fs.symlinkSync(core.paths.dataRoot, path.join(staticDir, 'outside'), 'junction')
    const port = await start(core)
    expect((await request(port, '/')).text).toBe('test page')
    expect((await request(port, '/', { method: 'HEAD' })).text).toBe('')
    for (const route of ['/../settings.json', '/%2e%2e/settings.json', '/outside/settings.json', '/%00', '/%zz']) {
      expect((await request(port, route)).status, route).toBe(403)
    }
    expect((await request(port, '/api/missing')).status).toBe(404)
    const { code } = core.createPairingCode()
    const { token, deviceId } = JSON.parse((await exchange(port, code)).text) as PairExchangeResponse
    const remote = await login(port, token)
    vi.spyOn(core, 'startPromptAsync').mockResolvedValue(undefined)
    await remote.rpc('sendPrompt', { text: 'audit-private-prompt' })
    await remote.rpc('updateSettings')
    await remote.rpc('createPairingCode')
    core.revokePairedDevice(deviceId)
    expect(core.paths.remoteAuditLogPath).toBe(path.join(core.paths.dataRoot, 'logs', 'remote-audit.jsonl'))
    const log = fs.readFileSync(core.paths.remoteAuditLogPath, 'utf8')
    for (const secret of [code, token, 'audit-private-prompt']) expect(log.includes(secret)).toBe(false)
    for (const event of ['pair.created', 'pair.success', 'auth.ok', 'rpc', 'device.revoked']) expect(log).toContain(event)
    const guard = new RemotePolicyGuard(core.paths, { maxAuditFileBytes: 1 })
    for (let i = 0; i < 4; i++) guard.writeAudit({ event: 'rpc', allowed: false, reason: token, durationMs: i })
    expect(fs.readdirSync(core.paths.logsDir).sort()).toEqual(['remote-audit.1.jsonl', 'remote-audit.2.jsonl', 'remote-audit.jsonl'])
    expect(guard.listAuditLogs(2).map(e => e.durationMs)).toEqual([3, 2])
    expect(JSON.stringify(guard.listAuditLogs()).includes(token)).toBe(false)
    expect(fs.readdirSync(business)).toEqual([])
  })

  it('returns replay metadata and distinguishes increment, epoch change, eviction and cursor ahead', async () => {
    const ring = new EventRingBuffer(10)
    expect(ring.replayWithMeta('s', 0)).toEqual({ events: [], oldestSeq: null, latestSeq: 0, truncated: false })
    const core = host()
    for (let i = 1; i <= 501; i++) core.events.push('s', { type: 'text.delta', text: String(i) })
    expect(core.replaySessionEventsWithMeta('s', 0)).toMatchObject({ oldestSeq: 2, latestSeq: 501, truncated: true })
    const port = await start(core)
    const client = await login(port, (await pair(core, port)).token)
    const replay = (afterSeq: number, hostEpochId: string = core.hostEpochId) =>
      client.roundTrip({ type: 'replay.req', id: 'r', sessionId: 's', afterSeq, hostEpochId })
    expect(await replay(500)).toMatchObject({ type: 'replay.res', snapshotRequired: false, events: [{ seq: 501 }] })
    expect(await replay(0, 'previous')).toMatchObject({ snapshotRequired: true, reason: 'epoch-mismatch', events: [] })
    expect(await replay(0)).toMatchObject({ snapshotRequired: true, reason: 'window-evicted', events: [] })
    expect(await replay(502)).toMatchObject({ snapshotRequired: true, reason: 'seq-ahead', events: [] })
  })

  it('rate-limits WS auth.hello brute force, caps unauthenticated slots & validates batchSessions payload', async () => {
    let now = 2_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const core = host({ gatewayAuthTimeoutMs: 500 })
    core.updateSettings({ remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, maxActiveConnections: 4 } })
    const port = await start(core)
    const { token } = await pair(core, port)

    // Pending unauthenticated slots capped to floor(4 / 2) = 2 while leaving capacity for authenticated clients
    const pending1 = openClient(port)
    await pending1.opened
    const pending2 = openClient(port)
    await pending2.opened
    const pending3 = openClient(port)
    await pending3.opened
    expect(await pending3.next()).toMatchObject({ type: 'auth.err', code: 'CONNECTION_LIMIT' })
    expect((await pending3.closed)[0]).toBe(4008)
    pending1.ws.close()
    pending2.ws.close()
    await Promise.all([pending1.closed, pending2.closed])

    // Repeated invalid auth.hello attempts lock out further token brute-force via 4008 CONNECTION_LIMIT
    for (let i = 0; i < 8; i++) {
      const c = openClient(port)
      await c.opened
      expect(await c.roundTrip({ type: 'auth.hello', clientKind: 'mobile-pwa', token: `pb_dev_wrong_${i}` })).toMatchObject({
        type: 'auth.err',
        code: 'INVALID_TOKEN'
      })
      await c.closed
    }
    const locked = openClient(port)
    await locked.opened
    expect(await locked.roundTrip({ type: 'auth.hello', clientKind: 'mobile-pwa', token })).toMatchObject({
      type: 'auth.err',
      code: 'CONNECTION_LIMIT'
    })
    expect((await locked.closed)[0]).toBe(4008)

    // Advance past auth cooldown and confirm valid batchSessions works while malformed payloads are denied
    now += 31_000
    const mobile = await login(port, token)
    expect(await mobile.rpc('batchSessions', 'not-an-object')).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
    expect(await mobile.rpc('batchSessions', { action: 'archive', sessionIds: [] })).toMatchObject({
      ok: false,
      code: 'REMOTE_POLICY_DENIED'
    })
    expect(await mobile.rpc('batchSessions', { action: 'unknown', sessionIds: ['s1'] })).toMatchObject({
      ok: false,
      code: 'REMOTE_POLICY_DENIED'
    })
  })

  it('T8: counts revoked token attempts toward rate-limiting, handles CORS preflight, and blocks pipelined auth frames', async () => {
    let now = 3_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const core = host()
    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        publicBaseUrl: 'https://tunnel.test',
        maxActiveConnections: 6
      }
    })
    const port = await start(core)
    const { deviceId, token } = await pair(core, port)
    core.revokePairedDevice(deviceId)

    // Repeated revoked-token probes must hit rate limit just like invalid tokens
    for (let i = 0; i < 8; i++) {
      const c = openClient(port)
      await c.opened
      expect(await c.roundTrip({ type: 'auth.hello', clientKind: 'mobile-pwa', token })).toMatchObject({
        type: 'auth.err',
        code: 'REVOKED'
      })
      await c.closed
    }
    const locked = openClient(port)
    await locked.opened
    expect(await locked.roundTrip({ type: 'auth.hello', clientKind: 'mobile-pwa', token })).toMatchObject({
      type: 'auth.err',
      code: 'CONNECTION_LIMIT'
    })
    expect((await locked.closed)[0]).toBe(4008)

    // CORS preflight succeeds cleanly for allowed Origin and rejects foreign Origin
    const allowedPreflight = await request(port, '/api/pair/exchange', {
      method: 'OPTIONS',
      headers: { Origin: 'https://tunnel.test' }
    })
    expect(allowedPreflight.status).toBe(204)
    expect(allowedPreflight.headers['access-control-allow-origin']).toBe('https://tunnel.test')
    expect(allowedPreflight.headers['access-control-allow-methods']).toContain('POST')

    const deniedPreflight = await request(port, '/api/pair/exchange', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' }
    })
    expect(deniedPreflight.status).toBe(403)

    // Duplicate auth.hello frame after initial authentication is rejected with 1008 Invalid frame
    now += 31_000
    const { token: freshToken } = await pair(core, port)
    const dupAuthClient = await login(port, freshToken)
    dupAuthClient.send({ type: 'auth.hello', clientKind: 'mobile-pwa', token: freshToken })
    expect((await dupAuthClient.closed)[0]).toBe(1008)
  })

  it('S1-2: serves strict CSP headers on static assets, blocks escaped static files, and validates remote VCS/session bounds', async () => {
    const staticDir = temp()
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>pwa</body></html>')
    const core = host({ gatewayStaticDir: staticDir })
    const port = await start(core)

    const rootRes = await request(port, '/')
    expect(rootRes.status).toBe(200)
    const csp = String(rootRes.headers['content-security-policy'] ?? '')
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")

    // Malformed publicBaseUrl never throws synchronously inside requestError
    core.updateSettings({
      remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, publicBaseUrl: 'not-a-valid-url' }
    })
    const badOriginRes = await request(port, '/api/health', {
      headers: { Origin: 'https://evil.example' }
    })
    expect(badOriginRes.status).toBe(403)

    // RemotePolicyGuard validates getVcsLog, updateSession, and strips recentProjects from settings
    const settings = {
      ...core.getSettings(),
      svnPath: 'C:\\svn\\svn.exe',
      recentProjects: [{ id: 'p1', name: 'SecretProj', rootPath: 'C:\\Users\\secret\\repo', lastOpenedAt: Date.now() }]
    }
    const redacted = core.remotePolicy.redactSettings(settings)
    expect(redacted.recentProjects).toEqual([])
    expect(redacted.svnPath).toBe('[configured]')

    expect(
      core.remotePolicy.evaluateRpc('getVcsLog', ['p1', { limit: 9999 }], DEFAULT_REMOTE_GATEWAY, 'mobile-pwa').allowed
    ).toBe(false)
    expect(
      core.remotePolicy.evaluateRpc('getVcsLog', ['p1', { limit: 50, offset: 0 }], DEFAULT_REMOTE_GATEWAY, 'mobile-pwa').allowed
    ).toBe(true)
    expect(
      core.remotePolicy.evaluateRpc('updateSession', ['s1', { tags: new Array(60).fill('t') }], DEFAULT_REMOTE_GATEWAY, 'mobile-pwa').allowed
    ).toBe(false)
    expect(
      core.remotePolicy.evaluateRpc('updateSession', ['s1', { title: 'Valid title' }], DEFAULT_REMOTE_GATEWAY, 'mobile-pwa').allowed
    ).toBe(true)
  })
})
