import type { MouseEvent } from 'react'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  classifyMarkdownHref,
  collectSessionHandoffCandidates,
  dispatchExternalHref,
  isLikelyExternalLocalHref,
  matchSessionHandoffHref,
  normalizeCodespanLookupHref,
  routeMarkdownHref,
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
  type MarkdownLinkCandidateSelection,
  type MarkdownLinkHandledKind,
  type MarkdownLinkResolution,
  type SessionHandoffCandidate
} from '../utils/markdownLinkHelpers'

export {
  classifyMarkdownHref,
  collectSessionHandoffCandidates,
  dispatchExternalHref,
  isLikelyExternalLocalHref,
  matchSessionHandoffHref,
  normalizeCodespanLookupHref,
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
  type MarkdownLinkCandidateSelection,
  type MarkdownLinkHandledKind,
  type MarkdownLinkResolution,
  type SessionHandoffCandidate
}

/**
 * Opens an external web URL (`http://` / `https://`) or `mailto:` link in the OS default
 * browser / handler. When the active transport exposes `openExternalUrl` (Electron local-ipc),
 * http(s) links go directly through the validated IPC -> `shell.openExternal` path; remote-ws
 * and `mailto:` links fall back to `window.open` (intercepted by Electron's `setWindowOpenHandler`
 * in desktop windows and handled natively in external browsers).
 */
export function openExternalHref(rawUrl: string): boolean {
  return dispatchExternalHref(rawUrl, {
    openViaLocalIpc: (target) =>
      typeof transport.openExternalUrl === 'function' ? transport.openExternalUrl(target) : null,
    openViaWindow:
      typeof window !== 'undefined' && typeof window.open === 'function'
        ? (target) => {
            window.open(target, '_blank', 'noopener,noreferrer')
          }
        : undefined
  })
}

export interface HandleMarkdownLinkOptions {
  resolveSessionHandoff?: (href: string) => string | null
  openSessionHandoff?: (fileName: string) => void | Promise<void>
  openExternalFile?: (href: string) => void | Promise<void>
  selectCandidate?: (selection: MarkdownLinkCandidateSelection) => void | Promise<void>
  baseFileRelPath?: string
  worktreePath?: string | null
}

function resolveMenuAnchorPoint(event: MouseEvent, anchor: Element | null): { x: number; y: number } {
  if (event.clientX !== 0 || event.clientY !== 0) {
    return { x: event.clientX, y: event.clientY }
  }
  const rect = anchor?.getBoundingClientRect?.()
  if (rect) {
    return { x: Math.round(rect.left), y: Math.round(rect.bottom + 4) }
  }
  return { x: 24, y: 24 }
}

export async function handleMarkdownLink(
  event: MouseEvent,
  projectId: string | undefined,
  openFile: (rel: string, range: { startLine?: number; endLine?: number }) => void | Promise<void>,
  options?: HandleMarkdownLinkOptions
): Promise<MarkdownLinkHandledKind> {
  const targetEl = event.target as Element | null
  const anchor = targetEl?.closest?.('a') ?? null
  const rawHref = anchor?.getAttribute('href')
  if (!rawHref) return null
  event.preventDefault()

  const isCodespanRef = anchor?.getAttribute('data-file-ref') === 'codespan'
  const href = normalizeCodespanLookupHref(rawHref, isCodespanRef)
  const menuPoint = resolveMenuAnchorPoint(event, anchor)
  const anchorContainer =
    anchor?.closest('.md-body') ??
    (event.currentTarget instanceof Element ? event.currentTarget : null) ??
    (typeof document !== 'undefined' ? document : null)

  const defaultSelectCandidate = (selection: MarkdownLinkCandidateSelection): void => {
    const title = selection.incomplete
      ? `搜索范围受限（找到 ${selection.candidates.length} 个候选）· 选择打开`
      : `找到 ${selection.candidates.length} 个同名文件 · 选择打开`
    useContextMenuStore.getState().openMenu({
      x: menuPoint.x,
      y: menuPoint.y,
      title,
      items: selection.candidates.map((relPath, idx) => ({
        id: `md-candidate-${idx}-${relPath}`,
        label: relPath,
        onSelect: () => {
          void openFile(relPath, {
            startLine: selection.startLine,
            endLine: selection.endLine
          })
        }
      }))
    })
  }

  return routeMarkdownHref(href, projectId, {
    openExternal: (url) => {
      openExternalHref(url)
    },
    resolveWorkspaceLink: (pid, targetHref) =>
      options?.worktreePath
        ? transport.resolveWorkspaceLink(pid, targetHref, options.worktreePath)
        : transport.resolveWorkspaceLink(pid, targetHref),
    openFile,
    selectCandidate: options?.selectCandidate ?? defaultSelectCandidate,
    openExternalFile: options?.openExternalFile,
    resolveSessionHandoff: options?.resolveSessionHandoff,
    openSessionHandoff: options?.openSessionHandoff,
    anchorContainer,
    baseFileRelPath: options?.baseFileRelPath
  })
}
