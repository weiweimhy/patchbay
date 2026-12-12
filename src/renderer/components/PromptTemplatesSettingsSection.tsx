import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  FileText,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import {
  createPromptTemplateId,
  MAX_PROMPT_TEMPLATE_CONTENT_LENGTH,
  MAX_PROMPT_TEMPLATE_DESC_LENGTH,
  MAX_PROMPT_TEMPLATE_TRIGGER_LENGTH,
  MAX_PROMPT_TEMPLATES,
  normalizePromptTemplateTrigger,
  SAMPLE_PROMPT_TEMPLATES,
  validatePromptTemplateInput,
  type PromptTemplate
} from '@shared/promptTemplates'
import { copyToClipboard } from '../utils/clipboard'

export interface PromptTemplatesSettingsSectionProps {
  templates: readonly PromptTemplate[]
  onChange: (next: PromptTemplate[]) => void
  readOnly: boolean
  sectionClassName: string
  /**
   * Registers a flush callback so SettingsModal's bottom Save button can automatically
   * validate & commit an open template editor without losing unsaved edits.
   * Returns:
   * - `{ ok: true, templates }` when no editor is open or editor committed cleanly
   * - `{ ok: false, error }` when the open editor has invalid fields
   */
  onRegisterFlush?: (
    fn: (() => { ok: true; templates: PromptTemplate[] } | { ok: false; error: string }) | null
  ) => void
  /** Notifies SettingsModal when an open editor has typed content not yet committed to list. */
  onEditorDirtyChange?: (dirty: boolean) => void
}

interface EditorState {
  mode: 'create' | 'edit'
  editingId: string | null
  trigger: string
  description: string
  content: string
}

