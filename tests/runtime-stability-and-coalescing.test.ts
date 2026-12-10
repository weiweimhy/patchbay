import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import { IdleRuntimeReaper } from '../src/core/adapters/IdleRuntimeReaper'
import { DiagnosticLogger } from '../src/main/lifecycle/DiagnosticLogger'
import { SessionEventBatcher } from '../src/renderer/utils/sessionEventBatcher'
import { createChatStore } from '../src/renderer/utils/chatStoreFactory'

function makeEnv(
  sessionId: string,
  seq: number,
  event: EventEnvelope['event'],
  timestamp = 1_700_000_000_000 + seq * 10
): EventEnvelope {
  return { sessionId, seq, timestamp, event }
}

describe('IdleRuntimeReaper (subprocess TTL + LRU governance)', () => {
  it('evicts idle sessions beyond maxIdleSessions in LRU order while protecting active turns', () => {
    let now = 10_000
    const live = new Set(['s1', 's2', 's3', 's4', 's5'])
    const protectedSet = new Set(['s1'])
    const evicted: string[] = []

    const reaper = new IdleRuntimeReaper({
      idleTtlMs: 600_000,
      maxIdleSessions: 2,
      now: () => now,
      listSessionIds: () => live,
      isProtected: (id) => protectedSet.has(id),
      onEvict: (id) => {
        evicted.push(id)
        live.delete(id)
      }
    })

    reaper.touch('s1')
    now += 100
    reaper.touch('s2')
    now += 100
    reaper.touch('s3')
    now += 100
    reaper.touch('s4')
    now += 100
    reaper.touch('s5')
    // Refresh s2 so s3 and s4 become the oldest idle sessions
    now += 100
    reaper.touch('s2')

    const swept = reaper.sweep()
    expect(swept).toEqual(['s3', 's4'])
    expect(evicted).toEqual(['s3', 's4'])
    // Protected s1 + 2 warmest idle sessions (s5, s2) remain live
    expect([...live].sort()).toEqual(['s1', 's2', 's5'])

    reaper.stop()
  })

  it('evicts idle sessions exceeding idleTtlMs but never evicts protected sessions', () => {
    let now = 1_000
    const live = new Set(['busy', 'stale', 'fresh'])
    const protectedSet = new Set(['busy'])
    const evicted: string[] = []

    const reaper = new IdleRuntimeReaper({
      idleTtlMs: 5_000,
      maxIdleSessions: 10,
      now: () => now,
      listSessionIds: () => live,
      isProtected: (id) => protectedSet.has(id),
      onEvict: (id) => {
        evicted.push(id)
        live.delete(id)
      }
    })

    reaper.touch('busy')
    reaper.touch('stale')
    now += 4_000
    reaper.touch('fresh')
    now += 2_000 // busy & stale are 6000ms old, fresh is 2000ms old

    const swept = reaper.sweep()
    expect(swept).toEqual(['stale'])
    expect(evicted).toEqual(['stale'])
    expect([...live].sort()).toEqual(['busy', 'fresh'])

    // Once busy finishes its turn and becomes unprotected, TTL sweep evicts it cleanly
    protectedSet.delete('busy')
    expect(reaper.sweep()).toEqual(['busy'])
    expect([...live]).toEqual(['fresh'])

    reaper.stop()
  })
})

