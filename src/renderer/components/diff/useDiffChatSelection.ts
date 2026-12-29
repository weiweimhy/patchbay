import { useCallback, type RefObject } from 'react'
import type { EditorView } from '@codemirror/view'
import type { DiffBaselineSource } from '@shared/types'
import { useFileSelectionToolbar } from '../../hooks/useFileSelectionToolbar'
import type { ContextMenuItem } from '../../stores/contextMenuStore'
import type { ChatQuoteItem } from '../../utils/chatSelectionHelpers'
import { buildWholeFileQuote } from '../../utils/fileSelectionContext'

export interface UseDiffChatSelectionParams {
  isDetachedWindow: boolean
  shouldSkipEditor: boolean
  isCommentComposerOpen: boolean
  rootRef: RefObject<HTMLDivElement | null>
  editorViewRef: RefObject<EditorView | null>
  relPath: string
  baselineSource: DiffBaselineSource
  totalDocLines: number
  targetIdeLine: number
  normalizedDiskText: string
  onAddQuoteToChat?: (quote: ChatQuoteItem) => void
  onAskInSideChat?: (quote: ChatQuoteItem) => void
  onHeaderContextMenuRef: RefObject<
    ((e: React.MouseEvent, line?: number, extraItems?: ContextMenuItem[]) => void) | undefined
  >
}

export function useDiffChatSelection({
  isDetachedWindow,
  shouldSkipEditor,
  isCommentComposerOpen,
  rootRef,
  editorViewRef,
  relPath,
  baselineSource,
  totalDocLines,
  targetIdeLine,
  normalizedDiskText,
  onAddQuoteToChat,
  onAskInSideChat,
  onHeaderContextMenuRef
}: UseDiffChatSelectionParams) {
  const selectionBar = useFileSelectionToolbar({
    enabled:
      !isDetachedWindow &&
      !shouldSkipEditor &&
      !isCommentComposerOpen &&
      Boolean(onAddQuoteToChat || onAskInSideChat),
    mode: shouldSkipEditor ? 'none' : 'cm',
    containerRef: rootRef,
    editorViewRef,
    relPath,
    totalLines: totalDocLines,
    sourceKind: 'diff',
    resetKey: `${relPath}:${baselineSource}:${shouldSkipEditor ? 'skip' : 'cm'}`,
    onAddToChat: onAddQuoteToChat,
    onAskInSideChat
  })

  const resolveDiffQuote = useCallback(
    (fallbackLine?: number) =>
      selectionBar.captureSelectionQuote() ??
      buildWholeFileQuote({
        relPath,
        totalLines: shouldSkipEditor ? null : totalDocLines,
        viewportLine: fallbackLine ?? targetIdeLine,
        docText: shouldSkipEditor ? null : normalizedDiskText,
        sourceKind: 'diff'
      }),
    [selectionBar, relPath, shouldSkipEditor, totalDocLines, targetIdeLine, normalizedDiskText]
  )

  const handleQuickAddDiffToChat = useCallback(() => {
    if (!onAddQuoteToChat) return
    const quote = resolveDiffQuote()
    if (!quote) return
    onAddQuoteToChat(quote)
    selectionBar.dismiss(true)
  }, [onAddQuoteToChat, resolveDiffQuote, selectionBar])

  const handleQuickAskDiffInSideChat = useCallback(() => {
    if (!onAskInSideChat) return
    const quote = resolveDiffQuote()
    if (!quote) return
    onAskInSideChat(quote)
    selectionBar.dismiss(true)
  }, [onAskInSideChat, resolveDiffQuote, selectionBar])

  const handleWrappedHeaderContextMenu = useCallback(
    (e: React.MouseEvent, line?: number) => {
      let extraItems: ContextMenuItem[] | undefined
      if (!isDetachedWindow && (onAddQuoteToChat || onAskInSideChat)) {
        const selectionQuote = selectionBar.captureSelectionQuote()
        const targetQuote =
          selectionQuote ??
          buildWholeFileQuote({
            relPath,
            totalLines: shouldSkipEditor ? null : totalDocLines,
            viewportLine: line ?? targetIdeLine,
            docText: shouldSkipEditor ? null : normalizedDiskText,
            sourceKind: 'diff'
          })
        if (targetQuote) {
          const hint = selectionQuote ? '选中内容' : '当前文件'
          const items: ContextMenuItem[] = []
          if (onAddQuoteToChat) {
            items.push({
              id: 'diff-add-to-chat',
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
              id: 'diff-ask-side-chat',
              label: '在侧边聊天提问',
              hint,
              onSelect: () => {
                onAskInSideChat(targetQuote)
                selectionBar.dismiss(true)
              }
            })
          }
          if (items.length > 0) extraItems = items
        }
      }
      onHeaderContextMenuRef.current?.(e, line, extraItems)
    },
    [
      isDetachedWindow,
      selectionBar,
      relPath,
      shouldSkipEditor,
      totalDocLines,
      targetIdeLine,
      normalizedDiskText,
      onAddQuoteToChat,
      onAskInSideChat,
      onHeaderContextMenuRef
    ]
  )

  return {
    selectionBar,
    handleQuickAddDiffToChat,
    handleQuickAskDiffInSideChat,
    handleWrappedHeaderContextMenu
  }
}
