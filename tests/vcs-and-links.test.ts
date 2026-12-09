import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { parseWorkspaceLink } from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'
import {
  extractSvnBranchLabel,
  parseSvnBlameXml,
  parseSvnLogXml,
  parseSvnStatusXml,
  SvnProvider
} from '@core/vcs/SvnProvider'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { IAgentAdapter } from '@core/adapters/types'
import { GitProvider } from '@core/vcs/GitProvider'
import { VcsService } from '@core/vcs/VcsService'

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

describe('P1.2 & P1.5 Markdown Link Interceptor, Git Chinese Path & SVN XML Parsing', () => {
  it('decodes UTF-8 Chinese paths, spaces, Windows backslashes and line anchors safely', () => {
    const root = makeTempDir('patchbay-link-root-')
    const winDrivePath = path.join(root, '文档 资料', '架构说明.md').replace(/\\/g, '/')
    const fileUrl = `file:///${encodeURI(winDrivePath)}#L12-L24`

    const parsed1 = parseWorkspaceLink(root, fileUrl)
    expect(parsed1.isWorkspaceFile).toBe(true)
    expect(parsed1.relPath).toBe('文档 资料/架构说明.md')
    expect(parsed1.startLine).toBe(12)
    expect(parsed1.endLine).toBe(24)

    const parsed2 = parseWorkspaceLink(root, 'src\\core\\测试.ts:8')
    expect(parsed2.isWorkspaceFile).toBe(true)
    expect(parsed2.relPath).toBe('src/core/测试.ts')
    expect(parsed2.startLine).toBe(8)
    expect(parsed2.endLine).toBe(8)

    const escaped = parseWorkspaceLink(root, '../../Windows/System32/cmd.exe')
    expect(escaped.isWorkspaceFile).toBe(false)

    const external = parseWorkspaceLink(root, 'https://example.com/docs')
    expect(external.isWorkspaceFile).toBe(false)
    expect(external.externalUrl).toBe('https://example.com/docs')
  })

  it('handles Chinese paths in Git status, commit, log, blame, safe discard to trash & Undo', async () => {
    const dataRoot = makeTempDir('patchbay-vcs-data-')
    const repoDir = makeTempDir('patchbay-git-repo-')
    const paths = createPatchbayPaths(dataRoot)
    const settings = new SettingsStore(paths)
    settings.init()
    const vcs = new VcsService(paths, settings)

    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], {
      cwd: repoDir,
      windowsHide: true
    })

    const chineseRel = '笔记/中文 文件.md'
    const chineseAbs = path.join(repoDir, '笔记', '中文 文件.md')
    fs.mkdirSync(path.dirname(chineseAbs), { recursive: true })
    fs.writeFileSync(chineseAbs, '# 标题\n第一行内容\n', 'utf8')

    expect(vcs.detectKind(repoDir)).toBe('git')

    const statusBefore = await vcs.getStatus(repoDir)
    expect(statusBefore.some((s) => s.relPath === chineseRel && s.status === 'untracked')).toBe(true)

    const rev = await vcs.commit(repoDir, [chineseRel], 'feat: 添加中文文档')
    expect(rev).toBeTruthy()

    const logs = await vcs.getLog(repoDir, { limit: 5 })
    expect(logs[0]?.message).toBe('feat: 添加中文文档')

    const blame = await vcs.getBlame(repoDir, chineseRel)
    expect(blame).toHaveLength(2)
    expect(blame[0]?.content).toBe('# 标题')

    // R1-05: a clean tracked file and absent file have different provable preimages.
    const adapter: IAgentAdapter = {
      engine: 'agy', ensureSession: async () => 'test', setMode: async () => {}, closeSession: async () => {},
      abortTurn: async () => {}, disposeAll: async () => {}, respondApproval: async () => {},
      compactSession: async () => ({ method: 'mock' }),
      sendPrompt: async (params, cb) => {
        fs.writeFileSync(chineseAbs, 'first ordinary turn edit')
        fs.writeFileSync(path.join(repoDir, 'new-empty'), '')
        if (params.text === 'edit') {
          fs.writeFileSync(path.join(repoDir, 'dirty-0'), 'edited-dirty-0')
          fs.writeFileSync(path.join(repoDir, 'dirty-64'), 'edited-dirty-64')
        }
        if (params.text === 'head moved') fs.writeFileSync(path.join(repoDir, 'unknown-origin'), 'postimage')
        cb.onEvent(params.sessionId, { type: 'turn.completed', turnId: 'turn', stopReason: 'done' })
      }
    }
    const core = new PatchbayCore({ dataRoot: makeTempDir('pb-turn-data-'), adapters: { agy: adapter } })
    try {
      const project = core.createProject({ rootPath: repoDir })
      const { id } = core.createSession({ projectId: project.id, engine: 'agy' })
      const dirtyFiles = Array.from({ length: 65 }, (_, i) => 'dirty-' + i)
      for (const rel of dirtyFiles) fs.writeFileSync(path.join(repoDir, rel), rel)
      await core.sendPrompt({ sessionId: id, text: 'edit' })
      expect(core.baselines.readBaseline(id, 'dirty-0')?.content).toBe('dirty-0')
      expect(core.baselines.readBaseline(id, 'dirty-64')?.content).toBe('dirty-64')
      for (const rel of dirtyFiles.slice(1, 64)) expect(core.baselines.readBaseline(id, rel)).toBeNull()
      expect(core.baselines.readBaseline(id, chineseRel)?.rawBytes).toEqual(Buffer.from('# 标题\n第一行内容\n'))
      expect(core.baselines.readBaseline(id, 'new-empty')?.state).toBe('confirmed-new')
      const record = core.repo.getDiffBaseline(id, chineseRel)!
      fs.unlinkSync(record.baselineBlobPath!)
      await core.sendPrompt({ sessionId: id, text: 'next' })
      expect(core.baselines.readBaseline(id, chineseRel)?.state).toBe('unavailable')
      vi.spyOn(core.vcs, 'gitHead').mockResolvedValueOnce('old-head').mockResolvedValue('different-head')
      await core.sendPrompt({ sessionId: id, text: 'head moved' })
      expect(core.baselines.readBaseline(id, 'unknown-origin')?.state).toBe('unavailable')
    } finally { await core.dispose() }

    // Modify file and run Safe Discard (must back up to trash/ before reverting!)
    fs.writeFileSync(chineseAbs, '# 被修改的标题\n临时内容\n', 'utf8')
    const discardRes = await vcs.safeRevertFiles(repoDir, [chineseRel], null, 'git')
    expect(discardRes[0]?.trashPath).toBeTruthy()
    expect(fs.readFileSync(chineseAbs, 'utf8')).toBe('# 标题\n第一行内容\n')

    // Restore from trash/ Undo
    vcs.restoreFromTrash(repoDir, chineseRel, discardRes[0]!.trashPath!)
    expect(fs.readFileSync(chineseAbs, 'utf8')).toBe('# 被修改的标题\n临时内容\n')

    // R1-01: worktree and index contain independent edits; ABA on disk must not overwrite newer work.
    fs.writeFileSync(chineseAbs, 'index version')
    execFileSync('git', ['add', '--', chineseRel], { cwd: repoDir })
    fs.writeFileSync(chineseAbs, 'worktree version')
    const [staged] = await vcs.safeRevertFiles(repoDir, [chineseRel])
    fs.writeFileSync(chineseAbs, 'external')
    expect(() => vcs.restoreFromTrash(repoDir, chineseRel, staged.trashPath!)).toThrow(/外部编辑/)
    expect(fs.readFileSync(chineseAbs, 'utf8')).toBe('external')
    fs.writeFileSync(chineseAbs, '# 标题\n第一行内容\n')
    fs.writeFileSync(chineseAbs, 'new staged edit')
    execFileSync('git', ['add', '--', chineseRel], { cwd: repoDir })
    fs.writeFileSync(chineseAbs, '# 标题\n第一行内容\n')
    await expect(vcs.restoreFromTrash(repoDir, chineseRel, staged.trashPath!)).rejects.toThrow(/暂存区已改变/)
    expect(execFileSync('git', ['show', ':' + chineseRel], { cwd: repoDir }).toString()).toBe('new staged edit')
    execFileSync('git', ['add', '--', chineseRel], { cwd: repoDir })
    await vcs.restoreFromTrash(repoDir, chineseRel, staged.trashPath!)
    expect(fs.readFileSync(chineseAbs, 'utf8')).toBe('worktree version')
    expect(execFileSync('git', ['show', ':' + chineseRel], { cwd: repoDir }).toString()).toBe('index version')

    fs.unlinkSync(chineseAbs)
    const [deleted] = await vcs.safeRevertFiles(repoDir, [chineseRel])
    expect(fs.existsSync(chineseAbs)).toBe(true)
    await vcs.restoreFromTrash(repoDir, chineseRel, deleted.trashPath!)
    expect(fs.existsSync(chineseAbs)).toBe(false)
    expect(execFileSync('git', ['show', ':' + chineseRel], { cwd: repoDir }).toString()).toBe('index version')
  })

  it('R1-02 validates the whole batch and restores the applied prefix on failure', async () => {
    const dir = makeTempDir('pb-batch-')
    const paths = createPatchbayPaths(makeTempDir('pb-trash-'))
    const git = new GitProvider()
    vi.spyOn(git, 'getStatus').mockResolvedValue(['a', 'b'].map(relPath => ({ relPath, status: 'untracked' })))
    const revert = vi.spyOn(git, 'revertFile').mockImplementation(async (_, rel) => {
      if (rel === 'b') throw new Error('second failed')
      fs.unlinkSync(path.join(dir, rel))
    })
    const vcs = new VcsService(paths, new SettingsStore(paths), git)
    for (const rel of ['a', 'b']) fs.writeFileSync(path.join(dir, rel), rel)
    await expect(vcs.safeRevertFiles(dir, ['a', '../escape'], null, 'git')).rejects.toThrow()
    await expect(vcs.safeRevertFiles(dir, ['a', 'unknown'], null, 'git')).rejects.toThrow()
    expect(revert).not.toHaveBeenCalled()
    await expect(vcs.safeRevertFiles(dir, ['a', 'b'], null, 'git')).rejects.toThrow(/second failed.*已全部回滚/)
    expect(fs.readFileSync(path.join(dir, 'a'), 'utf8')).toBe('a')
    expect(fs.readFileSync(path.join(dir, 'b'), 'utf8')).toBe('b')
    vi.spyOn(vcs, 'restoreFromTrash').mockImplementationOnce(() => { throw new Error('locked') })
    await expect(vcs.safeRevertFiles(dir, ['a', 'b'], null, 'git')).rejects.toMatchObject({
      backups: [expect.objectContaining({ relPath: 'b', trashPath: expect.any(String) })]
    })
  })

  it('parses SVN --xml status, log and blame fixtures with Chinese paths & XML entities cleanly', () => {
    const statusXml = `<?xml version="1.0" encoding="UTF-8"?>
<status>
  <target path=".">
    <entry path="客户端\\界面&amp;布局\\主菜单.cs">
      <wc-status item="modified" revision="128"/>
    </entry>
    <entry path="文档/新增说明.md">
      <wc-status item="unversioned"/>
    </entry>
  </target>
</status>`

    const statuses = parseSvnStatusXml(statusXml)
    expect(statuses).toEqual([
      { relPath: '客户端/界面&布局/主菜单.cs', status: 'modified' },
      { relPath: '文档/新增说明.md', status: 'untracked' }
    ])

    const logXml = `<?xml version="1.0" encoding="UTF-8"?>
<log>
  <logentry revision="129">
    <author>zhangsan</author>
    <date>2026-12-04T08:30:00.000000Z</date>
    <paths><path action="M">/trunk/客户端/主菜单.cs</path></paths>
    <msg>修复 &lt;UI&gt; 缩放问题</msg>
  </logentry>
</log>`

    const commits = parseSvnLogXml(logXml)
    expect(commits).toHaveLength(1)
    expect(commits[0].shortRev).toBe('r129')
    expect(commits[0].message).toBe('修复 <UI> 缩放问题')

    const blameXml = `<?xml version="1.0" encoding="UTF-8"?>
<blame>
  <target path="主菜单.cs">
    <entry line-number="1">
      <commit revision="120"><author>lisi</author><date>2026-12-01T10:00:00Z</date></commit>
    </entry>
  </target>
</blame>`

    const blame = parseSvnBlameXml(blameXml, 'public class MainMenu {}')
    expect(blame[0]).toEqual({
      lineNumber: 1,
      rev: 'r120',
      author: 'lisi',
      date: '2026-12-01',
      content: 'public class MainMenu {}'
    })
  })

  it('resolves Git branch names, detached HEAD short SHA, and SVN branch labels', async () => {
    const dir = makeTempDir('patchbay-git-branch-')
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir })

    const git = new GitProvider()
    // Unborn branch right after git init
    expect(await git.getBranch(dir)).toBe('main')

    fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: dir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
    expect(await git.getBranch(dir)).toBe('main')

    execFileSync('git', ['checkout', '-b', 'feat/show-branch'], { cwd: dir })
    expect(await git.getBranch(dir)).toBe('feat/show-branch')

    const headSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir })
      .toString('utf8')
      .trim()
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: dir })
    expect(await git.getBranch(dir)).toBe(`@${headSha}`)

    const dataDir = makeTempDir('patchbay-vcs-branch-data-')
    const paths = createPatchbayPaths(dataDir)
    const vcs = new VcsService(paths, new SettingsStore(paths))
    expect(await vcs.getBranch(dir, 'git')).toBe(`@${headSha}`)

    expect(extractSvnBranchLabel('trunk/client/src')).toBe('trunk')
    expect(extractSvnBranchLabel('branches/release-1.2/app')).toBe('branches/release-1.2')
    expect(extractSvnBranchLabel('tags/v2.0.0')).toBe('tags/v2.0.0')
    expect(extractSvnBranchLabel('')).toBeNull()

    const svn = new SvnProvider(
      () => 'svn',
      async () => ({
        stdout: Buffer.from(
          '<info><entry><relative-url>^/branches/feat-ui/src</relative-url></entry></info>',
          'utf8'
        ),
        stderr: '',
        exitCode: 0
      })
    )
    expect(await svn.getBranch(dir)).toBe('branches/feat-ui')
  })
})
