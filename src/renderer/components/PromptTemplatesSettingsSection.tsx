import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Download,
  FileText,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import {
  buildPromptTemplatesExportFileName,
  createPromptTemplateId,
  MAX_PROMPT_TEMPLATE_CONTENT_LENGTH,
  MAX_PROMPT_TEMPLATE_DESC_LENGTH,
  MAX_PROMPT_TEMPLATE_TRIGGER_LENGTH,
  MAX_PROMPT_TEMPLATES,
  MAX_PROMPT_TEMPLATES_IMPORT_BYTES,
  normalizePromptTemplateTrigger,
  parsePromptTemplatesImportJson,
  planPromptTemplatesImport,
  SAMPLE_PROMPT_TEMPLATES,
  serializePromptTemplatesExport,
  validatePromptTemplateInput,
  type PromptTemplate,
  type PromptTemplatesImportMode,
  type PromptTemplatesImportParseResult
} from '@shared/promptTemplates'
import { confirmAction } from '../stores/dialogStore'
import { copyToClipboard } from '../utils/clipboard'
import { triggerBrowserBlobDownload } from '../utils/usageReportHelpers'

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

interface ImportDraftState {
  fileName: string
  parsed: Extract<PromptTemplatesImportParseResult, { ok: true }>
}

interface TransferFeedbackState {
  tone: 'success' | 'warn' | 'error'
  message: string
}

