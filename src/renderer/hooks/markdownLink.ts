import type { MouseEvent } from 'react'
import { transport } from '../transport/ElectronIpcTransport'
import {
  classifyMarkdownHref,
  collectSessionHandoffCandidates,
  dispatchExternalHref,
  isLikelyExternalLocalHref,
  matchSessionHandoffHref,
  routeMarkdownHref,
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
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
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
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
  baseFileRelPath?: string
  worktreePath?: string | null
}

export async function handleMarkdownLink(
  event: MouseEvent,
  projectId: string | undefined,
  openFile: (rel: string, range: { startLine?: number; endLine?: number }) => void | Promise<void>,
  options?: HandleMarkdownLinkOptions
): Promise<MarkdownLinkHandledKind> {
  const targetEl = event.target as Element | null
  const anchor = targetEl?.closest?.('a') ?? null
  const href = anchor?.getAttribute('href')
  if (!href) return null
  event.preventDefault()

  const anchorContainer =
    anchor?.closest('.md-body') ??
    (event.currentTarget instanceof Element ? event.currentTarget : null) ??
    (typeof document !== 'undefined' ? document : null)

  return routeMarkdownHref(href, projectId, {
    openExternal: (url) => {
      openExternalHref(url)
    },
    resolveWorkspaceLink: (pid, rawHref) =>
      options?.worktreePath
        ? transport.resolveWorkspaceLink(pid, rawHref, options.worktreePath)
        : transport.resolveWorkspaceLink(pid, rawHref),
    openFile,
    openExternalFile: options?.openExternalFile,
    resolveSessionHandoff: options?.resolveSessionHandoff,
    openSessionHandoff: options?.openSessionHandoff,
    anchorContainer,
    baseFileRelPath: options?.baseFileRelPath
  })
}
