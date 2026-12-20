import crypto from 'node:crypto'
import { addBoundedSetEntry, asRecord, setBoundedMapEntry, toNonEmptyString } from '@shared/runtimeGuards'
import { IdleRuntimeReaper } from '../IdleRuntimeReaper'
import {
  clampBoundedText,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import {
  hasBillableUsage,
  type AgentQuestionItem,
  type AgentStepItem,
  type ModelOption,
  type RateLimitInfo,
  type ToolAutoReviewInfo,
  type ToolMutationScope,
  type UnifiedMode
} from '@shared/events'
import { resolveAdapterModelAndEffort } from '@shared/modelSpec'
import { normalizeWorktreePathKey } from '../../vcs/GitWorktreeService'
import { classifyAgyToolCall, mergeToolMutationScopes } from '../../diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_MUTATING_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  type HostMcpEndpoint
} from '../../mcp/PatchbayHostMcpServer'
import { JsonRpcStdioClient, type StdioAdapterOptions } from '../JsonRpcStdioClient'
import type {
  AgentAdapterCallbacks,
  AgentForkSessionParams,
  AgentForkSessionResult,
  AgentPromptParams,
  AgentStartSessionParams,
  IAgentAdapter
} from '../types'
import {
  buildAgyAcpArgs,
  buildAgyAutoFallbackModes,
  buildAgyPromptBlocks,
  classifyAgyAsyncWaitTool,
  classifyAgyRpcError,
  detectAgyPrematureAsyncEnd,
  extractAgyApprovalDiffPreviews,
  extractAgyApprovalTargets,
  extractAgyAutoReview,
  extractAgyAutoReviewCapability,
  extractAgyCurrentModelId,
  extractAgyEscalationReason,
  extractAgyFocusUpdate,
  extractAgyHttpMcpCapability,
  extractAgyImagePromptCapability,
  extractAgyLoadSessionCapability,
  extractAgyNativeForkCapability,
  extractAgyQuestionsUpdate,
  extractAgyRateLimitInfo,
  extractAgyResetTimeHint,
  extractAgyStepsUpdate,
  extractAgySystemPromptAppendCapability,
  extractAgyThoughtLevelConfig,
  extractAgyToolCallContentText,
  extractPatchbayHostMcpCall,
  formatPatchbayHostMcpSummary,
  isAgyAutoModeUnavailableError,
  isAgyFocusToolUpdate,
  isAgyQuestionToolUpdate,
  isAgySessionNotFoundError,
  isAgyStepsToolUpdate,
  mapModeToAgyAcp,
  normalizeAgentStepStatus,
  normalizeAgyUsage,
  parseAgyAvailableModels,
  parseAgyAvailableModes,
  type AgyAsyncWaitToolKind,
  type AgyPrematureAsyncEndInput,
  type AgyThoughtLevelConfig,
  type ClassifiedAgyError
} from './agyPayloadParsers'

export type {
  AgyAsyncWaitToolKind,
  AgyPrematureAsyncEndInput,
  AgyThoughtLevelConfig,
  ClassifiedAgyError
}
export {
  buildAgyAcpArgs,
  buildAgyPromptBlocks,
  classifyAgyAsyncWaitTool,
  classifyAgyRpcError,
  detectAgyPrematureAsyncEnd,
  extractAgyApprovalDiffPreviews,
  extractAgyAutoReview,
  extractAgyAutoReviewCapability,
  extractAgyEscalationReason,
  extractAgyFocusUpdate,
  extractAgyHttpMcpCapability,
  extractAgyImagePromptCapability,
  extractAgyLoadSessionCapability,
  extractAgyNativeForkCapability,
  extractAgyQuestionsUpdate,
  extractAgyRateLimitInfo,
  extractAgyResetTimeHint,
  extractAgyStepsUpdate,
  extractAgySystemPromptAppendCapability,
  extractAgyThoughtLevelConfig,
  extractPatchbayHostMcpCall,
  isAgyAutoModeUnavailableError,
  isAgyFocusToolUpdate,
  isAgyQuestionToolUpdate,
  isAgySessionNotFoundError,
  isAgyStepsToolUpdate,
  mapModeToAgyAcp,
  normalizeAgentStepStatus,
  normalizeAgyUsage
}

interface PendingAgyApproval {
  rpcId: string | number
  allowOptionId: string | null
  denyOptionId: string | null
}

export interface AgyAcpAdapterOptions extends StdioAdapterOptions {
  resolveHostMcp?: (sessionId: string) => Promise<HostMcpEndpoint | null>
  isApprovalForced?: (sessionId: string) => boolean
}

interface AgySessionRuntime {
  terminalErrorEmitted: boolean
  hasActiveTurn: boolean
  activeTurnForceApproval?: boolean
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  externalSessionId: string
  mode: UnifiedMode
  turboProcess: boolean
  hostMcpAttached: boolean
  availableModes: string[]
  availableModels: ModelOption[]
  supportsImagePrompt: boolean
  supportsLoadSession: boolean
  supportsAutoReview: boolean
  supportsNativeFork: boolean
  confirmedModel: string | null
  thoughtLevelConfig: AgyThoughtLevelConfig | null
  confirmedThoughtLevel: string | null
  latestContextUsed?: number
  latestContextWindow?: number
  lastStepsSignature?: string
  lastFocusText?: string
  lastQuestionsSignature?: string
  seenQuestionToolCallIds?: Set<string>
  activeTurnQuestionToolCallIds?: Set<string>
  activeTurnOutputEmitted?: boolean
  activeTurnLastToolCallId?: string | null
  activeTurnLastToolKind?: AgyAsyncWaitToolKind | null
  activeTurnLastToolName?: string | null
  activeTurnTextAfterLastTool?: string
  activeTurnLastStreamActivityAt?: number
  toolMutations?: Map<string, ToolMutationScope>
  toolAutoReviews?: Map<string, ToolAutoReviewInfo>
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingAgyApproval>
}

export class AgyAcpAdapter implements IAgentAdapter {
  private readonly abortRequested = new Set<string>()
  private readonly closedGenerations = new Map<string, number>()
  private disposed = false
  public readonly engine = 'agy' as const
  // Verified against Antigravity ACP Server 1.5.26: ACP v1 blocks session/prompt until turn end
  // and does not expose a public session/steer RPC yet. Keep false until ACP exposes steering.
  public readonly supportsSteer = false
  private readonly sessions = new Map<string, AgySessionRuntime>()

  // Includes clients that are still handshaking or waiting for their tree to exit.
  private readonly startingClients = new Map<string, JsonRpcStdioClient>()
  private readonly ensuringSessions = new Map<string, Promise<string>>()
  private readonly pendingModes = new Map<string, UnifiedMode>()
  private readonly compactingSessions = new Set<string>()
  private readonly modeUpdateSeq = new Map<string, number>()
  private nextModeSeq = 0
  private readonly clients = new Set<JsonRpcStdioClient>()
  private readonly inFlightOps = new Map<string, number>()
  private readonly learnedThoughtLevelsByModel = new Map<string, AgyThoughtLevelConfig>()
  private discoveredDefaultModelId: string | null = null
  private lastKnownSupportsNativeFork: boolean | null = null
  private readonly idleReaper: IdleRuntimeReaper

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

