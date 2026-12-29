import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type {
  EnvironmentProbeResult,
  PatchbaySettings,
  Project,
  RecentProjectEntry,
  Session
} from '@shared/types'
import { summarizeProbeReadiness } from './onboardingHelpers'

export interface QuickAtToken {
  start: number
  end: number
  query: string
}

/**
 * Normalizes a filesystem path for deduplication across recent & active projects.
 */
export function normalizeProjectPathKey(rawPath: string): string {
  return rawPath.trim().replace(/[\\/]+$/, '').toLowerCase()
}

/**
 * Formats a long absolute path into a compact, readable short path for Recent Projects
 * and project context headers (preserves drive/root prefix and trailing segments).
 */
export function formatShortPath(rawPath: string, maxChars = 44): string {
  const trimmed = rawPath.trim()
  if (trimmed.length <= maxChars) return trimmed
  const normalized = trimmed.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 2) {
    return `…${trimmed.slice(-(maxChars - 1))}`
  }
  const sep = trimmed.includes('\\') ? '\\' : '/'
  const prefix = trimmed.startsWith('/') ? `/${parts[0]}` : parts[0]
  const tail = parts.slice(-2).join(sep)
  const compact = `${prefix}${sep}…${sep}${tail}`
  if (compact.length <= maxChars) return compact
  const singleTail = `${prefix}${sep}…${sep}${parts[parts.length - 1]}`
  if (singleTail.length <= maxChars) return singleTail
  return `…${sep}${parts[parts.length - 1]}`.slice(0, maxChars)
}

/**
 * Selects up to `limit` recent projects that are not already mounted in the current workspace.
 */
export function selectDisplayRecentProjects(
  recentProjects: readonly RecentProjectEntry[] | undefined,
  activeProjects: readonly Project[],
  limit = 5
): RecentProjectEntry[] {
  if (!recentProjects || recentProjects.length === 0 || limit <= 0) return []
  const activeKeys = new Set(activeProjects.map((p) => normalizeProjectPathKey(p.rootPath)))
  const seen = new Set<string>()
  const result: RecentProjectEntry[] = []

  const sorted = [...recentProjects].sort(
    (a, b) => b.lastOpenedAt - a.lastOpenedAt || a.name.localeCompare(b.name)
  )
  for (const item of sorted) {
    const key = normalizeProjectPathKey(item.rootPath)
    if (!key || activeKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    result.push(item)
    if (result.length >= limit) break
  }
  return result
}

/**
 * Resolves the effective initial engine & mode for the Quick Launcher once async
 * settings, activeProject, and environment probe have hydrated.
 */
export function resolveInitialQuickLaunchPrefs(input: {
  settings: Pick<PatchbaySettings, 'defaultEngine' | 'defaultModel' | 'defaultMode'> | null | undefined
  activeProject: Partial<Pick<Project, 'defaultEngine' | 'defaultModel' | 'defaultMode'>> | null | undefined
  probe: EnvironmentProbeResult | null | undefined
  canUseAutoMode: boolean
  canUseTurboMode?: boolean
}): { engine: EngineId; model: string | null; mode: UnifiedMode } {
  const base = resolveProjectSessionDefaults(input.activeProject, input.settings, {
    canUseAutoMode: input.canUseAutoMode,
    canUseTurboMode: input.canUseTurboMode
  })
  const preferredEngine: EngineId = base.engine

  let engine: EngineId = preferredEngine
  if (input.probe) {
    const preferredAvailable =
      preferredEngine === 'agy'
        ? input.probe.agy.available
        : preferredEngine === 'codex'
          ? input.probe.codex.available
          : Boolean(input.probe.workbuddy?.available)
    if (!preferredAvailable) {
      const readiness = summarizeProbeReadiness(input.probe)
      if (readiness.hasAnyAgent) {
        engine = readiness.recommendedEngine
      }
    }
  }

  const finalDefaults =
    engine === base.engine
      ? base
      : resolveProjectSessionDefaults(input.activeProject, input.settings, {
          targetEngine: engine,
          canUseAutoMode: input.canUseAutoMode,
          canUseTurboMode: input.canUseTurboMode
        })

  return { engine, model: finalDefaults.model, mode: finalDefaults.mode }
}

/**
 * Collects unique discovered ModelOptions for a target engine across proactive CLI discovery
 * (`modelsByEngine`) and loaded sessions (`modelsBySession`), enabling all pickers to show
 * real selectable models immediately without waiting for a first chat turn.
 */
export function collectKnownModelsForEngine(
  engine: EngineId,
  sessions: readonly Pick<Session, 'id' | 'engine'>[],
  modelsBySession: Readonly<Record<string, ModelOption[] | undefined>>,
  modelsByEngine?: Readonly<Partial<Record<EngineId, ModelOption[] | undefined>>>
): ModelOption[] {
  const byId = new Map<string, ModelOption>()
  const direct = modelsByEngine?.[engine]
  if (direct) {
    for (const model of direct) {
      if (!model?.id || byId.has(model.id)) continue
      byId.set(model.id, model)
    }
  }
  for (const sess of sessions) {
    if (sess.engine !== engine) continue
    const list = modelsBySession[sess.id]
    if (!list) continue
    for (const model of list) {
      if (!model?.id || byId.has(model.id)) continue
      byId.set(model.id, model)
    }
  }
  return Array.from(byId.values())
}

/**
 * Detects an active `@file` token immediately preceding the caret in Quick Launcher.
 */
export function detectQuickAtToken(text: string, caret: number): QuickAtToken | null {
  const safeCaret = Math.max(0, Math.min(text.length, caret))
  const before = text.slice(0, safeCaret)
  const match = before.match(/(?:^|\s)@([^\s@]*)$/)
  if (!match) return null
  const query = match[1] ?? ''
  const start = safeCaret - query.length - 1
  return { start, end: safeCaret, query }
}

/**
 * Extracts a single local directory path from dropped OS File items via preload bridge.
 */
export function extractDroppedLocalPath(
  files: ArrayLike<File>,
  getPathForFile?: ((file: File) => string) | null
): string | null {
  if (!files || files.length === 0) return null
  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    if (!file) continue
    const bridged = getPathForFile?.(file)?.trim()
    if (bridged) return bridged
    const legacy = (file as File & { path?: string }).path?.trim()
    if (legacy) return legacy
  }
  return null
}
