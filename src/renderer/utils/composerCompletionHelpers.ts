import { getEngineDisplayName, getEngineShortLabel } from './engineLabels'
import type { EngineId } from '@shared/events'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import {
  buildPromptTemplatePreview,
  normalizePromptTemplateTrigger,
  type PromptTemplate
} from '@shared/promptTemplates'
import type {
  ChatSessionReference,
  ComposerCatalogResult,
  ComposerCommandEntry,
  ComposerRuleEntry,
  FileSearchMatch,
  Session,
  VcsFileStatus
} from '@shared/types'

export type ComposerTriggerKind = '@' | '/' | '$'

export interface ComposerActiveToken {
  kind: ComposerTriggerKind
  start: number
  end: number
  query: string
}

/**
 * Detects an active `@` (context mention), `$` (skill invocation), or `/` (slash command)
 * token immediately before the caret.
 */
export function detectComposerToken(text: string, caret: number): ComposerActiveToken | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, safeCaret)

  // 1. @context mention anywhere after whitespace or start
  const atMatch = before.match(/(?:^|\s)@([^\s@]*)$/)
  if (atMatch) {
    const query = atMatch[1] ?? ''
    const start = safeCaret - query.length - 1
    return { kind: '@', start, end: safeCaret, query }
  }

  // 2. $skill mention anywhere after whitespace or start (Codex native style, works on AGY too)
  const dollarMatch = before.match(/(?:^|\s)\$([^\s$]*)$/)
  if (dollarMatch) {
    const query = dollarMatch[1] ?? ''
    const start = safeCaret - query.length - 1
    return { kind: '$', start, end: safeCaret, query }
  }

  // 3. /slash command anywhere after whitespace or start
  const slashMatch = before.match(/(?:^|\s)\/([^\s/]*)$/)
  if (slashMatch) {
    const query = slashMatch[1] ?? ''
    const start = safeCaret - query.length - 1
    return { kind: '/', start, end: safeCaret, query }
  }

  return null
}

/**
 * Normalizes line endings to `\n` to match HTML `<textarea>` DOM value normalization,
 * preventing off-by-one-per-line caret drift when inserting CRLF templates or drafts.
 */
