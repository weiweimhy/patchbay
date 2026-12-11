import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileWarning,
  FoldVertical,
  FolderSearch,
  Image as ImageIcon,
  Info,
  MessageSquarePlus,
  MessageSquareText,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Undo2,
  WrapText,
  X
} from 'lucide-react'
import {
  ChangeSet,
  Compartment,
  EditorState,
  type Extension,
  StateEffect,
  StateField
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, lineNumbers } from '@codemirror/view'
import { getOriginalDoc, originalDocChangeEffect, unifiedMergeView } from '@codemirror/merge'
import { DEFAULT_SHORTCUT_SETTINGS, sanitizeShortcutSettings } from '@shared/shortcuts'
import type {
  DiffBaselineSource,
  DiffHunk,
  DiffReviewDispatchMode,
  FileDiffSummary,
  FileDiffView
} from '@shared/types'
import { confirmAction } from '../stores/dialogStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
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
  type InlineHunkControlsConfig,
  type InlineHunkWidgetRenderArgs
} from '../utils/diffInlineHunkControls'
import { getModalEscapeStackSize, pushModalEscape } from '../utils/modalEscapeStack'
import {
  buildAdoptDiskAsBaselineConfirmOptions,
  buildDiffRevertAllConfirmOptions,
  canShowAdoptDiskBaselineAction,
  computeMinimalTextChange,
  detectLineEndingOrBomOnlyDiff,
  formatByteSize,
  resolveAdjacentDiffFile,
  resolveHunkScrollTarget,
  shouldTriggerDiffUndoShortcut,
  stepHunkIndexFromCursor
} from '../utils/workbenchHelpers'
import { resolveDiffNavigationShortcut } from '../utils/workbenchShortcuts'
import {
  diffReviewCommentsStore,
  formatCommentLineRange,
  formatDiffReviewCommentsMarkdown,
  formatImageByteDelta,
  normalizeReviewFilePath,
  reconcileDiffCommentLocation,
  resolveSvgDiffCapabilities,
  shouldIgnoreDiffCommentKeyEvent,
  useDiffReviewCommentsStore,
  type DiffReviewComment,
  type SvgDiffViewMode
} from '../utils/diffReviewCommentsStore'
import { filterOutTestFiles, countTestFiles } from '../utils/vcsUiHelpers'
import { CodeMirrorFindBar, type CodeMirrorFindMode } from './CodeMirrorFindBar'

const setFocusLineEffect = StateEffect.define<number | null>()

interface InlineHunkActionCallbacks {
  onSelectHunk: (idx: number) => void
  onAcceptHunk: (hunk: DiffHunk, idx: number) => void
  onRevertHunk: (hunk: DiffHunk, idx: number) => void
  onAnnotateHunk?: (hunk: DiffHunk) => void
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function createInlineActionIcon(kind: 'accept' | 'revert'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('cm-inline-hunk-btn-icon')

  if (kind === 'accept') {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', 'M20 6 9 17l-5-5')
    svg.appendChild(path)
  } else {
    const path1 = document.createElementNS(SVG_NS, 'path')
    path1.setAttribute('d', 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8')
    const path2 = document.createElementNS(SVG_NS, 'path')
    path2.setAttribute('d', 'M3 3v5h5')
    svg.appendChild(path1)
    svg.appendChild(path2)
  }

  return svg
}

function renderInlineHunkBarDOM(
  args: InlineHunkWidgetRenderArgs,
  callbacksRef: { current: InlineHunkActionCallbacks }
): HTMLElement {
  const {
    hunk,
    baselineSource,
    displayIdx,
    isActive,
    busy,
    allowRevert,
    revertDisabledReason,
    canAccept,
    canRevert
  } = args

  const bar = document.createElement('div')
  bar.className = isActive ? 'cm-inline-hunk-bar is-active' : 'cm-inline-hunk-bar'
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', `改动块 #${hunk.index + 1} 操作`)
  bar.dataset.hunkIndex = String(hunk.index)
  bar.dataset.hunkId = hunk.id

  const inner = document.createElement('div')
  inner.className = 'cm-inline-hunk-bar-inner'

  const capsule = document.createElement('div')
  capsule.className = 'cm-inline-hunk-capsule'

  const metaBtn = document.createElement('button')
  metaBtn.type = 'button'
  metaBtn.className = 'cm-inline-hunk-meta'
  metaBtn.title = `改动块 #${hunk.index + 1}（L${hunk.newStart} · 点击聚焦）`

  const indexSpan = document.createElement('span')
  indexSpan.className = 'cm-inline-hunk-index'
  indexSpan.textContent = `#${hunk.index + 1}`
  metaBtn.appendChild(indexSpan)

  if (hunk.oldLines > 0) {
    const delSpan = document.createElement('span')
    delSpan.className = 'cm-inline-hunk-stat cm-inline-hunk-stat--del'
    delSpan.textContent = `-${hunk.oldLines}`
    metaBtn.appendChild(delSpan)
  }

  if (hunk.newLines > 0) {
    const addSpan = document.createElement('span')
    addSpan.className = 'cm-inline-hunk-stat cm-inline-hunk-stat--add'
    addSpan.textContent = `+${hunk.newLines}`
    metaBtn.appendChild(addSpan)
  }

  metaBtn.addEventListener('mousedown', (e) => {
    e.stopPropagation()
  })
  metaBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    callbacksRef.current.onSelectHunk(displayIdx)
  })
  capsule.appendChild(metaBtn)

  const divider = document.createElement('span')
  divider.className = 'cm-inline-hunk-divider'
  divider.setAttribute('aria-hidden', 'true')
  capsule.appendChild(divider)

  const actions = document.createElement('div')
  actions.className = 'cm-inline-hunk-actions'

