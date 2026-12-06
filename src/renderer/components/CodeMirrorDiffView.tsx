import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  FileWarning,
  FolderSearch,
  RefreshCw,
  RotateCcw,
  Undo2,
  X
} from 'lucide-react'
import { ChangeSet, Compartment, EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, lineNumbers } from '@codemirror/view'
import { getOriginalDoc, originalDocChangeEffect, unifiedMergeView } from '@codemirror/merge'
import { oneDark } from '@codemirror/theme-one-dark'
import type { DiffBaselineSource, FileDiffView } from '@shared/types'
import { confirmAction } from '../stores/dialogStore'
import { pushToast } from '../stores/toastStore'
import {
  languageExtensionFor,
  normalizeDocNewlines,
  obsidianEditorTheme
} from '../utils/codeMirrorShared'
import {
  computeMinimalTextChange,
  formatByteSize,
  stepHunkIndex
} from '../utils/workbenchHelpers'

const setFocusLineEffect = StateEffect.define<number | null>()

const hunkFocusLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes)
    for (const effect of tr.effects) {
      if (effect.is(setFocusLineEffect)) {
        const lineNo = effect.value
        if (lineNo === null || lineNo < 1 || lineNo > tr.state.doc.lines) {
          next = Decoration.none
        } else {
          const line = tr.state.doc.line(lineNo)
          next = Decoration.set([
            Decoration.line({ class: 'cm-hunk-focus-line' }).range(line.from)
          ])
        }
      }
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field)
})

