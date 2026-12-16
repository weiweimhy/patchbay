import { pad2 } from './runtimeGuards'

export interface PromptTemplate {
  /** Stable unique identifier for list editing / reordering. */
  id: string
  /** Trigger word without leading `/` (e.g. `rvd`, `push`). Stored normalized. */
  trigger: string
  /** Short human-readable label / description shown in `/` popup (e.g. `Diff 守门`). */
  description: string
  /** Full prompt text inserted into composer when `/<trigger>` is selected. */
  content: string
  /** Last updated timestamp (Unix ms). */
  updatedAt: number
}

export const MAX_PROMPT_TEMPLATES = 200
export const MAX_PROMPT_TEMPLATE_TRIGGER_LENGTH = 48
export const MAX_PROMPT_TEMPLATE_DESC_LENGTH = 120
export const MAX_PROMPT_TEMPLATE_CONTENT_LENGTH = 20_000
export const MAX_PROMPT_TEMPLATES_IMPORT_BYTES = 5 * 1024 * 1024
export const PROMPT_TEMPLATES_EXPORT_SCHEMA = 'patchbay.prompt-templates.v1' as const

export type PromptTemplatesImportMode = 'merge-skip' | 'merge-overwrite' | 'replace'

export interface PromptTemplatesExportItem {
  trigger: string
  description: string
  content: string
  updatedAt?: number
}

export interface PromptTemplatesExportPayload {
  schema: typeof PROMPT_TEMPLATES_EXPORT_SCHEMA
  exportedAt: string
  count: number
  templates: PromptTemplatesExportItem[]
}

export interface ParsedPromptTemplateCandidate {
  trigger: string
  description: string
  content: string
  updatedAt: number
}

export type PromptTemplatesImportParseResult =
  | {
      ok: true
      templates: ParsedPromptTemplateCandidate[]
      totalRawCount: number
      skippedInvalidCount: number
      skippedDuplicateInFileCount: number
      truncatedByMaxCount: number
      truncatedFieldCount: number
      sourceFormat: 'patchbay-export' | 'settings-object' | 'raw-array'
    }
  | {
      ok: false
      error: string
    }

export interface PromptTemplatesImportPlan {
  nextTemplates: PromptTemplate[]
  addedCount: number
  overwrittenCount: number
  skippedConflictCount: number
  removedCount: number
  truncatedCount: number
  conflictTriggers: string[]
}

/**
 * Built-in workbench slash command names (without leading `/`) used to show a non-blocking
 * overlap hint when the user creates a template sharing the same trigger.
 */
export const RESERVED_WORKBENCH_COMMAND_TRIGGERS: ReadonlySet<string> = new Set([
  'compact',
  'switch',
  'workflow',
  'export',
  'readonly',
  'approve',
  'auto',
  'turbo',
  'usage',
  'diff',
  'model',
  'new',
  'clear',
  'settings',
  'btw'
])

export interface PromptTemplateTriggerValidation {
  valid: boolean
  normalized: string
  error?: string
  overlapsBuiltIn?: boolean
}

export interface PromptTemplateValidationResult {
  valid: boolean
  normalizedTrigger: string
  error?: string
  warning?: string
}

/**
 * Strips leading slashes and surrounding whitespace, and lowercases ASCII characters
 * while keeping Unicode letters/CJK intact.
 */
export function normalizePromptTemplateTrigger(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, '').trim()
  return trimmed.toLowerCase()
}

