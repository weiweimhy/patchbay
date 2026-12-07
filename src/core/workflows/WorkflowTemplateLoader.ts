import fs from 'node:fs'
import { stripUtf8Bom } from '../files/FileTreeService'
import path from 'node:path'
import type { EngineId, UnifiedMode, WorkflowStepExecutor } from '@shared/events'
import type { WorkflowStepDefinition, WorkflowTemplate } from '@shared/types'
import {
  assertSafeHandoffFileName,
  buildDefaultStepOutputFileName
} from '../handoff/HandoffStore'
import type { PatchbayPaths } from '../paths'
import { getBuiltinWorkflowTemplates } from './builtinTemplates'

export interface WorkflowTemplateLoadError {
  filePath: string
  message: string
}

const VALID_ENGINES = new Set<EngineId>(['agy', 'codex'])
const VALID_MODES = new Set<UnifiedMode>(['read-only', 'approve-edits', 'auto', 'turbo'])
const VALID_EXECUTORS = new Set<WorkflowStepExecutor>(['adapter', 'codex-exec'])
const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const STEP_REF_REGEX = /\{\{\s*step:([a-zA-Z0-9_-]+)\s*\}\}/g

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function parseOptionalPositiveInt(
  value: unknown,
  fieldName: string,
  templateId: string
): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`模板 ${templateId} 的 ${fieldName} 必须为正整数或 null`)
  }
  return value
}

/**
 * Splits steps into consecutive execution batches matching WorkflowOrchestrator semantics:
 * - Consecutive steps sharing the same non-empty parallelGroup execute concurrently in one batch.
 * - Steps with null/empty parallelGroup execute serially in a single-element batch.
 */
export function groupStepsIntoBatches(steps: WorkflowStepDefinition[]): WorkflowStepDefinition[][] {
  const batches: WorkflowStepDefinition[][] = []
  for (const step of steps) {
    const group = step.parallelGroup?.trim() || null
    const prevBatch = batches[batches.length - 1]
    const prevGroup = prevBatch?.[0]?.parallelGroup?.trim() || null
    if (group && prevBatch && prevGroup === group) {
      prevBatch.push(step)
    } else {
      batches.push([step])
    }
  }
  return batches
}

/**
 * Parses and strictly validates a zero-dependency JSON workflow template.
 */
