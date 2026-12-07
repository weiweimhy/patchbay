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
  const needsTokensInspection = Boolean(opts?.streaming && hasUnclosedTrailingFence(md))
  if (!needsTokensInspection && !opts?.expandedCodeBlocks) {
    activeRenderContext = {
      codeIndex: 0,
      unclosedCodeIndex: null
    }
    try {
      return safeMarked.parse(md) as string
    } finally {
      activeRenderContext = null
    }
  }

  const tokens = safeMarked.lexer(md)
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
