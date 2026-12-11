import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/types'
import {
  buildTurnOutline,
  extractTurnOutlineTitle,
  extractTurnReplyPreview,
  filterTurnOutline,
  formatTurnOutlineSmartTime,
  formatTurnOutlineTime,
  isErrorLikeWarning,
  resolveActiveTurnMessageId,
  stepTurnOutlineIndex
} from '@renderer/utils/turnOutline'
import {
  buildAdoptDiskAsBaselineConfirmOptions,
  buildDiffRevertAllConfirmOptions,
  canShowAdoptDiskBaselineAction
} from '@renderer/utils/workbenchHelpers'
import { readChatPaneSource } from './helpers/readComponentBundle'
import { readRendererStyles } from './helpers/readRendererStyles'

function makeMsg(
  partial: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'content'>
): ChatMessage {
  return {
    sessionId: 'sess-1',
    createdAt: 1_700_000_000_000,
    ...partial
  }
}

describe('P7.4 Turn Outline aggregation, filtering & keyboard stepping', () => {
  it('returns empty outline for empty sessions or sessions with no user messages', () => {
    expect(buildTurnOutline([])).toEqual([])
    expect(
      buildTurnOutline([
        makeMsg({ id: 'sys-1', role: 'system', content: 'Handoff context' }),
        makeMsg({
          id: 'cp-0',
          role: 'checkpoint',
          content: 'summary',
          checkpoint: {
            checkpointId: 'ckpt-000',
            filePath: 'checkpoints/ckpt-000.md',
            summaryMarkdown: 'Early summary',
            triggerReason: 'manual',
            createdAt: 1_700_000_000_100
          }
        })
      ])
    ).toEqual([])
  })

  it('extracts concise first-line titles with markdown stripping, truncation & empty/attachment fallbacks', () => {
    expect(extractTurnOutlineTitle('\n\n## 修复 Diff 外部冲突回撤\n第二行补充说明')).toBe(
      '修复 Diff 外部冲突回撤'
    )
    expect(extractTurnOutlineTitle('>   多空格   引用标题')).toBe('多空格 引用标题')
    expect(extractTurnOutlineTitle('- 列表首行任务')).toBe('列表首行任务')
    expect(extractTurnOutlineTitle('   \n  ', 2)).toBe('[附件 ×2]')
    expect(extractTurnOutlineTitle('   ', 0)).toBe('（空白消息）')

    const longPrompt = '这是一个非常长的提问标题'.repeat(10)
    const truncated = extractTurnOutlineTitle(longPrompt, 0, 24)
    expect(truncated.length).toBeLessThanOrEqual(24)
    expect(truncated.endsWith('…')).toBe(true)
  })

  it('aggregates multi-turn messages with mixed tool calls, errors, warnings, and checkpoints', () => {
    const messages: ChatMessage[] = [
      makeMsg({ id: 'sys-handoff', role: 'system', content: '跨引擎交接上下文', createdAt: 1000 }),
      // Turn #1 (index 1): normal reply with 2 successful tool calls + benign config warning
      makeMsg({
        id: 'u-1',
        role: 'user',
        content: '帮我排查虚拟列表滚动锚点问题\n附带说明',
        createdAt: 2000
      }),
      makeMsg({
        id: 'a-1',
        role: 'assistant',
        content: '已定位问题并修复。',
        warnings: ['Deprecated config key experimental_flag ignored'],
        toolCalls: [
          { callId: 'tc-1', name: 'read_file', argsPreview: '{}', status: 'done' },
          { callId: 'tc-2', name: 'edit_file', argsPreview: '{}', status: 'done' }
        ],
        createdAt: 2500
      }),
      // Turn #2 (index 3): has failed tool call + checkpoint
      makeMsg({
        id: 'u-2',
        role: 'user',
        content: '运行测试并压缩上下文',
        attachments: [
          {
            id: 'att-1',
            fileName: 'trace.png',
            absPath: 'C:/tmp/trace.png',
            mimeType: 'image/png',
            size: 1200
          }
        ],
        createdAt: 4000
      }),
      makeMsg({
        id: 'a-2',
        role: 'assistant',
        content: '测试第一次运行失败，正在重试。',
        toolCalls: [
          { callId: 'tc-3', name: 'run_command', argsPreview: 'npm test', status: 'error' },
          { callId: 'tc-4', name: 'run_command', argsPreview: 'npm test', status: 'done' }
        ],
        createdAt: 4500
      }),
      makeMsg({
        id: 'cp-1',
        role: 'checkpoint',
        content: 'Auto compact checkpoint summary',
        checkpoint: {
          checkpointId: 'ckpt-001',
          filePath: 'sessions/s1/checkpoints/ckpt-001.md',
          summaryMarkdown: 'Compacted virtual scroll & test context',
          triggerReason: '超过 70% 上下文阈值',
          createdAt: 4800
        },
        createdAt: 4800
      }),
      // Turn #3 (index 6): aborted turn with error-like warning, no tool calls
      makeMsg({
        id: 'u-3',
        role: 'user',
        content: '继续重构外部冲突护栏',
        createdAt: 6000
      }),
      makeMsg({
        id: 'a-3',
        role: 'assistant',
        content: '部分生成内容',
        warnings: ['本回合已被用户中止，已保留已生成的部分内容。'],
        createdAt: 6200
      })
    ]

    const outline = buildTurnOutline(messages)
    expect(outline).toHaveLength(3)

    expect(outline[0]).toMatchObject({
      turnNumber: 1,
      messageId: 'u-1',
      messageIndex: 1,
      title: '帮我排查虚拟列表滚动锚点问题',
      createdAt: 2000,
      toolCallCount: 2,
      errorToolCallCount: 0,
      warningCount: 1,
      hasWarning: true,
      hasError: false,
      hasCheckpoint: false,
      checkpointCount: 0,
      attachmentCount: 0,
      assistantReplyCount: 1
    })

    expect(outline[1]).toMatchObject({
      turnNumber: 2,
      messageId: 'u-2',
      messageIndex: 3,
      title: '运行测试并压缩上下文',
      createdAt: 4000,
      toolCallCount: 2,
      errorToolCallCount: 1,
      hasError: true,
      hasCheckpoint: true,
      checkpointCount: 1,
      attachmentCount: 1,
      assistantReplyCount: 1
    })

    expect(outline[2]).toMatchObject({
      turnNumber: 3,
      messageId: 'u-3',
      messageIndex: 6,
      title: '继续重构外部冲突护栏',
      createdAt: 6000,
      toolCallCount: 0,
      errorToolCallCount: 0,
      warningCount: 1,
      hasWarning: true,
      hasError: true,
      hasCheckpoint: false
    })

    // Filtering by turn number, prompt keywords, tool name, checkpoint, error, and multi-token AND
    expect(filterTurnOutline(outline, '')).toHaveLength(3)
    expect(filterTurnOutline(outline, '   ')).toHaveLength(3)
    expect(filterTurnOutline(outline, '#2').map((t) => t.messageId)).toEqual(['u-2'])
    expect(filterTurnOutline(outline, '虚拟列表').map((t) => t.messageId)).toEqual(['u-1'])
    expect(filterTurnOutline(outline, 'checkpoint').map((t) => t.messageId)).toEqual(['u-2'])
    expect(filterTurnOutline(outline, '报错').map((t) => t.messageId)).toEqual(['u-2', 'u-3'])
    expect(filterTurnOutline(outline, 'edit_file').map((t) => t.messageId)).toEqual(['u-1'])
    expect(filterTurnOutline(outline, 'trace.png 测试').map((t) => t.messageId)).toEqual(['u-2'])
    expect(filterTurnOutline(outline, '不存在的关键词')).toEqual([])
  })

  it('cycles keyboard highlight indices safely and validates warning/time helpers', () => {
    expect(stepTurnOutlineIndex(0, 0, 1)).toBe(-1)
    expect(stepTurnOutlineIndex(-1, 3, 1)).toBe(0)
    expect(stepTurnOutlineIndex(-1, 3, -1)).toBe(2)
    expect(stepTurnOutlineIndex(0, 3, 1)).toBe(1)
    expect(stepTurnOutlineIndex(2, 3, 1)).toBe(0)
    expect(stepTurnOutlineIndex(0, 3, -1)).toBe(2)

    expect(isErrorLikeWarning('Deprecated config option')).toBe(false)
    expect(isErrorLikeWarning('CLI timeout after 90s')).toBe(true)
    expect(isErrorLikeWarning('工具执行失败')).toBe(true)

    expect(formatTurnOutlineTime(0)).toBe('')
    expect(formatTurnOutlineTime(Number.NaN)).toBe('')
    expect(formatTurnOutlineTime(1_700_000_000_000)).toMatch(/^\d{2}:\d{2}$/)

    // Smart hover-card timestamp: same day -> HH:mm, same year -> M月D日 HH:mm, prior year -> YYYY年M月D日 HH:mm
    const now = new Date(2026, 11, 8, 15, 30).getTime()
    expect(formatTurnOutlineSmartTime(new Date(2026, 11, 8, 11, 2).getTime(), now)).toBe('11:02')
    expect(formatTurnOutlineSmartTime(new Date(2026, 11, 7, 20, 53).getTime(), now)).toBe(
      '12月7日 20:53'
    )
    expect(formatTurnOutlineSmartTime(new Date(2025, 4, 3, 9, 5).getTime(), now)).toBe(
      '2025年5月3日 09:05'
    )
    expect(formatTurnOutlineSmartTime(0, now)).toBe('')
  })

  it('extracts clean reply previews and resolves active turn id from scroll position', () => {
    expect(
      extractTurnReplyPreview('## 结论\n**彻底删掉**旧模板，并保留 [文档](file:///a.md) 与 `code`。')
    ).toBe('结论 彻底删掉旧模板，并保留 文档 与 code。')

    const longReply = '这是一段很长的回复摘要'.repeat(20)
    const clipped = extractTurnReplyPreview(longReply, 40)
    expect(clipped.length).toBeLessThanOrEqual(40)
    expect(clipped.endsWith('…')).toBe(true)

    const outline = buildTurnOutline([
      makeMsg({ id: 'u-1', role: 'user', content: '第一轮提问' }),
      makeMsg({ id: 'a-1', role: 'assistant', content: '第一轮回答' }),
      makeMsg({ id: 'u-2', role: 'user', content: '第二轮提问' }),
      makeMsg({ id: 'a-2', role: 'assistant', content: '第二轮回答' }),
      makeMsg({ id: 'u-3', role: 'user', content: '第三轮提问' })
    ])
    expect(outline[0]?.replyPreview).toBe('第一轮回答')
    expect(outline[1]?.replyPreview).toBe('第二轮回答')
    expect(outline[2]?.replyPreview).toBe('')

    expect(resolveActiveTurnMessageId([], 0, false)).toBeNull()
    expect(resolveActiveTurnMessageId(outline, 0, true)).toBe('u-3')
    expect(resolveActiveTurnMessageId(outline, 0, false)).toBe('u-1')
    expect(resolveActiveTurnMessageId(outline, 1, false)).toBe('u-1')
    expect(resolveActiveTurnMessageId(outline, 2, false)).toBe('u-2')
    expect(resolveActiveTurnMessageId(outline, 3, false)).toBe('u-2')
    expect(resolveActiveTurnMessageId(outline, 4, false)).toBe('u-3')
  })
})

