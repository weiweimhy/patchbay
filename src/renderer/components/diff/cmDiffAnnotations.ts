import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { DiffBaselineSource, DiffHunk, DiffReviewDispatchMode } from '@shared/types'
import { confirmAction } from '../../stores/dialogStore'
import { pushToast } from '../../stores/toastStore'
import {
  diffReviewCommentsStore,
  formatDiffReviewCommentsMarkdown,
  normalizeReviewFilePath,
  reconcileDiffCommentLocation,
  useDiffReviewCommentsStore,
  type DiffReviewComment,
  type ReconciledCommentLocation
} from '../../utils/diffReviewCommentsStore'
import { pushModalEscape } from '../../utils/modalEscapeStack'

export interface DiffCommentComposerState {
  editingId: string | null
  startLine: number
  endLine: number
  lineSnippet: string
  text: string
}

export interface ReconciledDiffComment {
  item: DiffReviewComment
  location: ReconciledCommentLocation
}

export function createLineGutterCommentClickExtension(openCommentForLineRef: {
  current: (startLine: number, endLine: number) => void
}): Extension {
  return EditorView.domEventHandlers({
    click(event, viewInstance) {
      const target = event.target as HTMLElement | null
      const gutterEl = target?.closest?.('.cm-lineNumbers .cm-gutterElement')
      if (!gutterEl) return false
      const lineNum = Number.parseInt((gutterEl.textContent ?? '').trim(), 10)
      if (!Number.isInteger(lineNum) || lineNum < 1 || lineNum > viewInstance.state.doc.lines) {
        return false
      }
      event.preventDefault()
      event.stopPropagation()
      openCommentForLineRef.current(lineNum, lineNum)
      return true
    }
  })
}

export interface UseDiffAnnotationsOptions {
  projectId: string | null
  relPath: string
  baselineSource: DiffBaselineSource
  normalizedDiskText: string
  hunks: readonly DiffHunk[]
  activeHunkIndex: number
  editorViewRef: RefObject<EditorView | null>
  mountedRef: RefObject<boolean>
  onDispatchReviewComments?: (
    mode: DiffReviewDispatchMode,
    markdown: string,
    commentIds: string[]
  ) => Promise<boolean> | boolean
}

