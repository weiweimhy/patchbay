import type { ChatStepItem, ChatToolCallItem } from '@shared/types'

export interface AgentStepsSummary {
  total: number
  doneCount: number
  inProgressCount: number
  pendingCount: number
  failedCount: number
  skippedCount: number
  activeStep: ChatStepItem | null
}

export interface ToolCallSummary {
  title: string
  detail: string | null
  hasPayload: boolean
  outputLineCount: number
}

export interface ToolBatchSummary {
  total: number
  runningCount: number
  doneCount: number
  errorCount: number
  activeTool: ChatToolCallItem | null
  activeLabel: string | null
  errorTools: ChatToolCallItem[]
}

const DEFAULT_THINKING_PREVIEW_CHARS = 110
const DEFAULT_DETAIL_CHARS = 96

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function truncateText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw
  return `${raw.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Extracts a single-line live preview from the tail of thinking text so collapsed
 * streaming thoughts still convey progress without occupying vertical space.
 */
export function extractThinkingPreview(
  thinking: string,
  maxChars = DEFAULT_THINKING_PREVIEW_CHARS
): string {
  if (!thinking) return ''
  let end = thinking.length
  while (end > 0) {
    const nlIdx = thinking.lastIndexOf('\n', end - 1)
    let lineEnd = end
    if (lineEnd > nlIdx + 1 && thinking.charCodeAt(lineEnd - 1) === 13) {
      lineEnd -= 1
    }
    const start = nlIdx + 1
    if (lineEnd > start) {
      const rawLine = thinking.slice(start, lineEnd)
      const cleaned = collapseWhitespace(rawLine.replace(/^[#>*\-\d.\s]+/, ''))
      if (cleaned) {
        return truncateText(cleaned, maxChars)
      }
    }
    if (nlIdx < 0) break
    end = nlIdx
  }
  return ''
}

/**
 * Shortens a filesystem path to at most its trailing two segments for compact rows.
 */
export function shortenToolPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^\/+([A-Za-z]:[\\/])/, '$1').replace(/\\/g, '/')
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length <= 2) return cleaned
  return `…/${parts.slice(-2).join('/')}`
}

function tryParseArgsObject(argsPreview: string): Record<string, unknown> | null {
  const trimmed = argsPreview.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fall through to lightweight regex extraction for truncated JSON previews.
  }

  const fallback: Record<string, unknown> = {}
  const stringFieldPattern =
    /"(toolSummary|CommandLine|command|cmd|Path|path|file_path|filePath|TargetFile|Query|query|pattern|Pattern|Role|TypeName|Model|tool|agentPath|kind)"\s*:\s*"((?:\\.|[^"\\])*)"/g
  let match: RegExpExecArray | null
  while ((match = stringFieldPattern.exec(trimmed)) !== null) {
    try {
      fallback[match[1]] = JSON.parse(`"${match[2]}"`)
    } catch {
      fallback[match[1]] = match[2]
    }
  }

  const numFieldPattern = /"(StartLine|EndLine|startLine|endLine)"\s*:\s*(\d+)/g
  while ((match = numFieldPattern.exec(trimmed)) !== null) {
    fallback[match[1]] = Number(match[2])
  }

  return Object.keys(fallback).length > 0 ? fallback : null
}

function readStringField(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return null
}

function readNumberField(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val
    }
  }
  return null
}

function countLines(text?: string): number {
  if (!text) return 0
  return text.split(/\r\n|\n/).length
}

/**
 * Produces a concise, human-scannable single-line summary for a tool call while
 * deferring raw JSON arguments and stdout to on-demand expansion.
 */
export function summarizeToolCall(tc: ChatToolCallItem): ToolCallSummary {
  const rawName = collapseWhitespace(tc.name || 'tool')
  const rawArgs = tc.argsPreview?.trim() ?? ''
  const parsedArgs = rawArgs ? tryParseArgsObject(rawArgs) : null
  const hasPayload = Boolean(rawArgs || tc.outputPreview?.trim())
  const outputLineCount = countLines(tc.outputPreview)

  let title = rawName
  let detail: string | null = null

  const lowerName = rawName.toLowerCase()
  if (
    lowerName === 'invoke_subagent' ||
    lowerName === 'run invoke_subagent' ||
    lowerName.endsWith(' invoke_subagent')
  ) {
    title = '启动子 Agent'
    const role = parsedArgs ? readStringField(parsedArgs, ['Role', 'role']) : null
    const typeName = parsedArgs ? readStringField(parsedArgs, ['TypeName', 'typeName']) : null
    const model = parsedArgs ? readStringField(parsedArgs, ['Model', 'model']) : null
    const parts: string[] = []
    if (role) parts.push(role)
    if (typeName && typeName !== role) parts.push(typeName)
    if (model && model !== 'inherit') parts.push(model)
    detail = parts.length > 0 ? parts.join(' · ') : null
    return {
      title,
      detail: detail ? truncateText(detail, DEFAULT_DETAIL_CHARS) : null,
      hasPayload,
      outputLineCount
    }
  }

  if (lowerName.startsWith('collabagenttoolcall')) {
    const collabTool =
      rawName.includes(':')
        ? rawName.slice(rawName.indexOf(':') + 1).trim()
        : parsedArgs
          ? readStringField(parsedArgs, ['tool'])
          : null
    title = collabTool === 'spawnAgent' ? '启动子 Agent' : '子 Agent 协作'
    const model = parsedArgs ? readStringField(parsedArgs, ['model']) : null
    const prompt = parsedArgs ? readStringField(parsedArgs, ['prompt']) : null
    const parts: string[] = []
    if (collabTool && collabTool !== 'spawnAgent') parts.push(collabTool)
    if (model) parts.push(model)
    if (prompt) parts.push(collapseWhitespace(prompt))
    detail = parts.length > 0 ? parts.join(' · ') : null
    return {
      title,
      detail: detail ? truncateText(detail, DEFAULT_DETAIL_CHARS) : null,
      hasPayload,
      outputLineCount
    }
  }

  if (lowerName === 'subagentactivity') {
    title = '子 Agent 动态'
    const kind = parsedArgs ? readStringField(parsedArgs, ['kind']) : null
    const agentPath = parsedArgs ? readStringField(parsedArgs, ['agentPath']) : null
    const parts = [kind, agentPath].filter((v): v is string => Boolean(v))
    detail = parts.length > 0 ? parts.join(' · ') : null
    return {
      title,
      detail: detail ? truncateText(detail, DEFAULT_DETAIL_CHARS) : null,
      hasPayload,
      outputLineCount
    }
  }

  // Handle "File /D:/.../SettingsModal.tsx" style names emitted by ACP/CLI adapters
  const filePrefixMatch = rawName.match(/^File\s+(.+)$/i)
  if (filePrefixMatch) {
    title = 'File'
    const shortPath = shortenToolPath(filePrefixMatch[1])
    const startLine = parsedArgs ? readNumberField(parsedArgs, ['StartLine', 'startLine']) : null
    const endLine = parsedArgs ? readNumberField(parsedArgs, ['EndLine', 'endLine']) : null
    const rangeSuffix =
      startLine !== null && endLine !== null
        ? `:L${startLine}-${endLine}`
        : startLine !== null
          ? `:L${startLine}`
          : ''
    detail = `${shortPath}${rangeSuffix}`
    return {
      title,
      detail: truncateText(detail, DEFAULT_DETAIL_CHARS),
      hasPayload,
      outputLineCount
    }
  }

  if (parsedArgs) {
    const toolSummary = readStringField(parsedArgs, ['toolSummary'])
    const pathVal = readStringField(parsedArgs, ['Path', 'path', 'file_path', 'filePath', 'TargetFile'])
    const cmdVal = readStringField(parsedArgs, ['CommandLine', 'command', 'cmd'])
    const queryVal = readStringField(parsedArgs, ['Query', 'query', 'Pattern', 'pattern'])

    if (pathVal) {
      const shortPath = shortenToolPath(pathVal)
      const startLine = readNumberField(parsedArgs, ['StartLine', 'startLine'])
      const endLine = readNumberField(parsedArgs, ['EndLine', 'endLine'])
      const rangeSuffix =
        startLine !== null && endLine !== null
          ? `:L${startLine}-${endLine}`
          : startLine !== null
            ? `:L${startLine}`
            : ''
      detail = `${shortPath}${rangeSuffix}`
    } else if (toolSummary && toolSummary !== rawName) {
      detail = toolSummary
    } else if (cmdVal && collapseWhitespace(cmdVal) !== rawName) {
      detail = collapseWhitespace(cmdVal)
    } else if (queryVal) {
      detail = collapseWhitespace(queryVal)
    }
  } else if (rawArgs && !rawArgs.startsWith('{')) {
    const normalized = collapseWhitespace(rawArgs)
    if (normalized !== rawName) {
      detail = normalized
    }
  }

  return {
    title: truncateText(title, 72),
    detail: detail ? truncateText(detail, DEFAULT_DETAIL_CHARS) : null,
    hasPayload,
    outputLineCount
  }
}

/**
 * Aggregates status counters and the current focus tool for a collapsed tool-call bar.
 */
export function summarizeToolBatch(
  toolCalls: ChatToolCallItem[],
  opts?: { isStreaming?: boolean }
): ToolBatchSummary {
  const isStreaming = opts?.isStreaming ?? true
  let runningCount = 0
  let doneCount = 0
  let errorCount = 0
  const errorTools: ChatToolCallItem[] = []
  let latestRunning: ChatToolCallItem | null = null

  for (const tc of toolCalls) {
    if (tc.status === 'running') {
      if (isStreaming) {
        runningCount++
        latestRunning = tc
      } else {
        doneCount++
      }
    } else if (tc.status === 'error') {
      errorCount++
      errorTools.push(tc)
    } else {
      doneCount++
    }
  }

  const activeTool =
    (isStreaming ? latestRunning : null) ??
    (errorTools.length > 0 ? errorTools[errorTools.length - 1] : toolCalls[toolCalls.length - 1] ?? null)

  let activeLabel: string | null = null
  if (activeTool) {
    const summary = summarizeToolCall(activeTool)
    activeLabel = summary.detail ? `${summary.title} · ${summary.detail}` : summary.title
  }

  return {
    total: toolCalls.length,
    runningCount,
    doneCount,
    errorCount,
    activeTool,
    activeLabel,
    errorTools
  }
}

export function formatCompactCharCount(chars: number): string {
  if (chars < 1000) return `${chars} 字`
  return `${(chars / 1000).toFixed(1)}k 字`
}

/**
 * Formats an elapsed turn duration in seconds into a compact fixed-width-friendly label.
 */
export function formatElapsedDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds))
  if (safe < 60) return `${safe}s`
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const seconds = safe % 60
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`
  }
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

