export interface WorkspaceLinkResolutionResult {
  isWorkspaceFile: boolean
  relPath?: string
  startLine?: number
  endLine?: number
  externalUrl?: string
}

export type MarkdownLinkResolution =
  | { kind: 'external'; target: string }
  | { kind: 'mailto'; target: string }
  | { kind: 'anchor'; target: string }
  | { kind: 'workspace'; target: string }

export type MarkdownLinkHandledKind = MarkdownLinkResolution['kind'] | null

export interface AnchorScrollableElementLike {
  id?: string
  textContent?: string | null
  scrollIntoView?: (opts?: { behavior?: 'auto' | 'smooth'; block?: 'start' | 'center' | 'end' | 'nearest' }) => void
}

export interface AnchorContainerLike {
  querySelector?: (selector: string) => AnchorScrollableElementLike | null
  querySelectorAll: (selector: string) => Iterable<AnchorScrollableElementLike>
}

export interface MarkdownLinkRouteDeps {
  openExternal: (url: string) => void
  resolveWorkspaceLink: (projectId: string, href: string) => Promise<WorkspaceLinkResolutionResult>
  openFile: (rel: string, range: { startLine?: number; endLine?: number }) => void | Promise<void>
  anchorContainer?: AnchorContainerLike | null
}

/**
 * Classifies a Markdown `<a href>` before hitting workspace file resolution:
 * external http(s) URLs, `mailto:` addresses, in-page `#anchor` links, or workspace files.
 */
export function classifyMarkdownHref(href: string): MarkdownLinkResolution {
  const trimmed = href.trim()
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: 'external', target: trimmed }
  }
  if (/^mailto:/i.test(trimmed)) {
    return { kind: 'mailto', target: trimmed }
  }
  if (trimmed.startsWith('#')) {
    return { kind: 'anchor', target: trimmed.slice(1) }
  }
  return { kind: 'workspace', target: trimmed }
}

export function slugifyMarkdownHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

function safeDecodeAnchor(rawAnchor: string): string {
  try {
    return decodeURIComponent(rawAnchor)
  } catch {
    return rawAnchor
  }
}

export function scrollToMarkdownAnchor(
  container: AnchorContainerLike | null | undefined,
  rawAnchor: string
): boolean {
  if (!container || !rawAnchor.trim()) return false
  const decoded = safeDecodeAnchor(rawAnchor.trim())
  const normalizedTarget = decoded.toLowerCase()
  const slugTarget = slugifyMarkdownHeading(decoded)

  const cssApi = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS
  if (typeof container.querySelector === 'function' && typeof cssApi?.escape === 'function') {
    const byId = container.querySelector(`#${cssApi.escape(decoded)}`)
    if (byId) {
      byId.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      return true
    }
  } else {
    for (const node of container.querySelectorAll('[id]')) {
      if (node.id === decoded || node.id?.toLowerCase() === normalizedTarget) {
        node.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
        return true
      }
    }
  }

  for (const heading of container.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const headingText = (heading.textContent ?? '').trim()
    if (!headingText) continue
    if (
      headingText.toLowerCase() === normalizedTarget ||
      (slugTarget && slugifyMarkdownHeading(headingText) === slugTarget)
    ) {
      heading.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      return true
    }
  }

  return false
}

export async function routeMarkdownHref(
  href: string,
  projectId: string | undefined,
  deps: MarkdownLinkRouteDeps
): Promise<MarkdownLinkHandledKind> {
  const classified = classifyMarkdownHref(href)
  if (classified.kind === 'external' || classified.kind === 'mailto') {
    deps.openExternal(classified.target)
    return classified.kind
  }

  if (classified.kind === 'anchor') {
    scrollToMarkdownAnchor(deps.anchorContainer, classified.target)
    return 'anchor'
  }

  if (!projectId) throw new Error('请先选择文件所属项目')
  const resolved = await deps.resolveWorkspaceLink(projectId, classified.target)
  if (!resolved.isWorkspaceFile || !resolved.relPath) {
    throw new Error('链接不是可打开的工作区文件')
  }
  await deps.openFile(resolved.relPath, {
    startLine: resolved.startLine,
    endLine: resolved.endLine
  })
  return 'workspace'
}
