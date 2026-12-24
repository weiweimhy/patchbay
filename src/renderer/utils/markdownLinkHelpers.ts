export interface WorkspaceLinkResolutionResult {
  isWorkspaceFile: boolean
  relPath?: string
  startLine?: number
  endLine?: number
  externalUrl?: string
  candidates?: string[]
  incomplete?: boolean
}

export interface MarkdownLinkCandidateSelection {
  target: string
  candidates: string[]
  incomplete?: boolean
  startLine?: number
  endLine?: number
}

export interface SessionHandoffCandidate {
  fileName: string
  filePath?: string | null
}

export type MarkdownLinkResolution =
  | { kind: 'external'; target: string }
  | { kind: 'mailto'; target: string }
  | { kind: 'anchor'; target: string }
  | { kind: 'handoff'; target: string }
  | { kind: 'workspace'; target: string }
  | { kind: 'ambiguous'; target: string }
  | { kind: 'external-file'; target: string }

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
  selectCandidate?: (selection: MarkdownLinkCandidateSelection) => void | Promise<void>
  openExternalFile?: (href: string) => void | Promise<void>
  resolveSessionHandoff?: (href: string) => string | null
  openSessionHandoff?: (fileName: string) => void | Promise<void>
  anchorContainer?: AnchorContainerLike | null
  baseFileRelPath?: string
}

/**
 * Strips the synthetic `./` prefix added by `resolveInlineCodeFileRef` strictly for
 * bare `filename:line` inline-code links (e.g. `./ChatPane.tsx:42` -> `ChatPane.tsx:42`),
 * while leaving genuine explicit relative Markdown links (`./sibling.md`) untouched.
 */
export function normalizeCodespanLookupHref(href: string, isCodespanRef: boolean): string {
  if (!isCodespanRef) return href
  if (/^\.\/[^/\\]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/.test(href)) {
    return href.slice(2)
  }
  return href
}

/**
 * Returns true when an href looks like an absolute local filesystem path,
 * canonical local `file:///` URI, or `~/...` home-relative path (and is not a
 * web URL, mailto, anchor, or UNC network path).
 */
