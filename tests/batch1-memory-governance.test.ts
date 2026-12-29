import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope, UnifiedEvent } from '@shared/events'
import type { SessionRuntimeState } from '@shared/types'
import { EventRingBuffer } from '@core/adapters/EventRingBuffer'
import { SharedIdleRuntimePool } from '@core/adapters/IdleRuntimeReaper'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import { WorkBuddyAcpAdapter } from '@core/adapters/workbuddy/WorkBuddyAcpAdapter'
import type { WorkBuddyLaunchSpec } from '@core/adapters/workbuddy/workbuddyCliLocator'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { createChatStore, type ChatStoreDeps } from '../src/renderer/utils/chatStoreFactory'

const STANDALONE_WORKBUDDY_SPEC: WorkBuddyLaunchSpec = {
  command: 'codebuddy',
  argsPrefix: [],
  acpArgs: ['--acp', '--acp-transport', 'stdio'],
  versionArgs: ['--version'],
  env: { CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' },
  displayPath: 'C:\\bin\\codebuddy.exe',
  variant: 'standalone',
  source: 'path'
}

let nextPid = 70_000

class FakeRpcChild extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = nextPid++
  exitCode: number | null = null
  killed = false
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly incoming: JsonRpcMessage[] = []

  constructor(private readonly onRpc: (msg: JsonRpcMessage, child: FakeRpcChild) => void) {
    super()
    let buf = ''
    this.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        this.incoming.push(msg)
        this.onRpc(msg, this)
      }
    })
  }

  send(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  reply(req: JsonRpcMessage, result: unknown): void {
    this.send({ jsonrpc: '2.0', id: req.id, result })
  }

  replyError(req: JsonRpcMessage, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id: req.id, error: { code, message } })
  }

  kill(): boolean {
    this.killed = true
    if (this.exitCode === null) {
      this.exitCode = 0
      this.stdout.end()
      this.stderr.end()
      this.emit('exit', 0, null)
    }
    return true
  }
}

function makeDefaultAcpChild(
  onPrompt?: (msg: JsonRpcMessage, child: FakeRpcChild) => void
): FakeRpcChild {
  return new FakeRpcChild((msg, child) => {
    if (msg.method === 'initialize') {
      child.reply(msg, { protocolVersion: 1 })
      return
    }
    if (msg.method === 'session/new' || msg.method === 'session/load') {
      child.reply(msg, { sessionId: `ext-${child.pid}` })
      return
    }
    if (msg.method === 'session/prompt') {
      if (onPrompt) {
        onPrompt(msg, child)
      } else {
        child.reply(msg, { stopReason: 'end_turn' })
      }
      return
    }
    if (msg.id !== undefined && msg.method) {
      child.reply(msg, {})
    }
  })
}

function makeDefaultCodexChild(
  onTurnStart?: (msg: JsonRpcMessage, child: FakeRpcChild) => void
): FakeRpcChild {
  return new FakeRpcChild((msg, child) => {
    if (msg.method === 'initialize') {
      child.reply(msg, { userAgent: 'codex-test' })
      return
    }
    if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
      child.reply(msg, { thread: { id: `thread-${child.pid}` } })
      return
    }
    if (msg.method === 'turn/start') {
      if (onTurnStart) {
        onTurnStart(msg, child)
      } else {
        child.reply(msg, { turn: { id: `turn-${child.pid}` } })
        queueMicrotask(() => {
          child.send({
            method: 'turn/completed',
            params: {
              threadId: `thread-${child.pid}`,
              turn: { id: `turn-${child.pid}`, status: 'completed' }
            }
          })
        })
      }
      return
    }
    if (msg.id !== undefined && msg.method) {
      child.reply(msg, {})
    }
  })
}

function noopCallbacks(): AgentAdapterCallbacks {
  return {
    onEvent: () => {},
    onExternalSessionId: () => {}
  }
}

function makeEnv(
  sessionId: string,
  seq: number,
  event: UnifiedEvent,
  timestamp = 1_700_000_000_000 + seq * 10
): EventEnvelope {
  return { sessionId, seq, timestamp, event }
}