export function validatePromptTemplateTrigger(raw: string): PromptTemplateTriggerValidation {
  const normalized = normalizePromptTemplateTrigger(raw)
  if (!normalized) {
    return { valid: false, normalized: '', error: '触发词不能为空（例如 rvd、push）' }
  }
  if (normalized.length > MAX_PROMPT_TEMPLATE_TRIGGER_LENGTH) {
    return {
      valid: false,
      normalized,
      error: `触发词长度不能超过 ${MAX_PROMPT_TEMPLATE_TRIGGER_LENGTH} 个字符`
    }
  }
  if (/[\s/\\@$]/.test(normalized) || hasControlChars(normalized)) {
    return {
      valid: false,
      normalized,
      error: '触发词不能包含空格、斜杠（/、\\）、@、$ 或控制字符'
    }
  }
  return {
    valid: true,
    normalized,
    overlapsBuiltIn: RESERVED_WORKBENCH_COMMAND_TRIGGERS.has(normalized)
  }
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function validatePromptTemplateInput(
  input: { trigger: string; description?: string; content: string },
  existingTemplates: readonly PromptTemplate[],
  editingId?: string | null
): PromptTemplateValidationResult {
  const triggerCheck = validatePromptTemplateTrigger(input.trigger)
  if (!triggerCheck.valid) {
    return {
      valid: false,
      normalizedTrigger: triggerCheck.normalized,
      error: triggerCheck.error
    }
  }

  const desc = (input.description ?? '').trim()
  if (desc.length > MAX_PROMPT_TEMPLATE_DESC_LENGTH) {
    return {
      valid: false,
      normalizedTrigger: triggerCheck.normalized,
      error: `说明长度不能超过 ${MAX_PROMPT_TEMPLATE_DESC_LENGTH} 个字符`
    }
  }

  const content = input.content.replace(/\r\n/g, '\n')
  if (!content.trim()) {
    return {
      valid: false,
      normalizedTrigger: triggerCheck.normalized,
      error: '提示词内容不能为空'
    }
  }
  if (content.length > MAX_PROMPT_TEMPLATE_CONTENT_LENGTH) {
    return {
      valid: false,
      normalizedTrigger: triggerCheck.normalized,
      error: `提示词内容长度不能超过 ${MAX_PROMPT_TEMPLATE_CONTENT_LENGTH} 个字符`
    }
  }

  const duplicate = existingTemplates.find(
    (tpl) =>
      tpl.id !== editingId &&
      normalizePromptTemplateTrigger(tpl.trigger) === triggerCheck.normalized
  )
  if (duplicate) {
    return {
      valid: false,
      normalizedTrigger: triggerCheck.normalized,
      error: `触发词 /${triggerCheck.normalized} 已存在，请更换其他短词`
    }
  }

  return {
    valid: true,
    normalizedTrigger: triggerCheck.normalized,
    warning: triggerCheck.overlapsBuiltIn
      ? `/${triggerCheck.normalized} 与内置工作台命令同名，输入时模板会优先排在最前`
      : undefined
  }
}

export function createPromptTemplateId(): string {
  return `pt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function sanitizePromptTemplates(raw: unknown): PromptTemplate[] {
  if (!Array.isArray(raw)) return []
  const seenIds = new Set<string>()
  const seenTriggers = new Set<string>()
  const result: PromptTemplate[] = []

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]
    if (!entry || typeof entry !== 'object') continue
    const candidate = entry as Partial<PromptTemplate>
    const rawTrigger = typeof candidate.trigger === 'string' ? candidate.trigger : ''
    const triggerCheck = validatePromptTemplateTrigger(rawTrigger)
    if (!triggerCheck.valid) continue
    if (seenTriggers.has(triggerCheck.normalized)) continue

    const rawContent =
      typeof candidate.content === 'string' ? candidate.content.replace(/\r\n/g, '\n') : ''
    if (rawContent.includes('\0')) continue
    const content = rawContent.slice(0, MAX_PROMPT_TEMPLATE_CONTENT_LENGTH)
    if (!content.trim()) continue

    const rawDesc =
      typeof candidate.description === 'string'
        ? candidate.description.replace(/\0/g, '').trim()
        : ''
    const description = rawDesc.slice(0, MAX_PROMPT_TEMPLATE_DESC_LENGTH)

    let id =
      typeof candidate.id === 'string' && candidate.id.trim() && !candidate.id.includes('\0')
        ? candidate.id.trim()
        : `pt_legacy_${i}_${triggerCheck.normalized}`
    if (seenIds.has(id)) {
      id = `${id}_${i}`
    }

    const updatedAt =
      typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
        ? Math.max(0, Math.floor(candidate.updatedAt))
        : 0

    seenIds.add(id)
    seenTriggers.add(triggerCheck.normalized)
    result.push({
      id,
      trigger: triggerCheck.normalized,
      description,
      content,
      updatedAt
    })
    if (result.length >= MAX_PROMPT_TEMPLATES) break
  }

  return result
}

export function arePromptTemplatesEqual(
  a: readonly PromptTemplate[],
  b: readonly PromptTemplate[]
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.id !== right.id ||
      normalizePromptTemplateTrigger(left.trigger) !==
        normalizePromptTemplateTrigger(right.trigger) ||
      left.description.trim() !== right.description.trim() ||
      left.content.replace(/\r\n/g, '\n') !== right.content.replace(/\r\n/g, '\n')
    ) {
      return false
    }
  }
  return true
}

/**
 * Formats a compact single-line preview of multi-line prompt template content
 * for slash palette subtitles and compact list rows.
 */
export function buildPromptTemplatePreview(content: string, maxLength = 96): string {
  const singleLine = content.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxLength) return singleLine
  return `${singleLine.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

export const SAMPLE_PROMPT_TEMPLATES: ReadonlyArray<{
  trigger: string
  description: string
  content: string
}> = [
  {
    trigger: 'push',
    description: '提交推送',
    content: '提交推送'
  },
  {
    trigger: 'rvd',
    description: 'Diff 守门',
    content:
      '使用 code-review 技能，按【Diff 变更审查】模式审查当前未提交改动（或对比 main 的 diff），全程只读。\n只报本次引入或放大的真实缺陷、并发/资源/安全隐患与回归风险，不报风格偏好；按 P0/P1/P2 给出位置、触发条件、后果与修复方向。'
  }
]

export function buildPromptTemplatesExportFileName(now: Date = new Date()): string {
  const yyyy = now.getFullYear()
  const mm = pad2(now.getMonth() + 1)
  const dd = pad2(now.getDate())
  const hh = pad2(now.getHours())
  const mi = pad2(now.getMinutes())
  const ss = pad2(now.getSeconds())
  return `patchbay-prompt-templates-${yyyy}${mm}${dd}-${hh}${mi}${ss}.json`
}

export function serializePromptTemplatesExport(
  templates: readonly PromptTemplate[],
  exportedAt: Date = new Date()
): string {
  const sanitized = sanitizePromptTemplates(templates)
  const items: PromptTemplatesExportItem[] = sanitized.map((tpl) => ({
    trigger: tpl.trigger,
    description: tpl.description,
    content: tpl.content,
    updatedAt: tpl.updatedAt
  }))
  const payload: PromptTemplatesExportPayload = {
    schema: PROMPT_TEMPLATES_EXPORT_SCHEMA,
    exportedAt: exportedAt.toISOString(),
    count: items.length,
    templates: items
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

export function parsePromptTemplatesImportJson(rawJson: string): PromptTemplatesImportParseResult {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, error: '导入文件内容为空，请选择有效的 JSON 文件' }
  }

  const cleaned = rawJson.charCodeAt(0) === 0xfeff ? rawJson.slice(1) : rawJson
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return { ok: false, error: '文件不是有效的 JSON 格式，请检查文件内容' }
  }

  let rawList: unknown[] | null = null
  let sourceFormat: 'patchbay-export' | 'settings-object' | 'raw-array' = 'raw-array'

  if (Array.isArray(parsed)) {
    rawList = parsed
    sourceFormat = 'raw-array'
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.templates)) {
      rawList = obj.templates
      sourceFormat = 'patchbay-export'
    } else if (Array.isArray(obj.promptTemplates)) {
      rawList = obj.promptTemplates
      sourceFormat = 'settings-object'
    }
  }

  if (!rawList) {
    return {
      ok: false,
      error: '未在 JSON 中找到快捷提示词列表（需为模板数组，或包含 templates / promptTemplates 字段的对象）'
    }
  }

  if (rawList.length === 0) {
    return { ok: false, error: '导入文件中不包含任何快捷提示词模板' }
  }

  const seenTriggers = new Set<string>()
  const templates: ParsedPromptTemplateCandidate[] = []
  let skippedInvalidCount = 0
  let skippedDuplicateInFileCount = 0
  let truncatedByMaxCount = 0
  let truncatedFieldCount = 0

  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      skippedInvalidCount++
      continue
    }
    const candidate = entry as Record<string, unknown>
    const rawTrigger = typeof candidate.trigger === 'string' ? candidate.trigger : ''
    const triggerCheck = validatePromptTemplateTrigger(rawTrigger)
    if (!triggerCheck.valid) {
      skippedInvalidCount++
      continue
    }

    const rawContent =
      typeof candidate.content === 'string' ? candidate.content.replace(/\r\n/g, '\n') : ''
    if (rawContent.includes('\0')) {
      skippedInvalidCount++
      continue
    }
    const content = rawContent.slice(0, MAX_PROMPT_TEMPLATE_CONTENT_LENGTH)
    if (!content.trim()) {
      skippedInvalidCount++
      continue
    }

    if (seenTriggers.has(triggerCheck.normalized)) {
      skippedDuplicateInFileCount++
      continue
    }

    if (templates.length >= MAX_PROMPT_TEMPLATES) {
      truncatedByMaxCount++
      continue
    }

    const rawDesc =
      typeof candidate.description === 'string'
        ? candidate.description.replace(/\0/g, '').trim()
        : ''
    const description = rawDesc.slice(0, MAX_PROMPT_TEMPLATE_DESC_LENGTH)
    if (
      rawDesc.length > MAX_PROMPT_TEMPLATE_DESC_LENGTH ||
      rawContent.length > MAX_PROMPT_TEMPLATE_CONTENT_LENGTH
    ) {
      truncatedFieldCount++
    }
    const updatedAt =
      typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
        ? Math.max(0, Math.floor(candidate.updatedAt))
        : 0

    seenTriggers.add(triggerCheck.normalized)
    templates.push({
      trigger: triggerCheck.normalized,
      description,
      content,
      updatedAt
    })
  }

  if (templates.length === 0) {
    return {
      ok: false,
      error: `文件中共 ${rawList.length} 条记录，但均缺少有效的触发词或提示词内容`
    }
  }

  return {
    ok: true,
    templates,
    totalRawCount: rawList.length,
    skippedInvalidCount,
    skippedDuplicateInFileCount,
    truncatedByMaxCount,
    truncatedFieldCount,
    sourceFormat
  }
}

