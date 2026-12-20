import type { MermaidConfig } from 'mermaid'

export type MermaidThemeMode = 'dark' | 'light'

type MermaidApi = typeof import('mermaid')['default']

interface CachedMermaidEntry {
  renderId: string
  svg: string
}

interface StoredBlockUiPrefs {
  view?: 'diagram' | 'source'
  zoom?: number
}

const MAX_SVG_CACHE_ENTRIES = 128
const MAX_UI_PREF_ENTRIES = 64
const MIN_MERMAID_ZOOM = 0.5
const MAX_MERMAID_ZOOM = 2.0
const MERMAID_ZOOM_STEP = 0.25

export const MERMAID_MAX_TEXT_SIZE = 32_000
export const MERMAID_MAX_EDGES = 300
export const MERMAID_SECURE_CONFIG_KEYS: readonly string[] = [
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'maxEdges',
  'suppressErrorRendering',
  'themeCSS',
  'themeVariables',
  'flowchart'
]

const MERMAID_SHADOW_BASE_STYLE =
  '<style>:host{display:block;position:relative;contain:layout paint}svg{display:block;margin:0 auto;height:auto}foreignObject{overflow:visible}.nodeLabel,.edgeLabel{line-height:1.45}</style>'

const svgCache = new Map<string, CachedMermaidEntry>()
const blockUiPrefs = new Map<string, StoredBlockUiPrefs>()
const blockRenderTokens = new WeakMap<HTMLElement, number>()
const stageShadowRoots = new WeakMap<HTMLElement, ShadowRoot>()

let mermaidLoaderPromise: Promise<MermaidApi> | null = null
let mermaidLoaderOverrideForTests: (() => Promise<MermaidApi>) | null = null
let initializedTheme: MermaidThemeMode | null = null
let renderSequence = 0
let renderTokenSeq = 0
let renderQueue: Promise<void> = Promise.resolve()
let activeRuntimeCleanup: (() => void) | null = null

export function resolveMermaidTheme(root?: Element | null): MermaidThemeMode {
  const target = root ?? (typeof document !== 'undefined' ? document.documentElement : null)
  const attr = target?.getAttribute('data-theme')
  return attr === 'light' ? 'light' : 'dark'
}

export function clampMermaidZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1
  const snapped = Math.round(zoom * 100) / 100
  return Math.min(MAX_MERMAID_ZOOM, Math.max(MIN_MERMAID_ZOOM, snapped))
}

export function buildMermaidConfig(theme: MermaidThemeMode): MermaidConfig {
  const isLight = theme === 'light'
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    maxTextSize: MERMAID_MAX_TEXT_SIZE,
    maxEdges: MERMAID_MAX_EDGES,
    secure: [...MERMAID_SECURE_CONFIG_KEYS],
    theme: 'base',
    themeVariables: isLight
      ? {
          darkMode: false,
          background: '#f6f8fa',
          fontFamily:
            "Inter, 'Segoe UI', system-ui, -apple-system, 'Microsoft YaHei', sans-serif",
          fontSize: '13px',
          primaryColor: '#ffffff',
          primaryTextColor: '#0f172a',
          primaryBorderColor: '#3b82f6',
          secondaryColor: '#f1f5f9',
          secondaryTextColor: '#1e293b',
          secondaryBorderColor: '#94a3b8',
          tertiaryColor: '#eef2f7',
          tertiaryTextColor: '#334155',
          tertiaryBorderColor: '#cbd5e1',
          lineColor: '#64748b',
          textColor: '#1e293b',
          mainBkg: '#ffffff',
          nodeBorder: '#3b82f6',
          clusterBkg: '#f1f5f9',
          clusterBorder: '#cbd5e1',
          titleColor: '#0f172a',
          edgeLabelBackground: '#ffffff',
          actorBkg: '#ffffff',
          actorBorder: '#3b82f6',
          actorTextColor: '#0f172a',
          actorLineColor: '#94a3b8',
          signalColor: '#334155',
          signalTextColor: '#0f172a',
          labelBoxBkgColor: '#f8fafc',
          labelBoxBorderColor: '#cbd5e1',
          labelTextColor: '#1e293b',
          noteBkgColor: '#fefce8',
          noteBorderColor: '#d97706',
          noteTextColor: '#854d0e'
        }
      : {
          darkMode: true,
          background: '#0c0d11',
          fontFamily:
            "Inter, 'Segoe UI', system-ui, -apple-system, 'Microsoft YaHei', sans-serif",
          fontSize: '13px',
          primaryColor: '#1b2230',
          primaryTextColor: '#eef2f8',
          primaryBorderColor: '#4f8cff',
          secondaryColor: '#171d29',
          secondaryTextColor: '#dbe4f2',
          secondaryBorderColor: '#3b4a66',
          tertiaryColor: '#141923',
          tertiaryTextColor: '#cbd5e1',
          tertiaryBorderColor: '#334155',
          lineColor: '#7c93b8',
          textColor: '#e2e8f0',
          mainBkg: '#1b2230',
          nodeBorder: '#4f8cff',
          clusterBkg: '#121620',
          clusterBorder: '#334155',
          titleColor: '#f3f4f6',
          edgeLabelBackground: '#11151e',
          actorBkg: '#1b2230',
          actorBorder: '#4f8cff',
          actorTextColor: '#eef2f8',
          actorLineColor: '#64748b',
          signalColor: '#cbd5e1',
          signalTextColor: '#e2e8f0',
          labelBoxBkgColor: '#161b26',
          labelBoxBorderColor: '#3b4a66',
          labelTextColor: '#e2e8f0',
          noteBkgColor: '#242014',
          noteBorderColor: '#d97706',
          noteTextColor: '#fde68a'
        },
    flowchart: {
      htmlLabels: true,
      useMaxWidth: false,
      curve: 'basis',
      padding: 14,
      nodeSpacing: 36,
      rankSpacing: 44
    },
    sequence: {
      useMaxWidth: false
    },
    state: {
      useMaxWidth: false
    },
    class: {
      useMaxWidth: false
    },
    er: {
      useMaxWidth: false
    }
  }
}

export function formatMermaidErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '未知渲染错误'
  const compact = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' | ')
  if (!compact) return '语法解析失败'
  return compact.length > 220 ? `${compact.slice(0, 217)}...` : compact
}

export function rewriteMermaidSvgIds(svg: string, fromId: string, toId: string): string {
  if (!svg || !fromId || !toId || fromId === toId) return svg
  return svg.split(fromId).join(toId)
}

