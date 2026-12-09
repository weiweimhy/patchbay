import crypto from 'node:crypto'
import {
  clampBoundedText,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import type {
  AgentStepItem,
  AgentStepStatus,
  ModelOption,
  ToolMutationScope,
  UnifiedMode,
  UnifiedUsage
} from '@shared/events'
import { classifyCodexItem, mergeToolMutationScopes } from '../../diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  type HostMcpEndpoint
} from '../../mcp/PatchbayHostMcpServer'
import type { StagedAttachment } from '@shared/types'
import { resolveAdapterModelAndEffort } from '@shared/modelSpec'
import { parseCodexModelListResult } from '../../services/ModelDiscoveryService'
import type { InitializeParams } from './generated/InitializeParams'
import type { ReasoningEffort } from './generated/ReasoningEffort'
import type { ReviewDecision } from './generated/ReviewDecision'
import type { AskForApproval } from './generated/v2/AskForApproval'
import type { CommandExecutionRequestApprovalResponse } from './generated/v2/CommandExecutionRequestApprovalResponse'
import type { FileChangeRequestApprovalResponse } from './generated/v2/FileChangeRequestApprovalResponse'
import type { SandboxMode } from './generated/v2/SandboxMode'
import type { SandboxPolicy } from './generated/v2/SandboxPolicy'
import type { ThreadCompactStartParams } from './generated/v2/ThreadCompactStartParams'
import type { ThreadStartParams } from './generated/v2/ThreadStartParams'
import type { ThreadTokenUsageUpdatedNotification } from './generated/v2/ThreadTokenUsageUpdatedNotification'
import type { TurnPlanUpdatedNotification } from './generated/v2/TurnPlanUpdatedNotification'
import type { TurnStartParams } from './generated/v2/TurnStartParams'
import type { TurnSteerParams } from './generated/v2/TurnSteerParams'
import type { TurnSteerResponse } from './generated/v2/TurnSteerResponse'
import type { UserInput } from './generated/v2/UserInput'
import { JsonRpcStdioClient, type StdioAdapterOptions } from '../JsonRpcStdioClient'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  AgentStartSessionParams,
  AgentSteerParams,
  AgentSteerResult,
  IAgentAdapter
} from '../types'

interface PendingCodexApproval {
  rpcId: string | number
  method: string
}

export interface CodexAppServerAdapterOptions extends StdioAdapterOptions {
  resolveHostMcp?: (sessionId: string) => Promise<HostMcpEndpoint | null>
}

interface CodexSessionRuntime {
  terminalErrorEmitted: boolean
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  threadId: string
  mode: UnifiedMode
  activeTurnId: string | null
  startingTurnPromise?: Promise<void>
  turnUsageByTurnId: Map<string, UnifiedUsage>
  toolMutations?: Map<string, ToolMutationScope>
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingCodexApproval>
  pendingTurnResolve?: () => void
  pendingTurnReject?: (err: Error) => void
}

export interface CodexModePolicy {
  sandbox: SandboxMode
  approvalPolicy: AskForApproval
  sandboxPolicy: SandboxPolicy
}

export function mapModeToCodexPolicy(mode: UnifiedMode, cwd: string): CodexModePolicy {
  switch (mode) {
    case 'read-only':
      return {
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'readOnly', networkAccess: false }
      }
    case 'turbo':
      return {
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'dangerFullAccess' }
      }
    case 'auto':
      return {
        sandbox: 'workspace-write',
        approvalPolicy: 'never',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false
        }
      }
    case 'approve-edits':
    default:
      return {
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false
        }
      }
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function mapCodexPlanStepStatus(status: unknown): AgentStepStatus {
  switch (status) {
    case 'completed':
      return 'done'
    case 'inProgress':
    case 'in_progress':
      return 'in_progress'
    case 'failed':
      return 'failed'
    case 'skipped':
      return 'skipped'
    case 'pending':
    default:
      return 'pending'
  }
}

