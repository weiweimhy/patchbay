/**
 * Precise in-session chat search keyword highlighting and viewport scrolling helpers.
 * Uses the CSS Custom Highlight API (`CSS.highlights`) so Markdown HTML, syntax-highlighted
 * code blocks, copy buttons, and React trees stay completely untouched while highlighting
 * exact matching text substrings (including matches spanning inline formatting/syntax tokens).
 */

export const CHAT_SEARCH_MATCH_HIGHLIGHT_NAME = 'patchbay-chat-search-match'
export const CHAT_SEARCH_ACTIVE_HIGHLIGHT_NAME = 'patchbay-chat-search-active'
export const MAX_CHAT_SEARCH_HIGHLIGHT_RANGES = 2000

export interface TextRunSegment<TNode = Text> {
  node: TNode
  start: number
  end: number
}

export interface CrossSegmentTextMatch<TNode = Text> {
  startNode: TNode
  startOffset: number
  endNode: TNode
  endOffset: number
}

export interface ChatSearchHighlightOptions {
  query: string
  includeThinking: boolean
  includeTools: boolean
  activeMessageId: string | null
  activeOccurrenceIndex: number
  maxTotalRanges?: number
}

export interface ChatSearchHighlightCollection {
  otherRanges: Range[]
  activeRange: Range | null
  activeMessageRangeCount: number
  resolvedActiveOccurrenceIndex: number
}

export interface ChatSearchStepDecision {
  kind: 'within-message' | 'change-message' | 'noop'
  nextMessageIndex: number
  nextOccurrenceTarget: number | 'first' | 'last'
}

const BASE_SEARCHABLE_SELECTORS = [
  '.md-body',
  '.checkpoint-meta-title',
  '.msg-warnings-box',
  '.msg-root-cause-text',
  '.agent-question-summary'
] as const

const THINKING_SEARCHABLE_SELECTORS = [
  '.thinking-pre',
  '.thinking-fold .fold-preview'
] as const

const TOOL_AND_STEP_SEARCHABLE_SELECTORS = [
  '.tool-call-title',
  '.tool-call-detail',
  '.tool-call-output',
  '.tool-call-autoreview-reason',
  '.agent-steps-explanation',
  '.agent-step-title',
  '.agent-steps-fold .fold-preview'
] as const

const EXCLUDED_ANCESTOR_SELECTOR = [
  '.md-code-header',
  '.md-code-expand-btn',
  '.md-mermaid-stage',
  '.md-mermaid-status',
  '.md-mermaid-error',
  '.tool-call-copy-btn',
  '.tool-call-toggle',
  '.tool-call-section-label',
  '.tool-call-open-file-btn',
  '.sr-only',
  '[aria-hidden="true"]'
].join(', ')

const BLOCK_BOUNDARY_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL'
])

/**
 * Returns the CSS selector list for message content regions that should receive
 * keyword highlights according to the active search scope toggles.
 */
export function getSearchableRootSelectors(opts: {
  includeThinking: boolean
  includeTools: boolean
}): string {
  const selectors: string[] = [...BASE_SEARCHABLE_SELECTORS]
  if (opts.includeThinking) {
    selectors.push(...THINKING_SEARCHABLE_SELECTORS)
  }
  if (opts.includeTools) {
    selectors.push(...TOOL_AND_STEP_SEARCHABLE_SELECTORS)
  }
  return selectors.join(', ')
}

/**
 * Finds all non-overlapping case-insensitive literal occurrences of `rawQuery`
 * across a contiguous sequence of text segments (e.g. inline spans inside a paragraph
 * or syntax-highlighted tokens inside a code line), mapping each hit back to exact
 * `(startNode, startOffset) -> (endNode, endOffset)` coordinates.
 */
