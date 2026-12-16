import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyAcpAdapter,
  extractAgyFocusUpdate,
  extractAgyStepsUpdate,
  isAgyFocusToolUpdate,
  isAgyStepsToolUpdate,
  normalizeAgentStepStatus
} from '@core/adapters/agy/AgyAcpAdapter'
import {
  CodexAppServerAdapter,
  extractCodexPlanSteps
} from '@core/adapters/codex/CodexAppServerAdapter'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { formatSessionMarkdown } from '@core/export/MarkdownExportService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { formatWatchdogActivityLabel } from '@core/services/TurnWatchdog'
import type { UnifiedEvent } from '@shared/events'
import type { Session } from '@shared/types'
import { resolveStreamingPhaseLabel, summarizeAgentSteps } from '@renderer/utils/chatProcessSummary'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import { readChatPaneSource } from './helpers/readComponentBundle'
import { readRendererStyles } from './helpers/readRendererStyles'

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

describe('agent steps & focus protocol parsing', () => {
  it('parses agy acp update_steps tool_call / tool_call_update without leaking into tool.call and deduplicates identical updates', () => {
    const adapter = new AgyAcpAdapter()
    const events: UnifiedEvent[] = []
    const runtime = {
      sessionId: 's-1',
      callbacks: {
        onEvent: (_sid: string, event: UnifiedEvent) => events.push(event)
      }
    }

    const handleSessionUpdate = (
      adapter as unknown as {
        handleSessionUpdate: (rt: unknown, rawParams: unknown) => void
      }
    ).handleSessionUpdate.bind(adapter)

    const payload = {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        name: 'update_steps',
        title: 'Run update_steps',
        status: 'in_progress',
        rawInput: {
          steps: [
            { title: '盘点权限模式全链路代码位置', status: 'done' },
            { title: '扩展共享类型与默认策略契约', status: 'in_progress' },
            { title: '补充定向单测并执行类型检查与构建', status: 'pending' }
          ]
        }
      }
    }

    handleSessionUpdate(runtime, payload)
    // Duplicate tool_call_update with identical steps should be deduplicated
    handleSessionUpdate(runtime, {
      update: {
        ...payload.update,
        sessionUpdate: 'tool_call_update',
        status: 'completed'
      }
    })

    // Normal tool call should still emit tool.call
    handleSessionUpdate(runtime, {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_2',
        name: 'read_file',
        title: 'File README.md',
        status: 'in_progress',
        rawInput: { Path: 'README.md' }
      }
    })

    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({
      type: 'steps.updated',
      steps: [
        { title: '盘点权限模式全链路代码位置', status: 'done' },
        { title: '扩展共享类型与默认策略契约', status: 'in_progress' },
        { title: '补充定向单测并执行类型检查与构建', status: 'pending' }
      ],
      explanation: undefined
    })
    expect(events[1]?.type).toBe('tool.call')
  })

  it('parses standard ACP plan updates and agy update_focus tool calls', () => {
    const planUpdate = {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Inspect workspace', status: 'completed', priority: 'high' },
        { content: 'Apply fix', status: 'in_progress' },
        { content: 'Verify build', status: 'pending' },
        { content: 'Skipped item', status: 'cancelled' },
        { content: 'Broken check', status: 'error' }
      ]
    }
    expect(extractAgyStepsUpdate(planUpdate)).toEqual({
      steps: [
        { title: 'Inspect workspace', status: 'done' },
        { title: 'Apply fix', status: 'in_progress' },
        { title: 'Verify build', status: 'pending' },
        { title: 'Skipped item', status: 'skipped' },
        { title: 'Broken check', status: 'failed' }
      ],
      explanation: undefined
    })

    const focusUpdate = {
      sessionUpdate: 'tool_call',
      name: 'update_focus',
      title: 'Run update_focus',
      args: { focus: 'Inspecting auth token refresh flow' }
    }
    expect(isAgyFocusToolUpdate(focusUpdate)).toBe(true)
    expect(isAgyStepsToolUpdate(focusUpdate)).toBe(false)
    expect(extractAgyFocusUpdate(focusUpdate)).toBe('Inspecting auth token refresh flow')
    expect(normalizeAgentStepStatus('inProgress')).toBe('in_progress')
  })

  it('parses codex app-server turn/plan/updated notifications into steps.updated', () => {
    const parsed = extractCodexPlanSteps({
      threadId: 'th-1',
      turnId: 'turn-1',
      explanation: '按最小改动顺序推进',
      plan: [
        { step: 'Read adapter implementation', status: 'completed' },
        { step: 'Add step progress UI', status: 'inProgress' },
        { step: 'Run tests', status: 'pending' }
      ]
    })
    expect(parsed).toEqual({
      explanation: '按最小改动顺序推进',
      steps: [
        { title: 'Read adapter implementation', status: 'done' },
        { title: 'Add step progress UI', status: 'in_progress' },
        { title: 'Run tests', status: 'pending' }
      ]
    })

    const adapter = new CodexAppServerAdapter()
    const events: UnifiedEvent[] = []
    const runtime = {
      sessionId: 's-codex',
      callbacks: {
        onEvent: (_sid: string, event: UnifiedEvent) => events.push(event)
      }
    }
    const handleNotification = (
      adapter as unknown as {
        handleNotification: (rt: unknown, method: string, rawParams: unknown) => void
      }
    ).handleNotification.bind(adapter)

    handleNotification(runtime, 'turn/plan/updated', {
      threadId: 'th-1',
      turnId: 'turn-1',
      explanation: null,
      plan: [{ step: 'Check git diff', status: 'inProgress' }]
    })

    expect(events).toEqual([
      {
        type: 'steps.updated',
        steps: [{ title: 'Check git diff', status: 'in_progress' }],
        explanation: undefined
      }
    ])
  })
})

