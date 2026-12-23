import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { computeSha256Hex } from '@core/files/QuickEditCodec'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type {
  GatewayClientFrame,
  GatewayServerFrame,
  PairExchangeResponse,
  RemoteDeviceKind,
  RemoteGatewayConfig
} from '@shared/gateway'
import {
  IPC_INVOKE_CHANNEL,
  type IpcInvokePayload,
  type IpcInvokeResponse
} from '@shared/ipc'
import type { WriteProjectFileInput, WriteProjectFileResult } from '@shared/types'
import type { IPatchbayTransport } from '@shared/transport'

interface TestWebSocketLike {
  readonly readyState: number
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onerror: ((ev: unknown) => void) | null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

const { WebSocketTransport } = await vi.importActual<{
  WebSocketTransport: new (options: {
    baseUrl: string
    token: string
    clientKind?: RemoteDeviceKind
    autoConnect?: boolean
    webSocketFactory?: (url: string) => TestWebSocketLike
  }) => IPatchbayTransport & { dispose(): void }
}>('@renderer/transport/WebSocketTransport')

const { ElectronIpcTransport } = await vi.importActual<{
  ElectronIpcTransport: new () => IPatchbayTransport
}>('@renderer/transport/ElectronIpcTransport')

const electronMockState = vi.hoisted(() => {
  const invokeHandlers = new Map<
    string,
    (evt: unknown, payload: IpcInvokePayload) => Promise<IpcInvokeResponse>
  >()
  const onListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const fromWebContentsMap = new Map<unknown, unknown>()
  return { invokeHandlers, onListeners, fromWebContentsMap }
})

vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (evt: unknown, payload: IpcInvokePayload) => Promise<IpcInvokeResponse>
    ) => {
      electronMockState.invokeHandlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      electronMockState.invokeHandlers.delete(channel)
    },
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const list = electronMockState.onListeners.get(channel) ?? []
      list.push(listener)
      electronMockState.onListeners.set(channel, list)
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      const list = electronMockState.onListeners.get(channel) ?? []
      electronMockState.onListeners.set(
        channel,
        list.filter((fn) => fn !== listener)
      )
    }
  },
  BrowserWindow: {
    fromWebContents: (wc: unknown) => electronMockState.fromWebContentsMap.get(wc) ?? null
  },
  shell: {
    openExternal: async () => {},
    openPath: async () => '',
    showItemInFolder: () => {}
  },
  clipboard: {},
  ClipboardItem: class {},
  dialog: {},
  nativeImage: {}
}))

import { registerIpcBridge } from '../src/main/ipc/registerIpc'
import type { BrowserWindow } from 'electron'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function httpRequest(
  port: number,
  route: string,
  options: { method?: string; body?: unknown } = {}
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
        headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' }
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode!, text }))
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body))
  })
}

async function openPairedWsClient(
  core: PatchbayCore,
  port: number,
  deviceKind: RemoteDeviceKind = 'remote-desktop'
) {
  const ticket = core.createPairingCode(
    deviceKind === 'remote-desktop' ? { allowedKind: 'remote-desktop' } : undefined
  )
  const exchanged = await httpRequest(port, '/api/pair/exchange', {
    body: { code: ticket.code, deviceName: 'P14.2 Remote Client', deviceKind }
  })
  expect(exchanged.status).toBe(200)
  const pair = JSON.parse(exchanged.text) as PairExchangeResponse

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
    frames.length ? Promise.resolve(frames.shift()!) : new Promise((resolve) => (wake = resolve))

  await once(ws, 'open')
  ws.send(
    JSON.stringify({
      type: 'auth.hello',
      token: pair.token,
      clientKind: deviceKind
    } satisfies GatewayClientFrame)
  )
  const authOk = await next()
  expect(authOk.type).toBe('auth.ok')

  let seq = 1
  const rpc = async (method: string, args: unknown[] = []) => {
    const id = `req-${seq++}`
    ws.send(JSON.stringify({ type: 'rpc.req', id, method, args } satisfies GatewayClientFrame))
    const reply = await next()
    expect(reply.type).toBe('rpc.res')
    return reply as {
      type: 'rpc.res'
      id: string
      ok: boolean
      data?: unknown
      code?: string
      error?: string
    }
  }

  return {
    rpc,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close()
        await once(ws, 'close').catch(() => {})
      }
    }
  }
}

