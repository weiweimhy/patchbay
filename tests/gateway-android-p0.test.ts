import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import type { TLSSocket } from 'node:tls'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { sanitizeSettingsForBackupArchive } from '@core/backup/DataBackupService'
import { DEFAULT_DESKTOP_GUARD, DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { DevicePairingService } from '@core/gateway/DevicePairingService'
import {
  computeSpkiPinSha256,
  isAllowedLanBindHost,
  isPrivateIpv4,
  LanTlsCertService,
  listPrivateLanInterfaces
} from '@core/gateway/LanTlsCertService'
import { resolveSafeRemoteRpcErrorMessage } from '@core/gateway/LocalGatewayServer'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { DesktopNotificationService } from '../src/main/lifecycle/DesktopNotificationService'
import { encodeQrMatrix } from '@renderer/utils/qrSvg'
import { deriveRemoteCapabilities, summarizePolicyBadges } from '@renderer/utils/remoteHostHelpers'
import { isGatewayDraftDirty } from '@renderer/utils/settingsHelpers'
import type { GatewayServerFrame, PairExchangeResponse, RemoteDeviceKind } from '@shared/gateway'
import { buildGatewayWsUrl, validateGatewayPublicBaseUrl } from '@shared/gatewayUrl'
import {
  AMBIGUOUS_PAIRING_CHARS,
  formatPairingCodeDisplay,
  isValidPairingCode,
  normalizePairingCode,
  parsePairingQrPayload,
  TLS_PIN_SHA256_RE
} from '@shared/pairing'

const repoRoot = path.resolve(__dirname, '..')
const protocolDir = path.join(repoRoot, 'protocol', 'v1')
const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix = 'patchbay-p0-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCore(staticDir?: string): PatchbayCore {
  const dir = makeTempDir()
  const core = new PatchbayCore({ dataRoot: dir, inMemoryDb: true, gatewayStaticDir: staticDir })
  cores.push(core)
  return core
}

function httpRequest(
  port: number,
  urlPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: options.method ?? (payload ? 'POST' : 'GET'),
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }))
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function httpsRequestWithPin(
  port: number,
  urlPath: string,
  options: { hostname?: string; method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<{ status: number; body: string; peerPin: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    let capturedPin: string | null = null
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = https.request(
      {
        hostname: options.hostname ?? '127.0.0.1',
        port,
        path: urlPath,
        method: options.method ?? (payload ? 'POST' : 'GET'),
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {})
        },
        agent: false,
        rejectUnauthorized: false
      },
      (res) => {
        const tlsSocket = res.socket as TLSSocket
        if (!capturedPin) {
          const peerCert = tlsSocket.getPeerX509Certificate()
          if (peerCert) {
            capturedPin = computeSpkiPinSha256(peerCert)
          } else {
            const rawCert = tlsSocket.getPeerCertificate(true)
            if (rawCert?.raw) {
              capturedPin = computeSpkiPinSha256(new crypto.X509Certificate(rawCert.raw))
            }
          }
        }
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          if (!capturedPin) {
            reject(new Error('Missing peer X509Certificate'))
            return
          }
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), peerPin: capturedPin, headers: res.headers })
        })
      }
    )
    req.on('socket', (sock) => {
      const tlsSock = sock as TLSSocket
      tlsSock.once('secureConnect', () => {
        const peerCert = tlsSock.getPeerX509Certificate()
        if (peerCert) {
          capturedPin = computeSpkiPinSha256(peerCert)
        } else {
          const rawCert = tlsSock.getPeerCertificate(true)
          if (rawCert?.raw) {
            capturedPin = computeSpkiPinSha256(new crypto.X509Certificate(rawCert.raw))
          }
        }
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function httpsGetWithPin(port: number, urlPath: string, hostname = '127.0.0.1') {
  return httpsRequestWithPin(port, urlPath, { method: 'GET', hostname })
}

function openWs(url: string, tlsRejectUnauthorized = true): Promise<{
  ws: WebSocket
  roundTrip: (frame: unknown) => Promise<GatewayServerFrame>
  closed: Promise<number>
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, url.startsWith('wss://') ? { rejectUnauthorized: tlsRejectUnauthorized } : undefined)
    const closed = new Promise<number>((done) => ws.once('close', (code) => done(code)))
    ws.once('error', reject)
    ws.once('open', () => {
      ws.removeListener('error', reject)
      ws.on('error', () => { /* ignore teardown errors */ })
      resolve({
        ws,
        closed,
        roundTrip: (frame) =>
          new Promise((done, fail) => {
            ws.once('message', (raw) => done(JSON.parse(raw.toString('utf8')) as GatewayServerFrame))
            ws.once('error', fail)
            ws.send(JSON.stringify(frame))
          })
      })
    })
  })
}

function extractUnifiedEventTypes(eventsTsPath: string): string[] {
  const sourceText = fs.readFileSync(eventsTsPath, 'utf8')
  const sf = ts.createSourceFile(eventsTsPath, sourceText, ts.ScriptTarget.Latest, true)
  const types = new Set<string>()
  for (const stmt of sf.statements) {
    if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === 'UnifiedEvent' && ts.isUnionTypeNode(stmt.type)) {
      for (const member of stmt.type.types) {
        if (!ts.isTypeLiteralNode(member)) continue
        for (const prop of member.members) {
          if (
            ts.isPropertySignature(prop) &&
            prop.name &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === 'type' &&
            prop.type &&
            ts.isLiteralTypeNode(prop.type) &&
            ts.isStringLiteral(prop.type.literal)
          ) {
            types.add(prop.type.literal.text)
          }
        }
      }
    }
  }
  return [...types].sort()
}

