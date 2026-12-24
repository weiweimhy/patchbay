import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { ChatMessage, Project, Session, SessionLineage } from '@shared/types'
import {
  classifyMarkdownHref,
  collectSessionHandoffCandidates,
  handleMarkdownLink,
  isLikelyExternalLocalHref,
  matchSessionHandoffHref,
  normalizeCodespanLookupHref,
  openExternalHref
} from '../../hooks/markdownLink'
import type { StreamingTurnState } from '../../stores/chatStore'
import { useContextMenuStore } from '../../stores/contextMenuStore'
import { useHandoffStore } from '../../stores/handoffStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkbenchStore } from '../../stores/workbenchStore'
import { useSideChatStore } from '../../utils/sideChatStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { normalizeQuestionItems, stripQuestionDumpFromContent } from '../../utils/agentQuestionHelpers'
import {
  extractDraggableChatTarget,
  normalizeDraggedFileHrefToReference,
  PATCHBAY_CHAT_FILE_MIME,
  PATCHBAY_CHAT_TEXT_MIME,
  serializeChatDraggedFilePayload,
  serializeChatDraggedTextPayload
} from '../../utils/chatDragHelpers'
import {
  hasMessageProcessDetails,
  resolveInheritedFoldOnSettle,
  updateExpandedCodeBlockMap,
  updateMessageFoldStateMap,
  type InheritedFoldPreference,
  type PendingFoldInheritance
} from '../../utils/chatPaneHelpers'
import { resolveStreamingPhaseLabel } from '../../utils/chatProcessSummary'
import { createChatQuoteItem, type ChatQuoteItem } from '../../utils/chatSelectionHelpers'
import { copyToClipboard } from '../../utils/clipboard'
import { OPEN_IN_EXPLORER_LABEL } from '../workbench/workbenchFileMenu'
import { appendFileReferencesToDraft } from '../../utils/composerHelpers'
import { formatExternalIdeMenuLabel } from '../../utils/externalIdeHelpers'
import {
  renderSafeMarkdownHtml,
  type RenderSafeMarkdownOptions
} from '../../utils/safeMarkdown'
import { extractTurnReplyPreview } from '../../utils/turnOutline'
import type { ChatImageLightboxState } from './ChatImageLightbox'
import type { MessageLightboxItem } from './MessageAttachmentsGallery'
import type { OpenWorkspacePathHandler } from './ToolCallItemView'
import type { SelectionToolbarState } from './useChatMessageActions'

export const STREAMING_RENDER_THROTTLE_MS = 80

/**
 * Leading + trailing ~80ms throttle for high-frequency streaming text so Markdown
 * re-parsing stays smooth while immediately flushing on reset/empty.
 */
export function useThrottledStreamingText(
  text: string,
  intervalMs = STREAMING_RENDER_THROTTLE_MS
): string {
  const [throttled, setThrottled] = useState(text)
  const lastEmitAtRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const latestRef = useRef(text)
  latestRef.current = text

  useEffect(() => {
    // Immediate sync when stream clears or restarts with a shorter turn
    if (!text || text.length < throttled.length) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastEmitAtRef.current = Date.now()
      setThrottled(text)
      return
    }

    const now = Date.now()
    const elapsed = now - lastEmitAtRef.current
    if (elapsed >= intervalMs) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      lastEmitAtRef.current = now
      setThrottled(text)
      return
    }

    if (timerRef.current === null) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        lastEmitAtRef.current = Date.now()
        setThrottled(latestRef.current)
      }, Math.max(16, intervalMs - elapsed))
    }
  }, [text, intervalMs, throttled.length])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  return text ? throttled : ''
}

export function renderMarkdownHtml(md: string, opts?: RenderSafeMarkdownOptions): string {
  return renderSafeMarkdownHtml(md, opts)
}

export interface StreamFoldState {
  turnKey: string | null
  thinkingOpen: boolean
  toolsOpen: boolean
}

export interface UseChatStreamingRenderParams {
  activeSessionId: string | null
  activeSession: Session | null
  activeProject: Project | null
  messages: ChatMessage[]
  streaming: StreamingTurnState | undefined
  lineageRef: MutableRefObject<SessionLineage | null>
  defaultExpandThinking: boolean
  defaultExpandTools: boolean
  canOpenExternalIde: boolean
  showChatNotice: (tone: 'success' | 'error', message: string, autoHideMs?: number) => void
  setPromptText: (next: string | ((prev: string) => string), target?: string) => void
  bumpFocusSignal: () => void
  captureChatSelection: () => SelectionToolbarState | null
  onAddQuoteToMainChat: (quote: ChatQuoteItem) => void
  onDismissSelectionToolbar: (clearDomSelection?: boolean) => void
  onClearSelectionToolbar: () => void
}