export function normalizeTextareaLineEndings(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

/**
 * Replaces an active completion token (`@`, `/`, `$`) with `insertText` and returns the
 * normalized next draft and exact DOM caret offset.
 */
export function applyComposerTokenReplacement(
  text: string,
  token: Pick<ComposerActiveToken, 'start' | 'end'>,
  insertText: string
): { nextText: string; nextCaret: number } {
  const normalizedText = normalizeTextareaLineEndings(text)
  const normalizedInsert = normalizeTextareaLineEndings(insertText)
  const safeStart = Math.max(0, Math.min(token.start, normalizedText.length))
  const safeEnd = Math.max(safeStart, Math.min(token.end, normalizedText.length))
  const nextText =
    normalizedText.slice(0, safeStart) + normalizedInsert + normalizedText.slice(safeEnd)
  return {
    nextText,
    nextCaret: safeStart + normalizedInsert.length
  }
}

/**
 * Computes the next textarea text, caret position, and active token when the user clicks
 * an action in the `+` menu (e.g. insert `@`, `/`, or `$`).
 */
export function prepareTriggerInsertion(
  text: string,
  caret: number,
  trigger: ComposerTriggerKind
): { nextText: string; nextCaret: number; token: ComposerActiveToken } {
  const normalizedText = normalizeTextareaLineEndings(text)
  const safeCaret = Math.max(0, Math.min(caret, normalizedText.length))
  const needsSpaceBefore = safeCaret > 0 && !/\s/.test(normalizedText[safeCaret - 1] ?? '')
  const needsSpaceAfter =
    safeCaret < normalizedText.length && !/\s/.test(normalizedText[safeCaret] ?? '')
  const snippet = needsSpaceBefore ? ` ${trigger}` : trigger
  const suffix = needsSpaceAfter ? ' ' : ''
  const nextText =
    normalizedText.slice(0, safeCaret) + snippet + suffix + normalizedText.slice(safeCaret)
  const nextCaret = safeCaret + snippet.length
  return {
    nextText,
    nextCaret,
    token: { kind: trigger, start: nextCaret - 1, end: nextCaret, query: '' }
  }
}

export function splitDisplayPath(relPath: string): { fileName: string; dir: string } {
  const normalized = relPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return { fileName: normalized, dir: '' }
  return { fileName: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}

function fuzzySubsequenceScore(haystack: string, needle: string): number {
  if (!needle || needle.length > haystack.length) return 0
  let hIdx = 0
  let consecutive = 0
  let firstMatch = -1
  let lastMatch = -1
  for (let i = 0; i < needle.length; i++) {
    const found = haystack.indexOf(needle[i]!, hIdx)
    if (found < 0) return 0
    if (firstMatch < 0) firstMatch = found
    if (found === hIdx) consecutive += 1
    lastMatch = found
    hIdx = found + 1
  }
  const span = Math.max(1, lastMatch - firstMatch + 1)
  return 15 + Math.round((needle.length / span) * 15) + Math.min(10, consecutive * 2)
}

export function scoreTextMatch(
  query: string,
  primary: string,
  secondary = '',
  keywords: readonly string[] = []
): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1

  const p = primary.toLowerCase()
  const s = secondary.toLowerCase()

  if (p === q) return 120
  if (p.startsWith(q)) return 96
  if (p.includes(q)) return 78
  for (const kw of keywords) {
    const k = kw.toLowerCase()
    if (k === q) return 92
    if (k.startsWith(q)) return 74
    if (k.includes(q)) return 62
  }
  if (s.includes(q)) return 46

  const fuzzyPrimary = fuzzySubsequenceScore(p, q)
  if (fuzzyPrimary > 0) return fuzzyPrimary + 10
  for (const kw of keywords) {
    const fuzzyKw = fuzzySubsequenceScore(kw.toLowerCase(), q)
    if (fuzzyKw > 0) return fuzzyKw
  }
  return 0
}

export type AtMentionKind =
  | 'vcs-all'
  | 'vcs-file'
  | 'open-file'
  | 'session'
  | 'rule'
  | 'folder'
  | 'file'
  | 'skill'

export interface AtMentionItem {
  id: string
  kind: AtMentionKind
  sectionId: string
  sectionLabel: string
  title: string
  subtitle?: string
  badge?: string
  badgeTone?: 'info' | 'warn' | 'success' | 'danger' | 'neutral'
  insertText: string
  /** Structured session reference payload when `kind === 'session'`. */
  sessionRef?: ChatSessionReference
  disabled?: boolean
}

function vcsStatusLabel(status: VcsFileStatus['status']): {
  badge: string
  tone: AtMentionItem['badgeTone']
} {
  switch (status) {
    case 'added':
    case 'untracked':
      return { badge: status === 'added' ? 'A' : '?', tone: 'success' }
    case 'deleted':
      return { badge: 'D', tone: 'danger' }
    case 'conflicted':
      return { badge: '!', tone: 'danger' }
    case 'renamed':
      return { badge: 'R', tone: 'info' }
    default:
      return { badge: 'M', tone: 'warn' }
  }
}

export interface BuildAtMentionItemsInput {
  query: string
  engine: EngineId
  fileMatches: readonly FileSearchMatch[]
  openTabPaths?: readonly string[]
  vcsFiles?: readonly VcsFileStatus[]
  rules?: readonly ComposerRuleEntry[]
  skills?: readonly ComposerCommandEntry[]
  sessions?: readonly Session[]
  currentSessionId?: string | null
  currentProjectId?: string | null
  projectNameById?: ReadonlyMap<string, string>
  alreadyReferencedSessionIds?: ReadonlySet<string>
}

/**
 * Builds a categorized, deduplicated list of `@` mention suggestions combining:
 * VCS dirty files (+ batch insert), open workbench tabs, project rules/docs,
 * fuzzy-matched workspace files & directories, and installed skills.
 */
export function buildAtMentionItems(input: BuildAtMentionItemsInput): AtMentionItem[] {
  const q = input.query.trim().toLowerCase()
  const seenPaths = new Set<string>()
  const out: AtMentionItem[] = []

  const vcsFiles = input.vcsFiles ?? []
  const openTabPaths = input.openTabPaths ?? []
  const rules = input.rules ?? []
  const skills = input.skills ?? []
  const sessions = input.sessions ?? []
  const currentSessionId = input.currentSessionId ?? null
  const currentProjectId = input.currentProjectId ?? null
  const projectNameById = input.projectNameById
  const alreadyReferencedSessionIds = input.alreadyReferencedSessionIds

  // 1. Uncommitted VCS changes (with batch shortcut when > 1 file)
  if (vcsFiles.length > 0) {
    const vcsSectionItems: Array<{ item: AtMentionItem; score: number }> = []
    if (vcsFiles.length > 1) {
      const batchScore = scoreTextMatch(q, 'diff', '全部未提交变更', [
        'diff',
        'changes',
        'changed',
        'git',
        'svn',
        'vcs',
        '变更',
        '改动',
        '修改'
      ])
      if (!q || batchScore > 0) {
        const subset = vcsFiles.slice(0, 8).map((f) => `@${f.relPath.replace(/\\/g, '/')}`)
        const suffix = vcsFiles.length > 8 ? ` （共 ${vcsFiles.length} 个变更文件）` : ''
        vcsSectionItems.push({
          score: q ? batchScore + 10 : 100,
          item: {
            id: 'at:vcs-all',
            kind: 'vcs-all',
            sectionId: 'vcs',
            sectionLabel: '未提交变更',
            title: `全部未提交变更 (${vcsFiles.length} 个文件)`,
            subtitle: vcsFiles
              .slice(0, 3)
              .map((f) => splitDisplayPath(f.relPath).fileName)
              .join('、'),
            badge: 'Diff',
            badgeTone: 'warn',
            insertText: `${subset.join(' ')}${suffix} `
          }
        })
      }
    }

    for (const vf of vcsFiles) {
      const normalized = vf.relPath.replace(/\\/g, '/')
      const { fileName, dir } = splitDisplayPath(normalized)
      const score = scoreTextMatch(q, fileName, normalized, ['diff', 'changed', '变更'])
      if (q && score === 0) continue
      const { badge, tone } = vcsStatusLabel(vf.status)
      vcsSectionItems.push({
        score,
        item: {
          id: `at:vcs:${normalized}`,
          kind: 'vcs-file',
          sectionId: 'vcs',
          sectionLabel: '未提交变更',
          title: fileName,
          subtitle: dir || normalized,
          badge,
          badgeTone: tone,
          insertText: `@${normalized} `
        }
      })
    }

    vcsSectionItems.sort((a, b) => b.score - a.score)
    const maxVcs = q ? 8 : 5
    for (const entry of vcsSectionItems.slice(0, maxVcs)) {
      out.push(entry.item)
      if (entry.item.kind === 'vcs-file') {
        seenPaths.add(entry.item.insertText.slice(1).trim().toLowerCase())
      }
    }
  }

  // 2. Open Right Workbench tabs (preview / diff files)
  if (openTabPaths.length > 0) {
    const tabItems: Array<{ item: AtMentionItem; score: number }> = []
    for (const rawPath of openTabPaths) {
      const normalized = rawPath.replace(/\\/g, '/')
      if (!normalized || seenPaths.has(normalized.toLowerCase())) continue
      const { fileName, dir } = splitDisplayPath(normalized)
      const score = scoreTextMatch(q, fileName, normalized, ['open', 'tab', '打开'])
      if (q && score === 0) continue
      seenPaths.add(normalized.toLowerCase())
      tabItems.push({
        score,
        item: {
          id: `at:open:${normalized}`,
          kind: 'open-file',
          sectionId: 'open',
          sectionLabel: '已打开文件',
          title: fileName,
          subtitle: dir || normalized,
          badge: '已打开',
          badgeTone: 'info',
          insertText: `@${normalized} `
        }
      })
    }
    tabItems.sort((a, b) => b.score - a.score)
    for (const entry of tabItems.slice(0, q ? 6 : 4)) {
      out.push(entry.item)
    }
  }

  // 2.5. Referenceable Sessions (current project recent chats by default; cross-project when searching)
  const sessionSectionItems: Array<{ item: AtMentionItem; score: number; lastActiveAt: number }> = []
  const isExplicitSessionQuery =
    q === 'chat' ||
    q === 'chats' ||
    q === 'session' ||
    q === 'sessions' ||
    q === 'thread' ||
    q === 'threads' ||
    q === '对话' ||
    q === '会话' ||
    q === '历史'
  if (sessions.length > 0) {
    for (const s of sessions) {
      if (s.id === currentSessionId) continue
      const tags = Array.isArray(s.tags) ? s.tags : []
      if (tags.includes(SIDE_CHAT_INTERNAL_TAG)) continue
      if (alreadyReferencedSessionIds?.has(s.id)) continue
      const isSameProject = Boolean(currentProjectId && s.projectId === currentProjectId)
      const isArchived = s.archivedAt !== null && s.archivedAt !== undefined
      // Browse mode (empty query): keep the popup concise with recent active sessions in current project
      if (!q && (!isSameProject || isArchived)) continue
      const projectName = projectNameById?.get(s.projectId)
      const visibleTags = tags.filter((t) => t !== SIDE_CHAT_INTERNAL_TAG)
      const engLabel = getEngineShortLabel(s.engine)
      const title = s.title?.trim() || `${engLabel} 会话`
      const keywords = [
        'chat',
        'chats',
        'session',
        'sessions',
        'thread',
        'threads',
        '对话',
        '会话',
        '历史',
        s.engine,
        engLabel,
        ...(projectName ? [projectName] : []),
        ...visibleTags
      ]
      const baseScore = q ? scoreTextMatch(q, title, projectName ?? '', keywords) : 50
      if (q && baseScore === 0) continue
      const boost = (isSameProject ? 18 : 0) + (isArchived ? -12 : 0) + (s.pinned ? 4 : 0)
      const subtitleParts: string[] = []
      if (!isSameProject && projectName) subtitleParts.push(projectName)
      if (visibleTags.length > 0) subtitleParts.push(visibleTags.slice(0, 2).map((t) => `#${t}`).join(' '))
      if (s.status === 'running') subtitleParts.push('运行中')
      else if (isArchived) subtitleParts.push('已归档')
      else if (isSameProject && subtitleParts.length === 0) subtitleParts.push('当前项目')

      sessionSectionItems.push({
        score: baseScore + boost,
        lastActiveAt: s.lastActiveAt,
        item: {
          id: `at:session:${s.id}`,
          kind: 'session',
          sectionId: 'sessions',
          sectionLabel: q ? '历史对话' : '最近对话',
          title,
          subtitle: subtitleParts.join(' · '),
          badge: engLabel,
          badgeTone:
            s.engine === 'agy' ? 'info' : s.engine === 'codex' ? 'success' : 'warn',
          insertText: '',
          sessionRef: {
            sessionId: s.id,
            title,
            engine: s.engine,
            projectId: s.projectId,
            ...(projectName ? { projectName } : {})
          }
        }
      })
    }
    sessionSectionItems.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : b.lastActiveAt - a.lastActiveAt
    )
    const maxSessions = q ? 8 : 4
    const pickedSessions = sessionSectionItems.slice(0, maxSessions).map((entry) => entry.item)
    if (isExplicitSessionQuery) {
      out.unshift(...pickedSessions)
    } else {
      out.push(...pickedSessions)
    }
  }

  // 3. Project Rules & Key Docs (AGENTS.md, GEMINI.md, .agents/rules/*, docs/Roadmap.md...)
  if (rules.length > 0) {
    const ruleItems: Array<{ item: AtMentionItem; score: number }> = []
    for (const rule of rules) {
      const normalized = rule.relPath.replace(/\\/g, '/')
      if (seenPaths.has(normalized.toLowerCase())) continue
      const score = scoreTextMatch(q, rule.name, `${normalized} ${rule.description ?? ''}`, [
        'rule',
        'rules',
        '规则',
        '文档',
        'agents',
        'roadmap'
      ])
      if (q && score === 0) continue
      seenPaths.add(normalized.toLowerCase())
      ruleItems.push({
        score,
        item: {
          id: `at:rule:${normalized}`,
          kind: 'rule',
          sectionId: 'rules',
          sectionLabel: '项目规则与文档',
          title: rule.name,
          subtitle: rule.description ? `${normalized} · ${rule.description}` : normalized,
          badge: rule.scope === 'project' ? '规则' : '文档',
          badgeTone: rule.scope === 'project' ? 'info' : 'neutral',
          insertText: `@${normalized} `
        }
      })
    }
    ruleItems.sort((a, b) => b.score - a.score)
    for (const entry of ruleItems.slice(0, q ? 6 : 4)) {
      out.push(entry.item)
    }
  }

  // 4. Workspace Files & Folders (from FileTreeService fuzzy search)
  for (const m of input.fileMatches) {
    const normalized = m.relPath.replace(/\\/g, '/').replace(/\/+$/, '')
    if (!normalized || seenPaths.has(normalized.toLowerCase())) continue
    seenPaths.add(normalized.toLowerCase())
    const { fileName, dir } = splitDisplayPath(normalized)
    if (m.isDirectory) {
      out.push({
        id: `at:dir:${normalized}`,
        kind: 'folder',
        sectionId: 'files',
        sectionLabel: '文件与目录',
        title: `${fileName}/`,
        subtitle: dir || '根目录',
        badge: '目录',
        badgeTone: 'neutral',
        insertText: `@${normalized}/ `
      })
    } else {
      out.push({
        id: `at:file:${normalized}`,
        kind: 'file',
        sectionId: 'files',
        sectionLabel: '文件与目录',
        title: fileName,
        subtitle: dir,
        insertText: `@${normalized} `
      })
    }
  }

  // 5. Installed Skills (surface when searching, or top few when browsing)
  if (skills.length > 0) {
    const skillItems: Array<{ item: AtMentionItem; score: number }> = []
    const prefix = input.engine === 'codex' ? '$' : '/'
    for (const skill of skills) {
      const score = scoreTextMatch(q, skill.name, skill.description, [
        'skill',
        'skills',
        '技能',
        ...(skill.keywords ?? [])
      ])
      if (q && score === 0) continue
      skillItems.push({
        score,
        item: {
          id: `at:skill:${skill.name}`,
          kind: 'skill',
          sectionId: 'skills',
          sectionLabel: '已安装技能',
          title: `${prefix}${skill.name}`,
          subtitle: skill.description,
          badge: skill.source === 'project' ? '项目技能' : skill.source === 'builtin' ? '内置' : '技能',
          badgeTone: skill.source === 'project' ? 'success' : 'info',
          insertText: `${prefix}${skill.name} `
        }
      })
    }
    skillItems.sort((a, b) => b.score - a.score)
    const maxSkills = q ? 8 : 4
    for (const entry of skillItems.slice(0, maxSkills)) {
      out.push(entry.item)
    }
  }

  return out
}

