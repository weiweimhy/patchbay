import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatToolCallItem } from '@shared/types'
import {
  computeVirtualListPaddingBottom,
  extractFileBaseName,
  extractToolCallFileTarget,
  formatApprovalPayloadPreview,
  formatSettledToolErrorsSummary,
  isLongAssistantMessage,
  resolveApprovalRiskMeta,
  resolveInheritedFoldOnSettle,
  shouldShowScrollToBottom,
  shouldShowScrollToTop
} from '@renderer/utils/chatPaneHelpers'
import { CODE_BLOCK_COLLAPSE_LINES, renderSafeMarkdownHtml } from '@renderer/utils/safeMarkdown'
import { computeScrollTopCompensation, computeVariableVirtualRange } from '@renderer/utils/virtualList'
import { readChatPaneSource } from './helpers/readComponentBundle'
import { readRendererStyles } from './helpers/readRendererStyles'

describe('P5.4 ChatPane: safeMarkdown table wrap, long code collapse & XSS hardening', () => {
  it('wraps GFM tables in .md-table-wrap and still neutralizes XSS inside cells', () => {
    const md = [
      '| Column A | Column B | Column C |',
      '| :--- | :---: | ---: |',
      '| <script>alert(1)</script> | [evil](javascript:alert(2)) | [ok](src/app.ts#L12) |',
      '| <img src=x onerror=alert(3)> | normal text | 42 |'
    ].join('\n')

    const html = renderSafeMarkdownHtml(md)
    expect(html).toContain('<div class="md-table-wrap"><table>')
    expect(html).toContain('</table>\n</div>')
    expect(html).toContain('align="left"')
    expect(html).toContain('align="center"')
    expect(html).toContain('align="right"')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img ')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('href="src/app.ts#L12"')
  })

  it('marks code blocks exceeding CODE_BLOCK_COLLAPSE_LINES as collapsible and leaves short blocks open', () => {
    const shortCode = Array.from({ length: CODE_BLOCK_COLLAPSE_LINES }, (_, i) => `const a${i} = ${i}`).join('\n')
    const shortHtml = renderSafeMarkdownHtml(`\`\`\`ts\n${shortCode}\n\`\`\``)
    expect(shortHtml).toContain('<div class="md-code-block">')
    expect(shortHtml).not.toContain('is-collapsible')
    expect(shortHtml).not.toContain('data-toggle-code-collapse="1"')
    expect(shortHtml).toContain(`>${CODE_BLOCK_COLLAPSE_LINES} 行</span>`)

    const longLineCount = CODE_BLOCK_COLLAPSE_LINES + 10
    const longCode = Array.from({ length: longLineCount }, (_, i) => `console.log(${i})`).join('\n')
    const longHtml = renderSafeMarkdownHtml(`\`\`\`ts\n${longCode}\n\`\`\``)
    expect(longHtml).toContain('<div class="md-code-block is-collapsible is-collapsed">')
    expect(longHtml).toContain('data-toggle-code-collapse="1"')
    expect(longHtml).toContain(`data-line-count="${longLineCount}"`)
    expect(longHtml).toContain(`展开全部代码（共 ${longLineCount} 行）`)
    expect(longHtml).toContain('data-copy-code="1"')
  })

  it('requires double tilde (~~) for strikethrough so Unity/Lua Assets/Lua~/ paths and numeric ranges are preserved', () => {
    const trace = [
      'stack traceback:',
      "Assets/Lua~/Canvases/Views/ViewMain.lua:121: in field 'Ctor'",
      "Assets/Lua~/Utils/Class.lua:106: in function 'Instantiate'",
      'Assets/Lua~/CanvasViewTree.lua:56: in function <Assets/Lua~/CanvasViewTree.lua:55>',
      '耗时 ~100ms ~ 200ms，影响 1~3 个文件，查看 ~/notes 和 ~~已废弃项~~'
    ].join('\n')

    const html = renderSafeMarkdownHtml(trace, { highlightPromptTokens: true })
    expect(html).toContain('Assets/Lua~/Canvases/Views/ViewMain.lua:121')
    expect(html).toContain('Assets/Lua~/Utils/Class.lua:106')
    expect(html).toContain('Assets/Lua~/CanvasViewTree.lua:56')
    expect(html).toContain('~100ms ~ 200ms')
    expect(html).toContain('1~3 个文件')
    expect(html).toContain('~/notes')
    expect(html).toContain('<del>已废弃项</del>')
    expect(html.match(/<del>/g)).toHaveLength(1)
  })

  it('does not double-escape inline Markdown or task checkboxes inside loose list items', () => {
    const looseOrderedMd = [
      '1. **场景 A | 知时到期 → 知序实时弹喝水卡（无需干等 60 分钟）**',
      '   在终端执行:',
      '',
      '   ```powershell',
      '   pwsh -NoProfile -File D:\\WorkSapce\\apps\\zhixu\\tools\\dev-zhishi-e2e.ps1 -Action TriggerHydration',
      '   ```',
      '',
      '   等待 **最多 15 秒**（知时调度周期 15s + 知序消费周期 2s），窗口 A 右侧/顶部主动卡片托盘会自动弹出一条 `PERSONAL_REMINDER` 喝水卡片。'
    ].join('\n')

    const looseOrderedHtml = renderSafeMarkdownHtml(looseOrderedMd)
    expect(looseOrderedHtml).toContain('<strong>场景 A | 知时到期 → 知序实时弹喝水卡（无需干等 60 分钟）</strong><br>在终端执行:')
    expect(looseOrderedHtml).toContain('等待 <strong>最多 15 秒</strong>')
    expect(looseOrderedHtml).toContain('<code>PERSONAL_REMINDER</code>')
    expect(looseOrderedHtml).not.toContain('&lt;strong&gt;')
    expect(looseOrderedHtml).not.toContain('&lt;br&gt;')
    expect(looseOrderedHtml).not.toContain('&lt;code&gt;')

    const looseTaskMd = [
      '- [x] 第一项 **已完成**',
      '',
      '  补充说明 `src/app.ts`',
      '',
      '- [ ] 第二项 <script>alert(1)</script>'
    ].join('\n')
    const looseTaskHtml = renderSafeMarkdownHtml(looseTaskMd)
    expect(looseTaskHtml).toContain('<input checked="" disabled="" type="checkbox">')
    expect(looseTaskHtml).toContain('<strong>已完成</strong>')
    expect(looseTaskHtml).not.toContain('&lt;input ')
    expect(looseTaskHtml).not.toContain('<script>')
    expect(looseTaskHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')

    // Preview pane calls renderSafeMarkdownHtml with expandedCodeBlocks (lexer -> parser path)
    // on loose task lists whose items start with bold labels, file links, and inline code.
    const reviewLooseTaskMd = [
      '### Phase 7',
      '',
      '- [x] **D14** 产品定位与[体验指标](../zhixu-docs/实验参数与验证台账.md)已同步 | 交接: [D14](handoff/D14.md)',
      '',
      '- [x] **ZR1.0** 对照能力 | 验收: `go -C zhixu-server vet ./...`'
    ].join('\n')
    const reviewLooseTaskHtml = renderSafeMarkdownHtml(reviewLooseTaskMd, { expandedCodeBlocks: {} })
    expect(reviewLooseTaskHtml).toContain('<input checked="" disabled="" type="checkbox">')
    expect(reviewLooseTaskHtml).toContain('<strong>D14</strong>')
    expect(reviewLooseTaskHtml).toContain('class="md-file-link md-file-kind-markdown"')
    expect(reviewLooseTaskHtml).toContain('<code>go -C zhixu-server vet ./...</code>')
    expect(reviewLooseTaskHtml).not.toContain('&lt;input ')
    expect(reviewLooseTaskHtml).not.toContain('&lt;strong&gt;')
    expect(reviewLooseTaskHtml).not.toContain('&lt;a ')
  })

  it('renders safe zero-attribute formatting HTML tags (strong/br/code/kbd/details) while neutralizing attributes and XSS', () => {
    const screenshotMd = [
      '1. <strong>场景 A | 知时到期 → 知序实时弹喝水卡（无需干等 60 分钟）</strong><br>在终端执行:',
      '',
      '   ```powershell',
      '   pwsh -NoProfile -File D:\\WorkSapce\\apps\\zhixu\\tools\\dev-zhishi-e2e.ps1 -Action TriggerHydration',
      '   ```',
      '',
      '   等待 <strong>最多 15 秒</strong>（知时调度周期 15s + 知序消费周期 2s），窗口 A 右侧/顶部主动卡片托盘会自动弹出一条 <code>PERSONAL_REMINDER</code> 喝水卡片。'
    ].join('\n')

    const screenshotHtml = renderSafeMarkdownHtml(screenshotMd)
    expect(screenshotHtml).toContain('<strong>场景 A | 知时到期 → 知序实时弹喝水卡（无需干等 60 分钟）</strong><br />在终端执行:')
    expect(screenshotHtml).toContain('等待 <strong>最多 15 秒</strong>')
    expect(screenshotHtml).toContain('<code>PERSONAL_REMINDER</code>')
    expect(screenshotHtml).not.toContain('&lt;strong&gt;')
    expect(screenshotHtml).not.toContain('&lt;br&gt;')
    expect(screenshotHtml).not.toContain('&lt;code&gt;')

    const tableAndInlineMd = [
      '| 步骤 | 快捷键 |',
      '| --- | --- |',
      '| 第一行<br/>第二行 | <kbd>Ctrl</kbd>+<kbd>K</kbd> <em>斜体</em> <mark>高亮</mark> <sup>1</sup><sub>2</sub> |',
      '',
      '<details open>',
      '<summary>查看详情</summary>',
      '',
      '内部 **加粗** 与 <u>下划线</u>',
      '',
      '</details>'
    ].join('\n')
    const tableHtml = renderSafeMarkdownHtml(tableAndInlineMd)
    expect(tableHtml).toContain('第一行<br />第二行')
    expect(tableHtml).toContain('<kbd>Ctrl</kbd>+<kbd>K</kbd>')
    expect(tableHtml).toContain('<em>斜体</em> <mark>高亮</mark> <sup>1</sup><sub>2</sub>')
    expect(tableHtml).toContain('<details open>')
    expect(tableHtml).toContain('<summary>查看详情</summary>')
    expect(tableHtml).toContain('<strong>加粗</strong> 与 <u>下划线</u>')
    expect(tableHtml).toContain('</details>')

    // Attributes on allowlisted tags, nested tags inside <code>, unknown placeholders, and raw dangerous blocks stay escaped
    const adversarialMd = [
      '<strong onclick="alert(1)">evil</strong>',
      '<br onmouseover="alert(2)">',
      '<code style="color:red">styled</code>',
      'inline <code><br></code> and <code><strong>literal</strong></code>',
      '<details open onclick="alert(3)"><summary>bad</summary></details>',
      '<details><summary>ok</summary><script>alert(4)</script><img src=x onerror=alert(5)></details>',
      '<script><strong>not bold</strong></script>',
      'TypeScript <T> and <USER_REQUEST> stay literal'
    ].join('\n\n')
    const adversarialHtml = renderSafeMarkdownHtml(adversarialMd)
    expect(adversarialHtml).not.toMatch(/<[a-z][^>]*\bon[a-z]+\s*=/i)
    expect(adversarialHtml).not.toMatch(/<[a-z][^>]*\bstyle\s*=/i)
    expect(adversarialHtml).not.toContain('<script>')
    expect(adversarialHtml).not.toContain('<img ')
    expect(adversarialHtml).toContain('&lt;strong onclick=&quot;alert(1)&quot;&gt;')
    expect(adversarialHtml).toContain('&lt;br onmouseover=&quot;alert(2)&quot;&gt;')
    expect(adversarialHtml).toContain('&lt;code style=&quot;color:red&quot;&gt;styled&lt;/code&gt;')
    expect(adversarialHtml).toContain('<code>&lt;br&gt;</code>')
    expect(adversarialHtml).toContain('<code>&lt;strong&gt;literal&lt;/strong&gt;</code>')
    expect(adversarialHtml).toContain('&lt;details open onclick=&quot;alert(3)&quot;&gt;')
    expect(adversarialHtml).toContain('<details><summary>ok</summary>&lt;script&gt;alert(4)&lt;/script&gt;&lt;img src=x onerror=alert(5)&gt;</details>')
    expect(adversarialHtml).toContain('&lt;script&gt;&lt;strong&gt;not bold&lt;/strong&gt;&lt;/script&gt;')
    expect(adversarialHtml).toContain('&lt;T&gt;')
    expect(adversarialHtml).toContain('&lt;USER_REQUEST&gt;')
  })
})

describe('P5.4 ChatPane: virtual list upward-scroll anchor compensation & gap invariance', () => {
  const keys = Array.from({ length: 20 }, (_, i) => `m-${i}`)
  const getItemKey = (i: number) => keys[i]
  const estimateSize = () => 100
  const gap = 18

  it('returns positive delta when items strictly above first visible item grow', () => {
    // Each estimated slot is 100 + 18 = 118px.
    // At scrollTop = 600: items 0..4 end at 5 * 118 = 590 <= 600, item 5 ends at 708 > 600.
    // So first visible item is index 5; items 0..4 are strictly above.
    const delta = computeScrollTopCompensation({
      scrollTop: 600,
      itemCount: 20,
      getItemKey,
      estimateSize,
      previousMeasuredByKey: new Map(),
      heightChanges: [
        { key: 'm-3', prevHeight: undefined, nextHeight: 260 }, // +160
        { key: 'm-4', prevHeight: undefined, nextHeight: 140 }, // +40
        { key: 'm-5', prevHeight: undefined, nextHeight: 500 }, // anchor item -> ignored
        { key: 'm-7', prevHeight: undefined, nextHeight: 400 }  // below anchor -> ignored
      ],
      gap
    })
    expect(delta).toBe(200)
  })

  it('returns negative delta on shrink and clamps so scrollTop never goes negative', () => {
    const prev = new Map<string, number>([['m-0', 400]])
    // Item 0 bottom = 400 + 18 = 418 <= 450; item 1 is first visible.
    const delta = computeScrollTopCompensation({
      scrollTop: 450,
      itemCount: 10,
      getItemKey,
      estimateSize,
      previousMeasuredByKey: prev,
      heightChanges: [{ key: 'm-0', prevHeight: 400, nextHeight: 150 }],
      gap
    })
    expect(delta).toBe(-250)

    const clamped = computeScrollTopCompensation({
      scrollTop: 120,
      itemCount: 10,
      getItemKey,
      estimateSize: () => 100,
      previousMeasuredByKey: new Map([['m-0', 100]]),
      heightChanges: [{ key: 'm-0', prevHeight: 100, nextHeight: 20 }],
      gap: 10
    })
    // Item 0 bottom = 110 <= 120, delta = -80, 120 + (-80) = 40 >= 0
    expect(clamped).toBe(-80)

    // At scrollTop === 0, never shift scroll position
    expect(
      computeScrollTopCompensation({
        scrollTop: 0,
        itemCount: 10,
        getItemKey,
        estimateSize,
        previousMeasuredByKey: new Map(),
        heightChanges: [{ key: 'm-0', prevHeight: undefined, nextHeight: 300 }],
        gap
      })
    ).toBe(0)
  })

  it('keeps total virtual list DOM height invariant across top, middle, and bottom windows with gap', () => {
    const heights = Array.from({ length: 30 }, (_, i) => 60 + (i % 4) * 35)
    const measuredSizes = new Map(heights.map((h, i) => [i, h]))
    const expectedTotal =
      heights.reduce((sum, h) => sum + h, 0) + (heights.length - 1) * gap

    for (const scrollTop of [0, 350, 1200, 2600, 5000]) {
      const range = computeVariableVirtualRange({
        itemCount: heights.length,
        estimateSize: () => 80,
        measuredSizes,
        scrollTop,
        viewportHeight: 420,
        overscan: 3,
        gap
      })
      const visibleHeights = heights.slice(range.startIndex, range.endIndex)
      const internalContentHeight =
        visibleHeights.reduce((sum, h) => sum + h, 0) +
        Math.max(0, visibleHeights.length - 1) * gap
      const paddedBottom = computeVirtualListPaddingBottom(
        range,
        heights.length,
        visibleHeights.length,
        gap
      )
      expect(range.paddingTop + internalContentHeight + paddedBottom).toBe(expectedTotal)
    }
  })
})

describe('P5.4 ChatPane: approval risk grading, payload formatting & UI helpers', () => {
  it('classifies command approvals as high risk and file/other approvals as medium risk', () => {
    const cmd = resolveApprovalRiskMeta('command')
    expect(cmd.level).toBe('high')
    expect(cmd.kindLabel).toBe('命令执行')
    expect(cmd.riskBadge).toContain('高风险')

    const file = resolveApprovalRiskMeta('file')
    expect(file.level).toBe('medium')
    expect(file.kindLabel).toBe('文件修改')

    const other = resolveApprovalRiskMeta('other')
    expect(other.level).toBe('medium')
  })

  it('extracts highlights and pretty JSON safely from nested, empty, circular, and huge payloads', () => {
    expect(formatApprovalPayloadPreview(null).hasPayload).toBe(false)
    expect(formatApprovalPayloadPreview({}).hasPayload).toBe(false)
    expect(formatApprovalPayloadPreview('   ').hasPayload).toBe(false)

    const nested = formatApprovalPayloadPreview({
      params: {
        command: ['git', 'push', '--force'],
        cwd: 'D:\\repo\\app',
        reason: 'deploy hotfix'
      }
    })
    expect(nested.hasPayload).toBe(true)
    expect(nested.highlights).toEqual([
      { label: '命令', value: 'git push --force' },
      { label: '目录', value: 'D:\\repo\\app' },
      { label: '说明', value: 'deploy hotfix' }
    ])
    expect(nested.rawJson).toContain('"git"')
    expect(nested.truncated).toBe(false)

    // Circular object safety
    const circular: Record<string, unknown> = { command: 'rm -rf tmp' }
    circular.self = circular
    const circPreview = formatApprovalPayloadPreview(circular)
    expect(circPreview.hasPayload).toBe(true)
    expect(circPreview.rawJson).toContain('[Circular]')

    // Truncation cap
    const huge = formatApprovalPayloadPreview({ command: 'x'.repeat(500) }, 120)
    expect(huge.truncated).toBe(true)
    expect(huge.rawJson).toContain('已截断')
  })

  it('extracts clickable workspace file targets from ACP File names and JSON args', () => {
    const acpFile: ChatToolCallItem = {
      callId: 't1',
      name: 'File /D:/WorkSapce/apps/patchbay/src/renderer/components/ChatPane.tsx',
      argsPreview: '{"StartLine":10,"EndLine":40}',
      status: 'done'
    }
    expect(extractToolCallFileTarget(acpFile)).toEqual({
      rawPath: 'D:/WorkSapce/apps/patchbay/src/renderer/components/ChatPane.tsx',
      startLine: 10,
      endLine: 40
    })

    const jsonFile: ChatToolCallItem = {
      callId: 't2',
      name: 'read_file',
      argsPreview: '{"Path":"src/renderer/styles.css","StartLine":50,"extra":"trun',
      status: 'done'
    }
    expect(extractToolCallFileTarget(jsonFile)).toEqual({
      rawPath: 'src/renderer/styles.css',
      startLine: 50,
      endLine: undefined
    })

    const shellCmd: ChatToolCallItem = {
      callId: 't3',
      name: 'run_command',
      argsPreview: '{"CommandLine":"npm run test:run"}',
      status: 'error'
    }
    expect(extractToolCallFileTarget(shellCmd)).toBeNull()
  })

  it('handles scroll-to-bottom overflow, long replies, settled tool error summaries, checkpoint filenames, and fold inheritance', () => {
    expect(extractFileBaseName('C:\\Users\\demo\\sessions\\s1\\checkpoints\\cp-001.md')).toBe(
      'cp-001.md'
    )

    // Works even with a single tall message (no messages.length > 2 gate)
    expect(shouldShowScrollToBottom({ scrollHeight: 1600, scrollTop: 200, clientHeight: 600 })).toBe(
      true
    )
    expect(shouldShowScrollToBottom({ scrollHeight: 1600, scrollTop: 950, clientHeight: 600 })).toBe(
      false
    )
    expect(shouldShowScrollToBottom({ scrollHeight: 640, scrollTop: 0, clientHeight: 600 })).toBe(
      false
    )

    expect(shouldShowScrollToTop({ scrollHeight: 1600, scrollTop: 320, clientHeight: 600 })).toBe(
      true
    )
    expect(shouldShowScrollToTop({ scrollHeight: 1600, scrollTop: 120, clientHeight: 600 })).toBe(
      false
    )
    expect(shouldShowScrollToTop({ scrollHeight: 800, scrollTop: 200, clientHeight: 600 })).toBe(
      false
    )

    expect(isLongAssistantMessage('short reply')).toBe(false)
    expect(isLongAssistantMessage('a'.repeat(620))).toBe(true)
    expect(isLongAssistantMessage(Array.from({ length: 15 }, () => 'line').join('\n'))).toBe(true)

    const failedTools: ChatToolCallItem[] = [
      { callId: 'e1', name: 'npm run build', argsPreview: '', status: 'error' },
      { callId: 'e2', name: 'run_command', argsPreview: '{"CommandLine":"vitest"}', status: 'error' }
    ]
    expect(formatSettledToolErrorsSummary([failedTools[0]])).toBe('npm run build')
    expect(formatSettledToolErrorsSummary(failedTools)).toBe('run_command · vitest 等 2 项失败')

    // Fold preference inheritance on settle
    const settled = resolveInheritedFoldOnSettle(
      {
        sessionId: 's1',
        turnKey: 's1:turn-2',
        prevLastAssistantId: 'a1',
        thinkingOpen: true,
        toolsOpen: false
      },
      [
        { id: 'u1', role: 'user' },
        { id: 'a1', role: 'assistant' },
        { id: 'u2', role: 'user' },
        { id: 'a2', role: 'assistant' }
      ],
      's1'
    )
    expect(settled).toEqual({
      messageId: 'a2',
      preference: { thinkingOpen: true, toolsOpen: false }
    })

    // Same last assistant ID (DB message not arrived yet) -> null
    expect(
      resolveInheritedFoldOnSettle(
        {
          sessionId: 's1',
          turnKey: 's1:turn-2',
          prevLastAssistantId: 'a1',
          thinkingOpen: true,
          toolsOpen: false
        },
        [{ id: 'a1', role: 'assistant' }],
        's1'
      )
    ).toBeNull()
  })
})

describe('P5.4 ChatPane: structural regressions for performance, safety & layout', () => {
  const chatPaneEntrySrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
    'utf8'
  )
  const chatPaneSrc = readChatPaneSource()
  const virtualHookSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/hooks/useVirtualList.ts'),
    'utf8'
  )
  const stylesSrc = readRendererStyles()

  it('isolates TurnElapsedBadge timer, caches ResizeObserver refs & streaming HTML, and eliminates double virtual gap', () => {
    expect(chatPaneSrc).toContain('const TurnElapsedBadge:')
    const chatPaneBody = chatPaneEntrySrc.slice(chatPaneEntrySrc.indexOf('export const ChatPane:'))
    expect(chatPaneBody).not.toContain('setInterval')
    expect(chatPaneBody).toContain('<TurnElapsedBadge')
    expect(chatPaneBody).toContain('streamingRenderedHtml')
    expect(chatPaneBody).toContain('respondingApprovalIds')
    expect(chatPaneBody).toContain('tone-${chatNotice.tone}')
    expect(chatPaneBody).toContain('className="chat-virtual-list"')
    expect(chatPaneSrc).not.toContain('<details')

    expect(virtualHookSrc).toContain('measureCallbacksRef')
    expect(virtualHookSrc).toContain('computeScrollTopCompensation')

    const chatColBlock = stylesSrc.match(/\.chat-column\s*\{[^}]*\}/)?.[0] ?? ''
    expect(chatColBlock).not.toContain('gap:')
    expect(stylesSrc).toContain('.chat-virtual-list {')
    expect(stylesSrc).toContain('.md-table-wrap {')
    expect(stylesSrc).toContain('.chat-notice-banner.tone-error {')
    expect(stylesSrc).toContain('.approval-row.risk-high {')
  })
})
