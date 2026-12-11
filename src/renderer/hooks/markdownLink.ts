import type { MouseEvent } from 'react'
import { transport } from '../transport/ElectronIpcTransport'
import {
  classifyMarkdownHref,
  collectSessionHandoffCandidates,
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
  isLikelyExternalLocalHref,
  matchSessionHandoffHref,
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
  type MarkdownLinkHandledKind,
  type MarkdownLinkResolution,
  type SessionHandoffCandidate
}

export interface HandleMarkdownLinkOptions {
  resolveSessionHandoff?: (href: string) => string | null
  openSessionHandoff?: (fileName: string) => void | Promise<void>
  openExternalFile?: (href: string) => void | Promise<void>
  baseFileRelPath?: string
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
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    resolveWorkspaceLink: (pid, rawHref) => transport.resolveWorkspaceLink(pid, rawHref),
    openFile,
    openExternalFile: options?.openExternalFile,
    resolveSessionHandoff: options?.resolveSessionHandoff,
    openSessionHandoff: options?.openSessionHandoff,
    anchorContainer,
    baseFileRelPath: options?.baseFileRelPath
  })
}
