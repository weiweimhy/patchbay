import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EngineId } from '@shared/events'
import { asRecordOrNull as asRecord, toPositiveInt as toNum } from '@shared/runtimeGuards'
import type {
  ChatToolCallItem,
  SessionSubagentsSnapshot,
  SubagentStatus,
  SubagentTimelineEntry,
  SubagentToolEntry,
  SubagentUsageSummary,
  SubagentWorkItem
} from '@shared/types'
import { isCredentialBlacklistedPath } from '../import/CliHistoryImportService'

const SAFE_EXTERNAL_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/
const MAX_TRANSCRIPT_READ_BYTES = 4 * 1024 * 1024
const MAX_TIMELINE_ENTRIES = 160
const MAX_THINKING_CHARS = 5000
const MAX_TEXT_CHARS = 8000
const MAX_TOOL_ARGS_CHARS = 2400
const MAX_TOOL_OUTPUT_CHARS = 4000
const MAX_PROMPT_PREVIEW_CHARS = 220
const MAX_CACHE_ENTRIES = 80
const STALE_RUNNING_THRESHOLD_MS = 90_000

export interface SubagentInspectorOptions {
  homeDir?: string
  agyBrainDir?: string
  codexSessionsDir?: string
  now?: () => number
}

export interface InspectSessionSubagentsInput {
  sessionId: string
  engine: EngineId
  externalSessionId: string | null
  isSessionRunning: boolean
  sessionToolCalls: Array<ChatToolCallItem & { createdAt?: number }>
  liveCodexSubagents?: SubagentWorkItem[]
}

interface ParsedAgyParentSpawn {
  conversationId: string
  logPath: string | null
  role?: string
  typeName?: string
  model?: string
  workspace?: string
  prompt?: string
  startedAt: number
}

interface ParsedAgyParentTranscript {
  spawns: ParsedAgyParentSpawn[]
  lastParentMessageToChild: Map<string, number>
  lastChildReportToParent: Map<string, { timestamp: number; content: string }>
  killedAtByChild: Map<string, number>
  killedAllAt: number | null
}

interface ParsedAgyChildTranscript {
  model?: string
  startedAt: number | null
  updatedAt: number | null
  entries: SubagentTimelineEntry[]
  truncatedEntries: boolean
  stepCount: number
  toolCallCount: number
  usage: SubagentUsageSummary
  finalReport?: string
  lastEntryType: string
  lastEntryStatus: string
  hasPendingToolCalls: boolean
  lastActivityLabel?: string
  promptFromSystem?: string
}

interface StatCacheEntry<T> {
  mtimeMs: number
  size: number
  data: T
}

