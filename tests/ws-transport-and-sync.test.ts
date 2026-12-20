import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore, type PatchbayCoreOptions } from '@core/services/PatchbayCore'
import type { EventEnvelope, TerminalEvent, UnifiedEvent } from '@shared/events'
import type { GatewayServerFrame, TransportMode, WsConnectionState, WsSnapshotSyncEvent } from '@shared/gateway'
import type { IPatchbayTransport } from '@shared/transport'
import { createChatStore } from '@renderer/utils/chatStoreFactory'

// Renderer and Node are separate composite TS projects. Vitest loads the
// renderer entry points at runtime; the RPC and snapshot contracts stay shared.
type WsSnapshotSyncPayload = WsSnapshotSyncEvent & {
  workspace: Awaited<ReturnType<IPatchbayTransport['getWorkspace']>> | null
  messages: Awaited<ReturnType<IPatchbayTransport['getSessionMessages']>> | null
  runtime: Awaited<ReturnType<IPatchbayTransport['getSessionRuntime']>> | null
  diffs: Awaited<ReturnType<IPatchbayTransport['listSessionDiffs']>> | null
}
interface Client extends IPatchbayTransport {
  connect(): Promise<WsConnectionState>
  disconnect(): void
  dispose(): void
  trackSession(id: string, seq: number): void
  getLastSeq(id: string): number
  getConnectionState(): WsConnectionState
  subscribeConnectionState(fn: (s: WsConnectionState) => void): () => void
  subscribeSnapshotSync(fn: (s: WsSnapshotSyncPayload) => void): () => void
}
interface HeartbeatOptions {
  rpcTimeoutMs?: number
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  maxMissedPongs?: number
}
const { WebSocketTransport } = await vi.importActual<{
  WebSocketTransport: new (options: HeartbeatOptions & {
    baseUrl: string; token: string; autoConnect: boolean; reconnectJitterRatio: number
    reconnectBaseDelayMs: number; webSocketFactory(url: string): WebSocket
  }) => Client
}>('@renderer/transport/WebSocketTransport')
const { createTransportProxy, getTransportMode, setActiveTransport } = await vi.importActual<{
  createTransportProxy(): IPatchbayTransport
  getTransportMode(): TransportMode
  setActiveTransport(target: IPatchbayTransport, mode: TransportMode): void
}>('@renderer/transport/transportRegistry')

const roots: string[] = []
const transports: Client[] = []
const cores: PatchbayCore[] = []
const poll = { interval: 5, timeout: 3000 }

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-ws-test-'))
  roots.push(dir)
  return dir
}

function host(options: PatchbayCoreOptions = {}) {
  const core = new PatchbayCore({ ...options, dataRoot: options.dataRoot ?? tempDir() })
  cores.push(core)
  return core
}

afterEach(async () => {
  for (const client of transports.splice(0)) client.dispose()
  try {
    for (const core of cores.splice(0)) await core.dispose()
  } finally {
    vi.restoreAllMocks()
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  }
})

// All traffic uses a real socket. The optional receive hook can drop a pong or
// hold RPC replies, so races have a deterministic wire-level synchronization point.
function link(core: PatchbayCore, options: HeartbeatOptions & { tokenOverride?: string } = {}) {
  const { tokenOverride, ...wsOptions } = options
  const ticket = core.createPairingCode({ allowedKind: 'remote-desktop' })
  const device = core.pairing.exchangePairingCode({ code: ticket.code, deviceName: 'Desktop', deviceKind: 'remote-desktop' })
  if (!device.ok) throw new Error('Test pairing failed')
  const wire = {
    sockets: [] as WebSocket[],
    receive: (_frame: GatewayServerFrame, deliver: () => void) => deliver()
  }
  const transport = new WebSocketTransport({
    baseUrl: ticket.baseUrl, token: tokenOverride ?? device.token, autoConnect: false,
    reconnectJitterRatio: 0, reconnectBaseDelayMs: 30, ...wsOptions,
    webSocketFactory(url) {
      const ws = new WebSocket(url)
      wire.sockets.push(ws)
      ws.once('open', () => {
        const dispatch = ws.onmessage!
        ws.onmessage = event => {
          wire.receive(JSON.parse(event.data.toString()) as GatewayServerFrame, () => dispatch.call(ws, event))
        }
      })
      return ws
    }
  })
  transports.push(transport)
  return { transport, wire, deviceId: device.deviceId }
}

