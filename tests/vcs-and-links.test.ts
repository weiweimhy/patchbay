import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { parseWorkspaceLink } from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'
import { parseSvnBlameXml, parseSvnLogXml, parseSvnStatusXml } from '@core/vcs/SvnProvider'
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

    // Modify file and run Safe Discard (must back up to trash/ before reverting!)
    fs.writeFileSync(chineseAbs, '# 被修改的标题\n临时内容\n', 'utf8')
    const discardRes = await vcs.safeRevertFiles(repoDir, [chineseRel], null, 'git')
    expect(discardRes[0]?.trashPath).toBeTruthy()
    expect(fs.readFileSync(chineseAbs, 'utf8')).toBe('# 标题\n第一行内容\n')

    // Restore from trash/ Undo
    vcs.restoreFromTrash(repoDir, chineseRel, discardRes[0]!.trashPath!)
    expect(fs.readFileSync(chineseAbs, 'utf8')).toBe('# 被修改的标题\n临时内容\n')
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
})
