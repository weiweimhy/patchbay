import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import { CodexThreadUsageTracker } from '@core/adapters/codex/codexUsageTracker'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { EventEnvelope, UnifiedEvent } from '@shared/events'
import type { Session, SessionRuntimeInfo, SessionUsageSummary } from '@shared/types'
import { createChatStore, type ChatStoreDeps } from '../src/renderer/utils/chatStoreFactory'

const tempDirs: string[] = []
const coresToClose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToClose.length > 0) {
    await coresToClose.pop()!.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Compact & out-of-turn streaming isolation (prevents stuck "正在输出...")', () => {
  it('AgyAcpAdapter suppresses turn-scoped session/update chunks during compactSession while keeping usage & session.meta', async () => {
    const adapter = new AgyAcpAdapter()
    const events: UnifiedEvent[] = []
    const handleSessionUpdate = (
      adapter as unknown as {
        handleSessionUpdate: (rt: unknown, rawParams: unknown) => void
      }
    ).handleSessionUpdate.bind(adapter)

    const runtime = {
      terminalErrorEmitted: false,
      hasActiveTurn: false,
      activeTurnForceApproval: false,
      sessionId: 'agy-compact-s1',
      cwd: 'D:\\repo',
      externalSessionId: 'ext-agy-compact-1',
      mode: 'approve-edits',
      turboProcess: false,
      hostMcpAttached: false,
      availableModes: ['approve-edits'],
      availableModels: [],
      supportsImagePrompt: false,
      supportsAutoReview: false,
      supportsNativeFork: false,
      confirmedModel: 'gemini-4-neon-high',
      thoughtLevelConfig: null,
      confirmedThoughtLevel: null,
      callbacks: {
        onEvent: () => {
          throw new Error('stale callback from prior turn should be replaced by compactSession')
        }
      },
      approvals: new Map(),
      client: {
        isRunning: () => true,
        stopHeartbeat: () => {},
        kill: async () => {},
        killSync: () => {},
        request: async (method: string) => {
          if (method === 'session/prompt') {
            // Simulate agy acp streaming thinking, message, steps, tool_call AND usage_update during /compact
            handleSessionUpdate(runtime, {
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { text: 'State persistence maintained through context compression.' }
              }
            })
            handleSessionUpdate(runtime, {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { text: '上下文已压缩，当前进度已完整保留。' }
              }
            })
            handleSessionUpdate(runtime, {
              update: {
                sessionUpdate: 'plan',
                entries: [{ content: 'Compress', status: 'in_progress' }]
              }
            })
            handleSessionUpdate(runtime, {
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'c-compact-1',
                title: 'read_file',
                status: 'in_progress'
              }
            })
            handleSessionUpdate(runtime, {
              update: {
                sessionUpdate: 'usage_update',
                used: 18_500,
                size: 1_048_576
              }
            })
            handleSessionUpdate(runtime, {
              update: {
                sessionUpdate: 'session_info_update',
                title: '压缩后标题'
              }
            })
            return {
              stopReason: 'end_turn',
              usage: {
                inputTokens: 1200,
                outputTokens: 300,
                totalTokens: 1500
              }
            }
          }
          return {}
        }
      }
    }

    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set(
      runtime.sessionId,
      runtime
    )

    const res = await adapter.compactSession(runtime.sessionId, '# Checkpoint ckpt-001', {
      onEvent: (_sid, ev) => events.push(ev)
    })

    expect(res).toEqual({ method: 'agy:/compact' })
    expect(events.some((e) => e.type === 'text.delta')).toBe(false)
    expect(events.some((e) => e.type === 'thinking.delta')).toBe(false)
    expect(events.some((e) => e.type === 'steps.updated')).toBe(false)
    expect(events.some((e) => e.type === 'tool.call')).toBe(false)

    // Context usage update, session metadata, and billable compact usage must still flow through
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'usage.updated',
        usage: expect.objectContaining({ contextOnly: true, contextUsed: 18_500 })
      })
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'session.meta',
        title: '压缩后标题'
      })
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'usage.updated',
        usage: expect.objectContaining({ scope: 'compact', totalTokens: 1500 })
      })
    )
  })

  it('CodexAppServerAdapter ignores turn/item notifications during compactSession while preserving compact usage', async () => {
    const adapter = new CodexAppServerAdapter()
    const events: UnifiedEvent[] = []
    const handleNotification = (
      adapter as unknown as {
        handleNotification: (rt: unknown, method: string, rawParams: unknown) => void
      }
    ).handleNotification.bind(adapter)

    const runtime = {
      terminalErrorEmitted: false,
      sessionId: 'codex-compact-s1',
      cwd: 'D:\\repo',
      threadId: 'thr-compact-1',
      mode: 'approve-edits',
      confirmedModel: 'gpt-5.4-codex',
      activeTurnModel: null,
      activeTurnId: null as string | null,
      usageTracker: new CodexThreadUsageTracker('thr-compact-1', false),
      callbacks: { onEvent: () => {} },
      approvals: new Map(),
      pendingUserInputs: new Map(),
      client: {
        isRunning: () => true,
        stopHeartbeat: () => {},
        kill: async () => {},
        killSync: () => {},
        request: async (method: string) => {
          if (method === 'thread/compact/start') {
            handleNotification(runtime, 'turn/started', {
              threadId: 'thr-compact-1',
              turn: { id: 'compact-turn-1' }
            })
            handleNotification(runtime, 'item/reasoning/textDelta', {
              threadId: 'thr-compact-1',
              delta: 'compacting reasoning'
            })
            handleNotification(runtime, 'item/agentMessage/delta', {
              threadId: 'thr-compact-1',
              delta: 'compacting output'
            })
            handleNotification(runtime, 'thread/tokenUsage/updated', {
              threadId: 'thr-compact-1',
              tokenUsage: {
                last: {
                  inputTokens: 900,
                  outputTokens: 150,
                  cachedInputTokens: 200,
                  reasoningOutputTokens: 50,
                  totalTokens: 1050
                },
                total: {
                  inputTokens: 900,
                  outputTokens: 150,
                  cachedInputTokens: 200,
                  reasoningOutputTokens: 50,
                  totalTokens: 1050
                },
                modelContextWindow: 258_400
              }
            })
            handleNotification(runtime, 'turn/completed', {
              threadId: 'thr-compact-1',
              turn: { id: 'compact-turn-1', status: 'completed' }
            })
            return {}
          }
          return {}
        }
      }
    }

    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set(
      runtime.sessionId,
      runtime
    )

    const res = await adapter.compactSession(runtime.sessionId, '# Checkpoint ckpt-001', {
      onEvent: (_sid, ev) => events.push(ev)
    })

    expect(res).toEqual({ method: 'codex:thread/compact/start' })
    expect(runtime.activeTurnId).toBeNull()
    expect(events.some((e) => e.type === 'turn.started')).toBe(false)
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false)
    expect(events.some((e) => e.type === 'text.delta')).toBe(false)
    expect(events.some((e) => e.type === 'thinking.delta')).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'usage.updated',
        usage: expect.objectContaining({ scope: 'compact', totalTokens: 1050 })
      })
    )
  })

  it('CodexAppServerAdapter suppresses async post-RPC compact notifications and ignores late compact turn/completed during a new user turn', async () => {
    const adapter = new CodexAppServerAdapter()
    const events: UnifiedEvent[] = []
    const handleNotification = (
      adapter as unknown as {
        handleNotification: (rt: unknown, method: string, rawParams: unknown) => void
      }
    ).handleNotification.bind(adapter)

    const runtime = {
      terminalErrorEmitted: false,
      sessionId: 'codex-async-compact-s1',
      cwd: 'D:\\repo',
      threadId: 'thr-async-compact-1',
      mode: 'approve-edits',
      confirmedModel: 'gpt-5.4-codex',
      activeTurnModel: null,
      activeTurnId: null as string | null,
      usageTracker: new CodexThreadUsageTracker('thr-async-compact-1', false),
      callbacks: { onEvent: (_sid: string, ev: UnifiedEvent) => events.push(ev) },
      approvals: new Map(),
      pendingUserInputs: new Map(),
      client: {
        isRunning: () => true,
        stopHeartbeat: () => {},
        kill: async () => {},
        killSync: () => {},
        request: async () => ({})
      }
    }

    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set(
      runtime.sessionId,
      runtime
    )

    // RPC returns {} immediately before async server notifications arrive
    const res = await adapter.compactSession(runtime.sessionId, '# Checkpoint ckpt-async', {
      onEvent: (_sid, ev) => events.push(ev)
    })
    expect(res).toEqual({ method: 'codex:thread/compact/start' })

    // Server asynchronously emits compact turn notifications after RPC resolved
    handleNotification(runtime, 'turn/started', {
      threadId: 'thr-async-compact-1',
      turn: { id: 'compact-async-turn-1' }
    })
    handleNotification(runtime, 'item/agentMessage/delta', {
      threadId: 'thr-async-compact-1',
      delta: 'async compact summary'
    })
    expect(runtime.activeTurnId).toBeNull()
    expect(events).toEqual([])

    // Suppose a real user turn starts before the compact turn/completed arrives
    runtime.activeTurnId = 'user-real-turn-1'
    handleNotification(runtime, 'turn/completed', {
      threadId: 'thr-async-compact-1',
      turn: { id: 'compact-async-turn-1', status: 'completed' }
    })
    // Late compact completion must NOT clear or complete the real user turn
    expect(runtime.activeTurnId).toBe('user-real-turn-1')
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false)

    await adapter.closeSession(runtime.sessionId)
  })

  it('TurnExecutionService drops turn-scoped adapter events emitted without an active turn (e.g. rogue compact output)', async () => {
    const dataDir = makeTempDir('patchbay-core-compact-data-')
    const projDir = makeTempDir('patchbay-core-compact-proj-')

    const makeMockAdapter = (engine: 'agy' | 'codex'): IAgentAdapter => ({
      engine,
      async ensureSession() {
        return `ext-${engine}`
      },
      async sendPrompt() {},
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession(sessionId: string, _ckpt: string, callbacks: AgentAdapterCallbacks) {
        callbacks.onEvent(sessionId, { type: 'turn.started', turnId: 'rogue-compact-turn' })
        callbacks.onEvent(sessionId, { type: 'thinking.delta', text: 'rogue thinking' })
        callbacks.onEvent(sessionId, { type: 'text.delta', text: 'rogue compact reply' })
        callbacks.onEvent(sessionId, {
          type: 'tool.call',
          callId: 'rogue-tool',
          name: 'read_file',
          argsPreview: '{}',
          status: 'done'
        })
        callbacks.onEvent(sessionId, {
          type: 'usage.updated',
          usage: {
            engine,
            inputTokens: 400,
            outputTokens: 100,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 500,
            scope: 'compact'
          }
        })
        return { method: `${engine}:/compact` }
      },
      async closeSession() {},
      async disposeAll() {}
    })

    const core = new PatchbayCore({
      dataRoot: dataDir,
      inMemoryDb: true,
      adapters: { agy: makeMockAdapter('agy'), codex: makeMockAdapter('codex') }
    })
    coresToClose.push(core)

    const project = core.createProject({ rootPath: projDir, name: 'CompactGuardProj' })
    const session = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })

    const emitted: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => {
      if (env.sessionId === session.id) emitted.push(env)
    })

    await core.triggerCompact(session.id, '手动触发上下文压缩')
    unsub()

    const types = emitted.map((e) => e.event.type)
    expect(types).toContain('checkpoint.created')
    expect(types).toContain('usage.updated')
    expect(types).not.toContain('turn.started')
    expect(types).not.toContain('thinking.delta')
    expect(types).not.toContain('text.delta')
    expect(types).not.toContain('tool.call')
  })

  it('chatStoreFactory ignores out-of-turn streaming deltas/warnings instead of creating zombie streamingBySession', () => {
    const mockRuntime = (sessionId: string): SessionRuntimeInfo => ({
      sessionId,
      models: [],
      pendingApprovals: [],
      supportsSteer: false
    })
    const mockUsage = (sessionId: string): SessionUsageSummary => ({
      sessionId,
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
    })
    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => [],
        getSessionRuntime: async (sid) => mockRuntime(sid),
        getSessionUsageSummary: async (sid) => mockUsage(sid),
        sendPrompt: async () => {},
        setSessionMode: async (sid) => ({ id: sid } as Session),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => mockRuntime(sid),
        triggerCompact: vi.fn(async () => {})
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    const sid = 's-idle'

    // Out-of-turn events (e.g. from compact or stale transport) must not spawn streamingBySession
    store.getState().handleEnvelopes([
      {
        sessionId: sid,
        seq: 1,
        timestamp: 1000,
        event: { type: 'thinking.delta', text: 'stray thought' }
      },
      {
        sessionId: sid,
        seq: 2,
        timestamp: 1010,
        event: { type: 'text.delta', text: '上下文已压缩' }
      },
      {
        sessionId: sid,
        seq: 3,
        timestamp: 1020,
        event: {
          type: 'tool.call',
          callId: 'c1',
          name: 'read_file',
          argsPreview: '{}',
          status: 'running'
        }
      },
      {
        sessionId: sid,
        seq: 4,
        timestamp: 1030,
        event: { type: 'warning', message: 'out-of-turn warning' }
      }
    ])

    expect(store.getState().streamingBySession[sid]).toBeUndefined()
    expect(store.getState().sendingBySession[sid]).toBeFalsy()
    expect(store.getState().lastSeqBySession[sid]).toBe(4)

    // Subsequent real turn still streams and completes normally
    store.getState().handleEnvelopes([
      { sessionId: sid, seq: 5, timestamp: 2000, event: { type: 'turn.started', turnId: 't-real' } },
      { sessionId: sid, seq: 6, timestamp: 2010, event: { type: 'text.delta', text: 'real reply' } }
    ])
    expect(store.getState().sendingBySession[sid]).toBe(true)
    expect(store.getState().streamingBySession[sid]?.text).toBe('real reply')

    store.getState().handleEnvelope({
      sessionId: sid,
      seq: 7,
      timestamp: 2050,
      event: { type: 'turn.completed', turnId: 't-real', stopReason: 'end_turn' }
    })
    expect(store.getState().sendingBySession[sid]).toBe(false)
    expect(store.getState().streamingBySession[sid]).toBeUndefined()
  })

  it('chatStoreFactory.loadSession syncs hasActiveTurn from backend so mid-turn joiners still receive live deltas', async () => {
    const mockRuntime = (sessionId: string): SessionRuntimeInfo => ({
      sessionId,
      models: [],
      pendingApprovals: [],
      supportsSteer: false,
      hasActiveTurn: true
    })
    const mockUsage = (sessionId: string): SessionUsageSummary => ({
      sessionId,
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
    })
    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => [],
        getSessionRuntime: async (sid) => mockRuntime(sid),
        getSessionUsageSummary: async (sid) => mockUsage(sid),
        sendPrompt: async () => {},
        setSessionMode: async (sid) => ({ id: sid } as Session),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => mockRuntime(sid),
        triggerCompact: vi.fn(async () => {})
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    const sid = 's-mid-join'

    // Client opens an already-running session after turn.started has already fired on the host
    await store.getState().loadSession(sid)
    expect(store.getState().sendingBySession[sid]).toBe(true)

    store.getState().handleEnvelopes([
      { sessionId: sid, seq: 11, timestamp: 3000, event: { type: 'text.delta', text: 'live chunk' } },
      {
        sessionId: sid,
        seq: 12,
        timestamp: 3010,
        event: {
          type: 'tool.call',
          callId: 't-live-1',
          name: 'read_file',
          argsPreview: '{}',
          status: 'running'
        }
      }
    ])

    expect(store.getState().streamingBySession[sid]?.text).toBe('live chunk')
    expect(store.getState().streamingBySession[sid]?.toolCalls).toHaveLength(1)
  })
})
