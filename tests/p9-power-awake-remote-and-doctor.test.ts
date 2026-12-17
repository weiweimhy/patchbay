import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DESKTOP_GUARD,
  DEFAULT_REMOTE_GATEWAY,
  DEFAULT_SETTINGS,
  SettingsStore
} from '@core/config/SettingsStore'
import type { IAgentAdapter } from '@core/adapters/types'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore, type PatchbayCoreOptions } from '@core/services/PatchbayCore'
import { ProbeService, sanitizeDoctorText } from '@core/services/ProbeService'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import type {
  GatewayClientFrame,
  GatewayServerFrame,
  PairExchangeResponse,
  RemoteDeviceKind,
  RemoteDeviceSecurityEvent
} from '@shared/gateway'
import type { EventEnvelope } from '@shared/events'
import type { PatchbaySettings } from '@shared/types'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import { isGatewayDraftDirty, searchSettingsCatalog } from '@renderer/utils/settingsHelpers'
import {
  DesktopNotificationService,
  type DesktopNotificationOptions,
  type NotificationLike
} from '../src/main/lifecycle/DesktopNotificationService'
import {
  PowerAwakeGuard,
  type PowerSaveBlockerLike
} from '../src/main/lifecycle/PowerAwakeGuard'
import {
  TrayAndCloseGuard,
  type TrayLike
} from '../src/main/lifecycle/TrayAndCloseGuard'

const cores: PatchbayCore[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createHostCore(options?: PatchbayCoreOptions): PatchbayCore {
  const core = new PatchbayCore({ dataRoot: makeTempDir('patchbay-p95-core-'), ...options })
  cores.push(core)
  return core
}

afterEach(async () => {
  try {
    for (const core of cores.splice(0)) {
      await core.dispose()
    }
  } finally {
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  }
})

function httpRequest(
  port: number,
  route: string,
  options: { body?: unknown; method?: string } = {}
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
        headers: options.body === undefined ? {} : { 'Content-Type': 'application/json' }
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body))
  })
}

async function pairDevice(
  core: PatchbayCore,
  port: number,
  deviceName = 'iPhone 16 Pro',
  deviceKind: RemoteDeviceKind = 'mobile-pwa'
): Promise<PairExchangeResponse> {
  const ticket = core.createPairingCode(
    deviceKind === 'remote-desktop' ? { allowedKind: 'remote-desktop' } : undefined
  )
  const res = await httpRequest(port, '/api/pair/exchange', {
    body: { code: ticket.code, deviceName, deviceKind }
  })
  expect(res.status).toBe(200)
  return JSON.parse(res.text) as PairExchangeResponse
}

function openWsClient(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const frames: GatewayServerFrame[] = []
  let wake: ((frame: GatewayServerFrame) => void) | undefined
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as GatewayServerFrame
    if (wake) {
      const deliver = wake
      wake = undefined
      deliver(frame)
    } else {
      frames.push(frame)
    }
  })
  const next = (): Promise<GatewayServerFrame> =>
    frames.length ? Promise.resolve(frames.shift()!) : new Promise((resolve) => { wake = resolve })
  const send = (frame: GatewayClientFrame) => ws.send(JSON.stringify(frame))
  const roundTrip = (frame: GatewayClientFrame) => {
    send(frame)
    return next()
  }
  return {
    ws,
    opened: once(ws, 'open'),
    closed: once(ws, 'close'),
    next,
    send,
    roundTrip,
    rpc: (method: string, ...args: unknown[]) =>
      roundTrip({ type: 'rpc.req', id: `rpc-${Math.random().toString(36).slice(2)}`, method, args })
  }
}

function createFakePowerSaveBlocker() {
  let nextId = 10
  const active = new Set<number>()
  const start = vi.fn((_mode: 'prevent-app-suspension' | 'prevent-display-sleep') => {
    const id = ++nextId
    active.add(id)
    return id
  })
  const stop = vi.fn((id: number) => {
    active.delete(id)
  })
  const isStarted = vi.fn((id: number) => active.has(id))
  const blocker: PowerSaveBlockerLike = { start, stop, isStarted }
  return { blocker, start, stop, isStarted, active }
}

