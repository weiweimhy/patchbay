import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatMessage, Session, SessionRuntimeState, SessionUsageSummary } from '@shared/types'
import {
  CHAT_MESSAGES_BASE_PADDING_BOTTOM,
  computeChatBottomSpacerHeight,
  findLatestTurnStartIndex,
  MAX_SCROLL_ANCHOR_SESSIONS,
  SessionScrollAnchorCache,
  searchChatMessages,
  shouldCaptureChatSearchShortcut,
  stepChatSearchIndex,
  updateExpandedCodeBlockMap
} from '@renderer/utils/chatPaneHelpers'
import { createChatStore, type ChatStoreDeps } from '@renderer/utils/chatStoreFactory'
import {
  CODE_BLOCK_COLLAPSE_LINES,
  hasUnclosedTrailingFence,
  renderSafeMarkdownHtml
} from '@renderer/utils/safeMarkdown'
import { readChatPaneSource } from './helpers/readComponentBundle'
import { readRendererStyles } from './helpers/readRendererStyles'

function makeSession(sessionId: string): Session {
  return {
    id: sessionId,
    projectId: 'p1',
    groupId: null,
    title: 'Test',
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
    lastActiveAt: 1,
    archivedAt: null,
    createdAt: 1,
    parentSessionId: null,
    handoffPath: null
  }
}

function makeUsage(sessionId: string): SessionUsageSummary {
  return {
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
  }
}

function makeRuntime(
  sessionId: string,
  overrides?: Partial<SessionRuntimeState>
): SessionRuntimeState {
  return {
    sessionId,
    models: [],
    pendingApprovals: [],
    recoverableError: null,
    ...overrides
  }
}

