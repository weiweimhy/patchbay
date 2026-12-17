import crypto from 'node:crypto'
import {
  DEFAULT_DESKTOP_GUARD,
  sanitizeDesktopGuardSettings
} from '@core/config/SettingsStore'
import type { EventEnvelope } from '@shared/events'
import type { RemoteDeviceKind, RemoteDeviceSecurityEvent } from '@shared/gateway'
import type { DesktopNotificationKind } from '@shared/ipc'
import type { DesktopNotificationSettings, PatchbaySettings } from '@shared/types'

export interface NotificationSessionContext {
  sessionTitle: string
  projectId: string | null
  projectName: string | null
}

export interface DesktopNotificationOptions {
  id?: string
  title: string
  body: string
  silent: boolean
}

export interface NotificationLike {
  on(event: 'click' | 'close' | 'failed', listener: () => void): void
  show(): void
  close?(): void
}

export interface DesktopNotificationServiceDeps {
  getSettings: () => PatchbaySettings
  isAppFocused: () => boolean
  /**
   * Optional fine-grained focus check: returns true only when a visible, focused window
   * is actively displaying the target session. Falls back to `isAppFocused()` when omitted.
   */
  isSessionFocused?: (sessionId: string) => boolean
  getSessionContext: (sessionId: string) => NotificationSessionContext | null
  isNotificationSupported: () => boolean
  createNotification: (options: DesktopNotificationOptions) => NotificationLike
  onNotificationClicked: (payload: {
    sessionId: string
    projectId: string | null
    kind: DesktopNotificationKind
  }) => void
  onSecurityNotificationClicked?: (event: RemoteDeviceSecurityEvent) => void
  onPlaySound?: (payload: { sessionId: string; kind: DesktopNotificationKind }) => void
  debounceMs?: number
  now?: () => number
}

const DEFAULT_DEBOUNCE_MS = 3000
const MAX_BODY_CHARS = 140
const MAX_SEEN_APPROVAL_IDS = 512
const MAX_SEEN_SECURITY_IDS = 512
const ABORTED_STOP_REASONS = new Set(['aborted', 'cancelled', 'canceled', 'interrupted', 'force-stopped'])
const REMOTE_DEVICE_KIND_LABELS: Record<RemoteDeviceKind, string> = {
  'mobile-pwa': '手机 PWA',
  'mobile-android': 'Android 客户端',
  'remote-desktop': '副机桌面端'
}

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
 * Builds a deterministic, Windows-safe Toast Tag (<= 64 ASCII chars) per approval request
 * so concurrent approvals never collide or overwrite each other in Action Center.
 */
function buildApprovalNotificationTag(sessionId: string, requestId: string): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${sessionId}:${requestId}`)
    .digest('hex')
    .slice(0, 24)
  return `pb-apr-${hash}`
}

function buildSecurityNotificationTag(deviceId: string, kind: RemoteDeviceSecurityEvent['kind']): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${deviceId}:${kind}`)
    .digest('hex')
    .slice(0, 24)
  return `pb-sec-${hash}`
}

function sanitizeSecurityLabel(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return fallback
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned
}

/**
 * Filters PatchbayCore session events into native OS desktop notifications:
 * - Every distinct `approval.request` (by requestId) notifies independently (never throttled by 3s debounce).
 * - `turn.completed` and fatal `error` keep per-(sessionId, kind) 3s debounce to avoid flooding.
 * - Notifications are suppressed only when the user is actively focused on the target session
 *   (or focused anywhere in the app if `isSessionFocused` is not supplied).
 */
export class DesktopNotificationService {
  private readonly debounceMs: number
  private readonly now: () => number
  private readonly lastSentByKey = new Map<string, number>()
  private readonly seenApprovalKeys = new Map<string, number>()
  private readonly seenSecurityKeys = new Map<string, number>()
  private readonly activeNotifications = new Set<NotificationLike>()
  private readonly activeApprovalNotifications = new Map<string, NotificationLike>()

  constructor(private readonly deps: DesktopNotificationServiceDeps) {
    this.debounceMs = Math.max(0, deps.debounceMs ?? DEFAULT_DEBOUNCE_MS)
    this.now = deps.now ?? (() => Date.now())
  }

  getNotificationSettings(): DesktopNotificationSettings {
    return sanitizeDesktopGuardSettings(this.deps.getSettings().desktop ?? DEFAULT_DESKTOP_GUARD)
      .notifications
  }

