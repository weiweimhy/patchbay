import React from 'react'
import { Loader2 } from 'lucide-react'

export interface LazyViewFallbackProps {
  variant?: 'modal' | 'pane' | 'shell'
  label?: string
}

const MODAL_BACKDROP_STYLE: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 900,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  backgroundColor: 'rgba(10, 12, 16, 0.56)',
  backdropFilter: 'blur(3px)'
}

const MODAL_PILL_STYLE: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '8px',
  padding: '10px 16px',
  borderRadius: '10px',
  backgroundColor: 'var(--bg-1, #14171f)',
  border: '1px solid var(--border, rgba(255, 255, 255, 0.08))',
  color: 'var(--text-1, #cbd5e1)',
  fontSize: '12.5px',
  boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)'
}

const PANE_CONTAINER_STYLE: React.CSSProperties = {
  flex: 1,
  width: '100%',
  height: '100%',
  minHeight: '120px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
  backgroundColor: 'var(--bg-0, #0d0f14)',
  color: 'var(--text-2, #94a3b8)',
  fontSize: '12.5px'
}

const SHELL_CONTAINER_STYLE: React.CSSProperties = {
  width: '100vw',
  height: '100vh',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
  backgroundColor: 'var(--bg-0, #0d0f14)',
  color: 'var(--text-2, #94a3b8)',
  fontSize: '13px'
}

/**
 * Lightweight theme-aligned Suspense fallback for lazy-loaded modals, panes, and shells.
 * Uses Obsidian CSS variables to avoid white flashes and avoids stealing keyboard focus.
 */
export const LazyViewFallback: React.FC<LazyViewFallbackProps> = ({
  variant = 'pane',
  label = '正在加载…'
}) => {
  if (variant === 'modal') {
    return (
      <div
        className="lazy-view-fallback lazy-view-fallback-modal"
        role="status"
        aria-live="polite"
        style={MODAL_BACKDROP_STYLE}
      >
        <div style={MODAL_PILL_STYLE}>
          <Loader2 size={14} className="spin" aria-hidden="true" />
          <span>{label}</span>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`lazy-view-fallback lazy-view-fallback-${variant}`}
      role="status"
      aria-live="polite"
      style={variant === 'shell' ? SHELL_CONTAINER_STYLE : PANE_CONTAINER_STYLE}
    >
      <Loader2 size={14} className="spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  )
}
