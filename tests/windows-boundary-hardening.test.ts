import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
import { computeDiffHunks } from '@core/diff/hunkPatch'
import { detectLineEnding, FileTreeService, parseWorkspaceLink, resolveSafeProjectPath } from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'
import { ProbeService } from '@core/services/ProbeService'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { buildTerminalEnv, resolveDefaultShell, TerminalManager } from '@core/terminal/TerminalManager'
import { isGitRepo } from '@core/vcs/GitProvider'
import { isSvnRepo, SvnProvider } from '@core/vcs/SvnProvider'
import { VcsService } from '@core/vcs/VcsService'

const temps: string[] = []
const databases: PatchbayDatabase[] = []
function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-win-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function fixture() {
  const paths = createPatchbayPaths(tempRoot())
  const root = path.join(tempRoot(), '中文 项目')
  fs.mkdirSync(root)
  const db = new PatchbayDatabase(paths)
  databases.push(db)
  const repo = new PatchbayRepository(db.db)
  const project = repo.createProject({ rootPath: root, name: '中文 项目', vcsType: 'none' })
  const { id } = repo.createSession({ projectId: project.id, engine: 'codex' })
  const settings = new SettingsStore(paths)
  const vcs = new VcsService(paths, settings)
  const baselines = new BaselineManager(paths, repo)
  return { paths, root, id, settings, vcs, baselines, diff: new DiffService(baselines, vcs) }
}