export interface WorkbenchSlashCommandDef {
  id: string
  command: string
  label: string
  description: string
  keywords: string[]
  disabled?: boolean
  action?: 'execute' | 'insert'
  insertText?: string
  badge?: string
  badgeTone?: SlashPaletteItem['badgeTone']
}

export interface SlashPaletteItem {
  id: string
  command: string
  label: string
  description: string
  sectionId: 'template' | 'engine' | 'workbench' | 'workflow' | 'skill'
  sectionLabel: string
  action: 'execute' | 'insert'
  workbenchCommandId?: string
  insertText?: string
  badge?: string
  badgeTone?: 'info' | 'warn' | 'success' | 'neutral'
  tooltip?: string
  disabled?: boolean
}

/**
 * Builds the unified `/` palette combining global user prompt templates, engine-native commands
 * (AGY / Codex), Patchbay workbench commands, project workflows, and installed skills.
 * When querying, sections with stronger matches float to the top so Enter selects the best match.
 */
export function buildSlashPaletteItems(input: {
  query: string
  engine: EngineId
  workbenchCommands: readonly WorkbenchSlashCommandDef[]
  catalog: ComposerCatalogResult | null
  promptTemplates?: readonly PromptTemplate[]
}): SlashPaletteItem[] {
  const q = input.query.trim().toLowerCase()
  const engineSectionLabel = `${getEngineDisplayName(input.engine)} 命令`

  interface ScoredBucket {
    sectionId: SlashPaletteItem['sectionId']
    defaultOrder: number
    bestScore: number
    items: Array<{ item: SlashPaletteItem; score: number }>
  }

  const buckets: Record<SlashPaletteItem['sectionId'], ScoredBucket> = {
    template: { sectionId: 'template', defaultOrder: 0, bestScore: 0, items: [] },
    engine: { sectionId: 'engine', defaultOrder: 1, bestScore: 0, items: [] },
    workbench: { sectionId: 'workbench', defaultOrder: 2, bestScore: 0, items: [] },
    workflow: { sectionId: 'workflow', defaultOrder: 3, bestScore: 0, items: [] },
    skill: { sectionId: 'skill', defaultOrder: 4, bestScore: 0, items: [] }
  }

  // 0. Global user prompt templates (highest priority on exact trigger match; never shadowed by built-ins)
  const seenTemplateTriggers = new Set<string>()
  for (const tpl of input.promptTemplates ?? []) {
    const trigger = normalizePromptTemplateTrigger(tpl.trigger)
    if (!trigger || !tpl.content.trim() || seenTemplateTriggers.has(trigger)) continue
    seenTemplateTriggers.add(trigger)
    const desc = tpl.description.trim()
    const preview = buildPromptTemplatePreview(tpl.content, 96)
    const rawScore = scoreTextMatch(q, trigger, `${desc} ${preview}`, [
      ...(desc ? [desc] : []),
      'template',
      'prompt',
      'snippet',
      '模板',
      '提示词',
      '快捷'
    ])
    if (q && rawScore === 0) continue
    // Boost exact trigger match so user-defined templates always win Enter/Tab even if overlapping a built-in name
    const score = q && trigger === q ? rawScore + 8 : rawScore
    buckets.template.bestScore = Math.max(buckets.template.bestScore, score)
    buckets.template.items.push({
      score,
      item: {
        id: `tpl:${tpl.id}`,
        command: `/${trigger}`,
        label: desc || trigger,
        description: preview,
        sectionId: 'template',
        sectionLabel: '快捷提示词',
        action: 'insert',
        insertText: tpl.content,
        badge: '模板',
        badgeTone: 'warn',
        tooltip: tpl.content.length > 420 ? `${tpl.content.slice(0, 420)}…` : tpl.content
      }
    })
  }

  const seenCommandNames = new Set<string>()

  // 1. Workbench commands (Patchbay immediate UI actions)
  for (const cmd of input.workbenchCommands) {
    const bareName = cmd.command.replace(/^\/+/, '').toLowerCase()
    seenCommandNames.add(bareName)
    const score = scoreTextMatch(q, bareName, `${cmd.label} ${cmd.description}`, cmd.keywords)
    if (q && score === 0) continue
    buckets.workbench.bestScore = Math.max(buckets.workbench.bestScore, score)
    const cmdAction = cmd.action ?? 'execute'
    buckets.workbench.items.push({
      score,
      item: {
        id: `wb:${cmd.id}`,
        command: cmd.command,
        label: cmd.label,
        description: cmd.description,
        sectionId: 'workbench',
        sectionLabel: '工作台命令',
        action: cmdAction,
        insertText: cmdAction === 'insert' ? (cmd.insertText ?? `${cmd.command} `) : undefined,
        workbenchCommandId: cmdAction === 'insert' ? undefined : cmd.id,
        badge: cmd.badge ?? (cmdAction === 'insert' ? '侧聊' : '执行'),
        badgeTone: cmd.badgeTone ?? (cmdAction === 'insert' ? 'info' : 'neutral'),
        disabled: cmd.disabled
      }
    })
  }

  // 2. Engine-native commands & project workflows
  const catalogCommands = input.catalog?.commands ?? []
  for (const entry of catalogCommands) {
    const bareName = entry.name.toLowerCase()
    if (seenCommandNames.has(bareName)) continue
    seenCommandNames.add(bareName)
    const isWorkflow = entry.category === 'workflow'
    const score = scoreTextMatch(
      q,
      entry.name,
      `${entry.label ?? ''} ${entry.description}`,
      entry.keywords ?? []
    )
    if (q && score === 0) continue
    const targetBucket = isWorkflow ? buckets.workflow : buckets.engine
    targetBucket.bestScore = Math.max(targetBucket.bestScore, score)
    targetBucket.items.push({
      score,
      item: {
        id: entry.id,
        command: `/${entry.name}`,
        label: entry.label || entry.name,
        description: entry.description,
        sectionId: isWorkflow ? 'workflow' : 'engine',
        sectionLabel: isWorkflow ? '项目工作流' : engineSectionLabel,
        action: 'insert',
        insertText: `/${entry.name} `,
        badge: isWorkflow ? '工作流' : entry.source === 'acp-live' ? '实时' : '命令',
        badgeTone: isWorkflow ? 'success' : 'info'
      }
    })
  }

  // 3. Installed Skills (AGY inserts `/skill `, Codex inserts `$skill `)
  const catalogSkills = input.catalog?.skills ?? []
  for (const skill of catalogSkills) {
    const bareName = skill.name.toLowerCase()
    if (seenCommandNames.has(bareName)) continue
    seenCommandNames.add(bareName)
    const score = scoreTextMatch(q, skill.name, skill.description, [
      'skill',
      '技能',
      ...(skill.keywords ?? [])
    ])
    if (q && score === 0) continue
    const prefix = input.engine === 'codex' ? '$' : '/'
    buckets.skill.bestScore = Math.max(buckets.skill.bestScore, score)
    buckets.skill.items.push({
      score,
      item: {
        id: skill.id,
        command: `${prefix}${skill.name}`,
        label: skill.label || skill.name,
        description: skill.description,
        sectionId: 'skill',
        sectionLabel: '已安装技能',
        action: 'insert',
        insertText: `${prefix}${skill.name} `,
        badge:
          skill.source === 'project' ? '项目' : skill.source === 'builtin' ? '内置' : '技能',
        badgeTone: skill.source === 'project' ? 'success' : 'info'
      }
    })
  }

  const orderedBuckets = Object.values(buckets).filter((b) => b.items.length > 0)
  if (q) {
    orderedBuckets.sort((a, b) => b.bestScore - a.bestScore || a.defaultOrder - b.defaultOrder)
  } else {
    orderedBuckets.sort((a, b) => a.defaultOrder - b.defaultOrder)
  }

  const flat: SlashPaletteItem[] = []
  for (const bucket of orderedBuckets) {
    if (q) {
      bucket.items.sort((a, b) => b.score - a.score)
    }
    for (const entry of bucket.items) {
      flat.push(entry.item)
    }
  }
  return flat
}

