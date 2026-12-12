import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hasBillableUsage, type UnifiedUsage } from '@shared/events'
import { normalizeAgyUsage } from '@core/adapters/agy/agyPayloadParsers'
import { CodexThreadUsageTracker } from '@core/adapters/codex/codexUsageTracker'
import { evaluateAutoCompact } from '@core/compact/AutoCompactService'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { LocalUsageScannerService } from '@core/analytics/LocalUsageScannerService'
import { resolveTrendBucket, UsageAnalyticsService } from '@core/analytics/UsageAnalyticsService'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { formatQuotaWindowPercentages, formatRawQuotaUsedPercent } from '../src/renderer/utils/usageReportHelpers'
import type { ThreadTokenUsageUpdatedNotification } from '@core/adapters/codex/generated/v2/ThreadTokenUsageUpdatedNotification'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function mkCodexNotif(params: {
  threadId?: string
  turnId?: string
  total: {
    inputTokens: number
    cachedInputTokens?: number
    cacheWriteInputTokens?: number
    outputTokens: number
    reasoningOutputTokens?: number
    totalTokens?: number
  }
  last?: {
    inputTokens: number
    cachedInputTokens?: number
    cacheWriteInputTokens?: number
    outputTokens: number
    reasoningOutputTokens?: number
    totalTokens?: number
  }
  window?: number | null
}): ThreadTokenUsageUpdatedNotification {
  const mkBreakdown = (v: typeof params.total) => ({
    inputTokens: v.inputTokens,
    cachedInputTokens: v.cachedInputTokens ?? 0,
    cacheWriteInputTokens: v.cacheWriteInputTokens ?? 0,
    outputTokens: v.outputTokens,
    reasoningOutputTokens: v.reasoningOutputTokens ?? 0,
    totalTokens: v.totalTokens ?? v.inputTokens + v.outputTokens
  })
  return {
    threadId: params.threadId ?? 'thread-1',
    turnId: params.turnId ?? '',
    tokenUsage: {
      total: mkBreakdown(params.total),
      last: mkBreakdown(params.last ?? params.total),
      modelContextWindow: params.window ?? 258_400
    }
  }
}

