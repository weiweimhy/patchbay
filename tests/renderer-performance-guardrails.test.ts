import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import type { IPatchbayTransport } from '@shared/transport'
import type { SettingsStore } from '../src/core/config/SettingsStore'
import { PatchbayDatabase } from '../src/core/db/Database'
import { applyHunkToBaseline, computeDiffHunks, revertHunkOnDisk } from '../src/core/diff/hunkPatch'
import { ExternalIdeService } from '../src/core/ide/ExternalIdeService'
import { createPatchbayPaths } from '../src/core/paths'
import { createChatStore } from '../src/renderer/utils/chatStoreFactory'
import { SessionEventBatcher } from '../src/renderer/utils/sessionEventBatcher'
import { startRendererPerformanceGuards } from '../src/renderer/utils/rendererDiagnostics'
import { readRendererStyles } from './helpers/readRendererStyles'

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
    const css = readRendererStyles()
    const spinnerBlockMatch = css.match(/\.status-running-spinner\s*\{[^}]*\}/)
    expect(spinnerBlockMatch).not.toBeNull()
    expect(spinnerBlockMatch?.[0]).not.toMatch(/drop-shadow/)
    expect(css).toContain('body.app-window-hidden *')
    expect(css).toContain('animation-play-state: paused !important;')
  })

  it('forbids selector-less workspace/workbench/layout store subscriptions in shell, workbench & modals', () => {
    const guardedStoreFiles = [
      'src/renderer/App.tsx',
      'src/renderer/components/TitleBar.tsx',
      'src/renderer/components/StatusBar.tsx',
      'src/renderer/components/RightWorkbench.tsx',
      'src/renderer/components/TerminalPanel.tsx',
      'src/renderer/components/VcsPanel.tsx',
      'src/renderer/components/SettingsModal.tsx',
      'src/renderer/components/OnboardingWizardModal.tsx',
      'src/renderer/components/UsageReportModal.tsx',
      'src/renderer/components/CliHistoryImportModal.tsx'
    ]
    for (const relPath of guardedStoreFiles) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      expect(source, `${relPath} must not call useWorkspaceStore() without a selector`).not.toMatch(
        /\buseWorkspaceStore\(\s*\)/
      )
      expect(source, `${relPath} must not call useWorkbenchStore() without a selector`).not.toMatch(
        /\buseWorkbenchStore\(\s*\)/
      )
      expect(source, `${relPath} must not call useLayoutStore() without a selector`).not.toMatch(
        /\buseLayoutStore\(\s*\)/
      )
    }
  })

  it('keeps global modals gated behind an open check before mounting heavy content', () => {
    const modalGuards: Array<[string, RegExp]> = [
      ['src/renderer/components/SettingsModal.tsx', /if\s*\(!settingsOpen\)\s*return null/],
      ['src/renderer/components/OnboardingWizardModal.tsx', /if\s*\(!onboardingOpen\)\s*return null/],
      ['src/renderer/components/UsageReportModal.tsx', /if\s*\(!usageReportOpen\)\s*return null/],
      ['src/renderer/components/CliHistoryImportModal.tsx', /if\s*\(!cliHistoryImportOpen\)\s*return null/]
    ]
    for (const [relPath, pattern] of modalGuards) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      expect(source, `${relPath} must early-return null when closed`).toMatch(pattern)
    }
  })

  it('keeps liveSpeedBySession out of ChatPane root and throttles SideChatDrawer streaming', () => {
    const chatPane = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    expect(chatPane).not.toMatch(/s\.liveSpeedBySession\b/)

    const sideChat = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/SideChatDrawer.tsx'),
      'utf8'
    )
    expect(sideChat).toContain('useThrottledSideStreamingText')
    expect(sideChat).toContain('const SideChatMessageRow')

    const mobileChat = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/mobile/MobileChatTab.tsx'),
      'utf8'
    )
    expect(mobileChat).toContain('useThrottledStreamingText')
    expect(mobileChat).toContain('expandedCodeBlocksByMsg')
  })
})

describe('Core runtime performance optimizations', () => {
  it('configures SQLite WAL + synchronous=NORMAL + temp_store=MEMORY + busy_timeout', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-db-perf-'))
    const paths = createPatchbayPaths(tmpDir)
    const dbWrap = new PatchbayDatabase(paths, false)
    try {
      expect(String(dbWrap.db.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal')
      // synchronous=NORMAL is 1 in SQLite
      expect(dbWrap.db.pragma('synchronous', { simple: true })).toBe(1)
      // temp_store=MEMORY is 2 in SQLite
      expect(dbWrap.db.pragma('temp_store', { simple: true })).toBe(2)
      expect(dbWrap.db.pragma('busy_timeout', { simple: true })).toBe(5000)
    } finally {
      dbWrap.db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('reuses precomputed hunks in applyHunkToBaseline and revertHunkOnDisk identically', () => {
    const baseline = 'line1\nline2\nline3\nline4\nline5\n'
    const disk = 'line1\nline2-mod\nline3\nline4-mod\nline5\n'
    const hunks = computeDiffHunks(baseline, disk)
    expect(hunks).toHaveLength(2)

    expect(applyHunkToBaseline(baseline, disk, 0, hunks)).toBe(
      applyHunkToBaseline(baseline, disk, 0)
    )
    expect(revertHunkOnDisk(baseline, disk, 1, hunks)).toBe(
      revertHunkOnDisk(baseline, disk, 1)
    )
  })

  it('caches ExternalIdeService.listPresets within TTL and supports forceRefresh', async () => {
    const whereLookup = vi.fn(() => [])
    const service = new ExternalIdeService({} as unknown as SettingsStore, {
      platform: 'win32',
      env: {},
      existsSync: () => false,
      statSync: () => ({ isFile: () => false, isDirectory: () => false }),
      readdirSync: () => [],
      whereLookup
    })

    await service.listPresets()
    const firstCallCount = whereLookup.mock.calls.length
    expect(firstCallCount).toBeGreaterThan(0)

    await service.listPresets()
    expect(whereLookup.mock.calls.length).toBe(firstCallCount)

    await service.listPresets(true)
    expect(whereLookup.mock.calls.length).toBe(firstCallCount * 2)
  })
})

describe('chatStore incremental pendingQuestionBySession index', () => {
  it('keeps pendingQuestionBySession reference identical during high-frequency streaming deltas and tool calls', async () => {
    const store = createChatStore({
      transport: createMockTransport() as unknown as IPatchbayTransport,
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

    const globalDocHost = globalThis as { document?: unknown }
    const prevDocument = globalDocHost.document
    globalDocHost.document = {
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
      globalDocHost.document = prevDocument
    }
  })
})
