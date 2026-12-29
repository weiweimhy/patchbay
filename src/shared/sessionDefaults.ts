import { isEngineId, type EngineId, type UnifiedMode } from './events'
import type { PatchbaySettings, Project } from './types'

export interface EffectiveProjectSessionDefaults {
  engine: EngineId
  model: string | null
  mode: UnifiedMode
  modelSource: 'project' | 'global' | 'cli'
  modeSource: 'project' | 'global' | 'fallback'
}

export function normalizeModelId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function normalizeNullableUnifiedMode(raw: unknown): UnifiedMode | null {
  return raw === 'read-only' || raw === 'approve-edits' || raw === 'auto' || raw === 'turbo'
    ? raw
    : null
}

/**
 * Resolves the effective session defaults for a project (engine, model, mode).
 * Priority:
 * - engine: project.defaultEngine -> settings.defaultEngine -> 'agy'
 * - model: project.defaultModel (when target engine matches project.defaultEngine)
 *          -> settings.defaultModel (when target engine matches settings.defaultEngine)
 *          -> null (CLI default)
 * - mode: project.defaultMode -> settings.defaultMode -> 'approve-edits'
 *   (degraded from 'turbo'/'auto' when canUseTurboMode or canUseAutoMode is false)
 */
export function resolveProjectSessionDefaults(
  project: Partial<Pick<Project, 'defaultEngine' | 'defaultModel' | 'defaultMode'>> | null | undefined,
  settings: Pick<PatchbaySettings, 'defaultEngine' | 'defaultModel' | 'defaultMode'> | null | undefined,
  opts?: {
    targetEngine?: EngineId
    canUseAutoMode?: boolean
    canUseTurboMode?: boolean
  }
): EffectiveProjectSessionDefaults {
  const globalEngine: EngineId = isEngineId(settings?.defaultEngine) ? settings.defaultEngine : 'agy'
  const projectEngine: EngineId = isEngineId(project?.defaultEngine) ? project.defaultEngine : globalEngine
  const engine: EngineId = isEngineId(opts?.targetEngine) ? opts.targetEngine : projectEngine

  const projectModel = normalizeModelId(project?.defaultModel)
  const globalModel = normalizeModelId(settings?.defaultModel)

  let model: string | null = null
  let modelSource: EffectiveProjectSessionDefaults['modelSource'] = 'cli'
  if (project && engine === projectEngine && projectModel !== null) {
    model = projectModel
    modelSource = 'project'
  } else if (engine === globalEngine && globalModel !== null) {
    model = globalModel
    modelSource = 'global'
  }

  const projectMode = normalizeNullableUnifiedMode(project?.defaultMode)
  const globalMode = normalizeNullableUnifiedMode(settings?.defaultMode)

  let rawMode: UnifiedMode
  let modeSource: EffectiveProjectSessionDefaults['modeSource']
  if (projectMode !== null) {
    rawMode = projectMode
    modeSource = 'project'
  } else if (globalMode !== null) {
    rawMode = globalMode
    modeSource = 'global'
  } else {
    rawMode = 'approve-edits'
    modeSource = 'fallback'
  }

  let mode: UnifiedMode = rawMode
  if (opts?.canUseAutoMode === false && (mode === 'auto' || mode === 'turbo')) {
    mode = 'approve-edits'
  } else if (opts?.canUseTurboMode === false && mode === 'turbo') {
    mode = 'auto'
  }

  return {
    engine,
    model,
    mode,
    modelSource,
    modeSource
  }
}