export function useChatStreamingRender(params: UseChatStreamingRenderParams) {
  const {
    activeSessionId,
    activeSession,
    activeProject,
    messages,
    streaming,
    lineageRef,
    defaultExpandThinking,
    defaultExpandTools,
    canOpenExternalIde,
    showChatNotice,
    setPromptText,
    bumpFocusSignal,
    captureChatSelection,
    onAddQuoteToMainChat,
    onDismissSelectionToolbar,
    onClearSelectionToolbar
  } = params

  const { openFilePreview, openExternalFilePreview, openDiffTab } = useWorkbenchStore(
    useShallow((s) => ({
      openFilePreview: s.openFilePreview,
      openExternalFilePreview: s.openExternalFilePreview,
      openDiffTab: s.openDiffTab
    }))
  )
  const openMenu = useContextMenuStore((s) => s.openMenu)
  const launchExternalIde = useContextMenuStore((s) => s.launchExternalIde)
  const openHandoffDrawer = useHandoffStore((s) => s.openHandoffDrawer)
  const closeHandoffDrawer = useHandoffStore((s) => s.closeHandoffDrawer)
  const onOpenSideChatWithQuote = useSideChatStore((s) => s.openWithQuote)

  const [msgLightbox, setMsgLightbox] = useState<ChatImageLightboxState | null>(null)

  const handleOpenAttachmentLightbox = useCallback(
    (items: MessageLightboxItem[], index: number) => {
      if (items.length === 0) return
      setMsgLightbox({
        items,
        index: Math.max(0, Math.min(index, items.length - 1))
      })
    },
    []
  )

  const stepMsgLightbox = useCallback((delta: -1 | 1) => {
    setMsgLightbox((cur) => {
      if (!cur || cur.items.length <= 1) return cur
      const nextIndex = (cur.index + delta + cur.items.length) % cur.items.length
      return { ...cur, index: nextIndex }
    })
  }, [])

  const handleCloseMsgLightbox = useCallback(() => setMsgLightbox(null), [])

  useEffect(() => {
    setMsgLightbox(null)
  }, [activeSessionId])

  const hasRunningToolCall = Boolean(streaming?.toolCalls.some((t) => t.status === 'running'))
  const streamTurnKey = streaming
    ? `${activeSessionId ?? ''}:${streaming.turnId || 'active'}`
    : null

  const [streamFoldState, setStreamFoldState] = useState<StreamFoldState>({
    turnKey: null,
    thinkingOpen: false,
    toolsOpen: false
  })
  const pendingFoldInheritBySessionRef = useRef<Record<string, PendingFoldInheritance>>({})
  const [globalProcessCollapsed, setGlobalProcessCollapsed] = useState(false)
  const [foldStateByMsgId, setFoldStateByMsgId] = useState<
    Record<string, InheritedFoldPreference>
  >({})

  const handleToggleGlobalProcessFold = useCallback(() => {
    setGlobalProcessCollapsed((prev) => !prev)
    setFoldStateByMsgId({})
  }, [])

  const handleToggleTurnProcessFold = useCallback((messageId: string, collapse: boolean) => {
    setFoldStateByMsgId((prev) =>
      updateMessageFoldStateMap(prev, messageId, {
        thinkingOpen: !collapse,
        toolsOpen: !collapse,
        stepsOpen: !collapse,
        showSucceededTools: !collapse
      })
    )
  }, [])

  const handleToggleMessageFold = useCallback(
    (
      messageId: string,
      field: 'thinkingOpen' | 'toolsOpen' | 'stepsOpen' | 'showSucceededTools',
      baseline?: {
        thinkingOpen: boolean
        toolsOpen: boolean
        stepsOpen: boolean
        showSucceededTools: boolean
      }
    ) => {
      setFoldStateByMsgId((prev) => {
        const existing = prev[messageId]
        const baseThinking =
          baseline?.thinkingOpen ??
          existing?.thinkingOpen ??
          (globalProcessCollapsed ? false : defaultExpandThinking)
        const baseTools =
          baseline?.toolsOpen ??
          existing?.toolsOpen ??
          (globalProcessCollapsed ? false : defaultExpandTools)
        const baseSteps = baseline?.stepsOpen ?? existing?.stepsOpen ?? !globalProcessCollapsed
        const baseShowSucceeded =
          baseline?.showSucceededTools ?? existing?.showSucceededTools ?? false
        const current =
          field === 'thinkingOpen'
            ? baseThinking
            : field === 'toolsOpen'
              ? baseTools
              : field === 'stepsOpen'
                ? baseSteps
                : baseShowSucceeded
        return updateMessageFoldStateMap(prev, messageId, {
          thinkingOpen: baseThinking,
          toolsOpen: baseTools,
          stepsOpen: baseSteps,
          showSucceededTools: baseShowSucceeded,
          [field]: !current
        })
      })
    },
    [defaultExpandThinking, defaultExpandTools, globalProcessCollapsed]
  )

  const [expandedCodeBlocksByMsg, setExpandedCodeBlocksByMsg] = useState<
    Record<string, Record<number, boolean>>
  >({})
  const pendingStreamCodeScopeRef = useRef<
    Record<string, { scopeId: string; prevLastAssistantId: string | null }>
  >({})
  const streamCodeScopeId = streamTurnKey ? `stream:${streamTurnKey}` : null

  const streamingKeyedWarnings = useMemo(() => {
    if (!streaming || streaming.warnings.length === 0) return []
    const prefix = streamTurnKey ?? activeSessionId ?? 'stream'
    const seen = new Map<string, number>()
    return streaming.warnings.map((text) => {
      const count = (seen.get(text) ?? 0) + 1
      seen.set(text, count)
      return { key: `${prefix}:warn:${text}:${count}`, text }
    })
  }, [streaming, streamTurnKey, activeSessionId])

  const streamThinkingOpen =
    streamFoldState.turnKey === streamTurnKey ? streamFoldState.thinkingOpen : defaultExpandThinking
  const streamToolsOpen =
    streamFoldState.turnKey === streamTurnKey ? streamFoldState.toolsOpen : defaultExpandTools
  const isActivelyThinking = Boolean(
    streaming &&
      streaming.thinking &&
      !streaming.text &&
      !streaming.toolCalls.some((tc) => tc.status === 'running')
  )

  const latestAssistantMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'assistant') return messages[i].id
    }
    return null
  }, [messages])

  useEffect(() => {
    if (!activeSessionId || !streaming || !streamTurnKey) return
    const existing = pendingFoldInheritBySessionRef.current[activeSessionId]
    const prevLastAssistantId =
      existing && existing.turnKey === streamTurnKey
        ? existing.prevLastAssistantId
        : latestAssistantMessageId
    pendingFoldInheritBySessionRef.current[activeSessionId] = {
      sessionId: activeSessionId,
      turnKey: streamTurnKey,
      prevLastAssistantId,
      thinkingOpen: streamThinkingOpen,
      toolsOpen: streamToolsOpen
    }
    if (streamCodeScopeId) {
      const existingCode = pendingStreamCodeScopeRef.current[activeSessionId]
      pendingStreamCodeScopeRef.current[activeSessionId] = {
        scopeId: streamCodeScopeId,
        prevLastAssistantId:
          existingCode && existingCode.scopeId === streamCodeScopeId
            ? existingCode.prevLastAssistantId
            : latestAssistantMessageId
      }
    }
  }, [
    activeSessionId,
    streaming,
    streamTurnKey,
    streamCodeScopeId,
    streamThinkingOpen,
    streamToolsOpen,
    latestAssistantMessageId
  ])

  useEffect(() => {
    if (!activeSessionId || streaming) return
    const pending = pendingFoldInheritBySessionRef.current[activeSessionId]
    const resolved = resolveInheritedFoldOnSettle(pending, messages, activeSessionId)
    if (resolved) {
      setFoldStateByMsgId((prev) =>
        updateMessageFoldStateMap(prev, resolved.messageId, resolved.preference)
      )
      delete pendingFoldInheritBySessionRef.current[activeSessionId]
    }
    const pendingCode = pendingStreamCodeScopeRef.current[activeSessionId]
    if (pendingCode) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg?.role === 'assistant') {
          if (msg.id !== pendingCode.prevLastAssistantId) {
            setExpandedCodeBlocksByMsg((prev) => {
              const streamPrefs = prev[pendingCode.scopeId]
              if (!streamPrefs) return prev
              const next = { ...prev, [msg.id]: { ...streamPrefs } }
              delete next[pendingCode.scopeId]
              return next
            })
            delete pendingStreamCodeScopeRef.current[activeSessionId]
          }
          break
        }
      }
    }
  }, [activeSessionId, streaming, messages])

  const toggleStreamThinking = useCallback(() => {
    setStreamFoldState((prev) => ({
      turnKey: streamTurnKey,
      thinkingOpen:
        prev.turnKey === streamTurnKey ? !prev.thinkingOpen : !defaultExpandThinking,
      toolsOpen: prev.turnKey === streamTurnKey ? prev.toolsOpen : defaultExpandTools
    }))
  }, [streamTurnKey, defaultExpandThinking, defaultExpandTools])

  const toggleStreamTools = useCallback(() => {
    setStreamFoldState((prev) => ({
      turnKey: streamTurnKey,
      thinkingOpen: prev.turnKey === streamTurnKey ? prev.thinkingOpen : defaultExpandThinking,
      toolsOpen: prev.turnKey === streamTurnKey ? !prev.toolsOpen : !defaultExpandTools
    }))
  }, [streamTurnKey, defaultExpandThinking, defaultExpandTools])

  const throttledStreamingText = useThrottledStreamingText(streaming?.text ?? '')
  const throttledStreamingThinking = useThrottledStreamingText(streaming?.thinking ?? '')

  const streamingReplyPreview = useMemo(() => {
    if (!streaming) return ''
    if (throttledStreamingText) {
      const preview = extractTurnReplyPreview(throttledStreamingText)
      if (preview) return preview
    }
    return resolveStreamingPhaseLabel(streaming)
  }, [streaming, throttledStreamingText])

  const streamExpandedCodeBlocks = streamCodeScopeId
    ? expandedCodeBlocksByMsg[streamCodeScopeId]
    : undefined

  const streamingParsedQuestions = useMemo(
    () => (streaming?.questions?.length ? normalizeQuestionItems(streaming.questions) : []),
    [streaming?.questions]
  )

  const streamingDisplayText = useMemo(() => {
    if (!throttledStreamingText) return ''
    if (streamingParsedQuestions.length > 0) {
      return stripQuestionDumpFromContent(throttledStreamingText, streamingParsedQuestions, {
        streaming: true
      })
    }
    return throttledStreamingText
  }, [throttledStreamingText, streamingParsedQuestions])

  const streamingRenderedHtml = useMemo(
    () =>
      streaming?.text && streamingDisplayText
        ? renderMarkdownHtml(streamingDisplayText, {
            streaming: true,
            expandedCodeBlocks: streamExpandedCodeBlocks
          })
        : '',
    [streaming?.text, streamingDisplayText, streamExpandedCodeBlocks]
  )

  const streamingToolSignature = useMemo(() => {
    if (!streaming || streaming.toolCalls.length === 0) return 0
    return streaming.toolCalls.reduce(
      (acc, tc) =>
        acc +
        tc.argsPreview.length +
        (tc.outputPreview?.length ?? 0) +
        (tc.status === 'done' ? 1 : tc.status === 'error' ? 2 : 0),
      0
    )
  }, [streaming])

  const streamingStepsSignature = useMemo(() => {
    if (!streaming || streaming.steps.length === 0) return ''
    return streaming.steps.map((s) => `${s.status}:${s.title}`).join('|')
  }, [streaming])

  const hasAnyProcessDetails = useMemo(
    () => messages.some((m) => m.role === 'assistant' && hasMessageProcessDetails(m)),
    [messages]
  )

  const lastAssistantMessageId = latestAssistantMessageId

  // File & Markdown link interceptor, drag-out & context menu
  const openExternalFileTarget = useCallback(
    async (rawHref: string, range?: { startLine?: number; endLine?: number }) => {
      if (typeof transport.readExternalFile !== 'function') {
        throw new Error('远端会话不支持打开宿主机工作区外文件')
      }
      if (!activeProject) {
        if (typeof transport.openLocalPath === 'function') {
          const res = await transport.openLocalPath(rawHref)
          pushToast({
            tone: 'info',
            message:
              res.mode === 'reveal'
                ? `已在资源管理器中定位：${res.absPath}`
                : `已使用系统默认应用打开：${res.absPath}`,
            durationMs: 2600
          })
          return
        }
        throw new Error('请先选择项目或使用桌面端打开本地文件')
      }
      try {
        const content = await openExternalFilePreview(activeProject.id, rawHref, {
          startLine: range?.startLine,
          endLine: range?.endLine,
          openTabWhenBinary: false
        })
        const hasRichInline = Boolean(
          content.imagePreview || (content.richPreview && content.richPreview.kind !== 'binary-hex')
        )
        if (content.isBinary && !hasRichInline && typeof transport.openLocalPath === 'function') {
          const res = await transport.openLocalPath(content.absPath)
          pushToast({
            tone: 'info',
            message:
              res.mode === 'reveal'
                ? `已在资源管理器中定位：${res.absPath}`
                : `已使用系统默认应用打开：${res.absPath}`,
            durationMs: 2600
          })
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (/文件夹而非文件/.test(message) && typeof transport.openLocalPath === 'function') {
          const res = await transport.openLocalPath(rawHref, { revealInFolder: true })
          pushToast({
            tone: 'info',
            message: `已在资源管理器中定位：${res.absPath}`,
            durationMs: 2600
          })
          return
        }
        throw err
      }
    },
    [activeProject, openExternalFilePreview]
  )

  const handleInsertFileRefToComposer = useCallback(
    (rawHref: string, label?: string) => {
      const normalized = normalizeDraggedFileHrefToReference(rawHref, {
        projectRootPath: activeProject?.rootPath ?? null,
        label
      })
      if (!normalized) return
      setPromptText((prev) => appendFileReferencesToDraft(prev, [normalized.referenceText]))
      bumpFocusSignal()
      pushToast({
        id: 'composer-file-path-ref',
        tone: 'info',
        message: `已添加到输入框：${normalized.displayName}`,
        durationMs: 2400
      })
    },
    [activeProject?.rootPath, bumpFocusSignal, setPromptText]
  )

  const handleOpenToolWorkspacePath = useCallback<OpenWorkspacePathHandler>(
    (rawPath, range) => {
      const classified = classifyMarkdownHref(rawPath)
      if (classified.kind === 'external' || classified.kind === 'mailto') {
        openExternalHref(classified.target)
        return
      }
      void (async () => {
        if (!activeProject) {
          if (isLikelyExternalLocalHref(rawPath)) {
            try {
              await openExternalFileTarget(rawPath, range)
            } catch (err) {
              showChatNotice('error', err instanceof Error ? err.message : String(err))
            }
            return
          }
          showChatNotice('error', '请先选择文件所属项目')
          return
        }
        try {
          const hasProjectSession = Boolean(activeSession && activeSession.projectId === activeProject.id)
          const wtPath = hasProjectSession ? (activeSession!.worktreePath ?? null) : null
          const resolved = wtPath
            ? await transport.resolveWorkspaceLink(activeProject.id, rawPath, wtPath)
            : await transport.resolveWorkspaceLink(activeProject.id, rawPath)
          if (!resolved.isWorkspaceFile || !resolved.relPath) {
            if (isLikelyExternalLocalHref(rawPath)) {
              await openExternalFileTarget(rawPath, range)
              return
            }
            showChatNotice('error', `无法定位工作区文件：${rawPath}`)
            return
          }
          await openFilePreview(activeProject.id, resolved.relPath, {
            startLine: range?.startLine ?? resolved.startLine,
            endLine: range?.endLine ?? resolved.endLine,
            ...(hasProjectSession ? { worktreePath: wtPath } : {})
          })
        } catch (err) {
          showChatNotice('error', err instanceof Error ? err.message : String(err))
        }
      })()
    },
    [activeProject, activeSession, openExternalFileTarget, openFilePreview, showChatNotice]
  )

  const getActiveSessionHandoffCandidates = useCallback(() => {
    if (!activeSessionId) return []
    return collectSessionHandoffCandidates({
      handoffs: useHandoffStore.getState().handoffsBySession[activeSessionId],
      sessionHandoffPath: activeSession?.handoffPath,
      lineageHandoffFileName: lineageRef.current?.handoffFileName
    })
  }, [activeSessionId, activeSession?.handoffPath, lineageRef])

  // Unified Markdown click handler: code block copy/collapse + workspace link interceptor (Invariant #7)
  const handleMarkdownClickInternal = useCallback(
    async (
      e: React.MouseEvent<HTMLDivElement>,
      opts?: { closeHandoffOnWorkspace?: boolean }
    ) => {
      const targetEl = e.target as HTMLElement

      const collapseBtn = targetEl.closest(
        'button[data-toggle-code-collapse="1"]'
      ) as HTMLButtonElement | null
      if (collapseBtn) {
        e.preventDefault()
        e.stopPropagation()
        const block = collapseBtn.closest('.md-code-block')
        if (block) {
          const nextCollapsed = block.classList.toggle('is-collapsed')
          const lineCount = collapseBtn.dataset.lineCount || ''
          const suffix = lineCount ? `（共 ${lineCount} 行）` : ''
          collapseBtn.textContent = nextCollapsed
            ? `展开全部代码${suffix}`
            : `收起代码${suffix}`
          collapseBtn.setAttribute('aria-expanded', String(!nextCollapsed))
          const scopeEl = collapseBtn.closest<HTMLElement>('[data-code-scope-id]')
          const scopeId = scopeEl?.dataset.codeScopeId
          const rawIdx = collapseBtn.dataset.codeIndex
          const blockIndex = rawIdx !== undefined ? Number.parseInt(rawIdx, 10) : Number.NaN
          if (scopeId && Number.isFinite(blockIndex)) {
            setExpandedCodeBlocksByMsg((prev) =>
              updateExpandedCodeBlockMap(prev, scopeId, blockIndex, !nextCollapsed)
            )
          }
        }
        return
      }

      const copyBtn = targetEl.closest('button[data-copy-code="1"]') as HTMLButtonElement | null
      if (copyBtn) {
        e.preventDefault()
        e.stopPropagation()
        const block = copyBtn.closest('.md-code-block')
        const codeText = block?.querySelector('pre code')?.textContent ?? ''
        if (codeText) {
          const ok = await copyToClipboard(codeText)
          if (ok) {
            const orig = copyBtn.textContent
            copyBtn.textContent = '已复制 ✓'
            copyBtn.classList.add('copied')
            window.setTimeout(() => {
              copyBtn.textContent = orig || '复制'
              copyBtn.classList.remove('copied')
            }, 1500)
          } else {
            showChatNotice('error', '复制代码失败：剪贴板不可用')
          }
        }
        return
      }

      const imgEl = targetEl.closest('img') as HTMLImageElement | null
      if (imgEl && !imgEl.closest('a')) {
        const src = imgEl.currentSrc || imgEl.getAttribute('src') || ''
        if (src) {
          e.preventDefault()
          e.stopPropagation()
          const fileName =
            imgEl.alt?.trim() ||
            (() => {
              try {
                const clean = src.split('?')[0].split('#')[0]
                const seg = clean.split('/').pop()
                return seg ? decodeURIComponent(seg) : '图片预览'
              } catch {
                return '图片预览'
              }
            })()
          handleOpenAttachmentLightbox(
            [
              {
                att: {
                  id: `md-img-${src}`,
                  fileName,
                  absPath: '',
                  mimeType: '',
                  size: 0
                },
                src
              }
            ],
            0
          )
          return
        }
      }

      try {
        const handoffCandidates = getActiveSessionHandoffCandidates()
        const hasProjectSession = Boolean(
          activeProject && activeSession && activeSession.projectId === activeProject.id
        )
        const sessionWtPath = hasProjectSession ? (activeSession!.worktreePath ?? null) : null
        const handledKind = await handleMarkdownLink(
          e,
          activeProject?.id,
          (rel, range) =>
            openFilePreview(activeProject!.id, rel, {
              ...range,
              ...(hasProjectSession ? { worktreePath: sessionWtPath } : {})
            }),
          {
            openExternalFile: (rawHref) => openExternalFileTarget(rawHref),
            ...(sessionWtPath ? { worktreePath: sessionWtPath } : {}),
            ...(activeSessionId
              ? {
                  resolveSessionHandoff: (rawHref: string) =>
                    matchSessionHandoffHref(rawHref, handoffCandidates)?.fileName ?? null,
                  openSessionHandoff: (fileName: string) =>
                    openHandoffDrawer(activeSessionId, fileName)
                }
              : {})
          }
        )
        if (
          (handledKind === 'workspace' || handledKind === 'external-file') &&
          opts?.closeHandoffOnWorkspace
        ) {
          closeHandoffDrawer()
        }
      } catch (err) {
        showChatNotice('error', err instanceof Error ? err.message : String(err))
      }
    },
    [
      activeProject,
      activeSession,
      activeSessionId,
      closeHandoffDrawer,
      getActiveSessionHandoffCandidates,
      handleOpenAttachmentLightbox,
      openExternalFileTarget,
      openFilePreview,
      openHandoffDrawer,
      showChatNotice
    ]
  )

  const handleChatDragStart = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const dt = e.dataTransfer
      if (!dt) return
      const targetEl =
        e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null

      const selectedChat = captureChatSelection()
      const draggableTarget = extractDraggableChatTarget(targetEl)
      const isMultiSpanSelection = (() => {
        if (!selectedChat) return false
        if (!draggableTarget) return true
        const anchorEl = targetEl?.closest('a[href], [data-drag-file-path]') ?? null
        const sel = window.getSelection()
        if (!anchorEl || !sel || sel.rangeCount === 0 || sel.isCollapsed) return false
        const range = sel.getRangeAt(0)
        const intersectsAnchor =
          typeof range.intersectsNode === 'function' ? range.intersectsNode(anchorEl) : false
        if (!intersectsAnchor) return false
        const fullyInsideAnchor =
          anchorEl.contains(range.startContainer) && anchorEl.contains(range.endContainer)
        return !fullyInsideAnchor
      })()

      if (!isMultiSpanSelection && draggableTarget) {
        if (draggableTarget.kind === 'file') {
          const normalized = normalizeDraggedFileHrefToReference(draggableTarget.href, {
            projectRootPath: activeProject?.rootPath ?? null,
            label: draggableTarget.label
          })
          dt.effectAllowed = 'copy'
          dt.setData(
            PATCHBAY_CHAT_FILE_MIME,
            serializeChatDraggedFilePayload({
              href: draggableTarget.href,
              label: draggableTarget.label,
              projectId: activeProject?.id ?? null
            })
          )
          dt.setData('text/plain', normalized?.referenceText ?? draggableTarget.href)
          onClearSelectionToolbar()
          return
        }
        if (draggableTarget.kind === 'url') {
          dt.effectAllowed = 'copy'
          dt.setData(
            PATCHBAY_CHAT_TEXT_MIME,
            serializeChatDraggedTextPayload({ text: draggableTarget.href })
          )
          dt.setData('text/plain', draggableTarget.href)
          onClearSelectionToolbar()
          return
        }
      }

      if (selectedChat) {
        dt.effectAllowed = 'copy'
        dt.setData(
          PATCHBAY_CHAT_TEXT_MIME,
          serializeChatDraggedTextPayload({
            text: selectedChat.text,
            messageId: selectedChat.messageId,
            role: selectedChat.role,
            codeLang: selectedChat.codeLang
          })
        )
        dt.setData('text/plain', selectedChat.text)
        onClearSelectionToolbar()
      }
    },
    [activeProject, captureChatSelection, onClearSelectionToolbar]
  )

  const handleMarkdownClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      void handleMarkdownClickInternal(e)
    },
    [handleMarkdownClickInternal]
  )

  const handleHandoffMarkdownClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      void handleMarkdownClickInternal(e, { closeHandoffOnWorkspace: true })
    },
    [handleMarkdownClickInternal]
  )

  const handleMarkdownContextMenu = useCallback(
    async (
      e: React.MouseEvent<HTMLDivElement>,
      opts?: { closeHandoffOnWorkspace?: boolean }
    ) => {
      const selectedChat = !opts?.closeHandoffOnWorkspace ? captureChatSelection() : null
      const buildSelectionMenuItems = () => {
        if (!selectedChat || !activeSessionId) return []
        const buildQuote = () =>
          createChatQuoteItem({
            text: selectedChat.text,
            messageId: selectedChat.messageId,
            role: selectedChat.role,
            codeLang: selectedChat.codeLang
          })
        return [
          {
            id: 'chat-sel-add-to-chat',
            label: '添加到对话',
            onSelect: () => {
              const quote = buildQuote()
              if (!quote) return
              onAddQuoteToMainChat(quote)
              onDismissSelectionToolbar(true)
            }
          },
          {
            id: 'chat-sel-ask-side-chat',
            label: '在侧边聊天提问',
            onSelect: () => {
              const quote = buildQuote()
              if (!quote) return
              onOpenSideChatWithQuote(activeSessionId, quote)
              onDismissSelectionToolbar(true)
            }
          },
          {
            id: 'chat-sel-copy',
            label: '复制选中内容',
            onSelect: () => {
              void copyToClipboard(selectedChat.text).then((ok) => {
                if (!ok) showChatNotice('error', '复制选中内容失败：剪贴板不可用')
              })
              onDismissSelectionToolbar(false)
            }
          }
        ]
      }

      const target = (e.target as HTMLElement).closest('a')
      if (!target) {
        const selItems = buildSelectionMenuItems()
        if (selItems.length === 0) return
        e.preventDefault()
        onClearSelectionToolbar()
        openMenu({
          x: e.clientX,
          y: e.clientY,
          title: '选中文本',
          items: selItems
        })
        return
      }
      const href = target.getAttribute('href')
      if (!href) return
      if (href.trim().startsWith('#')) return

      const clientX = e.clientX
      const clientY = e.clientY
      const selectionTailItems = buildSelectionMenuItems().map((item, idx) =>
        idx === 0 ? { ...item, dividerBefore: true } : item
      )

      if (activeSessionId) {
        const matchedHandoff = matchSessionHandoffHref(href, getActiveSessionHandoffCandidates())
        if (matchedHandoff) {
          e.preventDefault()
          onClearSelectionToolbar()
          openMenu({
            x: clientX,
            y: clientY,
            title: matchedHandoff.fileName,
            items: [
              {
                id: 'md-open-handoff-drawer',
                label: '查看交接包文档',
                onSelect: () => {
                  void openHandoffDrawer(activeSessionId, matchedHandoff.fileName)
                }
              },
              {
                id: 'md-copy-handoff-name',
                label: '复制交接文件名',
                onSelect: () => {
                  void copyToClipboard(matchedHandoff.fileName).then((ok) => {
                    if (!ok) showChatNotice('error', '复制交接文件名失败：剪贴板不可用')
                  })
                }
              },
              ...(matchedHandoff.filePath
                ? [
                    {
                      id: 'md-copy-handoff-path',
                      label: '复制交接文件完整路径',
                      onSelect: () => {
                        void copyToClipboard(matchedHandoff.filePath!).then((ok) => {
                          if (!ok) showChatNotice('error', '复制交接文件路径失败：剪贴板不可用')
                        })
                      }
                    }
                  ]
                : []),
              ...selectionTailItems
            ]
          })
          return
        }
      }

      const classifiedHref = classifyMarkdownHref(href)
      if (classifiedHref.kind === 'external' || classifiedHref.kind === 'mailto') {
        const extUrl = classifiedHref.target
        e.preventDefault()
        onClearSelectionToolbar()
        openMenu({
          x: clientX,
          y: clientY,
          title: extUrl,
          items: [
            {
              id: 'md-open-ext-url',
              label: classifiedHref.kind === 'mailto' ? '打开邮件客户端' : '在默认浏览器打开链接',
              onSelect: () => {
                openExternalHref(extUrl)
              }
            },
            {
              id: 'md-copy-ext-url',
              label: '复制链接地址',
              onSelect: () => {
                void copyToClipboard(extUrl).then((ok) => {
                  if (!ok) showChatNotice('error', '复制链接失败：剪贴板不可用')
                })
              }
            },
            ...selectionTailItems
          ]
        })
        return
      }

      if (!activeProject) return
      e.preventDefault()
      onClearSelectionToolbar()

      try {
        const hasProjectSession = Boolean(activeSession && activeSession.projectId === activeProject.id)
        const wtPath = hasProjectSession ? (activeSession!.worktreePath ?? null) : null
        const lookupHref = normalizeCodespanLookupHref(
          href,
          target.getAttribute('data-file-ref') === 'codespan'
        )
        const resolved = wtPath
          ? await transport.resolveWorkspaceLink(activeProject.id, lookupHref, wtPath)
          : await transport.resolveWorkspaceLink(activeProject.id, lookupHref)
        if (!resolved.isWorkspaceFile || !resolved.relPath) {
          if (Array.isArray(resolved.candidates) && resolved.candidates.length > 0) {
            const title = resolved.incomplete
              ? `搜索范围受限（找到 ${resolved.candidates.length} 个候选）· 选择打开`
              : `找到 ${resolved.candidates.length} 个同名文件 · 选择打开`
            openMenu({
              x: clientX,
              y: clientY,
              title,
              items: [
                ...resolved.candidates.map((relPath, idx) => ({
                  id: `md-ctx-candidate-${idx}-${relPath}`,
                  label: relPath,
                  onSelect: () => {
                    void openFilePreview(activeProject.id, relPath, {
                      startLine: resolved.startLine,
                      endLine: resolved.endLine,
                      ...(hasProjectSession ? { worktreePath: wtPath } : {})
                    })
                    if (opts?.closeHandoffOnWorkspace) closeHandoffDrawer()
                  }
                })),
                ...selectionTailItems
              ]
            })
            return
          }
          if (resolved.externalUrl && /^(?:https?:\/\/|mailto:)/i.test(resolved.externalUrl)) {
            const extUrl = resolved.externalUrl
            openMenu({
              x: clientX,
              y: clientY,
              title: extUrl,
              items: [
                {
                  id: 'md-open-ext-url',
                  label: /^mailto:/i.test(extUrl) ? '打开邮件客户端' : '在默认浏览器打开链接',
                  onSelect: () => {
                    openExternalHref(extUrl)
                  }
                },
                {
                  id: 'md-copy-ext-url',
                  label: '复制链接地址',
                  onSelect: () => {
                    void copyToClipboard(extUrl).then((ok) => {
                      if (!ok) showChatNotice('error', '复制链接失败：剪贴板不可用')
                    })
                  }
                },
                ...selectionTailItems
              ]
            })
            return
          }

          if (isLikelyExternalLocalHref(href)) {
            const linkLabel =
              target.querySelector('.md-file-label')?.textContent?.trim() ||
              target.textContent?.trim() ||
              undefined
            const normalizedRef = normalizeDraggedFileHrefToReference(href, {
              projectRootPath: activeProject.rootPath,
              label: linkLabel
            })
            const copyablePath = href.replace(/^file:\/\/(?:localhost)?\/(?=[a-zA-Z]:\/)/i, '')
            const canOpenLocal = typeof transport.openLocalPath === 'function'
            openMenu({
              x: clientX,
              y: clientY,
              title: normalizedRef?.displayName ?? href,
              items: [
                {
                  id: 'md-open-external-file-preview',
                  label: '在右侧工作台打开预览',
                  onSelect: () => {
                    void openExternalFileTarget(href)
                      .then(() => {
                        if (opts?.closeHandoffOnWorkspace) closeHandoffDrawer()
                      })
                      .catch((err) => {
                        showChatNotice('error', err instanceof Error ? err.message : String(err))
                      })
                  }
                },
                {
                  id: 'md-add-external-file-to-composer',
                  label: '添加到聊天输入框',
                  onSelect: () => {
                    handleInsertFileRefToComposer(href, linkLabel)
                  }
                },
                ...(canOpenLocal
                  ? [
                      {
                        id: 'md-open-external-file-os',
                        label: '用系统默认应用打开',
                        dividerBefore: true,
                        onSelect: () => {
                          void transport.openLocalPath?.(href).catch((err) => {
                            showChatNotice(
                              'error',
                              err instanceof Error ? err.message : String(err)
                            )
                          })
                        }
                      },
                      {
                        id: 'md-reveal-external-file-os',
                        label: OPEN_IN_EXPLORER_LABEL,
                        onSelect: () => {
                          void transport
                            .openLocalPath?.(href, { revealInFolder: true })
                            .catch((err) => {
                              showChatNotice(
                                'error',
                                err instanceof Error ? err.message : String(err)
                              )
                            })
                        }
                      }
                    ]
                  : []),
                {
                  id: 'md-copy-external-file-path',
                  label: '复制文件路径',
                  dividerBefore: !canOpenLocal,
                  onSelect: () => {
                    void copyToClipboard(copyablePath).then((ok) => {
                      if (!ok) showChatNotice('error', '复制路径失败：剪贴板不可用')
                    })
                  }
                },
                ...selectionTailItems
              ]
            })
          }
          return
        }

        const relPath = resolved.relPath
        const line = resolved.startLine ?? 1
        const projectScopedSessionId =
          activeSession && activeSession.projectId === activeProject.id ? activeSession.id : null

        openMenu({
          x: clientX,
          y: clientY,
          title: `${relPath}:${line}`,
          items: [
            {
              id: 'md-open-external-ide',
              label: formatExternalIdeMenuLabel(relPath, line),
              hint: canOpenExternalIde ? `L${line}` : '远端策略禁用',
              disabled: !canOpenExternalIde,
              onSelect: () => {
                if (!canOpenExternalIde) return
                void launchExternalIde({
                  projectId: activeProject.id,
                  relPath,
                  line,
                  column: 1,
                  ...(wtPath ? { worktreePath: wtPath } : {})
                })
              }
            },
            {
              id: 'md-open-preview',
              label: '在右侧工作台打开预览',
              onSelect: () => {
                void openFilePreview(activeProject.id, relPath, {
                  startLine: resolved.startLine,
                  endLine: resolved.endLine,
                  ...(projectScopedSessionId ? { worktreePath: wtPath } : {})
                })
                  .then(() => {
                    if (opts?.closeHandoffOnWorkspace) closeHandoffDrawer()
                  })
                  .catch((err) => {
                    showChatNotice('error', err instanceof Error ? err.message : String(err))
                  })
              }
            },
            {
              id: 'md-open-diff',
              label: '打开内联 Diff',
              onSelect: () => {
                void openDiffTab(activeProject.id, relPath, {
                  sessionId: projectScopedSessionId,
                  source: projectScopedSessionId ? 'session' : 'vcs',
                  ...(projectScopedSessionId ? { worktreePath: wtPath } : {})
                })
                  .then(() => {
                    if (opts?.closeHandoffOnWorkspace) closeHandoffDrawer()
                  })
                  .catch((err) => {
                    showChatNotice('error', err instanceof Error ? err.message : String(err))
                  })
              }
            },
            {
              id: 'md-add-workspace-file-to-composer',
              label: '添加到聊天输入框',
              onSelect: () => {
                handleInsertFileRefToComposer(relPath)
              }
            },
            {
              id: 'md-copy-path',
              label: '复制相对路径',
              dividerBefore: true,
              onSelect: () => {
                void copyToClipboard(relPath).then((ok) => {
                  if (!ok) showChatNotice('error', '复制路径失败：剪贴板不可用')
                })
              }
            },
            ...selectionTailItems
          ]
        })
      } catch (err) {
        showChatNotice(
          'error',
          `解析链接右键菜单失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    },
    [
      activeProject,
      activeSession,
      activeSessionId,
      canOpenExternalIde,
      captureChatSelection,
      closeHandoffDrawer,
      getActiveSessionHandoffCandidates,
      handleInsertFileRefToComposer,
      launchExternalIde,
      onAddQuoteToMainChat,
      onClearSelectionToolbar,
      onDismissSelectionToolbar,
      onOpenSideChatWithQuote,
      openDiffTab,
      openExternalFileTarget,
      openFilePreview,
      openHandoffDrawer,
      openMenu,
      showChatNotice
    ]
  )

  return {
    hasRunningToolCall,
    streamTurnKey,
    streamCodeScopeId,
    streamThinkingOpen,
    streamToolsOpen,
    isActivelyThinking,
    globalProcessCollapsed,
    foldStateByMsgId,
    setFoldStateByMsgId,
    setStreamFoldState,
    expandedCodeBlocksByMsg,
    streamingKeyedWarnings,
    throttledStreamingText,
    throttledStreamingThinking,
    streamingReplyPreview,
    streamingParsedQuestions,
    streamingRenderedHtml,
    streamingToolSignature,
    streamingStepsSignature,
    hasAnyProcessDetails,
    lastAssistantMessageId,
    handleToggleGlobalProcessFold,
    handleToggleTurnProcessFold,
    handleToggleMessageFold,
    toggleStreamThinking,
    toggleStreamTools,
    handleOpenToolWorkspacePath,
    handleMarkdownClick,
    handleHandoffMarkdownClick,
    handleChatDragStart,
    handleMarkdownContextMenu,
    msgLightbox,
    handleOpenAttachmentLightbox,
    stepMsgLightbox,
    handleCloseMsgLightbox
  }
}
