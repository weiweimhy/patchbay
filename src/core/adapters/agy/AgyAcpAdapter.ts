import crypto from 'node:crypto'
import type { ModelOption, UnifiedMode, UnifiedUsage } from '@shared/events'
import { JsonRpcStdioClient } from '../JsonRpcStdioClient'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  AgentStartSessionParams,
  IAgentAdapter
} from '../types'

interface PendingAgyApproval {
  rpcId: string | number
  allowOptionId: string | null
  denyOptionId: string | null
}

interface AgySessionRuntime {
  sessionId: string
  cwd: string
  client: JsonRpcStdioClient
  externalSessionId: string
  mode: UnifiedMode
  latestContextUsed?: number
  latestContextWindow?: number
  callbacks: AgentAdapterCallbacks
  approvals: Map<string, PendingAgyApproval>
}

export function mapModeToAgyAcp(mode: UnifiedMode): string {
  switch (mode) {
    case 'read-only':
      return 'plan'
    case 'auto':
      return 'auto'
    case 'approve-edits':
    default:
      return 'default'
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

export class AgyAcpAdapter implements IAgentAdapter {
  public readonly engine = 'agy' as const
  private readonly sessions = new Map<string, AgySessionRuntime>()

  async ensureSession(
    params: AgentStartSessionParams,
    callbacks: AgentAdapterCallbacks
  ): Promise<string> {
    const existing = this.sessions.get(params.sessionId)
    if (existing && existing.client.isRunning()) {
      existing.callbacks = callbacks
      return existing.externalSessionId
    }

    const runtimeHolder: { current: AgySessionRuntime | null } = { current: null }

    const client = new JsonRpcStdioClient(
      'agy',
      ['acp', '--sandbox', '--process-per-session'],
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
        onExit: (code) => {
          const rt = runtimeHolder.current
          if (!rt) return
          this.sessions.delete(rt.sessionId)
          if (code && code !== 0) {
            rt.callbacks.onEvent(rt.sessionId, {
              type: 'error',
              message: `agy acp 进程异常退出 (code=${code})`,
              fatal: true
            })
          }
        }
      }
    )

    client.start()

    try {
      await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false
        },
        clientInfo: { name: 'patchbay', version: '0.1.0' }
      })

      let sessionResult: Record<string, unknown> | null = null
      if (params.externalSessionId) {
        try {
          const loaded = await client.request('session/load', {
            sessionId: params.externalSessionId,
            cwd: params.cwd,
            mcpServers: []
          })
          sessionResult = { sessionId: params.externalSessionId, ...asRecord(loaded) }
        } catch {
          sessionResult = null
        }
      }

      if (!sessionResult) {
        const created = await client.request('session/new', {
          cwd: params.cwd,
          mcpServers: []
        })
        sessionResult = asRecord(created)
      }

      const externalSessionId =
        typeof sessionResult.sessionId === 'string' && sessionResult.sessionId
          ? sessionResult.sessionId
          : crypto.randomUUID()

      const runtime: AgySessionRuntime = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        client,
        externalSessionId,
        mode: params.mode,
        callbacks,
        approvals: new Map()
      }
      runtimeHolder.current = runtime
      this.sessions.set(params.sessionId, runtime)
      callbacks.onExternalSessionId?.(params.sessionId, externalSessionId)

      const models = this.extractAvailableModels(sessionResult)
      if (models.length > 0) {
        callbacks.onEvent(params.sessionId, { type: 'session.meta', models })
      }

      // Sync mode lock immediately
      await this.applyMode(runtime, params.mode)

      if (params.model) {
        try {
          await client.request('session/set_model', {
            sessionId: externalSessionId,
            modelId: params.model
          })
        } catch {
          // ignore if CLI uses config option instead
        }
      }

      return externalSessionId
    } catch (err) {
      await client.kill()
      throw err
    }
  }

  async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void> {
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
    if (!runtime) throw new Error('agy session runtime missing after initialization')
    runtime.callbacks = callbacks

    if (runtime.mode !== params.mode) {
      await this.applyMode(runtime, params.mode)
    }

    const turnId = crypto.randomUUID()
    callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })

    const promptBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: params.text }]
    if (params.attachments && params.attachments.length > 0) {
      const attachmentList = params.attachments
        .map((a) => `[Attached file: ${a.fileName} at ${a.absPath}]`)
        .join('\n')
      promptBlocks.push({ type: 'text', text: attachmentList })
    }

    try {
      const res = asRecord(
        await runtime.client.request(
          'session/prompt',
          {
            sessionId: runtime.externalSessionId,
            prompt: promptBlocks
          },
          300_000
        )
      )

      const rawUsage = asRecord(res.usage)
      const hasUsage =
        Object.keys(rawUsage).length > 0 || runtime.latestContextUsed !== undefined
      const usage: UnifiedUsage | undefined = hasUsage
        ? {
            engine: 'agy',
            inputTokens: toNum(rawUsage.inputTokens),
            outputTokens: toNum(rawUsage.outputTokens),
            cachedReadTokens: toNum(rawUsage.cachedReadTokens),
            cachedWriteTokens: toNum(rawUsage.cachedWriteTokens),
            reasoningTokens: toNum(rawUsage.thoughtTokens),
            totalTokens:
              toNum(rawUsage.totalTokens) ||
              toNum(rawUsage.inputTokens) + toNum(rawUsage.outputTokens),
            contextUsed: runtime.latestContextUsed ?? (toNum(rawUsage.totalTokens) || undefined),
            contextWindow: runtime.latestContextWindow
          }
        : undefined

      if (usage) {
        callbacks.onEvent(params.sessionId, { type: 'usage.updated', usage })
      }

      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId,
        usage,
        stopReason: typeof res.stopReason === 'string' ? res.stopReason : 'end_turn'
      })
    } catch (err) {
      callbacks.onEvent(params.sessionId, {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        fatal: false
      })
      throw err
    }
  }

  async setMode(sessionId: string, mode: UnifiedMode): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) return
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

  async abortTurn(sessionId: string): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime || !runtime.client.isRunning()) return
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
    try {
      await runtime.client.request(
        'session/prompt',
        {
          sessionId: runtime.externalSessionId,
          prompt: [{ type: 'text', text: `/compact ${checkpointMarkdown.slice(0, 600)}` }]
        },
        60_000
      )
      return { method: 'agy:/compact' }
    } catch {
      // Fallback: start clean continuation session and inject checkpoint summary BEFORE switching ID
      const cwd = runtime.cwd
      const mode = runtime.mode
      await this.closeSession(sessionId)
      const newExtId = await this.ensureSession({ sessionId, cwd, mode }, callbacks)
      const newRuntime = this.sessions.get(sessionId)
      if (!newRuntime) {
        throw new Error('Failed to initialize clean agy continuation session')
      }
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
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const runtime = this.sessions.get(sessionId)
    if (!runtime) return
    this.sessions.delete(sessionId)
    await runtime.client.kill()
  }

  async disposeAll(): Promise<void> {
    const all = [...this.sessions.keys()]
    await Promise.all(all.map((id) => this.closeSession(id)))
  }

  private async applyMode(runtime: AgySessionRuntime, mode: UnifiedMode): Promise<void> {
    const acpMode = mapModeToAgyAcp(mode)
    try {
      await runtime.client.request('session/set_mode', {
        sessionId: runtime.externalSessionId,
        modeId: acpMode
      })
      runtime.mode = mode
    } catch (err) {
      // Only silently tolerate on initial startup; explicit downgrade/change MUST surface failure
      throw new Error(
        `agy 切换权限模式至 ${mode} 失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  private handleSessionUpdate(runtime: AgySessionRuntime, rawParams: unknown): void {
    const params = asRecord(rawParams)
    const update = asRecord(params.update ?? params)
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''

    switch (kind) {
      case 'agent_message_chunk': {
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
        const used = toNum(update.used)
        const size = toNum(update.size)
        if (used > 0) runtime.latestContextUsed = used
        if (size > 0) runtime.latestContextWindow = size
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'usage.updated',
          usage: {
            engine: 'agy',
            inputTokens: 0,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: used,
            contextUsed: runtime.latestContextUsed,
            contextWindow: runtime.latestContextWindow
          }
        })
        break
      }
      case 'session_info_update': {
        if (typeof update.title === 'string' && update.title.trim()) {
          runtime.callbacks.onEvent(runtime.sessionId, {
            type: 'session.meta',
            title: update.title.trim()
          })
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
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
        const argsPreview =
          typeof update.rawInput === 'string'
            ? update.rawInput.slice(0, 240)
            : update.rawInput
              ? JSON.stringify(update.rawInput).slice(0, 240)
              : ''
        runtime.callbacks.onEvent(runtime.sessionId, {
          type: 'tool.call',
          callId,
          name,
          argsPreview,
          status
        })
        break
      }
      default:
        break
    }
  }

  private handlePermissionRequest(
    runtime: AgySessionRuntime,
    rpcId: string | number,
    rawParams: unknown
  ): void {
    const params = asRecord(rawParams)
    const options = Array.isArray(params.options) ? params.options.map(asRecord) : []
    const allowOpt = options.find((o) => {
      const k = String(o.kind ?? o.optionId ?? '').toLowerCase()
      return k.includes('allow') || k.includes('approve')
    })
    const denyOpt = options.find((o) => {
      const k = String(o.kind ?? o.optionId ?? '').toLowerCase()
      return k.includes('reject') || k.includes('deny')
    })

    const toolCall = asRecord(params.toolCall)
    const toolTitle = String(toolCall.title ?? toolCall.kind ?? '权限请求')
    const kindRaw = String(toolCall.kind ?? '').toLowerCase()
    const kind: 'file' | 'command' | 'other' =
      kindRaw.includes('edit') || kindRaw.includes('write') || kindRaw.includes('delete')
        ? 'file'
        : kindRaw.includes('exec') || kindRaw.includes('shell') || kindRaw.includes('command')
          ? 'command'
          : 'other'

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
      summary: toolTitle,
      rawPayload: { kind, summary: toolTitle }
    })
  }

  private extractAvailableModels(sessionResult: Record<string, unknown>): ModelOption[] {
    const modelsObj = asRecord(sessionResult.models)
    const list = Array.isArray(modelsObj.availableModels)
      ? modelsObj.availableModels
      : Array.isArray(sessionResult.availableModels)
        ? sessionResult.availableModels
        : []
    const result: ModelOption[] = []
    for (const item of list) {
      const rec = asRecord(item)
      const id = typeof rec.modelId === 'string' ? rec.modelId : String(rec.id ?? '')
      if (!id) continue
      result.push({
        id,
        label: typeof rec.name === 'string' ? rec.name : id,
        description: typeof rec.description === 'string' ? rec.description : undefined
      })
    }
    return result
  }
}
