import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mapWithConcurrency } from '../utils/asyncFs'
import type { EngineCommandOption, EngineId } from '@shared/events'
import type {
  ComposerCatalogResult,
  ComposerCommandEntry,
  ComposerRuleEntry
} from '@shared/types'

const MAX_FRONTMATTER_BYTES = 4096
const DEFAULT_CACHE_TTL_MS = 60_000

const INTERNAL_ONLY_SKILLS = new Set(['swarm_monitor', 'swarm_pane'])

/**
 * Built-in Antigravity (agy) slash commands so the palette is immediately rich even before
 * the first live `agy acp` session pushes `available_commands_update` (or on HomeStage).
 * Note: `/compact` is handled by Patchbay's workbench command (which also calls engine compact).
 */
export const AGY_BUILTIN_COMMANDS: readonly ComposerCommandEntry[] = [
  {
    id: 'agy:swarm',
    name: 'swarm',
    label: '蜂群模式',
    description: '启动多 Worker 共享留言板与独立工作区并行协同开发',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['swarm', '蜂群', '多agent', '并行', 'worker', '团队']
  },
  {
    id: 'agy:plan',
    name: 'plan',
    label: '规划模式',
    description: '先制定分步实现计划并对齐边界，再动手修改',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['plan', '规划', '计划', '设计']
  },
  {
    id: 'agy:grill-me',
    name: 'grill-me',
    label: '方案访谈',
    description: '通过互动问答逐项敲定架构与产品设计决策',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['grill', 'interview', '访谈', '对齐', '方案']
  },
  {
    id: 'agy:boost',
    name: 'boost',
    label: '深度推理',
    description: '启用多视角规划与严格验证处理复杂工程任务',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['boost', '深度', '复杂', '规划']
  },
  {
    id: 'agy:goal',
    name: 'goal',
    label: '持续推进',
    description: '围绕明确目标持续执行并验证，直至彻底完成',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['goal', '目标', '持续', '长程']
  },
  {
    id: 'agy:teamwork',
    name: 'teamwork',
    label: '多 Agent 协作',
    description: '启动自主 Agent 团队并行协同完成大型项目任务',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['teamwork', 'team', '多agent', '协作', '并行']
  },
  {
    id: 'agy:browser',
    name: 'browser',
    label: '浏览器任务',
    description: '调用浏览器 Agent 浏览网页、抓取信息或测试前端交互',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['browser', 'web', '浏览器', '网页', '验证']
  },
  {
    id: 'agy:schedule',
    name: 'schedule',
    label: '定时任务',
    description: '创建一次性延时提醒或周期性后台定时任务',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['schedule', 'cron', 'timer', '定时', '计划任务']
  },
  {
    id: 'agy:learn',
    name: 'learn',
    label: '沉淀经验',
    description: '复盘纠偏或复杂排障过程，沉淀为持久规则或 Skill',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['learn', '沉淀', '复盘', '规则', 'skill']
  },
  {
    id: 'agy:btw',
    name: 'btw',
    label: '临时插问',
    description: '在不打断当前主线任务的前提下快速追问一个旁路问题',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['btw', '插问', '顺便', '旁路']
  },
  {
    id: 'agy:rewind',
    name: 'rewind',
    label: '回退节点',
    description: '回滚到先前的对话检查点重新分叉推进',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['rewind', 'undo', '回退', '撤销']
  },
  {
    id: 'agy:plugin',
    name: 'plugin',
    label: '插件管理',
    description: '查看、启用、禁用或打包 Antigravity 插件',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['plugin', '插件']
  },
  {
    id: 'agy:automation',
    name: 'automation',
    label: '后台自动化',
    description: '交互式设计并创建周期性后台自动化任务',
    category: 'engine',
    source: 'agy-builtin',
    insertPrefix: '/',
    keywords: ['automation', '自动化', '后台']
  }
]

/**
 * Built-in Codex slash commands matching Codex CLI / Desktop conventions.
 */
