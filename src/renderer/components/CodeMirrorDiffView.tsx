import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/07-diff-codemirror.css'
import { ChangeSet, Compartment, EditorState, type StateEffect } from '@codemirror/state'
import { EditorView, lineNumbers } from '@codemirror/view'
import { getOriginalDoc, originalDocChangeEffect } from '@codemirror/merge'
import { DEFAULT_SHORTCUT_SETTINGS, sanitizeShortcutSettings } from '@shared/shortcuts'
import type {
  DiffBaselineSource,
  DiffReviewDispatchMode,
  FileDiffSummary,
  FileDiffView
} from '@shared/types'
import type { ContextMenuItem } from '../stores/contextMenuStore'
import { confirmAction } from '../stores/dialogStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import type { ChatQuoteItem } from '../utils/chatSelectionHelpers'
import {
  editorColorThemeFor,
  findTextMatchesInDoc,
  getCurrentDomTheme,
  languageExtensionFor,
  normalizeDocNewlines,
  obsidianEditorTheme,
  observeDomTheme,
  parseLineJumpInput,
  readOnlySearchHighlightField,
  setReadOnlySearchHighlightsEffect,
  stepMatchIndex
} from '../utils/codeMirrorShared'
import {
  createInlineHunkControlsExtension,
  setInlineHunkControlsEffect,
  type InlineHunkControlsConfig
} from '../utils/diffInlineHunkControls'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { hasBlockingModalOpen } from '../utils/modalOverlay'
import {
  buildAdoptDiskAsBaselineConfirmOptions,
  buildDiffRevertAllConfirmOptions,
  computeMinimalTextChange,
  detectLineEndingOrBomOnlyDiff,
  resolveAdjacentDiffFile,
  resolveHunkScrollTarget,
  shouldTriggerDiffUndoShortcut,
  stepHunkIndexFromCursor
} from '../utils/workbenchHelpers'
import { resolveDiffNavigationShortcut } from '../utils/workbenchShortcuts'
import {
  resolveSvgDiffCapabilities,
  type SvgDiffViewMode
} from '../utils/diffReviewCommentsStore'
import { filterOutTestFiles, countTestFiles } from '../utils/vcsUiHelpers'
import { ChatSelectionToolbar } from './ChatSelectionToolbar'
import { CodeMirrorFindBar, type CodeMirrorFindMode } from './CodeMirrorFindBar'
import {
  createLineGutterCommentClickExtension,
  useDiffAnnotations
} from './diff/cmDiffAnnotations'
import {
  buildUnifiedMergeExtension,
  hunkFocusLineField,
  isDiffRootVisible,
  isEditableKeyboardTarget,
  renderInlineHunkBarDOM,
  setFocusLineEffect,
  type InlineHunkActionCallbacks
} from './diff/cmDiffWidgets'
import {
  DiffCommentComposerCard,
  DiffFileCommentsBar
} from './diff/DiffAnnotationPopover'
import { DiffFallbackSurface } from './diff/DiffFallbackSurfaces'
import { DiffFooterBar, DiffNoticeBanners } from './diff/DiffReviewChrome'
import { DiffToolbarHeader } from './diff/DiffToolbarHeader'
import { useDiffChatSelection } from './diff/useDiffChatSelection'

interface CodeMirrorDiffViewProps {
  projectId?: string | null
  relPath: string
  view: FileDiffView
  readOnlyCommitDiff?: boolean
  isDetachedWindow?: boolean
  sessionId?: string | null
  sessionTitle?: string | null
  sessionChangedFiles?: readonly FileDiffSummary[]
  onSelectChangedFile?: (relPath: string, entryHunk?: 'first' | 'last') => void | Promise<void>
  onOpenCommentFile?: (relPath: string) => void | Promise<void>
  onDispatchReviewComments?: (
    mode: DiffReviewDispatchMode,
    markdown: string,
    commentIds: string[]
  ) => Promise<boolean> | boolean
  entryHunk?: 'first' | 'last'
  onEntryHunkConsumed?: () => void
  lineWrap?: boolean
  onToggleLineWrap?: () => void
  collapseUnchanged?: boolean
  onToggleCollapseUnchanged?: () => void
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
  onHeaderContextMenu?: (
    e: React.MouseEvent,
    line?: number,
    extraItems?: ContextMenuItem[]
  ) => void
  allowRevert?: boolean
  revertDisabledReason?: string | null
  allowExternalIde?: boolean
  externalIdeDisabledReason?: string | null
  onAddQuoteToChat?: (quote: ChatQuoteItem) => void
  onAskInSideChat?: (quote: ChatQuoteItem) => void
}

