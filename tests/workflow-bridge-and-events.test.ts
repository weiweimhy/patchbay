import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CodexExecAdapter,
  type CodexExecChildProcess
} from '@core/adapters/codex/CodexExecAdapter'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  IAgentAdapter
} from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  applyWorkflowEnvelope,
  groupWorkflowStepsIntoLanes,
  summarizeWorkflowRun,
  type WorkflowEventSlice
} from '@renderer/utils/workflowEventReducer'
import type {
  EngineId,
  EventEnvelope,
  UnifiedMode,
  UnifiedUsage,
  WorkflowRunState
} from '@shared/events'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class MockExecChild extends EventEmitter implements CodexExecChildProcess {
  public readonly stdin = new PassThrough()
  public readonly stdout = new PassThrough()
  public readonly stderr = new PassThrough()
  public exitCode: number | null = null
  public killed = false
  public stdinText = ''

  constructor() {
    super()
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk) => {
      this.stdinText += String(chunk)
    })
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null) return
    this.exitCode = code ?? 1
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => {
      this.emit('close', code, signal)
    })
  }

  kill(): boolean {
    this.killed = true
    this.finish(null, 'SIGTERM')
    return true
  }
}

function makeUsage(engine: EngineId, input: number, output: number, cached = 0): UnifiedUsage {
  return {
    engine,
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cached,
    cachedWriteTokens: 0,
    reasoningTokens: 8,
    totalTokens: input + output,
    contextUsed: input + output,
    contextWindow: 200_000
  }
}

