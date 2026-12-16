import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import {
  arePromptTemplatesEqual,
  buildPromptTemplatePreview,
  buildPromptTemplatesExportFileName,
  MAX_PROMPT_TEMPLATE_CONTENT_LENGTH,
  MAX_PROMPT_TEMPLATE_DESC_LENGTH,
  MAX_PROMPT_TEMPLATES,
  normalizePromptTemplateTrigger,
  parsePromptTemplatesImportJson,
  planPromptTemplatesImport,
  PROMPT_TEMPLATES_EXPORT_SCHEMA,
  sanitizePromptTemplates,
  serializePromptTemplatesExport,
  validatePromptTemplateInput,
  validatePromptTemplateTrigger,
  type PromptTemplate
} from '@shared/promptTemplates'
import {
  buildPromptTemplatePickerItems,
  buildSlashPaletteItems,
  insertPromptTemplateAtSelection
} from '../src/renderer/utils/composerCompletionHelpers'
import {
  buildSettingsDraftFromSettings,
  getDirtySettingsAreas,
  getDirtySettingsTabs,
  searchSettingsCatalog
} from '../src/renderer/utils/settingsHelpers'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const DIFF_GUARD_CONTENT =
  '使用 code-review 技能，按【Diff 变更审查】模式审查当前未提交改动（或对比 main 的 diff），全程只读。\n只报本次引入或放大的真实缺陷、并发/资源/安全隐患与回归风险，不报风格偏好；按 P0/P1/P2 给出位置、触发条件、后果与修复方向。'

describe('shared/promptTemplates validation & sanitization', () => {
  it('normalizes and validates trigger words cleanly', () => {
    expect(normalizePromptTemplateTrigger('  /RVD  ')).toBe('rvd')
    expect(normalizePromptTemplateTrigger('///Push')).toBe('push')

    expect(validatePromptTemplateTrigger('rvd')).toEqual({
      valid: true,
      normalized: 'rvd',
      overlapsBuiltIn: false
    })
    expect(validatePromptTemplateTrigger('/clear')).toEqual({
      valid: true,
      normalized: 'clear',
      overlapsBuiltIn: true
    })
    expect(validatePromptTemplateTrigger('审查')).toEqual({
      valid: true,
      normalized: '审查',
      overlapsBuiltIn: false
    })
    expect(validatePromptTemplateTrigger('   ').valid).toBe(false)
    expect(validatePromptTemplateTrigger('bad trigger').valid).toBe(false)
    expect(validatePromptTemplateTrigger('a/b').valid).toBe(false)
    expect(validatePromptTemplateTrigger('@foo').valid).toBe(false)
    expect(validatePromptTemplateTrigger('$bar').valid).toBe(false)
  })

  it('rejects duplicate triggers unless editing the same template and warns on built-in overlap', () => {
    const existing: PromptTemplate[] = [
      {
        id: 't1',
        trigger: 'rvd',
        description: 'Diff 守门',
        content: DIFF_GUARD_CONTENT,
        updatedAt: 100
      }
    ]

    const dup = validatePromptTemplateInput(
      { trigger: '/RVD', description: '重复', content: 'abc' },
      existing,
      null
    )
    expect(dup.valid).toBe(false)
    expect(dup.error).toContain('/rvd')

    const editSelf = validatePromptTemplateInput(
      { trigger: 'rvd', description: 'Diff 守门新版', content: '更新后的提示词' },
      existing,
      't1'
    )
    expect(editSelf.valid).toBe(true)
    expect(editSelf.normalizedTrigger).toBe('rvd')

    const overlap = validatePromptTemplateInput(
      { trigger: 'compact', description: '自定义压缩', content: '请先总结并压缩' },
      existing,
      null
    )
    expect(overlap.valid).toBe(true)
    expect(overlap.warning).toContain('/compact')

    const emptyContent = validatePromptTemplateInput(
      { trigger: 'push', description: '提交推送', content: '   \n  ' },
      existing,
      null
    )
    expect(emptyContent.valid).toBe(false)
  })

  it('sanitizes raw templates, deduplicates triggers, and normalizes CRLF line endings', () => {
    const sanitized = sanitizePromptTemplates([
      null,
      { id: 'bad1', trigger: 'has space', description: 'x', content: 'abc' },
      { id: 'bad2', trigger: 'empty', description: 'x', content: '   ' },
      {
        id: 't1',
        trigger: '/RVD',
        description: ' Diff 守门 ',
        content: '第一行\r\n第二行',
        updatedAt: 1234
      },
      {
        id: 't2',
        trigger: 'rvd',
        description: '重复触发词应被过滤',
        content: 'should drop',
        updatedAt: 2000
      }
    ])

    expect(sanitized).toHaveLength(1)
    expect(sanitized[0]).toEqual({
      id: 't1',
      trigger: 'rvd',
      description: 'Diff 守门',
      content: '第一行\n第二行',
      updatedAt: 1234
    })
    expect(buildPromptTemplatePreview('第一行\n  第二行', 20)).toBe('第一行 第二行')
  })

  it('detects equality accurately across order, trigger, description, and content', () => {
    const a: PromptTemplate[] = [
      { id: '1', trigger: 'rvd', description: 'Diff 守门', content: 'line1\nline2', updatedAt: 1 }
    ]
    const same: PromptTemplate[] = [
      { id: '1', trigger: '/RVD', description: ' Diff 守门 ', content: 'line1\r\nline2', updatedAt: 999 }
    ]
    const changed: PromptTemplate[] = [
      { id: '1', trigger: 'rvd', description: 'Diff 守门', content: 'line1\nline3', updatedAt: 1 }
    ]
    expect(arePromptTemplatesEqual(a, same)).toBe(true)
    expect(arePromptTemplatesEqual(a, changed)).toBe(false)
  })
})