export function findCrossSegmentTextMatches<TNode>(
  segments: ReadonlyArray<{ node: TNode; text: string }>,
  rawQuery: string,
  maxMatches = MAX_CHAT_SEARCH_HIGHLIGHT_RANGES
): CrossSegmentTextMatch<TNode>[] {
  const needle = rawQuery.trim().toLowerCase()
  if (!needle || segments.length === 0 || maxMatches <= 0) return []

  const mapped: TextRunSegment<TNode>[] = []
  let combined = ''
  for (const seg of segments) {
    if (!seg.text) continue
    const start = combined.length
    combined += seg.text
    mapped.push({ node: seg.node, start, end: combined.length })
  }
  if (!combined || mapped.length === 0) return []

  const haystack = combined.toLowerCase()
  const needleLen = needle.length
  const results: CrossSegmentTextMatch<TNode>[] = []

  let searchFrom = 0
  let segCursor = 0

  while (searchFrom <= haystack.length - needleLen && results.length < maxMatches) {
    const matchStart = haystack.indexOf(needle, searchFrom)
    if (matchStart === -1) break
    const matchEnd = matchStart + needleLen

    while (segCursor < mapped.length && mapped[segCursor]!.end <= matchStart) {
      segCursor++
    }
    const startSeg = mapped[segCursor]
    if (!startSeg) break

    let endCursor = segCursor
    while (endCursor < mapped.length && mapped[endCursor]!.end < matchEnd) {
      endCursor++
    }
    const endSeg = mapped[endCursor]
    if (!endSeg) break

    results.push({
      startNode: startSeg.node,
      startOffset: matchStart - startSeg.start,
      endNode: endSeg.node,
      endOffset: matchEnd - endSeg.start
    })

    searchFrom = matchEnd
  }

  return results
}

/**
 * Pure step planner for in-session search navigation (Enter / Shift+Enter):
 * steps through individual keyword occurrences within the active message first,
 * and seamlessly advances (or wraps) across matched messages when reaching the edge.
 */
export function resolveChatSearchStep(input: {
  activeMessageIndex: number
  totalMatchedMessages: number
  activeOccurrenceIndex: number
  activeMessageOccurrenceCount: number
  direction: 1 | -1
}): ChatSearchStepDecision {
  const {
    activeMessageIndex,
    totalMatchedMessages,
    activeOccurrenceIndex,
    activeMessageOccurrenceCount,
    direction
  } = input

  if (!Number.isFinite(totalMatchedMessages) || totalMatchedMessages <= 0) {
    return { kind: 'noop', nextMessageIndex: -1, nextOccurrenceTarget: 'first' }
  }

  const msgCount = Math.floor(totalMatchedMessages)
  const validMsgIdx =
    Number.isFinite(activeMessageIndex) && activeMessageIndex >= 0 && activeMessageIndex < msgCount
      ? Math.floor(activeMessageIndex)
      : -1

  if (validMsgIdx === -1) {
    return {
      kind: 'change-message',
      nextMessageIndex: direction === 1 ? 0 : msgCount - 1,
      nextOccurrenceTarget: direction === 1 ? 'first' : 'last'
    }
  }

  const occCount =
    Number.isFinite(activeMessageOccurrenceCount) && activeMessageOccurrenceCount > 0
      ? Math.floor(activeMessageOccurrenceCount)
      : 0

  if (occCount > 1) {
    const curOcc =
      Number.isFinite(activeOccurrenceIndex) &&
      activeOccurrenceIndex >= 0 &&
      activeOccurrenceIndex < occCount
        ? Math.floor(activeOccurrenceIndex)
        : 0

    if (direction === 1 && curOcc + 1 < occCount) {
      return {
        kind: 'within-message',
        nextMessageIndex: validMsgIdx,
        nextOccurrenceTarget: curOcc + 1
      }
    }
    if (direction === -1 && curOcc > 0) {
      return {
        kind: 'within-message',
        nextMessageIndex: validMsgIdx,
        nextOccurrenceTarget: curOcc - 1
      }
    }
    if (msgCount === 1) {
      return {
        kind: 'within-message',
        nextMessageIndex: validMsgIdx,
        nextOccurrenceTarget: direction === 1 ? 0 : occCount - 1
      }
    }
  }

  const nextMsgIdx = (validMsgIdx + direction + msgCount) % msgCount
  return {
    kind: 'change-message',
    nextMessageIndex: nextMsgIdx,
    nextOccurrenceTarget: direction === 1 ? 'first' : 'last'
  }
}

function isHiddenForSearch(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true
  const mermaidSource = el.closest('.md-mermaid-source')
  if (mermaidSource) {
    const block = mermaidSource.closest('.md-mermaid-block')
    if (block && block.getAttribute('data-mermaid-view') === 'diagram') {
      return true
    }
  }
  return false
}

