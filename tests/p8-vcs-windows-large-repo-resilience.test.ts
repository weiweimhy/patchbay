import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
import {
  decodeTextBuffer,
  FileTreeService,
  inspectExactDiskPathCase,
  isLikelyBinary
} from '@core/files/FileTreeService'
import { CliHistoryImportService } from '@core/import/CliHistoryImportService'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { buildGitCommandArgs, GIT_COMMON_ARGS, GitProvider } from '@core/vcs/GitProvider'
import { VcsService } from '@core/vcs/VcsService'
import type { ChatMessage, VcsFileStatus } from '@shared/types'
import {
  buildExpandAllChangesConfirmCopy,
  buildPaginatedVcsStatusRows,
  getHiddenSelectedVcsPaths,
  paginateChangeItems,
  stepChangeListLimit,
  toggleSelectVcsPaths,
  VCS_CHANGE_LIST_PAGE_SIZE
} from '@renderer/utils/vcsUiHelpers'

const tempDirs: string[] = []
const databases: PatchbayDatabase[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFixture() {
  const dataRoot = makeTempDir('patchbay-p86b-data-')
  const repoRoot = makeTempDir('patchbay-p86b-repo-')
  const paths = createPatchbayPaths(dataRoot)
  const settings = new SettingsStore(paths)
  settings.init()
  const db = new PatchbayDatabase(paths)
  databases.push(db)
  const repo = new PatchbayRepository(db.db)
  const project = repo.createProject({ name: 'P8.6b测试仓', rootPath: repoRoot, vcsType: 'none' })
  const session = repo.createSession({ projectId: project.id, engine: 'codex', title: '测试会话' })
  const vcs = new VcsService(paths, settings)
  const baselines = new BaselineManager(paths, repo)
  const diff = new DiffService(baselines, vcs)
  const fileTree = new FileTreeService(paths)
  const messageStore = new SessionMessageStore(paths)
  return {
    dataRoot,
    repoRoot,
    paths,
    settings,
    db,
    repo,
    project,
    session,
    vcs,
    baselines,
    diff,
    fileTree,
    messageStore
  }
}

function initGitRepo(): string {
  const repoRoot = makeTempDir('patchbay-p86b-git-')
  execFileSync('git', ['init'], { cwd: repoRoot })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoRoot })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoRoot })
  return repoRoot
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (databases.length > 0) {
    databases.pop()!.close()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

describe('P8.6b Git/Windows Resilience, 200-Row Pagination & Fault Isolation', () => {
  describe('1. Git auto-gc / maintenance lock prevention', () => {
    it('prepends maintenance.auto=0 and gc.auto=0 alongside Windows UTF-8 flags', () => {
      expect(GIT_COMMON_ARGS).toEqual([
        '-c',
        'core.quotepath=false',
        '-c',
        'i18n.logOutputEncoding=utf-8',
        '-c',
        'maintenance.auto=0',
        '-c',
        'gc.auto=0'
      ])

      const fullArgs = buildGitCommandArgs(['status', '--porcelain=v1'], ['--no-pager'])
      expect(fullArgs).toEqual([
        '--no-pager',
        '-c',
        'core.quotepath=false',
        '-c',
        'i18n.logOutputEncoding=utf-8',
        '-c',
        'maintenance.auto=0',
        '-c',
        'gc.auto=0',
        'status',
        '--porcelain=v1'
      ])
    })

    it('runs real GitProvider queries and decodes GB18030 commit diffs without mojibake', async () => {
      const repoRoot = initGitRepo()
      // GB18030 bytes for "中文旧编码\n" -> D6 D0 CE C4 BE C9 B1 E0 C2 EB 0A
      const gbOld = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xbe, 0xc9, 0xb1, 0xe0, 0xc2, 0xeb, 0x0a])
      // GB18030 bytes for "中文新编码\n" -> D6 D0 CE C4 D0 C2 B1 E0 C2 EB 0A
      const gbNew = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xd0, 0xc2, 0xb1, 0xe0, 0xc2, 0xeb, 0x0a])
      const file = path.join(repoRoot, 'legacy-gbk.txt')
      fs.writeFileSync(file, gbOld)
      execFileSync('git', ['add', 'legacy-gbk.txt'], { cwd: repoRoot })
      execFileSync('git', ['commit', '-m', 'init gbk'], { cwd: repoRoot })

      fs.writeFileSync(file, gbNew)
      execFileSync('git', ['add', 'legacy-gbk.txt'], { cwd: repoRoot })
      execFileSync('git', ['commit', '-m', 'update gbk'], { cwd: repoRoot })

      const git = new GitProvider()
      const log = await git.getLog(repoRoot, { limit: 5 })
      expect(log.length).toBe(2)

      const commitDiffs = await git.getCommitDiff(repoRoot, log[0]!.rev)
      expect(commitDiffs).toHaveLength(1)
      expect(commitDiffs[0]).toMatchObject({
        relPath: 'legacy-gbk.txt',
        status: 'modified',
        oldContent: '中文旧编码\n',
        newContent: '中文新编码\n'
      })
    })
  })

  describe('2. GB18030 Chinese fallback decoding & true binary detection', () => {
    it('decodes GBK/GB18030 buffers cleanly while classifying NUL and binary payloads as binary', () => {
      // GBK: "你好世界\r\n" -> C4 E3 BA C3 CA C0 BD E7 0D 0A
      const gbBuf = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0x0d, 0x0a])
      expect(isLikelyBinary(gbBuf)).toBe(false)
      expect(decodeTextBuffer(gbBuf)).toEqual({
        isBinary: false,
        encoding: 'gb18030',
        content: '你好世界\r\n'
      })

      // UTF-8 & UTF-8 BOM stay exact
      const utf8Buf = Buffer.from('正常UTF8文本\n', 'utf8')
      expect(decodeTextBuffer(utf8Buf)).toEqual({
        isBinary: false,
        encoding: 'utf-8',
        content: '正常UTF8文本\n'
      })
      const bomBuf = Buffer.from('\uFEFF带BOM中文\n', 'utf8')
      expect(decodeTextBuffer(bomBuf)).toEqual({
        isBinary: false,
        encoding: 'utf-8-bom',
        content: '带BOM中文\n'
      })

      // True binary with NUL byte
      const nulBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a])
      expect(isLikelyBinary(nulBinary)).toBe(true)
      expect(decodeTextBuffer(nulBinary)).toEqual({
        isBinary: true,
        encoding: 'binary',
        content: ''
      })

      // Non-NUL binary with excessive control bytes
      const ctrlBinary = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x7f, 0x81, 0x40, 0x06, 0x07])
      expect(isLikelyBinary(ctrlBinary)).toBe(true)
      expect(decodeTextBuffer(ctrlBinary).encoding).toBe('binary')

      // Non-NUL invalid GB18030 byte sequence (0x80 and 0xFF are invalid in GB18030)
      const invalidGb = Buffer.from([0x80, 0xff, 0xfe, 0x80, 0xff])
      expect(isLikelyBinary(invalidGb)).toBe(true)
      expect(decodeTextBuffer(invalidGb).encoding).toBe('binary')
    })

    it('renders GB18030 read-only preview & Diff accurately without allowing destructive UTF-8 hunk writeback', async () => {
      const { repoRoot, session, fileTree, diff } = createFixture()
      const rel = '配置/说明.txt'
      const abs = path.join(repoRoot, rel)
      fs.mkdirSync(path.dirname(abs), { recursive: true })

      // "第一行\r\n中文旧值\r\n" in GBK
      const gbBaseline = Buffer.from([
        0xb5, 0xda, 0xd2, 0xbb, 0xd0, 0xd0, 0x0d, 0x0a,
        0xd6, 0xd0, 0xce, 0xc4, 0xbe, 0xc9, 0xd6, 0xb5, 0x0d, 0x0a
      ])
      // "第一行\r\n中文新值\r\n" in GBK
      const gbDisk = Buffer.from([
        0xb5, 0xda, 0xd2, 0xbb, 0xd0, 0xd0, 0x0d, 0x0a,
        0xd6, 0xd0, 0xce, 0xc4, 0xd0, 0xc2, 0xd6, 0xb5, 0x0d, 0x0a
      ])

      fs.writeFileSync(abs, gbBaseline)
      diff.captureBaseline(session.id, repoRoot, rel)
      fs.writeFileSync(abs, gbDisk)

      const preview = await fileTree.readFile(repoRoot, rel)
      expect(preview).toMatchObject({
        isBinary: false,
        encoding: 'gb18030',
        lineEnding: 'CRLF',
        content: '第一行\r\n中文新值\r\n'
      })

      const summaries = diff.listSessionDiffs(session.id, repoRoot)
      expect(summaries).toHaveLength(1)
      expect(summaries[0]).toMatchObject({
        relPath: rel,
        hunkCount: 1,
        addedLineCount: 1,
        removedLineCount: 1
      })

      const view = await diff.getFileDiff(repoRoot, rel, {
        sessionId: session.id,
        source: 'session'
      })
      expect(view).toMatchObject({
        isBinary: false,
        encoding: 'gb18030',
        lineEnding: 'CRLF',
        baselineContent: '第一行\r\n中文旧值\r\n',
        diskContent: '第一行\r\n中文新值\r\n',
        canMutate: false,
        canRevert: false
      })
      expect(view.hunks).toHaveLength(1)
      expect(view.hunks[0]!.removedLines).toEqual(['中文旧值'])
      expect(view.hunks[0]!.addedLines).toEqual(['中文新值'])

      // Guardrail: refuse per-hunk UTF-8 writeback so raw GB18030 bytes remain intact
      await expect(diff.revertHunk(session.id, repoRoot, rel, 0)).rejects.toThrow(/GB18030/)
      expect(fs.readFileSync(abs)).toEqual(gbDisk)
    })
  })

  describe('3. Windows case-only rename safe revert guardrail', () => {
    it('detects file and directory letter-case mismatches against real directory entries', () => {
      const root = makeTempDir('patchbay-p86b-case-')
      fs.mkdirSync(path.join(root, 'src', 'utils'), { recursive: true })
      fs.writeFileSync(path.join(root, 'src', 'utils', 'widget.ts'), 'export const x = 1\n')

      expect(inspectExactDiskPathCase(root, 'src/utils/widget.ts')).toEqual({
        exactMatch: true,
        missing: false,
        caseMismatch: false,
        actualRelPath: 'src/utils/widget.ts'
      })

      expect(inspectExactDiskPathCase(root, 'src/utils/Widget.ts')).toEqual({
        exactMatch: false,
        missing: false,
        caseMismatch: true,
        actualRelPath: 'src/utils/widget.ts'
      })

      expect(inspectExactDiskPathCase(root, 'Src/utils/widget.ts')).toEqual({
        exactMatch: false,
        missing: false,
        caseMismatch: true,
        actualRelPath: 'src/utils/widget.ts'
      })

      expect(inspectExactDiskPathCase(root, 'src/utils/absent.ts')).toEqual({
        exactMatch: false,
        missing: true,
        caseMismatch: false,
        actualRelPath: null
      })
    })

    it('blocks BaselineManager.softDeleteToTrash and DiffService.revertAll on case-only renamed files', async () => {
      const { repoRoot, session, baselines, diff } = createFixture()
      fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true })
      // Baseline recorded as newly added "src/Widget.ts", while disk actually holds "src/widget.ts"
      diff.captureBaseline(session.id, repoRoot, 'src/Widget.ts')
      const actualLower = path.join(repoRoot, 'src', 'widget.ts')
      fs.writeFileSync(actualLower, 'export const kept = true\n', 'utf8')

      expect(() => baselines.softDeleteToTrash(session.id, repoRoot, 'src/Widget.ts')).toThrow(
        /大小写变更/
      )
      expect(fs.existsSync(actualLower)).toBe(true)
      expect(fs.readFileSync(actualLower, 'utf8')).toBe('export const kept = true\n')

      await expect(diff.revertAll(session.id, repoRoot, 'src/Widget.ts')).rejects.toThrow(/大小写变更/)
      expect(fs.existsSync(actualLower)).toBe(true)
      expect(fs.readFileSync(actualLower, 'utf8')).toBe('export const kept = true\n')

      // Exact case still deletes safely into trash/
      const exactTrash = baselines.softDeleteToTrash(session.id, repoRoot, 'src/widget.ts')
      expect(exactTrash).toBeTruthy()
      expect(fs.existsSync(actualLower)).toBe(false)
    })

    it('blocks GitProvider.revertFile and VcsService.safeRevertFiles when target casing differs from disk', async () => {
      const { paths, settings } = createFixture()
      const repoRoot = makeTempDir('patchbay-p86b-gitcase-')
      fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true })
      const actualLower = path.join(repoRoot, 'src', 'readme.md')
      fs.writeFileSync(actualLower, '# keep me\n', 'utf8')

      const fakeGit = new GitProvider(async (_repo, args) => {
        if (args[0] === 'rev-parse') {
          return { stdout: Buffer.from('', 'utf8'), stderr: '', exitCode: 0 }
        }
        if (args[0] === 'status') {
          // Simulate Git reporting untracked "src/README.md" while disk has "src/readme.md"
          return {
            stdout: Buffer.from('?? src/README.md\0', 'utf8'),
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: Buffer.alloc(0), stderr: '', exitCode: 0 }
      })

      await expect(fakeGit.revertFile(repoRoot, 'src/README.md')).rejects.toThrow(/大小写变更/)
      expect(fs.existsSync(actualLower)).toBe(true)
      expect(fs.readFileSync(actualLower, 'utf8')).toBe('# keep me\n')

      const vcs = new VcsService(paths, settings, fakeGit)
      await expect(vcs.safeRevertFiles(repoRoot, ['src/README.md'], null, 'git')).rejects.toThrow(
        /大小写变更/
      )
      expect(fs.existsSync(actualLower)).toBe(true)
    })
  })

  describe('4. Large repository 200-row pagination with full-list filter priority', () => {
    function buildLargeStatusList(count: number): VcsFileStatus[] {
      const items: VcsFileStatus[] = []
      for (let i = 0; i < count; i++) {
        const padded = String(i).padStart(4, '0')
        if (i < 150) {
          items.push({ relPath: `src/staged/file-${padded}.ts`, status: 'modified', staged: true })
        } else if (i < 900) {
          const name = i === 850 ? `src/unstaged/needle-tail-${padded}.test.ts` : `src/unstaged/file-${padded}.ts`
          items.push({ relPath: name, status: 'modified', staged: false })
        } else {
          const name = i === 1150 ? `src/untracked/needle-tail-${padded}.ts` : `src/untracked/new-${padded}.ts`
          items.push({ relPath: name, status: 'untracked', staged: false })
        }
      }
      return items
    }

    it('paginates 1200 changes at 200 rows per batch and preserves full-list filter priority', () => {
      const items = buildLargeStatusList(1200)
      expect(VCS_CHANGE_LIST_PAGE_SIZE).toBe(200)

      // Initial page: 200 visible, 1000 remaining
      const page1 = buildPaginatedVcsStatusRows(items, 'git', '', 200)
      expect(page1.totalFilteredCount).toBe(1200)
      expect(page1.visibleCount).toBe(200)
      expect(page1.remainingCount).toBe(1000)
      expect(page1.hasMore).toBe(true)
      expect(page1.nextBatchCount).toBe(200)
      expect(page1.visibleItems).toHaveLength(200)
      // First 150 are staged, next 50 are unstaged (group order preserved across pagination)
      expect(page1.visibleItems.slice(0, 150).every((i) => i.staged)).toBe(true)
      expect(page1.visibleItems.slice(150, 200).every((i) => !i.staged && i.status === 'modified')).toBe(
        true
      )

      // Step by 200
      const nextLimit = stepChangeListLimit(200, page1.totalFilteredCount)
      expect(nextLimit).toBe(400)
      const page2 = buildPaginatedVcsStatusRows(items, 'git', '', nextLimit)
      expect(page2.visibleCount).toBe(400)
      expect(page2.remainingCount).toBe(800)

      // Full-list filter priority: matches items at index 850 & 1150 (well past row 200)
      const filtered = buildPaginatedVcsStatusRows(items, 'git', 'needle-tail', 200)
      expect(filtered.totalFilteredCount).toBe(2)
      expect(filtered.visibleCount).toBe(2)
      expect(filtered.hasMore).toBe(false)
      expect(filtered.visibleItems.map((i) => i.relPath)).toEqual([
        'src/unstaged/needle-tail-0850.test.ts',
        'src/untracked/needle-tail-1150.ts'
      ])

      // Custom predicate (ready for P9.1 test-file filtering) also filters full list before slicing
      const testOnly = buildPaginatedVcsStatusRows(
        items,
        'git',
        { predicate: (item) => item.relPath.endsWith('.test.ts') },
        200
      )
      expect(testOnly.totalFilteredCount).toBe(1)
      expect(testOnly.visibleItems[0]!.relPath).toBe('src/unstaged/needle-tail-0850.test.ts')

      // Select-all-visible strictly targets visible page paths only
      const visiblePaths = page1.visibleItems.map((i) => i.relPath)
      const selected = toggleSelectVcsPaths([], visiblePaths)
      expect(selected).toHaveLength(200)
      expect(getHiddenSelectedVcsPaths(selected, filtered.visibleItems.map((i) => i.relPath))).toHaveLength(
        200
      )

      // Generic paginateChangeItems & expand-all confirm copy
      const genericPage = paginateChangeItems(items, 200)
      expect(genericPage.visibleCount).toBe(200)
      expect(genericPage.remainingCount).toBe(1000)
      const confirmCopy = buildExpandAllChangesConfirmCopy(
        genericPage.remainingCount,
        genericPage.totalCount
      )
      expect(confirmCopy.title).toContain('展开全部')
      expect(confirmCopy.message).toContain('1200')
      expect(confirmCopy.message).toContain('1000')
    })

    it('wires 200-row pagination and expand-all confirmation in VcsPanel and RightWorkbench', () => {
      const vcsPanelSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/VcsPanel.tsx'),
        'utf8'
      )
      const vcsChangesSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/vcs/VcsChangesSection.tsx'),
        'utf8'
      )
      const fileTreeSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/workbench/VirtualizedFileTree.tsx'),
        'utf8'
      )
      expect(vcsPanelSrc).toContain('buildPaginatedVcsStatusRows')
      expect(vcsPanelSrc).toContain('buildExpandAllChangesConfirmCopy')
      expect(vcsChangesSrc).toContain('显示更多（剩余 {remainingItemCount} 项）')
      expect(vcsChangesSrc).toContain('展开全部')

      expect(fileTreeSrc).toContain('paginateChangeItems(filteredSessionDiffs, changedVisibleLimit)')
      expect(fileTreeSrc).toContain('buildExpandAllChangesConfirmCopy')
      expect(fileTreeSrc).toContain('显示更多（剩余 {paginatedSessionDiffs.remainingCount} 项）')
    })
  })

  describe('5. SessionMessageStore corruption degradation & atomic writes', () => {
    it.each([
      ['0-byte file', Buffer.alloc(0), 'empty'],
      ['truncated JSON', Buffer.from('[{"id":"1","role":"user"', 'utf8'), 'invalid-json'],
      ['non-array JSON', Buffer.from('{"not":"an-array"}', 'utf8'), 'invalid-shape'],
      ['invalid UTF-8 bytes', Buffer.from([0xff, 0xfe, 0x00, 0x80]), 'invalid-utf8']
    ] as const)(
      'safely degrades %s to empty messages without throwing or modifying the original file',
      (_label, rawBytes, expectedReason) => {
        const { paths, session, messageStore } = createFixture()
        paths.ensureSessionDirs(session.id)
        const filePath = paths.sessionMessagesPath(session.id)
        fs.writeFileSync(filePath, rawBytes)

        const status = messageStore.readMessagesWithStatus(session.id)
        expect(status.messages).toEqual([])
        expect(status.corruption).toMatchObject({
          reason: expectedReason,
          filePath
        })
        expect(messageStore.readMessages(session.id)).toEqual([])
        expect(messageStore.getLastCorruption(session.id)?.reason).toBe(expectedReason)

        // Original corrupted bytes must be preserved untouched
        expect(fs.readFileSync(filePath)).toEqual(rawBytes)

        // Write/append paths still refuse to silently overwrite corrupted history (R1-13 guardrail)
        const msg: ChatMessage = {
          id: 'm-1',
          sessionId: session.id,
          role: 'user',
          content: 'hello',
          createdAt: Date.now()
        }
        expect(() => messageStore.appendMessage(session.id, msg)).toThrow(/保留原文件/)
        expect(fs.readFileSync(filePath)).toEqual(rawBytes)
      }
    )

    it('surfaces structured historyCorruption via PatchbayCore without crashing session load', () => {
      const dataRoot = makeTempDir('patchbay-p86b-core-corrupt-')
      const repoRoot = makeTempDir('patchbay-p86b-core-repo-')
      const core = new PatchbayCore({ dataRoot })
      cores.push(core)
      const project = core.createProject({ name: 'corrupt-proj', rootPath: repoRoot })
      const session = core.createSession({ projectId: project.id, engine: 'codex' })
      core.paths.ensureSessionDirs(session.id)
      const filePath = core.paths.sessionMessagesPath(session.id)
      fs.writeFileSync(filePath, '')

      expect(core.getSessionMessages(session.id)).toEqual([])
      const runtime = core.getSessionRuntime(session.id)
      expect(runtime.historyCorruption).toMatchObject({
        reason: 'empty',
        filePath
      })
    })

    it('writes meta.json atomically via same-directory .tmp + renameSync in writeMeta and markHandoffInjected', () => {
      const { paths, session, messageStore } = createFixture()
      const renameSpy = vi.spyOn(fs, 'renameSync')
      const metaPath = paths.sessionMetaPath(session.id)

      messageStore.writeMeta(session, { thoughtLevel: 'high', handoffInjected: false })
      expect(renameSpy).toHaveBeenCalledTimes(1)
      const [firstTmp, firstDest] = renameSpy.mock.calls[0]!
      expect(String(firstTmp)).toContain(`${metaPath}.`)
      expect(String(firstTmp)).toMatch(/\.tmp$/)
      expect(firstDest).toBe(metaPath)

      messageStore.markHandoffInjected(session.id)
      expect(renameSpy).toHaveBeenCalledTimes(2)
      const [secondTmp, secondDest] = renameSpy.mock.calls[1]!
      expect(String(secondTmp)).toContain(`${metaPath}.`)
      expect(String(secondTmp)).toMatch(/\.tmp$/)
      expect(secondDest).toBe(metaPath)

      expect(messageStore.readMeta(session.id)).toMatchObject({
        id: session.id,
        thoughtLevel: 'high',
        handoffInjected: true
      })

      // No leftover .tmp files in session directory
      const leftovers = fs
        .readdirSync(paths.sessionDir(session.id))
        .filter((name) => name.endsWith('.tmp'))
      expect(leftovers).toEqual([])

      // Corrupt meta.json is quarantined to .corrupt-*.bak instead of silent loss
      fs.writeFileSync(metaPath, '{not-valid-json', 'utf8')
      expect(messageStore.readMeta(session.id)).toBeNull()
      messageStore.writeMeta(session, { status: 'error', externalSessionId: 'ext-crash-1' })
      const backups = fs
        .readdirSync(paths.sessionDir(session.id))
        .filter((name) => name.startsWith('meta.json.corrupt-') && name.endsWith('.bak'))
      expect(backups).toHaveLength(1)
      expect(messageStore.readMeta(session.id)).toMatchObject({
        id: session.id,
        status: 'error',
        externalSessionId: 'ext-crash-1'
      })
    })
  })

  describe('6. CliHistoryImportService fault isolation on mixed bad directories', () => {
    it('isolates 0-byte, binary, corrupt, blacklisted, and unreadable files without aborting valid imports', async () => {
      const { repo, messageStore, project } = createFixture()
      const scanDir = makeTempDir('patchbay-p86b-import-mixed-')

      const validFile = path.join(scanDir, 'valid-session.jsonl')
      fs.writeFileSync(
        validFile,
        [
          JSON.stringify({
            type: 'session_meta',
            timestamp: '2026-12-01T10:00:00Z',
            payload: { id: 'codex-valid-1', cwd: project.rootPath, model: 'gpt-5.4' }
          }),
          JSON.stringify({
            type: 'response_item',
            timestamp: '2026-12-01T10:00:05Z',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我检查状态' }] }
          }),
          JSON.stringify({
            type: 'response_item',
            timestamp: '2026-12-01T10:00:10Z',
            payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成检查' }] }
          })
        ].join('\n'),
        'utf8'
      )

      const emptyFile = path.join(scanDir, 'empty.jsonl')
      fs.writeFileSync(emptyFile, '')

      const binaryFile = path.join(scanDir, 'binary-garbage.jsonl')
      fs.writeFileSync(binaryFile, Buffer.from([0x00, 0xff, 0x01, 0x02, 0x00]))

      const corruptFile = path.join(scanDir, 'corrupt.jsonl')
      fs.writeFileSync(corruptFile, '{"broken": \nnot-json-at-all\n', 'utf8')

      const eaccesFile = path.join(scanDir, 'unreadable-perm.jsonl')
      fs.writeFileSync(eaccesFile, '{"role":"user","content":"blocked"}\n', 'utf8')

      const secretFile = path.join(scanDir, 'auth.json')
      fs.writeFileSync(secretFile, '{"token":"never-read"}', 'utf8')

      const realReadFile = fs.promises.readFile.bind(fs.promises)
      vi.spyOn(fs.promises, 'readFile').mockImplementation((async (
        filePath: fs.PathLike | fs.promises.FileHandle,
        ...rest: unknown[]
      ) => {
        if (typeof filePath === 'string' && path.resolve(filePath) === path.resolve(eaccesFile)) {
          const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException
          err.code = 'EACCES'
          throw err
        }
        return (realReadFile as (...args: unknown[]) => Promise<unknown>)(filePath, ...rest)
      }) as typeof fs.promises.readFile)

      const importer = new CliHistoryImportService(repo, messageStore, {
        defaultRoots: [{ path: scanDir, engineHint: 'codex' }]
      })

      const scanRes = await importer.scan()
      expect(scanRes.candidates).toHaveLength(1)
      expect(scanRes.candidates[0]).toMatchObject({
        sourcePath: path.resolve(validFile),
        externalSessionId: 'codex-valid-1',
        matchedProjectId: project.id
      })

      const skippedPaths = scanRes.skipped.map((s) => path.basename(s.path))
      expect(skippedPaths).toEqual(
        expect.arrayContaining([
          'empty.jsonl',
          'binary-garbage.jsonl',
          'corrupt.jsonl',
          'unreadable-perm.jsonl',
          'auth.json'
        ])
      )
      expect(
        scanRes.skipped.find((s) => path.basename(s.path) === 'unreadable-perm.jsonl')?.reason
      ).toBe('unreadable')
      expect(scanRes.skipped.find((s) => path.basename(s.path) === 'auth.json')?.reason).toBe(
        'credential-blacklist'
      )

      // Batch import isolates bad entries and still imports valid entry
      const importRes = await importer.importSessions({
        items: [
          { sourcePath: eaccesFile, projectId: project.id },
          { sourcePath: binaryFile, projectId: project.id },
          { sourcePath: validFile, projectId: project.id }
        ]
      })
      expect(importRes.importedCount).toBe(1)
      expect(importRes.errorCount).toBe(2)
      expect(importRes.results.find((r) => r.status === 'imported')?.sessionId).toBeTruthy()
    })
  })
})