export function extractCodexPlanSteps(
  raw: unknown
): { steps: AgentStepItem[]; explanation?: string } | null {
  const notif = asRecord(raw) as Partial<TurnPlanUpdatedNotification>
  if (!Array.isArray(notif.plan)) return null
  const steps: AgentStepItem[] = []
  for (const entry of notif.plan) {
    if (steps.length >= 50) break
    const rec = asRecord(entry)
    const title = typeof rec.step === 'string' ? rec.step.trim() : ''
    if (!title) continue
    steps.push({
      title: clampBoundedText(title, 240),
      status: mapCodexPlanStepStatus(rec.status)
    })
  }
  if (steps.length === 0) return null
  const explanation =
    typeof notif.explanation === 'string' && notif.explanation.trim()
      ? clampBoundedText(notif.explanation.trim(), 240)
      : undefined
  return { steps, explanation }
}

export function buildCodexUserInputs(
  text: string,
  attachments?: readonly StagedAttachment[]
): UserInput[] {
  const inputs: UserInput[] = []
  if (text.length > 0 || !attachments || attachments.length === 0) {
    inputs.push({ type: 'text', text, text_elements: [] })
  }
  if (attachments && attachments.length > 0) {
    for (const att of attachments) {
      if (att.mimeType.startsWith('image/')) {
        inputs.push({ type: 'localImage', path: att.absPath })
      } else {
        inputs.push({
          type: 'text',
          text: `[Attached file: ${att.fileName} at ${att.absPath}]`,
          text_elements: []
        })
      }
    }
  }
  return inputs
}

export function classifyCodexSteerError(
  err: unknown
): 'no-active-turn' | 'not-steerable' | 'error' {
  const message = err instanceof Error ? err.message : String(err ?? '')
  if (/activeTurnNotSteerable|not[\s_-]?steerable|review|compact/i.test(message)) {
    return 'not-steerable'
  }
  if (
    /no active turn|expectedTurnId|expected_turn_id|turn.*not found|turn.*mismatch|does not match|already completed|not running|no turn in progress/i.test(
      message
    )
  ) {
    return 'no-active-turn'
  }
  return 'error'
}

export class CodexAppServerAdapter implements IAgentAdapter {
  private readonly abortRequested = new Set<string>()
  public readonly engine = 'codex' as const
  public readonly supportsSteer = true
  private readonly sessions = new Map<string, CodexSessionRuntime>()

  // Includes clients that are still handshaking or waiting for their tree to exit.
  private readonly startingClients = new Map<string, JsonRpcStdioClient>()
  private readonly pendingModes = new Map<string, UnifiedMode>()
  private readonly modeUpdateSeq = new Map<string, number>()
  private nextModeSeq = 0
  private readonly clients = new Set<JsonRpcStdioClient>()

  constructor(private readonly options: CodexAppServerAdapterOptions = {}) {}

