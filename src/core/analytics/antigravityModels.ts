/**
 * Canonical Model ID, Display Name, and Codex model normalization ported from
 * `jlcodes99/cockpit-tools` (`antigravity_token_usage/models.rs` & `codex_session_usage.rs`).
 *
 * Reconciles numeric protobuf enums (`1318`, `1532`, ...), `MODEL_PLACEHOLDER_M*` keys,
 * dynamically harvested RPC cache mappings, and `gen_metadata` `responseModel` / `friendlyModel`
 * aliases into stable model IDs and human-readable display names.
 */

export interface ResolvedModelInfo {
  modelId: string
  displayName: string
}

export interface ModelResolutionInput {
  friendlyModel?: string | null
  rawModelEnum?: string | null
  responseModel?: string | null
  dynamicEnumMap?: ReadonlyMap<string, string>
}

const BUILTIN_ENUM_MODELS: Readonly<Record<string, string>> = {
  '246': 'gemini-2.5-pro',
  '327': 'gemini-2.5-pro',
  '331': 'gemini-2.5-pro',
  '281': 'claude-sonnet-4',
  '282': 'claude-sonnet-4',
  '290': 'claude-opus-4',
  '291': 'claude-opus-4',
  '312': 'gemini-2.5-flash',
  '313': 'gemini-2.5-flash',
  '329': 'gemini-2.5-flash',
  '332': 'gemini-2.5-flash',
  '330': 'gemini-2.5-flash-lite',
  '333': 'claude-sonnet-4-5-thinking',
  '334': 'claude-sonnet-4-5-thinking',
  '340': 'claude-haiku-4-5',
  '341': 'claude-haiku-4-5',
  '342': 'gpt-oss-120b-medium',
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: 'gpt-oss-120b-medium',
  '1007': 'gemini-3-pro-high',
  MODEL_PLACEHOLDER_M7: 'gemini-3-pro-high',
  '1008': 'gemini-3-pro-low',
  MODEL_PLACEHOLDER_M8: 'gemini-3-pro-low',
  '1012': 'claude-opus-4-5-thinking',
  MODEL_PLACEHOLDER_M12: 'claude-opus-4-5-thinking',
  '1018': 'gemini-3-flash',
  MODEL_PLACEHOLDER_M18: 'gemini-3-flash',
  '1026': 'claude-opus-4-6-thinking',
  MODEL_PLACEHOLDER_M26: 'claude-opus-4-6-thinking',
  '1035': 'claude-sonnet-4-6-thinking',
  MODEL_PLACEHOLDER_M35: 'claude-sonnet-4-6-thinking',
  '1036': 'gemini-3.1-pro-low',
  MODEL_PLACEHOLDER_M36: 'gemini-3.1-pro-low',
  '1037': 'gemini-3.1-pro-high',
  MODEL_PLACEHOLDER_M37: 'gemini-3.1-pro-high',
  '1318': 'gemini-3.8-flash-high',
  '1319': 'gemini-3.8-flash-high',
  '1320': 'gemini-3.8-flash-high',
  MODEL_PLACEHOLDER_M318: 'gemini-3.8-flash-high',
  MODEL_PLACEHOLDER_M319: 'gemini-3.8-flash-high',
  MODEL_PLACEHOLDER_M320: 'gemini-3.8-flash-high',
  '1322': 'gemini-3.8-flash-tiered',
  MODEL_PLACEHOLDER_M322: 'gemini-3.8-flash-tiered',
  '1400': 'claude-opus-5-5-low',
  MODEL_PLACEHOLDER_M400: 'claude-opus-5-5-low',
  '1401': 'claude-opus-5-5-medium',
  MODEL_PLACEHOLDER_M401: 'claude-opus-5-5-medium',
  '1402': 'claude-opus-5-5-high',
  MODEL_PLACEHOLDER_M402: 'claude-opus-5-5-high',
  '1403': 'claude-sonnet-5-5-low',
  MODEL_PLACEHOLDER_M403: 'claude-sonnet-5-5-low',
  '1404': 'claude-sonnet-5-5-medium',
  MODEL_PLACEHOLDER_M404: 'claude-sonnet-5-5-medium',
  '1405': 'claude-sonnet-5-5-high',
  MODEL_PLACEHOLDER_M405: 'claude-sonnet-5-5-high',
  '1417': 'gemini-4-argon-high',
  MODEL_PLACEHOLDER_M417: 'gemini-4-argon-high',
  '1418': 'gemini-4-argon-medium',
  MODEL_PLACEHOLDER_M418: 'gemini-4-argon-medium',
  '1419': 'gemini-4-argon-low',
  MODEL_PLACEHOLDER_M419: 'gemini-4-argon-low',
  '1427': 'gemini-4-carbon-high',
  '1670': 'gemini-4-carbon-high',
  MODEL_PLACEHOLDER_M427: 'gemini-4-carbon-high',
  MODEL_PLACEHOLDER_M670: 'gemini-4-carbon-high',
  '1437': 'gemini-4-carbon-medium',
  MODEL_PLACEHOLDER_M437: 'gemini-4-carbon-medium',
  '1438': 'gemini-4-neon-medium',
  MODEL_PLACEHOLDER_M438: 'gemini-4-neon-medium',
  '1525': 'gemini-4-hydrogen-high',
  '1530': 'gemini-4-hydrogen-high',
  MODEL_PLACEHOLDER_M525: 'gemini-4-hydrogen-high',
  MODEL_PLACEHOLDER_M530: 'gemini-4-hydrogen-high',
  '1526': 'gemini-4-hydrogen-medium',
  MODEL_PLACEHOLDER_M526: 'gemini-4-hydrogen-medium',
  '1527': 'gemini-4-hydrogen-low',
  MODEL_PLACEHOLDER_M527: 'gemini-4-hydrogen-low',
  '1528': 'gemini-4-hydrogen',
  '1578': 'gemini-4-hydrogen',
  MODEL_PLACEHOLDER_M528: 'gemini-4-hydrogen',
  MODEL_PLACEHOLDER_M578: 'gemini-4-hydrogen',
  '1531': 'gemini-4-hydrogen-xhigh',
  MODEL_PLACEHOLDER_M531: 'gemini-4-hydrogen-xhigh',
  '1532': 'gemini-4-neon-high',
  MODEL_PLACEHOLDER_M532: 'gemini-4-neon-high',
  '1533': 'gemini-4-neon-medium',
  MODEL_PLACEHOLDER_M533: 'gemini-4-neon-medium',
  '1537': 'gemini-pro-orchestrator-neon',
  MODEL_PLACEHOLDER_M537: 'gemini-pro-orchestrator-neon',
  '1556': 'gemini-4-helium-high',
  MODEL_PLACEHOLDER_M556: 'gemini-4-helium-high',
  '1557': 'gemini-4-helium-medium',
  MODEL_PLACEHOLDER_M557: 'gemini-4-helium-medium',
  '1558': 'gemini-4-helium-low',
  MODEL_PLACEHOLDER_M558: 'gemini-4-helium-low',
  '1559': 'gemini-4-helium-xhigh',
  MODEL_PLACEHOLDER_M559: 'gemini-4-helium-xhigh',
  '1667': 'gemini-pro-orchestrator',
  MODEL_PLACEHOLDER_M667: 'gemini-pro-orchestrator',
  '1668': 'gemini-argon-orchestrator',
  '1681': 'gemini-argon-orchestrator',
  MODEL_PLACEHOLDER_M668: 'gemini-argon-orchestrator',
  MODEL_PLACEHOLDER_M681: 'gemini-argon-orchestrator',
  '1669': 'gemini-flash-worker-agy',
  MODEL_PLACEHOLDER_M669: 'gemini-flash-worker-agy'
}

