import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCodexExecArgs,
  CodexExecAdapter,
  CodexExecError,
  type CodexExecChildProcess
} from '@core/adapters/codex/CodexExecAdapter'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  AgentStartSessionParams,
  IAgentAdapter
} from '@core/adapters/types'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { assertSafeHandoffFileName, HandoffStore } from '@core/handoff/HandoffStore'
import { createPatchbayPaths } from '@core/paths'
import { WorkflowOrchestrator } from '@core/workflows/WorkflowOrchestrator'
import {
  parseAndValidateWorkflowTemplate,
  WorkflowTemplateLoader
} from '@core/workflows/WorkflowTemplateLoader'
import type { EngineId, UnifiedEvent, UnifiedMode, UnifiedUsage } from '@shared/events'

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

class MockChildProcess extends EventEmitter implements CodexExecChildProcess {
  public readonly stdin = new PassThrough()
  public readonly stdout = new PassThrough()
  public readonly stderr = new PassThrough()
  public exitCode: number | null = null
  public killed = false
  public stdinChunks: string[] = []
  public stdinEnded = false

  constructor() {
    super()
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk) => {
      this.stdinChunks.push(String(chunk))
    })
    this.stdin.on('end', () => {
      this.stdinEnded = true
    })
  }

  get stdinText(): string {
    return this.stdinChunks.join('')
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
    reasoningTokens: 10,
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
  recordedModes: Array<{ sessionId: string; mode: UnifiedMode }>
  approvalDecisions: Array<{ sessionId: string; requestId: string; decision: 'allow' | 'deny' }>
  closedSessions: string[]
  abortedSessions: string[]
} {
  const recordedModes: Array<{ sessionId: string; mode: UnifiedMode }> = []
  const approvalDecisions: Array<{
    sessionId: string
    requestId: string
    decision: 'allow' | 'deny'
  }> = []
  const closedSessions: string[] = []
  const abortedSessions: string[] = []

  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params: AgentStartSessionParams) {
      recordedModes.push({ sessionId: params.sessionId, mode: params.mode })
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      recordedModes.push({ sessionId: params.sessionId, mode: params.mode })
      await handler(params, callbacks)
    },
    async setMode(sessionId, mode) {
      recordedModes.push({ sessionId, mode })
    },
    async respondApproval(sessionId, requestId, decision) {
      approvalDecisions.push({ sessionId, requestId, decision })
    },
    async abortTurn(sessionId) {
      abortedSessions.push(sessionId)
    },
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession(sessionId) {
      closedSessions.push(sessionId)
    },
    async disposeAll() {}
  }

  return { adapter, recordedModes, approvalDecisions, closedSessions, abortedSessions }
}

