import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, expect, it, vi } from 'vitest'
import { PatchbayCore } from '@core/services/PatchbayCore'
import * as host from '@renderer/utils/remoteHostHelpers'
import { createRemoteHostStore, type ManagedRemoteWsClient, type RemoteHostStoreDeps } from '@renderer/utils/remoteHostStoreFactory'
import type { RemoteEffectivePolicy, WsConnectionState } from '@shared/gateway'
import type { IPatchbayTransport } from '@shared/transport'

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value)
  }
}

const baseUrl = 'https://host.test'
const qr = { v: 1, baseUrl, code: 'ABCD2345', expiresAt: 101 }
it('strips credentials, query, fragment and trailing slashes from gateway URLs', () => {
  expect(host.normalizeGatewayBaseUrl(' https://user:pass@host.test/gateway///?key=x#y ')).toBe(baseUrl + '/gateway')
  for (const invalid of ['', 'ws://host.test', 'file:///tmp']) {
    expect(() => host.normalizeGatewayBaseUrl(invalid)).toThrow()
  }
})
it('parses and normalizes a still-valid QR payload', () => {
  expect(host.parsePairingQrPayload(JSON.stringify({ ...qr, code: 'abcd-2345' }), 100))
    .toEqual({ ok: true, payload: qr })
})
it.each([
  ['version', { v: 2 }], ['base URL', { baseUrl: null }], ['missing code', { code: undefined }],
  ['ambiguous character', { code: 'ABCDI345' }], ['short code', { code: 'ABCD234' }],
  ['expiry boundary', { expiresAt: 100 }]
])('rejects invalid QR %s', (_, overrides) => {
  expect(host.parsePairingQrPayload(JSON.stringify({ ...qr, ...overrides as object }), 100).ok).toBe(false)
})
it('derives readable defaults and bounds custom aliases', () => {
  expect(host.deriveDefaultHostAlias('http://localhost:3333')).toBe('隧道主机 (localhost:3333)')
  expect(host.sanitizeHostAlias(' ', baseUrl)).toBe('host.test')
  expect(host.sanitizeHostAlias(' ' + '名'.repeat(70), baseUrl)).toBe('名'.repeat(64))
  expect(['Windows NT', 'Macintosh', 'Linux', 'unknown'].map(host.detectDefaultDesktopDeviceName))
    .toEqual(['Patchbay Desktop (Windows)', 'Patchbay Desktop (macOS)', 'Patchbay Desktop (Linux)', 'Patchbay Desktop'])
})

function profile(n: number): host.SavedRemoteHostProfile {
  return { id: 'profile-' + n, alias: 'Host ' + n, deviceId: 'device-' + n, deviceName: 'Desktop',
    baseUrl, token: 'pb_dev_fixture', pairedAt: n, lastConnectedAt: null }
}
it('recovers from corrupt storage and filters invalid credentials without losing valid neighbours', () => {
  const storage = memoryStorage()
  storage.setItem(host.REMOTE_HOST_PROFILES_STORAGE_KEY, '{')
  expect(host.loadRemoteHostProfiles(storage)).toEqual([])
  host.saveRemoteHostProfiles([profile(1), { ...profile(2), token: 'invalid' }], storage)
  expect(host.loadRemoteHostProfiles(storage)).toEqual([profile(1)])
})
it('replaces only the same normalized gateway/device pair; rename, reorder and remove target one ID', () => {
  const other = { ...profile(2), baseUrl: 'https://other.test', deviceId: profile(1).deviceId }
  const replacement = { ...profile(3), deviceId: profile(1).deviceId, baseUrl: baseUrl + '/' }
  const list = host.upsertRemoteHostProfile([profile(1), other, profile(4)], replacement)
  expect(list).toEqual([profile(4), { ...replacement, baseUrl }, other])
  const recent = host.markRemoteHostConnected(list, other.id, 99)
  expect(recent).toEqual([{ ...other, lastConnectedAt: 99 }, list[0], list[1]])
  expect(host.removeRemoteHostProfile(host.renameRemoteHostProfile(recent, other.id, ' New '), list[0].id))
    .toEqual([{ ...other, lastConnectedAt: 99, alias: 'New' }, list[1]])
})
it('keeps only the most recent hosts in memory and persisted storage', () => {
  const many = Array.from({ length: host.MAX_SAVED_REMOTE_HOSTS + 3 }, (_, n) => profile(n))
  const expected = [...many].reverse().slice(0, host.MAX_SAVED_REMOTE_HOSTS)
  const storage = memoryStorage()
  host.saveRemoteHostProfiles(many, storage)
  expect(JSON.parse(storage.getItem(host.REMOTE_HOST_PROFILES_STORAGE_KEY)!)).toEqual(expected)
  expect(host.upsertRemoteHostProfile(many.slice(0, -1), many[many.length - 1])).toEqual(expected)
  storage.setItem(host.REMOTE_HOST_PROFILES_STORAGE_KEY, JSON.stringify(many))
  expect(host.loadRemoteHostProfiles(storage)).toEqual(expected)
})

