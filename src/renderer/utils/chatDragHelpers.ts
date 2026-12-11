import { formatLocalFileReference } from './composerHelpers'
import type { ChatQuoteRole } from './chatSelectionHelpers'
import { classifyMarkdownHref, isLikelyExternalLocalHref } from './markdownLinkHelpers'

export const PATCHBAY_CHAT_FILE_MIME = 'application/x-patchbay-chat-file'
export const PATCHBAY_CHAT_TEXT_MIME = 'application/x-patchbay-chat-text'

export type ComposerDragOverlayMode = 'files' | 'chat-file' | 'chat-text'

export interface ChatDraggedFilePayload {
  href: string
  label?: string
  projectId?: string | null
}

export interface ChatDraggedTextPayload {
  text: string
  messageId?: string | null
  role?: ChatQuoteRole
  codeLang?: string | null
}

export type DraggableChatTarget =
  | { kind: 'file'; href: string; label?: string }
  | { kind: 'url'; href: string; label?: string }

const AT_TOKEN_FORBIDDEN_RE = /[\s@,，、;；()（）[\]【】]/

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/%(?![0-9a-f]{2})/gi, '%25'))
  } catch {
    return raw
  }
}

export interface DraggableElementLike {
  closest?(selector: string): DraggableElementLike | null
  getAttribute?(name: string): string | null
  querySelector?(selector: string): { textContent?: string | null } | null
  textContent?: string | null
}

/**
 * Inspects a DOM dragstart event target inside a chat message area to determine
 * whether the user started dragging a file reference pill/link, tool-call file button,
 * or web URL link.
 */
export function extractDraggableChatTarget(
  target: DraggableElementLike | null
): DraggableChatTarget | null {
  if (!target || typeof target.closest !== 'function') return null

  const explicitFileEl = target.closest('[data-drag-file-path]')
  if (explicitFileEl) {
    const rawPath = explicitFileEl.getAttribute?.('data-drag-file-path')?.trim()
    if (rawPath) {
      const label =
        explicitFileEl.getAttribute?.('data-drag-file-label')?.trim() ||
        explicitFileEl.textContent?.trim() ||
        undefined
      return { kind: 'file', href: rawPath, label }
    }
  }

  const anchor = target.closest('a[href]')
  if (!anchor) return null
  const href = anchor.getAttribute?.('href')?.trim()
  if (!href) return null

  const classified = classifyMarkdownHref(href)
  if (classified.kind === 'workspace') {
    const label =
      anchor.querySelector?.('.md-file-label')?.textContent?.trim() ||
      anchor.textContent?.trim() ||
      undefined
    return { kind: 'file', href: classified.target, label }
  }
  if (classified.kind === 'external') {
    const label = anchor.textContent?.trim() || undefined
    return { kind: 'url', href: classified.target, label }
  }
  return null
}

/**
 * Normalizes a dragged chat file href (workspace relative path, `file:///` URI,
 * Windows/POSIX absolute path, or `~/...` path, with optional `#L10-L20` / `:42` suffix)
 * into a canonical composer reference (`@relPath` for workspace files or
 * `[Attached file: name at absPath]` for external/whitespace paths).
 */