  constructor(private readonly options: AgyAcpAdapterOptions = {}) {
    this.idleReaper = new IdleRuntimeReaper({
      idleTtlMs: options.idleSessionTtlMs,
      maxIdleSessions: options.maxIdleSessions,
      sweepIntervalMs: options.idleSweepIntervalMs,
      now: options.idleClock,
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
    return runtime.hasActiveTurn || runtime.approvals.size > 0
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

  private now(): number {
    return (this.options.idleClock ?? Date.now)()
  }

  private isStaleSession(sessionId: string, expectedGen: number): boolean {
    return this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== expectedGen
  }

  private isApprovalForced(runtime: AgySessionRuntime): boolean {
    return (
      runtime.activeTurnForceApproval === true ||
      this.compactingSessions.has(runtime.sessionId) ||
      this.options.isApprovalForced?.(runtime.sessionId) === true
    )
  }

  getLearnedThoughtLevelsForModel(modelId: string): string[] | undefined {
    const cfg = this.learnedThoughtLevelsByModel.get(modelId)
    return cfg && cfg.options.length > 0 ? [...cfg.options] : undefined
  }

  async ensureSession(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('AgyAcpAdapter is disposed')
    }
    const wantTurbo = params.mode === 'turbo'
    const existing = this.sessions.get(params.sessionId)
    if (existing && existing.client.isRunning() && existing.turboProcess === wantTurbo) {
      existing.callbacks = callbacks
      this.idleReaper.touch(params.sessionId)
      return existing.externalSessionId
    }

    const inFlight = this.ensuringSessions.get(params.sessionId)
    if (inFlight) {
      return inFlight.then((extId) => {
        const rt = this.sessions.get(params.sessionId)
        if (rt) rt.callbacks = callbacks
        return extId
      })
    }

    const initPromise = this.ensureSessionInternal(params, callbacks).finally(() => {
      if (this.ensuringSessions.get(params.sessionId) === initPromise) {
        this.ensuringSessions.delete(params.sessionId)
      }
    })
    this.ensuringSessions.set(params.sessionId, initPromise)
    return initPromise
  }

  private async ensureSessionInternal(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('AgyAcpAdapter is disposed')
    }
    const wantTurbo = params.mode === 'turbo'
    const existing = this.sessions.get(params.sessionId)
    let expectedGen = this.closedGenerations.get(params.sessionId) ?? 0
    if (existing && existing.client.isRunning()) {
      if (existing.turboProcess === wantTurbo) {
        existing.callbacks = callbacks
        return existing.externalSessionId
      }
      const preservedExternalId = existing.externalSessionId
      expectedGen += 1
      await this.closeSession(params.sessionId)
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('AgyAcpAdapter closed or disposed during mode process switch')
      }
      params = {
        ...params,
        externalSessionId: params.externalSessionId ?? preservedExternalId
      }
    }

    const runtimeHolder: { current: AgySessionRuntime | null } = { current: null }

    const client = new JsonRpcStdioClient(
      'agy',
      buildAgyAcpArgs(params.mode),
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
          if (/warn|deprecated/i.test(line)) {
            rt.callbacks.onEvent(rt.sessionId, { type: 'warning', message: line })
          }
        },
        onExit: (code, signal, info) => {
          this.clients.delete(client)
          if (this.startingClients.get(params.sessionId) === client) this.startingClients.delete(params.sessionId)
          const rt = runtimeHolder.current
          const active = rt?.hasActiveTurn
          const message = client.describeExit(code, signal)
          if (rt) this.retireRuntime(rt)
          if (info?.intentional || rt?.terminalErrorEmitted) return
          if (code !== 0 || signal !== null || active) {
            if (rt) rt.terminalErrorEmitted = true
            const recipient = rt?.callbacks ?? callbacks
            recipient.onEvent(params.sessionId, {
              type: 'error', code: 'process-exited', fatal: true, recoverable: true, message
            })
          }
        }
      },
      undefined,
      this.options.clientOptions
    )

    if (client.needsAsyncSpecResolution()) {
      const resolvedSpec = await client.resolveSpecAsync()
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during start')
      }
      client.start(resolvedSpec)
    } else {
      client.start()
    }
    this.clients.add(client)
    this.startingClients.set(params.sessionId, client)

    try {
      const initResult = asRecord(
        await client.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false
          },
          clientInfo: { name: 'patchbay', version: '0.1.0' }
        })
      )
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during initialize')
      }

      const supportsHttpMcp = extractAgyHttpMcpCapability(initResult)
      const supportsSystemPromptAppend = extractAgySystemPromptAppendCapability(initResult)
      const supportsAutoReview = extractAgyAutoReviewCapability(initResult)
      const supportsNativeFork = extractAgyNativeForkCapability(initResult)
      this.lastKnownSupportsNativeFork = supportsNativeFork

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
        throw new Error('Agy session closed or adapter disposed during host MCP setup')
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
      const hostMcpMeta =
        hostMcp && supportsSystemPromptAppend
          ? {
              antigravity: {
                systemPrompt: {
                  append: hostMcp.systemInstruction
                }
              }
            }
          : undefined
      let hostMcpAttached = hostMcp !== null

      let sessionResult: Record<string, unknown> | null = null
      if (params.externalSessionId) {
        try {
          const loaded = await client.request('session/load', {
            sessionId: params.externalSessionId,
            cwd: params.cwd,
            mcpServers: hostMcpServers,
            ...(hostMcpMeta ? { _meta: hostMcpMeta } : {})
          })
          sessionResult = { sessionId: params.externalSessionId, ...asRecord(loaded) }
        } catch (err) {
          if (this.isStaleSession(params.sessionId, expectedGen)) throw err
          if (hostMcpAttached) {
            try {
              const loadedFallback = await client.request('session/load', {
                sessionId: params.externalSessionId,
                cwd: params.cwd,
                mcpServers: []
              })
              hostMcpAttached = false
              sessionResult = { sessionId: params.externalSessionId, ...asRecord(loadedFallback) }
            } catch (fallbackErr) {
              if (this.isStaleSession(params.sessionId, expectedGen)) throw fallbackErr
              // Explicit recovery must not replace a failed resume with an empty conversation.
              if (params.requireResume) throw fallbackErr
              sessionResult = null
            }
          } else {
            // Explicit recovery must not replace a failed resume with an empty conversation.
            if (params.requireResume) throw err
            sessionResult = null
          }
        }
      }
      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed during session/load')
      }

      if (!sessionResult) {
        try {
          const created = await client.request('session/new', {
            cwd: params.cwd,
            mcpServers: hostMcpServers,
            ...(hostMcpMeta ? { _meta: hostMcpMeta } : {})
          })
          sessionResult = asRecord(created)
        } catch (err) {
          if (
            this.isStaleSession(params.sessionId, expectedGen) ||
            !hostMcpAttached ||
            !client.isRunning()
          ) {
            throw err
          }
          const createdFallback = await client.request('session/new', {
            cwd: params.cwd,
            mcpServers: []
          })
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
        throw new Error('Agy session closed or adapter disposed during session/new')
      }

      const externalSessionId =
        typeof sessionResult.sessionId === 'string' && sessionResult.sessionId
          ? sessionResult.sessionId
          : crypto.randomUUID()

      const { model: resolvedModel, thoughtLevel: resolvedThoughtLevel } =
        resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
      const activeModelId = extractAgyCurrentModelId(sessionResult)
      if (!params.externalSessionId && activeModelId) {
        this.discoveredDefaultModelId = activeModelId
      }
      const thoughtLevelConfig = extractAgyThoughtLevelConfig(sessionResult)
      if (thoughtLevelConfig && activeModelId) {
        this.learnThoughtLevelConfig(activeModelId, thoughtLevelConfig)
      }
      const models = this.enrichModelsWithLearnedThoughtLevels(
        parseAgyAvailableModels(sessionResult, this.discoveredDefaultModelId)
      )

      const runtime: AgySessionRuntime = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        client,
        externalSessionId,
        mode: params.mode,
        turboProcess: wantTurbo,
        hostMcpAttached,
        availableModes: parseAgyAvailableModes(sessionResult),
        availableModels: models,
        supportsImagePrompt: extractAgyImagePromptCapability(initResult),
        supportsLoadSession: extractAgyLoadSessionCapability(initResult),
        supportsAutoReview,
        supportsNativeFork,
        confirmedModel: activeModelId,
        thoughtLevelConfig,
        confirmedThoughtLevel: thoughtLevelConfig?.currentValue ?? null,
        callbacks,
        terminalErrorEmitted: false,
        hasActiveTurn: false,
        activeTurnForceApproval: false,
        approvals: new Map()
      }
      runtimeHolder.current = runtime

      // Sync mode, model, and thought level before exposing the runtime in `this.sessions`,
      // and keep `startingClients` / `inFlightOps` active until configuration is settled so
      // concurrent `setMode('turbo')` or eviction sweeps never act on an unready session.
      const endStartupOp = this.beginInFlightOp(params.sessionId)
      try {
        await this.applyMode(runtime, params.mode)
        if (this.isStaleSession(params.sessionId, expectedGen)) {
          throw new Error('Agy session closed or adapter disposed during applyMode')
        }

        if (resolvedModel && resolvedModel !== runtime.confirmedModel) {
          await this.applyModel(runtime, resolvedModel)
        }
        if (resolvedThoughtLevel && resolvedThoughtLevel !== runtime.confirmedThoughtLevel) {
          await this.applyThoughtLevel(runtime, resolvedThoughtLevel)
        }
        if (this.isStaleSession(params.sessionId, expectedGen)) {
          throw new Error('Agy session closed or adapter disposed after startup')
        }

        const pendingMode = this.pendingModes.get(params.sessionId)
        if (pendingMode !== undefined) {
          this.pendingModes.delete(params.sessionId)
          if ((pendingMode === 'turbo') !== runtime.turboProcess) {
            if (this.startingClients.get(params.sessionId) === client) {
              this.startingClients.delete(params.sessionId)
            }
            runtimeHolder.current = null
            await client.kill().catch(() => {})
            this.clients.delete(client)
            return this.ensureSessionInternal(
              {
                ...params,
                mode: pendingMode,
                model: runtime.confirmedModel,
                thoughtLevel: runtime.confirmedThoughtLevel,
                externalSessionId
              },
              callbacks
            )
          }
          if (pendingMode !== runtime.mode) {
            await this.applyMode(runtime, pendingMode)
          }
        }
      } finally {
        endStartupOp()
      }

      if (this.isStaleSession(params.sessionId, expectedGen)) {
        throw new Error('Agy session closed or adapter disposed before commit')
      }
      if (this.startingClients.get(params.sessionId) === client) {
        this.startingClients.delete(params.sessionId)
      }
      this.sessions.set(params.sessionId, runtime)
      this.idleReaper.touch(params.sessionId)
      this.idleReaper.sweep()
      callbacks.onExternalSessionId?.(params.sessionId, externalSessionId)

      const initRateLimit = extractAgyRateLimitInfo(initResult)
      const sessionRateLimit = extractAgyRateLimitInfo(sessionResult)
      const mergedRateLimit: RateLimitInfo | undefined =
        initRateLimit || sessionRateLimit
          ? {
              limitId: sessionRateLimit?.limitId ?? initRateLimit?.limitId,
              planType: sessionRateLimit?.planType ?? initRateLimit?.planType,
              tier: sessionRateLimit?.tier ?? initRateLimit?.tier,
              primary: sessionRateLimit?.primary ?? initRateLimit?.primary,
              secondary: sessionRateLimit?.secondary ?? initRateLimit?.secondary
            }
          : undefined
      if (models.length > 0 || mergedRateLimit || runtime.confirmedModel) {
        callbacks.onEvent(params.sessionId, {
          type: 'session.meta',
          models: models.length > 0 ? models : undefined,
          ...(runtime.confirmedModel ? { activeModel: runtime.confirmedModel } : {}),
          rateLimit: mergedRateLimit
        })
      }

      return externalSessionId
    } catch (err) {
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
    this.abortRequested.delete(params.sessionId)
    const modeSeqBeforeEnsure = this.modeUpdateSeq.get(params.sessionId) ?? 0
    const { model: resolvedModel, thoughtLevel: resolvedThoughtLevel } =
      resolveAdapterModelAndEffort(params.model, params.thoughtLevel)
    const preExistingRuntime = this.sessions.get(params.sessionId)
    await this.ensureSession(
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mode: params.mode,
        model: resolvedModel,
        thoughtLevel: resolvedThoughtLevel,
        externalSessionId: params.externalSessionId
      },
      callbacks
    )
    let runtime = this.sessions.get(params.sessionId)
    if (!runtime) throw new Error('agy session runtime missing after initialization')
    if (this.abortRequested.has(params.sessionId)) return
    runtime.callbacks = callbacks
    let reusedExistingRuntime = Boolean(preExistingRuntime && runtime === preExistingRuntime)
    const turnId = crypto.randomUUID()
    let turnStartedEmitted = false
    let pendingRecoveryWarning: string | null = null

    for (let attempt = 0; attempt < 2; attempt++) {
      let retryWithReloadedRuntime = false
      try {
        if (
          (this.modeUpdateSeq.get(params.sessionId) ?? 0) === modeSeqBeforeEnsure &&
          runtime.mode !== params.mode
        ) {
          await this.applyMode(runtime, params.mode)
        }

        if (resolvedModel && resolvedModel !== runtime.confirmedModel) {
          await this.applyModel(runtime, resolvedModel)
        }

        if (resolvedThoughtLevel && resolvedThoughtLevel !== runtime.confirmedThoughtLevel) {
          await this.applyThoughtLevel(runtime, resolvedThoughtLevel)
        }

        if (this.abortRequested.has(params.sessionId)) return
        runtime.hasActiveTurn = true
        runtime.activeTurnForceApproval = params.forceApproval === true
        runtime.lastStepsSignature = undefined
        runtime.lastFocusText = undefined
        runtime.lastQuestionsSignature = undefined
        runtime.activeTurnQuestionToolCallIds?.clear()
        runtime.activeTurnOutputEmitted = false
        runtime.activeTurnLastToolCallId = null
        runtime.activeTurnLastToolKind = null
        runtime.activeTurnLastToolName = null
        runtime.activeTurnTextAfterLastTool = ''
        runtime.activeTurnLastStreamActivityAt = this.now()
        runtime.toolMutations?.clear()
        runtime.toolAutoReviews?.clear()
        const activeRuntime = runtime
        activeRuntime.client.watchTurn(
          this.options,
          () => activeRuntime.approvals.size > 0,
          (message) => {
            activeRuntime.terminalErrorEmitted = true
            this.retireRuntime(activeRuntime)
            void activeRuntime.client.kill(new Error(message))
            activeRuntime.callbacks.onEvent(activeRuntime.sessionId, {
              type: 'error',
              code: 'heartbeat-timeout',
              fatal: true,
              recoverable: true,
              message
            })
          }
        )
        if (!turnStartedEmitted) {
          turnStartedEmitted = true
          callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
        }
        if (pendingRecoveryWarning) {
          callbacks.onEvent(params.sessionId, {
            type: 'warning',
            message: pendingRecoveryWarning
          })
          pendingRecoveryWarning = null
        }

        const promptBlocks = buildAgyPromptBlocks(
          params.text,
          params.attachments,
          runtime.supportsImagePrompt
        )

        const res = asRecord(
          await runtime.client.request(
            'session/prompt',
            {
              sessionId: runtime.externalSessionId,
              prompt: promptBlocks
            },
            0 // A long approval or a chatty turn must not hit an absolute RPC deadline.
          )
        )

        const normalizedUsage = normalizeAgyUsage(
          res.usage,
          runtime.latestContextUsed,
          runtime.latestContextWindow
        )
        const usage = normalizedUsage
          ? {
              ...normalizedUsage,
              turnId,
              ...(hasBillableUsage(normalizedUsage) ? { completeness: 'exact' as const } : {})
            }
          : undefined

        if (usage) {
          callbacks.onEvent(params.sessionId, { type: 'usage.updated', usage })
        }

        const stopReason = typeof res.stopReason === 'string' ? res.stopReason : 'end_turn'
        const prematureWarning = detectAgyPrematureAsyncEnd({
          stopReason,
          lastToolKind: runtime.activeTurnLastToolKind ?? null,
          lastToolName: runtime.activeTurnLastToolName ?? null,
          textAfterLastTool: runtime.activeTurnTextAfterLastTool ?? '',
          silenceAfterLastActivityMs: Math.max(
            0,
            this.now() - (runtime.activeTurnLastStreamActivityAt ?? this.now())
          )
        })
        if (prematureWarning) {
          callbacks.onEvent(params.sessionId, {
            type: 'warning',
            message: prematureWarning
          })
        }

        const completedModel = runtime.confirmedModel ?? resolvedModel ?? undefined
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId,
          usage,
          ...(completedModel ? { model: completedModel } : {}),
          stopReason
        })
        return
      } catch (err) {
        const canAutoReloadStaleSession =
          attempt === 0 &&
          reusedExistingRuntime &&
          runtime.supportsLoadSession &&
          Boolean(runtime.externalSessionId) &&
          !runtime.activeTurnOutputEmitted &&
          !this.abortRequested.has(params.sessionId) &&
          isAgySessionNotFoundError(err)

        if (canAutoReloadStaleSession) {
          const staleExternalId = runtime.externalSessionId
          this.cancelPendingApprovals(runtime)
          runtime.hasActiveTurn = false
          runtime.activeTurnForceApproval = false
          runtime.client.stopHeartbeat()
          runtime.terminalErrorEmitted = true
          this.retireRuntime(runtime)
          await runtime.client.kill().catch(() => {})

          try {
            await this.ensureSession(
              {
                sessionId: params.sessionId,
                cwd: params.cwd,
                mode: params.mode,
                model: resolvedModel,
                thoughtLevel: resolvedThoughtLevel,
                externalSessionId: staleExternalId,
                requireResume: true
              },
              callbacks
            )
          } catch (reloadErr) {
            if (this.abortRequested.has(params.sessionId)) return
            const classifiedReload = classifyAgyRpcError(reloadErr)
            callbacks.onEvent(params.sessionId, {
              type: 'error',
              message: classifiedReload.message,
              ...(classifiedReload.code ? { code: classifiedReload.code } : {}),
              recoverable: classifiedReload.recoverable ?? true,
              fatal: classifiedReload.fatal
            })
            throw reloadErr
          }

          if (this.abortRequested.has(params.sessionId)) return
          const reloadedRuntime = this.sessions.get(params.sessionId)
          if (!reloadedRuntime) {
            throw new Error('agy session runtime missing after stale-session reload')
          }
          runtime = reloadedRuntime
          runtime.callbacks = callbacks
          reusedExistingRuntime = false
          pendingRecoveryWarning =
            '检测到 Antigravity 底层工作进程连接失效，已自动重启进程并恢复原会话上下文。'
          retryWithReloadedRuntime = true
        } else {
          if (!runtime.terminalErrorEmitted && this.sessions.get(params.sessionId) === runtime) {
            const classified = classifyAgyRpcError(err)
            if (classified.retireSession) {
              runtime.terminalErrorEmitted = true
              this.retireRuntime(runtime)
              void runtime.client.kill().catch(() => {})
            }
            callbacks.onEvent(params.sessionId, {
              type: 'error',
              message: classified.message,
              ...(classified.code ? { code: classified.code } : {}),
              ...(classified.recoverable !== undefined
                ? { recoverable: classified.recoverable }
                : {}),
              fatal: classified.fatal
            })
          }
          throw err
        }
      } finally {
        if (!retryWithReloadedRuntime) {
          this.cancelPendingApprovals(runtime)
          runtime.hasActiveTurn = false
          runtime.activeTurnForceApproval = false
          runtime.client.stopHeartbeat()
          if (this.sessions.get(params.sessionId) === runtime) {
            this.idleReaper.touch(params.sessionId)
            this.idleReaper.sweep()
          }
        }
      }
    }
  }

  async setMode(sessionId: string, mode: UnifiedMode): Promise<void> {
    this.modeUpdateSeq.set(sessionId, ++this.nextModeSeq)
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      if (this.startingClients.has(sessionId)) {
        this.pendingModes.set(sessionId, mode)
      }
      return
    }
    this.pendingModes.delete(sessionId)
    const wantTurbo = mode === 'turbo'
    if (runtime.turboProcess !== wantTurbo) {
      if (runtime.hasActiveTurn) {
        // Never kill an active turn to swap CLI process flags; apply ACP mode + runtime lock
        // live now, and let ensureSession respawn with the new process flags on the next turn.
        await this.applyMode(runtime, mode)
        const forceApprovalActive = this.isApprovalForced(runtime)
        runtime.callbacks.onEvent(sessionId, {
          type: 'warning',
          message: wantTurbo
            ? forceApprovalActive
              ? '权限已切换为完全权限，当前远端/受控回合仍强制执行人工审批；无沙箱进程将在下一回合自动切换。'
              : '权限已切换为完全权限，当前回合将继续运行并自动放行审批；无沙箱进程将在下一回合自动切换。'
            : `权限已切换为 ${mode}，当前回合将继续运行；沙箱隔离进程将在下一回合自动切回（如需立即中止请点击停止）。`
        })
        return
      }
      const { cwd, externalSessionId, confirmedModel, confirmedThoughtLevel, callbacks } = runtime
      const expectedGen = (this.closedGenerations.get(sessionId) ?? 0) + 1
      await this.closeSession(sessionId)
      if (this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== expectedGen) {
        return
      }
      await this.ensureSession(
        {
          sessionId,
          cwd,
          mode,
          model: confirmedModel,
          thoughtLevel: confirmedThoughtLevel,
          externalSessionId
        },
        callbacks
      )
      return
    }
    await this.applyMode(runtime, mode)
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
        message: '当前处于只读模式锁，已拒绝放行挂起的审批请求。'
      })
    }

    if (effectiveDecision === 'allow' && !pending.allowOptionId) {
      runtime.callbacks.onEvent(sessionId, { type: 'warning', message: '未提供一次性放行选项，已取消请求。' })
    }
    if (effectiveDecision === 'allow' && pending.allowOptionId) {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'selected', optionId: pending.allowOptionId }
      })
    } else if (effectiveDecision === 'deny' && pending.denyOptionId) {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'selected', optionId: pending.denyOptionId }
      })
    } else {
      runtime.client.respond(pending.rpcId, {
        outcome: { outcome: 'cancelled' }
      })
    }
  }

  private cancelPendingApprovals(runtime: AgySessionRuntime): void {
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

  async abortTurn(sessionId: string): Promise<void> {
    this.abortRequested.add(sessionId)
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.cancelPendingApprovals(runtime)
    if (!runtime.client.isRunning()) return
    runtime.client.notify('session/cancel', { sessionId: runtime.externalSessionId })
  }

  async compactSession(
    sessionId: string,
    checkpointMarkdown: string,
    callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      return { method: 'checkpoint-handoff-ready' }
    }
    runtime.callbacks = callbacks
    const prevForceApproval = runtime.activeTurnForceApproval
    runtime.activeTurnForceApproval = true
    this.compactingSessions.add(sessionId)
    const endOp = this.beginInFlightOp(sessionId)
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
      const compactUsage = normalizeAgyUsage(
        compactRes.usage,
        runtime.latestContextUsed,
        runtime.latestContextWindow
      )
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
      return { method: 'agy:/compact' }
    } catch (err) {
      // R2-07: Never respawn a continuation child process if the session was closed/deleted or adapter disposed
      if (
        this.disposed ||
        (this.closedGenerations.get(sessionId) ?? 0) !== startGen ||
        this.sessions.get(sessionId) !== runtime
      ) {
        throw err
      }
      // Fallback: start clean continuation session and inject checkpoint summary BEFORE switching ID
      const cwd = runtime.cwd
      const mode = runtime.mode
      const model = runtime.confirmedModel
      await this.closeSession(sessionId)
      if (this.disposed || (this.closedGenerations.get(sessionId) ?? 0) !== startGen + 1) {
        throw err
      }
      const newExtId = await this.ensureSession({ sessionId, cwd, mode, model }, callbacks)
      const newRuntime = this.sessions.get(sessionId)
      if (!newRuntime) {
        throw new Error('Failed to initialize clean agy continuation session')
      }
      newRuntime.activeTurnForceApproval = true
      await newRuntime.client.request(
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
      return { method: 'agy:clean-session-handoff', newExternalSessionId: newExtId }
    } finally {
      this.compactingSessions.delete(sessionId)
      runtime.activeTurnForceApproval = prevForceApproval
      const latestRuntime = this.sessions.get(sessionId)
      if (latestRuntime && latestRuntime !== runtime) {
        latestRuntime.activeTurnForceApproval = false
      }
      endOp()
    }
  }

  async forkExternalSession(
    params: AgentForkSessionParams,
    _callbacks: AgentAdapterCallbacks
  ): Promise<AgentForkSessionResult | null> {
    if (this.disposed) return null
    // ACP `session/fork` forks from the tip of a live/persisted session; historical mid-thread
    // branches must fall back to HandoffPackService so later turns are never leaked.
    if (!params.isLatestMessage) return null
    const sourceExternalId = params.sourceExternalSessionId?.trim()
    if (!sourceExternalId) return null

    const sourceRuntime = this.sessions.get(params.sourceSessionId)
    const sameCwd =
      sourceRuntime != null &&
      normalizeWorktreePathKey(sourceRuntime.cwd) === normalizeWorktreePathKey(params.cwd)
    if (sourceRuntime && sourceRuntime.client.isRunning()) {
      if (!sourceRuntime.supportsNativeFork) return null
      if (sameCwd && !sourceRuntime.hasActiveTurn) {
        const endOp = this.beginInFlightOp(params.sourceSessionId)
        try {
          const res = asRecord(
            await sourceRuntime.client.request(
              'session/fork',
              {
                sessionId: sourceExternalId,
                cwd: params.cwd,
                mcpServers: []
              },
              30_000
            )
          )
          const forkedId =
            toNonEmptyString(res.sessionId) ??
            toNonEmptyString(res.session_id) ??
            toNonEmptyString(res.id)
          return forkedId ? { externalSessionId: forkedId } : null
        } catch {
          return null
        } finally {
          endOp()
        }
      }
    }

    if (this.lastKnownSupportsNativeFork === false) return null

    const tempClient = new JsonRpcStdioClient(
      'agy',
      buildAgyAcpArgs(params.mode),
      params.cwd,
      {
        onNotification: () => {},
        onServerRequest: (rpcId, method) => {
          tempClient.respondError(rpcId, -32601, `Unsupported client method during fork: ${method}`)
        }
      },
      undefined,
      this.options.clientOptions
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
      const initResult = asRecord(
        await tempClient.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false
            },
            clientInfo: { name: 'patchbay', version: '0.1.0' }
          },
          15_000
        )
      )
      const supportsNativeFork = extractAgyNativeForkCapability(initResult)
      this.lastKnownSupportsNativeFork = supportsNativeFork
      if (!supportsNativeFork) return null

      const res = asRecord(
        await tempClient.request(
          'session/fork',
          {
            sessionId: sourceExternalId,
            cwd: params.cwd,
            mcpServers: []
          },
          30_000
        )
      )
      const forkedId =
        toNonEmptyString(res.sessionId) ??
        toNonEmptyString(res.session_id) ??
        toNonEmptyString(res.id)
      return forkedId ? { externalSessionId: forkedId } : null
    } catch {
      return null
    } finally {
      await tempClient.kill().catch(() => {})
      this.clients.delete(tempClient)
    }
  }

  private learnThoughtLevelConfig(
    modelId: string | null | undefined,
    config: AgyThoughtLevelConfig | null
  ): boolean {
    const cleanModel = modelId?.trim()
    if (!cleanModel || !config || config.options.length === 0) return false
    const prev = this.learnedThoughtLevelsByModel.get(cleanModel)
    const next: AgyThoughtLevelConfig = {
      configId: config.configId,
      options: [...config.options],
      ...(config.currentValue ? { currentValue: config.currentValue } : {})
    }
    const changed =
      !prev ||
      prev.configId !== next.configId ||
      prev.currentValue !== next.currentValue ||
      prev.options.length !== next.options.length ||
      prev.options.some((opt, idx) => opt !== next.options[idx])
    this.learnedThoughtLevelsByModel.set(cleanModel, next)
    return changed
  }

  private enrichModelsWithLearnedThoughtLevels(models: ModelOption[]): ModelOption[] {
    return models.map((model) => {
      const learned = this.learnedThoughtLevelsByModel.get(model.id)
      if (!learned || learned.options.length === 0) return model
      return {
        ...model,
        thoughtLevels: [...learned.options],
        defaultThoughtLevel: learned.currentValue ?? model.defaultThoughtLevel
      }
    })
  }

  private applyLearnedConfigUpdate(
    runtime: AgySessionRuntime,
    modelId: string | null,
    config: AgyThoughtLevelConfig | null
  ): void {
    if (!config) return
    runtime.thoughtLevelConfig = config
    if (config.currentValue) {
      runtime.confirmedThoughtLevel = config.currentValue
    }
    const targetModelId = modelId ?? runtime.confirmedModel
    const changed = this.learnThoughtLevelConfig(targetModelId, config)
    if (changed && runtime.availableModels.length > 0) {
      runtime.availableModels = this.enrichModelsWithLearnedThoughtLevels(runtime.availableModels)
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'session.meta',
        models: runtime.availableModels
      })
    }
  }

  private async applyModel(runtime: AgySessionRuntime, modelId: string): Promise<void> {
    try {
      const res = asRecord(
        await runtime.client.request('session/set_model', {
          sessionId: runtime.externalSessionId,
          modelId
        })
      )
      runtime.confirmedModel = modelId
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'session.meta',
        activeModel: modelId
      })
      const updatedConfig = extractAgyThoughtLevelConfig(res)
      if (updatedConfig) {
        this.applyLearnedConfigUpdate(runtime, modelId, updatedConfig)
      } else {
        const cachedForModel = this.learnedThoughtLevelsByModel.get(modelId)
        if (cachedForModel) {
          runtime.thoughtLevelConfig = {
            configId: cachedForModel.configId,
            options: [...cachedForModel.options],
            ...(cachedForModel.currentValue ? { currentValue: cachedForModel.currentValue } : {})
          }
          runtime.confirmedThoughtLevel = null
        } else {
          runtime.thoughtLevelConfig = null
          runtime.confirmedThoughtLevel = null
        }
      }
    } catch (err) {
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `agy 切换模型至 ${modelId} 未获底层确认（继续沿用 ${runtime.confirmedModel ?? '默认模型'}）：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    }
  }

  private async applyThoughtLevel(runtime: AgySessionRuntime, thoughtLevel: string): Promise<void> {
    const requested = thoughtLevel.trim()
    if (!requested) return
    const activeConfig =
      runtime.thoughtLevelConfig ??
      (runtime.confirmedModel ? this.learnedThoughtLevelsByModel.get(runtime.confirmedModel) ?? null : null)
    if (!activeConfig) {
      return
    }
    const matchedOption =
      activeConfig.options.length > 0
        ? activeConfig.options.find((opt) => opt.toLowerCase() === requested.toLowerCase()) ?? null
        : requested
    if (!matchedOption) {
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `当前 agy 模型${runtime.confirmedModel ? `（${runtime.confirmedModel}）` : ''}不支持思考档位「${requested}」（可选：${activeConfig.options.join(', ')}），将继续沿用当前档位。`
      })
      return
    }
    if (runtime.confirmedThoughtLevel === matchedOption) return
    try {
      const res = asRecord(
        await runtime.client.request('session/set_config_option', {
          sessionId: runtime.externalSessionId,
          configId: activeConfig.configId,
          value: matchedOption
        })
      )
      runtime.confirmedThoughtLevel = matchedOption
      const updatedConfig = extractAgyThoughtLevelConfig(res)
      if (updatedConfig) {
        this.applyLearnedConfigUpdate(runtime, runtime.confirmedModel, {
          ...updatedConfig,
          currentValue: updatedConfig.currentValue ?? matchedOption
        })
      }
    } catch (err) {
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `agy 切换思考档位至「${matchedOption}」未获底层确认（继续沿用 ${runtime.confirmedThoughtLevel ?? '默认档位'}）：${
          err instanceof Error ? err.message : String(err)
        }`
      })
    }
  }

  private retireRuntime(runtime: AgySessionRuntime): void {
    runtime.client.stopHeartbeat()
    runtime.approvals.clear()
    runtime.activeTurnForceApproval = false
    if (this.sessions.get(runtime.sessionId) === runtime) this.sessions.delete(runtime.sessionId)
    this.idleReaper.delete(runtime.sessionId)
    runtime.hasActiveTurn = false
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
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.retireRuntime(runtime)
    await runtime.client.kill()
    this.clients.delete(runtime.client)
  }

  /**
   * Closes all currently tracked sessions (idle or starting) without permanently marking the adapter disposed.
   * Used during hot backup restore so future turns never reuse pre-restore CLI processes or external session IDs.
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
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) {
      this.retireRuntime(rt)
    }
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
    for (const sid of new Set([
      ...this.sessions.keys(),
      ...this.startingClients.keys(),
      ...this.ensuringSessions.keys()
    ])) {
      this.closedGenerations.set(sid, (this.closedGenerations.get(sid) ?? 0) + 1)
    }
    this.startingClients.clear()
    for (const rt of this.sessions.values()) {
      this.retireRuntime(rt)
    }
    for (const client of this.clients) client.killSync()
    this.clients.clear()
  }

  private async applyMode(runtime: AgySessionRuntime, mode: UnifiedMode): Promise<void> {
    const acpMode = mapModeToAgyAcp(mode)

    // In sandboxed `auto` mode, if agy explicitly omits `auto` from advertised availableModes,
    // immediately fall back to a stricter writable mode instead of failing the session.
    if (
      mode === 'auto' &&
      runtime.availableModes.length > 0 &&
      !runtime.availableModes.includes('auto')
    ) {
      const applied = await this.tryApplyAutoFallback(
        runtime,
        '当前 agy 会话未开放 auto 模式'
      )
      if (applied) return
    }

    try {
      await runtime.client.request('session/set_mode', {
        sessionId: runtime.externalSessionId,
        modeId: acpMode
      })
      runtime.mode = mode
    } catch (err) {
      if (classifyAgyRpcError(err).retireSession) {
        runtime.terminalErrorEmitted = true
        this.retireRuntime(runtime)
        void runtime.client.kill().catch(() => {})
      }
      const errMsg = err instanceof Error ? err.message : String(err)
      // Only fall back for `auto` when agy reports Auto mode is unavailable (sandbox/rollout);
      // never silently weaken `read-only` (`plan`) or swallow unrelated transport errors.
      if (mode === 'auto' && isAgyAutoModeUnavailableError(errMsg)) {
        const applied = await this.tryApplyAutoFallback(runtime, errMsg)
        if (applied) return
      }
      // Only silently tolerate on initial startup; explicit downgrade/change MUST surface failure
      throw new Error(`agy 切换权限模式至 ${mode} 失败：${errMsg}`)
    }
  }

  private async tryApplyAutoFallback(
    runtime: AgySessionRuntime,
    reason: string
  ): Promise<boolean> {
    const fallbackCandidates = buildAgyAutoFallbackModes(runtime.availableModes)
    for (const fallbackModeId of fallbackCandidates) {
      try {
        await runtime.client.request('session/set_mode', {
          sessionId: runtime.externalSessionId,
          modeId: fallbackModeId
        })
        runtime.mode = 'auto'
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'warning',
          message: `agy 当前环境不可用 auto 模式（${reason}），已自动回退为 ${fallbackModeId} 模式继续执行。`
        })
        return true
      } catch {
        // Try next stricter fallback mode
      }
    }
    return false
  }

  private handleSessionUpdate(runtime: AgySessionRuntime, rawParams: unknown): void {
    const params = asRecord(rawParams)
    const update = asRecord(params.update ?? params)
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    const isTurnActive = runtime.hasActiveTurn !== false

    switch (kind) {
      case 'agent_message_chunk': {
        if (!isTurnActive) break
        const content = asRecord(update.content)
        if (typeof content.text === 'string' && content.text.length > 0) {
          runtime.activeTurnOutputEmitted = true
          runtime.activeTurnLastStreamActivityAt = this.now()
          if (runtime.activeTurnLastToolKind) {
            const current = runtime.activeTurnTextAfterLastTool ?? ''
            if (current.length < 600) {
              runtime.activeTurnTextAfterLastTool = (current + content.text).slice(0, 600)
            }
          }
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
          runtime.activeTurnOutputEmitted = true
          runtime.activeTurnLastStreamActivityAt = this.now()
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
              engine: 'agy',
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
        const commands = rawList
          .map((item) => {
            const rec = asRecord(item)
            const name = typeof rec.name === 'string' ? rec.name.trim() : ''
            const description =
              typeof rec.description === 'string' && rec.description.trim()
                ? rec.description.trim()
                : undefined
            return name ? { name, description } : null
          })
          .filter((c): c is { name: string; description: string | undefined } => c !== null)
        if (commands.length > 0) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            commands
          })
        }
        break
      }
      case 'session_info_update':
      case 'account_update':
      case 'rate_limit_update': {
        const title = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : undefined
        const rateLimit = extractAgyRateLimitInfo(update)
        if (title || rateLimit) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            title,
            rateLimit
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
        const updatedConfig = extractAgyThoughtLevelConfig(update)
        if (updatedConfig) {
          this.applyLearnedConfigUpdate(
            runtime,
            updatedModelId ?? runtime.confirmedModel,
            updatedConfig
          )
        }
        break
      }
      case 'plan': {
        if (!isTurnActive) break
        runtime.activeTurnOutputEmitted = true
        runtime.activeTurnLastStreamActivityAt = this.now()
        const extracted = extractAgyStepsUpdate(update)
        if (extracted) {
          this.emitStepsIfChanged(runtime, extracted.steps, extracted.explanation)
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (!isTurnActive) break
        runtime.activeTurnOutputEmitted = true
        runtime.activeTurnLastStreamActivityAt = this.now()
        if (isAgyStepsToolUpdate(update)) {
          const extracted = extractAgyStepsUpdate(update)
          if (extracted) {
            this.emitStepsIfChanged(runtime, extracted.steps, extracted.explanation)
          }
          break
        }
        if (isAgyFocusToolUpdate(update)) {
          const focus = extractAgyFocusUpdate(update)
          if (focus && runtime.lastFocusText !== focus) {
            runtime.lastFocusText = focus
            runtime.callbacks.onEvent(runtime.sessionId, {
              type: 'focus.updated',
              focus
            })
          }
          break
        }
        const rawToolCallId =
          typeof update.toolCallId === 'string' && update.toolCallId.trim()
            ? update.toolCallId.trim()
            : typeof update.id === 'string' && update.id.trim()
              ? update.id.trim()
              : null
        if (
          isAgyQuestionToolUpdate(update) ||
          (rawToolCallId !== null && runtime.seenQuestionToolCallIds?.has(rawToolCallId))
        ) {
          const seenIds = (runtime.seenQuestionToolCallIds ??= new Set<string>())
          const activeTurnIds = (runtime.activeTurnQuestionToolCallIds ??= new Set<string>())
          const statusLower =
            typeof update.status === 'string' ? update.status.trim().toLowerCase() : ''
          const isTerminalStatus =
            statusLower === 'completed' ||
            statusLower === 'done' ||
            statusLower === 'failed' ||
            statusLower === 'error' ||
            statusLower === 'cancelled' ||
            statusLower === 'canceled'
          const hasRawOutput = update.rawOutput !== undefined && update.rawOutput !== null

          // Ignore late settlement updates for a previous turn's ask_question tool call:
          // agy acp resolves the pending ask_question at the start of the next turn with
          // status='completed' (and/or rawOutput) while still carrying the original rawInput.
          const isStalePriorTurnId =
            rawToolCallId !== null && seenIds.has(rawToolCallId) && !activeTurnIds.has(rawToolCallId)
          const isUntrackedTerminalUpdate =
            (isTerminalStatus || hasRawOutput) &&
            (rawToolCallId === null || !activeTurnIds.has(rawToolCallId))

          if (isStalePriorTurnId || isUntrackedTerminalUpdate) {
            if (rawToolCallId) addBoundedSetEntry(seenIds, rawToolCallId)
            break
          }

          if (rawToolCallId) {
            activeTurnIds.add(rawToolCallId)
            addBoundedSetEntry(seenIds, rawToolCallId)
          }
          const questions = extractAgyQuestionsUpdate(update)
          if (questions) {
            this.emitQuestionsIfChanged(runtime, questions)
          }
          break
        }
        const callId =
          typeof update.toolCallId === 'string'
            ? update.toolCallId
            : typeof update.id === 'string'
              ? update.id
              : crypto.randomUUID()
        const name =
          typeof update.title === 'string'
            ? update.title
            : typeof update.name === 'string'
              ? update.name
              : 'tool'
        const statusRaw = typeof update.status === 'string' ? update.status : 'in_progress'
        const status: 'running' | 'done' | 'error' =
          statusRaw === 'completed' || statusRaw === 'done'
            ? 'done'
            : statusRaw === 'failed' || statusRaw === 'error'
              ? 'error'
              : 'running'
        const args =
          update.rawInput == null
            ? ''
            : typeof update.rawInput === 'string'
              ? update.rawInput
              : JSON.stringify(update.rawInput) ?? ''
        const rawOutputText =
          update.rawOutput == null
            ? undefined
            : typeof update.rawOutput === 'string'
              ? update.rawOutput
              : JSON.stringify(update.rawOutput)
        const contentOutputText =
          rawOutputText === undefined ? extractAgyToolCallContentText(update.content) : undefined
        const output = rawOutputText ?? contentOutputText
        const mutationCache = (runtime.toolMutations ??= new Map<string, ToolMutationScope>())
        const prevMutation = mutationCache.get(callId)
        const nextMutation = classifyAgyToolCall(update, { hasExisting: prevMutation !== undefined })
        const mutation = mergeToolMutationScopes(prevMutation, nextMutation)
        setBoundedMapEntry(mutationCache, callId, mutation)
        const autoReviewCache = (runtime.toolAutoReviews ??= new Map<string, ToolAutoReviewInfo>())
        const extractedAutoReview = extractAgyAutoReview(update)
        const autoReview = extractedAutoReview ?? autoReviewCache.get(callId)
        if (extractedAutoReview) {
          setBoundedMapEntry(autoReviewCache, callId, extractedAutoReview)
        }
        const asyncToolKind = classifyAgyAsyncWaitTool(update, name)
        if (callId !== runtime.activeTurnLastToolCallId) {
          runtime.activeTurnLastToolCallId = callId
          runtime.activeTurnLastToolKind = asyncToolKind
          runtime.activeTurnLastToolName = name
          runtime.activeTurnTextAfterLastTool = ''
        } else if (asyncToolKind !== 'other' || runtime.activeTurnLastToolKind === null) {
          runtime.activeTurnLastToolKind = asyncToolKind
          runtime.activeTurnLastToolName = name
        }
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'tool.call',
          callId,
          name,
          argsPreview: clampBoundedText(args, TOOL_ARGS_CORE_MAX_CHARS),
          outputPreview: output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS),
          status,
          mutation,
          ...(autoReview ? { autoReview } : {})
        })
        break
      }
      default:
        break
    }
  }

  private emitStepsIfChanged(
    runtime: AgySessionRuntime,
    steps: AgentStepItem[],
    explanation?: string
  ): void {
    const signature = JSON.stringify({ steps, explanation: explanation ?? null })
    if (runtime.lastStepsSignature === signature) return
    runtime.lastStepsSignature = signature
    runtime.callbacks.onEvent(runtime.sessionId, {
      type: 'steps.updated',
      steps,
      explanation
    })
  }

  private emitQuestionsIfChanged(
    runtime: AgySessionRuntime,
    questions: AgentQuestionItem[]
  ): void {
    const signature = JSON.stringify(questions)
    if (runtime.lastQuestionsSignature === signature) return
    runtime.lastQuestionsSignature = signature
    runtime.callbacks.onEvent(runtime.sessionId, {
      type: 'questions.updated',
      questions
    })
  }

  private handlePermissionRequest(
    runtime: AgySessionRuntime,
    rpcId: string | number,
    rawParams: unknown
  ): void {
    const params = asRecord(rawParams)
    const options = Array.isArray(params.options) ? params.options.map(asRecord) : []
    const once = (o: Record<string, unknown>, kind: RegExp): boolean => {
      const semantics = [o.kind, o.optionId, o.name].join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
      return !/always|session|persist|remember|forever|(?:^|[^a-z])all(?:$|[^a-z])/.test(semantics) &&
        [o.kind, o.optionId].some(value => kind.test(String(value)))
    }
    const allowOpt = options.find(o => once(o, /^(allow|approve)[_-]once$/i))
    const denyOpt = options.find(o => once(o, /^(deny|reject)[_-]once$/i))

    const toolCall = asRecord(params.toolCall)
    const hostMcpCall = runtime.hostMcpAttached ? extractPatchbayHostMcpCall(toolCall) : null
    const toolTitle = hostMcpCall
      ? formatPatchbayHostMcpSummary(hostMcpCall.toolName, hostMcpCall.arguments)
      : String(toolCall.title ?? toolCall.kind ?? '权限请求')
    const kindRaw = String(toolCall.kind ?? '').toLowerCase()
    const kind: 'file' | 'command' | 'other' = hostMcpCall
      ? 'other'
      : kindRaw.includes('edit') || kindRaw.includes('write') || kindRaw.includes('delete')
        ? 'file'
        : kindRaw.includes('exec') || kindRaw.includes('shell') || kindRaw.includes('command')
          ? 'command'
          : 'other'

    const forceApprovalActive = this.isApprovalForced(runtime)

    // Patchbay's own internal host MCP tools:
    // - Read-only queries (list_sessions / get_session / list_projects) auto-approve in all modes.
    // - Session management tools (create_session / update_session) auto-approve in auto & turbo modes
    //   only when forceApproval is NOT active, and prompt cleanly otherwise.
    if (hostMcpCall) {
      const hostAllowOpt =
        allowOpt ??
        options.find((o) =>
          [o.kind, o.optionId].some((v) => /^(allow|approve)(?:[_-]|$)/i.test(String(v ?? '')))
        )
      const hostAllowOptionId =
        typeof hostAllowOpt?.optionId === 'string' ? hostAllowOpt.optionId : null
      const shouldAutoAllow =
        PATCHBAY_HOST_MCP_READ_ONLY_TOOLS.has(hostMcpCall.toolName) ||
        (!forceApprovalActive &&
          PATCHBAY_HOST_MCP_MUTATING_TOOLS.has(hostMcpCall.toolName) &&
          (runtime.mode === 'auto' || runtime.mode === 'turbo'))
      if (shouldAutoAllow && hostAllowOptionId) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: hostAllowOptionId }
        })
        return
      }
    }

    // Hard read-only mode lock: auto-deny any write/command permission request immediately
    if (runtime.mode === 'read-only') {
      const denyOptionId = typeof denyOpt?.optionId === 'string' ? denyOpt.optionId : null
      if (denyOptionId) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: denyOptionId }
        })
      } else {
        runtime.client.respond(rpcId, { outcome: { outcome: 'cancelled' } })
      }
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'warning',
        message: `只读模式锁已自动拦截权限请求：${toolTitle}`
      })
      return
    }

    // Turbo (full-access) mode: auto-approve only when current turn is NOT forceApproval/remote locked
    if (runtime.mode === 'turbo' && !forceApprovalActive) {
      const turboAllowOpt =
        allowOpt ??
        options.find((o) =>
          [o.kind, o.optionId].some((v) => /^(allow|approve)(?:[_-]|$)/i.test(String(v ?? '')))
        )
      const allowOptionId =
        typeof turboAllowOpt?.optionId === 'string' ? turboAllowOpt.optionId : null
      if (allowOptionId) {
        runtime.client.respond(rpcId, {
          outcome: { outcome: 'selected', optionId: allowOptionId }
        })
        return
      }
    }

    const autoReview = extractAgyAutoReview(params) ?? extractAgyAutoReview(toolCall)
    const escalationReason = extractAgyEscalationReason(params, toolCall, autoReview)
    const diffPreviews = extractAgyApprovalDiffPreviews(params)
    const evalTargets = hostMcpCall
      ? { paths: [] as string[], truncated: false }
      : extractAgyApprovalTargets(toolCall, diffPreviews)
    const targetMissing =
      !hostMcpCall &&
      ((kind === 'command' && !evalTargets.command) ||
        (kind === 'file' && evalTargets.paths.length === 0))

    const requestId = crypto.randomUUID()
    runtime.approvals.set(requestId, {
      rpcId,
      allowOptionId: typeof allowOpt?.optionId === 'string' ? allowOpt.optionId : null,
      denyOptionId: typeof denyOpt?.optionId === 'string' ? denyOpt.optionId : null
    })

    // Invariant #4: Never pass raw protocol payload across adapter boundary
    runtime.callbacks.onEvent(runtime.sessionId, {
      type: 'approval.request',
      requestId,
      kind,
      summary: allowOpt ? toolTitle : `${toolTitle}（未提供一次性允许选项，放行将取消请求）`,
      ...(escalationReason ? { escalationReason } : {}),
      ...(diffPreviews ? { diffPreviews } : {}),
      rawPayload: {
        kind,
        summary: toolTitle,
        ...(evalTargets.command ? { command: evalTargets.command } : {}),
        ...(evalTargets.paths.length > 0 ? { paths: evalTargets.paths } : {}),
        ...(evalTargets.truncated ? { truncated: true } : {}),
        ...(targetMissing ? { targetMissing: true } : {}),
        ...(escalationReason ? { reason: escalationReason } : {}),
        ...(diffPreviews ? { diffCount: diffPreviews.length } : {})
      }
    })
  }
}
