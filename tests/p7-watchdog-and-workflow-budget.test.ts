import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  AgentStartSessionParams,
  IAgentAdapter
} from '@core/adapters/types'
import {
  DEFAULT_SETTINGS,
  DEFAULT_WATCHDOG_SETTINGS,
  SettingsStore,
  WATCHDOG_MAX_THRESHOLD_SECONDS,
  WATCHDOG_MIN_THRESHOLD_SECONDS
} from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  formatWatchdogActivityLabel,
  TurnWatchdog,
  type TurnStallPayload
} from '@core/services/TurnWatchdog'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import {
  buildSettingsDraftFromSettings,
  getDirtySettingsAreas,
  isSettingsDraftDirty,
  validateWatchdogStallSeconds
} from '@renderer/utils/settingsHelpers'
import type { EngineId, EventEnvelope, UnifiedEvent, UnifiedUsage } from '@shared/events'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  while (activeCores.length > 0) {
    await activeCores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeUsage(engine: EngineId, input: number, output: number): UnifiedUsage {
  return {
    engine,
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: input + output,
    contextUsed: input + output,
    contextWindow: 200_000
  }
}

function createScriptedAdapter(
  engine: EngineId,
  handler: (params: AgentPromptParams, callbacks: AgentAdapterCallbacks) => Promise<void>
): { adapter: IAgentAdapter; aborted: string[]; closed: string[] } {
  const aborted: string[] = []
  const closed: string[] = []
  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params: AgentStartSessionParams) {
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      await handler(params, callbacks)
    },
    async setMode() {},
    async respondApproval() {},
    async abortTurn(sessionId) {
      aborted.push(sessionId)
    },
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession(sessionId) {
      closed.push(sessionId)
    },
    async disposeAll() {}
  }
  return { adapter, aborted, closed }
}

describe('P7.3 SettingsStore & settingsHelpers watchdog configuration', () => {
  it('merges legacy settings without watchdog and clamps stallThresholdSeconds to 30-600s', () => {
    const dataRoot = makeTempDir('patchbay-p73-settings-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    fs.writeFileSync(
      paths.settingsPath,
      JSON.stringify({ defaultEngine: 'codex', defaultMode: 'read-only' }),
      'utf8'
    )

    const store = new SettingsStore(paths)
    const hydrated = store.get()
    expect(hydrated.watchdog).toEqual(DEFAULT_WATCHDOG_SETTINGS)

    const tooLow = store.update({ watchdog: { enabled: true, stallThresholdSeconds: 5 } })
    expect(tooLow.watchdog).toEqual({
      enabled: true,
      stallThresholdSeconds: WATCHDOG_MIN_THRESHOLD_SECONDS
    })

    const tooHigh = store.update({ watchdog: { enabled: false, stallThresholdSeconds: 9999 } })
    expect(tooHigh.watchdog).toEqual({
      enabled: false,
      stallThresholdSeconds: WATCHDOG_MAX_THRESHOLD_SECONDS
    })

    const valid = store.update({ watchdog: { enabled: true, stallThresholdSeconds: 120.4 } })
    expect(valid.watchdog).toEqual({ enabled: true, stallThresholdSeconds: 120 })
  })

  it('tracks watchdog fields in settingsHelpers dirty check and validates 30-600 integer range', () => {
    const base = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    expect(base.watchdogEnabled).toBe(true)
    expect(base.watchdogStallSeconds).toBe('90')
    expect(isSettingsDraftDirty(base, { ...base })).toBe(false)

    const changed = { ...base, watchdogStallSeconds: '120' }
    expect(isSettingsDraftDirty(base, changed)).toBe(true)
    expect(getDirtySettingsAreas(base, changed)).toEqual({
      defaultsChanged: true,
      svnChanged: false,
      ideChanged: false,
      contextChanged: false
    })

    expect(validateWatchdogStallSeconds('29').valid).toBe(false)
    expect(validateWatchdogStallSeconds('30')).toEqual({ valid: true, value: 30, error: null })
    expect(validateWatchdogStallSeconds('600')).toEqual({ valid: true, value: 600, error: null })
    expect(validateWatchdogStallSeconds('601').valid).toBe(false)
    expect(validateWatchdogStallSeconds('').valid).toBe(false)
    expect(validateWatchdogStallSeconds('45.5').valid).toBe(false)
  })
})

