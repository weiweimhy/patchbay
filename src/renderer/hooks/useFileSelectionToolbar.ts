import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { EditorView } from '@codemirror/view'
import { pushToast } from '../stores/toastStore'
import {
  computeSelectionToolbarPosition,
  normalizeSelectedChatText,
  type ChatQuoteItem,
  type FileQuoteSourceKind,
  type SelectionAnchorRect,
  type ToolbarPosition
} from '../utils/chatSelectionHelpers'
import {
  copyToClipboard,
  extractTableClipboardFromDomSelection
} from '../utils/clipboard'
import {
  buildFileSelectionQuote,
  extractNearestDomHeadingHint
} from '../utils/fileSelectionContext'

export interface FileSelectionCapture {
  text: string
  startLine: number | null
  endLine: number | null
  codeLang?: string | null
  symbolHint?: string | null
  position: ToolbarPosition
}

export interface UseFileSelectionToolbarParams {
  enabled: boolean
  mode: 'cm' | 'dom' | 'none'
  containerRef: RefObject<HTMLElement | null>
  editorViewRef?: RefObject<EditorView | null>
  domContentRef?: RefObject<HTMLElement | null>
  relPath: string
  absPath?: string | null
  isExternal?: boolean
  totalLines?: number | null
  isDirtyDraft?: boolean
  isEditing?: boolean
  sourceKind: FileQuoteSourceKind
  metaHint?: string | null
  resetKey?: string | number | boolean
  onAddToChat?: (quote: ChatQuoteItem) => void
  onAskInSideChat?: (quote: ChatQuoteItem) => void
}

export interface UseFileSelectionToolbarResult {
  toolbar: FileSelectionCapture | null
  copied: boolean
  dismiss: (clearSelection?: boolean) => void
  captureSelectionQuote: () => ChatQuoteItem | null
  handleAddToChat: () => void
  handleAskInSideChat: () => void
  handleCopy: () => void
}

function resolveCmSelectionAnchorRect(
  view: EditorView,
  from: number,
  to: number
): SelectionAnchorRect | null {
  const scrollRect = view.scrollDOM.getBoundingClientRect()
  if (scrollRect.width === 0 || scrollRect.height === 0) return null

  // Prefer native DOM range rect when selection lives inside CM6 contentDOM
  const domSel = typeof window !== 'undefined' ? window.getSelection() : null
  if (domSel && !domSel.isCollapsed && domSel.rangeCount > 0) {
    const range = domSel.getRangeAt(0)
    if (view.contentDOM.contains(range.commonAncestorContainer)) {
      let rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        const rects = range.getClientRects()
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i]!
          if (r.width > 0 || r.height > 0) {
            rect = r
            break
          }
        }
      }
      if (rect.width > 0 || rect.height > 0) {
        const top = Math.max(scrollRect.top, Math.min(rect.top, scrollRect.bottom))
        const bottom = Math.max(top, Math.min(rect.bottom, scrollRect.bottom))
        const left = Math.max(scrollRect.left, Math.min(rect.left, scrollRect.right))
        const right = Math.max(left, Math.min(rect.right, scrollRect.right))
        return {
          top,
          bottom,
          left,
          right,
          width: Math.max(1, right - left),
          height: Math.max(1, bottom - top)
        }
      }
    }
  }

  // Fallback to CM6 coordinate API (handles virtualized multi-screen selections cleanly)
  const fromCoords = view.coordsAtPos(from)
  const toCoords = view.coordsAtPos(to)
  const anchor = fromCoords ?? toCoords
  if (!anchor) return null
  const top = Math.max(
    scrollRect.top,
    Math.min(fromCoords ? fromCoords.top : anchor.top, scrollRect.bottom)
  )
  const bottom = Math.max(
    top,
    Math.min(toCoords ? toCoords.bottom : anchor.bottom, scrollRect.bottom)
  )
  const rawLeft = fromCoords && toCoords ? Math.min(fromCoords.left, toCoords.left) : anchor.left
  const rawRight =
    fromCoords && toCoords ? Math.max(fromCoords.right, toCoords.right) : anchor.right
  const left = Math.max(scrollRect.left, Math.min(rawLeft, scrollRect.right))
  const right = Math.max(left, Math.min(rawRight, scrollRect.right))
  return {
    top,
    bottom,
    left,
    right,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top)
  }
}

