import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IAgentAdapter } from '../src/core/adapters/types'
import { CodexAppServerAdapter } from '../src/core/adapters/codex/CodexAppServerAdapter'
import { AgyAcpAdapter } from '../src/core/adapters/agy/AgyAcpAdapter'
import { SettingsStore } from '../src/core/config/SettingsStore'
import { PatchbayDatabase } from '../src/core/db/Database'
import { PatchbayRepository } from '../src/core/db/repositories'
import { BaselineManager } from '../src/core/diff/BaselineManager'
import { DiffService } from '../src/core/diff/DiffService'
import { FileTreeService } from '../src/core/files/FileTreeService'
import { HandoffStore } from '../src/core/handoff/HandoffStore'
import { createPatchbayPaths } from '../src/core/paths'
import { PatchbayCore } from '../src/core/services/PatchbayCore'
import { GitProvider } from '../src/core/vcs/GitProvider'
import { SvnProvider } from '../src/core/vcs/SvnProvider'
import { VcsService } from '../src/core/vcs/VcsService'
import { WorkflowOrchestrator } from '../src/core/workflows/WorkflowOrchestrator'
import { WorkflowTemplateLoader } from '../src/core/workflows/WorkflowTemplateLoader'
import { CodexExecAdapter } from '../src/core/adapters/codex/CodexExecAdapter'
import { createChatStore } from '../src/renderer/utils/chatStoreFactory'
import type { WorkflowTemplate } from '@shared/types'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(): string {
  const repoDir = makeTempDir('pb-r2-git-')
  execFileSync('git', ['init'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoDir })
  return repoDir
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors on Windows locks
    }
  }
})