describe('SettingsStore promptTemplates persistence', () => {
  it('defaults to empty array, persists templates across reload, and preserves them on partial update', () => {
    const dataRoot = makeTempDir('patchbay-prompt-tpl-')
    const store = new SettingsStore(createPatchbayPaths(dataRoot))
    const initial = store.init()
    expect(initial.promptTemplates).toEqual([])

    const templates: PromptTemplate[] = [
      {
        id: 'tpl_push',
        trigger: 'push',
        description: '提交推送',
        content: '提交推送',
        updatedAt: 1700000000000
      },
      {
        id: 'tpl_rvd',
        trigger: 'rvd',
        description: 'Diff 守门',
        content: DIFF_GUARD_CONTENT,
        updatedAt: 1700000000001
      }
    ]
    store.update({ promptTemplates: templates })
    // Partial update of unrelated field must keep promptTemplates intact
    store.update({ defaultEngine: 'codex' })

    const reloaded = store.reload()
    expect(reloaded.defaultEngine).toBe('codex')
    expect(reloaded.promptTemplates).toEqual(templates)
  })
})

describe('buildSlashPaletteItems with global promptTemplates', () => {
  const templates: PromptTemplate[] = [
    {
      id: 'tpl_push',
      trigger: 'push',
      description: '提交推送',
      content: '提交推送',
      updatedAt: 1
    },
    {
      id: 'tpl_rvd',
      trigger: 'rvd',
      description: 'Diff 守门',
      content: DIFF_GUARD_CONTENT,
      updatedAt: 2
    },
    {
      id: 'tpl_review',
      trigger: 'review',
      description: '我的自定义审查',
      content: '按团队规范执行深度审查',
      updatedAt: 3
    }
  ]

  const workbenchCommands = [
    {
      id: 'compact',
      command: '/compact',
      label: '压缩上下文',
      description: '生成 Checkpoint',
      keywords: ['compact', '压缩']
    }
  ]

  const catalog = {
    engine: 'codex' as const,
    commands: [
      {
        id: 'codex:review',
        name: 'review',
        label: '代码审查',
        description: 'Codex 原生代码审查命令',
        category: 'engine' as const,
        source: 'codex-builtin' as const,
        insertPrefix: '/' as const,
        keywords: ['review', '审查']
      }
    ],
    skills: [],
    rules: [],
    fetchedAt: Date.now()
  }

  it('places prompt templates first on bare `/` and expands `/rvd` to full multi-line prompt', () => {
    const bare = buildSlashPaletteItems({
      query: '',
      engine: 'codex',
      workbenchCommands,
      catalog,
      promptTemplates: templates
    })
    expect(bare[0]?.sectionId).toBe('template')
    expect(bare[0]?.command).toBe('/push')
    expect(bare[1]?.command).toBe('/rvd')

    const byTrigger = buildSlashPaletteItems({
      query: 'rvd',
      engine: 'codex',
      workbenchCommands,
      catalog,
      promptTemplates: templates
    })
    expect(byTrigger[0]).toMatchObject({
      sectionId: 'template',
      command: '/rvd',
      label: 'Diff 守门',
      action: 'insert',
      insertText: DIFF_GUARD_CONTENT,
      badge: '模板'
    })

    // Also matches by Chinese description when the user forgets the trigger word
    const byDesc = buildSlashPaletteItems({
      query: '守门',
      engine: 'codex',
      workbenchCommands,
      catalog,
      promptTemplates: templates
    })
    expect(byDesc[0]?.command).toBe('/rvd')
    expect(byDesc[0]?.insertText).toBe(DIFF_GUARD_CONTENT)
  })

  it('prioritizes exact user template trigger over same-name built-in command without hiding built-in', () => {
    const items = buildSlashPaletteItems({
      query: 'review',
      engine: 'codex',
      workbenchCommands,
      catalog,
      promptTemplates: templates
    })
    expect(items[0]?.sectionId).toBe('template')
    expect(items[0]?.insertText).toBe('按团队规范执行深度审查')
    expect(items.some((item) => item.sectionId === 'engine' && item.command === '/review')).toBe(
      true
    )
  })
})

