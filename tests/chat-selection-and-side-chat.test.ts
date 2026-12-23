import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Session } from '@shared/types'
import {
  buildQuotePreview,
  composePromptWithQuotes,
  computeSelectionToolbarPosition,
  createChatQuoteItem,
  DEFAULT_QUOTE_FALLBACK_PROMPT,
  deriveSideChatTitle,
  formatQuoteAsMarkdown,
  formatQuoteRoleLabel,
  isSideChatSession,
  MAX_QUOTES_PER_COMPOSER,
  normalizeSelectedChatText,
  SIDE_CHAT_SESSION_TAG,
  stripInternalSessionTags,
  upsertQuoteList
} from '../src/renderer/utils/chatSelectionHelpers'
import {
  collectSidebarTags,
  matchesSidebarSessionFilter,
  selectCrossProjectBoardSessions
} from '../src/renderer/utils/leftSidebarHelpers'
import {
  buildMainSessionLiveStatusQuote,
  createSideChatStore,
  parseBtwCommand,
  SIDE_CHAT_MAX_WIDTH,
  SIDE_CHAT_MIN_WIDTH
} from '../src/renderer/utils/sideChatStore'
import { buildSlashPaletteItems } from '../src/renderer/utils/composerCompletionHelpers'

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: overrides.id ?? 'sess-1',
    projectId: overrides.projectId ?? 'proj-1',
    groupId: null,
    title: overrides.title ?? '主会话',
    engine: overrides.engine ?? 'codex',
    externalSessionId: null,
    model: 'gpt-5',
    mode: 'approve-edits',
    status: overrides.status ?? 'idle',
    unread: overrides.unread ?? false,
    pinned: overrides.pinned ?? false,
    neverExpire: false,
    sortOrder: 0,
    tags: overrides.tags ?? [],
    lastActiveAt: 1000,
    archivedAt: overrides.archivedAt ?? null,
    createdAt: 1000,
    parentSessionId: null,
    handoffPath: null
  }
}

describe('chatSelectionHelpers', () => {
  it('normalizes selected chat text and rejects blank selections', () => {
    expect(normalizeSelectedChatText('   \r\n\t \u200B ')).toBeNull()
    expect(normalizeSelectedChatText('\r\n  第一行  \r\n\r\n\r\n\r\n第二行\u00A0测试  \n\n')).toBe(
      '第一行\n\n第二行 测试'
    )
    const clamped = normalizeSelectedChatText('a'.repeat(50), 20)
    expect(clamped).not.toBeNull()
    expect(clamped!.length).toBeLessThanOrEqual(20)
    expect(clamped!.endsWith('…')).toBe(true)
  })

  it('deduplicates and caps composer quotes cleanly', () => {
    const quotes = Array.from({ length: MAX_QUOTES_PER_COMPOSER + 2 }, (_, idx) =>
      createChatQuoteItem({
        id: `q-${idx}`,
        text: `选中片段 ${idx}`,
        messageId: `m-${idx}`,
        role: 'assistant',
        createdAt: 1000 + idx
      })!
    )

    let list = quotes.slice(0, 3)
    const dup = createChatQuoteItem({
      id: 'q-dup',
      text: '选中片段 0',
      messageId: 'm-0',
      role: 'assistant',
      createdAt: 2000
    })!
    list = upsertQuoteList(list, dup)
    expect(list.map((q) => q.text)).toEqual(['选中片段 1', '选中片段 2', '选中片段 0'])

    for (const q of quotes.slice(3)) {
      list = upsertQuoteList(list, q)
    }
    expect(list).toHaveLength(MAX_QUOTES_PER_COMPOSER)
    expect(list[list.length - 1]!.text).toBe(`选中片段 ${MAX_QUOTES_PER_COMPOSER + 1}`)
  })

  it('formats prose and code quotes as clean Markdown blockquotes and composes prompts', () => {
    const proseQuote = createChatQuoteItem({
      text: '第一段\n\n第二段',
      role: 'assistant'
    })!
    expect(formatQuoteAsMarkdown(proseQuote)).toBe('> 第一段\n>\n> 第二段')

    const codeQuote = createChatQuoteItem({
      text: 'const s = ```nested```',
      codeLang: 'ts',
      role: 'assistant'
    })!
    expect(formatQuoteAsMarkdown(codeQuote)).toBe('> ````ts\n> const s = ```nested```\n> ````')
    expect(formatQuoteRoleLabel(codeQuote)).toBe('代码 · ts')
    expect(formatQuoteRoleLabel(proseQuote)).toBe('引用自回复')

    expect(composePromptWithQuotes([proseQuote], '为什么这里会触发竞态？')).toBe(
      '> 第一段\n>\n> 第二段\n\n为什么这里会触发竞态？'
    )
    expect(composePromptWithQuotes([proseQuote], '   ')).toBe(
      `> 第一段\n>\n> 第二段\n\n${DEFAULT_QUOTE_FALLBACK_PROMPT}`
    )
    expect(composePromptWithQuotes([], '直接发送')).toBe('直接发送')
  })

  it('computes floating selection toolbar coordinates with top flip and horizontal clamp', () => {
    const container = { top: 100, left: 200, width: 600, height: 500 }
    const toolbar = { width: 296, height: 36 }

    const above = computeSelectionToolbarPosition(
      { top: 260, bottom: 280, left: 450, right: 550, width: 100, height: 20 },
      container,
      toolbar
    )
    expect(above.placement).toBe('above')
    expect(above.top).toBe(260 - 100 - 36 - 10)
    expect(above.left).toBe(Math.round(450 - 200 + 50 - 296 / 2))

    // Near top edge -> flips below selection
    const nearTop = computeSelectionToolbarPosition(
      { top: 112, bottom: 132, left: 210, right: 250, width: 40, height: 20 },
      container,
      toolbar,
      { topSafeInset: 20 }
    )
    expect(nearTop.placement).toBe('below')
    expect(nearTop.top).toBe(132 - 100 + 10)
    expect(nearTop.left).toBe(10) // clamped to left padding

    // Near right edge -> clamped inside right boundary
    const nearRight = computeSelectionToolbarPosition(
      { top: 300, bottom: 320, left: 760, right: 790, width: 30, height: 20 },
      container,
      toolbar
    )
    expect(nearRight.left).toBe(600 - 296 - 10)
  })

  it('derives concise side-chat titles and previews', () => {
    expect(buildQuotePreview('hello\n   world')).toBe('hello world')
    expect(deriveSideChatTitle('主对话', '选中文本', '帮我解释下这个状态机')).toBe(
      '侧边提问 · 帮我解释下这个状态机'
    )
    expect(
      deriveSideChatTitle('主对话', '这是一段明显超过二十六个字符限制的长引用文案用来验证截断省略号效果')
    ).toMatch(/^侧边提问 · .+…$/)
  })
})

