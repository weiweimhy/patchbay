import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FileTreeService } from '@core/files/FileTreeService'
import {
  findWorkspaceSuffixCandidates,
  parseSimpleIgnoreDirNames,
  parseSvnIgnoreProplistXml
} from '@core/files/WorkspaceFileDiscovery'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { PATCHBAY_HOST_SYSTEM_INSTRUCTION } from '@core/mcp/PatchbayHostMcpServer'
import { createPatchbayPaths } from '@core/paths'
import {
  normalizeCodespanLookupHref,
  routeMarkdownHref,
  type MarkdownLinkCandidateSelection
} from '@renderer/utils/markdownLinkHelpers'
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
      // Nonexistent bare filename must return isWorkspaceFile: false instead of pointing at project root
      expect(await tree.resolveLink(tmpRoot, 'does_not_exist.png')).toEqual({
        isWorkspaceFile: false
      })
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('resolves deep files past >6000 entries generically, respects repo ignore rules, never guesses duplicates, and surfaces incomplete scans', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-generic-link-'))
    try {
      // Standard repo-owned `.gitignore` excludes build/cache dirs without any framework hardcoding
      fs.writeFileSync(
        path.join(tmpRoot, '.gitignore'),
        [
          '# Generated folders',
          '/CacheDir/',
          'TempOut/',
          'KeepDir/',
          '!KeepDir/important.txt'
        ].join('\n')
      )
      fs.mkdirSync(path.join(tmpRoot, 'CacheDir', 'Artifacts'), { recursive: true })
      fs.mkdirSync(path.join(tmpRoot, 'KeepDir'), { recursive: true })
      fs.writeFileSync(path.join(tmpRoot, 'CacheDir', 'Artifacts', 'wenli_yellow_1.png'), 'cached-noise')
      fs.writeFileSync(path.join(tmpRoot, 'CacheDir', 'Artifacts', 'direct.txt'), 'explicit-target')
      fs.writeFileSync(path.join(tmpRoot, 'KeepDir', 'important.txt'), 'negated-not-pruned')

      // Create >6200 plain entries (no Unity markers) to prove generic lookup exceeds the old 6000 cap
      for (let b = 0; b < 32; b++) {
        const dir = path.join(tmpRoot, 'data', 'buckets', `b${String(b).padStart(2, '0')}`)
        fs.mkdirSync(dir, { recursive: true })
        for (let f = 0; f < 200; f++) {
          fs.writeFileSync(path.join(dir, `item_${f}.txt`), '')
        }
      }

      const targetRel =
        'Assets/PrestreamingAssets/Canvases/_Atlases/TimeSpaceCapture/TimeSpaceCapture/wenli_yellow_1.png'
      const targetAbs = path.join(tmpRoot, targetRel)
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true })
      fs.writeFileSync(targetAbs, 'png-bytes')
      fs.writeFileSync(`${targetAbs}.meta`, 'guid: 123')

      const tree = new FileTreeService(createPatchbayPaths(path.join(tmpRoot, '.appdata')))

      // 1. Unique bare filename resolves past >6000 entries while honoring `.gitignore` (`/CacheDir/`)
      expect(await tree.resolveLink(tmpRoot, 'wenli_yellow_1.png')).toEqual({
        isWorkspaceFile: true,
        relPath: targetRel,
        startLine: undefined,
        endLine: undefined
      })

      // 2. Partial suffix path & `.meta` file work via the exact same generic walker (no special cases)
      expect(await tree.resolveLink(tmpRoot, 'TimeSpaceCapture/wenli_yellow_1.png')).toEqual({
        isWorkspaceFile: true,
        relPath: targetRel,
        startLine: undefined,
        endLine: undefined
      })
      expect(await tree.resolveLink(tmpRoot, 'wenli_yellow_1.png.meta')).toEqual({
        isWorkspaceFile: true,
        relPath: `${targetRel}.meta`,
        startLine: undefined,
        endLine: undefined
      })

      // 3. Explicit exact path inside ignored directory still resolves via Step 1a stat
      expect(await tree.resolveLink(tmpRoot, 'CacheDir/Artifacts/direct.txt')).toEqual({
        isWorkspaceFile: true,
        relPath: 'CacheDir/Artifacts/direct.txt',
        startLine: undefined,
        endLine: undefined
      })

      // 4. Negated `.gitignore` directory (`!KeepDir/...`) is NOT pruned
      expect(await tree.resolveLink(tmpRoot, 'important.txt')).toEqual({
        isWorkspaceFile: true,
        relPath: 'KeepDir/important.txt',
        startLine: undefined,
        endLine: undefined
      })

      // 5. Explicit relative `./missing.png` NEVER silently substitutes another file elsewhere in repo
      expect(await tree.resolveLink(tmpRoot, './wenli_yellow_1.png')).toEqual({
        isWorkspaceFile: false
      })

      // 6. Duplicate bare filename NEVER silently picks one: returns candidates and triggers picker
      const shallowRivalRel = 'Assets/Effects/wenli_yellow_1.png'
      const shallowRivalAbs = path.join(tmpRoot, shallowRivalRel)
      fs.mkdirSync(path.dirname(shallowRivalAbs), { recursive: true })
      fs.writeFileSync(shallowRivalAbs, 'other-png')

      const dupRes = await tree.resolveLink(tmpRoot, 'wenli_yellow_1.png:10-20')
      expect(dupRes).toEqual({
        isWorkspaceFile: false,
        candidates: [shallowRivalRel, targetRel],
        startLine: 10,
        endLine: 20
      })

      // Explicit path coexisting with duplicate still resolves directly
      expect(await tree.resolveLink(tmpRoot, targetRel)).toEqual({
        isWorkspaceFile: true,
        relPath: targetRel,
        startLine: undefined,
        endLine: undefined
      })

      // routeMarkdownHref delegates ambiguous hits to selectCandidate without auto-opening
      const opened: string[] = []
      const selections: MarkdownLinkCandidateSelection[] = []
      const kind = await routeMarkdownHref('wenli_yellow_1.png:10-20', 'proj-1', {
        openExternal: vi.fn(),
        resolveWorkspaceLink: async (_pid, href) => tree.resolveLink(tmpRoot, href),
        openFile: (rel) => {
          opened.push(rel)
        },
        selectCandidate: (sel) => {
          selections.push(sel)
        }
      })
      expect(kind).toBe('ambiguous')
      expect(opened).toEqual([])
      expect(selections).toEqual([
        {
          target: 'wenli_yellow_1.png:10-20',
          candidates: [shallowRivalRel, targetRel],
          incomplete: undefined,
          startLine: 10,
          endLine: 20
        }
      ])

      // 7. Deleting the rival takes effect immediately (no stale cache or manual invalidation needed)
      fs.unlinkSync(shallowRivalAbs)
      expect(await tree.resolveLink(tmpRoot, 'wenli_yellow_1.png')).toEqual({
        isWorkspaceFile: true,
        relPath: targetRel,
        startLine: undefined,
        endLine: undefined
      })

      // 8. Truncated scan with 1 discovered candidate MUST NOT claim unique match
      const tinyBudgetTree = new FileTreeService(createPatchbayPaths(path.join(tmpRoot, '.appdata')), {
        suffixLookup: { maxVisited: 50, disableGit: true }
      })
      fs.writeFileSync(path.join(tmpRoot, 'KeepDir', 'early_hit.txt'), 'hi')
      const truncatedHit = await tinyBudgetTree.resolveLink(tmpRoot, 'early_hit.txt')
      expect(truncatedHit.isWorkspaceFile).toBe(false)
      expect(truncatedHit.incomplete).toBe(true)
      expect(truncatedHit.candidates).toEqual(['KeepDir/early_hit.txt'])

      // Truncated scan with 0 discovered candidates reports incomplete: true
      const truncatedMiss = await tinyBudgetTree.resolveLink(tmpRoot, 'never_reached_file.png')
      expect(truncatedMiss).toEqual({
        isWorkspaceFile: false,
        incomplete: true
      })
      await expect(
        routeMarkdownHref('never_reached_file.png', 'proj-1', {
          openExternal: vi.fn(),
          resolveWorkspaceLink: async (_pid, href) => tinyBudgetTree.resolveLink(tmpRoot, href),
          openFile: vi.fn()
        })
      ).rejects.toThrow('搜索范围受限')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('uses Git ls-files when inside a Git repo, parses SVN ignore XML, protects explicit relative doc links, and enforces remote policy & Host Bridge citation rules', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-git-link-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: tmpRoot })
      fs.writeFileSync(path.join(tmpRoot, '.gitignore'), 'IgnoredCache/\n')
      fs.mkdirSync(path.join(tmpRoot, 'IgnoredCache'), { recursive: true })
      fs.mkdirSync(path.join(tmpRoot, 'docs'), { recursive: true })
      fs.mkdirSync(path.join(tmpRoot, 'other', 'docs'), { recursive: true })
      fs.mkdirSync(path.join(tmpRoot, 'src', 'deep'), { recursive: true })
      fs.writeFileSync(path.join(tmpRoot, 'IgnoredCache', 'unique_asset.png'), 'ignored-copy')
      fs.writeFileSync(path.join(tmpRoot, 'src', 'deep', 'unique_asset.png'), 'real-copy')
      fs.writeFileSync(path.join(tmpRoot, 'docs', 'guide.md'), '# Guide\n')
      fs.writeFileSync(path.join(tmpRoot, 'other', 'docs', 'missing.ts'), 'export const wrong = 1\n')
      fs.writeFileSync(path.join(tmpRoot, 'src', 'app.ts'), 'export const app = 1\n')

      const tree = new FileTreeService(createPatchbayPaths(path.join(tmpRoot, '.appdata')))

      // Git ls-files finds untracked non-ignored file while ignoring IgnoredCache/
      expect(await tree.resolveLink(tmpRoot, 'unique_asset.png')).toEqual({
        isWorkspaceFile: true,
        relPath: 'src/deep/unique_asset.png',
        startLine: undefined,
        endLine: undefined
      })

      // Non-explicit relative link falls back from docs/src/app.ts to src/app.ts
      const opened: string[] = []
      await routeMarkdownHref('src/app.ts', 'proj-1', {
        baseFileRelPath: 'docs/guide.md',
        openExternal: vi.fn(),
        resolveWorkspaceLink: async (_pid, href) => tree.resolveLink(tmpRoot, href),
        openFile: (rel) => {
          opened.push(rel)
        }
      })
      expect(opened).toEqual(['src/app.ts'])

      // Explicit relative `./missing.ts` inside `docs/guide.md` MUST NOT resolve to `other/docs/missing.ts`
      await expect(
        routeMarkdownHref('./missing.ts', 'proj-1', {
          baseFileRelPath: 'docs/guide.md',
          openExternal: vi.fn(),
          resolveWorkspaceLink: async (_pid, href) => tree.resolveLink(tmpRoot, href),
          openFile: vi.fn()
        })
      ).rejects.toThrow('未在工作区找到可打开的文件')

      // Codespan synthetic `./` normalization strips only bare `filename:line` refs
      expect(normalizeCodespanLookupHref('./ChatPane.tsx:42', true)).toBe('ChatPane.tsx:42')
      expect(normalizeCodespanLookupHref('./missing.ts', true)).toBe('./missing.ts')
      expect(normalizeCodespanLookupHref('./ChatPane.tsx:42', false)).toBe('./ChatPane.tsx:42')

      // Unreadable directory marks BFS lookup incomplete
      const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementationOnce(async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      })
      try {
        const failedLookup = await findWorkspaceSuffixCandidates(tmpRoot, 'app.ts', {
          disableGit: true
        })
        expect(failedLookup.complete).toBe(false)
      } finally {
        readdirSpy.mockRestore()
      }

      // Generic SVN ignore XML & gitignore parsers
      const svnParsed = parseSvnIgnoreProplistXml(
        '<properties><target path=".">' +
          '<property name="svn:ignore">Library\nTemp/\n*.tmp\n</property>' +
          '<property name="svn:global-ignores">DerivedCache\n</property>' +
          '</target></properties>'
      )
      expect(svnParsed.rootOnly.has('library')).toBe(true)
      expect(svnParsed.rootOnly.has('temp')).toBe(true)
      expect(svnParsed.anyDepth.has('derivedcache')).toBe(true)

      const giParsed = parseSimpleIgnoreDirNames('/RootOnly/\nEverywhere/\n!Everywhere/keep.ts\n', 'gitignore')
      expect(giParsed.rootOnly.has('rootonly')).toBe(true)
      expect(giParsed.anyDepth.has('everywhere')).toBe(false)

      // Host Bridge instructs agents to cite exact workspace-relative Markdown links
      expect(PATCHBAY_HOST_SYSTEM_INSTRUCTION).toContain('workspace-relative path')

      // RemotePolicyGuard validates resolveWorkspaceLink inputs, strips extra args & enforces rate limit
      const guard = new RemotePolicyGuard(createPatchbayPaths(path.join(tmpRoot, '.appdata')), {
        searchRateLimitMax: 2,
        searchRateLimitWindowMs: 10_000
      })
      const remoteCfg = {
        enabled: true,
        host: '127.0.0.1' as const,
        port: 0,
        publicBaseUrl: null,
        allowRemoteDiscard: false,
        forceApprovalForRemote: true,
        allowRemoteTerminal: false,
        allowRemoteExternalIde: false,
        maxActiveConnections: 4
      }
      const ok = guard.evaluateRpc(
        'resolveWorkspaceLink',
        ['proj-1', 'src/app.ts', null, { extraUntrusted: true }],
        remoteCfg,
        'remote-desktop'
      )
      expect(ok.allowed).toBe(true)
      expect(ok.args).toEqual(['proj-1', 'src/app.ts', null])
      expect(
        guard.evaluateRpc('resolveWorkspaceLink', ['proj-1', 'a'.repeat(3000)], remoteCfg, 'remote-desktop').allowed
      ).toBe(false)
      expect(
        guard.evaluateRpc('resolveWorkspaceLink', ['proj-1', 'bad\npath.ts'], remoteCfg, 'remote-desktop').allowed
      ).toBe(false)
      expect(
        guard.evaluateRpc('resolveWorkspaceLink', ['proj-1', 'src/app.ts'], remoteCfg, 'remote-desktop').allowed
      ).toBe(true)
      // 3rd valid call within window hits rate limit
      expect(
        guard.evaluateRpc('resolveWorkspaceLink', ['proj-1', 'src/app.ts'], remoteCfg, 'remote-desktop').allowed
      ).toBe(false)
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
    expect(mobileSrc).toContain('renderSafeMarkdownHtml(throttledStreamingText, {')
    expect(cssSrc).toContain('.md-body blockquote.md-alert-warning')
    expect(cssSrc).toContain('.md-body a.md-file-link')
    expect(cssSrc).toContain(".md-body li:has(> input[type='checkbox'])")
    expect(cssSrc).toContain('.session-changes-review-btn')
  })
})
