import crypto from 'node:crypto'
import { asRecord, setBoundedMapEntry, toNonEmptyString } from '@shared/runtimeGuards'
import {
  hasBillableUsage,
  type AgentStepItem,
  type EngineCommandOption,
  type ModelOption,
  type ToolMutationScope,
  type UnifiedErrorCode,
  type UnifiedMode,
  type UnifiedUsage
} from '@shared/events'
import { resolveAdapterModelAndEffort } from '@shared/modelSpec'
import { classifyAgyToolCall, mergeToolMutationScopes } from '../../diff/toolMutationClassifier'
import type { HostMcpEndpoint } from '../../mcp/PatchbayHostMcpServer'
import {
  PATCHBAY_HOST_MCP_MUTATING_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS
} from '../../mcp/PatchbayHostMcpServer'
import {
  clampBoundedText,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import { normalizeWorktreePathKey } from '../../vcs/GitWorktreeService'
import { IdleRuntimeReaper, pruneInactiveMapEntries } from '../IdleRuntimeReaper'
import { JsonRpcStdioClient, type StdioAdapterOptions } from '../JsonRpcStdioClient'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  AgentStartSessionParams,
  IAgentAdapter
} from '../types'
import {
  buildAgyPromptBlocks,
  extractAgyApprovalDiffPreviews,
  extractAgyApprovalTargets,
  extractAgyCurrentModelId,
  extractAgyHttpMcpCapability,
  extractAgyImagePromptCapability,
  extractAgyLoadSessionCapability,
  extractAgyStepsUpdate,
  extractAgyThoughtLevelConfig,
  extractAgyToolCallContentText,
  extractPatchbayHostMcpCall,
  formatPatchbayHostMcpSummary,
  parseAgyAvailableModes,
  type AgyThoughtLevelConfig
} from '../agy/agyPayloadParsers'
import {
  buildWorkBuddyAcpArgs,
  mapModeToWorkBuddyAcp,
  resolveWorkBuddyCli,
  type WorkBuddyLaunchSpec
} from './workbuddyCliLocator'

const MODE_PRIVILEGE_RANK: Record<UnifiedMode, number> = {
  'read-only': 0,
  'approve-edits': 1,
  auto: 2,
  turbo: 3
}

const DEFAULT_ABORT_GRACE_MS = 3_000

const WORKBUDDY_BANNER_LINE_RE =
  /^(?:CodeBuddy Code HTTP Server|Endpoint\s+https?:\/\/|Web UI\s+https?:\/\/|Auth\s+password|Password\s+|Config\s+|Agent\s+|Permission\s+|Press Ctrl\+C|Listening for channel messages|⚠\s+Authentication is DISABLED|Any local process can execute|through this server\.)/i

const PERSISTENT_PERMISSION_TOKEN_RE =
  /always|session|persist|remember|forever|(?:^|[^a-z])all(?:$|[^a-z])/
const ALLOW_DIRECTION_TOKEN_RE = /(?:^|[^a-z])(allow|approve|permit|grant)(?:$|[^a-z])/
const DENY_DIRECTION_TOKEN_RE = /(?:^|[^a-z])(deny|reject|refuse|block|decline)(?:$|[^a-z])/

export function isWorkBuddyBenignBannerLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return true
  return WORKBUDDY_BANNER_LINE_RE.test(trimmed)
}

function normalizePermissionText(value: unknown): string {
  return String(value ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
}

function classifyOptionDirection(opt: Record<string, unknown>): 'allow' | 'deny' | 'conflict' | 'none' {
  const fields = [opt.kind, opt.optionId, opt.id, opt.name]
    .map((v) => normalizePermissionText(v))
    .filter((s) => s.trim().length > 0)
  let hasAllow = false
  let hasDeny = false
  for (const text of fields) {
    if (ALLOW_DIRECTION_TOKEN_RE.test(text)) hasAllow = true
    if (DENY_DIRECTION_TOKEN_RE.test(text)) hasDeny = true
  }
  if (hasAllow && hasDeny) return 'conflict'
  if (hasAllow) return 'allow'
  if (hasDeny) return 'deny'
  return 'none'
}

/**
 * Extracts a strictly one-shot permission option ID for the requested direction ('allow' | 'deny').
 * Validates EVERY identifier field (`kind`, `optionId`, `id`, `name`) so that:
 * - No persistent permission token (`always`, `session`, `persist`, `all`, ...) can pass;
 * - No directional mismatch (e.g. `{ kind: 'reject_once', optionId: 'allow_once' }`) can pass;
 * - No duplicate optionId with conflicting semantics across options can be selected.
 */
function pickStrictOneShotOptionId(
  options: readonly Record<string, unknown>[],
  direction: 'allow' | 'deny'
): string | null {
  const kindRe =
    direction === 'allow' ? /^(allow|approve)[_-]once$/i : /^(deny|reject)[_-]once$/i

  // Detect duplicate optionIds that carry conflicting or differing semantics across entries
  const seenDirectionById = new Map<string, string>()
  const poisonedIds = new Set<string>()
  for (const opt of options) {
    const chosenId = toNonEmptyString(opt.optionId) ?? toNonEmptyString(opt.id)
    if (!chosenId) continue
    const sig = `${classifyOptionDirection(opt)}:${toNonEmptyString(opt.kind)?.toLowerCase() ?? ''}`
    const prev = seenDirectionById.get(chosenId)
    if (prev !== undefined && prev !== sig) {
      poisonedIds.add(chosenId)
    } else {
      seenDirectionById.set(chosenId, sig)
    }
  }

  for (const opt of options) {
    const chosenId = toNonEmptyString(opt.optionId) ?? toNonEmptyString(opt.id)
    if (!chosenId || poisonedIds.has(chosenId)) continue

    const combinedSemantics = normalizePermissionText(
      [opt.kind, opt.optionId, opt.id, opt.name].join(' ')
    )
    if (PERSISTENT_PERMISSION_TOKEN_RE.test(combinedSemantics)) {
      continue
    }
    if (PERSISTENT_PERMISSION_TOKEN_RE.test(normalizePermissionText(chosenId))) {
      continue
    }

    // All semantic fields must consistently match the target direction with zero conflict
    if (classifyOptionDirection(opt) !== direction) {
      continue
    }

    const kindStr = toNonEmptyString(opt.kind)
    if (kindStr) {
      if (!kindRe.test(kindStr)) continue
      return chosenId
    }
    if (kindRe.test(chosenId)) {
      return chosenId
    }
  }
  return null
}

export interface WorkBuddyAcpAdapterOptions extends StdioAdapterOptions {
  resolveHostMcp?: (sessionId: string) => Promise<HostMcpEndpoint | null>
  isApprovalForced?: (sessionId: string) => boolean
  getCustomCliPath?: () => string | null | undefined
  resolveCli?: () => WorkBuddyLaunchSpec | null
  /** Grace window in ms after sending session/cancel before force-killing an unresponsive process. */
  abortGraceMs?: number
}

interface PendingWorkBuddyApproval {
  rpcId: string | number
  allowOptionId: string | null
  denyOptionId: string | null
  filePaths?: string[]
}

interface WorkBuddySessionRuntime {
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  launchVariant: WorkBuddyLaunchSpec['variant']
  launchKey: string
  turboProcess: boolean
  externalSessionId: string
  mode: UnifiedMode
  /** True only when the CLI explicitly confirmed `mode` (or a brand-new process was spawned under it). */
  modeConfirmed: boolean
  hostMcpAttached: boolean
  availableModes: string[]
  availableModels: ModelOption[]
  supportsImagePrompt: boolean
  supportsLoadSession: boolean
  confirmedModel: string | null
  thoughtLevelConfig: AgyThoughtLevelConfig | null
  confirmedThoughtLevel: string | null
  latestContextUsed?: number
  latestContextWindow?: number
  lastStepsSignature?: string
  hasActiveTurn: boolean
  activeTurnSeq: number | null
  activeTurnForceApproval: boolean
  abortTimer?: NodeJS.Timeout
  terminalErrorEmitted: boolean
  toolMutations: Map<string, ToolMutationScope>
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingWorkBuddyApproval>
}

export interface ClassifiedWorkBuddyError {
  code: UnifiedErrorCode
  message: string
  recoverable: boolean
}

export function parseWorkBuddyAvailableModels(
  sessionResult: Record<string, unknown>,
  fallbackDefaultModelId?: string | null
): ModelOption[] {
  const modelsObj = asRecord(sessionResult.models)
  const rawModels = Array.isArray(modelsObj.availableModels)
    ? modelsObj.availableModels
    : Array.isArray(sessionResult.availableModels)
      ? sessionResult.availableModels
      : []

  const currentModelId =
    toNonEmptyString(modelsObj.currentModelId) ??
    extractAgyCurrentModelId(sessionResult) ??
    fallbackDefaultModelId ??
    null

  const globalThoughtConfig = extractAgyThoughtLevelConfig(sessionResult)
  const parsed: ModelOption[] = []
  const seen = new Set<string>()

  for (const item of rawModels) {
    const rec = asRecord(item)
    const id = toNonEmptyString(rec.modelId) ?? toNonEmptyString(rec.id)
    if (!id || seen.has(id)) continue
    seen.add(id)

    const label = toNonEmptyString(rec.name) ?? id
    const description = toNonEmptyString(rec.description) ?? undefined
    const meta = asRecord(rec._meta)
    const rawEfforts = Array.isArray(meta.effortOptions) ? meta.effortOptions : []
    const effortValues = rawEfforts
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim()
        const entryRec = asRecord(entry)
        return toNonEmptyString(entryRec.value) ?? toNonEmptyString(entryRec.id) ?? ''
      })
      .filter((v) => v.length > 0)

    const supportsReasoning = meta.supportsReasoning !== false
    const thoughtLevels =
      supportsReasoning && effortValues.length > 0
        ? effortValues
        : supportsReasoning && globalThoughtConfig?.options.length
          ? [...globalThoughtConfig.options]
          : undefined

    parsed.push({
      id,
      label,
      ...(description ? { description } : {}),
      isDefault: currentModelId ? id === currentModelId : parsed.length === 0,
      ...(thoughtLevels && thoughtLevels.length > 0 ? { thoughtLevels } : {}),
      ...(thoughtLevels && thoughtLevels.length > 0 && globalThoughtConfig?.currentValue
        ? { defaultThoughtLevel: globalThoughtConfig.currentValue }
        : {})
    })
  }

  return parsed
}