function createFakeNotificationHarness() {
  const created: Array<{
    options: DesktopNotificationOptions
    shown: boolean
    triggerClick: () => void
  }> = []

  const createNotification = vi.fn((options: DesktopNotificationOptions): NotificationLike => {
    const listeners = new Map<string, Set<() => void>>()
    const record = {
      options,
      shown: false,
      triggerClick: () => {
        for (const fn of listeners.get('click') ?? []) fn()
      }
    }
    created.push(record)
    return {
      on(event, listener) {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
      },
      show() {
        record.shown = true
      },
      close() {
        // noop
      }
    }
  })

  return { created, createNotification }
}

describe('P9.5 PowerAwakeGuard dual-source binding, idempotency, teardown & tray sync', () => {
  it('binds to both settingsChanged and real gateway start/stop lifecycle, stays idempotent, and releases on dispose', async () => {
    const core = createHostCore()
    const fakeBlocker = createFakePowerSaveBlocker()
    const stateChanges: boolean[] = []

    const guard = new PowerAwakeGuard({
      blocker: fakeBlocker.blocker,
      getSettings: () => core.getSettings(),
      isGatewayRunning: () => core.getGatewayStatus().running,
      onStateChanged: (active) => stateChanges.push(active)
    })
    core.setPowerAwakeStateProvider(() => guard.isActive())

    const unsubSettings = core.subscribeSettingsChanged(() => guard.sync())
    const unsubGateway = core.subscribeGatewayStatusChanged(() => guard.sync())

    try {
      // 1. Default keepAwakeWhileRunning=false -> starting gateway must NOT acquire blocker
      const port = (await core.gateway.start({ port: 0 })).port!
      expect(port).toBeGreaterThan(0)
      expect(fakeBlocker.start).not.toHaveBeenCalled()
      expect(guard.isActive()).toBe(false)
      expect(core.getGatewayStatus().keepAwakeActive).toBe(false)

      // 2. Enabling setting while gateway is ALREADY running acquires blocker once
      core.updateSettings({
        remoteGateway: {
          ...core.getSettings().remoteGateway!,
          keepAwakeWhileRunning: true
        }
      })
      expect(fakeBlocker.start).toHaveBeenCalledTimes(1)
      expect(fakeBlocker.start).toHaveBeenCalledWith('prevent-app-suspension')
      expect(guard.isActive()).toBe(true)
      expect(core.getGatewayStatus().keepAwakeActive).toBe(true)

      // 3. Repeated sync() is strictly idempotent
      expect(guard.sync()).toBe(true)
      expect(guard.sync()).toBe(true)
      expect(fakeBlocker.start).toHaveBeenCalledTimes(1)

      // 4. Stopping gateway (without touching settings!) releases blocker via gateway status subscription
      const blockerId1 = guard.getBlockerId()!
      await core.stopGateway()
      expect(fakeBlocker.stop).toHaveBeenCalledWith(blockerId1)
      expect(guard.isActive()).toBe(false)
      expect(core.getGatewayStatus().keepAwakeActive).toBe(false)

      // 5. Starting gateway again (without touching settings!) re-acquires blocker automatically
      await core.gateway.start({ port: 0 })
      expect(fakeBlocker.start).toHaveBeenCalledTimes(2)
      expect(guard.isActive()).toBe(true)

      // 6. Disposing on shutdown releases blocker and prevents further re-activation
      const blockerId2 = guard.getBlockerId()!
      guard.dispose()
      expect(fakeBlocker.stop).toHaveBeenCalledWith(blockerId2)
      expect(guard.isActive()).toBe(false)
      expect(guard.sync()).toBe(false)
      expect(fakeBlocker.start).toHaveBeenCalledTimes(2)
      expect(stateChanges).toEqual([true, false, true, false])
    } finally {
      unsubSettings()
      unsubGateway()
      guard.dispose()
    }
  })

  it('persists keepAwakeWhileRunning & notifyOnNewDevice cleanly in SettingsStore and wires TrayAndCloseGuard menu toggle', async () => {
    const dataRoot = makeTempDir('patchbay-p95-settings-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SettingsStore(paths)

    // Legacy settings file without P9.5 keys hydrates safely
    fs.writeFileSync(paths.settingsPath, JSON.stringify({ defaultEngine: 'agy' }), 'utf8')
    const initial = store.get()
    expect(initial.remoteGateway?.keepAwakeWhileRunning).toBe(false)
    expect(initial.remoteGateway?.notifyOnNewDevice).toBe(true)

    let settingsState: PatchbaySettings = initial
    let gatewayRunning = true
    const tray: TrayLike = {
      setToolTip: vi.fn(),
      setContextMenu: vi.fn(),
      on: vi.fn(),
      destroy: vi.fn()
    }

    const trayGuard = new TrayAndCloseGuard({
      hasActiveTasks: () => false,
      getSettings: () => settingsState,
      updateSettings: (patch) => {
        settingsState = store.update(patch)
        return settingsState
      },
      showClosePrompt: async () => ({ action: 'cancel', remember: false }),
      hideMainWindow: vi.fn(),
      showMainWindow: vi.fn(),
      quitApp: vi.fn(),
      createTray: () => tray,
      buildContextMenu: (tpl) => tpl,
      isGatewayRunning: () => gatewayRunning,
      isKeepAwakeActive: () => gatewayRunning && settingsState.remoteGateway?.keepAwakeWhileRunning === true
    })

    trayGuard.syncWithSettings()
    const itemBefore = trayGuard.getLastMenuTemplate().find((i) => i.id === 'keep-awake')
    expect(itemBefore?.type).toBe('checkbox')
    expect(itemBefore?.checked).toBe(false)

    await trayGuard.toggleKeepAwake()
    const itemAfter = trayGuard.getLastMenuTemplate().find((i) => i.id === 'keep-awake')
    expect(itemAfter?.checked).toBe(true)
    expect(itemAfter?.label).toContain('已生效')

    const reloaded = new SettingsStore(paths).get()
    expect(reloaded.remoteGateway?.keepAwakeWhileRunning).toBe(true)

    // Gateway dirty helper detects keepAwake & notifyOnNewDevice changes while staying backward-compatible
    expect(
      isGatewayDraftDirty(DEFAULT_REMOTE_GATEWAY, {
        portInput: String(DEFAULT_REMOTE_GATEWAY.port),
        publicBaseUrlInput: '',
        forceApproval: true,
        allowDiscard: false,
        allowTerminal: false,
        allowIde: false,
        keepAwakeWhileRunning: true,
        notifyOnNewDevice: true
      })
    ).toBe(true)
    expect(
      isGatewayDraftDirty(DEFAULT_REMOTE_GATEWAY, {
        portInput: String(DEFAULT_REMOTE_GATEWAY.port),
        publicBaseUrlInput: '',
        forceApproval: true,
        allowDiscard: false,
        allowTerminal: false,
        allowIde: false,
        keepAwakeWhileRunning: false,
        notifyOnNewDevice: false
      })
    ).toBe(true)
    trayGuard.dispose()
  })
})

describe('P9.5 Remote new-device security alerts (DND bypass) & Force Stop process tree kill', () => {
  it('emits structured security events on pair & first connection, bypasses regular DND, respects security toggle, and writes audit logs', async () => {
    const core = createHostCore()
    const port = (await core.gateway.start({ port: 0 })).port!
    const securityEvents: RemoteDeviceSecurityEvent[] = []
    const unsubSec = core.subscribeRemoteSecurityEvents((evt) => securityEvents.push(evt))

    // Enable regular DND + disable regular notifications + pretend app is focused
    core.updateSettings({
      desktop: {
        ...DEFAULT_DESKTOP_GUARD,
        notifications: {
          ...DEFAULT_DESKTOP_GUARD.notifications,
          enabled: false,
          dnd: true
        }
      },
      remoteGateway: {
        ...core.getSettings().remoteGateway!,
        notifyOnNewDevice: true
      }
    })

    const notifHarness = createFakeNotificationHarness()
    const clickedSecurity: RemoteDeviceSecurityEvent[] = []
    const notifService = new DesktopNotificationService({
      getSettings: () => core.getSettings(),
      isAppFocused: () => true,
      getSessionContext: () => null,
      isNotificationSupported: () => true,
      createNotification: notifHarness.createNotification,
      onNotificationClicked: vi.fn(),
      onSecurityNotificationClicked: (evt) => clickedSecurity.push(evt)
    })

    const unsubForward = core.subscribeRemoteSecurityEvents((evt) => {
      notifService.handleRemoteSecurityEvent(evt)
    })

    try {
      // 1. Pairing triggers `device.paired` security alert even under DND + notifications.enabled=false
      const paired = await pairDevice(core, port, 'My Pocket Phone', 'mobile-pwa')
      expect(securityEvents).toHaveLength(1)
      expect(securityEvents[0]).toMatchObject({
        kind: 'device.paired',
        deviceId: paired.deviceId,
        deviceName: 'My Pocket Phone',
        deviceKind: 'mobile-pwa'
      })
      expect(notifHarness.created).toHaveLength(1)
      expect(notifHarness.created[0].shown).toBe(true)
      expect(notifHarness.created[0].options.title).toContain('已配对')
      expect(notifHarness.created[0].options.body).toContain('My Pocket Phone')

      // Click handler routes device info for opening Remote settings
      notifHarness.created[0].triggerClick()
      expect(clickedSecurity).toHaveLength(1)
      expect(clickedSecurity[0].deviceId).toBe(paired.deviceId)

      // 2. First WS auth.hello triggers `device.first_connected`
      const ws1 = openWsClient(port)
      await ws1.opened
      expect(
        await ws1.roundTrip({ type: 'auth.hello', token: paired.token, clientKind: 'mobile-pwa' })
      ).toMatchObject({ type: 'auth.ok' })
      expect(securityEvents).toHaveLength(2)
      expect(securityEvents[1]).toMatchObject({
        kind: 'device.first_connected',
        deviceId: paired.deviceId,
        deviceName: 'My Pocket Phone'
      })
      expect(notifHarness.created).toHaveLength(2)
      expect(notifHarness.created[1].options.title).toContain('首次连入')
      ws1.ws.close()

      // 3. Subsequent WS reconnect for the same device does NOT re-fire first_connected
      const ws2 = openWsClient(port)
      await ws2.opened
      expect(
        await ws2.roundTrip({ type: 'auth.hello', token: paired.token, clientKind: 'mobile-pwa' })
      ).toMatchObject({ type: 'auth.ok' })
      expect(securityEvents).toHaveLength(2)
      ws2.ws.close()

      // 4. Disabling independent security alert switch silences new security notifications
      core.updateSettings({
        remoteGateway: {
          ...core.getSettings().remoteGateway!,
          notifyOnNewDevice: false
        }
      })
      await pairDevice(core, port, 'Second Laptop', 'remote-desktop')
      expect(securityEvents).toHaveLength(3)
      expect(notifHarness.created).toHaveLength(2)

      // 5. Audit log records security.alert entries with zero plaintext tokens
      const auditLogs = core.listRemoteAuditLogs(50)
      const secAudits = auditLogs.filter((e) => e.event === 'security.alert')
      expect(secAudits.length).toBeGreaterThanOrEqual(2)
      expect(secAudits.map((e) => e.reason)).toContain('device.paired')
      expect(secAudits.map((e) => e.reason)).toContain('device.first_connected')
      expect(JSON.stringify(auditLogs)).not.toContain(paired.token)
    } finally {
      unsubForward()
      unsubSec()
      notifService.dispose()
    }
  })

  it('authorizes remote forceStopSession, hard-kills via closeSession, clears locks/approvals/queue state & writes audit log', async () => {
    const closeSessionSpy = vi.fn(async () => {})
    const abortTurnSpy = vi.fn(async () => new Promise<void>(() => {})) // Simulates hung soft-abort!
    let resolveTurn = (): void => {}

    const stuckAdapter: IAgentAdapter = {
      engine: 'agy',
      ensureSession: vi.fn(async () => 'ext-stuck-1'),
      sendPrompt: vi.fn(async (params, callbacks) => {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-stuck-1' })
        callbacks.onEvent(params.sessionId, {
          type: 'approval.request',
          requestId: 'req-stuck-1',
          kind: 'command',
          summary: 'rm -rf temp',
          rawPayload: { cmd: 'rm -rf temp' }
        })
        await new Promise<void>((resolve) => {
          resolveTurn = resolve
        })
      }),
      setMode: vi.fn(async () => {}),
      respondApproval: vi.fn(async () => {}),
      abortTurn: abortTurnSpy,
      compactSession: vi.fn(async () => ({ method: 'noop' })),
      closeSession: closeSessionSpy,
      disposeAll: vi.fn(async () => {})
    }

    const core = createHostCore({ adapters: { agy: stuckAdapter } })
    const project = core.createProject({ rootPath: makeTempDir('patchbay-p95-proj-') })
    const session = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })

    const emitted: EventEnvelope[] = []
    const unsubEvents = core.subscribeSessionEvents((env) => {
      if (env.sessionId === session.id) emitted.push(env)
    })

    // Start a turn that hangs on approval + never resolves on its own
    const turnPromise = core.startPromptAsync({
      sessionId: session.id,
      text: 'run hung task',
      mode: 'approve-edits'
    })
    await vi.waitFor(() => {
      expect(core.getSessionRuntime(session.id).pendingApprovals.length).toBe(1)
    })

    // Guard check: invalid empty sessionId denied, valid sessionId allowed at L1
    const guard = new RemotePolicyGuard(core.paths)
    expect(guard.evaluateRpc('forceStopSession', [''], DEFAULT_REMOTE_GATEWAY, 'mobile-pwa').allowed).toBe(false)
    expect(guard.evaluateRpc('forceStopSession', [session.id], DEFAULT_REMOTE_GATEWAY, 'mobile-pwa')).toMatchObject({
      allowed: true,
      level: 'L1'
    })

    // Invoke forceStopSession from an authenticated remote mobile PWA client
    const port = (await core.gateway.start({ port: 0 })).port!
    const paired = await pairDevice(core, port, 'Remote Phone', 'mobile-pwa')
    const client = openWsClient(port)
    await client.opened
    expect(
      await client.roundTrip({ type: 'auth.hello', token: paired.token, clientKind: 'mobile-pwa' })
    ).toMatchObject({ type: 'auth.ok' })

    const rpcRes = await client.rpc('forceStopSession', session.id)
    expect(rpcRes).toMatchObject({ type: 'rpc.res', ok: true })
    client.ws.close()

    // Must hard-kill via closeSession (NOT hang in abortTurn)
    expect(closeSessionSpy).toHaveBeenCalledWith(session.id)
    expect(abortTurnSpy).not.toHaveBeenCalled()

    // Runtime locks, pending approvals & DB status are cleanly released
    const runtimeAfter = core.getSessionRuntime(session.id)
    expect(runtimeAfter.pendingApprovals).toHaveLength(0)
    expect(core.getActiveTaskSummary().totalActiveCount).toBe(0)
    expect(core.repo.getSession(session.id)?.status).toBe('idle')

    // Emitted approval.resolved(deny), warning, and turn.completed(force-stopped)
    expect(emitted.some((e) => e.event.type === 'approval.resolved' && e.event.decision === 'deny')).toBe(true)
    expect(emitted.some((e) => e.event.type === 'warning' && e.event.message.includes('Force Stop'))).toBe(true)
    const completedEnv = emitted.find(
      (e) => e.event.type === 'turn.completed' && e.event.stopReason === 'force-stopped'
    )
    expect(completedEnv).toBeTruthy()

    // DesktopNotificationService must NOT fire a "task completed" notification for user-triggered force-stopped
    const notifHarness = createFakeNotificationHarness()
    const notifService = new DesktopNotificationService({
      getSettings: () => core.getSettings(),
      isAppFocused: () => false,
      getSessionContext: () => ({ sessionTitle: session.title, projectId: project.id, projectName: project.name }),
      isNotificationSupported: () => true,
      createNotification: notifHarness.createNotification,
      onNotificationClicked: vi.fn()
    })
    expect(notifService.handleEnvelope(completedEnv!)).toBe(false)
    expect(notifHarness.created).toHaveLength(0)

    // Remote audit log records forceStopSession with sessionId & L1
    const auditLogs = core.listRemoteAuditLogs(50)
    expect(
      auditLogs.some(
        (e) =>
          e.event === 'rpc' &&
          e.method === 'forceStopSession' &&
          e.level === 'L1' &&
          e.allowed === true &&
          e.sessionId === session.id
      )
    ).toBe(true)

    // ChatStore forceStopSession clears client locks & pending approvals immediately
    const storeForceStopMock = vi.fn(async () => {})
    const refreshWorkspaceMock = vi.fn(async () => {})
    const chatStore = createChatStore({
      transport: {
        getSessionMessages: vi.fn(async () => []),
        getSessionRuntime: vi.fn(async () => ({
          sessionId: session.id,
          models: [],
          pendingApprovals: [],
          recoverableError: null,
          supportsSteer: false
        })),
        getSessionUsageSummary: vi.fn(async () => ({
          sessionId: session.id,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0
        })),
        sendPrompt: vi.fn(async () => {}),
        setSessionMode: vi.fn(async () => session),
        respondApproval: vi.fn(async () => {}),
        abortTurn: vi.fn(async () => {}),
        forceStopSession: storeForceStopMock,
        resumeSession: vi.fn(async () => ({
          sessionId: session.id,
          models: [],
          pendingApprovals: [],
          recoverableError: null
        })),
        triggerCompact: vi.fn(async () => {})
      },
      refreshWorkspace: refreshWorkspaceMock
    })
    chatStore.setState({
      sendingBySession: { [session.id]: true },
      compactingBySession: { [session.id]: true },
      approvalsBySession: {
        [session.id]: [
          {
            requestId: 'req-1',
            sessionId: session.id,
            kind: 'command',
            summary: 'stuck',
            rawPayload: null,
            createdAt: Date.now()
          }
        ]
      }
    })
    await chatStore.getState().forceStopSession(session.id)
    expect(storeForceStopMock).toHaveBeenCalledWith(session.id)
    expect(chatStore.getState().sendingBySession[session.id]).toBe(false)
    expect(chatStore.getState().compactingBySession[session.id]).toBe(false)
    expect(chatStore.getState().approvalsBySession[session.id]).toEqual([])
    expect(refreshWorkspaceMock).toHaveBeenCalledTimes(1)

    unsubEvents()
    resolveTurn()
    await turnPromise.catch(() => {})
  })
})

