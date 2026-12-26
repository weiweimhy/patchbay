import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { EngineId, UnifiedMode } from '@shared/events'
import type {
  ChatMessage,
  CreateWorktreeInput,
  Project,
  RunbookCheckPresetId,
  RunbookCheckResult,
  RunbookRunRecord,
  RunbookStepRunRecord,
  RunbookTemplate,
  SaveRunbookInput,
  Session,
  SessionOrchestrationMeta,
  SessionUsageSummary,
  SessionWorktreeBindingInput,
  StartRunbookRunInput,
  WorktreeInfo
} from '@shared/types'
import type { HandoffStore } from '../handoff/HandoffStore'
import type { PatchbayPaths } from '../paths'
import { runBoundedCommand, type BoundedCommandHandle } from '../utils/runBoundedCommand'
import { normalizeWorktreePathKey } from '../vcs/GitWorktreeService'
import {
  BUILTIN_RUNBOOK_TEMPLATES,
  clampRunbookPostCheckPreset,
  clampRunbookStepMode,
  isBuiltinRunbookId,
  MAX_CONCURRENT_RUNBOOKS,
  MAX_RUNBOOK_HISTORY,
  normalizeRunbookGuardrails,
  renderRunbookStepPrompt,
  RUNBOOK_CHECK_PRESETS,
  sanitizeCustomRunbookId,
  validateAndNormalizeRunbookInput
} from './builtinRunbooks'

export interface RunbookCheckRunner {
  (params: {
    preset: RunbookCheckPresetId
    cwd: string
    signal: AbortSignal
    timeoutMs?: number
    onSpawn?: (handle: BoundedCommandHandle) => void
  }): Promise<RunbookCheckResult>
}

export interface RunbookServiceDeps {
  paths: PatchbayPaths
  repo: {
    getProject(id: string): Project | null
    getSession(id: string): Session | null
    getSessionUsageSummary(sessionId: string): SessionUsageSummary
  }
  createSession(input: {
    projectId: string
    title?: string
    engine?: EngineId
    model?: string | null
    mode?: UnifiedMode
    worktree?: SessionWorktreeBindingInput | null
  }): Session | Promise<Session>
  sendPrompt(input: {
    sessionId: string
    text: string
    mode?: UnifiedMode
    model?: string | null
  }): Promise<void>
  readSessionMessages(sessionId: string): ChatMessage[]
  handoffs: Pick<HandoffStore, 'write'>
  recordOrchestrationDispatch(sessionId: string, meta: SessionOrchestrationMeta): void
  listWorktrees(
    projectId: string,
    options?: { includeStatus?: boolean }
  ): Promise<WorktreeInfo[]>
  createWorktree(projectId: string, input?: CreateWorktreeInput): Promise<WorktreeInfo>
  resolveSessionWorkRoot?: (session: Session, project: Project) => Promise<string>
  abortOrchestrationSubtree(rootSessionId: string): Promise<unknown>
  abortTurn(sessionId: string): Promise<void>
  isDeletingProject?: (projectId: string) => boolean
  isDeletingSession?: (sessionId: string) => boolean
  isWorktreeRemoving?: (worktreePath: string | null | undefined) => boolean
  isRestoringBackup?: () => boolean
  runCheckCommand?: RunbookCheckRunner
  now?: () => number
}

interface StartingRunReservation {
  projectId: string
  worktreeKey: string | null
}

interface ActiveRunControl {
  projectId: string
  worktreeKey: string | null
  cancelled: boolean
  cancelReason: string | null
  deletedTargetReason: string | null
  budgetExceededReason: string | null
  abortController: AbortController
  currentSessionId: string | null
  activeCheckHandle: BoundedCommandHandle | null
  sessionIds: Set<string>
  deadlineTimer: NodeJS.Timeout | null
  abortInFlight: Promise<void> | null
  promise: Promise<void>
}

const MAX_CHECK_OUTPUT_TAIL_CHARS = 4_000
const MAX_SUMMARY_PREVIEW_CHARS = 1_600
const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))
const WIN_RENAME_RETRY_MS = [10, 25, 50] as const

function atomicWriteJsonSync(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  try {
    let lastErr: unknown = null
    for (let attempt = 0; attempt <= WIN_RENAME_RETRY_MS.length; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath)
        return
      } catch (err) {
        lastErr = err
        const code = (err as NodeJS.ErrnoException)?.code
        const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
        if (!retryable || attempt >= WIN_RENAME_RETRY_MS.length) {
          throw err
        }
        try {
          Atomics.wait(SYNC_SLEEP_BUF, 0, 0, WIN_RENAME_RETRY_MS[attempt]!)
        } catch {
          // ignore if Atomics.wait is disallowed
        }
      }
    }
    throw lastErr
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // ignore temp cleanup failure
    }
    throw err
  }
}

const ALLOWED_CHECK_ENV_EXACT = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SYSTEMDRIVE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PROGRAMDATA',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'CI',
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NPM_CONFIG_REGISTRY',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_PREFIX',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY'
])

const SENSITIVE_CHECK_ENV_RE =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|AUTH|_KEY$)/i

/**
 * Builds a minimal, host-credential-stripped environment for deterministic Runbook
 * post-check subprocesses so arbitrary repo scripts cannot harvest ambient tokens/keys.
 */
export function buildSanitizedCheckEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (SENSITIVE_CHECK_ENV_RE.test(upper)) continue
    if (ALLOWED_CHECK_ENV_EXACT.has(upper)) {
      sanitized[key] = value
    }
  }
  return sanitized
}

function defaultRunCheckCommand(params: {
  preset: RunbookCheckPresetId
  cwd: string
  signal: AbortSignal
  timeoutMs?: number
  onSpawn?: (handle: BoundedCommandHandle) => void
}): Promise<RunbookCheckResult> {
  const spec = RUNBOOK_CHECK_PRESETS[params.preset]
  if (!spec || !spec.command) {
    return Promise.resolve({
      preset: params.preset,
      ok: true,
      exitCode: 0,
      durationMs: 0,
      outputTail: ''
    })
  }
  const startedAt = Date.now()
  const effectiveTimeoutMs =
    typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.max(1_000, Math.min(spec.timeoutMs, Math.floor(params.timeoutMs)))
      : spec.timeoutMs
  return runBoundedCommand(spec.command, [...spec.args], {
    cwd: params.cwd,
    env: buildSanitizedCheckEnv(),
    timeoutMs: effectiveTimeoutMs,
    maxStdoutBytes: 512 * 1024,
    maxStderrBytes: 256 * 1024,
    signal: params.signal,
    ...(params.onSpawn ? { onSpawn: params.onSpawn } : {})
  }).then((res) => {
    const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n')
    const outputTail =
      combined.length > MAX_CHECK_OUTPUT_TAIL_CHARS
        ? combined.slice(-MAX_CHECK_OUTPUT_TAIL_CHARS)
        : combined
    return {
      preset: params.preset,
      ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
      exitCode: res.exitCode,
      durationMs: Math.max(0, Date.now() - startedAt),
      outputTail: res.timedOut ? `${outputTail}\n[Timed out]` : outputTail
    }
  })
}