export const CODEX_BUILTIN_COMMANDS: readonly ComposerCommandEntry[] = [
  {
    id: 'codex:plan',
    name: 'plan',
    label: '规划模式',
    description: '先梳理分析并制定实施计划，再开始改动代码',
    category: 'engine',
    source: 'codex-builtin',
    insertPrefix: '/',
    keywords: ['plan', '规划', '计划', '设计']
  },
  {
    id: 'codex:review',
    name: 'review',
    label: '代码审查',
    description: '审查当前分支或未提交改动，定位正确性与安全风险',
    category: 'engine',
    source: 'codex-builtin',
    insertPrefix: '/',
    keywords: ['review', 'cr', '审查', '代码评审']
  },
  {
    id: 'codex:init',
    name: 'init',
    label: '初始化 AGENTS.md',
    description: '分析仓库结构并生成或刷新项目 AGENTS.md 指南',
    category: 'engine',
    source: 'codex-builtin',
    insertPrefix: '/',
    keywords: ['init', 'agents', '初始化', '规范']
  },
  {
    id: 'codex:status',
    name: 'status',
    label: '会话状态',
    description: '汇报当前会话模型、沙箱策略与工作区状态',
    category: 'engine',
    source: 'codex-builtin',
    insertPrefix: '/',
    keywords: ['status', '状态', '上下文']
  },
  {
    id: 'codex:mcp',
    name: 'mcp',
    label: 'MCP 服务',
    description: '列出当前已连接的 MCP 服务器与可用工具',
    category: 'engine',
    source: 'codex-builtin',
    insertPrefix: '/',
    keywords: ['mcp', 'tools', '工具', '服务']
  },
  {
    id: 'codex:skills',
    name: 'skills',
    label: '技能列表',
    description: '列出当前工作区与全局可用的 Codex Skills',
    category: 'engine',
    source: 'codex-builtin',
    insertPrefix: '/',
    keywords: ['skills', '技能']
  }
]

const WORKBENCH_OWNED_COMMAND_NAMES = new Set(['compact'])

/**
 * Parses YAML frontmatter (`--- ... ---`) from the leading slice of a SKILL.md or workflow .md file.
 * Supports single-line values and YAML block scalars (`>` / `>-` / `|` / `|-`).
 */
export function parseMarkdownFrontmatter(raw: string): {
  name?: string
  description?: string
} {
  const normalized = raw.replace(/^\uFEFF/, '')
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) {
    // Fallback for markdown workflows without frontmatter: use first heading or first paragraph
    const lines = normalized.split(/\r?\n/).map((l) => l.trim())
    const heading = lines.find((l) => l.startsWith('#'))
    const summary = lines.find((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('>'))
    return {
      description: (summary || heading?.replace(/^#+\s*/, '') || '').slice(0, 180) || undefined
    }
  }

  const block = match[1] ?? ''
  const lines = block.split(/\r?\n/)
  const fields: Record<string, string> = {}

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const keyMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/)
    if (!keyMatch) continue
    const key = keyMatch[1].toLowerCase()
    const rest = (keyMatch[2] ?? '').trim()

    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const collected: string[] = []
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1] ?? ''
        if (/^\s+/.test(nextLine)) {
          collected.push(nextLine.trim())
          i++
        } else if (nextLine.trim() === '') {
          i++
        } else {
          break
        }
      }
      fields[key] = collected.join(' ').trim()
    } else {
      fields[key] = rest.replace(/^["']|["']$/g, '').trim()
    }
  }

  return {
    name: fields.name || undefined,
    description: fields.description || fields.short_description || undefined
  }
}

function readLeadingText(absPath: string, maxBytes = MAX_FRONTMATTER_BYTES): string | null {
  try {
    const fd = fs.openSync(absPath, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

async function readLeadingTextAsync(
  absPath: string,
  maxBytes = MAX_FRONTMATTER_BYTES
): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(absPath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const res = await handle.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, res.bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // ignore close failure
      }
    }
  }
}

function addDiscoveredSkill(
  entryName: string,
  skillMd: string,
  raw: string | null,
  source: 'project' | 'user' | 'builtin',
  insertPrefix: '/' | '$',
  into: Map<string, ComposerCommandEntry>
): void {
  const meta = raw ? parseMarkdownFrontmatter(raw) : {}
  const skillName = (meta.name || entryName).trim()
  if (!skillName || INTERNAL_ONLY_SKILLS.has(skillName)) return
  const key = skillName.toLowerCase()
  if (into.has(key)) return
  into.set(key, {
    id: `skill:${key}`,
    name: skillName,
    description: meta.description || `调用技能 ${skillName}`,
    category: 'skill',
    source,
    insertPrefix,
    filePath: skillMd
  })
}

