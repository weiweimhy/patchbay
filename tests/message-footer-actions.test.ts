import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  IAgentAdapter
} from '@core/adapters/types'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { EngineId, UnifiedMode, UnifiedUsage } from '@shared/events'
import type { RemoteGatewayConfig } from '@shared/gateway'
import type { ChatMessage } from '@shared/types'
import { formatRelativeMessageTime } from '../src/renderer/utils/chatPaneHelpers'
import { createChatStore, type ChatStoreDeps } from '../src/renderer/utils/chatStoreFactory'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeUsage(engine: EngineId): UnifiedUsage {
  return {
    engine,
    inputTokens: 120,
    outputTokens: 60,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 180,
    contextUsed: 180,
    contextWindow: 200_000
  }
}

function createMockAdapter(engine: EngineId): {
  adapter: IAgentAdapter
  receivedPrompts: AgentPromptParams[]
} {
  const receivedPrompts: AgentPromptParams[] = []
  let turnCounter = 0
  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params) {
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
      receivedPrompts.push({ ...params })
      const turnId = `turn-${++turnCounter}`
      callbacks.onExternalSessionId?.(params.sessionId, `ext-${engine}-${params.sessionId}`)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
      callbacks.onEvent(params.sessionId, {
        type: 'text.delta',
        text: `Reply #${turnCounter}`
      })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId,
        stopReason: 'end_turn',
        usage: makeUsage(engine)
      })
    },
    async setMode(_sessionId: string, _mode: UnifiedMode) {},
    async respondApproval() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession() {},
    async disposeAll() {}
  }
  return { adapter, receivedPrompts }
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('formatRelativeMessageTime', () => {
  const now = new Date('2026-12-07T22:57:00+08:00').getTime()

  it('formats seconds, minutes, hours, days and dates cleanly', () => {
    expect(formatRelativeMessageTime(0, now)).toBe('')
    expect(formatRelativeMessageTime(now + 10_000, now)).toBe('刚刚')
    expect(formatRelativeMessageTime(now - 35_000, now)).toBe('刚刚')
    expect(formatRelativeMessageTime(now - 13 * 60_000, now)).toBe('13 分钟前')
    expect(formatRelativeMessageTime(now - 3 * 3_600_000, now)).toBe('3 小时前')
    expect(formatRelativeMessageTime(now - 2 * 86_400_000, now)).toBe('2 天前')
    expect(formatRelativeMessageTime(now - 10 * 86_400_000, now)).toBe('11-27')
    expect(
      formatRelativeMessageTime(new Date('2025-05-03T10:00:00+08:00').getTime(), now)
    ).toBe('2025-05-03')
  })
})