function engine() {
  let callbacks: AgentAdapterCallbacks
  const respondApproval = vi.fn<IAgentAdapter['respondApproval']>(async () => {})
  const adapter: IAgentAdapter = {
    engine: 'agy', respondApproval, ensureSession: async params => params.sessionId,
    sendPrompt: async (_params, cb) => { callbacks = cb },
    setMode: async () => {}, closeSession: async () => {}, disposeAll: async () => {},
    abortTurn: async () => {}, compactSession: async () => ({ method: 'mock' })
  }
  return { adapter, respondApproval, emit: (id: string, event: UnifiedEvent) => callbacks.onEvent(id, event) }
}

async function conversation(options: HeartbeatOptions = {}) {
  const agent = engine()
  const core = host({ adapters: { agy: agent.adapter } })
  const project = core.createProject({ rootPath: tempDir() })
  const { id } = core.createSession({
    projectId: project.id,
    engine: 'agy',
    mode: 'approve-edits',
    title: 'ws-sync-session'
  })
  await core.sendPrompt({ sessionId: id, text: 'persisted test message' })
  const { port } = await core.gateway.start({ port: 0 })
  const { transport, wire } = link(core, options)
  const store = createChatStore({ transport, refreshWorkspace: async () => {} })
  const events: EventEnvelope[] = []
  transport.subscribeSessionEvents(e => { events.push(e); store.getState().handleEnvelope(e) })
  transport.subscribeSnapshotSync(store.getState().applySnapshotSync)
  await transport.connect()
  await transport.getWorkspace() // FIFO barrier: the gateway has processed sub.sessions.
  const emitText = (text: string) => agent.emit(id, { type: 'text.delta', text })
  return { core, id, project, agent, emitText, port: port!, transport, wire, store, events }
}

