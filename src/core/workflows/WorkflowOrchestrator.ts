import crypto from 'node:crypto'
import type {
  EngineId,
  RateLimitInfo,
  UnifiedEvent,
  UnifiedMode,
  UnifiedUsage,
  WorkflowRunState,
  WorkflowStepExecutor,
  WorkflowStepRunState,
  WorkflowStepStatus
} from '@shared/events'
import type {
  Project,
  Session,
  WorkflowStepDefinition,
  WorkflowTemplate
} from '@shared/types'
import { CodexExecAdapter, CodexExecError } from '../adapters/codex/CodexExecAdapter'
import type { AgentAdapterCallbacks, IAgentAdapter } from '../adapters/types'
import type { PatchbayRepository } from '../db/repositories'
import {
  buildDefaultStepOutputFileName,
  type HandoffStore
} from '../handoff/HandoffStore'
import {
  groupStepsIntoBatches,
  type WorkflowTemplateLoader
} from './WorkflowTemplateLoader'

export interface WorkflowApprovalContext {
  runId: string
  sessionId: string
  stepId: string
  engine: EngineId
  requestId: string
  kind: 'file' | 'command' | 'other'
  summary: string
  rawPayload?: unknown
}

export interface WorkflowOrchestratorDeps {
  repo: PatchbayRepository
  handoffs: HandoffStore
  templateLoader: WorkflowTemplateLoader
  adapters: Record<EngineId, IAgentAdapter>
  codexExec: CodexExecAdapter
  emitEvent: (sessionId: string, event: UnifiedEvent) => void
  isSessionBusy?: (sessionId: string) => boolean
  onSessionStatusChange?: (
    sessionId: string,
    status: Session['status'],
    unread?: boolean
  ) => void
  onApprovalRequest?: (
    ctx: WorkflowApprovalContext
  ) => Promise<'allow' | 'deny'> | 'allow' | 'deny'
  onRateLimit?: (engine: EngineId, sessionId: string, rateLimit: RateLimitInfo) => void
}

export interface StartWorkflowInput {
  forceApproval?: boolean
  forbidTurbo?: boolean
  sessionId: string
  templateId: string
  taskPrompt: string
  maxTotalTokens?: number | null
  maxStepsExecuted?: number | null
}

interface ActiveRunControl {
  aborted: boolean
  abortController: AbortController
  activeAdapterSessions: Map<string, { engine: EngineId; stepSessionId: string }>
  activeCodexExecKeys: Set<string>
  completion: Promise<WorkflowRunState>
}

interface StepExecutionOutcome {
  stepId: string
  status: 'completed' | 'failed' | 'aborted'
  continueOnError: boolean
  error?: string
}

const STEP_REF_REGEX = /\{\{\s*step:([a-zA-Z0-9_-]+)\s*\}\}/g
const OUTPUT_PREVIEW_MAX_LEN = 320

function effectiveWorkflowStepMode(
  mode: UnifiedMode,
  forceApproval: boolean,
  forbidTurbo: boolean
): UnifiedMode {
  if (forceApproval && (mode === 'auto' || mode === 'turbo')) return 'approve-edits'
  if (forbidTurbo && mode === 'turbo') return 'auto'
  return mode
}

function cloneRunState(run: WorkflowRunState): WorkflowRunState {
  return {
    ...run,
    steps: run.steps.map((s) => ({
      ...s,
      warnings: [...s.warnings],
      usage: s.usage ? { ...s.usage } : undefined
    }))
  }
}

function isFailureStopReason(stopReason: string): boolean {
  const lower = stopReason.trim().toLowerCase()
  return (
    lower === 'failed' ||
    lower === 'error' ||
    lower === 'cancelled' ||
    lower === 'canceled' ||
    lower === 'interrupted'
  )
}

function resolveStepExecutor(step: WorkflowStepDefinition): WorkflowStepExecutor {
  return step.executor ?? 'adapter'
}

function resolveStepOutputFileName(step: WorkflowStepDefinition, index: number): string {
  return step.outputFileName?.trim() || buildDefaultStepOutputFileName(index, step.id)
}

