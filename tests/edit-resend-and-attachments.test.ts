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
import type { EngineId, EventEnvelope, UnifiedMode, UnifiedUsage } from '@shared/events'
import type { RemoteGatewayConfig } from '@shared/gateway'
import type { ChatMessage, StagedAttachment } from '@shared/types'
import { createChatStore, type ChatStoreDeps } from '../src/renderer/utils/chatStoreFactory'
import {
  cloneReusedAttachments,
  countMessagesClearedByEditResend,
  replaceSessionAttachmentsAndPreviews,
  resolveEditResendTargetMessageId
} from '../src/renderer/utils/composerHelpers'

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
    inputTokens: 100,
    outputTokens: 50,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 150,
    contextUsed: 150,
    contextWindow: 200_000
  }
}

function createMockAdapter(engine: EngineId): {
  adapter: IAgentAdapter
  receivedPrompts: AgentPromptParams[]
  closedSessions: string[]
} {
  const receivedPrompts: AgentPromptParams[] = []
  const closedSessions: string[] = []
  let turnCounter = 0
  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params) {
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
      receivedPrompts.push({ ...params })
      const turnId = `turn-${++turnCounter}`
      callbacks.onExternalSessionId?.(params.sessionId, `ext-${engine}-${turnCounter}`)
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
    async closeSession(sessionId: string) {
      closedSessions.push(sessionId)
    },
    async disposeAll() {}
  }
  return { adapter, receivedPrompts, closedSessions }
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('PatchbayCore edit-resend with rewindFromMessageId', () => {
  it('clears target & subsequent messages, closes old adapter, resets externalSessionId, and preserves attachments on first-turn rewind', async () => {
    const dataRoot = makeTempDir('patchbay-rewind-first-data-')
    const projectRoot = makeTempDir('patchbay-rewind-first-proj-')
    const agyMock = createMockAdapter('agy')
    const codexMock = createMockAdapter('codex')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    coresToDispose.push(core)

    const events: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => events.push(env))
    try {
      const project = core.createProject({ name: 'Demo', rootPath: projectRoot })
      const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'Rewind Test' })

      const img = await core.stageImageAttachment({
        sessionId: session.id,
        fileName: 'shot.png',
        mimeType: 'image/png',
        base64Data:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='
      })

      await core.sendPrompt({
        sessionId: session.id,
        text: '第一轮原问题 @src/app.ts',
        attachments: [img]
      })
      await core.sendPrompt({ sessionId: session.id, text: '第二轮追问' })

      const beforeMsgs = core.getSessionMessages(session.id)
      expect(beforeMsgs).toHaveLength(4)
      const firstUserMsg = beforeMsgs[0]!
      expect(firstUserMsg.role).toBe('user')
      expect(firstUserMsg.attachments).toHaveLength(1)

      const reusedAtts = cloneReusedAttachments(firstUserMsg.attachments, 'test1')
      await core.sendPrompt({
        sessionId: session.id,
        text: '第一轮修改后重发 @src/app.ts',
        attachments: reusedAtts,
        rewindFromMessageId: firstUserMsg.id
      })

      expect(agyMock.closedSessions).toContain(session.id)
      const thirdCall = agyMock.receivedPrompts[2]!
      expect(thirdCall.externalSessionId).toBeNull()
      expect(thirdCall.text).toBe('第一轮修改后重发 @src/app.ts')
      expect(thirdCall.attachments).toHaveLength(1)
      expect(thirdCall.attachments![0]!.absPath).toBe(img.absPath)

      const afterMsgs = core.getSessionMessages(session.id)
      expect(afterMsgs).toHaveLength(2)
      expect(afterMsgs[0]!.role).toBe('user')
      expect(afterMsgs[0]!.content).toBe('第一轮修改后重发 @src/app.ts')
      expect(afterMsgs[0]!.attachments?.[0]?.fileName).toBe('shot.png')
      expect(afterMsgs[1]!.role).toBe('assistant')
      expect(afterMsgs[1]!.content).toBe('Reply #3')

      expect(
        events.some(
          (e) => e.sessionId === session.id && e.event.type === 'session.meta' && e.event.messagesRewound === true
        )
      ).toBe(true)
    } finally {
      unsub()
    }
  })

  it('preserves prefix messages and injects <rewind_context> without polluting messages.json on mid-session rewind', async () => {
    const dataRoot = makeTempDir('patchbay-rewind-mid-data-')
    const projectRoot = makeTempDir('patchbay-rewind-mid-proj-')
    const agyMock = createMockAdapter('agy')
    const codexMock = createMockAdapter('codex')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Demo', rootPath: projectRoot })
    const session = core.createSession({ projectId: project.id, engine: 'codex', title: 'Mid Rewind' })

    await core.sendPrompt({ sessionId: session.id, text: '第 1 轮上下文' })
    await core.sendPrompt({ sessionId: session.id, text: '第 2 轮待修改提问' })
    await core.sendPrompt({ sessionId: session.id, text: '第 3 轮废弃提问' })

    const beforeMsgs = core.getSessionMessages(session.id)
    expect(beforeMsgs).toHaveLength(6)
    const secondUserMsg = beforeMsgs[2]!
    expect(secondUserMsg.content).toBe('第 2 轮待修改提问')

    await core.sendPrompt({
      sessionId: session.id,
      text: '第 2 轮修改后的新提问',
      rewindFromMessageId: secondUserMsg.id
    })

    expect(codexMock.closedSessions).toContain(session.id)
    const rewindPromptCall = codexMock.receivedPrompts[3]!
    expect(rewindPromptCall.externalSessionId).toBeNull()
    expect(rewindPromptCall.text).toContain('<rewind_context>')
    expect(rewindPromptCall.text).toContain('第 1 轮上下文')
    expect(rewindPromptCall.text).toContain('Reply #1')
    expect(rewindPromptCall.text).not.toContain('第 2 轮待修改提问')
    expect(rewindPromptCall.text).not.toContain('第 3 轮废弃提问')
    expect(rewindPromptCall.text).toContain('第 2 轮修改后的新提问')

    const afterMsgs = core.getSessionMessages(session.id)
    expect(afterMsgs).toHaveLength(4)
    expect(afterMsgs.map((m) => m.content)).toEqual([
      '第 1 轮上下文',
      'Reply #1',
      '第 2 轮修改后的新提问',
      'Reply #4'
    ])
  })

  it('rejects invalid or assistant rewindFromMessageId and missing staged attachment without mutating history', async () => {
    const dataRoot = makeTempDir('patchbay-rewind-err-data-')
    const projectRoot = makeTempDir('patchbay-rewind-err-proj-')
    const agyMock = createMockAdapter('agy')
    const codexMock = createMockAdapter('codex')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Demo', rootPath: projectRoot })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'Error Guards' })
    await core.sendPrompt({ sessionId: session.id, text: '初始问题' })

    const msgs = core.getSessionMessages(session.id)
    const userMsg = msgs[0]!
    const assistantMsg = msgs[1]!

    await expect(
      core.sendPrompt({
        sessionId: session.id,
        text: '重发',
        rewindFromMessageId: 'non-existent-id'
      })
    ).rejects.toThrow('未找到要编辑重发的历史消息')

    await expect(
      core.sendPrompt({
        sessionId: session.id,
        text: '重发',
        rewindFromMessageId: assistantMsg.id
      })
    ).rejects.toThrow('仅支持从用户消息节点编辑重发')

    const missingAttachment: StagedAttachment = {
      id: 'missing-att',
      fileName: 'expired.png',
      mimeType: 'image/png',
      absPath: path.join(core.paths.sessionTmpDir(session.id), 'does-not-exist.png'),
      size: 123
    }
    await expect(
      core.sendPrompt({
        sessionId: session.id,
        text: '带失效附件重发',
        attachments: [missingAttachment],
        rewindFromMessageId: userMsg.id
      })
    ).rejects.toThrow('已失效或被清理')

    // History remains completely intact after rejected attempts
    expect(core.getSessionMessages(session.id)).toHaveLength(2)
  })
})

