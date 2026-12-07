import React, { useEffect, useRef } from 'react'
import { ChevronDown, ChevronUp, CornerDownLeft, Search, X } from 'lucide-react'
import { parseLineJumpInput, type TextSearchMatch } from '../utils/codeMirrorShared'
import { pushModalEscape } from '../utils/modalEscapeStack'

export type CodeMirrorFindMode = 'find' | 'goto'

export interface CodeMirrorFindBarProps {
  open: boolean
  focusNonce: number
  mode: CodeMirrorFindMode
  query: string
  caseSensitive: boolean
  matches: readonly TextSearchMatch[]
  activeIndex: number
  totalLines: number
  onQueryChange: (next: string) => void
  onToggleCaseSensitive: () => void
  onStepMatch: (direction: 'prev' | 'next') => void
  onJumpToLine: (lineNumber: number) => void
  onClose: () => void
}

/**
 * Strictly read-only in-file search (Ctrl+F) & goto-line (Ctrl+G / :line) bar
 * shared by ReadOnlyCodePreview and CodeMirrorDiffView. Read-only navigation only.
 */
export const CodeMirrorFindBar: React.FC<CodeMirrorFindBarProps> = ({
  open,
  focusNonce,
  mode,
  query,
  caseSensitive,
  matches,
  activeIndex,
  totalLines,
  onQueryChange,
  onToggleCaseSensitive,
  onStepMatch,
  onJumpToLine,
  onClose
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const composingRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return
    return pushModalEscape(() => onCloseRef.current())
  }, [open])

  useEffect(() => {
    if (!open) return
    const rafId = window.requestAnimationFrame(() => {
      const input = inputRef.current
      if (!input) return
      input.focus()
      if (mode === 'goto' && input.value.startsWith(':')) {
        input.setSelectionRange(1, input.value.length)
      } else {
        input.select()
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [open, focusNonce, mode])

  if (!open) return null

  const jumpLine = parseLineJumpInput(query, totalLines, mode === 'goto')
  const isLineJump = jumpLine !== null
  const hasQuery = query.length > 0
  const totalMatches = matches.length

  let statusLabel = ''
  if (isLineJump) {
    statusLabel = `跳至 L${jumpLine}/${Math.max(1, totalLines)}`
  } else if (hasQuery) {
    statusLabel =
      totalMatches > 0
        ? `第 ${activeIndex >= 0 ? activeIndex + 1 : 1}/${totalMatches} 处`
        : '0/0 无匹配'
  }

  return (
    <div className="cm-find-bar" role="search" aria-label="文件内只读查找与跳行">
      <div className="cm-find-input-wrap">
        <Search size={12} className="cm-find-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="searchbox"
          className="cm-find-input"
          value={query}
          placeholder={mode === 'goto' ? '输入 :行号 跳转（如 :42）...' : '查找文本，或输入 :行号 跳转...'}
          aria-label={mode === 'goto' ? '跳转到行号' : '在文件中查找文本'}
          onChange={(e) => onQueryChange(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onKeyDown={(e) => {
            if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
              return
            }
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              if (isLineJump && jumpLine !== null) {
                onJumpToLine(jumpLine)
              } else if (totalMatches > 0) {
                onStepMatch(e.shiftKey ? 'prev' : 'next')
              }
            }
          }}
        />
        {statusLabel && (
          <span
            className={`cm-find-status ${
              !isLineJump && hasQuery && totalMatches === 0 ? 'is-empty' : ''
            }`}
            aria-live="polite"
          >
            {statusLabel}
          </span>
        )}
      </div>

      {!isLineJump && (
        <button
          type="button"
          className={`ghost cm-find-case-btn ${caseSensitive ? 'is-active' : ''}`}
          aria-pressed={caseSensitive}
          title="区分大小写"
          onClick={onToggleCaseSensitive}
        >
          Aa
        </button>
      )}

      {isLineJump && jumpLine !== null ? (
        <button
          type="button"
          className="primary cm-find-jump-btn"
          title={`跳转到第 ${jumpLine} 行 (Enter)`}
          onClick={() => onJumpToLine(jumpLine)}
        >
          <CornerDownLeft size={12} />
          跳转
        </button>
      ) : (
        <div className="cm-find-nav" role="group" aria-label="查找匹配导航">
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            disabled={totalMatches === 0}
            title="上一处匹配 (Shift+Enter)"
            aria-label="上一处匹配"
            onClick={() => onStepMatch('prev')}
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            disabled={totalMatches === 0}
            title="下一处匹配 (Enter)"
            aria-label="下一处匹配"
            onClick={() => onStepMatch('next')}
          >
            <ChevronDown size={13} />
          </button>
        </div>
      )}

      <button
        type="button"
        className="icon-btn icon-btn-sm"
        title="关闭查找 (Esc)"
        aria-label="关闭查找"
        onClick={onClose}
      >
        <X size={12} />
      </button>
    </div>
  )
}