/**
 * Builds the `$` skill palette (all installed skills + project workflows).
 */
export function buildSkillPaletteItems(input: {
  query: string
  engine: EngineId
  catalog: ComposerCatalogResult | null
}): SlashPaletteItem[] {
  const q = input.query.trim().toLowerCase()
  const prefix = input.engine === 'codex' ? '$' : '/'
  const skills = input.catalog?.skills ?? []
  const workflows = (input.catalog?.commands ?? []).filter((c) => c.category === 'workflow')
  const scored: Array<{ item: SlashPaletteItem; score: number; rank: number }> = []

  for (const skill of skills) {
    const score = scoreTextMatch(q, skill.name, skill.description, skill.keywords ?? [])
    if (q && score === 0) continue
    const rank = skill.source === 'project' ? 0 : skill.source === 'user' ? 1 : 2
    scored.push({
      score,
      rank,
      item: {
        id: skill.id,
        command: `${prefix}${skill.name}`,
        label: skill.label || skill.name,
        description: skill.description,
        sectionId: 'skill',
        sectionLabel: '已安装技能',
        action: 'insert',
        insertText: `${prefix}${skill.name} `,
        badge:
          skill.source === 'project' ? '项目' : skill.source === 'builtin' ? '内置' : '技能',
        badgeTone: skill.source === 'project' ? 'success' : 'info'
      }
    })
  }

  for (const wf of workflows) {
    const score = scoreTextMatch(q, wf.name, wf.description, wf.keywords ?? [])
    if (q && score === 0) continue
    scored.push({
      score,
      rank: 0,
      item: {
        id: wf.id,
        command: `/${wf.name}`,
        label: wf.label || wf.name,
        description: wf.description,
        sectionId: 'workflow',
        sectionLabel: '项目工作流',
        action: 'insert',
        insertText: `/${wf.name} `,
        badge: '工作流',
        badgeTone: 'success'
      }
    })
  }

  scored.sort((a, b) =>
    q ? b.score - a.score || a.rank - b.rank : a.rank - b.rank || a.item.command.localeCompare(b.item.command)
  )
  return scored.map((s) => s.item)
}