function findBlockBoundaryAncestor(node: Text, root: Element): Element {
  let cur: Element | null = node.parentElement
  while (cur && cur !== root) {
    if (BLOCK_BOUNDARY_TAGS.has(cur.tagName)) {
      return cur
    }
    cur = cur.parentElement
  }
  return root
}

/**
 * Splits text nodes under `root` into contiguous inline runs separated by block
 * boundaries or `<br>` elements, then returns exact DOM `Range` objects for every match.
 */
export function findMatchRangesInRoot(
  root: Element,
  rawQuery: string,
  maxRanges = MAX_CHAT_SEARCH_HIGHLIGHT_RANGES,
  visitedTextNodes?: Set<Text>
): Range[] {
  const needle = rawQuery.trim()
  if (!needle || maxRanges <= 0 || isHiddenForSearch(root)) return []

  const doc = root.ownerDocument
  if (!doc) return []

  const runs: Array<Array<{ node: Text; text: string }>> = []
  let currentRun: Array<{ node: Text; text: string }> = []
  let currentBlock: Element | null = null

  const flushRun = () => {
    if (currentRun.length > 0) {
      runs.push(currentRun)
      currentRun = []
    }
  }

  const walker = doc.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
  )

  let node = walker.nextNode()
  while (node) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element
      if (el.tagName === 'BR' || BLOCK_BOUNDARY_TAGS.has(el.tagName)) {
        flushRun()
        currentBlock = null
      }
      node = walker.nextNode()
      continue
    }

    const textNode = node as Text
    const text = textNode.nodeValue
    if (!text || (visitedTextNodes && visitedTextNodes.has(textNode))) {
      node = walker.nextNode()
      continue
    }

    const parent = textNode.parentElement
    if (
      !parent ||
      parent.closest(EXCLUDED_ANCESTOR_SELECTOR) !== null ||
      isHiddenForSearch(parent)
    ) {
      node = walker.nextNode()
      continue
    }

    visitedTextNodes?.add(textNode)
    const block = findBlockBoundaryAncestor(textNode, root)
    if (currentBlock !== null && block !== currentBlock) {
      flushRun()
    }
    currentBlock = block
    currentRun.push({ node: textNode, text })
    node = walker.nextNode()
  }
  flushRun()

  const ranges: Range[] = []
  for (const run of runs) {
    if (ranges.length >= maxRanges) break
    const remaining = maxRanges - ranges.length
    const matches = findCrossSegmentTextMatches(run, needle, remaining)
    for (const m of matches) {
      try {
        const range = doc.createRange()
        range.setStart(m.startNode, m.startOffset)
        range.setEnd(m.endNode, m.endOffset)
        ranges.push(range)
      } catch {
        // Ignore stale or detached node boundary errors
      }
    }
  }

  return ranges
}

function collectRangesForElement(
  container: Element,
  selector: string,
  query: string,
  maxRanges: number,
  visitedTextNodes: Set<Text>
): Range[] {
  if (maxRanges <= 0) return []
  const roots = container.querySelectorAll(selector)
  const ranges: Range[] = []
  for (let i = 0; i < roots.length; i++) {
    if (ranges.length >= maxRanges) break
    const root = roots[i]!
    const hitRanges = findMatchRangesInRoot(
      root,
      query,
      maxRanges - ranges.length,
      visitedTextNodes
    )
    for (const r of hitRanges) {
      ranges.push(r)
    }
  }
  return ranges
}

/**
 * Collects exact keyword match `Range` objects across mounted chat messages,
 * prioritizing the active matched message so its occurrences are never truncated
 * by the global range cap.
 */