afterEach(async () => {
  while (cores.length > 0) {
    const c = cores.pop()!
    await c.dispose().catch(() => c.forceCleanupSync())
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('P0-1: Gateway protocol contract & golden fixtures', () => {
  it('matches SHA-256 hashes of src/shared contract sources in protocol/v1/manifest.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    const manifest = JSON.parse(fs.readFileSync(path.join(protocolDir, 'manifest.json'), 'utf8'))
    expect(manifest.protocolVersion).toBe(1)
    expect(manifest.version).toBe(pkg.version)

    const expectedSources = [
      'src/shared/gateway.ts',
      'src/shared/gatewayUrl.ts',
      'src/shared/pairing.ts',
      'src/shared/events.ts',
      'src/shared/transport.ts'
    ]
    expect(Object.keys(manifest.sourceFiles).sort()).toEqual([...expectedSources].sort())
    for (const rel of expectedSources) {
      const buf = fs.readFileSync(path.join(repoRoot, rel))
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex')
      expect(
        manifest.sourceFiles[rel].sha256,
        `SHA-256 mismatch for ${rel} — run "npm run export:gateway-contract"`
      ).toBe(actualSha)
    }

    expect(manifest.fixtures.length).toBeGreaterThanOrEqual(7)
    const contractHasher = crypto.createHash('sha256')
    for (const relFixture of [...(manifest.fixtures as string[])].sort()) {
      const full = path.join(protocolDir, relFixture)
      expect(fs.existsSync(full), `Missing ${relFixture}`).toBe(true)
      contractHasher.update(`${relFixture}\n`)
      contractHasher.update(fs.readFileSync(full, 'utf8'), 'utf8')
    }
    expect(typeof manifest.generatorVersion).toBe('string')
    expect(manifest.contractHash).toEqual({ algorithm: 'sha256', sha256: contractHasher.digest('hex') })
    expect(typeof manifest.gitCommit).toBe('string')
    expect(typeof manifest.dirty).toBe('boolean')
  })

  it('validates pairing-qr.json vectors against pairing.ts and gatewayUrl.ts', () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(protocolDir, 'fixtures', 'pairing-qr.json'), 'utf8')
    )
    const refNow: number = fixture.referenceNow

    for (const item of fixture.qrPayloads.valid) {
      const res = parsePairingQrPayload(item.raw, refNow)
      expect(res, item.name).toEqual({ ok: true, payload: item.expected })
    }
    expect(fixture.qrPayloads.valid.some((x: { expected: { v: number } }) => x.expected.v === 1)).toBe(true)
    expect(fixture.qrPayloads.valid.some((x: { expected: { v: number } }) => x.expected.v === 2)).toBe(true)

    for (const item of fixture.qrPayloads.invalid) {
      const res = parsePairingQrPayload(item.raw, refNow)
      expect(res.ok, item.name).toBe(false)
    }

    for (const item of fixture.entryUrls.valid) {
      const res = validateGatewayPublicBaseUrl(item.raw)
      expect(res, item.raw).toEqual({ valid: true, normalized: item.expectedNormalized, error: null })
    }
    for (const raw of fixture.entryUrls.invalid as string[]) {
      expect(validateGatewayPublicBaseUrl(raw).valid, raw).toBe(false)
    }
    for (const item of fixture.entryUrls.wsUrls) {
      expect(buildGatewayWsUrl(item.baseUrl), item.baseUrl).toBe(item.expectedWsUrl)
    }
    for (const raw of fixture.entryUrls.invalidWsUrls as string[]) {
      expect(() => buildGatewayWsUrl(raw), raw).toThrow()
    }

    for (const ch of fixture.pairingCodes.ambiguousChars as string[]) {
      expect(AMBIGUOUS_PAIRING_CHARS.has(ch)).toBe(true)
    }
    for (const item of fixture.pairingCodes.valid) {
      expect(isValidPairingCode(item.raw), item.raw).toBe(true)
      expect(normalizePairingCode(item.raw)).toBe(item.expectedNormalized)
      expect(formatPairingCodeDisplay(item.raw)).toBe(item.expectedDisplay)
    }
    for (const raw of fixture.pairingCodes.invalid as string[]) {
      expect(isValidPairingCode(raw), raw).toBe(false)
    }
  })

  it('covers every UnifiedEvent variant in ws-events.json plus auth/replay/rpc/pair fixtures', () => {
    const expectedTypes = extractUnifiedEventTypes(path.join(repoRoot, 'src', 'shared', 'events.ts'))
    expect(expectedTypes.length).toBeGreaterThanOrEqual(17)

    const wsEvents = JSON.parse(
      fs.readFileSync(path.join(protocolDir, 'fixtures', 'ws-events.json'), 'utf8')
    )
    const fixtureTypes = new Set<string>(
      wsEvents.sessionEvents.map((f: { envelope: { event: { type: string } } }) => f.envelope.event.type)
    )
    expect([...fixtureTypes].sort()).toEqual(expectedTypes)
    expect(wsEvents.controlFrames.sessionRevoked.type).toBe('session.revoked')
    expect(wsEvents.controlFrames.projectRelocated.type).toBe('event.project_relocated')
    expect(wsEvents.controlFrames.ping.type).toBe('ping')
    expect(wsEvents.controlFrames.pong.type).toBe('pong')

    const wsAuth = JSON.parse(fs.readFileSync(path.join(protocolDir, 'fixtures', 'ws-auth.json'), 'utf8'))
    const authCodes = wsAuth.errors.map((e: { frame: { code: string } }) => e.frame.code).sort()
    expect(authCodes).toEqual(['AUTH_TIMEOUT', 'CONNECTION_LIMIT', 'INVALID_TOKEN', 'REVOKED'])

    const wsReplay = JSON.parse(fs.readFileSync(path.join(protocolDir, 'fixtures', 'ws-replay.json'), 'utf8'))
    expect(wsReplay.snapshotRequired.epochMismatch.response.reason).toBe('epoch-mismatch')
    expect(wsReplay.snapshotRequired.windowEvicted.response.reason).toBe('window-evicted')
    expect(wsReplay.snapshotRequired.seqAhead.response.reason).toBe('seq-ahead')

    const pairFx = JSON.parse(
      fs.readFileSync(path.join(protocolDir, 'fixtures', 'http-pair-exchange.json'), 'utf8')
    )
    expect(pairFx.cases.mobileAndroid.request.deviceKind).toBe('mobile-android')
    expect(pairFx.cases.mobileAndroid.response.policy.allowRemoteTerminal).toBe(false)
    const pair429 = pairFx.errors.find((e: { status: number }) => e.status === 429)
    expect(pair429?.headers?.['Retry-After']).toBe('60')

    const rpcFx = JSON.parse(fs.readFileSync(path.join(protocolDir, 'fixtures', 'ws-rpc.json'), 'utf8'))
    const rpcMethods = new Set(rpcFx.success.map((s: { method: string }) => s.method))
    expect(rpcMethods.has('respondApproval')).toBe(true)
    expect(rpcMethods.has('getFileDiff')).toBe(true)
    expect(rpcMethods.has('getWorkspace')).toBe(true)
    expect(rpcMethods.has('getVcsStatus')).toBe(true)
    expect(rpcMethods.has('acceptDiffHunk')).toBe(true)
    expect(rpcMethods.has('acceptAllDiff')).toBe(true)
    for (const method of ['getFileDiff', 'acceptDiffHunk', 'acceptAllDiff'] as const) {
      const entry = rpcFx.success.find((s: { method: string }) => s.method === method)
      const view = method === 'getFileDiff' ? entry.response.data : entry.response.data.view
      // DiffService.getFileDiff guarantees canRevert === canMutate for session source regardless of hunks.length.
      expect(view.canRevert, `${method}.canRevert`).toBe(view.canMutate)
      expect(view.baselineBytes, `${method}.baselineBytes`).toBe(Buffer.byteLength(view.baselineContent, 'utf8'))
      expect(view.diskBytes, `${method}.diskBytes`).toBe(Buffer.byteLength(view.diskContent, 'utf8'))
    }
  })

  it('passes export-gateway-contract.mjs --check and rejects drift, unknown manifest keys, CRLF, missing files, and stale dirs', () => {
    const scriptPath = path.join(repoRoot, 'scripts', 'export-gateway-contract.mjs')
    const output = execFileSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, encoding: 'utf8' })
    expect(output).toContain('check passed')

    const badArg = spawnSync(process.execPath, [scriptPath, '--unknown'], { cwd: repoRoot, encoding: 'utf8' })
    expect(badArg.status).toBe(1)
    expect(badArg.stderr).toContain('Unknown argument')

    const tmpOut = makeTempDir('patchbay-contract-check-')
    const env = { ...process.env, PATCHBAY_CONTRACT_OUT_DIR: tmpOut }
    const exported = spawnSync(process.execPath, [scriptPath], { cwd: repoRoot, env, encoding: 'utf8' })
    expect(exported.status).toBe(0)
    expect(spawnSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, env, encoding: 'utf8' }).status).toBe(0)

    // Unknown top-level key in manifest must fail --check
    const manifestFile = path.join(tmpOut, 'manifest.json')
    const parsedManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    fs.writeFileSync(manifestFile, JSON.stringify({ ...parsedManifest, unexpectedKey: 1 }, null, 2) + '\n', 'utf8')
    const extraKeyRes = spawnSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, env, encoding: 'utf8' })
    expect(extraKeyRes.status).toBe(1)
    expect(extraKeyRes.stderr).toContain('Unexpected top-level manifest key "unexpectedKey"')

    // CRLF fixture drift must fail --check (matching raw-byte SHA-256 contract hash)
    fs.writeFileSync(manifestFile, JSON.stringify(parsedManifest, null, 2) + '\n', 'utf8')
    const healthFile = path.join(tmpOut, 'fixtures', 'http-health.json')
    const originalHealth = fs.readFileSync(healthFile, 'utf8')
    fs.writeFileSync(healthFile, originalHealth.replace(/\n/g, '\r\n'), 'utf8')
    const crlfRes = spawnSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, env, encoding: 'utf8' })
    expect(crlfRes.status).toBe(1)
    expect(crlfRes.stderr).toContain('Fixture drift: fixtures/http-health.json')

    // Missing fixture must fail --check
    fs.unlinkSync(healthFile)
    const missingRes = spawnSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, env, encoding: 'utf8' })
    expect(missingRes.status).toBe(1)
    expect(missingRes.stderr).toContain('Missing fixture: fixtures/http-health.json')

    // Unexpected subdirectory inside fixtures/ must fail --check and be cleaned cleanly on re-export
    const staleDir = path.join(tmpOut, 'fixtures', 'stale-dir')
    fs.mkdirSync(staleDir, { recursive: true })
    fs.writeFileSync(path.join(staleDir, 'a.txt'), 'x', 'utf8')
    const staleDirRes = spawnSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, env, encoding: 'utf8' })
    expect(staleDirRes.status).toBe(1)
    expect(staleDirRes.stderr).toContain('Unexpected extra fixture: fixtures/stale-dir')

    const reExport = spawnSync(process.execPath, [scriptPath], { cwd: repoRoot, env, encoding: 'utf8' })
    expect(reExport.status).toBe(0)
    expect(fs.existsSync(staleDir)).toBe(false)
    expect(spawnSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, env, encoding: 'utf8' }).status).toBe(0)
  })
})

