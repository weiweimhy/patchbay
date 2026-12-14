import type React from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Project, StagedAttachment } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { getLocalPathForFile, transport } from '../../transport/ElectronIpcTransport'
import {
  classifyComposerDragTransfer,
  insertTextAtDraftSelection,
  normalizeDraggedFileHrefToReference,
  parseChatDraggedFilePayload,
  parseChatDraggedTextPayload,
  PATCHBAY_CHAT_FILE_MIME,
  PATCHBAY_CHAT_TEXT_MIME,
  shouldResolveDraggedFileInWorkspace,
  type ComposerDragOverlayMode
} from '../../utils/chatDragHelpers'
import type { ChatQuoteItem } from '../../utils/chatSelectionHelpers'
import { normalizeTextareaLineEndings } from '../../utils/composerCompletionHelpers'
import {
  appendFileReferencesToDraft,
  extractReferencedFiles,
  formatHandoffBytes,
  MAX_IMAGE_ATTACHMENT_BYTES,
  partitionComposerIncomingFiles,
  resolveComposerEnterAction
} from '../../utils/composerHelpers'
import { parseQueuedSlashCommand } from '../../utils/followUpQueueStore'
import { parseBtwCommand } from '../../utils/sideChatStore'

export const SEND_KEY_PREF_STORAGE = 'patchbay.composer.sendOnEnter'
export const RUNNING_SEND_MODE_STORAGE = 'patchbay.composer.runningSendMode'

export type RunningSendMode = 'steer' | 'enqueue'

export function readSendOnEnterPref(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = window.localStorage.getItem(SEND_KEY_PREF_STORAGE)
    if (raw === null) return true
    return raw === '1'
  } catch {
    return true
  }
}

export function readRunningSendModePref(): RunningSendMode {
  if (typeof window === 'undefined') return 'steer'
  try {
    const raw = window.localStorage.getItem(RUNNING_SEND_MODE_STORAGE)
    return raw === 'enqueue' ? 'enqueue' : 'steer'
  } catch {
    return 'steer'
  }
}

export interface UseComposerDraftParams {
  sessionId: string
  focusSignal?: number
  project: Project | null
  value: string
  onChange: (next: string) => void
  attachments: StagedAttachment[]
  stagingCount: number
  quotes: ChatQuoteItem[]
  referencedSessionsCount?: number
  onStageFiles: (files: File[]) => void
  isSending: boolean
  isCompacting: boolean
  isCompactAndSending: boolean
  hasEditResendState: boolean
  supportsSteer: boolean
  steeringInFlight: boolean
  onSend: () => void | Promise<void>
  onBtwSubmit?: () => void | Promise<void>
  onSendAndMoveOn?: () => void | Promise<void>
  onSteer?: () => void | Promise<void>
  onEnqueue?: () => void | Promise<void>
  editorShellRef: React.RefObject<HTMLDivElement | null>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  backdropRef: React.RefObject<HTMLDivElement | null>
  composingRef: React.RefObject<boolean>
  onSessionFocusReset: () => void
  onBeforeSubmitDispatch: () => void
}