export function useFileSelectionToolbar(
  params: UseFileSelectionToolbarParams
): UseFileSelectionToolbarResult {
  const {
    enabled,
    mode,
    containerRef,
    editorViewRef,
    domContentRef,
    relPath,
    absPath,
    isExternal,
    totalLines,
    isDirtyDraft,
    isEditing = false,
    sourceKind,
    metaHint,
    resetKey,
    onAddToChat,
    onAskInSideChat
  } = params

  const [toolbar, setToolbar] = useState<FileSelectionCapture | null>(null)
  const [copied, setCopied] = useState(false)
  const isPointerSelectingRef = useRef(false)
  const copyTimerRef = useRef<number | null>(null)
  const rafIdRef = useRef<number | null>(null)

  const latestMetaRef = useRef({
    relPath,
    absPath,
    isExternal,
    totalLines,
    isDirtyDraft,
    isEditing,
    sourceKind,
    metaHint,
    onAddToChat,
    onAskInSideChat
  })
  latestMetaRef.current = {
    relPath,
    absPath,
    isExternal,
    totalLines,
    isDirtyDraft,
    isEditing,
    sourceKind,
    metaHint,
    onAddToChat,
    onAskInSideChat
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const dismiss = useCallback(
    (clearSelection = false) => {
      setToolbar((prev) => (prev ? null : prev))
      setCopied(false)
      if (!clearSelection || latestMetaRef.current.isEditing) return
      if (mode === 'cm') {
        const view = editorViewRef?.current
        if (view && !view.state.selection.main.empty) {
          const head = view.state.selection.main.head
          view.dispatch({ selection: { anchor: head, head } })
        }
      }
      if (typeof window !== 'undefined') {
        try {
          window.getSelection()?.removeAllRanges()
        } catch {
          // ignore
        }
      }
    },
    [mode, editorViewRef]
  )

  const capture = useCallback((): FileSelectionCapture | null => {
    if (!enabled || mode === 'none' || typeof window === 'undefined') return null
    const containerEl = containerRef.current
    if (!containerEl) return null
    const containerRect = containerEl.getBoundingClientRect()
    if (containerRect.width === 0 || containerRect.height === 0) return null

    if (mode === 'cm') {
      const view = editorViewRef?.current
      if (!view) return null
      const sel = view.state.selection.main
      if (sel.empty) return null
      const rawText = view.state.sliceDoc(sel.from, sel.to)
      const normalized = normalizeSelectedChatText(rawText)
      if (!normalized) return null

      const startLine = view.state.doc.lineAt(sel.from).number
      const endLineAtTo = view.state.doc.lineAt(sel.to)
      const endPos = sel.to > sel.from && endLineAtTo.from === sel.to ? sel.to - 1 : sel.to
      const endLine = Math.max(startLine, view.state.doc.lineAt(endPos).number)

      const anchorRect = resolveCmSelectionAnchorRect(view, sel.from, sel.to)
      if (!anchorRect) return null

      const position = computeSelectionToolbarPosition(
        anchorRect,
        {
          top: containerRect.top,
          left: containerRect.left,
          width: containerRect.width,
          height: containerRect.height
        },
        { width: 296, height: 36 },
        { gap: 10, padding: 10, topSafeInset: 44 }
      )
      return {
        text: normalized,
        startLine,
        endLine,
        position
      }
    }

    // DOM selection mode (Markdown rendered preview, CSV table, Rich preview)
    const contentEl = domContentRef?.current
    if (!contentEl) return null
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
    const range = sel.getRangeAt(0)
    if (
      !contentEl.contains(range.startContainer) ||
      !contentEl.contains(range.endContainer)
    ) {
      return null
    }
    const toElement = (node: Node): HTMLElement | null =>
      node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
    const startEl = toElement(range.startContainer)
    const endEl = toElement(range.endContainer)
    if (
      startEl?.closest('input, textarea, button, .chat-selection-toolbar') ||
      endEl?.closest('input, textarea, button, .chat-selection-toolbar')
    ) {
      return null
    }

    const tableSelection = extractTableClipboardFromDomSelection(sel, contentEl)
    const normalized = tableSelection
      ? tableSelection.plainText
      : normalizeSelectedChatText(sel.toString())
    if (!normalized) return null

    let codeLang: string | null | undefined = undefined
    const startCode = startEl?.closest('pre code')
    const endCode = endEl?.closest('pre code')
    if (startCode && startCode === endCode) {
      const langMatch = startCode.className.match(/language-([\w.+-]+)/)
      codeLang = langMatch?.[1] ?? 'code'
    } else if (latestMetaRef.current.sourceKind === 'csv') {
      codeLang = 'csv'
    }

    const symbolHint =
      latestMetaRef.current.sourceKind === 'markdown'
        ? extractNearestDomHeadingHint(contentEl, range.startContainer)
        : null

    let anchorRect = range.getBoundingClientRect()
    if (anchorRect.width === 0 && anchorRect.height === 0) {
      const rects = range.getClientRects()
      for (let i = 0; i < rects.length; i++) {
        const candidate = rects[i]!
        if (candidate.width > 0 || candidate.height > 0) {
          anchorRect = candidate
          break
        }
      }
    }
    if (anchorRect.width === 0 && anchorRect.height === 0) return null

    const position = computeSelectionToolbarPosition(
      {
        top: anchorRect.top,
        left: anchorRect.left,
        width: anchorRect.width,
        height: anchorRect.height,
        bottom: anchorRect.bottom,
        right: anchorRect.right
      },
      {
        top: containerRect.top,
        left: containerRect.left,
        width: containerRect.width,
        height: containerRect.height
      },
      { width: 296, height: 36 },
      { gap: 10, padding: 10, topSafeInset: 44 }
    )

    return {
      text: normalized,
      startLine: null,
      endLine: null,
      ...(codeLang !== undefined ? { codeLang } : {}),
      symbolHint,
      position
    }
  }, [enabled, mode, containerRef, editorViewRef, domContentRef])

  const syncToolbar = useCallback(() => {
    if (isPointerSelectingRef.current) return
    const next = capture()
    setCopied(false)
    setToolbar(next)
  }, [capture])

  const buildQuoteFromCapture = useCallback(
    (captured: FileSelectionCapture): ChatQuoteItem | null => {
      const meta = latestMetaRef.current
      const docText = mode === 'cm' ? editorViewRef?.current?.state.doc.toString() ?? null : null
      const docLines = mode === 'cm' ? editorViewRef?.current?.state.doc.lines ?? meta.totalLines : meta.totalLines
      return buildFileSelectionQuote({
        relPath: meta.relPath,
        absPath: meta.absPath,
        isExternal: meta.isExternal,
        selectedText: captured.text,
        startLine: captured.startLine,
        endLine: captured.endLine,
        totalLines: docLines,
        docText,
        ...(captured.codeLang !== undefined ? { codeLang: captured.codeLang } : {}),
        ...(captured.symbolHint !== undefined ? { symbolHint: captured.symbolHint } : {}),
        isDirtyDraft: meta.isDirtyDraft,
        sourceKind: meta.sourceKind,
        metaHint: meta.metaHint
      })
    },
    [mode, editorViewRef]
  )

  const captureSelectionQuote = useCallback((): ChatQuoteItem | null => {
    const captured = capture()
    if (!captured) return null
    return buildQuoteFromCapture(captured)
  }, [capture, buildQuoteFromCapture])

  useEffect(() => {
    setToolbar(null)
    setCopied(false)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [enabled, mode, relPath, resetKey])

  useEffect(() => {
    if (!enabled || mode === 'none') {
      isPointerSelectingRef.current = false
      return
    }
    const containerEl = containerRef.current
    if (!containerEl) return

    const scheduleSyncToolbar = () => {
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current)
      }
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = null
        syncToolbar()
      })
    }

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('.chat-selection-toolbar')) return
      // Ignore right-click so context menu keeps current selection intact
      if (e.button === 2) return
      isPointerSelectingRef.current = true
      setToolbar((prev) => (prev ? null : prev))
    }

    const onDocumentMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (!target) return
      if (containerEl.contains(target) || target.closest('.chat-selection-toolbar')) return
      setToolbar((prev) => (prev ? null : prev))
    }

    const onWindowMouseUp = () => {
      if (!isPointerSelectingRef.current) return
      isPointerSelectingRef.current = false
      scheduleSyncToolbar()
    }

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setToolbar((prev) => (prev ? null : prev))
        return
      }
      if (
        e.shiftKey ||
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a')
      ) {
        scheduleSyncToolbar()
      } else if (latestMetaRef.current.isEditing) {
        setToolbar((prev) => (prev ? null : prev))
      }
    }

    const onSelectionChange = () => {
      if (isPointerSelectingRef.current) return
      if (mode === 'cm') {
        const view = editorViewRef?.current
        if (!view || view.state.selection.main.empty) {
          setToolbar((prev) => (prev ? null : prev))
        }
        return
      }
      const sel = window.getSelection()
      const contentEl = domContentRef?.current
      if (
        !sel ||
        sel.isCollapsed ||
        sel.rangeCount === 0 ||
        !contentEl ||
        !contentEl.contains(sel.getRangeAt(0).commonAncestorContainer)
      ) {
        setToolbar((prev) => (prev ? null : prev))
      }
    }

    const onScrollCapture = () => {
      setToolbar((prev) => (prev ? null : prev))
    }

    const onWindowResize = () => {
      setToolbar((prev) => (prev ? null : prev))
    }

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setToolbar((prev) => (prev ? null : prev))
      }
    }

    containerEl.addEventListener('mousedown', onMouseDown)
    containerEl.addEventListener('keyup', onKeyUp)
    containerEl.addEventListener('scroll', onScrollCapture, true)
    document.addEventListener('mousedown', onDocumentMouseDown, true)
    document.addEventListener('selectionchange', onSelectionChange)
    window.addEventListener('mouseup', onWindowMouseUp)
    window.addEventListener('resize', onWindowResize)
    window.addEventListener('keydown', onWindowKeyDown)
    return () => {
      isPointerSelectingRef.current = false
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
      containerEl.removeEventListener('mousedown', onMouseDown)
      containerEl.removeEventListener('keyup', onKeyUp)
      containerEl.removeEventListener('scroll', onScrollCapture, true)
      document.removeEventListener('mousedown', onDocumentMouseDown, true)
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('resize', onWindowResize)
      window.removeEventListener('keydown', onWindowKeyDown)
    }
  }, [enabled, mode, containerRef, editorViewRef, domContentRef, syncToolbar])

  const handleAddToChat = useCallback(() => {
    if (!toolbar) return
    const quote = buildQuoteFromCapture(toolbar)
    if (!quote) return
    latestMetaRef.current.onAddToChat?.(quote)
    dismiss(true)
  }, [toolbar, buildQuoteFromCapture, dismiss])

  const handleAskInSideChat = useCallback(() => {
    if (!toolbar) return
    const quote = buildQuoteFromCapture(toolbar)
    if (!quote) return
    latestMetaRef.current.onAskInSideChat?.(quote)
    dismiss(true)
  }, [toolbar, buildQuoteFromCapture, dismiss])

  const handleCopy = useCallback(() => {
    if (!toolbar) return
    const text = toolbar.text
    void copyToClipboard(text).then((ok) => {
      if (!ok) {
        pushToast({ tone: 'error', message: '复制失败：剪贴板不可用' })
        return
      }
      setCopied(true)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        dismiss(false)
      }, 600)
    })
  }, [toolbar, dismiss])

  return {
    toolbar,
    copied,
    dismiss,
    captureSelectionQuote,
    handleAddToChat,
    handleAskInSideChat,
    handleCopy
  }
}