describe('P7.3 TurnWatchdog streaming heartbeat, approval pause & recovery', () => {
  it('refreshes heartbeat on streaming events, fires stall once per silent window, recovers on activity & resetTimer, and pauses during approval', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)

    let config = { enabled: true, stallThresholdSeconds: 30 }
    const stalls: TurnStallPayload[] = []
    const watchdog = new TurnWatchdog({
      getConfig: () => config,
      onStall: (payload) => stalls.push(payload),
      checkIntervalMs: 1000
    })

    watchdog.startTurn('s1', '正在启动回合')
    expect(watchdog.getTrackedCount()).toBe(1)

    // Periodic activity keeps resetting heartbeat before 30s threshold
    vi.advanceTimersByTime(20_000)
    expect(stalls).toHaveLength(0)
    watchdog.recordActivity('s1', formatWatchdogActivityLabel({ type: 'thinking.delta', text: 'hmm' })!)
    vi.advanceTimersByTime(25_000)
    expect(stalls).toHaveLength(0)

    // Tool call refreshes heartbeat again
    watchdog.recordActivity(
      's1',
      formatWatchdogActivityLabel({
        type: 'tool.call',
        callId: 'c1',
        name: 'run_command',
        argsPreview: 'npm test',
        status: 'running'
      })!
    )
    vi.advanceTimersByTime(29_000)
    expect(stalls).toHaveLength(0)

    // Cross 30s silence -> emits exactly ONCE
    vi.advanceTimersByTime(1000)
    expect(stalls).toHaveLength(1)
    expect(stalls[0]).toMatchObject({
      sessionId: 's1',
      lastActivityLabel: '执行工具 run_command',
      silentMs: 30_000
    })
    expect(watchdog.getState('s1')?.stalledSince).toBe(stalls[0].stalledSince)

    // Staying silent longer must NOT fire duplicate stall alerts
    vi.advanceTimersByTime(60_000)
    expect(stalls).toHaveLength(1)

    // User clicks "继续等待（重置计时）" -> clears stalledSince and re-arms
    expect(watchdog.resetTimer('s1')).toBe(true)
    expect(watchdog.getState('s1')?.stalledSince).toBeNull()
    vi.advanceTimersByTime(29_000)
    expect(stalls).toHaveLength(1)
    vi.advanceTimersByTime(1000)
    expect(stalls).toHaveLength(2)

    // Subsequent streaming activity recovers stall cleanly
    expect(watchdog.recordActivity('s1', '正在生成回复')).toBe(true)
    expect(watchdog.getState('s1')?.stalledSince).toBeNull()

    // Approval pause prevents false-positive stall indefinitely
    watchdog.pauseForApproval('s1')
    vi.advanceTimersByTime(600_000)
    expect(stalls).toHaveLength(2)
    expect(watchdog.getState('s1')?.pausedForApproval).toBe(true)

    // Resuming from approval restarts fresh 30s window
    watchdog.resumeFromApproval('s1')
    vi.advanceTimersByTime(29_000)
    expect(stalls).toHaveLength(2)
    vi.advanceTimersByTime(1000)
    expect(stalls).toHaveLength(3)

    // Disabling watchdog suppresses further alerts
    config = { enabled: false, stallThresholdSeconds: 30 }
    watchdog.syncConfig()
    expect(watchdog.getState('s1')?.stalledSince).toBeNull()
    vi.advanceTimersByTime(120_000)
    expect(stalls).toHaveLength(3)

    watchdog.endTurn('s1')
    expect(watchdog.getTrackedCount()).toBe(0)
    watchdog.dispose()
  })

  it('integrates with PatchbayCore & chatStoreFactory, including abort + resume on a hung turn', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000)

    const dataRoot = makeTempDir('patchbay-p73-core-data-')
    const projectDir = makeTempDir('patchbay-p73-core-repo-')

    let releaseHungSend!: () => void
    let markThinkingEmitted!: () => void
    const thinkingEmitted = new Promise<void>((resolve) => {
      markThinkingEmitted = resolve
    })
    let captureCallbacks!: AgentAdapterCallbacks
    const hungAdapter = createScriptedAdapter('agy', async (params, callbacks) => {
      captureCallbacks = callbacks
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-hung' })
      callbacks.onEvent(params.sessionId, { type: 'thinking.delta', text: 'deep thinking...' })
      markThinkingEmitted()
      await new Promise<void>((resolve) => {
        releaseHungSend = resolve
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: hungAdapter.adapter, codex: codexMock.adapter }
    })
    activeCores.push(core)
    core.updateSettings({ watchdog: { enabled: true, stallThresholdSeconds: 30 } })

    const project = core.createProject({ name: 'WatchdogProj', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, title: '卡死测试', engine: 'agy' })

    const envelopes: EventEnvelope[] = []
    const chatStore = createChatStore({
      transport: {
        getSessionMessages: async (sid) => core.getSessionMessages(sid),
        getSessionRuntime: async (sid) => core.getSessionRuntime(sid),
        getSessionUsageSummary: async (sid) => core.getSessionUsageSummary(sid),
        sendPrompt: async (input) => core.startPromptAsync(input),
        setSessionMode: async (sid, mode) => core.setSessionMode(sid, mode),
        respondApproval: async (input) => core.respondApproval(input),
        abortTurn: async (sid) => core.abortTurn(sid),
        resetTurnWatchdog: async (sid) => core.resetTurnWatchdog(sid),
        resumeSession: async (sid) => core.resumeSession(sid),
        triggerCompact: async (sid, reason) => core.triggerCompact(sid, reason)
      },
      refreshWorkspace: async () => {}
    })

    core.subscribeSessionEvents((env) => {
      envelopes.push(env)
      chatStore.getState().handleEnvelope(env)
    })

    await core.startPromptAsync({ sessionId: session.id, text: 'hello' })
    await thinkingEmitted

    // Advance 30s -> PatchbayCore emits turn.stalled and updates getSessionRuntime()
    vi.advanceTimersByTime(30_000)
    const stallEvents = envelopes.filter((e) => e.event.type === 'turn.stalled')
    expect(stallEvents).toHaveLength(1)
    expect(core.getSessionRuntime(session.id).stalledSince).not.toBeNull()
    expect(core.getSessionRuntime(session.id).lastActivityLabel).toBe('正在思考')
    expect(chatStore.getState().stalledBySession[session.id]?.lastActivityLabel).toBe('正在思考')

    // User clicks "继续等待" via chatStore.dismissStall -> clears both UI and backend watchdog
    await chatStore.getState().dismissStall(session.id)
    expect(chatStore.getState().stalledBySession[session.id]).toBeNull()
    expect(core.getSessionRuntime(session.id).stalledSince).toBeNull()

    // Approval request pauses watchdog so waiting for human approval never false-positives
    captureCallbacks.onEvent(session.id, {
      type: 'approval.request',
      requestId: 'apr-1',
      kind: 'file',
      summary: '写入 src/demo.ts',
      rawPayload: {}
    })
    vi.advanceTimersByTime(120_000)
    expect(envelopes.filter((e) => e.event.type === 'turn.stalled')).toHaveLength(1)

    // Resolving approval resumes watchdog; after 30s of silence -> triggers stall again
    await chatStore.getState().respondApproval(session.id, 'apr-1', 'allow')
    vi.advanceTimersByTime(30_000)
    expect(envelopes.filter((e) => e.event.type === 'turn.stalled')).toHaveLength(2)
    expect(chatStore.getState().stalledBySession[session.id]).not.toBeNull()

    // User clicks "中止并一键 Resume" EVEN THOUGH adapter.sendPrompt is still hanging!
    await chatStore.getState().abortTurn(session.id)
    expect(chatStore.getState().stalledBySession[session.id]).toBeNull()
    const resumed = await chatStore.getState().resumeSession(session.id)
    expect(resumed).toBe(true)
    expect(hungAdapter.aborted).toContain(session.id)
    expect(hungAdapter.closed).toContain(session.id)

    releaseHungSend()
  })
})

describe('P7.3 UI & CSS wiring invariants', () => {
  const rendererRoot = path.resolve(__dirname, '../src/renderer')
  const chatPaneSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
  const settingsSrc = fs.readFileSync(path.join(rendererRoot, 'components/SettingsModal.tsx'), 'utf8')
  const stylesSrc = fs.readFileSync(path.join(rendererRoot, 'styles.css'), 'utf8')

  it('wires non-blocking watchdog alert in ChatPane without setInterval in body and watchdog settings', () => {
    const chatBody = chatPaneSrc.slice(chatPaneSrc.indexOf('export const ChatPane:'))
    expect(chatBody).not.toContain('setInterval')
    expect(chatBody).toContain('chat-watchdog-banner')
    expect(chatBody).toContain('继续等待')
    expect(chatBody).toContain('强制中止')
    expect(chatBody).toContain('中止并一键 Resume')
    expect(chatBody).toContain('handleAbortAndResumeFromWatchdog')

    expect(settingsSrc).toContain('Thinking 假死看门狗')
    expect(settingsSrc).toContain('watchdogStallSeconds')
    expect(settingsSrc).toContain('validateWatchdogStallSeconds')

    expect(stylesSrc).toContain('.chat-watchdog-banner {')
  })
})