export const PromptTemplatesSettingsSection: React.FC<PromptTemplatesSettingsSectionProps> = ({
  templates,
  onChange,
  readOnly,
  sectionClassName,
  onRegisterFlush,
  onEditorDirtyChange
}) => {
  const [filter, setFilter] = useState('')
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())

  const triggerInputRef = useRef<HTMLInputElement | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const editorHasUnsavedInput = useMemo(() => {
    if (!editor) return false
    if (editor.mode === 'create') {
      return Boolean(
        editor.trigger.trim() || editor.description.trim() || editor.content.trim()
      )
    }
    const existing = templates.find((t) => t.id === editor.editingId)
    if (!existing) return true
    return (
      normalizePromptTemplateTrigger(editor.trigger) !==
        normalizePromptTemplateTrigger(existing.trigger) ||
      editor.description.trim() !== existing.description.trim() ||
      editor.content.replace(/\r\n/g, '\n') !== existing.content.replace(/\r\n/g, '\n')
    )
  }, [editor, templates])

  useEffect(() => {
    onEditorDirtyChange?.(editorHasUnsavedInput)
  }, [editorHasUnsavedInput, onEditorDirtyChange])

  useEffect(() => {
    return () => {
      onEditorDirtyChange?.(false)
    }
  }, [onEditorDirtyChange])

  const liveValidation = useMemo(() => {
    if (!editor) return null
    if (!editor.trigger.trim() && !editor.content.trim()) return null
    return validatePromptTemplateInput(
      {
        trigger: editor.trigger,
        description: editor.description,
        content: editor.content
      },
      templates,
      editor.editingId
    )
  }, [editor, templates])

  const commitEditor = useCallback(():
    | { ok: true; templates: PromptTemplate[] }
    | { ok: false; error: string } => {
    if (!editor) {
      return { ok: true, templates: [...templates] }
    }
    // If user opened "create" editor and left everything blank, treat as benign cancel on Save
    if (
      editor.mode === 'create' &&
      !editor.trigger.trim() &&
      !editor.description.trim() &&
      !editor.content.trim()
    ) {
      setEditor(null)
      setFormError(null)
      return { ok: true, templates: [...templates] }
    }

    const check = validatePromptTemplateInput(
      {
        trigger: editor.trigger,
        description: editor.description,
        content: editor.content
      },
      templates,
      editor.editingId
    )
    if (!check.valid) {
      const msg = check.error ?? '模板配置无效'
      setFormError(msg)
      return { ok: false, error: msg }
    }

    const now = Date.now()
    const normalizedContent = editor.content.replace(/\r\n/g, '\n')
    const normalizedDesc = editor.description.trim()
    let nextList: PromptTemplate[]

    if (editor.mode === 'edit' && editor.editingId) {
      nextList = templates.map((tpl) =>
        tpl.id === editor.editingId
          ? {
              ...tpl,
              trigger: check.normalizedTrigger,
              description: normalizedDesc,
              content: normalizedContent,
              updatedAt: now
            }
          : tpl
      )
    } else {
      if (templates.length >= MAX_PROMPT_TEMPLATES) {
        const msg = `快捷提示词模板最多支持 ${MAX_PROMPT_TEMPLATES} 条`
        setFormError(msg)
        return { ok: false, error: msg }
      }
      nextList = [
        ...templates,
        {
          id: createPromptTemplateId(),
          trigger: check.normalizedTrigger,
          description: normalizedDesc,
          content: normalizedContent,
          updatedAt: now
        }
      ]
    }

    onChange(nextList)
    setEditor(null)
    setFormError(null)
    return { ok: true, templates: nextList }
  }, [editor, templates, onChange])

  useEffect(() => {
    onRegisterFlush?.(commitEditor)
    return () => {
      onRegisterFlush?.(null)
    }
  }, [commitEditor, onRegisterFlush])

  const openCreateEditor = () => {
    if (readOnly) return
    setFormError(null)
    setEditor({
      mode: 'create',
      editingId: null,
      trigger: '',
      description: '',
      content: ''
    })
    window.requestAnimationFrame(() => triggerInputRef.current?.focus())
  }

  const openEditEditor = (tpl: PromptTemplate) => {
    if (readOnly) return
    setFormError(null)
    setEditor({
      mode: 'edit',
      editingId: tpl.id,
      trigger: tpl.trigger,
      description: tpl.description,
      content: tpl.content
    })
    window.requestAnimationFrame(() => triggerInputRef.current?.focus())
  }

  const handleDelete = (id: string) => {
    if (readOnly) return
    onChange(templates.filter((t) => t.id !== id))
    if (editor?.editingId === id) {
      setEditor(null)
      setFormError(null)
    }
  }

  const handleMove = (index: number, delta: -1 | 1) => {
    if (readOnly) return
    const target = index + delta
    if (target < 0 || target >= templates.length) return
    const next = [...templates]
    const [moved] = next.splice(index, 1)
    if (!moved) return
    next.splice(target, 0, moved)
    onChange(next)
  }

  const handleCopyContent = async (tpl: PromptTemplate) => {
    const ok = await copyToClipboard(tpl.content)
    if (!ok) return
    setCopiedId(tpl.id)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopiedId(null)
    }, 1800)
  }

  const missingSamples = useMemo(() => {
    const existingTriggers = new Set(
      templates.map((t) => normalizePromptTemplateTrigger(t.trigger))
    )
    return SAMPLE_PROMPT_TEMPLATES.filter((s) => !existingTriggers.has(s.trigger))
  }, [templates])

  const handleInsertSamples = () => {
    if (readOnly || missingSamples.length === 0) return
    const now = Date.now()
    const additions: PromptTemplate[] = missingSamples.map((sample, idx) => ({
      id: createPromptTemplateId(),
      trigger: sample.trigger,
      description: sample.description,
      content: sample.content,
      updatedAt: now + idx
    }))
    onChange([...templates, ...additions].slice(0, MAX_PROMPT_TEMPLATES))
  }

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const normalizedFilter = filter.trim().toLowerCase()
  const visibleTemplates = useMemo(() => {
    if (!normalizedFilter) return templates
    return templates.filter((tpl) => {
      const haystack = `/${tpl.trigger} ${tpl.trigger} ${tpl.description} ${tpl.content}`.toLowerCase()
      return haystack.includes(normalizedFilter)
    })
  }, [templates, normalizedFilter])

  const normalizedTriggerPreview = editor
    ? normalizePromptTemplateTrigger(editor.trigger)
    : ''

  return (
    <div
      className={sectionClassName}
      data-settings-section="section-prompt-templates"
    >
      <div className="settings-section-head">
        <div>
          <h3 className="settings-section-title">
            <FileText
              size={14}
              style={{ verticalAlign: '-2px', marginRight: 6, color: 'var(--accent)' }}
            />
            全局快捷提示词模板
          </h3>
          <p className="settings-section-desc">
            配置常用长提示词的短词触发器（如 <code>/rvd</code> → Diff 守门、<code>/push</code> → 提交推送）。在会话或首页输入框可直接点工具栏「模板」或按 <code>Ctrl+/</code> 按用途速查插入（支持 <code>Shift+Enter</code> 连续叠加），也可输入 <code>/短词</code> 或 <code>/中文说明</code> 展开；列表排序即默认展示顺序，全局跨项目与双引擎通用。
          </p>
        </div>
        {!readOnly && (
          <div className="settings-prompt-head-actions">
            {missingSamples.length > 0 && (
              <button
                type="button"
                className="ghost"
                title="快速添加常用示例模板（/push 与 /rvd），添加后可自由编辑或删除"
                onClick={handleInsertSamples}
              >
                <Sparkles size={12} />
                填入示例
              </button>
            )}
            <button
              type="button"
              className="primary"
              disabled={templates.length >= MAX_PROMPT_TEMPLATES}
              onClick={openCreateEditor}
            >
              <Plus size={13} />
              新建模板
            </button>
          </div>
        )}
      </div>

      <div className="settings-prompt-toolbar">
        <div className="settings-shortcut-filter-wrap">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            className="settings-shortcut-filter-input"
            placeholder="筛选快捷提示词（按触发词、说明或正文关键词）..."
            aria-label="筛选快捷提示词"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              aria-label="清空模板筛选"
              onClick={() => setFilter('')}
            >
              <X size={11} />
            </button>
          )}
        </div>
        <span className="settings-prompt-count">
          共 {templates.length} / {MAX_PROMPT_TEMPLATES} 条
        </span>
      </div>

      {editor && !readOnly && (
        <div className="settings-prompt-editor-card" role="region" aria-label="编辑快捷提示词模板">
          <div className="settings-prompt-editor-head">
            <span className="settings-prompt-editor-title">
              {editor.mode === 'edit' ? '编辑快捷提示词模板' : '新建快捷提示词模板'}
            </span>
            {normalizedTriggerPreview && (
              <span className="settings-prompt-trigger-preview">
                输入 <code>/{normalizedTriggerPreview}</code> 触发
              </span>
            )}
          </div>

          <div className="settings-prompt-editor-grid">
            <label className="settings-prompt-field">
              <span className="settings-prompt-field-label">
                触发短词 <span className="settings-required">*</span>
              </span>
              <div className="settings-prompt-trigger-input-wrap">
                <span className="settings-prompt-slash-prefix" aria-hidden="true">
                  /
                </span>
                <input
                  ref={triggerInputRef}
                  type="text"
                  maxLength={MAX_PROMPT_TEMPLATE_TRIGGER_LENGTH + 2}
                  placeholder="例如 rvd、push、cr"
                  aria-label="触发短词"
                  value={editor.trigger}
                  onChange={(e) => {
                    setFormError(null)
                    setEditor((prev) =>
                      prev ? { ...prev, trigger: e.target.value.replace(/^\/+/, '') } : prev
                    )
                  }}
                />
              </div>
              <span className="settings-prompt-field-hint">
                不含空格或斜杠，不区分大小写
              </span>
            </label>

            <label className="settings-prompt-field">
              <span className="settings-prompt-field-label">简短说明</span>
              <input
                type="text"
                maxLength={MAX_PROMPT_TEMPLATE_DESC_LENGTH}
                placeholder="例如 Diff 守门、提交推送（也支持在 / 菜单中按说明搜索）"
                aria-label="简短说明"
                value={editor.description}
                onChange={(e) => {
                  setFormError(null)
                  setEditor((prev) => (prev ? { ...prev, description: e.target.value } : prev))
                }}
              />
              <span className="settings-prompt-field-hint">
                可选，显示在补全列表的短词右侧
              </span>
            </label>
          </div>

          <label className="settings-prompt-field">
            <div className="settings-prompt-field-label-row">
              <span className="settings-prompt-field-label">
                提示词内容 <span className="settings-required">*</span>
              </span>
              <span className="settings-prompt-char-count">
                {editor.content.length} / {MAX_PROMPT_TEMPLATE_CONTENT_LENGTH} 字
              </span>
            </div>
            <textarea
              className="settings-prompt-textarea"
              rows={5}
              maxLength={MAX_PROMPT_TEMPLATE_CONTENT_LENGTH}
              placeholder="输入选中 /触发词 后自动填入输入框的完整提示词（支持多行）..."
              aria-label="提示词内容"
              value={editor.content}
              onChange={(e) => {
                setFormError(null)
                setEditor((prev) => (prev ? { ...prev, content: e.target.value } : prev))
              }}
            />
          </label>

          {formError && (
            <div className="settings-prompt-feedback is-error" role="alert">
              <AlertTriangle size={13} />
              <span>{formError}</span>
            </div>
          )}

          {!formError && liveValidation?.warning && (
            <div className="settings-prompt-feedback is-warn" role="status">
              <AlertTriangle size={13} />
              <span>{liveValidation.warning}</span>
            </div>
          )}

          <div className="settings-prompt-editor-actions">
            <span className="settings-prompt-editor-tip">
              确认后点击底部「保存设置」生效（直接点「保存设置」也会自动提交本表单）
            </span>
            <div className="settings-prompt-editor-btns">
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setEditor(null)
                  setFormError(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  commitEditor()
                }}
              >
                <Check size={13} />
                {editor.mode === 'edit' ? '更新到列表' : '添加到列表'}
              </button>
            </div>
          </div>
        </div>
      )}

      <fieldset className="settings-fieldset" disabled={readOnly}>
        {templates.length === 0 ? (
          <div className="settings-prompt-empty">
            <FileText size={22} className="settings-prompt-empty-icon" />
            <div className="settings-prompt-empty-title">还没有配置全局快捷提示词</div>
            <div className="settings-prompt-empty-desc">
              把反复发送的长提示词（如代码审查清单、提交推送、规范约束）配成短词；在任意对话输入框打 <code>/短词</code> 就能一键填入，告别遗忘与来回复制。
            </div>
            {!readOnly && (
              <div className="settings-prompt-empty-actions">
                <button type="button" className="primary" onClick={openCreateEditor}>
                  <Plus size={13} />
                  新建第一个模板
                </button>
                <button type="button" className="ghost" onClick={handleInsertSamples}>
                  <Sparkles size={13} />
                  填入示例（/push、/rvd）
                </button>
              </div>
            )}
          </div>
        ) : visibleTemplates.length === 0 ? (
          <div className="settings-prompt-empty compact">
            <div className="settings-prompt-empty-desc">
              没有匹配 “{filter.trim()}” 的快捷提示词模板
            </div>
          </div>
        ) : (
          <div className="settings-prompt-list">
            {visibleTemplates.map((tpl) => {
              const realIdx = templates.findIndex((t) => t.id === tpl.id)
              const isEditingThis = editor?.mode === 'edit' && editor.editingId === tpl.id
              const isExpanded = expandedIds.has(tpl.id)
              const lineCount = tpl.content.split('\n').length
              const isLong = lineCount > 3 || tpl.content.length > 180

              return (
                <div
                  key={tpl.id}
                  className={`settings-prompt-item${isEditingThis ? ' is-editing' : ''}`}
                >
                  <div className="settings-prompt-item-head">
                    <div className="settings-prompt-item-identity">
                      <code className="settings-prompt-trigger-badge">/{tpl.trigger}</code>
                      {tpl.description && (
                        <span className="settings-prompt-item-desc">{tpl.description}</span>
                      )}
                    </div>
                    <div className="settings-prompt-item-actions">
                      {!normalizedFilter && !readOnly && (
                        <>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title="上移（靠前显示）"
                            aria-label={`上移 /${tpl.trigger}`}
                            disabled={realIdx <= 0}
                            onClick={() => handleMove(realIdx, -1)}
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title="下移"
                            aria-label={`下移 /${tpl.trigger}`}
                            disabled={realIdx < 0 || realIdx >= templates.length - 1}
                            onClick={() => handleMove(realIdx, 1)}
                          >
                            <ArrowDown size={12} />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        title={copiedId === tpl.id ? '已复制提示词内容' : '复制提示词内容'}
                        aria-label={`复制 /${tpl.trigger} 的提示词内容`}
                        onClick={() => void handleCopyContent(tpl)}
                      >
                        {copiedId === tpl.id ? <Check size={12} /> : <Copy size={12} />}
                      </button>
                      {!readOnly && (
                        <>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title="编辑模板"
                            aria-label={`编辑 /${tpl.trigger}`}
                            onClick={() => openEditEditor(tpl)}
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm danger"
                            title="删除模板"
                            aria-label={`删除 /${tpl.trigger}`}
                            onClick={() => handleDelete(tpl.id)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  <div
                    className={`settings-prompt-item-content${isExpanded ? ' is-expanded' : ''}`}
                    onClick={() => {
                      if (isLong) toggleExpand(tpl.id)
                    }}
                    title={isLong ? (isExpanded ? '点击收起' : '点击展开完整内容') : undefined}
                  >
                    {tpl.content}
                  </div>
                  {isLong && (
                    <button
                      type="button"
                      className="settings-prompt-expand-btn"
                      onClick={() => toggleExpand(tpl.id)}
                    >
                      {isExpanded ? '收起内容' : `展开完整内容（${lineCount} 行 · ${tpl.content.length} 字）`}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </fieldset>
    </div>
  )
}
