import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, expect, it, vi } from 'vitest'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { SvnProvider } from '@core/vcs/SvnProvider'
import type { FileDiffView, Session, VcsCommit, VcsFileDiff } from '@shared/types'
import type { IPatchbayTransport } from '@shared/transport'
import type { PairExchangeResponse, RemoteEffectivePolicy, WsConnectionState } from '@shared/gateway'

// Load browser modules at runtime without pulling DOM sources into the Node TS project.
const viewport = await vi.importActual<{
  shouldUseMobileView(input: { hasLocalIpc: boolean; viewportWidth: number; search?: string; manualOverride?: 'mobile' }): boolean
}>('@renderer/mobile/mobileViewport')
type Credential = { baseUrl: string; deviceName: string; deviceId: string; token: string; pairedAt: number }
type StorageOps = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }
const credentials = await vi.importActual<{
  parsePairingQrPayload(raw: string, now: number): unknown
  loadStoredMobileCredential(storage: StorageOps): Credential | null
  saveStoredMobileCredential(value: Credential, storage: StorageOps): void
  clearStoredMobileCredential(storage: StorageOps): void
  exchangePairingCode(input: { baseUrl: string; code: string; deviceName: string; deviceKind?: 'mobile-pwa'; fetchImpl?: typeof fetch }): Promise<PairExchangeResponse>
}>('@renderer/mobile/mobileCredentials')
const weak = await vi.importActual<{
  LARGE_DIFF_THRESHOLD_BYTES: number
  COMMIT_LOG_PAGE_SIZE: number
  evaluateDiffDegradation(view: FileDiffView, options?: { expanded?: boolean; hunkPage?: number; hunksPerPage?: number; maxLinesPerHunk?: number }): {
    visibleHunks: { id: string; lines: unknown[]; truncatedLines: number }[]; notice: string | null
  }
  evaluateCommitDiffDegradation(diffs: VcsFileDiff[], options: { maxPreviewChars: number }): { previewText: string }[]
  mergeCommitLogPage(existing: VcsCommit[], incoming: VcsCommit[], offset: number): { items: VcsCommit[]; nextOffset: number }
  detectWeakNetworkState(input: { online: boolean; wsStatus?: string; effectiveType?: string; saveData?: boolean; manualDataSaver?: boolean }): unknown
  getAllowedMobileModes(policy?: RemoteEffectivePolicy): string[]
  getBoardSessions(sessions: Session[]): Session[]
}>('@renderer/mobile/weakNetworkHelpers')
interface MobileClient extends IPatchbayTransport {
  connect(): Promise<WsConnectionState>
  dispose(): void
  getConnectionState(): WsConnectionState
}
const { WebSocketTransport } = await vi.importActual<{
  WebSocketTransport: new (opts: { baseUrl: string; token: string; clientKind: 'mobile-pwa'; autoConnect: boolean; webSocketFactory(url: string): WebSocket }) => MobileClient
}>('@renderer/transport/WebSocketTransport')

const renderer = path.resolve('src/renderer')
const publicDir = path.join(renderer, 'public')
const roots: string[] = []
const cores: PatchbayCore[] = []
const clients: MobileClient[] = []
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-mobile-'))
  roots.push(root)
  return root
}
function host() {
  const core = new PatchbayCore({ dataRoot: temp(), gatewayStaticDir: publicDir })
  cores.push(core)
  return core
}
afterEach(async () => {
  for (const client of clients.splice(0)) client.dispose()
  try {
    for (const core of cores.splice(0)) await core.dispose()
  } finally {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  }
})

it('ships a standalone mobile manifest with both icons and no service-worker registration', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8'))
  expect(manifest).toMatchObject({ display: 'standalone', background_color: '#0f1117', theme_color: '#0f1117' })
  expect(new URL(manifest.start_url, 'http://localhost').searchParams.get('view')).toBe('mobile')
  const icons = manifest.icons.map((icon: { src: string }) => path.resolve(publicDir, icon.src))
  for (const name of ['icon.svg', 'icon.png']) {
    const filename = path.join(publicDir, name)
    expect(icons).toContain(filename)
    expect(fs.statSync(filename).isFile()).toBe(true)
  }
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8')
  expect(html).toContain('<link rel="manifest" href="./manifest.webmanifest" />')
  expect(html).toContain('<meta name="theme-color" content="#0f1117"')
  for (const file of fs.readdirSync(renderer, { recursive: true, encoding: 'utf8' })) {
    if (/\.(?:html|[cm]?[jt]sx?)$/i.test(file)) {
      expect(fs.readFileSync(path.join(renderer, file), 'utf8'), file).not.toMatch(/navigator\s*\??\.\s*serviceWorker\s*\??\.\s*register\s*\(/)
    }
  }
})

