import { Marked, Renderer, type Token, type Tokens } from 'marked'

export const CODE_BLOCK_COLLAPSE_LINES = 24

export interface RenderSafeMarkdownOptions {
  /**
   * When true, a trailing unclosed fenced code block is kept uncollapsed so users
   * can watch the latest streamed lines without a fade mask or jumping toggle.
   */
  streaming?: boolean
  /**
   * User-toggled expand/collapse states keyed by 0-based code block index within
   * this markdown document (`true` = expanded, `false` = collapsed).
   */
  expandedCodeBlocks?: ReadonlyMap<number, boolean> | Readonly<Record<number, boolean>>
}

interface MarkdownRenderContext {
  codeIndex: number
  unclosedCodeIndex: number | null
  expandedCodeBlocks?: ReadonlyMap<number, boolean> | Readonly<Record<number, boolean>>
}

let activeRenderContext: MarkdownRenderContext | null = null

interface ParsedOrderedCandidate {
  lineIndex: number
  indent: string
  num: number
  kind: 'standard' | 'missing-space' | 'cjk-dot' | 'cjk-comma'
  delim: '.' | ')'
  body: string
  needsSpaceFix: boolean
}

const FILE_EXT_LIKE_BODY = /^[a-zA-Z0-9]{1,5}(?:[\s,.;:!?)]|$)/
const CJK_START_RE = /^[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/

function parseOrderedCandidate(line: string, lineIndex: number): ParsedOrderedCandidate | null {
  // 1. Standard ordered marker with ASCII or Unicode whitespace (e.g. "1. foo", "1.\u00a0foo", "1.\u3000foo")
  const stdMatch = line.match(/^( {0,3})(\d{1,3})([.)])([ \t\u00a0\u3000]+)(.*)$/)
  if (stdMatch) {
    const [, indent, numStr, delim, ws, body] = stdMatch
    const hasUnicodeWs = /[\u00a0\u3000]/.test(ws!)
    return {
      lineIndex,
      indent: indent!,
      num: Number.parseInt(numStr!, 10),
      kind: 'standard',
      delim: delim as '.' | ')',
      body: body!,
      needsSpaceFix: hasUnicodeWs
    }
  }

  // 2. Missing space after "." or ")" (e.g. "1.第一条", "2.Fix bug"), excluding decimals/versions ("1.5", "1.0.0")
  const tightMatch = line.match(/^( {0,3})(\d{1,3})([.)])([^\s\d.)].*)$/)
  if (tightMatch) {
    const [, indent, numStr, delim, body] = tightMatch
    return {
      lineIndex,
      indent: indent!,
      num: Number.parseInt(numStr!, 10),
      kind: 'missing-space',
      delim: delim as '.' | ')',
      body: body!,
      needsSpaceFix: true
    }
  }

  // 3. Fullwidth dot or Chinese enumeration comma ("1．第一条", "1、第一条")
  const cjkMatch = line.match(/^( {0,3})(\d{1,3})([．、])[ \t\u00a0\u3000]*(.+)$/)
  if (cjkMatch) {
    const [, indent, numStr, punct, body] = cjkMatch
    return {
      lineIndex,
      indent: indent!,
      num: Number.parseInt(numStr!, 10),
      kind: punct === '．' ? 'cjk-dot' : 'cjk-comma',
      delim: '.',
      body: body!,
      needsSpaceFix: true
    }
  }

  return null
}

/**
 * Normalizes common user-typed ordered list variants outside fenced code blocks so
 * inputs like "1.第一条\n2.第二条", "1、第一条\n2、第二条", "1．第一条\n2．第二条",
 * or non-breaking spaces ("1.\u00a0item") reliably render as GFM <ol> lists without
 * corrupting code blocks, decimals (1.5), versions (1.0.0), or standalone filenames (1.png).
 */