describe('P0-2 & P0-5 UI/QR: one-step QR toggle, V11-V15 capacity, and LAN TLS draft dirty check', () => {
  it('encodes v2 pairing payloads exceeding 213 bytes when maxVersion=15', () => {
    const v2Payload = JSON.stringify({
      v: 2,
      baseUrl: 'https://my-workstation-01.tailnet-abcde12345.ts.net',
      code: 'ABCD2345',
      expiresAt: 1765978920000,
      lanUrls: ['https://192.168.100.123:39282', 'https://10.20.30.40:39282'],
      tlsPinSha256: 'sha256/0123456789abcdef0123456789abcdef0123456789a='
    })
    expect(Buffer.byteLength(v2Payload, 'utf8')).toBeGreaterThan(213)
    expect(() => encodeQrMatrix(v2Payload)).toThrow(/213 字节/)
    const qr = encodeQrMatrix(v2Payload, 15)
    expect(qr.version).toBeGreaterThanOrEqual(11)
    expect(qr.version).toBeLessThanOrEqual(15)
    expect(qr.size).toBe(17 + 4 * qr.version)
  })

  it('tracks LAN TLS fields in isGatewayDraftDirty', () => {
    const base = {
      ...DEFAULT_REMOTE_GATEWAY,
      lanTls: { enabled: false, port: 39282, bindHost: '' }
    }
    const clean = {
      portInput: '39281',
      publicBaseUrlInput: '',
      forceApproval: true,
      allowDiscard: false,
      allowTerminal: false,
      allowIde: false,
      keepAwakeWhileRunning: false,
      notifyOnNewDevice: true,
      lanTlsEnabled: false,
      lanTlsPortInput: '39282',
      lanTlsBindHost: ''
    }
    expect(isGatewayDraftDirty(base, clean)).toBe(false)
    expect(isGatewayDraftDirty(base, { ...clean, lanTlsEnabled: true })).toBe(true)
    expect(isGatewayDraftDirty(base, { ...clean, lanTlsPortInput: '39290' })).toBe(true)
    expect(isGatewayDraftDirty(base, { ...clean, lanTlsBindHost: '192.168.1.5' })).toBe(true)
  })

  it('wires QR mode toggle, security warning, deviceKind labels, and LAN TLS section in RemoteGatewaySettings', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src', 'renderer', 'components', 'RemoteGatewaySettings.tsx'),
      'utf8'
    )
    expect(src).toContain("useState<PairingQrMode>('entry-url')")
    expect(src).toContain('入口链接（默认）')
    expect(src).toContain('原生 App 一步扫码（含短期码）')
    expect(src).toContain('<PairingQrGraphic payload={ticket.qrPayload} maxVersion={15} />')
    expect(src).toContain('<PairingQrGraphic payload={ticket.entryUrl || ticket.baseUrl} />')
    expect(src).toContain('gateway-qr-secret-warn')
    expect(src).toContain('切勿截屏或转发')
    expect(src).toContain("'mobile-android': 'Android 客户端'")
    expect(src).toContain('局域网安全直连（TLS · 供原生 Android 客户端）')
    expect(src).toContain('轮换证书')
    expect(src).toContain('不会自动吊销已配对设备的长期 Token')
    expect(src).toContain('移动端（默认，不含终端）')
    expect(src).toContain('副机桌面端')
    expect(src).not.toContain('value="0.0.0.0"')
    expect(src).toContain('专用网络')
    expect(src).toContain('Clash / sing-box')
  })
})