function get(port: number, route: string) {
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    // Use the raw request target; URL/fetch would normalize the '..' segment.
    http.get({ hostname: '127.0.0.1', port, path: route }, res => {
      res.once('end', () => resolve(res))
      res.on('error', reject)
      res.resume()
    }).on('error', reject)
  })
}
it('serves PWA assets with correct MIME/cache headers and refuses parent paths', async () => {
  const { port } = await host().gateway.start({ port: 0 })
  const manifest = await get(port!, '/manifest.webmanifest')
  expect(manifest.statusCode).toBe(200)
  expect(manifest.headers['content-type']).toMatch(/^application\/manifest\+json\b/)
  expect(manifest.headers['cache-control']).toContain('no-store')
  const icon = await get(port!, '/icon.png')
  expect(icon.statusCode).toBe(200)
  expect(icon.headers['content-type']).toBe('image/png')
  expect([400, 403, 404]).toContain((await get(port!, '/../index.html')).statusCode)
})

it.each([
  [false, 390, '', true], [false, 767, '', true], [false, 768, '', false], [false, 1280, '', false],
  [false, 1280, '?view=mobile', true], [false, 390, '?view=desktop', false],
  [true, 390, '', false], [true, 1280, '?view=mobile', true]
] as const)('routes local=%s width=%i search=%s to mobile=%s', (hasLocalIpc, viewportWidth, search, expected) => {
  expect(viewport.shouldUseMobileView({ hasLocalIpc, viewportWidth, search })).toBe(expected)
})
it('allows an explicit manual mobile override on desktop', () => {
  expect(viewport.shouldUseMobileView({ hasLocalIpc: true, viewportWidth: 1280, manualOverride: 'mobile' })).toBe(true)
})

const pairing = { baseUrl: 'https://host.test/gw///?token=discard#fragment', code: 'abcd-2345', deviceName: 'Phone' }
it('normalizes a valid QR payload and rejects expired, unsupported and incomplete tickets', () => {
  const qr = { ...pairing, v: 1, expiresAt: 101 }
  const parse = (value: object) => credentials.parsePairingQrPayload(JSON.stringify(value), 100)
  expect(parse(qr)).toEqual({ ok: true, payload: { v: 1, expiresAt: 101, baseUrl: 'https://host.test/gw', code: 'ABCD2345' } })
  for (const invalid of [{ ...qr, expiresAt: 100 }, { ...qr, v: 2 }, { ...qr, code: undefined }, { ...qr, baseUrl: undefined }]) {
    expect(parse(invalid)).toMatchObject({ ok: false })
  }
})
it('round-trips and clears a credential; malformed token prefixes cannot authenticate', () => {
  const map = new Map<string, string>()
  const storage: StorageOps = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }
  const cred = { baseUrl: 'https://host.test', deviceName: 'Phone', deviceId: 'test', token: 'pb_dev_test', pairedAt: 100 }
  credentials.saveStoredMobileCredential({ ...cred, token: 'invalid' }, storage)
  expect(credentials.loadStoredMobileCredential(storage)).toBeNull()
  credentials.saveStoredMobileCredential(cred, storage)
  expect(credentials.loadStoredMobileCredential(storage)).toEqual(cred)
  credentials.clearStoredMobileCredential(storage)
  expect(credentials.loadStoredMobileCredential(storage)).toBeNull()
})
it('exchanges a normalized code in a non-cacheable POST body, never the URL', async () => {
  const response = { deviceId: 'test', token: 'pb_dev_test', hostEpochId: 'epoch', policy: {} }
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(response))
  await expect(credentials.exchangePairingCode({ ...pairing, fetchImpl })).resolves.toEqual(response)
  const [[url, init]] = fetchImpl.mock.calls
  expect(url).toBe('https://host.test/gw/api/pair/exchange')
  expect(init).toMatchObject({ method: 'POST', cache: 'no-store' })
  expect(JSON.parse(String(init?.body))).toEqual({ code: 'ABCD2345', deviceName: 'Phone', deviceKind: 'mobile-pwa' })
})
it.each([[401, '配对码无效'], [429, '限流冷却'], [403, '访问来源']] as const)('localizes pairing failure %i', async (status, message) => {
  await expect(credentials.exchangePairingCode({ ...pairing, fetchImpl: async () => new Response(null, { status }) })).rejects.toThrow(message)
})