export function isLikelyExternalLocalHref(href: string): boolean {
  const trimmed = href.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false
  if (/^(?:\/\/|\\\\|\/\\|\\\/)/.test(trimmed)) return false
  if (/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(trimmed)) return true
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true
  if (trimmed.startsWith('/') && trimmed.length > 1) return true
  return false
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

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function normalizeComparableHandoffPath(raw: string): string {
  let cleaned = raw.trim()
  if (!cleaned) return ''
  // Strip optional #fragment and trailing :line(:col)? suffix
  const hashIdx = cleaned.indexOf('#')
  if (hashIdx >= 0) {
    cleaned = cleaned.slice(0, hashIdx)
  }
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, '').trim()
  if (!cleaned) return ''

  let wasFileUrl = false
  if (/^file:\/\//i.test(cleaned)) {
    wasFileUrl = true
    cleaned = cleaned.replace(/^file:\/\/localhost(?=\/)/i, '').replace(/^file:\/\//i, '')
  }

  cleaned = safeDecodeUri(cleaned).replace(/\\/g, '/')
  if (wasFileUrl && /^\/[a-zA-Z]:\//.test(cleaned)) {
    cleaned = cleaned.slice(1)
  }
  cleaned = cleaned.replace(/([^:])\/{2,}/g, '$1/')
  return cleaned.toLowerCase()
}

export function collectSessionHandoffCandidates(params: {
  handoffs?: readonly SessionHandoffCandidate[] | null
  sessionHandoffPath?: string | null
  lineageHandoffFileName?: string | null
}): SessionHandoffCandidate[] {
  const byName = new Map<string, SessionHandoffCandidate>()

  const upsert = (fileName: string | null | undefined, filePath?: string | null) => {
    const cleanName = (fileName ?? '').trim()
    if (!cleanName) return
    const key = cleanName.toLowerCase()
    const prev = byName.get(key)
    byName.set(key, {
      fileName: prev?.fileName || cleanName,
      filePath: prev?.filePath || filePath?.trim() || null
    })
  }

  for (const item of params.handoffs ?? []) {
    upsert(item.fileName, item.filePath)
  }

  if (params.sessionHandoffPath?.trim()) {
    const rawPath = params.sessionHandoffPath.trim()
    const baseName = rawPath.replace(/\\/g, '/').split('/').pop()
    upsert(baseName, rawPath)
  }

  if (params.lineageHandoffFileName?.trim()) {
    upsert(params.lineageHandoffFileName)
  }

  return Array.from(byName.values())
}

/**
 * Matches a Markdown link href against the active session's isolated private `handoff/` files.
 * Supports bare filename (`switch-engine-....md`), `./<file>`, `handoff/<file>`,
 * and exact absolute path / `file:///` URI pointing to the isolated handoff file.
 */
export function matchSessionHandoffHref(
  rawHref: string,
  candidates: readonly SessionHandoffCandidate[]
): SessionHandoffCandidate | null {
  if (!rawHref || candidates.length === 0) return null
  const classified = classifyMarkdownHref(rawHref)
  if (classified.kind !== 'workspace') return null

  const normalized = normalizeComparableHandoffPath(classified.target)
  if (!normalized) return null

  // 1. Exact absolute/file-URL path match against known isolated handoff filePath
  for (const candidate of candidates) {
    if (!candidate.filePath) continue
    const candidatePath = normalizeComparableHandoffPath(candidate.filePath)
    if (candidatePath && normalized === candidatePath) {
      return candidate
    }
  }

  // 2. Relative bare filename or `handoff/<fileName>` match (rejecting traversal or repo subdirs)
  const relNormalized = normalized.replace(/^(?:\.\/)+/, '')
  if (!relNormalized || relNormalized.includes('..') || relNormalized.startsWith('/')) {
    return null
  }
  for (const candidate of candidates) {
    const nameLower = candidate.fileName.trim().toLowerCase()
    if (!nameLower) continue
    if (relNormalized === nameLower || relNormalized === `handoff/${nameLower}`) {
      return candidate
    }
  }

  return null
}

/**
 * Resolves a relative Markdown href against `baseFileRelPath`'s parent directory.
 * Returns `null` when `rawHref` is absolute, has a scheme, escapes above project root,
 * or has no meaningful base directory.
 */
export function resolveRelativeMarkdownHref(
  rawHref: string,
  baseFileRelPath?: string
): { resolvedHref: string; explicitRelative: boolean } | null {
  const trimmed = rawHref.trim()
  if (!trimmed || !baseFileRelPath) return null
  if (
    /^https?:\/\//i.test(trimmed) ||
    /^mailto:/i.test(trimmed) ||
    /^file:/i.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\')
  ) {
    return null
  }

  let body = trimmed
  let hashSuffix = ''
  const hashIdx = body.indexOf('#')
  if (hashIdx >= 0) {
    hashSuffix = body.slice(hashIdx)
    body = body.slice(0, hashIdx)
  }

  let lineSuffix = ''
  const lineMatch = /(:\d+(?::\d+)?)$/.exec(body)
  if (lineMatch) {
    lineSuffix = lineMatch[1]
    body = body.slice(0, body.length - lineSuffix.length)
  }

  const normalizedHref = body.replace(/\\/g, '/')
  if (!normalizedHref) return null
  const explicitRelative =
    normalizedHref.startsWith('./') || normalizedHref.startsWith('../') || normalizedHref === '.' || normalizedHref === '..'

  const isPosixAbsoluteBase = baseFileRelPath.replace(/\\/g, '/').startsWith('/')
  const baseSegments = baseFileRelPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .split('/')
    .filter(Boolean)
  baseSegments.pop() // drop current filename to obtain parent directory
  if (baseSegments.length === 0 && !explicitRelative && !isPosixAbsoluteBase) {
    return null
  }

  const stack = [...baseSegments]
  for (const seg of normalizedHref.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (stack.length === 0 || stack[stack.length - 1] === '..') {
        return null
      }
      stack.pop()
    } else {
      stack.push(seg)
    }
  }
  if (stack.length === 0 || stack.every((seg) => seg === '..')) return null
  const joined = `${isPosixAbsoluteBase ? '/' : ''}${stack.join('/')}`
  return {
    resolvedHref: `${joined}${lineSuffix}${hashSuffix}`,
    explicitRelative
  }
}

export interface ExternalHrefDispatchDeps {
  openViaLocalIpc?: (url: string) => Promise<void> | null
  openViaWindow?: (url: string) => void
}

/**
 * Dispatches an external web URL (`http://` / `https://`) or `mailto:` link to the OS default
 * browser / handler. Prefers the Electron local IPC `openExternalUrl` channel for http(s) links
 * when available (with `window.open` fallback on rejection), and uses `window.open` for remote
 * browser sessions or `mailto:` links.
 */
