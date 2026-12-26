import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import {
  clampRunbookStepMode,
  renderRunbookStepPrompt,
  sanitizeCustomRunbookId
} from '@core/orchestration/builtinRunbooks'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  buildCloneRunbookDraft,
  countActiveRunbookRuns,
  createBlankRunbookDraft,
  formatRunbookCheckPresetLabel,
  formatRunbookStatusMeta,
  formatRunbookStrategyLabel
} from '@renderer/utils/runbookViewHelpers'
import type { RemoteDeviceKind } from '@shared/gateway'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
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

    // Path traversal, Windows reserved names & builtin prefix must be rejected
    for (const badId of ['../escape', 'foo/bar', 'CON', 'nul', 'COM1', 'builtin-hack', 'bad.']) {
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
    expect(durDone!.steps[0]!.status).toBe('completed')
    expect(durDone!.steps[1]!.status).toBe('skipped')

    // Clean up linked worktree directory before temp root cleanup
    if (finished!.worktreePath) {
      tempDirs.push(finished!.worktreePath)
    }
  })

  it('trips deterministic gate-failed and budget-exceeded circuit breakers, supports live cancellation, and recovers crashed runs on restart', async () => {
    const dataRoot = makeTempDir('pb-v03-rb-guard-data-')
    const repoDir = makeTempDir('pb-v03-rb-guard-repo-')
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
    const tpl = core.saveRunbook({
      id: 'gated-two-step',
      name: '带门禁双步流程',
      worktreeStrategy: 'main-read-only',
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
    const run1 = await core.startRunbookRun({ templateId: tpl.id, projectId: proj.id })
    const done1 = await core.runbooks.waitForRunCompletion(run1.id)
    expect(done1!.status).toBe('gate-failed')
    expect(done1!.steps[0]!.status).toBe('failed')
    expect(done1!.steps[0]!.checkResult?.ok).toBe(false)
    expect(done1!.steps[1]!.status).toBe('skipped')

    // 2. Token budget circuit breaker trips budget-exceeded after step 1
    checkShouldFail = false
    step1Tokens = 12_000
    const run2 = await core.startRunbookRun({
      templateId: tpl.id,
      projectId: proj.id,
      maxTotalTokens: 5_000
    })
    const done2 = await core.runbooks.waitForRunCompletion(run2.id)
    expect(done2!.status).toBe('budget-exceeded')
    expect(done2!.steps[0]!.status).toBe('completed')
    expect(done2!.steps[1]!.status).toBe('skipped')

    // 3. Live cancellation aborts active step turn and cancels remaining steps
    hangOnCodex = true
    const run3 = await core.startRunbookRun({ templateId: tpl.id, projectId: proj.id })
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
      if (rel.startsWith('src/core/')) {
        expect(content, rel).not.toMatch(/from\s+['"]electron['"]|require\(['"]electron['"]\)/)
      }
      if (rel.startsWith('src/renderer/')) {
        expect(content, rel).not.toMatch(/\buse[A-Z][A-Za-z0-9]*Store\(\s*\)/)
      }
    }
  })
})
