import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventRingBuffer } from '@core/adapters/EventRingBuffer'
import { AgyAcpAdapter, mapModeToAgyAcp } from '@core/adapters/agy/AgyAcpAdapter'
import {
  CodexAppServerAdapter,
  mapModeToCodexPolicy
} from '@core/adapters/codex/CodexAppServerAdapter'
import type { IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { EventEnvelope } from '@shared/events'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeCores.length > 0) {
    await activeCores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P0.4 Adapters, EventEnvelope(seq) & PatchbayCore Orchestration', () => {
  it('maps 3-tier mode locks accurately for both agy and codex', () => {
    expect(mapModeToAgyAcp('read-only')).toBe('plan')
    expect(mapModeToAgyAcp('approve-edits')).toBe('default')
    expect(mapModeToAgyAcp('auto')).toBe('auto')

    const ro = mapModeToCodexPolicy('read-only', 'D:\\repo')
    expect(ro.sandbox).toBe('read-only')
    expect(ro.sandboxPolicy.type).toBe('readOnly')

    const ae = mapModeToCodexPolicy('approve-edits', 'D:\\repo')
    expect(ae.sandbox).toBe('workspace-write')
    expect(ae.approvalPolicy).toBe('on-request')

    const auto = mapModeToCodexPolicy('auto', 'D:\\repo')
    expect(auto.sandbox).toBe('workspace-write')
    expect(auto.approvalPolicy).toBe('never')
  })

  it('maintains monotonic EventEnvelope seq and replays missed events after lastSeq', () => {
    const ring = new EventRingBuffer(50)
    const e1 = ring.push('s1', { type: 'turn.started', turnId: 't1' })
    const e2 = ring.push('s1', { type: 'text.delta', text: 'hello' })
    const e3 = ring.push('s1', { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })

    expect([e1.seq, e2.seq, e3.seq]).toEqual([1, 2, 3])
    const replayed = ring.replayAfter('s1', 1)
    expect(replayed.map((e) => e.seq)).toEqual([2, 3])
  })

  it('persists messages, records 6-item usage, and triggers auto-compact at turn boundary', async () => {
    const dataRoot = makeTempDir('patchbay-core-data-')
    const projDir = makeTempDir('patchbay-core-proj-')
    let compactCalled = false

    const fakeAdapter: IAgentAdapter = {
      engine: 'codex',
      async ensureSession() {
        return 'ext-thread-1'
      },
      async sendPrompt(params, callbacks) {
        callbacks.onExternalSessionId?.(params.sessionId, 'ext-thread-1')
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-1' })
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'OK from mock' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 'turn-1',
          stopReason: 'completed',
          usage: {
            engine: 'codex',
            inputTokens: 200_000,
            outputTokens: 500,
            cachedReadTokens: 100_000,
            cachedWriteTokens: 0,
            reasoningTokens: 100,
            totalTokens: 200_500,
            contextUsed: 200_500,
            contextWindow: 258_400
          }
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        compactCalled = true
        return { method: 'codex:thread/compact/start' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({
      dataRoot,
      adapters: { codex: fakeAdapter }
    })
    activeCores.push(core)

    const envelopes: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => envelopes.push(env))

    const proj = core.createProject({ rootPath: projDir, name: '模拟项目' })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'read-only' })

    await core.sendPrompt({ sessionId: sess.id, text: 'Reply OK' })
    // Wait for async auto-compact triggered at turn boundary
    await vi.waitFor(() => expect(compactCalled).toBe(true), { timeout: 5000 })

    expect(compactCalled).toBe(true)
    const seqs = envelopes.map((e) => e.seq)
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBeGreaterThan(seqs[i - 1])
    }
    expect(envelopes.some((e) => e.event.type === 'checkpoint.created')).toBe(true)

    const summary = core.getSessionUsageSummary(sess.id)
    expect(summary.totalTokens).toBe(200_500)
    expect(summary.cachedReadTokens).toBe(100_000)

    const msgs = core.getSessionMessages(sess.id)
    expect(msgs.some((m) => m.role === 'user')).toBe(true)
    expect(msgs.some((m) => m.role === 'assistant' && m.content.includes('OK from mock'))).toBe(true)
    expect(msgs.some((m) => m.role === 'checkpoint')).toBe(true)

    await core.dispose()
    activeCores.pop()
  })

  const runLiveSmoke = process.env.PATCHBAY_LIVE_CLI_SMOKE === '1'

  it.skipIf(!runLiveSmoke)(
    'live read-only smoke test: codex app-server emits monotonic events and UnifiedUsage cleanly',
    async () => {
      const adapter = new CodexAppServerAdapter()
      const events: string[] = []
      let sawUsage = false
      const cwd = makeTempDir('patchbay-smoke-codex-')

      try {
        await adapter.sendPrompt(
          {
            sessionId: 'smoke-codex',
            cwd,
            text: 'Reply with only the single word OK. Do not call any tools.',
            mode: 'read-only'
          },
          {
            onEvent: (_sid, evt) => {
              events.push(evt.type)
              if (evt.type === 'usage.updated' && evt.usage.totalTokens > 0) {
                sawUsage = true
              }
            }
          }
        )
        expect(events).toContain('turn.completed')
        expect(sawUsage).toBe(true)
      } finally {
        await adapter.disposeAll()
      }
    },
    90_000
  )

  it.skipIf(!runLiveSmoke)(
    'live read-only smoke test: agy acp emits monotonic events and UnifiedUsage cleanly',
    async () => {
      const adapter = new AgyAcpAdapter()
      const events: string[] = []
      let sawUsage = false
      const cwd = makeTempDir('patchbay-smoke-agy-')

      try {
        await adapter.sendPrompt(
          {
            sessionId: 'smoke-agy',
            cwd,
            text: 'Reply with only the single word OK. Do not call any tools.',
            mode: 'read-only'
          },
          {
            onEvent: (_sid, evt) => {
              events.push(evt.type)
              if (
                (evt.type === 'usage.updated' || evt.type === 'turn.completed') &&
                evt.usage &&
                (evt.usage.totalTokens > 0 || (evt.usage.contextUsed ?? 0) > 0)
              ) {
                sawUsage = true
              }
            }
          }
        )
        expect(events).toContain('turn.completed')
        expect(sawUsage).toBe(true)
      } finally {
        await adapter.disposeAll()
      }
    },
    90_000
  )
})
