import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexExecAdapter } from '@core/adapters/codex/CodexExecAdapter'
import type { IAgentAdapter } from '@core/adapters/types'
import { AutoCompactService, evaluateAutoCompact } from '@core/compact/AutoCompactService'
import { DEFAULT_AUTO_COMPACT, DEFAULT_TTL_POLICY, SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { BaselineManager } from '@core/diff/BaselineManager'
import { DiffService } from '@core/diff/DiffService'
import { HandoffStore } from '@core/handoff/HandoffStore'
import { createPatchbayPaths } from '@core/paths'
import { buildPluginPartition, PluginService } from '@core/plugins/PluginService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { TtlCleanupService } from '@core/ttl/TtlCleanupService'
import { GitProvider } from '@core/vcs/GitProvider'
import { decodeXmlEntities, parseSvnStatusXml } from '@core/vcs/SvnProvider'
import { VcsService } from '@core/vcs/VcsService'
import { WorkflowOrchestrator } from '@core/workflows/WorkflowOrchestrator'
import { parseAndValidateWorkflowTemplate, WorkflowTemplateLoader } from '@core/workflows/WorkflowTemplateLoader'
import type { UnifiedEvent } from '@shared/events'

const temps: string[] = []
const databases: PatchbayDatabase[] = []
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-core-'))
  temps.push(root)
  return root
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = tempRoot()
  const paths = createPatchbayPaths(tempRoot())
  const database = new PatchbayDatabase(paths)
  databases.push(database)
  const repo = new PatchbayRepository(database.db)
  const project = repo.createProject({ rootPath: root, name: 'test', vcsType: 'none' })
  const session = repo.createSession({ projectId: project.id, engine: 'agy' })
  const baselines = new BaselineManager(paths, repo)
  const diff = new DiffService(baselines, new VcsService(paths, new SettingsStore(paths)))
  return { id: session.id, session, root, paths, project, repo, baselines, diff }
}

