import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { IAgentAdapter } from '@core/adapters/types'
import { SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { GitProvider } from '@core/vcs/GitProvider'
import { SvnProvider } from '@core/vcs/SvnProvider'
import { VcsService } from '@core/vcs/VcsService'
import { renderSafeMarkdownHtml } from '@renderer/utils/safeMarkdown'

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
    core.captureBaseline(sessA.id, 'shared.ts')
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
})
