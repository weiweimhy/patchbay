import React, { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  XCircle
} from 'lucide-react'
import type { ChatToolCallItem } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import { copyToClipboard } from '../../utils/clipboard'
import {
  extractFileBaseName,
  extractToolCallFileTarget
} from '../../utils/chatPaneHelpers'
import { summarizeToolCall } from '../../utils/chatProcessSummary'
import {
  formatCollapsibleOutput,
  TOOL_ARGS_COLLAPSE_CHARS,
  TOOL_ARGS_COLLAPSE_LINES,
  TOOL_OUTPUT_COLLAPSE_CHARS,
  TOOL_OUTPUT_COLLAPSE_LINES
} from '../../utils/outputTrim'
import { isSubagentToolCall } from '../../utils/subagentPanelStore'

export type OpenWorkspacePathHandler = (
  rawPath: string,
  range?: { startLine?: number; endLine?: number }
) => void

export interface ToolCallItemViewProps {
  tc: ChatToolCallItem
  isStreaming?: boolean
  defaultExpanded?: boolean
  focusExpandNonce?: number
  searchHighlightQuery?: string | null
  onOpenWorkspacePath?: OpenWorkspacePathHandler
  onInspectSubagent?: (callId: string) => void
  onInspectBackgroundTask?: (callId: string) => void
  isInspectableBackgroundTask?: boolean
}