export function useDiffAnnotations({
  projectId,
  relPath,
  baselineSource,
  normalizedDiskText,
  hunks,
  activeHunkIndex,
  editorViewRef,
  mountedRef,
  onDispatchReviewComments
}: UseDiffAnnotationsOptions) {
  const dispatchingCommentsRef = useRef(false)
  const clearingCommentsRef = useRef(false)
  const commentComposingRef = useRef(false)
  const reviewPopoverRef = useRef<HTMLDivElement | null>(null)
  const commentTextareaRef = useRef<HTMLTextAreaElement | null>(null)

  const [commentComposer, setCommentComposer] = useState<DiffCommentComposerState | null>(null)
  const [fileCommentsCollapsed, setFileCommentsCollapsed] = useState(false)
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [dispatchingComments, setDispatchingComments] = useState(false)

  const commentsByProject = useDiffReviewCommentsStore((s) => s.byProject)
  const projectComments = useMemo<DiffReviewComment[]>(
    () => (projectId ? commentsByProject[projectId] ?? [] : []),
    [projectId, commentsByProject]
  )
  const normalizedRelPath = useMemo(() => normalizeReviewFilePath(relPath), [relPath])
  const fileComments = useMemo(
    () => projectComments.filter((c) => normalizeReviewFilePath(c.filePath) === normalizedRelPath),
    [projectComments, normalizedRelPath]
  )
  const projectCommentsByFile = useMemo(() => {
    const map = new Map<string, DiffReviewComment[]>()
    for (const c of projectComments) {
      const fp = normalizeReviewFilePath(c.filePath)
      const list = map.get(fp) ?? []
      list.push(c)
      map.set(fp, list)
    }
    return [...map.entries()]
  }, [projectComments])

  const reconciledFileComments = useMemo<ReconciledDiffComment[]>(
    () =>
      fileComments.map((item) => ({
        item,
        location: reconcileDiffCommentLocation(item, normalizedDiskText)
      })),
    [fileComments, normalizedDiskText]
  )

  const isCommentComposerOpen = Boolean(commentComposer)
  const commentComposerTargetKey = commentComposer
    ? `${commentComposer.editingId ?? 'new'}:${commentComposer.startLine}:${commentComposer.endLine}`
    : ''

  // Reset inline comment composer when project, file, or baseline source changes
  useEffect(() => {
    setCommentComposer(null)
  }, [projectId, relPath, baselineSource])

  // Close review comments popover on Escape or outside click
  useEffect(() => {
    if (!reviewPopoverOpen) return
    const popEscape = pushModalEscape(() => setReviewPopoverOpen(false))
    const onPointerDown = (e: MouseEvent) => {
      if (document.querySelector('[aria-modal="true"], .modal-backdrop')) return
      if (!reviewPopoverRef.current?.contains(e.target as Node)) {
        setReviewPopoverOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      popEscape()
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [reviewPopoverOpen])

  // Close inline comment composer on Escape without closing outer modal/drawer (stable across typing)
  useEffect(() => {
    if (!isCommentComposerOpen) return
    const popEscape = pushModalEscape(() => {
      if (commentComposingRef.current) return
      setCommentComposer(null)
    })
    return () => {
      popEscape()
    }
  }, [isCommentComposerOpen])

  // Focus comment textarea only when opening or switching target line/comment
  useEffect(() => {
    if (!isCommentComposerOpen || !commentComposerTargetKey) return
    const raf = window.requestAnimationFrame(() => {
      commentTextareaRef.current?.focus()
    })
    return () => {
      window.cancelAnimationFrame(raf)
    }
  }, [isCommentComposerOpen, commentComposerTargetKey])

  const openCommentForRange = useCallback(
    (startLine: number, endLine: number, snippetOverride?: string) => {
      if (!projectId) {
        pushToast({ message: '未关联项目，暂无法添加审阅批注', tone: 'warn', durationMs: 2400 })
        return
      }
      const docLines = normalizedDiskText ? normalizedDiskText.split('\n') : ['']
      const maxLine = Math.max(1, docLines.length)
      const safeStart = Math.min(Math.max(1, Math.floor(startLine)), maxLine)
      const safeEnd = Math.min(Math.max(safeStart, Math.floor(endLine)), maxLine)
      const snippet =
        snippetOverride !== undefined
          ? snippetOverride
          : docLines.slice(safeStart - 1, Math.min(safeEnd, safeStart + 5)).join('\n')
      setCommentComposer({
        editingId: null,
        startLine: safeStart,
        endLine: safeEnd,
        lineSnippet: snippet,
        text: ''
      })
    },
    [projectId, normalizedDiskText]
  )

  const openCommentFromSelection = useCallback(() => {
    const editorView = editorViewRef.current
    if (editorView && editorView.state.doc.lines > 0) {
      const sel = editorView.state.selection.main
      const fromLine = editorView.state.doc.lineAt(sel.from).number
      const toLine = editorView.state.doc.lineAt(sel.to).number
      if (sel.from !== sel.to) {
        openCommentForRange(fromLine, toLine)
        return
      }
      if (fromLine > 1 || activeHunkIndex < 0) {
        openCommentForRange(fromLine, fromLine)
        return
      }
    }
    const anchorLine =
      (activeHunkIndex >= 0 ? hunks[activeHunkIndex]?.newStart : undefined) ??
      hunks[0]?.newStart ??
      1
    openCommentForRange(anchorLine, anchorLine)
  }, [activeHunkIndex, editorViewRef, hunks, openCommentForRange])

  const handleSaveCommentComposer = useCallback(() => {
    if (!projectId || !commentComposer) return
    const trimmed = commentComposer.text.trim()
    if (!trimmed) {
      pushToast({ message: '请输入审阅批注内容后再保存', tone: 'warn', durationMs: 2200 })
      return
    }
    if (commentComposer.editingId) {
      diffReviewCommentsStore
        .getState()
        .updateComment(projectId, commentComposer.editingId, trimmed)
      setCommentComposer(null)
      setFileCommentsCollapsed(false)
      return
    }
    const res = diffReviewCommentsStore.getState().addComment({
      projectId,
      filePath: relPath,
      startLine: commentComposer.startLine,
      endLine: commentComposer.endLine,
      lineSnippet: commentComposer.lineSnippet,
      comment: trimmed
    })
    if (!res.ok) {
      pushToast({
        message: res.error ?? '保存审阅批注失败',
        tone: 'warn',
        durationMs: 3000
      })
      return
    }
    setCommentComposer(null)
    setFileCommentsCollapsed(false)
  }, [projectId, commentComposer, relPath])

  const handleDispatchComments = useCallback(
    async (mode: DiffReviewDispatchMode) => {
      if (!projectId || projectComments.length === 0 || dispatchingCommentsRef.current) return
      const markdown = formatDiffReviewCommentsMarkdown(projectComments)
      const ids = projectComments.map((c) => c.id)
      if (!onDispatchReviewComments) {
        pushToast({
          message: '当前视图未绑定目标会话回发通道，批注草稿已保留',
          tone: 'warn',
          durationMs: 3000
        })
        return
      }
      dispatchingCommentsRef.current = true
      setDispatchingComments(true)
      try {
        const ok = await onDispatchReviewComments(mode, markdown, ids)
        if (ok && mountedRef.current) {
          setReviewPopoverOpen(false)
        }
      } catch (err) {
        pushToast({
          message: `回发审阅批注失败（批注已保留）：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 3400
        })
      } finally {
        dispatchingCommentsRef.current = false
        if (mountedRef.current) {
          setDispatchingComments(false)
        }
      }
    },
    [projectId, projectComments, onDispatchReviewComments, mountedRef]
  )

  const handleClearAllComments = useCallback(() => {
    if (!projectId || dispatchingComments || clearingCommentsRef.current) return
    clearingCommentsRef.current = true
    void (async () => {
      try {
        const confirmed = await confirmAction({
          title: '清空全部待发审阅批注',
          message: `确定清空当前项目的全部 ${projectComments.length} 条待发 Diff 审阅批注吗？此操作不可撤销。`,
          confirmLabel: '确认清空',
          cancelLabel: '取消',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return
        diffReviewCommentsStore.getState().clearProjectComments(projectId)
        setReviewPopoverOpen(false)
      } finally {
        clearingCommentsRef.current = false
      }
    })()
  }, [projectId, dispatchingComments, projectComments.length, mountedRef])

  const handleRemoveComment = useCallback(
    (commentId: string) => {
      if (!projectId) return
      diffReviewCommentsStore.getState().removeComment(projectId, commentId)
    },
    [projectId]
  )

  const handleEditComment = useCallback((item: DiffReviewComment) => {
    setCommentComposer({
      editingId: item.id,
      startLine: item.startLine,
      endLine: item.endLine,
      lineSnippet: item.lineSnippet,
      text: item.comment
    })
  }, [])

  return {
    commentComposer,
    setCommentComposer,
    isCommentComposerOpen,
    fileCommentsCollapsed,
    setFileCommentsCollapsed,
    reviewPopoverOpen,
    setReviewPopoverOpen,
    dispatchingComments,
    reviewPopoverRef,
    commentTextareaRef,
    commentComposingRef,
    normalizedRelPath,
    projectComments,
    projectCommentsByFile,
    reconciledFileComments,
    openCommentForRange,
    openCommentFromSelection,
    handleSaveCommentComposer,
    handleDispatchComments,
    handleClearAllComments,
    handleRemoveComment,
    handleEditComment
  }
}