export function normalizeWorkBuddyUsage(
  rawUsage: unknown,
  fallbackContext?: { used?: number; window?: number }
): UnifiedUsage | undefined {
  const usage = asRecord(rawUsage)
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0

  const inputTokens = num(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens)
  const outputTokens = num(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens)
  const cachedReadTokens = num(
    usage.cachedReadTokens ?? usage.cached_read_tokens ?? usage.cacheReadInputTokens
  )
  const cachedWriteTokens = num(
    usage.cachedWriteTokens ?? usage.cached_write_tokens ?? usage.cacheCreationInputTokens
  )
  const reasoningTokens = num(
    usage.thoughtTokens ?? usage.reasoningTokens ?? usage.reasoning_tokens
  )
  const rawTotal = num(usage.totalTokens ?? usage.total_tokens)
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + reasoningTokens

  const contextUsed =
    typeof usage.used === 'number' && Number.isFinite(usage.used) && usage.used >= 0
      ? Math.floor(usage.used)
      : fallbackContext?.used
  const contextWindow =
    typeof usage.size === 'number' && Number.isFinite(usage.size) && usage.size > 0
      ? Math.floor(usage.size)
      : fallbackContext?.window

  const candidate: UnifiedUsage = {
    engine: 'workbuddy',
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens,
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {})
  }

  if (hasBillableUsage(candidate)) {
    return candidate
  }
  if (contextUsed !== undefined || contextWindow !== undefined) {
    return {
      engine: 'workbuddy',
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      contextOnly: true,
      ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {})
    }
  }
  return undefined
}

export function classifyWorkBuddyRpcError(err: unknown): ClassifiedWorkBuddyError {
  const rawMsg = err instanceof Error ? err.message : String(err)
  const dataRec =
    err && typeof err === 'object' && 'data' in err
      ? asRecord((err as { data?: unknown }).data)
      : {}
  const details = toNonEmptyString(dataRec.details)
  const category = toNonEmptyString(dataRec.category)?.toLowerCase() ?? ''
  const combined = `${rawMsg} ${details ?? ''}`.trim()

  if (
    category === 'auth' ||
    /authentication required|please use \/login|unauthorized|not logged in|invalid token/i.test(
      combined
    )
  ) {
    return {
      code: 'unauthorized',
      recoverable: true,
      message:
        'WorkBuddy CLI 未登录：请先安装独立版 CLI（npm install -g @tencent-ai/codebuddy-code）并在终端运行 codebuddy 完成登录，或在设置页检查 WorkBuddy CLI 路径。'
    }
  }
  if (/rate.?limit|429|too many requests|quota/i.test(combined)) {
    return {
      code: 'rate-limit',
      recoverable: true,
      message: `WorkBuddy 触发速率或额度限制：${details ?? rawMsg}`
    }
  }
  if (/context.*(length|limit|window)|token.*limit|too many tokens/i.test(combined)) {
    return {
      code: 'context-window',
      recoverable: true,
      message: `WorkBuddy 上下文窗口已达上限，请执行 /compact 压缩或开启新会话：${details ?? rawMsg}`
    }
  }
  if (/session.*not found|unknown session|invalid session/i.test(combined)) {
    return {
      code: 'session-not-found',
      recoverable: true,
      message: `WorkBuddy 历史会话已失效，将自动创建新会话：${details ?? rawMsg}`
    }
  }
  if (/model.*not found|unsupported model|unknown model/i.test(combined)) {
    return {
      code: 'model-not-found',
      recoverable: true,
      message: `WorkBuddy 模型不可用：${details ?? rawMsg}`
    }
  }
  if (/overload|503|502|service unavailable/i.test(combined)) {
    return {
      code: 'server-overloaded',
      recoverable: true,
      message: `WorkBuddy 服务端暂时繁忙，请稍后重试：${details ?? rawMsg}`
    }
  }
  return {
    code: 'unknown',
    recoverable: true,
    message: details ?? rawMsg
  }
}

export class WorkBuddyAcpAdapter implements IAgentAdapter {
  readonly engine = 'workbuddy' as const
  private readonly sessions = new Map<string, WorkBuddySessionRuntime>()
  private readonly clients = new Set<JsonRpcStdioClient>()
  private readonly startingClients = new Map<string, JsonRpcStdioClient>()
  private readonly ensuringSessions = new Map<string, Promise<string>>()
  private readonly compactingSessions = new Set<string>()
  private readonly closedGenerations = new Map<string, number>()
  private readonly abortRequested = new Set<string>()
  private readonly promptSeq = new Map<string, number>()
  private readonly abortedUpToSeq = new Map<string, number>()
  private readonly closedUpToSeq = new Map<string, number>()
  private readonly idleReaper: IdleRuntimeReaper
  private readonly abortGraceMs: number
  private discoveredDefaultModelId: string | null = null
  private disposed = false

  constructor(private readonly options: WorkBuddyAcpAdapterOptions = {}) {
    this.abortGraceMs = options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS
    this.idleReaper = new IdleRuntimeReaper({
      idleTtlMs: options.idleSessionTtlMs,
      maxIdleSessions: options.maxIdleSessions,
      sweepIntervalMs: options.idleSweepIntervalMs,
      now: options.idleClock,
      sharedPool: options.sharedIdlePool,
      listSessionIds: () => this.sessions.keys(),
      isProtected: (sessionId) => {
        if (this.ensuringSessions.has(sessionId) || this.compactingSessions.has(sessionId)) {
          return true
        }
        const rt = this.sessions.get(sessionId)
        return Boolean(rt && (rt.hasActiveTurn || rt.approvals.size > 0))
      },
      onEvict: (sessionId) => {
        if (this.ensuringSessions.has(sessionId) || this.compactingSessions.has(sessionId)) return
        const rt = this.sessions.get(sessionId)
        if (!rt || rt.hasActiveTurn || rt.approvals.size > 0) return
        void this.closeSessionInternal(sessionId, true).catch(() => {})
      }
    })
  }

  getRuntimeStats(): { liveSessions: number; activeTurns: number; liveClients: number } {
    let activeTurns = 0
    for (const rt of this.sessions.values()) {
      if (rt.hasActiveTurn) activeTurns += 1
    }
    return {
      liveSessions: this.sessions.size,
      activeTurns,
      liveClients: this.clients.size
    }
  }