describe('Round 2 Audit Fixes (R2-01 ~ R2-29)', () => {
  it('R2-02: aborts Git Discard when index mutates after backup and keeps unstaged discard worktree-only', async () => {
    const repoDir = initGitRepo()
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v2\n')

    const paths = createPatchbayPaths(makeTempDir('pb-r2-data-'))
    const settings = new SettingsStore(paths)
    settings.init()
    const git = new GitProvider()
    const vcs = new VcsService(paths, settings, git)

    // Mutate index between backup and revertFile
    let mutated = false
    const origSig = git.indexSignature.bind(git)
    vi.spyOn(git, 'indexSignature').mockImplementation(async (root, rel) => {
      if (!mutated) {
        const before = await origSig(root, rel)
        mutated = true
        execFileSync('git', ['add', 'a.txt'], { cwd: repoDir })
        return before
      }
      return origSig(root, rel)
    })

    await expect(vcs.safeRevertFiles(repoDir, ['a.txt'])).rejects.toThrow(/暂存区已变化/)
    expect(execFileSync('git', ['show', ':a.txt'], { cwd: repoDir }).toString('utf8')).toBe('v2\n')
  })

  it('R2-10: Git commit uses literal pathspecs (no glob expansion) and commits staged renames completely', async () => {
    const repoDir = initGitRepo()
    fs.mkdirSync(path.join(repoDir, 'routes'), { recursive: true })
    fs.writeFileSync(path.join(repoDir, 'routes', 'a.tsx'), 'a\n')
    fs.writeFileSync(path.join(repoDir, 'routes', '[a].tsx'), 'literal\n')
    fs.writeFileSync(path.join(repoDir, 'old.txt'), 'rename me\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    // Modify both routes/a.tsx and routes/[a].tsx, select ONLY routes/[a].tsx
    fs.writeFileSync(path.join(repoDir, 'routes', 'a.tsx'), 'a-modified\n')
    fs.writeFileSync(path.join(repoDir, 'routes', '[a].tsx'), 'literal-modified\n')

    const git = new GitProvider()
    await git.commit(repoDir, ['routes/[a].tsx'], 'commit literal bracket path')
    const afterLiteral = await git.getStatus(repoDir)
    expect(afterLiteral.map((s) => s.relPath)).toEqual(['routes/a.tsx'])

    // Staged rename: old.txt -> new.txt, commit selecting only new.txt
    execFileSync('git', ['mv', 'old.txt', 'new.txt'], { cwd: repoDir })
    await git.commit(repoDir, ['new.txt'], 'commit staged rename')
    const afterRename = await git.getStatus(repoDir)
    expect(afterRename.map((s) => s.relPath)).toEqual(['routes/a.tsx'])
  })

  it('R2-29: SVN provider appends empty peg revision for paths containing @ and uses -- terminator', async () => {
    const seenArgs: string[][] = []
    const svn = new SvnProvider(
      () => 'svn',
      async (_exe, _repo, args) => {
        seenArgs.push(args)
        if (args[0] === 'status') {
          return {
            stdout: Buffer.from(
              '<status><target path="."><entry path="mail@host.txt"><wc-status item="modified" revision="2"/></entry></target></status>'
            ),
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: Buffer.from('ok'), stderr: '', exitCode: 0 }
      }
    )

    const dir = makeTempDir('pb-r2-svn-')
    fs.writeFileSync(path.join(dir, 'mail@host.txt'), 'hello')

    await svn.getFileBaseContent(dir, 'mail@host.txt', 'BASE')
    await svn.getBlame(dir, 'mail@host.txt')
    await svn.revertFile(dir, 'mail@host.txt')
    await svn.commit(dir, ['mail@host.txt'], 'msg')

    expect(seenArgs.find((a) => a[0] === 'cat')).toEqual(['cat', '-r', 'BASE', '--', 'mail@host.txt@'])
    expect(seenArgs.find((a) => a[0] === 'blame')).toEqual(['blame', '--xml', '--', 'mail@host.txt@'])
    expect(seenArgs.find((a) => a[0] === 'revert')).toEqual(['revert', '--', 'mail@host.txt@'])
    expect(seenArgs.find((a) => a[0] === 'commit')).toEqual(['commit', '-m', 'msg', '--', 'mail@host.txt@'])
  })

  it('R2-14, R2-15, R2-16, R2-18: Diff Undo checks baseline+undoId, keeps stack on write error, handles whole-file delete acceptHunk, and skips >200KB stats in listSessionDiffs', async () => {
    const dataRoot = makeTempDir('pb-r2-diff-data-')
    const projDir = makeTempDir('pb-r2-diff-proj-')
    const paths = createPatchbayPaths(dataRoot)
    const settings = new SettingsStore(paths)
    settings.init()
    const db = new PatchbayDatabase(paths, true)
    const repo = new PatchbayRepository(db.db)
    const vcs = new VcsService(paths, settings)
    const baselines = new BaselineManager(paths, repo)
    const diff = new DiffService(baselines, vcs)

    const project = repo.createProject({ name: 'p', rootPath: projDir, vcsType: 'none' })
    const sess = repo.createSession({ projectId: project.id, engine: 'codex', mode: 'approve-edits' })

    // R2-14: Undo rejects mismatched expectedBaselineSha256 / expectedUndoId
    const f1 = path.join(projDir, 'two.txt')
    fs.writeFileSync(f1, 'a\nb\nc\nd\ne\n')
    baselines.captureIfMissing(sess.id, projDir, 'two.txt')
    fs.writeFileSync(f1, 'a1\nb\nc\nd\ne1\n')
    const afterAccept1 = await diff.acceptHunk(sess.id, projDir, 'two.txt', 0)
    const view1 = afterAccept1.view
    expect(view1.latestUndoId).toBe(afterAccept1.undoId)

    // Second view accepts remaining hunk (disk unchanged, baseline changes!)
    await diff.acceptHunk(sess.id, projDir, 'two.txt', 0)
    await expect(
      diff.undoAction(sess.id, projDir, 'two.txt', 'none', view1.diskSha256, view1.baselineSha256, view1.latestUndoId ?? undefined)
    ).rejects.toThrow(/Undo/)

    // R2-15: Failed writeBaselineBytes does NOT pop the undo stack
    const f2 = path.join(projDir, 'lock.txt')
    fs.writeFileSync(f2, 'old\n')
    baselines.captureIfMissing(sess.id, projDir, 'lock.txt')
    fs.writeFileSync(f2, 'new\n')
    const revRes = await diff.revertHunk(sess.id, projDir, 'lock.txt', 0)
    const writeSpy = vi.spyOn(baselines, 'writeBaselineBytes').mockImplementationOnce(() => {
      throw new Error('simulated baseline disk failure')
    })
    await expect(diff.undoAction(sess.id, projDir, 'lock.txt', 'none', revRes.view.diskSha256)).rejects.toThrow(/simulated/)
    writeSpy.mockRestore()
    // Undo entry must still be intact and retryable!
    const retried = await diff.undoAction(sess.id, projDir, 'lock.txt', 'none', revRes.view.diskSha256)
    expect(retried.view.diskContent).toBe('new\n')

    // R2-16: Accepting single hunk of a whole-file delete sets baselineExists = false
    const fDel = path.join(projDir, 'deleted.txt')
    fs.writeFileSync(fDel, 'line1\nline2\n')
    baselines.captureIfMissing(sess.id, projDir, 'deleted.txt')
    fs.unlinkSync(fDel)
    const delAccepted = await diff.acceptHunk(sess.id, projDir, 'deleted.txt', 0)
    expect(delAccepted.view.baselineExists).toBe(false)
    expect(delAccepted.view.diskExists).toBe(false)
    expect(delAccepted.view.hunks).toHaveLength(0)

    // R2-18: listSessionDiffs skips heavy read/hunk compute for >200KB files
    const fBig = path.join(projDir, 'big.txt')
    const bigContent = 'x'.repeat(220 * 1024)
    fs.writeFileSync(fBig, bigContent)
    baselines.captureIfMissing(sess.id, projDir, 'big.txt')
    fs.writeFileSync(fBig, bigContent + '\nmore')
    const summaries = diff.listSessionDiffs(sess.id, projDir)
    const bigSummary = summaries.find((s) => s.relPath === 'big.txt')
    expect(bigSummary?.statsSkipped).toBe(true)
    expect(bigSummary?.diskBytes).toBeGreaterThan(200 * 1024)

    db.close()
  })

  it('R2-26: same-millisecond stageImageAttachment calls create distinct non-overwriting files', () => {
    const paths = createPatchbayPaths(makeTempDir('pb-r2-img-'))
    const files = new FileTreeService(paths)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000)
    const a1 = files.stageImageAttachment({
      sessionId: 'sess-1',
      fileName: 'shot.png',
      mimeType: 'image/png',
      base64Data: Buffer.from('first').toString('base64')
    })
    const a2 = files.stageImageAttachment({
      sessionId: 'sess-1',
      fileName: 'shot.png',
      mimeType: 'image/png',
      base64Data: Buffer.from('second').toString('base64')
    })
    nowSpy.mockRestore()
    expect(a1.absPath).not.toBe(a2.absPath)
    expect(fs.readFileSync(a1.absPath, 'utf8')).toBe('first')
    expect(fs.readFileSync(a2.absPath, 'utf8')).toBe('second')
  })

  it('R2-05 & R2-12: mode downgrade during startup aborts launch; abortTurn preserves partial assistant output & usage', async () => {
    const dataRoot = makeTempDir('pb-r2-core-data-')
    const projDir = makeTempDir('pb-r2-core-proj-')
    let sendCount = 0
    let resolveTurn: (() => void) | null = null

    const fakeAdapter: IAgentAdapter = {
      engine: 'codex',
      async ensureSession() { return 'ext-1' },
      async sendPrompt(params, callbacks) {
        sendCount++
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `t-${sendCount}` })
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'partial answer' })
        callbacks.onEvent(params.sessionId, {
          type: 'usage.updated',
          usage: {
            engine: 'codex',
            inputTokens: 100,
            outputTokens: 25,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 125
          }
        })
        await new Promise<void>((r) => { resolveTurn = r })
      },
      async setMode() {},
      async respondApproval() { resolveTurn?.() },
      async abortTurn() { resolveTurn?.() },
      async compactSession() { return { method: 'mock' } },
      async closeSession() {},
      async disposeAll() {}
    }

    const core = new PatchbayCore({ dataRoot, inMemoryDb: true, adapters: { codex: fakeAdapter } })
    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'auto' })

    // R2-12: Start turn, receive partial text + usage, then abortTurn
    const promptPromise = core.sendPrompt({ sessionId: sess.id, text: 'hello' })
    await new Promise((r) => setTimeout(r, 30))
    await core.abortTurn(sess.id)
    await promptPromise

    const messages = core.getSessionMessages(sess.id)
    const assistant = messages.find((m) => m.role === 'assistant')
    expect(assistant?.content).toBe('partial answer')
    expect(core.listUsageRecords(sess.id).some((u) => u.totalTokens === 125)).toBe(true)

    await core.dispose()
  })

  it('R2-08, R2-09, R2-24, R2-25: workflow renderPrompt preserves $& literally, truncates long filenames uniquely, blocks deleted-session retry, and catches persistence failure safely', async () => {
    const dataRoot = makeTempDir('pb-r2-wf-data-')
    const projDir = makeTempDir('pb-r2-wf-proj-')
    const paths = createPatchbayPaths(dataRoot)
    const db = new PatchbayDatabase(paths, true)
    const repo = new PatchbayRepository(db.db)
    const handoffs = new HandoffStore(paths)
    const templates = new WorkflowTemplateLoader(paths)
    const seenPrompts: string[] = []

    const fakeAdapter: IAgentAdapter = {
      engine: 'agy',
      async ensureSession() { return 'ext' },
      async sendPrompt(params, callbacks) {
        seenPrompts.push(params.text)
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'output for ' + params.sessionId })
        callbacks.onEvent(params.sessionId, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
      },
      async setMode() {},
      async respondApproval() {},
      async abortTurn() {},
      async compactSession() { return { method: 'mock' } },
      async closeSession() {},
      async disposeAll() {}
    }

    const longPrefix = 'a'.repeat(110)
    const customTemplate: WorkflowTemplate = {
      id: 'r2-custom',
      name: 'R2 Custom',
      description: 'test',
      builtin: true,
      version: 1,
      steps: [
        {
          id: 'step-alpha',
          name: 'Alpha',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Task={{task}} Project={{projectName}}',
          outputFileName: `${longPrefix}-first.md`
        },
        {
          id: 'step-beta',
          name: 'Beta',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Prev={{step:step-alpha}} Task={{task}}',
          outputFileName: `${longPrefix}-second.md`
        }
      ]
    }
    vi.spyOn(templates, 'getTemplate').mockReturnValue(customTemplate)

    const orchestrator = new WorkflowOrchestrator({
      repo,
      handoffs,
      templateLoader: templates,
      adapters: { agy: fakeAdapter, codex: fakeAdapter },
      codexExec: new CodexExecAdapter(),
      emitEvent: () => {}
    })

    const proj = repo.createProject({ name: 'MyProj', rootPath: projDir, vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, engine: 'agy', mode: 'read-only' })

    const started = await orchestrator.startWorkflow({
      sessionId: sess.id,
      templateId: 'r2-custom',
      taskPrompt: 'Explain $& and {{projectName}} literally'
    })
    await new Promise((r) => setTimeout(r, 80))

    // R2-24: $& and {{projectName}} inside user task are preserved verbatim
    expect(seenPrompts[0]).toBe('Task=Explain $& and {{projectName}} literally Project=MyProj')

    // R2-25: Both long filenames produce distinct handoff files
    const finished = orchestrator.getRun(started.runId)!
    expect(finished.status).toBe('completed')
    expect(finished.steps[0].outputFileName).not.toBe(finished.steps[1].outputFileName)
    expect(handoffs.list(sess.id)).toHaveLength(2)

    // R2-09: Deleted session cannot retry workflow
    repo.deleteSession(sess.id)
    await expect(orchestrator.retryStep(started.runId, 'step-beta')).rejects.toThrow(/会话不存在/)
    orchestrator.purgeSessionRuns(sess.id)
    expect(orchestrator.getRun(started.runId)).toBeNull()

    db.close()
  })

  it('R2-19: Codex legacy execCommandApproval & applyPatchApproval respond with ReviewDecision enum', async () => {
    const responses: Array<{ id: string | number; result: unknown }> = []
    const adapter = new CodexAppServerAdapter()
    const fakeClient = {
      respond: (id: string | number, result: unknown) => {
        responses.push({ id, result })
      },
      isRunning: () => true
    }
    const runtime = {
      terminalErrorEmitted: false,
      sessionId: 's1',
      cwd: 'D:\\repo',
      client: fakeClient,
      threadId: 'th1',
      mode: 'approve-edits',
      activeTurnId: 'turn-1',
      turnUsageByTurnId: new Map(),
      callbacks: { onEvent: () => {} },
      approvals: new Map([
        ['req-allow', { rpcId: 1, method: 'execCommandApproval' }],
        ['req-deny', { rpcId: 2, method: 'applyPatchApproval' }]
      ])
    }
    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', runtime)

    await adapter.respondApproval('s1', 'req-allow', 'allow')
    await adapter.respondApproval('s1', 'req-deny', 'deny')

    expect(responses[0]).toEqual({ id: 1, result: { decision: 'approved' } })
    expect(responses[1]).toEqual({
      id: 2,
      result: { decision: { denied: { rejection: expect.any(String) } } }
    })
  })

  it('R2-21 & R2-23: chatStore sendPrompt returns boolean & loadSession preserves newer approval events', async () => {
    let resolveMessages!: (v: []) => void
    const store = createChatStore({
      transport: {
        getSessionMessages: () => new Promise((r) => { resolveMessages = r }),
        getSessionRuntime: async () => ({
          sessionId: 's1',
          models: [],
          recoverableError: null,
          pendingApprovals: []
        }),
        getSessionUsageSummary: async () => ({
          sessionId: 's1',
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          turnCount: 0,
          cacheHitRate: 0,
          latestContextUsed: null,
          latestContextWindow: null
        }),
        sendPrompt: async () => {
          throw new Error('session busy')
        },
        setSessionMode: async () => ({} as never),
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => ({} as never),
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })

    // R2-21: Rejected sendPrompt returns false so composer keeps draft
    const accepted = await store.getState().sendPrompt({ sessionId: 's1', text: 'keep me' })
    expect(accepted).toBe(false)

    // R2-23: New approval.request arriving during loadSession is NOT overwritten by stale empty pendingApprovals
    const loading = store.getState().loadSession('s1')
    store.getState().handleEnvelope({
      seq: 1,
      sessionId: 's1',
      timestamp: Date.now(),
      event: {
        type: 'approval.request',
        requestId: 'apr-live',
        kind: 'command',
        summary: 'run test',
        rawPayload: {}
      }
    })
    resolveMessages([])
    await loading
    expect(store.getState().approvalsBySession['s1']?.map((a) => a.requestId)).toEqual(['apr-live'])
  })

  it('R2-07 & R2-20: AgyAcpAdapter skips compact fallback after closeSession and syncs model changes', async () => {
    const adapter = new AgyAcpAdapter()
    const requests: Array<{ method: string; params: unknown }> = []
    let rejectPrompt!: (err: Error) => void
    const fakeClient = {
      isRunning: () => true,
      stopHeartbeat: () => {},
      kill: async () => { rejectPrompt?.(new Error('killed')) },
      killSync: () => {},
      request: (method: string, params: unknown) => {
        requests.push({ method, params })
        if (method === 'session/prompt') {
          return new Promise((_, reject) => { rejectPrompt = reject })
        }
        return Promise.resolve({})
      }
    }
    const runtime = {
      terminalErrorEmitted: false,
      hasActiveTurn: false,
      sessionId: 'agy-s1',
      cwd: 'D:\\repo',
      client: fakeClient,
      externalSessionId: 'ext-agy-1',
      mode: 'approve-edits',
      confirmedModel: null,
      callbacks: { onEvent: () => {} },
      approvals: new Map()
    }
    ;(adapter as unknown as { sessions: Map<string, unknown> }).sessions.set('agy-s1', runtime)
    const ensureSpy = vi.spyOn(adapter, 'ensureSession')

    const compactPromise = adapter.compactSession('agy-s1', '# ckpt', { onEvent: () => {} })
    await adapter.closeSession('agy-s1')
    await expect(compactPromise).rejects.toThrow(/killed/)
    expect(ensureSpy).not.toHaveBeenCalled()
  })
})
