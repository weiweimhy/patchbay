import { Marked, Renderer, type Tokens } from 'marked'

export const CODE_BLOCK_COLLAPSE_LINES = 24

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
      const rawLang = (token.lang ?? '').trim().split(/\s+/)[0] ?? ''
      const safeLang = escapeHtml(rawLang || 'text')
      const safeCode = escapeHtml(token.text)
      const lineCount = token.text ? token.text.split(/\r\n|\n/).length : 0
      const isCollapsible = lineCount > CODE_BLOCK_COLLAPSE_LINES
      const blockClass = isCollapsible ? 'md-code-block is-collapsible is-collapsed' : 'md-code-block'
      const lineBadge = lineCount > 0 ? `<span class="md-code-lines">${lineCount} 行</span>` : ''
      const collapseBtn = isCollapsible
        ? `<button type="button" class="md-code-expand-btn" data-toggle-code-collapse="1" data-line-count="${lineCount}" aria-expanded="false">展开全部代码（共 ${lineCount} 行）</button>`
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
      return `<img src="${safeSrc}" alt="${alt}" />`
    }
  }
})

export function renderSafeMarkdownHtml(md: string): string {
  return safeMarked.parse(md) as string
}
