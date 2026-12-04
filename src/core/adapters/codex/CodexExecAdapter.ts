import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import readline from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import type { UnifiedEvent, UnifiedMode, UnifiedUsage } from '@shared/events'
import { resolveTrustedExecutable } from '../../utils/resolveExecutable'
import {
  clampBoundedText,
  DEFAULT_STDIO_MAX_LINE_CHARS,
  MAX_TURN_WARNINGS,
  OutputRingBuffer,
  TOOL_ARGS_CORE_MAX_CHARS,
  TOOL_OUTPUT_CORE_MAX_CHARS
} from '../../utils/OutputRingBuffer'
import type { AgentAdapterCallbacks } from '../types'

export interface CodexExecChildProcess {
  readonly pid?: number
  readonly exitCode: number | null
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'error', listener: (err: Error) => void): this
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this
}

export type CodexExecSpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string }
) => CodexExecChildProcess

export interface CodexExecRunParams {
  runKey?: string
  sessionId: string
  cwd: string
  prompt: string
  mode: UnifiedMode
  model?: string | null
  thoughtLevel?: string | null
  signal?: AbortSignal
}

export interface CodexExecRunResult {
  text: string
  thinking: string
  usage?: UnifiedUsage
  warnings: string[]
  threadId: string | null
  turnId: string
  exitCode: number
}

export class CodexExecError extends Error {
  public readonly exitCode: number | null
  public readonly aborted: boolean
  public readonly stderrTail: string[]
  public readonly warnings: string[]
  public readonly partialText: string
  public readonly usage?: UnifiedUsage

  constructor(
    message: string,
    opts: {
      exitCode: number | null
      aborted?: boolean
      stderrTail?: string[]
      warnings?: string[]
      partialText?: string
      usage?: UnifiedUsage
    }
  ) {
    super(message)
    this.name = 'CodexExecError'
    this.exitCode = opts.exitCode
    this.aborted = Boolean(opts.aborted)
    this.stderrTail = opts.stderrTail ?? []
    this.warnings = opts.warnings ?? []
    this.partialText = opts.partialText ?? ''
    this.usage = opts.usage
  }
}

export function mapModeToCodexExecSandbox(mode: UnifiedMode): 'read-only' | 'workspace-write' {
  return mode === 'read-only' ? 'read-only' : 'workspace-write'
}

