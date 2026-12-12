import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  IPC_INVOKE_CHANNEL,
  IPC_WINDOW_ACTIVE_SESSION_CHANNEL,
  type IpcInvokePayload,
  type IpcInvokeResponse
} from '@shared/ipc'

const electronMockState = vi.hoisted(() => {
  const invokeHandlers = new Map<
    string,
    (evt: unknown, payload: IpcInvokePayload) => Promise<IpcInvokeResponse>
  >()
  const onListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const fromWebContentsMap = new Map<unknown, unknown>()
  const openExternalCalls: string[] = []

  return {
    invokeHandlers,
    onListeners,
    fromWebContentsMap,
    openExternalCalls
  }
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
    openExternal: async (url: string) => {
      electronMockState.openExternalCalls.push(url)
    }
  },
  clipboard: {},
  ClipboardItem: class {},
  dialog: {},
  nativeImage: {}
}))

import {
  applyProductionCspHeaders,
  installMainProcessErrorGuards,
  installProductionRendererCsp,
  isBlockedLocalOpenExecutable,
  isSafeWindowOpenUrl,
  normalizeSafeExternalHttpUrl,
  PRODUCTION_RENDERER_CSP,
  resolveLocalOpenTargetDecision,
  sanitizeFatalMainError,
  type HeadersReceivedDetailsLike
} from '../src/main/security/mainSecurityHelpers'
import { registerIpcBridge, type RemoteSocketLike } from '../src/main/ipc/registerIpc'
import type { PatchbayCore } from '@core/services/PatchbayCore'

class FakeRemoteWebSocket extends EventEmitter implements RemoteSocketLike {
  readyState = 1
  readonly sent: string[] = []
  closedCount = 0
  terminatedCount = 0

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closedCount += 1
    this.readyState = 3
  }

  terminate(): void {
    this.terminatedCount += 1
    this.readyState = 3
  }
}

class FakeWebContents extends EventEmitter {
  destroyed = false
  sentEvents: Array<{ channel: string; payload: unknown }> = []
  throwOnSend = false
  mainFrame: {
    send: (channel: string, payload: unknown) => void
  }

  constructor() {
    super()
    this.mainFrame = {
      send: (channel: string, payload: unknown) => {
        if (this.destroyed || this.throwOnSend) {
          throw new Error('Object has been destroyed')
        }
        this.sentEvents.push({ channel, payload })
      }
    }
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    if (this.destroyed || this.throwOnSend) {
      throw new Error('Object has been destroyed')
    }
    this.sentEvents.push({ channel, payload })
  }
}

function createFakeWindow(id: number) {
  const webContents = new FakeWebContents()
  let destroyed = false
  const win = {
    id,
    webContents,
    isDestroyed: () => destroyed,
    markDestroyed: () => {
      destroyed = true
    }
  }
  electronMockState.fromWebContentsMap.set(webContents, win)
  return win
}

function createMinimalCoreStub(): PatchbayCore {
  return {
    subscribeSessionEvents: () => () => {},
    subscribeTerminalEvents: () => () => {},
    subscribeSettingsChanged: () => () => {}
  } as unknown as PatchbayCore
}

afterEach(() => {
  electronMockState.invokeHandlers.clear()
  electronMockState.onListeners.clear()
  electronMockState.fromWebContentsMap.clear()
  electronMockState.openExternalCalls.length = 0
})

