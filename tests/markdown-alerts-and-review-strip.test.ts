import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { FileDiffSummary } from '@shared/types'
import {
  splitRelPathForDisplay,
  summarizePendingSessionDiffs
} from '@renderer/utils/chatPaneHelpers'
import {
  renderSafeMarkdownHtml,
  resolveMarkdownFileLinkMeta
} from '@renderer/utils/safeMarkdown'

describe('GFM Alerts semantic callout rendering', () => {
  it('renders all 5 GFM alert kinds with semantic classes and strips raw [!TYPE] markers', () => {
    const cases = [
      { raw: 'NOTE', kind: 'note', body: '普通说明内容' },
      { raw: 'TIP', kind: 'tip', body: '实用技巧提示' },
      { raw: 'IMPORTANT', kind: 'important', body: '关键变更信息' },
      { raw: 'WARNING', kind: 'warning', body: '存在未提交改动' },
      { raw: 'caution', kind: 'caution', body: '高危破坏性操作' }
    ] as const

    for (const c of cases) {
      const md = `> [!${c.raw}]\n> ${c.body}`
      const html = renderSafeMarkdownHtml(md)
      expect(html).toContain(`class="md-alert md-alert-${c.kind}"`)
      expect(html).toContain(`data-alert-kind="${c.kind}"`)
      expect(html).toContain(`<span class="md-alert-label">${c.kind.toUpperCase()}</span>`)
      expect(html).toContain(c.body)
      expect(html).not.toContain(`[!${c.raw}]`)
    }
  })

  it('supports inline same-line alert text, multi-paragraph lists, and keeps XSS neutralized inside alerts', () => {
    const md = [
      '> [!WARNING] **【Git 待提交提醒】** 本轮修改了 [ChatPane.tsx](file:///e:/apps/patchbay/src/renderer/components/ChatPane.tsx)',
      '>',
      '> - 第一条 <script>alert(1)</script>',
      '> - [bad](javascript:alert(2))'
    ].join('\n')

    const html = renderSafeMarkdownHtml(md)
    expect(html).toContain('class="md-alert md-alert-warning"')
    expect(html).toContain('<strong>【Git 待提交提醒】</strong>')
    expect(html).toContain('md-file-kind-react')
    expect(html).toContain('<ul>')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  it('does not misclassify regular blockquotes, markdown links starting with [!NOTE], or glued text', () => {
    const normal = renderSafeMarkdownHtml('> 普通引用文本')
    expect(normal).toContain('<blockquote>')
    expect(normal).not.toContain('md-alert')

    const linkLike = renderSafeMarkdownHtml('> [!NOTE](https://example.com) 说明')
    expect(linkLike).toContain('<blockquote>')
    expect(linkLike).not.toContain('md-alert')
    expect(linkLike).toContain('href="https://example.com"')

    const glued = renderSafeMarkdownHtml('> [!WARNING]紧贴正文')
    expect(glued).toContain('<blockquote>')
    expect(glued).not.toContain('md-alert')
  })
})

describe('Markdown workspace file link icons', () => {
  it('classifies local workspace file hrefs with line anchors and file:// URLs', () => {
    expect(resolveMarkdownFileLinkMeta('src/renderer/components/ChatPane.tsx')?.kind).toBe('react')
    expect(resolveMarkdownFileLinkMeta('file:///e:/apps/patchbay/src/app.ts#L10-L24')?.kind).toBe('ts')
    expect(resolveMarkdownFileLinkMeta('src/renderer/styles.css:120:4')?.kind).toBe('style')
    expect(resolveMarkdownFileLinkMeta('package.json')?.kind).toBe('json')
    expect(resolveMarkdownFileLinkMeta('docs/01-%E8%AF%B4%E6%98%8E.md')?.kind).toBe('markdown')
    expect(resolveMarkdownFileLinkMeta('scripts/sync-codex-types.ps1')?.kind).toBe('shell')
    expect(resolveMarkdownFileLinkMeta('Dockerfile')?.kind).toBe('file')
  })

  it('ignores external URLs, mailto, in-page anchors, and directory paths', () => {
    expect(resolveMarkdownFileLinkMeta('https://example.com/app.tsx')).toBeNull()
    expect(resolveMarkdownFileLinkMeta('mailto:dev@example.com')).toBeNull()
    expect(resolveMarkdownFileLinkMeta('#section-1')).toBeNull()
    expect(resolveMarkdownFileLinkMeta('src/renderer/components/')).toBeNull()
    expect(resolveMarkdownFileLinkMeta('src/renderer/components')).toBeNull()
  })

  it('renders file-kind classes on local file links while keeping external links plain', () => {
    const html = renderSafeMarkdownHtml(
      '修改了 [ChatPane.tsx](src/renderer/components/ChatPane.tsx#L10) 并参考 [文档](https://example.com/doc.md)'
    )
    expect(html).toContain('class="md-file-link md-file-kind-react"')
    expect(html).toContain('data-file-kind="react"')
    expect(html).toContain('<span class="md-file-label">ChatPane.tsx</span>')
    expect(html).toContain('<a href="https://example.com/doc.md">文档</a>')
  })
})

describe('Session pending changes summary & shared workbenchStore sync', () => {
  const makeDiff = (overrides: Partial<FileDiffSummary>): FileDiffSummary => ({
    relPath: 'src/a.ts',
    status: 'modified',
    hasBaseline: true,
    externalConflict: false,
    hunkCount: 1,
    addedLineCount: 10,
    removedLineCount: 2,
    updatedAt: 1000,
    ...overrides
  })

  it('filters out accepted/reverted files, orders conflicts first, and sums line stats', () => {
    const summary = summarizePendingSessionDiffs([
      makeDiff({ relPath: 'src/accepted.ts', status: 'accepted', addedLineCount: 99, removedLineCount: 99 }),
      makeDiff({ relPath: 'src/reverted.ts', status: 'reverted', addedLineCount: 50, removedLineCount: 50 }),
      makeDiff({ relPath: 'src/older.ts', status: 'modified', addedLineCount: 12, removedLineCount: 4, updatedAt: 100 }),
      makeDiff({
        relPath: 'src/conflict.ts',
        status: 'modified',
        externalConflict: true,
        addedLineCount: 3,
        removedLineCount: 1,
        updatedAt: 50
      }),
      makeDiff({
        relPath: 'src/new-file.tsx',
        status: 'added',
        addedLineCount: 31,
        removedLineCount: 0,
        statsSkipped: true,
        updatedAt: 200
      })
    ])

    expect(summary.fileCount).toBe(3)
    expect(summary.totalAdded).toBe(46)
    expect(summary.totalRemoved).toBe(5)
    expect(summary.conflictCount).toBe(1)
    expect(summary.hasSkippedStats).toBe(true)
    expect(summary.files.map((f) => f.relPath)).toEqual([
      'src/conflict.ts',
      'src/new-file.tsx',
      'src/older.ts'
    ])
    expect(summary.firstRelPath).toBe('src/conflict.ts')

    expect(summarizePendingSessionDiffs([makeDiff({ status: 'accepted' })]).fileCount).toBe(0)
  })

  it('splits relative paths cleanly for display across slash variants', () => {
    expect(splitRelPathForDisplay('src/renderer/components/ChatPane.tsx')).toEqual({
      baseName: 'ChatPane.tsx',
      dirPath: 'src/renderer/components'
    })
    expect(splitRelPathForDisplay('src\\renderer\\styles.css')).toEqual({
      baseName: 'styles.css',
      dirPath: 'src/renderer'
    })
    expect(splitRelPathForDisplay('AGENTS.md')).toEqual({
      baseName: 'AGENTS.md',
      dirPath: ''
    })
  })

  it('deduplicates concurrent refreshSessionDiffs and lets force:true supersede stale responses', async () => {
    const storeModule = '@renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)

    let resolveFirst!: (val: FileDiffSummary[]) => void
    let resolveSecond!: (val: FileDiffSummary[]) => void
    const listSessionDiffs = vi
      .fn<(sessionId: string) => Promise<FileDiffSummary[]>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          })
      )

    const store = createWorkbenchStore({
      listDirectory: vi.fn(async () => []),
      readProjectFile: vi.fn(),
      getFileDiff: vi.fn(),
      listSessionDiffs,
      getVcsKind: vi.fn(async () => 'none'),
      getVcsStatus: vi.fn(async () => []),
      getVcsLog: vi.fn(async () => []),
      getVcsCommitDiff: vi.fn(async () => []),
      getVcsBlame: vi.fn(async () => []),
      listTerminals: vi.fn(async () => []),
      createTerminal: vi.fn(),
      closeTerminal: vi.fn(async () => {})
    })

    // Non-forced concurrent calls share the same in-flight promise
    const p1 = store.getState().refreshSessionDiffs('sess-1')
    const p2 = store.getState().refreshSessionDiffs('sess-1')
    expect(listSessionDiffs).toHaveBeenCalledTimes(1)

    // A forced refresh after a mutation starts a newer request whose result must win
    const p3 = store.getState().refreshSessionDiffs('sess-1', { force: true })
    expect(listSessionDiffs).toHaveBeenCalledTimes(2)

    const newer = [makeDiff({ relPath: 'src/after-accept.ts', addedLineCount: 2 })]
    const stale = [makeDiff({ relPath: 'src/before-accept.ts', addedLineCount: 20 })]

    resolveSecond(newer)
    await p3
    expect(store.getState().sessionDiffsBySession['sess-1']).toEqual(newer)

    // Resolving the older stale request afterwards must NOT clobber newer state
    resolveFirst(stale)
    await Promise.all([p1, p2])
    expect(store.getState().sessionDiffsBySession['sess-1']).toEqual(newer)

    store.getState().reset()
    expect(store.getState().sessionDiffsBySession).toEqual({})
  })

  it('wires Review strip in ChatPane and shared sessionDiffsBySession in RightWorkbench', () => {
    const chatSrc = fs.readFileSync(
      path.resolve('src/renderer/components/ChatPane.tsx'),
      'utf8'
    )
    const wbSrc = fs.readFileSync(
      path.resolve('src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )
    const cssSrc = fs.readFileSync(path.resolve('src/renderer/styles.css'), 'utf8')

    expect(chatSrc).toContain('session-changes-dock')
    expect(chatSrc).toContain('session-changes-review-btn')
    expect(chatSrc).toContain('summarizePendingSessionDiffs')
    expect(wbSrc).toContain('sessionDiffsBySession')
    expect(cssSrc).toContain('.md-body blockquote.md-alert-warning')
    expect(cssSrc).toContain('.md-body a.md-file-link')
    expect(cssSrc).toContain('.session-changes-review-btn')
  })
})