describe('Baseline mutations and history', () => {
  it.each([['', 'new\n'], ['old', ''], ['x', 'x\n'], ['x\r\n', 'x'], ['\n', ''], ['', '\n']])(
    'round trips %j ↔ %j without conflating empty files and missing files', async (old, edited) => {
      const { id, root, baselines, diff } = fixture()
      const rel = '..foo.txt'
      const file = path.join(root, rel)
      fs.writeFileSync(file, old)
      diff.captureBaseline(id, root, rel)
      fs.writeFileSync(file, edited)
      expect((await diff.acceptHunk(id, root, rel, 0)).view.hunks).toEqual([])
      expect(baselines.readBaseline(id, rel)?.content).toBe(edited)
      await diff.undoAction(id, root, rel)
      expect((await diff.revertHunk(id, root, rel, 0)).view.hunks).toEqual([])
      expect(fs.readFileSync(file, 'utf8')).toBe(old)
      await diff.undoAction(id, root, rel)
      expect(fs.readFileSync(file, 'utf8')).toBe(edited)
    })

  it('R1-03/R1-04 rejects invalid UTF-8, stale baselines and mismatched hunk IDs without writing', async () => {
    const { id, root, diff, baselines } = fixture()
    const file = path.join(root, 'doc')
    fs.writeFileSync(file, 'A\nkeep\nB')
    diff.captureBaseline(id, root, 'doc')
    fs.writeFileSync(file, 'a\nkeep\nb')
    const view = await diff.getFileDiff(root, 'doc', { source: 'session', sessionId: id })
    await expect(diff.revertHunk(id, root, 'doc', 0, undefined, view.diskSha256, view.baselineSha256, view.hunks[1].id)).rejects.toThrow(/刷新/)
    await diff.acceptHunk(id, root, 'doc', 0)
    await expect(diff.revertAll(id, root, 'doc', undefined, view.diskSha256, view.baselineSha256)).rejects.toThrow(/刷新/)
    expect(fs.readFileSync(file, 'utf8')).toBe('a\nkeep\nb')
    const gbk = Buffer.from([0xd6, 0xd0])
    fs.writeFileSync(file, gbk)
    await expect(diff.acceptAll(id, root, 'doc')).rejects.toThrow(/UTF-8/)
    expect(fs.readFileSync(file)).toEqual(gbk)
    baselines.writeBaselineBytes(id, 'doc', gbk, 'modified')
    fs.writeFileSync(file, 'clean')
    await expect(diff.revertAll(id, root, 'doc')).rejects.toThrow(/UTF-8/)
    expect(fs.readFileSync(file, 'utf8')).toBe('clean')
  })

  it('R1-24/R1-25 distinguishes missing from empty and omits large baselines before reading bytes', async () => {
    const { id, root, diff, baselines } = fixture()
    const file = path.join(root, 'doc')
    diff.captureBaseline(id, root, 'doc')
    fs.writeFileSync(file, '')
    const opts = { source: 'session' as const, sessionId: id }
    expect(await diff.getFileDiff(root, 'doc', opts)).toMatchObject({ baselineExists: false, diskExists: true, hunks: [] })
    await diff.revertAll(id, root, 'doc')
    expect(fs.existsSync(file)).toBe(false)
    fs.writeFileSync(file, '')
    await diff.acceptAll(id, root, 'doc')
    fs.unlinkSync(file)
    await diff.revertAll(id, root, 'doc')
    expect(fs.readFileSync(file).length).toBe(0)
    baselines.writeBaselineBytes(id, 'doc', Buffer.alloc(256 * 1024, 65), 'modified')
    const read = vi.spyOn(baselines, 'readBaseline')
    const view = await diff.getFileDiff(root, 'doc', { ...opts, maxFullBytes: 204800 })
    expect(view).toMatchObject({ baselineBytes: 262144, diskBytes: 0, contentOmitted: true, baselineContent: '', diskContent: '', canMutate: false })
    expect(read).not.toHaveBeenCalled()
    expect((await diff.getFileDiff(root, 'doc', opts)).baselineContent.length).toBe(262144)
  })

  it('rejects invalid indices on both mutation paths before recording Undo or changing bytes', async () => {
    const { id, root, baselines, diff } = fixture()
    const file = path.join(root, 'x')
    fs.writeFileSync(file, 'old')
    diff.captureBaseline(id, root, 'x')
    fs.writeFileSync(file, 'new')
    for (const index of [-1, 1, 0.5, NaN, Infinity]) {
      for (const fn of ['acceptHunk', 'revertHunk'] as const) {
        await expect(diff[fn](id, root, 'x', index)).rejects.toThrow(/hunkIndex 越界/)
      }
    }
    expect(baselines.readBaseline(id, 'x')?.content).toBe('old')
    expect(fs.readFileSync(file, 'utf8')).toBe('new')
    expect((await diff.undoAction(id, root, 'x')).view.canUndo).toBe(false)
  })

  it('evicts only the oldest Undo after 31 accepts', async () => {
    const { id, root, diff, baselines } = fixture()
    const file = path.join(root, 'many')
    const source = Array.from({ length: 31 }, (_, i) => 'old' + i + '\nkeep' + i + '\n').join('')
    fs.writeFileSync(file, source)
    diff.captureBaseline(id, root, 'many')
    fs.writeFileSync(file, source.replaceAll('old', 'new'))
    for (let i = 0; i < 31; i++) await diff.acceptHunk(id, root, 'many', 0)
    for (let i = 0; i < 30; i++) expect((await diff.undoAction(id, root, 'many')).undoId).toBeTruthy()
    const empty = await diff.undoAction(id, root, 'many')
    expect(empty.undoId).toBeUndefined()
    expect(empty.view.hunks).toHaveLength(30)
    expect(baselines.readBaseline(id, 'many')?.content).toBe(source.replace('old0', 'new0'))
  })

  it('refuses binary writeback and restores a deleted text file including Undo to missing', async () => {
    const { id, root, diff } = fixture()
    const bytes = Buffer.from([0, 0xfe, 0xff])
    const file = path.join(root, 'binary')
    fs.writeFileSync(file, bytes)
    diff.captureBaseline(id, root, 'binary')
    for (const op of ['acceptHunk', 'revertHunk'] as const) {
      await expect(diff[op](id, root, 'binary', 0)).rejects.toThrow(/二进制/)
    }
    expect(fs.readFileSync(file)).toEqual(bytes)
    const deleted = path.join(root, 'deleted')
    fs.writeFileSync(deleted, 'first\nsecond\n')
    diff.captureBaseline(id, root, 'deleted')
    fs.unlinkSync(deleted)
    expect(diff.listSessionDiffs(id, root)).toEqual(expect.arrayContaining([
      expect.objectContaining({ relPath: 'binary', removedLineCount: 0, hunkCount: 0 }),
      expect.objectContaining({ relPath: 'deleted', addedLineCount: 0, removedLineCount: 2, hunkCount: 1 })
    ]))
    await diff.revertHunk(id, root, 'deleted', 0)
    expect(fs.readFileSync(deleted, 'utf8')).toBe('first\nsecond\n')
    await diff.undoAction(id, root, 'deleted')
    expect(fs.existsSync(deleted)).toBe(false)
  })
})