class FakeWindow {
  readonly webContents: EventEmitter & {
    mainFrame: { send: ReturnType<typeof vi.fn> }
    isDestroyed: () => boolean
    send: ReturnType<typeof vi.fn>
  }
  constructor() {
    const wc = new EventEmitter() as EventEmitter & {
      mainFrame: { send: ReturnType<typeof vi.fn> }
      isDestroyed: () => boolean
      send: ReturnType<typeof vi.fn>
    }
    wc.mainFrame = { send: vi.fn() }
    wc.isDestroyed = () => false
    wc.send = vi.fn()
    this.webContents = wc
  }
  isDestroyed(): boolean {
    return false
  }
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  electronMockState.invokeHandlers.clear()
  electronMockState.onListeners.clear()
  electronMockState.fromWebContentsMap.clear()
  delete (globalThis as { window?: unknown }).window
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P14.2 RemotePolicyGuard & LocalGatewayServer — writeProjectFile hostOnly L3 denial', () => {
  it('unconditionally denies writeProjectFile at L3 across all device kinds and permissive remote policies', () => {
    const guard = new RemotePolicyGuard(createPatchbayPaths(makeTempDir('pb-p142-guard-')))
    const maxPermissiveCfg: RemoteGatewayConfig = {
      ...DEFAULT_SETTINGS.remoteGateway!,
      enabled: true,
      allowRemoteDiscard: true,
      allowRemoteTerminal: true,
      allowRemoteExternalIde: true,
      forceApprovalForRemote: false
    }

    const sampleInput: WriteProjectFileInput = {
      projectId: 'proj-1',
      worktreePath: null,
      relPath: 'src/index.ts',
      expectedSha256: 'a'.repeat(64),
      content: 'export const x = 1\n'
    }

    for (const deviceKind of ['mobile-pwa', 'mobile-android', 'remote-desktop'] as const) {
      const verdict = guard.evaluateRpc('writeProjectFile', [sampleInput], maxPermissiveCfg, deviceKind)
      expect(verdict, `writeProjectFile must be L3 denied for ${deviceKind}`).toEqual({
        allowed: false,
        level: 'L3',
        args: [],
        code: 'REMOTE_POLICY_DENIED'
      })
    }
  })

  it('rejects raw WebSocket rpc.req for writeProjectFile with REMOTE_POLICY_DENIED and audits L3 denial without touching disk', async () => {
    const sandbox = makeTempDir('pb-p142-gw-')
    const repoDir = path.join(sandbox, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
    const targetFile = path.join(repoDir, 'notes.txt')
    const initial = Buffer.from('untouched\n', 'utf8')
    fs.writeFileSync(targetFile, initial)

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    core.updateSettings({
      remoteGateway: {
        ...core.getSettings().remoteGateway!,
        allowRemoteDiscard: true,
        allowRemoteTerminal: true,
        allowRemoteExternalIde: true,
        forceApprovalForRemote: false
      }
    })
    const project = core.createProject({ name: 'GatewayQE', rootPath: repoDir })

    const status = await core.gateway.start({ port: 0 })
    const client = await openPairedWsClient(core, status.port!, 'remote-desktop')
    try {
      const res = await client.rpc('writeProjectFile', [
        {
          projectId: project.id,
          worktreePath: null,
          relPath: 'notes.txt',
          expectedSha256: computeSha256Hex(initial),
          content: 'remote-overwrite\n'
        } satisfies WriteProjectFileInput
      ])
      expect(res.ok).toBe(false)
      expect(res.code).toBe('REMOTE_POLICY_DENIED')
      expect(fs.readFileSync(targetFile, 'utf8')).toBe('untouched\n')

      const audits = core.listRemoteAuditLogs(20)
      expect(
        audits.some(
          (entry) =>
            entry.event === 'rpc' &&
            entry.method === 'writeProjectFile' &&
            entry.level === 'L3' &&
            entry.allowed === false &&
            entry.reason === 'REMOTE_POLICY_DENIED'
        )
      ).toBe(true)
    } finally {
      await client.close()
    }
  })

  it('WebSocketTransport.writeProjectFile immediately returns PERMISSION_DENIED without sending any WS frame', async () => {
    const sendSpy = vi.fn()
    const wsFactory = vi.fn((): TestWebSocketLike => ({
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: sendSpy,
      close: vi.fn()
    }))

    const transport = new WebSocketTransport({
      baseUrl: 'http://127.0.0.1:43123',
      token: 'pb_dev_test_token',
      clientKind: 'remote-desktop',
      autoConnect: false,
      webSocketFactory: wsFactory
    })

    const res = await transport.writeProjectFile!({
      projectId: 'proj-1',
      worktreePath: null,
      relPath: 'a.txt',
      expectedSha256: 'b'.repeat(64),
      content: 'hello\n'
    })
    expect(res).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })
    expect(wsFactory).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()
    transport.dispose()
  })
})