describe('PatchbayCore message feedback & forkSessionFromMessage', () => {
  it('persists thumbs-up/down feedback and supports toggling off', async () => {
    const dataRoot = makeTempDir('patchbay-feedback-data-')
    const projectRoot = makeTempDir('patchbay-feedback-proj-')
    const agyMock = createMockAdapter('agy')
    const codexMock = createMockAdapter('codex')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Demo', rootPath: projectRoot })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'Feedback Test' })
    await core.sendPrompt({ sessionId: session.id, text: 'Hello' })

    const msgs = core.getSessionMessages(session.id)
    const assistantMsg = msgs.find((m) => m.role === 'assistant')!
    expect(assistantMsg).toBeTruthy()
    expect(assistantMsg.feedback).toBeUndefined()

    const up = core.setMessageFeedback(session.id, assistantMsg.id, 'up')
    expect(up.feedback).toBe('up')
    expect(core.getSessionMessages(session.id).find((m) => m.id === assistantMsg.id)?.feedback).toBe(
      'up'
    )

    const down = core.setMessageFeedback(session.id, assistantMsg.id, 'down')
    expect(down.feedback).toBe('down')

    const cleared = core.setMessageFeedback(session.id, assistantMsg.id, null)
    expect(cleared.feedback).toBeUndefined()
    expect(
      core.getSessionMessages(session.id).find((m) => m.id === assistantMsg.id)?.feedback
    ).toBeUndefined()

    expect(() => core.setMessageFeedback(session.id, 'missing-id', 'up')).toThrow(/Message not found/)
  })

  it('forks a session at a specific assistant message without leaking later turns and injects fork context once', async () => {
    const dataRoot = makeTempDir('patchbay-fork-data-')
    const projectRoot = makeTempDir('patchbay-fork-proj-')
    const agyMock = createMockAdapter('agy')
    const codexMock = createMockAdapter('codex')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'ForkDemo', rootPath: projectRoot })
    const source = core.createSession({
      projectId: project.id,
      engine: 'agy',
      model: 'gemini-test',
      mode: 'approve-edits',
      title: '排查内存泄漏'
    })

    const staged = await core.stageImageAttachment({
      sessionId: source.id,
      fileName: 'heap.png',
      mimeType: 'image/png',
      base64Data: Buffer.from('fake-png-bytes').toString('base64')
    })

    await core.sendPrompt({
      sessionId: source.id,
      text: '第一轮问题：先看堆栈',
      attachments: [staged]
    })
    await core.sendPrompt({
      sessionId: source.id,
      text: '第二轮问题：绝不能泄露给第一轮分支'
    })

    const sourceMessages = core.getSessionMessages(source.id)
    expect(sourceMessages).toHaveLength(4)
    const firstAssistant = sourceMessages[1]!
    expect(firstAssistant.role).toBe('assistant')

    const forked = await core.forkSessionFromMessage({
      sourceSessionId: source.id,
      upToMessageId: firstAssistant.id
    })

    expect(forked.sourceSessionId).toBe(source.id)
    expect(forked.upToMessageId).toBe(firstAssistant.id)
    expect(forked.copiedMessageCount).toBe(2)
    expect(forked.forkMode).toBe('handoff')
    expect(forked.newSession.parentSessionId).toBe(source.id)
    expect(forked.newSession.engine).toBe('agy')
    expect(forked.newSession.model).toBe('gemini-test')
    expect(forked.newSession.title).toBe('排查内存泄漏 · 分支')
    expect(forked.handoff).not.toBeNull()
    expect(forked.handoff!.fileName.startsWith('fork-agy-')).toBe(true)

    const forkedMessages = core.getSessionMessages(forked.newSession.id)
    expect(forkedMessages).toHaveLength(2)
    expect(forkedMessages[0]!.content).toBe('第一轮问题：先看堆栈')
    expect(forkedMessages[1]!.content).toBe(firstAssistant.content)
    // Attachment should be safely cloned into new session's isolated tmp/ directory
    const clonedAttachment = forkedMessages[0]!.attachments?.[0]
    expect(clonedAttachment).toBeTruthy()
    expect(clonedAttachment!.absPath).not.toBe(staged.absPath)
    expect(fs.existsSync(clonedAttachment!.absPath)).toBe(true)

    // Lineage links parent <-> child bidirectionally
    const lineage = core.getSessionLineage(forked.newSession.id)
    expect(lineage.parent?.id).toBe(source.id)
    expect(lineage.handoffFileName).toBe(forked.handoff!.fileName)

    // Handoff content must include turn 1 and exclude turn 2
    const handoffDoc = core.readSessionHandoff(forked.newSession.id, forked.handoff!.fileName)
    expect(handoffDoc.content).toContain('第一轮问题：先看堆栈')
    expect(handoffDoc.content).not.toContain('绝不能泄露给第一轮分支')

    // First prompt in forked session injects [Patchbay 会话分支上下文] once
    agyMock.receivedPrompts.length = 0
    await core.sendPrompt({ sessionId: forked.newSession.id, text: '从第一轮改走方案 B' })
    expect(agyMock.receivedPrompts).toHaveLength(1)
    expect(agyMock.receivedPrompts[0]!.text).toContain('[Patchbay 会话分支上下文]')
    expect(agyMock.receivedPrompts[0]!.text).toContain('从第一轮改走方案 B')
    expect(agyMock.receivedPrompts[0]!.text).not.toContain('绝不能泄露给第一轮分支')

    // Second prompt in forked session does NOT re-inject fork context
    await core.sendPrompt({ sessionId: forked.newSession.id, text: '继续验证方案 B' })
    expect(agyMock.receivedPrompts).toHaveLength(2)
    expect(agyMock.receivedPrompts[1]!.text).toBe('继续验证方案 B')

    // Source session remains completely untouched
    expect(core.getSessionMessages(source.id)).toHaveLength(4)
  })
})

