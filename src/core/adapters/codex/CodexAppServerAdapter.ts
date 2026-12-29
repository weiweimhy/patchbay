import crypto from 'node:crypto'
import { asRecord, setBoundedMapEntry } from '@shared/runtimeGuards'
import { IdleRuntimeReaper, pruneInactiveMapEntries } from '../IdleRuntimeReaper'
import {
  clampBoundedText,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import {
  hasBillableUsage,
  type ApprovalDiffPreview,
  type ToolAutoReviewInfo,
  type ToolMutationScope,
  type UnifiedMode,
  type UnifiedUsage
} from '@shared/events'
import { CodexThreadUsageTracker } from './codexUsageTracker'
import { classifyCodexItem, mergeToolMutationScopes } from '../../diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  type HostMcpEndpoint
} from '../../mcp/PatchbayHostMcpServer'
import type {
  SubagentStatus,
  SubagentWorkItem
} from '@shared/types'
import { resolveAdapterModelAndEffort } from '@shared/modelSpec'
import { normalizeWorktreePathKey } from '../../vcs/GitWorktreeService'
import { parseCodexModelListResult } from '../../services/ModelDiscoveryService'
import { parseCodexRateLimitsPayload } from '../../services/CodexQuotaService'
import type { InitializeParams } from './generated/InitializeParams'
import type { ReasoningEffort } from './generated/ReasoningEffort'
import type { ReasoningSummary } from './generated/ReasoningSummary'
import type { ReviewDecision } from './generated/ReviewDecision'
import type { GrantedPermissionProfile } from './generated/v2/GrantedPermissionProfile'
import type { PermissionsRequestApprovalResponse } from './generated/v2/PermissionsRequestApprovalResponse'
import type { ServerRequestResolvedNotification } from './generated/v2/ServerRequestResolvedNotification'
import type { ThreadCompactStartParams } from './generated/v2/ThreadCompactStartParams'
import type { ThreadForkParams } from './generated/v2/ThreadForkParams'
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams'
import type { ThreadStartParams } from './generated/v2/ThreadStartParams'
import type { ThreadTokenUsageUpdatedNotification } from './generated/v2/ThreadTokenUsageUpdatedNotification'
import type { ToolRequestUserInputResponse } from './generated/v2/ToolRequestUserInputResponse'
import type { TurnStartParams } from './generated/v2/TurnStartParams'
import type { TurnSteerParams } from './generated/v2/TurnSteerParams'
import type { TurnSteerResponse } from './generated/v2/TurnSteerResponse'
import { JsonRpcStdioClient, type StdioAdapterOptions } from '../JsonRpcStdioClient'
import type {
  AgentAdapterCallbacks,
  AgentForkSessionParams,
  AgentForkSessionResult,
  AgentPromptParams,
  AgentStartSessionParams,
  AgentSteerParams,
  AgentSteerResult,
  IAgentAdapter
} from '../types'
import {
  appendCodexSubagentEntry,
  applyCodexSubagentNotification,
  MAX_CODEX_SUBAGENT_TEXT_CHARS,
  upsertTrackedCodexSubagent
} from './codexSubagentTracker'
import {
  buildAbortedCodexServerResponse,
  buildCodexApprovalResponse,
  buildCodexHostMcpConfig,
  buildCodexUserInputResponse,
  buildCodexUserInputs,
  classifyCodexSteerError,
  classifyCodexTurnError,
  cloneSubagentWorkItem,
  deriveCodexSubagentRole,
  extractCodexEvalCommand,
  extractCodexFileApprovalPaths,
  extractCodexGuardianAutoReview,
  extractCodexPatchPaths,
  extractCodexPatchPreviews,
  extractCodexPermissionApprovalPaths,
  extractCodexPlanSteps,
  extractCodexStrictReviewNotice,
  extractCodexTurnDiffPaths,
  extractCodexUserInputQuestions,
  formatCodexCommandApprovalSummary,
  formatCodexModelReroutedWarning,
  formatCodexPermissionsApprovalSummary,
  isUnsupportedThreadConfigError,
  mapCodexCollabStatus,
  mapCodexThreadStatusToSubagentStatus,
  mapModeToCodexPolicy,
  normalizeCodexReasoningSummary,
  normalizeCodexServiceTier,
  sanitizeStrictInlineText,
  toGrantedPermissionProfile,
  type CodexModePolicy,
  type TrackedCodexSubagent
} from './codexEventMappers'

export type { CodexModePolicy }
export {
  buildCodexHostMcpConfig,
  buildCodexUserInputs,
  classifyCodexSteerError,
  classifyCodexTurnError,
  extractCodexGuardianAutoReview,
  extractCodexPatchPaths,
  extractCodexPatchPreviews,
  extractCodexPlanSteps,
  extractCodexStrictReviewNotice,
  extractCodexTurnDiffPaths,
  extractCodexUserInputQuestions,
  formatCodexCommandApprovalSummary,
  formatCodexModelReroutedWarning,
  formatCodexPermissionsApprovalSummary,
  isUnsupportedThreadConfigError,
  mapModeToCodexPolicy,
  normalizeCodexReasoningSummary,
  normalizeCodexServiceTier,
  toGrantedPermissionProfile
}

interface PendingCodexApproval {
  rpcId: string | number
  method: string
  requestedPermissions?: GrantedPermissionProfile
  filePaths?: string[]
}

interface PendingCodexUserInput {
  rpcId: string | number
  questionIds: string[]
  optionLabelMap: Map<string, string>
}

const DEFAULT_ABORT_GRACE_MS = 3_000

export interface CodexAppServerAdapterOptions extends StdioAdapterOptions {
  resolveHostMcp?: (sessionId: string) => Promise<HostMcpEndpoint | null>
  isApprovalForced?: (sessionId: string) => boolean
  /** Grace window in ms after abortTurn before force-killing an unresponsive process. */
  abortGraceMs?: number
}

interface CodexToolSnapshot {
  name: string
  argsPreview: string
  status: 'running' | 'done' | 'error'
  outputPreview?: string
}

const MAX_RETIRED_SUBAGENT_SESSIONS = 30
const MAX_CACHED_PATCH_ITEMS = 64
const MAX_PRE_RUNTIME_NOTIFICATIONS = 64

interface CodexSessionRuntime {
  terminalErrorEmitted: boolean
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  threadId: string
  mode: UnifiedMode
  confirmedModel: string | null
  activeTurnModel: string | null
  activeTurnId: string | null
  activePromptSeq?: number
  confirmedActiveTurnSeq?: number
  inFlightTurnStarts?: Set<number>
  staleTurnIds?: Set<string>
  earlyCompletedTurns?: Map<string, { usage?: UnifiedUsage; model?: string; stopReason: string }>
  activeTurnForceApproval?: boolean
  compacting?: boolean
  compactObservedTurnCompleted?: boolean
  compactPendingCompletion?: boolean
  compactTurnId?: string | null
  compactPendingTimer?: ReturnType<typeof setTimeout>
  abortTimer?: ReturnType<typeof setTimeout>
  startingTurnPromise?: Promise<void>
  usageTracker: CodexThreadUsageTracker
  toolMutations?: Map<string, ToolMutationScope>
  toolAutoReviews?: Map<string, ToolAutoReviewInfo>
  toolSnapshots?: Map<string, CodexToolSnapshot>
  subagents?: Map<string, TrackedCodexSubagent>
  escalationReasonsByItemId?: Map<string, string>
  pendingStrictReviewReason?: string | null
  fileChangePatchesByItemId?: Map<string, ApprovalDiffPreview[]>
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingCodexApproval>
  pendingUserInputs: Map<string, PendingCodexUserInput>
  pendingTurnResolve?: () => void
  pendingTurnReject?: (err: Error) => void
}

export class CodexAppServerAdapter implements IAgentAdapter {
  private readonly abortRequested = new Set<string>()
  private readonly promptSeq = new Map<string, number>()
  private readonly abortedUpToSeq = new Map<string, number>()
  private readonly closedUpToSeq = new Map<string, number>()

  private isPromptAbortedOrSuperseded(sessionId: string, myPromptSeq: number): boolean {
    return (this.abortedUpToSeq.get(sessionId) ?? 0) >= myPromptSeq || (this.promptSeq.get(sessionId) ?? 0) !== myPromptSeq
  }

  private assertPromptNotClosed(sessionId: string, myPromptSeq: number): void {
    if ((this.closedUpToSeq.get(sessionId) ?? 0) >= myPromptSeq && !this.isPromptAbortedOrSuperseded(sessionId, myPromptSeq)) {
      throw new Error('Codex session closed during prompt execution')
    }
  }

  private hasForeignInFlightTurnStart(runtime: CodexSessionRuntime): boolean {
    return Boolean(runtime.inFlightTurnStarts && [...runtime.inFlightTurnStarts].some((seq) => seq !== runtime.activePromptSeq))
  }

  private interruptTurnBestEffort(runtime: CodexSessionRuntime, turnId: string, targetSeq?: number): void {
    if (!runtime.client.isRunning()) return
    this.clearAbortTimer(runtime)
    const seq = targetSeq ?? runtime.activePromptSeq ?? (this.promptSeq.get(runtime.sessionId) ?? 0)
    void runtime.client
      .request('turn/interrupt', { threadId: runtime.threadId, turnId }, 5_000)
      .catch(() => {})
      .finally(() => this.armAbortGraceKillTimer(runtime, seq))
  }

  private clearAbortTimer(runtime: CodexSessionRuntime): void {
    if (runtime.abortTimer) { clearTimeout(runtime.abortTimer); runtime.abortTimer = undefined }
  }

  private armAbortGraceKillTimer(runtime: CodexSessionRuntime, targetSeq: number, delayMs = this.abortGraceMs): void {
    const hasPendingTurn =
      runtime.activeTurnId !== null || runtime.pendingTurnResolve !== undefined || runtime.startingTurnPromise !== undefined
    if (runtime.abortTimer || runtime.activePromptSeq !== targetSeq || typeof runtime.client.kill !== 'function' || !runtime.client.isRunning() || !hasPendingTurn) {
      return
    }
    runtime.abortTimer = setTimeout(() => {
      runtime.abortTimer = undefined
      const stillPending =
        runtime.activeTurnId !== null || runtime.pendingTurnResolve !== undefined || runtime.startingTurnPromise !== undefined
      if (this.sessions.get(runtime.sessionId) === runtime && runtime.activePromptSeq === targetSeq && (this.promptSeq.get(runtime.sessionId) ?? 0) === targetSeq && stillPending && runtime.client.isRunning()) {
        runtime.terminalErrorEmitted = true
        this.retireRuntime(runtime, 'Codex turn abort timed out; process terminated')
        this.clients.delete(runtime.client)
        void runtime.client.kill().catch(() => {})
      }
    }, delayMs)
    runtime.abortTimer.unref?.()
  }