export function buildCodexExecArgs(params: {
  mode: UnifiedMode
  model?: string | null
  thoughtLevel?: string | null
}): string[] {
  const args: string[] = [
    'exec',
    '--json',
    '--sandbox',
    mapModeToCodexExecSandbox(params.mode),
    '--skip-git-repo-check'
  ]
  const model = params.model?.trim()
  if (model) {
    args.push('--model', model)
  }
  const thoughtLevel = params.thoughtLevel?.trim()
  if (thoughtLevel) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(thoughtLevel)}`)
  }
  // Invariant #5: always pass '-' and close stdin EOF immediately after writing prompt
  args.push('-')
  return args
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function pickNum(obj: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val
    }
  }
  return 0
}

function normalizeUsage(raw: unknown): UnifiedUsage | undefined {
  const obj = asRecord(raw)
  if (Object.keys(obj).length === 0) return undefined
  const inputTokens = pickNum(obj, 'input_tokens', 'inputTokens')
  const outputTokens = pickNum(obj, 'output_tokens', 'outputTokens')
  const cachedReadTokens = pickNum(
    obj,
    'cached_input_tokens',
    'cachedInputTokens',
    'cached_read_tokens',
    'cachedReadTokens'
  )
  const cachedWriteTokens = pickNum(
    obj,
    'cache_write_input_tokens',
    'cacheWriteInputTokens',
    'cached_write_tokens',
    'cachedWriteTokens'
  )
  const reasoningTokens = pickNum(
    obj,
    'reasoning_output_tokens',
    'reasoningOutputTokens',
    'reasoning_tokens',
    'reasoningTokens'
  )
  const explicitTotal = pickNum(obj, 'total_tokens', 'totalTokens')
  const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens
  const contextUsed = pickNum(obj, 'context_used', 'contextUsed') || totalTokens || undefined
  const contextWindow =
    pickNum(obj, 'model_context_window', 'modelContextWindow', 'context_window', 'contextWindow') ||
    undefined

  return {
    engine: 'codex',
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens,
    contextUsed,
    contextWindow
  }
}

function extractMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part
        const rec = asRecord(part)
        return typeof rec.text === 'string' ? rec.text : ''
      })
      .filter(Boolean)
      .join('')
  }
  return ''
}

function extractReasoningText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text
  if (typeof item.summary === 'string' && item.summary.length > 0) return item.summary
  if (Array.isArray(item.summary)) {
    return item.summary
      .map((part) => {
        if (typeof part === 'string') return part
        const rec = asRecord(part)
        return typeof rec.text === 'string' ? rec.text : ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function defaultSpawnCodex(
  command: string,
  args: string[],
  options: { cwd: string }
): ChildProcessWithoutNullStreams {
  const spec = resolveTrustedExecutable(command)
  return spawn(spec.command, [...spec.argsPrefix, ...args], {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false
  })
}

async function terminateProcessTree(child: CodexExecChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  try {
    child.stdin.end()
  } catch {
    // ignore
  }
  const pid = child.pid
  if (process.platform === 'win32' && pid) {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      killer.on('exit', (code) => {
        if (code !== 0 && child.exitCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
        resolve()
      })
      killer.on('error', () => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolve()
      })
    })
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // ignore
  }
}

interface ActiveExecEntry {
  child: CodexExecChildProcess
  abort: () => Promise<void>
}

/**
 * Single-step non-interactive Codex runner using `codex exec --json`.
 * - Always writes prompt via stdin and closes EOF immediately (Invariant #5).
 * - Maps non-fatal configWarning / error items to `warning` events (Invariant #6).
 * - Never leaks raw Codex JSON objects beyond the adapter boundary (Invariant #4).
 */
export class CodexExecAdapter {
  public readonly engine = 'codex' as const
  private readonly active = new Map<string, ActiveExecEntry>()

  constructor(private readonly spawnFn: CodexExecSpawnFn = defaultSpawnCodex) {}

  async execute(
    params: CodexExecRunParams,
    callbacks?: AgentAdapterCallbacks
  ): Promise<CodexExecRunResult> {
    const runKey = params.runKey ?? crypto.randomUUID()
    if (params.signal?.aborted) {
      throw new CodexExecError('Codex exec 任务在启动前已被中止', {
        exitCode: null,
        aborted: true
      })
    }

    const args = buildCodexExecArgs({
      mode: params.mode,
      model: params.model,
      thoughtLevel: params.thoughtLevel
    })

    const child = this.spawnFn('codex', args, { cwd: params.cwd })
    const emit = (event: UnifiedEvent): void => {
      callbacks?.onEvent(params.sessionId, event)
    }

    let aborted = false
    let threadId: string | null = null
    let turnId: string = crypto.randomUUID()
    let turnStartedEmitted = false
    let turnCompletedEmitted = false
    let latestUsage: UnifiedUsage | undefined
    let fatalErrorMessage: string | null = null
    const warnings: string[] = []
    const stderrRing = new OutputRingBuffer({ maxLines: 50, maxTotalBytes: 32 * 1024 })
    const textChunks: string[] = []
    const thinkingChunks: string[] = []
    const emittedTextByItemId = new Map<string, string>()
    const emittedThinkingByItemId = new Map<string, string>()

    const emitWarning = (message: string): void => {
      if (warnings.length === MAX_TURN_WARNINGS) warnings.shift()
      warnings.push(message)
      emit({ type: 'warning', message })
    }

    const emitTextDelta = (itemId: string | null, delta: string): void => {
      if (!delta) return
      if (itemId) {
        emittedTextByItemId.set(itemId, (emittedTextByItemId.get(itemId) ?? '') + delta)
      }
      textChunks.push(delta)
      emit({ type: 'text.delta', text: delta })
    }

    const emitThinkingDelta = (itemId: string | null, delta: string): void => {
      if (!delta) return
      if (itemId) {
        emittedThinkingByItemId.set(itemId, (emittedThinkingByItemId.get(itemId) ?? '') + delta)
      }
      thinkingChunks.push(delta)
      emit({ type: 'thinking.delta', text: delta })
    }

    const handleJsonLine = (rawLine: string): void => {
      const trimmed = rawLine.trim()
      if (!trimmed) return

      let parsed: Record<string, unknown>
      try {
        parsed = asRecord(JSON.parse(trimmed))
      } catch {
        stderrRing.push(`[non-json stdout] ${trimmed}`)
        if (/warn|deprecated/i.test(trimmed)) {
          emitWarning(clampBoundedText(trimmed, DEFAULT_STDIO_MAX_LINE_CHARS))
        }
        return
      }

      const eventType = String(parsed.type ?? '')
      switch (eventType) {
        case 'thread.started': {
          const tid =
            typeof parsed.thread_id === 'string'
              ? parsed.thread_id
              : typeof parsed.threadId === 'string'
                ? parsed.threadId
                : null
          if (tid) {
            threadId = tid
            callbacks?.onExternalSessionId?.(params.sessionId, tid)
          }
          break
        }
        case 'turn.started': {
          const rawTurnId =
            typeof parsed.turn_id === 'string'
              ? parsed.turn_id
              : typeof parsed.turnId === 'string'
                ? parsed.turnId
                : turnId
          turnId = rawTurnId
          if (!turnStartedEmitted) {
            turnStartedEmitted = true
            emit({ type: 'turn.started', turnId })
          }
          break
        }
        case 'item.agent_message.delta':
        case 'item.agentMessage.delta': {
          const itemId =
            typeof parsed.item_id === 'string'
              ? parsed.item_id
              : typeof parsed.itemId === 'string'
                ? parsed.itemId
                : null
          const delta = typeof parsed.delta === 'string' ? parsed.delta : ''
          emitTextDelta(itemId, delta)
          break
        }
        case 'item.reasoning.delta':
        case 'item.reasoning.textDelta':
        case 'item.reasoning.summaryTextDelta': {
          const itemId =
            typeof parsed.item_id === 'string'
              ? parsed.item_id
              : typeof parsed.itemId === 'string'
                ? parsed.itemId
                : null
          const delta = typeof parsed.delta === 'string' ? parsed.delta : ''
          emitThinkingDelta(itemId, delta)
          break
        }
        case 'item.started':
        case 'item.updated':
        case 'item.completed': {
          const item = asRecord(parsed.item)
          const itemType = String(item.type ?? '')
          const itemId = typeof item.id === 'string' ? item.id : crypto.randomUUID()

          // Invariant #6: non-fatal error items MUST become warnings, never fail the run
          if (itemType === 'error') {
            const msg = String(item.message ?? item.text ?? 'Codex non-fatal item error')
            emitWarning(clampBoundedText(msg, DEFAULT_STDIO_MAX_LINE_CHARS))
            break
          }

          if (
            itemType === 'agent_message' ||
            itemType === 'assistant_message' ||
            itemType === 'agentMessage'
          ) {
            const fullText = extractMessageText(item)
            const prev = emittedTextByItemId.get(itemId) ?? ''
            if (fullText) {
              if (!prev) {
                const prefix = textChunks.length > 0 && !textChunks[textChunks.length - 1].endsWith('\n') ? '\n\n' : ''
                emitTextDelta(itemId, prefix + fullText)
              } else if (fullText.startsWith(prev) && fullText.length > prev.length) {
                emitTextDelta(itemId, fullText.slice(prev.length))
              }
            }
            break
          }

          if (itemType === 'reasoning') {
            const fullReasoning = extractReasoningText(item)
            const prev = emittedThinkingByItemId.get(itemId) ?? ''
            if (fullReasoning) {
              if (!prev) {
                emitThinkingDelta(itemId, fullReasoning)
              } else if (fullReasoning.startsWith(prev) && fullReasoning.length > prev.length) {
                emitThinkingDelta(itemId, fullReasoning.slice(prev.length))
              }
            }
            break
          }

          if (
            itemType === 'command_execution' ||
            itemType === 'commandExecution' ||
            itemType === 'file_change' ||
            itemType === 'fileChange' ||
            itemType === 'mcp_tool_call' ||
            itemType === 'mcpToolCall' ||
            itemType === 'web_search' ||
            itemType === 'webSearch'
          ) {
            const args = item.command ?? item.changes ?? item.query ?? item.arguments ?? itemType
            const statusRaw = String(item.status ?? '').toLowerCase()
            const status: 'running' | 'done' | 'error' =
              eventType === 'item.started' || eventType === 'item.updated'
                ? 'running'
                : statusRaw === 'failed' || statusRaw === 'error'
                  ? 'error'
                  : 'done'
            const output = [item.aggregated_output, item.aggregatedOutput, item.output]
              .find((value): value is string => typeof value === 'string')
            emit({
              type: 'tool.call',
              callId: itemId,
              name: itemType,
              argsPreview: clampBoundedText(
                typeof args === 'string' ? args : JSON.stringify(args),
                TOOL_ARGS_CORE_MAX_CHARS
              ),
              status,
              outputPreview: output === undefined ? undefined : clampBoundedText(output, TOOL_OUTPUT_CORE_MAX_CHARS)
            })
          }
          break
        }
        case 'configWarning':
        case 'config_warning':
        case 'warning':
        case 'deprecationNotice':
        case 'deprecation_notice':
        case 'guardianWarning':
        case 'guardian_warning': {
          // Invariant #6: configWarning / warnings never fail the task
          const msg =
            typeof parsed.summary === 'string'
              ? parsed.summary
              : typeof parsed.message === 'string'
                ? parsed.message
                : JSON.stringify(parsed)
          emitWarning(clampBoundedText(msg, DEFAULT_STDIO_MAX_LINE_CHARS))
          break
        }
        case 'turn.completed': {
          const usage = normalizeUsage(parsed.usage)
          if (usage) {
            latestUsage = usage
            emit({ type: 'usage.updated', usage })
          }
          turnCompletedEmitted = true
          emit({
            type: 'turn.completed',
            turnId,
            usage: latestUsage,
            stopReason: typeof parsed.status === 'string' ? parsed.status : 'completed'
          })
          break
        }
        case 'turn.failed': {
          const errObj = asRecord(parsed.error)
          const msg =
            typeof errObj.message === 'string'
              ? errObj.message
              : typeof parsed.message === 'string'
                ? parsed.message
                : 'Codex turn failed'
          fatalErrorMessage = msg
          emit({ type: 'error', message: msg, fatal: false })
          break
        }
        case 'error': {
          const errObj = asRecord(parsed.error)
          const msg =
            typeof errObj.message === 'string'
              ? errObj.message
              : typeof parsed.message === 'string'
                ? parsed.message
                : 'Codex exec error'
          const willRetry = Boolean(parsed.will_retry ?? parsed.willRetry)
          if (willRetry) {
            emitWarning(clampBoundedText(msg, DEFAULT_STDIO_MAX_LINE_CHARS))
          } else {
            fatalErrorMessage = msg
            emit({ type: 'error', message: msg, fatal: false })
          }
          break
        }
        default: {
          // Handle generic usage notification if emitted independently
          if (parsed.usage && typeof parsed.usage === 'object') {
            const usage = normalizeUsage(parsed.usage)
            if (usage) {
              latestUsage = usage
              emit({ type: 'usage.updated', usage })
            }
          }
          break
        }
      }
    }

    const doAbort = async (): Promise<void> => {
      if (aborted) return
      aborted = true
      await terminateProcessTree(child)
    }

    const onAbortSignal = (): void => {
      void doAbort()
    }
    params.signal?.addEventListener('abort', onAbortSignal, { once: true })

    this.active.set(runKey, { child, abort: doAbort })

    return new Promise<CodexExecRunResult>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        this.active.delete(runKey)
        params.signal?.removeEventListener('abort', onAbortSignal)
        fn()
      }

      const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      stdoutRl.on('line', (line) => {
        handleJsonLine(line)
      })

      const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity })
      stderrRl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        const entry = stderrRing.push(trimmed)
        if (/warn|deprecated|configwarning/i.test(trimmed)) {
          emitWarning(entry)
        }
      })

      child.on('error', (err) => {
        stdoutRl.close()
        stderrRl.close()
        const message = `启动 codex exec 失败：${err.message}`
        emit({ type: 'error', message, fatal: false })
        finish(() =>
          reject(
            new CodexExecError(message, {
              exitCode: null,
              aborted,
              stderrTail: stderrRing.toArray(),
              warnings: [...warnings],
              partialText: textChunks.join(''),
              usage: latestUsage
            })
          )
        )
      })

      child.on('close', (code, signal) => {
        stdoutRl.close()
        stderrRl.close()
        const fullText = textChunks.join('').trim()
        const fullThinking = thinkingChunks.join('').trim()

        if (aborted) {
          finish(() =>
            reject(
              new CodexExecError('codex exec 执行已被中止', {
                exitCode: code,
                aborted: true,
                stderrTail: stderrRing.toArray(),
                warnings: [...warnings],
                partialText: fullText,
                usage: latestUsage
              })
            )
          )
          return
        }

        if (code !== 0) {
          const tail = stderrRing.tail(5)
          const detailParts = [
            `codex exec 非零退出 (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})`
          ]
          if (fatalErrorMessage) detailParts.push(`错误：${fatalErrorMessage}`)
          if (tail.length > 0) detailParts.push(`stderr：${tail.join(' | ')}`)
          const message = detailParts.join('；')
          if (!fatalErrorMessage) {
            emit({ type: 'error', message, fatal: false })
          }
          finish(() =>
            reject(
              new CodexExecError(message, {
                exitCode: code,
                aborted: false,
                stderrTail: tail,
                warnings: [...warnings],
                partialText: fullText,
                usage: latestUsage
              })
            )
          )
          return
        }

        if (fatalErrorMessage && !turnCompletedEmitted) {
          finish(() =>
            reject(
              new CodexExecError(`codex exec 执行失败：${fatalErrorMessage}`, {
                exitCode: code,
                aborted: false,
                stderrTail: stderrRing.tail(5),
                warnings: [...warnings],
                partialText: fullText,
                usage: latestUsage
              })
            )
          )
          return
        }

        if (!turnCompletedEmitted) {
          emit({
            type: 'turn.completed',
            turnId,
            usage: latestUsage,
            stopReason: 'completed'
          })
        }

        finish(() =>
          resolve({
            text: fullText,
            thinking: fullThinking,
            usage: latestUsage,
            warnings: [...warnings],
            threadId,
            turnId,
            exitCode: toNum(code)
          })
        )
      })

      // Invariant #5: Write prompt to stdin and immediately close EOF
      child.stdin.on('error', () => {
        // Guard against EPIPE if child exits before consuming stdin
      })
      child.stdin.end(params.prompt, 'utf8')
    })
  }

  async abort(runKey: string): Promise<void> {
    const entry = this.active.get(runKey)
    if (!entry) return
    await entry.abort()
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.active.values()]
    await Promise.all(entries.map((entry) => entry.abort()))
  }
}