const minimal: RemoteEffectivePolicy = { deviceKind: 'remote-desktop', forceApprovalForRemote: true,
  allowRemoteDiscard: false, allowRemoteTerminal: false, allowRemoteExternalIde: false }
const relaxed: RemoteEffectivePolicy = { deviceKind: 'remote-desktop', forceApprovalForRemote: false,
  allowRemoteDiscard: true, allowRemoteTerminal: true, allowRemoteExternalIde: true }
const capabilityPairs = [
  ['canUseAutoMode', 'autoModeReason'], ['canDiscardOrRevert', 'discardReason'],
  ['canCommitVcs', 'commitVcsReason'], ['canUseTerminal', 'terminalReason'],
  ['canOpenExternalIde', 'externalIdeReason'], ['canModifyHostSettings', 'hostSettingsReason'],
  ['canManageHostProjects', 'hostProjectsReason'], ['canDeleteResources', 'deleteResourcesReason'],
  ['canSaveExportToHostDisk', 'saveExportToHostDiskReason'], ['canUseLocalPluginWebview', 'localPluginWebviewReason']
] as const
it.each([
  ['local-ipc', minimal, 10], ['remote-ws', minimal, 0], ['remote-ws', relaxed, 5]
] as const)('%s with %j allows the expected capabilities and explains every restriction', (mode, policy, allowedCount) => {
  const caps = host.deriveRemoteCapabilities(mode, policy)
  expect(caps.isRemote).toBe(mode === 'remote-ws')
  capabilityPairs.forEach(([flag, reason], index) => {
    expect(caps[flag], flag).toBe(index < allowedCount)
    expect(caps[reason], reason).toEqual(index < allowedCount ? null : expect.stringMatching(/[\u4e00-\u9fff]/))
  })
})
it('policy badges reflect desktop overrides but never offer a mobile terminal', () => {
  const mobile = { ...relaxed, deviceKind: 'mobile-pwa' } as const
  expect(host.deriveRemoteCapabilities('remote-ws', mobile).canUseTerminal).toBe(false)
  expect(host.summarizePolicyBadges(minimal).map(b => b.allowed)).toEqual([false, false, false, false])
  expect(host.summarizePolicyBadges(relaxed).map(b => b.allowed)).toEqual([true, true, true, true])
  expect(host.summarizePolicyBadges(mobile)).toContainEqual(expect.objectContaining({ label: '禁终端', allowed: false }))
})

const connection: WsConnectionState = { baseUrl, status: 'connected', deviceId: null, deviceName: null,
  hostEpochId: null, policy: null, reconnectAttempt: 3, nextRetryAt: 2011, lastError: null, lastPongAt: null, revokedReason: null }
function banner(status: WsConnectionState['status'], syncFeedback?: host.RemoteSyncFeedback) {
  return host.deriveHostConnectionBanner({ mode: 'remote-ws', hostAlias: 'Studio',
    connectionState: { ...connection, status }, now: 10, syncFeedback })
}
it('hides local banners even on failure and hides ordinary healthy remote connections', () => {
  expect(host.deriveHostConnectionBanner({ mode: 'local-ipc', connectionState: { ...connection, status: 'error' } }).visible).toBe(false)
  expect(banner('connected').visible).toBe(false)
})
it.each([['connecting', 'info'], ['authenticating', 'info'], ['error', 'danger'], ['disconnected', 'danger']] as const)('shows %s as %s', (status, tone) =>
  expect(banner(status)).toMatchObject({ visible: true, tone })
)
it('distinguishes a retryable outage from revoked credentials', () => {
  expect(banner('reconnecting')).toMatchObject({ visible: true, tone: 'warn', retryInSeconds: 3,
    headline: expect.stringMatching(/第 3 次自动重试.*3s/), showReconnectNow: true, showSwitchLocal: true })
  expect(banner('revoked')).toMatchObject({ visible: true, tone: 'danger', showReconnectNow: false, showRepairAction: true, showSwitchLocal: true })
})
it.each([
  ['epoch-mismatch', '主机曾重启，已自动拉取全量状态快照对齐'],
  ['window-evicted', '离线期间新事件超出环形缓冲窗口，已自动拉取快照对齐'],
  ['seq-ahead', '检测到序号回退，已自动拉取最新快照对齐']
] as const)('explains snapshot recovery for %s', (reason, detail) => {
  const message = host.formatSnapshotSyncReason(reason)
  expect(message).toBe(detail)
  expect(banner('connected', { kind: 'snapshot-aligned', reason, message, timestamp: 1 }))
    .toMatchObject({ visible: true, tone: 'success', detail })
})