describe('CodexThreadUsageTracker epoch-aware delta accounting', () => {
  it('accumulates multi-step tool loop deltas accurately across multiple turns (1000 -> 1100 -> 1250 = 250)', () => {
    const tracker = new CodexThreadUsageTracker('thread-1', false)

    // Turn 1: 2 requests -> total goes 0 -> 600 -> 1000
    tracker.onTurnStarting()
    tracker.onTurnStarted('turn-1')
    const u1a = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-1',
        total: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 100, totalTokens: 600 },
        last: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 100, totalTokens: 600 }
      })
    )
    expect(u1a?.totalTokens).toBe(600)
    expect(u1a?.contextUsed).toBe(600)

    const u1b = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-1',
        total: { inputTokens: 850, cachedInputTokens: 300, outputTokens: 150, totalTokens: 1000 },
        last: { inputTokens: 350, cachedInputTokens: 200, outputTokens: 50, totalTokens: 400 }
      })
    )
    expect(u1b?.totalTokens).toBe(1000)
    expect(u1b?.inputTokens).toBe(850)
    expect(u1b?.cachedReadTokens).toBe(300)
    expect(u1b?.outputTokens).toBe(150)
    expect(u1b?.contextUsed).toBe(400)
    const done1 = tracker.onTurnCompleted('turn-1')
    expect(done1?.totalTokens).toBe(1000)
    expect(done1?.completeness).toBe('exact')

    // Turn 2: 2 requests -> total goes 1000 -> 1100 -> 1250 => turn 2 must be 250 (NOT 150 and NOT 1250)
    tracker.onTurnStarting()
    tracker.onTurnStarted('turn-2')
    tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-2',
        total: { inputTokens: 930, cachedInputTokens: 350, outputTokens: 170, totalTokens: 1100 },
        last: { inputTokens: 80, cachedInputTokens: 50, outputTokens: 20, totalTokens: 100 }
      })
    )
    // Duplicate push (e.g. rate-limit refresh) must be a no-op
    const dup = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-2',
        total: { inputTokens: 930, cachedInputTokens: 350, outputTokens: 170, totalTokens: 1100 },
        last: { inputTokens: 80, cachedInputTokens: 50, outputTokens: 20, totalTokens: 100 }
      })
    )
    expect(dup?.contextOnly).toBe(true)

    const u2b = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-2',
        total: { inputTokens: 1050, cachedInputTokens: 420, outputTokens: 200, totalTokens: 1250 },
        last: { inputTokens: 120, cachedInputTokens: 70, outputTokens: 30, totalTokens: 150 }
      })
    )
    expect(u2b?.totalTokens).toBe(250)
    expect(u2b?.inputTokens).toBe(200)
    expect(u2b?.cachedReadTokens).toBe(120)
    expect(u2b?.outputTokens).toBe(50)
    expect(u2b?.contextUsed).toBe(150)
    const done2 = tracker.onTurnCompleted('turn-2')
    expect(done2?.totalTokens).toBe(250)
    expect(done2?.completeness).toBe('exact')
  })

  it('anchors resumed threads on historical replay without billing prior history', () => {
    const tracker = new CodexThreadUsageTracker('thread-resumed', true)

    // Replay arrives right after thread/resume with a historical turnId while idle
    const replay = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        threadId: 'thread-resumed',
        turnId: 'turn-old-99',
        total: { inputTokens: 49_000, cachedInputTokens: 40_000, outputTokens: 1_000, totalTokens: 50_000 },
        last: { inputTokens: 12_000, cachedInputTokens: 10_000, outputTokens: 200, totalTokens: 12_200 }
      })
    )
    expect(replay?.contextOnly).toBe(true)
    expect(replay?.contextUsed).toBe(12_200)
    expect(hasBillableUsage(replay)).toBe(false)

    // New turn arrives and adds 500 tokens on top of 50_000
    tracker.onTurnStarting()
    tracker.onTurnStarted('turn-new-1')
    tracker.onTokenUsageUpdated(
      mkCodexNotif({
        threadId: 'thread-resumed',
        turnId: 'turn-new-1',
        total: { inputTokens: 49_400, cachedInputTokens: 40_300, outputTokens: 1_100, totalTokens: 50_500 },
        last: { inputTokens: 400, cachedInputTokens: 300, outputTokens: 100, totalTokens: 500 }
      })
    )
    const done = tracker.onTurnCompleted('turn-new-1')
    expect(done?.totalTokens).toBe(500)
    expect(done?.completeness).toBe('exact')
  })

  it('anchors safely as lower-bound when cold resume receives no replay before first turn', () => {
    const tracker = new CodexThreadUsageTracker('thread-cold', true)
    tracker.onTurnStarting()
    tracker.onTurnStarted('turn-1')

    // First packet carries cumulative total=80_000 while last=1_000 -> must NOT absorb 80_000 history
    const first = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        threadId: 'thread-cold',
        turnId: 'turn-1',
        total: { inputTokens: 78_000, outputTokens: 2_000, totalTokens: 80_000 },
        last: { inputTokens: 900, outputTokens: 100, totalTokens: 1_000 }
      })
    )
    expect(first?.contextOnly).toBe(true)

    // Second request in same turn advances total by 1_500
    const second = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        threadId: 'thread-cold',
        turnId: 'turn-1',
        total: { inputTokens: 79_300, outputTokens: 2_200, totalTokens: 81_500 },
        last: { inputTokens: 1_300, outputTokens: 200, totalTokens: 1_500 }
      })
    )
    expect(second?.totalTokens).toBe(1_500)
    expect(second?.completeness).toBe('lower-bound')
  })

  it('opens a new epoch on synthetic context-window-exceeded overwrite without billing scalar jump', () => {
    const tracker = new CodexThreadUsageTracker('thread-1', false)
    tracker.onTurnStarting()
    tracker.onTurnStarted('turn-1')
    tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-1',
        total: { inputTokens: 9_000, outputTokens: 1_000, totalTokens: 10_000 },
        last: { inputTokens: 9_000, outputTokens: 1_000, totalTokens: 10_000 }
      })
    )

    // Codex v0.174.0 synthetic overwrite: totalTokens=258400 with all components 0
    const overwrite = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-1',
        total: { inputTokens: 0, outputTokens: 0, totalTokens: 258_400 },
        last: { inputTokens: 0, outputTokens: 0, totalTokens: 258_400 }
      })
    )
    expect(overwrite?.contextOnly).toBe(true)
    expect(tracker.getEpoch()).toBe(1)

    const done = tracker.onTurnCompleted('turn-1')
    expect(done?.totalTokens).toBe(10_000)
    expect(done?.completeness).toBe('partial')
  })

  it('isolates standalone compact usage and cross-thread notifications from user turns', () => {
    const tracker = new CodexThreadUsageTracker('thread-1', false)
    tracker.onTurnStarting()
    tracker.onTurnStarted('turn-1')
    tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-1',
        total: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 }
      })
    )
    // Subagent thread notification must be ignored
    const subIgnored = tracker.onTokenUsageUpdated(
      mkCodexNotif({
        threadId: 'sub-thread-9',
        turnId: 'turn-1',
        total: { inputTokens: 99_000, outputTokens: 1_000, totalTokens: 100_000 }
      })
    )
    expect(subIgnored).toBeUndefined()
    expect(tracker.onTurnCompleted('turn-1')?.totalTokens).toBe(1000)

    // Standalone compact advances total from 1000 -> 1400
    tracker.onCompactStarted()
    tracker.onTokenUsageUpdated(
      mkCodexNotif({
        total: { inputTokens: 1_150, outputTokens: 250, totalTokens: 1_400 },
        last: { inputTokens: 350, outputTokens: 50, totalTokens: 400 }
      })
    )
    const compactUsage = tracker.onCompactFinished()
    expect(compactUsage?.scope).toBe('compact')
    expect(compactUsage?.totalTokens).toBe(400)

    // Next user turn starts from baseline 1400, NOT 1000
    tracker.onTurnStarting()
    tracker.onTurnStarted('turn-2')
    tracker.onTokenUsageUpdated(
      mkCodexNotif({
        turnId: 'turn-2',
        total: { inputTokens: 1_350, outputTokens: 350, totalTokens: 1_700 },
        last: { inputTokens: 200, outputTokens: 100, totalTokens: 300 }
      })
    )
    expect(tracker.onTurnCompleted('turn-2')?.totalTokens).toBe(300)
  })
})