describe('chatStoreFactory optimistic rewind & rollback', () => {
  it('optimistically truncates chat messages on rewind send, rolls back on error, and reloads on messagesRewound event', async () => {
    const m0: ChatMessage = {
      id: 'm0',
      sessionId: 's1',
      role: 'user',
      content: 'Q1',
      createdAt: 100
    }
    const m1: ChatMessage = {
      id: 'm1',
      sessionId: 's1',
      role: 'assistant',
      content: 'A1',
      createdAt: 110
    }
    const m2: ChatMessage = {
      id: 'm2',
      sessionId: 's1',
      role: 'user',
      content: 'Q2',
      createdAt: 120
    }
    const m3: ChatMessage = {
      id: 'm3',
      sessionId: 's1',
      role: 'assistant',
      content: 'A2',
      createdAt: 130
    }

    let persisted: ChatMessage[] = [m0, m1, m2, m3]
    let failNext = true
    const sendPromptMock = vi.fn(async (input: { text: string; rewindFromMessageId?: string }) => {
      if (failNext) {
        throw new Error('模拟失败')
      }
      if (input.rewindFromMessageId === 'm2') {
        persisted = [
          m0,
          m1,
          { id: 'm2-new', sessionId: 's1', role: 'user', content: input.text, createdAt: 200 }
        ]
      }
    })
    const getSessionMessagesMock = vi.fn(async () => persisted)
    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: getSessionMessagesMock,
        getSessionRuntime: vi.fn(async () => ({
          sessionId: 's1',
          running: false,
          compacting: false,
          resuming: false,
          activeTurn: null,
          pendingApprovals: [],
          models: [],
          rateLimit: undefined,
          recoverableError: null,
          stalled: null,
          latestSeq: 0
        })),
        getSessionUsageSummary: vi.fn(async () => ({
          sessionId: 's1',
          turnCount: 2,
          inputTokens: 100,
          outputTokens: 50,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          latestContextUsed: 150,
          latestContextWindow: 200_000,
          cacheHitRate: 0
        })),
        sendPrompt: sendPromptMock,
        setSessionMode: vi.fn(async () => ({} as never)),
        respondApproval: vi.fn(async () => {}),
        abortTurn: vi.fn(async () => {}),
        resumeSession: vi.fn(async () => ({} as never)),
        triggerCompact: vi.fn(async () => {})
      },
      refreshWorkspace: vi.fn(async () => {})
    }

    const store = createChatStore(deps)
    await store.getState().loadSession('s1')
    expect(store.getState().messagesBySession['s1']).toHaveLength(4)

    // 1. Failed rewind restores previous messages cleanly
    const failedOk = await store.getState().sendPrompt({
      sessionId: 's1',
      text: 'Q2 edited',
      rewindFromMessageId: 'm2'
    })
    expect(failedOk).toBe(false)
    expect(store.getState().messagesBySession['s1']?.map((m) => m.id)).toEqual([
      'm0',
      'm1',
      'm2',
      'm3'
    ])

    // 2. Successful rewind truncates m2 & m3 immediately and reconciles with backend
    failNext = false
    const ok = await store.getState().sendPrompt({
      sessionId: 's1',
      text: 'Q2 edited',
      rewindFromMessageId: 'm2'
    })
    expect(ok).toBe(true)
    expect(store.getState().messagesBySession['s1']?.map((m) => m.content)).toEqual([
      'Q1',
      'A1',
      'Q2 edited'
    ])

    // 3. Another window receiving session.meta(messagesRewound) triggers loadSession reload
    const callsBefore = getSessionMessagesMock.mock.calls.length
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 10,
      timestamp: Date.now(),
      event: { type: 'session.meta', messagesRewound: true }
    })
    expect(getSessionMessagesMock.mock.calls.length).toBe(callsBefore + 1)
  })
})

