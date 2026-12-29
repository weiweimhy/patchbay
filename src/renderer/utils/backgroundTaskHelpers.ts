import type { ChatMessage, ChatToolCallItem } from '@shared/types'

export const LONG_RUNNING_COMMAND_THRESHOLD_MS = 3000

export type SessionBackgroundTaskKind = 'command' | 'daemon' | 'schedule' | 'workflow'

export type SessionBackgroundTaskStatus =
  | 'running'
  | 'tracking'
  | 'scheduled'
  | 'completed'
  | 'stopped'
  | 'error'

export interface BackgroundTaskLifecycleEvent {
  callId: string
  action: 'created' | 'status' | 'send_input' | 'kill' | 'update'
  timestamp: number
  summary: string
  outputPreview?: string
  status: ChatToolCallItem['status']
}

export interface SessionBackgroundTask {
  id: string
  callId: string
  taskId?: string
  engineHint?: 'agy' | 'codex' | 'workbuddy'
  kind: SessionBackgroundTaskKind
  status: SessionBackgroundTaskStatus
  title: string
  commandOrTarget?: string
  argsPreview?: string
  outputPreview?: string
  isDaemon?: boolean
  cronExpression?: string
  durationSeconds?: number
  startedAt: number
  updatedAt: number
  completedAt?: number
  /**
   * For foreground/synchronous commands currently in-flight (`running`), defer showing
   * until `now >= visibleAfterMs` so quick commands like `rg`/`git status` never cause
   * header badge flicker. Definite background tasks (`daemon`, `schedule`, `workflow`,
   * async-backgrounded `run_command`) leave this undefined (immediately visible).
   */
  visibleAfterMs?: number
  /**
   * True when the task is hosted asynchronously inside the CLI engine and status is
   * inferred from tool call records rather than an OS process handle.
   */
  isInferredStatus: boolean
  events: BackgroundTaskLifecycleEvent[]
}

export interface ToolTimingRecord {
  startedAt: number
  updatedAt: number
  completedAt?: number
}

export interface DeriveBackgroundTasksInput {
  messages?: ReadonlyArray<Pick<ChatMessage, 'createdAt' | 'toolCalls'>>
  streamingToolCalls?: ReadonlyArray<ChatToolCallItem>
  toolTimingByCallId?: Readonly<Record<string, ToolTimingRecord>>
  isSessionRunning?: boolean
  now?: number
  longRunningThresholdMs?: number
}

type NormalizedToolKind =
  | 'run_command'
  | 'schedule'
  | 'run_workflow'
  | 'manage_task'
  | 'command_execution'
  | 'other'

function stripToolNamePrefix(rawName: string): string {
  return (rawName || '')
    .trim()
    .replace(/^(?:run|call|execute|invoke|running)\s+/i, '')
    .trim()
}

function tryParseArgsObject(argsPreview?: string): Record<string, unknown> | null {
  if (!argsPreview) return null
  const trimmed = argsPreview.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function extractStringField(
  obj: Record<string, unknown> | null,
  raw: string | undefined,
  keys: readonly string[]
): string | undefined {
  if (obj) {
    for (const key of keys) {
      const v = obj[key]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  }
  if (!raw) return undefined
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`)
    const m = raw.match(re)
    if (m && m[1] !== undefined) {
      try {
        const decoded = JSON.parse(`"${m[1]}"`) as string
        if (decoded.trim()) return decoded.trim()
      } catch {
        const fallback = m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim()
        if (fallback) return fallback
      }
    }
  }
  return undefined
}

function extractBooleanField(
  obj: Record<string, unknown> | null,
  raw: string | undefined,
  keys: readonly string[]
): boolean | undefined {
  if (obj) {
    for (const key of keys) {
      const v = obj[key]
      if (typeof v === 'boolean') return v
      if (typeof v === 'string') {
        if (v.toLowerCase() === 'true') return true
        if (v.toLowerCase() === 'false') return false
      }
    }
  }
  if (!raw) return undefined
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*(true|false)`, 'i')
    const m = raw.match(re)
    if (m) return m[1]!.toLowerCase() === 'true'
  }
  return undefined
}

