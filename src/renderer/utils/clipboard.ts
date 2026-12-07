interface ClipboardNavigatorLike {
  clipboard?: {
    writeText?: (text: string) => Promise<void>
    write?: (items: unknown[]) => Promise<void>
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

function dataUrlToBlob(dataUrl: string, fallbackMime = 'image/png'): Blob | null {
  const match = dataUrl.match(/^data:([^;]+);base64,([\s\S]+)$/i)
  if (!match) return null
  const mime = match[1] || fallbackMime
  const binary = atob(match[2]!)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new Blob([bytes], { type: mime })
}

interface ImageElementLike {
  naturalWidth: number
  naturalHeight: number
  width: number
  height: number
  onload: (() => void) | null
  onerror: (() => void) | null
  src: string
}

interface CanvasContextLike {
  drawImage: (img: ImageElementLike, dx: number, dy: number) => void
}

interface CanvasElementLike {
  width: number
  height: number
  getContext: (kind: '2d') => CanvasContextLike | null
  toDataURL: (type?: string) => string
  toBlob?: (cb: (blob: Blob | null) => void, type?: string) => void
}

async function convertDataUrlToPng(
  dataUrl: string
): Promise<{ pngDataUrl: string; pngBlob: Blob | null }> {
  if (/^data:image\/png;base64,/i.test(dataUrl)) {
    return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl, 'image/png') }
  }
  const g = globalThis as {
    Image?: new () => ImageElementLike
    document?: { createElement?: (tag: string) => CanvasElementLike }
  }
  if (typeof g.Image !== 'function' || typeof g.document?.createElement !== 'function') {
    return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
  }
  try {
    const ImageCtor = g.Image
    const img = await new Promise<ImageElementLike>((resolve, reject) => {
      const el = new ImageCtor()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Image decode failed'))
      el.src = dataUrl
    })
    const width = img.naturalWidth || img.width
    const height = img.naturalHeight || img.height
    if (width <= 0 || height <= 0) {
      return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
    }
    const canvas = g.document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
    }
    ctx.drawImage(img, 0, 0)
    const pngDataUrl = canvas.toDataURL('image/png')
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((blob: Blob | null) => resolve(blob), 'image/png')
      } else {
        resolve(dataUrlToBlob(pngDataUrl, 'image/png'))
      }
    })
    return { pngDataUrl, pngBlob: pngBlob ?? dataUrlToBlob(pngDataUrl, 'image/png') }
  } catch {
    return { pngDataUrl: dataUrl, pngBlob: dataUrlToBlob(dataUrl) }
  }
}

type NativeImageClipboardCopier = (pngDataUrl: string) => Promise<boolean>

let registeredNativeImageCopier: NativeImageClipboardCopier | null = null

export function registerNativeImageClipboardCopier(
  copier: NativeImageClipboardCopier | null
): void {
  registeredNativeImageCopier = copier
}

/**
 * Copies a raster image data URL to the system clipboard.
 * Uses registered native Electron clipboard bridge when available (works regardless of
 * format or focus), and falls back to the Async Clipboard API (`image/png` via canvas conversion)
 * in Web/PWA contexts.
 */
export async function copyImageToClipboard(
  dataUrl: string,
  hostCopier?: NativeImageClipboardCopier
): Promise<boolean> {
  if (!dataUrl || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) {
    return false
  }

  const { pngDataUrl, pngBlob } = await convertDataUrlToPng(dataUrl)

  const nativeCopy = hostCopier ?? registeredNativeImageCopier ?? undefined
  if (nativeCopy) {
    try {
      const ok = await nativeCopy(pngDataUrl)
      if (ok) return true
    } catch {
      // Fall through to Web Clipboard API
    }
  }

  const nav = (globalThis as { navigator?: ClipboardNavigatorLike }).navigator
  const ClipboardItemCtor = (
    globalThis as { ClipboardItem?: new (items: Record<string, Blob>) => unknown }
  ).ClipboardItem
  if (pngBlob && nav && typeof nav.clipboard?.write === 'function' && ClipboardItemCtor) {
    try {
      await nav.clipboard.write([new ClipboardItemCtor({ 'image/png': pngBlob })])
      return true
    } catch {
      return false
    }
  }

  return false
}