it('allows a plugin sibling named ..file.html, but not an actual parent traversal', () => {
  const { root, repo } = fixture()
  const dir = path.join(root, 'plugin')
  fs.mkdirSync(dir)
  const entry = path.join(dir, 'index.html')
  const sibling = path.join(dir, '..file.html')
  const outside = path.join(root, 'outside.html')
  for (const file of [entry, sibling, outside]) fs.writeFileSync(file, '<p>fixture</p>')
  const service = new PluginService(repo)
  const plugin = service.createGlobalPlugin({ name: 'local', entryUrlOrPath: entry })
  const allow = (target: string) => service.authorizeGuestNavigation(
    pathToFileURL(entry).href, pathToFileURL(target).href, buildPluginPartition(plugin.id)
  ).allowed
  expect(allow(sibling)).toBe(true)
  expect(allow(outside)).toBe(false)
})

describe('VCS boundary outputs', () => {
  const ok = (out: string, exitCode = 0) => ({ stdout: Buffer.from(out), stderr: 'fixture', exitCode })
  it('parses Git conflict and rename pairs under a project prefix', async () => {
    const provider = new GitProvider(async (_, args) => args[0] === 'rev-parse'
      ? ok('子 目录/\n') : ok('UU 子 目录/冲突.ts\0R  子 目录/新 名\0子 目录/旧 名\0?? other/a\0'))
    expect(await provider.getStatus('.')).toEqual([
      { relPath: '冲突.ts', status: 'conflicted', staged: true },
      { relPath: '新 名', origPath: '旧 名', status: 'renamed', staged: true }
    ])
  })
  it('maps Git rename sides to the correct revisions and filters outside and malformed records', async () => {
    const provider = new GitProvider(async (_, args) => {
      if (args[0] === 'rev-parse') return ok('子 目录/\n')
      if (args[0] === 'diff-tree') return ok([
        'R100\t子 目录/旧 名\t子 目录/新 名', 'R098\t子 目录/出\toutside/gone',
        'R090\toutside/in\t子 目录/入', 'M\toutside/else', 'junk', 'R100\t子 目录/missing',
        'M\t', '\t子 目录/bad', ''
      ].join('\r\n'))
      return ok(args[1])
    })
    expect(await provider.getCommitDiff('.', 'abc')).toEqual([
      { relPath: '新 名', status: 'renamed', oldContent: 'abc~1:./旧 名', newContent: 'abc:./新 名' },
      { relPath: '出', status: 'deleted', oldContent: 'abc~1:./出', newContent: '' },
      { relPath: '入', status: 'added', oldContent: '', newContent: 'abc:./入' }
    ])
  })
  it('distinguishes empty Git output from command failure', async () => {
    const empty = new GitProvider(async () => ok(''))
    expect(await empty.getStatus('.')).toEqual([])
    expect(await empty.getCommitDiff('.', 'abc')).toEqual([])
    const failed = new GitProvider(async () => ok('', 1))
    await expect(failed.getStatus('.')).rejects.toThrow(/fixture/)
    expect(await failed.getLog('.', { limit: 1 })).toEqual([])
    expect(await failed.getCommitDiff('.', 'abc')).toEqual([])
    expect(await failed.getFileBaseContent('.', 'a')).toBeNull()
  })
  it('decodes SVN XML once and skips non-changes, matching complete single-quoted attributes', () => {
    expect(decodeXmlEntities('&amp;lt; &lt;&gt;&quot;&apos; &#20013;&#x6587; &#x110000; &#99999999;'))
      .toBe("&lt; <>\"' 中文 &#x110000; &#99999999;")
    const entry = (name: string, item: string, props: string) =>
      "<entry old-path='wrong' path='" + name + "'><wc-status item='" + item + "' props='" + props + "'/></entry>"
    const xml = ['ignored', 'external', 'none', 'normal'].map((s) => entry(s, s, 'none')).join('') +
      entry('&#x4e2d;&amp;lt;', 'normal', 'modified')
    expect(parseSvnStatusXml(xml)).toEqual([{ relPath: '中&lt;', status: 'modified', discardBlocked: true }])
  })
})

