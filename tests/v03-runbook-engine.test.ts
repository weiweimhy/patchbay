import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import {
  clampRunbookPostCheckPreset,
  clampRunbookStepMode,
  MAX_CONCURRENT_RUNBOOKS,
  MAX_RUNBOOK_HISTORY,
  renderRunbookStepPrompt,
  sanitizeCustomRunbookId
} from '@core/orchestration/builtinRunbooks'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  buildWindowsOrphanSweepScript,
  parseTaskkillKilledPids,
  sweepWindowsOrphanDescendants
} from '@core/utils/processTree'
import { runBoundedCommand } from '@core/utils/runBoundedCommand'
import {
  allocateNextRunbookStepId,
  buildCloneRunbookDraft,
  buildEditRunbookDraft,
  countActiveRunbookRuns,
  createBlankRunbookDraft,
  formatRunbookCheckPresetLabel,
  formatRunbookStatusMeta,
  formatRunbookStrategyLabel
} from '@renderer/utils/runbookViewHelpers'
import { createPatchbayPaths } from '@core/paths'
import { buildSanitizedCheckEnv, RunbookService } from '@core/orchestration/RunbookService'
import { resolveTrustedExecutable } from '@core/utils/resolveExecutable'
import type { RemoteDeviceKind } from '@shared/gateway'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(dir: string, files: Record<string, string> = { 'README.md': '# demo\n' }): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: dir, stdio: 'ignore' })
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