type Options = Parameters<RemoteHostStoreDeps['createWsTransport']>[0]
const { WebSocketTransport } = await vi.importActual<{
  WebSocketTransport: new (opts: Options & { reconnectBaseDelayMs: number; webSocketFactory(url: string): WebSocket }) => ManagedRemoteWsClient
}>('@renderer/transport/WebSocketTransport')

const roots: string[] = []
const cores: PatchbayCore[] = []
const clients: ManagedRemoteWsClient[] = []
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-remote-host-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const client of clients.splice(0)) client.dispose()
  try {
    for (const core of cores.splice(0)) await core.dispose()
  } finally {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  }
})

async function paired() {
  const core = new PatchbayCore({ dataRoot: temp() })
  cores.push(core)
  const rootPath = temp()
  const project = core.createProject({ rootPath })
  const session = core.createSession({ projectId: project.id, engine: 'agy', mode: 'read-only' })
  await core.gateway.start({ port: 0 })
  const storage = memoryStorage()
  const sockets: WebSocket[] = []
  const localTransport = {} as IPatchbayTransport // identity only; no Electron IPC in Node
  const setActiveTransport = vi.fn<RemoteHostStoreDeps['setActiveTransport']>()
  const resetWorkspaceStores = vi.fn()
  const bootstrapWorkspace = vi.fn(async () => {})
  const refreshWorkspace = vi.fn(async () => {})
  const store = createRemoteHostStore({ localTransport, setActiveTransport, hasLocalIpc: () => true,
    resetWorkspaceStores, bootstrapWorkspace, refreshWorkspace, storage, syncBannerAutoHideMs: 0,
    createWsTransport: opts => {
      const client = new WebSocketTransport({ ...opts, reconnectBaseDelayMs: 60_000, webSocketFactory: url => {
        const socket = new WebSocket(url)
        sockets.push(socket)
        return socket
      } })
      clients.push(client)
      return client
    }
  })
  store.getState().openConnectView()
  const saved = await store.getState().pairAndConnect({ ...core.createPairingCode({ allowedKind: 'remote-desktop' }), alias: 'Studio', deviceName: '副机' })
  if (!saved) throw new Error(store.getState().error ?? 'Pairing failed')
  return { core, rootPath, project, session, store, saved, sockets, storage, localTransport, setActiveTransport,
    resetWorkspaceStores, bootstrapWorkspace, refreshWorkspace }
}
it('pairs over HTTP, bootstraps via WS, enforces host policy and releases WS on local switch', async () => {
  const h = await paired()
  expect(h.store.getState()).toMatchObject({ mode: 'remote-ws', connectViewOpen: false, activeProfileId: h.saved.id,
    connectionState: { status: 'connected', policy: minimal } })
  expect(h.saved.token).toMatch(/^pb_dev_/)
  expect(host.loadRemoteHostProfiles(h.storage)).toEqual([{ ...h.saved, lastConnectedAt: expect.any(Number) }])
  expect(fs.readdirSync(h.rootPath)).toEqual([])
  const [[active, mode]] = h.setActiveTransport.mock.calls
  expect(mode).toBe('remote-ws')
  expect(await active.getWorkspace()).toMatchObject({ projects: [{ id: h.project.id }], sessions: [{ id: h.session.id }] })
  await expect(active.deleteSession(h.session.id)).rejects.toMatchObject({ code: 'REMOTE_POLICY_DENIED' })
  expect(h.bootstrapWorkspace).toHaveBeenCalledTimes(1)
  expect(h.resetWorkspaceStores).toHaveBeenCalledTimes(1)
  await h.store.getState().switchToLocal()
  expect(h.store.getState()).toMatchObject({ mode: 'local-ipc', activeProfileId: null, connectionState: null })
  expect(h.setActiveTransport).toHaveBeenLastCalledWith(h.localTransport, 'local-ipc')
  expect(h.bootstrapWorkspace).toHaveBeenCalledTimes(2)
  expect(h.resetWorkspaceStores).toHaveBeenCalledTimes(2)
  await vi.waitFor(() => expect(h.core.gateway.getStatus().activeConnections).toBe(0))
})
it('recovers immediately on manual retry before automatic backoff and refreshes the workspace', async () => {
  const h = await paired()
  h.sockets[0].terminate()
  await vi.waitFor(() => expect(h.store.getState().connectionState?.status).toBe('reconnecting'))
  expect(host.deriveHostConnectionBanner(h.store.getState())).toMatchObject({ visible: true, tone: 'warn', showReconnectNow: true })
  await h.store.getState().retryReconnectNow()
  const state = h.store.getState()
  expect(h.sockets).toHaveLength(2)
  expect(state.connectionState?.status).toBe('connected')
  expect(state.syncFeedback?.kind).toBe('caught-up')
  expect(host.deriveHostConnectionBanner(state)).toMatchObject({ tone: 'success', detail: '已按 EventEnvelope.seq 自动完成断线增量追帧并同步工作区。' })
  expect(h.refreshWorkspace).toHaveBeenCalledTimes(1)
})
it('revocation disconnects the active desktop and removes its persisted credential', async () => {
  const h = await paired()
  h.core.revokePairedDevice(h.saved.deviceId)
  await vi.waitFor(() => expect(h.store.getState().connectionState?.status).toBe('revoked'))
  expect(h.store.getState().lastNotice).toEqual(expect.any(String))
  expect(h.store.getState().lastNotice).toBeTruthy()
  expect(h.store.getState().profiles).toEqual([])
  expect(host.loadRemoteHostProfiles(h.storage)).toEqual([])
  await vi.waitFor(() => expect(h.sockets[0].readyState).toBe(WebSocket.CLOSED))
})
it('rejects first handshake with a revoked saved credential without leaving local IPC', async () => {
  const h = await paired()
  await h.store.getState().switchToLocal()
  h.core.revokePairedDevice(h.saved.deviceId)
  expect(await h.store.getState().connectToProfile(h.saved.id)).toBe(false)
  expect(h.store.getState()).toMatchObject({ mode: 'local-ipc', activeProfileId: null, profiles: [], error: expect.stringContaining('失效凭据') })
  expect(host.loadRemoteHostProfiles(h.storage)).toEqual([])
})
it('persists a renamed alias and switches to local when removing the current host', async () => {
  const h = await paired()
  h.store.getState().renameProfile(h.saved.id, ' 新主机 ')
  expect(host.loadRemoteHostProfiles(h.storage)[0].alias).toBe('新主机')
  await h.store.getState().removeProfile(h.saved.id)
  expect(host.loadRemoteHostProfiles(h.storage)).toEqual([])
  expect(h.store.getState()).toMatchObject({ mode: 'local-ipc', activeProfileId: null, connectionState: null, profiles: [] })
})
it('wires the connection views, onboarding action and capability guards into the desktop workspace', () => {
  const component = (name: string) => fs.readFileSync(path.resolve('src/renderer/components', name + '.tsx'), 'utf8')
  const app = fs.readFileSync(path.resolve('src/renderer/App.tsx'), 'utf8')
  for (const name of ['RemoteHostConnectView', 'RemoteHostStatusBar']) {
    expect(component('RemoteHostConnectView')).toContain('export const ' + name + ':')
    expect(app).toContain('<' + name)
  }
  const onboarding = component('OnboardingWizardModal')
  expect(onboarding).toContain('s.openConnectView')
  expect(onboarding).toMatch(/\bopenConnectView\(\)/)
  for (const name of ['LeftSidebar', 'ChatPane', 'RightWorkbench', 'VcsPanel', 'TerminalPanel', 'GlobalPluginDock', 'SettingsModal', 'UsageReportModal']) {
    expect(component(name), name).toMatch(/\buseRemoteCapabilities\(\)/)
    expect(component(name), name).toMatch(/\bcaps\.can\w+/)
  }
  expect(component('RightWorkbench')).toContain('allowRevert={caps.canDiscardOrRevert}')
  expect(component('RightWorkbench')).toContain('allowExternalIde={caps.canOpenExternalIde}')
  for (const flag of ['allowRevert', 'allowExternalIde']) {
    expect(component('CodeMirrorDiffView')).toContain('if (!' + flag + ') return')
  }
  const statusBar = component('StatusBar')
  expect(statusBar).toContain('statusbar-host-popover')
  expect(statusBar).toContain('switchToLocal')
  expect(statusBar).toContain('connectToProfile')
  expect(statusBar).toContain('retryReconnectNow')
  expect(statusBar).toContain('pushModalEscape')
})