function extractAssistantSummary(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role === 'assistant' && msg.content.trim()) {
      const text = msg.content.trim()
      return text.length > MAX_SUMMARY_PREVIEW_CHARS
        ? `${text.slice(0, MAX_SUMMARY_PREVIEW_CHARS)}\n…（已截断）`
        : text
    }
  }
  return '（该步骤未产生文本回复）'
}

/**
 * Local structured Runbook template & execution engine (zero SQLite schema migrations,
 * zero Electron imports, 100% isolated inside `%APPDATA%\patchbay\`).
 */
export class RunbookService {
  private readonly nowFn: () => number
  private readonly checkRunner: RunbookCheckRunner
  private readonly runs = new Map<string, RunbookRunRecord>()
  private readonly activeRuns = new Map<string, ActiveRunControl>()
  private readonly startingReservations = new Map<string, StartingRunReservation>()
  private readonly activeStepModeCeilings = new Map<string, UnifiedMode>()
  private readonly pendingDisposePromises = new Set<Promise<void>>()
  private disposed = false

  constructor(private readonly deps: RunbookServiceDeps) {
    this.nowFn = deps.now ?? (() => Date.now())
    this.checkRunner = deps.runCheckCommand ?? defaultRunCheckCommand
    this.loadAndReconcileRuns()
  }

  // ---------------- Template CRUD (Isolated in %APPDATA%\patchbay\workflows\) ----------------