  if (canRevert) {
    const revertBtn = document.createElement('button')
    revertBtn.type = 'button'
    revertBtn.className = 'cm-inline-hunk-btn cm-inline-hunk-btn--revert'
    revertBtn.disabled = busy || !allowRevert
    revertBtn.title = allowRevert
      ? baselineSource === 'vcs'
        ? '撤回此改动块（还原至 VCS HEAD/BASE，自动备份至 trash/ 可 Undo · Alt+Backspace）'
        : '撤回此改动块（恢复至 Baseline，可 Undo · Alt+Backspace）'
      : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
    revertBtn.setAttribute('aria-label', `撤回改动块 #${hunk.index + 1}`)
    revertBtn.appendChild(createInlineActionIcon('revert'))
    const label = document.createElement('span')
    label.textContent = '撤回'
    revertBtn.appendChild(label)
    revertBtn.addEventListener('mousedown', (e) => {
      e.stopPropagation()
    })
    revertBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!allowRevert) return
      callbacksRef.current.onRevertHunk(hunk, displayIdx)
    })
    actions.appendChild(revertBtn)
  }

  if (canAccept) {
    const acceptBtn = document.createElement('button')
    acceptBtn.type = 'button'
    acceptBtn.className = 'cm-inline-hunk-btn cm-inline-hunk-btn--accept'
    acceptBtn.disabled = busy
    acceptBtn.title = '接受此改动块（合并进 Baseline · Alt+Enter）'
    acceptBtn.setAttribute('aria-label', `接受改动块 #${hunk.index + 1}`)
    acceptBtn.appendChild(createInlineActionIcon('accept'))
    const label = document.createElement('span')
    label.textContent = '接受'
    acceptBtn.appendChild(label)
    acceptBtn.addEventListener('mousedown', (e) => {
      e.stopPropagation()
    })
    acceptBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      callbacksRef.current.onAcceptHunk(hunk, displayIdx)
    })
    actions.appendChild(acceptBtn)
  }

  const commentBtn = document.createElement('button')
  commentBtn.type = 'button'
  commentBtn.className = 'cm-inline-hunk-btn cm-inline-hunk-btn--comment'
  commentBtn.title = `对改动块 #${hunk.index + 1} 添加审阅批注`
  commentBtn.setAttribute('aria-label', `对改动块 #${hunk.index + 1} 添加审阅批注`)
  const commentLabel = document.createElement('span')
  commentLabel.textContent = '批注'
  commentBtn.appendChild(commentLabel)
  commentBtn.addEventListener('mousedown', (e) => {
    e.stopPropagation()
  })
  commentBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    callbacksRef.current.onAnnotateHunk?.(hunk)
  })
  actions.appendChild(commentBtn)

  capsule.appendChild(actions)
  inner.appendChild(capsule)
  bar.appendChild(inner)
  return bar
}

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

function buildUnifiedMergeExtension(originalText: string, collapseUnchanged: boolean): Extension {
  return unifiedMergeView({
    original: originalText,
    mergeControls: false,
    highlightChanges: true,
    gutter: true,
    ...(collapseUnchanged ? { collapseUnchanged: { margin: 3, minSize: 4 } } : {})
  })
}

function hasBlockingModalOverlay(ownEscapeLayerCount: number): boolean {
  if (typeof document === 'undefined') return false
  if (document.querySelector('[aria-modal="true"], .modal-backdrop')) return true
  return getModalEscapeStackSize() > ownEscapeLayerCount
}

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