const RESPONSE_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'gemini-3.8-flash': 'gemini-3.8-flash-high',
  'gemini-3.8-flash-n': 'gemini-3.8-flash-high',
  'gemini-3.8-flash-control': 'gemini-3.8-flash-high',
  'gemini-3.8-flash-tiered': 'gemini-3.8-flash-tiered',
  'gemini-4-argon': 'gemini-4-argon-high',
  'gemini-4-carbon': 'gemini-4-carbon-high',
  'gemini carbon (high)': 'gemini-4-carbon-high',
  'gemini 4 carbon (high)': 'gemini-4-carbon-high',
  'gemini carbon (medium)': 'gemini-4-carbon-medium',
  'gemini 4 carbon (medium)': 'gemini-4-carbon-medium',
  'gemini-4-neon': 'gemini-4-neon',
  'gemini neon (high)': 'gemini-4-neon-high',
  'gemini 4 neon (high)': 'gemini-4-neon-high',
  'gemini neon (medium)': 'gemini-4-neon-medium',
  'gemini 4 neon (medium)': 'gemini-4-neon-medium',
  'orchestrator (neon)': 'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator-neon': 'gemini-pro-orchestrator-neon',
  'gemini hydrogen (medium)': 'gemini-4-hydrogen-medium',
  'gemini 4 hydrogen (medium)': 'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-extra-high': 'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-tiered-xhigh': 'gemini-4-hydrogen-xhigh',
  'gemini 4 hydrogen extra high': 'gemini-4-hydrogen-xhigh',
  'gemini 4 hydrogen (extra high)': 'gemini-4-hydrogen-xhigh',
  'gemini 4 hydrogen (xhigh)': 'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-tiered-high': 'gemini-4-hydrogen-high',
  'gemini 4 hydrogen high': 'gemini-4-hydrogen-high',
  'gemini 4 hydrogen (high)': 'gemini-4-hydrogen-high',
  'gemini-4-helium': 'gemini-4-helium-high',
  'gemini-helium': 'gemini-4-helium-high',
  'gemini helium': 'gemini-4-helium-high',
  'gemini 4 helium': 'gemini-4-helium-high',
  'gemini-helium-high': 'gemini-4-helium-high',
  'gemini helium high': 'gemini-4-helium-high',
  'gemini helium (high)': 'gemini-4-helium-high',
  'gemini 4 helium high': 'gemini-4-helium-high',
  'gemini 4 helium (high)': 'gemini-4-helium-high',
  'gemini-helium-medium': 'gemini-4-helium-medium',
  'gemini helium medium': 'gemini-4-helium-medium',
  'gemini helium (medium)': 'gemini-4-helium-medium',
  'gemini 4 helium medium': 'gemini-4-helium-medium',
  'gemini 4 helium (medium)': 'gemini-4-helium-medium',
  'gemini-helium-low': 'gemini-4-helium-low',
  'gemini helium low': 'gemini-4-helium-low',
  'gemini helium (low)': 'gemini-4-helium-low',
  'gemini 4 helium low': 'gemini-4-helium-low',
  'gemini 4 helium (low)': 'gemini-4-helium-low',
  'gemini-helium-xhigh': 'gemini-4-helium-xhigh',
  'gemini-helium-tiered-xhigh': 'gemini-4-helium-xhigh',
  'gemini-4-helium-extra-high': 'gemini-4-helium-xhigh',
  'gemini helium extra high': 'gemini-4-helium-xhigh',
  'gemini helium (extra high)': 'gemini-4-helium-xhigh',
  'gemini helium (xhigh)': 'gemini-4-helium-xhigh',
  'gemini 4 helium extra high': 'gemini-4-helium-xhigh',
  'gemini 4 helium (extra high)': 'gemini-4-helium-xhigh',
  'gemini 4 helium (xhigh)': 'gemini-4-helium-xhigh',
  'claude-opus-5-5-medium': 'claude-opus-5-5-medium',
  'claude-opus-5-5-high': 'claude-opus-5-5-high'
}