function createScriptedAdapter(
  engine: 'agy' | 'codex',
  handler: (params: {
    sessionId: string
    text: string
    mode: string
  }) => Promise<{ reply: string; tokens?: number; waitUntilAborted?: boolean }>
): {
  adapter: IAgentAdapter
  isRunningInAdapter: (sessionId: string) => boolean
} {
  const abortResolvers = new Map<string, () => void>()
  const adapter: IAgentAdapter = {
    engine,
    supportsSteer: engine === 'codex',
    async ensureSession(params) {
      return params.externalSessionId ?? `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `turn-${params.sessionId}` })
      const outcome = await handler({
        sessionId: params.sessionId,
        text: params.text,
        mode: params.mode
      })
      if (outcome.waitUntilAborted) {
        await new Promise<void>((resolve) => {
          abortResolvers.set(params.sessionId, () => {
            callbacks.onEvent(params.sessionId, {
              type: 'turn.completed',
              turnId: `turn-${params.sessionId}`,
              stopReason: 'cancelled'
            })
            resolve()
          })
        })
        return
      }
      if (outcome.reply) {
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: outcome.reply })
      }
      const total = outcome.tokens ?? 500
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: `turn-${params.sessionId}`,
        stopReason: 'end_turn',
        usage: {
          engine,
          inputTokens: Math.floor(total * 0.7),
          outputTokens: total - Math.floor(total * 0.7),
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: total,
          contextUsed: total,
          contextWindow: 200_000
        }
      })
    },
    async respondApproval() {},
    async setMode() {},
    async abortTurn(sessionId) {
      const done = abortResolvers.get(sessionId)
      if (done) {
        abortResolvers.delete(sessionId)
        done()
      }
    },
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession() {},
    async disposeAll() {
      for (const [, done] of abortResolvers) done()
      abortResolvers.clear()
    }
  }
  return {
    adapter,
    isRunningInAdapter: (sid) => abortResolvers.has(sid)
  }
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.0 Phase 2: Local Structured Runbook Engine, Guardrails & Topology Integration', () => {
  it('enforces built-in immutability, strict Windows/traversal ID sanitization, and isolated template CRUD', () => {
    const dataRoot = makeTempDir('pb-v03-rb-crud-data-')
    const repoDir = makeTempDir('pb-v03-rb-crud-repo-')
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    cores.push(core)

    const builtins = core.listRunbooks()
    expect(builtins.filter((t) => t.builtin).map((t) => t.id)).toEqual([
      'builtin-worktree-audit',
      'builtin-dual-engine-review',
      'builtin-repo-health-patrol'
    ])

    // Path traversal, Windows reserved names (bare & dotted) & builtin prefix must be rejected
    for (const badId of [
      '../escape',
      'foo/bar',
      'CON',
      'con.v1',
      'nul',
      'nul.audit',
      'COM1',
      'COM1.test',
      'builtin-hack',
      'bad.'
    ]) {
      expect(() => sanitizeCustomRunbookId(badId), badId).toThrow()
    }
    expect(() => core.deleteRunbook('builtin-worktree-audit')).toThrow(/内置/)

    // Mode safety clamping: main-read-only clamps everything to read-only; turbo always banned
    expect(clampRunbookStepMode('auto', 'main-read-only')).toBe('read-only')
    expect(clampRunbookStepMode('turbo', 'create-isolated')).toBe('approve-edits')

    const saved = core.saveRunbook({
      id: 'custom-night-audit',
      name: '自定义夜间审计',
      description: '测试隔离持久化',
      worktreeStrategy: 'main-read-only',
      steps: [
        {
          id: 's1',
          title: '审计',
          engine: 'codex',
          mode: 'turbo', // must clamp to read-only under main-read-only!
          promptTemplate: 'Audit {{projectName}}: {{userGoal}}',
          postCheckPreset: 'typecheck'
        }
      ],
      guardrails: { maxDurationMs: 600_000, maxTotalTokens: 250_000 }
    })

    expect(saved.id).toBe('custom-night-audit')
    expect(saved.builtin).toBe(false)
    expect(saved.steps[0]!.mode).toBe('read-only')
    expect(saved.steps[0]!.postCheckPreset).toBe('none')
    expect(saved.guardrails.forbidRemoteGitWrite).toBe(true)
    expect(fs.existsSync(path.join(dataRoot, 'workflows', 'custom-night-audit.json'))).toBe(true)
    // Business repo must remain 100% untouched
    expect(fs.readdirSync(repoDir)).toEqual([])

    expect(core.listRunbooks().some((t) => t.id === 'custom-night-audit')).toBe(true)
    core.deleteRunbook('custom-night-audit')
    expect(core.listRunbooks().some((t) => t.id === 'custom-night-audit')).toBe(false)
  })

  it('executes multi-step Runbook with private handoff passing, guardrail injection, and live Orchestration Topology linkage', async () => {
    const dataRoot = makeTempDir('pb-v03-rb-exec-data-')
    const repoDir = makeTempDir('pb-v03-rb-exec-repo-')
    const seenPrompts: Array<{ engine: string; mode: string; text: string }> = []
    const checkCalls: Array<{ preset: string; cwd: string }> = []

    const codexMock = createScriptedAdapter('codex', async (p) => {
      seenPrompts.push({ engine: 'codex', mode: p.mode, text: p.text })
      return { reply: 'Codex audit found 2 boundary findings in gateway.', tokens: 1200 }
    })
    const agyMock = createScriptedAdapter('agy', async (p) => {
      seenPrompts.push({ engine: 'agy', mode: p.mode, text: p.text })
      return { reply: 'AGY synthesized final action plan.', tokens: 900 }
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { codex: codexMock.adapter, agy: agyMock.adapter },
      runbookCheckRunner: async ({ preset, cwd }) => {
        checkCalls.push({ preset, cwd })
        return { preset, ok: true, exitCode: 0, durationMs: 42, outputTail: 'OK' }
      }
    })
    cores.push(core)

    const proj = core.createProject({ name: 'RunbookDemo', rootPath: repoDir })

    // Non-Git project must refuse create-isolated cleanly
    await expect(
      core.startRunbookRun({
        templateId: 'builtin-worktree-audit',
        projectId: proj.id,
        worktreeStrategy: 'create-isolated'
      })
    ).rejects.toThrow(/不是 Git 仓库/)

    // Execute 2-step dual-engine review under main-read-only
    const started = await core.startRunbookRun({
      templateId: 'builtin-dual-engine-review',
      projectId: proj.id,
      userGoal: '验证权限边界与跨步交接'
    })
    expect(started.status).toBe('running')

    const finished = await core.runbooks.waitForRunCompletion(started.id)
    expect(finished).not.toBeNull()
    expect(finished!.status).toBe('completed')
    expect(finished!.totalTokensUsed).toBe(2100)
    expect(finished!.orchestrationRootId).toBeTruthy()
    expect(finished!.steps).toHaveLength(2)
    expect(finished!.steps[0]!.status).toBe('completed')
    expect(finished!.steps[0]!.handoffFileName).toMatch(/^runbook-step-01-/)
    expect(finished!.steps[1]!.status).toBe('completed')

    // Verify guardrails + handoff summary interpolation into step 2
    expect(seenPrompts).toHaveLength(2)
    expect(seenPrompts[0]!.mode).toBe('read-only')
    expect(seenPrompts[0]!.text).toContain('严禁执行 `git push`')
    expect(seenPrompts[0]!.text).toContain('验证权限边界与跨步交接')
    expect(seenPrompts[1]!.mode).toBe('read-only')
    expect(seenPrompts[1]!.text).toContain('Codex audit found 2 boundary findings in gateway.')
    expect(seenPrompts[1]!.text).toContain(finished!.steps[0]!.handoffFileName!)

    // Business repo must remain completely clean (handoffs live inside %APPDATA%\patchbay\sessions\)
    expect(fs.readdirSync(repoDir)).toEqual([])

    // Verify seamless integration with Feature 2 Orchestration Topology
    const tree = await core.getOrchestrationTree(finished!.orchestrationRootId!)
    expect(tree).not.toBeNull()
    expect(tree!.summary.totalNodes).toBe(2)
    expect(tree!.summary.runbookRunId).toBe(finished!.id)
    expect(tree!.nodes.every((n) => n.dispatchKind === 'runbook')).toBe(true)
    expect(tree!.summary.totalTokens).toBe(2100)

    const listedTrees = await core.listActiveOrchestrationTrees()
    expect(listedTrees.some((t) => t.runbookRunId === finished!.id)).toBe(true)
    expect(checkCalls).toEqual([])
  })

  it('provisions a real isolated Git worktree for create-isolated, binds all steps to it, and enforces duration budget & fatal-error halt', async () => {
    const dataRoot = makeTempDir('pb-v03-rb-git-data-')
    const repoDir = makeTempDir('pb-v03-rb-git-repo-')
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Patchbay Test'], { cwd: repoDir, stdio: 'ignore' })
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

    let fakeNow = 1_766_800_000_000
    const checkCwds: string[] = []
    let emitFatalErrorOnStep1 = false

    const codexAdapter: IAgentAdapter = {
      engine: 'codex',
      supportsSteer: true,
      async ensureSession(p) {
        return p.externalSessionId ?? `ext-codex-${p.sessionId}`
      },
      async sendPrompt(p, cb) {
        cb.onEvent(p.sessionId, { type: 'turn.started', turnId: `t-${p.sessionId}` })
        if (emitFatalErrorOnStep1) {
          cb.onEvent(p.sessionId, { type: 'error', message: 'Simulated fatal CLI error', fatal: true })
          return
        }
        cb.onEvent(p.sessionId, { type: 'text.delta', text: 'Isolated audit OK' })
        cb.onEvent(p.sessionId, {
          type: 'turn.completed',
          turnId: `t-${p.sessionId}`,
          stopReason: 'end_turn',
          usage: {
            engine: 'codex',
            inputTokens: 100,
            outputTokens: 50,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150
          }
        })
      },
      async respondApproval() {},
      async setMode() {},
      async abortTurn() {},
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {}
    }

    const agyMock = createScriptedAdapter('agy', async () => {
      return { reply: 'Hardening done in isolated worktree', tokens: 200 }
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      now: () => fakeNow,
      adapters: { codex: codexAdapter, agy: agyMock.adapter },
      runbookCheckRunner: async ({ preset, cwd }) => {
        checkCwds.push(cwd)
        return { preset, ok: true, exitCode: 0, durationMs: 10, outputTail: 'PASS' }
      }
    })
    cores.push(core)

    const proj = core.createProject({ name: 'GitRunbookRepo', rootPath: repoDir })
    expect(proj.vcsType).toBe('git')

    // 1. Real isolated Git worktree run
    const started = await core.startRunbookRun({
      templateId: 'builtin-worktree-audit',
      projectId: proj.id,
      userGoal: 'Verify isolated worktree binding'
    })
    expect(started.worktreePath).toBeTruthy()
    expect(started.worktreeBranch).toBeTruthy()
    expect(path.resolve(started.worktreePath!)).not.toBe(path.resolve(repoDir))
    expect(fs.existsSync(started.worktreePath!)).toBe(true)

    const finished = await core.runbooks.waitForRunCompletion(started.id)
    expect(finished!.status).toBe('completed')
    expect(finished!.steps[0]!.effectiveMode).toBe('read-only')
    expect(finished!.steps[1]!.effectiveMode).toBe('approve-edits')
    expect(checkCwds).toEqual([finished!.worktreePath!])

    // Both step sessions must be bound to the isolated worktree
    const s1 = core.repo.getSession(finished!.steps[0]!.sessionId!)!
    const s2 = core.repo.getSession(finished!.steps[1]!.sessionId!)!
    expect(path.resolve(s1.worktreePath!)).toBe(path.resolve(finished!.worktreePath!))
    expect(path.resolve(s2.worktreePath!)).toBe(path.resolve(finished!.worktreePath!))

    // Topology snapshot shows branch & worktree info across nodes
    const tree = await core.getOrchestrationTree(finished!.orchestrationRootId!)
    expect(tree!.nodes.every((n) => n.worktreeBranch === finished!.worktreeBranch)).toBe(true)

    // 2. existing-worktree rejects unregistered path
    await expect(
      core.startRunbookRun({
        templateId: 'builtin-worktree-audit',
        projectId: proj.id,
        worktreeStrategy: 'existing-worktree',
        worktreePath: path.join(repoDir, 'does-not-exist')
      })
    ).rejects.toThrow(/不存在或未注册/)

    // 3. Fatal adapter error event halts step 1 cleanly and skips step 2
    emitFatalErrorOnStep1 = true
    const errRun = await core.startRunbookRun({
      templateId: 'builtin-dual-engine-review',
      projectId: proj.id
    })
    const errDone = await core.runbooks.waitForRunCompletion(errRun.id)
    expect(errDone!.status).toBe('failed')
    expect(errDone!.steps[0]!.status).toBe('failed')
    expect(errDone!.steps[1]!.status).toBe('skipped')

    // 4. Duration budget circuit breaker with deterministic clock
    emitFatalErrorOnStep1 = false
    const durTpl = core.saveRunbook({
      id: 'duration-test',
      name: '时长熔断测试',
      worktreeStrategy: 'main-read-only',
      steps: [
        {
          id: 'step-1',
          title: 'Step 1',
          engine: 'codex',
          mode: 'read-only',
          promptTemplate: 'First'
        },
        {
          id: 'step-2',
          title: 'Step 2',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Second'
        }
      ],
      guardrails: { maxDurationMs: 60_000, maxTotalTokens: null }
    })
    const origSend = codexAdapter.sendPrompt
    codexAdapter.sendPrompt = async (p, cb) => {
      fakeNow += 120_000 // jump 2 minutes during Step 1
      return origSend.call(codexAdapter, p, cb)
    }
    const durRun = await core.startRunbookRun({
      templateId: durTpl.id,
      projectId: proj.id
    })
    const durDone = await core.runbooks.waitForRunCompletion(durRun.id)
    expect(durDone!.status).toBe('budget-exceeded')
    expect(durDone!.steps[0]!.status).toBe('failed')
    expect(durDone!.steps[1]!.status).toBe('skipped')

    // Clean up linked worktree directory before temp root cleanup
    if (finished!.worktreePath) {
      tempDirs.push(finished!.worktreePath)
    }
  })

  it('trips deterministic gate-failed and budget-exceeded circuit breakers, supports live cancellation, and recovers crashed runs on restart', async () => {
    const dataRoot = makeTempDir('pb-v03-rb-guard-data-')
    const repoDir = makeTempDir('pb-v03-rb-guard-repo-')
    initTempGitRepo(repoDir)
    let checkShouldFail = true
    let step1Tokens = 500
    let hangOnCodex = false

    const codexMock = createScriptedAdapter('codex', async () => {
      if (hangOnCodex) {
        return { reply: '', waitUntilAborted: true }
      }
      return { reply: 'Step 1 done', tokens: step1Tokens }
    })
    const agyMock = createScriptedAdapter('agy', async () => ({
      reply: 'Step 2 should not run when halted',
      tokens: 300
    }))

    const core = new PatchbayCore({
      dataRoot,
      adapters: { codex: codexMock.adapter, agy: agyMock.adapter },
      runbookCheckRunner: async ({ preset }) => ({
        preset,
        ok: !checkShouldFail,
        exitCode: checkShouldFail ? 1 : 0,
        durationMs: 15,
        outputTail: checkShouldFail ? 'TS2322 type error' : 'PASS'
      })
    })
    cores.push(core)

    const proj = core.createProject({ name: 'GuardProj', rootPath: repoDir })
    const linkedWt = await core.createWorktree(proj.id, { slug: 'guard-wt' })
    tempDirs.push(linkedWt.path)
    const tpl = core.saveRunbook({
      id: 'gated-two-step',
      name: '带门禁双步流程',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 'step-a',
          title: 'Step A',
          engine: 'codex',
          mode: 'read-only',
          promptTemplate: 'Run A',
          postCheckPreset: 'typecheck',
          stopOnCheckFailure: true
        },
        {
          id: 'step-b',
          title: 'Step B',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Run B',
          postCheckPreset: 'none'
        }
      ],
      guardrails: { maxDurationMs: 600_000, maxTotalTokens: 10_000 }
    })

    // 1. Deterministic gate failure trips gate-failed and skips step 2
    const run1 = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    const done1 = await core.runbooks.waitForRunCompletion(run1.id)
    expect(done1!.status).toBe('gate-failed')
    expect(done1!.steps[0]!.status).toBe('failed')
    expect(done1!.steps[0]!.checkResult?.ok).toBe(false)
    expect(done1!.steps[1]!.status).toBe('skipped')

    // 2. Token budget circuit breaker trips budget-exceeded immediately after Step 1 settles usage
    checkShouldFail = false
    step1Tokens = 12_000
    const run2 = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path,
      maxTotalTokens: 5_000
    })
    const done2 = await core.runbooks.waitForRunCompletion(run2.id)
    expect(done2!.status).toBe('budget-exceeded')
    expect(done2!.steps[0]!.status).toBe('failed')
    expect(done2!.steps[0]!.checkResult).toBeNull()
    expect(done2!.steps[1]!.status).toBe('skipped')

    // 3. Live cancellation aborts active step turn and cancels remaining steps
    hangOnCodex = true
    const run3 = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    await vi.waitFor(() => {
      const snap = core.getRunbookRun(run3.id)
      const sid = snap?.steps[0]?.sessionId
      expect(sid && codexMock.isRunningInAdapter(sid)).toBe(true)
    })
    const cancelled = await core.cancelRunbookRun(run3.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.steps[0]!.status).toBe('cancelled')
    expect(cancelled.steps[1]!.status).toBe('cancelled')

    await core.dispose()
    cores.pop()

    // 4. Cold-start crash recovery: simulate stale 'running' record on disk
    const runsFile = path.join(dataRoot, 'runbook-runs.json')
    const persisted = JSON.parse(fs.readFileSync(runsFile, 'utf8')) as Array<Record<string, unknown>>
    persisted.unshift({
      ...done1,
      id: 'rbrun-crashed-1',
      status: 'running',
      completedAt: null,
      stopReason: null,
      steps: [
        { ...done1!.steps[0], status: 'running', completedAt: null, error: null },
        { ...done1!.steps[1], status: 'pending' }
      ]
    })
    fs.writeFileSync(runsFile, JSON.stringify(persisted, null, 2), 'utf8')

    const core2 = new PatchbayCore({ dataRoot })
    cores.push(core2)
    const recovered = core2.getRunbookRun('rbrun-crashed-1')
    expect(recovered?.status).toBe('interrupted')
    expect(recovered?.steps[0]?.status).toBe('failed')
    expect(recovered?.steps[1]?.status).toBe('skipped')
  })

  it('enforces RemotePolicyGuard L0/L1/L3 boundaries and validates renderer helpers & hygiene guardrails', () => {
    const core = new PatchbayCore({ dataRoot: makeTempDir('pb-v03-rb-pol-'), inMemoryDb: true })
    cores.push(core)

    for (const kind of ['mobile-pwa', 'mobile-android', 'remote-desktop'] as RemoteDeviceKind[]) {
      expect(
        core.remotePolicy.evaluateRpc('listRunbooks', [], { ...DEFAULT_REMOTE_GATEWAY }, kind)
      ).toMatchObject({ allowed: true, level: 'L0' })
      expect(
        core.remotePolicy.evaluateRpc('listRunbookRuns', ['p1'], { ...DEFAULT_REMOTE_GATEWAY }, kind)
      ).toMatchObject({ allowed: true, level: 'L0' })
      expect(
        core.remotePolicy.evaluateRpc('getRunbookRun', ['rbrun-1'], { ...DEFAULT_REMOTE_GATEWAY }, kind)
      ).toMatchObject({ allowed: true, level: 'L0' })
      expect(
        core.remotePolicy.evaluateRpc('cancelRunbookRun', ['rbrun-1'], { ...DEFAULT_REMOTE_GATEWAY }, kind)
      ).toMatchObject({ allowed: true, level: 'L1' })

      // Host-only L3 write/launch methods must be strictly denied remotely
      for (const forbidden of ['saveRunbook', 'deleteRunbook', 'startRunbookRun']) {
        expect(
          core.remotePolicy.evaluateRpc(forbidden, [{}], { ...DEFAULT_REMOTE_GATEWAY }, kind),
          `${forbidden} (${kind})`
        ).toMatchObject({ allowed: false, level: 'L3' })
      }
    }

    // Prompt rendering and UI helpers
    const rendered = renderRunbookStepPrompt({
      template: 'Project {{projectName}} on {{branch}} -> {{userGoal}}',
      projectName: 'Patchbay',
      branch: 'feat/v03',
      userGoal: 'Audit',
      previousSummary: null,
      handoffPath: null,
      effectiveMode: 'read-only',
      worktreeStrategy: 'main-read-only'
    })
    expect(rendered).toContain('Patchbay')
    expect(rendered).toContain('feat/v03')
    expect(rendered).toContain('严禁修改任何工作区文件')

    expect(formatRunbookStrategyLabel('create-isolated')).toBe('新建隔离 Worktree')
    expect(formatRunbookCheckPresetLabel('typecheck')).toBe('Typecheck')
    expect(formatRunbookStatusMeta('budget-exceeded')).toEqual({ label: '预算熔断', tone: 'warn' })
    expect(createBlankRunbookDraft().steps).toHaveLength(1)
    expect(buildCloneRunbookDraft(core.listRunbooks()[0]!).name).toContain('副本')
    expect(buildEditRunbookDraft(core.listRunbooks()[0]!).id).toBe(core.listRunbooks()[0]!.id)
    expect(allocateNextRunbookStepId([{ id: 'step-2' }])).toBe('step-3')
    expect(allocateNextRunbookStepId([{ id: 'step-1' }, { id: 'step-3' }])).toBe('step-4')
    expect(countActiveRunbookRuns([])).toBe(0)

    // Hygiene check on modal & core orchestration files
    const filesToAudit = [
      'src/core/orchestration/OrchestrationTopologyService.ts',
      'src/core/orchestration/builtinRunbooks.ts',
      'src/core/orchestration/RunbookService.ts',
      'src/renderer/components/orchestration/RunbookCenterModal.tsx'
    ]
    for (const rel of filesToAudit) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
      expect(content, rel).not.toMatch(/:\s*any\b|\bas\s+any\b/)
      expect(content, rel).not.toContain('dangerouslySetInnerHTML')
      expect(content, rel).not.toMatch(/\bconsole\.log\s*\(/)
      expect(content, rel).not.toContain('--text-muted')
      if (rel.startsWith('src/core/')) {
        expect(content, rel).not.toMatch(/from\s+['"]electron['"]|require\(['"]electron['"]\)/)
      }
      if (rel.startsWith('src/renderer/')) {
        expect(content, rel).not.toMatch(/\buse[A-Z][A-Za-z0-9]*Store\(\s*\)/)
      }
    }
  })

  it('halts active Runbook when aborted externally via abortOrchestrationSubtree or abortTurn, cleans up unhandled step throws & deleted sessions, and sanitizes dotted step IDs', async () => {
    const dataRoot = makeTempDir('pb-v03-rb-extstop-data-')
    const repoDir = makeTempDir('pb-v03-rb-extstop-repo-')
    initTempGitRepo(repoDir)
    let agyStep2Calls = 0
    let deleteSessionDuringStep1 = false
    let throwInCheckRunner = false
    let hangCheckSignal: AbortSignal | null = null
    let hangCheckWasAborted = false
    let checkStartedResolve: (() => void) | null = null
    let coreRef: PatchbayCore | null = null

    let hangCodex = true
    const codexMock = createScriptedAdapter('codex', async (p) => {
      if (deleteSessionDuringStep1 && coreRef) {
        coreRef.repo.deleteSession(p.sessionId)
        return { reply: 'done before delete', tokens: 100 }
      }
      if (hangCodex) {
        return { reply: '', waitUntilAborted: true }
      }
      return { reply: 'Step 1 completed', tokens: 200 }
    })
    const agyMock = createScriptedAdapter('agy', async () => {
      agyStep2Calls += 1
      return { reply: 'Step 2 should never run after external abort', tokens: 200 }
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { codex: codexMock.adapter, agy: agyMock.adapter },
      runbookCheckRunner: async ({ preset, signal }) => {
        if (throwInCheckRunner) {
          throw new Error('Unexpected check runner crash')
        }
        if (checkStartedResolve) {
          hangCheckSignal = signal
          checkStartedResolve()
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              hangCheckWasAborted = true
              return resolve()
            }
            signal.addEventListener(
              'abort',
              () => {
                hangCheckWasAborted = true
                resolve()
              },
              { once: true }
            )
          })
          return { preset, ok: false, exitCode: 1, durationMs: 5, outputTail: 'aborted' }
        }
        return { preset, ok: true, exitCode: 0, durationMs: 5, outputTail: 'ok' }
      }
    })
    coreRef = core
    cores.push(core)

    const proj = core.createProject({ name: 'ExtStopProj', rootPath: repoDir })
    const linkedWt = await core.createWorktree(proj.id, { slug: 'extstop-wt' })
    tempDirs.push(linkedWt.path)
    const tpl = core.saveRunbook({
      id: 'ext-stop-two-step',
      name: '外部止损验证',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 'v1..2', // must be sanitized to v1-2 so HandoffStore.write never rejects '..'
          title: 'Step 1',
          engine: 'codex',
          mode: 'read-only',
          promptTemplate: 'Run step 1',
          postCheckPreset: 'typecheck'
        },
        {
          id: 'step-2',
          title: 'Step 2',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Run step 2'
        }
      ],
      guardrails: { maxDurationMs: 600_000, maxTotalTokens: null }
    })
    expect(tpl.steps[0]!.id).toBe('v1-2')

    // 1. External abort via abortOrchestrationSubtree while Step 1 is running
    const runSubtree = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    await vi.waitFor(() => {
      const sid = core.getRunbookRun(runSubtree.id)?.steps[0]?.sessionId
      expect(sid && codexMock.isRunningInAdapter(sid)).toBe(true)
    })
    const rootId = core.getRunbookRun(runSubtree.id)!.orchestrationRootId!
    await core.abortOrchestrationSubtree(rootId)
    const afterSubtreeAbort = await core.runbooks.waitForRunCompletion(runSubtree.id)
    expect(afterSubtreeAbort?.status).toBe('cancelled')
    expect(afterSubtreeAbort?.steps[0]?.status).toBe('cancelled')
    expect(afterSubtreeAbort?.steps[1]?.status).toBe('cancelled')
    expect(agyStep2Calls).toBe(0)

    // 2. External abort via ChatPane abortTurn while Step 1 is running
    const runTurnAbort = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    await vi.waitFor(() => {
      const sid = core.getRunbookRun(runTurnAbort.id)?.steps[0]?.sessionId
      expect(sid && codexMock.isRunningInAdapter(sid)).toBe(true)
    })
    const step1Sid = core.getRunbookRun(runTurnAbort.id)!.steps[0]!.sessionId!
    await core.abortTurn(step1Sid)
    const afterTurnAbort = await core.runbooks.waitForRunCompletion(runTurnAbort.id)
    expect(afterTurnAbort?.status).toBe('cancelled')
    expect(afterTurnAbort?.steps[0]?.status).toBe('cancelled')
    expect(afterTurnAbort?.steps[1]?.status).toBe('cancelled')
    expect(agyStep2Calls).toBe(0)

    // 3. External abortOrchestrationSubtree while Step 1 is inside post-check
    hangCodex = false
    const checkStarted = new Promise<void>((resolve) => {
      checkStartedResolve = resolve
    })
    const runCheckAbort = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    await checkStarted
    await core.abortOrchestrationSubtree(core.getRunbookRun(runCheckAbort.id)!.orchestrationRootId!)
    const afterCheckAbort = await core.runbooks.waitForRunCompletion(runCheckAbort.id)
    expect(hangCheckSignal).not.toBeNull()
    expect(hangCheckWasAborted).toBe(true)
    expect(afterCheckAbort?.status).toBe('cancelled')
    expect(afterCheckAbort?.steps[0]?.status).toBe('cancelled')
    expect(afterCheckAbort?.steps[1]?.status).toBe('cancelled')
    expect(agyStep2Calls).toBe(0)
    checkStartedResolve = null

    // 4. Unhandled exception inside checkRunner marks Step 1 failed (NOT stuck 'running') and skips Step 2
    throwInCheckRunner = true
    const runCrash = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    const afterCrash = await core.runbooks.waitForRunCompletion(runCrash.id)
    expect(afterCrash?.status).toBe('failed')
    expect(afterCrash?.steps[0]?.status).toBe('failed')
    expect(afterCrash?.steps[0]?.error).toContain('Unexpected check runner crash')
    expect(afterCrash?.steps[0]?.completedAt).toBeTruthy()
    expect(afterCrash?.steps[1]?.status).toBe('skipped')
    throwInCheckRunner = false

    // 5. Session deleted mid-step halts Runbook cleanly instead of writing orphan handoff
    deleteSessionDuringStep1 = true
    const runDel = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    const afterDel = await core.runbooks.waitForRunCompletion(runDel.id)
    expect(afterDel?.status).toBe('failed')
    expect(afterDel?.steps[0]?.status).toBe('failed')
    expect(afterDel?.steps[0]?.error).toContain('已被删除')
    expect(afterDel?.steps[1]?.status).toBe('skipped')
    deleteSessionDuringStep1 = false

    // 6. Sanitized step ID writes valid handoff and completes both steps
    const runOk = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    const afterOk = await core.runbooks.waitForRunCompletion(runOk.id)
    expect(afterOk?.status).toBe('completed')
    expect(afterOk?.steps[0]?.handoffFileName).toBe('runbook-step-01-v1-2.md')
    expect(agyStep2Calls).toBe(1)
  })

  it('aborts a hanging Runbook step mid-flight via live maxDurationMs deadline watchdog with status budget-exceeded', async () => {
    vi.useFakeTimers()
    try {
      const dataRoot = makeTempDir('pb-v03-rb-watchdog-data-')
      const repoDir = makeTempDir('pb-v03-rb-watchdog-repo-')
      const paths = createPatchbayPaths(dataRoot)
      paths.ensureBaseDirs()

      let abortedByWatchdog = false
      let releaseTurn: (() => void) | null = null
      const sessions = new Map<string, { id: string; projectId: string; status: 'idle' | 'running' | 'error' }>()
      const service = new RunbookService({
        paths,
        repo: {
          getProject: (id) =>
            id === 'p1'
              ? {
                  id: 'p1',
                  groupId: null,
                  name: 'WatchdogProj',
                  rootPath: repoDir,
                  vcsType: 'none',
                  sortOrder: 0,
                  defaultEngine: 'codex',
                  defaultModel: null,
                  defaultMode: null,
                  createdAt: 1
                }
              : null,
          getSession: (id) => {
            const s = sessions.get(id)
            if (!s) return null
            return {
              id: s.id,
              projectId: s.projectId,
              groupId: null,
              title: 'Step',
              engine: 'codex',
              externalSessionId: null,
              model: null,
              mode: 'read-only',
              status: s.status,
              unread: false,
              pinned: false,
              neverExpire: false,
              sortOrder: 0,
              tags: [],
              parentSessionId: null,
              handoffPath: null,
              lastActiveAt: 1,
              archivedAt: null,
              createdAt: 1
            }
          },
          getSessionUsageSummary: () => ({
            sessionId: 's1',
            turnCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            cacheHitRate: 0,
            latestContextUsed: null,
            latestContextWindow: null
          })
        },
        createSession: (inp) => {
          const id = `sess-${sessions.size + 1}`
          sessions.set(id, { id, projectId: inp.projectId, status: 'running' })
          return {
            id,
            projectId: inp.projectId,
            groupId: null,
            title: inp.title ?? 'Step',
            engine: inp.engine ?? 'codex',
            externalSessionId: null,
            model: null,
            mode: inp.mode ?? 'read-only',
            status: 'running',
            unread: false,
            pinned: false,
            neverExpire: false,
            sortOrder: 0,
            tags: [],
            parentSessionId: null,
            handoffPath: null,
            lastActiveAt: 1,
            archivedAt: null,
            createdAt: 1
          }
        },
        sendPrompt: () =>
          new Promise<void>((resolve) => {
            releaseTurn = resolve
          }),
        readSessionMessages: () => [],
        handoffs: {
          write: (sid, fileName) => ({
            sessionId: sid,
            fileName,
            filePath: path.join(dataRoot, fileName),
            size: 1,
            updatedAt: 1
          })
        },
        recordOrchestrationDispatch: () => {},
        listWorktrees: async () => [],
        createWorktree: async () => {
          throw new Error('unused')
        },
        abortOrchestrationSubtree: async (rootId) => {
          abortedByWatchdog = true
          service.notifyExternalSubtreeAbort([rootId])
          releaseTurn?.()
        },
        abortTurn: async () => {
          abortedByWatchdog = true
          releaseTurn?.()
        }
      })

      const started = await service.startRunbookRun({
        templateId: 'builtin-dual-engine-review',
        projectId: 'p1',
        maxDurationMs: 30_000
      })

      // Flush microtasks so Step 1 enters hanging sendPrompt
      await vi.advanceTimersByTimeAsync(100)
      expect(abortedByWatchdog).toBe(false)

      // Advance past 30s budget -> deadline watchdog fires mid-step
      await vi.advanceTimersByTimeAsync(31_000)
      const finalRec = await service.waitForRunCompletion(started.id)
      expect(abortedByWatchdog).toBe(true)
      expect(finalRec?.status).toBe('budget-exceeded')
      expect(finalRec?.steps[0]?.status).toBe('failed')
      expect(finalRec?.steps[1]?.status).toBe('skipped')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('executes real defaultRunCheckCommand via npm on Windows paths with spaces and Chinese characters, including mid-check cancellation', async () => {
    const dataRoot = makeTempDir('pb-v03-rb-realcheck-data-')
    const repoDir = makeTempDir('pb-v03-rb-中文 目录-')
    initTempGitRepo(repoDir, {
      'package.json': JSON.stringify(
        {
          name: 'realcheck-demo',
          private: true,
          scripts: {
            typecheck: 'node -e "console.log(\'REAL_TYPECHECK_PASS\')"',
            lint: 'node -e "console.error(\'REAL_LINT_FAIL\'); process.exit(2)"',
            'test:run': 'node -e "setTimeout(() => console.log(\'LATE\'), 30000)"'
          }
        },
        null,
        2
      )
    })

    const agyMock = createScriptedAdapter('agy', async () => ({
      reply: 'Step finished before real npm check',
      tokens: 100
    }))

    // Intentionally omit runbookCheckRunner so the real defaultRunCheckCommand -> npm path runs!
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyMock.adapter }
    })
    cores.push(core)

    const proj = core.createProject({ name: 'RealCheckProj', rootPath: repoDir })
    const wtRoot = makeTempDir('pb-v03-rb-wt 中文 目录-')
    core.updateSettings({ worktreeRootDir: wtRoot })
    const linkedWt = await core.createWorktree(proj.id, { slug: 'realcheck-wt' })
    tempDirs.push(linkedWt.path)

    // 1. Passing real npm run typecheck on isolated Worktree path with spaces + Chinese chars
    const passTpl = core.saveRunbook({
      id: 'real-check-pass',
      name: '真实 npm typecheck 通过',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 's1',
          title: 'Pass Check',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Check',
          postCheckPreset: 'typecheck',
          stopOnCheckFailure: true
        }
      ]
    })
    const passStart = await core.startRunbookRun({
      templateId: passTpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    const passDone = await core.runbooks.waitForRunCompletion(passStart.id)
    expect(passDone?.status).toBe('completed')
    expect(passDone?.steps[0]?.checkResult?.ok).toBe(true)
    expect(passDone?.steps[0]?.checkResult?.exitCode).toBe(0)
    expect(passDone?.steps[0]?.checkResult?.outputTail).toContain('REAL_TYPECHECK_PASS')

    // 2. Failing real npm run lint trips gate-failed with exitCode 2
    const failTpl = core.saveRunbook({
      id: 'real-check-fail',
      name: '真实 npm lint 门禁失败',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 's1',
          title: 'Fail Check',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Check',
          postCheckPreset: 'lint',
          stopOnCheckFailure: true
        },
        {
          id: 's2',
          title: 'Skipped Step',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Never runs'
        }
      ]
    })
    const failStart = await core.startRunbookRun({
      templateId: failTpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    const failDone = await core.runbooks.waitForRunCompletion(failStart.id)
    expect(failDone?.status).toBe('gate-failed')
    expect(failDone?.steps[0]?.checkResult?.ok).toBe(false)
    expect(failDone?.steps[0]?.checkResult?.exitCode).toBe(2)
    expect(failDone?.steps[0]?.checkResult?.outputTail).toContain('REAL_LINT_FAIL')
    expect(failDone?.steps[1]?.status).toBe('skipped')

    // 3. Mid-check cancellation kills long-running npm test:run child tree cleanly
    const slowTpl = core.saveRunbook({
      id: 'real-check-cancel',
      name: '真实 npm test:run 中途取消',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 's1',
          title: 'Slow Check',
          engine: 'agy',
          mode: 'read-only',
          promptTemplate: 'Check',
          postCheckPreset: 'test-run',
          stopOnCheckFailure: true
        }
      ]
    })
    const slowStart = await core.startRunbookRun({
      templateId: slowTpl.id,
      projectId: proj.id,
      worktreePath: linkedWt.path
    })
    await vi.waitFor(() => {
      const snap = core.getRunbookRun(slowStart.id)
      expect(snap?.steps[0]?.summaryPreview).toContain('Step finished before real npm check')
    })
    const cancelRes = await core.cancelRunbookRun(slowStart.id)
    expect(cancelRes.status).toBe('cancelled')
    expect(cancelRes.steps[0]?.status).toBe('cancelled')

    // 4. Verify Windows indirect npm.cmd shim resolution still blocks traversal & arbitrary .cmd scripts
    if (process.platform === 'win32') {
      const shimDir = makeTempDir('pb-v03-npm-shim-')
      fs.mkdirSync(path.join(shimDir, 'node_modules', 'npm', 'bin'), { recursive: true })
      fs.writeFileSync(path.join(shimDir, 'node.exe'), '', 'utf8')
      const cliJs = path.join(shimDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      fs.writeFileSync(cliJs, '// mock npm cli\n', 'utf8')
      const npmCmd = path.join(shimDir, 'npm.cmd')
      fs.writeFileSync(
        npmCmd,
        [
          '@ECHO OFF',
          'SET "NODE_EXE=%~dp0\\node.exe"',
          'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
          '"%NODE_EXE%" "%NPM_CLI_JS%" %*'
        ].join('\r\n'),
        'utf8'
      )
      expect(resolveTrustedExecutable(npmCmd)).toEqual({
        command: path.join(shimDir, 'node.exe'),
        argsPrefix: [cliJs],
        resolvedPath: npmCmd
      })

      // Traversal out of shim dir must still be rejected
      const badTraverse = path.join(shimDir, 'bad-traverse.cmd')
      fs.writeFileSync(
        badTraverse,
        'SET "NPM_CLI_JS=%~dp0\\..\\evil.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n',
        'utf8'
      )
      expect(() => resolveTrustedExecutable(badTraverse)).toThrow(/不在启动器目录内/)

      // Arbitrary batch file must still be rejected
      const arbitraryCmd = path.join(shimDir, 'arbitrary.cmd')
      fs.writeFileSync(arbitraryCmd, '@ECHO OFF\r\ncalc.exe\r\n', 'utf8')
      expect(() => resolveTrustedExecutable(arbitraryCmd)).toThrow(/批处理/)
    }

    // 5. Reject startRunbookRun cleanly while project is deleting or target worktree is removing
    const guardPaths = createPatchbayPaths(makeTempDir('pb-v03-rb-lock-'))
    guardPaths.ensureBaseDirs()
    const lockedSvc = new RunbookService({
      paths: guardPaths,
      repo: {
        getProject: () => ({
          id: 'p-lock',
          groupId: null,
          name: 'LockedGit',
          rootPath: repoDir,
          vcsType: 'git',
          sortOrder: 0,
          defaultEngine: 'codex',
          defaultModel: null,
          defaultMode: null,
          createdAt: 1
        }),
        getSession: () => null,
        getSessionUsageSummary: () => ({
          sessionId: 'x',
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          latestContextUsed: null,
          latestContextWindow: null
        })
      },
      createSession: () => {
        throw new Error('should not be called')
      },
      sendPrompt: async () => {},
      readSessionMessages: () => [],
      handoffs: {
        write: () => {
          throw new Error('unused')
        }
      },
      recordOrchestrationDispatch: () => {},
      listWorktrees: async () => [],
      createWorktree: async () => {
        throw new Error('unused')
      },
      abortOrchestrationSubtree: async () => {},
      abortTurn: async () => {},
      isDeletingProject: (pid) => pid === 'p-lock',
      isWorktreeRemoving: () => true
    })
    await expect(
      lockedSvc.startRunbookRun({
        templateId: 'builtin-dual-engine-review',
        projectId: 'p-lock'
      })
    ).rejects.toThrow(/正在删除中/)
    lockedSvc.dispose()
  }, 30_000)

  it('aborts active step and its dispatched children when orchestrationRootId was deleted (both manual cancel and deadline watchdog)', async () => {
    // 1. Real PatchbayCore integration: Step 1 completes -> user deletes Step 1 -> Step 2 + its MCP child hang -> cancelRunbookRun aborts BOTH!
    const dataRoot = makeTempDir('pb-v03-rb-delroot-data-')
    const repoDir = makeTempDir('pb-v03-rb-delroot-repo-')
    let coreRef: PatchbayCore | null = null
    let dispatchedChildId: string | null = null
    let dispatchedChildTurnPromise: Promise<void> | null = null

    const codexMock = createScriptedAdapter('codex', async () => ({
      reply: 'Step 1 done before deletion',
      tokens: 100
    }))
    const agyMock = createScriptedAdapter('agy', async (p) => {
      if (coreRef && !dispatchedChildId) {
        const currentSess = coreRef.repo.getSession(p.sessionId)!
        const sub = coreRef.createSession({
          projectId: currentSess.projectId,
          title: 'Step 2 MCP Child',
          engine: 'agy',
          mode: 'read-only'
        })
        dispatchedChildId = sub.id
        coreRef.orchestration.recordDispatch(sub.id, {
          dispatchedBySessionId: p.sessionId,
          dispatchKind: 'mcp-create'
        })
        dispatchedChildTurnPromise = coreRef.sendPrompt({
          sessionId: sub.id,
          text: 'Hang inside sub-session'
        })
      }
      return { reply: '', waitUntilAborted: true }
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { codex: codexMock.adapter, agy: agyMock.adapter }
    })
    coreRef = core
    cores.push(core)

    const proj = core.createProject({ name: 'DeletedRootProj', rootPath: repoDir })
    const started = await core.startRunbookRun({
      templateId: 'builtin-dual-engine-review',
      projectId: proj.id
    })

    let step1Id = ''
    let step2Id = ''
    await vi.waitFor(() => {
      const snap = core.getRunbookRun(started.id)
      const s1 = snap?.steps[0]?.sessionId
      const s2 = snap?.steps[1]?.sessionId
      expect(s1 && s2 && dispatchedChildId).toBeTruthy()
      expect(agyMock.isRunningInAdapter(s2!)).toBe(true)
      expect(agyMock.isRunningInAdapter(dispatchedChildId!)).toBe(true)
      step1Id = s1!
      step2Id = s2!
    })

    // User deletes Step 1 (orchestrationRootId) while Step 2 & its child are actively running
    core.repo.deleteSession(step1Id)
    await expect(core.abortOrchestrationSubtree(step1Id)).rejects.toThrow(/Session not found/)

    const cancelled = await core.cancelRunbookRun(started.id)
    await dispatchedChildTurnPromise
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.steps[1]?.status).toBe('cancelled')
    expect(agyMock.isRunningInAdapter(step2Id)).toBe(false)
    expect(agyMock.isRunningInAdapter(dispatchedChildId!)).toBe(false)

    // 2. Deadline watchdog fallback when BOTH rootId subtree abort AND step2 subtree abort fail -> falls back to abortTurn(step2)
    vi.useFakeTimers()
    try {
      const wdData = makeTempDir('pb-v03-rb-delroot-wd-data-')
      const wdRepo = makeTempDir('pb-v03-rb-delroot-wd-repo-')
      const paths = createPatchbayPaths(wdData)
      paths.ensureBaseDirs()

      const sessions = new Map<string, { id: string; projectId: string; status: 'idle' | 'running' }>()
      const abortedSubtreeCalls: string[] = []
      const abortedTurnCalls: string[] = []
      let releaseStep2: (() => void) | null = null

      const svc = new RunbookService({
        paths,
        repo: {
          getProject: (id) =>
            id === 'p-wd'
              ? {
                  id: 'p-wd',
                  groupId: null,
                  name: 'WdProj',
                  rootPath: wdRepo,
                  vcsType: 'none',
                  sortOrder: 0,
                  defaultEngine: 'codex',
                  defaultModel: null,
                  defaultMode: null,
                  createdAt: 1
                }
              : null,
          getSession: (id) => {
            const s = sessions.get(id)
            if (!s) return null
            return {
              id: s.id,
              projectId: s.projectId,
              groupId: null,
              title: 'Step',
              engine: 'codex',
              externalSessionId: null,
              model: null,
              mode: 'read-only',
              status: s.status,
              unread: false,
              pinned: false,
              neverExpire: false,
              sortOrder: 0,
              tags: [],
              parentSessionId: null,
              handoffPath: null,
              lastActiveAt: 1,
              archivedAt: null,
              createdAt: 1
            }
          },
          getSessionUsageSummary: () => ({
            sessionId: 'x',
            turnCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            cacheHitRate: 0,
            latestContextUsed: null,
            latestContextWindow: null
          })
        },
        createSession: (inp) => {
          const id = `wd-sess-${sessions.size + 1}`
          sessions.set(id, { id, projectId: inp.projectId, status: 'running' })
          return {
            id,
            projectId: inp.projectId,
            groupId: null,
            title: inp.title ?? 'Step',
            engine: inp.engine ?? 'codex',
            externalSessionId: null,
            model: null,
            mode: inp.mode ?? 'read-only',
            status: 'running',
            unread: false,
            pinned: false,
            neverExpire: false,
            sortOrder: 0,
            tags: [],
            parentSessionId: null,
            handoffPath: null,
            lastActiveAt: 1,
            archivedAt: null,
            createdAt: 1
          }
        },
        sendPrompt: async ({ sessionId }) => {
          if (sessionId === 'wd-sess-1') {
            sessions.get(sessionId)!.status = 'idle'
            return
          }
          // Step 1 deleted right as Step 2 starts hanging
          sessions.delete('wd-sess-1')
          await new Promise<void>((resolve) => {
            releaseStep2 = resolve
          })
        },
        readSessionMessages: () => [],
        handoffs: {
          write: (sid, fileName) => ({
            sessionId: sid,
            fileName,
            filePath: path.join(wdData, fileName),
            size: 1,
            updatedAt: 1
          })
        },
        recordOrchestrationDispatch: () => {},
        listWorktrees: async () => [],
        createWorktree: async () => {
          throw new Error('unused')
        },
        abortOrchestrationSubtree: async (targetId) => {
          abortedSubtreeCalls.push(targetId)
          // Simulate root deleted (Session not found) AND step 2 subtree lookup failing
          throw new Error(`Session not found: ${targetId}`)
        },
        abortTurn: async (sid) => {
          abortedTurnCalls.push(sid)
          releaseStep2?.()
        }
      })

      const run = await svc.startRunbookRun({
        templateId: 'builtin-dual-engine-review',
        projectId: 'p-wd',
        maxDurationMs: 30_000
      })

      await vi.advanceTimersByTimeAsync(100)
      expect(releaseStep2).not.toBeNull()

      await vi.advanceTimersByTimeAsync(31_000)
      const done = await svc.waitForRunCompletion(run.id)
      expect(abortedSubtreeCalls).toContain('wd-sess-1')
      expect(abortedSubtreeCalls).toContain('wd-sess-2')
      expect(abortedTurnCalls).toEqual(['wd-sess-2'])
      expect(done?.status).toBe('budget-exceeded')
      expect(done?.steps[1]?.status).toBe('failed')
      svc.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never evicts a newly started active run under full 200-entry history with backward clock skew, and parses Windows taskkill trees safely', async () => {
    const dataRoot = makeTempDir('pb-v03-rb-evict-data-')
    const repoDir = makeTempDir('pb-v03-rb-evict-repo-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    // Seed MAX_RUNBOOK_HISTORY completed runs whose startedAt is in the future (simulating clock skew)
    const futureBase = 2_000_000_000_000
    const seededRuns = Array.from({ length: MAX_RUNBOOK_HISTORY }, (_, idx) => ({
      id: `rbrun-hist-${String(idx).padStart(3, '0')}`,
      templateId: 'builtin-dual-engine-review',
      templateName: 'Seeded',
      projectId: 'p-skew',
      projectName: 'SkewProj',
      worktreeStrategy: 'main-read-only',
      worktreePath: null,
      worktreeBranch: null,
      userGoal: null,
      orchestrationRootId: null,
      status: 'completed',
      startedAt: futureBase + idx * 1000,
      updatedAt: futureBase + idx * 1000,
      completedAt: futureBase + idx * 1000,
      totalTokensUsed: 0,
      maxDurationMs: 60_000,
      maxTotalTokens: null,
      stopReason: null,
      steps: []
    }))
    fs.writeFileSync(paths.runbookRunsPath, JSON.stringify(seededRuns, null, 2), 'utf8')

    let releaseTurn: (() => void) | null = null
    const svc = new RunbookService({
      paths,
      now: () => 1_700_000_000_000, // strictly older than all 200 seeded runs!
      repo: {
        getProject: (id) =>
          id === 'p-skew'
            ? {
                id: 'p-skew',
                groupId: null,
                name: 'SkewProj',
                rootPath: repoDir,
                vcsType: 'none',
                sortOrder: 0,
                defaultEngine: 'codex',
                defaultModel: null,
                defaultMode: null,
                createdAt: 1
              }
            : null,
        getSession: () => null,
        getSessionUsageSummary: () => ({
          sessionId: 'x',
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          latestContextUsed: null,
          latestContextWindow: null
        })
      },
      createSession: (inp) => ({
        id: 'skew-sess-1',
        projectId: inp.projectId,
        groupId: null,
        title: inp.title ?? 'Step',
        engine: inp.engine ?? 'codex',
        externalSessionId: null,
        model: null,
        mode: inp.mode ?? 'read-only',
        status: 'running',
        unread: false,
        pinned: false,
        neverExpire: false,
        sortOrder: 0,
        tags: [],
        parentSessionId: null,
        handoffPath: null,
        lastActiveAt: 1,
        archivedAt: null,
        createdAt: 1
      }),
      sendPrompt: () =>
        new Promise<void>((resolve) => {
          releaseTurn = resolve
        }),
      readSessionMessages: () => [],
      handoffs: {
        write: (sid, fileName) => ({
          sessionId: sid,
          fileName,
          filePath: path.join(dataRoot, fileName),
          size: 1,
          updatedAt: 1
        })
      },
      recordOrchestrationDispatch: () => {},
      listWorktrees: async () => [],
      createWorktree: async () => {
        throw new Error('unused')
      },
      abortOrchestrationSubtree: async () => {
        releaseTurn?.()
      },
      abortTurn: async () => {
        releaseTurn?.()
      }
    })

    const started = await svc.startRunbookRun({
      templateId: 'builtin-dual-engine-review',
      projectId: 'p-skew'
    })
    // Must remain registered in memory & persisted JSON; MAX_RUNBOOK_HISTORY applies ONLY to
    // completed history, so 1 active + 200 finished = 201 entries persisted without evicting active.
    expect(svc.getRunbookRun(started.id)?.status).toBe('running')
    const persistedOnDisk = JSON.parse(
      fs.readFileSync(paths.runbookRunsPath, 'utf8')
    ) as Array<{ id: string }>
    expect(persistedOnDisk).toHaveLength(MAX_RUNBOOK_HISTORY + 1)
    expect(persistedOnDisk[0]?.id).toBe(started.id)

    const cancelled = await svc.cancelRunbookRun(started.id)
    expect(cancelled.status).toBe('cancelled')
    svc.dispose()

    // Pure parser tests for parseTaskkillKilledPids (EN, ZH/garbled, reversed, self-PID exclusion)
    const enOut = [
      'SUCCESS: The process with PID 4002 (child process of PID 4001) has been terminated.',
      'SUCCESS: The process with PID 4001 (child process of PID 4000) has been terminated.',
      'SUCCESS: The process with PID 4000 (child process of PID 9999) has been terminated.'
    ].join('\r\n')
    expect(parseTaskkillKilledPids(enOut, 4000, 9999, 8888)).toEqual([4000, 4001, 4002])

    const zhGarbledOut = [
      '??? PID 35688 (??? PID 32572 ???)',
      '??? PID 35752 (??? PID 32572 ???)',
      '??? PID 32572 (??? PID 33888 ???)',
      'ERROR: unrelated PID 77777 (PID 11111)'
    ].join('\r\n')
    expect(parseTaskkillKilledPids(zhGarbledOut, 32572, 33888, 1234)).toEqual([32572, 35688, 35752])

    const reversedOut = [
      'OK: parent PID 4000 child PID 4001',
      'OK: parent PID 9999 child PID 4000'
    ].join('\n')
    expect(parseTaskkillKilledPids(reversedOut, 4000, 9999, 8888)).toEqual([4000, 4001])

    const delimitedOut = [
      'OK: PID: 4002 (parent PID=4001)',
      'OK: PID=4001 (parent PID: 4000)',
      'OK: PID: 4000 (parent PID: 9999)'
    ].join('\n')
    expect(parseTaskkillKilledPids(delimitedOut, 4000, 9999, 8888)).toEqual([4000, 4001, 4002])

    expect(parseTaskkillKilledPids('', 4000, 9999, 8888)).toEqual([4000])
    expect(parseTaskkillKilledPids('', 9999, 9999, 8888)).toEqual([])

    // Windows tight early-abort regression on real npm process tree: cwd must be removable immediately
    if (process.platform === 'win32') {
      for (const delayMs of [10, 20]) {
        const earlyDir = makeTempDir('pb-v03-early-abort-中文 目录-')
        fs.writeFileSync(
          path.join(earlyDir, 'package.json'),
          JSON.stringify({
            name: 'early-abort-check',
            private: true,
            scripts: { 'test:run': "node -e \"setTimeout(() => console.log('LATE'), 30000)\"" }
          }),
          'utf8'
        )
        const ac = new AbortController()
        const cmdP = runBoundedCommand('npm', ['run', 'test:run'], {
          cwd: earlyDir,
          signal: ac.signal,
          timeoutMs: 15_000
        })
        setTimeout(() => ac.abort(), delayMs)
        const res = await cmdP
        expect(res.aborted).toBe(true)
        // Must immediately release all cwd handles without EPERM
        fs.rmSync(earlyDir, { recursive: true, force: true })
        expect(fs.existsSync(earlyDir)).toBe(false)
      }
    }
  }, 30_000)

  it('cleans dead-bridge orphan grandchildren on stdout overflow, awaits active npm checks during PatchbayCore.dispose(), coalesces concurrent abort sweeps, and blocks restoreBackupArchive during active Runbooks', async () => {
    // 1. Concurrent deadlineTimer + cancelRunbookRun coalesces abortActiveRunSessions to a single pass
    vi.useFakeTimers()
    try {
      const coalData = makeTempDir('pb-v03-rb-coal-data-')
      const coalRepo = makeTempDir('pb-v03-rb-coal-repo-')
      const paths = createPatchbayPaths(coalData)
      paths.ensureBaseDirs()

      const subtreeCalls: string[] = []
      let releaseAbortSubtree: (() => void) | null = null
      let releaseTurn: (() => void) | null = null
      const sessions = new Map<string, { id: string; projectId: string; status: 'idle' | 'running' }>()

      const svc = new RunbookService({
        paths,
        repo: {
          getProject: (id) =>
            id === 'p-coal'
              ? {
                  id: 'p-coal',
                  groupId: null,
                  name: 'CoalProj',
                  rootPath: coalRepo,
                  vcsType: 'none',
                  sortOrder: 0,
                  defaultEngine: 'codex',
                  defaultModel: null,
                  defaultMode: null,
                  createdAt: 1
                }
              : null,
          getSession: (id) => {
            const s = sessions.get(id)
            if (!s) return null
            return {
              id: s.id,
              projectId: s.projectId,
              groupId: null,
              title: 'Step',
              engine: 'codex',
              externalSessionId: null,
              model: null,
              mode: 'read-only',
              status: s.status,
              unread: false,
              pinned: false,
              neverExpire: false,
              sortOrder: 0,
              tags: [],
              parentSessionId: null,
              handoffPath: null,
              lastActiveAt: 1,
              archivedAt: null,
              createdAt: 1
            }
          },
          getSessionUsageSummary: () => ({
            sessionId: 'x',
            turnCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            cacheHitRate: 0,
            latestContextUsed: null,
            latestContextWindow: null
          })
        },
        createSession: (inp) => {
          const id = `coal-sess-${sessions.size + 1}`
          sessions.set(id, { id, projectId: inp.projectId, status: 'running' })
          return {
            id,
            projectId: inp.projectId,
            groupId: null,
            title: inp.title ?? 'Step',
            engine: inp.engine ?? 'codex',
            externalSessionId: null,
            model: null,
            mode: inp.mode ?? 'read-only',
            status: 'running',
            unread: false,
            pinned: false,
            neverExpire: false,
            sortOrder: 0,
            tags: [],
            parentSessionId: null,
            handoffPath: null,
            lastActiveAt: 1,
            archivedAt: null,
            createdAt: 1
          }
        },
        sendPrompt: () =>
          new Promise<void>((resolve) => {
            releaseTurn = resolve
          }),
        readSessionMessages: () => [],
        handoffs: {
          write: (sid, fileName) => ({
            sessionId: sid,
            fileName,
            filePath: path.join(coalData, fileName),
            size: 1,
            updatedAt: 1
          })
        },
        recordOrchestrationDispatch: () => {},
        listWorktrees: async () => [],
        createWorktree: async () => {
          throw new Error('unused')
        },
        abortOrchestrationSubtree: async (targetId) => {
          subtreeCalls.push(targetId)
          await new Promise<void>((resolve) => {
            releaseAbortSubtree = resolve
          })
          releaseTurn?.()
          return { visitedSessionIds: [targetId] }
        },
        abortTurn: async () => {
          releaseTurn?.()
        }
      })

      const started = await svc.startRunbookRun({
        templateId: 'builtin-dual-engine-review',
        projectId: 'p-coal',
        maxDurationMs: 30_000
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(releaseTurn).not.toBeNull()

      // Fire deadline watchdog so abortActiveRunSessions enters in-flight state
      await vi.advanceTimersByTimeAsync(30_000)
      expect(subtreeCalls).toEqual(['coal-sess-1'])
      expect(releaseAbortSubtree).not.toBeNull()

      // Concurrent manual cancel must coalesce onto the same in-flight abort pass (no duplicate call)
      const cancelPromise = svc.cancelRunbookRun(started.id)
      await Promise.resolve()
      expect(subtreeCalls).toEqual(['coal-sess-1'])

      releaseAbortSubtree!()
      const finalRec = await cancelPromise
      expect(subtreeCalls).toEqual(['coal-sess-1'])
      expect(finalRec.status).toBe('budget-exceeded')
      svc.dispose()
    } finally {
      vi.useRealTimers()
    }

    // 2. PatchbayCore.restoreBackupArchive & removeWorktree reject cleanly while a Runbook is
    //    inside post-check, getActiveTaskSummary counts it, AND PatchbayCore.dispose() awaits real
    //    npm post-check process-tree teardown before returning!
    {
      const dataRoot = makeTempDir('pb-v03-rb-dispose-data-')
      const repoDir = makeTempDir('pb-v03-rb-dispose-中文 目录-')
      initTempGitRepo(repoDir, {
        'package.json': JSON.stringify(
          {
            name: 'dispose-check',
            private: true,
            scripts: {
              'test:run': "node -e \"setTimeout(() => console.log('LATE'), 30000)\""
            }
          },
          null,
          2
        )
      })

      const agyMock = createScriptedAdapter('agy', async () => ({
        reply: 'Step done before slow real npm check',
        tokens: 80
      }))
      const core = new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        adapters: { agy: agyMock.adapter }
      })
      cores.push(core)

      const proj = core.createProject({ name: 'DisposeCheckProj', rootPath: repoDir })
      const wtRoot = makeTempDir('pb-v03-rb-dispose-wt-中文 目录-')
      core.updateSettings({ worktreeRootDir: wtRoot })
      const linkedWt = await core.createWorktree(proj.id, { slug: 'dispose-wt' })
      tempDirs.push(linkedWt.path)

      const tpl = core.saveRunbook({
        id: 'dispose-real-check',
        name: 'Dispose Real Check',
        worktreeStrategy: 'existing-worktree',
        steps: [
          {
            id: 's1',
            title: 'Slow Check',
            engine: 'agy',
            mode: 'read-only',
            promptTemplate: 'Run check',
            postCheckPreset: 'test-run',
            stopOnCheckFailure: true
          }
        ]
      })

      const started = await core.startRunbookRun({
        templateId: tpl.id,
        projectId: proj.id,
        worktreePath: linkedWt.path
      })
      await vi.waitFor(() => {
        const snap = core.getRunbookRun(started.id)
        expect(snap?.steps[0]?.summaryPreview).toContain('Step done before slow real npm check')
      })
      // Let real npm spawn its child tree
      await new Promise((r) => setTimeout(r, 200))

      // Active turn count is 0 during post-check, yet getActiveTaskSummary MUST include the
      // active Runbook, and BOTH restoreBackupArchive and removeWorktree MUST refuse!
      expect(core.getActiveTaskSummary().totalActiveCount).toBe(1)
      expect(core.runbooks.hasActiveRuns()).toBe(true)
      await expect(core.restoreBackupArchive({ fileName: 'dummy.json.gz' })).rejects.toThrow(
        /活跃任务/
      )
      await expect(
        core.removeWorktree(proj.id, { worktreePath: linkedWt.path, force: true })
      ).rejects.toThrow(/活跃 Runbook/)

      // Dispose directly WITHOUT manually calling cancelRunbookRun -> must tear down npm tree cleanly
      await core.dispose()
      cores.pop()
      fs.rmSync(linkedWt.path, { recursive: true, force: true })
      expect(fs.existsSync(linkedWt.path)).toBe(false)
      fs.rmSync(repoDir, { recursive: true, force: true })
      expect(fs.existsSync(repoDir)).toBe(false)
    }

    // 3. Windows stdout overflow abort with a dead-bridge detached grandchild holding pipe + cwd
    if (process.platform === 'win32') {
      const ovfDir = makeTempDir('pb-v03-rb-ovf-orphan-中文 目录-')
      const pidFile = path.join(ovfDir, 'gc.pid')
      const logFile = path.join(ovfDir, 'gc.log')
      const gcCode = `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(logFile)}, 'started:' + process.pid); setTimeout(() => {}, 30000);`
      const midScript = `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcCode)}], {
          stdio: ['ignore', 'inherit', 'inherit'],
          detached: true,
          windowsHide: true
        });
        gc.unref();
        gc.on('spawn', () => {
          fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
          const iv = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(logFile)})) {
              clearInterval(iv);
              process.exit(0);
            }
          }, 20);
        });
      `
      const parentScript = `
        const { spawn } = require('node:child_process');
        const mid = spawn(process.execPath, ['-e', ${JSON.stringify(midScript)}], {
          stdio: ['ignore', 'inherit', 'inherit'],
          windowsHide: true
        });
        mid.on('exit', () => {
          setTimeout(() => {
            process.stdout.write('X'.repeat(4096));
            setTimeout(() => {}, 30000);
          }, 80);
        });
      `

      const res = await runBoundedCommand(process.execPath, ['-e', parentScript], {
        cwd: ovfDir,
        maxStdoutBytes: 128,
        timeoutMs: 10_000
      })
      expect(res.overflowed).toBe('stdout')
      expect(res.exitCode).toBe(1)

      const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
      expect(Number.isSafeInteger(gcPid) && gcPid > 0).toBe(true)
      let gcAlive = false
      try {
        process.kill(gcPid, 0)
        gcAlive = true
      } catch {
        gcAlive = false
      }
      expect(gcAlive).toBe(false)

      // Immediately removing cwd must succeed without EPERM
      fs.rmSync(ovfDir, { recursive: true, force: true })
      expect(fs.existsSync(ovfDir)).toBe(false)
    }
  }, 30_000)

  it('enforces Codex review security & lifecycle invariants (P0-1/P0-2/P0-3/P1-2/P1-3/P1-5/P1-6/P1-7/P1-8/P1-9/P1-10/P2-4)', async () => {
    // P0-1: Zero-PID-reuse sweeper refuses to run without cryptographic envMarker and verifies instance keys
    expect(buildWindowsOrphanSweepScript({ envMarker: 'bad', spawnedAtMs: Date.now() })).toBeNull()
    const validScript = buildWindowsOrphanSweepScript({
      envMarker: 'PATCHBAY_CMD_TREE_ID=0123456789abcdef0123456789abcdef',
      spawnedAtMs: 1_766_800_000_000
    })
    expect(validScript).toContain('HasExactEnvEntry')
    expect(validScript).toContain('$verifiedInstances')
    expect(validScript).toContain('$id|$($pr.CreationDate.Ticks)')
    expect(validScript).not.toContain('$walkedSeeds')
    // Bare seed PIDs without envMarker must be a safe no-op (never kills unrelated PIDs)
    await expect(sweepWindowsOrphanDescendants([999999], Date.now())).resolves.toBeUndefined()

    // P0-2: main-read-only clamps postCheckPreset to 'none' AND check env strips host credentials
    expect(clampRunbookPostCheckPreset('typecheck', 'main-read-only')).toBe('none')
    expect(clampRunbookPostCheckPreset('test-run', 'create-isolated')).toBe('test-run')
    const sanitizedEnv = buildSanitizedCheckEnv({
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      OPENAI_API_KEY: 'sk-secret',
      GITHUB_TOKEN: 'ghp_secret',
      PATCHBAY_AUTH_SECRET: 'top-secret',
      SESSION_COOKIE: 'sid=123',
      DB_PASSWORD: 'pw',
      NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/'
    })
    expect(sanitizedEnv.PATH).toBe('/usr/bin')
    expect(sanitizedEnv.SystemRoot).toBe('C:\\Windows')
    expect(sanitizedEnv.NPM_CONFIG_REGISTRY).toBe('https://registry.npmjs.org/')
    expect(sanitizedEnv.OPENAI_API_KEY).toBeUndefined()
    expect(sanitizedEnv.GITHUB_TOKEN).toBeUndefined()
    expect(sanitizedEnv.PATCHBAY_AUTH_SECRET).toBeUndefined()
    expect(sanitizedEnv.SESSION_COOKIE).toBeUndefined()
    expect(sanitizedEnv.DB_PASSWORD).toBeUndefined()

    // Setup real Git monorepo for P0-2 runtime override, P0-3 mode ceiling, P1-2 historical abort,
    // P1-3 delete during post-check, P1-5 single-step budget, P1-6 waiting-input, P1-7 monorepo cwd,
    // P1-8 existing-worktree main rejection, P1-9 restoreBackupArchive mutex, P1-10 forceCleanupSync.
    const dataRoot = makeTempDir('pb-v03-codex-audit-data-')
    const monoRoot = makeTempDir('pb-v03-codex-mono-')
    initTempGitRepo(monoRoot, {
      'README.md': '# mono\n',
      'packages/app/package.json': '{"name":"subapp","private":true}\n'
    })
    const subProjectDir = path.join(monoRoot, 'packages', 'app')

    const seenCheckCwds: string[] = []
    let releaseStep1Turn: (() => void) | null = null
    let releaseStep2Turn: (() => void) | null = null
    let hangStep1 = false
    let hangStep2 = false
    let emitQuestionOnStep1 = false
    let stepTokens = 100
    let deleteStep1DuringCheck = false
    let syncKillCalled = false
    let coreRef: PatchbayCore | null = null

    const codexAdapter: IAgentAdapter = {
      engine: 'codex',
      supportsSteer: true,
      async ensureSession(p) {
        return p.externalSessionId ?? `ext-codex-${p.sessionId}`
      },
      async sendPrompt(p, cb) {
        cb.onEvent(p.sessionId, { type: 'turn.started', turnId: `t-${p.sessionId}` })
        if (hangStep1) {
          await new Promise<void>((resolve) => {
            releaseStep1Turn = resolve
          })
          cb.onEvent(p.sessionId, {
            type: 'turn.completed',
            turnId: `t-${p.sessionId}`,
            stopReason: 'end_turn',
            usage: {
              engine: 'codex',
              inputTokens: stepTokens,
              outputTokens: 0,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: stepTokens
            }
          })
          return
        }
        if (emitQuestionOnStep1) {
          cb.onEvent(p.sessionId, {
            type: 'questions.updated',
            requestId: `q-${p.sessionId}`,
            questions: [
              {
                id: 'q1',
                header: '确认',
                question: '是否继续？',
                options: ['是']
              }
            ]
          })
        }
        cb.onEvent(p.sessionId, { type: 'text.delta', text: 'Codex step done' })
        cb.onEvent(p.sessionId, {
          type: 'turn.completed',
          turnId: `t-${p.sessionId}`,
          stopReason: 'end_turn',
          usage: {
            engine: 'codex',
            inputTokens: stepTokens,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: stepTokens
          }
        })
      },
      async respondApproval() {},
      async setMode() {},
      async abortTurn() {
        releaseStep1Turn?.()
      },
      async compactSession() {
        return { method: 'mock' }
      },
      async closeSession() {},
      async disposeAll() {
        releaseStep1Turn?.()
      }
    }

    let agyRunCount = 0
    const agyMock = createScriptedAdapter('agy', async () => {
      agyRunCount += 1
      if (hangStep2) {
        await new Promise<void>((resolve) => {
          releaseStep2Turn = resolve
        })
      }
      return { reply: 'AGY step 2 done', tokens: 100 }
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { codex: codexAdapter, agy: agyMock.adapter },
      runbookCheckRunner: async ({ preset, cwd, signal, onSpawn }) => {
        seenCheckCwds.push(cwd)
        onSpawn?.({
          pid: 424242,
          forceKillSync: () => {
            syncKillCalled = true
          }
        })
        if (deleteStep1DuringCheck && coreRef) {
          const running = coreRef.listRunbookRuns().find((r) => r.status === 'running')
          const sid = running?.steps[0]?.sessionId
          if (sid) {
            // Delete the active session asynchronously while post-check is in flight
            void coreRef.deleteSession(sid)
            await new Promise<void>((resolve) => {
              if (signal.aborted) return resolve()
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return { preset, ok: true, exitCode: 0, durationMs: 5, outputTail: 'aborted-on-delete' }
          }
        }
        return { preset, ok: true, exitCode: 0, durationMs: 5, outputTail: 'PASS' }
      }
    })
    coreRef = core
    cores.push(core)

    const monoProj = core.createProject({ name: 'MonoApp', rootPath: subProjectDir })
    const wtRoot = makeTempDir('pb-v03-codex-wt-')
    core.updateSettings({ worktreeRootDir: wtRoot })
    const linkedWt = await core.createWorktree(monoProj.id, { slug: 'mono-wt' })
    tempDirs.push(linkedWt.path)

    // P1-8: existing-worktree MUST reject main repository / main worktree binding
    await expect(
      core.startRunbookRun({
        templateId: 'builtin-worktree-audit',
        projectId: monoProj.id,
        worktreeStrategy: 'existing-worktree',
        worktreePath: monoRoot
      })
    ).rejects.toThrow(/主仓库|bare/)

    // P0-2 runtime override: launching a gated template with main-read-only MUST NOT run checkRunner
    const gatedTpl = core.saveRunbook({
      id: 'codex-audit-gated',
      name: 'Monorepo 门禁测试',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 'step-1',
          title: 'Step 1',
          engine: 'codex',
          mode: 'read-only',
          promptTemplate: 'Run step 1',
          postCheckPreset: 'typecheck',
          stopOnCheckFailure: true
        },
        {
          id: 'step-2',
          title: 'Step 2',
          engine: 'agy',
          mode: 'approve-edits',
          promptTemplate: 'Run step 2'
        }
      ],
      guardrails: { maxDurationMs: 600_000, maxTotalTokens: 10_000 }
    })

    const roOverride = await core.startRunbookRun({
      templateId: gatedTpl.id,
      projectId: monoProj.id,
      worktreeStrategy: 'main-read-only'
    })
    const roDone = await core.runbooks.waitForRunCompletion(roOverride.id)
    expect(roDone?.status).toBe('completed')
    expect(seenCheckCwds).toHaveLength(0)

    // P1-7: Monorepo subdirectory project runs post-check inside <worktree>/packages/app
    const monoRun = await core.startRunbookRun({
      templateId: gatedTpl.id,
      projectId: monoProj.id,
      worktreePath: linkedWt.path
    })
    const monoDone = await core.runbooks.waitForRunCompletion(monoRun.id)
    expect(monoDone?.status).toBe('completed')
    expect(seenCheckCwds).toHaveLength(1)
    expect(path.resolve(seenCheckCwds[0]!)).toBe(path.resolve(linkedWt.path, 'packages', 'app'))

    // P0-3: Runtime mode ceiling rejects setSessionMode escalation above step's effectiveMode
    hangStep1 = true
    const ceilRun = await core.startRunbookRun({
      templateId: gatedTpl.id,
      projectId: monoProj.id,
      worktreePath: linkedWt.path
    })
    await vi.waitFor(
      () => {
        expect(core.getRunbookRun(ceilRun.id)?.steps[0]?.sessionId).toBeTruthy()
        expect(releaseStep1Turn).not.toBeNull()
      },
      { timeout: 5_000 }
    )
    const ceilStep1Sid = core.getRunbookRun(ceilRun.id)!.steps[0]!.sessionId!
    await expect(core.setSessionMode(ceilStep1Sid, 'turbo')).rejects.toThrow(/权限已锁定上限/)
    await expect(core.setSessionMode(ceilStep1Sid, 'approve-edits')).rejects.toThrow(/权限已锁定上限/)
    releaseStep1Turn!()
    releaseStep1Turn = null
    hangStep1 = false
    const ceilDone = await core.runbooks.waitForRunCompletion(ceilRun.id)
    expect(ceilDone?.status).toBe('completed')
    // Unlocked again after step finishes
    await expect(core.setSessionMode(ceilStep1Sid, 'approve-edits')).resolves.toMatchObject({
      mode: 'approve-edits'
    })

    // P1-2: abortTurn on ALREADY-FINISHED Step 1 while Step 2 is running MUST NOT cancel Step 2
    hangStep2 = true
    const histRun = await core.startRunbookRun({
      templateId: gatedTpl.id,
      projectId: monoProj.id,
      worktreePath: linkedWt.path
    })
    await vi.waitFor(
      () => {
        const snap = core.getRunbookRun(histRun.id)
        expect(snap?.steps[0]?.status).toBe('completed')
        expect(snap?.steps[1]?.status).toBe('running')
        expect(releaseStep2Turn).not.toBeNull()
      },
      { timeout: 5_000 }
    )
    const histStep1Sid = core.getRunbookRun(histRun.id)!.steps[0]!.sessionId!
    await core.abortTurn(histStep1Sid)
    expect(core.getRunbookRun(histRun.id)?.status).toBe('running')
    releaseStep2Turn!()
    releaseStep2Turn = null
    hangStep2 = false
    const histDone = await core.runbooks.waitForRunCompletion(histRun.id)
    expect(histDone?.status).toBe('completed')

    // P1-3: Deleting Step 1 session during async post-check halts cleanly & NEVER recreates session dir
    agyRunCount = 0
    deleteStep1DuringCheck = true
    const delCheckRun = await core.startRunbookRun({
      templateId: gatedTpl.id,
      projectId: monoProj.id,
      worktreePath: linkedWt.path
    })
    const delCheckDone = await core.runbooks.waitForRunCompletion(delCheckRun.id)
    deleteStep1DuringCheck = false
    expect(delCheckDone?.status).toBe('failed')
    expect(delCheckDone?.steps[0]?.status).toBe('failed')
    expect(delCheckDone?.steps[0]?.handoffFileName).toBeNull()
    expect(delCheckDone?.steps[1]?.status).toBe('skipped')
    expect(agyRunCount).toBe(0)
    const deletedSid = delCheckDone!.steps[0]!.sessionId!
    await vi.waitFor(() => {
      expect(fs.existsSync(core.paths.sessionDir(deletedSid))).toBe(false)
    })

    // P1-5: Single-step Runbook exceeding maxTotalTokens MUST settle as budget-exceeded (NOT completed)
    // and skip postCheckPreset
    const singleTpl = core.saveRunbook({
      id: 'single-step-budget',
      name: '单步 Token 预算',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 'only',
          title: 'Only Step',
          engine: 'codex',
          mode: 'read-only',
          promptTemplate: 'Run',
          postCheckPreset: 'typecheck'
        }
      ],
      guardrails: { maxDurationMs: 600_000, maxTotalTokens: 1_000 }
    })
    const checkCountBefore = seenCheckCwds.length
    stepTokens = 2_000
    const singleBudgetRun = await core.startRunbookRun({
      templateId: singleTpl.id,
      projectId: monoProj.id,
      worktreePath: linkedWt.path
    })
    const singleBudgetDone = await core.runbooks.waitForRunCompletion(singleBudgetRun.id)
    stepTokens = 100
    expect(singleBudgetDone?.status).toBe('budget-exceeded')
    expect(singleBudgetDone?.steps[0]?.status).toBe('failed')
    expect(seenCheckCwds.length).toBe(checkCountBefore)

    // P1-6: waiting-input status MUST halt Runbook instead of auto-advancing to Step 2
    agyRunCount = 0
    emitQuestionOnStep1 = true
    const waitInputRun = await core.startRunbookRun({
      templateId: gatedTpl.id,
      projectId: monoProj.id,
      worktreePath: linkedWt.path
    })
    const waitInputDone = await core.runbooks.waitForRunCompletion(waitInputRun.id)
    emitQuestionOnStep1 = false
    expect(waitInputDone?.status).toBe('failed')
    expect(waitInputDone?.steps[0]?.status).toBe('failed')
    expect(waitInputDone?.steps[0]?.error).toContain('waiting-input')
    expect(waitInputDone?.steps[1]?.status).toBe('skipped')
    expect(agyRunCount).toBe(0)

    // P1-9 & P2-4: Bidirectional restoreBackupArchive mutex + MAX_CONCURRENT_RUNBOOKS cap
    const guardData = makeTempDir('pb-v03-mutex-data-')
    const guardPaths = createPatchbayPaths(guardData)
    guardPaths.ensureBaseDirs()
    let restoringFlag = true
    let releaseCreateWt: (() => void) | null = null
    const mutexSvc = new RunbookService({
      paths: guardPaths,
      repo: {
        getProject: () => ({
          id: 'p-m',
          groupId: null,
          name: 'MutexProj',
          rootPath: monoRoot,
          vcsType: 'git',
          sortOrder: 0,
          defaultEngine: 'codex',
          defaultModel: null,
          defaultMode: null,
          createdAt: 1
        }),
        getSession: () => null,
        getSessionUsageSummary: () => ({
          sessionId: 'x',
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          latestContextUsed: null,
          latestContextWindow: null
        })
      },
      createSession: () => {
        throw new Error('should not run')
      },
      sendPrompt: async () => {},
      readSessionMessages: () => [],
      handoffs: {
        write: () => {
          throw new Error('unused')
        }
      },
      recordOrchestrationDispatch: () => {},
      listWorktrees: async () => [],
      createWorktree: async () => {
        await new Promise<void>((resolve) => {
          releaseCreateWt = resolve
        })
        throw new Error('aborted-wt')
      },
      abortOrchestrationSubtree: async () => {},
      abortTurn: async () => {},
      isRestoringBackup: () => restoringFlag
    })
    await expect(
      mutexSvc.startRunbookRun({ templateId: 'builtin-dual-engine-review', projectId: 'p-m' })
    ).rejects.toThrow(/备份还原/)
    // During async createWorktree, hasActiveRuns() & isProjectInUse() MUST already be true
    restoringFlag = false
    const pendingLaunch = mutexSvc.startRunbookRun({
      templateId: 'builtin-worktree-audit',
      projectId: 'p-m'
    })
    expect(mutexSvc.hasActiveRuns()).toBe(true)
    expect(mutexSvc.isProjectInUse('p-m')).toBe(true)
    releaseCreateWt!()
    await expect(pendingLaunch).rejects.toThrow(/aborted-wt/)
    expect(mutexSvc.hasActiveRuns()).toBe(false)
    expect(MAX_CONCURRENT_RUNBOOKS).toBe(16)
    mutexSvc.dispose()

    // P1-10: forceCleanupSync synchronously invokes tracked check handle forceKillSync
    const syncSvc = new RunbookService({
      paths: guardPaths,
      repo: {
        getProject: () => ({
          id: 'p-s',
          groupId: null,
          name: 'SyncKill',
          rootPath: monoRoot,
          vcsType: 'git',
          sortOrder: 0,
          defaultEngine: 'codex',
          defaultModel: null,
          defaultMode: null,
          createdAt: 1
        }),
        getSession: (id) => ({
          id,
          projectId: 'p-s',
          groupId: null,
          title: 'S',
          engine: 'codex',
          externalSessionId: null,
          model: null,
          mode: 'read-only',
          status: 'idle',
          unread: false,
          pinned: false,
          neverExpire: false,
          sortOrder: 0,
          tags: [],
          parentSessionId: null,
          handoffPath: null,
          lastActiveAt: 1,
          archivedAt: null,
          createdAt: 1
        }),
        getSessionUsageSummary: () => ({
          sessionId: 'x',
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          latestContextUsed: null,
          latestContextWindow: null
        })
      },
      createSession: () => ({
        id: 'sync-s1',
        projectId: 'p-s',
        groupId: null,
        title: 'S',
        engine: 'codex',
        externalSessionId: null,
        model: null,
        mode: 'read-only',
        status: 'idle',
        unread: false,
        pinned: false,
        neverExpire: false,
        sortOrder: 0,
        tags: [],
        parentSessionId: null,
        handoffPath: null,
        lastActiveAt: 1,
        archivedAt: null,
        createdAt: 1
      }),
      sendPrompt: async () => {},
      readSessionMessages: () => [],
      handoffs: {
        write: (sid, fileName) => ({
          sessionId: sid,
          fileName,
          filePath: path.join(guardData, fileName),
          size: 1,
          updatedAt: 1
        })
      },
      recordOrchestrationDispatch: () => {},
      listWorktrees: async () => [linkedWt],
      createWorktree: async () => linkedWt,
      abortOrchestrationSubtree: async () => {},
      abortTurn: async () => {},
      runCheckCommand: async ({ preset, signal, onSpawn }) => {
        onSpawn?.({
          pid: 999111,
          forceKillSync: () => {
            syncKillCalled = true
          }
        })
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return { preset, ok: false, exitCode: 1, durationMs: 1, outputTail: 'aborted' }
      }
    })
    syncKillCalled = false
    const syncTpl = syncSvc.saveRunbook({
      id: 'sync-kill-tpl',
      name: 'Sync Kill',
      worktreeStrategy: 'existing-worktree',
      steps: [
        {
          id: 's1',
          title: 'S1',
          engine: 'codex',
          mode: 'read-only',
          promptTemplate: 'Run',
          postCheckPreset: 'typecheck'
        }
      ]
    })
    await syncSvc.startRunbookRun({
      templateId: syncTpl.id,
      projectId: 'p-s',
      worktreePath: linkedWt.path
    })
    await vi.waitFor(() => {
      expect(syncSvc.hasActiveRuns()).toBe(true)
    })
    // Wait a tick for checkRunner onSpawn to register handle
    await new Promise((r) => setTimeout(r, 20))
    syncSvc.forceCleanupSync()
    expect(syncKillCalled).toBe(true)
  }, 30_000)
})
