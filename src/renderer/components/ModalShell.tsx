import React, { useEffect, useRef } from 'react'
import { pushModalEscape } from '../utils/modalEscapeStack'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true'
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
  children
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const mouseDownOnBackdropRef = useRef(false)
  const onCloseRef = useRef(onClose)
  const busyRef = useRef(busy)

  onCloseRef.current = onClose
  busyRef.current = busy

  // Register on the shared LIFO Escape stack while open (order remains stable across re-renders)
  useEffect(() => {
    if (!open || !closeOnEscape) return
    return pushModalEscape(() => {
      if (!busyRef.current) {
        onCloseRef.current()
      }
    })
  }, [open, closeOnEscape])

  // Focus entry on open & focus restoration on close/unmount
  useEffect(() => {
    if (!open) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null

    const frame = window.requestAnimationFrame(() => {
      const target = initialFocusRef?.current
      if (target && target.isConnected) {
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
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        prev.focus()
      }
    }
  }, [open, initialFocusRef])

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

  return (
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
}