  private isRuntimeTurnAborted(runtime: CodexSessionRuntime): boolean {
    return !runtime.compacting && (
      this.abortRequested.has(runtime.sessionId) ||
      (runtime.activePromptSeq !== undefined && this.isPromptAbortedOrSuperseded(runtime.sessionId, runtime.activePromptSeq))
    )
  }

  private finishActiveTurn(runtime: CodexSessionRuntime, turnId: string, stopReason: string, usage?: UnifiedUsage, model?: string): void {
    this.clearAbortTimer(runtime)
    if (model) runtime.confirmedModel = model
    runtime.activeTurnModel = null
    runtime.toolMutations?.clear()
    this.clearTurnReviewState(runtime)
    this.cancelPendingTurnRequests(runtime)
    runtime.activeTurnId = null
    runtime.client.stopHeartbeat()
    const resolve = runtime.pendingTurnResolve
    runtime.pendingTurnResolve = undefined
    runtime.pendingTurnReject = undefined
    try {
      runtime.callbacks.onEvent(runtime.sessionId, { type: 'turn.completed', turnId, usage, ...(model ? { model } : {}), stopReason })
    } finally {
      resolve?.()
    }
  }
  private readonly closedGenerations = new Map<string, number>()
  private disposed = false
  public readonly engine = 'codex' as const
  public readonly supportsSteer = true
  private readonly sessions = new Map<string, CodexSessionRuntime>()

  // Includes clients that are still handshaking or waiting for their tree to exit.
  private readonly startingClients = new Map<string, JsonRpcStdioClient>()
  private readonly ensuringSessions = new Map<string, Promise<string>>()
  private readonly pendingModes = new Map<string, UnifiedMode>()
  private readonly modeUpdateSeq = new Map<string, number>()
  private nextModeSeq = 0
  private readonly clients = new Set<JsonRpcStdioClient>()
  private readonly inFlightOps = new Map<string, number>()
  private readonly retiredSubagentsBySession = new Map<string, SubagentWorkItem[]>()
  private readonly idleReaper: IdleRuntimeReaper
  private readonly abortGraceMs: number

  private beginInFlightOp(sessionId: string): () => void {
    this.inFlightOps.set(sessionId, (this.inFlightOps.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.inFlightOps.get(sessionId) ?? 0) - 1
      if (next <= 0) {
        this.inFlightOps.delete(sessionId)
      } else {
        this.inFlightOps.set(sessionId, next)
      }
    }
  }

  constructor(private readonly options: CodexAppServerAdapterOptions = {}) {
    this.abortGraceMs = options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS
    this.idleReaper = new IdleRuntimeReaper({
      idleTtlMs: options.idleSessionTtlMs,
      maxIdleSessions: options.maxIdleSessions,
      sweepIntervalMs: options.idleSweepIntervalMs,
      now: options.idleClock,
      sharedPool: options.sharedIdlePool,
      listSessionIds: () => this.sessions.keys(),
      isProtected: (sessionId) => this.isSessionProtectedFromEviction(sessionId),
      onEvict: (sessionId) => {
        if (!this.isSessionProtectedFromEviction(sessionId)) {
          void this.closeSession(sessionId).catch(() => {})
        }
      }
    })
  }

  private isSessionProtectedFromEviction(sessionId: string): boolean {
    if (
      this.ensuringSessions.has(sessionId) ||
      this.startingClients.has(sessionId) ||
      (this.inFlightOps.get(sessionId) ?? 0) > 0
    ) {
      return true
    }
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return true
    return (
      runtime.activeTurnId !== null ||
      runtime.pendingTurnResolve !== undefined ||
      runtime.startingTurnPromise !== undefined ||
      runtime.approvals.size > 0 ||
      runtime.pendingUserInputs.size > 0
    )
  }

  getRuntimeStats(): { liveSessions: number; activeTurns: number; liveClients: number } {
    let activeTurns = 0
    for (const rt of this.sessions.values()) {
      if (rt.activeTurnId !== null || rt.pendingTurnResolve !== undefined) activeTurns += 1
    }
    return {
      liveSessions: this.sessions.size,
      activeTurns,
      liveClients: this.clients.size
    }
  }

  getTrackedSubagents(sessionId: string): SubagentWorkItem[] {
    const rt = this.sessions.get(sessionId)
    if (rt?.subagents && rt.subagents.size > 0) {
      return [...rt.subagents.values()]
        .map(cloneSubagentWorkItem)
        .sort((a, b) => a.startedAt - b.startedAt)
    }
    const retired = this.retiredSubagentsBySession.get(sessionId)
    return retired ? retired.map((item) => ({ ...item, entries: [...item.entries] })) : []
  }

  private isStaleSession(sessionId: string, expectedGen: number): boolean {
    return this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== expectedGen
  }

  private isApprovalForced(runtime: CodexSessionRuntime): boolean {
    return (
      runtime.activeTurnForceApproval === true ||
      this.options.isApprovalForced?.(runtime.sessionId) === true
    )
  }

  async ensureSession(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('CodexAppServerAdapter is disposed')
    }
    const existing = this.sessions.get(params.sessionId)
    if (existing && existing.client.isRunning()) {
      existing.callbacks = callbacks
      this.idleReaper.touch(params.sessionId)
      return existing.threadId
    }

    const inFlight = this.ensuringSessions.get(params.sessionId)
    if (inFlight) {
      return inFlight.then((threadId) => {
        const rt = this.sessions.get(params.sessionId)
        if (rt) rt.callbacks = callbacks
        return threadId
      })
    }

    const expectedGen = this.closedGenerations.get(params.sessionId) ?? 0
    const initPromise = this.ensureSessionInternal(params, callbacks, expectedGen).finally(() => {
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

  private async ensureSessionInternal(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks,
    expectedGen: number
  ): Promise<string> {
    if (this.isStaleSession(params.sessionId, expectedGen)) {
      throw new Error('Codex session closed or adapter disposed before startup')
    }

    const hostMcp = this.options.resolveHostMcp
      ? await this.options.resolveHostMcp(params.sessionId).catch(() => null)
      : null
    if (this.isStaleSession(params.sessionId, expectedGen)) {
      throw new Error('Codex session closed or adapter disposed before startup')
    }

    const codexArgs = ['app-server']
    const hostMcpConfig = hostMcp ? buildCodexHostMcpConfig(hostMcp) : null
    const clientOptions = hostMcp
      ? {
          ...this.options.clientOptions,
          env: {
            ...this.options.clientOptions?.env,
            [PATCHBAY_HOST_MCP_TOKEN_ENV_VAR]: hostMcp.token
          }
        }
      : this.options.clientOptions

    const runtimeHolder: { current: CodexSessionRuntime | null } = { current: null }
    const preRuntimeNotifications: Array<{ method: string; rawParams: unknown }> = []

    const client = new JsonRpcStdioClient('codex', codexArgs, params.cwd, {
      onNotification: (method, rawParams) => {
        const rt = runtimeHolder.current
        if (!rt) {
          if (preRuntimeNotifications.length < MAX_PRE_RUNTIME_NOTIFICATIONS) {
            preRuntimeNotifications.push({ method, rawParams })
          }
          return
        }
        this.handleNotification(rt, method, rawParams)
      },
      onServerRequest: (rpcId, method, rawParams) => {
        const rt = runtimeHolder.current
        if (!rt) return
        this.handleServerRequest(rt, rpcId, method, rawParams)
      },
      onStderr: (line) => {
        const rt = runtimeHolder.current
        if (!rt) return
        if (/warn|deprecated/i.test(line)) {
          rt.callbacks.onEvent(rt.sessionId, { type: 'warning', message: line })
        }
      },
      onExit: (code, signal, info) => {
        this.clients.delete(client)
        if (this.startingClients.get(params.sessionId) === client) this.startingClients.delete(params.sessionId)
        const rt = runtimeHolder.current
        const active = rt && (rt.activeTurnId !== null || !!rt.pendingTurnReject)
        const message = client.describeExit(code, signal)
        if (rt) this.retireRuntime(rt, message)
        if (info?.intentional || rt?.terminalErrorEmitted) return
        if (code !== 0 || signal !== null || active) {
          if (rt) rt.terminalErrorEmitted = true
          const recipient = rt?.callbacks ?? callbacks
          recipient.onEvent(params.sessionId, {
            type: 'error', code: 'process-exited', fatal: true, recoverable: true, message
          })
        }
      }
    }, undefined, clientOptions)

    if (client.needsAsyncSpecResolution()) {
      const resolvedSpec = await client.resolveSpecAsync()
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Codex session closed or adapter disposed during start')
      }
      client.start(resolvedSpec)
    } else {
      client.start()
    }
    this.clients.add(client)
    this.startingClients.set(params.sessionId, client)

    try {
      // Invariant #4: Always pin capabilities.experimentalApi = false
      const initParams: InitializeParams = {
        clientInfo: {
          name: 'patchbay',
          title: 'Patchbay',
          version: '0.1.0'
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false
        }
      }
      await client.request('initialize', initParams)
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Codex session closed or adapter disposed during initialize')
      }
      client.notify('initialized', {})

      const policy = mapModeToCodexPolicy(params.mode, params.cwd)
      const normalizedServiceTier = normalizeCodexServiceTier(params.serviceTier)
      let threadId: string | null = null
      let hostMcpConfigDowngraded = false

      const emitConfigDowngradeWarning = (): void => {
        if (hostMcpConfigDowngraded) return
        hostMcpConfigDowngraded = true
        callbacks.onEvent(params.sessionId, {
          type: 'warning',
          message:
            '当前 Codex 服务版本不支持通过 thread/start 或 thread/resume 注入宿主 MCP config，已安全降级为普通对话模式。'
        })
      }

      let confirmedModel: string | null = null
      let isResumedThread = false
      if (params.externalSessionId) {
        try {
          const baseResumeParams: ThreadResumeParams = {
            threadId: params.externalSessionId,
            cwd: params.cwd,
            sandbox: policy.sandbox,
            approvalPolicy: policy.approvalPolicy,
            ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {})
          }
          const resumeWithMcp: ThreadResumeParams =
            hostMcp && hostMcpConfig
              ? {
                  ...baseResumeParams,
                  config: hostMcpConfig,
                  developerInstructions: hostMcp.systemInstruction
                }
              : baseResumeParams
          let resumedRaw: unknown
          try {
            resumedRaw = await client.request('thread/resume', resumeWithMcp)
          } catch (resumeErr) {
            if (hostMcpConfig && isUnsupportedThreadConfigError(resumeErr)) {
              emitConfigDowngradeWarning()
              resumedRaw = await client.request('thread/resume', baseResumeParams)
            } else {
              throw resumeErr
            }
          }
          if (this.isStaleSession(params.sessionId, expectedGen)) {
            throw new Error('Codex session closed or adapter disposed during thread/resume')
          }
          const resumed = asRecord(resumedRaw)
          const threadObj = asRecord(resumed.thread)
          if (typeof resumed.model === 'string' && resumed.model.trim()) {
            confirmedModel = resumed.model.trim()
          } else if (typeof threadObj.model === 'string' && threadObj.model.trim()) {
            confirmedModel = threadObj.model.trim()
          }
          threadId =
            typeof threadObj.id === 'string'
              ? threadObj.id
              : typeof resumed.threadId === 'string'
                ? resumed.threadId
                : params.externalSessionId
          isResumedThread = true
        } catch (err) {
          if (this.isStaleSession(params.sessionId, expectedGen)) throw err
          // Explicit recovery must not replace a failed resume with an empty conversation.
          if (params.requireResume) throw err
          threadId = null
        }
      }

      if (!threadId) {
        const { model: resolvedModel } = resolveAdapterModelAndEffort(params.model)
        const baseStartParams: ThreadStartParams = {
          cwd: params.cwd,
          sandbox: policy.sandbox,
          approvalPolicy: policy.approvalPolicy,
          model: resolvedModel,
          ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {})
        }
        const startWithMcp: ThreadStartParams =
          hostMcp && hostMcpConfig && !hostMcpConfigDowngraded
            ? {
                ...baseStartParams,
                config: hostMcpConfig,
                developerInstructions: hostMcp.systemInstruction
              }
            : baseStartParams
        let startedRaw: unknown
        try {
          startedRaw = await client.request('thread/start', startWithMcp)
        } catch (startErr) {
          if (hostMcpConfig && !hostMcpConfigDowngraded && isUnsupportedThreadConfigError(startErr)) {
            emitConfigDowngradeWarning()
            startedRaw = await client.request('thread/start', baseStartParams)
          } else {
            throw startErr
          }
        }
        if (this.isStaleSession(params.sessionId, expectedGen)) {
          throw new Error('Codex session closed or adapter disposed during thread/start')
        }
        const started = asRecord(startedRaw)
        const threadObj = asRecord(started.thread)
        if (typeof started.model === 'string' && started.model.trim()) {
          confirmedModel = started.model.trim()
        } else if (typeof threadObj.model === 'string' && threadObj.model.trim()) {
          confirmedModel = threadObj.model.trim()
        } else if (resolvedModel) {
          confirmedModel = resolvedModel
        }
        threadId =
          typeof threadObj.id === 'string'
            ? threadObj.id
            : typeof started.threadId === 'string'
              ? started.threadId
              : crypto.randomUUID()
      }