describe('P0-3: mobile-android deviceKind support & security boundaries', () => {
  it('allows pairing mobile-android, forbids terminal, denies L3 LAN methods, and preserves audit deviceKind', async () => {
    const core = makeCore()
    core.updateSettings({
      remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, allowRemoteTerminal: true }
    })
    const status = await core.gateway.start({ port: 0 })
    const port = status.port!

    // Unknown deviceKind rejected
    const badTicket = core.createPairingCode()
    const badRes = await httpRequest(port, '/api/pair/exchange', {
      body: { code: badTicket.code, deviceName: 'Bad', deviceKind: 'tablet-unknown' }
    })
    expect(badRes.status).toBe(401)

    // mobile-android accepted, terminal strictly disabled even with allowRemoteTerminal: true
    const ticket = core.createPairingCode()
    const pairRes = await httpRequest(port, '/api/pair/exchange', {
      body: { code: ticket.code, deviceName: 'Pixel 9', deviceKind: 'mobile-android' }
    })
    expect(pairRes.status).toBe(200)
    const paired = JSON.parse(pairRes.body) as PairExchangeResponse
    expect(paired.policy.deviceKind).toBe('mobile-android')
    expect(paired.policy.allowRemoteTerminal).toBe(false)

    const client = await openWs(`ws://127.0.0.1:${port}/ws`)
    try {
      const authOk = await client.roundTrip({
        type: 'auth.hello',
        token: paired.token,
        clientKind: 'remote-desktop' // spoofed claim must be ignored
      })
      expect(authOk).toMatchObject({
        type: 'auth.ok',
        policy: { deviceKind: 'mobile-android', allowRemoteTerminal: false }
      })

      expect(await client.roundTrip({ type: 'sub.terminal', subscribe: true })).toMatchObject({
        type: 'rpc.res',
        id: 'sub.terminal',
        ok: false,
        code: 'REMOTE_POLICY_DENIED'
      })

      for (const method of ['listTerminals', 'createTerminal', 'writeTerminal', 'resizeTerminal', 'closeTerminal', 'listLanInterfaces', 'rotateLanTlsCert']) {
        expect(
          await client.roundTrip({ type: 'rpc.req', id: `t-${method}`, method, args: ['p1'] }),
          method
        ).toMatchObject({ ok: false, code: 'REMOTE_POLICY_DENIED' })
      }
    } finally {
      client.ws.close()
    }

    // L3 host-only LAN TLS methods must be denied for ALL device kinds
    for (const kind of ['mobile-pwa', 'mobile-android', 'remote-desktop'] as RemoteDeviceKind[]) {
      for (const method of ['listLanInterfaces', 'rotateLanTlsCert']) {
        const verdict = core.remotePolicy.evaluateRpc(method, [], { ...DEFAULT_REMOTE_GATEWAY }, kind)
        expect(verdict.allowed, `${method} (${kind})`).toBe(false)
        expect(verdict.level).toBe('L3')
      }
    }

    // Audit log preserves mobile-android
    const logs = core.listRemoteAuditLogs(100)
    expect(logs.some((e) => e.event === 'pair.success' && e.deviceKind === 'mobile-android')).toBe(true)
    expect(logs.some((e) => e.event === 'auth.ok' && e.deviceKind === 'mobile-android')).toBe(true)
    expect(logs.some((e) => e.event === 'sub' && e.method === 'sub.terminal' && !e.allowed && e.deviceKind === 'mobile-android')).toBe(true)
  })

  it('formats mobile-android security alert label as Android 客户端 and denies terminal in remoteHostHelpers', () => {
    const core = makeCore()
    core.updateSettings({
      desktop: { ...DEFAULT_DESKTOP_GUARD, notifications: { ...DEFAULT_DESKTOP_GUARD.notifications, dnd: false } },
      remoteGateway: { ...DEFAULT_REMOTE_GATEWAY, notifyOnNewDevice: true }
    })
    const bodies: string[] = []
    const svc = new DesktopNotificationService({
      getSettings: () => core.getSettings(),
      isAppFocused: () => false,
      getSessionContext: () => null,
      isNotificationSupported: () => true,
      createNotification: (opts) => {
        bodies.push(opts.body)
        return { on: vi.fn(), show: vi.fn() }
      },
      onNotificationClicked: vi.fn()
    })

    svc.handleRemoteSecurityEvent({ kind: 'device.paired', deviceId: 'd1', deviceName: 'Pixel', deviceKind: 'mobile-android', remoteAddr: '192.168.1.9', ts: 1 })
    svc.handleRemoteSecurityEvent({ kind: 'device.paired', deviceId: 'd2', deviceName: 'iPhone', deviceKind: 'mobile-pwa', remoteAddr: '192.168.1.10', ts: 2 })
    svc.handleRemoteSecurityEvent({ kind: 'device.paired', deviceId: 'd3', deviceName: 'Laptop', deviceKind: 'remote-desktop', remoteAddr: '192.168.1.11', ts: 3 })

    expect(bodies[0]).toContain('Android 客户端')
    expect(bodies[0]).not.toContain('副机桌面端')
    expect(bodies[1]).toContain('手机 PWA')
    expect(bodies[2]).toContain('副机桌面端')

    const androidPolicy = {
      deviceKind: 'mobile-android' as const,
      allowRemoteDiscard: false,
      forceApprovalForRemote: true,
      allowRemoteTerminal: true,
      allowRemoteExternalIde: false
    }
    expect(deriveRemoteCapabilities('remote-ws', androidPolicy).canUseTerminal).toBe(false)
    const termBadge = summarizePolicyBadges(androidPolicy).find((b) => b.label.includes('终端'))
    expect(termBadge?.allowed).toBe(false)
  })
})

