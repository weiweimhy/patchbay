interface ClipboardNavigatorLike {
  clipboard?: {
    writeText?: (text: string) => Promise<void>
  }
}

interface FocusableNodeLike {
  focus?: (opts?: { preventScroll?: boolean }) => void
}

interface TextareaLike extends FocusableNodeLike {
  value: string
  style: Record<string, string>
  parentNode: { removeChild: (node: TextareaLike) => void } | null
  setAttribute: (name: string, value: string) => void
  select: () => void
}

interface ClipboardDocumentLike {
  activeElement?: FocusableNodeLike | null
  body?: { appendChild: (node: TextareaLike) => void } | null
  createElement?: (tag: string) => TextareaLike
  execCommand?: (command: string) => boolean
}

/**
 * Async-safe clipboard write helper that verifies actual completion before reporting
 * success, preventing false-positive "Copied" feedback when clipboard access fails.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false

  const nav = (globalThis as { navigator?: ClipboardNavigatorLike }).navigator
  if (nav && typeof nav.clipboard?.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to legacy textarea copy fallback when Clipboard API is unavailable/denied
    }
  }

  const doc = (globalThis as { document?: ClipboardDocumentLike }).document
  if (
    !doc ||
    typeof doc.createElement !== 'function' ||
    typeof doc.execCommand !== 'function' ||
    !doc.body
  ) {
    return false
  }

  const textarea = doc.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.left = '-9999px'
  textarea.style.opacity = '0'

  const previousFocus = doc.activeElement ?? null
  doc.body.appendChild(textarea)
  try {
    textarea.focus?.()
    textarea.select()
    return Boolean(doc.execCommand('copy'))
  } catch {
    return false
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea)
    }
    previousFocus?.focus?.({ preventScroll: true })
  }
}
