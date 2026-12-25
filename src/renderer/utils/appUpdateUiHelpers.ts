import type {
  AppInstallKind,
  AppUpdateCheckResult,
  AppUpdateDownloadState
} from '@shared/types'

export function formatInstallKindSummary(kind: AppInstallKind): string {
  if (kind === 'nsis') return 'Windows 安装版（静默覆盖并自动重启）'
  if (kind === 'portable') return 'Windows 便携版（原地替换当前程序并自动重启）'
  if (kind === 'dev') return '开发模式（请前往 GitHub 手动下载）'
  return '当前平台暂仅支持手动下载'
}

export function computeDownloadPercent(state: AppUpdateDownloadState | null): number | null {
  if (!state) return null
  if (state.phase === 'verifying' || state.phase === 'ready' || state.phase === 'installing') {
    return 100
  }
  if (state.totalBytes && state.totalBytes > 0) {
    return Math.max(0, Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100)))
  }
  return null
}

export function isDownloadMatchingRelease(
  download: AppUpdateDownloadState | null,
  release: AppUpdateCheckResult | null
): boolean {
  if (!download) return false
  const latestVersion = release?.latestVersion ?? null
  return !latestVersion || !download.targetVersion || download.targetVersion === latestVersion
}

export function countActiveSessionsForUpdate(params: {
  sessions: ReadonlyArray<{ id: string; status: string }>
  sendingBySession: Record<string, boolean>
  approvalsBySession: Record<string, ReadonlyArray<unknown> | undefined>
}): number {
  const activeIds = new Set<string>()
  for (const session of params.sessions) {
    if (session.status === 'running' || session.status === 'waiting-approval') {
      activeIds.add(session.id)
    }
  }
  for (const [sessionId, sending] of Object.entries(params.sendingBySession)) {
    if (sending) activeIds.add(sessionId)
  }
  for (const [sessionId, approvals] of Object.entries(params.approvalsBySession)) {
    if (approvals && approvals.length > 0) activeIds.add(sessionId)
  }
  return activeIds.size
}

export const APP_UPDATE_STARTUP_DELAY_MS = 15_000
export const APP_UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000
export const APP_UPDATE_FOCUS_DEBOUNCE_MS = 10_000

export interface AppUpdateSchedulerEventSource {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

export interface AppUpdateSchedulerOptions {
  mode: 'auto' | 'refresh-only'
  initialDelayMs?: number
  pollIntervalMs?: number
  focusDebounceMs?: number
  onAutoCheck: (options: { force: boolean }) => void
  onRefreshStatus: () => void
  shouldForceOnOnline?: () => boolean
  isDocumentVisible?: () => boolean
  now?: () => number
  windowTarget?: AppUpdateSchedulerEventSource | null
  documentTarget?: AppUpdateSchedulerEventSource | null
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void
}

/**
 * Keeps long-running desktop windows checking for GitHub Releases periodically
 * and on focus/visibility/online transitions, while delegating actual network
 * throttling (cooldown + error backoff + in-flight coalescing) to AppUpdateService.
 */
export function startAppUpdateAutoCheckScheduler(options: AppUpdateSchedulerOptions): () => void {
  const initialDelayMs = options.initialDelayMs ?? APP_UPDATE_STARTUP_DELAY_MS
  const pollIntervalMs = options.pollIntervalMs ?? APP_UPDATE_POLL_INTERVAL_MS
  const focusDebounceMs = options.focusDebounceMs ?? APP_UPDATE_FOCUS_DEBOUNCE_MS
  const nowFn = options.now ?? (() => Date.now())
  const winTarget =
    options.windowTarget !== undefined
      ? options.windowTarget
      : typeof window !== 'undefined'
        ? window
        : null
  const docTarget =
    options.documentTarget !== undefined
      ? options.documentTarget
      : typeof document !== 'undefined'
        ? document
        : null
  const isVisible =
    options.isDocumentVisible ??
    (() => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'))
  const scheduleTimeout =
    options.setTimeoutFn ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms))
  const cancelTimeout =
    options.clearTimeoutFn ?? ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id))
  const scheduleInterval =
    options.setIntervalFn ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms))
  const cancelInterval =
    options.clearIntervalFn ??
    ((id: ReturnType<typeof setInterval>) => globalThis.clearInterval(id))

  let disposed = false
  let lastTriggerAt = -Infinity
  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null

  const trigger = (kind: 'auto' | 'refresh', force = false, respectDebounce = false) => {
    if (disposed) return
    const currentNow = nowFn()
    if (respectDebounce && currentNow - lastTriggerAt < focusDebounceMs) {
      return
    }
    lastTriggerAt = currentNow
    if (kind === 'auto') {
      options.onAutoCheck({ force })
    } else {
      options.onRefreshStatus()
    }
  }

  const handleFocus = () => {
    trigger(options.mode === 'auto' ? 'auto' : 'refresh', false, true)
  }

  const handleVisibilityChange = () => {
    if (!isVisible()) return
    trigger(options.mode === 'auto' ? 'auto' : 'refresh', false, true)
  }

  const handleOnline = () => {
    if (options.mode !== 'auto') return
    const force = Boolean(options.shouldForceOnOnline?.())
    trigger('auto', force, false)
  }

  if (options.mode === 'auto') {
    initialTimer = scheduleTimeout(() => {
      initialTimer = null
      trigger('auto', false, false)
    }, Math.max(0, initialDelayMs))
    pollTimer = scheduleInterval(() => {
      trigger('auto', false, false)
    }, pollIntervalMs)
  }

  winTarget?.addEventListener('focus', handleFocus)
  docTarget?.addEventListener('visibilitychange', handleVisibilityChange)
  if (options.mode === 'auto') {
    winTarget?.addEventListener('online', handleOnline)
  }

  return () => {
    disposed = true
    if (initialTimer !== null) {
      cancelTimeout(initialTimer)
      initialTimer = null
    }
    if (pollTimer !== null) {
      cancelInterval(pollTimer)
      pollTimer = null
    }
    winTarget?.removeEventListener('focus', handleFocus)
    docTarget?.removeEventListener('visibilitychange', handleVisibilityChange)
    if (options.mode === 'auto') {
      winTarget?.removeEventListener('online', handleOnline)
    }
  }
}
