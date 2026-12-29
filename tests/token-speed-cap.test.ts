import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'
import type { ChatMessage } from '@shared/types'
import { createChatStore, type ChatStoreDeps } from '@renderer/utils/chatStoreFactory'
import {
  MAX_DELTA_COALESCE_SPAN_MS,
  SessionEventBatcher
} from '@renderer/utils/sessionEventBatcher'
import {
  ACTIVE_STREAM_GAP_MAX_MS,
  appendStreamTokenDelta,
  applyReportedUsageToLiveSpeed,
  buildSpeedChartSeries,
  computeBlockedWaitMs,
  computeComposerTokenSpeed,
  createLiveTokenSpeedSample,
  deriveHistoricalTurnSpeed,
  estimateStreamedTokenCount,
  finalizeTurnSpeedRecord,
  formatCompactQuotaWindowLabel,
  formatSpeedDuration,
  formatTokenSpeed,
  formatTokenSpeedNumber,
  MAX_LIVE_SPEED_BUCKETS,
  recordApprovalSpeedEvent,
  recordToolCallSpeedEvent,
  toPersistedMessageSpeedMetrics
} from '@renderer/utils/tokenSpeedHelpers'
import { readRendererStyles } from './helpers/readRendererStyles'

function makeChatDeps(overrides?: Partial<ChatStoreDeps['transport']>): ChatStoreDeps {
  return {
    transport: {
      getSessionMessages: vi.fn().mockResolvedValue([]),
      getSessionRuntime: vi.fn().mockResolvedValue({
        models: [],
        pendingApprovals: [],
        rateLimit: undefined
      }),
      getSessionUsageSummary: vi.fn().mockResolvedValue({
        sessionId: 's1',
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
      sendPrompt: vi.fn().mockResolvedValue(undefined),
      setSessionMode: vi.fn().mockResolvedValue(undefined),
      respondApproval: vi.fn().mockResolvedValue(undefined),
      abortTurn: vi.fn().mockResolvedValue(undefined),
      resumeSession: vi.fn().mockResolvedValue({
        models: [],
        pendingApprovals: [],
        rateLimit: undefined
      }),
      triggerCompact: vi.fn().mockResolvedValue(undefined),
      ...overrides
    },
    refreshWorkspace: vi.fn().mockResolvedValue(undefined)
  }
}

describe('tokenSpeedHelpers', () => {
  it('estimates streamed token counts for ASCII, CJK, and mixed text', () => {
    expect(estimateStreamedTokenCount('')).toBe(0)
    // 40 ASCII chars -> ~10 tokens
    expect(estimateStreamedTokenCount('a'.repeat(40))).toBeCloseTo(10, 4)
    // 10 CJK chars -> ~6.5 tokens
    expect(estimateStreamedTokenCount('一二三四五六七八九十')).toBeCloseTo(6.5, 4)
  })

  it('tracks TTFT, active streaming ms, and excludes long tool-call pauses', () => {
    let sample = createLiveTokenSpeedSample(1000)
    sample = appendStreamTokenDelta(sample, 'Hello world! '.repeat(4), 1800, 1000)
    expect(sample.firstTokenAt).toBe(1800)
    expect(sample.activeOutputMs).toBe(0)

    // Continuous streaming chunk 500ms later -> counted as active
    sample = appendStreamTokenDelta(sample, 'More output text. '.repeat(4), 2300, 1000)
    expect(sample.activeOutputMs).toBe(500)

    // Tool call runs for 8 seconds -> gap exceeds ACTIVE_STREAM_GAP_MAX_MS, excluded from activeOutputMs
    sample = appendStreamTokenDelta(
      sample,
      'After tool execution. '.repeat(4),
      2300 + ACTIVE_STREAM_GAP_MAX_MS + 5500,
      1000
    )
    expect(sample.activeOutputMs).toBe(500)

    // Next burst chunk 400ms later -> counted again
    sample = appendStreamTokenDelta(
      sample,
      'Final summary text. '.repeat(4),
      2300 + ACTIVE_STREAM_GAP_MAX_MS + 5900,
      1000
    )
    expect(sample.activeOutputMs).toBe(900)
  })

  it('finalizes completed turn speed using exact provider tokens and falls back to total duration on large hidden reasoning', () => {
    let sample = createLiveTokenSpeedSample(1000)
    sample = appendStreamTokenDelta(sample, 'x'.repeat(200), 2000, 1000) // 50 est tok
    sample = appendStreamTokenDelta(sample, 'y'.repeat(200), 3000, 1000) // +50 est tok, activeMs = 1000

    const exact = finalizeTurnSpeedRecord({
      live: sample,
      usage: {
        engine: 'agy',
        inputTokens: 1000,
        outputTokens: 120,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1120
      },
      turnStartedAt: 1000,
      completedAt: 13000 // e.g. included a 10s tool pause
    })

    expect(exact).not.toBeNull()
    expect(exact!.estimated).toBe(false)
    expect(exact!.outputTokens).toBe(120)
    // Two 50-token chunks 1s apart -> extrapolated full active duration is 2s (50 tok/s base -> 60 tok/s after 120 exact report)
    expect(exact!.activeOutputMs).toBe(2000)
    expect(exact!.tokensPerSec).toBeCloseTo(60, 2)
    expect(exact!.ttftMs).toBe(1000)

    // Hidden reasoning case: only 20 visible est tokens over 500ms, but provider reported 1000 output tokens over 10s
    let hiddenSample = createLiveTokenSpeedSample(1000)
    hiddenSample = appendStreamTokenDelta(hiddenSample, 'a'.repeat(40), 10500, 1000)
    hiddenSample = appendStreamTokenDelta(hiddenSample, 'b'.repeat(40), 11000, 1000)
    const hiddenFinal = finalizeTurnSpeedRecord({
      live: hiddenSample,
      usage: {
        engine: 'codex',
        inputTokens: 500,
        outputTokens: 1000,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 950,
        totalTokens: 1500
      },
      turnStartedAt: 1000,
      completedAt: 11000
    })

    expect(hiddenFinal).not.toBeNull()
    expect(hiddenFinal!.activeOutputMs).toBeNull()
    expect(hiddenFinal!.tokensPerSec).toBeCloseTo(100, 2)
  })

  it('derives historical latest turn speed and weighted session average from persisted messages', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', sessionId: 's1', role: 'user', content: 'hi', createdAt: 1000 },
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'hello',
        durationMs: 2000,
        usage: {
          engine: 'agy',
          inputTokens: 100,
          outputTokens: 100,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 200
        },
        createdAt: 3000
      },
      { id: 'u2', sessionId: 's1', role: 'user', content: 'next', createdAt: 4000 },
      {
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        content: 'world',
        durationMs: 4000,
        usage: {
          engine: 'agy',
          inputTokens: 150,
          outputTokens: 300,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 450
        },
        createdAt: 8000
      }
    ]

    const hist = deriveHistoricalTurnSpeed(messages)
    expect(hist.measuredTurns).toBe(2)
    expect(hist.latest?.outputTokens).toBe(300)
    expect(hist.latest?.tokensPerSec).toBeCloseTo(75, 2)
    // Weighted average: (100 + 300) / (2 + 4) = 66.67 tok/s
    expect(hist.sessionAvgTokensPerSec).toBeCloseTo(400 / 6, 2)

    const idleSnap = computeComposerTokenSpeed({
      isSending: false,
      messages,
      now: 10000
    })
    expect(idleSnap.mode).toBe('completed')
    expect(idleSnap.tokensPerSec).toBeCloseTo(75, 2)
    expect(idleSnap.sessionAvgTokensPerSec).toBeCloseTo(400 / 6, 2)
  })

  it('computes waiting-first-token, live streaming, and tool-paused modes cleanly', () => {
    const waiting = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 1000,
      live: createLiveTokenSpeedSample(1000),
      messages: [],
      now: 2400
    })
    expect(waiting.mode).toBe('waiting-first-token')
    expect(waiting.elapsedMs).toBe(1400)

    let live = createLiveTokenSpeedSample(1000)
    live = appendStreamTokenDelta(live, 'x'.repeat(160), 2000, 1000) // 40 tok (segment anchor)
    live = appendStreamTokenDelta(live, 'y'.repeat(160), 3000, 1000) // +40 tok over 1s -> 40 tok/s
    live = applyReportedUsageToLiveSpeed(live, undefined, 1000)!

    const streamingSnap = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 1000,
      live,
      hasRunningToolCall: false,
      messages: [],
      now: 3100
    })
    expect(streamingSnap.mode).toBe('live')
    expect(streamingSnap.tokensPerSec).toBeCloseTo(40, 1)
    expect(streamingSnap.basis).toBe('streaming')
    expect(streamingSnap.ttftMs).toBe(1000)

    const toolPausedSnap = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 1000,
      live,
      hasRunningToolCall: true,
      messages: [],
      now: 5000
    })
    expect(toolPausedSnap.mode).toBe('tool-paused')
    expect(toolPausedSnap.tokensPerSec).toBeCloseTo(40, 1)
  })

  it('formats speeds, compact quota labels, and durations concisely', () => {
    expect(formatTokenSpeedNumber(null)).toBe('—')
    expect(formatTokenSpeed(null)).toBe('— tok/s')
    expect(formatTokenSpeedNumber(68.44, true)).toBe('~68.4')
    expect(formatTokenSpeed(68.44, true)).toBe('~68.4 tok/s')
    expect(formatTokenSpeed(124.6, false)).toBe('125 tok/s')
    expect(formatCompactQuotaWindowLabel(300)).toBe('5h')
    expect(formatCompactQuotaWindowLabel(10080)).toBe('周')
    expect(formatCompactQuotaWindowLabel(1440)).toBe('1d')
    expect(formatCompactQuotaWindowLabel(45)).toBe('45m')
    expect(formatSpeedDuration(450)).toBe('450ms')
    expect(formatSpeedDuration(2340)).toBe('2.3s')
    expect(formatSpeedDuration(75000)).toBe('1m15s')
  })

  it('accumulates per-second speed buckets, preserves pauses in finalized speedSeries, and caps history', () => {
    let sample = createLiveTokenSpeedSample(1000)
    // Bucket 1000..1999: two deltas -> 10 + 15 = 25 est tokens
    sample = appendStreamTokenDelta(sample, 'a'.repeat(40), 1200, 1000)
    sample = appendStreamTokenDelta(sample, 'b'.repeat(60), 1700, 1000)
    // Bucket 2000..2999: 40 est tokens
    sample = appendStreamTokenDelta(sample, 'c'.repeat(160), 2400, 1000)
    // Pause during 3000..3999 (no deltas), resume at 4500..4999: 20 est tokens
    sample = appendStreamTokenDelta(sample, 'd'.repeat(80), 4500, 1000)

    expect(sample.speedBuckets).toHaveLength(3)
    expect(sample.speedBuckets[0]).toMatchObject({ bucketStart: 1000, tokens: 25, measuredTokens: 15, measuredMs: 500 })
    expect(sample.speedBuckets[1]).toMatchObject({ bucketStart: 2000, tokens: 40, measuredTokens: 40, measuredMs: 700 })
    expect(sample.speedBuckets[2]).toMatchObject({ bucketStart: 4000, tokens: 20, measuredTokens: 20, measuredMs: 2100 })

    const finalized = finalizeTurnSpeedRecord({
      live: sample,
      turnStartedAt: 1000,
      completedAt: 5000
    })
    expect(finalized?.speedSeries).toEqual([
      { offsetSec: 0, tokensPerSec: 25 },
      { offsetSec: 1, tokensPerSec: 40 },
      { offsetSec: 2, tokensPerSec: 0 },
      { offsetSec: 3, tokensPerSec: 20 }
    ])

    // Cap live speedBuckets to MAX_LIVE_SPEED_BUCKETS
    let longSample = createLiveTokenSpeedSample(0)
    for (let sec = 0; sec < MAX_LIVE_SPEED_BUCKETS + 15; sec++) {
      longSample = appendStreamTokenDelta(longSample, 'abcd', sec * 1000 + 200, 0)
    }
    expect(longSample.speedBuckets).toHaveLength(MAX_LIVE_SPEED_BUCKETS)
    expect(longSample.speedBuckets[0]!.bucketStart).toBe(15 * 1000)
  })

  it('builds live, tool-paused, last-turn downsampled, and historical-turn bar chart series', () => {
    let live = createLiveTokenSpeedSample(1000)
    live = appendStreamTokenDelta(live, 'a'.repeat(120), 2000, 1000) // 30 tok/s at 2s
    live = appendStreamTokenDelta(live, 'b'.repeat(240), 3000, 1000) // 60 tok/s at 3s
    live = appendStreamTokenDelta(live, 'c'.repeat(160), 4500, 1000) // 40 tok in 0.5s at 4s -> ~80 tok/s

    const liveSnap = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 1000,
      live,
      messages: [],
      now: 4500
    })
    const liveSeries = buildSpeedChartSeries({
      snapshot: liveSnap,
      isSending: true,
      live,
      messages: [],
      now: 4500,
      slotCount: 6
    })
    expect(liveSeries.kind).toBe('live')
    expect(liveSeries.points).toHaveLength(6)
    expect(liveSeries.peakTokensPerSec).toBeCloseTo(80, 1)
    expect(liveSeries.points[5]!.isActive).toBe(true)
    expect(liveSeries.points[5]!.tokensPerSec).toBeCloseTo(80, 1)

    // Tool paused for 25s -> trailing silence is capped so prior streaming bars stay visible
    const pausedSnap = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 1000,
      live,
      hasRunningToolCall: true,
      messages: [],
      now: 29_500
    })
    const pausedSeries = buildSpeedChartSeries({
      snapshot: pausedSnap,
      isSending: true,
      live,
      messages: [],
      now: 29_500,
      slotCount: 6
    })
    expect(pausedSeries.kind).toBe('live')
    expect(pausedSeries.points.some((p) => p.tokensPerSec > 0)).toBe(true)

    // Completed turn with more buckets than slotCount -> downsampled cleanly
    let twelveSecLive = createLiveTokenSpeedSample(1000)
    for (let idx = 0; idx < 12; idx++) {
      twelveSecLive = appendStreamTokenDelta(twelveSecLive, 'x'.repeat(160), 1000 + idx * 1000, 1000)
    }
    const completed = finalizeTurnSpeedRecord({
      live: twelveSecLive,
      turnStartedAt: 1000,
      completedAt: 13000
    })
    const completedSnap = computeComposerTokenSpeed({
      isSending: false,
      lastCompleted: completed,
      messages: [],
      now: 14000
    })
    const lastTurnSeries = buildSpeedChartSeries({
      snapshot: completedSnap,
      isSending: false,
      lastCompleted: completed,
      messages: [],
      now: 14000,
      slotCount: 6
    })
    expect(lastTurnSeries.kind).toBe('last-turn')
    expect(lastTurnSeries.points).toHaveLength(6)
    expect(lastTurnSeries.points.every((p) => p.tokensPerSec > 0)).toBe(true)

    // Reopened historical session -> falls back to per-turn bar series
    const messages: ChatMessage[] = [
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'one',
        durationMs: 2000,
        usage: {
          engine: 'agy',
          inputTokens: 50,
          outputTokens: 80,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 130
        },
        createdAt: 3000
      },
      {
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        content: 'two',
        durationMs: 2000,
        usage: {
          engine: 'agy',
          inputTokens: 60,
          outputTokens: 160,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 220
        },
        createdAt: 8000
      }
    ]
    const histSnap = computeComposerTokenSpeed({
      isSending: false,
      messages,
      now: 10000
    })
    const turnsSeries = buildSpeedChartSeries({
      snapshot: histSnap,
      isSending: false,
      messages,
      now: 10000,
      slotCount: 8,
      padTurnsToSlotCount: false
    })
    expect(turnsSeries.kind).toBe('turns')
    expect(turnsSeries.points).toHaveLength(2)
    expect(turnsSeries.points[0]!.label).toBe('#1')
    expect(turnsSeries.points[0]!.tokensPerSec).toBeCloseTo(40, 1)
    expect(turnsSeries.points[1]!.label).toBe('#2')
    expect(turnsSeries.points[1]!.tokensPerSec).toBeCloseTo(80, 1)
    expect(turnsSeries.peakTokensPerSec).toBeCloseTo(80, 1)
  })

  it('prevents inflated burst throughput when large unmeasured chunks arrive around tool pauses', () => {
    // Reproduces the buffered-burst + tool-pause scenario:
    // T=0s turn starts -> T=4s isolated 250-token chunk -> 3s tool wait -> T=9s 200-token chunk + 0.5s later 25-token tail
    let sample = createLiveTokenSpeedSample(0)
    sample = appendStreamTokenDelta(sample, 'a'.repeat(1000), 4000, 0) // 250 est tokens (segment 1 anchor)
    sample = recordToolCallSpeedEvent(sample, 'tc-1', 'running', 4200, 0)!
    sample = recordToolCallSpeedEvent(sample, 'tc-1', 'done', 7200, 0)! // 3000ms blocked wait
    sample = appendStreamTokenDelta(sample, 'b'.repeat(800), 9000, 0) // 200 est tokens (segment 2 anchor)
    sample = appendStreamTokenDelta(sample, 'c'.repeat(100), 9500, 0) // 25 est tokens over 500ms
    sample = recordToolCallSpeedEvent(sample, 'tc-2', 'running', 9600, 0)!

    // Previously 475 / 0.5s would report ~950 tok/s; now it falls back to net model elapsed time (6.6s -> ~72 tok/s).
    const pausedSnap = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 0,
      live: sample,
      hasRunningToolCall: true,
      messages: [],
      now: 12_600 // tc-2 has been running for 3s, still excluded from model time
    })
    expect(pausedSnap.mode).toBe('tool-paused')
    expect(pausedSnap.basis).toBe('model-elapsed')
    expect(pausedSnap.blockedWaitMs).toBe(6000)
    expect(pausedSnap.modelElapsedMs).toBe(6600)
    expect(pausedSnap.tokensPerSec).toBeCloseTo(475 / 6.6, 1)

    // Chart bars cap burst-dominated buckets relative to baseline so the 250-tok dump doesn't show a 250+ tok/s spike
    const pausedSeries = buildSpeedChartSeries({
      snapshot: pausedSnap,
      isSending: true,
      live: sample,
      messages: [],
      now: 12_600,
      slotCount: 12
    })
    expect(pausedSeries.peakTokensPerSec).not.toBeNull()
    expect(pausedSeries.peakTokensPerSec!).toBeLessThan(120)

    // Finalized turn also uses net model elapsed time instead of the tiny 500ms activeOutputMs
    sample = recordToolCallSpeedEvent(sample, 'tc-2', 'done', 12_600, 0)!
    const finalized = finalizeTurnSpeedRecord({
      live: sample,
      usage: {
        engine: 'agy',
        inputTokens: 1000,
        outputTokens: 500,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1500
      },
      turnStartedAt: 0,
      completedAt: 13_000 // total 13s - 6s tools = 7s model time
    })
    expect(finalized).not.toBeNull()
    expect(finalized!.basis).toBe('model-elapsed')
    expect(finalized!.blockedWaitMs).toBe(6000)
    expect(finalized!.modelElapsedMs).toBe(7000)
    expect(finalized!.tokensPerSec).toBeCloseTo(500 / 7, 1)
  })

  it('merges overlapping concurrent tool calls and approval waits without double-counting', () => {
    let sample = createLiveTokenSpeedSample(1000)
    sample = recordToolCallSpeedEvent(sample, 't1', 'running', 2000, 1000)!
    // Repeated running progress update for t1 must be a no-op
    const afterDup = recordToolCallSpeedEvent(sample, 't1', 'running', 3000, 1000)!
    expect(afterDup).toBe(sample)

    // Overlapping tool t2 and approval a1
    sample = recordToolCallSpeedEvent(sample, 't2', 'running', 4000, 1000)!
    sample = recordToolCallSpeedEvent(sample, 't1', 'done', 6000, 1000)!
    sample = recordApprovalSpeedEvent(sample, 'a1', 'pending', 7000, 1000)!
    sample = recordToolCallSpeedEvent(sample, 't2', 'done', 8000, 1000)!
    // Still blocked by a1 at 10_000 -> total open merged interval is [2000, 10000] = 8000ms
    expect(computeBlockedWaitMs(sample, 10_000)).toBe(8000)

    sample = recordApprovalSpeedEvent(sample, 'a1', 'resolved', 12_000, 1000)!
    // Union of [2000,6000], [4000,8000], [7000,12000] is [2000,12000] = 10000ms
    expect(sample.blockedWindowStartAt).toBeNull()
    expect(sample.blockedWaitMs).toBe(10_000)
    expect(computeBlockedWaitMs(sample, 15_000)).toBe(10_000)
  })

  it('measures true continuous streaming throughput accurately across a tool pause', () => {
    let sample = createLiveTokenSpeedSample(0)
    // Segment 1: 10 chunks every 200ms, 10 est tokens each (50 tok/s)
    for (let i = 0; i < 10; i++) {
      sample = appendStreamTokenDelta(sample, 'a'.repeat(40), 1000 + i * 200, 0)
    }
    // 10s tool execution
    sample = recordToolCallSpeedEvent(sample, 'tc', 'running', 3000, 0)!
    sample = recordToolCallSpeedEvent(sample, 'tc', 'done', 13_000, 0)!
    // Segment 2: 10 chunks every 200ms, 10 est tokens each (50 tok/s)
    for (let i = 0; i < 10; i++) {
      sample = appendStreamTokenDelta(sample, 'b'.repeat(40), 13_500 + i * 200, 0)
    }

    const liveSnap = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 0,
      live: sample,
      hasRunningToolCall: false,
      messages: [],
      now: 15_400
    })
    expect(liveSnap.basis).toBe('streaming')
    expect(liveSnap.tokensPerSec).toBeCloseTo(50, 1)

    const finalized = finalizeTurnSpeedRecord({
      live: sample,
      usage: {
        engine: 'codex',
        inputTokens: 200,
        outputTokens: 200,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 400
      },
      turnStartedAt: 0,
      completedAt: 15_500
    })
    expect(finalized).not.toBeNull()
    expect(finalized!.basis).toBe('streaming')
    expect(finalized!.blockedWaitMs).toBe(10_000)
    expect(finalized!.tokensPerSec).toBeCloseTo(50, 1)
  })

  it('distinguishes tool-paused from non-tool stream pauses (>2.5s silence)', () => {
    let live = createLiveTokenSpeedSample(1000)
    live = appendStreamTokenDelta(live, 'x'.repeat(160), 2000, 1000)
    live = appendStreamTokenDelta(live, 'y'.repeat(160), 3000, 1000)

    const silentPause = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 1000,
      live,
      hasRunningToolCall: false,
      messages: [],
      now: 3000 + ACTIVE_STREAM_GAP_MAX_MS + 500
    })
    expect(silentPause.mode).toBe('paused')
    expect(silentPause.tokensPerSec).toBeCloseTo(40, 1)

    const toolPause = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 1000,
      live,
      hasRunningToolCall: true,
      messages: [],
      now: 4500
    })
    expect(toolPause.mode).toBe('tool-paused')
  })

  it('prevents 1.6x-2.5x non-streamed tool-argument tokens from inflating finalized speed and scales chart ceiling above avg line', () => {
    let sample = createLiveTokenSpeedSample(0)
    // 200 est tokens over 2s of visible text (100 tok/s)
    for (let i = 0; i < 5; i++) {
      sample = appendStreamTokenDelta(sample, 'a'.repeat(160), 1000 + i * 500, 0)
    }
    // Model spends another 5s generating 220 hidden tool-arg tokens (total reported = 420 = 2.1x est, modelElapsed = 8s)
    const finalized = finalizeTurnSpeedRecord({
      live: sample,
      usage: {
        engine: 'codex',
        inputTokens: 500,
        outputTokens: 420,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 920
      },
      turnStartedAt: 0,
      completedAt: 8000
    })
    expect(finalized).not.toBeNull()
    expect(finalized!.basis).toBe('total-duration')
    // Must fall back to 420 / 8s = 52.5 tok/s instead of inflating to 420 / 2s = 210 tok/s
    expect(finalized!.tokensPerSec).toBeCloseTo(52.5, 1)

    // Hidden reasoning case: avg line (100 tok/s) far exceeds visible per-second bucket peak -> Y-axis ceiling must fit avg line
    let hiddenSample = createLiveTokenSpeedSample(0)
    hiddenSample = appendStreamTokenDelta(hiddenSample, 'a'.repeat(40), 1000, 0) // 10 tok
    hiddenSample = appendStreamTokenDelta(hiddenSample, 'b'.repeat(40), 2000, 0) // 10 tok
    const hiddenCompleted = finalizeTurnSpeedRecord({
      live: hiddenSample,
      usage: {
        engine: 'codex',
        inputTokens: 200,
        outputTokens: 1000,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 980,
        totalTokens: 1200
      },
      turnStartedAt: 0,
      completedAt: 10_000 // 100 tok/s avg, while visible buckets are 10 tok/s
    })
    expect(hiddenCompleted).not.toBeNull()
    const snap = computeComposerTokenSpeed({
      isSending: false,
      lastCompleted: hiddenCompleted,
      messages: [],
      now: 11_000
    })
    const chart = buildSpeedChartSeries({
      snapshot: snap,
      isSending: false,
      lastCompleted: hiddenCompleted,
      messages: [],
      now: 11_000,
      slotCount: 10
    })
    expect(chart.avgTokensPerSec).toBeCloseTo(100, 1)
    expect(chart.maxTokensPerSec).toBeGreaterThan(chart.avgTokensPerSec!)
  })

  it('prefers persisted speedMetrics on historical messages and keeps merged session average consistent with turn chart', () => {
    const persistedMetrics = toPersistedMessageSpeedMetrics({
      outputTokens: 300,
      estimated: false,
      durationMs: 30_000, // included 27s of tool/approval wait
      activeOutputMs: 3000,
      modelElapsedMs: 3000,
      blockedWaitMs: 27_000,
      basis: 'streaming',
      ttftMs: 500,
      tokensPerSec: 100,
      completedAt: 31_000
    })
    expect(persistedMetrics).toBeDefined()

    const messages: ChatMessage[] = [
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'turn 1',
        durationMs: 30_000,
        speedMetrics: persistedMetrics,
        usage: {
          engine: 'agy',
          inputTokens: 100,
          outputTokens: 300,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 400
        },
        createdAt: 31_000
      },
      {
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        content: 'turn 2',
        durationMs: 20_000,
        usage: {
          engine: 'agy',
          inputTokens: 100,
          outputTokens: 200,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 300
        },
        createdAt: 60_000
      }
    ]

    const hist = deriveHistoricalTurnSpeed(messages)
    expect(hist.turns[0]!.tokensPerSec).toBeCloseTo(100, 1)
    expect(hist.turns[0]!.blockedWaitMs).toBe(27_000)
    expect(hist.turns[0]!.ttftMs).toBe(500)

    // In-memory lastCompleted replaces a2's raw 10 tok/s with tool-excluded 50 tok/s (200 tok / 4s)
    const lastCompleted = {
      outputTokens: 200,
      estimated: false,
      durationMs: 20_000,
      activeOutputMs: 4000,
      modelElapsedMs: 4000,
      blockedWaitMs: 16_000,
      basis: 'streaming' as const,
      ttftMs: 400,
      tokensPerSec: 50,
      completedAt: 60_000
    }
    const snap = computeComposerTokenSpeed({
      isSending: false,
      lastCompleted,
      messages,
      now: 65_000
    })
    // Weighted avg across merged turns: (300 + 200) / (3s + 4s) = 500 / 7 ~= 71.43 tok/s
    expect(snap.sessionAvgTokensPerSec).toBeCloseTo(500 / 7, 1)
    const turnsChart = buildSpeedChartSeries({
      snapshot: snap,
      isSending: false,
      lastCompleted,
      messages,
      now: 65_000,
      preferredView: 'turns',
      padTurnsToSlotCount: false
    })
    expect(turnsChart.avgTokensPerSec).toBeCloseTo(500 / 7, 1)
    expect(turnsChart.maxTokensPerSec).toBeGreaterThan(100)
  })

  it('ignores compact and cross-turn usage updates, prevents concurrent streaming from over-subtracting blocked wait, and guards skewed clocks', () => {
    let sample = createLiveTokenSpeedSample(0, 'turn-1')
    sample = applyReportedUsageToLiveSpeed(
      sample,
      {
        engine: 'codex',
        scope: 'compact',
        inputTokens: 100,
        outputTokens: 999,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1099
      },
      0,
      'turn-1'
    )!
    expect(sample.reportedOutputTokens).toBeNull()

    sample = applyReportedUsageToLiveSpeed(
      sample,
      {
        engine: 'codex',
        turnId: 'turn-old',
        inputTokens: 100,
        outputTokens: 888,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 988
      },
      0,
      'turn-1'
    )!
    expect(sample.reportedOutputTokens).toBeNull()

    // Tool stays open (e.g. missed done or concurrent execution) while model keeps streaming 2s of tokens
    sample = recordToolCallSpeedEvent(sample, 'tc-open', 'running', 1000, 0)!
    sample = appendStreamTokenDelta(sample, 'a'.repeat(160), 2000, 0)
    sample = appendStreamTokenDelta(sample, 'b'.repeat(160), 3000, 0)
    sample = appendStreamTokenDelta(sample, 'c'.repeat(160), 4000, 0)
    // Raw open window [1000, 4000] = 3000ms, minus 2000ms concurrent active streaming -> 1000ms net blocked
    expect(computeBlockedWaitMs(sample, 4000)).toBe(1000)

    // Client clock lagging behind host lastTokenAt must not clip latest live buckets off the chart
    const laggedSnap = computeComposerTokenSpeed({
      isSending: true,
      turnStartedAt: 0,
      live: sample,
      messages: [],
      now: 1500 // 2.5s behind lastTokenAt (4000)
    })
    const laggedChart = buildSpeedChartSeries({
      snapshot: laggedSnap,
      isSending: true,
      live: sample,
      messages: [],
      now: 1500,
      slotCount: 6
    })
    expect(laggedChart.points.some((p) => p.tokensPerSec > 0)).toBe(true)

    // Long turn exceeding MAX_LIVE_SPEED_BUCKETS labels truncated tail as "近 Ns" rather than "本轮 Ns"
    let longLive = createLiveTokenSpeedSample(0)
    for (let sec = 0; sec < MAX_LIVE_SPEED_BUCKETS + 20; sec++) {
      longLive = appendStreamTokenDelta(longLive, 'a'.repeat(80), sec * 1000 + 200, 0)
    }
    const longFinal = finalizeTurnSpeedRecord({
      live: longLive,
      turnStartedAt: 0,
      completedAt: (MAX_LIVE_SPEED_BUCKETS + 20) * 1000
    })
    const longSnap = computeComposerTokenSpeed({
      isSending: false,
      lastCompleted: longFinal,
      messages: [],
      now: (MAX_LIVE_SPEED_BUCKETS + 25) * 1000
    })
    const longSeries = buildSpeedChartSeries({
      snapshot: longSnap,
      isSending: false,
      lastCompleted: longFinal,
      messages: [],
      now: (MAX_LIVE_SPEED_BUCKETS + 25) * 1000,
      slotCount: 20
    })
    expect(longSeries.windowLabel).toBe(`近 ${MAX_LIVE_SPEED_BUCKETS}s`)
  })

  it('caps delta coalescing timestamp span in SessionEventBatcher to preserve background streaming timing', () => {
    const flushed: Array<Array<{ timestamp: number; text: string }>> = []
    const batcher = new SessionEventBatcher({
      isSessionVisible: () => false,
      backgroundFlushMs: 250,
      onFlush: (envs) => {
        flushed.push(
          envs.map((e) => ({
            timestamp: e.timestamp,
            text: e.event.type === 'text.delta' ? e.event.text : ''
          }))
        )
      }
    })
    const base = 1_700_000_000_000
    batcher.enqueue({ sessionId: 's1', seq: 1, timestamp: base, event: { type: 'text.delta', text: 'a' } })
    batcher.enqueue({
      sessionId: 's1',
      seq: 2,
      timestamp: base + 30,
      event: { type: 'text.delta', text: 'b' }
    })
    batcher.enqueue({
      sessionId: 's1',
      seq: 3,
      timestamp: base + MAX_DELTA_COALESCE_SPAN_MS + 60,
      event: { type: 'text.delta', text: 'c' }
    })
    batcher.flushAll()
    expect(flushed).toHaveLength(1)
    expect(flushed[0]).toEqual([
      { timestamp: base + 30, text: 'ab' },
      { timestamp: base + MAX_DELTA_COALESCE_SPAN_MS + 60, text: 'c' }
    ])
    batcher.dispose()
  })
})

