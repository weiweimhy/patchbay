import type { MouseEvent } from 'react'
import { transport } from '../transport/ElectronIpcTransport'
import {
  classifyMarkdownHref,
  routeMarkdownHref,
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
  type MarkdownLinkHandledKind,
  type MarkdownLinkResolution
} from '../utils/markdownLinkHelpers'

export {
  classifyMarkdownHref,
  scrollToMarkdownAnchor,
  slugifyMarkdownHeading,
  type MarkdownLinkHandledKind,
  type MarkdownLinkResolution
}

export async function handleMarkdownLink(
  event: MouseEvent,
  projectId: string | undefined,
  openFile: (rel: string, range: { startLine?: number; endLine?: number }) => void | Promise<void>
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
    anchorContainer
  })
}
