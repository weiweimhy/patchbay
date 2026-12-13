import { Marked, Renderer, type Token, type Tokens } from 'marked'
import { classifyMarkdownHref } from './markdownLinkHelpers'
import { tokenizePromptText } from './promptTokenHighlight'

export const CODE_BLOCK_COLLAPSE_LINES = 24

export type GfmAlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'

export type MarkdownFileLinkKind =
  | 'react'
  | 'react-test'
  | 'ts'
  | 'ts-test'
  | 'js'
  | 'js-test'
  | 'style'
  | 'json'
  | 'markdown'
  | 'markup'
  | 'python'
  | 'shell'
  | 'config'
  | 'data'
  | 'image'
  | 'file'

export interface MarkdownFileLinkMeta {
  kind: MarkdownFileLinkKind
  iconHtml: string
}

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
  /**
   * When true (used for user prompt bubbles), renders `/skill`, `/command`, `$skill`,
   * `@file`, and `@folder/` tokens as Antigravity-style inline pill badges.
   */
  highlightPromptTokens?: boolean
  /**
   * When true (used for user prompt bubbles), neutralizes CommonMark Setext heading
   * underlines (`-----` / `=====` directly beneath a paragraph) so user-pasted template
   * dividers never turn entire paragraphs into oversized bold headings.
   */
  disableSetextHeadings?: boolean
}

type RawInlineHtmlTag = 'code' | 'kbd'

interface MarkdownRenderContext {
  codeIndex: number
  unclosedCodeIndex: number | null
  expandedCodeBlocks?: ReadonlyMap<number, boolean> | Readonly<Record<number, boolean>>
  inLinkDepth: number
  highlightPromptTokens: boolean
  inRawHtmlTag: RawInlineHtmlTag | null
}

let activeRenderContext: MarkdownRenderContext | null = null

const MAX_RENDER_CACHE_ENTRIES = 64
const MAX_STREAM_PREFIX_CACHE_ENTRIES = 12
const renderResultCache = new Map<string, string>()

interface StreamPrefixCacheEntry {
  normalizedPrefix: string
  prefixHtml: string
  prefixCodeCount: number
  highlightPromptTokens: boolean
}

const streamPrefixCache: StreamPrefixCacheEntry[] = []
const MARKDOWN_REF_DEF_RE = /^ {0,3}\[[^\]]+\]:/m
const STREAM_TAIL_CONTINUATION_RE = /^(?: {0,3}(?:[-*+]|\d+[.)]|>|={2,}|-{2,})|[ \t]{2,})/
const CACHEABLE_PREFIX_END_TYPES = new Set(['code', 'heading', 'hr', 'table', 'blockquote', 'paragraph'])

function serializeExpandedCodeBlocks(
  prefs: ReadonlyMap<number, boolean> | Readonly<Record<number, boolean>> | undefined
): string {
  if (!prefs) return ''
  if (prefs instanceof Map) {
    if (prefs.size === 0) return ''
    return [...prefs.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, val]) => `${idx}:${val ? 1 : 0}`)
      .join(',')
  }
  const entries = Object.entries(prefs as Readonly<Record<number, boolean>>)
  if (entries.length === 0) return ''
  return entries
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([idx, val]) => `${idx}:${val ? 1 : 0}`)
    .join(',')
}

function setRenderResultCache(key: string, html: string): void {
  if (renderResultCache.has(key)) {
    renderResultCache.delete(key)
  } else if (renderResultCache.size >= MAX_RENDER_CACHE_ENTRIES) {
    const oldest = renderResultCache.keys().next().value
    if (oldest !== undefined) renderResultCache.delete(oldest)
  }
  renderResultCache.set(key, html)
}

function upsertStreamPrefixCache(entry: StreamPrefixCacheEntry): void {
  const existingIdx = streamPrefixCache.findIndex(
    (item) =>
      item.highlightPromptTokens === entry.highlightPromptTokens &&
      entry.normalizedPrefix.startsWith(item.normalizedPrefix)
  )
  if (existingIdx >= 0) {
    streamPrefixCache.splice(existingIdx, 1)
  } else if (streamPrefixCache.length >= MAX_STREAM_PREFIX_CACHE_ENTRIES) {
    streamPrefixCache.shift()
  }
  streamPrefixCache.push(entry)
}

function findStreamPrefixHit(
  normalizedMd: string,
  highlightPromptTokens: boolean
): StreamPrefixCacheEntry | null {
  for (let i = streamPrefixCache.length - 1; i >= 0; i--) {
    const entry = streamPrefixCache[i]!
    if (entry.highlightPromptTokens !== highlightPromptTokens) continue
    if (!normalizedMd.startsWith(entry.normalizedPrefix)) continue
    const tail = normalizedMd.slice(entry.normalizedPrefix.length)
    if (!tail || STREAM_TAIL_CONTINUATION_RE.test(tail)) continue
    // Promote LRU entry
    streamPrefixCache.splice(i, 1)
    streamPrefixCache.push(entry)
    return entry
  }
  return null
}

function findSafePrefixTokenCutoff(tokens: readonly Token[]): number {
  let lastNonSpaceIdx = -1
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (tokens[i]!.type !== 'space') {
      lastNonSpaceIdx = i
      break
    }
  }
  if (lastNonSpaceIdx <= 0) return 0
  // Keep the trailing non-space block uncached so incremental edits/lists/setext underlines stay exact.
  for (let i = lastNonSpaceIdx - 1; i >= 0; i--) {
    const tok = tokens[i]!
    if (tok.type === 'space') continue
    if (tok.type === 'list') return 0
    if (
      CACHEABLE_PREFIX_END_TYPES.has(tok.type) &&
      i + 1 < tokens.length &&
      (/(?:\r?\n){2}$/.test(tok.raw) || tokens[i + 1]!.type === 'space')
    ) {
      let endIdx = i + 1
      while (endIdx < lastNonSpaceIdx && tokens[endIdx]!.type === 'space') {
        endIdx++
      }
      const nextTok = tokens[endIdx]
      if (nextTok && !STREAM_TAIL_CONTINUATION_RE.test(nextTok.raw) && endIdx <= lastNonSpaceIdx) {
        return endIdx
      }
    }
    return 0
  }
  return 0
}

function withTokenLinks(
  tokens: Token[],
  links: Record<string, { href: string | null; title?: string | null }>
): Token[] {
  return Object.assign(tokens, { links })
}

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

const SETEXT_UNDERLINE_RE = /^( {0,3}(?:>[ \t]?)*)( {0,3})(=+|-+)[ \t]*$/

