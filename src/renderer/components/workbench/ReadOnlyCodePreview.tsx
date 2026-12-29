import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  CornerDownRight,
  ExternalLink,
  Eye,
  FileDiff,
  FolderOpen,
  FolderSearch,
  History,
  MessagesSquare,
  RefreshCw,
  Search,
  Table2,
  WrapText
} from 'lucide-react'
import { Annotation, Compartment, EditorState, StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, lineNumbers } from '@codemirror/view'
import { minimalSetup } from 'codemirror'
import type { FileContentResult } from '@shared/types'
import { handleMarkdownLink } from '../../hooks/markdownLink'
import { useFileSelectionToolbar } from '../../hooks/useFileSelectionToolbar'
import { pushToast } from '../../stores/toastStore'
import type { WorkbenchTab } from '../../stores/workbenchStore'
import type { ChatQuoteItem } from '../../utils/chatSelectionHelpers'
import { copyToClipboard } from '../../utils/clipboard'
import { buildWholeFileQuote } from '../../utils/fileSelectionContext'
import {
  editorColorThemeFor,
  findTextMatchesInDoc,
  getCurrentDomTheme,
  getFirstVisibleLineNumber,
  languageExtensionFor,
  normalizeDocNewlines,
  obsidianEditorTheme,
  observeDomTheme,
  parseLineJumpInput,
  readOnlySearchHighlightField,
  setReadOnlySearchHighlightsEffect,
  stepMatchIndex
} from '../../utils/codeMirrorShared'
import { hasBlockingModalOpen } from '../../utils/modalOverlay'
import { renderSafeMarkdownHtml } from '../../utils/safeMarkdown'
import {
  computeMinimalTextChange,
  CSV_PREVIEW_MAX_ROWS,
  isCsvPreviewFile,
  isMarkdownPreviewFile,
  loadMarkdownPreviewViewMode,
  parseCsvPreview,
  saveMarkdownPreviewViewMode,
  type CsvPreviewViewMode,
  type MarkdownPreviewViewMode
} from '../../utils/workbenchHelpers'
import { ChatSelectionToolbar } from '../ChatSelectionToolbar'
import { CodeMirrorFindBar, type CodeMirrorFindMode } from '../CodeMirrorFindBar'
import { ImagePreviewCanvas } from './ImageFilePreview'
import { QuickEditHeaderControls, QuickEditStatusBanners } from './QuickEditToolbar'
import type { OpenFileMenuFn } from './types'
import {
  resolveQuickEditShortcutAction,
  resolveQuickEditViewFlags,
  useQuickEditController
} from './useQuickEditController'
import { OPEN_IN_EXPLORER_LABEL } from './workbenchFileMenu'

export const quickEditSyncAnnotation = Annotation.define<boolean>()

/**
 * Builds the CM6 read-only or minimal Quick Edit extension set for `Compartment` reconfiguration.
 * Uses `codemirror`'s `minimalSetup` (history + default/history keymap + drawSelection) with zero LSP/autocomplete.
 */
export function buildQuickEditModeExtensions(
  editing: boolean,
  onDocChanged?: (nextText: string) => void
): Extension {
  if (!editing) {
    return [EditorState.readOnly.of(true), EditorView.editable.of(false)]
  }
  return [
    minimalSetup,
    EditorState.readOnly.of(false),
    EditorView.editable.of(true),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return
      if (update.transactions.some((tr) => tr.annotation(quickEditSyncAnnotation))) return
      onDocChanged?.(update.state.doc.toString())
    })
  ]
}

export interface PreviewHighlightConfig {
  startLine?: number
  endLine?: number
  pulsing: boolean
}

export const setPreviewHighlightEffect = StateEffect.define<PreviewHighlightConfig>()

export const previewHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes)
    for (const effect of tr.effects) {
      if (effect.is(setPreviewHighlightEffect)) {
        const { startLine, endLine, pulsing } = effect.value
        if (!startLine || startLine < 1 || tr.state.doc.lines === 0) {
          next = Decoration.none
        } else {
          const fromLine = Math.min(Math.max(1, startLine), tr.state.doc.lines)
          const toLine = Math.min(Math.max(fromLine, endLine ?? fromLine), tr.state.doc.lines)
          const ranges = []
          const cls = pulsing
            ? 'cm-preview-highlight cm-preview-pulse'
            : 'cm-preview-highlight'
          for (let ln = fromLine; ln <= toLine; ln++) {
            const lineObj = tr.state.doc.line(ln)
            ranges.push(Decoration.line({ class: cls }).range(lineObj.from))
          }
          next = Decoration.set(ranges)
        }
      }
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field)
})

export interface ReadOnlyCodePreviewProps {
  projectId: string
  worktreePath?: string | null
  file: FileContentResult
  tab: WorkbenchTab
  lineWrap: boolean
  onToggleLineWrap: () => void
  onRefresh: () => Promise<void>
  initialScrollTop: number
  initialScrollLeft: number
  onScrollChange: (scrollTop: number, scrollLeft: number) => void
  onConsumeJump: (nonce: number) => void
  onOpenFileMenu: OpenFileMenuFn
  onOpenInIde: (line: number) => void
  onOpenLinkedFile: (relPath: string, range?: { startLine?: number; endLine?: number }) => void
  onOpenExternalLinkedFile?: (rawHref: string) => Promise<void>
  onOpenLocalPath?: (absPath: string, opts?: { revealInFolder?: boolean }) => void
  onRevealInTree: () => void
  canOpenExternalIde: boolean
  externalIdeReason: string | null
  isDetachedWindow?: boolean
  isRemote?: boolean
  canQuickEditRemote?: boolean
  onAfterSave?: (file: FileContentResult, changed: boolean) => void
  onOpenDiff: () => void
  onOpenBlame: () => void
  onAddQuoteToChat?: (quote: ChatQuoteItem) => void
  onAskInSideChat?: (quote: ChatQuoteItem) => void
}

function getPreviewBrowserStorage(): Storage | null {
  return typeof window !== 'undefined' ? window.localStorage : null
}

