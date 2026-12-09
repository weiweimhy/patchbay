import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope, TerminalEvent } from '@shared/events'
import type { GatewayClientFrame, GatewayServerFrame, WsConnectionState } from '@shared/gateway'
import type { DesktopHostEvent } from '@shared/ipc'
import type { IPatchbayTransport } from '@shared/transport'
import type {
  ComposerCatalogResult,
  FileDiffView,
  GlobalPlugin,
  GlobalPluginState,
  TerminalTabInfo
} from '@shared/types'
import {
  REMOTE_HOST_PROFILES_STORAGE_KEY,
  saveRemoteHostProfiles
} from '@renderer/utils/remoteHostHelpers'
import {
  createRemoteHostStore,
  type ManagedRemoteWsClient,
  type RemoteHostStoreDeps
} from '@renderer/utils/remoteHostStoreFactory'
import { createPluginDockStore, type PluginDockTransport } from '@renderer/utils/pluginDockStoreFactory'
import { resolveWorkbenchSubTabAction } from '@renderer/utils/workbenchShortcuts'
import { copyImageToClipboard } from '@renderer/utils/clipboard'
import { useGlobalSearchStore } from '@renderer/utils/globalSearchStore'
import type { DialogStoreState } from '@renderer/utils/uiPrimitiveStores'

// Renderer DOM/Store/Transport entry points belong to tsconfig.web.json; load via vi.importActual
// to match tests/ws-transport-and-sync.test.ts and tests/remote-host-connect.test.ts.
interface WebSocketMessageLike {
  data: unknown
}
interface WebSocketCloseLike {
  code?: number
  reason?: string
}
interface WebSocketLike {
  readonly readyState: number
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: WebSocketMessageLike) => void) | null
  onerror: ((ev: unknown) => void) | null
  onclose: ((ev: WebSocketCloseLike) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}
interface WsClientLike extends IPatchbayTransport {
  connect(): Promise<WsConnectionState>
  disconnect(): void
  dispose(): void
  trackSession(sessionId: string, initialSeq?: number): void
  getLastSeq(sessionId: string): number
  getConnectionState(): WsConnectionState
  subscribeConnectionState(listener: (state: WsConnectionState) => void): () => void
  subscribeSnapshotSync(listener: (payload: { latestSeq: number }) => void): () => void
}
type EventTargetLike = {
  addEventListener: (type: string, listener: (ev: unknown) => void) => void
  removeEventListener: (type: string, listener: (ev: unknown) => void) => void
}

const React = await vi.importActual<{
  createElement(type: string, props: null, children: string): unknown
}>('react')
const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

interface RootErrorBoundaryInstance {
  state: { error: Error | null }
  render(): unknown
  componentDidCatch(error: Error, info: { componentStack: string }): void
  setState(next: { error: Error | null }): void
  handleReset: () => void
  handleReload: () => void
}

const { RootErrorBoundary, installGlobalErrorGuards } = await vi.importActual<{
  RootErrorBoundary: (new (props: {
    children: unknown
    onError?: (error: Error, componentStack: string) => void
    onReload?: () => void
  }) => RootErrorBoundaryInstance) & {
    getDerivedStateFromError(error: unknown): { error: Error | null }
  }
  installGlobalErrorGuards(options?: {
    target?: EventTargetLike | null
    throttleMs?: number
    onNotify?: (summary: string, kind: 'error' | 'unhandledrejection') => void
  }): () => void
}>('@renderer/components/RootErrorBoundary')

const { WebSocketTransport } = await vi.importActual<{
  WebSocketTransport: new (options: {
    baseUrl: string
    token: string
    autoConnect?: boolean
    rpcTimeoutMs?: number
    heartbeatIntervalMs?: number
    heartbeatTimeoutMs?: number
    maxMissedPongs?: number
    reconnectBaseDelayMs?: number
    reconnectJitterRatio?: number
    maxTrackedSessions?: number
    webSocketFactory?: (url: string) => WebSocketLike
  }) => WsClientLike
}>('@renderer/transport/WebSocketTransport')

const { createTransportProxy, setActiveTransport, subscribeTransportChange } = await vi.importActual<{
  createTransportProxy(): IPatchbayTransport
  setActiveTransport(next: IPatchbayTransport, mode: 'local-ipc' | 'remote-ws'): void
  subscribeTransportChange(listener: (info: { transport: IPatchbayTransport; mode: string }) => void): () => void
}>('@renderer/transport/transportRegistry')

const { createDesktopGatewaySocket, pairDesktopGateway } = await vi.importActual<{
  createDesktopGatewaySocket(url: string): WebSocketLike
  pairDesktopGateway(baseUrl: string, code: string, deviceName: string): Promise<Response>
}>('@renderer/transport/ElectronIpcTransport')

interface WorkbenchStoreStateLike {
  byProject: Record<
    string,
    {
      activeTabId: string
      vcsStatus: Array<{ relPath: string }>
      terminals: TerminalTabInfo[]
    }
  >
  reset(): void
  loadDirectory(projectId: string, relDir?: string): Promise<void>
  refreshVcs(projectId: string): Promise<void>
  refreshVcsStatusSilently(projectId: string): Promise<void>
  loadFileHistoryAndBlame(projectId: string, relPath: string): Promise<void>
  openFilePreview(projectId: string, relPath: string): Promise<void>
  openDiffTab(
    projectId: string,
    relPath: string,
    opts: { source: 'vcs' | 'session'; sessionId?: string | null }
  ): Promise<void>
  refreshTerminals(projectId: string): Promise<void>
  closeTerminal(projectId: string, terminalId: string): Promise<void>
}
const { createWorkbenchStore } = await vi.importActual<{
  createWorkbenchStore(
    deps: Record<string, unknown>,
    options?: { storage?: { getItem(k: string): string | null; setItem(k: string, v: string): void } | null; persistThrottleMs?: number }
  ): { getState(): WorkbenchStoreStateLike }
}>('@renderer/stores/workbenchStore')

const { useDialogStore } = await vi.importActual<{
  useDialogStore: { getState(): DialogStoreState }
}>('@renderer/stores/dialogStore')

const {
  clearComposerCatalogCache,
  getComposerCatalogCacheKeys,
  MAX_COMPOSER_CATALOG_CACHE_ENTRIES
} = await vi.importActual<{
  clearComposerCatalogCache(): void
  getComposerCatalogCacheKeys(): string[]
  MAX_COMPOSER_CATALOG_CACHE_ENTRIES: number
}>('@renderer/hooks/useComposerCatalog')

const { resetAllWorkspaceStores } = await vi.importActual<{
  resetAllWorkspaceStores(): void
}>('@renderer/stores/remoteHostStore')

const disposables: Array<() => void> = []