      const runtime: CodexSessionRuntime = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        client,
        threadId,
        mode: params.mode,
        confirmedModel,
        activeTurnModel: null,
        activeTurnId: null,
        activeTurnForceApproval: false,
        usageTracker: new CodexThreadUsageTracker(threadId, isResumedThread),
        toolAutoReviews: new Map(),
        toolSnapshots: new Map(),
        escalationReasonsByItemId: new Map(),
        pendingStrictReviewReason: null,
        fileChangePatchesByItemId: new Map(),
        callbacks,
        terminalErrorEmitted: false,
        approvals: new Map(),
        pendingUserInputs: new Map()
      }
      runtimeHolder.current = runtime
      this.sessions.set(params.sessionId, runtime)
      if (preRuntimeNotifications.length > 0) {
        const buffered = preRuntimeNotifications.splice(0, preRuntimeNotifications.length)
        for (const notif of buffered) {
          this.handleNotification(runtime, notif.method, notif.rawParams)
        }
      }
      if (this.startingClients.get(params.sessionId) === client) {
        this.startingClients.delete(params.sessionId)
      }
      this.idleReaper.touch(params.sessionId)
      this.idleReaper.sweep()
      const pendingMode = this.pendingModes.get(params.sessionId)
      if (pendingMode !== undefined) {
        this.pendingModes.delete(params.sessionId)
        runtime.mode = pendingMode
      }
      callbacks.onExternalSessionId?.(params.sessionId, threadId)
      if (confirmedModel) {
        callbacks.onEvent(params.sessionId, {
          type: 'session.meta',
          activeModel: confirmedModel
        })
      }
      void this.fetchAvailableModels(runtime)
      return threadId
    } catch (err) {
      this.pendingModes.delete(params.sessionId)
      if (this.startingClients.get(params.sessionId) === client) {
        this.startingClients.delete(params.sessionId)
      }
      if (runtimeHolder.current && this.sessions.get(params.sessionId) === runtimeHolder.current) {
        this.sessions.delete(params.sessionId)
      }
      await client.kill().catch(() => {})
      this.clients.delete(client)
      throw err
    }
  }

  async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void> {
    const myPromptSeq = (this.promptSeq.get(params.sessionId) ?? 0) + 1
    this.promptSeq.set(params.sessionId, myPromptSeq)
    this.abortRequested.delete(params.sessionId)
    const modeSeqBeforeEnsure = this.modeUpdateSeq.get(params.sessionId) ?? 0
    try {
      await this.ensureSession(
        {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mode: params.mode,
          model: params.model,
          serviceTier: params.serviceTier,
          reasoningSummary: params.reasoningSummary,
          externalSessionId: params.externalSessionId
        },
        callbacks
      )
    } catch (err) {
      if (this.isPromptAbortedOrSuperseded(params.sessionId, myPromptSeq)) return
      throw err
    }
    if (this.isPromptAbortedOrSuperseded(params.sessionId, myPromptSeq)) return
    this.assertPromptNotClosed(params.sessionId, myPromptSeq)
    const runtime = this.sessions.get(params.sessionId)
    if (!runtime) throw new Error('codex session runtime missing after initialization')
    this.clearAbortTimer(runtime)
    // If an aborted earlier turn has not yet received turn/completed, quarantine its turnId
    // and unblock its promise before taking ownership of single-slot runtime turn state.
    if (runtime.activeTurnId) {
      if (!runtime.staleTurnIds) runtime.staleTurnIds = new Set()
      runtime.staleTurnIds.add(runtime.activeTurnId)
      runtime.activeTurnId = null
    }
    runtime.confirmedActiveTurnSeq = undefined
    if (runtime.pendingTurnResolve) {
      const prevResolve = runtime.pendingTurnResolve
      runtime.pendingTurnResolve = undefined
      runtime.pendingTurnReject = undefined
      prevResolve()
    }
    runtime.activePromptSeq = myPromptSeq
    runtime.callbacks = callbacks
    runtime.compactPendingCompletion = false
    if (runtime.compactPendingTimer) {
      clearTimeout(runtime.compactPendingTimer)
      runtime.compactPendingTimer = undefined
    }
    const effectiveMode =
      (this.modeUpdateSeq.get(params.sessionId) ?? 0) === modeSeqBeforeEnsure
        ? params.mode
        : runtime.mode
    runtime.mode = effectiveMode
    runtime.activeTurnForceApproval = params.forceApproval === true

    const policy = mapModeToCodexPolicy(effectiveMode, params.cwd)
    const inputs = buildCodexUserInputs(params.text, params.attachments)

    const turnPromise = new Promise<void>((resolve, reject) => {
      runtime.pendingTurnResolve = resolve
      runtime.pendingTurnReject = reject
    })

    runtime.client.watchTurn(
      this.options,
      () => runtime.approvals.size > 0 || runtime.pendingUserInputs.size > 0,
      (message) => {
      runtime.terminalErrorEmitted = true
      this.retireRuntime(runtime, message)
      void runtime.client.kill(new Error(message))
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'error', code: 'heartbeat-timeout', fatal: true, recoverable: true, message
      })
    })

    const { model: resolvedModel, thoughtLevel: resolvedEffort } = resolveAdapterModelAndEffort(
      params.model,
      params.thoughtLevel
    )
    runtime.activeTurnModel = resolvedModel ?? runtime.confirmedModel
    if (resolvedModel) {
      runtime.confirmedModel = resolvedModel
    }
    const normalizedServiceTier = normalizeCodexServiceTier(params.serviceTier)
    const normalizedReasoningSummary = normalizeCodexReasoningSummary(params.reasoningSummary)
    const turnParams: TurnStartParams = {
      threadId: runtime.threadId,
      input: inputs,
      cwd: params.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      model: resolvedModel,
      effort: (resolvedEffort as ReasoningEffort | null | undefined) ?? null,
      ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {}),
      ...(normalizedReasoningSummary
        ? { summary: normalizedReasoningSummary as ReasoningSummary }
        : {})
    }

    try {
      runtime.usageTracker.onTurnStarting()
      if (!runtime.inFlightTurnStarts) runtime.inFlightTurnStarts = new Set()
      runtime.inFlightTurnStarts.add(myPromptSeq)
      // Register both rejection handlers before the start reply: the server can exit
      // (or complete a whole turn) before acknowledging turn/start.
      const start = runtime.client
        .request('turn/start', turnParams, 0)
        .then((result) => {
          const started = asRecord(result)
          const turnObj = asRecord(started.turn)
          const serverTurnId =
            (typeof turnObj.id === 'string' && turnObj.id.trim()) ||
            (typeof started.turnId === 'string' && started.turnId.trim()) ||
            null
          if (runtime.activePromptSeq !== myPromptSeq) {
            if (serverTurnId) {
              ;(runtime.staleTurnIds ??= new Set()).add(serverTurnId)
              runtime.earlyCompletedTurns?.delete(serverTurnId)
              if (runtime.activeTurnId === serverTurnId) runtime.activeTurnId = null
              this.interruptTurnBestEffort(runtime, serverTurnId)
            }
            return
          }
          if (this.isPromptAbortedOrSuperseded(params.sessionId, myPromptSeq)) {
            if (serverTurnId) {
              runtime.activeTurnId = serverTurnId
              runtime.confirmedActiveTurnSeq = myPromptSeq
              if (runtime.earlyCompletedTurns?.delete(serverTurnId)) {
                const resolve = runtime.pendingTurnResolve
                runtime.pendingTurnResolve = undefined
                runtime.pendingTurnReject = undefined
                runtime.activeTurnId = null
                runtime.client.stopHeartbeat()
                resolve?.()
              } else {
                this.interruptTurnBestEffort(runtime, serverTurnId, myPromptSeq)
              }
            }
            return
          }
          if (!runtime.pendingTurnResolve) return
          const turnModel =
            (typeof turnObj.model === 'string' && turnObj.model.trim()) ||
            (typeof started.model === 'string' && started.model.trim()) ||
            null
          if (turnModel) {
            runtime.activeTurnModel = turnModel
            if (turnModel !== runtime.confirmedModel) {
              runtime.confirmedModel = turnModel
              callbacks.onEvent(params.sessionId, { type: 'session.meta', activeModel: turnModel })
            }
          }
          if (!serverTurnId) return
          const alreadyAdopted = runtime.activeTurnId === serverTurnId && runtime.confirmedActiveTurnSeq === myPromptSeq
          runtime.activeTurnId = serverTurnId
          runtime.confirmedActiveTurnSeq = myPromptSeq
          const early = runtime.earlyCompletedTurns?.get(serverTurnId)
          if (early) {
            runtime.earlyCompletedTurns?.delete(serverTurnId)
            this.finishActiveTurn(runtime, serverTurnId, early.stopReason, early.usage, early.model)
            return
          }
          if (alreadyAdopted) return
          runtime.usageTracker.onTurnStarted(serverTurnId)
          callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: serverTurnId })
        })
        .finally(() => {
          runtime.inFlightTurnStarts?.delete(myPromptSeq)
        })
      runtime.startingTurnPromise = start.catch(() => {})
      await Promise.all([start, turnPromise])
    } catch (err) {
      const ownsRuntimeTurn = runtime.activePromptSeq === myPromptSeq
      if (!ownsRuntimeTurn) return
      runtime.pendingTurnResolve = undefined
      runtime.pendingTurnReject = undefined
      if (!runtime.terminalErrorEmitted && this.sessions.get(params.sessionId) === runtime) {
        callbacks.onEvent(params.sessionId, {
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
          fatal: false
        })
      }
      throw err
    } finally {
      if (runtime.activePromptSeq === myPromptSeq) {
        this.clearAbortTimer(runtime)
        this.cancelPendingTurnRequests(runtime)
        runtime.usageTracker.onTurnEndedWithoutCompletion()
        runtime.startingTurnPromise = undefined
        runtime.activeTurnId = null
        runtime.confirmedActiveTurnSeq = undefined
        runtime.activeTurnModel = null
        runtime.activeTurnForceApproval = false
        runtime.toolMutations?.clear()
        this.clearTurnReviewState(runtime)
        runtime.client.stopHeartbeat()
        if (this.sessions.get(params.sessionId) === runtime) {
          this.idleReaper.touch(params.sessionId)
          this.idleReaper.sweep()
        }
      }
    }
  }

  async steerTurn(params: AgentSteerParams): Promise<AgentSteerResult> {
    const runtime = this.sessions.get(params.sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      return { accepted: false, reason: 'no-active-turn', errorMessage: '当前没有运行中的 Codex 回合。' }
    }
    // If turn/start is still awaiting acknowledgement, wait briefly for activeTurnId to land.
    if (!runtime.activeTurnId && runtime.startingTurnPromise) {
      await runtime.startingTurnPromise
    }
    const expectedTurnId = runtime.activeTurnId
    if (!expectedTurnId || !runtime.client.isRunning()) {
      return { accepted: false, reason: 'no-active-turn', errorMessage: '当前回合已结束或尚未启动。' }
    }
    const trimmed = params.text.trim()
    const hasAttachments = Boolean(params.attachments && params.attachments.length > 0)
    if (!trimmed && !hasAttachments) {
      return { accepted: false, reason: 'error', errorMessage: '补充内容不能为空。' }
    }
    const steerParams: TurnSteerParams = {
      threadId: runtime.threadId,
      expectedTurnId,
      input: buildCodexUserInputs(trimmed, params.attachments)
    }
    try {
      const raw = asRecord(await runtime.client.request('turn/steer', steerParams, 15_000)) as Partial<TurnSteerResponse>
      const turnId = typeof raw.turnId === 'string' && raw.turnId ? raw.turnId : expectedTurnId
      return { accepted: true, turnId }
    } catch (err) {
      const reason = classifyCodexSteerError(err)
      const errorMessage = err instanceof Error ? err.message : String(err)
      return { accepted: false, reason, errorMessage }
    }
  }

  async setMode(sessionId: string, mode: UnifiedMode): Promise<void> {
    this.modeUpdateSeq.set(sessionId, ++this.nextModeSeq)
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      if (this.startingClients.has(sessionId) || this.ensuringSessions.has(sessionId)) {
        this.pendingModes.set(sessionId, mode)
      }
      return
    }
    this.pendingModes.delete(sessionId)
    const prevMode = runtime.mode
    runtime.mode = mode
    if (prevMode === mode) return

    const hasActiveTurn = runtime.activeTurnId !== null || runtime.startingTurnPromise !== undefined
    if (hasActiveTurn) {
      const rank = (m: UnifiedMode): number =>
        m === 'turbo' ? 3 : m === 'auto' ? 2 : m === 'approve-edits' ? 1 : 0
      const isDowngrade = rank(mode) < rank(prevMode)
      const forceApprovalActive = this.isApprovalForced(runtime)
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: isDowngrade
          ? `权限已降级为 ${mode}，当前回合将继续完成；新的沙箱与审批策略将在下一回合生效（如需立即中止请点击停止）。`
          : mode === 'turbo'
            ? forceApprovalActive
              ? '权限已切换为完全权限，当前远端/受控回合仍强制执行人工审批；无沙箱策略将在下一回合生效。'
              : '权限已切换为完全权限，当前回合将继续运行并自动放行审批；无沙箱策略将在下一回合生效。'
            : `权限已切换为 ${mode}，当前回合将继续运行；新的沙箱与审批策略将在下一回合完全生效。`
      })
    }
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

    // Re-check mode lock on pending approval response: read-only NEVER allows writes
    const effectiveDecision = runtime.mode === 'read-only' ? 'deny' : decision
    if (decision === 'allow' && effectiveDecision === 'deny') {
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: '当前处于只读模式锁，已拒绝放行挂起的 Codex 审批请求。'
      })
    }

    if (
      effectiveDecision === 'allow' &&
      (pending.method === 'item/fileChange/requestApproval' || pending.method === 'applyPatchApproval') &&
      pending.filePaths &&
      pending.filePaths.length > 0
    ) {
      runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, pending.filePaths)
    }
    runtime.client.respond(
      pending.rpcId,
      buildCodexApprovalResponse(pending.method, effectiveDecision, pending.requestedPermissions)
    )
  }

  async respondUserInput(
    sessionId: string,
    requestId: string,
    answers: Record<string, string[]>
  ): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    const pending = runtime.pendingUserInputs.get(requestId)
    if (!pending) return

    runtime.pendingUserInputs.delete(requestId)
    runtime.client.respond(
      pending.rpcId,
      buildCodexUserInputResponse(pending.questionIds, pending.optionLabelMap, answers)
    )
    runtime.callbacks.onEvent(sessionId, { type: 'questions.updated', questions: [] })
  }

  private cancelPendingTurnRequests(runtime: CodexSessionRuntime): void {
    const pendingApprovals = [...runtime.approvals.values()]
    runtime.approvals.clear()
    const pendingInputs = [...runtime.pendingUserInputs.values()]
    runtime.pendingUserInputs.clear()
    if (!runtime.client.isRunning()) return
    for (const pending of pendingApprovals) {
      runtime.client.respond(
        pending.rpcId,
        buildCodexApprovalResponse(pending.method, 'deny', undefined, '回合已中止或结束，挂起审批已自动拒绝')
      )
    }
    for (const pending of pendingInputs) {
      runtime.client.respond(
        pending.rpcId,
        buildCodexUserInputResponse(pending.questionIds, pending.optionLabelMap)
      )
    }
  }

  async abortTurn(sessionId: string): Promise<void> {
    this.abortRequested.add(sessionId)
    const currentSeq = this.promptSeq.get(sessionId) ?? 0
    this.abortedUpToSeq.set(sessionId, Math.max(this.abortedUpToSeq.get(sessionId) ?? 0, currentSeq))
    const runtime = this.sessions.get(sessionId)
    if (!runtime) {
      const starting = this.startingClients.get(sessionId)
      if (starting) {
        this.closedGenerations.set(sessionId, (this.closedGenerations.get(sessionId) ?? 0) + 1)
        this.startingClients.delete(sessionId)
        this.clients.delete(starting)
        await starting.kill().catch(() => {})
      }
      return
    }
    this.cancelPendingTurnRequests(runtime)
    if (!runtime.client.isRunning()) return
    if (!runtime.activeTurnId) {
      this.armAbortGraceKillTimer(runtime, currentSeq, 5_000 + this.abortGraceMs)
      return
    }
    this.clearAbortTimer(runtime)
    try {
      await runtime.client.request('turn/interrupt', { threadId: runtime.threadId, turnId: runtime.activeTurnId }, 5_000)
    } catch {
      // ignore
    } finally {
      this.armAbortGraceKillTimer(runtime, currentSeq)
    }
  }

  async compactSession(
    sessionId: string,
    _checkpointMarkdown: string,
    callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      return { method: 'checkpoint-only' }
    }
    runtime.callbacks = callbacks
    runtime.compacting = true
    runtime.compactObservedTurnCompleted = false
    runtime.compactPendingCompletion = false
    runtime.compactTurnId = null
    if (runtime.compactPendingTimer) {
      clearTimeout(runtime.compactPendingTimer)
      runtime.compactPendingTimer = undefined
    }
    const endOp = this.beginInFlightOp(sessionId)
    const params: ThreadCompactStartParams = { threadId: runtime.threadId }
    runtime.usageTracker.onCompactStarted()
    try {
      await runtime.client.request('thread/compact/start', params)
      return { method: 'codex:thread/compact/start' }
    } finally {
      runtime.compacting = false
      endOp()
      const compactUsage = runtime.usageTracker.onCompactFinished()
      if (hasBillableUsage(compactUsage)) {
        callbacks.onEvent(sessionId, { type: 'usage.updated', usage: compactUsage })
      }
      if (
        !runtime.compactObservedTurnCompleted &&
        !runtime.activeTurnId &&
        !runtime.startingTurnPromise &&
        this.sessions.get(sessionId) === runtime
      ) {
        runtime.compactPendingCompletion = true
        runtime.compactPendingTimer = setTimeout(() => {
          runtime.compactPendingCompletion = false
          runtime.compactTurnId = null
          runtime.compactPendingTimer = undefined
        }, 30_000)
        runtime.compactPendingTimer.unref?.()
      }
    }
  }

  /**
   * Native Codex `thread/fork` supporting both tip-of-thread forks and lossless historical
   * mid-thread forks via `lastTurnId` (with `excludeTurns: true`).
   * Returns `null` when unavailable or unsupported so callers fall back to `HandoffPackService`.
   */
  async forkExternalSession(
    params: AgentForkSessionParams,
    _callbacks: AgentAdapterCallbacks
  ): Promise<AgentForkSessionResult | null> {
    if (this.disposed) return null
    const sourceThreadId = params.sourceExternalSessionId?.trim()
    if (!sourceThreadId) return null

    const lastTurnId =
      typeof params.lastTurnId === 'string' && params.lastTurnId.trim()
        ? params.lastTurnId.trim()
        : null

    // Historical mid-thread branches require an exact `lastTurnId` so later turns are omitted.
    if (!params.isLatestMessage && !lastTurnId) return null

    const sourceRuntime = this.sessions.get(params.sourceSessionId)
    if (sourceRuntime?.activeTurnId && lastTurnId && sourceRuntime.activeTurnId === lastTurnId) {
      // Codex rejects forking a turn that is currently in progress.
      return null
    }

    const policy = mapModeToCodexPolicy(params.mode, params.cwd)
    const { model: resolvedModel } = resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
    const normalizedServiceTier = normalizeCodexServiceTier(params.serviceTier)

    const baseForkParams: ThreadForkParams = {
      threadId: sourceThreadId,
      excludeTurns: true,
      cwd: params.cwd,
      sandbox: policy.sandbox,
      approvalPolicy: policy.approvalPolicy,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(normalizedServiceTier ? { serviceTier: normalizedServiceTier } : {}),
      ...(lastTurnId ? { lastTurnId } : {})
    }

    const extractForkedThreadId = (rawRes: unknown): string | null => {
      const res = asRecord(rawRes)
      const threadObj = asRecord(res.thread)
      return typeof threadObj.id === 'string' && threadObj.id.trim()
        ? threadObj.id.trim()
        : typeof res.threadId === 'string' && res.threadId.trim()
          ? res.threadId.trim()
          : null
    }

    // Reuse an idle live source app-server process when available to avoid extra cold startup.
    // Skip reuse when forking across directories (e.g. into a new Git worktree) because the live
    // process sandbox/workspace root may be bound to the source cwd.
    // Intentionally omit targetSessionId host MCP config here because sourceRuntime's env carries
    // the source session's MCP token; the forked session mounts its own MCP token on first ensureSession.
    const sameCwd =
      sourceRuntime != null &&
      normalizeWorktreePathKey(sourceRuntime.cwd) === normalizeWorktreePathKey(params.cwd)
    if (
      sourceRuntime &&
      sameCwd &&
      sourceRuntime.client.isRunning() &&
      sourceRuntime.activeTurnId === null &&
      !sourceRuntime.startingTurnPromise
    ) {
      const endOp = this.beginInFlightOp(params.sourceSessionId)
      try {
        const rawRes = await sourceRuntime.client.request('thread/fork', baseForkParams, 30_000)
        const forkedThreadId = extractForkedThreadId(rawRes)
        return forkedThreadId ? { externalSessionId: forkedThreadId } : null
      } catch {
        return null
      } finally {
        endOp()
      }
    }

    const hostMcp = this.options.resolveHostMcp
      ? await this.options.resolveHostMcp(params.targetSessionId).catch(() => null)
      : null
    if (this.disposed) return null
    const hostMcpConfig = hostMcp ? buildCodexHostMcpConfig(hostMcp) : null
    const forkWithMcp: ThreadForkParams =
      hostMcp && hostMcpConfig
        ? {
            ...baseForkParams,
            config: hostMcpConfig,
            developerInstructions: hostMcp.systemInstruction
          }
        : baseForkParams

    const runForkRequest = async (client: JsonRpcStdioClient): Promise<string | null> => {
      let rawRes: unknown
      try {
        rawRes = await client.request('thread/fork', forkWithMcp, 30_000)
      } catch (err) {
        if (hostMcpConfig && isUnsupportedThreadConfigError(err)) {
          rawRes = await client.request('thread/fork', baseForkParams, 30_000)
        } else {
          throw err
        }
      }
      return extractForkedThreadId(rawRes)
    }

    const clientOptions = hostMcp
      ? {
          ...this.options.clientOptions,
          env: {
            ...this.options.clientOptions?.env,
            [PATCHBAY_HOST_MCP_TOKEN_ENV_VAR]: hostMcp.token
          }
        }
      : this.options.clientOptions

    const tempClient = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      params.cwd,
      {
        onNotification: () => {},
        onServerRequest: (rpcId, method) => {
          tempClient.respondError(rpcId, -32601, `Unsupported server request during fork: ${method}`)
        }
      },
      undefined,
      clientOptions
    )
    if (tempClient.needsAsyncSpecResolution()) {
      const resolvedSpec = await tempClient.resolveSpecAsync()
      if (this.disposed) {
        return null
      }
      tempClient.start(resolvedSpec)
    } else {
      tempClient.start()
    }
    this.clients.add(tempClient)
    try {
      // Invariant #4: Always pin capabilities.experimentalApi = false
      const initParams: InitializeParams = {
        clientInfo: {
          name: 'patchbay',
          title: 'Patchbay',
          version: '0.1.0'
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false
        }
      }
      await tempClient.request('initialize', initParams, 15_000)
      if (this.disposed) return null
      tempClient.notify('initialized', {})
      const forkedThreadId = await runForkRequest(tempClient)
      return forkedThreadId ? { externalSessionId: forkedThreadId } : null
    } catch {
      return null
    } finally {
      await tempClient.kill().catch(() => {})
      this.clients.delete(tempClient)
    }
  }

  private clearTurnReviewState(runtime: CodexSessionRuntime): void {
    runtime.toolAutoReviews?.clear()
    runtime.toolSnapshots?.clear()
    runtime.escalationReasonsByItemId?.clear()
    runtime.pendingStrictReviewReason = null
    runtime.fileChangePatchesByItemId?.clear()
  }

  private consumeEscalationReason(runtime: CodexSessionRuntime, itemId: string | null): string | undefined {
    if (itemId && runtime.escalationReasonsByItemId) {
      const byItem = runtime.escalationReasonsByItemId.get(itemId)
      if (byItem) {
        runtime.escalationReasonsByItemId.delete(itemId)
        return byItem
      }
    }
    if (runtime.pendingStrictReviewReason) {
      const reason = runtime.pendingStrictReviewReason
      runtime.pendingStrictReviewReason = null
      return reason
    }
    return undefined
  }

  private retireRuntime(runtime: CodexSessionRuntime, message: string): void {
    this.clearAbortTimer(runtime)
    runtime.client.stopHeartbeat()
    if (runtime.subagents && runtime.subagents.size > 0) {
      if (
        !this.retiredSubagentsBySession.has(runtime.sessionId) &&
        this.retiredSubagentsBySession.size >= MAX_RETIRED_SUBAGENT_SESSIONS
      ) {
        const oldest = this.retiredSubagentsBySession.keys().next().value
        if (oldest !== undefined) this.retiredSubagentsBySession.delete(oldest)
      }
      this.retiredSubagentsBySession.set(
        runtime.sessionId,
        [...runtime.subagents.values()].map(cloneSubagentWorkItem).sort((a, b) => a.startedAt - b.startedAt)
      )
    }
    runtime.approvals.clear()
    runtime.pendingUserInputs.clear()
    runtime.activeTurnForceApproval = false
    this.clearTurnReviewState(runtime)
    if (this.sessions.get(runtime.sessionId) === runtime) this.sessions.delete(runtime.sessionId)
    this.idleReaper.delete(runtime.sessionId)
    runtime.pendingTurnReject?.(new Error(message))
    runtime.pendingTurnResolve = undefined
    runtime.pendingTurnReject = undefined
    runtime.activeTurnId = null
    runtime.compactPendingCompletion = false
    runtime.compactTurnId = null
    if (runtime.compactPendingTimer) {
      clearTimeout(runtime.compactPendingTimer)
      runtime.compactPendingTimer = undefined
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
    this.closedGenerations.set(sessionId, (this.closedGenerations.get(sessionId) ?? 0) + 1)
    this.pendingModes.delete(sessionId)
    const starting = this.startingClients.get(sessionId)
    if (starting) {
      this.startingClients.delete(sessionId)
      await starting.kill()
    }
    this.abortRequested.delete(sessionId)
    const currentSeq = this.promptSeq.get(sessionId) ?? 0
    if (currentSeq > 0) {
      this.closedUpToSeq.set(sessionId, Math.max(this.closedUpToSeq.get(sessionId) ?? 0, currentSeq))
    }
    const runtime = this.sessions.get(sessionId)
    try {
      if (!runtime) return
      this.retireRuntime(runtime, '会话已关闭')
      await runtime.client.kill()
      this.clients.delete(runtime.client)
    } finally {
      this.pruneSessionMetaMaps(sessionId)
    }
  }

  private pruneSessionMetaMaps(keepSessionId: string): void {
    const isProtected = (sid: string) =>
      sid === keepSessionId ||
      this.sessions.has(sid) ||
      this.startingClients.has(sid) ||
      this.ensuringSessions.has(sid)
    pruneInactiveMapEntries(this.closedGenerations, isProtected)
    pruneInactiveMapEntries(this.promptSeq, isProtected)
    pruneInactiveMapEntries(this.abortedUpToSeq, isProtected)
    pruneInactiveMapEntries(this.closedUpToSeq, isProtected)
    pruneInactiveMapEntries(this.modeUpdateSeq, isProtected)
  }

  /**
   * Closes all currently tracked sessions (idle or starting) without permanently marking the adapter disposed.
   * Used during hot backup restore so future turns never reuse pre-restore CLI processes or external threads.
   */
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
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
    this.retiredSubagentsBySession.clear()
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) this.retireRuntime(rt, '会话已关闭')
    await Promise.all([...this.clients].map(async (client) => {
      await client.kill()
      this.clients.delete(client)
    }))
  }

  disposeAllSync(): void {
    this.disposed = true
    this.idleReaper.stop()
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
    this.retiredSubagentsBySession.clear()
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) this.retireRuntime(rt, '会话已关闭')
    for (const client of this.clients) client.killSync()
    this.clients.clear()
  }

  private handleNotification(
    runtime: CodexSessionRuntime,
    method: string,
    rawParams: unknown
  ): void {
    const params = asRecord(rawParams)

    if (method === 'thread/started') {
      const thread = asRecord(params.thread)
      const childId = typeof thread.id === 'string' ? thread.id.trim() : ''
      if (childId && childId !== runtime.threadId) {
        upsertTrackedCodexSubagent(runtime, childId, {
          role: deriveCodexSubagentRole({
            nickname: thread.agentNickname,
            role: thread.agentRole,
            name: thread.name,
            threadId: childId
          }),
          typeName:
            typeof thread.agentRole === 'string' && thread.agentRole.trim()
              ? thread.agentRole.trim()
              : 'codex-subagent',
          model: typeof thread.model === 'string' && thread.model.trim() ? thread.model.trim() : undefined,
          workspace: typeof thread.cwd === 'string' && thread.cwd.trim() ? thread.cwd.trim() : undefined,
          prompt: typeof thread.preview === 'string' && thread.preview.trim() ? thread.preview.trim() : undefined,
          status: mapCodexThreadStatusToSubagentStatus(thread.status),
          rolloutPath: typeof thread.path === 'string' && thread.path.trim() ? thread.path.trim() : undefined
        })
      }
      return
    }

    if (method === 'thread/status/changed') {
      const childId = typeof params.threadId === 'string' ? params.threadId.trim() : ''
      if (childId && childId !== runtime.threadId && runtime.subagents?.has(childId)) {
        upsertTrackedCodexSubagent(runtime, childId, {
          status: mapCodexThreadStatusToSubagentStatus(params.status)
        })
      }
      return
    }

    const notifThreadId =
      typeof params.threadId === 'string' && params.threadId.trim() ? params.threadId.trim() : null
    if (
      notifThreadId &&
      notifThreadId !== runtime.threadId &&
      (method === 'turn/started' ||
        method === 'turn/completed' ||
        method === 'item/agentMessage/delta' ||
        method === 'item/reasoning/textDelta' ||
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/started' ||
        method === 'item/completed' ||
        method === 'thread/tokenUsage/updated' ||
        method === 'turn/diff/updated' ||
        method === 'item/fileChange/patchUpdated')
    ) {
      if (method === 'turn/diff/updated') {
        const paths = extractCodexTurnDiffPaths(params.diff)
        if (paths.length > 0) {
          runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, paths)
        }
        return
      }
      if (method === 'item/fileChange/patchUpdated') {
        const paths = extractCodexPatchPaths(rawParams)
        if (paths.length > 0) {
          runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, paths)
        }
        return
      }
      if (method === 'item/started' || method === 'item/completed') {
        const subItem = asRecord(params.item)
        if (String(subItem.type ?? '') === 'fileChange') {
          const scope = classifyCodexItem(subItem)
          if (scope.kind === 'paths' && scope.paths.length > 0) {
            runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, scope.paths)
          }
        }
      }
      applyCodexSubagentNotification(runtime, notifThreadId, method, params)
      return
    }

    const isCompactScopedNotification =
      method === 'turn/started' ||
      method === 'turn/completed' ||
      method === 'thread/compacted' ||
      method === 'item/agentMessage/delta' ||
      method === 'item/reasoning/textDelta' ||
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/started' ||
      method === 'item/completed' ||
      method === 'item/autoApprovalReview/completed' ||
      method === 'item/fileChange/patchUpdated' ||
      method === 'turn/diff/updated' ||
      method === 'turn/plan/updated'

    const suppressAsyncCompact =
      Boolean(runtime.compactPendingCompletion) &&
      !runtime.activeTurnId &&
      !runtime.startingTurnPromise

    if ((runtime.compacting || suppressAsyncCompact) && isCompactScopedNotification) {
      if (method === 'turn/started') {
        const turn = asRecord(params.turn)
        if (typeof turn.id === 'string' && turn.id.trim()) {
          runtime.compactTurnId = turn.id.trim()
        }
      } else if (method === 'turn/completed' || method === 'thread/compacted') {
        runtime.compactObservedTurnCompleted = true
        runtime.compactPendingCompletion = false
        runtime.compactTurnId = null
        if (runtime.compactPendingTimer) {
          clearTimeout(runtime.compactPendingTimer)
          runtime.compactPendingTimer = undefined
        }
      }
      return
    }

    switch (method) {
      case 'turn/started': {
        const turn = asRecord(params.turn)
        const turnId = typeof turn.id === 'string' ? turn.id : crypto.randomUUID()
        if (runtime.staleTurnIds?.has(turnId)) break
        if (this.hasForeignInFlightTurnStart(runtime) && runtime.confirmedActiveTurnSeq !== runtime.activePromptSeq) break
        if (runtime.activeTurnId && runtime.confirmedActiveTurnSeq === runtime.activePromptSeq && runtime.activeTurnId !== turnId) break
        if (runtime.activeTurnId !== turnId) {
          runtime.activeTurnId = turnId
          if (runtime.activePromptSeq !== undefined) runtime.confirmedActiveTurnSeq = runtime.activePromptSeq
          runtime.usageTracker.onTurnStarted(turnId)
          runtime.toolMutations?.clear()
          this.clearTurnReviewState(runtime)
          if (this.isRuntimeTurnAborted(runtime)) {
            this.interruptTurnBestEffort(runtime, turnId, runtime.activePromptSeq)
            break
          }
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'turn.started', turnId })
        }
        break
      }
      case 'item/agentMessage/delta': {
        if (typeof params.delta === 'string' && params.delta.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'text.delta',
            text: params.delta
          })
        }
        break
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        if (typeof params.delta === 'string' && params.delta.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'thinking.delta',
            text: params.delta
          })
        }
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = asRecord(params.item)
        const itemType = String(item.type ?? '')
        if (itemType === 'error') {
          // Invariant #6: non-fatal error items become warnings
          const message = String(item.message ?? item.text ?? 'Codex non-fatal item error')
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'warning', message })
          break
        }
        if (itemType === 'collabAgentToolCall') {
          const callId = typeof item.id === 'string' ? item.id : crypto.randomUUID()
          const collabTool = typeof item.tool === 'string' ? item.tool : 'spawnAgent'
          const receiverIds = Array.isArray(item.receiverThreadIds)
            ? item.receiverThreadIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : []
          const agentsStates = asRecord(item.agentsStates)
          const allAgentIds = new Set<string>([...receiverIds, ...Object.keys(agentsStates)])
          const promptText =
            typeof item.prompt === 'string' && item.prompt.trim() ? item.prompt.trim() : undefined
          const modelName =
            typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined
          const now = Date.now()
          const status: 'running' | 'done' | 'error' =
            method === 'item/started'
              ? 'running'
              : String(item.status ?? '') === 'failed'
                ? 'error'
                : 'done'

          for (const targetId of allAgentIds) {
            const stateObj = asRecord(agentsStates[targetId])
            const mappedStatus =
              typeof stateObj.status === 'string'
                ? mapCodexCollabStatus(stateObj.status)
                : collabTool === 'closeAgent' || collabTool === 'interruptAgent'
                  ? 'interrupted'
                  : status === 'error'
                    ? 'error'
                    : 'running'
            const stateMessage =
              typeof stateObj.message === 'string' && stateObj.message.trim()
                ? stateObj.message.trim()
                : undefined
            const tracked = upsertTrackedCodexSubagent(runtime, targetId, {
              callId: collabTool === 'spawnAgent' ? callId : undefined,
              model: modelName,
              prompt: collabTool === 'spawnAgent' ? promptText : undefined,
              status: mappedStatus,
              finalReport: mappedStatus === 'completed' && stateMessage ? stateMessage : undefined,
              currentActivity:
                stateMessage
                  ? clampBoundedText(stateMessage.replace(/\s+/g, ' '), 100)
                  : mappedStatus === 'completed'
                    ? '已完成'
                    : collabTool === 'spawnAgent'
                      ? '已启动子 Agent'
                      : `协作操作：${collabTool}`,
              now
            })
            if (promptText && collabTool !== 'spawnAgent') {
              appendCodexSubagentEntry(tracked, {
                id: `${callId}:${targetId}:input`,
                stepIndex: tracked.entries.length,
                kind: 'system',
                timestamp: now,
                status: 'done',
                title: `主 Agent 指令 (${collabTool})`,
                text: clampBoundedText(promptText, MAX_CODEX_SUBAGENT_TEXT_CHARS)
              })
            }
            if (stateMessage) {
              appendCodexSubagentEntry(tracked, {
                id: `${callId}:${targetId}:state`,
                stepIndex: tracked.entries.length,
                kind: mappedStatus === 'completed' ? 'report' : mappedStatus === 'error' ? 'error' : 'system',
                timestamp: now,
                status: mappedStatus === 'error' ? 'error' : 'done',
                title: mappedStatus === 'completed' ? '子 Agent 汇报' : `状态更新 (${String(stateObj.status ?? '')})`,
                text: clampBoundedText(stateMessage, MAX_CODEX_SUBAGENT_TEXT_CHARS)
              })
            }
          }

          const argsObj: Record<string, unknown> = {
            tool: collabTool,
            ...(receiverIds.length > 0 ? { receiverThreadIds: receiverIds } : {}),
            ...(modelName ? { model: modelName } : {}),
            ...(typeof item.reasoningEffort === 'string' ? { reasoningEffort: item.reasoningEffort } : {}),
            ...(promptText ? { prompt: promptText } : {})
          }
          const argsPreview = clampBoundedText(JSON.stringify(argsObj), TOOL_ARGS_CORE_MAX_CHARS)
          const outputPreview =
            Object.keys(agentsStates).length > 0
              ? clampBoundedText(JSON.stringify(agentsStates), TOOL_OUTPUT_CORE_MAX_CHARS)
              : undefined
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'tool.call',
            callId,
            name: `collabAgentToolCall:${collabTool}`,
            argsPreview,
            outputPreview,
            status,
            mutation: { kind: 'none' }
          })
          break
        }
        if (itemType === 'subAgentActivity') {
          const callId = typeof item.id === 'string' ? item.id : crypto.randomUUID()
          const agentThreadId =
            typeof item.agentThreadId === 'string' && item.agentThreadId.trim()
              ? item.agentThreadId.trim()
              : callId
          const kind = typeof item.kind === 'string' ? item.kind : 'started'
          const agentPath = typeof item.agentPath === 'string' ? item.agentPath : undefined
          const modelName =
            typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined
          const mappedStatus: SubagentStatus =
            kind === 'completed'
              ? 'completed'
              : kind === 'interrupted'
                ? 'interrupted'
                : 'running'
          upsertTrackedCodexSubagent(runtime, agentThreadId, {
            callId: kind === 'started' ? callId : undefined,
            role: deriveCodexSubagentRole({ agentPath, threadId: agentThreadId }),
            model: modelName,
            status: mappedStatus,
            currentActivity:
              kind === 'completed'
                ? '已完成'
                : kind === 'interrupted'
                  ? '已中断'
                  : kind === 'interacted'
                    ? '正在协作交互…'
                    : '已启动子 Agent'
          })
          const argsPreview = clampBoundedText(
            JSON.stringify({
              kind,
              agentThreadId,
              ...(agentPath ? { agentPath } : {}),
              ...(modelName ? { model: modelName } : {})
            }),
            TOOL_ARGS_CORE_MAX_CHARS
          )
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'tool.call',
            callId,
            name: 'subAgentActivity',
            argsPreview,
            status: method === 'item/started' ? 'running' : 'done',
            mutation: { kind: 'none' }
          })
          break
        }
        if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          const callId = typeof item.id === 'string' ? item.id : crypto.randomUUID()
          const args = item.command ?? item.changes ?? item.arguments ?? item.query ?? itemType
          const output = [item.aggregatedOutput, item.aggregated_output, item.output]
            .find((value): value is string => typeof value === 'string')
          const status: 'running' | 'done' | 'error' =
            method === 'item/started'
              ? 'running'
              : String(item.status ?? '') === 'failed'
                ? 'error'
                : 'done'
          const mutationCache = (runtime.toolMutations ??= new Map<string, ToolMutationScope>())
          const prevMutation = mutationCache.get(callId)
          const mutation = mergeToolMutationScopes(prevMutation, classifyCodexItem(item))
          setBoundedMapEntry(mutationCache, callId, mutation)
          const argsPreview = clampBoundedText(
            typeof args === 'string' ? args : JSON.stringify(args),
            TOOL_ARGS_CORE_MAX_CHARS
          )
          const outputPreview =
            output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS)
          const snapshotCache = (runtime.toolSnapshots ??= new Map<string, CodexToolSnapshot>())
          setBoundedMapEntry(snapshotCache, callId, {
            name: itemType,
            argsPreview,
            status,
            outputPreview
          })
          const autoReview = runtime.toolAutoReviews?.get(callId)
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'tool.call',
            callId,
            name: itemType,
            argsPreview,
            outputPreview,
            status,
            mutation,
            ...(autoReview ? { autoReview } : {})
          })
        }
        break
      }
      case 'item/autoApprovalReview/completed': {
        const parsed = extractCodexGuardianAutoReview(rawParams)
        if (!parsed) break
        if (parsed.targetItemId) {
          const autoReviews = (runtime.toolAutoReviews ??= new Map<string, ToolAutoReviewInfo>())
          setBoundedMapEntry(autoReviews, parsed.targetItemId, parsed.autoReview)
          if (parsed.escalationReason) {
            const escalations = (runtime.escalationReasonsByItemId ??= new Map<string, string>())
            setBoundedMapEntry(escalations, parsed.targetItemId, parsed.escalationReason)
          }
          const snapshot = runtime.toolSnapshots?.get(parsed.targetItemId)
          if (snapshot) {
            const mutation = runtime.toolMutations?.get(parsed.targetItemId)
            runtime.callbacks.onEvent(runtime.sessionId, {
              type: 'tool.call',
              callId: parsed.targetItemId,
              name: snapshot.name,
              argsPreview: snapshot.argsPreview,
              outputPreview: snapshot.outputPreview,
              status: snapshot.status,
              ...(mutation ? { mutation } : {}),
              autoReview: parsed.autoReview
            })
          }
        } else if (parsed.escalationReason) {
          runtime.pendingStrictReviewReason = parsed.escalationReason
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'warning',
            message: `Guardian 审阅提示：${parsed.escalationReason}`
          })
        }
        break
      }
      case 'autoApprovalReview/strictReviewRequired': {
        const notice = extractCodexStrictReviewNotice(rawParams)
        if (notice.itemId) {
          const escalations = (runtime.escalationReasonsByItemId ??= new Map<string, string>())
          setBoundedMapEntry(escalations, notice.itemId, notice.reason)
        } else {
          runtime.pendingStrictReviewReason = notice.reason
        }
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: notice.reason
        })
        break
      }
      case 'item/fileChange/patchUpdated': {
        const patchPaths = extractCodexPatchPaths(rawParams)
        if (patchPaths.length > 0) {
          runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, patchPaths)
        }
        const extracted = extractCodexPatchPreviews(rawParams)
        if (extracted.itemId && extracted.diffPreviews.length > 0) {
          const patchCache = (runtime.fileChangePatchesByItemId ??= new Map<
            string,
            ApprovalDiffPreview[]
          >())
          if (!patchCache.has(extracted.itemId) && patchCache.size >= MAX_CACHED_PATCH_ITEMS) {
            const oldestKey = patchCache.keys().next().value
            if (oldestKey !== undefined) patchCache.delete(oldestKey)
          }
          patchCache.set(extracted.itemId, extracted.diffPreviews)
        }
        break
      }
      case 'turn/diff/updated': {
        const diffPaths = extractCodexTurnDiffPaths(params.diff)
        if (diffPaths.length > 0) {
          runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, diffPaths)
        }
        break
      }
      case 'turn/plan/updated': {
        const extracted = extractCodexPlanSteps(rawParams)
        if (extracted) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'steps.updated',
            steps: extracted.steps,
            explanation: extracted.explanation
          })
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        const usage = runtime.usageTracker?.onTokenUsageUpdated(
          rawParams as ThreadTokenUsageUpdatedNotification
        )
        if (usage) runtime.callbacks.onEvent(runtime.sessionId, { type: 'usage.updated', usage })
        break
      }
      case 'account/rateLimits/updated': {
        const rateLimit = parseCodexRateLimitsPayload(params)
        if (rateLimit) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            rateLimit
          })
        }
        break
      }
      case 'thread/name/updated': {
        const title = typeof params.threadName === 'string' ? params.threadName : params.name
        if (typeof title === 'string' && title.trim()) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            title: title.trim()
          })
        }
        break
      }
      case 'serverRequest/resolved': {
        const notif = rawParams as Partial<ServerRequestResolvedNotification>
        const targetRpcId = notif?.requestId
        if (targetRpcId === undefined || targetRpcId === null) break

        let matchedApprovalId: string | null = null
        for (const [approvalId, pending] of runtime.approvals.entries()) {
          if (pending.rpcId === targetRpcId || String(pending.rpcId) === String(targetRpcId)) {
            matchedApprovalId = approvalId
            break
          }
        }
        if (matchedApprovalId) {
          runtime.approvals.delete(matchedApprovalId)
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'approval.resolved',
            requestId: matchedApprovalId,
            decision: 'deny',
            resolvedBy: 'server',
            auditReason: '该审批请求已由 Codex 服务端超时或取消，已自动清理。',
            resolvedAt: Date.now()
          })
          break
        }

        let matchedUserInputId: string | null = null
        for (const [reqId, pending] of runtime.pendingUserInputs.entries()) {
          if (pending.rpcId === targetRpcId || String(pending.rpcId) === String(targetRpcId)) {
            matchedUserInputId = reqId
            break
          }
        }
        if (matchedUserInputId) {
          runtime.pendingUserInputs.delete(matchedUserInputId)
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'questions.updated',
            questions: []
          })
        }
        break
      }
      case 'model/rerouted': {
        const rerouted = [params.toModel, params.newModel, params.model].find(
          (v): v is string => typeof v === 'string' && v.trim().length > 0
        )
        if (rerouted) {
          runtime.activeTurnModel = rerouted.trim()
          runtime.confirmedModel = rerouted.trim()
        }
        const warningMsg = formatCodexModelReroutedWarning(rawParams)
        if (warningMsg) runtime.callbacks.onEvent(runtime.sessionId, { type: 'warning', message: warningMsg })
        break
      }
      case 'configWarning':
      case 'warning':
      case 'deprecationNotice':
      case 'guardianWarning': {
        // Invariant #6: configWarning must NEVER fail a task
        const message =
          typeof params.summary === 'string'
            ? params.summary
            : typeof params.message === 'string'
              ? params.message
              : JSON.stringify(params)
        runtime.callbacks.onEvent(runtime.sessionId, { type: 'warning', message })
        break
      }
      case 'error': {
        const errPayload = params.error && typeof params.error === 'object' ? params.error : params
        const classified = classifyCodexTurnError(errPayload)
        const willRetry = Boolean(params.willRetry)
        if (willRetry) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'warning',
            message: classified.message
          })
        } else {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'error',
            message: classified.message,
            ...(classified.code ? { code: classified.code } : {}),
            fatal: false
          })
        }
        break
      }
      case 'turn/completed': {
        const turn = asRecord(params.turn)
        const incomingTurnId = typeof turn.id === 'string' && turn.id.trim() ? turn.id.trim() : null
        if (incomingTurnId && runtime.staleTurnIds?.has(incomingTurnId)) {
          runtime.staleTurnIds.delete(incomingTurnId)
          break
        }
        if (incomingTurnId && runtime.compactTurnId && incomingTurnId === runtime.compactTurnId) {
          runtime.compactTurnId = null
          runtime.compactPendingCompletion = false
          if (runtime.compactPendingTimer) {
            clearTimeout(runtime.compactPendingTimer)
            runtime.compactPendingTimer = undefined
          }
          break
        }
        if (incomingTurnId && runtime.activeTurnId && incomingTurnId !== runtime.activeTurnId) break
        const turnId = incomingTurnId ?? runtime.activeTurnId ?? crypto.randomUUID()
        const stopReason = typeof turn.status === 'string' ? turn.status : 'completed'
        const completedModel =
          (typeof turn.model === 'string' && turn.model.trim()) ||
          runtime.activeTurnModel ||
          runtime.confirmedModel ||
          undefined
        if (
          this.hasForeignInFlightTurnStart(runtime) &&
          incomingTurnId &&
          (runtime.confirmedActiveTurnSeq !== runtime.activePromptSeq || runtime.activeTurnId !== incomingTurnId)
        ) {
          setBoundedMapEntry(
            (runtime.earlyCompletedTurns ??= new Map()),
            incomingTurnId,
            { usage: runtime.usageTracker?.onTurnCompleted(incomingTurnId), model: completedModel, stopReason },
            16
          )
          break
        }
        this.finishActiveTurn(runtime, turnId, stopReason, runtime.usageTracker?.onTurnCompleted(turnId), completedModel)
        break
      }
      default:
        break
    }
  }

  private handleServerRequest(
    runtime: CodexSessionRuntime,
    rpcId: string | number,
    method: string,
    rawParams: unknown
  ): void {
    const params = asRecord(rawParams)

    if (this.isRuntimeTurnAborted(runtime)) {
      const aborted = buildAbortedCodexServerResponse(method, rawParams)
      if (aborted.handled) {
        runtime.client.respond(rpcId, aborted.response)
        return
      }
    }

    if (method === 'item/permissions/requestApproval') {
      const parsed = formatCodexPermissionsApprovalSummary(params)
      const requestedPermissions = toGrantedPermissionProfile(params.permissions)

      if (runtime.mode === 'read-only') {
        const denyResp: PermissionsRequestApprovalResponse = { permissions: {}, scope: 'turn' }
        runtime.client.respond(rpcId, denyResp)
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: `只读模式锁已自动拦截 Codex 权限申请：${parsed.summary}`
        })
        return
      }

      if (runtime.mode === 'turbo' && !this.isApprovalForced(runtime)) {
        const allowResp: PermissionsRequestApprovalResponse = {
          permissions: requestedPermissions,
          scope: 'turn'
        }
        runtime.client.respond(rpcId, allowResp)
        return
      }

      const requestId = crypto.randomUUID()
      const itemId =
        typeof params.itemId === 'string' && params.itemId.trim() ? params.itemId.trim() : null
      const escalationReason = this.consumeEscalationReason(runtime, itemId)
      const permPaths = extractCodexPermissionApprovalPaths(params)
      runtime.approvals.set(requestId, { rpcId, method, requestedPermissions })
      // Invariant #4: Never leak raw Codex protocol JSON across adapter boundary
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'approval.request',
        requestId,
        kind: parsed.kind,
        summary: parsed.summary,
        ...(escalationReason ? { escalationReason } : {}),
        rawPayload: {
          kind: parsed.kind,
          summary: parsed.summary,
          ...(parsed.scopes.length > 0 ? { scopes: parsed.scopes } : {}),
          ...(permPaths.paths.length > 0 ? { paths: permPaths.paths } : {}),
          ...(permPaths.truncated ? { truncated: true } : {}),
          ...(parsed.kind === 'file' && permPaths.paths.length === 0 ? { targetMissing: true } : {}),
          ...(escalationReason ? { escalationReason } : {})
        }
      })
      return
    }

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'applyPatchApproval'
    ) {
      const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
      const cmdSummary = isFile ? null : formatCodexCommandApprovalSummary(params)
      const summary = isFile
        ? sanitizeStrictInlineText(params.reason ?? params.grantRoot, 320) || '允许 Codex 修改文件'
        : cmdSummary!.summary

      // Hard read-only mode lock: auto-decline write/command requests immediately
      if (runtime.mode === 'read-only') {
        const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval'
        const decision: ReviewDecision | 'decline' = isLegacy
          ? { denied: { rejection: '只读模式锁已自动拦截 Codex 权限请求' } }
          : 'decline'
        runtime.client.respond(rpcId, { decision })
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: `只读模式锁已自动拦截 Codex 权限请求：${summary}`
        })
        return
      }

      // Turbo (full-access) mode: auto-accept only when current turn is NOT forceApproval/remote locked
      if (runtime.mode === 'turbo' && !this.isApprovalForced(runtime)) {
        if (isFile) {
          const turboItemId =
            typeof params.itemId === 'string' && params.itemId.trim()
              ? params.itemId.trim()
              : typeof params.callId === 'string' && params.callId.trim()
                ? params.callId.trim()
                : null
          const turboPreviews =
            (turboItemId ? runtime.fileChangePatchesByItemId?.get(turboItemId) : undefined) ??
            extractCodexPatchPreviews(params).diffPreviews
          const turboFiles = extractCodexFileApprovalPaths(params, turboPreviews)
          if (turboFiles.paths.length > 0) {
            runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, turboFiles.paths)
          }
        }
        const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval'
        const decision: ReviewDecision | 'accept' = isLegacy ? 'approved' : 'accept'
        runtime.client.respond(rpcId, { decision })
        return
      }

      const requestId = crypto.randomUUID()
      const itemId =
        typeof params.itemId === 'string' && params.itemId.trim()
          ? params.itemId.trim()
          : typeof params.callId === 'string' && params.callId.trim()
            ? params.callId.trim()
            : null
      const escalationReason = this.consumeEscalationReason(runtime, itemId)
      let diffPreviews: ApprovalDiffPreview[] | undefined
      if (isFile) {
        const cached = itemId ? runtime.fileChangePatchesByItemId?.get(itemId) : undefined
        if (cached && cached.length > 0) {
          diffPreviews = cached
        } else {
          const inline = extractCodexPatchPreviews(params).diffPreviews
          if (inline.length > 0) diffPreviews = inline
        }
      }
      const evalCmd = isFile ? { truncated: false } : extractCodexEvalCommand(params)
      const evalFiles = isFile
        ? extractCodexFileApprovalPaths(params, diffPreviews)
        : { paths: [] as string[], truncated: false }

      runtime.approvals.set(requestId, {
        rpcId,
        method,
        ...(isFile && evalFiles.paths.length > 0 ? { filePaths: evalFiles.paths } : {})
      })
      // Invariant #4: Never leak raw Codex protocol JSON across adapter boundary
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'approval.request',
        requestId,
        kind: isFile ? 'file' : 'command',
        summary,
        ...(escalationReason ? { escalationReason } : {}),
        ...(diffPreviews && diffPreviews.length > 0 ? { diffPreviews } : {}),
        rawPayload: isFile
          ? {
              kind: 'file',
              summary,
              ...(evalFiles.paths.length > 0 ? { paths: evalFiles.paths } : { targetMissing: true }),
              ...(evalFiles.truncated ? { truncated: true } : {}),
              ...(escalationReason ? { escalationReason } : {}),
              ...(diffPreviews && diffPreviews.length > 0 ? { diffCount: diffPreviews.length } : {})
            }
          : {
              kind: 'command',
              summary,
              ...(evalCmd.command ? { command: evalCmd.command } : { targetMissing: true }),
              ...(evalCmd.truncated ? { truncated: true } : {}),
              ...(cmdSummary?.actionKind ? { actionKind: cmdSummary.actionKind } : {}),
              ...(cmdSummary?.networkHost ? { networkHost: cmdSummary.networkHost } : {}),
              ...(escalationReason ? { escalationReason } : {})
            }
      })
      return
    }

    // Passive defensive compatibility for EXPERIMENTAL item/tool/requestUserInput
    // while strictly keeping capabilities.experimentalApi = false (Invariant #4).
    if (method === 'item/tool/requestUserInput') {
      const extracted = extractCodexUserInputQuestions(rawParams)
      if (extracted.questions.length === 0) {
        const emptyResp: ToolRequestUserInputResponse = { answers: {} }
        runtime.client.respond(rpcId, emptyResp)
        return
      }
      const requestId = crypto.randomUUID()
      runtime.pendingUserInputs.set(requestId, {
        rpcId,
        questionIds: extracted.questionIds,
        optionLabelMap: extracted.optionLabelMap
      })
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'questions.updated',
        requestId,
        questions: extracted.questions
      })
      return
    }

    runtime.client.respondError(rpcId, -32601, `Unsupported server request: ${method}`)
  }

  private async fetchAvailableModels(runtime: CodexSessionRuntime): Promise<void> {
    try {
      const res = await runtime.client.request('model/list', { includeHidden: false }, 10_000)
      if (this.sessions.get(runtime.sessionId) !== runtime) return
      const models = parseCodexModelListResult(res)
      if (models.length > 0) {
        const defaultModel = models.find((m) => m.isDefault)?.id ?? null
        if (!runtime.confirmedModel && defaultModel) {
          runtime.confirmedModel = defaultModel
        }
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'session.meta',
          models,
          ...(runtime.confirmedModel ? { activeModel: runtime.confirmedModel } : {})
        })
      }
    } catch {
      // Best-effort discovery: older/custom servers or test mocks may not implement model/list
    }
  }
}