export const ToolCallItemView: React.FC<ToolCallItemViewProps> = memo(
  ({
    tc,
    isStreaming = false,
    defaultExpanded = false,
    focusExpandNonce,
    searchHighlightQuery,
    onOpenWorkspacePath,
    onInspectSubagent,
    onInspectBackgroundTask,
    isInspectableBackgroundTask = false
  }) => {
    const normalizedSearchQuery = (searchHighlightQuery ?? '').trim().toLowerCase()
    const searchMatchedArgs = Boolean(
      normalizedSearchQuery && (tc.argsPreview ?? '').toLowerCase().includes(normalizedSearchQuery)
    )
    const searchMatchedOutput = Boolean(
      normalizedSearchQuery && (tc.outputPreview ?? '').toLowerCase().includes(normalizedSearchQuery)
    )
    const searchMatchedReason = Boolean(
      normalizedSearchQuery &&
        (tc.autoReview?.reason ?? '').toLowerCase().includes(normalizedSearchQuery)
    )
    const searchMatchedAnyPayload = searchMatchedArgs || searchMatchedOutput || searchMatchedReason

    const [expanded, setExpanded] = useState(defaultExpanded || searchMatchedAnyPayload)
    const [argsExpanded, setArgsExpanded] = useState(searchMatchedArgs)
    const [outputExpanded, setOutputExpanded] = useState(searchMatchedOutput)
    const [copiedField, setCopiedField] = useState<'args' | 'output' | null>(null)
    const rowRef = useRef<HTMLDivElement | null>(null)
    const copyTimerRef = useRef<number | null>(null)

    useEffect(() => {
      if (!searchMatchedAnyPayload) return
      setExpanded(true)
      if (searchMatchedArgs) setArgsExpanded(true)
      if (searchMatchedOutput) setOutputExpanded(true)
    }, [searchMatchedAnyPayload, searchMatchedArgs, searchMatchedOutput, normalizedSearchQuery])

    useEffect(() => {
      if (!focusExpandNonce) return
      setExpanded(true)
      const raf = window.requestAnimationFrame(() => {
        rowRef.current?.scrollIntoView?.({ block: 'nearest' })
      })
      return () => window.cancelAnimationFrame(raf)
    }, [focusExpandNonce])

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
          copyTimerRef.current = null
        }
      }
    }, [])

    const summary = useMemo(() => summarizeToolCall(tc), [tc])
    const fileTarget = useMemo(() => extractToolCallFileTarget(tc), [tc])

    const argsView = useMemo(
      () =>
        expanded && tc.argsPreview
          ? formatCollapsibleOutput(tc.argsPreview, {
              maxChars: TOOL_ARGS_COLLAPSE_CHARS,
              maxLines: TOOL_ARGS_COLLAPSE_LINES
            })
          : null,
      [expanded, tc.argsPreview]
    )

    const outputView = useMemo(
      () =>
        expanded && tc.outputPreview
          ? formatCollapsibleOutput(tc.outputPreview, {
              maxChars: TOOL_OUTPUT_COLLAPSE_CHARS,
              maxLines: TOOL_OUTPUT_COLLAPSE_LINES
            })
          : null,
      [expanded, tc.outputPreview]
    )

    const handleCopyToolText = async (field: 'args' | 'output', text: string) => {
      const ok = await copyToClipboard(text)
      if (!ok) {
        pushToast({
          tone: 'error',
          message: `复制工具${field === 'args' ? '参数' : '输出'}失败：剪贴板不可用`
        })
        return
      }
      setCopiedField(field)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedField(null)
        copyTimerRef.current = null
      }, 1500)
    }

    const statusIcon =
      isStreaming && tc.status === 'running' ? (
        <Loader2 size={12} className="spin" style={{ color: 'var(--accent)', flexShrink: 0 }} />
      ) : tc.status === 'error' ? (
        <XCircle size={12} style={{ color: 'var(--red)', flexShrink: 0 }} />
      ) : (
        <CheckCircle2 size={12} style={{ color: 'var(--green)', flexShrink: 0 }} />
      )

    const canExpand = summary.hasPayload || Boolean(tc.autoReview?.reason)

    return (
      <div
        ref={rowRef}
        data-call-id={tc.callId}
        className={`tool-call-row${tc.status === 'error' ? ' is-error' : ''}${
          expanded ? ' is-expanded' : ''
        }`}
      >
        <div className="tool-call-row-head">
          <button
            type="button"
            className="tool-call-summary-btn"
            disabled={!canExpand}
            aria-expanded={canExpand ? expanded : undefined}
            onClick={() => {
              if (canExpand) setExpanded((v) => !v)
            }}
          >
            <ChevronRight
              size={11}
              className={`fold-chevron${expanded ? ' open' : ''}${
                canExpand ? '' : ' muted-hidden'
              }`}
            />
            {statusIcon}
            <strong className="tool-call-title">{summary.title}</strong>
            {summary.detail && <span className="tool-call-detail ellipsis">{summary.detail}</span>}
            <span className="tool-call-meta">
              {tc.autoReview?.decision === 'auto-approved' && (
                <span
                  className="tool-call-autoreview-badge is-approved"
                  title={
                    tc.autoReview.reason
                      ? `自动放行：${tc.autoReview.reason}`
                      : '已由自动审阅放行'
                  }
                >
                  自动放行
                </span>
              )}
              {tc.autoReview?.decision === 'escalated' && (
                <span
                  className="tool-call-autoreview-badge is-escalated"
                  title={
                    tc.autoReview.reason
                      ? `已升级人工审批：${tc.autoReview.reason}`
                      : '已升级人工审批'
                  }
                >
                  转人工审批
                </span>
              )}
              {tc.autoReview?.decision === 'denied' && (
                <span
                  className="tool-call-autoreview-badge is-denied"
                  title={
                    tc.autoReview.reason
                      ? `自动拦截：${tc.autoReview.reason}`
                      : '已被自动审阅拦截'
                  }
                >
                  自动拦截
                </span>
              )}
              {tc.status === 'error' && <span className="tool-call-err-tag">失败</span>}
              {summary.outputLineCount > 0 && (
                <span className="tool-call-lines">{summary.outputLineCount} 行</span>
              )}
            </span>
          </button>

          {isSubagentToolCall(tc) && onInspectSubagent && (
            <button
              type="button"
              className="tool-call-open-file-btn tool-call-inspect-subagent-btn"
              title="在右侧工作台查看子 Agent 实时详情"
              aria-label="在右侧工作台查看子 Agent 实时详情"
              onClick={() => onInspectSubagent(tc.callId)}
            >
              <Bot size={11} />
              <span>查看进度</span>
            </button>
          )}

          {!isSubagentToolCall(tc) && isInspectableBackgroundTask && onInspectBackgroundTask && (
            <button
              type="button"
              className="tool-call-open-file-btn tool-call-inspect-subagent-btn"
              title="在右侧工作台查看后台任务详情"
              aria-label="在右侧工作台查看后台任务详情"
              onClick={() => onInspectBackgroundTask(tc.callId)}
            >
              <Activity size={11} />
              <span>查看任务</span>
            </button>
          )}

          {fileTarget && onOpenWorkspacePath && (
            <button
              type="button"
              className="tool-call-open-file-btn"
              draggable
              data-drag-file-path={fileTarget.rawPath}
              data-drag-file-label={extractFileBaseName(fileTarget.rawPath)}
              title={`在右侧工作台打开预览（可拖拽至输入框）：${fileTarget.rawPath}`}
              aria-label={`打开文件 ${extractFileBaseName(fileTarget.rawPath)}`}
              onClick={() =>
                onOpenWorkspacePath(fileTarget.rawPath, {
                  startLine: fileTarget.startLine,
                  endLine: fileTarget.endLine
                })
              }
            >
              <ExternalLink size={11} />
              <span>预览</span>
            </button>
          )}
        </div>

        {expanded && (argsView || outputView || tc.autoReview?.reason) && (
          <div className="tool-call-body">
            {tc.autoReview?.reason && (
              <div className="tool-call-autoreview-reason">
                <span className="tool-call-section-label">自动审阅说明：</span>
                <span>{tc.autoReview.reason}</span>
              </div>
            )}
            {argsView && (
              <div className="tool-call-section">
                <div className="tool-call-section-head">
                  <div className="tool-call-section-label">参数</div>
                  <button
                    type="button"
                    className="ghost tool-call-copy-btn"
                    title="复制完整参数"
                    aria-label="复制工具参数"
                    onClick={() => void handleCopyToolText('args', argsView.fullText)}
                  >
                    {copiedField === 'args' ? (
                      <>
                        <Check size={11} style={{ color: 'var(--green)' }} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy size={11} />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                </div>
                <pre
                  className={`tool-call-output tool-call-args-block${
                    argsExpanded ? ' is-expanded' : ''
                  }`}
                >
                  {argsExpanded || !argsView.isTruncated ? argsView.fullText : `${argsView.preview}…`}
                </pre>
                {argsView.isTruncated && (
                  <button
                    type="button"
                    className="ghost tool-call-toggle"
                    onClick={() => setArgsExpanded((v) => !v)}
                  >
                    {argsExpanded ? '收起参数' : `展开完整参数 (+${argsView.omittedChars} 字符)`}
                  </button>
                )}
              </div>
            )}

            {outputView && (
              <div className="tool-call-section">
                <div className="tool-call-section-head">
                  <div className="tool-call-section-label">输出</div>
                  <button
                    type="button"
                    className="ghost tool-call-copy-btn"
                    title="复制完整输出"
                    aria-label="复制工具输出"
                    onClick={() => void handleCopyToolText('output', outputView.fullText)}
                  >
                    {copiedField === 'output' ? (
                      <>
                        <Check size={11} style={{ color: 'var(--green)' }} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy size={11} />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                </div>
                <pre className={`tool-call-output${outputExpanded ? ' is-expanded' : ''}`}>
                  {outputExpanded || !outputView.isTruncated
                    ? outputView.fullText
                    : `${outputView.preview}\n...`}
                </pre>
                {outputView.isTruncated && (
                  <button
                    type="button"
                    className="ghost tool-call-toggle"
                    onClick={() => setOutputExpanded((v) => !v)}
                  >
                    {outputExpanded
                      ? '收起输出'
                      : `展开完整输出 (${outputView.originalLines} 行 / ${outputView.originalChars} 字符)`}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }
)