export function normalizeDraggedFileHrefToReference(
  rawHref: string,
  opts?: { projectRootPath?: string | null; label?: string }
): { referenceText: string; displayName: string; isExternalPath: boolean } | null {
  let cleaned = rawHref.replace(/[\r\n]+/g, '').trim()
  if (!cleaned) return null

  // Extract optional line anchor (#L10-L20, #L10, :10-20, :10:4)
  let lineSuffix = ''
  const hashIdx = cleaned.indexOf('#')
  if (hashIdx >= 0) {
    const hash = cleaned.slice(hashIdx + 1)
    cleaned = cleaned.slice(0, hashIdx)
    const lineMatch = /^L?(\d+)(?:-L?(\d+))?$/i.exec(hash)
    if (lineMatch) {
      lineSuffix = lineMatch[2] ? `#L${lineMatch[1]}-L${lineMatch[2]}` : `#L${lineMatch[1]}`
    }
  }

  let wasFileUrl = false
  if (/^file:\/\//i.test(cleaned)) {
    wasFileUrl = true
    cleaned = cleaned.replace(/^file:\/\/(?:localhost)?/i, '')
  }

  cleaned = safeDecodeUri(cleaned).trim()
  if (wasFileUrl && /^\/[a-zA-Z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(1)
  }

  // Handle trailing :10, :10:4, or :10-20 without stripping Windows drive colon (C:\)
  const colonMatch = /^(.+?):(\d+(?::\d+)?(?:-\d+(?::\d+)?)?)$/.exec(cleaned)
  if (colonMatch && !lineSuffix) {
    cleaned = colonMatch[1]!
    lineSuffix = `:${colonMatch[2]!}`
  }

  cleaned = cleaned.trim()
  if (!cleaned) return null

  const normalizedSlashes = cleaned.replace(/\\/g, '/')
  const baseName =
    normalizedSlashes.split('/').filter(Boolean).pop() ||
    opts?.label?.replace(/^@/, '').trim() ||
    'file'

  // Home-relative path (~/...)
  if (normalizedSlashes.startsWith('~/')) {
    const safePath = normalizedSlashes.replace(/\]/g, '')
    return {
      referenceText: `[Attached file: ${baseName} at ${safePath}]`,
      displayName: baseName,
      isExternalPath: true
    }
  }

  // Absolute filesystem path (Windows drive or POSIX root)
  const isAbsPath = /^[a-zA-Z]:\//.test(normalizedSlashes) || normalizedSlashes.startsWith('/')
  if (isAbsPath) {
    const formatted = formatLocalFileReference(cleaned, baseName, opts?.projectRootPath)
    if (formatted.isInsideProject && formatted.referenceText.startsWith('@')) {
      return {
        referenceText: `${formatted.referenceText}${lineSuffix}`,
        displayName: baseName,
        isExternalPath: false
      }
    }
    return {
      referenceText: formatted.referenceText,
      displayName: baseName,
      isExternalPath: !formatted.isInsideProject
    }
  }

  // Workspace-relative path
  const relPath = normalizedSlashes.replace(/^(?:\.\/)+/, '')
  if (!relPath) return null
  if (!AT_TOKEN_FORBIDDEN_RE.test(relPath)) {
    return {
      referenceText: `@${relPath}${lineSuffix}`,
      displayName: baseName,
      isExternalPath: false
    }
  }

  const safeRel = relPath.replace(/\]/g, '')
  return {
    referenceText: `[Attached file: ${baseName} at ${safeRel}]`,
    displayName: baseName,
    isExternalPath: false
  }
}

export function serializeChatDraggedFilePayload(payload: ChatDraggedFilePayload): string {
  return JSON.stringify({
    href: payload.href,
    ...(payload.label ? { label: payload.label } : {}),
    ...(payload.projectId !== undefined ? { projectId: payload.projectId } : {})
  })
}

export function parseChatDraggedFilePayload(
  raw: string | null | undefined
): ChatDraggedFilePayload | null {
  if (!raw || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as Partial<ChatDraggedFilePayload>
    if (!parsed || typeof parsed.href !== 'string' || !parsed.href.trim()) return null
    return {
      href: parsed.href.trim(),
      ...(typeof parsed.label === 'string' && parsed.label.trim()
        ? { label: parsed.label.trim() }
        : {}),
      ...(typeof parsed.projectId === 'string' || parsed.projectId === null
        ? { projectId: parsed.projectId }
        : {})
    }
  } catch {
    return null
  }
}

