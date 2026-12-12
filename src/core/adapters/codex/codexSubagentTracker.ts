import { asRecord, asRecordOrNull, toNum } from '@shared/runtimeGuards'
import type {
  SubagentStatus,
  SubagentTimelineEntry,
  SubagentToolEntry
} from '@shared/types'
import { clampBoundedText, TOOL_ARGS_CORE_MAX_CHARS } from '../../utils/OutputRingBuffer'
import type { TrackedCodexSubagent } from './codexEventMappers'

export const MAX_TRACKED_CODEX_SUBAGENTS = 48
export const MAX_TRACKED_CODEX_SUBAGENT_ENTRIES = 160
export const MAX_CODEX_SUBAGENT_TEXT_CHARS = 8000

export interface CodexSubagentHost {
  subagents?: Map<string, TrackedCodexSubagent>
}

export interface TrackedSubagentPatch {
  callId?: string
  role?: string
  typeName?: string
  model?: string
  workspace?: string
  prompt?: string
  status?: SubagentStatus
  currentActivity?: string
  finalReport?: string
  rolloutPath?: string
  now?: number
}

export function appendCodexSubagentEntry(
  tracked: TrackedCodexSubagent,
  entry: SubagentTimelineEntry
): void {
  const existingIdx = tracked.entries.findIndex((e) => e.id === entry.id)
  if (existingIdx >= 0) {
    tracked.entries[existingIdx] = entry
    return
  }
  if (tracked.entries.length >= MAX_TRACKED_CODEX_SUBAGENT_ENTRIES) {
    tracked.entries.shift()
    tracked.truncatedEntries = true
  }
  tracked.entries.push(entry)
  tracked.stepCount = Math.max(tracked.stepCount, tracked.entries.length)
}

export function upsertTrackedCodexSubagent(
  host: CodexSubagentHost,
  threadId: string,
  patch?: TrackedSubagentPatch
): TrackedCodexSubagent {
  const map = (host.subagents ??= new Map<string, TrackedCodexSubagent>())
  const now = patch?.now ?? Date.now()
  let tracked = map.get(threadId)
  if (!tracked) {
    if (map.size >= MAX_TRACKED_CODEX_SUBAGENTS) {
      const oldestKey = map.keys().next().value
      if (oldestKey !== undefined) map.delete(oldestKey)
    }
    tracked = {
      id: threadId,
      callId: patch?.callId,
      role: patch?.role || `Subagent ${threadId.slice(0, 8)}`,
      typeName: patch?.typeName || 'codex-subagent',
      model: patch?.model,
      workspace: patch?.workspace,
      prompt: patch?.prompt ? clampBoundedText(patch.prompt, MAX_CODEX_SUBAGENT_TEXT_CHARS) : undefined,
      status: patch?.status ?? 'starting',
      startedAt: now,
      updatedAt: now,
      completedAt: null,
      currentActivity: patch?.currentActivity,
      stepCount: 0,
      toolCallCount: 0,
      entries: [],
      truncatedEntries: false,
      rolloutPath: patch?.rolloutPath
    }
    map.set(threadId, tracked)
    if (tracked.prompt) {
      appendCodexSubagentEntry(tracked, {
        id: `${threadId}:task`,
        stepIndex: 0,
        kind: 'task',
        timestamp: now,
        status: 'done',
        title: '分派任务',
        text: tracked.prompt
      })
    }
    return tracked
  }

  tracked.updatedAt = now
  if (patch?.callId && !tracked.callId) tracked.callId = patch.callId
  if (patch?.role && (!tracked.role || tracked.role.startsWith('Subagent '))) {
    tracked.role = patch.role
  }
  if (patch?.typeName && (!tracked.typeName || tracked.typeName === 'codex-subagent')) {
    tracked.typeName = patch.typeName
  }
  if (patch?.model) tracked.model = patch.model
  if (patch?.workspace) tracked.workspace = patch.workspace
  if (patch?.rolloutPath) tracked.rolloutPath = patch.rolloutPath
  if (patch?.prompt && !tracked.prompt) {
    tracked.prompt = clampBoundedText(patch.prompt, MAX_CODEX_SUBAGENT_TEXT_CHARS)
    if (!tracked.entries.some((e) => e.kind === 'task')) {
      appendCodexSubagentEntry(tracked, {
        id: `${threadId}:task`,
        stepIndex: 0,
        kind: 'task',
        timestamp: now,
        status: 'done',
        title: '分派任务',
        text: tracked.prompt
      })
    }
  }
  if (patch?.status) {
    tracked.status = patch.status
    if (patch.status === 'completed' || patch.status === 'error' || patch.status === 'interrupted') {
      tracked.completedAt = now
    } else if (patch.status === 'running' || patch.status === 'starting') {
      tracked.completedAt = null
    }
  }
  if (patch?.currentActivity !== undefined) {
    tracked.currentActivity = patch.currentActivity
  }
  if (patch?.finalReport) {
    tracked.finalReport = clampBoundedText(patch.finalReport, MAX_CODEX_SUBAGENT_TEXT_CHARS)
  }
  return tracked
}

