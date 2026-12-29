import {
  createChatQuoteItem,
  type ChatQuoteFileContext,
  type ChatQuoteItem,
  type FileQuoteSourceKind
} from './chatSelectionHelpers'

const MAX_SYMBOL_SCAN_LINES = 160
const MAX_SYMBOL_HINT_CHARS = 64
const MAX_SURROUNDING_LINE_CHARS = 200

const EXT_TO_CODE_LANG: Readonly<Record<string, string>> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  py: 'python',
  pyw: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  cs: 'csharp',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  c: 'c',
  h: 'c',
  lua: 'lua',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  dart: 'dart',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
  bat: 'batch',
  cmd: 'batch',
  sql: 'sql',
  json: 'json',
  jsonc: 'jsonc',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  xml: 'xml',
  svg: 'xml',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  vue: 'vue',
  svelte: 'svelte',
  md: 'markdown',
  mdx: 'mdx',
  csv: 'csv',
  tsv: 'tsv',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gradle: 'groovy',
  proto: 'protobuf',
  graphql: 'graphql',
  gql: 'graphql'
}

const CONTROL_FLOW_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'catch',
  'finally',
  'try',
  'return',
  'throw',
  'new',
  'await',
  'yield',
  'case',
  'default',
  'with',
  'typeof',
  'instanceof',
  'delete',
  'void'
])

/**
 * Infer a Markdown fenced code language identifier from a workspace/external file path.
 */
export function inferCodeFenceLang(relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').trim()
  if (!normalized) return null
  const base = normalized.split('/').pop()?.toLowerCase() ?? ''
  if (!base) return null
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile'
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile'
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === base.length - 1) return null
  const ext = base.slice(dotIdx + 1)
  return EXT_TO_CODE_LANG[ext] ?? null
}

function clampSymbolHint(raw: string): string {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (compact.length <= MAX_SYMBOL_HINT_CHARS) return compact
  return `${compact.slice(0, MAX_SYMBOL_HINT_CHARS - 1).trimEnd()}…`
}

function countLeadingSpaces(line: string): number {
  let n = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i)
    if (ch === 32) n += 1
    else if (ch === 9) n += 2
    else break
  }
  return n
}