interface CodeMirrorDiffViewProps {
  relPath: string
  view: FileDiffView
  readOnlyCommitDiff?: boolean
  sessionId?: string | null
  sessionTitle?: string | null
  initialScrollTop?: number
  initialScrollLeft?: number
  onScrollChange?: (scrollTop: number, scrollLeft: number) => void
  onChangeBaselineSource?: (source: DiffBaselineSource) => Promise<void> | void
  onAcceptHunk?: (hunkIndex: number) => Promise<void>
  onRevertHunk?: (hunkIndex: number) => Promise<void>
  onAcceptAll?: () => Promise<void>
  onRevertAll?: () => Promise<void>
  onUndo?: () => Promise<void>
  onRefresh?: () => Promise<void>
  onOpenInExternalIde?: (line?: number) => void
  onRevealInTree?: () => void
  onHeaderContextMenu?: (e: React.MouseEvent, line?: number) => void
  allowRevert?: boolean
  revertDisabledReason?: string | null
  allowExternalIde?: boolean
  externalIdeDisabledReason?: string | null
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export const CodeMirrorDiffView: React.FC<CodeMirrorDiffViewProps> = ({
  relPath,
  view,
  readOnlyCommitDiff = false,
  sessionId,
  sessionTitle = null,
  initialScrollTop = 0,
  initialScrollLeft = 0,
  onScrollChange,
  onChangeBaselineSource,
  onAcceptHunk,
  onRevertHunk,
  onAcceptAll,
  onRevertAll,
  onUndo,
  onRefresh,
  onOpenInExternalIde,
  onRevealInTree,
  onHeaderContextMenu,
  allowRevert = true,
  revertDisabledReason = null,
  allowExternalIde = true,
  externalIdeDisabledReason = null
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorViewRef = useRef<EditorView | null>(null)
  const languageCompartmentRef = useRef<Compartment>(new Compartment())
  const mountedRelPathRef = useRef<string>(relPath)
  const initialContentRef = useRef({
    relPath,
    baselineContent: view.baselineContent,
    diskContent: view.diskContent
  })
  initialContentRef.current = {
    relPath,
    baselineContent: view.baselineContent,
    diskContent: view.diskContent
  }

  const onScrollChangeRef = useRef(onScrollChange)
  onScrollChangeRef.current = onScrollChange
  const onHeaderContextMenuRef = useRef(onHeaderContextMenu)
  onHeaderContextMenuRef.current = onHeaderContextMenu
  const latestScrollRef = useRef({ scrollTop: initialScrollTop, scrollLeft: initialScrollLeft })
  const focusTimerRef = useRef<number | null>(null)

  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeHunkIndex, setActiveHunkIndex] = useState<number>(-1)

  const isContentOmitted = Boolean(view.contentOmitted)
  const hunkCount = view.hunks.length
  const displayHunkCount = view.totalHunkCount ?? hunkCount

  const { totalAdded, totalRemoved } = useMemo(() => {
    const added =
      view.totalAddedLines ?? view.hunks.reduce((sum, h) => sum + (h.newLines || 0), 0)
    const removed =
      view.totalRemovedLines ?? view.hunks.reduce((sum, h) => sum + (h.oldLines || 0), 0)
    return { totalAdded: added, totalRemoved: removed }
  }, [view.hunks, view.totalAddedLines, view.totalRemovedLines])

  // Clamp activeHunkIndex whenever hunk list shrinks or empties
  useEffect(() => {
    setActiveHunkIndex((prev) => {
      if (hunkCount === 0) return -1
      if (prev >= hunkCount) return hunkCount - 1
      return prev
    })
  }, [hunkCount])

  // Mount CodeMirror EditorView once per tab (only remount if contentOmitted toggles)
  useEffect(() => {
    if (isContentOmitted) {
      editorViewRef.current = null
      return
    }
    const container = hostRef.current
    if (!container) return

    const initial = initialContentRef.current
    const langCompartment = new Compartment()
    languageCompartmentRef.current = langCompartment
    mountedRelPathRef.current = initial.relPath

    const state = EditorState.create({
      doc: normalizeDocNewlines(initial.diskContent),
      extensions: [
        lineNumbers(),
        oneDark,
        obsidianEditorTheme,
        langCompartment.of(languageExtensionFor(initial.relPath)),
        hunkFocusLineField,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        unifiedMergeView({
          original: normalizeDocNewlines(initial.baselineContent),
          mergeControls: false,
          highlightChanges: true,
          gutter: true
        })
      ]
    })

    const editorView = new EditorView({ state, parent: container })
    editorViewRef.current = editorView
    const scrollDom = editorView.scrollDOM

    const restoreScroll = () => {
      const targetTop = latestScrollRef.current.scrollTop
      const targetLeft = latestScrollRef.current.scrollLeft
      if (targetTop > 0) scrollDom.scrollTop = targetTop
      if (targetLeft > 0) scrollDom.scrollLeft = targetLeft
    }
    restoreScroll()
    const restoreRaf = window.requestAnimationFrame(restoreScroll)

    let scrollRaf: number | null = null
    const handleScroll = () => {
      latestScrollRef.current = {
        scrollTop: scrollDom.scrollTop,
        scrollLeft: scrollDom.scrollLeft
      }
      if (scrollRaf !== null) return
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = null
        onScrollChangeRef.current?.(
          latestScrollRef.current.scrollTop,
          latestScrollRef.current.scrollLeft
        )
      })
    }
    scrollDom.addEventListener('scroll', handleScroll, { passive: true })

    return () => {
      window.cancelAnimationFrame(restoreRaf)
      if (scrollRaf !== null) {
        window.cancelAnimationFrame(scrollRaf)
        scrollRaf = null
      }
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
      latestScrollRef.current = {
        scrollTop: scrollDom.scrollTop,
        scrollLeft: scrollDom.scrollLeft
      }
      onScrollChangeRef.current?.(scrollDom.scrollTop, scrollDom.scrollLeft)
      scrollDom.removeEventListener('scroll', handleScroll)
      editorView.destroy()
      if (editorViewRef.current === editorView) {
        editorViewRef.current = null
      }
    }
  }, [isContentOmitted])

  // Incremental CM6 update on Hunk Accept/Revert/Refresh/Baseline change without destroying EditorView
  useEffect(() => {
    if (isContentOmitted) return
    const editorView = editorViewRef.current
    if (!editorView) return

    const prevDisk = editorView.state.doc.toString()
    const nextDisk = normalizeDocNewlines(view.diskContent)
    const diskChange = computeMinimalTextChange(prevDisk, nextDisk)

    const prevOrigDoc = getOriginalDoc(editorView.state)
    const prevOrig = prevOrigDoc.toString()
    const nextOrig = normalizeDocNewlines(view.baselineContent)
    const origChange = computeMinimalTextChange(prevOrig, nextOrig)

    const relPathChanged = mountedRelPathRef.current !== relPath
    if (!diskChange && !origChange && !relPathChanged) return

    const scrollDom = editorView.scrollDOM
    const savedTop = scrollDom.scrollTop
    const savedLeft = scrollDom.scrollLeft

    const effects: StateEffect<unknown>[] = []
    if (relPathChanged) {
      mountedRelPathRef.current = relPath
      effects.push(languageCompartmentRef.current.reconfigure(languageExtensionFor(relPath)))
    }
    if (origChange) {
      const origChangeSet = ChangeSet.of(origChange, prevOrigDoc.length)
      effects.push(originalDocChangeEffect(editorView.state, origChangeSet))
    }

    editorView.dispatch({
      changes: diskChange ?? undefined,
      effects: effects.length > 0 ? effects : undefined
    })

    // Preserve scroll position smoothly across incremental document/baseline updates
    const rafId = window.requestAnimationFrame(() => {
      if (editorViewRef.current !== editorView) return
      const maxTop = Math.max(0, scrollDom.scrollHeight - scrollDom.clientHeight)
      const maxLeft = Math.max(0, scrollDom.scrollWidth - scrollDom.clientWidth)
      scrollDom.scrollTop = Math.min(savedTop, maxTop)
      scrollDom.scrollLeft = Math.min(savedLeft, maxLeft)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [relPath, view.baselineContent, view.diskContent, isContentOmitted])

  const scrollToHunk = useCallback(
    (index: number) => {
      if (index < 0 || index >= view.hunks.length) return
      const hunk = view.hunks[index]
      setActiveHunkIndex(index)
      const editorView = editorViewRef.current
      if (!editorView) return

      const clampedLine = Math.min(Math.max(1, hunk.newStart || 1), editorView.state.doc.lines)
      const lineObj = editorView.state.doc.line(clampedLine)

      editorView.dispatch({
        effects: setFocusLineEffect.of(clampedLine)
      })

      try {
        const block = editorView.lineBlockAt(lineObj.from)
        const targetTop = Math.max(0, block.top - editorView.scrollDOM.clientHeight * 0.35)
        if (typeof editorView.scrollDOM.scrollTo === 'function') {
          editorView.scrollDOM.scrollTo({ top: targetTop, behavior: 'smooth' })
        } else {
          editorView.scrollDOM.scrollTop = targetTop
        }
      } catch {
        editorView.dispatch({
          effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' })
        })
      }

      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current)
      }
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null
        if (editorViewRef.current === editorView) {
          editorView.dispatch({ effects: setFocusLineEffect.of(null) })
        }
      }, 1400)
    },
    [view.hunks]
  )

  const navigateHunk = useCallback(
    (direction: 'prev' | 'next') => {
      const nextIdx = stepHunkIndex(activeHunkIndex, view.hunks.length, direction)
      if (nextIdx >= 0) {
        scrollToHunk(nextIdx)
      }
    },
    [activeHunkIndex, view.hunks.length, scrollToHunk]
  )

  // Keyboard navigation: F7 (next hunk) / Shift+F7 (prev hunk)
  useEffect(() => {
    if (view.hunks.length === 0 || isContentOmitted) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'F7' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
      if (isEditableKeyboardTarget(e.target)) return
      e.preventDefault()
      navigateHunk(e.shiftKey ? 'prev' : 'next')
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [view.hunks.length, isContentOmitted, navigateHunk])

  const canMutateSession =
    !readOnlyCommitDiff && view.baselineSource === 'session' && Boolean(sessionId) && view.canMutate

  const runAction = async (fn?: () => Promise<void> | void) => {
    if (!fn || busy) return
    setBusy(true)
    setActionError(null)
    try {
      await fn()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCopyRelPath = () => {
    void navigator.clipboard
      .writeText(relPath)
      .then(() => {
        pushToast({ message: `已复制相对路径：${relPath}`, tone: 'success', durationMs: 2000 })
      })
      .catch(() => {
        pushToast({ message: '复制相对路径失败', tone: 'error', durationMs: 2400 })
      })
  }

  const hasFileDiff =
    view.hunks.length > 0 ||
    (view.totalHunkCount !== undefined && view.totalHunkCount > 0) ||
    view.baselineExists !== view.diskExists ||
    view.baselineContent !== view.diskContent ||
    (view.baselineSha256 !== undefined && view.baselineSha256 !== view.diskSha256)

  const targetIdeLine =
    (activeHunkIndex >= 0 ? view.hunks[activeHunkIndex]?.newStart : undefined) ??
    view.hunks[0]?.newStart ??
    1

  return (
    <div className="diff-view-root">
      {/* Diff Toolbar */}
      <div
        className="diff-toolbar"
        onContextMenu={(e) => {
          if (!onHeaderContextMenu) return
          onHeaderContextMenu(e, targetIdeLine)
        }}
      >
        <div className="diff-toolbar-left">
          <span className="ellipsis diff-toolbar-path" title={relPath}>
            {relPath}
          </span>
          <span className="badge">{view.lineEnding}</span>
          <span className="badge">{displayHunkCount} Hunks</span>
          {(totalAdded > 0 || totalRemoved > 0) && (
            <span className="diff-stats-pill" title={`新增 ${totalAdded} 行，删除 ${totalRemoved} 行`}>
              <span className="diff-stat-add">+{totalAdded}</span>
              <span className="diff-stat-del">-{totalRemoved}</span>
            </span>
          )}

          {!readOnlyCommitDiff && onChangeBaselineSource && (
            <div className="mode-lock diff-baseline-switch">
              <button
                type="button"
                className={view.baselineSource === 'session' ? 'active' : ''}
                disabled={busy || !sessionId}
                title={
                  sessionId
                    ? sessionTitle
                      ? `对比归属会话「${sessionTitle}」的 Session Baseline`
                      : '对比本会话 Baseline'
                    : '需选中会话才能使用 Session Baseline'
                }
                onClick={() => {
                  if (busy || !sessionId || view.baselineSource === 'session') return
                  void runAction(() => onChangeBaselineSource('session'))
                }}
              >
                Session Baseline
              </button>
              <button
                type="button"
                className={view.baselineSource === 'vcs' ? 'active' : ''}
                disabled={busy}
                title="对比 VCS HEAD / BASE"
                onClick={() => {
                  if (busy || view.baselineSource === 'vcs') return
                  void runAction(() => onChangeBaselineSource('vcs'))
                }}
              >
                VCS HEAD/BASE
              </button>
            </div>
          )}

          {!readOnlyCommitDiff && view.baselineSource === 'session' && sessionTitle && (
            <span className="diff-session-hint ellipsis" title={`归属会话：${sessionTitle}`}>
              会话：{sessionTitle}
            </span>
          )}
        </div>

        <div className="diff-toolbar-right">
          {!isContentOmitted && hunkCount > 0 && (
            <div className="diff-hunk-nav" role="group" aria-label="Hunk 块导航">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="上一块改动 (Shift+F7)"
                aria-label="上一块改动"
                onClick={() => navigateHunk('prev')}
              >
                <ChevronUp size={13} />
              </button>
              <span className="diff-hunk-nav-label">
                第 {activeHunkIndex >= 0 ? activeHunkIndex + 1 : 1}/{hunkCount} 块
              </span>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="下一块改动 (F7)"
                aria-label="下一块改动"
                onClick={() => navigateHunk('next')}
              >
                <ChevronDown size={13} />
              </button>
            </div>
          )}

          {canMutateSession && (
            <>
              <button
                type="button"
                className="primary"
                disabled={busy || !hasFileDiff}
                onClick={() => void runAction(onAcceptAll)}
              >
                <Check size={12} />
                全部接受
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy || !hasFileDiff || !allowRevert}
                title={
                  allowRevert
                    ? '将整个文件回撤至 Session Baseline（自动备份至 trash/）'
                    : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
                }
                onClick={() => {
                  if (!allowRevert) return
                  void (async () => {
                    const confirmed = await confirmAction({
                      title: '确认全部回撤（安全护栏）',
                      message: `即将把 ${relPath} 全部回撤到 Session Baseline。回撤前会自动将当前磁盘版本备份至私有 trash/ 目录，随后可点击 Undo 一键恢复。`,
                      details: [relPath],
                      confirmLabel: '确认全部回撤',
                      cancelLabel: '取消',
                      tone: 'danger'
                    })
                    if (!confirmed) return
                    await runAction(onRevertAll)
                  })()
                }}
              >
                <RotateCcw size={12} />
                全部回撤
              </button>
              <button
                type="button"
                disabled={busy || !view.canUndo}
                onClick={() => void runAction(onUndo)}
              >
                <Undo2 size={12} />
                Undo
              </button>
            </>
          )}

          {onRevealInTree && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在文件树中定位此文件"
              aria-label="在文件树中定位此文件"
              onClick={onRevealInTree}
            >
              <FolderSearch size={13} />
            </button>
          )}

          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="复制相对路径"
            aria-label="复制相对路径"
            onClick={handleCopyRelPath}
          >
            <Copy size={13} />
          </button>

          {onOpenInExternalIde && (
            <button
              type="button"
              className="ghost"
              disabled={busy || !allowExternalIde}
              title={
                allowExternalIde
                  ? `在外部 IDE 打开 ${relPath}:${targetIdeLine}`
                  : externalIdeDisabledReason ?? '主机远端策略已禁用外部 IDE'
              }
              onClick={() => {
                if (!allowExternalIde) return
                onOpenInExternalIde(targetIdeLine)
              }}
            >
              <ExternalLink size={12} />
              IDE
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="刷新 Diff"
              aria-label="刷新 Diff"
              disabled={busy}
              onClick={() => void runAction(onRefresh)}
            >
              <RefreshCw size={13} className={busy ? 'spin' : undefined} />
            </button>
          )}
        </div>
      </div>

      {/* Review Completed Banner */}
      {!hasFileDiff && !isContentOmitted && !view.isBinary && (
        <div className="diff-notice-banner diff-notice-success">
          <CheckCircle2 size={13} />
          <span>当前文件无未决改动（审阅已完成）。</span>
        </div>
      )}

      {/* Baseline unavailable / binary / action error notices */}
      {!readOnlyCommitDiff && view.baselineSource === 'session' && view.baselineState === 'unavailable' && (
        <div className="diff-notice-banner diff-notice-muted">
          当前文件缺少可靠的 Session Baseline 快照（未捕获或已过期），已自动禁用写回/回撤以防误删。
        </div>
      )}
      {view.isBinary && (
        <div className="diff-notice-banner diff-notice-warn">
          <AlertTriangle size={13} />
          <span>检测到二进制文件，不支持文本内联 Diff 或逐块写回。</span>
        </div>
      )}
      {actionError && (
        <div className="diff-notice-banner diff-notice-danger">
          <span className="ellipsis">{actionError}</span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label="关闭错误提示"
            onClick={() => setActionError(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* External Disk Conflict Banner */}
      {view.externalConflict && (
        <div className="diff-notice-banner diff-notice-warn">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={13} />
            检测到外部程序或新 Turn 修改了磁盘文件，已保留旧 Baseline。
          </span>
          {onRefresh && (
            <button type="button" disabled={busy} onClick={() => void runAction(onRefresh)}>
              刷新磁盘视图
            </button>
          )}
        </div>
      )}

      {/* Per-Hunk Control Strip (clickable for smooth navigation; accept/revert when mutable) */}
      {!isContentOmitted && view.hunks.length > 0 && (
        <div className="diff-hunk-strip">
          <span className="diff-hunk-strip-label">
            {canMutateSession ? '逐块审阅：' : '改动块：'}
          </span>
          {view.hunks.map((h, idx) => (
            <div
              key={h.id}
              className={`diff-hunk-chip ${activeHunkIndex === idx ? 'active' : ''}`}
              onContextMenu={(e) => {
                if (!onHeaderContextMenu) return
                onHeaderContextMenu(e, h.newStart)
              }}
              title="点击平滑定位到此 Hunk；右键可在外部 IDE 打开"
            >
              <button
                type="button"
                className="diff-hunk-chip-jump"
                onClick={() => scrollToHunk(idx)}
              >
                #{h.index + 1} (L{h.newStart} -{h.oldLines}/+{h.newLines})
              </button>
              {canMutateSession && (
                <>
                  <button
                    type="button"
                    className="ghost diff-hunk-accept-btn"
                    disabled={busy}
                    title="接受此 Hunk（合并进 Baseline）"
                    onClick={() => void runAction(() => onAcceptHunk!(h.index))}
                  >
                    ✓
                  </button>
                  <button
                    type="button"
                    className="ghost diff-hunk-revert-btn"
                    disabled={busy || !allowRevert}
                    title={
                      allowRevert
                        ? '回撤此 Hunk（反向写回磁盘，可 Undo）'
                        : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
                    }
                    onClick={() => {
                      if (!allowRevert) return
                      void runAction(() => onRevertHunk!(h.index))
                    }}
                  >
                    ↩
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Large-File Content Omitted Card OR Full-File Inline Diff Surface */}
      {isContentOmitted ? (
        <div className="diff-omitted-wrap">
          <div className="diff-omitted-card">
            <div className="diff-omitted-icon">
              <FileWarning size={26} />
            </div>
            <h4 className="diff-omitted-title">大文件已省略全文内联 Diff 内容</h4>
            <p className="diff-omitted-desc">
              为保持工作台低内存与流畅响应，当前超大文件未加载全文内联 Diff。请前往外部 IDE 进行完整审阅。
            </p>
            <div className="diff-omitted-meta">
              <div className="diff-omitted-metric">
                <span className="diff-omitted-metric-label">磁盘体积</span>
                <strong>{formatByteSize(view.diskBytes)}</strong>
              </div>
              {view.baselineBytes !== undefined && (
                <div className="diff-omitted-metric">
                  <span className="diff-omitted-metric-label">基线体积</span>
                  <strong>{formatByteSize(view.baselineBytes)}</strong>
                </div>
              )}
              <div className="diff-omitted-metric">
                <span className="diff-omitted-metric-label">总 Hunk 数</span>
                <strong>{displayHunkCount}</strong>
              </div>
              {(totalAdded > 0 || totalRemoved > 0) && (
                <div className="diff-omitted-metric">
                  <span className="diff-omitted-metric-label">改动行数</span>
                  <strong>
                    <span className="diff-stat-add">+{totalAdded}</span> /{' '}
                    <span className="diff-stat-del">-{totalRemoved}</span>
                  </strong>
                </div>
              )}
            </div>
            <div className="diff-omitted-actions">
              {onOpenInExternalIde && (
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !allowExternalIde}
                  title={
                    allowExternalIde
                      ? `在外部 IDE 审阅 ${relPath}`
                      : externalIdeDisabledReason ?? '主机远端策略已禁用外部 IDE'
                  }
                  onClick={() => {
                    if (!allowExternalIde) return
                    onOpenInExternalIde(targetIdeLine)
                  }}
                >
                  <ExternalLink size={13} />
                  在外部 IDE 中审阅
                </button>
              )}
              {onRefresh && (
                <button type="button" disabled={busy} onClick={() => void runAction(onRefresh)}>
                  <RefreshCw size={13} />
                  重新检测
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div
          ref={hostRef}
          className="diff-cm-host"
          onContextMenu={(e) => {
            if (!onHeaderContextMenuRef.current || !editorViewRef.current) return
            const pos = editorViewRef.current.posAtCoords({ x: e.clientX, y: e.clientY })
            if (pos === null) return
            const lineNo = editorViewRef.current.state.doc.lineAt(pos).number
            onHeaderContextMenuRef.current(e, lineNo)
          }}
        />
      )}
    </div>
  )
}
