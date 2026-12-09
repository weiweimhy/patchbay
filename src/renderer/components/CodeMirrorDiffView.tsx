import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  ExternalLink,
  FileWarning,
  FoldVertical,
  FolderSearch,
  Info,
  RefreshCw,
  RotateCcw,
  Search,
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
import { oneDark } from '@codemirror/theme-one-dark'
import { DEFAULT_SHORTCUT_SETTINGS, sanitizeShortcutSettings } from '@shared/shortcuts'
import type { DiffBaselineSource, DiffHunk, FileDiffSummary, FileDiffView } from '@shared/types'
import { confirmAction } from '../stores/dialogStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import {
  findTextMatchesInDoc,
  languageExtensionFor,
  normalizeDocNewlines,
  obsidianEditorTheme,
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
  resolveHunkAnchorLine,
  shouldTriggerDiffUndoShortcut,
  stepHunkIndex
} from '../utils/workbenchHelpers'
import { resolveDiffNavigationShortcut } from '../utils/workbenchShortcuts'
import { CodeMirrorFindBar, type CodeMirrorFindMode } from './CodeMirrorFindBar'

const setFocusLineEffect = StateEffect.define<number | null>()

interface InlineHunkActionCallbacks {
  onSelectHunk: (idx: number) => void
  onAcceptHunk: (hunk: DiffHunk, idx: number) => void
  onRevertHunk: (hunk: DiffHunk, idx: number) => void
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
  relPath: string
  view: FileDiffView
  readOnlyCommitDiff?: boolean
  sessionId?: string | null
  sessionTitle?: string | null
  sessionChangedFiles?: readonly FileDiffSummary[]
  onSelectChangedFile?: (relPath: string, entryHunk?: 'first' | 'last') => void | Promise<void>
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
  relPath,
  view,
  readOnlyCommitDiff = false,
  sessionId,
  sessionTitle = null,
  sessionChangedFiles,
  onSelectChangedFile,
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

  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeHunkIndex, setActiveHunkIndex] = useState<number>(-1)
  const [fileMenuOpen, setFileMenuOpen] = useState(false)

  // Read-only in-file search (Ctrl+F) & goto-line (Ctrl+G) state
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findMode, setFindMode] = useState<CodeMirrorFindMode>('find')
  const [findQuery, setFindQuery] = useState('')
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findActiveIndex, setFindActiveIndex] = useState(-1)

  const isContentOmitted = Boolean(view.contentOmitted)
  const isBinary = Boolean(view.isBinary)
  const shouldSkipEditor = isContentOmitted || isBinary
  const hunkCount = view.hunks.length
  const displayHunkCount = view.totalHunkCount ?? hunkCount
  const canMutateSession =
    !readOnlyCommitDiff && view.baselineSource === 'session' && Boolean(sessionId) && view.canMutate
  const canAcceptDiff = canMutateSession
  const canRevertDiff =
    !readOnlyCommitDiff &&
    (canMutateSession ||
      (view.baselineSource === 'vcs' &&
        Boolean(view.canRevert) &&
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

  // Reset active hunk index when file or baseline source changes
  useEffect(() => {
    setActiveHunkIndex(-1)
    pendingAdvanceHunkRef.current = null
  }, [relPath, view.baselineSource])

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
    languageCompartmentRef.current = langCompartment
    wrapCompartmentRef.current = wrapCompartment
    mergeCompartmentRef.current = mergeCompartment
    mountedRelPathRef.current = initial.relPath
    mountedCollapseRef.current = initial.collapseUnchanged

    const state = EditorState.create({
      doc: normalizeDocNewlines(initial.diskContent),
      extensions: [
        lineNumbers(),
        oneDark,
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

    // Preserve scroll position smoothly across incremental document/baseline updates
    const rafId = window.requestAnimationFrame(() => {
      if (editorViewRef.current !== editorView) return
      const maxTop = Math.max(0, scrollDom.scrollHeight - scrollDom.clientHeight)
      const maxLeft = Math.max(0, scrollDom.scrollWidth - scrollDom.clientWidth)
      scrollDom.scrollTop = Math.min(savedTop, maxTop)
      scrollDom.scrollLeft = Math.min(savedLeft, maxLeft)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [relPath, view.baselineContent, view.diskContent, shouldSkipEditor])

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
      setFindActiveIndex(-1)
      editorView.dispatch({
        effects: setReadOnlySearchHighlightsEffect.of({ matches: [], activeIndex: -1 })
      })
      return
    }
    setFindActiveIndex((prev) => {
      const nextIdx = prev >= 0 && prev < findMatches.length ? prev : 0
      editorView.dispatch({
        effects: setReadOnlySearchHighlightsEffect.of({
          matches: findMatches,
          activeIndex: nextIdx
        })
      })
      return nextIdx
    })
  }, [findOpen, findMatches, shouldSkipEditor])

  const scrollToDocLine = useCallback((lineNumber: number, highlight = true) => {
    const editorView = editorViewRef.current
    if (!editorView || editorView.state.doc.lines === 0) return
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
  }, [])

  const scrollToSearchMatch = useCallback(
    (index: number) => {
      const editorView = editorViewRef.current
      if (!editorView || index < 0 || index >= findMatches.length) return
      const target = findMatches[index]
      setFindActiveIndex(index)
      editorView.dispatch({
        effects: [
          setReadOnlySearchHighlightsEffect.of({ matches: findMatches, activeIndex: index }),
          EditorView.scrollIntoView(target.from, { y: 'center' })
        ]
      })
    },
    [findMatches]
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
      setActiveHunkIndex(index)
      const editorView = editorViewRef.current
      if (!editorView) return

      const clampedLine = resolveHunkAnchorLine(hunk, editorView.state.doc.lines)
      const lineObj = editorView.state.doc.line(clampedLine)
      const isPureDeletion = hunk.newLines === 0 && hunk.oldLines > 0

      editorView.dispatch({
        effects: setFocusLineEffect.of(clampedLine)
      })

      try {
        const block = editorView.lineBlockAt(lineObj.from)
        const viewportRatio = isPureDeletion ? 0.45 : 0.35
        const targetTop = Math.max(0, block.top - editorView.scrollDOM.clientHeight * viewportRatio)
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

  // Auto-advance to the next remaining hunk after keyboard Alt+Enter / Alt+Backspace review
  useEffect(() => {
    const pendingIdx = pendingAdvanceHunkRef.current
    if (pendingIdx === null) return
    pendingAdvanceHunkRef.current = null
    if (view.hunks.length === 0) {
      setActiveHunkIndex(-1)
      return
    }
    const nextIdx = Math.min(Math.max(0, pendingIdx), view.hunks.length - 1)
    scrollToHunk(nextIdx)
  }, [view.hunks, scrollToHunk])

  const navigateHunk = useCallback(
    (direction: 'prev' | 'next') => {
      const nextIdx = stepHunkIndex(activeHunkIndex, view.hunks.length, direction)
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
    const ownLayers = (findOpen ? 1 : 0) + (fileMenuOpen ? 1 : 0)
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
  }, [findOpen, fileMenuOpen])

  const runAction = useCallback(
    async (fn?: () => Promise<void> | void) => {
      if (!fn || busy || actionInFlightRef.current) return
      actionInFlightRef.current = true
      setBusy(true)
      setActionError(null)
      try {
        await fn()
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      } finally {
        actionInFlightRef.current = false
        setBusy(false)
        window.requestAnimationFrame(() => restoreDiffFocusIfLost())
      }
    },
    [busy, restoreDiffFocusIfLost]
  )

  inlineHunkCallbacksRef.current = {
    onSelectHunk: (idx) => {
      setActiveHunkIndex(idx)
    },
    onAcceptHunk: (hunk, idx) => {
      if (!onAcceptHunk) return
      setActiveHunkIndex(idx)
      void runAction(() => onAcceptHunk(hunk.index))
    },
    onRevertHunk: (hunk, idx) => {
      if (!onRevertHunk || !allowRevert) return
      setActiveHunkIndex(idx)
      void runAction(() => onRevertHunk(hunk.index))
    }
  }

  const rawShortcuts = useWorkspaceStore((s) => s.settings?.shortcuts)
  const shortcuts = useMemo(
    () => (rawShortcuts ? sanitizeShortcutSettings(rawShortcuts) : DEFAULT_SHORTCUT_SETTINGS),
    [rawShortcuts]
  )

  const changedFiles = !readOnlyCommitDiff && sessionChangedFiles ? sessionChangedFiles : []
  const previousFile = resolveAdjacentDiffFile(changedFiles, relPath, 'prev')
  const nextFile = resolveAdjacentDiffFile(changedFiles, relPath, 'next')
  const stepChangedFile = useCallback((direction: 'prev' | 'next') => {
    const target = direction === 'next' ? nextFile : previousFile
    if (!target || !onSelectChangedFile) return
    setFileMenuOpen(false)
    void runAction(() => onSelectChangedFile(target.relPath, direction === 'next' ? 'first' : 'last'))
  }, [nextFile, previousFile, onSelectChangedFile, runAction])

  // Tab is local to hunk review; F7 remains available outside the editor.
  useEffect(() => {
    const ownLayers = (findOpen ? 1 : 0) + (fileMenuOpen ? 1 : 0)

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (hasBlockingModalOverlay(ownLayers)) return

      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const inDiffRoot = Boolean(targetEl && rootRef.current?.contains(targetEl))
      const inReviewSurface = inDiffRoot && !isEditableKeyboardTarget(targetEl) &&
        (targetEl === rootRef.current || hostRef.current?.contains(targetEl) ||
          hunkStripRef.current?.contains(targetEl))

      const diffNavAction =
        !findOpen && !fileMenuOpen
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
        !findOpen && !fileMenuOpen && view.hunks.length > 0 &&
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
      const undoBlockedByRemotePolicy = view.baselineSource === 'vcs' && !allowRevert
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
        void runAction(onUndo)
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
          pendingAdvanceHunkRef.current = targetIdx
          void runAction(() => onAcceptHunk(targetHunk.index))
          return
        }
        if (e.key === 'Backspace' && canRevertDiff && onRevertHunk) {
          e.preventDefault()
          e.stopPropagation()
          if (!allowRevert) return
          pendingAdvanceHunkRef.current = targetIdx
          void runAction(() => onRevertHunk(targetHunk.index))
          return
        }
      }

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
    if (changedFiles.length === 0) return -1
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    return changedFiles.findIndex(
      (item) => item.relPath.replace(/\\/g, '/').replace(/^\/+/, '') === norm
    )
  }, [changedFiles, relPath])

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
                      ? `${currentChangedIdx + 1}/${changedFiles.length}`
                      : `(${changedFiles.length})`}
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
                      当前会话变更文件 ({changedFiles.length})
                    </div>
                    <div className="diff-file-switcher-menu-list">
                      {changedFiles.map((item) => {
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
                      })}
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
                  void (async () => {
                    const confirmed = await confirmAction(
                      buildAdoptDiskAsBaselineConfirmOptions(relPath)
                    )
                    if (!confirmed) return
                    await runAction(onAcceptAll)
                  })()
                }}
              >
                <Check size={12} />
                采纳当前磁盘为新基线
              </button>
            )}
          </div>
        </div>
      )}

      {/* Binary File Card OR Large-File Content Omitted Card OR Full-File Inline Diff Surface */}
      {isBinary ? (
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
                disabled={busy || !view.canUndo || (view.baselineSource === 'vcs' && !allowRevert)}
                title={
                  view.baselineSource === 'vcs' && !allowRevert
                    ? revertDisabledReason ?? '主机远端安全策略已禁用回撤与还原操作'
                    : '撤销上一次审阅写回操作 (Ctrl+Z)'
                }
                onClick={() => void runAction(onUndo)}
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
                    void (async () => {
                      const confirmed = await confirmAction(
                        buildDiffRevertAllConfirmOptions(
                          relPath,
                          Boolean(view.externalConflict),
                          view.baselineSource
                        )
                      )
                      if (!confirmed) return
                      await runAction(onRevertAll)
                    })()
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