describe('settingsHelpers promptTemplates dirty tracking & search catalog', () => {
  it('tracks prompts tab dirty state and exposes prompt templates in settings search', () => {
    const dataRoot = makeTempDir('patchbay-settings-helper-')
    const store = new SettingsStore(createPatchbayPaths(dataRoot))
    const baseSettings = store.init()
    const baseline = buildSettingsDraftFromSettings(baseSettings)
    const modified = {
      ...baseline,
      promptTemplates: [
        {
          id: 'tpl_rvd',
          trigger: 'rvd',
          description: 'Diff 守门',
          content: DIFF_GUARD_CONTENT,
          updatedAt: Date.now()
        }
      ]
    }

    expect(getDirtySettingsAreas(baseline, modified).defaultsChanged).toBe(true)
    expect(getDirtySettingsTabs(baseline, modified).has('prompts')).toBe(true)

    const zhHits = searchSettingsCatalog('快捷 提示词')
    expect(zhHits.some((e) => e.tab === 'prompts' && e.sectionId === 'section-prompt-templates')).toBe(
      true
    )
    const enHits = searchSettingsCatalog('template')
    expect(enHits.some((e) => e.tab === 'prompts')).toBe(true)
  })
})

describe('buildPromptTemplatePickerItems (dedicated Ctrl+/ template picker)', () => {
  const longPrefix = '前置说明文字'.repeat(25) // > 120 chars to exceed preview truncation
  const templates: PromptTemplate[] = [
    {
      id: 't1',
      trigger: 'rvd',
      description: '审查 · Diff 变更守门',
      content: `${longPrefix}\n尾部特殊关键字: UNIQUE_TAIL_TOKEN`,
      updatedAt: 1
    },
    {
      id: 't2',
      trigger: 'hb',
      description: '交接 · 跨会话封板',
      content: '生成跨会话交接文档与下会话开场词，必要时核查审查结论。',
      updatedAt: 2
    },
    {
      id: 't3',
      trigger: 'min',
      description: '约束 · 最小改动红线',
      content: '只改直接相关文件与调用方，禁顺手重构无关代码。',
      updatedAt: 3
    }
  ]

  it('preserves manual order on empty query and scales to 200 templates without truncation', () => {
    const many: PromptTemplate[] = Array.from({ length: 200 }, (_, i) => ({
      id: `tpl_${i}`,
      trigger: `t${i}`,
      description: `模板说明 ${i}`,
      content: `模板正文内容 ${i}`,
      updatedAt: i
    }))
    const items = buildPromptTemplatePickerItems(many, '')
    expect(items).toHaveLength(200)
    expect(items[0]?.trigger).toBe('t0')
    expect(items[199]?.trigger).toBe('t199')
  })

  it('ranks trigger and Chinese description matches above body-only matches and searches full body', () => {
    const byIntent = buildPromptTemplatePickerItems(templates, '审查')
    expect(byIntent.map((x) => x.trigger)).toEqual(['rvd', 'hb'])
    expect(byIntent[0]?.title).toBe('审查 · Diff 变更守门')
    expect(byIntent[0]?.command).toBe('/rvd')

    // Full body search finds keywords past the 96/120-char preview cutoff
    const byTailBody = buildPromptTemplatePickerItems(templates, 'UNIQUE_TAIL_TOKEN')
    expect(byTailBody).toHaveLength(1)
    expect(byTailBody[0]?.trigger).toBe('rvd')

    // Leading slash in picker search input is tolerated gracefully
    const withSlash = buildPromptTemplatePickerItems(templates, '/hb')
    expect(withSlash[0]?.trigger).toBe('hb')
  })
})