describe('Auto compact and cache lifetime', () => {
  it('disables each trigger independently, honors model overrides and ignores zero context usage', () => {
    const session = { engine: 'agy' as const, model: 'model' }
    const config = { ...DEFAULT_AUTO_COMPACT, maxTokens: 80, contextRatio: 0.5 }
    const evaluate = (patch: Partial<typeof DEFAULT_AUTO_COMPACT>, used: number) =>
      evaluateAutoCompact({ ...config, ...patch }, session, { contextUsed: used, contextWindow: 100, totalTokens: 999 })
    expect(evaluate({ enabled: false }, 100).shouldCompact).toBe(false)
    expect(evaluate({}, 0).shouldCompact).toBe(false)
    expect(evaluate({ maxTokens: null }, 50).reason).toContain('占比')
    expect(evaluate({ maxTokens: null }, 49).shouldCompact).toBe(false)
    expect(evaluate({ contextRatio: null }, 79).shouldCompact).toBe(false)
    expect(evaluate({ contextRatio: null }, 80).reason).toContain('绝对上限')
    expect(evaluate({ overrides: { agy: { maxTokens: 30, contextRatio: null }, 'agy:model': { maxTokens: 60 } } }, 40))
      .toMatchObject({ shouldCompact: false, effectiveMaxTokens: 60, effectiveContextRatio: null })
  })

  it('writes consecutive checkpoints without overwriting the earlier handoff', () => {
    const { paths, session } = fixture()
    const svc = new AutoCompactService(paths)
    const create = (triggerReason: string) => svc.writeCheckpoint({ session, triggerReason, messages: [] })
    const first = create('first')
    const second = create('second')
    expect([first.checkpointId, second.checkpointId]).toEqual(['ckpt-001', 'ckpt-002'])
    expect(fs.readFileSync(first.filePath, 'utf8')).toContain('first')
    expect(fs.readFileSync(second.filePath, 'utf8')).toContain('second')
  })

  it('applies 7/12/14/60 day boundaries to disk and SQLite and exempts neverExpire', () => {
    const { paths, repo, project, id, baselines } = fixture()
    const now = Math.trunc(Date.now() / 1000) * 1000
    const days = (n: number) => n * 86400000
    const past = (n: number) => new Date(now - days(n))
    const age = (file: string, n: number) => fs.utimesSync(file, past(n), past(n))
    const create = (file: string, n: number) => {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'cache')
      age(file, n)
      return file
    }
    const ttl = new TtlCleanupService(paths, repo)
    const accepted = baselines.writeBaselineContent(id, 'ok', 'content', 'accepted').baselineBlobPath!
    age(accepted, 7)
    repo.updateSession(id, { lastActiveAt: +past(7) })
    const pendingId = repo.createSession({ projectId: project.id, engine: 'agy' }).id
    const pending = baselines.writeBaselineContent(pendingId, 'later', 'pending', 'modified').baselineBlobPath!
    repo.updateSession(pendingId, { lastActiveAt: +past(12) })
    const exempt = repo.createSession({ projectId: project.id, engine: 'agy' }).id
    repo.updateSession(exempt, { neverExpire: true, lastActiveAt: +past(100) })
    const keep = create(path.join(paths.sessionTmpDir(exempt), 'keep'), 100)
    const trash = create(path.join(paths.sessionsDir, '_vcs_trash', 'old'), 7)
    const current = create(path.join(paths.sessionsDir, '_vcs_trash', 'new'), 6)
    const ckpt = create(path.join(paths.sessionCheckpointsDir(id), 'ckpt'), 7)
    const handoff = create(path.join(paths.sessionHandoffDir(id), 'memo'), 7)
    const run = (futureDays: number) => ttl.runCleanup(DEFAULT_TTL_POLICY, { now: now + days(futureDays) })
    const first = run(0)
    expect(first.pendingBaselineWarnings).toMatchObject([{ sessionId: pendingId, ageDays: 12 }])
    expect(fs.existsSync(pending)).toBe(true)
    expect(repo.getDiffBaseline(pendingId, 'later')).not.toBeNull()
    expect(fs.existsSync(accepted)).toBe(false)
    expect(repo.getDiffBaseline(id, 'ok')).toBeNull()
    expect(fs.existsSync(trash)).toBe(false)
    expect(fs.existsSync(current)).toBe(true)
    run(2)
    expect(fs.existsSync(pending)).toBe(false)
    expect(repo.getDiffBaseline(pendingId, 'later')).toBeNull()
    run(52)
    expect([ckpt, handoff].map(f => fs.existsSync(f))).toEqual([true, true])
    run(53)
    expect([ckpt, handoff, keep].map(f => fs.existsSync(f))).toEqual([false, false, true])
  })

  it('uses LRU only above budget, evicts the oldest active cache first, never the token ledger', () => {
    const { paths, repo, project, session } = fixture()
    const newer = repo.createSession({ projectId: project.id, engine: 'agy' })
    repo.updateSession(session.id, { lastActiveAt: Date.now() - 10000 })
    repo.insertUsageRecord({ sessionId: session.id, projectId: project.id, engine: 'agy', model: null,
      turnId: 'permanent', inputTokens: 1, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0,
      reasoningTokens: 0, totalTokens: 3, contextUsed: null, contextWindow: null, durationMs: null })
    const files = [session, newer].map(s => {
      paths.ensureSessionDirs(s.id)
      const file = path.join(paths.sessionTmpDir(s.id), 'cache')
      fs.writeFileSync(file, Buffer.alloc(64))
      return file
    })
    expect(DEFAULT_TTL_POLICY.maxDiskBytes).toBe(2 * 1024 ** 3)
    const ttl = new TtlCleanupService(paths, repo)
    // Scale only the configurable byte limit, not the filesystem or LRU implementation.
    const run = (maxDiskBytes: number) => ttl.runCleanup({ ...DEFAULT_TTL_POLICY, maxDiskBytes })
    expect(run(128).lruEvictedBytes).toBe(0)
    expect(run(127).lruEvictedBytes).toBe(64)
    expect(files.map(f => fs.existsSync(f))).toEqual([false, true])
    expect(repo.listUsageRecords(session.id)).toMatchObject([{ turnId: 'permanent', totalTokens: 3 }])
  })
})