function matchCodeSymbolLine(trimmed: string, lang: string | null): string | null {
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
    return null
  }

  if (lang === 'markdown' || lang === 'mdx') {
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed)
    return heading ? `${heading[1]} ${heading[2]!.trim()}` : null
  }

  if (lang === 'python') {
    const pyMatch = /^(?:async\s+)?(def|class)\s+([A-Za-z_][\w]*)/.exec(trimmed)
    return pyMatch ? `${pyMatch[1]} ${pyMatch[2]}` : null
  }

  if (lang === 'go') {
    const goFunc = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/.exec(trimmed)
    if (goFunc) return `func ${goFunc[1]}`
    const goType = /^type\s+([A-Za-z_][\w]*)\s+(struct|interface)\b/.exec(trimmed)
    if (goType) return `type ${goType[1]} ${goType[2]}`
    return null
  }

  if (lang === 'rust') {
    const rsMatch =
      /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|mod|impl)\s+([A-Za-z_][\w:<>,\s]*?)(?:\s*[({<]|$)/.exec(
        trimmed
      )
    if (rsMatch) return `${rsMatch[1]} ${rsMatch[2]!.trim()}`
    return null
  }

  if (lang === 'lua') {
    const luaMatch = /^(?:local\s+)?function\s+([A-Za-z_][\w.:]*)/.exec(trimmed)
    return luaMatch ? `function ${luaMatch[1]}` : null
  }

  if (lang === 'toml' || lang === 'ini') {
    const sec = /^\[([^\]]+)\]/.exec(trimmed)
    return sec ? `[${sec[1]!.trim()}]` : null
  }

  if (lang === 'yaml') {
    const yamlKey = /^([A-Za-z0-9_.-]+)\s*:\s*(?:#.*)?$/.exec(trimmed)
    return yamlKey ? yamlKey[1]! : null
  }

  if (lang === 'json' || lang === 'jsonc') {
    const jsonKey = /^"([^"]+)"\s*:\s*[[{]/.exec(trimmed)
    return jsonKey ? `"${jsonKey[1]}"` : null
  }

  // TypeScript / JavaScript / Vue / Svelte / Java / C# / C++ / Swift / PHP / Dart
  const declMatch =
    /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|namespace|record|struct)\s+([A-Za-z_$][\w$]*)/.exec(
      trimmed
    )
  if (declMatch) {
    return `${declMatch[1]!.replace('*', '')} ${declMatch[2]}`
  }

  const arrowVarMatch =
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(
      trimmed
    )
  if (arrowVarMatch) {
    return arrowVarMatch[1]!
  }

  const reactComponentMatch =
    /^(?:export\s+)?const\s+([A-Z][\w$]*)\s*(?::[^=]+)?=\s*(?:React\.)?(?:memo|forwardRef|lazy)\s*\(/.exec(
      trimmed
    )
  if (reactComponentMatch) {
    return reactComponentMatch[1]!
  }

  const methodMatch =
    /^(?:(?:public|private|protected|internal|static|readonly|override|virtual|abstract|async|synchronized)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?::\s*[^={;]+)?\{\s*$/.exec(
      trimmed
    )
  if (methodMatch && !CONTROL_FLOW_KEYWORDS.has(methodMatch[1]!)) {
    return methodMatch[1]!
  }

  return null
}

function splitNormalizedLines(docText: string): string[] {
  return docText.replace(/\r\n?/g, '\n').split('\n')
}

function extractEnclosingSymbolHintFromLines(
  lines: readonly string[],
  startLine: number,
  relPath: string
): string | null {
  if (lines.length === 0 || !Number.isFinite(startLine) || startLine < 1) return null
  const clampedIdx = Math.min(lines.length - 1, Math.max(0, Math.floor(startLine) - 1))
  const lang = inferCodeFenceLang(relPath)
  const isIndentScoped = lang === 'python' || lang === 'yaml'
  const targetIndent = countLeadingSpaces(lines[clampedIdx] ?? '')
  const floorIdx = Math.max(0, clampedIdx - MAX_SYMBOL_SCAN_LINES)

  for (let i = clampedIdx; i >= floorIdx; i--) {
    const raw = lines[i] ?? ''
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (isIndentScoped && i < clampedIdx && countLeadingSpaces(raw) >= targetIndent) {
      continue
    }
    const matched = matchCodeSymbolLine(trimmed, lang)
    if (matched) {
      return clampSymbolHint(matched)
    }
  }
  return null
}

function extractSurroundingLineContextFromLines(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  selectedText: string
): string | null {
  if (lines.length === 0 || startLine < 1 || startLine !== endLine) return null
  const normalizedSelected = selectedText.trim()
  if (!normalizedSelected || normalizedSelected.includes('\n')) return null
  const fullLine = (lines[startLine - 1] ?? '').trim()
  if (!fullLine || fullLine === normalizedSelected) return null
  if (normalizedSelected.length >= fullLine.length * 0.85) return null
  if (fullLine.length <= MAX_SURROUNDING_LINE_CHARS) return fullLine
  return `${fullLine.slice(0, MAX_SURROUNDING_LINE_CHARS - 1).trimEnd()}…`
}

/**
 * Lightweight zero-dependency upward scan to find the nearest enclosing symbol or
 * Markdown heading around `startLine` (1-based). Bounded to `MAX_SYMBOL_SCAN_LINES`
 * for O(1) UI responsiveness on large files.
 */
export function extractEnclosingSymbolHint(
  docText: string,
  startLine: number,
  relPath: string
): string | null {
  if (!docText || !Number.isFinite(startLine) || startLine < 1) return null
  return extractEnclosingSymbolHintFromLines(splitNormalizedLines(docText), startLine, relPath)
}

/**
 * When a user selects only a partial inline fragment within a single line (e.g. a variable
 * or expression rather than the entire line), return the full trimmed line as concise
 * single-line context. For full-line or multi-line selections, returns `null` to avoid bloat.
 */
export function extractSurroundingLineContext(
  docText: string,
  startLine: number,
  endLine: number,
  selectedText: string
): string | null {
  if (!docText || startLine < 1 || startLine !== endLine) return null
  const normalizedSelected = selectedText.trim()
  if (!normalizedSelected || normalizedSelected.includes('\n')) return null
  return extractSurroundingLineContextFromLines(
    splitNormalizedLines(docText),
    startLine,
    endLine,
    selectedText
  )
}

/**
 * Find the nearest preceding Markdown heading inside a rendered `.md-body` container
 * for a DOM selection range.
 */
export function extractNearestDomHeadingHint(
  container: HTMLElement | null,
  anchorNode: Node | null
): string | null {
  if (!container || !anchorNode) return null
  const headings = container.querySelectorAll('h1, h2, h3, h4, h5, h6')
  let nearest: HTMLElement | null = null
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i] as HTMLElement
    const rel = h.compareDocumentPosition(anchorNode)
    if (
      h === anchorNode ||
      (rel & Node.DOCUMENT_POSITION_CONTAINED_BY) !== 0 ||
      (rel & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    ) {
      nearest = h
    } else {
      break
    }
  }
  if (!nearest) return null
  const text = nearest.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  if (!text) return null
  const level = Number.parseInt(nearest.tagName.slice(1), 10)
  const prefix = Number.isInteger(level) && level >= 1 && level <= 6 ? `${'#'.repeat(level)} ` : ''
  return clampSymbolHint(`${prefix}${text}`)
}

export interface BuildFileSelectionQuoteInput {
  relPath: string
  absPath?: string | null
  isExternal?: boolean
  selectedText: string
  startLine?: number | null
  endLine?: number | null
  totalLines?: number | null
  docText?: string | null
  codeLang?: string | null
  symbolHint?: string | null
  isDirtyDraft?: boolean
  sourceKind?: FileQuoteSourceKind
  metaHint?: string | null
}

/**
 * Construct a unified `ChatQuoteItem` from a selection inside an opened workbench file,
 * enriching it with Codex/Antigravity-style lightweight pointer + structural context.
 */
export function buildFileSelectionQuote(input: BuildFileSelectionQuoteInput): ChatQuoteItem | null {
  const startLine =
    typeof input.startLine === 'number' && Number.isFinite(input.startLine) && input.startLine > 0
      ? Math.floor(input.startLine)
      : null
  const endLine =
    typeof input.endLine === 'number' && Number.isFinite(input.endLine) && input.endLine > 0
      ? Math.max(startLine ?? 1, Math.floor(input.endLine))
      : startLine

  const inferredLang =
    input.codeLang !== undefined
      ? input.codeLang
      : input.sourceKind === 'markdown' || input.sourceKind === 'rich'
        ? null
        : inferCodeFenceLang(input.relPath)

  const needsDocLines =
    Boolean(input.docText && startLine) &&
    (input.symbolHint === undefined || Boolean(endLine && startLine === endLine))
  const docLines = needsDocLines && input.docText ? splitNormalizedLines(input.docText) : null

  const symbolHint =
    input.symbolHint !== undefined
      ? input.symbolHint
      : docLines && startLine
        ? extractEnclosingSymbolHintFromLines(docLines, startLine, input.relPath)
        : null

  const surroundingLine =
    docLines && startLine && endLine
      ? extractSurroundingLineContextFromLines(docLines, startLine, endLine, input.selectedText)
      : null

  const fileContext: ChatQuoteFileContext = {
    relPath: input.relPath,
    ...(input.absPath ? { absPath: input.absPath } : {}),
    ...(input.isExternal ? { isExternal: true } : {}),
    ...(startLine ? { startLine } : {}),
    ...(endLine ? { endLine } : {}),
    ...(typeof input.totalLines === 'number' && input.totalLines > 0
      ? { totalLines: Math.floor(input.totalLines) }
      : {}),
    ...(symbolHint ? { symbolHint } : {}),
    ...(surroundingLine ? { surroundingLine } : {}),
    ...(input.isDirtyDraft ? { isDirtyDraft: true } : {}),
    ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
    ...(input.metaHint ? { metaHint: input.metaHint } : {})
  }

  return createChatQuoteItem({
    text: input.selectedText,
    role: 'file',
    codeLang: inferredLang,
    fileContext
  })
}

export interface BuildWholeFileQuoteInput {
  relPath: string
  absPath?: string | null
  isExternal?: boolean
  totalLines?: number | null
  viewportLine?: number | null
  docText?: string | null
  isDirtyDraft?: boolean
  sourceKind?: FileQuoteSourceKind
  metaHint?: string | null
}

/**
 * Construct a pointer-first whole-file `ChatQuoteItem` (never dumps full file body into
 * the prompt; provides canonical path + scale + viewport/symbol hint so the agent can
 * read on demand cleanly).
 */
export function buildWholeFileQuote(input: BuildWholeFileQuoteInput): ChatQuoteItem | null {
  const viewportLine =
    typeof input.viewportLine === 'number' &&
    Number.isFinite(input.viewportLine) &&
    input.viewportLine > 0
      ? Math.floor(input.viewportLine)
      : null
  const totalLines =
    typeof input.totalLines === 'number' && Number.isFinite(input.totalLines) && input.totalLines > 0
      ? Math.floor(input.totalLines)
      : null
  const symbolHint =
    input.docText && viewportLine
      ? extractEnclosingSymbolHint(input.docText, viewportLine, input.relPath)
      : null

  const previewParts: string[] = ['整个文件']
  if (totalLines) previewParts.push(`共 ${totalLines} 行`)
  if (viewportLine) previewParts.push(`当前约 L${viewportLine}`)
  if (symbolHint) previewParts.push(symbolHint)
  if (input.metaHint) previewParts.push(input.metaHint)
  if (input.isDirtyDraft) previewParts.push('含未保存草稿')

  const fileContext: ChatQuoteFileContext = {
    relPath: input.relPath,
    ...(input.absPath ? { absPath: input.absPath } : {}),
    ...(input.isExternal ? { isExternal: true } : {}),
    ...(viewportLine ? { startLine: viewportLine } : {}),
    ...(totalLines ? { totalLines } : {}),
    ...(symbolHint ? { symbolHint } : {}),
    isWholeFile: true,
    ...(input.isDirtyDraft ? { isDirtyDraft: true } : {}),
    ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
    ...(input.metaHint ? { metaHint: input.metaHint } : {})
  }

  return createChatQuoteItem({
    text: previewParts.join(' · '),
    role: 'file',
    codeLang: null,
    fileContext
  })
}
