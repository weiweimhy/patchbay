import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'

export interface ComposerModeMeta {
  id: UnifiedMode
  label: string
  shortDescription: string
  tone: 'readonly' | 'approve' | 'auto'
}

export const COMPOSER_MODES: readonly ComposerModeMeta[] = [
  {
    id: 'read-only',
    label: '只读',
    shortDescription: '仅阅读分析，拦截写入与命令执行',
    tone: 'readonly'
  },
  {
    id: 'approve-edits',
    label: '审批',
    shortDescription: '修改文件或执行命令前弹窗确认',
    tone: 'approve'
  },
  {
    id: 'auto',
    label: '自动',
    shortDescription: '自动放行文件修改与命令执行',
    tone: 'auto'
  }
] as const

export function getComposerModeMeta(mode: UnifiedMode): ComposerModeMeta {
  return COMPOSER_MODES.find((item) => item.id === mode) ?? COMPOSER_MODES[1]
}

export interface FormattedModelDisplay {
  primary: string
  secondary: string | null
  isDefault: boolean
  isCustom: boolean
}

const TRAILING_TIER_PARENS_RE = /^(.+?)\s*\(([^()]{1,24})\)$/
const TRAILING_TIER_WORD_RE = /^(.+?)\s+(xhigh|high|medium|low|minimal|fast|pro|flash|max|mini|turbo)$/i

/**
 * Splits a model display label into a crisp primary name and an optional subtle tier/effort badge
 * (matching Antigravity's "Gemini 4 Neon  High" inline footer presentation).
 */
export function splitModelLabel(rawLabel: string): { primary: string; secondary: string | null } {
  const trimmed = rawLabel.trim()
  if (!trimmed) return { primary: '默认模型', secondary: null }

  const parensMatch = trimmed.match(TRAILING_TIER_PARENS_RE)
  if (parensMatch) {
    const base = parensMatch[1]?.trim()
    const suffix = parensMatch[2]?.trim()
    if (base && suffix) {
      return { primary: base, secondary: suffix }
    }
  }

  const wordMatch = trimmed.match(TRAILING_TIER_WORD_RE)
  if (wordMatch) {
    const base = wordMatch[1]?.trim()
    const suffix = wordMatch[2]?.trim()
    if (base && suffix && base.includes(' ')) {
      return { primary: base, secondary: suffix }
    }
  }

  return { primary: trimmed, secondary: null }
}

export function resolveModelDisplay(
  selectedModelId: string | null,
  models: ModelOption[],
  engine: EngineId
): FormattedModelDisplay {
  if (!selectedModelId) {
    return {
      primary: '默认模型',
      secondary: engine === 'agy' ? 'AGY' : 'Codex',
      isDefault: true,
      isCustom: false
    }
  }

  const matched = models.find((m) => m.id === selectedModelId)
  if (matched) {
    const { primary, secondary } = splitModelLabel(matched.label || matched.id)
    return {
      primary,
      secondary,
      isDefault: false,
      isCustom: false
    }
  }

  const { primary, secondary } = splitModelLabel(selectedModelId)
  return {
    primary,
    secondary: secondary ?? '自定义',
    isDefault: false,
    isCustom: true
  }
}

export interface ModelPickerEntry {
  kind: 'default' | 'model' | 'custom-active' | 'custom-apply'
  id: string | null
  primary: string
  secondary: string | null
  description?: string
  selected: boolean
}

/**
 * Builds the flat selectable list for the composer model picker popover, supporting:
 * - Default CLI model
 * - Currently active custom model ID (if outside discovered list)
 * - Live fuzzy filtering over discovered models
 * - Direct one-step "Use custom model ID" row when typing an unrecognized ID
 */
export function buildModelPickerEntries(
  selectedModelId: string | null,
  models: ModelOption[],
  engine: EngineId,
  rawQuery: string
): ModelPickerEntry[] {
  const query = rawQuery.trim()
  const q = query.toLowerCase()
  const engineName = engine === 'agy' ? 'AGY' : 'Codex'
  const entries: ModelPickerEntry[] = []

  const defaultMatches =
    !q ||
    '默认模型'.includes(q) ||
    'default'.includes(q) ||
    engineName.toLowerCase().includes(q)

  if (defaultMatches) {
    entries.push({
      kind: 'default',
      id: null,
      primary: '默认模型',
      secondary: engineName,
      description: `跟随 ${engineName} CLI 默认配置`,
      selected: selectedModelId === null
    })
  }

  const hasSelectedInModels = Boolean(
    selectedModelId && models.some((m) => m.id === selectedModelId)
  )
  if (selectedModelId && !hasSelectedInModels) {
    if (!q || selectedModelId.toLowerCase().includes(q)) {
      const { primary, secondary } = splitModelLabel(selectedModelId)
      entries.push({
        kind: 'custom-active',
        id: selectedModelId,
        primary,
        secondary: secondary ?? '自定义',
        description: selectedModelId !== primary ? selectedModelId : '当前自定义模型 ID',
        selected: true
      })
    }
  }

  for (const model of models) {
    const label = model.label || model.id
    const desc = model.description ?? ''
    if (
      q &&
      !model.id.toLowerCase().includes(q) &&
      !label.toLowerCase().includes(q) &&
      !desc.toLowerCase().includes(q)
    ) {
      continue
    }
    const { primary, secondary } = splitModelLabel(label)
    entries.push({
      kind: 'model',
      id: model.id,
      primary,
      secondary,
      description: desc || (model.id !== label ? model.id : undefined),
      selected: selectedModelId === model.id
    })
  }

  if (query) {
    const exactMatch =
      models.some((m) => m.id.toLowerCase() === q) ||
      (selectedModelId !== null && selectedModelId.toLowerCase() === q)
    if (!exactMatch) {
      entries.push({
        kind: 'custom-apply',
        id: query,
        primary: `使用自定义模型 “${query}”`,
        secondary: '回车应用',
        description: '直接以该模型 ID 覆盖当前会话',
        selected: false
      })
    }
  }

  return entries
}