describe('P2.1a CodexExecAdapter', () => {
  it('builds safe args with stdin "-" and maps read-only / workspace-write sandboxes', () => {
    expect(buildCodexExecArgs({ mode: 'read-only' })).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '-'
    ])
    expect(
      buildCodexExecArgs({
        mode: 'approve-edits',
        model: 'gpt-6.2-astra',
        thoughtLevel: 'high'
      })
    ).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'workspace-write',
      '--skip-git-repo-check',
      '--model',
      'gpt-6.2-astra',
      '-c',
      'model_reasoning_effort="high"',
      '-'
    ])
  })

  it('writes prompt via stdin with immediate EOF, normalizes JSONL events, and downgrades configWarning/error items to warning', async () => {
    const spawnedCalls: Array<{ command: string; args: string[]; cwd: string }> = []
    let capturedProc: MockChildProcess | null = null

    const execAdapter = new CodexExecAdapter((command, args, options) => {
      spawnedCalls.push({ command, args, cwd: options.cwd })
      const proc = new MockChildProcess()
      capturedProc = proc

      proc.stdin.on('end', () => {
        const lines = [
          JSON.stringify({ type: 'thread.started', thread_id: 'th-exec-01' }),
          JSON.stringify({ type: 'configWarning', summary: 'deprecated key preferred_auth_method' }),
          JSON.stringify({ type: 'turn.started', turn_id: 'turn-exec-1' }),
          JSON.stringify({
            type: 'item.completed',
            item: { id: 'err-1', type: 'error', message: 'non-fatal config notice' }
          }),
          JSON.stringify({
            type: 'item.started',
            item: { id: 'cmd-1', type: 'command_execution', command: 'git status' }
          }),
          JSON.stringify({
            type: 'item.completed',
            item: {
              id: 'cmd-1',
              type: 'command_execution',
              command: 'git status',
              status: 'completed',
              aggregated_output: 'clean'
            }
          }),
          JSON.stringify({
            type: 'item.completed',
            item: { id: 'rs-1', type: 'reasoning', text: 'Checking invariants...' }
          }),
          JSON.stringify({
            type: 'item.agent_message.delta',
            item_id: 'msg-1',
            delta: 'Review结论：'
          }),
          JSON.stringify({
            type: 'item.completed',
            item: { id: 'msg-1', type: 'agent_message', text: 'Review结论：无 P0 问题。' }
          }),
          JSON.stringify({
            type: 'turn.completed',
            usage: {
              input_tokens: 1200,
              cached_input_tokens: 400,
              cache_write_input_tokens: 50,
              output_tokens: 200,
              reasoning_output_tokens: 30
            }
          })
        ]
        proc.stdout.write(`${lines.join('\n')}\n`)
        proc.finish(0)
      })

      return proc
    })

    const receivedEvents: UnifiedEvent[] = []
    let externalId: string | null = null

    const result = await execAdapter.execute(
      {
        sessionId: 'sess-1',
        cwd: 'D:\\repo',
        prompt: '请只读审查当前改动',
        mode: 'read-only'
      },
      {
        onExternalSessionId: (_sid, id) => {
          externalId = id
        },
        onEvent: (_sid, ev) => {
          receivedEvents.push(ev)
        }
      }
    )

    expect(spawnedCalls).toHaveLength(1)
    expect(spawnedCalls[0].args).toContain('--sandbox')
    expect(spawnedCalls[0].args).toContain('read-only')
    expect(spawnedCalls[0].args[spawnedCalls[0].args.length - 1]).toBe('-')

    expect(capturedProc!.stdinEnded).toBe(true)
    expect(capturedProc!.stdinText).toBe('请只读审查当前改动')

    expect(externalId).toBe('th-exec-01')
    expect(result.exitCode).toBe(0)
    expect(result.text).toBe('Review结论：无 P0 问题。')
    expect(result.thinking).toBe('Checking invariants...')
    expect(result.warnings).toHaveLength(2)
    expect(result.usage).toMatchObject({
      engine: 'codex',
      inputTokens: 1200,
      cachedReadTokens: 400,
      cachedWriteTokens: 50,
      outputTokens: 200,
      reasoningTokens: 30,
      totalTokens: 1400
    })

    expect(receivedEvents.filter((e) => e.type === 'warning')).toHaveLength(2)
    expect(receivedEvents.filter((e) => e.type === 'error')).toHaveLength(0)
    expect(receivedEvents.some((e) => e.type === 'tool.call' && e.status === 'done')).toBe(true)
    expect(receivedEvents.some((e) => e.type === 'turn.completed')).toBe(true)
  })

  it('rejects with CodexExecError diagnostics on non-zero exit code', async () => {
    const execAdapter = new CodexExecAdapter(() => {
      const proc = new MockChildProcess()
      proc.stdin.on('end', () => {
        proc.stderr.write('Warning: deprecated option\nfatal: auth token expired\n')
        proc.finish(2)
      })
      return proc
    })

    await expect(
      execAdapter.execute({
        sessionId: 'sess-err',
        cwd: 'D:\\repo',
        prompt: 'check',
        mode: 'read-only'
      })
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(CodexExecError)
      const ce = err as CodexExecError
      expect(ce.exitCode).toBe(2)
      expect(ce.aborted).toBe(false)
      expect(ce.message).toContain('code=2')
      expect(ce.message).toContain('auth token expired')
      expect(ce.warnings.some((w) => w.includes('deprecated'))).toBe(true)
      return true
    })
  })

  it('aborts running child process cleanly via abort(runKey)', async () => {
    let procRef: MockChildProcess | null = null
    const execAdapter = new CodexExecAdapter(() => {
      procRef = new MockChildProcess()
      return procRef
    })

    const promise = execAdapter.execute({
      runKey: 'abort-me',
      sessionId: 'sess-abort',
      cwd: 'D:\\repo',
      prompt: 'long task',
      mode: 'read-only'
    })

    await execAdapter.abort('abort-me')
    expect(procRef!.killed).toBe(true)
    await expect(promise).rejects.toMatchObject({ aborted: true })
  })
})

