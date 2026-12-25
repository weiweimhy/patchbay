import { afterEach, describe, expect, it } from 'vitest'
import {
  applyChatSearchHighlights,
  CHAT_SEARCH_ACTIVE_HIGHLIGHT_NAME,
  CHAT_SEARCH_MATCH_HIGHLIGHT_NAME,
  clearChatSearchHighlights,
  findCrossSegmentTextMatches,
  getSearchableRootSelectors,
  resolveChatSearchStep
} from '@renderer/utils/chatSearchHighlight'

describe('chatSearchHighlight', () => {
  afterEach(() => {
    clearChatSearchHighlights()
    delete (globalThis as { CSS?: unknown }).CSS
    delete (globalThis as { Highlight?: unknown }).Highlight
  })

  it('matches case-insensitively across inline segments and maps exact node offsets', () => {
    const segA = { node: 'n1', text: 'Hello ' }
    const segB = { node: 'n2', text: 'Patch' }
    const segC = { node: 'n3', text: 'Bay and patchbay!' }

    const hits = findCrossSegmentTextMatches([segA, segB, segC], 'patchbay')
    expect(hits).toEqual([
      {
        startNode: 'n2',
        startOffset: 0,
        endNode: 'n3',
        endOffset: 3
      },
      {
        startNode: 'n3',
        startOffset: 8,
        endNode: 'n3',
        endOffset: 16
      }
    ])
  })

  it('respects maxMatches and ignores empty queries or empty segments', () => {
    expect(findCrossSegmentTextMatches([{ node: 'n1', text: 'abc' }], '   ')).toEqual([])
    expect(findCrossSegmentTextMatches([], 'abc')).toEqual([])

    const hits = findCrossSegmentTextMatches(
      [
        { node: 'n1', text: '' },
        { node: 'n2', text: 'foo foo foo' }
      ],
      'foo',
      2
    )
    expect(hits).toHaveLength(2)
    expect(hits[0]).toEqual({ startNode: 'n2', startOffset: 0, endNode: 'n2', endOffset: 3 })
    expect(hits[1]).toEqual({ startNode: 'n2', startOffset: 4, endNode: 'n2', endOffset: 7 })
  })

  it('builds scoped selectors matching includeThinking and includeTools toggles', () => {
    const baseOnly = getSearchableRootSelectors({ includeThinking: false, includeTools: false })
    expect(baseOnly).toContain('.md-body')
    expect(baseOnly).not.toContain('.thinking-pre')
    expect(baseOnly).not.toContain('.tool-call-output')

    const withAll = getSearchableRootSelectors({ includeThinking: true, includeTools: true })
    expect(withAll).toContain('.thinking-pre')
    expect(withAll).toContain('.tool-call-output')
    expect(withAll).toContain('.agent-step-title')
  })

  it('steps through occurrences within the active message before advancing to adjacent messages', () => {
    // Within a multi-hit message going forward
    expect(
      resolveChatSearchStep({
        activeMessageIndex: 0,
        totalMatchedMessages: 2,
        activeOccurrenceIndex: 0,
        activeMessageOccurrenceCount: 3,
        direction: 1
      })
    ).toEqual({
      kind: 'within-message',
      nextMessageIndex: 0,
      nextOccurrenceTarget: 1
    })

    // At the last hit of message 0 -> advances to first hit of message 1
    expect(
      resolveChatSearchStep({
        activeMessageIndex: 0,
        totalMatchedMessages: 2,
        activeOccurrenceIndex: 2,
        activeMessageOccurrenceCount: 3,
        direction: 1
      })
    ).toEqual({
      kind: 'change-message',
      nextMessageIndex: 1,
      nextOccurrenceTarget: 'first'
    })

    // At the first hit of message 1 going backward -> jumps to last hit of message 0
    expect(
      resolveChatSearchStep({
        activeMessageIndex: 1,
        totalMatchedMessages: 2,
        activeOccurrenceIndex: 0,
        activeMessageOccurrenceCount: 2,
        direction: -1
      })
    ).toEqual({
      kind: 'change-message',
      nextMessageIndex: 0,
      nextOccurrenceTarget: 'last'
    })

    // Single matched message with multiple occurrences wraps smoothly inside that message
    expect(
      resolveChatSearchStep({
        activeMessageIndex: 0,
        totalMatchedMessages: 1,
        activeOccurrenceIndex: 2,
        activeMessageOccurrenceCount: 3,
        direction: 1
      })
    ).toEqual({
      kind: 'within-message',
      nextMessageIndex: 0,
      nextOccurrenceTarget: 0
    })
    expect(
      resolveChatSearchStep({
        activeMessageIndex: 0,
        totalMatchedMessages: 1,
        activeOccurrenceIndex: 0,
        activeMessageOccurrenceCount: 3,
        direction: -1
      })
    ).toEqual({
      kind: 'within-message',
      nextMessageIndex: 0,
      nextOccurrenceTarget: 2
    })

    // Empty search results
    expect(
      resolveChatSearchStep({
        activeMessageIndex: -1,
        totalMatchedMessages: 0,
        activeOccurrenceIndex: 0,
        activeMessageOccurrenceCount: 0,
        direction: 1
      })
    ).toEqual({
      kind: 'noop',
      nextMessageIndex: -1,
      nextOccurrenceTarget: 'first'
    })
  })

  it('registers and clears CSS Custom Highlights cleanly', () => {
    const store = new Map<string, unknown>()
    class MockHighlight {
      ranges: unknown[]
      constructor(...ranges: unknown[]) {
        this.ranges = ranges
      }
    }
    ;(globalThis as { CSS?: unknown }).CSS = { highlights: store }
    ;(globalThis as { Highlight?: unknown }).Highlight = MockHighlight

    const r1 = { id: 1 } as unknown as Range
    const r2 = { id: 2 } as unknown as Range
    const rActive = { id: 3 } as unknown as Range

    expect(applyChatSearchHighlights([r1, r2], rActive)).toBe(true)
    expect((store.get(CHAT_SEARCH_MATCH_HIGHLIGHT_NAME) as MockHighlight).ranges).toEqual([r1, r2])
    expect((store.get(CHAT_SEARCH_ACTIVE_HIGHLIGHT_NAME) as MockHighlight).ranges).toEqual([
      rActive
    ])

    // When only active range exists, non-active highlight entry is removed
    expect(applyChatSearchHighlights([], rActive)).toBe(true)
    expect(store.has(CHAT_SEARCH_MATCH_HIGHLIGHT_NAME)).toBe(false)
    expect(store.has(CHAT_SEARCH_ACTIVE_HIGHLIGHT_NAME)).toBe(true)

    clearChatSearchHighlights()
    expect(store.size).toBe(0)
  })

  it('handles matches spanning three or more syntax-highlighted segments without overlapping', () => {
    const hits = findCrossSegmentTextMatches(
      [
        { node: 't1', text: 'const ' },
        { node: 't2', text: 'my' },
        { node: 't3', text: 'Search' },
        { node: 't4', text: 'Key = "mySearchKey"' }
      ],
      'mysearchkey'
    )
    expect(hits).toEqual([
      {
        startNode: 't2',
        startOffset: 0,
        endNode: 't4',
        endOffset: 3
      },
      {
        startNode: 't4',
        startOffset: 7,
        endNode: 't4',
        endOffset: 18
      }
    ])
  })
})