describe('SessionEventBatcher & chatStore.handleEnvelopes', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces adjacent deltas for visible sessions into a single store commit', () => {
    vi.useFakeTimers()
    const batches: EventEnvelope[][] = []
    const store = createChatStore({
      transport: {
        listMessages: vi.fn().mockResolvedValue([]),
        getSessionRuntime: vi.fn().mockResolvedValue(null)
      } as never,
      refreshWorkspace: vi.fn().mockResolvedValue(undefined)
    })

    let storeNotifications = 0
    const unsub = store.subscribe(() => {
      storeNotifications += 1
    })

    const batcher = new SessionEventBatcher({
      isSessionVisible: (sid) => sid === 's-active',
      activeFallbackMs: 16,
      backgroundFlushMs: 250,
      onFlush: (batch) => {
        batches.push(batch)
        store.getState().handleEnvelopes(batch)
      }
    })

    batcher.enqueue(makeEnv('s-active', 1, { type: 'turn.started', turnId: 't1' }))
    expect(batches).toHaveLength(1)
    expect(storeNotifications).toBe(1)

    batcher.enqueue(makeEnv('s-active', 2, { type: 'text.delta', text: 'Hel' }))
    batcher.enqueue(makeEnv('s-active', 3, { type: 'text.delta', text: 'lo ' }))
    batcher.enqueue(makeEnv('s-active', 4, { type: 'text.delta', text: 'World' }))
    batcher.enqueue(makeEnv('s-active', 5, { type: 'thinking.delta', text: 'plan-' }))
    batcher.enqueue(makeEnv('s-active', 6, { type: 'thinking.delta', text: 'ok' }))

    // Not flushed yet before animation frame / timer
    expect(batches).toHaveLength(1)

    vi.advanceTimersByTime(20)
    expect(batches).toHaveLength(2)
    // 5 raw deltas coalesced into 2 envelopes (1 text.delta + 1 thinking.delta) committed in 1 set()
    expect(batches[1]).toHaveLength(2)
    expect(storeNotifications).toBe(2)
    expect(store.getState().streamingBySession['s-active']?.text).toBe('Hello World')
    expect(store.getState().streamingBySession['s-active']?.thinking).toBe('plan-ok')
    expect(store.getState().lastSeqBySession['s-active']).toBe(6)

    // Duplicate/stale seq does not trigger redundant Zustand notification
    store.getState().handleEnvelopes([makeEnv('s-active', 6, { type: 'text.delta', text: 'dup' })])
    expect(storeNotifications).toBe(2)

    unsub()
    batcher.dispose()
  })

  it('throttles background sessions over 250ms, flushes immediately on control events or session switch', () => {
    vi.useFakeTimers()
    let visibleId = 's-front'
    const flushed: EventEnvelope[][] = []

    const batcher = new SessionEventBatcher({
      isSessionVisible: (sid) => sid === visibleId,
      activeFallbackMs: 16,
      backgroundFlushMs: 250,
      onFlush: (batch) => flushed.push(batch)
    })

    batcher.enqueue(makeEnv('s-bg', 1, { type: 'text.delta', text: 'chunk1-' }))
    batcher.enqueue(makeEnv('s-bg', 2, { type: 'text.delta', text: 'chunk2' }))

    // Still buffered after 50ms (background throttle)
    vi.advanceTimersByTime(50)
    expect(flushed).toHaveLength(0)

    // Switching to s-bg immediately flushes its pending coalesced delta
    visibleId = 's-bg'
    batcher.flushSession('s-bg')
    expect(flushed).toHaveLength(1)
    expect(flushed[0]).toHaveLength(1)
    expect(flushed[0][0].event).toEqual({ type: 'text.delta', text: 'chunk1-chunk2' })

    // Control event on a session flushes any buffered delta before it in strict seq order
    batcher.enqueue(makeEnv('s-bg', 3, { type: 'text.delta', text: 'tail' }))
    batcher.enqueue(makeEnv('s-bg', 4, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' }))
    expect(flushed).toHaveLength(2)
    expect(flushed[1].map((e) => e.seq)).toEqual([3, 4])
    expect(flushed[1][0].event).toEqual({ type: 'text.delta', text: 'tail' })
    expect(flushed[1][1].event.type).toBe('turn.completed')

    batcher.dispose()
  })
})

describe('DiagnosticLogger (rotating main process logs)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes snapshot entries and rotates files within maxBytes / maxFiles bounds', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-diag-'))
    tempDirs.push(dir)

    const logger = new DiagnosticLogger({
      logsDir: dir,
      maxBytes: 1024,
      maxFiles: 2,
      getSnapshot: () => ({ windows: 1, agy: { liveSessions: 2, activeTurns: 1, liveClients: 2 } })
    })

    for (let i = 0; i < 30; i += 1) {
      logger.logWithSnapshot('WARN', 'window.unresponsive', {
        seq: i,
        note: 'x'.repeat(80)
      })
    }
    logger.dispose()

    expect(fs.existsSync(path.join(dir, 'main.log'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'main.log.1'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'main.log.2'))).toBe(true)
    // Never exceeds maxFiles = 2 archives
    expect(fs.existsSync(path.join(dir, 'main.log.3'))).toBe(false)

    const latestContent = fs.readFileSync(path.join(dir, 'main.log'), 'utf8')
    expect(latestContent).toContain('[WARN] [window.unresponsive]')
    expect(latestContent).toContain('"rssMB":')
    expect(latestContent).toContain('"liveSessions":2')
  })
})