function clampText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw
  return `${raw.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function parseIsoTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return fallback
}

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(targetPath)
  const rel = path.relative(resolvedBase, resolvedTarget)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function tryFileUriToPath(uri: string): string | null {
  try {
    if (!uri.startsWith('file://')) return null
    return fileURLToPath(uri)
  } catch {
    return null
  }
}

/**
 * Agy transcript JSONL stores stringified JSON scalars inside tool_calls[].args
 * (e.g. `"Role": "\"Codebase Researcher\""`). Unwrap one layer safely when present.
 */
function unwrapAgyArgValue(val: unknown): unknown {
  if (typeof val !== 'string') return val
  const trimmed = val.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return val
    }
  }
  return val
}

function unwrapAgyArgsObject(rawArgs: unknown): Record<string, unknown> {
  const rec = asRecord(rawArgs)
  if (!rec) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rec)) {
    out[k] = unwrapAgyArgValue(v)
  }
  return out
}

function readStr(obj: Record<string, unknown> | null, keys: string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

function stripGenericTimestampsHeader(raw: string): string {
  return raw
    .replace(/^Created At:\s*[^\r\n]+\r?\n(?:Completed At:\s*[^\r\n]+\r?\n)?/i, '')
    .trim()
}

function detectGenericToolOutputError(text: string): boolean {
  if (!text) return false
  return (
    /^Command exited with code [1-9]\d*/m.test(text) ||
    /^Encountered error in tool execution:/m.test(text) ||
    /^Error:/m.test(text)
  )
}

function sliceBalancedJsonObject(content: string, startIdx: number): string | null {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = startIdx; i < content.length; i++) {
    const ch = content[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return content.slice(startIdx, i + 1)
      }
    }
  }
  return null
}

function extractCreatedSubagentPayload(content: string): {
  conversationId: string
  logAbsoluteUri?: string
  workspace?: string
} | null {
  if (!content.includes('Created the following subagent')) return null
  const jsonStart = content.indexOf('{')
  if (jsonStart < 0) return null
  const rawJson = sliceBalancedJsonObject(content, jsonStart)
  if (!rawJson) return null
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>
    const conversationId = readStr(parsed, ['conversationId', 'conversation_id'])
    if (!conversationId || !SAFE_EXTERNAL_ID_RE.test(conversationId)) return null
    const logAbsoluteUri = readStr(parsed, ['logAbsoluteUri', 'log_absolute_uri'])
    const workspaceUris = Array.isArray(parsed.workspaceUris)
      ? parsed.workspaceUris.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      : []
    const workspace = workspaceUris[0] ? tryFileUriToPath(workspaceUris[0]) ?? workspaceUris[0] : undefined
    return { conversationId, logAbsoluteUri, workspace }
  } catch {
    return null
  }
}

function extractSystemMessageEnvelope(content: string): {
  sender?: string
  body: string
} | null {
  const marker = '[Message]'
  const idx = content.indexOf(marker)
  if (idx < 0) return null
  const tail = content.slice(idx)
  const senderMatch = /\bsender=([^\s\]]+)/.exec(tail)
  const contentIdx = tail.indexOf('content=')
  if (contentIdx < 0) return null
  let body = tail.slice(contentIdx + 'content='.length)
  const closingTag = body.lastIndexOf('</SYSTEM_MESSAGE>')
  if (closingTag >= 0) {
    body = body.slice(0, closingTag)
  }
  return {
    sender: senderMatch?.[1]?.trim(),
    body: body.trim()
  }
}

function summarizeSingleToolActivity(name: string, args: Record<string, unknown>): string {
  const toolSummary = readStr(args, ['toolSummary'])
  const filePath = readStr(args, ['Path', 'path', 'file_path', 'filePath', 'TargetFile'])
  const command = readStr(args, ['CommandLine', 'command', 'cmd'])
  const query = readStr(args, ['Query', 'query', 'Pattern', 'pattern'])
  if (filePath) {
    const normalized = filePath.replace(/\\/g, '/')
    const segs = normalized.split('/').filter(Boolean)
    const shortPath = segs.length > 2 ? `…/${segs.slice(-2).join('/')}` : normalized
    return `${name}: ${shortPath}`
  }
  if (toolSummary) return clampText(`${name}: ${toolSummary}`, 96)
  if (command) return clampText(`${name}: ${command.replace(/\s+/g, ' ')}`, 96)
  if (query) return clampText(`${name}: ${query.replace(/\s+/g, ' ')}`, 96)
  return name
}

function tryParseJsonArgs(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return asRecord(parsed)
  } catch {
    // Fallback extraction for truncated argsPreview JSON
    const out: Record<string, unknown> = {}
    const re =
      /"(Role|TypeName|Model|Workspace|Prompt|tool|model|prompt|agentPath|agentThreadId|kind)"\s*:\s*"((?:\\.|[^"\\])*)"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(trimmed)) !== null) {
      try {
        out[m[1]] = JSON.parse(`"${m[2]}"`)
      } catch {
        out[m[1]] = m[2]
      }
    }
    return Object.keys(out).length > 0 ? out : null
  }
}

function isAgySubagentInvokeToolCall(tc: ChatToolCallItem): boolean {
  const lower = (tc.name || '').trim().toLowerCase()
  return lower === 'invoke_subagent' || lower === 'run invoke_subagent' || lower.endsWith(' invoke_subagent')
}

function isCodexSubagentToolCall(tc: ChatToolCallItem): boolean {
  const lower = (tc.name || '').trim().toLowerCase()
  return (
    lower === 'collabagenttoolcall' ||
    lower.startsWith('collabagenttoolcall:') ||
    lower === 'subagentactivity' ||
    lower === 'spawnagent'
  )
}

async function readBoundedUtf8Lines(filePath: string): Promise<{ lines: string[]; truncatedHead: boolean }> {
  const handle = await fs.open(filePath, 'r')
  try {
    const stat = await handle.stat()
    if (stat.size <= 0) return { lines: [], truncatedHead: false }
    const truncatedHead = stat.size > MAX_TRANSCRIPT_READ_BYTES
    const bytesToRead = Math.min(stat.size, MAX_TRANSCRIPT_READ_BYTES)
    const offset = truncatedHead ? stat.size - bytesToRead : 0
    const buf = Buffer.allocUnsafe(bytesToRead)
    const { bytesRead } = await handle.read(buf, 0, bytesToRead, offset)
    const text = buf.toString('utf8', 0, bytesRead)
    const rawLines = text.split(/\r?\n/)
    if (truncatedHead && rawLines.length > 0) {
      rawLines.shift() // Drop potentially cut first JSON line
    }
    return {
      lines: rawLines.filter((l) => l.trim().length > 0),
      truncatedHead
    }
  } finally {
    await handle.close()
  }
}

function putLruCache<T>(map: Map<string, StatCacheEntry<T>>, key: string, value: StatCacheEntry<T>): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export class SubagentInspectorService {
  private readonly agyBrainDir: string
  private readonly now: () => number
  private readonly parentCache = new Map<string, StatCacheEntry<ParsedAgyParentTranscript>>()
  private readonly childCache = new Map<string, StatCacheEntry<ParsedAgyChildTranscript>>()

  constructor(options: SubagentInspectorOptions = {}) {
    const home = options.homeDir ?? os.homedir()
    this.agyBrainDir = options.agyBrainDir ?? path.join(home, '.gemini', 'antigravity-cli', 'brain')
    this.now = options.now ?? (() => Date.now())
  }

  private async resolveRealBrainDir(): Promise<string | null> {
    try {
      return await fs.realpath(this.agyBrainDir)
    } catch {
      return null
    }
  }

  private resolveSafeAgyTranscriptPath(
    conversationId: string,
    candidatePath: string | null | undefined,
    realBrainDir: string | null
  ): string | null {
    if (!SAFE_EXTERNAL_ID_RE.test(conversationId)) return null
    const canonical = path.join(this.agyBrainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
    if (candidatePath) {
      const resolved = path.resolve(candidatePath)
      if (
        !isCredentialBlacklistedPath(resolved) &&
        (isPathInsideDir(resolved, this.agyBrainDir) || (realBrainDir && isPathInsideDir(resolved, realBrainDir))) &&
        path.basename(resolved).toLowerCase() === 'transcript.jsonl'
      ) {
        return resolved
      }
    }
    if (isCredentialBlacklistedPath(canonical) || !isPathInsideDir(canonical, this.agyBrainDir)) {
      return null
    }
    return canonical
  }

  private async statSafeTranscript(
    filePath: string,
    resolvedBrainDir: string | null
  ): Promise<{ mtimeMs: number; size: number; realPath: string } | null> {
    if (!resolvedBrainDir) return null
    if (
      isCredentialBlacklistedPath(filePath) ||
      (!isPathInsideDir(filePath, this.agyBrainDir) && !isPathInsideDir(filePath, resolvedBrainDir))
    ) {
      return null
    }
    try {
      const lst = await fs.lstat(filePath)
      if (lst.isSymbolicLink()) return null
      const realPath = await fs.realpath(filePath)
      if (isCredentialBlacklistedPath(realPath) || !isPathInsideDir(realPath, resolvedBrainDir)) {
        return null
      }
      const stat = await fs.stat(realPath)
      if (!stat.isFile()) return null
      return { mtimeMs: stat.mtimeMs, size: stat.size, realPath }
    } catch {
      return null
    }
  }

  private async readParsedAgyParentTranscript(
    filePath: string,
    realBrainDir: string | null
  ): Promise<ParsedAgyParentTranscript | null> {
    const stat = await this.statSafeTranscript(filePath, realBrainDir)
    if (!stat) return null
    const cacheKey = stat.realPath
    const cached = this.parentCache.get(cacheKey)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data
    }

    let lines: string[]
    try {
      const result = await readBoundedUtf8Lines(stat.realPath)
      lines = result.lines
    } catch {
      return null
    }

    const parsed = parseAgyParentTranscriptLines(lines, this.now())
    putLruCache(this.parentCache, cacheKey, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      data: parsed
    })
    return parsed
  }

  private async readParsedAgyChildTranscript(
    filePath: string,
    realBrainDir: string | null
  ): Promise<{ parsed: ParsedAgyChildTranscript; mtimeMs: number } | null> {
    const stat = await this.statSafeTranscript(filePath, realBrainDir)
    if (!stat) return null
    const cacheKey = stat.realPath
    const cached = this.childCache.get(cacheKey)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { parsed: cached.data, mtimeMs: stat.mtimeMs }
    }

    let lines: string[]
    let truncatedHead = false
    try {
      const result = await readBoundedUtf8Lines(stat.realPath)
      lines = result.lines
      truncatedHead = result.truncatedHead
    } catch {
      return null
    }

    const parsed = parseAgyChildTranscriptLines(lines, truncatedHead, this.now())
    putLruCache(this.childCache, cacheKey, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      data: parsed
    })
    return { parsed, mtimeMs: stat.mtimeMs }
  }

  async inspectSessionSubagents(input: InspectSessionSubagentsInput): Promise<SessionSubagentsSnapshot> {
    const now = this.now()
    if (input.engine === 'agy') {
      const subagents = await this.inspectAgySubagents(input, now)
      return {
        sessionId: input.sessionId,
        engine: input.engine,
        subagents,
        updatedAt: now
      }
    }
    if (input.engine === 'workbuddy') {
      return {
        sessionId: input.sessionId,
        engine: input.engine,
        subagents: [],
        updatedAt: now
      }
    }

    const subagents = this.inspectCodexSubagents(input, now)
    return {
      sessionId: input.sessionId,
      engine: input.engine,
      subagents,
      updatedAt: now
    }
  }

  private async inspectAgySubagents(
    input: InspectSessionSubagentsInput,
    now: number
  ): Promise<SubagentWorkItem[]> {
    const invokeToolCalls = input.sessionToolCalls.filter(isAgySubagentInvokeToolCall)
    const realBrainDir = await this.resolveRealBrainDir()
    const parentTranscriptPath = input.externalSessionId
      ? this.resolveSafeAgyTranscriptPath(input.externalSessionId, null, realBrainDir)
      : null
    const parentData = parentTranscriptPath
      ? await this.readParsedAgyParentTranscript(parentTranscriptPath, realBrainDir)
      : null

    const items: SubagentWorkItem[] = []
    const matchedCallIds = new Set<string>()
    const seenConversationIds = new Set<string>()

    if (parentData && parentData.spawns.length > 0) {
      for (let i = 0; i < parentData.spawns.length; i++) {
        const spawn = parentData.spawns[i]!
        if (seenConversationIds.has(spawn.conversationId)) continue
        seenConversationIds.add(spawn.conversationId)

        // Correlate with session toolCall to enable direct jump from ToolCallRow
        let matchedToolCall: (ChatToolCallItem & { createdAt?: number }) | undefined
        for (const tc of invokeToolCalls) {
          if (matchedCallIds.has(tc.callId)) continue
          const parsedArgs = tryParseJsonArgs(tc.argsPreview)
          const tcRole = readStr(parsedArgs, ['Role', 'role'])
          if (tcRole && spawn.role && tcRole === spawn.role) {
            matchedToolCall = tc
            break
          }
        }
        if (!matchedToolCall) {
          const positional = invokeToolCalls.filter((tc) => !matchedCallIds.has(tc.callId))[0]
          if (positional) matchedToolCall = positional
        }
        if (matchedToolCall) matchedCallIds.add(matchedToolCall.callId)

        const childTranscriptPath = this.resolveSafeAgyTranscriptPath(
          spawn.conversationId,
          spawn.logPath,
          realBrainDir
        )
        const childLoaded = childTranscriptPath
          ? await this.readParsedAgyChildTranscript(childTranscriptPath, realBrainDir)
          : null

        const killedAt = Math.max(
          parentData.killedAtByChild.get(spawn.conversationId) ?? 0,
          parentData.killedAllAt ?? 0
        )
        const lastParentMsgAt = parentData.lastParentMessageToChild.get(spawn.conversationId) ?? 0
        const childReport = parentData.lastChildReportToParent.get(spawn.conversationId)

        const status = determineAgySubagentStatus({
          spawnStartedAt: spawn.startedAt,
          child: childLoaded?.parsed ?? null,
          childMtimeMs: childLoaded?.mtimeMs ?? null,
          killedAt: killedAt > 0 ? killedAt : null,
          lastParentMsgAt: lastParentMsgAt > 0 ? lastParentMsgAt : null,
          childReportTimestamp: childReport?.timestamp ?? null,
          isSessionRunning: input.isSessionRunning,
          now
        })

        const entries = childLoaded ? [...childLoaded.parsed.entries] : []
        const prompt = spawn.prompt ?? childLoaded?.parsed.promptFromSystem
        if (prompt && !entries.some((e) => e.kind === 'task')) {
          entries.unshift({
            id: `${spawn.conversationId}:task`,
            stepIndex: 0,
            kind: 'task',
            timestamp: spawn.startedAt,
            status: 'done',
            title: '分派任务',
            text: clampText(prompt, MAX_TEXT_CHARS)
          })
        }

        const finalReport = childLoaded?.parsed.finalReport ?? childReport?.content
        const updatedAt = Math.max(
          spawn.startedAt,
          childLoaded?.parsed.updatedAt ?? 0,
          childLoaded?.mtimeMs ?? 0,
          childReport?.timestamp ?? 0
        )
        const completedAt =
          status === 'completed' || status === 'error' || status === 'interrupted'
            ? updatedAt
            : null

        const currentActivity =
          status === 'starting'
            ? '正在初始化子 Agent…'
            : status === 'interrupted'
              ? killedAt > 0
                ? '已终止'
                : '已中断'
              : status === 'error'
                ? childLoaded?.parsed.lastActivityLabel || '执行出错'
                : status === 'completed'
                  ? '已完成并汇报'
                  : childLoaded?.parsed.lastActivityLabel || '正在执行任务…'

        items.push({
          id: spawn.conversationId,
          callId: matchedToolCall?.callId,
          engine: 'agy',
          role: spawn.role || spawn.typeName || `Subagent ${spawn.conversationId.slice(0, 8)}`,
          typeName: spawn.typeName || 'subagent',
          model: childLoaded?.parsed.model || spawn.model,
          workspace: spawn.workspace,
          promptPreview: prompt
            ? clampText(prompt.replace(/\s+/g, ' ').trim(), MAX_PROMPT_PREVIEW_CHARS)
            : undefined,
          prompt: prompt ? clampText(prompt, MAX_TEXT_CHARS) : undefined,
          status,
          startedAt: childLoaded?.parsed.startedAt
            ? Math.min(spawn.startedAt, childLoaded.parsed.startedAt)
            : spawn.startedAt,
          updatedAt,
          completedAt,
          currentActivity,
          stepCount: childLoaded?.parsed.stepCount ?? entries.length,
          toolCallCount: childLoaded?.parsed.toolCallCount ?? 0,
          usage: childLoaded?.parsed.usage.totalTokens ? childLoaded.parsed.usage : undefined,
          finalReport: finalReport ? clampText(finalReport, MAX_TEXT_CHARS) : undefined,
          entries,
          ...(childLoaded?.parsed.truncatedEntries ? { truncatedEntries: true } : {})
        })
      }
    }

    // Fallback for in-flight invoke_subagent tool calls before parent transcript has flushed
    for (const tc of invokeToolCalls) {
      if (matchedCallIds.has(tc.callId)) continue
      const parsedArgs = tryParseJsonArgs(tc.argsPreview)
      const createdPayload = tc.outputPreview ? extractCreatedSubagentPayload(tc.outputPreview) : null
      const subId = createdPayload?.conversationId ?? `call:${tc.callId}`
      if (createdPayload && seenConversationIds.has(createdPayload.conversationId)) continue
      if (createdPayload) seenConversationIds.add(createdPayload.conversationId)

      const role =
        readStr(parsedArgs, ['Role', 'role']) ||
        readStr(parsedArgs, ['TypeName', 'typeName']) ||
        'Subagent'
      const typeName = readStr(parsedArgs, ['TypeName', 'typeName']) || 'subagent'
      const model = readStr(parsedArgs, ['Model', 'model'])
      const workspace = readStr(parsedArgs, ['Workspace', 'workspace']) ?? createdPayload?.workspace
      const prompt = readStr(parsedArgs, ['Prompt', 'prompt'])
      const startedAt = tc.createdAt ?? now
      const status: SubagentStatus =
        tc.status === 'error'
          ? 'error'
          : input.isSessionRunning
            ? 'starting'
            : 'completed'

      const entries: SubagentTimelineEntry[] = []
      if (prompt) {
        entries.push({
          id: `${subId}:task`,
          stepIndex: 0,
          kind: 'task',
          timestamp: startedAt,
          status: 'done',
          title: '分派任务',
          text: clampText(prompt, MAX_TEXT_CHARS)
        })
      }

      items.push({
        id: subId,
        callId: tc.callId,
        engine: 'agy',
        role,
        typeName,
        model,
        workspace,
        promptPreview: prompt
          ? clampText(prompt.replace(/\s+/g, ' ').trim(), MAX_PROMPT_PREVIEW_CHARS)
          : undefined,
        prompt: prompt ? clampText(prompt, MAX_TEXT_CHARS) : undefined,
        status,
        startedAt,
        updatedAt: startedAt,
        completedAt: status === 'completed' || status === 'error' ? startedAt : null,
        currentActivity:
          status === 'error'
            ? '启动子 Agent 失败'
            : status === 'starting'
              ? '正在启动子 Agent，等待日志流…'
              : '已启动（无本地日志）',
        stepCount: entries.length,
        toolCallCount: 0,
        entries
      })
    }

    return items.sort((a, b) => a.startedAt - b.startedAt)
  }

  private inspectCodexSubagents(
    input: InspectSessionSubagentsInput,
    now: number
  ): SubagentWorkItem[] {
    const byId = new Map<string, SubagentWorkItem>()

    if (input.liveCodexSubagents) {
      for (const item of input.liveCodexSubagents) {
        byId.set(item.id, {
          ...item,
          entries: item.entries.map((e) => ({
            ...e,
            toolCalls: e.toolCalls ? e.toolCalls.map((t) => ({ ...t })) : undefined
          }))
        })
      }
    }

    // Hydrate historical / persisted Codex subagent toolCalls when adapter is no longer live
    const codexCalls = input.sessionToolCalls.filter(isCodexSubagentToolCall)
    for (const tc of codexCalls) {
      const args = tryParseJsonArgs(tc.argsPreview)
      const receiverIds = Array.isArray(args?.receiverThreadIds)
        ? args.receiverThreadIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : []
      const singleId = readStr(args, ['agentThreadId'])
      const targetIds =
        receiverIds.length > 0 ? receiverIds : singleId ? [singleId] : [`call:${tc.callId}`]
      const prompt = readStr(args, ['prompt', 'Prompt'])
      const model = readStr(args, ['model', 'Model'])
      const agentPath = readStr(args, ['agentPath'])
      const startedAt = tc.createdAt ?? now

      let parsedStates: Record<string, unknown> | null = null
      if (tc.outputPreview?.trim().startsWith('{')) {
        try {
          parsedStates = asRecord(JSON.parse(tc.outputPreview))
        } catch {
          parsedStates = null
        }
      }

      for (const targetId of targetIds) {
        if (byId.has(targetId)) {
          const existing = byId.get(targetId)!
          if (!existing.callId) existing.callId = tc.callId
          continue
        }
        const stateRec = asRecord(parsedStates?.[targetId])
        const rawState = readStr(stateRec, ['status'])
        const stateMsg = readStr(stateRec, ['message'])
        const status: SubagentStatus =
          rawState === 'completed'
            ? 'completed'
            : rawState === 'errored' || rawState === 'notFound' || tc.status === 'error'
              ? 'error'
              : rawState === 'interrupted' || rawState === 'shutdown'
                ? 'interrupted'
                : input.isSessionRunning && tc.status === 'running'
                  ? 'running'
                  : 'completed'
        const entries: SubagentTimelineEntry[] = []
        if (prompt) {
          entries.push({
            id: `${targetId}:task`,
            stepIndex: 0,
            kind: 'task',
            timestamp: startedAt,
            status: 'done',
            title: '分派任务',
            text: clampText(prompt, MAX_TEXT_CHARS)
          })
        }
        if (stateMsg) {
          entries.push({
            id: `${targetId}:state`,
            stepIndex: entries.length,
            kind: status === 'completed' ? 'report' : status === 'error' ? 'error' : 'system',
            timestamp: startedAt,
            status: status === 'error' ? 'error' : 'done',
            title: status === 'completed' ? '子 Agent 汇报' : '状态信息',
            text: clampText(stateMsg, MAX_TEXT_CHARS)
          })
        }
        byId.set(targetId, {
          id: targetId,
          callId: tc.callId,
          engine: 'codex',
          role: agentPath ? agentPath.replace(/^\/+/, '') : `Codex Subagent ${targetId.slice(0, 8)}`,
          typeName: 'codex-subagent',
          model,
          promptPreview: prompt
            ? clampText(prompt.replace(/\s+/g, ' ').trim(), MAX_PROMPT_PREVIEW_CHARS)
            : undefined,
          prompt: prompt ? clampText(prompt, MAX_TEXT_CHARS) : undefined,
          status,
          startedAt,
          updatedAt: startedAt,
          completedAt: status === 'completed' || status === 'error' || status === 'interrupted' ? startedAt : null,
          currentActivity:
            stateMsg
              ? clampText(stateMsg.replace(/\s+/g, ' '), 96)
              : status === 'running'
                ? '正在执行任务…'
                : '已完成',
          stepCount: entries.length,
          toolCallCount: 0,
          finalReport: status === 'completed' ? stateMsg : undefined,
          entries
        })
      }
    }

    return [...byId.values()].sort((a, b) => a.startedAt - b.startedAt)
  }
}

export function parseAgyParentTranscriptLines(
  lines: string[],
  fallbackNow: number
): ParsedAgyParentTranscript {
  const spawns: ParsedAgyParentSpawn[] = []
  const pendingInvokes: Array<{
    role?: string
    typeName?: string
    model?: string
    workspace?: string
    prompt?: string
    startedAt: number
  }> = []
  const lastParentMessageToChild = new Map<string, number>()
  const lastChildReportToParent = new Map<string, { timestamp: number; content: string }>()
  const killedAtByChild = new Map<string, number>()
  let killedAllAt: number | null = null

  for (const rawLine of lines) {
    let rec: Record<string, unknown> | null = null
    try {
      rec = asRecord(JSON.parse(rawLine))
    } catch {
      continue
    }
    if (!rec) continue

    const type = typeof rec.type === 'string' ? rec.type : ''
    const ts = parseIsoTimestampMs(rec.created_at, fallbackNow)

    if (type === 'PLANNER_RESPONSE' && Array.isArray(rec.tool_calls)) {
      for (const rawTc of rec.tool_calls) {
        const tc = asRecord(rawTc)
        if (!tc) continue
        const name = typeof tc.name === 'string' ? tc.name.trim() : ''
        const args = unwrapAgyArgsObject(tc.args)
        if (name === 'invoke_subagent') {
          pendingInvokes.push({
            role: readStr(args, ['Role', 'role']),
            typeName: readStr(args, ['TypeName', 'typeName']),
            model: readStr(args, ['Model', 'model']),
            workspace: readStr(args, ['Workspace', 'workspace']),
            prompt: readStr(args, ['Prompt', 'prompt']),
            startedAt: ts
          })
        } else if (name === 'send_message') {
          const recipient = readStr(args, ['Recipient', 'recipient'])
          if (recipient) {
            const prev = lastParentMessageToChild.get(recipient) ?? 0
            if (ts >= prev) lastParentMessageToChild.set(recipient, ts)
          }
        } else if (name === 'manage_subagents') {
          const action = readStr(args, ['Action', 'action'])
          if (action === 'kill_all') {
            killedAllAt = Math.max(killedAllAt ?? 0, ts)
          } else if (action === 'kill' && Array.isArray(args.ConversationIds)) {
            for (const cid of args.ConversationIds) {
              if (typeof cid === 'string' && cid.trim()) {
                const prev = killedAtByChild.get(cid.trim()) ?? 0
                if (ts >= prev) killedAtByChild.set(cid.trim(), ts)
              }
            }
          }
        }
      }
      continue
    }

    if (type === 'GENERIC' && typeof rec.content === 'string') {
      const created = extractCreatedSubagentPayload(rec.content)
      if (created) {
        const invokeMeta = pendingInvokes.shift()
        spawns.push({
          conversationId: created.conversationId,
          logPath: created.logAbsoluteUri ? tryFileUriToPath(created.logAbsoluteUri) : null,
          role: invokeMeta?.role,
          typeName: invokeMeta?.typeName,
          model: invokeMeta?.model,
          workspace: created.workspace ?? invokeMeta?.workspace,
          prompt: invokeMeta?.prompt,
          startedAt: invokeMeta?.startedAt ?? ts
        })
      }
      continue
    }

    if (type === 'SYSTEM_MESSAGE' && typeof rec.content === 'string') {
      const env = extractSystemMessageEnvelope(rec.content)
      if (env?.sender && SAFE_EXTERNAL_ID_RE.test(env.sender) && env.body) {
        const prev = lastChildReportToParent.get(env.sender)
        if (!prev || ts >= prev.timestamp) {
          lastChildReportToParent.set(env.sender, {
            timestamp: ts,
            content: clampText(env.body, MAX_TEXT_CHARS)
          })
        }
      }
    }
  }

  return {
    spawns,
    lastParentMessageToChild,
    lastChildReportToParent,
    killedAtByChild,
    killedAllAt
  }
}

export function parseAgyChildTranscriptLines(
  lines: string[],
  truncatedHead: boolean,
  fallbackNow: number
): ParsedAgyChildTranscript {
  const entries: SubagentTimelineEntry[] = []
  let truncatedEntries = truncatedHead
  let model: string | undefined
  let startedAt: number | null = null
  let updatedAt: number | null = null
  let stepCount = 0
  let toolCallCount = 0
  const usage: SubagentUsageSummary = {
    inputTokens: 0,
    cachedReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0
  }
  let finalReport: string | undefined
  let lastEntryType = ''
  let lastEntryStatus = ''
  let lastActivityLabel: string | undefined
  let promptFromSystem: string | undefined

  // FIFO queue of tool calls waiting for matching GENERIC output lines
  const pendingTools: Array<{ entry: SubagentTimelineEntry; tool: SubagentToolEntry }> = []

  const pushEntry = (entry: SubagentTimelineEntry): void => {
    if (entries.length >= MAX_TIMELINE_ENTRIES) {
      entries.shift()
      truncatedEntries = true
    }
    entries.push(entry)
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    let rec: Record<string, unknown> | null = null
    try {
      rec = asRecord(JSON.parse(lines[lineIdx]!))
    } catch {
      continue
    }
    if (!rec) continue

    const stepIndex = typeof rec.step_index === 'number' ? rec.step_index : lineIdx
    const type = typeof rec.type === 'string' ? rec.type : ''
    const status = typeof rec.status === 'string' ? rec.status : ''
    const ts = parseIsoTimestampMs(rec.created_at, fallbackNow)
    if (startedAt === null || ts < startedAt) startedAt = ts
    if (updatedAt === null || ts > updatedAt) updatedAt = ts

    if (type !== 'CHECKPOINT') {
      lastEntryType = type
      lastEntryStatus = status
    }

    if (type === 'SYSTEM_MESSAGE' && typeof rec.content === 'string') {
      const env = extractSystemMessageEnvelope(rec.content)
      if (env?.body) {
        const isFirstTask = !promptFromSystem
        if (isFirstTask) {
          promptFromSystem = env.body
        }
        stepCount += 1
        pushEntry({
          id: `step:${stepIndex}`,
          stepIndex,
          kind: isFirstTask ? 'task' : 'system',
          timestamp: ts,
          status: 'done',
          title: isFirstTask ? '收到分派任务' : '收到主 Agent 消息',
          text: clampText(env.body, MAX_TEXT_CHARS)
        })
      }
      continue
    }

    if (type === 'PLANNER_RESPONSE') {
      // Any still-pending tool calls from an earlier planner step are now settled
      for (const p of pendingTools) {
        if (p.tool.status === 'running') p.tool.status = 'done'
        if (p.entry.status === 'running') p.entry.status = 'done'
      }
      pendingTools.length = 0

      if (typeof rec.model === 'string' && rec.model.trim()) {
        model = rec.model.trim()
      }

      const inTok = toNum(rec.input_tokens)
      const cacheTok = toNum(rec.cache_read_tokens)
      const outTok = toNum(rec.output_tokens)
      const stepTotal = inTok + cacheTok + outTok
      usage.inputTokens += inTok
      usage.cachedReadTokens += cacheTok
      usage.outputTokens += outTok
      usage.totalTokens += stepTotal

      const thinking =
        typeof rec.thinking === 'string' && rec.thinking.trim()
          ? clampText(rec.thinking.trim(), MAX_THINKING_CHARS)
          : undefined
      const content =
        typeof rec.content === 'string' && rec.content.trim()
          ? clampText(rec.content.trim(), MAX_TEXT_CHARS)
          : undefined

      const rawTools = Array.isArray(rec.tool_calls) ? rec.tool_calls : []
      const stepToolCalls: SubagentToolEntry[] = []
      let reportTextFromSendMessage: string | undefined

      for (let tIdx = 0; tIdx < rawTools.length; tIdx++) {
        const rawTc = asRecord(rawTools[tIdx])
        if (!rawTc) continue
        const tcName = typeof rawTc.name === 'string' ? rawTc.name.trim() : 'tool'
        const unwrappedArgs = unwrapAgyArgsObject(rawTc.args)
        const argsPreview = clampText(JSON.stringify(unwrappedArgs), MAX_TOOL_ARGS_CHARS)

        if (tcName === 'send_message') {
          const msgBody = readStr(unwrappedArgs, ['Message', 'message'])
          if (msgBody) {
            reportTextFromSendMessage = clampText(msgBody, MAX_TEXT_CHARS)
            finalReport = reportTextFromSendMessage
          }
        }

        const toolEntry: SubagentToolEntry = {
          callId: `step:${stepIndex}:tc:${tIdx}`,
          name: tcName,
          argsPreview,
          status: 'running'
        }
        stepToolCalls.push(toolEntry)
        toolCallCount += 1
        lastActivityLabel = summarizeSingleToolActivity(tcName, unwrappedArgs)
      }

      if (thinking && stepToolCalls.length === 0 && !content) {
        const lastLine = thinking.split(/\r?\n/).filter((l) => l.trim()).pop()?.trim()
        if (lastLine) lastActivityLabel = clampText(`思考：${lastLine}`, 96)
      }
      if (content && stepToolCalls.length === 0) {
        if (!finalReport) finalReport = content
        lastActivityLabel = clampText(content.replace(/\s+/g, ' '), 96)
      }

      const isStepRunning =
        status !== 'DONE' && status !== 'ERROR' && status !== 'FAILED'
          ? true
          : stepToolCalls.length > 0
      const entryStatus: 'running' | 'done' | 'error' =
        status === 'ERROR' || status === 'FAILED'
          ? 'error'
          : isStepRunning
            ? 'running'
            : 'done'

      if (thinking || content || stepToolCalls.length > 0) {
        stepCount += 1
        const entry: SubagentTimelineEntry = {
          id: `step:${stepIndex}`,
          stepIndex,
          kind: stepToolCalls.length === 0 && content ? 'message' : 'step',
          timestamp: ts,
          status: entryStatus,
          model,
          thinking,
          text: content,
          toolCalls: stepToolCalls.length > 0 ? stepToolCalls : undefined,
          tokens:
            stepTotal > 0
              ? {
                  inputTokens: inTok,
                  cachedReadTokens: cacheTok,
                  outputTokens: outTok,
                  totalTokens: stepTotal
                }
              : undefined
        }
        pushEntry(entry)
        for (const tool of stepToolCalls) {
          pendingTools.push({ entry, tool })
        }
      }

      if (reportTextFromSendMessage) {
        pushEntry({
          id: `step:${stepIndex}:report`,
          stepIndex,
          kind: 'report',
          timestamp: ts,
          status: 'done',
          title: '汇报给主 Agent',
          text: reportTextFromSendMessage
        })
      }
      continue
    }

    if (type === 'GENERIC' && typeof rec.content === 'string') {
      const cleaned = stripGenericTimestampsHeader(rec.content)
      const isErr = status === 'ERROR' || status === 'FAILED' || detectGenericToolOutputError(cleaned)
      const pending = pendingTools.shift()
      if (pending) {
        pending.tool.outputPreview = cleaned ? clampText(cleaned, MAX_TOOL_OUTPUT_CHARS) : undefined
        pending.tool.status = isErr ? 'error' : 'done'
        const allSettled =
          pending.entry.toolCalls?.every((tc) => tc.status !== 'running') ?? true
        if (allSettled) {
          pending.entry.status = pending.entry.toolCalls?.some((tc) => tc.status === 'error')
            ? 'error'
            : 'done'
        }
        lastActivityLabel = '正在分析工具输出…'
      }
      continue
    }

    if (type === 'ERROR' && typeof rec.content === 'string') {
      stepCount += 1
      const errText = clampText(rec.content.trim(), MAX_TEXT_CHARS)
      lastActivityLabel = clampText(errText.replace(/\s+/g, ' '), 96)
      pushEntry({
        id: `step:${stepIndex}`,
        stepIndex,
        kind: 'error',
        timestamp: ts,
        status: 'error',
        title: '执行错误',
        text: errText
      })
    }
  }

  return {
    model,
    startedAt,
    updatedAt,
    entries,
    truncatedEntries,
    stepCount,
    toolCallCount,
    usage,
    finalReport,
    lastEntryType,
    lastEntryStatus,
    hasPendingToolCalls: pendingTools.length > 0,
    lastActivityLabel,
    promptFromSystem
  }
}

function determineAgySubagentStatus(args: {
  spawnStartedAt: number
  child: ParsedAgyChildTranscript | null
  childMtimeMs: number | null
  killedAt: number | null
  lastParentMsgAt: number | null
  childReportTimestamp: number | null
  isSessionRunning: boolean
  now: number
}): SubagentStatus {
  const {
    spawnStartedAt,
    child,
    childMtimeMs,
    killedAt,
    lastParentMsgAt,
    childReportTimestamp,
    isSessionRunning,
    now
  } = args

  if (killedAt !== null && killedAt >= spawnStartedAt && (!lastParentMsgAt || killedAt >= lastParentMsgAt)) {
    return 'interrupted'
  }

  if (!child) {
    if (childReportTimestamp !== null) return 'completed'
    return isSessionRunning || now - spawnStartedAt < STALE_RUNNING_THRESHOLD_MS
      ? 'starting'
      : 'interrupted'
  }

  const lastStatusUpper = child.lastEntryStatus.toUpperCase()
  if (child.lastEntryType === 'ERROR' || lastStatusUpper === 'ERROR' || lastStatusUpper === 'FAILED') {
    return 'error'
  }

  const hasNewerParentPrompt =
    lastParentMsgAt !== null &&
    childReportTimestamp !== null &&
    lastParentMsgAt > childReportTimestamp + 500

  // If child finished a PLANNER_RESPONSE with no pending tool calls:
  if (
    child.lastEntryType === 'PLANNER_RESPONSE' &&
    lastStatusUpper === 'DONE' &&
    !child.hasPendingToolCalls
  ) {
    if (hasNewerParentPrompt && (isSessionRunning || (childMtimeMs !== null && now - childMtimeMs < STALE_RUNNING_THRESHOLD_MS))) {
      return 'running'
    }
    return 'completed'
  }

  // If parent already received a report after the latest parent message and child has no active tool calls:
  if (
    childReportTimestamp !== null &&
    !hasNewerParentPrompt &&
    !child.hasPendingToolCalls &&
    (!child.updatedAt || child.updatedAt <= childReportTimestamp + 2000)
  ) {
    return 'completed'
  }

  // Otherwise child appears mid-step (waiting on model or tool execution)
  const recentlyUpdated =
    childMtimeMs !== null && now - childMtimeMs < STALE_RUNNING_THRESHOLD_MS
  if (isSessionRunning || recentlyUpdated) {
    return 'running'
  }
  return child.finalReport ? 'completed' : 'interrupted'
}
