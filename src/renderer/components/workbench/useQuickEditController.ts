import { useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type {
  FileContentResult,
  FileEditBlockReason,
  WriteProjectFileResult
} from '@shared/types'
import { confirmAction, type ConfirmActionOptions } from '../../stores/dialogStore'
import {
  makeQuickEditScopeKey,
  ORPHANED_WORKTREE_ERROR_MESSAGE,
  type QuickEditDraft
} from '../../stores/quickEditDrafts'
import { pushToast } from '../../stores/toastStore'
import { useWorkbenchStore, type WorkbenchTab } from '../../stores/workbenchStore'
import { copyToClipboard } from '../../utils/clipboard'
import { normalizeDocNewlines } from '../../utils/codeMirrorShared'
import type {
  CsvPreviewViewMode,
  MarkdownPreviewViewMode
} from '../../utils/workbenchHelpers'

export interface QuickEditCapability {
  /** Whether the Quick Edit entry control should be rendered at all. */
  visible: boolean
  /** Whether entering Quick Edit is currently allowed for this file and window. */
  allowed: boolean
  /** Human-readable Chinese reason when `allowed` is `false`. */
  disabledReason: string | null
}

export interface QuickEditViewFlagsInput {
  isEditing: boolean
  isCsvFile: boolean
  csvViewMode: CsvPreviewViewMode
  isMarkdownFile: boolean
  markdownViewMode: MarkdownPreviewViewMode
  isSvgPreviewFile: boolean
  hasSvgImagePreview: boolean
  svgViewMode: 'preview' | 'source'
}

export interface QuickEditViewFlags {
  isShowingCsvTable: boolean
  isShowingMarkdownPreview: boolean
  isShowingSvgPreview: boolean
  isSourceView: boolean
  viewSwitchLocked: boolean
  effectiveCsvViewMode: CsvPreviewViewMode
  effectiveMarkdownViewMode: MarkdownPreviewViewMode
  effectiveSvgViewMode: 'preview' | 'source'
}

export interface QuickEditShortcutInput {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
  defaultPrevented?: boolean
  /** Blocking modal check for Ctrl+S / Ctrl+F / Ctrl+G (excludes own find bar). */
  hasBlockingModalForCommand: boolean
  /** Blocking modal check for Escape (includes own find bar and any popovers/dialogs). */
  hasBlockingModalForEscape: boolean
  inPreviewRoot: boolean
  isSourceView: boolean
  isEditing: boolean
  findOpen: boolean
}

export type QuickEditShortcutAction = 'save' | 'find' | 'goto' | 'exit-edit' | null

export interface UseQuickEditControllerParams {
  projectId: string
  worktreePath: string | null
  file: FileContentResult
  tab: WorkbenchTab
  isDetachedWindow: boolean
  isRemote: boolean
  canQuickEditRemote?: boolean
  onAfterSave?: (file: FileContentResult, changed: boolean) => void
}

export interface QuickEditController {
  scopeKey: string
  capability: QuickEditCapability
  draft: QuickEditDraft | undefined
  isEditing: boolean
  isDirty: boolean
  isSaving: boolean
  hasConflict: boolean
  hasExternalDiskChanged: boolean
  isOrphanedWorktree: boolean
  canSave: boolean
  saveDisabledReason: string | null
  activeText: string
  handleEnterEdit: () => boolean
  handleDraftTextChange: (nextText: string) => void
  handleSave: () => Promise<WriteProjectFileResult | null>
  handleRequestExitEdit: () => Promise<boolean>
  handleCopyDraft: () => Promise<boolean>
  handleReloadFromDisk: () => Promise<boolean>
}

export function formatQuickEditBlockReason(reason?: FileEditBlockReason | null): string {
  switch (reason) {
    case 'external':
      return '工作区外文件仅支持只读预览'
    case 'outside-project':
      return '文件位于项目根目录外，禁止快速编辑'
    case 'sensitive':
      return '安全策略禁止快速编辑敏感凭证或 VCS 元数据文件'
    case 'symlink':
      return '安全策略禁止通过符号链接或目录联接写入文件'
    case 'hardlink':
      return '安全策略禁止编辑多硬链接文件，请改用外部 IDE'
    case 'not-regular-file':
      return '仅普通文件支持快速编辑'
    case 'binary':
      return '二进制文件不支持文本快速编辑'
    case 'truncated':
      return '文件超过预览截断上限，请改用外部 IDE 编辑'
    case 'too-large':
      return '文件超过 1 MiB 快速编辑上限，请改用外部 IDE 编辑'
    case 'unsupported-encoding':
      return '仅支持 UTF-8 / UTF-8 BOM 编码文件的快速编辑'
    case 'mixed-eol':
      return '检测到混合换行符或旧式 CR 换行，为防破坏行尾已禁止快速编辑'
    case 'read-only':
      return '文件无写入权限或为只读'
    default:
      return '当前文件不支持快速编辑'
  }
}

/**
 * Resolves whether the current preview surface can show/enter Quick Edit.
 * Enforces G-P14-03 (Detached secondary window & Remote clients are strictly read-only)
 * and external-file read-only boundary.
 */
export function resolveQuickEditCapability(input: {
  isDetachedWindow?: boolean
  isRemote?: boolean
  canQuickEditRemote?: boolean
  isExternal?: boolean
  file: Pick<FileContentResult, 'editability' | 'sha256' | 'isBinary' | 'truncated' | 'isExternal'>
}): QuickEditCapability {
  if (input.isDetachedWindow) {
    return {
      visible: false,
      allowed: false,
      disabledReason: '独立审阅副窗仅支持只读预览，请在主窗口进行快速编辑'
    }
  }
  if (input.isRemote && !input.canQuickEditRemote) {
    return {
      visible: false,
      allowed: false,
      disabledReason: '主机未开启「允许远端文件轻编辑」，远程连接模式下主机文件仅支持只读预览'
    }
  }
  if (input.isExternal || input.file.isExternal) {
    return {
      visible: false,
      allowed: false,
      disabledReason: formatQuickEditBlockReason('external')
    }
  }
  if (
    input.file.editability?.allowed &&
    Boolean(input.file.sha256) &&
    !input.file.isBinary &&
    !input.file.truncated
  ) {
    return {
      visible: true,
      allowed: true,
      disabledReason: null
    }
  }
  const blockReason: FileEditBlockReason | null =
    input.file.editability && !input.file.editability.allowed
      ? input.file.editability.reason
      : input.file.isBinary
        ? 'binary'
        : input.file.truncated
          ? 'truncated'
          : null
  return {
    visible: true,
    allowed: false,
    disabledReason: formatQuickEditBlockReason(blockReason)
  }
}

/**
 * Computes effective view flags for MD / CSV / SVG special formats.
 * While `isEditing` is true, special formats temporarily render as source view and lock
 * mode switches without mutating persisted Markdown view preferences; exiting restores the
 * user's original view mode automatically.
 */
export function resolveQuickEditViewFlags(input: QuickEditViewFlagsInput): QuickEditViewFlags {
  if (input.isEditing) {
    return {
      isShowingCsvTable: false,
      isShowingMarkdownPreview: false,
      isShowingSvgPreview: false,
      isSourceView: true,
      viewSwitchLocked: true,
      effectiveCsvViewMode: 'source',
      effectiveMarkdownViewMode: 'source',
      effectiveSvgViewMode: 'source'
    }
  }

  const isShowingCsvTable = input.isCsvFile && input.csvViewMode === 'table'
  const isShowingMarkdownPreview = input.isMarkdownFile && input.markdownViewMode === 'rendered'
  const isShowingSvgPreview =
    input.isSvgPreviewFile && input.hasSvgImagePreview && input.svgViewMode === 'preview'

  return {
    isShowingCsvTable,
    isShowingMarkdownPreview,
    isShowingSvgPreview,
    isSourceView: !isShowingCsvTable && !isShowingMarkdownPreview && !isShowingSvgPreview,
    viewSwitchLocked: false,
    effectiveCsvViewMode: input.csvViewMode,
    effectiveMarkdownViewMode: input.markdownViewMode,
    effectiveSvgViewMode: input.svgViewMode
  }
}

/**
 * Pure keyboard shortcut resolver for the Preview / Quick Edit pane.
 * Enforces:
 * - Strict IME composition guard (`isComposing || keyCode === 229`)
 * - Layered Escape: modal/popover -> find bar -> exit edit
 * - Ctrl/Cmd+S save only while editing; Ctrl/Cmd+F / Ctrl/Cmd+G in source view
 * - Never intercepts Ctrl/Cmd+Z / Ctrl/Cmd+Y (delegated to CM6 minimalSetup historyKeymap)
 */
export function resolveQuickEditShortcutAction(
  input: QuickEditShortcutInput
): QuickEditShortcutAction {
  if (input.isComposing || input.keyCode === 229) return null
  if (input.defaultPrevented || !input.inPreviewRoot) return null

  const lower = input.key.toLowerCase()
  const hasPrimaryMod = input.ctrlKey || input.metaKey

  if (hasPrimaryMod && !input.altKey && !input.shiftKey) {
    if (input.hasBlockingModalForCommand) return null
    if (lower === 's' && input.isEditing) return 'save'
    if (lower === 'f' && input.isSourceView) return 'find'
    if (lower === 'g' && input.isSourceView) return 'goto'
    return null
  }

  if (
    input.key === 'Escape' &&
    !hasPrimaryMod &&
    !input.altKey &&
    !input.shiftKey &&
    !input.repeat
  ) {
    if (!input.isEditing || input.findOpen || input.hasBlockingModalForEscape) {
      return null
    }
    return 'exit-edit'
  }

  return null
}

export function buildQuickEditDiscardConfirmOptions(
  relPath: string,
  opts?: { actionLabel?: 'exit' | 'reload' }
): ConfirmActionOptions {
  if (opts?.actionLabel === 'reload') {
    return {
      title: '重新加载磁盘版本并覆盖草稿',
      message: `重新加载将丢弃当前未保存修改，并用磁盘最新版本替换 ${relPath}。如需保留修改，请先点击「复制草稿」。`,
      details: [relPath],
      confirmLabel: '放弃草稿并重新加载',
      cancelLabel: '取消',
      tone: 'danger'
    }
  }
  return {
    title: '放弃未保存修改并退出编辑',
    message: `文件 ${relPath} 仍有未保存的草稿修改。确认放弃草稿并返回只读视图吗？`,
    details: [relPath],
    confirmLabel: '放弃修改并退出',
    cancelLabel: '继续编辑',
    tone: 'danger'
  }
}

export function formatQuickEditWriteError(
  result: Extract<WriteProjectFileResult, { ok: false }>
): string {
  switch (result.code) {
    case 'CONFLICT':
      return '保存被拒绝：磁盘文件已被外部修改（乐观锁冲突），已保留您的草稿。请复制草稿或重新加载磁盘版本。'
    case 'WORKTREE_UNAVAILABLE':
      return result.message || ORPHANED_WORKTREE_ERROR_MESSAGE
    case 'WRITE_INDETERMINATE':
      return `写入中断且恢复状态无法确认：${result.message}。已保留草稿，请复制草稿并检查磁盘文件。`
    case 'TOO_LARGE':
      return '保存失败：编辑后的内容超过 1 MiB 快速编辑上限'
    case 'PERMISSION_DENIED':
      return result.message || '保存失败：当前无写入权限或文件为只读'
    case 'FILE_BUSY':
      return result.message || '文件正忙或正在保存中，请稍后重试'
    default:
      return result.message || '保存文件失败'
  }
}

export function useQuickEditController({
  projectId,
  worktreePath,
  file,
  tab,
  isDetachedWindow,
  isRemote,
  canQuickEditRemote = false,
  onAfterSave
}: UseQuickEditControllerParams): QuickEditController {
  const isExternalFile = Boolean(tab.isExternal || file.isExternal)
  const scopeKey = useMemo(
    () => makeQuickEditScopeKey(projectId, worktreePath, file.relPath),
    [projectId, worktreePath, file.relPath]
  )

  const draft = useWorkbenchStore((s) =>
    isExternalFile ? undefined : s.quickEditDrafts[scopeKey]
  )

  const {
    enterQuickEdit,
    updateQuickEditDraft,
    saveQuickEditDraft,
    reloadQuickEditDraftFromDisk,
    exitQuickEdit
  } = useWorkbenchStore(
    useShallow((s) => ({
      enterQuickEdit: s.enterQuickEdit,
      updateQuickEditDraft: s.updateQuickEditDraft,
      saveQuickEditDraft: s.saveQuickEditDraft,
      reloadQuickEditDraftFromDisk: s.reloadQuickEditDraftFromDisk,
      exitQuickEdit: s.exitQuickEdit
    }))
  )

  const capability = useMemo(
    () =>
      resolveQuickEditCapability({
        isDetachedWindow,
        isRemote,
        canQuickEditRemote,
        isExternal: isExternalFile,
        file
      }),
    [isDetachedWindow, isRemote, canQuickEditRemote, isExternalFile, file]
  )

  const isEditing = Boolean(draft) && capability.visible
  const isDirty = Boolean(isEditing && draft?.dirty)
  const isSaving = Boolean(isEditing && draft?.status === 'saving')
  const hasConflict = Boolean(isEditing && draft?.status === 'conflict')
  const hasExternalDiskChanged = Boolean(isEditing && draft?.externalDiskChanged)
  const isOrphanedWorktree = Boolean(isEditing && draft?.orphanedWorktree)

  const canSave = Boolean(
    isEditing && isDirty && !isSaving && !isOrphanedWorktree && !hasConflict
  )
  const saveDisabledReason = useMemo(() => {
    if (!isEditing) return null
    if (isSaving) return '正在保存中...'
    if (isOrphanedWorktree) return ORPHANED_WORKTREE_ERROR_MESSAGE
    if (hasConflict) return '磁盘文件已冲突，请先复制草稿并重新加载磁盘版本'
    if (!isDirty) return '当前无未保存修改'
    return null
  }, [isEditing, isSaving, isOrphanedWorktree, hasConflict, isDirty])

  const activeText = useMemo(
    () => (isEditing && draft ? draft.text : normalizeDocNewlines(file.content)),
    [isEditing, draft, file.content]
  )

  const handleEnterEdit = useCallback((): boolean => {
    if (!capability.allowed || isExternalFile) return false
    const entered = enterQuickEdit(projectId, file.relPath, {
      worktreePath,
      tabId: tab.id,
      file
    })
    return Boolean(entered)
  }, [capability.allowed, isExternalFile, enterQuickEdit, projectId, file, worktreePath, tab.id])

  const handleDraftTextChange = useCallback(
    (nextText: string) => {
      if (!isEditing) return
      updateQuickEditDraft(scopeKey, nextText)
    },
    [isEditing, updateQuickEditDraft, scopeKey]
  )

  const handleSave = useCallback(async (): Promise<WriteProjectFileResult | null> => {
    if (!isEditing || !draft) return null
    if (draft.status === 'saving') return null
    if (draft.orphanedWorktree) {
      pushToast({
        message: ORPHANED_WORKTREE_ERROR_MESSAGE,
        tone: 'error',
        durationMs: 4200
      })
      return {
        ok: false,
        code: 'WORKTREE_UNAVAILABLE',
        message: ORPHANED_WORKTREE_ERROR_MESSAGE
      }
    }
    if (draft.status === 'conflict') {
      pushToast({
        message: '磁盘文件已发生冲突，请先复制草稿并重新加载磁盘版本',
        tone: 'warn',
        durationMs: 3600
      })
      return {
        ok: false,
        code: 'CONFLICT',
        message: draft.errorMessage ?? '磁盘文件已被外部修改'
      }
    }
    if (!draft.dirty) {
      pushToast({
        message: '当前无未保存修改',
        tone: 'info',
        durationMs: 1400
      })
      return { ok: true, file, changed: false }
    }

    const result = await saveQuickEditDraft(scopeKey)
    if (result.ok) {
      pushToast({
        message: result.changed ? '已保存修改' : '文件内容无变更',
        tone: 'success',
        durationMs: 1800
      })
      onAfterSave?.(result.file, result.changed)
    } else {
      pushToast({
        message: formatQuickEditWriteError(result),
        tone: result.code === 'CONFLICT' ? 'warn' : 'error',
        durationMs: result.code === 'WRITE_INDETERMINATE' ? 7000 : 4200
      })
    }
    return result
  }, [isEditing, draft, file, saveQuickEditDraft, scopeKey, onAfterSave])

  const handleRequestExitEdit = useCallback(async (): Promise<boolean> => {
    if (!draft) return true
    if (draft.status === 'saving') return false
    if (draft.dirty) {
      const confirmed = await confirmAction(
        buildQuickEditDiscardConfirmOptions(file.relPath, { actionLabel: 'exit' })
      )
      if (!confirmed) return false
    }
    exitQuickEdit(scopeKey)
    return true
  }, [draft, file.relPath, exitQuickEdit, scopeKey])

  const handleCopyDraft = useCallback(async (): Promise<boolean> => {
    const text = draft ? draft.text : normalizeDocNewlines(file.content)
    const ok = await copyToClipboard(text)
    pushToast({
      message: ok ? '已复制当前草稿到剪贴板' : '复制草稿失败',
      tone: ok ? 'success' : 'error',
      durationMs: ok ? 1800 : 2600
    })
    return ok
  }, [draft, file.content])

  const handleReloadFromDisk = useCallback(async (): Promise<boolean> => {
    if (!draft || draft.status === 'saving') return false
    if (draft.dirty) {
      const confirmed = await confirmAction(
        buildQuickEditDiscardConfirmOptions(file.relPath, { actionLabel: 'reload' })
      )
      if (!confirmed) return false
    }
    try {
      const reloaded = await reloadQuickEditDraftFromDisk(scopeKey, { keepEditing: true })
      if (!reloaded) return false
      if (!reloaded.editability?.allowed) {
        pushToast({
          message: '已重新加载磁盘版本，但该文件当前不可编辑，已退回只读预览',
          tone: 'warn',
          durationMs: 3600
        })
      } else {
        pushToast({
          message: '已重新加载磁盘最新版本',
          tone: 'success',
          durationMs: 2000
        })
      }
      return true
    } catch (err) {
      pushToast({
        message: `重新加载磁盘文件失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3600
      })
      return false
    }
  }, [draft, file.relPath, reloadQuickEditDraftFromDisk, scopeKey])

  return {
    scopeKey,
    capability,
    draft,
    isEditing,
    isDirty,
    isSaving,
    hasConflict,
    hasExternalDiskChanged,
    isOrphanedWorktree,
    canSave,
    saveDisabledReason,
    activeText,
    handleEnterEdit,
    handleDraftTextChange,
    handleSave,
    handleRequestExitEdit,
    handleCopyDraft,
    handleReloadFromDisk
  }
}
