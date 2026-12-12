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
  WATCHDOG_ACTIVE_TOOL_MIN_THRESHOLD_SECONDS,
  type TurnStallPayload
} from '@core/services/TurnWatchdog'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import {
  extractInlineAssistantError,
  findLatestUserMessage,
  resolveTrailingRetryContext,
  resolveTrailingUnansweredUserMessage
} from '@renderer/utils/chatPaneHelpers'
import {
  buildSettingsDraftFromSettings,
  getDirtySettingsAreas,
  isSettingsDraftDirty,
  validateWatchdogStallSeconds
} from '@renderer/utils/settingsHelpers'
import type { EngineId, EventEnvelope } from '@shared/events'
import type { ChatMessage } from '@shared/types'
import { readRendererStyles } from './helpers/readRendererStyles'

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

  it('relaxes silence threshold during active running tools and prevents usage.updated from masking activity labels', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_500_000)

    const stalls: TurnStallPayload[] = []
    const watchdog = new TurnWatchdog({
      getConfig: () => ({ enabled: true, stallThresholdSeconds: 90 }),
      onStall: (payload) => stalls.push(payload),
      checkIntervalMs: 1000
    })

    watchdog.startTurn('s-tool', '正在启动回合')

    // Start a long-running background build command (reproduces real `npm run dist:win` + 7za silent window)
    watchdog.recordEvent('s-tool', {
      type: 'tool.call',
      callId: 'call-build',
      name: 'Build Windows NSIS and portable installers',
      argsPreview: 'npm run dist:win',
      status: 'running'
    })
    // Model emits progress text and usage telemetry, then waits silently for the background tool
    vi.advanceTimersByTime(10_000)
    watchdog.recordEvent('s-tool', {
      type: 'text.delta',
      text: '正在执行完整 Windows 安装包构建...'
    })
    watchdog.recordEvent('s-tool', {
      type: 'usage.updated',
      usage: {
        engine: 'agy',
        inputTokens: 2589,
        outputTokens: 69,
        cachedReadTokens: 19884,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 22542
      }
    })

    // Effective state must reflect the running tool, NOT "更新上下文用量"
    expect(watchdog.getState('s-tool')).toMatchObject({
      activeToolCount: 1,
      lastActivityLabel: '执行工具 Build Windows NSIS and portable installers',
      stalledSince: null
    })

    // 215s of silence (well past 90s default threshold) must NOT false-positive while tool is running
    vi.advanceTimersByTime(215_000)
    expect(stalls).toHaveLength(0)

    // Still under 300s active-tool threshold at 299s -> no stall yet
    vi.advanceTimersByTime(84_000)
    expect(stalls).toHaveLength(0)

    // Crossing active-tool threshold (300s) emits a single stall with activeToolCount & tool label
    vi.advanceTimersByTime(1_000)
    expect(stalls).toHaveLength(1)
    expect(stalls[0]).toMatchObject({
      sessionId: 's-tool',
      activeToolCount: 1,
      lastActivityLabel: '执行工具 Build Windows NSIS and portable installers',
      silentMs: WATCHDOG_ACTIVE_TOOL_MIN_THRESHOLD_SECONDS * 1000
    })

    // Second concurrent tool refreshes activity and formats multi-tool label cleanly
    watchdog.recordEvent('s-tool', {
      type: 'tool.call',
      callId: 'call-checksum',
      name: 'Generate SHA256SUMS',
      argsPreview: 'npm run checksums:win',
      status: 'running'
    })
    expect(watchdog.getState('s-tool')).toMatchObject({
      activeToolCount: 2,
      lastActivityLabel: '执行工具 Generate SHA256SUMS 等 2 项',
      stalledSince: null
    })

    // Once all tools complete, normal 90s threshold applies again and usage.updated preserves real label
    watchdog.recordEvent('s-tool', {
      type: 'tool.call',
      callId: 'call-build',
      name: 'Build Windows NSIS and portable installers',
      argsPreview: 'npm run dist:win',
      status: 'done'
    })
    watchdog.recordEvent('s-tool', {
      type: 'tool.call',
      callId: 'call-checksum',
      name: 'Generate SHA256SUMS',
      argsPreview: 'npm run checksums:win',
      status: 'done'
    })
    expect(watchdog.getState('s-tool')?.activeToolCount).toBe(0)

    vi.advanceTimersByTime(20_000)
    watchdog.recordEvent('s-tool', {
      type: 'thinking.delta',
      text: 'summarizing artifacts'
    })
    watchdog.recordEvent('s-tool', {
      type: 'usage.updated',
      usage: {
        engine: 'agy',
        inputTokens: 4000,
        outputTokens: 120,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 4120
      }
    })
    expect(watchdog.getState('s-tool')?.lastActivityLabel).toBe('正在思考')

    vi.advanceTimersByTime(89_000)
    expect(stalls).toHaveLength(1)
    vi.advanceTimersByTime(1_000)
    expect(stalls).toHaveLength(2)
    expect(stalls[1]).toMatchObject({
      sessionId: 's-tool',
      activeToolCount: 0,
      lastActivityLabel: '正在思考',
      silentMs: 90_000
    })

    watchdog.endTurn('s-tool')
    watchdog.dispose()
  })

  it('does not false-positive in PatchbayCore + chatStoreFactory when a background tool runs silently past stallThresholdSeconds', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_500_000)

    const dataRoot = makeTempDir('patchbay-p73-tool-data-')
    const projectDir = makeTempDir('patchbay-p73-tool-repo-')

    let releaseTurn!: () => void
    let markReady!: () => void
    const ready = new Promise<void>((resolve) => {
      markReady = resolve
    })
    let captureCallbacks!: AgentAdapterCallbacks
    const toolAdapter = createScriptedAdapter('agy', async (params, callbacks) => {
      captureCallbacks = callbacks
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-pack' })
      callbacks.onEvent(params.sessionId, {
        type: 'tool.call',
        callId: 'pack-1',
        name: 'npm run dist:win',
        argsPreview: 'npm run dist:win',
        status: 'running'
      })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '正在构建安装包...' })
      callbacks.onEvent(params.sessionId, {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 1200,
          outputTokens: 50,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1250
        }
      })
      markReady()
      await new Promise<void>((resolve) => {
        releaseTurn = resolve
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: toolAdapter.adapter, codex: codexMock.adapter }
    })
    activeCores.push(core)
    core.updateSettings({ watchdog: { enabled: true, stallThresholdSeconds: 90 } })

    const project = core.createProject({ name: 'WatchdogToolProj', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, title: '打包防误报测试', engine: 'agy' })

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

    await core.startPromptAsync({ sessionId: session.id, text: '重新打一个安装包' })
    await ready

    // 180s silent build -> no stall banner
    vi.advanceTimersByTime(180_000)
    expect(envelopes.filter((e) => e.event.type === 'turn.stalled')).toHaveLength(0)
    expect(chatStore.getState().stalledBySession[session.id] ?? null).toBeNull()
    expect(core.getSessionRuntime(session.id).activeToolCount).toBe(1)

    // Cross 300s active-tool grace threshold -> emits non-blocking stall with activeToolCount: 1
    vi.advanceTimersByTime(120_000)
    expect(envelopes.filter((e) => e.event.type === 'turn.stalled')).toHaveLength(1)
    expect(chatStore.getState().stalledBySession[session.id]).toMatchObject({
      activeToolCount: 1,
      lastActivityLabel: '执行工具 npm run dist:win'
    })

    // Tool finishes -> clears stall and restores normal 90s watchdog window
    captureCallbacks.onEvent(session.id, {
      type: 'tool.call',
      callId: 'pack-1',
      name: 'npm run dist:win',
      argsPreview: 'npm run dist:win',
      status: 'done',
      outputPreview: 'done'
    })
    expect(chatStore.getState().stalledBySession[session.id]).toBeNull()
    expect(core.getSessionRuntime(session.id).activeToolCount).toBe(0)

    vi.advanceTimersByTime(90_000)
    expect(envelopes.filter((e) => e.event.type === 'turn.stalled')).toHaveLength(2)
    expect(chatStore.getState().stalledBySession[session.id]).toMatchObject({
      activeToolCount: 0,
      lastActivityLabel: '工具完成 npm run dist:win'
    })

    releaseTurn()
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

  it('supports in-place retryMessageId without duplicating trailing user message or wiping externalSessionId', async () => {
    const dataRoot = makeTempDir('patchbay-retry-data-')
    const projectDir = makeTempDir('patchbay-retry-proj-')
    let attempt = 0
    const receivedPrompts: AgentPromptParams[] = []

    const retryAdapter = createScriptedAdapter('agy', async (params, callbacks) => {
      receivedPrompts.push(params)
      attempt += 1
      callbacks.onExternalSessionId?.(params.sessionId, 'ext-agy-keep-cache')
      if (attempt === 1) {
        // Simulate 0-output abort before any reply
        return
      }
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `t-${attempt}` })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '已重试成功回复' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: `t-${attempt}`,
        stopReason: 'end_turn'
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: retryAdapter.adapter, codex: codexMock.adapter }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'RetryProj', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, title: '重试测试', engine: 'agy' })

    // Turn 1: simulate unanswered user message left behind after 0-output abort
    await core.sendPrompt({ sessionId: session.id, text: '设置中应该对应的修改' })
    await core.abortTurn(session.id)

    const afterAbort = core.getSessionMessages(session.id)
    expect(afterAbort).toHaveLength(1)
    expect(afterAbort[0]!.role).toBe('user')
    const unansweredId = afterAbort[0]!.id
    expect(resolveTrailingUnansweredUserMessage(afterAbort)?.id).toBe(unansweredId)
    expect(core.repo.getSession(session.id)?.externalSessionId).toBe('ext-agy-keep-cache')

    // Reject combining rewindFromMessageId and retryMessageId
    await expect(
      core.sendPrompt({
        sessionId: session.id,
        text: '设置中应该对应的修改',
        rewindFromMessageId: unansweredId,
        retryMessageId: unansweredId
      })
    ).rejects.toThrow('不能同时指定编辑重发节点与原位重试消息')

    // Turn 2: retryMessageId replaces the trailing unanswered user bubble and preserves externalSessionId
    await core.sendPrompt({
      sessionId: session.id,
      text: '设置中应该对应的修改',
      retryMessageId: unansweredId
    })

    expect(receivedPrompts[1]?.externalSessionId).toBe('ext-agy-keep-cache')
    const afterRetry = core.getSessionMessages(session.id)
    expect(afterRetry.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(afterRetry[0]!.content).toBe('设置中应该对应的修改')
    expect(afterRetry[1]!.content).toBe('已重试成功回复')
    expect(resolveTrailingUnansweredUserMessage(afterRetry)).toBeNull()
    expect(findLatestUserMessage(afterRetry)?.content).toBe('设置中应该对应的修改')
  })

  it('replaces trailing user bubble optimistically on retryMessageId and restores it on transport failure', async () => {
    const initialUserMsg = {
      id: 'u-dangling',
      sessionId: 's-retry',
      role: 'user' as const,
      content: '原位重试内容',
      createdAt: 1000
    }
    let failSend = true
    const store = createChatStore({
      transport: {
        getSessionMessages: async () => [initialUserMsg],
        getSessionRuntime: async () => ({
          sessionId: 's-retry',
          engine: 'agy',
          status: 'idle',
          models: [],
          rateLimit: undefined,
          pendingApprovals: [],
          recoverableError: null,
          stalledSince: null,
          lastActivityAt: null,
          lastActivityLabel: null,
          supportsSteer: false
        }),
        getSessionUsageSummary: async () => ({
          sessionId: 's-retry',
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0,
          turnCount: 0
        }),
        sendPrompt: async () => {
          if (failSend) throw new Error('代理连接失败')
        },
        setSessionMode: async () => ({
          id: 's-retry',
          projectId: 'p1',
          groupId: null,
          title: 't',
          engine: 'agy',
          externalSessionId: null,
          model: null,
          mode: 'approve-edits',
          status: 'idle',
          unread: false,
          pinned: false,
          neverExpire: false,
          sortOrder: 0,
          tags: [],
          lastActiveAt: 1000,
          archivedAt: null,
          createdAt: 1000,
          parentSessionId: null,
          handoffPath: null
        }),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => ({
          sessionId: 's-retry',
          engine: 'agy',
          status: 'idle',
          models: [],
          rateLimit: undefined,
          pendingApprovals: [],
          recoverableError: null
        }),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })

    await store.getState().loadSession('s-retry')
    expect(store.getState().messagesBySession['s-retry']).toHaveLength(1)

    const ok = await store.getState().sendPrompt({
      sessionId: 's-retry',
      text: '原位重试内容',
      retryMessageId: 'u-dangling'
    })
    expect(ok).toBe(false)
    // Original unanswered user message must be restored intact instead of vanishing
    expect(store.getState().messagesBySession['s-retry']).toEqual([initialUserMsg])
    expect(store.getState().errorBySession['s-retry']).toContain('代理连接失败')

    failSend = false
    const ok2 = await store.getState().sendPrompt({
      sessionId: 's-retry',
      text: '原位重试内容',
      retryMessageId: 'u-dangling'
    })
    expect(ok2).toBe(true)
  })

  it('detects inline CLI retryable errors on trailing assistant turns and avoids false positives', () => {
    const userMsg = {
      id: 'u-1',
      sessionId: 's-1',
      role: 'user' as const,
      content: '修复一下这个问题，最好还原antigravity的体验',
      createdAt: 1000
    }

    // Real agy acp network issue emitted inside assistant message after thinking
    const networkErrMsg = {
      id: 'a-net',
      sessionId: 's-1',
      role: 'assistant' as const,
      content: '\n⚠ There was a network issue connecting to the server, please try again.\n',
      thinking: 'Long reasoning before network drop...',
      createdAt: 2000
    }
    const netCtx = resolveTrailingRetryContext([userMsg, networkErrMsg])
    expect(netCtx).not.toBeNull()
    expect(netCtx?.reason).toBe('inline-error')
    expect(netCtx?.userMessage.id).toBe('u-1')
    expect(netCtx?.assistantMessage?.id).toBe('a-net')
    expect(netCtx?.replaceTrailingInPlace).toBe(true)
    expect(netCtx?.errorSummary).toContain('network issue connecting to the server')

    // Real agy acp executor error
    const execErrMsg = {
      id: 'a-exec',
      sessionId: 's-1',
      role: 'assistant' as const,
      content: '\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n',
      createdAt: 2000
    }
    const execCtx = resolveTrailingRetryContext([userMsg, execErrMsg])
    expect(execCtx?.reason).toBe('inline-error')
    expect(execCtx?.replaceTrailingInPlace).toBe(true)

    // Partial output with tool calls + trailing ⚠ network error must NOT replace in-place (preserves tool history)
    const partialToolErrMsg = {
      id: 'a-tools',
      sessionId: 's-1',
      role: 'assistant' as const,
      content: '已修改文件并准备验证。\n\n⚠ There was a network issue connecting to the server, please try again.\n',
      toolCalls: [{ callId: 'tc-1', name: 'edit_file', argsPreview: 'src/a.ts', status: 'done' as const }],
      createdAt: 2000
    }
    const partialCtx = resolveTrailingRetryContext([userMsg, partialToolErrMsg])
    expect(partialCtx?.reason).toBe('inline-error')
    expect(partialCtx?.replaceTrailingInPlace).toBe(false)

    // Aborted thinking-only turn -> retryable in-place
    const abortedThinkingMsg = {
      id: 'a-abort',
      sessionId: 's-1',
      role: 'assistant' as const,
      content: '',
      thinking: 'Thinking before user clicked stop',
      warnings: ['本回合已被用户中止，已保留已生成的部分内容。'],
      createdAt: 2000
    }
    const abortCtx = resolveTrailingRetryContext([userMsg, abortedThinkingMsg])
    expect(abortCtx?.reason).toBe('aborted')
    expect(abortCtx?.replaceTrailingInPlace).toBe(true)

    // Thinking-only empty assistant turn -> retryable in-place
    const emptyAssistantMsg = {
      id: 'a-empty',
      sessionId: 's-1',
      role: 'assistant' as const,
      content: '   ',
      thinking: 'Only thinking emitted',
      createdAt: 2000
    }
    const emptyCtx = resolveTrailingRetryContext([userMsg, emptyAssistantMsg])
    expect(emptyCtx?.reason).toBe('empty-assistant')
    expect(emptyCtx?.replaceTrailingInPlace).toBe(true)

    // Normal Markdown report containing ⚠ in prose must NOT false-positive
    const normalReportMsg = {
      id: 'a-ok',
      sessionId: 's-1',
      role: 'assistant' as const,
      content: '**结论：定位完成**\n\n- ⚠ 注意：这里只是普通提示说明。\n\n已经全部修复并通过测试。',
      createdAt: 2000
    }
    expect(extractInlineAssistantError(normalReportMsg.content)).toBeNull()
    expect(resolveTrailingRetryContext([userMsg, normalReportMsg])).toBeNull()
  })

  it('replaces trailing [user, failedAssistant] in-place on retryMessageId in PatchbayCore and chatStore', async () => {
    const dataRoot = makeTempDir('patchbay-inline-retry-data-')
    const projectDir = makeTempDir('patchbay-inline-retry-proj-')
    let attempt = 0
    const receivedPrompts: AgentPromptParams[] = []

    const adapter = createScriptedAdapter('agy', async (params, callbacks) => {
      receivedPrompts.push(params)
      attempt += 1
      callbacks.onExternalSessionId?.(params.sessionId, 'ext-agy-inline-retry')
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `t-${attempt}` })
      if (attempt === 1) {
        callbacks.onEvent(params.sessionId, { type: 'thinking.delta', text: 'Analyzing...' })
        callbacks.onEvent(params.sessionId, {
          type: 'text.delta',
          text: '\n⚠ There was a network issue connecting to the server, please try again.\n'
        })
      } else {
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '重试成功，已修复问题。' })
      }
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: `t-${attempt}`,
        stopReason: 'end_turn'
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: adapter.adapter, codex: codexMock.adapter }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'InlineRetryProj', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, title: '内联错误重试测试', engine: 'agy' })

    // Turn 1 fails with inline ⚠ network issue
    await core.sendPrompt({ sessionId: session.id, text: '修复这个问题' })
    const afterFail = core.getSessionMessages(session.id)
    expect(afterFail.map((m) => m.role)).toEqual(['user', 'assistant'])
    const retryCtx = resolveTrailingRetryContext(afterFail)
    expect(retryCtx?.reason).toBe('inline-error')
    expect(retryCtx?.replaceTrailingInPlace).toBe(true)

    // Turn 2 retries in-place with retryMessageId pointing to the preceding user message
    await core.sendPrompt({
      sessionId: session.id,
      text: retryCtx!.userMessage.content,
      retryMessageId: retryCtx!.userMessage.id
    })

    expect(receivedPrompts[1]?.externalSessionId).toBe('ext-agy-inline-retry')
    const afterRetry = core.getSessionMessages(session.id)
    expect(afterRetry.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(afterRetry[0]!.content).toBe('修复这个问题')
    expect(afterRetry[1]!.content).toBe('重试成功，已修复问题。')
    expect(resolveTrailingRetryContext(afterRetry)).toBeNull()

    // Store optimistic trim + rollback when retrying [user, failedAssistant]
    const initialPair = [
      { id: 'u-err', sessionId: 's-pair', role: 'user' as const, content: '重试我', createdAt: 1000 },
      {
        id: 'a-err',
        sessionId: 's-pair',
        role: 'assistant' as const,
        content: '\n⚠ There was a network issue connecting to the server, please try again.\n',
        createdAt: 2000
      }
    ]
    let seenOptimisticMessages: string[] = []
    const store = createChatStore({
      transport: {
        getSessionMessages: async () => initialPair,
        getSessionRuntime: async () => ({
          sessionId: 's-pair',
          engine: 'agy',
          status: 'idle',
          models: [],
          rateLimit: undefined,
          pendingApprovals: [],
          recoverableError: null,
          stalledSince: null,
          lastActivityAt: null,
          lastActivityLabel: null,
          supportsSteer: false
        }),
        getSessionUsageSummary: async () => ({
          sessionId: 's-pair',
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0,
          turnCount: 0
        }),
        sendPrompt: async () => {
          seenOptimisticMessages = (store.getState().messagesBySession['s-pair'] ?? []).map((m) => m.role)
          throw new Error('网络仍未恢复')
        },
        setSessionMode: async () => ({
          id: 's-pair',
          projectId: 'p1',
          groupId: null,
          title: 't',
          engine: 'agy',
          externalSessionId: null,
          model: null,
          mode: 'approve-edits',
          status: 'idle',
          unread: false,
          pinned: false,
          neverExpire: false,
          sortOrder: 0,
          tags: [],
          lastActiveAt: 1000,
          archivedAt: null,
          createdAt: 1000,
          parentSessionId: null,
          handoffPath: null
        }),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => ({
          sessionId: 's-pair',
          engine: 'agy',
          status: 'idle',
          models: [],
          rateLimit: undefined,
          pendingApprovals: [],
          recoverableError: null
        }),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })
    await store.getState().loadSession('s-pair')
    const ok = await store.getState().sendPrompt({
      sessionId: 's-pair',
      text: '重试我',
      retryMessageId: 'u-err'
    })
    expect(ok).toBe(false)
    // Optimistically replaced both [user, failedAssistant] with single optimistic [user]
    expect(seenOptimisticMessages).toEqual(['user'])
    // Rolled back cleanly to original pair on send failure
    expect(store.getState().messagesBySession['s-pair']).toEqual(initialPair)
  })

  it('persists mid-turn billable usage when a fatal error arrives and defers autoCompact until executePrompt settles', async () => {
    const dataRoot = makeTempDir('patchbay-p0-turn-data-')
    const projectDir = makeTempDir('patchbay-p0-turn-repo-')

    let failMode = true
    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-err-1' })
      callbacks.onEvent(params.sessionId, {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 1200,
          outputTokens: 300,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1500,
          contextUsed: 1200,
          contextWindow: 100_000,
          scope: 'turn'
        }
      })
      if (failMode) {
        callbacks.onEvent(params.sessionId, {
          type: 'error',
          fatal: true,
          code: 'process-exited',
          message: 'worker crashed mid-turn'
        })
        throw new Error('worker crashed mid-turn')
      }
      // Second turn: high contextUsed triggers autoCompact DURING turn.completed before sendPrompt resolves
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 't-ok-2',
        stopReason: 'end_turn',
        usage: {
          engine: 'agy',
          inputTokens: 100,
          outputTokens: 50,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          contextUsed: 95_000,
          contextWindow: 100_000,
          scope: 'turn'
        }
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'TurnIntegrityProj', rootPath: projectDir })
    const session = core.createSession({ projectId: project.id, title: 'TurnIntegrity', engine: 'agy' })
    core.updateSettings({
      autoCompact: {
        ...DEFAULT_SETTINGS.autoCompact,
        enabled: true,
        contextRatio: 0.5,
        maxTokens: 50_000
      }
    })

    const envelopes: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => envelopes.push(env))

    // 1. Fatal error mid-turn MUST still persist already-confirmed billable usage without empty assistant bubble
    await expect(
      core.sendPrompt({ sessionId: session.id, text: 'trigger crash after usage' })
    ).rejects.toThrow(/crashed/)
    expect(core.getSessionUsageSummary(session.id).totalTokens).toBe(1500)
    expect(core.getSessionMessages(session.id).map((m) => m.role)).toEqual(['user'])

    // 2. Normal completion triggering autoCompact MUST wait until executePrompt settles cleanly (zero active-turn lock warnings)
    failMode = false
    const compactAdapterSpy = vi.spyOn(agyMock.adapter, 'compactSession')
    await core.sendPrompt({ sessionId: session.id, text: 'trigger auto compact cleanly' })
    await vi.waitFor(() => expect(compactAdapterSpy).toHaveBeenCalledTimes(1))
    expect(
      envelopes.some((e) => e.event.type === 'warning' && e.event.message.includes('自动上下文压缩未能完成'))
    ).toBe(false)
  })

  it('persists partial streaming assistant output on fatal and non-fatal turn errors and prevents chatStore retry rollback from clobbering loaded history', async () => {
    const dataRoot = makeTempDir('patchbay-partial-err-data-')
    const projectDir = makeTempDir('patchbay-partial-err-repo-')

    let scenario: 'fatal-partial' | 'nonfatal-throw' = 'fatal-partial'
    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `t-${scenario}` })
      callbacks.onEvent(params.sessionId, { type: 'thinking.delta', text: '正在定位问题根因…' })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '已完成第一批文件优化。' })
      callbacks.onEvent(params.sessionId, {
        type: 'tool.call',
        callId: 'tc-done',
        name: 'edit_file',
        argsPreview: '{"Path":"a.ts"}',
        status: 'done',
        outputPreview: 'ok'
      })
      callbacks.onEvent(params.sessionId, {
        type: 'tool.call',
        callId: 'tc-inflight',
        name: 'edit_file',
        argsPreview: '{"Path":"b.ts"}',
        status: 'running'
      })
      callbacks.onEvent(params.sessionId, {
        type: 'usage.updated',
        usage: {
          engine: 'agy',
          inputTokens: 900,
          outputTokens: 250,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 100,
          totalTokens: 1150,
          scope: 'turn'
        }
      })

      if (scenario === 'fatal-partial') {
        callbacks.onEvent(params.sessionId, {
          type: 'error',
          code: 'process-exited',
          fatal: true,
          recoverable: true,
          message: 'Antigravity 底层工作进程异常退出'
        })
        throw new Error('worker 1 exited')
      }

      callbacks.onEvent(params.sessionId, {
        type: 'error',
        code: 'rate-limit-5h',
        fatal: false,
        message: '已触达 5 小时滚动限额'
      })
      throw new Error('5-hour limit')
    })
    const codexMock = createScriptedAdapter('codex', async () => {})
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'PartialErrProj', rootPath: projectDir })
    const sFatal = core.createSession({ projectId: project.id, title: 'FatalPartial', engine: 'agy' })
    const sNonFatal = core.createSession({ projectId: project.id, title: 'NonFatalPartial', engine: 'agy' })

    let messagesVisibleAtErrorEvent: ChatMessage[] = []
    core.subscribeSessionEvents((env) => {
      if (env.sessionId === sFatal.id && env.event.type === 'error') {
        messagesVisibleAtErrorEvent = core.getSessionMessages(sFatal.id)
      }
    })

    await expect(core.sendPrompt({ sessionId: sFatal.id, text: '执行优化' })).rejects.toThrow(
      /worker 1 exited/
    )
    expect(messagesVisibleAtErrorEvent.map((m) => m.role)).toEqual(['user', 'assistant'])
    const fatalAssistant = messagesVisibleAtErrorEvent[1]!
    expect(fatalAssistant.content).toBe('已完成第一批文件优化。')
    expect(fatalAssistant.thinking).toBe('正在定位问题根因…')
    expect(fatalAssistant.toolCalls?.find((t) => t.callId === 'tc-done')?.status).toBe('done')
    expect(fatalAssistant.toolCalls?.find((t) => t.callId === 'tc-inflight')?.status).toBe('error')
    expect(fatalAssistant.warnings?.some((w) => w.includes('异常中断'))).toBe(true)
    expect(fatalAssistant.usage?.totalTokens).toBe(1150)

    scenario = 'nonfatal-throw'
    await expect(core.sendPrompt({ sessionId: sNonFatal.id, text: '再次尝试' })).rejects.toThrow(
      /5-hour limit/
    )
    const nonFatalMsgs = core.getSessionMessages(sNonFatal.id)
    expect(nonFatalMsgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(nonFatalMsgs[1]?.content).toBe('已完成第一批文件优化。')
    expect(nonFatalMsgs[1]?.toolCalls?.find((t) => t.callId === 'tc-inflight')?.status).toBe('error')

    // Renderer chatStore guard: retryMessageId failure after backend error + loadSession must NOT revert messages or clobber classified error
    const persistedAfterCrash: ChatMessage[] = [
      { id: 'u-retry', sessionId: 's-ui-err', role: 'user', content: '重试我', createdAt: 1000 },
      { id: 'a-partial', sessionId: 's-ui-err', role: 'assistant', content: '部分输出', createdAt: 2000 }
    ]
    const initialBeforeRetry: ChatMessage[] = [
      { id: 'u-retry', sessionId: 's-ui-err', role: 'user', content: '重试我', createdAt: 1000 }
    ]
    const uiStore = createChatStore({
      transport: {
        getSessionMessages: async () => persistedAfterCrash,
        getSessionRuntime: async (sid) => ({
          sessionId: sid,
          engine: 'agy',
          status: 'error',
          models: [],
          pendingApprovals: [],
          recoverableError: {
            code: 'process-exited',
            recoverable: true,
            message: '底层进程异常退出（已清理）',
            occurredAt: 2500
          }
        }),
        getSessionUsageSummary: async (sid) => ({
          sessionId: sid,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0,
          turnCount: 0
        }),
        sendPrompt: async () => {
          uiStore.getState().handleEnvelope({
            sessionId: 's-ui-err',
            seq: 1,
            timestamp: 2500,
            event: {
              type: 'error',
              code: 'process-exited',
              fatal: true,
              recoverable: true,
              message: '底层进程异常退出（已清理）'
            }
          })
          await new Promise((r) => setTimeout(r, 10))
          throw new Error("Error invoking remote method 'sendPrompt': Error: worker 1 exited")
        },
        setSessionMode: async () => ({} as never),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => ({
          sessionId: sid,
          models: [],
          pendingApprovals: []
        }),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })
    uiStore.setState({
      messagesBySession: { 's-ui-err': initialBeforeRetry }
    })
    const ok = await uiStore.getState().sendPrompt({
      sessionId: 's-ui-err',
      text: '重试我',
      retryMessageId: 'u-retry'
    })
    expect(ok).toBe(false)
    expect(uiStore.getState().messagesBySession['s-ui-err']).toEqual(persistedAfterCrash)
    expect(uiStore.getState().errorBySession['s-ui-err']).toBe('底层进程异常退出（已清理）')
  })
})

