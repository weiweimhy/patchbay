import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FileText, Search, Settings2, X } from 'lucide-react'
import type { PromptTemplate } from '@shared/promptTemplates'
import {
  buildPromptTemplatePickerItems,
  insertPromptTemplateAtSelection,
  normalizeTextareaLineEndings,
  type ComposerActiveToken,
  type PromptTemplatePickerItem,
  type TextSelectionRange
} from '../utils/composerCompletionHelpers'

export function usePromptTemplatePicker(params: {
  value: string
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  isOpen: boolean
  activeSlashToken: Pick<ComposerActiveToken, 'start' | 'end'> | null
  openPicker: () => void
  closePicker: () => void
  onChange: (nextText: string) => void
  scheduleCaretRestore: (pos: number, expectedValue: string) => void
  onBeforeInsert?: () => void
}) {
  const {
    value,
    textareaRef,
    isOpen,
    activeSlashToken,
    openPicker,
    closePicker,
    onChange,
    scheduleCaretRestore,
    onBeforeInsert
  } = params

  const selectionSnapshotRef = useRef<{
    selection: TextSelectionRange
    activeSlashToken: Pick<ComposerActiveToken, 'start' | 'end'> | null
    hasInsertedInPicker: boolean
  } | null>(null)

  const restoreSelectionAndFocus = useCallback(() => {
    const saved = selectionSnapshotRef.current?.selection ?? null
    selectionSnapshotRef.current = null
    window.requestAnimationFrame(() => {
      const ta = textareaRef.current
      if (!ta) return
      ta.focus()
      if (saved) {
        const safeStart = Math.max(0, Math.min(saved.start, ta.value.length))
        const safeEnd = Math.max(safeStart, Math.min(saved.end, ta.value.length))
        ta.setSelectionRange(safeStart, safeEnd)
      }
    })
  }, [textareaRef])

  const clearSavedSelection = useCallback(() => {
    selectionSnapshotRef.current = null
  }, [])

  const closeTemplatesPopover = useCallback(() => {
    closePicker()
    restoreSelectionAndFocus()
  }, [closePicker, restoreSelectionAndFocus])

  const toggleTemplatesPopover = useCallback(() => {
    if (isOpen) {
      closeTemplatesPopover()
      return
    }
    const ta = textareaRef.current
    const normalizedLen = normalizeTextareaLineEndings(value).length
    const start = ta?.selectionStart ?? normalizedLen
    const end = ta?.selectionEnd ?? start
    selectionSnapshotRef.current = {
      selection: { start, end },
      activeSlashToken,
      hasInsertedInPicker: false
    }
    openPicker()
  }, [isOpen, closeTemplatesPopover, textareaRef, value, activeSlashToken, openPicker])

  const handlePickPromptTemplate = useCallback(
    (item: PromptTemplatePickerItem, options: { keepOpen: boolean }) => {
      const ta = textareaRef.current
      const snapshot = selectionSnapshotRef.current
      const fallbackPos = ta?.selectionStart ?? normalizeTextareaLineEndings(value).length
      const selection: TextSelectionRange = snapshot?.selection ?? {
        start: fallbackPos,
        end: ta?.selectionEnd ?? fallbackPos
      }
      const { nextText, nextCaret } = insertPromptTemplateAtSelection({
        text: value,
        selection,
        insertText: item.content,
        activeSlashToken: snapshot?.activeSlashToken ?? null,
        ensureSeparator: Boolean(snapshot?.hasInsertedInPicker)
      })
      onBeforeInsert?.()
      onChange(nextText)
      if (options.keepOpen) {
        selectionSnapshotRef.current = {
          selection: { start: nextCaret, end: nextCaret },
          activeSlashToken: null,
          hasInsertedInPicker: true
        }
      } else {
        selectionSnapshotRef.current = null
        closePicker()
        scheduleCaretRestore(nextCaret, nextText)
      }
    },
    [value, textareaRef, onBeforeInsert, onChange, closePicker, scheduleCaretRestore]
  )

  return {
    toggleTemplatesPopover,
    closeTemplatesPopover,
    handlePickPromptTemplate,
    restoreSelectionAndFocus,
    clearSavedSelection
  }
}

export interface PromptTemplatePickerPopoverProps {
  templates: readonly PromptTemplate[] | undefined
  onPickTemplate: (item: PromptTemplatePickerItem, options: { keepOpen: boolean }) => void
  onClose: () => void
  onManagePromptTemplates: () => void
}