function extractNumberField(
  obj: Record<string, unknown> | null,
  raw: string | undefined,
  keys: readonly string[]
): number | undefined {
  if (obj) {
    for (const key of keys) {
      const v = obj[key]
      if (typeof v === 'number' && Number.isFinite(v)) return v
      if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v)
    }
  }
  if (!raw) return undefined
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`)
    const m = raw.match(re)
    if (m) {
      const num = Number(m[1])
      if (Number.isFinite(num)) return num
    }
  }
  return undefined
}

function classifyToolKind(tc: Pick<ChatToolCallItem, 'name' | 'argsPreview'>): NormalizedToolKind {
  const lower = stripToolNamePrefix(tc.name).toLowerCase()
  const raw = tc.argsPreview ?? ''

  if (lower === 'commandexecution' || lower === 'command_execution') {
    return 'command_execution'
  }
  if (
    lower === 'manage_task' ||
    lower.endsWith(' manage_task') ||
    (raw.includes('"TaskId"') && raw.includes('"Action"'))
  ) {
    return 'manage_task'
  }
  if (
    lower === 'schedule' ||
    lower.endsWith(' schedule') ||
    (raw.includes('"CronExpression"') && raw.includes('"Prompt"')) ||
    (raw.includes('"DurationSeconds"') && raw.includes('"Prompt"'))
  ) {
    return 'schedule'
  }
  if (
    lower === 'run_workflow' ||
    lower.endsWith(' run_workflow') ||
    ((raw.includes('"Script"') || raw.includes('"ScriptPath"')) && raw.includes('"Description"'))
  ) {
    return 'run_workflow'
  }
  if (
    lower === 'run_command' ||
    lower.endsWith(' run_command') ||
    (raw.includes('"CommandLine"') &&
      (raw.includes('"WaitMsBeforeAsync"') || raw.includes('"IsDaemon"')))
  ) {
    return 'run_command'
  }
  return 'other'
}

function extractTaskIdFromOutput(outputPreview?: string): string | undefined {
  if (!outputPreview) return undefined
  const patterns: readonly RegExp[] = [
    /"(?:taskId|TaskId|commandId|CommandId|scheduleId|workflowId)"\s*:\s*"([^"\s]{3,96})"/,
    /(?:^|[\s([`])(?:Task\s*ID|TaskId|Command\s*ID|CommandId|Schedule\s*ID|Workflow\s*ID)\s*[:=#]\s*`?([A-Za-z0-9_.:/-]{3,96})`?/im
  ]
  for (const re of patterns) {
    const m = outputPreview.match(re)
    if (m?.[1]) {
      const candidate = m[1].trim()
      if (candidate) return candidate
    }
  }
  return undefined
}

function outputIndicatesExited(outputPreview?: string): boolean {
  if (!outputPreview) return false
  return (
    /Command exited with code\s*-?\d+/i.test(outputPreview) ||
    /\b(?:exit\s*code|exited\s+with)\s*[:=]?\s*-?\d+/i.test(outputPreview) ||
    /\bstatus\s*[:=]\s*"?(?:completed|done|exited|finished)"?/i.test(outputPreview)
  )
}

function outputIndicatesStopped(outputPreview?: string): boolean {
  if (!outputPreview) return false
  return (
    /\bstatus\s*[:=]\s*"?(?:killed|cancelled|canceled|stopped|terminated)"?/i.test(outputPreview) ||
    /\b(?:killed|terminated|cancelled|canceled)\s+(?:task|schedule|command|process)\b/i.test(
      outputPreview
    )
  )
}

const HOST_BACKGROUND_NOTICE_RE =
  /\b(?:running in (?:the )?background|started in (?:the )?background|continues running in (?:the )?background|still running in (?:the )?background|as a background task|background task with task id)\b/i

const DIFF_HEADER_RE = /(?:^|\n)(?:diff --git |@@ -\d+|(?:\+\+\+|---) [ab]\/)/m

function isLikelyCodeOrGrepLine(line: string): boolean {
  const trimmed = line.trimStart()
  if (!trimmed) return false
  // Unified diff added/removed content lines
  if (/^[+-]\s/.test(trimmed) || trimmed.startsWith('@@ ')) return true
  // `path/to/file.ts:42: ...` grep output
  if (/^[^\s:]+(?:\.[A-Za-z0-9_-]+):\d+:\s*/.test(trimmed)) return true
  // `42: const ...` grep line-number output (explicitly exclude HH:MM[:SS] timestamps)
  if (/^\d+:(?!\d{2}\b)\s*(?:const|let|var|function|import|export|class|interface|type|return|if|for|while|\/\/|\/\*|"[^"]+"\s*:)/.test(trimmed)) {
    return true
  }
  return false
}