describe('insertPromptTemplateAtSelection', () => {
  it('inserts at caret without requiring trailing whitespace on Chinese drafts', () => {
    const res = insertPromptTemplateAtSelection({
      text: '请检查这个实现是否满足需求',
      selection: { start: 13, end: 13 },
      insertText: '范围硬约束：仅改直接相关代码。'
    })
    expect(res.nextText).toBe('请检查这个实现是否满足需求范围硬约束：仅改直接相关代码。')
    expect(res.nextCaret).toBe(res.nextText.length)
  })

  it('replaces selected text range or active slash token cleanly', () => {
    const replacedSelection = insertPromptTemplateAtSelection({
      text: '先看 [待替换] 再验证',
      selection: { start: 3, end: 8 },
      insertText: '真实源码路径'
    })
    expect(replacedSelection.nextText).toBe('先看 真实源码路径 再验证')
    expect(replacedSelection.nextCaret).toBe(9)

    const replacedSlash = insertPromptTemplateAtSelection({
      text: '请处理 /rv 后续',
      selection: { start: 7, end: 7 },
      activeSlashToken: { start: 4, end: 7 },
      insertText: 'Diff 守门'
    })
    expect(replacedSlash.nextText).toBe('请处理 Diff 守门 后续')
    expect(replacedSlash.nextCaret).toBe(11)
  })

  it('chains multiple insertions cleanly with ensureSeparator and normalizes CRLF', () => {
    const first = insertPromptTemplateAtSelection({
      text: '',
      selection: { start: 0, end: 0 },
      insertText: '主模板第一行\r\n主模板第二行',
      ensureSeparator: false
    })
    expect(first.nextText).toBe('主模板第一行\n主模板第二行')
    expect(first.nextCaret).toBe(first.nextText.length)

    const second = insertPromptTemplateAtSelection({
      text: first.nextText,
      selection: { start: first.nextCaret, end: first.nextCaret },
      insertText: '附加透镜：Web/Electron。 ',
      ensureSeparator: true
    })
    expect(second.nextText).toBe('主模板第一行\n主模板第二行\n附加透镜：Web/Electron。 ')

    const third = insertPromptTemplateAtSelection({
      text: second.nextText,
      selection: { start: second.nextCaret, end: second.nextCaret },
      insertText: '输出约束：结论先行。',
      ensureSeparator: true
    })
    expect(third.nextText).toBe(
      '主模板第一行\n主模板第二行\n附加透镜：Web/Electron。 输出约束：结论先行。'
    )
    expect(third.nextCaret).toBe(third.nextText.length)
  })
})

