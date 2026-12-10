import type { UnifiedEvent } from '@shared/events'
import type { TurnWatchdogSettings } from '@shared/types'
import {
  DEFAULT_WATCHDOG_SETTINGS,
  WATCHDOG_MAX_THRESHOLD_SECONDS,
  WATCHDOG_MIN_THRESHOLD_SECONDS
} from '../config/SettingsStore'

export interface TurnWatchdogState {
  sessionId: string
  startedAt: number
  lastActivityAt: number
  lastActivityLabel: string
  pausedForApproval: boolean
  stalledSince: number | null
  activeToolCount: number
}

export interface TurnStallPayload {
  sessionId: string
  stalledSince: number
  silentMs: number
  lastActivityAt: number
  lastActivityLabel: string
  activeToolCount: number
}

export interface TurnWatchdogOptions {
  getConfig: () => TurnWatchdogSettings
  onStall: (payload: TurnStallPayload) => void
  checkIntervalMs?: number
  now?: () => number
}

interface WatchdogEntry {
  startedAt: number
  lastActivityAt: number
  lastActivityLabel: string
  pausedForApproval: boolean
  stalledSince: number | null
  stallNotified: boolean
  activeTools: Map<string, string>
}

const DEFAULT_CHECK_INTERVAL_MS = 1000
const MAX_TOOL_LABEL_CHARS = 48
export const WATCHDOG_ACTIVE_TOOL_MIN_THRESHOLD_SECONDS = 300
export const WATCHDOG_ACTIVE_TOOL_MAX_THRESHOLD_SECONDS = 900
export const WATCHDOG_ACTIVE_TOOL_MULTIPLIER = 3

function formatShortToolName(name: string): string {
  const cleanName = name.replace(/\s+/g, ' ').trim()
  if (!cleanName) return '工具'
  return cleanName.length > MAX_TOOL_LABEL_CHARS
    ? `${cleanName.slice(0, MAX_TOOL_LABEL_CHARS - 1)}…`
    : cleanName
}

export function formatWatchdogActivityLabel(event: UnifiedEvent): string | null {
  switch (event.type) {
    case 'turn.started':
      return '正在启动回合'
    case 'turn.steered':
      return '已注入运行中补充指令'
    case 'thinking.delta':
      return '正在思考'
    case 'text.delta':
      return '正在生成回复'
    case 'focus.updated': {
      const cleanFocus = event.focus.replace(/\s+/g, ' ').trim()
      if (!cleanFocus) return null
      return cleanFocus.length > MAX_TOOL_LABEL_CHARS
        ? `${cleanFocus.slice(0, MAX_TOOL_LABEL_CHARS - 1)}…`
        : cleanFocus
    }
    case 'steps.updated': {
      const active = event.steps.find((s) => s.status === 'in_progress')
      if (active?.title.trim()) {
        const cleanTitle = active.title.replace(/\s+/g, ' ').trim()
        const shortTitle =
          cleanTitle.length > MAX_TOOL_LABEL_CHARS
            ? `${cleanTitle.slice(0, MAX_TOOL_LABEL_CHARS - 1)}…`
            : cleanTitle
        return `推进步骤：${shortTitle}`
      }
      const doneCount = event.steps.filter((s) => s.status === 'done').length
      return `更新步骤（${doneCount}/${event.steps.length}）`
    }
    case 'questions.updated': {
      return event.questions.length > 1
        ? `等待确认 ${event.questions.length} 个问题`
        : '等待确认问题'
    }
    case 'tool.call': {
      const shortName = formatShortToolName(event.name)
      return event.status === 'running' ? `执行工具 ${shortName}` : `工具完成 ${shortName}`
    }
    case 'usage.updated':
      return '更新上下文用量'
    default:
      return null
  }
}

/**
 * Pure Node.js streaming heartbeat watchdog for active agent turns.
 * - Tracks per-session `lastActivityAt`, `lastActivityLabel`, `pausedForApproval`, and active running tools.
 * - Pauses silently during pending approvals and resumes cleanly once approvals clear.
 * - Automatically relaxes silence threshold while tool calls are actively running so long silent
 *   commands (builds/packaging/tests) do not trigger false-positive stall banners.
 * - Fires a non-fatal `onStall` callback at most once per silent period until new activity,
 *   manual timer reset, or turn completion/abort.
 */