function view(size: number): FileDiffView {
  const hunks = Array.from({ length: 8 }, (_, index) => ({
    id: 'h' + index, index, oldStart: index + 1, oldLines: 1, newStart: index * 12 + 1, newLines: 12,
    removedLines: ['old'], addedLines: Array.from({ length: 12 }, (_, n) => 'line' + n)
  }))
  return { relPath: 'change.txt', baselineSource: 'session', baselineState: 'snapshot', baselineContent: '',
    diskContent: 'x'.repeat(size), baselineExists: true, diskExists: true, isBinary: false, canMutate: true,
    diskSha256: '', lineEnding: 'LF', hunks, externalConflict: false, canUndo: false, diskMtimeMs: null }
}
it('keeps the exact 200 KiB boundary expanded and shows the initial batch', () => {
  expect(weak.LARGE_DIFF_THRESHOLD_BYTES).toBe(200 * 1024)
  const result = weak.evaluateDiffDegradation(view(200 * 1024), { hunksPerPage: 2 })
  expect(result).toMatchObject({ isLargeFile: false, defaultCollapsed: false, remainingHunkCount: 6 })
  expect(result.visibleHunks.map(h => h.id)).toEqual(['h0', 'h1'])
})
it('summarizes oversized diffs and progressively expands capped hunk pages', () => {
  const file = view(210 * 1024)
  const summary = weak.evaluateDiffDegradation(file)
  expect(summary).toMatchObject({ isLargeFile: true, defaultCollapsed: true, visibleHunks: [] })
  expect(summary.notice).toMatch(/200 KB.*8 个 Hunk.*\+96 \/ -8 行/)
  for (const page of [1, 2]) {
    const result = weak.evaluateDiffDegradation(file, { expanded: true, hunkPage: page, hunksPerPage: 2, maxLinesPerHunk: 10 })
    expect(result.visibleHunks.map(h => h.id)).toEqual(file.hunks.slice(0, page * 2).map(h => h.id))
    for (const hunk of result.visibleHunks) {
      expect(hunk.lines).toHaveLength(10)
      expect(hunk.truncatedLines).toBe(3)
    }
  }
})
it('does not expand binary text hunks even when explicitly requested', () => {
  expect(weak.evaluateDiffDegradation({ ...view(30), isBinary: true }, { expanded: true }))
    .toMatchObject({ defaultCollapsed: true, visibleHunks: [], hasMoreHunks: false })
})
it('caps an oversized commit patch without counting file headers as changed lines', () => {
  const patchText = '--- a/f\n+++ b/f\n-old\n+' + 'x'.repeat(210 * 1024) + '\n+tail'
  const [preview] = weak.evaluateCommitDiffDegradation([{ relPath: 'f', status: 'modified', oldContent: '', newContent: '', patchText }], { maxPreviewChars: 1024 })
  expect(preview).toMatchObject({ isLargeFile: true, truncated: true, addedLines: 2, removedLines: 1, previewText: patchText.slice(0, 1024) })
})
function commits(first: number, count: number): VcsCommit[] {
  return Array.from({ length: count }, (_, n) => ({ rev: String(first + n), shortRev: String(first + n), date: '', author: '', message: '' }))
}
it('advances log offsets by wire count rather than unique count, and stops on a short page', () => {
  expect(weak.COMMIT_LOG_PAGE_SIZE).toBe(20)
  const first = weak.mergeCommitLogPage([], commits(1, 20), 0)
  expect(first).toMatchObject({ items: commits(1, 20), hasMore: true, nextOffset: 20 })
  const second = weak.mergeCommitLogPage(first.items, commits(20, 20), first.nextOffset)
  expect(second).toMatchObject({ items: commits(1, 39), addedCount: 19, hasMore: true, nextOffset: 40 })
  const last = weak.mergeCommitLogPage(second.items, commits(40, 5), second.nextOffset)
  expect(last).toMatchObject({ items: commits(1, 44), hasMore: false, nextOffset: 45 })
})
it.each([
  [{ online: false }, 'offline', true], [{ online: true, wsStatus: 'reconnecting' }, 'reconnecting', true],
  [{ online: true, effectiveType: '2g' }, 'slow', false], [{ online: true, saveData: true }, 'slow', false],
  [{ online: true, manualDataSaver: true }, 'saver', false], [{ online: true }, 'ok', false]
] as const)('classifies %j as %s', (input, severity, readOnlyHint) => {
  expect(weak.detectWeakNetworkState(input)).toMatchObject({ severity, degraded: severity !== 'ok', readOnlyHint })
})
it('only offers auto when remote approval is explicitly optional', () => {
  const policy: RemoteEffectivePolicy = { deviceKind: 'mobile-pwa', allowRemoteDiscard: false, allowRemoteTerminal: false, allowRemoteExternalIde: false, forceApprovalForRemote: true }
  expect(weak.getAllowedMobileModes()).toEqual(['read-only', 'approve-edits'])
  expect(weak.getAllowedMobileModes(policy)).toEqual(['read-only', 'approve-edits'])
  expect(weak.getAllowedMobileModes({ ...policy, forceApprovalForRemote: false })).toContain('auto')
})
it('sorts board sessions by priority before recency and excludes archived sessions', () => {
  const ordinary: Session = { id: 'ordinary', projectId: 'p', groupId: null, title: '', engine: 'agy', externalSessionId: null,
    model: null, mode: 'read-only', status: 'idle', unread: false, pinned: false, neverExpire: false, sortOrder: 0,
    tags: [], lastActiveAt: 100, archivedAt: null, createdAt: 1, parentSessionId: null, handoffPath: null }
  const sessions: Session[] = [ordinary, { ...ordinary, id: 'pin', pinned: true }, { ...ordinary, id: 'unread', unread: true },
    { ...ordinary, id: 'err', status: 'error' }, { ...ordinary, id: 'run', status: 'running' },
    { ...ordinary, id: 'wait', status: 'waiting-approval', lastActiveAt: 1 }, { ...ordinary, id: 'arch', archivedAt: 9 }]
  expect(weak.getBoardSessions(sessions).map(s => s.id)).toEqual(['wait', 'run', 'err', 'unread', 'pin', 'ordinary'])
})
it('requests the SVN prefix through offset + limit, then returns only the second page', async () => {
  const history = commits(1, 50)
  const runner = vi.fn(async (_exe: string, _repo: string, args: string[]) => {
    const limit = Number(args[args.indexOf('-l') + 1])
    const entries = history.slice(0, limit).map(c => '<logentry revision="' + c.rev + '"><msg>message</msg></logentry>')
    return { exitCode: 0, stderr: '', stdout: Buffer.from('<log>' + entries.join('') + '</log>') }
  })
  const provider = new SvnProvider(() => 'svn', runner)
  const page = await provider.getLog('repo', { limit: 20, offset: 20 })
  expect(runner).toHaveBeenCalledWith('svn', 'repo', ['log', '--xml', '-v', '-l', '40'])
  expect(page.map(c => c.rev)).toEqual(history.slice(20, 40).map(c => c.rev))
})
it('pairs a mobile device over HTTP, reads diff metadata then content, enforces policy and receives revocation', async () => {
  const core = host()
  const rootPath = temp()
  fs.mkdirSync(path.join(rootPath, '.git'))
  const project = core.createProject({ rootPath })
  const { id } = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
  const file = 'change.txt'
  const filename = path.join(rootPath, file)
  fs.writeFileSync(filename, 'before\n')
  await core.captureBaseline(id, file)
  fs.writeFileSync(filename, 'after\n')
  await core.gateway.start({ port: 0 })
  const { baseUrl, code } = core.createPairingCode()
  const device = await credentials.exchangePairingCode({ baseUrl, code, deviceName: 'Phone', deviceKind: 'mobile-pwa' })
  expect(device.policy.deviceKind).toBe('mobile-pwa')
  const client = new WebSocketTransport({ baseUrl, token: device.token, clientKind: 'mobile-pwa', autoConnect: false, webSocketFactory: url => new WebSocket(url) })
  clients.push(client)
  await client.connect()
  expect((await client.getWorkspace()).projects).toEqual([project])
  const summaries = await client.listSessionDiffs(id)
  expect(summaries).toEqual([expect.objectContaining({ relPath: file, hunkCount: 1 })])
  for (const key of ['baselineContent', 'diskContent', 'hunks']) expect(summaries[0]).not.toHaveProperty(key)
  expect(await client.getFileDiff(project.id, file, { sessionId: id, source: 'session' }))
    .toMatchObject({ baselineContent: 'before\n', diskContent: 'after\n' })
  const denied = { code: 'REMOTE_POLICY_DENIED' }
  await expect(client.setSessionMode(id, 'auto')).rejects.toMatchObject(denied)
  await expect(client.revertAllDiff(id, file)).rejects.toMatchObject(denied)
  expect(fs.readFileSync(filename, 'utf8')).toBe('after\n')
  core.revokePairedDevice(device.deviceId)
  await vi.waitFor(() => expect(client.getConnectionState()).toMatchObject({ status: 'revoked', nextRetryAt: null }), { interval: 5, timeout: 1000 })
})