describe('Windows project and link boundaries', () => {
  it('opens Chinese/space paths from the tree, search and multiply encoded Markdown', async () => {
    const { paths, root } = fixture()
    const tree = new FileTreeService(paths)
    const rel = '资料 空间/..中文 文件.md'
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs))
    fs.writeFileSync(abs, '正常\n')
    expect((await tree.listDirectory(root, '资料 空间'))[0].relPath).toBe(rel)
    expect(await tree.readFile(root, rel)).toMatchObject({ content: '正常\n', encoding: 'utf-8' })
    expect(await tree.searchFiles(root, '中文 文件')).toEqual([{ relPath: rel, name: '..中文 文件.md' }])
    for (const href of [encodeURI(rel), encodeURIComponent(encodeURI(rel)),
      pathToFileURL(abs).href, pathToFileURL(abs).href.replace('file:///', 'file://localhost/')]) {
      expect(await tree.resolveLink(root, href + '#L2-L7')).toEqual({
        isWorkspaceFile: true, relPath: rel, startLine: 2, endLine: 7
      })
    }
    for (const url of ['https://example.org/', 'http://localhost/', 'mailto:a@example.org']) {
      expect(await tree.resolveLink(root, url)).toEqual({ isWorkspaceFile: false, externalUrl: url })
    }
  })

  it.each([
    'javascript:alert(1)', 'vbscript:test', 'data:text/plain,a', 'blob:local', 'about:blank',
    'chrome://local', 'ftp://remote', 'custom:test', 'javascript%253Aalert(1)',
    '//server/share', '\\\\server\\share', 'file://remote-host/share/a', 'file:////server/share',
    'C:relative.ts', '', '.', '#L1', 'a%00b', 'a%2509b', 'bad\u0001path', 'a\n',
    '%2e%2e/%2e%2e/secret', '..%5c..%5csecret', '%252e%252e%252fsecret'
  ])('does not dispatch or open %j', (href) => {
    expect(parseWorkspaceLink(os.tmpdir(), href)).toEqual({ isWorkspaceFile: false })
  })

  it('checks real ancestors for missing leaf paths through a junction', () => {
    const root = tempRoot()
    const outside = tempRoot()
    fs.symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => resolveSafeProjectPath(root, 'link/nonexistent/a.txt')).toThrow(/symlink|junction/)
    expect(parseWorkspaceLink(root, 'link/new.md')).toEqual({ isWorkspaceFile: false })
    for (const input of ['..', '../sibling', '\\\\server\\share', '//server/share', 'c:foo', 'a\0b', 'file.txt::$DATA']) {
      expect(() => resolveSafeProjectPath(root, input)).toThrow()
    }
    expect(resolveSafeProjectPath(root, '...config.json')).toBe(path.join(root, '...config.json'))
  })

  it.skipIf(process.platform !== 'win32')('compares local drives case-insensitively and accepts local extended paths only', () => {
    const dir = tempRoot()
    const abs = path.join(dir, '..foo.txt')
    const other = dir[0].toLowerCase() === 'c' ? 'D:' : 'C:'
    const lower = abs[0].toLowerCase() + abs.slice(1)
    for (const href of [lower, path.toNamespacedPath(abs)]) {
      expect(parseWorkspaceLink(dir, href).relPath).toBe('..foo.txt')
      expect(parseWorkspaceLink(path.toNamespacedPath(dir), href).relPath).toBe('..foo.txt')
    }
    expect(() => resolveSafeProjectPath(dir, other + '\\Windows\\win.ini')).toThrow()
    expect(parseWorkspaceLink(dir, 'file:///' + other + '/secret.txt')).toEqual({ isWorkspaceFile: false })
    expect(parseWorkspaceLink(dir, 'file:///' + dir.slice(0, 2) + '%5C' + path.relative(dir.slice(0, 3), abs).replace(/\\/g, '%5C'))).toEqual({
      isWorkspaceFile: true,
      relPath: '..foo.txt'
    })
  })

  it('detects deep Git/SVN roots and bounds private trash filenames for Discard and Undo', async () => {
    const { paths, root, baselines, vcs, id } = fixture()
    const deep = path.join(root, ...Array<string>(10).fill('层'))
    fs.mkdirSync(deep, { recursive: true })
    fs.mkdirSync(path.join(root, '.svn'))
    expect(isSvnRepo(deep)).toBe(true)
    // Empty valid Git repository fixture: real git status, no Git write commands.
    const gitDir = path.join(root, '.git')
    fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true })
    fs.mkdirSync(path.join(gitDir, 'refs'))
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    expect(isGitRepo(deep)).toBe(true)
    const name = '长文件名'.repeat(32) + ' 空格.md'
    const file = path.join(deep, name)
    fs.writeFileSync(file, '第一次\n')
    const backup = baselines.softDeleteToTrash(id, deep, name)!
    expect(path.dirname(backup)).toBe(paths.sessionTrashDir(id))
    expect(path.basename(backup)).toMatch(/^.{1,80}\.md$/u)
    expect(fs.readFileSync(backup, 'utf8')).toBe('第一次\n')
    fs.writeFileSync(file, '第二次\n')
    expect(await vcs.getStatus(deep)).toContainEqual(expect.objectContaining({ relPath: name, status: 'untracked' }))
    const [discard] = await vcs.safeRevertFiles(deep, [name])
    expect(path.basename(discard.trashPath!)).toMatch(/^.{1,80}\.md$/u)
    expect(fs.existsSync(file)).toBe(false)
    await vcs.restoreFromTrash(deep, name, discard.trashPath!)
    expect(fs.readFileSync(file, 'utf8')).toBe('第二次\n')
  })

  it('unifies Discard/Undo repo and trash realpath across aliases, Windows case/extended paths, legacy meta, and preserves ownership guard', async () => {
    const realDataRoot = tempRoot()
    const aliasDataRoot = path.join(tempRoot(), 'DATA~1-alias')
    fs.symlinkSync(realDataRoot, aliasDataRoot, process.platform === 'win32' ? 'junction' : 'dir')

    const realRepo = path.join(tempRoot(), 'RealRepoCase')
    const otherRepo = path.join(tempRoot(), 'OtherRepoCase')
    fs.mkdirSync(realRepo, { recursive: true })
    fs.mkdirSync(otherRepo, { recursive: true })
    for (const dir of [realRepo, otherRepo]) {
      const gitDir = path.join(dir, '.git')
      fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true })
      fs.mkdirSync(path.join(gitDir, 'refs'))
      fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    }

    const aliasRepo = path.join(tempRoot(), 'REPO~1-alias')
    fs.symlinkSync(realRepo, aliasRepo, process.platform === 'win32' ? 'junction' : 'dir')

    const paths = createPatchbayPaths(aliasDataRoot)
    const settings = new SettingsStore(paths)
    const vcs = new VcsService(paths, settings)

    const rel = 'note.txt'
    const fileAbs = path.join(realRepo, rel)
    fs.writeFileSync(fileAbs, 'v1\n', 'utf8')

    // 1. Discard via aliasRepo (writes canonical realRepo in .meta.json), Undo via aliasRepo + canonical trashPath
    const [firstDiscard] = await vcs.safeRevertFiles(aliasRepo, [rel])
    expect(fs.existsSync(fileAbs)).toBe(false)
    const canonicalTrashPath = fs.realpathSync.native(firstDiscard.trashPath!)
    await vcs.restoreFromTrash(aliasRepo, rel, canonicalTrashPath)
    expect(fs.readFileSync(fileAbs, 'utf8')).toBe('v1\n')

    // 2. Ownership guard must still reject different repo, different file, or non-absolute/nonexistent repo
    fs.writeFileSync(fileAbs, 'v2\n', 'utf8')
    const [secondDiscard] = await vcs.safeRevertFiles(realRepo, [rel])
    expect(() => vcs.restoreFromTrash(otherRepo, rel, secondDiscard.trashPath!)).toThrow(/回收备份不属于此项目文件/)
    expect(() => vcs.restoreFromTrash(realRepo, 'other.txt', secondDiscard.trashPath!)).toThrow(/回收备份不属于此项目文件/)

    // 3. Legacy .meta.json written with alias path (simulating old fs.realpathSync 8.3 short path) must still Undo
    const metaPath = `${secondDiscard.trashPath!}.meta.json`
    const origMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      repo: string
      rel: string
      existed: boolean
      afterDiskSha256: string
    }
    fs.writeFileSync(metaPath, JSON.stringify({ ...origMeta, repo: '.' }), 'utf8')
    expect(() => vcs.restoreFromTrash(realRepo, rel, secondDiscard.trashPath!)).toThrow(/回收备份不属于此项目文件/)

    fs.writeFileSync(metaPath, JSON.stringify({ ...origMeta, repo: aliasRepo }), 'utf8')
    await vcs.restoreFromTrash(realRepo, rel, secondDiscard.trashPath!)
    expect(fs.readFileSync(fileAbs, 'utf8')).toBe('v2\n')

    // 4. On Windows, case differences and \\?\ extended paths must also match cleanly
    if (process.platform === 'win32') {
      fs.writeFileSync(fileAbs, 'v3\n', 'utf8')
      const [winDiscard] = await vcs.safeRevertFiles(realRepo.toLowerCase(), [rel])
      const winMetaPath = `${winDiscard.trashPath!}.meta.json`
      const winMeta = JSON.parse(fs.readFileSync(winMetaPath, 'utf8')) as typeof origMeta
      fs.writeFileSync(winMetaPath, JSON.stringify({ ...winMeta, repo: realRepo.toLowerCase() }), 'utf8')
      await vcs.restoreFromTrash(path.toNamespacedPath(realRepo), rel, winDiscard.trashPath!)
      expect(fs.readFileSync(fileAbs, 'utf8')).toBe('v3\n')
    }
  })
})