  handleEnvelope(envelope: EventEnvelope): boolean {
    if (envelope.event.type === 'approval.resolved') {
      this.dismissApprovalNotification(envelope.sessionId, envelope.event.requestId)
      return false
    }

    const resolved = this.classifyEvent(envelope)
    if (!resolved) return false

    const cfg = this.getNotificationSettings()
    if (!cfg.enabled || cfg.dnd) return false

    if (resolved.kind === 'approval' && !cfg.onApproval) return false
    if (resolved.kind === 'completed' && !cfg.onCompleted) return false
    if (resolved.kind === 'error' && !cfg.onError) return false

    const focusedOnTarget = this.deps.isSessionFocused
      ? this.deps.isSessionFocused(envelope.sessionId)
      : this.deps.isAppFocused()
    if (focusedOnTarget) {
      return false
    }

    const currentNow = this.now()
    const approvalKey =
      resolved.kind === 'approval' && resolved.approvalRequestId
        ? `${envelope.sessionId}:${resolved.approvalRequestId}`
        : null

    if (approvalKey) {
      // Deduplicate only the exact same approval requestId; never drop distinct approvals in a 3s window
      if (this.seenApprovalKeys.has(approvalKey)) {
        return false
      }
      this.seenApprovalKeys.set(approvalKey, currentNow)
      this.pruneSeenApprovalsIfNeeded()
    } else {
      const dedupeKey = `${envelope.sessionId}:${resolved.kind}`
      const prevSentAt = this.lastSentByKey.get(dedupeKey)
      if (prevSentAt !== undefined && currentNow - prevSentAt < this.debounceMs) {
        return false
      }
      this.lastSentByKey.set(dedupeKey, currentNow)
      this.pruneHistoryIfNeeded(currentNow)
    }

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
      const notificationOptions: DesktopNotificationOptions = {
        title,
        body,
        silent: true
      }
      if (resolved.kind === 'approval' && resolved.approvalRequestId) {
        notificationOptions.id = buildApprovalNotificationTag(
          envelope.sessionId,
          resolved.approvalRequestId
        )
      }
      const notification = this.deps.createNotification(notificationOptions)
      this.activeNotifications.add(notification)
      if (approvalKey) {
        this.activeApprovalNotifications.set(approvalKey, notification)
      }

      const release = (): void => {
        this.activeNotifications.delete(notification)
        if (approvalKey && this.activeApprovalNotifications.get(approvalKey) === notification) {
          this.activeApprovalNotifications.delete(approvalKey)
        }
      }

      notification.on('click', () => {
        release()
        this.deps.onNotificationClicked({
          sessionId: envelope.sessionId,
          projectId: ctx?.projectId ?? null,
          kind: resolved.kind
        })
      })
      notification.on('close', release)
      notification.on('failed', release)
      notification.show()
    }

    return true
  }

  /**
   * Dedicated security alert channel for newly paired or first-time connected remote devices.
   * Deliberately bypasses regular `cfg.dnd`, `cfg.enabled`, and window focus suppression so
   * unauthorized remote pairing/access is always surfaced on the host desktop unless the
   * user explicitly disables `remoteGateway.notifyOnNewDevice`.
   */
  handleRemoteSecurityEvent(event: RemoteDeviceSecurityEvent): boolean {
    const settings = this.deps.getSettings()
    if (settings.remoteGateway?.notifyOnNewDevice === false) {
      return false
    }

    const dedupeKey = `${event.deviceId}:${event.kind}`
    if (this.seenSecurityKeys.has(dedupeKey)) {
      return false
    }
    this.seenSecurityKeys.set(dedupeKey, this.now())
    while (this.seenSecurityKeys.size > MAX_SEEN_SECURITY_IDS) {
      const oldestKey = this.seenSecurityKeys.keys().next().value
      if (!oldestKey) break
      this.seenSecurityKeys.delete(oldestKey)
    }

    const safeName = sanitizeSecurityLabel(event.deviceName, '未命名设备')
    const kindLabel = REMOTE_DEVICE_KIND_LABELS[event.deviceKind]
    const sourceLabel = sanitizeSecurityLabel(event.remoteAddr ?? '', '未知来源')
    const title =
      event.kind === 'device.paired'
        ? `安全告警 · 新远端设备已配对`
        : `安全告警 · 新远端设备首次连入`
    const body = truncateBody(
      `设备「${safeName}」(${kindLabel}) 来自 ${sourceLabel}。若非本人操作，请立即在远程访问设置中吊销。`
    )

    const cfg = this.getNotificationSettings()
    if (cfg.soundEnabled) {
      this.deps.onPlaySound?.({
        sessionId: event.deviceId,
        kind: 'security'
      })
    }

    if (this.deps.isNotificationSupported()) {
      const notification = this.deps.createNotification({
        id: buildSecurityNotificationTag(event.deviceId, event.kind),
        title,
        body,
        silent: false
      })
      this.activeNotifications.add(notification)
      const release = (): void => {
        this.activeNotifications.delete(notification)
      }
      notification.on('click', () => {
        release()
        this.deps.onSecurityNotificationClicked?.(event)
      })
      notification.on('close', release)
      notification.on('failed', release)
      notification.show()
    }

    return true
  }

  clearDebounceHistory(): void {
    this.lastSentByKey.clear()
    this.seenApprovalKeys.clear()
    this.seenSecurityKeys.clear()
  }

  dispose(): void {
    for (const notification of [...this.activeNotifications]) {
      try {
        notification.close?.()
      } catch {
        // ignore
      }
    }
    this.activeNotifications.clear()
    this.activeApprovalNotifications.clear()
    this.lastSentByKey.clear()
    this.seenApprovalKeys.clear()
    this.seenSecurityKeys.clear()
  }

  private dismissApprovalNotification(sessionId: string, requestId: string): void {
    const key = `${sessionId}:${requestId}`
    const active = this.activeApprovalNotifications.get(key)
    if (!active) return
    this.activeApprovalNotifications.delete(key)
    this.activeNotifications.delete(active)
    try {
      active.close?.()
    } catch {
      // ignore close errors on already dismissed native notifications
    }
  }

  private classifyEvent(
    envelope: EventEnvelope
  ): { kind: DesktopNotificationKind; body: string; approvalRequestId?: string } | null {
    const ev = envelope.event
    if (ev.type === 'approval.request') {
      return {
        kind: 'approval',
        body: ev.summary || '有新的权限审批请求等待处理',
        approvalRequestId: ev.requestId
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

  private pruneSeenApprovalsIfNeeded(): void {
    while (this.seenApprovalKeys.size > MAX_SEEN_APPROVAL_IDS) {
      const oldestKey = this.seenApprovalKeys.keys().next().value
      if (!oldestKey) break
      this.seenApprovalKeys.delete(oldestKey)
    }
  }
}