const LOCAL_FRAGMENT_REF_RE = /^#[A-Za-z0-9_-]+$/
const CSS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g
const DANGEROUS_CSS_DECL_RE = /(?:-moz-binding|behavior)\s*:[^;{}]+/gi
const POSITION_FIXED_OR_STICKY_RE = /position\s*:\s*(?:fixed|sticky)\b/gi
const FORBIDDEN_ROOT_SELECTOR_RE =
  /(?:^|[\s>+~,(])(?::root|:host(?:-context)?|::slotted|html|body)(?:$|[\s>+~.#[:)])/i
const DANGEROUS_ATTR_VALUE_SCHEME_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i

const DANGEROUS_CSS_FN_NAMES = new Set([
  'url',
  'src',
  'image-set',
  '-webkit-image-set',
  'image',
  'cross-fade',
  'element',
  'expression'
])

const FORBIDDEN_SVG_HTML_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'optgroup',
  'audio',
  'video',
  'source',
  'track',
  'animate',
  'animatetransform',
  'animatemotion',
  'set',
  'mpath',
  'handler',
  'listener',
  'template',
  'noscript',
  'frame',
  'frameset',
  'portal',
  'feimage'
])

const VOID_OR_SELF_CLOSING_FORBIDDEN_TAGS = new Set([
  'embed',
  'link',
  'meta',
  'base',
  'input',
  'source',
  'track',
  'frame'
])

const URL_ATTR_NAMES = new Set([
  'href',
  'xlink:href',
  'src',
  'srcset',
  'action',
  'formaction',
  'poster',
  'background',
  'ping',
  'data',
  'codebase',
  'cite',
  'longdesc',
  'usemap',
  'dynsrc',
  'lowsrc'
])

const PRESENTATION_URL_ATTR_NAMES = new Set([
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
  'shape-outside',
  'mask-image',
  'background-image',
  'list-style-image',
  'content'
])

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  colon: ':',
  semi: ';',
  lpar: '(',
  rpar: ')',
  lsqb: '[',
  rsqb: ']',
  lcub: '{',
  rcub: '}',
  sol: '/',
  bsol: '\\',
  num: '#',
  equals: '=',
  tab: '\t',
  newline: '\n',
  commat: '@',
  period: '.',
  comma: ',',
  excl: '!',
  quest: '?',
  plus: '+',
  minus: '-',
  lowbar: '_',
  ast: '*',
  percnt: '%',
  dollar: '$',
  hat: '^',
  tilde: '~',
  vert: '|',
  grave: '`'
}

function decodeNumericCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\uFFFD'
  }
  try {
    return String.fromCodePoint(cp)
  } catch {
    return '\uFFFD'
  }
}

function decodeHtmlEntities(raw: string): string {
  if (!raw || !raw.includes('&')) return raw
  return raw.replace(
    /&(?:#x([0-9a-fA-F]{1,7});?|#([0-9]{1,8});?|([a-zA-Z][a-zA-Z0-9]{1,15});)/g,
    (full, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        return decodeNumericCodePoint(Number.parseInt(hex, 16))
      }
      if (dec !== undefined) {
        return decodeNumericCodePoint(Number.parseInt(dec, 10))
      }
      if (named !== undefined) {
        const mapped = NAMED_HTML_ENTITIES[named.toLowerCase()]
        if (mapped !== undefined) return mapped
      }
      return full
    }
  )
}

function stripCssComments(css: string): string {
  if (!css) return ''
  return css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
}

function isCssNewline(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\f'
}

function decodeCssEscapes(css: string): string {
  if (!css) return ''
  if (!css.includes('\\')) {
    return css.replace(/\r\n?|\f/g, '\n').replace(CSS_CONTROL_CHAR_RE, '')
  }
  let out = ''
  let quote: '"' | "'" | null = null
  const len = css.length
  for (let i = 0; i < len; i++) {
    const ch = css[i]!
    if (ch === '\\') {
      if (i + 1 >= len) break
      const next = css[i + 1]!
      if (next === '\r') {
        if (quote) {
          i += css[i + 2] === '\n' ? 2 : 1
        } else {
          out += ' '
        }
        continue
      }
      if (next === '\n' || next === '\f') {
        if (quote) {
          i++
        } else {
          out += ' '
        }
        continue
      }
      if (/[0-9a-fA-F]/.test(next)) {
        let j = i + 1
        const maxEnd = Math.min(len, i + 7)
        while (j < maxEnd && /[0-9a-fA-F]/.test(css[j]!)) {
          j++
        }
        const hexStr = css.slice(i + 1, j)
        if (j < len) {
          if (css[j] === '\r' && css[j + 1] === '\n') j += 2
          else if (
            css[j] === ' ' ||
            css[j] === '\t' ||
            css[j] === '\n' ||
            css[j] === '\r' ||
            css[j] === '\f'
          ) {
            j++
          }
        }
        const decoded = decodeNumericCodePoint(Number.parseInt(hexStr, 16))
        if (quote) {
          if (decoded === quote) out += `\\${quote}`
          else if (decoded === '\\') out += '\\\\'
          else if (isCssNewline(decoded) || decoded === '<') out += ' '
          else out += decoded
        } else {
          if (decoded === '\\' || decoded === '"' || decoded === "'" || decoded === '<') out += ' '
          else out += decoded
        }
        i = j - 1
        continue
      }
      if (quote) {
        if (next === quote || next === '\\') out += `\\${next}`
        else if (next === '<') out += ' '
        else out += next
      } else {
        if (next === '\\' || next === '"' || next === "'" || next === '<') out += ' '
        else out += next
      }
      i++
      continue
    }

    if (quote) {
      if (ch === quote || isCssNewline(ch)) quote = null
      out += ch
    } else {
      if (ch === '"' || ch === "'") quote = ch
      out += ch
    }
  }
  return out.replace(/\r\n?|\f/g, '\n').replace(CSS_CONTROL_CHAR_RE, '')
}

function normalizeCssInput(css: string): string {
  const pass1 = stripCssComments(css)
  const pass2 = decodeCssEscapes(pass1)
  return stripCssComments(pass2).replace(/</g, ' ')
}

function isCssIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_-]/.test(ch)
}

function hasUnclosedCssQuote(input: string): boolean {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) {
        const next = input[++i]!
        if (next === '\r' && i + 1 < input.length && input[i + 1] === '\n') i++
      } else if (ch === quote) {
        quote = null
      } else if (isCssNewline(ch)) {
        return true
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    }
  }
  return quote !== null
}

