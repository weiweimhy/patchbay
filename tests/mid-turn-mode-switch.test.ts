import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UnifiedEvent } from '@shared/events'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type {
  JsonRpcMessage,
  JsonRpcStdioChildProcess,
  JsonRpcStdioClientOptions
} from '@core/adapters/JsonRpcStdioClient'
import type { IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class InteractiveAgyPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 61001
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []
  pendingPromptId: string | number | null = null

  constructor(
    private readonly sessionIdToReturn = 'agy-ext-live',
    private readonly delayInitMs = 0
  ) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        const params = (msg.params ?? {}) as Record<string, unknown>
        if (msg.id === undefined) {
          if (msg.method) this.notifications.push({ method: msg.method, params })
          continue
        }
        if (!msg.method) {
          this.responses.push({ id: msg.id, result: msg.result })
          continue
        }
        this.requests.push({ method: msg.method, params })
        if (msg.method === 'initialize') {
          const reply = () => this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
          if (this.delayInitMs > 0) setTimeout(reply, this.delayInitMs)
          else reply()
        } else if (msg.method === 'session/new') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { sessionId: this.sessionIdToReturn } }) + '\n'
          )
        } else if (msg.method === 'session/load') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { sessionId: params.sessionId } }) + '\n'
          )
        } else if (msg.method === 'session/prompt') {
          // Hold prompt open until test explicitly finishes the turn
          this.pendingPromptId = msg.id
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  emitText(text: string): void {
    this.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        }
      }) + '\n'
    )
  }

  requestPermission(rpcId: string, title: string): void {
    this.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'session/request_permission',
        params: {
          toolCall: { title, kind: 'edit' },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )
  }

  completePrompt(stopReason = 'end_turn'): void {
    if (this.pendingPromptId === null) throw new Error('No pending agy prompt to complete')
    const id = this.pendingPromptId
    this.pendingPromptId = null
    this.stdout.write(JSON.stringify({ id, result: { stopReason } }) + '\n')
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

class InteractiveCodexPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 62001
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []
  activeTurnId: string | null = null
  private turnCounter = 0

  constructor(private readonly delayInitMs = 0) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined) continue
        if (!msg.method) {
          this.responses.push({ id: msg.id, result: msg.result })
          continue
        }
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })
        if (msg.method === 'initialize') {
          const reply = () => this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
          if (this.delayInitMs > 0) setTimeout(reply, this.delayInitMs)
          else reply()
        } else if (msg.method === 'thread/start') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { thread: { id: 'codex-thread-live' } } }) + '\n'
          )
        } else if (msg.method === 'turn/start') {
          this.activeTurnId = `codex-turn-${++this.turnCounter}`
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { turn: { id: this.activeTurnId } } }) + '\n'
          )
        } else if (msg.method === 'turn/interrupt') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
          if (this.activeTurnId) {
            const turnId = this.activeTurnId
            this.activeTurnId = null
            this.stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: { turn: { id: turnId, status: 'interrupted' } }
              }) + '\n'
            )
          }
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  emitText(delta: string): void {
    this.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { delta }
      }) + '\n'
    )
  }

  requestApproval(rpcId: string, reason: string): void {
    this.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'item/fileChange/requestApproval',
        params: { reason }
      }) + '\n'
    )
  }

  completeTurn(status = 'completed'): void {
    if (!this.activeTurnId) throw new Error('No active codex turn to complete')
    const turnId = this.activeTurnId
    this.activeTurnId = null
    this.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { turn: { id: turnId, status } }
      }) + '\n'
    )
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

const killStubs: Pick<JsonRpcStdioClientOptions, 'killProcessTree' | 'killProcessTreeSync'> = {
  killProcessTree: async (_pid, fallback) => {
    fallback?.()
  },
  killProcessTreeSync: (_pid, fallback) => {
    fallback?.()
  }
}