export interface PromptTemplatePickerItem {
  id: string
  trigger: string
  command: string
  title: string
  preview: string
  content: string
  tooltip: string
}

/**
 * Builds the dedicated prompt template picker list (used by the toolbar "模板" button & `Ctrl+/`).
 * - Empty query preserves the user's manual settings order (no truncation up to 200 templates).
 * - Non-empty query searches trigger word, Chinese/English description, and full body content,
 *   ranking exact/prefix trigger & description matches strictly above body-only matches.
 */
export function buildPromptTemplatePickerItems(
  templates: readonly PromptTemplate[] | undefined,
  rawQuery: string
): PromptTemplatePickerItem[] {
  const q = rawQuery.trim().replace(/^\/+/, '').trim().toLowerCase()
  const seenTriggers = new Set<string>()
  const scored: Array<{ item: PromptTemplatePickerItem; score: number; order: number }> = []

  const list = templates ?? []
  for (let i = 0; i < list.length; i++) {
    const tpl = list[i]!
    const trigger = normalizePromptTemplateTrigger(tpl.trigger)
    const content = normalizeTextareaLineEndings(tpl.content)
    if (!trigger || !content.trim() || seenTriggers.has(trigger)) continue
    seenTriggers.add(trigger)

    const desc = tpl.description.trim()
    const preview = buildPromptTemplatePreview(content, 120)
    let score = 1

    if (q) {
      const triggerScore = scoreTextMatch(q, trigger)
      const descScore = desc ? scoreTextMatch(q, desc) : 0
      const primaryScore = Math.max(
        trigger === q ? triggerScore + 12 : triggerScore,
        descScore > 0 ? descScore + 4 : 0
      )
      if (primaryScore > 0) {
        score = primaryScore
      } else {
        const lowerBody = content.toLowerCase()
        if (lowerBody.includes(q)) {
          score = 32
        } else {
          continue
        }
      }
    }

    scored.push({
      score,
      order: i,
      item: {
        id: tpl.id,
        trigger,
        command: `/${trigger}`,
        title: desc || trigger,
        preview,
        content,
        tooltip: content.length > 420 ? `${content.slice(0, 420)}…` : content
      }
    })
  }

  if (q) {
    scored.sort((a, b) => b.score - a.score || a.order - b.order)
  }
  return scored.map((entry) => entry.item)
}