describe('core persistence, watchdog, export, chat store & UI rendering for agent steps', () => {
  it('persists steps on settled assistant messages and updates watchdog labels', async () => {
    const dataRoot = makeTempDir('patchbay-steps-data-')
    const repoRoot = makeTempDir('patchbay-steps-repo-')

    const fakeAgyAdapter: IAgentAdapter = {
      engine: 'agy',
      ensureSession: async () => 'ext-agy-1',
      sendPrompt: async (params, callbacks: AgentAdapterCallbacks) => {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-steps-1' })
        callbacks.onEvent(params.sessionId, {
          type: 'focus.updated',
          focus: '正在盘点代码结构'
        })
        callbacks.onEvent(params.sessionId, {
          type: 'steps.updated',
          explanation: '共 2 个步骤',
          steps: [
            { title: '分析需求', status: 'done' },
            { title: '实现与验证', status: 'in_progress' }
          ]
        })
        callbacks.onEvent(params.sessionId, {
          type: 'steps.updated',
          explanation: '共 2 个步骤',
          steps: [
            { title: '分析需求', status: 'done' },
            { title: '实现与验证', status: 'done' }
          ]
        })
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '全部完成。' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 'turn-steps-1',
          stopReason: 'end_turn'
        })
      },
      setMode: async () => {},
      respondApproval: async () => {},
      abortTurn: async () => {},
      compactSession: async () => ({ method: 'noop' }),
      closeSession: async () => {},
      disposeAll: async () => {}
    }

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: fakeAgyAdapter }
    })

    try {
      const project = core.createProject({ name: 'Demo', rootPath: repoRoot })
      const session = core.createSession({ projectId: project.id, engine: 'agy' })
      const emitted: UnifiedEvent[] = []
      const unsub = core.subscribeSessionEvents((env) => {
        if (env.sessionId === session.id) emitted.push(env.event)
      })

      await core.sendPrompt({ sessionId: session.id, text: '帮我完成任务' })
      unsub()

      expect(emitted.some((e) => e.type === 'focus.updated')).toBe(true)
      expect(emitted.filter((e) => e.type === 'steps.updated')).toHaveLength(2)

      const messages = core.getSessionMessages(session.id)
      const assistant = messages.find((m) => m.role === 'assistant')
      expect(assistant?.steps).toEqual([
        { title: '分析需求', status: 'done' },
        { title: '实现与验证', status: 'done' }
      ])
      expect(assistant?.stepsExplanation).toBe('共 2 个步骤')

      const exported = formatSessionMarkdown({
        project,
        session,
        messages,
        usageSummary: core.getSessionUsageSummary(session.id),
        options: {
          includeUsageHeader: false,
          includeThinking: false,
          includeToolCalls: false
        }
      })
      expect(exported.markdown).toContain('<summary>执行步骤 (2)</summary>')
      expect(exported.markdown).toContain('- [x] 分析需求')
      expect(exported.markdown).toContain('- [x] 实现与验证')
    } finally {
      await core.dispose()
    }

    expect(
      formatWatchdogActivityLabel({
        type: 'steps.updated',
        steps: [
          { title: '第一步', status: 'done' },
          { title: '第二步执行中', status: 'in_progress' }
        ]
      })
    ).toBe('推进步骤：第二步执行中')
    expect(formatWatchdogActivityLabel({ type: 'focus.updated', focus: '检查网络日志' })).toBe(
      '检查网络日志'
    )
  })

  it('tracks steps and focus in chatStore and resolves streaming phase labels', () => {
    const store = createChatStore({
      transport: {
        getSessionMessages: vi.fn(async () => []),
        getSessionRuntime: vi.fn(async (sessionId: string) => ({
          sessionId,
          models: [],
          pendingApprovals: [],
          recoverableError: null
        })),
        getSessionUsageSummary: vi.fn(async (sessionId: string) => ({
          sessionId,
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
        })),
        sendPrompt: vi.fn(async () => {}),
        setSessionMode: vi.fn(async () => ({}) as Session),
        respondApproval: vi.fn(async () => {}),
        abortTurn: vi.fn(async () => {}),
        resumeSession: vi.fn(async (sessionId: string) => ({
          sessionId,
          models: [],
          pendingApprovals: [],
          recoverableError: null
        })),
        triggerCompact: vi.fn(async () => {})
      },
      refreshWorkspace: vi.fn(async () => {})
    })

    const sessionId = 's-ui'
    store.getState().handleEnvelope({
      sessionId,
      seq: 1,
      timestamp: 1000,
      event: { type: 'turn.started', turnId: 't1' }
    })
    store.getState().handleEnvelope({
      sessionId,
      seq: 2,
      timestamp: 1001,
      event: { type: 'focus.updated', focus: '盘点权限模式全链路代码位置' }
    })
    store.getState().handleEnvelope({
      sessionId,
      seq: 3,
      timestamp: 1002,
      event: {
        type: 'steps.updated',
        steps: [
          { title: '盘点权限模式全链路代码位置', status: 'done' },
          { title: '扩展共享类型与默认策略契约', status: 'in_progress' },
          { title: '补充定向单测并执行类型检查与构建', status: 'pending' }
        ]
      }
    })

    const stream = store.getState().streamingBySession[sessionId]
    expect(stream?.focus).toBe('盘点权限模式全链路代码位置')
    expect(stream?.steps).toHaveLength(3)
    expect(resolveStreamingPhaseLabel(stream!)).toBe('盘点权限模式全链路代码位置')
    expect(
      resolveStreamingPhaseLabel({
        text: '',
        thinking: '',
        steps: stream!.steps,
        toolCalls: []
      })
    ).toBe('扩展共享类型与默认策略契约')

    const summary = summarizeAgentSteps(stream!.steps)
    expect(summary.total).toBe(3)
    expect(summary.doneCount).toBe(1)
    expect(summary.inProgressCount).toBe(1)
    expect(summary.pendingCount).toBe(1)
    expect(summary.activeStep?.title).toBe('扩展共享类型与默认策略契约')
  })

  it('wires AgentStepsCard with 2x2 pulsing dot spinner into desktop ChatPane, mobile MobileChatTab and styles', () => {
    const cardSrc = fs.readFileSync(
      path.resolve('src/renderer/components/AgentStepsCard.tsx'),
      'utf8'
    )
    const chatPaneSrc = readChatPaneSource()
    const mobileSrc = fs.readFileSync(
      path.resolve('src/renderer/mobile/MobileChatTab.tsx'),
      'utf8'
    )
    const cssSrc = readRendererStyles()

    expect(cardSrc).toContain('agent-step-dots')
    expect(cardSrc).toContain('agent-steps-card')
    expect(cardSrc).toContain("case 'in_progress'")
    expect(cardSrc).toContain("case 'done'")
    expect(cardSrc).toContain("case 'pending'")
    expect(cardSrc).toContain("case 'skipped'")
    expect(cardSrc).toContain("case 'failed'")

    expect(chatPaneSrc).toContain('<AgentStepsCard')
    expect(chatPaneSrc).toContain('streaming.steps.length > 0')
    expect(chatPaneSrc).toContain('msg.steps && msg.steps.length > 0')

    expect(mobileSrc).toContain('<AgentStepsCard')
    expect(mobileSrc).toContain('streaming.steps.length > 0')
    expect(mobileSrc).toContain('msg.steps && msg.steps.length > 0')

    expect(cssSrc).toContain('.agent-steps-card')
    expect(cssSrc).toContain('.agent-step-dots')
    expect(cssSrc).toContain('@keyframes agent-step-dot-pulse')
    expect(cssSrc).toContain('justify-content: flex-start;')
    expect(cssSrc).toContain('.agent-step-paused-pill')
  })

  it('renders paused state instead of active spinner dots for settled in_progress steps and finalizes running daemon tool calls on turn.completed', async () => {
    const reactMod = 'react'
    const reactDomServerMod = 'react-dom/server'
    const React = (await import(reactMod)) as {
      createElement: (comp: unknown, props: Record<string, unknown>) => unknown
    }
    const { renderToStaticMarkup } = (await import(reactDomServerMod)) as {
      renderToStaticMarkup: (element: unknown) => string
    }
    const { AgentStepsCard } = await vi.importActual<{
      AgentStepsCard: unknown
    }>('../src/renderer/components/AgentStepsCard')

    const steps = [
      { title: '核对源稿', status: 'done' as const },
      { title: '制作风格帧预演', status: 'in_progress' as const },
      { title: '导出成片', status: 'pending' as const }
    ]

    const settledHtml = renderToStaticMarkup(
      React.createElement(AgentStepsCard, {
        steps,
        isStreaming: false,
        onToggle: () => {}
      })
    )
    expect(settledHtml).not.toContain('agent-step-dots')
    expect(settledHtml).toContain('is-paused')
    expect(settledHtml).toContain('待继续')
    expect(settledHtml).toContain('1/3 完成')
    expect(settledHtml).toContain('aria-label="待继续：制作风格帧预演"')

    const streamingHtml = renderToStaticMarkup(
      React.createElement(AgentStepsCard, {
        steps,
        isStreaming: true
      })
    )
    expect(streamingHtml).toContain('agent-step-dots is-animated')
    expect(streamingHtml).not.toContain('待继续')
    expect(streamingHtml).toContain('aria-label="进行中：制作风格帧预演"')

    // Core persistence: normal turn.completed settles still-running daemon tool calls to 'done'
    const dataRoot = makeTempDir('patchbay-daemon-settle-data-')
    const repoRoot = makeTempDir('patchbay-daemon-settle-repo-')
    const fakeDaemonAdapter: IAgentAdapter = {
      engine: 'agy',
      ensureSession: async () => 'ext-agy-daemon',
      sendPrompt: async (params, callbacks: AgentAdapterCallbacks) => {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-daemon-1' })
        callbacks.onEvent(params.sessionId, {
          type: 'tool.call',
          callId: 'call-daemon-1',
          name: 'node editor.mjs',
          argsPreview: JSON.stringify({ CommandLine: 'node editor.mjs', IsDaemon: true }),
          status: 'running'
        })
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '工作区已启动。' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 'turn-daemon-1',
          stopReason: 'end_turn'
        })
      },
      setMode: async () => {},
      respondApproval: async () => {},
      abortTurn: async () => {},
      compactSession: async () => ({ method: 'noop' }),
      closeSession: async () => {},
      disposeAll: async () => {}
    }

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: fakeDaemonAdapter }
    })
    try {
      const project = core.createProject({ name: 'DaemonDemo', rootPath: repoRoot })
      const session = core.createSession({ projectId: project.id, engine: 'agy' })
      await core.sendPrompt({ sessionId: session.id, text: '启动预览' })
      const messages = core.getSessionMessages(session.id)
      const assistant = messages.find((m) => m.role === 'assistant')
      expect(assistant?.toolCalls).toHaveLength(1)
      expect(assistant?.toolCalls?.[0]?.status).toBe('done')
    } finally {
      await core.dispose()
    }
  })
})