export function useComposerDraft(params: UseComposerDraftParams) {
  const {
    sessionId,
    focusSignal,
    project,
    value,
    onChange,
    attachments,
    stagingCount,
    quotes,
    referencedSessionsCount = 0,
    onStageFiles,
    isSending,
    isCompacting,
    isCompactAndSending,
    hasEditResendState,
    supportsSteer,
    steeringInFlight,
    onSend,
    onBtwSubmit,
    onSendAndMoveOn,
    onSteer,
    onEnqueue,
    editorShellRef,
    textareaRef,
    backdropRef,
    composingRef,
    onSessionFocusReset,
    onBeforeSubmitDispatch
  } = params

  const pendingCaretRef = useRef<{ pos: number; focus: boolean; expectedValue: string } | null>(
    null
  )
  const lastObservedEditorWidthRef = useRef<number>(-1)
  const isInternalTextareaDragRef = useRef(false)
  const latestValueRef = useRef(value)
  latestValueRef.current = value
  const onSessionFocusResetRef = useRef(onSessionFocusReset)
  onSessionFocusResetRef.current = onSessionFocusReset

  const [sendOnEnter, setSendOnEnter] = useState<boolean>(readSendOnEnterPref)
  const [runningSendMode, setRunningSendMode] = useState<RunningSendMode>(readRunningSendModePref)
  const [dragOverlayMode, setDragOverlayMode] = useState<ComposerDragOverlayMode | null>(null)
  const isDragging = dragOverlayMode !== null

  const settingsSendOnEnter = useWorkspaceStore((s) => s.settings?.chatBehavior?.sendOnEnter)

  useEffect(() => {
    if (typeof settingsSendOnEnter !== 'boolean') return
    setSendOnEnter(settingsSendOnEnter)
    try {
      window.localStorage.setItem(SEND_KEY_PREF_STORAGE, settingsSendOnEnter ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }, [settingsSendOnEnter])

  const selectRunningSendMode = useCallback((next: RunningSendMode) => {
    setRunningSendMode(next)
    try {
      window.localStorage.setItem(RUNNING_SEND_MODE_STORAGE, next)
    } catch {
      // ignore storage errors
    }
  }, [])

  const normalizedPromptValue = useMemo(() => normalizeTextareaLineEndings(value), [value])
  const referencedFiles = useMemo(() => extractReferencedFiles(value), [value])

  const syncBackdropMetrics = useCallback(() => {
    const el = textareaRef.current
    const backdrop = backdropRef.current
    if (!el || !backdrop) return
    const scrollbarWidth = Math.max(0, el.offsetWidth - el.clientWidth)
    backdrop.style.right = `${scrollbarWidth}px`
  }, [textareaRef, backdropRef])

  const syncBackdropScroll = useCallback(() => {
    const el = textareaRef.current
    const backdrop = backdropRef.current
    if (!el || !backdrop) return
    backdrop.scrollTop = el.scrollTop
    backdrop.scrollLeft = el.scrollLeft
  }, [textareaRef, backdropRef])

  // Auto-resize textarea smoothly while locking backdrop width/scroll to exact textarea metrics
  const syncTextareaLayout = useCallback(
    (preserveScroll = true) => {
      const el = textareaRef.current
      if (!el) return
      const prevScrollTop = el.scrollTop
      const prevScrollLeft = el.scrollLeft
      el.style.height = 'auto'
      const rawScrollHeight = el.scrollHeight
      const paddedHeight =
        rawScrollHeight > 46 && rawScrollHeight < 240 ? rawScrollHeight + 1 : rawScrollHeight
      const nextHeight = Math.min(240, Math.max(46, paddedHeight))
      el.style.height = `${nextHeight}px`
      if (preserveScroll) {
        const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
        el.scrollTop = Math.min(prevScrollTop, maxScrollTop)
        el.scrollLeft = prevScrollLeft
      }
      syncBackdropMetrics()
      syncBackdropScroll()
    },
    [textareaRef, syncBackdropMetrics, syncBackdropScroll]
  )

  const scheduleCaretRestore = useCallback(
    (pos: number, expectedValue: string, focus = true) => {
      const normalizedExpected = normalizeTextareaLineEndings(expectedValue)
      const el = textareaRef.current
      if (el && el.value === normalizedExpected) {
        pendingCaretRef.current = null
        syncTextareaLayout(false)
        if (focus && document.activeElement !== el) {
          el.focus()
        }
        const safePos = Math.max(0, Math.min(pos, el.value.length))
        el.setSelectionRange(safePos, safePos)
        syncBackdropMetrics()
        syncBackdropScroll()
        window.requestAnimationFrame(() => {
          syncBackdropMetrics()
          syncBackdropScroll()
        })
        return
      }
      pendingCaretRef.current = { pos, focus, expectedValue: normalizedExpected }
    },
    [textareaRef, syncTextareaLayout, syncBackdropMetrics, syncBackdropScroll]
  )

  const clearPendingCaret = useCallback(() => {
    pendingCaretRef.current = null
  }, [])

  useEffect(() => {
    const editorShell = editorShellRef.current
    if (!editorShell || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? editorShell.clientWidth)
      if (width === lastObservedEditorWidthRef.current) return
      lastObservedEditorWidthRef.current = width
      syncTextareaLayout(true)
    })
    observer.observe(editorShell)
    return () => observer.disconnect()
  }, [editorShellRef, syncTextareaLayout])

  // Auto-focus composer on session switch or external focus signal (placing caret at end)
  useEffect(() => {
    pendingCaretRef.current = null
    onSessionFocusResetRef.current()
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const endPos = el.value.length
      el.setSelectionRange(endPos, endPos)
      syncTextareaLayout(false)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [sessionId, focusSignal, textareaRef, syncTextareaLayout])

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (isInternalTextareaDragRef.current) return
      const mode = classifyComposerDragTransfer(e.dataTransfer.types, e.dataTransfer.items, {
        allowPlainText: true
      })
      if (mode) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (dragOverlayMode !== mode) setDragOverlayMode(mode)
      }
    },
    [dragOverlayMode]
  )

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragOverlayMode(null)
    }
  }, [])

  const handleIncomingLocalFiles = useCallback(
    (allFiles: File[]) => {
      if (allFiles.length === 0) return
      const partitioned = partitionComposerIncomingFiles(allFiles, {
        projectRootPath: project?.rootPath ?? null,
        maxImageBytes: MAX_IMAGE_ATTACHMENT_BYTES,
        getPathForFile: getLocalPathForFile
      })
      const imagesForStaging = [...partitioned.imageFiles, ...partitioned.oversizedImages]
      if (imagesForStaging.length > 0) {
        onStageFiles(imagesForStaging)
      }
      if (partitioned.fileReferences.length > 0) {
        const refs = partitioned.fileReferences.map((item) => item.referenceText)
        const nextDraft = appendFileReferencesToDraft(
          normalizeTextareaLineEndings(value),
          refs
        )
        scheduleCaretRestore(nextDraft.length, nextDraft, true)
        onChange(nextDraft)
        const names = partitioned.fileReferences
          .slice(0, 2)
          .map((item) =>
            item.isOversized
              ? `${item.file.name || '文件'} (${formatHandoffBytes(item.file.size)})`
              : item.file.name || item.relPath || '文件'
          )
          .join('、')
        const extra =
          partitioned.fileReferences.length > 2
            ? ` 等 ${partitioned.fileReferences.length} 个文件`
            : ''
        const hasOversized = partitioned.fileReferences.some((item) => item.isOversized)
        pushToast({
          id: 'composer-file-path-ref',
          tone: 'info',
          message: hasOversized
            ? `超大非图片文件已自动降级为路径引用：${names}${extra}`
            : `已转为路径引用：${names}${extra}`,
          durationMs: 3200
        })
      }
      if (partitioned.unresolvedNonImages.length > 0) {
        pushToast({
          tone: 'warn',
          message: `已跳过 ${partitioned.unresolvedNonImages.length} 个非图片文件（当前环境无法解析本地路径，引用项目文件请使用 @）`,
          durationMs: 3200
        })
      }
    },
    [project?.rootPath, onStageFiles, value, onChange, scheduleCaretRestore]
  )

  const handleIncomingDraggedChatFile = useCallback(
    async (rawHref: string, label?: string) => {
      let targetHref = rawHref
      if (project?.id && shouldResolveDraggedFileInWorkspace(rawHref)) {
        try {
          const resolved = await transport.resolveWorkspaceLink(project.id, rawHref)
          if (resolved.isWorkspaceFile && resolved.relPath) {
            const lineSuffix =
              resolved.startLine !== undefined
                ? resolved.endLine !== undefined && resolved.endLine !== resolved.startLine
                  ? `#L${resolved.startLine}-L${resolved.endLine}`
                  : `#L${resolved.startLine}`
                : ''
            targetHref = `${resolved.relPath}${lineSuffix}`
          }
        } catch {
          // Fall back to raw href when workspace link lookup fails
        }
      }

      const normalized = normalizeDraggedFileHrefToReference(targetHref, {
        projectRootPath: project?.rootPath ?? null,
        label
      })
      if (!normalized) return

      const currentDraft = normalizeTextareaLineEndings(latestValueRef.current)
      const nextDraft = appendFileReferencesToDraft(currentDraft, [normalized.referenceText])
      scheduleCaretRestore(nextDraft.length, nextDraft, true)
      if (nextDraft !== currentDraft) {
        onChange(nextDraft)
        pushToast({
          id: 'composer-file-path-ref',
          tone: 'info',
          message: `已添加文件引用：${normalized.displayName}`,
          durationMs: 2400
        })
      } else {
        pushToast({
          id: 'composer-file-path-ref',
          tone: 'info',
          message: `输入框已包含该文件引用：${normalized.displayName}`,
          durationMs: 2000
        })
      }
    },
    [project?.id, project?.rootPath, onChange, scheduleCaretRestore]
  )

  const handleIncomingDraggedText = useCallback(
    (text: string) => {
      if (!text.trim()) return
      const el = textareaRef.current
      const currentDraft = normalizeTextareaLineEndings(latestValueRef.current)
      const normalizedText = normalizeTextareaLineEndings(text)
      const { nextDraft, nextCursor } = insertTextAtDraftSelection(currentDraft, normalizedText, {
        start: el ? el.selectionStart : currentDraft.length,
        end: el ? el.selectionEnd : currentDraft.length
      })
      scheduleCaretRestore(nextCursor, nextDraft, true)
      onChange(nextDraft)
    },
    [textareaRef, onChange, scheduleCaretRestore]
  )

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (isInternalTextareaDragRef.current) {
        isInternalTextareaDragRef.current = false
        setDragOverlayMode(null)
        return
      }
      setDragOverlayMode(null)

      const dt = e.dataTransfer
      const chatFileRaw = dt.getData(PATCHBAY_CHAT_FILE_MIME)
      if (chatFileRaw) {
        const parsed = parseChatDraggedFilePayload(chatFileRaw)
        if (parsed) {
          e.preventDefault()
          void handleIncomingDraggedChatFile(parsed.href, parsed.label)
          return
        }
      }

      const chatTextRaw = dt.getData(PATCHBAY_CHAT_TEXT_MIME)
      if (chatTextRaw) {
        const parsed = parseChatDraggedTextPayload(chatTextRaw)
        if (parsed) {
          e.preventDefault()
          handleIncomingDraggedText(parsed.text)
          return
        }
      }

      const allFiles = [...dt.files]
      if (allFiles.length > 0) {
        e.preventDefault()
        handleIncomingLocalFiles(allFiles)
        return
      }

      const plainText = dt.getData('text/plain')
      if (plainText) {
        e.preventDefault()
        handleIncomingDraggedText(plainText)
      }
    },
    [handleIncomingDraggedChatFile, handleIncomingDraggedText, handleIncomingLocalFiles]
  )

  const canUseSteerAction = Boolean(supportsSteer && onSteer && !hasEditResendState)
  const canUseEnqueueAction = Boolean(onEnqueue && !hasEditResendState)
  const isBtwDraft = useMemo(() => Boolean(parseBtwCommand(value)), [value])
  const canSubmitBtw = Boolean(isBtwDraft && onBtwSubmit && !hasEditResendState)
  const canSwitchRunningMode = canUseSteerAction && canUseEnqueueAction
  const effectiveRunningMode: RunningSendMode = canSwitchRunningMode
    ? runningSendMode
    : canUseSteerAction
      ? 'steer'
      : 'enqueue'

  const hasQueueableContent =
    Boolean(value.trim()) || attachments.length > 0 || quotes.length > 0 || referencedSessionsCount > 0
  const hasStashableContent = Boolean(value.trim()) || attachments.length > 0

  const canSteer =
    Boolean(supportsSteer && onSteer) &&
    (isSending || isCompacting) &&
    !hasEditResendState &&
    !steeringInFlight &&
    stagingCount === 0 &&
    hasQueueableContent
  const canEnqueue =
    Boolean(onEnqueue) &&
    (isSending || isCompacting) &&
    !hasEditResendState &&
    stagingCount === 0 &&
    hasQueueableContent
  const canSend =
    hasQueueableContent &&
    !isSending &&
    !isCompacting &&
    !isCompactAndSending &&
    stagingCount === 0

  const dispatchSteerOrSlashQueue = useCallback(() => {
    if (parseQueuedSlashCommand(value) && canUseEnqueueAction) {
      void onEnqueue?.()
      return
    }
    if (!steeringInFlight) {
      void onSteer?.()
    }
  }, [value, canUseEnqueueAction, onEnqueue, steeringInFlight, onSteer])

  // Send, Send & Move On (Ctrl+Shift+Enter), Steer, or Enqueue shortcut
  // (Shift+Enter inserts newline; Alt+Enter triggers alternate running mode without colliding with Ctrl+Shift+Enter)
  const handleEnterKeyAction = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const enterAction = resolveComposerEnterAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        isComposing: Boolean(composingRef.current) || e.nativeEvent.isComposing,
        sendOnEnter
      })
      if (enterAction === 'none') return

      // `/btw` always dispatches directly to the right-side SideChat drawer —
      // never enters steer (interject) or follow-up queue mode, even while running/compacting.
      if (
        canSubmitBtw &&
        (enterAction === 'plain-submit' ||
          enterAction === 'modifier-submit' ||
          enterAction === 'alt-running-mode')
      ) {
        e.preventDefault()
        onBeforeSubmitDispatch()
        void onBtwSubmit?.()
        return
      }

      const hasQueueContent =
        Boolean(value.trim()) ||
        attachments.length > 0 ||
        quotes.length > 0 ||
        referencedSessionsCount > 0
      const preferSteerWhileRunning = effectiveRunningMode === 'steer' && canUseSteerAction

      // Alt+Enter explicitly triggers the opposite running mode when both are available (or the sole available one)
      if (enterAction === 'alt-running-mode' && isSending && !isCompacting && !hasEditResendState) {
        const altTarget: RunningSendMode | null = canSwitchRunningMode
          ? preferSteerWhileRunning
            ? 'enqueue'
            : 'steer'
          : canUseEnqueueAction
            ? 'enqueue'
            : canUseSteerAction
              ? 'steer'
              : null
        if (!altTarget || !hasQueueContent) return
        e.preventDefault()
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message:
              altTarget === 'steer'
                ? '正在暂存图片附件，请稍候完成后再补充'
                : '正在暂存图片附件，请稍候完成后再加入队列',
            durationMs: 2400
          })
          return
        }
        if (altTarget === 'steer') {
          dispatchSteerOrSlashQueue()
        } else {
          void onEnqueue?.()
        }
        return
      }

      if (enterAction === 'send-and-move-on') {
        e.preventDefault()
        onBeforeSubmitDispatch()
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
          return
        }
        if (isSending || isCompacting || isCompactAndSending) {
          pushToast({
            id: 'composer-busy-send',
            tone: 'info',
            message: isCompactAndSending
              ? '正在压缩并发送，请稍候完成后再使用「发送并切下一会话」'
              : isCompacting
                ? '正在压缩上下文，完成后可使用「发送并切下一会话」'
                : '模型正在生成中，请先停止或等待本轮结束后再使用「发送并切下一会话」',
            durationMs: 2600
          })
          return
        }
        if (hasQueueContent) {
          if (onSendAndMoveOn && !hasEditResendState) {
            void onSendAndMoveOn()
          } else {
            void onSend()
          }
        }
        return
      }

      if (enterAction === 'modifier-submit') {
        e.preventDefault()
        onBeforeSubmitDispatch()
        if (isCompactAndSending) {
          pushToast({
            id: 'composer-busy-send',
            tone: 'info',
            message: '正在压缩并发送，请稍候完成后再发送',
            durationMs: 2400
          })
          return
        }
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
        } else if (isCompacting) {
          if (hasQueueContent && !hasEditResendState) {
            if (canUseSteerAction && !steeringInFlight) {
              dispatchSteerOrSlashQueue()
            } else if (canUseEnqueueAction) {
              void onEnqueue?.()
            } else {
              pushToast({
                id: 'composer-busy-send',
                tone: 'info',
                message: '正在压缩上下文，消息将在压缩完成后自动发送',
                durationMs: 2800
              })
            }
          } else {
            pushToast({
              id: 'composer-busy-send',
              tone: 'info',
              message: '正在压缩上下文，输入消息可排队并在压缩完成后自动发送',
              durationMs: 2600
            })
          }
        } else if (isSending) {
          if (preferSteerWhileRunning && hasQueueContent) {
            dispatchSteerOrSlashQueue()
          } else if (canUseEnqueueAction && hasQueueContent) {
            void onEnqueue?.()
          } else {
            pushToast({
              id: 'composer-busy-send',
              tone: 'info',
              message: preferSteerWhileRunning
                ? canUseEnqueueAction
                  ? '输入补充内容后可无损注入当前回合（Alt+Enter 加入待发队列）'
                  : '输入补充内容后可无损注入当前回合'
                : canUseEnqueueAction
                  ? canUseSteerAction
                    ? '输入追问内容后可加入待发队列（Alt+Enter 补充当前轮），或点击停止中断当前生成'
                    : '输入追问内容后可加入待发队列，或点击停止中断当前生成'
                  : '模型正在生成中，点击停止可中断或等待完成后发送',
              durationMs: 2600
            })
          }
        } else if (hasQueueContent) {
          void onSend()
        }
        return
      }

      if (enterAction === 'plain-submit') {
        if (isCompactAndSending) {
          e.preventDefault()
          return
        }
        if (isCompacting) {
          // Let plain Enter insert a newline so the user can draft the next prompt smoothly
          return
        }
        if (isSending) {
          if (!hasQueueContent) return
          if (preferSteerWhileRunning) {
            e.preventDefault()
            onBeforeSubmitDispatch()
            if (stagingCount > 0) {
              pushToast({
                id: 'composer-staging-send',
                tone: 'info',
                message: '正在暂存图片附件，请稍候完成后再补充',
                durationMs: 2400
              })
              return
            }
            dispatchSteerOrSlashQueue()
            return
          }
          if (!canUseEnqueueAction) return
          e.preventDefault()
          onBeforeSubmitDispatch()
          if (stagingCount > 0) {
            pushToast({
              id: 'composer-staging-send',
              tone: 'info',
              message: '正在暂存图片附件，请稍候完成后再加入队列',
              durationMs: 2400
            })
            return
          }
          void onEnqueue?.()
          return
        }
        e.preventDefault()
        onBeforeSubmitDispatch()
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
          return
        }
        if (hasQueueContent) {
          void onSend()
        }
      }
    },
    [
      composingRef,
      sendOnEnter,
      canSubmitBtw,
      onBeforeSubmitDispatch,
      onBtwSubmit,
      value,
      attachments.length,
      quotes.length,
      referencedSessionsCount,
      effectiveRunningMode,
      canUseSteerAction,
      isSending,
      isCompacting,
      hasEditResendState,
      canSwitchRunningMode,
      canUseEnqueueAction,
      stagingCount,
      dispatchSteerOrSlashQueue,
      onEnqueue,
      isCompactAndSending,
      onSendAndMoveOn,
      onSend,
      steeringInFlight
    ]
  )

  return {
    sendOnEnter,
    runningSendMode,
    selectRunningSendMode,
    dragOverlayMode,
    isDragging,
    isInternalTextareaDragRef,
    normalizedPromptValue,
    referencedFiles,
    syncBackdropMetrics,
    syncBackdropScroll,
    syncTextareaLayout,
    scheduleCaretRestore,
    clearPendingCaret,
    pendingCaretRef,
    handleDragOver,
    handleDragLeave,
    handleIncomingLocalFiles,
    handleDrop,
    canUseSteerAction,
    canUseEnqueueAction,
    canSubmitBtw,
    canSwitchRunningMode,
    effectiveRunningMode,
    hasQueueableContent,
    hasStashableContent,
    canSteer,
    canEnqueue,
    canSend,
    dispatchSteerOrSlashQueue,
    handleEnterKeyAction
  }
}