function createDeferred<T>() {
  let resolve!: (val: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('P6.3 chatStoreFactory: loadSession seq guard, error cleanup & optimistic preservation', () => {
  it('discards out-of-order stale loadSession responses for the same session', async () => {
    const firstMsgs = createDeferred<ChatMessage[]>()
    const secondMsgs = createDeferred<ChatMessage[]>()
    let callCount = 0

    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => {
          callCount += 1
          return callCount === 1 ? firstMsgs.promise : secondMsgs.promise
        },
        getSessionRuntime: async (sid) => makeRuntime(sid),
        getSessionUsageSummary: async (sid) => makeUsage(sid),
        sendPrompt: async () => {},
        setSessionMode: async (sid) => makeSession(sid),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => makeRuntime(sid),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    const p1 = store.getState().loadSession('s1')
    const p2 = store.getState().loadSession('s1')

    secondMsgs.resolve([
      { id: 'm-new', sessionId: 's1', role: 'assistant', content: 'newer reply', createdAt: 2000 }
    ])
    await p2
    expect(store.getState().messagesBySession['s1']?.map((m) => m.id)).toEqual(['m-new'])

    // Older load resolves later and must be discarded
    firstMsgs.resolve([
      { id: 'm-old', sessionId: 's1', role: 'assistant', content: 'stale reply', createdAt: 1000 }
    ])
    await p1
    expect(store.getState().messagesBySession['s1']?.map((m) => m.id)).toEqual(['m-new'])
  })

  it('invalidates in-flight loadSession when applySnapshotSync arrives', async () => {
    const slowLoad = createDeferred<ChatMessage[]>()
    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => slowLoad.promise,
        getSessionRuntime: async (sid) => makeRuntime(sid),
        getSessionUsageSummary: async (sid) => makeUsage(sid),
        sendPrompt: async () => {},
        setSessionMode: async (sid) => makeSession(sid),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => makeRuntime(sid),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    const inflightLoad = store.getState().loadSession('s1')

    store.getState().applySnapshotSync({
      sessionId: 's1',
      latestSeq: 10,
      hostEpochId: 'epoch-1',
      workspace: {
        projects: [],
        projectGroups: [],
        sessions: [makeSession('s1')],
        sessionGroups: []
      },
      messages: [
        { id: 'snap-1', sessionId: 's1', role: 'assistant', content: 'from snapshot', createdAt: 3000 }
      ],
      runtime: makeRuntime('s1')
    })

    slowLoad.resolve([
      { id: 'stale-1', sessionId: 's1', role: 'assistant', content: 'old load', createdAt: 1000 }
    ])
    await inflightLoad
    expect(store.getState().messagesBySession['s1']?.map((m) => m.id)).toEqual(['snap-1'])
  })

  it('clears recovered backend error on loadSession while preserving local sendPrompt errors', async () => {
    let failSend = false
    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => [],
        getSessionRuntime: async (sid) => makeRuntime(sid, { recoverableError: null }),
        getSessionUsageSummary: async (sid) => makeUsage(sid),
        sendPrompt: async () => {
          if (failSend) throw new Error('local send rejected')
        },
        setSessionMode: async (sid) => makeSession(sid),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => makeRuntime(sid),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    // Simulate a backend error event, then recovery reflected by runtime.recoverableError === null
    store.getState().handleEnvelope({
      sessionId: 's1',
      seq: 1,
      timestamp: 1000,
      event: {
        type: 'error',
        message: 'backend crash',
        code: 'process-exited',
        fatal: true,
        recoverable: true
      }
    })
    expect(store.getState().errorBySession['s1']).toBe('backend crash')

    await store.getState().loadSession('s1')
    expect(store.getState().errorBySession['s1']).toBeNull()

    // Local sendPrompt failure should NOT be wiped by a subsequent loadSession
    failSend = true
    const ok = await store.getState().sendPrompt({ sessionId: 's1', text: 'will fail' })
    expect(ok).toBe(false)
    expect(store.getState().errorBySession['s1']).toBe('local send rejected')

    await store.getState().loadSession('s1')
    expect(store.getState().errorBySession['s1']).toBe('local send rejected')
  })

  it('preserves trailing unpersisted optimistic-user message during sending and deduplicates once persisted', async () => {
    const persisted: ChatMessage[] = [
      { id: 'm0', sessionId: 's1', role: 'user', content: 'previous', createdAt: 1000 }
    ]
    const sendGate = createDeferred<void>()

    const deps: ChatStoreDeps = {
      transport: {
        getSessionMessages: async () => [...persisted],
        getSessionRuntime: async (sid) => makeRuntime(sid),
        getSessionUsageSummary: async (sid) => makeUsage(sid),
        sendPrompt: async (input) => {
          await sendGate.promise
          persisted.push({
            id: 'm1',
            sessionId: input.sessionId,
            role: 'user',
            content: input.text,
            createdAt: Date.now()
          })
        },
        setSessionMode: async (sid) => makeSession(sid),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async (sid) => makeRuntime(sid),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    }

    const store = createChatStore(deps)
    await store.getState().loadSession('s1')
    const sendingPromise = store.getState().sendPrompt({ sessionId: 's1', text: 'pending prompt' })

    // Trigger loadSession while backend has not persisted the user prompt yet
    await store.getState().loadSession('s1')
    const midMsgs = store.getState().messagesBySession['s1'] ?? []
    expect(midMsgs).toHaveLength(2)
    expect(midMsgs[0]?.id).toBe('m0')
    expect(midMsgs[1]?.id.startsWith('optimistic-user-')).toBe(true)
    expect(midMsgs[1]?.content).toBe('pending prompt')

    // Once persisted, loadSession replaces optimistic with persisted without duplication
    sendGate.resolve()
    await sendingPromise
    const finalMsgs = store.getState().messagesBySession['s1'] ?? []
    expect(finalMsgs).toHaveLength(2)
    expect(finalMsgs.map((m) => m.id)).toEqual(['m0', 'm1'])
  })
})

describe('P6.3 safeMarkdown: streaming unclosed fence guard, persisted expansion & lazy images', () => {
  it('accurately detects unclosed trailing GFM fenced code blocks', () => {
    expect(hasUnclosedTrailingFence('')).toBe(false)
    expect(hasUnclosedTrailingFence('plain text')).toBe(false)
    expect(hasUnclosedTrailingFence('```ts\nconst x = 1\n```')).toBe(false)
    expect(hasUnclosedTrailingFence('```ts\nconst x = 1\n')).toBe(true)
    expect(hasUnclosedTrailingFence('~~~python\nprint(1)\n')).toBe(true)
    expect(hasUnclosedTrailingFence('~~~python\nprint(1)\n~~~')).toBe(false)
    // Longer opening fence requires matching or longer closing fence
    expect(hasUnclosedTrailingFence('````md\n```ts\ncode\n```\n')).toBe(true)
    expect(hasUnclosedTrailingFence('````md\n```ts\ncode\n```\n````')).toBe(false)
    // Inline backticks on same line do not open a fenced block
    expect(hasUnclosedTrailingFence('```inline``` text')).toBe(false)
  })

  it('keeps trailing unclosed >24-line code block uncollapsed during streaming while collapsing closed blocks', () => {
    const longLines = Array.from({ length: CODE_BLOCK_COLLAPSE_LINES + 8 }, (_, i) => `line_${i}`).join('\n')
    const streamingUnclosedMd = `\`\`\`ts\n${longLines}`

    // Single-arg default behavior still collapses (backward compatible)
    const defaultHtml = renderSafeMarkdownHtml(streamingUnclosedMd)
    expect(defaultHtml).toContain('is-collapsible is-collapsed')

    // Streaming mode keeps the trailing unclosed block open with no collapse mask
    const streamHtml = renderSafeMarkdownHtml(streamingUnclosedMd, { streaming: true })
    expect(streamHtml).toContain('<div class="md-code-block">')
    expect(streamHtml).not.toContain('is-collapsed')
    expect(streamHtml).not.toContain('data-toggle-code-collapse="1"')

    // Earlier closed >24-line block stays collapsible while trailing unclosed block stays open
    const twoBlocksMd = `\`\`\`js\n${longLines}\n\`\`\`\n\nNext:\n\n\`\`\`ts\n${longLines}`
    const mixedHtml = renderSafeMarkdownHtml(twoBlocksMd, { streaming: true })
    const collapsedMatches = mixedHtml.match(/is-collapsible is-collapsed/g) ?? []
    expect(collapsedMatches).toHaveLength(1)
    expect(mixedHtml).toContain('data-code-index="0"')
    expect(mixedHtml).not.toContain('data-code-index="1"')
  })

  it('restores remembered expanded code block state across virtual remounts and adds loading="lazy" to safe images', () => {
    const longLines = Array.from({ length: CODE_BLOCK_COLLAPSE_LINES + 6 }, (_, i) => `row_${i}`).join('\n')
    const md = `\`\`\`ts\n${longLines}\n\`\`\`\n\n![diagram](https://example.com/chart.png)`

    const expandedHtml = renderSafeMarkdownHtml(md, { expandedCodeBlocks: { 0: true } })
    expect(expandedHtml).toContain('<div class="md-code-block is-collapsible">')
    expect(expandedHtml).not.toContain('is-collapsed')
    expect(expandedHtml).toContain('aria-expanded="true"')
    expect(expandedHtml).toContain(`收起代码（共 ${CODE_BLOCK_COLLAPSE_LINES + 6} 行）`)
    expect(expandedHtml).toContain('<img src="https://example.com/chart.png" alt="diagram" loading="lazy" />')
  })
})

describe('P6.3 in-session search, LRU 20 scroll anchor cache & code block expansion map', () => {
  const sampleMessages: ChatMessage[] = [
    {
      id: 'm1',
      sessionId: 's1',
      role: 'user',
      content: 'Please inspect VirtualList scroll behavior',
      createdAt: 100
    },
    {
      id: 'm2',
      sessionId: 's1',
      role: 'assistant',
      content: 'Looking into the scroll anchor logic.',
      thinking: 'Need to check ResizeObserver compensation carefully',
      toolCalls: [
        {
          callId: 'tc1',
          name: 'read_file_virtual_list',
          argsPreview: '{"Path":"src/useVirtualList.ts"}',
          status: 'done'
        }
      ],
      createdAt: 200
    },
    {
      id: 'm3',
      sessionId: 's1',
      role: 'checkpoint',
      content: '',
      checkpoint: {
        checkpointId: 'cp-01',
        filePath: 'checkpoints/cp-01.md',
        summaryMarkdown: 'Compacted VirtualList notes',
        triggerReason: 'manual',
        createdAt: 300
      },
      createdAt: 300
    }
  ]

  it('searches content, checkpoint summary, optional toolCalls names and thinking case-insensitively', () => {
    expect(searchChatMessages(sampleMessages, '   ')).toEqual([])

    const contentHits = searchChatMessages(sampleMessages, 'virtuallist')
    expect(contentHits).toEqual([
      { messageIndex: 0, messageId: 'm1', matchedFields: ['content'] },
      { messageIndex: 2, messageId: 'm3', matchedFields: ['content'] }
    ])

    const thinkingHits = searchChatMessages(sampleMessages, 'ResizeObserver', {
      includeThinking: true,
      includeToolCalls: false
    })
    expect(thinkingHits).toEqual([
      { messageIndex: 1, messageId: 'm2', matchedFields: ['thinking'] }
    ])
    expect(
      searchChatMessages(sampleMessages, 'ResizeObserver', {
        includeThinking: false,
        includeToolCalls: false
      })
    ).toEqual([])

    const toolHits = searchChatMessages(sampleMessages, 'read_file_virtual_list', {
      includeThinking: false,
      includeToolCalls: true
    })
    expect(toolHits).toEqual([
      { messageIndex: 1, messageId: 'm2', matchedFields: ['toolCalls'] }
    ])
    expect(
      searchChatMessages(sampleMessages, 'read_file_virtual_list', {
        includeThinking: false,
        includeToolCalls: false
      })
    ).toEqual([])
  })

  it('cycles search match indices forward and backward cleanly', () => {
    expect(stepChatSearchIndex(0, 0, 1)).toBe(-1)
    expect(stepChatSearchIndex(-1, 3, 1)).toBe(0)
    expect(stepChatSearchIndex(-1, 3, -1)).toBe(2)
    expect(stepChatSearchIndex(0, 3, 1)).toBe(1)
    expect(stepChatSearchIndex(2, 3, 1)).toBe(0)
    expect(stepChatSearchIndex(0, 3, -1)).toBe(2)
  })

  it('enforces Ctrl+F domain guard outside CodeMirror, terminal, and blocking modals', () => {
    expect(
      shouldCaptureChatSearchShortcut({
        hasActiveSession: true,
        hasBlockingModal: false,
        targetInCodeMirror: false,
        targetInTerminal: false,
        targetInModal: false
      })
    ).toBe(true)

    expect(
      shouldCaptureChatSearchShortcut({
        hasActiveSession: false,
        hasBlockingModal: false,
        targetInCodeMirror: false,
        targetInTerminal: false,
        targetInModal: false
      })
    ).toBe(false)

    expect(
      shouldCaptureChatSearchShortcut({
        hasActiveSession: true,
        hasBlockingModal: false,
        targetInCodeMirror: true,
        targetInTerminal: false,
        targetInModal: false
      })
    ).toBe(false)

    expect(
      shouldCaptureChatSearchShortcut({
        hasActiveSession: true,
        hasBlockingModal: false,
        targetInCodeMirror: false,
        targetInTerminal: true,
        targetInModal: false
      })
    ).toBe(false)

    expect(
      shouldCaptureChatSearchShortcut({
        hasActiveSession: true,
        hasBlockingModal: true,
        targetInCodeMirror: false,
        targetInTerminal: false,
        targetInModal: false
      })
    ).toBe(false)
  })

  it('maintains an LRU-20 scroll anchor cache and evicts the least recently accessed sessions', () => {
    const cache = new SessionScrollAnchorCache()
    expect(MAX_SCROLL_ANCHOR_SESSIONS).toBe(20)

    for (let i = 1; i <= 20; i++) {
      cache.set(`s-${i}`, {
        atBottom: false,
        topMessageId: `msg-${i}`,
        topOffsetPx: i * 5,
        scrollTop: i * 100
      })
    }
    expect(cache.size).toBe(20)

    // Touch s-1 so it becomes most recently used; s-2 becomes oldest
    expect(cache.get('s-1')?.topMessageId).toBe('msg-1')

    cache.set('s-21', {
      atBottom: true,
      topMessageId: null,
      topOffsetPx: 0,
      scrollTop: 5000
    })

    expect(cache.size).toBe(20)
    expect(cache.get('s-2')).toBeUndefined()
    expect(cache.get('s-1')?.topOffsetPx).toBe(5)
    expect(cache.get('s-21')?.atBottom).toBe(true)
  })

  it('bounds remembered code block expansion scopes', () => {
    let map: Record<string, Record<number, boolean>> = {}
    map = updateExpandedCodeBlockMap(map, 'm1', 0, true, 2)
    map = updateExpandedCodeBlockMap(map, 'm2', 1, true, 2)
    map = updateExpandedCodeBlockMap(map, 'm3', 0, true, 2)
    expect(Object.keys(map)).toEqual(['m2', 'm3'])
    expect(map['m2']?.[1]).toBe(true)
  })
})

describe('P6.3 structural wiring regressions', () => {
  const chatPaneEntrySrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
    'utf8'
  )
  const chatPaneSrc = readChatPaneSource()
  const homeStageSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/HomeStage.tsx'),
    'utf8'
  )
  const virtualHookSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/hooks/useVirtualList.ts'),
    'utf8'
  )
  const stylesSrc = readRendererStyles()

  it('wires totalHeight sticky bottom, two-stage scrollToBottom, Ctrl+F search, throttled streaming, and Quick Launcher safeguards', () => {
    const chatPaneEntryBody = chatPaneEntrySrc.slice(
      chatPaneEntrySrc.indexOf('export const ChatPane:')
    )
    expect(chatPaneEntryBody).not.toContain('setInterval')
    const chatPaneBody = chatPaneSrc
    expect(chatPaneBody).toContain('messageRange.totalHeight')
    expect(chatPaneBody).toContain('SessionScrollAnchorCache')
    expect(chatPaneBody).toContain('useThrottledStreamingText')
    expect(chatPaneBody).toContain('shouldCaptureChatSearchShortcut')
    expect(chatPaneBody).toContain('pushModalEscape(() => closeSearch())')
    expect(chatPaneBody).toContain('setPromptText(text, sessionId)')
    expect(homeStageSrc).toContain('onRestoreDraft?.(text, created.id)')
    expect(homeStageSrc).toContain('prevProjectIdRef.current !== nextProjectId')

    expect(virtualHookSrc).toContain('resetScrollTop()')
    expect(virtualHookSrc).toContain('syncScrollNow()')
    expect(virtualHookSrc).toContain('calibrationRafRef')

    expect(stylesSrc).toContain('.md-body img {')
    expect(stylesSrc).toContain('.chat-search-bar {')
    expect(stylesSrc).toContain('.msg-row.is-search-pulse {')
    expect(stylesSrc).toContain('.chat-bottom-spacer {')
    expect(chatPaneBody).toContain('computeChatBottomSpacerHeight')
    expect(chatPaneBody).toContain('className="chat-bottom-spacer"')
  })
})