export class TurnWatchdog {
  private readonly entries = new Map<string, WatchdogEntry>()
  private readonly checkIntervalMs: number
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: TurnWatchdogOptions) {
    this.checkIntervalMs = Math.max(50, Math.floor(options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS))
    this.now = options.now ?? (() => Date.now())
  }

  startTurn(sessionId: string, label = '正在启动回合'): void {
    const ts = this.now()
    this.entries.set(sessionId, {
      startedAt: ts,
      lastActivityAt: ts,
      lastActivityLabel: label,
      pausedForApproval: false,
      stalledSince: null,
      stallNotified: false,
      activeTools: new Map()
    })
    this.ensureTimer()
  }

  recordEvent(sessionId: string, event: UnifiedEvent): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    if (event.type === 'tool.call') {
      const callId = typeof event.callId === 'string' && event.callId.trim() ? event.callId.trim() : null
      const shortName = formatShortToolName(event.name)
      if (event.status === 'running') {
        if (callId) {
          entry.activeTools.delete(callId)
          entry.activeTools.set(callId, shortName)
        }
      } else if (callId) {
        entry.activeTools.delete(callId)
      }
      return this.recordActivity(sessionId, formatWatchdogActivityLabel(event) ?? undefined)
    }
    if (event.type === 'usage.updated') {
      // Usage telemetry proves the underlying stream is alive, but should not overwrite a
      // meaningful activity label (such as an active tool call or streaming response).
      const fallbackLabel = entry.lastActivityLabel.trim() ? undefined : '更新上下文用量'
      return this.recordActivity(sessionId, fallbackLabel)
    }
    const label = formatWatchdogActivityLabel(event)
    if (!label) return false
    return this.recordActivity(sessionId, label)
  }

  recordActivity(sessionId: string, label?: string): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    const wasStalled = entry.stalledSince !== null || entry.stallNotified
    entry.lastActivityAt = this.now()
    if (label && label.trim()) {
      entry.lastActivityLabel = label.trim()
    }
    entry.stalledSince = null
    entry.stallNotified = false
    return wasStalled
  }

  pauseForApproval(sessionId: string, label = '等待人工审批'): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    entry.pausedForApproval = true
    entry.stalledSince = null
    entry.stallNotified = false
    entry.lastActivityLabel = label
  }

  resumeFromApproval(sessionId: string, label = '审批已处理，等待继续响应'): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    entry.pausedForApproval = false
    entry.lastActivityAt = this.now()
    entry.lastActivityLabel = label
    entry.stalledSince = null
    entry.stallNotified = false
  }

  resetTimer(sessionId: string): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    entry.lastActivityAt = this.now()
    entry.stalledSince = null
    entry.stallNotified = false
    return true
  }

  endTurn(sessionId: string): void {
    this.entries.delete(sessionId)
    if (this.entries.size === 0) {
      this.stopTimer()
    }
  }

  syncConfig(): void {
    const cfg = this.resolveConfig()
    if (!cfg.enabled) {
      for (const entry of this.entries.values()) {
        entry.stalledSince = null
        entry.stallNotified = false
      }
    }
  }

  getState(sessionId: string): TurnWatchdogState | null {
    const entry = this.entries.get(sessionId)
    if (!entry) return null
    return {
      sessionId,
      startedAt: entry.startedAt,
      lastActivityAt: entry.lastActivityAt,
      lastActivityLabel: this.resolveEffectiveActivityLabel(entry),
      pausedForApproval: entry.pausedForApproval,
      stalledSince: entry.stalledSince,
      activeToolCount: entry.activeTools.size
    }
  }

  getTrackedCount(): number {
    return this.entries.size
  }

  checkAll(): void {
    if (this.entries.size === 0) {
      this.stopTimer()
      return
    }
    const cfg = this.resolveConfig()
    if (!cfg.enabled) {
      return
    }
    const currentTs = this.now()

    for (const [sessionId, entry] of this.entries.entries()) {
      if (entry.pausedForApproval || entry.stallNotified) {
        continue
      }
      const thresholdMs = this.resolveThresholdMs(cfg, entry)
      const silentMs = Math.max(0, currentTs - entry.lastActivityAt)
      if (silentMs >= thresholdMs) {
        entry.stalledSince = entry.lastActivityAt
        entry.stallNotified = true
        this.options.onStall({
          sessionId,
          stalledSince: entry.stalledSince,
          silentMs,
          lastActivityAt: entry.lastActivityAt,
          lastActivityLabel: this.resolveEffectiveActivityLabel(entry),
          activeToolCount: entry.activeTools.size
        })
      }
    }
  }

  dispose(): void {
    this.entries.clear()
    this.stopTimer()
  }

  private resolveThresholdMs(cfg: TurnWatchdogSettings, entry: WatchdogEntry): number {
    if (entry.activeTools.size === 0) {
      return cfg.stallThresholdSeconds * 1000
    }
    const scaledSeconds = Math.max(
      cfg.stallThresholdSeconds * WATCHDOG_ACTIVE_TOOL_MULTIPLIER,
      WATCHDOG_ACTIVE_TOOL_MIN_THRESHOLD_SECONDS
    )
    const boundedSeconds = Math.min(
      Math.max(cfg.stallThresholdSeconds, WATCHDOG_ACTIVE_TOOL_MAX_THRESHOLD_SECONDS),
      scaledSeconds
    )
    return boundedSeconds * 1000
  }

  private resolveEffectiveActivityLabel(entry: WatchdogEntry): string {
    if (entry.activeTools.size === 0 || entry.pausedForApproval) {
      return entry.lastActivityLabel
    }
    let latestToolName = '工具'
    for (const name of entry.activeTools.values()) {
      latestToolName = name
    }
    return entry.activeTools.size > 1
      ? `执行工具 ${latestToolName} 等 ${entry.activeTools.size} 项`
      : `执行工具 ${latestToolName}`
  }

  private resolveConfig(): TurnWatchdogSettings {
    const raw = this.options.getConfig()
    const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_WATCHDOG_SETTINGS.enabled
    const seconds =
      typeof raw?.stallThresholdSeconds === 'number' && Number.isFinite(raw.stallThresholdSeconds)
        ? Math.min(
            WATCHDOG_MAX_THRESHOLD_SECONDS,
            Math.max(WATCHDOG_MIN_THRESHOLD_SECONDS, Math.round(raw.stallThresholdSeconds))
          )
        : DEFAULT_WATCHDOG_SETTINGS.stallThresholdSeconds
    return { enabled, stallThresholdSeconds: seconds }
  }

  private ensureTimer(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      this.checkAll()
    }, this.checkIntervalMs)
    if (typeof this.timer === 'object' && this.timer !== null && 'unref' in this.timer) {
      ;(this.timer as NodeJS.Timeout).unref()
    }
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