export function parseAndValidateWorkflowTemplate(
  rawJson: string,
  filePath: string | null = null
): WorkflowTemplate {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripUtf8Bom(rawJson))
  } catch (err) {
    throw new Error(
      `模板 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`
    )
  }

  const root = asRecord(parsed)
  if (!root) {
    throw new Error('模板顶层必须是 JSON 对象')
  }

  const id = typeof root.id === 'string' ? root.id.trim() : ''
  if (!id || !SAFE_ID_PATTERN.test(id)) {
    throw new Error(`模板 id 非法（仅允许字母/数字/下划线/短横线，1–64 字符）：${String(root.id ?? '')}`)
  }

  const name = typeof root.name === 'string' ? root.name.trim() : ''
  if (!name) {
    throw new Error(`模板 ${id} 缺少有效的 name 字段`)
  }

  const description = typeof root.description === 'string' ? root.description.trim() : ''

  if (root.version !== 1) {
    throw new Error(`模板 ${id} 仅支持 version: 1，实际收到：${String(root.version)}`)
  }

  const maxTotalTokens = parseOptionalPositiveInt(root.maxTotalTokens, 'maxTotalTokens', id)
  const maxStepsExecuted = parseOptionalPositiveInt(root.maxStepsExecuted, 'maxStepsExecuted', id)

  if (!Array.isArray(root.steps) || root.steps.length === 0) {
    throw new Error(`模板 ${id} 必须包含至少一个步骤（steps 非空数组）`)
  }

  const seenStepIds = new Set<string>()
  const seenOutputFiles = new Set<string>()
  const steps: WorkflowStepDefinition[] = []

  for (let i = 0; i < root.steps.length; i++) {
    const stepObj = asRecord(root.steps[i])
    if (!stepObj) {
      throw new Error(`模板 ${id} 第 ${i + 1} 步必须是对象`)
    }

    const stepId = typeof stepObj.id === 'string' ? stepObj.id.trim() : ''
    if (!stepId || !SAFE_ID_PATTERN.test(stepId)) {
      throw new Error(`模板 ${id} 第 ${i + 1} 步 id 非法：${String(stepObj.id ?? '')}`)
    }
    if (seenStepIds.has(stepId)) {
      throw new Error(`模板 ${id} 存在重复步骤 id：${stepId}`)
    }
    seenStepIds.add(stepId)

    const stepName = typeof stepObj.name === 'string' ? stepObj.name.trim() : ''
    if (!stepName) {
      throw new Error(`模板 ${id} 步骤 ${stepId} 缺少有效 name`)
    }

    const engine = stepObj.engine as EngineId
    if (!VALID_ENGINES.has(engine)) {
      throw new Error(`模板 ${id} 步骤 ${stepId} 的 engine 必须为 agy 或 codex`)
    }

    const executor: WorkflowStepExecutor =
      stepObj.executor === undefined || stepObj.executor === null
        ? 'adapter'
        : (stepObj.executor as WorkflowStepExecutor)
    if (!VALID_EXECUTORS.has(executor)) {
      throw new Error(`模板 ${id} 步骤 ${stepId} 的 executor 必须为 adapter 或 codex-exec`)
    }
    if (executor === 'codex-exec' && engine !== 'codex') {
      throw new Error(`模板 ${id} 步骤 ${stepId} 使用 codex-exec 时 engine 必须为 codex`)
    }

    const mode = stepObj.mode as UnifiedMode
    if (!VALID_MODES.has(mode)) {
      throw new Error(
        `模板 ${id} 步骤 ${stepId} 的 mode 必须为 read-only、approve-edits、auto 或 turbo`
      )
    }

    const promptTemplate =
      typeof stepObj.promptTemplate === 'string' ? stepObj.promptTemplate.trim() : ''
    if (!promptTemplate) {
      throw new Error(`模板 ${id} 步骤 ${stepId} 缺少非空 promptTemplate`)
    }

    let model: string | null = null
    if (stepObj.model !== undefined && stepObj.model !== null) {
      if (typeof stepObj.model !== 'string') {
        throw new Error(`模板 ${id} 步骤 ${stepId} 的 model 必须为字符串或 null`)
      }
      model = stepObj.model.trim() || null
    }

    let thoughtLevel: string | null = null
    if (stepObj.thoughtLevel !== undefined && stepObj.thoughtLevel !== null) {
      if (typeof stepObj.thoughtLevel !== 'string') {
        throw new Error(`模板 ${id} 步骤 ${stepId} 的 thoughtLevel 必须为字符串或 null`)
      }
      thoughtLevel = stepObj.thoughtLevel.trim() || null
    }

    let parallelGroup: string | null = null
    if (stepObj.parallelGroup !== undefined && stepObj.parallelGroup !== null) {
      if (typeof stepObj.parallelGroup !== 'string') {
        throw new Error(`模板 ${id} 步骤 ${stepId} 的 parallelGroup 必须为字符串或 null`)
      }
      parallelGroup = stepObj.parallelGroup.trim() || null
    }

    let outputFileName: string
    if (stepObj.outputFileName !== undefined && stepObj.outputFileName !== null) {
      if (typeof stepObj.outputFileName !== 'string') {
        throw new Error(`模板 ${id} 步骤 ${stepId} 的 outputFileName 必须为字符串`)
      }
      outputFileName = assertSafeHandoffFileName(stepObj.outputFileName)
    } else {
      outputFileName = buildDefaultStepOutputFileName(i, stepId)
    }

    const normalizedFileKey = outputFileName.toLowerCase()
    if (seenOutputFiles.has(normalizedFileKey)) {
      throw new Error(`模板 ${id} 存在重复的 outputFileName：${outputFileName}`)
    }
    seenOutputFiles.add(normalizedFileKey)

    let continueOnError = false
    if (stepObj.continueOnError !== undefined) {
      if (typeof stepObj.continueOnError !== 'boolean') {
        throw new Error(`模板 ${id} 步骤 ${stepId} 的 continueOnError 必须为布尔值`)
      }
      continueOnError = stepObj.continueOnError
    }

    steps.push({
      id: stepId,
      name: stepName,
      engine,
      executor,
      mode,
      model,
      thoughtLevel,
      promptTemplate,
      parallelGroup,
      outputFileName,
      continueOnError
    })
  }

  // Validate {{step:<refId>}} references: must only refer to steps from earlier batches
  const batches = groupStepsIntoBatches(steps)
  const completedStepIds = new Set<string>()
  for (const batch of batches) {
    for (const step of batch) {
      STEP_REF_REGEX.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = STEP_REF_REGEX.exec(step.promptTemplate)) !== null) {
        const refId = match[1]
        if (!completedStepIds.has(refId)) {
          throw new Error(
            `模板 ${id} 步骤 ${step.id} 引用了尚未前置完成的步骤 {{step:${refId}}}（不可引用自身、同并行组或后续步骤）`
          )
        }
      }
    }
    for (const step of batch) {
      completedStepIds.add(step.id)
    }
  }

  return {
    id,
    name,
    description,
    version: 1,
    builtin: false,
    filePath,
    maxTotalTokens,
    maxStepsExecuted,
    steps
  }
}

