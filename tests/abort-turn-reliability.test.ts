import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { EventEnvelope, UnifiedEvent } from '@shared/events'
import type { ChatMessage, Session, SessionRuntimeState } from '@shared/types'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import type { IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { createChatStore, type ChatStoreDeps } from '../src/renderer/utils/chatStoreFactory'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (err: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class ScriptedRpcChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 54321
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly incoming: JsonRpcMessage[] = []
  readonly promptReceived = deferred<JsonRpcMessage>()
  readonly initReceived = deferred<JsonRpcMessage>()

  constructor(
    private readonly opts: {
      holdInit?: boolean
      holdStart?: boolean
      holdInterrupt?: boolean
    } = {}
  ) {
    super()
    let buffer = ''
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        this.incoming.push(msg)
        if (msg.method === 'initialize') {
          this.initReceived.resolve(msg)
          if (!this.opts.holdInit) {
            this.reply(msg, { protocolVersion: 1 })
          }
          continue
        }
        if (msg.method === 'session/prompt' || msg.method === 'turn/start') {
          this.promptReceived.resolve(msg)
          if (msg.method === 'turn/start' && !this.opts.holdStart) {
            this.reply(msg, { turn: { id: 'turn-1' } })
          }
          continue
        }
        if (msg.method === 'turn/interrupt') {
          if (!this.opts.holdInterrupt) {
            this.reply(msg, {})
          }
          continue
        }
        if (msg.id !== undefined && msg.method) {
          this.reply(msg, { sessionId: 'ext-1', thread: { id: 'ext-1' } })
        }
      }
    })
  }

  send(message: JsonRpcMessage): void {
    this.stdout.write(JSON.stringify(message) + '\n')
  }

  reply(request: JsonRpcMessage, result: unknown): void {
    this.send({ id: request.id, result })
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code
    this.emit('exit', code, signal)
  }

  kill = vi.fn(() => {
    this.exit(null, 'SIGKILL')
    return true
  })
}