function scriptedAdapter(sendPrompt: IAgentAdapter['sendPrompt']): IAgentAdapter {
  return {
    engine: 'agy', sendPrompt, ensureSession: async p => p.sessionId,
    setMode: async () => {}, respondApproval: vi.fn(async () => {}), abortTurn: async () => {},
    compactSession: async () => ({ method: 'mock' }), closeSession: async () => {}, disposeAll: async () => {}
  }
}

function step(id: string, fields: Record<string, unknown> = {}) {
  return { id, name: id, mode: 'read-only', engine: 'agy', promptTemplate: id, ...fields }
}
function workflowTemplate(steps: ReturnType<typeof step>[]) {
  return { id: 'boundary', name: '边界', version: 1, steps }
}
async function startWorkflow(steps: ReturnType<typeof step>[], adapter: IAgentAdapter) {
  const { paths, repo, id } = fixture()
  paths.ensureBaseDirs()
  fs.writeFileSync(path.join(paths.workflowsDir, 'boundary.json'), JSON.stringify(workflowTemplate(steps)))
  const workflow = new WorkflowOrchestrator({
    repo, templateLoader: new WorkflowTemplateLoader(paths), handoffs: new HandoffStore(paths),
    adapters: { agy: adapter, codex: scriptedAdapter(async () => {}) },
    codexExec: new CodexExecAdapter(), emitEvent: () => {}
  })
  const run = await workflow.startWorkflow({ sessionId: id, templateId: 'boundary', taskPrompt: '检查' })
  return { workflow, runId: run.runId }
}