/**
 * Loads builtin templates plus custom zero-dependency JSON templates from:
 *   %APPDATA%\patchbay\workflows\*.json
 */
export class WorkflowTemplateLoader {
  private templates: WorkflowTemplate[] = []
  private loadErrors: WorkflowTemplateLoadError[] = []
  private loaded = false

  constructor(private readonly paths: PatchbayPaths) {}

  listTemplates(): WorkflowTemplate[] {
    if (!this.loaded) {
      return this.reload()
    }
    return this.cloneTemplates()
  }

  getTemplate(templateId: string): WorkflowTemplate | null {
    const all = this.listTemplates()
    return all.find((t) => t.id === templateId) ?? null
  }

  getLoadErrors(): WorkflowTemplateLoadError[] {
    if (!this.loaded) {
      this.reload()
    }
    return this.loadErrors.map((e) => ({ ...e }))
  }

  reload(): WorkflowTemplate[] {
    const builtins = getBuiltinWorkflowTemplates()
    const seenIds = new Set<string>(builtins.map((t) => t.id))
    const merged: WorkflowTemplate[] = [...builtins]
    const errors: WorkflowTemplateLoadError[] = []

    const workflowsDir = path.resolve(this.paths.workflowsDir)
    if (fs.existsSync(workflowsDir)) {
      const entries = fs
        .readdirSync(workflowsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.json$/i.test(entry.name))
        .sort((a, b) => a.name.localeCompare(b.name))

      for (const entry of entries) {
        const fullPath = path.join(workflowsDir, entry.name)
        try {
          const raw = fs.readFileSync(fullPath, 'utf8')
          const template = parseAndValidateWorkflowTemplate(raw, fullPath)
          if (seenIds.has(template.id)) {
            errors.push({
              filePath: fullPath,
              message: `模板 id 冲突（与内置或已加载模板重复）：${template.id}`
            })
            continue
          }
          seenIds.add(template.id)
          merged.push(template)
        } catch (err) {
          errors.push({
            filePath: fullPath,
            message: err instanceof Error ? err.message : String(err)
          })
        }
      }
    }

    this.templates = merged
    this.loadErrors = errors
    this.loaded = true
    return this.cloneTemplates()
  }

  private cloneTemplates(): WorkflowTemplate[] {
    return this.templates.map((tpl) => ({
      ...tpl,
      steps: tpl.steps.map((s) => ({ ...s }))
    }))
  }
}
