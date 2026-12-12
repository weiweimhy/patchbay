import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileTreeService } from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'
import {
  ComposerCatalogService,
  parseMarkdownFrontmatter
} from '@core/services/ComposerCatalogService'
import {
  buildAtMentionItems,
  buildSkillPaletteItems,
  buildSlashPaletteItems,
  detectComposerToken,
  prepareTriggerInsertion
} from '../src/renderer/utils/composerCompletionHelpers'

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

describe('FileTreeService.searchFiles fuzzy + directory support', () => {
  it('uses BFS shallow-first order, supports optional directories, and matches fuzzy queries', async () => {
    const root = makeTempDir('patchbay-ft-search-')
    const dataRoot = makeTempDir('patchbay-ft-data-')
    fs.mkdirSync(path.join(root, 'src', 'renderer', 'components'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(root, 'README.md'), '# demo')
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# rules')
    fs.writeFileSync(
      path.join(root, 'src', 'renderer', 'components', 'PromptComposer.tsx'),
      'export {}'
    )
    fs.writeFileSync(path.join(root, 'docs', 'Roadmap.md'), '# roadmap')

    const svc = new FileTreeService(createPatchbayPaths(dataRoot))

    // Default (includeDirectories omitted): files only, shallow root files first
    const filesOnly = await svc.searchFiles(root, '', 10)
    expect(filesOnly.some((m) => m.isDirectory)).toBe(false)
    expect(filesOnly.slice(0, 2).map((m) => m.name).sort()).toEqual(['AGENTS.md', 'README.md'])

    // includeDirectories: true includes workspace folders
    const withDirs = await svc.searchFiles(root, 'components', 10, { includeDirectories: true })
    expect(withDirs.some((m) => m.relPath === 'src/renderer/components' && m.isDirectory)).toBe(true)

    // Fuzzy subsequence matching (e.g. "pcomp" -> PromptComposer.tsx)
    const fuzzy = await svc.searchFiles(root, 'pcomp', 10, { includeDirectories: true })
    expect(fuzzy[0]?.relPath).toBe('src/renderer/components/PromptComposer.tsx')
  })
})

describe('ComposerCatalogService', () => {
  it('parses YAML frontmatter block scalars and markdown fallback cleanly', () => {
    const blockScalar = parseMarkdownFrontmatter(`---
name: demo-skill
description: >-
  Line one of description
  and line two.
---
# Body`)
    expect(blockScalar).toEqual({
      name: 'demo-skill',
      description: 'Line one of description and line two.'
    })

    const noFrontmatter = parseMarkdownFrontmatter('# Quick Workflow\nRuns verification checks.')
    expect(noFrontmatter.description).toBe('Runs verification checks.')
  })

  it('discovers project/user skills, workflows, project rules, and merges live ACP commands', () => {
    const home = makeTempDir('patchbay-home-')
    const project = makeTempDir('patchbay-proj-')

    // User skill + project skill override
    fs.mkdirSync(path.join(home, '.agents', 'skills', 'code-review'), { recursive: true })
    fs.writeFileSync(
      path.join(home, '.agents', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: User code review skill\n---\n'
    )
    fs.mkdirSync(path.join(project, '.agents', 'skills', 'code-review'), { recursive: true })
    fs.writeFileSync(
      path.join(project, '.agents', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Project-level code review override\n---\n'
    )
    fs.mkdirSync(path.join(home, '.agents', 'skills', 'git-workflow'), { recursive: true })
    fs.writeFileSync(
      path.join(home, '.agents', 'skills', 'git-workflow', 'SKILL.md'),
      '---\nname: git-workflow\ndescription: Git commit helper\n---\n'
    )
    // Project workflow + rules
    fs.mkdirSync(path.join(project, '.agent', 'workflows'), { recursive: true })
    fs.writeFileSync(
      path.join(project, '.agent', 'workflows', 'verify-all.md'),
      '---\ndescription: Run full repo verification\n---\n'
    )
    fs.mkdirSync(path.join(project, '.agents', 'rules'), { recursive: true })
    fs.writeFileSync(
      path.join(project, '.agents', 'rules', 'security.md'),
      '---\ndescription: Security boundaries\n---\n'
    )
    fs.writeFileSync(path.join(project, 'AGENTS.md'), '# AGENTS')

    const catalogSvc = new ComposerCatalogService({ homeDir: home, codexHomeDir: path.join(home, '.codex') })
    catalogSvc.seedLiveEngineCommands('agy', [
      { name: 'compact', description: 'Should stay workbench-owned' },
      { name: 'code-review', description: 'Live duplicate of discovered skill' },
      { name: 'custom-acp-cmd', description: 'Runtime command from agy acp' }
    ])

    const agyCatalog = catalogSvc.getCatalog({ engine: 'agy', projectRoot: project })
    // Project override takes precedence over user skill
    const crSkill = agyCatalog.skills.find((s) => s.name === 'code-review')
    expect(crSkill?.source).toBe('project')
    expect(crSkill?.description).toBe('Project-level code review override')
    expect(crSkill?.insertPrefix).toBe('/')

    // Live ACP command merged; workbench /compact and skill /code-review not duplicated in commands
    expect(agyCatalog.commands.some((c) => c.name === 'custom-acp-cmd' && c.source === 'acp-live')).toBe(true)
    expect(agyCatalog.commands.some((c) => c.name === 'compact')).toBe(false)
    expect(agyCatalog.commands.some((c) => c.name === 'code-review')).toBe(false)
    expect(agyCatalog.commands.some((c) => c.name === 'verify-all' && c.category === 'workflow')).toBe(true)

    // Rules discovered
    expect(agyCatalog.rules.map((r) => r.relPath)).toEqual(
      expect.arrayContaining(['AGENTS.md', '.agents/rules/security.md'])
    )

    // Codex catalog uses `$` prefix for skills and Codex builtins
    const codexCatalog = catalogSvc.getCatalog({ engine: 'codex', projectRoot: project })
    expect(codexCatalog.skills.find((s) => s.name === 'git-workflow')?.insertPrefix).toBe('$')
    expect(codexCatalog.commands.some((c) => c.name === 'review' && c.source === 'codex-builtin')).toBe(true)
  })

  it('gives user ~/.gemini skills precedence over ~/.agents/skills and keeps ~/.agents/skills ahead of builtin for agy', () => {
    const home = makeTempDir('patchbay-home-precedence-')
    fs.mkdirSync(path.join(home, '.agents', 'skills', 'shared-skill'), { recursive: true })
    fs.writeFileSync(
      path.join(home, '.agents', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: From ~/.agents/skills\n---\n'
    )
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity', 'skills', 'shared-skill'), { recursive: true })
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: From ~/.gemini/antigravity/skills\n---\n'
    )
    fs.mkdirSync(path.join(home, '.agents', 'skills', 'builtin-override'), { recursive: true })
    fs.writeFileSync(
      path.join(home, '.agents', 'skills', 'builtin-override', 'SKILL.md'),
      '---\nname: builtin-override\ndescription: User override in ~/.agents/skills\n---\n'
    )
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity', 'builtin', 'skills', 'builtin-override'), {
      recursive: true
    })
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity', 'builtin', 'skills', 'builtin-override', 'SKILL.md'),
      '---\nname: builtin-override\ndescription: Bundled builtin skill\n---\n'
    )

    const catalogSvc = new ComposerCatalogService({ homeDir: home })
    const agyCatalog = catalogSvc.getCatalog({ engine: 'agy', refresh: true })

    expect(agyCatalog.skills.find((s) => s.name === 'shared-skill')?.description).toBe(
      'From ~/.gemini/antigravity/skills'
    )
    const overridden = agyCatalog.skills.find((s) => s.name === 'builtin-override')
    expect(overridden?.description).toBe('User override in ~/.agents/skills')
    expect(overridden?.source).toBe('user')
  })
})