describe('P7.3 UI & CSS wiring invariants', () => {
  const rendererRoot = path.resolve(__dirname, '../src/renderer')
  const chatPaneSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
  const agentSettingsSrc = fs.readFileSync(
    path.join(rendererRoot, 'components/settings/AgentSettingsTab.tsx'),
    'utf8'
  )
  const settingsDraftSrc = fs.readFileSync(
    path.join(rendererRoot, 'components/settings/SettingsDraftContext.tsx'),
    'utf8'
  )
  const stylesSrc = readRendererStyles()

  it('wires inline Antigravity-style watchdog & retry cards inside chat-live-tail without setInterval in body', () => {
    const chatBody = chatPaneSrc.slice(chatPaneSrc.indexOf('export const ChatPane:'))
    expect(chatBody).not.toContain('setInterval')
    const scrollWrapIdx = chatBody.indexOf('className="chat-scroll-wrap"')
    const liveTailIdx = chatBody.indexOf('className="chat-live-tail"')
    const watchdogIdx = chatBody.indexOf('className="chat-watchdog-banner"')
    const unansweredIdx = chatBody.indexOf('className="chat-unanswered-card"')

    expect(scrollWrapIdx).toBeGreaterThan(0)
    expect(liveTailIdx).toBeGreaterThan(scrollWrapIdx)
    // Watchdog banner & unanswered retry card must render inline inside the conversation stream tail, not pinned at the top
    expect(watchdogIdx).toBeGreaterThan(liveTailIdx)
    expect(unansweredIdx).toBeGreaterThan(liveTailIdx)

    expect(chatBody).toContain('继续等待')
    expect(chatBody).toContain('强制中止')
    expect(chatBody).toContain('中止并恢复')
    expect(chatBody).toContain('中止并重试')
    expect(chatBody).toContain('handleAbortAndResumeFromWatchdog')
    expect(chatBody).toContain('handleAbortAndRetryFromWatchdog')
    expect(chatBody).toContain('handleRetryLastUserMessage')
    expect(chatBody).toContain('上一条消息尚未收到回复')

    expect(agentSettingsSrc).toContain('Thinking 假死看门狗')
    expect(agentSettingsSrc).toContain('watchdogStallSeconds')
    expect(settingsDraftSrc).toContain('validateWatchdogStallSeconds')

    expect(stylesSrc).toContain('.chat-watchdog-banner {')
    expect(stylesSrc).toContain('.chat-unanswered-card {')
  })
})