export function summarizeAgentSteps(steps: ChatStepItem[]): AgentStepsSummary {
  let doneCount = 0
  let inProgressCount = 0
  let pendingCount = 0
  let failedCount = 0
  let skippedCount = 0
  let activeStep: ChatStepItem | null = null

  for (const step of steps) {
    switch (step.status) {
      case 'done':
        doneCount++
        break
      case 'in_progress':
        inProgressCount++
        if (!activeStep) activeStep = step
        break
      case 'failed':
        failedCount++
        break
      case 'skipped':
        skippedCount++
        break
      case 'pending':
      default:
        pendingCount++
        break
    }
  }

  return {
    total: steps.length,
    doneCount,
    inProgressCount,
    pendingCount,
    failedCount,
    skippedCount,
    activeStep
  }
}

/**
 * Resolves a concise phase label for the live streaming header so the user
 * immediately knows whether the model is starting, thinking, running tools, or writing.
 */
export function resolveStreamingPhaseLabel(streaming: {
  text: string
  thinking: string
  focus?: string
  steps?: Pick<ChatStepItem, 'title' | 'status'>[]
  questions?: readonly unknown[]
  toolCalls: Pick<ChatToolCallItem, 'status'>[]
}): string {
  if (streaming.questions && streaming.questions.length > 0) return '整理待确认问题…'
  if (streaming.text.trim().length > 0) return '正在输出…'
  const focus = streaming.focus ? collapseWhitespace(streaming.focus) : ''
  if (focus.length > 0) return truncateText(focus, 48)
  const activeStep = streaming.steps?.find((s) => s.status === 'in_progress')
  if (activeStep?.title.trim()) {
    return truncateText(collapseWhitespace(activeStep.title), 48)
  }
  if (streaming.toolCalls.some((tc) => tc.status === 'running')) return '正在执行工具…'
  if (streaming.thinking.trim().length > 0) return '正在思考…'
  return '正在启动…'
}
