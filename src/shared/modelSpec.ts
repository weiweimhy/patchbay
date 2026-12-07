const KNOWN_EFFORT_LEVELS = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
])

export const MODEL_EFFORT_DELIMITER = '::'

export interface ParsedModelEffortSpec {
  baseModel: string | null
  effort: string | null
}

/**
 * Parses an optional `<modelId>::<effort>` encoding used to carry per-session reasoning effort
 * for engines (like Codex) whose CLI exposes effort separately from model ID, without altering
 * the SQLite schema. Plain model IDs pass through untouched.
 */
export function parseModelEffortSpec(rawModel: string | null | undefined): ParsedModelEffortSpec {
  const trimmed = rawModel?.trim() ?? ''
  if (!trimmed) return { baseModel: null, effort: null }
  const delimIdx = trimmed.lastIndexOf(MODEL_EFFORT_DELIMITER)
  if (delimIdx > 0) {
    const base = trimmed.slice(0, delimIdx).trim()
    const suffix = trimmed.slice(delimIdx + MODEL_EFFORT_DELIMITER.length).trim().toLowerCase()
    if (base && KNOWN_EFFORT_LEVELS.has(suffix)) {
      return { baseModel: base, effort: suffix }
    }
  }
  return { baseModel: trimmed, effort: null }
}

/**
 * Formats a model ID + reasoning effort into a storable session model string.
 * When the chosen effort matches the model's default effort (or is omitted), stores the bare model ID.
 */
export function formatModelEffortSpec(
  baseModel: string,
  effort: string | null | undefined,
  defaultEffort?: string | null
): string {
  const cleanBase = baseModel.trim()
  const cleanEffort = effort?.trim().toLowerCase() ?? ''
  const cleanDefault = defaultEffort?.trim().toLowerCase() ?? ''
  if (!cleanEffort || (cleanDefault && cleanEffort === cleanDefault)) {
    return cleanBase
  }
  return `${cleanBase}${MODEL_EFFORT_DELIMITER}${cleanEffort}`
}

/**
 * Resolves effective model ID and thoughtLevel for an adapter invocation.
 * Explicit thoughtLevel (e.g. from workflow step config) always wins over encoded suffix.
 */
export function resolveAdapterModelAndEffort(
  rawModel: string | null | undefined,
  explicitThoughtLevel?: string | null
): { model: string | null; thoughtLevel: string | null } {
  const parsed = parseModelEffortSpec(rawModel)
  const explicit = explicitThoughtLevel?.trim() || null
  return {
    model: parsed.baseModel,
    thoughtLevel: explicit ?? parsed.effort
  }
}

const EFFORT_DISPLAY_LABELS: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra'
}

export function formatEffortLabel(effort: string): string {
  const trimmed = effort.trim()
  if (!trimmed) return trimmed
  const mapped = EFFORT_DISPLAY_LABELS[trimmed.toLowerCase()]
  if (mapped) return mapped
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}
