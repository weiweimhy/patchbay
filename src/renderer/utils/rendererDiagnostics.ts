export interface RendererLongTaskEvent {
  durationMs: number
  startTimeMs: number
  name: string
}

export interface RendererDiagnosticsOptions {
  /** Threshold in ms for reporting a renderer main-thread long task. Defaults to 250ms. */
  longTaskThresholdMs?: number
  /** Minimum interval in ms between console warnings to avoid log storms. Defaults to 10000ms. */
  warnThrottleMs?: number
  onLongTask?: (event: RendererLongTaskEvent) => void
}

interface DocumentLike {
  hidden?: boolean
  body?: {
    classList?: {
      toggle: (token: string, force?: boolean) => void
      remove: (token: string) => void
    }
  } | null
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
}

interface PerformanceObserverEntryLike {
  duration: number
  startTime: number
  name?: string
}

interface PerformanceObserverCtorLike {
  supportedEntryTypes?: readonly string[]
  new (callback: (list: { getEntries: () => PerformanceObserverEntryLike[] }) => void): {
    observe: (options: { entryTypes: string[] }) => void
    disconnect: () => void
  }
}

interface RendererGlobals {
  document?: DocumentLike
  PerformanceObserver?: PerformanceObserverCtorLike
}

export const DEFAULT_RENDERER_LONG_TASK_THRESHOLD_MS = 250
export const DEFAULT_RENDERER_WARN_THROTTLE_MS = 10_000

/**
 * Installs renderer-side performance safeguards:
 * 1. Toggles `body.app-window-hidden` on `visibilitychange` so Chromium pauses
 *    decorative infinite CSS animations while the window is hidden/minimized.
 * 2. Observes main-thread long tasks (>= 250ms) via PerformanceObserver so
 *    future renderer stalls leave actionable diagnostics instead of silent lag.
 */
export function startRendererPerformanceGuards(
  options?: RendererDiagnosticsOptions
): () => void {
  const cleanups: Array<() => void> = []
  const globals = globalThis as unknown as RendererGlobals
  const doc = globals.document

  if (doc) {
    const syncVisibilityClass = () => {
      doc.body?.classList?.toggle('app-window-hidden', Boolean(doc.hidden))
    }
    syncVisibilityClass()
    doc.addEventListener('visibilitychange', syncVisibilityClass)
    cleanups.push(() => {
      doc.removeEventListener('visibilitychange', syncVisibilityClass)
      doc.body?.classList?.remove('app-window-hidden')
    })
  }

  const thresholdMs = Math.max(
    50,
    options?.longTaskThresholdMs ?? DEFAULT_RENDERER_LONG_TASK_THRESHOLD_MS
  )
  const throttleMs = Math.max(
    1000,
    options?.warnThrottleMs ?? DEFAULT_RENDERER_WARN_THROTTLE_MS
  )
  let lastWarnAt = 0

  const PerfObserverCtor = globals.PerformanceObserver
  if (typeof PerfObserverCtor === 'function') {
    try {
      const supported =
        Array.isArray(PerfObserverCtor.supportedEntryTypes) &&
        PerfObserverCtor.supportedEntryTypes.includes('longtask')
      if (supported) {
        const observer = new PerfObserverCtor((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration < thresholdMs) continue
            const payload: RendererLongTaskEvent = {
              durationMs: Math.round(entry.duration),
              startTimeMs: Math.round(entry.startTime),
              name: entry.name || 'longtask'
            }
            options?.onLongTask?.(payload)
            const now = Date.now()
            if (now - lastWarnAt >= throttleMs) {
              lastWarnAt = now
              console.warn(
                `[patchbay][renderer] longtask detected: ${payload.durationMs}ms (${payload.name})`
              )
            }
          }
        })
        observer.observe({ entryTypes: ['longtask'] })
        cleanups.push(() => {
          try {
            observer.disconnect()
          } catch {
            // ignore disconnect errors
          }
        })
      }
    } catch {
      // PerformanceObserver longtask is optional across runtimes
    }
  }

  return () => {
    for (const fn of cleanups) {
      fn()
    }
  }
}