export function lookupBuiltinEnumModel(rawKey: string): string | null {
  return BUILTIN_ENUM_MODELS[rawKey.trim()] ?? null
}

export function lookupResponseModel(responseModel: string): string | null {
  return RESPONSE_MODEL_ALIASES[responseModel.trim().toLowerCase()] ?? null
}

export function canonicalizeModelId(raw: string): string {
  const trimmed = raw.trim()
  const mappedResp = lookupResponseModel(trimmed)
  if (mappedResp) return mappedResp
  const mappedEnum = lookupBuiltinEnumModel(trimmed)
  if (mappedEnum) return mappedEnum
  return trimmed.toLowerCase()
}

function isPlaceholderOrNumeric(s: string): boolean {
  const t = s.trim()
  if (!t) return true
  const upper = t.toUpperCase()
  if (upper === 'UNKNOWN' || upper.startsWith('MODEL_PLACEHOLDER_')) return true
  return /^\d+$/.test(t)
}

function lookupDynamicEnumMap(
  rawEnum: string,
  dynamicMap: ReadonlyMap<string, string>
): string | null {
  const key = rawEnum.trim()
  if (!key) return null
  const direct = dynamicMap.get(key)
  if (direct && !isPlaceholderOrNumeric(direct)) {
    return canonicalizeModelId(direct)
  }
  if (/^\d+$/.test(key)) {
    const num = Number(key)
    if (num >= 1000) {
      const placeholder = `MODEL_PLACEHOLDER_M${num - 1000}`
      const found = dynamicMap.get(placeholder)
      if (found && !isPlaceholderOrNumeric(found)) {
        return canonicalizeModelId(found)
      }
    }
  }
  return null
}