describe('Batch 1 Memory Governance', () => {
  const tempDirs: string[] = []
  const cores: PatchbayCore[] = []

  afterEach(async () => {
    for (const core of cores.splice(0)) {
      await core.dispose().catch(() => {})
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('EventRingBuffer cross-session LRU & byte budget', () => {
    it('evicts oldest idle sessions beyond maxSessions while keeping seq monotonic', () => {
      const ring = new EventRingBuffer(50, { maxSessions: 2, maxTotalBytes: Infinity })

      ring.push('s1', { type: 'text.delta', text: 'one' })
      ring.push('s1', { type: 'text.delta', text: 'two' })
      ring.push('s2', { type: 'text.delta', text: 'a' })
      // Touch s1 so s2 becomes the oldest idle session
      ring.push('s1', { type: 'text.delta', text: 'three' })
      ring.push('s3', { type: 'text.delta', text: 'x' })

      const stats = ring.getStats()
      expect(stats.bufferedSessions).toBe(2)
      expect(stats.trackedSeqSessions).toBe(3)

      // s2 was evicted from buffer, but its seq counter stays monotonic and replay reports truncated
      expect(ring.getLastSeq('s2')).toBe(1)
      expect(ring.replayWithMeta('s2', 0)).toEqual({
        events: [],
        oldestSeq: null,
        latestSeq: 1,
        truncated: true
      })
      const nextS2 = ring.push('s2', { type: 'text.delta', text: 'b' })
      expect(nextS2.seq).toBe(2)
      // Pushing s2 now evicted s1 (oldest of {s1, s3})
      expect(ring.getLastSeq('s1')).toBe(3)
      expect(ring.replayWithMeta('s1', 0).truncated).toBe(true)
    })

    it('enforces maxTotalBytes across sessions and within a single large session', () => {
      const ring = new EventRingBuffer(100, { maxSessions: 10, maxTotalBytes: 2048 })

      ring.push('s1', { type: 'text.delta', text: 'a'.repeat(400) }) // ~960B
      ring.push('s2', { type: 'text.delta', text: 'b'.repeat(400) }) // ~960B
      expect(ring.getStats().bufferedSessions).toBe(2)

      // Pushing large payload to s3 evicts s1 (and s2 if needed) to stay within budget
      ring.push('s3', { type: 'text.delta', text: 'c'.repeat(700) }) // ~1560B
      expect(ring.getStats().totalEstimatedBytes).toBeLessThanOrEqual(2048)
      expect(ring.replayWithMeta('s1', 0).truncated).toBe(true)

      // Even within a single huge session, oldest events are dropped while keeping the latest event
      ring.push('s3', { type: 'text.delta', text: 'd'.repeat(1200) }) // >2048B alone
      const s3Meta = ring.replayWithMeta('s3', 0)
      expect(s3Meta.events).toHaveLength(1)
      expect(s3Meta.events[0]!.seq).toBe(2)
      expect(s3Meta.truncated).toBe(true)

      ring.clearSession('s3')
      expect(ring.getStats().totalEvents).toBe(0)
      expect(ring.getStats().totalEstimatedBytes).toBe(0)

      // Malformed/partial event payloads never throw during byte estimation
      const malformed = ring.push('s4', { type: 'text.delta', text: undefined } as unknown as UnifiedEvent)
      expect(malformed.seq).toBe(1)
      expect(ring.getStats().totalEstimatedBytes).toBeGreaterThan(0)
    })
  })

  describe('SharedIdleRuntimePool & cross-engine adapter cleanup', () => {
    it('enforces a shared global idle subprocess cap across Agy, Codex, and WorkBuddy', async () => {
      let clock = 1_000
      const pool = new SharedIdleRuntimePool({ maxGlobalIdleSessions: 2 })
      const agyChildren: FakeRpcChild[] = []
      const codexChildren: FakeRpcChild[] = []
      const wbChildren: FakeRpcChild[] = []
      const killedPids: number[] = []
      const trackKill = async (pid?: number | null) => {
        if (pid) killedPids.push(pid)
      }

      const agy = new AgyAcpAdapter({
        maxIdleSessions: 3,
        idleSessionTtlMs: 600_000,
        idleClock: () => clock,
        sharedIdlePool: pool,
        clientOptions: {
          spawnFn: () => {
            const c = makeDefaultAcpChild()
            agyChildren.push(c)
            return c
          },
          killProcessTree: trackKill,
          killProcessTreeSync: () => {}
        }
      })

      const codex = new CodexAppServerAdapter({
        maxIdleSessions: 3,
        idleSessionTtlMs: 600_000,
        idleClock: () => clock,
        sharedIdlePool: pool,
        clientOptions: {
          spawnFn: () => {
            const c = makeDefaultCodexChild()
            codexChildren.push(c)
            return c
          },
          killProcessTree: trackKill,
          killProcessTreeSync: () => {}
        }
      })

      const workbuddy = new WorkBuddyAcpAdapter({
        maxIdleSessions: 3,
        idleSessionTtlMs: 600_000,
        idleClock: () => clock,
        sharedIdlePool: pool,
        resolveCli: () => STANDALONE_WORKBUDDY_SPEC,
        clientOptions: {
          spawnFn: () => {
            const c = makeDefaultAcpChild()
            wbChildren.push(c)
            return c
          },
          killProcessTree: trackKill,
          killProcessTreeSync: () => {}
        }
      })

      try {
        await agy.ensureSession({ sessionId: 'agy-1', cwd: process.cwd(), mode: 'auto' }, noopCallbacks())
        clock += 100
        await codex.ensureSession({ sessionId: 'codex-1', cwd: process.cwd(), mode: 'auto' }, noopCallbacks())
        clock += 100
        // Starting WorkBuddy 3rd idle session exceeds global cap=2, immediately evicting oldest (agy-1)
        await workbuddy.ensureSession({ sessionId: 'wb-1', cwd: process.cwd(), mode: 'auto' }, noopCallbacks())
        await new Promise((r) => setTimeout(r, 15))

        expect(agy.getRuntimeStats().liveSessions).toBe(0)
        expect(agy.getRuntimeStats().liveClients).toBe(0)
        expect(killedPids).toContain(agyChildren[0]!.pid)
        expect(codex.getRuntimeStats().liveSessions).toBe(1)
        expect(workbuddy.getRuntimeStats().liveSessions).toBe(1)

        // Starting another Agy session now evicts codex-1 (oldest remaining) while keeping wb-1 + agy-2
        clock += 100
        await agy.ensureSession({ sessionId: 'agy-2', cwd: process.cwd(), mode: 'auto' }, noopCallbacks())
        await new Promise((r) => setTimeout(r, 15))

        expect(codex.getRuntimeStats().liveSessions).toBe(0)
        expect(codex.getRuntimeStats().liveClients).toBe(0)
        expect(killedPids).toContain(codexChildren[0]!.pid)
        expect(workbuddy.getRuntimeStats().liveSessions).toBe(1)
        expect(agy.getRuntimeStats().liveSessions).toBe(1)
      } finally {
        await Promise.all([agy.disposeAll(), codex.disposeAll(), workbuddy.disposeAll()])
        pool.clear()
      }
    })

    it('sweeps idle WorkBuddy sessions, clears toolMutations post-turn, and kills processes in disposeAllSync', async () => {
      let clock = 5_000
      const killSyncPids: number[] = []
      const wb = new WorkBuddyAcpAdapter({
        maxIdleSessions: 1,
        idleSessionTtlMs: 600_000,
        idleClock: () => clock,
        resolveCli: () => STANDALONE_WORKBUDDY_SPEC,
        clientOptions: {
          spawnFn: () =>
            makeDefaultAcpChild((msg, child) => {
              // Emit a tool_call update before completing so runtime.toolMutations gets populated
              child.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: `ext-${child.pid}`,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'call-wb-1',
                    kind: 'edit',
                    title: 'Edit file',
                    locations: [{ path: 'src/demo.ts' }]
                  }
                }
              })
              child.reply(msg, { stopReason: 'end_turn' })
            }),
          killProcessTree: async () => {},
          killProcessTreeSync: (pid) => {
            if (pid) killSyncPids.push(pid)
          }
        }
      })

      await wb.sendPrompt(
        { sessionId: 'wb-a', cwd: process.cwd(), mode: 'auto', text: 'hello' },
        noopCallbacks()
      )
      const rtA = (wb as unknown as { sessions: Map<string, { toolMutations: Map<string, unknown> }> })
        .sessions.get('wb-a')
      expect(rtA).toBeDefined()
      // Post-turn cleanup cleared toolMutations immediately
      expect(rtA!.toolMutations.size).toBe(0)

      clock += 100
      await wb.sendPrompt(
        { sessionId: 'wb-b', cwd: process.cwd(), mode: 'auto', text: 'world' },
        noopCallbacks()
      )
      await Promise.resolve()
      // maxIdleSessions=1 swept wb-a automatically
      expect(wb.getRuntimeStats().liveSessions).toBe(1)

      wb.disposeAllSync()
      expect(wb.getRuntimeStats().liveSessions).toBe(0)
      expect(wb.getRuntimeStats().liveClients).toBe(0)
      expect(killSyncPids.length).toBeGreaterThanOrEqual(1)
    })

    it('clears per-turn transient maps in Agy and Codex sendPrompt finally even when a turn throws', async () => {
      const agy = new AgyAcpAdapter({
        clientOptions: {
          spawnFn: () =>
            makeDefaultAcpChild((msg, child) => {
              child.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: `ext-${child.pid}`,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'call-agy-err',
                    kind: 'edit',
                    title: 'Edit a.ts',
                    locations: [{ path: 'a.ts' }]
                  }
                }
              })
              // Non-retiring RPC error so runtime stays alive
              child.replyError(msg, -32000, 'temporary prompt failure')
            }),
          killProcessTree: async () => {},
          killProcessTreeSync: () => {}
        }
      })

      const codex = new CodexAppServerAdapter({
        clientOptions: {
          spawnFn: () =>
            makeDefaultCodexChild((msg, child) => {
              child.reply(msg, { turn: { id: 'turn-err' } })
              queueMicrotask(() => {
                child.send({
                  method: 'item/started',
                  params: {
                    threadId: `thread-${child.pid}`,
                    turnId: 'turn-err',
                    item: {
                      id: 'item-1',
                      type: 'fileChange',
                      changes: [{ path: 'b.ts', kind: 'update' }]
                    }
                  }
                })
                child.send({
                  method: 'turn/completed',
                  params: {
                    threadId: `thread-${child.pid}`,
                    turn: { id: 'turn-err', status: 'failed', error: { message: 'boom' } }
                  }
                })
              })
            }),
          killProcessTree: async () => {},
          killProcessTreeSync: () => {}
        }
      })

      try {
        await expect(
          agy.sendPrompt(
            { sessionId: 'agy-err', cwd: process.cwd(), mode: 'auto', text: 'run' },
            noopCallbacks()
          )
        ).rejects.toThrow()
        const agyRt = (
          agy as unknown as {
            sessions: Map<
              string,
              {
                toolMutations?: Map<string, unknown>
                toolAutoReviews?: Map<string, unknown>
                activeTurnToolCallIds?: Set<string>
                activeTurnTextAfterLastTool?: string
              }
            >
          }
        ).sessions.get('agy-err')
        expect(agyRt).toBeDefined()
        expect(agyRt!.toolMutations?.size ?? 0).toBe(0)
        expect(agyRt!.toolAutoReviews?.size ?? 0).toBe(0)
        expect(agyRt!.activeTurnToolCallIds?.size ?? 0).toBe(0)
        expect(agyRt!.activeTurnTextAfterLastTool).toBe('')

        await codex.sendPrompt(
          { sessionId: 'codex-err', cwd: process.cwd(), mode: 'auto', text: 'run' },
          noopCallbacks()
        )
        const codexRt = (
          codex as unknown as {
            sessions: Map<string, { toolMutations?: Map<string, unknown> }>
          }
        ).sessions.get('codex-err')
        expect(codexRt).toBeDefined()
        expect(codexRt!.toolMutations?.size ?? 0).toBe(0)
      } finally {
        await Promise.all([agy.disposeAll(), codex.disposeAll()])
      }
    })
  })

  describe('TurnExecutionService ActiveTurnBuffer payload release', () => {
    it('releases heavy text/thinking/toolCalls after turn completion and preserves late usage after abort', async () => {
      const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b1-data-'))
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b1-repo-'))
      tempDirs.push(dataRoot, repoDir)

      let storedCallbacks: AgentAdapterCallbacks | null = null
      let abortResolve: (() => void) | null = null
      let mode: 'complete' | 'abort' = 'complete'

      const fakeAdapter: IAgentAdapter = {
        engine: 'agy',
        ensureSession: async () => 'ext-1',
        sendPrompt: async (params, callbacks) => {
          // Simulate warm CLI subprocess retaining callbacks closure across turns
          storedCallbacks = callbacks
          callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't1' })
          callbacks.onEvent(params.sessionId, { type: 'thinking.delta', text: 'T'.repeat(50_000) })
          callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'A'.repeat(100_000) })
          callbacks.onEvent(params.sessionId, {
            type: 'tool.call',
            callId: 'c1',
            name: 'read_file',
            argsPreview: 'x'.repeat(2_000),
            outputPreview: 'y'.repeat(2_000),
            status: 'done'
          })
          if (mode === 'complete') {
            callbacks.onEvent(params.sessionId, {
              type: 'turn.completed',
              turnId: 't1',
              stopReason: 'end_turn',
              usage: {
                engine: 'agy',
                inputTokens: 100,
                outputTokens: 50,
                cachedReadTokens: 0,
                cachedWriteTokens: 0,
                reasoningTokens: 0,
                totalTokens: 150
              }
            })
          } else {
            await new Promise<void>((resolve) => {
              abortResolve = resolve
            })
          }
        },
        setMode: async () => {},
        respondApproval: async () => {},
        abortTurn: async () => {
          abortResolve?.()
        },
        compactSession: async () => ({ method: 'noop' }),
        closeSession: async () => {},
        disposeAll: async () => {}
      }

      const core = new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        adapters: { agy: fakeAdapter, codex: fakeAdapter, workbuddy: fakeAdapter }
      })
      cores.push(core)

      const project = core.createProject({ rootPath: repoDir, name: 'Demo' })
      const session = await core.createSession({ projectId: project.id, engine: 'agy', mode: 'auto' })

      // Capture the ActiveTurnBuffer instance created for each turn
      const turnExec = (
        core as unknown as {
          turnExecution: {
            activeTurns: Map<
              string,
              {
                text: string
                thinking: string
                toolCalls: unknown[]
                steps: unknown[]
                questions: unknown[]
                warnings: string[]
              }
            >
          }
        }
      ).turnExecution

      const capturedTurns: Array<{
        text: string
        thinking: string
        toolCalls: unknown[]
        steps: unknown[]
        questions: unknown[]
        warnings: string[]
      }> = []
      const origSet = turnExec.activeTurns.set.bind(turnExec.activeTurns)
      turnExec.activeTurns.set = (key, val) => {
        capturedTurns.push(val)
        return origSet(key, val)
      }

      // 1. Normal completion: full message persisted, ActiveTurnBuffer payload immediately cleared
      await core.sendPrompt({ sessionId: session.id, text: 'first prompt' })
      expect(storedCallbacks).not.toBeNull()
      expect(capturedTurns).toHaveLength(1)
      expect(capturedTurns[0]!.text).toBe('')
      expect(capturedTurns[0]!.thinking).toBe('')
      expect(capturedTurns[0]!.toolCalls).toEqual([])
      expect(capturedTurns[0]!.warnings).toEqual([])

      const msgsAfterTurn1 = core.getSessionMessages(session.id)
      const assistant1 = msgsAfterTurn1.find((m) => m.role === 'assistant')
      expect(assistant1?.content.length).toBe(100_000)
      expect(assistant1?.thinking?.length).toBe(50_000)
      expect(assistant1?.toolCalls).toHaveLength(1)

      // 2. Aborted turn: payload cleared AND late billable usage within deadline is still recorded
      mode = 'abort'
      const p2 = core.sendPrompt({ sessionId: session.id, text: 'second prompt' })
      // Wait deterministically until fakeAdapter starts streaming Turn 2 and registers abortResolve
      await vi.waitFor(() => expect(abortResolve).not.toBeNull())
      await core.abortTurn(session.id)
      await p2

      expect(capturedTurns).toHaveLength(2)
      expect(capturedTurns[1]!.text).toBe('')
      expect(capturedTurns[1]!.thinking).toBe('')
      expect(capturedTurns[1]!.toolCalls).toEqual([])

      const beforeLateUsage = core.getSessionUsageSummary(session.id).totalTokens
      storedCallbacks!.onEvent(session.id, {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 200,
          outputTokens: 80,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 280
        }
      })
      const afterLateUsage = core.getSessionUsageSummary(session.id).totalTokens
      expect(afterLateUsage).toBe(beforeLateUsage + 280)
    })
  })

  describe('chatStoreFactory shouldSyncSession background gating', () => {
    function makeStore(shouldSyncSession?: (sessionId: string) => boolean) {
      const getSessionMessages = vi.fn(async () => [])
      const getSessionRuntime = vi.fn(
        async (sessionId: string): Promise<SessionRuntimeState> => ({
          sessionId,
          models: [],
          pendingApprovals: [],
          hasActiveTurn: false,
          rateLimit: undefined,
          recoverableError: null
        })
      )
      const getSessionUsageSummary = vi.fn(async (sessionId: string) => ({
        sessionId,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        cacheHitRate: 0,
        turnCount: 0,
        latestContextUsed: null,
        latestContextWindow: null
      }))
      const refreshWorkspace = vi.fn(async () => {})

      const deps: ChatStoreDeps = {
        transport: {
          getSessionMessages,
          getSessionRuntime,
          getSessionUsageSummary,
          sendPrompt: vi.fn(async () => {}),
          setSessionMode: vi.fn(async () => ({}) as never),
          respondApproval: vi.fn(async () => {}),
          abortTurn: vi.fn(async () => {}),
          resumeSession: vi.fn(async (sessionId: string) => getSessionRuntime(sessionId)),
          triggerCompact: vi.fn(async () => {})
        },
        refreshWorkspace,
        ...(shouldSyncSession ? { shouldSyncSession } : {})
      }

      return {
        store: createChatStore(deps),
        getSessionMessages,
        getSessionRuntime,
        refreshWorkspace
      }
    }

    it('skips loadSession for non-visible background sessions on completion/error/checkpoint while preserving pending questions', () => {
      let activeSession = 's-visible'
      const { store, getSessionMessages, refreshWorkspace } = makeStore(
        (sid) => sid === activeSession
      )

      // Background session streams a question and completes
      store.getState().handleEnvelopes([
        makeEnv('s-bg', 1, { type: 'turn.started', turnId: 't1' }),
        makeEnv('s-bg', 2, { type: 'text.delta', text: 'Please confirm' }),
        makeEnv('s-bg', 3, {
          type: 'questions.updated',
          requestId: 'q-req-1',
          questions: [
            {
              id: 'q1',
              question: 'Continue?',
              options: ['Yes']
            }
          ]
        }),
        makeEnv('s-bg', 4, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
      ])

      expect(getSessionMessages).not.toHaveBeenCalled()
      expect(refreshWorkspace).toHaveBeenCalled()
      expect(store.getState().sendingBySession['s-bg']).toBe(false)
      expect(store.getState().streamingBySession['s-bg']).toBeUndefined()
      expect(store.getState().pendingQuestionBySession['s-bg']).toBe(true)

      // Background session error and checkpoint.created also skip loadSession
      store.getState().handleEnvelopes([
        makeEnv('s-bg-2', 1, { type: 'turn.started', turnId: 't2' }),
        makeEnv('s-bg-2', 2, { type: 'error', message: 'net fail', fatal: false }),
        makeEnv('s-bg-2', 3, {
          type: 'checkpoint.created',
          checkpointId: 'cp1',
          filePath: 'cp.md',
          summaryMarkdown: '# summary',
          triggerReason: 'manual',
          createdAt: Date.now()
        })
      ])
      expect(getSessionMessages).not.toHaveBeenCalled()
      expect(store.getState().errorBySession['s-bg-2']).toBe('net fail')
      expect(store.getState().compactedContextStaleBySession['s-bg-2']).toBe(true)

      // Visible session DOES sync via loadSession on turn.completed
      store.getState().handleEnvelopes([
        makeEnv('s-visible', 1, { type: 'turn.started', turnId: 't3' }),
        makeEnv('s-visible', 2, { type: 'turn.completed', turnId: 't3', stopReason: 'end_turn' })
      ])
      expect(getSessionMessages).toHaveBeenCalledTimes(1)
      expect(getSessionMessages).toHaveBeenCalledWith('s-visible')
      expect(activeSession).toBe('s-visible')
    })

    it('defaults to syncing when shouldSyncSession is omitted (backward compatibility)', () => {
      const { store, getSessionMessages } = makeStore()
      store.getState().handleEnvelopes([
        makeEnv('s-default', 1, { type: 'turn.started', turnId: 't1' }),
        makeEnv('s-default', 2, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
      ])
      expect(getSessionMessages).toHaveBeenCalledTimes(1)
      expect(getSessionMessages).toHaveBeenCalledWith('s-default')
    })
  })
})