describe('P4.2 WebSocketTransport over the loopback gateway', () => {
  it('dispatches allowed RPCs and refuses host-only tunnel probes before dispatch', async () => {
    const core = host()
    const project = core.createProject({ rootPath: tempDir() })
    await core.gateway.start({ port: 0 })
    const { transport } = link(core)
    expect((await transport.getWorkspace()).projects).toEqual([project])
    const session = await transport.createSession({ projectId: project.id, engine: 'agy', title: 'remote' })
    expect(core.getWorkspace().sessions).toEqual([session])
    const probe = vi.spyOn(core, 'probeTunnels')
    await expect(transport.probeTunnels()).rejects.toMatchObject({ code: 'REMOTE_POLICY_DENIED' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('times out after two missed pongs, backs off exponentially, and recovers', async () => {
    const core = host()
    const { port } = await core.gateway.start({ port: 0 })
    const { transport, wire } = link(core, { heartbeatIntervalMs: 60, heartbeatTimeoutMs: 40, maxMissedPongs: 2 })
    const delays: number[] = []
    const attempts: number[] = []
    transport.subscribeConnectionState(s => {
      if (s.nextRetryAt !== null) {
        attempts.push(s.reconnectAttempt)
        delays.push(s.nextRetryAt - Date.now())
      }
    })
    await transport.connect()
    await vi.waitFor(() => expect(transport.getConnectionState().lastPongAt).not.toBeNull(), poll)
    let lost = 0
    wire.receive = (frame, deliver) => {
      if (frame.type === 'pong') lost++
      else deliver()
    }
    const closed = new Promise<number>(resolve => wire.sockets[0].once('close', resolve))
    expect(await closed).toBe(4000)
    expect(lost).toBe(2)
    await core.stopGateway() // Ensure the first retry fails before restoring this port.
    await vi.waitFor(() => expect(attempts).toContain(2), poll)
    wire.receive = (_frame, deliver) => deliver()
    await core.gateway.start({ port: port! })
    await vi.waitFor(() => expect(transport.getConnectionState().status).toBe('connected'), poll)
    expect(attempts.slice(0, 2)).toEqual([1, 2])
    expect(delays[0]).toBeCloseTo(30, -1)
    expect(delays[1]).toBeCloseTo(60, -1)
    expect(transport.getConnectionState().reconnectAttempt).toBe(0)
    await expect(transport.getWorkspace()).resolves.toEqual(core.getWorkspace())
  })

  it('merges live events on both sides of the replay watermark, in sequence and exactly once', async () => {
    const { core, id, emitText, transport, wire, events } = await conversation()
    emitText('one')
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(1), poll)
    wire.sockets[0].terminate()
    emitText('two')
    emitText('three')
    const read = core.replaySessionEventsWithMeta.bind(core)
    const replay = vi.spyOn(core, 'replaySessionEventsWithMeta').mockImplementationOnce((sid, seq) => {
      // Already subscribed: #4 arrives both live and in replay; #5 is live only.
      emitText('four')
      const result = read(sid, seq)
      emitText('five')
      return result
    })
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(5), poll)
    expect(replay).toHaveBeenCalledWith(id, 1)
    expect(events.map(e => e.seq)).toEqual([1, 2, 3, 4, 5])
    expect(events.map(e => e.event)).toEqual(['one', 'two', 'three', 'four', 'five'].map(text => ({ type: 'text.delta', text })))
  })

  it('aligns all four snapshots in parallel on eviction, before delivering concurrent live events', async () => {
    const { core, project, id, emitText, transport, wire, store } = await conversation()
    const filename = path.join(project.rootPath, 'change.txt')
    fs.writeFileSync(filename, 'before\n')
    await core.captureBaseline(id, 'change.txt')
    fs.writeFileSync(filename, 'after\n')
    emitText('first')
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(1), poll)
    transport.disconnect()
    for (let i = 0; i < 501; i++) emitText('offline')
    const workspace = core.getWorkspace()
    const messages = core.getSessionMessages(id)
    const runtime = core.getSessionRuntime(id)
    const diffs = core.listSessionDiffs(id)
    expect(diffs).toEqual([expect.objectContaining({ relPath: 'change.txt' })])
    const pending: Array<() => void> = []
    const snapshots: WsSnapshotSyncPayload[] = []
    const order: string[] = []
    transport.subscribeSnapshotSync(s => { snapshots.push(s); order.push('snapshot') })
    transport.subscribeSessionEvents(e => order.push('seq:' + e.seq))
    let liveReceived = false
    wire.receive = (frame, deliver) => {
      if (frame.type === 'rpc.res') pending.push(deliver)
      else {
        if (frame.type === 'event.session') liveReceived = true
        deliver()
      }
    }
    await transport.connect()
    await vi.waitFor(() => expect(pending).toHaveLength(4), poll)
    emitText('during')
    await vi.waitFor(() => expect(liveReceived).toBe(true), poll)
    expect(order).toEqual([]) // The store must not advance while four snapshot replies are held.
    for (const deliver of pending) deliver()
    await vi.waitFor(() => expect(snapshots).toHaveLength(1), poll)
    expect(snapshots[0]).toEqual({ sessionId: id, latestSeq: 502, hostEpochId: core.hostEpochId,
      reason: 'window-evicted', workspace, messages, runtime, diffs })
    expect(order).toEqual(['snapshot', 'seq:503'])
    expect(store.getState().lastSeqBySession[id]).toBe(503)
    emitText('after')
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(504), poll)
    expect(store.getState().streamingBySession[id]?.text).toBe('duringafter')
  })

  it('retries an interrupted snapshot from the last applied cursor', async () => {
    const { id, emitText, transport, wire } = await conversation()
    emitText('one')
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(1), poll)
    transport.disconnect()
    for (let i = 0; i < 501; i++) emitText('offline')
    let replies = 0
    wire.receive = (frame, deliver) => {
      if (frame.type === 'rpc.res') replies++
      else deliver()
    }
    const aligned = vi.fn()
    transport.subscribeSnapshotSync(aligned)
    await transport.connect()
    await vi.waitFor(() => expect(replies).toBe(4), poll)
    transport.disconnect()
    expect(transport.getLastSeq(id)).toBe(1)
    wire.receive = (_frame, deliver) => deliver()
    await transport.connect()
    await vi.waitFor(() => expect(aligned).toHaveBeenCalledTimes(1), poll)
    expect(aligned.mock.calls[0][0]).toMatchObject({ reason: 'window-evicted', latestSeq: 502,
      workspace: expect.any(Object), messages: expect.any(Array), runtime: expect.any(Object), diffs: expect.any(Array) })
    expect(transport.getLastSeq(id)).toBe(502)
  })

  it.each(['epoch-mismatch', 'seq-ahead'] as const)('resets chat and transport cursors on %s, then accepts seq=1', async reason => {
    const { core, id, agent, emitText, port, transport, store } = await conversation()
    let current = core
    const snapshots: WsSnapshotSyncPayload[] = []
    transport.subscribeSnapshotSync(s => snapshots.push(s))
    if (reason === 'epoch-mismatch') {
      emitText('old1')
      emitText('old2')
      await vi.waitFor(() => expect(store.getState().lastSeqBySession[id]).toBe(2), poll)
      transport.disconnect()
      await core.dispose()
      current = host({ dataRoot: core.paths.dataRoot, adapters: { agy: agent.adapter } })
      await current.gateway.start({ port })
      await current.sendPrompt({ sessionId: id, text: 'new host turn' })
      expect(current.hostEpochId).not.toBe(core.hostEpochId)
    } else {
      // A persisted UI cursor is ahead of this host's empty session stream.
      transport.disconnect()
      transport.trackSession(id, 22)
      store.getState().applySnapshotSync({ sessionId: id, latestSeq: 22, messages: null, runtime: null })
    }
    await transport.connect()
    await vi.waitFor(() => expect(snapshots).toHaveLength(1), poll)
    expect(snapshots[0]).toMatchObject({ sessionId: id, reason, latestSeq: 0, hostEpochId: current.hostEpochId })
    expect(store.getState().lastSeqBySession[id]).toBe(0)
    expect(transport.getLastSeq(id)).toBe(0)
    emitText('new')
    await vi.waitFor(() => expect(store.getState().streamingBySession[id]?.text).toBe('new'), poll)
    expect(store.getState().lastSeqBySession[id]).toBe(1)
    expect(transport.getLastSeq(id)).toBe(1)
  })

  it('R1-15 retries a lost replay without delivering live events across the gap', async () => {
    const { core, id, emitText, wire, transport, events } = await conversation({ rpcTimeoutMs: 150 })
    emitText('first')
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(1), poll)
    transport.disconnect()
    emitText('offline')
    let replay = 0
    let release: (() => void) | undefined
    wire.receive = (frame, deliver) => {
      if (frame.type !== 'replay.res') return deliver()
      if (++replay === 2) release = deliver
    }
    await transport.connect()
    await vi.waitFor(() => expect(replay).toBe(1), poll)
    emitText('live')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'), poll)
    expect(transport.getLastSeq(id)).toBe(1)
    release!()
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(core.events.getLastSeq(id)), poll)
    expect(events.map(e => e.seq)).toEqual([1, 2, 3])
  })

  it('R1-15/R1-18 does not publish partial snapshots and clears a stale sending flag on complete alignment', async () => {
    const { core, id, emitText, transport, store } = await conversation({ rpcTimeoutMs: 150 })
    emitText('first')
    await vi.waitFor(() => expect(transport.getLastSeq(id)).toBe(1), poll)
    transport.disconnect()
    for (let i = 0; i < 501; i++) emitText('offline')
    core.repo.updateSession(id, { status: 'idle' })
    store.setState({ sendingBySession: { [id]: true } })
    const get = core.getWorkspace.bind(core)
    const workspace = vi.spyOn(core, 'getWorkspace').mockImplementation(() => { throw new Error('not ready') })
    const snapshots: WsSnapshotSyncPayload[] = []
    transport.subscribeSnapshotSync(s => snapshots.push(s))
    await transport.connect()
    await vi.waitFor(() => expect(workspace).toHaveBeenCalledTimes(3), poll)
    expect([snapshots.length, transport.getLastSeq(id)]).toEqual([0, 1])
    expect(store.getState().sendingBySession[id]).toBe(true)
    workspace.mockImplementation(get)
    transport.disconnect()
    await transport.connect()
    await vi.waitFor(() => expect(snapshots).toHaveLength(1), poll)
    expect(transport.getLastSeq(id)).toBe(502)
    expect(store.getState().sendingBySession[id]).toBe(false)
  })

  it('R1-16 accepts long prompts once and reports background failures by session events', async () => {
    const agent = engine()
    let fail!: (err: Error) => void
    agent.adapter.sendPrompt = () => new Promise((_, reject) => { fail = reject })
    const core = host({ adapters: { agy: agent.adapter } })
    const project = core.createProject({ rootPath: tempDir() })
    const { id } = core.createSession({ projectId: project.id, engine: 'agy' })
    await core.gateway.start({ port: 0 })
    const { transport } = link(core, { rpcTimeoutMs: 500 })
    const store = createChatStore({ transport, refreshWorkspace: async () => {} })
    transport.subscribeSessionEvents(e => store.getState().handleEnvelope(e))
    const accepted = await store.getState().sendPrompt({ sessionId: id, text: 'long' })
    expect(accepted).toBe(true)
    expect(core.getSessionMessages(id)).toHaveLength(1)
    await new Promise(resolve => setTimeout(resolve, 550))
    expect(store.getState().sendingBySession[id]).toBe(true)
    fail(new Error('background start failed'))
    await vi.waitFor(() => expect(store.getState().errorBySession[id]).toBe('background start failed'), poll)
    expect(store.getState().sendingBySession[id]).toBe(false)
    expect(core.repo.getSession(id)?.status).toBe('error')
  })

  it('forwards simultaneous approvals once, rejects a conflict and clears the chat request by broadcast', async () => {
    const { core, id, agent, transport, store, events } = await conversation()
    agent.emit(id, { type: 'approval.request', requestId: 'request-1', kind: 'file', summary: 'review', rawPayload: {} })
    await vi.waitFor(() => expect(store.getState().approvalsBySession[id]).toHaveLength(1), poll)
    let release!: () => void
    agent.respondApproval.mockImplementation(() => new Promise(resolve => { release = resolve }))
    const input = { sessionId: id, requestId: 'request-1', decision: 'allow' } as const
    const local = core.respondApproval(input)
    const dispatch = vi.spyOn(core, 'respondApprovalFromRemote')
    const duplicate = transport.respondApproval(input)
    try {
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1), poll)
      await expect(transport.respondApproval({ ...input, decision: 'deny' })).rejects.toThrow(/该审批已由/)
    } finally {
      release()
      await Promise.all([local, duplicate])
    }
    await vi.waitFor(() => expect(store.getState().approvalsBySession[id]).toEqual([]), poll)
    expect(agent.respondApproval).toHaveBeenCalledTimes(1)
    expect(events.filter(e => e.event.type === 'approval.resolved').map(e => e.event)).toEqual([
      expect.objectContaining({ requestId: input.requestId, decision: 'allow', resolvedBy: 'local' })
    ])
  })

  it('revocation rejects an in-flight RPC and disables all future connection attempts', async () => {
    const core = host()
    await core.gateway.start({ port: 0 })
    const { transport, wire, deviceId } = link(core)
    await transport.connect()
    let replyHeld = false
    wire.receive = (frame, deliver) => {
      if (frame.type === 'rpc.res') replyHeld = true
      else deliver()
    }
    const rejected = expect(transport.getWorkspace()).rejects.toMatchObject({ code: 'REVOKED' })
    await vi.waitFor(() => expect(replyHeld).toBe(true), poll)
    const closed = new Promise<number>(resolve => wire.sockets[0].once('close', resolve))
    core.revokePairedDevice(deviceId)
    await rejected
    expect(await closed).toBe(4003)
    expect(transport.getConnectionState()).toMatchObject({ status: 'revoked', nextRetryAt: null })
    await expect(transport.connect()).rejects.toMatchObject({ code: 'REVOKED' })
    await expect(transport.getWorkspace()).rejects.toMatchObject({ code: 'REVOKED' })
    await new Promise(resolve => setTimeout(resolve, 90))
    expect(wire.sockets).toHaveLength(1)
  })

  it('does not enter a reconnect loop after INVALID_TOKEN even if the socket closes with 1006', async () => {
    const core = host()
    await core.gateway.start({ port: 0 })
    const bad = link(core, { tokenOverride: 'pb_dev_invalid_token_value' })
    bad.wire.receive = (frame, deliver) => {
      deliver()
      if (frame.type === 'auth.err') {
        setTimeout(() => {
          bad.wire.sockets[0]?.close(1006, 'proxy abnormal closure')
        }, 0)
      }
    }
    await expect(bad.transport.connect()).rejects.toMatchObject({ code: 'INVALID_TOKEN' })
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(bad.wire.sockets).toHaveLength(1)
    expect(bad.transport.getConnectionState()).toMatchObject({
      status: 'error',
      nextRetryAt: null
    })
    bad.transport.dispose()
  })
})