export function normalizeOrderedListMarkdown(md: string): string {
  if (!md) return md
  const hasCrlf = md.includes('\r\n')
  const lines = md.split(/\r\n|\n/)
  const inFence = new Array<boolean>(lines.length).fill(false)

  let openFence: { char: '`' | '~'; length: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!openFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
      if (openMatch) {
        const marker = openMatch[1]!
        const info = openMatch[2] ?? ''
        if (!(marker[0] === '`' && info.includes('`'))) {
          openFence = { char: marker[0] as '`' | '~', length: marker.length }
          inFence[i] = true
        }
      }
    } else {
      inFence[i] = true
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
      if (closeMatch) {
        const marker = closeMatch[1]!
        if (marker[0] === openFence.char && marker.length >= openFence.length) {
          openFence = null
        }
      }
    }
  }

  const candidates = new Map<number, ParsedOrderedCandidate>()
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue
    const parsed = parseOrderedCandidate(lines[i]!, i)
    if (parsed) candidates.set(i, parsed)
  }

  if (candidates.size === 0) return md

  // Group adjacent ordered list candidates (allowing blank lines between loose items)
  const visited = new Set<number>()
  const linesToNormalize = new Set<number>()
  const insertBlankBefore = new Set<number>()

  for (let i = 0; i < lines.length; i++) {
    const first = candidates.get(i)
    if (!first || visited.has(i)) continue

    const group: ParsedOrderedCandidate[] = [first]
    visited.add(i)

    let cursor = i + 1
    while (cursor < lines.length) {
      if (inFence[cursor]) break
      const curLine = lines[cursor]!
      if (curLine.trim() === '') {
        cursor++
        continue
      }
      const nextCand = candidates.get(cursor)
      if (nextCand && nextCand.indent.length === first.indent.length) {
        const compatible =
          nextCand.kind === first.kind ||
          ((first.kind === 'standard' || first.kind === 'missing-space') &&
            (nextCand.kind === 'standard' || nextCand.kind === 'missing-space'))
        if (compatible) {
          group.push(nextCand)
          visited.add(cursor)
          cursor++
          continue
        }
      }
      break
    }

    const isMultiItem = group.length >= 2
    const hasSequentialNumbers =
      isMultiItem && group.some((item, idx) => idx > 0 && item.num === group[idx - 1]!.num + 1)

    for (const item of group) {
      if (!item.needsSpaceFix) continue
      if (item.kind === 'standard') {
        linesToNormalize.add(item.lineIndex)
      } else if (item.kind === 'missing-space') {
        const isLikelyFilename = item.delim === '.' && FILE_EXT_LIKE_BODY.test(item.body)
        if ((hasSequentialNumbers && !isLikelyFilename) || (item.num === 1 && CJK_START_RE.test(item.body))) {
          linesToNormalize.add(item.lineIndex)
        }
      } else if (item.kind === 'cjk-dot' || item.kind === 'cjk-comma') {
        if (hasSequentialNumbers) {
          linesToNormalize.add(item.lineIndex)
        }
      }
    }

    // CommonMark forbids a non-1 ordered list from interrupting a paragraph without a blank line
    if (hasSequentialNumbers && first.num > 1 && first.lineIndex > 0) {
      const prevIdx = first.lineIndex - 1
      const prevLine = lines[prevIdx]!
      if (!inFence[prevIdx] && prevLine.trim() !== '' && !candidates.has(prevIdx)) {
        insertBlankBefore.add(first.lineIndex)
      }
    }
  }

  if (linesToNormalize.size === 0 && insertBlankBefore.size === 0) {
    return md
  }

  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (insertBlankBefore.has(i)) {
      out.push('')
    }
    if (linesToNormalize.has(i)) {
      const item = candidates.get(i)!
      out.push(`${item.indent}${item.num}${item.delim} ${item.body}`)
    } else {
      out.push(lines[i]!)
    }
  }

  return out.join(hasCrlf ? '\r\n' : '\n')
}

/**
 * Detects whether a markdown snippet currently ends inside an unclosed GFM fenced
 * code block (``` or ~~~).
 */
