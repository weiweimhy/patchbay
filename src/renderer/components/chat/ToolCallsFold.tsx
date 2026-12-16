import React, { memo, useEffect, useMemo, useState } from 'react'
import { ChevronRight, Wrench, XCircle } from 'lucide-react'
import type { ChatToolCallItem } from '@shared/types'
import {
  findLastErrorToolCallId,
  formatSettledToolErrorsSummary
} from '../../utils/chatPaneHelpers'
import {
  summarizeToolBatch,
  summarizeToolCall
} from '../../utils/chatProcessSummary'
import { ToolCallItemView, type OpenWorkspacePathHandler } from './ToolCallItemView'

export interface ToolCallsFoldProps {
  toolCalls: ChatToolCallItem[]
  isStreaming?: boolean
  defaultOpen?: boolean
  open?: boolean
  onToggle?: () => void
  collapseSucceededTools?: boolean
  onToggleSucceededTools?: () => void
  searchHighlightQuery?: string | null
  onOpenWorkspacePath?: OpenWorkspacePathHandler
  onInspectSubagent?: (callId: string) => void
  onInspectBackgroundTask?: (callId: string) => void
  visibleBackgroundTaskCallIds?: ReadonlySet<string>
  focusedToolCall?: { callId: string; nonce: number } | null
}