function buildHandoffMarkdown(params: {
  template: WorkflowTemplate
  step: WorkflowStepDefinition
  runId: string
  durationMs: number
  body: string
  warnings: string[]
}): string {
  const lines = [
    `# ${params.step.name}`,
    '',
    `- 模板：${params.template.name} (\`${params.template.id}\`)`,
    `- 运行 ID：\`${params.runId}\``,
    `- 步骤 ID：\`${params.step.id}\``,
    `- 引擎 / 执行器：\`${params.step.engine}\` / \`${resolveStepExecutor(params.step)}\``,
    `- 权限模式：\`${params.step.mode}\``,
    `- 耗时：${params.durationMs}ms`,
    ''
  ]
  if (params.warnings.length > 0) {
    lines.push('## 运行告警', '')
    for (const w of params.warnings) {
      lines.push(`- ${w}`)
    }
    lines.push('')
  }
  lines.push('## 步骤输出', '', params.body.trim() || '*(无文本输出)*', '')
  return lines.join('\n')
}

function makePreview(text: string): string {
  const compact = text.trim()
  if (compact.length <= OUTPUT_PREVIEW_MAX_LEN) return compact
  return `${compact.slice(0, OUTPUT_PREVIEW_MAX_LEN)}…`
}

function resolveBudgetLimit(
  overrideValue: number | null | undefined,
  templateValue: number | null | undefined,
  label: string
): number | null {
  const raw = overrideValue !== undefined ? overrideValue : templateValue
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new Error(`${label}必须为正整数或留空（null）`)
  }
  return raw
}

function evaluateWorkflowBudgetExceeded(run: WorkflowRunState): string | null {
  const maxSteps = run.maxStepsExecuted
  const stepsExecuted = run.stepsExecuted ?? 0
  if (typeof maxSteps === 'number' && maxSteps > 0 && stepsExecuted >= maxSteps) {
    return `已达到累计执行步数上限（${stepsExecuted} / ${maxSteps} 步），已自动熔断并跳过后续步骤`
  }
  const maxTokens = run.maxTotalTokens
  const totalTokensUsed = run.totalTokensUsed ?? 0
  if (typeof maxTokens === 'number' && maxTokens > 0 && totalTokensUsed >= maxTokens) {
    return `已达到 Token 预算上限（${totalTokensUsed.toLocaleString()} / ${maxTokens.toLocaleString()} Tokens），已自动熔断并跳过后续步骤`
  }
  return null
}

/**
 * Pure Node.js declarative multi-step cross-agent workflow orchestrator.
 * - Executes serial steps and consecutive parallelGroup batches.
 * - Hard-enforces step-level mode locks (especially read-only) at both adapter and orchestrator layers.
 * - Isolates handoff artifacts strictly in %APPDATA%\patchbay\sessions\<id>\handoff\.
 * - Records every step's token usage into permanent SQLite `usage_records`.
 */
export class WorkflowOrchestrator {
  private readonly runs = new Map<string, WorkflowRunState>()
  private readonly templatesByRunId = new Map<string, WorkflowTemplate>()
  private readonly outputsByRunId = new Map<string, Map<string, string>>()
  private readonly attemptsByRunStep = new Map<string, number>()
  private readonly runsBySession = new Map<string, string[]>()
  private readonly activeRunBySession = new Map<string, string>()
  private readonly activeControls = new Map<string, ActiveRunControl>()
  private readonly forbidTurboRuns = new Set<string>()

  constructor(private readonly deps: WorkflowOrchestratorDeps) {}

  listTemplates(): WorkflowTemplate[] {
    return this.deps.templateLoader.listTemplates()
  }

  reloadTemplates(): WorkflowTemplate[] {
    return this.deps.templateLoader.reload()
  }

  hasActiveRun(sessionId: string): boolean {
    return this.activeRunBySession.has(sessionId)
  }

  getActiveRunCount(): number {
    return this.activeControls.size
  }

  listActiveSessionIds(): string[] {
    return [...this.activeRunBySession.keys()]
  }

  getRun(runId: string): WorkflowRunState | null {
    const run = this.runs.get(runId)
    return run ? cloneRunState(run) : null
  }

  listRuns(sessionId: string): WorkflowRunState[] {
    const ids = this.runsBySession.get(sessionId) ?? []
    const result: WorkflowRunState[] = []
    for (let i = ids.length - 1; i >= 0; i--) {
      const run = this.runs.get(ids[i])
      if (run) result.push(cloneRunState(run))
    }
    return result
  }