describe('chatStoreFactory token speed tracking & UI wiring', () => {
  it('tracks live speed through deltas and records finalized turn speed without leaking previous turn usage', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T10:00:00.000Z'))
      const store = createChatStore(makeChatDeps())

      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 1,
        timestamp: Date.now(),
        event: { type: 'turn.started', turnId: 't1' }
      })
      expect(store.getState().liveSpeedBySession.s1?.firstTokenAt).toBeNull()

      vi.advanceTimersByTime(600)
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 2,
        timestamp: Date.now(),
        event: { type: 'text.delta', text: 'hello world '.repeat(20) }
      })

      vi.advanceTimersByTime(1000)
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 3,
        timestamp: Date.now(),
        event: { type: 'text.delta', text: 'more tokens '.repeat(20) }
      })
      expect(store.getState().liveSpeedBySession.s1?.activeOutputMs).toBe(1000)

      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 4,
        timestamp: Date.now(),
        event: {
          type: 'turn.completed',
          turnId: 't1',
          stopReason: 'end_turn',
          usage: {
            engine: 'agy',
            inputTokens: 100,
            outputTokens: 150,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 250
          }
        }
      })

      expect(store.getState().liveSpeedBySession.s1).toBeUndefined()
      const firstTurnSpeed = store.getState().lastTurnSpeedBySession.s1
      expect(firstTurnSpeed?.outputTokens).toBe(150)
      expect(firstTurnSpeed?.estimated).toBe(false)
      // 150 reported tokens over 1.6s total turn (extrapolated active clamped to modelElapsedMs 1.6s) -> 93.75 tok/s
      expect(firstTurnSpeed?.tokensPerSec).toBeCloseTo(150 / 1.6, 1)

      // Turn 2 completes without provider usage -> must NOT reuse turn 1's 150 tokens
      vi.advanceTimersByTime(2000)
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 5,
        timestamp: Date.now(),
        event: { type: 'turn.started', turnId: 't2' }
      })
      vi.advanceTimersByTime(500)
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 6,
        timestamp: Date.now(),
        event: { type: 'text.delta', text: 'a'.repeat(40) } // 10 est tokens
      })
      vi.advanceTimersByTime(1000)
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 7,
        timestamp: Date.now(),
        event: { type: 'text.delta', text: 'b'.repeat(40) } // +10 est tokens
      })
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 8,
        timestamp: Date.now(),
        event: { type: 'turn.completed', turnId: 't2', stopReason: 'end_turn' }
      })

      const secondTurnSpeed = store.getState().lastTurnSpeedBySession.s1
      expect(secondTurnSpeed?.estimated).toBe(true)
      expect(secondTurnSpeed?.outputTokens).toBe(20)
      // 20 est tokens over 1.5s model elapsed (extrapolated active 2s clamped to 1.5s) -> 13.33 tok/s
      expect(secondTurnSpeed?.tokensPerSec).toBeCloseTo(20 / 1.5, 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses envelope.timestamp instead of renderer wall clock and excludes tool/approval wait intervals', () => {
    vi.useFakeTimers()
    try {
      // Simulate renderer clock frozen while batched IPC envelopes carry true main-process timestamps
      const baseTs = new Date('2026-12-08T10:00:00.000Z').getTime()
      vi.setSystemTime(baseTs + 10_000)
      const store = createChatStore(makeChatDeps())

      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 1,
        timestamp: baseTs,
        event: { type: 'turn.started', turnId: 't1' }
      })
      // 5 streaming deltas spaced 250ms apart (20 est tokens each -> 80 tok/s)
      for (let i = 0; i < 5; i++) {
        store.getState().handleEnvelope({
          sessionId: 's1',
          seq: 2 + i,
          timestamp: baseTs + 500 + i * 250,
          event: { type: 'text.delta', text: 'x'.repeat(80) }
        })
      }
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 7,
        timestamp: baseTs + 1600,
        event: {
          type: 'tool.call',
          callId: 'c1',
          name: 'run_command',
          argsPreview: 'npm test',
          status: 'running'
        }
      })
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 8,
        timestamp: baseTs + 2600,
        event: {
          type: 'approval.request',
          requestId: 'r1',
          kind: 'command',
          summary: 'Allow test run',
          rawPayload: {}
        }
      })
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 9,
        timestamp: baseTs + 5600,
        event: {
          type: 'approval.resolved',
          requestId: 'r1',
          decision: 'allow',
          resolvedBy: 'local',
          resolvedAt: baseTs + 5600
        }
      })
      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 10,
        timestamp: baseTs + 6600,
        event: {
          type: 'tool.call',
          callId: 'c1',
          name: 'run_command',
          argsPreview: 'npm test',
          status: 'done'
        }
      })

      const live = store.getState().liveSpeedBySession.s1
      expect(live?.activeOutputMs).toBe(1000)
      expect(live?.measuredTokens).toBeCloseTo(80, 4)
      expect(live?.blockedWaitMs).toBe(5000)

      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 11,
        timestamp: baseTs + 7000,
        event: {
          type: 'turn.completed',
          turnId: 't1',
          stopReason: 'end_turn',
          usage: {
            engine: 'agy',
            inputTokens: 100,
            outputTokens: 100,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 200
          }
        }
      })
      const completed = store.getState().lastTurnSpeedBySession.s1
      expect(completed?.blockedWaitMs).toBe(5000)
      expect(completed?.modelElapsedMs).toBe(2000)
      expect(completed?.tokensPerSec).toBeCloseTo(80, 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tracks hostClockOffsetMs for skewed remote clocks and preserves live speed during active applySnapshotSync', () => {
    vi.useFakeTimers()
    try {
      const hostTs = new Date('2026-12-08T10:00:00.000Z').getTime()
      // Simulate remote client clock running 5 seconds ahead of host
      vi.setSystemTime(hostTs + 5000)
      const store = createChatStore(makeChatDeps())

      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 1,
        timestamp: hostTs,
        event: { type: 'turn.started', turnId: 't1' }
      })
      expect(store.getState().hostClockOffsetMs).toBe(-5000)

      store.getState().handleEnvelope({
        sessionId: 's1',
        seq: 2,
        timestamp: hostTs + 400,
        event: { type: 'text.delta', text: 'hello world '.repeat(20) }
      })
      const beforeSync = store.getState().liveSpeedBySession.s1
      expect(beforeSync).toBeDefined()

      store.getState().applySnapshotSync({
        sessionId: 's1',
        latestSeq: 2,
        messages: [],
        runtime: {
          sessionId: 's1',
          models: [],
          pendingApprovals: [],
          hasActiveTurn: true,
          activeTurnStartedAt: hostTs
        },
        workspace: {
          projects: [],
          projectGroups: [],
          sessionGroups: [],
          sessions: [
            {
              id: 's1',
              projectId: 'p1',
              title: 'test',
              engine: 'agy',
              mode: 'auto',
              model: null,
              status: 'running',
              pinned: false,
              archived: false,
              unread: false,
              createdAt: hostTs,
              lastActiveAt: hostTs
            }
          ]
        } as never
      })
      expect(store.getState().liveSpeedBySession.s1).toBe(beforeSync)
      expect(store.getState().turnStartedAtBySession.s1).toBe(hostTs)
    } finally {
      vi.useRealTimers()
    }
  })

  it('switches composer cap to token speed when session has conversation while preserving context cap for new sessions', () => {
    const composerSrc = readPromptComposerSource()
    const chatPaneSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    const stylesSrc = readRendererStyles()

    const chartSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/TokenSpeedChart.tsx'),
      'utf8'
    )

    expect(composerSrc).toContain('ComposerTokenSpeedCap')
    expect(composerSrc).toContain('composer-telemetry-pill')
    expect(composerSrc).toContain('composer-telemetry-right')
    expect(composerSrc).toContain('composer-telemetry-metrics')
    expect(composerSrc).toContain('composer-speed-ring')
    expect(composerSrc).toContain('composer-telemetry-quota')
    expect(composerSrc).toContain('SpeedMiniSparkBars')
    expect(composerSrc).toContain('ComposerSpeedPopover')
    expect(composerSrc).toContain('const showTokenSpeedCap = Boolean(hasConversation)')
    expect(composerSrc).toContain('const showContextCap = !showTokenSpeedCap')
    expect(composerSrc).toContain('data-cap-mode={showTokenSpeedCap ? \'speed\' : \'context\'}')
    expect(chatPaneSrc).toContain('hasConversation={hasConversation}')
    expect(chatPaneSrc).toContain('tokenSpeedSource={composerTokenSpeedSource}')
    expect(chatPaneSrc).toContain('rateLimit={activeRateLimit}')
    expect(chartSrc).toContain('composer-speed-sparkbars')
    expect(chartSrc).toContain('composer-speed-sparkrail')
    expect(chartSrc).toContain('composer-speed-popover')
    expect(chartSrc).toContain('s.liveSpeedBySession[sessionId]')
    expect(composerSrc).toContain('live: resolvedLiveSpeed')
    expect(composerSrc).toContain('sessionId={session.id}')
    expect(stylesSrc).toContain('.composer-telemetry-pill')
    expect(stylesSrc).toContain('.composer-telemetry-right')
    expect(stylesSrc).toContain('.composer-telemetry-metrics')
    expect(stylesSrc).toContain('.composer-speed-ring')
    expect(stylesSrc).toContain('.composer-speed-sparkbars')
    expect(stylesSrc).toContain('.composer-speed-popover')
  })
})