describe('composerCompletionHelpers', () => {
  it('detects @, /, and $ tokens at start or after whitespace without false positives when attached to text', () => {
    expect(detectComposerToken('@src/comp', 9)).toEqual({
      kind: '@',
      start: 0,
      end: 9,
      query: 'src/comp'
    })
    expect(detectComposerToken('check @src/comp', 15)).toEqual({
      kind: '@',
      start: 6,
      end: 15,
      query: 'src/comp'
    })
    // Attached @ (e.g. email or no preceding space) must not trigger
    expect(detectComposerToken('user@example.com', 16)).toBeNull()
    expect(detectComposerToken('请查看@file', 8)).toBeNull()

    expect(detectComposerToken('use $code-rev', 13)).toEqual({
      kind: '$',
      start: 4,
      end: 13,
      query: 'code-rev'
    })

    // Slash at start, after space, and after newline
    expect(detectComposerToken('/plan', 5)).toEqual({
      kind: '/',
      start: 0,
      end: 5,
      query: 'plan'
    })
    expect(detectComposerToken('请帮我用 /plan 规划', 10)).toEqual({
      kind: '/',
      start: 5,
      end: 10,
      query: 'plan'
    })
    expect(detectComposerToken('第一行\n/compact', 12)).toEqual({
      kind: '/',
      start: 4,
      end: 12,
      query: 'compact'
    })
    // Attached / (URLs, paths, no preceding space) must not trigger
    expect(detectComposerToken('see https://example.com/foo', 27)).toBeNull()
    expect(detectComposerToken('check src/app', 13)).toBeNull()
    expect(detectComposerToken('请帮我/plan', 8)).toBeNull()
    // Multi-segment absolute paths stop triggering once a second `/` is typed
    expect(detectComposerToken('open /usr/bin', 13)).toBeNull()
  })

  it('prepareTriggerInsertion inserts /, @, $ at caret with spacing when needed', () => {
    const resAtEnd = prepareTriggerInsertion('refactor composer', 17, '/')
    expect(resAtEnd.nextText).toBe('refactor composer /')
    expect(resAtEnd.nextCaret).toBe(19)
    expect(resAtEnd.token).toEqual({ kind: '/', start: 18, end: 19, query: '' })

    const resAtStart = prepareTriggerInsertion('refactor composer', 0, '/')
    expect(resAtStart.nextText).toBe('/ refactor composer')
    expect(resAtStart.nextCaret).toBe(1)
    expect(resAtStart.token).toEqual({ kind: '/', start: 0, end: 1, query: '' })

    const atRes = prepareTriggerInsertion('inspect', 7, '@')
    expect(atRes.nextText).toBe('inspect @')
    expect(atRes.nextCaret).toBe(9)
    expect(atRes.token).toEqual({ kind: '@', start: 8, end: 9, query: '' })

    const midRes = prepareTriggerInsertion('ab', 1, '@')
    expect(midRes.nextText).toBe('a @ b')
    expect(midRes.nextCaret).toBe(3)
    expect(midRes.token).toEqual({ kind: '@', start: 2, end: 3, query: '' })
  })

  it('builds rich categorized @ mentions with VCS batch, open tabs, rules, folders, and skills', () => {
    const items = buildAtMentionItems({
      query: '',
      engine: 'codex',
      vcsFiles: [
        { relPath: 'src/a.ts', status: 'modified', staged: false },
        { relPath: 'src/b.ts', status: 'added', staged: false }
      ],
      openTabPaths: ['src/a.ts', 'src/open.ts'],
      rules: [{ relPath: 'AGENTS.md', name: 'AGENTS.md', scope: 'project', description: 'Rules' }],
      fileMatches: [
        { relPath: 'src/components', name: 'components', isDirectory: true },
        { relPath: 'src/a.ts', name: 'a.ts' },
        { relPath: 'src/other.ts', name: 'other.ts' }
      ],
      skills: [
        {
          id: 'skill:code-review',
          name: 'code-review',
          description: 'Review changes',
          category: 'skill',
          source: 'user',
          insertPrefix: '$'
        }
      ]
    })

    expect(items[0]?.kind).toBe('vcs-all')
    expect(items[0]?.insertText).toContain('@src/a.ts @src/b.ts')
    // Deduplicated src/a.ts across vcs / open / fileMatches
    expect(items.filter((i) => i.insertText === '@src/a.ts ')).toHaveLength(1)
    expect(items.some((i) => i.kind === 'open-file' && i.insertText === '@src/open.ts ')).toBe(true)
    expect(items.some((i) => i.kind === 'rule' && i.insertText === '@AGENTS.md ')).toBe(true)
    expect(items.some((i) => i.kind === 'folder' && i.insertText === '@src/components/ ')).toBe(true)
    expect(items.some((i) => i.kind === 'skill' && i.insertText === '$code-review ')).toBe(true)
  })

  it('merges slash commands and skills, prioritizing best-matching section on query', () => {
    const catalog = {
      engine: 'codex' as const,
      fetchedAt: Date.now(),
      rules: [],
      commands: [
        {
          id: 'codex:review',
          name: 'review',
          label: '代码审查',
          description: '审查当前改动',
          category: 'engine' as const,
          source: 'codex-builtin' as const,
          insertPrefix: '/' as const,
          keywords: ['review', '审查']
        }
      ],
      skills: [
        {
          id: 'skill:git-workflow',
          name: 'git-workflow',
          description: 'Git commit helper',
          category: 'skill' as const,
          source: 'user' as const,
          insertPrefix: '$' as const
        }
      ]
    }

    const slashRes = buildSlashPaletteItems({
      query: 'git-w',
      engine: 'codex',
      workbenchCommands: [
        {
          id: 'compact',
          command: '/compact',
          label: '压缩上下文',
          description: '压缩',
          keywords: ['compact']
        }
      ],
      catalog
    })
    expect(slashRes[0]?.command).toBe('$git-workflow')
    expect(slashRes[0]?.insertText).toBe('$git-workflow ')

    const skillRes = buildSkillPaletteItems({
      query: 'git',
      engine: 'agy',
      catalog: { ...catalog, engine: 'agy' }
    })
    expect(skillRes[0]?.command).toBe('/git-workflow')
    expect(skillRes[0]?.insertText).toBe('/git-workflow ')
  })
})