describe('AGY normalization, AutoCompact isolation, idempotent ledger & quota formatting', () => {
  it('marks context-only AGY payloads as non-billable and never backfills contextUsed from totalTokens', () => {
    const ctxOnly = normalizeAgyUsage(undefined, 64_000, 1_048_576)
    expect(ctxOnly?.contextOnly).toBe(true)
    expect(ctxOnly?.contextUsed).toBe(64_000)
    expect(hasBillableUsage(ctxOnly)).toBe(false)

    const billable = normalizeAgyUsage(
      {
        inputTokens: 120_000,
        cachedReadTokens: 4_880_000,
        cachedWriteTokens: 0,
        outputTokens: 20_000,
        thoughtTokens: 8_000,
        totalTokens: 5_020_000
      },
      undefined,
      1_048_576
    )
    expect(billable?.inputTokens).toBe(5_000_000)
    expect(billable?.totalTokens).toBe(5_020_000)
    expect(billable?.contextUsed).toBeUndefined()
    expect(hasBillableUsage(billable)).toBe(true)

    // AutoCompact MUST NOT trigger from cumulative 5.02M totalTokens when contextUsed is missing
    const compactEval = evaluateAutoCompact(
      { ...DEFAULT_SETTINGS.autoCompact, enabled: true, maxTokens: 512_000, contextRatio: 0.7 },
      { engine: 'agy', model: null },
      billable!
    )
    expect(compactEval.shouldCompact).toBe(false)
  })

  it('rejects synthetic context-only placeholders in hasBillableUsage', () => {
    const dirty: UnifiedUsage = {
      engine: 'agy',
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 88_000,
      contextUsed: 88_000
    }
    expect(hasBillableUsage(dirty)).toBe(false)
  })

  it('inserts usage_records idempotently when given a stable operationId', () => {
    const dir = makeTempDir('patchbay-idempotent-usage-')
    const db = new PatchbayDatabase(createPatchbayPaths(dir))
    const repo = new PatchbayRepository(db.db)
    const project = repo.createProject({ name: 'P', rootPath: dir, vcsType: 'none' })
    const session = repo.createSession({ projectId: project.id, engine: 'codex', title: 'S' })

    const first = repo.insertUsageRecord({
      id: 'op-stable-1',
      sessionId: session.id,
      projectId: project.id,
      engine: 'codex',
      model: 'gpt-6.2-sol',
      turnId: 'turn-1',
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 500,
      cachedWriteTokens: 0,
      reasoningTokens: 50,
      totalTokens: 1200,
      contextUsed: 1200,
      contextWindow: 258_400,
      durationMs: 1200
    })
    const dup = repo.insertUsageRecord({
      id: 'op-stable-1',
      sessionId: session.id,
      projectId: project.id,
      engine: 'codex',
      model: 'gpt-6.2-sol',
      turnId: 'turn-1',
      inputTokens: 9999,
      outputTokens: 9999,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 19998,
      contextUsed: 1200,
      contextWindow: 258_400,
      durationMs: 1200
    })

    expect(dup.id).toBe(first.id)
    expect(dup.totalTokens).toBe(1200)
    expect(repo.getSessionUsageSummary(session.id).turnCount).toBe(1)
    expect(repo.getSessionUsageSummary(session.id).totalTokens).toBe(1200)
    db.close()
  })

  it('preserves rawUsedPct > 100 while clamping progress bar usedPct to 100', () => {
    const over = formatQuotaWindowPercentages(118.4)
    expect(formatRawQuotaUsedPercent(118.4)).toBe(118)
    expect(over.usedPct).toBe(100)
    expect(over.remainingPct).toBe(0)
  })
})