function makeChatDeps(
  overrides: Partial<ChatStoreDeps['transport']> = {},
  refreshWorkspace = vi.fn(async () => {})
): ChatStoreDeps {
  const defaultRuntime = (sessionId: string): SessionRuntimeState => ({
    sessionId,
    models: [],
    pendingApprovals: [],
    hasActiveTurn: false,
    rateLimit: undefined,
    recoverableError: null
  })
  return {
    transport: {
      getSessionMessages: async () => [],
      getSessionRuntime: async (sid) => defaultRuntime(sid),
      getSessionUsageSummary: async (sid) => ({
        sessionId: sid,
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
      }),
      sendPrompt: async () => {},
      setSessionMode: async () => ({}) as Session,
      respondApproval: async () => {},
      abortTurn: async () => {},
      resumeSession: async (sid) => defaultRuntime(sid),
      triggerCompact: async () => {},
      ...overrides
    },
    refreshWorkspace
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Abort turn reliability regressions', () => {
  describe('AgyAcpAdapter abort hardening', () => {
    it('force-kills an unresponsive agy process after abortGraceMs without emitting a crash error', async () => {
      vi.useFakeTimers()
      const child = new ScriptedRpcChild()
      const killTree = vi.fn(async (_pid, fallback?: () => void) => {
        fallback?.()
      })
      const adapter = new AgyAcpAdapter({
        abortGraceMs: 250,
        clientOptions: {
          spawnFn: () => child,
          killProcessTree: killTree,
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => adapter.disposeAll())

      const events: UnifiedEvent[] = []
      const turnOutcome = adapter
        .sendPrompt(
          { sessionId: 's-agy-hung', cwd: os.tmpdir(), text: 'run forever', mode: 'turbo' },
          { onEvent: (_sid, ev) => events.push(ev) }
        )
        .then(
          () => 'resolved',
          (err: Error) => err
        )

      await child.promptReceived.promise
      await adapter.abortTurn('s-agy-hung')
      expect(child.incoming.some((m) => m.method === 'session/cancel')).toBe(true)
      expect(killTree).not.toHaveBeenCalled()

      // CLI ignores session/cancel; once abortGraceMs expires the process tree MUST be killed
      await vi.advanceTimersByTimeAsync(260)
      expect(killTree).toHaveBeenCalledTimes(1)
      expect(await turnOutcome).toBeInstanceOf(Error)
      expect(events.filter((e) => e.type === 'error')).toEqual([])
      expect(adapter.getRuntimeStats().liveSessions).toBe(0)
    })

    it('cancels an in-flight cold-start process immediately on abortTurn and resolves sendPrompt cleanly', async () => {
      const child = new ScriptedRpcChild({ holdInit: true })
      const killTree = vi.fn(async (_pid, fallback?: () => void) => {
        fallback?.()
      })
      const adapter = new AgyAcpAdapter({
        clientOptions: {
          spawnFn: () => child,
          killProcessTree: killTree,
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => adapter.disposeAll())

      const events: UnifiedEvent[] = []
      const sendPromise = adapter.sendPrompt(
        { sessionId: 's-agy-cold', cwd: os.tmpdir(), text: 'cold start', mode: 'auto' },
        { onEvent: (_sid, ev) => events.push(ev) }
      )
      await child.initReceived.promise

      await adapter.abortTurn('s-agy-cold')
      await sendPromise

      expect(killTree).toHaveBeenCalledTimes(1)
      expect(events.filter((e) => e.type === 'error')).toEqual([])
    })

    it('rejects late permission requests after abortTurn even in turbo mode (never auto-approves)', async () => {
      const child = new ScriptedRpcChild()
      const adapter = new AgyAcpAdapter({
        abortGraceMs: 10_000,
        clientOptions: {
          spawnFn: () => child,
          killProcessTree: async (_pid, fallback) => fallback?.(),
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => adapter.disposeAll())

      const events: UnifiedEvent[] = []
      const sendPromise = adapter
        .sendPrompt(
          { sessionId: 's-agy-turbo', cwd: os.tmpdir(), text: 'turbo edit', mode: 'turbo' },
          { onEvent: (_sid, ev) => events.push(ev) }
        )
        .catch(() => {})
      const promptReq = await child.promptReceived.promise

      await adapter.abortTurn('s-agy-turbo')

      // CLI still sends a permission request before exiting -> MUST reply cancelled, NOT selected/allow
      child.send({
        id: 901,
        method: 'session/request_permission',
        params: {
          toolCall: { kind: 'edit', title: 'Write file' },
          options: [{ kind: 'allow_once', optionId: 'allow-1' }]
        }
      })

      await vi.waitFor(() => {
        expect(child.incoming).toContainEqual(
          expect.objectContaining({ id: 901, result: { outcome: { outcome: 'cancelled' } } })
        )
      })
      expect(events.some((e) => e.type === 'approval.request')).toBe(false)

      child.reply(promptReq, { stopReason: 'cancelled' })
      await sendPromise
    })
  })

  describe('CodexAppServerAdapter abort hardening', () => {
    it('force-kills an unresponsive codex process after abortGraceMs when turn/completed never arrives', async () => {
      vi.useFakeTimers()
      const child = new ScriptedRpcChild()
      const killTree = vi.fn(async (_pid, fallback?: () => void) => {
        fallback?.()
      })
      const adapter = new CodexAppServerAdapter({
        abortGraceMs: 250,
        clientOptions: {
          spawnFn: () => child,
          killProcessTree: killTree,
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => adapter.disposeAll())

      const events: UnifiedEvent[] = []
      const turnOutcome = adapter
        .sendPrompt(
          { sessionId: 's-cdx-hung', cwd: os.tmpdir(), text: 'run forever', mode: 'turbo' },
          { onEvent: (_sid, ev) => events.push(ev) }
        )
        .then(
          () => 'resolved',
          (err: Error) => err
        )

      await child.promptReceived.promise
      // Allow turn/start reply to settle so activeTurnId is populated
      await vi.advanceTimersByTimeAsync(10)

      await adapter.abortTurn('s-cdx-hung')
      expect(child.incoming.some((m) => m.method === 'turn/interrupt')).toBe(true)
      expect(killTree).not.toHaveBeenCalled()

      // CLI acknowledged turn/interrupt but never emitted turn/completed -> killed after abortGraceMs
      await vi.advanceTimersByTimeAsync(260)
      expect(killTree).toHaveBeenCalledTimes(1)
      expect(await turnOutcome).toBeInstanceOf(Error)
      expect(events.filter((e) => e.type === 'error')).toEqual([])
      expect(adapter.getRuntimeStats().liveSessions).toBe(0)
    })

    it('cancels an in-flight codex cold-start immediately on abortTurn and declines late turbo approvals', async () => {
      const coldChild = new ScriptedRpcChild({ holdInit: true })
      const killCold = vi.fn(async (_pid, fallback?: () => void) => {
        fallback?.()
      })
      const coldAdapter = new CodexAppServerAdapter({
        clientOptions: {
          spawnFn: () => coldChild,
          killProcessTree: killCold,
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => coldAdapter.disposeAll())

      const coldSend = coldAdapter.sendPrompt(
        { sessionId: 's-cdx-cold', cwd: os.tmpdir(), text: 'cold', mode: 'auto' },
        { onEvent: () => {} }
      )
      await coldChild.initReceived.promise
      await coldAdapter.abortTurn('s-cdx-cold')
      await coldSend
      expect(killCold).toHaveBeenCalledTimes(1)

      // Late turbo approval + delayed turn/started after abortTurn
      const child = new ScriptedRpcChild({ holdStart: true })
      const adapter = new CodexAppServerAdapter({
        abortGraceMs: 10_000,
        clientOptions: {
          spawnFn: () => child,
          killProcessTree: async (_pid, fallback) => fallback?.(),
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => adapter.disposeAll())

      const events: UnifiedEvent[] = []
      const turnPromise = adapter
        .sendPrompt(
          { sessionId: 's-cdx-turbo', cwd: os.tmpdir(), text: 'turbo', mode: 'turbo' },
          { onEvent: (_sid, ev) => events.push(ev) }
        )
        .catch(() => {})
      const startReq = await child.promptReceived.promise
      await adapter.abortTurn('s-cdx-turbo')

      // Delayed turn/started notification arrives after abort -> MUST NOT emit turn.started, MUST send turn/interrupt
      child.send({ method: 'turn/started', params: { turn: { id: 'late-turn' } } })
      await vi.waitFor(() => {
        expect(child.incoming).toContainEqual(
          expect.objectContaining({
            method: 'turn/interrupt',
            params: { threadId: 'ext-1', turnId: 'late-turn' }
          })
        )
      })
      expect(events.some((e) => e.type === 'turn.started')).toBe(false)

      // Late command approval in turbo mode -> MUST reply decline, NOT accept
      child.send({
        id: 777,
        method: 'item/commandExecution/requestApproval',
        params: { command: 'rm -rf temp' }
      })
      await vi.waitFor(() => {
        expect(child.incoming).toContainEqual(
          expect.objectContaining({ id: 777, result: { decision: 'decline' } })
        )
      })
      expect(events.some((e) => e.type === 'approval.request')).toBe(false)

      child.reply(startReq, { turn: { id: 'late-turn' } })
      child.send({ method: 'turn/completed', params: { turn: { id: 'late-turn', status: 'interrupted' } } })
      await turnPromise
    })
  })

  describe('TurnExecutionService immediate UI release on abortTurn', () => {
    it('releases activeTurns, marks session idle, and emits turn.completed before slow adapter.abortTurn finishes', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-abort-fast-data-'))
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-abort-fast-proj-'))
      const promptStarted = deferred()
      const releasePrompt = deferred()
      const releaseAdapterAbort = deferred()

      const adapter: IAgentAdapter = {
        engine: 'codex',
        async ensureSession() {
          return 'ext-fast'
        },
        async sendPrompt(params, callbacks) {
          callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-fast' })
          callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'partial reply' })
          promptStarted.resolve()
          await releasePrompt.promise
        },
        async setMode() {},
        async respondApproval() {},
        async abortTurn() {
          await releaseAdapterAbort.promise
          releasePrompt.resolve()
        },
        async compactSession() {
          return { method: 'mock' }
        },
        async closeSession() {},
        async disposeAll() {}
      }

      const core = new PatchbayCore({ dataRoot: root, inMemoryDb: true, adapters: { codex: adapter } })
      onTestFinished(async () => {
        await core.dispose()
        fs.rmSync(root, { recursive: true, force: true })
        fs.rmSync(projectRoot, { recursive: true, force: true })
      })

      const project = core.createProject({ rootPath: projectRoot, name: 'FastAbortProj' })
      const session = core.createSession({ projectId: project.id, engine: 'codex' })
      const events: EventEnvelope[] = []
      core.subscribeSessionEvents((env) => events.push(env))

      const sendPromise = core.sendPrompt({ sessionId: session.id, text: 'hello' })
      await promptStarted.promise

      // Start abortTurn while adapter.abortTurn is still blocked
      const abortPromise = core.abortTurn(session.id)

      // Even BEFORE adapter.abortTurn finishes, turn is already released and turn.completed emitted!
      expect(core.getSessionRuntime(session.id).hasActiveTurn).toBe(false)
      expect(core.repo.getSession(session.id)?.status).toBe('idle')
      expect(
        events.some(
          (e) =>
            e.event.type === 'turn.completed' && e.event.stopReason === 'cancelled'
        )
      ).toBe(true)

      // Concurrent sendPrompt is still safely fenced until adapter teardown finishes
      await expect(core.sendPrompt({ sessionId: session.id, text: 'too soon' })).rejects.toThrow(
        /正在中止上一回合/
      )

      releaseAdapterAbort.resolve()
      await Promise.all([abortPromise, sendPromise])

      // Partial output was persisted cleanly and only one turn.completed was emitted
      expect(events.filter((e) => e.event.type === 'turn.completed')).toHaveLength(1)
      const persisted = core.getSessionMessages(session.id)
      expect(persisted.some((m) => m.role === 'assistant' && m.content === 'partial reply')).toBe(true)
    })
  })

  describe('chatStoreFactory abort/loadSession & in-flight sendPrompt races', () => {
    it('prevents a stale in-flight loadSession (hasActiveTurn=true) from flipping sendingBySession back to true after abortTurn', async () => {
      const loadGate = deferred<ChatMessage[]>()
      const store = createChatStore(
        makeChatDeps({
          getSessionMessages: () => loadGate.promise,
          getSessionRuntime: async (sid) => ({
            sessionId: sid,
            models: [],
            pendingApprovals: [],
            hasActiveTurn: true,
            rateLimit: undefined,
            recoverableError: null
          })
        })
      )

      store.setState({ sendingBySession: { s1: true } })

      // Start loadSession right after sendPrompt while backend still reports hasActiveTurn=true
      const loadPromise = store.getState().loadSession('s1')

      // User clicks Stop while loadSession is still in flight
      await store.getState().abortTurn('s1')
      expect(store.getState().sendingBySession.s1).toBe(false)

      // Stale loadSession resolves with hasActiveTurn=true -> MUST NOT flip sendingBySession back to true!
      loadGate.resolve([{ id: 'u1', sessionId: 's1', role: 'user', content: 'hi', createdAt: 1 }])
      await loadPromise

      expect(store.getState().sendingBySession.s1).toBe(false)
    })

    it('catches abortTurn racing ahead of in-flight sendPrompt and automatically aborts the newly-started turn', async () => {
      const sendGate = deferred<void>()
      let backendActiveTurn = false
      const abortSpy = vi.fn(async () => {
        if (backendActiveTurn) {
          backendActiveTurn = false
        }
      })
      const store = createChatStore(
        makeChatDeps({
          sendPrompt: async () => {
            await sendGate.promise
            // Simulate backend receiving sendPrompt AFTER the first abortTurn arrived
            backendActiveTurn = true
          },
          abortTurn: abortSpy,
          getSessionRuntime: async (sid) => ({
            sessionId: sid,
            models: [],
            pendingApprovals: [],
            hasActiveTurn: backendActiveTurn,
            rateLimit: undefined,
            recoverableError: null
          })
        })
      )

      // User clicks Send
      const sendPromise = store.getState().sendPrompt({ sessionId: 's1', text: 'stop me fast' })
      expect(store.getState().sendingBySession.s1).toBe(true)

      // User immediately clicks Stop BEFORE sendPrompt even reaches backend
      await store.getState().abortTurn('s1')
      expect(abortSpy).toHaveBeenCalledTimes(1)
      expect(store.getState().sendingBySession.s1).toBe(false)

      // Now sendPrompt arrives at backend and starts the turn -> store detects abortVersion mismatch & aborts it
      sendGate.resolve()
      const ok = await sendPromise

      expect(ok).toBe(true)
      expect(abortSpy).toHaveBeenCalledTimes(2)
      expect(backendActiveTurn).toBe(false)
      expect(store.getState().sendingBySession.s1).toBe(false)
    })

    it('does NOT let a stale aborted Send A compensation-abort a newer live Send B', async () => {
      const sendAGate = deferred<void>()
      let sendCount = 0
      let backendActiveTurn = false
      const abortSpy = vi.fn(async () => {
        backendActiveTurn = false
      })
      const store = createChatStore(
        makeChatDeps({
          sendPrompt: async () => {
            sendCount += 1
            if (sendCount === 1) {
              await sendAGate.promise
              return
            }
            backendActiveTurn = true
          },
          abortTurn: abortSpy,
          getSessionRuntime: async (sid) => ({
            sessionId: sid,
            models: [],
            pendingApprovals: [],
            hasActiveTurn: backendActiveTurn,
            rateLimit: undefined,
            recoverableError: null
          })
        })
      )

      const pA = store.getState().sendPrompt({ sessionId: 's1', text: 'turn A' })
      await store.getState().abortTurn('s1')
      expect(abortSpy).toHaveBeenCalledTimes(1)

      // User starts a new Turn B while Send A's IPC is still returning
      const pB = store.getState().sendPrompt({ sessionId: 's1', text: 'turn B' })
      await pB
      expect(backendActiveTurn).toBe(true)
      expect(store.getState().sendingBySession.s1).toBe(true)

      // Stale Send A now resolves -> MUST NOT abort Turn B or clear Turn B's sending state!
      sendAGate.resolve()
      await pA
      expect(abortSpy).toHaveBeenCalledTimes(1)
      expect(backendActiveTurn).toBe(true)
      expect(store.getState().sendingBySession.s1).toBe(true)
    })
  })

  describe('Cross-turn isolation & cold-start retry after abort', () => {
    it('isolates a stuck aborted agy process on resend and allows immediate cold-start retry after abort', async () => {
      const child1 = new ScriptedRpcChild({ holdInit: true })
      const child2 = new ScriptedRpcChild()
      const child3 = new ScriptedRpcChild()
      const spawnFn = vi
        .fn()
        .mockReturnValueOnce(child1)
        .mockReturnValueOnce(child2)
        .mockReturnValueOnce(child3)
      const killTree = vi.fn(async (_pid, fallback?: () => void) => {
        fallback?.()
      })
      const adapter = new AgyAcpAdapter({
        abortGraceMs: 10_000,
        clientOptions: {
          spawnFn,
          killProcessTree: killTree,
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => adapter.disposeAll())

      // 1. Cold-start abort clears ensuringSessions so immediate Turn 2 spawns a fresh child instead of reusing doomed init
      const coldP = adapter.sendPrompt(
        { sessionId: 's-iso', cwd: os.tmpdir(), text: 'cold', mode: 'auto' },
        { onEvent: () => {} }
      )
      await child1.initReceived.promise
      await adapter.abortTurn('s-iso')

      // Immediately launch Turn 2 before coldP finishes unwinding
      const turn2 = adapter.sendPrompt(
        { sessionId: 's-iso', cwd: os.tmpdir(), text: 'turn 2', mode: 'auto' },
        { onEvent: () => {} }
      )
      await coldP
      await child2.promptReceived.promise
      expect(spawnFn).toHaveBeenCalledTimes(2)

      // 2. Abort Turn 2 (child2 ignores session/cancel), then immediately start Turn 3 -> child2 MUST be killed & replaced by child3
      await adapter.abortTurn('s-iso')
      const turn3 = adapter.sendPrompt(
        { sessionId: 's-iso', cwd: os.tmpdir(), text: 'turn 3', mode: 'auto' },
        { onEvent: () => {} }
      )
      const req3 = await child3.promptReceived.promise
      expect(spawnFn).toHaveBeenCalledTimes(3)
      expect(killTree).toHaveBeenCalledTimes(2)
      child3.reply(req3, { stopReason: 'end_turn' })
      await turn3
      await turn2.catch(() => {})
    })

    it('keeps Codex grace-kill active when turn/completed arrives before a hung turn/start RPC settles, and never lets stale turn/start kill Turn B', async () => {
      vi.useFakeTimers()
      const child = new ScriptedRpcChild({ holdStart: true })
      const killTree = vi.fn(async (_pid, fallback?: () => void) => {
        fallback?.()
      })
      const adapter = new CodexAppServerAdapter({
        abortGraceMs: 250,
        clientOptions: {
          spawnFn: () => child,
          killProcessTree: killTree,
          killProcessTreeSync: (_pid, fallback) => fallback?.()
        }
      })
      onTestFinished(() => adapter.disposeAll())

      const outcome = adapter
        .sendPrompt(
          { sessionId: 's-cdx-hung-start', cwd: os.tmpdir(), text: 'hung start', mode: 'auto' },
          { onEvent: () => {} }
        )
        .then(
          () => 'resolved',
          (err: Error) => err
        )
      await child.promptReceived.promise
      await adapter.abortTurn('s-cdx-hung-start')

      // turn/started + turn/completed arrive, but turn/start RPC itself never responds
      child.send({ method: 'turn/started', params: { turn: { id: 't-early' } } })
      child.send({ method: 'turn/completed', params: { turn: { id: 't-early', status: 'interrupted' } } })

      // Grace timer MUST still reap the hung turn/start RPC instead of leaking forever
      await vi.advanceTimersByTimeAsync(300)
      expect(killTree).toHaveBeenCalledTimes(1)
      expect(await outcome).toBeInstanceOf(Error)
    })
  })

  describe('PromptComposer stop button lock guard', () => {
    it('always resets aborting in finally and on active session switch', () => {
      const src = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/PromptComposer.tsx'),
        'utf8'
      )
      expect(src).toMatch(/useEffect\(\(\)\s*=>\s*\{\s*setAborting\(false\)\s*\},\s*\[session\.id\]\)/)
      expect(src).toMatch(/handleAbortClick[\s\S]*finally\s*\{\s*setAborting\(false\)\s*\}/)
    })
  })
})