describe('Chat bottom breathing spacer calculation', () => {
  it('finds the latest user message index and falls back to the final item when no user message exists', () => {
    expect(findLatestTurnStartIndex([])).toBe(-1)
    expect(findLatestTurnStartIndex([{ role: 'system' }, { role: 'assistant' }])).toBe(1)
    expect(
      findLatestTurnStartIndex([
        { role: 'user' },
        { role: 'assistant' },
        { role: 'user' },
        { role: 'assistant' }
      ])
    ).toBe(2)
    expect(
      findLatestTurnStartIndex([
        { role: 'user' },
        { role: 'assistant' },
        { role: 'user' }
      ])
    ).toBe(2)
  })

  it('gives a newly submitted short turn generous breathing space and shrinks 1:1 as the reply grows', () => {
    expect(
      computeChatBottomSpacerHeight({
        viewportHeight: 880,
        latestTurnHeight: 160,
        hasContent: false
      })
    ).toBe(0)
    expect(
      computeChatBottomSpacerHeight({
        viewportHeight: 0,
        latestTurnHeight: 160,
        hasContent: true
      })
    ).toBe(0)

    const shortTurnSpacer = computeChatBottomSpacerHeight({
      viewportHeight: 880,
      latestTurnHeight: 160,
      hasContent: true
    })
    const midTurnSpacer = computeChatBottomSpacerHeight({
      viewportHeight: 880,
      latestTurnHeight: 310,
      hasContent: true
    })
    // 880 * 0.74 = 651; total breathing = 651 - 160 = 491 (flex container has 0 bottom padding)
    expect(shortTurnSpacer).toBe(491 - CHAT_MESSAGES_BASE_PADDING_BOTTOM)
    // Growing turn by +150px reduces spacer by -150px so scrollHeight stays steady
    expect(shortTurnSpacer - midTurnSpacer).toBe(150)
  })

  it('retains a generous scrollable breathing floor on settled long replies and caps it on very short viewports', () => {
    const longReplySpacer = computeChatBottomSpacerHeight({
      viewportHeight: 880,
      latestTurnHeight: 1400,
      hasContent: true
    })
    // 880 * 0.30 = 264 (within 160..280px comfortable floor)
    expect(longReplySpacer).toBe(264 - CHAT_MESSAGES_BASE_PADDING_BOTTOM)

    const tallMonitorSpacer = computeChatBottomSpacerHeight({
      viewportHeight: 1200,
      latestTurnHeight: 1600,
      hasContent: true
    })
    // Capped at 280px on ultra-tall monitors
    expect(tallMonitorSpacer).toBe(280 - CHAT_MESSAGES_BASE_PADDING_BOTTOM)

    const shortViewportSpacer = computeChatBottomSpacerHeight({
      viewportHeight: 240,
      latestTurnHeight: 600,
      hasContent: true
    })
    // 240 * 0.38 = 91 (< 160 min floor); never overwhelms a very short pane
    expect(shortViewportSpacer).toBe(91 - CHAT_MESSAGES_BASE_PADDING_BOTTOM)
  })
})