export function serializeChatDraggedTextPayload(payload: ChatDraggedTextPayload): string {
  return JSON.stringify({
    text: payload.text,
    ...(payload.messageId !== undefined ? { messageId: payload.messageId } : {}),
    ...(payload.role ? { role: payload.role } : {}),
    ...(payload.codeLang !== undefined ? { codeLang: payload.codeLang } : {})
  })
}

export function parseChatDraggedTextPayload(
  raw: string | null | undefined
): ChatDraggedTextPayload | null {
  if (!raw || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as Partial<ChatDraggedTextPayload>
    if (!parsed || typeof parsed.text !== 'string' || !parsed.text.trim()) return null
    return {
      text: parsed.text,
      ...(typeof parsed.messageId === 'string' || parsed.messageId === null
        ? { messageId: parsed.messageId }
        : {}),
      ...(parsed.role ? { role: parsed.role } : {}),
      ...(typeof parsed.codeLang === 'string' || parsed.codeLang === null
        ? { codeLang: parsed.codeLang }
        : {})
    }
  } catch {
    return null
  }
}

/**
 * Classifies an active dragover DataTransfer for PromptComposer / SideChatDrawer overlay feedback.
 */
export function classifyComposerDragTransfer(
  types: readonly string[] | ArrayLike<string>,
  items?: ArrayLike<{ kind?: string }> | null,
  opts?: { allowPlainText?: boolean }
): ComposerDragOverlayMode | null {
  const typeList = Array.from(types ?? [])
  if (typeList.includes(PATCHBAY_CHAT_FILE_MIME)) {
    return 'chat-file'
  }
  if (typeList.includes(PATCHBAY_CHAT_TEXT_MIME)) {
    return 'chat-text'
  }
  const hasFileItem =
    (items ? Array.from(items).some((item) => item?.kind === 'file') : false) ||
    typeList.includes('Files')
  if (hasFileItem) {
    return 'files'
  }
  if (opts?.allowPlainText && typeList.includes('text/plain')) {
    return 'chat-text'
  }
  return null
}

/**
 * Inserts dragged text cleanly into a draft string at the cursor/selection (or end)
 * with minimal smart whitespace separation so tokens never mash together.
 */
export function insertTextAtDraftSelection(
  draft: string,
  rawText: string,
  selection?: { start?: number | null; end?: number | null } | null
): { nextDraft: string; nextCursor: number } {
  const text = rawText.replace(/\r\n?/g, '\n')
  if (!text) {
    return { nextDraft: draft, nextCursor: draft.length }
  }
  const rawStart =
    typeof selection?.start === 'number' && Number.isFinite(selection.start)
      ? Math.max(0, Math.min(draft.length, Math.floor(selection.start)))
      : draft.length
  const rawEnd =
    typeof selection?.end === 'number' && Number.isFinite(selection.end)
      ? Math.max(rawStart, Math.min(draft.length, Math.floor(selection.end)))
      : rawStart

  const before = draft.slice(0, rawStart)
  const after = draft.slice(rawEnd)
  const isMultiline = text.includes('\n')

  let prefix = ''
  if (before.length > 0 && !/\s$/.test(before) && !/^\s/.test(text)) {
    prefix = isMultiline ? '\n' : ' '
  }
  let suffix = ''
  if (after.length > 0 && !/\s$/.test(text) && !/^\s/.test(after)) {
    suffix = isMultiline ? '\n' : ' '
  }

  const nextDraft = `${before}${prefix}${text}${suffix}${after}`
  const nextCursor = before.length + prefix.length + text.length
  return { nextDraft, nextCursor }
}

/**
 * Returns true when a dragged href should be resolved against workspace files before formatting
 * (e.g. bare filenames like `ChatPane.tsx` or relative paths like `utils/helpers.ts`).
 */
export function shouldResolveDraggedFileInWorkspace(rawHref: string): boolean {
  const trimmed = rawHref.trim()
  if (!trimmed) return false
  return !isLikelyExternalLocalHref(trimmed)
}