export function collectChatSearchHighlightRanges(
  container: HTMLElement,
  opts: ChatSearchHighlightOptions
): ChatSearchHighlightCollection {
  const query = opts.query.trim()
  if (!query) {
    return {
      otherRanges: [],
      activeRange: null,
      activeMessageRangeCount: 0,
      resolvedActiveOccurrenceIndex: -1
    }
  }

  const maxTotal = Math.max(1, opts.maxTotalRanges ?? MAX_CHAT_SEARCH_HIGHLIGHT_RANGES)
  const selector = getSearchableRootSelectors({
    includeThinking: opts.includeThinking,
    includeTools: opts.includeTools
  })

  const visitedTextNodes = new Set<Text>()
  let activeMessageEl: Element | null = null
  let activeMessageRanges: Range[] = []

  if (opts.activeMessageId) {
    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(opts.activeMessageId)
        : opts.activeMessageId.replace(/["\\]/g, '\\$&')
    activeMessageEl = container.querySelector(`[data-msg-id="${escapedId}"]`)
    if (activeMessageEl) {
      activeMessageRanges = collectRangesForElement(
        activeMessageEl,
        selector,
        query,
        maxTotal,
        visitedTextNodes
      )
    }
  }

  const activeCount = activeMessageRanges.length
  const resolvedActiveIdx =
    activeCount > 0
      ? Math.min(Math.max(0, Math.floor(opts.activeOccurrenceIndex)), activeCount - 1)
      : -1
  const activeRange = resolvedActiveIdx >= 0 ? activeMessageRanges[resolvedActiveIdx] ?? null : null

  const otherRanges: Range[] = []
  for (let i = 0; i < activeMessageRanges.length; i++) {
    if (i !== resolvedActiveIdx) {
      otherRanges.push(activeMessageRanges[i]!)
    }
  }

  const remainingBudget = maxTotal - activeMessageRanges.length
  if (remainingBudget > 0) {
    const allRoots = container.querySelectorAll(selector)
    let added = 0
    for (let i = 0; i < allRoots.length; i++) {
      if (added >= remainingBudget) break
      const root = allRoots[i]!
      if (activeMessageEl && activeMessageEl.contains(root)) continue
      const hitRanges = findMatchRangesInRoot(
        root,
        query,
        remainingBudget - added,
        visitedTextNodes
      )
      for (const r of hitRanges) {
        otherRanges.push(r)
        added++
      }
    }
  }

  return {
    otherRanges,
    activeRange,
    activeMessageRangeCount: activeCount,
    resolvedActiveOccurrenceIndex: resolvedActiveIdx
  }
}

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void
  delete(name: string): boolean
}

function getCssHighlightRegistry(): HighlightRegistryLike | null {
  if (typeof CSS === 'undefined') return null
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights
  return registry && typeof registry.set === 'function' && typeof registry.delete === 'function'
    ? registry
    : null
}

function createCssHighlight(ranges: readonly Range[]): unknown | null {
  const HighlightCtor = (
    globalThis as unknown as { Highlight?: new (...ranges: AbstractRange[]) => unknown }
  ).Highlight
  if (typeof HighlightCtor !== 'function') return null
  return new HighlightCtor(...ranges)
}

/**
 * Applies CSS Custom Highlights for all non-active matches and the single active match.
 * Returns `false` when the runtime does not support the CSS Custom Highlight API.
 */
export function applyChatSearchHighlights(
  otherRanges: readonly Range[],
  activeRange: Range | null
): boolean {
  const registry = getCssHighlightRegistry()
  if (!registry) return false

  if (otherRanges.length > 0) {
    const matchHighlight = createCssHighlight(otherRanges)
    if (matchHighlight) {
      registry.set(CHAT_SEARCH_MATCH_HIGHLIGHT_NAME, matchHighlight)
    }
  } else {
    registry.delete(CHAT_SEARCH_MATCH_HIGHLIGHT_NAME)
  }

  if (activeRange) {
    const activeHighlight = createCssHighlight([activeRange])
    if (activeHighlight) {
      registry.set(CHAT_SEARCH_ACTIVE_HIGHLIGHT_NAME, activeHighlight)
    }
  } else {
    registry.delete(CHAT_SEARCH_ACTIVE_HIGHLIGHT_NAME)
  }

  return true
}

/**
 * Clears all chat search CSS Custom Highlights.
 */
export function clearChatSearchHighlights(): void {
  const registry = getCssHighlightRegistry()
  if (!registry) return
  registry.delete(CHAT_SEARCH_MATCH_HIGHLIGHT_NAME)
  registry.delete(CHAT_SEARCH_ACTIVE_HIGHLIGHT_NAME)
}

/**
 * If a matched range lies inside a collapsed long code block (`.md-code-block.is-collapsed`),
 * expands that code block (triggering the existing collapse toggle button so React state stays
 * in sync) and returns `true`.
 */
export function expandCollapsedCodeBlockForRange(range: Range): boolean {
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement
  const collapsedBlock = startEl?.closest('.md-code-block.is-collapsible.is-collapsed')
  if (!collapsedBlock) return false

  const toggleBtn = collapsedBlock.querySelector<HTMLButtonElement>(
    'button[data-toggle-code-collapse="1"]'
  )
  if (toggleBtn) {
    toggleBtn.click()
    return true
  }

  collapsedBlock.classList.remove('is-collapsed')
  return true
}

function isScrollableOverflow(value: string | undefined): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay'
}

