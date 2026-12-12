import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPatchbayPaths } from '@core/paths'
import { FileTreeService, parseExternalLocalFileHref } from '@core/files/FileTreeService'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import {
  isBlockedLocalOpenExecutable,
  resolveLocalOpenTargetDecision
} from '../src/main/security/mainSecurityHelpers'
import {
  isLikelyExternalLocalHref,
  resolveRelativeMarkdownHref,
  routeMarkdownHref
} from '../src/renderer/utils/markdownLinkHelpers'
import {
  renderSafeMarkdownHtml,
  resolveInlineCodeFileRef
} from '../src/renderer/utils/safeMarkdown'
import {
  classifyComposerDragTransfer,
  extractDraggableChatTarget,
  insertTextAtDraftSelection,
  normalizeDraggedFileHrefToReference,
  parseChatDraggedFilePayload,
  parseChatDraggedTextPayload,
  PATCHBAY_CHAT_FILE_MIME,
  PATCHBAY_CHAT_TEXT_MIME,
  serializeChatDraggedFilePayload,
  serializeChatDraggedTextPayload,
  shouldResolveDraggedFileInWorkspace
} from '../src/renderer/utils/chatDragHelpers'
import { serializeProjectWorkbenchMeta } from '../src/renderer/utils/workbenchHelpers'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('External non-workspace local file reading & security boundaries', () => {
  it('parses and reads external text/binary files with line ranges while blocking UNC, ADS, and non-file schemes', async () => {
    const dataDir = makeTempDir('patchbay-ext-data-')
    const extDir = makeTempDir('patchbay-ext-files-')
    const mdFile = path.join(extDir, '外部 笔记.md')
    const binFile = path.join(extDir, 'report.pdf')
    fs.writeFileSync(mdFile, '# 外部文档\nline 2\nline 3\n', 'utf8')
    fs.writeFileSync(binFile, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]))

    const tree = new FileTreeService(createPatchbayPaths(dataDir))

    const viaFileUrl = await tree.readExternalFile(`${pathToFileURL(mdFile).href}#L2-L3`)
    expect(viaFileUrl.isExternal).toBe(true)
    expect(viaFileUrl.isBinary).toBe(false)
    expect(viaFileUrl.content).toContain('# 外部文档')
    expect(viaFileUrl.startLine).toBe(2)
    expect(viaFileUrl.endLine).toBe(3)
    expect(viaFileUrl.absPath).toBe(path.resolve(mdFile))

    const viaPlainPath = await tree.readExternalFile(`${mdFile}:2`)
    expect(viaPlainPath.isExternal).toBe(true)
    expect(viaPlainPath.startLine).toBe(2)
    expect(viaPlainPath.endLine).toBe(2)

    const viaBin = await tree.readExternalFile(binFile)
    expect(viaBin.isExternal).toBe(true)
    expect(viaBin.isBinary).toBe(true)

    // Home expansion (~/)
    const homeParsed = parseExternalLocalFileHref('~/notes/spec.md#L4', extDir)
    expect(homeParsed).toEqual({
      absPath: path.resolve(path.join(extDir, 'notes', 'spec.md')),
      normalizedPath: path.resolve(path.join(extDir, 'notes', 'spec.md')).replace(/\\/g, '/'),
      startLine: 4,
      endLine: 4
    })

    // Security rejections
    expect(parseExternalLocalFileHref('\\\\evil-server\\share\\a.txt')).toBeNull()
    expect(parseExternalLocalFileHref('//evil-server/share/a.txt')).toBeNull()
    expect(parseExternalLocalFileHref('https://example.com/a.md')).toBeNull()
    expect(parseExternalLocalFileHref('javascript:alert(1)')).toBeNull()
    expect(parseExternalLocalFileHref('C:\\tmp\\file.txt::$DATA')).toBeNull()
    expect(parseExternalLocalFileHref('src/relative.ts')).toBeNull()
    await expect(tree.readExternalFile(extDir)).rejects.toThrow(/文件夹/)
    await expect(tree.readExternalFile(path.join(extDir, 'missing.md'))).rejects.toThrow(/不存在/)

    const envSecret = path.join(extDir, '.env')
    fs.writeFileSync(envSecret, 'API_KEY=secret\n', 'utf8')
    await expect(tree.readExternalFile(envSecret)).rejects.toThrow(/安全策略已拦截/)
  })

  it('blocks dangerous executable extensions from direct shell.openPath execution', () => {
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\setup.exe')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\run.bat ')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\script.ps1.')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\shortcut.lnk')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\app.msix')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\payload.js')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\link.url')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\innocent.txt::$DATA')).toBe(true)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\report.pdf')).toBe(false)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\notes.md')).toBe(false)
    expect(isBlockedLocalOpenExecutable('C:\\Downloads\\photo.png')).toBe(false)
  })

  it('blocks credential paths and enforces realpath target checks for openLocalPath decisions', async () => {
    const dir = makeTempDir('patchbay-open-local-sec-')
    const docPath = path.join(dir, 'notes.md')
    const envPath = path.join(dir, '.env')
    const execPath = path.join(dir, 'payload.exe')
    const linkToCred = path.join(dir, 'innocent-doc.md')
    const linkToExec = path.join(dir, 'report.md')
    fs.writeFileSync(docPath, '# ok\n', 'utf8')
    fs.writeFileSync(envPath, 'SECRET=1\n', 'utf8')
    fs.writeFileSync(execPath, 'MZ', 'utf8')
    fs.writeFileSync(linkToCred, 'link stub', 'utf8')
    fs.writeFileSync(linkToExec, 'link stub', 'utf8')

    // Regular workspace/user document opens normally
    const normalRes = await resolveLocalOpenTargetDecision(docPath)
    expect(normalRes).toMatchObject({ ok: true, mode: 'open', absPath: docPath })

    // Credential file (.env) is blocked even with revealInFolder requested
    const envRes = await resolveLocalOpenTargetDecision(envPath)
    expect(envRes.ok).toBe(false)
    const envRevealRes = await resolveLocalOpenTargetDecision(envPath, { revealInFolder: true })
    expect(envRevealRes.ok).toBe(false)

    // Symlink resolving to credential file or executable cannot bypass via benign extension
    const origRealpath = fs.promises.realpath.bind(fs.promises)
    const realpathSpy = vi.spyOn(fs.promises, 'realpath').mockImplementation(async (p) => {
      if (String(p) === linkToCred) return envPath
      if (String(p) === linkToExec) return execPath
      return origRealpath(p)
    })
    try {
      const symlinkCredRes = await resolveLocalOpenTargetDecision(linkToCred)
      expect(symlinkCredRes.ok).toBe(false)

      const symlinkExecRes = await resolveLocalOpenTargetDecision(linkToExec)
      expect(symlinkExecRes).toMatchObject({ ok: true, mode: 'reveal', absPath: linkToExec })
    } finally {
      realpathSpy.mockRestore()
    }
  })

  it('denies readExternalFile and openLocalPath to remote clients via RemotePolicyGuard', () => {
    const dataDir = makeTempDir('patchbay-remote-policy-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataDir))
    const cfg = {
      ...DEFAULT_SETTINGS.remoteGateway!,
      enabled: true,
      allowRemoteDiscard: true,
      forceApprovalForRemote: false,
      allowRemoteTerminal: true,
      allowRemoteExternalIde: true
    }
    const readVerdict = guard.evaluateRpc(
      'readExternalFile',
      ['C:\\Users\\dev\\notes.md'],
      cfg,
      'remote-desktop'
    )
    const openVerdict = guard.evaluateRpc(
      'openLocalPath',
      ['C:\\Users\\dev\\notes.md'],
      cfg,
      'remote-desktop'
    )
    expect(readVerdict.allowed).toBe(false)
    expect(readVerdict.code).toBe('REMOTE_POLICY_DENIED')
    expect(openVerdict.allowed).toBe(false)
    expect(openVerdict.code).toBe('REMOTE_POLICY_DENIED')
  })
})