export function useComposerCaretLayoutSync(params: {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  pendingCaretRef: React.MutableRefObject<{
    pos: number
    focus: boolean
    expectedValue: string
  } | null>
  value: string
  hasInlineHighlights: boolean
  isComposing: boolean
  syncTextareaLayout: (preserveScroll?: boolean) => void
  syncBackdropMetrics: () => void
  syncBackdropScroll: () => void
}) {
  const {
    textareaRef,
    pendingCaretRef,
    value,
    hasInlineHighlights,
    isComposing,
    syncTextareaLayout,
    syncBackdropMetrics,
    syncBackdropScroll
  } = params

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    const pending = pendingCaretRef.current
    if (pending && el.value === pending.expectedValue) {
      pendingCaretRef.current = null
      syncTextareaLayout(false)
      if (pending.focus && document.activeElement !== el) {
        el.focus()
      }
      const safePos = Math.max(0, Math.min(pending.pos, el.value.length))
      el.setSelectionRange(safePos, safePos)
      syncBackdropMetrics()
      syncBackdropScroll()
      const raf = window.requestAnimationFrame(() => {
        syncBackdropMetrics()
        syncBackdropScroll()
      })
      return () => window.cancelAnimationFrame(raf)
    }
    syncTextareaLayout(true)
    return undefined
  }, [
    textareaRef,
    pendingCaretRef,
    value,
    hasInlineHighlights,
    isComposing,
    syncTextareaLayout,
    syncBackdropMetrics,
    syncBackdropScroll
  ])
}