/**
 * Scrolls `scrollContainer` (and any intermediate nested scrollable ancestors such as expanded
 * long user messages `.msg-user-content.is-expanded` or scrollable `<pre>` blocks) so the exact
 * matched keyword `range` sits clearly in view (centered slightly above vertical midpoint so it
 * is never obscured by the bottom composer).
 */
export function scrollSearchRangeIntoView(
  scrollContainer: HTMLElement,
  range: Range,
  opts?: { forceCenter?: boolean }
): boolean {
  const initialRect = range.getBoundingClientRect()
  if (initialRect.width === 0 && initialRect.height === 0) return false

  const forceCenter = opts?.forceCenter ?? true

  // 1. Scroll any intermediate vertically/horizontally scrollable ancestors before scrolling the outer viewport
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement
  let ancestor: HTMLElement | null = startEl
  while (ancestor && ancestor !== scrollContainer) {
    const computed =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(ancestor)
        : null
    const canScrollY =
      ancestor.scrollHeight > ancestor.clientHeight + 4 &&
      (isScrollableOverflow(computed?.overflowY) || ancestor.scrollTop > 0)
    const canScrollX =
      ancestor.scrollWidth > ancestor.clientWidth + 4 &&
      (isScrollableOverflow(computed?.overflowX) ||
        ancestor.tagName === 'PRE' ||
        ancestor.scrollLeft > 0)

    if (canScrollY || canScrollX) {
      const curRect = range.getBoundingClientRect()
      const ancRect = ancestor.getBoundingClientRect()
      if (canScrollY && ancRect.height > 0) {
        const innerMargin = Math.min(40, ancRect.height * 0.2)
        const visibleY =
          curRect.top >= ancRect.top + innerMargin && curRect.bottom <= ancRect.bottom - innerMargin
        if (forceCenter || !visibleY) {
          const offsetY = ancestor.scrollTop + (curRect.top - ancRect.top)
          const desiredY = Math.max(0, offsetY - ancestor.clientHeight * 0.42 + curRect.height / 2)
          const maxY = Math.max(0, ancestor.scrollHeight - ancestor.clientHeight)
          ancestor.scrollTop = Math.min(desiredY, maxY)
        }
      }
      if (canScrollX && ancRect.width > 0) {
        if (curRect.left < ancRect.left + 16 || curRect.right > ancRect.right - 16) {
          const targetLeft = Math.max(
            0,
            ancestor.scrollLeft + (curRect.left - ancRect.left) - ancestor.clientWidth * 0.35
          )
          ancestor.scrollLeft = Math.min(
            targetLeft,
            Math.max(0, ancestor.scrollWidth - ancestor.clientWidth)
          )
        }
      }
    }
    ancestor = ancestor.parentElement
  }

  // 2. Re-measure after nested scroll adjustments and scroll the primary chat container
  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return false

  const containerRect = scrollContainer.getBoundingClientRect()
  if (containerRect.height <= 0) return false

  const margin = Math.min(72, containerRect.height * 0.18)
  const isComfortablyVisible =
    rect.top >= containerRect.top + margin && rect.bottom <= containerRect.bottom - margin

  if (forceCenter || !isComfortablyVisible) {
    const offsetInContainer = scrollContainer.scrollTop + (rect.top - containerRect.top)
    const desiredTop = Math.max(
      0,
      offsetInContainer - scrollContainer.clientHeight * 0.42 + rect.height / 2
    )
    const maxTop = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight)
    scrollContainer.scrollTop = Math.min(desiredTop, maxTop)
  }

  return true
}
