import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PENDING_RESTORE_SETTINGS_FILENAME } from '@core/backup/DataBackupService'
import { PENDING_RESTORE_DB_FILENAME } from '@core/db/Database'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import type { IAgentAdapter } from '@core/adapters/types'
import { SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { GitProvider } from '@core/vcs/GitProvider'
import { SvnProvider } from '@core/vcs/SvnProvider'
import { VcsService } from '@core/vcs/VcsService'
import { EventRingBuffer } from '@core/adapters/EventRingBuffer'
import { resolveTrustedExecutableAsync, clearResolvedExecutableCache } from '@core/utils/resolveExecutable'
import { isLoopbackHostname } from '@shared/gatewayUrl'
import { decodeApprovalCountSig, encodeApprovalCountSig } from '@shared/runtimeGuards'
import { deriveDefaultHostAlias } from '@renderer/utils/remoteHostHelpers'
import { renderSafeMarkdownHtml } from '@renderer/utils/safeMarkdown'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (activeCores.length > 0) {
    await activeCores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Cross-Review Hardening Regressions (P0 & P1)', () => {
  it('P0-1: neutralizes raw HTML tags and javascript: links in Markdown', () => {
    const payload = [
      '<script>window.patchbayApi.invoke("vcsRevertFiles")</script>',
      '<img src=x onerror="alert(1)">',
      '[click me](javascript:alert(1))',
      '[safe](src/app.ts#L10)'
    ].join('\n\n')

    const html = renderSafeMarkdownHtml(payload)
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img ')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('href="src/app.ts#L10"')
  })

  it('P0-1b: neutralizes backslash-escaped HTML and unsafe Attached file / prompt tokens', () => {
    const backslashPayload = '\\<img src=x onerror=alert(1)> and \\<script>alert(2)\\</script>'
    for (const highlightPromptTokens of [false, true]) {
      const html = renderSafeMarkdownHtml(backslashPayload, { highlightPromptTokens })
      expect(html).not.toContain('<img ')
      expect(html).not.toContain('<script>')
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    }

    const promptPayload = [
      '/git-workflow \\<svg onload=alert(1)>',
      '[Attached file: "<img src=x>" ("javascript:alert(1)")]'
    ].join('\n\n')
    const promptHtml = renderSafeMarkdownHtml(promptPayload, { highlightPromptTokens: true })
    expect(promptHtml).toContain('md-prompt-token-skill')
    expect(promptHtml).not.toContain('<svg onload')
    expect(promptHtml).not.toContain('<img ')
    expect(promptHtml).not.toContain('href="javascript:')
    expect(promptHtml).toContain('&lt;svg onload=alert(1)&gt;')
    expect(promptHtml).toContain('&lt;img src=x&gt;')
  })

  it('P0-2 & P0-4: blocks cross-project Diff mutation and refuses Revert All when baseline is unavailable', async () => {
    const dataRoot = makeTempDir('patchbay-hard-data-')
    const projADir = makeTempDir('patchbay-hard-a-')
    const projBDir = makeTempDir('patchbay-hard-b-')

    fs.writeFileSync(path.join(projADir, 'shared.ts'), 'export const fromA = 1\n', 'utf8')
    fs.writeFileSync(path.join(projBDir, 'shared.ts'), 'export const fromB = 2\n', 'utf8')

    const core = new PatchbayCore({ dataRoot })
    const projA = core.createProject({ rootPath: projADir, name: 'A' })
    const projB = core.createProject({ rootPath: projBDir, name: 'B' })
    const sessA = core.createSession({ projectId: projA.id, engine: 'agy' })

    // Non-VCS existing file with NO captured baseline MUST be unavailable & refuse Revert All
    const viewUnavailable = await core.getFileDiff(projA.id, 'shared.ts', {
      sessionId: sessA.id,
      source: 'session'
    })
    expect(viewUnavailable.baselineState).toBe('unavailable')
    expect(viewUnavailable.canMutate).toBe(false)
    await expect(
      core.revertAllDiff(sessA.id, 'shared.ts', { expectedProjectId: projA.id })
    ).rejects.toThrow(/缺少可靠的 Session Baseline/)
    expect(fs.existsSync(path.join(projADir, 'shared.ts'))).toBe(true)

    // Cross-project READ guard: getFileDiff refuses mixing Project B with Session A
    await expect(
      core.getFileDiff(projB.id, 'shared.ts', { sessionId: sessA.id, source: 'session' })
    ).rejects.toThrow(/跨项目读取 Diff 已拦截/)

    // Cross-project WRITE guard: Session A MUST NOT mutate when expectedProjectId is Project B
    await core.captureBaseline(sessA.id, 'shared.ts')
    fs.writeFileSync(path.join(projADir, 'shared.ts'), 'export const fromA = 99\n', 'utf8')
    await expect(
      core.revertAllDiff(sessA.id, 'shared.ts', { expectedProjectId: projB.id })
    ).rejects.toThrow(/跨项目操作已拦截/)

    // External edit -> Refresh -> Undo guard: afterDiskSha256 still blocks Undo even after refreshing view!
    await core.revertAllDiff(sessA.id, 'shared.ts', {
      expectedProjectId: projA.id
    })
    fs.writeFileSync(path.join(projADir, 'shared.ts'), 'export const external = true\n', 'utf8')
    const refreshedView = await core.getFileDiff(projA.id, 'shared.ts', {
      sessionId: sessA.id,
      source: 'session'
    })
    await expect(
      core.undoDiffAction(sessA.id, 'shared.ts', {
        expectedProjectId: projA.id,
        expectedDiskSha256: refreshedView.diskSha256
      })
    ).rejects.toThrow(/阻止 Undo/)
    // File was NOT overwritten by stale Undo
    expect(fs.readFileSync(path.join(projADir, 'shared.ts'), 'utf8')).toBe(
      'export const external = true\n'
    )

    await core.dispose()
  })

  it('P0-3 & P1-2: Git/SVN command failures NEVER delete files, and restoreFromTrash rejects non-trash paths', async () => {
    const dataRoot = makeTempDir('patchbay-vcs-safe-data-')
    const repoDir = makeTempDir('patchbay-vcs-safe-repo-')
    const targetFile = path.join(repoDir, 'important.ts')
    fs.writeFileSync(targetFile, 'important content\n', 'utf8')

    // Mock GitProvider where checkout fails -> MUST throw and preserve disk file
    const failingGit = new GitProvider(async (_repo, args) => {
      if (args[0] === 'status') {
        return { stdout: Buffer.from(' M important.ts\0'), stderr: '', exitCode: 0 }
      }
      return { stdout: Buffer.alloc(0), stderr: 'index.lock exists', exitCode: 128 }
    })
    await expect(failingGit.revertFile(repoDir, 'important.ts')).rejects.toThrow(/git restore HEAD 失败/)
    expect(fs.existsSync(targetFile)).toBe(true)

    // Mock SvnProvider where svn revert fails -> MUST throw and preserve disk file
    const failingSvn = new SvnProvider(
      () => 'svn',
      async (_exe, _repo, args) => {
        if (args[0] === 'status') {
          return {
            stdout: Buffer.from(
              '<status><target path="."><entry path="important.ts"><wc-status item="modified"/></entry></target></status>'
            ),
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: Buffer.alloc(0), stderr: 'working copy locked', exitCode: 1 }
      }
    )
    await expect(failingSvn.revertFile(repoDir, 'important.ts')).rejects.toThrow(/svn revert 失败/)
    expect(fs.existsSync(targetFile)).toBe(true)

    // restoreFromTrash rejects arbitrary file under dataRoot (e.g., settings.json)
    const paths = createPatchbayPaths(dataRoot)
    const settings = new SettingsStore(paths)
    settings.init()
    const vcs = new VcsService(paths, settings)
    expect(() => vcs.restoreFromTrash(repoDir, 'important.ts', paths.settingsPath)).toThrow(
      /outside allowed Patchbay trash/
    )
  })

  it('P1-6: SVN getCommitDiff strips subdirectory relative-url prefix cleanly', async () => {
    const calls: string[][] = []
    const svn = new SvnProvider(
      () => 'svn',
      async (_exe, _repo, args) => {
        calls.push(args)
        if (args[0] === 'info') {
          return {
            stdout: Buffer.from('<info><entry><relative-url>^/trunk/client</relative-url></entry></info>'),
            stderr: '',
            exitCode: 0
          }
        }
        if (args[0] === 'log') {
          return {
            stdout: Buffer.from(
              '<log><logentry revision="10"><paths><path action="M">/trunk/client/src/UI.cs</path><path action="M">/trunk/server/Api.cs</path></paths></logentry></log>'
            ),
            stderr: '',
            exitCode: 0
          }
        }
        if (args[0] === 'cat') {
          const target = args[3] === '--' ? args[4] : args[3]
          return { stdout: Buffer.from(`content@${args[2]}:${target}`), stderr: '', exitCode: 0 }
        }
        return { stdout: Buffer.alloc(0), stderr: '', exitCode: 1 }
      }
    )

    const diffs = await svn.getCommitDiff('D:\\wc', 'r10')
    expect(diffs).toHaveLength(1)
    expect(diffs[0].relPath).toBe('src/UI.cs')
    expect(diffs[0].oldContent).toBe('content@9:src/UI.cs')
    expect(diffs[0].newContent).toBe('content@10:src/UI.cs')
  })

  it('P1-3 & P1-4: batch delete closes active adapters & failed turn does not trigger completed-unread or compact', async () => {
    const dataRoot = makeTempDir('patchbay-batch-data-')
    const projDir = makeTempDir('patchbay-batch-proj-')
    const closedSessions: string[] = []
    let compactCalled = false

    const fakeAdapter: IAgentAdapter = {
      engine: 'agy',
      async ensureSession() {
        return 'ext-1'
      },
      async sendPrompt(params, callbacks) {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-fail' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 't-fail',
          stopReason: 'cancelled',
          usage: {
            engine: 'agy',
            inputTokens: 600_000,
            outputTokens: 10,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 600_010,
            contextUsed: 600_010,
            contextWindow: 1_000_000
          }
        })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() {
        compactCalled = true
        return { method: 'mock' }
      },
      async closeSession(sid) {
        closedSessions.push(sid)
      },
      async disposeAll() {}
    }

    const core = new PatchbayCore({ dataRoot, adapters: { agy: fakeAdapter } })
    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'agy' })

    await core.sendPrompt({ sessionId: sess.id, text: 'cancel me' })
    await new Promise((r) => setTimeout(r, 30))

    const after = core.repo.getSession(sess.id)!
    expect(after.status).toBe('error')
    expect(after.unread).toBe(false)
    expect(compactCalled).toBe(false)

    await core.batchSessions({ sessionIds: [sess.id], action: 'delete' })
    expect(closedSessions).toContain(sess.id)

    await core.dispose()
  })

  it('S1-1: neutralizes inRawBlock XSS payloads (pre/code/script) and keeps streaming prefix cache equivalent', () => {
    const rawBlockPayloads = [
      'x <pre> <img/src=x onerror=alert(1)>',
      'inline <code><svg onload=alert(1)></code> test',
      'open <kbd><iframe src="javascript:alert(1)"></iframe></kbd>',
      '<script> <img src=x onerror=alert(2)>'
    ]
    for (const payload of rawBlockPayloads) {
      for (const highlightPromptTokens of [false, true]) {
        const html = renderSafeMarkdownHtml(payload, { highlightPromptTokens })
        expect(html).not.toContain('<img')
        expect(html).not.toContain('<svg')
        expect(html).not.toContain('<iframe')
        expect(html).not.toContain('<script>')
        expect(html).not.toContain('<pre>')
        expect(html).not.toContain('<code><')
      }
    }
    expect(renderSafeMarkdownHtml('x <pre> <img/src=x onerror=alert(1)>')).toContain('&lt;img/src=x onerror=alert(1)&gt;')

    const longDoc = [
      '# Section One',
      '',
      'Intro paragraph with [safe](src/main.ts#L12) and inline `const a = 1` repeated to exceed cache threshold. ' +
        'Padding text here for block cache coverage.',
      '',
      '```ts',
      'export function greet(name: string): string {',
      '  return `hello ${name}`',
      '}',
      '```',
      '',
      'Second paragraph after fence explaining the next step in sufficient detail.',
      '',
      '| ColA | ColB |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      'Final streaming tail with ```ts\nconst pending = true'
    ].join('\n')

    for (let cut = 180; cut < longDoc.length; cut += 45) {
      renderSafeMarkdownHtml(longDoc.slice(0, cut), { streaming: true })
    }
    const streamedFinal = renderSafeMarkdownHtml(longDoc, { streaming: true })
    const uncachedReference = renderSafeMarkdownHtml(longDoc.replace('# Section One', '# Section ONE'), {
      streaming: true
    }).replace('# Section ONE', '# Section One').replace('Section ONE', 'Section One')
    expect(streamedFinal).toBe(uncachedReference)
  })

  it('S2: preserves EventRingBuffer monotonic seq on clearAll and resolves Windows executables in non-ASCII PATH dirs', async () => {
    const ring = new EventRingBuffer(10)
    const e1 = ring.push('s1', { type: 'text.delta', text: 'a' })
    const e2 = ring.push('s1', { type: 'text.delta', text: 'b' })
    expect(e2.seq).toBe(e1.seq + 1)
    ring.clearAll()
    const meta = ring.replayWithMeta('s1', 0)
    expect(meta.latestSeq).toBe(2)
    expect(meta.truncated).toBe(true)
    const e3 = ring.push('s1', { type: 'text.delta', text: 'c' })
    expect(e3.seq).toBe(3)

    if (process.platform === 'win32') {
      const unicodeDir = path.join(makeTempDir('patchbay-中文路径-'), '工具')
      fs.mkdirSync(unicodeDir, { recursive: true })
      const fakeExe = path.join(unicodeDir, 'patchbay-dummy-cli.exe')
      fs.writeFileSync(fakeExe, '')
      const prevPath = process.env.PATH
      clearResolvedExecutableCache()
      process.env.PATH = `${unicodeDir};${prevPath ?? ''}`
      try {
        const resolved = await resolveTrustedExecutableAsync('patchbay-dummy-cli')
        expect(resolved.resolvedPath.toLowerCase()).toBe(fakeExe.toLowerCase())
        expect(fs.existsSync(resolved.resolvedPath)).toBe(true)
      } finally {
        process.env.PATH = prevPath
        clearResolvedExecutableCache()
      }
    }
  })

  it('S4-S5: unifies loopback [::1] alias, approval count signatures, and TS/ESLint/packaging guardrails', () => {
    expect(isLoopbackHostname('localhost')).toBe(true)
    expect(isLoopbackHostname('127.0.0.1')).toBe(true)
    expect(isLoopbackHostname('[::1]')).toBe(true)
    expect(isLoopbackHostname('example.com')).toBe(false)
    expect(deriveDefaultHostAlias('http://[::1]:39281')).toBe('隧道主机 ([::1]:39281)')

    const sig = encodeApprovalCountSig({ s1: [{}, {}], empty: [], s2: [{}] })
    const decoded = decodeApprovalCountSig(sig)
    expect(decoded.s1).toHaveLength(2)
    expect(decoded.s2).toHaveLength(1)
    expect(decoded.empty).toBeUndefined()

    const repoRoot = path.resolve(__dirname, '..')
    const nodeTsconfig = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'tsconfig.node.json'), 'utf8')
    ) as { compilerOptions: { types?: string[] }; include?: string[] }
    expect(nodeTsconfig.compilerOptions.types ?? []).not.toContain('vitest/globals')
    expect(nodeTsconfig.include ?? []).not.toContain('tests/**/*')
    expect(fs.existsSync(path.join(repoRoot, 'tsconfig.test.json'))).toBe(true)

    const eslintCfg = fs.readFileSync(path.join(repoRoot, 'eslint.config.mjs'), 'utf8')
    expect(eslintCfg).toContain("'./tsconfig.test.json'")
    expect(eslintCfg).toContain("'@typescript-eslint/no-misused-promises': 'error'")

    const builderYml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')
    expect(builderYml).toContain('!node_modules/node-addon-api/**')
  })

  it('R2-P1-1: serializes concurrent async SessionMessageStore writes and reconciles interleaved sync mutations', async () => {
    const dataRoot = makeTempDir('patchbay-r2-msgstore-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SessionMessageStore(paths)
    const session = {
      id: 'sess-concurrent-1',
      projectId: 'proj-1',
      groupId: null,
      title: 'Concurrent Session',
      engine: 'codex' as const,
      externalSessionId: null,
      model: null,
      mode: 'approve-edits' as const,
      status: 'idle' as const,
      unread: false,
      pinned: false,
      neverExpire: false,
      sortOrder: 0,
      tags: [],
      lastActiveAt: Date.now(),
      archivedAt: null,
      createdAt: Date.now(),
      parentSessionId: null,
      handoffPath: null
    }

    store.saveMessages(session.id, [
      { id: 'm0', sessionId: session.id, role: 'assistant', content: 'seed', createdAt: 100 }
    ])
    store.writeMeta(session, { thoughtLevel: 'low' })

    // Parallel async appends + meta patches must preserve every update
    await Promise.all([
      store.appendMessageAsync(session.id, {
        id: 'm1',
        sessionId: session.id,
        role: 'user',
        content: 'one',
        createdAt: 101
      }),
      store.appendMessageAsync(session.id, {
        id: 'm2',
        sessionId: session.id,
        role: 'assistant',
        content: 'two',
        createdAt: 102
      }),
      store.appendMessageAsync(session.id, {
        id: 'm3',
        sessionId: session.id,
        role: 'user',
        content: 'three',
        createdAt: 103
      }),
      store.writeMetaAsync(session, { serviceTier: 'fast' }),
      store.writeMetaAsync(session, { reasoningSummary: 'detailed' })
    ])

    expect(store.readMessages(session.id).map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(store.readMeta(session.id)).toMatchObject({
      thoughtLevel: 'low',
      serviceTier: 'fast',
      reasoningSummary: 'detailed'
    })

    // Sync updateMessageFeedback & writeMeta arriving mid-await must not be overwritten
    const origWriteFile = fs.promises.writeFile.bind(fs.promises)
    let injectedMsgSync = false
    let injectedMetaSync = false
    vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (
      targetPath: fs.PathLike,
      data: unknown,
      options?: unknown
    ) => {
      const targetStr = String(targetPath)
      if (!injectedMsgSync && targetStr.includes('messages.json')) {
        injectedMsgSync = true
        store.updateMessageFeedback(session.id, 'm0', 'up')
      }
      if (!injectedMetaSync && targetStr.includes('meta.json')) {
        injectedMetaSync = true
        store.writeMeta(session, { snoozedUntil: 987654 })
      }
      return origWriteFile(targetPath, data as string, options as never)
    }) as typeof fs.promises.writeFile)

    await Promise.all([
      store.appendMessageAsync(session.id, {
        id: 'm4',
        sessionId: session.id,
        role: 'assistant',
        content: 'four',
        createdAt: 104
      }),
      store.writeMetaAsync(session, { thoughtLevel: 'xhigh' })
    ])
    vi.restoreAllMocks()

    const msgsAfter = store.readMessages(session.id)
    expect(msgsAfter.map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
    expect(msgsAfter[0]?.feedback).toBe('up')
    expect(store.readMeta(session.id)).toMatchObject({
      thoughtLevel: 'xhigh',
      serviceTier: 'fast',
      reasoningSummary: 'detailed',
      snoozedUntil: 987654
    })
  })

  it('R2-P1-2: deletes SQLite diff_baselines rows before unlinking blobs during maxDiskBytes LRU eviction', async () => {
    const dataRoot = makeTempDir('patchbay-r2-ttl-')
    const projDir = makeTempDir('patchbay-r2-ttl-proj-')
    const core = new PatchbayCore({ dataRoot })
    activeCores.push(core)

    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex' })
    const blobDir = core.paths.sessionBaselinesDir(sess.id)
    fs.mkdirSync(blobDir, { recursive: true })
    const blobPath = path.join(blobDir, 'target.blob')
    fs.writeFileSync(blobPath, Buffer.alloc(4096, 0x78))
    core.repo.upsertDiffBaseline({
      sessionId: sess.id,
      relPath: 'src/app.ts',
      baselineBlobPath: blobPath,
      status: 'accepted',
      updatedAt: Date.now() - 1000
    })

    let dbRowCountAtUnlink: number | null = null
    const origUnlink = fs.promises.unlink.bind(fs.promises)
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (targetPath) => {
      if (path.resolve(String(targetPath)) === path.resolve(blobPath)) {
        dbRowCountAtUnlink = core.repo.listDiffBaselines(sess.id).length
      }
      return origUnlink(targetPath)
    })

    const res = await core.ttl.runCleanup({
      tmpAndTrashDays: 7,
      acceptedBaselinesDays: 7,
      pendingBaselinesDays: 14,
      checkpointsAndHandoffDays: 60,
      maxDiskBytes: 128
    })

    expect(res.lruEvictedBytes).toBeGreaterThanOrEqual(4096)
    expect(dbRowCountAtUnlink).toBe(0)
    expect(core.repo.listDiffBaselines(sess.id)).toEqual([])
    expect(fs.existsSync(blobPath)).toBe(false)
  })

  it('R2-P1-3: cleans pending-restore.db.settings.json on failed verification and clears stale staged files after hotReloaded restore', async () => {
    const dataRoot = makeTempDir('patchbay-r2-pending-restore-')
    const projDir = makeTempDir('patchbay-r2-pending-proj-')
    const paths = createPatchbayPaths(dataRoot)
    const core1 = new PatchbayCore({ dataRoot })
    activeCores.push(core1)
    core1.updateSettings({ defaultModel: 'keep-me' })
    core1.createProject({ name: 'KeepProject', rootPath: projDir })
    const cleanBackup = await core1.createBackupNow()
    await core1.dispose()
    activeCores.pop()

    // Case 1: Invalid pending-restore.db must delete pending-restore.db.settings.json and never overwrite settings
    fs.mkdirSync(paths.backupsDir, { recursive: true })
    const stagedDbPath = path.join(paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
    const stagedSettingsPath = path.join(paths.backupsDir, PENDING_RESTORE_SETTINGS_FILENAME)
    fs.writeFileSync(stagedDbPath, 'not-a-valid-sqlite-db', 'utf8')
    fs.writeFileSync(stagedSettingsPath, JSON.stringify({ defaultModel: 'corrupt-model' }), 'utf8')

    const core2 = new PatchbayCore({ dataRoot })
    activeCores.push(core2)
    expect(core2.database.appliedStagedRestore).toBe(false)
    expect(fs.existsSync(stagedDbPath)).toBe(false)
    expect(fs.existsSync(stagedSettingsPath)).toBe(false)
    expect(core2.getSettings().defaultModel).toBe('keep-me')

    // Case 2: Subsequent hot-reloaded restore clears stale pending-restore artifacts before next boot
    core2.updateSettings({ defaultModel: 'mutated-before-restore' })
    const staleProjDir = makeTempDir('patchbay-r2-pending-stale-proj-')
    core2.createProject({ name: 'StaleProject', rootPath: staleProjDir })
    await core2.database.backupToFile(stagedDbPath)
    fs.writeFileSync(
      stagedSettingsPath,
      JSON.stringify({ defaultModel: 'stale-staged-model' }),
      'utf8'
    )
    const restoreRes = await core2.restoreBackupArchive({ fileName: cleanBackup.fileName })
    expect(restoreRes.hotReloaded).toBe(true)
    expect(fs.existsSync(stagedDbPath)).toBe(false)
    expect(fs.existsSync(stagedSettingsPath)).toBe(false)
    await core2.dispose()
    activeCores.pop()

    const core3 = new PatchbayCore({ dataRoot })
    activeCores.push(core3)
    expect(core3.getSettings().defaultModel).toBe('keep-me')
    expect(core3.getWorkspace().projects.map((p) => p.name)).toEqual(['KeepProject'])
  })

  it('R2-P1-4/P2-1: bundles lightbox CSS for MobilePwaShell and declares 09-home-approvals-workflow.css on lazy modals', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const mobileShell = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/mobile/MobilePwaShell.tsx'),
      'utf8'
    )
    const handoffDrawer = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/HandoffDrawer.tsx'),
      'utf8'
    )
    const switchModal = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/SwitchEngineModal.tsx'),
      'utf8'
    )
    const lightboxCss = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/styles/04a-lightbox.css'),
      'utf8'
    )
    const stylesEntry = fs.readFileSync(path.join(repoRoot, 'src/renderer/styles.css'), 'utf8')

    expect(mobileShell).toContain("import '../styles/04a-lightbox.css'")
    expect(handoffDrawer).toContain("import '../styles/09-home-approvals-workflow.css'")
    expect(switchModal).toContain("import '../styles/09-home-approvals-workflow.css'")
    expect(stylesEntry).toContain("@import './styles/04a-lightbox.css';")
    expect(lightboxCss).toContain('.composer-lightbox-card')
    expect(lightboxCss).toContain('.composer-lightbox-img')
  })
})
