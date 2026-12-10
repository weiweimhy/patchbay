import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import { createChatStore } from '../src/renderer/utils/chatStoreFactory'
import { SessionEventBatcher } from '../src/renderer/utils/sessionEventBatcher'
import { startRendererPerformanceGuards } from '../src/renderer/utils/rendererDiagnostics'

const REPO_ROOT = path.resolve(__dirname, '..')

function makeEnv(sessionId: string, seq: number, event: EventEnvelope['event']): EventEnvelope {
  return {
    sessionId,
    seq,
    timestamp: 1_700_000_000_000 + seq * 10,
    event
  }
}

function createMockTransport() {
  return {
    getSessionMessages: vi.fn(async () => []),
    getSessionRuntime: vi.fn(async () => ({
      models: [],
      pendingApprovals: [],
      rateLimit: undefined
    })),
    getSessionUsageSummary: vi.fn(async () => undefined),
    sendPrompt: vi.fn(async () => ({ ok: true })),
    setSessionMode: vi.fn(async () => undefined),
    respondApproval: vi.fn(async () => undefined),
    respondUserInput: vi.fn(async () => undefined),
    abortTurn: vi.fn(async () => undefined),
    resumeSession: vi.fn(async () => ({
      models: [],
      pendingApprovals: [],
      rateLimit: undefined
    })),
    triggerCompact: vi.fn(async () => ({ ok: true }))
  }
}

describe('Renderer performance architecture guardrails', () => {
  it('forbids selector-less useChatStore() in high-frequency chat & sidebar views', () => {
    const guardedFiles = [
      'src/renderer/components/ChatPane.tsx',
      'src/renderer/components/LeftSidebar.tsx',
      'src/renderer/components/SideChatDrawer.tsx',
      'src/renderer/mobile/MobileChatTab.tsx'
    ]
    for (const relPath of guardedFiles) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      expect(source, `${relPath} must not call useChatStore() without a selector`).not.toMatch(
        /\buseChatStore\(\s*\)/
      )
    }
  })

  it('prevents LeftSidebar from subscribing to full streamingBySession or messagesBySession records', () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/LeftSidebar.tsx'),
      'utf8'
    )
    expect(source).not.toMatch(/useChatStore\(\s*\([^)]*\)\s*=>\s*[^)]*\.streamingBySession\b/)
    expect(source).not.toMatch(/useChatStore\(\s*\([^)]*\)\s*=>\s*[^)]*\.messagesBySession\b/)
    expect(source).toMatch(/useChatStore\(\s*\([^)]*\)\s*=>\s*[^)]*\.pendingQuestionBySession\b/)
  })

  it('keeps GPU-expensive drop-shadow off spinning status icons and pauses animations when hidden', () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/styles.css'), 'utf8')
    const spinnerBlockMatch = css.match(/\.status-running-spinner\s*\{[^}]*\}/)
    expect(spinnerBlockMatch).not.toBeNull()
    expect(spinnerBlockMatch?.[0]).not.toMatch(/drop-shadow/)
    expect(css).toContain('body.app-window-hidden *')
    expect(css).toContain('animation-play-state: paused !important;')
  })
})

describe('chatStore incremental pendingQuestionBySession index', () => {
  it('keeps pendingQuestionBySession reference identical during high-frequency streaming deltas and tool calls', async () => {
    const store = createChatStore({
      transport: createMockTransport() as any,
      refreshWorkspace: async () => undefined
    })

    const initialRef = store.getState().pendingQuestionBySession

    store.getState().handleEnvelopes([
      makeEnv('s1', 1, { type: 'turn.started', turnId: 't1' }),
      makeEnv('s1', 2, { type: 'text.delta', text: 'hello' }),
      makeEnv('s1', 3, { type: 'thinking.delta', text: 'thinking' }),
      makeEnv('s1', 4, {
        type: 'tool.call',
        callId: 'c1',
        name: 'run_command',
        argsPreview: 'ls',
        status: 'running'
      }),
      makeEnv('s1', 5, {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 10,
          outputTokens: 20,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 30
        }
      })
    ])

    // Zero reference churn when pending question state did not change
    expect(store.getState().pendingQuestionBySession).toBe(initialRef)

    // Flips to true when questions.updated carries active questions
    store.getState().handleEnvelopes([
      makeEnv('s1', 6, {
        type: 'questions.updated',
        requestId: 'req-1',
        questions: [{ question: 'Proceed?', options: ['Yes', 'No'] }]
      })
    ])
    const withQuestionRef = store.getState().pendingQuestionBySession
    expect(withQuestionRef).not.toBe(initialRef)
    expect(withQuestionRef['s1']).toBe(true)

    // Subsequent text deltas while question is active still preserve reference stability
    store.getState().handleEnvelopes([makeEnv('s1', 7, { type: 'text.delta', text: ' still here' })])
    expect(store.getState().pendingQuestionBySession).toBe(withQuestionRef)

    // Answering clears the pending question entry
    const answered = await store.getState().respondUserInput('s1', 'req-1', { '0': ['Yes'] })
    expect(answered).toBe(true)
    expect(store.getState().pendingQuestionBySession['s1']).toBeUndefined()
  })
})