describe('P9.5 Patchbay Doctor zero-credential diagnostics & remote host-only guard', () => {
  it('diagnoses healthy and broken settings, SQLite quick_check, disk space, and strictly redacts all credentials', async () => {
    const dataRoot = makeTempDir('patchbay-p95-doctor-')
    const settingsPath = path.join(dataRoot, 'settings.json')

    const secretToken = 'pb_dev_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcde'
    const secretApiKey = 'sk-proj-VerySecretKey1234567890abcdef'
    const fakeProbe = new ProbeService(async (cmd) => {
      if (cmd === 'agy') return { stdout: '1.5.26\n', stderr: '', exitCode: 0 }
      if (cmd === 'codex') {
        return {
          stdout: JSON.stringify({ appServerVersion: '0.175.0' }),
          stderr: '',
          exitCode: 0
        }
      }
      if (cmd === 'git') return { stdout: 'git version 2.54.0\n', stderr: '', exitCode: 0 }
      return {
        stdout: '',
        stderr: `failed with Bearer ${secretToken} and api_key=${secretApiKey} at C:\\Users\\alice\\secret`,
        exitCode: 1
      }
    })

    // 1. Healthy settings + healthy DB + healthy storage
    fs.writeFileSync(settingsPath, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf8')
    const okReport = await fakeProbe.runDoctorDiagnostics({
      settingsPath,
      dataRoot,
      svnPath: null,
      appVersion: '0.1.0',
      checkDatabase: () => ({ ok: true, details: ['ok'] }),
      statfsFn: () => ({ bsize: 4096, bavail: 20_000_000, blocks: 50_000_000 })
    })
    expect(okReport.overallStatus).toBe('ok')
    expect(okReport.cli.agy.version).toBe('1.5.26')
    expect(okReport.cli.codex.version).toBe('0.175.0')
    expect(okReport.cli.codex.upgradeHint).toContain('@openai/codex@latest')
    expect(okReport.settings.severity).toBe('ok')
    expect(okReport.database.ok).toBe(true)
    expect(okReport.storage.writable).toBe(true)
    expect(okReport.storage.availableBytes).toBe(4096 * 20_000_000)

    // 2. Misconfigured settings with embedded URL credentials + invalid port + missing svnPath
    const embeddedPassword = 'SuperSecretPassword999'
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        defaultEngine: 'invalid-engine',
        svnPath: path.join(dataRoot, 'missing-svn.exe'),
        remoteGateway: {
          host: '0.0.0.0',
          port: 80,
          publicBaseUrl: `https://admin:${embeddedPassword}@tunnel.example.com`
        },
        watchdog: { enabled: true, stallThresholdSeconds: 5 }
      }),
      'utf8'
    )

    const warnReport = await fakeProbe.runDoctorDiagnostics({
      settingsPath,
      dataRoot,
      svnPath: path.join(dataRoot, 'missing-svn.exe'),
      appVersion: '0.1.0',
      checkDatabase: () => ({ ok: false, details: [`corrupt page with ${secretApiKey}`] }),
      statfsFn: () => ({ bsize: 4096, bavail: 1000, blocks: 50_000_000 }) // < 512MB low disk
    })
    expect(warnReport.overallStatus).toBe('error')
    expect(warnReport.settings.severity).toBe('warn')
    expect(warnReport.settings.issues.length).toBeGreaterThanOrEqual(4)
    expect(warnReport.database.severity).toBe('error')
    expect(warnReport.storage.severity).toBe('warn')

    // Zero credential / zero username path / zero process.env leakage
    const serialized = JSON.stringify(warnReport)
    expect(serialized).not.toContain(secretToken)
    expect(serialized).not.toContain(secretApiKey)
    expect(serialized).not.toContain(embeddedPassword)
    expect(serialized).not.toContain('C:\\Users\\alice')
    expect(warnReport.redactedSummaryText).toContain('Zero-Credential')
    expect(sanitizeDoctorText(`https://user:pass@host/x ${secretToken} ${secretApiKey}`)).not.toMatch(
      /pass|pb_dev_|sk-proj-/
    )

    // 3. Corrupted JSON syntax in settings.json surfaces as error
    fs.writeFileSync(settingsPath, '{ broken json', 'utf8')
    const corruptReport = await fakeProbe.runDoctorDiagnostics({
      settingsPath,
      dataRoot,
      checkDatabase: () => ({ ok: true, details: ['ok'] })
    })
    expect(corruptReport.settings.severity).toBe('error')
    expect(corruptReport.settings.validJson).toBe(false)

    // 4. PatchbayCore.runDoctorDiagnostics works end-to-end & RemotePolicyGuard blocks remote callers (L3)
    const core = createHostCore({ probeService: fakeProbe })
    const coreReport = await core.runDoctorDiagnostics()
    expect(coreReport.database.ok).toBe(true)
    expect(coreReport.storage.writable).toBe(true)

    const guard = new RemotePolicyGuard(core.paths)
    expect(
      guard.evaluateRpc('runDoctorDiagnostics', [], DEFAULT_REMOTE_GATEWAY, 'remote-desktop')
    ).toMatchObject({ allowed: false, level: 'L3', code: 'REMOTE_POLICY_DENIED' })
  })

  it('wires settings search catalog and desktop/mobile UI entrypoints for P9.5 features', () => {
    expect(searchSettingsCatalog('doctor').some((e) => e.sectionId === 'section-doctor')).toBe(true)
    expect(searchSettingsCatalog('防休眠').some((e) => e.sectionId === 'section-remote')).toBe(true)

    const mainIndexSrc = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8')
    expect(mainIndexSrc).toContain('subscribeGatewayStatusChanged')
    expect(mainIndexSrc).toContain('subscribeRemoteSecurityEvents')
    expect(mainIndexSrc).toContain('powerAwakeGuard')

    const gatewayUiSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/RemoteGatewaySettings.tsx'),
      'utf8'
    )
    expect(gatewayUiSrc).toContain('keepAwakeWhileRunning')
    expect(gatewayUiSrc).toContain('notifyOnNewDevice')

    const settingsModalSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/settings/WorkbenchSettingsTab.tsx'),
      'utf8'
    )
    expect(settingsModalSrc).toContain('data-settings-section="section-doctor"')
    expect(settingsModalSrc).toContain('runDoctorDiagnostics')

    const chatPaneSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    expect(chatPaneSrc).toContain('handleForceStopSession')
    expect(chatPaneSrc).toContain('onForceStop={handleForceStopSession}')

    const mobileChatSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/mobile/MobileChatTab.tsx'),
      'utf8'
    )
    expect(mobileChatSrc).toContain('forceStopSession')
    expect(mobileChatSrc).toContain('armedForceStop')
  })

  it('blocks concurrent sendPrompt and coalesces duplicate forceStopSession while closeSession is pending', async () => {
    let releaseClose: (() => void) | null = null
    let sendCount = 0
    const closeSessionSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseClose = resolve
        })
    )
    const adapter: IAgentAdapter = {
      engine: 'agy',
      ensureSession: vi.fn(async () => 'ext-race-1'),
      sendPrompt: vi.fn(async (params, cb) => {
        sendCount += 1
        if (sendCount === 1) {
          // Hang first turn until Force Stop kills it
          await new Promise<void>(() => {})
        }
        cb.onEvent(params.sessionId, { type: 'text.delta', delta: 'second turn ok' })
        cb.onEvent(params.sessionId, { type: 'turn.completed', turnId: 'turn-2', stopReason: 'end_turn' })
      }),
      setMode: vi.fn(async () => {}),
      abortTurn: vi.fn(async () => {}),
      closeSession: closeSessionSpy,
      respondApproval: vi.fn(async () => {}),
      compactSession: vi.fn(async () => ({ method: 'mock' })),
      disposeAll: vi.fn(async () => {})
    }

    const core = createHostCore({ adapters: { agy: adapter } })
    const project = core.createProject({ rootPath: makeTempDir('patchbay-p95-race-') })
    const session = core.createSession({ projectId: project.id, engine: 'agy', mode: 'auto' })

    // Start hanging turn 1 and wait until adapter.sendPrompt is actually entered
    const firstTurn = core.startPromptAsync({ sessionId: session.id, text: 'hang 1', mode: 'auto' })
    await vi.waitFor(() => {
      expect(sendCount).toBe(1)
    })

    // Trigger two concurrent forceStopSession calls while closeSession is pending
    const stop1 = core.forceStopSession(session.id)
    const stop2 = core.forceStopSession(session.id)
    await vi.waitFor(() => {
      expect(closeSessionSpy).toHaveBeenCalledTimes(1)
    })

    // A concurrent sendPrompt during closeSession MUST be rejected instead of racing with finally
    await expect(
      core.sendPrompt({ sessionId: session.id, text: 'too early', mode: 'auto' })
    ).rejects.toThrow(/强杀进程/)
    expect(sendCount).toBe(1)

    // Release closeSession; both forceStop promises resolve cleanly and status settles to idle
    releaseClose!()
    await Promise.all([stop1, stop2])
    await firstTurn.catch(() => {})
    expect(closeSessionSpy).toHaveBeenCalledTimes(1)
    expect(core.repo.getSession(session.id)?.status).toBe('idle')

    // After forceStop completes, sending a new prompt succeeds cleanly without being overwritten
    await core.sendPrompt({ sessionId: session.id, text: 'fresh turn 2', mode: 'auto' })
    expect(sendCount).toBe(2)
    expect(core.repo.getSession(session.id)?.status).toBe('completed-unread')
  })

  it('redacts Windows and Unix user directories containing spaces without eating trailing prose', () => {
    expect(
      sanitizeDoctorText('failed reading "C:\\Users\\Alice Smith\\AppData\\Roaming\\patchbay\\settings.json"')
    ).toBe('failed reading "C:\\Users\\<user>\\AppData\\Roaming\\patchbay\\settings.json"')

    expect(
      sanitizeDoctorText('path C:\\Users\\Bob Jones\\bin\\git.exe and /Users/Jane Doe/Library/Logs')
    ).toBe('path C:\\Users\\<user>\\bin\\git.exe and /Users/<user>/Library/Logs')

    expect(sanitizeDoctorText('home C:\\Users\\dev failed on /tmp/foo')).toBe(
      'home C:\\Users\\<user> failed on /tmp/foo'
    )
  })
})