describe('P0-4 & P0-5: LanTlsCertService, LAN TLS listener, and v2 pairing payload', () => {
  it('filters RFC 1918 private IPv4 interfaces accurately', () => {
    expect(isPrivateIpv4('10.0.0.1')).toBe(true)
    expect(isPrivateIpv4('172.16.0.1')).toBe(true)
    expect(isPrivateIpv4('172.31.255.254')).toBe(true)
    expect(isPrivateIpv4('192.168.1.100')).toBe(true)
    expect(isPrivateIpv4('127.0.0.1')).toBe(false)
    expect(isPrivateIpv4('169.254.1.2')).toBe(false)
    expect(isPrivateIpv4('0.0.0.0')).toBe(false)
    expect(isPrivateIpv4('8.8.8.8')).toBe(false)
    expect(isPrivateIpv4('172.15.0.1')).toBe(false)
    expect(isPrivateIpv4('172.32.0.1')).toBe(false)
    expect(isPrivateIpv4('010.0.0.1')).toBe(false)

    const synthetic: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      wifi: [
        { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.42/24' },
        { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: 'fe80::1/64', scopeid: 1 }
      ],
      apipa: [{ address: '169.254.10.20', netmask: '255.255.0.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:01', internal: false, cidr: '169.254.10.20/16' }],
      wan: [{ address: '203.0.113.5', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:02', internal: false, cidr: '203.0.113.5/24' }]
    }
    const listed = listPrivateLanInterfaces(synthetic)
    expect(listed.map((i) => i.address)).toEqual(['192.168.1.42'])
    expect(isAllowedLanBindHost('192.168.1.42', synthetic)).toBe(true)
    expect(isAllowedLanBindHost('0.0.0.0', synthetic)).toBe(false)
    expect(isAllowedLanBindHost('203.0.113.5', synthetic)).toBe(false)
    expect(isAllowedLanBindHost('192.168.1.99', synthetic)).toBe(false)
  })

  it('generates self-signed ECDSA P-256 X.509v3 cert, validates, caches, rebuilds corrupt, and rotates', () => {
    const dir = makeTempDir()
    const paths = createPatchbayPaths(dir)
    const service = new LanTlsCertService(paths)

    expect(service.getCertInfo()).toBeNull()
    const first = service.ensureCert(['192.168.1.50', '8.8.8.8'])
    expect(fs.existsSync(paths.lanTlsCertPath)).toBe(true)
    expect(fs.existsSync(paths.lanTlsKeyPath)).toBe(true)
    expect(TLS_PIN_SHA256_RE.test(first.tlsPinSha256)).toBe(true)

    const x509 = new crypto.X509Certificate(first.certPem)
    expect(x509.verify(x509.publicKey)).toBe(true)
    expect(x509.subject).toContain('CN=Patchbay LAN Gateway')
    expect(x509.subjectAltName).toContain('DNS:patchbay.local')
    expect(x509.subjectAltName).toContain('IP Address:192.168.1.50')
    expect(x509.subjectAltName).not.toContain('8.8.8.8')

    // Reuses persisted cert
    const second = service.ensureCert(['192.168.1.50'])
    expect(second.tlsPinSha256).toBe(first.tlsPinSha256)

    // Rebuilds on corruption
    fs.writeFileSync(paths.lanTlsCertPath, 'corrupt-pem', 'utf8')
    const rebuilt = service.ensureCert(['192.168.1.50'])
    expect(rebuilt.tlsPinSha256).not.toBe(first.tlsPinSha256)

    // Rotate changes pin
    const rotated = service.rotate(['192.168.1.50'])
    expect(rotated.tlsPinSha256).not.toBe(rebuilt.tlsPinSha256)
    expect(TLS_PIN_SHA256_RE.test(rotated.tlsPinSha256)).toBe(true)
  })

  it('re-signs reusing existing private key when SAN IP changes (preserving SPKI) and encrypts key with secretStorage (P0-6)', () => {
    const dir = makeTempDir()
    const paths = createPatchbayPaths(dir)
    const secretStorage = {
      encrypt: (plain: string) => Buffer.from(Buffer.from(plain, 'utf8').toString('hex'), 'utf8'),
      decrypt: (cipher: Buffer) => Buffer.from(cipher.toString('utf8'), 'hex').toString('utf8')
    }
    const service = new LanTlsCertService(paths, { secretStorage })
    expect(service.keyProtection).toBe('os-protected')

    const initial = service.ensureCert(['192.168.1.50'])
    const rawKeyFile = fs.readFileSync(paths.lanTlsKeyPath, 'utf8')
    expect(rawKeyFile.startsWith('PATCHBAY_ENC_V1:')).toBe(true)
    expect(rawKeyFile).not.toContain('BEGIN PRIVATE KEY')

    // Adding a new private IPv4 re-signs cert reusing the SAME private key (SPKI pin unchanged!)
    const resigned = service.ensureCert(['10.0.0.8'])
    expect(resigned.tlsPinSha256).toBe(initial.tlsPinSha256)
    expect(resigned.sanIps).toContain('10.0.0.8')
    expect(resigned.sanIps).toContain('192.168.1.50')

    // Explicit rotate generates a brand new key pair (SPKI pin changes)
    const rotated = service.rotate(['10.0.0.8'])
    expect(rotated.tlsPinSha256).not.toBe(initial.tlsPinSha256)
    expect(fs.readFileSync(paths.lanTlsKeyPath, 'utf8').startsWith('PATCHBAY_ENC_V1:')).toBe(true)
  })

  it('sanitizes lanTls in backup archives and rejects 0.0.0.0 in SettingsStore (P0-6)', () => {
    const core = makeCore()
    const rawSettings = {
      ...core.getSettings(),
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        enabled: true,
        publicBaseUrl: 'https://host.ts.net',
        lanTls: { enabled: true, port: 44444, bindHost: '192.168.1.50' }
      }
    }
    const sanitized = sanitizeSettingsForBackupArchive(rawSettings)
    expect(sanitized.remoteGateway?.lanTls).toEqual({ enabled: false, port: 39282, bindHost: '' })

    const wildcard = core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        lanTls: { enabled: true, port: 39282, bindHost: '0.0.0.0' }
      }
    })
    expect(wildcard.remoteGateway?.lanTls?.bindHost).toBe('')
  })

  it('binds pairing tickets to allowedKind (mobile default rejects remote-desktop with 403) (P0-6)', async () => {
    const core = makeCore()
    const port = (await core.gateway.start({ port: 0 })).port!

    const mobileTicket = core.createPairingCode()
    expect(mobileTicket.allowedKind).toBe('mobile')
    const escalated = await httpRequest(port, '/api/pair/exchange', {
      body: { code: mobileTicket.code, deviceName: 'Sneaky Phone', deviceKind: 'remote-desktop' }
    })
    expect(escalated.status).toBe(403)
    // Mobile ticket still works for mobile-android
    const androidOk = await httpRequest(port, '/api/pair/exchange', {
      body: { code: mobileTicket.code, deviceName: 'Pixel', deviceKind: 'mobile-android' }
    })
    expect(androidOk.status).toBe(200)

    const desktopTicket = core.createPairingCode({ allowedKind: 'remote-desktop' })
    expect(desktopTicket.allowedKind).toBe('remote-desktop')
    const wrongMobile = await httpRequest(port, '/api/pair/exchange', {
      body: { code: desktopTicket.code, deviceName: 'Phone', deviceKind: 'mobile-android' }
    })
    expect(wrongMobile.status).toBe(403)
    const desktopOk = await httpRequest(port, '/api/pair/exchange', {
      body: { code: desktopTicket.code, deviceName: 'Laptop', deviceKind: 'remote-desktop' }
    })
    expect(desktopOk.status).toBe(200)
  })

  it('caches getCertInfo() across calls without re-reading disk when files are unchanged (P2-1)', () => {
    const dir = makeTempDir()
    const paths = createPatchbayPaths(dir)
    const service = new LanTlsCertService(paths)
    const bundle = service.ensureCert(['192.168.1.50'])
    const readSpy = vi.spyOn(fs, 'readFileSync')
    try {
      const info1 = service.getCertInfo()
      const info2 = service.getCertInfo()
      expect(info1?.tlsPinSha256).toBe(bundle.tlsPinSha256)
      expect(info1?.sanIps).toEqual(['192.168.1.50'])
      expect(info2).toEqual(info1)
      expect(readSpy).not.toHaveBeenCalled()
    } finally {
      readSpy.mockRestore()
    }
  })

  it('rejects public bindHost and port collision in SettingsStore while preserving offline private IPv4 (P1-2)', () => {
    const core = makeCore()
    const bad = core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        port: 40000,
        lanTls: { enabled: true, port: 40000, bindHost: '8.8.8.8' }
      }
    })
    expect(bad.remoteGateway?.lanTls?.bindHost).toBe('')
    expect(bad.remoteGateway?.lanTls?.port).not.toBe(40000)

    // Offline private IPv4 must NOT be wiped by unrelated settings updates
    const saved = core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        lanTls: { enabled: true, port: 40001, bindHost: '192.168.250.250' }
      }
    })
    expect(saved.remoteGateway?.lanTls?.bindHost).toBe('192.168.250.250')
    const afterUnrelated = core.updateSettings({ onboardingCompleted: true })
    expect(afterUnrelated.remoteGateway?.lanTls?.bindHost).toBe('192.168.250.250')
  })

  it('computes retryAfterSec across sliding window, unlock boundary, and longer cooldownMs', () => {
    const core = makeCore()
    let fakeNow = 1_700_000_000_000
    const timed = new DevicePairingService(core.database.db, {
      now: () => fakeNow,
      maxFailedAttempts: 2,
      cooldownMs: 30_000
    })
    timed.createPairingCode('https://host.ts.net')
    expect(timed.exchangePairingCode({ code: 'WRONG234', deviceName: 'A', deviceKind: 'mobile-android', source: 'lan' })).toEqual({
      ok: false,
      rateLimited: false,
      forbidden: false
    })
    const secondFail = timed.exchangePairingCode({ code: 'WRONG234', deviceName: 'A', deviceKind: 'mobile-android', source: 'lan' })
    expect(secondFail).toEqual({ ok: false, rateLimited: true, forbidden: false, retryAfterSec: 60 })
    fakeNow += 15_200
    const lockedAgain = timed.exchangePairingCode({ code: 'WRONG234', deviceName: 'A', deviceKind: 'mobile-android', source: 'lan' })
    expect(lockedAgain).toEqual({ ok: false, rateLimited: true, forbidden: false, retryAfterSec: 45 })

    // Longer cooldownMs (> 60s) dominates the 60s sliding window
    let cooldownNow = 1_700_001_000_000
    const longCooldown = new DevicePairingService(core.database.db, {
      now: () => cooldownNow,
      maxFailedAttempts: 1,
      cooldownMs: 90_000
    })
    const first = longCooldown.exchangePairingCode({ code: 'WRONG234', deviceName: 'B', deviceKind: 'mobile-android', source: 'lan' })
    expect(first).toEqual({ ok: false, rateLimited: true, forbidden: false, retryAfterSec: 90 })
    cooldownNow += 70_000
    expect(longCooldown.exchangePairingCode({ code: 'WRONG234', deviceName: 'B', deviceKind: 'mobile-android', source: 'lan' })).toEqual({
      ok: false,
      rateLimited: true,
      forbidden: false,
      retryAfterSec: 20
    })

    // Global failure limit (limit * 4) is unreachable with only 2 sources ('loopback' | 'lan') when each bucket caps at limit,
    // so verify exact window unlock boundary (at +60_000ms) instead.
    fakeNow = 1_700_000_060_000
    expect(timed.exchangePairingCode({ code: 'WRONG234', deviceName: 'A', deviceKind: 'mobile-android', source: 'lan' })).toEqual({
      ok: false,
      rateLimited: false,
      forbidden: false
    })
  })

  it('returns Retry-After and CORS Access-Control-Expose-Headers on loopback 429 without requiring a LAN NIC', async () => {
    const core = makeCore()
    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        publicBaseUrl: 'https://host.ts.net'
      }
    })
    const status = await core.gateway.start({ port: 0 })
    const port = status.port!
    core.createPairingCode()
    for (let i = 1; i <= 5; i++) {
      const res = await httpRequest(port, '/api/pair/exchange', {
        headers: { Origin: 'https://host.ts.net' },
        body: { code: 'WRONG234', deviceName: 'Browser', deviceKind: 'mobile-pwa' }
      })
      expect(res.status).toBe(i === 5 ? 429 : 401)
      if (i === 5) {
        const retryAfter = Number(res.headers['retry-after'])
        expect(Number.isInteger(retryAfter)).toBe(true)
        expect(retryAfter).toBeGreaterThanOrEqual(1)
        expect(retryAfter).toBeLessThanOrEqual(60)
        expect(res.headers['access-control-expose-headers']).toBe('Retry-After')
      }
    }
  })

  const hostLanIp = listPrivateLanInterfaces()[0]?.address

  it.skipIf(!hostLanIp)('serves /api/health over LAN TLS with matching pin, blocks static files & all Origins, isolates rate limits, rotates & stops cleanly', async () => {
    const lanIp = hostLanIp!
    const staticDir = makeTempDir('patchbay-static-')
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<html>pwa</html>', 'utf8')
    const core = makeCore(staticDir)

    // Main gateway strictly refuses non-127.0.0.1 bind
    await expect(core.gateway.start({ host: '0.0.0.0', port: 0 })).rejects.toThrow(/127\.0\.0\.1/)

    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        publicBaseUrl: 'https://host.ts.net',
        maxActiveConnections: 4,
        lanTls: { enabled: true, port: 39282, bindHost: lanIp }
      }
    })

    // Wildcard 0.0.0.0 override must be rejected
    const refusedWildcard = await core.gateway.start({ port: 0, lanPort: 0, lanBindHost: '0.0.0.0' })
    expect(refusedWildcard.lanTls?.running).toBe(false)
    expect(refusedWildcard.lanTls?.lastError).toBeTruthy()
    await core.gateway.stop()

    const status = await core.gateway.start({ port: 0, lanPort: 0, lanBindHost: lanIp })
    const mainPort = status.port!
    const lanPort = status.lanTls?.port
    const initialPin = status.lanTls?.tlsPinSha256
    expect(status.lanTls?.running).toBe(true)
    expect(status.lanTls?.urls).toEqual([`https://${lanIp}:${lanPort}`])
    expect(typeof lanPort).toBe('number')
    expect(initialPin).toMatch(TLS_PIN_SHA256_RE)

    // Main loopback still serves static PWA
    const mainStatic = await httpRequest(mainPort, '/')
    expect(mainStatic.status).toBe(200)
    expect(mainStatic.body).toContain('pwa')

    // LAN TLS serves /api/health with matching SPKI pin
    const lanHealth = await httpsGetWithPin(lanPort!, '/api/health', lanIp)
    expect(lanHealth.status).toBe(200)
    expect(lanHealth.peerPin).toBe(initialPin)
    expect(JSON.parse(lanHealth.body)).toMatchObject({ ok: true, service: 'patchbay-gateway', protocolVersion: 1 })

    // LAN TLS refuses static files and rejects ALL Origin headers (loopback, public, LAN, evil)
    expect((await httpsGetWithPin(lanPort!, '/', lanIp)).status).toBe(404)
    expect((await httpsGetWithPin(lanPort!, '/index.html', lanIp)).status).toBe(404)
    for (const origin of [
      `http://127.0.0.1:${mainPort}`,
      'https://host.ts.net',
      `https://${lanIp}:${lanPort}`,
      `https://0.0.0.0:${lanPort}`,
      'https://evil.example'
    ]) {
      expect(
        (await httpsRequestWithPin(lanPort!, '/api/health', { hostname: lanIp, headers: { Origin: origin } })).status,
        origin
      ).toBe(403)
    }

    // PatchbayCore.createPairingCode emits v2 when LAN TLS is running
    const coreV2Ticket = core.createPairingCode()
    expect(JSON.parse(coreV2Ticket.qrPayload)).toMatchObject({
      v: 2,
      lanUrls: [`https://${lanIp}:${lanPort}`],
      tlsPinSha256: initialPin
    })

    // Pairing over LAN TLS directly + revocation kicks LAN TLS WS
    const lanPairRes = await httpsRequestWithPin(lanPort!, '/api/pair/exchange', {
      hostname: lanIp,
      body: { code: coreV2Ticket.code, deviceName: 'LAN Pixel', deviceKind: 'mobile-android' }
    })
    expect(lanPairRes.status).toBe(200)
    const lanPaired = JSON.parse(lanPairRes.body) as PairExchangeResponse
    const revokableWs = await openWs(`wss://${lanIp}:${lanPort}/ws`, false)
    await revokableWs.roundTrip({ type: 'auth.hello', token: lanPaired.token, clientKind: 'mobile-android' })
    core.revokePairedDevice(lanPaired.deviceId)
    await expect(revokableWs.closed).resolves.toBe(4003)

    // LAN pairing failure rate-limit (5 wrong attempts -> 429) must NOT lock out loopback
    core.createPairingCode()
    for (let i = 1; i <= 5; i++) {
      const r = await httpsRequestWithPin(lanPort!, '/api/pair/exchange', {
        hostname: lanIp,
        body: { code: 'WRONG234', deviceName: 'Attacker', deviceKind: 'mobile-android' }
      })
      expect(r.status).toBe(i === 5 ? 429 : 401)
      if (i === 5) {
        const retryAfter = Number(r.headers['retry-after'])
        expect(Number.isInteger(retryAfter)).toBe(true)
        expect(retryAfter).toBeGreaterThanOrEqual(1)
        expect(retryAfter).toBeLessThanOrEqual(60)
      }
    }
    const freshLoopTicket = core.createPairingCode()
    const lanLocked = await httpsRequestWithPin(lanPort!, '/api/pair/exchange', {
      hostname: lanIp,
      body: { code: freshLoopTicket.code, deviceName: 'Blocked', deviceKind: 'mobile-android' }
    })
    expect(lanLocked.status).toBe(429)
    expect(Number(lanLocked.headers['retry-after'])).toBeGreaterThanOrEqual(1)
    const loopOk = await httpRequest(mainPort, '/api/pair/exchange', {
      body: { code: freshLoopTicket.code, deviceName: 'Loopback OK', deviceKind: 'mobile-android' }
    })
    expect(loopOk.status).toBe(200)

    // Pairing ticket v1 vs v2 via DevicePairingService
    const pairingSvc = new DevicePairingService(core.database.db)
    const v1 = pairingSvc.createPairingCode('https://host.ts.net')
    expect(JSON.parse(v1.qrPayload).v).toBe(1)
    const v2 = pairingSvc.createPairingCode('https://host.ts.net', {
      lanUrls: [`https://192.168.1.50:${lanPort}`],
      tlsPinSha256: initialPin!
    })
    expect(JSON.parse(v2.qrPayload)).toMatchObject({
      v: 2,
      lanUrls: [`https://192.168.1.50:${lanPort}`],
      tlsPinSha256: initialPin
    })
    const parsedV2 = parsePairingQrPayload(v2.qrPayload)
    expect(parsedV2.ok).toBe(true)
    if (parsedV2.ok) {
      expect(parsedV2.payload.v).toBe(2)
      expect(parsedV2.payload.tlsPinSha256).toBe(initialPin)
    }

    // Connect one WS on loopback and one WS on LAN TLS; rotate invalidates pending ticket & disconnects only LAN TLS
    const pairTicket = core.createPairingCode()
    const pairRes = await httpRequest(mainPort, '/api/pair/exchange', {
      body: { code: pairTicket.code, deviceName: 'Android', deviceKind: 'mobile-android' }
    })
    const { token } = JSON.parse(pairRes.body) as PairExchangeResponse

    const loopWs = await openWs(`ws://127.0.0.1:${mainPort}/ws`)
    const lanWs = await openWs(`wss://${lanIp}:${lanPort}/ws`, false)
    await loopWs.roundTrip({ type: 'auth.hello', token, clientKind: 'mobile-android' })
    await lanWs.roundTrip({ type: 'auth.hello', token, clientKind: 'mobile-android' })

    const preRotateTicket = core.createPairingCode()
    const rotatedStatus = await core.rotateLanTlsCert()
    expect(rotatedStatus.lanTls?.running).toBe(true)
    expect(rotatedStatus.lanTls?.tlsPinSha256).not.toBe(initialPin)
    await expect(lanWs.closed).resolves.toBeDefined()
    expect(loopWs.ws.readyState).toBe(WebSocket.OPEN)
    loopWs.ws.close()
    // Pre-rotate pending ticket must be invalidated on server
    expect(
      core.pairing.exchangePairingCode({ code: preRotateTicket.code, deviceName: 'Stale', deviceKind: 'mobile-android' }).ok
    ).toBe(false)

    // New pin is served on LAN TLS
    const afterRotateHealth = await httpsGetWithPin(rotatedStatus.lanTls!.port!, '/api/health', lanIp)
    expect(afterRotateHealth.peerPin).toBe(rotatedStatus.lanTls?.tlsPinSha256)

    // stop() closes LAN port and invalidates pending ticket
    const preStopTicket = core.createPairingCode()
    const closedPort = rotatedStatus.lanTls!.port!
    await core.gateway.stop()
    expect(core.getGatewayStatus().lanTls?.running).toBe(false)
    await expect(httpsGetWithPin(closedPort, '/api/health', lanIp)).rejects.toThrow()
    expect(
      core.pairing.exchangePairingCode({ code: preStopTicket.code, deviceName: 'Stale', deviceKind: 'mobile-android' }).ok
    ).toBe(false)

    // forceStopSync() also closes LAN port
    const restarted = await core.gateway.start({ port: 0, lanPort: 0, lanBindHost: lanIp })
    const syncPort = restarted.lanTls!.port!
    expect(restarted.lanTls?.running).toBe(true)
    core.gateway.forceStopSync()
    expect(core.getGatewayStatus().lanTls?.running).toBe(false)
    await expect(httpsGetWithPin(syncPort, '/api/health', lanIp)).rejects.toThrow()
  })

  it.skipIf(!hostLanIp)('prevents orphaned LAN TLS listener and polluted lastError when stop() races with rotateLanTlsCert() (P1-1)', async () => {
    const lanIp = hostLanIp!
    const core = makeCore()
    core.updateSettings({
      remoteGateway: {
        ...DEFAULT_REMOTE_GATEWAY,
        lanTls: { enabled: true, port: 39282, bindHost: lanIp }
      }
    })
    const started = await core.gateway.start({ port: 0, lanPort: 0, lanBindHost: lanIp })
    const lanPort = started.lanTls!.port!
    expect(started.lanTls?.running).toBe(true)

    const rotatePromise = core.gateway.rotateLanTlsCert()
    const stopPromise = core.gateway.stop()
    await Promise.all([rotatePromise, stopPromise])

    const finalStatus = core.getGatewayStatus()
    expect(finalStatus.running).toBe(false)
    expect(finalStatus.lanTls?.running).toBe(false)
    expect(finalStatus.lanTls?.lastError).toBeNull()
    await expect(httpsGetWithPin(lanPort, '/api/health', lanIp)).rejects.toThrow()
  })

  it('does not start a stopped gateway when startGateway({ onlyIfRunning: true }) is called (P2-4)', async () => {
    const core = makeCore()
    const status = await core.startGateway({ onlyIfRunning: true })
    expect(status.running).toBe(false)
    expect(core.getGatewayStatus().running).toBe(false)
  })

  it('rejects v2 lanUrls with subpaths or >16 entries and deduplicates valid ones (P2-5)', () => {
    const pin = 'sha256/0123456789abcdef0123456789abcdef0123456789a='
    const base = 'https://host.ts.net'
    const exp = Date.now() + 60_000
    expect(
      parsePairingQrPayload(
        JSON.stringify({ v: 2, baseUrl: base, code: 'ABCD2345', expiresAt: exp, lanUrls: ['https://192.168.1.5:39282/sub'], tlsPinSha256: pin })
      ).ok
    ).toBe(false)
    const tooMany = Array.from({ length: 17 }, (_, i) => `https://192.168.1.${i + 1}:39282`)
    expect(
      parsePairingQrPayload(
        JSON.stringify({ v: 2, baseUrl: base, code: 'ABCD2345', expiresAt: exp, lanUrls: tooMany, tlsPinSha256: pin })
      ).ok
    ).toBe(false)
    const dedup = parsePairingQrPayload(
      JSON.stringify({
        v: 2,
        baseUrl: base,
        code: 'ABCD2345',
        expiresAt: exp,
        lanUrls: ['https://192.168.1.5:39282/', 'https://192.168.1.5:39282'],
        tlsPinSha256: pin
      })
    )
    expect(dedup.ok).toBe(true)
    if (dedup.ok) expect(dedup.payload.lanUrls).toEqual(['https://192.168.1.5:39282'])
    // Non-private lanUrls rejected (P0-6)
    for (const badUrl of ['https://8.8.8.8:39282', 'https://evil.example:39282', 'https://127.0.0.1:39282', 'https://169.254.1.2:39282']) {
      expect(
        parsePairingQrPayload(
          JSON.stringify({ v: 2, baseUrl: base, code: 'ABCD2345', expiresAt: exp, lanUrls: [badUrl], tlsPinSha256: pin })
        ).ok,
        badUrl
      ).toBe(false)
    }
  })

  it('passes through allowlisted user-facing RPC conflict errors while masking internal details', () => {
    expect(
      resolveSafeRemoteRpcErrorMessage(
        'sendPrompt',
        new Error('当前会话已有进行中的回合，请先等待完成或点击停止。')
      )
    ).toBe('当前会话已有进行中的回合，请先等待完成或点击停止。')
    expect(
      resolveSafeRemoteRpcErrorMessage(
        'acceptDiffHunk',
        new Error('目标 Hunk 已改变，请先刷新 Diff 视图。')
      )
    ).toBe('目标 Hunk 已改变，请先刷新 Diff 视图。')
    expect(
      resolveSafeRemoteRpcErrorMessage(
        'acceptAllDiff',
        new Error('磁盘或基线已改变，请先刷新 Diff 视图。')
      )
    ).toBe('磁盘或基线已改变，请先刷新 Diff 视图。')
    expect(
      resolveSafeRemoteRpcErrorMessage(
        'acceptDiffHunk',
        new Error('hunkIndex 越界：3（当前共 2 块）')
      )
    ).toBe('hunkIndex 越界：3（当前共 2 块）')
    expect(
      resolveSafeRemoteRpcErrorMessage(
        'respondApproval',
        new Error('该审批已由其他端处理')
      )
    ).toBe('该审批已由其他端处理')

    // Arbitrary internal errors, paths, or cross-method messages must remain masked
    expect(
      resolveSafeRemoteRpcErrorMessage('sendPrompt', new Error('ENOENT: C:\\Users\\secret\\file.ts'))
    ).toBe('主机执行此操作失败')
    expect(
      resolveSafeRemoteRpcErrorMessage(
        'acceptDiffHunk',
        new Error('跨项目操作已拦截：会话 s1 归属项目 p1，与当前工作台项目 p2 不一致')
      )
    ).toBe('主机执行此操作失败')
    expect(
      resolveSafeRemoteRpcErrorMessage(
        'getWorkspace',
        new Error('当前会话已有进行中的回合，请先等待完成或点击停止。')
      )
    ).toBe('主机执行此操作失败')
  })
})
