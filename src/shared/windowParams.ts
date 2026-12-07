import type { DetachedWindowRole, DetachedWindowTab, OpenDetachedWindowInput } from './types'

export type WindowLaunchRole = 'primary' | DetachedWindowRole

export interface WindowLaunchParams {
  windowRole: WindowLaunchRole
  projectId: string | null
  sessionId: string | null
  tab: DetachedWindowTab | null
  relPath: string | null
}

const VALID_ROLES = new Set<string>(['project', 'workbench'])
const VALID_TABS = new Set<string>(['diff', 'files', 'vcs', 'terminal', 'preview'])

function cleanParam(value: string | null): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function buildWindowLaunchQuery(input: OpenDetachedWindowInput): Record<string, string> {
  const query: Record<string, string> = {
    windowRole: input.role,
    projectId: input.projectId.trim()
  }
  if (input.sessionId && input.sessionId.trim()) {
    query.sessionId = input.sessionId.trim()
  }
  if (input.tab && VALID_TABS.has(input.tab)) {
    query.tab = input.tab
  }
  if (input.relPath && input.relPath.trim()) {
    query.relPath = input.relPath.trim()
  }
  return query
}

export function buildWindowLaunchUrl(baseUrl: string, input: OpenDetachedWindowInput): string {
  const url = new URL(baseUrl)
  const query = buildWindowLaunchQuery(input)
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value)
  }
  return url.toString()
}

export function parseWindowLaunchParams(search: string | null | undefined): WindowLaunchParams {
  const raw = typeof search === 'string' ? search : ''
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw)

  const rawRole = cleanParam(params.get('windowRole'))
  const windowRole: WindowLaunchRole =
    rawRole && VALID_ROLES.has(rawRole) ? (rawRole as DetachedWindowRole) : 'primary'

  const projectId = cleanParam(params.get('projectId'))
  const sessionId = cleanParam(params.get('sessionId'))
  const rawTab = cleanParam(params.get('tab'))
  const tab: DetachedWindowTab | null =
    rawTab && VALID_TABS.has(rawTab) ? (rawTab as DetachedWindowTab) : null
  const relPath = cleanParam(params.get('relPath'))

  return {
    windowRole,
    projectId,
    sessionId,
    tab,
    relPath
  }
}

export function isSecondaryWindowParams(params: WindowLaunchParams): boolean {
  return params.windowRole !== 'primary'
}

export function canShowDetachedWindowAction(opts: {
  isLocalElectron: boolean
  isRemote: boolean
  isDetachedWorkbench?: boolean
  hasProject?: boolean
}): boolean {
  if (!opts.isLocalElectron || opts.isRemote) return false
  if (opts.isDetachedWorkbench) return false
  if (opts.hasProject === false) return false
  return true
}
