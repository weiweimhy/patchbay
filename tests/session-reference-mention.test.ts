import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type { ChatMessage, Session } from '@shared/types'
import type { IAgentAdapter } from '@core/adapters/types'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PATCHBAY_HOST_MCP_READ_ONLY_TOOLS } from '@core/mcp/PatchbayHostMcpServer'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  buildReferencedSessionBlock,
  MCP_MESSAGES_TOTAL_BUDGET_CHARS,
  querySessionMessagesForMcp
} from '@core/services/SessionReferenceService'
import { buildAtMentionItems } from '@renderer/utils/composerCompletionHelpers'
import { createFollowUpQueueStore } from '@renderer/utils/followUpQueueStore'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeAdapter(
  engine: 'agy' | 'codex',
  onSendPrompt?: (sessionId: string, text: string) => void
): IAgentAdapter {
  return {
    engine,
    ensureSession: vi.fn(async (params) => `ext-${params.sessionId}`),
    sendPrompt: vi.fn(async (params, callbacks) => {
      onSendPrompt?.(params.sessionId, params.text)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-1' })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '收到' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-1',
        stopReason: 'end_turn'
      })
    }),
    setMode: vi.fn(async () => {}),
    respondApproval: vi.fn(async () => {}),
    abortTurn: vi.fn(async () => {}),
    compactSession: vi.fn(async () => ({ method: 'noop' })),
    closeSession: vi.fn(async () => {}),
    disposeAll: vi.fn(async () => {})
  }
}

async function callHostMcp(
  url: string,
  token: string,
  method: string,
  params?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      ...(params ? { params } : {})
    })
  })
  const body = (await res.json()) as Record<string, unknown>
  return { status: res.status, body }
}

function makeSession(overrides: Partial<Session> & { id: string; projectId: string }): Session {
  return {
    groupId: null,
    title: '测试会话',
    engine: 'codex',
    model: null,
    mode: 'approve-edits',
    status: 'idle',
    pinned: false,
    neverExpire: false,
    sortOrder: 0,
    unread: false,
    tags: [],
    parentSessionId: null,
    handoffPath: null,
    externalSessionId: null,
    createdAt: 1_700_000_000_000,
    lastActiveAt: 1_700_000_000_000,
    archivedAt: null,
    ...overrides
  }
}