describe('Phase 2 timezone bucketing & mixed-model session breakdown', () => {
  it('aligns day trend buckets to explicit client tzOffsetMinutes across midnight', () => {
    // 2026-12-12T17:30:00Z is 2026-12-13 01:30 in UTC+8 (offset -480) and 2026-12-12 09:30 in UTC-8 (offset +480)
    const ts = Date.parse('2026-12-12T17:30:00Z')
    expect(resolveTrendBucket(ts, 'day', -480).bucketKey).toBe('2026-12-13')
    expect(resolveTrendBucket(ts, 'day', 480).bucketKey).toBe('2026-12-12')
  })

  it('annotates mixed-model sessions in UsageAnalyticsService.bySession instead of silently hiding models', () => {
    const dir = makeTempDir('patchbay-mixed-models-')
    const db = new PatchbayDatabase(createPatchbayPaths(dir))
    const repo = new PatchbayRepository(db.db)
    const analytics = new UsageAnalyticsService(db.db)
    const project = repo.createProject({ name: 'P', rootPath: dir, vcsType: 'none' })
    const session = repo.createSession({ projectId: project.id, engine: 'agy', title: 'Mixed' })

    repo.insertUsageRecord({
      id: 'op-m1',
      sessionId: session.id,
      projectId: project.id,
      engine: 'agy',
      model: 'gemini-4-neon-high',
      turnId: 't1',
      inputTokens: 1000,
      outputTokens: 100,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1100,
      contextUsed: 1100,
      contextWindow: 1_048_576,
      durationMs: 500
    })
    repo.insertUsageRecord({
      id: 'op-m2',
      sessionId: session.id,
      projectId: project.id,
      engine: 'agy',
      model: 'claude-sonnet-5-5',
      turnId: 't2',
      inputTokens: 2000,
      outputTokens: 200,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 2200,
      contextUsed: 2200,
      contextWindow: 1_048_576,
      durationMs: 600
    })

    const report = analytics.getReport()
    expect(report.bySession).toHaveLength(1)
    expect(report.bySession[0]?.distinctModelCount).toBe(2)
    expect(report.bySession[0]?.model).toContain('(+1)')
    db.close()
  })
})

