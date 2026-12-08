import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { createChatStore, type ChatStoreDeps } from '@renderer/utils/chatStoreFactory'
import {
  ACTIVE_STREAM_GAP_MAX_MS,
  appendStreamTokenDelta,
  applyReportedUsageToLiveSpeed,
  buildSpeedChartSeries,
  computeComposerTokenSpeed,
  createLiveTokenSpeedSample,
  deriveHistoricalTurnSpeed,
  estimateStreamedTokenCount,
  finalizeTurnSpeedRecord,
  formatCompactQuotaWindowLabel,
  formatSpeedDuration,
  formatTokenSpeed,
  formatTokenSpeedNumber,
  MAX_LIVE_SPEED_BUCKETS
} from '@renderer/utils/tokenSpeedHelpers'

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
    expect(exact!.activeOutputMs).toBe(1000)
    expect(exact!.tokensPerSec).toBeCloseTo(120, 2)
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
    live = appendStreamTokenDelta(live, 'x'.repeat(160), 2000, 1000) // 40 tok
    live = appendStreamTokenDelta(live, 'y'.repeat(160), 3000, 1000) // +40 tok (80 tok over 1s)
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
    expect(streamingSnap.tokensPerSec).toBeCloseTo(80, 1)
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
    expect(toolPausedSnap.tokensPerSec).toBeCloseTo(80, 1)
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
    expect(sample.speedBuckets[0]).toEqual({ bucketStart: 1000, tokens: 25 })
    expect(sample.speedBuckets[1]).toEqual({ bucketStart: 2000, tokens: 40 })
    expect(sample.speedBuckets[2]).toEqual({ bucketStart: 4000, tokens: 20 })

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
      expect(firstTurnSpeed?.tokensPerSec).toBeCloseTo(150, 1)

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
      expect(secondTurnSpeed?.tokensPerSec).toBeCloseTo(20, 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('switches composer cap to token speed when session has conversation while preserving context cap for new sessions', () => {
    const composerSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/PromptComposer.tsx'),
      'utf8'
    )
    const chatPaneSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    const stylesSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/styles.css'),
      'utf8'
    )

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
    expect(composerSrc).toContain('const showContextCap = !showTokenSpeedCap && Boolean(hostContext || project)')
    expect(composerSrc).toContain('data-cap-mode={showTokenSpeedCap ? \'speed\' : \'context\'}')
    expect(chatPaneSrc).toContain('hasConversation={hasConversation}')
    expect(chatPaneSrc).toContain('tokenSpeedSource={composerTokenSpeedSource}')
    expect(chatPaneSrc).toContain('rateLimit={activeRateLimit}')
    expect(chartSrc).toContain('composer-speed-sparkbars')
    expect(chartSrc).toContain('composer-speed-sparkrail')
    expect(chartSrc).toContain('composer-speed-popover')
    expect(stylesSrc).toContain('.composer-telemetry-pill')
    expect(stylesSrc).toContain('.composer-telemetry-right')
    expect(stylesSrc).toContain('.composer-telemetry-metrics')
    expect(stylesSrc).toContain('.composer-speed-ring')
    expect(stylesSrc).toContain('.composer-speed-sparkbars')
    expect(stylesSrc).toContain('.composer-speed-popover')
  })
})
