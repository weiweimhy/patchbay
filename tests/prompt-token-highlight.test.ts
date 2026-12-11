import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  applyComposerTokenReplacement,
  detectComposerToken,
  normalizeTextareaLineEndings
} from '../src/renderer/utils/composerCompletionHelpers'
import {
  hasHighlightablePromptTokens,
  tokenizePromptText
} from '../src/renderer/utils/promptTokenHighlight'
import { renderSafeMarkdownHtml } from '../src/renderer/utils/safeMarkdown'

describe('promptTokenHighlight', () => {
  it('tokenizes slash skills, dollar skills, commands, files, and folders with lossless roundtrip', () => {
    const input =
      '/git-workflow 分批提交并推送 @src/renderer/components/PromptComposer.tsx @docs/ 以及 $code-review 和 /compact'
    const segments = tokenizePromptText(input, {
      knownSkillNames: new Set(['git-workflow', 'code-review']),
      knownCommandNames: new Set(['compact'])
    })

    // Exact lossless roundtrip is mandatory for zero-drift textarea overlay alignment
    expect(segments.map((s) => s.text).join('')).toBe(input)

    const tokens = segments.filter((s) => s.kind !== 'text')
    expect(tokens).toEqual([
      expect.objectContaining({ kind: 'skill', text: '/git-workflow', name: 'git-workflow', prefix: '/' }),
      expect.objectContaining({
        kind: 'file',
        text: '@src/renderer/components/PromptComposer.tsx',
        target: 'src/renderer/components/PromptComposer.tsx',
        prefix: '@'
      }),
      expect.objectContaining({ kind: 'folder', text: '@docs/', target: 'docs/', prefix: '@' }),
      expect.objectContaining({ kind: 'skill', text: '$code-review', name: 'code-review', prefix: '$' }),
      expect.objectContaining({ kind: 'command', text: '/compact', name: 'compact', prefix: '/' })
    ])
  })

  it('strips trailing CJK and ASCII punctuation from @file tokens without losing characters', () => {
    const input = '请查看 @AGENTS.md，还有 (@README) 和 @src/App.tsx:42。'
    const segments = tokenizePromptText(input)
    expect(segments.map((s) => s.text).join('')).toBe(input)

    const files = segments.filter((s) => s.kind === 'file')
    expect(files.map((f) => ({ text: f.text, target: f.target }))).toEqual([
      { text: '@AGENTS.md', target: 'AGENTS.md' },
      { text: '@README', target: 'README' },
      { text: '@src/App.tsx:42', target: 'src/App.tsx:42' }
    ])
  })

  it('does not false-positive on URLs, Unix paths, emails, prices, or env vars', () => {
    const input =
      '访问 https://example.com/foo/bar 或 /usr/local/bin 联系 test@example.com 价格 $100 变量 $env:TEMP 以及 @alice'
    const segments = tokenizePromptText(input)
    expect(segments.map((s) => s.text).join('')).toBe(input)
    expect(segments.every((s) => s.kind === 'text')).toBe(true)
    expect(hasHighlightablePromptTokens(input)).toBe(false)
  })

  it('renders Antigravity-style inline pills in user markdown when highlightPromptTokens is enabled', () => {
    const html = renderSafeMarkdownHtml(
      '/git-workflow 分批提交 @src/App.tsx 和 @docs/ 以及 $code-review',
      { highlightPromptTokens: true }
    )
    expect(html).toContain('md-prompt-token md-prompt-token-skill')
    expect(html).toContain('/git-workflow')
    expect(html).toContain('$code-review')
    expect(html).toContain('md-prompt-token md-prompt-token-file')
    expect(html).toContain('href="src/App.tsx"')
    expect(html).toContain('md-prompt-token md-prompt-token-folder')
    expect(html).toContain('@docs/')
  })

  it('does not alter inline code or fenced code blocks when highlightPromptTokens is enabled', () => {
    const html = renderSafeMarkdownHtml(
      '执行 `/git-workflow` 不应二次包裹：\n```bash\n/git-workflow @src/App.tsx\n```',
      { highlightPromptTokens: true }
    )
    expect(html).not.toContain('md-prompt-token-skill')
    expect(html).not.toContain('md-prompt-token-folder')
  })

  it('does not highlight prompt tokens by default (assistant messages)', () => {
    const html = renderSafeMarkdownHtml('/git-workflow 分批提交并推送')
    expect(html).not.toContain('md-prompt-token')
  })

  it('computes exact caret positions when inserting /skill, @file, or CRLF templates anywhere in draft', () => {
    // 1. Mid-draft slash skill insertion
    const midDraft = '请用 /git 检查光标'
    const slashToken = detectComposerToken(midDraft, 7)
    expect(slashToken).toEqual({ kind: '/', start: 3, end: 7, query: 'git' })
    const afterSkill = applyComposerTokenReplacement(midDraft, slashToken!, '/git-workflow ')
    expect(afterSkill).toEqual({
      nextText: '请用 /git-workflow  检查光标',
      nextCaret: 3 + '/git-workflow '.length
    })

    // 2. Mid-draft @file insertion right after a skill
    const fileDraft = '/code-review @Prompt 后继续检查'
    const atToken = detectComposerToken(fileDraft, 20)
    expect(atToken).toEqual({ kind: '@', start: 13, end: 20, query: 'Prompt' })
    const afterFile = applyComposerTokenReplacement(
      fileDraft,
      atToken!,
      '@src/renderer/components/PromptComposer.tsx '
    )
    expect(afterFile).toEqual({
      nextText: '/code-review @src/renderer/components/PromptComposer.tsx  后继续检查',
      nextCaret: 13 + '@src/renderer/components/PromptComposer.tsx '.length
    })

    // 3. CRLF template insertion normalizes line endings to match DOM <textarea> caret offsets
    const crlfTemplate = '第一行\r\n第二行\r\n第三行 '
    const normalizedTpl = normalizeTextareaLineEndings(crlfTemplate)
    expect(normalizedTpl).toBe('第一行\n第二行\n第三行 ')
    const afterTpl = applyComposerTokenReplacement('/tpl', { start: 0, end: 4 }, crlfTemplate)
    expect(afterTpl).toEqual({
      nextText: '第一行\n第二行\n第三行 ',
      nextCaret: normalizedTpl.length
    })
  })

  it('keeps composer backdrop free of independent scrollbars so caret stays aligned with highlights', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/styles/04-composer-core.css'),
      'utf8'
    )
    const backdropBlock = css.match(/\.composer-textarea-backdrop\s*\{[\s\S]*?\}/)?.[0] ?? ''
    const textareaBlock = css.match(/\.composer-textarea\s*\{[\s\S]*?\}/)?.[0] ?? ''

    expect(backdropBlock).toContain('overflow: hidden;')
    expect(backdropBlock).not.toContain('scrollbar-color')
    expect(backdropBlock).not.toContain('overflow-y: auto')
    expect(backdropBlock).toContain('white-space: pre-wrap;')
    expect(backdropBlock).toContain('overflow-wrap: break-word;')
    expect(backdropBlock).toContain('tab-size: 8;')

    expect(textareaBlock).toContain('white-space: pre-wrap;')
    expect(textareaBlock).toContain('overflow-wrap: break-word;')
    expect(textareaBlock).toContain('tab-size: 8;')
  })
})