export const ReadOnlyCodePreview: React.FC<ReadOnlyCodePreviewProps> = ({
  projectId,
  worktreePath,
  file,
  tab,
  lineWrap,
  onToggleLineWrap,
  onRefresh,
  initialScrollTop,
  initialScrollLeft,
  onScrollChange,
  onConsumeJump,
  onOpenFileMenu,
  onOpenInIde,
  onOpenLinkedFile,
  onOpenExternalLinkedFile,
  onOpenLocalPath,
  onRevealInTree,
  canOpenExternalIde,
  externalIdeReason,
  isDetachedWindow = false,
  isRemote = false,
  canQuickEditRemote = false,
  onAfterSave,
  onOpenDiff,
  onOpenBlame,
  onAddQuoteToChat,
  onAskInSideChat
}) => {
  const quickEdit = useQuickEditController({
    projectId,
    worktreePath: worktreePath ?? null,
    file,
    tab,
    isDetachedWindow,
    isRemote,
    canQuickEditRemote,
    onAfterSave
  })

  const rootRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const mdBodyRef = useRef<HTMLDivElement | null>(null)
  const csvBodyRef = useRef<HTMLDivElement | null>(null)
  const editorViewRef = useRef<EditorView | null>(null)
  const editModeCompartmentRef = useRef<Compartment>(new Compartment())
  const languageCompartmentRef = useRef<Compartment>(new Compartment())
  const wrapCompartmentRef = useRef<Compartment>(new Compartment())
  const mountedRelPathRef = useRef<string>(file.relPath)
  const mountedEditingRef = useRef<boolean>(quickEdit.isEditing)
  const onDraftTextChangeRef = useRef(quickEdit.handleDraftTextChange)
  onDraftTextChangeRef.current = quickEdit.handleDraftTextChange
  const initialContentRef = useRef({
    relPath: file.relPath,
    content: quickEdit.activeText,
    isEditing: quickEdit.isEditing,
    lineWrap,
    hasPendingJump:
      tab.startLine !== undefined &&
      tab.startLine > 0 &&
      tab.jumpNonce !== undefined &&
      tab.jumpNonce !== tab.jumpConsumedNonce
  })
  initialContentRef.current = {
    relPath: file.relPath,
    content: quickEdit.activeText,
    isEditing: quickEdit.isEditing,
    lineWrap,
    hasPendingJump:
      tab.startLine !== undefined &&
      tab.startLine > 0 &&
      tab.jumpNonce !== undefined &&
      tab.jumpNonce !== tab.jumpConsumedNonce
  }

  const onScrollChangeRef = useRef(onScrollChange)
  onScrollChangeRef.current = onScrollChange
  const onOpenFileMenuRef = useRef(onOpenFileMenu)
  onOpenFileMenuRef.current = onOpenFileMenu
  const onConsumeJumpRef = useRef(onConsumeJump)
  onConsumeJumpRef.current = onConsumeJump
  const jumpConsumedNonceRef = useRef<number | undefined>(tab.jumpConsumedNonce)
  if (tab.jumpConsumedNonce !== undefined) {
    jumpConsumedNonceRef.current = tab.jumpConsumedNonce
  }
  const latestScrollRef = useRef({ scrollTop: initialScrollTop, scrollLeft: initialScrollLeft })
  const pulseTimerRef = useRef<number | null>(null)

  const [refreshing, setRefreshing] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findMode, setFindMode] = useState<CodeMirrorFindMode>('find')
  const [findQuery, setFindQuery] = useState('')
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findActiveIndex, setFindActiveIndex] = useState(-1)
  const findActiveIndexRef = useRef(-1)
  findActiveIndexRef.current = findActiveIndex

  const isCsvFile = useMemo(() => isCsvPreviewFile(file.relPath), [file.relPath])
  const isMarkdownFile = useMemo(() => isMarkdownPreviewFile(file.relPath), [file.relPath])
  const isSvgPreviewFile = Boolean(file.imagePreview?.isSvg)
  const [csvViewMode, setCsvViewMode] = useState<CsvPreviewViewMode>('table')
  const [csvPage, setCsvPage] = useState(1)
  const [markdownViewMode, setMarkdownViewMode] = useState<MarkdownPreviewViewMode>(() =>
    loadMarkdownPreviewViewMode(getPreviewBrowserStorage())
  )
  const [svgViewMode, setSvgViewMode] = useState<'preview' | 'source'>(() =>
    tab.startLine !== undefined && tab.startLine > 0 ? 'source' : 'preview'
  )
  const latestTabStartLineRef = useRef(tab.startLine)
  latestTabStartLineRef.current = tab.startLine
  const [expandedMdCodeBlocks, setExpandedMdCodeBlocks] = useState<Record<number, boolean>>({})

  useEffect(() => {
    setCsvPage(1)
    if (isMarkdownFile) {
      setMarkdownViewMode(loadMarkdownPreviewViewMode(getPreviewBrowserStorage()))
    }
  }, [file.relPath, isMarkdownFile])

  useEffect(() => {
    setExpandedMdCodeBlocks({})
  }, [file.relPath, file.content])

  useEffect(() => {
    if (!isSvgPreviewFile) return
    const startLine = latestTabStartLineRef.current
    setSvgViewMode(startLine !== undefined && startLine > 0 ? 'source' : 'preview')
  }, [file.relPath, isSvgPreviewFile])

  const {
    isShowingCsvTable,
    isShowingMarkdownPreview,
    isShowingSvgPreview,
    isSourceView,
    viewSwitchLocked,
    effectiveCsvViewMode,
    effectiveMarkdownViewMode,
    effectiveSvgViewMode
  } = resolveQuickEditViewFlags({
    isEditing: quickEdit.isEditing,
    isCsvFile,
    csvViewMode,
    isMarkdownFile,
    markdownViewMode,
    isSvgPreviewFile,
    hasSvgImagePreview: Boolean(file.imagePreview),
    svgViewMode
  })

  const handleSelectMarkdownViewMode = useCallback(
    (nextMode: MarkdownPreviewViewMode) => {
      if (viewSwitchLocked) return
      setMarkdownViewMode(nextMode)
      saveMarkdownPreviewViewMode(getPreviewBrowserStorage(), nextMode)
    },
    [viewSwitchLocked]
  )

  const csvData = useMemo(
    () =>
      isShowingCsvTable
        ? parseCsvPreview(file.content, { maxRows: CSV_PREVIEW_MAX_ROWS, page: csvPage })
        : null,
    [isShowingCsvTable, file.content, csvPage]
  )

  const renderedMarkdownHtml = useMemo(
    () =>
      isShowingMarkdownPreview
        ? renderSafeMarkdownHtml(file.content, { expandedCodeBlocks: expandedMdCodeBlocks })
        : '',
    [isShowingMarkdownPreview, file.content, expandedMdCodeBlocks]
  )

  const applyPreviewJumpAndPulse = useCallback(
    (editorView: EditorView, opts?: { requestMeasure?: boolean }): (() => void) | void => {
      const isFreshJump =
        tab.startLine !== undefined &&
        tab.startLine > 0 &&
        tab.jumpNonce !== undefined &&
        tab.jumpNonce !== jumpConsumedNonceRef.current

      editorView.dispatch({
        effects: setPreviewHighlightEffect.of({
          startLine: tab.startLine,
          endLine: tab.endLine,
          pulsing: isFreshJump
        })
      })

      if (!isFreshJump || !tab.startLine || tab.jumpNonce === undefined) {
        if (opts?.requestMeasure) {
          const measureRaf = window.requestAnimationFrame(() => {
            if (editorViewRef.current === editorView) {
              editorView.requestMeasure()
            }
          })
          return () => window.cancelAnimationFrame(measureRaf)
        }
        return
      }

      const nonce = tab.jumpNonce
      const targetStartLine = tab.startLine
      const targetEndLine = tab.endLine
      const clampedLine = Math.min(Math.max(1, targetStartLine), Math.max(1, editorView.state.doc.lines))
      const lineObj = editorView.state.doc.line(clampedLine)
      const rafId = window.requestAnimationFrame(() => {
        if (editorViewRef.current !== editorView) return
        if (opts?.requestMeasure) {
          editorView.requestMeasure()
        }
        editorView.dispatch({
          effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' })
        })
        jumpConsumedNonceRef.current = nonce
        onConsumeJumpRef.current(nonce)
      })

      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current)
      }
      pulseTimerRef.current = window.setTimeout(() => {
        pulseTimerRef.current = null
        if (editorViewRef.current === editorView) {
          editorView.dispatch({
            effects: setPreviewHighlightEffect.of({
              startLine: targetStartLine,
              endLine: targetEndLine,
              pulsing: false
            })
          })
        }
      }, 1200)

      return () => {
        window.cancelAnimationFrame(rafId)
      }
    },
    [tab.startLine, tab.endLine, tab.jumpNonce]
  )
  const applyPreviewJumpAndPulseRef = useRef(applyPreviewJumpAndPulse)
  applyPreviewJumpAndPulseRef.current = applyPreviewJumpAndPulse

  useEffect(() => {
    if (!isSourceView) {
      setFindOpen(false)
      const editorView = editorViewRef.current
      if (editorView) {
        editorView.dispatch({
          effects: setReadOnlySearchHighlightsEffect.of({ matches: [], activeIndex: -1 })
        })
      }
      return
    }
    const editorView = editorViewRef.current
    if (!editorView) return
    return applyPreviewJumpAndPulseRef.current(editorView, { requestMeasure: true })
  }, [isSourceView])

  // Switch back to source view automatically when an explicit fresh line jump arrives (without overwriting saved Markdown pref)
  useEffect(() => {
    const isFreshJump =
      tab.startLine !== undefined &&
      tab.startLine > 0 &&
      tab.jumpNonce !== undefined &&
      tab.jumpNonce !== jumpConsumedNonceRef.current
    if (!isFreshJump || quickEdit.isEditing) return
    if (isMarkdownFile && markdownViewMode === 'rendered') {
      setMarkdownViewMode('source')
    } else if (isCsvFile && csvViewMode === 'table') {
      setCsvViewMode('source')
    } else if (isSvgPreviewFile && svgViewMode === 'preview') {
      setSvgViewMode('source')
    }
  }, [
    tab.startLine,
    tab.jumpNonce,
    quickEdit.isEditing,
    isMarkdownFile,
    isCsvFile,
    isSvgPreviewFile,
    markdownViewMode,
    csvViewMode,
    svgViewMode
  ])

  const handlePreviewMarkdownClick = useCallback(
    async (e: React.MouseEvent<HTMLDivElement>) => {
      const targetEl = e.target as HTMLElement
      const collapseBtn = targetEl.closest(
        'button[data-toggle-code-collapse="1"]'
      ) as HTMLButtonElement | null
      if (collapseBtn) {
        e.preventDefault()
        e.stopPropagation()
        const idx = Number.parseInt(collapseBtn.dataset.codeIndex ?? '', 10)
        if (Number.isInteger(idx) && idx >= 0) {
          setExpandedMdCodeBlocks((prev) => ({ ...prev, [idx]: !prev[idx] }))
        }
        return
      }
      const copyBtn = targetEl.closest('button[data-copy-code="1"]') as HTMLButtonElement | null
      if (copyBtn) {
        e.preventDefault()
        e.stopPropagation()
        const codeEl = copyBtn.closest('.md-code-block')?.querySelector('pre code')
        const text = codeEl?.textContent ?? ''
        if (text) {
          const ok = await copyToClipboard(text)
          pushToast({
            message: ok ? '已复制代码块' : '复制代码块失败',
            tone: ok ? 'success' : 'error',
            durationMs: 1800
          })
        }
        return
      }
      try {
        await handleMarkdownLink(
          e,
          projectId,
          (relPath, range) => {
            onOpenLinkedFile(relPath, range)
          },
          {
            baseFileRelPath: file.relPath,
            ...(worktreePath ? { worktreePath } : {}),
            ...(onOpenExternalLinkedFile ? { openExternalFile: onOpenExternalLinkedFile } : {})
          }
        )
      } catch (err) {
        pushToast({
          message: `无法打开文档链接：${err instanceof Error ? err.message : String(err)}`,
          tone: 'warn',
          durationMs: 2800
        })
      }
    },
    [projectId, worktreePath, file.relPath, onOpenLinkedFile, onOpenExternalLinkedFile]
  )

  const normalizedText = quickEdit.activeText
  const totalDocLines = useMemo(() => {
    if (!normalizedText) return 1
    let count = 1
    for (let i = 0; i < normalizedText.length; i++) {
      if (normalizedText.charCodeAt(i) === 10) count++
    }
    return count
  }, [normalizedText])

  const findMatches = useMemo(() => {
    if (!findOpen) return []
    if (parseLineJumpInput(findQuery, totalDocLines, findMode === 'goto') !== null) return []
    return findTextMatchesInDoc(normalizedText, findQuery, {
      caseSensitive: findCaseSensitive
    })
  }, [findOpen, findQuery, findMode, findCaseSensitive, normalizedText, totalDocLines])

  // Mount syntax-highlighted CM6 EditorView once per preview tab (switches read-only <-> Quick Edit via Compartment)
  useEffect(() => {
    const container = hostRef.current
    if (!container) return

    const initial = initialContentRef.current
    const editModeCompartment = new Compartment()
    const langCompartment = new Compartment()
    const wrapCompartment = new Compartment()
    const themeCompartment = new Compartment()
    editModeCompartmentRef.current = editModeCompartment
    languageCompartmentRef.current = langCompartment
    wrapCompartmentRef.current = wrapCompartment
    mountedRelPathRef.current = initial.relPath
    mountedEditingRef.current = initial.isEditing

    const state = EditorState.create({
      doc: normalizeDocNewlines(initial.content),
      extensions: [
        lineNumbers(),
        editModeCompartment.of(
          buildQuickEditModeExtensions(initial.isEditing, (nextText) =>
            onDraftTextChangeRef.current(nextText)
          )
        ),
        themeCompartment.of(editorColorThemeFor(getCurrentDomTheme())),
        obsidianEditorTheme,
        langCompartment.of(languageExtensionFor(initial.relPath)),
        wrapCompartment.of(initial.lineWrap ? EditorView.lineWrapping : []),
        previewHighlightField,
        readOnlySearchHighlightField
      ]
    })

    const editorView = new EditorView({ state, parent: container })
    editorViewRef.current = editorView
    const scrollDom = editorView.scrollDOM

    const restoreScroll = () => {
      if (latestScrollRef.current.scrollTop > 0) {
        scrollDom.scrollTop = latestScrollRef.current.scrollTop
      }
      if (latestScrollRef.current.scrollLeft > 0) {
        scrollDom.scrollLeft = latestScrollRef.current.scrollLeft
      }
    }

    // Skip mount scroll restoration when an unconsumed jump-to-line target is pending
    let restoreRaf: number | null = null
    if (!initial.hasPendingJump) {
      restoreScroll()
      restoreRaf = window.requestAnimationFrame(restoreScroll)
    }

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
        onScrollChangeRef.current(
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
      if (restoreRaf !== null) {
        window.cancelAnimationFrame(restoreRaf)
      }
      if (scrollRaf !== null) {
        window.cancelAnimationFrame(scrollRaf)
        scrollRaf = null
      }
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current)
        pulseTimerRef.current = null
      }
      // Flush cached scroll ref rather than reading scrollTop from a detached DOM node
      onScrollChangeRef.current(
        latestScrollRef.current.scrollTop,
        latestScrollRef.current.scrollLeft
      )
      scrollDom.removeEventListener('scroll', handleScroll)
      editorView.destroy()
      if (editorViewRef.current === editorView) {
        editorViewRef.current = null
      }
    }
  }, [tab.id])

  // Dynamically reconfigure lineWrapping without remounting EditorView
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return
    editorView.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(lineWrap ? EditorView.lineWrapping : [])
    })
  }, [lineWrap])

  // Dynamically reconfigure read-only <-> Quick Edit via Compartment without remounting EditorView
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return
    if (mountedEditingRef.current === quickEdit.isEditing) return
    mountedEditingRef.current = quickEdit.isEditing

    const scrollDom = editorView.scrollDOM
    const savedTop = scrollDom.scrollTop
    const savedLeft = scrollDom.scrollLeft
    const savedSelection = editorView.state.selection

    editorView.dispatch({
      effects: editModeCompartmentRef.current.reconfigure(
        buildQuickEditModeExtensions(quickEdit.isEditing, (nextText) =>
          onDraftTextChangeRef.current(nextText)
        )
      ),
      selection: savedSelection
    })

    const rafId = window.requestAnimationFrame(() => {
      if (editorViewRef.current !== editorView) return
      const maxTop = Math.max(0, scrollDom.scrollHeight - scrollDom.clientHeight)
      const maxLeft = Math.max(0, scrollDom.scrollWidth - scrollDom.clientWidth)
      scrollDom.scrollTop = Math.min(savedTop, maxTop)
      scrollDom.scrollLeft = Math.min(savedLeft, maxLeft)
      if (quickEdit.isEditing) {
        editorView.focus()
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [quickEdit.isEditing])

  // Incremental content/language update without destroying EditorView
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return

    const prevText = editorView.state.doc.toString()
    const nextText = quickEdit.activeText
    const change = computeMinimalTextChange(prevText, nextText)
    const pathChanged = mountedRelPathRef.current !== file.relPath
    if (!change && !pathChanged) return

    const effects = []
    if (pathChanged) {
      mountedRelPathRef.current = file.relPath
      effects.push(languageCompartmentRef.current.reconfigure(languageExtensionFor(file.relPath)))
    }
    editorView.dispatch({
      changes: change ?? undefined,
      effects: effects.length > 0 ? effects : undefined,
      annotations: quickEditSyncAnnotation.of(true)
    })
  }, [file.relPath, quickEdit.activeText])

  const isSourceViewRef = useRef(isSourceView)
  isSourceViewRef.current = isSourceView

  // Apply line highlight & one-shot jump with 1.2s pulse; consume jumpNonce INSIDE rAF after scrolling
  // and exclude tab.jumpConsumedNonce from deps so same-frame cleanup never cancels rAF or pulse.
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView || !isSourceViewRef.current) return
    return applyPreviewJumpAndPulseRef.current(editorView)
  }, [tab.id, tab.startLine, tab.endLine, tab.jumpNonce])

  // Sync read-only search highlight decorations in CM6
  useEffect(() => {
    const editorView = editorViewRef.current
    if (!editorView) return
    if (!findOpen || !isSourceView || findMatches.length === 0) {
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
  }, [findOpen, isSourceView, findMatches])

  const openFindBar = useCallback((mode: CodeMirrorFindMode) => {
    setFindMode(mode)
    if (mode === 'goto') {
      setFindQuery((prev) => (prev.trim().startsWith(':') ? prev : ':'))
    }
    setFindOpen(true)
    setFindFocusNonce((n) => n + 1)
  }, [])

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

  const handleStepFindMatch = useCallback(
    (direction: 'prev' | 'next') => {
      const editorView = editorViewRef.current
      if (!editorView) return
      const nextIdx = stepMatchIndex(findActiveIndex, findMatches.length, direction)
      if (nextIdx < 0) return
      const target = findMatches[nextIdx]
      setFindActiveIndex(nextIdx)
      editorView.dispatch({
        effects: [
          setReadOnlySearchHighlightsEffect.of({ matches: findMatches, activeIndex: nextIdx }),
          EditorView.scrollIntoView(target.from, { y: 'center' })
        ]
      })
    },
    [findActiveIndex, findMatches]
  )

  const handleJumpToLine = useCallback((lineNumber: number) => {
    const editorView = editorViewRef.current
    if (!editorView || editorView.state.doc.lines === 0) return
    const clampedLine = Math.min(Math.max(1, lineNumber), editorView.state.doc.lines)
    const lineObj = editorView.state.doc.line(clampedLine)
    editorView.dispatch({
      effects: [
        setPreviewHighlightEffect.of({
          startLine: clampedLine,
          endLine: clampedLine,
          pulsing: true
        }),
        EditorView.scrollIntoView(lineObj.from, { y: 'center' })
      ]
    })
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current)
    }
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null
      if (editorViewRef.current === editorView) {
        editorView.dispatch({
          effects: setPreviewHighlightEffect.of({
            startLine: clampedLine,
            endLine: clampedLine,
            pulsing: false
          })
        })
      }
    }, 1200)
  }, [])

  const handleSaveRef = useRef(quickEdit.handleSave)
  handleSaveRef.current = quickEdit.handleSave
  const handleRequestExitEditRef = useRef(quickEdit.handleRequestExitEdit)
  handleRequestExitEditRef.current = quickEdit.handleRequestExitEdit

  // Keyboard shortcuts inside preview pane: Ctrl+S (save in edit), Ctrl+F (find), Ctrl+G (goto line), Esc (layered exit)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetEl = (e.target instanceof HTMLElement ? e.target : document.activeElement) as
        | HTMLElement
        | null
      const inPreviewRoot = Boolean(targetEl && rootRef.current?.contains(targetEl))
      const action = resolveQuickEditShortcutAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        repeat: e.repeat,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        defaultPrevented: e.defaultPrevented,
        hasBlockingModalForCommand: hasBlockingModalOpen({
          ownEscapeLayerCount: findOpen ? 1 : 0
        }),
        hasBlockingModalForEscape: hasBlockingModalOpen({ ownEscapeLayerCount: 0 }),
        inPreviewRoot,
        isSourceView,
        isEditing: quickEdit.isEditing,
        findOpen
      })
      if (!action) return
      e.preventDefault()
      e.stopPropagation()
      if (action === 'save') {
        if (!e.repeat) {
          void handleSaveRef.current()
        }
      } else if (action === 'find') {
        openFindBar('find')
      } else if (action === 'goto') {
        openFindBar('goto')
      } else if (action === 'exit-edit') {
        void handleRequestExitEditRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [findOpen, openFindBar, isSourceView, quickEdit.isEditing])

  const isExternalFile = Boolean(tab.isExternal || file.isExternal)
  const displayPath = isExternalFile ? file.absPath || file.relPath : file.relPath

  const handleCopyRelPath = () => {
    void navigator.clipboard
      .writeText(displayPath)
      .then(() => {
        pushToast({
          message: isExternalFile ? `已复制文件路径：${displayPath}` : `已复制相对路径：${displayPath}`,
          tone: 'success',
          durationMs: 2000
        })
      })
      .catch(() => {
        pushToast({
          message: isExternalFile ? '复制文件路径失败' : '复制相对路径失败',
          tone: 'error',
          durationMs: 2400
        })
      })
  }

  const handleManualRefresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void onRefresh()
      .catch((err) => {
        pushToast({
          message: `刷新文件失败：${err instanceof Error ? err.message : String(err)}`,
          tone: 'error',
          durationMs: 2800
        })
      })
      .finally(() => setRefreshing(false))
  }

  const resolveIdeTargetLine = (): number =>
    tab.startLine ?? getFirstVisibleLineNumber(editorViewRef.current)

  const displayLineCount = quickEdit.isEditing ? totalDocLines : file.lineCount

  const selectionMode: 'cm' | 'dom' | 'none' = isSourceView
    ? 'cm'
    : isShowingMarkdownPreview || isShowingCsvTable
      ? 'dom'
      : 'none'
  const selectionSourceKind = isShowingMarkdownPreview
    ? 'markdown'
    : isShowingCsvTable
      ? 'csv'
      : isShowingSvgPreview
        ? 'image'
        : 'preview'
  const activeDomContentRef = isShowingMarkdownPreview ? mdBodyRef : csvBodyRef

  const selectionBar = useFileSelectionToolbar({
    enabled: !isDetachedWindow && Boolean(onAddQuoteToChat || onAskInSideChat),
    mode: selectionMode,
    containerRef: rootRef,
    editorViewRef,
    domContentRef: activeDomContentRef,
    relPath: file.relPath,
    absPath: file.absPath,
    isExternal: isExternalFile,
    totalLines: displayLineCount,
    isDirtyDraft: quickEdit.isEditing && quickEdit.isDirty,
    isEditing: quickEdit.isEditing,
    sourceKind: selectionSourceKind,
    resetKey: `${tab.id}:${selectionMode}:${selectionSourceKind}`,
    onAddToChat: onAddQuoteToChat,
    onAskInSideChat
  })

  const resolveQuoteForAction = (fallbackLine?: number) =>
    selectionBar.captureSelectionQuote() ??
    buildWholeFileQuote({
      relPath: file.relPath,
      absPath: file.absPath,
      isExternal: isExternalFile,
      totalLines: displayLineCount,
      viewportLine: fallbackLine ?? getFirstVisibleLineNumber(editorViewRef.current),
      docText: quickEdit.activeText,
      isDirtyDraft: quickEdit.isEditing && quickEdit.isDirty,
      sourceKind: selectionSourceKind
    })

  const buildChatContextMenuItems = (fallbackLine?: number) => {
    if (isDetachedWindow) return []
    const selectionQuote = selectionBar.captureSelectionQuote()
    const targetQuote =
      selectionQuote ??
      buildWholeFileQuote({
        relPath: file.relPath,
        absPath: file.absPath,
        isExternal: isExternalFile,
        totalLines: displayLineCount,
        viewportLine: fallbackLine ?? getFirstVisibleLineNumber(editorViewRef.current),
        docText: quickEdit.activeText,
        isDirtyDraft: quickEdit.isEditing && quickEdit.isDirty,
        sourceKind: selectionSourceKind
      })
    if (!targetQuote) return []
    const hint = selectionQuote ? '选中内容' : '当前文件'
    const items = []
    if (onAddQuoteToChat) {
      items.push({
        id: 'preview-add-to-chat',
        label: '添加到对话',
        hint,
        onSelect: () => {
          onAddQuoteToChat(targetQuote)
          selectionBar.dismiss(true)
        }
      })
    }
    if (onAskInSideChat) {
      items.push({
        id: 'preview-ask-side-chat',
        label: '在侧边聊天提问',
        hint,
        onSelect: () => {
          onAskInSideChat(targetQuote)
          selectionBar.dismiss(true)
        }
      })
    }
    return items
  }

  return (
    <div
      ref={rootRef}
      className={`preview-pane-root${quickEdit.isEditing ? ' is-quick-editing' : ''}`}
      data-diff-view="1"
      data-quick-edit-active={quickEdit.isEditing ? '1' : undefined}
      tabIndex={-1}
    >
      <div
        className="workbench-subbar"
        onContextMenu={(e) => {
          const line = resolveIdeTargetLine()
          const chatItems = buildChatContextMenuItems(line)
          onOpenFileMenu(e, file.relPath, {
            line,
            isExternal: isExternalFile,
            absPath: file.absPath,
            extraItems: chatItems.length > 0 ? chatItems : undefined
          })
        }}
      >
        <span className="ellipsis" style={{ fontFamily: 'var(--mono)', fontSize: 12 }} title={displayPath}>
          {isExternalFile && (
            <span className="badge" style={{ marginRight: 6, verticalAlign: 'middle' }}>
              工作区外
            </span>
          )}
          {displayPath}{' '}
          <span style={{ color: 'var(--text-2)' }}>
            ({displayLineCount} 行 · {file.lineEnding}
            {file.encoding && file.encoding !== 'utf-8' ? ` · ${file.encoding.toUpperCase()}` : ''})
          </span>
        </span>
        <div className="workbench-subbar-actions">
          <QuickEditHeaderControls
            capability={quickEdit.capability}
            draft={quickEdit.draft}
            isEditing={quickEdit.isEditing}
            isDirty={quickEdit.isDirty}
            isSaving={quickEdit.isSaving}
            hasConflict={quickEdit.hasConflict}
            isOrphanedWorktree={quickEdit.isOrphanedWorktree}
            canSave={quickEdit.canSave}
            saveDisabledReason={quickEdit.saveDisabledReason}
            onEnterEdit={() => {
              quickEdit.handleEnterEdit()
            }}
            onSave={() => {
              void quickEdit.handleSave()
            }}
            onRequestExitEdit={() => {
              void quickEdit.handleRequestExitEdit()
            }}
          />
          {isCsvFile && (
            <div className="preview-view-switch" role="tablist" aria-label="CSV 视图模式">
              <button
                type="button"
                role="tab"
                disabled={viewSwitchLocked}
                aria-selected={effectiveCsvViewMode === 'table'}
                className={`preview-view-switch-btn${effectiveCsvViewMode === 'table' ? ' is-active' : ''}`}
                title={
                  viewSwitchLocked
                    ? '编辑模式中已锁定源码视图，退出编辑后恢复原视图'
                    : '只读 CSV 表格视图（按 500 行分页截断保护）'
                }
                onClick={() => {
                  if (!viewSwitchLocked) setCsvViewMode('table')
                }}
              >
                <Table2 size={12} />
                <span>表格</span>
              </button>
              <button
                type="button"
                role="tab"
                disabled={viewSwitchLocked}
                aria-selected={effectiveCsvViewMode === 'source'}
                className={`preview-view-switch-btn${effectiveCsvViewMode === 'source' ? ' is-active' : ''}`}
                title={
                  viewSwitchLocked
                    ? '编辑模式中已锁定源码视图，退出编辑后恢复原视图'
                    : '查看原始 CSV 文本'
                }
                onClick={() => {
                  if (!viewSwitchLocked) setCsvViewMode('source')
                }}
              >
                <Code2 size={12} />
                <span>源码</span>
              </button>
            </div>
          )}
          {isMarkdownFile && (
            <div className="preview-view-switch" role="tablist" aria-label="Markdown 视图模式">
              <button
                type="button"
                role="tab"
                disabled={viewSwitchLocked}
                aria-selected={effectiveMarkdownViewMode === 'rendered'}
                className={`preview-view-switch-btn${
                  effectiveMarkdownViewMode === 'rendered' ? ' is-active' : ''
                }`}
                title={
                  viewSwitchLocked
                    ? '编辑模式中已锁定源码视图，退出编辑后恢复原视图'
                    : '渲染预览（自动记住偏好）'
                }
                onClick={() => handleSelectMarkdownViewMode('rendered')}
              >
                <Eye size={12} />
                <span>预览</span>
              </button>
              <button
                type="button"
                role="tab"
                disabled={viewSwitchLocked}
                aria-selected={effectiveMarkdownViewMode === 'source'}
                className={`preview-view-switch-btn${
                  effectiveMarkdownViewMode === 'source' ? ' is-active' : ''
                }`}
                title={
                  viewSwitchLocked
                    ? '编辑模式中已锁定源码视图，退出编辑后恢复原视图'
                    : '源码视图（自动记住偏好）'
                }
                onClick={() => handleSelectMarkdownViewMode('source')}
              >
                <Code2 size={12} />
                <span>源码</span>
              </button>
            </div>
          )}
          {isSvgPreviewFile && (
            <div className="preview-view-switch" role="tablist" aria-label="SVG 视图模式">
              <button
                type="button"
                role="tab"
                disabled={viewSwitchLocked}
                aria-selected={effectiveSvgViewMode === 'preview'}
                className={`preview-view-switch-btn${effectiveSvgViewMode === 'preview' ? ' is-active' : ''}`}
                title={
                  viewSwitchLocked
                    ? '编辑模式中已锁定源码视图，退出编辑后恢复原视图'
                    : '安全 <img> 图片预览'
                }
                onClick={() => {
                  if (!viewSwitchLocked) setSvgViewMode('preview')
                }}
              >
                <Eye size={12} />
                <span>预览</span>
              </button>
              <button
                type="button"
                role="tab"
                disabled={viewSwitchLocked}
                aria-selected={effectiveSvgViewMode === 'source'}
                className={`preview-view-switch-btn${effectiveSvgViewMode === 'source' ? ' is-active' : ''}`}
                title={
                  viewSwitchLocked
                    ? '编辑模式中已锁定源码视图，退出编辑后恢复原视图'
                    : '查看 SVG 源码'
                }
                onClick={() => {
                  if (!viewSwitchLocked) setSvgViewMode('source')
                }}
              >
                <Code2 size={12} />
                <span>源码</span>
              </button>
            </div>
          )}
          {isSourceView && (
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
            </>
          )}
          {!isDetachedWindow && onAddQuoteToChat && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="将当前选区或文件上下文添加到对话"
              aria-label="添加到对话"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const quote = resolveQuoteForAction()
                if (quote) {
                  onAddQuoteToChat(quote)
                  selectionBar.dismiss(true)
                }
              }}
            >
              <CornerDownRight size={13} />
            </button>
          )}
          {!isDetachedWindow && onAskInSideChat && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在侧边聊天针对当前选区或文件提问（不污染主会话上下文）"
              aria-label="在侧边聊天提问"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const quote = resolveQuoteForAction()
                if (quote) {
                  onAskInSideChat(quote)
                  selectionBar.dismiss(true)
                }
              }}
            >
              <MessagesSquare size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="刷新文件内容"
            aria-label="刷新文件内容"
            disabled={refreshing}
            onClick={handleManualRefresh}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
          </button>
          {!isExternalFile && (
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
            title={isExternalFile ? '复制完整路径' : '复制相对路径'}
            aria-label={isExternalFile ? '复制完整路径' : '复制相对路径'}
            onClick={handleCopyRelPath}
          >
            <Copy size={13} />
          </button>
          {isExternalFile ? (
            onOpenLocalPath && file.absPath ? (
              <>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  title={OPEN_IN_EXPLORER_LABEL}
                  aria-label={OPEN_IN_EXPLORER_LABEL}
                  onClick={() => onOpenLocalPath(file.absPath, { revealInFolder: true })}
                >
                  <FolderOpen size={13} />
                </button>
                <button
                  type="button"
                  className="ghost"
                  title={`使用系统默认应用打开 ${file.absPath}`}
                  onClick={() => onOpenLocalPath(file.absPath)}
                >
                  <ExternalLink size={12} />
                  打开
                </button>
              </>
            ) : null
          ) : (
            <>
              <button
                type="button"
                className="ghost"
                disabled={!canOpenExternalIde}
                title={
                  canOpenExternalIde
                    ? `在外部 IDE 打开 ${file.relPath}`
                    : externalIdeReason ?? '远端策略已禁用外部 IDE'
                }
                onClick={() => onOpenInIde(resolveIdeTargetLine())}
              >
                <ExternalLink size={12} />
                IDE
              </button>
              <button type="button" onClick={onOpenDiff}>
                <FileDiff size={12} />
                内联 Diff
              </button>
              <button type="button" onClick={onOpenBlame}>
                <History size={12} />
                历史
              </button>
            </>
          )}
        </div>
      </div>

      {isSourceView && (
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
          onJumpToLine={handleJumpToLine}
          onClose={closeFindBar}
        />
      )}

      <QuickEditStatusBanners
        draft={quickEdit.draft}
        isEditing={quickEdit.isEditing}
        isSaving={quickEdit.isSaving}
        onCopyDraft={() => {
          void quickEdit.handleCopyDraft()
        }}
        onReloadFromDisk={() => {
          void quickEdit.handleReloadFromDisk()
        }}
        onRetrySave={() => {
          void quickEdit.handleSave()
        }}
        onRequestExitEdit={() => {
          void quickEdit.handleRequestExitEdit()
        }}
      />

      {file.truncated && (
        <div className="preview-truncated-banner">
          <span className="preview-truncated-text">
            <AlertTriangle size={13} />
            文件体积超出预览上限，已截断至前部内容（当前显示 {file.lineCount} 行）。
          </span>
          <button
            type="button"
            className="ghost"
            disabled={!canOpenExternalIde}
            title={
              canOpenExternalIde
                ? `在外部 IDE 打开完整文件 ${file.relPath}`
                : externalIdeReason ?? '远端策略已禁用外部 IDE'
            }
            onClick={() => onOpenInIde(resolveIdeTargetLine())}
          >
            <ExternalLink size={12} />
            在外部 IDE 查看完整文件
          </button>
        </div>
      )}

      {isShowingCsvTable && csvData && (
        <div
          ref={csvBodyRef}
          className="preview-csv-root"
          onContextMenu={(e) => {
            const selectedText = window.getSelection?.()?.toString() ?? ''
            const chatItems = buildChatContextMenuItems(1)
            const extraItems = [
              ...chatItems,
              ...(selectedText
                ? [
                    {
                      id: 'preview-copy-selection',
                      label: '复制选中文本',
                      onSelect: () => {
                        void copyToClipboard(selectedText).then((ok) => {
                          if (!ok) {
                            pushToast({
                              message: '复制选中文本失败',
                              tone: 'error',
                              durationMs: 2200
                            })
                          }
                        })
                      }
                    }
                  ]
                : [])
            ]
            onOpenFileMenu(e, file.relPath, {
              line: 1,
              isExternal: isExternalFile,
              absPath: file.absPath,
              extraItems: extraItems.length > 0 ? extraItems : undefined
            })
          }}
        >
          {csvData.truncated && (
            <div className="preview-csv-pagination-bar" role="status">
              <span className="preview-csv-pagination-info">
                <AlertTriangle size={12} aria-hidden="true" />
                <span>
                  共 {csvData.totalDataRows.toLocaleString()} 行数据，按每页 {csvData.pageSize} 行截断渲染（当前第{' '}
                  {((csvData.page - 1) * csvData.pageSize + 1).toLocaleString()}–
                  {((csvData.page - 1) * csvData.pageSize + csvData.rows.length).toLocaleString()} 行）
                </span>
              </span>
              {csvData.totalPages > 1 && (
                <div className="preview-csv-pager" role="navigation" aria-label="CSV 分页">
                  <button
                    type="button"
                    className="ghost"
                    disabled={csvData.page <= 1}
                    aria-label="上一页"
                    onClick={() => setCsvPage((p) => Math.max(1, p - 1))}
                  >
                    <ChevronLeft size={12} />
                    <span>上一页</span>
                  </button>
                  <span className="preview-csv-page-readout">
                    {csvData.page} / {csvData.totalPages}
                  </span>
                  <button
                    type="button"
                    className="ghost"
                    disabled={csvData.page >= csvData.totalPages}
                    aria-label="下一页"
                    onClick={() => setCsvPage((p) => Math.min(csvData.totalPages, p + 1))}
                  >
                    <span>下一页</span>
                    <ChevronRight size={12} />
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="preview-csv-scroll scroll-area">
            {csvData.columnCount === 0 ? (
              <div className="preview-csv-empty">当前 CSV 文件为空</div>
            ) : (
              <table className="preview-csv-table">
                <thead>
                  <tr>
                    <th className="preview-csv-rownum" scope="col">
                      #
                    </th>
                    {Array.from({ length: csvData.columnCount }, (_, colIdx) => (
                      <th key={`h-${colIdx}`} scope="col" title={csvData.headers[colIdx] ?? ''}>
                        {csvData.headers[colIdx] || `Col ${colIdx + 1}`}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {csvData.rows.length === 0 ? (
                    <tr>
                      <td className="preview-csv-empty-row" colSpan={csvData.columnCount + 1}>
                        仅包含表头，无数据行
                      </td>
                    </tr>
                  ) : (
                    csvData.rows.map((row, rIdx) => {
                      const rowNumber = (csvData.page - 1) * csvData.pageSize + rIdx + 1
                      return (
                        <tr key={`r-${rowNumber}`}>
                          <td className="preview-csv-rownum">{rowNumber}</td>
                          {Array.from({ length: csvData.columnCount }, (_, colIdx) => {
                            const cell = row[colIdx] ?? ''
                            return (
                              <td key={`c-${rowNumber}-${colIdx}`} title={cell || undefined}>
                                {cell}
                              </td>
                            )
                          })}
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {isShowingMarkdownPreview && (
        <div
          className="preview-markdown-scroll scroll-area"
          onClick={(e) => void handlePreviewMarkdownClick(e)}
          onContextMenu={(e) => {
            const selectedText = window.getSelection?.()?.toString() ?? ''
            const line = resolveIdeTargetLine()
            const chatItems = buildChatContextMenuItems(line)
            const extraItems = [
              ...chatItems,
              ...(selectedText
                ? [
                    {
                      id: 'preview-copy-selection',
                      label: '复制选中文本',
                      onSelect: () => {
                        void copyToClipboard(selectedText).then((ok) => {
                          if (!ok) {
                            pushToast({
                              message: '复制选中文本失败',
                              tone: 'error',
                              durationMs: 2200
                            })
                          }
                        })
                      }
                    }
                  ]
                : [])
            ]
            onOpenFileMenu(e, file.relPath, {
              line,
              isExternal: isExternalFile,
              absPath: file.absPath,
              extraItems: extraItems.length > 0 ? extraItems : undefined
            })
          }}
        >
          <div
            ref={mdBodyRef}
            className="md-body preview-markdown-body"
            dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
          />
        </div>
      )}

      {isShowingSvgPreview && file.imagePreview && (
        <ImagePreviewCanvas
          relPath={file.relPath}
          absPath={file.absPath}
          imagePreview={file.imagePreview}
          onOpenLocalPath={onOpenLocalPath}
          onContextMenu={(e) => {
            const line = resolveIdeTargetLine()
            const chatItems = buildChatContextMenuItems(line)
            onOpenFileMenu(e, file.relPath, {
              line,
              isExternal: isExternalFile,
              absPath: file.absPath,
              extraItems: chatItems.length > 0 ? chatItems : undefined
            })
          }}
          extraFallbackActions={
            <button type="button" className="primary" onClick={() => setSvgViewMode('source')}>
              <Code2 size={13} />
              切换源码视图
            </button>
          }
        />
      )}

      <div
        ref={hostRef}
        className="preview-cm-host"
        style={{ display: isSourceView ? undefined : 'none' }}
        onContextMenu={(e) => {
          const editorView = editorViewRef.current
          let lineNo = resolveIdeTargetLine()
          if (editorView) {
            const pos = editorView.posAtCoords({ x: e.clientX, y: e.clientY })
            if (pos !== null) {
              lineNo = editorView.state.doc.lineAt(pos).number
            }
          }
          const chatItems = buildChatContextMenuItems(lineNo)
          onOpenFileMenuRef.current(e, file.relPath, {
            line: lineNo,
            isExternal: isExternalFile,
            absPath: file.absPath,
            extraItems: chatItems.length > 0 ? chatItems : undefined
          })
        }}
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