describe('SessionEventBatcher progress coalescing (tool/usage/focus/steps)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces repeated usage, focus, steps, and running tool.call updates in background window', () => {
    vi.useFakeTimers()
    const batches: EventEnvelope[][] = []

    const batcher = new SessionEventBatcher({
      isSessionVisible: (sid) => sid === 's-front',
      activeFallbackMs: 16,
      backgroundFlushMs: 250,
      onFlush: (batch) => batches.push(batch)
    })

    batcher.enqueue(
      makeEnv('s-bg', 1, {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 1,
          outputTokens: 1,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 2
        }
      })
    )
    batcher.enqueue(
      makeEnv('s-bg', 2, {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 1,
          outputTokens: 50,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 51
        }
      })
    )
    batcher.enqueue(makeEnv('s-bg', 3, { type: 'focus.updated', focus: 'Reading A' }))
    batcher.enqueue(makeEnv('s-bg', 4, { type: 'focus.updated', focus: 'Reading B' }))
    batcher.enqueue(
      makeEnv('s-bg', 5, {
        type: 'tool.call',
        callId: 'call-1',
        name: 'run_command',
        argsPreview: 'npm test',
        status: 'running',
        outputPreview: 'line 1'
      })
    )
    batcher.enqueue(
      makeEnv('s-bg', 6, {
        type: 'tool.call',
        callId: 'call-1',
        name: 'run_command',
        argsPreview: 'npm test',
        status: 'done',
        outputPreview: 'all passed'
      })
    )

    // Still buffered in the 250ms background window
    vi.advanceTimersByTime(100)
    expect(batches).toHaveLength(0)

    vi.advanceTimersByTime(160)
    expect(batches).toHaveLength(1)
    // 6 raw events coalesced into 3 (last usage, last focus, final tool.call)
    expect(batches[0].map((e) => e.seq)).toEqual([2, 4, 6])
    expect(batches[0][0].event.type).toBe('usage.updated')
    expect(batches[0][1].event).toEqual({ type: 'focus.updated', focus: 'Reading B' })
    expect(batches[0][2].event).toMatchObject({
      type: 'tool.call',
      callId: 'call-1',
      status: 'done'
    })

    batcher.dispose()
  })
})

describe('startRendererPerformanceGuards', () => {
  it('toggles body.app-window-hidden on visibilitychange and cleans up on dispose', () => {
    const listeners = new Map<string, () => void>()
    const classSet = new Set<string>()
    let hidden = false

    const prevDocument = (globalThis as any).document
    ;(globalThis as any).document = {
      get hidden() {
        return hidden
      },
      body: {
        classList: {
          toggle: (cls: string, force?: boolean) => {
            if (force) classSet.add(cls)
            else classSet.delete(cls)
          },
          remove: (cls: string) => classSet.delete(cls)
        }
      },
      addEventListener: (ev: string, fn: () => void) => listeners.set(ev, fn),
      removeEventListener: (ev: string) => listeners.delete(ev)
    }

    try {
      const stop = startRendererPerformanceGuards()
      expect(classSet.has('app-window-hidden')).toBe(false)

      hidden = true
      listeners.get('visibilitychange')?.()
      expect(classSet.has('app-window-hidden')).toBe(true)

      hidden = false
      listeners.get('visibilitychange')?.()
      expect(classSet.has('app-window-hidden')).toBe(false)

      hidden = true
      listeners.get('visibilitychange')?.()
      stop()
      expect(classSet.has('app-window-hidden')).toBe(false)
      expect(listeners.size).toBe(0)
    } finally {
      ;(globalThis as any).document = prevDocument
    }
  })
})
