import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { python } from '@codemirror/lang-python'

export function normalizeDocNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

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

/**
 * Shared Obsidian CodeMirror 6 theme for both inline Diff and read-only code preview.
 * Aligns selection, activeLineGutter, panels, and 3px gutter change bars to Obsidian tokens.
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
      backgroundColor: 'rgba(255, 255, 255, 0.03)'
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(255, 255, 255, 0.05)',
      color: 'var(--text-1)'
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgba(79, 140, 255, 0.26)'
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
    }
  },
  { dark: true }
)