export function hasUnclosedTrailingFence(md: string): boolean {
  if (!md) return false
  const lines = md.split(/\r\n|\n/)
  let openFence: { char: '`' | '~'; length: number } | null = null

  for (const line of lines) {
    if (!openFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
      if (openMatch) {
        const marker = openMatch[1]!
        const info = openMatch[2] ?? ''
        // Per CommonMark/GFM spec, backtick info strings cannot contain backticks
        if (marker[0] === '`' && info.includes('`')) {
          continue
        }
        openFence = { char: marker[0] as '`' | '~', length: marker.length }
      }
    } else {
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
      if (closeMatch) {
        const marker = closeMatch[1]!
        if (marker[0] === openFence.char && marker.length >= openFence.length) {
          openFence = null
        }
      }
    }
  }

  return openFence !== null
}

function countCodeTokens(tokens: ReadonlyArray<Token> | undefined): number {
  if (!tokens || tokens.length === 0) return 0
  let count = 0
  for (const token of tokens) {
    if (token.type === 'code') {
      count += 1
      continue
    }
    if ('tokens' in token && Array.isArray(token.tokens)) {
      count += countCodeTokens(token.tokens)
    }
    if (token.type === 'list' && Array.isArray((token as Tokens.List).items)) {
      for (const item of (token as Tokens.List).items) {
        count += countCodeTokens(item.tokens)
      }
    }
  }
  return count
}