describe('Phase 3 LocalUsageScannerService read-only scan, dedup & remote isolation', () => {
  it('scans AGY transcripts & Codex rollouts read-only, deduplicates forked AGY events, and ignores synthetic Codex overwrites', async () => {
    const root = makeTempDir('patchbay-local-global-')
    const agyCliRoot = path.join(root, 'agy-cli')
    const agyDesktopRoot = path.join(root, 'agy-desktop')
    const codexRoot = path.join(root, 'codex-sessions')

    // Create two forked AGY CLI sessions sharing step_index=1 (identical inherited event) + one unique step
    const s1LogDir = path.join(agyCliRoot, 'sess-1', '.system_generated', 'logs')
    const s2LogDir = path.join(agyCliRoot, 'sess-2', '.system_generated', 'logs')
    fs.mkdirSync(s1LogDir, { recursive: true })
    fs.mkdirSync(s2LogDir, { recursive: true })

    const sharedStep = JSON.stringify({
      step_index: 1,
      created_at: '2026-12-12T06:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 4000,
      output_tokens: 200
    })
    const uniqueStep = JSON.stringify({
      step_index: 2,
      created_at: '2026-12-12T06:05:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 500,
      cache_read_tokens: 4500,
      output_tokens: 300
    })
    fs.writeFileSync(path.join(s1LogDir, 'transcript.jsonl'), `${sharedStep}\n`, 'utf8')
    // transcript_full.jsonl must NEVER be double-counted alongside transcript.jsonl
    fs.writeFileSync(path.join(s1LogDir, 'transcript_full.jsonl'), `${sharedStep}\n`, 'utf8')
    fs.writeFileSync(path.join(s2LogDir, 'transcript.jsonl'), `${sharedStep}\n${uniqueStep}\n`, 'utf8')

    // Create a Codex rollout with 2 monotonic increments, 1 duplicate, and 1 synthetic context-window overwrite
    const codexDayDir = path.join(codexRoot, '2026', '12', '12')
    fs.mkdirSync(codexDayDir, { recursive: true })
    const rolloutLines = [
      JSON.stringify({ type: 'turn_context', timestamp: '2026-12-12T06:10:00Z', payload: { model: 'gpt-6.2-sol' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-12T06:10:05Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, total_tokens: 1100 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, total_tokens: 1100 }
          }
        }
      }),
      // Duplicate total vector -> ignored
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-12T06:10:06Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, total_tokens: 1100 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, total_tokens: 1100 }
          }
        }
      }),
      // Monotonic increment (+300 total)
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-12T06:10:10Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1250, cached_input_tokens: 600, output_tokens: 150, total_tokens: 1400 },
            last_token_usage: { input_tokens: 250, cached_input_tokens: 200, output_tokens: 50, total_tokens: 300 }
          }
        }
      }),
      // Synthetic context-window-exceeded overwrite -> must NOT bill 258_400
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-12T06:10:15Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 258_400 },
            last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 258_400 }
          }
        }
      })
    ]
    fs.writeFileSync(path.join(codexDayDir, 'rollout-2026-12-12-test.jsonl'), rolloutLines.join('\n'), 'utf8')

    const scanner = new LocalUsageScannerService({
      roots: {
        'agy-cli': agyCliRoot,
        'agy-desktop': agyDesktopRoot,
        'codex-cli': codexRoot
      }
    })
    const res = await scanner.scan({ tzOffsetMinutes: 0 })

    // AGY CLI: sharedStep (5200) counted once + uniqueStep (5300) = 10_500; 1 deduplicated
    const agySrc = res.sources.find((s) => s.sourceId === 'agy-cli')
    expect(agySrc?.available).toBe(true)
    expect(agySrc?.totals.totalTokens).toBe(10_500)
    expect(agySrc?.deduplicatedCount).toBe(1)

    // AGY Desktop directory does not exist -> available=false, 0 tokens
    const desktopSrc = res.sources.find((s) => s.sourceId === 'agy-desktop')
    expect(desktopSrc?.available).toBe(false)
    expect(desktopSrc?.totals.totalTokens).toBe(0)

    // Codex CLI: 1100 + 300 = 1400 (synthetic 258_400 skipped)
    const codexSrc = res.sources.find((s) => s.sourceId === 'codex-cli')
    expect(codexSrc?.available).toBe(true)
    expect(codexSrc?.totals.totalTokens).toBe(1_400)
    expect(res.totals.totalTokens).toBe(11_900)
    expect(res.byModel.map((m) => `${m.engine}:${m.model}`)).toContain('codex:gpt-6.2-sol')
  })

  it('blocks scanLocalGlobalUsage over remote gateway (host-only privacy boundary)', () => {
    const dir = makeTempDir('patchbay-remote-policy-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dir))
    const decision = guard.evaluateRpc(
      'scanLocalGlobalUsage',
      [{}],
      DEFAULT_SETTINGS.remoteGateway!,
      'remote-desktop'
    )
    expect(decision.allowed).toBe(false)
    expect(decision.level).toBe('L3')
  })
})