  listRunbooks(): RunbookTemplate[] {
    const builtins = BUILTIN_RUNBOOK_TEMPLATES.map((t) => structuredClone(t))
    const custom: RunbookTemplate[] = []
    try {
      if (fs.existsSync(this.deps.paths.workflowsDir)) {
        const entries = fs.readdirSync(this.deps.paths.workflowsDir, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
          const full = path.join(this.deps.paths.workflowsDir, entry.name)
          try {
            const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as Partial<SaveRunbookInput> & {
              createdAt?: number
              updatedAt?: number
            }
            const normalized = validateAndNormalizeRunbookInput(
              {
                id: parsed.id ?? entry.name.replace(/\.json$/i, ''),
                name: parsed.name ?? '',
                description: parsed.description ?? '',
                worktreeStrategy: parsed.worktreeStrategy ?? 'create-isolated',
                steps: parsed.steps ?? [],
                guardrails: parsed.guardrails
              },
              typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
                ? parsed.updatedAt
                : this.nowFn(),
              typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)
                ? parsed.createdAt
                : undefined
            )
            custom.push(normalized)
          } catch {
            // Skip malformed template files without breaking listing
          }
        }
      }
    } catch {
      // Ignore missing/unreadable workflowsDir
    }
    custom.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    return [...builtins, ...custom]
  }

  getRunbook(id: string): RunbookTemplate | null {
    const trimmed = id.trim()
    if (!trimmed) return null
    const all = this.listRunbooks()
    const exact = all.find((t) => t.id === trimmed)
    if (exact) return exact
    if (process.platform === 'win32') {
      const lower = trimmed.toLowerCase()
      return all.find((t) => t.id.toLowerCase() === lower) ?? null
    }
    return null
  }

  saveRunbook(input: SaveRunbookInput): RunbookTemplate {
    const now = this.nowFn()
    let existingCreatedAt: number | undefined
    if (input.id?.trim()) {
      const candidateId = sanitizeCustomRunbookId(input.id)
      const existing = this.getRunbook(candidateId)
      if (existing && !existing.builtin) {
        existingCreatedAt = existing.createdAt
      }
    }
    const normalized = validateAndNormalizeRunbookInput(input, now, existingCreatedAt)
    const destPath = path.join(this.deps.paths.workflowsDir, `${normalized.id}.json`)
    atomicWriteJsonSync(destPath, normalized)
    return structuredClone(normalized)
  }

  deleteRunbook(id: string): void {
    const trimmed = id.trim()
    if (!trimmed) throw new Error('Missing required parameter: id')
    if (isBuiltinRunbookId(trimmed) || trimmed.toLowerCase().startsWith('builtin-')) {
      throw new Error('内置 Runbook 模板不可删除。')
    }
    const safeId = sanitizeCustomRunbookId(trimmed)
    const filePath = path.join(this.deps.paths.workflowsDir, `${safeId}.json`)
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
    }
  }

  // ---------------- Run History & Execution ----------------

  listRunbookRuns(projectId?: string | null): RunbookRunRecord[] {
    const filterProjectId =
      typeof projectId === 'string' && projectId.trim() ? projectId.trim() : null
    return [...this.runs.values()]
      .filter((r) => (filterProjectId ? r.projectId === filterProjectId : true))
      .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
      .map((r) => structuredClone(r))
  }

  getRunbookRun(runId: string): RunbookRunRecord | null {
    if (typeof runId !== 'string' || !runId.trim()) return null
    const found = this.runs.get(runId.trim())
    return found ? structuredClone(found) : null
  }

  async waitForRunCompletion(runId: string): Promise<RunbookRunRecord | null> {
    const active = this.activeRuns.get(runId)
    if (active) {
      await active.promise.catch(() => {})
    }
    return this.getRunbookRun(runId)
  }

  async startRunbookRun(input: StartRunbookRunInput): Promise<RunbookRunRecord> {
    if (this.disposed) {
      throw new Error('Runbook 引擎已关闭，无法启动新任务。')
    }
    if (this.deps.isRestoringBackup?.()) {
      throw new Error('正在执行备份还原，暂不能启动新 Runbook。')
    }
    if (this.activeRuns.size + this.startingReservations.size >= MAX_CONCURRENT_RUNBOOKS) {
      throw new Error(`同时运行的 Runbook 数量已达上限（${MAX_CONCURRENT_RUNBOOKS}），请先等待或中止后再启动。`)
    }
    if (!input || typeof input !== 'object') {
      throw new Error('Runbook 启动参数无效。')
    }
    const templateId = typeof input.templateId === 'string' ? input.templateId.trim() : ''
    const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
    if (!templateId) throw new Error('Missing required parameter: templateId')
    if (!projectId) throw new Error('Missing required parameter: projectId')

    const template = this.getRunbook(templateId)
    if (!template) throw new Error(`Runbook 模板不存在：${templateId}`)
    const project = this.deps.repo.getProject(projectId)
    if (!project) throw new Error(`项目不存在：${projectId}`)
    if (this.deps.isDeletingProject?.(project.id)) {
      throw new Error(`项目「${project.name}」正在删除中，无法启动 Runbook。`)
    }

    const strategy = input.worktreeStrategy ?? template.worktreeStrategy
    if (
      strategy !== 'create-isolated' &&
      strategy !== 'main-read-only' &&
      strategy !== 'existing-worktree'
    ) {
      throw new Error(`不支持的 Worktree 策略：${String(strategy)}`)
    }

    const guardrails = normalizeRunbookGuardrails({
      maxDurationMs: input.maxDurationMs ?? template.guardrails.maxDurationMs,
      maxTotalTokens:
        input.maxTotalTokens !== undefined ? input.maxTotalTokens : template.guardrails.maxTotalTokens
    })

    // Register starting reservation synchronously BEFORE the first `await` so concurrent
    // backup restore, project relocate, or worktree removal observes this launch immediately.
    const reservationId = crypto.randomUUID()
    const initialRequestedWtKey =
      strategy === 'existing-worktree' && typeof input.worktreePath === 'string' && input.worktreePath.trim()
        ? normalizeWorktreePathKey(input.worktreePath.trim()) || null
        : null
    const reservation: StartingRunReservation = {
      projectId: project.id,
      worktreeKey: initialRequestedWtKey
    }
    this.startingReservations.set(reservationId, reservation)

    try {
      // Resolve / provision isolated worktree BEFORE launching step 1
      let resolvedWorktreePath: string | null = null
      let resolvedWorktreeBranch: string | null = null

      if (strategy === 'create-isolated') {
        if (project.vcsType !== 'git') {
          throw new Error(
            `项目「${project.name}」不是 Git 仓库（VCS=${project.vcsType}），无法按 create-isolated 策略创建隔离 Worktree；请改选 main-read-only 策略。`
          )
        }
        const suffix = crypto.randomBytes(2).toString('hex')
        const slug = `runbook-${template.id.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 22)}-${this.nowFn().toString(36)}-${suffix}`
        const createdWt = await this.deps.createWorktree(project.id, {
          ...(input.worktreeBranch?.trim()
            ? { branch: input.worktreeBranch.trim() }
            : { slug })
        })
        resolvedWorktreePath = createdWt.path
        resolvedWorktreeBranch = createdWt.branch ?? null
        reservation.worktreeKey = normalizeWorktreePathKey(createdWt.path) || null
      } else if (strategy === 'existing-worktree') {
        if (project.vcsType !== 'git') {
          throw new Error(`项目「${project.name}」不是 Git 仓库，不支持 existing-worktree 策略。`)
        }
        const requestedPath = input.worktreePath?.trim()
        if (!requestedPath) {
          throw new Error('existing-worktree 策略必须指定 worktreePath。')
        }
        if (this.deps.isWorktreeRemoving?.(requestedPath)) {
          throw new Error(`目标 Worktree 正在移除中，无法启动 Runbook：${requestedPath}`)
        }
        const worktrees = await this.deps.listWorktrees(project.id, { includeStatus: false })
        const requestedKey = normalizeWorktreePathKey(requestedPath)
        const mainRootKey = normalizeWorktreePathKey(project.rootPath)
        const matched = worktrees.find((w) => normalizeWorktreePathKey(w.path) === requestedKey)
        if (!matched || matched.missing) {
          throw new Error(`目标 Worktree 不存在或未注册：${requestedPath}`)
        }
        if (
          matched.isMain ||
          matched.bare ||
          normalizeWorktreePathKey(matched.path) === mainRootKey
        ) {
          throw new Error(
            'existing-worktree 策略禁止直接绑定主仓库或 bare Worktree，请选择隔离 Worktree 或改用 main-read-only。'
          )
        }
        if (this.deps.isWorktreeRemoving?.(matched.path)) {
          throw new Error(`目标 Worktree 正在移除中，无法启动 Runbook：${matched.path}`)
        }
        resolvedWorktreePath = matched.path
        resolvedWorktreeBranch = matched.branch ?? null
        reservation.worktreeKey = normalizeWorktreePathKey(matched.path) || null
      }

      if (
        this.disposed ||
        this.deps.isRestoringBackup?.() ||
        this.deps.isDeletingProject?.(project.id) ||
        !this.deps.repo.getProject(project.id)
      ) {
        throw new Error('Runbook 引擎已关闭、正在还原备份或项目正在删除，取消启动。')
      }

      const now = this.nowFn()
      const runId = `rbrun-${crypto.randomUUID()}`
      const userGoal =
        typeof input.userGoal === 'string' && input.userGoal.trim()
          ? input.userGoal.trim().slice(0, 4_000)
          : null

      const stepRecords: RunbookStepRunRecord[] = template.steps.map((step) => ({
        stepId: step.id,
        title: step.title,
        engine: step.engine,
        effectiveMode: clampRunbookStepMode(step.mode, strategy),
        status: 'pending',
        sessionId: null,
        handoffFileName: null,
        startedAt: null,
        completedAt: null,
        tokensUsed: 0,
        summaryPreview: null,
        checkResult: null,
        error: null
      }))

      const record: RunbookRunRecord = {
        id: runId,
        templateId: template.id,
        templateName: template.name,
        projectId: project.id,
        projectName: project.name,
        worktreeStrategy: strategy,
        worktreePath: resolvedWorktreePath,
        worktreeBranch: resolvedWorktreeBranch,
        userGoal,
        orchestrationRootId: null,
        status: 'running',
        startedAt: now,
        updatedAt: now,
        completedAt: null,
        totalTokensUsed: 0,
        maxDurationMs: guardrails.maxDurationMs,
        maxTotalTokens: guardrails.maxTotalTokens,
        stopReason: null,
        steps: stepRecords
      }

      const control: ActiveRunControl = {
        projectId: project.id,
        worktreeKey: resolvedWorktreePath ? normalizeWorktreePathKey(resolvedWorktreePath) || null : null,
        cancelled: false,
        cancelReason: null,
        deletedTargetReason: null,
        budgetExceededReason: null,
        abortController: new AbortController(),
        currentSessionId: null,
        activeCheckHandle: null,
        sessionIds: new Set<string>(),
        deadlineTimer: null,
        abortInFlight: null,
        promise: Promise.resolve()
      }
      this.runs.set(runId, record)
      this.activeRuns.set(runId, control)
      this.persistRuns()

      control.promise = this.executeRunLoop(record, template, project, control).finally(() => {
        if (control.deadlineTimer) {
          clearTimeout(control.deadlineTimer)
          control.deadlineTimer = null
        }
        control.activeCheckHandle = null
        this.activeRuns.delete(runId)
      })

      return structuredClone(record)
    } finally {
      this.startingReservations.delete(reservationId)
    }
  }

  async cancelRunbookRun(runId: string): Promise<RunbookRunRecord> {
    const trimmed = runId.trim()
    const record = this.runs.get(trimmed)
    if (!record) throw new Error(`Runbook 运行记录不存在：${trimmed}`)

    const active = this.activeRuns.get(trimmed)
    if (active) {
      active.cancelled = true
      active.cancelReason = active.cancelReason ?? '用户手动中止'
      active.abortController.abort()
      await this.abortActiveRunSessions(record, active)
      await active.promise.catch(() => {})
    } else if (record.status === 'running') {
      const now = this.nowFn()
      record.status = 'cancelled'
      record.completedAt = now
      record.updatedAt = now
      record.stopReason = '用户手动中止'
      for (const step of record.steps) {
        if (step.status === 'running' || step.status === 'pending') {
          step.status = 'cancelled'
          step.completedAt = now
        }
      }
      this.persistRuns()
    }

    return structuredClone(record)
  }

  /**
   * Called by PatchbayCore when a single session's turn is aborted/force-stopped from ChatPane.
   * Only cancels an active Runbook if `sessionId` is its currently executing step session (stopping
   * an already-finished historical step must NOT cancel a later active step or disarm its watchdog).
   */
  notifyExternalTurnAbort(sessionId: string, reason?: string): void {
    if (!sessionId || this.activeRuns.size === 0) return
    for (const [, control] of this.activeRuns) {
      if (control.budgetExceededReason || control.currentSessionId !== sessionId) continue
      control.cancelled = true
      control.cancelReason = control.cancelReason ?? reason ?? '步骤会话回合已被外部中止'
      control.abortController.abort()
    }
  }

  /**
   * Called by OrchestrationTopologyService when a user stops a subtree externally,
   * ensuring any owning Runbook stops cleanly (including running post-checks and any
   * currently active step even if that step was not inside the aborted subtree slice).
   */
  notifyExternalSubtreeAbort(sessionIds: readonly string[], reason?: string): void {
    if (sessionIds.length === 0 || this.activeRuns.size === 0) return
    const targetSet = new Set(sessionIds)
    for (const [runId, control] of this.activeRuns) {
      if (control.budgetExceededReason) continue
      const rec = this.runs.get(runId)
      const hitsCurrent = control.currentSessionId !== null && targetSet.has(control.currentSessionId)
      const hitsRoot =
        rec?.orchestrationRootId !== null &&
        rec?.orchestrationRootId !== undefined &&
        targetSet.has(rec.orchestrationRootId)
      if (!hitsCurrent && !hitsRoot) continue
      control.cancelled = true
      control.cancelReason = control.cancelReason ?? reason ?? '编排子树已被外部止损'
      control.abortController.abort()
      // If root was stopped externally while an active step was outside `targetSet`,
      // actively abort the live step so it never hangs with a disarmed deadline timer.
      if (rec && control.currentSessionId && !targetSet.has(control.currentSessionId)) {
        void this.abortActiveRunSessions(rec, control).catch(() => {})
      }
    }
  }

  /**
   * Called when an active step's session turn finishes with a cancel/force-stop reason
   * (e.g. user clicked Stop in ChatPane), so Runbook never treats an aborted turn as success.
   */
  notifyExternalTurnCompleted(sessionId: string, stopReason: string): void {
    if (!sessionId || this.activeRuns.size === 0) return
    const lower = stopReason.toLowerCase()
    const isExternalStop =
      lower === 'cancelled' ||
      lower === 'canceled' ||
      lower === 'interrupted' ||
      lower === 'force-stopped'
    if (!isExternalStop) return
    for (const [, control] of this.activeRuns) {
      if (control.currentSessionId !== sessionId || control.budgetExceededReason) continue
      control.cancelled = true
      control.cancelReason = control.cancelReason ?? '步骤会话回合已被外部中止'
      control.abortController.abort()
    }
  }

  /**
   * Called synchronously when a session is about to be deleted so any Runbook currently
   * running a turn or post-check for that session immediately halts without recreating its dir.
   */
  notifySessionDeleting(sessionId: string): void {
    if (!sessionId || this.activeRuns.size === 0) return
    for (const [runId, control] of this.activeRuns) {
      const rec = this.runs.get(runId)
      const ownsSession =
        control.currentSessionId === sessionId ||
        Boolean(rec?.steps.some((s) => s.status === 'running' && s.sessionId === sessionId))
      if (!ownsSession) continue
      control.deletedTargetReason = control.deletedTargetReason ?? '步骤关联会话已被删除'
      control.abortController.abort()
    }
  }

  /**
   * Waits (bounded) for any Runbook currently holding `sessionId` to finish unwinding
   * (e.g. killing a running post-check) before `deleteSession` deletes `sessions/<id>/`.
   */
  async waitForSessionReleased(sessionId: string, timeoutMs = 2_000): Promise<void> {
    if (!sessionId) return
    const waiters: Promise<void>[] = []
    for (const [runId, control] of this.activeRuns) {
      const rec = this.runs.get(runId)
      const ownsSession =
        control.currentSessionId === sessionId ||
        Boolean(rec?.steps.some((s) => s.status === 'running' && s.sessionId === sessionId))
      if (ownsSession) {
        waiters.push(control.promise.catch(() => {}))
      }
    }
    if (waiters.length === 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled(waiters).then(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  /**
   * Called synchronously when a project is about to be deleted so any Runbook running on
   * that project aborts immediately and stops post-checks.
   */
  notifyProjectDeleting(projectId: string): void {
    if (!projectId || this.activeRuns.size === 0) return
    for (const [runId, control] of this.activeRuns) {
      if (control.projectId !== projectId) continue
      control.deletedTargetReason = control.deletedTargetReason ?? '项目已被删除，Runbook 已终止'
      control.abortController.abort()
      const rec = this.runs.get(runId)
      if (rec) {
        void this.abortActiveRunSessions(rec, control).catch(() => {})
      }
    }
  }

  async waitForProjectReleased(projectId: string, timeoutMs = 2_500): Promise<void> {
    if (!projectId) return
    const waiters: Promise<void>[] = []
    for (const [, control] of this.activeRuns) {
      if (control.projectId === projectId) {
        waiters.push(control.promise.catch(() => {}))
      }
    }
    if (waiters.length === 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled(waiters).then(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  getActiveStepModeCeiling(sessionId: string): UnifiedMode | null {
    return this.activeStepModeCeilings.get(sessionId) ?? null
  }

  isProjectInUse(projectId: string): boolean {
    if (!projectId) return false
    for (const [, res] of this.startingReservations) {
      if (res.projectId === projectId) return true
    }
    for (const [, control] of this.activeRuns) {
      if (control.projectId === projectId) return true
    }
    return false
  }

  isWorktreeInUse(worktreePath: string | null | undefined): boolean {
    if (!worktreePath || !worktreePath.trim()) return false
    const key = normalizeWorktreePathKey(worktreePath)
    if (!key) return false
    for (const [, res] of this.startingReservations) {
      if (res.worktreeKey === key) return true
    }
    for (const [, control] of this.activeRuns) {
      if (control.worktreeKey === key) return true
    }
    return false
  }

  /**
   * Counts active or launching Runbooks not already represented in `countedSessionIds`
   * (e.g. during worktree provisioning, inter-step handoff, or post-check execution).
   */
  countActiveRunsWithoutTurn(countedSessionIds: ReadonlySet<string>): number {
    let count = this.startingReservations.size
    for (const [, control] of this.activeRuns) {
      if (!control.currentSessionId || !countedSessionIds.has(control.currentSessionId)) {
        count += 1
      }
    }
    return count
  }

  collectActiveSessionIds(out: Set<string>): void {
    for (const [, control] of this.activeRuns) {
      if (control.currentSessionId) out.add(control.currentSessionId)
      for (const sid of control.sessionIds) out.add(sid)
    }
  }

  hasActiveRuns(): boolean {
    return this.activeRuns.size > 0 || this.startingReservations.size > 0
  }

  async waitForIdle(timeoutMs = 3_500): Promise<void> {
    const pending: Promise<void>[] = []
    for (const [, active] of this.activeRuns) {
      pending.push(active.promise)
    }
    for (const p of this.pendingDisposePromises) {
      pending.push(p)
    }
    if (pending.length === 0) return
    const allSettled = Promise.allSettled(pending).then(() => {})
    if (timeoutMs <= 0) {
      await allSettled
      return
    }
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      allSettled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  forceCleanupSync(): void {
    const handles: BoundedCommandHandle[] = []
    for (const [, active] of this.activeRuns) {
      if (active.activeCheckHandle) {
        handles.push(active.activeCheckHandle)
        active.activeCheckHandle = null
      }
    }
    this.dispose()
    for (const handle of handles) {
      try {
        handle.forceKillSync()
      } catch {
        // Ignore emergency check-process kill failures
      }
    }
  }

  dispose(): void {
    this.disposed = true
    for (const [runId, active] of this.activeRuns) {
      if (active.deadlineTimer) {
        clearTimeout(active.deadlineTimer)
        active.deadlineTimer = null
      }
      active.cancelled = true
      active.cancelReason = active.cancelReason ?? '应用关闭导致 Runbook 中止'
      active.abortController.abort()
      const rec = this.runs.get(runId)
      if (rec) {
        void this.abortActiveRunSessions(rec, active).catch(() => {})
      }
      const tracked = active.promise.catch(() => {})
      this.pendingDisposePromises.add(tracked)
      void tracked.finally(() => {
        this.pendingDisposePromises.delete(tracked)
      })
    }
    this.activeRuns.clear()
    this.activeStepModeCeilings.clear()
  }

  // ---------------- Internal Step Execution Pipeline ----------------

  private async abortActiveRunSessions(
    record: RunbookRunRecord,
    control: ActiveRunControl
  ): Promise<void> {
    if (control.abortInFlight) {
      const priorSid = control.currentSessionId
      await control.abortInFlight
      if (!control.currentSessionId || control.currentSessionId === priorSid) {
        return
      }
    }

    const pass = this.runAbortActiveSessionsPass(record, control).finally(() => {
      if (control.abortInFlight === pass) {
        control.abortInFlight = null
      }
    })
    control.abortInFlight = pass
    await pass
  }

  private async runAbortActiveSessionsPass(
    record: RunbookRunRecord,
    control: ActiveRunControl
  ): Promise<void> {
    const activeSidSnapshot = control.currentSessionId
    const candidates: string[] = []
    const pushUnique = (id: string | null | undefined): void => {
      if (id && !candidates.includes(id)) candidates.push(id)
    }
    pushUnique(record.orchestrationRootId)
    pushUnique(activeSidSnapshot)
    for (const sid of control.sessionIds) {
      pushUnique(sid)
    }

    const covered = new Set<string>()
    for (const candidateId of candidates) {
      if (covered.has(candidateId)) continue
      try {
        const res = await this.deps.abortOrchestrationSubtree(candidateId)
        covered.add(candidateId)
        if (
          res &&
          typeof res === 'object' &&
          'visitedSessionIds' in res &&
          Array.isArray((res as { visitedSessionIds?: unknown }).visitedSessionIds)
        ) {
          for (const vid of (res as { visitedSessionIds: unknown[] }).visitedSessionIds) {
            if (typeof vid === 'string') covered.add(vid)
          }
        }
      } catch {
        // Candidate root may have been deleted (e.g. step 1 deleted while step 2 is running);
        // fall back to abortTurn for the active step session and continue covering remaining roots.
        if (candidateId === activeSidSnapshot || candidateId === control.currentSessionId) {
          try {
            await this.deps.abortTurn(candidateId)
            covered.add(candidateId)
          } catch {
            // Best-effort abort
          }
        }
      }
    }

    const latestCurrentSid = control.currentSessionId
    if (latestCurrentSid && !covered.has(latestCurrentSid)) {
      try {
        await this.deps.abortOrchestrationSubtree(latestCurrentSid)
      } catch {
        try {
          await this.deps.abortTurn(latestCurrentSid)
        } catch {
          // Best-effort abort
        }
      }
    }
  }

  private async executeRunLoop(
    record: RunbookRunRecord,
    template: RunbookTemplate,
    project: Project,
    control: ActiveRunControl
  ): Promise<void> {
    let previousSessionId: string | null = null
    let previousSummary: string | null = null
    let previousHandoffPath: string | null = null
    let activeStepIndex = -1

    const markRemainingSteps = (
      fromIndex: number,
      status: 'skipped' | 'cancelled'
    ): void => {
      for (let j = fromIndex; j < record.steps.length; j++) {
        const s = record.steps[j]!
        if (s.status === 'pending') {
          s.status = status
        }
      }
    }

    const checkBudgetExceeded = (): string | null => {
      if (control.budgetExceededReason) return control.budgetExceededReason
      const elapsed = this.nowFn() - record.startedAt
      if (elapsed >= record.maxDurationMs) {
        return `运行时长超过预算上限（${Math.round(record.maxDurationMs / 1000)}s）`
      }
      if (record.maxTotalTokens !== null && record.totalTokensUsed >= record.maxTotalTokens) {
        return `累计 Token 消耗超过预算上限（${record.totalTokensUsed} / ${record.maxTotalTokens}）`
      }
      return null
    }

    // Arm real wall-clock deadline watchdog so a stalled turn or slow check is aborted
    // mid-flight when `maxDurationMs` elapses (instead of waiting until step completion).
    control.deadlineTimer = setTimeout(() => {
      if (control.cancelled || control.budgetExceededReason || this.disposed) return
      control.budgetExceededReason = `运行时长超过预算上限（${Math.round(record.maxDurationMs / 1000)}s）`
      control.abortController.abort()
      void this.abortActiveRunSessions(record, control)
    }, Math.max(0, record.maxDurationMs))
    control.deadlineTimer.unref?.()

    try {
      for (let i = 0; i < template.steps.length; i++) {
        const stepDef = template.steps[i]!
        const stepRec = record.steps[i]!

        const preBudgetReason = checkBudgetExceeded()
        if (preBudgetReason) {
          markRemainingSteps(i, 'skipped')
          record.status = 'budget-exceeded'
          record.stopReason = preBudgetReason
          record.completedAt = this.nowFn()
          record.updatedAt = record.completedAt
          this.persistRuns()
          return
        }

        if (control.cancelled || this.disposed) {
          markRemainingSteps(i, 'cancelled')
          record.status = 'cancelled'
          record.stopReason = control.cancelReason ?? record.stopReason ?? '用户手动中止'
          record.completedAt = this.nowFn()
          record.updatedAt = record.completedAt
          this.persistRuns()
          return
        }

        if (
          control.deletedTargetReason ||
          this.deps.isDeletingProject?.(project.id) ||
          !this.deps.repo.getProject(project.id)
        ) {
          const reason = control.deletedTargetReason ?? `项目「${project.name}」已被删除`
          markRemainingSteps(i, 'skipped')
          record.status = 'failed'
          record.stopReason = reason
          record.completedAt = this.nowFn()
          record.updatedAt = record.completedAt
          this.persistRuns()
          return
        }

        activeStepIndex = i
        stepRec.status = 'running'
        stepRec.startedAt = this.nowFn()
        record.updatedAt = stepRec.startedAt
        this.persistRuns()

        const worktreeBinding: SessionWorktreeBindingInput | null =
          record.worktreePath
            ? { mode: 'existing', worktreePath: record.worktreePath }
            : null

        const stepSession = await this.deps.createSession({
          projectId: project.id,
          title: `[Runbook ${i + 1}/${template.steps.length}] ${stepDef.title}`,
          engine: stepDef.engine,
          model: stepDef.model ?? null,
          mode: stepRec.effectiveMode,
          ...(worktreeBinding ? { worktree: worktreeBinding } : {})
        })

        stepRec.sessionId = stepSession.id
        control.currentSessionId = stepSession.id
        control.sessionIds.add(stepSession.id)
        this.activeStepModeCeilings.set(stepSession.id, stepRec.effectiveMode)
        if (!record.orchestrationRootId) {
          record.orchestrationRootId = stepSession.id
        }

        this.deps.recordOrchestrationDispatch(stepSession.id, {
          dispatchedBySessionId: previousSessionId,
          dispatchKind: 'runbook',
          orchestrationRootId: record.orchestrationRootId,
          runbookRunId: record.id,
          runbookStepId: stepDef.id,
          dispatchedAt: this.nowFn()
        })
        this.persistRuns()

        if (control.budgetExceededReason) {
          this.activeStepModeCeilings.delete(stepSession.id)
          stepRec.status = 'failed'
          stepRec.error = control.budgetExceededReason
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'skipped')
          record.status = 'budget-exceeded'
          record.stopReason = control.budgetExceededReason
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        if (control.deletedTargetReason) {
          this.activeStepModeCeilings.delete(stepSession.id)
          stepRec.status = 'failed'
          stepRec.error = control.deletedTargetReason
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'skipped')
          record.status = 'failed'
          record.stopReason = control.deletedTargetReason
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        if (control.cancelled || this.disposed) {
          this.activeStepModeCeilings.delete(stepSession.id)
          stepRec.status = 'cancelled'
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'cancelled')
          record.status = 'cancelled'
          record.stopReason = control.cancelReason ?? '用户手动中止'
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        const renderedPrompt = renderRunbookStepPrompt({
          template: stepDef.promptTemplate,
          projectName: project.name,
          branch: record.worktreeBranch,
          userGoal: record.userGoal,
          previousSummary,
          handoffPath: previousHandoffPath,
          effectiveMode: stepRec.effectiveMode,
          worktreeStrategy: record.worktreeStrategy
        })

        try {
          await this.deps.sendPrompt({
            sessionId: stepSession.id,
            text: renderedPrompt,
            mode: stepRec.effectiveMode,
            model: stepDef.model ?? stepSession.model
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          stepRec.completedAt = this.nowFn()
          if (control.budgetExceededReason) {
            stepRec.status = 'failed'
            stepRec.error = control.budgetExceededReason
            markRemainingSteps(i + 1, 'skipped')
            record.status = 'budget-exceeded'
            record.stopReason = control.budgetExceededReason
          } else if (control.deletedTargetReason) {
            stepRec.status = 'failed'
            stepRec.error = control.deletedTargetReason
            markRemainingSteps(i + 1, 'skipped')
            record.status = 'failed'
            record.stopReason = control.deletedTargetReason
          } else if (control.cancelled || this.disposed) {
            stepRec.status = 'cancelled'
            stepRec.error = msg
            markRemainingSteps(i + 1, 'cancelled')
            record.status = 'cancelled'
            record.stopReason = control.cancelReason ?? '用户手动中止'
          } else {
            stepRec.status = 'failed'
            stepRec.error = msg
            markRemainingSteps(i + 1, 'skipped')
            record.status = 'failed'
            record.stopReason = `步骤「${stepDef.title}」执行失败：${msg}`
          }
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        } finally {
          control.currentSessionId = null
          this.activeStepModeCeilings.delete(stepSession.id)
        }

        if (!this.disposed) {
          try {
            const usage = this.deps.repo.getSessionUsageSummary(stepSession.id)
            stepRec.tokensUsed = usage.totalTokens
            record.totalTokensUsed = record.steps.reduce((acc, s) => acc + s.tokensUsed, 0)
            const messages = this.deps.readSessionMessages(stepSession.id)
            stepRec.summaryPreview = extractAssistantSummary(messages)
          } catch {
            // Best-effort telemetry capture if repo/store is already closing
          }
        }
        const summaryPreview = stepRec.summaryPreview ?? '（该步骤未产生文本回复）'

        // Immediately enforce token & duration budget right after settling usage — including
        // single-step and final steps, and BEFORE launching any post-check command.
        const settledBudgetReason = checkBudgetExceeded()
        if (settledBudgetReason) {
          stepRec.status = 'failed'
          stepRec.error = settledBudgetReason
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'skipped')
          record.status = 'budget-exceeded'
          record.stopReason = settledBudgetReason
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        if (control.deletedTargetReason) {
          stepRec.status = 'failed'
          stepRec.error = control.deletedTargetReason
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'skipped')
          record.status = 'failed'
          record.stopReason = control.deletedTargetReason
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        if (control.cancelled || this.disposed) {
          stepRec.status = 'cancelled'
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'cancelled')
          record.status = 'cancelled'
          record.stopReason = control.cancelReason ?? '用户手动中止'
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        const refreshedSession = this.deps.repo.getSession(stepSession.id)
        if (
          !refreshedSession ||
          this.deps.isDeletingSession?.(stepSession.id) ||
          this.deps.isDeletingProject?.(project.id) ||
          !this.deps.repo.getProject(project.id)
        ) {
          stepRec.status = 'failed'
          stepRec.error = `步骤「${stepDef.title}」关联会话或项目已被删除`
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'skipped')
          record.status = 'failed'
          record.stopReason = stepRec.error
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        // Explicit success-status allowlist: never treat `error`, `waiting-input`, or
        // `waiting-approval` as a completed step that can auto-advance to subsequent edits.
        const isTerminalSuccessStatus =
          refreshedSession.status === 'idle' || refreshedSession.status === 'completed-unread'
        if (!isTerminalSuccessStatus) {
          stepRec.status = 'failed'
          stepRec.error =
            refreshedSession.status === 'waiting-input'
              ? `步骤「${stepDef.title}」正在等待人工补充输入（waiting-input），已暂停后续自动推进`
              : refreshedSession.status === 'waiting-approval'
                ? `步骤「${stepDef.title}」仍有未处理审批（waiting-approval），已暂停后续自动推进`
                : `步骤「${stepDef.title}」会话未正常结束（status=${refreshedSession.status}）`
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'skipped')
          record.status = 'failed'
          record.stopReason = stepRec.error
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        // Optional allowlisted deterministic post-step check (strictly clamped to 'none'
        // under `main-read-only` so no project scripts ever run on the main repository).
        const checkPreset = clampRunbookPostCheckPreset(
          stepDef.postCheckPreset ?? 'none',
          record.worktreeStrategy
        )
        if (checkPreset !== 'none') {
          const remainingMs = Math.max(1_000, record.maxDurationMs - (this.nowFn() - record.startedAt))
          const checkCwd = this.deps.resolveSessionWorkRoot
            ? await this.deps.resolveSessionWorkRoot(refreshedSession, project)
            : (record.worktreePath ?? project.rootPath)
          let checkRes: RunbookCheckResult
          try {
            checkRes = await this.checkRunner({
              preset: checkPreset,
              cwd: checkCwd,
              signal: control.abortController.signal,
              timeoutMs: remainingMs,
              onSpawn: (handle) => {
                control.activeCheckHandle = handle
              }
            })
          } finally {
            control.activeCheckHandle = null
          }
          stepRec.checkResult = checkRes
          const postCheckBudgetReason = checkBudgetExceeded()
          if (postCheckBudgetReason) {
            stepRec.status = 'failed'
            stepRec.error = postCheckBudgetReason
            stepRec.completedAt = this.nowFn()
            markRemainingSteps(i + 1, 'skipped')
            record.status = 'budget-exceeded'
            record.stopReason = postCheckBudgetReason
            record.completedAt = stepRec.completedAt
            record.updatedAt = stepRec.completedAt
            this.persistRuns()
            return
          }
          if (control.deletedTargetReason) {
            stepRec.status = 'failed'
            stepRec.error = control.deletedTargetReason
            stepRec.completedAt = this.nowFn()
            markRemainingSteps(i + 1, 'skipped')
            record.status = 'failed'
            record.stopReason = control.deletedTargetReason
            record.completedAt = stepRec.completedAt
            record.updatedAt = stepRec.completedAt
            this.persistRuns()
            return
          }
          if (control.cancelled || this.disposed) {
            stepRec.status = 'cancelled'
            stepRec.completedAt = this.nowFn()
            markRemainingSteps(i + 1, 'cancelled')
            record.status = 'cancelled'
            record.stopReason = control.cancelReason ?? '用户手动中止'
            record.completedAt = stepRec.completedAt
            record.updatedAt = stepRec.completedAt
            this.persistRuns()
            return
          }
          if (!checkRes.ok && stepDef.stopOnCheckFailure !== false) {
            stepRec.status = 'failed'
            stepRec.error = `确定性门禁 ${checkPreset} 失败（exit=${String(checkRes.exitCode)}）`
            stepRec.completedAt = this.nowFn()
            markRemainingSteps(i + 1, 'skipped')
            record.status = 'gate-failed'
            record.stopReason = stepRec.error
            record.completedAt = stepRec.completedAt
            record.updatedAt = stepRec.completedAt
            this.persistRuns()
            return
          }
        }

        // Re-verify session & project existence RIGHT BEFORE writing handoff files so a session
        // or project deleted while post-check was executing never gets an orphan directory recreated.
        if (
          this.disposed ||
          control.deletedTargetReason ||
          this.deps.isDeletingSession?.(stepSession.id) ||
          this.deps.isDeletingProject?.(project.id) ||
          !this.deps.repo.getSession(stepSession.id) ||
          !this.deps.repo.getProject(project.id)
        ) {
          stepRec.status = 'failed'
          stepRec.error = control.deletedTargetReason ?? `步骤「${stepDef.title}」关联会话或项目已被删除`
          stepRec.completedAt = this.nowFn()
          markRemainingSteps(i + 1, 'skipped')
          record.status = 'failed'
          record.stopReason = stepRec.error
          record.completedAt = stepRec.completedAt
          record.updatedAt = stepRec.completedAt
          this.persistRuns()
          return
        }

        // Persist private handoff document for the next step (zero business repo pollution!)
        const handoffFileName = `runbook-step-${String(i + 1).padStart(2, '0')}-${stepDef.id}.md`
        const handoffBody = [
          `# Runbook Step ${i + 1}: ${stepDef.title}`,
          '',
          `- Run ID: \`${record.id}\``,
          `- Engine: \`${stepDef.engine}\` · Mode: \`${stepRec.effectiveMode}\``,
          `- Tokens Used: ${stepRec.tokensUsed}`,
          ...(stepRec.checkResult
            ? [
                `- Check (\`${stepRec.checkResult.preset}\`): ${stepRec.checkResult.ok ? 'PASS' : 'FAIL'} (exit=${String(stepRec.checkResult.exitCode)})`
              ]
            : []),
          '',
          '## Output Summary',
          '',
          summaryPreview,
          ''
        ].join('\n')
        const writtenHandoff = this.deps.handoffs.write(
          stepSession.id,
          handoffFileName,
          handoffBody
        )
        stepRec.handoffFileName = writtenHandoff.fileName
        stepRec.status = 'completed'
        stepRec.completedAt = this.nowFn()
        record.updatedAt = stepRec.completedAt
        activeStepIndex = -1

        previousSessionId = stepSession.id
        previousSummary = summaryPreview
        previousHandoffPath = writtenHandoff.filePath
        this.persistRuns()
      }

      record.status = 'completed'
      record.completedAt = this.nowFn()
      record.updatedAt = record.completedAt
      this.persistRuns()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const now = this.nowFn()
      const isBudget = Boolean(control.budgetExceededReason)
      const isDeleted = !isBudget && Boolean(control.deletedTargetReason)
      const isCancelled = !isBudget && !isDeleted && (control.cancelled || this.disposed)
      if (activeStepIndex >= 0 && activeStepIndex < record.steps.length) {
        const failedStep = record.steps[activeStepIndex]!
        if (failedStep.status === 'running') {
          failedStep.status = isCancelled ? 'cancelled' : 'failed'
          failedStep.error = isBudget
            ? control.budgetExceededReason
            : isDeleted
              ? control.deletedTargetReason
              : msg
          failedStep.completedAt = now
        }
        markRemainingSteps(activeStepIndex + 1, isCancelled ? 'cancelled' : 'skipped')
      }
      record.status = isBudget ? 'budget-exceeded' : isCancelled ? 'cancelled' : 'failed'
      record.stopReason = isBudget
        ? control.budgetExceededReason
        : isDeleted
          ? control.deletedTargetReason
          : isCancelled
            ? (control.cancelReason ?? '用户手动中止')
            : msg
      record.completedAt = now
      record.updatedAt = now
      this.persistRuns()
    } finally {
      if (control.currentSessionId) {
        this.activeStepModeCeilings.delete(control.currentSessionId)
      }
      control.currentSessionId = null
      control.activeCheckHandle = null
      if (control.deadlineTimer) {
        clearTimeout(control.deadlineTimer)
        control.deadlineTimer = null
      }
    }
  }

  private loadAndReconcileRuns(): void {
    const runsFile = this.deps.paths.runbookRunsPath
    if (!fs.existsSync(runsFile)) return
    try {
      const raw = JSON.parse(fs.readFileSync(runsFile, 'utf8')) as unknown
      if (!Array.isArray(raw)) return
      let mutated = false
      const now = this.nowFn()
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const rec = item as RunbookRunRecord
        if (typeof rec.id !== 'string' || !rec.id.trim()) continue
        if (rec.status === 'running') {
          rec.status = 'interrupted'
          rec.completedAt = rec.completedAt ?? now
          rec.updatedAt = now
          rec.stopReason = rec.stopReason ?? '应用冷启动恢复：上一次 Runbook 执行已中断'
          for (const step of rec.steps ?? []) {
            if (step.status === 'running') {
              step.status = 'failed'
              step.error = step.error ?? '应用退出导致步骤中断'
              step.completedAt = step.completedAt ?? now
            } else if (step.status === 'pending') {
              step.status = 'skipped'
            }
          }
          mutated = true
        }
        this.runs.set(rec.id, rec)
      }
      if (mutated) {
        this.persistRuns()
      }
    } catch {
      // Ignore corrupt run history file safely
    }
  }

  private persistRuns(): void {
    try {
      const activeList: RunbookRunRecord[] = []
      const finishedList: RunbookRunRecord[] = []
      for (const item of this.runs.values()) {
        if (this.activeRuns.has(item.id)) activeList.push(item)
        else finishedList.push(item)
      }
      const byNewest = (a: RunbookRunRecord, b: RunbookRunRecord) =>
        b.startedAt - a.startedAt || a.id.localeCompare(b.id)
      activeList.sort(byNewest)
      finishedList.sort(byNewest)
      // Never evict active runs; apply MAX_RUNBOOK_HISTORY cap strictly to completed history.
      const kept = [...activeList, ...finishedList.slice(0, MAX_RUNBOOK_HISTORY)]
      if (kept.length < this.runs.size) {
        this.runs.clear()
        for (const item of kept) this.runs.set(item.id, item)
      }
      atomicWriteJsonSync(this.deps.paths.runbookRunsPath, kept)
    } catch {
      // Best-effort history persistence
    }
  }
}
