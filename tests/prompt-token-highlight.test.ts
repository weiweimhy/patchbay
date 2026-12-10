import { describe, expect, it } from 'vitest'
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
})