function readCodeBlockExpansion(
  prefs: ReadonlyMap<number, boolean> | Readonly<Record<number, boolean>> | undefined,
  index: number
): boolean | undefined {
  if (!prefs) return undefined
  if (prefs instanceof Map) {
    return prefs.get(index)
  }
  const value = (prefs as Readonly<Record<number, boolean>>)[index]
  return typeof value === 'boolean' ? value : undefined
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function decodeBasicHtmlEntities(input: string): string {
  return input.replace(/&(?:#(\d+)|#x([0-9a-f]+)|tab|newline|colon);/gi, (full, dec, hex) => {
    if (dec) {
      const cp = Number.parseInt(dec, 10)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (hex) {
      const cp = Number.parseInt(hex, 16)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    const lower = full.toLowerCase()
    if (lower === '&tab;') return '\t'
    if (lower === '&newline;') return '\n'
    if (lower === '&colon;') return ':'
    return full
  })
}

function isSafeHref(href: string | null | undefined): boolean {
  if (!href) return false
  const trimmed = href.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false

  const checkScheme = (candidate: string): boolean => {
    const compact = candidate.replace(/[\u0000-\u0020]+/g, '').toLowerCase()
    if (
      compact.startsWith('javascript:') ||
      compact.startsWith('vbscript:') ||
      compact.startsWith('data:') ||
      compact.startsWith('blob:') ||
      compact.startsWith('about:') ||
      compact.startsWith('chrome:')
    ) {
      return false
    }
    // Block UNC paths and remote file:// hosts
    if (
      compact.startsWith('\\\\') ||
      compact.startsWith('//') ||
      (compact.startsWith('file://') && !/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(compact))
    ) {
      return false
    }
    return true
  }

  const entityDecoded = decodeBasicHtmlEntities(trimmed)
  if (!checkScheme(trimmed) || !checkScheme(entityDecoded)) return false
  try {
    const uriDecoded = decodeURIComponent(entityDecoded.replace(/%(?![0-9a-f]{2})/gi, '%25'))
    if (!checkScheme(uriDecoded) || !checkScheme(decodeBasicHtmlEntities(uriDecoded))) return false
  } catch {
    return false
  }
  return true
}

const safeMarked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // Completely disable raw HTML injection to prevent persistent XSS from LLM outputs
    html(token: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(token.text)
    },
    link(token: Tokens.Link): string {
      const text = this.parser.parseInline(token.tokens)
      if (!isSafeHref(token.href)) {
        return text
      }
      const safeHref = escapeHtml(token.href)
      const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : ''
      return `<a href="${safeHref}"${titleAttr}>${text}</a>`
    },
    table(token: Tokens.Table): string {
      const tableHtml = Renderer.prototype.table.call(this, token)
      return `<div class="md-table-wrap">${tableHtml}</div>`
    },
    code(token: Tokens.Code): string {
      const ctx = activeRenderContext
      const blockIndex = ctx ? ctx.codeIndex++ : 0
      const isUnclosedStreamingBlock =
        ctx !== null && ctx.unclosedCodeIndex !== null && blockIndex === ctx.unclosedCodeIndex
      const rawLang = (token.lang ?? '').trim().split(/\s+/)[0] ?? ''
      const safeLang = escapeHtml(rawLang || 'text')
      const safeCode = escapeHtml(token.text)
      const lineCount = token.text ? token.text.split(/\r\n|\n/).length : 0
      const isCollapsible = lineCount > CODE_BLOCK_COLLAPSE_LINES && !isUnclosedStreamingBlock
      const userExpanded = readCodeBlockExpansion(ctx?.expandedCodeBlocks, blockIndex)
      const isCollapsed = isCollapsible && userExpanded !== true
      const blockClass = isCollapsible
        ? isCollapsed
          ? 'md-code-block is-collapsible is-collapsed'
          : 'md-code-block is-collapsible'
        : 'md-code-block'
      const lineBadge = lineCount > 0 ? `<span class="md-code-lines">${lineCount} 行</span>` : ''
      const collapseBtn = isCollapsible
        ? `<button type="button" class="md-code-expand-btn" data-toggle-code-collapse="1" data-code-index="${blockIndex}" data-line-count="${lineCount}" aria-expanded="${String(!isCollapsed)}">${
            isCollapsed
              ? `展开全部代码（共 ${lineCount} 行）`
              : `收起代码（共 ${lineCount} 行）`
          }</button>`
        : ''
      return (
        `<div class="${blockClass}">` +
        `<div class="md-code-header">` +
        `<div class="md-code-header-left"><span class="md-code-lang">${safeLang}</span>${lineBadge}</div>` +
        `<button type="button" class="md-code-copy" data-copy-code="1" title="复制代码">复制</button>` +
        `</div>` +
        `<pre><code>${safeCode}</code></pre>` +
        collapseBtn +
        `</div>`
      )
    },
    image(token: Tokens.Image): string {
      const alt = escapeHtml(token.text || '')
      if (!isSafeHref(token.href) || !/^https?:\/\//i.test(token.href.trim())) {
        return alt ? `[Image: ${alt}]` : '[Image]'
      }
      const safeSrc = escapeHtml(token.href)
      return `<img src="${safeSrc}" alt="${alt}" loading="lazy" />`
    }
  }
})

export function renderSafeMarkdownHtml(
  md: string,
  opts?: RenderSafeMarkdownOptions
): string {
  const normalizedMd = normalizeOrderedListMarkdown(md)
  const needsTokensInspection = Boolean(opts?.streaming && hasUnclosedTrailingFence(normalizedMd))
  if (!needsTokensInspection && !opts?.expandedCodeBlocks) {
    activeRenderContext = {
      codeIndex: 0,
      unclosedCodeIndex: null
    }
    try {
      return safeMarked.parse(normalizedMd) as string
    } finally {
      activeRenderContext = null
    }
  }

  const tokens = safeMarked.lexer(normalizedMd)
  const totalCodeBlocks = needsTokensInspection ? countCodeTokens(tokens) : 0
  activeRenderContext = {
    codeIndex: 0,
    unclosedCodeIndex: needsTokensInspection && totalCodeBlocks > 0 ? totalCodeBlocks - 1 : null,
    expandedCodeBlocks: opts?.expandedCodeBlocks
  }
  try {
    return safeMarked.parser(tokens)
  } finally {
    activeRenderContext = null
  }
}