export function dispatchExternalHref(
  rawUrl: string,
  deps: ExternalHrefDispatchDeps
): boolean {
  const classified = classifyMarkdownHref(rawUrl)
  if (classified.kind !== 'external' && classified.kind !== 'mailto') {
    return false
  }
  const target = classified.target
  if (classified.kind === 'external' && deps.openViaLocalIpc) {
    const ipcPromise = deps.openViaLocalIpc(target)
    if (ipcPromise) {
      void ipcPromise.catch(() => {
        deps.openViaWindow?.(target)
      })
      return true
    }
  }
  if (deps.openViaWindow) {
    deps.openViaWindow(target)
    return true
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

  const matchedHandoffFile = deps.resolveSessionHandoff?.(classified.target) ?? null
  if (matchedHandoffFile && deps.openSessionHandoff) {
    await deps.openSessionHandoff(matchedHandoffFile)
    return 'handoff'
  }

  const relCandidate = resolveRelativeMarkdownHref(classified.target, deps.baseFileRelPath)
  if (!projectId) {
    const externalCandidate =
      relCandidate && isLikelyExternalLocalHref(relCandidate.resolvedHref)
        ? relCandidate.resolvedHref
        : isLikelyExternalLocalHref(classified.target)
          ? classified.target
          : null
    if (externalCandidate && deps.openExternalFile) {
      await deps.openExternalFile(externalCandidate)
      return 'external-file'
    }
    throw new Error('请先选择文件所属项目')
  }

  const stripLocationSuffix = (rawPath: string): string => {
    let cleaned = rawPath.trim()
    const hashIdx = cleaned.indexOf('#')
    if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx)
    cleaned = cleaned.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, '')
    return cleaned.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
  }

  let resolved: WorkspaceLinkResolutionResult | null = null
  if (relCandidate) {
    try {
      const candidateRes = await deps.resolveWorkspaceLink(projectId, relCandidate.resolvedHref)
      if (candidateRes.isWorkspaceFile && candidateRes.relPath) {
        if (
          !relCandidate.explicitRelative ||
          stripLocationSuffix(candidateRes.relPath) === stripLocationSuffix(relCandidate.resolvedHref)
        ) {
          resolved = candidateRes
        }
      } else if (relCandidate.explicitRelative) {
        resolved = {
          isWorkspaceFile: false,
          ...(candidateRes.incomplete ? { incomplete: true } : {})
        }
      }
    } catch {
      // Fall back to project-root resolution below when not explicitly relative
    }
  }
  if (!resolved && !relCandidate?.explicitRelative) {
    resolved = await deps.resolveWorkspaceLink(projectId, classified.target)
  }
  if (
    resolved &&
    !resolved.isWorkspaceFile &&
    Array.isArray(resolved.candidates) &&
    resolved.candidates.length > 0
  ) {
    if (deps.selectCandidate) {
      await deps.selectCandidate({
        target: classified.target,
        candidates: resolved.candidates,
        incomplete: resolved.incomplete,
        startLine: resolved.startLine,
        endLine: resolved.endLine
      })
      return 'ambiguous'
    }
    const previewList = resolved.candidates.slice(0, 3).join('、')
    const moreSuffix = resolved.candidates.length > 3 ? ` 等 ${resolved.candidates.length} 个文件` : ''
    throw new Error(
      resolved.incomplete
        ? `搜索范围受限，发现候选文件但无法确认唯一目标（${classified.target}）：${previewList}${moreSuffix}`
        : `找到多个同名文件，请使用明确路径（${classified.target}）：${previewList}${moreSuffix}`
    )
  }
  if (!resolved || !resolved.isWorkspaceFile || !resolved.relPath) {
    const externalCandidate =
      relCandidate && isLikelyExternalLocalHref(relCandidate.resolvedHref)
        ? relCandidate.resolvedHref
        : isLikelyExternalLocalHref(classified.target)
          ? classified.target
          : null
    if (externalCandidate && deps.openExternalFile) {
      await deps.openExternalFile(externalCandidate)
      return 'external-file'
    }
    throw new Error(
      resolved?.incomplete
        ? `搜索范围受限，未找到可打开的文件：${classified.target}`
        : `未在工作区找到可打开的文件：${classified.target}`
    )
  }
  await deps.openFile(resolved.relPath, {
    startLine: resolved.startLine,
    endLine: resolved.endLine
  })
  return 'workspace'
}