  private resolveLaunchSpec(): WorkBuddyLaunchSpec {
    const spec =
      this.options.resolveCli?.() ??
      resolveWorkBuddyCli({ customPath: this.options.getCustomCliPath?.() ?? null })
    if (!spec) {
      throw new Error(
        '未检测到 WorkBuddy / CodeBuddy CLI。请运行 npm install -g @tencent-ai/codebuddy-code 安装并在终端执行 codebuddy 完成登录，或在设置页手动指定 CLI 路径。'
      )
    }
    return spec
  }

  private isStaleSession(sessionId: string, expectedGen: number): boolean {
    return this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== expectedGen
  }

  private isPromptAbortedOrSuperseded(sessionId: string, mySeq: number): boolean {
    return (
      (this.abortedUpToSeq.get(sessionId) ?? 0) >= mySeq ||
      (this.closedUpToSeq.get(sessionId) ?? 0) >= mySeq ||
      (this.promptSeq.get(sessionId) ?? 0) !== mySeq
    )
  }

  private isApprovalForced(runtime: WorkBuddySessionRuntime): boolean {
    return (
      runtime.activeTurnForceApproval === true ||
      this.compactingSessions.has(runtime.sessionId) ||
      this.options.isApprovalForced?.(runtime.sessionId) === true
    )
  }

  private clearAbortTimer(runtime: WorkBuddySessionRuntime): void {
    if (runtime.abortTimer) {
      clearTimeout(runtime.abortTimer)
      runtime.abortTimer = undefined
    }
  }