describe('composerHelpers attachment reuse & edit-resend stats', () => {
  it('clones reused attachments with fresh IDs and replaces session attachments while pruning orphan previews', () => {
    const imgAtt: StagedAttachment = {
      id: 'orig-img-1',
      fileName: 'ui.png',
      mimeType: 'image/png',
      absPath: '/tmp/s1/ui.png',
      size: 512
    }
    const fileAtt: StagedAttachment = {
      id: 'orig-file-2',
      fileName: 'spec.pdf',
      mimeType: 'application/pdf',
      absPath: '/tmp/s1/spec.pdf',
      size: 2048
    }

    const cloned = cloneReusedAttachments([imgAtt, fileAtt], '42')
    expect(cloned).toHaveLength(2)
    expect(cloned[0]!.id).not.toBe(imgAtt.id)
    expect(cloned[0]!.absPath).toBe(imgAtt.absPath)
    expect(cloned[1]!.mimeType).toBe('application/pdf')

    const replaced = replaceSessionAttachmentsAndPreviews(
      {
        s1: [{ ...imgAtt, id: 'stale-draft-id' }],
        s2: [{ ...imgAtt, id: 'other-session-id' }]
      },
      {
        'stale-draft-id': 'data:image/png;base64,STALE',
        'other-session-id': 'data:image/png;base64,OTHER'
      },
      's1',
      cloned,
      { [cloned[0]!.id]: 'data:image/png;base64,REUSED' }
    )

    expect(replaced.filesBySession['s1']).toEqual(cloned)
    expect(replaced.previewUrls['stale-draft-id']).toBeUndefined()
    expect(replaced.previewUrls['other-session-id']).toBe('data:image/png;base64,OTHER')
    expect(replaced.previewUrls[cloned[0]!.id]).toBe('data:image/png;base64,REUSED')
  })

  it('computes cleared message counts only for valid user messages', () => {
    const list: Array<Pick<ChatMessage, 'id' | 'role'>> = [
      { id: 'u1', role: 'user' },
      { id: 'a1', role: 'assistant' },
      { id: 'u2', role: 'user' },
      { id: 'a2', role: 'assistant' }
    ]

    expect(countMessagesClearedByEditResend(list, 'u1')).toEqual({
      targetIndex: 0,
      totalClearedCount: 4,
      followingCount: 3
    })
    expect(countMessagesClearedByEditResend(list, 'u2')).toEqual({
      targetIndex: 2,
      totalClearedCount: 2,
      followingCount: 1
    })
    expect(countMessagesClearedByEditResend(list, 'a1')).toBeNull()
    expect(countMessagesClearedByEditResend(list, 'missing')).toBeNull()
  })

  it('resolves optimistic user message IDs to persisted IDs after abortTurn + loadSession', () => {
    const persisted: Array<Pick<ChatMessage, 'id' | 'role' | 'content'>> = [
      { id: 'u1', role: 'user', content: 'first prompt' },
      { id: 'a1', role: 'assistant', content: 'first reply' },
      { id: 'u2-real', role: 'user', content: 'second prompt' },
      { id: 'a2-cancelled', role: 'assistant', content: 'partial reply' }
    ]

    expect(
      resolveEditResendTargetMessageId(persisted, 'u1', 'optimistic-user-', {
        content: 'first prompt',
        userMessageOrdinal: 0
      })
    ).toBe('u1')

    expect(
      resolveEditResendTargetMessageId(persisted, 'optimistic-user-123', 'optimistic-user-', {
        content: 'second prompt',
        userMessageOrdinal: 1
      })
    ).toBe('u2-real')

    expect(
      resolveEditResendTargetMessageId(persisted, 'optimistic-user-123', 'optimistic-user-', {
        content: 'second prompt',
        userMessageOrdinal: 5
      })
    ).toBe('u2-real')

    expect(
      resolveEditResendTargetMessageId(persisted, 'optimistic-user-123', 'optimistic-user-', {
        content: 'non-existent',
        userMessageOrdinal: 1
      })
    ).toBeNull()
  })
})

