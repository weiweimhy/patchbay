import React, { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { pushModalEscape } from '../utils/modalEscapeStack'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

export function isElementVisibleForFocus(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') {
    return false
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el)
    if (style.visibility === 'hidden' || style.display === 'none') {
      return false
    }
  }
  if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) {
    return false
  }
  return true
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    isElementVisibleForFocus
  )
}

export interface ModalShellProps {
  open: boolean
  onClose: () => void
  ariaLabel?: string
  ariaLabelledBy?: string
  ariaDescribedBy?: string
  role?: 'dialog' | 'alertdialog'
  busy?: boolean
  closeOnBackdrop?: boolean
  closeOnEscape?: boolean
  backdropClassName?: string
  cardClassName?: string
  zIndexVar?: 'modal' | 'confirm'
  initialFocusRef?: React.RefObject<HTMLElement | null>
  /**
   * Optional key that re-runs initial focus placement without resetting or restoring
   * the captured pre-modal focus target (e.g. queued confirmation dialogs switching active item).
   */
  focusResetKey?: string | number
  children: React.ReactNode
}

export const ModalShell: React.FC<ModalShellProps> = ({
  open,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  role = 'dialog',
  busy = false,
  closeOnBackdrop = true,
  closeOnEscape = true,
  backdropClassName,
  cardClassName,
  zIndexVar = 'modal',
  initialFocusRef,
  focusResetKey,
  children
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const mouseDownOnBackdropRef = useRef(false)
  const onCloseRef = useRef(onClose)
  const busyRef = useRef(busy)
  const initialFocusRefRef = useRef(initialFocusRef)

  onCloseRef.current = onClose
  busyRef.current = busy
  initialFocusRefRef.current = initialFocusRef

  // Register on the shared LIFO Escape stack while open (order remains stable across re-renders)
  useEffect(() => {
    if (!open || !closeOnEscape) return
    return pushModalEscape(() => {
      if (!busyRef.current) {
        onCloseRef.current()
      }
    })
  }, [open, closeOnEscape])

  // Effect 1: Capture pre-modal focus strictly on open and restore strictly on close/unmount
  useEffect(() => {
    if (!open) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null

    return () => {
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        try {
          prev.focus()
        } catch {
          // ignore focus errors
        }
      }
    }
  }, [open])

  // Effect 2: Place initial focus on open or when focusResetKey advances (e.g. queued dialogs)
  useEffect(() => {
    if (!open) return

    const frame = window.requestAnimationFrame(() => {
      const target = initialFocusRefRef.current?.current
      if (target && target.isConnected && isElementVisibleForFocus(target)) {
        target.focus()
        return
      }
      const card = cardRef.current
      if (!card) return
      const focusables = getFocusableElements(card)
      if (focusables.length > 0) {
        focusables[0].focus()
      } else {
        card.focus()
      }
    })

    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [open, focusResetKey])

  if (!open) return null

  const handleBackdropMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    mouseDownOnBackdropRef.current = e.target === e.currentTarget
  }

  const handleBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const startedOnBackdrop = mouseDownOnBackdropRef.current
    mouseDownOnBackdropRef.current = false
    if (!startedOnBackdrop || e.target !== e.currentTarget) return
    if (!closeOnBackdrop || busy) return
    onClose()
  }

  const handleCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return
    const card = cardRef.current
    if (!card) return
    const focusables = getFocusableElements(card)
    if (focusables.length === 0) {
      e.preventDefault()
      card.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const current = document.activeElement
    if (e.shiftKey) {
      if (current === first || current === card || !card.contains(current)) {
        e.preventDefault()
        last.focus()
      }
    } else if (current === last || !card.contains(current)) {
      e.preventDefault()
      first.focus()
    }
  }

  const backdropClasses = [
    'modal-backdrop',
    zIndexVar === 'confirm' ? 'modal-backdrop--confirm' : '',
    backdropClassName ?? ''
  ]
    .filter(Boolean)
    .join(' ')

  const cardClasses = ['modal-card', cardClassName ?? ''].filter(Boolean).join(' ')

  const modalNode = (
    <div
      className={backdropClasses}
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <div
        ref={cardRef}
        className={cardClasses}
        role={role}
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        onKeyDown={handleCardKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modalNode, document.body)
  }

  return modalNode
}