  private cancelPendingApprovals(runtime: WorkBuddySessionRuntime): void {
    if (runtime.approvals.size === 0) return
    const pendingEntries = [...runtime.approvals.values()]
    runtime.approvals.clear()
    if (!runtime.client.isRunning()) return
    for (const pending of pendingEntries) {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'cancelled' }
      })
    }
  }

  private retireRuntime(runtime: WorkBuddySessionRuntime): void {
    this.clearAbortTimer(runtime)
    runtime.client.stopHeartbeat()
    if (this.sessions.get(runtime.sessionId) === runtime) {
      this.sessions.delete(runtime.sessionId)
    }
    this.idleReaper.delete(runtime.sessionId)
    runtime.approvals.clear()
    runtime.hasActiveTurn = false
    runtime.activeTurnSeq = null
    runtime.activeTurnForceApproval = false
  }

  private buildLaunchKey(spec: WorkBuddyLaunchSpec): string {
    return JSON.stringify([spec.command, spec.argsPrefix, spec.variant])
  }

  private canReuseRuntime(
    existing: WorkBuddySessionRuntime | undefined,
    params: AgentStartSessionParams & { requireResume?: boolean }
  ): boolean {
    if (!existing || !existing.client.isRunning()) return false
    const wantTurbo = params.mode === 'turbo'
    if (existing.turboProcess !== wantTurbo) return false
    if (normalizeWorktreePathKey(existing.cwd) !== normalizeWorktreePathKey(params.cwd)) {
      return false
    }
    const requestedExtId = params.externalSessionId?.trim()
    if (requestedExtId && existing.externalSessionId !== requestedExtId) {
      return false
    }
    try {
      const currentSpec = this.resolveLaunchSpec()
      if (this.buildLaunchKey(currentSpec) !== existing.launchKey) {
        return false
      }
    } catch {
      // Configured CLI path is now invalid/unavailable; do not reuse stale runtime
      return false
    }
    return true
  }

  async ensureSession(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('WorkBuddyAcpAdapter is disposed')
    }
    if (params.requireResume && !params.externalSessionId?.trim()) {
      throw new Error('恢复 WorkBuddy 会话时缺少有效的 externalSessionId')
    }

    const startGen = this.closedGenerations.get(params.sessionId) ?? 0

    // Loop until no other initialization is in-flight for this session (prevents B/C thundering herd)
    while (true) {
      const inFlight = this.ensuringSessions.get(params.sessionId)
      if (!inFlight) break
      await inFlight.catch(() => {})
      if (this.isStaleSession(params.sessionId, startGen)) {
        throw new Error('WorkBuddy session closed or adapter disposed while awaiting initialization')
      }
      const afterFlight = this.sessions.get(params.sessionId)
      if (afterFlight && this.canReuseRuntime(afterFlight, params)) {
        afterFlight.callbacks = callbacks
        this.idleReaper.touch(params.sessionId)
        return afterFlight.externalSessionId
      }
    }

    if (this.isStaleSession(params.sessionId, startGen)) {
      throw new Error('WorkBuddy session closed or adapter disposed before session start')
    }

    const existing = this.sessions.get(params.sessionId)
    if (existing && this.canReuseRuntime(existing, params)) {
      existing.callbacks = callbacks
      this.idleReaper.touch(params.sessionId)
      return existing.externalSessionId
    }

    const initPromise = this.ensureSessionInternal(params, callbacks, {
      deferPublish: false,
      requireModeConfirmation: false
    })
      .then((res) => res.externalSessionId)
      .finally(() => {
        if (this.ensuringSessions.get(params.sessionId) === initPromise) {
          this.ensuringSessions.delete(params.sessionId)
        }
        if (!this.disposed && this.sessions.has(params.sessionId)) {
          this.idleReaper.sweep(params.sessionId)
        }
      })
    this.ensuringSessions.set(params.sessionId, initPromise)
    return initPromise
  }

  private publishRuntime(
    runtime: WorkBuddySessionRuntime,
    callbacks: AgentAdapterCallbacks
  ): void {
    this.sessions.set(runtime.sessionId, runtime)
    if (this.startingClients.get(runtime.sessionId) === runtime.client) {
      this.startingClients.delete(runtime.sessionId)
    }
    this.idleReaper.touch(runtime.sessionId)
    this.idleReaper.sweep()
    callbacks.onExternalSessionId?.(runtime.sessionId, runtime.externalSessionId)
    if (runtime.availableModels.length > 0 || runtime.confirmedModel) {
      callbacks.onEvent(runtime.sessionId, {
        type: 'session.meta',
        ...(runtime.availableModels.length > 0 ? { models: runtime.availableModels } : {}),
        ...(runtime.confirmedModel ? { activeModel: runtime.confirmedModel } : {})
      })
    }
  }

  private async ensureSessionInternal(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks,
    internalOpts: { deferPublish: boolean; requireModeConfirmation: boolean }
  ): Promise<{ runtime: WorkBuddySessionRuntime; externalSessionId: string }> {
    if (this.disposed) {
      throw new Error('WorkBuddyAcpAdapter is disposed')
    }
    if (params.requireResume && !params.externalSessionId?.trim()) {
      throw new Error('恢复 WorkBuddy 会话时缺少有效的 externalSessionId')
    }

    let expectedGen = this.closedGenerations.get(params.sessionId) ?? 0
    if (this.isStaleSession(params.sessionId, expectedGen)) {
      throw new Error('WorkBuddyAcpAdapter closed or disposed before session start')
    }

    if (!internalOpts.deferPublish) {
      const existing = this.sessions.get(params.sessionId)
      if (existing && existing.client.isRunning()) {
        if (this.canReuseRuntime(existing, params)) {
          existing.callbacks = callbacks
          this.idleReaper.touch(params.sessionId)
          return { runtime: existing, externalSessionId: existing.externalSessionId }
        }
        const preservedExternalId = existing.externalSessionId
        expectedGen += 1
        await this.closeSessionInternal(params.sessionId, true)
        if (this.isStaleSession(params.sessionId, expectedGen)) {
          throw new Error('WorkBuddyAcpAdapter closed or disposed during process rebuild')
        }
        params = {
          ...params,
          externalSessionId: params.externalSessionId ?? preservedExternalId
        }
      }
    }

    const launchSpec = this.resolveLaunchSpec()
    const wantTurbo = params.mode === 'turbo'
    const runtimeHolder: { current: WorkBuddySessionRuntime | null } = { current: null }

    const mergedClientOptions = {
      ...this.options.clientOptions,
      shouldIgnoreNonJsonStdout: (line: string) =>
        isWorkBuddyBenignBannerLine(line) ||
        Boolean(this.options.clientOptions?.shouldIgnoreNonJsonStdout?.(line)),
      env: {
        ...launchSpec.env,
        ...(this.options.clientOptions?.env ?? {})
      }
    }

    const client = new JsonRpcStdioClient(
      launchSpec.command,
      buildWorkBuddyAcpArgs(launchSpec, params.mode),
      params.cwd,
      {
        onNotification: (method, rawParams) => {
          const rt = runtimeHolder.current
          if (!rt) return
          if (method === 'session/update') {
            this.handleSessionUpdate(rt, rawParams)
          }
        },
        onServerRequest: (rpcId, method, rawParams) => {
          const rt = runtimeHolder.current
          if (!rt) return
          if (method === 'session/request_permission') {
            this.handlePermissionRequest(rt, rpcId, rawParams)
            return
          }
          client.respondError(rpcId, -32601, `Unsupported client method: ${method}`)
        },
        onStderr: (line) => {
          const rt = runtimeHolder.current
          if (!rt) return
          if (/fetch config failed/i.test(line) || isWorkBuddyBenignBannerLine(line)) {
            return
          }
          if (/warn|deprecated/i.test(line)) {
            rt.callbacks.onEvent(rt.sessionId, { type: 'warning', message: line })
          }
        },
        onExit: (code, signal, info) => {
          this.clients.delete(client)
          if (this.startingClients.get(params.sessionId) === client) {
            this.startingClients.delete(params.sessionId)
          }
          const rt = runtimeHolder.current
          const active = rt?.hasActiveTurn
          const message = client.describeExit(code, signal)
          if (rt) this.retireRuntime(rt)
          if (info?.intentional || rt?.terminalErrorEmitted) return
          if (code !== 0 || signal !== null || active) {
            if (rt) rt.terminalErrorEmitted = true
            const recipient = rt?.callbacks ?? callbacks
            recipient.onEvent(params.sessionId, {
              type: 'error',
              code: 'process-exited',
              fatal: true,
              recoverable: true,
              message
            })
          }
        }
      },
      undefined,
      mergedClientOptions
    )

    if (client.needsAsyncSpecResolution()) {
      const resolvedSpec = await client.resolveSpecAsync()
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('WorkBuddy session closed or adapter disposed during start')
      }
      client.start(resolvedSpec)
    } else {
      client.start()
    }
    this.clients.add(client)
    if (!internalOpts.deferPublish) {
      this.startingClients.set(params.sessionId, client)
    }

    try {
      const initResult = asRecord(
        await client.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false
            },
            clientInfo: { name: 'patchbay', version: '0.1.0' }
          },
          20_000
        )
      )
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('WorkBuddy session closed or adapter disposed during initialize')
      }

      const supportsHttpMcp = extractAgyHttpMcpCapability(initResult)
      let hostMcp: HostMcpEndpoint | null = null
      if (supportsHttpMcp && this.options.resolveHostMcp) {
        try {
          hostMcp = await this.options.resolveHostMcp(params.sessionId)
        } catch (err) {
          hostMcp = null
          callbacks.onEvent(params.sessionId, {
            type: 'warning',
            message: `Patchbay 宿主 MCP 服务启动超时或异常，本会话将不挂载内置会话管理工具：${
              err instanceof Error ? err.message : String(err)
            }`
          })
        }
      }
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('WorkBuddy session closed or adapter disposed during host MCP setup')
      }

      const hostMcpServers = hostMcp
        ? [
            {
              type: 'http',
              name: hostMcp.serverName,
              url: hostMcp.url,
              headers: hostMcp.headers
            }
          ]
        : []
      let hostMcpAttached = hostMcp !== null

      let sessionResult: Record<string, unknown> | null = null
      let loadedExistingSession = false
      const supportsLoadSession = extractAgyLoadSessionCapability(initResult)
      const requestedExtId = params.externalSessionId?.trim() || null

      if (requestedExtId) {
        if (!supportsLoadSession) {
          if (params.requireResume) {
            throw new Error(
              '当前 WorkBuddy CLI 未声明 session/load 能力，无法恢复指定历史会话，请新建会话或升级 CLI。'
            )
          }
        } else {
          try {
            const loaded = await client.request(
              'session/load',
              {
                sessionId: requestedExtId,
                cwd: params.cwd,
                mcpServers: hostMcpServers
              },
              20_000
            )
            sessionResult = { sessionId: requestedExtId, ...asRecord(loaded) }
            loadedExistingSession = true
          } catch (err) {
            if (this.isStaleSession(params.sessionId, expectedGen)) throw err
            if (hostMcpAttached) {
              try {
                const loadedFallback = await client.request(
                  'session/load',
                  {
                    sessionId: requestedExtId,
                    cwd: params.cwd,
                    mcpServers: []
                  },
                  20_000
                )
                hostMcpAttached = false
                sessionResult = { sessionId: requestedExtId, ...asRecord(loadedFallback) }
                loadedExistingSession = true
              } catch (fallbackErr) {
                if (this.isStaleSession(params.sessionId, expectedGen)) throw fallbackErr
                if (params.requireResume) throw fallbackErr
                sessionResult = null
              }
            } else {
              if (params.requireResume) throw err
              sessionResult = null
            }
          }
        }
      }

      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('WorkBuddy session closed or adapter disposed during session/load')
      }

      if (!sessionResult) {
        try {
          const created = await client.request(
            'session/new',
            {
              cwd: params.cwd,
              mcpServers: hostMcpServers
            },
            20_000
          )
          sessionResult = asRecord(created)
        } catch (err) {
          if (
            this.isStaleSession(params.sessionId, expectedGen) ||
            !hostMcpAttached ||
            !client.isRunning()
          ) {
            throw err
          }
          const createdFallback = await client.request(
            'session/new',
            {
              cwd: params.cwd,
              mcpServers: []
            },
            20_000
          )
          hostMcpAttached = false
          sessionResult = asRecord(createdFallback)
          callbacks.onEvent(params.sessionId, {
            type: 'warning',
            message: `Patchbay 宿主会话桥接挂载失败，已回退至标准 ACP 会话：${
              err instanceof Error ? err.message : String(err)
            }`
          })
        }
      }

      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('WorkBuddy session closed or adapter disposed during session/new')
      }

      const externalSessionId = toNonEmptyString(sessionResult.sessionId) ?? crypto.randomUUID()
      const activeModelId = extractAgyCurrentModelId(sessionResult)
      if (!requestedExtId && activeModelId) {
        this.discoveredDefaultModelId = activeModelId
      }
      const thoughtLevelConfig = extractAgyThoughtLevelConfig(sessionResult)
      const models = parseWorkBuddyAvailableModels(sessionResult, this.discoveredDefaultModelId)

      const runtime: WorkBuddySessionRuntime = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        client,
        launchVariant: launchSpec.variant,
        launchKey: this.buildLaunchKey(launchSpec),
        turboProcess: wantTurbo,
        externalSessionId,
        mode: params.mode,
        modeConfirmed: false,
        hostMcpAttached,
        availableModes: parseAgyAvailableModes(sessionResult),
        availableModels: models,
        supportsImagePrompt: extractAgyImagePromptCapability(initResult),
        supportsLoadSession,
        confirmedModel: activeModelId,
        thoughtLevelConfig,
        confirmedThoughtLevel: thoughtLevelConfig?.currentValue ?? null,
        hasActiveTurn: false,
        activeTurnSeq: null,
        activeTurnForceApproval: false,
        terminalErrorEmitted: false,
        toolMutations: new Map(),
        callbacks,
        approvals: new Map()
      }

      runtimeHolder.current = runtime

      const { model: resolvedModel, thoughtLevel: resolvedThoughtLevel } =
        resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
      const modeApplied = await this.applyModeToRuntime(runtime, params.mode)
      if (this.isStaleSession(params.sessionId, expectedGen) || !client.isRunning()) {
        throw new Error('WorkBuddy session closed or exited during initial mode setup')
      }

      if (!modeApplied) {
        // Brand-new session inherits CLI's startup `--permission-mode <mapped>` flag safely,
        // whereas a resumed historical session (or explicit tightening rebuild) MUST NOT assume
        // the old persisted session honored the stricter mode unless CLI confirms it.
        const mustConfirm =
          internalOpts.requireModeConfirmation || (loadedExistingSession && !wantTurbo)
        if (mustConfirm) {
          throw new Error(
            `WorkBuddy CLI 拒绝确认受限权限模式 (${params.mode})，已中止会话以防沿用高权限状态。`
          )
        }
        runtime.modeConfirmed = false
      } else {
        runtime.modeConfirmed = true
      }

      if (resolvedModel && resolvedModel !== runtime.confirmedModel) {
        await this.applyModelToRuntime(runtime, resolvedModel)
        if (this.isStaleSession(params.sessionId, expectedGen) || !client.isRunning()) {
          throw new Error('WorkBuddy session closed or exited during initial model setup')
        }
      }
      if (resolvedThoughtLevel && resolvedThoughtLevel !== runtime.confirmedThoughtLevel) {
        await this.applyThoughtLevelToRuntime(runtime, resolvedThoughtLevel)
        if (this.isStaleSession(params.sessionId, expectedGen) || !client.isRunning()) {
          throw new Error('WorkBuddy session closed or exited during initial thought level setup')
        }
      }

      if (!internalOpts.deferPublish) {
        this.publishRuntime(runtime, callbacks)
      }

      return { runtime, externalSessionId }
    } catch (err) {
      if (this.startingClients.get(params.sessionId) === client) {
        this.startingClients.delete(params.sessionId)
      }
      this.clients.delete(client)
      await client.kill().catch(() => {})
      throw err
    }
  }

  /**
   * Applies `mode` dynamically on a running ACP session.
   * Only updates `runtime.mode` and `runtime.modeConfirmed` when the CLI explicitly confirms.
   */
  private async applyModeToRuntime(
    runtime: WorkBuddySessionRuntime,
    mode: UnifiedMode
  ): Promise<boolean> {
    const targetMode = mapModeToWorkBuddyAcp(mode, runtime.availableModes)
    try {
      await runtime.client.request(
        'session/set_mode',
        {
          sessionId: runtime.externalSessionId,
          modeId: targetMode
        },
        15_000
      )
      runtime.mode = mode
      runtime.modeConfirmed = true
      return true
    } catch {
      try {
        await runtime.client.request(
          'session/set_config_option',
          {
            sessionId: runtime.externalSessionId,
            configId: 'mode',
            value: targetMode
          },
          15_000
        )
        runtime.mode = mode
        runtime.modeConfirmed = true
        return true
      } catch {
        return false
      }
    }
  }

  private async ensureRuntimeModeEnforced(
    sessionId: string,
    mode: UnifiedMode,
    callbacks?: AgentAdapterCallbacks
  ): Promise<WorkBuddySessionRuntime> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      throw new Error('WorkBuddy session is not running')
    }

    const wantTurbo = mode === 'turbo'
    const isTightening = MODE_PRIVILEGE_RANK[mode] < MODE_PRIVILEGE_RANK[runtime.mode]
    const needsProcessSwitch = runtime.turboProcess !== wantTurbo

    if (!needsProcessSwitch) {
      if (runtime.mode === mode && runtime.modeConfirmed) return runtime
      const confirmed = await this.applyModeToRuntime(runtime, mode)
      if (confirmed) return runtime
      if (!isTightening && runtime.mode === mode) {
        // Brand-new non-tightening process already launched with matching --permission-mode flag
        return runtime
      }
      if (!isTightening) {
        runtime.callbacks.onEvent(sessionId, {
          type: 'warning',
          message: `WorkBuddy 切换权限模式至 ${mode} 未获底层确认，继续保持当前模式 (${runtime.mode})。`
        })
        return runtime
      }
    }

    // Tightening failed dynamically, or switching to/from turbo process:
    // never leave a higher-privilege process running under a stricter requested mode.
    if (runtime.hasActiveTurn) {
      if (isTightening || runtime.turboProcess) {
        const confirmed = await this.applyModeToRuntime(runtime, mode)
        if (confirmed && !runtime.turboProcess) {
          return runtime
        }
        await this.closeSessionInternal(sessionId, true)
        throw new Error(
          `WorkBuddy 无法在运行中动态收紧权限至 ${mode}，已中止高权限子进程以确保安全。`
        )
      }
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: `权限已切换为 ${mode}，当前回合将继续在现有进程中运行，新进程将在下一回合生效。`
      })
      return runtime
    }

    const { cwd, externalSessionId, confirmedModel, confirmedThoughtLevel } = runtime
    const cb = callbacks ?? runtime.callbacks
    await this.closeSessionInternal(sessionId, true)

    // For tightening rebuilds, require explicit mode confirmation from CLI when resuming,
    // or fail closed instead of silently letting an unconfirmed process continue.
    const { runtime: rebuilt } = await this.ensureSessionInternal(
      {
        sessionId,
        cwd,
        mode,
        model: confirmedModel,
        thoughtLevel: confirmedThoughtLevel,
        externalSessionId
      },
      cb,
      {
        deferPublish: false,
        requireModeConfirmation: isTightening || !wantTurbo
      }
    )
    if (!rebuilt.client.isRunning() || rebuilt.mode !== mode || !rebuilt.modeConfirmed) {
      await this.closeSessionInternal(sessionId, true)
      throw new Error(`WorkBuddy 无法确认受限权限模式 (${mode})，已中止并拒绝继续执行。`)
    }
    return rebuilt
  }

  private async applyModelToRuntime(
    runtime: WorkBuddySessionRuntime,
    modelId: string
  ): Promise<void> {
    try {
      await runtime.client.request(
        'session/set_model',
        {
          sessionId: runtime.externalSessionId,
          modelId
        },
        15_000
      )
      runtime.confirmedModel = modelId
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'session.meta',
        activeModel: modelId
      })
    } catch (err) {
      try {
        await runtime.client.request(
          'session/set_config_option',
          {
            sessionId: runtime.externalSessionId,
            configId: 'model',
            value: modelId
          },
          15_000
        )
        runtime.confirmedModel = modelId
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'session.meta',
          activeModel: modelId
        })
      } catch {
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: `WorkBuddy 切换模型 "${modelId}" 失败，继续使用当前模型：${
            err instanceof Error ? err.message : String(err)
          }`
        })
      }
    }
  }

  private async applyThoughtLevelToRuntime(
    runtime: WorkBuddySessionRuntime,
    thoughtLevel: string
  ): Promise<void> {
    const configId = runtime.thoughtLevelConfig?.configId ?? 'thought_level'
    const normalized = thoughtLevel.trim().toLowerCase()
    if (!normalized) return
    try {
      await runtime.client.request(
        'session/set_config_option',
        {
          sessionId: runtime.externalSessionId,
          configId,
          value: normalized
        },
        15_000
      )
      runtime.confirmedThoughtLevel = normalized
    } catch {
      // Non-fatal: some WorkBuddy models do not expose configurable effort
    }
  }

  async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void> {
    this.abortRequested.delete(params.sessionId)
    const mySeq = (this.promptSeq.get(params.sessionId) ?? 0) + 1
    this.promptSeq.set(params.sessionId, mySeq)

    // Strict single-turn isolation: if a prior turn is still stuck on an existing runtime,
    // terminate that process before starting the new turn so stale callbacks/events cannot bleed in.
    const existingBefore = this.sessions.get(params.sessionId)
    if (existingBefore && existingBefore.hasActiveTurn) {
      await this.closeSessionInternal(params.sessionId, true)
      if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) {
        return
      }
    }

    await this.ensureSession(
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mode: params.mode,
        model: params.model,
        thoughtLevel: params.thoughtLevel,
        externalSessionId: params.externalSessionId
      },
      callbacks
    )

    if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) {
      return
    }

    let runtime = this.sessions.get(params.sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      throw new Error('WorkBuddy session is not running')
    }

    if (runtime.hasActiveTurn) {
      await this.closeSessionInternal(params.sessionId, true)
      if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) return
      await this.ensureSession(
        {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mode: params.mode,
          model: params.model,
          thoughtLevel: params.thoughtLevel,
          externalSessionId: params.externalSessionId
        },
        callbacks
      )
      if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) return
      runtime = this.sessions.get(params.sessionId)
      if (!runtime || !runtime.client.isRunning()) {
        throw new Error('WorkBuddy session is not running')
      }
    }

    if (runtime.mode !== params.mode || runtime.turboProcess !== (params.mode === 'turbo')) {
      runtime = await this.ensureRuntimeModeEnforced(params.sessionId, params.mode, callbacks)
      if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) {
        return
      }
    }

    const { model: resolvedModel, thoughtLevel: resolvedThoughtLevel } =
      resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
    if (resolvedModel && resolvedModel !== runtime.confirmedModel) {
      await this.applyModelToRuntime(runtime, resolvedModel)
      if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) {
        return
      }
    }
    if (resolvedThoughtLevel && resolvedThoughtLevel !== runtime.confirmedThoughtLevel) {
      await this.applyThoughtLevelToRuntime(runtime, resolvedThoughtLevel)
      if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) {
        return
      }
    }

    if (!runtime.client.isRunning() || this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) {
      return
    }

    runtime.callbacks = callbacks
    runtime.terminalErrorEmitted = false
    runtime.hasActiveTurn = true
    runtime.activeTurnSeq = mySeq
    runtime.activeTurnForceApproval = params.forceApproval === true
    runtime.toolMutations.clear()
    this.idleReaper.touch(params.sessionId)

    const turnId = `wb-turn-${crypto.randomUUID()}`
    callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })

    const promptBlocks = buildAgyPromptBlocks(
      params.text,
      params.attachments,
      runtime.supportsImagePrompt
    )

    runtime.client.watchTurn(
      this.options,
      () => runtime.approvals.size > 0,
      (timeoutMsg) => {
        if (
          runtime.activeTurnSeq !== mySeq ||
          this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)
        ) {
          return
        }
        runtime.terminalErrorEmitted = true
        this.cancelPendingApprovals(runtime)
        callbacks.onEvent(params.sessionId, {
          type: 'error',
          code: 'heartbeat-timeout',
          fatal: true,
          recoverable: true,
          message: timeoutMsg
        })
        void this.closeSessionInternal(params.sessionId, true)
      }
    )

    try {
      // Pass timeoutMs = 0 so long turns and human approvals are never killed at 120s;
      // cancellation is bounded by abortTurn's finite grace timer.
      const result = asRecord(
        await runtime.client.request(
          'session/prompt',
          {
            sessionId: runtime.externalSessionId,
            prompt: promptBlocks
          },
          0
        )
      )

      if (runtime.activeTurnSeq === mySeq) {
        this.clearAbortTimer(runtime)
        runtime.client.stopHeartbeat()
        runtime.hasActiveTurn = false
        runtime.activeTurnSeq = null
        runtime.activeTurnForceApproval = false
      }

      if (this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)) {
        return
      }

      const stopReason =
        toNonEmptyString(result.stopReason) ??
        toNonEmptyString(result.stop_reason) ??
        'end_turn'

      const usage = normalizeWorkBuddyUsage(result.usage, {
        used: runtime.latestContextUsed,
        window: runtime.latestContextWindow
      })

      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId,
        stopReason,
        usage,
        model: runtime.confirmedModel ?? resolvedModel ?? undefined
      })
    } catch (err) {
      if (runtime.activeTurnSeq === mySeq) {
        this.clearAbortTimer(runtime)
        runtime.client.stopHeartbeat()
        this.cancelPendingApprovals(runtime)
        runtime.hasActiveTurn = false
        runtime.activeTurnSeq = null
        runtime.activeTurnForceApproval = false
      }

      if (
        this.abortRequested.has(params.sessionId) ||
        this.isPromptAbortedOrSuperseded(params.sessionId, mySeq)
      ) {
        return
      }

      const classified = classifyWorkBuddyRpcError(err)
      if (!runtime.terminalErrorEmitted) {
        runtime.terminalErrorEmitted = true
        callbacks.onEvent(params.sessionId, {
          type: 'error',
          code: classified.code,
          fatal: true,
          recoverable: classified.recoverable,
          message: classified.message
        })
      }
    } finally {
      if (this.promptSeq.get(params.sessionId) === mySeq) {
        this.clearAbortTimer(runtime)
        runtime.client.stopHeartbeat()
        this.cancelPendingApprovals(runtime)
        runtime.hasActiveTurn = false
        runtime.activeTurnSeq = null
        runtime.activeTurnForceApproval = false
        runtime.toolMutations.clear()
        if (this.sessions.get(params.sessionId) === runtime) {
          this.idleReaper.touch(params.sessionId)
          this.idleReaper.sweep()
        }
      }
    }
  }

  private isRuntimeTurnLive(runtime: WorkBuddySessionRuntime): boolean {
    if (!runtime.hasActiveTurn || runtime.activeTurnSeq === null) return false
    return !this.isPromptAbortedOrSuperseded(runtime.sessionId, runtime.activeTurnSeq)
  }

  private handleSessionUpdate(runtime: WorkBuddySessionRuntime, rawParams: unknown): void {
    const params = asRecord(rawParams)
    const update = asRecord(params.update ?? params)
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    const isTurnActive = this.isRuntimeTurnLive(runtime)

    switch (kind) {
      case 'agent_message_chunk': {
        if (!isTurnActive) break
        const content = asRecord(update.content)
        if (typeof content.text === 'string' && content.text.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'text.delta',
            text: content.text
          })
        }
        break
      }
      case 'agent_thought_chunk':
      case 'thought_chunk': {
        if (!isTurnActive) break
        const content = asRecord(update.content)
        if (typeof content.text === 'string' && content.text.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'thinking.delta',
            text: content.text
          })
        }
        break
      }
      case 'usage_update': {
        const rawUsed = update.used
        const rawSize = update.size
        const hasValidUsed =
          typeof rawUsed === 'number' && Number.isFinite(rawUsed) && rawUsed >= 0
        const hasValidSize =
          typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0
        if (hasValidUsed) runtime.latestContextUsed = Math.floor(rawUsed)
        if (hasValidSize) runtime.latestContextWindow = Math.floor(rawSize)
        if (hasValidUsed || hasValidSize) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'usage.updated',
            usage: {
              engine: 'workbuddy',
              contextOnly: true,
              inputTokens: 0,
              outputTokens: 0,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              contextUsed: runtime.latestContextUsed,
              contextWindow: runtime.latestContextWindow
            }
          })
        }
        break
      }
      case 'available_commands_update': {
        const rawList = Array.isArray(update.availableCommands)
          ? update.availableCommands
          : Array.isArray(update.available_commands)
            ? update.available_commands
            : []
        const commands: EngineCommandOption[] = []
        for (const item of rawList) {
          const rec = asRecord(item)
          const name = toNonEmptyString(rec.name)
          if (!name) continue
          const description = toNonEmptyString(rec.description) ?? undefined
          commands.push(description ? { name, description } : { name })
        }
        if (commands.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            commands
          })
        }
        break
      }
      case 'config_option_update':
      case 'config_options_update': {
        const updatedModelId = extractAgyCurrentModelId(update)
        if (updatedModelId && updatedModelId !== runtime.confirmedModel) {
          runtime.confirmedModel = updatedModelId
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            activeModel: updatedModelId
          })
        }
        const updatedThought = extractAgyThoughtLevelConfig(update)
        if (updatedThought) {
          runtime.thoughtLevelConfig = updatedThought
          if (updatedThought.currentValue) {
            runtime.confirmedThoughtLevel = updatedThought.currentValue
          }
        }
        break
      }
      case 'session_info_update': {
        const title = toNonEmptyString(update.title)
        if (title) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            title
          })
        }
        break
      }
      case 'plan': {
        if (!isTurnActive) break
        const extracted = extractAgyStepsUpdate(update)
        if (extracted) {
          const steps: AgentStepItem[] = extracted.steps
          const signature = JSON.stringify({ steps, explanation: extracted.explanation ?? null })
          if (runtime.lastStepsSignature !== signature) {
            runtime.lastStepsSignature = signature
            runtime.callbacks.onEvent(runtime.sessionId, {
              type: 'steps.updated',
              steps,
              explanation: extracted.explanation
            })
          }
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (!isTurnActive) break
        const callId =
          toNonEmptyString(update.toolCallId) ??
          toNonEmptyString(update.id) ??
          crypto.randomUUID()
        const rawTitle = toNonEmptyString(update.title) ?? toNonEmptyString(update.name) ?? 'tool'
        const rawStatus = (toNonEmptyString(update.status) ?? 'running').toLowerCase()
        const status: 'running' | 'done' | 'error' =
          rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'succeeded'
            ? 'done'
            : rawStatus === 'failed' ||
                rawStatus === 'error' ||
                rawStatus === 'cancelled' ||
                rawStatus === 'canceled'
              ? 'error'
              : 'running'

        const rawInput = update.rawInput ?? update.input ?? update.arguments
        const argsPreview =
          rawInput !== undefined
            ? clampBoundedText(
                typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput),
                TOOL_ARGS_CORE_MAX_CHARS
              )
            : ''
        const outputText = extractAgyToolCallContentText(update)
        const outputPreview = outputText
          ? clampBoundedText(outputText, TOOL_OUTPUT_CORE_MAX_CHARS)
          : undefined

        const prevMutation = runtime.toolMutations.get(callId)
        const nextMutation = classifyAgyToolCall(update, { hasExisting: prevMutation !== undefined })
        const mergedMutation = mergeToolMutationScopes(prevMutation, nextMutation)
        setBoundedMapEntry(runtime.toolMutations, callId, mergedMutation)
        if (mergedMutation.kind === 'paths' && mergedMutation.paths.length > 0) {
          runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, mergedMutation.paths)
        }

        const hostCall = runtime.hostMcpAttached ? extractPatchbayHostMcpCall(update) : null
        const displayName = hostCall
          ? formatPatchbayHostMcpSummary(hostCall.toolName, hostCall.arguments)
          : rawTitle

        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'tool.call',
          callId,
          name: displayName,
          argsPreview,
          status,
          ...(outputPreview ? { outputPreview } : {}),
          mutation: mergedMutation,
          mayMutateFiles: mergedMutation.kind !== 'none'
        })
        break
      }
      default:
        break
    }
  }

  private handlePermissionRequest(
    runtime: WorkBuddySessionRuntime,
    rpcId: string | number,
    rawParams: unknown
  ): void {
    // Reject late or stray permission requests when the turn was cancelled/aborted
    const isCompacting = this.compactingSessions.has(runtime.sessionId)
    if (!isCompacting && !this.isRuntimeTurnLive(runtime)) {
      runtime.client.respond(rpcId, { outcome: { outcome: 'cancelled' } })
      return
    }

    const params = asRecord(rawParams)
    const toolCall = asRecord(params.toolCall ?? params)
    const options = Array.isArray(params.options) ? params.options.map(asRecord) : []

    // Strictly select verified one-shot options across ALL fields (direction-consistent, non-persistent)
    const allowOptionId = pickStrictOneShotOptionId(options, 'allow')
    const denyOptionId = pickStrictOneShotOptionId(options, 'deny')

    const forceApprovalActive = this.isApprovalForced(runtime)
    const hostCall = runtime.hostMcpAttached ? extractPatchbayHostMcpCall(toolCall) : null
    const isHostReadOnly = hostCall ? PATCHBAY_HOST_MCP_READ_ONLY_TOOLS.has(hostCall.toolName) : false
    const isHostMutating = hostCall ? PATCHBAY_HOST_MCP_MUTATING_TOOLS.has(hostCall.toolName) : false

    const diffPreviews = extractAgyApprovalDiffPreviews(params)
    const normalizedToolCall: Record<string, unknown> =
      toolCall.rawInput !== undefined
        ? toolCall
        : {
            ...toolCall,
            rawInput: toolCall.input ?? toolCall.arguments ?? toolCall.args
          }
    const evalTargets = hostCall
      ? { paths: [] as string[], truncated: false }
      : extractAgyApprovalTargets(normalizedToolCall, diffPreviews)
    const filePaths = evalTargets.paths

    const rawKind = (toNonEmptyString(toolCall.kind) ?? '').toLowerCase()
    const rawTitle = toNonEmptyString(toolCall.title) ?? toNonEmptyString(toolCall.name) ?? '执行操作'
    const isCommandKind =
      rawKind === 'execute' ||
      rawKind === 'command' ||
      rawKind === 'shell' ||
      /bash|shell|powershell|cmd|terminal/i.test(rawTitle)
    const isFileKind =
      rawKind === 'edit' ||
      rawKind === 'write' ||
      rawKind === 'delete' ||
      rawKind === 'move'
    const hasCommandTarget = Boolean(evalTargets.command)

    // Command semantics strictly take precedence over filePaths so an `execute` tool carrying
    // `locations[].path` or `rawInput.path` can NEVER be downgraded to `file` and bypass command hard-guards.
    const kind: 'file' | 'command' | 'other' = hostCall
      ? 'other'
      : isCommandKind || hasCommandTarget
        ? 'command'
        : isFileKind || filePaths.length > 0
          ? 'file'
          : 'other'
    const summary = hostCall
      ? formatPatchbayHostMcpSummary(hostCall.toolName, hostCall.arguments)
      : rawTitle

    // Flag targetMissing when structured targets are absent OR contradictory mixed file+command semantics occur,
    // preventing ApprovalRuleEngine from falling back to display `summary` or auto-allowing unverified mixed actions.
    const hasContradictoryMixedTarget = !hostCall && isFileKind && hasCommandTarget
    const targetMissing =
      !hostCall &&
      (hasContradictoryMixedTarget ||
        (kind === 'command' && !hasCommandTarget) ||
        (kind === 'file' && filePaths.length === 0))

    // Auto-allow safe Patchbay host MCP tools ONLY when forceApproval is NOT active
    if (hostCall && !forceApprovalActive && allowOptionId) {
      const shouldAutoAllow =
        isHostReadOnly ||
        (isHostMutating && (runtime.mode === 'auto' || runtime.mode === 'turbo'))
      if (shouldAutoAllow) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: allowOptionId }
        })
        return
      }
    }

    // Hard read-only mode lock: default-deny ALL permission requests using strictly one-shot deny or cancelled
    if (runtime.mode === 'read-only') {
      if (denyOptionId) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: denyOptionId }
        })
      } else {
        runtime.client.respond(rpcId, { outcome: { outcome: 'cancelled' } })
      }
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `只读模式锁已自动拦截 WorkBuddy 权限请求：${summary}`
      })
      return
    }

    // Turbo mode auto-approves ONLY when forceApproval is NOT active and an explicit one-shot allow exists
    if (runtime.mode === 'turbo' && !forceApprovalActive && allowOptionId) {
      if (filePaths.length > 0) {
        runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, filePaths)
      }
      runtime.client.respond(rpcId, {
        outcome: { outcome: 'selected', optionId: allowOptionId }
      })
      return
    }

    const requestId = `wb-perm-${crypto.randomUUID()}`
    runtime.approvals.set(requestId, {
      rpcId,
      allowOptionId,
      denyOptionId,
      ...(filePaths.length > 0 ? { filePaths } : {})
    })

    // Invariant #4: Never pass raw protocol payload across adapter boundary
    runtime.callbacks.onEvent(runtime.sessionId, {
      type: 'approval.request',
      requestId,
      kind,
      summary: allowOptionId ? summary : `${summary}（未提供一次性允许选项，放行将取消请求）`,
      ...(diffPreviews && diffPreviews.length > 0 ? { diffPreviews } : {}),
      rawPayload: {
        kind,
        summary,
        ...(evalTargets.command ? { command: evalTargets.command } : {}),
        ...(filePaths.length > 0 ? { paths: filePaths } : {}),
        ...(evalTargets.truncated ? { truncated: true } : {}),
        ...(targetMissing ? { targetMissing: true } : {}),
        ...(diffPreviews ? { diffCount: diffPreviews.length } : {})
      }
    })
  }

  async setMode(sessionId: string, mode: UnifiedMode): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) return
    await this.ensureRuntimeModeEnforced(sessionId, mode)
  }

  async respondApproval(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny'
  ): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    const pending = runtime.approvals.get(requestId)
    if (!pending) return
    runtime.approvals.delete(requestId)

    const effectiveDecision = runtime.mode === 'read-only' ? 'deny' : decision
    if (decision === 'allow' && effectiveDecision === 'deny') {
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: '当前处于只读模式锁，已拒绝放行挂起的审批请求。'
      })
    }

    if (effectiveDecision === 'allow' && !pending.allowOptionId) {
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: '未提供一次性放行选项，已取消权限请求以防授予永久授权。'
      })
      runtime.client.respond(pending.rpcId, { outcome: { outcome: 'cancelled' } })
      return
    }

    if (effectiveDecision === 'allow' && pending.allowOptionId) {
      if (pending.filePaths && pending.filePaths.length > 0) {
        runtime.callbacks.onTurnDiffPaths?.(sessionId, pending.filePaths)
      }
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'selected', optionId: pending.allowOptionId }
      })
    } else if (effectiveDecision === 'deny' && pending.denyOptionId) {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'selected', optionId: pending.denyOptionId }
      })
    } else {
      runtime.client.respond(pending.rpcId, { outcome: { outcome: 'cancelled' } })
    }
  }

  async abortTurn(sessionId: string): Promise<void> {
    this.abortRequested.add(sessionId)
    const curSeq = this.promptSeq.get(sessionId) ?? 0
    this.abortedUpToSeq.set(sessionId, Math.max(this.abortedUpToSeq.get(sessionId) ?? 0, curSeq))

    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.cancelPendingApprovals(runtime)
    if (!runtime.client.isRunning()) return

    try {
      runtime.client.notify('session/cancel', {
        sessionId: runtime.externalSessionId
      })
    } catch {
      // Ignore notification failure on dying process
    }

    // Arm a finite grace timer so an unresponsive CLI under timeoutMs=0 cannot hang forever
    if (runtime.hasActiveTurn && runtime.activeTurnSeq === curSeq && !runtime.abortTimer) {
      const targetRuntime = runtime
      targetRuntime.abortTimer = setTimeout(() => {
        targetRuntime.abortTimer = undefined
        if (
          targetRuntime.hasActiveTurn &&
          targetRuntime.activeTurnSeq === curSeq &&
          targetRuntime.client.isRunning()
        ) {
          this.retireRuntime(targetRuntime)
          this.clients.delete(targetRuntime.client)
          void targetRuntime.client.kill().catch(() => {})
        }
      }, this.abortGraceMs)
      targetRuntime.abortTimer.unref?.()
    }
  }

  async compactSession(
    sessionId: string,
    checkpointMarkdown: string,
    callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }> {
    const runtime = this.sessions.get(sessionId)
    // Never invent process.cwd() when no live runtime exists (evicted or cold-started).
    if (!runtime || !runtime.client.isRunning()) {
      return { method: 'checkpoint-handoff-ready' }
    }

    runtime.callbacks = callbacks
    this.compactingSessions.add(sessionId)
    const startGen = this.closedGenerations.get(sessionId) ?? 0

    try {
      const compactRes = asRecord(
        await runtime.client.request(
          'session/prompt',
          {
            sessionId: runtime.externalSessionId,
            prompt: [{ type: 'text', text: `/compact ${checkpointMarkdown.slice(0, 600)}` }]
          },
          60_000
        )
      )
      const compactStop = (
        toNonEmptyString(compactRes.stopReason) ??
        toNonEmptyString(compactRes.stop_reason) ??
        ''
      ).toLowerCase()
      if (compactStop === 'cancelled' || compactStop === 'canceled') {
        throw new Error('WorkBuddy /compact was cancelled')
      }
      const compactUsage = normalizeWorkBuddyUsage(compactRes.usage, {
        used: runtime.latestContextUsed,
        window: runtime.latestContextWindow
      })
      if (hasBillableUsage(compactUsage)) {
        callbacks.onEvent(sessionId, {
          type: 'usage.updated',
          usage: {
            ...compactUsage,
            completeness: 'exact',
            scope: 'compact'
          }
        })
      }
      return { method: 'workbuddy:/compact' }
    } catch (err) {
      if (
        this.disposed ||
        (this.closedGenerations.get(sessionId) ?? 0) !== startGen ||
        this.sessions.get(sessionId) !== runtime
      ) {
        throw err
      }

      // Transactional fallback: build candidate runtime WITHOUT publishing or emitting externalSessionId
      // until checkpoint injection succeeds with a non-cancelled stopReason.
      const { cwd, mode, confirmedModel, confirmedThoughtLevel } = runtime
      const { runtime: candidateRuntime, externalSessionId: newExtId } =
        await this.ensureSessionInternal(
          {
            sessionId,
            cwd,
            mode,
            model: confirmedModel,
            thoughtLevel: confirmedThoughtLevel,
            externalSessionId: null
          },
          callbacks,
          { deferPublish: true, requireModeConfirmation: false }
        )

      try {
        const injectRes = asRecord(
          await candidateRuntime.client.request(
            'session/prompt',
            {
              sessionId: newExtId,
              prompt: [
                {
                  type: 'text',
                  text: `以下是上一阶段上下文压缩后的 Checkpoint 交接摘要，请仅记住上下文并回复“已接收检查点”，不要修改任何文件：\n\n${checkpointMarkdown}`
                }
              ]
            },
            60_000
          )
        )
        const stopReason = (
          toNonEmptyString(injectRes.stopReason) ??
          toNonEmptyString(injectRes.stop_reason) ??
          'end_turn'
        ).toLowerCase()
        if (stopReason === 'cancelled' || stopReason === 'canceled' || stopReason === 'error') {
          throw new Error(`WorkBuddy checkpoint injection aborted (stopReason=${stopReason})`)
        }
        if (this.isStaleSession(sessionId, startGen) || !candidateRuntime.client.isRunning()) {
          throw new Error('WorkBuddy session closed or exited during checkpoint injection')
        }
      } catch (injectErr) {
        // Roll back candidate runtime completely; preserve original runtime/pointer untouched
        this.clients.delete(candidateRuntime.client)
        await candidateRuntime.client.kill().catch(() => {})
        throw injectErr
      }

      // Commit: retire old runtime and publish the verified continuation runtime
      if (this.sessions.get(sessionId) === runtime) {
        this.retireRuntime(runtime)
        this.clients.delete(runtime.client)
        await runtime.client.kill().catch(() => {})
      }
      this.publishRuntime(candidateRuntime, callbacks)

      return {
        method: 'workbuddy:clean-session-handoff',
        newExternalSessionId: newExtId
      }
    } finally {
      this.compactingSessions.delete(sessionId)
      if (!this.disposed && this.sessions.has(sessionId)) {
        this.idleReaper.sweep(sessionId)
      }
    }
  }

  getTrackedSessionIds(): string[] {
    return [
      ...new Set<string>([
        ...this.sessions.keys(),
        ...this.startingClients.keys(),
        ...this.ensuringSessions.keys()
      ])
    ]
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.closeSessionInternal(sessionId, false)
  }

  private async closeSessionInternal(sessionId: string, preservePromptSeq: boolean): Promise<void> {
    this.closedGenerations.set(sessionId, (this.closedGenerations.get(sessionId) ?? 0) + 1)
    if (!preservePromptSeq) {
      const curSeq = this.promptSeq.get(sessionId) ?? 0
      if (curSeq > 0) {
        this.closedUpToSeq.set(sessionId, Math.max(this.closedUpToSeq.get(sessionId) ?? 0, curSeq))
      }
    }
    this.abortRequested.delete(sessionId)

    const starting = this.startingClients.get(sessionId)
    if (starting) {
      this.startingClients.delete(sessionId)
      this.clients.delete(starting)
      await starting.kill().catch(() => {})
    }

    const runtime = this.sessions.get(sessionId)
    try {
      if (!runtime) {
        this.idleReaper.delete(sessionId)
        return
      }
      this.retireRuntime(runtime)
      this.clients.delete(runtime.client)
      await runtime.client.kill().catch(() => {})
    } finally {
      this.pruneSessionMetaMaps(sessionId)
    }
  }

  private pruneSessionMetaMaps(keepSessionId: string): void {
    const isProtected = (sid: string) =>
      sid === keepSessionId ||
      this.sessions.has(sid) ||
      this.startingClients.has(sid) ||
      this.ensuringSessions.has(sid) ||
      this.compactingSessions.has(sid)
    pruneInactiveMapEntries(this.closedGenerations, isProtected)
    pruneInactiveMapEntries(this.promptSeq, isProtected)
    pruneInactiveMapEntries(this.abortedUpToSeq, isProtected)
    pruneInactiveMapEntries(this.closedUpToSeq, isProtected)
  }

  async closeAllSessions(): Promise<void> {
    const sessionIds = new Set<string>([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])
    await Promise.allSettled([...sessionIds].map((sid) => this.closeSession(sid)))
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.idleReaper.stop()
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    for (const rt of this.sessions.values()) {
      this.clearAbortTimer(rt)
    }
    const allClients = Array.from(this.clients)
    this.sessions.clear()
    this.startingClients.clear()
    this.clients.clear()
    await Promise.allSettled(allClients.map((client) => client.kill()))
  }

  disposeAllSync(): void {
    this.disposed = true
    this.idleReaper.stop()
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) {
      this.clearAbortTimer(rt)
      this.retireRuntime(rt)
    }
    this.sessions.clear()
    for (const client of this.clients) {
      client.killSync()
    }
    this.clients.clear()
  }
}