function outputIndicatesBackgrounded(outputPreview?: string): boolean {
  if (!outputPreview) return false
  if (outputIndicatesExited(outputPreview)) return false
  const trimmed = outputPreview.trim()
  if (!trimmed) return false
  // Inspect head & tail windows so long code/diff outputs mentioning `"TaskId"` or
  // `background task` are not misclassified, while preserving timestamped daemon logs.
  const windowText =
    trimmed.length <= 1200
      ? trimmed
      : `${trimmed.slice(0, 600)}\n${trimmed.slice(-600)}`
  if (DIFF_HEADER_RE.test(windowText)) return false

  const candidateLines = windowText
    .split(/\r?\n/)
    .filter((line) => !isLikelyCodeOrGrepLine(line))

  for (const line of candidateLines) {
    if (HOST_BACKGROUND_NOTICE_RE.test(line)) {
      return true
    }
    if (
      /^\s*(?:Task\s*ID|TaskId|Command\s*ID|CommandId)\s*[:=#]\s*`?[A-Za-z0-9_.:/-]{3,96}`?\s*$/i.test(
        line
      )
    ) {
      return true
    }
  }

  return (
    trimmed.startsWith('{') &&
    trimmed.length <= 1200 &&
    /"(?:taskId|TaskId|commandId|CommandId)"\s*:\s*"[^"\s]+"/.test(trimmed)
  )
}

function compactSingleLine(text: string | undefined, maxLen = 72): string {
  if (!text) return ''
  const single = text.replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) return single
  return `${single.slice(0, maxLen - 1).trimEnd()}…`
}

function formatScheduleTarget(
  cronExpression?: string,
  durationSeconds?: number
): string | undefined {
  if (cronExpression) return `Cron: ${cronExpression}`
  if (typeof durationSeconds === 'number' && durationSeconds > 0) {
    if (durationSeconds < 60) return `定时 ${durationSeconds}s 后触发`
    const mins = Math.floor(durationSeconds / 60)
    const secs = durationSeconds % 60
    return secs > 0 ? `定时 ${mins}m ${secs}s 后触发` : `定时 ${mins}m 后触发`
  }
  return undefined
}

export function isBackgroundTaskToolCall(
  tc: Pick<ChatToolCallItem, 'name' | 'argsPreview' | 'outputPreview' | 'status'>
): boolean {
  const kind = classifyToolKind(tc)
  if (kind === 'schedule' || kind === 'run_workflow') return true
  if (kind === 'command_execution') return tc.status === 'running'
  if (kind === 'run_command') {
    const obj = tryParseArgsObject(tc.argsPreview)
    const isDaemon = extractBooleanField(obj, tc.argsPreview, ['IsDaemon', 'isDaemon']) === true
    if (isDaemon) return true
    if (tc.status === 'running') return true
    if (outputIndicatesBackgrounded(tc.outputPreview)) return true
  }
  return false
}

export function isBackgroundTaskActive(status: SessionBackgroundTaskStatus): boolean {
  return status === 'running' || status === 'tracking' || status === 'scheduled'
}

export function filterVisibleBackgroundTasks(
  tasks: readonly SessionBackgroundTask[],
  now = Date.now()
): SessionBackgroundTask[] {
  return tasks.filter(
    (task) => task.visibleAfterMs === undefined || now >= task.visibleAfterMs
  )
}

export function getNextBackgroundTaskRevealMs(
  tasks: readonly SessionBackgroundTask[],
  now = Date.now()
): number | null {
  let soonest: number | null = null
  for (const task of tasks) {
    if (task.visibleAfterMs !== undefined && task.visibleAfterMs > now) {
      const wait = task.visibleAfterMs - now
      if (soonest === null || wait < soonest) soonest = wait
    }
  }
  return soonest
}

/**
 * Derives session-scoped background tasks from persisted `messages` + live `streamingToolCalls`.
 * Deduplicates by `callId` (streaming overrides history to handle `turn.steered` splits),
 * merges `manage_task` status/kill/send_input lifecycle events into their target task,
 * and avoids false positives on quick synchronous shell commands.
 */