describe('side-chat session visibility filtering', () => {
  it('hides unpromoted side-chat sessions from sidebar filters, board, and tags until promoted', () => {
    const main = makeSession({ id: 'main-1', tags: ['frontend'], status: 'running' })
    const side = makeSession({
      id: 'side-1',
      title: '侧边提问 · 解释状态机',
      tags: [SIDE_CHAT_SESSION_TAG, 'extra'],
      status: 'running',
      pinned: true
    })

    expect(isSideChatSession(side)).toBe(true)
    expect(isSideChatSession(main)).toBe(false)
    expect(stripInternalSessionTags(side.tags)).toEqual(['extra'])

    expect(
      matchesSidebarSessionFilter(side, {
        showArchived: true,
        activeTagFilter: null,
        searchQuery: ''
      })
    ).toBe(false)

    expect(selectCrossProjectBoardSessions([main, side]).map((s) => s.id)).toEqual(['main-1'])
    expect(collectSidebarTags([main, side], true)).toEqual(['frontend'])

    const promoted = { ...side, tags: stripInternalSessionTags(side.tags) }
    expect(isSideChatSession(promoted)).toBe(false)
    expect(
      matchesSidebarSessionFilter(promoted, {
        showArchived: false,
        activeTagFilter: null,
        searchQuery: ''
      })
    ).toBe(true)
    expect(selectCrossProjectBoardSessions([main, promoted]).map((s) => s.id)).toEqual([
      'main-1',
      'side-1'
    ])
  })
})

