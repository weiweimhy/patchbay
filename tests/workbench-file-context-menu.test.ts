import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseExternalLocalFileHref, parseLiteralLocalFilePath } from '@core/files/FileTreeService'
import { resolveLocalOpenTargetDecision } from '../src/main/security/mainSecurityHelpers'
import { DEFAULT_SHORTCUT_SETTINGS } from '@shared/shortcuts'
import { resolveWorkbenchAbsolutePath } from '../src/renderer/utils/workbenchHelpers'

const repoRoot = path.resolve(__dirname, '..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

interface MenuItemLike {
  id: string
  label?: string
  hint?: string
  disabled?: boolean
  dividerBefore?: boolean
  onSelect?: () => void | Promise<void>
}

async function loadFileMenuHelpers() {
  return vi.importActual<{
    buildFilePathContextMenuItems: (params: Record<string, unknown>) => MenuItemLike[]
    buildWorkbenchFileContextMenu: (
      params: Record<string, unknown>
    ) => { title: string; items: MenuItemLike[] }
  }>('../src/renderer/components/workbench/workbenchFileMenu')
}

async function loadWorkbenchTabBar() {
  return vi.importActual<{
    openWorkbenchTabContextMenu: (params: Record<string, unknown>) => void
  }>('../src/renderer/components/workbench/WorkbenchTabBar')
}

describe('Right workbench file context menu (copy absolute path & reveal in folder)', () => {
  it('resolves platform-consistent absolute paths for workspace and external files', () => {
    expect(
      resolveWorkbenchAbsolutePath('D:\\workspace\\sample-app', 'src/renderer/App.tsx')
    ).toBe('D:\\workspace\\sample-app\\src\\renderer\\App.tsx')

    expect(
      resolveWorkbenchAbsolutePath('D:\\workspace\\sample-app\\', '/docs/中文 笔记.md')
    ).toBe('D:\\workspace\\sample-app\\docs\\中文 笔记.md')

    expect(resolveWorkbenchAbsolutePath('C:\\', 'readme.md')).toBe('C:\\readme.md')

    expect(resolveWorkbenchAbsolutePath('/Users/dev/repo/', 'src/index.ts')).toBe(
      '/Users/dev/repo/src/index.ts'
    )
    expect(resolveWorkbenchAbsolutePath('/', 'etc/hosts')).toBe('/etc/hosts')

    // Explicit absPath takes precedence
    expect(
      resolveWorkbenchAbsolutePath('D:\\repo', 'src/a.ts', {
        absPath: 'D:\\custom\\real\\a.ts'
      })
    ).toBe('D:\\custom\\real\\a.ts')

    // External absolute paths
    expect(
      resolveWorkbenchAbsolutePath('D:\\repo', 'C:/Users/demo/notes/guide.md', { isExternal: true })
    ).toBe('C:\\Users\\demo\\notes\\guide.md')
    expect(
      resolveWorkbenchAbsolutePath('/Users/dev/repo', '/tmp/external/out.log', { isExternal: true })
    ).toBe('/tmp/external/out.log')

    // Windows & POSIX UNC project roots preserve leading double separator
    expect(
      resolveWorkbenchAbsolutePath('\\\\server\\share\\repo', 'src/renderer/App.tsx')
    ).toBe('\\\\server\\share\\repo\\src\\renderer\\App.tsx')
    expect(
      resolveWorkbenchAbsolutePath('\\\\server\\share\\repo\\\\', '/docs/a.md')
    ).toBe('\\\\server\\share\\repo\\docs\\a.md')
    expect(
      resolveWorkbenchAbsolutePath('//server/share/repo/', 'src/index.ts')
    ).toBe('//server/share/repo/src/index.ts')

    // Missing paths return null
    expect(resolveWorkbenchAbsolutePath('', 'src/a.ts')).toBeNull()
    expect(resolveWorkbenchAbsolutePath('D:\\repo', '')).toBeNull()
  })

  it('reveals literal local files containing #, %20, or spaces without Markdown href truncation', async () => {
    const dir = makeTempDir('patchbay-literal-reveal-')
    const hashFile = path.join(dir, 'C#指南 #123.md')
    const percentFile = path.join(dir, 'report_%20v1.txt')
    const envFile = path.join(dir, '.env')
    fs.writeFileSync(hashFile, '# C#\n', 'utf8')
    fs.writeFileSync(percentFile, 'ok\n', 'utf8')
    fs.writeFileSync(envFile, 'SECRET=1\n', 'utf8')

    // Markdown href parser truncates '#' / decodes '%20', whereas literal path parser preserves them
    expect(parseExternalLocalFileHref(hashFile)?.absPath).not.toBe(hashFile)
    const parsedHash = parseLiteralLocalFilePath(hashFile)
    expect(parsedHash?.absPath).toBe(hashFile)
    const parsedPercent = parseLiteralLocalFilePath(percentFile)
    expect(parsedPercent?.absPath).toBe(percentFile)

    // Both pass real security validation for revealInFolder
    const hashDecision = await resolveLocalOpenTargetDecision(parsedHash!.absPath, {
      revealInFolder: true
    })
    expect(hashDecision).toMatchObject({ ok: true, mode: 'reveal', absPath: hashFile })
    const percentDecision = await resolveLocalOpenTargetDecision(parsedPercent!.absPath, {
      revealInFolder: true
    })
    expect(percentDecision).toMatchObject({ ok: true, mode: 'reveal', absPath: percentFile })

    // Literal path parser still rejects UNC, NUL, and credential files are blocked by security check
    expect(parseLiteralLocalFilePath('\\\\server\\share\\file.txt')).toBeNull()
    expect(parseLiteralLocalFilePath(`${hashFile}\0bad`)).toBeNull()
    const envParsed = parseLiteralLocalFilePath(envFile)
    expect(envParsed?.absPath).toBe(envFile)
    const envDecision = await resolveLocalOpenTargetDecision(envParsed!.absPath, {
      revealInFolder: true
    })
    expect(envDecision.ok).toBe(false)
  })

  it('adds copy-abs-path and reveal-in-folder for workspace files, and excludes directories', async () => {
    const { buildWorkbenchFileContextMenu } = await loadFileMenuHelpers()
    const launchExternalIde = vi.fn(async () => ({ launched: true, command: 'code', args: [] }))
    const onRevealInFolder = vi.fn()
    const onCopyPath = vi.fn()

    const fileMenu = buildWorkbenchFileContextMenu({
      projectId: 'proj-1',
      projectRootPath: 'D:\\workspace\\sample-app',
      relPath: 'src/renderer/App.tsx',
      line: 12,
      isDirectory: false,
      canOpenExternalIde: true,
      canRevealInFolder: true,
      launchExternalIde,
      onRevealInFolder,
      onCopyPath
    })

    expect(fileMenu.title).toBe('src/renderer/App.tsx:12')
    expect(fileMenu.items.map((i) => i.id)).toEqual([
      'open-external-ide',
      'copy-rel-path',
      'copy-abs-path',
      'reveal-in-folder'
    ])

    const copyRelItem = fileMenu.items.find((i) => i.id === 'copy-rel-path')
    const copyAbsItem = fileMenu.items.find((i) => i.id === 'copy-abs-path')
    const revealItem = fileMenu.items.find((i) => i.id === 'reveal-in-folder')
    expect(copyRelItem?.dividerBefore).toBe(true)
    expect(copyAbsItem?.label).toBe('复制绝对路径')
    expect(revealItem?.label).toBe('在资源管理器中打开')
    expect(revealItem?.disabled).toBe(false)

    await copyRelItem?.onSelect?.()
    await copyAbsItem?.onSelect?.()
    await revealItem?.onSelect?.()

    expect(onCopyPath).toHaveBeenNthCalledWith(1, 'src/renderer/App.tsx', 'relative')
    expect(onCopyPath).toHaveBeenNthCalledWith(
      2,
      'D:\\workspace\\sample-app\\src\\renderer\\App.tsx',
      'absolute'
    )
    expect(onRevealInFolder).toHaveBeenCalledWith(
      'D:\\workspace\\sample-app\\src\\renderer\\App.tsx'
    )

    // Directories must NOT include copy-abs-path or reveal-in-folder
    const dirMenu = buildWorkbenchFileContextMenu({
      projectId: 'proj-1',
      projectRootPath: 'D:\\workspace\\sample-app',
      relPath: 'src/renderer',
      isDirectory: true,
      canOpenExternalIde: true,
      canRevealInFolder: true,
      launchExternalIde,
      onRevealInFolder,
      onCopyPath
    })
    expect(dirMenu.items.map((i) => i.id)).toEqual(['open-external-ide', 'copy-rel-path'])
  })

  it('disables reveal-in-folder gracefully in remote mode while keeping copy-abs-path active', async () => {
    const { buildFilePathContextMenuItems } = await loadFileMenuHelpers()
    const onRevealInFolder = vi.fn()
    const onCopyPath = vi.fn()

    const items = buildFilePathContextMenuItems({
      relPath: 'src/main.ts',
      absPath: '/srv/repo/src/main.ts',
      canRevealInFolder: false,
      onRevealInFolder,
      onCopyPath,
      idPrefix: 'vcs-'
    })

    expect(items.map((i) => i.id)).toEqual([
      'vcs-copy-rel-path',
      'vcs-copy-abs-path',
      'vcs-reveal-in-folder'
    ])
    const reveal = items.find((i) => i.id === 'vcs-reveal-in-folder')
    expect(reveal?.disabled).toBe(true)
    expect(reveal?.hint).toBe('仅本地桌面端可用')
    await reveal?.onSelect?.()
    expect(onRevealInFolder).not.toHaveBeenCalled()

    const copyAbs = items.find((i) => i.id === 'vcs-copy-abs-path')
    await copyAbs?.onSelect?.()
    expect(onCopyPath).toHaveBeenCalledWith('/srv/repo/src/main.ts', 'absolute')
  })

  it('supports workspace-external files cleanly without project-only IDE or relative path actions', async () => {
    const { buildWorkbenchFileContextMenu } = await loadFileMenuHelpers()
    const launchExternalIde = vi.fn(async () => ({ launched: true, command: 'code', args: [] }))
    const onRevealInFolder = vi.fn()
    const onCopyPath = vi.fn()

    const extMenu = buildWorkbenchFileContextMenu({
      projectId: 'proj-1',
      projectRootPath: 'D:\\workspace\\sample-app',
      relPath: 'C:/Users/demo/Desktop/spec.md',
      isExternal: true,
      absPath: 'C:\\Users\\demo\\Desktop\\spec.md',
      extraItems: [{ id: 'close-tab', label: '关闭标签页', dividerBefore: true }],
      canOpenExternalIde: true,
      canRevealInFolder: true,
      launchExternalIde,
      onRevealInFolder,
      onCopyPath
    })

    expect(extMenu.title).toBe('C:\\Users\\demo\\Desktop\\spec.md')
    expect(extMenu.items.map((i) => i.id)).toEqual([
      'copy-abs-path',
      'reveal-in-folder',
      'close-tab'
    ])

    await extMenu.items[0]?.onSelect?.()
    await extMenu.items[1]?.onSelect?.()
    expect(onCopyPath).toHaveBeenCalledWith('C:\\Users\\demo\\Desktop\\spec.md', 'absolute')
    expect(onRevealInFolder).toHaveBeenCalledWith('C:\\Users\\demo\\Desktop\\spec.md')
  })

  it('routes external preview tabs through openFileIdeContextMenu with isExternal and omits workspace-only actions', async () => {
    const { openWorkbenchTabContextMenu } = await loadWorkbenchTabBar()
    const mockEvent = {
      clientX: 100,
      clientY: 200,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    }

    const extTab = {
      id: 'preview:ext:C:/Users/demo/notes.md',
      kind: 'preview',
      title: 'notes.md',
      relPath: 'C:/Users/demo/notes.md',
      isExternal: true,
      startLine: 5
    }

    const openMenu = vi.fn()
    const openFileIdeContextMenu = vi.fn()

    openWorkbenchTabContextMenu({
      e: mockEvent,
      tab: extTab,
      projectId: 'proj-1',
      tabs: [extTab],
      closableTabs: [extTab],
      projectState: {
        fileContentByPath: {
          'C:/Users/demo/notes.md': {
            relPath: 'C:/Users/demo/notes.md',
            absPath: 'C:\\Users\\demo\\notes.md',
            content: '# hello',
            encoding: 'utf-8',
            lineEnding: 'LF',
            isBinary: false,
            truncated: false,
            lineCount: 1,
            mtimeMs: 1,
            isExternal: true
          }
        },
        diffViewByKey: {}
      } as never,
      projectScopedSessionId: null,
      shortcuts: DEFAULT_SHORTCUT_SETTINGS,
      openMenu,
      openFileIdeContextMenu,
      resolveTabDiffCacheKey: () => null,
      closeTab: vi.fn(),
      closeOtherTabs: vi.fn(),
      closeTabsToRight: vi.fn(),
      closeAllClosableTabs: vi.fn(),
      openFilePreview: vi.fn(async () => {}),
      openDiffTab: vi.fn(async () => {}),
      onRevealFile: vi.fn()
    })

    expect(openFileIdeContextMenu).toHaveBeenCalledTimes(1)
    const opts = openFileIdeContextMenu.mock.calls[0]?.[2]
    expect(opts?.isExternal).toBe(true)
    expect(opts?.absPath).toBe('C:\\Users\\demo\\notes.md')
    expect((opts?.extraItems ?? []).map((i: { id: string }) => i.id)).toEqual([
      'close-tab',
      'close-other-tabs',
      'close-right-tabs',
      'close-all-closable'
    ])
  })

  it('wires file context menus across preview, image, diff fallback, and VCS file surfaces', () => {
    const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
    const previewSrc = readRepoFile('src/renderer/components/workbench/ReadOnlyCodePreview.tsx')
    const imageSrc = readRepoFile('src/renderer/components/workbench/ImageFilePreview.tsx')
    const diffFallbackSrc = readRepoFile('src/renderer/components/diff/DiffFallbackSurfaces.tsx')
    const vcsChangesSrc = readRepoFile('src/renderer/components/vcs/VcsChangesSection.tsx')
    const vcsHistorySrc = readRepoFile('src/renderer/components/vcs/VcsHistorySection.tsx')

    expect(rwSrc).toContain('buildWorkbenchFileContextMenu')
    expect(previewSrc).toContain('preview-markdown-scroll')
    expect(previewSrc).toContain('preview-csv-root')
    expect(previewSrc).toContain('isExternal: isExternalFile')
    expect(imageSrc).toContain('onContextMenu={onContextMenu}')
    expect(diffFallbackSrc).toContain('onContextMenu={onContextMenu}')
    expect(vcsChangesSrc).toContain('buildFilePathContextMenuItems')
    expect(vcsHistorySrc).toContain('buildFilePathContextMenuItems')
  })

  it('opens project directories directly in File Explorer and unifies explorer labels across sidebar and workbench', async () => {
    const dir = makeTempDir('patchbay-open-project-dir-')
    const parsedDir = parseLiteralLocalFilePath(dir)
    expect(parsedDir?.absPath).toBe(dir)
    const dirDecision = await resolveLocalOpenTargetDecision(parsedDir!.absPath, {
      revealInFolder: false
    })
    expect(dirDecision).toMatchObject({ ok: true, mode: 'open', absPath: dir })

    const fileMenuMod = await vi.importActual<{
      OPEN_IN_EXPLORER_LABEL: string
    }>('../src/renderer/components/workbench/workbenchFileMenu')
    expect(fileMenuMod.OPEN_IN_EXPLORER_LABEL).toBe('在资源管理器中打开')

    const sidebarMenuSrc = readRepoFile('src/renderer/components/sidebar/useSidebarContextMenu.ts')
    expect(sidebarMenuSrc).toContain("id: 'proj-open-explorer'")
    expect(sidebarMenuSrc).toContain('OPEN_IN_EXPLORER_LABEL')
    expect(sidebarMenuSrc).toContain('openLocalDirectoryInExplorer(project.rootPath)')

    const uiFiles = [
      'src/renderer/components/workbench/workbenchFileMenu.ts',
      'src/renderer/components/RightWorkbench.tsx',
      'src/renderer/components/workbench/ImageFilePreview.tsx',
      'src/renderer/components/workbench/ReadOnlyCodePreview.tsx',
      'src/renderer/components/chat/useChatStreamingRender.ts'
    ]
    for (const relPath of uiFiles) {
      const src = readRepoFile(relPath)
      expect(src).toContain('OPEN_IN_EXPLORER_LABEL')
      expect(src).not.toContain('在文件夹中打开')
      expect(src).not.toContain('在文件夹中显示')
      expect(src).not.toContain('在系统文件夹中显示')
    }

    const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
    expect(rwSrc).toContain("id: 'open-root-explorer'")
    expect(rwSrc).toContain('openLocalDirectoryInExplorer(effectiveProjectRootPath)')
  })
})