describe('P7.4 CodeMirrorDiffView external conflict revert guard & adopt-disk-as-baseline', () => {
  it('upgrades Revert All confirm dialog to high-risk warning when externalConflict is true', () => {
    const normal = buildDiffRevertAllConfirmOptions('src/app.ts', false)
    expect(normal.tone).toBe('danger')
    expect(normal.title).toContain('确认全部回撤')
    expect(normal.title).not.toContain('外部手改冲突')
    expect(normal.details).toEqual(['src/app.ts'])

    const conflicted = buildDiffRevertAllConfirmOptions('src/app.ts', true)
    expect(conflicted.tone).toBe('danger')
    expect(conflicted.title).toContain('外部手改冲突')
    expect(conflicted.message).toContain('检测到磁盘文件在基线外被外部编辑器/用户修改')
    expect(conflicted.message).toContain('全部回撤将覆盖这些外部改动')
    expect(conflicted.message).toContain('trash/')
    expect(conflicted.message).toContain('Undo')
    expect(conflicted.message).toContain('刷新磁盘视图或逐 Hunk 回撤')
    expect(conflicted.details).toEqual(
      expect.arrayContaining([
        'src/app.ts',
        expect.stringContaining('采纳当前磁盘为新基线')
      ])
    )
  })

  it('builds safe confirm options and strictly gates Adopt Disk as New Baseline on conflict + mutate + allowRevert', () => {
    const adoptOpts = buildAdoptDiskAsBaselineConfirmOptions('src/core/engine.ts')
    expect(adoptOpts.tone).toBe('primary')
    expect(adoptOpts.title).toBe('采纳当前磁盘为新基线')
    expect(adoptOpts.message).toContain('Session Baseline')
    expect(adoptOpts.message).toContain('不会改写磁盘文件')
    expect(adoptOpts.details).toEqual(['src/core/engine.ts'])

    expect(
      canShowAdoptDiskBaselineAction({
        externalConflict: true,
        canMutateSession: true,
        allowRevert: true,
        hasAcceptAll: true
      })
    ).toBe(true)

    expect(
      canShowAdoptDiskBaselineAction({
        externalConflict: false,
        canMutateSession: true,
        allowRevert: true,
        hasAcceptAll: true
      })
    ).toBe(false)

    expect(
      canShowAdoptDiskBaselineAction({
        externalConflict: true,
        canMutateSession: false,
        allowRevert: true,
        hasAcceptAll: true
      })
    ).toBe(false)

    // Remote policy disallowing revert must also hide the adopt button
    expect(
      canShowAdoptDiskBaselineAction({
        externalConflict: true,
        canMutateSession: true,
        allowRevert: false,
        hasAcceptAll: true
      })
    ).toBe(false)

    expect(
      canShowAdoptDiskBaselineAction({
        externalConflict: true,
        canMutateSession: true,
        allowRevert: true,
        hasAcceptAll: false
      })
    ).toBe(false)
  })
})