function addDiscoveredWorkflow(
  baseName: string,
  full: string,
  raw: string | null,
  source: 'project' | 'user',
  into: Map<string, ComposerCommandEntry>
): void {
  const meta = raw ? parseMarkdownFrontmatter(raw) : {}
  const cmdName = (meta.name || baseName).trim()
  const key = cmdName.toLowerCase()
  if (!cmdName || into.has(key)) return
  into.set(key, {
    id: `workflow:${key}`,
    name: cmdName,
    description: meta.description || `执行工作流 /${cmdName}`,
    category: 'workflow',
    source,
    insertPrefix: '/',
    filePath: full
  })
}

function scanSkillDirectory(
  rootDir: string,
  source: 'project' | 'user' | 'builtin',
  insertPrefix: '/' | '$',
  into: Map<string, ComposerCommandEntry>
): void {
  if (!rootDir || !fs.existsSync(rootDir)) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const skillDir = path.join(rootDir, entry.name)
    const skillMd = path.join(skillDir, 'SKILL.md')
    if (!fs.existsSync(skillMd)) continue
    addDiscoveredSkill(entry.name, skillMd, readLeadingText(skillMd), source, insertPrefix, into)
  }
}

async function scanSkillDirectoryAsync(
  rootDir: string,
  source: 'project' | 'user' | 'builtin',
  insertPrefix: '/' | '$',
  into: Map<string, ComposerCommandEntry>
): Promise<void> {
  if (!rootDir) return
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  const candidates = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
  const readResults = await mapWithConcurrency(candidates, 8, async (entry) => {
    const skillMd = path.join(rootDir, entry.name, 'SKILL.md')
    const raw = await readLeadingTextAsync(skillMd)
    return raw === null ? null : { name: entry.name, skillMd, raw }
  })
  for (const item of readResults) {
    if (!item) continue
    addDiscoveredSkill(item.name, item.skillMd, item.raw, source, insertPrefix, into)
  }
}

function scanBundledCodexPluginSkills(
  cacheRoot: string,
  into: Map<string, ComposerCommandEntry>
): void {
  if (!cacheRoot || !fs.existsSync(cacheRoot)) return
  // Bounded walk (depth <= 4): cache/<marketplace>/<plugin>/<version>/skills/<skill>/SKILL.md
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      if (entry.name === 'skills') {
        scanSkillDirectory(full, 'builtin', '$', into)
      } else {
        walk(full, depth + 1)
      }
    }
  }
  walk(cacheRoot, 0)
}

async function scanBundledCodexPluginSkillsAsync(
  cacheRoot: string,
  into: Map<string, ComposerCommandEntry>
): Promise<void> {
  if (!cacheRoot) return
  const skillRoots: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const subdirs: Promise<void>[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      if (entry.name === 'skills') {
        skillRoots.push(full)
      } else {
        subdirs.push(walk(full, depth + 1))
      }
    }
    if (subdirs.length > 0) await Promise.all(subdirs)
  }
  await walk(cacheRoot, 0)
  for (const skillRoot of skillRoots) {
    await scanSkillDirectoryAsync(skillRoot, 'builtin', '$', into)
  }
}

function scanWorkflowDirectory(
  rootDir: string,
  source: 'project' | 'user',
  into: Map<string, ComposerCommandEntry>
): void {
  if (!rootDir || !fs.existsSync(rootDir)) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    const baseName = entry.name.slice(0, -3).trim()
    if (!baseName) continue
    const full = path.join(rootDir, entry.name)
    addDiscoveredWorkflow(baseName, full, readLeadingText(full), source, into)
  }
}

async function scanWorkflowDirectoryAsync(
  rootDir: string,
  source: 'project' | 'user',
  into: Map<string, ComposerCommandEntry>
): Promise<void> {
  if (!rootDir) return
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => ({
      baseName: entry.name.slice(0, -3).trim(),
      full: path.join(rootDir, entry.name)
    }))
    .filter((f) => Boolean(f.baseName))
  const readResults = await mapWithConcurrency(files, 8, async (file) => ({
    ...file,
    raw: await readLeadingTextAsync(file.full)
  }))
  for (const item of readResults) {
    addDiscoveredWorkflow(item.baseName, item.full, item.raw, source, into)
  }
}