export function deriveSessionBackgroundTasks(
  input: DeriveBackgroundTasksInput
): SessionBackgroundTask[] {
  const {
    messages,
    streamingToolCalls,
    toolTimingByCallId,
    isSessionRunning = false,
    now = Date.now(),
    longRunningThresholdMs = LONG_RUNNING_COMMAND_THRESHOLD_MS
  } = input

  // 1. Collect ordered, deduplicated tool calls (streaming overrides history on same callId)
  const ordered: Array<{
    tc: ChatToolCallItem
    fallbackTs: number
    fromStreaming: boolean
  }> = []
  const indexByCallId = new Map<string, number>()

  if (messages) {
    for (const msg of messages) {
      if (!msg.toolCalls || msg.toolCalls.length === 0) continue
      const msgTs =
        typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) && msg.createdAt > 0
          ? msg.createdAt
          : now
      for (const tc of msg.toolCalls) {
        const existingIdx = indexByCallId.get(tc.callId)
        if (existingIdx !== undefined) {
          ordered[existingIdx] = { tc, fallbackTs: msgTs, fromStreaming: false }
        } else {
          indexByCallId.set(tc.callId, ordered.length)
          ordered.push({ tc, fallbackTs: msgTs, fromStreaming: false })
        }
      }
    }
  }

  if (streamingToolCalls) {
    for (const tc of streamingToolCalls) {
      const existingIdx = indexByCallId.get(tc.callId)
      if (existingIdx !== undefined) {
        ordered[existingIdx] = {
          tc,
          fallbackTs: ordered[existingIdx]!.fallbackTs,
          fromStreaming: true
        }
      } else {
        indexByCallId.set(tc.callId, ordered.length)
        ordered.push({ tc, fallbackTs: now, fromStreaming: true })
      }
    }
  }

  if (ordered.length === 0) return []

  const tasks: SessionBackgroundTask[] = []
  const taskByTaskId = new Map<string, SessionBackgroundTask>()

  const resolveTimestamps = (callId: string, fallbackTs: number, status: ChatToolCallItem['status']) => {
    const timing = toolTimingByCallId?.[callId]
    const startedAt = timing?.startedAt ?? fallbackTs
    const updatedAt = timing?.updatedAt ?? (status === 'running' ? Math.max(startedAt, now) : startedAt)
    const completedAt =
      timing?.completedAt ?? (status === 'done' || status === 'error' ? updatedAt : undefined)
    return { startedAt, updatedAt, completedAt }
  }

  for (const { tc, fallbackTs, fromStreaming } of ordered) {
    const toolKind = classifyToolKind(tc)
    if (toolKind === 'other') continue

    const ts = resolveTimestamps(tc.callId, fallbackTs, tc.status)

    // Handle manage_task lifecycle folding into existing tasks
    if (toolKind === 'manage_task') {
      const obj = tryParseArgsObject(tc.argsPreview)
      const actionRaw = (extractStringField(obj, tc.argsPreview, ['Action', 'action']) ?? '').toLowerCase()
      const targetTaskId = extractStringField(obj, tc.argsPreview, ['TaskId', 'taskId'])
      if (!targetTaskId && actionRaw === 'list') continue

      let target: SessionBackgroundTask | undefined = targetTaskId
        ? taskByTaskId.get(targetTaskId)
        : undefined
      if (!target && targetTaskId) {
        target = tasks.find(
          (t) =>
            t.taskId === targetTaskId ||
            t.callId === targetTaskId ||
            (t.outputPreview && t.outputPreview.includes(targetTaskId))
        )
        if (target && !target.taskId) {
          target.taskId = targetTaskId
          taskByTaskId.set(targetTaskId, target)
        }
      }
      if (!target) continue

      const normalizedAction: BackgroundTaskLifecycleEvent['action'] =
        actionRaw === 'kill'
          ? 'kill'
          : actionRaw === 'status'
            ? 'status'
            : actionRaw === 'send_input'
              ? 'send_input'
              : 'update'

      const eventSummary =
        normalizedAction === 'kill'
          ? '已终止后台任务 (manage_task kill)'
          : normalizedAction === 'status'
            ? '查询任务状态与输出 (manage_task status)'
            : normalizedAction === 'send_input'
              ? '向任务发送输入 (manage_task send_input)'
              : `更新任务状态 (${actionRaw || 'manage_task'})`

      target.events.push({
        callId: tc.callId,
        action: normalizedAction,
        timestamp: ts.updatedAt,
        summary: eventSummary,
        outputPreview: tc.outputPreview,
        status: tc.status
      })
      target.updatedAt = Math.max(target.updatedAt, ts.updatedAt)
      if (tc.outputPreview?.trim()) {
        target.outputPreview = tc.outputPreview
      }

      if (normalizedAction === 'kill' && tc.status !== 'error') {
        target.status = 'stopped'
        target.completedAt = ts.completedAt ?? ts.updatedAt
        target.isInferredStatus = false
        target.visibleAfterMs = undefined
      } else if (normalizedAction === 'status' && tc.status === 'done') {
        if (outputIndicatesStopped(tc.outputPreview)) {
          target.status = 'stopped'
          target.completedAt = ts.completedAt ?? ts.updatedAt
          target.isInferredStatus = false
        } else if (outputIndicatesExited(tc.outputPreview)) {
          target.status = 'completed'
          target.completedAt = ts.completedAt ?? ts.updatedAt
          target.isInferredStatus = false
        }
      }
      continue
    }

    // Handle schedule
    if (toolKind === 'schedule') {
      const obj = tryParseArgsObject(tc.argsPreview)
      const cronExpression = extractStringField(obj, tc.argsPreview, ['CronExpression', 'cronExpression'])
      const durationSeconds = extractNumberField(obj, tc.argsPreview, ['DurationSeconds', 'durationSeconds'])
      const prompt = extractStringField(obj, tc.argsPreview, ['Prompt', 'prompt'])
      const isDaemon = extractBooleanField(obj, tc.argsPreview, ['IsDaemon', 'isDaemon'])
      const parsedTaskId = extractTaskIdFromOutput(tc.outputPreview)
      const targetSummary = formatScheduleTarget(cronExpression, durationSeconds)
      const title = compactSingleLine(prompt || targetSummary || '定时任务')
      const status: SessionBackgroundTaskStatus =
        tc.status === 'running' && (fromStreaming || isSessionRunning)
          ? 'running'
          : tc.status === 'error'
            ? 'error'
            : 'scheduled'

      const task: SessionBackgroundTask = {
        id: `bg:${tc.callId}`,
        callId: tc.callId,
        taskId: parsedTaskId,
        engineHint: 'agy',
        kind: 'schedule',
        status,
        title,
        commandOrTarget: targetSummary ?? prompt,
        argsPreview: tc.argsPreview,
        outputPreview: tc.outputPreview,
        isDaemon,
        cronExpression,
        durationSeconds,
        startedAt: ts.startedAt,
        updatedAt: ts.updatedAt,
        completedAt: status === 'error' ? ts.completedAt : undefined,
        isInferredStatus: status === 'scheduled',
        events: [
          {
            callId: tc.callId,
            action: 'created',
            timestamp: ts.startedAt,
            summary: targetSummary ? `创建定时任务 · ${targetSummary}` : '创建定时任务',
            outputPreview: tc.outputPreview,
            status: tc.status
          }
        ]
      }
      tasks.push(task)
      if (parsedTaskId) taskByTaskId.set(parsedTaskId, task)
      continue
    }

    // Handle run_workflow
    if (toolKind === 'run_workflow') {
      const obj = tryParseArgsObject(tc.argsPreview)
      const description = extractStringField(obj, tc.argsPreview, ['Description', 'description'])
      const scriptPath = extractStringField(obj, tc.argsPreview, ['ScriptPath', 'scriptPath'])
      const parsedTaskId = extractTaskIdFromOutput(tc.outputPreview)
      const isBg = outputIndicatesBackgrounded(tc.outputPreview)
      const status: SessionBackgroundTaskStatus =
        tc.status === 'running' && (fromStreaming || isSessionRunning)
          ? 'running'
          : tc.status === 'error'
            ? 'error'
            : isBg
              ? 'tracking'
              : 'completed'

      const task: SessionBackgroundTask = {
        id: `bg:${tc.callId}`,
        callId: tc.callId,
        taskId: parsedTaskId,
        engineHint: 'agy',
        kind: 'workflow',
        status,
        title: compactSingleLine(description || scriptPath || '异步工作流'),
        commandOrTarget: scriptPath || description,
        argsPreview: tc.argsPreview,
        outputPreview: tc.outputPreview,
        startedAt: ts.startedAt,
        updatedAt: ts.updatedAt,
        completedAt: status === 'completed' || status === 'error' ? ts.completedAt : undefined,
        isInferredStatus: status === 'tracking',
        events: [
          {
            callId: tc.callId,
            action: 'created',
            timestamp: ts.startedAt,
            summary: isBg ? '启动后台工作流' : '启动工作流',
            outputPreview: tc.outputPreview,
            status: tc.status
          }
        ]
      }
      tasks.push(task)
      if (parsedTaskId) taskByTaskId.set(parsedTaskId, task)
      continue
    }

    // Handle Agy run_command
    if (toolKind === 'run_command') {
      const obj = tryParseArgsObject(tc.argsPreview)
      const commandLine = extractStringField(obj, tc.argsPreview, ['CommandLine', 'commandLine', 'command'])
      const toolSummary = extractStringField(obj, tc.argsPreview, ['toolSummary'])
      const isDaemon = extractBooleanField(obj, tc.argsPreview, ['IsDaemon', 'isDaemon']) === true
      const backgrounded = outputIndicatesBackgrounded(tc.outputPreview)
      const exited = outputIndicatesExited(tc.outputPreview)
      const isLiveRunning = tc.status === 'running' && (fromStreaming || isSessionRunning)

      // Skip ordinary completed synchronous commands that never went background
      if (!isDaemon && !backgrounded && !isLiveRunning) continue

      const parsedTaskId = extractTaskIdFromOutput(tc.outputPreview)
      let status: SessionBackgroundTaskStatus
      if (tc.status === 'error') {
        status = 'error'
      } else if (isLiveRunning) {
        status = 'running'
      } else if (exited) {
        status = 'completed'
      } else {
        status = 'tracking'
      }

      const definiteBackground = isDaemon || backgrounded
      const visibleAfterMs =
        !definiteBackground && status === 'running'
          ? ts.startedAt + Math.max(0, longRunningThresholdMs)
          : undefined

      const title = compactSingleLine(toolSummary || commandLine || '后台命令')
      const task: SessionBackgroundTask = {
        id: `bg:${tc.callId}`,
        callId: tc.callId,
        taskId: parsedTaskId,
        engineHint: 'agy',
        kind: isDaemon ? 'daemon' : 'command',
        status,
        title,
        commandOrTarget: commandLine || toolSummary,
        argsPreview: tc.argsPreview,
        outputPreview: tc.outputPreview,
        isDaemon,
        startedAt: ts.startedAt,
        updatedAt: ts.updatedAt,
        completedAt: status === 'completed' || status === 'error' ? ts.completedAt : undefined,
        visibleAfterMs,
        isInferredStatus: status === 'tracking',
        events: [
          {
            callId: tc.callId,
            action: 'created',
            timestamp: ts.startedAt,
            summary: isDaemon
              ? '启动常驻后台服务 (Daemon)'
              : backgrounded
                ? '命令已转入后台运行'
                : '命令持续运行中',
            outputPreview: tc.outputPreview,
            status: tc.status
          }
        ]
      }
      tasks.push(task)
      if (parsedTaskId) taskByTaskId.set(parsedTaskId, task)
      continue
    }

    // Handle Codex commandExecution (argsPreview is raw command string, not JSON)
    if (toolKind === 'command_execution') {
      const isLiveRunning = tc.status === 'running' && isSessionRunning
      if (!isLiveRunning) continue
      const rawCommand = (tc.argsPreview || '').trim()
      const task: SessionBackgroundTask = {
        id: `bg:${tc.callId}`,
        callId: tc.callId,
        engineHint: 'codex',
        kind: 'command',
        status: 'running',
        title: compactSingleLine(rawCommand || '运行命令'),
        commandOrTarget: rawCommand || undefined,
        argsPreview: tc.argsPreview,
        outputPreview: tc.outputPreview,
        startedAt: ts.startedAt,
        updatedAt: ts.updatedAt,
        visibleAfterMs: ts.startedAt + Math.max(0, longRunningThresholdMs),
        isInferredStatus: false,
        events: [
          {
            callId: tc.callId,
            action: 'created',
            timestamp: ts.startedAt,
            summary: 'Codex 长时命令执行中',
            outputPreview: tc.outputPreview,
            status: tc.status
          }
        ]
      }
      tasks.push(task)
    }
  }

  // Sort active tasks first, then newest updatedAt first
  return tasks.sort((a, b) => {
    const aActive = isBackgroundTaskActive(a.status) ? 1 : 0
    const bActive = isBackgroundTaskActive(b.status) ? 1 : 0
    if (aActive !== bActive) return bActive - aActive
    return b.updatedAt - a.updatedAt
  })
}