describe('Markdown external file recognition, link routing, and workbench preview tabs', () => {
  it('recognizes external file paths, file:/// URLs, Windows paths with spaces, and [Attached file:] tokens', () => {
    expect(resolveInlineCodeFileRef('file:///C:/Users/dev/notes.md#L10')?.href).toBe(
      'file:///C:/Users/dev/notes.md#L10'
    )
    expect(resolveInlineCodeFileRef('C:\\Users\\dev\\My Docs\\report.pdf')?.href).toBe(
      'C:\\Users\\dev\\My Docs\\report.pdf'
    )
    expect(resolveInlineCodeFileRef('C:\\Users\\dev\\metrics.csv')?.href).toBe(
      'C:\\Users\\dev\\metrics.csv'
    )
    // CLI flags inside inline code remain rejected
    expect(resolveInlineCodeFileRef('C:\\bin\\tool.exe -o out.txt')).toBeNull()

    const html = renderSafeMarkdownHtml(
      '请检查 [Attached file: plan.md at C:\\Users\\dev\\plan.md] 和 [Attached file: broken',
      { highlightPromptTokens: true }
    )
    expect(html).toContain('class="md-file-link md-prompt-token md-prompt-token-file')
    expect(html).toContain('href="C:\\Users\\dev\\plan.md"')
    expect(html).toContain('[Attached file: broken')
  })

  it('routes non-workspace local file links to openExternalFile (including sibling links and missing projectId)', async () => {
    expect(isLikelyExternalLocalHref('file:///C:/Users/dev/a.md')).toBe(true)
    expect(isLikelyExternalLocalHref('C:\\Users\\dev\\a.md')).toBe(true)
    expect(isLikelyExternalLocalHref('~/notes/a.md')).toBe(true)
    expect(isLikelyExternalLocalHref('/tmp/a.md')).toBe(true)
    expect(isLikelyExternalLocalHref('\\\\server\\share\\a.md')).toBe(false)
    expect(isLikelyExternalLocalHref('src/App.tsx')).toBe(false)

    // Preserves POSIX root when resolving relative links from an external POSIX Markdown file
    expect(resolveRelativeMarkdownHref('./sibling.md', '/tmp/notes/index.md')).toEqual({
      resolvedHref: '/tmp/notes/sibling.md',
      explicitRelative: true
    })

    const openedExternal: string[] = []
    const kind1 = await routeMarkdownHref('file:///C:/Users/dev/outside.md#L5', 'proj-1', {
      openExternal: vi.fn(),
      resolveWorkspaceLink: async () => ({ isWorkspaceFile: false }),
      openFile: vi.fn(),
      openExternalFile: async (href) => {
        openedExternal.push(href)
      }
    })
    expect(kind1).toBe('external-file')
    expect(openedExternal).toEqual(['file:///C:/Users/dev/outside.md#L5'])

    // Works even when no projectId is selected
    const kind2 = await routeMarkdownHref('C:\\Users\\dev\\no-proj.md', undefined, {
      openExternal: vi.fn(),
      resolveWorkspaceLink: vi.fn(),
      openFile: vi.fn(),
      openExternalFile: async (href) => {
        openedExternal.push(href)
      }
    })
    expect(kind2).toBe('external-file')
    expect(openedExternal).toEqual([
      'file:///C:/Users/dev/outside.md#L5',
      'C:\\Users\\dev\\no-proj.md'
    ])

    // Sibling relative link inside an external Markdown file falls back to openExternalFile
    const kind3 = await routeMarkdownHref('./sibling.md', 'proj-1', {
      baseFileRelPath: 'C:/Users/dev/notes/index.md',
      openExternal: vi.fn(),
      resolveWorkspaceLink: async () => ({ isWorkspaceFile: false }),
      openFile: vi.fn(),
      openExternalFile: async (href) => {
        openedExternal.push(href)
      }
    })
    expect(kind3).toBe('external-file')
    expect(openedExternal[2]).toBe('C:/Users/dev/notes/sibling.md')
  })

  it('opens, refreshes, persists, and rehydrates external file preview tabs in workbenchStore', async () => {
    const storeModule = '../src/renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)
    const readExternalFile = vi.fn(async (rawHref: string) => ({
      relPath: 'C:/Users/dev/notes.md',
      absPath: 'C:\\Users\\dev\\notes.md',
      content: `# Loaded from ${rawHref}`,
      encoding: 'utf-8',
      lineEnding: 'LF' as const,
      isBinary: false,
      truncated: false,
      lineCount: 1,
      mtimeMs: 1000,
      isExternal: true as const,
      startLine: 3,
      endLine: 5
    }))
    const readProjectFile = vi.fn()

    const store = createWorkbenchStore({
      listDirectory: async () => [],
      readProjectFile,
      readExternalFile,
      getFileDiff: vi.fn(),
      getVcsKind: async () => 'none',
      getVcsStatus: async () => [],
      getVcsLog: async () => [],
      getVcsCommitDiff: async () => [],
      getVcsBlame: async () => [],
      listTerminals: async () => [],
      createTerminal: vi.fn(),
      closeTerminal: vi.fn()
    })

    store.getState().ensureProject('p1')
    await store.getState().openExternalFilePreview('p1', 'file:///C:/Users/dev/notes.md#L3-L5')

    const tab = store
      .getState()
      .byProject['p1']?.tabs.find((t: { id: string }) => t.id === 'preview:ext:C:/Users/dev/notes.md')
    expect(tab).toBeDefined()
    expect(tab?.isExternal).toBe(true)
    expect(tab?.startLine).toBe(3)
    expect(tab?.endLine).toBe(5)
    expect(readProjectFile).not.toHaveBeenCalled()

    // Persisted tab metadata keeps isExternal flag
    const serialized = serializeProjectWorkbenchMeta({
      tabs: store.getState().byProject['p1']!.tabs,
      activeTabId: store.getState().byProject['p1']!.activeTabId,
      expandedDirs: {},
      tabScrollById: {}
    })
    expect(serialized.tabs.find((t) => t.id === tab?.id)?.isExternal).toBe(true)

    // Refresh uses readExternalFile rather than readProjectFile
    await store.getState().refreshFilePreview('p1', 'C:/Users/dev/notes.md', { isExternal: true })
    expect(readExternalFile).toHaveBeenCalledTimes(2)
    expect(readProjectFile).not.toHaveBeenCalled()
  })
})