export const CodeMirrorDiffView: React.FC<CodeMirrorDiffViewProps> = ({
  projectId = null,
  relPath,
  view,
  readOnlyCommitDiff = false,
  isDetachedWindow = false,
  sessionId,
  sessionTitle = null,
  sessionChangedFiles,
  onSelectChangedFile,
  onOpenCommentFile,
  onDispatchReviewComments,
  entryHunk,
  onEntryHunkConsumed,
  lineWrap = false,
  onToggleLineWrap,
  collapseUnchanged = false,
  onToggleCollapseUnchanged,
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
  externalIdeDisabledReason = null,
  onAddQuoteToChat,
  onAskInSideChat
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorViewRef = useRef<EditorView | null>(null)
  const languageCompartmentRef = useRef<Compartment>(new Compartment())
  const wrapCompartmentRef = useRef<Compartment>(new Compartment())
  const mergeCompartmentRef = useRef<Compartment>(new Compartment())
  const mountedRelPathRef = useRef<string>(relPath)
  const mountedCollapseRef = useRef<boolean>(collapseUnchanged)
  const hunkStripRef = useRef<HTMLDivElement | null>(null)
  const nextHunkButtonRef = useRef<HTMLButtonElement | null>(null)
  const fileSwitcherRef = useRef<HTMLDivElement | null>(null)
  const pendingAdvanceHunkRef = useRef<number | null>(null)
  const pendingRemovedHunkRef = useRef<{ idx: number; hunkId: string; prevLength: number } | null>(null)
  const removedHunkGapRef = useRef<number | null>(null)
  const scrollRestoreRafRef = useRef<number | null>(null)

  const cancelPendingScrollRestore = useCallback(() => {
    if (scrollRestoreRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRestoreRafRef.current)
      scrollRestoreRafRef.current = null
    }
  }, [])

  const initialContentRef = useRef({
    relPath,
    baselineContent: view.baselineContent,
    diskContent: view.diskContent,
    lineWrap,
    collapseUnchanged
  })
  initialContentRef.current = {
    relPath,
    baselineContent: view.baselineContent,
    diskContent: view.diskContent,
    lineWrap,
    collapseUnchanged
  }

  const onScrollChangeRef = useRef(onScrollChange)
  onScrollChangeRef.current = onScrollChange
  const onHeaderContextMenuRef = useRef(onHeaderContextMenu)
  onHeaderContextMenuRef.current = onHeaderContextMenu
  const latestScrollRef = useRef({ scrollTop: initialScrollTop, scrollLeft: initialScrollLeft })
  const focusTimerRef = useRef<number | null>(null)
  const actionInFlightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const latestActionTargetRef = useRef({
    projectId,
    relPath,
    baselineSource: view.baselineSource,
    baselineSha256: view.baselineSha256,
    diskSha256: view.diskSha256,
    onAcceptAll,
    onRevertAll
  })
  latestActionTargetRef.current = {
    projectId,
    relPath,
    baselineSource: view.baselineSource,
    baselineSha256: view.baselineSha256,
    diskSha256: view.diskSha256,
    onAcceptAll,
    onRevertAll
  }

  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeHunkIndex, setActiveHunkIndex] = useState<number>(-1)
  const [fileMenuOpen, setFileMenuOpen] = useState(false)
  const [hideTestFilesInMenu, setHideTestFilesInMenu] = useState(false)

  // Image & SVG dual-mode compare state (P9.1)
  const [svgViewMode, setSvgViewMode] = useState<SvgDiffViewMode>('visual')
  const [imageCompareMode, setImageCompareMode] = useState<'side-by-side' | 'toggle'>('side-by-side')
  const [imageToggleSide, setImageToggleSide] = useState<'before' | 'after'>('after')

  // Read-only in-file search (Ctrl+F) & goto-line (Ctrl+G) state
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findMode, setFindMode] = useState<CodeMirrorFindMode>('find')
  const [findQuery, setFindQuery] = useState('')
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findActiveIndex, setFindActiveIndex] = useState(-1)
  const findActiveIndexRef = useRef(-1)
  findActiveIndexRef.current = findActiveIndex

  const isContentOmitted = Boolean(view.contentOmitted)
  const isBinary = Boolean(view.isBinary)
  const svgCaps = useMemo(
    () =>
      resolveSvgDiffCapabilities({
        imageDiff: view.imageDiff,
        svgViewMode,
        isBinary,
        isContentOmitted,
        canMutate: Boolean(view.canMutate),
        canRevert: Boolean(view.canRevert ?? view.canMutate)
      }),
    [view.imageDiff, svgViewMode, isBinary, isContentOmitted, view.canMutate, view.canRevert]
  )
  const showVisualImageDiff = svgCaps.showVisualImageDiff
  const isSvgDualMode = svgCaps.isSvgDualMode
  const shouldSkipEditor = isContentOmitted || isBinary || showVisualImageDiff
  const hunkCount = view.hunks.length
  const displayHunkCount = view.totalHunkCount ?? hunkCount
  const canMutateSession =
    !readOnlyCommitDiff &&
    view.baselineSource === 'session' &&
    Boolean(sessionId) &&
    svgCaps.canMutateTextChunks
  const canAcceptDiff = canMutateSession
  const canRevertDiff =
    !readOnlyCommitDiff &&
    (canMutateSession ||
      (view.baselineSource === 'vcs' &&
        svgCaps.canRevertTextChunks &&
        Boolean(onRevertHunk || onRevertAll)))
  const canActionDiff = canAcceptDiff || canRevertDiff

  const inlineHunkControlsConfig = useMemo<InlineHunkControlsConfig>(
    () => ({
      enabled: canActionDiff && !shouldSkipEditor && view.hunks.length > 0,
      baselineSource: view.baselineSource,
      hunks: view.hunks,
      activeHunkIndex,
      busy,
      allowRevert,
      revertDisabledReason,
      canAccept: canAcceptDiff && Boolean(onAcceptHunk),
      canRevert: canRevertDiff && Boolean(onRevertHunk)
    }),
    [
      canActionDiff,
      canAcceptDiff,
      canRevertDiff,
      view.baselineSource,
      shouldSkipEditor,
      view.hunks,
      activeHunkIndex,
      busy,
      allowRevert,
      revertDisabledReason,
      onAcceptHunk,
      onRevertHunk
    ]
  )
  const inlineHunkConfigRef = useRef<InlineHunkControlsConfig>(inlineHunkControlsConfig)
  inlineHunkConfigRef.current = inlineHunkControlsConfig

  const inlineHunkCallbacksRef = useRef<InlineHunkActionCallbacks>({
    onSelectHunk: () => {},
    onAcceptHunk: () => {},
    onRevertHunk: () => {}
  })

  const normalizedDiskText = useMemo(
    () => (shouldSkipEditor ? '' : normalizeDocNewlines(view.diskContent)),
    [view.diskContent, shouldSkipEditor]
  )
  const totalDocLines = useMemo(() => {
    if (shouldSkipEditor) return 1
    if (!normalizedDiskText) return 1
    let count = 1
    for (let i = 0; i < normalizedDiskText.length; i++) {
      if (normalizedDiskText.charCodeAt(i) === 10) count++
    }
    return count
  }, [normalizedDiskText, shouldSkipEditor])

  const {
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
  } = useDiffAnnotations({
    projectId,
    relPath,
    baselineSource: view.baselineSource,
    normalizedDiskText,
    hunks: view.hunks,
    activeHunkIndex,
    editorViewRef,
    mountedRef,
    onDispatchReviewComments
  })

  const openCommentForLineRef = useRef(openCommentForRange)
  openCommentForLineRef.current = openCommentForRange

  const eolBomInfo = useMemo(() => detectLineEndingOrBomOnlyDiff(view), [view])

  const { totalAdded, totalRemoved } = useMemo(() => {
    const added =
      view.totalAddedLines ?? view.hunks.reduce((sum, h) => sum + (h.newLines || 0), 0)
    const removed =
      view.totalRemovedLines ?? view.hunks.reduce((sum, h) => sum + (h.oldLines || 0), 0)
    return { totalAdded: added, totalRemoved: removed }
  }, [view.hunks, view.totalAddedLines, view.totalRemovedLines])

  const findMatches = useMemo(() => {
    if (!findOpen || shouldSkipEditor) return []
    if (parseLineJumpInput(findQuery, totalDocLines, findMode === 'goto') !== null) return []
    return findTextMatchesInDoc(normalizedDiskText, findQuery, {
      caseSensitive: findCaseSensitive
    })
  }, [findOpen, shouldSkipEditor, findQuery, findMode, findCaseSensitive, normalizedDiskText, totalDocLines])

  // Reset active hunk index & SVG visual mode when project, file, or baseline source changes
  useEffect(() => {
    setActiveHunkIndex(-1)
    setActionError(null)
    pendingAdvanceHunkRef.current = null
    pendingRemovedHunkRef.current = null
    removedHunkGapRef.current = null
    setSvgViewMode('visual')
    setImageToggleSide('after')
  }, [projectId, relPath, view.baselineSource])

  // Clamp activeHunkIndex whenever hunk list shrinks or empties
  useEffect(() => {
    setActiveHunkIndex((prev) => {
      if (hunkCount === 0) return -1
      if (prev >= hunkCount) return hunkCount - 1
      return prev
    })
  }, [hunkCount])

  // Close changed-file switcher dropdown on Escape or outside click
  useEffect(() => {
    if (!fileMenuOpen) return
    const popEscape = pushModalEscape(() => setFileMenuOpen(false))
    const onPointerDown = (e: MouseEvent) => {
      if (!fileSwitcherRef.current?.contains(e.target as Node)) {
        setFileMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      popEscape()
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [fileMenuOpen])

  // Mount CodeMirror EditorView once per tab (only remount if shouldSkipEditor toggles)
  useEffect(() => {
    if (shouldSkipEditor) {
      editorViewRef.current = null
      return
    }
    const container = hostRef.current
    if (!container) return

    const initial = initialContentRef.current
    const langCompartment = new Compartment()
    const wrapCompartment = new Compartment()
    const mergeCompartment = new Compartment()
    const themeCompartment = new Compartment()
    languageCompartmentRef.current = langCompartment
    wrapCompartmentRef.current = wrapCompartment
    mergeCompartmentRef.current = mergeCompartment
    mountedRelPathRef.current = initial.relPath
    mountedCollapseRef.current = initial.collapseUnchanged

    const state = EditorState.create({
      doc: normalizeDocNewlines(initial.diskContent),
      extensions: [
        lineNumbers(),
        themeCompartment.of(editorColorThemeFor(getCurrentDomTheme())),
        obsidianEditorTheme,
        langCompartment.of(languageExtensionFor(initial.relPath)),
        wrapCompartment.of(initial.lineWrap ? EditorView.lineWrapping : []),
        hunkFocusLineField,
        readOnlySearchHighlightField,
        createInlineHunkControlsExtension(inlineHunkConfigRef.current, (args) =>
          renderInlineHunkBarDOM(args, inlineHunkCallbacksRef)
        ),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': 'Diff 正文' }),
        createLineGutterCommentClickExtension(openCommentForLineRef),
        mergeCompartment.of(
          buildUnifiedMergeExtension(
            normalizeDocNewlines(initial.baselineContent),
            initial.collapseUnchanged
          )
        )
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
      if (!scrollDom.isConnected) return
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

    const unobserveTheme = observeDomTheme((nextTheme) => {
      editorView.dispatch({
        effects: themeCompartment.reconfigure(editorColorThemeFor(nextTheme))
      })
    })

    return () => {
      unobserveTheme()
      window.cancelAnimationFrame(restoreRaf)
      cancelPendingScrollRestore()
      if (scrollRaf !== null) {
        window.cancelAnimationFrame(scrollRaf)
        scrollRaf = null
      }
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
      // Flush cached scroll ref rather than reading scrollTop from a detached DOM node
      onScrollChangeRef.current?.(
        latestScrollRef.current.scrollTop,
        latestScrollRef.current.scrollLeft
      )
      scrollDom.removeEventListener('scroll', handleScroll)
      editorView.destroy()
      if (editorViewRef.current === editorView) {
        editorViewRef.current = null
      }
    }
  }, [shouldSkipEditor, cancelPendingScrollRestore])

  // Dynamically reconfigure lineWrapping without remounting EditorView
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView || shouldSkipEditor) return
    editorView.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(lineWrap ? EditorView.lineWrapping : [])
    })
  }, [lineWrap, shouldSkipEditor])

  // Dynamically reconfigure unifiedMergeView collapseUnchanged via Compartment
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView || shouldSkipEditor) return
    if (mountedCollapseRef.current === collapseUnchanged) return
    mountedCollapseRef.current = collapseUnchanged
    const scrollDom = editorView.scrollDOM
    const savedTop = scrollDom.scrollTop
    const savedLeft = scrollDom.scrollLeft
    editorView.dispatch({
      effects: mergeCompartmentRef.current.reconfigure(
        buildUnifiedMergeExtension(normalizeDocNewlines(view.baselineContent), collapseUnchanged)
      )
    })
    const rafId = window.requestAnimationFrame(() => {
      if (editorViewRef.current !== editorView) return
      const maxTop = Math.max(0, scrollDom.scrollHeight - scrollDom.clientHeight)
      const maxLeft = Math.max(0, scrollDom.scrollWidth - scrollDom.clientWidth)
      scrollDom.scrollTop = Math.min(savedTop, maxTop)
      scrollDom.scrollLeft = Math.min(savedLeft, maxLeft)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [collapseUnchanged, shouldSkipEditor, view.baselineContent])

  // Incremental CM6 update on Hunk Accept/Revert/Refresh/Baseline change without destroying EditorView
  useEffect(() => {
    if (shouldSkipEditor) return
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

    // Preserve scroll position smoothly across incremental document/baseline updates,
    // unless a keyboard hunk advance is already queued to jump to the next hunk.
    cancelPendingScrollRestore()
    if (pendingAdvanceHunkRef.current !== null) return
    scrollRestoreRafRef.current = window.requestAnimationFrame(() => {
      scrollRestoreRafRef.current = null
      if (editorViewRef.current !== editorView) return
      const maxTop = Math.max(0, scrollDom.scrollHeight - scrollDom.clientHeight)
      const maxLeft = Math.max(0, scrollDom.scrollWidth - scrollDom.clientWidth)
      scrollDom.scrollTop = Math.min(savedTop, maxTop)
      scrollDom.scrollLeft = Math.min(savedLeft, maxLeft)
    })
    return () => cancelPendingScrollRestore()
  }, [relPath, view.baselineContent, view.diskContent, shouldSkipEditor, cancelPendingScrollRestore])

  // Sync per-hunk inline accept/revert controls inside CM6 without remounting EditorView
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView || shouldSkipEditor) return
    editorView.dispatch({
      effects: setInlineHunkControlsEffect.of(inlineHunkControlsConfig)
    })
  }, [inlineHunkControlsConfig, shouldSkipEditor])

  // Sync read-only search highlight decorations in CM6
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView || shouldSkipEditor) return
    if (!findOpen || findMatches.length === 0) {
      findActiveIndexRef.current = -1
      setFindActiveIndex(-1)
      editorView.dispatch({
        effects: setReadOnlySearchHighlightsEffect.of({ matches: [], activeIndex: -1 })
      })
      return
    }
    const prevIdx = findActiveIndexRef.current
    const nextIdx = prevIdx >= 0 && prevIdx < findMatches.length ? prevIdx : 0
    findActiveIndexRef.current = nextIdx
    setFindActiveIndex(nextIdx)
    editorView.dispatch({
      effects: setReadOnlySearchHighlightsEffect.of({
        matches: findMatches,
        activeIndex: nextIdx
      })
    })
  }, [findOpen, findMatches, shouldSkipEditor])

  const scrollToDocLine = useCallback(
    (lineNumber: number, highlight = true) => {
      const editorView = editorViewRef.current
      if (!editorView || editorView.state.doc.lines === 0) return
      cancelPendingScrollRestore()
      const clampedLine = Math.min(Math.max(1, lineNumber), editorView.state.doc.lines)
      const lineObj = editorView.state.doc.line(clampedLine)
      editorView.dispatch({
        effects: [
          ...(highlight ? [setFocusLineEffect.of(clampedLine)] : []),
          EditorView.scrollIntoView(lineObj.from, { y: 'center' })
        ]
      })
      if (highlight) {
        if (focusTimerRef.current !== null) {
          window.clearTimeout(focusTimerRef.current)
        }
        focusTimerRef.current = window.setTimeout(() => {
          focusTimerRef.current = null
          if (editorViewRef.current === editorView) {
            editorView.dispatch({ effects: setFocusLineEffect.of(null) })
          }
        }, 1400)
      }
    },
    [cancelPendingScrollRestore]
  )

  const scrollToSearchMatch = useCallback(
    (index: number) => {
      const editorView = editorViewRef.current
      if (!editorView || index < 0 || index >= findMatches.length) return
      cancelPendingScrollRestore()
      const target = findMatches[index]
      setFindActiveIndex(index)
      editorView.dispatch({
        effects: [
          setReadOnlySearchHighlightsEffect.of({ matches: findMatches, activeIndex: index }),
          EditorView.scrollIntoView(target.from, { y: 'center' })
        ]
      })
    },
    [findMatches, cancelPendingScrollRestore]
  )

  const handleStepFindMatch = useCallback(
    (direction: 'prev' | 'next') => {
      const nextIdx = stepMatchIndex(findActiveIndex, findMatches.length, direction)
      if (nextIdx >= 0) {
        scrollToSearchMatch(nextIdx)
      }
    },
    [findActiveIndex, findMatches.length, scrollToSearchMatch]
  )

  const openFindBar = useCallback((mode: CodeMirrorFindMode) => {
    if (shouldSkipEditor) return
    setFindMode(mode)
    if (mode === 'goto') {
      setFindQuery((prev) => (prev.trim().startsWith(':') ? prev : ':'))
    }
    setFindOpen(true)
    setFindFocusNonce((n) => n + 1)
  }, [shouldSkipEditor])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
    const editorView = editorViewRef.current
    if (editorView) {
      editorView.dispatch({
        effects: setReadOnlySearchHighlightsEffect.of({ matches: [], activeIndex: -1 })
      })
      editorView.focus()
    }
  }, [])

  const scrollToHunk = useCallback(
    (index: number) => {
      if (index < 0 || index >= view.hunks.length) return
      const hunk = view.hunks[index]
      removedHunkGapRef.current = null
      pendingRemovedHunkRef.current = null
      setActiveHunkIndex(index)
      const editorView = editorViewRef.current
      if (!editorView || editorView.state.doc.lines === 0) return

      cancelPendingScrollRestore()
      const target = resolveHunkScrollTarget(
        hunk,
        editorView.state.doc.lines,
        (lineNo) => {
          const line = editorView.state.doc.line(lineNo)
          return { from: line.from, to: line.to }
        },
        editorView.state.doc.length
      )

      const viewportHeight = editorView.scrollDOM.clientHeight
      const scrollEffect =
        !target.isPureDeletion && viewportHeight > 0
          ? EditorView.scrollIntoView(target.pos, {
              y: 'start',
              yMargin: Math.round(viewportHeight * 0.35)
            })
          : EditorView.scrollIntoView(target.pos, { y: 'center' })

      // Delegate positioning to CM6's native measure+scroll loop so viewport shifting,
      // .cm-deletedChunk / .cm-inline-hunk-bar widget measurement, and coordsAt alignment
      // stay pixel-accurate even immediately after hunk accept/revert mutations.
      editorView.dispatch({
        effects: [setFocusLineEffect.of(target.anchorLine), scrollEffect]
      })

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
    [view.hunks, cancelPendingScrollRestore]
  )

  // Horizontally scroll the active hunk chip into view inside `.diff-hunk-strip`
  useEffect(() => {
    if (activeHunkIndex < 0) return
    const strip = hunkStripRef.current
    if (!strip) return
    const activeChip = strip.querySelector<HTMLElement>('.diff-hunk-chip.active')
    if (activeChip && typeof activeChip.scrollIntoView === 'function') {
      activeChip.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    }
  }, [activeHunkIndex, view.hunks.length])

  // Reconcile hunk cursor after keyboard advance OR mouse-click inline accept/revert
  useEffect(() => {
    const pendingAdvanceIdx = pendingAdvanceHunkRef.current
    if (pendingAdvanceIdx !== null) {
      pendingAdvanceHunkRef.current = null
      pendingRemovedHunkRef.current = null
      removedHunkGapRef.current = null
      if (view.hunks.length === 0) {
        setActiveHunkIndex(-1)
        return
      }
      const nextIdx = Math.min(Math.max(0, pendingAdvanceIdx), view.hunks.length - 1)
      scrollToHunk(nextIdx)
      return
    }

    const pendingRemoved = pendingRemovedHunkRef.current
    if (pendingRemoved !== null) {
      const changed =
        view.hunks.length !== pendingRemoved.prevLength ||
        view.hunks[pendingRemoved.idx]?.id !== pendingRemoved.hunkId
      if (changed) {
        pendingRemovedHunkRef.current = null
        setActiveHunkIndex(-1)
        removedHunkGapRef.current = view.hunks.length > 0 ? pendingRemoved.idx : null
      }
    }
  }, [view.hunks, scrollToHunk])

  const navigateHunk = useCallback(
    (direction: 'prev' | 'next') => {
      const nextIdx = stepHunkIndexFromCursor(
        activeHunkIndex,
        view.hunks.length,
        direction,
        removedHunkGapRef.current
      )
      if (nextIdx >= 0) {
        scrollToHunk(nextIdx)
      }
    },
    [activeHunkIndex, view.hunks.length, scrollToHunk]
  )

  useEffect(() => {
    if (!entryHunk) return
    // Run after the mount-time scroll restoration, including for previously opened tabs.
    const frame = window.requestAnimationFrame(() => {
      const root = rootRef.current
      if (
        root &&
        isDiffRootVisible(root) &&
        !hasBlockingModalOpen() &&
        (document.activeElement === document.body || root.contains(document.activeElement))
      ) {
        const editor = editorViewRef.current
        if (editor) {
          editor.focus()
          scrollToHunk(entryHunk === 'first' ? 0 : view.hunks.length - 1)
        } else {
          root.focus({ preventScroll: true })
        }
      }
      onEntryHunkConsumed?.()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [entryHunk, onEntryHunkConsumed, scrollToHunk, view.hunks.length])

  const restoreDiffFocusIfLost = useCallback(() => {
    const root = rootRef.current
    if (!root || !isDiffRootVisible(root)) return
    const ownLayers =
      (findOpen ? 1 : 0) +
      (fileMenuOpen ? 1 : 0) +
      (reviewPopoverOpen ? 1 : 0) +
      (isCommentComposerOpen ? 1 : 0)
    if (hasBlockingModalOpen({ ownEscapeLayerCount: ownLayers })) return
    const activeEl = document.activeElement as HTMLElement | null
    const focusLostToBody =
      !activeEl ||
      !activeEl.isConnected ||
      activeEl === document.body ||
      activeEl === document.documentElement
    const focusOnDisabledOwnButton = Boolean(
      activeEl &&
        root.contains(activeEl) &&
        activeEl instanceof HTMLButtonElement &&
        activeEl.disabled
    )
    if (focusLostToBody || focusOnDisabledOwnButton) {
      root.focus({ preventScroll: true })
    }
  }, [findOpen, fileMenuOpen, reviewPopoverOpen, isCommentComposerOpen])

  const runAction = useCallback(
    async (fn?: () => Promise<void> | void, onError?: () => void, onStart?: () => void) => {
      if (!fn || busy || actionInFlightRef.current) return
      actionInFlightRef.current = true
      setBusy(true)
      setActionError(null)
      onStart?.()
      try {
        await fn()
      } catch (err) {
        onError?.()
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        actionInFlightRef.current = false
        if (mountedRef.current) {
          setBusy(false)
          window.requestAnimationFrame(() => restoreDiffFocusIfLost())
        }
      }
    },
    [busy, restoreDiffFocusIfLost]
  )

  const runConfirmedAction = useCallback(
    async (
      confirmOptions: Parameters<typeof confirmAction>[0],
      pickAction: (
        target: typeof latestActionTargetRef.current
      ) => (() => Promise<void> | void) | undefined
    ) => {
      if (busy || actionInFlightRef.current) return
      const snap = { ...latestActionTargetRef.current }
      actionInFlightRef.current = true
      setBusy(true)
      try {
        const confirmed = await confirmAction(confirmOptions)
        if (!confirmed || !mountedRef.current) return
        const latest = latestActionTargetRef.current
        if (
          latest.projectId !== snap.projectId ||
          latest.relPath !== snap.relPath ||
          latest.baselineSource !== snap.baselineSource ||
          latest.baselineSha256 !== snap.baselineSha256 ||
          latest.diskSha256 !== snap.diskSha256
        ) {
          pushToast({
            message: '文件或基线状态已变更，高危操作已自动取消，请确认后重试',
            tone: 'warn',
            durationMs: 3400
          })
          return
        }
        const fn = pickAction(latest)
        if (!fn) return
        setActionError(null)
        await fn()
      } catch (err) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        actionInFlightRef.current = false
        if (mountedRef.current) {
          setBusy(false)
          window.requestAnimationFrame(() => restoreDiffFocusIfLost())
        }
      }
    },
    [busy, restoreDiffFocusIfLost]
  )

  const runUndoAction = useCallback(() => {
    if (!onUndo || !allowRevert) return
    void runAction(onUndo, undefined, () => {
      removedHunkGapRef.current = null
      pendingRemovedHunkRef.current = null
      pendingAdvanceHunkRef.current = null
      setActiveHunkIndex(-1)
    })
  }, [onUndo, allowRevert, runAction])

  const handleOpenInExternalIde = useCallback(
    (line?: number) => {
      if (!allowExternalIde) return
      onOpenInExternalIde?.(line)
    },
    [allowExternalIde, onOpenInExternalIde]
  )

  const handleAdoptDiskAsBaseline = useCallback(() => {
    if (!allowRevert) return
    void runConfirmedAction(
      buildAdoptDiskAsBaselineConfirmOptions(relPath),
      (target) => target.onAcceptAll
    )
  }, [allowRevert, relPath, runConfirmedAction])

  const handleRevertAll = useCallback(() => {
    if (!allowRevert) return
    void runConfirmedAction(
      buildDiffRevertAllConfirmOptions(
        relPath,
        Boolean(view.externalConflict),
        view.baselineSource
      ),
      (target) => target.onRevertAll
    )
  }, [allowRevert, relPath, view.externalConflict, view.baselineSource, runConfirmedAction])

  inlineHunkCallbacksRef.current = {
    onSelectHunk: (idx) => {
      removedHunkGapRef.current = null
      setActiveHunkIndex(idx)
    },
    onAcceptHunk: (hunk, idx) => {
      if (!onAcceptHunk) return
      void runAction(
        () => onAcceptHunk(hunk.index),
        () => {
          pendingRemovedHunkRef.current = null
        },
        () => {
          pendingRemovedHunkRef.current = { idx, hunkId: hunk.id, prevLength: view.hunks.length }
        }
      )
    },
    onRevertHunk: (hunk, idx) => {
      if (!onRevertHunk || !allowRevert) return
      void runAction(
        () => onRevertHunk(hunk.index),
        () => {
          pendingRemovedHunkRef.current = null
        },
        () => {
          pendingRemovedHunkRef.current = { idx, hunkId: hunk.id, prevLength: view.hunks.length }
        }
      )
    },
    onAnnotateHunk: (hunk) => {
      const start = Math.max(1, hunk.newStart || 1)
      const end = Math.max(start, start + Math.max(0, hunk.newLines - 1))
      openCommentForRange(start, end)
    }
  }

  const rawShortcuts = useWorkspaceStore((s) => s.settings?.shortcuts)
  const shortcuts = useMemo(
    () => (rawShortcuts ? sanitizeShortcutSettings(rawShortcuts) : DEFAULT_SHORTCUT_SETTINGS),
    [rawShortcuts]
  )

  const changedFiles = useMemo(
    () => (!readOnlyCommitDiff && sessionChangedFiles ? sessionChangedFiles : []),
    [readOnlyCommitDiff, sessionChangedFiles]
  )
  const menuTestFileCount = useMemo(() => countTestFiles(changedFiles), [changedFiles])
  const visibleChangedFiles = useMemo(
    () => filterOutTestFiles(changedFiles, hideTestFilesInMenu),
    [changedFiles, hideTestFilesInMenu]
  )
  const previousFile = resolveAdjacentDiffFile(visibleChangedFiles, relPath, 'prev')
  const nextFile = resolveAdjacentDiffFile(visibleChangedFiles, relPath, 'next')
  const stepChangedFile = useCallback(
    (direction: 'prev' | 'next') => {
      const target = direction === 'next' ? nextFile : previousFile
      if (!target || !onSelectChangedFile) return
      setFileMenuOpen(false)
      void runAction(() => onSelectChangedFile(target.relPath, direction === 'next' ? 'first' : 'last'))
    },
    [nextFile, previousFile, onSelectChangedFile, runAction]
  )

  // Tab is local to hunk review; F7 remains available outside the editor.
  useEffect(() => {
    const ownLayers =
      (findOpen ? 1 : 0) +
      (fileMenuOpen ? 1 : 0) +
      (reviewPopoverOpen ? 1 : 0) +
      (isCommentComposerOpen ? 1 : 0)

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (!isDiffRootVisible(rootRef.current)) return
      if (hasBlockingModalOpen({ ownEscapeLayerCount: ownLayers })) return

      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const inDiffRoot = Boolean(targetEl && rootRef.current?.contains(targetEl))
      const inReviewSurface =
        inDiffRoot &&
        !isEditableKeyboardTarget(targetEl) &&
        (targetEl === rootRef.current ||
          hostRef.current?.contains(targetEl) ||
          hunkStripRef.current?.contains(targetEl))

      const diffNavAction =
        !findOpen && !fileMenuOpen && !reviewPopoverOpen && !isCommentComposerOpen
          ? resolveDiffNavigationShortcut({
              shortcuts,
              event: {
                key: e.key,
                code: e.code,
                ctrlKey: e.ctrlKey,
                altKey: e.altKey,
                shiftKey: e.shiftKey,
                metaKey: e.metaKey,
                isComposing: e.isComposing,
                keyCode: e.keyCode,
                defaultPrevented: e.defaultPrevented
              },
              inReviewSurface: Boolean(inReviewSurface),
              targetEditable: isEditableKeyboardTarget(e.target),
              canStepNextFile: Boolean(onSelectChangedFile && nextFile),
              canStepPrevFile: Boolean(onSelectChangedFile && previousFile),
              hasHunks: false
            })
          : null

      if (diffNavAction === 'next-file' || diffNavAction === 'prev-file') {
        e.preventDefault()
        if (!e.repeat) stepChangedFile(diffNavAction === 'next-file' ? 'next' : 'prev')
        return
      }
      if (shouldSkipEditor) return

      if (
        (e.key === 'Tab' || e.key === 'Escape') &&
        !e.defaultPrevented &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !findOpen &&
        !fileMenuOpen &&
        !reviewPopoverOpen &&
        !isCommentComposerOpen &&
        view.hunks.length > 0 &&
        inReviewSurface
      ) {
        e.preventDefault()
        if (e.key === 'Escape') {
          nextHunkButtonRef.current?.focus({ preventScroll: true })
        } else {
          editorViewRef.current?.focus()
          navigateHunk(e.shiftKey ? 'prev' : 'next')
        }
        return
      }

      // Read-only in-file search (Ctrl+F) & goto-line (Ctrl+G) when focused inside diff view
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && inDiffRoot) {
        const lower = e.key.toLowerCase()
        if (lower === 'f') {
          e.preventDefault()
          e.stopPropagation()
          openFindBar('find')
          return
        }
        if (lower === 'g') {
          e.preventDefault()
          e.stopPropagation()
          openFindBar('goto')
          return
        }
      }

      // Session / VCS Diff Undo shortcut: Ctrl+Z / Cmd+Z (works even after the last hunk is accepted/reverted)
      const targetIsFallbackBody =
        !targetEl ||
        !targetEl.isConnected ||
        targetEl === document.body ||
        targetEl === document.documentElement
      const undoBlockedByRemotePolicy = !allowRevert
      if (
        !undoBlockedByRemotePolicy &&
        shouldTriggerDiffUndoShortcut({
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          repeat: e.repeat,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          defaultPrevented: e.defaultPrevented,
          canMutateSession: canActionDiff,
          canUndo: Boolean(view.canUndo),
          hasUndoHandler: Boolean(onUndo),
          busy: busy || actionInFlightRef.current,
          hasBlockingModal: hasBlockingModalOpen({ ownEscapeLayerCount: ownLayers }),
          diffRootVisible: isDiffRootVisible(rootRef.current),
          targetEditable: isEditableKeyboardTarget(e.target) || isEditableKeyboardTarget(targetEl),
          targetInTerminal: Boolean(targetEl?.closest('.xterm, .terminal-panel')),
          targetInDiffOrWorkbench:
            inDiffRoot || Boolean(targetEl?.closest('.pane-slot-right, .right-workbench')),
          targetIsFallbackBody,
          targetInQuickEdit: Boolean(targetEl?.closest('[data-quick-edit-active="1"]')),
          hasActiveQuickEdit:
            typeof document !== 'undefined' &&
            Boolean(document.querySelector('[data-quick-edit-active="1"]'))
        })
      ) {
        e.preventDefault()
        e.stopPropagation()
        runUndoAction()
        return
      }

      // Focused Diff hunk review shortcuts: Alt+Enter (accept, session only), Alt+Backspace (revert, allowRevert-guarded)
      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        inDiffRoot &&
        !isEditableKeyboardTarget(e.target) &&
        canActionDiff &&
        view.hunks.length > 0 &&
        !busy
      ) {
        const targetIdx = activeHunkIndex >= 0 ? activeHunkIndex : 0
        const targetHunk = view.hunks[targetIdx]
        if (!targetHunk) return
        if (e.key === 'Enter' && canAcceptDiff && onAcceptHunk) {
          e.preventDefault()
          e.stopPropagation()
          void runAction(
            () => onAcceptHunk(targetHunk.index),
            () => {
              pendingAdvanceHunkRef.current = null
            },
            () => {
              pendingAdvanceHunkRef.current = targetIdx
            }
          )
          return
        }
        if (e.key === 'Backspace' && canRevertDiff && onRevertHunk) {
          e.preventDefault()
          e.stopPropagation()
          if (!allowRevert) return
          void runAction(
            () => onRevertHunk(targetHunk.index),
            () => {
              pendingAdvanceHunkRef.current = null
            },
            () => {
              pendingAdvanceHunkRef.current = targetIdx
            }
          )
          return
        }
      }

      if (reviewPopoverOpen || isCommentComposerOpen) return
      if (view.hunks.length === 0) return
      if (isEditableKeyboardTarget(e.target)) return
      const hunkNav = resolveDiffNavigationShortcut({
        shortcuts,
        event: {
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          defaultPrevented: e.defaultPrevented
        },
        inReviewSurface: false,
        targetEditable: false,
        canStepNextFile: false,
        canStepPrevFile: false,
        hasHunks: true
      })
      if (hunkNav === 'next-hunk' || hunkNav === 'prev-hunk') {
        e.preventDefault()
        navigateHunk(hunkNav === 'prev-hunk' ? 'prev' : 'next')
        return
      }
      if (rawShortcuts !== undefined) return
      if (e.key !== 'F7' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
      e.preventDefault()
      navigateHunk(e.shiftKey ? 'prev' : 'next')
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    shouldSkipEditor,
    findOpen,
    fileMenuOpen,
    reviewPopoverOpen,
    isCommentComposerOpen,
    openFindBar,
    canActionDiff,
    canAcceptDiff,
    canRevertDiff,
    view.baselineSource,
    view.hunks,
    view.canUndo,
    busy,
    activeHunkIndex,
    onAcceptHunk,
    onRevertHunk,
    onUndo,
    allowRevert,
    runAction,
    runUndoAction,
    onSelectChangedFile,
    nextFile,
    previousFile,
    stepChangedFile,
    shortcuts,
    rawShortcuts,
    navigateHunk
  ])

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

  const currentChangedIdx = useMemo(() => {
    if (visibleChangedFiles.length === 0) return -1
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    return visibleChangedFiles.findIndex(
      (item) => item.relPath.replace(/\\/g, '/').replace(/^\/+/, '') === norm
    )
  }, [visibleChangedFiles, relPath])

  const {
    selectionBar,
    handleQuickAddDiffToChat,
    handleQuickAskDiffInSideChat,
    handleWrappedHeaderContextMenu
  } = useDiffChatSelection({
    isDetachedWindow,
    shouldSkipEditor,
    isCommentComposerOpen,
    rootRef,
    editorViewRef,
    relPath,
    baselineSource: view.baselineSource,
    totalDocLines,
    targetIdeLine,
    normalizedDiskText,
    onAddQuoteToChat,
    onAskInSideChat,
    onHeaderContextMenuRef
  })

  return (
    <div ref={rootRef} className="diff-view-root" data-diff-view="1" tabIndex={-1}>
      <DiffToolbarHeader
        projectId={projectId}
        relPath={relPath}
        view={view}
        readOnlyCommitDiff={readOnlyCommitDiff}
        isDetachedWindow={isDetachedWindow}
        sessionId={sessionId}
        sessionTitle={sessionTitle}
        shouldSkipEditor={shouldSkipEditor}
        displayHunkCount={displayHunkCount}
        isOnlyLineEndingOrBom={eolBomInfo.isOnlyLineEndingOrBom}
        totalAdded={totalAdded}
        totalRemoved={totalRemoved}
        busy={busy}
        targetIdeLine={targetIdeLine}
        activeHunkIndex={activeHunkIndex}
        changedFiles={changedFiles}
        visibleChangedFiles={visibleChangedFiles}
        menuTestFileCount={menuTestFileCount}
        currentChangedIdx={currentChangedIdx}
        previousFile={previousFile}
        nextFile={nextFile}
        fileMenuOpen={fileMenuOpen}
        onToggleFileMenu={() => setFileMenuOpen((v) => !v)}
        onCloseFileMenu={() => setFileMenuOpen(false)}
        hideTestFilesInMenu={hideTestFilesInMenu}
        onHideTestFilesInMenuChange={setHideTestFilesInMenu}
        fileSwitcherRef={fileSwitcherRef}
        onStepChangedFile={stepChangedFile}
        onSelectChangedFile={
          onSelectChangedFile ? (targetRel) => void runAction(() => onSelectChangedFile(targetRel)) : undefined
        }
        isSvgDualMode={isSvgDualMode}
        svgViewMode={svgViewMode}
        onSvgViewModeChange={setSvgViewMode}
        isCommentComposerOpen={isCommentComposerOpen}
        onOpenCommentFromSelection={openCommentFromSelection}
        reviewPopoverRef={reviewPopoverRef}
        reviewPopoverOpen={reviewPopoverOpen}
        onToggleReviewPopover={() => setReviewPopoverOpen((v) => !v)}
        onCloseReviewPopover={() => setReviewPopoverOpen(false)}
        projectCommentsCount={projectComments.length}
        projectCommentsByFile={projectCommentsByFile}
        normalizedRelPath={normalizedRelPath}
        dispatchingComments={dispatchingComments}
        onClearAllComments={handleClearAllComments}
        onOpenCommentFile={onOpenCommentFile}
        onRemoveComment={handleRemoveComment}
        onDispatchComments={(mode) => void handleDispatchComments(mode)}
        findOpen={findOpen}
        onToggleFind={() => (findOpen ? closeFindBar() : openFindBar('find'))}
        collapseUnchanged={collapseUnchanged}
        onToggleCollapseUnchanged={onToggleCollapseUnchanged}
        lineWrap={lineWrap}
        onToggleLineWrap={onToggleLineWrap}
        onRevealInTree={onRevealInTree}
        onCopyRelPath={handleCopyRelPath}
        allowExternalIde={allowExternalIde}
        externalIdeDisabledReason={externalIdeDisabledReason}
        hasExternalIdeHandler={Boolean(onOpenInExternalIde)}
        onOpenInExternalIde={handleOpenInExternalIde}
        onRefresh={onRefresh ? () => void runAction(onRefresh) : undefined}
        onQuickAddToChat={onAddQuoteToChat ? handleQuickAddDiffToChat : undefined}
        onQuickAskInSideChat={onAskInSideChat ? handleQuickAskDiffInSideChat : undefined}
        onChangeBaselineSource={
          onChangeBaselineSource
            ? (source) => void runAction(() => onChangeBaselineSource(source))
            : undefined
        }
        hunkStripRef={hunkStripRef}
        onScrollToHunk={scrollToHunk}
        onHeaderContextMenu={onHeaderContextMenu ? handleWrappedHeaderContextMenu : undefined}
      />

      {/* Zero-dependency Read-Only Find (Ctrl+F) / Goto Line (Ctrl+G) Bar */}
      {!shouldSkipEditor && (
        <CodeMirrorFindBar
          open={findOpen}
          focusNonce={findFocusNonce}
          mode={findMode}
          query={findQuery}
          caseSensitive={findCaseSensitive}
          matches={findMatches}
          activeIndex={findActiveIndex}
          totalLines={totalDocLines}
          onQueryChange={setFindQuery}
          onToggleCaseSensitive={() => setFindCaseSensitive((v) => !v)}
          onStepMatch={handleStepFindMatch}
          onJumpToLine={(lineNo) => scrollToDocLine(lineNo, true)}
          onClose={closeFindBar}
        />
      )}

      <DiffNoticeBanners
        view={view}
        readOnlyCommitDiff={readOnlyCommitDiff}
        shouldSkipEditor={shouldSkipEditor}
        hasFileDiff={hasFileDiff}
        isOnlyLineEndingOrBom={eolBomInfo.isOnlyLineEndingOrBom}
        actionError={actionError}
        onDismissActionError={() => setActionError(null)}
        busy={busy}
        canMutateSession={canMutateSession}
        allowRevert={allowRevert}
        hasAcceptAll={Boolean(onAcceptAll)}
        onRefresh={onRefresh ? () => void runAction(onRefresh) : undefined}
        onAdoptDiskAsBaseline={handleAdoptDiskAsBaseline}
      />

      {/* Inline Diff Review Comment Composer Card (IME-safe, Escape closes card only) */}
      {projectId && commentComposer && !shouldSkipEditor && (
        <DiffCommentComposerCard
          relPath={relPath}
          composer={commentComposer}
          commentTextareaRef={commentTextareaRef}
          commentComposingRef={commentComposingRef}
          onTextChange={(nextText) =>
            setCommentComposer((prev) => (prev ? { ...prev, text: nextText } : null))
          }
          onCancel={() => setCommentComposer(null)}
          onSave={handleSaveCommentComposer}
        />
      )}

      {/* Per-File Pending Review Comments Strip */}
      {projectId && reconciledFileComments.length > 0 && !shouldSkipEditor && (
        <DiffFileCommentsBar
          reconciledFileComments={reconciledFileComments}
          projectCommentsCount={projectComments.length}
          collapsed={fileCommentsCollapsed}
          onToggleCollapsed={() => setFileCommentsCollapsed((v) => !v)}
          dispatchingComments={dispatchingComments}
          onDispatchComments={(mode) => void handleDispatchComments(mode)}
          onJumpToLine={(lineNo) => scrollToDocLine(lineNo, true)}
          onEditComment={handleEditComment}
          onRemoveComment={handleRemoveComment}
        />
      )}

      {/* Visual Image / SVG Diff Surface OR Binary File Card OR Large-File Content Omitted Card OR Full-File Inline Diff Surface */}
      {shouldSkipEditor ? (
        <DiffFallbackSurface
          relPath={relPath}
          view={view}
          showVisualImageDiff={showVisualImageDiff}
          isSvgDualMode={isSvgDualMode}
          isBinary={isBinary}
          isContentOmitted={isContentOmitted}
          imageCompareMode={imageCompareMode}
          onImageCompareModeChange={setImageCompareMode}
          imageToggleSide={imageToggleSide}
          onImageToggleSideChange={setImageToggleSide}
          onSwitchSvgToSource={() => setSvgViewMode('source')}
          displayHunkCount={displayHunkCount}
          totalAdded={totalAdded}
          totalRemoved={totalRemoved}
          targetIdeLine={targetIdeLine}
          busy={busy}
          allowExternalIde={allowExternalIde}
          externalIdeDisabledReason={externalIdeDisabledReason}
          hasExternalIdeHandler={Boolean(onOpenInExternalIde)}
          onOpenInExternalIde={handleOpenInExternalIde}
          onRefresh={onRefresh ? () => void runAction(onRefresh) : undefined}
          onContextMenu={
            onHeaderContextMenu
              ? (e) => handleWrappedHeaderContextMenu(e, targetIdeLine)
              : undefined
          }
        />
      ) : (
        <div
          ref={hostRef}
          className="diff-cm-host"
          onContextMenu={(e) => {
            if (!onHeaderContextMenuRef.current) return
            const editorView = editorViewRef.current
            let lineNo = targetIdeLine
            if (editorView) {
              const pos = editorView.posAtCoords({ x: e.clientX, y: e.clientY })
              if (pos !== null) {
                lineNo = editorView.state.doc.lineAt(pos).number
              }
            }
            handleWrappedHeaderContextMenu(e, lineNo)
          }}
        />
      )}

      <DiffFooterBar
        view={view}
        shouldSkipEditor={shouldSkipEditor}
        hunkCount={hunkCount}
        activeHunkIndex={activeHunkIndex}
        canActionDiff={canActionDiff}
        canAcceptDiff={canAcceptDiff}
        canRevertDiff={canRevertDiff}
        hasFileDiff={hasFileDiff}
        busy={busy}
        allowRevert={allowRevert}
        revertDisabledReason={revertDisabledReason}
        nextHunkButtonRef={nextHunkButtonRef}
        onNavigateHunk={navigateHunk}
        onUndo={runUndoAction}
        onRevertAll={handleRevertAll}
        onAcceptAll={() => void runAction(onAcceptAll)}
      />

      {selectionBar.toolbar && (
        <ChatSelectionToolbar
          position={selectionBar.toolbar.position}
          copied={selectionBar.copied}
          onAddToChat={selectionBar.handleAddToChat}
          onAskInSideChat={selectionBar.handleAskInSideChat}
          onCopy={selectionBar.handleCopy}
        />
      )}
    </div>
  )
}