export const ToolCallsFold: React.FC<ToolCallsFoldProps> = memo(
  ({
    toolCalls,
    isStreaming = false,
    defaultOpen = false,
    open,
    onToggle,
    collapseSucceededTools = false,
    onToggleSucceededTools,
    searchHighlightQuery,
    onOpenWorkspacePath,
    onInspectSubagent,
    onInspectBackgroundTask,
    visibleBackgroundTaskCallIds,
    focusedToolCall
  }) => {
    const [localOpen, setLocalOpen] = useState(defaultOpen)
    const [localSucceededExpanded, setLocalSucceededExpanded] = useState(false)
    const [focusErrorTarget, setFocusErrorTarget] = useState<{
      callId: string
      nonce: number
    } | null>(null)
    useEffect(() => {
      if (defaultOpen) setLocalOpen(true)
    }, [defaultOpen])
    const isControlled = open !== undefined && onToggle !== undefined
    const isOpen = isControlled ? open : localOpen
    const handleToggle = isControlled ? onToggle : () => setLocalOpen((v) => !v)

    const batch = useMemo(
      () => summarizeToolBatch(toolCalls, { isStreaming }),
      [toolCalls, isStreaming]
    )
    const settledErrorSummary = useMemo(
      () => (!isStreaming && batch.errorTools.length > 0 ? formatSettledToolErrorsSummary(batch.errorTools) : ''),
      [isStreaming, batch.errorTools]
    )
    const succeededTools = useMemo(
      () => toolCalls.filter((tc) => tc.status === 'done' || (!isStreaming && tc.status === 'running')),
      [toolCalls, isStreaming]
    )
    const nonSucceededTools = useMemo(
      () => toolCalls.filter((tc) => tc.status === 'error' || (isStreaming && tc.status === 'running')),
      [toolCalls, isStreaming]
    )
    const shouldFoldSucceeded =
      !isStreaming &&
      collapseSucceededTools &&
      succeededTools.length > 0 &&
      nonSucceededTools.length > 0 &&
      (onToggleSucceededTools ? true : !localSucceededExpanded)
    const handleExpandSucceeded = () => {
      if (onToggleSucceededTools) {
        onToggleSucceededTools()
      } else {
        setLocalSucceededExpanded((v) => !v)
      }
    }
    const isRunning = isStreaming && batch.runningCount > 0
    const title = isRunning ? '工具执行中' : '工具调用'
    const metaLabel = isRunning ? `${batch.doneCount}/${batch.total}` : `${batch.total} 步`

    const handleInspectErrorTool = (targetCallId?: string) => {
      const errId = targetCallId ?? findLastErrorToolCallId(toolCalls)
      if (errId) {
        setFocusErrorTarget({ callId: errId, nonce: Date.now() })
      }
      if (!isOpen) {
        handleToggle()
      }
    }

    return (
      <div className={`fold-box tool-fold${isRunning ? ' is-active' : ''}${isOpen ? ' is-open' : ''}`}>
        <button
          type="button"
          className="fold-trigger"
          aria-expanded={isOpen}
          onClick={handleToggle}
        >
          <ChevronRight size={12} className={`fold-chevron${isOpen ? ' open' : ''}`} />
          <Wrench
            size={12}
            style={{ color: isRunning ? 'var(--accent)' : 'var(--text-2)', flexShrink: 0 }}
          />
          <span className="fold-title">{title}</span>
          {!isOpen && batch.activeLabel && (
            <span className="fold-preview ellipsis">{batch.activeLabel}</span>
          )}
          {batch.errorCount > 0 && (
            <span className="fold-error-pill">{batch.errorCount} 失败</span>
          )}
          <span className="fold-meta">{metaLabel}</span>
        </button>

        {!isOpen && isStreaming && batch.errorTools.length > 0 && (
          <div className="fold-inline-errors">
            {batch.errorTools.slice(-2).map((tc) => {
              const s = summarizeToolCall(tc)
              return (
                <button
                  key={tc.callId}
                  type="button"
                  className="fold-inline-error-row"
                  onClick={() => handleInspectErrorTool(tc.callId)}
                >
                  <XCircle size={11} style={{ color: 'var(--red)', flexShrink: 0 }} />
                  <span className="ellipsis">
                    {s.detail ? `${s.title} · ${s.detail}` : s.title}
                  </span>
                  <span className="fold-inline-error-hint">点击查看</span>
                </button>
              )
            })}
          </div>
        )}

        {!isOpen && !isStreaming && settledErrorSummary && (
          <div className="fold-inline-errors is-settled">
            <button
              type="button"
              className="fold-inline-error-row"
              onClick={() => handleInspectErrorTool()}
            >
              <XCircle size={11} style={{ color: 'var(--red)', flexShrink: 0 }} />
              <span className="ellipsis">失败：{settledErrorSummary}</span>
              <span className="fold-inline-error-hint">点击展开</span>
            </button>
          </div>
        )}

        {isOpen && (
          <div className="tool-call-list">
            {shouldFoldSucceeded ? (
              <>
                {nonSucceededTools.map((tc) => (
                  <ToolCallItemView
                    key={tc.callId}
                    tc={tc}
                    isStreaming={isStreaming}
                    focusExpandNonce={
                      focusedToolCall?.callId === tc.callId
                        ? focusedToolCall.nonce
                        : focusErrorTarget?.callId === tc.callId
                          ? focusErrorTarget.nonce
                          : undefined
                    }
                    searchHighlightQuery={searchHighlightQuery}
                    onOpenWorkspacePath={onOpenWorkspacePath}
                    onInspectSubagent={onInspectSubagent}
                    onInspectBackgroundTask={onInspectBackgroundTask}
                    isInspectableBackgroundTask={Boolean(
                      visibleBackgroundTaskCallIds?.has(tc.callId)
                    )}
                  />
                ))}
                <button
                  type="button"
                  className="tool-succeeded-fold-bar"
                  aria-expanded={false}
                  onClick={handleExpandSucceeded}
                >
                  <ChevronRight size={11} />
                  <span>已自动折叠 {succeededTools.length} 项先前成功步骤（点击展开）</span>
                </button>
              </>
            ) : (
              toolCalls.map((tc) => (
                <ToolCallItemView
                  key={tc.callId}
                  tc={tc}
                  isStreaming={isStreaming}
                  focusExpandNonce={
                    focusedToolCall?.callId === tc.callId
                      ? focusedToolCall.nonce
                      : focusErrorTarget?.callId === tc.callId
                        ? focusErrorTarget.nonce
                        : undefined
                  }
                  searchHighlightQuery={searchHighlightQuery}
                  onOpenWorkspacePath={onOpenWorkspacePath}
                  onInspectSubagent={onInspectSubagent}
                  onInspectBackgroundTask={onInspectBackgroundTask}
                  isInspectableBackgroundTask={Boolean(
                    visibleBackgroundTaskCallIds?.has(tc.callId)
                  )}
                />
              ))
            )}
          </div>
        )}
      </div>
    )
  }
)