describe('shared/promptTemplates import & export', () => {
  const sampleList: PromptTemplate[] = [
    {
      id: 'pt_1',
      trigger: 'push',
      description: '提交推送',
      content: '提交并推送当前变更',
      updatedAt: 1700000001000
    },
    {
      id: 'pt_2',
      trigger: 'rvd',
      description: 'Diff 守门',
      content: DIFF_GUARD_CONTENT,
      updatedAt: 1700000002000
    }
  ]

  it('builds deterministic export filename and round-trips standard export JSON cleanly', () => {
    const fixedDate = new Date(2026, 11, 16, 9, 5, 7)
    expect(buildPromptTemplatesExportFileName(fixedDate)).toBe(
      'patchbay-prompt-templates-20261216-090507.json'
    )

    const exportedJson = serializePromptTemplatesExport(sampleList, fixedDate)
    const rawObj = JSON.parse(exportedJson) as Record<string, unknown>
    expect(rawObj.schema).toBe(PROMPT_TEMPLATES_EXPORT_SCHEMA)
    expect(rawObj.count).toBe(2)
    // Export payload omits internal local ids to prevent cross-machine id collisions
    expect((rawObj.templates as Array<Record<string, unknown>>)[0]).not.toHaveProperty('id')

    const parsed = parsePromptTemplatesImportJson(`\uFEFF${exportedJson}`)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.sourceFormat).toBe('patchbay-export')
    expect(parsed.skippedInvalidCount).toBe(0)
    expect(parsed.skippedDuplicateInFileCount).toBe(0)
    expect(parsed.templates).toEqual([
      {
        trigger: 'push',
        description: '提交推送',
        content: '提交并推送当前变更',
        updatedAt: 1700000001000
      },
      {
        trigger: 'rvd',
        description: 'Diff 守门',
        content: DIFF_GUARD_CONTENT,
        updatedAt: 1700000002000
      }
    ])
  })

  it('supports settings.json object and raw array formats while reporting skipped items', () => {
    const fromSettings = parsePromptTemplatesImportJson(
      JSON.stringify({
        defaultEngine: 'codex',
        promptTemplates: [
          { trigger: '/CR', description: ' 代码审查 ', content: '第一行\r\n第二行' },
          { trigger: 'cr', description: '重复触发词', content: 'should skip dup' },
          { trigger: 'bad trigger', description: '含空格', content: 'invalid' },
          { trigger: 'empty', description: '空内容', content: '   ' },
          null
        ]
      })
    )
    expect(fromSettings.ok).toBe(true)
    if (!fromSettings.ok) return
    expect(fromSettings.sourceFormat).toBe('settings-object')
    expect(fromSettings.templates).toEqual([
      {
        trigger: 'cr',
        description: '代码审查',
        content: '第一行\n第二行',
        updatedAt: 0
      }
    ])
    expect(fromSettings.skippedDuplicateInFileCount).toBe(1)
    expect(fromSettings.skippedInvalidCount).toBe(3)

    const fromRawArray = parsePromptTemplatesImportJson(
      JSON.stringify([{ trigger: 'fix', description: '修 Bug', content: '定位根因并修复' }])
    )
    expect(fromRawArray.ok).toBe(true)
    if (!fromRawArray.ok) return
    expect(fromRawArray.sourceFormat).toBe('raw-array')
    expect(fromRawArray.templates).toHaveLength(1)
  })

  it('rejects empty, malformed, unrecognized, or all-invalid JSON payloads with clear errors', () => {
    expect(parsePromptTemplatesImportJson('   ').ok).toBe(false)
    expect(parsePromptTemplatesImportJson('{broken').ok).toBe(false)
    expect(parsePromptTemplatesImportJson(JSON.stringify({ hello: 'world' })).ok).toBe(false)
    expect(parsePromptTemplatesImportJson(JSON.stringify({ templates: [] })).ok).toBe(false)
    expect(
      parsePromptTemplatesImportJson(
        JSON.stringify([{ trigger: 'has space', content: 'x' }, { trigger: 'ok', content: '   ' }])
      ).ok
    ).toBe(false)
  })

  it('plans merge-skip, merge-overwrite (preserving id & order), and replace modes accurately', () => {
    const incoming = [
      { trigger: 'rvd', description: 'Diff 守门 v2', content: '新版 Diff 审查提示词', updatedAt: 300 },
      { trigger: 'hb', description: '封板交接', content: '生成交接文档', updatedAt: 400 }
    ]
    let seq = 0
    const nextId = () => `new_${++seq}`

    // 1. merge-skip: keeps existing /rvd untouched, appends /hb
    const skipPlan = planPromptTemplatesImport(sampleList, incoming, 'merge-skip', {
      now: 500,
      createId: nextId
    })
    expect(skipPlan.addedCount).toBe(1)
    expect(skipPlan.overwrittenCount).toBe(0)
    expect(skipPlan.skippedConflictCount).toBe(1)
    expect(skipPlan.conflictTriggers).toEqual(['rvd'])
    expect(skipPlan.nextTemplates.map((t) => t.trigger)).toEqual(['push', 'rvd', 'hb'])
    expect(skipPlan.nextTemplates[1]?.content).toBe(DIFF_GUARD_CONTENT)
    expect(skipPlan.nextTemplates[2]?.id).toBe('new_1')

    // 2. merge-overwrite: updates /rvd in-place preserving original id & position, appends /hb
    const overwritePlan = planPromptTemplatesImport(sampleList, incoming, 'merge-overwrite', {
      now: 500,
      createId: nextId
    })
    expect(overwritePlan.addedCount).toBe(1)
    expect(overwritePlan.overwrittenCount).toBe(1)
    expect(overwritePlan.skippedConflictCount).toBe(0)
    expect(overwritePlan.nextTemplates.map((t) => t.trigger)).toEqual(['push', 'rvd', 'hb'])
    expect(overwritePlan.nextTemplates[1]).toEqual({
      id: 'pt_2',
      trigger: 'rvd',
      description: 'Diff 守门 v2',
      content: '新版 Diff 审查提示词',
      updatedAt: 300
    })

    // 3. replace: replaces entire list
    const replacePlan = planPromptTemplatesImport(sampleList, incoming, 'replace', {
      now: 500,
      createId: nextId
    })
    expect(replacePlan.removedCount).toBe(2)
    expect(replacePlan.addedCount).toBe(2)
    expect(replacePlan.nextTemplates.map((t) => t.trigger)).toEqual(['rvd', 'hb'])
  })

  it('enforces MAX_PROMPT_TEMPLATES cap during merge and exposes import/export in settings search', () => {
    const existing: PromptTemplate[] = Array.from({ length: MAX_PROMPT_TEMPLATES - 1 }, (_, i) => ({
      id: `pt_${i}`,
      trigger: `t${i}`,
      description: '',
      content: `正文 ${i}`,
      updatedAt: i
    }))
    const incoming = [
      { trigger: 'extra1', description: '', content: '新模板 1', updatedAt: 1 },
      { trigger: 'extra2', description: '', content: '新模板 2', updatedAt: 2 }
    ]
    const plan = planPromptTemplatesImport(existing, incoming, 'merge-skip')
    expect(plan.nextTemplates).toHaveLength(MAX_PROMPT_TEMPLATES)
    expect(plan.addedCount).toBe(1)
    expect(plan.truncatedCount).toBe(1)

    expect(searchSettingsCatalog('提示词 导入').some((e) => e.tab === 'prompts')).toBe(true)
    expect(searchSettingsCatalog('提示词 导出').some((e) => e.tab === 'prompts')).toBe(true)
  })

  it('rejects whitespace-prefix content that becomes blank after truncation and reports truncated fields', () => {
    const leadingSpacesOnly = `${' '.repeat(MAX_PROMPT_TEMPLATE_CONTENT_LENGTH)}trailing`
    expect(sanitizePromptTemplates([{ trigger: 'blank', content: leadingSpacesOnly }])).toEqual([])

    const parsed = parsePromptTemplatesImportJson(
      JSON.stringify([
        { trigger: 'blank', content: leadingSpacesOnly },
        {
          trigger: 'long',
          description: 'd'.repeat(MAX_PROMPT_TEMPLATE_DESC_LENGTH + 10),
          content: 'x'.repeat(MAX_PROMPT_TEMPLATE_CONTENT_LENGTH + 20)
        }
      ])
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.skippedInvalidCount).toBe(1)
    expect(parsed.truncatedFieldCount).toBe(1)
    expect(parsed.templates).toHaveLength(1)
    expect(parsed.templates[0]?.trigger).toBe('long')
    expect(parsed.templates[0]?.description).toHaveLength(MAX_PROMPT_TEMPLATE_DESC_LENGTH)
    expect(parsed.templates[0]?.content).toHaveLength(MAX_PROMPT_TEMPLATE_CONTENT_LENGTH)
  })
})