function fallbackEnumSlug(rawEnum: string): string | null {
  const trimmed = rawEnum.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed)
    if (num >= 1000) return `model-m${num - 1000}`
    if (num > 0) return `model-${num}`
    return null
  }
  const upper = trimmed.toUpperCase()
  if (upper.startsWith('MODEL_PLACEHOLDER_M')) {
    const suffix = upper.slice('MODEL_PLACEHOLDER_M'.length)
    if (suffix && /^[A-Z0-9]+$/.test(suffix)) {
      return `model-m${suffix.toLowerCase()}`
    }
  }
  if (upper.startsWith('MODEL_PLACEHOLDER_')) {
    const suffix = upper
      .slice('MODEL_PLACEHOLDER_'.length)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (suffix) return `model-${suffix}`
  }
  return null
}

function geminiFamily(id: string): string | null {
  if (id === 'gemini-pro-orchestrator-neon') return id
  if (!id.startsWith('gemini-4-')) return null
  return id.slice('gemini-4-'.length).split('-', 1)[0] || null
}

const EXACT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'gemini-3.8-flash-high': 'Gemini 3.8 Flash (High)',
  'gemini-3.8-flash-tiered': 'Gemini 3.8 Flash (Tiered)',
  'gemini-4-argon-high': 'Gemini 4 Argon (High)',
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
  'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
  'claude-opus-5-5-medium': 'Claude Opus 5.5 (Medium)',
  'gpt-oss-120b-medium': 'GPT-OSS 120B (Medium)'
}

const TIER_SUFFIXES: Readonly<Record<string, string>> = {
  high: '(High)',
  medium: '(Medium)',
  low: '(Low)',
  tiered: '(Tiered)',
  xhigh: '(XHigh)',
  minimal: '(Minimal)'
}