function sanitizeCssUrlFunctions(rawCssText: string): string {
  const cssText = normalizeCssInput(rawCssText)
  if (!cssText) return ''
  let out = ''
  let i = 0
  const len = cssText.length
  let quote: '"' | "'" | null = null

  while (i < len) {
    const ch = cssText[i]!
    if (quote) {
      if (ch === '\\') {
        if (i + 1 < len) {
          out += ch
          const next = cssText[++i]!
          out += next
          if (next === '\r' && i + 1 < len && cssText[i + 1] === '\n') {
            out += cssText[++i]!
          }
        }
        i++
        continue
      }
      if (ch === quote) {
        out += ch
        quote = null
        i++
        continue
      }
      if (isCssNewline(ch)) {
        out += `${quote}${ch}`
        quote = null
        i++
        continue
      }
      out += ch
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i++
      continue
    }

    if (/[A-Za-z_-]/.test(ch) && (i === 0 || !isCssIdentChar(cssText[i - 1]!))) {
      let nameEnd = i + 1
      while (nameEnd < len && isCssIdentChar(cssText[nameEnd]!)) {
        nameEnd++
      }
      const fnName = cssText.slice(i, nameEnd).toLowerCase()
      let parenIdx = nameEnd
      while (parenIdx < len && /\s/.test(cssText[parenIdx]!)) {
        parenIdx++
      }
      if (parenIdx < len && cssText[parenIdx] === '(' && DANGEROUS_CSS_FN_NAMES.has(fnName)) {
        let scan = parenIdx + 1
        let depth = 1
        let innerQuote: '"' | "'" | null = null
        while (scan < len && depth > 0) {
          const c = cssText[scan]!
          if (innerQuote) {
            if (c === '\\' && scan + 1 < len) {
              scan += cssText[scan + 1] === '\r' && cssText[scan + 2] === '\n' ? 3 : 2
              continue
            }
            if (c === innerQuote || isCssNewline(c)) innerQuote = null
          } else if (c === '"' || c === "'") {
            innerQuote = c
          } else if (c === '(') {
            depth++
          } else if (c === ')') {
            depth--
          }
          scan++
        }
        const closed = depth === 0
        const argEnd = closed ? scan - 1 : scan
        const rawArg = cssText.slice(parenIdx + 1, argEnd).trim()

        if (fnName === 'url' && closed) {
          const unquoted =
            rawArg.length >= 2 &&
            ((rawArg.startsWith('"') && rawArg.endsWith('"')) ||
              (rawArg.startsWith("'") && rawArg.endsWith("'")))
              ? rawArg.slice(1, -1).trim()
              : rawArg
          if (!unquoted.includes('\\') && LOCAL_FRAGMENT_REF_RE.test(unquoted)) {
            out += `url(${unquoted})`
          } else {
            out += 'none'
          }
        } else {
          out += 'none'
        }
        i = scan
        continue
      }
    }

    out += ch
    i++
  }

  if (quote) {
    out += quote
  }

  return out
}

function sanitizeCssDeclarations(decls: string): string {
  return sanitizeCssUrlFunctions(decls)
    .replace(DANGEROUS_CSS_DECL_RE, '')
    .replace(POSITION_FIXED_OR_STICKY_RE, 'position: static')
    .replace(/</g, '')
    .trim()
}

