import React from 'react'
import { AlertTriangle, Copy, Loader2, Pencil, RefreshCw, Save, X } from 'lucide-react'
import { ORPHANED_WORKTREE_ERROR_MESSAGE, type QuickEditDraft } from '../../stores/quickEditDrafts'
import type { QuickEditCapability } from './useQuickEditController'

export interface QuickEditHeaderControlsProps {
  capability: QuickEditCapability
  draft: QuickEditDraft | undefined
  isEditing: boolean
  isDirty: boolean
  isSaving: boolean
  hasConflict: boolean
  isOrphanedWorktree: boolean
  canSave: boolean
  saveDisabledReason: string | null
  onEnterEdit: () => void
  onSave: () => void
  onRequestExitEdit: () => void
}

/**
 * Inline Quick Edit entry & active-session action buttons for ReadOnlyCodePreview's subbar.
 */
export const QuickEditHeaderControls: React.FC<QuickEditHeaderControlsProps> = ({
  capability,
  draft,
  isEditing,
  isDirty,
  isSaving,
  hasConflict,
  isOrphanedWorktree,
  canSave,
  saveDisabledReason,
  onEnterEdit,
  onSave,
  onRequestExitEdit
}) => {
  if (!capability.visible) return null

  if (!isEditing) {
    return (
      <button
        type="button"
        className="ghost quick-edit-enter-btn"
        disabled={!capability.allowed}
        title={
          capability.allowed
            ? '进入快速编辑模式（显式保存，不自动落盘）'
            : capability.disabledReason ?? '当前文件不支持快速编辑'
        }
        aria-label="编辑文件"
        onClick={onEnterEdit}
      >
        <Pencil size={12} />
        <span>编辑</span>
      </button>
    )
  }

  let statusClass = 'is-clean'
  let statusText = '编辑中'
  if (isSaving) {
    statusClass = 'is-saving'
    statusText = '保存中...'
  } else if (isOrphanedWorktree) {
    statusClass = 'is-danger'
    statusText = 'Worktree 已删除'
  } else if (hasConflict) {
    statusClass = 'is-danger'
    statusText = '磁盘冲突'
  } else if (draft?.status === 'error') {
    statusClass = 'is-danger'
    statusText = '保存失败'
  } else if (isDirty) {
    statusClass = 'is-dirty'
    statusText = '● 未保存'
  }

  return (
    <div className="quick-edit-controls" role="group" aria-label="快速编辑操作">
      <span className={`quick-edit-status-pill ${statusClass}`} aria-live="polite">
        {isSaving && <Loader2 size={11} className="spin" aria-hidden="true" />}
        <span>{statusText}</span>
      </span>
      <button
        type="button"
        className="primary quick-edit-save-btn"
        disabled={!canSave}
        title={canSave ? '保存修改到磁盘 (Ctrl+S)' : saveDisabledReason ?? '当前无法保存'}
        onClick={onSave}
      >
        {isSaving ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
        <span>保存</span>
      </button>
      <button
        type="button"
        className="ghost quick-edit-exit-btn"
        disabled={isSaving}
        title={
          isDirty
            ? '退出编辑模式（存在未保存修改将提示确认 · Esc）'
            : '退出编辑模式返回只读预览 (Esc)'
        }
        onClick={onRequestExitEdit}
      >
        <X size={12} />
        <span>退出编辑</span>
      </button>
    </div>
  )
}

export interface QuickEditStatusBannersProps {
  draft: QuickEditDraft | undefined
  isEditing: boolean
  isSaving: boolean
  onCopyDraft: () => void
  onReloadFromDisk: () => void
  onRetrySave: () => void
  onRequestExitEdit: () => void
}

/**
 * Non-intrusive top banners for Quick Edit conflict, external disk change,
 * orphaned worktree, and indeterminate/failed write recovery.
 */
export const QuickEditStatusBanners: React.FC<QuickEditStatusBannersProps> = ({
  draft,
  isEditing,
  isSaving,
  onCopyDraft,
  onReloadFromDisk,
  onRetrySave,
  onRequestExitEdit
}) => {
  if (!isEditing || !draft) return null

  if (draft.orphanedWorktree) {
    return (
      <div className="quick-edit-banner is-danger" role="alert">
        <span className="quick-edit-banner-text">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{draft.errorMessage ?? ORPHANED_WORKTREE_ERROR_MESSAGE}</span>
        </span>
        <div className="quick-edit-banner-actions">
          <button type="button" className="ghost" onClick={onCopyDraft}>
            <Copy size={12} />
            <span>复制草稿</span>
          </button>
          <button type="button" className="ghost" onClick={onRequestExitEdit}>
            <X size={12} />
            <span>放弃并退出</span>
          </button>
        </div>
      </div>
    )
  }

  if (draft.status === 'conflict' || draft.externalDiskChanged) {
    const isConflict = draft.status === 'conflict'
    return (
      <div
        className={`quick-edit-banner ${isConflict ? 'is-danger' : 'is-warn'}`}
        role={isConflict ? 'alert' : 'status'}
      >
        <span className="quick-edit-banner-text">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {isConflict
              ? '保存被拒绝：磁盘文件已被外部修改，已保留您的草稿。请先复制草稿或重新加载磁盘版本。'
              : '检测到磁盘文件已变化，当前未保存草稿已受保护未被覆盖。'}
          </span>
        </span>
        <div className="quick-edit-banner-actions">
          <button type="button" className="ghost" onClick={onCopyDraft}>
            <Copy size={12} />
            <span>复制草稿</span>
          </button>
          <button type="button" className="ghost" disabled={isSaving} onClick={onReloadFromDisk}>
            <RefreshCw size={12} />
            <span>重新加载磁盘版本</span>
          </button>
        </div>
      </div>
    )
  }

  if (draft.status === 'error' && draft.errorMessage) {
    const isIndeterminate = draft.errorCode === 'WRITE_INDETERMINATE'
    return (
      <div className="quick-edit-banner is-danger" role="alert">
        <span className="quick-edit-banner-text">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {isIndeterminate
              ? `写入状态无法确认，已保留草稿，请核验磁盘文件：${draft.errorMessage}`
              : draft.errorMessage}
          </span>
        </span>
        <div className="quick-edit-banner-actions">
          <button type="button" className="ghost" onClick={onCopyDraft}>
            <Copy size={12} />
            <span>复制草稿</span>
          </button>
          {isIndeterminate ? (
            <button type="button" className="ghost" disabled={isSaving} onClick={onReloadFromDisk}>
              <RefreshCw size={12} />
              <span>重新加载磁盘版本</span>
            </button>
          ) : (
            draft.dirty && (
              <button type="button" className="ghost" disabled={isSaving} onClick={onRetrySave}>
                <Save size={12} />
                <span>重试保存</span>
              </button>
            )
          )}
        </div>
      </div>
    )
  }

  return null
}