describe('UTF-8 and line endings', () => {
  it.each([true, false])('takes BOM from the destination, not the other side (baseline BOM=%s)', async baselineBom => {
    const { root, id, baselines, diff } = fixture()
    const file = path.join(root, 'text')
    const basePrefix = baselineBom ? '\uFEFF' : ''
    const diskPrefix = baselineBom ? '' : '\uFEFF'
    fs.writeFileSync(file, basePrefix + 'old')
    diff.captureBaseline(id, root, 'text')
    fs.writeFileSync(file, diskPrefix + 'new')
    await diff.acceptHunk(id, root, 'text', 0)
    expect(baselines.readBaseline(id, 'text')?.rawBytes).toEqual(Buffer.from(basePrefix + 'new'))
    await diff.undoAction(id, root, 'text')
    await diff.revertHunk(id, root, 'text', 0)
    expect(fs.readFileSync(file)).toEqual(Buffer.from(diskPrefix + 'old'))
  })

  it.each([
    ['首行前插', '乙\n丙\n', '甲\n乙\n丙\n', 0, 1],
    ['首行删除', '甲\n乙\n丙\n', '乙\n丙\n', 1, 0],
    ['首行改写', '甲\n乙\n', '改\n乙\n', 1, 1]
  ] as const)('%s: clean preview and Diff; Accept, Revert and Undo preserve exact BOM bytes', async (_, old, edited, removed, added) => {
    const { paths, root, id, baselines, diff } = fixture()
    const rel = '中文 文件.txt'
    const file = path.join(root, rel)
    const oldBytes = Buffer.from('\uFEFF' + old)
    const editedBytes = Buffer.from('\uFEFF' + edited)
    fs.writeFileSync(file, oldBytes)
    diff.captureBaseline(id, root, rel)
    fs.writeFileSync(file, editedBytes)
    expect(await new FileTreeService(paths).readFile(root, rel)).toMatchObject({ content: edited, encoding: 'utf-8-bom' })
    const view = await diff.getFileDiff(root, rel, { source: 'session', sessionId: id })
    expect(view).toMatchObject({ diskContent: edited, baselineContent: old,
      hunks: [{ oldStart: 1, newStart: 1, oldLines: removed, newLines: added }] })
    expect(diff.listSessionDiffs(id, root)[0]).toMatchObject({ addedLineCount: added, removedLineCount: removed })
    expect((await diff.acceptHunk(id, root, rel, 0)).view.hunks).toEqual([])
    expect(baselines.readBaseline(id, rel)?.rawBytes).toEqual(editedBytes)
    await diff.undoAction(id, root, rel)
    expect(baselines.readBaseline(id, rel)?.rawBytes).toEqual(oldBytes)
    expect((await diff.revertHunk(id, root, rel, 0)).view.hunks).toEqual([])
    expect(fs.readFileSync(file)).toEqual(oldBytes)
    await diff.undoAction(id, root, rel)
    expect(fs.readFileSync(file)).toEqual(editedBytes)
    fs.writeFileSync(file, old)
    expect((await diff.getFileDiff(root, rel, { source: 'session', sessionId: id })).hunks).toEqual([])
  })

  it.each([
    ['LF', 'a\nb\nc\n'], ['CRLF', 'a\r\nb\r\nc\r\n'],
    ['CRLF', 'a\r\nb\nc\r\n'], ['LF', 'a\nb\r\nc\n']
  ] as const)('preserves exact original line endings with dominant %s (%j)', async (ending, old) => {
    const { root, id, baselines, diff } = fixture()
    const file = path.join(root, 'lines')
    fs.writeFileSync(file, old)
    diff.captureBaseline(id, root, 'lines')
    const edited = old.replace('b', '改')
    fs.writeFileSync(file, edited)
    expect(detectLineEnding(edited)).toBe(ending)
    expect(computeDiffHunks(old, edited)).toMatchObject([{ removedLines: ['b'], addedLines: ['改'] }])
    await diff.acceptHunk(id, root, 'lines', 0)
    expect(baselines.readBaseline(id, 'lines')?.content).toBe(edited)
    await diff.undoAction(id, root, 'lines')
    await diff.revertHunk(id, root, 'lines', 0)
    expect(fs.readFileSync(file, 'utf8')).toBe(old)
  })

  it('reads BOM-prefixed settings, message history and session metadata', () => {
    const { paths, settings, id } = fixture()
    paths.ensureSessionDirs(id)
    const writeJson = (file: string, value: unknown) => fs.writeFileSync(file, '\uFEFF' + JSON.stringify(value))
    writeJson(paths.settingsPath, { svnPath: 'C:\\工具 目录\\svn.exe' })
    expect(settings.init().svnPath).toBe('C:\\工具 目录\\svn.exe')
    const messages = [{ role: 'user', content: '任务' }]
    writeJson(paths.sessionMessagesPath(id), messages)
    writeJson(paths.sessionMetaPath(id), { sessionId: id })
    const store = new SessionMessageStore(paths)
    expect(store.readMessages(id)).toEqual(messages)
    expect(store.readMeta(id)).toEqual({ sessionId: id })
  })
})

