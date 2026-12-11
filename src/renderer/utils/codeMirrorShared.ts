import { StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { oneDark } from '@codemirror/theme-one-dark'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { python } from '@codemirror/lang-python'

export function normalizeDocNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function stripBomAndNormalizeNewlines(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text
  return withoutBom.replace(/\r\n?/g, '\n')
}

export interface TextSearchMatch {
  from: number
  to: number
  line: number
}

export interface ReadOnlySearchDecorationsPayload {
  matches: readonly TextSearchMatch[]
  activeIndex: number
}

export const MAX_READONLY_SEARCH_MATCHES = 5000

/**
 * Parses `:line` jump syntax (or bare integer when `allowBareNumber` is true).
 * Returns a 1-based line number clamped to `[1, Math.max(1, totalLines)]`, or `null` if not a line jump.
 */
export function parseLineJumpInput(
  rawInput: string,
  totalLines: number,
  allowBareNumber = false
): number | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  const pattern = allowBareNumber ? /^:?\s*(\d+)$/ : /^:\s*(\d+)$/
  const matched = pattern.exec(trimmed)
  if (!matched) return null
  const parsed = Number.parseInt(matched[1], 10)
  if (!Number.isFinite(parsed)) return null
  const safeTotal = Math.max(1, Math.floor(totalLines || 1))
  return Math.min(Math.max(1, parsed), safeTotal)
}

/**
 * Finds non-overlapping literal occurrences of `query` in `docText` with 1-based line numbers.
 */
export function findTextMatchesInDoc(
  docText: string,
  query: string,
  opts?: { caseSensitive?: boolean; maxMatches?: number }
): TextSearchMatch[] {
  if (!query || !docText) return []
  const caseSensitive = Boolean(opts?.caseSensitive)
  const maxMatches = Math.max(1, Math.floor(opts?.maxMatches ?? MAX_READONLY_SEARCH_MATCHES))
  const haystack = caseSensitive ? docText : docText.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  const needleLen = needle.length
  if (needleLen === 0) return []

  const matches: TextSearchMatch[] = []
  let searchFrom = 0
  let currentLine = 1
  let lineScanPos = 0

  while (searchFrom <= haystack.length - needleLen && matches.length < maxMatches) {
    const idx = haystack.indexOf(needle, searchFrom)
    if (idx === -1) break
    while (lineScanPos < idx) {
      const ch = docText.charCodeAt(lineScanPos)
      if (ch === 10 || (ch === 13 && docText.charCodeAt(lineScanPos + 1) !== 10)) {
        currentLine++
      }
      lineScanPos++
    }
    matches.push({
      from: idx,
      to: idx + needleLen,
      line: currentLine
    })
    searchFrom = idx + needleLen
  }

  return matches
}

/**
 * Circularly advances match index for Enter (next) / Shift+Enter (prev).
 */
export function stepMatchIndex(
  currentIndex: number,
  totalMatches: number,
  direction: 'prev' | 'next'
): number {
  const count = Math.floor(totalMatches)
  if (!Number.isFinite(count) || count <= 0) return -1
  if (direction === 'next') {
    if (currentIndex < 0 || currentIndex >= count - 1) return 0
    return currentIndex + 1
  }
  if (currentIndex <= 0 || currentIndex >= count) return count - 1
  return currentIndex - 1
}

/**
 * Returns the 1-based line number of the first visible line in a CodeMirror 6 EditorView.
 */
export function getFirstVisibleLineNumber(view: EditorView | null): number {
  if (!view || view.state.doc.lines === 0) return 1
  try {
    const scrollTop = Math.max(0, view.scrollDOM.scrollTop)
    const block = view.lineBlockAtHeight(scrollTop)
    return Math.max(1, view.state.doc.lineAt(block.from).number)
  } catch {
    return 1
  }
}

export const setReadOnlySearchHighlightsEffect =
  StateEffect.define<ReadOnlySearchDecorationsPayload>()

export const readOnlySearchHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes)
    for (const effect of tr.effects) {
      if (effect.is(setReadOnlySearchHighlightsEffect)) {
        const { matches, activeIndex } = effect.value
        const docLen = tr.state.doc.length
        if (!matches.length || docLen === 0) {
          next = Decoration.none
        } else {
          const ranges = []
          for (let i = 0; i < matches.length; i++) {
            const m = matches[i]
            const from = Math.max(0, Math.min(m.from, docLen))
            const to = Math.max(from, Math.min(m.to, docLen))
            if (to <= from) continue
            const cls =
              i === activeIndex
                ? 'cm-ro-find-match cm-ro-find-match-active'
                : 'cm-ro-find-match'
            ranges.push(Decoration.mark({ class: cls }).range(from, to))
          }
          next = ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none
        }
      }
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field)
})

export function languageExtensionFor(relPath: string): Extension {
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return javascript({ typescript: true, jsx: true })
  }
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return javascript({ jsx: true })
  }
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return json()
  if (lower.endsWith('.md') || lower.endsWith('.mdx') || lower.endsWith('.markdown')) return markdown()
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.less')) return css()
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.xml') || lower.endsWith('.svg')) {
    return html()
  }
  if (lower.endsWith('.py') || lower.endsWith('.pyw')) return python()
  return []
}

