export type PromptTokenKind = 'text' | 'skill' | 'command' | 'file' | 'folder'

export interface PromptTokenSegment {
  kind: PromptTokenKind
  text: string
  /** Normalized workspace path without leading `@` (for `file` / `folder`). */
  target?: string
  /** Bare command or skill name without leading `/` or `$`. */
  name?: string
  /** Original trigger prefix (`/` | `$` | `@`). */
  prefix?: '/' | '$' | '@'
  start: number
  end: number
}

export interface TokenizePromptOptions {
  /** Lowercase known skill/workflow names (used to distinguish `/skill` from `/command`). */
  knownSkillNames?: ReadonlySet<string>
  /** Lowercase known slash command names (e.g. `compact`, `plan`, `clear`). */
  knownCommandNames?: ReadonlySet<string>
}

const EXTENSIONLESS_FILE_NAMES = new Set([
  'dockerfile',
  'makefile',
  'gnumakefile',
  'readme',
  'license',
  'licence',
  'changelog',
  'changes',
  'contributing',
  'codeowners',
  'authors',
  'notice',
  'procfile',
  'gemfile',
  'rakefile',
  'vagrantfile',
  'brewfile',
  'justfile',
  'taskfile',
  'jenkinsfile',
  'cmakelists',
  'containerfile',
  'podfile',
  'fastfile',
  'appfile',
  'cartfile',
  'berksfile',
  'capfile',
  'guardfile',
  'flake',
  'owners'
])

const BUILTIN_SLASH_COMMAND_NAMES = new Set([
  'clear',
  'compact',
  'diff',
  'export',
  'help',
  'model',
  'new',
  'plan',
  'reset',
  'review',
  'status',
  'switch',
  'usage',
  'btw',
  'rewind',
  'goal',
  'schedule',
  'browser',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'swarm'
])

const LEADING_BOUNDARY_RE = /[\s(（[【,，、;；:：]/
const TRAILING_PUNCT_RE = /[),.;:!?，。、；：！？]+$/
const DISALLOWED_COMMAND_FOLLOW_RE = /[a-zA-Z0-9_./\\:=]/
const DISALLOWED_SKILL_FOLLOW_RE = /[a-zA-Z0-9_/\\:=$]/

function isLikelyFilePath(raw: string): boolean {
  if (!raw || raw === '.' || raw === '..') return false
  if (raw.includes('/') || raw.includes('\\')) {
    const normalized = raw.replace(/\\/g, '/')
    return !normalized.startsWith('/') && !normalized.endsWith('/')
  }
  // Dotfiles like .gitignore, .editorconfig, .npmrc
  if (raw.startsWith('.') && raw.length > 1 && /^[.][a-zA-Z0-9._-]+$/.test(raw)) {
    return true
  }
  // Standard filename.ext (optionally with :line or #Lline suffix)
  const strippedAnchor = raw
    .replace(/#L?\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, '')
  if (/^[^\s@/\\]+\.[a-zA-Z0-9_-]+$/.test(strippedAnchor)) {
    return true
  }
  return EXTENSIONLESS_FILE_NAMES.has(strippedAnchor.toLowerCase())
}

function isLikelyFolderPath(raw: string): boolean {
  if (!raw || raw.length < 2) return false
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || !normalized.endsWith('/')) return false
  const withoutTrailing = normalized.replace(/\/+$/, '')
  return withoutTrailing.length > 0 && withoutTrailing !== '.' && withoutTrailing !== '..'
}

/**
 * Splits a prompt string into contiguous text and inline token segments
 * (`@file`, `@folder/`, `/skill`, `/command`, `$skill`) while guaranteeing
 * `segments.map(s => s.text).join('') === text` for zero-drift textarea overlays.
 */
export function tokenizePromptText(
  text: string,
  options?: TokenizePromptOptions
): PromptTokenSegment[] {
  if (!text) return []

  const segments: PromptTokenSegment[] = []
  let textStart = 0
  let i = 0

  const flushText = (end: number) => {
    if (end > textStart) {
      segments.push({
        kind: 'text',
        text: text.slice(textStart, end),
        start: textStart,
        end
      })
    }
  }

  while (i < text.length) {
    const ch = text[i]
    const atBoundary = i === 0 || LEADING_BOUNDARY_RE.test(text[i - 1]!)

    if (atBoundary && ch === '@') {
      const rest = text.slice(i + 1)
      const rawMatch = rest.match(/^[^\s@,，、;；)）\]】]+/)
      if (rawMatch) {
        const candidate = rawMatch[0]!.replace(TRAILING_PUNCT_RE, '')
        if (candidate) {
          const isFolder = isLikelyFolderPath(candidate)
          const isFile = !isFolder && isLikelyFilePath(candidate)
          if (isFolder || isFile) {
            flushText(i)
            const tokenEnd = i + 1 + candidate.length
            segments.push({
              kind: isFolder ? 'folder' : 'file',
              text: text.slice(i, tokenEnd),
              target: candidate.replace(/\\/g, '/'),
              prefix: '@',
              start: i,
              end: tokenEnd
            })
            i = tokenEnd
            textStart = i
            continue
          }
        }
      }
    } else if (atBoundary && ch === '$') {
      const rest = text.slice(i + 1)
      const skillMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9_-]*)/)
      if (skillMatch) {
        const name = skillMatch[1]!
        const tokenEnd = i + 1 + name.length
        const nextChar = text[tokenEnd]
        if (!nextChar || !DISALLOWED_SKILL_FOLLOW_RE.test(nextChar)) {
          flushText(i)
          segments.push({
            kind: 'skill',
            text: text.slice(i, tokenEnd),
            name,
            prefix: '$',
            start: i,
            end: tokenEnd
          })
          i = tokenEnd
          textStart = i
          continue
        }
      }
    } else if (atBoundary && ch === '/') {
      const rest = text.slice(i + 1)
      const cmdMatch = rest.match(/^([a-zA-Z0-9][a-zA-Z0-9_-]*)/)
      if (cmdMatch) {
        const name = cmdMatch[1]!
        const tokenEnd = i + 1 + name.length
        const nextChar = text[tokenEnd]
        if (!nextChar || !DISALLOWED_COMMAND_FOLLOW_RE.test(nextChar)) {
          const lower = name.toLowerCase()
          let kind: 'skill' | 'command'
          if (options?.knownSkillNames?.has(lower)) {
            kind = 'skill'
          } else if (options?.knownCommandNames?.has(lower)) {
            kind = 'command'
          } else if (BUILTIN_SLASH_COMMAND_NAMES.has(lower)) {
            kind = 'command'
          } else {
            kind = 'skill'
          }
          flushText(i)
          segments.push({
            kind,
            text: text.slice(i, tokenEnd),
            name,
            prefix: '/',
            start: i,
            end: tokenEnd
          })
          i = tokenEnd
          textStart = i
          continue
        }
      }
    }

    i += 1
  }

  flushText(text.length)
  return segments
}

export function hasHighlightablePromptTokens(
  text: string,
  options?: TokenizePromptOptions
): boolean {
  if (!text || (!text.includes('/') && !text.includes('@') && !text.includes('$'))) {
    return false
  }
  return tokenizePromptText(text, options).some((seg) => seg.kind !== 'text')
}
