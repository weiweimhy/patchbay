import type {
  EngineId,
  ModelOption,
  ModelServiceTierOption,
  ReasoningSummaryLevel,
  UnifiedMode
} from '@shared/events'
import { getEngineShortLabel } from './engineLabels'
import { formatEffortLabel, formatModelEffortSpec, parseModelEffortSpec } from '@shared/modelSpec'

export interface ComposerModeMeta {
  id: UnifiedMode
  label: string
  compactLabel: string
  shortDescription: string
  tone: 'readonly' | 'approve' | 'auto' | 'turbo'
}

export const COMPOSER_MODES: readonly ComposerModeMeta[] = [
  {
    id: 'read-only',
    label: '只读',
    compactLabel: '只读',
    shortDescription: '仅阅读分析，拦截写入与命令执行',
    tone: 'readonly'
  },
  {
    id: 'approve-edits',
    label: '审批',
    compactLabel: '审批',
    shortDescription: '修改文件或执行命令前弹窗确认',
    tone: 'approve'
  },
  {
    id: 'auto',
    label: '自动',
    compactLabel: '自动',
    shortDescription: '工作区内自动放行文件修改与常规命令',
    tone: 'auto'
  },
  {
    id: 'turbo',
    label: '完全权限',
    compactLabel: '全权',
    shortDescription: '无沙箱跳过全部审批，直接执行',
    tone: 'turbo'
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
  defaultModelLabel?: string
}

export function resolveDefaultModelOption(models: readonly ModelOption[]): ModelOption | null {
  return models.find((m) => m.isDefault === true) ?? null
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
    const defaultOpt = resolveDefaultModelOption(models)
    if (defaultOpt) {
      const defaultLabel = defaultOpt.label || defaultOpt.id
      return {
        primary: '默认模型',
        secondary: defaultLabel,
        isDefault: true,
        isCustom: false,
        defaultModelLabel: defaultLabel
      }
    }
    return {
      primary: '默认模型',
      secondary: getEngineShortLabel(engine),
      isDefault: true,
      isCustom: false
    }
  }

  const matched = models.find((m) => m.id === selectedModelId)
  if (matched) {
    const { primary, secondary } = splitModelLabel(matched.label || matched.id)
    const fallbackEffort =
      !secondary && matched.defaultThoughtLevel
        ? formatEffortLabel(matched.defaultThoughtLevel)
        : null
    return {
      primary,
      secondary: secondary ?? fallbackEffort,
      isDefault: false,
      isCustom: false
    }
  }

  const parsedSpec = parseModelEffortSpec(selectedModelId)
  if (parsedSpec.baseModel && parsedSpec.effort) {
    const baseMatched = models.find((m) => m.id === parsedSpec.baseModel)
    if (baseMatched) {
      const { primary } = splitModelLabel(baseMatched.label || baseMatched.id)
      return {
        primary,
        secondary: formatEffortLabel(parsedSpec.effort),
        isDefault: false,
        isCustom: false
      }
    }
    const { primary } = splitModelLabel(parsedSpec.baseModel)
    return {
      primary,
      secondary: formatEffortLabel(parsedSpec.effort),
      isDefault: false,
      isCustom: true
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
  const engineName = getEngineShortLabel(engine)
  const entries: ModelPickerEntry[] = []

  const defaultOpt = resolveDefaultModelOption(models)
  const defaultLabel = defaultOpt ? defaultOpt.label || defaultOpt.id : null
  const defaultMatches =
    !q ||
    '默认模型'.includes(q) ||
    'default'.includes(q) ||
    engineName.toLowerCase().includes(q) ||
    (defaultOpt !== null &&
      (defaultOpt.id.toLowerCase().includes(q) || (defaultLabel?.toLowerCase().includes(q) ?? false)))

  if (defaultMatches) {
    entries.push({
      kind: 'default',
      id: null,
      primary: '默认模型',
      secondary: defaultLabel ?? engineName,
      description: defaultLabel
        ? `当前默认：${defaultLabel}（跟随 ${engineName} CLI）`
        : `跟随 ${engineName} CLI 默认配置`,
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

export type ModelBrand = 'gemini' | 'claude' | 'openai' | 'orchestrator' | 'default' | 'custom'

export function detectModelBrand(
  id: string | null,
  label: string,
  engine: EngineId
): ModelBrand {
  const hay = `${id ?? ''} ${label}`.toLowerCase()
  if (hay.includes('orchestrator')) return 'orchestrator'
  if (hay.includes('claude') || hay.includes('opus') || hay.includes('sonnet') || hay.includes('haiku')) {
    return 'claude'
  }
  if (hay.includes('gemini')) return 'gemini'
  if (
    engine === 'codex' ||
    /\b(gpt|o1|o3|o4|codex)\b/.test(hay) ||
    hay.startsWith('gpt-') ||
    hay.startsWith('o1-') ||
    hay.startsWith('o3-') ||
    hay.startsWith('o4-')
  ) {
    return 'openai'
  }
  return engine === 'agy' ? 'gemini' : 'default'
}

export interface ModelPickerVariant {
  id: string | null
  tierLabel: string
  rawId: string | null
  description?: string
  selected: boolean
  isRecommended?: boolean
}

export interface ModelPickerGroup {
  key: string
  kind: 'model' | 'default' | 'custom-active' | 'custom-apply'
  brand: ModelBrand
  primary: string
  displayedTier: string | null
  directSelectId: string | null
  description?: string
  selected: boolean
  isEffortSubmenu?: boolean
  variants: ModelPickerVariant[]
}

const EFFORT_SORT_RANK: Record<string, number> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  'extra high': 4,
  max: 5,
  ultra: 6
}

function isAllEffortVariants(variants: ModelPickerVariant[]): boolean {
  return (
    variants.length > 1 &&
    variants.every((v) => EFFORT_SORT_RANK[v.tierLabel.toLowerCase()] !== undefined)
  )
}

function sortVariantsByTier(variants: ModelPickerVariant[]): ModelPickerVariant[] {
  if (!isAllEffortVariants(variants)) return variants
  return [...variants].sort((a, b) => {
    const ra = EFFORT_SORT_RANK[a.tierLabel.toLowerCase()] ?? 99
    const rb = EFFORT_SORT_RANK[b.tierLabel.toLowerCase()] ?? 99
    return ra - rb
  })
}

/**
 * Groups discovered models into clean Antigravity-style families with hover/click tier submenus:
 * - AGY models sharing a family prefix (e.g. `Gemini 4 Neon (High|Medium|Low|XHigh)`) collapse
 *   into one family row with a tier flyout submenu.
 * - Codex models with `thoughtLevels` expand their reasoning efforts into the exact same tier
 *   flyout submenu (encoding non-default efforts as `<model>::<effort>` without DB schema changes).
 * - Preserves CLI Default and optional custom model ID fallback.
 */
export function buildModelPickerGroups(
  selectedModelId: string | null,
  models: ModelOption[],
  engine: EngineId,
  rawQuery: string
): ModelPickerGroup[] {
  const query = rawQuery.trim()
  const q = query.toLowerCase()
  const engineName = getEngineShortLabel(engine)
  const parsedSelected = parseModelEffortSpec(selectedModelId)

  interface MutableFamily {
    key: string
    primary: string
    brand: ModelBrand
    description?: string
    firstListedId: string | null
    defaultTierLower?: string
    variants: ModelPickerVariant[]
  }

  const familyOrder: string[] = []
  const familyMap = new Map<string, MutableFamily>()
  const knownSelectableIds = new Set<string>()

  for (const model of models) {
    const label = model.label || model.id
    const { primary, secondary } = splitModelLabel(label)
    const familyKey = primary.toLowerCase()
    const brand = detectModelBrand(model.id, label, engine)

    // Codex-style model with explicit thoughtLevels on a single model entry
    if (model.thoughtLevels && model.thoughtLevels.length > 0 && !secondary) {
      let fam = familyMap.get(familyKey)
      if (!fam) {
        fam = {
          key: `model:${familyKey}`,
          primary,
          brand,
          description: model.description,
          firstListedId: model.id,
          defaultTierLower: model.defaultThoughtLevel?.toLowerCase(),
          variants: []
        }
        familyMap.set(familyKey, fam)
        familyOrder.push(familyKey)
      }
      const defaultEffort = model.defaultThoughtLevel?.toLowerCase() ?? null
      for (const level of model.thoughtLevels) {
        const tierLabel = formatEffortLabel(level)
        const encodedId = formatModelEffortSpec(model.id, level, defaultEffort)
        knownSelectableIds.add(encodedId.toLowerCase())
        knownSelectableIds.add(model.id.toLowerCase())
        const isDefaultTier = Boolean(defaultEffort && level.toLowerCase() === defaultEffort)
        const isSelected =
          selectedModelId !== null &&
          (selectedModelId === encodedId ||
            (isDefaultTier &&
              parsedSelected.baseModel === model.id &&
              parsedSelected.effort === null) ||
            (parsedSelected.baseModel === model.id &&
              parsedSelected.effort === level.toLowerCase()))
        fam.variants.push({
          id: encodedId,
          tierLabel,
          rawId: model.id,
          description: isDefaultTier ? '默认推理档位' : undefined,
          selected: isSelected,
          isRecommended: isDefaultTier
        })
      }
      continue
    }

    // AGY-style separate model entries per tier, or standalone flat model
    let fam = familyMap.get(familyKey)
    if (!fam) {
      fam = {
        key: `model:${familyKey}`,
        primary,
        brand,
        description: model.description,
        firstListedId: model.id,
        variants: []
      }
      familyMap.set(familyKey, fam)
      familyOrder.push(familyKey)
    } else if (!fam.description && model.description) {
      fam.description = model.description
    }

    knownSelectableIds.add(model.id.toLowerCase())
    const tierLabel = secondary ? formatEffortLabel(secondary) : ''
    fam.variants.push({
      id: model.id,
      tierLabel,
      rawId: model.id,
      description: model.description,
      selected: selectedModelId === model.id
    })
  }

  const groups: ModelPickerGroup[] = []
  let matchedSelected = selectedModelId === null

  for (const key of familyOrder) {
    const fam = familyMap.get(key)!
    const sortedVariants = sortVariantsByTier(fam.variants)
    const selectedVariant = sortedVariants.find((v) => v.selected)
    if (selectedVariant) matchedSelected = true

    // Pick recommended default variant when none in this family is currently active
    let recommendedVariant =
      sortedVariants.find((v) => v.isRecommended) ??
      sortedVariants.find((v) => v.id === fam.firstListedId) ??
      sortedVariants[0]
    if (
      recommendedVariant &&
      !recommendedVariant.isRecommended &&
      recommendedVariant.tierLabel.toLowerCase() === 'low'
    ) {
      const mediumVariant = sortedVariants.find(
        (v) => v.tierLabel.toLowerCase() === 'medium'
      )
      if (mediumVariant) recommendedVariant = mediumVariant
    }

    const filteredVariants = q
      ? sortedVariants.filter(
          (v) =>
            fam.primary.toLowerCase().includes(q) ||
            (fam.description?.toLowerCase().includes(q) ?? false) ||
            (v.id?.toLowerCase().includes(q) ?? false) ||
            (v.rawId?.toLowerCase().includes(q) ?? false) ||
            v.tierLabel.toLowerCase().includes(q)
        )
      : sortedVariants

    if (filteredVariants.length === 0) continue

    const activeOrRecommended =
      selectedVariant && filteredVariants.includes(selectedVariant)
        ? selectedVariant
        : recommendedVariant && filteredVariants.includes(recommendedVariant)
          ? recommendedVariant
          : filteredVariants[0]

    const finalVariants = filteredVariants.map((v) => ({
      ...v,
      isRecommended: v.id === recommendedVariant?.id && filteredVariants.length > 1
    }))

    groups.push({
      key: fam.key,
      kind: 'model',
      brand: fam.brand,
      primary: fam.primary,
      displayedTier: activeOrRecommended.tierLabel || null,
      directSelectId: activeOrRecommended.id,
      description: fam.description,
      selected: Boolean(selectedVariant),
      isEffortSubmenu: isAllEffortVariants(finalVariants),
      variants: finalVariants
    })
  }

  // Active custom model ID outside discovered models
  if (selectedModelId && !matchedSelected) {
    if (!q || selectedModelId.toLowerCase().includes(q)) {
      const display = resolveModelDisplay(selectedModelId, models, engine)
      groups.unshift({
        key: `custom-active:${selectedModelId}`,
        kind: 'custom-active',
        brand: 'custom',
        primary: display.primary,
        displayedTier: display.secondary,
        directSelectId: selectedModelId,
        description: selectedModelId !== display.primary ? selectedModelId : '当前自定义模型 ID',
        selected: true,
        variants: [
          {
            id: selectedModelId,
            tierLabel: display.secondary ?? '自定义',
            rawId: selectedModelId,
            selected: true
          }
        ]
      })
    }
  }

  // CLI Default option (placed at bottom below real models so real models stay front-and-center)
  const defaultOpt = resolveDefaultModelOption(models)
  const defaultLabel = defaultOpt ? defaultOpt.label || defaultOpt.id : null
  const defaultMatches =
    !q ||
    '默认模型'.includes(q) ||
    'default'.includes(q) ||
    engineName.toLowerCase().includes(q) ||
    (defaultOpt !== null &&
      (defaultOpt.id.toLowerCase().includes(q) || (defaultLabel?.toLowerCase().includes(q) ?? false)))
  if (defaultMatches) {
    groups.push({
      key: 'default',
      kind: 'default',
      brand: 'default',
      primary: '默认模型',
      displayedTier: defaultLabel ?? engineName,
      directSelectId: null,
      description: defaultLabel
        ? `当前默认：${defaultLabel}（跟随 ${engineName} CLI）`
        : `跟随 ${engineName} CLI 默认配置`,
      selected: selectedModelId === null,
      variants: [
        {
          id: null,
          tierLabel: defaultLabel ?? engineName,
          rawId: null,
          selected: selectedModelId === null
        }
      ]
    })
  }

  // One-step custom apply when user typed an unknown ID in search
  if (query) {
    const exactMatch =
      knownSelectableIds.has(q) ||
      (selectedModelId !== null && selectedModelId.toLowerCase() === q)
    if (!exactMatch) {
      groups.push({
        key: `custom-apply:${query}`,
        kind: 'custom-apply',
        brand: 'custom',
        primary: `使用自定义模型 “${query}”`,
        displayedTier: '回车应用',
        directSelectId: query,
        description: '直接以该模型 ID 覆盖当前会话',
        selected: false,
        variants: [
          {
            id: query,
            tierLabel: '回车应用',
            rawId: query,
            selected: false
          }
        ]
      })
    }
  }

  return groups
}

export interface ReasoningSummaryOptionMeta {
  value: ReasoningSummaryLevel | null
  label: string
  shortLabel: string
  description: string
}

export const CODEX_REASONING_SUMMARY_OPTIONS: readonly ReasoningSummaryOptionMeta[] = [
  {
    value: null,
    label: '默认',
    shortLabel: '默认',
    description: '不覆写服务端默认配置（兼容自定义 Provider）'
  },
  {
    value: 'auto',
    label: '自动',
    shortLabel: '自动',
    description: '由模型按任务复杂度自动决定思考摘要详略'
  },
  {
    value: 'concise',
    label: '简明',
    shortLabel: '简明',
    description: '输出精炼的思考摘要'
  },
  {
    value: 'detailed',
    label: '详细',
    shortLabel: '详细',
    description: '输出更完整的思考过程摘要'
  },
  {
    value: 'none',
    label: '关闭',
    shortLabel: '关',
    description: '显式关闭思考摘要（防止不支持 summary 的自定义 Provider 拒请求）'
  }
] as const

export function resolveSelectedModelOption(
  selectedModelId: string | null,
  models: readonly ModelOption[]
): ModelOption | null {
  if (!selectedModelId || models.length === 0) return null
  const direct = models.find((m) => m.id === selectedModelId)
  if (direct) return direct
  const parsed = parseModelEffortSpec(selectedModelId)
  if (parsed.baseModel) {
    return models.find((m) => m.id === parsed.baseModel) ?? null
  }
  return null
}

export function resolveModelServiceTiers(
  selectedModelId: string | null,
  models: readonly ModelOption[]
): { tiers: ModelServiceTierOption[]; defaultServiceTier?: string } {
  const matched = resolveSelectedModelOption(selectedModelId, models)
  if (matched) {
    return {
      tiers: matched.serviceTiers ?? [],
      defaultServiceTier: matched.defaultServiceTier
    }
  }
  if (!selectedModelId && models.length > 0) {
    const firstWithTiers = models.find((m) => (m.serviceTiers?.length ?? 0) > 0)
    if (firstWithTiers) {
      return {
        tiers: firstWithTiers.serviceTiers ?? [],
        defaultServiceTier: firstWithTiers.defaultServiceTier
      }
    }
  }
  return { tiers: [] }
}

export function isHighCostServiceTier(tierId: string | null | undefined, tierName?: string): boolean {
  const combined = `${tierId ?? ''} ${tierName ?? ''}`.trim().toLowerCase()
  if (!combined) return false
  if (combined === 'default' || combined === 'standard' || combined === 'flex') return false
  return /(fast|ultrafast|ultra|priority|turbo|express|premium|speed)/i.test(combined)
}

export function formatServiceTierLabel(
  tierId: string | null | undefined,
  tiers: readonly ModelServiceTierOption[]
): string {
  if (!tierId) return '默认速度'
  const matched = tiers.find((t) => t.id === tierId)
  return matched?.name || tierId
}

export function formatReasoningSummaryLabel(summary: ReasoningSummaryLevel | null | undefined): string {
  if (!summary) return '默认'
  return CODEX_REASONING_SUMMARY_OPTIONS.find((item) => item.value === summary)?.label ?? summary
}