function createScriptedAdapter(
  engine: EngineId,
  handler: (params: AgentPromptParams, callbacks: AgentAdapterCallbacks) => Promise<void>
): {
  adapter: IAgentAdapter
  approvalDecisions: Array<{ sessionId: string; requestId: string; decision: 'allow' | 'deny' }>
  waitForApproval(sessionId: string, requestId: string): Promise<'allow' | 'deny'>
} {
  const approvalDecisions: Array<{
    sessionId: string
    requestId: string
    decision: 'allow' | 'deny'
  }> = []
  const approvalResolvers = new Map<string, (decision: 'allow' | 'deny') => void>()

  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params) {
      return `ext-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      await handler(params, callbacks)
    },
    async setMode(_sessionId: string, _mode: UnifiedMode) {},
    async respondApproval(sessionId, requestId, decision) {
      approvalDecisions.push({ sessionId, requestId, decision })
      const key = `${sessionId}:${requestId}`
      const resolve = approvalResolvers.get(key)
      if (resolve) {
        approvalResolvers.delete(key)
        resolve(decision)
      }
    },
    async abortTurn() {},
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  return {
    adapter,
    approvalDecisions,
    waitForApproval(sessionId: string, requestId: string) {
      return new Promise<'allow' | 'deny'>((resolve) => {
        approvalResolvers.set(`${sessionId}:${requestId}`, resolve)
      })
    }
  }
}

describe('P2.1b Workflow Transport/Core Bridge & Renderer Event Stream', () => {
  it('bridges templates, async startWorkflow, replayable workflow.updated envelopes, handoff reading & retry via PatchbayCore', async () => {
    const dataRoot = makeTempDir('patchbay-p21b-data-')
    const repoDir = makeTempDir('patchbay-p21b-repo-')
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n', 'utf8')

    let reviewAttempt = 0
    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'AGY 已完成功能实现与单测。' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 't-agy',
        stopReason: 'end_turn',
        usage: makeUsage('agy', 1200, 300, 400)
      })
    })
    const codexMock = createScriptedAdapter('codex', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 't-codex',
        stopReason: 'completed'
      })
    })
    const codexExec = new CodexExecAdapter(() => {
      reviewAttempt++
      const child = new MockExecChild()
      child.stdin.on('end', () => {
        if (reviewAttempt === 1) {
          child.stderr.write('transient review failure\n')
          child.finish(1)
          return
        }
        child.stdout.write(
          `${JSON.stringify({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Codex 独立只读 Review 通过，无 P0 问题。' }
          })}\n`
        )
        child.stdout.write(
          `${JSON.stringify({
            type: 'turn.completed',
            usage: { input_tokens: 900, output_tokens: 180, cached_input_tokens: 500 }
          })}\n`
        )
        child.finish(0)
      })
      return child
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      codexExec
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'Demo', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: '编排联调' })

    // 1. List builtin templates + reload custom template from %APPDATA%\patchbay\workflows\
    const initialTemplates = core.listWorkflowTemplates()
    expect(initialTemplates.map((t) => t.id)).toContain('agy-impl-codex-review')

    fs.writeFileSync(
      path.join(core.paths.workflowsDir, 'custom-check.json'),
      JSON.stringify({
        id: 'custom-check',
        name: '自定义单步检查',
        description: '验证热重载',
        version: 1,
        steps: [
          {
            id: 'check',
            name: '只读核查',
            engine: 'codex',
            executor: 'codex-exec',
            mode: 'read-only',
            promptTemplate: '核查：{{task}}'
          }
        ]
      }),
      'utf8'
    )
    const reloadedTemplates = core.reloadWorkflowTemplates()
    expect(reloadedTemplates.some((t) => t.id === 'custom-check' && !t.builtin)).toBe(true)

    // 2. Capture EventEnvelopes & verify startWorkflow returns immediately in running state
    const envelopes: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => envelopes.push(env))

    const started = await core.startWorkflow({
      sessionId: session.id,
      templateId: 'agy-impl-codex-review',
      taskPrompt: '为登录模块补充限流'
    })
    expect(started.status).toBe('running')
    expect(core.getWorkflowRun(started.runId)?.runId).toBe(started.runId)

    // Wait for first attempt (step 2 fails intentionally)
    const firstDone = await core.workflows.waitForRun(started.runId)
    expect(firstDone?.status).toBe('failed')
    expect(firstDone?.steps[0].status).toBe('completed')
    expect(firstDone?.steps[1].status).toBe('failed')

    // 3. Retry step 2 via PatchbayCore.retryWorkflowStep and verify completion
    const retried = await core.retryWorkflowStep(started.runId, 'review')
    expect(retried.status).toBe('running')
    const secondDone = await core.workflows.waitForRun(started.runId)
    expect(secondDone?.status).toBe('completed')
    expect(secondDone?.steps[1].status).toBe('completed')
    expect(secondDone?.steps[1].outputFileName).toBe(`step-02-review-${started.runId}-a2.md`)

    // 4. Verify listWorkflowRuns & Handoff reading + path traversal guard
    const runs = core.listWorkflowRuns(session.id)
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe('completed')

    const handoffs = core.listSessionHandoffs(session.id)
    expect(handoffs.map((h) => h.fileName).sort()).toEqual([
      `step-01-implement-${started.runId}-a1.md`,
      `step-02-review-${started.runId}-a2.md`
    ])
    const reviewDoc = core.readSessionHandoff(session.id, `step-02-review-${started.runId}-a2.md`)
    expect(reviewDoc.content).toContain('Codex 独立只读 Review 通过')
    expect(() => core.readSessionHandoff(session.id, '../secrets.md')).toThrow(/非法|穿越/)

    // 5. Verify monotonic seq & replaySessionEvents (P4 compatible)
    const workflowEnvelopes = envelopes.filter((e) => e.event.type === 'workflow.updated')
    expect(workflowEnvelopes.length).toBeGreaterThanOrEqual(4)
    for (let i = 1; i < envelopes.length; i++) {
      expect(envelopes[i].seq).toBeGreaterThan(envelopes[i - 1].seq)
    }
    const replayed = core.replaySessionEvents(session.id, workflowEnvelopes[0].seq)
    expect(replayed.length).toBeGreaterThan(0)
    expect(replayed.every((e) => e.seq > workflowEnvelopes[0].seq)).toBe(true)

    // 6. Verify usage ledger recorded both steps & zero business repo pollution
    const summary = core.getSessionUsageSummary(session.id)
    expect(summary.inputTokens).toBe(2100)
    expect(summary.outputTokens).toBe(480)
    expect(fs.readdirSync(repoDir)).toEqual(['README.md'])
    unsub()
  })

  it('bridges approve-edits step approvals to PatchbayCore.respondApproval and enforces bidirectional busy mutex', async () => {
    const dataRoot = makeTempDir('patchbay-p21b-mutex-data-')
    const repoDir = makeTempDir('patchbay-p21b-mutex-repo-')

    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, {
        type: 'approval.request',
        requestId: 'edit-1',
        kind: 'file',
        summary: '修改 src/auth.ts',
        rawPayload: {}
      })
      const decision = await agyMock.waitForApproval(params.sessionId, 'edit-1')
      callbacks.onEvent(params.sessionId, {
        type: 'text.delta',
        text: `审批结果：${decision}`
      })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 't-apr',
        stopReason: decision === 'allow' ? 'end_turn' : 'cancelled'
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})
    const codexExec = new CodexExecAdapter(() => {
      const child = new MockExecChild()
      child.stdin.on('end', () => {
        child.stdout.write(
          `${JSON.stringify({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Review OK' }
          })}\n`
        )
        child.finish(0)
      })
      return child
    })

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      codexExec
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'MutexProj', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy' })

    const approvalPromise = new Promise<string>((resolve) => {
      const unsub = core.subscribeSessionEvents((env) => {
        if (env.sessionId === session.id && env.event.type === 'approval.request') {
          unsub()
          resolve(env.event.requestId)
        }
      })
    })

    const run = await core.startWorkflow({
      sessionId: session.id,
      templateId: 'agy-impl-codex-review',
      taskPrompt: '审批联调测试'
    })

    const bridgedReqId = await approvalPromise
    expect(bridgedReqId.startsWith('wf-apr:')).toBe(true)
    expect(core.getSessionRuntime(session.id).pendingApprovals).toHaveLength(1)

    // Bidirectional mutex: while workflow is running, sendPrompt & triggerCompact MUST reject
    await expect(
      core.sendPrompt({ sessionId: session.id, text: '并发对话应被拒绝' })
    ).rejects.toThrow(/编排/)
    await expect(core.triggerCompact(session.id)).rejects.toThrow(/编排/)

    // Approve via standard PatchbayCore.respondApproval
    await core.respondApproval({
      sessionId: session.id,
      requestId: bridgedReqId,
      decision: 'allow'
    })
    expect(core.getSessionRuntime(session.id).pendingApprovals).toHaveLength(0)

    const completed = await core.workflows.waitForRun(run.runId)
    expect(completed?.status).toBe('completed')
    expect(agyMock.approvalDecisions).toHaveLength(1)
    expect(agyMock.approvalDecisions[0].decision).toBe('allow')
  })

  it('aborts workflow cleanly even while waiting on a bridged approval request', async () => {
    const dataRoot = makeTempDir('patchbay-p21b-abort-data-')
    const repoDir = makeTempDir('patchbay-p21b-abort-repo-')

    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, {
        type: 'approval.request',
        requestId: 'stuck-edit',
        kind: 'command',
        summary: '执行耗时命令',
        rawPayload: {}
      })
      const decision = await agyMock.waitForApproval(params.sessionId, 'stuck-edit')
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 't-aborted',
        stopReason: decision === 'allow' ? 'end_turn' : 'cancelled'
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    coresToDispose.push(core)

    const project = core.createProject({ name: 'AbortProj', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy' })

    const approvalArrived = new Promise<void>((resolve) => {
      const unsub = core.subscribeSessionEvents((env) => {
        if (env.sessionId === session.id && env.event.type === 'approval.request') {
          unsub()
          resolve()
        }
      })
    })

    const run = await core.startWorkflow({
      sessionId: session.id,
      templateId: 'agy-impl-codex-review',
      taskPrompt: '测试等待审批时中止'
    })

    await approvalArrived
    const aborted = await core.abortWorkflow(run.runId)
    expect(aborted.status).toBe('aborted')
    expect(core.getSessionRuntime(session.id).pendingApprovals).toHaveLength(0)
    expect(core.workflows.hasActiveRun(session.id)).toBe(false)
  })

  it('reduces workflow.updated envelopes idempotently with seq dedup, parallel lane grouping & summary stats', () => {
    const baseRun: WorkflowRunState = {
      runId: 'run-1',
      sessionId: 'sess-1',
      projectId: 'proj-1',
      templateId: 'dual-engine-architecture-compare',
      templateName: '双引擎架构方案对比',
      taskPrompt: '对比插件沙箱方案',
      status: 'running',
      startedAt: 1000,
      completedAt: null,
      error: null,
      steps: [
        {
          stepId: 'agy-proposal',
          name: 'AGY 独立方案',
          engine: 'agy',
          executor: 'adapter',
          mode: 'read-only',
          parallelGroup: 'proposals',
          status: 'running',
          startedAt: 1000,
          completedAt: null,
          durationMs: null,
          outputFileName: null,
          warnings: [],
          error: null
        },
        {
          stepId: 'codex-proposal',
          name: 'Codex 独立方案',
          engine: 'codex',
          executor: 'codex-exec',
          mode: 'read-only',
          parallelGroup: 'proposals',
          status: 'completed',
          startedAt: 1000,
          completedAt: 1500,
          durationMs: 500,
          outputFileName: 'step-02-codex-proposal.md',
          usage: makeUsage('codex', 600, 120, 200),
          warnings: [],
          error: null
        },
        {
          stepId: 'synthesis',
          name: '综合对比',
          engine: 'agy',
          executor: 'adapter',
          mode: 'read-only',
          parallelGroup: null,
          status: 'pending',
          startedAt: null,
          completedAt: null,
          durationMs: null,
          outputFileName: null,
          warnings: [],
          error: null
        }
      ]
    }

    let slice: WorkflowEventSlice = {
      runsBySession: {},
      activeRunIdBySession: {},
      lastSeqBySession: {}
    }

    const r1 = applyWorkflowEnvelope(slice, {
      sessionId: 'sess-1',
      seq: 1,
      timestamp: 1500,
      event: {
        type: 'workflow.updated',
        runId: 'run-1',
        status: 'running',
        stepId: 'codex-proposal',
        stepStatus: 'completed',
        run: baseRun
      }
    })
    expect(r1.applied).toBe(true)
    expect(r1.workflowUpdated).toBe(true)
    expect(r1.shouldRefreshHandoffs).toBe(true)
    expect(r1.shouldRefreshWorkspace).toBe(true)
    slice = r1.nextState

    // Duplicate/stale seq MUST be ignored
    const dup = applyWorkflowEnvelope(slice, {
      sessionId: 'sess-1',
      seq: 1,
      timestamp: 1501,
      event: {
        type: 'workflow.updated',
        runId: 'run-1',
        status: 'failed',
        run: { ...baseRun, status: 'failed' }
      }
    })
    expect(dup.applied).toBe(false)
    expect(slice.runsBySession['sess-1'][0].status).toBe('running')

    // Complete run on seq=2
    const finishedRun: WorkflowRunState = {
      ...baseRun,
      status: 'completed',
      completedAt: 2600,
      steps: baseRun.steps.map((s) =>
        s.status === 'completed'
          ? s
          : {
              ...s,
              status: 'completed',
              durationMs: 400,
              usage: makeUsage(s.engine, 500, 100, 100)
            }
      )
    }
    const r2 = applyWorkflowEnvelope(slice, {
      sessionId: 'sess-1',
      seq: 2,
      timestamp: 2600,
      event: {
        type: 'workflow.updated',
        runId: 'run-1',
        status: 'completed',
        run: finishedRun
      }
    })
    expect(r2.applied).toBe(true)
    expect(r2.shouldRefreshHandoffs).toBe(true)
    expect(r2.shouldRefreshWorkspace).toBe(true)
    slice = r2.nextState

    const lanes = groupWorkflowStepsIntoLanes(finishedRun.steps)
    expect(lanes).toHaveLength(2)
    expect(lanes[0].map((s) => s.stepId)).toEqual(['agy-proposal', 'codex-proposal'])
    expect(lanes[1].map((s) => s.stepId)).toEqual(['synthesis'])

    const summary = summarizeWorkflowRun(finishedRun)
    expect(summary.totalSteps).toBe(3)
    expect(summary.completedSteps).toBe(3)
    expect(summary.totalDurationMs).toBe(1600)
    expect(summary.totalInputTokens).toBe(1600)
    expect(summary.totalOutputTokens).toBe(320)
    expect(summary.totalCachedReadTokens).toBe(400)
    expect(summary.totalTokens).toBe(1920)
  })

  it('registers all 9 frozen P2.1b IPC methods in Main allowlist and ElectronIpcTransport', () => {
    const requiredMethods = [
      'listWorkflowTemplates',
      'reloadWorkflowTemplates',
      'startWorkflow',
      'getWorkflowRun',
      'listWorkflowRuns',
      'retryWorkflowStep',
      'abortWorkflow',
      'listSessionHandoffs',
      'readSessionHandoff'
    ]

    const registerIpcSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/main/ipc/registerIpc.ts'),
      'utf8'
    )
    const transportSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/transport/ElectronIpcTransport.ts'),
      'utf8'
    )

    for (const method of requiredMethods) {
      expect(registerIpcSrc, `Missing IPC allowlist method: ${method}`).toContain(`'${method}'`)
      expect(transportSrc, `Missing ElectronIpcTransport method: ${method}`).toContain(
        `${method} =`
      )
    }
  })
})