export function applyCodexSubagentNotification(
  host: CodexSubagentHost,
  threadId: string,
  method: string,
  params: Record<string, unknown>
): void {
  const now = Date.now()
  const tracked = upsertTrackedCodexSubagent(host, threadId, { now })

  switch (method) {
    case 'turn/started': {
      tracked.status = 'running'
      tracked.completedAt = null
      tracked.activeMessageEntryId = undefined
      tracked.activeThinkingEntryId = undefined
      tracked.currentActivity = '正在思考与规划…'
      break
    }
    case 'turn/completed': {
      const turn = asRecord(params.turn)
      const stopReason = typeof turn.status === 'string' ? turn.status.toLowerCase() : 'completed'
      tracked.status =
        stopReason === 'failed' || stopReason === 'error'
          ? 'error'
          : stopReason === 'interrupted' || stopReason === 'cancelled' || stopReason === 'canceled'
            ? 'interrupted'
            : 'completed'
      tracked.completedAt = now
      tracked.activeMessageEntryId = undefined
      tracked.activeThinkingEntryId = undefined
      tracked.currentActivity =
        tracked.status === 'completed'
          ? '已完成'
          : tracked.status === 'error'
            ? '执行失败'
            : '已中断'
      break
    }
    case 'item/reasoning/textDelta':
    case 'item/reasoning/summaryTextDelta': {
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (!delta) break
      tracked.status = 'running'
      const itemId =
        typeof params.itemId === 'string' && params.itemId.trim()
          ? `think:${params.itemId.trim()}`
          : tracked.activeThinkingEntryId ?? `think:${now}`
      tracked.activeThinkingEntryId = itemId
      const existing = tracked.entries.find((e) => e.id === itemId)
      const merged = clampBoundedText(
        `${existing?.thinking ?? ''}${delta}`,
        MAX_CODEX_SUBAGENT_TEXT_CHARS
      )
      appendCodexSubagentEntry(tracked, {
        id: itemId,
        stepIndex: existing?.stepIndex ?? tracked.entries.length,
        kind: 'step',
        timestamp: existing?.timestamp ?? now,
        status: 'running',
        title: '思考过程',
        thinking: merged
      })
      const lastLine = merged.split(/\r?\n/).filter((l) => l.trim()).pop()?.trim()
      if (lastLine) {
        tracked.currentActivity = clampBoundedText(`思考：${lastLine}`, 100)
      }
      break
    }
    case 'item/agentMessage/delta': {
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (!delta) break
      tracked.status = 'running'
      const itemId =
        typeof params.itemId === 'string' && params.itemId.trim()
          ? `msg:${params.itemId.trim()}`
          : tracked.activeMessageEntryId ?? `msg:${now}`
      tracked.activeMessageEntryId = itemId
      const existing = tracked.entries.find((e) => e.id === itemId)
      const merged = clampBoundedText(
        `${existing?.text ?? ''}${delta}`,
        MAX_CODEX_SUBAGENT_TEXT_CHARS
      )
      appendCodexSubagentEntry(tracked, {
        id: itemId,
        stepIndex: existing?.stepIndex ?? tracked.entries.length,
        kind: 'message',
        timestamp: existing?.timestamp ?? now,
        status: 'running',
        title: '子 Agent 输出',
        text: merged
      })
      tracked.finalReport = merged
      tracked.currentActivity = '正在输出结论…'
      break
    }
    case 'item/started':
    case 'item/completed': {
      const item = asRecord(params.item)
      const itemType = String(item.type ?? '')
      const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `item:${now}`
      if (itemType === 'agentMessage') {
        const text = typeof item.text === 'string' ? item.text.trim() : ''
        if (text) {
          const entryId = `msg:${itemId}`
          const existing = tracked.entries.find((e) => e.id === entryId)
          appendCodexSubagentEntry(tracked, {
            id: entryId,
            stepIndex: existing?.stepIndex ?? tracked.entries.length,
            kind: 'message',
            timestamp: existing?.timestamp ?? now,
            status: method === 'item/completed' ? 'done' : 'running',
            title: '子 Agent 输出',
            text: clampBoundedText(text, MAX_CODEX_SUBAGENT_TEXT_CHARS)
          })
          tracked.finalReport = clampBoundedText(text, MAX_CODEX_SUBAGENT_TEXT_CHARS)
        }
        break
      }
      if (itemType === 'reasoning') {
        const summaryArr = Array.isArray(item.summary)
          ? item.summary.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : []
        const contentArr = Array.isArray(item.content)
          ? item.content.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : []
        const thought = [...summaryArr, ...contentArr].join('\n').trim()
        if (thought) {
          const entryId = `think:${itemId}`
          const existing = tracked.entries.find((e) => e.id === entryId)
          appendCodexSubagentEntry(tracked, {
            id: entryId,
            stepIndex: existing?.stepIndex ?? tracked.entries.length,
            kind: 'step',
            timestamp: existing?.timestamp ?? now,
            status: method === 'item/completed' ? 'done' : 'running',
            title: '思考过程',
            thinking: clampBoundedText(thought, MAX_CODEX_SUBAGENT_TEXT_CHARS)
          })
        }
        break
      }
      if (
        itemType === 'commandExecution' ||
        itemType === 'fileChange' ||
        itemType === 'mcpToolCall' ||
        itemType === 'webSearch'
      ) {
        const args = item.command ?? item.changes ?? item.arguments ?? item.query ?? itemType
        const output = [item.aggregatedOutput, item.aggregated_output, item.output].find(
          (v): v is string => typeof v === 'string'
        )
        const toolStatus: SubagentToolEntry['status'] =
          method === 'item/started'
            ? 'running'
            : String(item.status ?? '') === 'failed'
              ? 'error'
              : 'done'
        const argsPreview = clampBoundedText(
          typeof args === 'string' ? args : JSON.stringify(args) ?? '',
          TOOL_ARGS_CORE_MAX_CHARS
        )
        const outputPreview =
          output === undefined ? undefined : clampBoundedText(output, MAX_CODEX_SUBAGENT_TEXT_CHARS)
        const entryId = `tool:${itemId}`
        const existing = tracked.entries.find((e) => e.id === entryId)
        if (!existing) {
          tracked.toolCallCount += 1
        }
        appendCodexSubagentEntry(tracked, {
          id: entryId,
          stepIndex: existing?.stepIndex ?? tracked.entries.length,
          kind: 'step',
          timestamp: existing?.timestamp ?? now,
          status: toolStatus,
          toolCalls: [
            {
              callId: itemId,
              name: itemType === 'mcpToolCall' && typeof item.tool === 'string' ? item.tool : itemType,
              argsPreview,
              outputPreview,
              status: toolStatus
            }
          ]
        })
        tracked.status = 'running'
        const shortArgs = argsPreview.replace(/\s+/g, ' ').trim().slice(0, 72)
        tracked.currentActivity = shortArgs ? `${itemType}: ${shortArgs}` : `执行 ${itemType}`
      }
      break
    }
    case 'thread/tokenUsage/updated': {
      const tokenUsage = asRecordOrNull(asRecordOrNull(params)?.tokenUsage)
      const src = asRecordOrNull(tokenUsage?.total) ?? asRecordOrNull(tokenUsage?.last)
      if (src) {
        tracked.usage = {
          inputTokens: toNum(src.inputTokens),
          cachedReadTokens: toNum(src.cachedInputTokens),
          outputTokens: toNum(src.outputTokens),
          totalTokens: toNum(src.totalTokens)
        }
      }
      break
    }
    default:
      break
  }
}