/**
 * Prevents CommonMark Setext heading underlines (`---`, `-----`, `===`, etc.) placed
 * directly beneath a paragraph from turning the entire preceding paragraph into an
 * `<h1>` / `<h2>` heading inside user prompt bubbles.
 *
 * - For 3+ dashes (`---` / `-----`), inserts a blank separator line before the rule so
 *   the preceding paragraph preserves normal weight and `<br>` breaks while rendering
 *   a clean `<hr>` divider.
 * - For `=` underlines or 1–2 dashes (`-`, `--`), escapes the leading marker so it
 *   renders faithfully as plain text.
 * - Fenced code blocks (` ``` ` / ` ~~~ `) are never modified.
 */
export function neutralizeSetextHeadings(md: string): string {
  if (!md || (!md.includes('-') && !md.includes('='))) return md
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

  let changed = false
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (i > 0 && !inFence[i] && !inFence[i - 1]) {
      const match = line.match(SETEXT_UNDERLINE_RE)
      if (match) {
        const bqPrefix = match[1]!
        const indent = match[2]!
        const marker = match[3]!
        const prevLine = lines[i - 1]!
        const prevContent =
          bqPrefix.length > 0 ? prevLine.replace(/^ {0,3}(?:>[ \t]?)+/, '') : prevLine
        const prevMatchesQuote =
          bqPrefix.length === 0 ? prevLine.trim() !== '' : /^ {0,3}>/.test(prevLine) && prevContent.trim() !== ''
        if (prevMatchesQuote) {
          changed = true
          if (marker[0] === '-' && marker.length >= 3) {
            out.push(bqPrefix.length > 0 ? bqPrefix.trimEnd() : '')
            out.push(line)
          } else {
            out.push(`${bqPrefix}${indent}\\${marker}`)
          }
          continue
        }
      }
    }
    out.push(line)
  }

  return changed ? out.join(hasCrlf ? '\r\n' : '\n') : md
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