export const PromptTemplatePickerPopover: React.FC<PromptTemplatePickerPopoverProps> = ({
  templates,
  onPickTemplate,
  onClose,
  onManagePromptTemplates
}) => {
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [chainedCount, setChainedCount] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const composingRef = useRef(false)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])

  const totalCount = useMemo(
    () => buildPromptTemplatePickerItems(templates, '').length,
    [templates]
  )
  const items = useMemo(
    () => buildPromptTemplatePickerItems(templates, query),
    [templates, query]
  )

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(raf)
  }, [])

  useEffect(() => {
    setSelectedIndex((prev) => {
      if (items.length === 0) return 0
      return Math.min(prev, items.length - 1)
    })
  }, [items.length])

  useEffect(() => {
    const el = itemRefs.current[selectedIndex]
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex, items.length])

  const pickItem = (item: PromptTemplatePickerItem, keepOpen: boolean) => {
    onPickTemplate(item, { keepOpen })
    if (keepOpen) {
      setChainedCount((c) => c + 1)
      setQuery('')
      setSelectedIndex(0)
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus()
      })
    }
  }

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '/') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (items.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((i) => (i + 1) % items.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((i) => (i - 1 + items.length) % items.length)
      return
    }
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      const target = items[selectedIndex] ?? items[0]
      if (target) pickItem(target, e.shiftKey)
      return
    }
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      const target = items[selectedIndex] ?? items[0]
      if (target) pickItem(target, e.shiftKey)
    }
  }

  return (
    <div
      className="composer-picker-popover composer-templates-popover"
      role="dialog"
      aria-label="快捷提示词模板选择器"
    >
      <div className="composer-skills-head">
        <div className="composer-skills-head-title">
          <FileText size={12} className="composer-templates-head-icon" />
          <span className="composer-picker-section-title" style={{ padding: 0 }}>
            快捷提示词
          </span>
          <span className="composer-skills-count">{totalCount}</span>
          {chainedCount > 0 && (
            <span className="composer-templates-chained-badge">已插入 {chainedCount} 项</span>
          )}
        </div>
        <div className="composer-skills-head-actions">
          <button
            type="button"
            className="composer-popup-manage-btn"
            title="前往设置页新增、编辑或调整模板顺序"
            onClick={onManagePromptTemplates}
          >
            <Settings2 size={11} />
            <span>管理</span>
          </button>
          <button
            type="button"
            className="composer-popup-refresh-btn"
            title="关闭 (Esc)"
            aria-label="关闭快捷提示词选择器"
            onClick={onClose}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {totalCount > 0 && (
        <div className="composer-picker-search">
          <Search size={12} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            placeholder="搜索用途、短词或正文关键词（如「审查」「提交」「lua」）…"
            aria-label="搜索快捷提示词模板"
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIndex(0)
            }}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            onKeyDown={handleSearchKeyDown}
          />
          {query && (
            <button
              type="button"
              className="composer-skills-search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('')
                setSelectedIndex(0)
                searchInputRef.current?.focus()
              }}
            >
              <X size={11} />
            </button>
          )}
        </div>
      )}

      {totalCount === 0 ? (
        <div className="composer-templates-empty">
          <p>还没有配置快捷提示词模板。</p>
          <button
            type="button"
            className="composer-popup-manage-btn"
            onClick={onManagePromptTemplates}
          >
            <Settings2 size={11} />
            <span>前往配置模板</span>
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="composer-collab-skills-empty">
          未找到匹配「{query.trim()}」的快捷提示词
        </div>
      ) : (
        <div
          className="composer-picker-list composer-templates-list"
          role="listbox"
          aria-label="快捷提示词列表"
        >
          {items.map((item, idx) => {
            const isActive = idx === selectedIndex
            return (
              <button
                key={item.id}
                ref={(el) => {
                  itemRefs.current[idx] = el
                }}
                type="button"
                role="option"
                aria-selected={isActive}
                title={item.tooltip}
                className={`composer-picker-option composer-template-option${
                  isActive ? ' is-highlighted' : ''
                }`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onMouseDown={(e) => {
                  // Prevent textarea/search focus flicker before selection completes
                  e.preventDefault()
                }}
                onClick={(e) => pickItem(item, e.shiftKey)}
              >
                <div className="composer-picker-option-main">
                  <div className="composer-picker-option-title composer-template-option-head">
                    <span className="composer-template-option-title ellipsis">{item.title}</span>
                    <span className="composer-popup-template-trigger">{item.command}</span>
                  </div>
                  <div className="composer-picker-option-desc composer-template-option-preview">
                    {item.preview}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}

      <div className="composer-picker-footer-hint">
        ↑↓ 选择 · ↵ 插入 · Shift+↵ 连续叠加 · Esc 关闭
      </div>
    </div>
  )
}