  async waitForRun(runId: string): Promise<WorkflowRunState | null> {
    const control = this.activeControls.get(runId)
    if (control) {
      return control.completion
    }
    return this.getRun(runId)
  }

  async startWorkflow(input: StartWorkflowInput): Promise<WorkflowRunState> {
    const taskPrompt = input.taskPrompt.trim()
    if (!taskPrompt) {
      throw new Error('编排任务指令不能为空')
    }

    const session = this.deps.repo.getSession(input.sessionId)
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`)
    }
    const project = this.deps.repo.getProject(session.projectId)
    if (!project) {
      throw new Error(`Project not found: ${session.projectId}`)
    }

    const template = this.deps.templateLoader.getTemplate(input.templateId)
    if (!template) {
      throw new Error(`Workflow template not found: ${input.templateId}`)
    }

    if (this.activeRunBySession.has(session.id) || this.deps.isSessionBusy?.(session.id)) {
      throw new Error('当前会话已有正在执行的回合、压缩或编排任务，请等待完成或先中止。')
    }

    const maxTotalTokens = resolveBudgetLimit(
      input.maxTotalTokens,
      template.maxTotalTokens,
      'Token 预算上限 (maxTotalTokens)'
    )
    const maxStepsExecuted = resolveBudgetLimit(
      input.maxStepsExecuted,
      template.maxStepsExecuted,
      '最大执行步数 (maxStepsExecuted)'
    )

    const runId = crypto.randomUUID()
    const now = Date.now()
    const forbidTurbo = input.forbidTurbo === true
    if (forbidTurbo) {
      this.forbidTurboRuns.add(runId)
    }
    const run: WorkflowRunState = {
      forceApproval: input.forceApproval === true,
      runId,
      sessionId: session.id,
      projectId: project.id,
      templateId: template.id,
      templateName: template.name,
      taskPrompt,
      status: 'running',
      startedAt: now,
      completedAt: null,
      maxTotalTokens,
      maxStepsExecuted,
      totalTokensUsed: 0,
      stepsExecuted: 0,
      budgetExceededReason: null,
      error: null,
      steps: template.steps.map((step) => ({
        stepId: step.id,
        name: step.name,
        engine: step.engine,
        executor: resolveStepExecutor(step),
        mode: effectiveWorkflowStepMode(step.mode, input.forceApproval === true, forbidTurbo),
        continueOnError: step.continueOnError,
        parallelGroup: step.parallelGroup ?? null,
        status: 'pending',
        startedAt: null,
        completedAt: null,
        durationMs: null,
        outputFileName: null,
        warnings: [],
        error: null
      }))
    }

    // Register synchronously before launching background execution to prevent races
    this.runs.set(runId, run)
    this.templatesByRunId.set(runId, template)
    this.outputsByRunId.set(runId, new Map())
    const sessionRuns = this.runsBySession.get(session.id) ?? []
    sessionRuns.push(runId)
    this.runsBySession.set(session.id, sessionRuns)
    this.activeRunBySession.set(session.id, runId)

    this.deps.onSessionStatusChange?.(session.id, 'running', false)
    this.emitWorkflowUpdated(run)

    this.launchExecution(run, template, project, 0)
    return cloneRunState(run)
  }

  async retryStep(
    runId: string,
    stepId: string,
    forceApproval = false,
    forbidTurbo = false
  ): Promise<WorkflowRunState> {
    const run = this.runs.get(runId)
    if (!run) {
      throw new Error(`Workflow run not found: ${runId}`)
    }
    const template = this.templatesByRunId.get(runId)
    if (!template) {
      throw new Error(`Workflow template snapshot missing for run: ${runId}`)
    }
    if (run.status === 'running' || this.activeControls.has(runId)) {
      throw new Error('编排任务正在运行中，请先等待结束或中止后再重试步骤。')
    }
    if (
      this.activeRunBySession.has(run.sessionId) ||
      this.deps.isSessionBusy?.(run.sessionId)
    ) {
      throw new Error('当前会话已有正在执行的任务，无法重试编排步骤。')
    }

    const session = this.deps.repo.getSession(run.sessionId)
    if (!session || session.projectId !== run.projectId) {
      throw new Error(`会话不存在或已删除，无法重试编排步骤：${run.sessionId}`)
    }
    const project = this.deps.repo.getProject(run.projectId)
    if (!project) {
      throw new Error(`Project not found: ${run.projectId}`)
    }

    const stepIndex = template.steps.findIndex((s) => s.id === stepId)
    if (stepIndex < 0) {
      throw new Error(`Workflow step not found: ${stepId}`)
    }

    const blocked = run.steps.slice(0, stepIndex).find(s => !s.continueOnError && s.status !== 'completed')
    if (blocked) throw new Error(`请先从未完成的必需上游步骤 ${blocked.stepId} 重试。`)
    if (forceApproval) run.forceApproval = true
    if (forbidTurbo) this.forbidTurboRuns.add(runId)

    // Reset target step and all downstream steps while preserving completed upstream outputs
    const outputs = this.outputsByRunId.get(runId) ?? new Map<string, string>()
    for (let i = stepIndex; i < run.steps.length; i++) {
      const s = run.steps[i]
      s.status = 'pending'
      s.startedAt = null
      s.completedAt = null
      s.durationMs = null
      s.outputFileName = null
      s.outputPreview = undefined
      s.usage = undefined
      s.warnings = []
      s.error = null
      outputs.delete(s.stepId)
    }

    run.status = 'running'
    run.completedAt = null
    run.budgetExceededReason = null
    run.error = null

    this.activeRunBySession.set(run.sessionId, runId)
    this.deps.onSessionStatusChange?.(run.sessionId, 'running', false)
    this.emitWorkflowUpdated(run, stepId, 'pending')

    this.launchExecution(run, template, project, stepIndex)
    return cloneRunState(run)
  }

  async abortWorkflow(runId: string): Promise<WorkflowRunState> {
    const run = this.runs.get(runId)
    if (!run) {
      throw new Error(`Workflow run not found: ${runId}`)
    }

    const control = this.activeControls.get(runId)
    if (!control) {
      return cloneRunState(run)
    }

    control.aborted = true
    control.abortController.abort()

    const cancelTasks: Promise<void>[] = []
    for (const key of control.activeCodexExecKeys) {
      cancelTasks.push(this.deps.codexExec.abort(key))
    }
    for (const { engine, stepSessionId } of control.activeAdapterSessions.values()) {
      const adapter = this.deps.adapters[engine]
      cancelTasks.push(
        (async () => {
          try {
            await adapter.abortTurn(stepSessionId)
          } catch {
            // ignore
          }
          try {
            await adapter.closeSession(stepSessionId)
          } catch {
            // ignore
          }
        })()
      )
    }
    await Promise.allSettled(cancelTasks)
    return control.completion
  }

  purgeSessionRuns(sessionId: string): void {
    const runIds = this.runsBySession.get(sessionId) ?? []
    for (const runId of runIds) {
      this.runs.delete(runId)
      this.templatesByRunId.delete(runId)
      this.outputsByRunId.delete(runId)
      this.forbidTurboRuns.delete(runId)
      for (const key of [...this.attemptsByRunStep.keys()]) {
        if (key.startsWith(`${runId}:`)) this.attemptsByRunStep.delete(key)
      }
    }
    this.runsBySession.delete(sessionId)
  }

  async dispose(): Promise<void> {
    const activeIds = [...this.activeControls.keys()]
    await Promise.allSettled(activeIds.map((id) => this.abortWorkflow(id)))
    await this.deps.codexExec.disposeAll()
  }

  private launchExecution(
    run: WorkflowRunState,
    template: WorkflowTemplate,
    project: Project,
    startIndex: number
  ): void {
    const abortController = new AbortController()
    const control: ActiveRunControl = {
      aborted: false,
      abortController,
      activeAdapterSessions: new Map(),
      activeCodexExecKeys: new Set(),
      completion: Promise.resolve(cloneRunState(run))
    }

    const completion = this.executeFromIndex(run, template, project, startIndex, control)
      .catch((err) => {
        run.status = control.aborted ? 'aborted' : 'failed'
        run.completedAt = Date.now()
        run.error = err instanceof Error ? err.message : String(err)
        this.emitWorkflowUpdated(run)
        return cloneRunState(run)
      })
      .finally(() => {
        this.activeControls.delete(run.runId)
        if (this.activeRunBySession.get(run.sessionId) === run.runId) {
          this.activeRunBySession.delete(run.sessionId)
        }
        const finalSessionStatus: Session['status'] =
          run.status === 'completed'
            ? 'completed-unread'
            : run.status === 'aborted'
              ? 'idle'
              : 'error'
        this.deps.onSessionStatusChange?.(
          run.sessionId,
          finalSessionStatus,
          run.status === 'completed'
        )
      })

    control.completion = completion
    this.activeControls.set(run.runId, control)
  }

  private async executeFromIndex(
    run: WorkflowRunState,
    template: WorkflowTemplate,
    project: Project,
    startIndex: number,
    control: ActiveRunControl
  ): Promise<WorkflowRunState> {
    const slice = template.steps.slice(startIndex)
    const batches = groupStepsIntoBatches(slice)
    let cursor = startIndex
    let haltedError: string | null = null
    let budgetExceededReason: string | null = null

    for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
      const batch = batches[batchIdx]
      if (control.aborted) {
        this.markRemainingSkipped(run, cursor)
        break
      }

      // Check cumulative budget/step circuit breaker before entering each subsequent batch
      if (batchIdx > 0) {
        const exceeded = evaluateWorkflowBudgetExceeded(run)
        if (exceeded) {
          budgetExceededReason = exceeded
          run.budgetExceededReason = exceeded
          this.markRemainingSkipped(run, cursor)
          break
        }
      }

      const indexedBatch = batch.map((step, offset) => ({
        step,
        index: cursor + offset
      }))
      cursor += batch.length

      const settled = await Promise.allSettled(
        indexedBatch.map(({ step, index }) =>
          this.executeSingleStep(run, template, project, step, index, control)
        )
      )
      const outcomes: StepExecutionOutcome[] = settled.map((res, idx) => {
        if (res.status === 'fulfilled') return res.value
        const { step } = indexedBatch[idx]
        return {
          stepId: step.id,
          status: control.aborted ? 'aborted' : 'failed',
          continueOnError: Boolean(step.continueOnError),
          error: res.reason instanceof Error ? res.reason.message : String(res.reason)
        }
      })

      if (control.aborted) {
        this.markRemainingSkipped(run, cursor)
        break
      }

      const blockingFailure = outcomes.find(
        (o) => o.status === 'failed' && !o.continueOnError
      )
      if (blockingFailure) {
        haltedError =
          blockingFailure.error ?? `步骤 ${blockingFailure.stepId} 执行失败，已中止后续步骤`
        this.markRemainingSkipped(run, cursor)
        break
      }
    }

    run.completedAt = Date.now()
    if (control.aborted) {
      run.status = 'aborted'
      run.error = '编排执行已被用户中止'
    } else if (budgetExceededReason) {
      run.status = 'aborted'
      run.budgetExceededReason = budgetExceededReason
      run.error = budgetExceededReason
    } else if (haltedError || run.steps.some(s => !s.continueOnError && s.status !== 'completed')) {
      run.status = 'failed'
      run.error = haltedError ?? '必需步骤未完成'
    } else {
      run.status = 'completed'
      run.budgetExceededReason = null
      run.error = null
    }

    this.emitWorkflowUpdated(run)
    return cloneRunState(run)
  }

  private markRemainingSkipped(run: WorkflowRunState, fromIndex: number): void {
    for (let i = fromIndex; i < run.steps.length; i++) {
      const s = run.steps[i]
      if (s.status === 'pending') {
        s.status = 'skipped'
        s.completedAt = Date.now()
        s.durationMs = 0
      }
    }
  }

  private renderPrompt(
    run: WorkflowRunState,
    project: Project,
    step: WorkflowStepDefinition,
    stepState: WorkflowStepRunState
  ): string {
    const outputs = this.outputsByRunId.get(run.runId) ?? new Map<string, string>()

    // Single-pass callback replacement avoids JS `$&` expansion and prevents re-parsing placeholders in user text
    return step.promptTemplate.replace(
      /\{\{\s*(task|projectName|step:([a-zA-Z0-9_-]+))\s*\}\}/g,
      (_full, token: string, refStepId?: string) => {
        if (token === 'task') return run.taskPrompt
        if (token === 'projectName') return project.name
        const targetStepId = refStepId ?? ''
        const cached = outputs.get(targetStepId)
        if (cached !== undefined) {
          return cached
        }
        // Fallback to HandoffStore if retrying a downstream step
        const prevStepState = run.steps.find((s) => s.stepId === targetStepId)
        if (prevStepState?.outputFileName) {
          try {
            const file = this.deps.handoffs.read(run.sessionId, prevStepState.outputFileName)
            outputs.set(targetStepId, file.content)
            return file.content
          } catch {
            // fall through to missing warning
          }
        }
        stepState.warnings.push(`前置步骤 ${targetStepId} 尚无可用交接输出`)
        return `[未找到前置步骤 ${targetStepId} 的交接输出]`
      }
    )
  }

  private async executeSingleStep(
    run: WorkflowRunState,
    template: WorkflowTemplate,
    project: Project,
    step: WorkflowStepDefinition,
    stepIndex: number,
    control: ActiveRunControl
  ): Promise<StepExecutionOutcome> {
    const stepState = run.steps[stepIndex]
    const resolvedStepMode = effectiveWorkflowStepMode(
      step.mode,
      run.forceApproval === true,
      this.forbidTurboRuns.has(run.runId)
    )
    if (resolvedStepMode !== step.mode) step = { ...step, mode: resolvedStepMode }
    stepState.mode = step.mode
    const executor = resolveStepExecutor(step)
    const attemptKey = `${run.runId}:${step.id}`
    const attempt = (this.attemptsByRunStep.get(attemptKey) ?? 0) + 1
    this.attemptsByRunStep.set(attemptKey, attempt)

    const startedAt = Date.now()
    stepState.status = 'running'
    stepState.startedAt = startedAt
    stepState.completedAt = null
    stepState.durationMs = null
    stepState.error = null
    this.emitWorkflowUpdated(run, step.id, 'running')

    const renderedPrompt = this.renderPrompt(run, project, step, stepState)
    const stem = resolveStepOutputFileName(step, stepIndex).replace(/\.md$/i, '')
    const fullSuffix = `-${run.runId}-a${attempt}.md`
    let outputFileName: string
    if (stem.length + fullSuffix.length <= 128) {
      outputFileName = `${stem}${fullSuffix}`
    } else {
      const stepHash = crypto.createHash('sha1').update(`${stepIndex}:${step.id}`).digest('hex').slice(0, 6)
      const compactSuffix = `-${stepHash}-${run.runId.slice(0, 8)}-a${attempt}.md`
      outputFileName = stem.slice(0, Math.max(1, 128 - compactSuffix.length)) + compactSuffix
    }

    let collectedText = ''
    let stepUsage: UnifiedUsage | undefined
    let stepStatus: 'completed' | 'failed' | 'aborted' = 'completed'
    let stepError: string | undefined

    try {
      if (executor === 'codex-exec') {
        if (step.engine !== 'codex') {
          throw new Error(`步骤 ${step.id} 配置错误：codex-exec 仅支持 codex 引擎`)
        }
        const execKey = `${run.runId}:${step.id}:${attempt}`
        control.activeCodexExecKeys.add(execKey)
        try {
          // Non-interactive exec cannot stop for individual tool approvals.
          if (run.forceApproval && step.mode !== 'read-only') {
            const decision = await this.deps.onApprovalRequest?.({
              runId: run.runId, sessionId: run.sessionId, stepId: step.id,
              engine: step.engine, requestId: crypto.randomUUID(), kind: 'command',
              summary: `允许以可写模式运行整个非交互步骤「${step.name}」？`
            })
            if (decision !== 'allow' || control.aborted) throw new Error('非交互步骤未获审批，已停止执行。')
          }
          const res = await this.deps.codexExec.execute(
            {
              runKey: execKey,
              sessionId: run.sessionId,
              cwd: project.rootPath,
              prompt: renderedPrompt,
              mode: step.mode,
              model: step.model ?? null,
              thoughtLevel: step.thoughtLevel ?? null,
              signal: control.abortController.signal
            },
            {
              onEvent: (_sid, event) => {
                if (event.type === 'warning') {
                  stepState.warnings.push(event.message)
                } else if (event.type === 'usage.updated') {
                  stepUsage = event.usage
                }
              }
            }
          )
          collectedText = res.text
          if (res.usage) {
            stepUsage = res.usage
          }
        } catch (err) {
          if (err instanceof CodexExecError) {
            collectedText = err.partialText
            if (err.usage) stepUsage = err.usage
            if (err.aborted || control.aborted) {
              stepStatus = 'aborted'
              stepError = err.message
            } else {
              stepStatus = 'failed'
              stepError = err.message
            }
          } else if (control.aborted) {
            stepStatus = 'aborted'
            stepError = err instanceof Error ? err.message : String(err)
          } else {
            stepStatus = 'failed'
            stepError = err instanceof Error ? err.message : String(err)
          }
        } finally {
          control.activeCodexExecKeys.delete(execKey)
        }
      } else {
        const adapter = this.deps.adapters[step.engine]
        if (!adapter) {
          throw new Error(`未找到引擎适配器：${step.engine}`)
        }
        const stepSessionId = `wf:${run.runId}:${step.id}:${attempt}`
        control.activeAdapterSessions.set(stepSessionId, {
          engine: step.engine,
          stepSessionId
        })

        const chunks: string[] = []
        let completedStopReason: string | null = null
        let lastAdapterError: string | null = null

        const callbacks: AgentAdapterCallbacks = {
          onEvent: (_sid, event) => {
            switch (event.type) {
              case 'session.meta':
                if (event.rateLimit) {
                  this.deps.onRateLimit?.(step.engine, run.sessionId, event.rateLimit)
                }
                break
              case 'text.delta':
                chunks.push(event.text)
                break
              case 'warning':
                stepState.warnings.push(event.message)
                break
              case 'usage.updated':
                stepUsage = event.usage
                break
              case 'turn.completed':
                completedStopReason = event.stopReason
                if (event.usage) stepUsage = event.usage
                break
              case 'error':
                lastAdapterError = event.message
                break
              case 'approval.request': {
                // Hard read-only lock at orchestrator layer (defense in depth)
                if (step.mode === 'read-only') {
                  stepState.warnings.push(
                    `只读编排步骤已硬拦截写入/命令审批请求：${event.summary}`
                  )
                  void adapter.respondApproval(stepSessionId, event.requestId, 'deny')
                  break
                }
                if (!run.forceApproval && (step.mode === 'auto' || step.mode === 'turbo')) {
                  void adapter.respondApproval(stepSessionId, event.requestId, 'allow')
                  break
                }
                if (this.deps.onApprovalRequest) {
                  void Promise.resolve(
                    this.deps.onApprovalRequest({
                      runId: run.runId,
                      sessionId: run.sessionId,
                      stepId: step.id,
                      engine: step.engine,
                      requestId: event.requestId,
                      kind: event.kind,
                      summary: event.summary,
                      rawPayload: event.rawPayload
                    })
                  )
                    .then((decision) => adapter.respondApproval(stepSessionId, event.requestId, decision))
                    .catch(() => adapter.respondApproval(stepSessionId, event.requestId, 'deny'))
                } else {
                  stepState.warnings.push(
                    `审批模式编排步骤未配置审批回调，已安全拒绝请求：${event.summary}`
                  )
                  void adapter.respondApproval(stepSessionId, event.requestId, 'deny')
                }
                break
              }
              default:
                break
            }
          }
        }

        try {
          await adapter.ensureSession(
            {
              sessionId: stepSessionId,
              cwd: project.rootPath,
              mode: step.mode,
              model: step.model ?? null
            },
            callbacks
          )
          // Explicitly enforce step mode lock on the underlying adapter
          await adapter.setMode(stepSessionId, step.mode)

          if (control.aborted) {
            stepStatus = 'aborted'
            stepError = '步骤执行前已被中止'
          } else {
            await adapter.sendPrompt(
              {
                sessionId: stepSessionId,
                cwd: project.rootPath,
                text: renderedPrompt,
                mode: step.mode,
                model: step.model ?? null,
                thoughtLevel: step.thoughtLevel ?? null
              },
              callbacks
            )

            collectedText = chunks.join('').trim()
            if (control.aborted) {
              stepStatus = 'aborted'
              stepError = '步骤执行已被中止'
            } else if (completedStopReason && isFailureStopReason(completedStopReason)) {
              stepStatus = 'failed'
              stepError =
                lastAdapterError ??
                `步骤 ${step.id} 以异常状态结束 (${completedStopReason})`
            } else if (lastAdapterError && !completedStopReason) {
              stepStatus = 'failed'
              stepError = lastAdapterError
            }
          }
        } catch (err) {
          collectedText = chunks.join('').trim()
          if (control.aborted) {
            stepStatus = 'aborted'
            stepError = err instanceof Error ? err.message : String(err)
          } else {
            stepStatus = 'failed'
            stepError = err instanceof Error ? err.message : String(err)
          }
        } finally {
          control.activeAdapterSessions.delete(stepSessionId)
          try {
            await adapter.closeSession(stepSessionId)
          } catch {
            // ignore cleanup errors
          }
        }
      }
    } catch (err) {
      stepStatus = control.aborted ? 'aborted' : 'failed'
      stepError = err instanceof Error ? err.message : String(err)
    }

    const completedAt = Date.now()
    const durationMs = Math.max(0, completedAt - startedAt)

    stepState.completedAt = completedAt
    stepState.durationMs = durationMs
    stepState.status = stepStatus
    stepState.usage = stepUsage
    stepState.error = stepError ?? null

    // Accumulate executed steps and token usage across initial runs and step retries
    run.stepsExecuted = (run.stepsExecuted ?? 0) + 1
    if (stepUsage) {
      const stepTokens =
        typeof stepUsage.totalTokens === 'number' && Number.isFinite(stepUsage.totalTokens)
          ? Math.max(0, stepUsage.totalTokens)
          : Math.max(0, stepUsage.inputTokens) + Math.max(0, stepUsage.outputTokens)
      run.totalTokensUsed = (run.totalTokensUsed ?? 0) + stepTokens
    }

    // Record step token usage into permanent SQLite usage_records ledger (never abort sibling parallel steps)
    if (stepUsage) {
      try {
        this.deps.repo.insertUsageRecord({
          sessionId: run.sessionId,
          projectId: run.projectId,
          engine: step.engine,
          model: step.model ?? null,
          turnId: `wf:${run.runId}:${step.id}:${attempt}`,
          inputTokens: stepUsage.inputTokens,
          outputTokens: stepUsage.outputTokens,
          cachedReadTokens: stepUsage.cachedReadTokens,
          cachedWriteTokens: stepUsage.cachedWriteTokens,
          reasoningTokens: stepUsage.reasoningTokens,
          totalTokens: stepUsage.totalTokens,
          contextUsed: stepUsage.contextUsed ?? null,
          contextWindow: stepUsage.contextWindow ?? null,
          durationMs
        })
      } catch (err) {
        stepStatus = 'failed'
        stepError = `写入用量记录失败：${err instanceof Error ? err.message : String(err)}`
        stepState.status = stepStatus
        stepState.error = stepError
      }
    }

    // Persist handoff Markdown solely inside isolated %APPDATA%\patchbay\sessions\<id>\handoff\
    if (stepStatus === 'completed' || (step.continueOnError && collectedText.length > 0)) {
      try {
        const markdown = buildHandoffMarkdown({
          template,
          step,
          runId: run.runId,
          durationMs,
          body: collectedText,
          warnings: stepState.warnings
        })
        let targetName = outputFileName
        let meta
        try {
          meta = this.deps.handoffs.write(run.sessionId, targetName, markdown, { exclusive: true })
        } catch (writeErr) {
          if ((writeErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
            const uniqueSuffix = `-${crypto.randomUUID().slice(0, 6)}.md`
            targetName = targetName.replace(/\.md$/i, '').slice(0, Math.max(1, 128 - uniqueSuffix.length)) + uniqueSuffix
            meta = this.deps.handoffs.write(run.sessionId, targetName, markdown, { exclusive: true })
          } else {
            throw writeErr
          }
        }
        stepState.outputFileName = meta.fileName
        stepState.outputPreview = makePreview(collectedText)
        this.outputsByRunId.get(run.runId)?.set(step.id, collectedText || markdown)
      } catch (err) {
        stepStatus = 'failed'
        stepError = `写入交接文档失败：${err instanceof Error ? err.message : String(err)}`
        stepState.status = stepStatus
        stepState.error = stepError
      }
    }

    this.emitWorkflowUpdated(run, step.id, stepStatus)

    return {
      stepId: step.id,
      status: stepStatus,
      continueOnError: Boolean(step.continueOnError),
      error: stepError
    }
  }

  private emitWorkflowUpdated(
    run: WorkflowRunState,
    stepId?: string,
    stepStatus?: WorkflowStepStatus
  ): void {
    this.deps.emitEvent(run.sessionId, {
      type: 'workflow.updated',
      runId: run.runId,
      status: run.status,
      stepId,
      stepStatus,
      run: cloneRunState(run)
    })
  }
}