function isDiffRootVisible(root: HTMLElement | null): boolean {
  if (!root || !root.isConnected) return false
  if (root.closest('.app-shell.right-collapsed, [aria-hidden="true"], [hidden]')) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(root)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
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
  externalIdeDisabledReason = null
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
  const dispatchingCommentsRef = useRef(false)
  const clearingCommentsRef = useRef(false)
  const commentComposingRef = useRef(false)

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

  // Inline diff review comments state (P9.1)
  const [commentComposer, setCommentComposer] = useState<{
    editingId: string | null
    startLine: number
    endLine: number
    lineSnippet: string
    text: string
  } | null>(null)
  const [fileCommentsCollapsed, setFileCommentsCollapsed] = useState(false)
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [dispatchingComments, setDispatchingComments] = useState(false)
  const reviewPopoverRef = useRef<HTMLDivElement | null>(null)
  const commentTextareaRef = useRef<HTMLTextAreaElement | null>(null)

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

  // Read-only in-file search (Ctrl+F) & goto-line (Ctrl+G) state
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findMode, setFindMode] = useState<CodeMirrorFindMode>('find')
  const [findQuery, setFindQuery] = useState('')
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findActiveIndex, setFindActiveIndex] = useState(-1)
  const findActiveIndexRef = useRef(-1)
  findActiveIndexRef.current = findActiveIndex

  const isCommentComposerOpen = Boolean(commentComposer)
  const commentComposerTargetKey = commentComposer
    ? `${commentComposer.editingId ?? 'new'}:${commentComposer.startLine}:${commentComposer.endLine}`
    : ''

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
    setCommentComposer(null)
  }, [projectId, relPath, view.baselineSource])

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
      (activeHunkIndex >= 0 ? view.hunks[activeHunkIndex]?.newStart : undefined) ??
      view.hunks[0]?.newStart ??
      1
    openCommentForRange(anchorLine, anchorLine)
  }, [activeHunkIndex, view.hunks, openCommentForRange])

  const openCommentForLineRef = useRef(openCommentForRange)
  openCommentForLineRef.current = openCommentForRange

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
    [projectId, projectComments, onDispatchReviewComments]
  )

  const reconciledFileComments = useMemo(
    () =>
      fileComments.map((item) => ({
        item,
        location: reconcileDiffCommentLocation(item, normalizedDiskText)
      })),
    [fileComments, normalizedDiskText]
  )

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
        EditorView.domEventHandlers({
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
        }),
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
  }, [shouldSkipEditor])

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
      if (root && isDiffRootVisible(root) && !hasBlockingModalOverlay(0) &&
          (document.activeElement === document.body || root.contains(document.activeElement))) {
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
    if (hasBlockingModalOverlay(ownLayers)) return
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

  const changedFiles = !readOnlyCommitDiff && sessionChangedFiles ? sessionChangedFiles : []
  const menuTestFileCount = useMemo(() => countTestFiles(changedFiles), [changedFiles])
  const visibleChangedFiles = useMemo(
    () => filterOutTestFiles(changedFiles, hideTestFilesInMenu),
    [changedFiles, hideTestFilesInMenu]
  )
  const previousFile = resolveAdjacentDiffFile(visibleChangedFiles, relPath, 'prev')
  const nextFile = resolveAdjacentDiffFile(visibleChangedFiles, relPath, 'next')
  const stepChangedFile = useCallback((direction: 'prev' | 'next') => {
    const target = direction === 'next' ? nextFile : previousFile
    if (!target || !onSelectChangedFile) return
    setFileMenuOpen(false)
    void runAction(() => onSelectChangedFile(target.relPath, direction === 'next' ? 'first' : 'last'))
  }, [nextFile, previousFile, onSelectChangedFile, runAction])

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
      if (hasBlockingModalOverlay(ownLayers)) return

      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const inDiffRoot = Boolean(targetEl && rootRef.current?.contains(targetEl))
      const inReviewSurface = inDiffRoot && !isEditableKeyboardTarget(targetEl) &&
        (targetEl === rootRef.current || hostRef.current?.contains(targetEl) ||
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
        !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey &&
        !findOpen && !fileMenuOpen && !reviewPopoverOpen && !isCommentComposerOpen && view.hunks.length > 0 &&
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
          hasBlockingModal: hasBlockingModalOverlay(ownLayers),
          diffRootVisible: isDiffRootVisible(rootRef.current),
          targetEditable: isEditableKeyboardTarget(e.target) || isEditableKeyboardTarget(targetEl),
          targetInTerminal: Boolean(targetEl?.closest('.xterm, .terminal-panel')),
          targetInDiffOrWorkbench:
            inDiffRoot || Boolean(targetEl?.closest('.pane-slot-right, .right-workbench')),
          targetIsFallbackBody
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

  return (
    <div ref={rootRef} className="diff-view-root" data-diff-view="1" tabIndex={-1}>
      {/* Compact Two-Row Diff Toolbar for narrow-pane readability */}
      <div
        className="diff-toolbar"
        onContextMenu={(e) => {
          if (!onHeaderContextMenu) return
          onHeaderContextMenu(e, targetIdeLine)
        }}
      >
        {/* Row 1: Path, badges, session changed-file switcher & utility icons */}
        <div className="diff-toolbar-row diff-toolbar-row--primary">
          <div className="diff-toolbar-left">
            <span className="diff-toolbar-path" title={relPath}>
              {relPath}
            </span>
            <span className="badge">{view.lineEnding}</span>
            {view.encoding && view.encoding !== 'utf-8' && view.encoding !== 'binary' && (
              <span
                className="badge"
                title={`检测到文本编码：${view.encoding.toUpperCase()}`}
              >
                {view.encoding.toUpperCase()}
              </span>
            )}
            <span className="badge">{displayHunkCount} Hunks</span>
            {eolBomInfo.isOnlyLineEndingOrBom && (
              <span
                className="badge diff-eol-badge"
                title="仅换行符（CRLF ↔ LF）或 UTF-8 BOM 变更"
              >
                仅换行/BOM
              </span>
            )}
            {(totalAdded > 0 || totalRemoved > 0) && (
              <span className="diff-stats-pill" title={`新增 ${totalAdded} 行，删除 ${totalRemoved} 行`}>
                <span className="diff-stat-add">+{totalAdded}</span>
                <span className="diff-stat-del">-{totalRemoved}</span>
              </span>
            )}
          </div>

          <div className="diff-toolbar-right">
            {changedFiles.length > 0 && onSelectChangedFile && (
              <div ref={fileSwitcherRef} className="diff-file-switcher">
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  disabled={busy || !previousFile}
                  title="上一个会话变更文件（Ctrl+PageUp）"
                  aria-label="上一个会话变更文件"
                  onClick={() => stepChangedFile('prev')}
                >
                  <ChevronLeft size={13} />
                </button>
                <button
                  type="button"
                  className={`ghost diff-file-switcher-trigger ${fileMenuOpen ? 'is-active' : ''}`}
                  aria-haspopup="menu"
                  aria-expanded={fileMenuOpen}
                  title="查看并切换当前会话变更文件"
                  onClick={() => setFileMenuOpen((v) => !v)}
                >
                  <span>
                    变更{' '}
                    {currentChangedIdx >= 0
                      ? `${currentChangedIdx + 1}/${visibleChangedFiles.length}`
                      : `(${visibleChangedFiles.length})`}
                  </span>
                  <ChevronDown size={11} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  disabled={busy || !nextFile}
                  title="下一个会话变更文件（Ctrl+PageDown）"
                  aria-label="下一个会话变更文件"
                  onClick={() => stepChangedFile('next')}
                >
                  <ChevronRight size={13} />
                </button>

                {fileMenuOpen && (
                  <div className="diff-file-switcher-menu" role="menu" aria-label="当前会话变更文件列表">
                    <div className="diff-file-switcher-menu-header">
                      <span>
                        当前会话变更文件 ({visibleChangedFiles.length}
                        {hideTestFilesInMenu && menuTestFileCount > 0 ? `/${changedFiles.length}` : ''})
                      </span>
                      <label
                        className={`diff-hide-tests-chip ${hideTestFilesInMenu ? 'is-active' : ''}`}
                        title={
                          menuTestFileCount > 0
                            ? `勾选隐藏测试文件（共 ${menuTestFileCount} 个测试文件，匹配 *.test.* / *.spec.* / tests/ / __tests__/ 等）`
                            : '勾选隐藏测试文件（当前列表暂无测试文件，勾选后新出现的测试文件也会自动隐藏）'
                        }
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          className="diff-hide-tests-checkbox"
                          checked={hideTestFilesInMenu}
                          onChange={(e) => setHideTestFilesInMenu(e.target.checked)}
                        />
                        <span>隐藏测试文件 ({menuTestFileCount})</span>
                      </label>
                    </div>
                    <div className="diff-file-switcher-menu-list">
                      {visibleChangedFiles.length === 0 ? (
                        <div className="diff-file-switcher-empty">
                          当前变更均为测试文件
                        </div>
                      ) : (
                        visibleChangedFiles.map((item) => {
                          const isCurrent = item.relPath === relPath
                          return (
                            <button
                              key={item.relPath}
                              type="button"
                              role="menuitem"
                              className={`diff-file-switcher-item ${isCurrent ? 'active' : ''}`}
                              title={item.relPath}
                              onClick={() => {
                                setFileMenuOpen(false)
                                void runAction(() => onSelectChangedFile(item.relPath))
                              }}
                            >
                              <span className="ellipsis diff-file-switcher-path">{item.relPath}</span>
                              <span className="diff-file-switcher-stats">
                                {item.statsSkipped ? (
                                  <span className="badge">大文件</span>
                                ) : !item.hasBaseline ? (
                                  <span
                                    className="badge"
                                    title="并发修改或缺少会话基线，仅只读审阅"
                                  >
                                    只读
                                  </span>
                                ) : (
                                  <>
                                    <span className="diff-stat-add">+{item.addedLineCount}</span>
                                    <span className="diff-stat-del">-{item.removedLineCount}</span>
                                  </>
                                )}
                              </span>
                            </button>
                          )
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {isSvgDualMode && (
              <div
                className="mode-lock diff-svg-mode-switch"
                role="group"
                aria-label="SVG Diff 视图模式切换"
                data-testid="svg-diff-mode-switch"
              >
                <button
                  type="button"
                  className={svgViewMode === 'visual' ? 'active' : ''}
                  aria-pressed={svgViewMode === 'visual'}
                  title="安全隔离的 SVG 视觉对比（禁用文本逐块写回）"
                  onClick={() => setSvgViewMode('visual')}
                >
                  <Eye size={12} />
                  <span>视觉对比</span>
                </button>
                <button
                  type="button"
                  className={svgViewMode === 'source' ? 'active' : ''}
                  aria-pressed={svgViewMode === 'source'}
                  title="切换为源码内联 Diff（支持逐块接受 / 撤回与行内批注）"
                  onClick={() => setSvgViewMode('source')}
                >
                  <Code2 size={12} />
                  <span>源码 Diff</span>
                </button>
              </div>
            )}

            {projectId && !shouldSkipEditor && (
              <button
                type="button"
                className={`ghost diff-add-comment-btn ${commentComposer ? 'is-active' : ''}`}
                title="对当前行或选中代码行添加审阅批注（也可直接点击左侧行号）"
                aria-label="添加行内审阅批注"
                onClick={openCommentFromSelection}
              >
                <MessageSquarePlus size={12} />
                <span>批注</span>
              </button>
            )}

            {projectId && projectComments.length > 0 && (
              <div ref={reviewPopoverRef} className="diff-review-capsule-wrap">
                <button
                  type="button"
                  className={`diff-review-capsule ${reviewPopoverOpen ? 'is-active' : ''}`}
                  aria-haspopup="dialog"
                  aria-expanded={reviewPopoverOpen}
                  title={`查看并回发当前项目的 ${projectComments.length} 条待发 Diff 审阅批注`}
                  onClick={() => setReviewPopoverOpen((v) => !v)}
                >
                  <MessageSquareText size={12} />
                  <span>待发批注 ({projectComments.length})</span>
                </button>

                {reviewPopoverOpen && (
                  <div
                    className="diff-review-popover"
                    role="dialog"
                    aria-label="待发 Diff 审阅批注汇总"
                  >
                    <div className="diff-review-popover-header">
                      <span>待发审阅批注 ({projectComments.length})</span>
                      <button
                        type="button"
                        className="ghost diff-review-clear-btn"
                        disabled={dispatchingComments}
                        onClick={() => {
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
                        }}
                      >
                        清空全部
                      </button>
                    </div>
                    <div className="diff-review-popover-list">
                      {projectCommentsByFile.map(([file, items]) => (
                        <div key={file} className="diff-review-popover-group">
                          <button
                            type="button"
                            className="diff-review-popover-file"
                            title={`打开 ${file} 的 Diff`}
                            onClick={() => {
                              setReviewPopoverOpen(false)
                              if (file !== normalizedRelPath) {
                                void onOpenCommentFile?.(file)
                              }
                            }}
                          >
                            <span className="ellipsis">{file}</span>
                            <span className="badge">{items.length}</span>
                          </button>
                          {items.map((c) => (
                            <div key={c.id} className="diff-review-popover-item">
                              <div className="diff-review-popover-item-head">
                                <span className="badge">
                                  {formatCommentLineRange(c.startLine, c.endLine)}
                                </span>
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm"
                                  title="删除此批注"
                                  aria-label="删除此批注"
                                  onClick={() =>
                                    diffReviewCommentsStore.getState().removeComment(projectId, c.id)
                                  }
                                >
                                  <Trash2 size={11} />
                                </button>
                              </div>
                              <p className="diff-review-popover-item-text">{c.comment}</p>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                    <div className="diff-review-popover-actions">
                      <button
                        type="button"
                        className="ghost"
                        disabled={dispatchingComments}
                        title={
                          isDetachedWindow
                            ? '将全部待发批注汇总插入主窗口目标会话输入框'
                            : '将全部待发批注汇总插入当前会话输入框'
                        }
                        onClick={() => void handleDispatchComments('insert')}
                      >
                        汇总插入输入框
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={dispatchingComments}
                        title={
                          isDetachedWindow
                            ? '将全部待发批注一键发送给主窗口当前项目活跃会话'
                            : '将全部待发批注一键发送给当前会话'
                        }
                        onClick={() => void handleDispatchComments('send')}
                      >
                        <Send size={12} />
                        <span>{dispatchingComments ? '发送中…' : '一键发送给当前会话'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {!shouldSkipEditor && (
              <>
                <button
                  type="button"
                  className={`icon-btn icon-btn-sm ${findOpen ? 'is-active' : ''}`}
                  title="文件内只读查找 (Ctrl+F) / 跳行 (Ctrl+G)"
                  aria-label="文件内查找"
                  aria-pressed={findOpen}
                  onClick={() => (findOpen ? closeFindBar() : openFindBar('find'))}
                >
                  <Search size={13} />
                </button>
                {onToggleCollapseUnchanged && (
                  <button
                    type="button"
                    className={`icon-btn icon-btn-sm ${collapseUnchanged ? 'is-active' : ''}`}
                    title={collapseUnchanged ? '展开全部未改动行' : '折叠未改动行'}
                    aria-label="折叠未改动行"
                    aria-pressed={collapseUnchanged}
                    onClick={onToggleCollapseUnchanged}
                  >
                    <FoldVertical size={13} />
                  </button>
                )}
                {onToggleLineWrap && (
                  <button
                    type="button"
                    className={`icon-btn icon-btn-sm ${lineWrap ? 'is-active' : ''}`}
                    title={lineWrap ? '关闭自动换行' : '开启自动换行'}
                    aria-label="切换自动换行"
                    aria-pressed={lineWrap}
                    onClick={onToggleLineWrap}
                  >
                    <WrapText size={13} />
                  </button>
                )}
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

        {/* Row 2: Baseline switcher, session context & compact quick-jump hunk pills */}
        {((!readOnlyCommitDiff && onChangeBaselineSource) ||
          (!shouldSkipEditor && view.hunks.length > 0)) && (
          <div className="diff-toolbar-row diff-toolbar-row--secondary">
            <div className="diff-toolbar-left">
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

            {!shouldSkipEditor && view.hunks.length > 0 && (
              <div
                ref={hunkStripRef}
                className="diff-hunk-jump-strip"
                role="navigation"
                aria-label="改动块快速定位"
              >
                <span className="diff-hunk-jump-label">定位</span>
                {view.hunks.map((h, idx) => (
                  <button
                    key={h.id}
                    type="button"
                    className={`diff-hunk-chip ${activeHunkIndex === idx ? 'active' : ''}`}
                    onClick={() => scrollToHunk(idx)}
                    onContextMenu={(e) => {
                      if (!onHeaderContextMenu) return
                      onHeaderContextMenu(e, h.newStart)
                    }}
                    title={`跳转到改动块 #${h.index + 1}（L${h.newStart} · -${h.oldLines}/+${h.newLines}）；右键可在外部 IDE 打开`}
                  >
                    <span className="diff-hunk-chip-idx">#{h.index + 1}</span>
                    <span className="diff-hunk-chip-line">L{h.newStart}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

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

      {/* Review Completed Banner */}
      {!hasFileDiff && !shouldSkipEditor && (
        <div className="diff-notice-banner diff-notice-success">
          <CheckCircle2 size={13} />
          <span>当前文件无未决改动（审阅已完成）。</span>
        </div>
      )}

      {/* GB18030 Read-Only Encoding Notice */}
      {!shouldSkipEditor && view.encoding === 'gb18030' && (
        <div className="diff-notice-banner diff-notice-info">
          <Info size={13} />
          <span>
            检测到 GB18030 / GBK 中文旧编码，已自动无乱码解码预览；为防止破坏原文件编码，仅支持只读 Diff 审阅。
          </span>
        </div>
      )}

      {/* Pure CRLF/LF or UTF-8 BOM Difference Notice */}
      {eolBomInfo.isOnlyLineEndingOrBom && (
        <div className="diff-notice-banner diff-notice-info">
          <Info size={13} />
          <span>
            仅换行符（CRLF ↔ LF）或 UTF-8 BOM 变更，文本正文内容完全一致（编辑器中无可视行差异）。
          </span>
        </div>
      )}

      {/* Baseline unavailable / action error notices */}
      {!readOnlyCommitDiff && view.baselineSource === 'session' && view.baselineState === 'unavailable' && (
        <div className="diff-notice-banner diff-notice-muted">
          当前文件缺少可靠的 Session Baseline 快照（未捕获或已过期），已自动禁用写回/回撤以防误删。
        </div>
      )}
      {!readOnlyCommitDiff &&
        !shouldSkipEditor &&
        view.baselineSource === 'vcs' &&
        view.baselineState === 'unavailable' && (
          <div className="diff-notice-banner diff-notice-muted">
            当前文件暂无 VCS HEAD/BASE 基线（如未跟踪新文件或非版本控制仓库），仅只读对比；如需清理未跟踪文件可在 VCS 面板执行安全 Discard。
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
          <span className="diff-notice-warn-text">
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>
              检测到外部程序或新 Turn 修改了磁盘文件，已保留旧 Baseline；全部回撤将覆盖外部改动。
            </span>
          </span>
          <div className="diff-notice-actions">
            {onRefresh && (
              <button type="button" disabled={busy} onClick={() => void runAction(onRefresh)}>
                刷新磁盘视图
              </button>
            )}
            {canShowAdoptDiskBaselineAction({
              externalConflict: Boolean(view.externalConflict),
              canMutateSession,
              allowRevert,
              hasAcceptAll: Boolean(onAcceptAll)
            }) && (
              <button
                type="button"
                className="diff-notice-adopt-btn"
                disabled={busy}
                title="保留当前磁盘内容（含外部手改）并确认为新的 Session Baseline"
                onClick={() => {
                  if (!allowRevert) return
                  void runConfirmedAction(
                    buildAdoptDiskAsBaselineConfirmOptions(relPath),
                    (target) => target.onAcceptAll
                  )
                }}
              >
                <Check size={12} />
                采纳当前磁盘为新基线
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Diff Review Comment Composer Card (IME-safe, Escape closes card only) */}
      {projectId && commentComposer && !shouldSkipEditor && (
        <div
          className="diff-comment-editor"
          role="region"
          aria-label="行内审阅批注输入卡片"
        >
          <div className="diff-comment-editor-head">
            <span className="diff-comment-editor-loc">
              <MessageSquarePlus size={12} />
              <span>
                {commentComposer.editingId ? '编辑审阅批注' : '添加审阅批注'} ·{' '}
                <code>
                  {relPath}:{formatCommentLineRange(commentComposer.startLine, commentComposer.endLine)}
                </code>
              </span>
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="取消 (Esc)"
              aria-label="取消审阅批注"
              onClick={() => setCommentComposer(null)}
            >
              <X size={12} />
            </button>
          </div>
          {commentComposer.lineSnippet.trim() && (
            <pre className="diff-comment-snippet">{commentComposer.lineSnippet}</pre>
          )}
          <textarea
            ref={commentTextareaRef}
            rows={2}
            className="diff-comment-textarea"
            placeholder="输入针对此代码行的修改建议（Ctrl+Enter 保存，Esc 取消）..."
            value={commentComposer.text}
            onChange={(e) =>
              setCommentComposer((prev) => (prev ? { ...prev, text: e.target.value } : null))
            }
            onCompositionStart={() => {
              commentComposingRef.current = true
            }}
            onCompositionEnd={() => {
              commentComposingRef.current = false
            }}
            onKeyDown={(e) => {
              if (commentComposingRef.current || shouldIgnoreDiffCommentKeyEvent(e.nativeEvent)) {
                if (e.key === 'Escape' || e.keyCode === 27 || e.keyCode === 229) {
                  e.stopPropagation()
                  e.nativeEvent.stopPropagation?.()
                }
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setCommentComposer(null)
                return
              }
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                handleSaveCommentComposer()
              }
            }}
          />
          <div className="diff-comment-editor-actions">
            <span className="diff-comment-editor-hint">草稿自动跨窗持久化，刷新 Diff 不丢失</span>
            <div className="diff-comment-editor-btns">
              <button type="button" className="ghost" onClick={() => setCommentComposer(null)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={!commentComposer.text.trim()}
                onClick={handleSaveCommentComposer}
              >
                {commentComposer.editingId ? '保存修改' : '保存批注'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Per-File Pending Review Comments Strip */}
      {projectId && reconciledFileComments.length > 0 && !shouldSkipEditor && (
        <div className="diff-file-comments-bar" role="region" aria-label="本文件待发审阅批注">
          <div className="diff-file-comments-head">
            <button
              type="button"
              className="ghost diff-file-comments-toggle"
              aria-expanded={!fileCommentsCollapsed}
              onClick={() => setFileCommentsCollapsed((v) => !v)}
            >
              <MessageSquareText size={12} />
              <span>本文件批注 ({reconciledFileComments.length})</span>
              {fileCommentsCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
            <div className="diff-file-comments-head-actions">
              <button
                type="button"
                className="ghost"
                disabled={dispatchingComments}
                onClick={() => void handleDispatchComments('insert')}
              >
                插入输入框
              </button>
              <button
                type="button"
                className="primary"
                disabled={dispatchingComments}
                onClick={() => void handleDispatchComments('send')}
              >
                <Send size={11} />
                <span>发送全部 ({projectComments.length})</span>
              </button>
            </div>
          </div>
          {!fileCommentsCollapsed && (
            <div className="diff-file-comments-list">
              {reconciledFileComments.map(({ item, location }) => (
                <div key={item.id} className="diff-file-comment-row">
                  <button
                    type="button"
                    className="badge diff-comment-loc-btn"
                    title={
                      location.snippetMatched
                        ? location.drifted
                          ? `原行 ${formatCommentLineRange(item.startLine, item.endLine)}，刷新后定位至 ${formatCommentLineRange(location.anchorStartLine, location.anchorEndLine)}（点击跳转）`
                          : `跳转到 ${formatCommentLineRange(location.anchorStartLine, location.anchorEndLine)}`
                        : '原代码行已变动，保留摘录引用（点击跳转附近行）'
                    }
                    onClick={() => scrollToDocLine(location.anchorStartLine, true)}
                  >
                    {formatCommentLineRange(location.anchorStartLine, location.anchorEndLine)}
                    {!location.snippetMatched ? ' · 已变动' : location.drifted ? ' · 已追踪' : ''}
                  </button>
                  <span className="diff-file-comment-body" title={item.comment}>
                    {item.comment}
                  </span>
                  <div className="diff-file-comment-actions">
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title="编辑此批注"
                      aria-label="编辑此批注"
                      onClick={() =>
                        setCommentComposer({
                          editingId: item.id,
                          startLine: item.startLine,
                          endLine: item.endLine,
                          lineSnippet: item.lineSnippet,
                          text: item.comment
                        })
                      }
                    >
                      <Pencil size={11} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title="删除此批注"
                      aria-label="删除此批注"
                      onClick={() =>
                        diffReviewCommentsStore.getState().removeComment(projectId, item.id)
                      }
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Visual Image / SVG Diff Surface OR Binary File Card OR Large-File Content Omitted Card OR Full-File Inline Diff Surface */}
      {showVisualImageDiff && view.imageDiff ? (
        <div className="diff-image-compare" data-testid="diff-image-compare">
          <div className="diff-image-compare-bar">
            <div className="diff-image-compare-meta">
              <ImageIcon size={13} />
              <span className="badge">{view.imageDiff.mimeType.replace('image/', '').toUpperCase()}</span>
              <span className="diff-image-size-delta">
                {formatImageByteDelta(view.imageDiff.beforeBytes, view.imageDiff.afterBytes)}
              </span>
              {isSvgDualMode && (
                <span className="diff-image-svg-guard-hint">
                  安全 &lt;img&gt; 隔离渲染 · 视觉态已禁用文本逐块写回
                </span>
              )}
            </div>
            {!view.imageDiff.tooLarge && (
              <div className="mode-lock diff-image-layout-switch" role="group" aria-label="图片对比模式">
                <button
                  type="button"
                  className={imageCompareMode === 'side-by-side' ? 'active' : ''}
                  aria-pressed={imageCompareMode === 'side-by-side'}
                  onClick={() => setImageCompareMode('side-by-side')}
                >
                  并排
                </button>
                <button
                  type="button"
                  className={imageCompareMode === 'toggle' ? 'active' : ''}
                  aria-pressed={imageCompareMode === 'toggle'}
                  onClick={() => setImageCompareMode('toggle')}
                >
                  切换
                </button>
              </div>
            )}
          </div>

          {view.imageDiff.tooLarge ? (
            <div className="diff-omitted-wrap">
              <div className="diff-omitted-card">
                <div className="diff-omitted-icon">
                  <FileWarning size={26} />
                </div>
                <h4 className="diff-omitted-title">图片超出 5MB 预览上限</h4>
                <p className="diff-omitted-desc">
                  为避免大体积图片占用过高内存，单边超过{' '}
                  {formatByteSize(view.imageDiff.maxBytes ?? 5 * 1024 * 1024)} 的图片不直接渲染预览。
                </p>
                <div className="diff-omitted-meta">
                  <div className="diff-omitted-metric">
                    <span className="diff-omitted-metric-label">变更前体积</span>
                    <strong>{formatByteSize(view.imageDiff.beforeBytes)}</strong>
                  </div>
                  <div className="diff-omitted-metric">
                    <span className="diff-omitted-metric-label">变更后体积</span>
                    <strong>{formatByteSize(view.imageDiff.afterBytes)}</strong>
                  </div>
                </div>
                <div className="diff-omitted-actions">
                  {isSvgDualMode && (
                    <button
                      type="button"
                      className="primary"
                      onClick={() => setSvgViewMode('source')}
                    >
                      <Code2 size={13} />
                      切换源码 Diff
                    </button>
                  )}
                  {onOpenInExternalIde && (
                    <button
                      type="button"
                      className={isSvgDualMode ? undefined : 'primary'}
                      disabled={busy || !allowExternalIde}
                      onClick={() => {
                        if (!allowExternalIde) return
                        onOpenInExternalIde(1)
                      }}
                    >
                      <ExternalLink size={13} />
                      在外部 IDE 中打开
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : imageCompareMode === 'side-by-side' ? (
            <div className="diff-image-side-grid">
              <div className="diff-image-panel">
                <div className="diff-image-panel-head">
                  <span>变更前 ({view.baselineSource === 'session' ? 'Baseline' : 'VCS HEAD/BASE'})</span>
                  <span className="diff-image-panel-bytes">
                    {formatByteSize(view.imageDiff.beforeBytes)}
                  </span>
                </div>
                <div className="diff-image-stage">
                  {view.imageDiff.beforeDataUrl ? (
                    <img
                      src={view.imageDiff.beforeDataUrl}
                      alt={`${relPath} 变更前`}
                      className="diff-image-preview"
                    />
                  ) : (
                    <span className="diff-image-empty">变更前不存在（新增图片）</span>
                  )}
                </div>
              </div>
              <div className="diff-image-panel">
                <div className="diff-image-panel-head">
                  <span>变更后 (当前磁盘)</span>
                  <span className="diff-image-panel-bytes">
                    {formatByteSize(view.imageDiff.afterBytes)}
                  </span>
                </div>
                <div className="diff-image-stage">
                  {view.imageDiff.afterDataUrl ? (
                    <img
                      src={view.imageDiff.afterDataUrl}
                      alt={`${relPath} 变更后`}
                      className="diff-image-preview"
                    />
                  ) : (
                    <span className="diff-image-empty">磁盘文件已删除</span>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="diff-image-toggle-view">
              <div className="diff-image-toggle-controls">
                <button
                  type="button"
                  className={imageToggleSide === 'before' ? 'primary' : 'ghost'}
                  onClick={() => setImageToggleSide('before')}
                >
                  变更前 ({formatByteSize(view.imageDiff.beforeBytes)})
                </button>
                <button
                  type="button"
                  className={imageToggleSide === 'after' ? 'primary' : 'ghost'}
                  onClick={() => setImageToggleSide('after')}
                >
                  变更后 ({formatByteSize(view.imageDiff.afterBytes)})
                </button>
              </div>
              <div
                className="diff-image-stage diff-image-stage--single"
                title="点击快速交替切换变更前/后"
                onClick={() => setImageToggleSide((prev) => (prev === 'after' ? 'before' : 'after'))}
              >
                {imageToggleSide === 'before' ? (
                  view.imageDiff.beforeDataUrl ? (
                    <img
                      src={view.imageDiff.beforeDataUrl}
                      alt={`${relPath} 变更前`}
                      className="diff-image-preview"
                    />
                  ) : (
                    <span className="diff-image-empty">变更前不存在（新增图片）</span>
                  )
                ) : view.imageDiff.afterDataUrl ? (
                  <img
                    src={view.imageDiff.afterDataUrl}
                    alt={`${relPath} 变更后`}
                    className="diff-image-preview"
                  />
                ) : (
                  <span className="diff-image-empty">磁盘文件已删除</span>
                )}
              </div>
            </div>
          )}
        </div>
      ) : isBinary ? (
        <div className="diff-omitted-wrap">
          <div className="diff-omitted-card">
            <div className="diff-omitted-icon">
              <FileWarning size={26} />
            </div>
            <h4 className="diff-omitted-title">二进制文件不支持文本内联 Diff</h4>
            <p className="diff-omitted-desc">
              检测到二进制文件，不支持文本内联 Diff 或逐块写回，可前往外部 IDE 或对应工具中查看。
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
            </div>
            <div className="diff-omitted-actions">
              {onOpenInExternalIde && (
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !allowExternalIde}
                  title={
                    allowExternalIde
                      ? `在外部 IDE 打开 ${relPath}`
                      : externalIdeDisabledReason ?? '主机远端策略已禁用外部 IDE'
                  }
                  onClick={() => {
                    if (!allowExternalIde) return
                    onOpenInExternalIde(1)
                  }}
                >
                  <ExternalLink size={13} />
                  在外部 IDE 中打开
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
      ) : isContentOmitted ? (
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

      {/* Docked Bottom Review Bar: Hunk stepper & file-level Accept/Revert/Undo */}
      {((!shouldSkipEditor && hunkCount > 0) || canActionDiff) && (
        <div className="diff-footer-bar" role="toolbar" aria-label="Diff 底部审阅操作栏">
          <div className="diff-footer-left">
            {!shouldSkipEditor && hunkCount > 0 && (
              <div className="diff-hunk-nav" role="group" aria-label="Hunk 块导航">
                <button
                  type="button"
                  className="icon-btn icon-btn-sm diff-hunk-nav-btn"
                  title="上一块改动（Shift+F7；正文中也可按 Shift+Tab）"
                  aria-label="上一块改动"
                  onClick={() => navigateHunk('prev')}
                >
                  <ChevronUp size={13} />
                </button>
                <span className="diff-hunk-nav-label">
                  第 {activeHunkIndex >= 0 ? activeHunkIndex + 1 : '—'}/{hunkCount} 块
                </span>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm diff-hunk-nav-btn"
                  ref={nextHunkButtonRef}
                  title="下一块改动（F7；正文中也可按 Tab，Esc 返回操作栏）"
                  aria-label="下一块改动"
                  onClick={() => navigateHunk('next')}
                >
                  <ChevronDown size={13} />
                </button>
              </div>
            )}

            {canAcceptDiff && hunkCount > 0 ? (
              <span className="diff-footer-hint">
                <kbd>Alt+Enter</kbd> 接受 · <kbd>Alt+⌫</kbd> 撤回
                {view.canUndo ? (
                  <>
                    {' '}· <kbd>Ctrl+Z</kbd> 撤销
                  </>
                ) : null}
              </span>
            ) : !canAcceptDiff && canRevertDiff && hunkCount > 0 ? (
              <span className="diff-footer-hint">
                VCS HEAD/BASE · <kbd>Alt+⌫</kbd> 撤回改动块
                {view.canUndo ? (
                  <>
                    {' '}· <kbd>Ctrl+Z</kbd> 撤销
                  </>
                ) : null}
              </span>
            ) : canActionDiff && view.canUndo ? (
              <span className="diff-footer-hint">
                <kbd>Ctrl+Z</kbd> 撤销上一步
              </span>
            ) : !canActionDiff && hunkCount > 0 ? (
              <span className="diff-footer-hint">只读对比 · Tab / F7 切换改动块</span>
            ) : null}
          </div>

          {canActionDiff && (
            <div className="diff-footer-right">
              <button
                type="button"
                className="diff-footer-btn diff-footer-btn--undo"
                disabled={busy || !view.canUndo || !allowRevert}
                title={
                  !allowRevert
                    ? revertDisabledReason ?? '主机远端安全策略已禁用回撤与还原操作'
                    : '撤销上一次审阅写回操作 (Ctrl+Z)'
                }
                onClick={runUndoAction}
              >
                <Undo2 size={13} />
                <span>Undo</span>
              </button>

              <span className="diff-footer-sep" aria-hidden="true" />

              {canRevertDiff && (
                <button
                  type="button"
                  className="diff-footer-btn diff-footer-btn--revert"
                  disabled={busy || !hasFileDiff || !allowRevert}
                  title={
                    allowRevert
                      ? view.baselineSource === 'vcs'
                        ? '将整个文件回撤至 VCS HEAD/BASE（自动备份至私有 trash/，可 Undo）'
                        : view.externalConflict
                          ? '高危警告：检测到外部手改冲突，全部回撤将覆盖外部修改（自动备份至 trash/）'
                          : '将整个文件回撤至 Session Baseline（自动备份至 trash/）'
                      : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
                  }
                  onClick={() => {
                    if (!allowRevert) return
                    void runConfirmedAction(
                      buildDiffRevertAllConfirmOptions(
                        relPath,
                        Boolean(view.externalConflict),
                        view.baselineSource
                      ),
                      (target) => target.onRevertAll
                    )
                  }}
                >
                  <RotateCcw size={13} />
                  <span>全部回撤</span>
                </button>
              )}

              {canAcceptDiff && (
                <button
                  type="button"
                  className="diff-footer-btn diff-footer-btn--accept"
                  disabled={busy || !hasFileDiff}
                  title="接受当前文件的全部改动并更新 Session Baseline"
                  onClick={() => void runAction(onAcceptAll)}
                >
                  <Check size={13} />
                  <span>全部接受</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