const KNOWN_RULE_SPECS: ReadonlyArray<{
  relPath: string
  scope: 'project' | 'docs'
  description: string
}> = [
  { relPath: 'AGENTS.md', scope: 'project', description: '项目 Agent 规则与工程不变量' },
  { relPath: 'GEMINI.md', scope: 'project', description: 'Antigravity / Gemini 项目规则' },
  { relPath: 'CLAUDE.md', scope: 'project', description: '项目协作与代码约定' },
  { relPath: '.cursorrules', scope: 'project', description: '工作区规则配置' },
  { relPath: 'docs/Roadmap.md', scope: 'docs', description: '项目阶段路线图与当前进度' },
  { relPath: 'docs/architecture.md', scope: 'docs', description: '系统架构与核心契约设计' },
  { relPath: 'README.md', scope: 'docs', description: '项目说明与启动入口' }
]

function discoverProjectRules(projectRoot: string | null): ComposerRuleEntry[] {
  if (!projectRoot || !fs.existsSync(projectRoot)) return []
  const rules: ComposerRuleEntry[] = []
  const seen = new Set<string>()

  const tryAddFile = (relPath: string, scope: 'project' | 'docs', description: string) => {
    const normalized = relPath.replace(/\\/g, '/')
    if (seen.has(normalized.toLowerCase())) return
    const abs = path.join(projectRoot, ...normalized.split('/'))
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return
    } catch {
      return
    }
    seen.add(normalized.toLowerCase())
    rules.push({
      relPath: normalized,
      name: path.basename(normalized),
      scope,
      description
    })
  }

  for (const spec of KNOWN_RULE_SPECS) {
    tryAddFile(spec.relPath, spec.scope, spec.description)
  }

  // Scan `.agents/rules/*.md` and `.agent/rules/*.md`
  for (const relDir of ['.agents/rules', '.agent/rules']) {
    const absDir = path.join(projectRoot, ...relDir.split('/'))
    if (!fs.existsSync(absDir)) continue
    try {
      const files = fs.readdirSync(absDir, { withFileTypes: true })
      for (const f of files) {
        if (!f.isFile() || !f.name.toLowerCase().endsWith('.md')) continue
        const relPath = `${relDir}/${f.name}`
        const raw = readLeadingText(path.join(absDir, f.name), 1024)
        const meta = raw ? parseMarkdownFrontmatter(raw) : {}
        tryAddFile(relPath, 'project', meta.description || '工作区自定义规则')
      }
    } catch {
      // ignore unreadable directory
    }
  }

  return rules
}

