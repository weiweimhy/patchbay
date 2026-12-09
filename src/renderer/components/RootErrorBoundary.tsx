import React from 'react'

export interface RootErrorBoundaryProps {
  children: React.ReactNode
  onError?: (error: Error, componentStack: string) => void
  onReload?: () => void
}

interface RootErrorBoundaryState {
  error: Error | null
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error
  const msg = typeof error === 'string' && error.trim() ? error : String(error ?? '未知渲染异常')
  return new Error(msg)
}

function formatErrorSummary(error: Error): string {
  const name = error.name?.trim() || 'Error'
  const message = error.message?.trim() || '渲染过程中发生未预期异常'
  return `${name}: ${message}`.slice(0, 320)
}

/**
 * Root React ErrorBoundary for desktop main window, detached workbench window, and mobile PWA.
 * Prevents any single component render crash from leaving a permanent blank screen.
 */
export class RootErrorBoundary extends React.Component<
  RootErrorBoundaryProps,
  RootErrorBoundaryState
> {
  state: RootErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): RootErrorBoundaryState {
    return { error: normalizeError(error) }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const normalized = normalizeError(error)
    const stack = info?.componentStack ?? ''
    try {
      console.error('[Patchbay][RootErrorBoundary]', normalized, stack)
    } catch {
      // Ignore console errors in restricted environments
    }
    try {
      this.props.onError?.(normalized, stack)
    } catch {
      // Never throw from error reporter
    }
  }

  private handleReset = (): void => {
    this.setState({ error: null })
  }

  private handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload()
      return
    }
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload()
    }
  }

  render(): React.ReactNode {
    const { error } = this.state
    if (!error) {
      return this.props.children
    }

    return (
      <div
        role="alert"
        data-testid="root-error-boundary-fallback"
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          background: 'var(--bg-canvas, #121417)',
          color: 'var(--text-primary, #e6edf3)',
          fontFamily: 'var(--font-sans, system-ui, -apple-system, sans-serif)'
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: '520px',
            borderRadius: '10px',
            border: '1px solid var(--border-subtle, rgba(255,255,255,0.12))',
            background: 'var(--bg-surface, #1a1e24)',
            padding: '20px 22px',
            boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)'
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: '16px', fontWeight: 600 }}>
            界面遇到未预期异常
          </h2>
          <p
            style={{
              margin: '0 0 12px',
              fontSize: '13px',
              lineHeight: 1.5,
              color: 'var(--text-secondary, #9da7b3)'
            }}
          >
            Patchbay 已拦截本次渲染异常以避免白屏。您的本地会话与数据库记录未受影响，可尝试恢复当前视图或重新加载工作台。
          </p>
          <pre
            data-testid="root-error-boundary-message"
            style={{
              margin: '0 0 16px',
              padding: '10px 12px',
              borderRadius: '6px',
              background: 'var(--bg-inset, rgba(0,0,0,0.32))',
              border: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
              fontSize: '12px',
              lineHeight: 1.45,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              color: 'var(--accent-danger, #f87171)'
            }}
          >
            {formatErrorSummary(error)}
          </pre>
          <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
            <button type="button" className="ghost" onClick={this.handleReset}>
              尝试恢复视图
            </button>
            <button type="button" className="primary" onClick={this.handleReload}>
              重新加载工作台
            </button>
          </div>
        </div>
      </div>
    )
  }
}

export interface GlobalErrorGuardOptions {
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null
  throttleMs?: number
  onNotify?: (summary: string, kind: 'error' | 'unhandledrejection') => void
}

/**
 * Installs lightweight non-invasive global window error & unhandledrejection observers
 * so unexpected async failures leave structured logs and throttled user-visible feedback.
 */
export function installGlobalErrorGuards(options?: GlobalErrorGuardOptions): () => void {
  const target =
    options?.target !== undefined
      ? options.target
      : typeof window !== 'undefined'
        ? window
        : null
  if (!target || typeof target.addEventListener !== 'function') {
    return () => {}
  }

  const throttleMs = Math.max(0, options?.throttleMs ?? 4_000)
  let lastNotifiedAt = 0

  const report = (raw: unknown, kind: 'error' | 'unhandledrejection') => {
    const err = normalizeError(raw)
    const summary = formatErrorSummary(err)
    try {
      console.error(`[Patchbay][GlobalGuard:${kind}]`, err)
    } catch {
      // Ignore console errors
    }
    const now = Date.now()
    if (options?.onNotify && (lastNotifiedAt === 0 || now - lastNotifiedAt >= throttleMs)) {
      lastNotifiedAt = now
      try {
        options.onNotify(summary, kind)
      } catch {
        // Never rethrow from notification handler
      }
    }
  }

  const onWindowError = (event: Event) => {
    const errEvent = event as ErrorEvent
    report(errEvent.error ?? errEvent.message ?? '未知脚本异常', 'error')
  }

  const onUnhandledRejection = (event: Event) => {
    const rejEvent = event as PromiseRejectionEvent
    report(rejEvent.reason ?? '未处理的异步异常', 'unhandledrejection')
  }

  target.addEventListener('error', onWindowError)
  target.addEventListener('unhandledrejection', onUnhandledRejection)

  return () => {
    target.removeEventListener('error', onWindowError)
    target.removeEventListener('unhandledrejection', onUnhandledRejection)
  }
}