describe('RemotePolicyGuard sendPrompt rewindFromMessageId validation', () => {
  it('allows valid rewindFromMessageId and denies empty or non-string rewindFromMessageId', () => {
    const dataRoot = makeTempDir('patchbay-guard-rewind-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    const cfg: RemoteGatewayConfig = {
      enabled: true,
      host: '127.0.0.1',
      port: 39281,
      publicBaseUrl: null,
      allowRemoteTerminal: false,
      allowRemoteDiscard: false,
      forceApprovalForRemote: true,
      allowRemoteExternalIde: false,
      maxActiveConnections: 5
    }

    const ok = guard.evaluateRpc(
      'sendPrompt',
      [{ sessionId: 's1', text: 'edited', rewindFromMessageId: 'msg-1' }],
      cfg,
      'remote-desktop',
      'auto'
    )
    expect(ok.allowed).toBe(true)
    expect((ok.args[0] as Record<string, unknown>).rewindFromMessageId).toBe('msg-1')
    expect((ok.args[0] as Record<string, unknown>).mode).toBe('approve-edits')

    const badEmpty = guard.evaluateRpc(
      'sendPrompt',
      [{ sessionId: 's1', text: 'edited', rewindFromMessageId: '   ' }],
      cfg,
      'remote-desktop',
      'auto'
    )
    expect(badEmpty.allowed).toBe(false)

    const badType = guard.evaluateRpc(
      'sendPrompt',
      [{ sessionId: 's1', text: 'edited', rewindFromMessageId: 123 }],
      cfg,
      'remote-desktop',
      'auto'
    )
    expect(badType.allowed).toBe(false)
  })
})
