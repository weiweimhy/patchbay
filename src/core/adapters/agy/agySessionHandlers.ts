import crypto from 'node:crypto'
import { addBoundedSetEntry, asRecord, setBoundedMapEntry } from '@shared/runtimeGuards'
import {
  clampBoundedText,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import type {
  AgentQuestionItem,
  AgentStepItem,
  ModelOption,
  ToolAutoReviewInfo,
  ToolMutationScope,
  UnifiedMode
} from '@shared/events'
import { classifyAgyToolCall, mergeToolMutationScopes } from '../../diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_MUTATING_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS
} from '../../mcp/PatchbayHostMcpServer'
import type { JsonRpcStdioClient } from '../JsonRpcStdioClient'
import type { AgentAdapterCallbacks } from '../types'
import {
  classifyAgyAsyncWaitTool,
  extractAgyApprovalDiffPreviews,
  extractAgyApprovalTargets,
  extractAgyAutoReview,
  extractAgyCurrentModelId,
  extractAgyEscalationReason,
  extractAgyFocusUpdate,
  extractAgyQuestionsUpdate,
  extractAgyRateLimitInfo,
  extractAgyStepsUpdate,
  extractAgyThoughtLevelConfig,
  extractAgyToolCallContentText,
  extractPatchbayHostMcpCall,
  formatPatchbayHostMcpSummary,
  isAgyFocusToolUpdate,
  isAgyQuestionToolUpdate,
  isAgyStepsToolUpdate,
  type AgyAsyncWaitToolKind,
  type AgyThoughtLevelConfig
} from './agyPayloadParsers'

export interface PendingAgyApproval {
  rpcId: string | number
  allowOptionId: string | null
  denyOptionId: string | null
  filePaths?: string[]
}

export interface AgySessionRuntime {
  terminalErrorEmitted: boolean
  hasActiveTurn: boolean
  activeTurnSeq?: number
  abortTimer?: ReturnType<typeof setTimeout>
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
  activeTurnHasTextOutput?: boolean
  activeTurnHasThinkingOutput?: boolean
  activeTurnHasQuestionsOutput?: boolean
  activeTurnToolCallIds?: Set<string>
  activeTurnReadOnlyBlockedTools?: string[]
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

export interface AgySessionUpdateDeps {
  now: () => number
  applyLearnedConfigUpdate: (
    runtime: AgySessionRuntime,
    modelId: string | null,
    config: AgyThoughtLevelConfig
  ) => void
}

function emitStepsIfChanged(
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

function emitQuestionsIfChanged(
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

export function handleAgySessionUpdate(
  runtime: AgySessionRuntime,
  rawParams: unknown,
  deps: AgySessionUpdateDeps
): void {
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
        if (content.text.trim().length > 0) {
          runtime.activeTurnHasTextOutput = true
        }
        runtime.activeTurnLastStreamActivityAt = deps.now()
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
        if (content.text.trim().length > 0) {
          runtime.activeTurnHasThinkingOutput = true
        }
        runtime.activeTurnLastStreamActivityAt = deps.now()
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
      const title =
        typeof update.title === 'string' && update.title.trim() ? update.title.trim() : undefined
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
        deps.applyLearnedConfigUpdate(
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
      runtime.activeTurnLastStreamActivityAt = deps.now()
      const extracted = extractAgyStepsUpdate(update)
      if (extracted) {
        emitStepsIfChanged(runtime, extracted.steps, extracted.explanation)
      }
      break
    }
    case 'tool_call':
    case 'tool_call_update': {
      if (!isTurnActive) break
      runtime.activeTurnOutputEmitted = true
      runtime.activeTurnLastStreamActivityAt = deps.now()
      if (isAgyStepsToolUpdate(update)) {
        const extracted = extractAgyStepsUpdate(update)
        if (extracted) {
          emitStepsIfChanged(runtime, extracted.steps, extracted.explanation)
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
          runtime.activeTurnHasQuestionsOutput = true
          emitQuestionsIfChanged(runtime, questions)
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
            : (JSON.stringify(update.rawInput) ?? '')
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
      const activeToolIds = (runtime.activeTurnToolCallIds ??= new Set<string>())
      addBoundedSetEntry(activeToolIds, callId)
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
        outputPreview:
          output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS),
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

export function handleAgyPermissionRequest(
  runtime: AgySessionRuntime,
  rpcId: string | number,
  rawParams: unknown,
  forceApprovalActive: boolean,
  isTurnAborted = false
): void {
  if (isTurnAborted) {
    runtime.client.respond(rpcId, { outcome: { outcome: 'cancelled' } })
    return
  }
  const params = asRecord(rawParams)
  const options = Array.isArray(params.options) ? params.options.map(asRecord) : []
  const once = (o: Record<string, unknown>, kind: RegExp): boolean => {
    const semantics = [o.kind, o.optionId, o.name]
      .join(' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
    return (
      !/always|session|persist|remember|forever|(?:^|[^a-z])all(?:$|[^a-z])/.test(semantics) &&
      [o.kind, o.optionId].some((value) => kind.test(String(value)))
    )
  }
  const allowOpt = options.find((o) => once(o, /^(allow|approve)[_-]once$/i))
  const denyOpt = options.find((o) => once(o, /^(deny|reject)[_-]once$/i))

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

  // Hard read-only mode lock: auto-deny any write/command permission request immediately.
  // Prefer a reject/deny option over `cancelled` because ACP treats `cancelled` as aborting the entire turn.
  if (runtime.mode === 'read-only') {
    const fallbackDenyOpt =
      denyOpt ??
      options.find((o) => once(o, /^(deny|reject)(?:[_-]|$)/i)) ??
      options.find((o) =>
        [o.kind, o.optionId].some((v) => /^(deny|reject)(?:[_-]|$)/i.test(String(v ?? '')))
      )
    const denyOptionId =
      typeof fallbackDenyOpt?.optionId === 'string' ? fallbackDenyOpt.optionId : null
    if (denyOptionId) {
      runtime.client.respond(rpcId, {
        outcome: { outcome: 'selected', optionId: denyOptionId }
      })
    } else {
      runtime.client.respond(rpcId, { outcome: { outcome: 'cancelled' } })
    }
    if (runtime.hasActiveTurn) {
      const blocked = (runtime.activeTurnReadOnlyBlockedTools ??= [])
      if (blocked.length < 5 && !blocked.includes(toolTitle)) {
        blocked.push(toolTitle)
      }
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
      if (kind === 'file' && !hostMcpCall) {
        const turboPreviews = extractAgyApprovalDiffPreviews(params)
        const turboTargets = extractAgyApprovalTargets(toolCall, turboPreviews)
        if (turboTargets.paths.length > 0) {
          runtime.callbacks.onTurnDiffPaths?.(runtime.sessionId, turboTargets.paths)
        }
      }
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
    denyOptionId: typeof denyOpt?.optionId === 'string' ? denyOpt.optionId : null,
    ...(kind === 'file' && evalTargets.paths.length > 0 ? { filePaths: evalTargets.paths } : {})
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