describe('R1.F1 Main Security Helpers (RV-001, RV-004, RV-006)', () => {
  it('installs strict production CSP headers and skips dev mode to preserve Vite HMR (RV-001)', () => {
    let registeredListener:
      | ((
          details: HeadersReceivedDetailsLike,
          callback: (res: { responseHeaders?: Record<string, string[]> }) => void
        ) => void)
      | null = null

    const fakeSession = {
      webRequest: {
        onHeadersReceived(
          listener:
            | ((
                details: HeadersReceivedDetailsLike,
                callback: (res: { responseHeaders?: Record<string, string[]> }) => void
              ) => void)
            | null
        ) {
          registeredListener = listener
        }
      }
    }

    expect(installProductionRendererCsp(fakeSession, true)).toBe(false)
    expect(registeredListener).toBeNull()

    expect(installProductionRendererCsp(fakeSession, false)).toBe(true)
    expect(registeredListener).toBeTypeOf('function')

    let receivedHeaders: Record<string, string[]> | undefined
    registeredListener!(
      {
        url: 'file:///app/out/renderer/index.html',
        responseHeaders: {
          'content-security-policy': ["default-src * 'unsafe-eval'"],
          'X-Other': ['1']
        }
      },
      (res) => {
        receivedHeaders = res.responseHeaders
      }
    )

    expect(receivedHeaders?.['X-Other']).toEqual(['1'])
    expect(receivedHeaders?.['content-security-policy']).toBeUndefined()
    const csp = receivedHeaders?.['Content-Security-Policy']?.[0] ?? ''
    expect(csp).toBe(PRODUCTION_RENDERER_CSP)
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).not.toContain('unsafe-eval')
    expect(csp).toContain('data:')
    expect(csp).toContain('blob:')
    expect(csp).toContain('wss:')

    // Direct helper also works when responseHeaders is undefined
    const fresh = applyProductionCspHeaders(undefined)
    expect(fresh['Content-Security-Policy']).toEqual([PRODUCTION_RENDERER_CSP])
  })

  it('guards startup failures, uncaughtException, and unhandledRejection with credential redaction (RV-004)', () => {
    const fakeProcess = new EventEmitter()
    const cleanupSync = vi.fn()
    const exitProcess = vi.fn()
    const showErrorBox = vi.fn()
    const logs: string[] = []

    const guard = installMainProcessErrorGuards({
      processTarget: fakeProcess,
      cleanupSync,
      exitProcess,
      showErrorBox,
      logError: (msg) => logs.push(msg)
    })

    // unhandledRejection logs sanitized message without crashing the process
    fakeProcess.emit(
      'unhandledRejection',
      new Error('Gateway failed with Bearer secretToken12345 and api_key="supersecret"')
    )
    expect(exitProcess).not.toHaveBeenCalled()
    expect(cleanupSync).not.toHaveBeenCalled()
    expect(logs[0]).toContain('[REDACTED]')
    expect(logs[0]).not.toContain('secretToken12345')
    expect(logs[0]).not.toContain('supersecret')

    // Startup failure shows sanitized error dialog, runs sync cleanup, and exits(1) idempotently
    guard.handleStartupFailure(new Error('SQLITE_CANTOPEN password=my-pass-123'))
    expect(showErrorBox).toHaveBeenCalledTimes(1)
    expect(showErrorBox.mock.calls[0][1]).toContain('[REDACTED]')
    expect(showErrorBox.mock.calls[0][1]).not.toContain('my-pass-123')
    expect(cleanupSync).toHaveBeenCalledTimes(1)
    expect(exitProcess).toHaveBeenCalledWith(1)

    // Re-entrant uncaughtException after fatal teardown is ignored (idempotent)
    fakeProcess.emit('uncaughtException', new Error('secondary fault'))
    expect(cleanupSync).toHaveBeenCalledTimes(1)
    expect(exitProcess).toHaveBeenCalledTimes(1)
    guard.dispose()

    // Separate guard tests uncaughtException path directly
    const fakeProcess2 = new EventEmitter()
    const cleanup2 = vi.fn()
    const exit2 = vi.fn()
    const guard2 = installMainProcessErrorGuards({
      processTarget: fakeProcess2,
      cleanupSync: cleanup2,
      exitProcess: exit2,
      logError: () => {}
    })
    fakeProcess2.emit('uncaughtException', new Error('fatal main fault'))
    expect(cleanup2).toHaveBeenCalledTimes(1)
    expect(exit2).toHaveBeenCalledWith(1)
    guard2.dispose()

    expect(sanitizeFatalMainError('{"access_token":"abc123456789"}')).not.toContain('abc123456789')
  })

  it('validates external URLs and window.open URLs strictly with URL parsing and control-char filtering (RV-006)', () => {
    expect(normalizeSafeExternalHttpUrl('https://example.com/docs?a=1')).toBe(
      'https://example.com/docs?a=1'
    )
    expect(normalizeSafeExternalHttpUrl('  http://127.0.0.1:8080/ok  ')).toBe(
      'http://127.0.0.1:8080/ok'
    )
    expect(normalizeSafeExternalHttpUrl('https://example.com/\r\ninjected')).toBeNull()
    expect(normalizeSafeExternalHttpUrl('https://example.com/\0null')).toBeNull()
    expect(normalizeSafeExternalHttpUrl('https://')).toBeNull()
    expect(normalizeSafeExternalHttpUrl('javascript:alert(1)')).toBeNull()
    expect(normalizeSafeExternalHttpUrl('file:///C:/Windows/win.ini')).toBeNull()
    expect(normalizeSafeExternalHttpUrl('mailto:test@example.com')).toBeNull()

    expect(isSafeWindowOpenUrl('https://example.com/page')).toBe('https://example.com/page')
    expect(isSafeWindowOpenUrl('mailto:dev@example.com?subject=hi')).toBe(
      'mailto:dev@example.com?subject=hi'
    )
    expect(isSafeWindowOpenUrl('mailto:')).toBeNull()
    expect(isSafeWindowOpenUrl('mailto:dev@example.com\r\nbcc:evil@example.com')).toBeNull()
    expect(isSafeWindowOpenUrl('http://')).toBeNull()
    expect(isSafeWindowOpenUrl('javascript:alert(1)')).toBeNull()
  })
})