function makeMessage(
  overrides: Partial<ChatMessage> & { id: string; sessionId: string; role: ChatMessage['role'] }
): ChatMessage {
  return {
    content: '',
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

afterEach(async () => {
  while (activeCores.length > 0) {
    const core = activeCores.pop()!
    await core.dispose().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('SessionReferenceService — block assembly & MCP deep-read alignment', () => {
  it('injects short sessions completely, filters system messages, and strips base64 images', () => {
    const session = makeSession({
      id: 'sess-short',
      projectId: 'proj-1',
      title: '短对话测试',
      engine: 'codex'
    })
    const messages: ChatMessage[] = [
      makeMessage({
        id: 'm-sys',
        sessionId: session.id,
        role: 'system',
        content: '内部系统卡片不应被注入'
      }),
      makeMessage({
        id: 'm-0',
        sessionId: session.id,
        role: 'user',
        content:
          '请看截图 data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg== 并修复滚动抖动'
      }),
      makeMessage({
        id: 'm-1',
        sessionId: session.id,
        role: 'assistant',
        thinking: '这里是私有思考链不应注入',
        content: '已定位原因是 ResizeObserver 反复触发高度重算，已修复。'
      })
    ]

    const { block, needsDeepReadHint } = buildReferencedSessionBlock({
      session,
      projectName: 'patchbay',
      messages,
      diffs: [
        {
          relPath: 'src/renderer/components/CodeMirrorDiffView.tsx',
          status: 'modified',
          hasBaseline: true,
          externalConflict: false,
          hunkCount: 1,
          addedLineCount: 5,
          removedLineCount: 2,
          updatedAt: 1_700_000_000_000
        }
      ]
    })

    expect(needsDeepReadHint).toBe(false)
    expect(block).toContain('已完整注入全部 2 条对话消息')
    expect(block).toContain('[image]')
    expect(block).not.toContain('iVBORw0KGgoAAAANSUhEUg')
    expect(block).not.toContain('内部系统卡片不应被注入')
    expect(block).not.toContain('这里是私有思考链不应注入')
    expect(block).toContain('CodeMirrorDiffView.tsx (modified)')
  })

  it('folds middle turns of long sessions with an index whose offsets align 1:1 with querySessionMessagesForMcp', () => {
    const session = makeSession({
      id: 'sess-long',
      projectId: 'proj-1',
      title: '长对话架构排障',
      engine: 'agy'
    })
    const messages: ChatMessage[] = [
      makeMessage({
        id: 'sys-0',
        sessionId: session.id,
        role: 'system',
        content: 'system noise'
      })
    ]
    for (let turn = 0; turn < 10; turn++) {
      messages.push(
        makeMessage({
          id: `u-${turn}`,
          sessionId: session.id,
          role: 'user',
          content: `第 ${turn + 1} 轮问题：${turn === 3 ? '请分析方案 A 被否决的 timeout 根因 ' : ''}${'详'.repeat(120)}`
        }),
        makeMessage({
          id: `a-${turn}`,
          sessionId: session.id,
          role: 'assistant',
          content: `第 ${turn + 1} 轮结论：${turn === 3 ? '方案 A 因为锁竞争导致 timeout，因此改用方案 B ' : ''}${'答'.repeat(140)}`,
          toolCalls:
            turn === 3
              ? [
                  {
                    callId: 'tc-1',
                    name: 'run_command',
                    argsPreview: 'npm run test:run',
                    status: 'error',
                    outputPreview: 'TimeoutError: lock wait exceeded 5000ms'
                  }
                ]
              : undefined
        })
      )
    }

    const { block, needsDeepReadHint } = buildReferencedSessionBlock({
      session,
      projectName: 'patchbay',
      messages,
      budgetChars: 2_600
    })

    expect(needsDeepReadHint).toBe(true)
    expect(block).toContain('<omitted_turns_index>')
    // Turn 4 (0-based turn index 3) corresponds to canonical msg #6-#7 (offset=6, limit=2)
    expect(block).toContain('msg #6-7 (offset=6, limit=2)')
    expect(block).toContain('方案 A 被否决')

    // Verify MCP offset=6, limit=2 fetches the EXACT same turn
    const byOffset = querySessionMessagesForMcp(messages, {
      offset: 6,
      limit: 2,
      includeToolSummaries: true
    })
    expect(byOffset.totalMessages).toBe(20)
    expect(byOffset.returnedCount).toBe(2)
    expect(byOffset.messages[0]?.index).toBe(6)
    expect(byOffset.messages[0]?.content).toContain('第 4 轮问题')
    expect(byOffset.messages[1]?.index).toBe(7)
    expect(byOffset.messages[1]?.content).toContain('方案 A 因为锁竞争')
    expect(byOffset.messages[1]?.toolCalls?.[0]?.outputPreview).toContain('TimeoutError')

    // Verify keyword search finds the exact turn without scanning pages
    const byQuery = querySessionMessagesForMcp(messages, {
      query: 'timeout 方案'
    })
    expect(byQuery.matchedMessages).toBe(2)
    expect(byQuery.messages.map((m) => m.index)).toEqual([6, 7])
  })

  it('bounds MCP get_session_messages total payload budget when includeToolSummaries is true', () => {
    const messages: ChatMessage[] = []
    for (let i = 0; i < 8; i++) {
      messages.push(
        makeMessage({
          id: `tool-msg-${i}`,
          sessionId: 'sess-tools',
          role: 'assistant',
          content: `第 ${i} 条摘要`,
          toolCalls: Array.from({ length: 15 }, (_, tcIdx) => ({
            callId: `tc-${i}-${tcIdx}`,
            name: 'run_command',
            argsPreview: `cmd-${tcIdx} ${'a'.repeat(220)}`,
            status: 'done' as const,
            outputPreview: `out-${tcIdx} ${'o'.repeat(380)}`
          }))
        })
      )
    }

    const res = querySessionMessagesForMcp(messages, {
      offset: 0,
      limit: 8,
      includeToolSummaries: true
    })

    expect(res.truncatedByTotalBudget).toBe(true)
    expect(res.returnedCount).toBeLessThan(8)
    expect(res.hasMore).toBe(true)
    const serializedLen = JSON.stringify(res.messages).length
    // Must stay tightly bounded near MCP_MESSAGES_TOTAL_BUDGET_CHARS instead of exploding to 250KB+
    expect(serializedLen).toBeLessThan(MCP_MESSAGES_TOTAL_BUDGET_CHARS + 4_000)

    // Per-message 20-tool cap alone must NOT falsely set truncatedByTotalBudget when well under total budget
    const smallManyTools = querySessionMessagesForMcp(
      [
        makeMessage({
          id: 'small-21-tools',
          sessionId: 'sess-tools',
          role: 'assistant',
          content: '短回复',
          toolCalls: Array.from({ length: 21 }, (_, idx) => ({
            callId: `small-${idx}`,
            name: 'read_file',
            argsPreview: `a${idx}.ts`,
            status: 'done' as const,
            outputPreview: 'ok'
          }))
        })
      ],
      { offset: 0, limit: 5, includeToolSummaries: true }
    )
    expect(smallManyTools.messages[0]?.toolCalls).toHaveLength(20)
    expect(smallManyTools.truncatedByTotalBudget).toBe(false)
  })
})

describe('PatchbayCore & Host MCP end-to-end @session reference flow', () => {
  it('injects referenced session context into outbound prompt while persisting clean user text + metadata, and serves get_session_messages over MCP', async () => {
    const dataRoot = makeTempDir('patchbay-ref-data-')
    const projADir = makeTempDir('patchbay-ref-proj-a-')
    const projBDir = makeTempDir('patchbay-ref-proj-b-')
    const outboundPrompts: Array<{ sessionId: string; text: string }> = []

    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: createFakeAdapter('agy', (sid, text) => outboundPrompts.push({ sessionId: sid, text })),
        codex: createFakeAdapter('codex', (sid, text) =>
          outboundPrompts.push({ sessionId: sid, text })
        )
      }
    })
    activeCores.push(core)

    const projA = core.createProject({ name: 'ProjectAlpha', rootPath: projADir })
    const projB = core.createProject({ name: 'ProjectBeta', rootPath: projBDir })

    const sourceCodex = core.createSession({
      projectId: projB.id,
      title: '调研 OAuth 回调问题',
      engine: 'codex'
    })
    core.messageStore.appendMessage(sourceCodex.id, {
      id: 'src-u1',
      sessionId: sourceCodex.id,
      role: 'user',
      content: 'OAuth 回调报 state mismatch 怎么修？',
      createdAt: Date.now() - 20_000
    })
    core.messageStore.appendMessage(sourceCodex.id, {
      id: 'src-a1',
      sessionId: sourceCodex.id,
      role: 'assistant',
      content: '根因是 callback URL 尾部斜杠不一致，统一规范化后解决。',
      createdAt: Date.now() - 10_000
    })

    // Hidden side-chat session must be filtered out both in prompt injection and MCP
    const sideChat = core.createSession({
      projectId: projA.id,
      title: '内部侧聊',
      engine: 'agy'
    })
    core.updateSession(sideChat.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })

    const targetAgy = core.createSession({
      projectId: projA.id,
      title: '主任务会话',
      engine: 'agy',
      mode: 'read-only'
    })

    await core.sendPrompt({
      sessionId: targetAgy.id,
      text: '参考那个 OAuth 排查结论帮我检查当前项目。',
      referencedSessionIds: [
        sourceCodex.id,
        sourceCodex.id, // duplicate should be deduped
        targetAgy.id, // self-reference should be ignored
        sideChat.id, // internal side-chat should be ignored
        'missing-session-id'
      ]
    })

    // 1. Outbound prompt contains injected cross-project / cross-engine session context
    expect(outboundPrompts).toHaveLength(1)
    expect(outboundPrompts[0]?.text).toContain('[Patchbay 引用对话上下文]')
    expect(outboundPrompts[0]?.text).toContain('调研 OAuth 回调问题')
    expect(outboundPrompts[0]?.text).toContain('callback URL 尾部斜杠不一致')
    expect(outboundPrompts[0]?.text).toContain('[用户当前指令]')
    expect(outboundPrompts[0]?.text).not.toContain('内部侧聊')

    // 2. Persisted user message keeps clean content + structured referencedSessions metadata
    const persisted = core.getSessionMessages(targetAgy.id)
    const userMsg = persisted.find((m) => m.role === 'user')
    expect(userMsg?.content).toBe('参考那个 OAuth 排查结论帮我检查当前项目。')
    expect(userMsg?.referencedSessions).toEqual([
      {
        sessionId: sourceCodex.id,
        title: '调研 OAuth 回调问题',
        engine: 'codex',
        projectId: projB.id,
        projectName: 'ProjectBeta'
      }
    ])

    // 3. Host MCP exposes `get_session_messages` as read-only and works even for read-only calling sessions
    expect(PATCHBAY_HOST_MCP_READ_ONLY_TOOLS.has('get_session_messages')).toBe(true)
    const endpoint = await core.hostMcp.issueSessionEndpoint(targetAgy.id)
    expect(endpoint).not.toBeNull()

    const listRes = await callHostMcp(endpoint!.url, endpoint!.token, 'tools/list')
    const toolNames = (
      (listRes.body.result as { tools: Array<{ name: string }> }).tools ?? []
    ).map((t) => t.name)
    expect(toolNames).toContain('get_session_messages')

    const readRes = await callHostMcp(endpoint!.url, endpoint!.token, 'tools/call', {
      name: 'get_session_messages',
      arguments: { sessionId: sourceCodex.id, offset: 0, limit: 5 }
    })
    const toolResult = readRes.body.result as {
      isError: boolean
      content: Array<{ text: string }>
    }
    expect(toolResult.isError).toBe(false)
    const parsed = JSON.parse(toolResult.content[0]!.text) as {
      ok: boolean
      totalMessages: number
      messages: Array<{ index: number; role: string; content: string }>
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.totalMessages).toBe(2)
    expect(parsed.messages[1]?.content).toContain('尾部斜杠不一致')

    // 4. Internal side-chat cannot be read via MCP
    const hiddenRes = await callHostMcp(endpoint!.url, endpoint!.token, 'tools/call', {
      name: 'get_session_messages',
      arguments: { sessionId: sideChat.id }
    })
    const hiddenResult = hiddenRes.body.result as { isError: boolean }
    expect(hiddenResult.isError).toBe(true)
  })

  it('preserves referencedSessions across retryMessageId fallback and rewindFromMessageId turns', async () => {
    const dataRoot = makeTempDir('patchbay-ref-retry-data-')
    const projDir = makeTempDir('patchbay-ref-retry-proj-')
    const outboundPrompts: string[] = []

    const core = new PatchbayCore({
      dataRoot,
      adapters: {
        agy: createFakeAdapter('agy', (_sid, text) => outboundPrompts.push(text)),
        codex: createFakeAdapter('codex', (_sid, text) => outboundPrompts.push(text))
      }
    })
    activeCores.push(core)

    const proj = core.createProject({ name: 'RetryProj', rootPath: projDir })
    const refSession = core.createSession({
      projectId: proj.id,
      title: '缓存架构结论',
      engine: 'codex'
    })
    core.messageStore.appendMessage(refSession.id, {
      id: 'ref-a1',
      sessionId: refSession.id,
      role: 'assistant',
      content: '采用 LRU + 30s TTL 避免内存膨胀。',
      createdAt: Date.now() - 5_000
    })

    const target = core.createSession({
      projectId: proj.id,
      title: '主实现会话',
      engine: 'agy'
    })

    // First turn with @session reference
    await core.sendPrompt({
      sessionId: target.id,
      text: '按之前的缓存结论实现。',
      referencedSessionIds: [refSession.id]
    })
    const afterFirst = core.getSessionMessages(target.id)
    const firstUser = afterFirst.find((m) => m.role === 'user')!
    expect(firstUser.referencedSessions?.map((r) => r.sessionId)).toEqual([refSession.id])

    // 1. In-place retry without explicitly re-supplying referencedSessionIds must inherit them
    await core.sendPrompt({
      sessionId: target.id,
      text: firstUser.content,
      retryMessageId: firstUser.id
    })
    expect(outboundPrompts).toHaveLength(2)
    expect(outboundPrompts[1]).toContain('[Patchbay 引用对话上下文]')
    expect(outboundPrompts[1]).toContain('LRU + 30s TTL')
    const afterRetry = core.getSessionMessages(target.id)
    const retriedUser = afterRetry.find((m) => m.role === 'user')!
    expect(retriedUser.referencedSessions?.map((r) => r.sessionId)).toEqual([refSession.id])

    // 2. Edit-resend (rewindFromMessageId) with referencedSessionIds injects context cleanly
    await core.sendPrompt({
      sessionId: target.id,
      text: '改为 60s TTL 并按缓存结论实现。',
      rewindFromMessageId: retriedUser.id,
      referencedSessionIds: [refSession.id]
    })
    expect(outboundPrompts).toHaveLength(3)
    expect(outboundPrompts[2]).toContain('[Patchbay 引用对话上下文]')
    expect(outboundPrompts[2]).toContain('改为 60s TTL 并按缓存结论实现。')
    const afterRewind = core.getSessionMessages(target.id)
    const rewoundUser = afterRewind.find((m) => m.role === 'user')!
    expect(rewoundUser.referencedSessions?.map((r) => r.sessionId)).toEqual([refSession.id])
  })
})

describe('Composer @session completion & RemotePolicyGuard validation', () => {
  it('lists recent same-project sessions by default, excludes self/side-chat/already-referenced, and searches cross-project with query', () => {
    const projectNameById = new Map<string, string>([
      ['p1', 'Patchbay'],
      ['p2', 'DocsRepo']
    ])
    const sessions: Session[] = [
      makeSession({ id: 'cur', projectId: 'p1', title: '当前对话', lastActiveAt: 500 }),
      makeSession({
        id: 's1',
        projectId: 'p1',
        title: '重构 Diff 状态机',
        engine: 'codex',
        lastActiveAt: 400
      }),
      makeSession({
        id: 's2',
        projectId: 'p1',
        title: '已选过的对话',
        engine: 'agy',
        lastActiveAt: 350
      }),
      makeSession({
        id: 'side',
        projectId: 'p1',
        title: '侧聊对话',
        tags: [SIDE_CHAT_INTERNAL_TAG],
        lastActiveAt: 450
      }),
      makeSession({
        id: 's3',
        projectId: 'p2',
        title: '跨项目 OAuth 调研',
        engine: 'agy',
        lastActiveAt: 300
      }),
      makeSession({
        id: 'archived',
        projectId: 'p1',
        title: '旧版归档方案',
        archivedAt: 200,
        lastActiveAt: 200
      })
    ]

    // Browse mode (empty query): only active same-project sessions, excluding self/side/already-referenced
    const browseItems = buildAtMentionItems({
      query: '',
      engine: 'agy',
      fileMatches: [],
      sessions,
      currentSessionId: 'cur',
      currentProjectId: 'p1',
      projectNameById,
      alreadyReferencedSessionIds: new Set(['s2'])
    })
    const browseSessions = browseItems.filter((i) => i.kind === 'session')
    expect(browseSessions.map((i) => i.sessionRef?.sessionId)).toEqual(['s1'])

    // Explicit keyword "@对话" floats sessions to the very top and includes cross-project matches
    const explicitItems = buildAtMentionItems({
      query: '对话',
      engine: 'agy',
      fileMatches: [{ relPath: 'src/对话.ts', name: '对话.ts', isDirectory: false }],
      sessions,
      currentSessionId: 'cur',
      currentProjectId: 'p1',
      projectNameById
    })
    expect(explicitItems[0]?.kind).toBe('session')
    expect(explicitItems.some((i) => i.sessionRef?.sessionId === 's3')).toBe(true)

    // Cross-project search matches title + attaches projectName
    const crossItems = buildAtMentionItems({
      query: 'OAuth',
      engine: 'agy',
      fileMatches: [],
      sessions,
      currentSessionId: 'cur',
      currentProjectId: 'p1',
      projectNameById
    })
    expect(crossItems).toHaveLength(1)
    expect(crossItems[0]?.sessionRef).toEqual({
      sessionId: 's3',
      title: '跨项目 OAuth 调研',
      engine: 'agy',
      projectId: 'p2',
      projectName: 'DocsRepo'
    })
  })

  it('validates referencedSessionIds bounds in RemotePolicyGuard', () => {
    const guard = new RemotePolicyGuard(createPatchbayPaths(makeTempDir('patchbay-guard-')))
    const cfg = {
      enabled: true,
      host: '127.0.0.1' as const,
      port: 39123,
      publicBaseUrl: null,
      allowRemoteDiscard: false,
      forceApprovalForRemote: true,
      allowRemoteTerminal: false,
      allowRemoteExternalIde: false,
      maxActiveConnections: 4
    }

    const okRes = guard.evaluateRpc(
      'sendPrompt',
      [{ sessionId: 's1', text: 'hi', referencedSessionIds: ['ref-1', 'ref-2'] }],
      cfg,
      'remote-desktop',
      'approve-edits'
    )
    expect(okRes.allowed).toBe(true)

    const tooMany = guard.evaluateRpc(
      'sendPrompt',
      [
        {
          sessionId: 's1',
          text: 'hi',
          referencedSessionIds: ['1', '2', '3', '4', '5', '6', '7']
        }
      ],
      cfg,
      'remote-desktop',
      'approve-edits'
    )
    expect(tooMany.allowed).toBe(false)

    const invalidType = guard.evaluateRpc(
      'sendPrompt',
      [{ sessionId: 's1', text: 'hi', referencedSessionIds: [''] }],
      cfg,
      'remote-desktop',
      'approve-edits'
    )
    expect(invalidType.allowed).toBe(false)
  })

  it('persists, hydrates, deduplicates, and caps referencedSessions in FollowUpQueueStore', () => {
    const storeMap = new Map<string, string>()
    const memoryStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v)
      },
      removeItem: (k: string) => {
        storeMap.delete(k)
      }
    }

    const queueStore = createFollowUpQueueStore({ storage: memoryStorage })
    const refs = Array.from({ length: 8 }, (_, idx) => ({
      sessionId: idx === 7 ? 'ref-0' : `ref-${idx}`, // duplicate + over 6 cap
      title: `历史对话 ${idx}`,
      engine: (idx % 2 === 0 ? 'agy' : 'codex') as 'agy' | 'codex',
      projectId: 'proj-1',
      projectName: 'Patchbay'
    }))

    // Session-ref-only item with empty text must be accepted
    const { item } = queueStore.getState().enqueue('sess-active', {
      text: '',
      referencedSessions: refs
    })
    expect(item).not.toBeNull()
    expect(item!.referencedSessions).toHaveLength(6)
    expect(item!.referencedSessions!.map((r) => r.sessionId)).toEqual([
      'ref-0',
      'ref-1',
      'ref-2',
      'ref-3',
      'ref-4',
      'ref-5'
    ])

    // Clearing text via updateItemOptions remains valid because referencedSessions is present
    expect(queueStore.getState().updateItemOptions('sess-active', item!.id, { text: '  ' })).toBe(
      true
    )

    // Hydrating a fresh store restores referencedSessions identically
    const rehydrated = createFollowUpQueueStore({ storage: memoryStorage })
    const restoredItems = rehydrated.getState().itemsBySession['sess-active'] ?? []
    expect(restoredItems).toHaveLength(1)
    expect(restoredItems[0]?.referencedSessions?.map((r) => r.sessionId)).toEqual([
      'ref-0',
      'ref-1',
      'ref-2',
      'ref-3',
      'ref-4',
      'ref-5'
    ])
  })
})