async function discoverProjectRulesAsync(projectRoot: string | null): Promise<ComposerRuleEntry[]> {
  if (!projectRoot) return []
  try {
    const st = await fs.promises.stat(projectRoot)
    if (!st.isDirectory()) return []
  } catch {
    return []
  }
  const rules: ComposerRuleEntry[] = []
  const seen = new Set<string>()

  const knownChecks = await Promise.all(
    KNOWN_RULE_SPECS.map(async (spec) => {
      const abs = path.join(projectRoot, ...spec.relPath.split('/'))
      try {
        const st = await fs.promises.stat(abs)
        return st.isFile() ? spec : null
      } catch {
        return null
      }
    })
  )
  for (const spec of knownChecks) {
    if (!spec) continue
    const key = spec.relPath.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    rules.push({
      relPath: spec.relPath,
      name: path.basename(spec.relPath),
      scope: spec.scope,
      description: spec.description
    })
  }

  for (const relDir of ['.agents/rules', '.agent/rules']) {
    const absDir = path.join(projectRoot, ...relDir.split('/'))
    let files: fs.Dirent[]
    try {
      files = await fs.promises.readdir(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    const mdFiles = files.filter((f) => f.isFile() && f.name.toLowerCase().endsWith('.md'))
    const readItems = await mapWithConcurrency(mdFiles, 8, async (f) => ({
      relPath: `${relDir}/${f.name}`,
      name: f.name,
      raw: await readLeadingTextAsync(path.join(absDir, f.name), 1024)
    }))
    for (const item of readItems) {
      const key = item.relPath.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const meta = item.raw ? parseMarkdownFrontmatter(item.raw) : {}
      rules.push({
        relPath: item.relPath,
        name: item.name,
        scope: 'project',
        description: meta.description || '工作区自定义规则'
      })
    }
  }

  return rules
}

export interface ComposerCatalogServiceOptions {
  homeDir?: string
  codexHomeDir?: string
  cacheTtlMs?: number
}

interface CacheBucket {
  result: ComposerCatalogResult
  fetchedAt: number
}

/**
 * Discovers engine-native slash commands, installed project/user/built-in skills,
 * project workflows, and workspace rule files for the chat composer's `/`, `$`, and `@` palettes.
 * Zero Electron dependencies; fast TTL-cached local scan + live ACP command seeding.
 */
export class ComposerCatalogService {
  private readonly homeDir: string
  private readonly codexHomeDir: string | null
  private readonly cacheTtlMs: number
  private readonly cache = new Map<string, CacheBucket>()
  private readonly liveCommandsByEngine = new Map<EngineId, EngineCommandOption[]>()

  constructor(options: ComposerCatalogServiceOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir()
    this.codexHomeDir = options.codexHomeDir ?? (process.env.CODEX_HOME?.trim() || null)
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  }

  seedLiveEngineCommands(engine: EngineId, commands: EngineCommandOption[]): void {
    if (!commands || commands.length === 0) return
    const cleaned = commands
      .map((c) => ({
        name: c.name.trim().replace(/^\/+/, ''),
        description: c.description?.trim()
      }))
      .filter((c) => c.name.length > 0 && !INTERNAL_ONLY_SKILLS.has(c.name))
    if (cleaned.length === 0) return
    this.liveCommandsByEngine.set(engine, cleaned)
    // Invalidate cached entries for this engine so next fetch merges live commands
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${engine}::`)) {
        this.cache.delete(key)
      }
    }
  }

  private assembleAndCacheCatalog(
    engine: EngineId,
    cacheKey: string,
    skillsMap: Map<string, ComposerCommandEntry>,
    workflowsMap: Map<string, ComposerCommandEntry>,
    rules: ComposerRuleEntry[]
  ): ComposerCatalogResult {
    // Engine built-in slash commands + live ACP available_commands_update merge
    const builtins =
      engine === 'agy'
        ? AGY_BUILTIN_COMMANDS
        : engine === 'codex'
          ? CODEX_BUILTIN_COMMANDS
          : []
    const builtinByName = new Map<string, ComposerCommandEntry>(
      builtins.map((cmd) => [cmd.name.toLowerCase(), cmd])
    )
    const commandsMap = new Map<string, ComposerCommandEntry>()
    for (const cmd of builtins) {
      commandsMap.set(cmd.name.toLowerCase(), cmd)
    }

    const liveCommands = this.liveCommandsByEngine.get(engine) ?? []
    for (const live of liveCommands) {
      const key = live.name.toLowerCase()
      if (WORKBENCH_OWNED_COMMAND_NAMES.has(key)) continue
      // If a live command matches a discovered skill, keep it in `skills` (updating description if empty)
      if (skillsMap.has(key)) {
        const existingSkill = skillsMap.get(key)!
        if (!existingSkill.description && live.description) {
          skillsMap.set(key, { ...existingSkill, description: live.description })
        }
        continue
      }
      if (workflowsMap.has(key)) continue
      const existingBuiltin = builtinByName.get(key)
      if (existingBuiltin) {
        // Keep localized label & keywords from builtin while marking live availability
        commandsMap.set(key, {
          ...existingBuiltin,
          source: 'acp-live'
        })
      } else {
        commandsMap.set(key, {
          id: `${engine}:live:${key}`,
          name: live.name,
          description: live.description || `执行 ${engine.toUpperCase()} 命令 /${live.name}`,
          category: 'engine',
          source: 'acp-live',
          insertPrefix: '/'
        })
      }
    }

    const commands = [...commandsMap.values(), ...workflowsMap.values()]
    const skills = [...skillsMap.values()].sort((a, b) => {
      const rank = (s: ComposerCommandEntry['source']) =>
        s === 'project' ? 0 : s === 'user' ? 1 : 2
      const diff = rank(a.source) - rank(b.source)
      return diff !== 0 ? diff : a.name.localeCompare(b.name)
    })

    const result: ComposerCatalogResult = {
      engine,
      commands,
      skills,
      rules,
      fetchedAt: Date.now()
    }
    this.cache.set(cacheKey, { result, fetchedAt: result.fetchedAt })
    return result
  }

  getCatalog(input: {
    engine: EngineId
    projectRoot?: string | null
    refresh?: boolean
  }): ComposerCatalogResult {
    const projectRoot = input.projectRoot?.trim() ? path.resolve(input.projectRoot) : null
    const cacheKey = `${input.engine}::${projectRoot ?? ''}`
    if (!input.refresh) {
      const hit = this.cache.get(cacheKey)
      if (hit && Date.now() - hit.fetchedAt <= this.cacheTtlMs) {
        return hit.result
      }
    }

    const skillPrefix: '/' | '$' = input.engine === 'codex' ? '$' : '/'
    const skillsMap = new Map<string, ComposerCommandEntry>()
    const workflowsMap = new Map<string, ComposerCommandEntry>()

    // 1. Project-level skills & workflows (highest precedence)
    if (projectRoot) {
      scanSkillDirectory(path.join(projectRoot, '.agents', 'skills'), 'project', skillPrefix, skillsMap)
      scanSkillDirectory(path.join(projectRoot, '.agent', 'skills'), 'project', skillPrefix, skillsMap)
      scanSkillDirectory(path.join(projectRoot, '.codex', 'skills'), 'project', skillPrefix, skillsMap)
      scanSkillDirectory(path.join(projectRoot, '.codebuddy', 'skills'), 'project', skillPrefix, skillsMap)
      scanSkillDirectory(path.join(projectRoot, '.workbuddy', 'skills'), 'project', skillPrefix, skillsMap)
      scanSkillDirectory(path.join(projectRoot, '.claude', 'skills'), 'project', skillPrefix, skillsMap)
      scanWorkflowDirectory(path.join(projectRoot, '.agent', 'workflows'), 'project', workflowsMap)
      scanWorkflowDirectory(path.join(projectRoot, '.agents', 'workflows'), 'project', workflowsMap)
      scanWorkflowDirectory(path.join(projectRoot, '.claude', 'commands'), 'project', workflowsMap)
    }

    // 2. User-level shared & engine-specific skills
    if (input.engine === 'agy') {
      // Align with agy CLI precedence: user skills under ~/.gemini take precedence over ~/.agents/skills,
      // while user-installed ~/.agents/skills still override bundled builtin skills.
      scanSkillDirectory(path.join(this.homeDir, '.gemini', 'config', 'skills'), 'user', '/', skillsMap)
      scanSkillDirectory(
        path.join(this.homeDir, '.gemini', 'antigravity', 'skills'),
        'user',
        '/',
        skillsMap
      )
      scanSkillDirectory(path.join(this.homeDir, '.agents', 'skills'), 'user', '/', skillsMap)
      scanSkillDirectory(
        path.join(this.homeDir, '.gemini', 'antigravity', 'builtin', 'skills'),
        'builtin',
        '/',
        skillsMap
      )
    } else if (input.engine === 'workbuddy') {
      scanSkillDirectory(path.join(this.homeDir, '.codebuddy', 'skills'), 'user', '/', skillsMap)
      scanSkillDirectory(path.join(this.homeDir, '.workbuddy', 'skills'), 'user', '/', skillsMap)
      scanSkillDirectory(path.join(this.homeDir, '.agents', 'skills'), 'user', '/', skillsMap)
    } else {
      scanSkillDirectory(path.join(this.homeDir, '.agents', 'skills'), 'user', skillPrefix, skillsMap)
      if (this.codexHomeDir) {
        scanSkillDirectory(path.join(this.codexHomeDir, 'skills'), 'user', '$', skillsMap)
      }
      scanSkillDirectory(path.join(this.homeDir, '.codex', 'skills'), 'user', '$', skillsMap)
      if (this.codexHomeDir) {
        scanBundledCodexPluginSkills(path.join(this.codexHomeDir, 'plugins', 'cache'), skillsMap)
      }
      scanBundledCodexPluginSkills(path.join(this.homeDir, '.codex', 'plugins', 'cache'), skillsMap)
    }

    const rules = discoverProjectRules(projectRoot)
    return this.assembleAndCacheCatalog(input.engine, cacheKey, skillsMap, workflowsMap, rules)
  }

  async getCatalogAsync(input: {
    engine: EngineId
    projectRoot?: string | null
    refresh?: boolean
  }): Promise<ComposerCatalogResult> {
    const projectRoot = input.projectRoot?.trim() ? path.resolve(input.projectRoot) : null
    const cacheKey = `${input.engine}::${projectRoot ?? ''}`
    if (!input.refresh) {
      const hit = this.cache.get(cacheKey)
      if (hit && Date.now() - hit.fetchedAt <= this.cacheTtlMs) {
        return hit.result
      }
    }

    const skillPrefix: '/' | '$' = input.engine === 'codex' ? '$' : '/'
    const skillsMap = new Map<string, ComposerCommandEntry>()
    const workflowsMap = new Map<string, ComposerCommandEntry>()

    // Preserve deterministic precedence order across directories while performing non-blocking file I/O
    const [rules] = await Promise.all([
      discoverProjectRulesAsync(projectRoot),
      (async () => {
        if (projectRoot) {
          await scanSkillDirectoryAsync(path.join(projectRoot, '.agents', 'skills'), 'project', skillPrefix, skillsMap)
          await scanSkillDirectoryAsync(path.join(projectRoot, '.agent', 'skills'), 'project', skillPrefix, skillsMap)
          await scanSkillDirectoryAsync(path.join(projectRoot, '.codex', 'skills'), 'project', skillPrefix, skillsMap)
          await scanSkillDirectoryAsync(path.join(projectRoot, '.codebuddy', 'skills'), 'project', skillPrefix, skillsMap)
          await scanSkillDirectoryAsync(path.join(projectRoot, '.workbuddy', 'skills'), 'project', skillPrefix, skillsMap)
          await scanSkillDirectoryAsync(path.join(projectRoot, '.claude', 'skills'), 'project', skillPrefix, skillsMap)
          await scanWorkflowDirectoryAsync(path.join(projectRoot, '.agent', 'workflows'), 'project', workflowsMap)
          await scanWorkflowDirectoryAsync(path.join(projectRoot, '.agents', 'workflows'), 'project', workflowsMap)
          await scanWorkflowDirectoryAsync(path.join(projectRoot, '.claude', 'commands'), 'project', workflowsMap)
        }

        if (input.engine === 'agy') {
          await scanSkillDirectoryAsync(path.join(this.homeDir, '.gemini', 'config', 'skills'), 'user', '/', skillsMap)
          await scanSkillDirectoryAsync(
            path.join(this.homeDir, '.gemini', 'antigravity', 'skills'),
            'user',
            '/',
            skillsMap
          )
          await scanSkillDirectoryAsync(path.join(this.homeDir, '.agents', 'skills'), 'user', '/', skillsMap)
          await scanSkillDirectoryAsync(
            path.join(this.homeDir, '.gemini', 'antigravity', 'builtin', 'skills'),
            'builtin',
            '/',
            skillsMap
          )
        } else if (input.engine === 'workbuddy') {
          await scanSkillDirectoryAsync(path.join(this.homeDir, '.codebuddy', 'skills'), 'user', '/', skillsMap)
          await scanSkillDirectoryAsync(path.join(this.homeDir, '.workbuddy', 'skills'), 'user', '/', skillsMap)
          await scanSkillDirectoryAsync(path.join(this.homeDir, '.agents', 'skills'), 'user', '/', skillsMap)
        } else {
          await scanSkillDirectoryAsync(path.join(this.homeDir, '.agents', 'skills'), 'user', skillPrefix, skillsMap)
          if (this.codexHomeDir) {
            await scanSkillDirectoryAsync(path.join(this.codexHomeDir, 'skills'), 'user', '$', skillsMap)
          }
          await scanSkillDirectoryAsync(path.join(this.homeDir, '.codex', 'skills'), 'user', '$', skillsMap)
          if (this.codexHomeDir) {
            await scanBundledCodexPluginSkillsAsync(path.join(this.codexHomeDir, 'plugins', 'cache'), skillsMap)
          }
          await scanBundledCodexPluginSkillsAsync(path.join(this.homeDir, '.codex', 'plugins', 'cache'), skillsMap)
        }
      })()
    ])

    return this.assembleAndCacheCatalog(input.engine, cacheKey, skillsMap, workflowsMap, rules)
  }
}