describe('Mid-turn permission mode switching keeps active turns running and preserves output', () => {
  it('AgyAcpAdapter keeps active turn alive when upgrading to turbo, auto-approves pending/new requests, and switches CLI process on next turn', async () => {
    const spawns: Array<{ args: string[]; peer: InteractiveAgyPeer }> = []
    const agyAdapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: (_cmd, args) => {
          const peer = new InteractiveAgyPeer('agy-ext-upgrade')
          spawns.push({ args: [...args], peer })
          return peer
        },
        ...killStubs
      }
    })

    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-midturn-agy-up-data-'),
      inMemoryDb: true,
      adapters: { agy: agyAdapter }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: makeTempDir('pb-midturn-agy-up-proj-') })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'approve-edits' })
    const events: UnifiedEvent[] = []
    core.subscribeSessionEvents((env) => {
      if (env.sessionId === sess.id) events.push(env.event)
    })

    const turn1 = core.sendPrompt({ sessionId: sess.id, text: 'first turn' })
    await vi.waitFor(() => expect(spawns[0]?.peer.pendingPromptId != null).toBe(true))

    // Trigger an approval while running under approve-edits
    spawns[0].peer.requestPermission('perm-pending', 'Edit src/app.ts')
    await vi.waitFor(() => expect(core.getSessionRuntime(sess.id).pendingApprovals).toHaveLength(1))

    // Upgrade to turbo mid-turn: must NOT kill process or cancel turn
    const updated = await core.setSessionMode(sess.id, 'turbo')
    expect(updated.mode).toBe('turbo')
    expect(spawns).toHaveLength(1)
    expect(spawns[0].peer.kill).not.toHaveBeenCalled()
    expect(spawns[0].peer.notifications.some((n) => n.method === 'session/cancel')).toBe(false)

    // Pending approval is auto-allowed immediately and delivered to the still-running process
    expect(core.getSessionRuntime(sess.id).pendingApprovals).toHaveLength(0)
    await vi.waitFor(() =>
      expect(spawns[0].peer.responses).toContainEqual({
        id: 'perm-pending',
        result: { outcome: { outcome: 'selected', optionId: 'allow' } }
      })
    )

    // Subsequent permission request during the same turn is also auto-approved
    spawns[0].peer.requestPermission('perm-next', 'Edit src/other.ts')
    await vi.waitFor(() =>
      expect(spawns[0].peer.responses).toContainEqual({
        id: 'perm-next',
        result: { outcome: { outcome: 'selected', optionId: 'allow' } }
      })
    )

    // Turn 1 streams output and completes normally
    spawns[0].peer.emitText('hello after turbo upgrade')
    spawns[0].peer.completePrompt('end_turn')
    await turn1

    const messages = core.getSessionMessages(sess.id)
    expect(messages.find((m) => m.role === 'assistant')?.content).toBe('hello after turbo upgrade')
    expect(events.some((e) => e.type === 'error')).toBe(false)

    // Next turn seamlessly respawns with --dangerously-skip-permissions and reloads session
    const turn2 = core.sendPrompt({ sessionId: sess.id, text: 'second turn' })
    await vi.waitFor(() => expect(spawns[1]?.peer.pendingPromptId != null).toBe(true))
    expect(spawns[1].args).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])
    expect(spawns[1].peer.requests.find((r) => r.method === 'session/load')?.params.sessionId).toBe(
      'agy-ext-upgrade'
    )
    spawns[1].peer.emitText('turn 2 output')
    spawns[1].peer.completePrompt('end_turn')
    await turn2
  })

  it('AgyAcpAdapter keeps active turn alive when downgrading from turbo to read-only, enforces read-only lock, and switches back to sandbox on next turn', async () => {
    const spawns: Array<{ args: string[]; peer: InteractiveAgyPeer }> = []
    const agyAdapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: (_cmd, args) => {
          const peer = new InteractiveAgyPeer('agy-ext-downgrade')
          spawns.push({ args: [...args], peer })
          return peer
        },
        ...killStubs
      }
    })

    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-midturn-agy-down-data-'),
      inMemoryDb: true,
      adapters: { agy: agyAdapter }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: makeTempDir('pb-midturn-agy-down-proj-') })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy', mode: 'turbo' })
    const events: UnifiedEvent[] = []
    core.subscribeSessionEvents((env) => {
      if (env.sessionId === sess.id) events.push(env.event)
    })

    const turn1 = core.sendPrompt({ sessionId: sess.id, text: 'start in turbo' })
    await vi.waitFor(() => expect(spawns[0]?.peer.pendingPromptId != null).toBe(true))
    expect(spawns[0].args).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])

    // Downgrade to read-only mid-turn: must NOT kill process, must apply ACP plan mode
    await core.setSessionMode(sess.id, 'read-only')
    expect(spawns).toHaveLength(1)
    expect(spawns[0].peer.kill).not.toHaveBeenCalled()
    expect(spawns[0].peer.notifications.some((n) => n.method === 'session/cancel')).toBe(false)
    expect(
      spawns[0].peer.requests.some((r) => r.method === 'session/set_mode' && r.params.modeId === 'plan')
    ).toBe(true)

    // Subsequent permission request is denied immediately under read-only lock
    spawns[0].peer.requestPermission('perm-ro', 'Edit danger.ts')
    await vi.waitFor(() =>
      expect(spawns[0].peer.responses).toContainEqual({
        id: 'perm-ro',
        result: { outcome: { outcome: 'selected', optionId: 'deny' } }
      })
    )

    spawns[0].peer.emitText('read-only answer preserved')
    spawns[0].peer.completePrompt('end_turn')
    await turn1

    const assistantMsg = core.getSessionMessages(sess.id).find((m) => m.role === 'assistant')
    expect(assistantMsg?.content).toBe('read-only answer preserved')
    expect(events.some((e) => e.type === 'error')).toBe(false)

    // Next turn respawns cleanly with --sandbox
    const turn2 = core.sendPrompt({ sessionId: sess.id, text: 'next turn sandboxed' })
    await vi.waitFor(() => expect(spawns[1]?.peer.pendingPromptId != null).toBe(true))
    expect(spawns[1].args).toEqual(['acp', '--sandbox', '--process-per-session'])
    spawns[1].peer.emitText('sandboxed turn 2')
    spawns[1].peer.completePrompt('end_turn')
    await turn2
  })

  it('CodexAppServerAdapter keeps active turn running on mid-turn downgrade and applies downgraded policy on next turn', async () => {
    const peer = new InteractiveCodexPeer()
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        ...killStubs
      }
    })

    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-midturn-codex-down-data-'),
      inMemoryDb: true,
      adapters: { codex: codexAdapter }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: makeTempDir('pb-midturn-codex-down-proj-') })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'turbo' })
    const events: UnifiedEvent[] = []
    core.subscribeSessionEvents((env) => {
      if (env.sessionId === sess.id) events.push(env.event)
    })

    const turn1 = core.sendPrompt({ sessionId: sess.id, text: 'analyze repo' })
    await vi.waitFor(() => expect(peer.activeTurnId).toBe('codex-turn-1'))

    // Downgrade turbo -> read-only while running: must NOT send turn/interrupt
    await core.setSessionMode(sess.id, 'read-only')
    expect(peer.requests.some((r) => r.method === 'turn/interrupt')).toBe(false)
    expect(
      events.some((e) => e.type === 'warning' && e.message.includes('权限已降级为 read-only'))
    ).toBe(true)

    // Subsequent approval request is auto-declined under read-only
    peer.requestApproval('codex-ro-1', 'Edit file.ts')
    await vi.waitFor(() =>
      expect(peer.responses).toContainEqual({ id: 'codex-ro-1', result: { decision: 'decline' } })
    )

    peer.emitText('codex output kept alive')
    peer.completeTurn('completed')
    await turn1

    const assistantMsg = core.getSessionMessages(sess.id).find((m) => m.role === 'assistant')
    expect(assistantMsg?.content).toBe('codex output kept alive')
    expect(events.some((e) => e.type === 'error')).toBe(false)

    // Next turn sends downgraded readOnly sandboxPolicy & on-request approvalPolicy
    const turn2 = core.sendPrompt({ sessionId: sess.id, text: 'follow-up' })
    await vi.waitFor(() => expect(peer.activeTurnId).toBe('codex-turn-2'))
    const secondTurnStart = peer.requests.filter((r) => r.method === 'turn/start')[1]
    expect(secondTurnStart?.params.approvalPolicy).toBe('on-request')
    expect(secondTurnStart?.params.sandboxPolicy).toEqual({
      type: 'readOnly',
      networkAccess: false
    })
    peer.emitText('second turn output')
    peer.completeTurn('completed')
    await turn2
  })

  it('PatchbayCore adopts concurrent mode downgrade during turn startup instead of aborting launch', async () => {
    const seenModes: string[] = []
    const fakeAdapter: IAgentAdapter = {
      engine: 'codex',
      async ensureSession() {
        return 'ext-startup-1'
      },
      async sendPrompt(params, callbacks) {
        seenModes.push(params.mode)
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-startup' })
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'launched with downgraded mode' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 't-startup',
          stopReason: 'completed'
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-startup-downgrade-data-'),
      inMemoryDb: true,
      adapters: { codex: fakeAdapter }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: makeTempDir('pb-startup-downgrade-proj-') })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'auto' })

    // Pause baseline capture to inject a concurrent downgrade before adapter.sendPrompt is called
    let releaseBaseline!: () => void
    const baselineGate = new Promise<void>((r) => {
      releaseBaseline = r
    })
    const turnBaselines = (
      core as unknown as {
        turnBaselines: { begin: (sid: string, p: unknown, c: () => boolean) => Promise<void> }
      }
    ).turnBaselines
    const origBegin = turnBaselines.begin.bind(turnBaselines)
    vi.spyOn(turnBaselines, 'begin').mockImplementation(async (sid, p, cancelled) => {
      await baselineGate
      return origBegin(sid, p, cancelled)
    })

    const turnPromise = core.sendPrompt({ sessionId: sess.id, text: 'hello' })
    await new Promise((r) => setTimeout(r, 20))
    await core.setSessionMode(sess.id, 'read-only')
    releaseBaseline()
    await turnPromise

    expect(seenModes).toEqual(['read-only'])
    expect(core.getSessionMessages(sess.id).find((m) => m.role === 'assistant')?.content).toBe(
      'launched with downgraded mode'
    )
  })

  it('sendPrompt does not clobber a concurrent setMode that arrived during ensureSession handshake', async () => {
    // 1. Codex handshake race
    const codexPeer = new InteractiveCodexPeer(40)
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: { spawnFn: () => codexPeer, ...killStubs }
    })
    const codexTurn = codexAdapter.sendPrompt(
      { sessionId: 'c-race', cwd: process.cwd(), text: 'hi', mode: 'approve-edits', model: null },
      { onEvent: () => {} }
    )
    await new Promise((r) => setTimeout(r, 10))
    await codexAdapter.setMode('c-race', 'turbo')
    await vi.waitFor(() => expect(codexPeer.activeTurnId).toBe('codex-turn-1'))
    const turnStart = codexPeer.requests.find((r) => r.method === 'turn/start')
    expect(turnStart?.params.approvalPolicy).toBe('never')
    expect(turnStart?.params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
    codexPeer.completeTurn('completed')
    await codexTurn
    await codexAdapter.disposeAll()

    // 2. Agy handshake race
    const agySpawns: Array<{ args: string[]; peer: InteractiveAgyPeer }> = []
    const agyAdapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: (_cmd, args) => {
          const peer = new InteractiveAgyPeer('agy-race-ext', agySpawns.length === 0 ? 40 : 0)
          agySpawns.push({ args: [...args], peer })
          return peer
        },
        ...killStubs
      }
    })
    const agyTurn = agyAdapter.sendPrompt(
      { sessionId: 'a-race', cwd: process.cwd(), text: 'hi', mode: 'read-only', model: null },
      { onEvent: () => {} }
    )
    await new Promise((r) => setTimeout(r, 10))
    await agyAdapter.setMode('a-race', 'turbo')
    await vi.waitFor(() => expect(agySpawns[1]?.peer.pendingPromptId != null).toBe(true))
    expect(agySpawns[1].args).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--process-per-session'
    ])
    // Must NOT have reverted ACP mode back to 'plan' after converging to 'turbo'
    const modeCallsOnTurboPeer = agySpawns[1].peer.requests
      .filter((r) => r.method === 'session/set_mode')
      .map((r) => r.params.modeId)
    expect(modeCallsOnTurboPeer).toEqual(['default'])
    agySpawns[1].peer.completePrompt('end_turn')
    await agyTurn
    await agyAdapter.disposeAll()
  })
})