describe('RemotePolicyGuard for setMessageFeedback and forkSessionFromMessage', () => {
  const baseConfig: RemoteGatewayConfig = {
    enabled: true,
    host: '127.0.0.1',
    port: 19388,
    publicBaseUrl: null,
    allowRemoteDiscard: false,
    allowRemoteTerminal: false,
    allowRemoteExternalIde: false,
    forceApprovalForRemote: true,
    maxActiveConnections: 5
  }

  it('validates setMessageFeedback arguments and enforces remote mode clamping on forkSessionFromMessage', () => {
    const dataRoot = makeTempDir('patchbay-guard-data-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))

    expect(
      guard.evaluateRpc('setMessageFeedback', ['s1', 'm1', 'up'], baseConfig, 'mobile-pwa').allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc('setMessageFeedback', ['s1', 'm1', null], baseConfig, 'mobile-pwa').allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc('setMessageFeedback', ['s1', 'm1', 'invalid'], baseConfig, 'mobile-pwa')
        .allowed
    ).toBe(false)

    const forkAllowed = guard.evaluateRpc(
      'forkSessionFromMessage',
      [{ sourceSessionId: 's1', upToMessageId: 'm1' }],
      baseConfig,
      'mobile-pwa',
      'auto'
    )
    expect(forkAllowed.allowed).toBe(true)
    expect((forkAllowed.args[0] as { mode: string }).mode).toBe('approve-edits')

    const forkMissingField = guard.evaluateRpc(
      'forkSessionFromMessage',
      [{ sourceSessionId: 's1' }],
      baseConfig,
      'mobile-pwa',
      'approve-edits'
    )
    expect(forkMissingField.allowed).toBe(false)
  })
})

describe('chatStore setMessageFeedback optimistic update and rollback', () => {
  it('optimistically updates feedback and rolls back if transport fails', async () => {
    const msg: ChatMessage = {
      id: 'm1',
      sessionId: 's1',
      role: 'assistant',
      content: 'Done',
      createdAt: Date.now()
    }
    const setMessageFeedbackMock = vi
      .fn<NonNullable<ChatStoreDeps['transport']['setMessageFeedback']>>()
      .mockResolvedValueOnce({ ...msg, feedback: 'up' })
      .mockRejectedValueOnce(new Error('disk full'))

    const store = createChatStore({
      transport: {
        getSessionMessages: vi.fn().mockResolvedValue([msg]),
        getSessionRuntime: vi.fn().mockResolvedValue({
          sessionId: 's1',
          models: [],
          pendingApprovals: [],
          recoverableError: null,
          stalledSince: null,
          lastActivityLabel: null
        }),
        getSessionUsageSummary: vi.fn().mockResolvedValue({
          sessionId: 's1',
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCachedReadTokens: 0,
          totalCachedWriteTokens: 0,
          totalReasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: 0,
          latestContextWindow: 0,
          turnCount: 0
        }),
        sendPrompt: vi.fn().mockResolvedValue(undefined),
        setSessionMode: vi.fn(),
        respondApproval: vi.fn().mockResolvedValue(undefined),
        abortTurn: vi.fn().mockResolvedValue(undefined),
        resumeSession: vi.fn(),
        triggerCompact: vi.fn().mockResolvedValue(undefined),
        setMessageFeedback: setMessageFeedbackMock
      },
      refreshWorkspace: vi.fn().mockResolvedValue(undefined)
    })

    await store.getState().loadSession('s1')
    const ok1 = await store.getState().setMessageFeedback('s1', 'm1', 'up')
    expect(ok1).toBe(true)
    expect(store.getState().messagesBySession['s1']?.[0]?.feedback).toBe('up')

    const ok2 = await store.getState().setMessageFeedback('s1', 'm1', 'down')
    expect(ok2).toBe(false)
    expect(store.getState().messagesBySession['s1']?.[0]?.feedback).toBe('up')
  })
})
