import React from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react'
import { useToastStore, type ToastTone } from '../stores/toastStore'

function renderToneIcon(tone: ToastTone): React.ReactNode {
  switch (tone) {
    case 'success':
      return <CheckCircle2 size={15} />
    case 'warn':
      return <AlertTriangle size={15} />
    case 'error':
      return <AlertCircle size={15} />
    default:
      return <Info size={15} />
  }
}

export const ToastHost: React.FC = () => {
  const toasts = useToastStore((s) => s.toasts)
  const dismissToast = useToastStore((s) => s.dismissToast)
  const pauseToast = useToastStore((s) => s.pauseToast)
  const resumeToast = useToastStore((s) => s.resumeToast)

  return (
    <div className="toast-host" aria-live="polite" aria-relevant="additions text">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast-item toast-item--${toast.tone}`}
          role={toast.tone === 'error' ? 'alert' : 'status'}
          onMouseEnter={() => pauseToast(toast.id, 'hover')}
          onMouseLeave={() => resumeToast(toast.id, 'hover')}
          onFocus={() => pauseToast(toast.id, 'focus')}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              resumeToast(toast.id, 'focus')
            }
          }}
        >
          <span className="toast-icon" aria-hidden="true">
            {renderToneIcon(toast.tone)}
          </span>
          <div className="toast-content">
            {toast.title && <div className="toast-title">{toast.title}</div>}
            <div className="toast-message">{toast.message}</div>
          </div>
          <div className="toast-actions">
            {toast.action && (
              <button
                type="button"
                className="toast-action-btn"
                onClick={() => {
                  const handler = toast.action?.onClick
                  dismissToast(toast.id)
                  handler?.()
                }}
              >
                {toast.action.label}
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-sm toast-close-btn"
              aria-label="关闭通知"
              title="关闭提示"
              onClick={() => dismissToast(toast.id)}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}