afterEach(() => {
  while (disposables.length > 0) {
    try {
      disposables.pop()!()
    } catch {
      // Ignore cleanup errors
    }
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
  clearComposerCatalogCache()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

function makeFakeSocket(opts?: {
  halfOpenOnClose?: boolean
  throwOnSend?: (frame: GatewayClientFrame) => boolean
}): {
  socket: WebSocketLike
  sent: GatewayClientFrame[]
  open: () => void
  receive: (frame: GatewayServerFrame) => void
  closeFromServer: (code?: number, reason?: string) => void
  closeCalls: Array<{ code?: number; reason?: string }>
} {
  let readyState = 0
  const sent: GatewayClientFrame[] = []
  const closeCalls: Array<{ code?: number; reason?: string }> = []
  const socket: WebSocketLike = {
    get readyState() {
      return readyState
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      const parsed = JSON.parse(data) as GatewayClientFrame
      if (opts?.throwOnSend?.(parsed)) {
        throw new Error('simulated send failure')
      }
      sent.push(parsed)
    },
    close(code?: number, reason?: string) {
      closeCalls.push({ code, reason })
      if (opts?.halfOpenOnClose) {
        // Simulate half-open TCP socket stuck in CLOSING (2) that never fires onclose
        readyState = 2
        return
      }
      readyState = 3
      const cb = socket.onclose
      cb?.({ code: code ?? 1000, reason: reason ?? '' } as WebSocketCloseLike)
    }
  }
  return {
    socket,
    sent,
    closeCalls,
    open() {
      readyState = 1
      socket.onopen?.({})
    },
    receive(frame: GatewayServerFrame) {
      socket.onmessage?.({ data: JSON.stringify(frame) } as WebSocketMessageLike)
    },
    closeFromServer(code = 1006, reason = '') {
      readyState = 3
      socket.onclose?.({ code, reason })
    }
  }
}

function makeAuthOk(hostEpochId = 'epoch-1'): GatewayServerFrame {
  return {
    type: 'auth.ok',
    protocolVersion: 1,
    deviceId: 'dev-1',
    deviceName: 'Desktop',
    hostEpochId,
    policy: {
      deviceKind: 'remote-desktop',
      forceApprovalForRemote: true,
      allowRemoteDiscard: false,
      allowRemoteTerminal: true,
      allowRemoteExternalIde: false
    }
  }
}

function makeEnvelope(sessionId: string, seq: number, text: string): EventEnvelope {
  return {
    sessionId,
    seq,
    timestamp: 1_700_000_000_000 + seq,
    event: { type: 'text.delta', text }
  }
}

describe('R1.F2 Renderer Shell / Transport / Stores / Shortcuts Regression Suite', () => {
  describe('RV-048: WorkspaceRuntimeView Hooks ordering & RootErrorBoundary + global error guards', () => {
    it('places all React Hooks in WorkspaceRuntimeView strictly before any top-level conditional return', () => {
      const appPath = path.resolve('src/renderer/App.tsx')
      const source = fs.readFileSync(appPath, 'utf8')
      const sf = ts.createSourceFile(appPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

      let runtimeBody: ts.Block | null = null
      const visit = (node: ts.Node) => {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === 'WorkspaceRuntimeView' &&
          node.initializer &&
          ts.isArrowFunction(node.initializer) &&
          ts.isBlock(node.initializer.body)
        ) {
          runtimeBody = node.initializer.body
          return
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      expect(runtimeBody).not.toBeNull()

      const containsReturn = (node: ts.Node): boolean => {
        if (ts.isFunctionLike(node)) return false
        if (ts.isReturnStatement(node)) return true
        let found = false
        ts.forEachChild(node, (child) => {
          if (!found && containsReturn(child)) found = true
        })
        return found
      }

      const containsHookCall = (node: ts.Node): string | null => {
        if (ts.isFunctionLike(node)) return null
        if (ts.isCallExpression(node)) {
          const expr = node.expression
          const name = ts.isIdentifier(expr)
            ? expr.text
            : ts.isPropertyAccessExpression(expr)
              ? expr.name.text
              : null
          if (name && /^use[A-Z]/.test(name)) return name
        }
        let found: string | null = null
        ts.forEachChild(node, (child) => {
          if (!found) found = containsHookCall(child)
        })
        return found
      }

      let sawEarlyReturn = false
      const violations: string[] = []
      const bodyStatements = (runtimeBody as unknown as ts.Block).statements
      for (const stmt of bodyStatements) {
        if (sawEarlyReturn) {
          const hook = containsHookCall(stmt)
          if (hook) violations.push(hook)
        }
        if (ts.isIfStatement(stmt) && containsReturn(stmt)) {
          sawEarlyReturn = true
        }
      }

      expect(sawEarlyReturn).toBe(true)
      expect(violations).toEqual([])
    })

    it('renders fallback UI on error, reports via componentDidCatch, supports reset/reload, and throttles global error guards', () => {
      const onError = vi.fn()
      const onReload = vi.fn()
      const err = new Error('Simulated Hooks Crash')
      const derived = RootErrorBoundary.getDerivedStateFromError(err)
      expect(derived.error).toBe(err)

      const boundary = new RootErrorBoundary({
        children: React.createElement('div', null, 'Healthy Content'),
        onError,
        onReload
      })
      expect(renderToStaticMarkup(boundary.render())).toContain('Healthy Content')

      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      boundary.componentDidCatch(err, { componentStack: '\n    at BrokenChild' })
      expect(onError).toHaveBeenCalledWith(err, '\n    at BrokenChild')
      expect(consoleErrSpy).toHaveBeenCalled()

      boundary.state = derived
      const fallbackHtml = renderToStaticMarkup(boundary.render())
      expect(fallbackHtml).toContain('root-error-boundary-fallback')
      expect(fallbackHtml).toContain('Simulated Hooks Crash')
      expect(fallbackHtml).toContain('尝试恢复视图')
      expect(fallbackHtml).toContain('重新加载工作台')

      const setStateSpy = vi.spyOn(boundary, 'setState').mockImplementation((next) => {
        boundary.state = { ...boundary.state, ...next }
      })
      boundary.handleReset()
      expect(setStateSpy).toHaveBeenCalledWith({ error: null })
      boundary.handleReload()
      expect(onReload).toHaveBeenCalledTimes(1)

      // Global error guard registration, throttling, and cleanup
      const listeners = new Map<string, Set<(ev: unknown) => void>>()
      const fakeWindow: EventTargetLike = {
        addEventListener: vi.fn((type: string, fn: (ev: unknown) => void) => {
          const set = listeners.get(type) ?? new Set()
          set.add(fn)
          listeners.set(type, set)
        }),
        removeEventListener: vi.fn((type: string, fn: (ev: unknown) => void) => {
          listeners.get(type)?.delete(fn)
        })
      }
      const notified: Array<{ summary: string; kind: string }> = []
      const disposeGuard = installGlobalErrorGuards({
        target: fakeWindow,
        throttleMs: 5_000,
        onNotify: (summary, kind) => notified.push({ summary, kind })
      })
      for (const fn of listeners.get('unhandledrejection') ?? []) {
        fn({ reason: new Error('Async boom 1') })
        fn({ reason: new Error('Async boom 2') })
      }
      expect(notified).toHaveLength(1)
      expect(notified[0]).toEqual({
        summary: 'Error: Async boom 1',
        kind: 'unhandledrejection'
      })
      disposeGuard()
      expect(listeners.get('error')?.size ?? 0).toBe(0)
      expect(listeners.get('unhandledrejection')?.size ?? 0).toBe(0)
    })
  })

  describe('RV-049: WebSocketTransport replay buffer preservation, post-snapshot gap recovery, half-open heartbeat & isolation', () => {
    it('preserves buffered live events across replay timeout retries and delivers in strict seq order', async () => {
      vi.useFakeTimers()
      const fake = makeFakeSocket()
      const ws = new WebSocketTransport({
        baseUrl: 'http://127.0.0.1:9999',
        token: 'pb_dev_test',
        autoConnect: false,
        rpcTimeoutMs: 120,
        reconnectJitterRatio: 0,
        webSocketFactory: () => fake.socket
      })
      disposables.push(() => ws.dispose())

      const delivered: EventEnvelope[] = []
      ws.subscribeSessionEvents((env) => delivered.push(env))
      const connectPromise = ws.connect()
      fake.open()
      fake.receive(makeAuthOk())
      await connectPromise

      // Deliver seq 1, then seq 3 (gap triggers replay.req #1)
      fake.receive({ type: 'event.session', envelope: makeEnvelope('s1', 1, 'a') })
      fake.receive({ type: 'event.session', envelope: makeEnvelope('s1', 3, 'c') })
      await flushMicrotasks()
      // Live seq 4 arrives while replay #1 is pending
      fake.receive({ type: 'event.session', envelope: makeEnvelope('s1', 4, 'd') })
      await flushMicrotasks()

      const firstReplay = fake.sent.find((f) => f.type === 'replay.req')
      expect(firstReplay).toBeDefined()

      // Let first replay time out so attempt #2 starts; buffered seq 3 & 4 MUST NOT be wiped
      await vi.advanceTimersByTimeAsync(150)
      const replayReqs = fake.sent.filter((f) => f.type === 'replay.req')
      expect(replayReqs).toHaveLength(2)
      const secondReplay = replayReqs[1] as Extract<GatewayClientFrame, { type: 'replay.req' }>

      // Live seq 5 arrives during retry #2
      fake.receive({ type: 'event.session', envelope: makeEnvelope('s1', 5, 'e') })
      await flushMicrotasks()
      // Server answers retry #2 with only the missing seq 2 (latestSeq = 5)
      fake.receive({
        type: 'replay.res',
        id: secondReplay.id,
        sessionId: 's1',
        hostEpochId: 'epoch-1',
        oldestSeq: 1,
        latestSeq: 5,
        snapshotRequired: false,
        events: [makeEnvelope('s1', 2, 'b')]
      })
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(10)

      expect(delivered.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
      expect(ws.getLastSeq('s1')).toBe(5)
    })

    it('recovers post-snapshot live gaps (including turn.completed) instead of silently dropping tail frames', async () => {
      const fake = makeFakeSocket()
      const ws = new WebSocketTransport({
        baseUrl: 'http://127.0.0.1:9999',
        token: 'pb_dev_test',
        autoConnect: false,
        rpcTimeoutMs: 500,
        webSocketFactory: () => fake.socket
      })
      disposables.push(() => ws.dispose())

      const delivered: EventEnvelope[] = []
      const snapshots: number[] = []
      ws.subscribeSessionEvents((env) => delivered.push(env))
      ws.subscribeSnapshotSync((snap) => snapshots.push(snap.latestSeq))

      const connectPromise = ws.connect()
      fake.open()
      fake.receive(makeAuthOk())
      await connectPromise

      ws.trackSession('s2', 1)
      // Trigger replay via seq jump (seq 12)
      fake.receive({ type: 'event.session', envelope: makeEnvelope('s2', 12, 'live-12') })
      await flushMicrotasks()
      const replay1 = fake.sent.find((f) => f.type === 'replay.req') as Extract<
        GatewayClientFrame,
        { type: 'replay.req' }
      >
      expect(replay1).toBeDefined()

      // Gateway demands snapshot alignment at latestSeq = 10
      fake.receive({
        type: 'replay.res',
        id: replay1.id,
        sessionId: 's2',
        hostEpochId: 'epoch-1',
        oldestSeq: 10,
        latestSeq: 10,
        snapshotRequired: true,
        reason: 'window-evicted',
        events: []
      })
      await flushMicrotasks()

      // Live seq 13 (turn.completed) arrives while 4-way snapshot RPCs are in flight; seq 11 is missing!
      fake.receive({
        type: 'event.session',
        envelope: {
          sessionId: 's2',
          seq: 13,
          timestamp: 1_700_000_000_013,
          event: { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' }
        }
      })
      await flushMicrotasks()

      // Answer the 4 snapshot RPCs (getWorkspace, getSessionMessages, getSessionRuntime, listSessionDiffs)
      const rpcReqs = fake.sent.filter((f) => f.type === 'rpc.req') as Array<
        Extract<GatewayClientFrame, { type: 'rpc.req' }>
      >
      expect(rpcReqs).toHaveLength(4)
      for (const req of rpcReqs) {
        const data =
          req.method === 'getWorkspace'
            ? { projects: [], projectGroups: [], sessions: [], sessionGroups: [] }
            : req.method === 'getSessionMessages' || req.method === 'listSessionDiffs'
              ? []
              : { sessionId: 's2', running: true, activeTurnId: 't1', pendingApprovals: [], pendingUserInputs: [] }
        fake.receive({ type: 'rpc.res', id: req.id, ok: true, data })
      }

      await vi.waitFor(() => {
        const replays = fake.sent.filter((f) => f.type === 'replay.req')
        expect(replays.length).toBeGreaterThanOrEqual(2)
      })
      expect(snapshots).toEqual([10])

      // Second replay fills the missing seq 11; buffered seq 12 and 13 (turn.completed) MUST then drain!
      const replay2 = fake.sent.filter((f) => f.type === 'replay.req')[1] as Extract<
        GatewayClientFrame,
        { type: 'replay.req' }
      >
      expect(replay2.afterSeq).toBe(10)
      fake.receive({
        type: 'replay.res',
        id: replay2.id,
        sessionId: 's2',
        hostEpochId: 'epoch-1',
        oldestSeq: 10,
        latestSeq: 13,
        snapshotRequired: false,
        events: [makeEnvelope('s2', 11, 'gap-11')]
      })
      await flushMicrotasks()

      expect(delivered.map((e) => e.seq)).toEqual([11, 12, 13])
      expect(delivered[2]?.event.type).toBe('turn.completed')
      expect(ws.getLastSeq('s2')).toBe(13)
    })

    it('transitions immediately to reconnecting on heartbeat timeout over a half-open socket', async () => {
      vi.useFakeTimers()
      const sockets: Array<ReturnType<typeof makeFakeSocket>> = []
      const ws = new WebSocketTransport({
        baseUrl: 'http://127.0.0.1:9999',
        token: 'pb_dev_test',
        autoConnect: false,
        heartbeatIntervalMs: 50,
        heartbeatTimeoutMs: 30,
        maxMissedPongs: 2,
        reconnectBaseDelayMs: 40,
        reconnectJitterRatio: 0,
        webSocketFactory: () => {
          const f = makeFakeSocket({ halfOpenOnClose: sockets.length === 0 })
          sockets.push(f)
          return f.socket
        }
      })
      disposables.push(() => ws.dispose())

      const connectPromise = ws.connect()
      sockets[0]!.open()
      sockets[0]!.receive(makeAuthOk())
      await connectPromise
      expect(ws.getConnectionState().status).toBe('connected')

      // Advance past 2 missed heartbeats; half-open socket never fires onclose
      await vi.advanceTimersByTimeAsync(180)
      expect(sockets[0]!.closeCalls).toEqual([{ code: 4000, reason: 'Heartbeat timeout' }])
      expect(ws.getConnectionState().status).toBe('reconnecting')

      // Reconnect timer opens a fresh second socket
      await vi.advanceTimersByTimeAsync(60)
      expect(sockets).toHaveLength(2)
      sockets[1]!.open()
      sockets[1]!.receive(makeAuthOk())
      await flushMicrotasks()
      expect(ws.getConnectionState().status).toBe('connected')
    })

    it('clears resyncTimers on LRU session eviction and isolates listener & sendFrame errors', async () => {
      vi.useFakeTimers()
      const fake = makeFakeSocket()
      const ws = new WebSocketTransport({
        baseUrl: 'http://127.0.0.1:9999',
        token: 'pb_dev_test',
        autoConnect: false,
        rpcTimeoutMs: 100,
        reconnectBaseDelayMs: 50,
        reconnectJitterRatio: 0,
        maxTrackedSessions: 10,
        webSocketFactory: () => fake.socket
      })
      disposables.push(() => ws.dispose())

      vi.spyOn(console, 'error').mockImplementation(() => {})
      const receivedByHealthy: number[] = []
      const termHealthy: string[] = []
      const connHealthy: string[] = []

      ws.subscribeConnectionState(() => {
        throw new Error('bad conn listener')
      })
      ws.subscribeConnectionState((st) => connHealthy.push(st.status))
      ws.subscribeSessionEvents(() => {
        throw new Error('bad session listener')
      })
      ws.subscribeSessionEvents((env) => receivedByHealthy.push(env.seq))
      ws.subscribeTerminalEvents(() => {
        throw new Error('bad terminal listener')
      })
      ws.subscribeTerminalEvents((evt) => termHealthy.push(evt.terminalId))

      const connectPromise = ws.connect()
      fake.open()
      fake.receive(makeAuthOk())
      await connectPromise

      // Listener exception isolation
      fake.receive({ type: 'event.session', envelope: makeEnvelope('s-evict', 1, 'ok') })
      fake.receive({
        type: 'event.terminal',
        event: { type: 'data', terminalId: 't-1', projectId: 'p1', data: 'hi' }
      })
      await flushMicrotasks()
      expect(receivedByHealthy).toEqual([1])
      expect(termHealthy).toEqual(['t-1'])
      expect(connHealthy).toContain('connected')

      // Trigger backoff resyncTimer for 's-evict' (3 failed replay attempts at 0/100/200/300ms, resyncTimer scheduled for +50ms)
      fake.receive({ type: 'event.session', envelope: makeEnvelope('s-evict', 5, 'gap') })
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(310)
      const countBeforeEvict = fake.sent.filter(
        (f) => f.type === 'replay.req' && f.sessionId === 's-evict'
      ).length
      expect(countBeforeEvict).toBe(3)

      // Track 10 more sessions to evict 's-evict' from LRU (maxTrackedSessions = 10)
      for (let i = 0; i < 10; i++) {
        ws.trackSession(`s-other-${i}`, 1)
      }
      await vi.advanceTimersByTimeAsync(500)
      const countAfterEvict = fake.sent.filter(
        (f) => f.type === 'replay.req' && f.sessionId === 's-evict'
      ).length
      expect(countAfterEvict).toBe(countBeforeEvict)
    })
  })

  describe('RV-050: RemoteHostStore switch generation & rollback, PluginDockStore generation, and host-switch cleanup', () => {
    function makeMockWsClient(opts: {
      connectResult: Promise<WsConnectionState>
      initialStatus?: WsConnectionState['status']
    }): ManagedRemoteWsClient & { disposed: boolean } {
      let disposed = false
      const connListeners = new Set<(st: WsConnectionState) => void>()
      const state: WsConnectionState = {
        status: opts.initialStatus ?? 'connecting',
        baseUrl: 'https://host.test',
        deviceId: 'd1',
        deviceName: 'Desktop',
        hostEpochId: 'e1',
        policy: null,
        reconnectAttempt: 0,
        nextRetryAt: null,
        lastError: null,
        lastPongAt: null,
        revokedReason: null
      }
      return {
        get disposed() {
          return disposed
        },
        connect: () => opts.connectResult,
        disconnect: () => {},
        dispose: () => {
          disposed = true
        },
        getConnectionState: () => ({ ...state }),
        subscribeConnectionState: (fn: (st: WsConnectionState) => void) => {
          connListeners.add(fn)
          return () => connListeners.delete(fn)
        },
        subscribeSnapshotSync: () => () => {}
      } as unknown as ManagedRemoteWsClient & { disposed: boolean }
    }

    it('discards stale slow host handshake after switchToLocal or switching to another host', async () => {
      const storageMap = new Map<string, string>()
      const storage = {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v)
      }
      saveRemoteHostProfiles(
        [
          {
            id: 'host-a',
            alias: 'Host A',
            baseUrl: 'https://a.test',
            deviceId: 'host-a',
            deviceName: 'Desktop',
            token: 'pb_dev_fixture_aaaa',
            pairedAt: 1,
            lastConnectedAt: null
          },
          {
            id: 'host-b',
            alias: 'Host B',
            baseUrl: 'https://b.test',
            deviceId: 'host-b',
            deviceName: 'Desktop',
            token: 'pb_dev_fixture_bbbb',
            pairedAt: 2,
            lastConnectedAt: null
          }
        ],
        storage
      )
      expect(storage.getItem(REMOTE_HOST_PROFILES_STORAGE_KEY)).toBeTruthy()

      const dA = deferred<WsConnectionState>()
      const dB = deferred<WsConnectionState>()
      const clients = new Map<string, ManagedRemoteWsClient & { disposed: boolean }>()
      const localTransport = { kind: 'local' } as unknown as IPatchbayTransport
      const setActive = vi.fn()
      const resetStores = vi.fn()
      const bootstrap = vi.fn(async () => {})

      const store = createRemoteHostStore({
        localTransport,
        hasLocalIpc: () => true,
        setActiveTransport: setActive,
        resetWorkspaceStores: resetStores,
        bootstrapWorkspace: bootstrap,
        refreshWorkspace: async () => {},
        storage,
        createWsTransport: ({ baseUrl }) => {
          const client = makeMockWsClient({
            connectResult: baseUrl.includes('a.test') ? dA.promise : dB.promise
          })
          clients.set(baseUrl, client)
          return client
        }
      })

      const pA = store.getState().connectToProfile('host-a')
      const pB = store.getState().connectToProfile('host-b')

      // Host B finishes first
      dB.resolve({
        status: 'connected',
        baseUrl: 'https://b.test',
        deviceId: 'host-b',
        deviceName: 'Desktop',
        hostEpochId: 'eb',
        policy: null,
        reconnectAttempt: 0,
        nextRetryAt: null,
        lastError: null,
        lastPongAt: null,
        revokedReason: null
      })
      expect(await pB).toBe(true)
      expect(store.getState().activeProfileId).toBe('host-b')

      // Stale Host A resolves later; must dispose A and never hijack B
      dA.resolve({
        status: 'connected',
        baseUrl: 'https://a.test',
        deviceId: 'host-a',
        deviceName: 'Desktop',
        hostEpochId: 'ea',
        policy: null,
        reconnectAttempt: 0,
        nextRetryAt: null,
        lastError: null,
        lastPongAt: null,
        revokedReason: null
      })
      expect(await pA).toBe(false)
      expect(clients.get('https://a.test')?.disposed).toBe(true)
      expect(clients.get('https://b.test')?.disposed).toBe(false)
      expect(store.getState().activeProfileId).toBe('host-b')
      expect(store.getState().mode).toBe('remote-ws')
    })

    it('rolls back activeTransport and mode to local-ipc when remote bootstrapWorkspace fails, and catches switchToLocal errors', async () => {
      const storageMap = new Map<string, string>()
      const storage = {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v)
      }
      saveRemoteHostProfiles(
        [
          {
            id: 'host-a',
            alias: 'Host A',
            baseUrl: 'https://a.test',
            deviceId: 'host-a',
            deviceName: 'Desktop',
            token: 'pb_dev_fixture_aaaa',
            pairedAt: 1,
            lastConnectedAt: null
          }
        ],
        storage
      )

      const localTransport = { kind: 'local' } as unknown as IPatchbayTransport
      const setActive = vi.fn()
      const resetStores = vi.fn()
      let bootstrapCall = 0
      const bootstrap = vi.fn(async () => {
        bootstrapCall += 1
        if (bootstrapCall === 1) throw new Error('Remote bootstrap timeout')
        if (bootstrapCall === 3) throw new Error('Local bootstrap hiccup')
      })
      let createdWs: (ManagedRemoteWsClient & { disposed: boolean }) | null = null

      const store = createRemoteHostStore({
        localTransport,
        hasLocalIpc: () => true,
        setActiveTransport: setActive,
        resetWorkspaceStores: resetStores,
        bootstrapWorkspace: bootstrap,
        refreshWorkspace: async () => {},
        storage,
        createWsTransport: () => {
          createdWs = makeMockWsClient({
            connectResult: Promise.resolve({
              status: 'connected',
              baseUrl: 'https://a.test',
              deviceId: 'host-a',
              deviceName: 'Desktop',
              hostEpochId: 'ea',
              policy: null,
              reconnectAttempt: 0,
              nextRetryAt: null,
              lastError: null,
              lastPongAt: null,
              revokedReason: null
            })
          })
          return createdWs
        }
      })

      const ok = await store.getState().connectToProfile('host-a')
      expect(ok).toBe(false)
      expect(createdWs!.disposed).toBe(true)
      expect(setActive).toHaveBeenLastCalledWith(localTransport, 'local-ipc')
      expect(store.getState()).toMatchObject({
        mode: 'local-ipc',
        activeProfileId: null,
        connectionState: null,
        busy: false,
        error: 'Remote bootstrap timeout'
      })

      // switchToLocal catches bootstrapWorkspace failures instead of rejecting unhandled
      await expect(store.getState().switchToLocal()).resolves.toBeUndefined()
      expect(store.getState().error).toBe('Local bootstrap hiccup')
    })

    it('guards PluginDockStore bootstrap/refresh/idle-check with generation across reset()', async () => {
      const pluginsDef = deferred<GlobalPlugin[]>()
      const statesDef = deferred<GlobalPluginState[]>()
      const settingsDef = deferred<{ pluginDock?: Record<string, unknown> }>()

      const dockTransport = {
        listGlobalPlugins: vi.fn(() => pluginsDef.promise),
        getPluginRuntimeStates: vi.fn(() => statesDef.promise),
        getSettings: vi.fn(() => settingsDef.promise),
        updateSettings: vi.fn(async () => ({})),
        createGlobalPlugin: vi.fn(),
        updateGlobalPlugin: vi.fn(),
        deleteGlobalPlugin: vi.fn(),
        reorderGlobalPlugins: vi.fn(),
        setPluginRuntimeStatus: vi.fn(),
        pickPluginHtmlFile: vi.fn()
      } as unknown as PluginDockTransport

      const dockStore = createPluginDockStore(dockTransport)
      const bootPromise = dockStore.getState().bootstrap()
      // Switch host -> reset() before old host's bootstrap finishes
      dockStore.getState().reset()

      pluginsDef.resolve([
        {
          id: 'stale-p1',
          name: 'Old Host Plugin',
          icon: 'globe',
          entryUrlOrPath: 'https://old.example',
          sortOrder: 0,
          enabled: true,
          pinned: true
        }
      ])
      statesDef.resolve([
        {
          pluginId: 'stale-p1',
          status: 'active',
          partition: 'persist:plugin-stale-p1',
          resolvedEntryUrl: 'https://old.example',
          lastActivatedAt: Date.now(),
          hibernatedAt: null
        }
      ])
      settingsDef.resolve({})
      await bootPromise

      expect(dockStore.getState().plugins).toEqual([])
      expect(dockStore.getState().runtimeStates).toEqual({})
      expect(dockStore.getState().loaded).toBe(false)
    })

    it('clears dialogStore, globalSearchStore transient state, and composer catalog cache in resetAllWorkspaceStores', async () => {
      const dialogPromise = useDialogStore.getState().confirm({
        title: 'Old host confirm',
        message: 'Confirm action?'
      })
      useGlobalSearchStore.getState().openModal('stale query')
      useGlobalSearchStore.getState().requestJump({
        sessionId: 'old-sess',
        messageIndex: 0,
        messageId: 'm1'
      })

      resetAllWorkspaceStores()

      expect(await dialogPromise).toBe(false)
      expect(useDialogStore.getState().active).toBeNull()
      expect(useGlobalSearchStore.getState().open).toBe(false)
      expect(useGlobalSearchStore.getState().pendingJump).toBeNull()
      expect(getComposerCatalogCacheKeys()).toEqual([])
    })
  })

  describe('RV-051: WorkbenchStore cross-host generation, VCS seq, doc-open race & orphan closeTerminal tolerance', () => {
    function makeDiffView(relPath: string): FileDiffView {
      return {
        relPath,
        source: 'vcs',
        sessionId: null,
        originalText: 'a\n',
        modifiedText: 'b\n',
        hunks: [],
        totalHunkCount: 0,
        canUndo: false,
        externalConflict: false,
        isBinary: false,
        isTooLarge: false,
        fileMissing: false,
        baselineMissing: false,
        lineEnding: 'lf'
      } as unknown as FileDiffView
    }

    function makeWorkbenchDeps(overrides?: Record<string, unknown>): Record<string, unknown> {
      return {
        listDirectory: vi.fn(async () => []),
        readProjectFile: vi.fn(async (_pid: string, relPath: string) => ({
          relPath,
          text: `content:${relPath}`,
          sizeBytes: 12,
          isBinary: false,
          isTooLarge: false,
          encoding: 'utf-8'
        })),
        getFileDiff: vi.fn(async (_pid: string, relPath: string) => makeDiffView(relPath)),
        listSessionDiffs: vi.fn(async () => []),
        getVcsKind: vi.fn(async () => 'git' as const),
        getVcsBranch: vi.fn(async () => 'main'),
        getVcsStatus: vi.fn(async () => []),
        getVcsLog: vi.fn(async () => []),
        getVcsCommitDiff: vi.fn(async () => []),
        getVcsBlame: vi.fn(async () => []),
        listTerminals: vi.fn(async () => []),
        createTerminal: vi.fn(async (projectId: string) => ({
          terminalId: 't-new',
          projectId,
          title: 'pwsh',
          shell: 'pwsh.exe',
          cwd: '/tmp',
          createdAt: Date.now(),
          alive: true
        })),
        closeTerminal: vi.fn(async () => {}),
        ...overrides
      }
    }

    it('drops stale cross-host async responses after reset() without mutating byProject or storage', async () => {
      const slowDir = deferred<Array<{ name: string; relPath: string; isDirectory: boolean }>>()
      const slowVcs = deferred<Array<{ relPath: string; status: 'M'; staged: boolean }>>()
      const slowHistory = deferred<Array<{ rev: string; author: string; date: string; message: string }>>()
      const persistedKeys: string[] = []
      const storage = {
        getItem: () => null,
        setItem: (k: string) => {
          persistedKeys.push(k)
        }
      }

      const deps = makeWorkbenchDeps({
        listDirectory: vi.fn(() => slowDir.promise),
        getVcsStatus: vi.fn(() => slowVcs.promise),
        getVcsLog: vi.fn((_pid: string, opts: { filePath?: string }) =>
          opts.filePath ? slowHistory.promise : Promise.resolve([])
        )
      })
      const store = createWorkbenchStore(deps, { storage, persistThrottleMs: 0 })

      const pDir = store.getState().loadDirectory('p1', '')
      const pVcs = store.getState().refreshVcs('p1')
      const pHist = store.getState().loadFileHistoryAndBlame('p1', 'src/a.ts')

      persistedKeys.length = 0
      store.getState().reset()

      slowDir.resolve([{ name: 'a.ts', relPath: 'a.ts', isDirectory: false }])
      slowVcs.resolve([{ relPath: 'a.ts', status: 'M', staged: false }])
      slowHistory.resolve([{ rev: 'abc1234', author: 'dev', date: '2026-12-10', message: 'old' }])
      await Promise.all([pDir, pVcs, pHist])

      expect(store.getState().byProject).toEqual({})
      expect(persistedKeys).toEqual([])
    })

    it('prevents slow refreshVcs from overwriting fresher refreshVcsStatusSilently', async () => {
      const slowStatus = deferred<Array<{ relPath: string; status: 'M'; staged: boolean }>>()
      const fastStatus = deferred<Array<{ relPath: string; status: 'M'; staged: boolean }>>()
      let call = 0
      const deps = makeWorkbenchDeps({
        getVcsStatus: vi.fn(() => (++call === 1 ? slowStatus.promise : fastStatus.promise))
      })
      const store = createWorkbenchStore(deps)

      const pSlow = store.getState().refreshVcs('p1')
      // Let pSlow pass getVcsKind and enter getVcsStatus before starting pFast
      await flushMicrotasks()
      expect(call).toBe(1)
      const pFast = store.getState().refreshVcsStatusSilently('p1')
      await flushMicrotasks()
      expect(call).toBe(2)

      fastStatus.resolve([{ relPath: 'fresh.ts', status: 'M', staged: false }])
      await pFast
      expect(store.getState().byProject['p1']?.vcsStatus.map((s) => s.relPath)).toEqual(['fresh.ts'])

      slowStatus.resolve([{ relPath: 'stale.ts', status: 'M', staged: false }])
      await pSlow
      expect(store.getState().byProject['p1']?.vcsStatus.map((s) => s.relPath)).toEqual(['fresh.ts'])
    })

    it('prevents slow openFilePreview and openDiffTab from stealing activeTabId from a faster tab open', async () => {
      const slowPreview = deferred<{
        relPath: string
        text: string
        sizeBytes: number
        isBinary: boolean
        isTooLarge: boolean
        encoding: string
      }>()
      const slowDiff = deferred<FileDiffView>()

      const deps = makeWorkbenchDeps({
        readProjectFile: vi.fn((_pid: string, relPath: string) =>
          relPath === 'slow.ts'
            ? slowPreview.promise
            : Promise.resolve({
                relPath,
                text: 'fast',
                sizeBytes: 4,
                isBinary: false,
                isTooLarge: false,
                encoding: 'utf-8'
              })
        ),
        getFileDiff: vi.fn((_pid: string, relPath: string) =>
          relPath === 'slow.diff.ts' ? slowDiff.promise : Promise.resolve(makeDiffView(relPath))
        )
      })
      const store = createWorkbenchStore(deps)

      const pSlowPreview = store.getState().openFilePreview('p1', 'slow.ts')
      await store.getState().openFilePreview('p1', 'fast.ts')
      expect(store.getState().byProject['p1']?.activeTabId).toBe('preview:fast.ts')

      slowPreview.resolve({
        relPath: 'slow.ts',
        text: 'slow',
        sizeBytes: 4,
        isBinary: false,
        isTooLarge: false,
        encoding: 'utf-8'
      })
      await pSlowPreview
      expect(store.getState().byProject['p1']?.activeTabId).toBe('preview:fast.ts')

      const pSlowDiff = store.getState().openDiffTab('p1', 'slow.diff.ts', { source: 'vcs' })
      await store.getState().openDiffTab('p1', 'fast.diff.ts', { source: 'vcs' })
      expect(store.getState().byProject['p1']?.activeTabId).toBe('diff:fast.diff.ts')

      slowDiff.resolve(makeDiffView('slow.diff.ts'))
      await pSlowDiff
      expect(store.getState().byProject['p1']?.activeTabId).toBe('diff:fast.diff.ts')
    })

    it('removes orphan terminal tabs when host reports already closed/not found while still rejecting policy denial', async () => {
      const termGone: TerminalTabInfo = {
        terminalId: 't-gone',
        projectId: 'p1',
        title: 'pwsh',
        shell: 'pwsh.exe',
        cwd: '/tmp',
        createdAt: Date.now(),
        alive: true
      }
      const termDenied: TerminalTabInfo = {
        terminalId: 't-denied',
        projectId: 'p1',
        title: 'bash',
        shell: 'bash',
        cwd: '/tmp',
        createdAt: Date.now(),
        alive: true
      }
      const deps = makeWorkbenchDeps({
        listTerminals: vi.fn(async () => [termGone, termDenied]),
        closeTerminal: vi.fn(async (id: string) => {
          if (id === 't-gone') {
            throw Object.assign(new Error('Terminal not found'), { code: 'TERMINAL_NOT_FOUND' })
          }
          throw Object.assign(new Error('远端策略禁止关闭终端'), { code: 'REMOTE_POLICY_DENIED' })
        })
      })
      const store = createWorkbenchStore(deps)
      await store.getState().refreshTerminals('p1')

      await store.getState().closeTerminal('p1', 't-gone')
      expect(store.getState().byProject['p1']?.terminals.map((t) => t.terminalId)).toEqual(['t-denied'])

      await expect(store.getState().closeTerminal('p1', 't-denied')).rejects.toMatchObject({
        code: 'REMOTE_POLICY_DENIED'
      })
      expect(store.getState().byProject['p1']?.terminals.map((t) => t.terminalId)).toEqual(['t-denied'])
    })
  })

  describe('RV-052: transportRegistry exception isolation & ElectronIpcTransport desktop gateway socket/pairing guards', () => {
    it('isolates throwing listeners in transportRegistry across session, terminal, desktop, and change broadcasts', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      let emitSession: ((env: EventEnvelope) => void) | null = null
      let emitTerminal: ((evt: TerminalEvent) => void) | null = null
      let emitDesktop: ((evt: DesktopHostEvent) => void) | null = null

      const mockTransport = {
        subscribeSessionEvents: (fn: (env: EventEnvelope) => void) => {
          emitSession = fn
          return () => {
            emitSession = null
          }
        },
        subscribeTerminalEvents: (fn: (evt: TerminalEvent) => void) => {
          emitTerminal = fn
          return () => {
            emitTerminal = null
          }
        },
        subscribeDesktopEvents: (fn: (evt: DesktopHostEvent) => void) => {
          emitDesktop = fn
          return () => {
            emitDesktop = null
          }
        }
      } as unknown as IPatchbayTransport

      const proxy = createTransportProxy()
      const seen = { session: 0, terminal: 0, desktop: 0, change: 0 }

      const unsubs = [
        proxy.subscribeSessionEvents(() => {
          throw new Error('session boom')
        }),
        proxy.subscribeSessionEvents(() => {
          seen.session += 1
        }),
        proxy.subscribeTerminalEvents(() => {
          throw new Error('terminal boom')
        }),
        proxy.subscribeTerminalEvents(() => {
          seen.terminal += 1
        }),
        proxy.subscribeDesktopEvents!(() => {
          throw new Error('desktop boom')
        }),
        proxy.subscribeDesktopEvents!(() => {
          seen.desktop += 1
        }),
        subscribeTransportChange(() => {
          throw new Error('change boom')
        }),
        subscribeTransportChange(() => {
          seen.change += 1
        })
      ]
      disposables.push(() => {
        for (const u of unsubs) u()
      })

      setActiveTransport(mockTransport, 'local-ipc')
      emitSession!(makeEnvelope('s1', 1, 'ok'))
      emitTerminal!({ type: 'data', terminalId: 't1', projectId: 'p1', data: 'x' })
      emitDesktop!({
        type: 'security.notification.clicked',
        kind: 'device.paired',
        deviceId: 'd1'
      })

      expect(seen).toEqual({ session: 1, terminal: 1, desktop: 1, change: 1 })
    })

    it('prevents closed desktop gateway socket resurrection, releases main socket on send failure, and clamps pairing HTTP status', async () => {
      const invokes: Array<{ channel: string; args: unknown[] }> = []
      let remoteListener: ((ev: { id: string; type: string; data?: string; code?: number }) => void) | null = null
      let failSend = false
      let pairStatus: number = 0

      const prevWindow = (globalThis as { window?: unknown }).window
      ;(globalThis as { window?: unknown }).window = {
        patchbayApi: {
          invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
            invokes.push({ channel, args })
            if (channel === 'remoteSocketSend' && failSend) {
              throw new Error('IPC send failed')
            }
            if (channel === 'remoteHostPair') {
              return { status: pairStatus, body: { error: 'bad gateway' } }
            }
            return undefined
          }),
          onRemoteSocket: vi.fn((cb: typeof remoteListener) => {
            remoteListener = cb
            return () => {
              remoteListener = null
            }
          })
        }
      }
      disposables.push(() => {
        ;(globalThis as { window?: unknown }).window = prevWindow
      })

      // Case 1: close() before late 'open'/'message' -> must stay CLOSING/CLOSED and never invoke onopen/onmessage
      const s1 = createDesktopGatewaySocket('ws://127.0.0.1:4321')
      const open1 = vi.fn()
      const msg1 = vi.fn()
      s1.onopen = open1
      s1.onmessage = msg1
      const openCall1 = invokes.find((c) => c.channel === 'remoteSocketOpen')
      const id1 = openCall1!.args[0] as string

      s1.close()
      s1.close() // Idempotent
      expect(invokes.filter((c) => c.channel === 'remoteSocketClose' && c.args[0] === id1)).toHaveLength(1)
      expect(s1.readyState).toBe(2)

      remoteListener!({ id: id1, type: 'open' })
      remoteListener!({ id: id1, type: 'message', data: '{"type":"pong"}' })
      expect(s1.readyState).toBe(2)
      expect(open1).not.toHaveBeenCalled()
      expect(msg1).not.toHaveBeenCalled()

      // Case 2: remoteSocketSend rejection enters fail() and releases main-process socket via remoteSocketClose
      const s2 = createDesktopGatewaySocket('ws://127.0.0.1:4321')
      const openCalls = invokes.filter((c) => c.channel === 'remoteSocketOpen')
      const id2 = openCalls[openCalls.length - 1]!.args[0] as string
      const onClose2 = vi.fn()
      s2.onclose = onClose2
      remoteListener!({ id: id2, type: 'open' })
      expect(s2.readyState).toBe(1)

      failSend = true
      s2.send('{"type":"ping"}')
      await vi.waitFor(() => expect(s2.readyState).toBe(3))
      expect(onClose2).toHaveBeenCalledWith({ code: 1006 })
      expect(invokes.some((c) => c.channel === 'remoteSocketClose' && c.args[0] === id2)).toBe(true)

      // Case 3: pairDesktopGateway clamps invalid HTTP status to 502 and includes JSON Content-Type
      pairStatus = 0
      const resZero = await pairDesktopGateway('http://127.0.0.1:4321', 'ABCD2345', 'Desktop')
      expect(resZero.status).toBe(502)
      expect(resZero.headers.get('content-type')).toContain('application/json')

      pairStatus = 999
      const resHigh = await pairDesktopGateway('http://127.0.0.1:4321', 'ABCD2345', 'Desktop')
      expect(resHigh.status).toBe(502)

      pairStatus = 401
      const resValid = await pairDesktopGateway('http://127.0.0.1:4321', 'ABCD2345', 'Desktop')
      expect(resValid.status).toBe(401)
    })
  })

  describe('RV-053: resolveWorkbenchSubTabAction enforces workbench scope and editable-input isolation', () => {
    const ctrlW = {
      key: 'w',
      code: 'KeyW',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: false,
      repeat: false,
      defaultPrevented: false
    }
    const ctrlAlt1 = {
      key: '1',
      code: 'Digit1',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      isComposing: false,
      repeat: false,
      defaultPrevented: false
    }
    const ctrlTab = {
      key: 'Tab',
      code: 'Tab',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: false,
      repeat: false,
      defaultPrevented: false
    }

    it('blocks Ctrl+W, Ctrl+Alt+1, and Ctrl+Tab when focus is outside workbench/body (e.g. chat composer)', () => {
      for (const surface of ['diff', 'vcs', 'terminal'] as const) {
        expect(
          resolveWorkbenchSubTabAction({
            event: ctrlW,
            surface,
            hasBlockingModal: false,
            targetInEditable: true,
            targetInTerminal: false,
            targetInWorkbenchOrBody: false
          })
        ).toBeNull()
        expect(
          resolveWorkbenchSubTabAction({
            event: ctrlAlt1,
            surface,
            hasBlockingModal: false,
            targetInEditable: false,
            targetInTerminal: false,
            targetInWorkbenchOrBody: false
          })
        ).toBeNull()
        expect(
          resolveWorkbenchSubTabAction({
            event: ctrlTab,
            surface,
            hasBlockingModal: false,
            targetInEditable: true,
            targetInTerminal: false,
            targetInWorkbenchOrBody: false
          })
        ).toBeNull()
      }
    })

    it('blocks tabClose and tabIndex inside non-terminal editable inputs even within the workbench, while keeping normal workbench shortcuts working', () => {
      expect(
        resolveWorkbenchSubTabAction({
          event: ctrlW,
          surface: 'diff',
          hasBlockingModal: false,
          targetInEditable: true,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toBeNull()

      expect(
        resolveWorkbenchSubTabAction({
          event: ctrlAlt1,
          surface: 'diff',
          hasBlockingModal: false,
          targetInEditable: true,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toBeNull()

      // Non-editable workbench focus still works
      expect(
        resolveWorkbenchSubTabAction({
          event: ctrlW,
          surface: 'diff',
          hasBlockingModal: false,
          targetInEditable: false,
          targetInTerminal: false,
          targetInWorkbenchOrBody: true
        })
      ).toEqual({ type: 'tab-close' })

      expect(
        resolveWorkbenchSubTabAction({
          event: ctrlTab,
          surface: 'terminal',
          hasBlockingModal: false,
          targetInEditable: false,
          targetInTerminal: true,
          targetInWorkbenchOrBody: false
        })
      ).toEqual({ type: 'tab-next' })
    })
  })

  describe('RV-054: useComposerCatalog clears stale catalog on key switch, keeps refresh() one-shot, and bounds LRU cache', () => {
    it('resets catalog on cache miss when switching engine/project, resets refresh flag after one call, and evicts LRU entries', async () => {
      const calls: Array<{ engine: string; projectId: string | null; refresh?: boolean }> = []
      const resolvers: Array<(res: ComposerCatalogResult) => void> = []

      const fakeCatalog = (label: string): ComposerCatalogResult => ({
        engine: 'agy',
        commands: [
          {
            id: `cmd:${label}`,
            name: label,
            description: label,
            source: 'builtin',
            category: 'engine',
            insertPrefix: '/'
          }
        ],
        skills: [],
        rules: [],
        fetchedAt: Date.now()
      })

      vi.resetModules()
      // Minimal synchronous React hook harness to run the real useComposerCatalog hook in Node
      const states: unknown[] = []
      const refs: Array<{ current: unknown }> = []
      let stateIdx = 0
      let refIdx = 0
      let pendingEffect: { deps: unknown[]; fn: () => void | (() => void) } | null = null
      let prevEffectDeps: unknown[] | null = null
      let cleanup: (() => void) | void

      vi.doMock('react', () => ({
        useState: (init: unknown) => {
          const i = stateIdx++
          if (!(i in states)) {
            states[i] = typeof init === 'function' ? (init as () => unknown)() : init
          }
          const setter = (val: unknown) => {
            states[i] = typeof val === 'function' ? (val as (p: unknown) => unknown)(states[i]) : val
          }
          return [states[i], setter]
        },
        useRef: (init: unknown) => {
          const i = refIdx++
          if (!refs[i]) refs[i] = { current: init }
          return refs[i]
        },
        useCallback: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
        useEffect: (fn: () => void | (() => void), deps: unknown[]) => {
          pendingEffect = { fn, deps }
        }
      }))

      vi.doMock('../src/renderer/transport/ElectronIpcTransport', () => ({
        transport: {
          getComposerCatalog: (input: { engine: string; projectId: string | null; refresh?: boolean }) => {
            calls.push(input)
            return new Promise<ComposerCatalogResult>((resolve) => {
              resolvers.push(resolve)
            })
          }
        }
      }))

      const hookModuleId: string = '@renderer/hooks/useComposerCatalog'
      const mod = (await import(hookModuleId)) as {
        useComposerCatalog(
          engine: 'agy' | 'codex',
          projectId: string | null | undefined
        ): {
          catalog: ComposerCatalogResult | null
          loading: boolean
          refresh: () => void
        }
        clearComposerCatalogCache(): void
        getComposerCatalogCacheKeys(): string[]
      }
      disposables.push(() => {
        cleanup?.()
        mod.clearComposerCatalogCache()
        vi.doUnmock('react')
        vi.doUnmock('../src/renderer/transport/ElectronIpcTransport')
        vi.resetModules()
      })

      const render = (engine: 'agy' | 'codex', projectId: string | null) => {
        stateIdx = 0
        refIdx = 0
        pendingEffect = null
        const res = mod.useComposerCatalog(engine, projectId)
        if (pendingEffect) {
          const { fn, deps } = pendingEffect as { deps: unknown[]; fn: () => void | (() => void) }
          const changed =
            !prevEffectDeps ||
            deps.length !== prevEffectDeps.length ||
            deps.some((d, idx) => !Object.is(d, prevEffectDeps![idx]))
          if (changed) {
            cleanup?.()
            prevEffectDeps = deps
            cleanup = fn()
          }
        }
        return res
      }

      // 1. Initial load for agy::p1
      let out = render('agy', 'p1')
      expect(calls[0]).toEqual({ engine: 'agy', projectId: 'p1', refresh: false })
      resolvers.shift()!(fakeCatalog('agy-p1'))
      await Promise.resolve()
      out = render('agy', 'p1')
      expect(out.catalog?.commands[0]?.name).toBe('agy-p1')

      // 2. Manual refresh() triggers refresh: true ONCE
      out.refresh()
      render('agy', 'p1')
      expect(calls[1]).toEqual({ engine: 'agy', projectId: 'p1', refresh: true })
      resolvers.shift()!(fakeCatalog('agy-p1-v2'))
      await Promise.resolve()

      // 3. Switching to uncached codex::p2 immediately clears stale catalog AND sends refresh: false
      render('codex', 'p2')
      out = render('codex', 'p2')
      expect(out.catalog).toBeNull()
      expect(calls[2]).toEqual({ engine: 'codex', projectId: 'p2', refresh: false })

      // 4. clearComposerCatalogCache bumps epoch so in-flight codex::p2 response is discarded
      mod.clearComposerCatalogCache()
      resolvers.shift()!(fakeCatalog('stale-codex-p2'))
      await Promise.resolve()
      expect(mod.getComposerCatalogCacheKeys()).toEqual([])

      // 5. LRU bound check
      for (let i = 0; i < MAX_COMPOSER_CATALOG_CACHE_ENTRIES + 4; i++) {
        render('agy', `proj-${i}`)
        resolvers.shift()!(fakeCatalog(`proj-${i}`))
        await Promise.resolve()
      }
      expect(mod.getComposerCatalogCacheKeys().length).toBeLessThanOrEqual(
        MAX_COMPOSER_CATALOG_CACHE_ENTRIES
      )
      expect(mod.getComposerCatalogCacheKeys()).not.toContain('agy::proj-0')
    })
  })

  describe('RV-055: copyImageToClipboard handles malformed Base64 Data URLs gracefully', () => {
    it('returns false without unhandled rejection for malformed PNG and non-PNG base64 payloads', async () => {
      const hostCopier = vi.fn(async () => true)
      await expect(
        copyImageToClipboard('data:image/png;base64,%%%not-valid-base64%%%', hostCopier)
      ).resolves.toBe(false)
      await expect(
        copyImageToClipboard('data:image/jpeg;base64,!!!corrupted!!!', hostCopier)
      ).resolves.toBe(false)
      expect(hostCopier).not.toHaveBeenCalled()
    })
  })
})
