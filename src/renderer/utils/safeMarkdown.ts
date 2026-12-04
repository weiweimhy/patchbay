import { Marked, type Tokens } from 'marked'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isSafeHref(href: string | null | undefined): boolean {
  if (!href) return false
  const normalized = href.trim().replace(/[\u0000-\u0020]+/g, '').toLowerCase()
  if (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:')
  ) {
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
