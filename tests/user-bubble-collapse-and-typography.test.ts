import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/types'
import {
  estimateMessageCardHeight,
  SIDE_USER_BUBBLE_COLLAPSED_MAX_HEIGHT,
  USER_BUBBLE_COLLAPSE_HYSTERESIS_PX,
  USER_BUBBLE_COLLAPSED_MAX_HEIGHT,
  shouldCollapseUserBubble
} from '../src/renderer/utils/chatPaneHelpers'
import {
  neutralizeSetextHeadings,
  renderSafeMarkdownHtml
} from '../src/renderer/utils/safeMarkdown'

describe('User message bubble collapse, Setext heading protection, and typography', () => {
  it('prevents ----- and ===== dividers under user paragraphs from becoming giant Setext headings', () => {
    const prompt = [
      '-----',
      '使用 code-review 技能，按【全仓/模块体检（Audit）】模式审查当前项目（或指定目录），全程只读。',
      '重点扫描除局部 Bug 外的系统性问题与优化项。',
      '按 P0/P1/P2 合并同类根因输出。',
      '-----',
      '使用 code-review 技能，按【Diff 变更审查】模式审查当前未提交改动，全程只读。',
      '=====',
      '这是结合全局 code-review 技能做的提示词模板'
    ].join('\n')

    const html = renderSafeMarkdownHtml(prompt, {
      highlightPromptTokens: true,
      disableSetextHeadings: true
    })

    expect(html).not.toContain('<h1>')
    expect(html).not.toContain('<h2>')
    expect(html).toContain('<hr>')
    expect(html).toContain('使用 code-review 技能，按【全仓/模块体检（Audit）】模式审查当前项目（或指定目录），全程只读。<br>')
    expect(html).toContain('=====')
    expect(html).toContain('这是结合全局 code-review 技能做的提示词模板')
  })

  it('never alters Setext-like underline lines inside fenced code blocks', () => {
    const prompt = ['请看下面输出：', '```text', 'Title', '-----', 'Section', '=====', '```'].join(
      '\n'
    )
    expect(neutralizeSetextHeadings(prompt)).toBe(prompt)
    const html = renderSafeMarkdownHtml(prompt, {
      highlightPromptTokens: true,
      disableSetextHeadings: true
    })
    expect(html).toContain('Title\n-----\nSection\n=====')
  })

  it('neutralizes Setext underlines inside quoted user prompts too', () => {
    const prompt = ['> 引用的一段内容', '> -----', '> 下一段引用'].join('\n')
    const html = renderSafeMarkdownHtml(prompt, {
      highlightPromptTokens: true,
      disableSetextHeadings: true
    })
    expect(html).not.toContain('<h2>')
    expect(html).toContain('<blockquote>')
    expect(html).toContain('<hr>')
  })

  it('keeps default assistant markdown parsing unchanged when disableSetextHeadings is omitted', () => {
    const html = renderSafeMarkdownHtml('标题文本\n-----')
    expect(html).toContain('<h2>标题文本</h2>')
  })

  it('applies hysteresis threshold when deciding whether a user bubble should start collapsed', () => {
    expect(shouldCollapseUserBubble(0)).toBe(false)
    expect(shouldCollapseUserBubble(Number.NaN)).toBe(false)
    expect(shouldCollapseUserBubble(USER_BUBBLE_COLLAPSED_MAX_HEIGHT)).toBe(false)
    expect(
      shouldCollapseUserBubble(USER_BUBBLE_COLLAPSED_MAX_HEIGHT + USER_BUBBLE_COLLAPSE_HYSTERESIS_PX)
    ).toBe(false)
    expect(
      shouldCollapseUserBubble(
        USER_BUBBLE_COLLAPSED_MAX_HEIGHT + USER_BUBBLE_COLLAPSE_HYSTERESIS_PX + 1
      )
    ).toBe(true)
    expect(
      shouldCollapseUserBubble(
        SIDE_USER_BUBBLE_COLLAPSED_MAX_HEIGHT + USER_BUBBLE_COLLAPSE_HYSTERESIS_PX + 1,
        SIDE_USER_BUBBLE_COLLAPSED_MAX_HEIGHT
      )
    ).toBe(true)
  })

  it('caps virtualizer pre-measurement height estimate for long user messages to match collapsed default', () => {
    const longText = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行很长的提示词内容`).join(
      '\n'
    )
    const userMsg: ChatMessage = {
      id: 'u-long',
      sessionId: 's1',
      role: 'user',
      content: longText,
      createdAt: Date.now()
    }
    const assistantMsg: ChatMessage = {
      id: 'a-long',
      sessionId: 's1',
      role: 'assistant',
      content: longText,
      createdAt: Date.now()
    }
    expect(estimateMessageCardHeight(userMsg)).toBeLessThan(260)
    expect(estimateMessageCardHeight(assistantMsg)).toBeGreaterThan(
      estimateMessageCardHeight(userMsg)
    )
  })

  it('wires collapsed fade mask, click-to-expand, and bounded expanded scrolling in ChatMessageCard and CSS', () => {
    const cardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/components/chat/ChatMessageCard.tsx'),
      'utf8'
    )
    const cssSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/styles/03-chat-markdown.css'),
      'utf8'
    )

    expect(cardSrc).toContain('disableSetextHeadings: true')
    expect(cardSrc).toContain('shouldCollapseUserBubble')
    expect(cardSrc).toContain('msg-user-content')
    expect(cardSrc).toContain('msg-user-expand-btn')
    expect(cardSrc).toContain('handleCollapsedUserBubbleClick')

    expect(cssSrc).toMatch(/\.msg-user-content\.is-collapsed\s*\{[\s\S]*?max-height:\s*136px;[\s\S]*?mask-image:/)
    expect(cssSrc).toMatch(/\.msg-user-content\.is-expanded\s*\{[\s\S]*?overflow-y:\s*auto;/)
    expect(cssSrc).toContain('.msg-bubble-user .md-body h2')
    expect(cssSrc).toContain('.msg-user-expand-btn')
  })
})