describe('Workflow execution boundaries', () => {
  it.each([
    ['duplicate ID', workflowTemplate([step('a'), step('a')]), /重复步骤 id/],
    ['output collision', workflowTemplate([step('a', { outputFileName: 'Out.md' }), step('b', { outputFileName: 'OUT.md' })]), /重复的 outputFileName/],
    ['overlong ID', workflowTemplate([step('x'.repeat(65))]), /id 非法/],
    ['invalid mode', workflowTemplate([step('a', { mode: 'sometimes' })]), /mode 必须/],
    ['invalid boolean', workflowTemplate([step('a', { continueOnError: 1 })]), /布尔值/],
    ['wrong version', { ...workflowTemplate([step('a')]), version: '1' }, /version/]
  ] as const)('rejects %s during template loading', (_, template, message) => {
    expect(() => parseAndValidateWorkflowTemplate(JSON.stringify(template))).toThrow(message)
  })

  it.each([true, false])('continues beyond a failed parallel batch only when continueOnError=%s', async allow => {
    const calls: string[] = []
    const adapter = scriptedAdapter(async p => {
      calls.push(p.text)
      if (p.text === 'fail') throw new Error('step failed')
    })
    const { workflow, runId } = await startWorkflow([
      step('fail', { parallelGroup: 'p', continueOnError: allow }),
      step('sibling', { parallelGroup: 'p' }), step('next')
    ], adapter)
    try {
      const result = await workflow.waitForRun(runId)
      expect(result?.status).toBe(allow ? 'completed' : 'failed')
      expect(result?.steps.map(s => s.status)).toEqual(['failed', 'completed', allow ? 'completed' : 'skipped'])
      expect(calls.some(p => p === 'next')).toBe(allow)
    } finally { await workflow.dispose() }
  })

  it('aborts the active adapter step and never executes skipped downstream steps', async () => {
    let release!: () => void
    const running = new Promise<void>(resolve => { release = resolve })
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const calls: string[] = []
    const adapter = scriptedAdapter(async p => {
      calls.push(p.text)
      started()
      await running
    })
    adapter.abortTurn = vi.fn(async () => { release() })
    const { workflow, runId } = await startWorkflow([step('running'), step('next')], adapter)
    try {
      await entered
      const result = await workflow.abortWorkflow(runId)
      expect(result.status).toBe('aborted')
      expect(result.steps.map(s => s.status)).toEqual(['aborted', 'skipped'])
      expect(adapter.abortTurn).toHaveBeenCalledTimes(1)
      expect(calls).toEqual(['running'])
    } finally { release(); await workflow.dispose() }
  })

  it('retries only the failed step with the original upstream handoff', async () => {
    const calls: string[] = []
    const adapter = scriptedAdapter(async (p, cb) => {
      calls.push(p.text)
      if (p.text === 'draft') cb.onEvent(p.sessionId, { type: 'text.delta', text: '原始交接' })
      else if (calls.length === 2) throw new Error('retry me')
    })
    const { workflow, runId } = await startWorkflow([
      step('draft'), step('review', { promptTemplate: 'review {{step:draft}}' })
    ], adapter)
    try {
      expect((await workflow.waitForRun(runId))?.status).toBe('failed')
      await workflow.retryStep(runId, 'review')
      expect((await workflow.waitForRun(runId))?.status).toBe('completed')
      expect(calls).toEqual(['draft', 'review 原始交接', 'review 原始交接'])
    } finally { await workflow.dispose() }
  })
})

it.each(['read-only', 'approve-edits'] as const)('enforces current DB mode when a %s session requests approval', async mode => {
  const events: UnifiedEvent[] = []
  const adapter = scriptedAdapter(async (p, cb) => {
    cb.onEvent(p.sessionId, { type: 'approval.request', requestId: 'req', kind: 'file', summary: '写文件', rawPayload: {} })
  })
  const core = new PatchbayCore({ dataRoot: tempRoot(), adapters: { agy: adapter } })
  try {
    const project = core.createProject({ rootPath: tempRoot(), name: 'guard' })
    const session = core.createSession({ projectId: project.id, engine: 'agy', mode })
    core.subscribeSessionEvents(e => events.push(e.event))
    await core.sendPrompt({ sessionId: session.id, text: 'test' })
    if (mode === 'read-only') {
      expect(events.some(e => e.type === 'approval.request')).toBe(false)
      expect(events).toContainEqual({ type: 'warning', message: '只读模式锁已在核心层拦截权限请求：写文件' })
      expect(core.getSessionRuntime(session.id).pendingApprovals).toEqual([])
      expect(core.getWorkspace().sessions[0].status).toBe('running')
      expect(adapter.respondApproval).toHaveBeenCalledWith(session.id, 'req', 'deny')
    } else {
      expect(events.some(e => e.type === 'approval.request')).toBe(true)
      expect(core.getSessionRuntime(session.id).pendingApprovals).toHaveLength(1)
      expect(core.getWorkspace().sessions[0].status).toBe('waiting-approval')
      await core.setSessionMode(session.id, 'read-only')
    }
    await expect(core.respondApproval({ sessionId: session.id, requestId: 'req', decision: 'allow' }))
      .rejects.toThrow('只读模式锁已启用，禁止批准写入或命令执行请求。')
    expect(adapter.respondApproval).toHaveBeenLastCalledWith(session.id, 'req', 'deny')
    expect(core.getSessionRuntime(session.id).pendingApprovals).toEqual([])
    expect(core.getWorkspace().sessions[0].status).toBe('running')
  } finally { await core.dispose() }
})