describe('R1.F1 registerIpcBridge hardening (RV-005, RV-006, RV-007)', () => {
  it('enforces remoteSocket owner isolation, destroyed-webContents safety, stale close protection, and max sockets (RV-005)', async () => {
    const win1 = createFakeWindow(1)
    const win2 = createFakeWindow(2)
    const createdSockets: FakeRemoteWebSocket[] = []

    const dispose = registerIpcBridge(
      createMinimalCoreStub(),
      {
        listAliveWindows: () =>
          [win1, win2].filter((w) => !w.isDestroyed() && !w.webContents.isDestroyed()) as unknown as Electron.BrowserWindow[],
        getPrimaryWindow: () => win1 as unknown as Electron.BrowserWindow,
        findByWebContents: (wc) =>
          ((wc as unknown) === win1.webContents
            ? win1
            : (wc as unknown) === win2.webContents
              ? win2
              : null) as unknown as Electron.BrowserWindow | null
      },
      {
        maxRemoteSockets: 2,
        createWebSocket: () => {
          const sock = new FakeRemoteWebSocket()
          createdSockets.push(sock)
          return sock
        }
      }
    )

    const handler = electronMockState.invokeHandlers.get(IPC_INVOKE_CHANNEL)!
    const evt1 = { sender: win1.webContents, senderFrame: win1.webContents.mainFrame }
    const evt2 = { sender: win2.webContents, senderFrame: win2.webContents.mainFrame }

    // 1. Open socket on win1
    const openRes = await handler(evt1, {
      method: 'remoteSocketOpen',
      args: ['sock-1', 'ws://127.0.0.1:39281/ws']
    })
    expect(openRes.ok).toBe(true)
    const firstSocket = createdSockets[0]
    expect(firstSocket).toBeDefined()

    // 2. Cross-window ownership check blocks win2 from sending or closing win1's socket
    const crossSend = await handler(evt2, {
      method: 'remoteSocketSend',
      args: ['sock-1', 'hijack']
    })
    expect(crossSend.ok).toBe(false)
    expect(crossSend.error).toContain('无权')

    const crossClose = await handler(evt2, {
      method: 'remoteSocketClose',
      args: ['sock-1']
    })
    expect(crossClose.ok).toBe(false)
    expect(firstSocket.closedCount).toBe(0)

    // 3. Navigation cleans up socket-1 and detaches listeners; opening new sock-1 is NOT deleted by stale close from old socket
    win1.webContents.emit('did-start-navigation', {}, 'https://reload', false, true)
    expect(firstSocket.terminatedCount).toBe(1)

    const reopenRes = await handler(evt1, {
      method: 'remoteSocketOpen',
      args: ['sock-1', 'ws://127.0.0.1:39281/ws']
    })
    expect(reopenRes.ok).toBe(true)
    const secondSocket = createdSockets[1]

    // Delayed close from firstSocket must NOT remove secondSocket from the map
    firstSocket.emit('close', 1006, Buffer.from('stale'))
    const sendAfterStaleClose = await handler(evt1, {
      method: 'remoteSocketSend',
      args: ['sock-1', 'hello-live']
    })
    expect(sendAfterStaleClose.ok).toBe(true)
    expect(secondSocket.sent).toEqual(['hello-live'])

    // 4. Max concurrent socket limit is enforced
    const openSecondRes = await handler(evt1, {
      method: 'remoteSocketOpen',
      args: ['sock-2', 'ws://127.0.0.1:39281/ws']
    })
    expect(openSecondRes.ok).toBe(true)
    const openThirdRes = await handler(evt1, {
      method: 'remoteSocketOpen',
      args: ['sock-3', 'ws://127.0.0.1:39281/ws']
    })
    expect(openThirdRes.ok).toBe(false)
    expect(openThirdRes.error).toContain('上限')

    // 5. Destroyed webContents during socket message/error/close never throws uncaught errors
    win1.webContents.destroyed = true
    expect(() => {
      secondSocket.emit('message', Buffer.from('late-data'))
      secondSocket.emit('error', new Error('late-err'))
      secondSocket.emit('close', 1000, Buffer.from('bye'))
    }).not.toThrow()

    dispose()
    expect(electronMockState.onListeners.get(IPC_WINDOW_ACTIVE_SESSION_CHANNEL)).toEqual([])
  })

  it('validates openExternalUrl strictly via isSafeExternalUrl before invoking openExternal (RV-006)', async () => {
    const win1 = createFakeWindow(1)
    const opened: string[] = []
    const dispose = registerIpcBridge(createMinimalCoreStub(), () => win1 as unknown as Electron.BrowserWindow, {
      openExternal: async (url) => {
        opened.push(url)
      }
    })
    const handler = electronMockState.invokeHandlers.get(IPC_INVOKE_CHANNEL)!
    const evt1 = { sender: win1.webContents, senderFrame: win1.webContents.mainFrame }

    await handler(evt1, { method: 'openExternalUrl', args: ['https://example.com/safe'] })
    await handler(evt1, { method: 'openExternalUrl', args: ['https://example.com/bad\r\nheader'] })
    await handler(evt1, { method: 'openExternalUrl', args: ['https://example.com/\0null'] })
    await handler(evt1, { method: 'openExternalUrl', args: ['http://'] })
    await handler(evt1, { method: 'openExternalUrl', args: ['file:///C:/Windows/win.ini'] })

    expect(opened).toEqual(['https://example.com/safe'])
    dispose()
  })

  it('adds fetch timeout and preserves non-2xx JSON error bodies in remoteHostPair (RV-007)', async () => {
    const win1 = createFakeWindow(1)
    const receivedSignals: Array<AbortSignal | null | undefined> = []

    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      receivedSignals.push(init?.signal)
      const bodyObj = JSON.parse(String(init?.body ?? '{}')) as { code: string }
      if (bodyObj.code === 'EXPIRED') {
        return new Response(JSON.stringify({ error: '配对码已过期，请重新生成' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (bodyObj.code === 'NON_JSON') {
        return new Response('Bad Gateway', { status: 502 })
      }
      if (bodyObj.code === 'HANG') {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted due to timeout')
            err.name = 'TimeoutError'
            reject(err)
          })
        })
      }
      return new Response(JSON.stringify({ token: 'ok-token', deviceId: 'dev-1' }), { status: 200 })
    })

    const dispose = registerIpcBridge(createMinimalCoreStub(), () => win1 as unknown as Electron.BrowserWindow, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      pairTimeoutMs: 50
    })
    const handler = electronMockState.invokeHandlers.get(IPC_INVOKE_CHANNEL)!
    const evt1 = { sender: win1.webContents, senderFrame: win1.webContents.mainFrame }

    // 1. Non-2xx JSON body is preserved instead of replaced by null
    const expiredRes = await handler(evt1, {
      method: 'remoteHostPair',
      args: ['http://127.0.0.1:39281', 'EXPIRED', '副机A']
    })
    expect(expiredRes).toEqual({
      ok: true,
      data: { status: 401, body: { error: '配对码已过期，请重新生成' } }
    })
    expect(receivedSignals[0]).toBeInstanceOf(AbortSignal)

    // 2. Non-JSON error body gracefully falls back to null
    const badGwRes = await handler(evt1, {
      method: 'remoteHostPair',
      args: ['http://127.0.0.1:39281', 'NON_JSON', '副机A']
    })
    expect(badGwRes).toEqual({
      ok: true,
      data: { status: 502, body: null }
    })

    // 3. Hung host aborts cleanly via timeout signal
    const timeoutRes = await handler(evt1, {
      method: 'remoteHostPair',
      args: ['http://127.0.0.1:39281', 'HANG', '副机A']
    })
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.error).toContain('超时')

    dispose()
  })

  it('rejects unauthorized IPC senders, subframes, and non-allowlisted methods at runtime (RV-090)', async () => {
    const win1 = createFakeWindow(1)
    const rogueWebContents = new FakeWebContents()
    const getWorkspace = vi.fn(() => ({ projects: [] }))
    const disposeCore = vi.fn()
    const setWindowActiveSession = vi.fn(() => true)

    const coreStub = {
      ...createMinimalCoreStub(),
      getWorkspace,
      dispose: disposeCore
    } as unknown as PatchbayCore

    const dispose = registerIpcBridge(
      coreStub,
      {
        listAliveWindows: () => [win1] as unknown as Electron.BrowserWindow[],
        getPrimaryWindow: () => win1 as unknown as Electron.BrowserWindow,
        findByWebContents: (wc) =>
          ((wc as unknown) === win1.webContents ? win1 : null) as unknown as Electron.BrowserWindow | null,
        setWindowActiveSession
      }
    )

    const handler = electronMockState.invokeHandlers.get(IPC_INVOKE_CHANNEL)!
    const validEvt = { sender: win1.webContents, senderFrame: win1.webContents.mainFrame }
    const subframeEvt = { sender: win1.webContents, senderFrame: { send: vi.fn() } }
    const rogueEvt = { sender: rogueWebContents, senderFrame: rogueWebContents.mainFrame }

    // 1. Rogue sender & non-mainFrame calls are rejected without touching core
    const rogueRes = await handler(rogueEvt, { method: 'getWorkspace', args: [] })
    expect(rogueRes.ok).toBe(false)
    expect(rogueRes.error).toMatch(/Unauthorized/i)

    const subRes = await handler(subframeEvt, { method: 'getWorkspace', args: [] })
    expect(subRes.ok).toBe(false)
    expect(subRes.error).toMatch(/Unauthorized/i)
    expect(getWorkspace).not.toHaveBeenCalled()

    // 2. Non-allowlisted / prototype methods are rejected even from valid mainFrame
    for (const badMethod of ['dispose', 'constructor', '__proto__', 'forceCleanupSync']) {
      const res = await handler(validEvt, { method: badMethod, args: [] })
      expect(res.ok, badMethod).toBe(false)
    }
    expect(disposeCore).not.toHaveBeenCalled()

    // 3. Valid allowlisted method from mainFrame succeeds
    const okRes = await handler(validEvt, { method: 'getWorkspace', args: [] })
    expect(okRes).toEqual({ ok: true, data: { projects: [] } })
    expect(getWorkspace).toHaveBeenCalledTimes(1)

    // 4. IPC_WINDOW_ACTIVE_SESSION_CHANNEL ignores rogue senders and accepts valid mainFrame
    const activeListeners = electronMockState.onListeners.get(IPC_WINDOW_ACTIVE_SESSION_CHANNEL) ?? []
    expect(activeListeners.length).toBeGreaterThan(0)
    for (const fn of activeListeners) {
      fn(rogueEvt, 'sess-rogue')
      fn(subframeEvt, 'sess-sub')
      fn(validEvt, 'sess-valid')
    }
    expect(setWindowActiveSession).toHaveBeenCalledTimes(1)
    expect(setWindowActiveSession).toHaveBeenCalledWith(win1, 'sess-valid')

    // 5. Non-array args are rejected upfront before method branching, and direct restore filePath is blocked via IPC
    const badArgsRes = await handler(validEvt, {
      method: 'openExternalUrl',
      args: 'https://example.com' as unknown as unknown[]
    })
    expect(badArgsRes.ok).toBe(false)
    expect(badArgsRes.error).toContain('Invalid arguments')

    const restoreByPathRes = await handler(validEvt, {
      method: 'restoreBackupArchive',
      args: [{ filePath: 'C:\\evil\\backup.patchbay-backup.json.gz' }]
    })
    expect(restoreByPathRes.ok).toBe(false)
    expect(restoreByPathRes.error).toContain('禁止')

    dispose()
  })

  it('blocks UNC paths and expanded dangerous extensions in resolveLocalOpenTargetDecision (S1-3)', async () => {
    const uncDecision = await resolveLocalOpenTargetDecision('\\\\attacker-smb\\share\\secret.txt')
    expect(uncDecision.ok).toBe(false)
    if (!uncDecision.ok) {
      expect(uncDecision.error).toContain('UNC')
    }
    expect(isBlockedLocalOpenExecutable('C:\\tmp\\payload.py')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\tmp\\disk.iso')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\tmp\\clickonce.application')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\tmp\\notes.md')).toBe(false)
  })
})