const IMPORT_PREVIEW_CHIP_LIMIT = 8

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
  const [importDraft, setImportDraft] = useState<ImportDraftState | null>(null)
  const [importMode, setImportMode] = useState<PromptTemplatesImportMode>('merge-skip')
  const [transferFeedback, setTransferFeedback] = useState<TransferFeedbackState | null>(null)

  const triggerInputRef = useRef<HTMLInputElement | null>(null)
  const importFileInputRef = useRef<HTMLInputElement | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const importReqSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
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
    setImportDraft(null)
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
    setImportDraft(null)
    setEditor({
      mode: 'edit',
      editingId: tpl.id,
      trigger: tpl.trigger,
      description: tpl.description,
      content: tpl.content
    })
    window.requestAnimationFrame(() => triggerInputRef.current?.focus())
  }

  const handleExport = async () => {
    if (templates.length === 0) return
    const fileName = buildPromptTemplatesExportFileName()
    const payloadJson = serializePromptTemplatesExport(templates)
    const unsubmittedSuffix = editorHasUnsavedInput
      ? '（当前编辑中尚未加入列表的内容未包含）'
      : ''

    const downloaded = triggerBrowserBlobDownload(
      fileName,
      payloadJson,
      'application/json;charset=utf-8'
    )
    if (downloaded) {
      setTransferFeedback({
        tone: 'success',
        message: `已导出 ${templates.length} 条快捷提示词（${fileName}）${unsubmittedSuffix}`
      })
      return
    }

    const copied = await copyToClipboard(payloadJson)
    if (!mountedRef.current) return
    if (copied) {
      setTransferFeedback({
        tone: 'warn',
        message: `已将 ${templates.length} 条快捷提示词 JSON 复制到剪贴板（当前环境文件下载不可用时的降级方案）${unsubmittedSuffix}`
      })
    } else {
      setTransferFeedback({
        tone: 'error',
        message: '导出失败：当前环境不支持文件下载且剪贴板写入受限。'
      })
    }
  }

  const handleTriggerImport = () => {
    if (readOnly) return
    setTransferFeedback(null)
    importFileInputRef.current?.click()
  }

  const handleImportFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // Reset input value so re-selecting the same file still fires onChange
    e.target.value = ''
    if (!file || readOnly) return

    const reqSeq = ++importReqSeqRef.current
    if (file.size > MAX_PROMPT_TEMPLATES_IMPORT_BYTES) {
      setTransferFeedback({
        tone: 'error',
        message: `导入文件过大（超过 ${Math.round(MAX_PROMPT_TEMPLATES_IMPORT_BYTES / (1024 * 1024))} MB 限制），请选择正确的快捷提示词 JSON 文件。`
      })
      return
    }

    try {
      const rawText = await file.text()
      if (!mountedRef.current || importReqSeqRef.current !== reqSeq) return
      const parsed = parsePromptTemplatesImportJson(rawText)
      if (!parsed.ok) {
        setImportDraft(null)
        setTransferFeedback({
          tone: 'error',
          message: `解析 ${file.name} 失败：${parsed.error}`
        })
        return
      }
      if (editorHasUnsavedInput) {
        const discardConfirmed = await confirmAction({
          title: '放弃正在编辑的模板？',
          message: '当前模板编辑器中有尚未加入列表的内容，继续预览导入文件将会关闭编辑器并丢弃未提交的编辑。',
          confirmLabel: '放弃并预览导入',
          cancelLabel: '继续编辑',
          tone: 'danger'
        })
        if (!mountedRef.current || importReqSeqRef.current !== reqSeq) return
        if (!discardConfirmed) return
      }
      setEditor(null)
      setFormError(null)
      setTransferFeedback(null)
      setImportMode('merge-skip')
      setImportDraft({
        fileName: file.name,
        parsed
      })
    } catch (err) {
      if (!mountedRef.current || importReqSeqRef.current !== reqSeq) return
      setImportDraft(null)
      setTransferFeedback({
        tone: 'error',
        message: `读取导入文件失败：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }

  const effectiveImportMode: PromptTemplatesImportMode =
    templates.length === 0 ? 'merge-skip' : importMode

  const importPlanPreview = useMemo(() => {
    if (!importDraft) return null
    let previewCounter = 0
    return planPromptTemplatesImport(
      templates,
      importDraft.parsed.templates,
      effectiveImportMode,
      {
        now: 0,
        createId: () => `pt_preview_${previewCounter++}`
      }
    )
  }, [importDraft, effectiveImportMode, templates])

  const importConflictTriggerSet = useMemo(() => {
    return new Set(importPlanPreview?.conflictTriggers ?? [])
  }, [importPlanPreview])

  const canConfirmImport = useMemo(() => {
    if (!importPlanPreview) return false
    if (effectiveImportMode === 'replace') return importPlanPreview.nextTemplates.length > 0
    return importPlanPreview.addedCount > 0 || importPlanPreview.overwrittenCount > 0
  }, [effectiveImportMode, importPlanPreview])

  const handleConfirmImport = () => {
    if (readOnly || !importDraft || !canConfirmImport) return
    const plan = planPromptTemplatesImport(
      templates,
      importDraft.parsed.templates,
      effectiveImportMode
    )
    onChange(plan.nextTemplates)
    setImportDraft(null)
    setEditor(null)
    setFormError(null)

    const summaryParts: string[] = []
    if (effectiveImportMode === 'replace') {
      summaryParts.push(`已替换为 ${plan.addedCount} 条模板`)
      if (plan.removedCount > 0) {
        summaryParts.push(`原有 ${plan.removedCount} 条已替换`)
      }
    } else {
      if (plan.addedCount > 0) summaryParts.push(`新增 ${plan.addedCount} 条`)
      if (plan.overwrittenCount > 0) summaryParts.push(`覆盖同名 ${plan.overwrittenCount} 条`)
      if (plan.skippedConflictCount > 0) summaryParts.push(`跳过同名 ${plan.skippedConflictCount} 条`)
    }
    if (plan.truncatedCount > 0) {
      summaryParts.push(`超出上限 ${MAX_PROMPT_TEMPLATES} 条已截断 ${plan.truncatedCount} 条`)
    }
    setTransferFeedback({
      tone: plan.truncatedCount > 0 ? 'warn' : 'success',
      message: `导入完成（${summaryParts.join(' · ')}），请点击底部「保存设置」生效。`
    })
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
        <div className="settings-prompt-head-actions">
          {!readOnly && (
            <>
              <input
                ref={importFileInputRef}
                type="file"
                accept=".json,application/json"
                aria-label="选择快捷提示词 JSON 导入文件"
                style={{ display: 'none' }}
                onChange={(e) => void handleImportFileChange(e)}
              />
              <button
                type="button"
                className="ghost"
                title="从 JSON 文件导入快捷提示词（支持本工具导出文件、settings.json 片段或模板数组）"
                onClick={handleTriggerImport}
              >
                <Upload size={12} />
                导入
              </button>
            </>
          )}
          <button
            type="button"
            className="ghost"
            disabled={templates.length === 0}
            title={
              templates.length === 0
                ? '暂无可导出的快捷提示词'
                : `将当前 ${templates.length} 条快捷提示词导出为 JSON 文件`
            }
            onClick={() => void handleExport()}
          >
            <Download size={12} />
            导出
          </button>
          {!readOnly && missingSamples.length > 0 && (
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
          {!readOnly && (
            <button
              type="button"
              className="primary"
              disabled={templates.length >= MAX_PROMPT_TEMPLATES}
              onClick={openCreateEditor}
            >
              <Plus size={13} />
              新建模板
            </button>
          )}
        </div>
      </div>

      {transferFeedback && (
        <div
          className={`settings-prompt-feedback settings-prompt-feedback-banner ${
            transferFeedback.tone === 'error'
              ? 'is-error'
              : transferFeedback.tone === 'warn'
                ? 'is-warn'
                : 'is-success'
          }`}
          role={transferFeedback.tone === 'error' ? 'alert' : 'status'}
        >
          <span className="settings-prompt-feedback-main">
            {transferFeedback.tone === 'success' ? (
              <Check size={13} />
            ) : (
              <AlertTriangle size={13} />
            )}
            <span>{transferFeedback.message}</span>
          </span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label="关闭导入导出提示"
            onClick={() => setTransferFeedback(null)}
          >
            <X size={11} />
          </button>
        </div>
      )}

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

      {importDraft && importPlanPreview && !readOnly && (
        <div
          className="settings-prompt-import-card"
          role="region"
          aria-label="预览并确认导入快捷提示词"
        >
          <div className="settings-prompt-editor-head">
            <span className="settings-prompt-editor-title">导入快捷提示词预览</span>
            <span className="settings-prompt-import-filename" title={importDraft.fileName}>
              {importDraft.fileName}
            </span>
          </div>

          <div className="settings-prompt-import-meta">
            <span>
              已解析有效模板 <strong>{importDraft.parsed.templates.length}</strong> 条
            </span>
            {importDraft.parsed.skippedInvalidCount > 0 && (
              <span>· 忽略无效格式 {importDraft.parsed.skippedInvalidCount} 条</span>
            )}
            {importDraft.parsed.skippedDuplicateInFileCount > 0 && (
              <span>· 忽略文件内重复触发词 {importDraft.parsed.skippedDuplicateInFileCount} 条</span>
            )}
            {importDraft.parsed.truncatedByMaxCount > 0 && (
              <span>· 超出单次上限忽略 {importDraft.parsed.truncatedByMaxCount} 条</span>
            )}
            {importDraft.parsed.truncatedFieldCount > 0 && (
              <span>· 超长说明/正文已截断 {importDraft.parsed.truncatedFieldCount} 条</span>
            )}
          </div>

          {templates.length > 0 && (
            <div
              className="settings-prompt-import-modes"
              role="radiogroup"
              aria-label="导入合并方式"
            >
              <button
                type="button"
                role="radio"
                aria-checked={importMode === 'merge-skip'}
                className={`settings-prompt-import-mode-btn${importMode === 'merge-skip' ? ' is-active' : ''}`}
                onClick={() => setImportMode('merge-skip')}
              >
                <span className="settings-prompt-import-mode-title">合并（跳过同名）</span>
                <span className="settings-prompt-import-mode-desc">保留现有模板，仅追加新触发词</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={importMode === 'merge-overwrite'}
                className={`settings-prompt-import-mode-btn${importMode === 'merge-overwrite' ? ' is-active' : ''}`}
                onClick={() => setImportMode('merge-overwrite')}
              >
                <span className="settings-prompt-import-mode-title">合并（覆盖同名）</span>
                <span className="settings-prompt-import-mode-desc">同名触发词用导入内容更新，保留顺序</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={importMode === 'replace'}
                className={`settings-prompt-import-mode-btn is-danger${importMode === 'replace' ? ' is-active' : ''}`}
                onClick={() => setImportMode('replace')}
              >
                <span className="settings-prompt-import-mode-title">替换全部</span>
                <span className="settings-prompt-import-mode-desc">清空现有 {templates.length} 条并完全替换</span>
              </button>
            </div>
          )}

          <div className="settings-prompt-import-summary">
            {effectiveImportMode === 'replace' ? (
              <span>
                将清空现有 <strong>{importPlanPreview.removedCount}</strong> 条，导入{' '}
                <strong>{importPlanPreview.addedCount}</strong> 条（导入后共{' '}
                <strong>{importPlanPreview.nextTemplates.length}</strong> 条）。
              </span>
            ) : (
              <span>
                预计新增 <strong>{importPlanPreview.addedCount}</strong> 条
                {importPlanPreview.overwrittenCount > 0 && (
                  <>
                    ，覆盖同名 <strong>{importPlanPreview.overwrittenCount}</strong> 条
                  </>
                )}
                {importPlanPreview.skippedConflictCount > 0 && (
                  <>
                    ，跳过同名 <strong>{importPlanPreview.skippedConflictCount}</strong> 条
                  </>
                )}
                （导入后共 <strong>{importPlanPreview.nextTemplates.length}</strong> 条）。
              </span>
            )}
          </div>

          {importPlanPreview.truncatedCount > 0 && (
            <div className="settings-prompt-feedback is-warn" role="status">
              <AlertTriangle size={13} />
              <span>
                列表最多支持 {MAX_PROMPT_TEMPLATES} 条，本次将截断末尾 {importPlanPreview.truncatedCount} 条。
              </span>
            </div>
          )}

          {!canConfirmImport && (
            <div className="settings-prompt-feedback is-warn" role="status">
              <AlertTriangle size={13} />
              <span>
                导入中的所有触发词均已存在，当前策略下不会产生变更；可切换为「合并（覆盖同名）」或「替换全部」。
              </span>
            </div>
          )}

          <div className="settings-prompt-import-preview-list" aria-label="待导入触发词预览">
            {importDraft.parsed.templates.slice(0, IMPORT_PREVIEW_CHIP_LIMIT).map((item) => {
              const isConflict = importConflictTriggerSet.has(item.trigger)
              return (
                <span
                  key={item.trigger}
                  className={`settings-prompt-import-preview-chip${isConflict ? ' is-conflict' : ''}`}
                >
                  <code>/{item.trigger}</code>
                  {item.description && (
                    <span className="settings-prompt-import-preview-desc">{item.description}</span>
                  )}
                  {isConflict && (
                    <span className="settings-prompt-import-conflict-tag">同名</span>
                  )}
                </span>
              )
            })}
            {importDraft.parsed.templates.length > IMPORT_PREVIEW_CHIP_LIMIT && (
              <span className="settings-prompt-import-more">
                等共 {importDraft.parsed.templates.length} 条
              </span>
            )}
          </div>

          <div className="settings-prompt-editor-actions">
            <span className="settings-prompt-editor-tip">
              确认导入后会更新到设置草稿，点击底部「保存设置」后落盘生效
            </span>
            <div className="settings-prompt-editor-btns">
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setImportDraft(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={!canConfirmImport}
                onClick={handleConfirmImport}
              >
                <Upload size={13} />
                确认导入
              </button>
            </div>
          </div>
        </div>
      )}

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
                <button type="button" className="ghost" onClick={handleTriggerImport}>
                  <Upload size={13} />
                  导入 JSON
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