describe('P2.1a HandoffStore & WorkflowTemplateLoader', () => {
  it('isolates handoff files strictly inside dataRoot and blocks path traversal', () => {
    const dataRoot = makeTempDir('patchbay-handoff-data-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new HandoffStore(paths)

    const meta = store.write('sess-a', 'step-01-plan.md', '# Plan\nhello')
    expect(meta.filePath.startsWith(path.resolve(dataRoot))).toBe(true)
    expect(store.exists('sess-a', 'step-01-plan.md')).toBe(true)

    const listed = store.list('sess-a')
    expect(listed).toHaveLength(1)
    expect(listed[0].fileName).toBe('step-01-plan.md')

    const content = store.read('sess-a', 'step-01-plan.md')
    expect(content.content).toBe('# Plan\nhello')

    // Reject traversal & non-markdown filenames
    for (const bad of [
      '../escape.md',
      '..\\escape.md',
      'sub/file.md',
      'sub\\file.md',
      '.hidden.md',
      'notes.txt',
      'bad:name.md',
      ''
    ]) {
      expect(() => assertSafeHandoffFileName(bad)).toThrow()
      expect(() => store.write('sess-a', bad, 'x')).toThrow()
    }
  })

  it('loads 2 builtin templates + valid custom JSON while isolating invalid custom files', () => {
    const dataRoot = makeTempDir('patchbay-tpl-data-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    // Valid custom JSON template
    fs.writeFileSync(
      path.join(paths.workflowsDir, 'custom-ok.json'),
      JSON.stringify({
        id: 'custom-audit',
        name: '自定义只读审计',
        description: 'custom desc',
        version: 1,
        steps: [
          {
            id: 'scan',
            name: '扫描问题',
            engine: 'codex',
            executor: 'codex-exec',
            mode: 'read-only',
            promptTemplate: '审计 {{projectName}}：{{task}}'
          }
        ]
      }),
      'utf8'
    )

    // Invalid custom JSON (codex-exec with agy engine)
    fs.writeFileSync(
      path.join(paths.workflowsDir, 'custom-bad-engine.json'),
      JSON.stringify({
        id: 'bad-engine',
        name: '错误配置',
        version: 1,
        steps: [
          {
            id: 's1',
            name: 'S1',
            engine: 'agy',
            executor: 'codex-exec',
            mode: 'read-only',
            promptTemplate: '{{task}}'
          }
        ]
      }),
      'utf8'
    )

    // Invalid custom JSON (forward/parallel reference)
    expect(() =>
      parseAndValidateWorkflowTemplate(
        JSON.stringify({
          id: 'bad-ref',
          name: '非法引用',
          version: 1,
          steps: [
            {
              id: 'a',
              name: 'A',
              engine: 'agy',
              mode: 'read-only',
              parallelGroup: 'g1',
              promptTemplate: '{{step:b}}'
            },
            {
              id: 'b',
              name: 'B',
              engine: 'codex',
              mode: 'read-only',
              parallelGroup: 'g1',
              promptTemplate: '{{task}}'
            }
          ]
        })
      )
    ).toThrow(/尚未前置完成/)

    // Invalid outputFileName traversal
    expect(() =>
      parseAndValidateWorkflowTemplate(
        JSON.stringify({
          id: 'bad-path',
          name: '非法路径',
          version: 1,
          steps: [
            {
              id: 'a',
              name: 'A',
              engine: 'agy',
              mode: 'read-only',
              outputFileName: '../evil.md',
              promptTemplate: '{{task}}'
            }
          ]
        })
      )
    ).toThrow()

    const loader = new WorkflowTemplateLoader(paths)
    const templates = loader.listTemplates()

    expect(templates.map((t) => t.id)).toContain('agy-impl-codex-review')
    expect(templates.map((t) => t.id)).toContain('dual-engine-architecture-compare')
    expect(templates.map((t) => t.id)).toContain('custom-audit')
    expect(templates.map((t) => t.id)).not.toContain('bad-engine')

    const reviewTpl = loader.getTemplate('agy-impl-codex-review')!
    expect(reviewTpl.builtin).toBe(true)
    expect(reviewTpl.steps[1].executor).toBe('codex-exec')
    expect(reviewTpl.steps[1].mode).toBe('read-only')

    const compareTpl = loader.getTemplate('dual-engine-architecture-compare')!
    expect(compareTpl.steps[0].parallelGroup).toBe('proposals')
    expect(compareTpl.steps[1].parallelGroup).toBe('proposals')
    expect(compareTpl.steps.every((s) => s.mode === 'read-only')).toBe(true)

    expect(loader.getLoadErrors()).toHaveLength(1)
    expect(loader.getLoadErrors()[0].message).toContain('codex-exec')
  })
})

describe('P2.1a WorkflowOrchestrator state machine', () => {
  function setupCoreFixtures() {
    const dataRoot = makeTempDir('patchbay-wf-data-')
    const projectDir = makeTempDir('patchbay-wf-repo-')
    fs.writeFileSync(path.join(projectDir, 'README.md'), '# Demo Project\n', 'utf8')

    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    const repo = new PatchbayRepository(db.db)
    const handoffs = new HandoffStore(paths)
    const templateLoader = new WorkflowTemplateLoader(paths)

    const project = repo.createProject({
      name: 'DemoRepo',
      rootPath: projectDir,
      vcsType: 'none',
      defaultEngine: 'agy'
    })
    const session = repo.createSession({
      projectId: project.id,
      title: '编排测试会话',
      engine: 'agy',
      mode: 'approve-edits'
    })

    return { dataRoot, projectDir, paths, db, repo, handoffs, templateLoader, project, session }
  }

  it('executes builtin "agy -> codex read-only review" end-to-end, records SQLite usage, and keeps repo spotless', async () => {
    const { projectDir, db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    const events: UnifiedEvent[] = []
    const codexArgsSeen: string[][] = []
    let codexPromptReceived = ''

    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'agy-t1' })
      callbacks.onEvent(params.sessionId, {
        type: 'text.delta',
        text: '已完成核心改动：新增了状态机与边界单测。'
      })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'agy-t1',
        stopReason: 'end_turn',
        usage: makeUsage('agy', 1000, 300, 200)
      })
    })
    const codexAdapterMock = createScriptedAdapter('codex', async () => {})

    const codexExec = new CodexExecAdapter((_cmd, args) => {
      codexArgsSeen.push(args)
      const proc = new MockChildProcess()
      proc.stdin.on('end', () => {
        codexPromptReceived = proc.stdinText
        proc.stdout.write(
          `${[
            JSON.stringify({ type: 'turn.started', turn_id: 'cx-t1' }),
            JSON.stringify({
              type: 'item.completed',
              item: { id: 'm1', type: 'agent_message', text: '只读审查通过：未发现 P0/P1 问题。' }
            }),
            JSON.stringify({
              type: 'turn.completed',
              usage: {
                input_tokens: 1500,
                cached_input_tokens: 500,
                cache_write_input_tokens: 0,
                output_tokens: 180,
                reasoning_output_tokens: 40
              }
            })
          ].join('\n')}\n`
        )
        proc.finish(0)
      })
      return proc
    })

    const orchestrator = new WorkflowOrchestrator({
      repo,
      handoffs,
      templateLoader,
      adapters: { agy: agyMock.adapter, codex: codexAdapterMock.adapter },
      codexExec,
      emitEvent: (_sid, ev) => events.push(ev)
    })

    const initial = await orchestrator.startWorkflow({
      sessionId: session.id,
      templateId: 'agy-impl-codex-review',
      taskPrompt: '实现编排器并保证只读审查安全'
    })
    expect(initial.status).toBe('running')

    const finalRun = (await orchestrator.waitForRun(initial.runId))!
    expect(finalRun.status).toBe('completed')
    expect(finalRun.steps).toHaveLength(2)
    expect(finalRun.steps[0].status).toBe('completed')
    expect(finalRun.steps[0].outputFileName).toBe(`step-01-implement-${finalRun.runId}-a1.md`)
    expect(finalRun.steps[1].status).toBe('completed')
    expect(finalRun.steps[1].outputFileName).toBe(`step-02-review-${finalRun.runId}-a1.md`)

    // Codex review step received upstream step-01 output and strict read-only sandbox flag
    expect(codexPromptReceived).toContain('已完成核心改动：新增了状态机与边界单测。')
    expect(codexArgsSeen[0]).toContain('--sandbox')
    expect(codexArgsSeen[0]).toContain('read-only')

    // Isolated adapter sub-session was closed after completion
    expect(agyMock.closedSessions).toHaveLength(1)
    expect(agyMock.closedSessions[0]).not.toBe(session.id)

    // Handoff files exist in isolated HandoffStore
    const handoffList = handoffs.list(session.id)
    expect(handoffList.map((f) => f.fileName).sort()).toEqual([
      `step-01-implement-${finalRun.runId}-a1.md`,
      `step-02-review-${finalRun.runId}-a1.md`
    ])
    expect(handoffs.read(session.id, `step-02-review-${finalRun.runId}-a1.md`).content).toContain(
      '只读审查通过：未发现 P0/P1 问题。'
    )
    // Usage records persisted for BOTH steps into SQLite
    const records = repo.listUsageRecords(session.id)
    expect(records).toHaveLength(2)
    expect(records.map((r) => r.engine)).toEqual(['agy', 'codex'])
    expect(records[0].totalTokens).toBe(1300)
    expect(records[1].totalTokens).toBe(1680)
    expect(records[1].cachedReadTokens).toBe(500)

    // Workflow events emitted
    const wfEvents = events.filter((e) => e.type === 'workflow.updated')
    expect(wfEvents.length).toBeGreaterThanOrEqual(5)

    // Invariant #1: ZERO temporary/handoff files written to business repository!
    expect(fs.readdirSync(projectDir)).toEqual(['README.md'])

    const firstDoc = handoffs.read(session.id, finalRun.steps[0].outputFileName!).content
    const second = await orchestrator.startWorkflow({ sessionId: session.id, templateId: finalRun.templateId, taskPrompt: 'second' })
    const rerun = (await orchestrator.waitForRun(second.runId))!
    expect(rerun.steps[0].outputFileName).not.toBe(finalRun.steps[0].outputFileName)
    expect(handoffs.read(session.id, finalRun.steps[0].outputFileName!).content).toBe(firstDoc)

    await orchestrator.dispose()
    db.close()
  })

  it('executes parallelGroup steps concurrently and feeds both outputs to synthesis step', async () => {
    const { db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    let activeParallel = 0
    let maxParallel = 0
    let synthesisPrompt = ''

    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      if (params.text.includes('AGY 独立方案')) {
        synthesisPrompt = params.text
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '融合结论：选方案 A+B' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 'syn',
          stopReason: 'end_turn'
        })
        return
      }
      activeParallel++
      maxParallel = Math.max(maxParallel, activeParallel)
      await new Promise((r) => setTimeout(r, 40))
      activeParallel--
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '方案A：轻量状态机' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'agy-prop',
        stopReason: 'end_turn'
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const codexExec = new CodexExecAdapter(() => {
      const proc = new MockChildProcess()
      proc.stdin.on('end', () => {
        activeParallel++
        maxParallel = Math.max(maxParallel, activeParallel)
        setTimeout(() => {
          activeParallel--
          proc.stdout.write(
            `${[
              JSON.stringify({
                type: 'item.completed',
                item: { id: 'c1', type: 'agent_message', text: '方案B：事件溯源状态机' }
              }),
              JSON.stringify({ type: 'turn.completed' })
            ].join('\n')}\n`
          )
          proc.finish(0)
        }, 40)
      })
      return proc
    })

    const orchestrator = new WorkflowOrchestrator({
      repo,
      handoffs,
      templateLoader,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      codexExec,
      emitEvent: () => {}
    })

    const run = await orchestrator.startWorkflow({
      sessionId: session.id,
      templateId: 'dual-engine-architecture-compare',
      taskPrompt: '对比任务调度架构'
    })
    const finalRun = (await orchestrator.waitForRun(run.runId))!

    expect(finalRun.status).toBe('completed')
    expect(maxParallel).toBe(2)
    expect(synthesisPrompt).toContain('方案A：轻量状态机')
    expect(synthesisPrompt).toContain('方案B：事件溯源状态机')

    await orchestrator.dispose()
    db.close()
  })

  it('R1-06 persists forced approval through local retries of remote auto steps', async () => {
    const { paths, db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    fs.writeFileSync(path.join(paths.workflowsDir, 'auto.json'), JSON.stringify({
      id: 'force-test', name: 'auto', version: 1, steps: [{ id: 'edit', name: 'edit', engine: 'agy', mode: 'auto', promptTemplate: '{{task}}' }]
    }))
    templateLoader.reload()
    const agent = createScriptedAdapter('agy', async (params, cb) => {
      expect(params.mode).toBe('approve-edits')
      cb.onEvent(params.sessionId, { type: 'approval.request', kind: 'file', requestId: 'ask', summary: 'approve?', rawPayload: {} })
      cb.onEvent(params.sessionId, { type: 'turn.completed', stopReason: 'ok', turnId: 'turn' })
    })
    const approval = vi.fn(() => 'deny' as const)
    const orchestrator = new WorkflowOrchestrator({ repo, handoffs, templateLoader, emitEvent: () => {},
      adapters: { agy: agent.adapter, codex: createScriptedAdapter('codex', async () => {}).adapter },
      codexExec: new CodexExecAdapter(), onApprovalRequest: approval })
    try {
      const run = await orchestrator.startWorkflow({ sessionId: session.id, taskPrompt: 'work', templateId: 'force-test', forceApproval: true })
      expect((await orchestrator.waitForRun(run.runId))?.status).toBe('completed')
      await orchestrator.retryStep(run.runId, 'edit')
      expect((await orchestrator.waitForRun(run.runId))?.forceApproval).toBe(true)
      expect(approval).toHaveBeenCalledTimes(2)
      expect(agent.approvalDecisions.map(d => d.decision)).toEqual(['deny', 'deny'])
      expect(agent.recordedModes.every(m => m.mode === 'approve-edits')).toBe(true)
    } finally { await orchestrator.dispose(); db.close() }
  })

  it('R1-06 does not launch a writable noninteractive exec without explicit approval', async () => {
    const { paths, db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    fs.writeFileSync(path.join(paths.workflowsDir, 'exec.json'), JSON.stringify({
      id: 'forced-exec', name: 'exec', version: 1, steps: [{ id: 'edit', name: 'edit', engine: 'codex',
        executor: 'codex-exec', mode: 'auto', promptTemplate: '{{task}}' }]
    }))
    templateLoader.reload()
    const codexExec = new CodexExecAdapter()
    const execute = vi.spyOn(codexExec, 'execute').mockResolvedValue({ text: 'done', thinking: '', warnings: [], threadId: null, turnId: 'fixture', exitCode: 0 })
    const approval = vi.fn<() => 'allow' | 'deny'>().mockReturnValueOnce('deny').mockReturnValueOnce('allow')
    const orchestrator = new WorkflowOrchestrator({ repo, handoffs, templateLoader, emitEvent: () => {},
      adapters: { agy: createScriptedAdapter('agy', async () => {}).adapter, codex: createScriptedAdapter('codex', async () => {}).adapter },
      codexExec, onApprovalRequest: approval })
    try {
      const run = await orchestrator.startWorkflow({ sessionId: session.id, taskPrompt: 'work', templateId: 'forced-exec', forceApproval: true })
      expect((await orchestrator.waitForRun(run.runId))?.status).toBe('failed')
      expect(execute).not.toHaveBeenCalled()
      await orchestrator.retryStep(run.runId, 'edit')
      expect((await orchestrator.waitForRun(run.runId))?.status).toBe('completed')
      expect(execute.mock.calls[0][0].mode).toBe('approve-edits')
    } finally { await orchestrator.dispose(); db.close() }
  })

  it('hard-enforces read-only mode lock at both adapter and approval interception layers', async () => {
    const { paths, db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    fs.writeFileSync(
      path.join(paths.workflowsDir, 'ro-guard.json'),
      JSON.stringify({
        id: 'ro-guard',
        name: '只读锁测试模板',
        version: 1,
        steps: [
          {
            id: 'ro-step',
            name: '只读审查步',
            engine: 'agy',
            executor: 'adapter',
            mode: 'read-only',
            promptTemplate: '检查 {{task}}'
          }
        ]
      }),
      'utf8'
    )
    templateLoader.reload()

    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, {
        type: 'approval.request',
        requestId: 'req-write-1',
        kind: 'file',
        summary: '尝试修改 src/secret.ts',
        rawPayload: {}
      })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: '已结束审查' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'ro-1',
        stopReason: 'end_turn'
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const orchestrator = new WorkflowOrchestrator({
      repo,
      handoffs,
      templateLoader,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      codexExec: new CodexExecAdapter(),
      emitEvent: () => {},
      // Even if a caller hook tries to allow, read-only MUST deny unconditionally!
      onApprovalRequest: () => 'allow'
    })

    const run = await orchestrator.startWorkflow({
      sessionId: session.id,
      templateId: 'ro-guard',
      taskPrompt: '安全核查'
    })
    const finalRun = (await orchestrator.waitForRun(run.runId))!

    expect(finalRun.status).toBe('completed')
    expect(agyMock.recordedModes.every((m) => m.mode === 'read-only')).toBe(true)
    expect(agyMock.approvalDecisions).toHaveLength(1)
    expect(agyMock.approvalDecisions[0].decision).toBe('deny')
    expect(finalRun.steps[0].warnings.some((w) => w.includes('只读编排步骤已硬拦截'))).toBe(true)

    await orchestrator.dispose()
    db.close()
  })

  it('halts downstream steps on failure and supports retrying failed step while reusing upstream handoff', async () => {
    const { db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    let agyRuns = 0
    let codexAttempt = 0
    let secondAttemptPrompt = ''

    const agyMock = createScriptedAdapter('agy', async (params, callbacks) => {
      agyRuns++
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'Step1 实现交接正文' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'agy-1',
        stopReason: 'end_turn'
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const codexExec = new CodexExecAdapter(() => {
      codexAttempt++
      const attempt = codexAttempt
      const proc = new MockChildProcess()
      proc.stdin.on('end', () => {
        if (attempt === 1) {
          proc.stderr.write('transient network failure\n')
          proc.finish(1)
          return
        }
        secondAttemptPrompt = proc.stdinText
        proc.stdout.write(
          `${[
            JSON.stringify({
              type: 'item.completed',
              item: { id: 'ok-1', type: 'agent_message', text: '重试后审查通过' }
            }),
            JSON.stringify({ type: 'turn.completed' })
          ].join('\n')}\n`
        )
        proc.finish(0)
      })
      return proc
    })

    const orchestrator = new WorkflowOrchestrator({
      repo,
      handoffs,
      templateLoader,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      codexExec,
      emitEvent: () => {}
    })

    const initial = await orchestrator.startWorkflow({
      sessionId: session.id,
      templateId: 'agy-impl-codex-review',
      taskPrompt: '测试失败与重试'
    })
    const failedRun = (await orchestrator.waitForRun(initial.runId))!
    expect(failedRun.status).toBe('failed')
    expect(failedRun.steps[0].status).toBe('completed')
    expect(failedRun.steps[1].status).toBe('failed')
    expect(agyRuns).toBe(1)

    // Retry ONLY step 2 ('review')
    await orchestrator.retryStep(initial.runId, 'review')
    const retriedRun = (await orchestrator.waitForRun(initial.runId))!

    expect(retriedRun.status).toBe('completed')
    expect(agyRuns).toBe(1) // Upstream step 1 was NOT re-executed
    expect(secondAttemptPrompt).toContain('Step1 实现交接正文')
    expect(retriedRun.steps[1].status).toBe('completed')

    await orchestrator.dispose()
    db.close()
  })

  it('marks downstream steps skipped when step 1 fails with continueOnError=false', async () => {
    const { db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    let codexCalled = false

    const agyMock = createScriptedAdapter('agy', async () => {
      throw new Error('模拟 Step 1 执行崩溃')
    })
    const codexMock = createScriptedAdapter('codex', async () => {})
    const codexExec = new CodexExecAdapter(() => {
      codexCalled = true
      return new MockChildProcess()
    })

    const orchestrator = new WorkflowOrchestrator({
      repo,
      handoffs,
      templateLoader,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      codexExec,
      emitEvent: () => {}
    })

    const initial = await orchestrator.startWorkflow({
      sessionId: session.id,
      templateId: 'agy-impl-codex-review',
      taskPrompt: '验证步骤 1 失败阻断后续'
    })
    const finalRun = (await orchestrator.waitForRun(initial.runId))!

    expect(finalRun.status).toBe('failed')
    expect(finalRun.error).toContain('模拟 Step 1 执行崩溃')
    expect(finalRun.steps[0].status).toBe('failed')
    expect(finalRun.steps[1].status).toBe('skipped')
    expect(codexCalled).toBe(false)
    await expect(orchestrator.retryStep(initial.runId, 'review')).rejects.toThrow(/先从.*implement/)
    expect(orchestrator.getRun(initial.runId)?.status).toBe('failed')

    await orchestrator.dispose()
    db.close()
  })

  it('enforces session busy mutual exclusion and aborts active workflow cleanly', async () => {
    const { db, repo, handoffs, templateLoader, session } = setupCoreFixtures()
    let sessionBusy = true
    const blocker: { resolve: (() => void) | null } = { resolve: null }

    const agyMock = createScriptedAdapter('agy', async () => {
      await new Promise<void>((resolve) => {
        blocker.resolve = resolve
      })
    })
    const codexMock = createScriptedAdapter('codex', async () => {})

    const orchestrator = new WorkflowOrchestrator({
      repo,
      handoffs,
      templateLoader,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      codexExec: new CodexExecAdapter(),
      emitEvent: () => {},
      isSessionBusy: () => sessionBusy
    })

    // Busy session guard rejects concurrent start
    await expect(
      orchestrator.startWorkflow({
        sessionId: session.id,
        templateId: 'agy-impl-codex-review',
        taskPrompt: '互斥拦截'
      })
    ).rejects.toThrow(/已有正在执行/)

    sessionBusy = false
    const run = await orchestrator.startWorkflow({
      sessionId: session.id,
      templateId: 'agy-impl-codex-review',
      taskPrompt: '可中止任务'
    })

    expect(orchestrator.hasActiveRun(session.id)).toBe(true)

    // Second concurrent workflow on same session is rejected
    await expect(
      orchestrator.startWorkflow({
        sessionId: session.id,
        templateId: 'agy-impl-codex-review',
        taskPrompt: '重复启动'
      })
    ).rejects.toThrow(/已有正在执行/)

    // Abort releases blocker & settles run as aborted with downstream skipped
    const abortPromise = orchestrator.abortWorkflow(run.runId)
    await new Promise((r) => setTimeout(r, 15))
    blocker.resolve?.()
    const abortedRun = await abortPromise

    expect(abortedRun.status).toBe('aborted')
    expect(abortedRun.steps[0].status).toBe('aborted')
    expect(abortedRun.steps[1].status).toBe('skipped')
    expect(agyMock.abortedSessions).toHaveLength(1)
    expect(orchestrator.hasActiveRun(session.id)).toBe(false)

    await orchestrator.dispose()
    db.close()
  })
})