describe('P14.2 IPC Bridge, ElectronIpcTransport, Detached window guard & core invariants', () => {
  it('allows primary window writeProjectFile via registerIpcBridge and denies Detached secondary windows (G-P14-03)', async () => {
    const sandbox = makeTempDir('pb-p142-ipc-')
    const repoDir = path.join(sandbox, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
    const filePath = path.join(repoDir, 'hello.ts')
    const initial = Buffer.from('const greeting = "hi"\n', 'utf8')
    fs.writeFileSync(filePath, initial)

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    const project = core.createProject({ name: 'IpcQE', rootPath: repoDir })

    const primaryWin = new FakeWindow()
    const detachedWin = new FakeWindow()
    electronMockState.fromWebContentsMap.set(primaryWin.webContents, primaryWin)
    electronMockState.fromWebContentsMap.set(detachedWin.webContents, detachedWin)

    const disposeIpc = registerIpcBridge(core, {
      listAliveWindows: () => [primaryWin, detachedWin] as unknown as BrowserWindow[],
      getPrimaryWindow: () => primaryWin as unknown as BrowserWindow,
      findByWebContents: (wc) =>
        wc === (primaryWin.webContents as unknown)
          ? (primaryWin as unknown as BrowserWindow)
          : wc === (detachedWin.webContents as unknown)
            ? (detachedWin as unknown as BrowserWindow)
            : null
    })

    try {
      const handler = electronMockState.invokeHandlers.get(IPC_INVOKE_CHANNEL)
      expect(handler).toBeDefined()

      const input: WriteProjectFileInput = {
        projectId: project.id,
        worktreePath: null,
        relPath: 'hello.ts',
        expectedSha256: computeSha256Hex(initial),
        content: 'const greeting = "hello patchbay"\n'
      }

      // Detached secondary window MUST be denied at IPC boundary without mutating disk
      const detachedReply = await handler!(
        { sender: detachedWin.webContents, senderFrame: detachedWin.webContents.mainFrame },
        { method: 'writeProjectFile', args: [input] }
      )
      expect(detachedReply.ok).toBe(true)
      expect(detachedReply.data).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })
      expect(fs.readFileSync(filePath, 'utf8')).toBe('const greeting = "hi"\n')

      // Primary window succeeds end-to-end
      const primaryReply = await handler!(
        { sender: primaryWin.webContents, senderFrame: primaryWin.webContents.mainFrame },
        { method: 'writeProjectFile', args: [input] }
      )
      expect(primaryReply.ok).toBe(true)
      const writeRes = primaryReply.data as WriteProjectFileResult
      expect(writeRes.ok).toBe(true)
      if (!writeRes.ok) throw new Error('expected primary write ok')
      expect(writeRes.changed).toBe(true)
      expect(writeRes.file.content).toBe('const greeting = "hello patchbay"\n')
      expect(fs.readFileSync(filePath, 'utf8')).toBe('const greeting = "hello patchbay"\n')
    } finally {
      disposeIpc()
    }
  })

  it('wires ElectronIpcTransport.writeProjectFile directly to window.patchbayApi.invoke', async () => {
    const fakeResult: WriteProjectFileResult = {
      ok: false,
      code: 'CONFLICT',
      message: 'conflict'
    }
    const invokeSpy = vi.fn(async () => fakeResult)
    ;(globalThis as { window?: unknown }).window = {
      patchbayApi: {
        invoke: invokeSpy,
        onSessionEvent: vi.fn(() => () => {}),
        onTerminalEvent: vi.fn(() => () => {}),
        onDesktopEvent: vi.fn(() => () => {})
      }
    }

    const transport = new ElectronIpcTransport()
    const input: WriteProjectFileInput = {
      projectId: 'proj-x',
      worktreePath: null,
      relPath: 'README.md',
      expectedSha256: 'c'.repeat(64),
      content: '# updated\n'
    }
    const res = await transport.writeProjectFile!(input)
    expect(invokeSpy).toHaveBeenCalledWith('writeProjectFile', input)
    expect(res).toEqual(fakeResult)
  })

  it('preserves Invariant #10 (zero electron imports in QuickEditService), hygiene, and PatchbayCore line ceiling', () => {
    const qeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/core/files/QuickEditService.ts'), 'utf8')
    expect(qeSrc).not.toMatch(/from\s+['"]electron|require\(\s*['"]electron/)
    expect(qeSrc).not.toMatch(/:\s*any\b|\bas\s+any\b/)
    expect(qeSrc).not.toMatch(/\bconsole\.log\s*\(/)
    expect(qeSrc).not.toMatch(/\b(?:TODO|FIXME)\b/)

    const coreLines = fs
      .readFileSync(path.join(REPO_ROOT, 'src/core/services/PatchbayCore.ts'), 'utf8')
      .split(/\r?\n/).length
    expect(coreLines).toBeLessThanOrEqual(1790)
  })
})