describe('P7.4 static wiring & zero-regression guards', () => {
  const chatPaneEntrySrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
    'utf8'
  )
  const chatPaneSrc = readChatPaneSource()
  const railSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/TurnMinimapRail.tsx'),
    'utf8'
  )
  const diffViewSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/CodeMirrorDiffView.tsx'),
    'utf8'
  )
  const diffChromeSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/diff/DiffReviewChrome.tsx'),
    'utf8'
  )
  const stylesSrc = readRendererStyles()

  it('wires Antigravity-style TurnMinimapRail into ChatPane with hover preview, scroll tracking & zero setInterval in ChatPane body', () => {
    const chatPaneEntryBody = chatPaneEntrySrc.slice(
      chatPaneEntrySrc.indexOf('export const ChatPane:')
    )
    expect(chatPaneEntryBody).not.toContain('setInterval')
    const chatPaneBody = chatPaneSrc
    expect(chatPaneBody).toContain('buildTurnOutline(messages)')
    expect(chatPaneBody).toContain('resolveActiveTurnMessageId(')
    expect(chatPaneBody).toContain('<TurnMinimapRail')
    expect(chatPaneBody).not.toContain('<TurnOutlinePopover')
    expect(chatPaneBody).not.toContain('chat-outline-toggle')
    expect(chatPaneBody).toContain('scrollToMessageIndex(')
    expect(chatPaneBody).toContain('triggerSearchPulse(')

    expect(railSrc).toContain('turn-rail-anchor')
    expect(railSrc).toContain('turn-rail-preview-card')
    expect(railSrc).toContain('formatTurnOutlineSmartTime(')
    expect(railSrc).toContain('{hoveredItem.turnNumber} of {items.length}')
    expect(railSrc).toContain("'ArrowDown'")
    expect(railSrc).toContain("'ArrowUp'")
  })

  it('wires external conflict strong revert guard & adopt-disk-as-baseline in CodeMirrorDiffView without breaking existing guards', () => {
    expect(diffViewSrc).toContain('buildDiffRevertAllConfirmOptions(')
    expect(diffViewSrc).toContain('buildAdoptDiskAsBaselineConfirmOptions(')
    expect(diffChromeSrc).toContain('canShowAdoptDiskBaselineAction(')
    expect(diffChromeSrc).toContain('采纳当前磁盘为新基线')
    expect(diffChromeSrc).toContain('全部接受')
    expect(diffChromeSrc).toContain('全部回撤')
    expect(diffViewSrc).toContain('if (!allowRevert) return')
    expect(diffViewSrc).toContain('confirmAction(')

    expect(stylesSrc).toContain('.turn-rail-anchor {')
    expect(stylesSrc).toContain('.turn-rail-preview-card {')
    expect(stylesSrc).toContain('.diff-notice-adopt-btn {')
  })
})
