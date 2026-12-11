import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import {
  arePromptTemplatesEqual,
  buildPromptTemplatePreview,
  normalizePromptTemplateTrigger,
  sanitizePromptTemplates,
  validatePromptTemplateInput,
  validatePromptTemplateTrigger,
  type PromptTemplate
} from '@shared/promptTemplates'
import { buildSlashPaletteItems } from '../src/renderer/utils/composerCompletionHelpers'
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