function escapeHtmlTextPreservingEntities(text: string): string {
  return text
    .replace(/&(?!#(?:\d+|x[0-9a-f]+);|[a-z][a-z0-9]+;)/gi, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const SAFE_VOID_HTML_TAG_RE = /^<(br|wbr|hr)[ \t]*\/?>$/i
const SAFE_INLINE_HTML_TAG_RE =
  /^<(\/?)(strong|b|em|i|u|s|del|ins|code|kbd|mark|sub|sup|small)[ \t]*>$/i
const SAFE_DETAILS_OPEN_RE =
  /^<details(?:[ \t]+open(?:=(?:""|''|"open"|'open'|open))?)?[ \t]*>$/i
const SAFE_DETAILS_CLOSE_RE = /^<\/details[ \t]*>$/i
const SAFE_SUMMARY_TAG_RE = /^<(\/?)summary[ \t]*>$/i
const HTML_TAG_SCAN_RE = /<[^<>]*>/g

/**
 * Allows a strictly-vetted zero-attribute formatting HTML tag (plus boolean `open` on
 * `<details>`), returning a canonical static HTML string or `null` when disallowed.
 * Inside `<code>` / `<kbd>`, all nested tags except the matching closer are rejected so
 * literal tag examples (`<code><br></code>`, `<code><svg onload=...></code>`) stay escaped.
 */
function sanitizeSingleSafeHtmlTag(
  rawTag: string,
  state: { inRawHtmlTag: RawInlineHtmlTag | null },
  inMarkedRawBlock: boolean
): string | null {
  const inlineMatch = SAFE_INLINE_HTML_TAG_RE.exec(rawTag)
  if (inlineMatch) {
    const isClosing = inlineMatch[1] === '/'
    const tag = inlineMatch[2]!.toLowerCase()
    if (state.inRawHtmlTag !== null) {
      if (isClosing && tag === state.inRawHtmlTag) {
        state.inRawHtmlTag = null
        return `</${tag}>`
      }
      return null
    }
    if (tag === 'code' || tag === 'kbd') {
      if (!isClosing) {
        state.inRawHtmlTag = tag
        return `<${tag}>`
      }
      return null
    }
    if (inMarkedRawBlock) {
      return null
    }
    return isClosing ? `</${tag}>` : `<${tag}>`
  }

  if (state.inRawHtmlTag !== null || inMarkedRawBlock) {
    return null
  }

  const voidMatch = SAFE_VOID_HTML_TAG_RE.exec(rawTag)
  if (voidMatch) {
    return `<${voidMatch[1]!.toLowerCase()} />`
  }

  if (SAFE_DETAILS_OPEN_RE.test(rawTag)) {
    const hasOpen = /^<details[ \t]+open/i.test(rawTag)
    return hasOpen ? '<details open>' : '<details>'
  }
  if (SAFE_DETAILS_CLOSE_RE.test(rawTag)) {
    return '</details>'
  }
  const summaryMatch = SAFE_SUMMARY_TAG_RE.exec(rawTag)
  if (summaryMatch) {
    return summaryMatch[1] === '/' ? '</summary>' : '<summary>'
  }

  return null
}

function sanitizeSafeHtmlToken(
  token: Tokens.HTML | Tokens.Tag,
  state: { inRawHtmlTag: RawInlineHtmlTag | null }
): string {
  const raw = token.text
  if (!raw) return ''
  const inMarkedRawBlock = 'inRawBlock' in token && Boolean(token.inRawBlock)

  if (!token.block) {
    const safeTag = sanitizeSingleSafeHtmlTag(raw, state, inMarkedRawBlock)
    return safeTag ?? escapeHtml(raw)
  }

  // Only inspect block HTML tokens that start with an allowlisted tag so raw blocks like
  // <script>, <style>, <pre>, <iframe>, or <!-- ... --> are escaped wholesale.
  const trimmedLeading = raw.trimStart()
  const firstTagMatch = /^<[^<>]*>/.exec(trimmedLeading)
  if (!firstTagMatch) {
    return escapeHtml(raw)
  }
  const probeState: { inRawHtmlTag: RawInlineHtmlTag | null } = {
    inRawHtmlTag: state.inRawHtmlTag
  }
  if (sanitizeSingleSafeHtmlTag(firstTagMatch[0], probeState, false) === null) {
    return escapeHtml(raw)
  }

  let out = ''
  let cursor = 0
  const re = new RegExp(HTML_TAG_SCAN_RE.source, 'g')
  let match: RegExpExecArray | null
  while ((match = re.exec(raw)) !== null) {
    if (match.index > cursor) {
      out += escapeHtmlTextPreservingEntities(raw.slice(cursor, match.index))
    }
    const safeTag = sanitizeSingleSafeHtmlTag(match[0], state, false)
    out += safeTag ?? escapeHtml(match[0])
    cursor = match.index + match[0].length
  }
  if (cursor < raw.length) {
    out += escapeHtmlTextPreservingEntities(raw.slice(cursor))
  }
  return out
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

const STRICT_URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const WINDOWS_DRIVE_HREF_RE = /^[a-z]:[\\/]/i
const ALLOWED_LOCAL_FILE_URL_RE = /^file:\/\/(?:localhost)?\/(?![\\/])/i
const FORBIDDEN_NETWORK_PREFIX_RE = /^(?:\/\/|\\\\|\/\\|\\\/)/

export function isSafeHref(href: string | null | undefined): boolean {
  if (!href) return false
  const trimmed = href.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false

  const checkCandidate = (candidate: string): boolean => {
    const raw = candidate.trim()
    if (!raw) return false
    const compact = raw.replace(/[\u0000-\u0020]+/g, '')
    if (!compact) return false
    const lowerCompact = compact.toLowerCase()

    // 1. In-page anchor
    if (raw.startsWith('#') && compact.startsWith('#')) {
      return true
    }

    // 2. Reject UNC / protocol-relative / slash-backslash network path variants (//, \\, /\, \/)
    if (FORBIDDEN_NETWORK_PREFIX_RE.test(raw) || FORBIDDEN_NETWORK_PREFIX_RE.test(compact)) {
      return false
    }

    // 3. Explicit protocol allowlist: http://, https://, mailto:, canonical local file:/// or file://localhost/
    if (/^https?:\/\//i.test(lowerCompact)) {
      return /^https?:\/\//i.test(raw)
    }
    if (lowerCompact.startsWith('mailto:')) {
      return /^mailto:/i.test(raw)
    }
    if (lowerCompact.startsWith('file:')) {
      // Strictly reject single-slash file:/, remote file://host/, and file://// UNC forms
      return ALLOWED_LOCAL_FILE_URL_RE.test(lowerCompact) && ALLOWED_LOCAL_FILE_URL_RE.test(raw)
    }

    // 4. Windows absolute drive path (e.g. C:\dir\file.ts or E:/apps/a.md)
    if (WINDOWS_DRIVE_HREF_RE.test(compact)) {
      return WINDOWS_DRIVE_HREF_RE.test(raw)
    }

    // 5. Reject any other URI scheme (javascript:, vbscript:, data:, blob:, about:, chrome:, ms-msdt:, search-ms:, smb:, etc.)
    const firstDelimiterIdx = compact.search(/[\\/?#]/)
    const headBeforeDelimiter =
      firstDelimiterIdx >= 0 ? compact.slice(0, firstDelimiterIdx) : compact
    if (STRICT_URI_SCHEME_RE.test(headBeforeDelimiter) || STRICT_URI_SCHEME_RE.test(compact)) {
      return false
    }
    if (headBeforeDelimiter.includes(':')) {
      return false
    }

    // 6. Schemeless workspace relative path
    return true
  }

  const entityDecoded = decodeBasicHtmlEntities(trimmed)
  if (!checkCandidate(trimmed) || !checkCandidate(entityDecoded)) return false
  try {
    const uriDecoded = decodeURIComponent(entityDecoded.replace(/%(?![0-9a-f]{2})/gi, '%25'))
    if (!checkCandidate(uriDecoded) || !checkCandidate(decodeBasicHtmlEntities(uriDecoded))) {
      return false
    }
  } catch {
    return false
  }
  return true
}

const GFM_ALERT_MARKER_RE =
  /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=$|[ \t]|\r?\n)/i

const GFM_ALERT_META: Record<GfmAlertKind, { label: string; iconSvg: string }> = {
  note: {
    label: 'NOTE',
    iconSvg:
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.25"/><line x1="8" y1="7.2" x2="8" y2="11.2"/><circle cx="8" cy="4.9" r="0.6" fill="currentColor" stroke="none"/></svg>'
  },
  tip: {
    label: 'TIP',
    iconSvg:
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.75 11.25h4.5"/><path d="M6.5 13.5h3"/><path d="M5.5 9.5c-1.2-.85-2-2.2-2-3.75a4.5 4.5 0 1 1 9 0c0 1.55-.8 2.9-2 3.75-.45.32-.75.85-.75 1.45v.3h-3.5v-.3c0-.6-.3-1.13-.75-1.45Z"/></svg>'
  },
  important: {
    label: 'IMPORTANT',
    iconSvg:
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M2.75 3.75A1.75 1.75 0 0 1 4.5 2h7a1.75 1.75 0 0 1 1.75 1.75v6A1.75 1.75 0 0 1 11.5 11.5H7.2l-2.95 2.4V11.5H4.5a1.75 1.75 0 0 1-1.75-1.75v-6Z"/><line x1="8" y1="4.7" x2="8" y2="7.5"/><circle cx="8" cy="9.45" r="0.6" fill="currentColor" stroke="none"/></svg>'
  },
  warning: {
    label: 'WARNING',
    iconSvg:
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M7.14 2.5a1 1 0 0 1 1.72 0l5.45 9.25A1 1 0 0 1 13.45 13.25H2.55a1 1 0 0 1-.86-1.5L7.14 2.5Z"/><line x1="8" y1="6.1" x2="8" y2="9.1"/><circle cx="8" cy="11.05" r="0.6" fill="currentColor" stroke="none"/></svg>'
  },
  caution: {
    label: 'CAUTION',
    iconSvg:
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><polygon points="5.25 1.85 10.75 1.85 14.15 5.25 14.15 10.75 10.75 14.15 5.25 14.15 1.85 10.75 1.85 5.25"/><line x1="8" y1="5" x2="8" y2="8.5"/><circle cx="8" cy="10.85" r="0.6" fill="currentColor" stroke="none"/></svg>'
  }
}

const FILE_ICON_SVGS: Record<MarkdownFileLinkKind, string> = {
  react:
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.25"><circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none"/><ellipse cx="8" cy="8" rx="6.2" ry="2.45"/><ellipse cx="8" cy="8" rx="6.2" ry="2.45" transform="rotate(60 8 8)"/><ellipse cx="8" cy="8" rx="6.2" ry="2.45" transform="rotate(120 8 8)"/></svg>',
  'react-test':
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.25"><circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none"/><ellipse cx="8" cy="8" rx="6.2" ry="2.45"/><ellipse cx="8" cy="8" rx="6.2" ry="2.45" transform="rotate(60 8 8)"/><ellipse cx="8" cy="8" rx="6.2" ry="2.45" transform="rotate(120 8 8)"/></svg>',
  ts: '<span class="md-file-glyph">TS</span>',
  'ts-test': '<span class="md-file-glyph">TS</span>',
  js: '<span class="md-file-glyph">JS</span>',
  'js-test': '<span class="md-file-glyph">JS</span>',
  style: '<span class="md-file-glyph">#</span>',
  json: '<span class="md-file-glyph">{}</span>',
  markdown: '<span class="md-file-glyph">M↓</span>',
  markup: '<span class="md-file-glyph">&lt;&gt;</span>',
  python: '<span class="md-file-glyph">PY</span>',
  shell: '<span class="md-file-glyph">&gt;_</span>',
  config:
    '<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1"/></svg>',
  data: '<span class="md-file-glyph">DB</span>',
  image:
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2.1" y="2.6" width="11.8" height="10.8" rx="1.8"/><circle cx="5.8" cy="6.1" r="1.05" fill="currentColor" stroke="none"/><path d="M13.6 11.3 10.2 7.9 6.8 11.4 5.1 9.7 2.5 12.2"/></svg>',
  file:
    '<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2h5.2L12.8 5.6V14H4V2Z"/><path d="M9.2 2v3.6h3.6"/></svg>'
}

const EXTENSIONLESS_FILE_NAMES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'readme',
  'procfile',
  'gemfile',
  'rakefile'
])

const INLINE_CODE_FILE_EXTENSIONS = new Set([
  // TypeScript / JavaScript / Web frameworks
  'ts',
  'mts',
  'cts',
  'tsx',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'vue',
  'svelte',
  'astro',
  // Styles & Markup
  'css',
  'scss',
  'sass',
  'less',
  'html',
  'htm',
  'xml',
  'svg',
  // Data, Config & Docs
  'json',
  'jsonc',
  'json5',
  'jsonl',
  'ndjson',
  'csv',
  'tsv',
  'yaml',
  'yml',
  'toml',
  'ini',
  'conf',
  'cfg',
  'lock',
  'sql',
  'graphql',
  'gql',
  'prisma',
  'proto',
  'md',
  'mdx',
  'markdown',
  'txt',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  // Scripts & Backend / Systems languages
  'ps1',
  'psm1',
  'sh',
  'bash',
  'zsh',
  'cmd',
  'bat',
  'py',
  'pyi',
  'go',
  'rs',
  'java',
  'kt',
  'cs',
  'cpp',
  'cc',
  'c',
  'h',
  'hpp',
  'lua',
  'rb',
  'php',
  'swift',
  'dart',
  // Assets
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'bmp',
  'avif'
])

const INLINE_CODE_DOTFILES = new Set([
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  '.prettierrc',
  '.eslintrc',
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.local'
])

const INLINE_CODE_BLOCKED_BARE_PREFIXES = new Set([
  'console',
  'process',
  'window',
  'document',
  'globalthis',
  'this',
  'self',
  'super',
  'math',
  'object',
  'array',
  'number',
  'string',
  'boolean',
  'json',
  'promise',
  'error',
  'reflect',
  'proxy',
  'react',
  'import'
])

const TEST_FILE_STEM_RE = /\.(?:test|spec)$/i

/**
 * Classifies a workspace file link href into a lightweight visual file badge kind.
 * Returns `null` for external URLs, mailto, in-page anchors, or directory-like paths.
 */
export function resolveMarkdownFileLinkMeta(href: string | null | undefined): MarkdownFileLinkMeta | null {
  if (!href) return null
  const classified = classifyMarkdownHref(href)
  if (classified.kind !== 'workspace') return null

  let cleaned = classified.target
    .replace(/^file:\/\/(?:localhost)?\//i, '')
    .split('#')[0]!
    .split('?')[0]!
    .replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, '')

  try {
    cleaned = decodeURIComponent(cleaned)
  } catch {
    // Keep raw path when percent encoding is malformed
  }

  const trimmedPath = cleaned.replace(/[\\/]+$/, '')
  if (!trimmedPath) return null
  const segments = trimmedPath.split(/[\\/]/)
  const baseName = (segments[segments.length - 1] ?? '').trim()
  if (!baseName) return null

  const lowerBase = baseName.toLowerCase()
  let kind: MarkdownFileLinkKind | null = null

  if (lowerBase.startsWith('.env') || INLINE_CODE_DOTFILES.has(lowerBase)) {
    kind = 'config'
  } else {
    const dotIdx = lowerBase.lastIndexOf('.')
    if (dotIdx > 0 && dotIdx < lowerBase.length - 1) {
      const ext = lowerBase.slice(dotIdx + 1)
      const stem = lowerBase.slice(0, dotIdx)
      const isTestFile = TEST_FILE_STEM_RE.test(stem)
      if (!/^[a-z0-9_-]{1,12}$/.test(ext)) return null
      switch (ext) {
        case 'tsx':
        case 'jsx':
          kind = isTestFile ? 'react-test' : 'react'
          break
        case 'ts':
        case 'mts':
        case 'cts':
          kind = isTestFile ? 'ts-test' : 'ts'
          break
        case 'js':
        case 'mjs':
        case 'cjs':
          kind = isTestFile ? 'js-test' : 'js'
          break
        case 'css':
        case 'scss':
        case 'less':
        case 'sass':
          kind = 'style'
          break
        case 'json':
        case 'jsonc':
        case 'json5':
          kind = 'json'
          break
        case 'md':
        case 'mdx':
          kind = 'markdown'
          break
        case 'html':
        case 'htm':
        case 'xml':
        case 'svg':
          kind = 'markup'
          break
        case 'py':
        case 'pyi':
          kind = 'python'
          break
        case 'ps1':
        case 'psm1':
        case 'sh':
        case 'bash':
        case 'zsh':
        case 'cmd':
        case 'bat':
          kind = 'shell'
          break
        case 'yml':
        case 'yaml':
        case 'toml':
        case 'ini':
        case 'conf':
        case 'config':
        case 'env':
        case 'lock':
          kind = 'config'
          break
        case 'sql':
        case 'sqlite':
        case 'db':
          kind = 'data'
          break
        case 'png':
        case 'jpg':
        case 'jpeg':
        case 'gif':
        case 'webp':
        case 'ico':
        case 'bmp':
          kind = 'image'
          break
        default:
          kind = 'file'
          break
      }
    } else if (EXTENSIONLESS_FILE_NAMES.has(lowerBase)) {
      kind = 'file'
    }
  }

  if (!kind) return null
  return {
    kind,
    iconHtml: FILE_ICON_SVGS[kind]
  }
}

/**
 * Recognizes workspace file references written inside inline backticks (e.g.
 * `` `ChatPane.tsx` ``, `` `src/main/index.ts:42` ``, `` `styles.css` ``) while
 * rejecting code identifiers, CLI flags, URLs, versions, and arbitrary non-file tokens.
 */
export function resolveInlineCodeFileRef(
  rawCode: string | null | undefined
): { href: string; meta: MarkdownFileLinkMeta } | null {
  if (!rawCode) return null
  const trimmed = rawCode.trim()
  if (!trimmed || trimmed.length > 260) return null
  const isLocalFileUrl = ALLOWED_LOCAL_FILE_URL_RE.test(trimmed)
  const isWinDriveAbsPath = WINDOWS_DRIVE_HREF_RE.test(trimmed)
  // Reject control chars, quotes, brackets, pipes, wildcards, or semicolons;
  // allow spaces only inside explicit Windows absolute drive paths without CLI flags.
  if (/[\u0000-\u001f\u007f"'`<>|*?()[\]{};,]/.test(trimmed)) return null
  if (/\s/.test(trimmed)) {
    if (!isWinDriveAbsPath || /\s-/.test(trimmed) || /\s{2,}/.test(trimmed)) {
      return null
    }
  }
  if (trimmed.startsWith('-') || trimmed.startsWith('#') || trimmed.startsWith('..')) return null
  if (
    !isLocalFileUrl &&
    /^(?:https?:|mailto:|file:|javascript:|vbscript:|data:|blob:|about:|chrome:)/i.test(trimmed)
  ) {
    return null
  }
  if (/^(?:\/\/|\\\\)/.test(trimmed)) return null

  const normalized = (isLocalFileUrl
    ? trimmed.replace(/^file:\/\/(?:localhost)?\//i, '')
    : trimmed
  ).replace(/\\/g, '/')
  // Strip optional line suffix (:12, :12-24, :12:4, #L12, #L12-L24)
  const withoutAnchor = normalized
    .replace(/#L?\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, '')

  if (!withoutAnchor || withoutAnchor.endsWith('/')) return null

  const hasPathSep = withoutAnchor.includes('/')
  const segments = withoutAnchor.split('/')
  const baseName = segments[segments.length - 1] ?? ''
  if (!baseName) return null
  const lowerBase = baseName.toLowerCase()

  const safeCandidateHref =
    !isLocalFileUrl && !hasPathSep && trimmed.includes(':') ? `./${trimmed}` : trimmed

  if (INLINE_CODE_DOTFILES.has(lowerBase) || EXTENSIONLESS_FILE_NAMES.has(lowerBase)) {
    if (!isSafeHref(safeCandidateHref)) return null
    const meta = resolveMarkdownFileLinkMeta(safeCandidateHref)
    return meta ? { href: safeCandidateHref, meta } : null
  }

  const dotIdx = lowerBase.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx >= lowerBase.length - 1) return null
  const stem = lowerBase.slice(0, dotIdx)
  const ext = lowerBase.slice(dotIdx + 1)

  const allowPathScopedLog = hasPathSep && ext === 'log'
  if (!INLINE_CODE_FILE_EXTENSIONS.has(ext) && !allowPathScopedLog) return null

  // Guard against bare JS/TS/Python member accesses like `console.log`, `Math.max`, `a.c`
  if (!hasPathSep) {
    const firstDot = stem.indexOf('.')
    const head = firstDot >= 0 ? stem.slice(0, firstDot) : stem
    if (INLINE_CODE_BLOCKED_BARE_PREFIXES.has(head)) return null
    if (ext.length === 1 && stem.length < 2) return null
  }

  if (!isSafeHref(safeCandidateHref)) return null
  const meta = resolveMarkdownFileLinkMeta(safeCandidateHref)
  return meta ? { href: safeCandidateHref, meta } : null
}

/**
 * Recognizes standalone web URLs written inside inline backticks (e.g.
 * `` `https://github.com/weiweimhy/patchbay` ``, `` `http://localhost:5173` ``)
 * while rejecting template placeholders (`{id}`, `<host>`, `${var}`) and malformed URLs.
 */
export function resolveInlineCodeExternalUrl(rawCode: string | null | undefined): string | null {
  if (!rawCode) return null
  const trimmed = rawCode.trim()
  if (!trimmed || trimmed.length > 2048) return null
  if (!/^https?:\/\//i.test(trimmed)) return null
  if (/[\u0000-\u0020\u007f"'`<>{}$|\\^]/.test(trimmed)) return null
  if (!isSafeHref(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    const protocol = parsed.protocol.toLowerCase()
    if (protocol !== 'http:' && protocol !== 'https:') return null
    const host = parsed.hostname.toLowerCase()
    if (!host) return null
    const isValidHost =
      host === 'localhost' ||
      host.includes('.') ||
      (host.startsWith('[') && host.endsWith(']')) ||
      Boolean(parsed.port)
    if (!isValidHost) return null
    return trimmed
  } catch {
    return null
  }
}

interface ParsedGfmAlert {
  kind: GfmAlertKind
  firstParagraphTokens: Token[]
  restBlockTokens: Token[]
}

function parseGfmAlertBlockquote(token: Tokens.Blockquote): ParsedGfmAlert | null {
  const blocks = token.tokens
  if (!Array.isArray(blocks) || blocks.length === 0) return null
  const firstBlock = blocks[0]
  if (!firstBlock || firstBlock.type !== 'paragraph') return null
  const inlineTokens = (firstBlock as Tokens.Paragraph).tokens
  if (!Array.isArray(inlineTokens) || inlineTokens.length === 0) return null

  const firstInline = inlineTokens[0]
  if (!firstInline || firstInline.type !== 'text') return null
  const textToken = firstInline as Tokens.Text
  const match = textToken.text.match(GFM_ALERT_MARKER_RE)
  if (!match) return null

  const kind = match[1]!.toLowerCase() as GfmAlertKind
  const afterMarker = textToken.text.slice(match[0].length)
  // Strip single separator newline or leading spaces between [!TYPE] and body text
  const strippedFirstText = afterMarker.replace(/^[ \t]*\r?\n|^[ \t]+/, '')

  const restInline = inlineTokens.slice(1)
  let nextFirstParagraphTokens: Token[]
  if (strippedFirstText.length > 0) {
    nextFirstParagraphTokens = [
      { ...textToken, text: strippedFirstText, raw: strippedFirstText },
      ...restInline
    ]
  } else if (restInline[0]?.type === 'br') {
    nextFirstParagraphTokens = restInline.slice(1)
  } else {
    nextFirstParagraphTokens = restInline
  }

  return {
    kind,
    firstParagraphTokens: nextFirstParagraphTokens,
    restBlockTokens: blocks.slice(1)
  }
}

const PROMPT_TOKEN_ICONS = {
  skill:
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.1 9.45 6.05 13.4 7.5 9.45 8.95 8 12.9 6.55 8.95 2.6 7.5 6.55 6.05 8 2.1Z"/></svg>',
  command:
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M4.25 5.25 7 8l-2.75 2.75"/><path d="M8.5 10.75h3.25"/></svg>',
  folder:
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.9l1.35 1.5h4.75a1.3 1.3 0 0 1 1.3 1.3v5.9a1.3 1.3 0 0 1-1.3 1.3H3.5a1.3 1.3 0 0 1-1.3-1.3V4.3Z"/></svg>'
}

const ATTACHED_FILE_TOKEN_RE = /\[Attached file:\s*([^\]]+?)\s+at\s+([^\]]+?)\]/g

function renderSingleAttachedFileToken(
  full: string,
  rawName: string,
  rawAbs: string,
  escapePlainText: (plain: string) => string
): string {
  const absPath = rawAbs.trim()
  const fileName = rawName.trim() || absPath.split(/[\\/]/).pop() || 'file'
  if (!absPath || !isSafeHref(absPath)) return escapePlainText(full)
  const fileMeta = resolveMarkdownFileLinkMeta(absPath)
  const kind = fileMeta?.kind ?? 'file'
  const iconHtml = fileMeta?.iconHtml ?? FILE_ICON_SVGS.file
  const safeHref = escapeHtml(absPath)
  const safeLabel = escapeHtml(fileName)
  const safeTitle = escapeHtml(absPath)
  return (
    `<a href="${safeHref}" class="md-file-link md-prompt-token md-prompt-token-file md-file-kind-${kind}" data-prompt-token="file" data-file-kind="${kind}" title="${safeTitle}">` +
    `<span class="md-file-icon" aria-hidden="true">${iconHtml}</span>` +
    `<span class="md-file-label">${safeLabel}</span>` +
    `</a>`
  )
}

function renderPromptTokensOnly(
  rawText: string,
  escapePlainText: (plain: string) => string
): string {
  if (!rawText || (!rawText.includes('/') && !rawText.includes('@') && !rawText.includes('$'))) {
    return escapePlainText(rawText)
  }
  const segments = tokenizePromptText(rawText)
  if (!segments.some((seg) => seg.kind !== 'text')) {
    return escapePlainText(rawText)
  }
  return segments
    .map((seg) => {
      if (seg.kind === 'text') return escapePlainText(seg.text)
      const safeLabel = escapeHtml(seg.text)
      if (seg.kind === 'file' && seg.target && isSafeHref(seg.target)) {
        const fileMeta = resolveMarkdownFileLinkMeta(seg.target)
        const kind = fileMeta?.kind ?? 'file'
        const iconHtml = fileMeta?.iconHtml ?? FILE_ICON_SVGS.file
        const safeHref = escapeHtml(seg.target)
        return (
          `<a href="${safeHref}" class="md-file-link md-prompt-token md-prompt-token-file md-file-kind-${kind}" data-prompt-token="file" data-file-kind="${kind}">` +
          `<span class="md-file-icon" aria-hidden="true">${iconHtml}</span>` +
          `<span class="md-file-label">${safeLabel}</span>` +
          `</a>`
        )
      }
      if (seg.kind === 'folder') {
        return (
          `<span class="md-prompt-token md-prompt-token-folder" data-prompt-token="folder">` +
          `<span class="md-prompt-token-icon" aria-hidden="true">${PROMPT_TOKEN_ICONS.folder}</span>` +
          `<span class="md-prompt-token-label">${safeLabel}</span>` +
          `</span>`
        )
      }
      const iconSvg = seg.kind === 'command' ? PROMPT_TOKEN_ICONS.command : PROMPT_TOKEN_ICONS.skill
      return (
        `<span class="md-prompt-token md-prompt-token-${seg.kind}" data-prompt-token="${seg.kind}">` +
        `<span class="md-prompt-token-icon" aria-hidden="true">${iconSvg}</span>` +
        `<span class="md-prompt-token-label">${safeLabel}</span>` +
        `</span>`
      )
    })
    .join('')
}

function renderHighlightedPromptText(
  rawText: string,
  escapePlainText: (plain: string) => string
): string {
  if (!rawText) return rawText
  if (!rawText.includes('[Attached file:')) {
    return renderPromptTokensOnly(rawText, escapePlainText)
  }
  let out = ''
  let cursor = 0
  const re = new RegExp(ATTACHED_FILE_TOKEN_RE.source, 'g')
  let match: RegExpExecArray | null
  while ((match = re.exec(rawText)) !== null) {
    if (match.index > cursor) {
      out += renderPromptTokensOnly(rawText.slice(cursor, match.index), escapePlainText)
    }
    out += renderSingleAttachedFileToken(
      match[0],
      match[1] ?? '',
      match[2] ?? '',
      escapePlainText
    )
    cursor = match.index + match[0].length
  }
  if (cursor === 0) {
    return renderPromptTokensOnly(rawText, escapePlainText)
  }
  if (cursor < rawText.length) {
    out += renderPromptTokensOnly(rawText.slice(cursor), escapePlainText)
  }
  return out
}

// Require double tilde (~~...~~) for GFM strikethrough so single tildes in
// Unity hidden folders (Assets/Lua~/...), home paths (~/...), and numeric
// ranges (1~3, ~100ms) are never swallowed and misrendered as <del>.
const DOUBLE_TILDE_DEL_RE = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/

const safeMarked = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
    // Never inherit marked's `inRawBlock` as `escaped: true` on raw inline text tokens
    // (fixes inRawBlock XSS bypasses like `<pre> <img onerror=...>`) while keeping
    // `token.escaped === true` working for marked's own pre-rendered loose-list wrappers
    // and task-list checkboxes.
    inlineText(src: string): Tokens.Text | undefined {
      const cap = this.rules.inline.text.exec(src)
      if (cap) {
        return {
          type: 'text',
          raw: cap[0],
          text: cap[0],
          escaped: false
        }
      }
      return undefined
    },
    del(src: string): Tokens.Del | undefined {
      const cap = DOUBLE_TILDE_DEL_RE.exec(src)
      if (cap) {
        return {
          type: 'del',
          raw: cap[0],
          text: cap[2]!,
          tokens: this.lexer.inlineTokens(cap[2]!)
        }
      }
      return undefined
    }
  },
  renderer: {
    html(token: Tokens.HTML | Tokens.Tag): string {
      const state = activeRenderContext ?? { inRawHtmlTag: null }
      return sanitizeSafeHtmlToken(token, state)
    },
    text(token: Tokens.Text | Tokens.Escape): string {
      if ('tokens' in token && token.tokens) {
        return this.parser.parseInline(token.tokens)
      }
      if ('escaped' in token && token.escaped) {
        return token.text
      }
      const escapePlainText = (plain: string): string =>
        Renderer.prototype.text.call(this, {
          type: 'text',
          raw: plain,
          text: plain,
          escaped: false
        })
      if (
        token.type !== 'escape' &&
        activeRenderContext?.highlightPromptTokens &&
        (activeRenderContext.inLinkDepth ?? 0) === 0
      ) {
        return renderHighlightedPromptText(token.text, escapePlainText)
      }
      return escapePlainText(token.text)
    },
    blockquote(token: Tokens.Blockquote): string {
      const alert = parseGfmAlertBlockquote(token)
      if (!alert) {
        return Renderer.prototype.blockquote.call(this, token)
      }
      const meta = GFM_ALERT_META[alert.kind]
      const firstParaHtml =
        alert.firstParagraphTokens.length > 0
          ? `<p>${this.parser.parseInline(alert.firstParagraphTokens)}</p>\n`
          : ''
      const restHtml =
        alert.restBlockTokens.length > 0 ? this.parser.parse(alert.restBlockTokens) : ''
      const bodyHtml = `${firstParaHtml}${restHtml}`.trim()
      return (
        `<blockquote class="md-alert md-alert-${alert.kind}" data-alert-kind="${alert.kind}">` +
        `<div class="md-alert-title">` +
        `<span class="md-alert-icon" aria-hidden="true">${meta.iconSvg}</span>` +
        `<span class="md-alert-label">${meta.label}</span>` +
        `</div>` +
        (bodyHtml ? `<div class="md-alert-body">${bodyHtml}</div>` : '') +
        `</blockquote>\n`
      )
    },
    link(token: Tokens.Link): string {
      const ctx = activeRenderContext
      if (ctx) ctx.inLinkDepth += 1
      let text: string
      try {
        text = this.parser.parseInline(token.tokens)
      } finally {
        if (ctx) ctx.inLinkDepth = Math.max(0, ctx.inLinkDepth - 1)
      }
      if (!isSafeHref(token.href)) {
        return text
      }
      const safeHref = escapeHtml(token.href)
      const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : ''
      const fileMeta = resolveMarkdownFileLinkMeta(token.href)
      if (fileMeta) {
        return (
          `<a href="${safeHref}" class="md-file-link md-file-kind-${fileMeta.kind}" data-file-kind="${fileMeta.kind}"${titleAttr}>` +
          `<span class="md-file-icon" aria-hidden="true">${fileMeta.iconHtml}</span>` +
          `<span class="md-file-label">${text}</span>` +
          `</a>`
        )
      }
      return `<a href="${safeHref}"${titleAttr}>${text}</a>`
    },
    codespan(token: Tokens.Codespan): string {
      if ((activeRenderContext?.inLinkDepth ?? 0) === 0) {
        const fileRef = resolveInlineCodeFileRef(token.text)
        if (fileRef) {
          const safeHref = escapeHtml(fileRef.href)
          const safeLabel = escapeHtml(token.text)
          return (
            `<a href="${safeHref}" class="md-file-link md-file-kind-${fileRef.meta.kind}" data-file-kind="${fileRef.meta.kind}" data-file-ref="codespan">` +
            `<span class="md-file-icon" aria-hidden="true">${fileRef.meta.iconHtml}</span>` +
            `<span class="md-file-label">${safeLabel}</span>` +
            `</a>`
          )
        }
        const webUrl = resolveInlineCodeExternalUrl(token.text)
        if (webUrl) {
          const safeHref = escapeHtml(webUrl)
          const safeLabel = escapeHtml(token.text)
          return `<a href="${safeHref}" class="md-external-link md-external-link-code" data-external-link="codespan"><code>${safeLabel}</code></a>`
        }
      }
      return Renderer.prototype.codespan.call(this, token)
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
      const isMermaid = rawLang.toLowerCase() === 'mermaid'
      const safeLang = escapeHtml(rawLang || 'text')
      const safeCode = escapeHtml(token.text)
      const lineCount = token.text ? token.text.split(/\r\n|\n/).length : 0
      const lineBadge = lineCount > 0 ? `<span class="md-code-lines">${lineCount} 行</span>` : ''

      if (isMermaid) {
        const isEmpty = token.text.trim().length === 0
        const isStreamingMermaid = isUnclosedStreamingBlock
        const state = isStreamingMermaid ? 'streaming' : isEmpty ? 'empty' : 'pending'
        const view = isStreamingMermaid || isEmpty ? 'source' : 'diagram'
        const blockClass = isStreamingMermaid
          ? 'md-code-block md-mermaid-block is-mermaid-streaming'
          : isEmpty
            ? 'md-code-block md-mermaid-block is-mermaid-empty'
            : 'md-code-block md-mermaid-block'
        const streamingAttr = isStreamingMermaid ? ' data-mermaid-streaming="1"' : ''
        const toggleDisabledAttr = isStreamingMermaid || isEmpty ? ' disabled' : ''
        const toggleLabel = view === 'diagram' ? '源码' : '图表'
        const statusText = isStreamingMermaid ? '正在接收 Mermaid 代码…' : '正在渲染图表…'
        return (
          `<div class="${blockClass}" data-mermaid-block="1" data-mermaid-state="${state}" data-mermaid-view="${view}" data-code-index="${blockIndex}"${streamingAttr}>` +
          `<div class="md-code-header">` +
          `<div class="md-code-header-left"><span class="md-code-lang">${safeLang}</span>${lineBadge}</div>` +
          `<div class="md-code-header-actions">` +
          `<div class="md-mermaid-zoom-group" role="group" aria-label="图表缩放">` +
          `<button type="button" class="md-mermaid-action-btn" data-mermaid-zoom="out" title="缩小图表" aria-label="缩小图表">−</button>` +
          `<button type="button" class="md-mermaid-action-btn md-mermaid-zoom-reset" data-mermaid-zoom="reset" title="重置缩放" aria-label="重置缩放">100%</button>` +
          `<button type="button" class="md-mermaid-action-btn" data-mermaid-zoom="in" title="放大图表" aria-label="放大图表">+</button>` +
          `</div>` +
          `<button type="button" class="md-mermaid-action-btn md-mermaid-toggle" data-mermaid-toggle="1" title="切换图表/源码视图" aria-pressed="${String(view === 'source')}"${toggleDisabledAttr}>${toggleLabel}</button>` +
          `<button type="button" class="md-code-copy" data-copy-code="1" title="复制代码">复制</button>` +
          `</div>` +
          `</div>` +
          `<div class="md-mermaid-stage" role="img" aria-label="Mermaid 图表"><div class="md-mermaid-status">${statusText}</div></div>` +
          `<div class="md-mermaid-error" hidden></div>` +
          `<pre class="md-mermaid-source"><code>${safeCode}</code></pre>` +
          `</div>`
        )
      }

      const isCollapsible = lineCount > CODE_BLOCK_COLLAPSE_LINES && !isUnclosedStreamingBlock
      const userExpanded = readCodeBlockExpansion(ctx?.expandedCodeBlocks, blockIndex)
      const isCollapsed = isCollapsible && userExpanded !== true
      const blockClass = isCollapsible
        ? isCollapsed
          ? 'md-code-block is-collapsible is-collapsed'
          : 'md-code-block is-collapsible'
        : 'md-code-block'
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
  const highlightPromptTokens = Boolean(opts?.highlightPromptTokens)
  const disableSetextHeadings = Boolean(opts?.disableSetextHeadings)
  const isStreaming = Boolean(opts?.streaming)
  const expandedKey = serializeExpandedCodeBlocks(opts?.expandedCodeBlocks)
  const cacheKey = `${highlightPromptTokens ? 1 : 0}|${disableSetextHeadings ? 1 : 0}|${isStreaming ? 1 : 0}|${expandedKey}\0${md}`
  const cachedHtml = renderResultCache.get(cacheKey)
  if (cachedHtml !== undefined) {
    return cachedHtml
  }

  const withoutSetext = disableSetextHeadings ? neutralizeSetextHeadings(md) : md
  const normalizedMd = normalizeOrderedListMarkdown(withoutSetext)
  const needsTokensInspection = Boolean(isStreaming && hasUnclosedTrailingFence(normalizedMd))

  const parseSegmentWithContext = (
    segmentMd: string,
    segmentTokens: Token[],
    initialCodeIndex: number,
    unclosedCodeIndex: number | null
  ): { html: string; endCodeIndex: number; hasOpenRawHtmlTag: boolean } => {
    const prevContext = activeRenderContext
    const ctx: MarkdownRenderContext = {
      codeIndex: initialCodeIndex,
      unclosedCodeIndex,
      expandedCodeBlocks: opts?.expandedCodeBlocks,
      inLinkDepth: 0,
      highlightPromptTokens,
      inRawHtmlTag: null
    }
    activeRenderContext = ctx
    try {
      const html = segmentTokens.length > 0 ? safeMarked.parser(segmentTokens) : (safeMarked.parse(segmentMd) as string)
      return { html, endCodeIndex: ctx.codeIndex, hasOpenRawHtmlTag: ctx.inRawHtmlTag !== null }
    } finally {
      activeRenderContext = prevContext
    }
  }

  let resultHtml: string
  const canUseStreamPrefixCache =
    isStreaming &&
    !expandedKey &&
    normalizedMd.length >= 256 &&
    !MARKDOWN_REF_DEF_RE.test(normalizedMd)

  if (canUseStreamPrefixCache) {
    const hit = findStreamPrefixHit(normalizedMd, highlightPromptTokens)
    const sliceSource = hit ? normalizedMd.slice(hit.normalizedPrefix.length) : normalizedMd
    const baseCodeIndex = hit ? hit.prefixCodeCount : 0
    const segmentTokens = safeMarked.lexer(sliceSource)
    const cutoff = findSafePrefixTokenCutoff(segmentTokens)
    const segmentCodeTotal = needsTokensInspection ? countCodeTokens(segmentTokens) : 0
    const unclosedCodeIndex =
      needsTokensInspection && baseCodeIndex + segmentCodeTotal > 0
        ? baseCodeIndex + segmentCodeTotal - 1
        : null

    if (cutoff > 0) {
      const prefixTokens = withTokenLinks(segmentTokens.slice(0, cutoff), segmentTokens.links)
      const tailTokens = withTokenLinks(segmentTokens.slice(cutoff), segmentTokens.links)
      const addedPrefix = prefixTokens.map((tok) => tok.raw).join('')
      if (/(?:\r?\n){2}$/.test(addedPrefix)) {
        const prefixParsed = parseSegmentWithContext('', prefixTokens, baseCodeIndex, unclosedCodeIndex)
        if (!prefixParsed.hasOpenRawHtmlTag) {
          const combinedPrefix = (hit ? hit.normalizedPrefix : '') + addedPrefix
          const combinedPrefixHtml = (hit ? hit.prefixHtml : '') + prefixParsed.html
          upsertStreamPrefixCache({
            normalizedPrefix: combinedPrefix,
            prefixHtml: combinedPrefixHtml,
            prefixCodeCount: prefixParsed.endCodeIndex,
            highlightPromptTokens
          })
          const tailParsed = parseSegmentWithContext(
            '',
            tailTokens,
            prefixParsed.endCodeIndex,
            unclosedCodeIndex
          )
          resultHtml = combinedPrefixHtml + tailParsed.html
          setRenderResultCache(cacheKey, resultHtml)
          return resultHtml
        }
      }
    }

    const tailParsed = parseSegmentWithContext('', segmentTokens, baseCodeIndex, unclosedCodeIndex)
    resultHtml = (hit ? hit.prefixHtml : '') + tailParsed.html
    setRenderResultCache(cacheKey, resultHtml)
    return resultHtml
  }

  if (!needsTokensInspection && !opts?.expandedCodeBlocks) {
    resultHtml = parseSegmentWithContext(normalizedMd, [], 0, null).html
    setRenderResultCache(cacheKey, resultHtml)
    return resultHtml
  }

  const tokens = safeMarked.lexer(normalizedMd)
  const totalCodeBlocks = needsTokensInspection ? countCodeTokens(tokens) : 0
  resultHtml = parseSegmentWithContext(
    '',
    tokens,
    0,
    needsTokensInspection && totalCodeBlocks > 0 ? totalCodeBlocks - 1 : null
  ).html
  setRenderResultCache(cacheKey, resultHtml)
  return resultHtml
}