describe('sideChatStore', () => {
  it('manages per-session side chats, quotes, bindings, width clamping, and session pruning', () => {
    const store = createSideChatStore({ persist: false })
    const q1 = createChatQuoteItem({
      id: 'q1',
      text: '重点代码段',
      messageId: 'msg-10',
      role: 'assistant'
    })!

    store.getState().openWithQuote('main-1', q1)
    let thread = store.getState().byMainSession['main-1']
    expect(thread?.open).toBe(true)
    expect(thread?.quotes).toHaveLength(1)
    expect(thread?.sourceMessageId).toBe('msg-10')
    expect(thread?.mode).toBe('read-only')

    store.getState().bindSideSession('main-1', 'side-1', 4, 'read-only')
    store.getState().setMode('main-1', 'approve-edits')
    thread = store.getState().byMainSession['main-1']
    expect(thread?.sideSessionId).toBe('side-1')
    expect(thread?.baseMessageCount).toBe(4)
    expect(thread?.mode).toBe('approve-edits')

    // Prune deleted side session while keeping main session thread entry
    store.getState().pruneMissingSessions(new Set(['main-1']))
    thread = store.getState().byMainSession['main-1']
    expect(thread?.sideSessionId).toBeNull()
    expect(thread?.baseMessageCount).toBe(0)

    // Width clamping
    store.getState().setDrawerWidth(100)
    expect(store.getState().drawerWidth).toBe(SIDE_CHAT_MIN_WIDTH)
    store.getState().setDrawerWidth(999)
    expect(store.getState().drawerWidth).toBe(SIDE_CHAT_MAX_WIDTH)

    // Reset thread preserves open state when requested
    store.getState().resetThread('main-1', { keepOpen: true })
    thread = store.getState().byMainSession['main-1']
    expect(thread?.open).toBe(true)
    expect(thread?.quotes).toHaveLength(0)
    expect(thread?.draft).toBe('')
  })

  it('parses /btw commands cleanly and opens side-chat drawer with auto-prompt without queueing', () => {
    expect(parseBtwCommand('/btw 现在状态')).toEqual({ question: '现在状态' })
    expect(parseBtwCommand('  /BTW\n第一行\n第二行  ')).toEqual({
      question: '第一行\n第二行'
    })
    expect(parseBtwCommand('/btw')).toEqual({ question: '' })
    expect(parseBtwCommand('/btw   ')).toEqual({ question: '' })
    expect(parseBtwCommand('/btw2 测试')).toBeNull()
    expect(parseBtwCommand('顺便 /btw 问一下')).toBeNull()
    expect(parseBtwCommand('')).toBeNull()

    const store = createSideChatStore({ persist: false })

    // Bare /btw opens the right-side drawer without dispatching an empty prompt
    store.getState().openWithBtw('main-1', { question: '' })
    let thread = store.getState().byMainSession['main-1']
    expect(thread?.open).toBe(true)
    expect(thread?.pendingAutoPrompt).toBeNull()

    // `/btw 现在状态` with live status quote sets pendingAutoPrompt in read-only mode
    const liveQuote = buildMainSessionLiveStatusQuote(
      {
        focus: '正在读取任务日志',
        toolCalls: [
          { name: 'read_file', status: 'running', argsPreview: 'tasks/task-11.log' }
        ],
        text: '已经检查到第一步'
      },
      { isSending: true }
    )
    expect(liveQuote).not.toBeNull()
    expect(liveQuote?.text).toContain('主会话实时运行状态快照')
    expect(liveQuote?.text).toContain('read_file(running)')

    store.getState().openWithBtw('main-1', {
      question: '现在状态',
      quotes: liveQuote ? [liveQuote] : []
    })
    thread = store.getState().byMainSession['main-1']
    expect(thread?.open).toBe(true)
    expect(thread?.mode).toBe('read-only')
    expect(thread?.quotes).toHaveLength(1)
    expect(thread?.pendingAutoPrompt).toEqual({
      text: '现在状态',
      mode: 'read-only'
    })

    // Existing side session preserves its user-chosen mode on subsequent /btw
    store.getState().bindSideSession('main-1', 'side-1', 3, 'approve-edits')
    store.getState().consumePendingAutoPrompt('main-1')
    store.getState().openWithBtw('main-1', { question: '再确认一下' })
    thread = store.getState().byMainSession['main-1']
    expect(thread?.pendingAutoPrompt).toEqual({
      text: '再确认一下',
      mode: 'approve-edits'
    })
  })

  it('registers /btw as an insertable cross-engine workbench slash command and deduplicates agy:btw', () => {
    const items = buildSlashPaletteItems({
      query: 'btw',
      engine: 'agy',
      workbenchCommands: [
        {
          id: 'btw',
          command: '/btw',
          label: '右侧侧聊插问',
          description: '在右侧侧聊窗口直接旁路提问，不打断主线且不走插队',
          keywords: ['btw', '插问', '侧聊'],
          action: 'insert',
          insertText: '/btw ',
          badge: '侧聊',
          badgeTone: 'info'
        }
      ],
      catalog: {
        engine: 'agy',
        commands: [
          {
            id: 'agy:btw',
            name: 'btw',
            label: '临时插问',
            description: 'duplicate engine entry',
            category: 'engine',
            source: 'agy-builtin',
            insertPrefix: '/'
          }
        ],
        skills: [],
        rules: [],
        fetchedAt: Date.now()
      }
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'wb:btw',
      command: '/btw',
      action: 'insert',
      insertText: '/btw ',
      badge: '侧聊'
    })
  })

  it('surfaces warnings, root-cause anomalies, pending questions, and empty-reply retry controls in SideChatDrawer', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/SideChatDrawer.tsx'),
      'utf8'
    )
    expect(src).toContain('analyzeFailedOrRateLimitedTurn')
    expect(src).toContain('filterWarningsDedupedWithRootCause')
    expect(src).toContain('msg-root-cause-banner')
    expect(src).toContain('msg-warnings-box')
    expect(src).toContain('extractMessageQuestions')
    expect(src).toContain('AgentQuestionSummary')
    expect(src).toContain('AgentQuestionDock')
    expect(src).toContain('side-empty-reply-card')
    expect(src).toContain('retryMessageId')
    expect(src).toContain('切至审批重试')
    expect(src).toContain('side-tool-preview')
  })
})