function splitTopLevelSelectors(selectorList: string): string[] {
  const parts: string[] = []
  let current = ''
  let parenDepth = 0
  let bracketDepth = 0
  let quote: '"' | "'" | null = null
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i]!
    if (quote) {
      current += ch
      if (ch === '\\' && i + 1 < selectorList.length) {
        const next = selectorList[++i]!
        current += next
        if (next === '\r' && i + 1 < selectorList.length && selectorList[i + 1] === '\n') {
          current += selectorList[++i]!
        }
      } else if (ch === quote || isCssNewline(ch)) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(') parenDepth++
    else if (ch === ')' && parenDepth > 0) parenDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']' && bracketDepth > 0) bracketDepth--
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

function scopeSingleSelector(rawSelector: string, scopeId: string): string | null {
  const sel = rawSelector.trim()
  if (!sel || /[@{}<]/.test(sel) || hasUnclosedCssQuote(sel)) return null
  if (FORBIDDEN_ROOT_SELECTOR_RE.test(sel)) return null

  const idPrefix = `#${scopeId}`
  if (sel === idPrefix) return sel
  if (sel.startsWith(idPrefix)) {
    const nextChar = sel.charAt(idPrefix.length)
    // Exact ID prefix (not a longer ID like #patchbay-mermaid-10)
    if (!/[A-Za-z0-9_-]/.test(nextChar)) {
      const remainder = sel.slice(idPrefix.length)
      // Reject sibling escape attempts such as `#id ~ .host-btn` or `#id + div`
      const beforeFirstDescendant = remainder.split(/[\s>]/)[0] ?? ''
      const afterToken = remainder.slice(beforeFirstDescendant.length).trimStart()
      if (/^[+~]/.test(afterToken) || /^\s*[+~]/.test(remainder)) {
        return null
      }
      return sel
    }
  }
  return `${idPrefix} ${sel}`
}

function scopeCssBlock(css: string, scopeId: string): string {
  const out: string[] = []
  let i = 0
  const len = css.length

  while (i < len) {
    while (i < len && /[\s;]/.test(css[i]!)) i++
    if (i >= len) break

    // Read prelude up to `{` or `;` (handling quotes)
    const preludeStart = i
    let quote: '"' | "'" | null = null
    while (i < len) {
      const ch = css[i]!
      if (quote) {
        if (ch === '\\') {
          i++
          if (css[i] === '\r' && css[i + 1] === '\n') i++
        } else if (ch === quote || isCssNewline(ch)) {
          quote = null
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '{' || ch === ';') {
        break
      }
      i++
    }
    const prelude = css.slice(preludeStart, i).trim()
    if (i >= len || css[i] === ';') {
      // Statement at-rule such as @import / @charset / @namespace -> drop unconditionally
      i++
      continue
    }

    // Read balanced `{ ... }` block
    i++ // skip `{`
    const bodyStart = i
    let depth = 1
    quote = null
    while (i < len && depth > 0) {
      const ch = css[i]!
      if (quote) {
        if (ch === '\\') {
          i++
          if (css[i] === '\r' && css[i + 1] === '\n') i++
        } else if (ch === quote || isCssNewline(ch)) {
          quote = null
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '{') {
        depth++
      } else if (ch === '}') {
        depth--
      }
      i++
    }
    const bodyEnd = depth === 0 ? Math.max(bodyStart, i - 1) : i
    const body = css.slice(bodyStart, bodyEnd)

    if (!prelude) continue
    if (prelude.startsWith('@')) {
      const lower = prelude.toLowerCase()
      if (prelude.includes('<') || hasUnclosedCssQuote(prelude)) continue
      if (/^@(?:media|supports|container|layer)\b/.test(lower)) {
        const safePrelude = sanitizeCssUrlFunctions(prelude)
        const inner = scopeCssBlock(body, scopeId)
        if (inner && safePrelude) out.push(`${safePrelude}{${inner}}`)
      } else if (/^@(?:-webkit-)?keyframes\b/.test(lower)) {
        const safePrelude = sanitizeCssUrlFunctions(prelude)
        const sanitizedKeyframes = sanitizeCssDeclarations(body)
        if (sanitizedKeyframes && safePrelude) out.push(`${safePrelude}{${sanitizedKeyframes}}`)
      }
      // Drop @font-face, @import, @page, @property, etc.
      continue
    }

    const scopedSelectors = splitTopLevelSelectors(prelude)
      .map((s) => scopeSingleSelector(s, scopeId))
      .filter((s): s is string => Boolean(s))
    if (scopedSelectors.length === 0) continue

    const sanitizedBody = sanitizeCssDeclarations(body)
    if (!sanitizedBody) continue
    out.push(`${scopedSelectors.join(',')}{${sanitizedBody}}`)
  }

  return out.join('')
}

export function sanitizeMermaidCss(css: string, scopeId: string): string {
  if (!css) return ''
  const normalized = normalizeCssInput(css)
  const safeScopeId = scopeId.replace(/[^A-Za-z0-9_-]/g, '')
  if (!safeScopeId) return ''
  return scopeCssBlock(normalized, safeScopeId).replace(/</g, '')
}

function isSafeSvgAttributeUrl(attrName: string, rawUrl: string): boolean {
  const normalized = rawUrl.replace(/[\x00-\x20]+/g, '').trim()
  if (!normalized) return false
  if (LOCAL_FRAGMENT_REF_RE.test(normalized)) return true
  const lowerAttr = attrName.toLowerCase()
  // Never allow external network or non-fragment links on image/use/resource attributes
  if (
    lowerAttr === 'src' ||
    lowerAttr === 'poster' ||
    lowerAttr === 'background' ||
    lowerAttr === 'action' ||
    lowerAttr === 'formaction'
  ) {
    return false
  }
  // For href / xlink:href: allow only local fragments (e.g. #marker-id)
  return false
}

function escapeHtmlAttrValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function findClosingTagEnd(input: string, fromIndex: number, tagLower: string): number {
  const lower = input.toLowerCase()
  let searchFrom = fromIndex
  const needle = `</${tagLower}`
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom)
    if (idx === -1) return input.length
    const afterName = idx + needle.length
    const nextCh = lower[afterName]
    if (nextCh === undefined || nextCh === '>' || /\s/.test(nextCh) || nextCh === '/') {
      const gtIdx = input.indexOf('>', afterName)
      return gtIdx === -1 ? input.length : gtIdx + 1
    }
    searchFrom = afterName
  }
  return input.length
}

function findClosingTagStartAndEnd(
  input: string,
  fromIndex: number,
  tagLower: string
): { contentEnd: number; nextIndex: number } {
  const lower = input.toLowerCase()
  let searchFrom = fromIndex
  const needle = `</${tagLower}`
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom)
    if (idx === -1) return { contentEnd: input.length, nextIndex: input.length }
    const afterName = idx + needle.length
    const nextCh = lower[afterName]
    if (nextCh === undefined || nextCh === '>' || /\s/.test(nextCh) || nextCh === '/') {
      const gtIdx = input.indexOf('>', afterName)
      return {
        contentEnd: idx,
        nextIndex: gtIdx === -1 ? input.length : gtIdx + 1
      }
    }
    searchFrom = afterName
  }
  return { contentEnd: input.length, nextIndex: input.length }
}

function sanitizeMermaidSvgWithDomParser(svg: string, scopeId: string): string {
  const parser = new DOMParser()
  const doc = parser.parseFromString(svg, 'text/html')
  const root = doc.body
  if (!root) return ''

  if (typeof doc.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
    const comments: Node[] = []
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_COMMENT)
    let current = walker.nextNode()
    while (current) {
      comments.push(current)
      current = walker.nextNode()
    }
    for (const comment of comments) {
      comment.parentNode?.removeChild(comment)
    }
  }

  const elements = Array.from(root.querySelectorAll('*'))
  for (const el of elements) {
    if (typeof root.contains === 'function' && !root.contains(el)) continue
    const tagLower = (el.localName || el.tagName || '').toLowerCase()
    if (FORBIDDEN_SVG_HTML_TAGS.has(tagLower)) {
      el.remove()
      continue
    }

    if (tagLower === 'style') {
      for (const attr of Array.from(el.attributes)) {
        if (attr.namespaceURI && typeof el.removeAttributeNS === 'function') {
          el.removeAttributeNS(attr.namespaceURI, attr.localName)
        } else {
          el.removeAttribute(attr.name)
        }
      }
      const rawCss = decodeHtmlEntities(el.textContent ?? '')
      const scoped = sanitizeMermaidCss(rawCss, scopeId)
      if (!scoped) {
        el.remove()
      } else {
        el.textContent = scoped
      }
      continue
    }

    for (const attr of Array.from(el.attributes)) {
      const attrName = attr.name
      const attrLower = attrName.toLowerCase()
      const rawVal = attr.value
      const removeAttr = (): void => {
        if (attr.namespaceURI && typeof el.removeAttributeNS === 'function') {
          el.removeAttributeNS(attr.namespaceURI, attr.localName)
        } else {
          el.removeAttribute(attrName)
        }
      }

      if (/^on[a-z0-9_-]*$/i.test(attrLower)) {
        removeAttr()
        continue
      }

      if (attrLower === 'style') {
        const cleaned = sanitizeCssDeclarations(rawVal)
        if (cleaned) {
          el.setAttribute('style', cleaned)
        } else {
          removeAttr()
        }
        continue
      }

      if (URL_ATTR_NAMES.has(attrLower)) {
        if (isSafeSvgAttributeUrl(attrLower, rawVal)) {
          const trimmed = rawVal.trim()
          if (trimmed !== rawVal) {
            if (attr.namespaceURI && typeof el.setAttributeNS === 'function') {
              el.setAttributeNS(attr.namespaceURI, attrName, trimmed)
            } else {
              el.setAttribute(attrName, trimmed)
            }
          }
        } else {
          removeAttr()
        }
        continue
      }

      if (PRESENTATION_URL_ATTR_NAMES.has(attrLower)) {
        const cleaned = sanitizeCssUrlFunctions(rawVal)
        if (cleaned !== rawVal) {
          el.setAttribute(attrName, cleaned)
        }
        continue
      }

      const compactVal = rawVal.replace(/[\u0000-\u0020]+/g, '')
      if (DANGEROUS_ATTR_VALUE_SCHEME_RE.test(compactVal)) {
        removeAttr()
      }
    }
  }

  return root.innerHTML
}

