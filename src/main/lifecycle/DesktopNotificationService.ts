import {
  DEFAULT_DESKTOP_GUARD,
  sanitizeDesktopGuardSettings
} from '@core/config/SettingsStore'
import type { EventEnvelope } from '@shared/events'
import type { DesktopNotificationKind } from '@shared/ipc'
import type { DesktopNotificationSettings, PatchbaySettings } from '@shared/types'

export interface NotificationSessionContext {
  sessionTitle: string
  projectId: string | null
  projectName: string | null
}

export interface DesktopNotificationOptions {
  title: string
  body: string
  silent: boolean
}

export interface NotificationLike {
  on(event: 'click', listener: () => void): void
  show(): void
}

export interface DesktopNotificationServiceDeps {
  getSettings: () => PatchbaySettings
  isAppFocused: () => boolean
  getSessionContext: (sessionId: string) => NotificationSessionContext | null
  isNotificationSupported: () => boolean
  createNotification: (options: DesktopNotificationOptions) => NotificationLike
  onNotificationClicked: (payload: {
    sessionId: string
    projectId: string | null
    kind: DesktopNotificationKind
  }) => void
  onPlaySound?: (payload: { sessionId: string; kind: DesktopNotificationKind }) => void
  debounceMs?: number
  now?: () => number
}

const DEFAULT_DEBOUNCE_MS = 3000
const MAX_BODY_CHARS = 140
const ABORTED_STOP_REASONS = new Set(['aborted', 'cancelled', 'canceled', 'interrupted'])

function truncateBody(raw: string): string {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  if (compact.length <= MAX_BODY_CHARS) return compact
  return `${compact.slice(0, MAX_BODY_CHARS - 1)}…`
}

function formatContextPrefix(ctx: NotificationSessionContext | null): string {
  if (!ctx) return 'Patchbay'
  const title = ctx.sessionTitle.trim() || '未命名会话'
  if (ctx.projectName && ctx.projectName.trim()) {
    return `[${ctx.projectName.trim()}] ${title}`
  }
  return title
}

/**
 * Filters PatchbayCore session events into debounced native OS desktop notifications
 * only when the desktop app is unfocused/hidden and notification preferences allow.
 */
export class DesktopNotificationService {
  private readonly debounceMs: number
  private readonly now: () => number
  private readonly lastSentByKey = new Map<string, number>()

  constructor(private readonly deps: DesktopNotificationServiceDeps) {
    this.debounceMs = Math.max(0, deps.debounceMs ?? DEFAULT_DEBOUNCE_MS)
    this.now = deps.now ?? (() => Date.now())
  }

  getNotificationSettings(): DesktopNotificationSettings {
    return sanitizeDesktopGuardSettings(this.deps.getSettings().desktop ?? DEFAULT_DESKTOP_GUARD)
      .notifications
  }

  handleEnvelope(envelope: EventEnvelope): boolean {
    const resolved = this.classifyEvent(envelope)
    if (!resolved) return false

    const cfg = this.getNotificationSettings()
    if (!cfg.enabled || cfg.dnd) return false

    if (resolved.kind === 'approval' && !cfg.onApproval) return false
    if (resolved.kind === 'completed' && !cfg.onCompleted) return false
    if (resolved.kind === 'error' && !cfg.onError) return false

    if (this.deps.isAppFocused()) {
      return false
    }

    const dedupeKey = `${envelope.sessionId}:${resolved.kind}`
    const currentNow = this.now()
    const prevSentAt = this.lastSentByKey.get(dedupeKey)
    if (prevSentAt !== undefined && currentNow - prevSentAt < this.debounceMs) {
      return false
    }
    this.lastSentByKey.set(dedupeKey, currentNow)
    this.pruneHistoryIfNeeded(currentNow)

    const ctx = this.deps.getSessionContext(envelope.sessionId)
    const prefix = formatContextPrefix(ctx)
    const title =
      resolved.kind === 'approval'
        ? `等待审批 · ${prefix}`
        : resolved.kind === 'completed'
          ? `任务已完成 · ${prefix}`
          : `任务执行异常 · ${prefix}`

    const body = truncateBody(resolved.body) || '点击直达对应会话查看详情'

    if (cfg.soundEnabled) {
      this.deps.onPlaySound?.({
        sessionId: envelope.sessionId,
        kind: resolved.kind
      })
    }

    if (this.deps.isNotificationSupported()) {
      const notification = this.deps.createNotification({
        title,
        body,
        silent: true
      })
      notification.on('click', () => {
        this.deps.onNotificationClicked({
          sessionId: envelope.sessionId,
          projectId: ctx?.projectId ?? null,
          kind: resolved.kind
        })
      })
      notification.show()
    }

    return true
  }

  clearDebounceHistory(): void {
    this.lastSentByKey.clear()
  }

  dispose(): void {
    this.lastSentByKey.clear()
  }

  private classifyEvent(
    envelope: EventEnvelope
  ): { kind: DesktopNotificationKind; body: string } | null {
    const ev = envelope.event
    if (ev.type === 'approval.request') {
      return {
        kind: 'approval',
        body: ev.summary || '有新的权限审批请求等待处理'
      }
    }
    if (ev.type === 'turn.completed') {
      const reason = (ev.stopReason ?? '').trim().toLowerCase()
      if (ABORTED_STOP_REASONS.has(reason)) {
        return null
      }
      return {
        kind: 'completed',
        body: '回合执行完成，点击查看结果与改动'
      }
    }
    if (ev.type === 'error' && ev.fatal) {
      return {
        kind: 'error',
        body: ev.message || '会话执行发生致命错误'
      }
    }
    return null
  }

  private pruneHistoryIfNeeded(currentNow: number): void {
    if (this.lastSentByKey.size <= 512) return
    const cutoff = currentNow - Math.max(this.debounceMs * 2, 10_000)
    for (const [key, ts] of this.lastSentByKey.entries()) {
      if (ts < cutoff) {
        this.lastSentByKey.delete(key)
      }
    }
  }
}