export interface TextSelectionRange {
  start: number
  end: number
}

/**
 * Inserts a prompt template at the captured selection range (or replaces an active `/` token
 * when the picker was opened while typing `/...`).
 * When `ensureSeparator` is true (e.g. Shift+Enter chained insertion), inserts a newline
 * between non-whitespace preceding text and non-whitespace template content so chained blocks
 * never glue together awkwardly.
 */
export function insertPromptTemplateAtSelection(input: {
  text: string
  selection: TextSelectionRange
  insertText: string
  activeSlashToken?: Pick<ComposerActiveToken, 'start' | 'end'> | null
  ensureSeparator?: boolean
}): { nextText: string; nextCaret: number } {
  const normalizedText = normalizeTextareaLineEndings(input.text)
  const normalizedInsert = normalizeTextareaLineEndings(input.insertText)

  const rawStart = input.activeSlashToken ? input.activeSlashToken.start : input.selection.start
  const rawEnd = input.activeSlashToken ? input.activeSlashToken.end : input.selection.end
  const safeStart = Math.max(0, Math.min(rawStart, normalizedText.length))
  const safeEnd = Math.max(safeStart, Math.min(rawEnd, normalizedText.length))

  let prefix = ''
  if (
    input.ensureSeparator &&
    safeStart === safeEnd &&
    safeStart > 0 &&
    normalizedInsert.length > 0 &&
    !/\s/.test(normalizedText[safeStart - 1] ?? '') &&
    !/^\s/.test(normalizedInsert)
  ) {
    prefix = '\n'
  }

  const payload = prefix + normalizedInsert
  const nextText = normalizedText.slice(0, safeStart) + payload + normalizedText.slice(safeEnd)
  return {
    nextText,
    nextCaret: safeStart + payload.length
  }
}