function sanitizeMermaidSvgFallbackPass(svg: string, scopeId: string): string {
  let out = ''
  let i = 0
  const len = svg.length

  while (i < len) {
    const lt = svg.indexOf('<', i)
    if (lt === -1) {
      out += svg.slice(i)
      break
    }
    if (lt > i) {
      out += svg.slice(i, lt)
    }

    if (svg.startsWith('<!--', lt)) {
      const closeComment = svg.indexOf('-->', lt + 4)
      i = closeComment === -1 ? len : closeComment + 3
      continue
    }

    const afterLt = svg[lt + 1]
    if (afterLt === '!' || afterLt === '?') {
      if (svg.startsWith('<![CDATA[', lt)) {
        const closeCdata = svg.indexOf(']]>', lt + 9)
        i = closeCdata === -1 ? len : closeCdata + 3
      } else {
        const gt = svg.indexOf('>', lt + 2)
        i = gt === -1 ? len : gt + 1
      }
      continue
    }

    if (afterLt === '/') {
      let nameStart = lt + 2
      while (nameStart < len && /\s/.test(svg[nameStart]!)) nameStart++
      let nameEnd = nameStart
      while (nameEnd < len && /[A-Za-z0-9:_-]/.test(svg[nameEnd]!)) nameEnd++
      const closeTagName = svg.slice(nameStart, nameEnd)
      const gt = svg.indexOf('>', nameEnd)
      i = gt === -1 ? len : gt + 1
      if (closeTagName && !FORBIDDEN_SVG_HTML_TAGS.has(closeTagName.toLowerCase())) {
        out += `</${closeTagName}>`
      }
      continue
    }

    if (!afterLt || !/[A-Za-z]/.test(afterLt)) {
      out += '&lt;'
      i = lt + 1
      continue
    }

    let nameEnd = lt + 1
    while (nameEnd < len && /[A-Za-z0-9:_-]/.test(svg[nameEnd]!)) {
      nameEnd++
    }
    const tagName = svg.slice(lt + 1, nameEnd)
    const tagLower = tagName.toLowerCase()

    let scan = nameEnd
    let abortedByNestedLt = false
    let selfClosing = false
    const attrs: Array<{ name: string; rawValue: string; hasValue: boolean }> = []

    while (scan < len) {
      let sawSlash = false
      while (scan < len && (/\s/.test(svg[scan]!) || svg[scan] === '/')) {
        if (svg[scan] === '/') sawSlash = true
        scan++
      }
      if (scan >= len) break
      if (svg[scan] === '>') {
        if (sawSlash) selfClosing = true
        scan++
        break
      }
      if (svg[scan] === '<') {
        abortedByNestedLt = true
        break
      }

      const attrNameStart = scan
      while (scan < len && !/[\s=/>"'<]/.test(svg[scan]!)) {
        scan++
      }
      const attrName = svg.slice(attrNameStart, scan)
      if (!attrName) {
        scan++
        continue
      }

      let wsAfterName = scan
      while (wsAfterName < len && /\s/.test(svg[wsAfterName]!)) wsAfterName++

      if (wsAfterName < len && svg[wsAfterName] === '=') {
        scan = wsAfterName + 1
        while (scan < len && /\s/.test(svg[scan]!)) scan++
        if (scan < len && (svg[scan] === '"' || svg[scan] === "'")) {
          const q = svg[scan]!
          const valStart = ++scan
          while (scan < len && svg[scan] !== q) scan++
          const rawValue = svg.slice(valStart, scan)
          if (scan < len && svg[scan] === q) scan++
          attrs.push({ name: attrName, rawValue, hasValue: true })
        } else {
          const valStart = scan
          while (scan < len && !/[\s>]/.test(svg[scan]!)) {
            scan++
          }
          let valEnd = scan
          if (valEnd > valStart && svg[valEnd - 1] === '/' && svg[valEnd] === '>') {
            valEnd--
            selfClosing = true
          }
          const rawValue = svg.slice(valStart, valEnd)
          attrs.push({ name: attrName, rawValue, hasValue: true })
        }
      } else {
        attrs.push({ name: attrName, rawValue: '', hasValue: false })
        scan = wsAfterName
      }
    }

    if (abortedByNestedLt) {
      out += '&lt;'
      i = lt + 1
      continue
    }

    i = scan

    if (tagLower === 'style') {
      if (selfClosing) continue
      const { contentEnd, nextIndex } = findClosingTagStartAndEnd(svg, i, 'style')
      const rawCss = decodeHtmlEntities(svg.slice(i, contentEnd))
      const scoped = sanitizeMermaidCss(rawCss, scopeId)
      if (scoped) {
        out += `<style>${scoped}</style>`
      }
      i = nextIndex
      continue
    }

    if (FORBIDDEN_SVG_HTML_TAGS.has(tagLower)) {
      if (!selfClosing && !VOID_OR_SELF_CLOSING_FORBIDDEN_TAGS.has(tagLower)) {
        i = findClosingTagEnd(svg, i, tagLower)
      }
      continue
    }

    let attrOut = ''
    for (const attr of attrs) {
      const attrLower = attr.name.toLowerCase()
      if (/^on[a-z0-9_-]*$/i.test(attrLower)) continue
      const decodedVal = decodeHtmlEntities(attr.rawValue)

      if (attrLower === 'style') {
        const cleaned = sanitizeCssDeclarations(decodedVal)
        if (cleaned) {
          attrOut += ` style="${escapeHtmlAttrValue(cleaned)}"`
        }
        continue
      }

      if (URL_ATTR_NAMES.has(attrLower)) {
        if (isSafeSvgAttributeUrl(attrLower, decodedVal)) {
          attrOut += ` ${attr.name}="${escapeHtmlAttrValue(decodedVal.trim())}"`
        }
        continue
      }

      if (PRESENTATION_URL_ATTR_NAMES.has(attrLower)) {
        const cleaned = sanitizeCssUrlFunctions(decodedVal)
        attrOut += ` ${attr.name}="${escapeHtmlAttrValue(cleaned)}"`
        continue
      }

      const compactVal = decodedVal.replace(/[\u0000-\u0020]+/g, '')
      if (DANGEROUS_ATTR_VALUE_SCHEME_RE.test(compactVal)) continue

      if (attr.hasValue) {
        attrOut += ` ${attr.name}="${escapeHtmlAttrValue(decodedVal)}"`
      } else {
        attrOut += ` ${attr.name}`
      }
    }

    out += `<${tagName}${attrOut}${selfClosing ? ' />' : '>'}`
  }

  return out
}

function sanitizeMermaidSvgFallback(svg: string, scopeId: string): string {
  let current = svg
  for (let pass = 0; pass < 4; pass++) {
    const next = sanitizeMermaidSvgFallbackPass(current, scopeId)
    if (next === current) return next
    current = next
  }
  return current
}

export function sanitizeMermaidSvg(svg: string, scopeId: string): string {
  if (!svg) return ''
  if (typeof DOMParser === 'function') {
    return sanitizeMermaidSvgWithDomParser(svg, scopeId)
  }
  return sanitizeMermaidSvgFallback(svg, scopeId)
}

function mountMermaidSvgIntoStage(
  stage: HTMLElement,
  sanitizedSvg: string
): ParentNode {
  if (typeof stage.attachShadow === 'function') {
    let shadow = stageShadowRoots.get(stage)
    if (!shadow) {
      stage.textContent = ''
      shadow = stage.attachShadow({ mode: 'closed' })
      stageShadowRoots.set(stage, shadow)
    }
    shadow.innerHTML = `${MERMAID_SHADOW_BASE_STYLE}${sanitizedSvg}`
    return shadow
  }
  stage.innerHTML = sanitizedSvg
  return stage
}

function hashSourceKey(source: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${source.length}`
}

function makeCacheKey(theme: MermaidThemeMode, source: string): string {
  return `${theme}\0${source}`
}

function getCachedSvg(theme: MermaidThemeMode, source: string): CachedMermaidEntry | null {
  const key = makeCacheKey(theme, source)
  const hit = svgCache.get(key)
  if (!hit) return null
  svgCache.delete(key)
  svgCache.set(key, hit)
  return hit
}

function setCachedSvg(theme: MermaidThemeMode, source: string, entry: CachedMermaidEntry): void {
  const key = makeCacheKey(theme, source)
  if (svgCache.has(key)) {
    svgCache.delete(key)
  } else if (svgCache.size >= MAX_SVG_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value
    if (oldest !== undefined) svgCache.delete(oldest)
  }
  svgCache.set(key, entry)
}

function getBlockPrefKey(block: HTMLElement, source: string): string {
  const scopeEl = block.closest<HTMLElement>('[data-code-scope-id]')
  const scopeId = scopeEl?.dataset.codeScopeId ?? ''
  const codeIndex = block.dataset.codeIndex ?? ''
  return `${scopeId}|${codeIndex}|${hashSourceKey(source)}`
}

function saveBlockUiPref(prefKey: string, patch: StoredBlockUiPrefs): void {
  const prev = blockUiPrefs.get(prefKey) ?? {}
  if (blockUiPrefs.has(prefKey)) {
    blockUiPrefs.delete(prefKey)
  } else if (blockUiPrefs.size >= MAX_UI_PREF_ENTRIES) {
    const oldest = blockUiPrefs.keys().next().value
    if (oldest !== undefined) blockUiPrefs.delete(oldest)
  }
  blockUiPrefs.set(prefKey, { ...prev, ...patch })
}

async function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidLoaderPromise) {
    const loader = mermaidLoaderOverrideForTests ?? (() => import('mermaid').then((mod) => mod.default))
    mermaidLoaderPromise = loader().catch((err) => {
      mermaidLoaderPromise = null
      throw err
    })
  }
  return mermaidLoaderPromise
}

function cleanupMermaidTempNodes(renderId: string): void {
  if (typeof document === 'undefined') return
  const tempIds = [`d${renderId}`, renderId]
  for (const id of tempIds) {
    const el = document.getElementById(id)
    if (el && !el.closest('[data-mermaid-block="1"]')) {
      el.remove()
    }
  }
}

function extractSvgIntrinsicWidth(svgEl: SVGElement): number {
  const viewBox = svgEl.getAttribute('viewBox')
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part))
    if (parts.length === 4 && Number.isFinite(parts[2]) && parts[2]! > 0) {
      return parts[2]!
    }
  }
  const rawWidth = svgEl.getAttribute('width')
  if (rawWidth && !rawWidth.endsWith('%')) {
    const parsed = Number.parseFloat(rawWidth)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return 0
}

function applyZoomToBlock(block: HTMLElement, rawZoom: number): void {
  const zoom = clampMermaidZoom(rawZoom)
  block.dataset.mermaidZoom = String(zoom)
  const resetBtn = block.querySelector<HTMLButtonElement>('button[data-mermaid-zoom="reset"]')
  if (resetBtn) {
    resetBtn.textContent = `${Math.round(zoom * 100)}%`
  }
  const stage = block.querySelector<HTMLElement>('.md-mermaid-stage')
  const svgRoot = stage ? (stageShadowRoots.get(stage) ?? stage) : null
  const svgEl = svgRoot?.querySelector<SVGElement>('svg')
  if (!stage || !svgEl) return
  const baseWidth = Number.parseFloat(stage.dataset.mermaidBaseWidth ?? '')
  if (Number.isFinite(baseWidth) && baseWidth > 0) {
    svgEl.style.width = `${Math.round(baseWidth * zoom)}px`
    svgEl.style.maxWidth = 'none'
    svgEl.style.height = 'auto'
    svgEl.style.transform = ''
    svgEl.style.transformOrigin = ''
  } else if (zoom !== 1) {
    svgEl.style.transform = `scale(${zoom})`
    svgEl.style.transformOrigin = 'top left'
  } else {
    svgEl.style.transform = ''
    svgEl.style.transformOrigin = ''
  }
}

function syncToggleButton(block: HTMLElement): void {
  const toggleBtn = block.querySelector<HTMLButtonElement>('button[data-mermaid-toggle="1"]')
  if (!toggleBtn) return
  const state = block.dataset.mermaidState
  const view = block.dataset.mermaidView === 'source' ? 'source' : 'diagram'
  const disabled = state === 'streaming' || state === 'empty' || state === 'error'
  toggleBtn.disabled = disabled
  toggleBtn.textContent = view === 'diagram' ? '源码' : '图表'
  toggleBtn.setAttribute('aria-pressed', String(view === 'source'))
}

function applyRenderedSvgToBlock(
  block: HTMLElement,
  entry: CachedMermaidEntry,
  theme: MermaidThemeMode,
  source: string
): void {
  const stage = block.querySelector<HTMLElement>('.md-mermaid-stage')
  const errorEl = block.querySelector<HTMLElement>('.md-mermaid-error')
  if (!stage) return

  // Bump per-block render token so any older in-flight async render for this block becomes stale
  blockRenderTokens.set(block, ++renderTokenSeq)

  const freshId = `patchbay-mermaid-${++renderSequence}`
  const isolatedSvg = sanitizeMermaidSvg(
    rewriteMermaidSvgIds(entry.svg, entry.renderId, freshId),
    freshId
  )

  const mountRoot = mountMermaidSvgIntoStage(stage, isolatedSvg)
  const svgEl = mountRoot.querySelector<SVGElement>('svg')
  if (svgEl) {
    const baseWidth = extractSvgIntrinsicWidth(svgEl)
    if (baseWidth > 0) {
      stage.dataset.mermaidBaseWidth = String(baseWidth)
    } else {
      delete stage.dataset.mermaidBaseWidth
    }
  }

  if (errorEl) {
    errorEl.textContent = ''
    errorEl.hidden = true
  }

  const prefKey = getBlockPrefKey(block, source)
  const savedPref = blockUiPrefs.get(prefKey)
  const targetView = savedPref?.view ?? 'diagram'
  const targetZoom = savedPref?.zoom ?? 1

  block.dataset.mermaidState = 'rendered'
  block.dataset.mermaidTheme = theme
  block.dataset.mermaidSourceHash = hashSourceKey(source)
  block.dataset.mermaidView = targetView
  block.classList.remove('is-mermaid-loading', 'is-mermaid-error')
  syncToggleButton(block)
  applyZoomToBlock(block, targetZoom)
}

function applyErrorToBlock(
  block: HTMLElement,
  error: unknown,
  theme: MermaidThemeMode,
  source: string
): void {
  const stage = block.querySelector<HTMLElement>('.md-mermaid-stage')
  const errorEl = block.querySelector<HTMLElement>('.md-mermaid-error')
  if (stage) {
    const shadow = stageShadowRoots.get(stage)
    if (shadow) {
      shadow.innerHTML = ''
    } else {
      stage.innerHTML = ''
    }
    delete stage.dataset.mermaidBaseWidth
  }
  if (errorEl) {
    errorEl.textContent = `Mermaid 渲染失败，已回退至源码：${formatMermaidErrorMessage(error)}`
    errorEl.hidden = false
  }
  block.dataset.mermaidState = 'error'
  block.dataset.mermaidTheme = theme
  block.dataset.mermaidSourceHash = hashSourceKey(source)
  block.dataset.mermaidView = 'source'
  block.classList.remove('is-mermaid-loading')
  block.classList.add('is-mermaid-error')
  syncToggleButton(block)
}

function backfillDisconnectedStreamingMatches(
  entry: CachedMermaidEntry,
  theme: MermaidThemeMode,
  source: string,
  sourceHash: string
): void {
  if (typeof document === 'undefined' || resolveMermaidTheme() !== theme) return
  const liveBlocks = document.querySelectorAll<HTMLElement>(
    '[data-mermaid-block="1"][data-mermaid-state="pending"], [data-mermaid-block="1"][data-mermaid-state="rendering"]'
  )
  for (let i = 0; i < liveBlocks.length; i++) {
    const candidate = liveBlocks[i]!
    if (candidate.dataset.mermaidStreaming === '1') continue
    const candidateSource = candidate.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
    if (candidateSource === source && hashSourceKey(candidateSource) === sourceHash) {
      applyRenderedSvgToBlock(candidate, entry, theme, source)
    }
  }
}

function enqueueMermaidRender(
  block: HTMLElement,
  source: string,
  sourceHash: string,
  theme: MermaidThemeMode
): void {
  const token = ++renderTokenSeq
  blockRenderTokens.set(block, token)
  block.dataset.mermaidState = 'rendering'
  block.dataset.mermaidTheme = theme
  block.dataset.mermaidSourceHash = sourceHash
  block.classList.add('is-mermaid-loading')

  renderQueue = renderQueue
    .catch(() => undefined)
    .then(async () => {
      if (!block.isConnected) return
      if (block.dataset.mermaidStreaming === '1') return
      if (blockRenderTokens.get(block) !== token) return
      const currentTheme = resolveMermaidTheme()
      const currentSource = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
      if (currentTheme !== theme || hashSourceKey(currentSource) !== sourceHash) {
        hydrateMermaidBlock(block, currentTheme, true)
        return
      }

      const cachedAfterWait = getCachedSvg(theme, source)
      if (cachedAfterWait) {
        applyRenderedSvgToBlock(block, cachedAfterWait, theme, source)
        return
      }

      const renderId = `patchbay-mermaid-${++renderSequence}`
      try {
        const mermaid = await loadMermaid()
        if (initializedTheme !== theme) {
          mermaid.initialize(buildMermaidConfig(theme))
          initializedTheme = theme
        }
        const rendered = await mermaid.render(renderId, source)
        const svg = rendered?.svg ?? ''
        if (!svg || !svg.includes('<svg')) {
          throw new Error('Mermaid 未返回有效 SVG 输出')
        }
        const entry: CachedMermaidEntry = { renderId, svg }
        setCachedSvg(theme, source, entry)

        const postTheme = resolveMermaidTheme()
        const postSource = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
        const stillCurrent =
          block.isConnected &&
          block.dataset.mermaidStreaming !== '1' &&
          blockRenderTokens.get(block) === token &&
          postTheme === theme &&
          block.dataset.mermaidTheme === theme &&
          hashSourceKey(postSource) === sourceHash

        if (stillCurrent) {
          applyRenderedSvgToBlock(block, entry, theme, source)
        } else if (!block.isConnected) {
          backfillDisconnectedStreamingMatches(entry, theme, source, sourceHash)
        } else if (
          block.dataset.mermaidStreaming !== '1' &&
          blockRenderTokens.get(block) === token &&
          (postTheme !== theme || hashSourceKey(postSource) !== sourceHash)
        ) {
          hydrateMermaidBlock(block, postTheme, true)
        }
      } catch (err) {
        const postTheme = resolveMermaidTheme()
        const postSource = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
        const stillCurrent =
          block.isConnected &&
          block.dataset.mermaidStreaming !== '1' &&
          blockRenderTokens.get(block) === token &&
          postTheme === theme &&
          block.dataset.mermaidTheme === theme &&
          hashSourceKey(postSource) === sourceHash
        if (!stillCurrent) return
        applyErrorToBlock(block, err, theme, source)
      } finally {
        cleanupMermaidTempNodes(renderId)
      }
    })
}

function hydrateMermaidBlock(
  block: HTMLElement,
  theme: MermaidThemeMode,
  force = false
): void {
  if (block.dataset.mermaidStreaming === '1') {
    syncToggleButton(block)
    return
  }
  const source = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
  if (!source.trim()) {
    block.dataset.mermaidState = 'empty'
    block.dataset.mermaidView = 'source'
    syncToggleButton(block)
    return
  }

  const sourceHash = hashSourceKey(source)
  const state = block.dataset.mermaidState
  if (
    !force &&
    block.dataset.mermaidTheme === theme &&
    block.dataset.mermaidSourceHash === sourceHash &&
    (state === 'rendered' || state === 'rendering' || state === 'error')
  ) {
    return
  }

  const cached = getCachedSvg(theme, source)
  if (cached) {
    applyRenderedSvgToBlock(block, cached, theme, source)
    return
  }

  enqueueMermaidRender(block, source, sourceHash, theme)
}

export function renderMermaidBlocksInContainer(
  root: ParentNode,
  opts?: { force?: boolean; theme?: MermaidThemeMode }
): void {
  const theme = opts?.theme ?? resolveMermaidTheme()
  const force = Boolean(opts?.force)
  if (
    typeof HTMLElement !== 'undefined' &&
    root instanceof HTMLElement &&
    root.matches('[data-mermaid-block="1"]')
  ) {
    hydrateMermaidBlock(root, theme, force)
    return
  }
  const blocks = root.querySelectorAll<HTMLElement>('[data-mermaid-block="1"]')
  for (let i = 0; i < blocks.length; i++) {
    hydrateMermaidBlock(blocks[i]!, theme, force)
  }
}

function handleMermaidDelegatedClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return

  const toggleBtn = target.closest<HTMLButtonElement>('button[data-mermaid-toggle="1"]')
  if (toggleBtn) {
    if (toggleBtn.disabled) return
    event.preventDefault()
    event.stopPropagation()
    const block = toggleBtn.closest<HTMLElement>('[data-mermaid-block="1"]')
    if (!block) return
    const nextView = block.dataset.mermaidView === 'source' ? 'diagram' : 'source'
    block.dataset.mermaidView = nextView
    syncToggleButton(block)
    const source = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
    if (source) {
      saveBlockUiPref(getBlockPrefKey(block, source), { view: nextView })
    }
    if (nextView === 'diagram' && block.dataset.mermaidState !== 'rendered') {
      hydrateMermaidBlock(block, resolveMermaidTheme(), true)
    }
    return
  }

  const zoomBtn = target.closest<HTMLButtonElement>('button[data-mermaid-zoom]')
  if (zoomBtn) {
    event.preventDefault()
    event.stopPropagation()
    const block = zoomBtn.closest<HTMLElement>('[data-mermaid-block="1"]')
    if (!block || block.dataset.mermaidState !== 'rendered') return
    const action = zoomBtn.dataset.mermaidZoom
    const currentZoom = Number.parseFloat(block.dataset.mermaidZoom ?? '1') || 1
    const nextZoom =
      action === 'in'
        ? clampMermaidZoom(currentZoom + MERMAID_ZOOM_STEP)
        : action === 'out'
          ? clampMermaidZoom(currentZoom - MERMAID_ZOOM_STEP)
          : 1
    applyZoomToBlock(block, nextZoom)
    const source = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
    if (source) {
      saveBlockUiPref(getBlockPrefKey(block, source), { zoom: nextZoom })
    }
  }
}

export function installMermaidDomRuntime(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => undefined
  }
  if (activeRuntimeCleanup) {
    return activeRuntimeCleanup
  }

  const scanRoot = document.body ?? document.documentElement
  renderMermaidBlocksInContainer(scanRoot)

  const domObserver = new MutationObserver((mutations) => {
    const theme = resolveMermaidTheme()
    const discovered = new Set<HTMLElement>()
    for (const mutation of mutations) {
      if (mutation.type !== 'childList' || mutation.addedNodes.length === 0) continue
      const targetEl = mutation.target instanceof Element ? mutation.target : null
      if (targetEl?.closest('.md-mermaid-stage, .xterm, .cm-editor')) continue
      for (let i = 0; i < mutation.addedNodes.length; i++) {
        const node = mutation.addedNodes[i]
        if (!(node instanceof HTMLElement)) continue
        if (node.matches('[data-mermaid-block="1"]')) {
          discovered.add(node)
          continue
        }
        if (node.querySelector('[data-mermaid-block="1"]')) {
          const nested = node.querySelectorAll<HTMLElement>('[data-mermaid-block="1"]')
          for (let j = 0; j < nested.length; j++) {
            discovered.add(nested[j]!)
          }
        }
      }
    }
    for (const block of discovered) {
      hydrateMermaidBlock(block, theme)
    }
  })

  domObserver.observe(scanRoot, { childList: true, subtree: true })

  let lastObservedTheme = resolveMermaidTheme()
  const themeObserver = new MutationObserver(() => {
    const nextTheme = resolveMermaidTheme()
    if (nextTheme === lastObservedTheme) return
    lastObservedTheme = nextTheme
    renderMermaidBlocksInContainer(scanRoot, { force: true, theme: nextTheme })
  })
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme']
  })

  document.addEventListener('click', handleMermaidDelegatedClick, true)

  const cleanup = () => {
    domObserver.disconnect()
    themeObserver.disconnect()
    document.removeEventListener('click', handleMermaidDelegatedClick, true)
    if (activeRuntimeCleanup === cleanup) {
      activeRuntimeCleanup = null
    }
  }
  activeRuntimeCleanup = cleanup
  return cleanup
}

export function setMermaidLoaderForTests(loader: (() => Promise<MermaidApi>) | null): void {
  mermaidLoaderOverrideForTests = loader
  mermaidLoaderPromise = null
}

export function resetMermaidRuntimeForTests(): void {
  activeRuntimeCleanup?.()
  svgCache.clear()
  blockUiPrefs.clear()
  initializedTheme = null
  mermaidLoaderPromise = null
  mermaidLoaderOverrideForTests = null
  renderSequence = 0
  renderTokenSeq = 0
  renderQueue = Promise.resolve()
}