export function formatModelDisplayName(modelId: string): string {
  const trimmed = modelId.trim()
  if (!trimmed || trimmed.toLowerCase() === 'unknown') return 'Unknown'
  const lowerAll = trimmed.toLowerCase()
  if (EXACT_DISPLAY_NAMES[lowerAll]) return EXACT_DISPLAY_NAMES[lowerAll]!

  const parts = trimmed.split('-').filter(Boolean)
  if (parts.length === 0) return 'Unknown'

  let bodyParts = parts
  let tierSuffix: string | null = null
  if (parts.length >= 2) {
    const lastLower = parts[parts.length - 1]!.toLowerCase()
    if (TIER_SUFFIXES[lastLower]) {
      bodyParts = parts.slice(0, -1)
      tierSuffix = TIER_SUFFIXES[lastLower]!
    }
  }

  if (
    bodyParts.length === 3 &&
    bodyParts[0]!.toLowerCase() === 'gemini' &&
    bodyParts[1] === '4' &&
    bodyParts[2]!.toLowerCase() === 'helium'
  ) {
    bodyParts = ['gemini', 'helium']
  }

  const formattedTokens: string[] = []
  for (let i = 0; i < bodyParts.length; i++) {
    const tok = bodyParts[i]!
    const lower = tok.toLowerCase()
    if (/^\d+$/.test(tok) && i + 1 < bodyParts.length && /^\d+$/.test(bodyParts[i + 1]!)) {
      formattedTokens.push(`${tok}.${bodyParts[i + 1]!}`)
      i += 1
      continue
    }
    if (lower === 'gpt') formattedTokens.push('GPT')
    else if (lower === 'oss') formattedTokens.push('OSS')
    else if (lower === 'ai') formattedTokens.push('AI')
    else if (lower === 'llm') formattedTokens.push('LLM')
    else if (/^m\d+$/.test(lower)) formattedTokens.push(lower.toUpperCase())
    else if (/^\d+b$/.test(lower)) formattedTokens.push(lower.toUpperCase())
    else formattedTokens.push(tok[0]!.toUpperCase() + tok.slice(1))
  }

  let out = formattedTokens.join(' ')
  if (tierSuffix) {
    out = out ? `${out} ${tierSuffix}` : tierSuffix
  }
  return out
}

export function resolveAntigravityModelInfo(input: ModelResolutionInput): ResolvedModelInfo {
  const friendlyTrimmed = input.friendlyModel?.trim() || null
  const effectiveRawEnum =
    input.rawModelEnum?.trim() ||
    (friendlyTrimmed && isPlaceholderOrNumeric(friendlyTrimmed) ? friendlyTrimmed : null)

  const response =
    input.responseModel && !isPlaceholderOrNumeric(input.responseModel)
      ? canonicalizeModelId(input.responseModel)
      : null

  const compatible = (candidate: string): boolean => {
    if (!response) return true
    const famA = geminiFamily(response)
    const famB = geminiFamily(candidate)
    if (famA && famB) return famA === famB
    return true
  }

  let modelId: string | null = null
  if (friendlyTrimmed && !isPlaceholderOrNumeric(friendlyTrimmed)) {
    const c = canonicalizeModelId(friendlyTrimmed)
    if (compatible(c)) modelId = c
  }
  if (!modelId && effectiveRawEnum && input.dynamicEnumMap) {
    const dyn = lookupDynamicEnumMap(effectiveRawEnum, input.dynamicEnumMap)
    if (dyn && compatible(dyn)) modelId = dyn
  }
  if (!modelId && effectiveRawEnum) {
    const builtin = lookupBuiltinEnumModel(effectiveRawEnum)
    if (builtin && compatible(builtin)) modelId = builtin
  }
  if (!modelId && response) {
    modelId = response
  }
  if (!modelId && effectiveRawEnum) {
    modelId = fallbackEnumSlug(effectiveRawEnum)
  }
  const finalId = modelId ?? 'unknown'
  return {
    modelId: finalId,
    displayName: formatModelDisplayName(finalId)
  }
}

/**
 * Normalizes Codex model names matching `cockpit-tools/codex_session_usage.rs`:
 * strips provider prefix (`provider/model`) and trailing `-YYYY-MM-DD` / `-YYYYMMDD` suffixes.
 */
export function normalizeCodexModel(raw: string): string {
  let name = raw.trim().toLowerCase()
  const slashIdx = name.lastIndexOf('/')
  if (slashIdx >= 0) {
    name = name.slice(slashIdx + 1)
  }
  if (/-\d{4}-\d{2}-\d{2}$/.test(name) && name.length > 11) {
    name = name.slice(0, -11)
  } else if (/-\d{8}$/.test(name) && name.length > 9) {
    name = name.slice(0, -9)
  }
  return name || 'default'
}