  async ensureSession(
    params: AgentStartSessionParams & { requireResume?: boolean },
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    const existing = this.sessions.get(params.sessionId)
    if (existing && existing.client.isRunning()) {
      existing.callbacks = callbacks
      return existing.threadId
    }

    const hostMcp = this.options.resolveHostMcp
      ? await this.options.resolveHostMcp(params.sessionId).catch(() => null)
      : null
    const codexArgs = ['app-server']
    if (hostMcp) {
      codexArgs.push(
        '-c',
        `mcp_servers.${hostMcp.serverName}.url=${JSON.stringify(hostMcp.url)}`,
        '-c',
        `mcp_servers.${hostMcp.serverName}.bearer_token_env_var=${JSON.stringify(PATCHBAY_HOST_MCP_TOKEN_ENV_VAR)}`
      )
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

    const runtimeHolder: { current: CodexSessionRuntime | null } = { current: null }

    const client = new JsonRpcStdioClient('codex', codexArgs, params.cwd, {
      onNotification: (method, rawParams) => {
        const rt = runtimeHolder.current
        if (!rt) return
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

    client.start()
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
      client.notify('initialized', {})

      const policy = mapModeToCodexPolicy(params.mode, params.cwd)
      let threadId: string | null = null

      if (params.externalSessionId) {
        try {
          const resumed = asRecord(
            await client.request('thread/resume', {
              threadId: params.externalSessionId,
              cwd: params.cwd,
              sandbox: policy.sandbox,
              approvalPolicy: policy.approvalPolicy,
              ...(hostMcp ? { developerInstructions: hostMcp.systemInstruction } : {})
            })
          )
          const threadObj = asRecord(resumed.thread)
          threadId =
            typeof threadObj.id === 'string'
              ? threadObj.id
              : typeof resumed.threadId === 'string'
                ? resumed.threadId
                : params.externalSessionId
        } catch (err) {
          // Explicit recovery must not replace a failed resume with an empty conversation.
          if (params.requireResume) throw err
          threadId = null
        }
      }

      if (!threadId) {
        const { model: resolvedModel } = resolveAdapterModelAndEffort(params.model)
        const startParams: ThreadStartParams = {
          cwd: params.cwd,
          sandbox: policy.sandbox,
          approvalPolicy: policy.approvalPolicy,
          model: resolvedModel,
          ...(hostMcp ? { developerInstructions: hostMcp.systemInstruction } : {})
        }
        const started = asRecord(await client.request('thread/start', startParams))
        const threadObj = asRecord(started.thread)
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
        activeTurnId: null,
        turnUsageByTurnId: new Map(),
        callbacks,
        terminalErrorEmitted: false,
        approvals: new Map()
      }
      runtimeHolder.current = runtime
      this.sessions.set(params.sessionId, runtime)
      this.startingClients.delete(params.sessionId)
      const pendingMode = this.pendingModes.get(params.sessionId)
      if (pendingMode !== undefined) {
        this.pendingModes.delete(params.sessionId)
        runtime.mode = pendingMode
      }
      callbacks.onExternalSessionId?.(params.sessionId, threadId)
      void this.fetchAvailableModels(runtime)
      return threadId
    } catch (err) {
      await client.kill()
      this.clients.delete(client)
      throw err
    }
  }

  async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void> {
    this.abortRequested.delete(params.sessionId)
    const modeSeqBeforeEnsure = this.modeUpdateSeq.get(params.sessionId) ?? 0
    await this.ensureSession(
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mode: params.mode,
        model: params.model,
        externalSessionId: params.externalSessionId
      },
      callbacks
    )
    const runtime = this.sessions.get(params.sessionId)
    if (!runtime) throw new Error('codex session runtime missing after initialization')
    if (this.abortRequested.has(params.sessionId)) return
    runtime.callbacks = callbacks
    const effectiveMode =
      (this.modeUpdateSeq.get(params.sessionId) ?? 0) === modeSeqBeforeEnsure
        ? params.mode
        : runtime.mode
    runtime.mode = effectiveMode

    const policy = mapModeToCodexPolicy(effectiveMode, params.cwd)
    const inputs = buildCodexUserInputs(params.text, params.attachments)

    const turnPromise = new Promise<void>((resolve, reject) => {
      runtime.pendingTurnResolve = resolve
      runtime.pendingTurnReject = reject
    })

    runtime.client.watchTurn(this.options, () => runtime.approvals.size > 0, (message) => {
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
    const turnParams: TurnStartParams = {
      threadId: runtime.threadId,
      input: inputs,
      cwd: params.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      model: resolvedModel,
      effort: (resolvedEffort as ReasoningEffort | null | undefined) ?? null
    }

    try {
      // Register both rejection handlers before the start reply: the server can exit
      // (or complete a whole turn) before acknowledging turn/start.
      const start = runtime.client.request('turn/start', turnParams, 0).then((result) => {
        if (!runtime.pendingTurnResolve || runtime.activeTurnId) return
        const started = asRecord(result)
        const turnObj = asRecord(started.turn)
        const turnId = typeof turnObj.id === 'string' ? turnObj.id
          : typeof started.turnId === 'string' ? started.turnId : crypto.randomUUID()
        runtime.activeTurnId = turnId
        if (this.abortRequested.has(params.sessionId)) void this.abortTurn(params.sessionId)
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
      })
      runtime.startingTurnPromise = start.catch(() => {})
      await Promise.all([start, turnPromise])
    } catch (err) {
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
      runtime.startingTurnPromise = undefined
      runtime.activeTurnId = null
      runtime.client.stopHeartbeat()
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
      if (this.startingClients.has(sessionId)) {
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
      runtime.callbacks.onEvent(sessionId, {
        type: 'warning',
        message: isDowngrade
          ? `权限已降级为 ${mode}，当前回合将继续完成；新的沙箱与审批策略将在下一回合生效（如需立即中止请点击停止）。`
          : mode === 'turbo'
            ? '权限已切换为完全权限，当前回合将继续运行并自动放行审批；无沙箱策略将在下一回合生效。'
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

    if (pending.method === 'item/commandExecution/requestApproval') {
      const resp: CommandExecutionRequestApprovalResponse = {
        decision: effectiveDecision === 'allow' ? 'accept' : 'decline'
      }
      runtime.client.respond(pending.rpcId, resp)
      return
    }

    if (pending.method === 'item/fileChange/requestApproval') {
      const resp: FileChangeRequestApprovalResponse = {
        decision: effectiveDecision === 'allow' ? 'accept' : 'decline'
      }
      runtime.client.respond(pending.rpcId, resp)
      return
    }

    if (pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval') {
      const legacyDecision: ReviewDecision =
        effectiveDecision === 'allow'
          ? 'approved'
          : { denied: { rejection: '审批已拒绝或处于只读模式锁' } }
      runtime.client.respond(pending.rpcId, { decision: legacyDecision })
      return
    }

    runtime.client.respond(pending.rpcId, {
      decision: effectiveDecision === 'allow' ? 'accept' : 'decline'
    })
  }

  async abortTurn(sessionId: string): Promise<void> {
    this.abortRequested.add(sessionId)
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning() || !runtime.activeTurnId) return
    try {
      await runtime.client.request(
        'turn/interrupt',
        {
          threadId: runtime.threadId,
          turnId: runtime.activeTurnId
        },
        5_000
      )
    } catch {
      // ignore
    }
  }

  async compactSession(
    sessionId: string,
    _checkpointMarkdown: string,
    _callbacks: AgentAdapterCallbacks
  ): Promise<{ method: string; newExternalSessionId?: string }> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) {
      return { method: 'checkpoint-only' }
    }
    const params: ThreadCompactStartParams = { threadId: runtime.threadId }
    await runtime.client.request('thread/compact/start', params)
    return { method: 'codex:thread/compact/start' }
  }

  private retireRuntime(runtime: CodexSessionRuntime, message: string): void {
    runtime.client.stopHeartbeat()
    runtime.approvals.clear()
    if (this.sessions.get(runtime.sessionId) === runtime) this.sessions.delete(runtime.sessionId)
    runtime.pendingTurnReject?.(new Error(message))
    runtime.pendingTurnResolve = undefined
    runtime.pendingTurnReject = undefined
    runtime.activeTurnId = null
  }

  async closeSession(sessionId: string): Promise<void> {
    this.pendingModes.delete(sessionId)
    const starting = this.startingClients.get(sessionId)
    if (starting) {
      this.startingClients.delete(sessionId)
      await starting.kill()
    }
    this.abortRequested.delete(sessionId)
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.retireRuntime(runtime, '会话已关闭')
    await runtime.client.kill()
    this.clients.delete(runtime.client)
  }

  async disposeAll(): Promise<void> {
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
    for (const rt of this.sessions.values()) this.retireRuntime(rt, '会话已关闭')
    await Promise.all([...this.clients].map(async (client) => {
      await client.kill()
      this.clients.delete(client)
    }))
  }

  disposeAllSync(): void {
    this.pendingModes.clear()
    this.modeUpdateSeq.clear()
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

    switch (method) {
      case 'turn/started': {
        const turn = asRecord(params.turn)
        const turnId = typeof turn.id === 'string' ? turn.id : crypto.randomUUID()
        if (runtime.activeTurnId !== turnId) {
          runtime.activeTurnId = turnId
          runtime.toolMutations?.clear()
          if (this.abortRequested.has(runtime.sessionId)) void this.abortTurn(runtime.sessionId)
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
          mutationCache.set(callId, mutation)
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'tool.call',
            callId,
            name: itemType,
            argsPreview: clampBoundedText(
              typeof args === 'string' ? args : JSON.stringify(args),
              TOOL_ARGS_CORE_MAX_CHARS
            ),
            outputPreview: output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS),
            status,
            mutation
          })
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
        const notif = rawParams as ThreadTokenUsageUpdatedNotification
        const last = notif?.tokenUsage?.last
        const total = notif?.tokenUsage?.total
        const src = last ?? total
        if (src) {
          const usage: UnifiedUsage = {
            engine: 'codex',
            inputTokens: toNum(src.inputTokens),
            outputTokens: toNum(src.outputTokens),
            cachedReadTokens: toNum(src.cachedInputTokens),
            cachedWriteTokens: toNum((src as Record<string, unknown>).cacheWriteInputTokens),
            reasoningTokens: toNum(src.reasoningOutputTokens),
            totalTokens: toNum(src.totalTokens),
            contextUsed: toNum(last?.totalTokens ?? src.totalTokens) || undefined,
            contextWindow: notif.tokenUsage.modelContextWindow ?? undefined
          }
          const usageTurnId = notif.turnId || runtime.activeTurnId || ''
          if (usageTurnId) {
            runtime.turnUsageByTurnId.set(usageTurnId, usage)
          }
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'usage.updated', usage })
        }
        break
      }
      case 'account/rateLimits/updated': {
        const rl = asRecord(params.rateLimits)
        const primary = asRecord(rl.primary)
        const secondary = asRecord(rl.secondary)
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'session.meta',
          rateLimit: {
            limitId: typeof rl.limitId === 'string' ? rl.limitId : undefined,
            planType: typeof rl.planType === 'string' ? rl.planType : undefined,
            primary:
              typeof primary.usedPercent === 'number'
                ? {
                    usedPercent: primary.usedPercent,
                    windowDurationMins: toNum(primary.windowDurationMins),
                    resetsAt: toNum(primary.resetsAt)
                  }
                : undefined,
            secondary:
              typeof secondary.usedPercent === 'number'
                ? {
                    usedPercent: secondary.usedPercent,
                    windowDurationMins: toNum(secondary.windowDurationMins),
                    resetsAt: toNum(secondary.resetsAt)
                  }
                : undefined
          }
        })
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
        const errObj = asRecord(params.error)
        const message =
          typeof errObj.message === 'string'
            ? errObj.message
            : typeof params.message === 'string'
              ? params.message
              : 'Codex error'
        const willRetry = Boolean(params.willRetry)
        if (willRetry) {
          runtime.callbacks.onEvent(runtime.sessionId, { type: 'warning', message })
        } else {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'error',
            message,
            fatal: false
          })
        }
        break
      }
      case 'turn/completed': {
        const turn = asRecord(params.turn)
        const turnId =
          typeof turn.id === 'string' ? turn.id : runtime.activeTurnId ?? crypto.randomUUID()
        const stopReason = typeof turn.status === 'string' ? turn.status : 'completed'
        const completedUsage = runtime.turnUsageByTurnId.get(turnId)
        runtime.turnUsageByTurnId.delete(turnId)
        runtime.toolMutations?.clear()
        runtime.activeTurnId = null
        runtime.client.stopHeartbeat()
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'turn.completed',
          turnId,
          usage: completedUsage,
          stopReason
        })
        const resolve = runtime.pendingTurnResolve
        runtime.pendingTurnResolve = undefined
        runtime.pendingTurnReject = undefined
        resolve?.()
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

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'applyPatchApproval'
    ) {
      const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
      const summary = isFile
        ? String(params.reason ?? params.grantRoot ?? '允许 Codex 修改文件')
        : String(params.command ?? params.reason ?? '允许 Codex 执行命令')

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

      // Turbo (full-access) mode: auto-accept any server approval request without prompting
      if (runtime.mode === 'turbo') {
        const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval'
        const decision: ReviewDecision | 'accept' = isLegacy ? 'approved' : 'accept'
        runtime.client.respond(rpcId, { decision })
        return
      }

      const requestId = crypto.randomUUID()
      runtime.approvals.set(requestId, { rpcId, method })
      // Invariant #4: Never leak raw Codex protocol JSON across adapter boundary
      runtime.callbacks.onEvent(runtime.sessionId, {
        type: 'approval.request',
        requestId,
        kind: isFile ? 'file' : 'command',
        summary,
        rawPayload: { kind: isFile ? 'file' : 'command', summary }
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
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'session.meta',
          models
        })
      }
    } catch {
      // Best-effort discovery: older/custom servers or test mocks may not implement model/list
    }
  }
}
