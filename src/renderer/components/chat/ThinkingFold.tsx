import React, { memo, useEffect, useMemo, useState } from 'react'
import { Brain, ChevronRight } from 'lucide-react'
import {
  extractThinkingPreview,
  formatCompactCharCount
} from '../../utils/chatProcessSummary'

export interface ThinkingFoldProps {
  thinking: string
  isActivelyThinking?: boolean
  defaultOpen?: boolean
  open?: boolean
  onToggle?: () => void
}

export const ThinkingFold: React.FC<ThinkingFoldProps> = memo(
  ({ thinking, isActivelyThinking = false, defaultOpen = false, open, onToggle }) => {
    const [localOpen, setLocalOpen] = useState(defaultOpen)
    useEffect(() => {
      if (defaultOpen) setLocalOpen(true)
    }, [defaultOpen])
    const isControlled = open !== undefined && onToggle !== undefined
    const isOpen = isControlled ? open : localOpen
    const handleToggle = isControlled ? onToggle : () => setLocalOpen((v) => !v)

    const preview = useMemo(() => extractThinkingPreview(thinking), [thinking])
    const label = isActivelyThinking ? '正在思考…' : '思考过程'

    return (
      <div className={`fold-box thinking-fold${isActivelyThinking ? ' is-active' : ''}${isOpen ? ' is-open' : ''}`}>
        <button
          type="button"
          className="fold-trigger"
          aria-expanded={isOpen}
          onClick={handleToggle}
        >
          <ChevronRight size={12} className={`fold-chevron${isOpen ? ' open' : ''}`} />
          <Brain
            size={13}
            style={{ color: isActivelyThinking ? 'var(--tone-purple-text)' : 'var(--purple)', flexShrink: 0 }}
          />
          <span className="fold-title">{label}</span>
          {!isOpen && preview && <span className="fold-preview ellipsis">{preview}</span>}
          <span className="fold-meta">{formatCompactCharCount(thinking.length)}</span>
        </button>
        {isOpen && <pre className="thinking-pre">{thinking}</pre>}
      </div>
    )
  }
)