it('hot-swaps both event subscriptions and method routing without retaining stale listeners', async () => {
  function endpoint(name: string) {
    const sessions = new Set<(e: EventEnvelope) => void>()
    const terminals = new Set<(e: TerminalEvent) => void>()
    const transport = {
      getWorkspace: vi.fn(async () => ({ projects: [], projectGroups: [], sessions: [], sessionGroups: [] })),
      subscribeSessionEvents(fn) { sessions.add(fn); return () => sessions.delete(fn) },
      subscribeTerminalEvents(fn) { terminals.add(fn); return () => terminals.delete(fn) }
    } satisfies Pick<IPatchbayTransport, 'getWorkspace' | 'subscribeSessionEvents' | 'subscribeTerminalEvents'>
    const emit = () => {
      for (const fn of sessions) fn({ sessionId: name, timestamp: 0, seq: 1, event: { type: 'text.delta', text: name } })
      for (const fn of terminals) fn({ terminalId: name, projectId: name, type: 'data', data: name })
    }
    const methods: Pick<IPatchbayTransport, keyof typeof transport> = transport
    return { transport: methods, emit }
  }
  const local = endpoint('local')
  const remote = endpoint('remote')
  const proxy = createTransportProxy()
  const sessionIds: string[] = []
  const terminalIds: string[] = []
  setActiveTransport(local.transport as IPatchbayTransport, 'local-ipc')
  const offSession = proxy.subscribeSessionEvents(e => sessionIds.push(e.sessionId))
  const offTerminal = proxy.subscribeTerminalEvents(e => terminalIds.push(e.terminalId))
  try {
    for (const [active, mode] of [[local, 'local-ipc'], [remote, 'remote-ws'], [local, 'local-ipc']] as const) {
      setActiveTransport(active.transport as IPatchbayTransport, mode)
      expect(getTransportMode()).toBe(mode)
      await proxy.getWorkspace()
      local.emit()
      remote.emit()
    }
  } finally {
    offSession()
    offTerminal()
  }
  local.emit()
  expect(sessionIds).toEqual(['local', 'remote', 'local'])
  expect(terminalIds).toEqual(sessionIds)
  expect(local.transport.getWorkspace).toHaveBeenCalledTimes(2)
  expect(remote.transport.getWorkspace).toHaveBeenCalledTimes(1)
})