const lightHighlightExtension: Extension = [
  EditorView.theme(
    {
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'var(--text-0)'
      }
    },
    { dark: false }
  ),
  syntaxHighlighting(defaultHighlightStyle, {
    fallback: true
  })
]

interface ThemeDocumentLike {
  documentElement?: {
    dataset?: Record<string, string | undefined>
  }
}

interface ThemeMutationObserverLike {
  observe(target: unknown, options: { attributes?: boolean; attributeFilter?: string[] }): void
  disconnect(): void
}

interface ThemeGlobalLike {
  document?: ThemeDocumentLike
  MutationObserver?: new (callback: () => void) => ThemeMutationObserverLike
}

export function getCurrentDomTheme(): 'dark' | 'light' {
  const doc = (globalThis as unknown as ThemeGlobalLike).document
  return doc?.documentElement?.dataset?.theme === 'light' ? 'light' : 'dark'
}

export function editorColorThemeFor(theme: 'dark' | 'light'): Extension {
  return theme === 'light' ? lightHighlightExtension : oneDark
}

export function observeDomTheme(onChange: (theme: 'dark' | 'light') => void): () => void {
  const g = globalThis as unknown as ThemeGlobalLike
  const root = g.document?.documentElement
  const ObserverCtor = g.MutationObserver
  if (!root || typeof ObserverCtor !== 'function') {
    return () => {}
  }
  let last = getCurrentDomTheme()
  const observer = new ObserverCtor(() => {
    const next = getCurrentDomTheme()
    if (next !== last) {
      last = next
      onChange(next)
    }
  })
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['data-theme']
  })
  return () => observer.disconnect()
}

/**
 * Shared Obsidian/Light CodeMirror 6 theme for both inline Diff and read-only code preview.
 * Aligns selection, activeLineGutter, panels, and 3px gutter change bars to CSS theme tokens.
 */
export const obsidianEditorTheme: Extension = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: 'var(--bg-1)',
      color: 'var(--text-0)',
      fontFamily: 'var(--mono)',
      fontSize: '12.5px'
    },
    '.cm-scroller': {
      fontFamily: 'var(--mono)',
      lineHeight: '1.55',
      overflow: 'auto'
    },
    '.cm-content': {
      padding: '8px 0',
      minWidth: '100%'
    },
    '.cm-gutters': {
      backgroundColor: 'var(--bg-0)',
      color: 'var(--text-2)',
      borderRight: '1px solid var(--border-subtle)',
      userSelect: 'none'
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 10px 0 8px',
      minWidth: '42px',
      cursor: 'context-menu'
    },
    '.cm-activeLine': {
      backgroundColor: 'var(--cm-active-line, rgba(255, 255, 255, 0.03))'
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'var(--cm-active-gutter, rgba(255, 255, 255, 0.05))',
      color: 'var(--text-1)'
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'var(--cm-selection-bg, rgba(79, 140, 255, 0.26))'
    },
    '.cm-panels': {
      backgroundColor: 'var(--bg-0)',
      color: 'var(--text-0)',
      borderColor: 'var(--border)'
    },
    '.cm-panels.cm-panels-top': {
      borderBottom: '1px solid var(--border)'
    },
    '.cm-panels.cm-panels-bottom': {
      borderTop: '1px solid var(--border)'
    },
    '.cm-tooltip': {
      backgroundColor: 'var(--bg-2)',
      border: '1px solid var(--border-strong)',
      color: 'var(--text-0)'
    },
    '.cm-changeGutter': {
      width: '4px',
      paddingLeft: '0'
    },
    '.cm-changedLineGutter': {
      backgroundColor: 'transparent',
      borderLeft: '3px solid var(--green)'
    },
    '.cm-deletedLineGutter': {
      backgroundColor: 'transparent',
      borderLeft: '3px solid var(--red)'
    },
    '.cm-inlineChangedLineGutter': {
      backgroundColor: 'transparent',
      borderLeft: '3px solid var(--accent)'
    },
    '.cm-line.cm-hunk-focus-line': {
      backgroundColor: 'rgba(79, 140, 255, 0.2)'
    },
    '.cm-line.cm-preview-highlight': {
      backgroundColor: 'rgba(79, 140, 255, 0.18)'
    },
    '.cm-line.cm-preview-pulse': {
      animation: 'previewLinePulse 1.2s ease-out'
    },
    '.cm-ro-find-match': {
      backgroundColor: 'rgba(245, 184, 77, 0.26)',
      borderRadius: '2px'
    },
    '.cm-ro-find-match-active': {
      backgroundColor: 'rgba(79, 140, 255, 0.45)',
      outline: '1px solid var(--accent)',
      borderRadius: '2px'
    },
    '.cm-collapsedLines': {
      backgroundColor: 'var(--bg-0)',
      color: 'var(--text-2)',
      borderTop: '1px dashed var(--border)',
      borderBottom: '1px dashed var(--border)',
      padding: '2px 12px',
      fontSize: '11px',
      cursor: 'pointer'
    }
  }
)
