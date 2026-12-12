import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FileTreeService } from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'
import type { FileDiffSummary } from '@shared/types'
import {
  splitRelPathForDisplay,
  summarizePendingSessionDiffs
} from '@renderer/utils/chatPaneHelpers'
import {
  renderSafeMarkdownHtml,
  resolveInlineCodeFileRef,
  resolveMarkdownFileLinkMeta
} from '@renderer/utils/safeMarkdown'
import { readChatPaneSource } from './helpers/readComponentBundle'
import { readRendererStyles } from './helpers/readRendererStyles'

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
  it('classifies local workspace file hrefs with line anchors, test variants, dotfiles, and file:// URLs', () => {
    expect(resolveMarkdownFileLinkMeta('src/renderer/components/ChatPane.tsx')?.kind).toBe('react')
    expect(resolveMarkdownFileLinkMeta('tests/ChatPane.test.tsx')?.kind).toBe('react-test')
    expect(resolveMarkdownFileLinkMeta('file:///e:/apps/patchbay/src/app.ts#L10-L24')?.kind).toBe('ts')
    expect(resolveMarkdownFileLinkMeta('tests/p7-tray-close-and-notifications.test.ts')?.kind).toBe('ts-test')
    expect(resolveMarkdownFileLinkMeta('tests/helper.spec.js')?.kind).toBe('js-test')
    expect(resolveMarkdownFileLinkMeta('src/renderer/styles.css:120:4')?.kind).toBe('style')
    expect(resolveMarkdownFileLinkMeta('package.json')?.kind).toBe('json')
    expect(resolveMarkdownFileLinkMeta('docs/01-%E8%AF%B4%E6%98%8E.md')?.kind).toBe('markdown')
    expect(resolveMarkdownFileLinkMeta('scripts/sync-codex-types.ps1')?.kind).toBe('shell')
    expect(resolveMarkdownFileLinkMeta('resources/icon.ico')?.kind).toBe('image')
    expect(resolveMarkdownFileLinkMeta('.gitignore')?.kind).toBe('config')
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

  it('upgrades file-like inline codespans to clickable icon links while keeping commands/identifiers as <code>', () => {
    const md =
      '> [!WARNING]\n' +
      '> 📦 **【Git 待提交提醒】**：本次已修改 `chatPaneHelpers.ts`、`ChatPane.tsx`、`styles.css` 与 `p6-chat-scroll-search-streaming.test.ts`；需要提交时回复 `提交` 或 `归档` 即可。'

    const html = renderSafeMarkdownHtml(md)
    expect(html).toContain('href="chatPaneHelpers.ts" class="md-file-link md-file-kind-ts" data-file-kind="ts" data-file-ref="codespan"')
    expect(html).toContain('href="ChatPane.tsx" class="md-file-link md-file-kind-react" data-file-kind="react" data-file-ref="codespan"')
    expect(html).toContain('href="styles.css" class="md-file-link md-file-kind-style" data-file-kind="style" data-file-ref="codespan"')
    expect(html).toContain('href="p6-chat-scroll-search-streaming.test.ts" class="md-file-link md-file-kind-ts-test" data-file-kind="ts-test" data-file-ref="codespan"')
    expect(html).toContain('<code>提交</code>')
    expect(html).toContain('<code>归档</code>')
  })

  it('does not nest <a> tags when inline code appears inside a markdown link and rejects non-file code tokens', () => {
    const nestedHtml = renderSafeMarkdownHtml(
      '查看 [`ChatPane.tsx`](file:///e:/apps/patchbay/src/renderer/components/ChatPane.tsx)'
    )
    expect((nestedHtml.match(/<a /g) ?? []).length).toBe(1)
    expect(nestedHtml).toContain('class="md-file-link md-file-kind-react"')
    expect(nestedHtml).toContain('<code>ChatPane.tsx</code>')

    expect(resolveInlineCodeFileRef('src/main/index.ts:42')?.meta.kind).toBe('ts')
    expect(resolveInlineCodeFileRef('resources/icon.ico')?.meta.kind).toBe('image')
    expect(resolveInlineCodeFileRef('.env.example')?.meta.kind).toBe('config')
    expect(resolveInlineCodeFileRef('logs/error.log')?.meta.kind).toBe('file')

    for (const nonFile of [
      '提交',
      '归档',
      'setAppUserModelId',
      'Electron Notification Activator',
      'Electron.lnk',
      'console.log',
      'process.env',
      'Math.max',
      'example.com',
      'v1.2.3',
      'a.c',
      'https://example.com/app.ts',
      '../outside.ts',
      '--flag=test.ts'
    ]) {
      expect(resolveInlineCodeFileRef(nonFile), `should not treat "${nonFile}" as file link`).toBeNull()
    }
  })

  it('resolves bare filenames and partial paths in FileTreeService.resolveLink while preserving line ranges and security bounds', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-resolve-link-'))
    try {
      fs.mkdirSync(path.join(tmpRoot, 'src', 'renderer', 'utils'), { recursive: true })
      fs.mkdirSync(path.join(tmpRoot, 'tests'), { recursive: true })
      fs.writeFileSync(path.join(tmpRoot, 'src', 'renderer', 'utils', 'chatPaneHelpers.ts'), 'export const x = 1\n')
      fs.writeFileSync(path.join(tmpRoot, 'tests', 'p6-chat.test.ts'), 'export const y = 2\n')

      const tree = new FileTreeService(createPatchbayPaths(path.join(tmpRoot, '.appdata')))
      expect(await tree.resolveLink(tmpRoot, 'chatPaneHelpers.ts')).toEqual({
        isWorkspaceFile: true,
        relPath: 'src/renderer/utils/chatPaneHelpers.ts',
        startLine: undefined,
        endLine: undefined
      })
      expect(await tree.resolveLink(tmpRoot, 'chatPaneHelpers.ts:12-20')).toEqual({
        isWorkspaceFile: true,
        relPath: 'src/renderer/utils/chatPaneHelpers.ts',
        startLine: 12,
        endLine: 20
      })
      expect(await tree.resolveLink(tmpRoot, 'utils/chatPaneHelpers.ts#L5')).toEqual({
        isWorkspaceFile: true,
        relPath: 'src/renderer/utils/chatPaneHelpers.ts',
        startLine: 5,
        endLine: 5
      })
      expect(await tree.resolveLink(tmpRoot, '../../secret.ts')).toEqual({
        isWorkspaceFile: false
      })
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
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
    const chatSrc = readChatPaneSource()
    const wbSrc = fs.readFileSync(
      path.resolve('src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )
    const sideSrc = fs.readFileSync(
      path.resolve('src/renderer/components/SideChatDrawer.tsx'),
      'utf8'
    )
    const mobileSrc = fs.readFileSync(
      path.resolve('src/renderer/mobile/MobileChatTab.tsx'),
      'utf8'
    )
    const cssSrc = readRendererStyles()

    expect(chatSrc).toContain('session-changes-dock')
    expect(chatSrc).toContain('session-changes-file-icon')
    expect(chatSrc).toContain('session-changes-review-btn')
    expect(chatSrc).toContain('summarizePendingSessionDiffs')
    expect(wbSrc).toContain('sessionDiffsBySession')
    expect(sideSrc).toContain('renderSafeMarkdownHtml(throttledStreamingText, { streaming: true })')
    expect(mobileSrc).toContain('renderSafeMarkdownHtml(streaming.text, { streaming: true })')
    expect(cssSrc).toContain('.md-body blockquote.md-alert-warning')
    expect(cssSrc).toContain('.md-body a.md-file-link')
    expect(cssSrc).toContain(".md-body li:has(> input[type='checkbox'])")
    expect(cssSrc).toContain('.session-changes-review-btn')
  })
})
