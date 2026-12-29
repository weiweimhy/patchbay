import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope, UnifiedEvent } from '@shared/events'
import type { SessionRuntimeState } from '@shared/types'
import { EventRingBuffer } from '@core/adapters/EventRingBuffer'
import {
  DEFAULT_MAX_SESSION_TOMBSTONES,
  pruneInactiveMapEntries
} from '@core/adapters/IdleRuntimeReaper'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import type { IAgentAdapter } from '@core/adapters/types'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { TurnBaselineTracker } from '@core/diff/TurnBaselineTracker'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { VcsService } from '@core/vcs/VcsService'
import { createChatStore, type ChatStoreDeps } from '../src/renderer/utils/chatStoreFactory'
import { createHandoffStore } from '../src/renderer/utils/handoffStoreFactory'

function makeEnv(
  sessionId: string,
  seq: number,
  event: UnifiedEvent,
  timestamp = 1_700_000_000_000 + seq * 10
): EventEnvelope {
  return { sessionId, seq, timestamp, event }
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'initial\n', 'utf8')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

describe('Batch 2 Memory Governance', () => {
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

  describe('TurnBaselineTracker cross-turn Buffer sharing & global budget', () => {
    it('shares identical dirty preimage Buffers across concurrent turns and releases refcounts on end/cancel', async () => {
      const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b2-data-'))
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b2-repo-'))
      tempDirs.push(dataRoot, repoDir)
      initGitRepo(repoDir)

      const payloadA = 'A'.repeat(16 * 1024)
      fs.writeFileSync(path.join(repoDir, 'tracked.txt'), payloadA, 'utf8')

      const paths = createPatchbayPaths(dataRoot)
      paths.ensureBaseDirs()
      const settings = new SettingsStore(paths)
      settings.init()
      const db = new PatchbayDatabase(paths, true)
      const repo = new PatchbayRepository(db.db)
      const vcs = new VcsService(paths, settings)
      const baselines = new BaselineManager(paths, repo)
      const tracker = new TurnBaselineTracker(vcs, baselines, dataRoot)

      try {
        const project = repo.createProject({ name: 'P', rootPath: repoDir, vcsType: 'git' })

        // Two parallel sessions start on the same dirty repo state -> share one Buffer instance
        await Promise.all([
          tracker.begin('s1', project, () => false, { turnToken: 't1' }),
          tracker.begin('s2', project, () => false, { turnToken: 't2' })
        ])

        const origins = (
          tracker as unknown as {
            origins: Map<string, { dirtyPreimages: Map<string, { bytes?: Buffer | null }> }>
          }
        ).origins
        const buf1 = origins.get('s1')?.dirtyPreimages.get('tracked.txt')?.bytes
        const buf2 = origins.get('s2')?.dirtyPreimages.get('tracked.txt')?.bytes
        expect(Buffer.isBuffer(buf1)).toBe(true)
        expect(buf1).toBe(buf2) // Strict identity: zero duplicate Buffer allocation

        const statsShared = tracker.getPreimageStats()
        expect(statsShared.activeOrigins).toBe(2)
        expect(statsShared.uniqueBuffers).toBe(1)
        expect(statsShared.totalUniqueBytes).toBe(Buffer.byteLength(payloadA))

        // Modifying the file changes statKey -> s3 captures a fresh distinct Buffer
        const payloadB = 'B'.repeat(20 * 1024)
        fs.writeFileSync(path.join(repoDir, 'tracked.txt'), payloadB, 'utf8')
        await tracker.begin('s3', project, () => false, { turnToken: 't3' })
        const buf3 = origins.get('s3')?.dirtyPreimages.get('tracked.txt')?.bytes
        expect(Buffer.isBuffer(buf3)).toBe(true)
        expect(buf3).not.toBe(buf1)
        expect(tracker.getPreimageStats().uniqueBuffers).toBe(2)

        // Ending s1 keeps buf1 alive for s2; ending s2 releases buf1; ending s3 drops to 0
        tracker.end('s1', 't1')
        expect(tracker.getPreimageStats().uniqueBuffers).toBe(2)
        tracker.end('s2', 't2')
        expect(tracker.getPreimageStats().uniqueBuffers).toBe(1)
        expect(tracker.getPreimageStats().totalUniqueBytes).toBe(Buffer.byteLength(payloadB))
        tracker.end('s3', 't3')
        expect(tracker.getPreimageStats()).toEqual({
          activeOrigins: 0,
          uniqueBuffers: 0,
          totalUniqueBytes: 0
        })

        // Cancelled begin right AFTER capturePreimage returns must still release acquired refcount (P1-1)
        const origReadFile = fs.promises.readFile
        let cancelAfterRead = false
        const readSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
          const res = await origReadFile(...args)
          cancelAfterRead = true
          return res
        })
        try {
          await tracker.begin('s-cancel-after-capture', project, () => cancelAfterRead)
        } finally {
          readSpy.mockRestore()
        }
        expect(tracker.getPreimageStats()).toEqual({
          activeOrigins: 0,
          uniqueBuffers: 0,
          totalUniqueBytes: 0
        })
      } finally {
        tracker.dispose()
        db.close()
      }
    })

    it('enforces maxGlobalPreimageBytes across distinct files without exceeding budget', async () => {
      const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b2-cap-data-'))
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b2-cap-repo-'))
      tempDirs.push(dataRoot, repoDir)
      initGitRepo(repoDir)

      // Two 4 KiB dirty files = 8 KiB total, but global cap is 5 KiB -> at most 1 file buffered
      fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'X'.repeat(4096), 'utf8')
      fs.writeFileSync(path.join(repoDir, 'extra.txt'), 'Y'.repeat(4096), 'utf8')

      const paths = createPatchbayPaths(dataRoot)
      paths.ensureBaseDirs()
      const settings = new SettingsStore(paths)
      settings.init()
      const db = new PatchbayDatabase(paths, true)
      const repo = new PatchbayRepository(db.db)
      const vcs = new VcsService(paths, settings)
      const baselines = new BaselineManager(paths, repo)
      const tracker = new TurnBaselineTracker(vcs, baselines, dataRoot, {
        maxGlobalPreimageBytes: 5 * 1024
      })

      try {
        const project = repo.createProject({ name: 'CapProj', rootPath: repoDir, vcsType: 'git' })
        await tracker.begin('s1', project, () => false, { turnToken: 't1' })
        expect(tracker.getPreimageStats().totalUniqueBytes).toBeLessThanOrEqual(5 * 1024)
        expect(tracker.getPreimageStats().uniqueBuffers).toBe(1)

        tracker.dispose()
        expect(tracker.getPreimageStats()).toEqual({
          activeOrigins: 0,
          uniqueBuffers: 0,
          totalUniqueBytes: 0
        })
      } finally {
        tracker.dispose()
        db.close()
      }
    })
  })

  describe('EventRingBuffer.clearSessionBuffer & archive lifecycle release', () => {
    it('preserves monotonic seq after clearSessionBuffer while freeing buffered events', () => {
      const ring = new EventRingBuffer(50)
      ring.push('s1', { type: 'text.delta', text: 'hello' })
      ring.push('s1', { type: 'text.delta', text: 'world' })
      expect(ring.getStats().bufferedSessions).toBe(1)
      expect(ring.getStats().totalEvents).toBe(2)

      ring.clearSessionBuffer('s1')
      expect(ring.getStats().bufferedSessions).toBe(0)
      expect(ring.getStats().totalEvents).toBe(0)
      expect(ring.getStats().totalEstimatedBytes).toBe(0)
      expect(ring.getLastSeq('s1')).toBe(2)
      // Caught-up client (afterSeq === latestSeq) is NOT falsely marked truncated after archive/LRU eviction (P2-2)
      expect(ring.replayWithMeta('s1', 2).truncated).toBe(false)
      // Behind client (afterSeq < latestSeq) IS marked truncated
      expect(ring.replayWithMeta('s1', 1).truncated).toBe(true)
      expect(ring.replayWithMeta('s1', 0).truncated).toBe(true)

      const next = ring.push('s1', { type: 'text.delta', text: 'after-unarchive' })
      expect(next.seq).toBe(3)

      // clearAll() (hot backup restore) still forces snapshot sync even when afterSeq === latestSeq
      // AND even after new post-restore events are pushed at seq 4 (restoreWatermark = 3).
      ring.clearAll()
      expect(ring.replayWithMeta('s1', 3).truncated).toBe(true)
      expect(ring.replayWithMeta('s1', 0).truncated).toBe(true)
      const postRestore = ring.push('s1', { type: 'text.delta', text: 'after-restore' })
      expect(postRestore.seq).toBe(4)
      expect(ring.replayWithMeta('s1', 3).truncated).toBe(true)
      expect(ring.replayWithMeta('s1', 4).truncated).toBe(false)
    })

    it('closes idle adapter subprocess and clears event buffer on archive without interrupting active turns', async () => {
      const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b2-arch-data-'))
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-b2-arch-repo-'))
      tempDirs.push(dataRoot, repoDir)

      const closeSessionSpy = vi.fn(async () => {})
      let releaseActiveTurn: (() => void) | null = null
      let releaseCompact: (() => void) | null = null

      const fakeAdapter: IAgentAdapter = {
        engine: 'agy',
        ensureSession: async () => 'ext-1',
        sendPrompt: async (params, callbacks) => {
          callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't1' })
          await new Promise<void>((resolve) => {
            releaseActiveTurn = () => {
              callbacks.onEvent(params.sessionId, {
                type: 'turn.completed',
                turnId: 't1',
                stopReason: 'end_turn'
              })
              resolve()
            }
          })
        },
        setMode: async () => {},
        respondApproval: async () => {},
        abortTurn: async () => {
          releaseActiveTurn?.()
        },
        compactSession: async () => {
          await new Promise<void>((resolve) => {
            releaseCompact = resolve
          })
          return { method: 'noop' }
        },
        closeSession: closeSessionSpy,
        disposeAll: async () => {}
      }

      const core = new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        adapters: { agy: fakeAdapter, codex: fakeAdapter, workbuddy: fakeAdapter }
      })
      cores.push(core)

      const project = core.createProject({ rootPath: repoDir, name: 'ArchiveProj' })
      const idleSession = await core.createSession({ projectId: project.id, engine: 'agy', mode: 'auto' })
      const batchSession = await core.createSession({ projectId: project.id, engine: 'agy', mode: 'auto' })
      const busySession = await core.createSession({ projectId: project.id, engine: 'agy', mode: 'auto' })

      core.events.push(idleSession.id, { type: 'text.delta', text: 'buffered-idle' })
      core.events.push(batchSession.id, { type: 'text.delta', text: 'buffered-batch' })

      // Single archive on idle session releases adapter & ring buffer while keeping seq monotonic
      core.updateSession(idleSession.id, { archivedAt: Date.now() })
      expect(closeSessionSpy).toHaveBeenCalledWith(idleSession.id)
      expect(core.events.replayWithMeta(idleSession.id, 0)).toMatchObject({
        events: [],
        latestSeq: 1,
        truncated: true
      })

      // Batch archive releases idle session too
      await core.batchSessions({ action: 'archive', sessionIds: [batchSession.id] })
      expect(closeSessionSpy).toHaveBeenCalledWith(batchSession.id)
      expect(core.events.replayWithMeta(batchSession.id, 0).events).toEqual([])

      // Active turn session is NOT closed on archive
      closeSessionSpy.mockClear()
      const activePromise = core.sendPrompt({ sessionId: busySession.id, text: 'working' })
      await vi.waitFor(() => expect(releaseActiveTurn).not.toBeNull())
      core.updateSession(busySession.id, { archivedAt: Date.now() })
      expect(closeSessionSpy).not.toHaveBeenCalledWith(busySession.id)

      const finishActiveTurn = releaseActiveTurn as (() => void) | null
      finishActiveTurn?.()
      await activePromise

      // Compacting session is ALSO protected from premature archive closeSession (P1-2)
      const compactingSession = await core.createSession({
        projectId: project.id,
        engine: 'agy',
        mode: 'auto'
      })
      closeSessionSpy.mockClear()
      const compactPromise = core.triggerCompact(compactingSession.id, 'manual')
      await vi.waitFor(() => expect(releaseCompact).not.toBeNull())
      core.updateSession(compactingSession.id, { archivedAt: Date.now() })
      expect(closeSessionSpy).not.toHaveBeenCalledWith(compactingSession.id)
      const finishCompact = releaseCompact as (() => void) | null
      finishCompact?.()
      await compactPromise
    })
  })

  describe('Adapter tombstone Map pruning', () => {
    it('bounds inactive tombstone entries while keeping active/protected keys intact', async () => {
      const map = new Map<string, number>()
      for (let i = 0; i < 600; i += 1) {
        map.set(`s-${i}`, i)
      }
      const removed = pruneInactiveMapEntries(map, (key) => key === 's-0' || key === 's-1', 512)
      expect(removed).toBe(88)
      expect(map.size).toBe(512)
      expect(map.has('s-0')).toBe(true)
      expect(map.has('s-1')).toBe(true)
      expect(map.has('s-2')).toBe(false)
      expect(map.has('s-599')).toBe(true)

      const adapter = new AgyAcpAdapter()
      try {
        for (let i = 0; i < DEFAULT_MAX_SESSION_TOMBSTONES + 30; i += 1) {
          await adapter.closeSession(`closed-${i}`)
        }
        const closedGens = (adapter as unknown as { closedGenerations: Map<string, number> })
          .closedGenerations
        expect(closedGens.size).toBeLessThanOrEqual(DEFAULT_MAX_SESSION_TOMBSTONES)
        expect(closedGens.has(`closed-${DEFAULT_MAX_SESSION_TOMBSTONES + 29}`)).toBe(true)
      } finally {
        await adapter.disposeAll()
      }
    })
  })

  describe('Renderer residual cleanup (chatStoreFactory & handoffStore)', () => {
    it('prunes sessionLoadErrorBySession and bounds per-session tool timing records', async () => {
      const getSessionMessages = vi.fn(async (sid: string) => {
        if (sid === 's-stale') throw new Error('load failed')
        return []
      })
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
      const deps: ChatStoreDeps = {
        transport: {
          getSessionMessages,
          getSessionRuntime,
          getSessionUsageSummary: vi.fn(async (sessionId: string) => ({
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
          })),
          sendPrompt: vi.fn(async () => {}),
          setSessionMode: vi.fn(async () => ({}) as never),
          respondApproval: vi.fn(async () => {}),
          abortTurn: vi.fn(async () => {}),
          resumeSession: vi.fn(async (sid: string) => getSessionRuntime(sid)),
          triggerCompact: vi.fn(async () => {})
        },
        refreshWorkspace: vi.fn(async () => {})
      }

      const store = createChatStore(deps)
      store.getState().handleEnvelopes([
        makeEnv('s-stale', 1, { type: 'turn.started', turnId: 't-stale' }),
        makeEnv('s-stale', 2, { type: 'turn.completed', turnId: 't-stale', stopReason: 'end_turn' })
      ])
      await new Promise((r) => setTimeout(r, 10))
      expect(store.getState().sessionLoadErrorBySession['s-stale']).toContain('load failed')

      // pruneSessions removes sessionLoadErrorBySession for deleted sessions
      store.getState().pruneSessions(new Set(['s-keep']))
      expect(store.getState().sessionLoadErrorBySession['s-stale']).toBeUndefined()

      // Emit 240 completed tool calls + 1 active long-running command in one session
      const envelopes: EventEnvelope[] = [
        makeEnv('s-keep', 1, { type: 'turn.started', turnId: 't1' })
      ]
      let seq = 2
      for (let i = 0; i < 240; i += 1) {
        envelopes.push(
          makeEnv(
            's-keep',
            seq++,
            {
              type: 'tool.call',
              callId: `done-${i}`,
              name: 'read_file',
              argsPreview: '{}',
              status: 'done'
            },
            1_700_000_000_000 + i * 10
          )
        )
      }
      envelopes.push(
        makeEnv(
          's-keep',
          seq++,
          {
            type: 'tool.call',
            callId: 'active-cmd',
            name: 'run_command',
            argsPreview: '{"CommandLine":"npm run dev","IsDaemon":true}',
            status: 'running'
          },
          1_700_000_050_000
        )
      )
      store.getState().handleEnvelopes(envelopes)

      // Active daemon task stays tracked even after >200 completed calls
      const tasks = store.getState().backgroundTasksBySession['s-keep'] ?? []
      expect(tasks.some((t) => t.callId === 'active-cmd')).toBe(true)

      // P2-1: Background unsynced turn.completed evicts stale cached messagesBySession while retaining daemon tasks
      const bgStore = createChatStore({
        ...deps,
        shouldSyncSession: (sid) => sid === 's-front'
      })
      bgStore.setState({
        messagesBySession: {
          's-bg-daemon': [
            {
              id: 'u1',
              sessionId: 's-bg-daemon',
              role: 'user',
              content: 'start dev server',
              createdAt: 1000
            }
          ]
        }
      })
      bgStore.getState().handleEnvelopes([
        makeEnv('s-bg-daemon', 1, { type: 'turn.started', turnId: 't-d' }),
        makeEnv('s-bg-daemon', 2, {
          type: 'tool.call',
          callId: 'daemon-1',
          name: 'run_command',
          argsPreview: '{"CommandLine":"npm run dev","IsDaemon":true}',
          status: 'done'
        }),
        makeEnv('s-bg-daemon', 3, {
          type: 'turn.completed',
          turnId: 't-d',
          stopReason: 'end_turn'
        })
      ])
      expect(bgStore.getState().messagesBySession['s-bg-daemon']).toBeUndefined()
      expect(
        (bgStore.getState().backgroundTasksBySession['s-bg-daemon'] ?? []).some(
          (t) => t.callId === 'daemon-1'
        )
      ).toBe(true)
    })

    it('prunes deleted sessions from handoffStore and closes drawer if targeting a deleted session', () => {
      const store = createHandoffStore({
        transport: {
          listSessionHandoffs: vi.fn(async () => []),
          readSessionHandoff: vi.fn(async () => ({
            sessionId: 's-keep',
            fileName: 'h1.md',
            filePath: '/tmp/h1.md',
            content: '',
            size: 0,
            updatedAt: 0
          }))
        }
      })

      store.setState({
        handoffsBySession: {
          's-keep': [
            {
              sessionId: 's-keep',
              fileName: 'h1.md',
              filePath: '/tmp/h1.md',
              size: 120,
              updatedAt: 1000
            }
          ],
          's-deleted': [
            {
              sessionId: 's-deleted',
              fileName: 'h2.md',
              filePath: '/tmp/h2.md',
              size: 240,
              updatedAt: 2000
            }
          ]
        },
        drawerTarget: { sessionId: 's-deleted', fileName: 'h2.md' },
        drawerHandoff: {
          sessionId: 's-deleted',
          fileName: 'h2.md',
          filePath: '/tmp/h2.md',
          content: '# handoff',
          size: 240,
          updatedAt: 2000
        },
        drawerLoading: false,
        drawerError: null
      })

      store.getState().pruneSessions(new Set(['s-keep']))

      const next = store.getState()
      expect(Object.keys(next.handoffsBySession)).toEqual(['s-keep'])
      expect(next.drawerTarget).toBeNull()
      expect(next.drawerHandoff).toBeNull()
    })
  })
})
