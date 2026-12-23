import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, HelpCircle, X } from 'lucide-react'
import { useDialogStore } from '../stores/dialogStore'
import { ModalShell } from './ModalShell'

export const ConfirmDialogHost: React.FC = () => {
  const active = useDialogStore((s) => s.active)
  const queueCount = useDialogStore((s) => s.queue.length)
  const resolveActiveChoice = useDialogStore((s) => s.resolveActiveChoice)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null)
  const [checkboxChecked, setCheckboxChecked] = useState(false)

  useEffect(() => {
    setCheckboxChecked(Boolean(active?.checkbox?.defaultChecked))
  }, [active?.id, active?.checkbox?.defaultChecked])

  const isDanger = active?.tone === 'danger'

  return (
    <ModalShell
      open={Boolean(active)}
      onClose={() => resolveActiveChoice('cancel')}
      role={isDanger ? 'alertdialog' : 'dialog'}
      zIndexVar="confirm"
      ariaLabelledBy="confirm-dialog-title"
      ariaDescribedBy="confirm-dialog-message"
      cardClassName="confirm-dialog-card"
      initialFocusRef={isDanger ? cancelBtnRef : confirmBtnRef}
      focusResetKey={active?.id}
    >
      {active && (
        <>
          <div className="confirm-dialog-header">
            <div className={`confirm-dialog-icon ${isDanger ? 'danger' : 'primary'}`} aria-hidden="true">
              {isDanger ? <AlertTriangle size={16} /> : <HelpCircle size={16} />}
            </div>
            <div className="confirm-dialog-heading">
              <h3 id="confirm-dialog-title" className="confirm-dialog-title">
                {active.title}
              </h3>
              {queueCount > 0 && (
                <span className="confirm-dialog-queue-badge">还有 {queueCount} 项待确认</span>
              )}
            </div>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              aria-label="关闭确认弹窗"
              title="关闭"
              onClick={() => resolveActiveChoice('cancel')}
            >
              <X size={14} />
            </button>
          </div>

          <div className="confirm-dialog-body">
            <p id="confirm-dialog-message" className="confirm-dialog-message">
              {active.message}
            </p>
            {active.details.length > 0 && (
              <div
                className="confirm-dialog-details"
                tabIndex={0}
                aria-label="操作影响详情列表"
              >
                {active.details.map((line, index) => (
                  <div key={`${active.id}-detail-${index}`} className="confirm-dialog-detail-line">
                    {line}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className={`confirm-dialog-footer${active.checkbox ? ' has-checkbox' : ''}`}>
            {active.checkbox && (
              <label className="confirm-dialog-checkbox">
                <input
                  type="checkbox"
                  checked={checkboxChecked}
                  onChange={(e) => setCheckboxChecked(e.target.checked)}
                />
                <span>{active.checkbox.label}</span>
              </label>
            )}
            <div className="confirm-dialog-actions">
              <button
                ref={cancelBtnRef}
                type="button"
                onClick={() => resolveActiveChoice('cancel')}
              >
                {active.cancelLabel}
              </button>
              {active.secondaryLabel && (
                <button
                  type="button"
                  className={active.secondaryTone === 'danger' ? 'danger' : 'ghost'}
                  onClick={() => resolveActiveChoice('secondary')}
                >
                  {active.secondaryLabel}
                </button>
              )}
              <button
                ref={confirmBtnRef}
                type="button"
                className={isDanger ? 'danger' : 'primary'}
                onClick={() => resolveActiveChoice('primary', checkboxChecked)}
              >
                {active.confirmLabel}
              </button>
            </div>
          </div>
        </>
      )}
    </ModalShell>
  )
}