it.each(['PATH', 'configured'] as const)('degrades cleanly for missing svn.exe (%s)', async (source) => {
  const { root, settings, vcs } = fixture()
  const name = 'missing-patchbay-svn.exe'
  const target = source === 'PATH' ? name : path.join(root, name)
  const probe = new ProbeService(async () => ({ stdout: '', stderr: 'not found', exitCode: 1 }))
  expect(await probe.probeSvn(source === 'PATH' ? null : target)).toMatchObject({ available: false, message: expect.stringContaining('svn.exe') })
  settings.update({ svnPath: target })
  fs.mkdirSync(path.join(root, '.svn'))
  const provider = new SvnProvider(() => target)
  for (const service of [provider, vcs]) {
    await expect(service.getStatus(root)).rejects.toThrow(/svn\.exe.*设置页/)
    expect(await service.getLog(root, { limit: 1 })).toEqual([])
    expect(await service.getBlame(root, '文件')).toEqual([])
    expect(await service.getCommitDiff(root, '2')).toEqual([])
    expect(await service.getFileBaseContent(root, '文件')).toBeNull()
  }
})

it('selects interactive UTF-8 PowerShell without replacing user environment values', () => {
  expect(resolveDefaultShell('win32')).toEqual({ shell: 'powershell.exe', args: [
    '-NoLogo', '-NoExit', '-Command',
    '$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)'
  ] })
  const base = { Path: 'custom' }
  expect(buildTerminalEnv(base, 'win32')).toEqual({ ...base, LANG: 'C.UTF-8', PYTHONUTF8: '1' })
  expect(base).toEqual({ Path: 'custom' })
  expect(buildTerminalEnv({ lang: 'zh_CN', PYTHONUTF8: '0' }, 'win32')).toEqual({ lang: 'zh_CN', PYTHONUTF8: '0' })
  expect(buildTerminalEnv(base, 'linux')).toEqual(base)
})

it.skipIf(process.platform !== 'win32')('runs a real PowerShell in a Chinese cwd and receives decoded output, not merely input echo', async () => {
  const root = path.join(tempRoot(), '中文 工作区')
  fs.mkdirSync(root)
  const manager = new TerminalManager()
  let out = ''
  let exited = false
  manager.subscribe((event) => {
    if (event.type === 'data') out += event.data
    if (event.type === 'exit') exited = true
  })
  try {
    const tab = manager.create('utf8', root)
    manager.resize(tab.terminalId, 120, 30)
    // The marker cannot appear by echoing the command; its Chinese characters are computed.
    manager.write(tab.terminalId, "Write-Output ('PB:' + [char]0x4e2d + [char]0x6587 + ':' + (Get-Location).Path.Split('\\')[-1])\r")
    await vi.waitFor(() => expect(out).toContain('PB:中文:中文 工作区'), { timeout: 12000 })
  } finally {
    await manager.disposeAllAsync()
    await vi.waitFor(() => expect(exited).toBe(true), { timeout: 5000 })
  }
  expect(manager.listByProject('utf8')).toEqual([])
})