describe('Chat area drag-and-drop to composer helpers', () => {
  it('extracts draggable file links, tool-call file targets, and web URLs while ignoring anchors', () => {
    const fileAnchor = {
      closest: (sel: string) => (sel === 'a[href]' ? fileAnchor : null),
      getAttribute: (name: string) =>
        name === 'href' ? 'file:///C:/Users/dev/notes.md#L10' : null,
      querySelector: () => ({ textContent: 'notes.md' }),
      textContent: 'notes.md'
    }
    expect(extractDraggableChatTarget(fileAnchor)).toEqual({
      kind: 'file',
      href: 'file:///C:/Users/dev/notes.md#L10',
      label: 'notes.md'
    })

    const toolBtn = {
      closest: (sel: string) => (sel === '[data-drag-file-path]' ? toolBtn : null),
      getAttribute: (name: string) =>
        name === 'data-drag-file-path'
          ? 'C:\\Users\\dev\\external.ts'
          : name === 'data-drag-file-label'
            ? 'external.ts'
            : null,
      textContent: '预览'
    }
    expect(extractDraggableChatTarget(toolBtn)).toEqual({
      kind: 'file',
      href: 'C:\\Users\\dev\\external.ts',
      label: 'external.ts'
    })

    const anchorHash = {
      closest: (sel: string) => (sel === 'a[href]' ? anchorHash : null),
      getAttribute: () => '#section-1',
      textContent: 'Section 1'
    }
    expect(extractDraggableChatTarget(anchorHash)).toBeNull()
  })

  it('normalizes workspace, external, file:/// URI, and home paths into canonical composer references', () => {
    expect(
      normalizeDraggedFileHrefToReference('E:\\apps\\patchbay\\src\\App.tsx#L12-L20', {
        projectRootPath: 'E:\\apps\\patchbay'
      })
    ).toEqual({
      referenceText: '@src/App.tsx#L12-L20',
      displayName: 'App.tsx',
      isExternalPath: false
    })

    expect(
      normalizeDraggedFileHrefToReference('src/renderer/components/ChatPane.tsx:42', {
        projectRootPath: 'E:\\apps\\patchbay'
      })
    ).toEqual({
      referenceText: '@src/renderer/components/ChatPane.tsx:42',
      displayName: 'ChatPane.tsx',
      isExternalPath: false
    })

    expect(
      normalizeDraggedFileHrefToReference('file:///C:/Users/dev/My%20Notes/design.md#L5', {
        projectRootPath: 'E:\\apps\\patchbay'
      })
    ).toEqual({
      referenceText: '[Attached file: design.md at C:/Users/dev/My Notes/design.md]',
      displayName: 'design.md',
      isExternalPath: true
    })

    expect(
      normalizeDraggedFileHrefToReference('~/docs/todo.md', {
        projectRootPath: 'E:\\apps\\patchbay'
      })
    ).toEqual({
      referenceText: '[Attached file: todo.md at ~/docs/todo.md]',
      displayName: 'todo.md',
      isExternalPath: true
    })

    expect(shouldResolveDraggedFileInWorkspace('ChatPane.tsx')).toBe(true)
    expect(shouldResolveDraggedFileInWorkspace('C:\\Users\\dev\\notes.md')).toBe(false)
    expect(shouldResolveDraggedFileInWorkspace('file:///C:/Users/dev/notes.md')).toBe(false)
  })

  it('round-trips drag payloads, classifies DataTransfer modes, and inserts text cleanly at cursor', () => {
    const fileJson = serializeChatDraggedFilePayload({
      href: 'C:\\Users\\dev\\plan.md',
      label: 'plan.md',
      projectId: 'p1'
    })
    expect(parseChatDraggedFilePayload(fileJson)).toEqual({
      href: 'C:\\Users\\dev\\plan.md',
      label: 'plan.md',
      projectId: 'p1'
    })

    const textJson = serializeChatDraggedTextPayload({
      text: 'const x = 1',
      messageId: 'm1',
      role: 'assistant',
      codeLang: 'ts'
    })
    expect(parseChatDraggedTextPayload(textJson)).toEqual({
      text: 'const x = 1',
      messageId: 'm1',
      role: 'assistant',
      codeLang: 'ts'
    })

    expect(classifyComposerDragTransfer([PATCHBAY_CHAT_FILE_MIME, 'text/plain'])).toBe('chat-file')
    expect(classifyComposerDragTransfer([PATCHBAY_CHAT_TEXT_MIME, 'text/plain'])).toBe('chat-text')
    expect(classifyComposerDragTransfer(['Files'], [{ kind: 'file' }])).toBe('files')
    expect(classifyComposerDragTransfer(['text/plain'], [], { allowPlainText: true })).toBe(
      'chat-text'
    )
    expect(classifyComposerDragTransfer(['text/plain'], [], { allowPlainText: false })).toBeNull()

    expect(insertTextAtDraftSelection('请检查', 'error.log', { start: 3, end: 3 })).toEqual({
      nextDraft: '请检查 error.log',
      nextCursor: 13
    })
    expect(insertTextAtDraftSelection('前面后面', '中间', { start: 2, end: 2 })).toEqual({
      nextDraft: '前面 中间 后面',
      nextCursor: 5
    })
  })
})