export function planPromptTemplatesImport(
  existing: readonly PromptTemplate[],
  incoming: readonly ParsedPromptTemplateCandidate[],
  mode: PromptTemplatesImportMode,
  options?: { now?: number; createId?: () => string }
): PromptTemplatesImportPlan {
  const now = options?.now ?? Date.now()
  const createId = options?.createId ?? createPromptTemplateId

  const existingByTrigger = new Map<string, number>()
  existing.forEach((tpl, idx) => {
    existingByTrigger.set(normalizePromptTemplateTrigger(tpl.trigger), idx)
  })

  const conflictTriggers: string[] = []
  for (const item of incoming) {
    const normalized = normalizePromptTemplateTrigger(item.trigger)
    if (existingByTrigger.has(normalized)) {
      conflictTriggers.push(normalized)
    }
  }

  if (mode === 'replace') {
    const accepted = incoming.slice(0, MAX_PROMPT_TEMPLATES)
    const nextTemplates: PromptTemplate[] = accepted.map((item, idx) => ({
      id: createId(),
      trigger: normalizePromptTemplateTrigger(item.trigger),
      description: item.description,
      content: item.content,
      updatedAt: item.updatedAt > 0 ? item.updatedAt : now + idx
    }))
    return {
      nextTemplates,
      addedCount: nextTemplates.length,
      overwrittenCount: 0,
      skippedConflictCount: 0,
      removedCount: existing.length,
      truncatedCount: Math.max(0, incoming.length - MAX_PROMPT_TEMPLATES),
      conflictTriggers
    }
  }

  const nextTemplates: PromptTemplate[] = existing.map((tpl) => ({ ...tpl }))
  let addedCount = 0
  let overwrittenCount = 0
  let skippedConflictCount = 0
  let truncatedCount = 0

  incoming.forEach((item, idx) => {
    const normalized = normalizePromptTemplateTrigger(item.trigger)
    const existingIdx = existingByTrigger.get(normalized)
    if (existingIdx !== undefined) {
      if (mode === 'merge-overwrite') {
        const target = nextTemplates[existingIdx]
        if (target) {
          nextTemplates[existingIdx] = {
            ...target,
            trigger: normalized,
            description: item.description,
            content: item.content,
            updatedAt: item.updatedAt > 0 ? item.updatedAt : now + idx
          }
          overwrittenCount++
        }
      } else {
        skippedConflictCount++
      }
      return
    }

    if (nextTemplates.length >= MAX_PROMPT_TEMPLATES) {
      truncatedCount++
      return
    }

    existingByTrigger.set(normalized, nextTemplates.length)
    nextTemplates.push({
      id: createId(),
      trigger: normalized,
      description: item.description,
      content: item.content,
      updatedAt: item.updatedAt > 0 ? item.updatedAt : now + idx
    })
    addedCount++
  })

  return {
    nextTemplates,
    addedCount,
    overwrittenCount,
    skippedConflictCount,
    removedCount: 0,
    truncatedCount,
    conflictTriggers
  }
}
